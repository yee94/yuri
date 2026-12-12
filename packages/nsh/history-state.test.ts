import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureIssuedStream, issuedStream, resetIssuedStreams } from './tests/session-stream-fixture';
import { createNativeHistoryScroll } from './history-scroll';

const h = vi.hoisted(() => ({ call: vi.fn(), authorizationID: undefined as string | undefined, busy: false, historyWrites: 0, storage: new Map<string, string>(), cleanups: [] as Array<() => void>, disposers: [] as Array<() => void>, listeners: new Map<string, Set<(value: unknown) => void>>() }));
vi.mock('nsh', () => ({
  signal: <T>(value: T) => Object.assign(() => value, { set: (next: T) => { value = next; } }),
  batch: (work: () => void) => work(), untracked: <T>(work: () => T) => work(), lifecycle: () => 'active',
  cleanup: (work: () => void) => h.cleanups.push(work), effect: (work: () => unknown) => { const stop = work(); if (typeof stop === 'function') h.disposers.push(stop as () => void); },
  Storage: { getItem: async (key: string) => h.storage.get(key) ?? null, setItem: async (key: string, value: string) => { if (key.startsWith('nsh:history-cache:')) h.historyWrites++; h.storage.set(key, value); }, removeItem: async (key: string) => { h.storage.delete(key); } },
  host: { available: () => true, call: h.call, on: (name: string, listener: (value: unknown) => void) => { const entries = h.listeners.get(name) ?? new Set(); entries.add(listener); h.listeners.set(name, entries); return () => { entries.delete(listener); }; } },
}));
const target = { kind: 'session' as const, id: 'history-scope', title: 'History fixture', directory: '/fixture' };
const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
const token = 'opaque:/+?=& next';
const rows = (start: number, count = 20) => Array.from({ length: count }, (_, i) => ({ id: `row-${start + i}`, type: 'user', text: `Body ${start + i}` }));
const page = (start: number, next: string | null = token, count = 20) => ({ data: rows(start, count).reverse(), cursor: { next } });
const sized = (url: URL, prefix: string, type: string) => Array.from({ length: Number(url.searchParams.get('limit')) }, (_, i) => ({ id: `${prefix}-${i}`, type, text: `${prefix} ${i}` }));
const reply = (id: string, text = 'Short reply') => ({ id, type: 'assistant', parts: [{ type: 'text', text }] });
const toolStep = (id: string) => ({ id, type: 'assistant', parts: [{ type: 'tool', name: 'read' }] });
const turn = (number: number) => [...rows(number, 1), reply(`reply-${number}`)];
const window = (chronological: unknown[], next: string | null) => ({ data: [...chronological].reverse(), cursor: { next } });
const shortOpening = (next: string | null = token) => window([...Array.from({ length: 18 }, (_, index) => toolStep(`prior-${index}`)), ...turn(100)], next);
let read: (url: URL) => unknown;
const requests = () => h.call.mock.calls.filter(([name, input]) => name === 'runtime.request' && input.path.includes('/message?')).map(([, input]) => new URL(input.path, 'https://fixture.example'));
beforeEach(() => {
  resetIssuedStreams(h.call);
  vi.resetModules(); vi.useFakeTimers(); h.cleanups = []; h.disposers = []; h.listeners.clear(); h.storage.clear(); h.authorizationID = undefined; h.busy = false; h.historyWrites = 0;
  read = url => url.searchParams.has('cursor') ? page(0, null) : page(20);
  h.call.mockReset().mockImplementation(async (name, input) => {
    if (name === 'runtime.stream') captureIssuedStream(h.call, input);
    if (name === 'connection.list') return { selected: 'fixture', runtimeScope: { hostID: 'fixture', lease: 'fixture-lease' }, connections: [{ id: 'fixture', label: 'Fixture', url: 'https://fixture.example', ...(h.authorizationID ? { authorizationID: h.authorizationID } : {}) }] };
    if (name !== 'runtime.request') return true;
    const path = input.path as string;
    const body = path.includes('/message?') ? await read(new URL(path, 'https://fixture.example'))
      : path.startsWith('/api/session/history-scope?') ? { id: target.id }
      : path === '/api/session/active' && h.busy ? { [target.id]: { type: 'running' } }
      : path === '/api/session/active' ? {} : [];
    return { status: 200, body };
  });
});
afterEach(() => { h.disposers.forEach(stop => stop()); h.cleanups.forEach(stop => stop()); vi.useRealTimers(); });
async function open(loadLatestUser = false, beforeOlderHistoryCommit?: () => Promise<void> | undefined) { const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target, { loadLatestUser, beforeOlderHistoryCommit }); await flush(); return { state, chat }; }

it('deduplicates turn changes only within the same remote target and authorization generation', async () => {
  const { state } = await open();
  const remote = { hubId: 'hub', hostId: 'remote', instanceId: 'instance', scopeGeneration: 'first' };
  const first = { ...target, remote };
  const renewed = { ...target, remote: { ...remote, scopeGeneration: 'second' } };
  const otherHost = { ...target, remote: { ...remote, hostId: 'other' } };
  const gate = deferred<{ path: string }[]>();
  const read = vi.fn(() => gate.promise);
  const firstRead = state.loadTurnChanges(first, 'turn', read);
  const duplicate = state.loadTurnChanges(first, 'turn', read);

  await state.loadTurnChanges(renewed, 'turn', async () => [{ path: 'renewed.txt' }]);
  await state.loadTurnChanges(otherHost, 'turn', async () => [{ path: 'other.txt' }]);
  await state.loadTurnChanges(target, 'turn', async () => [{ path: 'local.txt' }]);
  gate.resolve([{ path: 'remote.txt' }]);
  await Promise.all([firstRead, duplicate]);

  expect(read).toHaveBeenCalledTimes(1);
  expect(state.cachedTurnChanges(first, 'turn')).toEqual([{ path: 'remote.txt' }]);
  expect(state.cachedTurnChanges(renewed, 'turn')).toEqual([{ path: 'renewed.txt' }]);
  expect(state.cachedTurnChanges(otherHost, 'turn')).toEqual([{ path: 'other.txt' }]);
  expect(state.cachedTurnChanges(target, 'turn')).toEqual([{ path: 'local.txt' }]);
});

