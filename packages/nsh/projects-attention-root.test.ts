import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { createProjectsAttention, createProjectsAttentionSource, isProjectsAttentionEvent } from './projects-attention';
import { readProjectsBlocking } from './projects-attention-blocking';
import { record, runtimeEventFrom, sessionWorkLifecycleEvent, text, type RuntimeEvent } from './model';
import { createProjectsScopeVM } from './tests/projects-scope-vm';

const root = path.dirname(fileURLToPath(import.meta.url));
const file = ts.createSourceFile('state.ts', readFileSync(path.join(root, 'state.ts'), 'utf8'), ts.ScriptTarget.ES2023, true);
const declarations = ['acceptsRootStream', 'catalogDomains', 'sessionTipsAlreadyRead', 'observeRuntime'].map(name => {
  const declaration = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!declaration) throw new Error(`Missing production state declaration: ${name}`);
  return declaration.getText(file);
});
const compiled = ts.transpileModule(declarations.join('\n'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText;
function fixture(onEvent?: (event: RuntimeEvent, scope: { hostID: string; generation: number }) => void, unread?: (method: string, body: unknown) => unknown) {
  const attention = createProjectsAttention();
  let event!: (payload: unknown) => void, active = true;
  const effects: Array<() => void> = [], cleanup: Array<() => void> = [];
  const onChange = vi.fn(), invalidateCatalog = vi.fn();
  const send = vi.fn(async (path: string): Promise<unknown> => {
    expect(host.on).toHaveBeenCalledTimes(1);
    return path === '/api/debug/location' ? [{ directory: '/repo' }]
      : path.startsWith('/api/form?') ? { data: [{ id: 'pending', sessionID: 'root', metadata: { kind: 'question' } }] } : { data: [] };
  });
  const host = { on: vi.fn((_name: string, listener: typeof event) => { event = listener; return vi.fn(); }) };
  const wire = vi.fn(async (name: string, input: Record<string, unknown>) => {
    if (name !== 'runtime.request') throw new Error(name);
    if (String(input.path).startsWith('/api/yuri/session-unread')) return unread
      ? { status: 200, body: await unread(String(input.method), input.body) }
      : { status: 404, body: {} };
    return { status: 200, body: await send(input.path as string) };
  });
  const scope = createProjectsScopeVM(wire, 'host');
  const context = scope.context;
  const runtimeScope = scope.state.app.runtimeScope;
  Object.assign(context, {
    createProjectsAttentionSource, isProjectsAttentionEvent, projectsAttention: attention, sessionWork: () => ({ identities: new Map() }),
    effect: (work: () => void) => { effects.push(work); work(); }, untracked: (work: () => void) => work(), lifecycle: () => active ? 'active' : 'background',
    runtimeForeground: () => active,
    subscribeRuntimeEvents: (handler: (ev: RuntimeEvent, payload: Record<string, unknown>) => void) => host.on('runtime.event', payload => { const parsed = runtimeEventFrom(payload); if (parsed) handler(parsed, record(payload)); }),
    host, record, runtimeEventFrom, sessionWorkLifecycleEvent, text, invalidateCatalog, report: (failure: unknown) => { throw failure; }, cleanup: (work: () => void) => cleanup.push(work),
    setTimeout, clearTimeout, dirtyDomains: new Set(), onChange, onEvent,
    domains: ['sessions'], singletonNotificationCatalogState: () => ({ domains: {} }),
  });
  vm.runInContext(compiled + '\nexports.observeRuntime(onChange, onEvent);', context);
  return { attention, send, wire, host, context, effects, cleanup, runtimeScope, invalidateCatalog, onChange,
    hide: () => { active = false; effects.forEach(work => work()); }, show: () => { active = true; effects.forEach(work => work()); },
    emitEnvelope: (payload: unknown) => event(payload),
    emit: (type: string, data: Record<string, unknown> = {}, key = 'global', expectedHost: unknown = runtimeScope()) =>
      event({ key, expectedHost, data: JSON.stringify({ directory: '/repo', payload: { type, data } }) }) };
}
it('the sole production sink forwards current global and Chat events and ignores hidden, switching and retired scopes', async () => {
  const sink = vi.fn(), f = fixture(sink);
  f.emit('session.updated', { sessionID: 'root' });
  f.emit('message.updated', { sessionID: 'root' }, 'chat');
  f.emit('session.updated', { sessionID: 'root' }, 'unsupported');
  expect(sink.mock.calls.map(([event]) => event?.key)).toEqual(['global', 'chat']);
  expect(sink.mock.calls.map(([, scope]) => scope)).toEqual([{ hostID: 'host', generation: 1 }, { hostID: 'host', generation: 1 }]);
  expect(f.host.on).toHaveBeenCalledTimes(1);
  f.hide(); f.emit('message.updated', {}, 'chat'); f.emit('yuri:session-index-changed'); f.show();
  vm.runInContext('switching = true;', f.context); f.emit('message.updated', {}, 'chat');
  f.emit('yuri:session-index-changed');
  vm.runInContext('switching = false; runtimeReady.set(false);', f.context);
  f.emit('yuri:session-index-changed');
  vm.runInContext('runtimeReady.set(true); generation = 2;', f.context);

  const oldLease = f.runtimeScope()!;
  const currentLease = { hostID: oldLease.hostID, lease: 'renewed-projects-fixture-lease' };
  f.runtimeScope.set(currentLease);
  f.emit('yuri:session-index-changed', {}, 'global', oldLease);
  f.emit('message.updated', {}, 'chat', oldLease);
  f.emit('yuri:session-index-changed', {}, 'global', { ...currentLease, hostID: 'other-host' });
  f.emit('yuri:session-index-changed', {}, 'global', { hostID: currentLease.hostID });
  f.emitEnvelope({ key: 'global', data: JSON.stringify({ type: 'yuri:session-index-changed' }) });
  f.emitEnvelope({ key: 'global', expectedHost: currentLease, data: '{' });
  expect(sink).toHaveBeenCalledTimes(2);
  expect(f.invalidateCatalog).not.toHaveBeenCalled();

  f.emit('yuri:session-index-changed', {}, 'chat');
  expect(sink).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'chat' }), { hostID: 'host', generation: 2 });
  expect(f.invalidateCatalog).not.toHaveBeenCalled();
  f.emit('yuri:session-index-changed');
  expect(sink).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'global' }), { hostID: 'host', generation: 2 });
  expect(sink).toHaveBeenCalledTimes(4);
  expect(f.invalidateCatalog.mock.calls).toEqual([[['sessions']]]);
  await vi.waitFor(() => expect(f.onChange).toHaveBeenCalledTimes(1));
  f.cleanup.forEach(work => work());
});
it('production root seam bootstraps once, reuses its sole event listener and preserves a real block after viewing', async () => {
  const f = fixture(), key = JSON.stringify([1, 'host']);
  await vi.waitFor(() => expect(readProjectsBlocking(f.attention.snapshot(key).blockingByDirectory, '/repo', 'root').questionsKnown).toBe(true));
  expect(f.send).toHaveBeenCalledTimes(3); expect(f.host.on).toHaveBeenCalledTimes(1);
  expect(f.wire.mock.calls.every(([, input]) => JSON.stringify(input.expectedHost) === JSON.stringify({ hostID: 'host', lease: 'projects-fixture-lease' }))).toBe(true);
  for (let i = 0; i < 1000; i++) f.emit('session.text.delta', { sessionID: 'root', delta: 'x' });
  expect(f.send).toHaveBeenCalledTimes(3);
  f.attention.setViewedSession(key, 'root'); expect(readProjectsBlocking(f.attention.snapshot(key).blockingByDirectory, '/repo', 'root').hasPendingQuestion).toBe(true);
  f.emit('form.replied', { sessionID: 'root', id: 'wrong' });
  expect(readProjectsBlocking(f.attention.snapshot(key).blockingByDirectory, '/repo', 'root').hasPendingQuestion).toBe(true);
  f.emit('form.replied', { sessionID: 'root', id: 'pending' }, 'chat');
  expect(readProjectsBlocking(f.attention.snapshot(key).blockingByDirectory, '/repo', 'root').hasPendingQuestion).toBe(true);
  f.emit('form.replied', { sessionID: 'root', id: 'pending' });
  expect(readProjectsBlocking(f.attention.snapshot(key).blockingByDirectory, '/repo', 'root').hasPendingQuestion).toBe(false);
  f.emit('server.connected'); await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(6));
  f.hide(); f.emit('form.created', { id: 'hidden', sessionID: 'other', metadata: { kind: 'question' } });
  expect(readProjectsBlocking(f.attention.snapshot(key).blockingByDirectory, '/repo', 'other').hasPendingQuestion).toBe(false);
  f.show(); await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(9));
  f.cleanup.forEach(work => work()); expect(f.attention.retainedScopeCount()).toBe(0);
});
it('production root current callback rejects a generation change before a reactive scope effect has rerun', async () => {
  const f = fixture(), key = JSON.stringify([1, 'host']);
  // Inventory has been dispatched, but its continuation has not run.
  vm.runInContext('generation = 2;', f.context);
  await Promise.resolve(); await Promise.resolve();
  expect(f.send).toHaveBeenCalledTimes(1); expect(f.attention.snapshot(key).blockingByDirectory).toEqual({});
  f.effects.forEach(work => work());
  const next = JSON.stringify([2, 'host']);
  await vi.waitFor(() => expect(readProjectsBlocking(f.attention.snapshot(next).blockingByDirectory, '/repo', 'root').questionsKnown).toBe(true));
  expect(f.attention.snapshot(key).blockingByDirectory).toEqual({}); f.cleanup.forEach(work => work());
});

