import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { createProjectsAttention, createProjectsAttentionSource, isProjectsAttentionEvent } from './projects-attention';
import { readProjectsBlocking } from './projects-attention-blocking';
import { record, runtimeEventFrom, text, type RuntimeEvent } from './model';
import { createProjectsScopeVM } from './tests/projects-scope-vm';

const root = path.dirname(fileURLToPath(import.meta.url));
const file = ts.createSourceFile('state.ts', readFileSync(path.join(root, 'state.ts'), 'utf8'), ts.ScriptTarget.ES2023, true);
const declarations = ['acceptsRootStream', 'catalogDomains', 'sessionWorkLifecycleEvent', 'observeRuntime'].map(name => {
  const declaration = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!declaration) throw new Error(`Missing production state declaration: ${name}`);
  return declaration.getText(file);
});
const compiled = ts.transpileModule(declarations.join('\n'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText;
function fixture(onEvent?: (event: RuntimeEvent, scope: { hostID: string; generation: number }) => void) {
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
  const wire = vi.fn(async (name: string, input: Record<string, unknown>) => { if (name !== 'runtime.request') throw new Error(name); return { status: 200, body: await send(input.path as string) }; });
  const scope = createProjectsScopeVM(wire, 'host');
  const context = scope.context;
  const runtimeScope = scope.state.app.runtimeScope;
  Object.assign(context, {
    createProjectsAttentionSource, isProjectsAttentionEvent, projectsAttention: attention,
    effect: (work: () => void) => { effects.push(work); work(); }, untracked: (work: () => void) => work(), lifecycle: () => active ? 'active' : 'background',
    host, record, runtimeEventFrom, text, invalidateCatalog, report: (failure: unknown) => { throw failure; }, cleanup: (work: () => void) => cleanup.push(work),
    setTimeout, clearTimeout, dirtyDomains: new Set(), onChange, onEvent,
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
  expect(f.wire.mock.calls.map(([, input]) => input.expectedHost)).toEqual(Array(3).fill({ hostID: 'host', lease: 'projects-fixture-lease' }));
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
