import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureIssuedStream, issuedStream, resetIssuedStreams } from './tests/session-stream-fixture';

const h = vi.hoisted(() => ({
  call: vi.fn(), cleanups: [] as Array<() => void>, effects: [] as Array<() => void | (() => void)>, disposers: [] as Array<() => void>,
  storage: new Map<string, string>(),
  listeners: new Map<string, Set<(value: unknown) => void>>(), observers: [] as Array<() => void>, depth: 0, pending: false, lifecycle: 'active',
}));
vi.mock('./confirm-dialog', () => ({ showNativeConfirm: vi.fn() }));
vi.mock('nsh', () => {
  const notify = () => { if (h.depth) { h.pending = true; return; } h.observers.forEach(observer => observer()); };
  return {
    signal: <T>(value: T) => Object.assign(() => value, { set: (next: T) => { if (!Object.is(value, next)) { value = next; notify(); } } }),
    batch: <T>(work: () => T) => { h.depth++; try { return work(); } finally { if (!--h.depth && h.pending) { h.pending = false; notify(); } } },
    computed: <T>(read: () => T) => read, untracked: <T>(work: () => T) => work(), lifecycle: () => h.lifecycle,
    cleanup: (work: () => void) => h.cleanups.push(work),
    effect: (work: () => void | (() => void)) => { h.effects.push(work); const stop = work(); if (stop) h.disposers.push(stop); },
    Storage: {
      getItem: async (key: string) => h.storage.get(key) ?? null,
      setItem: async (key: string, value: string) => { h.storage.set(key, value); },
      removeItem: async (key: string) => { h.storage.delete(key); },
    },
    host: { available: () => true, call: h.call, on: (name: string, listener: (value: unknown) => void) => { const entries = h.listeners.get(name) ?? new Set(); entries.add(listener); h.listeners.set(name, entries); return () => { entries.delete(listener); }; } },
  };
});
const target = { kind: 'session' as const, id: 'authority-scope', title: 'Authority fixture', directory: '/fixture' };
const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
const page = (ids: string[] = ['initial']) => ({ data: ids.map(id => ({ id, type: 'assistant', text: id })).reverse() });
const emit = (type: string, data: Record<string, unknown> = {}, key = 'chat') => {
  for (const listener of h.listeners.get('runtime.event') ?? []) listener({ ...issuedStream(h.call, key), data: JSON.stringify({ type, data: { sessionID: target.id, ...data } }) });
};
let read: (path: string, method?: string, body?: unknown) => unknown;
beforeEach(() => {
  resetIssuedStreams(h.call);
  h.storage.clear();
  vi.resetModules(); vi.useFakeTimers(); h.cleanups = []; h.effects = []; h.disposers = []; h.observers = []; h.listeners.clear(); h.depth = 0; h.pending = false; h.lifecycle = 'active';
  read = path => path.includes('/message?') ? page() : path.includes('/contact/messages') ? { messages: [{ id: 'contact-old', role: 'assistant', text: 'Old', ordinal: 1 }], generation: 1, revision: 1, complete: true }
    : path.startsWith('/api/session/authority-scope?') ? { id: target.id } : path === '/api/session/active' ? {} : path.endsWith('/assistants/snapshot') ? { assistants: [{ id: 'bot', working: false }] } : [];
  h.call.mockReset().mockImplementation(async (name, input) => {
    if (name === 'runtime.stream') captureIssuedStream(h.call, input);
    if (name === 'connection.list') return { selected: 'fixture', runtimeScope: { hostID: 'fixture', lease: 'fixture-lease' }, connections: [{ id: 'fixture', label: 'Fixture', url: 'https://fixture.example' }] };
    if (name === 'runtime.request') return { status: 200, body: await read(input.path, input.method, input.body) };
    return true;
  });
});
afterEach(() => { h.observers = []; h.disposers.forEach(stop => stop()); h.cleanups.forEach(stop => stop()); vi.useRealTimers(); });
async function open(assistant = false) {
  const state = await import('./state'); await state.loadConnections();
  if (assistant) await h.call('runtime.stream', { key: 'global', path: '/api/yuri/events', expectedHost: state.app.runtimeScope() });
  const chat = state.createChat(assistant ? { ...target, kind: 'assistant', id: 'bot' } : target); await flush(); return { state, chat };
}
function changes<T>(reader: () => T) { let previous = reader(); const values: T[] = []; h.observers.push(() => { const next = reader(); if (!Object.is(previous, next)) { values.push(next); previous = next; } }); return values; }

