import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';

const h = vi.hoisted(() => ({
  call: vi.fn(), cleanups: [] as Array<() => void>, stops: [] as Array<() => void>, depth: 0,
  listeners: new Map<string, Set<(value: unknown) => void>>(), storage: new Map<string, string>(), setLifecycle: (_value: string) => {},
}));
vi.mock('nsh', () => {
  type Reaction = { run: () => void; deps: Set<Set<Reaction>>; stopped: boolean; dispose?: () => void };
  let current: Reaction | undefined, flushing = false;
  const pending = new Set<Reaction>();
  function flush() {
    if (h.depth || flushing) return; flushing = true;
    try { while (pending.size) { const next = pending.values().next().value!; pending.delete(next); if (!next.stopped) next.run(); } }
    finally { flushing = false; }
  }
  function signal<T>(value: T) {
    const deps = new Set<Reaction>();
    const get = () => { if (current) { deps.add(current); current.deps.add(deps); } return value; };
    const set = (next: T) => { if (Object.is(value, next)) return; value = next; for (const effect of deps) pending.add(effect); flush(); };
    return Object.assign(get, { set, update: (work: (previous: T) => T) => set(work(value)) });
  }
  function untracked<T>(work: () => T) { const previous = current; current = undefined; try { return work(); } finally { current = previous; } }
  function effect(work: () => unknown) {
    const reaction: Reaction = { deps: new Set(), stopped: false, run() {
      untracked(() => reaction.dispose?.()); reaction.dispose = undefined; reaction.deps.forEach(deps => deps.delete(reaction)); reaction.deps.clear();
      const previous = current; current = reaction;
      try { const dispose = work(); if (typeof dispose === 'function') reaction.dispose = dispose as () => void; } finally { current = previous; }
    } };
    h.stops.push(() => { if (reaction.stopped) return; reaction.stopped = true; pending.delete(reaction); reaction.deps.forEach(deps => deps.delete(reaction)); untracked(() => reaction.dispose?.()); });
    reaction.run();
  }
  const lifecycle = signal('active'); h.setLifecycle = lifecycle.set;
  return {
    signal, effect, untracked, lifecycle, locale: () => 'en-US',
    batch: <T>(work: () => T) => { h.depth++; try { return work(); } finally { h.depth--; flush(); } }, cleanup: (work: () => void) => h.cleanups.push(work),
    Storage: { getItem: async (key: string) => h.storage.get(key) ?? null, setItem: async (key: string, value: string) => { h.storage.set(key, value); } },
    host: { available: () => true, call: h.call, on: (name: string, listener: (value: unknown) => void) => {
      const entries = h.listeners.get(name) ?? new Set(); entries.add(listener); h.listeners.set(name, entries); return () => { entries.delete(listener); };
    } },
  };
});

const target = { kind: 'session' as const, id: 's', title: 'Lease fixture', directory: '/fixture' };
const ticks = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
const entries = () => ['A', 'B'].map(id => ({ id, label: id, url: `https://${id.toLowerCase()}.example`, lastUsedAt: 0 }));
const page = () => ({ data: Array.from({ length: 20 }, (_, index) => ({ id: `m-${index}`, type: 'user', text: `Body ${index}` })).reverse(), cursor: { next: 'older' } });
let nativeScope: RuntimeScope | null, selected: string, revision: number, legacy: boolean;
let listing: (() => unknown) | undefined, handler: (path: string, method: string, body: Record<string, unknown>) => unknown;
let remoteHandler: ((input: { path: string; method: string; body: Record<string, unknown>; remoteTarget: { hubId: string; hostId: string; instanceId: string } }) => unknown) | undefined;
const snapshot = () => ({ connections: entries(), selected, ...(legacy ? {} : { runtimeScope: nativeScope }) });
function changeHost(id: string) { selected = id; nativeScope = { hostID: id, lease: `native-${++revision}` }; }
function background() { nativeScope = null; h.setLifecycle('background'); }
function foreground() { changeHost(selected); h.setLifecycle('active'); }
const requests = () => h.call.mock.calls.filter(([name]) => name === 'runtime.request').map(([, input]) => input);
const mutations = () => requests().filter(input => input.method !== 'GET');
beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers(); h.cleanups = []; h.stops = []; h.listeners.clear(); h.storage.clear(); h.depth = 0; h.setLifecycle('active');
  selected = 'A'; revision = 0; legacy = false; listing = undefined; remoteHandler = undefined; changeHost('A');
  handler = (path, method, body) => {
    if (path === '/api/config/settings') return { projects: [{ id: 'project', name: 'Fixture', path: '/fixture' }] };
    if (path === '/api/yuri/session-index') return { available: true, directories: [] };
    if (path === '/api/yuri/scheduled-tasks') return { tasks: [] };
    if (path === '/api/yuri/assistants/snapshot') return { assistants: [] };
    if (path === '/api/debug/location') return [];
    if (path === '/api/session/active') return {};
    if (path === '/api/session' && method === 'POST') return { id: 'created', title: 'Created' };
    if (path === '/api/session/s?directory=%2Ffixture') return { id: 's' };
    if (path.startsWith('/api/session/s/message?')) return page();
    if (path.startsWith('/api/session/s/inbox?') || path.startsWith('/api/session/s/form?') || path === '/api/permission/request?directory=%2Ffixture') return [];
    if ((path === '/api/session/s/interrupt?directory=%2Ffixture' || path === '/api/session/s/interrupt?directory=%2Ffixture&resume=true') && method === 'POST') return null;
    if (path === '/api/session/s/prompt?directory=%2Ffixture' && method === 'POST') return { id: body.id, sessionID: 's', type: 'user', payload: { text: body.text } };
    if (path === '/api/rpc/opencode.goal/get?location%5Bdirectory%5D=%2Ffixture' && method === 'POST') return { output: null };
    if (path === '/api/magic-prompts' && method === 'GET') return {};
    throw new Error(`unknown_runtime_request:${method}:${path}`);
  };
  h.call.mockReset().mockImplementation(async (name, input) => {
    if (name === 'connection.list') return listing ? await listing() : snapshot();
    if (name === 'connection.select') { if (!entries().some(entry => entry.id === input.id)) throw new Error('unknown_connection'); changeHost(input.id); return snapshot(); }
    if (name === 'runtime.stop') return true;
    if (name === 'runtime.stream') {
      if (input.expectedHost && !sameRuntimeScope(input.expectedHost, nativeScope)) throw new Error('stale_runtime_scope');
      return true;
    }
    if (name === 'runtime.request') {
      if (input.method !== 'GET' && !input.expectedHost) throw new Error('scope_required');
      if (input.expectedHost && !sameRuntimeScope(input.expectedHost, nativeScope)) throw new Error('stale_runtime_scope');
      return { status: 200, body: await handler(input.path, input.method, input.body) };
    }
    if (name === 'runtime.remoteRequest' && remoteHandler) {
      if (!sameRuntimeScope(input.expectedHost, nativeScope)) throw new Error('stale_runtime_scope');
      return { status: 200, body: await remoteHandler(input) };
    }
    throw new Error(`unknown_native_call:${name}`);
  });
});
afterEach(() => { h.stops.forEach(stop => stop()); h.cleanups.forEach(stop => stop()); vi.useRealTimers(); });
async function open() {
  const state = await import('./state'); await state.loadConnections(); state.runtimeLifecycle();
  const chat = state.createChat(target); await chat.draftReady; await ticks(); return { state, chat };
}