it('searches serially for an authored user across a cursor-only page and releases at the window budget', async () => {
  const assistantPage = (start: number, next: string) => ({ data: rows(start).reverse().map(row => ({ ...row, type: 'assistant' })), cursor: { next } });
  read = url => {
    switch (url.searchParams.get('cursor')) {
      case null: return assistantPage(60, token);
      case token: return { data: sized(url, 'system', 'system'), cursor: { next: 'assistant-only' } };
      case 'assistant-only': return { data: sized(url, 'step', 'assistant'), cursor: { next: 'user-page' } };
      case 'user-page': return { data: [...sized(url, 'tail', 'assistant').slice(1), rows(0)[0]], cursor: { next: 'unneeded' } };
      default: throw new Error('Unexpected page after authored message');
    }
  };
  const { chat } = await open(true);
  await flush();
  // The search for the latest authored turn widens each automatic page, capped at the Host scan width.
  expect(requests().map(url => [url.searchParams.get('cursor'), url.searchParams.get('limit')])).toEqual([[null, '20'], [token, '40'], ['assistant-only', '80'], ['user-page', '100']]);
  expect(chat.visibleMessages().find(row => row.role === 'user')?.id).toBe('row-0');
  expect(chat.more()).toBe(true);
  expect(chat.initialHistoryPending()).toBe(false);
  // Reader-driven paging after the search keeps the ordinary page width.
  read = url => url.searchParams.get('cursor') === 'unneeded' ? page(500, null) : (() => { throw new Error('Unexpected page'); })();
  await chat.loadOlder(); await flush();
  expect(requests().at(-1)?.searchParams.get('limit')).toBe('20');
});

it('keeps a short cold opening pending until the earlier clipped turn can be shown whole', async () => {
  const context = deferred<unknown>();
  read = url => url.searchParams.has('cursor') ? context.promise : shortOpening();
  const { chat } = await open(true);
  expect(chat.messages()[0]?.id).toBe('prior-0');
  expect(chat.presentedMessages().map(row => row.id)).toEqual(['row-100', 'reply-100']);
  expect(chat.initialHistoryPending()).toBe(true);
  expect(requests().map(url => url.searchParams.get('limit'))).toEqual(['20', '40']);
  context.resolve(window([...turn(0), ...sized(requests().at(-1)!, 'prior-step', 'assistant').slice(3), rows(50, 1)[0]], 'earlier'));
  await flush();
  expect(chat.presentedMessages()[0]?.id).toBe('row-0');
  expect(chat.presentedMessages().filter(row => row.role === 'user').map(row => row.id)).toEqual(['row-0', 'row-50', 'row-100']);
  expect(chat.initialHistoryPending()).toBe(false);
  expect(chat.more()).toBe(true);
  expect(requests()).toHaveLength(2);
});

it('shows an authoritative first page that already starts at an authored user while the opening fill continues', async () => {
  const context = deferred<unknown>();
  read = url => url.searchParams.has('cursor') ? context.promise : shortOpening();
  const { chat } = await open(true);
  expect(chat.messagesResolved()).toBe(true);
  expect(chat.initialHistoryPending()).toBe(true);
  // The reader sees the newest turn now; the fill keeps paging above it instead of holding the transcript back.
  expect(chat.historyDisplayable()).toBe(true);
  expect(chat.presentedMessages().map(row => row.id)).toEqual(['row-100', 'reply-100']);
});

it('keeps a first page without an authored user hidden until the opening fill finds one', async () => {
  const context = deferred<unknown>();
  read = url => url.searchParams.has('cursor') ? context.promise : { data: Array.from({ length: 20 }, (_, index) => toolStep(`step-${index}`)).reverse(), cursor: { next: token } };
  const { chat } = await open(true);
  expect(chat.messagesResolved()).toBe(true);
  expect(chat.initialHistoryPending()).toBe(true);
  expect(chat.historyDisplayable()).toBe(false);
  context.resolve(window([rows(0, 1)[0], ...Array.from({ length: 18 }, (_, index) => toolStep(`prior-${index}`))], null)); await flush();
  expect(chat.initialHistoryPending()).toBe(false);
  expect(chat.historyDisplayable()).toBe(true);
});

it('stops after the newest page when one turn already has enough visible CJK body text', async () => {
  read = url => {
    if (url.searchParams.has('cursor')) throw new Error('Unexpected older read');
    return window([...Array.from({ length: 18 }, (_, index) => toolStep(`prior-${index}`)), rows(100, 1)[0], reply('long', '长篇正文'.repeat(110))], token);
  };
  const { chat } = await open(true);
  expect(chat.presentedMessages().map(row => row.id)).toEqual(['row-100', 'long']);
  expect(chat.more()).toBe(true);
  expect(chat.initialHistoryPending()).toBe(false);
  expect(requests()).toHaveLength(1);
});

it('presents a short authoritative conversation immediately when its cursor is exhausted', async () => {
  read = () => window(turn(100), null);
  const { chat } = await open(true);
  expect(chat.presentedMessages().map(row => row.id)).toEqual(['row-100', 'reply-100']);
  expect(chat.initialHistoryPending()).toBe(false);
  expect(chat.more()).toBe(false);
  expect(requests()).toHaveLength(1);
});

it('bypasses the opening wait and automatic reads when a route disables the context fill', async () => {
  const newest = deferred<unknown>();
  read = () => newest.promise;
  const state = await import('./state'); await state.loadConnections();
  const chat = state.createChat(target, { loadLatestUser: true, disableInitialContextFill: true });
  expect(chat.initialHistoryPending()).toBe(false);
  newest.resolve(shortOpening()); await flush();
  expect(chat.initialHistoryPending()).toBe(false);
  expect(chat.more()).toBe(true);
  expect(requests()).toHaveLength(1);
});

it('does not count folded tools and their preceding text as a screenful or spend more than three context requests', async () => {
  read = url => {
    const cursor = url.searchParams.get('cursor');
    const width = Number(url.searchParams.get('limit'));
    if (!cursor) return window([rows(100, 1)[0], reply('folded-text', 'Activity justification '.repeat(100)),
      ...Array.from({ length: 17 }, (_, index) => toolStep(`latest-${index}`)), reply('final')], token);
    const tools = Array.from({ length: width }, (_, index) => toolStep(`${cursor}-${index}`));
    if (cursor === token) return window(tools, 'prior-user');
    if (cursor === 'prior-user') return window([...tools.slice(2), ...turn(0)], 'prior-tools');
    if (cursor === 'prior-tools') return window(tools, 'unused');
    throw new Error('Exceeded opening request budget');
  };
  const { chat } = await open(true);
  expect(requests().map(url => [url.searchParams.get('cursor'), url.searchParams.get('limit')])).toEqual([
    [null, '20'], [token, '40'], ['prior-user', '80'], ['prior-tools', '100'],
  ]);
  expect(chat.presentedMessages()[0]?.id).toBe('row-0');
  expect(chat.more()).toBe(true);
  expect(chat.initialHistoryPending()).toBe(false);
  expect(chat.historyError()).toBe('');
});