it('retains one prediction per live turn through editing and rejects replay, busy and stale results', async () => {
  const { chat } = await open();
  const { createNextPrompt } = await import('./chat-next-prompt');
  let available = true;
  const suggestion = createNextPrompt(chat, target, () => available);
  const success = (id: string) => {
    for (const listener of h.listeners.get('runtime.event') ?? []) listener({ ...issuedStream(h.call), data: JSON.stringify({ id, type: 'session.execution.succeeded', data: { sessionID: target.id } }) });
  };
  const normal = read, generate = vi.fn(async () => ({ data: { text: '跑一下回归测试' } }));
  read = path => path.endsWith('/generate') ? generate() : normal(path);
  success('replay');
  for (const listener of h.listeners.get('runtime.event') ?? []) listener({ ...issuedStream(h.call), type: 'reconnected' });
  emit('session.execution.failed'); emit('session.idle');
  await vi.advanceTimersByTimeAsync(200);
  expect(generate).not.toHaveBeenCalled();
  for (let i = 0; i < 100; i++) success('live');
  await vi.advanceTimersByTimeAsync(200);
  expect(generate).toHaveBeenCalledTimes(1);
  expect(chat.draft()).toBe('');
  expect(suggestion.text()).toBe('跑一下回归测试');
  available = false;
  expect(suggestion.text()).toBe('');
  available = true;
  expect(suggestion.text()).toBe('跑一下回归测试');
  chat.setDraftText('mine'); success('draft'); await vi.advanceTimersByTimeAsync(200);
  chat.setDraftText(''); success('busy'); emit('session.execution.started'); await vi.advanceTimersByTimeAsync(200);
  expect(generate).toHaveBeenCalledTimes(1);
  const late = deferred<{ data: { text: string } }>();
  generate.mockReturnValueOnce(late.promise);
  success('late'); await vi.advanceTimersByTimeAsync(200);
  chat.setDraftText('typed');
  late.resolve({ data: { text: 'Follow up' } }); await flush();
  expect(suggestion.text()).toBe('');
  chat.setDraftText('');
  expect(suggestion.text()).toBe('Follow up');
  expect(generate).toHaveBeenCalledTimes(2);
  for (const text of ['<NONE>', '/undo', 'one\ntwo', '继续']) {
    generate.mockResolvedValueOnce({ data: { text } }); success(text); await vi.advanceTimersByTimeAsync(200);
    expect(suggestion.text()).toBe('');
  }
  expect(generate).toHaveBeenCalledTimes(6);
  generate.mockRejectedValueOnce(new Error('unavailable'));
  success('failed'); await vi.advanceTimersByTimeAsync(200);
  expect(suggestion.text()).toBe('');
  expect(chat.error()).toBe('');
  const slow = deferred<{ data: { text: string } }>();
  generate.mockReturnValueOnce(slow.promise);
  success('slow'); await vi.advanceTimersByTimeAsync(200);
  success('newer'); await vi.advanceTimersByTimeAsync(200);
  slow.resolve({ data: { text: 'old' } }); await flush();
  expect(suggestion.text()).toBe('跑一下回归测试');
  chat.active.set(false);
  expect(suggestion.text()).toBe('');
});

