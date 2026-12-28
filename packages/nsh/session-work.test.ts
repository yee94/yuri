import { expect, test, vi } from 'vitest';
import { createSessionWork, emptySessionWork } from './session-work';

const flush = async () => { for (let count = 0; count < 24; count++) await Promise.resolve(); };

test('stream readiness queues one fresh active snapshot behind an in-flight startup read', async () => {
  let state = emptySessionWork;
  let resolveStartup!: (value: unknown) => void, resolveReady!: (value: unknown) => void;
  const active = vi.fn()
    .mockImplementationOnce(() => new Promise(resolve => { resolveStartup = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { resolveReady = resolve; }));
  const owner = createSessionWork({ current: () => true, request: async path => path === '/api/session/active' ? active() : [], publish: next => { state = next; } });
  owner.setCatalog([{ id: 'done', title: 'Done', directory: '/project' }]);
  const startup = owner.refresh();
  owner.enableLiveEvents();
  const ready = owner.refresh();
  const reconnected = owner.refresh();
  expect(active).toHaveBeenCalledTimes(1);
  resolveStartup({ data: { done: { type: 'running' } } }); await flush();
  expect(active).toHaveBeenCalledTimes(2);
  expect(state.authoritative).toBe(false);
  expect(state.running.has('done')).toBe(false);
  owner.event({ key: 'global', type: 'session.execution.started', directory: '/project', body: { sessionID: 'new' } });
  resolveReady({ data: {} }); await Promise.all([startup, ready, reconnected]); await flush();
  expect(state.authoritative).toBe(true);
  expect(state.running).toEqual(new Set(['new']));
});

test('a live child keeps all ancestors visibly running after the parent ends, without changing their execution status', async () => {
  let state = emptySessionWork, live = true;
  const request = vi.fn(async (path: string) => {
    if (path === '/api/session/active') return { data: { child: { type: 'running' }, parent: { type: 'running' } } };
    if (path === '/api/session/child') return { id: 'child', title: 'Child', parentID: 'parent', location: { directory: '/project' } };
    if (path === '/api/session/parent') return { data: { id: 'parent', title: 'Parent', parentID: 'root', directory: '/project' } };
    return [];
  });
  const owner = createSessionWork({ current: () => live, request, publish: next => { state = next; } });
  owner.setCatalog([{ id: 'root', title: 'Root', directory: '/project' }]);
  const event = (type: string, sessionID: string) => owner.event({ key: 'global', type, directory: '/project', body: { sessionID } });
  await owner.refresh(); await flush();
  expect(state.running).toEqual(new Set(['child', 'parent', 'root']));
  event('session.execution.succeeded', 'parent'); await flush();
  expect(state.executing).toEqual(new Set(['child']));
  expect(state.running).toEqual(new Set(['child', 'parent', 'root']));
  const published = state, calls = request.mock.calls.length;
  for (let i = 0; i < 100; i++) event('session.text.delta', 'child');
  await flush(); expect(state).toBe(published); expect(request).toHaveBeenCalledTimes(calls);
  event('session.execution.succeeded', 'child'); await flush();
  expect(state.running.size).toBe(0);
  live = false; event('session.execution.started', 'parent'); await flush();
  expect(state.running.size).toBe(0);
});

test('shell inventory filters user shells and older rounds, preserves failed Locations, and fences a late snapshot after exit', async () => {
  let state = emptySessionWork, fail = false;
  let resolveShells: ((value: unknown) => void) | undefined;
  const shell = (id: string, started: number, background?: boolean) => ({ id, status: 'running', command: 'fixture command', time: { started }, metadata: { sessionID: 'parent', background } });
  const request = vi.fn(async (path: string) => {
    if (path === '/api/session/active') return { data: {} };
    if (path === '/api/debug/location') return [{ directory: '/project' }];
    if (path.startsWith('/api/session/parent/message')) return { data: [{ type: 'user', time: { created: 100 } }] };
    if (fail) throw new Error('Location unavailable');
    return new Promise(resolve => { resolveShells = resolve; });
  });
  const owner = createSessionWork({ current: () => true, request, publish: next => { state = next; } });
  owner.setCatalog([{ id: 'parent', title: 'Parent', directory: '/project' }]);
  const first = owner.refresh(); await flush();
  resolveShells!({ data: [shell('current', 200), shell('old', 50), shell('user', 200, true)] });
  await first; await flush();
  expect(state.shells.map(row => row.id)).toEqual(['current']);
  expect(state.running.has('parent')).toBe(true);
  expect(state.runStartedAt.get('parent')).toBe(200);
  fail = true; await owner.refresh(); await flush();
  expect(state.shells.map(row => row.id)).toEqual(['current']);
  fail = false;
  const pending = owner.refresh(); await flush();
  owner.event({ key: 'global', type: 'shell.exited', directory: '/project', body: { id: 'current' } });
  resolveShells!({ data: [shell('current', 200)] });
  await pending; await flush();
  expect(state.shells).toEqual([]);
  expect(state.running.size).toBe(0);
  expect(state.runStartedAt.size).toBe(0);
});

test('detached OpenCode calls survive a new turn without marking the session busy', async () => {
  let state = emptySessionWork;
  const info = { id: 'sh_1', status: 'running', time: { started: 10 }, metadata: { sessionID: 'parent', background: true } };
  const tool = { ...info, metadata: { ...info.metadata, callID: 'call_1' }, command: 'bun dev' };
  const request = vi.fn(async (path: string) => {
    if (path === '/api/session/active') return { data: {} };
    if (path === '/api/debug/location') return [{ directory: '/a b' }];
    if (path.startsWith('/api/session/parent/message')) return { data: [{ type: 'user', time: { created: 20 } }] };
    if (path === '/api/shell/sh_1?location%5Bdirectory%5D=%2Fa%20b') return { data: tool };
    return { data: [tool, { ...info, id: 'manual' }] };
  });
  const owner = createSessionWork({ current: () => true, request, publish: next => { state = next; } });
  try {
    owner.event({ key: 'global', type: 'shell.created', directory: '/a b', body: { info } });
    await flush();
    expect(state.shells.map(s => s.command)).toEqual(['bun dev']);
    await owner.refresh();
    await flush();
    expect(state.shells.map(s => s.id)).toEqual(['sh_1']);
    expect(state.running.size).toBe(0);
    owner.event({ key: 'global', type: 'shell.deleted', directory: '/a b', body: { id: 'sh_1' } });
    await flush();
    expect(state.shells).toEqual([]);
  } finally { owner.dispose(); }
});

test('only current execution starts contribute timing to their family', async () => {
  let state = emptySessionWork;
  const owner = createSessionWork({ current: () => true, request: async () => [], publish: next => { state = next; } });
  owner.setCatalog([
    { id: 'parent', title: 'Parent', directory: '/project' },
    { id: 'child', title: 'Child', directory: '/project', parentID: 'parent' },
  ]);
  const event = (type: string, sessionID: string, created: number) => owner.event({ key: 'global', type, created, directory: '/project', body: { sessionID } });
  event('session.execution.started', 'parent', 100);
  event('session.execution.started', 'child', 200);
  event('session.retry.scheduled', 'child', 300);
  await flush();
  expect(state.runStartedAt.get('parent')).toBe(100);
  event('session.execution.succeeded', 'parent', 400);
  await flush();
  expect(state.runStartedAt.get('parent')).toBe(200);
  event('session.execution.succeeded', 'child', 500);
  event('session.execution.started', 'child', 600);
  event('session.execution.succeeded', 'child', 500);
  await flush();
  expect(state.runStartedAt.get('parent')).toBe(600);
});

test('an older busy frame cannot restore running after a newer completion', async () => {
  let state = emptySessionWork;
  const owner = createSessionWork({ current: () => true, request: async () => [], publish: next => { state = next; } });
  owner.setCatalog([{ id: 'root', title: 'Root', directory: '/project' }]);
  owner.event({ key: 'global', type: 'session.execution.succeeded', directory: '/project', created: 200, body: { sessionID: 'root' } });
  await flush();
  owner.event({ key: 'global', type: 'session.status', directory: '/project', created: 100, body: { sessionID: 'root', status: 'busy' } });
  await flush();
  expect(state.running.has('root')).toBe(false);
});

test('an index change repairs a missed first start, coalesces bursts and returns to idle', async () => {
  vi.useFakeTimers();
  try {
    let state = emptySessionWork;
    const active = vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce({ root: { type: 'running' } }).mockResolvedValue({});
    const owner = createSessionWork({ current: () => true, request: async path => path === '/api/session/active' ? active() : [], publish: next => { state = next; } });
    owner.setCatalog([{ id: 'root', title: 'Root', directory: '/project' }]);
    owner.enableLiveEvents(); await owner.refresh();
    const changed = () => owner.event({ key: 'global', type: 'yuri:session-index-changed', directory: '', body: {} });
    for (let i = 0; i < 100; i++) changed();
    await vi.advanceTimersByTimeAsync(800);
    expect(state.running.has('root')).toBe(true);
    expect(active).toHaveBeenCalledTimes(2);
    changed();
    await vi.advanceTimersByTimeAsync(3000);
    expect(state.running.size).toBe(0);
    await vi.advanceTimersByTimeAsync(60000);
    expect(active).toHaveBeenCalledTimes(3);
    changed(); owner.dispose();
    await vi.advanceTimersByTimeAsync(3000);
    expect(active).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

test('a failed first work check recovers a missed start without another tip or an idle poll loop', async () => {
  vi.useFakeTimers();
  const active = vi.fn().mockResolvedValueOnce({})
    .mockRejectedValueOnce(Object.assign(new Error('Temporary outage'), { status: 503 }))
    .mockResolvedValueOnce({ root: { type: 'running' } })
    .mockRejectedValue(new Error('Offline'));
  let state = emptySessionWork;
  const owner = createSessionWork({ current: () => true, request: async path => path === '/api/session/active' ? active() : [], publish: next => { state = next; } });
  try {
    owner.setCatalog([{ id: 'root', title: 'Root', directory: '/project' }]);
    await owner.refresh();
    const hint = () => owner.event({ key: 'global', type: 'yuri:session-index-changed', directory: '', body: {} });
    hint(); await vi.advanceTimersByTimeAsync(800);
    expect(active).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(state.running.has('root')).toBe(true);
    owner.event({ key: 'global', type: 'session.execution.succeeded', directory: '/project', body: { sessionID: 'root' } });
    hint(); await vi.advanceTimersByTimeAsync(60_000);
    expect(state.running.size).toBe(0);
    expect(active).toHaveBeenCalledTimes(6);
    hint(); await vi.advanceTimersByTimeAsync(800);
    owner.dispose(); await vi.advanceTimersByTimeAsync(30_000);
    expect(active).toHaveBeenCalledTimes(7);
  } finally { owner.dispose(); vi.useRealTimers(); }
});

test('index hints during a slow active read keep one follow-up without starving the current snapshot', async () => {
  vi.useFakeTimers();
  try {
    let state = emptySessionWork, complete!: (value: unknown) => void;
    const active = vi.fn().mockImplementationOnce(() => new Promise(resolve => { complete = resolve; })).mockResolvedValue({});
    const owner = createSessionWork({ current: () => true, request: async path => path === '/api/session/active' ? active() : [], publish: next => { state = next; } });
    owner.setCatalog([{ id: 'root', title: 'Root', directory: '/project' }]);
    const startup = owner.refresh();
    owner.event({ key: 'global', type: 'yuri:session-index-changed', directory: '', body: {} });
    await vi.advanceTimersByTimeAsync(1000);
    complete({ root: { type: 'running' } }); await startup; await flush();
    expect(state.running.has('root')).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(active).toHaveBeenCalledTimes(2);
    expect(state.running.size).toBe(0);
    owner.dispose();
  } finally { vi.useRealTimers(); }
});

test('known work recovers a lost completion without polling idle or expired Hosts', async () => {
  vi.useFakeTimers();
  try {
    let state = emptySessionWork, current = true;
    let active: unknown = { data: {} };
    const readActive = vi.fn(async () => {
      if (active instanceof Error) throw active;
      return active;
    });
    const owner = createSessionWork({ current: () => current, request: async path => path === '/api/session/active' ? readActive() : [], publish: next => { state = next; } });
    owner.setCatalog([{ id: 'root', title: 'Root', directory: '/project' }]);
    owner.enableLiveEvents(); await owner.refresh(); await vi.advanceTimersByTimeAsync(30_000);
    expect(readActive).toHaveBeenCalledTimes(1);

    owner.event({ key: 'global', type: 'session.execution.started', directory: '/project', body: { sessionID: 'root' } });
    active = new Error('Host temporarily unavailable');
    await vi.advanceTimersByTimeAsync(16_000);
    expect(readActive).toHaveBeenCalledTimes(2);
    expect(state.running.has('root')).toBe(true);

    active = { data: {} };
    await vi.advanceTimersByTimeAsync(15_000);
    expect(state.running.has('root')).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(readActive).toHaveBeenCalledTimes(3);

    owner.event({ key: 'global', type: 'session.execution.started', directory: '/project', body: { sessionID: 'root' } });
    await vi.advanceTimersByTimeAsync(1); current = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(readActive).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

test('updates session work identity directory when session.moved arrives', async () => {
  vi.useFakeTimers();
  try {
    let state = emptySessionWork;
    const owner = createSessionWork({
      current: () => true,
      request: vi.fn(async () => ({ data: [] })),
      publish: next => { state = next; },
    });
    owner.setCatalog([{ id: 'ses_move', title: 'Move me', directory: '/repo/main' }]);
    owner.event({
      key: 'global',
      type: 'session.moved',
      directory: '/repo/main',
      body: { sessionID: 'ses_move', location: { directory: '/worktrees/feat' } },
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(state.identities.get('ses_move')).toMatchObject({ id: 'ses_move', title: 'Move me', directory: '/worktrees/feat' });
  } finally { vi.useRealTimers(); }
});

test('session.updated with null parentID or empty title preserves child ancestry and catalog children sync into identities', async () => {
  let state = emptySessionWork;
  const owner = createSessionWork({ current: () => true, request: async () => ({ data: {} }), publish: next => { state = next; } });
  owner.setCatalog([
    { id: 'parent', title: 'Parent', directory: '/project' },
    { id: 'catalog_child', title: 'Catalog Child', directory: '/project', parentID: 'parent' },
  ]);
  await flush();
  expect(state.identities.get('catalog_child')).toEqual({ id: 'catalog_child', title: 'Catalog Child', directory: '/project', parentID: 'parent' });

  owner.event({ key: 'global', type: 'session.created', directory: '/project', body: { info: { id: 'live_child', parentID: 'parent', title: 'Initial Title', directory: '/project' } } });
  owner.event({ key: 'global', type: 'session.execution.started', directory: '/project', body: { sessionID: 'live_child' } });
  await flush();
  expect(state.identities.get('live_child')?.parentID).toBe('parent');
  expect(state.running.has('parent')).toBe(true);

  // Sparse update without parentID/title (or null parentID) must never erase parent ancestry.
  owner.event({ key: 'global', type: 'session.updated', directory: '/project', body: { info: { id: 'live_child', parentID: null, title: '', directory: '/project' } } });
  await flush();
  expect(state.identities.get('live_child')).toEqual({ id: 'live_child', title: 'Initial Title', directory: '/project', parentID: 'parent' });
  expect(state.running.has('parent')).toBe(true);

  owner.event({ key: 'global', type: 'session.updated', directory: '/project', body: { info: { id: 'live_child', parentID: null, title: 'Renamed Title', directory: '/project' } } });
  await flush();
  expect(state.identities.get('live_child')).toEqual({ id: 'live_child', title: 'Renamed Title', directory: '/project', parentID: 'parent' });
});