it('releases the short opening when the second context request fails and retries its unchanged cursor', async () => {
  const beforeOlderHistoryCommit = vi.fn(async () => {});
  let fail = true;
  read = url => {
    const cursor = url.searchParams.get('cursor');
    if (!cursor) return shortOpening();
    if (cursor === token) return window(sized(url, 'previous', 'assistant').map(row => toolStep(row.id)), 'retry');
    if (cursor === 'retry' && fail) throw new Error('Context unavailable');
    if (cursor === 'retry') return window(turn(0), null);
    throw new Error('Unexpected cursor');
  };
  const { chat } = await open(true, beforeOlderHistoryCommit);
  expect(chat.initialHistoryPending()).toBe(false);
  expect(chat.presentedMessages().map(row => row.id)).toEqual(['row-100', 'reply-100']);
  expect(chat.more()).toBe(true);
  expect(chat.historyError()).toBe('Context unavailable');
  expect(chat.messageReadError()).toBe('Context unavailable');
  expect(beforeOlderHistoryCommit).toHaveBeenCalledTimes(1);
  fail = false;
  await chat.loadOlder();
  expect(requests().at(-1)?.searchParams.get('cursor')).toBe('retry');
  expect(requests().at(-1)?.searchParams.get('limit')).toBe('20');
  expect(chat.presentedMessages()[0]?.id).toBe('row-0');
  expect(chat.more()).toBe(false);
  expect(chat.historyError()).toBe('');
  expect(chat.messageReadError()).toBe('');
});

it('releases a short context after 1200ms and merges the late page through the existing anchor', async () => {
  const context = deferred<unknown>(), rest = deferred<void>();
  const anchor = vi.fn(), beforeOlderHistoryCommit = vi.fn(async () => { await rest.promise; return anchor; });
  read = url => url.searchParams.has('cursor') ? context.promise : shortOpening();
  const { chat } = await open(true, beforeOlderHistoryCommit);
  await vi.advanceTimersByTimeAsync(1199);
  expect(chat.initialHistoryPending()).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(chat.initialHistoryPending()).toBe(false);
  expect(chat.presentedMessages()[0]?.id).toBe('row-100');
  expect(chat.olderLoading()).toBe(true);
  context.resolve(window([...sized(requests().at(-1)!, 'previous', 'assistant').slice(2).map(row => toolStep(row.id)), ...turn(0)], 'earlier'));
  await flush();
  expect(beforeOlderHistoryCommit).toHaveBeenCalledTimes(1);
  expect(chat.presentedMessages()[0]?.id).toBe('row-100');
  rest.resolve(); await flush();
  expect(anchor).toHaveBeenCalledTimes(1);
  expect(chat.presentedMessages()[0]?.id).toBe('row-0');
  expect(chat.initialHistoryPending()).toBe(false);
  expect(chat.olderLoading()).toBe(false);
  expect(chat.more()).toBe(true);
  expect(requests()).toHaveLength(2);
});

it('loads the latest authored user while inbox initialization is still pending', async () => {
  const inbox = deferred<unknown>();
  const original = h.call.getMockImplementation()!;
  h.call.mockImplementation((name, input) => name === 'runtime.request' && /\/inbox(?:\?|$)/.test(input.path)
    ? inbox.promise : original(name, input));
  read = url => url.searchParams.has('cursor') ? page(0, null)
    : { data: rows(20).reverse().map(row => ({ ...row, type: 'assistant' })), cursor: { next: token } };
  const { chat } = await open(true);
  try {
    expect(requests().map(url => url.searchParams.get('cursor'))).toEqual([null, token]);
    expect(chat.visibleMessages().some(row => row.role === 'user')).toBe(true);
    expect(chat.initialHistoryPending()).toBe(false);
  } finally {
    inbox.resolve({ status: 200, body: [] }); await flush();
  }
});

it('keeps reporting an incomplete initial turn across slow status and shell-only history', async () => {
  const metadata = deferred<unknown>(), older = deferred<unknown>();
  const original = h.call.getMockImplementation()!;
  h.call.mockImplementation((name, input) => name === 'runtime.request' && input.path === '/api/session/active'
    ? metadata.promise : original(name, input));
  read = url => {
    const cursor = url.searchParams.get('cursor');
    if (!cursor) return { data: rows(40).map(row => ({ ...row, type: 'assistant' })), cursor: { next: token } };
    if (cursor === token) return { data: sized(url, 'shell', 'shell'), cursor: { next: 'authored' } };
    return older.promise;
  };
  const { chat } = await open(true);
  expect(chat.messages()).toHaveLength(60);
  expect(requests().at(-1)?.searchParams.get('cursor')).toBe('authored');
  expect(chat.initialHistoryPending()).toBe(true);
  older.resolve(page(0, null)); await flush();
  expect(chat.initialHistoryPending()).toBe(false);
  expect(chat.messages().find(row => row.projectionInfo?.nativeType === 'user')?.id).toBe('row-0');
  metadata.resolve({ status: 200, body: {} }); await flush();
});

it('keeps the displayed history and loading state until the finger-driven scroll rests', async () => {
  const older = deferred<unknown>();
  read = url => url.searchParams.has('cursor') ? older.promise : page(20);
  const afterCommit = vi.fn(() => chat.messages().length);
  const { chat } = await open(false, async () => { await scroll.waitForRest(); return afterCommit; });
  const scroll = createNativeHistoryScroll({ current: () => true, loading: chat.olderLoading, more: chat.more, error: chat.historyError, loadOlder: chat.loadOlder, loadLatest: async () => {} });
  const initial = chat.messages();
  scroll.onScrollDragStart({ offset: { x: 0, y: 600 } });
  scroll.onScroll({ offset: { x: 0, y: 20 }, size: { width: 400, height: 600 }, contentSize: { width: 400, height: 2400 } });
  older.resolve(page(0, null)); await flush();
  expect(chat.olderLoading()).toBe(true);
  expect(chat.messages()).toBe(initial);
  expect(chat.more()).toBe(true);
  expect(afterCommit).not.toHaveBeenCalled();
  scroll.onScrollEnd(); await flush();
  expect(chat.olderLoading()).toBe(false);
  expect(chat.messages()).toHaveLength(40);
  expect(chat.more()).toBe(false);
  expect(afterCommit.mock.results).toEqual([{ type: 'return', value: 40 }]);
});

it('retains the split turn on a failed auto-page and resumes from its cursor after a manual retry', async () => {
  const latest = { data: rows(40).map(row => ({ ...row, type: 'assistant' })).reverse(), cursor: { next: token } };
  let fails = true;
  read = url => {
    const cursor = url.searchParams.get('cursor');
    if (cursor === token && fails) throw new Error('Fixture page unavailable');
    if (cursor === token) return { data: rows(20).map(row => ({ ...row, type: 'synthetic' })), cursor: { next: 'user-page' } };
    return cursor === 'user-page' ? page(0, null) : latest;
  };
  const { chat } = await open(true);
  expect(chat.visibleMessages()).toHaveLength(20);
  expect(chat.historyError()).toContain('Fixture page unavailable');
  await chat.load(false, ['messages']);
  expect(requests().filter(url => url.searchParams.has('cursor'))).toHaveLength(1);
  fails = false;
  await chat.loadOlder(); await flush();
  expect(requests().filter(url => url.searchParams.has('cursor')).map(url => url.searchParams.get('cursor'))).toEqual([token, token, 'user-page']);
  expect(chat.historyError()).toBe('');
  expect(chat.more()).toBe(false);
});