it('adopts live and recovered titles without reloading history for title events', async () => {
  const normal = read, detail = deferred<unknown>();
  const { state, chat } = await open();
  expect(chat.title()).toBe(target.title);
  for (const listener of h.listeners.get('runtime.event') ?? []) listener({ ...issuedStream(h.call), type: 'reconnected' });
  await vi.advanceTimersByTimeAsync(120);
  read = path => path.startsWith('/api/session/authority-scope?') ? detail.promise : normal(path);
  const pending = chat.refreshHistory();
  const calls = h.call.mock.calls.length;
  const sendGlobal = (info: Record<string, unknown>) => {
    for (const listener of h.listeners.get('runtime.event') ?? []) listener({ key: 'global', expectedHost: state.app.runtimeScope(), data: JSON.stringify({
      type: 'session.updated', properties: { directory: target.directory, info },
    }) });
  };
  sendGlobal({ id: 'another-session', title: 'Wrong session', time: { updated: 30 } });
  expect(chat.title()).toBe(target.title);
  sendGlobal({ id: target.id, title: 'Generated title', time: { updated: 20 } });
  expect(chat.title()).toBe('Generated title');
  sendGlobal({ id: target.id, title: 'Older title', time: { updated: 10 } });
  detail.resolve({ id: target.id, title: 'Late title without a clock' });
  await pending;
  expect(chat.title()).toBe('Generated title');
  for (const listener of h.listeners.get('runtime.event') ?? []) listener({ ...issuedStream(h.call), data: JSON.stringify({
    type: 'session.renamed.1', created: 30, data: { sessionID: target.id, title: 'Native rename' },
  }) });
  expect(chat.title()).toBe('Native rename');
  await vi.advanceTimersByTimeAsync(500);
  expect(h.call.mock.calls).toHaveLength(calls);
  read = path => path.startsWith('/api/session/authority-scope?') ? { id: target.id, title: 'Older snapshot', time: { updated: 25 } } : normal(path);
  await chat.refreshHistory();
  expect(chat.title()).toBe('Native rename');
  read = path => path.startsWith('/api/session/authority-scope?') ? { id: target.id, title: 'Recovered title', time: { updated: 40 } } : normal(path);
  for (const listener of h.listeners.get('runtime.event') ?? []) listener({ key: 'global', expectedHost: state.app.runtimeScope(), type: 'reconnected' });
  await vi.advanceTimersByTimeAsync(4000);
  expect(chat.title()).toBe('Recovered title');
});

it('keeps failed hydration unresolved despite live events, status success and finally; successful empty GET resolves', async () => {
  const normal = read; read = path => { if (path.includes('/message?')) throw new Error('fixture hydration offline'); return normal(path); };
  const { chat } = await open(); expect(chat.messagesResolved()).toBe(false);
  emit('server.connected'); emit('session.execution.started'); emit('session.text.delta', { assistantMessageID: 'live', ordinal: 0, delta: 'visible' });
  await vi.advanceTimersByTimeAsync(32); await chat.load(false, ['status']);
  expect(chat.messages().length).toBeGreaterThan(0); expect(chat.messagesResolved()).toBe(false);
  read = path => path.includes('/message?') ? page([]) : normal(path); await chat.load(false, ['messages']);
  expect(chat.messagesResolved()).toBe(true);
});

it('a pending first GET is unresolved and a genuinely empty authority is resolved success', async () => {
  const normal = read, gate = deferred<unknown>();
  read = path => path.includes('/message?') ? gate.promise : normal(path);
  const { chat } = await open();
  expect(chat.loading()).toBe(true); expect(chat.messagesResolved()).toBe(false);
  gate.resolve(page([])); await flush();
  expect(chat.loading()).toBe(false); expect(chat.messagesResolved()).toBe(true); expect(chat.messages()).toEqual([]);
});

it('does not toggle resolved or historyGeneration for ordinary polls or older load start/failure', async () => {
  const normal = read;
  read = path => path.includes('/message?') ? { ...page(Array.from({ length: 20 }, (_, i) => `m-${i}`)), cursor: { next: 'opaque' } } : normal(path);
  const { chat } = await open(); const generation = chat.historyGeneration();
  const resolvedChanges = changes(chat.messagesResolved), generationChanges = changes(chat.historyGeneration);
  for (let i = 0; i < 10; i++) await chat.load(false, ['messages']);
  const gate = deferred<unknown>(); read = path => path.includes('/message?') ? gate.promise : normal(path);
  const older = chat.load(true); await flush(); expect(chat.messagesResolved()).toBe(true);
  gate.resolve({ malformed: true }); await older;
  expect(chat.messagesResolved()).toBe(true); expect(chat.historyGeneration()).toBe(generation);
  expect(resolvedChanges).toEqual([]); expect(generationChanges).toEqual([]);
});

it('failed tail revalidation preserves an already resolved authority without manufacturing a reset', async () => {
  const { chat } = await open(); const before = chat.historyGeneration(), previous = chat.messages(), normal = read;
  read = path => { if (path.includes('/message?')) throw new Error('fixture tail offline'); return normal(path); };
  await chat.load(false, ['messages']);
  expect(chat.messagesResolved()).toBe(true); expect(chat.messages()).toBe(previous); expect(chat.historyGeneration()).toBe(before);
});

