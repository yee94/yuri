import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildWorkspacePromptContext } from '../ui/src/lib/workspacePaths';
import { stripSystemReminders } from '../ui/src/lib/systemReminder';
import type { NativeNewSessionHandoff } from './new-session';
import type { Row } from './model';

const harness = vi.hoisted(() => ({
  storage: new Map<string, string>(), get: vi.fn(), set: vi.fn(), call: vi.fn(),
  cleanups: [] as Array<() => void>, disposers: [] as Array<() => void>,
}));
vi.mock('nsh', () => ({
  batch: <T>(work: () => T) => work(), untracked: <T>(work: () => T) => work(),
  signal: <T>(initial: T) => { let value = initial; return Object.assign(() => value, { set: (next: T) => { value = next; } }); },
  Storage: { getItem: harness.get, setItem: harness.set }, lifecycle: () => 'active',
  effect: (work: () => void | (() => void)) => { const stop = work(); if (stop) harness.disposers.push(stop); },
  cleanup: (work: () => void) => harness.cleanups.push(work),
  host: { available: () => true, call: harness.call, on: () => () => {} },
}));
const project = { id: 'project', name: 'Project', path: '/repo' };
const file = { uri: 'attachment://note', name: 'note.txt', mime: 'text/plain' };
type Draft = ReturnType<(typeof import('./new-session'))['openNativeNewSession']>;
let stores: Draft[], selected: string, authority: Row, inbox: Row[], handle: (path: string, method: string, body: Row) => unknown;
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
const requests = () => harness.call.mock.calls.filter(([name]) => name === 'runtime.request').map(([, input]) => input as { path: string; method: string; body: Row });
const creates = () => requests().filter(input => input.path === '/api/session' && input.method === 'POST');
const prompts = () => requests().filter(input => input.path.includes('/prompt?'));
const receiptEntry = () => [...harness.storage.entries()].find(([key]) => key.startsWith('nsh:new-session:v1:'))!;
const flush = async () => { for (let index = 0; index < 80; index++) await Promise.resolve(); };
async function open(options: Parameters<(typeof import('./new-session'))['openNativeNewSession']>[0] = { project, active: () => true }) {
  const api = await import('./new-session'); const store = api.openNativeNewSession(options); stores.push(store); return store;
}
async function mountChat(handoff: NativeNewSessionHandoff) {
  const state = await import('./state'); const chat = state.createChat(handoff.target); await chat.draftReady; await flush(); return chat;
}
beforeEach(async () => {
  vi.resetModules(); vi.useFakeTimers(); stores = []; selected = 'one'; authority = { id: 'created', title: 'New session' }; inbox = [];
  harness.storage.clear(); harness.cleanups = []; harness.disposers = [];
  harness.get.mockReset().mockImplementation(async (key: string) => harness.storage.get(key) ?? null);
  harness.set.mockReset().mockImplementation(async (key: string, value: string) => { harness.storage.set(key, value); });
  handle = (path, method, body) => {
    if (path === '/api/session' && method === 'POST') { authority.metadata = body.metadata; return { data: { ...authority } }; }
    if (path.includes('/model?') && method === 'POST') { authority.model = body.model; return null; }
    if (path.includes('/agent?') && method === 'POST') { authority.agent = body.agent; return null; }
    if (path.includes('/prompt?')) { const item = { id: body.id, sessionID: 'created', type: 'user', payload: { text: body.text } }; inbox.push(item); return item; }
    if (path.includes('/message?')) return { data: [] };
    if (path === '/api/session/active') return {};
    if (path.includes('/inbox?')) return inbox;
    if (path.includes('/permission/request?') || path.includes('/form?')) return [];
    if (path.startsWith('/api/session/created?')) return { ...authority };
    if (path === '/api/magic-prompts') return { version: 1, overrides: {} };
    if (path.startsWith('/api/command?')) return [{ name: 'custom' }];
    return null;
  };
  harness.call.mockReset().mockImplementation(async (name, input) => {
    if (name === 'connection.list') return { selected, connections: [{ id: selected, label: 'Host', url: `https://${selected}.example`, lastUsedAt: 0 }], runtimeScope: { hostID: selected, lease: `lease-${selected}` } };
    if (name === 'runtime.request') return { status: 200, body: await handle(input.path, input.method, input.body ?? {}) };
    return true;
  });
  const state = await import('./state'); await state.loadConnections();
});
afterEach(async () => {
  harness.disposers.forEach(stop => stop()); harness.cleanups.forEach(stop => stop());
  await Promise.allSettled(stores.map(store => store.close())); await flush(); vi.useRealTimers();
});