it('completion on the product stream marks an unseen session unread once per turn', () => {
  const f = fixture(), key = JSON.stringify([1, 'host']);
  vm.runInContext("app.sessions.set([{ id: 'root', directory: '/repo' }]);", f.context);
  const work = (type: string, properties: Record<string, unknown>) => f.emit('yuri:session-work', { type, directory: '/repo', properties: { sessionID: 'root', ...properties } });
  work('session.execution.succeeded', {});
  work('session.idle', {});
  expect(f.attention.snapshot(key).unseenBySession).toEqual({ root: 1 });
  work('session.status', { status: 'running' });
  work('session.execution.succeeded', {});
  expect(f.attention.snapshot(key).unseenBySession).toEqual({ root: 2 });
  f.cleanup.forEach(dispose => dispose());
});

it('does not let a reordered busy frame rearm unread for duplicate terminals', () => {
  const f = fixture(), key = JSON.stringify([1, 'host']);
  try {
    vm.runInContext("app.sessions.set([{ id: 'root', directory: '/repo' }]);", f.context);
    const work = (type: string, sequence: number, status?: string) => f.emit('yuri:session-work', { type, sequence, directory: '/repo', properties: { sessionID: 'root', status } });
    work('session.execution.succeeded', 4);
    work('session.status', 3, 'busy');
    work('session.idle', 5);
    expect(f.attention.snapshot(key).unseenBySession).toEqual({ root: 1 });
    work('session.retry.scheduled', 6);
    work('session.execution.succeeded', 7);
    expect(f.attention.snapshot(key).unseenBySession).toEqual({ root: 2 });
  } finally { f.cleanup.forEach(dispose => dispose()); }
});