it('increments reset epoch only for changed revert boundaries, leaving reset unresolved until the next messages authority', async () => {
  const { chat } = await open(); const initial = chat.historyGeneration();
  const normal = read; let marker: { messageID: string } | null = { messageID: 'initial' };
  read = path => path.startsWith('/api/session/authority-scope?') ? { id: target.id, revert: marker } : normal(path);
  chat.revert.set({ messageID: 'initial' });
  expect(chat.historyGeneration()).toBe(initial + 1); expect(chat.messagesResolved()).toBe(false);
  chat.revert.set({ messageID: 'initial', files: [] }); expect(chat.historyGeneration()).toBe(initial + 1);
  await chat.load(false, ['status']); expect(chat.messagesResolved()).toBe(false);
  await chat.load(false, ['messages']); expect(chat.messagesResolved()).toBe(true);
  const now = chat.historyGeneration(); marker = null; chat.revert.set(null);
  expect(chat.historyGeneration()).toBe(now + 1); expect(chat.messagesResolved()).toBe(false);
});

it('does not publish old messages as resolved in a newer contact reset scope', async () => {
  const { chat } = await open(true); const before = chat.historyGeneration();
  const seen: Array<{ generation: number; resolved: boolean; ids: string[] }> = [];
  h.observers.push(() => seen.push({ generation: chat.historyGeneration(), resolved: chat.messagesResolved(), ids: chat.messages().map(message => message.id) }));
  const normal = read;
  read = path => path.includes('/contact/messages') ? { messages: [{ id: 'contact-new', role: 'assistant', text: 'New', ordinal: 1 }], generation: 2, revision: 1, complete: true } : normal(path);
  await chat.load(false, ['messages']);
  expect(chat.historyGeneration()).toBe(before + 1); expect(chat.messagesResolved()).toBe(true);
  expect(seen.filter(snapshot => snapshot.generation > before && snapshot.resolved).every(snapshot => snapshot.ids.join() === 'contact-new')).toBe(true);
  await chat.load(false, ['messages']); expect(chat.historyGeneration()).toBe(before + 1);
});

it('tracks parallel text ordinals and publishes the final body before dropping the last streaming membership', async () => {
  const { chat } = await open();
  emit('session.text.started', { assistantMessageID: 'reply', ordinal: 0 });
  emit('session.text.started', { assistantMessageID: 'reply', ordinal: 1 });
  expect([...chat.streamingMessageIDs()]).toEqual(['reply']);
  emit('session.text.ended', { assistantMessageID: 'reply', ordinal: 0, text: 'First final' });
  expect(chat.streamingMessageIDs().has('reply')).toBe(true);
  emit('session.text.ended', { assistantMessageID: 'reply', ordinal: 1, text: 'Second final' });
  expect(chat.streamingMessageIDs().has('reply')).toBe(false);
  expect(chat.messages().find(message => message.id === 'reply')?.text).toBe('First final\n\nSecond final');
  emit('session.text.delta', { assistantMessageID: 'reply', ordinal: 1, delta: 'duplicate late' });
  expect(chat.streamingMessageIDs().has('reply')).toBe(false);
});

it('an unsettled history snapshot cannot withdraw text already streamed for the same reply', async () => {
  const { chat } = await open(); const normal = read;
  const reply = () => chat.messages().find(message => message.id === 'reply');
  const refetch = async (row: Record<string, unknown>) => {
    read = path => path.includes('/message?') ? { data: [{ id: 'reply', type: 'assistant', ...row }, { id: 'initial', type: 'assistant', text: 'initial' }] } : normal(path);
    for (const listener of h.listeners.get('runtime.event') ?? []) listener({ ...issuedStream(h.call), type: 'reconnected' });
    await vi.advanceTimersByTimeAsync(120); await flush();
  };
  const tool = { type: 'tool', id: 'call', name: 'shell', state: { status: 'completed', output: 'done' } };
  emit('session.text.started', { assistantMessageID: 'reply', ordinal: 0 });
  emit('session.text.delta', { assistantMessageID: 'reply', ordinal: 0, delta: 'Streamed' });
  await refetch({ content: [] });
  expect(reply()?.text).toBe('Streamed');
  await refetch({ content: [{ type: 'text', text: '' }] });
  expect(reply()?.text).toBe('Streamed');
  emit('session.text.delta', { assistantMessageID: 'reply', ordinal: 0, delta: ' paragraph' });
  await vi.advanceTimersByTimeAsync(32);
  expect(reply()?.text).toBe('Streamed paragraph');
  emit('session.text.ended', { assistantMessageID: 'reply', ordinal: 0, text: 'Streamed paragraph.' });
  emit('session.tool.input.started', { assistantMessageID: 'reply', id: 'call', name: 'shell' });
  await vi.advanceTimersByTimeAsync(32);
  await refetch({ content: [{ type: 'text', text: 'Streamed' }, tool] });
  expect(reply()?.text).toBe('Streamed paragraph.');
  expect(reply()?.tools).toEqual([tool]);
  await refetch({ content: [{ type: 'text', text: 'Streamed paragraph.' }, tool] });
  expect(reply()?.text).toBe('Streamed paragraph.');
  await refetch({ finish: 'tool-calls', time: { created: 1, completed: 2 }, content: [{ type: 'text', text: 'Settled.' }, tool] });
  expect(reply()?.text).toBe('Settled.');
});