it('does not swallow an older request made during the tail flight; deduplicates the waiting older callers', async () => {
  const { chat } = await open(); const gate = deferred<unknown>();
  read = url => url.searchParams.has('cursor') ? page(0, null) : gate.promise;
  const tail = chat.load(false, ['messages']); await flush();
  const older = chat.load(true), duplicate = chat.load(true);
  gate.resolve(page(20)); await Promise.all([tail, older, duplicate]); await flush();
  expect(requests().filter(url => url.searchParams.has('cursor'))).toHaveLength(1);
  expect(chat.messages().map(row => row.id)).toEqual(rows(0, 40).map(row => row.id));
  expect(chat.more()).toBe(false);
});

it('loads one older page while the same refresh is still waiting for forms', async () => {
  const { chat } = await open();
  const forms = deferred<unknown>();
  const original = h.call.getMockImplementation()!;
  h.call.mockImplementation((name, input) => name === 'runtime.request' && input.path.includes('/form?')
    ? forms.promise : original(name, input));

  const refresh = chat.load(false, ['messages', 'forms']);
  await flush();
  const older = chat.loadOlder(), duplicate = chat.loadOlder();
  try {
    await flush();
    expect(requests().filter(url => url.searchParams.has('cursor'))).toHaveLength(1);
    expect(chat.messages().map(row => row.id)).toEqual(rows(0, 40).map(row => row.id));
    expect(chat.olderLoading()).toBe(false);
  } finally {
    forms.resolve({ status: 200, body: [] });
    await Promise.all([refresh, older, duplicate]);
  }
});

it('keeps untouched message and array references through identical tail polls and retains the oldest cursor', async () => {
  const { chat } = await open(); await chat.load(true);
  const previous = chat.messages();
  read = () => page(20);
  for (let i = 0; i < 10; i++) await chat.load(false, ['messages']);
  expect(chat.messages()).toBe(previous);
  for (let i = 0; i < previous.length; i++) expect(chat.messages()[i]).toBe(previous[i]);
  expect(chat.more()).toBe(false);
});

it('uses the opaque cursor unchanged and never adds order to cursor reads', async () => {
  const { chat } = await open(); await chat.load(true);
  const older = requests().find(url => url.searchParams.has('cursor'))!;
  expect(older.searchParams.get('cursor')).toBe(token);
  expect(older.searchParams.has('order')).toBe(false);
  expect(older.searchParams.get('limit')).toBe('20');
});

it('preserves valid history on failure, blocks repeated automatic attempts, and manually retries the same cursor', async () => {
  const { chat } = await open(); const previous = chat.messages();
  read = url => { if (url.searchParams.has('cursor')) throw new Error('fixture older unavailable'); return page(20); };
  await chat.loadOlder(true);
  expect(chat.messages()).toBe(previous); expect(chat.historyError()).toContain('fixture older unavailable');
  await chat.load(false, ['status']);
  expect(chat.historyError()).toContain('fixture older unavailable');
  for (let i = 0; i < 100; i++) await chat.loadOlder(true);
  expect(requests().filter(url => url.searchParams.has('cursor'))).toHaveLength(1);
  read = url => url.searchParams.has('cursor') ? page(0, null) : page(20);
  await chat.loadOlder();
  expect(requests().filter(url => url.searchParams.has('cursor')).map(url => url.searchParams.get('cursor'))).toEqual([token, token]);
  expect(chat.historyError()).toBe(''); expect(chat.messages()).toHaveLength(40);
});

it('rejects a stationary cursor without changing the readable window or allowing an auto-load loop', async () => {
  const { chat } = await open(); const previous = chat.messages();
  read = () => page(0, token);
  await chat.loadOlder(true);
  expect(chat.historyError()).not.toBe(''); expect(chat.messages()).toBe(previous); expect(chat.more()).toBe(true);
  for (let i = 0; i < 20; i++) await chat.loadOlder(true);
  expect(requests().filter(url => url.searchParams.has('cursor'))).toHaveLength(1);
});

it('adopts exactly one cursor-only system page, leaving the existing window intact', async () => {
  const { chat } = await open(); const previous = chat.messages();
  read = () => ({ data: Array.from({ length: 20 }, (_, i) => ({ id: `hidden-${i}`, type: 'system' })), cursor: { next: 'next-system-boundary' } });
  await chat.loadOlder(true);
  expect(requests().filter(url => url.searchParams.has('cursor'))).toHaveLength(1);
  expect(chat.messages()).toBe(previous); expect(chat.more()).toBe(true);
  read = () => page(0, null); await chat.loadOlder();
  expect(requests().at(-1)?.searchParams.get('cursor')).toBe('next-system-boundary');
  expect(chat.messages()).toHaveLength(40);
});

it('stages a disjoint tail after the bounded catchup and resumes without presenting a false contiguous window', async () => {
  const { chat } = await open(); const previous = chat.messages();
  read = url => { const cursor = url.searchParams.get('cursor'); const start = cursor ? Number(cursor.slice(5)) : 200; return page(start, start > 0 ? `from-${start - 20}` : null); };
  await chat.load(false, ['messages']);
  expect(chat.hasGap()).toBe(true); expect(chat.messages()).toBe(previous);
  expect(requests().length).toBe(7); // Initial + fresh tail + five bridge pages.
  await chat.load(false, ['messages']);
  expect(chat.hasGap()).toBe(false);
  expect(chat.messages().map(row => row.id)).toEqual(rows(20, 200).map(row => row.id));
  expect(new Set(chat.messages().map(row => row.id)).size).toBe(200);
  // Catchup does not replace the separately owned oldest-history cursor.
  expect(chat.more()).toBe(true);
});

it('fences an older request waiting behind a tail when the Host changes', async () => {
  const { state, chat } = await open(); const gate = deferred<unknown>(); const previous = chat.messages();
  read = () => gate.promise;
  const tail = chat.load(false, ['messages']); await flush(); const older = chat.load(true);
  await state.loadConnections({ forceReconnect: true }); gate.resolve(page(20));
  await Promise.all([tail, older]);
  expect(chat.messages()).toBe(previous); expect(requests().filter(url => url.searchParams.has('cursor'))).toHaveLength(0);
});

it('does not let an older overlap overwrite newly streamed text', async () => {
  const { chat } = await open(); const gate = deferred<unknown>();
  read = () => gate.promise; const older = chat.load(true); await flush();
  for (const listener of h.listeners.get('runtime.event') ?? []) listener({ ...issuedStream(h.call), data: JSON.stringify({ type: 'session.text.delta', data: { sessionID: target.id, assistantMessageID: 'row-20', ordinal: 0, delta: ' live' } }) });
  await vi.advanceTimersByTimeAsync(32);
  gate.resolve(page(1, null)); await older;
  expect(chat.messages().find(row => row.id === 'row-20')?.text).toContain('live');
});

