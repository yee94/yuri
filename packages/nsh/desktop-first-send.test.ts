import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Submission } from './model';
import { createDesktopFirstSendController, type DesktopFirstSendChat, type DesktopFirstSendResult } from './desktop-first-send';

const harness = vi.hoisted(() => ({
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
  cleanups: [] as Array<() => void>,
  disposers: [] as Array<() => void>,
  lifecycle: 'active',
  locale: 'en-US',
  desktop: true,
  call: vi.fn(),
  storage: new Map<string, string>(),
  getItem: vi.fn(),
  setItem: vi.fn(),
}));

vi.mock('nsh', () => ({
  batch: <T>(work: () => T) => work(),
  platform: { os: 'macos' },
  Storage: { getItem: harness.getItem, setItem: harness.setItem },
  signal: <T>(initial: T) => {
    let value = initial;
    return Object.assign(() => value, {
      set: (next: T) => {
        value = next;
      },
      update: (work: (prev: T) => T) => {
        value = work(value);
      },
    });
  },
  lifecycle: () => harness.lifecycle,
  locale: () => harness.locale,
  untracked: <T>(work: () => T) => work(),
  effect: (work: () => void | (() => void)) => {
    const stop = work();
    if (stop) harness.disposers.push(stop);
  },
  cleanup: (work: () => void) => harness.cleanups.push(work),
  host: {
    available: () => true,
    params: { get desktop() { return harness.desktop; } },
    call: harness.call,
    on: (name: string, work: (payload: unknown) => void) => {
      const listeners = harness.listeners.get(name) ?? new Set();
      listeners.add(work);
      harness.listeners.set(name, listeners);
      return () => {
        listeners.delete(work);
      };
    },
  },
}));

const flush = async () => {
  for (let i = 0; i < 120; i++) await Promise.resolve();
};
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const target = { kind: 'session' as const, id: 'ses_first', title: 'First Send', directory: '/repo' };
const scope = { hostID: 'local', lease: 'lease-1' };

let handle: (path: string, method: string, body: unknown) => unknown;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  harness.lifecycle = 'active';
  harness.locale = 'en-US';
  harness.desktop = true;
  harness.listeners.clear();
  harness.cleanups = [];
  harness.disposers = [];
  harness.storage.clear();
  harness.getItem.mockReset().mockImplementation(async (key: string) => harness.storage.get(key) ?? null);
  harness.setItem.mockReset().mockImplementation(async (key: string, value: string) => {
    harness.storage.set(key, value);
  });
  handle = (reqPath, method, body) => {
    if (reqPath === '/api/session/active') return {};
    if (/^\/api\/session\/[^/?]+\?/.test(reqPath)) return { id: target.id };
    if (reqPath.includes('/message?')) return { data: [] };
    if (reqPath.includes('/inbox?') || reqPath.includes('/form?') || reqPath.includes('/permission/request?')) return [];
    if (reqPath.includes('/prompt?') && method === 'POST') {
      const row = body as { id: string };
      return { id: row.id, sessionID: target.id, delivery: 'steer', payload: { text: 'hello' } };
    }
    return {};
  };
  harness.call.mockReset().mockImplementation(async (name, input) => {
    if (name === 'connection.list') {
      return {
        connections: [{ id: 'local', url: 'http://127.0.0.1:4096', label: 'Local', lastUsedAt: 0 }],
        selected: 'local',
        runtimeScope: scope,
      };
    }
    if (name === 'runtime.request') {
      return { status: 200, body: await handle(input.path, input.method, input.body) };
    }
    if (name === 'runtime.uploadStagedAttachment') {
      return { uri: 'file:///tmp/uploaded.png', name: input.name, mime: input.mime, size: 1024 };
    }
    return true;
  });
});

afterEach(() => {
  harness.disposers.forEach(stop => stop());
  harness.cleanups.forEach(stop => stop());
  vi.useRealTimers();
});

const requests = () => harness.call.mock.calls.filter(([name]) => name === 'runtime.request').map(([, input]) => input);