it('ending one text part does not disturb another message or publish a duplicate membership', async () => {
  const { chat } = await open(); const publishes = changes(chat.streamingMessageIDs);
  emit('session.text.started', { assistantMessageID: 'first', ordinal: 0 });
  emit('session.text.started', { assistantMessageID: 'first', ordinal: 1 });
  emit('session.text.delta', { assistantMessageID: 'second', ordinal: 0, delta: 'Second' });
  expect(publishes).toHaveLength(2);
  emit('session.text.ended', { assistantMessageID: 'first', ordinal: 1, text: 'One' });
  expect(publishes).toHaveLength(2);
  emit('session.text.ended', { assistantMessageID: 'first', ordinal: 0, text: 'Zero' });
  expect([...chat.streamingMessageIDs()]).toEqual(['second']); expect(publishes).toHaveLength(3);
  emit('session.text.ended', { assistantMessageID: 'first', ordinal: 0, text: 'Zero' }); expect(publishes).toHaveLength(3);
});

it('100 tokens and repeated starts do not republish streaming selection Sets or trigger history requests', async () => {
  const { chat } = await open(); h.call.mockClear(); const publishes = changes(chat.streamingMessageIDs);
  emit('session.text.started', { assistantMessageID: 'reply', ordinal: 0 }); const selected = chat.streamingMessageIDs();
  for (let i = 0; i < 100; i++) { emit('session.text.started', { assistantMessageID: 'reply', ordinal: 0 }); emit('session.text.delta', { assistantMessageID: 'reply', ordinal: 0, delta: 'a' }); }
  await vi.advanceTimersByTimeAsync(32);
  expect(chat.streamingMessageIDs()).toBe(selected); expect(publishes).toHaveLength(1);
  expect(h.call.mock.calls.filter(([name]) => name === 'runtime.request')).toHaveLength(0);
  emit('session.text.ended', { assistantMessageID: 'reply', ordinal: 0, text: 'a'.repeat(100) }); expect(publishes).toHaveLength(2);
});

it('does not infer per-message streaming from SSE, busy, reasoning or tools; terminal events clear true text streams', async () => {
  const { chat } = await open(); const empty = chat.streamingMessageIDs();
  emit('server.connected'); emit('session.execution.started');
  emit('session.reasoning.delta', { assistantMessageID: 'reason', ordinal: 0, delta: 'thinking' });
  emit('session.tool.input.started', { assistantMessageID: 'tool', id: 'call', name: 'shell' });
  emit('session.text.delta', { assistantMessageID: 'invalid', ordinal: 0 });
  expect(chat.streamingMessageIDs()).toBe(empty);
  for (const terminal of ['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted', 'session.idle', 'session.error']) {
    emit('session.text.delta', { assistantMessageID: terminal, ordinal: 0, delta: 'real' });
    expect(chat.streamingMessageIDs().size).toBe(1); emit(terminal); expect(chat.streamingMessageIDs().size).toBe(0);
  }
});

it('contact bubble delta/done tracks each real bubble independently, not turn busy', async () => {
  const { chat } = await open(true); const send = (type: string, data: Record<string, unknown>) => emit(type, { assistantID: 'bot', ...data }, 'global');
  send('yuri:contact-turn-start', { turnID: 'turn' }); expect(chat.streamingMessageIDs().size).toBe(0);
  send('yuri:contact-bubble-delta', { turnID: 'turn', bubbleIndex: 0, delta: 'First', done: false, occurredAt: 100 });
  send('yuri:contact-bubble-delta', { turnID: 'turn', bubbleIndex: 1, delta: 'Second', done: false });
  send('yuri:contact-bubble-delta', { turnID: 'turn', bubbleIndex: 0, delta: '', done: true, occurredAt: 200 });
  expect([...chat.streamingMessageIDs()]).toEqual(['turn:bubble:2']);
  expect(chat.messages().find(message => message.id === 'turn:bubble:1')).toMatchObject({
    text: 'First', contextRaw: { assistantID: 'bot', role: 'assistant', turnID: 'turn', createdAt: 100 },
  });
  send('yuri:contact-turn-end', { turnID: 'turn', status: 'complete' }); expect(chat.streamingMessageIDs().size).toBe(0);
});

