import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inboxRequeueBody, planInboxReorder } from './inbox';
import type { Row } from './model';
import { captureIssuedStream, issuedStream, resetIssuedStreams } from './tests/session-stream-fixture';

const directory = path.dirname(fileURLToPath(import.meta.url));
const harness = vi.hoisted(() => ({
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
  cleanups: [] as Array<() => void>,
  effects: [] as Array<() => void | (() => void)>,
  disposers: [] as Array<() => void>,
  lifecycle: 'active',
  locale: 'en-US',
  call: vi.fn(),
  storage: new Map<string, string>(),
  getItem: vi.fn(),
  setItem: vi.fn(),
}));

vi.mock('nsh', () => ({
  batch: <T,>(work: () => T) => work(),
  Storage: { getItem: harness.getItem, setItem: harness.setItem },
  signal: <T,>(initial: T) => {
    let value = initial;
    return Object.assign(() => value, { set: (next: T) => { value = next; } });
  },
  lifecycle: () => harness.lifecycle,
  locale: () => harness.locale,
  untracked: <T,>(work: () => T) => work(),
  effect: (work: () => void | (() => void)) => {
    harness.effects.push(work);
    const stop = work();
    if (stop) harness.disposers.push(stop);
  },
  cleanup: (work: () => void) => harness.cleanups.push(work),
  host: {
    available: () => true,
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
  for (const listener of harness.listeners.get('runtime.event') ?? []) {
    listener({ ...issuedStream(harness.call, key), data: JSON.stringify({ type, data: body }) });
  }
};
const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};
const target = { kind: 'session' as const, id: 's', title: 'Session', directory: '/repo' };
const fixtureScope = { hostID: 'one', lease: 'one-lease' };

let handle: (path: string, method: string, body: unknown) => unknown;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  harness.lifecycle = 'active';
  harness.locale = 'en-US';
  resetIssuedStreams(harness.call);
  harness.listeners.clear();
  harness.cleanups = [];
  harness.effects = [];
  harness.disposers = [];
  harness.storage.clear();
  harness.getItem.mockReset().mockImplementation(async (key: string) => harness.storage.get(key) ?? null);
  harness.setItem.mockReset().mockImplementation(async (key: string, value: string) => { harness.storage.set(key, value); });
  handle = (reqPath) => {
    if (reqPath === '/api/debug/location') return [];
    if (reqPath.includes('/message?')) return { data: [] };
    if (reqPath === '/api/session/active') return { s: { type: 'running' } };
    if (/^\/api\/session\/[^/?]+\?/.test(reqPath)) return { id: 's' };
    if (reqPath.includes('/inbox?') || reqPath.includes('/form?') || reqPath.includes('/permission/request?')) return [];
    return null;
  };
  harness.call.mockReset().mockImplementation(async (name: string, input?: Record<string, unknown>) => {
    if (name === 'runtime.stream') captureIssuedStream(harness.call, input ?? {});
    if (name === 'connection.list') return { connections: [{ id: 'one', url: 'https://host.example', label: 'Host', lastUsedAt: 0 }], selected: 'one', runtimeScope: fixtureScope };
    if (name === 'runtime.request') {
      const value = await handle(String(input?.path ?? ''), String(input?.method ?? 'GET'), input?.body);
      return { status: 200, body: value };
    }
    return true;
  });
});

afterEach(() => {
  for (const stop of harness.disposers) stop();
  for (const stop of harness.cleanups) stop();
  vi.clearAllTimers();
  vi.useRealTimers();
});

const queueRow = (id: string, text: string, extra?: Record<string, unknown>): Row => ({
  id,
  sessionID: 's',
  type: 'user',
  delivery: 'queue',
  payload: { text, ...extra },
});

