import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const storage = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), remove: vi.fn() }));
const preferenceEffects = vi.hoisted(() => [] as Array<() => void>);
vi.mock('nsh', () => ({
  batch: <T>(work: () => T) => work(),
  signal: <T>(initial: T) => { let value = initial; return Object.assign(() => value, { set: (next: T) => { value = next; } }); },
  untracked: <T>(work: () => T) => work(),
  effect: (work: () => void) => { preferenceEffects.push(work); work(); },
  Storage: { getItem: storage.get, setItem: storage.set, removeItem: storage.remove },
}));
const target = { kind: 'session' as const, id: 'session', title: 'Test', directory: '/workspace' };
type Store = ReturnType<(typeof import('./drafts'))['openDraft']>;
let directory: string, stores: Store[];
const pathFor = (key: string) => join(directory, Buffer.from(key).toString('base64url') + '.json');
beforeEach(async () => {
  vi.resetModules(); vi.useFakeTimers(); stores = [];
  preferenceEffects.length = 0;
  directory = await mkdtemp(join(tmpdir(), 'nsh-draft-storage-'));
  storage.get.mockReset().mockImplementation(async (key: string) => { try { return await readFile(pathFor(key), 'utf8'); } catch (failure) { if ((failure as NodeJS.ErrnoException).code === 'ENOENT') return null; throw failure; } });
  storage.set.mockReset().mockImplementation(async (key: string, value: string) => { await writeFile(pathFor(key), value); });
  storage.remove.mockReset().mockImplementation(async (key: string) => { await rm(pathFor(key), { force: true }); });
});
afterEach(async () => { await Promise.allSettled(stores.map(store => store.close())); vi.useRealTimers(); await rm(directory, { recursive: true, force: true }); });
async function open(host = 'host', chat = target) { const { openDraft } = await import('./drafts'); const store = openDraft(host, chat); stores.push(store); return store; }