it.each([false, true])('keeps a completed Bot reply at the tail of partial history (first read lags: %s)', async laggingRead => {
  const normal = read, turnID = 'question', replyID = `${turnID}:bubble:1`;
  const question = { messageID: turnID, role: 'user', ordinal: 30, turnID, parts: [{ type: 'text', text: 'Question' }] };
  const reply = { messageID: replyID, role: 'assistant', ordinal: 31, turnID, status: 'complete', parts: [{ type: 'text', text: 'Short reply.' }] };
  const history = Array.from({ length: 29 }, (_, index) => ({ messageID: `older-${index}`, role: 'user', ordinal: index + 1, text: 'Older' }));
  let page = { messages: [...history, question], complete: false, nextCursor: 'older-page', generation: 1, revision: 1 };
  read = path => path.includes('/contact/messages') ? page : normal(path);
  const { chat } = await open(true);
  const { createNativeHistoryRows } = await import('./history-rows');
  const project = createNativeHistoryRows('bot');
  const send = (type: string, data: Record<string, unknown> = {}) => emit(type, { assistantID: 'bot', turnID, ...data }, 'global');
  send('yuri:contact-turn-start');
  send('yuri:contact-bubble-delta', { bubbleIndex: 0, delta: 'Short reply.', done: false });
  await vi.advanceTimersByTimeAsync(32);
  expect(project(chat.visibleMessages()).slice(-2).map(row => row.key)).toEqual([turnID, replyID]);
  const committedPage = { ...page, messages: [...history.slice(1), question, reply], revision: 2 };
  if (!laggingRead) page = committedPage;
  send('yuri:contact-bubble-delta', { bubbleIndex: 0, delta: '', done: true });
  send('yuri:contact-turn-end', { status: 'complete' });
  await vi.advanceTimersByTimeAsync(120);
  expect(project(chat.visibleMessages()).at(-1)?.key).toBe(replyID);
  if (laggingRead) {
    page = committedPage;
    send('yuri:assistants-changed');
    await vi.advanceTimersByTimeAsync(120);
  }
  const rows = project(chat.visibleMessages());
  expect(rows.slice(-2).map(row => row.key)).toEqual([turnID, replyID]);
  expect(rows.at(-1)?.head).toMatchObject({ ordinal: 31, text: 'Short reply.', contextRaw: { status: 'complete' } });
  expect(rows.filter(row => row.key === replyID)).toHaveLength(1);
  expect(rows[0]?.key).toBe('older-0');
});

it('a new empty contact generation clears real bubble streaming and resolves only the new empty snapshot', async () => {
  const { chat } = await open(true); const before = chat.historyGeneration();
  emit('yuri:contact-bubble-delta', { assistantID: 'bot', turnID: 'turn', bubbleIndex: 0, delta: 'Real', done: false }, 'global');
  expect(chat.streamingMessageIDs().size).toBe(1);
  const normal = read;
  read = path => path.includes('/contact/messages') ? { messages: [], complete: true, generation: 2, revision: 1 } : normal(path);
  await chat.load(false, ['messages']);
  expect(chat.historyGeneration()).toBe(before + 1); expect(chat.messagesResolved()).toBe(true);
  expect(chat.messages()).toEqual([]); expect(chat.streamingMessageIDs().size).toBe(0);
});

const contactTurn = (id: string, status: 'running' | 'queued', admittedAt: number) => ({ turnID: `turn-${id}`, messageID: id, status, admittedAt });
const contactLane = (revision: number, ...activeContactTurns: ReturnType<typeof contactTurn>[]) => ({
  revision, assistants: [{ id: 'bot', working: activeContactTurns.length > 0, activeContactTurn: activeContactTurns[0] ?? null, activeContactTurns }],
});
const contactUser = (id: string, ordinal: number, role = 'user', assistantID = 'bot') => ({
  messageID: id, assistantID, role, turnID: `turn-${id}`, ordinal, text: id,
});

