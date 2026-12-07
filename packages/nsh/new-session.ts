import { effect, signal, untracked } from 'nsh';
import { buildSessionWorkspaceMetadataPatch, buildWorkspacePromptContext, getWorkspacePrimaryPath, isBlankWorkspace, isMultiPathWorkspace, isWorkspaceId, readSessionWorkspaceId } from '../ui/src/lib/workspacePaths';
import { compileNativePrompt, magicCommand } from './composer';
import { referenceRoute, sameReferenceScope, validateNativeReferences, type ReferenceScope, type ScopedReferenceDocument } from './composer-references';
import { draftStorage } from './draft-storage';
import { draftKey, openDraft, sameAttachment } from './drafts';
import { createScopeLane } from './kit/scope';
import { createStore } from './kit/store';
import { activeFrom, id, inboxFrom, nameOf, record, rowsFrom, slashCommand, text, unwrap, type Attachment, type ChatTarget, type Project, type Row, type Submission } from './model';
import type { PageOperation } from './page-operations';
import type { RemoteProjectDraftTarget } from './projects-remote-catalog';
import { native, query, sessionDraftHost, sessionPath } from './runtime';
import { app, captureHostRequest, epoch, isCurrentHostScope, type createChat, type SendOptions } from './state';

export type NativeNewSessionSelection = { model?: { providerID: string; id: string; variant?: string }; agent?: string };
type Receipt = { version: 1; revision: number; selection: NativeNewSessionSelection; workspaceId?: string; workspaceContext?: string; admission?: 'preparing' | 'unknown' | 'acknowledged'; configuration?: { model?: 'unknown' | 'acknowledged'; agent?: 'unknown' | 'acknowledged' } } & (
  | { phase: 'draft'; createRejected?: true } | { phase: 'creating'; inputID: string } | { phase: 'created' | 'installed'; inputID: string; target: ChatTarget }
);
type Lane = { tail: Promise<unknown>; owner: number; submission?: Promise<void> };
type DraftLocation = { project?: Project; directory?: string; remote?: RemoteProjectDraftTarget };
const lanes = new Map<string, Lane>();
let nextOwner = 0;
const localTarget = (directory: string, workspaceId: string | undefined): ChatTarget => ({ kind: 'session', id: workspaceId ? `new-session-draft:${workspaceId}` : 'new-session-draft', title: '', directory });
const receiptKey = (hostID: string, directory: string, workspaceId: string | undefined) => `nsh:new-session:v1:${encodeURIComponent(JSON.stringify(workspaceId ? [hostID, directory, workspaceId] : [hostID, directory]))}`;
const refSignature = (doc: ScopedReferenceDocument | undefined) => doc && JSON.stringify([doc.text, doc.scope.host, doc.scope.draft, doc.scope.directory, doc.references.map(r => [r.kind, r.value, r.label, r.display, r.start, r.end, r.directory, r.description])]);

function newSessionScope(options: DraftLocation) {
  const connection = app.connection();
  if (!connection) throw new Error('new-session-no-host');
  const remote = options.remote?.remote, folderId = options.remote?.folderId, source = options.remote?.project ?? options.project;
  const hostID = remote ? sessionDraftHost(connection, connection.id, remote) : connection.id, directory = options.directory ?? options.remote?.directory ?? getWorkspacePrimaryPath(source);
  const project: Project = source ? { ...source, ...(source.paths ? { paths: [...source.paths] } : {}) } : { id: '', name: nameOf(directory), path: directory };
  const workspaceId = project.id.trim() || undefined;
  const context = folderId ? JSON.stringify([project.id, folderId]) : (isWorkspaceId(project.id) || isMultiPathWorkspace(project) || isBlankWorkspace(project) ? workspaceId : undefined);
  return { connection, hostID, project, directory, workspaceId, folderId, context, key: receiptKey(hostID, directory, context) };
}
export const pendingNativeNewSession = (options: DraftLocation): Promise<void> | undefined => lanes.get(newSessionScope(options).key)?.submission;