it('does not use a newly streamed latest row as proof that a staged gap has been bridged', async () => {
  const { chat } = await open();
  read = url => { const cursor = url.searchParams.get('cursor'); const start = cursor ? Number(cursor.slice(5)) : 200; return page(start, start > 0 ? `from-${start - 20}` : null); };
  await chat.load(false, ['messages']);
  for (const listener of h.listeners.get('runtime.event') ?? []) listener({ ...issuedStream(h.call), data: JSON.stringify({ type: 'session.text.delta', data: { sessionID: target.id, assistantMessageID: 'row-219', ordinal: 0, delta: ' live' } }) });
  await vi.advanceTimersByTimeAsync(32);
  expect(chat.messages().map(row => row.id)).toEqual(rows(20).map(row => row.id));
  await chat.load(false, ['messages']);
  expect(chat.hasGap()).toBe(false);
  expect(chat.messages().map(row => row.id)).toEqual(rows(20, 200).map(row => row.id));
});

it('restarts catchup if the fresh newest page no longer overlaps the staged tail', async () => {
  const { chat } = await open(); let newest = 200;
  read = url => { const cursor = url.searchParams.get('cursor'); const start = cursor ? Number(cursor.slice(5)) : newest; return page(start, start > 0 ? `from-${start - 20}` : null); };
  await chat.load(false, ['messages']); newest = 260;
  await chat.load(false, ['messages']);
  expect(chat.hasGap()).toBe(true);
  await chat.load(false, ['messages']); await chat.load(false, ['messages']);
  expect(chat.hasGap()).toBe(false);
  expect(chat.messages().map(row => row.id)).toEqual(rows(20, 260).map(row => row.id));
});

it('initializes the older boundary even if a live row arrived before the first GET completed', async () => {
  const gate = deferred<unknown>(); read = () => gate.promise;
  const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
  for (const listener of h.listeners.get('runtime.event') ?? []) listener({ ...issuedStream(h.call), data: JSON.stringify({ type: 'session.text.delta', data: { sessionID: target.id, assistantMessageID: 'live-newest', ordinal: 0, delta: 'live' } }) });
  await vi.advanceTimersByTimeAsync(32); gate.resolve(page(20)); await flush();
  expect(chat.hasGap()).toBe(false); expect(chat.more()).toBe(true);
  expect(chat.messages().map(row => row.id)).toEqual([...rows(20).map(row => row.id), 'live-newest']);
  read = () => page(0, null); await chat.load(true);
  expect(requests().at(-1)?.searchParams.get('cursor')).toBe(token);
  expect(chat.messages()).toHaveLength(41);
});

it('older overlap never settles already-published live text even when the delta preceded the request', async () => {
  const { chat } = await open();
  for (const listener of h.listeners.get('runtime.event') ?? []) listener({ ...issuedStream(h.call), data: JSON.stringify({ type: 'session.text.delta', data: { sessionID: target.id, assistantMessageID: 'row-20', ordinal: 0, delta: ' live' } }) });
  await vi.advanceTimersByTimeAsync(32);
  read = () => page(1, null); await chat.load(true);
  expect(chat.messages().find(row => row.id === 'row-20')?.text).toContain('live');
});

it('rejects a cursor cycle across separate older page requests', async () => {
  const { chat } = await open();
  read = () => page(0, 'second-boundary'); await chat.loadOlder();
  const previous = chat.messages(); read = () => page(0, token); await chat.loadOlder();
  expect(chat.historyError()).toContain('cursor'); expect(chat.messages()).toBe(previous);
});

it('initializes pagination when an exhausted empty session later gets a full tail', async () => {
  read = () => page(0, null, 0); const { chat } = await open();
  read = () => page(20); await chat.load(false, ['messages']);
  expect(chat.more()).toBe(true); read = () => page(0, null); await chat.loadOlder();
  expect(chat.messages()).toHaveLength(40);
});

it('does not use live rows published during the newest GET as authoritative bridge anchors', async () => {
  const { chat } = await open(); const gate = deferred<unknown>();
  read = url => { const cursor = url.searchParams.get('cursor'); if (!cursor) return gate.promise; const start = Number(cursor.slice(5)); return page(start, start > 0 ? `from-${start - 20}` : null); };
  const tail = chat.load(false, ['messages']); await flush();
  for (const listener of h.listeners.get('runtime.event') ?? []) listener({ ...issuedStream(h.call), data: JSON.stringify({ type: 'session.text.delta', data: { sessionID: target.id, assistantMessageID: 'row-219', ordinal: 0, delta: ' live' } }) });
  await vi.advanceTimersByTimeAsync(32); gate.resolve(page(200, 'from-180')); await tail;
  expect(chat.hasGap()).toBe(true);
  expect(requests()).toHaveLength(7);
});

it('reopens the merged loaded window synchronously, validates in background, and never promotes the seed to live authority', async () => {
  h.authorizationID = 'fixture-authorization';
  const { state, chat } = await open(); await chat.loadOlder(); await flush();
  const previous = chat.messages(); expect(previous).toHaveLength(40);
  vi.setSystemTime(Date.now() + 10_000);
  const gate = deferred<unknown>(); read = () => gate.promise;
  const reopened = state.createChat(target);
  expect(reopened.messages()).toEqual(previous); expect(reopened.loading()).toBe(false);
  expect(reopened.messagesResolved()).toBe(false); expect(reopened.streamingMessageIDs().size).toBe(0); expect(reopened.busy()).toBe(false);
  await flush(); gate.resolve(page(20)); await flush();
  expect(reopened.messages()).toHaveLength(40); expect(reopened.messagesResolved()).toBe(true);
  expect(reopened.messages()[0]).toBe(previous[0]);
  const network = requests().length;
  const afterValidation = h.historyWrites;
  for (let i = 0; i < 50; i++) reopened.setDraftText(`edit ${i}`);
  await flush(); expect(h.historyWrites).toBe(afterValidation); expect(requests()).toHaveLength(network);
  for (let i = 0; i < 10; i++) await reopened.load(false, ['messages']);
  await flush(); expect(h.historyWrites).toBe(afterValidation);
  await state.loadConnections({ forceReconnect: true }); h.authorizationID = 'new-authorization'; await state.loadConnections({ forceReconnect: true });
  read = () => new Promise(() => {}); const newAuthorization = state.createChat(target);
  expect(newAuthorization.messages()).toEqual([]);
});

function dispatchStream(type: string, body?: Record<string, unknown>, channel = 'runtime.event') {
  const ticket = issuedStream(h.call);
  const value = body ? { ...ticket, data: JSON.stringify({ type, data: { sessionID: target.id, ...body } }) } : { ...ticket, type };
  for (const listener of h.listeners.get(channel) ?? []) listener(value);
}