it('marks only authoritative waiting Bot rows; live ends and stale snapshots cannot re-add a marker', async () => {
  const fallback = read, head = contactTurn('head', 'queued', 1), next = contactTurn('next', 'queued', 2), later = contactTurn('later', 'queued', 3);
  const history = { messages: [contactUser('head', 1), contactUser('next', 2), contactUser('later', 3), contactUser('peer', 4, 'peer'), contactUser('other', 5, 'user', 'other-bot')], complete: true, generation: 1, revision: 1 };
  let snapshot: unknown = { revision: 1, assistants: [{ id: 'bot', working: true, activeContactTurn: head }] };
  read = path => path.endsWith('/assistants/snapshot') ? snapshot : path.includes('/contact/messages') ? history : fallback(path);
  const { chat } = await open(true);
  const marked = () => chat.messages().filter(message => chat.queuedAssistantTurn!(message)).map(message => message.id);
  expect(marked()).toEqual([]);
  snapshot = contactLane(2, head, next, later, contactTurn('peer', 'queued', 4), contactTurn('other', 'queued', 5));
  await chat.load(false, ['status']);
  expect(marked()).toEqual(['next', 'later']);

  const stale = deferred<unknown>(); snapshot = stale.promise;
  const reading = chat.load(false, ['status']);
  emit('yuri:contact-turn-end', { assistantID: 'another-bot', turnID: head.turnID }, 'global');
  emit('yuri:contact-turn-end', { assistantID: 'bot', turnID: 'retired-turn' }, 'global');
  expect(marked()).toEqual(['next', 'later']);
  emit('yuri:contact-turn-end', { assistantID: 'bot', turnID: head.turnID }, 'global');
  expect(marked()).toEqual([]);
  emit('yuri:assistants-changed', { revision: 3 }, 'global');
  stale.resolve(contactLane(2, head, next, later));
  await reading;
  expect(marked()).toEqual([]);
  snapshot = contactLane(2, head, next, later);
  await vi.advanceTimersByTimeAsync(120);
  expect(marked()).toEqual([]);
  snapshot = contactLane(3, { ...next, status: 'running' }, later);
  await chat.load(false, ['status']);
  expect(marked()).toEqual(['later']);

  const normal = read;
  read = path => { if (path.endsWith('/assistants/snapshot')) throw new Error('fixture offline'); return normal(path); };
  await chat.load(false, ['status']);
  expect(marked()).toEqual(['later']);
  emit('yuri:contact-turn-end', { assistantID: 'bot', turnID: later.turnID }, 'global');
  expect(marked()).toEqual([]);
});

it('waits for both Bot history and queue authority after sending; a live start alone does not mark the row', async () => {
  const fallback = read, head = contactTurn('head', 'running', 1), pending = deferred<unknown>(), status = deferred<unknown>();
  let sentID = '', acknowledged = false;
  read = (path, method, body) => {
    if (path.endsWith('/bot/messages') && method === 'POST') {
      sentID = (body as { messageID: string }).messageID;
      return pending.promise;
    }
    if (path.includes('/contact/messages')) return { messages: [contactUser('head', 1), ...(acknowledged ? [contactUser(sentID, 2)] : [])], complete: true, generation: 1, revision: acknowledged ? 2 : 1 };
    if (path.endsWith('/assistants/snapshot')) return acknowledged ? status.promise : contactLane(1, head);
    return fallback(path);
  };
  const { chat } = await open(true);
  const marked = () => chat.messages().filter(message => chat.queuedAssistantTurn!(message)).map(message => message.id);
  chat.setDraftText('Queued question');
  const sending = chat.send();
  await flush();
  expect(sentID, chat.error()).not.toBe('');
  expect(marked()).toEqual([]);
  const waiting = contactTurn(sentID, 'queued', 2);
  emit('yuri:contact-turn-start', { assistantID: 'bot', turnID: waiting.turnID, messageID: sentID }, 'global');
  expect(marked()).toEqual([]);
  acknowledged = true;
  pending.resolve({ admitted: true, messageID: sentID });
  await flush();
  expect(chat.messages().some(message => message.id === sentID)).toBe(true);
  expect(marked()).toEqual([]);
  status.resolve(contactLane(2, head, waiting));
  expect(await sending).toBe(true);
  expect(marked()).toEqual([sentID]);
});