it('reuses the mounted home snapshot and fetches the catalog once when the foreground stream opens promptly', async () => {
  const state = await import('./state');
  await state.loadConnections(); state.runtimeLifecycle(); await ticks();
  const projects = state.app.projects();
  background(); h.call.mockClear(); foreground(); await ticks();
  expect(state.app.projects()).toBe(projects);
  const catalogReads = () => requests().filter(input => input.path === '/api/yuri/session-index');
  expect(catalogReads()).toHaveLength(0);
  for (const listener of h.listeners.get('runtime.event') ?? []) {
    listener({ key: 'global', type: 'reconnected', expectedHost: nativeScope });
  }
  await vi.advanceTimersByTimeAsync(500);
  expect(catalogReads()).toHaveLength(1);
  expect(state.app.online()).toBe(true);
});

it('reads the catalog when the foreground stream is slow and reconciles again when it opens', async () => {
  const state = await import('./state');
  await state.loadConnections(); state.runtimeLifecycle(); await ticks();
  background(); h.call.mockClear(); foreground(); await ticks();
  await vi.advanceTimersByTimeAsync(500);
  const catalogReads = () => requests().filter(input => input.path === '/api/yuri/session-index');
  expect(catalogReads()).toHaveLength(1);
  expect(state.app.online()).toBe(true);
  for (const listener of h.listeners.get('runtime.event') ?? []) {
    listener({ key: 'global', type: 'reconnected', expectedHost: nativeScope });
  }
  await ticks();
  expect(catalogReads()).toHaveLength(2);
});

it('keeps the last running projection across same-Host leases and clears it on a Host change', async () => {
  const state = await import('./state');
  const fallback = handler;
  handler = (path, method, body) => path === '/api/session/active' ? { s: { type: 'running' } } : fallback(path, method, body);
  await state.loadConnections(); state.runtimeLifecycle(); await ticks();
  const emitWork = (scope: RuntimeScope | null, type: string, created?: number) => {
    for (const listener of h.listeners.get('runtime.event') ?? []) listener({ key: 'global', expectedHost: scope, data: JSON.stringify({
      type: 'yuri:session-work', properties: { type, directory: target.directory, created, properties: { sessionID: target.id } },
    }) });
  };
  const oldScope = nativeScope, oldDisplay = state.app.hostDisplayRevision();
  emitWork(oldScope, 'session.execution.started', 123); await ticks();
  expect(state.sessionWork().authoritative).toBe(true);
  expect(state.sessionWork().executionStartedAt.get(target.id)).toBe(123);

  const active = deferred<unknown>();
  handler = (path, method, body) => path === '/api/session/active' ? active.promise : fallback(path, method, body);
  background();
  expect(state.sessionWork().authoritative).toBe(false);
  expect(state.sessionWork().running.has(target.id)).toBe(true);
  foreground(); await ticks();
  emitWork(oldScope, 'session.execution.succeeded'); await ticks();
  expect(state.app.hostDisplayRevision()).toBe(oldDisplay);
  expect(state.sessionWork().executionStartedAt.get(target.id)).toBe(123);
  active.resolve({ s: { type: 'running' } }); await ticks();
  expect(state.sessionWork().running.has(target.id)).toBe(true);

  const other = deferred<unknown>();
  handler = (path, method, body) => path === '/api/session/active' ? other.promise : fallback(path, method, body);
  await state.switchConnection('B'); await ticks();
  expect(state.app.hostDisplayRevision()).not.toBe(oldDisplay);
  expect(state.sessionWork().running.size).toBe(0);
  expect(state.sessionWork().executionStartedAt.size).toBe(0);
  other.resolve({}); await ticks();
});

