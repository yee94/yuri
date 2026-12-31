import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSwarmServiceRouter, type SwarmRouterTransport, type SwarmServiceRequest } from './swarm-service-router';
import type { SwarmIdentity, SwarmNetworkEnvironment, SwarmRoute, SwarmStatus } from './swarm-types';
import { SWARM_REMOTE_HUB_ID, isSwarmRemoteTarget, parseSwarmScopeGeneration } from './swarm-catalog-client';

const mobileIdentity: SwarmIdentity = {
  issuerId: 'iss-1',
  accountId: 'acc-1',
  networkId: 'net-1',
  appId: 'yuri',
  deviceId: 'dev-phone',
  instanceId: 'inst-phone',
};

const onlineEnv: SwarmNetworkEnvironment = {
  online: true,
  transportType: 'wifi',
  lanAllowed: true,
  relayAllowed: true,
  offlineDirectAllowed: false,
  externalVpnActive: false,
};

const { nshState } = vi.hoisted(() => {
  const cleanups: Array<() => void> = [];
  let currentObserver: (() => void) | null = null;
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
    const run = () => {
      const prev = currentObserver;
      currentObserver = run;
      try {
        fn();
      } finally {
        currentObserver = prev;
      }
    };
    run();
  };
  return {
    nshState: {
      cleanups,
      signal,
      computed,
      untracked,
      effect,
      lifecycle: signal<'active' | 'background'>('active'),
      swarmStatusSig: signal<SwarmStatus>({
        available: false,
        connected: false,
        accountState: 'unconfigured',
        devices: [],
        reason: 'unconfigured',
        vpnFree: true,
      }),
      router: null as ReturnType<typeof createSwarmServiceRouter> | null,
      nativeTransport: null as {
        transport: SwarmRouterTransport;
        startWatch: (service: string, major?: number) => Promise<void>;
        hasWatched?: (service: string) => boolean;
        subscribeRoutes?: (listener: (event: { service: string; type: 'snapshot' | 'added' | 'changed' | 'removed' | 'stale' | 'network'; reason?: string }) => void) => () => void;
      } | null,
    },
  };
});

vi.mock('nsh', () => ({
  batch: (fn: () => void) => fn(),
  cleanup: (fn: () => void) => nshState.cleanups.push(fn),
  computed: nshState.computed,
  effect: nshState.effect,
  signal: nshState.signal,
  untracked: nshState.untracked,
  lifecycle: nshState.lifecycle,
  host: { available: () => false, on: () => () => {} },
}));

vi.mock('./state', () => ({
  swarmStatus: () => nshState.swarmStatusSig(),
  swarmCatalogState: () =>
    nshState.router?.state() ?? {
      connected: false,
      offline: false,
      activeCatalogInstances: {},
      seenCoverage: {},
      missingScopes: [],
      lastUpdatedAt: 0,
      lastError: null,
    },
  getSwarmServiceRouter: () => nshState.router,
  getNativeSwarmTransport: () => nshState.nativeTransport,
}));

import { createMobileSwarmCatalogController } from './mobile-swarm-controller';