it('recovers a missed unread tip when the upstream work stream reconnects', async () => {
  const unread = vi.fn().mockReturnValue({ revision: 0, sessions: {} });
  const f = fixture(undefined, unread), key = JSON.stringify([1, 'host']);
  try {
    await vi.waitFor(() => expect(unread).toHaveBeenCalledTimes(1));
    unread.mockReturnValue({ revision: 1, sessions: { root: { directory: '/repo', revision: 1, unreadCount: 1, manual: false, hasError: false } } });
    f.emit('yuri:session-work-ready');
    await vi.waitFor(() => expect(f.attention.snapshot(key).unseenBySession).toEqual({ root: 1 }));
  } finally { f.cleanup.forEach(dispose => dispose()); }
});

it('retries a failed unread snapshot without waiting for another tip', async () => {
  vi.useFakeTimers();
  const unread = vi.fn()
    .mockRejectedValueOnce(Object.assign(new Error('Host temporarily unavailable'), { status: 503 }))
    .mockResolvedValue({ revision: 1, sessions: { root: { directory: '/repo', revision: 1, unreadCount: 1, manual: false, hasError: false } } });
  const f = fixture(undefined, unread), key = JSON.stringify([1, 'host']);
  try {
    await vi.advanceTimersByTimeAsync(1100);
    expect(f.attention.snapshot(key).unseenBySession).toEqual({ root: 1 });
    expect(unread).toHaveBeenCalledTimes(2);
  } finally { f.cleanup.forEach(dispose => dispose()); vi.useRealTimers(); }
});