it('reuses confirmed session metadata across safety polls and revalidates it after disconnect', async () => {
  h.authorizationID = 'fixture-authorization';
  await open();
  const metadataReads = () => h.call.mock.calls.filter(([name, input]) => name === 'runtime.request'
    && input.path.startsWith(`/api/session/${target.id}?`)).length;
  dispatchStream('reconnected'); await vi.advanceTimersByTimeAsync(120);
  const initial = metadataReads();
  expect(initial).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(8000);
  expect(metadataReads()).toBe(initial);
  dispatchStream('disconnected', undefined, 'runtime.disconnected');
  await vi.advanceTimersByTimeAsync(4000);
  expect(metadataReads()).toBe(initial + 1);
});

it('reuses a fresh 40-row window through first stream ready and revalidates once after a disconnect', async () => {
  h.authorizationID = 'fixture-authorization';
  const { state, chat } = await open(); await chat.loadOlder(); await flush();
  const previous = chat.messages();
  const requestCount = requests().length;
  const reopen = state.createChat(target, { loadLatestUser: true });
  expect(reopen.messages()[0]).toBe(previous[0]);
  expect(reopen.messagesResolved()).toBe(false);
  expect(reopen.canSend()).toBe(false);
  dispatchStream('reconnected'); await vi.advanceTimersByTimeAsync(120);
  expect(requests()).toHaveLength(requestCount);
  expect(reopen.messagesResolved()).toBe(true);
  expect(reopen.canSend()).toBe(true);
  dispatchStream('disconnected', undefined, 'runtime.disconnected');
  dispatchStream('reconnected'); await vi.advanceTimersByTimeAsync(120);
  expect(requests()).toHaveLength(requestCount + 1);
  expect(reopen.messages()[0]).toBe(previous[0]);
});

it('validates messages when session metadata fails and keeps send admission closed', async () => {
  h.authorizationID = 'fixture-authorization';
  const { state, chat } = await open();
  const rows = chat.messages();
  const original = h.call.getMockImplementation()!;
  h.call.mockImplementation((name, input) => name === 'runtime.request' && input.path.startsWith('/api/session/history-scope?')
    ? Promise.reject(new Error('session metadata unavailable')) : original(name, input));
  const reopened = state.createChat(target); await flush();
  expect(requests()).toHaveLength(2);
  expect(reopened.messages()[0]).toBe(rows[0]);
  expect(reopened.canSend()).toBe(false);
  expect(reopened.error()).toContain('session metadata unavailable');
});

it('validates a fresh window immediately when the Host reports a newly running session on reopen', async () => {
  h.authorizationID = 'fixture-authorization';
  const { state, chat } = await open();
  h.busy = true;
  const gate = deferred<unknown>(); read = () => gate.promise;
  const reopened = state.createChat(target); await flush();
  expect(reopened.busy()).toBe(true);
  expect(reopened.messages()[0]).toBe(chat.messages()[0]);
  expect(reopened.messagesResolved()).toBe(false);
  expect(requests()).toHaveLength(2);
  dispatchStream('reconnected'); await vi.advanceTimersByTimeAsync(120);
  gate.resolve(page(21)); await flush();
  expect(requests()).toHaveLength(2);
  expect(reopened.messages().at(-1)?.id).toBe('row-40');
});

it('keeps a confirmed empty window visible during expiry and failure, then retries on reopen', async () => {
  h.authorizationID = 'fixture-authorization';
  read = () => page(0, null, 0);
  const { state } = await open();
  const warm = state.createChat(target);
  expect(warm.historySeedShown()).toBe(true);
  expect(warm.loading()).toBe(false);
  dispatchStream('reconnected'); await vi.advanceTimersByTimeAsync(120);
  expect(requests()).toHaveLength(1);
  expect(warm.messagesResolved()).toBe(true);

  vi.setSystemTime(Date.now() + 10_000);
  read = () => { throw new Error('history unavailable'); };
  const expired = state.createChat(target);
  expect(expired.historySeedShown()).toBe(true);
  dispatchStream('reconnected'); await vi.advanceTimersByTimeAsync(120);
  expect(requests()).toHaveLength(2);
  expect(expired.messagesResolved()).toBe(false);
  expect(expired.historySeedShown()).toBe(true);
  expect(expired.messageReadError()).toBe('history unavailable');

  read = () => page(20);
  const recovered = state.createChat(target); await flush();
  expect(requests()).toHaveLength(3);
  expect(recovered.messages()).toHaveLength(20);
});

it('coalesces first ready with an expired read and does one trailing read for a replayed change', async () => {
  h.authorizationID = 'fixture-authorization';
  const { state } = await open();
  vi.setSystemTime(Date.now() + 10_000);
  const gate = deferred<unknown>(); read = () => gate.promise;
  const reopened = state.createChat(target); await flush();
  expect(requests()).toHaveLength(2);
  dispatchStream('session.idle', {});
  dispatchStream('reconnected'); await vi.advanceTimersByTimeAsync(120);
  expect(requests()).toHaveLength(2);
  read = () => page(21);
  gate.resolve(page(20)); await vi.advanceTimersByTimeAsync(120);
  expect(requests()).toHaveLength(3);
  expect(reopened.messages().at(-1)?.id).toBe('row-40');
});

it('cold native storage can seed while the message GET waits, even after metadata has already returned', async () => {
  h.authorizationID = 'fixture-authorization';
  const { chat } = await open(); await chat.loadOlder(); await flush();
  h.disposers.splice(0).forEach(stop => stop()); h.cleanups.splice(0).forEach(stop => stop()); h.listeners.clear();
  vi.resetModules(); const gate = deferred<unknown>(); read = () => gate.promise;
  const state = await import('./state'); await state.loadConnections(); const cold = state.createChat(target); await flush();
  expect(cold.messages()).toHaveLength(40); expect(cold.messagesResolved()).toBe(false);
  gate.resolve(page(20)); await flush(); expect(cold.messages()).toHaveLength(40); expect(cold.messagesResolved()).toBe(true);
});

it('a staged revert invalidates the persisted window before a new Chat can seed it', async () => {
  h.authorizationID = 'fixture-authorization';
  const { state, chat } = await open(); await flush(); chat.revert.set({ messageID: 'row-30' });
  read = () => new Promise(() => {}); const reopened = state.createChat(target); await flush();
  expect(reopened.messages()).toEqual([]);
});

const step = (id: string, completed = true) => ({ id, type: 'assistant', text: `Step ${id}`, time: { created: 1, ...(completed ? { completed: 2 } : {}) } });
const runningPage = (steps: string[], live: string) => ({ data: [...rows(0, 1), ...steps.map(id => step(id)), step(live, false)].reverse(), cursor: { next: null } });
async function leave(work: () => unknown) { const start = h.cleanups.length; const value = work(); await flush(); return { value, close: () => h.cleanups.splice(start).forEach(stop => stop()) }; }

