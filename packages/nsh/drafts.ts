import { batch, effect, signal, untracked, type Signal } from 'nsh';
import { draftStorage } from './draft-storage';
import { record, type Attachment, type ChatTarget, type CompiledSubmission, type QueueEdit, type Submission } from './model';
import { attachmentFrom, clampAttachmentsToLimit, discardLocalAttachments, localAttachmentURI, sameAttachmentValue, type AttachmentOwner } from './attachments';
import { insertAttachmentCitations, reconcileAttachmentCitations, removeAttachmentCitation } from './composer-attachments';
import { forgetAttachmentUriFromComposerClipboard, isAttachmentUriInComposerClipboard, rememberComposerSnapshot } from './composer-clipboard';
import { isAttachmentUriInComposerHistory } from './composer-history';
import { editNativeReferences, insertNativeReference, sameReferenceScope, validateNativeReferences, type NativeReference, type ReferenceCandidate, type ReferenceKind, type ReferenceScope, type ScopedReferenceDocument } from './composer-references';

type DraftRecord = { version: 1; revision: number; draft: string; references: NativeReference[]; attachments: Attachment[]; pendingSend: Submission | null; queueEdit: QueueEdit | null };
type Lane = { tail: Promise<unknown>; owner: number; flush?: () => Promise<void> };
// These lanes serialize actual Storage operations; they are not the draft data store.
const lanes = new Map<string, Lane>();
const liveDraftLocalAttachments = new Map<number, () => ReadonlySet<string>>();
let nextOwner = 0;

export const draftKey = (hostID: string, target: ChatTarget) => `nsh:chat-draft:v1:${encodeURIComponent(JSON.stringify([hostID, target.directory, target.kind, target.id]))}`;
export const sameAttachment = sameAttachmentValue;

/** Flushes every open draft lane immediately (e.g. before app quit, window close, or backgrounding). */
export async function flushAllDrafts(): Promise<void> {
  await Promise.allSettled([...lanes.values()].map(lane => lane.flush?.()));
}
const sameFiles = (a: Attachment[], b: Attachment[]) => a.length === b.length && a.every((f, i) => !!b[i] && sameAttachmentValue(f, b[i]));
const sameReferences = (a: readonly NativeReference[], b: readonly NativeReference[]) => a.length === b.length && a.every((r, i) => { const o = b[i]; return !!o && r.kind === o.kind && r.value === o.value && r.label === o.label && r.display === o.display && r.start === o.start && r.end === o.end && r.directory === o.directory && r.description === o.description; });
const isDataUriFile = (f: { kind?: string; uri?: string }) => f.kind !== 'contact' && typeof f.uri === 'string' && /^data:/i.test(f.uri);
const validReferenceKinds = new Set<ReferenceKind>(['file', 'directory', 'agent', 'skill', 'session', 'paste']);
const assert = (ok: unknown, message: string) => { if (!ok) throw new Error(message); };

