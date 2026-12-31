import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureIssuedStream, issuedStream, resetIssuedStreams } from './tests/session-stream-fixture';

const harness = vi.hoisted(() => ({
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
  cleanups: [] as Array<() => void>,
  effects: [] as Array<() => void | (() => void)>,
  disposers: [] as Array<() => void>,
  lifecycle: 'active',
  locale: 'en-US',
  available: true,
  call: vi.fn(),
  storage: new Map<string, string>(),
  getItem: vi.fn(),
  setItem: vi.fn(),
}));

vi.mock('nsh', () => ({
  batch: <T>(work: () => T) => work(),
  Storage: {
    getItem: harness.getItem,
    setItem: harness.setItem,
    removeItem: async (key: string) => { harness.storage.delete(key); },
  },
  signal: <T>(initial: T) => {
    let value = initial;
    return Object.assign(() => value, {
      set: (next: T) => { value = next; },
      update: (fn: (prev: T) => T) => { value = fn(value); },
    });
  },
  lifecycle: () => harness.lifecycle,
  locale: () => harness.locale,
  untracked: <T>(work: () => T) => work(),
  effect: (work: () => void | (() => void)) => {
    harness.effects.push(work);
    const stop = work();
    if (stop) harness.disposers.push(stop);
  },
  cleanup: (work: () => void) => harness.cleanups.push(work),
  host: {
    available: () => harness.available,
    call: harness.call,
    on: (name: string, work: (payload: unknown) => void) => {
      const listeners = harness.listeners.get(name) ?? new Set();
      listeners.add(work);
      harness.listeners.set(name, listeners);
      return () => { listeners.delete(work); };
    },
  },
}));

const emit = (type: string, body: Record<string, unknown>, key = 'chat') => {
  if (type === 'server.connected') {
    for (const listener of harness.listeners.get('runtime.event') ?? []) {
      listener({ ...issuedStream(harness.call, key), type: 'reconnected' });
    }
  }
  for (const listener of harness.listeners.get('runtime.event') ?? []) {
    listener({ ...issuedStream(harness.call, key), data: JSON.stringify({ type, data: body }) });
  }
};

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

const fixtureScope = { hostID: 'one', lease: 'one-lease' };

beforeEach(() => {
  vi.resetModules();
  harness.lifecycle = 'active';
  harness.available = true;
  harness.listeners.clear();
  harness.cleanups = [];
  harness.effects = [];
  harness.disposers = [];
  harness.storage.clear();
  resetIssuedStreams(harness.call);
  harness.getItem.mockReset().mockImplementation(async (key: string) => harness.storage.get(key) ?? null);
  harness.setItem.mockReset().mockImplementation(async (key: string, value: string) => { harness.storage.set(key, value); });
  harness.call.mockReset().mockImplementation(async (name: string, input: Record<string, unknown>) => {
    if (name === 'runtime.stream') captureIssuedStream(harness.call, input);
    if (name === 'connection.list') {
      return {
        connections: [{ id: 'one', url: 'https://host.example', label: 'Host', lastUsedAt: 0 }],
        selected: 'one',
        runtimeScope: fixtureScope,
      };
    }
    if (name === 'runtime.request') {
      const path = String(input.path ?? '');
      if (path.includes('/message?')) return { status: 200, body: { data: [{ id: 'm1', type: 'user', text: 'hello' }] } };
      if (path.startsWith('/api/session/s?')) return { status: 200, body: { id: 's', title: 'Session' } };
      if (path === '/api/session/active') return { status: 200, body: {} };
      return { status: 200, body: [] };
    }
    if (name === 'swarm.status') {
      throw new Error("nsh/host: 'swarm.status' not granted");
    }
    return true;
  });
});

afterEach(() => {
  harness.disposers.forEach(stop => stop());
  harness.cleanups.forEach(stop => stop());
});