describe('planInboxReorder & inboxRequeueBody', () => {
  it('computes the minimal suffix to move for swaps, downward moves, upward moves, and mixed steer rows', () => {
    const a = queueRow('a', 'A');
    const b = queueRow('b', 'B');
    const c = queueRow('c', 'C');
    const d = queueRow('d', 'D');
    const steer: Row = { id: 'st', sessionID: 's', type: 'user', delivery: 'steer', payload: { text: 'Steer' } };

    // 2-item swap only moves the first item
    const swap = planInboxReorder([a, b], 'a', 'b');
    expect(swap?.targetQueue.map(i => i.id)).toEqual(['b', 'a']);
    expect(swap?.toMove.map(i => i.id)).toEqual(['a']);

    // Dragging top to bottom only moves the dragged item
    const down = planInboxReorder([a, b, c], 'a', 'c');
    expect(down?.targetQueue.map(i => i.id)).toEqual(['b', 'c', 'a']);
    expect(down?.toMove.map(i => i.id)).toEqual(['a']);

    // Dragging bottom to top keeps bottom untouched and re-enqueues the prefix
    const up = planInboxReorder([a, b, c], 'c', 'a');
    expect(up?.targetQueue.map(i => i.id)).toEqual(['c', 'a', 'b']);
    expect(up?.toMove.map(i => i.id)).toEqual(['a', 'b']);

    // Swapping middle pair keeps A and C untouched, moves B and D
    const mid = planInboxReorder([a, b, c, d], 'c', 'b');
    expect(mid?.targetQueue.map(i => i.id)).toEqual(['a', 'c', 'b', 'd']);
    expect(mid?.toMove.map(i => i.id)).toEqual(['b', 'd']);

    // Steering item remains anchored in place while queued items reorder around it
    const mixed = planInboxReorder([steer, a, b], 'a', 'b');
    expect(mixed?.reorderedAll.map(i => i.id)).toEqual(['st', 'b', 'a']);
    expect(mixed?.toMove.map(i => i.id)).toEqual(['a']);

    // Invalid / no-op cases
    expect(planInboxReorder([a, b], 'a', 'a')).toBeNull();
    expect(planInboxReorder([a], 'a', 'b')).toBeNull();
    expect(planInboxReorder([steer, a], 'st', 'a')).toBeNull();
  });

  it('losslessly converts files (uri, source.uri, inline base64), agents, skills, and metadata', () => {
    const body = inboxRequeueBody(queueRow('a', 'Check @explore [skill:review]', {
      files: [
        { uri: 'media:abc123', name: 'shot.png', mime: 'image/png', mention: { start: 0, end: 5, text: 'shot' } },
        { source: { type: 'uri', uri: 'file:///repo/a.ts' }, name: 'a.ts', description: 'source file' },
        { data: 'aGVsbG8=', mime: 'text/plain', source: { type: 'inline' }, name: 'note.txt' },
      ],
      agents: [{ name: 'explore', mention: { start: 6, end: 14, text: '@explore' } }],
      skills: [{ id: 'review', name: 'Review', text: 'Full body', mention: { start: 15, end: 29, text: '[skill:review]' } }],
      metadata: { agent: 'build', customFlag: true },
    }));
    expect(body).toEqual({
      text: 'Check @explore [skill:review]',
      delivery: 'queue',
      files: [
        { uri: 'media:abc123', name: 'shot.png', mention: { start: 0, end: 5, text: 'shot' } },
        { uri: 'file:///repo/a.ts', name: 'a.ts', description: 'source file' },
        { uri: 'data:text/plain;base64,aGVsbG8=', name: 'note.txt' },
      ],
      agents: [{ name: 'explore', mention: { start: 6, end: 14, text: '@explore' } }],
      skills: [{ id: 'review', mention: { start: 15, end: 29, text: '[skill:review]' } }],
      metadata: { agent: 'build', customFlag: true },
    });

    expect(() => inboxRequeueBody(queueRow('bad', 'x', { files: [{ source: { type: 'inline' } }] }))).toThrow();
  });
});