function selectionFrom(value: unknown): NativeNewSessionSelection {
  const row = record(value), model = record(row.model);
  if ((row.agent !== undefined && (typeof row.agent !== 'string' || !row.agent)) || (row.model !== undefined && (!text(model.providerID) || !text(model.id) || (model.variant !== undefined && typeof model.variant !== 'string')))) throw new Error('new-session-invalid-selection');
  return { ...(row.agent ? { agent: text(row.agent) } : {}), ...(row.model !== undefined ? { model: { providerID: text(model.providerID), id: text(model.id), ...(model.variant !== undefined ? { variant: text(model.variant) } : {}) } } : {}) };
}
function receiptFrom(raw: string | null, directory: string, remoteProject?: RemoteProjectDraftTarget): Receipt {
  if (raw === null) return { version: 1, revision: 0, phase: 'draft', selection: {} };
  const row = record(JSON.parse(raw)), configuration = record(row.configuration), invalid = (): never => { throw new Error('new-session-invalid-receipt'); };
  if (row.version !== 1 || !Number.isSafeInteger(row.revision) || Number(row.revision) < 0) invalid();
  if ((row.workspaceId !== undefined && (typeof row.workspaceId !== 'string' || !row.workspaceId.trim())) || (row.workspaceContext !== undefined && (typeof row.workspaceContext !== 'string' || !row.workspaceContext || !row.workspaceId))) invalid();
  if (row.admission !== undefined && !['preparing', 'unknown', 'acknowledged'].includes(String(row.admission))) invalid();
  if (row.configuration !== undefined && (!row.configuration || typeof row.configuration !== 'object' || Array.isArray(row.configuration) || Object.keys(configuration).some(k => k !== 'model' && k !== 'agent') || Object.values(configuration).some(v => v !== 'unknown' && v !== 'acknowledged'))) invalid();
  const base = { version: 1 as const, revision: Number(row.revision), selection: selectionFrom(row.selection), ...(typeof row.workspaceId === 'string' ? { workspaceId: row.workspaceId } : {}), ...(typeof row.workspaceContext === 'string' ? { workspaceContext: row.workspaceContext } : {}), ...(row.admission ? { admission: row.admission as Receipt['admission'] } : {}), ...(row.configuration !== undefined ? { configuration: configuration as Receipt['configuration'] } : {}) };
  if (row.phase === 'draft') return { ...base, phase: 'draft', ...(row.createRejected === true ? { createRejected: true } : {}) };
  if (!text(row.inputID)) invalid();
  if (row.phase === 'creating') return { ...base, phase: 'creating', inputID: text(row.inputID) };
  const target = record(row.target);
  if ((row.phase !== 'created' && row.phase !== 'installed') || target.kind !== 'session' || !text(target.id) || target.directory !== directory || typeof target.title !== 'string') invalid();
  return { ...base, phase: row.phase as 'created' | 'installed', inputID: text(row.inputID), target: { kind: 'session', id: text(target.id), title: target.title as string, directory, ...(remoteProject ? { remote: remoteProject.remote, remoteProject } : {}) } };
}
function relocate(document: ScopedReferenceDocument, scope: ReferenceScope): ScopedReferenceDocument {
  validateNativeReferences(document);
  if (document.scope.host !== scope.host || document.scope.directory !== scope.directory || document.references.some(ref => ref.scope && !sameReferenceScope(ref.scope, document.scope))) throw new Error('native-reference-scope-mismatch');
  return { text: document.text, scope: { ...scope }, references: document.references.map(ref => ({ ...ref, ...(ref.scope ? { scope: { ...scope } } : {}) })) };
}

export type NativeNewSessionHandoff = { target: ChatTarget; hostID: string; generation: number; inputID: string; workspaceContext?: string };
type NativeChat = ReturnType<typeof createChat>;