describe('native new-session durable draft and handoff', () => {
  const deviceChatPreferences = () => ({ allowPromptingSubagentSessions: false, persistChatDraft: false });
  it('previews an attachment-only first send before storage or Host replies and preserves it on failure', async () => {
    const draft = await open(); await draft.ready;
    draft.setAttachments([file]);
    const persist = deferred<void>();
    const normal = harness.set.getMockImplementation()!;
    harness.set.mockImplementation(async (key: string, value: string) => {
      await persist.promise;
      return normal(key, value);
    });
    const create = deferred<void>();
    const respond = handle;
    handle = async (path, method, body) => {
      if (path !== '/api/session' || method !== 'POST') return respond(path, method, body);
      await create.promise;
      throw new Error('lost creation response');
    };
    const preview = vi.fn();
    const send = draft.submit({ onPreview: preview });
    const failure = expect(send).rejects.toThrow('lost creation response');
    try {
      expect(preview).toHaveBeenCalledOnce();
      expect(preview).toHaveBeenCalledWith({ id: draft.inputID(), text: '', files: [file] });
      expect(creates()).toHaveLength(0);
    } finally {
      persist.resolve();
      await flush();
      create.resolve();
      await failure;
    }
    expect(draft.durable.attachments()).toEqual([file]);
    expect(draft.phase()).toBe('draft'); expect(draft.durable.pendingSend()).toBeNull();
  });
  it('disabled ordinary persistence preserves created receipt, frozen sidecars and actual Chat handoff after reopening', async () => {
    const draft = await open({ project, active: () => true, deviceChatPreferences }); await draft.ready;
    draft.setDraftText('Read '); draft.insertReference({ kind: 'file', value: 'a.ts', label: 'a.ts', scope: draft.durable.scope }); draft.setAttachments([file]);
    const normal = harness.set.getMockImplementation()!;
    harness.set.mockImplementation(async (key: string, value: string) => {
      if (key.startsWith('nsh:new-session:') && JSON.parse(value).phase === 'installed') throw new Error('installed receipt quota');
      return normal(key, value);
    });
    await expect(draft.submit()).rejects.toThrow('installed receipt quota'); expect(creates()).toHaveLength(1);
    const frozenID = draft.inputID(); await draft.close(); harness.set.mockImplementation(normal);
    const reopened = await open({ project, active: () => true, deviceChatPreferences }); await reopened.ready;
    expect(reopened.durable.draft()).toBe(''); expect(reopened.durable.pendingSend()?.id).toBe(frozenID); expect(reopened.phase()).toBe('created');
    const handoff = (await reopened.submit())!; expect(creates()).toHaveLength(1);
    const state = await import('./state'); const chat = state.createChat(handoff.target, { deviceChatPreferences }); await chat.draftReady; await flush();
    expect(chat.draft()).toBe(''); expect(chat.pendingSend()?.references?.references).toHaveLength(1);
    const { sendNewSessionHandoff } = await import('./new-session'); expect(await sendNewSessionHandoff(chat, handoff)).toBe(true);
    expect(prompts()).toHaveLength(1); expect(prompts()[0].body.text).toContain('Read'); await reopened.complete(handoff);
  });
  it('a pending frozen submission before creating receipt still resumes when ordinary draft restore is disabled', async () => {
    const first = await open({ project, active: () => true, deviceChatPreferences }); await first.ready; first.setDraftText('Frozen create intent');
    const normal = harness.set.getMockImplementation()!;
    harness.set.mockImplementation(async (key: string, value: string) => {
      if (key.startsWith('nsh:new-session:') && JSON.parse(value).phase === 'creating') throw new Error('creating quota');
      return normal(key, value);
    });
    await expect(first.submit()).rejects.toThrow('creating quota'); expect(creates()).toHaveLength(0); const frozenID = first.inputID(); await first.close();
    harness.set.mockImplementation(normal); const second = await open({ project, active: () => true, deviceChatPreferences }); await second.ready;
    expect(second.durable.draft()).toBe(''); expect(second.inputID()).toBe(frozenID);
    const handoff = await second.submit(); expect(handoff?.inputID).toBe(frozenID); expect(creates()).toHaveLength(1);
  });
  it('the UI fixture bridge admits the next send after losing the first create response', async () => {
    const fake = (await import('./tests/new-session-host.js')).createHost();
    harness.call.mockImplementation(async (name, input) => fake.call(name, input));
    await (await import('./state')).loadConnections();
    fake.call('runtime.request', { path: '/__fixture/new-session/lose-create', method: 'GET' });
    const draft = await open(); await draft.ready; draft.setDraftText('fixture pipeline'); await draft.select({ agent: 'plan', model: { providerID: 'fixture', id: 'gpt-model', variant: 'high' } });
    await expect(draft.submit()).rejects.toThrow('lost session creation response');
    draft.setDraftText('fixture pipeline retried');
    const token = (await draft.submit())!, chat = await mountChat(token), { sendNewSessionHandoff } = await import('./new-session');
    expect(await sendNewSessionHandoff(chat, token)).toBe(true); await draft.complete(token);
    const stats = fake.call('runtime.request', { path: '/__fixture/new-session/stats', method: 'GET' }); expect(stats.body.creates).toBe(2); expect(stats.body.prompts).toHaveLength(1);
  });
  it('opening, 200 edits and local configuration have zero runtime requests and coalesced text writes', async () => {
    const draft = await open(); await draft.ready; harness.get.mockClear(); harness.set.mockClear();
    let catalogReads = 0;
    const guarded = <T>(rows: T[]) => new Proxy(rows, { get(array, key, receiver) { if (key === Symbol.iterator || typeof key === 'string' && /^\d+$/.test(key)) catalogReads++; return Reflect.get(array, key, receiver); } });
    const state = await import('./state');
    state.app.projects.set(guarded(Array.from({ length: 300 }, (_, index) => ({ id: `p${index}`, name: `P${index}`, path: `/p${index}` }))));
    state.app.sessions.set(guarded(Array.from({ length: 300 }, (_, index) => ({ id: `s${index}`, title: `S${index}`, directory: '/repo', updated: index }))));
    for (let index = 0; index < 200; index++) draft.setDraftText(`input ${index}`);
    expect(harness.get).not.toHaveBeenCalled(); expect(harness.set).not.toHaveBeenCalled(); expect(requests()).toEqual([]);
    expect(catalogReads).toBe(0);
    await vi.advanceTimersByTimeAsync(300); await draft.durable.flush();
    expect(harness.set).toHaveBeenCalledTimes(1);
    await draft.select({ model: { providerID: 'provider', id: 'model', variant: 'high' }, agent: 'build' });
    expect(requests()).toEqual([]); expect(draft.phase()).toBe('draft');
  });
  it('reopens Host/directory draft text, attachments, sidecars and local model/Agent/variant', async () => {
    const first = await open(); await first.ready;
    first.setDraftText('Read '); first.insertReference({ kind: 'file', value: 'a.ts', label: 'a.ts', scope: first.durable.scope }); first.durable.attachments.set([file]);
    await first.select({ agent: 'build', model: { providerID: 'p', id: 'm', variant: '' } }); await first.close();
    const second = await open(); await second.ready;
    expect(second.durable.draft()).toBe('Read @a.ts '); expect(second.durable.references()).toHaveLength(1); expect(second.durable.attachments()).toEqual([file]);
    expect(second.selection()).toEqual({ agent: 'build', model: { providerID: 'p', id: 'm', variant: '' } });
    const other = await open({ directory: '/other', active: () => true }); await other.ready; expect(other.durable.draft()).toBe('');
    selected = 'two'; const state = await import('./state'); await state.loadConnections();
    const host = await open(); await host.ready; expect(host.durable.draft()).toBe(''); expect(host.selection()).toEqual({}); expect(creates()).toEqual([]);
  });
  it('empty or unbound drafts cannot create a session', async () => {
    const draft = await open(); await draft.ready; expect(await draft.submit()).toBeNull();
    const unbound = await open({ active: () => true }); await unbound.ready; unbound.setDraftText('text');
    await expect(unbound.submit()).rejects.toThrow('directory-required'); expect(creates()).toEqual([]);
  });
  it('an explicit worktree directory wins over project.path and attachment-only drafts can send', async () => {
    const draft = await open({ project, directory: '/repo/worktree', active: () => true }); await draft.ready; draft.setAttachments([file]);
    const token = (await draft.submit())!; expect(token.target.directory).toBe('/repo/worktree');
    expect(creates()[0]?.body).toEqual({ id: expect.stringMatching(/^ses_/), location: { directory: '/repo/worktree' }, metadata: { yuri: { workspaceId: 'project' } } });
    const chat = await mountChat(token), { sendNewSessionHandoff } = await import('./new-session'); expect(await sendNewSessionHandoff(chat, token)).toBe(true);
    expect(prompts()[0]?.path).toContain('directory=%2Frepo%2Fworktree'); expect(prompts()[0]?.body.files).toEqual([{ uri: file.uri, name: file.name }]);
  });
  it('a workspace defaults to its primary member and keeps its first prompt context across staging recovery', async () => {
    const workspace = { id: 'ws_team', name: 'Team', path: '/stale-primary', paths: ['/main/', '/secondary'] };
    const source = await open({ project: workspace, active: () => true }); await source.ready;
    expect(source.directory).toBe('/main'); source.setDraftText('Review ');
    source.insertReference({ kind: 'file', value: 'src/a.ts', label: 'src/a.ts', scope: source.durable.scope });
    const persist = harness.set.getMockImplementation()!;
    harness.set.mockImplementation(async (key, raw) => {
      if (key.startsWith('nsh:new-session:') && JSON.parse(raw).phase === 'installed') throw new Error('disk');
      return persist(key, raw);
    });
    await expect(source.submit()).rejects.toThrow('disk');
    const stableID = source.inputID(); await source.close(); harness.set.mockImplementation(persist);
    const recovered = await open({ project: { ...workspace, name: 'Renamed', paths: ['/main', '/replacement'] }, active: () => true }); await recovered.ready;
    const token = (await recovered.submit())!, chat = await mountChat(token), { sendNewSessionHandoff } = await import('./new-session');
    expect(token.inputID).toBe(stableID); expect(creates()).toHaveLength(1);
    expect(creates()[0].body).toEqual({ id: expect.stringMatching(/^ses_/), location: { directory: '/main' }, metadata: { yuri: { workspaceId: 'ws_team' } } });
    expect(chat.draft()).toBe('Review @src/a.ts ');
    expect(await sendNewSessionHandoff(chat, token)).toBe(true);
    const context = buildWorkspacePromptContext({ ...workspace, label: workspace.name }, '/main');
    expect(prompts()[0].body).toMatchObject({ id: stableID, text: expect.stringContaining(context!), files: [{ uri: 'file:///main/src/a.ts', name: 'a.ts' }] });
    expect(stripSystemReminders(String(prompts()[0].body.text))).toBe('Review @src/a.ts');
    expect(await sendNewSessionHandoff(chat, token)).toBe(true); expect(prompts()).toHaveLength(1);
    await recovered.complete(token);
    chat.setDraftText('Follow-up'); expect(await chat.send()).toBe(true);
    expect(prompts()[1].body.text).toBe('Follow-up');
  });
  it('declared workspaces with the same directory have isolated draft journals and retain worktree metadata', async () => {
    const workspace = { id: 'ws_team', name: 'Team', path: '/main', paths: ['/main', '/secondary'] };
    const other = await open({ project: { ...workspace, id: 'ws_other' }, directory: '/secondary', active: () => true }); await other.ready;
    other.setDraftText('Other workspace'); await other.durable.flush();
    const metadata = { feature: true, yuri: { worktree: { path: '/secondary', projectDirectory: '/main' }, preference: 'keep' } };
    const draft = await open({ project: workspace, directory: '/secondary', sessionMetadata: metadata, active: () => true }); await draft.ready;
    expect(draft.durable.draft()).toBe(''); draft.setDraftText('Check secondary');
    const token = (await draft.submit())!;
    expect(token.target.directory).toBe('/secondary'); expect(token.workspaceContext).toContain('Shell commands start in /secondary');
    expect(creates()[0].body).toEqual({ id: expect.stringMatching(/^ses_/), location: { directory: '/secondary' }, metadata: { ...metadata, yuri: { ...metadata.yuri, workspaceId: 'ws_team' } } });
    expect(other.durable.draft()).toBe('Other workspace');
  });
  it('invalid attachment bodies fail persistence before any session creation', async () => {
    const draft = await open(); await draft.ready; draft.setAttachments([{ ...file, uri: 'data:text/plain;base64,YQ==' }]);
    await expect(draft.submit()).rejects.toThrow(); expect(creates()).toEqual([]); expect(draft.durable.attachments()[0]?.uri).toContain('data:');
  });
  it('keeps the first attachment on-device through draft restore and uploads only in the submitted Chat handoff', async () => {
    const first = await open(); await first.ready;
    const local = { ...file, uri: 'local-attachment:00000000-0000-4000-8000-000000000004' };
    first.durable.addPickedAttachments([local]);
    await first.close();
    const draft = await open(); await draft.ready;
    expect(draft.durable.attachments()).toEqual([local]);
    expect(creates()).toEqual([]);
    expect(harness.call.mock.calls.some(([name]) => name === 'runtime.uploadStagedAttachment')).toBe(false);
    const bridge = harness.call.getMockImplementation()!;
    harness.call.mockImplementation(async (name, input) => name === 'runtime.uploadStagedAttachment' ? { uri: 'file:///host/note.txt' } : bridge(name, input));
    const token = (await draft.submit())!;
    const chat = await mountChat(token);
    const { sendNewSessionHandoff } = await import('./new-session');
    expect(await sendNewSessionHandoff(chat, token)).toBe(true);
    expect(harness.call.mock.calls.filter(([name]) => name === 'runtime.uploadStagedAttachment')).toHaveLength(1);
    expect(prompts()[0]?.body.files).toEqual([{ uri: 'file:///host/note.txt', name: 'note.txt' }]);
    await draft.complete(token);
    expect(draft.durable.attachments()).toEqual([]);
  });
  it('first submit is single-flight, creates only once, stages full data and delegates admission to real createChat', async () => {
    const draft = await open(); await draft.ready;
    draft.setDraftText('Read '); draft.insertReference({ kind: 'file', value: 'src/a.ts', label: 'src/a.ts', scope: draft.durable.scope });
    draft.insertReference({ kind: 'agent', value: 'explore', label: 'explore' }); draft.insertReference({ kind: 'skill', value: 'review', label: 'Review' }); draft.durable.attachments.set([file]);
    await draft.select({ agent: 'build', model: { providerID: 'p', id: 'm', variant: 'high' } });
    const first = draft.submit(); expect(draft.submit()).toBe(first); const token = (await first)!;
    expect(requests().filter(input => input.method === 'POST' && /\/(agent|model)\?/.test(input.path)).map(input => input.path.split('?')[0].split('/').at(-1))).toEqual(['agent', 'model']);
    expect(creates()).toHaveLength(1); expect(creates()[0]?.body).toEqual({ id: expect.stringMatching(/^ses_/), location: { directory: '/repo' }, metadata: { yuri: { workspaceId: 'project' } }, agent: 'build', model: { providerID: 'p', id: 'm', variant: 'high' } }); expect(prompts()).toEqual([]);
    const chat = await mountChat(token);
    expect(chat.pendingSend()?.id).toBe(token.inputID); expect(chat.references()).toHaveLength(3); expect(chat.attachments()).toEqual([file]);
    expect(chat.referenceDocument().scope).toEqual(chat.referenceScope); expect(chat.pendingSend()?.references?.scope).toEqual(chat.referenceScope);
    const { sendNewSessionHandoff } = await import('./new-session'); expect(await sendNewSessionHandoff(chat, token)).toBe(true);
    expect(prompts()).toHaveLength(1); expect(prompts()[0]?.body).toMatchObject({ id: token.inputID, delivery: 'steer', agents: [{ name: 'explore' }], skills: [{ id: 'review' }] });
    expect(prompts()[0]?.body.files).toContainEqual({ uri: file.uri, name: file.name });
    expect(prompts()[0]?.body.files).toContainEqual({ uri: 'file:///repo/src/a.ts', name: 'a.ts' });
    expect(await sendNewSessionHandoff(chat, token)).toBe(true); expect(prompts()).toHaveLength(1);
    await draft.complete(token); expect(draft.phase()).toBe('draft'); expect(draft.durable.draft()).toBe('');
  });
  it.each(['claude-code', 'codex', 'antigravity', 'acp-team'])('creates a %s terminal without a role or variant and delivers delegation with an image', async engine => {
    const draft = await open(); await draft.ready;
    const text = '/delegate claude-code,antigravity inspect this image';
    const image = { uri: 'file:///repo/screen.png', name: 'screen.png', mime: 'image/png' };
    draft.setDraftText(text); draft.durable.attachments.set([image]);
    const model = { providerID: `yuri-cli-${engine}`, id: engine === 'acp-team' ? 'vendor/native/model' : '__default__' };
    const original = handle;
    handle = (path, method, body) => {
      if (path === '/api/session' && method === 'POST') authority.model = body.model;
      return original(path, method, body);
    };
    await draft.select({ agent: 'plan', model: { ...model, variant: 'high' } });
    const token = (await draft.submit())!;
    expect(creates()[0]?.body.agent).toBeUndefined();
    expect(creates()[0]?.body.model).toEqual(model);
    expect(requests().some(input => input.path.includes('/agent?') && input.method === 'POST')).toBe(false);
    expect(requests().some(input => input.path.includes('/model?') && input.method === 'POST')).toBe(false);
    const chat = await mountChat(token);
    const { sendNewSessionHandoff } = await import('./new-session');
    expect(await sendNewSessionHandoff(chat, token)).toBe(true);
    expect(prompts()[0]?.body.text.startsWith(text)).toBe(true);
    expect(prompts()[0]?.body.files).toContainEqual({ uri: image.uri, name: image.name });
  });
  it('a Host that applies create-time selection needs no configuration writes, verification read or first-send reconcile', async () => {
    const original = handle;
    handle = (path, method, body) => {
      if (path === '/api/session' && method === 'POST') { Object.assign(authority, { id: body.id, metadata: body.metadata, agent: body.agent, model: body.model }); return { data: { ...authority } }; }
      if (path.includes('/prompt?')) { const item = { id: body.id, sessionID: authority.id, type: 'user', payload: { text: body.text } }; inbox.push(item); return item; }
      if (path.startsWith(`/api/session/${String(authority.id)}?`)) return { ...authority };
      return original(path, method, body);
    };
    const draft = await open(); await draft.ready; draft.setDraftText('hello');
    await draft.select({ agent: 'build', model: { providerID: 'p', id: 'm', variant: 'high' } });
    const token = (await draft.submit())!;
    expect(token.target.id).toBe(creates()[0]?.body.id);
    expect(requests().map(input => `${input.method} ${input.path.split('?')[0]}`)).toEqual(['POST /api/session']);
    const state = await import('./state'), chat = state.createChat(token.target, { createdRootSession: true, disableInitialContextFill: true }); await chat.draftReady; await flush();
    const before = requests().length;
    const { sendNewSessionHandoff } = await import('./new-session'); expect(await sendNewSessionHandoff(chat, token)).toBe(true);
    const firstSend = requests().slice(before).map(input => `${input.method} ${input.path.split('?')[0].replace(token.target.id, ':id').replace(token.inputID, ':input')}`);
    const dispatched = firstSend.indexOf('POST /api/session/:id/prompt');
    expect(dispatched).toBeGreaterThanOrEqual(0);
    expect(firstSend.slice(0, dispatched).filter(call => call.endsWith('/inbox') || call.endsWith('/message/:input'))).toEqual([]);
  });
  it('configuration failure resumes the same created session using the frozen snapshot', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('text'); await draft.select({ agent: 'build' });
    const original = handle; let fail = true;
    handle = (path, method, body) => { if (path.includes('/agent?') && fail) throw new Error('offline'); return original(path, method, body); };
    await expect(draft.submit()).rejects.toThrow('offline'); expect(draft.phase()).toBe('created');
    await expect(draft.select({ agent: 'plan' })).rejects.toThrow('selection-frozen');
    draft.setDraftText('later edit'); fail = false;
    await expect(draft.submit()).rejects.toThrow('selection-not-confirmed');
    expect(requests().filter(input => input.path.includes('/agent?') && input.method === 'POST')).toHaveLength(1);
    authority.agent = 'build';
    const token = (await draft.submit())!; expect(creates()).toHaveLength(1);
    const chat = await mountChat(token); expect(chat.draft()).toBe('text'); expect(authority.agent).toBe('build');
    const { sendNewSessionHandoff } = await import('./new-session'); expect(await sendNewSessionHandoff(chat, token)).toBe(true);
    await draft.complete(token); expect(draft.durable.draft()).toBe('later edit');
  });
  it('a completed configuration POST is not accepted without matching authority', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('text'); await draft.select({ agent: 'build' });
    const original = handle; handle = (path, method, body) => path.includes('/agent?') ? null : original(path, method, body);
    await expect(draft.submit()).rejects.toThrow('selection-not-confirmed'); expect(draft.phase()).toBe('created'); expect(prompts()).toEqual([]);
    handle = original; await expect(draft.submit()).rejects.toThrow('selection-not-confirmed');
    expect(requests().filter(input => input.path.includes('/agent?') && input.method === 'POST')).toHaveLength(1);
    authority.agent = 'build'; expect((await draft.submit())?.target.id).toBe('created'); expect(creates()).toHaveLength(1);
  });
  it('explicit default variant remains local intent but follows ChatModels wire omission', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('text'); await draft.select({ model: { providerID: 'p', id: 'm', variant: '' } }); await draft.submit();
    expect(draft.selection().model?.variant).toBe(''); expect(requests().find(input => input.path.includes('/model?'))?.body).toEqual({ model: { providerID: 'p', id: 'm' } });
  });
  it('a send straight after an unawaited model pick configures the new session with that pick', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('text');
    void draft.select({ model: { providerID: 'p', id: 'picked' } });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    await draft.submit();
    expect(requests().find(input => input.path.includes('/model?'))?.body).toEqual({ model: { providerID: 'p', id: 'picked' } });
  });
  it('a lost or invalid create response releases the composer and sends only the next explicit submission', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('first attempt');
    const original = handle;
    handle = (path, method, body) => { if (path === '/api/session') throw new Error('lost response'); return original(path, method, body); };
    await expect(draft.submit()).rejects.toThrow('lost response');
    expect(draft.phase()).toBe('draft'); expect(draft.durable.pendingSend()).toBeNull();
    expect(draft.durable.draft()).toBe('first attempt');
    handle = (path, method, body) => path === '/api/session' ? {} : original(path, method, body);
    await expect(draft.submit()).rejects.toThrow('Server returned no session ID');
    expect(draft.phase()).toBe('draft'); expect(draft.durable.pendingSend()).toBeNull();
    expect(creates()).toHaveLength(2); expect(prompts()).toEqual([]);
    draft.setDraftText('latest text'); handle = original;
    const token = (await draft.submit())!;
    const chat = await mountChat(token), { sendNewSessionHandoff } = await import('./new-session');
    expect(await sendNewSessionHandoff(chat, token)).toBe(true);
    expect(creates()).toHaveLength(3); expect(prompts().map(input => input.body.text)).toEqual(['latest text']);
  });
  it.each(['creating', 'rejected'] as const)('clears a persisted %s attempt on open and preserves the latest draft', async phase => {
    const draft = await open(); await draft.ready; await draft.select({ agent: 'build' });
    draft.setDraftText('Current input ');
    draft.insertReference({ kind: 'file', value: 'a.ts', label: 'a.ts', scope: draft.durable.scope });
    draft.setAttachments([file]);
    draft.durable.pendingSend.set({ id: 'msg_old', text: 'old snapshot', files: [], delivery: 'steer', uncertain: false });
    await draft.close();
    const [key, raw] = receiptEntry();
    harness.storage.set(key, JSON.stringify({ ...JSON.parse(raw), ...(phase === 'creating' ? { phase, inputID: 'msg_old' } : { createRejected: true }) }));

    const reopened = await open(); await reopened.ready;
    expect(reopened.phase()).toBe('draft'); expect(reopened.durable.pendingSend()).toBeNull();
    expect(reopened.durable.draft()).toBe('Current input @a.ts ');
    expect(reopened.durable.references()).toHaveLength(1); expect(reopened.durable.attachments()).toEqual([file]);
    expect(reopened.selection()).toEqual({ agent: 'build' }); expect(requests()).toEqual([]);
    const handoff = await reopened.submit();
    expect(handoff?.inputID).not.toBe('msg_old'); expect(creates()).toHaveLength(1);
  });
  it('retries local cleanup if the failed create receipt cannot be reset', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('text');
    const original = handle, persist = harness.set.getMockImplementation()!;
    handle = (path, method, body) => { if (path === '/api/session') throw new Error('lost'); return original(path, method, body); };
    harness.set.mockImplementation(async (key, raw) => {
      if (key.startsWith('nsh:new-session:') && JSON.parse(raw).phase === 'draft') throw new Error('disk');
      return persist(key, raw);
    });
    await expect(draft.submit()).rejects.toThrow('disk');
    expect(draft.error()).toBe('new-session-restore-failed'); expect(draft.durable.draft()).toBe('text');
    harness.set.mockImplementation(persist); handle = original;
    await draft.retryStorage(); expect(draft.phase()).toBe('draft'); expect(draft.durable.pendingSend()).toBeNull();
    expect(creates()).toHaveLength(1);
    expect(await draft.submit()).toBeTruthy(); expect(creates()).toHaveLength(2);
  });
  it('transferred owner survives page unmount, confirms admission and releases explicitly once', async () => {
    const api = await import('./new-session'), page = api.createNativeNewSessionOwnership({ project, active: () => true }); stores.push(page.owner); await page.owner.ready;
    page.owner.setDraftText('handoff'); const receipt = (await page.owner.submit())!, transfer = page.transfer(receipt);
    expect(page.owner.current()).toBe(false); await page.disposePage(); expect(transfer.released()).toBe(false);
    const chat = await mountChat(receipt); expect(await api.sendNewSessionHandoff(chat, receipt)).toBe(true);
    await transfer.owner.complete(receipt); expect(transfer.owner.phase()).toBe('draft');
    const released = transfer.release(); expect(transfer.release()).toBe(released); await released; expect(transfer.released()).toBe(true);
  });
  it('page-only cleanup saves unsent drafts; releasing failed transfer preserves its installed receipt', async () => {
    const api = await import('./new-session'), page = api.createNativeNewSessionOwnership({ project, active: () => true }); stores.push(page.owner); await page.owner.ready; page.owner.setDraftText('text'); await page.disposePage();
    const next = api.createNativeNewSessionOwnership({ project, active: () => true }); stores.push(next.owner); await next.owner.ready; expect(next.owner.durable.draft()).toBe('text');
    const receipt = (await next.owner.submit())!, transfer = next.transfer(receipt); await next.disposePage(); await transfer.release();
    const reopened = await open(); await reopened.ready; const restored = (await reopened.submit())!;
    expect(restored.inputID).toBe(receipt.inputID); expect(creates()).toHaveLength(1);
  });
  it('a known create response survives a receipt-write failure in memory and retries only local handoff', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('text');
    const persist = harness.set.getMockImplementation()!; let fail = true;
    harness.set.mockImplementation(async (key: string, raw: string) => { if (key.startsWith('nsh:new-session:') && JSON.parse(raw).phase === 'created' && fail) throw new Error('disk'); return persist(key, raw); });
    await expect(draft.submit()).rejects.toThrow('disk'); expect(draft.phase()).toBe('creating'); fail = false;
    expect((await draft.submit())?.target.id).toBe('created'); expect(creates()).toHaveLength(1);
  });
  it('a later failed create never reuses the preceding completed session target', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('first'); const token = (await draft.submit())!;
    const chat = await mountChat(token), { sendNewSessionHandoff } = await import('./new-session'); expect(await sendNewSessionHandoff(chat, token)).toBe(true); await draft.complete(token);
    draft.setDraftText('second'); const original = handle;
    handle = (path, method, body) => { if (path === '/api/session') throw new Error('lost second create'); return original(path, method, body); };
    await expect(draft.submit()).rejects.toThrow('lost second create'); expect(draft.durable.pendingSend()).toBeNull();
    expect(creates()).toHaveLength(2); expect(prompts()).toHaveLength(1); expect(draft.target()).toBeNull(); expect(draft.durable.draft()).toBe('second');
  });
  it('Host switch during create never configures or hands old scope to the new Host', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('text'); await draft.select({ agent: 'build' });
    const gate = deferred<unknown>(), original = handle; handle = (path, method, body) => path === '/api/session' ? gate.promise : original(path, method, body);
    const flight = draft.submit(); await flush(); expect(creates()).toHaveLength(1);
    selected = 'two'; const state = await import('./state'); await state.loadConnections(); gate.resolve({ id: 'created' });
    await expect(flight).rejects.toThrow('scope-changed');
    expect(requests().some(input => input.path.includes('/agent?'))).toBe(false); expect(prompts()).toEqual([]); expect(draft.setDraftText('wrong Host')).toBe(false);
    selected = 'one'; await state.loadConnections(); const reopened = await open(); await reopened.ready;
    expect(reopened.phase()).toBe('draft'); expect(reopened.durable.pendingSend()).toBeNull(); expect(creates()).toHaveLength(1);
  });
  it('page hiding during create preserves the known target without applying config', async () => {
    let active = true; const draft = await open({ project, active: () => active }); await draft.ready; draft.setDraftText('text');
    const gate = deferred<unknown>(), original = handle; handle = (path, method, body) => path === '/api/session' ? gate.promise : original(path, method, body);
    const flight = draft.submit(); await flush(); active = false; gate.resolve({ id: 'created' });
    await expect(flight).rejects.toThrow('scope-changed'); expect(draft.phase()).toBe('created');
    active = true; expect((await draft.submit())?.target.id).toBe('created'); expect(creates()).toHaveLength(1);
  });
  it('unknown prompt sends retry the same message ID, sidecars and files, never another create', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('Read '); draft.insertReference({ kind: 'skill', value: 'review', label: 'Review' }); draft.durable.attachments.set([file]);
    const token = (await draft.submit())!, chat = await mountChat(token), original = handle; let fail = true;
    handle = (path, method, body) => { if (path.includes('/prompt?') && fail) throw new Error('lost'); return original(path, method, body); };
    const { sendNewSessionHandoff } = await import('./new-session'); expect(await sendNewSessionHandoff(chat, token)).toBe(false);
    expect(chat.pendingSend()).toMatchObject({ id: token.inputID, uncertain: true });
    chat.setDraftText('later chat edit'); fail = false; expect(await sendNewSessionHandoff(chat, token)).toBe(false);
    expect(prompts()).toHaveLength(1); expect(chat.pendingSend()).toMatchObject({ id: token.inputID, uncertain: true });
    expect(chat.pendingSend()?.files).toEqual([file]); expect(chat.pendingSend()?.references?.references).toHaveLength(1);
    inbox.push({ id: token.inputID, sessionID: token.target.id });
    expect(await sendNewSessionHandoff(chat, token)).toBe(true);
    expect(prompts()).toHaveLength(1); expect(creates()).toHaveLength(1); expect(chat.draft()).toBe('later chat edit');
  });
  it('installed handoff survives process/module restart without restaging a consumed command', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('/custom args'); const token = (await draft.submit())!;
    const chat = await mountChat(token), api = await import('./new-session'); expect(await api.sendNewSessionHandoff(chat, token)).toBe(true);
    expect(requests().filter(input => input.path.includes('/command?') && input.method === 'POST')).toHaveLength(1);
    await draft.close(); harness.disposers.forEach(stop => stop()); harness.cleanups.forEach(stop => stop()); harness.cleanups = []; harness.disposers = [];
    await flush(); vi.resetModules(); const state = await import('./state'); await state.loadConnections();
    const reopened = await open(); await reopened.ready; const resumed = (await reopened.submit())!;
    const nextChat = await mountChat(resumed); const next = await import('./new-session'); expect(await next.sendNewSessionHandoff(nextChat, resumed)).toBe(false);
    expect(creates()).toHaveLength(1); expect(requests().filter(input => input.path.includes('/command?') && input.method === 'POST')).toHaveLength(1);
  });
  it('a server-reported "default" variant confirms a selection that has no variant', async () => {
    const draft = await open(); await draft.ready; await draft.select({ agent: 'Plan', model: { providerID: 'p', id: 'm' } }); draft.setDraftText('hi');
    const base = handle;
    handle = (path, method, body) => path.startsWith('/api/session/created?') && authority.model ? { ...authority, model: { ...(authority.model as Row), variant: 'default' } } : base(path, method, body);
    expect(await draft.submit()).toBeTruthy(); expect(draft.phase()).toBe('installed');
  });
  it('discardStale unfreezes an interrupted installed receipt, keeping selection and returning unsent text', async () => {
    const draft = await open(); await draft.ready; await draft.select({ agent: 'Plan' }); draft.setDraftText('hh'); await draft.submit(); await draft.close();
    const reopened = await open(); await reopened.ready; expect(reopened.phase()).toBe('installed');
    expect(await reopened.discardStale()).toBe(true);
    expect(reopened.phase()).toBe('draft'); expect(reopened.selection().agent).toBe('Plan'); expect(reopened.durable.draft()).toBe('hh'); expect(reopened.durable.pendingSend()).toBeNull();
    await expect(reopened.select({ agent: 'Build' })).resolves.toBeUndefined(); expect(creates()).toHaveLength(1);
  });
  it('source cleanup interrupted after admission is resumed by exact authority, not a missing-pending guess', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('accepted before source cleanup'); const token = (await draft.submit())!;
    const chat = await mountChat(token), api = await import('./new-session'); expect(await api.sendNewSessionHandoff(chat, token)).toBe(true); await draft.close();
    const reopened = await open(); await reopened.ready; const resumed = (await reopened.submit())!, nextChat = await mountChat(resumed);
    expect(nextChat.pendingSend()).toBeNull(); expect(await api.sendNewSessionHandoff(nextChat, resumed)).toBe(true); await reopened.complete(resumed);
    expect(reopened.phase()).toBe('draft'); expect(prompts()).toHaveLength(1); expect(creates()).toHaveLength(1);
  });
  it('a failed installed-receipt write resumes the existing staged destination without data loss', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('text');
    const persist = harness.set.getMockImplementation()!; let fail = true;
    harness.set.mockImplementation(async (key: string, raw: string) => { if (key.startsWith('nsh:new-session:') && JSON.parse(raw).phase === 'installed' && fail) throw new Error('disk'); return persist(key, raw); });
    await expect(draft.submit()).rejects.toThrow('disk'); expect(draft.phase()).toBe('created');
    const inputID = draft.durable.pendingSend()?.id; fail = false; const token = (await draft.submit())!;
    expect(token.inputID).toBe(inputID); expect(creates()).toHaveLength(1); const chat = await mountChat(token); expect(chat.draft()).toBe('text');
  });
  it('failed write-ahead storage prevents POST session and keeps current draft', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('text'); const persist = harness.set.getMockImplementation()!;
    harness.set.mockImplementation(async (key: string, raw: string) => { if (key.startsWith('nsh:new-session:')) throw new Error('disk'); return persist(key, raw); });
    await expect(draft.submit()).rejects.toThrow('disk'); expect(creates()).toEqual([]); expect(draft.durable.draft()).toBe('text');
  });
  it('does not overwrite an unrelated persisted destination draft', async () => {
    const { openDraft } = await import('./drafts'), destination = openDraft('one', { kind: 'session', id: 'created', title: 'New session', directory: '/repo' });
    await destination.ready; destination.setDraftText('unrelated input'); await destination.close();
    const draft = await open(); await draft.ready; draft.setDraftText('new input');
    await expect(draft.submit()).rejects.toThrow('destination-not-empty'); expect(draft.phase()).toBe('created');
    const saved = JSON.parse(harness.storage.get(destination.key)!); expect(saved.draft).toBe('unrelated input'); expect(saved.pendingSend).toBeNull();
  });
  it('handoff rejects a different Chat scope and late Host tokens before sending', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('text'); const token = (await draft.submit())!;
    const state = await import('./state'), other = state.createChat({ ...token.target, id: 'other' }); await other.draftReady;
    const { sendNewSessionHandoff } = await import('./new-session'); await expect(sendNewSessionHandoff(other, token)).rejects.toThrow('scope-mismatch');
    selected = 'two'; await state.loadConnections(); expect(await sendNewSessionHandoff(other, token)).toBe(false); expect(prompts()).toEqual([]);
  });
  it('malformed receipt is not overwritten; explicit storage recovery can later submit', async () => {
    const first = await open(); await first.ready; await first.select({ agent: 'build' }); await first.close();
    const [key] = receiptEntry(); harness.storage.set(key, '{broken');
    const draft = await open(); await expect(draft.ready).rejects.toThrow(); draft.setDraftText('new input');
    await expect(draft.submit()).rejects.toThrow(); expect(harness.storage.get(key)).toBe('{broken'); expect(creates()).toEqual([]);
    harness.storage.delete(key); await draft.retryStorage(); expect((await draft.submit())?.target.id).toBe('created');
  });
  it('a newer page retires the previous draft owner and blocks duplicate plus/create', async () => {
    const first = await open(); await first.ready; first.setDraftText('text'); const next = await open(); await next.ready;
    await expect(first.submit()).rejects.toThrow('scope-changed'); expect(first.setDraftText('stale')).toBe(false);
    expect((await next.submit())?.target.id).toBe('created'); expect(creates()).toHaveLength(1);
  });
  it('native Host selection fences submit before the public generation changes', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('text');
    const state = await import('./state'), select = deferred<unknown>(), call = harness.call.getMockImplementation()!;
    harness.call.mockImplementation((name: string, input: Row) => name === 'connection.select' ? select.promise : call(name, input));
    const switchFlight = state.switchConnection('two');
    await expect(draft.submit()).rejects.toThrow('scope-changed'); expect(creates()).toEqual([]); expect(draft.setAttachments([file])).toBe(false);
    selected = 'two'; select.resolve(true); await switchFlight.catch(() => {});
  });
  it('completion while the draft page is hidden preserves retyped text and newly added attachments', async () => {
    let active = true; const draft = await open({ project, active: () => active }); await draft.ready;
    draft.setDraftText('same text'); draft.setAttachments([file]); const token = (await draft.submit())!;
    draft.setDraftText('changed'); draft.setDraftText('same text'); const added = { ...file, uri: 'attachment://new' }; draft.setAttachments([file, added]);
    const chat = await mountChat(token), { sendNewSessionHandoff } = await import('./new-session'); expect(await sendNewSessionHandoff(chat, token)).toBe(true);
    active = false; await draft.complete(token); expect(draft.durable.draft()).toBe('same text'); expect(draft.durable.attachments()).toEqual([added]);
  });
  it('normal magic commands retain the native compiler path, not the command endpoint', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('/summary bugs'); const token = (await draft.submit())!, chat = await mountChat(token);
    const { sendNewSessionHandoff } = await import('./new-session'); expect(await sendNewSessionHandoff(chat, token)).toBe(true);
    expect(prompts()[0]?.body.text).not.toBe('/summary bugs'); expect(requests().filter(input => input.path === '/api/magic-prompts')).toHaveLength(1);
    expect(requests().some(input => input.path.includes('/command?') && input.method === 'POST')).toBe(false);
  });
  it('sends a session reference in the first message without reading the referenced history', async () => {
    const draft = await open();
    await draft.ready;
    draft.setDraftText('Compare with ');
    draft.insertReference({ kind: 'session', value: 'prior', label: 'Previous', directory: '/other' });
    const handoff = (await draft.submit())!;
    const chat = await mountChat(handoff);
    const { sendNewSessionHandoff } = await import('./new-session');
    expect(await sendNewSessionHandoff(chat, handoff)).toBe(true);
    expect(prompts()).toHaveLength(1);
    expect(JSON.parse(String(prompts()[0].body.text).split('\n').at(-1)!)).toEqual([{ id: 'prior', title: 'Previous', directory: '/other', messages: [] }]);
    expect(requests().some(input => input.path.startsWith('/api/session/prior/message'))).toBe(false);
  });
  it('shell rejects sidecars before create and preserves unknown command non-replay semantics', async () => {
    const draft = await open(); await draft.ready; draft.setDraftText('run '); draft.insertReference({ kind: 'file', value: 'a.ts', label: 'a.ts' });
    await expect(draft.submit({ inputMode: 'shell' })).rejects.toThrow('shell-references-unsupported'); expect(creates()).toEqual([]);
    draft.setDraftText('pwd'); const token = (await draft.submit({ inputMode: 'shell' }))!, chat = await mountChat(token), original = handle;
    handle = (path, method, body) => { if (path.includes('/shell?')) throw new Error('unknown'); return original(path, method, body); };
    const { sendNewSessionHandoff } = await import('./new-session'); expect(await sendNewSessionHandoff(chat, token)).toBe(false); expect(await sendNewSessionHandoff(chat, token)).toBe(false);
    expect(requests().filter(input => input.path.includes('/shell?'))).toHaveLength(1);
  });
});