describe('createChat().reorderInbox', () => {
  async function openSession(onQueueError = vi.fn()) {
    const state = await import('./state');
    await state.loadConnections();
    const chat = state.createChat(target, { onQueueError });
    await chat.draftReady;
    await flush();
    return { chat, onQueueError };
  }

  it('keeps the drop order through delayed reads, cancellation and a transient empty refresh', async () => {
    let rows = [queueRow('a', 'A'), queueRow('b', 'B')];
    const original = handle;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    handle = async (path, method, body) => {
      if (path.includes('/inbox?')) {
        reads++;
        if (reads === 2) await gate;
        if (reads === 3) return [];
        return rows;
      }
      if (method === 'POST') {
        const added = queueRow(String((body as Row).id), 'A');
        rows = [...rows, added];
        return added;
      }
      if (method === 'DELETE') {
        rows = rows.slice(1);
        emit('session.inbox.cancelled', { sessionID: 's', inboxID: 'a' });
        return null;
      }
      return original(path, method, body);
    };
    const { chat } = await openSession();
    const writes = vi.spyOn(chat.inbox, 'set');
    const result = chat.reorderInbox('a', 'b');
    expect(chat.inbox().map(row => row.id)).toEqual(['b', 'a']);
    await flush();
    release();
    expect(await result).toBe(true);
    expect(chat.inbox().map(row => row.id)).toEqual(rows.map(row => row.id));
    for (const [snapshot] of writes.mock.calls) {
      expect(snapshot.map(row => (row.payload as Row).text)).toEqual(['B', 'A']);
    }
  });

  it('honors confirmed consumption before writing and never recreates the drained queue', async () => {
    const original = handle;
    let reads = 0;
    const writes: string[] = [];
    handle = (path, method, body) => {
      if (path.includes('/inbox?')) return ++reads === 1 ? [queueRow('a', 'A'), queueRow('b', 'B')] : [];
      if (method !== 'GET') writes.push(method);
      return original(path, method, body);
    };
    const { chat } = await openSession();
    expect(await chat.reorderInbox('a', 'b')).toBe(false);
    expect(chat.inbox()).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('keeps confirmed replacements after a partial write and failed reconciliation', async () => {
    const original = handle;
    const rows = [queueRow('a', 'A'), queueRow('b', 'B'), queueRow('c', 'C')];
    let replacement = '';
    handle = (path, method, body) => {
      if (path.includes('/inbox?')) {
        if (replacement) throw new Error('Offline');
        return rows;
      }
      if (method === 'POST') {
        if (replacement) throw new Error('Offline');
        replacement = String((body as Row).id);
        return queueRow(replacement, 'A');
      }
      if (method === 'DELETE') return null;
      return original(path, method, body);
    };
    const { chat } = await openSession();
    expect(await chat.reorderInbox('c', 'a')).toBe(false);
    expect(replacement).toBeTruthy();
    expect(chat.inbox().map(row => row.id)).toEqual(['b', 'c', replacement]);
  });

  it('reorders queued messages using minimal POST-then-DELETE and preserves attachments/metadata', async () => {
    let serverInbox: Row[] = [
      queueRow('q1', '提交推送', { files: [{ source: { type: 'uri', uri: 'file:///repo/patch.diff' }, name: 'patch.diff' }], metadata: { custom: 1 } }),
      queueRow('q2', '把耗时的都砍掉哦'),
      queueRow('q3', '最后发版'),
    ];
    const ops: Array<{ method: string; path: string; body?: unknown }> = [];
    handle = (reqPath, method, body) => {
      if (reqPath.includes('/inbox?') && method === 'GET') return [...serverInbox];
      if (reqPath.includes('/prompt?') && method === 'POST') {
        ops.push({ method, path: reqPath, body });
        const b = body as Record<string, unknown>;
        const added: Row = {
          id: String(b.id),
          sessionID: 's',
          type: 'user',
          delivery: 'queue',
          payload: { text: String(b.text), ...(b.files ? { files: b.files } : {}), ...(b.metadata ? { metadata: b.metadata } : {}) },
        };
        serverInbox = [...serverInbox, added];
        return added;
      }
      if (reqPath.includes('/inbox/') && method === 'DELETE') {
        ops.push({ method, path: reqPath });
        const delId = decodeURIComponent(reqPath.split('/inbox/')[1]!.split('?')[0]!);
        serverInbox = serverInbox.filter(i => i.id !== delId);
        return null;
      }
      if (reqPath === '/api/session/active') return { s: { type: 'running' } };
      if (/^\/api\/session\/s\?/.test(reqPath)) return { id: 's' };
      return [];
    };

    const { chat, onQueueError } = await openSession();
    expect(chat.inbox().map(i => (i.payload as { text: string }).text)).toEqual(['提交推送', '把耗时的都砍掉哦', '最后发版']);

    expect(await chat.reorderInbox('q1', 'q3')).toBe(true);
    expect(onQueueError).not.toHaveBeenCalled();
    // Moving q1 to end only requires 1 POST + 1 DELETE
    expect(ops).toHaveLength(2);
    expect(ops[0]!.method).toBe('POST');
    expect(ops[0]!.body).toMatchObject({
      text: '提交推送',
      delivery: 'queue',
      files: [{ uri: 'file:///repo/patch.diff', name: 'patch.diff' }],
      metadata: { custom: 1 },
    });
    expect(ops[1]!.method).toBe('DELETE');
    expect(ops[1]!.path).toContain('/inbox/q1?');
    expect(chat.inbox().map(i => (i.payload as { text: string }).text)).toEqual(['把耗时的都砍掉哦', '最后发版', '提交推送']);
    expect(serverInbox.map(i => (i.payload as { text: string }).text)).toEqual(['把耗时的都砍掉哦', '最后发版', '提交推送']);
  });

  it('never deletes original items if POST fails and restores authoritative order', async () => {
    const serverInbox: Row[] = [queueRow('q1', 'First'), queueRow('q2', 'Second')];
    const deletes: string[] = [];
    handle = (reqPath, method) => {
      if (reqPath.includes('/inbox?') && method === 'GET') return [...serverInbox];
      if (reqPath.includes('/prompt?') && method === 'POST') throw new Error('HTTP 503: upstream busy');
      if (reqPath.includes('/inbox/') && method === 'DELETE') {
        deletes.push(reqPath);
        return null;
      }
      if (reqPath === '/api/session/active') return { s: { type: 'running' } };
      if (/^\/api\/session\/s\?/.test(reqPath)) return { id: 's' };
      return [];
    };

    const { chat, onQueueError } = await openSession();
    expect(await chat.reorderInbox('q1', 'q2')).toBe(false);
    expect(deletes).toEqual([]);
    expect(onQueueError).toHaveBeenCalledWith('failed');
    expect(chat.inbox().map(i => i.id)).toEqual(['q1', 'q2']);
  });

  it('rolls back the replacement item if DELETE fails or the original item is delivered mid-flight', async () => {
    let serverInbox: Row[] = [queueRow('q1', 'First'), queueRow('q2', 'Second')];
    const deletedIDs: string[] = [];
    handle = (reqPath, method, body) => {
      if (reqPath.includes('/inbox?') && method === 'GET') return [...serverInbox];
      if (reqPath.includes('/prompt?') && method === 'POST') {
        const b = body as Record<string, unknown>;
        const added = queueRow(String(b.id), String(b.text));
        serverInbox = [...serverInbox, added];
        // Simulate runner delivering q1 right while POST was in flight
        serverInbox = serverInbox.filter(i => i.id !== 'q1');
        emit('session.inbox.delivered', { sessionID: 's', inboxID: 'q1' });
        return added;
      }
      if (reqPath.includes('/inbox/') && method === 'DELETE') {
        const delId = decodeURIComponent(reqPath.split('/inbox/')[1]!.split('?')[0]!);
        deletedIDs.push(delId);
        serverInbox = serverInbox.filter(i => i.id !== delId);
        return null;
      }
      if (reqPath === '/api/session/active') return { s: { type: 'running' } };
      if (/^\/api\/session\/s\?/.test(reqPath)) return { id: 's' };
      return [];
    };

    const { chat } = await openSession();
    expect(await chat.reorderInbox('q1', 'q2')).toBe(false);
    // Replacement item was immediately rolled back; only q2 remains, zero duplicates!
    expect(deletedIDs).toHaveLength(1);
    expect(deletedIDs[0]).not.toBe('q1');
    expect(serverInbox.map(i => i.id)).toEqual(['q2']);
    expect(chat.inbox().map(i => i.id)).toEqual(['q2']);
  });

  it('rolls back replacement on HTTP DELETE error and reports failure without duplicating', async () => {
    let serverInbox: Row[] = [queueRow('q1', 'First'), queueRow('q2', 'Second')];
    const deletedIDs: string[] = [];
    handle = (reqPath, method, body) => {
      if (reqPath.includes('/inbox?') && method === 'GET') return [...serverInbox];
      if (reqPath.includes('/prompt?') && method === 'POST') {
        const b = body as Record<string, unknown>;
        const added = queueRow(String(b.id), String(b.text));
        serverInbox = [...serverInbox, added];
        return added;
      }
      if (reqPath.includes('/inbox/') && method === 'DELETE') {
        const delId = decodeURIComponent(reqPath.split('/inbox/')[1]!.split('?')[0]!);
        deletedIDs.push(delId);
        if (delId === 'q1') throw Object.assign(new Error('Conflict'), { status: 409 });
        serverInbox = serverInbox.filter(i => i.id !== delId);
        return null;
      }
      if (reqPath === '/api/session/active') return { s: { type: 'running' } };
      if (/^\/api\/session\/s\?/.test(reqPath)) return { id: 's' };
      return [];
    };

    const { chat, onQueueError } = await openSession();
    expect(await chat.reorderInbox('q1', 'q2')).toBe(false);
    expect(deletedIDs).toHaveLength(2);
    expect(deletedIDs[0]).toBe('q1');
    expect(onQueueError).toHaveBeenCalledWith('failed');
    expect(serverInbox.map(i => i.id)).toEqual(['q1', 'q2']);
    expect(chat.inbox().map(i => i.id)).toEqual(['q1', 'q2']);
  });

  it('reorders bottom-to-top by keeping the target front item untouched and re-enqueuing only the displaced prefix', async () => {
    let serverInbox: Row[] = [queueRow('q1', 'First'), queueRow('q2', 'Second'), queueRow('q3', 'Third')];
    const ops: Array<{ method: string; text?: string; delId?: string }> = [];
    handle = (reqPath, method, body) => {
      if (reqPath.includes('/inbox?') && method === 'GET') return [...serverInbox];
      if (reqPath.includes('/prompt?') && method === 'POST') {
        const b = body as Record<string, unknown>;
        ops.push({ method, text: String(b.text) });
        const added = queueRow(String(b.id), String(b.text));
        serverInbox = [...serverInbox, added];
        return added;
      }
      if (reqPath.includes('/inbox/') && method === 'DELETE') {
        const delId = decodeURIComponent(reqPath.split('/inbox/')[1]!.split('?')[0]!);
        ops.push({ method, delId });
        serverInbox = serverInbox.filter(i => i.id !== delId);
        return null;
      }
      if (reqPath === '/api/session/active') return { s: { type: 'running' } };
      if (/^\/api\/session\/s\?/.test(reqPath)) return { id: 's' };
      return [];
    };

    const { chat } = await openSession();
    expect(await chat.reorderInbox('q3', 'q1')).toBe(true);
    expect(ops).toEqual([
      { method: 'POST', text: 'First' },
      { method: 'DELETE', delId: 'q1' },
      { method: 'POST', text: 'Second' },
      { method: 'DELETE', delId: 'q2' },
    ]);
    expect(serverInbox[0]!.id).toBe('q3');
    expect(chat.inbox().map(i => (i.payload as { text: string }).text)).toEqual(['Third', 'First', 'Second']);
  });

  it('blocks reorderInbox when compaction barrier or read-only subagent is active', async () => {
    const serverInbox: Row[] = [queueRow('q1', 'First'), queueRow('q2', 'Second')];
    const mutations: string[] = [];
    handle = (reqPath, method) => {
      if (method !== 'GET') mutations.push(`${method} ${reqPath}`);
      if (reqPath.includes('/inbox?') && method === 'GET') return [...serverInbox];
      if (reqPath === '/api/session/active') return { s: { type: 'running' } };
      if (/^\/api\/session\/s\?/.test(reqPath)) return { id: 's', parentID: 'parent_1' };
      return [];
    };

    const { chat } = await openSession();
    expect(await chat.reorderInbox('q1', 'q2')).toBe(false);
    expect(mutations).toEqual([]);
  });
});

describe('NativeChatQueue PC & Mobile drag-to-reorder UI', () => {
  type Node = { type: unknown; props: Record<string, any>; children: unknown[] };
  const jsx = (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({ type, props: props ?? {}, children });
  const transpile = (file: string) => ts.transpileModule(readFileSync(path.join(directory, file), 'utf8'), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx', jsxFragmentFactory: 'Fragment' },
  }).outputText;

  function mountQueue(options: { os: 'macos' | 'windows' | 'ios' | 'android'; desktop: boolean; items?: Row[]; pending?: Row; reorderInbox?: ReturnType<typeof vi.fn>; zoom?: () => number }) {
    const cleanups: Array<() => void> = [];
    const effects: Array<() => void> = [];
    const hapticsImpact = vi.fn();
    const makeSignal = <T,>(initial: T) => {
      let value = initial;
      return Object.assign(() => value, { set(next: T) { value = next; } });
    };
    const nshStub = {
      batch: (fn: () => void) => fn(),
      cleanup: (fn: () => void) => { cleanups.push(fn); },
      colorScheme: () => 'dark',
      computed: <T,>(fn: () => T) => fn,
      effect: (fn: () => void) => effects.push(fn),
      lifecycle: () => 'active',
      Overlay: 'Overlay',
      platform: { os: options.os, desktop: options.desktop },
      reduceMotion: () => false,
      Scroll: 'Scroll',
      setColorScheme: () => {},
      signal: makeSignal,
      Text: 'Text',
      token: (name: string) => `token:${name}`,
      untracked: <T,>(fn: () => T) => fn(),
      View: 'View',
    };
    const themeExports = {} as Record<string, unknown>;
    vm.runInNewContext(transpile('desktop-theme.ts'), {
      exports: themeExports,
      module: { exports: themeExports },
      require(id: string) {
        if (id === 'nsh') return nshStub;
        if (id === './glass-surface') return { hasMacGlass: () => options.os === 'macos' };
        if (id === './chrome-decorations-catalog') return { activeChromeRim: () => undefined };
        if (id === '../ui/src/lib/theme/baseTextColors') return { withBaseTextFloor: (c: string) => c };
        if (id === './appearance') return { nativeAgentPaletteTokens: () => ({}), nativeAppearance: { current: () => null } };
        throw new Error(`Unexpected desktop-theme import: ${id}`);
      },
    });
    const dragExports = {} as Record<string, unknown>;
    vm.runInNewContext(transpile('projects-order-touch.ts'), {
      exports: dragExports,
      module: { exports: dragExports },
      setTimeout,
      clearTimeout,
      require(id: string) { throw new Error(`Unexpected import: ${id}`); },
    });
    const queueExports = {} as typeof import('./chat-queue');
    vm.runInNewContext(transpile('chat-queue.tsx'), {
      exports: queueExports,
      module: { exports: queueExports },
      jsx,
      Fragment: 'Fragment',
      If: 'If',
      Each: 'Each',
      require(id: string) {
        if (id === './glass-surface') return { hasMacGlass: () => options.os === 'macos' };
        if (id === 'nsh' || id === './appearance-colors') return nshStub;
        if (id === 'nsh/base') return { Button: 'Button' };
        if (id === 'nsh/mobile') return { Haptics: { impact: hapticsImpact } };
        if (id === '../ui/src/lib/messages/references/detect') return { buildMessageReferenceParts: () => null };
        if (id === '../ui/src/stores/composerQuotes') return { splitQuotedConversationMessage: () => null };
        if (id === './appearance') return { nativeAppearance: { current: () => null } };
        if (id === './attachment-presentation') return { nativeAttachmentImage: () => false, nativeAttachmentName: () => '' };
        if (id === './composer-attachments') return { restoreAttachmentCitations: (s: string) => s };
        if (id === './composer-inline-chips') return { referenceChipColors: () => ({ primary: '#4C9DF3', skill: '#A3BE8C' }) };
        if (id === './desktop-theme') return themeExports;
        if (id === './i18n') return { t: (key: string) => key };
        if (id === './model') return {
          list: (v: unknown) => (Array.isArray(v) ? v : []),
          record: (v: unknown) => (v && typeof v === 'object' ? v : {}),
          text: (v: unknown) => (typeof v === 'string' ? v : ''),
        };
        if (id === './message-references') return {
          nativeReferenceLabel: () => '',
          stripNativeSessionMentionInstruction: (s: string) => s,
          nativeSessionMentionsFromText: () => ({}),
          nativeMessageReferenceContext: () => ({}),
        };
        if (id === './projects-order-touch') return dragExports;
        if (id === './Icon') return { Icon: 'Icon' };
        if (id === './agent-avatar') return { NativeAgentAvatar: 'NativeAgentAvatar' };
        throw new Error(`Unexpected chat-queue import: ${id}`);
      },
    });
    const reorderInbox = options.reorderInbox ?? vi.fn(async () => true);
    const items = options.items ?? [queueRow('q1', '提交推送'), queueRow('q2', '把耗时的都砍掉哦')];
    let pending = options.pending ?? null;
    const chat = {
      inbox: () => items,
      pendingInboxAdmission: () => pending,
      active: () => true,
      queueBusy: () => '',
      sending: () => false,
      compactionBarrier: () => false,
      editInbox: async () => true,
      steerInbox: async () => true,
      cancelInbox: async () => true,
      reorderInbox,
    };
    const tree = queueExports.NativeChatQueue({ chat, zoom: options.zoom });
    const collect = (value: unknown): Node[] => {
      if (Array.isArray(value)) return value.flatMap(collect);
      if (!value || typeof value !== 'object' || !('props' in value)) return [];
      const node = value as Node;
      if (node.type === 'If') return node.props.when ? collect(node.children) : collect(node.props.else);
      if (node.type === 'Each') {
        const ofList = Array.isArray(node.props.of) ? node.props.of : [];
        const render = node.children[0];
        return typeof render === 'function' ? ofList.flatMap((item, i) => collect((render as (v: () => unknown, idx: () => number) => unknown)(() => item, () => i))) : [];
      }
      if (typeof node.type === 'function') return collect((node.type as (p: Record<string, unknown>) => unknown)(node.props));
      return [node, ...collect(node.children)];
    };
    const nodes = collect(tree);
    const scroll = nodes.find(n => n.props.testID === 'chat-queue-list')!;
    scroll.props.ref({
      measure: vi.fn(async () => ({ pagePosition: { x: 10, y: 100 }, bounds: { size: { width: 340, height: 120 } } })),
      scrollTo: vi.fn(),
    });
    (pending ? [...items, pending] : items).forEach((item, index) => {
      const row = nodes.find(n => n.props.testID === `queue-row-${item.id}`)!;
      row.props.ref({
        measure: vi.fn(async () => ({ pagePosition: { x: 16, y: 104 + index * 36 * (options.zoom?.() ?? 1) }, bounds: { size: { width: 328, height: 32 } } })),
      });
    });
    effects.forEach(run => run());
    return {
      nodes,
      admitPending() {
        if (!pending) throw new Error('No pending row');
        // The keyed row stays mounted when the server confirms the same ID.
        items.push({ ...pending });
        pending = null;
        effects.forEach(run => run());
      },
      reorderInbox,
      hapticsImpact,
      find: (id: string) => nodes.find(n => n.props.testID === id)!,
      dispose: () => { for (const fn of cleanups) fn(); },
    };
  }

  const pointer = (y: number, pointerType: 'mouse' | 'touch', count = 1) => ({
    identifier: 1,
    pageX: 24,
    pageY: y,
    pointerType,
    touches: Array.from({ length: count }, (_, i) => ({ identifier: i + 1 })),
  });

  it.each([1, 0.8])('Windows at zoom %s: quick upward drag commits once after measurement', async zoom => {
    const f = mountQueue({ os: 'windows', desktop: true, zoom: () => zoom });
    const handle = f.find('queue-reorder-q2').props;
    handle.onTouchStartCapture(pointer(104 + 52 * zoom, 'mouse'));
    handle.onTouchMoveCapture(pointer(104 + 16 * zoom, 'mouse'));
    handle.onTouchEndCapture(pointer(104 + 16 * zoom, 'mouse', 0));
    handle.onResponderRelease(pointer(104 + 16 * zoom, 'mouse', 0));
    await flush();
    expect(f.reorderInbox).toHaveBeenCalledExactlyOnceWith('q2', 'q1');
    f.dispose();
  });

  it.each(['macos', 'windows'] as const)('PC desktop (%s): dragging handle or preview text reorders immediately with mouse', async os => {
    const f = mountQueue({ os, desktop: true });
    const handleNode = f.find('queue-reorder-q1');
    expect(handleNode.props.style.cursor).toBe('grab');
    expect(handleNode.props.onStartShouldSetResponder()).toBe(true);

    // Drag via handle
    handleNode.props.onTouchStartCapture(pointer(120, 'mouse'));
    handleNode.props.onResponderMove(pointer(126, 'mouse')); // 6px >= 5px activates
    await flush();
    handleNode.props.onResponderMove(pointer(158, 'mouse')); // over q2
    handleNode.props.onResponderRelease(pointer(158, 'mouse', 0));
    expect(f.reorderInbox).toHaveBeenCalledExactlyOnceWith('q1', 'q2');
    expect(f.hapticsImpact).not.toHaveBeenCalled();

    // Drag via preview wrapper
    const row1 = f.find('queue-row-q1');
    const previewWrapper = row1.children[1] as Node;
    previewWrapper.props.onTouchStartCapture(pointer(120, 'mouse'));
    previewWrapper.props.onTouchMoveCapture(pointer(126, 'mouse'));
    expect(previewWrapper.props.onMoveShouldSetResponderCapture()).toBe(true);
    await flush();
    previewWrapper.props.onResponderMove(pointer(158, 'mouse'));
    previewWrapper.props.onResponderRelease(pointer(158, 'mouse', 0));
    expect(f.reorderInbox).toHaveBeenCalledTimes(2);
    expect(f.reorderInbox).toHaveBeenLastCalledWith('q1', 'q2');
    f.dispose();
  });

  it.each(['ios', 'android'] as const)('Mobile (%s): dragging handle activates immediately without scroll theft, while preview requires 200ms hold', async os => {
    const f = mountQueue({ os, desktop: false });
    const handleNode = f.find('queue-reorder-q1');
    expect(handleNode.props.onStartShouldSetResponder()).toBe(true);
    expect(handleNode.props.onResponderTerminationRequest()).toBe(false);

    // Immediate touch drag on the handle (no 200ms wait required)
    handleNode.props.onTouchStartCapture(pointer(120, 'touch'));
    handleNode.props.onResponderMove(pointer(126, 'touch'));
    await flush();
    expect(f.hapticsImpact).toHaveBeenCalledTimes(1);
    handleNode.props.onResponderMove(pointer(158, 'touch'));
    handleNode.props.onResponderRelease(pointer(158, 'touch', 0));
    expect(f.hapticsImpact).toHaveBeenCalledTimes(2);
    expect(f.reorderInbox).toHaveBeenCalledExactlyOnceWith('q1', 'q2');

    // Quick vertical swipe on preview cancels drag candidate so ScrollView keeps scrolling
    const row1 = f.find('queue-row-q1');
    const previewWrapper = row1.children[2] as Node;
    expect(previewWrapper.props.onStartShouldSetResponder).toBeUndefined();
    previewWrapper.props.onTouchStartCapture(pointer(120, 'touch'));
    previewWrapper.props.onTouchMoveCapture(pointer(132, 'touch')); // > 6pt before 200ms cancels
    await vi.advanceTimersByTimeAsync(250);
    await flush();
    expect(previewWrapper.props.onMoveShouldSetResponderCapture()).toBe(false);
    previewWrapper.props.onTouchEndCapture(pointer(132, 'touch', 0));
    expect(f.reorderInbox).toHaveBeenCalledTimes(1);

    // 200ms long-press on preview activates drag and commits reorder on release
    previewWrapper.props.onTouchStartCapture(pointer(120, 'touch'));
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(previewWrapper.props.onMoveShouldSetResponderCapture()).toBe(true);
    previewWrapper.props.onResponderMove(pointer(158, 'touch'));
    previewWrapper.props.onResponderRelease(pointer(158, 'touch', 0));
    expect(f.reorderInbox).toHaveBeenCalledTimes(2);
    expect(f.reorderInbox).toHaveBeenLastCalledWith('q1', 'q2');
    f.dispose();
  });

  it('Android: reorders immediately after admission without remounting the pending row', async () => {
    const f = mountQueue({ os: 'android', desktop: false, items: [queueRow('q1', 'A')], pending: queueRow('q2', 'B') });
    const handle = f.find('queue-reorder-q2').props;
    expect(handle.onStartShouldSetResponder()).toBe(false);
    f.admitPending();
    expect(handle.onStartShouldSetResponder()).toBe(true);
    handle.onTouchStartCapture(pointer(156, 'touch'));
    handle.onResponderMove(pointer(120, 'touch'));
    handle.onResponderRelease(pointer(120, 'touch', 0));
    await flush();
    expect(f.reorderInbox).toHaveBeenCalledExactlyOnceWith('q2', 'q1');
    f.dispose();
  });

  it('disables drag when fewer than two queued rows exist or on steering rows', () => {
    const single = mountQueue({ os: 'macos', desktop: true, items: [queueRow('q1', 'Only one')] });
    const handle = single.find('queue-reorder-q1');
    expect(handle.props.onStartShouldSetResponder()).toBe(false);
    expect(handle.props.style.cursor).toBe('default');
    single.dispose();

    const steerRow: Row = { id: 'st', sessionID: 's', type: 'user', delivery: 'steer', payload: { text: 'Steering' } };
    const mixed = mountQueue({ os: 'ios', desktop: false, items: [steerRow, queueRow('q1', 'One'), queueRow('q2', 'Two')] });
    expect(mixed.find('queue-reorder-st').props.onStartShouldSetResponder()).toBe(false);
    expect(mixed.find('queue-reorder-q1').props.onStartShouldSetResponder()).toBe(true);
    expect(mixed.find('queue-reorder-q2').props.onStartShouldSetResponder()).toBe(true);
    mixed.dispose();
  });
});