function referencesFrom(value: unknown, text: string): NativeReference[] {
  if (value === undefined) return [];
  assert(Array.isArray(value) && value.length <= 64, 'Invalid saved references');
  return validateNativeReferences({ text, references: (value as unknown[]).map(item => {
    const r = record(item);
    assert(typeof r.value === 'string' && typeof r.label === 'string' && typeof r.display === 'string' && typeof r.start === 'number' && typeof r.end === 'number', 'Invalid saved reference');
    assert(validReferenceKinds.has(r.kind as ReferenceKind), 'Invalid saved reference kind');
    return { kind: r.kind as ReferenceKind, value: r.value as string, label: r.label as string, display: r.display as string, start: r.start as number, end: r.end as number, ...(typeof r.directory === 'string' ? { directory: r.directory } : {}), ...(typeof r.description === 'string' ? { description: r.description } : {}) };
  }) });
}
function referenceDocumentFrom(value: unknown, text: string, scope: ReferenceScope): ScopedReferenceDocument {
  const row = record(value), saved = record(row.scope);
  assert(row.text === text && saved.host === scope.host && saved.draft === scope.draft && saved.directory === scope.directory, 'Invalid saved reference scope');
  return { text, scope: { ...scope }, references: referencesFrom(row.references, text) };
}
const filesFrom = (value: unknown, owner: AttachmentOwner): Attachment[] => {
  assert(Array.isArray(value) && value.length <= 100, 'Invalid saved attachment metadata');
  return (value as unknown[]).map(item => attachmentFrom(item, owner));
};
function compiledFrom(value: unknown, owner: AttachmentOwner): CompiledSubmission {
  const input = record(value);
  assert(typeof input.text === 'string', 'Invalid saved compiled submission');
  const compiled: CompiledSubmission = { text: input.text as string };
  if (input.files !== undefined) {
    assert(Array.isArray(input.files), 'Invalid saved compiled file references');
    compiled.files = (input.files as unknown[]).map(entry => {
      const r = record(entry);
      if (r.kind === 'contact') return attachmentFrom(r, owner);
      assert(r.referenceOnly === undefined || typeof r.referenceOnly === 'boolean', 'Invalid saved compiled file reference flag');
      assert(r.sourceUri === undefined || typeof r.sourceUri === 'string', 'Invalid saved compiled file source uri');
      attachmentFrom({ ...r, name: r.name ?? '', mime: 'application/octet-stream' }, owner);
      return {
        uri: r.uri as string,
        ...(typeof r.name === 'string' ? { name: r.name } : {}),
        ...(r.referenceOnly === true ? { referenceOnly: true } : {}),
        ...(typeof r.sourceUri === 'string' && r.sourceUri ? { sourceUri: r.sourceUri } : {}),
      };
    });
  }
  if (input.agents !== undefined) {
    assert(Array.isArray(input.agents) && !input.agents.some(i => typeof record(i).name !== 'string'), 'Invalid saved agent attachments');
    compiled.agents = (input.agents as unknown[]).map(i => ({ name: record(i).name as string }));
  }
  if (input.skills !== undefined) {
    assert(Array.isArray(input.skills) && !input.skills.some(i => typeof record(i).id !== 'string'), 'Invalid saved skill attachments');
    compiled.skills = (input.skills as unknown[]).map(i => ({ id: record(i).id as string }));
  }
  if (input.metadata !== undefined) {
    assert(input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata), 'Invalid saved submission metadata');
    // Keep only JSON input data. Credentials and arbitrary native runtime config
    // never belong to a compiled submission, even when supplied by a caller.
    compiled.metadata = record(JSON.parse(JSON.stringify(input.metadata, (k, v: unknown) => {
      assert(!/^(authorization|password|clientToken|accessToken|apiKey|secret|bearerToken)$/i.test(k), '凭据不得写入草稿存储');
      return v;
    })));
  }
  return compiled;
}
function submissionFrom(value: unknown, scope: ReferenceScope, owner: AttachmentOwner): Submission | null {
  if (value === null || value === undefined) return null;
  const input = record(value);
  assert(typeof input.id === 'string' && input.id && typeof input.text === 'string' && ['queue', 'steer'].includes(String(input.delivery)) && typeof input.uncertain === 'boolean', 'Invalid saved pending send');
  const next: Submission = { id: input.id as string, text: input.text as string, files: filesFrom(input.files, owner), delivery: input.delivery as Submission['delivery'], uncertain: input.uncertain as boolean };
  if (input.command !== undefined) { const c = record(input.command); assert(typeof c.name === 'string' && typeof c.text === 'string', 'Invalid saved command'); next.command = { name: c.name as string, text: c.text as string }; }
  if (input.inputMode !== undefined) { assert(input.inputMode === 'normal' || input.inputMode === 'shell', 'Invalid saved input mode'); next.inputMode = input.inputMode as Submission['inputMode']; }
  if (input.compiled !== undefined) next.compiled = compiledFrom(input.compiled, owner);
  if (input.references !== undefined) next.references = referenceDocumentFrom(input.references, next.text, scope);
  if (input.quotes !== undefined) { assert(Array.isArray(input.quotes) && input.quotes.every((q): q is string => typeof q === 'string'), 'Invalid saved conversation quotes'); next.quotes = input.quotes as string[]; }
  if (input.preparedText !== undefined) { assert(typeof input.preparedText === 'string', 'Invalid saved prepared text'); next.preparedText = input.preparedText as string; }
  return next;
}
function queueEditFrom(value: unknown, owner: AttachmentOwner): QueueEdit | null {
  if (value === null || value === undefined) return null;
  const r = record(value);
  assert(typeof r.id === 'string' && r.id && typeof r.text === 'string', 'Invalid saved queue edit');
  const references = referencesFrom(r.references, r.text as string);
  return { id: r.id as string, text: r.text as string, files: filesFrom(r.files, owner), ...(references.length ? { references } : {}) };
}
function decode(raw: string | null, scope: ReferenceScope, owner: AttachmentOwner): DraftRecord {
  if (raw === null) return { version: 1, revision: 0, draft: '', references: [], attachments: [], pendingSend: null, queueEdit: null };
  const v = record(JSON.parse(raw));
  assert(v.version === 1 && Number.isSafeInteger(v.revision) && Number(v.revision) >= 0 && typeof v.draft === 'string', 'Invalid saved draft version');
  return { version: 1, revision: Number(v.revision), draft: v.draft as string, references: referencesFrom(v.references, v.draft as string), attachments: filesFrom(v.attachments, owner), pendingSend: submissionFrom(v.pendingSend, scope, owner), queueEdit: queueEditFrom(v.queueEdit, owner) };
}

