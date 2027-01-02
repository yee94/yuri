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

import { createNativeHistoryCache } from './history-cache';
import { createMobileSwarmChat, createMobileSwarmPageOperations, prefetchMobileSwarmSession } from './mobile-swarm-chat';
import {
  clearSwarmTranscriptCache,
  matchesMobileSwarmHistoryAccount,
  matchesMobileSwarmHistorySession,
  registerMobileSwarmDurableHistoryBackend,
} from './swarm-transcript-cache';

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
    clearSwarmTranscriptCache();
    while (nshState.cleanups.length) nshState.cleanups.pop()?.();
    nshState.storage.clear();
    nshState.lifecycle.set('active');
    nshState.router = null;
    nshState.nativeTransport = null;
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
  });

  it('opens transcript single-hop, loads older page, streams watch deltas, sends prompt/stop/permission without legacy connection', async () => {
    const route = makeSessionRoute('dev-mac', 'gw-mac');
    let streamCallbacks: Parameters<SwarmRouterTransport['openStream']>[2] | null = null;
    const sentCommands: Array<Record<string, unknown>> = [];

    const transport: SwarmRouterTransport = {
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => service === 'workspace' ? [{ ...route, offer: { ...route.offer, service } }] : service === 'session' ? [route] : [],
      async request<T>(_route: SwarmRoute, req: SwarmServiceRequest) {
        if (req.service === 'workspace') {
          expect(req.headers?.['x-yuri-target-instance']).toBe('gw-mac');
          expect(req.headers?.['x-yuri-target-scope-generation']).toBe('swarm:default:e2@loc-mac#iss-1%3Aacc-1%3Anet-1');
          return { status: 200, headers: {}, body: { data: [{ id: 'sh_test' }] } as T };
        }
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
                liveState: { status: 'idle', pendingPermissions: [{ id: 'perm-1', tool: 'bash' }], nextPrompt: 'Check results',
                  children: [{ nativeId: 'ses_child', sid: 'sid_child', epoch: 3, running: true }],
                  inbox: [{ id: 'msg_queue', sessionID: 'ses_mac', delivery: 'queue', text: 'Later' }] },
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
    expect(chat.swarmNextPrompt()).toBe('Check results');
    await expect(chat.captureOperation().request('/api/shell')).resolves.toEqual({ data: [{ id: 'sh_test' }] });
    await expect(chat.captureOperation().request('/api/session/test')).rejects.toThrow('swarm_legacy_http_unsupported');
    const other = makeSwarmTarget();
    const ops = createMobileSwarmPageOperations(() => true, undefined, { ...other, remote: {
      ...other.remote!, scopeGeneration: encodeSwarmScopeGeneration('default', 2, 'loc-mac', 'iss-1:other:net-1'),
    } });
    await expect(ops.operation()!.request('/api/shell')).rejects.toThrow('stale_host');
    expect(chat.sessionWork().running.has('ses_child')).toBe(true);
    expect(chat.inbox()).toMatchObject([{ id: 'msg_queue', sessionID: 'sid-mac-1', payload: { text: 'Later' } }]);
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
    streamCallbacks?.onEvent({ type: 'session_event', data: { sid: 'sid-mac-1', writerEpoch: 2, seq: 7,
      type: 'session.renamed', properties: { sessionID: 'ses_native', title: 'Renamed on writer' } } });
    expect(chat.title()).toBe('Renamed on writer');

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

  it('hydrates mobile A->B->A immediately from SWR cache without caching liveState, preserves pagination on unchanged revalidation, and purges on revocation or lease/account switch', async () => {
    const route = makeSessionRoute('dev-mac', 'gw-mac');
    const digest = 'a'.repeat(64);
    const openBodies: Array<Record<string, unknown>> = [];
    let releaseReopen: (() => void) | null = null;
    let mode: 'initial' | 'unchanged' | 'fail' = 'initial';

    const transport: SwarmRouterTransport = {
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'session' ? [route] : []),
      async request<T>(_route: SwarmRoute, req: SwarmServiceRequest) {
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (req.path !== '/open') return { status: 404, headers: {}, body: {} as T };
        openBodies.push(body);
        if (body.before === 'cur-1') {
          return {
            status: 200,
            headers: {},
            body: {
              requestId: 'older',
              servingInstance: 'gw-mac',
              data: {
                sid: 'sid-swr-mob',
                page: [{ id: 'm0', role: 'user', text: 'Earlier turn' }],
                next: null,
                writerEpoch: 2,
                contentRevision: 5,
                eventCut: 7,
                readOnly: false,
              },
            } as T,
          };
        }
        if (mode === 'fail') {
          return {
            status: 503,
            headers: {},
            body: { error: { code: 'session_source_unavailable', message: 'Writer offline' } } as T,
          };
        }
        if (mode === 'unchanged') {
          await new Promise<void>(resolve => { releaseReopen = resolve; });
          return {
            status: 200,
            headers: {},
            body: {
              requestId: 'reopen-unchanged',
              servingInstance: 'gw-mac',
              data: {
                sid: 'sid-swr-mob',
                page: [],
                pageDigest: digest,
                unchanged: true,
                next: 'cur-1',
                writerEpoch: 2,
                contentRevision: 5,
                eventCut: 9,
                liveState: { status: 'idle', pendingPermissions: [] },
                readOnly: false,
                sourceDeviceName: 'Mac Studio',
              },
            } as T,
          };
        }
        return {
          status: 200,
          headers: {},
          body: {
            requestId: 'init-open',
            servingInstance: 'gw-mac',
            data: {
              sid: 'sid-swr-mob',
              page: [
                { id: 'm1', role: 'user', text: 'Prompt A' },
                { id: 'm2', role: 'assistant', text: 'Reply A' },
              ],
              pageDigest: digest,
              next: 'cur-1',
              writerEpoch: 2,
              contentRevision: 5,
              eventCut: 7,
              liveState: { status: 'running', pendingPermissions: [{ id: 'p1', tool: 'bash' }] },
              readOnly: false,
              sourceDeviceName: 'Mac Studio',
            },
          } as T,
        };
      },
      openStream: () => ({ close: vi.fn() }),
      verifyAuthority: async () => ({ valid: true }),
    };

    nshState.router = createSwarmServiceRouter({ transport });
    nshState.nativeTransport = { transport, startWatch: vi.fn(async () => {}) };

    const target = makeSwarmTarget('sid-swr-mob');
    const c1 = createMobileSwarmChat(target);
    await new Promise(resolve => setTimeout(resolve, 20));
    await c1.loadOlder();
    expect(c1.messages().map(m => m.id)).toEqual(['m0', 'm1', 'm2']);
    expect(c1.more()).toBe(false);
    expect(c1.busy()).toBe(true);
    expect(c1.permissions()).toHaveLength(1);
    c1.dispose();

    // 1. Reopen A -> immediate SWR display, NO loading/connecting, NO stale cached liveState
    mode = 'unchanged';
    openBodies.length = 0;
    const c2 = createMobileSwarmChat(target);
    expect(c2.historySeedShown()).toBe(true);
    expect(c2.historyDisplayable()).toBe(true);
    expect(c2.initialHistoryPending()).toBe(false);
    expect(c2.loading()).toBe(false);
    expect(c2.messages().map(m => m.id)).toEqual(['m0', 'm1', 'm2']);
    expect(c2.more()).toBe(false);
    expect(c2.busy()).toBe(false);
    expect(c2.permissions()).toEqual([]);

    await new Promise(resolve => setTimeout(resolve, 10));
    expect(openBodies[0]).toEqual({
      sid: 'sid-swr-mob',
      limit: 20,
      knownContentRevision: 5,
      knownWriterEpoch: 2,
      knownPageDigest: digest,
      cachePage: true,
      allowReplica: false,
    });

    releaseReopen?.();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(c2.messagesResolved()).toBe(true);
    expect(c2.messages().map(m => m.id)).toEqual(['m0', 'm1', 'm2']);
    expect(c2.more()).toBe(false);
    c2.dispose();

    // 2. Reopen while writer fails -> preserves cached messages and surfaces real error
    mode = 'fail';
    const c3 = createMobileSwarmChat(target);
    expect(c3.messages().map(m => m.id)).toEqual(['m0', 'm1', 'm2']);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(c3.messages().map(m => m.id)).toEqual(['m0', 'm1', 'm2']);
    expect(c3.messageReadError()).toContain('Writer offline');

    // 3. Revocation immediately purges active state AND shared SWR cache
    nshState.swarmStatusSig.set({
      available: true,
      connected: false,
      accountState: 'revoked',
      devices: [],
      reason: 'revoked',
      vpnFree: true,
    });
    expect(c3.messages()).toEqual([]);
    c3.dispose();

    // Re-authenticating even with the same identity after revocation must NOT resurrect purged cache
    nshState.swarmStatusSig.set({
      available: true,
      connected: true,
      accountState: 'active',
      self: mobileIdentity,
      membershipEpoch: 1,
      devices: [{ deviceId: 'dev-mac', name: 'Mac Studio', online: true, services: ['session'] }],
      vpnFree: true,
    });
    const c4 = createMobileSwarmChat(target);
    expect(c4.messages()).toEqual([]);
    expect(c4.historySeedShown()).toBe(false);
    c4.dispose();
  });

  it('isolates mobile SWR cache across membershipEpoch and different issuers and falls back to full validation when pageDigest is absent', async () => {
    const route = makeSessionRoute('dev-mac', 'gw-mac');
    const openBodies: Array<Record<string, unknown>> = [];
    let callCount = 0;

    const makeTransport = (id: SwarmIdentity): SwarmRouterTransport => ({
      identity: () => id,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'session' ? [route] : []),
      async request<T>(_route: SwarmRoute, req: SwarmServiceRequest) {
        openBodies.push((req.body ?? {}) as Record<string, unknown>);
        callCount++;
        return {
          status: 200,
          headers: {},
          body: {
            requestId: `open-${callCount}`,
            servingInstance: 'gw-mac',
            data: {
              sid: 'sid-iso-mob',
              // Deliberately omit pageDigest to verify full validation without known* short-circuit
              page: [{ id: `m-${callCount}`, role: 'assistant', text: `Msg ${callCount}` }],
              next: null,
              writerEpoch: 2,
              contentRevision: 3,
              eventCut: 4,
              readOnly: false,
            },
          } as T,
        };
      },
      openStream: () => ({ close: vi.fn() }),
      verifyAuthority: async () => ({ valid: true }),
    });

    const tA = makeTransport(mobileIdentity);
    nshState.router = createSwarmServiceRouter({ transport: tA });
    nshState.nativeTransport = { transport: tA, startWatch: vi.fn(async () => {}) };

    const target = makeSwarmTarget('sid-iso-mob');
    const c1 = createMobileSwarmChat(target);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(c1.messages().map(m => m.text)).toEqual(['Msg 1']);
    c1.dispose();

    // Same account + same membershipEpoch -> instant SWR hit, full revalidation (no knownPageDigest)
    const c2 = createMobileSwarmChat(target);
    expect(c2.messages().map(m => m.text)).toEqual(['Msg 1']);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(openBodies[1]).toEqual({ sid: 'sid-iso-mob', limit: 20, allowReplica: false, cachePage: true });
    expect(c2.messages().map(m => m.text)).toEqual(['Msg 1', 'Msg 2']);
    c2.dispose();

    // Membership epoch rotated -> cache miss (no stale lease reuse)
    nshState.swarmStatusSig.set({
      available: true,
      connected: true,
      accountState: 'active',
      self: mobileIdentity,
      membershipEpoch: 2,
      devices: [{ deviceId: 'dev-mac', name: 'Mac Studio', online: true, services: ['session'] }],
      vpnFree: true,
    });
    const cNewLease = createMobileSwarmChat(target);
    expect(cNewLease.messages()).toEqual([]);
    expect(cNewLease.historySeedShown()).toBe(false);
    cNewLease.dispose();

    // Different issuer with same accountId/networkId/sid/writer -> cache miss (zero cross-account leak)
    const identityB: SwarmIdentity = { ...mobileIdentity, issuerId: 'iss-2' };
    const tB = makeTransport(identityB);
    nshState.router = createSwarmServiceRouter({ transport: tB });
    nshState.nativeTransport = { transport: tB, startWatch: vi.fn(async () => {}) };
    nshState.swarmStatusSig.set({
      available: true,
      connected: true,
      accountState: 'active',
      self: identityB,
      membershipEpoch: 1,
      devices: [{ deviceId: 'dev-mac', name: 'Mac Studio', online: true, services: ['session'] }],
      vpnFree: true,
    });
    const cOtherIssuer = createMobileSwarmChat(target);
    expect(cOtherIssuer.messages()).toEqual([]);
    expect(cOtherIssuer.historySeedShown()).toBe(false);
    cOtherIssuer.dispose();
  });

  it('mobile press-down prefetch joins formal open without duplicate /open or durable disk writes, while visited sessions persist settled text across restart with strict isolation and revocation cleanup', async () => {
    const disk = new Map<string, string>();
    const storageAdapter = {
      getItem: async (k: string) => disk.get(k) ?? null,
      setItem: async (k: string, v: string) => {
        disk.set(k, v);
      },
      removeItem: async (k: string) => {
        disk.delete(k);
      },
    };
    const bindHistoryCache = () => {
      const hc = createNativeHistoryCache(storageAdapter, { sessions: 12, bytes: 1024 * 1024, durableSessions: 50 }, { durableDelay: 0 });
      registerMobileSwarmDurableHistoryBackend({
        read: async key => (key ? (await hc.read(key))?.messages : undefined),
        write: (key, msgs, current) =>
          key && msgs.length
            ? hc.write(key, { messages: [...msgs], cursor: null, complete: false, revert: null, partial: true }, current)
            : Promise.resolve(),
        flush: key => hc.flushDurable(key),
        invalidateAccount: accountScope => hc.invalidateMatching(k => matchesMobileSwarmHistoryAccount(k, accountScope)),
        invalidateSession: (partition, keepEpoch) =>
          hc.invalidateMatching(k => matchesMobileSwarmHistorySession(k, partition, keepEpoch)),
      });
      return hc;
    };

    bindHistoryCache();
    try {
      const route = makeSessionRoute('dev-mac', 'gw-mac');
      const openCalls: Array<Record<string, unknown>> = [];
      let pendingOpenResolve: ((v: unknown) => void) | null = null;
      let holdNextOpen = true;
      let writerMode: 'initial' | 'after_restart' = 'initial';
      let allowCopy = false;

      const transport: SwarmRouterTransport = {
        identity: () => mobileIdentity,
        networkEnvironment: () => onlineEnv,
        listRoutes: service => (service === 'session' ? [route] : []),
        async request<T>(_route: SwarmRoute, req: SwarmServiceRequest) {
          openCalls.push((req.body ?? {}) as Record<string, unknown>);
          const buildResp = () => ({
            status: 200,
            headers: {},
            body: {
              requestId: `open-${openCalls.length}`,
              servingInstance: 'gw-mac',
              data: {
                sid: 'sid-durable-1',
                ...(allowCopy && { replicaSeal: 'a1' }),
                page:
                  writerMode === 'initial'
                    ? [
                        { id: 'u1', role: 'user', text: 'Explain swarm cache', time: { created: 100 } },
                        {
                          id: 'a1',
                          role: 'assistant',
                          text: 'Settled answer text',
                          reasoning: 'Hidden reasoning',
                          finish: 'stop',
                          time: { created: 101, completed: 105 },
                          parts: [
                            { type: 'text', text: 'Settled answer text' },
                            { type: 'tool', name: 'bash', state: { status: 'completed', output: 'PRIVATE_TOOL_OUTPUT' } },
                          ],
                        },
                        {
                          id: 'a2-live',
                          role: 'assistant',
                          text: 'Unsettled streaming chunk',
                          time: { created: 106 },
                        },
                      ]
                    : [
                        { id: 'u1', role: 'user', text: 'Explain swarm cache', time: { created: 100 } },
                        {
                          id: 'a1',
                          role: 'assistant',
                          text: 'Settled answer text',
                          finish: 'stop',
                          time: { created: 101, completed: 105 },
                          parts: [
                            { type: 'text', text: 'Settled answer text' },
                            { type: 'tool', name: 'bash', state: { status: 'completed', output: 'FULL_TOOL_OUTPUT' } },
                          ],
                        },
                      ],
                pageDigest: 'c'.repeat(64),
                next: null,
                writerEpoch: 2,
                contentRevision: 9,
                eventCut: 15,
                liveState: { status: 'idle', updatedAt: 200 },
                readOnly: false,
              },
            } as T,
          });
          if (holdNextOpen) {
            return (await new Promise(resolve => {
              pendingOpenResolve = () => resolve(buildResp());
            })) as { status: number; headers: Record<string, string>; body: T };
          }
          return buildResp();
        },
        openStream: () => ({ close: vi.fn() }),
        verifyAuthority: async () => ({ valid: true }),
      };

      nshState.router = createSwarmServiceRouter({ transport });
      nshState.nativeTransport = { transport, startWatch: vi.fn(async () => {}) };
      const target = makeSwarmTarget('sid-durable-1');

      holdNextOpen = false;
      const onlineOnly = createMobileSwarmChat(target);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(onlineOnly.messages()).toHaveLength(3);
      onlineOnly.dispose();
      await new Promise(resolve => setTimeout(resolve, 20));
      expect([...disk.values()].join('')).not.toContain('Settled answer text');
      clearSwarmTranscriptCache();
      openCalls.length = 0;
      holdNextOpen = true;
      allowCopy = true;

      // 1. Touch press-down prefetch starts /open; formal open joins the exact in-flight request (1 total call).
      const pref = prefetchMobileSwarmSession(target, { mode: 'press' });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(openCalls).toHaveLength(1);
      // Prefetch alone must NEVER write durable disk entries (visited-session only, no background replication).
      expect([...disk.keys()].filter(k => k.includes(':record:'))).toHaveLength(0);

      const visited = createMobileSwarmChat(target);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(openCalls).toHaveLength(1);

      pendingOpenResolve?.(null);
      pendingOpenResolve = null;
      await pref;
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(visited.messages().map(m => m.id)).toEqual(['u1', 'a1', 'a2-live']);
      visited.dispose();
      await new Promise(resolve => setTimeout(resolve, 20));

      // Verify disk stored ONLY settled text (no tool output, no reasoning, no unsettled streaming row).
      const rawDiskValues = [...disk.values()].join('\n');
      expect(rawDiskValues).toContain('Settled answer text');
      expect(rawDiskValues).not.toContain('PRIVATE_TOOL_OUTPUT');
      expect(rawDiskValues).not.toContain('Hidden reasoning');
      expect(rawDiskValues).not.toContain('Unsettled streaming chunk');

      // 2. Simulate full app restart (clear memory caches + fresh history-cache instance over same Storage).
      clearSwarmTranscriptCache();
      bindHistoryCache();
      writerMode = 'after_restart';
      holdNextOpen = true;
      openCalls.length = 0;

      const restarted = createMobileSwarmChat(target);
      await new Promise(resolve => setTimeout(resolve, 20));
      // Before writer /open returns, settled text seed is shown immediately from bounded durable storage.
      expect(restarted.historySeedShown()).toBe(true);
      expect(restarted.messages().map(m => m.id)).toEqual(['u1', 'a1']);
      expect(restarted.messages()[1]?.tools).toEqual([]);
      // Durable text seed must NOT trigger knownPageDigest short-circuit; full authoritative open runs.
      expect(openCalls[0]).toEqual({ sid: 'sid-durable-1', limit: 20, allowReplica: false, cachePage: true });

      // Authoritative writer response replaces durable text seed with full rich transcript.
      pendingOpenResolve?.(null);
      pendingOpenResolve = null;
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(restarted.messages()[1]?.tools).toHaveLength(1);
      restarted.dispose();

      // 3. Strict isolation across membershipEpoch and writerEpoch after restart.
      clearSwarmTranscriptCache();
      bindHistoryCache();
      nshState.swarmStatusSig.set({
        ...nshState.swarmStatusSig(),
        connected: false,
        accountState: 'active',
        membershipEpoch: 2,
      });
      const otherMembership = createMobileSwarmChat(target);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(otherMembership.messages()).toEqual([]);
      otherMembership.dispose();

      // Same membershipEpoch=1 offline cold restart still shows visited settled text read-only!
      nshState.swarmStatusSig.set({
        ...nshState.swarmStatusSig(),
        connected: false,
        accountState: 'active',
        membershipEpoch: 1,
      });
      const offlineSameEpoch = createMobileSwarmChat(target);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(offlineSameEpoch.messages().map(m => m.id)).toEqual(['u1', 'a1']);
      expect(offlineSameEpoch.sendAdmission().allowed).toBe(false);

      // 4. Revocation immediately purges both memory and durable disk records.
      nshState.swarmStatusSig.set({
        available: true,
        connected: false,
        accountState: 'revoked',
        devices: [],
        reason: 'revoked',
        vpnFree: true,
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(offlineSameEpoch.messages()).toEqual([]);
      expect([...disk.keys()].filter(k => k.includes(':record:'))).toHaveLength(0);
      offlineSameEpoch.dispose();
    } finally {
      registerMobileSwarmDurableHistoryBackend(null);
    }
  });
});