it('adopts queue markers on a history prepend without rereading status or deriving them from streamed text', async () => {
  const normal = read;
  read = path => path.endsWith('/assistants/snapshot') ? contactLane(2, contactTurn('head', 'running', 1), contactTurn('older-waiter', 'queued', 2))
    : path.includes('/contact/messages') ? { messages: path.includes('&before=')
      ? [contactUser('head', 1), contactUser('older-waiter', 2)]
      : [contactUser('newer-history', 3)], complete: path.includes('&before='), nextCursor: 'older-cursor', generation: 1, revision: 2 }
    : normal(path);
  const { chat } = await open(true);
  const marked = () => chat.messages().filter(message => chat.queuedAssistantTurn!(message)).map(message => message.id);
  expect(marked()).toEqual([]);
  h.call.mockClear();
  await chat.loadOlder();
  expect(marked()).toEqual(['older-waiter']);
  expect(h.call.mock.calls.filter(([name]) => name === 'runtime.request').map(([, input]) => input.path))
    .toEqual(['/api/yuri/assistants/bot/contact/messages?limit=30&before=older-cursor']);
  h.call.mockClear();
  for (let index = 0; index < 50; index++) emit('yuri:contact-bubble-delta', {
    assistantID: 'bot', turnID: 'turn-head', bubbleIndex: 0, delta: 'a', done: false,
  }, 'global');
  await vi.advanceTimersByTimeAsync(120);
  expect(marked()).toEqual(['older-waiter']);
  expect(h.call.mock.calls.filter(([name]) => name === 'runtime.request')).toEqual([]);
});

it('clears true streaming on hide/background/cleanup and immediately fences Host reset resolution', async () => {
  const { state, chat } = await open();
  emit('session.text.delta', { assistantMessageID: 'reply', ordinal: 0, delta: 'text' });
  chat.active.set(false); expect(chat.streamingMessageIDs().size).toBe(0);
  h.disposers[0](); chat.active.set(true); expect(chat.streamingMessageIDs().size).toBe(0);
  emit('session.text.delta', { assistantMessageID: 'next', ordinal: 0, delta: 'text' });
  h.lifecycle = 'background'; expect(chat.streamingMessageIDs().size).toBe(0); h.disposers[0](); h.lifecycle = 'active';
  expect(chat.streamingMessageIDs().size).toBe(0);
  const before = chat.historyGeneration(); await state.loadConnections({ forceReconnect: true });
  expect(chat.messagesResolved()).toBe(false); expect(chat.historyGeneration()).toBe(before + 1); expect(chat.streamingMessageIDs().size).toBe(0);
});

it('committed reset is unresolved and does not increment twice for the same committed boundary', async () => {
  const { chat } = await open(); const before = chat.historyGeneration();
  emit('session.revert.committed', { to: 'initial' });
  expect(chat.messagesResolved()).toBe(false); expect(chat.historyGeneration()).toBe(before + 1);
  emit('session.revert.committed', { to: 'initial' }); expect(chat.historyGeneration()).toBe(before + 1);
});

it('an anonymous committed repair stays unresolved through hydration failure, then resolves its successful empty rebuild', async () => {
  const { chat } = await open(); const before = chat.historyGeneration(), normal = read;
  emit('session.revert.committed'); emit('session.revert.committed');
  expect(chat.historyGeneration()).toBe(before + 1); expect(chat.messagesResolved()).toBe(false);
  read = path => { if (path.includes('/message?')) throw new Error('fixture rebuild offline'); return normal(path); };
  await chat.load(false, ['messages']); expect(chat.messagesResolved()).toBe(false);
  read = path => path.includes('/message?') ? page([]) : normal(path);
  await chat.load(false, ['messages']);
  expect(chat.messagesResolved()).toBe(true); expect(chat.messages()).toEqual([]); expect(chat.historyGeneration()).toBe(before + 1);
});

it('a pre-reset GET cannot restore resolved success after the Host authority has retired', async () => {
  const { state, chat } = await open(); const gate = deferred<unknown>(), normal = read;
  read = path => path.includes('/message?') ? gate.promise : normal(path);
  const pending = chat.load(false, ['messages']); await flush();
  const before = chat.historyGeneration(); const reconnect = state.loadConnections({ forceReconnect: true });
  expect(chat.messagesResolved()).toBe(false); expect(chat.historyGeneration()).toBe(before + 1);
  gate.resolve(page(['stale-host'])); await pending; await reconnect;
  expect(chat.messagesResolved()).toBe(false); expect(chat.messages().map(message => message.id)).toEqual(['initial']);
});
