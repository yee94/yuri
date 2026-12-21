import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureIssuedStream, issuedStream, resetIssuedStreams } from './tests/session-stream-fixture';

const harness = vi.hoisted(() => ({
  listeners: new Map<string, Set<(payload: unknown) => void>>(), cleanups: [] as Array<() => void>,
  effects: [] as Array<() => void | (() => void)>, disposers: [] as Array<() => void>,
  lifecycle: 'active', locale: 'en-US', call: vi.fn(), storage: new Map<string, string>(), getItem: vi.fn(), setItem: vi.fn(),
}));
vi.mock('nsh', () => ({
  batch: <T>(work: () => T) => work(),
  Storage: { getItem: harness.getItem, setItem: harness.setItem },
  signal: <T>(initial: T) => { let value = initial; return Object.assign(() => value, { set: (next: T) => { value = next; } }); },
  lifecycle: () => harness.lifecycle,
  locale: () => harness.locale,
  untracked: <T>(work: () => T) => work(),
  effect: (work: () => void | (() => void)) => { harness.effects.push(work); const stop = work(); if (stop) harness.disposers.push(stop); },
  cleanup: (work: () => void) => harness.cleanups.push(work),
  host: {
    available: () => true, call: harness.call,
    on: (name: string, work: (payload: unknown) => void) => {
      const listeners = harness.listeners.get(name) ?? new Set(); listeners.add(work); harness.listeners.set(name, listeners);
      return () => { listeners.delete(work); };
    },
  },
}));
const emit = (type: string, body: Record<string, unknown>, key = 'chat') => {
  if (type === 'server.connected') for (const listener of harness.listeners.get('runtime.event') ?? []) listener({ ...issuedStream(harness.call, key), type: 'reconnected' });
  for (const listener of harness.listeners.get('runtime.event') ?? []) listener({ ...issuedStream(harness.call, key), data: JSON.stringify({ type, data: body }) });
};
const flush = async () => { for (let count = 0; count < 40; count++) await Promise.resolve(); };
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
const target = { kind: 'session' as const, id: 's', title: 'Session', directory: '/repo' };
const fixtureScope = { hostID: 'one', lease: 'one-lease' };
const bindGlobalFixture = (expectedHost = fixtureScope) => captureIssuedStream(harness.call, { key: 'global', expectedHost });
let handle: (path: string, method: string, body: unknown) => unknown;
let transport: 'relay' | undefined;
beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers(); harness.lifecycle = 'active'; harness.locale = 'en-US';
  transport = undefined;
  resetIssuedStreams(harness.call);
  harness.listeners.clear(); harness.cleanups = []; harness.effects = []; harness.disposers = [];
  harness.storage.clear();
  harness.getItem.mockReset().mockImplementation(async (key: string) => harness.storage.get(key) ?? null);
  harness.setItem.mockReset().mockImplementation(async (key: string, value: string) => { harness.storage.set(key, value); });
  handle = (path) => {
    if (path === '/api/debug/location') return [];
    if (path.includes('/message?')) return { data: [{ id: 'history', type: 'assistant', content: [{ type: 'tool', state: { status: 'running' } }] }] };
    if (path === '/api/session/active') return {};
    const session = path.match(/^\/api\/session\/([^/?]+)\?/);
    if (session) return { id: decodeURIComponent(session[1]!) };
    if (path.includes('/inbox?') || path.includes('/form?') || path.includes('/permission/request?')) return [];
    if (path.includes('/contact/messages')) return { messages: [], complete: true, generation: 1, revision: 1 };
    if (path.endsWith('/assistants/snapshot')) return { assistants: [{ id: 'bot', sessionID: null, sessionGeneration: 2, working: false }] };
    return null;
  };
  harness.call.mockReset().mockImplementation(async (name, input) => {
    if (name === 'runtime.stream') captureIssuedStream(harness.call, input);
    if (name === 'connection.list') return { connections: [{ id: 'one', url: 'https://host.example', label: 'Host', lastUsedAt: 0, ...(transport ? { transport } : {}) }], selected: 'one', runtimeScope: fixtureScope };
    if (name === 'runtime.request') return { status: 200, body: await handle(input.path, input.method, input.body) };
    return true;
  });
});
afterEach(() => { harness.disposers.forEach(stop => stop()); harness.cleanups.forEach(stop => stop()); vi.useRealTimers(); });
const requests = () => harness.call.mock.calls.filter(([name]) => name === 'runtime.request').map(([, input]) => input);

describe('Relay chat startup', () => {
  it('loads metadata and history together after first ready with one history request', async () => {
    transport = 'relay';
    const state = await import('./state'); await state.loadConnections();
    const meta = deferred<unknown>(), page = deferred<unknown>(), normal = handle;
    handle = (path, method, body) => path.includes('/message?') ? page.promise : /^\/api\/session\/s\?/.test(path) ? meta.promise : normal(path, method, body);
    const chat = state.createChat(target); await flush();
    emit('server.connected', {}); await flush();
    const pageReads = () => requests().filter(input => input.path.includes('/message?'));
    expect(pageReads()).toHaveLength(1);
    expect(requests().some(input => /^\/api\/session\/s\?/.test(input.path))).toBe(true);
    expect(chat.messagesResolved()).toBe(false);
    page.resolve({ data: [{ id: 'history', type: 'user', text: 'initial' }] }); await flush();
    expect(chat.messagesResolved()).toBe(false);
    meta.resolve({ id: 's' }); await flush(); await vi.advanceTimersByTimeAsync(250);
    expect(chat.messages()[0]?.text).toBe('initial');
    expect(pageReads()).toHaveLength(1);
  });

  it('falls back to HTTP when first ready is late and still reconciles the gap', async () => {
    transport = 'relay';
    const state = await import('./state'); await state.loadConnections();
    const chat = state.createChat(target); await vi.advanceTimersByTimeAsync(150);
    const pageReads = () => requests().filter(input => input.path.includes('/message?'));
    expect(chat.messagesResolved()).toBe(true);
    expect(pageReads()).toHaveLength(1);
    emit('server.connected', {}); await vi.advanceTimersByTimeAsync(120);
    expect(pageReads()).toHaveLength(2);
  });

  it('shows a known delivered user message before history returns and reconciles the same id', async () => {
    transport = 'relay';
    const state = await import('./state'); await state.loadConnections();
    const normal = handle;
    handle = (path, method, body) => path.includes('/inbox?') ? [{ id: 'delivered', sessionID: 's', type: 'user', payload: { text: 'From another client', files: [{ uri: 'file:///repo/image.png', name: 'image.png' }] } }] : normal(path, method, body);
    const beforeInboxDelivery = vi.fn();
    const chat = state.createChat(target, { beforeInboxDelivery });
    emit('server.connected', {}); await flush();
    const page = deferred<unknown>();
    handle = (path, method, body) => path.includes('/message?') ? page.promise : normal(path, method, body);
    const read = chat.load(false, ['messages']); await flush();
    emit('session.inbox.delivered', { sessionID: 's', inboxID: 'delivered' });
    expect(beforeInboxDelivery).toHaveBeenCalledTimes(1);
    expect(chat.inbox()).toEqual([]);
    expect(chat.messages().at(-1)).toMatchObject({ id: 'delivered', text: 'From another client', files: [{ uri: 'file:///repo/image.png', name: 'image.png' }] });
    page.resolve({ data: [{ id: 'delivered', type: 'user', text: 'Authoritative text' }, { id: 'history', type: 'assistant' }] }); await read;
    expect(chat.messages().filter(row => row.id === 'delivered').map(row => row.text)).toEqual(['Authoritative text']);
  });
});

describe('production root error ownership', () => {
  it('renders only localized safe summaries and never grants retry to an unknown mutation outcome', async () => {
    const state = await import('./state'); await state.loadConnections();
    await state.run(async () => { throw new Error('HTTP 500 https://private.example /host/path bearer=secret stack'); });
    expect(state.app.error()).toBe('The operation could not complete. Try again, or close this notice and recover from the original page.');
    expect(state.rootErrorFeedback()?.retry).toBeUndefined();
    state.rootErrorActions.dismiss(state.rootErrorFeedback()!.id);
    expect(state.rootErrorFeedback()?.visible).toBe(false);
    harness.locale = 'zh-CN';
    await (await import('./i18n')).ensureLocaleLoaded('zh-CN');
    state.report(Object.assign(new Error("nsh/host: 'connection.list' not granted: add it to capabilities.host /host/private bearer=secret"), { code: 'ERR_ACCESS_DENIED' }));
    expect(state.app.error()).toBe('此版本缺少所需权限。请更新应用后重试。');
    expect(state.rootErrorFeedback()?.retry).toBeUndefined();
  }, 20_000);
  it('captures original recovery; another successful action does not clear the failure', async () => {
    const state = await import('./state'); await state.loadConnections();
    const recover = vi.fn(async () => {});
    await state.run(async () => { throw new Error('read failed'); }, { retry: recover });
    await state.run(async () => {});
    expect(state.rootErrorFeedback()?.retry).toBe(recover);
    await state.rootErrorActions.retry(state.rootErrorFeedback()!.id);
    expect(recover).toHaveBeenCalledTimes(1); expect(state.app.error()).toBe('');
  });
  it('rejects stale same-Host lease and A→B→A failures before they can replace a new notice', async () => {
    const state = await import('./state'); await state.loadConnections();
    let reject!: (error: unknown) => void;
    const old = state.run(() => new Promise((_resolve, no) => { reject = no; }));
    state.app.runtimeScope.set({ hostID: 'one', lease: 'two-lease' });
    await state.run(async () => { throw new Error('current failure'); });
    const latest = state.rootErrorFeedback(); reject(new Error('late old lease')); await old;
    expect(state.rootErrorFeedback()).toBe(latest);
    const aba = state.run(() => new Promise((_resolve, no) => { reject = no; }));
    state.app.runtimeScope.set({ hostID: 'two', lease: 'two' });
    state.app.runtimeScope.set({ hostID: 'one', lease: 'third-lease' });
    reject(new Error('late A')); await aba; expect(state.rootErrorFeedback()).toBe(latest);
  });
  it('captures page-operation lifetime at dispatch and rejects a callback after hide/reopen', async () => {
    const state = await import('./state'); await state.loadConnections();
    let generation = 1, reject!: (error: unknown) => void;
    const stop = state.registerFeedbackPageOwner(() => { const captured = generation; return () => captured === generation; });
    const pending = state.run(() => new Promise((_resolve, no) => { reject = no; }));
    generation += 2; reject(new Error('old page')); await pending;
    expect(state.rootErrorFeedback()).toBeNull(); stop();
  });
  it('a new captured attachment retirement failure replaces a closed notice and retries only its exact old cleanup', async () => {
    const state = await import('./state'), { createAttachmentPick } = await import('./attachment-pick'); await state.loadConnections();
    state.report(new Error('old failure')); const old = state.rootErrorFeedback()!; state.rootErrorActions.dismiss(old.id);
    const scope = state.app.runtimeScope()!, pending = deferred<unknown>(); let fails = true;
    const call = vi.fn(async (name: string, _body: Record<string, unknown>) => {
      if (name === 'runtime.pickAttachment') return pending.promise;
      if (name === 'runtime.cancelAttachment') { if (fails) throw new Error('private retirement stack'); return true; }
      throw new Error('Unexpected attachment call');
    });
    const picker = createAttachmentPick({ target: { kind: 'session', id: 's' }, current: () => true, call, busy: () => {},
      failed: (phase, failure, retirement) => { if (phase === 'cancel' && retirement) state.reportOwnedError(failure, retirement, 'chat.attachments.retirementPending'); } });
    const flight = picker.pick({ scope, current: () => true }, 'files'); await flush();
    picker.dispose(); await flush();
    const next = state.rootErrorFeedback()!;
    expect(next.id).not.toBe(old.id); expect(next.visible).toBe(true);
    expect(next.message).toBe('Attachment retirement is unconfirmed. Tap Attach again to retry. No files were deleted.');
    expect(next.retry).toBeTypeOf('function'); fails = false;
    await state.rootErrorActions.retry(next.id);
    const cancels = call.mock.calls.filter(([name]) => name === 'runtime.cancelAttachment');
    expect(cancels).toHaveLength(2); expect(cancels[1][1]).toEqual(cancels[0][1]); expect(cancels[1][1].expectedHost).toEqual(scope);
    expect(state.rootErrorFeedback()).toBeNull(); pending.resolve(null); await flight;
  });
  it('retirement reporting never captures a replacement Host or lease at failure time', async () => {
    const state = await import('./state'); await state.loadConnections();
    const scope = state.app.runtimeScope()!, retry = vi.fn(async () => {}), owner = { scope, current: () => true, retry };
    state.app.runtimeScope.set({ hostID: 'other', lease: 'B' });
    state.report(new Error('new Host failure')); const latest = state.rootErrorFeedback();
    state.reportOwnedError(new Error('old cleanup failure'), owner, 'chat.attachments.retirementPending');
    expect(state.rootErrorFeedback()).toBe(latest);
    state.app.runtimeScope.set({ hostID: scope.hostID, lease: 'A-new' });
    state.reportOwnedError(new Error('old cleanup failure'), owner, 'chat.attachments.retirementPending');
    expect(state.rootErrorFeedback()).toBe(latest); expect(retry).not.toHaveBeenCalled();
  });
});

describe('production session attachment citations', () => {
  it('inserts citations at the selection, persists them and keeps both removal paths linked', async () => {
    const state = await import('./state'); await state.loadConnections();
    const chat = state.createChat(target); chat.active.set(true); await chat.restoreDraft();
    chat.setDraftText('See this');
    const picked = chat.captureAttachment(undefined, { start: 4, end: 8 });
    expect(picked.adopt([
      { uri: 'file:///host/one.png', name: 'diagram.png', mime: 'image/png' },
      { uri: 'file:///host/two.pdf', name: 'report.pdf', mime: 'application/pdf' },
    ])).toBe(true);
    expect(chat.draft()).toBe('See [\u2003diagram.png] [\u2003report.pdf] ');
    await picked.commit();
    const reopened = state.createChat(target); reopened.active.set(true); await reopened.restoreDraft();
    expect(reopened.draft()).toBe(chat.draft());
    const change = reopened.editAttachmentCitations(reopened.draft().replace('diagram', 'diagra'));
    expect(change?.text).toBe('See [\u2003report.pdf] ');
    expect(reopened.attachments().map(file => file.name)).toEqual(['report.pdf']);
    reopened.removeAttachment(reopened.attachments()[0]!);
    expect(reopened.draft().trim()).toBe('See');
    expect(reopened.attachments()).toEqual([]);
  });

  it('sends the host image path and preserves the display names when editing a queued prompt', async () => {
    const state = await import('./state'); await state.loadConnections();
    const { inboxDraft } = await import('./inbox');
    const chat = state.createChat(target); chat.active.set(true); await chat.restoreDraft();
    chat.setDraftText('See');
    const picked = chat.captureAttachment();
    expect(picked.adopt([
      { uri: 'file:///host/photo%20one.png', name: 'diagram.png', mime: 'image/png' },
      { uri: 'file:///host/report.pdf', name: 'report.pdf', mime: 'application/pdf' },
    ])).toBe(true);
    const original = chat.draft(), normal = handle;
    handle = (path, method, body) => path.includes('/prompt?')
      ? { id: (body as { id: string }).id, sessionID: target.id, type: 'user', payload: body }
      : normal(path, method, body);
    expect(await chat.send({ delivery: 'queue' })).toBe(true);
    const payload = requests().find(input => input.path.includes('/prompt?')).body;
    expect(payload.text.trim()).toBe('See [/host/photo one.png] [report.pdf]');
    expect(inboxDraft({ payload }, { directory: target.directory }).text).toBe(original);
    expect(chat.attachments()).toEqual([]);
  });
});