it('reopens a running session with the live tail it left, then merges the newer Host page in one commit', async () => {
  h.authorizationID = 'fixture-authorization'; h.busy = true;
  read = () => runningPage(['a-0', 'a-1'], 'live');
  const state = await import('./state'); await state.loadConnections();
  const first = await leave(() => state.createChat(target, { loadLatestUser: true }));
  const chat = first.value;
  dispatchStream('reconnected'); await vi.advanceTimersByTimeAsync(120);
  dispatchStream('session.step.started', { assistantMessageID: 'live-2', agent: 'build' });
  dispatchStream('session.text.delta', { assistantMessageID: 'live-2', ordinal: 0, delta: 'Next' });
  await vi.advanceTimersByTimeAsync(40);
  const shown = chat.messages().map(row => row.id);
  expect(shown).toEqual(['row-0', 'a-0', 'a-1', 'live', 'live-2']);
  first.close();

  vi.setSystemTime(Date.now() + 12_000);
  const gate = deferred<unknown>(); read = () => gate.promise;
  const reopened = state.createChat(target, { loadLatestUser: true });
  expect(reopened.messages().map(row => row.id)).toEqual(shown);
  expect(reopened.loading()).toBe(false);
  expect(reopened.messagesResolved()).toBe(false);
  expect(reopened.streamingMessageIDs().size).toBe(0);
  const retained = reopened.messages()[1];
  await flush(); gate.resolve(runningPage(['a-0', 'a-1', 'live', 'live-2'], 'live-3')); await flush();
  expect(reopened.messages().map(row => row.id)).toEqual(['row-0', 'a-0', 'a-1', 'live', 'live-2', 'live-3']);
  expect(reopened.messages()[1]).toBe(retained);
  expect(reopened.messagesResolved()).toBe(true);
});

it('drops a seeded live row the Host never confirmed and keeps the older loaded window', async () => {
  h.authorizationID = 'fixture-authorization';
  const state = await import('./state'); await state.loadConnections();
  const first = await leave(() => state.createChat(target));
  await first.value.loadOlder(); await flush();
  dispatchStream('reconnected'); await vi.advanceTimersByTimeAsync(120);
  dispatchStream('session.text.delta', { assistantMessageID: 'ghost', ordinal: 0, delta: 'never persisted' });
  await vi.advanceTimersByTimeAsync(40);
  expect(first.value.messages()).toHaveLength(41);
  first.close();

  vi.setSystemTime(Date.now() + 12_000);
  const gate = deferred<unknown>(); read = () => gate.promise;
  const reopened = state.createChat(target);
  expect(reopened.messages()).toHaveLength(41);
  await flush(); gate.resolve(page(20)); await flush();
  expect(reopened.messages().map(row => row.id)).toEqual(rows(0, 40).map(row => row.id));
});

it('a partial cold seed lets the first newest Host page own the older cursor', async () => {
  h.authorizationID = 'fixture-authorization';
  const { chat } = await open(); await chat.loadOlder(); await flush();
  // Disk waits for the quiet period after page commits; memory already holds the window.
  expect([...h.storage.keys()].some(name => name.startsWith('nsh:history-cache:v1:record:'))).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  const key = [...h.storage.keys()].find(name => name.startsWith('nsh:history-cache:v1:record:'))!;
  const stored = JSON.parse(h.storage.get(key)!);
  stored.snapshot = { ...stored.snapshot, messages: stored.snapshot.messages.slice(-30), cursor: null, complete: false, partial: true };
  h.storage.set(key, JSON.stringify(stored));
  h.disposers.splice(0).forEach(stop => stop()); h.cleanups.splice(0).forEach(stop => stop()); h.listeners.clear();
  vi.resetModules(); const gate = deferred<unknown>(); read = () => gate.promise;
  const state = await import('./state'); await state.loadConnections(); const cold = state.createChat(target); await flush();
  expect(cold.messages().map(row => row.id)).toEqual(rows(10, 30).map(row => row.id));
  expect(cold.more()).toBe(true);
  read = url => url.searchParams.has('cursor') ? page(0, null) : page(20);
  gate.resolve(page(20)); await flush();
  expect(cold.messages()).toHaveLength(30);
  await cold.loadOlder(); await flush();
  expect(cold.messages().map(row => row.id)).toEqual(rows(0, 40).map(row => row.id));
  expect(cold.more()).toBe(false);
});

it('a cold seed without the latest authored user waits for the opening fill instead of growing on screen', async () => {
  h.authorizationID = 'fixture-authorization'; h.busy = true;
  const steps = Array.from({ length: 6 }, (_, index) => `s-${index}`);
  read = () => runningPage(steps, 'live');
  const state = await import('./state'); await state.loadConnections();
  const first = await leave(() => state.createChat(target, { loadLatestUser: true }));
  dispatchStream('reconnected'); await vi.advanceTimersByTimeAsync(120); await flush();
  // Closing the Chat writes the pending disk record at once instead of waiting for the quiet period.
  first.close(); await flush();
  const key = [...h.storage.keys()].find(name => name.startsWith('nsh:history-cache:v1:record:'))!;
  const stored = JSON.parse(h.storage.get(key)!);
  stored.snapshot = { ...stored.snapshot, messages: stored.snapshot.messages.slice(-3), cursor: null, complete: false, partial: true };
  h.storage.set(key, JSON.stringify(stored));
  h.disposers.splice(0).forEach(stop => stop()); h.cleanups.splice(0).forEach(stop => stop()); h.listeners.clear();
  vi.resetModules(); let fail!: (error: Error) => void; const pending = new Promise<unknown>((_, reject) => { fail = reject; }); read = () => pending;
  const cold = await import('./state'); await cold.loadConnections();
  const chat = cold.createChat(target, { loadLatestUser: true }); await flush();
  // Kept for the failure fallback, but not presented as a finished opening.
  expect(chat.messages().map(row => row.id)).toEqual(['s-4', 's-5', 'live']);
  expect(chat.historySeedShown()).toBe(false);
  expect(chat.initialHistoryPending()).toBe(true);
  fail(new Error('history unavailable')); await flush();
  expect(chat.messageReadError()).toBe('history unavailable');
  expect(chat.initialHistoryPending()).toBe(false);
});

it.each([false, true])('keeps a short cached turn visible during SWR (complete: %s)', async complete => {
  h.authorizationID = 'fixture-authorization';
  const latest = complete ? window(turn(100), null) : shortOpening();
  read = () => latest;
  await open(); await flush();
  h.disposers.splice(0).forEach(stop => stop()); h.cleanups.splice(0).forEach(stop => stop()); h.listeners.clear();
  await flush();

  vi.resetModules();
  const newest = deferred<unknown>(), older = deferred<unknown>();
  read = url => url.searchParams.has('cursor') ? older.promise : newest.promise;
  const beforeOlderHistoryCommit = vi.fn(async () => {});
  const { chat } = await open(true, beforeOlderHistoryCommit);
  expect(chat.historySeedShown()).toBe(true);
  expect(chat.presentedMessages().at(0)?.id).toBe('row-100');
  expect(chat.messagesResolved()).toBe(false);

  newest.resolve(latest); await flush();
  expect(chat.historySeedShown()).toBe(true);
  expect(chat.messagesResolved()).toBe(true);
  expect(requests().filter(url => url.searchParams.has('cursor'))).toHaveLength(complete ? 0 : 1);
  if (!complete) {
    expect(chat.initialHistoryPending()).toBe(true);
    older.resolve(window(turn(0), null)); await flush();
    expect(chat.presentedMessages()[0]?.id).toBe('row-0');
    expect(beforeOlderHistoryCommit).toHaveBeenCalledTimes(1);
  }
  expect(chat.initialHistoryPending()).toBe(false);
});