it('adopts persisted unread on entry, acknowledges its revision, and follows unread changes from WebView', async () => {
  const entry = (revision: number, unreadCount: number, manual = false) => ({ directory: '/repo', revision, unreadCount, hasError: false, manual });
  let snapshot = { revision: 4, sessions: { root: entry(4, 1) } };
  const unread = vi.fn((method: string, body: unknown) => {
    if (method === 'PUT') {
      expect(body).toEqual({ unread: false, expectedRevision: 4 });
      snapshot = { revision: 5, sessions: { root: entry(5, 0) } };
    }
    return snapshot;
  });
  const f = fixture(undefined, unread), key = JSON.stringify([1, 'host']);
  try {
    const counts = () => f.attention.snapshot(key).unseenBySession;
    await vi.waitFor(() => expect(counts()).toEqual({ root: 1 }));
    f.attention.setViewedSession(key, 'root');
    await vi.waitFor(() => expect(unread).toHaveBeenCalledWith('PUT', { unread: false, expectedRevision: 4 }));
    snapshot = { revision: 6, sessions: { root: entry(6, 1, true) } };
    f.emit('yuri:session-unread-changed', { revision: 6 });
    await vi.waitFor(() => expect(counts()).toEqual({ root: 1 }));
    f.attention.setViewedSession(key, 'root');
    expect(unread.mock.calls.filter(([method]) => method === 'PUT')).toHaveLength(1);
  } finally { f.cleanup.forEach(dispose => dispose()); }
});

it('acknowledges the first unread revision of a newly opened session missing from the previous snapshot', async () => {
  const entry = { directory: '/repo', revision: 2, unreadCount: 1, manual: true, hasError: false };
  let snapshot: { revision: number; sessions: Record<string, typeof entry> } = { revision: 1, sessions: {} };
  const unread = vi.fn((method: string) => method === 'PUT' ? { revision: 3, sessions: {} } : snapshot);
  const f = fixture(undefined, unread), key = JSON.stringify([1, 'host']);
  try {
    await vi.waitFor(() => expect(unread).toHaveBeenCalled());
    f.attention.setViewedSession(key, 'new');
    snapshot = { revision: 2, sessions: { new: entry } };
    f.emit('yuri:session-unread-changed', { revision: 2 });
    await vi.waitFor(() => expect(unread).toHaveBeenCalledWith('PUT', { unread: false, expectedRevision: 2 }));
    expect(f.attention.snapshot(key).unseenBySession).toEqual({});
  } finally { f.cleanup.forEach(dispose => dispose()); }
});