describe('createDesktopFirstSendController + real createChat', () => {
  it('retains first send across chat deactivation and unmount, completing prompt admission cleanly', async () => {
    const state = await import('./state');
    const drafts = await import('./drafts');
    await state.loadConnections();

    // Stage pending first message exactly as DesktopNewSession does.
    const staged = drafts.openDraft('local', target);
    await staged.ready;
    staged.pendingSend.set({
      id: 'msg_first_1',
      text: 'Hello from new session',
      files: [{ uri: 'local-attachment:11111111-1111-4111-8111-111111111111', name: 'shot.png', mime: 'image/png' }],
      delivery: 'steer',
      uncertain: false,
      inputMode: 'normal',
      references: { text: 'Hello from new session', references: [], scope: { ...staged.scope } },
    });
    await staged.flush();
    await staged.close();

    const uploadGate = deferred<{ uri: string; name: string; mime: string; size: number }>();
    const prevCall = harness.call.getMockImplementation()!;
    harness.call.mockImplementation(async (name, input) => {
      if (name === 'runtime.uploadStagedAttachment') return uploadGate.promise;
      return prevCall(name, input);
    });

    const chat = state.createChat(target);
    chat.active.set(true);
    await chat.draftReady;
    await flush();

    const results: DesktopFirstSendResult[] = [];
    let mounted = true;
    const controller = createDesktopFirstSendController({
      messageID: 'msg_first_1',
      chat,
      captureHostOperation: () => state.captureHostOperation(),
      hasActiveLane: () => true,
      mounted: () => mounted,
      onSettled: res => results.push(res),
    });

    controller.trigger();
    await flush();
    expect(chat.sending()).toBe(true);

    // Simulate switching away to another session and warm-pool evicting this DesktopChat mid-upload.
    chat.active.set(false);
    mounted = false;
    controller.dispose();
    chat.dispose();
    await flush();

    // Upload resolves after unmount: retained lease keeps send alive and finishes prompt POST!
    uploadGate.resolve({ uri: 'file:///tmp/uploaded.png', name: 'shot.png', mime: 'image/png', size: 1024 });
    await flush();

    const promptPosts = requests().filter(r => r.path.includes('/prompt?') && r.method === 'POST');
    expect(promptPosts).toHaveLength(1);
    expect(results).toEqual([{ kind: 'sent' }]);
    expect(chat.pendingSend()).toBeNull();
  });

  it('uses directFirstSessionPrompt via retainFirstSend so no redundant revert-commit metadata read runs', async () => {
    const state = await import('./state');
    const drafts = await import('./drafts');
    await state.loadConnections();

    const staged = drafts.openDraft('local', target);
    await staged.ready;
    staged.pendingSend.set({
      id: 'msg_direct_1',
      text: 'Direct first prompt',
      files: [],
      delivery: 'steer',
      uncertain: false,
      inputMode: 'normal',
      references: { text: 'Direct first prompt', references: [], scope: { ...staged.scope } },
    });
    await staged.flush();
    await staged.close();

    const chat = state.createChat(target);
    chat.active.set(true);
    await chat.draftReady;
    await flush();

    const beforeSessionReads = requests().filter(r => /^\/api\/session\/ses_first\?/.test(r.path)).length;
    const results: DesktopFirstSendResult[] = [];
    const controller = createDesktopFirstSendController({
      messageID: 'msg_direct_1',
      chat,
      captureHostOperation: () => state.captureHostOperation(),
      hasActiveLane: () => true,
      mounted: () => true,
      onSettled: res => results.push(res),
    });

    controller.trigger();
    await flush();

    const afterSessionReads = requests().filter(r => /^\/api\/session\/ses_first\?/.test(r.path)).length;
    // Only admitNewInput refreshes session authority once; commitStagedRevertBeforeSend does NOT do a second read.
    expect(afterSessionReads - beforeSessionReads).toBeLessThanOrEqual(1);
    expect(results).toEqual([{ kind: 'sent' }]);
  });

  it('retries pre-dispatch silent false/undefined aborts and never strands a silent red exclamation', async () => {
    const pending: Submission = {
      id: 'msg_retry',
      text: 'Retry me',
      files: [],
      delivery: 'steer',
      uncertain: false,
      inputMode: 'normal',
    };
    let currentPending: Submission | null = pending;
    let attempts = 0;
    const releaseMock = vi.fn();
    const chat: DesktopFirstSendChat = {
      draftStatus: () => 'ready',
      pendingSend: () => currentPending,
      sending: () => false,
      error: () => '',
      retainFirstSend: vi.fn(() => releaseMock),
      retrySend: vi.fn(async () => {
        attempts += 1;
        if (attempts === 1) return undefined;
        if (attempts === 2) return false;
        currentPending = null;
        return true;
      }),
    };

    const results: DesktopFirstSendResult[] = [];
    const controller = createDesktopFirstSendController({
      messageID: 'msg_retry',
      chat,
      captureHostOperation: () => ({ scope, generation: 1, current: () => true, request: vi.fn() }),
      hasActiveLane: () => true,
      mounted: () => true,
      maxPreDispatchRetries: 2,
      retryDelayMs: 50,
      onSettled: res => results.push(res),
    });

    controller.trigger();
    await flush();
    expect(attempts).toBe(1);
    expect(results).toEqual([]);

    await vi.advanceTimersByTimeAsync(50);
    await flush();
    expect(attempts).toBe(2);
    expect(results).toEqual([]);

    await vi.advanceTimersByTimeAsync(100);
    await flush();
    expect(attempts).toBe(3);
    expect(results).toEqual([{ kind: 'sent' }]);
    expect(releaseMock).toHaveBeenCalledTimes(3);
  });

  it('never auto-retries once uncertain=true or after an error is recorded, and reports silent flag accurately', async () => {
    const makeController = (opts: { uncertain: boolean; error: string; maxRetries?: number }) => {
      const pending: Submission = {
        id: 'msg_fail',
        text: 'Fail',
        files: [],
        delivery: 'steer',
        uncertain: false,
        inputMode: 'normal',
      };
      let currentPending: Submission | null = pending;
      let err = '';
      const retrySend = vi.fn(async () => {
        currentPending = { ...pending, uncertain: opts.uncertain };
        err = opts.error;
        return false;
      });
      const results: DesktopFirstSendResult[] = [];
      const controller = createDesktopFirstSendController({
        messageID: 'msg_fail',
        chat: {
          draftStatus: () => 'ready',
          pendingSend: () => currentPending,
          sending: () => false,
          error: () => err,
          retainFirstSend: () => () => {},
          retrySend,
        },
        captureHostOperation: () => ({ scope, generation: 1, current: () => true, request: vi.fn() }),
        hasActiveLane: () => true,
        mounted: () => true,
        maxPreDispatchRetries: opts.maxRetries ?? 2,
        retryDelayMs: 10,
        onSettled: res => results.push(res),
      });
      return { controller, retrySend, results };
    };

    // Uncertain after writeAhead -> NEVER auto-retried.
    const uncertainCase = makeController({ uncertain: true, error: 'network dropped' });
    uncertainCase.controller.trigger();
    await flush();
    await vi.advanceTimersByTimeAsync(500);
    expect(uncertainCase.retrySend).toHaveBeenCalledTimes(1);
    expect(uncertainCase.results).toEqual([{ kind: 'failed', silent: false }]);

    // Silent failure exhausting retries -> reports silent: true so DesktopChat shows toast.
    const silentCase = makeController({ uncertain: false, error: '', maxRetries: 1 });
    silentCase.controller.trigger();
    await flush();
    await vi.advanceTimersByTimeAsync(50);
    await flush();
    expect(silentCase.retrySend).toHaveBeenCalledTimes(2);
    expect(silentCase.results).toEqual([{ kind: 'failed', silent: true }]);
  });

  it('keeps Goal bound across window switches and resets sending after a runtime readiness dip', async () => {
    const state = await import('./state');
    await state.loadConnections();

    let runtimeReady = true;
    const conn = state.app.connection()!;
    const activeRuntime = {
      connectionId: conn.id,
      connection: () => conn,
      runtimeScope: () => scope,
      online: () => true,
      loading: () => false,
      authExpired: () => false,
      relayAuthFailed: () => false,
      everConnectedForHost: () => true,
      projects: () => [],
      activeProjectId: () => null,
      sessions: () => [],
      bots: () => [],
      botsEnabled: () => false,
      tasks: () => [],
      sessionWork: () => ({ running: new Set<string>(), attention: new Set<string>(), authoritative: true }),
      sessionIndexCheckouts: () => new Map(),
      sessionIndexPins: () => [],
      sessionIndexSupportsTaskSettle: () => false,
      notificationCatalog: () => ({ scope: null, refreshGeneration: 0, complete: false, domains: { projects: 'unknown', sessions: 'unknown', bots: 'unknown', tasks: 'unknown' }, error: null }),
      epoch: () => 1,
      ready: () => runtimeReady,
      captureHostOperation: () => state.captureHostOperation(),
      captureHostRequest: () => state.captureHostRequest(),
      refresh: async () => {},
      subscribeEvents: () => () => {},
    } as const;
    let focused = true;
    const unregister = state.registerActiveHostRuntimeResolver(() => focused ? activeRuntime as unknown as import('./state').ActiveHostRuntime : null);

    try {
      const chat = state.createChat(target);
      chat.active.set(true);
      await chat.draftReady;
      await flush();

      const gate = deferred<unknown>();
      const prev = handle;
      focused = false;
      state.app.connection.set({ ...conn, id: 'other-window' });
      chat.setDraftText('/goal Verify bound window');
      expect(await chat.send()).toBe(true);
      expect(harness.call).toHaveBeenCalledWith('runtime.request', expect.objectContaining({ expectedHost: scope, body: expect.objectContaining({ name: 'goal', text: 'Verify bound window' }) }));
      state.app.connection.set(conn);
      focused = true;
      handle = (p, m, b) => (p.includes('/prompt?') ? gate.promise : prev(p, m, b));
      chat.setDraftText('Transient dip test');
      const flight = chat.send();
      await flush();
      expect(chat.sending()).toBe(true);

      // Runtime readiness dips transiently while prompt POST is in flight.
      runtimeReady = false;
      gate.reject(new Error('transient'));
      expect(await flight).toBe(false);
      // sending MUST NOT stay permanently wedged at true!
      expect(chat.sending()).toBe(false);
    } finally {
      unregister();
    }
  });

  it('does not emit spurious unknown-command error in recoverPendingSend for unsent (uncertain=false) command', async () => {
    const state = await import('./state');
    const drafts = await import('./drafts');
    await state.loadConnections();

    const staged = drafts.openDraft('local', target);
    await staged.ready;
    staged.pendingSend.set({
      id: 'cmd_1',
      text: '/compact',
      files: [],
      delivery: 'steer',
      uncertain: false,
      inputMode: 'normal',
      command: { name: 'compact', text: '' },
      references: { text: '/compact', references: [], scope: { ...staged.scope } },
    });
    await staged.flush();
    await staged.close();

    const chat = state.createChat(target);
    chat.active.set(true);
    await chat.draftReady;
    await flush();

    expect(await chat.recoverPendingSend()).toBe(false);
    expect(chat.error()).toBe('');
  });

  it('wires requireLifecycleActive: false and createDesktopFirstSendController in desktop-chat.tsx', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const chatSrc = readFileSync(path.join(dir, 'desktop-chat.tsx'), 'utf8');
    expect(chatSrc).toContain('createScopeLane({ active: mounted, remote: props.target.remote, requireLifecycleActive: false })');
    expect(chatSrc).toContain('createDesktopFirstSendController({');
  });
});
