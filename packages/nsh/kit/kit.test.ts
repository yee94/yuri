import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestNshRuntime } from './test-signals';

const hoisted = vi.hoisted(() => {
  return {
    rt: null as ReturnType<typeof createTestNshRuntime> | null,
    connection: null as any,
    runtimeScope: null as any,
    epochVal: null as any,
    ready: null as any,
    requestImpl: vi.fn(async (_path: string, _method?: string, _body?: unknown) => ({ ok: true }) as unknown),
    confirmImpl: vi.fn(async () => ({ action: 'discard' })),
  };
});

vi.mock('nsh', () => ({
  signal: (...args: unknown[]) => (hoisted.rt!.signal as any)(...args),
  computed: (...args: unknown[]) => (hoisted.rt!.computed as any)(...args),
  effect: (...args: unknown[]) => (hoisted.rt!.effect as any)(...args),
  batch: (...args: unknown[]) => (hoisted.rt!.batch as any)(...args),
  untracked: (...args: unknown[]) => (hoisted.rt!.untracked as any)(...args),
  cleanup: (...args: unknown[]) => (hoisted.rt!.cleanup as any)(...args),
  lifecycle: () => hoisted.rt!.lifecycle(),
  host: {
    on: (...args: unknown[]) => (hoisted.rt!.host.on as any)(...args),
  },
  Storage: {
    getItem: (key: string) => hoisted.rt!.Storage.getItem(key),
    setItem: (key: string, value: string) => hoisted.rt!.Storage.setItem(key, value),
    removeItem: (key: string) => hoisted.rt!.Storage.removeItem(key),
  },
}));

vi.mock('../state', () => ({
  app: {
    connection: () => hoisted.connection(),
    runtimeScope: () => hoisted.runtimeScope(),
  },
  epoch: () => hoisted.epochVal(),
  captureHostOperation: () => {
    const scope = hoisted.runtimeScope();
    const gen = hoisted.epochVal();
    const current = () => hoisted.ready() && hoisted.epochVal() === gen && hoisted.runtimeScope()?.lease === scope?.lease;
    return {
      scope,
      generation: gen,
      current,
      request: (path: string, method?: string, body?: unknown) => hoisted.requestImpl(path, method, body),
    };
  },
}));

vi.mock('../confirm-dialog', () => ({
  showNativeConfirm: (...args: unknown[]) => (hoisted.confirmImpl as any)(...args),
}));

vi.mock('../runtime', () => ({
  observeRemoteEvents: vi.fn(() => () => {}),
}));

import {
  createDebouncedCallback,
  createDebouncedSignal,
  createForm,
  createInfiniteQuery,
  createInterval,
  createKeySet,
  createMutation,
  createQuery,
  createQueryClient,
  createRuntimeEvent,
  createScopeLane,
  createStorageSignal,
  createStore,
  createTimeout,
  queryKeyMatches,
} from './index';