describe('native durable draft storage boundary', () => {
  it('migrates and saves a draft when the shared NSH storage has reached 5 MiB', async () => {
    const legacy = await open(); await legacy.ready;
    legacy.setDraftText('原有草稿'); await legacy.close();
    storage.set.mockRejectedValue(new Error('storage is full: 5243068 bytes would exceed the quota of 5242880'));

    const { installNativeDraftStorage } = await import('./draft-storage');
    const files = new Map<string, string>();
    const call = vi.fn(async (name: string, args: { key: string; value?: string }) => {
      if (name === 'draftStorage.read') return files.get(args.key) ?? null;
      files.set(args.key, args.value!); return true;
    });
    installNativeDraftStorage(call);
    const draft = await open(); await draft.ready;
    expect(draft.draft()).toBe('原有草稿');
    expect(await storage.get(draft.key)).toBeNull();
    call.mockClear();
    for (let index = 0; index < 200; index++) draft.setDraftText(`编辑 ${index}`);
    draft.setDraftText('保留更新后的中文草稿');
    expect(call).not.toHaveBeenCalled();
    await draft.close();
    expect(call.mock.calls.filter(([name]) => name === 'draftStorage.write')).toHaveLength(1);
    const reopened = await open(); await reopened.ready;
    expect(reopened.draft()).toBe('保留更新后的中文草稿');
  });

  it('keeps the legacy record when its native migration fails', async () => {
    const legacy = await open(); await legacy.ready;
    legacy.setDraftText('保留这版'); await legacy.close();
    const saved = await storage.get(legacy.key);
    const { installNativeDraftStorage } = await import('./draft-storage');
    installNativeDraftStorage(async name => {
      if (name === 'draftStorage.read') return null;
      throw new Error('draft_storage_write_failed');
    });
    const reopened = await open();
    await expect(reopened.ready).rejects.toThrow('draft_storage_write_failed');
    expect(await storage.get(legacy.key)).toBe(saved);
    expect(storage.remove).not.toHaveBeenCalled();
  });
  it('contact descriptors and compiled pending snapshots roundtrip with exact host/assistant ownership', async () => {
    const { openDraft } = await import('./drafts');
    const { pickedAttachmentFrom } = await import('./attachments');
    const bot = { kind: 'assistant' as const, id: 'bot', title: 'Bot', directory: '' };
    const file = pickedAttachmentFrom({ type: 'file', attachmentID: 'att_image', sha256: 'a'.repeat(64), size: 12, mime: 'image/png', filename: 'a.png', generation: 1 }, { hostID: 'host', target: bot, contactGeneration: 1 });
    const first = openDraft('host', bot); stores.push(first); await first.ready;
    first.draft.set('inspect'); first.attachments.set([file]);
    first.pendingSend.set({ id: 'pending', text: 'inspect', files: [file], delivery: 'steer', uncertain: true, compiled: { text: 'inspect', files: [file] }, references: first.document() });
    await first.close();
    const restored = openDraft('host', bot); stores.push(restored); await restored.ready;
    expect(restored.attachments()).toEqual([file]); expect(restored.pendingSend()?.compiled?.files).toEqual([file]);
    restored.draft.set('newer edit'); restored.attachments.set([{ ...file, attachmentID: 'att_new' }]);
    expect(restored.matches('inspect', [file])).toBe(false); await restored.flush();
    const other = openDraft('host', { ...bot, id: 'other' }); stores.push(other); await other.ready; expect(other.attachments()).toEqual([]);
    const host = openDraft('other-host', bot); stores.push(host); await host.ready; expect(host.attachments()).toEqual([]);
    const saved = JSON.parse(await readFile(pathFor(restored.key), 'utf8')); saved.attachments[0].assistantID = 'other';
    await writeFile(pathFor(restored.key), JSON.stringify(saved));
    const invalid = openDraft('host', bot); stores.push(invalid); await expect(invalid.ready).rejects.toThrow('owner_mismatch');
    expect(invalid.status()).toBe('error'); invalid.draft.set('keep input');
    await expect(invalid.flush()).rejects.toThrow(); expect(invalid.draft()).toBe('keep input');
  });
  it('malformed contact-like legacy draft is not reinterpreted as valid session URI', async () => {
    const first = await open(); await first.ready; first.draft.set('saved'); first.attachments.set([{ uri: 'file:///host/a', name: 'a', mime: 'text/plain' }]); await first.close();
    const raw = JSON.parse(await readFile(pathFor(first.key), 'utf8')); raw.attachments[0].attachmentID = 'att_smuggled';
    const original = JSON.stringify(raw); await writeFile(pathFor(first.key), original);
    const next = await open(); await expect(next.ready).rejects.toThrow('invalid_session_attachment');
    await expect(next.flush()).rejects.toThrow(); expect(await readFile(pathFor(first.key), 'utf8')).toBe(original);
  });
  async function policyStore(getter: () => boolean | null, host = 'host') {
    const { openDraft } = await import('./drafts'); const store = openDraft(host, target, { persistChatDraft: getter }); stores.push(store); await store.ready; return store;
  }
  it('live getter publishes policy changes through the existing debounced lane without editor input or explicit flush', async () => {
    let enabled = false; const store = await policyStore(() => enabled);
    store.draft.set('current content'); await store.flush();
    enabled = true; preferenceEffects.forEach(effect => effect()); await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(async () => expect(JSON.parse(await readFile(pathFor(store.key), 'utf8')).draft).toBe('current content'));
    enabled = false; preferenceEffects.forEach(effect => effect()); await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(async () => expect(JSON.parse(await readFile(pathFor(store.key), 'utf8')).draft).toBe('')); expect(store.draft()).toBe('current content');
    await store.close(); storage.set.mockClear(); enabled = true; preferenceEffects.forEach(effect => effect()); await vi.advanceTimersByTimeAsync(300);
    expect(storage.set).not.toHaveBeenCalled();
  });
  it('disabled persistence suppresses ordinary restore/write but keeps operations and attachment references across restart', async () => {
    const first = await open(); await first.ready;
    first.insertReference({ kind: 'skill', value: 'review', label: 'Review' });
    const document = first.document(), file = { uri: 'attachment://one', name: 'a', mime: 'text/plain' };
    first.attachments.set([file]);
    first.pendingSend.set({ id: 'pending', text: document.text, references: document, files: [file], delivery: 'queue', uncertain: true });
    first.queueEdit.set({ id: 'editing', text: 'queued text', files: [file] });
    await first.close(); vi.resetModules();
    const second = await policyStore(() => false);
    expect(second.draft()).toBe(''); expect(second.references()).toEqual([]);
    second.draft.set('memory only'); await second.flush();
    const saved = JSON.parse(await readFile(pathFor(second.key), 'utf8'));
    expect(saved.draft).toBe(''); expect(saved.pendingSend.references).toEqual(document); expect(saved.attachments).toEqual([file]); expect(saved.queueEdit.id).toBe('editing');
    storage.set.mockClear();
    for (let i = 0; i < 200; i++) second.draft.set(`memory ${i}`);
    await vi.advanceTimersByTimeAsync(300); await second.flush(); expect(storage.set).not.toHaveBeenCalled(); expect(second.draft()).toBe('memory 199');
    await second.close(); vi.resetModules(); const third = await policyStore(() => false);
    expect(third.draft()).toBe(''); expect(third.pendingSend()?.id).toBe('pending'); expect(third.queueEdit()?.id).toBe('editing'); expect(third.attachments()).toEqual([file]);
  });
  it.each([true, false])('unknown authority preserves old bytes and edited input before resolving %s', async enabled => {
    const first = await open(); await first.ready; first.draft.set('old durable'); await first.close(); vi.resetModules();
    let policy: boolean | null = null; const store = await policyStore(() => policy);
    expect(store.draft()).toBe(''); store.draft.set('current memory'); await store.flush();
    expect(JSON.parse(await readFile(pathFor(store.key), 'utf8')).draft).toBe('old durable');
    policy = enabled; await store.flush(); expect(store.draft()).toBe('current memory');
    expect(JSON.parse(await readFile(pathFor(store.key), 'utf8')).draft).toBe(enabled ? 'current memory' : '');
    policy = true; await store.flush(); await store.close(); vi.resetModules();
    const reopened = await policyStore(() => true); expect(reopened.draft()).toBe('current memory');
    const other = await policyStore(() => true, 'another-host'); expect(other.draft()).toBe('');
  });
  it('unknown to true restores untouched ordinary data; false to true uses current content instead', async () => {
    const first = await open(); await first.ready; first.draft.set('old durable'); await first.close(); vi.resetModules();
    let policy: boolean | null = null; const store = await policyStore(() => policy);
    policy = true; await store.flush(); expect(store.draft()).toBe('old durable');
    policy = false; await store.flush(); expect(store.draft()).toBe('old durable');
    store.draft.set('replacement'); policy = true; await store.flush();
    expect(JSON.parse(await readFile(pathFor(store.key), 'utf8')).draft).toBe('replacement');
  });
  it('disabled cleanup write failure is explicit and retries CAS without losing pending data or memory', async () => {
    const first = await open(); await first.ready; first.draft.set('saved'); await first.close(); vi.resetModules();
    const store = await policyStore(() => false); store.draft.set('current');
    storage.set.mockRejectedValueOnce(new Error('quota'));
    await expect(store.flush()).rejects.toThrow('quota'); expect(store.status()).toBe('error');
    expect(JSON.parse(await readFile(pathFor(store.key), 'utf8')).draft).toBe('saved'); expect(store.draft()).toBe('current');
    await store.retry(); expect(JSON.parse(await readFile(pathFor(store.key), 'utf8')).draft).toBe(''); expect(store.draft()).toBe('current');
    const raw = JSON.parse(await readFile(pathFor(store.key), 'utf8')); raw.revision++;
    await writeFile(pathFor(store.key), JSON.stringify(raw)); store.pendingSend.set({ id: 'stable', text: 'operation', files: [], delivery: 'steer', uncertain: true });
    await expect(store.flush()).rejects.toThrow('另一页面'); expect(store.pendingSend()?.id).toBe('stable');
    await store.restore(); await store.retry(); expect(JSON.parse(await readFile(pathFor(store.key), 'utf8')).pendingSend.id).toBe('stable');
  });
  it('disabled persistence never overwrites corrupt storage', async () => {
    const { draftKey, openDraft } = await import('./drafts'); const key = draftKey('host', target);
    await writeFile(pathFor(key), '{broken'); const store = openDraft('host', target, { persistChatDraft: () => false }); stores.push(store);
    store.draft.set('memory'); await expect(store.ready).rejects.toThrow(); await expect(store.flush()).rejects.toThrow();
    expect(await readFile(pathFor(key), 'utf8')).toBe('{broken'); expect(store.draft()).toBe('memory');
  });
  it('coalesces 200 input events without synchronous Storage calls or transcript work', async () => {
    const store = await open(); await store.ready; storage.get.mockClear(); storage.set.mockClear();
    for (let count = 0; count < 200; count++) store.draft.set(`input ${count}`);
    expect(storage.get).not.toHaveBeenCalled(); expect(storage.set).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300); await store.flush();
    expect(storage.set).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await readFile(pathFor(store.key), 'utf8')).draft).toBe('input 199');
  });
  it('reopens after module/process-state reset from disk, including original and compiled pending payloads', async () => {
    const first = await open(); await first.ready;
    const file = { uri: 'attachment://one', name: 'note.txt', mime: 'text/plain' };
    first.draft.set('/explore original'); first.attachments.set([file]);
    first.pendingSend.set({ id: 'msg_stable', text: '/explore original', files: [file], delivery: 'queue', uncertain: true,
      preparedText: 'visible\ninstructions', compiled: { text: 'visible\ninstructions', files: [{ uri: file.uri, name: file.name }], agents: [{ name: 'explore' }], skills: [{ id: 'review' }], metadata: { diagnostic: true } } });
    await first.flush(); await first.close();
    vi.resetModules();
    const second = await open(); await second.ready;
    expect(second.draft()).toBe('/explore original'); expect(second.attachments()).toEqual([file]);
    expect(second.pendingSend()).toMatchObject({ id: 'msg_stable', text: '/explore original', delivery: 'queue', uncertain: true, preparedText: 'visible\ninstructions', compiled: { text: 'visible\ninstructions', agents: [{ name: 'explore' }], skills: [{ id: 'review' }], metadata: { diagnostic: true } } });
  });
  it('partitions actual persisted bytes by Host, directory, target kind and identity', async () => {
    const first = await open(); await first.ready; first.draft.set('private to scope'); await first.flush();
    for (const [host, chat] of [['other-host', target], ['host', { ...target, directory: '/other' }], ['host', { ...target, kind: 'assistant' }], ['host', { ...target, id: 'other-id' }]] as const) {
      const other = await open(host, chat as typeof target); await other.ready;
      expect(other.key).not.toBe(first.key); expect(other.draft()).toBe('');
    }
  });
  it('field-level restore CAS preserves newly typed text while still recovering an unknown send', async () => {
    const first = await open(); await first.ready; first.draft.set('saved');
    first.pendingSend.set({ id: 'msg_old', text: 'saved', files: [], delivery: 'steer', uncertain: true }); await first.flush(); await first.close();
    vi.resetModules();
    const read = storage.get.getMockImplementation()!;
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    storage.get.mockImplementationOnce(async (key: string) => { const value = await read(key); await gate; return value; });
    const second = await open(); second.draft.set('new input before restore'); release(); await second.ready;
    expect(second.draft()).toBe('new input before restore'); expect(second.pendingSend()?.id).toBe('msg_old');
    await second.flush(); vi.resetModules(); const third = await open(); await third.ready;
    expect(third.draft()).toBe('new input before restore'); expect(third.pendingSend()?.id).toBe('msg_old');
  });
  it('serializes takeover and rejects old-page late flushes without overwriting the newest draft', async () => {
    const first = await open(); await first.ready; first.draft.set('leaving page');
    const second = await open(); await second.ready; expect(second.draft()).toBe('leaving page');
    first.draft.set('stale completion'); second.draft.set('new page');
    await first.flush(); await second.flush();
    vi.resetModules(); const third = await open(); await third.ready; expect(third.draft()).toBe('new page');
  });
  it('keeps malformed prior records and current input after failed restoration', async () => {
    const { draftKey } = await import('./drafts'); const key = draftKey('host', target);
    await writeFile(pathFor(key), '{broken'); const store = await open(); store.draft.set('new user work');
    await expect(store.ready).rejects.toThrow(); await expect(store.flush()).rejects.toThrow();
    expect(store.draft()).toBe('new user work'); expect(store.status()).toBe('error');
    expect(await readFile(pathFor(key), 'utf8')).toBe('{broken');
  });
  it('round-trips reference documents and captured pending references using the existing version 1 record', async () => {
    const first = await open(); await first.ready;
    first.setDraftText('Read '); first.insertReference({ kind: 'file', value: 'src/a b.ts', label: 'src/a b.ts' });
    first.insertReference({ kind: 'skill', value: 'real-id', label: 'Review' });
    const captured = first.document();
    first.pendingSend.set({ id: 'msg_refs', text: captured.text, files: [], delivery: 'steer', uncertain: false, references: captured });
    await first.flush(); await first.close();
    const raw = JSON.parse(await readFile(pathFor(first.key), 'utf8'));
    expect(raw.version).toBe(1); expect(raw.references).toHaveLength(2);
    vi.resetModules(); const second = await open(); await second.ready;
    expect(second.document()).toEqual(captured); expect(second.pendingSend()?.references).toEqual(captured);
  });
  it('old version 1 records default references to empty without inventing semantics from @ text', async () => {
    const { draftKey } = await import('./drafts'); const key = draftKey('host', target);
    await writeFile(pathFor(key), JSON.stringify({ version: 1, revision: 1, draft: '@review @src/a.ts', attachments: [], pendingSend: { id: 'old', text: '@review @src/a.ts', files: [], delivery: 'queue', uncertain: true }, queueEdit: null }));
    const store = await open(); await store.ready;
    expect(store.references()).toEqual([]); expect(store.pendingSend()?.references).toBeUndefined();
    store.setDraftText(`${store.draft()} `); await store.flush();
    expect(JSON.parse(await readFile(pathFor(key), 'utf8')).references).toEqual([]);
  });
  it('restores text and references as a unit while independently recovering pending-send fields', async () => {
    const first = await open(); await first.ready;
    first.insertReference({ kind: 'skill', value: 'saved', label: 'Saved' });
    const saved = first.document(); first.pendingSend.set({ id: 'pending', text: saved.text, files: [], delivery: 'steer', uncertain: true, references: saved });
    await first.flush(); await first.close(); vi.resetModules();
    const read = storage.get.getMockImplementation()!;
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    storage.get.mockImplementationOnce(async (key: string) => { const value = await read(key); await gate; return value; });
    const second = await open(); second.setDraftText('New '); second.insertReference({ kind: 'agent', value: 'new', label: 'New' });
    const edited = second.document(); release(); await second.ready;
    expect(second.document()).toEqual(edited); expect(second.pendingSend()?.references).toEqual(saved);
    await second.flush(); vi.resetModules(); const third = await open(); await third.ready;
    expect(third.document()).toEqual(edited); expect(third.pendingSend()?.references).toEqual(saved);
  });
  it('legacy draft.set and atomic document replacement rebase references without synchronous storage work', async () => {
    const store = await open(); await store.ready;
    store.insertReference({ kind: 'skill', value: 'one', label: 'Same' }); const original = store.document();
    storage.get.mockClear(); storage.set.mockClear();
    store.draft.set(`Please ${store.draft()}`);
    expect(store.references()[0].start).toBe(original.references[0].start + 7);
    const revision = store.draftRevision(), current = store.document();
    store.insertReference({ kind: 'skill', value: 'two', label: 'Same' }, current.references[0].start, current.references[0].end);
    expect(store.document().text).toBe(current.text); expect(store.references()[0].value).toBe('two'); expect(store.draftRevision()).toBeGreaterThan(revision);
    expect(storage.get).not.toHaveBeenCalled(); expect(storage.set).not.toHaveBeenCalled();
    store.setDraftText(store.draft().replace('@Same', '@different'));
    expect(store.references()).toEqual([]);
  });
  it('rejects cross-Host/draft/directory documents and keeps malformed saved reference bytes intact', async () => {
    const store = await open(); await store.ready; store.insertReference({ kind: 'skill', value: 'review', label: 'Review' });
    const doc = store.document();
    for (const scope of [{ ...doc.scope, host: 'other' }, { ...doc.scope, draft: 'other' }, { ...doc.scope, directory: '/other' }]) expect(() => store.setDocument({ ...doc, scope })).toThrow('scope-mismatch');
    expect(store.document()).toEqual(doc);
    await store.flush(); await store.close();
    const raw = JSON.parse(await readFile(pathFor(store.key), 'utf8')); raw.references[0].end++;
    const invalid = JSON.stringify(raw); await writeFile(pathFor(store.key), invalid); vi.resetModules();
    const second = await open(); second.setDraftText('Keep new input'); await expect(second.ready).rejects.toThrow();
    await expect(second.flush()).rejects.toThrow(); expect(second.draft()).toBe('Keep new input');
    expect(await readFile(pathFor(store.key), 'utf8')).toBe(invalid);
  });
  it('rejects forged captured pending scope and whitelists reference metadata on persistence', async () => {
    const store = await open(); await store.ready;
    store.insertReference({ kind: 'skill', value: 'review', label: 'Review', token: 'must-not-persist' } as never);
    await store.flush(); expect(await readFile(pathFor(store.key), 'utf8')).not.toContain('must-not-persist');
    const doc = store.document();
    store.pendingSend.set({ id: 'forged', text: doc.text, files: [], delivery: 'steer', uncertain: false, references: { ...doc, scope: { ...doc.scope, host: 'other' } } });
    await expect(store.flush()).rejects.toThrow('reference scope');
    expect(store.references()).toHaveLength(1);
  });
  it('reports quota/write failure without clearing input and retries the same record safely', async () => {
    const store = await open(); await store.ready; store.draft.set('not lost');
    storage.set.mockRejectedValueOnce(new Error('ERR_NSH_QUOTA_EXCEEDED'));
    await expect(store.flush()).rejects.toThrow('ERR_NSH_QUOTA_EXCEEDED');
    expect(store.draft()).toBe('not lost'); expect(store.error()).not.toBe('');
    await store.retry(); expect(store.status()).toBe('ready');
    expect(JSON.parse(await readFile(pathFor(store.key), 'utf8')).draft).toBe('not lost');
  });
  it('retries failed hydration without erasing text typed while storage was unavailable', async () => {
    storage.get.mockRejectedValueOnce(new Error('read unavailable'));
    const store = await open(); store.draft.set('still typing');
    await expect(store.ready).rejects.toThrow();
    expect(store.status()).toBe('error');
    await store.retry();
    expect(store.status()).toBe('ready'); expect(store.draft()).toBe('still typing');
    expect(JSON.parse(await readFile(pathFor(store.key), 'utf8')).draft).toBe('still typing');
  });
  it('whitelists attachment metadata and blocks credentials/native file bodies in compiled persistence', async () => {
    const store = await open(); await store.ready;
    store.attachments.set([{ uri: 'attachment://one', name: 'a', mime: 'text/plain', token: 'must-not-be-stored' } as never]);
    await store.flush(); expect(await readFile(pathFor(store.key), 'utf8')).not.toContain('must-not-be-stored');
    store.pendingSend.set({ id: 'msg', text: 'test', files: [], uncertain: true, delivery: 'steer', compiled: { text: 'test', metadata: { clientToken: 'must-not-be-stored' } } });
    await expect(store.flush()).rejects.toThrow('凭据');
    expect(await readFile(pathFor(store.key), 'utf8')).not.toContain('must-not-be-stored');
  });
  it('flushAllDrafts immediately persists debounced edits across all open draft lanes before timer expiry', async () => {
    const { flushAllDrafts } = await import('./drafts');
    const first = await open('host', target);
    const second = await open('host', { ...target, id: 'session-2' });
    await Promise.all([first.ready, second.ready]);
    first.setDraftText('unsaved first draft');
    second.setDraftText('unsaved second draft');
    expect(await storage.get(first.key)).toBeNull();
    expect(await storage.get(second.key)).toBeNull();
    await flushAllDrafts();
    expect(JSON.parse((await storage.get(first.key))!).draft).toBe('unsaved first draft');
    expect(JSON.parse((await storage.get(second.key))!).draft).toBe('unsaved second draft');
  });
  it('retains a staged local attachment while another open draft or explicit clipboard copy still holds it', async () => {
    const { openDraft } = await import('./drafts');
    const { clearComposerClipboardForTest, stashComposerCopy } = await import('./composer-clipboard');
    clearComposerClipboardForTest();
    const discarded: string[] = [];
    const discardLocalAttachment = async (uri: string) => { discarded.push(uri); };
    const staged = { uri: 'local-attachment:22222222-2222-4222-8222-222222222222', name: 'image-1.png', mime: 'image/png' };
    const first = openDraft('host', target, { discardLocalAttachment });
    const second = openDraft('host', { ...target, id: 'session-copy-target' }, { discardLocalAttachment });
    stores.push(first, second);
    await Promise.all([first.ready, second.ready]);

    first.addPickedAttachments([staged], { start: 0, end: 0 }, { includeIconSlot: false });
    await first.flush();

    // User cuts `[image-1.png]` from first draft before pasting into second draft.
    stashComposerCopy(first.draft(), first.references(), first.attachments());
    first.removeAttachment(first.attachments()[0]!);
    await first.flush();
    expect(discarded).toEqual([]);

    // User pastes into second draft and then copies something else; second draft still retains the staged URI.
    second.applyPastedContent({ text: '[image-1.png]', references: [], files: [staged] });
    await second.flush();
    stashComposerCopy('other text', [], []);

    // Even if first draft is touched/flushed again, second draft keeps the file alive.
    first.setDraftText('after cut');
    await first.flush();
    expect(discarded).toEqual([]);

    // Once second draft also removes it, no draft or clipboard holds it, so it is discarded cleanly.
    second.removeAttachment(second.attachments()[0]!);
    await second.flush();
    expect(discarded).toEqual([staged.uri]);
    clearComposerClipboardForTest();
  });

  it('restores pasted image chip across drafts after macOS menu Cut (no stashComposerCopy) and keeps staged URI alive', async () => {
    const { openDraft } = await import('./drafts');
    const { applyComposerPaste, clearComposerClipboardForTest } = await import('./composer-clipboard');
    clearComposerClipboardForTest();
    const discarded: string[] = [];
    const discardLocalAttachment = async (uri: string) => { discarded.push(uri); };
    const staged = { kind: 'session' as const, uri: 'local-attachment:33333333-3333-4333-8333-333333333333', name: 'image.png', mime: 'image/png' };
    const first = openDraft('host', target, { discardLocalAttachment });
    const second = openDraft('host', { ...target, id: 'session-cut-target' }, { discardLocalAttachment });
    stores.push(first, second);
    await Promise.all([first.ready, second.ready]);

    first.addPickedAttachments([staged], { start: 0, end: 0 }, { includeIconSlot: false });
    first.setDraftText(`${first.draft()}看看这张图`);
    const copiedText = first.draft();
    expect(copiedText).toBe(' [image-1.png] 看看这张图');
    await first.flush();

    // Simulate macOS Cmd+A + Cmd+X: onChange clears the draft without calling stashComposerCopy.
    first.editAttachmentCitations('');
    await first.flush();
    expect(first.draft()).toBe('');
    expect(first.attachments()).toEqual([]);
    expect(discarded).toEqual([]);

    // Pasting the copied text into another conversation restores the image chip and staged attachment.
    const pasted = applyComposerPaste(
      { text: second.draft(), references: second.references(), files: second.attachments(), selection: { start: 0, end: 0 } },
      copiedText,
      { includeIconSlot: false },
    );
    expect(pasted).not.toBeNull();
    expect(pasted!.text).toBe(' [image-1.png] 看看这张图');
    expect(pasted!.files).toEqual([{ ...staged, name: 'image-1.png' }]);
    second.applyPastedContent(pasted!);
    await second.flush();

    // Explicit card removal in target draft reclaims the staged URI once unreferenced.
    second.removeAttachment(second.attachments()[0]!);
    await second.flush();
    expect(discarded).toEqual([staged.uri]);
    clearComposerClipboardForTest();
  });

  it('syncs clipboard snapshot when attachments are restored directly via attachments.set', async () => {
    const { openDraft } = await import('./drafts');
    const { applyComposerPaste, clearComposerClipboardForTest } = await import('./composer-clipboard');
    clearComposerClipboardForTest();
    const restoredFile = { kind: 'session' as const, uri: 'file:///tmp/restored.png', name: 'restored.png', mime: 'image/png' };
    const source = openDraft('host', { ...target, id: 'session-restored-source' });
    stores.push(source);
    await source.ready;

    // Matches state.ts queue-edit / edit-restore order: setDocument first, then attachments.set.
    source.setDocument({ text: '[restored.png] 再查一下', references: [], scope: source.scope });
    source.attachments.set([restoredFile]);

    const pasted = applyComposerPaste(
      { text: '', references: [], files: [], selection: { start: 0, end: 0 } },
      '[restored.png] 再查一下',
      { includeIconSlot: false },
    );
    expect(pasted).not.toBeNull();
    expect(pasted!.files).toEqual([restoredFile]);
    clearComposerClipboardForTest();
  });

  it('retains a staged local attachment removed from draft while composer undo history still holds it', async () => {
    const { openDraft } = await import('./drafts');
    const { clearComposerClipboardForTest } = await import('./composer-clipboard');
    const { clearComposerHistoryForTest, createComposerEditHistory } = await import('./composer-history');
    clearComposerClipboardForTest();
    clearComposerHistoryForTest();
    const discarded: string[] = [];
    const discardLocalAttachment = async (uri: string) => { discarded.push(uri); };
    const staged = { uri: 'local-attachment:44444444-4444-4444-8444-444444444444', name: 'image.png', mime: 'image/png' };
    const store = openDraft('host', { ...target, id: 'session-undo-retention' }, { discardLocalAttachment });
    stores.push(store);
    await store.ready;

    const history = createComposerEditHistory();
    history.sync({ text: store.draft(), references: store.references(), files: store.attachments() });

    store.addPickedAttachments([staged], { start: 0, end: 0 }, { includeIconSlot: false });
    history.sync({ text: store.draft(), references: store.references(), files: store.attachments() });
    await store.flush();

    // User clicks `×` on attachment card (`removeAttachment`), which forgets clipboard retention,
    // while composer undo history still holds the snapshot so `Cmd+Z` can restore it.
    store.removeAttachment(store.attachments()[0]!);
    history.sync({ text: store.draft(), references: store.references(), files: store.attachments() });
    await store.flush();
    expect(discarded).toEqual([]);

    // User presses Cmd+Z -> restores the attachment cleanly.
    const undone = history.undo()!;
    store.applyPastedContent({ text: undone.text, references: undone.references, files: undone.files });
    await store.flush();
    expect(store.attachments()).toHaveLength(1);
    expect(discarded).toEqual([]);

    // Once user deletes again and history is disposed (e.g. session closed/sent), flush reclaims the staged URI.
    store.removeAttachment(store.attachments()[0]!);
    history.dispose();
    await store.flush();
    expect(discarded).toEqual([staged.uri]);
    clearComposerClipboardForTest();
    clearComposerHistoryForTest();
  });

  it('caps cumulative addPickedAttachments at 10 files across repeated batches', async () => {
    const { openDraft } = await import('./drafts');
    const store = openDraft('host', { ...target, id: 'session-attachment-cap' });
    stores.push(store);
    await store.ready;

    const batch = (start: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        uri: `local-attachment:${String(start + i).padStart(8, '0')}-1111-4111-8111-111111111111`,
        name: `file-${start + i}.txt`,
        mime: 'text/plain',
      }));

    store.addPickedAttachments(batch(1, 7), { start: 0, end: 0 }, { includeIconSlot: false });
    expect(store.attachments()).toHaveLength(7);

    store.addPickedAttachments(batch(8, 6), undefined, { includeIconSlot: false });
    expect(store.attachments()).toHaveLength(10);
    expect(store.attachments().map(f => f.name)).toEqual(
      Array.from({ length: 10 }, (_, i) => `file-${i + 1}.txt`),
    );

    const caret = store.addPickedAttachments(batch(20, 3), undefined, { includeIconSlot: false });
    expect(caret).toBeUndefined();
    expect(store.attachments()).toHaveLength(10);
  });
});