describe('native assistant read receipts', () => {
  it('confirms a loaded reply only while viewing the latest messages and deduplicates stale snapshots', async () => {
    const state = await import('./state'); await state.loadConnections();
    const position = (ordinal: number, messageID: string, generation = 1) => ({ generation, ordinal, messageID });
    const read = position(3, 'loaded-reply');
    let unread = position(5, 'not-loaded');
    const normal = handle;
    const row = (ordinal: number, messageID: string, content: string, status = 'complete') => ({
      ordinal, messageID, assistantID: 'bot', role: 'assistant', status, parts: [{ type: 'text', text: content }],
    });
    let generation = 1, viewingLatest = false, nextReply = false, writeFailed = false;
    handle = (path, method, body) => {
      if (path.endsWith('/contact/read')) {
        if (writeFailed) throw new Error('Host unavailable');
        return { assistantID: 'bot', changed: true, unreadCount: 1, readWatermark: body, readTip: unread, revision: 6 };
      }
      if (path.endsWith('/assistants/snapshot')) return { revision: 5, assistants: [{ id: 'bot', unreadCount: 2, readWatermark: position(2, 'prior'), readTip: unread }] };
      if (path.includes('/contact/messages')) return { generation, revision: 5, complete: true,
        messages: [row(3, 'loaded-reply', 'Hello'), row(4, 'streaming', 'In progress', 'streaming'), row(5, 'settle', 'oc.settle.done'),
          ...(nextReply ? [row(6, 'next-reply', 'Next')] : [])] };
      return normal(path, method, body);
    };
    const chat = state.createChat({ kind: 'assistant', id: 'bot', title: 'Bot', directory: '' },
      { canMarkAssistantRead: () => viewingLatest });
    const receipts = () => requests().filter(input => input.path.endsWith('/contact/read'));
    await flush();
    expect(chat.messages().some(message => message.id === 'loaded-reply')).toBe(true);
    expect(receipts()).toEqual([]);

    viewingLatest = true;
    generation = 2;
    await chat.load(); await flush();
    expect(receipts()).toEqual([]);
    generation = 1;
    const reopened = state.createChat({ kind: 'assistant', id: 'bot', title: 'Bot', directory: '' },
      { canMarkAssistantRead: () => viewingLatest });
    await flush();
    expect(receipts()).toEqual([expect.objectContaining({
      method: 'POST', path: '/api/yuri/assistants/bot/contact/read', body: read, expectedHost: fixtureScope,
    })]);
    for (let index = 0; index < 50; index++) await reopened.load();
    expect(receipts()).toHaveLength(1);

    nextReply = true; unread = position(6, 'next-reply');
    harness.lifecycle = 'inactive';
    await reopened.load(); await flush();
    expect(receipts()).toHaveLength(1);
    harness.lifecycle = 'active'; writeFailed = true;
    await reopened.load(); await flush();
    expect(receipts().map(input => input.body)).toEqual([read, unread]);
    writeFailed = false;
    await vi.advanceTimersByTimeAsync(14_999);
    expect(receipts()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await reopened.load(); await flush();
    expect(receipts().map(input => input.body)).toEqual([read, unread, unread]);
  });
});

describe('production contact attachment pipeline', () => {
  const botTarget = { kind: 'assistant' as const, id: 'bot', title: 'Bot', directory: '' };
  const descriptor = (mime: string, filename: string) => ({ type: 'file' as const, attachmentID: `att_${filename.replace(/\W/g, '_')}`, sha256: 'a'.repeat(64), size: 12, mime, filename, generation: 1 });
  it('offers the exact durable message ID to contact presentation before POST and sends even if presentation fails', async () => {
    const state = await import('./state'); await state.loadConnections();
    const chat = state.createChat(botTarget); await chat.draftReady; await chat.load(false, ['messages']);
    chat.setDraftText('hello');
    const revision = chat.draftRevision(), normal = handle;
    const onContactDispatch = vi.fn(() => { throw new Error('presentation unavailable'); });
    let received: unknown;
    handle = (path, method, body) => {
      if (!path.endsWith('/bot/messages') || method !== 'POST') return normal(path, method, body);
      const receipt = body as { messageID: string; parts: unknown[] };
      received = { callback: [...onContactDispatch.mock.calls], receipt };
      return { admitted: true, messageID: receipt.messageID };
    };
    expect(await chat.send({ onContactDispatch })).toBe(true);
    const [{ body }] = requests().filter(input => input.method === 'POST');
    expect(received).toEqual({ callback: [[body.messageID, 'hello', revision, []]], receipt: body });
    expect(chat.draft()).toBe('');
  });
  it.each([['image/png', 'photo.png'], ['application/pdf', 'report.pdf']])('adopts %s picker descriptor, persists/remounts, sends exact parts and reads contact preview', async (mime, filename) => {
    const state = await import('./state'); await state.loadConnections();
    const first = state.createChat(botTarget); await first.draftReady; await first.load(false, ['messages']);
    const picked = descriptor(mime, filename), selection = first.captureAttachment();
    expect(selection.adopt(picked)).toBe(true);
    first.setDraftText('inspect'); await first.flushDraft();
    const chat = state.createChat(botTarget); await chat.draftReady;
    expect(chat.attachments()).toEqual(first.attachments());
    const file = chat.attachments()[0]!;
    expect(file.kind).toBe('contact'); expect(file.uri).toBeUndefined();
    const { bindContactAttachmentRead } = await import('./resources-request');
    const call = vi.fn(async () => ({ lease: 'preview', kind: 'image', size: 12 }));
    await bindContactAttachmentRead(state.app.runtimeScope(), call)(file, 'read-1');
    expect(call).toHaveBeenCalledWith('resources.read', expect.objectContaining({ source: { kind: 'contact', assistantID: 'bot', descriptor: picked }, expectedHost: state.app.runtimeScope(), requestId: 'read-1' }));
    const normal = handle;
    handle = (path, method, body) => path.endsWith('/bot/messages') && method === 'POST' ? { admitted: true, messageID: (body as { messageID: string }).messageID } : normal(path, method, body);
    const { compileNativePrompt } = await import('./composer');
    const onContactDispatch = vi.fn();
    const revision = chat.draftRevision();
    const sent = await chat.send({ onContactDispatch, prepare: input => compileNativePrompt(input, async () => { throw new Error('unexpected compiler GET'); }) });
    expect(sent, chat.error()).toBe(true);
    const posts = requests().filter(input => input.method === 'POST');
    expect(posts).toHaveLength(1); expect(posts[0].body.parts).toEqual([{ type: 'text', text: 'inspect' }, picked]);
    expect(onContactDispatch).toHaveBeenCalledExactlyOnceWith(posts[0].body.messageID, 'inspect', revision, [picked]);
    expect(JSON.stringify(posts[0].body)).not.toMatch(/file:\/\/|hostID|attachment_upload|"uri"/);
    expect(chat.attachments()).toEqual([]);
  });
  it('unknown send only reconciles, preserves descriptor on read failure/empty, and does not POST twice', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(botTarget); await chat.draftReady; await chat.load(false, ['messages']);
    chat.captureAttachment().adopt(descriptor('image/png', 'photo.png'));
    const normal = handle;
    handle = (path, method, body) => { if (method === 'POST') throw new Error('lost ACK'); return normal(path, method, body); };
    expect(await chat.send()).toBe(false); expect(chat.pendingSend()?.uncertain).toBe(true);
    const remount = state.createChat(botTarget); await remount.draftReady;
    const before = remount.attachments();
    handle = (path, method, body) => { if (path.includes('/contact/messages')) throw new Error('read failed'); return normal(path, method, body); };
    expect(await remount.retrySend()).toBe(false); expect(remount.attachments()).toEqual(before);
    handle = normal; expect(await remount.retrySend()).toBe(false);
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(1);
    expect(remount.pendingSend()?.files).toEqual(before);
  });
  it('rejects cross assistant/Host and stale adoption without touching another draft', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(botTarget); await chat.draftReady; await chat.load(false, ['messages']);
    const selection = chat.captureAttachment();
    const other = state.createChat({ ...botTarget, id: 'other' }); await other.draftReady; other.setDraftText('keep'); await other.flushDraft();
    await state.loadConnections({ forceReconnect: true });
    expect(selection.adopt(descriptor('text/plain', 'a.txt'))).toBe(false);
    expect(other.draft()).toBe('keep'); expect(chat.attachments()).toEqual([]);
  });
  it('unknown receipt recovery keeps newer text and attachments while clearing only the admitted snapshot', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(botTarget); await chat.draftReady; await chat.load(false, ['messages']);
    chat.setDraftText('original'); chat.captureAttachment().adopt(descriptor('image/png', 'old.png'));
    const normal = handle;
    handle = (path, method, body) => { if (method === 'POST') throw new Error('lost ACK'); return normal(path, method, body); };
    expect(await chat.send()).toBe(false); const pending = chat.pendingSend()!;
    chat.setDraftText('newer'); chat.captureAttachment().adopt(descriptor('application/pdf', 'new.pdf'));
    const newer = chat.attachments().find(file => file.name === 'new.pdf');
    handle = (path, method, body) => path.includes('/contact/messages?messageID=') ? { messages: [{ messageID: pending.id, ordinal: 1, role: 'user', parts: [{ type: 'text', text: 'original' }] }], complete: true, generation: 1, revision: 1 } : normal(path, method, body);
    expect(await chat.recoverPendingSend()).toBe(true);
    expect(chat.pendingSend()).toBeNull(); expect(chat.draft()).toBe('newer'); expect(chat.attachments()).toEqual([newer]);
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(1);
  });
  it('actual capture requires authoritative contact generation and rejects later text ABA, reset, and duplicate adoption', async () => {
    const normal = handle;
    let available = false, generation = 3;
    handle = (path, method, body) => {
      if (path.includes('/contact/messages')) { if (!available) throw new Error('unknown generation'); return { messages: [], complete: true, generation, revision: 1 }; }
      return normal(path, method, body);
    };
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(botTarget); await chat.draftReady; await flush();
    await expect(chat.captureAttachment().prepare()).rejects.toThrow('capture_stale');
    available = true; await chat.load(false, ['messages']);
    const selected = chat.captureAttachment(), context = await selected.prepare();
    expect(context.contactGeneration).toBe(3); expect(context.draftRevision).toBeGreaterThanOrEqual(0);
    chat.setDraftText('later'); chat.setDraftText('');
    expect(selected.adopt({ ...descriptor('text/plain', 'edit.txt'), generation: 3 })).toBe(false);
    const reset = chat.captureAttachment(); await reset.prepare(); generation = 4; await chat.load(false, ['messages']);
    expect(reset.adopt({ ...descriptor('text/plain', 'reset.txt'), generation: 3 })).toBe(false);
    const current = chat.captureAttachment(); await current.prepare();
    const raw = { ...descriptor('text/plain', 'current.txt'), generation: 4 };
    expect(current.adopt(raw)).toBe(true); expect(current.adopt(raw)).toBe(false); expect(chat.attachments()).toHaveLength(1);
  });
  it('actual page-operation A-B-A and native late ACK cannot append to the original or replacement draft', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(botTarget); await chat.draftReady; await chat.load(false, ['messages']);
    const { createPageOperations } = await import('./page-operations'); let visible = true;
    const pages = createPageOperations(() => visible), update = harness.effects.at(-1)!;
    const lane = pages.capture(), selection = chat.captureAttachment(lane);
    const { createAttachmentPick } = await import('./attachment-pick'), ack = deferred<unknown>();
    const call = vi.fn(async (name: string) => name === 'runtime.pendingAttachments' ? [] : name === 'runtime.pickAttachment' ? ack.promise : null);
    const picker = createAttachmentPick({ target: botTarget, current: () => pages.current(), call, busy: () => {}, failed: () => {} });
    const flight = picker.pick(lane, 'files', selection); await flush();
    visible = false; update(); visible = true; update();
    expect(lane.current()).toBe(false); expect(pages.capture()).not.toBe(lane);
    ack.resolve(descriptor('text/plain', 'late.txt')); expect(await flight).toBe(false);
    expect(chat.attachments()).toEqual([]); expect(call.mock.calls.filter(([name]) => name === 'runtime.cancelAttachment')).toHaveLength(1);
  });
  it('explicit cold recovery adopts only the same durable checkpoint; newer edits keep their draft and reject recovery', async () => {
    const state = await import('./state'); await state.loadConnections(); const first = state.createChat(botTarget); await first.draftReady; await first.load(false, ['messages']);
    first.setDraftText('persisted'); const old = first.captureAttachment(), saved = await old.prepare(); old.retire();
    const second = state.createChat(botTarget); await second.draftReady; await second.load(false, ['messages']);
    const recovered = second.captureAttachment(); expect((await recovered.prepare()).draftRevision).toBe(saved.draftRevision);
    expect(recovered.recover(descriptor('text/plain', 'restored.txt'), saved.draftRevision)).toBe(true); await recovered.commit();
    expect(second.attachments()).toHaveLength(1);
    const changed = second.captureAttachment(); await changed.prepare(); second.setDraftText('new edit');
    expect(changed.recover(descriptor('text/plain', 'wrong.txt'), saved.draftRevision)).toBe(false);
    expect(second.draft()).toBe('new edit'); expect(second.attachments()).toHaveLength(1);
  });
  it('production picker recovery uses the actual durable adopter, persists before ACK and never opens another picker', async () => {
    const state = await import('./state'); await state.loadConnections();
    const first = state.createChat(botTarget); await first.draftReady; await first.load(false, ['messages']); first.setDraftText('original');
    const saved = await first.captureAttachment().prepare();
    const second = state.createChat(botTarget); await second.draftReady; await second.load(false, ['messages']);
    const lane = state.captureHostOperation(), selected = second.captureAttachment(lane), raw = descriptor('text/plain', 'recover.txt');
    const { createAttachmentPick } = await import('./attachment-pick');
    const call = vi.fn(async (name: string) => {
      if (name === 'runtime.pendingAttachments') return [{ requestId: 'original_request', assistantID: 'bot', uploadID: 'original_upload', generation: 1, draftRevision: saved.draftRevision, phase: 'unknown' }];
      if (name === 'runtime.reconcileAttachment') return raw;
      if (name === 'runtime.acknowledgeAttachment') expect([...harness.storage.values()].some(value => value.includes(raw.attachmentID))).toBe(true);
      return null;
    });
    const picker = createAttachmentPick({ target: botTarget, current: () => lane.current(), call, busy: () => {}, failed: () => {} });
    expect(await picker.pick(lane, 'images', selected)).toBe(true);
    expect(call.mock.calls.map(([name]) => name)).toEqual(['runtime.pendingAttachments', 'runtime.reconcileAttachment', 'runtime.acknowledgeAttachment']);
    expect(second.attachments()).toHaveLength(1); expect(second.draft()).toBe('original');
  });
  it('captured Host A-B-A never reauthorizes an older attachment adopter', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(botTarget); await chat.draftReady; await chat.load(false, ['messages']);
    const selected = chat.captureAttachment(state.captureHostOperation()); await selected.prepare();
    const originalCall = harness.call.getMockImplementation()!;
    let host = 'other', lease = 'other-lease';
    harness.call.mockImplementation(async (name, input) => name === 'connection.list' ? { selected: host, connections: [{ id: host, url: 'https://host.example', label: 'Fixture' }], runtimeScope: { hostID: host, lease } } : originalCall(name, input));
    await state.loadConnections(); host = 'one'; lease = 'one-new-lease'; await state.loadConnections();
    expect(selected.adopt(descriptor('text/plain', 'aba.txt'))).toBe(false); expect(chat.attachments()).toEqual([]);
  });
});

describe('root Projects attention observer', () => {
  beforeEach(() => bindGlobalFixture());
  it.each(['legacy', 'revisioned'])('tracks new root sessions through running and unread before the project index catches up (%s)', async mode => {
    const originalCall = harness.call.getMockImplementation()!;
    let completed = false;
    harness.call.mockImplementation(async (name, input) => {
      if (name !== 'runtime.request' || input.path !== '/api/yuri/session-unread') return originalCall(name, input);
      if (mode === 'legacy') return { status: 404, body: {} };
      return { status: 200, body: { revision: completed ? 1 : 0, sessions: completed ? {
        new: { directory: '/repo', unreadCount: 1, manual: false, hasError: false, revision: 1 },
      } : {} } };
    });
    const state = await import('./state'); await state.loadConnections();
    const { projectsAttention } = await import('./projects-attention');
    state.observeRuntime(vi.fn()); state.runtimeLifecycle(); await flush();
    const scope = JSON.stringify([state.epoch(), state.app.connection()?.id]);
    emit('session.created', { info: { id: 'new', title: 'New session', location: { directory: '/repo' } } }, 'global');
    emit('session.created', { info: { id: 'child', parentID: 'new', location: { directory: '/repo' } } }, 'global');
    emit('session.execution.started', { sessionID: 'new' }, 'global');
    await vi.advanceTimersByTimeAsync(0);
    expect(state.app.sessions()).toEqual([]);
    expect(state.sessionWork().running.has('new')).toBe(true);
    emit('session.execution.succeeded', { sessionID: 'child' }, 'global');
    emit('session.execution.succeeded', { sessionID: 'new' }, 'global');
    await vi.advanceTimersByTimeAsync(0);
    expect(state.sessionWork().running.has('new')).toBe(false);
    if (mode === 'revisioned') {
      expect(projectsAttention.snapshot(scope).unseenBySession).toEqual({});
      completed = true;
      emit('yuri:session-unread-changed', { revision: 1 }, 'global');
      await flush();
    }
    expect(projectsAttention.snapshot(scope).unseenBySession).toEqual({ new: 1 });
    projectsAttention.setViewedSession(scope, 'new');
    expect(projectsAttention.snapshot(scope).unseenBySession).toEqual({});
  });
  it('1000-session root: 50 token events and draft events do zero identity lookups, index scans or requests', async () => {
    const state = await import('./state'); await state.loadConnections();
    const attention = await import('./projects-attention');
    let scans = 0, rowReads = 0, lookups = 0;
    const catalog = new Proxy(Array.from({ length: 1000 }, (_, index) => ({ id: `root-${index}`, title: `Root ${index}`, directory: '/repo', updated: index })), { get(rows, key, receiver) {
      if (key === Symbol.iterator) scans++;
      if (typeof key === 'string' && /^\d+$/.test(key)) rowReads++;
      return Reflect.get(rows, key, receiver);
    } });
    state.app.sessions.set(catalog); const changed = vi.fn(); state.observeRuntime(changed);
    await flush(); expect(requests().map(input => input.path)).toEqual(['/api/debug/location', '/api/yuri/session-unread']); harness.call.mockClear();
    const originalGet = Map.prototype.get;
    const get = vi.spyOn(Map.prototype, 'get').mockImplementation(function (this: Map<unknown, unknown>, key: unknown) { if (key === 'root-500') lookups++; return originalGet.call(this, key); });
    try {
      for (let index = 0; index < 50; index++) { emit('session.text.delta', { sessionID: 'root-500', text: String(index) }, 'global'); emit('draft.changed', { sessionID: 'root-500' }, 'global'); }
      expect({ scans, rowReads, lookups }).toEqual({ scans: 0, rowReads: 0, lookups: 0 }); expect(requests()).toEqual([]); expect(changed).not.toHaveBeenCalled();
      emit('session.execution.started', { sessionID: 'root-500' }, 'global');
      expect({ scans, rowReads, lookups }).toEqual({ scans: 1, rowReads: 1000, lookups: 1 });
      for (let index = 0; index < 50; index++) emit('session.execution.failed', { sessionID: 'root-500', error: { message: 'Failed fixture turn' } }, 'global');
      expect({ scans, rowReads, lookups }).toEqual({ scans: 1, rowReads: 1000, lookups: 53 });
      const key = JSON.stringify([state.epoch(), state.app.connection()?.id]); expect(attention.projectsAttention.snapshot(key).unseenBySession).toEqual({ 'root-500': 1 });
      state.app.sessions.set([]); emit('session.execution.started', { sessionID: 'root-500' }, 'global');
      expect(lookups).toBe(55); expect(requests()).toEqual([]);
    } finally { get.mockRestore(); }
  });
  it('the root observer deduplicates no-ID error aliases, honors real viewed/foreground and never invents unknown parents', async () => {
    const state = await import('./state'); await state.loadConnections(); const { projectsAttention } = await import('./projects-attention');
    state.app.sessions.set([{ id: 's', title: 'Root', directory: '/repo', updated: 1 }, { id: 'child', title: 'Child', directory: '/repo', updated: 2, parentID: 's' }]);
    state.observeRuntime(vi.fn()); const scope = JSON.stringify([state.epoch(), state.app.connection()?.id]);
    await flush(); expect(requests().map(input => input.path)).toEqual(['/api/debug/location', '/api/yuri/session-unread']); harness.call.mockClear();
    for (const listener of harness.listeners.get('runtime.event') ?? []) listener({ key: 'chat', data: JSON.stringify({ type: 'session.execution.failed', data: { sessionID: 's' } }) });
    harness.lifecycle = 'inactive'; emit('session.execution.failed', { sessionID: 's' }, 'global');
    expect(projectsAttention.snapshot(scope).unseenBySession).toEqual({});
    harness.lifecycle = 'active';
    emit('session.execution.failed', { sessionID: 'child' }, 'global'); emit('session.execution.failed', { sessionID: 'unknown' }, 'global');
    expect(projectsAttention.snapshot(scope).unseenBySession).toEqual({});
    for (const type of ['session.execution.failed', 'session.error', 'session.execution.failed', 'session.idle']) emit(type, { sessionID: 's' }, 'global');
    expect(projectsAttention.snapshot(scope).unseenBySession).toEqual({ s: 1 });
    projectsAttention.setViewedSession(scope, 's'); emit('session.execution.started', { sessionID: 's' }, 'global'); emit('session.execution.failed', { sessionID: 's' }, 'global');
    projectsAttention.setViewedSession(scope, null); emit('session.error', { sessionID: 's' }, 'global');
    expect(projectsAttention.snapshot(scope).unseenBySession).toEqual({});
    emit('session.status', { sessionID: 's', status: { type: 'busy' } }, 'global'); emit('session.execution.failed', { sessionID: 's' }, 'global');
    expect(projectsAttention.snapshot(scope).unseenBySession).toEqual({ s: 1 }); expect(requests()).toEqual([]);
  });
  it('root Host-generation changes retire the old source and release it after the final Projects listener detaches', async () => {
    const state = await import('./state'); await state.loadConnections(); const { projectsAttention } = await import('./projects-attention');
    state.app.sessions.set([{ id: 's', title: 'Old root', directory: '/repo', updated: 1 }]); state.observeRuntime(vi.fn());
    const old = JSON.stringify([state.epoch(), state.app.connection()?.id]); const off = projectsAttention.observe(old, vi.fn());
    emit('session.execution.failed', { sessionID: 's' }, 'global'); expect(projectsAttention.snapshot(old).unseenBySession).toEqual({ s: 1 });
    harness.call.mockImplementation(async name => name === 'connection.list' ? { connections: [{ id: 'two', url: 'https://other.example' }], selected: 'two', runtimeScope: { hostID: 'two', lease: 'two-lease' } } : true);
    await state.loadConnections(); harness.effects.forEach(work => work());
    bindGlobalFixture({ hostID: 'two', lease: 'two-lease' });
    const next = JSON.stringify([state.epoch(), state.app.connection()?.id]);
    expect(projectsAttention.snapshot(old).unseenBySession).toEqual({}); expect(projectsAttention.snapshot(next).unseenBySession).toEqual({});
    expect(projectsAttention.retainedScopeCount()).toBe(2); off(); expect(projectsAttention.retainedScopeCount()).toBe(1);
    state.app.sessions.set([{ id: 's', title: 'New root', directory: '/other', updated: 2 }]); emit('session.execution.failed', { sessionID: 's' }, 'global');
    expect(projectsAttention.snapshot(next).unseenBySession).toEqual({ s: 1 });
    projectsAttention.ingest(old, { key: 'global', type: 'session.error', body: { sessionID: 's' }, directory: '/repo' }, { id: 's' });
    expect(projectsAttention.snapshot(old).unseenBySession).toEqual({});
    harness.cleanups.forEach(stop => stop()); expect(projectsAttention.retainedScopeCount()).toBe(0);
    emit('session.execution.failed', { sessionID: 's' }, 'global'); expect(projectsAttention.retainedScopeCount()).toBe(0);
  });
  it('keeps catalog coalescing and its foreground/epoch timer fence separate from attention-only events', async () => {
    const state = await import('./state'); await state.loadConnections(); const changed = vi.fn(); state.observeRuntime(changed);
    for (let index = 0; index < 50; index++) emit('yuri:assistants-changed', { revision: index }, 'global');
    await vi.advanceTimersByTimeAsync(119); expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(changed).toHaveBeenCalledTimes(1);
    emit('yuri:session-index-changed', {}, 'global'); harness.lifecycle = 'inactive'; await vi.advanceTimersByTimeAsync(120); expect(changed).toHaveBeenCalledTimes(1);
    emit('yuri:project-order-changed', {}, 'global'); harness.lifecycle = 'active'; await vi.advanceTimersByTimeAsync(120); expect(changed).toHaveBeenCalledTimes(1);
    emit('yuri:project-order-changed', {}, 'global');
    await state.loadConnections({ forceReconnect: true }); await vi.advanceTimersByTimeAsync(120); expect(changed).toHaveBeenCalledTimes(1);
  });
  it('coalesces concurrent identical safe GETs without caching sequential reads', async () => {
    const { bindRequest } = await import('./runtime');
    const scope = { hostID: 'one', lease: 'one-lease' };
    const req = bindRequest(scope);
    const gate = deferred<unknown>();
    const normal = handle;
    handle = (path, method, body) => path === '/api/config/catalog/providers' ? gate.promise : normal(path, method, body);
    const first = req('/api/config/catalog/providers');
    const second = req('/api/config/catalog/providers');
    expect(requests().filter(input => input.path === '/api/config/catalog/providers')).toHaveLength(1);
    gate.resolve({ providers: ['p1'] });
    expect(await Promise.all([first, second])).toEqual([{ providers: ['p1'] }, { providers: ['p1'] }]);

    // Sequential read after settlement issues a fresh request (no stale caching).
    handle = (path, method, body) => path === '/api/config/catalog/providers' ? { providers: ['p2'] } : normal(path, method, body);
    expect(await req('/api/config/catalog/providers')).toEqual({ providers: ['p2'] });
    expect(requests().filter(input => input.path === '/api/config/catalog/providers')).toHaveLength(2);
  });
  it('prefetchSessionHistory uses active DesktopHostPool runtime readiness when singleton runtimeReady is false', async () => {
    const state = await import('./state');
    const { bindRequest } = await import('./runtime');
    const fakeScope = { hostID: 'relay-pc', lease: 'relay-lease' };
    const fakeConnection = { id: 'relay-pc', label: 'Relay PC', url: 'https://relay.example', transport: 'relay' as const, lastUsedAt: 0 };
    const fakeRuntime = {
      ready: () => true,
      online: () => true,
      connection: () => fakeConnection,
      runtimeScope: () => fakeScope,
      epoch: () => 1,
      captureHostOperation: () => ({
        scope: fakeScope,
        generation: 1,
        current: () => true,
        request: bindRequest(fakeScope),
      }),
    };
    // Singleton runtime is not ready before loadConnections(); without a pool runtime, prefetch is a no-op.
    state.prefetchSessionHistory({ kind: 'session', id: 's-ignored', title: 'Ignored', directory: '/repo' });
    await flush();
    expect(requests().some(input => input.path.includes('/api/session/s-ignored/message?'))).toBe(false);

    const unregister = state.registerActiveHostRuntimeResolver(() => fakeRuntime as never);
    try {
      state.prefetchSessionHistory({ kind: 'session', id: 's-hover', title: 'Hover', directory: '/repo' });
      await flush();
      expect(requests().some(input => input.path.includes('/api/session/s-hover/message?') && input.expectedHost?.hostID === 'relay-pc')).toBe(true);
    } finally {
      unregister();
    }
  });
  it('prefetchSessionHistory warms remote session metadata and messages and joins in-flight chat open without duplicate requests', async () => {
    const state = await import('./state');
    await state.loadConnections();
    state.app.online.set(true);
    const remoteTarget = { hubId: 'hub', hostId: 'remote', instanceId: 'instance', scopeGeneration: 'scope' };
    const meta = deferred<unknown>(), page = deferred<unknown>();
    const bridge = harness.call.getMockImplementation()!;
    harness.call.mockImplementation(async (name, input) => {
      if (name === 'runtime.remoteRequest') {
        if (/^\/api\/session\/s-rem\?/.test(input.path)) return { status: 200, body: await meta.promise };
        if (input.path.includes('/api/session/s-rem/message?')) return { status: 200, body: await page.promise };
        return { status: 200, body: await handle(input.path, input.method, input.body) };
      }
      return bridge(name, input);
    });
    const remoteSession = { kind: 'session' as const, id: 's-rem', title: 'Remote', directory: '/repo', remote: remoteTarget };
    state.prefetchSessionHistory(remoteSession);
    await flush();
    const remoteCalls = () => harness.call.mock.calls.filter(([name]) => name === 'runtime.remoteRequest').map(([, input]) => input);
    expect(remoteCalls().filter(input => /^\/api\/session\/s-rem\?/.test(input.path))).toHaveLength(1);
    expect(remoteCalls().filter(input => input.path.includes('/api/session/s-rem/message?'))).toHaveLength(1);

    const chat = state.createChat(remoteSession);
    await flush();
    const loadPromise = chat.load(false, ['messages']);
    await flush();
    // Opening the remote chat joins the in-flight prefetch instead of issuing duplicate remote requests.
    expect(remoteCalls().filter(input => /^\/api\/session\/s-rem\?/.test(input.path))).toHaveLength(1);
    expect(remoteCalls().filter(input => input.path.includes('/api/session/s-rem/message?'))).toHaveLength(1);

    meta.resolve({ id: 's-rem', title: 'Remote' });
    page.resolve({ data: [{ id: 'm1', type: 'user', text: 'hello remote' }] });
    await loadPromise;
    expect(chat.messages()[0]?.text).toBe('hello remote');
  });
});

