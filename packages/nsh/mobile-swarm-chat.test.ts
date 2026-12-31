import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatTarget } from './model';
import { createSwarmServiceRouter, type SwarmRouterTransport, type SwarmServiceRequest } from './swarm-service-router';
import type { SwarmIdentity, SwarmNetworkEnvironment, SwarmRoute, SwarmStatus } from './swarm-types';
import { SWARM_REMOTE_HUB_ID, encodeSwarmScopeGeneration } from './swarm-catalog-client';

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
  const storage = new Map<string, string>();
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
      storage,
      signal,
      computed,
      untracked,
      effect,
      lifecycle: signal<'active' | 'background'>('active'),
      swarmStatusSig: signal<SwarmStatus>({
        available: true,
        connected: true,
        accountState: 'active',
        self: {
          issuerId: 'iss-1',
          accountId: 'acc-1',
          networkId: 'net-1',
          appId: 'yuri',
          deviceId: 'dev-phone',
          instanceId: 'inst-phone',
        },
        membershipEpoch: 1,
        devices: [
          { deviceId: 'dev-phone', name: 'iPhone', online: true, services: [] },
          { deviceId: 'dev-mac', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
        ],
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
  Storage: {
    getItem: async (k: string) => nshState.storage.get(k) ?? null,
    setItem: async (k: string, v: string) => {
      nshState.storage.set(k, v);
    },
    removeItem: async (k: string) => {
      nshState.storage.delete(k);
    },
  },
  host: { available: () => false, call: vi.fn(), on: () => () => {} },
}));

