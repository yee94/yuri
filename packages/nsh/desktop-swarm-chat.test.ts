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

import { createSwarmDesktopChat, prefetchSwarmDesktopSession } from './desktop-swarm-chat';
import { clearSwarmTranscriptCache, swarmTranscriptCacheStats } from './swarm-transcript-cache';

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
      scopeGeneration: encodeSwarmScopeGeneration('default', 2, 'loc-1', 'issuer:account:network'),
    },
  };
}

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

describe('desktop-swarm-chat', () => {
  beforeEach(() => {
    clearSwarmTranscriptCache();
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
              nextPrompt: 'Verify the preview',
              shells: [{ id: 'sh_1', status: 'running', command: 'build', metadata: { background: true, callID: 'call' } }],
              inbox: [{ id: 'msg_queue', sessionID: 'ses_peer', delivery: 'queue', text: 'Later' }],
              children: [{ nativeId: 'ses_child', sid: 'sid_child', title: 'Explore', epoch: 3, running: true }],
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
    expect(chat.scopedChatTarget({ kind: 'session', id: 'ses_child', directory: 'wsref_test', title: 'Explore' }).id).toBe('sid_child');
    expect(chat.sessionWork().running.has('ses_child')).toBe(true);
    expect(chat.swarmNextPrompt()).toBe('Verify the preview');
    expect(chat.sessionWork().shells).toMatchObject([{ id: 'sh_1', sessionID: 'sid-peer-1', command: 'build' }]);
    emitHostEvent('runtime.event', { key: streamCall!.body.key, expectedHost: mockScope, data: JSON.stringify({
      sid: 'sid-peer-1', writerEpoch: 2, source: 'gw-peer:default', seq: 14, type: 'shell.exited', properties: { id: 'sh_1' },
    }) });
    expect(chat.sessionWork().shells).toEqual([]);
    expect(chat.inbox()).toMatchObject([{ id: 'msg_queue', sessionID: 'sid-peer-1', payload: { text: 'Later' } }]);
    emitHostEvent('runtime.event', { key: streamCall!.body.key, expectedHost: mockScope, data: JSON.stringify({
      sid: 'sid-peer-1', writerEpoch: 2, source: 'gw-peer:default', seq: 13, type: 'session.inbox.cancelled', properties: { inboxID: 'msg_queue' },
    }) });
    expect(chat.inbox()).toEqual([]);
    emitHostEvent('runtime.event', { key: streamCall!.body.key, expectedHost: mockScope, data: JSON.stringify({
      sid: 'sid-peer-1', writerEpoch: 2, source: 'gw-peer:default', seq: 12, type: 'yuri:session-next-prompt-changed',
      properties: { nextPrompt: 'Next step' },
    }) });
    expect(chat.swarmNextPrompt()).toBe('Next step');
    const sendTip = (sid: string, seq: number, type: string, properties: Record<string, unknown>) =>
      emitHostEvent('runtime.event', { key: streamCall!.body.key, expectedHost: mockScope, data: JSON.stringify({
        sid, writerEpoch: 2, source: 'gw-peer:default', seq, type, properties,
      }) });
    sendTip('sid-other', 20, 'yuri:session-next-prompt-changed', { nextPrompt: 'Wrong session' });
    expect(chat.swarmNextPrompt()).toBe('Next step');
    sendTip('sid-peer-1', 19, 'session.execution.started', {});
    sendTip('sid-peer-1', 18, 'yuri:session-next-prompt-changed', { nextPrompt: 'Late tip' });
    expect(chat.swarmNextPrompt()).toBe('');
    sendTip('sid-peer-1', 21, 'session.renamed', { sessionID: 'ses_peer', title: 'Writer title' });
    sendTip('sid-peer-1', 17, 'session.updated', { info: { id: 'ses_peer', title: 'Older title' } });
    expect(chat.title()).toBe('Writer title');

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
    mockRequestHandler = async (path, _method, body) => {
      if ((body as { localOnly?: boolean })?.localOnly) return { data: { page: [], writerEpoch: 2, readOnly: true } };
      opens.push(path);
      return { data: { page: [{ id: `m-${opens.length}`, role: 'assistant', text: 'History' }], writerEpoch: 2 } };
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
            sid: 'sid-offline-1',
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

    await chat.draftReady;
    chat.attachments.set([]);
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
    chat.inbox.set(['q1','q2'].map(id => ({ id, delivery: 'queue', payload: { text: id } })));
    expect(await chat.reorderInbox('q1', 'q2')).toBe(true);
    expect(commands[3]).toMatchObject({ kind: 'queue', body: { inboxAction: 'reorder', expected: ['q1','q2'], move: ['q1'] } });
    chat.setDraftText('Keep this');
    expect(await chat.editInbox('q1')).toBe(false);
    expect(chat.draft()).toBe('Keep this');
    expect(commands).toHaveLength(4);
    chat.setDraftText('');
    const edited = await chat.editInbox('q1');
    expect(chat.queueError()).toBe('');
    expect(edited).toBe(true);
    expect(chat.draft()).toBe('q1');
    expect(chat.queueEdit()).toBeNull();
    expect(commands[4]).toMatchObject({ kind: 'cancel', body: { inboxAction: 'delete', inboxId: 'q1' } });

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

  it('hydrates A->B->A immediately from bounded SWR cache without caching liveState, and revalidates with knownContentRevision/knownWriterEpoch/knownPageDigest', async () => {
    const digestV1 = 'd'.repeat(64);
    const openRequests: Array<Record<string, unknown>> = [];
    let releaseSecondOpen: (() => void) | null = null;
    let openCall = 0;

    mockRequestHandler = async (path, _method, body) => {
      if (path !== '/api/yuri/swarm/catalog/session/open') return {};
      const reqBody = (body ?? {}) as Record<string, unknown>;
      openRequests.push(reqBody);
      if (reqBody.localOnly) {
        throw Object.assign(new Error('No local replica'), { code: 'session_source_unavailable' });
      }
      openCall++;
      if (openCall === 1) {
        return {
          requestId: 'open-1',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: {
            sid: 'sid-swr-1',
            page: [
              { id: 'm1', role: 'user', text: 'Question A' },
              { id: 'm2', role: 'assistant', text: 'Rich Answer A' },
            ],
            pageDigest: digestV1,
            next: 'cur-1',
            writerEpoch: 2,
            contentRevision: 5,
            eventCut: 10,
            liveState: {
              status: 'running',
              pendingPermissions: [{ id: 'perm-live', title: 'Approve' }],
            },
            readOnly: false,
            sourceDeviceName: 'Mac Studio',
          },
        };
      }
      await new Promise<void>(resolve => {
        releaseSecondOpen = resolve;
      });
      return {
        requestId: 'open-2',
        servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
        data: {
          sid: 'sid-swr-1',
          page: [],
          pageDigest: digestV1,
          unchanged: true,
          next: 'cur-1',
          writerEpoch: 2,
          contentRevision: 5,
          eventCut: 12,
          liveState: { status: 'idle', pendingPermissions: [] },
          readOnly: false,
          sourceDeviceName: 'Mac Studio',
        },
      };
    };

    const targetA = makeSwarmTarget('sid-swr-1');
    const chatA1 = createSwarmDesktopChat(targetA, {});
    await flushMicrotasks();
    expect(chatA1.messages().map(m => m.text)).toEqual(['Question A', 'Rich Answer A']);
    expect(chatA1.busy()).toBe(true);
    expect(chatA1.permissions()).toHaveLength(1);
    chatA1.dispose();

    // Reopen A (simulating A -> B -> A remount): must render immediately before /open settles,
    // without loading/connecting state, without localOnly request, and without stale cached liveState!
    openRequests.length = 0;
    const chatA2 = createSwarmDesktopChat(targetA, {});
    expect(chatA2.historySeedShown()).toBe(true);
    expect(chatA2.historyDisplayable()).toBe(true);
    expect(chatA2.initialHistoryPending()).toBe(false);
    expect(chatA2.loading()).toBe(false);
    expect(chatA2.messages().map(m => m.text)).toEqual(['Question A', 'Rich Answer A']);
    expect(chatA2.more()).toBe(true);
    // Live state must NEVER be restored from cache
    expect(chatA2.busy()).toBe(false);
    expect(chatA2.permissions()).toEqual([]);

    await flushMicrotasks(12);
    // Memory hit skips localOnly and sends full known* triplet to writer
    expect(openRequests).toEqual([
      {
        sid: 'sid-swr-1',
        limit: 20,
        knownContentRevision: 5,
        knownWriterEpoch: 2,
        knownPageDigest: digestV1,
      },
    ]);

    expect(releaseSecondOpen).toBeTruthy();
    releaseSecondOpen!();
    await flushMicrotasks(12);
    expect(chatA2.messagesResolved()).toBe(true);
    expect(chatA2.messages().map(m => m.text)).toEqual(['Question A', 'Rich Answer A']);
    expect(chatA2.busy()).toBe(false);
    expect(chatA2.permissions()).toEqual([]);
    const watchCall = nativeCalls.filter(c => c.name === 'runtime.stream').at(-1);
    expect(String(watchCall?.body.path)).toContain('afterEvent=12');
    chatA2.dispose();
  });

  it('removes a warm transcript and blocks writes when its background check loses access', async () => {
    const target = makeSwarmTarget('sid-revoked-swr');
    mockRequestHandler = async () => ({ data: { sid: target.id, writerEpoch: 2, contentRevision: 1,
      page: [{ id: 'm1', role: 'assistant', text: 'Visible before revocation' }], pageDigest: 'a'.repeat(64) } });
    const first = createSwarmDesktopChat(target, {});
    await flushMicrotasks(12);
    first.dispose();
    mockRequestHandler = async () => { throw Object.assign(new Error('denied'), { status: 403, code: 'denied' }); };
    const reopened = createSwarmDesktopChat(target, {});
    expect(reopened.messages()).toHaveLength(1);
    await flushMicrotasks(12);
    expect(reopened.messages()).toHaveLength(0);
    expect(reopened.historySeedShown()).toBe(false);
    expect(reopened.subagentPromptReadOnly()).toBe(true);
    reopened.dispose();
    const again = createSwarmDesktopChat(target, {});
    expect(again.messages()).toHaveLength(0);
    again.dispose();
  });

  it('does not short-circuit revalidation when gateway omits pageDigest', async () => {
    const openRequests: Array<Record<string, unknown>> = [];
    mockRequestHandler = async (path, _method, body) => {
      if (path !== '/api/yuri/swarm/catalog/session/open') return {};
      const reqBody = (body ?? {}) as Record<string, unknown>;
      if (reqBody.localOnly) throw Object.assign(new Error('miss'), { code: 'session_source_unavailable' });
      openRequests.push(reqBody);
      return {
        requestId: 'open-no-digest',
        data: {
          sid: 'sid-no-digest',
          page: [{ id: 'm1', role: 'assistant', text: `Reply ${openRequests.length}` }],
          next: null,
          writerEpoch: 2,
          contentRevision: 5,
          eventCut: 3,
          readOnly: false,
        },
      };
    };

    const target = makeSwarmTarget('sid-no-digest');
    const c1 = createSwarmDesktopChat(target, {});
    await flushMicrotasks();
    c1.dispose();

    const c2 = createSwarmDesktopChat(target, {});
    expect(c2.messages().map(m => m.text)).toEqual(['Reply 1']);
    await flushMicrotasks();
    expect(openRequests[1]).toEqual({ sid: 'sid-no-digest', limit: 20 });
    expect(c2.messages().map(m => m.text)).toEqual(['Reply 2']);
    c2.dispose();
  });

  it('cold-opens with concurrent localOnly replica seed, upgrades to authoritative full page, and drops out-of-order late localOnly responses', async () => {
    const digest = 'e'.repeat(64);
    let resolveLocal: (() => void) | null = null;
    let resolveWriter: (() => void) | null = null;
    const seenPayloads: Array<Record<string, unknown>> = [];

    // Case 1: localOnly returns fast before slow writer
    mockRequestHandler = async (path, _method, body) => {
      if (path !== '/api/yuri/swarm/catalog/session/open') return {};
      const reqBody = (body ?? {}) as Record<string, unknown>;
      seenPayloads.push(reqBody);
      if (reqBody.localOnly) {
        await new Promise<void>(r => { resolveLocal = r; });
        return {
          requestId: 'seed-local',
          data: {
            sid: 'sid-cold-1',
            page: [{ id: 'rep-1', role: 'assistant', text: 'Plain text replica seed' }],
            next: null,
            writerEpoch: 2,
            contentRevision: 4,
            eventCut: null,
            readOnly: true,
          },
        };
      }
      await new Promise<void>(r => { resolveWriter = r; });
      return {
        requestId: 'writer-full',
        data: {
          sid: 'sid-cold-1',
          page: [
            {
              info: { id: 'm-full-1', role: 'assistant' },
              parts: [
                { type: 'text', text: 'Authoritative full message' },
                { type: 'tool', id: 't1', tool: 'bash', state: { status: 'completed' } },
              ],
            },
          ],
          pageDigest: digest,
          next: null,
          writerEpoch: 2,
          contentRevision: 5,
          eventCut: 8,
          liveState: { status: 'idle' },
          readOnly: false,
        },
      };
    };

    const chat1 = createSwarmDesktopChat(makeSwarmTarget('sid-cold-1'), {});
    await flushMicrotasks(12);
    expect(seenPayloads).toEqual([
      { sid: 'sid-cold-1', limit: 20, localOnly: true, allowReplica: true },
      { sid: 'sid-cold-1', limit: 20 },
    ]);

    // Local seed arrives first -> immediately displayable, NOT resolved, NOT cached as full page
    expect(resolveLocal).toBeTruthy();
    resolveLocal!();
    await flushMicrotasks(12);
    expect(chat1.historySeedShown()).toBe(true);
    expect(chat1.historyDisplayable()).toBe(true);
    expect(chat1.initialHistoryPending()).toBe(false);
    expect(chat1.messagesResolved()).toBe(false);
    expect(chat1.messages().map(m => m.text)).toEqual(['Plain text replica seed']);
    expect(swarmTranscriptCacheStats().entries).toBe(0);

    // Authoritative full page arrives -> replaces replica seed cleanly and populates full-page SWR cache
    expect(resolveWriter).toBeTruthy();
    resolveWriter!();
    await flushMicrotasks(12);
    expect(chat1.messagesResolved()).toBe(true);
    expect(chat1.messages().map(m => m.id)).toEqual(['m-full-1']);
    expect(chat1.messages()[0]?.tools).toHaveLength(1);
    expect(swarmTranscriptCacheStats().entries).toBe(1);
    chat1.dispose();

    // Case 2: Authoritative writer resolves BEFORE late localOnly -> late localOnly MUST be ignored!
    clearSwarmTranscriptCache();
    resolveLocal = null;
    resolveWriter = null;
    mockRequestHandler = async (path, _method, body) => {
      if (path !== '/api/yuri/swarm/catalog/session/open') return {};
      const reqBody = (body ?? {}) as Record<string, unknown>;
      if (reqBody.localOnly) {
        await new Promise<void>(r => { resolveLocal = r; });
        return {
          requestId: 'late-local',
          data: {
            sid: 'sid-cold-3',
            page: [{ id: 'stale-rep', role: 'assistant', text: 'Late plain replica' }],
            writerEpoch: 2,
            contentRevision: 4,
            readOnly: true,
          },
        };
      }
      await new Promise<void>(r => { resolveWriter = r; });
      return {
        requestId: 'fast-writer',
        data: {
          sid: 'sid-cold-3',
          page: [{ id: 'm-fast', role: 'assistant', text: 'Fast full writer reply' }],
          pageDigest: digest,
          writerEpoch: 2,
          contentRevision: 5,
          eventCut: 9,
          readOnly: false,
        },
      };
    };
    const chat3 = createSwarmDesktopChat(makeSwarmTarget('sid-cold-3'), {});
    await flushMicrotasks(12);
    expect(resolveWriter).toBeTruthy();
    resolveWriter!();
    await flushMicrotasks(12);
    expect(chat3.messages().map(m => m.text)).toEqual(['Fast full writer reply']);
    expect(resolveLocal).toBeTruthy();
    resolveLocal!();
    await flushMicrotasks(12);
    expect(chat3.messages().map(m => m.text)).toEqual(['Fast full writer reply']);
    chat3.dispose();
  });

  it('preserves paginated older messages across A->B->A unchanged revalidation, invalidates pageDigest on live delta, and protects against epoch/scope changes and offline failures', async () => {
    const digest = 'f'.repeat(64);
    const { signal } = await import('nsh');
    let phase: 'initial' | 'unchanged' | 'offline' | 'epoch3' = 'initial';
    const seenOpens: Array<Record<string, unknown>> = [];

    mockRequestHandler = async (path, _method, body) => {
      if (path !== '/api/yuri/swarm/catalog/session/open') return {};
      const reqBody = (body ?? {}) as Record<string, unknown>;
      if (reqBody.localOnly) throw Object.assign(new Error('miss'), { code: 'session_source_unavailable' });
      seenOpens.push(reqBody);
      if (reqBody.before === 'cur-old') {
        return {
          requestId: 'older',
          data: {
            sid: 'sid-page-1',
            page: [{ id: 'm0', role: 'user', text: 'Older message' }],
            next: null,
            writerEpoch: 2,
            contentRevision: 5,
            readOnly: false,
          },
        };
      }
      if (phase === 'offline') {
        throw Object.assign(new Error('Source offline'), { code: 'session_source_unavailable' });
      }
      if (phase === 'unchanged') {
        return {
          requestId: 'unchanged',
          data: {
            sid: 'sid-page-1',
            page: [],
            pageDigest: digest,
            unchanged: true,
            next: 'cur-old',
            writerEpoch: 2,
            contentRevision: 5,
            eventCut: 10,
            liveState: { status: 'idle' },
            readOnly: false,
          },
        };
      }
      if (phase === 'epoch3') {
        return {
          requestId: 'epoch3',
          data: {
            sid: 'sid-page-1',
            page: [{ id: 'm-e3', role: 'assistant', text: 'Epoch 3 message' }],
            pageDigest: '9'.repeat(64),
            unchanged: false,
            next: null,
            writerEpoch: 3,
            contentRevision: 1,
            eventCut: 1,
            liveState: { status: 'idle' },
            readOnly: false,
          },
        };
      }
      return {
        requestId: 'init',
        data: {
          sid: 'sid-page-1',
          page: [{ id: 'm1', role: 'assistant', text: 'Latest message' }],
          pageDigest: digest,
          next: 'cur-old',
          writerEpoch: 2,
          contentRevision: 5,
          eventCut: 10,
          liveState: { status: 'idle' },
          readOnly: false,
        },
      };
    };

    const target = makeSwarmTarget('sid-page-1');
    const c1 = createSwarmDesktopChat(target, {});
    await flushMicrotasks();
    await c1.loadOlder();
    expect(c1.messages().map(m => m.id)).toEqual(['m0', 'm1']);
    expect(c1.more()).toBe(false);
    c1.dispose();

    // 1. Reopen with unchanged: true -> keeps [m0, m1] and keeps more() === false!
    phase = 'unchanged';
    const c2 = createSwarmDesktopChat(target, {});
    expect(c2.messages().map(m => m.id)).toEqual(['m0', 'm1']);
    expect(c2.more()).toBe(false);
    await flushMicrotasks();
    expect(c2.messages().map(m => m.id)).toEqual(['m0', 'm1']);
    expect(c2.more()).toBe(false);

    // 2. Live streaming delta clears pageDigest -> flushing on dispose preserves streamed text
    // and forces next reopen to do full revalidation (no knownPageDigest short-circuit)
    const streamCall = nativeCalls.filter(c => c.name === 'runtime.stream').at(-1)!;
    emitHostEvent('runtime.event', {
      key: streamCall.body.key,
      expectedHost: mockScope,
      data: JSON.stringify({
        sid: 'sid-page-1',
        writerEpoch: 2,
        source: 'gw-peer:default',
        seq: 11,
        type: 'session.text.delta',
        timestamp: 2000,
        properties: { assistantMessageID: 'm2', delta: 'Live chunk' },
      }),
    });
    expect(c2.messages().map(m => m.id)).toEqual(['m0', 'm1', 'm2']);
    c2.dispose();

    // 3. Reopen while writer is offline -> keeps cached messages visible (never clears!), surfaces real sourceOffline!
    phase = 'offline';
    const down = signal(false);
    seenOpens.length = 0;
    const c3 = createSwarmDesktopChat(target, { sourceOffline: down });
    expect(c3.messages().map(m => m.id)).toEqual(['m0', 'm1', 'm2']);
    await flushMicrotasks();
    // Because delta cleared pageDigest, no knownPageDigest was sent
    expect(seenOpens[0]).toEqual({ sid: 'sid-page-1', limit: 20 });
    expect(c3.messages().map(m => m.id)).toEqual(['m0', 'm1', 'm2']);
    expect(c3.sourceOffline()).toBe(true);
    expect(c3.messageReadError()).toContain('Source offline');
    expect(c3.sendAdmission().allowed).toBe(false);

    // 4. Writer recovers on epoch 3 -> invalidates epoch 2 cache and replaces messages cleanly
    phase = 'epoch3';
    await c3.refreshHistory();
    expect(c3.messages().map(m => m.id)).toEqual(['m-e3']);
    expect(c3.sourceOffline()).toBe(false);
    c3.dispose();

    // 5. Cross-lease isolation: rotating lease must NOT hit cached epoch 3 entry
    mockScope = { hostID: 'local', lease: 'lease-chat-2' };
    phase = 'offline';
    const cOtherLease = createSwarmDesktopChat(
      {
        ...target,
        remote: { ...target.remote!, scopeGeneration: encodeSwarmScopeGeneration('default', 3) },
      },
      {},
    );
    expect(cOtherLease.messages()).toEqual([]);
    expect(cOtherLease.historySeedShown()).toBe(false);
    cOtherLease.dispose();
  });

  it('desktop Swarm hover/press prefetch joins formal open in-flight, avoids duplicate requests, skips when in memory, and validates liveState against writer on click', async () => {
    const digest = 'd'.repeat(64);
    const seenPaths: string[] = [];
    const seenBodies: Array<Record<string, unknown>> = [];
    let releaseFirstOpen!: (res: unknown) => void;
    let phase: 'inflight' | 'revalidate' = 'inflight';

    mockRequestHandler = async (path, _method, body) => {
      seenPaths.push(path);
      const reqBody = (body ?? {}) as Record<string, unknown>;
      if (reqBody.localOnly) throw Object.assign(new Error('miss'), { code: 'session_source_unavailable' });
      seenBodies.push(reqBody);
      if (phase === 'inflight') {
        return await new Promise(resolve => {
          releaseFirstOpen = resolve;
        });
      }
      return {
        requestId: 'revalidate',
        data: {
          sid: 'sid-prefetch-1',
          page: [],
          pageDigest: digest,
          unchanged: true,
          next: 'cur-old',
          writerEpoch: 2,
          contentRevision: 6,
          eventCut: 12,
          liveState: { status: 'running' },
          readOnly: false,
        },
      };
    };

    const target = makeSwarmTarget('sid-prefetch-1');
    // 1. Hover prefetch starts a single Swarm /open request (never legacy /api/session).
    const hoverPromise = prefetchSwarmDesktopSession(target, { mode: 'hover' });
    await flushMicrotasks();
    expect(seenBodies).toHaveLength(1);
    expect(seenBodies[0]).toMatchObject({ prefetch: true });
    expect(seenPaths.every(p => p === '/api/yuri/swarm/catalog/session/open')).toBe(true);

    // 2. Formal open while hover prefetch is still in-flight joins the exact same request (no duplicate /open).
    const chat1 = createSwarmDesktopChat(target, {});
    await flushMicrotasks();
    expect(seenBodies).toHaveLength(1);

    releaseFirstOpen({
      requestId: 'prefetched',
      data: {
        sid: 'sid-prefetch-1',
        page: [{ id: 'm1', role: 'assistant', text: 'Prefetched latest page' }],
        pageDigest: digest,
        next: 'cur-old',
        writerEpoch: 2,
        contentRevision: 6,
        eventCut: 11,
        liveState: { status: 'idle' },
        readOnly: false,
      },
    });
    await hoverPromise;
    await flushMicrotasks();
    expect(chat1.messages().map(m => m.text)).toEqual(['Prefetched latest page']);
    expect(chat1.busy()).toBe(false);
    chat1.dispose();

    // 3. Memory-first: subsequent hover/press prefetch skips network completely.
    seenBodies.length = 0;
    expect(await prefetchSwarmDesktopSession(target, { mode: 'hover' })).toBeNull();
    expect(await prefetchSwarmDesktopSession(target, { mode: 'press' })).toBeNull();
    expect(seenBodies).toHaveLength(0);

    // 4. Reopening after prefetch completes renders immediately from memory and still validates liveState via known* with writer.
    phase = 'revalidate';
    const chat2 = createSwarmDesktopChat(target, {});
    expect(chat2.messages().map(m => m.text)).toEqual(['Prefetched latest page']);
    expect(chat2.historySeedShown()).toBe(true);
    expect(chat2.busy()).toBe(false);
    await flushMicrotasks();
    expect(seenBodies).toEqual([
      {
        sid: 'sid-prefetch-1',
        limit: 20,
        knownContentRevision: 6,
        knownWriterEpoch: 2,
        knownPageDigest: digest,
      },
    ]);
    expect(chat2.busy()).toBe(true);
    chat2.dispose();
  });
});