function makeCatalogRoute(deviceId = 'dev-mac', instanceId = 'gw-mac'): SwarmRoute {
  return {
    offer: {
      id: `offer-cat-${deviceId}`,
      service: 'catalog',
      instanceId,
      deviceId,
      revision: '1',
      expiresAt: Date.now() + 60_000,
      major: 1,
      metadata: {
        spaceId: 'space-1',
        mirrorReady: true,
        coverage: { projects: { [deviceId]: 1 }, 'sessions:active': { [deviceId]: 1 } },
      },
    },
    path: 'lan',
    endpoint: 'http://127.0.0.1:9001',
    observedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
}

describe('mobile-swarm-controller (Swarm-only catalog, offline cache, revocation cleanup)', () => {
  beforeEach(() => {
    while (nshState.cleanups.length) nshState.cleanups.pop()?.();
    nshState.lifecycle.set('active');
    nshState.router = null;
    nshState.nativeTransport = null;
    nshState.swarmStatusSig.set({
      available: false,
      connected: false,
      accountState: 'unconfigured',
      devices: [],
      reason: 'unconfigured',
      vpnFree: true,
    });
  });

  it('stays completely silent when Swarm is not selected (0 requests, 0 streams)', async () => {
    const requestSpy = vi.fn();
    const openStreamSpy = vi.fn(() => ({ close: vi.fn() }));
    const transport: SwarmRouterTransport = {
      identity: () => null,
      networkEnvironment: () => onlineEnv,
      listRoutes: () => [makeCatalogRoute()],
      request: requestSpy,
      openStream: openStreamSpy,
      verifyAuthority: async () => ({ valid: false }),
    };
    nshState.router = createSwarmServiceRouter({ transport });
    nshState.nativeTransport = { transport, startWatch: vi.fn(async () => {}) };

    const ctrl = createMobileSwarmCatalogController({ active: () => true });
    await Promise.resolve();

    expect(ctrl.selected()).toBe(false);
    expect(ctrl.active()).toBe(false);
    expect(ctrl.entries()).toEqual([]);
    expect(ctrl.taskRows()).toEqual([]);
    expect(requestSpy).not.toHaveBeenCalled();
    expect(openStreamSpy).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it('projects Swarm catalog, preserves same-account cache with explicit offline on disconnect, and purges completely on revocation', async () => {
    let sessionTitle = 'Initial Swarm Task';
    let watchCb: Parameters<SwarmRouterTransport['openStream']>[2] | null = null;
    const streamClose = vi.fn();
    const mutations: unknown[] = [];
    const route = makeCatalogRoute('dev-mac', 'gw-mac');

    const transport: SwarmRouterTransport = {
      identity: () => (nshState.swarmStatusSig().connected ? mobileIdentity : null),
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'catalog' ? [route] : []),
      async request<T>(_route: SwarmRoute, req: SwarmServiceRequest) {
        if (req.path === '/mutate') {
          mutations.push(req.body);
          return { status: 200, headers: {}, body: { ok: true } as T };
        }
        const col = String((req.body as Record<string, unknown>)?.collection ?? 'sessions');
        const cov = { projects: { 'dev-mac': 1 }, 'sessions:active': { 'dev-mac': 1 } };
        if (col === 'projects') {
          return {
            status: 200,
            headers: {},
            body: {
              requestId: 'p1',
              servingInstance: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'default' },
              revision: '2',
              coverage: cov,
              complete: true,
              missingScopes: [],
              data: {
                items: [
                  {
                    projectId: 'proj-mac',
                    spaceId: 'space-1',
                    name: 'Yuri Core',
                    locationIds: ['loc-mac'],
                    locations: [
                      {
                        locationId: 'loc-mac',
                        spaceId: 'space-1',
                        projectId: 'proj-mac',
                        instance: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'default' },
                        workspaceRef: 'ws://yuri-core',
                        createdAt: 10,
                        updatedAt: 20,
                      },
                    ],
                    createdAt: 10,
                    updatedAt: 20,
                    archivedAt: 0,
                    revision: 2,
                    anchor: 'proj-mac',
                  },
                ],
              },
            } as T,
          };
        }
        if (col === 'sessions' || col === 'tasks') {
          return {
            status: 200,
            headers: {},
            body: {
              requestId: 's1',
              servingInstance: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'default' },
              revision: '2',
              coverage: cov,
              complete: true,
              missingScopes: [],
              data: {
                items: [
                  {
                    sid: 'sid-1',
                    spaceId: 'space-1',
                    projectId: 'proj-mac',
                    locationId: 'loc-mac',
                    title: sessionTitle,
                    writer: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'rt-1', epoch: 4 },
                    contentRevision: 5,
                    activityUpdatedAt: 1000,
                    createdAt: 500,
                    updatedAt: 1000,
                    archivedAt: 0,
                    pinnedAt: 800,
                    readWatermark: 500,
                    manualUnread: false,
                    hasReplica: false,
                    replicaRefs: [],
                    partitionScope: 'sessions:active',
                    anchor: 'sid-1',
                  },
                ],
              },
            } as T,
          };
        }
        return {
          status: 200,
          headers: {},
          body: { requestId: 'e1', servingInstance: 'gw-mac', revision: '2', coverage: cov, complete: true, missingScopes: [], data: { items: [] } } as T,
        };
      },
      openStream(_r, _req, cb) {
        watchCb = cb;
        return { close: streamClose };
      },
      verifyAuthority: async () => ({ valid: true }),
    };

    nshState.router = createSwarmServiceRouter({ transport });
    nshState.nativeTransport = { transport, startWatch: vi.fn(async () => {}) };
    nshState.swarmStatusSig.set({
      available: true,
      connected: true,
      accountState: 'active',
      self: mobileIdentity,
      membershipEpoch: 1,
      devices: [
        { deviceId: 'dev-phone', name: 'iPhone', online: true, services: [] },
        { deviceId: 'dev-mac', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
      ],
      vpnFree: true,
    });

    const ctrl = createMobileSwarmCatalogController({ active: () => true, watchDebounceMs: 0 });
    await ctrl.refresh();

    expect(ctrl.selected()).toBe(true);
    expect(ctrl.offline()).toBe(false);
    expect(ctrl.entries()).toHaveLength(1);
    const entry = ctrl.entries()[0]!;
    expect(isSwarmRemoteTarget(entry.target)).toBe(true);
    expect(entry.project.label).toBe('Yuri Core');
    expect(entry.host?.name).toBe('Mac Studio');
    expect(ctrl.state(entry.key).rows[0]?.title).toBe('Initial Swarm Task');

    const openTarget = ctrl.open(entry.key, ctrl.state(entry.key).rows[0]!);
    expect(openTarget?.hubId).toBe(SWARM_REMOTE_HUB_ID);
    expect(parseSwarmScopeGeneration(openTarget?.scopeGeneration)).toEqual({
      runtimeId: 'rt-1',
      writerEpoch: 4,
      locationId: 'loc-mac',
    });

    // Live watch delta refreshes title
    sessionTitle = 'Renamed via Swarm Watch';
    watchCb?.onEvent({ type: 'changed', data: { scope: 'sessions:active', revision: 3, keys: ['sid-1'], vector: { 'dev-mac': 3 } } });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(ctrl.state(entry.key).rows[0]?.title).toBe('Renamed via Swarm Watch');

    // Catalog mutation forwards to /mutate
    expect(await ctrl.mutateSwarm({ action: 'setPinned', sid: 'sid-1', pinned: false })).toBe(true);
    expect(mutations).toEqual([{ action: 'setPinned', sid: 'sid-1', pinned: false }]);

    // Persist collapsed preference for this account
    ctrl.setCollapsed(entry.project.id, true);
    expect(ctrl.collapsed(entry.project.id)).toBe(true);

    // Same authorized account disconnects transiently -> MUST keep same-account cache AND report explicit offline
    nshState.swarmStatusSig.set({
      available: true,
      connected: false,
      accountState: 'active',
      issuerId: 'iss-1',
      accountId: 'acc-1',
      networkId: 'net-1',
      deviceId: 'dev-phone',
      instanceId: 'inst-phone',
      devices: [],
      reason: 'network_offline',
      vpnFree: true,
    });
    expect(ctrl.selected()).toBe(true);
    expect(ctrl.offline()).toBe(true);
    expect(ctrl.entries()).toHaveLength(1);
    expect(ctrl.entries()[0]?.host?.state).toBe('offline');
    expect(ctrl.state(entry.key).rows[0]?.title).toBe('Renamed via Swarm Watch');
    expect(streamClose).toHaveBeenCalled();

    // Switching to a DIFFERENT issuer with the SAME accountId & networkId MUST purge previous issuer's entries & collapsed prefs
    const otherIssuerIdentity: SwarmIdentity = {
      ...mobileIdentity,
      issuerId: 'iss-2',
    };
    nshState.swarmStatusSig.set({
      available: true,
      connected: false,
      accountState: 'active',
      self: otherIssuerIdentity,
      devices: [],
      reason: 'network_offline',
      vpnFree: true,
    });
    expect(ctrl.entries()).toEqual([]);
    expect(ctrl.collapsed(entry.project.id)).toBeUndefined();

    // Revocation -> MUST immediately purge all entries, tasks, collapsed prefs, and offline state
    nshState.swarmStatusSig.set({
      available: true,
      connected: false,
      accountState: 'revoked',
      devices: [],
      reason: 'revoked',
      vpnFree: true,
    });
    expect(ctrl.selected()).toBe(false);
    expect(ctrl.offline()).toBe(false);
    expect(ctrl.entries()).toEqual([]);
    expect(ctrl.taskRows()).toEqual([]);
    expect(ctrl.collapsed(entry.project.id)).toBeUndefined();
    ctrl.dispose();
  });

  it('refuses to overwrite an existing trusted mobile snapshot when a subsequent refresh returns an incomplete or lagging mirror page', async () => {
    let phase: 'good' | 'incomplete_sessions' | 'unready_only' = 'good';
    const readyRoute = makeCatalogRoute('dev-mac', 'gw-mac');
    const unreadyRoute: SwarmRoute = {
      ...readyRoute,
      offer: {
        ...readyRoute.offer,
        id: 'offer-unready',
        instanceId: 'gw-unready',
        deviceId: 'dev-unready',
        metadata: { spaceId: 'space-1', mirrorReady: false, coverage: { projects: { 'dev-mac': 9 } } },
      },
    };

    const transport: SwarmRouterTransport = {
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => {
        if (service !== 'catalog') return [];
        return phase === 'unready_only' ? [unreadyRoute] : [readyRoute];
      },
      async request<T>(_route: SwarmRoute, req: SwarmServiceRequest) {
        const col = String((req.body as Record<string, unknown>)?.collection ?? 'sessions');
        const cov = { projects: { 'dev-mac': 1 }, 'sessions:active': { 'dev-mac': 1 } };
        if (col === 'projects') {
          return {
            status: 200,
            headers: {},
            body: {
              requestId: 'p1',
              servingInstance: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'default' },
              revision: '1',
              coverage: cov,
              complete: true,
              missingScopes: [],
              data: {
                items: [{
                  projectId: 'proj-mac',
                  spaceId: 'space-1',
                  name: 'Yuri Core',
                  locationIds: ['loc-mac'],
                  locations: [{
                    locationId: 'loc-mac',
                    spaceId: 'space-1',
                    projectId: 'proj-mac',
                    instance: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'default' },
                    workspaceRef: 'ws://yuri-core',
                    createdAt: 10,
                    updatedAt: 20,
                  }],
                  createdAt: 10,
                  updatedAt: 20,
                  archivedAt: 0,
                  revision: 1,
                  anchor: 'proj-mac',
                }],
              },
            } as T,
          };
        }
        if (col === 'sessions') {
          if (phase === 'incomplete_sessions') {
            return {
              status: 200,
              headers: {},
              body: {
                requestId: 's-bad',
                servingInstance: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'default' },
                revision: '2',
                coverage: cov,
                complete: false,
                missingScopes: ['sessions:active'],
                data: { items: [] },
              } as T,
            };
          }
          return {
            status: 200,
            headers: {},
            body: {
              requestId: 's-ok',
              servingInstance: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'default' },
              revision: '1',
              coverage: cov,
              complete: true,
              missingScopes: [],
              data: {
                items: [{
                  sid: 'sid-keep-1',
                  spaceId: 'space-1',
                  projectId: 'proj-mac',
                  locationId: 'loc-mac',
                  title: 'Must Not Disappear',
                  writer: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'rt-1', epoch: 1 },
                  contentRevision: 1,
                  activityUpdatedAt: 1000,
                  createdAt: 500,
                  updatedAt: 1000,
                  archivedAt: 0,
                  readWatermark: 500,
                  manualUnread: false,
                  hasReplica: false,
                  replicaRefs: [],
                  partitionScope: 'sessions:active',
                  anchor: 'sid-keep-1',
                }],
              },
            } as T,
          };
        }
        return {
          status: 200,
          headers: {},
          body: { requestId: 'e', servingInstance: 'gw-mac', revision: '1', coverage: cov, complete: true, missingScopes: [], data: { items: [] } } as T,
        };
      },
      openStream: () => ({ close: () => {} }),
      verifyAuthority: async () => ({ valid: true }),
    };

    nshState.router = createSwarmServiceRouter({ transport });
    nshState.nativeTransport = { transport, startWatch: vi.fn(async () => {}) };
    nshState.swarmStatusSig.set({
      available: true,
      connected: true,
      accountState: 'active',
      self: mobileIdentity,
      membershipEpoch: 1,
      devices: [
        { deviceId: 'dev-phone', name: 'iPhone', online: true, services: [] },
        { deviceId: 'dev-mac', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
      ],
      vpnFree: true,
    });

    const ctrl = createMobileSwarmCatalogController({ active: () => true, watchDebounceMs: 0 });
    await ctrl.refresh();
    const key = ctrl.entries()[0]!.key;
    expect(ctrl.state(key).rows.map(r => r.id)).toEqual(['sid-keep-1']);

    // Subsequent refresh returns incomplete sessions page -> MUST preserve sid-keep-1!
    phase = 'incomplete_sessions';
    await ctrl.refresh(true);
    expect(ctrl.entries()).toHaveLength(1);
    expect(ctrl.state(key).rows.map(r => r.id)).toEqual(['sid-keep-1']);

    // All ready mirrors disappear leaving only unready mirror -> MUST preserve cached snapshot & report offline
    phase = 'unready_only';
    await ctrl.refresh(true);
    expect(ctrl.offline()).toBe(true);
    expect(ctrl.syncing()).toBe(true);
    expect(ctrl.catalogPhase()).toBe('ready');
    expect(ctrl.entries()).toHaveLength(1);
    expect(ctrl.state(key).rows.map(r => r.id)).toEqual(['sid-keep-1']);
    ctrl.dispose();
  });

  it('auto-recovers on swarm.watch.event (empty/unready -> ready, failover switch, drop) without request storm on status or redundant route updates', async () => {
    type RouteEvent = { service: string; type: 'snapshot' | 'added' | 'changed' | 'removed' | 'stale' | 'network'; reason?: string };
    const routeListeners = new Set<(event: RouteEvent) => void>();
    const emitRoute = (event: RouteEvent) => {
      for (const fn of [...routeListeners]) fn(event);
    };

    const unreadyMac: SwarmRoute = {
      ...makeCatalogRoute('dev-mac', 'gw-mac'),
      offer: {
        ...makeCatalogRoute('dev-mac', 'gw-mac').offer,
        id: 'offer-cat-dev-mac',
        revision: '1',
        metadata: { spaceId: 'space-1', mirrorReady: false },
      },
    };
    const readyMac: SwarmRoute = {
      ...makeCatalogRoute('dev-mac', 'gw-mac'),
      offer: {
        ...makeCatalogRoute('dev-mac', 'gw-mac').offer,
        id: 'offer-cat-dev-mac',
        revision: '2',
        metadata: { spaceId: 'space-1', mirrorReady: true, coverage: { projects: { 'dev-mac': 1 }, 'sessions:active': { 'dev-mac': 1 } } },
      },
    };
    const readyLinux: SwarmRoute = {
      ...makeCatalogRoute('dev-linux', 'gw-linux'),
      offer: {
        ...makeCatalogRoute('dev-linux', 'gw-linux').offer,
        id: 'offer-cat-dev-linux',
        revision: '3',
        metadata: { spaceId: 'space-1', mirrorReady: true, coverage: { projects: { 'dev-mac': 1, 'dev-linux': 1 }, 'sessions:active': { 'dev-mac': 1, 'dev-linux': 1 } } },
      },
    };

    let currentRoutes: SwarmRoute[] = [unreadyMac];
    let watchedCatalog = false;
    const requestedInstances: string[] = [];
    const openedStreams: Array<{ instanceId: string; closed: boolean; cb: Parameters<SwarmRouterTransport['openStream']>[2] }> = [];
    const startWatchSpy = vi.fn(async (svc: string) => {
      if (svc === 'catalog') watchedCatalog = true;
    });

    const transport: SwarmRouterTransport = {
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'catalog' ? currentRoutes : []),
      async request<T>(route: SwarmRoute, req: SwarmServiceRequest) {
        requestedInstances.push(`${route.offer.instanceId}:${String((req.body as Record<string, unknown>)?.collection ?? req.path)}`);
        const col = String((req.body as Record<string, unknown>)?.collection ?? 'sessions');
        const cov = { projects: { 'dev-mac': 1 }, 'sessions:active': { 'dev-mac': 1 } };
        if (col === 'projects') {
          return {
            status: 200,
            headers: {},
            body: {
              requestId: 'p',
              servingInstance: { deviceId: route.offer.deviceId, gatewayId: route.offer.instanceId, runtimeId: 'default' },
              revision: '2',
              coverage: cov,
              complete: true,
              missingScopes: [],
              data: {
                items: [{
                  projectId: 'proj-sync',
                  spaceId: 'space-1',
                  name: route.offer.instanceId === 'gw-linux' ? 'Switched Repo' : 'Initial Repo',
                  locationIds: ['loc-1'],
                  locations: [{
                    locationId: 'loc-1',
                    spaceId: 'space-1',
                    projectId: 'proj-sync',
                    instance: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'default' },
                    workspaceRef: 'ws://proj-sync',
                    createdAt: 1,
                    updatedAt: 2,
                  }],
                  createdAt: 1,
                  updatedAt: 2,
                  archivedAt: 0,
                  revision: 2,
                  anchor: 'proj-sync',
                }],
              },
            } as T,
          };
        }
        return {
          status: 200,
          headers: {},
          body: { requestId: 'e', servingInstance: route.offer.instanceId, revision: '2', coverage: cov, complete: true, missingScopes: [], data: { items: [] } } as T,
        };
      },
      openStream(route, _req, cb) {
        const entry = { instanceId: route.offer.instanceId, closed: false, cb };
        openedStreams.push(entry);
        return {
          close() {
            entry.closed = true;
          },
        };
      },
      verifyAuthority: async () => ({ valid: true }),
    };

    nshState.router = createSwarmServiceRouter({ transport });
    nshState.nativeTransport = {
      transport,
      startWatch: startWatchSpy,
      hasWatched: svc => svc === 'catalog' && watchedCatalog,
      subscribeRoutes: fn => {
        routeListeners.add(fn);
        return () => routeListeners.delete(fn);
      },
    };
    nshState.swarmStatusSig.set({
      available: true,
      connected: true,
      accountState: 'active',
      self: mobileIdentity,
      membershipEpoch: 1,
      devices: [
        { deviceId: 'dev-phone', name: 'iPhone', online: true, services: [] },
        { deviceId: 'dev-mac', name: 'Mac Studio', online: true, mirrorReady: false, services: ['catalog'] },
      ],
      vpnFree: true,
    });

    const ctrl = createMobileSwarmCatalogController({ active: () => true, watchDebounceMs: 0, recoveryBaseMs: 60_000 });
    await new Promise(resolve => setTimeout(resolve, 20));

    // 1. Only mirrorReady=false offer -> syncing (NOT empty, NOT storming)
    expect(ctrl.syncing()).toBe(true);
    expect(ctrl.catalogPhase()).toBe('syncing');
    expect(ctrl.entries()).toEqual([]);
    expect(requestedInstances).toEqual([]);
    const initialWatchCalls = startWatchSpy.mock.calls.length;
    expect(initialWatchCalls).toBe(1);

    // Status churn while syncing MUST NOT trigger a request or startWatch storm!
    for (let i = 0; i < 4; i++) {
      nshState.swarmStatusSig.set({
        available: true,
        connected: true,
        accountState: 'active',
        self: mobileIdentity,
        membershipEpoch: 1,
        pendingCount: i,
        devices: [
          { deviceId: 'dev-phone', name: 'iPhone', online: true, services: [] },
          { deviceId: 'dev-mac', name: 'Mac Studio', online: true, mirrorReady: false, services: ['catalog'] },
        ],
        vpnFree: true,
      });
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(requestedInstances).toEqual([]);
    expect(startWatchSpy).toHaveBeenCalledTimes(initialWatchCalls);

    // 2. swarm.watch.event transitions mirrorReady false -> true -> auto-recovers!
    currentRoutes = [readyMac];
    emitRoute({ service: 'catalog', type: 'changed' });
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(ctrl.syncing()).toBe(false);
    expect(ctrl.offline()).toBe(false);
    expect(ctrl.catalogPhase()).toBe('ready');
    expect(ctrl.entries().map(e => e.project.label)).toEqual(['Initial Repo']);
    expect(openedStreams.map(s => s.instanceId)).toEqual(['gw-mac']);
    const reqCountAfterFirstReady = requestedInstances.length;

    // Adding an extra standby mirror while active mirror is healthy MUST NOT trigger refetch storm!
    currentRoutes = [readyMac, readyLinux];
    emitRoute({ service: 'catalog', type: 'added' });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(requestedInstances.length).toBe(reqCountAfterFirstReady);

    // 3. Active mirror gw-mac drops, leaving gw-linux -> closes old stream and switches automatically!
    currentRoutes = [readyLinux];
    emitRoute({ service: 'catalog', type: 'removed' });
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(openedStreams[0]?.closed).toBe(true);
    expect(openedStreams.at(-1)?.instanceId).toBe('gw-linux');
    expect(ctrl.entries().map(e => e.project.label)).toEqual(['Switched Repo']);
    expect(ctrl.offline()).toBe(false);

    // 4. All ready mirrors disappear (drop) -> closes watch stream, preserves cache, zero extra catalog fetches!
    const reqCountBeforeDrop = requestedInstances.length;
    currentRoutes = [];
    emitRoute({ service: 'catalog', type: 'removed' });
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(openedStreams.at(-1)?.closed).toBe(true);
    expect(ctrl.offline()).toBe(true);
    expect(ctrl.entries().map(e => e.project.label)).toEqual(['Switched Repo']);
    expect(requestedInstances.length).toBe(reqCountBeforeDrop);
    ctrl.dispose();
  });

  it('distinguishes authoritative empty catalog vs offline without cache vs syncing, and recovers without watch events via foreground single-flight backoff', async () => {
    let availableRoutes: SwarmRoute[] = [];
    let watchCalls = 0;
    let pageCalls = 0;
    let streamCount = 0;
    const readyMac = makeCatalogRoute('dev-mac', 'gw-mac');

    const transport: SwarmRouterTransport = {
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'catalog' ? availableRoutes : []),
      async request<T>(route: SwarmRoute) {
        pageCalls += 1;
        return {
          status: 200,
          headers: {},
          body: {
            requestId: `r-${pageCalls}`,
            servingInstance: { deviceId: route.offer.deviceId, gatewayId: route.offer.instanceId, runtimeId: 'default' },
            revision: '1',
            coverage: { projects: { 'dev-mac': 1 }, 'sessions:active': { 'dev-mac': 1 } },
            complete: true,
            missingScopes: [],
            data: { items: [] },
          } as T,
        };
      },
      openStream(_route, _req, cb) {
        streamCount += 1;
        queueMicrotask(() => cb.onReady(readyMac));
        return { close: vi.fn() };
      },
      verifyAuthority: async () => ({ valid: true }),
    };

    nshState.router = createSwarmServiceRouter({ transport });
    nshState.nativeTransport = {
      transport,
      startWatch: async svc => {
        if (svc !== 'catalog') return;
        watchCalls += 1;
        // Simulate Android/legacy bridge where no watch event fires: route appears on 2nd watch call.
        if (watchCalls >= 2) {
          availableRoutes = [readyMac];
        }
      },
      hasWatched: () => watchCalls > 0,
    };
    nshState.swarmStatusSig.set({
      available: true,
      connected: true,
      accountState: 'active',
      self: mobileIdentity,
      membershipEpoch: 1,
      devices: [{ deviceId: 'dev-phone', name: 'iPhone', online: true, services: [] }],
      vpnFree: true,
    });

    const ctrl = createMobileSwarmCatalogController({
      active: () => true,
      watchDebounceMs: 0,
      recoveryBaseMs: 25,
      recoveryMaxMs: 100,
    });

    await new Promise(resolve => setTimeout(resolve, 10));
    // Initially no mirror online & no cache -> MUST be 'offline', NOT 'empty'
    expect(ctrl.catalogPhase()).toBe('offline');
    expect(ctrl.syncing()).toBe(false);
    expect(watchCalls).toBe(1);

    // Backgrounding pauses recovery completely
    nshState.lifecycle.set('background');
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(watchCalls).toBe(1);

    // Returning to foreground runs single-flight backoff recovery -> discovers mirror -> authoritative empty catalog!
    nshState.lifecycle.set('active');
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(ctrl.catalogPhase()).toBe('empty');
    expect(ctrl.offline()).toBe(false);
    expect(ctrl.syncing()).toBe(false);
    expect(streamCount).toBe(1);

    // Once recovered and watch stream is healthy, backoff MUST stop (zero steady-state polling!)
    const watchAfterRecovery = watchCalls;
    const pagesAfterRecovery = pageCalls;
    await new Promise(resolve => setTimeout(resolve, 90));
    expect(watchCalls).toBe(watchAfterRecovery);
    expect(pageCalls).toBe(pagesAfterRecovery);
    ctrl.dispose();
  });
});