/** Only consumes an already installed stable-ID submission; never recreates it or POSTs a prompt itself. */
export async function sendNewSessionHandoff(chat: NativeChat, handoff: NativeNewSessionHandoff, options: SendOptions = {}, send?: ReturnType<typeof captureHostRequest>, authority?: { operation: PageOperation; source: { ownedScope: () => boolean; hostID: string; generation: number }; reconcileOnly: boolean; continueAfterNavigation?: boolean }) {
  const request = send ?? captureHostRequest();
  await chat.draftReady;
  const current = () => (authority?.continueAfterNavigation || chat.active()) && (authority
    ? authority.source.ownedScope() && authority.source.hostID === handoff.hostID && authority.source.generation === handoff.generation && authority.operation.current() && chat.messageScope.hostID === handoff.hostID && chat.messageScope.generation === authority.operation.generation
    : isCurrentHostScope(handoff.generation, handoff.hostID));
  if (!current()) return false;
  if (handoff.target.kind !== 'session' || chat.referenceScope.draft !== draftKey(handoff.hostID, handoff.target) || chat.referenceScope.directory !== handoff.target.directory) throw new Error('new-session-handoff-scope-mismatch');
  if (chat.pendingSend() && chat.pendingSend()!.id !== handoff.inputID) throw new Error('new-session-handoff-input-mismatch');
  // Share createChat's startup recovery flight. It may have admitted/cleared the
  // durable input before this navigation callback gets its first turn.
  if (await chat.recoverPendingSend()) return current();
  if (!current()) return false;
  let pending = chat.pendingSend();
  if (pending && pending.id !== handoff.inputID) throw new Error('new-session-handoff-input-mismatch');
  // An absent receipt may already be admitted or definitively rejected. Reinstalling
  // here would turn a remount into a duplicate command or prompt.
  if (!pending || pending.uncertain || authority?.reconcileOnly) {
    if (!request) throw new Error('new-session-request-owner-required');
    // A missing local receipt alone is never success. Confirm the exact stable
    // ID from authority, without reinstalling a prompt or replaying a command.
    const plain = !pending?.command && pending?.inputMode !== 'shell', q = query(handoff.target.directory);
    try { const inbox = inboxFrom(await request(`${sessionPath(handoff.target.id, 'inbox')}?${q}`)); if (!current()) return false; if (inbox.some(item => item.id === handoff.inputID)) return plain; } catch { if (!current()) return false; }
    try { const value = record(unwrap(await request(`${sessionPath(handoff.target.id, `message/${encodeURIComponent(handoff.inputID)}`)}?${q}`))); return current() && plain && (record(value.info).id ?? value.id) === handoff.inputID; }
    catch (failure) { if (record(failure).status === 404 || !current()) return false; throw failure; }
  }
  const persistPending = async (next: Submission) => { pending = next; chat.pendingSend.set(next); await chat.flushDraft(); return current() && chat.pendingSend() === next; };
  if (pending.command?.name.toLowerCase() === 'compact' && pending.inputMode !== 'shell' && !pending.references?.references.length) {
    // Web's no-session /compact misses the local handler. After the ordinary
    // draft is materialized, routeMessage resolves a Host command or plain prompt.
    const original = pending;
    const [payload, skillPayload] = await Promise.all([request(`/api/command?location%5Bdirectory%5D=${encodeURIComponent(handoff.target.directory)}`), request(referenceRoute('skill', handoff.target.directory, ''))]);
    if (!current() || chat.pendingSend() !== original) return false;
    const commands = Array.isArray(payload) ? payload : record(payload).data, skills = Array.isArray(skillPayload) ? skillPayload : record(skillPayload).data;
    if (!Array.isArray(commands) || !Array.isArray(skills)) throw new Error('Invalid command catalog');
    const skill = skills.map(record).find(item => text(item.name).toLowerCase() === 'compact'), registered = commands.map(record).find(item => text(item.name).toLowerCase() === 'compact');
    if (skill && !text(skill.id)) throw new Error('Invalid skill catalog');
    if (skill || !registered || registered.isBuiltIn === false) {
      const { command, ...prompt } = original, suffix = command?.text ? ` ${command.text}` : '';
      const compiledText = skill ? `[skill:${text(skill.id)}]${suffix}` : registered ? `[command:${text(registered.reference) || text(registered.name)}]${suffix}` : original.preparedText ?? original.text;
      if (!(await persistPending({ ...prompt, compiled: { text: compiledText, ...(skill ? { skills: [{ id: text(skill.id) }] } : {}) } }))) return false;
    }
  }
  const workspaceContext = pending.inputMode !== 'shell' && !pending.command ? handoff.workspaceContext : undefined;
  const withContext = (compiled: NonNullable<Submission['compiled']>) => ({ ...compiled, text: [compiled.text, workspaceContext].filter(Boolean).join('\n\n') });
  if (workspaceContext && pending.compiled && !pending.compiled.text.endsWith(workspaceContext) && !(await persistPending({ ...pending, compiled: withContext(pending.compiled) }))) return false;
  const compile = options.prepare ?? (pending.inputMode !== 'shell' && (workspaceContext || magicCommand(pending.text) || pending.references?.references.length) ? (input: Parameters<typeof compileNativePrompt>[0]) => { if (!request) throw new Error('new-session-request-owner-required'); return compileNativePrompt(input, request); } : undefined);
  const prepare: SendOptions['prepare'] = workspaceContext && compile ? async input => withContext(await compile(input)) : compile;
  return (await chat.retrySend({ ...options, ...(prepare ? { prepare } : {}) })) === true && current();
}

