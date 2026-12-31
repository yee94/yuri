import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatTarget } from './model';
import type { RuntimeScope } from './runtime-scope';
import { SWARM_REMOTE_HUB_ID, encodeSwarmScopeGeneration, swarmAccountScopeKey } from './swarm-catalog-client';

const hostListeners = new Map<string, Set<(payload: unknown) => void>>();
const nativeCalls: Array<{ name: string; body: Record<string, unknown> }> = [];
let mockRequestHandler: (path: string, method?: string, body?: unknown) => Promise<unknown> = async () => ({});
let mockScope: RuntimeScope | null = { hostID: 'local', lease: 'lease-chat-1' };

let mockPreviewDataUri: string | null = 'data:image/png;base64,AQID';
let mockUploadStagedResult: Record<string, unknown> | null = null;

vi.mock('nsh', () => {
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
  const storage = new Map<string, string>();
  return {
    batch: (fn: () => void) => fn(),
    cleanup,
    computed,
    effect,
    signal,
    untracked,
    lifecycle: () => 'active',
    Storage: {
      getItem: async (k: string) => storage.get(k) ?? null,
      setItem: async (k: string, v: string) => { storage.set(k, v); },
      removeItem: async (k: string) => { storage.delete(k); },
    },
    host: {
      available: () => true,
      call: async (name: string, body: Record<string, unknown> = {}) => {
        nativeCalls.push({ name, body });
        if (name === 'runtime.previewStagedAttachment') {
          return mockPreviewDataUri;
        }
        if (name === 'runtime.uploadStagedAttachment') {
          if (mockUploadStagedResult) return mockUploadStagedResult;
          throw new Error('upload_not_configured');
        }
        if (name === 'runtime.request') {
          const data = await mockRequestHandler(
            String(body.path ?? ''),
            String(body.method ?? 'GET'),
            body.body,
          );
          return { status: 200, body: data };
        }
        return true;
      },
      on: (event: string, cb: (payload: unknown) => void) => {
        let set = hostListeners.get(event);
        if (!set) hostListeners.set(event, (set = new Set()));
        set.add(cb);
        return () => set?.delete(cb);
      },
    },
  };
});

vi.mock('./state', () => ({
  app: {
    connection: () => ({ id: 'local', label: 'Local', url: 'http://127.0.0.1:4096', lastUsedAt: 1 }),
    runtimeScope: () => mockScope,
    online: () => true,
  },
  epoch: () => 1,
  resolveActiveHostRuntime: () => null,
}));

import { createSwarmDesktopChat } from './desktop-swarm-chat';

function emitHostEvent(event: string, payload: unknown) {
  for (const cb of hostListeners.get(event) ?? []) cb(payload);
}

function makeSwarmTarget(sid = 'sid-peer-1'): Extract<ChatTarget, { kind: 'session' }> {
  return {
    kind: 'session',
    id: sid,
    title: 'Peer Swarm Session',
    directory: 'ws://peer-repo',
    remote: {
      hubId: SWARM_REMOTE_HUB_ID,
      hostId: 'dev-peer',
      instanceId: 'gw-peer',
      scopeGeneration: encodeSwarmScopeGeneration('default', 2),
    },
  };
}

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