vi.mock('./state', () => ({
  app: {
    // Pure Swarm mobile login: NO legacy app.connection() and NO legacy runtimeScope!
    connection: () => null,
    runtimeScope: () => null,
    online: () => false,
  },
  epoch: () => 1,
  swarmStatus: () => nshState.swarmStatusSig(),
  swarmCatalogState: () =>
    nshState.router?.state() ?? {
      connected: true,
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

import { createMobileSwarmChat, createMobileSwarmPageOperations } from './mobile-swarm-chat';

function makeSessionRoute(deviceId = 'dev-mac', instanceId = 'gw-mac'): SwarmRoute {
  return {
    offer: {
      id: `offer-session-${deviceId}-${instanceId}`,
      service: 'session',
      instanceId,
      deviceId,
      revision: '1',
      expiresAt: Date.now() + 60_000,
      major: 1,
      metadata: { spaceId: 'space-1' },
    },
    path: 'lan',
    endpoint: 'http://127.0.0.1:9002',
    observedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
}

function makeSwarmTarget(sid = 'sid-mac-1'): Extract<ChatTarget, { kind: 'session' }> {
  return {
    kind: 'session',
    id: sid,
    title: 'Swarm Mobile Chat',
    directory: 'ws://yuri-core',
    remote: {
      hubId: SWARM_REMOTE_HUB_ID,
      hostId: 'dev-mac',
      instanceId: 'gw-mac',
      scopeGeneration: encodeSwarmScopeGeneration('default', 2, 'loc-mac'),
    },
  };
}

describe('mobile-swarm-chat (pure Swarm without legacy app.connection)', () => {
  beforeEach(() => {
    while (nshState.cleanups.length) nshState.cleanups.pop()?.();
    nshState.storage.clear();
    nshState.lifecycle.set('active');
    nshState.router = null;
    nshState.nativeTransport = null;
  });

  it('opens transcript single-hop, loads older page, streams watch deltas, sends prompt/stop/permission without legacy connection', async () => {
    const route = makeSessionRoute('dev-mac', 'gw-mac');
    let streamCallbacks: Parameters<SwarmRouterTransport['openStream']>[2] | null = null;
    const sentCommands: Array<Record<string, unknown>> = [];

    const transport: SwarmRouterTransport = {
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'session' ? [route] : []),
      async request<T>(_route: SwarmRoute, req: SwarmServiceRequest) {
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (req.path === '/open') {
          if (body.before === 'cur-1') {
            return {
              status: 200,
              headers: {},
              body: {
                requestId: 'open-old',
                servingInstance: 'gw-mac',
                data: {
                  sid: 'sid-mac-1',
                  page: [{ id: 'm0', role: 'user', text: 'Earlier message' }],
                  next: null,
                  writerEpoch: 2,
                  contentRevision: 2,
                  eventCut: 5,
                  readOnly: false,
                },
              } as T,
            };
          }
          return {
            status: 200,
            headers: {},
            body: {
              requestId: 'open-1',
              servingInstance: 'gw-mac',
              data: {
                sid: 'sid-mac-1',
                page: [
                  { id: 'm1', role: 'user', text: 'Hello from Mac' },
                  { id: 'm2', role: 'assistant', text: 'Ready to help' },
                ],
                next: 'cur-1',
                writerEpoch: 2,
                contentRevision: 2,
                eventCut: 5,
                liveState: { status: 'idle', pendingPermissions: [{ id: 'perm-1', tool: 'bash' }] },
                readOnly: false,
                sourceDeviceName: 'Mac Studio',
              },
            } as T,
          };
        }
        if (req.path === '/command') {
          sentCommands.push(body);
          return {
            status: 200,
            headers: {},
            body: {
              requestId: 'cmd-res',
              servingInstance: 'gw-mac',
              data: { status: 'admitted', nativeInputId: `srv-${sentCommands.length}` },
            } as T,
          };
        }
        return { status: 404, headers: {}, body: {} as T };
      },
      openStream(_r, req, cb) {
        expect(req.service).toBe('session');
        expect(req.path).toContain('/watch?sid=sid-mac-1&writerEpoch=2');
        streamCallbacks = cb;
        return { close: vi.fn() };
      },
      verifyAuthority: async () => ({ valid: true }),
    };

    nshState.router = createSwarmServiceRouter({ transport });
    nshState.nativeTransport = { transport, startWatch: vi.fn(async () => {}) };

    const chat = createMobileSwarmChat(makeSwarmTarget());
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(chat.messagesResolved()).toBe(true);
    expect(chat.messages().map(m => m.text)).toEqual(['Hello from Mac', 'Ready to help']);
    expect(chat.more()).toBe(true);
    expect(chat.permissions()).toHaveLength(1);
    expect(chat.canSend()).toBe(true);

    // Load older page
    await chat.loadOlder();
    expect(chat.messages().map(m => m.text)).toEqual(['Earlier message', 'Hello from Mac', 'Ready to help']);
    expect(chat.more()).toBe(false);

    // Live watch delta updates transcript & deduplicates by (source, epoch, seq)
    streamCallbacks?.onReady(route);
    streamCallbacks?.onEvent({ type: 'ready', data: { sid: 'sid-mac-1', writerEpoch: 2, eventCut: 5 } });
    expect(chat.streamState()).toBe('live');

    const deltaFrame = {
      type: 'session_event',
      data: {
        sid: 'sid-mac-1',
        writerEpoch: 2,
        source: 'gw-mac:default',
        seq: 6,
        type: 'session.text.delta',
        timestamp: Date.now(),
        properties: { assistantMessageID: 'm3', delta: 'Streaming token' },
      },
    };
    streamCallbacks?.onEvent(deltaFrame);
    streamCallbacks?.onEvent(deltaFrame); // duplicate must be ignored
    expect(chat.messages().find(m => m.id === 'm3')?.text).toBe('Streaming token');

    // Send prompt + stop + replyPermission
    chat.setDraftText('Follow up from phone');
    const sent = await chat.send();
    expect(sent).toBe(true);
    expect(chat.draft()).toBe('');
    expect(sentCommands[0]).toMatchObject({ sid: 'sid-mac-1', kind: 'prompt', writerEpoch: 2 });

    await chat.stop();
    expect(sentCommands[1]).toMatchObject({ sid: 'sid-mac-1', kind: 'cancel' });

    await chat.replyPermission('perm-1', 'once');
    expect(sentCommands[2]).toMatchObject({ sid: 'sid-mac-1', kind: 'approval', pendingId: 'perm-1' });
    expect(chat.permissions()).toHaveLength(0);

    chat.dispose();
  });

  it('activates read-only protection for offline replica and blocks legacy REST calls in page operations', async () => {
    const replicaRoute = makeSessionRoute('dev-replica', 'gw-replica');
    const transport: SwarmRouterTransport = {
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'session' ? [replicaRoute] : []),
      async request<T>(_route: SwarmRoute, req: SwarmServiceRequest) {
        expect(req.path).toBe('/open');
        expect((req.body as Record<string, unknown>).allowReplica).toBe(true);
        return {
          status: 200,
          headers: {},
          body: {
            requestId: 'rep-1',
            servingInstance: 'gw-replica',
            data: {
              sid: 'sid-mac-1',
              page: [{ id: 'r1', role: 'assistant', text: 'Offline replica history' }],
              next: null,
              writerEpoch: 2,
              contentRevision: 2,
              eventCut: null,
              readOnly: true,
            },
          } as T,
        };
      },
      openStream: vi.fn(() => ({ close: vi.fn() })),
      verifyAuthority: async () => ({ valid: true }),
    };

    nshState.router = createSwarmServiceRouter({ transport });
    nshState.nativeTransport = { transport, startWatch: vi.fn(async () => {}) };

    const ops = createMobileSwarmPageOperations(() => true);
    expect(ops.current()).toBe(true);
    await expect(ops.operation()!.request('/api/session/test')).rejects.toThrow('swarm_legacy_http_unsupported');

    const chat = createMobileSwarmChat(makeSwarmTarget());
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(chat.messages().map(m => m.text)).toEqual(['Offline replica history']);
    expect(chat.subagentPromptReadOnly()).toBe(true);
    expect(chat.canSend()).toBe(false);
    chat.setDraftText('Keep draft safe');
    expect(await chat.send()).toBe(false);
    expect(chat.draft()).toBe('Keep draft safe');
    chat.dispose();
  });

  it('preserves loaded messages on same-account transient offline and purges all session state immediately on revocation', async () => {
    const route = makeSessionRoute('dev-mac', 'gw-mac');
    const closeSpy = vi.fn();
    const transport: SwarmRouterTransport = {
      identity: () => (nshState.swarmStatusSig().connected ? mobileIdentity : null),
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'session' ? [route] : []),
      async request<T>() {
        return {
          status: 200,
          headers: {},
          body: {
            requestId: 'open-1',
            servingInstance: 'gw-mac',
            data: {
              sid: 'sid-mac-1',
              page: [{ id: 'm1', role: 'assistant', text: 'Authorized Mac transcript' }],
              next: null,
              writerEpoch: 2,
              contentRevision: 2,
              eventCut: 5,
              liveState: { status: 'idle', pendingPermissions: [{ id: 'perm-1', tool: 'bash' }] },
              readOnly: false,
            },
          } as T,
        };
      },
      openStream: () => ({ close: closeSpy }),
      verifyAuthority: async () => ({ valid: true }),
    };

    nshState.router = createSwarmServiceRouter({ transport });
    nshState.nativeTransport = { transport, startWatch: vi.fn(async () => {}) };

    const ops = createMobileSwarmPageOperations(() => true);
    const chat = createMobileSwarmChat(makeSwarmTarget());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(chat.messages().map(m => m.text)).toEqual(['Authorized Mac transcript']);
    expect(chat.permissions()).toHaveLength(1);
    expect(ops.displayCurrent()).toBe(true);

    // Same-account transient offline -> keeps messages visible, stops stream, marks disconnected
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
    expect(ops.displayCurrent()).toBe(true);
    expect(ops.current()).toBe(false);
    expect(chat.streamState()).toBe('disconnected');
    expect(chat.messages().map(m => m.text)).toEqual(['Authorized Mac transcript']);
    expect(chat.subagentPromptReadOnly()).toBe(true);
    expect(chat.canSend()).toBe(false);
    expect(chat.sendAdmission()).toEqual({ allowed: false, reason: 'offline' });
    expect(closeSpy).toHaveBeenCalled();

    // Stage draft & pending state before revocation to verify revocation hides & clears draft
    chat.setDraftText('Confidential unsent draft');
    await chat.flushDraft();
    expect(chat.draft()).toBe('Confidential unsent draft');
    expect(await chat.send()).toBe(false);

    // Revocation -> immediately retires page operations and purges all in-memory session data AND draft
    nshState.swarmStatusSig.set({
      available: true,
      connected: false,
      accountState: 'revoked',
      devices: [],
      reason: 'revoked',
      vpnFree: true,
    });
    expect(ops.displayCurrent()).toBe(false);
    expect(chat.authorityRetired()).toBe(true);
    expect(chat.messages()).toEqual([]);
    expect(chat.permissions()).toEqual([]);
    expect(chat.draft()).toBe('');
    expect(chat.attachments()).toEqual([]);
    expect(chat.pendingSend()).toBeNull();
    // Attempts to mutate or restore draft after revocation must never expose draft content
    chat.setDraftText('Should not show after revoke');
    expect(chat.draft()).toBe('');
    chat.dispose();
  });

  it('isolates drafts and historyActionStorageKey across different issuers with identical accountId, networkId, sid, and writer', async () => {
    const route = makeSessionRoute('dev-mac', 'gw-mac');
    const makeDepsTransport = (id: SwarmIdentity): SwarmRouterTransport => ({
      identity: () => id,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'session' ? [route] : []),
      async request<T>() {
        return {
          status: 200,
          headers: {},
          body: {
            requestId: 'open-iso',
            servingInstance: 'gw-mac',
            data: {
              sid: 'sid-mac-1',
              page: [],
              next: null,
              writerEpoch: 2,
              contentRevision: 1,
              eventCut: 1,
              readOnly: false,
            },
          } as T,
        };
      },
      openStream: () => ({ close: vi.fn() }),
      verifyAuthority: async () => ({ valid: true }),
    });

    // Issuer 1 writes draft for sid-mac-1 on writer dev-mac/gw-mac
    const identityA: SwarmIdentity = { ...mobileIdentity, issuerId: 'iss-alpha' };
    const transportA = makeDepsTransport(identityA);
    nshState.router = createSwarmServiceRouter({ transport: transportA });
    nshState.nativeTransport = { transport: transportA, startWatch: vi.fn(async () => {}) };
    nshState.swarmStatusSig.set({
      available: true,
      connected: true,
      accountState: 'active',
      self: identityA,
      membershipEpoch: 1,
      devices: [{ deviceId: 'dev-mac', name: 'Mac Studio', online: true, services: ['session'] }],
      vpnFree: true,
    });

    const chatA = createMobileSwarmChat(makeSwarmTarget('sid-mac-1'));
    await new Promise(resolve => setTimeout(resolve, 20));
    chatA.setDraftText('Issuer Alpha secret draft');
    await chatA.flushDraft();
    expect(chatA.draft()).toBe('Issuer Alpha secret draft');
    const hostA = chatA.referenceScope.host;
    const historyKeyA = chatA.historyActionStorageKey;
    chatA.dispose();

    // Issuer 2 with IDENTICAL accountId, networkId, appId, deviceId, instanceId, sid, and writer MUST NOT see Issuer Alpha's draft
    const identityB: SwarmIdentity = { ...mobileIdentity, issuerId: 'iss-beta' };
    const transportB = makeDepsTransport(identityB);
    nshState.router = createSwarmServiceRouter({ transport: transportB });
    nshState.nativeTransport = { transport: transportB, startWatch: vi.fn(async () => {}) };
    nshState.swarmStatusSig.set({
      available: true,
      connected: true,
      accountState: 'active',
      self: identityB,
      membershipEpoch: 1,
      devices: [{ deviceId: 'dev-mac', name: 'Mac Studio', online: true, services: ['session'] }],
      vpnFree: true,
    });

    const chatB = createMobileSwarmChat(makeSwarmTarget('sid-mac-1'));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(chatB.referenceScope.host).not.toBe(hostA);
    expect(chatB.historyActionStorageKey).not.toBe(historyKeyA);
    expect(chatB.draft()).toBe('');
    chatB.setDraftText('Issuer Beta draft');
    await chatB.flushDraft();
    expect(chatB.draft()).toBe('Issuer Beta draft');
    chatB.dispose();

    // Switching back to Issuer Alpha still preserves Issuer Alpha's untouched draft
    nshState.router = createSwarmServiceRouter({ transport: transportA });
    nshState.nativeTransport = { transport: transportA, startWatch: vi.fn(async () => {}) };
    nshState.swarmStatusSig.set({
      available: true,
      connected: true,
      accountState: 'active',
      self: identityA,
      membershipEpoch: 1,
      devices: [{ deviceId: 'dev-mac', name: 'Mac Studio', online: true, services: ['session'] }],
      vpnFree: true,
    });
    const chatA2 = createMobileSwarmChat(makeSwarmTarget('sid-mac-1'));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(chatA2.draft()).toBe('Issuer Alpha secret draft');

    // Revoking before late draft hydration settles MUST hide and wipe the draft
    chatA2.dispose();
    const chatA3 = createMobileSwarmChat(makeSwarmTarget('sid-mac-1'));
    // Trigger revocation immediately BEFORE openDraft's async Storage.getItem resolves!
    nshState.swarmStatusSig.set({
      available: true,
      connected: false,
      accountState: 'revoked',
      devices: [],
      reason: 'revoked',
      vpnFree: true,
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(chatA3.authorityRetired()).toBe(true);
    expect(chatA3.draft()).toBe('');
    await chatA3.restoreDraft();
    expect(chatA3.draft()).toBe('');
    chatA3.dispose();
  });

  it('chat-page.tsx scopes createNativeTranscriptHistory key and storageKey to full verified Swarm identity via chat.historyActionStorageKey', () => {
    const chatPagePath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'chat-page.tsx');
    const source = readFileSync(chatPagePath, 'utf8');
    expect(source).toContain('const swarmHistoryKey = swarmSession ? chat.historyActionStorageKey : null;');
    const match = source.match(/createNativeTranscriptHistory\(\{[\s\S]*?\}\);/);
    expect(match).toBeTruthy();
    const block = match![0];
    expect(block).toContain('key: swarmHistoryKey ??');
    expect(block).toContain('storageKey: swarmHistoryKey ? encodeURIComponent(swarmHistoryKey)');
  });
});