describe('nsh/kit Solid-style primitives', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    const rt = createTestNshRuntime();
    hoisted.rt = rt;
    hoisted.connection = rt.signal({ id: 'host-1', url: 'http://localhost', authorizationID: 'auth-1' });
    hoisted.runtimeScope = rt.signal({ hostID: 'host-1', lease: 'lease-1' });
    hoisted.epochVal = rt.signal(1);
    hoisted.ready = rt.signal(true);
    hoisted.requestImpl.mockReset();
    hoisted.confirmImpl.mockReset();
    hoisted.confirmImpl.mockResolvedValue({ action: 'discard' });
  });

  afterEach(() => {
    hoisted.rt?.disposeAll();
    vi.useRealTimers();
  });

  it('createStore tracks fields fine-grained and skips unchanged updates in batch', () => {
    const [state, setState] = createStore({ count: 0, label: 'a', active: false });
    let countRuns = 0;
    let labelRuns = 0;
    hoisted.rt!.effect(() => { state.count(); countRuns++; });
    hoisted.rt!.effect(() => { state.label(); labelRuns++; });
    expect(countRuns).toBe(1);
    expect(labelRuns).toBe(1);

    setState('count', 1);
    expect(countRuns).toBe(2);
    expect(labelRuns).toBe(1);

    setState({ count: 1, label: 'b' });
    expect(countRuns).toBe(2);
    expect(labelRuns).toBe(2);

    setState.reset();
    expect(state.count()).toBe(0);
    expect(state.label()).toBe('a');
    expect(setState.peek()).toEqual({ count: 0, label: 'a', active: false });
  });

  it('createKeySet isolates reactivity per key', () => {
    const set = createKeySet<string>();
    let aRuns = 0;
    let bRuns = 0;
    hoisted.rt!.effect(() => { set.has('a'); aRuns++; });
    hoisted.rt!.effect(() => { set.has('b'); bRuns++; });

    set.add('a');
    expect(set.has('a')).toBe(true);
    expect(aRuns).toBe(2);
    expect(bRuns).toBe(1);

    set.toggle('a');
    expect(set.has('a')).toBe(false);
    expect(aRuns).toBe(3);
    expect(bRuns).toBe(1);
  });

  it('renews the file lane on a remote generation change without retiring the display', async () => {
    const generation = hoisted.rt!.signal('g1');
    const lane = createScopeLane({ get remote() {
      return { hubId: 'hub', hostId: 'peer', instanceId: 'instance', scopeGeneration: generation() };
    } });
    const first = lane.capture();
    generation.set('g2');
    expect(first.signal.aborted).toBe(true);
    await expect(first.request('/api/fs/read')).rejects.toThrow('page_operation_stale');
    expect(lane.displayCurrent()).toBe(true);
    expect(lane.capture().remote?.scopeGeneration).toBe('g2');
  });

  it('createScopeLane aborts signal on retire and blocks stale requests', async () => {
    const active = hoisted.rt!.signal(true);
    const scope = createScopeLane({ active });
    const lane1 = scope.lane();
    expect(lane1).not.toBeNull();
    expect(lane1!.signal.aborted).toBe(false);

    active.set(false);
    expect(scope.lane()).toBeNull();
    expect(lane1!.signal.aborted).toBe(true);
    await expect(lane1!.request('/api/test')).rejects.toThrow('page_operation_stale');

    // Re-activating admits a new lane on same host
    active.set(true);
    expect(scope.lane()).not.toBeNull();
    expect(scope.displayCurrent()).toBe(true);

    // Switching host retires displayCurrent permanently
    hoisted.connection.set({ id: 'host-2', url: 'http://other', authorizationID: 'auth-2' });
    expect(scope.displayCurrent()).toBe(false);
    expect(scope.lane()).toBeNull();
  });

  it('createQuery deduplicates, caches by staleTime, invalidates by prefix, and reacts to runtime events', async () => {
    const client = createQueryClient({ now: () => Date.now() });
    let calls = 0;
    hoisted.requestImpl.mockImplementation(async () => ({ items: [++calls] }));

    const q = createQuery<{ items: number[] }>({
      key: () => ['bots', 'list'],
      queryFn: ({ request }) => request('/api/bots') as Promise<{ items: number[] }>,
      staleTime: 10_000,
      invalidateOn: { events: ['assistants-changed'], debounceMs: 120 },
      client,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    expect(q.data()).toEqual({ items: [1] });
    expect(q.isReady()).toBe(true);

    // Fresh within staleTime -> no refetch when force=false
    await q.refetch(false);
    expect(calls).toBe(1);

    // Runtime event triggers debounced invalidation and refetch
    hoisted.rt!.host.emit('runtime.event', {
      expectedHost: { hostID: 'host-1', lease: 'lease-1' },
      key: 'global',
      data: JSON.stringify({ type: 'assistants-changed' }),
    });
    hoisted.rt!.host.emit('runtime.event', {
      expectedHost: { hostID: 'host-1', lease: 'lease-1' },
      key: 'global',
      data: JSON.stringify({ type: 'assistants-changed' }),
    });
    await vi.advanceTimersByTimeAsync(120);
    expect(calls).toBe(2);
    expect(q.data()).toEqual({ items: [2] });

    // Prefix matching check
    expect(queryKeyMatches(['scope', 'bots', 'list'], ['scope', 'bots'])).toBe(true);
    expect(queryKeyMatches(['scope', 'tasks'], ['scope', 'bots'])).toBe(false);
  });

  it('createInfiniteQuery supports cursor pagination with deduplication', async () => {
    hoisted.requestImpl
      .mockResolvedValueOnce({ items: [{ id: '1' }, { id: '2' }], next: 'c2' })
      .mockResolvedValueOnce({ items: [{ id: '2' }, { id: '3' }], next: null });

    const pager = createInfiniteQuery<{ id: string }>({
      key: () => ['archive', 'list'],
      dedupeBy: item => item.id,
      queryFn: async ({ request, cursor }) => {
        const res = (await request(`/api/archive?cursor=${cursor ?? ''}`)) as any;
        return { items: res.items, nextCursor: res.next };
      },
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(pager.items()).toEqual([{ id: '1' }, { id: '2' }]);
    expect(pager.hasNextPage()).toBe(true);

    await pager.fetchNextPage();
    expect(pager.items()).toEqual([{ id: '1' }, { id: '2' }, { id: '3' }]);
    expect(pager.hasNextPage()).toBe(false);
  });

  it('createMutation locks per key, rolls back on error, and invalidates queries on success', async () => {
    const client = createQueryClient({ now: () => Date.now() });
    let listLoads = 0;
    hoisted.requestImpl.mockImplementation(async (path: string, method?: string) => {
      if (method === 'POST') return { saved: true };
      return { version: ++listLoads };
    });

    const lane = createScopeLane();
    const list = createQuery<{ version: number }>({
      key: () => ['profiles'],
      lane,
      client,
      queryFn: ({ request }) => request('/api/profiles') as Promise<{ version: number }>,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(list.data()).toEqual({ version: 1 });

    const save = createMutation<{ id: string }, { saved: boolean }, number>({
      lane,
      client,
      lockKey: input => input.id,
      invalidateKeys: [['profiles']],
      successNotice: 'Saved',
      mutationFn: (input, { request }) => request(`/api/profiles/${input.id}`, 'POST') as Promise<{ saved: boolean }>,
    });

    const res = await save.mutateAsync({ id: 'p1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(res).toEqual({ saved: true });
    expect(save.notice()).toBe('Saved');
    expect(list.data()).toEqual({ version: 2 });
  });

  it('primitives: timeout, interval, debounce, storageSignal, and runtimeEvent auto-clean', async () => {
    const t = createTimeout();
    let fired = 0;
    t.schedule(() => { fired++; }, 100);
    expect(t.active()).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(fired).toBe(1);
    expect(t.active()).toBe(false);

    const active = hoisted.rt!.signal(true);
    let ticks = 0;
    createInterval(() => { ticks++; }, 50, { active });
    await vi.advanceTimersByTimeAsync(110);
    expect(ticks).toBe(2);
    active.set(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(ticks).toBe(2);

    const src = hoisted.rt!.signal('a');
    const debounced = createDebouncedSignal(src, 80);
    src.set('ab');
    src.set('abc');
    expect(debounced()).toBe('a');
    await vi.advanceTimersByTimeAsync(80);
    expect(debounced()).toBe('abc');

    const cb = vi.fn();
    const deb = createDebouncedCallback(cb, 50);
    deb.run(1);
    deb.run(2);
    deb.flush();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(2);

    hoisted.rt!.Storage._map.set('pref:k', JSON.stringify({ theme: 'dark' }));
    const [stored, setStored, meta] = createStorageSignal('pref:k', { theme: 'light' }, { debounceMs: 50 });
    await vi.advanceTimersByTimeAsync(0);
    expect(meta.ready()).toBe(true);
    expect(stored()).toEqual({ theme: 'dark' });
    setStored({ theme: 'light' });
    await vi.advanceTimersByTimeAsync(50);
    expect(JSON.parse(hoisted.rt!.Storage._map.get('pref:k')!)).toEqual({ theme: 'light' });

    const received: string[] = [];
    createRuntimeEvent({ events: ['vcs.updated'], debounceMs: 0 }, events => {
      received.push(...events.map(e => e.type));
    });
    hoisted.rt!.host.emit('runtime.event', {
      expectedHost: { hostID: 'host-1', lease: 'lease-1' },
      key: 'global',
      data: JSON.stringify({ type: 'vcs.updated' }),
    });
    expect(received).toEqual(['vcs.updated']);

    // Batched `runtime.events` frames are also delivered and scope-fenced.
    hoisted.rt!.host.emit('runtime.events', {
      expectedHost: { hostID: 'host-1', lease: 'lease-1' },
      key: 'global',
      items: [JSON.stringify({ type: 'vcs.updated' }), JSON.stringify({ type: 'other.ignored' })],
    });
    expect(received).toEqual(['vcs.updated', 'vcs.updated']);

    // Stale host batches are rejected.
    hoisted.rt!.host.emit('runtime.events', {
      expectedHost: { hostID: 'host-stale', lease: 'lease-old' },
      key: 'global',
      items: [JSON.stringify({ type: 'vcs.updated' })],
    });
    expect(received).toEqual(['vcs.updated', 'vcs.updated']);
  });

  it('createForm tracks fine-grained fields, dirty state, validation, and discard confirm', async () => {
    const form = createForm(
      { name: 'Bot', enabled: true },
      {
        validate: v => (!v.name.trim() ? { name: 'Required' } : null),
        discardDialog: () => ({ title: 'Discard?', actions: [] }),
      },
    );

    expect(form.dirty()).toBe(false);
    form.setField('name', '');
    expect(form.dirty()).toBe(true);
    expect(form.validate()).toBe(false);
    expect(form.error()).toBe('Required');

    form.setField('name', 'Bot 2');
    expect(form.validate()).toBe(true);
    expect(form.changed()).toEqual({ name: 'Bot 2' });

    const onDiscard = vi.fn();
    const ok = await form.confirmDiscard(onDiscard);
    expect(ok).toBe(true);
    expect(hoisted.confirmImpl).toHaveBeenCalledTimes(1);
    expect(onDiscard).toHaveBeenCalledTimes(1);

    form.acceptBaseline();
    expect(form.dirty()).toBe(false);
  });

  it('createQuery does not join a retired lane flight or let an older flight overwrite refetch(true)', async () => {
    const client = createQueryClient({ now: () => Date.now() });
    const deferreds: Array<{ resolve: (v: unknown) => void }> = [];
    hoisted.requestImpl.mockImplementation(() => new Promise(resolve => { deferreds.push({ resolve }); }));

    const active1 = hoisted.rt!.signal(true);
    const lane1 = createScopeLane({ active: active1 });
    const q1 = createQuery<{ model: string }>({
      key: () => ['desktop-session-meta', 'ses_1', '/repo'],
      lane: lane1,
      staleTime: 0,
      client,
      queryFn: ({ request }) => request('/api/session/ses_1') as Promise<{ model: string }>,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(deferreds).toHaveLength(1);

    // Retire lane1 while its flight is still pending, then mount q2 on the same key.
    active1.set(false);
    const lane2 = createScopeLane();
    const q2 = createQuery<{ model: string }>({
      key: () => ['desktop-session-meta', 'ses_1', '/repo'],
      lane: lane2,
      staleTime: 0,
      client,
      queryFn: ({ request }) => request('/api/session/ses_1') as Promise<{ model: string }>,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(deferreds).toHaveLength(2);

    // Force a post-mutation refetch while flight #2 is still pending.
    const forced = q2.refetch(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(deferreds).toHaveLength(3);

    // Resolving the retired lane's aborted flight must never populate the cache.
    deferreds[0]!.resolve({ model: 'aborted-stale' });
    await vi.advanceTimersByTimeAsync(0);
    expect(q1.data()).toBeUndefined();
    expect(q2.data()).toBeUndefined();

    // Resolve newest flight (#3) first, then resolve older flight (#2).
    deferreds[2]!.resolve({ model: 'gemini-4-neon' });
    await forced;
    expect(q2.data()).toEqual({ model: 'gemini-4-neon' });

    deferreds[1]!.resolve({ model: 'older-stale' });
    await vi.advanceTimersByTimeAsync(0);

    expect(q1.data()).toEqual({ model: 'gemini-4-neon' });
    expect(q2.data()).toEqual({ model: 'gemini-4-neon' });
  });

  it('createQuery supports match-only invalidateOn subscriptions', async () => {
    const client = createQueryClient({ now: () => Date.now() });
    let calls = 0;
    hoisted.requestImpl.mockImplementation(async () => ({ model: `m${++calls}` }));

    const q = createQuery<{ model: string }>({
      key: () => ['desktop-session-meta', 'ses_evt', '/repo'],
      staleTime: 0,
      client,
      invalidateOn: {
        key: 'any',
        debounceMs: 60,
        match: ev => ev.type === 'session.updated' && (ev.body.info as { id?: string } | undefined)?.id === 'ses_evt',
      },
      queryFn: ({ request }) => request('/api/session/ses_evt') as Promise<{ model: string }>,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(q.data()).toEqual({ model: 'm1' });

    // Unrelated session update should not refetch.
    hoisted.rt!.host.emit('runtime.event', {
      expectedHost: { hostID: 'host-1', lease: 'lease-1' },
      key: 'global',
      data: JSON.stringify({ type: 'session.updated', properties: { info: { id: 'ses_other' } } }),
    });
    await vi.advanceTimersByTimeAsync(80);
    expect(calls).toBe(1);

    // Matching session update refreshes data.
    hoisted.rt!.host.emit('runtime.event', {
      expectedHost: { hostID: 'host-1', lease: 'lease-1' },
      key: 'global',
      data: JSON.stringify({ type: 'session.updated', properties: { info: { id: 'ses_evt' } } }),
    });
    await vi.advanceTimersByTimeAsync(80);
    expect(calls).toBe(2);
    expect(q.data()).toEqual({ model: 'm2' });
  });
});