/** Headless draft owner. Opening/typing/selecting never creates a remote session. */
export function openNativeNewSession(options: DraftLocation & { sessionMetadata?: Row; active: () => boolean; operation?: () => PageOperation | null; deviceChatPreferences?: () => { persistChatDraft: boolean; allowPromptingSubagentSessions?: boolean } | null }) {
  const remoteProject = options.remote, remote = remoteProject?.remote, scopeLane = createScopeLane({ remote });
  const { connection, hostID, project, directory, workspaceId, folderId, context, key } = newSessionScope(options);
  const connectionID = connection.id, generation = epoch(), draftOptions = options.deviceChatPreferences ? { persistChatDraft: () => options.deviceChatPreferences!()?.persistChatDraft ?? null } : {};
  const [state, setState] = createStore({ operation: null as PageOperation | null, receipt: { version: 1, revision: 0, phase: 'draft', selection: {} } as Receipt, status: 'loading' as 'loading' | 'ready' | 'error', error: '', submitting: false, knownCreated: null as ChatTarget | null });
  const durable = openDraft(hostID, localTarget(directory, context), { ...draftOptions, discardLocalAttachment: async uri => { const l = state.operation(); if (l?.current() && l.scope) await native('runtime.discardStagedAttachment', { uri, expectedHost: l.scope }); } });
  const owner = ++nextOwner, lane: Lane = lanes.get(key) ?? { tail: Promise.resolve(), owner };
  lane.owner = owner; lanes.set(key, lane);
  let alive = true, hydrated = false, snapshotRevision = 0, restoredRemote = false, retired = false, externalOperation = false, admissionWriteUnknown = false;
  let submitFlight: Promise<NativeNewSessionHandoff | null> | undefined, selectionFlight: Promise<void> | undefined, submitOperation: PageOperation | null = null, firstOperation: PageOperation | null = null;

  const ownsJournal = () => alive && lane.owner === owner;
  const ownedScope = () => { const next = app.connection(); if (next?.id !== connection.id || next?.url !== connection.url || next?.authorizationID !== connection.authorizationID) retired = true; return ownsJournal() && !retired; };
  const current = () => ownedScope() && state.operation()?.current() === true && options.active();
  const assignOperation = (next: PageOperation | null) => { if (!ownedScope() || (next && (!next.current() || (next.scope?.hostID && next.scope.hostID !== connectionID)))) { setState('operation', null); return false; } if (state.operation() !== next) setState('operation', next); return true; };
  const replaceOperation = (next: PageOperation | null) => { externalOperation = true; return assignOperation(next); };
  effect(() => { app.connection(); const next = options.operation ? options.operation() : scopeLane.lane(); untracked(() => { ownedScope(); if (!externalOperation) assignOperation(next); }); });

  function captureOperation(requireActive = true) {
    const assigned = state.operation(), valid = () => ownedScope() && state.operation() === assigned && assigned?.current() === true && (!requireActive || options.active());
    if (!assigned || !valid()) throw new Error('new-session-scope-changed');
    return Object.freeze({ ...assigned, current: valid, request: async (path: string, method = 'GET', body?: unknown) => { if (!valid()) throw new Error('new-session-scope-changed'); try { return await assigned.request(path, method, body); } catch (f) { if (!valid()) throw new Error('new-session-scope-changed'); throw f; } } });
  }
  const assertCurrent = (captured: Pick<PageOperation, 'current'>) => { if (!captured.current()) throw new Error('new-session-scope-changed'); };
  const enqueue = <T>(work: () => Promise<T>) => { const flight = lane.tail.catch(() => {}).then(work); lane.tail = flight; return flight; };
  const restore = () => enqueue(async () => {
    try { const saved = receiptFrom(await draftStorage.getItem(key), directory, remoteProject); if (!hydrated) restoredRemote = saved.phase !== 'draft'; hydrated = true; setState({ receipt: saved, status: 'ready', error: '' }); }
    catch (failure) { setState({ status: 'error', error: 'new-session-restore-failed' }); throw failure; }
  });
  let restoration = Promise.all([durable.ready, restore()]).then(() => { const p = durable.pendingSend(), s = state.receipt(); if (s.phase === 'draft' && s.createRejected && p && !durable.draft() && !durable.draftRevision()) durable.setDocument(p.references ?? { text: p.text, references: [], scope: durable.scope }); });
  const ready = restoration; void ready.catch(() => {});

  const write = (next: Receipt, captured: Pick<PageOperation, 'current'>, allowRetired = false) => enqueue(async () => {
    if (!hydrated) throw new Error('new-session-not-restored');
    if (!(allowRetired ? lane.owner === owner : ownsJournal())) throw new Error('new-session-source-retired');
    if (!allowRetired) assertCurrent(captured);
    const stored = receiptFrom(await draftStorage.getItem(key), directory, remoteProject);
    if (!allowRetired) assertCurrent(captured);
    if (stored.revision !== next.revision) throw new Error('new-session-receipt-conflict');
    const saved: Receipt = { ...next, revision: stored.revision + 1 };
    await draftStorage.setItem(key, JSON.stringify(saved));
    setState('receipt', saved); return saved;
  });
  const assertInstalledHandoff = (value: Receipt, handoff: NativeNewSessionHandoff) => {
    if (value.phase !== 'installed' || value.inputID !== handoff.inputID || value.target.id !== handoff.target.id || handoff.target.kind !== 'session' || handoff.target.directory !== directory || handoff.hostID !== hostID || handoff.generation !== generation) throw new Error('new-session-handoff-input-mismatch');
    return value;
  };
  const resetToDraft = async (value: Receipt, captured: Pick<PageOperation, 'current'>) => { await write({ version: 1, revision: value.revision, phase: 'draft', selection: value.selection }, captured); setState({ knownCreated: null, status: 'ready', error: '' }); };

  /** A pick closes its picker before the write lands; submit waits for it so the first send never uses a stale selection. */
  function select(selection: NativeNewSessionSelection) {
    const flight = (async () => { const cap = captureOperation(); await restoration; assertCurrent(cap); if (state.receipt().phase !== 'draft' || state.submitting()) throw new Error('new-session-selection-frozen'); await write({ ...state.receipt(), selection: selectionFrom(selection) }, cap); })();
    selectionFlight = flight; const settle = () => { if (selectionFlight === flight) selectionFlight = undefined; }; flight.then(settle, settle); return flight;
  }
  const setDraftText = (value: string) => { if (!current()) return false; durable.setDraftText(value); return true; };
  const setAttachments = (value: Attachment[]) => { if (!current()) return false; durable.attachments.set(value.map(file => ({ ...file }))); return true; };
  const insertReference = (...args: Parameters<typeof durable.insertReference>) => { if (!current()) return false; durable.insertReference(...args); return true; };
  /** The server reports an unset variant as "default"; both mean the model's default effort. */
  const variantOf = (value: unknown) => { const v = text(value); return v === 'default' ? '' : v; };

  async function configure(target: ChatTarget, selection: NativeNewSessionSelection, captured: PageOperation, readOnly: boolean) {
    const apply = async (field: 'model' | 'agent', path: string, body: unknown) => {
      if (readOnly || state.receipt().configuration?.[field]) return;
      assertCurrent(captured);
      await write({ ...state.receipt(), configuration: { ...state.receipt().configuration, [field]: 'unknown' } }, captured);
      await captured.request(path, 'POST', body);
      await write({ ...state.receipt(), configuration: { ...state.receipt().configuration, [field]: 'acknowledged' } }, captured);
    };
    // A newly created session is idle. Apply the captured selection once, before
    // handing ownership to Chat; retries of an installed inbox never reapply it.
    if (selection.model) { const { providerID, id, variant } = selection.model; await apply('model', `${sessionPath(target.id, 'model')}?${query(directory)}`, { model: { providerID, id, ...(variant ? { variant } : {}) } }); }
    if (selection.agent) await apply('agent', `${sessionPath(target.id, 'agent')}?${query(directory)}`, { agent: selection.agent });
    assertCurrent(captured);
    if (!selection.model && !selection.agent) return;
    const authority = record(unwrap(await captured.request(`/api/session/${encodeURIComponent(target.id)}?${query(directory)}`)));
    assertCurrent(captured);
    const model = record(authority.model);
    if (authority.id !== target.id || (selection.agent && authority.agent !== selection.agent) || (selection.model && (model.id !== selection.model.id || model.providerID !== selection.model.providerID || variantOf(model.variant) !== variantOf(selection.model.variant)))) throw new Error('new-session-selection-not-confirmed');
  }
  async function assignRemoteFolder(sessionID: string, captured: PageOperation) {
    const snapshot = record(await captured.request('/api/session-folders')), foldersMap = record(snapshot.foldersMap), folders = foldersMap[directory];
    if (!Array.isArray(folders) || !Array.isArray(snapshot.collapsedFolderIds)) throw new Error('Invalid remote session folders');
    const destination = folders.find(folder => folder.id === folderId);
    if (!destination) throw new Error('Remote target folder no longer exists');
    if (Array.isArray(destination.sessionIds) && destination.sessionIds.includes(sessionID)) return;
    const next = folders.map(folder => ({ ...folder, sessionIds: [...(Array.isArray(folder.sessionIds) ? folder.sessionIds.filter((i: unknown) => i !== sessionID) : []), ...(folder.id === folderId ? [sessionID] : [])] }));
    await captured.request('/api/session-folders', 'POST', { ...snapshot, foldersMap: { ...foldersMap, [directory]: next }, updatedAt: Date.now() });
    assertCurrent(captured);
  }

  function submit(sendOptions: Pick<SendOptions, 'inputMode'> & { presetText?: string; onPreview?: (submission: Pick<Submission, 'id' | 'text' | 'files'>) => void } = {}, acceptedOperation?: PageOperation): Promise<NativeNewSessionHandoff | null> {
    if (submitFlight) return submitFlight;
    let captured: ReturnType<typeof captureOperation>;
    try { captured = captureOperation(); } catch (failure) { return Promise.reject(failure); }
    const assigned = state.operation()!;
    if (acceptedOperation) {
      if (!acceptedOperation.current() || acceptedOperation.generation !== assigned.generation) return Promise.reject(new Error('new-session-scope-changed'));
      captured = { ...acceptedOperation, current: () => ownedScope() && acceptedOperation.current() };
    }
    firstOperation ??= assigned; submitOperation = assigned;
    const flight = (async () => {
      setState({ submitting: true, error: '' });
      try {
        if (!hydrated || durable.status() !== 'ready') await restoration;
        if (selectionFlight) await selectionFlight.catch(() => {});
        assertCurrent(captured);
        if (!directory) throw new Error('new-session-directory-required');
        let value = state.receipt();
        if (value.phase === 'draft') { firstOperation = assigned; restoredRemote = false; }
        const readOnly = value.phase !== 'draft' && (firstOperation !== assigned || restoredRemote);
        if (value.phase === 'draft') {
          if (!durable.pendingSend() && !durable.draft().trim() && !durable.attachments().length) return null;
          if (durable.queueEdit()) throw new Error('new-session-queue-edit-blocked');
          let submission = durable.pendingSend();
          if (value.createRejected && submission && !durable.matches(submission.text, submission.files, submission.references?.references)) submission = null;
          if (!submission) {
            const doc = untracked(durable.document), mode = sendOptions.inputMode ?? 'normal';
            if (mode === 'shell' && (doc.references.length || durable.attachments().length)) throw new Error('new-session-shell-references-unsupported');
            snapshotRevision = durable.draftRevision();
            const command = mode !== 'shell' && !doc.references.length && !magicCommand(doc.text) ? slashCommand((sendOptions.presetText ?? doc.text).replace(/^(\s*)\/\u2003/, '$1/')) : undefined;
            submission = { id: id(), text: doc.text, files: durable.attachments().map(f => ({ ...f })), delivery: 'steer', uncertain: false, inputMode: mode, references: relocate(doc, durable.scope), ...(sendOptions.presetText !== undefined ? { preparedText: sendOptions.presetText } : {}), ...(command ? { command } : {}) };
            durable.pendingSend.set(submission);
          }
          if (submission.inputMode !== 'shell' && !submission.command && (submission.text.trim() || submission.preparedText?.trim() || submission.files.length)) {
            try { sendOptions.onPreview?.({ id: submission.id, text: submission.text || submission.preparedText || '', files: submission.files }); } catch { /* The draft receipt owns submission. */ }
          }
          // Persist exact text/sidecars/files before the create write-ahead record.
          await durable.flush(); assertCurrent(captured);
          const workspacePatch = buildSessionWorkspaceMetadataPatch(workspaceId), metadata = workspacePatch ? { ...options.sessionMetadata, yuri: { ...record(options.sessionMetadata?.yuri), ...record(workspacePatch.yuri) } } : options.sessionMetadata;
          const expectedWorkspaceId = readSessionWorkspaceId({ metadata }), workspaceContext = workspaceId ? buildWorkspacePromptContext({ ...project, label: project.name }, directory) : null;
          value = await write({ version: 1, revision: value.revision, selection: value.selection, phase: 'creating', inputID: submission.id, ...(expectedWorkspaceId ? { workspaceId: expectedWorkspaceId } : {}), ...(workspaceContext ? { workspaceContext } : {}) }, captured);
          assertCurrent(captured); setState('knownCreated', null);
          let response: Row;
          try { response = record(unwrap(await captured.request('/api/session', 'POST', { location: { directory }, ...(metadata ? { metadata } : {}) }))); }
          catch (failure) { const status = record(failure).status; if ((status === 400 || status === 422) && captured.current()) await write({ version: 1, revision: value.revision, phase: 'draft', createRejected: true, selection: value.selection }, captured); throw failure; }
          if (!text(response.id)) throw new Error('Server returned no session ID');
          const created: ChatTarget = { kind: 'session', id: text(response.id), title: text(response.title) || project.name, directory, ...(remoteProject ? { remote, remoteProject: { ...remoteProject, folderId: undefined } } : {}) };
          setState('knownCreated', created);
          // Retain a known target even if this page was closed during creation.
          value = await write({ ...value, phase: 'created', inputID: submission.id, target: created }, captured, true);
        } else if (value.phase === 'creating') {
          // Session.create has no caller idempotency key. Unknown is not permission
          // to create again, even after process restart or a repeated plus press.
          const created = state.knownCreated();
          if (!created) throw new Error('new-session-create-outcome-unknown');
          value = await write({ ...value, phase: 'created', target: created }, captured);
        }
        assertCurrent(captured);
        if (value.phase !== 'created' && value.phase !== 'installed') throw new Error('new-session-invalid-receipt');
        if (value.phase === 'created') {
          const submission = durable.pendingSend();
          if (!submission || submission.id !== value.inputID || !submission.references) throw new Error('new-session-snapshot-missing');
          await configure(value.target, value.selection, captured, readOnly); assertCurrent(captured);
          if (folderId) await assignRemoteFolder(value.target.id, captured);
          const destination = openDraft(hostID, value.target, draftOptions);
          try {
            await destination.ready; assertCurrent(captured);
            const references = relocate(submission.references, destination.scope), transferred: Submission = { ...submission, files: submission.files.map(f => ({ ...f })), references }, pending = destination.pendingSend();
            // Resume a crash/write failure between destination flush and the
            // installed receipt without overwriting an unrelated destination.
            const staged = pending?.id === value.inputID && pending.text === transferred.text && pending.delivery === transferred.delivery && pending.inputMode === transferred.inputMode && pending.command?.name === transferred.command?.name && pending.command?.text === transferred.command?.text && pending.files.length === transferred.files.length && pending.files.every((f, i) => sameAttachment(f, transferred.files[i])) && refSignature(pending.references) === refSignature(references) && !destination.queueEdit();
            if (!staged) { if (destination.pendingSend() || destination.queueEdit() || destination.draft() || destination.attachments().length) throw new Error('new-session-destination-not-empty'); destination.setDocument(references); destination.attachments.set(transferred.files); destination.pendingSend.set(transferred); }
            await destination.flush(); assertCurrent(captured);
            value = await write({ ...state.receipt(), phase: 'installed', target: value.target, inputID: value.inputID }, captured);
          } finally { await destination.close(); }
        }
        assertCurrent(captured);
        if (value.phase !== 'installed') throw new Error('new-session-invalid-receipt');
        setState('status', 'ready');
        return { target: { ...value.target }, hostID, generation, inputID: value.inputID, ...(value.workspaceContext ? { workspaceContext: value.workspaceContext } : {}) };
      } catch (failure) { if (captured.current()) setState({ status: 'error', error: failure instanceof Error ? failure.message : 'new-session-submit-failed' }); throw failure; }
      finally { if (submitOperation === assigned) setState('submitting', false); }
    })();
    submitFlight = flight;
    void flight.finally(() => { if (submitFlight === flight) submitFlight = undefined; if (!alive && lane.owner === owner) lanes.delete(key); }).catch(() => {});
    return flight;
  }

  /** Call only after Chat confirms admission. Later edits remain a separate draft. */
  async function complete(handoff: NativeNewSessionHandoff) {
    const cap = captureOperation(false); await restoration; assertCurrent(cap);
    const value = assertInstalledHandoff(state.receipt(), handoff), captured = durable.pendingSend();
    if (captured) {
      if (durable.draftRevision() === snapshotRevision && durable.matchesDocument(captured.text, captured.references?.references)) durable.setDocument({ text: '', references: [], scope: durable.scope });
      durable.attachments.set(durable.attachments().filter(file => !captured.files.some(sent => sameAttachment(file, sent))));
    }
    durable.pendingSend.set(null); await durable.flush(); assertCurrent(cap);
    await resetToDraft(value, cap);
  }
  /** Explicit page-level recovery for an `installed` receipt whose handoff never reached `complete`
   *  (app killed, Chat never confirmed). Resets to draft keeping the selection and returns the
   *  unconfirmed text to the composer so nothing is lost. Never runs implicitly on open. */
  async function discardStale() {
    const cap = captureOperation(false); await restoration; assertCurrent(cap);
    const value = state.receipt();
    if (value.phase !== 'installed' || state.submitting()) return false;
    const pending = durable.pendingSend();
    if (pending) { if (!durable.draft().trim() && !durable.attachments().length) { durable.setDocument({ text: pending.text, references: [], scope: durable.scope }); durable.attachments.set(pending.files.map(f => ({ ...f }))); } durable.pendingSend.set(null); await durable.flush(); assertCurrent(cap); }
    await resetToDraft(value, cap); return true;
  }
  async function retryStorage() { restoration = Promise.all([durable.retry(), !hydrated ? restore() : Promise.resolve()]).then(() => {}); await restoration; setState({ status: 'ready', error: '' }); }

  /** Explicit recovery only: a user-selected, authoritative empty idle session. */
  async function recoverCreatedSession(sessionID: string) {
    const cap = captureOperation(), req = cap.request; await restoration; assertCurrent(cap);
    const value = state.receipt(), selectedID = sessionID.trim();
    if (value.phase !== 'creating' || state.submitting()) throw new Error('new-session-recovery-not-available');
    if (!selectedID) throw new Error('new-session-recovery-id-required');
    const q = query(directory), [session, messages, inbox, active] = await Promise.all([req(`/api/session/${encodeURIComponent(selectedID)}?${q}`), req(`${sessionPath(selectedID, 'message')}?${q}&limit=1`), req(`${sessionPath(selectedID, 'inbox')}?${q}`), req('/api/session/active')]);
    assertCurrent(cap);
    const authority = record(unwrap(session));
    if (authority.id !== selectedID || (text(record(authority.location).directory) || text(authority.directory)) !== directory || (value.workspaceId && readSessionWorkspaceId(authority) !== value.workspaceId)) throw new Error('new-session-recovery-directory-mismatch');
    if (rowsFrom(messages).length || rowsFrom(inbox).length || activeFrom(active, selectedID)) throw new Error('new-session-recovery-not-empty');
    const target: ChatTarget = { kind: 'session', id: selectedID, title: text(authority.title) || project.name, directory, ...(remoteProject ? { remote, remoteProject } : {}) };
    setState('knownCreated', target); await write({ ...value, phase: 'created', target }, cap); setState({ status: 'ready', error: '' });
  }
  async function close() { alive = false; await submitFlight?.catch(() => {}); await durable.close(); if (lane.owner === owner && !submitFlight) lanes.delete(key); }
  async function noteAdmission(handoff: NativeNewSessionHandoff, phase: 'preparing' | 'unknown' | 'acknowledged', captured: PageOperation) {
    await restoration; assertCurrent(captured);
    if (admissionWriteUnknown) throw new Error('new-session-admission-storage-unknown');
    const value = assertInstalledHandoff(state.receipt(), handoff);
    if (value.admission === 'acknowledged' || value.admission === phase) return;
    try { await write({ ...value, admission: phase }, captured); } catch (f) { if (captured.current()) admissionWriteUnknown = true; throw f; }
  }
  const retainSubmission = () => { let resolve!: () => void; const done = new Promise<void>(finish => { resolve = finish; }); lane.submission = done; return () => { if (lane.submission === done) lane.submission = undefined; resolve(); }; };

  return {
    directory, hostID, generation, project: { ...project }, remoteProject, durable, ready, status: state.status, error: state.error, submitting: state.submitting, operation: state.operation,
    current, replaceOperation, captureOperation, ownedScope, noteAdmission, retainSubmission,
    admission: () => (admissionWriteUnknown ? 'unknown' as const : state.receipt().admission), selection: () => selectionFrom(state.receipt().selection), phase: () => state.receipt().phase,
    target: () => { const v = state.receipt(); return v.phase === 'created' || v.phase === 'installed' ? { ...v.target } : null; },
    creationUnknown: () => state.receipt().phase === 'creating' && !state.knownCreated(),
    inputID: () => { const v = state.receipt(); return v.phase === 'draft' ? durable.pendingSend()?.id : v.inputID; },
    setDraftText, setAttachments, insertReference, select, submit, complete, discardStale, retryStorage, recoverCreatedSession, close,
  };
}