describe('desktop-swarm-chat', () => {
  beforeEach(() => {
    hostListeners.clear();
    nativeCalls.length = 0;
    mockScope = { hostID: 'local', lease: 'lease-chat-1' };
  });

  it('opens single-source session page, loads older pages, subscribes to session/watch, and streams live deltas', async () => {
    const reqLog: Array<{ path: string; body?: unknown }> = [];
    mockRequestHandler = async (path, _method, body) => {
      reqLog.push({ path, body });
      if (path === '/api/yuri/swarm/catalog/session/open') {
        const b = (body ?? {}) as { before?: string };
        if (b.before === 'cur-1') {
          return {
            requestId: 'r-old',
            servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
            data: {
              sid: 'sid-peer-1',
              page: [{ id: 'm0', role: 'user', text: 'Earlier message' }],
              next: null,
              writerEpoch: 2,
              contentRevision: 5,
              eventCut: 10,
              liveState: { status: 'idle', updatedAt: 1000 },
              readOnly: false,
            },
          };
        }
        return {
          requestId: 'r-open',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: {
            sid: 'sid-peer-1',
            page: [
              { id: 'm1', role: 'user', text: 'Hello Mac Studio' },
              { id: 'm2', role: 'assistant', text: 'Initial reply' },
            ],
            next: 'cur-1',
            writerEpoch: 2,
            contentRevision: 5,
            eventCut: 10,
            liveState: {
              status: 'waiting_approval',
              pendingPermissions: [{ id: 'perm-1', title: 'Run tests' }],
              updatedAt: 1000,
            },
            readOnly: false,
            sourceDeviceName: 'Mac Studio',
          },
        };
      }
      return {};
    };

    const chat = createSwarmDesktopChat(makeSwarmTarget(), {});
    await flushMicrotasks();

    expect(chat.messagesResolved()).toBe(true);
    expect(chat.messages().map(m => m.text)).toEqual(['Hello Mac Studio', 'Initial reply']);
    expect(chat.more()).toBe(true);
    expect(chat.permissions()).toHaveLength(1);
    expect(chat.subagentPromptReadOnly()).toBe(false);

    const streamCall = nativeCalls.find(c => c.name === 'runtime.stream');
    expect(streamCall).toBeTruthy();
    expect(String(streamCall?.body.path)).toBe(
      '/api/yuri/swarm/catalog/session/watch?sid=sid-peer-1&writerEpoch=2&afterEvent=10',
    );

    emitHostEvent('runtime.event', {
      key: streamCall!.body.key,
      expectedHost: mockScope,
      data: JSON.stringify({ sid: 'sid-peer-1', writerEpoch: 2, eventCut: 10 }),
    });
    expect(chat.streamState()).toBe('live');

    // Deliver a live delta and verify deduplication by (source, writerEpoch, seq).
    const deltaFrame = JSON.stringify({
      sid: 'sid-peer-1',
      writerEpoch: 2,
      source: 'gw-peer:default',
      seq: 11,
      type: 'session.text.delta',
      timestamp: 2000,
      properties: { sessionID: 'sid-peer-1', assistantMessageID: 'm3', delta: 'Streaming...' },
    });
    emitHostEvent('runtime.event', { key: streamCall!.body.key, expectedHost: mockScope, data: deltaFrame });
    emitHostEvent('runtime.event', { key: streamCall!.body.key, expectedHost: mockScope, data: deltaFrame });

    expect(chat.messages().find(m => m.id === 'm3')?.text).toBe('Streaming...');

    await chat.loadOlder();
    expect(chat.messages().map(m => m.id)).toEqual(['m0', 'm1', 'm2', 'm3']);
    expect(chat.more()).toBe(false);

    chat.dispose();
  });

  it('sends prompts, stops runs, and replies to permissions via /api/yuri/swarm/catalog/session/command', async () => {
    const commands: Array<Record<string, unknown>> = [];
    mockRequestHandler = async (path, _method, body) => {
      if (path === '/api/yuri/swarm/catalog/session/open') {
        return {
          requestId: 'r-open',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: {
            sid: 'sid-peer-1',
            page: [{ id: 'm1', role: 'user', text: 'Hi' }],
            next: null,
            writerEpoch: 4,
            contentRevision: 2,
            eventCut: 5,
            liveState: { status: 'idle', updatedAt: 1000 },
            readOnly: false,
          },
        };
      }
      if (path === '/api/yuri/swarm/catalog/session/command') {
        commands.push(body as Record<string, unknown>);
        return {
          requestId: 'r-cmd',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: { status: 'admitted', nativeInputId: 'inp-1', receipt: { status: 'accepted' } },
        };
      }
      return {};
    };

    const chat = createSwarmDesktopChat(makeSwarmTarget(), {});
    await flushMicrotasks();

    chat.setDraftText('Please check build');
    const sent = await chat.send();
    expect(sent).toBe(true);
    expect(chat.draft()).toBe('');
    expect(commands[0]).toMatchObject({
      sid: 'sid-peer-1',
      writerEpoch: 4,
      kind: 'prompt',
      body: { text: 'Please check build' },
    });

    await chat.stop();
    expect(commands[1]).toMatchObject({ sid: 'sid-peer-1', writerEpoch: 4, kind: 'cancel' });

    await chat.replyPermission('perm-1', 'once');
    expect(commands[2]).toMatchObject({
      sid: 'sid-peer-1',
      writerEpoch: 4,
      kind: 'approval',
      pendingId: 'perm-1',
    });

    chat.dispose();
  });

  it('keeps verified replica sessions readable while blocking sends when readOnly is true', async () => {
    const commandCalls: string[] = [];
    mockRequestHandler = async path => {
      if (path === '/api/yuri/swarm/catalog/session/open') {
        return {
          requestId: 'r-rep',
          servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
          data: {
            sid: 'sid-peer-1',
            page: [{ id: 'm-rep', role: 'assistant', text: 'Offline replica transcript' }],
            next: null,
            writerEpoch: 2,
            contentRevision: 5,
            eventCut: null,
            readOnly: true,
          },
        };
      }
      commandCalls.push(path);
      return {};
    };

    const chat = createSwarmDesktopChat(makeSwarmTarget(), {});
    await flushMicrotasks();

    expect(chat.messages().map(m => m.text)).toEqual(['Offline replica transcript']);
    expect(chat.subagentPromptReadOnly()).toBe(true);
    chat.setDraftText('Should not dispatch');
    const ok = await chat.send();
    expect(ok).toBe(false);
    expect(commandCalls).toHaveLength(0);
    expect(chat.draft()).toBe('Should not dispatch');
    chat.dispose();
  });

  it('captures staged local attachments, uploads them via binary PUT /session/attachment/:id, and sends remote file URIs', async () => {
    const commands: Array<Record<string, unknown>> = [];
    const binaryPuts: Array<{ path: string; headers: Record<string, string>; body: Uint8Array }> = [];
    mockPreviewDataUri = 'data:image/png;base64,AQID';
    mockRequestHandler = async (path, _method, body) => {
      if (path === '/api/yuri/swarm/catalog/session/open') {
        return {
          requestId: 'r-open-att',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: {
            sid: 'sid-peer-1',
            page: [],
            next: null,
            writerEpoch: 3,
            contentRevision: 1,
            eventCut: 0,
            liveState: { status: 'idle', updatedAt: 1000 },
            readOnly: false,
          },
        };
      }
      if (path === '/api/yuri/swarm/catalog/session/command') {
        commands.push(body as Record<string, unknown>);
        return {
          requestId: 'r-cmd-att',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: { status: 'admitted', nativeInputId: 'inp-att-1', receipt: { status: 'accepted' } },
        };
      }
      return {};
    };

    const chat = createSwarmDesktopChat(makeSwarmTarget(), {
      swarmBinaryPut: async (reqPath, init) => {
        binaryPuts.push({ path: reqPath, headers: init.headers, body: init.body });
        return {
          status: 200,
          body: {
            requestId: 'att-up-1',
            servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
            data: {
              success: true,
              attachmentId: 'att-local-1',
              path: '/remote/tmp/yuri-prompt-attachments/shot.png',
              mime: 'image/png',
              size: init.body.byteLength,
              sha256: init.headers['x-yuri-sha256'],
            },
          },
        };
      },
    });
    await flushMicrotasks();

    await chat.draftReady;
    const stagedUuid = '11111111-2222-4333-8444-555555555555';
    const adoption = chat.captureAttachment();
    expect(adoption).toBeTruthy();
    const adopted = adoption.adopt([
      { uri: `local-attachment:${stagedUuid}`, name: 'shot.png', mime: 'image/png' },
    ]);
    expect(adopted).toBe(true);
    expect(chat.attachments()).toHaveLength(1);

    chat.setDraftText('Check screenshot');
    const sent = await chat.send({ quotes: ['quoted line'] });
    expect(sent).toBe(true);

    expect(binaryPuts).toHaveLength(1);
    expect(binaryPuts[0]?.path).toBe(
      `/api/yuri/swarm/catalog/session/attachment/${stagedUuid}?sid=sid-peer-1&storage=temporary`,
    );
    expect(binaryPuts[0]?.headers['x-yuri-mime']).toBe('image/png');
    expect(Array.from(binaryPuts[0]!.body)).toEqual([1, 2, 3]);

    expect(commands[0]).toMatchObject({
      sid: 'sid-peer-1',
      writerEpoch: 3,
      kind: 'prompt',
      body: {
        text: 'Check screenshot',
        quotes: ['quoted line'],
        files: [
          expect.objectContaining({
            uri: 'file:///remote/tmp/yuri-prompt-attachments/shot.png',
            name: 'shot.png',
            mime: 'image/png',
          }),
        ],
      },
    });
    expect(
      nativeCalls.some(c => c.name === 'runtime.discardStagedAttachment' && c.body.uri === `local-attachment:${stagedUuid}`),
    ).toBe(true);
    chat.dispose();
  });

  it('routes staged attachment uploads through runtime.uploadStagedAttachment with swarmTarget and refuses unverified local-path fallbacks', async () => {
    const commands: Array<Record<string, unknown>> = [];
    mockRequestHandler = async (path, _method, body) => {
      if (path === '/api/yuri/swarm/catalog/session/open') {
        return {
          requestId: 'r-open-bridge-att',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: {
            sid: 'sid-peer-1',
            page: [],
            next: null,
            writerEpoch: 3,
            contentRevision: 1,
            eventCut: 0,
            liveState: { status: 'idle', updatedAt: 1000 },
            readOnly: false,
          },
        };
      }
      if (path === '/api/yuri/swarm/catalog/session/command') {
        commands.push(body as Record<string, unknown>);
        return {
          requestId: 'r-cmd-bridge-att',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: { status: 'admitted', nativeInputId: 'inp-bridge-att', receipt: { status: 'accepted' } },
        };
      }
      return {};
    };

    const prevFetch = globalThis.fetch;
    // Simulate NSH JS runtime where raw fetch has no network stack
    (globalThis as { fetch?: unknown }).fetch = undefined;
    try {
      // Case A: native host supports swarmTarget and returns swarmVerified: true
      mockUploadStagedResult = {
        uri: 'file:///remote/peer/clip.txt',
        name: 'clip.txt',
        mime: 'text/plain',
        size: 12,
        swarmVerified: true,
      };
      const chatA = createSwarmDesktopChat(makeSwarmTarget(), {});
      await flushMicrotasks();
      await chatA.draftReady;
      const uuidA = '22222222-3333-4444-8555-666666666666';
      expect(
        chatA.captureAttachment().adopt([
          { uri: `local-attachment:${uuidA}`, name: 'clip.txt', mime: 'text/plain' },
        ]),
      ).toBe(true);
      chatA.setDraftText('With verified native bridge attachment');
      expect(await chatA.send()).toBe(true);
      expect(
        nativeCalls.some(
          c =>
            c.name === 'runtime.uploadStagedAttachment' &&
            c.body.uri === `local-attachment:${uuidA}` &&
            (c.body.swarmTarget as { sid?: string } | undefined)?.sid === 'sid-peer-1',
        ),
      ).toBe(true);
      expect(commands[0]).toMatchObject({
        sid: 'sid-peer-1',
        body: {
          files: [{ uri: 'file:///remote/peer/clip.txt', name: 'clip.txt', mime: 'text/plain' }],
        },
      });
      chatA.dispose();

      // Case B: legacy native host ignores swarmTarget and returns an unverified local path -> MUST reject, never leak local path!
      mockUploadStagedResult = {
        uri: 'file:///local/tmp/leaked.txt',
        name: 'leaked.txt',
        mime: 'text/plain',
      };
      const chatB = createSwarmDesktopChat(makeSwarmTarget(), {});
      await flushMicrotasks();
      await chatB.draftReady;
      const uuidB = '33333333-4444-4555-8666-777777777777';
      expect(
        chatB.captureAttachment().adopt([
          { uri: `local-attachment:${uuidB}`, name: 'leaked.txt', mime: 'text/plain' },
        ]),
      ).toBe(true);
      chatB.setDraftText('Must not leak local path');
      expect(await chatB.send()).toBe(false);
      expect(commands).toHaveLength(1);
      expect(chatB.draft()).toBe('Must not leak local path');
      expect(chatB.attachments()).toHaveLength(1);
      chatB.dispose();
    } finally {
      (globalThis as { fetch?: unknown }).fetch = prevFetch;
      mockUploadStagedResult = null;
    }
  });

  it('isolates draftHost by full account identity including issuerId even when accountId, writer, and sid match', async () => {
    mockRequestHandler = async path => {
      if (path === '/api/yuri/swarm/catalog/session/open') {
        return {
          requestId: 'r-open-iso',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: {
            sid: 'sid-shared-1',
            page: [],
            next: null,
            writerEpoch: 1,
            contentRevision: 1,
            eventCut: 0,
            liveState: { status: 'idle', updatedAt: 1000 },
            readOnly: false,
          },
        };
      }
      return {};
    };

    const scopeA = swarmAccountScopeKey({
      issuerId: 'https://issuer-a.example',
      accountId: 'alice',
      networkId: 'net-shared',
    });
    const scopeB = swarmAccountScopeKey({
      issuerId: 'https://issuer-b.example',
      accountId: 'alice',
      networkId: 'net-shared',
    });

    const targetA: Extract<ChatTarget, { kind: 'session' }> = {
      ...makeSwarmTarget('sid-shared-1'),
      remote: {
        hubId: SWARM_REMOTE_HUB_ID,
        hostId: 'dev-peer',
        instanceId: 'gw-peer',
        scopeGeneration: encodeSwarmScopeGeneration('default', 1, 'loc-1', scopeA),
      },
    };
    const targetB: Extract<ChatTarget, { kind: 'session' }> = {
      ...makeSwarmTarget('sid-shared-1'),
      remote: {
        hubId: SWARM_REMOTE_HUB_ID,
        hostId: 'dev-peer',
        instanceId: 'gw-peer',
        scopeGeneration: encodeSwarmScopeGeneration('default', 1, 'loc-1', scopeB),
      },
    };

    const chatA = createSwarmDesktopChat(targetA, {});
    await flushMicrotasks();
    await chatA.draftReady;
    chatA.setDraftText('Secret draft for Issuer A');
    await flushMicrotasks();
    chatA.dispose();

    const chatB = createSwarmDesktopChat(targetB, {});
    await flushMicrotasks();
    await chatB.draftReady;
    expect(chatB.draft()).toBe('');
    chatB.setDraftText('Secret draft for Issuer B');
    await flushMicrotasks();
    chatB.dispose();

    // Verify re-opening Issuer A still restores ONLY Issuer A's draft (zero cross-issuer overwrite!)
    const chatA2 = createSwarmDesktopChat(targetA, {});
    await flushMicrotasks();
    await chatA2.draftReady;
    expect(chatA2.draft()).toBe('Secret draft for Issuer A');
    chatA2.dispose();
  });

  it('retains history and an editable draft during a source outage, then reopens once without sending', async () => {
    const { signal } = await import('nsh');
    const down = signal(false);
    const opens: string[] = [];
    mockRequestHandler = async path => {
      opens.push(path);
      return { data: { page: [{ id: `m-${opens.length}`, role: 'assistant', text: 'History' }], writerEpoch: 1 } };
    };
    const chat = createSwarmDesktopChat(makeSwarmTarget('sid-peer-down'), { sourceOffline: down });
    await chat.draftReady;
    await flushMicrotasks();
    down.set(true);
    chat.setDraftText('Keep this draft');
    expect(chat.sourceOffline()).toBe(true);
    expect(chat.messages()).toHaveLength(1);
    expect(await chat.send()).toBe(false);
    expect(await chat.command('review', '')).toBe(false);
    expect(opens).toHaveLength(1);
    down.set(false);
    await flushMicrotasks();
    expect(chat.sourceOffline()).toBe(false);
    expect(chat.draft()).toBe('Keep this draft');
    expect(chat.messages()).toHaveLength(2);
    expect(opens).toEqual(Array(2).fill('/api/yuri/swarm/catalog/session/open'));
    chat.dispose();
  });

  it('keeps loaded messages visible and blocks all write commands while swarmOffline is true', async () => {
    const commands: Array<Record<string, unknown>> = [];
    mockRequestHandler = async (path, _method, body) => {
      if (path === '/api/yuri/swarm/catalog/session/open') {
        return {
          requestId: 'r-open-off',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: {
            sid: 'sid-peer-1',
            page: [
              { id: 'm-1', type: 'assistant', text: 'Already authorized history', finish: 'stop' },
            ],
            next: null,
            writerEpoch: 2,
            contentRevision: 1,
            eventCut: 0,
            liveState: { status: 'idle', updatedAt: 1000 },
            readOnly: false,
          },
        };
      }
      if (path === '/api/yuri/swarm/catalog/session/command') {
        commands.push(body as Record<string, unknown>);
        return {
          requestId: 'r-cmd-off',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: { status: 'admitted', nativeInputId: 'inp-off', receipt: { status: 'accepted' } },
        };
      }
      return {};
    };

    const { signal } = await import('nsh');
    const offline = signal(false);
    const chat = createSwarmDesktopChat(makeSwarmTarget('sid-offline-1'), {
      swarmOffline: () => offline(),
    });
    await flushMicrotasks();
    await chat.draftReady;
    expect(chat.messages()).toHaveLength(1);
    expect(chat.sendAdmission().allowed).toBe(true);

    // Transition to authorized_offline: messages stay visible, draft preserved, all writes blocked!
    offline.set(true);
    chat.setDraftText('Do not misfire while offline');
    expect(chat.messages()).toHaveLength(1);
    expect(chat.sendAdmission().allowed).toBe(false);
    expect(chat.subagentPromptReadOnly()).toBe(true);
    expect(await chat.send()).toBe(false);
    expect(await chat.command('review', 'args')).toBe(false);
    expect(await chat.steerInbox('in-1')).toBe(false);
    expect(await chat.cancelInbox('in-1')).toBe(false);
    await chat.stop();
    expect(commands).toHaveLength(0);
    expect(chat.draft()).toBe('Do not misfire while offline');

    // Recover online -> send works immediately!
    offline.set(false);
    expect(chat.sendAdmission().allowed).toBe(true);
    expect(await chat.send()).toBe(true);
    expect(commands).toHaveLength(1);
    chat.dispose();
  });

  it('supports inbox steer/cancel/edit, slash command, and receipt recovery on uncertain pending send', async () => {
    const commands: Array<Record<string, unknown>> = [];
    let receiptChecked = false;
    mockRequestHandler = async (path, _method, body) => {
      if (path === '/api/yuri/swarm/catalog/session/open') {
        return {
          requestId: 'r-open-cap',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: {
            sid: 'sid-peer-1',
            page: [],
            next: null,
            writerEpoch: 2,
            contentRevision: 1,
            eventCut: 0,
            liveState: { status: 'running', updatedAt: 1000 },
            readOnly: false,
          },
        };
      }
      if (path === '/api/yuri/swarm/catalog/session/command') {
        commands.push(body as Record<string, unknown>);
        return {
          requestId: 'r-cmd-cap',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: { status: 'admitted', nativeInputId: 'inp-cap', receipt: { status: 'accepted' } },
        };
      }
      if (path === '/api/yuri/swarm/catalog/session/receipt') {
        receiptChecked = true;
        return {
          requestId: 'r-rec-cap',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: { status: 'completed', receipt: { status: 'completed' } },
        };
      }
      return {};
    };

    const chat = createSwarmDesktopChat(makeSwarmTarget(), {});
    await flushMicrotasks();

    chat.inbox.set([{ id: 'inb-1', delivery: 'queue', payload: { text: 'Queued item', files: [] } }]);
    expect(await chat.steerInbox('inb-1')).toBe(true);
    expect(commands[0]).toMatchObject({
      sid: 'sid-peer-1',
      kind: 'steer',
      body: { inboxAction: 'update', inboxId: 'inb-1', delivery: 'steer' },
    });

    expect(await chat.cancelInbox('inb-1')).toBe(true);
    expect(commands[1]).toMatchObject({
      sid: 'sid-peer-1',
      kind: 'cancel',
      body: { inboxAction: 'delete', inboxId: 'inb-1' },
    });

    expect(await chat.command('compact', '')).toBe(true);
    expect(commands[2]).toMatchObject({
      sid: 'sid-peer-1',
      kind: 'prompt',
      body: { command: { name: 'compact', args: '' } },
    });

    chat.pendingSend.set({
      id: 'cmd-uncertain-1',
      text: 'Maybe delivered',
      files: [],
      delivery: 'steer',
      uncertain: true,
      inputMode: 'normal',
    });
    expect(await chat.recoverPendingSend()).toBe(true);
    expect(receiptChecked).toBe(true);
    expect(chat.pendingSend()).toBeNull();

    chat.dispose();
  });
});