it('uses the same remote authority for history, prompts, interrupt and content events even when session and directory match', async () => {
  const state = await import('./state'); await state.loadConnections(); state.runtimeLifecycle(); await ticks();
  const remoteA = { hubId: 'hub', hostId: 'remote-a', instanceId: 'instance-a', scopeGeneration: 'scope-a' };
  const remoteB = { hubId: 'hub', hostId: 'remote-b', instanceId: 'instance-b', scopeGeneration: 'scope-b' };
  const fallback = handler;
  handler = (path, method, body) => path === '/api/hosts' ? { supported: true, hubId: 'hub', hosts: [remoteA, remoteB].map((remote, index) => ({
    id: remote.hostId, instanceId: remote.instanceId, scopeGeneration: remote.scopeGeneration, state: 'connected', generation: index ? 'wire-b' : 'wire-a',
  })) } : fallback(path, method, body);
  const subscription = deferred<{ id: string; channelId: string }>();
  const goalCommands: unknown[] = [];
  let goal: Record<string, unknown> | null = null;
  remoteHandler = ({ path, method, body, remoteTarget }) => {
    if (path.startsWith('/api/rpc/opencode.goal/get?')) return { output: goal };
    if (path.startsWith('/api/session/s/command?')) {
      goalCommands.push([remoteTarget.hostId, body.name, body.text]);
      goal = body.text === 'clear' ? null : { id: 'g', objective: 'Verify remote', status: body.text === 'pause' ? 'paused' : 'active', rounds: 1, maxRounds: 20, boot: 'fixture', updatedAt: 1 };
      return null;
    }
    if (path === '/subscriptions') {
      expect(method).toBe('POST'); expect(body).toEqual({ directory: target.directory, sessionId: target.id });
      return remoteTarget.hostId === remoteA.hostId ? subscription.promise : { id: 'lease-b', channelId: 'channel-b' };
    }
    if (path.startsWith('/subscriptions/')) return null;
    if (path.startsWith('/api/sessions/s/delivery?')) return { compactionRunning: false, data: [] };
    if (path.startsWith('/api/session/s/message?')) return { data: [{ id: 'same-id', type: 'user', text: `${remoteTarget.hostId} history` }], cursor: { next: null } };
    return handler(path, method, body);
  };
  const first = state.createChat({ ...target, remote: remoteA });
  await first.draftReady; await ticks();
  const localReads = requests().filter(input => input.path !== '/api/hosts').length;
  const stream = () => {
    const call = h.call.mock.calls.findLast(([name, input]) => name === 'runtime.stream' && input.path === '/api/global/event');
    expect(call).toBeDefined(); return { key: call![1].key, expectedHost: call![1].expectedHost };
  };
  const emit = (data: Record<string, unknown>) => {
    for (const listener of h.listeners.get('runtime.event') ?? []) listener(data);
  };
  const hostEvent = (hostId: string, payload: Record<string, unknown>, generation = 'wire-a', directory = target.directory, lease = stream()) => emit({ ...lease,
    data: JSON.stringify({ type: 'yuri:host-event', properties: { hubId: 'hub', hostId, generation, directory, payload } }),
  });
  const ready = (id: string, channelId: string) => ({ type: 'yuri:content-ready', properties: { id, sessionId: target.id, channelId, readyGeneration: 'ready-1' } });
  const delta = (sessionID = target.id, value = 'live') => ({ id: `event-${value}`, type: 'session.text.delta', data: { sessionID, assistantMessageID: 'live-msg', ordinal: 0, delta: value } });
  emit({ ...stream(), type: 'reconnected' }); await ticks();
  hostEvent(remoteA.hostId, ready('lease-a', 'channel-a'));
  subscription.resolve({ id: 'lease-a', channelId: 'channel-a' }); await ticks();
  expect(first.streamState()).toBe('live');
  expect(first.visibleMessages().map(message => message.text)).toEqual(['remote-a history']);
  hostEvent(remoteB.hostId, delta(target.id, 'wrong-host'));
  hostEvent(remoteA.hostId, delta(target.id, 'wrong-directory'), 'wire-a', '/other');
  hostEvent(remoteA.hostId, delta('other', 'wrong-session'));
  hostEvent(remoteA.hostId, delta(target.id, 'wrong-generation'), 'retired');
  emit({ key: 'global', expectedHost: nativeScope, data: JSON.stringify(delta(target.id, 'wrong-native-stream')) });
  hostEvent(remoteA.hostId, delta());
  await vi.advanceTimersByTimeAsync(40);
  expect(first.visibleMessages().map(message => message.text)).toEqual(['remote-a history', 'live']);
  expect(first.captureAttachment().current()).toBe(true);
  expect(first.historyActionStorageKey).toContain('remote-a');
  const stopGoal = first.goal.observe(); await ticks();
  first.setDraftText('/goal Verify remote');
  expect(await first.send()).toBe(true); await ticks();
  expect(first.goal.state().goal?.status).toBe('active');
  const goalEvent = { type: 'rpc.opencode.goal.changed', data: { sessionID: target.id, goal: { ...first.goal.state().goal, rounds: 2 } } };
  hostEvent(remoteB.hostId, goalEvent);
  expect(first.goal.state().goal?.rounds).toBe(1);
  hostEvent(remoteA.hostId, goalEvent);
  expect(first.goal.state().goal?.rounds).toBe(2);
  first.setDraftText('remote draft');
  expect(await first.goal.controller.toggle()).toBe('acknowledged'); await ticks();
  expect(first.goal.state().goal?.status).toBe('paused');
  expect(await first.goal.controller.toggle()).toBe('acknowledged'); await ticks();
  expect(first.goal.state().goal?.status).toBe('active');
  expect(await first.goal.controller.clear()).toBe('acknowledged'); await ticks();
  expect(first.goal.state().goal).toBeNull();
  expect(goalCommands).toEqual(['Verify remote', 'pause', 'resume', 'clear'].map(text => ['remote-a', 'goal', text]));
  stopGoal();
  expect(await first.send({ prepare: async input => ({ text: `${input.text} compiled` }) })).toBe(true);
  await first.stop();
  first.setDraftText('unsent remote A'); await first.flushDraft();
  const firstOperation = first.captureOperation(), oldStream = stream();
  const second = state.createChat({ ...target, remote: remoteB }); await second.draftReady; await ticks();
  expect(second.referenceScope.host).not.toBe(first.referenceScope.host);
  expect(second.draft()).toBe('');
  expect(second.visibleMessages().map(message => message.text)).toEqual(['remote-b history']);
  await expect(firstOperation.request('/api/session/active')).rejects.toThrow('page_operation_stale');
  emit({ ...stream(), type: 'reconnected' }); await ticks();
  hostEvent(remoteB.hostId, ready('lease-b', 'channel-b'), 'wire-b');
  hostEvent(remoteB.hostId, delta(target.id, 'from-retired-stream'), 'wire-b', target.directory, oldStream);
  hostEvent(remoteB.hostId, delta(target.id, 'remote-b live'), 'wire-b');
  await vi.advanceTimersByTimeAsync(40);
  expect(second.visibleMessages().map(message => message.text)).toEqual(['remote-b history', 'remote-b live']);
  const scopedCalls = h.call.mock.calls.filter(([name]) => name === 'runtime.remoteRequest').map(([, input]) => input);
  expect(scopedCalls.find(input => input.path.includes('/prompt?'))).toMatchObject({ remoteTarget: remoteA, method: 'POST', body: { text: 'remote draft compiled' } });
  expect(scopedCalls.find(input => input.path.includes('/interrupt?'))).toMatchObject({ remoteTarget: remoteA, method: 'POST' });
  expect(scopedCalls.find(input => input.path === '/subscriptions/lease-a')).toMatchObject({ remoteTarget: remoteA, method: 'DELETE' });
  expect(requests().filter(input => input.path !== '/api/hosts')).toHaveLength(localReads);
  expect(h.call.mock.calls.filter(([name, input]) => name === 'runtime.stream' && input.key === 'chat')).toHaveLength(0);
});