/** One native durable draft partition. Setters do no JSON, Storage or network work. */
export function openDraft(hostID: string, target: ChatTarget, options: { persistChatDraft?: boolean | (() => boolean | null); discardLocalAttachment?: (uri: string) => Promise<unknown> } = {}) {
  const key = draftKey(hostID, target), owner = ++nextOwner, scope: ReferenceScope = { host: hostID, draft: key, directory: target.directory };
  const attachmentOwner: AttachmentOwner = { hostID, target: { kind: target.kind, id: target.id } }, existing = lanes.get(key);
  // Reserve the previous visible page's last write before this page's read.
  if (existing?.flush) void existing.flush().catch(() => {});
  const lane: Lane = existing ?? { tail: Promise.resolve(), owner }; lane.owner = owner; lanes.set(key, lane);
  const status = signal<'loading' | 'ready' | 'error'>('loading'), error = signal(''), persistencePreference = options.persistChatDraft;
  let revision = 0, storedRevision = 0, dirty = false, hydrated = false, closed = false, persistence: boolean | null = typeof persistencePreference === 'function' ? null : persistencePreference ?? true;
  let ordinaryResolved = false, declinedRestore = persistence === false, policyDirty = false, operationDirty = false;
  let baseline: DraftRecord | undefined, restoreFlight: Promise<void>, timer: ReturnType<typeof setTimeout> | undefined;
  const versions = { draft: 0, references: 0, attachments: 0, pendingSend: 0, queueEdit: 0 };
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => (lane.tail = lane.tail.catch(() => {}).then(work)) as Promise<T>;
  const scheduleFlush = () => { if (!timer) timer = setTimeout(() => { timer = undefined; void flush().catch(() => {}); }, 300); };

  const tracked = <T>(name: keyof typeof versions, initial: T): { value: Signal<T>; restore: (next: T) => void } => {
    const source = signal(initial);
    const value = Object.assign(() => source(), {
      set(next: T) { if (untracked(source) === next) return; source.set(next); versions[name]++; revision++; dirty = true; if (name !== 'draft' && name !== 'references') operationDirty = true; scheduleFlush(); },
      update(work: (previous: T) => T) { value.set(work(untracked(source))); },
    });
    return { value, restore: source.set.bind(source) };
  };
  const draftField = tracked('draft', ''), filesField = tracked<Attachment[]>('attachments', []), referenceField = tracked<NativeReference[]>('references', []);
  const pendingField = tracked<Submission | null>('pendingSend', null), editField = tracked<QueueEdit | null>('queueEdit', null);
  const currentLocalAttachmentUris = () => new Set(
    [...untracked(filesField.value), ...(untracked(pendingField.value)?.files ?? [])]
      .flatMap(f => f.kind !== 'contact' && localAttachmentURI(f.uri) ? [f.uri] : []),
  );
  liveDraftLocalAttachments.set(owner, currentLocalAttachmentUris);
  const isRetainedElsewhere = (uri: string): boolean => {
    if (typeof isAttachmentUriInComposerClipboard === 'function' && isAttachmentUriInComposerClipboard(uri)) return true;
    if (typeof isAttachmentUriInComposerHistory === 'function' && isAttachmentUriInComposerHistory(uri)) return true;
    for (const [otherOwner, readUris] of liveDraftLocalAttachments) {
      if (otherOwner !== owner && readUris().has(uri)) return true;
    }
    return false;
  };
  const references = () => referenceField.value(), document = (): ScopedReferenceDocument => ({ text: draftField.value(), references: references(), scope: { ...scope } });
  const syncClipboardSnapshot = (snapshotOptions?: { archivePrevious?: boolean }) => {
    if (target.kind !== 'session') return;
    rememberComposerSnapshot(key, untracked(draftField.value), untracked(referenceField.value), untracked(filesField.value), snapshotOptions);
  };
  const writeDocument = (next: ScopedReferenceDocument) => {
    assert(sameReferenceScope(next.scope, scope), 'native-reference-scope-mismatch');
    const valid = validateNativeReferences(next);
    assert(!valid.some(ref => ref.scope && !sameReferenceScope(ref.scope, scope)), 'native-reference-scope-mismatch');
    batch(() => { draftField.value.set(next.text); if (!sameReferences(untracked(referenceField.value), valid)) referenceField.value.set(valid.map(r => ({ ...r, ...(r.scope ? { scope: { ...r.scope } } : {}) }))); });
  };
  const setDocument = (next: ScopedReferenceDocument) => {
    writeDocument(next);
    syncClipboardSnapshot();
  };
  const setDraftText = (next: string) => {
    if (untracked(referenceField.value).length === 0) {
      draftField.value.set(next);
      syncClipboardSnapshot();
      return;
    }
    setDocument({ ...editNativeReferences(untracked(document), next), scope });
  };
  const insertReference = (candidate: ReferenceCandidate, start?: number, end?: number) => setDocument({ ...insertNativeReference(untracked(document), candidate, start, end), scope });
  const applyPastedContent = (next: { text: string; references: NativeReference[]; files: Attachment[] }) => {
    const valid = validateNativeReferences({ text: next.text, references: next.references });
    batch(() => {
      draftField.value.set(next.text);
      if (!sameReferences(untracked(referenceField.value), valid)) {
        referenceField.value.set(valid.map(({ scope: _scope, ...r }) => ({ ...r })));
      }
      if (!sameFiles(untracked(filesField.value), next.files)) {
        filesField.value.set(next.files.map(f => ({ ...f })));
      }
    });
    syncClipboardSnapshot();
  };
  // Keep legacy draft.set consumers on the same atomic text + reference path.
  const draft = Object.assign(() => draftField.value(), { set: setDraftText, update: (work: (previous: string) => string) => setDraftText(work(untracked(draftField.value))) });
  const attachments = Object.assign(() => filesField.value(), {
    set(next: Attachment[]) { filesField.value.set(next); syncClipboardSnapshot(); },
    update(work: (previous: Attachment[]) => Attachment[]) { attachments.set(work(untracked(filesField.value))); },
  });
  const pendingSend = pendingField.value, queueEdit = editField.value;

  const addPickedAttachments = (files: Attachment[], selection?: { start: number; end: number }, citationOptions?: { includeIconSlot?: boolean }) => {
    const existing = untracked(attachments);
    const { accepted } = clampAttachmentsToLimit(existing.length, files);
    if (!accepted.length) return undefined;
    if (target.kind !== 'session') { attachments.set([...existing, ...accepted]); return; }
    const inserted = insertAttachmentCitations(untracked(document), existing, accepted, selection, citationOptions);
    batch(() => { writeDocument({ ...inserted.document, scope }); filesField.value.set(inserted.files); });
    syncClipboardSnapshot();
    return inserted.caret;
  };
  const removeAttachment = (file: Attachment) => {
    const prev = untracked(attachments); if (!prev.includes(file)) return;
    const rem = prev.filter(v => v !== file);
    batch(() => { if (target.kind === 'session' && !rem.some(v => v.name.toLowerCase() === file.name.toLowerCase())) writeDocument({ ...removeAttachmentCitation(untracked(document), file.name), scope }); filesField.value.set(rem); });
    if (file.kind !== 'contact' && typeof forgetAttachmentUriFromComposerClipboard === 'function') {
      forgetAttachmentUriFromComposerClipboard(file.uri);
    }
    syncClipboardSnapshot({ archivePrevious: false });
  };
  const editAttachmentCitations = (next: string, options?: { expandDeletion?: boolean }) => {
    if (target.kind !== 'session') return null;
    const files = untracked(attachments), edited = files.length ? reconcileAttachmentCitations(untracked(document), next, files, options) : null;
    if (edited) {
      batch(() => {
        if (untracked(referenceField.value).length === 0) draftField.value.set(edited.text);
        else writeDocument({ ...editNativeReferences(untracked(document), edited.text), scope });
        filesField.value.set(edited.files);
      });
      syncClipboardSnapshot();
    }
    return edited;
  };
  const applyPersistence = (next: boolean | null) => {
    if (closed || lane.owner !== owner || next === null || next === persistence) return;
    persistence = next;
    if (!next) declinedRestore = ordinaryResolved = true;
    else if (hydrated && !ordinaryResolved) { if (!declinedRestore && !versions.draft && !versions.references && baseline) { batch(() => { draftField.restore(baseline!.draft); referenceField.restore(baseline!.references); }); syncClipboardSnapshot(); } ordinaryResolved = true; }
    policyDirty = true; scheduleFlush();
  };
  // Subscribe only to device authority, never to text, history or catalog changes.
  if (typeof persistencePreference === 'function') effect(() => { const next = persistencePreference(); untracked(() => applyPersistence(next)); });

  const restore = () => (restoreFlight = enqueue(async () => {
    try {
      const saved = decode(await draftStorage.getItem(key), scope, attachmentOwner);
      baseline = saved; storedRevision = saved.revision;
      if (typeof persistencePreference === 'function') applyPersistence(persistencePreference());
      // Separate field CAS: typing during restore cannot erase a pending receipt.
      if (persistence === true && !ordinaryResolved && !versions.draft && !versions.references) batch(() => { draftField.restore(saved.draft); referenceField.restore(saved.references); });
      if (persistence !== null) ordinaryResolved = true;
      if (!versions.attachments) filesField.restore(saved.attachments);
      syncClipboardSnapshot();
      if (!versions.pendingSend) pendingField.restore(saved.pendingSend);
      if (!versions.queueEdit) editField.restore(saved.queueEdit);
      hydrated = true; status.set('ready'); error.set('');
    } catch (failure) { status.set('error'); error.set('草稿恢复失败，已保留现有输入'); throw failure; }
  }));
  const ready = restore();
  // Restoration failure is observable without an unhandled startup rejection.
  void ready.catch(() => {});

  function flush(): Promise<void> {
    if (typeof persistencePreference === 'function') applyPersistence(persistencePreference());
    if (timer) { clearTimeout(timer); timer = undefined; }
    if (closed || lane.owner !== owner) return Promise.resolve();
    return enqueue(async () => {
      assert(hydrated, '草稿尚未成功恢复，不能覆盖持久记录');
      if (!operationDirty && !policyDirty && !(dirty && persistence === true)) return;
      const writtenRev = revision, writtenPers = persistence;
      try {
        const saved = decode(await draftStorage.getItem(key), scope, attachmentOwner);
        assert(saved.revision === storedRevision, '草稿已由另一页面更新');
        const ordinaryText = writtenPers === true ? untracked(draft) : writtenPers === false ? '' : saved.draft;
        const ordinaryRefs = writtenPers === true ? referencesFrom(untracked(references), ordinaryText) : writtenPers === false ? [] : saved.references;
        const livePending = untracked(pendingSend), persistablePending = livePending && (livePending.files.some(isDataUriFile) || livePending.compiled?.files?.some(isDataUriFile)) ? null : livePending;
        const snapshot: DraftRecord = {
          version: 1, revision: storedRevision + 1, draft: ordinaryText, references: ordinaryRefs,
          attachments: filesFrom(untracked(attachments).filter(f => !isDataUriFile(f)), attachmentOwner),
          pendingSend: submissionFrom(persistablePending, scope, attachmentOwner), queueEdit: queueEditFrom(untracked(queueEdit), attachmentOwner),
        };
        const json = JSON.stringify(snapshot);
        assert(json.length <= 750_000, '草稿超过本机存储容量限制');
        await draftStorage.setItem(key, json);
        if (options.discardLocalAttachment && lane.owner === owner && operationDirty) {
          const retained = new Set([...snapshot.attachments, ...(snapshot.pendingSend?.files ?? []), ...untracked(attachments), ...(untracked(pendingSend)?.files ?? [])].flatMap(f => f.kind === 'contact' ? [] : [f.uri]));
          discardLocalAttachments([...saved.attachments, ...(saved.pendingSend?.files ?? [])].filter(f => f.kind !== 'contact' && !retained.has(f.uri) && !isRetainedElsewhere(f.uri)), options.discardLocalAttachment);
        }
        storedRevision = snapshot.revision; baseline = snapshot;
        if (revision === writtenRev) dirty = operationDirty = false;
        if (persistence === writtenPers) policyDirty = false;
        status.set('ready'); error.set('');
      } catch (failure) { status.set('error'); error.set('草稿保存失败，输入仍保留在当前页面'); throw failure; }
    });
  }
  lane.flush = flush;

  return {
    key, scope: { ...scope }, draft, references, document, setDocument, setDraftText, insertReference, applyPastedContent,
    attachments, addPickedAttachments, removeAttachment, editAttachmentCitations, pendingSend, queueEdit, status, error, ready, whenReady: () => restoreFlight, restore,
    async retry() { if (!hydrated) await restore(); await flush(); }, flush,
    close() {
      const finished = flush(); closed = true;
      liveDraftLocalAttachments.delete(owner);
      if (lane.owner === owner) lane.flush = undefined;
      void finished.finally(() => { if (lane.owner === owner && !lane.flush && lanes.get(key) === lane) lanes.delete(key); }).catch(() => {});
      return finished;
    },
    checkpoint: async () => { await flush(); assert(hydrated && status() === 'ready', 'draft_checkpoint_unavailable'); return storedRevision; },
    revision: () => revision, draftRevision: () => versions.draft + versions.references,
    matchesDocument: (text: string, refs: readonly NativeReference[] = []) => untracked(draft) === text && sameReferences(untracked(references), refs),
    matches: (text: string, files: Attachment[], refs: readonly NativeReference[] = []) => untracked(draft) === text && sameFiles(untracked(attachments), files) && sameReferences(untracked(references), refs),
  };
}