it('presents whole turns: one older load pages through a tool-heavy turn until the next authored user', async () => {
  // Chronological: U0 x0..x18 | U1 y0..y58 | U2 z0..z9, paged newest-first by 20.
  const seq = [['U0'], Array.from({ length: 19 }, (_, i) => `x${i}`), ['U1'], Array.from({ length: 59 }, (_, i) => `y${i}`), ['U2'], Array.from({ length: 10 }, (_, i) => `z${i}`)].flat();
  const row = (id: string) => id.startsWith('U') ? { id, type: 'user', text: id } : step(id);
  read = url => {
    const cursor = url.searchParams.get('cursor'), k = cursor ? Number(cursor.slice(1)) : 0;
    const end = seq.length - 20 * k, begin = Math.max(0, end - 20);
    return { data: seq.slice(begin, end).map(row).reverse(), cursor: { next: begin > 0 ? `c${k + 1}` : null } };
  };
  const { chat } = await open();
  // The partial turn above the newest authored user stays loaded but is not presented.
  expect(chat.messages()[0]?.id).toBe('y50');
  expect(chat.presentedMessages().map(item => item.id)).toEqual(['U2', ...Array.from({ length: 10 }, (_, i) => `z${i}`)]);
  await chat.loadOlder(); await flush();
  expect(requests().map(url => url.searchParams.get('cursor')).filter(Boolean)).toEqual(['c1', 'c2', 'c3']);
  expect(chat.presentedMessages()[0]?.id).toBe('U1');
  expect(chat.messages()[0]?.id).toBe('x10');
  await chat.loadOlder(); await flush();
  expect(chat.more()).toBe(false);
  expect(chat.presentedMessages().map(item => item.id)).toEqual(seq);
});

it('opens a session the live root stream reports running in its running presentation before any status read', async () => {
  const gate = deferred<unknown>(); read = () => gate.promise;
  const state = await import('./state'); await state.loadConnections();
  const { emptySessionWork } = await import('./session-work');
  state.sessionWork.set({ ...emptySessionWork, authoritative: true, running: new Set([target.id]) });
  const chat = state.createChat(target, { loadLatestUser: true });
  expect(chat.busy()).toBe(true);
  const remote = state.createChat({ ...target, remote: { hubId: 'hub', hostId: 'remote', instanceId: 'instance' } });
  expect(remote.busy()).toBe(false);
  state.sessionWork.set({ ...emptySessionWork, authoritative: false, running: new Set([target.id]) });
  expect(state.createChat({ ...target, id: 'other' }).busy()).toBe(false);
});

it('re-entering a running tool-heavy session keeps the older turns loaded before leaving', async () => {
  h.authorizationID = 'fixture-authorization'; h.busy = true;
  // The opening fill reaches U1, whose visible reply fills the screen while U0 stays clipped.
  let seq = [['U0'], Array.from({ length: 119 }, (_, i) => `x${i}`), ['U1'], Array.from({ length: 59 }, (_, i) => `y${i}`), ['U2'], Array.from({ length: 10 }, (_, i) => `z${i}`)].flat();
  const row = (id: string) => id.startsWith('U') ? { id, type: 'user', text: id }
    : id === 'y58' ? reply(id, '长篇正文'.repeat(110)) : id.startsWith('z') ? step(id, id !== seq.at(-1)) : toolStep(id);
  read = url => {
    const cursor = url.searchParams.get('cursor');
    const end = cursor ? Number(cursor) : seq.length;
    const begin = Math.max(0, end - Number(url.searchParams.get('limit')));
    return window(seq.slice(begin, end).map(row), begin > 0 ? String(begin) : null);
  };
  const state = await import('./state'); await state.loadConnections();
  const first = await leave(() => state.createChat(target, { loadLatestUser: true }));
  expect(first.value.presentedMessages()[0]?.id).toBe('U1');
  expect(first.value.initialHistoryPending()).toBe(false);
  expect(requests().map(url => url.searchParams.get('limit'))).toEqual(['20', '40', '80']);
  const shown = first.value.messages().map(item => item.id);
  first.close();
  // Two more steps ran while away.
  vi.setSystemTime(Date.now() + 5_000); seq = [...seq, 'z10', 'z11'];
  const before = requests().length;
  const reopened = state.createChat(target, { loadLatestUser: true });
  expect(reopened.messages().map(item => item.id)).toEqual(shown);
  await flush(); await vi.advanceTimersByTimeAsync(200); await flush();
  expect(reopened.messages()[0]?.id).toBe(shown[0]);
  expect(reopened.presentedMessages()[0]?.id).toBe('U1');
  expect(reopened.messages().at(-1)?.id).toBe('z11');
  expect(requests().slice(before).map(url => url.searchParams.get('cursor'))).toEqual([null]);
});

it.each(['relay', 'ssh'] as const)('caps %s initial context fill to one extra page once an authored user turn is present', async transport => {
  // 1 user + 2 short replies on page 1, followed by many tool steps so the screen height budget is not yet filled.
  const seq = [
    ['U0'],
    Array.from({ length: 100 }, (_, i) => `x${i}`),
    ['U1'],
    Array.from({ length: 6 }, (_, i) => `y${i}`),
  ].flat();
  const row = (id: string) => id.startsWith('U') ? { id, type: 'user', text: id } : toolStep(id);
  read = url => {
    const cursor = url.searchParams.get('cursor');
    const end = cursor ? Number(cursor) : seq.length;
    const begin = Math.max(0, end - Number(url.searchParams.get('limit')));
    return window(seq.slice(begin, end).map(row), begin > 0 ? String(begin) : null);
  };
  const baseCall = h.call.getMockImplementation()!;
  h.call.mockImplementation(async (name, input) => {
    if (name === 'connection.list') {
      return {
        selected: 'fixture',
        runtimeScope: { hostID: 'fixture', lease: 'fixture-lease' },
        connections: [{ id: 'fixture', label: 'Remote PC', url: 'https://remote.example', transport }],
      };
    }
    return baseCall(name, input);
  });

  const { chat } = await open(true);
  await vi.advanceTimersByTimeAsync(120);
  await flush();
  // Page 1 (limit=20) already includes authored U1; on Relay/SSH, background fill stops after at most 1 extra page (limit=40).
  expect(requests().map(url => url.searchParams.get('limit'))).toEqual(['20', '40']);
  expect(chat.presentedMessages().some(m => m.id === 'U1')).toBe(true);
});