it('shares remote work by lease, merges child events during a read and never starts its own active poll', async () => {
  const state = await import('./state'); await state.loadConnections(); state.runtimeLifecycle(); await ticks();
  const { acquireRemoteSessionWork } = await import('./remote-session-work');
  const remote = { hubId: 'hub', hostId: 'peer', instanceId: 'remote', scopeGeneration: 'one' };
  const fallback = handler;
  handler = (path, method, body) => path === '/api/hosts' ? { supported: true, hubId: 'hub', hosts: [{
    id: remote.hostId, instanceId: remote.instanceId, scopeGeneration: remote.scopeGeneration, state: 'connected', generation: 'wire',
  }] } : fallback(path, method, body);
  const reads: string[] = [];
  remoteHandler = ({ path }) => {
    reads.push(path);
    if (path === '/api/session/child') return { data: { id: 'child', parentID: 'parent', title: 'Task', directory: '/remote/checkout' } };
    if (path === '/api/session/parent') return { data: { id: 'parent', directory: '/remote' } };
    throw new Error('Unexpected remote request');
  };
  const scope = state.app.runtimeScope()!;
  const first = acquireRemoteSessionWork(scope, remote), second = acquireRemoteSessionWork(scope, remote);
  const other = acquireRemoteSessionWork(scope, { ...remote, scopeGeneration: 'two' });
  expect(first.snapshot).toBe(second.snapshot); expect(first.snapshot).not.toBe(other.snapshot);
  const streams = h.call.mock.calls.filter(([name, input]) => name === 'runtime.stream' && input.path === '/api/global/event');
  expect(streams).toHaveLength(1);
  const { key, expectedHost } = streams[0]![1];
  const emit = (frame: object) => { for (const cb of h.listeners.get('runtime.event') ?? []) cb({ key, expectedHost, ...frame }); };
  const status = (type: string, created: number) => emit({ data: JSON.stringify({ type: 'yuri:host-event', properties: {
    ...remote, generation: 'wire', directory: '/remote/checkout', payload: { type, created, properties: { sessionID: 'child' } },
  } }) });
  try {
    emit({ type: 'reconnected' }); await ticks();
    const pending = deferred<unknown>();
    const startup = first.readActive(() => pending.promise);
    status('session.execution.started', 10);
    pending.resolve({ data: {} }); await startup; await ticks();
    expect(second.snapshot().executing).toEqual(new Set(['child']));
    expect(second.snapshot().running).toEqual(new Set(['child', 'parent']));
    expect(other.snapshot().running.size).toBe(0);
    await expect(first.readActive(async () => ({ data: [] }))).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(reads).toEqual(['/api/session/child', '/api/session/parent']);
    expect(second.snapshot().identities.get('child')?.directory).toBe('/remote/checkout');
    status('session.execution.succeeded', 20); status('session.execution.started', 15); await ticks();
    expect(second.snapshot().running.size).toBe(0);
  } finally { first.release(); second.release(); other.release(); }
});