export type NativeNewSessionOwner = ReturnType<typeof openNativeNewSession>;
export type NativeNewSessionPageHandoff = { receipt: NativeNewSessionHandoff; owner: NativeNewSessionOwner; release: () => Promise<void>; released: () => boolean };

/** Page cleanup and navigation handoff have separate, explicit ownership. */
export function createNativeNewSessionOwnership(options: Parameters<typeof openNativeNewSession>[0]) {
  const transferred = signal(false), released = signal(false);
  let attached = true, releaseFlight: Promise<void> | undefined, handoff: NativeNewSessionPageHandoff | undefined, submission: Promise<unknown> | undefined, finishSubmission: (() => void) | undefined;
  const owner = openNativeNewSession({ ...options, active: () => attached && !transferred() && options.active() });
  function submit(work: () => Promise<unknown>) {
    if (submission) return submission;
    finishSubmission = owner.retainSubmission();
    const pending = work(); submission = pending;
    void pending.finally(() => { submission = undefined; if (attached && !transferred()) finishSubmission?.(); }).catch(() => {});
    return pending;
  }
  const release = () => (releaseFlight ??= owner.close().finally(() => { finishSubmission?.(); released.set(true); }));
  function transfer(receipt: NativeNewSessionHandoff, acceptedOperation?: PageOperation): NativeNewSessionPageHandoff {
    if (handoff) { if (handoff.receipt.inputID !== receipt.inputID || released()) throw new Error('new-session-handoff-input-mismatch'); return handoff; }
    const authorized = owner.current() || (!!submission && owner.ownedScope() && acceptedOperation?.current() === true);
    if (!authorized || owner.phase() !== 'installed' || owner.inputID() !== receipt.inputID || owner.hostID !== receipt.hostID || owner.generation !== receipt.generation || owner.target()?.id !== receipt.target.id || owner.directory !== receipt.target.directory) throw new Error('new-session-handoff-scope-mismatch');
    transferred.set(true); return (handoff = { receipt, owner, release, released });
  }
  const reclaim = (value: NativeNewSessionPageHandoff) => { if (!attached || handoff !== value || released()) return false; handoff = undefined; transferred.set(false); return true; };
  const disposePage = async () => { attached = false; await submission?.catch(() => {}); if (!transferred()) await release(); };
  return { owner, submit, transfer, reclaim, disposePage, transferred, released, handoff: () => handoff };
}