describe('swarm-bridge & state.ts integration (Y3)', () => {
  it('never fabricates a connected status when native bridge is unavailable or ungranted', async () => {
    const bridge = await import('./swarm-bridge');
    const status = await bridge.readSwarmStatus();
    expect(status.available).toBe(false);
    expect(status.connected).toBe(false);
    expect(status.devices).toEqual([]);
    expect(status.vpnFree).toBe(true);
    expect(status.reason).toBeTruthy();

    harness.available = false;
    const noHost = await bridge.readSwarmStatus();
    expect(noHost.available).toBe(false);
    expect(noHost.connected).toBe(false);
    expect(noHost.reason).toBe('native_bridge_unavailable');
  });

  it('switches catalog service node via state.switchCatalogServiceNode without calling connection.select or disrupting an open chat stream or draft', async () => {
    const state = await import('./state');
    const { createSwarmServiceRouter } = await import('./swarm-service-router');
    await state.loadConnections();

    const epochBefore = state.epoch();
    const chat = state.createChat({ kind: 'session', id: 's', title: 'Session', directory: '/repo' });
    emit('server.connected', {});
    await flush();

    // User has typed a draft in the active session
    expect(chat.setDraftText('unsent user draft that must survive catalog switch')).toBe(true);

    let activeNode = 'inst-a';
    const now = Date.now();
    const router = createSwarmServiceRouter({
      transport: {
        now: () => now,
        identity: () => ({
          issuerId: 'issuer-1', accountId: 'acct-1', networkId: 'net-1',
          appId: 'yuri', deviceId: 'm1', instanceId: 'm1-inst',
        }),
        networkEnvironment: () => ({
          online: true, transportType: 'wifi', lanAllowed: true, relayAllowed: true,
          offlineDirectAllowed: true, externalVpnActive: false,
        }),
        listRoutes: () => [{
          offer: {
            id: `cat-${activeNode}`, service: 'catalog', instanceId: activeNode, deviceId: `dev-${activeNode}`,
            revision: 'r1', expiresAt: now + 60_000, major: 1, features: ['page'],
            metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: 8, b: 6 } } },
          },
          path: 'lan', observedAt: now, expiresAt: now + 60_000,
        }],
        async request(route) {
          return {
            status: 200, headers: {},
            body: {
              requestId: 'r1', servingInstance: route.offer.instanceId, revision: 'rev-1',
              coverage: { 'catalog/main': { a: 8, b: 6 } }, complete: true, missingScopes: [],
              data: { items: [] },
            },
          };
        },
        openStream: () => ({ close() {} }),
        async verifyAuthority() { return { valid: true, membershipEpoch: 1 }; },
      },
    });

    const unbind = state.bindSwarmServiceRouter(router);
    try {
      await router.queryCatalogPage({ collection: 'sessions' });
      expect(state.swarmCatalogState().activeCatalogInstances.sessions).toBe('inst-a');

      // Switch catalog to inst-b
      activeNode = 'inst-b';
      const result = await state.switchCatalogServiceNode({ collection: 'sessions' });
      expect(result.switched).toBe(true);
      expect(result.servingInstance).toBe('inst-b');
      expect(state.swarmCatalogState().activeCatalogInstances.sessions).toBe('inst-b');

      // Whole-window connection.select must NEVER have been called, epoch unchanged, draft intact
      const selectCalls = harness.call.mock.calls.filter(([name]) => name === 'connection.select');
      expect(selectCalls).toHaveLength(0);
      expect(state.epoch()).toBe(epochBefore);
      expect(chat.draft()).toBe('unsent user draft that must survive catalog switch');
    } finally {
      unbind();
    }
  });

  it('retires swarm account state cleanly by full verified identity on signOut/revocation and never clears a newly activated identity during async retirement', async () => {
    const state = await import('./state');
    const { createSwarmServiceRouter } = await import('./swarm-service-router');
    const idAlpha = {
      issuerId: 'issuer-alpha',
      accountId: 'acct-1',
      networkId: 'net-1',
      appId: 'yuri',
      deviceId: 'dev-phone',
      instanceId: 'inst-phone',
    } as const;
    const idBetaSameAccount = {
      issuerId: 'issuer-beta',
      accountId: 'acct-1',
      networkId: 'net-1',
      appId: 'yuri',
      deviceId: 'dev-phone',
      instanceId: 'inst-phone',
    } as const;

    let releaseRetire: (() => void) | null = null;
    const retireSpy = vi.fn(async () => {
      if (releaseRetire) {
        await new Promise<void>(resolve => {
          const prev = releaseRetire;
          releaseRetire = () => { prev?.(); resolve(); };
        });
      }
    });
    const router = createSwarmServiceRouter({
      transport: {
        identity: () => null,
        networkEnvironment: () => ({
          online: false, transportType: 'none', lanAllowed: false, relayAllowed: false,
          offlineDirectAllowed: false, externalVpnActive: false,
        }),
        listRoutes: () => [],
        request: async () => { throw new Error('offline'); },
        openStream: () => ({ close() {} }),
        verifyAuthority: async () => ({ valid: false, reason: 'revoked' }),
      },
    });
    const wrappedRouter = { ...router, retireIdentity: retireSpy };
    const unbind = state.bindSwarmServiceRouter(wrappedRouter);
    try {
      await state.retireSwarmAccount(idAlpha);
      expect(retireSpy).toHaveBeenCalledWith(idAlpha);
      expect(state.swarmStatus().connected).toBe(false);
      expect(state.swarmStatus().accountState).toBe('signed_out');

      // Async retirement race: start retiring idAlpha, then activate idBetaSameAccount before retire resolves
      let started!: () => void;
      const startedPromise = new Promise<void>(resolve => { started = resolve; });
      let finishOld!: () => void;
      const oldGate = new Promise<void>(resolve => { finishOld = resolve; });
      retireSpy.mockImplementationOnce(async () => {
        started();
        await oldGate;
      });
      const pendingRetire = state.retireSwarmAccount(idAlpha);
      await startedPromise;

      // Activate new issuer identity while old retirement is still awaiting
      harness.call.mockImplementation(async (name: string) => {
        if (name === 'swarm.status') {
          return {
            available: true,
            connected: true,
            accountState: 'active',
            self: idBetaSameAccount,
            devices: [],
            vpnFree: true,
          };
        }
        if (name === 'swarm.network.state') {
          return { online: true, transportType: 'wifi', lanAllowed: true, relayAllowed: true, offlineDirectAllowed: false, externalVpnActive: false };
        }
        return true;
      });
      await state.refreshSwarmStatus();
      expect(state.swarmStatus().connected).toBe(true);
      expect(state.swarmStatus().self?.issuerId).toBe('issuer-beta');

      // Completing old idAlpha retirement MUST NOT overwrite idBetaSameAccount's active status
      finishOld();
      await pendingRetire;
      expect(state.swarmStatus().connected).toBe(true);
      expect(state.swarmStatus().accountState).toBe('active');
      expect(state.swarmStatus().self?.issuerId).toBe('issuer-beta');

      // applySwarmStatus revocation -> async retireIdentity(idBetaSameAccount) in flight while idAlpha re-authenticates -> MUST NOT clobber idAlpha!
      let applyStarted!: () => void;
      const applyStartedPromise = new Promise<void>(resolve => { applyStarted = resolve; });
      let finishApplyRetire!: () => void;
      const applyGate = new Promise<void>(resolve => { finishApplyRetire = resolve; });
      retireSpy.mockImplementationOnce(async () => {
        applyStarted();
        await applyGate;
      });
      // Push revoked status for idBetaSameAccount via refreshSwarmStatus (goes through applySwarmStatus)
      harness.call.mockImplementation(async (name: string) => {
        if (name === 'swarm.status') {
          return {
            available: true,
            connected: false,
            accountState: 'revoked',
            devices: [],
            reason: 'revoked',
            vpnFree: true,
          };
        }
        return true;
      });
      await state.refreshSwarmStatus();
      await applyStartedPromise;
      expect(retireSpy).toHaveBeenLastCalledWith(idBetaSameAccount);

      // Re-authenticate as idAlpha BEFORE async retire finishes
      harness.call.mockImplementation(async (name: string) => {
        if (name === 'swarm.status') {
          return {
            available: true,
            connected: true,
            accountState: 'active',
            self: idAlpha,
            devices: [],
            vpnFree: true,
          };
        }
        return true;
      });
      await state.refreshSwarmStatus();
      finishApplyRetire();
      await flush();
      expect(state.swarmStatus().connected).toBe(true);
      expect(state.swarmStatus().self).toEqual(idAlpha);
    } finally {
      unbind();
    }
  });

  it('ignores old host snapshots after revocation, sign-out and runtime restart', async () => {
    const state = await import('./state');
    const home = await import('./mobile-swarm-home');

    const legacyConnOne = { id: 'one', url: 'https://host.example', label: 'Host One', lastUsedAt: 0, authorizationID: 'auth-one' };
    const standaloneConnTwo = { id: 'two', url: 'https://ssh.example', label: 'Host Two', lastUsedAt: 1, authorizationID: 'auth-two' };
    let selectedId = 'one';
    let currentSwarmStatus: Record<string, unknown> = {
      available: true,
      connected: true,
      accountState: 'active',
      hasBuiltInProfile: true,
      usingBuiltInProfile: true,
      self: {
        issuerId: 'issuer-1',
        accountId: 'acct-1',
        networkId: 'net-1',
        appId: 'yuri',
        deviceId: 'dev-phone',
        instanceId: 'inst-phone',
      },
      devices: [],
      vpnFree: true,
    };

    harness.call.mockImplementation(async (name: string, input: Record<string, unknown>) => {
      if (name === 'runtime.stream') captureIssuedStream(harness.call, input);
      if (name === 'connection.list') {
        return {
          connections: [legacyConnOne, standaloneConnTwo],
          selected: selectedId,
          runtimeScope: { hostID: selectedId, lease: `${selectedId}-lease` },
        };
      }
      if (name === 'swarm.status') return currentSwarmStatus;
      if (name === 'swarm.network.state') {
        return { online: true, transportType: 'wifi', lanAllowed: true, relayAllowed: true, offlineDirectAllowed: false, externalVpnActive: false };
      }
      if (name === 'swarm.watch') return { routes: [] };
      if (name === 'runtime.request') {
        const reqPath = String(input.path ?? '');
        if (reqPath === '/api/config/settings') return { status: 200, body: { projects: [] } };
        if (reqPath.startsWith('/api/yuri/session-index')) return { status: 200, body: { available: true, directories: [], sessions: [], pinnedSessionIds: [], complete: true } };
        if (reqPath.startsWith('/api/session/active')) return { status: 200, body: {} };
        return { status: 200, body: { assistants: [], bots: [], tasks: [], sessions: [], data: [] } };
      }
      return true;
    });

    await state.loadConnections();
    const runtime = state.startMobileSwarmRuntime();
    try {
      await flush();
      expect(
        home.resolveMobileHomeShellKeys(state.swarmStatus()),
      ).toEqual(['swarm:issuer-1:acct-1:net-1:yuri:dev-phone:inst-phone']);

      // Simulate host-side revocation pushed via native event
      currentSwarmStatus = {
        available: true,
        connected: false,
        accountState: 'revoked',
        hasBuiltInProfile: true,
        usingBuiltInProfile: true,
        devices: [],
        reason: 'revoked',
        vpnFree: true,
      };
      for (const listener of harness.listeners.get('swarm.status.changed') ?? []) {
        listener({ reason: 'revoked', accountState: 'revoked' });
      }
      await flush();

      expect(state.swarmStatus().accountState).toBe('revoked');
      // Must NOT fall back to legacyConnOne even though it is still present in app.connection()
      expect(
        home.resolveMobileHomeSurfacePhase({
          connectionsReady: true,
          connection: state.app.connection(),
          connections: state.app.connections(),
          online: true,
          authExpired: false,
          relayAuthFailed: false,
          everConnectedForHost: true,
          recoveryElapsed: false,
          swarmStatus: state.swarmStatus(),
        }),
      ).toEqual({ phase: 'welcome', hasSaved: false, latest: null });
      expect(
        home.resolveMobileHomeShellKeys(state.swarmStatus()),
      ).toEqual([]);
      expect(
        home.isMobileHomeInteractive(state.swarmStatus()),
      ).toBe(false);

      // Sign in again, sign out and simulate a stale native selection on restart.
      currentSwarmStatus = {
        available: true,
        connected: true,
        accountState: 'active',
        hasBuiltInProfile: true,
        usingBuiltInProfile: true,
        self: {
          issuerId: 'issuer-1',
          accountId: 'acct-1',
          networkId: 'net-1',
          appId: 'yuri',
          deviceId: 'dev-phone',
          instanceId: 'inst-phone',
        },
        devices: [],
        vpnFree: true,
      };
      await state.refreshSwarmStatus();

      const fullSelf = {
        issuerId: 'issuer-1',
        accountId: 'acct-1',
        networkId: 'net-1',
        appId: 'yuri',
        deviceId: 'dev-phone',
        instanceId: 'inst-phone',
      } as const;
      await state.retireSwarmAccount(fullSelf);
      expect(
        home.resolveMobileHomeShellKeys(state.swarmStatus()),
      ).toEqual([]);

      selectedId = 'two';
      await state.loadConnections({ forceReconnect: true });
      expect(home.resolveMobileHomeShellKeys(state.swarmStatus())).toEqual([]);
      expect(home.isMobileHomeInteractive(state.swarmStatus())).toBe(false);
      expect(harness.call.mock.calls.some(([name]) => name === 'connection.select')).toBe(false);
    } finally {
      runtime.dispose();
    }
  });

  it('persists mobile Swarm catalog cache to NSH Storage and restores it on an authorized offline cold restart while wiping it on revocation', async () => {
    const state = await import('./state');
    const mobileClient = await import('./mobile-swarm-client');

    const fullSelf = {
      issuerId: 'issuer-offline',
      accountId: 'acct-offline',
      networkId: 'net-offline',
      appId: 'yuri',
      deviceId: 'dev-phone',
      instanceId: 'inst-phone',
    } as const;
    const readyRoute = {
      offer: {
        id: 'cat-mac',
        service: 'catalog',
        instanceId: 'gw-mac',
        deviceId: 'dev-mac',
        revision: '1',
        expiresAt: Date.now() + 60_000,
        major: 1,
        metadata: {
          mirrorReady: true,
          coverage: { projects: { 'dev-mac': 2 }, 'sessions:active': { 'dev-mac': 2 } },
        },
      },
      path: 'lan',
      endpoint: 'http://127.0.0.1:9001',
      observedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    };

    let online = true;
    harness.call.mockImplementation(async (name: string, input: Record<string, unknown>) => {
      if (name === 'swarm.status') {
        if (online) {
          return {
            available: true,
            connected: true,
            accountState: 'active',
            self: fullSelf,
            devices: [
              { deviceId: 'dev-phone', name: 'iPhone', online: true, services: [] },
              { deviceId: 'dev-mac', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
            ],
            vpnFree: true,
          };
        }
        return {
          available: true,
          connected: false,
          accountState: 'active',
          issuerId: fullSelf.issuerId,
          accountId: fullSelf.accountId,
          networkId: fullSelf.networkId,
          deviceId: fullSelf.deviceId,
          instanceId: fullSelf.instanceId,
          devices: [],
          reason: 'network_offline',
          vpnFree: true,
        };
      }
      if (name === 'swarm.network.state') {
        return {
          online,
          transportType: online ? 'wifi' : 'none',
          lanAllowed: online,
          relayAllowed: online,
          offlineDirectAllowed: false,
          externalVpnActive: false,
        };
      }
      if (name === 'swarm.watch') {
        return { routes: online && input.service === 'catalog' ? [readyRoute] : [] };
      }
      if (name === 'swarm.request') {
        const body = (input.body ?? {}) as { collection?: string };
        const cov = { projects: { 'dev-mac': 2 }, 'sessions:active': { 'dev-mac': 2 } };
        if (body.collection === 'projects') {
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
                items: [{
                  projectId: 'proj-persisted',
                  spaceId: 'sp',
                  name: 'Persisted Repo',
                  locationIds: ['loc-1'],
                  locations: [{
                    locationId: 'loc-1',
                    spaceId: 'sp',
                    projectId: 'proj-persisted',
                    instance: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'default' },
                    workspaceRef: 'ws://persisted',
                    createdAt: 1,
                    updatedAt: 2,
                  }],
                  createdAt: 1,
                  updatedAt: 2,
                  archivedAt: 0,
                  revision: 2,
                  anchor: 'proj-persisted',
                }],
              },
            },
          };
        }
        if (body.collection === 'sessions') {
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
                items: [{
                  sid: 'sid-persisted',
                  spaceId: 'sp',
                  projectId: 'proj-persisted',
                  locationId: 'loc-1',
                  title: 'Offline Cached Session',
                  writer: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'default', epoch: 1 },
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
                  anchor: 'sid-persisted',
                }],
              },
            },
          };
        }
        return {
          status: 200,
          headers: {},
          body: { requestId: 'e1', servingInstance: 'gw-mac', revision: '2', coverage: cov, complete: true, missingScopes: [], data: { items: [] } },
        };
      }
      return true;
    });

    // 1. Online run fetches & persists catalog to NSH Storage
    const rt1 = state.startMobileSwarmRuntime();
    try {
      await flush();
      const snap = await mobileClient.fetchMobileSwarmCatalogSnapshot({
        router: rt1.router,
        transport: rt1.transport.transport,
        startWatch: rt1.transport.startWatch,
        status: state.swarmStatus(),
      });
      expect(snap.projects.map(p => p.projectId)).toEqual(['proj-persisted']);
      expect(snap.sessions.map(s => s.sid)).toEqual(['sid-persisted']);
      expect([...harness.storage.keys()].some(k => k.startsWith('yuri.swarm.light.v2:'))).toBe(true);
    } finally {
      rt1.dispose();
    }

    // 2. Cold restart while offline (flat identity fields, accountState='active', connected=false) -> restores cached snapshot!
    online = false;
    const rt2 = state.startMobileSwarmRuntime();
    try {
      await flush();
      const cached = mobileClient.readCachedMobileSwarmCatalogSnapshot({
        router: rt2.router,
        transport: rt2.transport.transport,
        startWatch: rt2.transport.startWatch,
        status: state.swarmStatus(),
      });
      expect(cached).not.toBeNull();
      expect(cached?.offline).toBe(true);
      expect(cached?.projects.map(p => p.projectId)).toEqual(['proj-persisted']);
      expect(cached?.sessions.map(s => s.sid)).toEqual(['sid-persisted']);

      // 3. Revocation wipes persisted storage entry
      await state.retireSwarmAccount(fullSelf);
      expect([...harness.storage.keys()].some(k => k.startsWith('yuri.swarm.light.v2:'))).toBe(false);
    } finally {
      rt2.dispose();
    }
  });

  it('dedupes unchanged swarm.watch.event renewals and emits changes on mirrorReady transition, switch, drop, and stale', async () => {
    const bridge = await import('./swarm-bridge');
    const emitHost = (name: string, payload: unknown) => {
      for (const listener of harness.listeners.get(name) ?? []) listener(payload);
    };
    const events: Array<{ service: string; type: string; reason?: string }> = [];
    const nativeTransport = bridge.createNativeSwarmTransport();
    const off = nativeTransport.subscribeRoutes(ev => events.push(ev));

    try {
      const makeRawRoute = (instanceId: string, mirrorReady: boolean, expiresAt: number, revision = '1') => ({
        offer: {
          id: `offer-${instanceId}`,
          service: 'catalog',
          instanceId,
          deviceId: `dev-${instanceId}`,
          revision,
          expiresAt,
          major: 1,
          metadata: { mirrorReady },
        },
        path: 'lan',
        endpoint: `http://127.0.0.1:9000/${instanceId}`,
        observedAt: expiresAt - 60_000,
        expiresAt,
      });

      const future1 = Date.now() + 60_000;
      const future2 = Date.now() + 120_000;

      // Initial unready offer
      emitHost('swarm.watch.event', {
        type: 'snapshot',
        service: 'catalog',
        routes: [makeRawRoute('gw-mac', false, future1, '1')],
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ service: 'catalog', type: 'snapshot' });

      // Pure heartbeat renewal (only expiresAt / observedAt changed) MUST NOT emit duplicate change!
      emitHost('swarm.watch.event', {
        type: 'snapshot',
        service: 'catalog',
        routes: [makeRawRoute('gw-mac', false, future2, '1')],
      });
      expect(events).toHaveLength(1);

      // mirrorReady false -> true transition MUST emit change!
      emitHost('swarm.watch.event', {
        type: 'changed',
        service: 'catalog',
        route: makeRawRoute('gw-mac', true, future2, '2'),
      });
      expect(events).toHaveLength(2);
      expect(nativeTransport.transport.listRoutes('catalog')[0]?.offer.metadata.mirrorReady).toBe(true);

      // Removed offer MUST emit removed
      emitHost('swarm.watch.event', {
        type: 'removed',
        service: 'catalog',
        offerId: 'offer-gw-mac',
        reason: 'withdrawn',
      });
      expect(events).toHaveLength(3);
      expect(nativeTransport.transport.listRoutes('catalog')).toEqual([]);

      // Stale revoked MUST emit stale
      emitHost('swarm.watch.event', {
        type: 'stale',
        service: 'catalog',
        reason: 'revoked',
      });
      expect(events).toHaveLength(4);
      expect(events[3]).toEqual({ service: 'catalog', type: 'stale', reason: 'revoked' });
    } finally {
      off();
      nativeTransport.dispose();
    }
  });
});