it('admits a current remote subscription receipt once and rejects a retired receipt', async () => {
  const { createRemoteChatStream } = await import('./remote-chat-stream');
  const remote = { hubId: 'hub', hostId: 'peer', instanceId: 'instance', scopeGeneration: 'scope' };
  const host = { ...remote, id: remote.hostId, state: 'connected', generation: 'wire' };
  const lease = { id: 'lease', channelId: 'channel', readyGeneration: 'ready' };
  const old = deferred<unknown>();
  const send = vi.fn(async (_path: string, method?: string): Promise<unknown> => method === 'POST' ? lease : null).mockImplementationOnce(() => old.promise);
  const state = vi.fn(), receive = vi.fn();
  const stream = createRemoteChatStream({ ...target, remote }, send, { current: () => true, state, receive, failed: vi.fn() });
  stream.hostStatus(host);
  stream.recover();
  stream.disconnect();
  old.resolve({ ...lease, id: 'retired' });
  await ticks();
  expect(state).not.toHaveBeenCalledWith('live');
  expect(send).toHaveBeenCalledWith('/subscriptions/retired', 'DELETE');
  stream.recover();
  await ticks();
  expect(state).toHaveBeenLastCalledWith('live');
  state.mockClear();
  const frame = { directory: target.directory, generation: host.generation };
  stream.receive({ ...frame, payload: { type: 'yuri:content-ready', properties: { ...lease, sessionId: target.id } } });
  expect(state).not.toHaveBeenCalled();
  stream.receive({ ...frame, payload: { type: 'yuri:session-next-prompt-changed', properties: { sessionID: target.id } } });
  expect(receive).toHaveBeenCalledTimes(1);
  stream.close();
});

it('rejects malformed remote chat identity without falling back to local requests', async () => {
  const state = await import('./state'); await state.loadConnections(); await ticks();
  const before = h.call.mock.calls.length;
  expect(() => state.createChat({ ...target, remote: { hubId: 'hub', hostId: 'remote', instanceId: '' } })).toThrow('remote_chat_scope_required');
  expect(h.call.mock.calls).toHaveLength(before);
});

it('acknowledges remote session unread on open and on live unread-changed tips only while viewed', async () => {
  const state = await import('./state');
  await state.loadConnections();
  await ticks();
  const remoteA = { hubId: 'hub', hostId: 'remote-a', instanceId: 'inst-a', scopeGeneration: 'scope-a' };
  const prevHandler = handler;
  handler = (path, method, body) =>
    path === '/api/hosts'
      ? { supported: true, hubId: 'hub', hosts: [{ id: 'remote-a', instanceId: 'inst-a', state: 'connected', available: true, generation: 'wire-a', scopeGeneration: 'scope-a' }], projects: [] }
      : prevHandler(path, method, body);

  let unreadSnap = {
    revision: 1,
    sessions: {
      [target.id]: { directory: target.directory, unreadCount: 1, manual: true, hasError: false, revision: 1 },
    },
  };
  const remotePuts: Array<{ path: string; body: unknown }> = [];
  remoteHandler = ({ path, method, body }) => {
    if (path === '/subscriptions') return { id: 'lease-a', channelId: 'channel-a' };
    if (path.startsWith('/subscriptions/')) return null;
    if (path.startsWith('/api/sessions/s/delivery?')) return { compactionRunning: false, data: [] };
    if (path.startsWith('/api/session/s/message?')) return { data: [{ id: 'm1', type: 'user', text: 'hi' }], cursor: { next: null } };
    if (path === '/api/yuri/session-unread' && method === 'GET') return unreadSnap;
    if (path === `/api/yuri/session-unread/${target.id}` && method === 'PUT') {
      remotePuts.push({ path, body });
      const nextRev = unreadSnap.revision + 1;
      unreadSnap = {
        revision: nextRev,
        sessions: {
          [target.id]: { directory: target.directory, unreadCount: 0, manual: false, hasError: false, revision: nextRev },
        },
      };
      return unreadSnap;
    }
    return handler(path, method, body);
  };

  const { signal } = await import('nsh');
  const focusSig = signal(true);
  const chat = state.createChat({ ...target, remote: remoteA }, { canMarkRemoteViewed: () => focusSig() });
  await chat.draftReady;
  await ticks();

  // Opening a viewed remote session acknowledges its initial unread revision (even if manual).
  expect(remotePuts).toEqual([{ path: `/api/yuri/session-unread/${target.id}`, body: { unread: false, expectedRevision: 1 } }]);

  const streamCall = h.call.mock.calls.findLast(([name, input]) => name === 'runtime.stream' && input.path === '/api/global/event');
  expect(streamCall).toBeDefined();
  const emit = (data: Record<string, unknown>) => {
    for (const listener of h.listeners.get('runtime.event') ?? []) listener(data);
  };
  emit({ key: streamCall![1].key, expectedHost: streamCall![1].expectedHost, type: 'reconnected' });
  await ticks();

  // While unfocused, a new completion unread on the remote host is NOT cleared.
  focusSig.set(false);
  unreadSnap = {
    revision: 3,
    sessions: {
      [target.id]: { directory: target.directory, unreadCount: 1, manual: false, hasError: false, revision: 3 },
    },
  };
  emit({
    key: streamCall![1].key,
    expectedHost: streamCall![1].expectedHost,
    data: JSON.stringify({
      type: 'yuri:host-event',
      properties: { hubId: 'hub', hostId: 'remote-a', generation: 'wire-a', directory: 'global', payload: { type: 'yuri:session-unread-changed', properties: { revision: 3, occurredAt: 100 } } },
    }),
  });
  await ticks();
  expect(remotePuts).toHaveLength(1);

  // Refocusing immediately acknowledges revision 3 on the remote host.
  focusSig.set(true);
  await ticks();
  expect(remotePuts).toEqual([
    { path: `/api/yuri/session-unread/${target.id}`, body: { unread: false, expectedRevision: 1 } },
    { path: `/api/yuri/session-unread/${target.id}`, body: { unread: false, expectedRevision: 3 } },
  ]);
});

