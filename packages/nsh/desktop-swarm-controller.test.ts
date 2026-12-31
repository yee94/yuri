import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScopeLane, ScopeLaneController } from './kit';
import type { RuntimeScope } from './runtime-scope';

const hostListeners = new Map<string, Set<(payload: unknown) => void>>();
const nativeCalls: Array<{ name: string; body: Record<string, unknown> }> = [];

vi.mock('nsh', async () => {
  const listeners = new Map<string, Set<() => void>>();
  let currentObserver: (() => void) | null = null;
  let activeCleanups: Array<() => void> | null = null;
  const signal = <T,>(initial: T) => {
    let value = initial;
    const subs = new Set<() => void>();
    const read = () => {
      if (currentObserver) subs.add(currentObserver);
      return value;
    };
    read.set = (next: T) => {
      if (Object.is(value, next)) return;
      value = next;
      for (const fn of [...subs]) fn();
    };
    read.update = (fn: (prev: T) => T) => read.set(fn(value));
    return read;
  };
  const computed = <T,>(fn: () => T) => () => fn();
  const untracked = <T,>(fn: () => T) => {
    const prev = currentObserver;
    currentObserver = null;
    try {
      return fn();
    } finally {
      currentObserver = prev;
    }
  };
  const effect = (fn: () => void) => {
    const cleanups: Array<() => void> = [];
    const run = () => {
      while (cleanups.length) cleanups.pop()?.();
      const prevObs = currentObserver;
      const prevCl = activeCleanups;
      currentObserver = run;
      activeCleanups = cleanups;
      try {
        fn();
      } finally {
        currentObserver = prevObs;
        activeCleanups = prevCl;
      }
    };
    run();
  };
  const cleanup = (fn: () => void) => {
    activeCleanups?.push(fn);
  };
  return {
    batch: (fn: () => void) => fn(),
    cleanup,
    computed,
    effect,
    lifecycle: () => 'active',
    signal,
    untracked,
    host: {
      available: () => true,
      call: async (name: string, body: Record<string, unknown> = {}) => {
        nativeCalls.push({ name, body });
        return true;
      },
      on: (event: string, cb: (payload: unknown) => void) => {
        let set = hostListeners.get(event);
        if (!set) hostListeners.set(event, (set = new Set()));
        set.add(cb);
        return () => set?.delete(cb);
      },
    },
    _listeners: listeners,
  };
});

import { createDesktopSwarmCatalogController } from './desktop-swarm-controller';

function emitHostEvent(event: string, payload: unknown) {
  for (const cb of hostListeners.get(event) ?? []) cb(payload);
}

function makeFakeHostLane(
  scope: RuntimeScope | null,
  request: (path: string, method?: string, body?: unknown) => Promise<unknown>,
): { controller: ScopeLaneController; retire: () => void; setScope: (next: RuntimeScope | null) => void } {
  let activeScope = scope;
  let gen = 1;
  const retireListeners = new Set<(prev: ScopeLane | null) => void>();
  const laneListeners = new Set<(next: ScopeLane | null) => void>();
  const buildLane = (): ScopeLane | null => {
    if (!activeScope) return null;
    const capturedScope = activeScope;
    const capturedGen = gen;
    return {
      scope: capturedScope,
      generation: capturedGen,
      current: () => activeScope === capturedScope && gen === capturedGen,
      displayCurrent: () => activeScope === capturedScope && gen === capturedGen,
      active: () => true,
      request,
    };
  };
  let currentLane = buildLane();
  return {
    controller: {
      lane: () => currentLane,
      current: () => Boolean(currentLane?.current()),
      displayCurrent: () => Boolean(currentLane?.displayCurrent()),
      active: () => true,
      get identityKey() {
        return activeScope ? `${activeScope.hostID}:${activeScope.lease}` : '';
      },
      capture: () => {
        if (!currentLane) throw new Error('lane_unavailable');
        return currentLane;
      },
      onRetire: fn => {
        retireListeners.add(fn);
        return () => retireListeners.delete(fn);
      },
      onLane: fn => {
        laneListeners.add(fn);
        return () => laneListeners.delete(fn);
      },
    },
    retire() {
      const prev = currentLane;
      gen++;
      currentLane = null;
      for (const fn of retireListeners) fn(prev);
      for (const fn of laneListeners) fn(null);
    },
    setScope(next) {
      const prev = currentLane;
      activeScope = next;
      gen++;
      currentLane = buildLane();
      for (const fn of retireListeners) fn(prev);
      for (const fn of laneListeners) fn(currentLane);
    },
  };
}