describe('native chat authority and lifecycle', () => {
  it('exact Activity uses encoded native GET and CAS, then 50 slim polls never downgrade or repeat the read', async () => {
    const state = await import('./state'); await state.loadConnections();
    const normal = handle, messageID = 'a/b';
    const slim = { id: messageID, type: 'assistant', finish: 'stop', content: [{ id: 'call', type: 'tool', name: 'bash', slim: true, state: { status: 'completed', time: { start: 1, end: 2 } } }] };
    handle = (path, method, body) => path.includes('/message?') ? { data: [slim] } : path.includes('/message/a%2Fb?') ? { ...slim, content: [{ ...slim.content[0], slim: false, state: { ...slim.content[0]!.state, output: 'EXACT OUTPUT' } }] } : normal(path, method, body);
    const chat = state.createChat({ ...target, directory: '/repo/work tree' }); await chat.draftReady; await flush(); await chat.load(false, ['messages']);
    await chat.activityMaterialization.request([messageID]);
    const exact = () => requests().filter(input => input.path.includes('/message/a%2Fb?'));
    expect(exact()).toEqual([expect.objectContaining({ path: '/api/session/s/message/a%2Fb?directory=%2Frepo%2Fwork%20tree', method: 'GET' })]);
    const previous = chat.messages();
    for (let i = 0; i < 50; i++) { await chat.load(false, ['messages']); await chat.activityMaterialization.request([messageID], { automatic: true }); }
    expect(chat.messages()).toBe(previous); expect(exact()).toHaveLength(1);
    expect(chat.messages()[0]!.tools[0]!.state).toMatchObject({ output: 'EXACT OUTPUT' });
  });
  it.each(['hidden', 'background', 'host', 'revert'] as const)('in-flight exact Activity cannot write after %s authority changes', async boundary => {
    const state = await import('./state'); await state.loadConnections(); const normal = handle;
    const source = { id: 'exact', type: 'assistant', finish: 'stop', content: [{ id: 'call', type: 'tool', name: 'read', slim: true, state: { status: 'completed' } }] };
    const gate = deferred<unknown>();
    handle = (path, method, body) => path.includes('/message?') ? { data: [source] } : path.includes('/message/exact?') ? gate.promise : normal(path, method, body);
    const chat = state.createChat(target); await chat.draftReady; await flush(); await chat.load(false, ['messages']);
    const expected = chat.messages()[0], reading = chat.activityMaterialization.request(['exact']); await flush();
    expect(chat.activityMaterialization.state(['exact']).loading).toBe(true);
    if (boundary === 'host') await state.loadConnections({ forceReconnect: true });
    else if (boundary === 'revert') chat.revert.set({ messageID: 'exact' });
    else if (boundary === 'background') harness.lifecycle = 'inactive';
    else chat.active.set(false);
    if (boundary !== 'revert') harness.effects.forEach(work => work());
    gate.resolve({ ...source, content: [{ ...source.content[0], slim: false, state: { status: 'completed', output: 'STALE' } }] });
    await reading; await flush(); expect(chat.messages()[0]).toBe(expected);
    expect(chat.activityMaterialization.state(['exact']).loading).toBe(false);
    const count = requests().filter(input => input.path.includes('/message/exact?')).length;
    await chat.activityMaterialization.request(['exact']); expect(requests().filter(input => input.path.includes('/message/exact?'))).toHaveLength(count);
  });
  it('an unchanged authority refresh preserves the published message array and records for native scroll measurement', async () => {
    const state = await import('./state'); await state.loadConnections();
    const chat = state.createChat(target); await chat.draftReady; await flush();
    await chat.load(false, ['messages']);
    const previous = chat.messages();
    expect(previous.length).toBeGreaterThan(0);
    await chat.load(false, ['messages']);
    expect(chat.messages()[0]).toBe(previous[0]);
    expect(chat.messages()).toBe(previous);
  });
  it('200 production setDraftText edits and the coalesced 300ms save add zero runtime requests or candidate enumeration', async () => {
    const references = await import('./composer-references');
    const enumerate = vi.spyOn(references, 'referenceCandidates');
    const state = await import('./state'); await state.loadConnections(); state.observeRuntime(() => {});
    const chat = state.createChat(target); await chat.draftReady; await flush();
    chat.insertReference({ kind: 'file', value: 'src/a.ts', label: 'src/a.ts' });
    await chat.flushDraft(); await flush();
    let catalogReads = 0;
    const guarded = <T>(rows: T[]) => new Proxy(rows, { get(array, key, receiver) {
      if (key === Symbol.iterator || typeof key === 'string' && /^\d+$/.test(key)) catalogReads++;
      return Reflect.get(array, key, receiver);
    } });
    state.app.sessions.set(guarded(Array.from({ length: 300 }, (_, index) => ({ id: `catalog-${index}`, title: `Session ${index}`, directory: target.directory, updated: index }))));
    chat.commands.set(guarded(Array.from({ length: 300 }, (_, index) => ({ name: `command-${index}`, description: `Command ${index}` }))));
    const baseline = requests().length;
    // Prove the measured boundary is live: createChat has already made actual runtime.request calls.
    expect(baseline).toBeGreaterThan(0);
    harness.getItem.mockClear(); harness.setItem.mockClear(); enumerate.mockClear();
    const original = chat.draft();
    for (let index = 0; index < 200; index++) expect(chat.setDraftText(`input ${index} ${original}`)).toBe(true);
    expect(chat.references()).toHaveLength(1);
    expect(requests().length - baseline).toBe(0);
    expect(catalogReads).toBe(0); expect(enumerate).not.toHaveBeenCalled();
    expect(harness.getItem).not.toHaveBeenCalled(); expect(harness.setItem).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(299);
    expect(harness.setItem).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); await flush();
    expect(harness.getItem).toHaveBeenCalledTimes(1); expect(harness.setItem).toHaveBeenCalledTimes(1);
    expect(requests().length - baseline).toBe(0);
    expect(catalogReads).toBe(0); expect(enumerate).not.toHaveBeenCalled();
    const saved = JSON.parse(harness.storage.get(chat.referenceScope.draft)!);
    expect(saved.draft).toBe(`input 199 ${original}`); expect(saved.references).toHaveLength(1);
    enumerate.mockRestore();
  });
  it('restores a scoped native draft and attachment metadata through the public chat interface', async () => {
    let state = await import('./state'); await state.loadConnections(); const first = state.createChat(target); await first.draftReady;
    first.draft.set('persisted draft'); first.attachments.set([{ uri: 'attachment://one', name: 'note.txt', mime: 'text/plain' }]);
    await first.flushDraft();
    vi.resetModules(); state = await import('./state'); await state.loadConnections();
    const second = state.createChat(target); await second.draftReady;
    expect(second.draft()).toBe('persisted draft'); expect(second.attachments()).toHaveLength(1);
    expect(second.draftStatus()).toBe('ready');
  });
  it('holds the sending lock across async compilation, preserves newer draft edits, and bypasses slash command for compiled text', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await chat.draftReady; await flush();
    const compilation = deferred<{ text: string }>(), prepare = vi.fn(() => compilation.promise), normal = handle;
    handle = (path, method, body) => path.includes('/prompt?') ? { id: (body as Record<string, unknown>).id, sessionID: 's', type: 'user', payload: { text: (body as Record<string, unknown>).text } } : normal(path, method, body);
    chat.draft.set('/explore original'); const sending = chat.send({ prepare }); await flush();
    expect(chat.sending()).toBe(true); expect(await chat.send({ prepare })).toBe(false);
    chat.draft.set('new draft'); compilation.resolve({ text: 'visible\ninstructions' });
    expect(await sending).toBe(true);
    expect(prepare).toHaveBeenCalledOnce(); expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ text: '/explore original', files: [], references: expect.objectContaining({ text: '/explore original', references: [] }), scope: expect.objectContaining({ host: 'one', directory: '/repo' }), isCurrentScope: expect.any(Function) }));
    expect(chat.draft()).toBe('new draft');
    expect(requests().filter(input => input.method === 'POST')).toEqual([expect.objectContaining({ path: '/api/session/s/prompt?directory=%2Frepo', body: expect.objectContaining({ text: 'visible\ninstructions' }) })]);
  });
  it('captures the submitted revision and files before the next draft can edit them', async () => {
    const state = await import('./state'); await state.loadConnections();
    const chat = state.createChat(target); await chat.draftReady; await flush();
    const original = { uri: 'file:///repo/original.txt', name: 'original.txt', mime: 'text/plain' };
    const next = { uri: 'file:///repo/next.txt', name: 'next.txt', mime: 'text/plain' };
    const originalText = 'The same text in both drafts';
    chat.setDraftText(originalText); chat.attachments.set([original]);
    const revision = chat.draftRevision(), normal = handle;
    handle = (path, method, body) => path.includes('/prompt?') ? { id: (body as { id: string }).id, sessionID: 's', type: 'user' } : normal(path, method, body);
    const capture = vi.fn();
    const sending = chat.send({ onDraftCaptured: capture });
    expect(capture).toHaveBeenCalledExactlyOnceWith(revision, originalText, false);
    chat.setDraftText(''); chat.setDraftText(originalText); chat.attachments.set([original, next]);
    const admitted = await sending;
    expect(admitted, chat.error()).toBe(true);
    expect(chat.draft()).toBe(originalText);
    expect(chat.attachments()).toEqual([next]);
    expect(requests().find(input => input.path.includes('/prompt?'))?.body).toMatchObject({ text: originalText, files: [expect.objectContaining({ uri: original.uri })] });
  });
  it.each(['confirmed', 'rejected', 'queued'] as const)('handles a send straight after selecting a model (%s)', async outcome => {
    const state = await import('./state'); await state.loadConnections();
    const modelWrite = deferred<boolean>(), normal = handle;
    const chat = state.createChat(target, { pendingModelWrite: () => modelWrite.promise });
    await chat.draftReady; await flush();
    if (outcome === 'queued') chat.busy.set(true);
    handle = (path, method, body) => path.includes('/prompt?') ? { id: (body as Record<string, unknown>).id, sessionID: 's', type: 'user' } : normal(path, method, body);
    const prompts = () => requests().filter(input => input.method === 'POST' && input.path.includes('/prompt?'));
    chat.draft.set('Use the selected model');
    const onPromptPreview = vi.fn();
    const sending = chat.send({ onPromptPreview }); await flush();
    if (outcome === 'queued') {
      expect(prompts()).toEqual([expect.objectContaining({ body: expect.objectContaining({ delivery: 'queue' }) })]);
    } else {
      // The send button shows loading; the message has not been staged yet.
      expect(chat.sending()).toBe(true);
      expect(onPromptPreview).not.toHaveBeenCalled();
      expect(prompts()).toHaveLength(0);
    }
    modelWrite.resolve(outcome === 'confirmed');
    expect(await sending).toBe(outcome !== 'rejected');
    expect(prompts()).toHaveLength(outcome === 'rejected' ? 0 : 1);
    if (outcome !== 'queued') expect(onPromptPreview).toHaveBeenCalledTimes(outcome === 'confirmed' ? 1 : 0);
    if (outcome === 'rejected') {
      expect(chat.draft()).toBe('Use the selected model');
      expect(chat.pendingSend()).toBeNull();
    }
  });
  it('retires a pending queue preview on delivery and ignores the late prompt response', async () => {
    const state = await import('./state'); await state.loadConnections();
    const chat = state.createChat(target); await chat.draftReady; await flush();
    emit('server.connected', {}); await flush();
    chat.busy.set(true);
    const post = deferred<unknown>(), inboxRead = deferred<unknown>(), normal = handle;
    handle = (path, method, body) => path.includes('/prompt?') ? post.promise : path.includes('/inbox?') ? inboxRead.promise : normal(path, method, body);
    chat.setDraftText('Queued during a running turn');
    const send = chat.send();
    const pending = chat.pendingInboxAdmission();
    expect(pending?.payload.text).toBe('Queued during a running turn');
    expect(chat.inbox()).toEqual([]);
    await flush();
    expect(requests().find(input => input.path.includes('/prompt?'))?.body).toMatchObject({ id: pending!.id, delivery: 'queue' });
    emit('session.inbox.delivered', { sessionID: 's', inboxID: pending!.id });
    expect(chat.pendingInboxAdmission()).toBeNull();
    post.resolve({ ...pending, sessionID: 's', type: 'user' });
    expect(await send).toBe(true);
    expect(chat.inbox()).toEqual([]);
    expect(chat.draft()).toBe('');
    inboxRead.resolve([]);
  });
  it('owns five-domain reference documents in the production chat draft and restores them with Host/draft scope', async () => {
    let state = await import('./state'); await state.loadConnections(); const first = state.createChat(target); await first.draftReady;
    first.setDraftText('Read ');
    for (const kind of ['file', 'directory', 'agent', 'skill', 'session'] as const) expect(() => first.insertReference({ kind, value: kind, label: kind, scope: { ...first.referenceScope, host: 'other' } })).toThrow('scope-mismatch');
    for (const kind of ['file', 'directory', 'agent', 'skill', 'session'] as const) first.insertReference({ kind, value: kind === 'file' ? 'src/a.ts' : kind, label: kind });
    const doc = first.referenceDocument(); expect(doc.references).toHaveLength(5);
    expect(first.referenceScope).toMatchObject({ host: 'one', directory: target.directory });
    expect(first.referenceScope.draft).toContain('nsh:chat-draft:v1:');
    first.setDraftText(`Please ${first.draft()}`); expect(first.references()[0].start).toBe(doc.references[0].start + 7);
    await first.flushDraft(); const saved = first.referenceDocument();
    vi.resetModules(); state = await import('./state'); await state.loadConnections(); const second = state.createChat(target); await second.draftReady;
    expect(second.referenceDocument()).toEqual(saved);
    const other = state.createChat({ ...target, id: 'other' }); await other.draftReady;
    expect(other.references()).toEqual([]); expect(other.referenceScope.draft).not.toBe(second.referenceScope.draft);
  });
  it('journals the captured document before prepare and does not clear newer references with identical visible text', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await chat.draftReady;
    chat.insertReference({ kind: 'skill', value: 'old-id', label: 'Same' }); const captured = chat.referenceDocument();
    const gate = deferred<{ text: string; skills: Array<{ id: string }> }>();
    const prepare = vi.fn(async (input: import('./state').SendPreparationInput) => {
      const journal = JSON.parse(harness.storage.get(chat.referenceScope.draft)!);
      expect(journal.pendingSend.references).toEqual(captured); expect(input.references).toEqual(captured);
      expect(input.scope).toEqual(chat.referenceScope); expect(input.isCurrentScope()).toBe(true);
      return gate.promise;
    });
    const normal = handle;
    handle = (path, method, body) => path.includes('/prompt?') ? { id: (body as Record<string, unknown>).id, sessionID: 's', payload: { text: (body as Record<string, unknown>).text } } : normal(path, method, body);
    const sending = chat.send({ prepare }); await flush();
    const ref = chat.references()[0]; chat.insertReference({ kind: 'skill', value: 'new-id', label: 'Same' }, ref.start, ref.end);
    expect(chat.draft()).toBe(captured.text); gate.resolve({ text: '[skill:old-id]', skills: [{ id: 'old-id' }] });
    expect(await sending).toBe(true); expect(chat.references()[0].value).toBe('new-id'); expect(chat.draft()).toBe(captured.text);
    const post = requests().find(input => input.method === 'POST' && input.path.includes('/prompt?'));
    expect(post.body.skills).toEqual([{ id: 'old-id' }]); expect(chat.pendingSend()).toBeNull();
  });
  it('preparation failure retains the stable uncompiled reference document; retry never swaps the edited draft', async () => {
    let state = await import('./state'); await state.loadConnections(); const first = state.createChat(target); await first.draftReady;
    first.insertReference({ kind: 'skill', value: 'old', label: 'Original' }); const captured = first.referenceDocument();
    expect(await first.send({ prepare: async () => { throw new Error('temporary preparation failure'); } })).toBe(false);
    const pendingID = first.pendingSend()?.id; expect(first.pendingSend()?.references).toEqual(captured); expect(first.pendingSend()?.compiled).toBeUndefined();
    first.setDraftText('New '); first.insertReference({ kind: 'agent', value: 'new', label: 'New' }); const edited = first.referenceDocument(); await first.flushDraft();
    vi.resetModules(); state = await import('./state'); await state.loadConnections(); const second = state.createChat(target); await second.draftReady;
    const normal = handle;
    handle = (path, method, body) => path.includes('/prompt?') ? { id: (body as Record<string, unknown>).id, sessionID: 's', payload: { text: (body as Record<string, unknown>).text } } : normal(path, method, body);
    expect(await second.retrySend({ prepare: async input => {
      expect(second.referenceDocument()).toEqual(edited); expect(input.references).toEqual(captured);
      return { text: '[skill:old]', skills: [{ id: 'old' }] };
    } })).toBe(true);
    expect(second.referenceDocument()).toEqual(edited);
    const posts = requests().filter(input => input.method === 'POST'); expect(posts).toHaveLength(1);
    expect(posts[0].body).toMatchObject({ id: pendingID, skills: [{ id: 'old' }] });
  });
  it('default reference preparation emits real file/directory/agent/skill wire and clears only the admitted document', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await chat.draftReady;
    chat.insertReference({ kind: 'file', value: 'src/a b.ts', label: 'src/a b.ts' });
    chat.insertReference({ kind: 'directory', value: 'src/', label: 'src/' });
    chat.insertReference({ kind: 'agent', value: 'reviewer', label: 'reviewer' });
    chat.insertReference({ kind: 'skill', value: 'real-id', label: 'Displayed' });
    const normal = handle;
    handle = (path, method, body) => path.includes('/prompt?') ? { id: (body as Record<string, unknown>).id, sessionID: 's', payload: { text: (body as Record<string, unknown>).text } } : normal(path, method, body);
    expect(await chat.send()).toBe(true);
    const post = requests().find(input => input.method === 'POST');
    expect(post.body).toMatchObject({ files: [{ uri: 'file:///repo/src/a%20b.ts', name: 'a b.ts' }, { uri: 'file:///repo/src', name: 'src' }], agents: [{ name: 'reviewer' }], skills: [{ id: 'real-id' }] });
    expect(post.body.text).toContain('[skill:real-id]'); expect(chat.draft()).toBe(''); expect(chat.references()).toEqual([]);
    const journal = JSON.parse(harness.storage.get(chat.referenceScope.draft)!); expect(journal.references).toEqual([]); expect(journal.pendingSend).toBeNull();
  });
  it('unknown reference sends reuse the durable compiled payload and ID, while preserving newly edited references', async () => {
    let state = await import('./state'); await state.loadConnections(); const first = state.createChat(target); await first.draftReady;
    first.insertReference({ kind: 'skill', value: 'old', label: 'Old' }); const captured = first.referenceDocument();
    const normal = handle;
    handle = (path, method, body) => {
      if (path.includes('/prompt?')) {
        const saved = JSON.parse(harness.storage.get(first.referenceScope.draft)!);
        expect(saved.pendingSend.references).toEqual(captured); expect(saved.pendingSend.uncertain).toBe(true);
        throw new Error('lost acknowledgement');
      }
      return normal(path, method, body);
    };
    expect(await first.send()).toBe(false); const pending = first.pendingSend()!;
    first.setDraftText('New '); first.insertReference({ kind: 'skill', value: 'new', label: 'New' }); const edited = first.referenceDocument(); await first.flushDraft();
    vi.resetModules(); state = await import('./state'); await state.loadConnections(); const second = state.createChat(target); await second.draftReady;
    handle = (path, method, body) => path.includes('/prompt?') ? { id: (body as Record<string, unknown>).id, sessionID: 's', payload: { text: (body as Record<string, unknown>).text } } : normal(path, method, body);
    const prepare = vi.fn(); expect(await second.retrySend({ prepare })).toBe(true); expect(prepare).not.toHaveBeenCalled();
    const posts = requests().filter(input => input.method === 'POST'); expect(posts).toHaveLength(2);
    expect(posts[1].body).toMatchObject({ id: pending.id, text: pending.compiled?.text, skills: [{ id: 'old' }] });
    expect(second.referenceDocument()).toEqual(edited);
  });
  it.each(['steer', 'queue'] as const)('retries a persisted session reference with %s delivery after failed prompt preparation', async delivery => {
    let state = await import('./state'); await state.loadConnections();
    const first = state.createChat(target); await first.draftReady;
    first.setDraftText('Read ');
    first.insertReference({ kind: 'session', value: 'prior', label: 'Previous', directory: '/other' });
    const references = first.referenceDocument();
    first.pendingSend.set({ id: 'msg_retry_reference', text: references.text, references, files: [], delivery, uncertain: false });
    await first.flushDraft();

    vi.resetModules(); state = await import('./state'); await state.loadConnections();
    const restored = state.createChat(target); await restored.draftReady;
    expect(restored.pendingSend()?.references).toEqual(references);
    const normal = handle;
    handle = (path, method, body) => {
      if (path.startsWith('/api/session/prior/message')) throw new Error('Referenced history unavailable');
      if (path.includes('/prompt?')) return { id: (body as Record<string, unknown>).id, sessionID: 's', payload: { text: (body as Record<string, unknown>).text } };
      return normal(path, method, body);
    };
    expect(await restored.retrySend()).toBe(true);
    expect(requests().filter(input => input.path.includes('/prompt?'))).toEqual([
      expect.objectContaining({ body: expect.objectContaining({ id: 'msg_retry_reference', delivery, text: expect.stringContaining('Read @Previous') }) }),
    ]);
    expect(restored.pendingSend()).toBeNull();
    expect(restored.draft()).toBe('');
  });
  it('captures an isolated conversation quote in the durable prompt and reuses it after an ambiguous send', async () => {
    let state = await import('./state'); await state.loadConnections(); const first = state.createChat(target); await first.draftReady;
    const normal = handle;
    handle = (path, method, body) => {
      if (path.includes('/prompt?')) throw new Error('lost acknowledgement');
      return normal(path, method, body);
    };
    expect(await first.send({ quotes: ['**selected**'] })).toBe(false);
    expect(first.pendingSend()).toMatchObject({ text: '', quotes: ['**selected**'], uncertain: true });
    const pendingID = first.pendingSend()!.id;
    first.setDraftText('A fresh draft'); await first.flushDraft();
    vi.resetModules(); state = await import('./state'); await state.loadConnections(); const restored = state.createChat(target); await restored.draftReady;
    handle = (path, method, body) => path.includes('/prompt?') ? { id: (body as Record<string, unknown>).id, sessionID: 's', payload: { text: (body as Record<string, unknown>).text } } : normal(path, method, body);
    expect(await restored.retrySend()).toBe(true);
    const prompts = requests().filter(input => input.method === 'POST' && input.path.includes('/prompt?'));
    expect(prompts.map(input => input.body)).toEqual(Array(2).fill(expect.objectContaining({ id: pendingID, text: 'Quoted from the conversation:\n\n> **selected**' })));
    expect(restored.draft()).toBe('A fresh draft');
  });
  it('reference write failure blocks preparation/admission and preserves the selected document', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await chat.draftReady;
    chat.insertReference({ kind: 'file', value: 'a.ts', label: 'a.ts' }); const captured = chat.referenceDocument();
    harness.setItem.mockRejectedValue(new Error('quota')); const prepare = vi.fn();
    expect(await chat.send({ prepare })).toBe(false); expect(prepare).not.toHaveBeenCalled();
    expect(chat.referenceDocument()).toEqual(captured); expect(chat.pendingSend()?.references).toEqual(captured);
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(0);
  });
  it('rejects forged pending scopes, Host changes during preparation, Shell references and Bot references before POST', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await chat.draftReady;
    chat.insertReference({ kind: 'skill', value: 'review', label: 'Review' }); const captured = chat.referenceDocument();
    expect(await chat.send({ inputMode: 'shell' })).toBe(false); expect(chat.referenceDocument()).toEqual(captured);
    chat.pendingSend.set({ id: 'forged', text: captured.text, files: [], delivery: 'steer', uncertain: false, references: { ...captured, scope: { ...captured.scope, host: 'other' } } });
    expect(await chat.retrySend()).toBe(false); expect(chat.error()).toContain('scope-mismatch'); chat.pendingSend.set(null);
    const gate = deferred<{ text: string; skills: Array<{ id: string }> }>(); const sending = chat.send({ prepare: () => gate.promise }); await flush();
    state.app.connection.set({ id: 'other', label: 'Other', url: 'https://other.example', lastUsedAt: 0 }); gate.resolve({ text: '[skill:review]', skills: [{ id: 'review' }] });
    expect(await sending).toBe(false); expect(chat.referenceDocument()).toEqual(captured);
    expect(chat.insertReference({ kind: 'file', value: 'old.ts', label: 'old.ts' })).toBe(false);
    await state.loadConnections();
    const bot = state.createChat({ ...target, id: 'bot', kind: 'assistant' }); await bot.draftReady;
    expect(() => bot.insertReference({ kind: 'skill', value: 'review', label: 'Review' })).toThrow('not supported');
    bot.setDraftText('Bot input'); expect(await bot.send({ prepare: async () => ({ text: 'Bot input', skills: [{ id: 'review' }] }) })).toBe(false);
    expect(bot.error()).toContain('not supported'); expect(bot.draft()).toBe('Bot input');
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(0);
  });
  it('supports assistant @session references with canonical @session JSON wire and rejects non-session kinds', async () => {
    const state = await import('./state'); await state.loadConnections();
    const bot = state.createChat({ kind: 'assistant', id: 'bot-ref', title: 'Bot', directory: '' }); await bot.draftReady;
    expect(() => bot.insertReference({ kind: 'file', value: 'a.ts', label: 'a.ts' })).toThrow('not supported');
    expect(() => bot.insertReference({ kind: 'agent', value: 'explore', label: 'explore' })).toThrow('not supported');
    bot.setDraftText('请帮我看 ');
    expect(bot.insertReference({ kind: 'session', value: 'ses_42', label: '排查支付', directory: '/repo/pay' })).toBe(true);
    expect(bot.draft()).toBe('请帮我看 @排查支付 ');
    expect(bot.references()).toHaveLength(1);
    const previews: string[] = [];
    const dispatches: string[] = [];
    const normal = handle;
    handle = (path, method, body) => path.includes('/assistants/bot-ref/messages') && method === 'POST'
      ? { admitted: true, messageID: (body as Record<string, unknown>).messageID }
      : normal(path, method, body);
    expect(await bot.send({
      onContactPreview: (_id, text) => { previews.push(text); },
      onContactDispatch: (_id, text) => { dispatches.push(text); },
    })).toBe(true);
    const expectedWire = '请帮我看 @session:{"sessionID":"ses_42","directory":"/repo/pay"} ';
    expect(previews).toEqual([expectedWire]);
    expect(dispatches).toEqual([expectedWire]);
    const post = requests().find(input => input.method === 'POST' && input.path.includes('/assistants/bot-ref/messages'));
    expect(post?.body).toMatchObject({ parts: [{ type: 'text', text: expectedWire }] });
  });
  it('durably journals compiled unknown sends before POST and reuses their ID/payload after restart without compiling again', async () => {
    let state = await import('./state'); await state.loadConnections(); const first = state.createChat(target); await first.draftReady; await flush();
    const normal = handle; let postedID = '', postedText = '';
    handle = (path, method, body) => {
      if (path.includes('/prompt?')) {
        const input = body as Record<string, unknown>; postedID = String(input.id); postedText = String(input.text);
        const saved = [...harness.storage.values()].map(value => JSON.parse(value)).find(value => value.pendingSend?.id === postedID);
        expect(saved.pendingSend).toMatchObject({ id: postedID, text: '/explore original', uncertain: true, preparedText: 'prepared', compiled: { text: 'prepared', agents: [{ name: 'explore' }], skills: [{ id: 'review' }] } });
        throw new Error('response lost');
      }
      if (path.includes('/message/msg_')) throw Object.assign(new Error('not found'), { status: 404 });
      return normal(path, method, body);
    };
    first.draft.set('/explore original');
    await first.send({ prepare: async () => ({ text: 'prepared', agents: [{ name: 'explore' }], skills: [{ id: 'review' }] }) });
    await first.flushDraft();
    vi.resetModules(); state = await import('./state'); await state.loadConnections(); const second = state.createChat(target); await second.draftReady; await flush();
    handle = (path, method, body) => {
      if (path.includes('/prompt?')) return { id: (body as Record<string, unknown>).id, sessionID: 's', type: 'user', payload: { text: (body as Record<string, unknown>).text } };
      if (path.includes('/message/msg_')) throw Object.assign(new Error('not found'), { status: 404 });
      return normal(path, method, body);
    };
    expect(second.pendingSend()?.id).toBe(postedID); await second.retrySend();
    const posts = requests().filter(input => input.method === 'POST');
    expect(posts).toHaveLength(2); expect(posts[1].body).toMatchObject({ id: postedID, text: postedText, agents: [{ name: 'explore' }], skills: [{ id: 'review' }] });
    expect(posts.some(input => input.path.includes('/command?'))).toBe(false);
    expect(second.draft()).toBe(''); expect(second.pendingSend()).toBeNull();
  });
  it('restored consumed input is reconciled without reposting and does not erase a newly typed draft', async () => {
    let state = await import('./state'); await state.loadConnections(); const first = state.createChat(target); await first.draftReady;
    first.draft.set('old'); first.pendingSend.set({ id: 'msg_consumed', text: 'old', files: [], delivery: 'queue', uncertain: true }); await first.flushDraft();
    const normal = handle;
    handle = (path, method, body) => path.includes('/message/msg_consumed?') ? { data: { id: 'msg_consumed', type: 'user', text: 'old' } } : normal(path, method, body);
    vi.resetModules(); state = await import('./state'); await state.loadConnections(); const second = state.createChat(target);
    second.draft.set('new user input'); await second.draftReady; await second.recoverPendingSend(); await flush();
    expect(second.pendingSend()).toBeNull(); expect(second.draft()).toBe('new user input');
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(0);
  });
  it('dispatches native shell using verified command-only body and never replays an unknown shell after restart', async () => {
    let state = await import('./state'); await state.loadConnections(); const first = state.createChat(target); await first.draftReady;
    const normal = handle;
    handle = (path, method, body) => { if (path.includes('/shell?')) throw new Error('lost shell acknowledgement'); return normal(path, method, body); };
    first.draft.set('printf TEST'); expect(await first.send({ inputMode: 'shell' })).toBe(false); await first.flushDraft();
    expect(requests().filter(input => input.method === 'POST')).toEqual([{ path: '/api/session/s/shell?directory=%2Frepo', method: 'POST', body: { command: 'printf TEST' }, expectedHost: { hostID: 'one', lease: 'one-lease' } }]);
    vi.resetModules(); state = await import('./state'); await state.loadConnections(); const second = state.createChat(target); await second.draftReady; await flush();
    await second.retrySend(); expect(second.pendingSend()?.inputMode).toBe('shell'); expect(second.draft()).toBe('printf TEST');
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(1);
  });
  it('projects live session.shell.started and session.shell.ended SSE events into native shell messages', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await chat.draftReady; await flush();
    const emitRaw = (payload: Record<string, unknown>) => {
      for (const listener of harness.listeners.get('runtime.event') ?? []) {
        listener({ ...issuedStream(harness.call, 'chat'), data: JSON.stringify(payload) });
      }
    };
    emitRaw({
      id: 'evt_shell_live_1',
      type: 'session.shell.started',
      created: 1000,
      data: { sessionID: 's', shell: { id: 'sh_live_1', command: 'echo hello', status: 'running' } },
    });
    expect(chat.messages().at(-1)).toMatchObject({
      id: 'msg_shell_live_1',
      role: 'user',
      projectionInfo: { nativeType: 'shell', shellID: 'sh_live_1', command: 'echo hello', status: 'running' },
      time: { created: 1000 },
    });
    emitRaw({
      id: 'evt_shell_live_2',
      type: 'session.shell.ended',
      created: 1450,
      data: { sessionID: 's', shell: { id: 'sh_live_1', command: 'echo hello', status: 'exited', exit: 0 }, output: { output: 'hello\n' } },
    });
    expect(chat.messages().at(-1)).toMatchObject({
      id: 'msg_shell_live_1',
      role: 'user',
      projectionInfo: { nativeType: 'shell', shellID: 'sh_live_1', command: 'echo hello', status: 'exited', exit: 0, output: { output: 'hello\n' } },
      time: { created: 1000, completed: 1450 },
    });
  });
  it('reconciles a live shell overlay by shellID without duplicating when authoritative history uses a different message id', async () => {
    const state = await import('./state'); await state.loadConnections();
    const normal = handle;
    let authoritativeShell: Record<string, unknown> = {
      id: 'msg_shell_auth',
      type: 'shell',
      sessionID: 's',
      shellID: 'sh_dup_1',
      command: 'pwd',
      status: 'running',
      time: { created: 1000 },
    };
    handle = (path, method, body) => {
      if (path.includes('/message?')) return { data: [authoritativeShell] };
      return normal(path, method, body);
    };
    const chat = state.createChat(target); await chat.draftReady; await flush();
    const emitRaw = (payload: Record<string, unknown>) => {
      for (const listener of harness.listeners.get('runtime.event') ?? []) {
        listener({ ...issuedStream(harness.call, 'chat'), data: JSON.stringify(payload) });
      }
    };
    // Simulate a gateway that replaced the upstream event id before authoritative history loads.
    authoritativeShell = {
      id: 'msg_shell_auth_2',
      type: 'shell',
      sessionID: 's',
      shellID: 'sh_dup_2',
      command: 'pwd',
      status: 'running',
      time: { created: 2000 },
    };
    emitRaw({
      id: 'evt_42_a1b2c3d4',
      type: 'session.shell.started',
      created: 2000,
      data: { sessionID: 's', shell: { id: 'sh_dup_2', command: 'pwd', status: 'running' } },
    });
    emitRaw({
      id: 'evt_43_a1b2c3d5',
      type: 'session.shell.ended',
      created: 2100,
      data: { sessionID: 's', shell: { id: 'sh_dup_2', command: 'pwd', status: 'exited', exit: 0 }, output: { output: '/repo\n' } },
    });
    // First refresh returns stale running status under the authoritative message id: keep terminal live state without duplicating.
    await chat.load(false, ['messages']);
    expect(chat.messages().filter(m => m.projectionInfo?.shellID === 'sh_dup_2')).toHaveLength(1);
    expect(chat.messages().at(-1)).toMatchObject({
      id: 'msg_shell_auth_2',
      projectionInfo: { nativeType: 'shell', shellID: 'sh_dup_2', status: 'exited', exit: 0, output: { output: '/repo\n' } },
    });
    // Authoritative exited snapshot reconciles cleanly and still leaves a single shell card.
    authoritativeShell = { ...authoritativeShell, status: 'exited', exit: 0, output: { output: '/repo\n' }, time: { created: 2000, completed: 2100 } };
    await chat.load(false, ['messages']);
    expect(chat.messages().filter(m => m.projectionInfo?.shellID === 'sh_dup_2')).toHaveLength(1);
    expect(chat.messages().at(-1)).toMatchObject({
      id: 'msg_shell_auth_2',
      projectionInfo: { nativeType: 'shell', shellID: 'sh_dup_2', status: 'exited', exit: 0, output: { output: '/repo\n' } },
    });
    // Direct exited HTTP snapshot with a mismatched id also drops the provisional shell overlay without duplicating.
    authoritativeShell = {
      id: 'msg_shell_auth_3',
      type: 'shell',
      sessionID: 's',
      shellID: 'sh_dup_3',
      command: 'ls',
      status: 'exited',
      exit: 0,
      output: { output: 'README.md\n' },
      time: { created: 3000, completed: 3050 },
    };
    emitRaw({
      id: 'evt_44_a1b2c3d6',
      type: 'session.shell.started',
      created: 3000,
      data: { sessionID: 's', shell: { id: 'sh_dup_3', command: 'ls', status: 'running' } },
    });
    emitRaw({
      id: 'evt_45_a1b2c3d7',
      type: 'session.shell.ended',
      created: 3050,
      data: { sessionID: 's', shell: { id: 'sh_dup_3', command: 'ls', status: 'exited', exit: 0 }, output: { output: 'README.md\n' } },
    });
    await chat.load(false, ['messages']);
    expect(chat.messages().filter(m => m.projectionInfo?.shellID === 'sh_dup_3')).toHaveLength(1);
    expect(chat.messages().at(-1)).toMatchObject({
      id: 'msg_shell_auth_3',
      projectionInfo: { nativeType: 'shell', shellID: 'sh_dup_3', status: 'exited', exit: 0, output: { output: 'README.md\n' } },
    });
  });
  it('blocks network admission on durable write failure and keeps draft/attachments intact', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await chat.draftReady; await flush();
    chat.draft.set('keep this'); harness.setItem.mockRejectedValue(new Error('quota'));
    expect(await chat.send()).toBe(false); expect(chat.draft()).toBe('keep this'); expect(chat.draftError()).not.toBe('');
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(0);
  });
  it('edits queued text/files only after a durable recovery record and verifies cancellation without posting', async () => {
    const state = await import('./state'); await state.loadConnections();
    let queued = true; const normal = handle;
    const item = { id: 'q', sessionID: 's', type: 'user', delivery: 'queue', payload: { text: 'queued text', files: [{ source: { type: 'uri', uri: 'attachment://queue' }, name: 'q.txt', mime: 'text/plain' }] } };
    handle = (path, method, body) => {
      if (path.includes('/inbox?')) return queued ? [item] : [];
      if (path.includes('/inbox/q?') && method === 'DELETE') {
        const saved = [...harness.storage.values()].map(value => JSON.parse(value)).find(value => value.queueEdit?.id === 'q');
        expect(saved.draft).toBe('queued text'); expect(saved.attachments[0].uri).toBe('attachment://queue');
        queued = false; return null;
      }
      if (path.includes('/message/q?')) throw Object.assign(new Error('not found'), { status: 404 });
      return normal(path, method, body);
    };
    const chat = state.createChat(target); await chat.draftReady; await flush();
    expect(await chat.editInbox('q')).toBe(true);
    expect(chat.draft()).toBe('queued text'); expect(chat.attachments()[0]?.uri).toBe('attachment://queue');
    expect(chat.queueEdit()).toBeNull(); expect(chat.inbox()).toEqual([]);
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(0);
  });
  it('reconciles a lost queue-edit DELETE acknowledgement before retrying the mutation', async () => {
    const state = await import('./state'); await state.loadConnections(); const normal = handle;
    const file = { uri: 'attachment://queue', name: 'queued.txt', mime: 'text/plain' };
    const item = { id: 'q', sessionID: 's', type: 'user', delivery: 'queue', payload: { text: 'queued text', files: [file] } };
    let queued = true, deletes = 0;
    handle = (path, method, body) => {
      if (path.includes('/inbox?')) return queued ? [item] : [];
      if (path.includes('/inbox/q?') && method === 'DELETE') {
        deletes++;
        if (!queued) throw Object.assign(new Error('already removed'), { status: 404 });
        queued = false; throw new Error('lost DELETE acknowledgement');
      }
      if (path.includes('/message/q?')) throw Object.assign(new Error('not found'), { status: 404 });
      return normal(path, method, body);
    };
    const chat = state.createChat(target); await chat.draftReady; await flush();
    expect(await chat.editInbox('q')).toBe(false);
    expect(chat.queueEdit()).toMatchObject({ id: 'q', text: 'queued text', files: [file] });
    expect(await chat.send()).toBe(false);
    expect(await chat.editInbox('q')).toBe(true);
    expect(deletes).toBe(1); expect(chat.queueEdit()).toBeNull();
    expect(chat.draft()).toBe('queued text'); expect(chat.attachments()).toEqual([file]);
    expect(chat.inbox()).toEqual([]); expect(chat.queueError()).toBe('');
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(0);
  });
  it.each([false, true])('queue-edit retry detects promoted input without DELETE or resend (later edit=%s)', async laterEdit => {
    const state = await import('./state'); await state.loadConnections(); const normal = handle;
    let queued = true, delivered = false, deletes = 0;
    handle = (path, method, body) => {
      if (path.includes('/inbox?')) return queued ? [{ id: 'q', sessionID: 's', type: 'user', delivery: 'queue', payload: { text: 'queued text' } }] : [];
      if (path.includes('/inbox/q?') && method === 'DELETE') {
        deletes++; queued = false; delivered = true; throw new Error('lost DELETE acknowledgement');
      }
      if (path.includes('/message/q?')) {
        if (delivered) return { data: { id: 'q', type: 'user', text: 'queued text' } };
        throw Object.assign(new Error('not found'), { status: 404 });
      }
      return normal(path, method, body);
    };
    const chat = state.createChat(target); await chat.draftReady; await flush();
    expect(await chat.editInbox('q')).toBe(false);
    if (laterEdit) chat.setDraftText('Later unrelated edit');
    expect(await chat.editInbox('q')).toBe(false);
    expect(deletes).toBe(1); expect(chat.inbox()).toEqual([]);
    expect(chat.draft()).toBe(laterEdit ? 'Later unrelated edit' : '');
    if (laterEdit) expect(chat.queueEdit()?.id).toBe('q');
    else expect(chat.queueEdit()).toBeNull();
    expect(await chat.send()).toBe(false);
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(0);
  });
  it.each(['message', 'inbox'])('queue-edit retry retains unknown authority on %s read failure, then reconciles with GET only', async failedRead => {
    const state = await import('./state'); await state.loadConnections(); const normal = handle;
    let queued = true, unreadable = false, deletes = 0;
    handle = (path, method, body) => {
      if (path.includes('/inbox?')) {
        if (unreadable && failedRead === 'inbox') throw Object.assign(new Error('read unavailable'), { status: 503 });
        return queued ? [{ id: 'q', sessionID: 's', type: 'user', delivery: 'queue', payload: { text: 'queued text' } }] : [];
      }
      if (path.includes('/inbox/q?') && method === 'DELETE') { deletes++; queued = false; throw new Error('lost DELETE acknowledgement'); }
      if (path.includes('/message/q?')) {
        const failed = unreadable && failedRead === 'message';
        throw Object.assign(new Error(failed ? 'read unavailable' : 'not found'), { status: failed ? 503 : 404 });
      }
      return normal(path, method, body);
    };
    const chat = state.createChat(target); await chat.draftReady; await flush();
    expect(await chat.editInbox('q')).toBe(false); unreadable = true;
    expect(await chat.editInbox('q')).toBe(false);
    expect(chat.queueEdit()?.id).toBe('q'); expect(chat.draft()).toBe('queued text');
    expect(chat.queueError()).toBe('read unavailable'); expect(await chat.send()).toBe(false);
    unreadable = false; expect(await chat.editInbox('q')).toBe(true);
    expect(chat.queueEdit()).toBeNull(); expect(deletes).toBe(1);
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(0);
  });
  it('queue-edit retry may DELETE again only when both reads confirm the same input is still pending', async () => {
    const state = await import('./state'); await state.loadConnections(); const normal = handle;
    let queued = true, deletes = 0;
    handle = (path, method, body) => {
      if (path.includes('/inbox?')) return queued ? [{ id: 'q', sessionID: 's', type: 'user', delivery: 'queue', payload: { text: 'queued text' } }] : [];
      if (path.includes('/inbox/q?') && method === 'DELETE') {
        deletes++; if (deletes === 1) throw new Error('DELETE unavailable');
        queued = false; return null;
      }
      if (path.includes('/message/q?')) throw Object.assign(new Error('not found'), { status: 404 });
      return normal(path, method, body);
    };
    const chat = state.createChat(target); await chat.draftReady; await flush();
    expect(await chat.editInbox('q')).toBe(false);
    expect(await chat.editInbox('q')).toBe(true);
    expect(deletes).toBe(2); expect(chat.queueEdit()).toBeNull(); expect(chat.error()).toBe('');
    expect(chat.draft()).toBe('queued text');
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(0);
  });
  it('queue-edit recovery does not adopt a late read after the runtime lease changes', async () => {
    const state = await import('./state'); await state.loadConnections(); const normal = handle;
    let queued = true, deletes = 0;
    const gate = deferred<unknown>(); let gateRead = false;
    handle = (path, method, body) => {
      if (path.includes('/inbox?')) return queued ? [{ id: 'q', sessionID: 's', type: 'user', delivery: 'queue', payload: { text: 'queued text' } }] : [];
      if (path.includes('/inbox/q?') && method === 'DELETE') { deletes++; queued = false; throw new Error('lost DELETE acknowledgement'); }
      if (path.includes('/message/q?')) {
        if (gateRead) return gate.promise;
        throw Object.assign(new Error('not found'), { status: 404 });
      }
      return normal(path, method, body);
    };
    const chat = state.createChat(target); await chat.draftReady; await flush();
    expect(await chat.editInbox('q')).toBe(false); gateRead = true;
    const retry = chat.editInbox('q'); await flush();
    state.app.runtimeScope.set({ hostID: 'one', lease: 'replacement-lease' });
    gate.resolve({ data: { id: 'q', type: 'user', text: 'queued text' } });
    expect(await retry).toBe(false);
    expect(chat.queueEdit()?.id).toBe('q'); expect(chat.draft()).toBe('queued text');
    expect(deletes).toBe(1); expect(requests().filter(input => input.method === 'POST')).toHaveLength(0);
  });
  it('queue-edit retry cannot DELETE until its recovery record is durably stored', async () => {
    const state = await import('./state'); await state.loadConnections(); const normal = handle;
    let queued = true, deletes = 0;
    handle = (path, method, body) => {
      if (path.includes('/inbox?')) return queued ? [{ id: 'q', sessionID: 's', type: 'user', delivery: 'queue', payload: { text: 'queued text' } }] : [];
      if (path.includes('/inbox/q?') && method === 'DELETE') { deletes++; queued = false; return null; }
      if (path.includes('/message/q?')) throw Object.assign(new Error('not found'), { status: 404 });
      return normal(path, method, body);
    };
    const chat = state.createChat(target); await chat.draftReady; await flush();
    harness.setItem.mockRejectedValue(new Error('storage unavailable'));
    expect(await chat.editInbox('q')).toBe(false); expect(deletes).toBe(0);
    expect(await chat.editInbox('q')).toBe(false); expect(deletes).toBe(0);
    expect(chat.queueEdit()?.id).toBe('q'); expect(chat.draft()).toBe('queued text');
    harness.setItem.mockImplementation(async (key: string, value: string) => { harness.storage.set(key, value); });
    expect(await chat.editInbox('q')).toBe(true); expect(deletes).toBe(1);
    expect(chat.queueEdit()).toBeNull(); expect(chat.draft()).toBe('queued text');
  });
  it('cold queue-edit recovery confirms a lost DELETE with GET only and preserves the attachment draft', async () => {
    let state = await import('./state'); await state.loadConnections(); const normal = handle;
    const file = { uri: 'attachment://queue', name: 'queued.txt', mime: 'text/plain' };
    let queued = true, deletes = 0;
    handle = (path, method, body) => {
      if (path.includes('/inbox?')) return queued ? [{ id: 'q', sessionID: 's', type: 'user', delivery: 'queue', payload: { text: 'queued text', files: [file] } }] : [];
      if (path.includes('/inbox/q?') && method === 'DELETE') { deletes++; queued = false; throw new Error('lost DELETE acknowledgement'); }
      if (path.includes('/message/q?')) throw Object.assign(new Error('not found'), { status: 404 });
      return normal(path, method, body);
    };
    const first = state.createChat(target); await first.draftReady; await flush();
    expect(await first.editInbox('q')).toBe(false); await first.flushDraft();
    harness.disposers.forEach(stop => stop()); harness.cleanups.forEach(stop => stop());
    harness.disposers = []; harness.cleanups = []; harness.listeners.clear();
    vi.resetModules(); state = await import('./state'); await state.loadConnections();
    const restored = state.createChat(target); await restored.draftReady; await flush();
    expect(restored.queueEdit()).toBeNull(); expect(deletes).toBe(1);
    expect(restored.draft()).toBe('queued text'); expect(restored.attachments()).toEqual([file]);
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(0);
  });
  it('detects consumption during queue editing and never turns the consumed item into a sendable duplicate', async () => {
    const state = await import('./state'); await state.loadConnections(); const normal = handle;
    let queued = true;
    handle = (path, method, body) => {
      if (path.includes('/inbox?')) return queued ? [{ id: 'q', sessionID: 's', type: 'user', delivery: 'queue', payload: { text: 'old queued' } }] : [];
      if (path.includes('/inbox/q?') && method === 'DELETE') { queued = false; emit('session.inbox.delivered', { sessionID: 's', inboxID: 'q' }); return null; }
      if (path.includes('/message/q?')) return { data: { id: 'q', type: 'user', text: 'old queued' } };
      return normal(path, method, body);
    };
    const chat = state.createChat(target); await chat.draftReady; await flush();
    expect(await chat.editInbox('q')).toBe(false); expect(chat.draft()).toBe('');
    expect(await chat.send()).toBe(false); expect(chat.inbox()).toEqual([]);
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(0);
  });
  it('steers/cancels only revalidated inbox IDs with the native PATCH/DELETE contract', async () => {
    const state = await import('./state'); await state.loadConnections(); const normal = handle;
    let items = [{ id: 'q', sessionID: 's', type: 'user', delivery: 'queue', payload: { text: 'queued' } }];
    handle = (path, method, body) => {
      if (path.includes('/inbox?')) return items;
      if (path.includes('/inbox/q?') && method === 'DELETE') { items = []; return null; }
      return normal(path, method, body);
    };
    const chat = state.createChat(target); await chat.draftReady; await flush();
    expect(await chat.steerInbox('q')).toBe(true); expect(await chat.cancelInbox('q')).toBe(true);
    expect(await chat.steerInbox('q')).toBe(false);
    expect(requests().filter(input => input.method === 'PATCH' || input.method === 'DELETE')).toEqual([
      { path: '/api/session/s/inbox/q?directory=%2Frepo', method: 'PATCH', body: { delivery: 'steer' }, expectedHost: { hostID: 'one', lease: 'one-lease' } },
      { path: '/api/session/s/inbox/q?directory=%2Frepo', method: 'DELETE', expectedHost: { hostID: 'one', lease: 'one-lease' } },
    ]);
  });
  it('keeps queue mutation errors visible across successful background snapshot reads', async () => {
    const state = await import('./state'); await state.loadConnections(); const normal = handle;
    let rejecting = true;
    handle = (path, method, body) => {
      if (path.includes('/inbox?')) return [{ id: 'q', sessionID: 's', type: 'user', delivery: 'queue', payload: { text: 'queued' } }];
      if (path.includes('/inbox/q?') && method === 'DELETE' && rejecting) throw new Error('queue unavailable');
      return normal(path, method, body);
    };
    const chat = state.createChat(target); await chat.draftReady; await flush();
    expect(await chat.cancelInbox('q')).toBe(false);
    await chat.load();
    expect(chat.queueError()).toBe('queue unavailable'); expect(chat.inbox()).toHaveLength(1);
    rejecting = false; expect(await chat.cancelInbox('q')).toBe(true); expect(chat.queueError()).toBe('');
  });
  it('reports queue errors through onQueueError and auto-reconciles queueEdit on session.inbox.cancelled', async () => {
    const state = await import('./state'); await state.loadConnections(); const normal = handle;
    const errors: Array<'failed' | 'unknown'> = [];
    let queued = true, deletes = 0;
    handle = (path, method, body) => {
      if (path.includes('/inbox?')) return queued ? [{ id: 'q', sessionID: 's', type: 'user', delivery: 'queue', payload: { text: 'queued text' } }] : [];
      if (path.includes('/inbox/q?') && method === 'PATCH') throw new Error('steer unavailable');
      if (path.includes('/inbox/q?') && method === 'DELETE') {
        deletes++; queued = false; throw new Error('lost DELETE acknowledgement');
      }
      if (path.includes('/message/q?')) throw Object.assign(new Error('not found'), { status: 404 });
      return normal(path, method, body);
    };
    const chat = state.createChat(target, { onQueueError: kind => errors.push(kind) });
    await chat.draftReady; await flush();
    expect(await chat.steerInbox('q')).toBe(false);
    expect(errors).toEqual(['failed']);
    expect(await chat.editInbox('q')).toBe(false);
    expect(errors).toEqual(['failed', 'unknown']);
    expect(chat.queueEdit()?.id).toBe('q');
    // Server cancellation event auto-reconciles the pending queueEdit without repeating DELETE or firing another error toast.
    emit('session.inbox.cancelled', { sessionID: 's', inboxID: 'q' });
    await flush();
    expect(chat.queueEdit()).toBeNull();
    expect(chat.draft()).toBe('queued text');
    expect(deletes).toBe(1);
    expect(errors).toEqual(['failed', 'unknown']);
  });
  it('uses native interrupt without treating its acknowledgement as authoritative idle', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    const normal = handle;
    handle = (path, method, body) => path === '/api/session/active' ? { s: { type: 'running' } } : normal(path, method, body);
    emit('session.execution.started', { sessionID: 's' });
    await chat.stop();
    expect(requests().filter(input => input.method === 'POST')).toEqual([{ path: '/api/session/s/interrupt?directory=%2Frepo&resume=true', method: 'POST', body: {}, expectedHost: { hostID: 'one', lease: 'one-lease' } }]);
    expect(chat.busy()).toBe(true);
    emit('session.execution.interrupted', { sessionID: 's', reason: 'user' }); expect(chat.busy()).toBe(false);
  });
  it('retains native execution failure before an assistant row exists until a new execution starts', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    emit('session.execution.failed', { sessionID: 's', error: { type: 'provider.auth', message: 'Provider rejected' } });
    expect(chat.busy()).toBe(false); expect(chat.error()).toBe('Provider rejected');
    await vi.advanceTimersByTimeAsync(120);
    expect(chat.executionError()).toBe('Provider rejected'); expect(chat.error()).toBe('Provider rejected');
    emit('session.execution.started', { sessionID: 's' });
    expect(chat.executionError()).toBe(''); expect(chat.error()).toBe(''); expect(chat.busy()).toBe(true);
  });
  it('publishes retry/transport state and clears retry only on resumed output or authority', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    expect(chat.streamState()).toBe('connecting');
    emit('server.connected', {}); expect(chat.streamState()).toBe('live');
    emit('session.retry.scheduled', { sessionID: 's', attempt: 2, at: 9000, error: { message: 'temporary' } });
    expect(chat.busy()).toBe(true); expect(chat.retry()).toMatchObject({ attempt: 2, at: 9000 });
    emit('session.tool.progress', { sessionID: 's', assistantMessageID: 'm', id: 'call', metadata: {} });
    expect(chat.retry()).not.toBeNull();
    emit('session.reasoning.delta', { sessionID: 's', assistantMessageID: 'm', ordinal: 0, delta: 'resumed' });
    expect(chat.retry()).toBeNull(); expect(chat.busy()).toBe(true);
    for (const listener of harness.listeners.get('runtime.disconnected') ?? []) listener(issuedStream(harness.call));
    expect(chat.streamState()).toBe('disconnected'); expect(chat.busy()).toBe(true);
    for (const listener of harness.listeners.get('runtime.event') ?? []) listener({ ...issuedStream(harness.call), type: 'reconnected' });
    await vi.advanceTimersByTimeAsync(120); expect(chat.streamState()).toBe('live'); expect(chat.busy()).toBe(false);
  });
  it('routes registered slash commands to native command, never prompt, including while busy', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    const normal = handle;
    handle = (path, method, body) => path.startsWith('/api/command?') ? { data: [{ name: 'goal', description: 'Goal' }] } : normal(path, method, body);
    emit('session.execution.started', { sessionID: 's' });
    chat.draft.set('/GOAL pause'); expect(await chat.send()).toBe(true);
    const posts = requests().filter(input => input.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ path: '/api/session/s/command?directory=%2Frepo', body: { name: 'goal', text: 'pause', delivery: 'queue' } });
    expect(posts[0].body).not.toHaveProperty('id');
    expect(chat.draft()).toBe(''); expect(chat.pendingSend()).toBeNull();
    expect(await chat.command('explore', 'inspect')).toBe(false);
    expect(chat.draft()).toBe('/explore inspect'); expect(chat.error()).not.toBe('');
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(1);
  });
  it('preserves ambiguous commands and never retries a non-idempotent native 204 operation', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    const normal = handle;
    handle = (path, method, body) => {
      if (path.startsWith('/api/command?')) return { data: [{ name: 'goal' }] };
      if (path.includes('/command?')) throw new Error('lost 204 response');
      return normal(path, method, body);
    };
    expect(await chat.command('goal', 'clear')).toBe(false);
    expect(chat.pendingSend()?.uncertain).toBe(true); expect(chat.draft()).toBe('/goal clear');
    chat.draft.set('later draft'); await chat.retrySend();
    expect(chat.draft()).toBe('later draft'); expect(chat.pendingSend()?.command).toEqual({ name: 'goal', text: 'clear' });
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(1);
  });
  it('catalog failures preserve command draft without marking an undispatched command uncertain', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    const normal = handle;
    handle = (path, method, body) => { if (path.startsWith('/api/command?')) throw new Error('offline catalog'); return normal(path, method, body); };
    expect(await chat.command('explore', 'inspect')).toBe(false);
    expect(chat.pendingSend()?.uncertain).toBe(false); expect(chat.draft()).toBe('/explore inspect');
    expect(requests().filter(input => input.method === 'POST')).toHaveLength(0);
  });
  it('renders native text/reasoning/tool deltas without token-frequency GETs and deduplicates event IDs', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    const history = chat.messages()[0]; harness.call.mockClear();
    emit('session.step.started', { sessionID: 's', assistantMessageID: 'new' });
    emit('session.text.started', { sessionID: 's', assistantMessageID: 'new', ordinal: 0 });
    for (let count = 0; count < 100; count++) emit('session.text.delta', { sessionID: 's', assistantMessageID: 'new', ordinal: 0, delta: 'a' });
    const payload = { ...issuedStream(harness.call), data: JSON.stringify({ id: 'evt_once', created: 10, type: 'session.text.delta', data: { sessionID: 's', assistantMessageID: 'new', ordinal: 0, delta: 'b' } }) };
    for (let count = 0; count < 2; count++) for (const listener of harness.listeners.get('runtime.event') ?? []) listener(payload);
    emit('session.reasoning.delta', { sessionID: 's', assistantMessageID: 'new', ordinal: 0, delta: 'think' });
    emit('session.tool.input.started', { sessionID: 's', assistantMessageID: 'new', id: 'call_z', name: 'shell' });
    emit('session.tool.called', { sessionID: 's', assistantMessageID: 'new', id: 'call_z', input: { command: 'printf OK' } });
    emit('session.tool.success', { sessionID: 's', assistantMessageID: 'new', id: 'call_z', content: [{ type: 'text', text: 'OK' }] });
    await vi.advanceTimersByTimeAsync(120);
    expect(requests()).toHaveLength(0);
    expect(chat.messages()[0]).toBe(history);
    expect(chat.messages()[1]).toMatchObject({ id: 'new', text: 'a'.repeat(100) + 'b', reasoning: 'think', tools: [{ id: 'call_z', state: { status: 'completed', output: 'OK' } }] });
    expect(chat.busy()).toBe(true);
  });
  it('protects live native content from stale GET completion and repairs it on terminal authority', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    emit('server.connected', {}); await vi.advanceTimersByTimeAsync(120);
    const late = deferred<unknown>(), normal = handle;
    handle = (path, method, body) => path.includes('/message?') ? late.promise : normal(path, method, body);
    const read = chat.load();
    emit('session.text.delta', { sessionID: 's', assistantMessageID: 'new', ordinal: 0, delta: 'live' });
    late.resolve({ data: [{ id: 'new', type: 'assistant', content: [{ type: 'text', text: 'old' }] }] }); await read;
    expect(chat.messages().find(message => message.id === 'new')?.text).toBe('live');
    handle = (path, method, body) => path.includes('/message?') ? { data: [{ id: 'new', type: 'assistant', content: [{ type: 'text', text: 'final' }] }] } : normal(path, method, body);
    emit('session.execution.succeeded', { sessionID: 's' }); await vi.advanceTimersByTimeAsync(120);
    expect(chat.messages().find(message => message.id === 'new')?.text).toBe('final');
    expect(chat.busy()).toBe(false);
  });
  it('heals nameless mid-lifecycle tool events from in-flight GET and schedules recovery when no GET is in flight', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    emit('server.connected', {}); await vi.advanceTimersByTimeAsync(120);
    // Case 1: mid-turn tool.success (no name in OpenCode v2 schema) arrives while GET /message is in flight.
    const late = deferred<unknown>(), normal = handle;
    handle = (path, method, body) => path.includes('/message?') ? late.promise : normal(path, method, body);
    const read = chat.load();
    emit('session.tool.success', { sessionID: 's', assistantMessageID: 'step-a', id: 'call-16', content: [{ type: 'text', text: 'LIVE OUTPUT' }] });
    emit('session.tool.input.started', { sessionID: 's', assistantMessageID: 'step-a', id: 'call-17', name: 'bash' });
    emit('session.tool.called', { sessionID: 's', assistantMessageID: 'step-a', id: 'call-17', input: { command: 'sleep 10' } });
    late.resolve({
      data: [{
        id: 'step-a', type: 'assistant', modelID: 'claude', providerID: 'anthropic',
        content: [
          { type: 'text', text: 'Inspecting.' },
          { type: 'tool', id: 'call-15', name: 'grep', state: { status: 'completed', input: { pattern: 'foo' }, output: 'hit' } },
          { type: 'tool', id: 'call-16', name: 'read', time: { ran: 50 }, state: { status: 'running', input: { filePath: 'src/a.ts' } } },
        ],
      }],
    });
    await read;
    const healed = chat.messages().find(message => message.id === 'step-a')!;
    expect(healed.modelID).toBe('claude');
    expect(healed.content?.map(part => part.type === 'tool' ? `${part.id}:${part.name}:${(part.state as { status?: string }).status}` : part.type))
      .toEqual(['text', 'call-15:grep:completed', 'call-16:read:completed', 'call-17:bash:running']);
    expect(healed.tools.find(tool => tool.id === 'call-16')?.state).toMatchObject({
      status: 'completed',
      input: { filePath: 'src/a.ts' },
      output: 'LIVE OUTPUT',
      time: { start: 50 },
    });

    // Case 2: mid-lifecycle nameless tool event arrives with no GET in flight -> recovers real name via targeted messages read.
    harness.call.mockClear();
    handle = (path, method, body) => path.includes('/message?')
      ? {
          data: [
            { id: 'step-a', type: 'assistant', content: healed.content },
            { id: 'step-b', type: 'assistant', content: [{ type: 'tool', id: 'call-18', name: 'grep', state: { status: 'running', input: { pattern: 'bar' } } }] },
          ],
        }
      : normal(path, method, body);
    emit('session.tool.called', { sessionID: 's', assistantMessageID: 'step-b', id: 'call-18', input: { pattern: 'bar' } });
    emit('session.tool.progress', { sessionID: 's', assistantMessageID: 'step-b', id: 'call-18', metadata: { count: 2 } });
    await vi.advanceTimersByTimeAsync(120);
    const messageReads = requests().filter(request => request.path.includes('/message?'));
    expect(messageReads).toHaveLength(1);
    const recovered = chat.messages().find(message => message.id === 'step-b')!;
    expect(recovered.tools[0]).toMatchObject({ id: 'call-18', name: 'grep', state: { status: 'running', input: { pattern: 'bar' }, metadata: { count: 2 } } });
  });
  it('keeps global disconnect offline through old HTTP completions and only recovers after a successful reconnect snapshot', async () => {
    const state = await import('./state'); await state.loadConnections();
    const normal = handle;
    handle = (path, method, body) => {
      if (path === '/api/config/settings') return { projects: [] };
      if (path === '/api/yuri/session-index') return { available: true, directories: [] };
      if (path === '/api/yuri/scheduled-tasks') return { tasks: [] };
      return normal(path, method, body);
    };
    state.runtimeLifecycle(); await flush(); expect(state.app.online()).toBe(true);
    for (const listener of harness.listeners.get('runtime.disconnected') ?? []) listener({ key: 'chat' });
    expect(state.app.online()).toBe(true);
    const late = deferred<unknown>(), healthy = handle;
    handle = (path, method, body) => path === '/api/yuri/session-index' ? late.promise : healthy(path, method, body);
    const oldRead = state.refresh();
    for (const listener of harness.listeners.get('runtime.disconnected') ?? []) listener(issuedStream(harness.call, 'global'));
    expect(state.app.online()).toBe(false);
    late.resolve({ available: true, directories: [] }); await oldRead;
    expect(state.app.online()).toBe(false);
    await state.refresh(); expect(state.app.online()).toBe(false);
    handle = () => { throw new Error('offline'); };
    emit('server.connected', {}, 'global');
    await flush(); expect(state.app.online()).toBe(false);
    handle = healthy;
    emit('server.connected', {}, 'global');
    expect(state.app.online()).toBe(false);
    await flush(); expect(state.app.online()).toBe(true);
    harness.disposers[0]!();
    expect(harness.listeners.get('runtime.disconnected')?.size).toBe(0);
  });
  it.each([false, true])('reconciles session work once across transport open and its product ready event (after read: %s)', async afterRead => {
    const state = await import('./state'); await state.loadConnections();
    state.runtimeLifecycle(); await flush();
    const count = (path: string) => requests().filter(request => request.path === path).length;
    for (const listener of harness.listeners.get('runtime.disconnected') ?? []) listener(issuedStream(harness.call, 'global'));
    const before = count('/api/session/active');
    const shellReads = count('/api/debug/location');
    emit('server.connected', {}, 'global');
    if (afterRead) await flush();
    emit('yuri:event-stream-ready', { sessionWork: true }, 'global');
    await flush();
    expect(count('/api/session/active') - before).toBe(1);
    expect(count('/api/debug/location') - shellReads).toBe(1);
    expect(state.sessionWork().authoritative).toBe(true);

    emit('yuri:session-work-ready', {}, 'global'); await flush();
    expect(count('/api/session/active') - before).toBe(2);
  });
  it('clears a finished task when the index revision arrives without the live completion event', async () => {
    const state = await import('./state'); await state.loadConnections();
    const normal = handle;
    let active: unknown = { data: { s: { type: 'running' } } };
    handle = (path, method, body) => path === '/api/session/active' ? active : normal(path, method, body);
    state.app.sessions.set([target]);
    state.runtimeLifecycle(); await flush();
    emit('yuri:event-stream-ready', { sessionWork: true }, 'global'); await flush();
    expect(state.sessionWork().authoritative).toBe(true);
    expect(state.sessionWork().running.has('s')).toBe(true);

    active = { data: {} };
    for (let index = 0; index < 10; index++) emit('yuri:session-index-changed', { revision: index }, 'global');
    const reads = () => requests().filter(input => input.path === '/api/session/active').length;
    const before = reads();
    await vi.advanceTimersByTimeAsync(1200);
    expect(state.sessionWork().running.has('s')).toBe(false);
    expect(reads() - before).toBe(1);
  });
  it('recognizes a recovered Host before the scheduled task catalog finishes', async () => {
    const state = await import('./state'); await state.loadConnections();
    state.runtimeLifecycle(); await flush();
    const tasks = deferred<unknown>(), normal = handle;
    handle = (path, method, body) => {
      if (path === '/api/config/settings') return { projects: [] };
      if (path === '/api/yuri/session-index') return { available: true, directories: [] };
      if (path === '/api/yuri/scheduled-tasks') return tasks.promise;
      return normal(path, method, body);
    };
    for (const listener of harness.listeners.get('runtime.disconnected') ?? []) listener(issuedStream(harness.call, 'global'));
    emit('server.connected', {}, 'global');
    try {
      await flush();
      expect(state.app.online()).toBe(true);
      expect(state.app.notificationCatalog().complete).toBe(false);
      for (const listener of harness.listeners.get('runtime.disconnected') ?? []) listener(issuedStream(harness.call, 'global'));
    } finally {
      tasks.resolve({ tasks: [] }); await flush();
    }
    expect(state.app.notificationCatalog().complete).toBe(true);
    expect(state.app.online()).toBe(false);
  });
  it('ignores an old global subscription after the connection generation changes', async () => {
    const state = await import('./state'); await state.loadConnections(); state.runtimeLifecycle(); await flush();
    harness.call.mockResolvedValueOnce({ connections: [{ id: 'two', url: 'https://other.example' }], selected: 'two' });
    await state.loadConnections(); state.app.online.set(true);
    for (const listener of harness.listeners.get('runtime.disconnected') ?? []) listener({ key: 'global' });
    expect(state.app.online()).toBe(true);
    harness.call.mockClear();
    for (const listener of harness.listeners.get('runtime.event') ?? []) listener({ type: 'reconnected', key: 'global' });
    expect(harness.call).not.toHaveBeenCalled();
  });
  it('preserves busy across chat disconnect and rejects unissued stale frames until ready compensation', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    emit('session.execution.started', { sessionID: 's' }); expect(chat.busy()).toBe(true);
    const late = deferred<unknown>(), normal = handle;
    handle = (path, method, body) => path === '/api/session/active' ? late.promise : normal(path, method, body);
    const read = chat.load();
    for (const listener of harness.listeners.get('runtime.disconnected') ?? []) listener(issuedStream(harness.call));
    late.resolve({}); await read;
    for (const listener of harness.listeners.get('runtime.event') ?? []) listener({ key: 'chat', data: JSON.stringify({ type: 'session.idle', data: { sessionID: 's' } }) });
    expect(chat.busy()).toBe(true);
    for (const listener of harness.listeners.get('runtime.event') ?? []) listener({ ...issuedStream(harness.call), type: 'reconnected' });
    await vi.advanceTimersByTimeAsync(120); expect(chat.busy()).toBe(false);
  });
  it('reselecting the current connection never stops or replaces live streams', async () => {
    const state = await import('./state'); await state.loadConnections();
    state.runtimeLifecycle(); const chat = state.createChat(target); await flush();
    const connection = state.app.connection(), epoch = state.epoch(); harness.call.mockClear();
    await state.switchConnection('one');
    expect(harness.call).not.toHaveBeenCalled();
    expect(state.app.connection()).toBe(connection); expect(state.epoch()).toBe(epoch);
    emit('session.execution.started', { sessionID: 's' }); expect(chat.busy()).toBe(true);
  });
  it('ordinary metadata reads do not invalidate a connection when lastUsedAt changes', async () => {
    const state = await import('./state'); await state.loadConnections();
    const connection = state.app.connection(), epoch = state.epoch();
    harness.call.mockResolvedValueOnce({ connections: [{ ...connection, lastUsedAt: 500 }], selected: 'one', runtimeScope: { hostID: 'one', lease: 'one-lease' } });
    await state.loadConnections();
    expect(state.app.connection()).toBe(connection); expect(state.epoch()).toBe(epoch);
    expect(state.app.connections()[0]?.lastUsedAt).toBe(500);
  });
  it('explicit same-host reconnect fences old requests immediately and changes the stream binding', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    const connection = state.app.connection(), epoch = state.epoch();
    state.app.projects.set([{ id: 'p', name: 'Project', path: '/repo' }]);
    const late = deferred<unknown>(), snapshot = deferred<unknown>(), normal = handle;
    handle = (path, method, body) => path.includes('/message?') ? late.promise : normal(path, method, body);
    const read = chat.load();
    harness.call.mockImplementationOnce(() => snapshot.promise);
    const reconnect = state.loadConnections({ forceReconnect: true });
    expect(state.epoch()).toBe(epoch + 1);
    late.resolve({ data: [{ id: 'stale', type: 'user', text: 'old authorization' }] }); await read;
    expect(chat.messages().map(message => message.id)).toEqual(['history']);
    snapshot.resolve({ connections: [{ ...connection, lastUsedAt: 500 }], selected: 'one', runtimeScope: { hostID: 'one', lease: 'renewed-lease' } }); await reconnect;
    expect(state.app.connection()).toEqual({ ...connection, lastUsedAt: 500 });
    expect(state.app.connection()).not.toBe(connection); expect(state.epoch()).toBe(epoch + 1);
    expect(state.app.projects()).toEqual([{ id: 'p', name: 'Project', path: '/repo' }]);
    harness.call.mockClear(); state.runtimeLifecycle(); await flush();
    expect(harness.call.mock.calls).toContainEqual(['runtime.stream', { path: '/api/yuri/events', key: 'global', expectedHost: { hostID: 'one', lease: 'renewed-lease' } }]);
  });
  it('a newer ordinary snapshot retains a pending explicit reconnect boundary', async () => {
    const state = await import('./state'); await state.loadConnections();
    const connection = state.app.connection(), epoch = state.epoch(), snapshot = deferred<unknown>();
    harness.call.mockImplementationOnce(() => snapshot.promise);
    const forced = state.loadConnections({ forceReconnect: true });
    await state.loadConnections();
    expect(state.app.connection()).not.toBe(connection); expect(state.epoch()).toBe(epoch + 1);
    const rebound = state.app.connection();
    snapshot.resolve({ connections: [{ ...connection, label: 'stale metadata' }], selected: 'one', runtimeScope: { hostID: 'one', lease: 'stale-lease' } }); await forced;
    expect(state.app.connection()).toBe(rebound); expect(state.epoch()).toBe(epoch + 1);
  });
  it('never infers busy from history; live events beat an older active snapshot', async () => {
    const state = await import('./state'); await state.loadConnections();
    const active = deferred<unknown>(), normal = handle;
    handle = (path, method, body) => path === '/api/session/active' ? active.promise : normal(path, method, body);
    const chat = state.createChat(target); await flush();
    expect(chat.busy()).toBe(false);
    emit('session.execution.started', { sessionID: 's' });
    expect(chat.busy()).toBe(true);
    active.resolve({}); await flush();
    expect(chat.busy()).toBe(true);
    emit('session.execution.succeeded', { sessionID: 's' }); expect(chat.busy()).toBe(false);
  });
  it('ignores 100 unrelated stream events and coalesces relevant events at 120ms', async () => {
    const state = await import('./state'); await state.loadConnections();
    const chat = state.createChat(target); await flush(); emit('server.connected', {}); await vi.advanceTimersByTimeAsync(120); harness.call.mockClear();
    for (let count = 0; count < 100; count++) emit('message.updated', { info: { sessionID: 'other' } });
    await vi.advanceTimersByTimeAsync(120); expect(requests()).toHaveLength(0);
    for (let count = 0; count < 100; count++) emit('message.updated', { info: { sessionID: 's' } });
    await vi.advanceTimersByTimeAsync(119); expect(requests()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1); expect(requests().filter(input => input.path.includes('/message?'))).toHaveLength(1); expect(requests().filter(input => input.path.startsWith('/api/session/s?'))).toHaveLength(1);
    expect(chat.messages()).toHaveLength(1);
  });
  it('preserves prior data on failed refresh and successful empty authority clears it', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    const previous = chat.messages(); handle = () => { throw new Error('offline'); };
    await chat.load(); expect(chat.messages()).toBe(previous); expect(chat.error()).toContain('offline');
    handle = path => path.includes('/message?') ? { data: [] } : path.startsWith('/api/session/s?') ? { id: 's' } : path === '/api/session/active' ? {} : [];
    await chat.load(); expect(chat.messages()).toEqual([]); expect(chat.error()).toBe('');
  });
  it('keeps stable ID, delivery and draft across ambiguous prompt failures', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    emit('session.execution.started', { sessionID: 's' });
    const normal = handle; let attempts = 0;
    handle = (path, method, body) => {
      if (path.includes('/prompt?')) {
        attempts++;
        if (attempts === 1) throw new Error('lost response');
        const input = body as Record<string, unknown>;
        return { id: input.id, sessionID: 's', type: 'user', delivery: input.delivery, payload: { text: input.text } };
      }
      return normal(path, method, body);
    };
    chat.draft.set('hello'); await chat.send(); expect(chat.draft()).toBe('hello');
    const pending = chat.pendingSend(); expect(pending?.uncertain).toBe(true);
    emit('session.execution.succeeded', { sessionID: 's' });
    await chat.send();
    const posts = requests().filter(input => input.path.includes('/prompt?'));
    expect(posts.map(input => input.body)).toEqual([{ id: pending!.id, text: 'hello', delivery: 'queue' }, { id: pending!.id, text: 'hello', delivery: 'queue' }]);
    expect(chat.draft()).toBe(''); expect(chat.pendingSend()).toBeNull();
  });
  it('reconciles a consumed prompt without a second POST', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    const normal = handle;
    handle = (path, method, body) => path.includes('/prompt?') ? Promise.reject(new Error('timeout')) : normal(path, method, body);
    chat.draft.set('hello'); await chat.send(); const submission = chat.pendingSend()!;
    handle = (path, method, body) => path.includes(`/message/${submission.id}?`) ? { info: { id: submission.id, role: 'user' }, parts: [] } : normal(path, method, body);
    await chat.send(); expect(requests().filter(input => input.path.includes('/prompt?'))).toHaveLength(1); expect(chat.pendingSend()).toBeNull();
  });
  it('uses real assistant parts/admission and treats assistant stop() as a clean no-op', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat({ ...target, kind: 'assistant', id: 'bot' }); await flush();
    const normal = handle;
    handle = (path, method, body) => path.endsWith('/bot/messages') ? { admitted: true, messageID: (body as Record<string, unknown>).messageID } : normal(path, method, body);
    chat.draft.set('hello'); await chat.send();
    const countBeforeStop = requests().length;
    await chat.stop();
    expect(requests().find(input => input.path.endsWith('/bot/messages')).body).toMatchObject({ parts: [{ type: 'text', text: 'hello' }] });
    expect(requests().find(input => input.path.endsWith('/session/abort'))).toBeUndefined();
    expect(requests().length).toBe(countBeforeStop);
  });
  it('exposes permission/form replies with the native wire and rejects the full pending set', async () => {
    const state = await import('./state'); await state.loadConnections();
    const normal = handle; let replied = false;
    handle = (path, method, body) => {
      if (method === 'POST') { replied = true; return null; }
      if (path.includes('/permission/request?')) return replied ? [] : [{ id: 'p1', sessionID: 's' }, { id: 'p2', sessionID: 's' }, { id: 'p3', sessionID: 'other' }];
      return normal(path, method, body);
    };
    const chat = state.createChat(target); await flush(); expect(chat.permissions()).toHaveLength(2);
    await chat.replyPermission('p1', 'reject', 'no'); expect(chat.permissions()).toEqual([]);
    await chat.replyForm('frm_1', { accept: true }); await chat.cancelForm('frm_2');
    expect(requests().filter(input => input.method === 'POST').map(input => [input.path, input.body])).toEqual([
      ['/api/session/s/permission/p1/reply?directory=%2Frepo', { decision: 'reject', message: 'no' }],
      ['/api/session/s/form/frm_1/reply?directory=%2Frepo', { answer: { accept: true } }],
      ['/api/session/s/form/frm_2/cancel?directory=%2Frepo', undefined],
    ]);
  });
  it('answers a question by reading the authoritative schema and typing the reply', async () => {
    const state = await import('./state'); await state.loadConnections();
    const normal = handle; let replied = false;
    const question = { id: 'frm_q', sessionID: 's', metadata: { kind: 'question' }, fields: [{ key: 'pick', type: 'string', options: [{ label: 'iOS', value: 'ios' }] }, { key: 'areas', type: 'multiselect', options: [{ label: 'UI', value: 'ui' }] }] };
    handle = (path, method, body) => {
      if (method === 'POST') { if (path.includes('/reply?')) replied = true; return null; }
      if (path.includes('/form/frm_q?')) return { data: question };
      if (path.includes('/form?')) return replied ? [] : [question];
      return normal(path, method, body);
    };
    const chat = state.createChat(target); await flush(); expect(chat.forms()).toHaveLength(1);
    await chat.replyQuestion('frm_q', [['iOS'], ['UI']]);
    expect(requests().filter(input => input.method === 'POST').map(input => [input.path, input.body])).toEqual([
      ['/api/session/s/form/frm_q/reply?directory=%2Frepo', { answer: { pick: 'ios', areas: ['ui'] } }],
    ]);
    expect(chat.forms()).toEqual([]);
  });
  it('dismisses a question by interrupting without resume and cancels only when nothing was interrupted', async () => {
    const state = await import('./state'); await state.loadConnections();
    const normal = handle; let interrupted = true;
    handle = (path, method, body) => {
      if (method === 'POST' && path.includes('/interrupt?')) return { interrupted };
      if (method === 'POST') return null;
      if (path.includes('/form?')) return [];
      return normal(path, method, body);
    };
    const chat = state.createChat(target); await flush();
    await chat.dismissQuestion('frm_q');
    expect(requests().filter(input => input.method === 'POST').map(input => [input.path, input.body])).toEqual([['/api/session/s/interrupt?directory=%2Frepo', { resume: false }]]);
    interrupted = false; harness.call.mockClear();
    await chat.dismissQuestion('frm_q');
    expect(requests().filter(input => input.method === 'POST').map(input => input.path)).toEqual(['/api/session/s/interrupt?directory=%2Frepo', '/api/session/s/form/frm_q/cancel?directory=%2Frepo']);
  });
  it('drops a question that is no longer pending without masking the failure', async () => {
    const state = await import('./state'); await state.loadConnections();
    const normal = handle; let gone = false;
    const question = { id: 'frm_q', sessionID: 's', metadata: { kind: 'question' }, fields: [{ key: 'pick', type: 'string' }] };
    handle = (path, method, body) => {
      if (path.includes('/form/frm_q?')) throw Object.assign(new Error('Question request not found'), { status: 404 });
      if (path.includes('/form?')) return gone ? [] : [question];
      return normal(path, method, body);
    };
    const chat = state.createChat(target); await flush(); expect(chat.forms()).toHaveLength(1);
    gone = true;
    await expect(chat.replyQuestion('frm_q', [['x']])).rejects.toThrow('Question request not found');
    expect(chat.forms()).toEqual([]);
  });
  it('polls only the latest chat and never polls while backgrounded', async () => {
    const state = await import('./state'); await state.loadConnections(); state.createChat(target); await flush();
    state.createChat({ ...target, id: 's2' }); await flush(); harness.call.mockClear();
    await vi.advanceTimersByTimeAsync(4000);
    expect(requests().filter(input => input.path.includes('/message?')).map(input => input.path)).toEqual(['/api/session/s2/message?directory=%2Frepo&limit=20&order=desc']);
    harness.lifecycle = 'background'; harness.call.mockClear(); await vi.advanceTimersByTimeAsync(8000); expect(requests()).toHaveLength(0);
  });
  it('does not queue a second chat refresh when safety polling overlaps reconnect recovery', async () => {
    const state = await import('./state'); await state.loadConnections(); state.createChat(target); await flush();
    const slow = deferred<unknown>(), normal = handle;
    handle = (path, method, body) => path.includes('/form?') ? slow.promise : normal(path, method, body);
    const formReads = () => requests().filter(input => input.path.includes('/form?')).length;
    const before = formReads();
    emit('server.connected', {});
    await vi.advanceTimersByTimeAsync(4000);
    expect(formReads() - before).toBe(1);

    slow.resolve([]);
    await vi.advanceTimersByTimeAsync(120);
    expect(formReads() - before).toBe(1);
    await vi.advanceTimersByTimeAsync(3880);
    expect(formReads() - before).toBe(2);
  });
  it('discards responses from a previous connection and preserves data on failed selection', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    const late = deferred<unknown>(), normal = handle;
    handle = (path, method, body) => path.includes('/message?') ? late.promise : normal(path, method, body);
    const read = chat.load();
    harness.call.mockImplementation(async (name, input) => {
      if (name === 'connection.list') return { connections: [{ id: 'two', url: 'https://other.example' }], selected: 'two' };
      if (name === 'runtime.request') return { status: 200, body: await handle(input.path, input.method, input.body) };
      return true;
    });
    await state.loadConnections(); late.resolve({ data: [{ id: 'stale', type: 'user', text: 'wrong connection' }] }); await read;
    expect(chat.messages().map(message => message.id)).toEqual(['history']);
    state.app.projects.set([{ id: 'p', name: 'Project', path: '/repo' }]);
    harness.call.mockRejectedValueOnce(new Error('bad selection'));
    await expect(state.switchConnection('missing')).rejects.toThrow('bad selection');
    expect(state.app.projects()).toHaveLength(1); expect(state.app.connection()?.id).toBe('two');
  });
  it('clears contact history on a newer empty generation and rejects a stale generation', async () => {
    const state = await import('./state'); await state.loadConnections(); const normal = handle;
    let page = { messages: [{ messageID: 'a', role: 'user', ordinal: 1, parts: [{ type: 'text', text: 'old' }] }], complete: true, generation: 1, revision: 1 };
    handle = (path, method, body) => path.includes('/contact/messages') ? page : normal(path, method, body);
    const chat = state.createChat({ ...target, kind: 'assistant', id: 'bot' }); await flush(); expect(chat.messages()).toHaveLength(1);
    page = { ...page, messages: [], generation: 2, revision: 2 }; await chat.load(); expect(chat.messages()).toEqual([]);
    page = { ...page, messages: [{ messageID: 'stale', role: 'user', ordinal: 1, parts: [] }], generation: 1, revision: 3 };
    await chat.load(); expect(chat.messages()).toEqual([]);
  });
  it('keeps newer contact stream text when an older GET resolves', async () => {
    const state = await import('./state'); await state.loadConnections();
    await harness.call('runtime.stream', { key: 'global', path: '/api/yuri/events', expectedHost: state.app.runtimeScope() });
    const chat = state.createChat({ ...target, kind: 'assistant', id: 'bot' }); await flush();
    const late = deferred<unknown>(), normal = handle;
    handle = (path, method, body) => path.includes('/contact/messages') ? late.promise : normal(path, method, body);
    const read = chat.load();
    emit('yuri:contact-bubble-delta', { assistantID: 'bot', turnID: 'turn', bubbleIndex: 0, delta: 'new text', done: false }, 'global');
    late.resolve({ messages: [{ messageID: 'turn:bubble:1', role: 'assistant', ordinal: 1, parts: [{ type: 'text', text: 'old' }] }], complete: true, generation: 1, revision: 2 });
    await read; expect(chat.messages()[0]?.text).toBe('new text');
  });
  it('catalog tips fetch only their owning domain; token events never fetch catalogs', async () => {
    const state = await import('./state'); await state.loadConnections(); state.observeRuntime(() => { void state.refresh(); });
    bindGlobalFixture();
    await flush(); expect(requests().map(input => input.path)).toEqual(['/api/debug/location', '/api/yuri/session-unread']); harness.call.mockClear();
    for (let count = 0; count < 100; count++) emit('message.updated', { sessionID: 's' }, 'global');
    await vi.advanceTimersByTimeAsync(120); expect(requests()).toHaveLength(0);
    for (let count = 0; count < 100; count++) emit('yuri:assistants-changed', { revision: count }, 'global');
    await vi.advanceTimersByTimeAsync(120); expect(requests().map(input => input.path)).toEqual(['/api/yuri/assistants/snapshot']);
  });
  it.each([
    ['yuri:session-index-changed', []],
    ['yuri:assistants-changed', ['/api/config/settings', '/api/yuri/assistants/snapshot', '/api/yuri/scheduled-tasks', '/api/yuri/session-index']],
  ])('after a read has already delivered a %s tip, the debounce repeats only what it could not prove fresh', async (type, paths) => {
    const state = await import('./state'); await state.loadConnections();
    const normal = handle;
    handle = (path, method, body) => {
      if (path === '/api/config/settings') return { projects: [] };
      if (path === '/api/yuri/session-index') return { available: true, directories: [] };
      if (path === '/api/yuri/assistants/snapshot') return { assistants: [], enabled: false };
      if (path === '/api/yuri/scheduled-tasks') return { tasks: [] };
      return normal(path, method, body);
    };
    state.observeRuntime(() => { void state.refresh(); }); bindGlobalFixture(); await state.refresh(); await flush(); harness.call.mockClear();
    emit(type, {}, 'global'); await state.refresh(); await flush(); harness.call.mockClear();
    await vi.advanceTimersByTimeAsync(120);
    expect(requests().map(input => input.path).sort()).toEqual(paths);
  });
  it('publishes authoritative sessionIndexSnapshot on refresh and clears it on Host switch', async () => {
    const state = await import('./state'); await state.loadConnections();
    const indexPayload = { available: true, pinnedSessionIds: ['s1'], directories: [{ directory: '/repo', sessions: [{ id: 's1', title: 'S1', time: { updated: 100 } }] }] };
    const normal = handle;
    handle = (path, method, body) => {
      if (path === '/api/config/settings') return { projects: [] };
      if (path === '/api/yuri/session-index') return indexPayload;
      if (path === '/api/yuri/assistants/snapshot') return { assistants: [], enabled: false };
      if (path === '/api/yuri/scheduled-tasks') return { tasks: [] };
      return normal(path, method, body);
    };
    await state.refresh();
    expect(state.sessionIndexSnapshot()).toMatchObject({ hostID: 'one', payload: indexPayload });
    const firstSeq = state.sessionIndexSnapshot()!.seq;
    await state.refresh();
    expect(state.sessionIndexSnapshot()!.seq).toBeGreaterThan(firstSeq);
    harness.call.mockResolvedValueOnce({ connections: [{ id: 'two', url: 'https://other.example' }], selected: 'two' });
    await state.loadConnections();
    expect(state.sessionIndexSnapshot()).toBeNull();
  });
  it('stages local selections without a Host write and retries only the unfinished attachment before sending', async () => {
    const state = await import('./state');
    const { createAttachmentPick } = await import('./attachment-pick');
    await state.loadConnections();
    const chat = state.createChat(target);
    await chat.draftReady;
    const files = [
      { uri: 'local-attachment:00000000-0000-4000-8000-000000000001', name: 'one.png', mime: 'image/png' },
      { uri: 'local-attachment:00000000-0000-4000-8000-000000000002', name: 'two.txt', mime: 'text/plain' },
    ];
    const bridge = harness.call.getMockImplementation()!;
    let rejectSecond = true;
    harness.call.mockImplementation(async (name, input) => {
      if (name === 'runtime.pickAttachment') return files;
      if (name === 'runtime.uploadStagedAttachment') {
        if (input.uri === files[1]!.uri && rejectSecond) throw new Error('offline');
        return { uri: `file:///host/${input.name}` };
      }
      return bridge(name, input);
    });
    const picker = createAttachmentPick({ target, current: () => true, call: harness.call, busy: () => {}, failed: () => {} });
    const page = { scope: fixtureScope, current: () => true };
    expect(await picker.pick(page, 'images', chat.captureAttachment(page))).toBe(true);
    const selected = chat.attachments();
    expect(selected.map(file => file.kind === 'contact' ? null : file.uri)).toEqual(files.map(file => file.uri));
    expect(harness.call.mock.calls.some(([name]) => name === 'runtime.uploadStagedAttachment')).toBe(false);
    const normal = handle;
    handle = (path, method, body) => {
      if (!path.includes('/prompt?')) return normal(path, method, body);
      const sent = body as { id: string; text: string };
      return { id: sent.id, sessionID: 's', type: 'user', payload: { text: sent.text } };
    };
    expect(await chat.send()).toBe(false);
    expect(chat.attachments()).toEqual(selected);
    expect(requests().some(input => input.path.includes('/prompt?'))).toBe(false);
    rejectSecond = false;
    expect(await chat.retrySend()).toBe(true);
    expect(harness.call.mock.calls.filter(([name]) => name === 'runtime.uploadStagedAttachment').map(([, input]) => input.uri)).toEqual([files[0]!.uri, files[1]!.uri, files[1]!.uri]);
    const post = requests().find(input => input.path.includes('/prompt?'));
    expect(post.body.files).toEqual(selected.map(file => ({ uri: `file:///host/${file.name}`, name: file.name })));
    expect(post.body.text).toContain(`[/host/${selected[0]!.name}]`);
    expect(chat.attachments()).toEqual([]);
    expect(harness.call.mock.calls.filter(([name]) => name === 'runtime.discardStagedAttachment').map(([, input]) => input.uri)).toEqual(files.map(file => file.uri));
  });
  it('previews a staged attachment prompt before its upload and returns a failed one to the composer on edit', async () => {
    const state = await import('./state');
    await state.loadConnections();
    const chat = state.createChat(target);
    await chat.draftReady;
    const file = { uri: 'local-attachment:00000000-0000-4000-8000-000000000004', name: 'shot.png', mime: 'image/png' };
    expect(chat.captureAttachment({ scope: fixtureScope, current: () => true }).adopt(file)).toBe(true);
    chat.setDraftText(`look ${chat.draft()}`.trimEnd());
    const document = chat.referenceDocument();
    const bridge = harness.call.getMockImplementation()!;
    const order: string[] = [];
    harness.call.mockImplementation(async (name, input) => {
      if (name === 'runtime.uploadStagedAttachment') { order.push('upload'); throw new Error('offline'); }
      return bridge(name, input);
    });
    const previews: Array<{ id: string; text: string; files: Array<{ uri: string; name?: string }> }> = [];
    expect(await chat.send({ onPromptPreview: input => { order.push('preview'); previews.push(input); } })).toBe(false);
    expect(order).toEqual(['preview', 'upload']);
    expect(previews[0]?.files).toEqual([{ uri: file.uri, name: file.name }]);
    expect(chat.pendingSend()).toMatchObject({ id: previews[0]?.id, uncertain: false });
    expect(chat.pendingPreview()).toMatchObject({ id: previews[0]?.id, files: [{ uri: file.uri, name: file.name }] });
    chat.setDraftText('typed after the failure');
    expect(await chat.editPendingSend()).toBe(true);
    expect(chat.pendingSend()).toBeNull();
    expect(chat.draft()).toBe(`${document.text}\ntyped after the failure`);
    expect(chat.attachments()).toEqual([expect.objectContaining({ uri: file.uri, name: file.name })]);
    expect(harness.call.mock.calls.some(([name]) => name === 'runtime.discardStagedAttachment')).toBe(false);
  });
  it('stages assistant attachments locally, emits onContactPreview before upload, and retries only remaining staged files', async () => {
    const state = await import('./state');
    await state.loadConnections();
    const normal = handle;
    handle = (path, method, body) => {
      if (path.includes('/contact/messages')) return { generation: 5, revision: 1, messages: [], complete: true };
      if (path.includes('/api/yuri/assistants/snapshot')) return { revision: 1, assistants: [{ id: 'bot-1', name: 'Bot', working: false }] };
      if (path.includes('/api/yuri/assistants/bot-1/messages') && method === 'POST') {
        const sent = body as { messageID: string };
        return { admitted: true, messageID: sent.messageID };
      }
      return normal(path, method, body);
    };
    const botTarget = { kind: 'assistant' as const, id: 'bot-1', title: 'Bot', directory: '/repo' };
    const chat = state.createChat(botTarget);
    await chat.draftReady;
    await chat.load(true);
    const files = [
      { uri: 'local-attachment:00000000-0000-4000-8000-000000000021', name: 'a.png', mime: 'image/png' },
      { uri: 'local-attachment:00000000-0000-4000-8000-000000000022', name: 'b.png', mime: 'image/png' },
    ];
    expect(chat.captureAttachment().adopt(files)).toBe(true);
    expect(chat.attachments()).toEqual(files);
    expect(harness.call.mock.calls.some(([name]) => name === 'runtime.uploadStagedAttachment')).toBe(false);
    chat.setDraftText('hello bot');
    const bridge = harness.call.getMockImplementation()!;
    const order: string[] = [];
    let rejectSecond = true;
    harness.call.mockImplementation(async (name, input) => {
      if (name === 'runtime.uploadStagedAttachment') {
        order.push(`upload:${input.name}`);
        if (input.uri === files[1]!.uri && rejectSecond) throw new Error('offline');
        const idx = input.uri === files[0]!.uri ? '1' : '2';
        return {
          type: 'file',
          attachmentID: `att_${idx}`,
          sha256: idx.repeat(64),
          size: 128,
          mime: 'image/png',
          filename: input.name,
          generation: input.contactGeneration,
        };
      }
      return bridge(name, input);
    });
    const previews: Array<{ id: string; text: string; files: unknown[] }> = [];
    expect(await chat.send({
      onContactPreview: (id, text, _rev, previewFiles) => {
        order.push('preview');
        previews.push({ id, text, files: previewFiles });
      },
    })).toBe(false);
    expect(order).toEqual(['preview', 'upload:a.png', 'upload:b.png']);
    expect(previews[0]?.files).toEqual([
      { uri: files[0]!.uri, name: 'a.png' },
      { uri: files[1]!.uri, name: 'b.png' },
    ]);
    expect(chat.pendingSend()).toMatchObject({ id: previews[0]?.id, uncertain: false });
    expect(requests().some(input => input.path.includes('/api/yuri/assistants/bot-1/messages'))).toBe(false);

    rejectSecond = false;
    expect(await chat.retrySend()).toBe(true);
    expect(order).toEqual(['preview', 'upload:a.png', 'upload:b.png', 'upload:b.png']);
    const uploads = harness.call.mock.calls.filter(([name]) => name === 'runtime.uploadStagedAttachment');
    expect(uploads.map(([, input]) => ({ uri: input.uri, assistantID: input.assistantID, contactGeneration: input.contactGeneration }))).toEqual([
      { uri: files[0]!.uri, assistantID: 'bot-1', contactGeneration: 5 },
      { uri: files[1]!.uri, assistantID: 'bot-1', contactGeneration: 5 },
      { uri: files[1]!.uri, assistantID: 'bot-1', contactGeneration: 5 },
    ]);
    const post = requests().find(input => input.path.includes('/api/yuri/assistants/bot-1/messages'));
    expect(post.body.messageID).toBe(previews[0]?.id);
    expect(post.body.parts).toEqual([
      { type: 'text', text: 'hello bot' },
      expect.objectContaining({ type: 'file', attachmentID: 'att_1', filename: 'a.png', generation: 5 }),
      expect.objectContaining({ type: 'file', attachmentID: 'att_2', filename: 'b.png', generation: 5 }),
    ]);
    expect(chat.attachments()).toEqual([]);
    expect(harness.call.mock.calls.filter(([name]) => name === 'runtime.discardStagedAttachment').map(([, input]) => input.uri)).toEqual(files.map(file => file.uri));
  });
  it('sends a staged remote attachment through the same captured target as its prompt', async () => {
    const state = await import('./state');
    await state.loadConnections();
    const remoteTarget = { hubId: 'hub', hostId: 'remote', instanceId: 'instance', scopeGeneration: 'scope' };
    const bridge = harness.call.getMockImplementation()!;
    harness.call.mockImplementation(async (name, input) => {
      if (name === 'runtime.uploadStagedAttachment') return { uri: 'file:///remote/note.txt' };
      if (name === 'runtime.remoteRequest') {
        if (input.path.includes('/prompt?')) return { status: 200, body: { id: input.body.id, sessionID: 's', type: 'user', payload: { text: input.body.text } } };
        if (input.path.includes('/delivery?')) return { status: 200, body: { compactionRunning: false, data: [] } };
        return { status: 200, body: await handle(input.path, input.method, input.body) };
      }
      return bridge(name, input);
    });
    const chat = state.createChat({ ...target, remote: remoteTarget });
    await chat.draftReady;
    const file = { uri: 'local-attachment:00000000-0000-4000-8000-000000000003', name: 'note.txt', mime: 'text/plain' };
    expect(chat.captureAttachment({ scope: fixtureScope, current: () => true }).adopt(file)).toBe(true);
    const sent = await chat.send();
    expect(sent, chat.error()).toBe(true);
    const upload = harness.call.mock.calls.find(([name]) => name === 'runtime.uploadStagedAttachment');
    const prompt = harness.call.mock.calls.find(([name, input]) => name === 'runtime.remoteRequest' && input.path.includes('/prompt?'));
    expect(upload?.[1]).toMatchObject({ ...file, remoteTarget, expectedHost: fixtureScope });
    expect(prompt?.[1]).toMatchObject({ remoteTarget, expectedHost: fixtureScope, body: { files: [{ uri: 'file:///remote/note.txt', name: file.name }] } });
    expect(requests().some(input => input.path.includes('/prompt?'))).toBe(false);
  });
  it('keeps <= 20 MiB images in body.files and demotes > 20 MiB uploaded or host images to <system-reminder> references', async () => {
    const state = await import('./state');
    await state.loadConnections();
    const chat = state.createChat(target);
    await chat.draftReady;
    const small = { uri: 'local-attachment:00000000-0000-4000-8000-000000000011', name: 'small.png', mime: 'image/png' };
    const huge = { uri: 'local-attachment:00000000-0000-4000-8000-000000000012', name: 'huge.png', mime: 'image/png' };
    const heic = { uri: 'local-attachment:00000000-0000-4000-8000-000000000013', name: 'live.heic', mime: 'image/heic' };
    const bridge = harness.call.getMockImplementation()!;
    harness.call.mockImplementation(async (name, input) => {
      if (name === 'runtime.uploadStagedAttachment') {
        if (input.uri === small.uri) return { uri: 'file:///tmp/yuri/small.png', name: 'small.png', mime: 'image/png', size: 20 * 1024 * 1024 };
        if (input.uri === huge.uri) return { uri: 'file:///tmp/yuri/huge.png', name: 'huge.png', mime: 'image/png', size: 20 * 1024 * 1024 + 1 };
        if (input.uri === heic.uri) return { uri: 'file:///tmp/yuri/live.jpg', name: 'live.jpg', mime: 'image/jpeg', size: 120_000 };
      }
      return bridge(name, input);
    });
    const page = { scope: fixtureScope, current: () => true };
    expect(chat.captureAttachment(page).adopt([small, huge, heic])).toBe(true);
    const normal = handle;
    handle = (path, method, body) => {
      if (path.includes('/prompt?')) {
        const sent = body as { id: string; text: string };
        return { id: sent.id, sessionID: 's', type: 'user', payload: { text: sent.text } };
      }
      return normal(path, method, body);
    };
    expect(await chat.send(), chat.error()).toBe(true);
    const post = requests().find(input => input.path.includes('/prompt?'));
    expect(post.body.files).toEqual([
      { uri: 'file:///tmp/yuri/small.png', name: 'small.png' },
      { uri: 'file:///tmp/yuri/live.jpg', name: 'live.jpg' },
    ]);
    expect(post.body.text).toContain('[/tmp/yuri/small.png]');
    expect(post.body.text).toContain('[/tmp/yuri/huge.png]');
    expect(post.body.text).toContain('[/tmp/yuri/live.jpg]');
    expect(post.body.text).toContain('<system-reminder>');
    expect(post.body.text).toContain('Attachment "huge.png": "/tmp/yuri/huge.png"');
    expect(post.body.text).not.toContain('Attachment "small.png"');
  });
  it('demotes uploaded > 1 MB non-image files (e.g. remote zip archives) to <system-reminder> references', async () => {
    const state = await import('./state');
    await state.loadConnections();
    const remoteTarget = { hubId: 'hub', hostId: 'remote', instanceId: 'instance', scopeGeneration: 'scope' };
    const largeZip = { uri: 'local-attachment:00000000-0000-4000-8000-000000000099', name: '归档 7.zip', mime: 'application/zip' };
    const bridge = harness.call.getMockImplementation()!;
    harness.call.mockImplementation(async (name, input) => {
      if (name === 'runtime.uploadStagedAttachment') {
        return {
          uri: 'file:///tmp/yuri-prompt-attachments/deadbeef.zip',
          name: '归档 7.zip',
          mime: 'application/zip',
          size: 50 * 1024 * 1024,
        };
      }
      if (name === 'runtime.remoteRequest') {
        if (input.path.includes('/prompt?')) return { status: 200, body: { id: input.body.id, sessionID: 's', type: 'user', payload: { text: input.body.text } } };
        if (input.path.includes('/delivery?')) return { status: 200, body: { compactionRunning: false, data: [] } };
        return { status: 200, body: await handle(input.path, input.method, input.body) };
      }
      return bridge(name, input);
    });
    const chat = state.createChat({ ...target, remote: remoteTarget });
    await chat.draftReady;
    expect(chat.captureAttachment({ scope: fixtureScope, current: () => true }).adopt(largeZip)).toBe(true);
    expect(await chat.send(), chat.error()).toBe(true);
    const prompt = harness.call.mock.calls.find(([name, input]) => name === 'runtime.remoteRequest' && input.path.includes('/prompt?'));
    expect(prompt?.[1].body.files).toBeUndefined();
    expect(prompt?.[1].body.text).toContain('[归档 7.zip]');
    expect(prompt?.[1].body.text).toContain('<system-reminder>');
    expect(prompt?.[1].body.text).toContain('Attachment "归档 7.zip": "/tmp/yuri-prompt-attachments/deadbeef.zip"');
  });
  it('stats already-hosted file:// images and turns > 20 MiB host images into <system-reminder> references', async () => {
    const state = await import('./state');
    await state.loadConnections();
    const chat = state.createChat(target);
    await chat.draftReady;
    chat.attachments.set([{ uri: 'file:///workspace/huge-host.png', name: 'huge-host.png', mime: 'image/png' }]);
    chat.setDraftText('inspect');
    const normal = handle;
    handle = (path, method, body) => {
      if (path.startsWith('/api/fs/stat?')) return { path: '/workspace/huge-host.png', size: 20 * 1024 * 1024 + 1 };
      if (path.includes('/prompt?')) {
        const sent = body as { id: string; text: string };
        return { id: sent.id, sessionID: 's', type: 'user', payload: { text: sent.text } };
      }
      return normal(path, method, body);
    };
    expect(await chat.send(), chat.error()).toBe(true);
    const post = requests().find(input => input.path.includes('/prompt?'));
    expect(post.body.files).toBeUndefined();
    expect(post.body.text).toContain('Attachment "huge-host.png": "/workspace/huge-host.png"');
  });
  it('stats referenced file:// non-images and turns large host files into <system-reminder> references', async () => {
    const state = await import('./state');
    await state.loadConnections();
    const chat = state.createChat(target);
    await chat.draftReady;
    chat.insertReference({ kind: 'file', value: '/Users/demo/Downloads/demo.mp4', label: '/Users/demo/Downloads/demo.mp4' });
    const normal = handle;
    handle = (path, method, body) => {
      if (path.startsWith('/api/fs/stat?')) return { path: '/Users/demo/Downloads/demo.mp4', size: 150 * 1024 * 1024 };
      if (path.includes('/prompt?')) {
        const sent = body as { id: string; text: string };
        return { id: sent.id, sessionID: 's', type: 'user', payload: { text: sent.text } };
      }
      return normal(path, method, body);
    };
    expect(await chat.send(), chat.error()).toBe(true);
    const post = requests().find(input => input.path.includes('/prompt?'));
    expect(post.body.files).toBeUndefined();
    expect(post.body.text).toContain('@/Users/demo/Downloads/demo.mp4');
    expect(post.body.text).toContain('Attachment "demo.mp4": "/Users/demo/Downloads/demo.mp4"');
  });
  it('sends attachment-only prompts and clears only captured files on success', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    const first = { uri: 'attachment://first', name: 'one.png', mime: 'image/png' };
    const later = { uri: 'attachment://later', name: 'two.pdf', mime: 'application/pdf' };
    chat.attachments.set([first]);
    const admission = deferred<unknown>(), normal = handle;
    handle = (path, method, body) => path.includes('/prompt?') ? admission.promise : normal(path, method, body);
    const sending = chat.send(); await flush();
    const post = requests().find(input => input.path.includes('/prompt?'));
    expect(post.body).toMatchObject({ text: '', files: [{ uri: first.uri, name: first.name }] });
    expect(post.body.files[0]).not.toHaveProperty('mime');
    chat.attachments.set([first, later]);
    admission.resolve({ id: post.body.id, sessionID: 's', type: 'user', payload: { text: '' } }); await sending;
    expect(chat.attachments()).toEqual([later]);
  });
  it('keeps failed files, blocks payload drift, and retries with the same files and ID', async () => {
    const state = await import('./state'); await state.loadConnections(); const chat = state.createChat(target); await flush();
    const file = { uri: 'attachment://first', name: 'one.png', mime: 'image/png' };
    chat.attachments.set([file]); const normal = handle;
    handle = (path, method, body) => path.includes('/prompt?') ? Promise.reject(new Error('ambiguous')) : normal(path, method, body);
    await chat.send(); const pending = chat.pendingSend()!;
    expect(chat.attachments()).toEqual([file]);
    chat.attachments.set([{ ...file, name: 'changed.png' }]); await chat.send();
    expect(requests().filter(input => input.path.includes('/prompt?'))).toHaveLength(1);
    await chat.retrySend();
    const posts = requests().filter(input => input.path.includes('/prompt?'));
    expect(posts).toHaveLength(2); expect(posts[0].body).toEqual(posts[1].body); expect(posts[1].body.id).toBe(pending.id);
    expect(chat.attachments()[0]?.name).toBe('changed.png');
  });
  it('tracks initial connectionsReady hydration, relayAuthFailed, everConnectedForHost, and disconnectConnection', async () => {
    const state = await import('./state');
    expect(state.app.connectionsReady()).toBe(false);
    expect(state.app.authExpired()).toBe(false);
    expect(state.app.relayAuthFailed()).toBe(false);
    expect(state.app.everConnectedForHost()).toBe(false);
    await state.loadConnections();
    expect(state.app.connectionsReady()).toBe(true);
    state.runtimeLifecycle(); await flush();
    expect(state.app.online()).toBe(true);
    expect(state.app.everConnectedForHost()).toBe(true);
    for (const listener of harness.listeners.get('runtime.disconnected') ?? []) listener({ ...issuedStream(harness.call, 'global'), reason: 'relay_auth' });
    expect(state.app.relayAuthFailed()).toBe(true);
    expect(state.app.authExpired()).toBe(false);
    emit('server.connected', {}, 'global');
    await flush();
    expect(state.app.relayAuthFailed()).toBe(false);
    for (const listener of harness.listeners.get('runtime.disconnected') ?? []) listener({ ...issuedStream(harness.call, 'global'), reason: 'unauthorized' });
    expect(state.app.authExpired()).toBe(true);
    expect(state.app.online()).toBe(false);
    emit('server.connected', {}, 'global');
    await flush();
    expect(state.app.authExpired()).toBe(false);

    harness.call.mockImplementationOnce(async (name) => {
      if (name === 'connection.disconnect') return { connections: [{ id: 'one', url: 'https://host.example', label: 'Host', lastUsedAt: 100 }], selected: null, runtimeScope: null };
      throw new Error('unexpected call ' + name);
    });
    await state.disconnectConnection();
    expect(state.app.connection()).toBeNull();
    expect(state.app.connections()).toHaveLength(1);
    expect(state.app.everConnectedForHost()).toBe(false);
    expect(state.app.online()).toBe(false);
  });
});