it('rejects events from a retired global lease after A→B→A', async () => {
  const { state } = await open();
  const old = state.app.runtimeScope();
  await state.switchConnection('B');
  await state.switchConnection('A');
  expect(state.app.online()).toBe(true);
  const disconnect = (expectedHost: RuntimeScope | null) => {
    for (const listener of h.listeners.get('runtime.disconnected') ?? []) listener({ key: 'global', expectedHost, reason: 'unauthorized' });
  };
  disconnect(old);
  expect(state.app.online()).toBe(true);
  expect(state.app.authExpired()).toBe(false);
  const catalog = state.app.notificationCatalog();
  const onChange = vi.fn();
  state.observeRuntime(onChange);
  for (const listener of h.listeners.get('runtime.event') ?? []) listener({ key: 'global', expectedHost: old,
    data: JSON.stringify({ type: 'yuri:session-index-changed' }) });
  expect(state.app.notificationCatalog()).toBe(catalog);
  await vi.advanceTimersByTimeAsync(120);
  expect(onChange).not.toHaveBeenCalled();
  disconnect(state.app.runtimeScope());
  for (const listener of h.listeners.get('runtime.event') ?? []) listener({ key: 'global', expectedHost: old, type: 'reconnected' });
  await ticks();
  expect(state.app.online()).toBe(false);
  expect(state.app.authExpired()).toBe(true);
  await state.loadConnections();
  expect(state.app.authExpired()).toBe(true);
});

it('keeps reconnected authority when an older settings request returns 401', async () => {
  const { state } = await open(), normal = handler;
  const old = deferred<unknown>();
  const failure = Object.assign(new Error('fixture failure'), { status: 401 });
  handler = (path, method, body) => path === '/api/config/settings'
    ? old.promise.then(() => { throw failure; })
    : normal(path, method, body);
  const refresh = state.refresh();
  handler = normal;
  const expectedHost = state.app.runtimeScope();
  for (const listener of h.listeners.get('runtime.event') ?? []) listener({ key: 'global', expectedHost, type: 'reconnected' });
  const observed = vi.fn();
  void refresh.catch(() => observed(state.app.authExpired()));
  old.resolve(null);
  await expect(refresh).rejects.toBe(failure);
  await ticks();
  expect(observed).toHaveBeenCalledWith(false);
  expect(state.app.online()).toBe(true);
  expect(state.app.authExpired()).toBe(false);
});

it('keeps a cold selection on scoped failure and only a current authorization probe opens recovery', async () => {
  const state = await import('./state');
  const normal = handler;
  const denied = Object.assign(new Error('fixture failure'), { status: 403 });
  handler = (path, method, body) => {
    if (path === '/api/config/settings') throw denied;
    return normal(path, method, body);
  };
  await state.loadConnections();
  await expect(state.refresh()).rejects.toBe(denied);
  expect(state.app.online()).toBe(false);
  expect(state.app.everConnectedForHost()).toBe(false);
  expect(state.app.authExpired()).toBe(true);
  const priorScope = state.app.runtimeScope();
  await expect(state.disconnectConnection()).rejects.toThrow('unknown_native_call');
  expect(state.app.runtimeScope()).toEqual(priorScope);
  expect(state.app.authExpired()).toBe(true);

  handler = (path, method, body) => {
    if (path === '/api/yuri/scheduled-tasks') throw denied;
    return normal(path, method, body);
  };
  await expect(state.refresh()).rejects.toBe(denied);
  expect(state.app.online()).toBe(true);
  expect(state.app.everConnectedForHost()).toBe(true);
  expect(state.app.authExpired()).toBe(false);
  expect(state.app.notificationCatalog().domains.tasks).toBe('failed');
});

it('adopts the actual select response, including A→B→A leases, without a second list or old-owner rebinding', async () => {
  const { state, chat } = await open(), old = state.captureHostRequest(), initial = state.app.runtimeScope();
  h.call.mockClear(); await state.switchConnection('B'); expect(state.app.runtimeScope()).toEqual({ hostID: 'B', lease: 'native-2' });
  await state.switchConnection('A'); expect(state.app.runtimeScope()).toEqual({ hostID: 'A', lease: 'native-3' });
  expect(h.call.mock.calls.filter(([name]) => name === 'connection.list')).toHaveLength(0);
  expect(state.resumeChatOperations()).toBe(0); chat.setDraftText('old owner'); expect(await chat.send()).toBe(false);
  await expect(old('/api/session', 'POST')).rejects.toThrow('stale_runtime_scope');
  expect(mutations().at(-1).expectedHost).toEqual(initial);
});

it('same-Host foreground builds a new operation lane while preserving the Chat, window, rows, draft and reference owners', async () => {
  const { state, chat } = await open(), before = chat.messages(), row = before[0], draft = chat.draft, messages = chat.messages, scope = state.app.runtimeScope(), connection = state.app.connection();
  chat.setDraftText('keep text and selection'); await chat.flushDraft();
  background(); expect(state.app.runtimeScope()).toBeNull(); expect(chat.messages()).toBe(before); expect(chat.draft()).toBe('keep text and selection');
  const gate = deferred<unknown>(); listing = () => gate.promise; h.call.mockClear(); foreground(); await ticks();
  expect(state.app.runtimeScope()).toBeNull(); expect(requests()).toEqual([]); expect(h.call.mock.calls.filter(([name]) => name === 'runtime.stream')).toEqual([]);
  gate.resolve(snapshot()); await ticks();
  expect(state.app.runtimeScope()).not.toEqual(scope); expect(chat.messages).toBe(messages); expect(chat.draft).toBe(draft);
  expect(state.app.connection()).toBe(connection);
  expect(chat.messages()).toBe(before); expect(chat.messages()[0]).toBe(row); expect(chat.draft()).toBe('keep text and selection');
  expect(chat.messageScope.generation).toBe(state.epoch()); expect(chat.messagesResolved()).toBe(true);
  await chat.stop(); expect(mutations().at(-1).expectedHost).toEqual(state.app.runtimeScope());
  expect(state.resumeChatOperations()).toBe(0);
});

