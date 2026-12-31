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
            metadata: { coverage: { 'catalog/main': { a: 8, b: 6 } } },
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
      expect(state.hadSwarmSelection()).toBe(true);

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

  it('prevents auto-fallback to legacy pairing on revocation/signOut, but allows explicit standalone connection selection', async () => {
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
      if (name === 'connection.select') {
        selectedId = String(input.id ?? 'one');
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
      expect(state.hadSwarmSelection()).toBe(true);
      expect(
        home.resolveMobileHomeShellKeys(state.app.connection(), state.swarmStatus(), {
          previousSwarmSelected: state.hadSwarmSelection(),
        }),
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
      expect(state.hadSwarmSelection()).toBe(true);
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
          previousSwarmSelected: state.hadSwarmSelection(),
        }),
      ).toEqual({ phase: 'welcome', hasSaved: false, latest: null });
      expect(
        home.resolveMobileHomeShellKeys(state.app.connection(), state.swarmStatus(), {
          previousSwarmSelected: state.hadSwarmSelection(),
        }),
      ).toEqual([]);
      expect(
        home.isMobileHomeInteractive(state.app.connection(), state.swarmStatus(), {
          previousSwarmSelected: state.hadSwarmSelection(),
        }),
      ).toBe(false);

      // Explicit user selection of another standalone connection (two) clears the guard and enters it cleanly
      await state.switchConnection('two');
      expect(state.hadSwarmSelection()).toBe(false);
      expect(state.app.connection()?.id).toBe('two');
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
          previousSwarmSelected: state.hadSwarmSelection(),
        }),
      ).toEqual({ phase: 'connected' });
      expect(
        home.resolveMobileHomeShellKeys(state.app.connection(), state.swarmStatus(), {
          previousSwarmSelected: state.hadSwarmSelection(),
        }),
      ).toEqual([JSON.stringify(['two', 'https://ssh.example', 'auth-two'])]);
      expect(
        home.isMobileHomeInteractive(state.app.connection(), state.swarmStatus(), {
          previousSwarmSelected: state.hadSwarmSelection(),
        }),
      ).toBe(true);

      // Re-enter Swarm, then sign out, then explicitly pick the SAME saved connection id ('two')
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
      expect(state.hadSwarmSelection()).toBe(true);

      const fullSelf = {
        issuerId: 'issuer-1',
        accountId: 'acct-1',
        networkId: 'net-1',
        appId: 'yuri',
        deviceId: 'dev-phone',
        instanceId: 'inst-phone',
      } as const;
      await state.retireSwarmAccount(fullSelf);
      expect(state.hadSwarmSelection()).toBe(true);
      expect(
        home.resolveMobileHomeShellKeys(state.app.connection(), state.swarmStatus(), {
          previousSwarmSelected: state.hadSwarmSelection(),
        }),
      ).toEqual([]);

      await state.switchConnection('two');
      expect(state.hadSwarmSelection()).toBe(false);
      expect(
        home.resolveMobileHomeShellKeys(state.app.connection(), state.swarmStatus(), {
          previousSwarmSelected: state.hadSwarmSelection(),
        }),
      ).toEqual([JSON.stringify(['two', 'https://ssh.example', 'auth-two'])]);

      // Explicit forceReconnect (e.g. pairing/direct connect from welcome) also clears guard
      await state.retireSwarmAccount(fullSelf);
      expect(state.hadSwarmSelection()).toBe(true);
      await state.loadConnections({ forceReconnect: true });
      expect(state.hadSwarmSelection()).toBe(false);
    } finally {
      runtime.dispose();
    }
  });
});