it('keeps live completion visible until the Host commits and a stale read cannot erase newer unread', async () => {
  const entry = (revision: number, unreadCount: number, manual = false) => ({ directory: '/repo', revision, unreadCount, hasError: false, manual });
  let snapshot = { revision: 0, sessions: {} as Record<string, ReturnType<typeof entry>> };
  let resolveRead!: (value: unknown) => void;
  const unread = vi.fn((method: string, body: unknown) => {
    if (method === 'PUT') {
      expect(body).toEqual({ unread: false, expectedRevision: 1 });
      return new Promise(resolve => { resolveRead = resolve; });
    }
    return snapshot;
  });
  const f = fixture(undefined, unread), key = JSON.stringify([1, 'host']);
  try {
    const counts = () => f.attention.snapshot(key).unseenBySession;
    vm.runInContext("app.sessions.set([{ id: 'root', directory: '/repo' }]);", f.context);
    await vi.waitFor(() => expect(unread).toHaveBeenCalledWith('GET', undefined));
    f.emit('session.execution.succeeded', { sessionID: 'root' });
    expect(counts()).toEqual({ root: 1 });
    snapshot = { revision: 1, sessions: { root: entry(1, 1) } };
    f.emit('yuri:session-unread-changed', { revision: 1 });
    await vi.waitFor(() => expect(unread.mock.calls.filter(([method]) => method === 'GET')).toHaveLength(2));
    await Promise.resolve();
    expect(counts()).toEqual({ root: 1 });
    f.attention.setViewedSession(key, 'root');
    await vi.waitFor(() => expect(resolveRead).toBeDefined());
    expect(counts()).toEqual({});
    snapshot = { revision: 3, sessions: { root: entry(3, 1, true) } };
    f.emit('yuri:session-unread-changed', { revision: 3 });
    await vi.waitFor(() => expect(counts()).toEqual({ root: 1 }));
    resolveRead({ revision: 2, sessions: { root: entry(2, 0) } });
    await Promise.resolve(); await Promise.resolve();
    expect(counts()).toEqual({ root: 1 });
    expect(unread.mock.calls.filter(([method]) => method === 'PUT')).toHaveLength(1);
  } finally { f.cleanup.forEach(dispose => dispose()); }
});

it('retains actual unread past the temporary marker when Relay loses only the unread revision', async () => {
  vi.useFakeTimers();
  const row = { directory: '/repo', revision: 1, unreadCount: 1, hasError: false, manual: false };
  const unread = vi.fn().mockReturnValueOnce({ revision: 0, sessions: {} }).mockReturnValue({ revision: 1, sessions: { root: row } });
  const f = fixture(undefined, unread), key = JSON.stringify([1, 'host']);
  try {
    vm.runInContext("app.sessions.set([{id:'root', directory:'/repo'}, {id:'other', directory:'/repo'}]);", f.context);
    await vi.advanceTimersByTimeAsync(1);
    for (const sessionID of ['root', 'other']) f.emit('session.execution.succeeded', { sessionID });
    const counts = () => f.attention.snapshot(key).unseenBySession;
    expect(counts()).toEqual({ root: 1, other: 1 });
    const history: number[] = [];
    const stop = f.attention.observe(key, () => history.push(counts().root ?? 0));
    await vi.advanceTimersByTimeAsync(60_000);
    stop();
    expect(counts()).toEqual({ root: 1 });
    expect(history).not.toContain(0);
    expect(unread).toHaveBeenCalledTimes(2);
  } finally { f.cleanup.forEach(dispose => dispose()); vi.useRealTimers(); }
});

it('stores manual unread on the Host and restores its marker when acknowledging fails', async () => {
  const entry = { directory: '/repo', revision: 1, unreadCount: 1, manual: true, hasError: false };
  const unread = vi.fn((method: string, body: unknown) => {
    if (method === 'GET') return { revision: 0, sessions: {} };
    if (JSON.stringify(body) === JSON.stringify({ unread: true })) return { revision: 1, sessions: { root: entry } };
    throw new Error('Host temporarily unavailable');
  });
  const f = fixture(undefined, unread), key = JSON.stringify([1, 'host']);
  try {
    const counts = () => f.attention.snapshot(key).unseenBySession;
    f.attention.markSessionUnread(key, 'root');
    await vi.waitFor(() => expect(counts()).toEqual({ root: 1 }));
    expect(unread).toHaveBeenCalledWith('PUT', { unread: true });
    f.attention.setViewedSession(key, 'root');
    expect(counts()).toEqual({});
    await vi.waitFor(() => expect(counts()).toEqual({ root: 1 }));
    expect(unread).toHaveBeenLastCalledWith('PUT', { unread: false, expectedRevision: 1 });
  } finally { f.cleanup.forEach(dispose => dispose()); }
});