it('a mounted send control observes admission reopening after a same-Host foreground', async () => {
  const { chat } = await open(), { effect } = await import('nsh');
  let enabled = false;
  effect(() => { enabled = chat.canSend(); });
  expect(enabled).toBe(true);
  background(); expect(enabled).toBe(false);
  foreground(); await ticks();
  expect(chat.canSend()).toBe(true); expect(enabled).toBe(true);
});

it('an old preparation continuation cannot dispatch or clear the resumed lane, even with identical Host id', async () => {
  const { state, chat } = await open(), gate = deferred<{ text: string }>();
  chat.setDraftText('old draft'); const sending = chat.send({ prepare: () => gate.promise }); await ticks();
  background(); foreground(); await ticks(); const nextScope = state.app.runtimeScope(); chat.setDraftText('new draft');
  // The unresolved old sender cannot retain ownership of the new operation lane.
  chat.historyBusy.set(true); expect(chat.historyBusy()).toBe(true); chat.historyBusy.set(false);
  const before = mutations().length; gate.resolve({ text: 'old compiled' }); expect(await sending).toBe(false);
  expect(mutations()).toHaveLength(before); expect(chat.draft()).toBe('new draft');
  await chat.stop(); expect(mutations().at(-1).expectedHost).toEqual(nextScope);
});

it('old page completions cannot overwrite prior windows or clear newer flights after foreground reconstruction', async () => {
  const { chat } = await open(), previous = chat.messages(), normal = handler, oldGate = deferred<unknown>(), nextGate = deferred<unknown>();
  let reads = 0;
  handler = (path, method, body) => path.includes('/message?') ? (++reads === 1 ? oldGate.promise : nextGate.promise) : normal(path, method, body);
  const old = chat.load(false, ['messages']); await ticks(); background(); foreground(); await ticks();
  oldGate.resolve({ data: [{ id: 'stale', type: 'user', text: 'stale' }] }); await old;
  expect(chat.messages()).toBe(previous); const count = requests().length;
  const joined = chat.load(false, ['messages']); await ticks(); expect(requests()).toHaveLength(count);
  nextGate.resolve(page()); await joined; expect(chat.messages()).toBe(previous);
});

it('an unknown mutation is never replayed on foreground recovery; late old acknowledgement has zero new-lane side effects', async () => {
  const { chat } = await open(), normal = handler, gate = deferred<unknown>();
  handler = (path, method, body) => path.includes('/prompt?') ? gate.promise : normal(path, method, body);
  chat.setDraftText('ambiguous'); const send = chat.send(); await ticks(); expect(mutations().filter(input => input.path.includes('/prompt?'))).toHaveLength(1);
  const oldID = chat.pendingSend()?.id; background(); foreground(); await ticks(); chat.setDraftText('newer text');
  gate.resolve({ id: oldID, sessionID: 's', type: 'user', payload: { text: 'ambiguous' } }); expect(await send).toBe(false);
  expect(chat.pendingSend()?.id).toBe(oldID); expect(chat.draft()).toBe('newer text');
  expect(mutations().filter(input => input.path.includes('/prompt?'))).toHaveLength(1);
});

it('failed selection re-reads only real Native authority; same-lease metadata rename does not reconnect', async () => {
  const { state, chat } = await open(), scope = state.app.runtimeScope(), connection = state.app.connection(), generation = state.epoch();
  state.app.projects.set([{ id: 'prior', path: '/prior', name: 'Prior' }]);
  await expect(state.switchConnection('unknown')).rejects.toThrow('unknown_connection');
  expect(state.app.runtimeScope()).toBe(scope); expect(state.app.connection()).toBe(connection); expect(state.epoch()).toBe(generation);
  listing = () => ({ ...snapshot(), connections: entries().map(entry => ({ ...entry, label: 'Renamed' })) }); h.call.mockClear(); await state.loadConnections(); await ticks();
  expect(state.app.runtimeScope()).toBe(scope); expect(state.app.connection()).toBe(connection); expect(state.epoch()).toBe(generation);
  expect(state.app.connections()[0]?.label).toBe('Renamed'); expect(requests()).toEqual([]);
  expect(h.call.mock.calls.filter(([name]) => name === 'runtime.stream' || name === 'runtime.stop')).toEqual([]);
  expect(chat.messages()).toHaveLength(20); expect(state.app.projects()[0]?.id).toBe('prior');
});

it('stale and malformed list replies cannot restore a retired lease or erase prior snapshots', async () => {
  const { state, chat } = await open(), previous = chat.messages(), gate = deferred<unknown>(), saved = snapshot();
  listing = () => gate.promise; const old = state.loadConnections();
  background(); foreground(); listing = undefined; await state.loadConnections();
  const scope = state.app.runtimeScope(); gate.resolve(saved); await old; await ticks(); expect(state.app.runtimeScope()).toBe(scope); expect(chat.messages()).toBe(previous);
  const connection = state.app.connection(); listing = () => ({ ...snapshot(), runtimeScope: { hostID: 'A' } });
  await expect(state.loadConnections()).rejects.toThrow('invalid_runtime_scope'); expect(state.app.connection()).toBe(connection); expect(state.app.runtimeScope()).toBe(scope);
});

it('legacy snapshots remain read-only and never manufacture a lease from Host id or JS generation', async () => {
  legacy = true; const { state, chat } = await open(); expect(state.app.runtimeScope()).toBeNull(); expect(chat.messages()).toHaveLength(20);
  h.call.mockClear(); chat.setDraftText('cannot write'); expect(await chat.send()).toBe(false); expect(chat.error()).toBe('scope_required');
  await expect(state.createSession({ id: 'p', path: '/fixture', name: 'Fixture' })).rejects.toThrow('scope_required'); expect(mutations()).toEqual([]);
  background(); foreground(); await ticks(); expect(chat.rebuildOperationLane()).toBe(false); expect(state.app.runtimeScope()).toBeNull();
  expect(chat.messages()).toHaveLength(20); expect(await chat.send()).toBe(false); expect(mutations()).toEqual([]);
});