describe('desktop-swarm-controller', () => {
  beforeEach(() => {
    hostListeners.clear();
    nativeCalls.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['signed_out', 'directory_offline'])('uses local mode with zero catalog/watch calls or idle polling on initial %s', async reason => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const scope: RuntimeScope = { hostID: 'local', lease: 'lease-1' };
    const lane = makeFakeHostLane(scope, async path => {
      calls.push(path);
      if (path === '/api/yuri/swarm/status') {
        return { available: true, connected: false, devices: [], reason, accountState: reason === 'signed_out' ? 'signed_out' : 'offline' };
      }
      throw new Error(`unexpected ${path}`);
    });

    const ctrl = createDesktopSwarmCatalogController({
      hostLane: lane.controller,
      alive: () => true,
      localProjects: () => [{ id: 'p1', name: 'Local', path: '/repo' }],
      localSessions: () => [{ id: 's1', title: 'Local Chat', directory: '/repo', updated: 100 }],
      searchQuery: () => '',
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['/api/yuri/swarm/status']);
    expect(ctrl.resolved()).toBe(true);
    expect(ctrl.authenticated()).toBe(false);
    if (reason === 'directory_offline') {
      expect(ctrl.phase()).toBe('local_offline');
      expect(ctrl.allowLegacyPairing()).toBe(false);
    }
    // Must NEVER poll while signed out and idle (even after 60s).
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual(['/api/yuri/swarm/status']);
    expect(nativeCalls.filter(c => c.name === 'runtime.stream')).toHaveLength(0);
    expect(ctrl.status().connected).toBe(false);
    expect(ctrl.sourceDeviceContext()).toBeUndefined();
    expect(ctrl.projection().remoteProjects).toHaveLength(0);
    lane.retire();
    expect(ctrl.resolved()).toBe(false);
    expect(ctrl.authenticated()).toBe(false);
    ctrl.dispose();
  });

  it('loads catalog pages, subscribes to /api/yuri/swarm/catalog/watch, and refreshes on changed events', async () => {
    const scope: RuntimeScope = { hostID: 'local', lease: 'lease-2' };
    let sessionTitle = 'Initial Peer Session';
    let rev = 1;
    const lane = makeFakeHostLane(scope, async (path, _method, body) => {
      if (path === '/api/yuri/swarm/status') {
        return {
          available: true,
          connected: true,
          self: {
            issuerId: 'iss',
            accountId: 'acc',
            networkId: 'net',
            appId: 'yuri',
            deviceId: 'dev-local',
            instanceId: 'gw-local',
          },
          devices: [
            { deviceId: 'dev-local', name: 'MacBook Air', online: true, services: ['catalog', 'session'] },
            { deviceId: 'dev-peer', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
          ],
        };
      }
      if (path === '/api/yuri/swarm/catalog/page') {
        const col = (body as { collection?: string })?.collection;
        if (col === 'projects') {
          return {
            requestId: 'p',
            servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
            revision: rev,
            coverage: {},
            complete: true,
            missingScopes: [],
            data: {
              items: [
                {
                  projectId: 'proj-peer',
                  spaceId: 'sp',
                  name: 'Swarm Repo',
                  locationIds: ['loc-1'],
                  locations: [
                    {
                      locationId: 'loc-1',
                      spaceId: 'sp',
                      projectId: 'proj-peer',
                      instance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
                      sourceDeviceName: 'Mac Studio',
                      workspaceRef: 'ws://swarm-repo',
                      createdAt: 1,
                      updatedAt: 2,
                    },
                  ],
                  createdAt: 1,
                  updatedAt: 2,
                  archivedAt: 0,
                  revision: rev,
                  anchor: 'p1',
                },
              ],
            },
          };
        }
        if (col === 'sessions') {
          return {
            requestId: 's',
            servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
            revision: rev,
            coverage: {},
            complete: true,
            missingScopes: [],
            data: {
              items: [
                {
                  sid: 'sid-peer-1',
                  spaceId: 'sp',
                  projectId: 'proj-peer',
                  locationId: 'loc-1',
                  title: sessionTitle,
                  sourceDeviceName: 'Mac Studio',
                  writer: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default', epoch: 1 },
                  contentRevision: rev,
                  activityUpdatedAt: 2000 + rev,
                  createdAt: 1000,
                  updatedAt: 2000 + rev,
                  archivedAt: 0,
                  readWatermark: 1000,
                  manualUnread: false,
                  hasReplica: true,
                  replicaRefs: [],
                  partitionScope: 'catalog:sessions:p0',
                  anchor: 's1',
                },
              ],
            },
          };
        }
        return {
          requestId: 't',
          servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
          revision: rev,
          coverage: {},
          complete: true,
          missingScopes: [],
          data: { items: [] },
        };
      }
      throw new Error(`unexpected ${path}`);
    });

    const ctrl = createDesktopSwarmCatalogController({
      hostLane: lane.controller,
      alive: () => true,
      localProjects: () => [{ id: 'p-local', name: 'Local Repo', path: '/local' }],
      localSessions: () => [{ id: 's-local', title: 'Local Chat', directory: '/local', updated: 1500 }],
      searchQuery: () => '',
      watchDebounceMs: 10,
    });

    await ctrl.refresh();
    expect(ctrl.status().connected).toBe(true);
    expect(ctrl.projection().remoteProjects).toHaveLength(1);
    expect(ctrl.projection().remoteProjects[0]?.orderedRows[0]?.title).toBe('Initial Peer Session');
    expect(ctrl.projection().remoteProjects[0]?.orderedRows[0]?.sourceDeviceName).toBe('Mac Studio');
    expect(ctrl.resolveLocalSourceDeviceName({ id: 's-local', title: 'Local Chat', directory: '/local', updated: 1500 })).toBe('MacBook Air');

    const streamCall = nativeCalls.find(c => c.name === 'runtime.stream');
    expect(streamCall).toBeTruthy();
    expect(String(streamCall?.body.path)).toBe('/api/yuri/swarm/catalog/watch');

    // Push a YC catalog/watch `changed` SSE frame and confirm the controller refreshes automatically.
    sessionTitle = 'Updated Peer Session';
    rev = 2;
    emitHostEvent('runtime.event', {
      key: streamCall!.body.key,
      expectedHost: scope,
      data: JSON.stringify({ scope: 'catalog:sessions:p0', revision: 2, keys: ['sid-peer-1'], vector: { 'gw-peer': 2 } }),
    });
    await new Promise(resolve => setTimeout(resolve, 40));

    expect(ctrl.projection().remoteProjects[0]?.orderedRows[0]?.title).toBe('Updated Peer Session');

    ctrl.dispose();
    await Promise.resolve();
    expect(nativeCalls.some(c => c.name === 'runtime.stop' && c.body.key === streamCall!.body.key)).toBe(true);
  });

  it('refreshes the desktop shell immediately after Swarm sign-in and clears after sign-out without restarting', async () => {
    const scope: RuntimeScope = { hostID: 'local', lease: 'lease-login-1' };
    let signedIn = false;
    const lane = makeFakeHostLane(scope, async (path, _method, body) => {
      if (path === '/api/yuri/swarm/status') {
        if (!signedIn) {
          return { available: true, connected: false, devices: [], reason: 'signed_out' };
        }
        return {
          available: true,
          connected: true,
          self: {
            issuerId: 'iss',
            accountId: 'acc',
            networkId: 'net',
            appId: 'yuri',
            deviceId: 'dev-local',
            instanceId: 'gw-local',
          },
          devices: [
            { deviceId: 'dev-local', name: 'MacBook Pro', online: true, services: ['catalog', 'session'] },
            { deviceId: 'dev-peer', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
          ],
        };
      }
      if (path === '/api/yuri/swarm/catalog/page') {
        const col = (body as { collection?: string })?.collection;
        if (col === 'projects') {
          return {
            requestId: 'p',
            servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
            revision: 1,
            coverage: {},
            complete: true,
            missingScopes: [],
            data: {
              items: [
                {
                  projectId: 'proj-peer',
                  spaceId: 'sp',
                  name: 'Post-Login Repo',
                  locationIds: ['loc-1'],
                  locations: [
                    {
                      locationId: 'loc-1',
                      spaceId: 'sp',
                      projectId: 'proj-peer',
                      instance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
                      sourceDeviceName: 'Mac Studio',
                      workspaceRef: 'ws://post-login',
                      createdAt: 1,
                      updatedAt: 2,
                    },
                  ],
                  createdAt: 1,
                  updatedAt: 2,
                  archivedAt: 0,
                  revision: 1,
                  anchor: 'p1',
                },
              ],
            },
          };
        }
        return {
          requestId: 's',
          servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
          revision: 1,
          coverage: {},
          complete: true,
          missingScopes: [],
          data: { items: [] },
        };
      }
      throw new Error(`unexpected ${path}`);
    });

    const { signal } = await import('nsh');
    const windowAFocused = signal(true);
    const windowBFocused = signal(false);
    const otherHostCalls: string[] = [];
    const otherLane = makeFakeHostLane({ hostID: 'ssh:other', lease: 'lease-other' }, async path => {
      otherHostCalls.push(path);
      if (path === '/api/yuri/swarm/status') {
        return { available: true, connected: false, devices: [], reason: 'signed_out' };
      }
      throw new Error(`unexpected ${path}`);
    });

    const ctrlA = createDesktopSwarmCatalogController({
      hostLane: lane.controller,
      alive: () => true,
      localProjects: () => [{ id: 'p-local', name: 'Local Repo', path: '/local' }],
      localSessions: () => [{ id: 's-local', title: 'Local Chat', directory: '/local', updated: 1 }],
      searchQuery: () => '',
      windowFocused: () => windowAFocused(),
    });
    const ctrlB = createDesktopSwarmCatalogController({
      hostLane: lane.controller,
      alive: () => true,
      localProjects: () => [{ id: 'p-local', name: 'Local Repo', path: '/local' }],
      localSessions: () => [{ id: 's-local', title: 'Local Chat', directory: '/local', updated: 1 }],
      searchQuery: () => '',
      windowFocused: () => windowBFocused(),
    });
    const ctrlOther = createDesktopSwarmCatalogController({
      hostLane: otherLane.controller,
      alive: () => true,
      localProjects: () => [],
      localSessions: () => [],
      searchQuery: () => '',
    });

    await new Promise(resolve => setTimeout(resolve, 15));
    expect(ctrlA.status().connected).toBe(false);
    expect(ctrlB.status().connected).toBe(false);
    expect(ctrlA.projection().remoteProjects).toHaveLength(0);
    expect(nativeCalls.filter(c => c.name === 'runtime.stream')).toHaveLength(0);
    expect(otherHostCalls).toEqual(['/api/yuri/swarm/status']);

    // Blur alone must NOT trigger a redundant status fetch.
    windowAFocused.set(false);
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(ctrlA.status().connected).toBe(false);

    // Sign-in happens in Window A -> host broadcasts desktop.swarm.authChanged for hostID 'local'.
    // Both Window A and unfocused Window B refresh immediately without restarting or polling;
    // unrelated host 'ssh:other' is NOT spuriously refreshed.
    signedIn = true;
    emitHostEvent('desktop.swarm.authChanged', {
      hostID: 'local',
      path: '/api/yuri/swarm/account/signIn',
      method: 'POST',
      status: 200,
    });
    await new Promise(resolve => setTimeout(resolve, 25));

    expect(ctrlA.status().connected).toBe(true);
    expect(ctrlA.authenticated()).toBe(true);
    expect(ctrlB.status().connected).toBe(true);
    expect(ctrlB.authenticated()).toBe(true);
    expect(ctrlA.projection().remoteProjects).toHaveLength(1);
    expect(ctrlB.projection().remoteProjects).toHaveLength(1);
    expect(ctrlB.projection().remoteProjects[0]?.label).toBe('Post-Login Repo');
    expect(ctrlB.projection().remoteProjects[0]?.hostName).toBe('Mac Studio');
    expect(otherHostCalls).toEqual(['/api/yuri/swarm/status']);
    const watchStreams = nativeCalls.filter(c => c.name === 'runtime.stream');
    expect(watchStreams.length).toBe(2);
    expect(watchStreams[0]?.body.path).toBe('/api/yuri/swarm/catalog/watch');

    // Sign-out event clears both windows immediately without restarting.
    signedIn = false;
    emitHostEvent('desktop.swarm.authChanged', {
      hostID: 'local',
      path: '/api/yuri/swarm/account/signOut',
      method: 'POST',
      status: 200,
    });
    await new Promise(resolve => setTimeout(resolve, 25));

    expect(ctrlA.status().connected).toBe(false);
    expect(ctrlB.status().connected).toBe(false);
    expect(ctrlA.projection().remoteProjects).toHaveLength(0);
    expect(ctrlB.projection().remoteProjects).toHaveLength(0);
    expect(ctrlA.sourceDeviceContext()).toBeUndefined();
    expect(nativeCalls.some(c => c.name === 'runtime.stop' && c.body.key === watchStreams[0]!.body.key)).toBe(true);

    // External sign-in (e.g., CLI or another process) is picked up on window focus (false -> true).
    signedIn = true;
    windowBFocused.set(true);
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(ctrlB.status().connected).toBe(true);
    expect(ctrlB.projection().remoteProjects).toHaveLength(1);

    ctrlA.dispose();
    ctrlB.dispose();
    ctrlOther.dispose();
  });

  it('purges catalog cache and rebinds catalog/watch when switching between same-named accounts on different issuers', async () => {
    const scope: RuntimeScope = { hostID: 'local', lease: 'lease-issuer-switch' };
    let activeIssuer = 'https://issuer-a.example';
    const lane = makeFakeHostLane(scope, async (path, _method, body) => {
      if (path === '/api/yuri/swarm/status') {
        return {
          available: true,
          connected: true,
          self: {
            issuerId: activeIssuer,
            accountId: 'alice',
            networkId: 'net-same',
            appId: 'yuri',
            deviceId: 'dev-local',
            instanceId: 'gw-local',
          },
          devices: [
            { deviceId: 'dev-local', name: 'MacBook Pro', online: true, services: ['catalog', 'session'] },
            { deviceId: 'dev-peer', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
          ],
        };
      }
      if (path === '/api/yuri/swarm/catalog/page') {
        const col = (body as { collection?: string })?.collection;
        if (col === 'projects') {
          return {
            requestId: 'p',
            servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
            revision: 1,
            coverage: {},
            complete: true,
            missingScopes: [],
            data: {
              items: [
                {
                  projectId: 'proj-same',
                  spaceId: 'sp',
                  name: activeIssuer.includes('issuer-a') ? 'Issuer A Repo' : 'Issuer B Repo',
                  locationIds: ['loc-1'],
                  locations: [
                    {
                      locationId: 'loc-1',
                      spaceId: 'sp',
                      projectId: 'proj-same',
                      instance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
                      sourceDeviceName: 'Mac Studio',
                      workspaceRef: 'ws://same',
                      createdAt: 1,
                      updatedAt: 2,
                    },
                  ],
                  createdAt: 1,
                  updatedAt: 2,
                  archivedAt: 0,
                  revision: 1,
                  anchor: 'p1',
                },
              ],
            },
          };
        }
        return {
          requestId: 's',
          servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
          revision: 1,
          coverage: {},
          complete: true,
          missingScopes: [],
          data: { items: [] },
        };
      }
      throw new Error(`unexpected ${path}`);
    });

    const ctrl = createDesktopSwarmCatalogController({
      hostLane: lane.controller,
      alive: () => true,
      localProjects: () => [],
      localSessions: () => [],
    });

    await new Promise(resolve => setTimeout(resolve, 20));
    const scopeKeyA = ctrl.accountScopeKey();
    expect(scopeKeyA).toContain(encodeURIComponent('https://issuer-a.example'));
    expect(ctrl.projection().remoteProjects[0]?.label).toBe('Issuer A Repo');
    const firstStream = nativeCalls.find(c => c.name === 'runtime.stream');
    expect(firstStream).toBeTruthy();

    // Switch to another issuer with identical accountId, networkId, deviceId, and projectId!
    activeIssuer = 'https://issuer-b.example';
    emitHostEvent('desktop.swarm.authChanged', {
      hostID: 'local',
      path: '/api/yuri/swarm/account/signIn',
      method: 'POST',
      status: 200,
    });
    await new Promise(resolve => setTimeout(resolve, 25));

    const scopeKeyB = ctrl.accountScopeKey();
    expect(scopeKeyB).not.toBe(scopeKeyA);
    expect(scopeKeyB).toContain(encodeURIComponent('https://issuer-b.example'));
    expect(ctrl.projection().remoteProjects[0]?.label).toBe('Issuer B Repo');
    expect(nativeCalls.some(c => c.name === 'runtime.stop' && c.body.key === firstStream!.body.key)).toBe(true);
    expect(nativeCalls.filter(c => c.name === 'runtime.stream')).toHaveLength(2);
    ctrl.dispose();
  });

  it('distinguishes initial status HTTP failure, confirmed unconfigured, authorized offline (preserving read-only data), and explicit revocation without ever enabling legacy pairing or polling', async () => {
    vi.useFakeTimers();
    const scope: RuntimeScope = { hostID: 'local', lease: 'lease-auth-phases' };
    type Mode = 'http_error' | 'unconfigured' | 'connected' | 'directory_offline' | 'revoked';
    let mode: Mode = 'http_error';
    const mutateCalls: Array<Record<string, unknown>> = [];
    let statusCalls = 0;

    const lane = makeFakeHostLane(scope, async (path, _method, body) => {
      if (path === '/api/yuri/swarm/status') {
        statusCalls += 1;
        if (mode === 'http_error') {
          throw Object.assign(new Error('HTTP 503 Service Unavailable'), { status: 503 });
        }
        if (mode === 'unconfigured') {
          return { available: false, connected: false, devices: [], reason: 'sdk_unavailable' };
        }
        if (mode === 'directory_offline') {
          return {
            available: true,
            connected: false,
            accountState: 'offline',
            devices: [],
            reason: 'directory_offline',
          };
        }
        if (mode === 'revoked') {
          return {
            available: true,
            connected: false,
            accountState: 'revoked',
            devices: [],
            reason: 'revoked',
          };
        }
        return {
          available: true,
          connected: true,
          accountState: 'active',
          self: {
            issuerId: 'https://issuer-a.example',
            accountId: 'alice',
            networkId: 'net-1',
            appId: 'yuri',
            deviceId: 'dev-local',
            instanceId: 'gw-local',
          },
          devices: [
            { deviceId: 'dev-local', name: 'MacBook Pro', online: true, services: ['catalog', 'session'] },
            { deviceId: 'dev-peer', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
          ],
        };
      }
      if (path === '/api/yuri/swarm/catalog/page') {
        const col = (body as { collection?: string })?.collection;
        if (col === 'projects') {
          return {
            requestId: 'p',
            servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
            revision: 1,
            coverage: {},
            complete: true,
            missingScopes: [],
            data: {
              items: [
                {
                  projectId: 'proj-peer',
                  spaceId: 'sp',
                  name: 'Authorized Repo',
                  locationIds: ['loc-1'],
                  locations: [
                    {
                      locationId: 'loc-1',
                      spaceId: 'sp',
                      projectId: 'proj-peer',
                      instance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
                      sourceDeviceName: 'Mac Studio',
                      workspaceRef: 'ws://authorized',
                      createdAt: 1,
                      updatedAt: 2,
                    },
                  ],
                  createdAt: 1,
                  updatedAt: 2,
                  archivedAt: 0,
                  revision: 1,
                  anchor: 'p1',
                },
              ],
            },
          };
        }
        if (col === 'sessions') {
          return {
            requestId: 's',
            servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
            revision: 1,
            coverage: {},
            complete: true,
            missingScopes: [],
            data: {
              items: [
                {
                  sid: 'sid-peer-1',
                  spaceId: 'sp',
                  projectId: 'proj-peer',
                  locationId: 'loc-1',
                  title: 'Authorized Session',
                  sourceDeviceName: 'Mac Studio',
                  writer: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default', writerEpoch: 1 },
                  contentRevision: 1,
                  lastSettledTurn: 1,
                  activityUpdatedAt: 2000,
                  createdAt: 1000,
                  updatedAt: 2000,
                  archivedAt: 0,
                  readWatermark: 0,
                  manualUnread: false,
                  revision: 1,
                  anchor: 's1',
                },
              ],
            },
          };
        }
        return {
          requestId: 't',
          servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
          revision: 1,
          coverage: {},
          complete: true,
          missingScopes: [],
          data: { items: [] },
        };
      }
      if (path === '/api/yuri/swarm/catalog/mutate') {
        mutateCalls.push(body as Record<string, unknown>);
        return { ok: true };
      }
      throw new Error(`unexpected ${path}`);
    });

    const { signal } = await import('nsh');
    const focused = signal(true);
    const ctrl = createDesktopSwarmCatalogController({
      hostLane: lane.controller,
      alive: () => true,
      localProjects: () => [],
      localSessions: () => [],
      windowFocused: () => focused(),
    });

    // 1. Initial status HTTP 503 failure: MUST stay unknown, MUST NOT allow legacy /api/hosts, MUST NOT poll.
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls).toBe(1);
    expect(ctrl.phase()).toBe('unknown');
    expect(ctrl.allowLegacyPairing()).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(statusCalls).toBe(1);

    // 2. Confirmed initial unconfigured (HTTP 200 sdk_unavailable, never authorized): allows local/SSH/legacy.
    mode = 'unconfigured';
    focused.set(false);
    focused.set(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctrl.phase()).toBe('unconfigured');
    expect(ctrl.allowLegacyPairing()).toBe(true);

    // 3. Sign in -> connected.
    mode = 'connected';
    emitHostEvent('desktop.swarm.authChanged', { hostID: 'local', path: '/api/yuri/swarm/account/signIn', method: 'POST', status: 200 });
    await vi.advanceTimersByTimeAsync(0);
    expect(ctrl.phase()).toBe('connected');
    expect(ctrl.offline()).toBe(false);
    expect(ctrl.allowLegacyPairing()).toBe(false);
    expect(ctrl.projection().remoteProjects).toHaveLength(1);
    expect(ctrl.projection().remoteProjects[0]?.online).toBe(true);
    expect(ctrl.projection().remoteProjects[0]?.entry.online).toBe(true);
    const savedScopeKey = ctrl.accountScopeKey();
    expect(savedScopeKey).toContain(encodeURIComponent('https://issuer-a.example'));

    // 4a. Temporary directory offline after auth -> authorized_offline:
    //     MUST preserve authorized data & accountScopeKey, mark read-only/offline, block mutations, NEVER allow legacy /api/hosts, NEVER poll!
    mode = 'directory_offline';
    focused.set(false);
    focused.set(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctrl.phase()).toBe('authorized_offline');
    expect(ctrl.offline()).toBe(true);
    expect(ctrl.allowLegacyPairing()).toBe(false);
    expect(ctrl.accountScopeKey()).toBe(savedScopeKey);
    expect(ctrl.projection().remoteProjects).toHaveLength(1);
    expect(ctrl.projection().remoteProjects[0]?.label).toBe('Authorized Repo');
    expect(ctrl.projection().remoteProjects[0]?.online).toBe(false);
    expect(ctrl.projection().remoteProjects[0]?.entry.online).toBe(false);
    expect(ctrl.projection().remoteProjects[0]?.status.state).toBe('offline');
    expect(await ctrl.mutateCatalog({ action: 'setPinned', sid: 'sid-peer-1', pinned: true })).toBe(false);
    expect(mutateCalls).toHaveLength(0);
    const callsWhileOffline = statusCalls;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(statusCalls).toBe(callsWhileOffline);

    // 4b. Subsequent status HTTP 503 while authorized -> stays authorized_offline and STILL preserves data & blocks legacy /api/hosts!
    mode = 'http_error';
    focused.set(false);
    focused.set(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctrl.phase()).toBe('authorized_offline');
    expect(ctrl.allowLegacyPairing()).toBe(false);
    expect(ctrl.accountScopeKey()).toBe(savedScopeKey);
    expect(ctrl.projection().remoteProjects).toHaveLength(1);
    expect(ctrl.projection().remoteProjects[0]?.online).toBe(false);

    // 5. Network recovers -> back to connected with writable online projects!
    mode = 'connected';
    focused.set(false);
    focused.set(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctrl.phase()).toBe('connected');
    expect(ctrl.offline()).toBe(false);
    expect(ctrl.projection().remoteProjects[0]?.online).toBe(true);
    expect(await ctrl.mutateCatalog({ action: 'setPinned', sid: 'sid-peer-1', pinned: true })).toBe(true);
    expect(mutateCalls).toHaveLength(1);

    // 6. Explicit revocation -> revoked: clears authorized data & accountScopeKey, MUST NOT fall back to legacy /api/hosts, MUST NOT poll!
    mode = 'revoked';
    emitHostEvent('desktop.swarm.authChanged', { hostID: 'local', path: '/api/yuri/swarm/account/revoke', method: 'POST', status: 200 });
    await vi.advanceTimersByTimeAsync(0);
    expect(ctrl.phase()).toBe('revoked');
    expect(ctrl.offline()).toBe(false);
    expect(ctrl.allowLegacyPairing()).toBe(false);
    expect(ctrl.accountScopeKey()).toBe('');
    expect(ctrl.projection().remoteProjects).toHaveLength(0);
    expect(ctrl.sourceDeviceContext()).toBeUndefined();
    const callsAfterRevoke = statusCalls;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(statusCalls).toBe(callsAfterRevoke);
    for (const unavailable of ['directory_offline', 'http_error'] as const) {
      mode = unavailable;
      await ctrl.refresh();
      expect(ctrl.phase()).toBe('revoked');
      expect(ctrl.authenticated()).toBe(false);
    }

    ctrl.dispose();
  });

  it('refuses incomplete, preserved, cursor-looped, or coverage-regressing pages from overwriting an existing desktop snapshot while keeping mutateCatalog working', async () => {
    const scope: RuntimeScope = { hostID: 'local', lease: 'lease-integrity' };
    type PageMode = 'initial' | 'incomplete' | 'missing_scopes' | 'preserved' | 'regressed_coverage' | 'http_503' | 'advanced';
    let pageMode: PageMode = 'initial';
    const mutateCalls: Array<Record<string, unknown>> = [];

    const lane = makeFakeHostLane(scope, async (path, _method, body) => {
      if (path === '/api/yuri/swarm/status') {
        return {
          available: true,
          connected: true,
          accountState: 'active',
          self: {
            issuerId: 'iss',
            accountId: 'acc',
            networkId: 'net',
            appId: 'yuri',
            deviceId: 'dev-local',
            instanceId: 'gw-local',
          },
          devices: [
            { deviceId: 'dev-local', name: 'MacBook Pro', online: true, services: ['catalog', 'session'] },
            { deviceId: 'dev-peer', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
          ],
        };
      }
      if (path === '/api/yuri/swarm/catalog/mutate') {
        mutateCalls.push(body as Record<string, unknown>);
        return { ok: true };
      }
      if (path === '/api/yuri/swarm/catalog/page') {
        if (pageMode === 'http_503') {
          throw Object.assign(new Error('HTTP 503 mirror_not_ready'), { status: 503 });
        }
        const col = (body as { collection?: string })?.collection;
        const cov =
          pageMode === 'initial'
            ? { 'catalog:sessions': { 'gw-a': 5, 'gw-b': 3 } }
            : pageMode === 'regressed_coverage'
              ? { 'catalog:sessions': { 'gw-a': 4, 'gw-b': 6 } }
              : { 'catalog:sessions': { 'gw-a': 5, 'gw-b': 6 } };
        const complete = pageMode !== 'incomplete';
        const missingScopes = pageMode === 'missing_scopes' ? ['dir:/offline'] : [];
        const preserved = pageMode === 'preserved';

        if (col === 'projects') {
          return {
            requestId: 'p',
            servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
            revision: pageMode === 'initial' ? 1 : 2,
            coverage: cov,
            complete,
            missingScopes,
            data: {
              items: [{
                projectId: 'proj-peer',
                spaceId: 'sp',
                name: 'Peer Repo',
                locationIds: ['loc-1'],
                locations: [{
                  locationId: 'loc-1',
                  spaceId: 'sp',
                  projectId: 'proj-peer',
                  instance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
                  sourceDeviceName: 'Mac Studio',
                  workspaceRef: 'ws://peer',
                  createdAt: 1,
                  updatedAt: 2,
                }],
                createdAt: 1,
                updatedAt: 2,
                archivedAt: 0,
                revision: 1,
                anchor: 'p1',
              }],
              ...(preserved ? { preserved: true } : {}),
            },
          };
        }
        if (col === 'sessions') {
          const items =
            pageMode === 'initial'
              ? [
                  {
                    sid: 'sid-1', spaceId: 'sp', projectId: 'proj-peer', locationId: 'loc-1',
                    title: 'Keep One', sourceDeviceName: 'Mac Studio',
                    writer: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default', epoch: 1 },
                    contentRevision: 1, activityUpdatedAt: 2000, createdAt: 1000, updatedAt: 2000,
                    archivedAt: 0, readWatermark: 0, manualUnread: false, hasReplica: false, replicaRefs: [],
                    partitionScope: 'catalog:sessions', anchor: 's1',
                  },
                  {
                    sid: 'sid-2', spaceId: 'sp', projectId: 'proj-peer', locationId: 'loc-1',
                    title: 'Keep Two', sourceDeviceName: 'Mac Studio',
                    writer: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default', epoch: 1 },
                    contentRevision: 1, activityUpdatedAt: 1500, createdAt: 1000, updatedAt: 1500,
                    archivedAt: 0, readWatermark: 0, manualUnread: false, hasReplica: false, replicaRefs: [],
                    partitionScope: 'catalog:sessions', anchor: 's2',
                  },
                ]
              : pageMode === 'advanced'
                ? [
                    {
                      sid: 'sid-1', spaceId: 'sp', projectId: 'proj-peer', locationId: 'loc-1',
                      title: 'Keep One', sourceDeviceName: 'Mac Studio',
                      writer: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default', epoch: 1 },
                      contentRevision: 1, activityUpdatedAt: 2000, createdAt: 1000, updatedAt: 2000,
                      archivedAt: 0, readWatermark: 0, manualUnread: false, hasReplica: false, replicaRefs: [],
                      partitionScope: 'catalog:sessions', anchor: 's1',
                    },
                    {
                      sid: 'sid-2', spaceId: 'sp', projectId: 'proj-peer', locationId: 'loc-1',
                      title: 'Keep Two', sourceDeviceName: 'Mac Studio',
                      writer: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default', epoch: 1 },
                      contentRevision: 1, activityUpdatedAt: 1500, createdAt: 1000, updatedAt: 1500,
                      archivedAt: 0, readWatermark: 0, manualUnread: false, hasReplica: false, replicaRefs: [],
                      partitionScope: 'catalog:sessions', anchor: 's2',
                    },
                    {
                      sid: 'sid-3', spaceId: 'sp', projectId: 'proj-peer', locationId: 'loc-1',
                      title: 'New Three', sourceDeviceName: 'Mac Studio',
                      writer: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default', epoch: 1 },
                      contentRevision: 1, activityUpdatedAt: 3000, createdAt: 1000, updatedAt: 3000,
                      archivedAt: 0, readWatermark: 0, manualUnread: false, hasReplica: false, replicaRefs: [],
                      partitionScope: 'catalog:sessions', anchor: 's3',
                    },
                  ]
                : [];
          return {
            requestId: 's',
            servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
            revision: pageMode === 'initial' ? 1 : 2,
            coverage: cov,
            complete,
            missingScopes,
            data: { items, ...(preserved ? { preserved: true } : {}) },
          };
        }
        return {
          requestId: 't',
          servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
          revision: pageMode === 'initial' ? 1 : 2,
          coverage: cov,
          complete,
          missingScopes,
          data: { items: [], ...(preserved ? { preserved: true } : {}) },
        };
      }
      throw new Error(`unexpected ${path}`);
    });

    const ctrl = createDesktopSwarmCatalogController({
      hostLane: lane.controller,
      alive: () => true,
      localProjects: () => [],
      localSessions: () => [],
    });

    await new Promise(resolve => setTimeout(resolve, 20));
    expect(ctrl.snapshot().sessions.map(s => s.sid)).toEqual(['sid-1', 'sid-2']);

    for (const bad of ['incomplete', 'missing_scopes', 'preserved', 'regressed_coverage', 'http_503'] as const) {
      pageMode = bad;
      await ctrl.refresh();
      expect(ctrl.snapshot().sessions.map(s => s.sid)).toEqual(['sid-1', 'sid-2']);
    }

    // Local UI mutateCatalog still succeeds even while catalog page returns 503
    expect(await ctrl.mutateCatalog({ action: 'setPinned', sid: 'sid-1', pinned: true })).toBe(true);
    expect(mutateCalls).toHaveLength(1);

    // Complete snapshot with covering vector advances cleanly
    pageMode = 'advanced';
    await ctrl.refresh();
    expect(ctrl.snapshot().sessions.map(s => s.sid)).toEqual(['sid-1', 'sid-2', 'sid-3']);
    ctrl.dispose();
  });

  it('automatically refreshes desktop projects when pending approval activates without settings open, and stops polling on active/rejected/expired/cancel', async () => {
    vi.useFakeTimers();
    const scope: RuntimeScope = { hostID: 'local', lease: 'lease-pending-auto' };
    type ApprovalMode = 'signed_out' | 'pending' | 'active' | 'rejected' | 'expired';
    let mode: ApprovalMode = 'signed_out';
    let statusCalls = 0;

    const lane = makeFakeHostLane(scope, async (path, _method, body) => {
      if (path === '/api/yuri/swarm/status') {
        statusCalls += 1;
        if (mode === 'signed_out') {
          return { available: true, connected: false, accountState: 'signed_out', reason: 'not_signed_in', devices: [] };
        }
        if (mode === 'pending') {
          return {
            available: true,
            connected: false,
            accountState: 'pending',
            pendingJoinRequestId: 'jr-desktop-1',
            reason: 'pending_approval',
            devices: [],
          };
        }
        if (mode === 'rejected' || mode === 'expired') {
          return {
            available: true,
            connected: false,
            accountState: mode,
            reason: mode === 'rejected' ? 'rejected' : 'membership_expired',
            devices: [],
          };
        }
        return {
          available: true,
          connected: true,
          accountState: 'active',
          self: {
            issuerId: 'iss',
            accountId: 'alice',
            networkId: 'net-1',
            appId: 'yuri',
            deviceId: 'dev-local',
            instanceId: 'gw-local',
          },
          devices: [
            { deviceId: 'dev-local', name: 'MacBook Air', online: true, services: ['catalog', 'session'] },
            { deviceId: 'dev-peer', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
          ],
        };
      }
      if (path === '/api/yuri/swarm/catalog/page') {
        const col = (body as { collection?: string })?.collection;
        if (col === 'projects') {
          return {
            requestId: 'p',
            servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
            revision: 1,
            coverage: {},
            complete: true,
            missingScopes: [],
            data: {
              items: [
                {
                  projectId: 'proj-approved',
                  spaceId: 'sp',
                  name: 'Auto-Approved Project',
                  locationIds: ['loc-1'],
                  locations: [
                    {
                      locationId: 'loc-1',
                      spaceId: 'sp',
                      projectId: 'proj-approved',
                      instance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
                      sourceDeviceName: 'Mac Studio',
                      workspaceRef: 'ws://auto-approved',
                      createdAt: 1,
                      updatedAt: 2,
                    },
                  ],
                  createdAt: 1,
                  updatedAt: 2,
                  archivedAt: 0,
                  revision: 1,
                  anchor: 'p1',
                },
              ],
            },
          };
        }
        return {
          requestId: 's',
          servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
          revision: 1,
          coverage: {},
          complete: true,
          missingScopes: [],
          data: { items: [] },
        };
      }
      throw new Error(`unexpected ${path}`);
    });

    const ctrl = createDesktopSwarmCatalogController({
      hostLane: lane.controller,
      alive: () => true,
      localProjects: () => [],
      localSessions: () => [],
      pendingPollIntervalMs: 100,
    });

    // 1. Initial signed_out: zero idle polling
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(statusCalls).toBe(1);

    // 2. Redeem/signIn transitions Gateway to pending -> desktop observes without settings open
    mode = 'pending';
    emitHostEvent('desktop.swarm.authChanged', {
      hostID: 'local',
      path: '/api/yuri/swarm/account/redeemLoginTicket',
      method: 'POST',
      status: 200,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ctrl.status().accountState).toBe('pending');
    expect(ctrl.status().pendingJoinRequestId).toBe('jr-desktop-1');
    expect(ctrl.authenticated()).toBe(false);

    // Still pending after 1 poll tick
    const callsAtPendingStart = statusCalls;
    await vi.advanceTimersByTimeAsync(100);
    expect(statusCalls).toBeGreaterThan(callsAtPendingStart);
    expect(ctrl.authenticated()).toBe(false);

    // 3. Gateway finishes background auto-claim -> NO authChanged event, NO window focus change!
    //    Desktop controller automatically picks up connected state and updates remote projects.
    mode = 'active';
    await vi.advanceTimersByTimeAsync(100);
    expect(ctrl.phase()).toBe('connected');
    expect(ctrl.authenticated()).toBe(true);
    expect(ctrl.projection().remoteProjects).toHaveLength(1);
    expect(ctrl.projection().remoteProjects[0]?.label).toBe('Auto-Approved Project');

    // Pending polling MUST stop immediately once connected
    const callsAfterActive = statusCalls;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(statusCalls).toBe(callsAfterActive);
    ctrl.dispose();

    // 4. Restart while pending -> rejection/expiry stops polling cleanly without leaking timers
    for (const terminal of ['rejected', 'expired', 'signed_out'] as const) {
      mode = 'pending';
      statusCalls = 0;
      const ctrl2 = createDesktopSwarmCatalogController({
        hostLane: lane.controller,
        alive: () => true,
        localProjects: () => [],
        localSessions: () => [],
        pendingPollIntervalMs: 100,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(ctrl2.status().accountState).toBe('pending');
      mode = terminal;
      await vi.advanceTimersByTimeAsync(100);
      expect(ctrl2.status().accountState).toBe(terminal);
      expect(ctrl2.authenticated()).toBe(false);
      const callsAtTerminal = statusCalls;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(statusCalls).toBe(callsAtTerminal);
      ctrl2.dispose();
    }
  });
});
