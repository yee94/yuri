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
});