it('Goal, compiler and creation use captured scopes, and unknown fixture operations remain strict errors', async () => {
  const { state, chat } = await open(); const stop = chat.goal.observe(); await ticks(); stop();
  expect(mutations().find(input => input.path.includes('opencode.goal/get'))?.expectedHost).toEqual(state.app.runtimeScope());
  await state.createSession({ id: 'p', path: '/fixture', name: 'Fixture' });
  expect(mutations().at(-1).expectedHost).toEqual(state.app.runtimeScope());
  const send = state.captureHostRequest(); await expect(send('/unsupported', 'POST')).rejects.toThrow('unknown_runtime_request');
  const count = requests().filter(input => input.path === '/unsupported').length; expect(count).toBe(1);
});

it('an actual compiler reference lookup keeps its old sender and cannot continue into new-scope prompt admission', async () => {
  const { state, chat } = await open(), normal = handler, gate = deferred<unknown>(), oldScope = state.app.runtimeScope();
  handler = (path, method, body) => path === '/api/magic-prompts' ? gate.promise : normal(path, method, body);
  chat.setDraftText('/explore');
  const { compileNativePrompt } = await import('./composer');
  const oldRequest = state.captureHostRequest();
  const send = chat.send({ prepare: input => compileNativePrompt(input, oldRequest) }); await ticks();
  expect(requests().find(input => input.path === '/api/magic-prompts')?.expectedHost).toEqual(oldScope);
  background(); foreground(); await ticks(); gate.resolve({}); expect(await send).toBe(false);
  expect(mutations().filter(input => input.path.includes('/prompt?'))).toEqual([]); expect(chat.draft()).toBe('/explore');
});

it('materializer late bodies are fenced across foreground while retained slim rows remain the same objects', async () => {
  const normal = handler, gate = deferred<unknown>();
  const slim = { id: 'slim', sessionID: 's', type: 'assistant', finish: 'stop', content: [{ id: 'tool', type: 'tool', name: 'bash', slim: true, state: { status: 'completed' } }] };
  handler = (path, method, body) => path.includes('/message?') ? { data: [slim] }
    : path === '/api/session/s/message/slim?directory=%2Ffixture' ? gate.promise : normal(path, method, body);
  const { chat, state } = await open(), previous = chat.messages(), scope = state.app.runtimeScope();
  const fill = chat.activityMaterialization.request(['slim']); await ticks();
  expect(requests().find(input => input.path.includes('/message/slim?'))?.expectedHost).toEqual(scope);
  background(); foreground(); await ticks();
  gate.resolve({ ...slim, content: [{ ...slim.content[0], slim: false, state: { status: 'completed', output: 'stale body' } }] });
  await fill; await ticks(); expect(chat.messages()).toBe(previous); expect(chat.messages()[0]?.tools[0]?.slim).toBe(true);
});

it('old queue failure cannot write a new-lane error or clear a new flight', async () => {
  const { chat } = await open(), normal = handler, oldGate = deferred<unknown>(), nextGate = deferred<unknown>();
  let calls = 0;
  handler = (path, method, body) => path.startsWith('/api/session/s/inbox?') ? (++calls === 1 ? oldGate.promise : nextGate.promise) : normal(path, method, body);
  const old = chat.cancelInbox('old'); await ticks(); background(); foreground(); await ticks();
  oldGate.resolve({ malformed: true }); expect(await old).toBe(false); expect(chat.queueError()).toBe(''); expect(chat.error()).toBe('');
  // Resolve the new foreground read without turning it into an old mutation.
  nextGate.resolve([]); await ticks(); expect(mutations().filter(input => input.method === 'DELETE')).toEqual([]);
});

it('a late createSession response cannot admit a session into a resumed or switched Host', async () => {
  const { state } = await open(), normal = handler, gate = deferred<unknown>();
  handler = (path, method, body) => path === '/api/session' ? gate.promise : normal(path, method, body);
  const created = state.createSession({ id: 'p', name: 'Fixture', path: '/fixture' });
  background(); foreground(); await ticks(); gate.resolve({ id: 'old-created' }); await expect(created).rejects.toThrow('Connection changed');
  expect(mutations().filter(input => input.path === '/api/session')).toHaveLength(1);
});

it('explicit page operation reconstruction restores same-Host foreground even when a fixture repeats its lease', async () => {
  const { state, chat } = await open(), old = state.captureHostOperation(), previous = chat.messages(), nativeBefore = nativeScope;
  expect(old.current()).toBe(true); background(); const gap = state.captureHostOperation(); expect(gap.current()).toBe(false);
  nativeScope = nativeBefore; h.setLifecycle('active'); await ticks();
  const replacement = state.captureHostOperation(); expect(replacement.current()).toBe(true); expect(replacement.scope).toEqual(old.scope);
  expect(replacement.generation).not.toBe(old.generation); expect(old.current()).toBe(false); expect(gap.current()).toBe(false);
  const attempts = requests().length;
  await expect(old.request('/api/session/s/interrupt?directory=%2Ffixture', 'POST', {})).rejects.toThrow('host_operation_stale');
  expect(requests()).toHaveLength(attempts);
  expect(chat.messages()).toBe(previous); await replacement.request('/api/session/s/interrupt?directory=%2Ffixture', 'POST', {});
  expect(Object.isFrozen(replacement)).toBe(true);
});
