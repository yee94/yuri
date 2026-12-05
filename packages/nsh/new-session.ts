import { effect, signal, untracked } from 'nsh';
import { draftStorage } from './draft-storage';
import { buildSessionWorkspaceMetadataPatch, buildWorkspacePromptContext, getWorkspacePrimaryPath, isBlankWorkspace, isMultiPathWorkspace, isWorkspaceId, readSessionWorkspaceId } from '../ui/src/lib/workspacePaths';
import { openDraft, draftKey, sameAttachment } from './drafts';
import { compileNativePrompt, magicCommand } from './composer';
import { referenceRoute, sameReferenceScope, validateNativeReferences, type ReferenceScope, type ScopedReferenceDocument } from './composer-references';
import { app, captureHostRequest, epoch, isCurrentHostScope, type createChat, type SendOptions } from './state';
import { createPageOperations, type PageOperation } from './page-operations';
import { native, query, sessionDraftHost, sessionPath } from './runtime';
import type { RemoteProjectDraftTarget } from './projects-remote-catalog';
import { activeFrom, id, inboxFrom, nameOf, record, rowsFrom, slashCommand, text, unwrap, type Attachment, type ChatTarget, type Project, type Row, type Submission } from './model';

export type NativeNewSessionSelection = { model?: { providerID: string; id: string; variant?: string }; agent?: string };
type Receipt = { version: 1; revision: number; selection: NativeNewSessionSelection; workspaceId?: string; workspaceContext?: string; admission?: 'preparing' | 'unknown' | 'acknowledged'; configuration?: { model?: 'unknown' | 'acknowledged'; agent?: 'unknown' | 'acknowledged' } } & (
  | { phase: 'draft'; createRejected?: true }
  | { phase: 'creating'; inputID: string }
  | { phase: 'created' | 'installed'; inputID: string; target: ChatTarget }
);
type Lane = { tail: Promise<unknown>; owner: number; submission?: Promise<void> };
const lanes = new Map<string, Lane>();
let nextOwner = 0;
const localTarget = (directory: string, workspaceId: string | undefined): ChatTarget => ({ kind: 'session', id: workspaceId ? `new-session-draft:${workspaceId}` : 'new-session-draft', title: '', directory });
const receiptKey = (hostID: string, directory: string, workspaceId: string | undefined) => `nsh:new-session:v1:${encodeURIComponent(JSON.stringify(workspaceId ? [hostID, directory, workspaceId] : [hostID, directory]))}`;
type DraftLocation = { project?: Project; directory?: string; remote?: RemoteProjectDraftTarget };
function newSessionScope(options: DraftLocation) {
  const connection = app.connection();
  if (!connection) throw new Error('new-session-no-host');
  const remote = options.remote?.remote, folderId = options.remote?.folderId;
  const hostID = remote ? sessionDraftHost(connection, connection.id, remote) : connection.id;
  const source = options.remote?.project ?? options.project;
  const directory = options.directory ?? options.remote?.directory ?? getWorkspacePrimaryPath(source);
  const project: Project = source ? { ...source, ...(source.paths ? { paths: [...source.paths] } : {}) } : { id: '', name: nameOf(directory), path: directory };
  const workspaceId = project.id.trim() || undefined;
  const draftWorkspaceId = isWorkspaceId(project.id) || isMultiPathWorkspace(project) || isBlankWorkspace(project) ? workspaceId : undefined;
  const context = folderId ? JSON.stringify([project.id, folderId]) : draftWorkspaceId;
  return { connection, hostID, project, directory, workspaceId, folderId, context, key: receiptKey(hostID, directory, context) };
}

export function pendingNativeNewSession(options: DraftLocation): Promise<void> | undefined {
  return lanes.get(newSessionScope(options).key)?.submission;
}

function selectionFrom(value: unknown): NativeNewSessionSelection {
  const row = record(value), model = record(row.model);
  if (row.agent !== undefined && (typeof row.agent !== 'string' || !row.agent)) throw new Error('new-session-invalid-selection');
  if (row.model !== undefined && (!text(model.providerID) || !text(model.id) || model.variant !== undefined && typeof model.variant !== 'string')) throw new Error('new-session-invalid-selection');
  return { ...(row.agent ? { agent: text(row.agent) } : {}), ...(row.model !== undefined ? { model: { providerID: text(model.providerID), id: text(model.id), ...(model.variant !== undefined ? { variant: text(model.variant) } : {}) } } : {}) };
}
function receiptFrom(raw: string | null, directory: string, remoteProject?: RemoteProjectDraftTarget): Receipt {
  if (raw === null) return { version: 1, revision: 0, phase: 'draft', selection: {} };
  const row = record(JSON.parse(raw));
  if (row.version !== 1 || !Number.isSafeInteger(row.revision) || Number(row.revision) < 0) throw new Error('new-session-invalid-receipt');
  if (row.workspaceId !== undefined && (typeof row.workspaceId !== 'string' || !row.workspaceId.trim()) || row.workspaceContext !== undefined && (typeof row.workspaceContext !== 'string' || !row.workspaceContext || !row.workspaceId)) throw new Error('new-session-invalid-receipt');
  if (row.admission !== undefined && row.admission !== 'preparing' && row.admission !== 'unknown' && row.admission !== 'acknowledged') throw new Error('new-session-invalid-receipt');
  const configuration = record(row.configuration);
  if (row.configuration !== undefined && (!row.configuration || typeof row.configuration !== 'object' || Array.isArray(row.configuration) || Object.keys(configuration).some(key => !['model', 'agent'].includes(key)) || Object.values(configuration).some(value => value !== 'unknown' && value !== 'acknowledged'))) throw new Error('new-session-invalid-receipt');
  const base = { version: 1 as const, revision: Number(row.revision), selection: selectionFrom(row.selection),
    ...(typeof row.workspaceId === 'string' ? { workspaceId: row.workspaceId } : {}),
    ...(typeof row.workspaceContext === 'string' ? { workspaceContext: row.workspaceContext } : {}),
    ...(row.admission ? { admission: row.admission as Receipt['admission'] } : {}),
    ...(row.configuration !== undefined ? { configuration: configuration as Receipt['configuration'] } : {}) };
  if (row.phase === 'draft') return { ...base, phase: 'draft', ...(row.createRejected === true ? { createRejected: true } : {}) };
  if (!text(row.inputID)) throw new Error('new-session-invalid-receipt');
  if (row.phase === 'creating') return { ...base, phase: 'creating', inputID: text(row.inputID) };
  const target = record(row.target);
  if ((row.phase !== 'created' && row.phase !== 'installed') || target.kind !== 'session' || !text(target.id) || target.directory !== directory || typeof target.title !== 'string') throw new Error('new-session-invalid-receipt');
  return { ...base, phase: row.phase, inputID: text(row.inputID), target: { kind: 'session', id: text(target.id), title: target.title, directory,
    ...(remoteProject ? { remote: remoteProject.remote, remoteProject } : {}) } };
}
function relocate(document: ScopedReferenceDocument, scope: ReferenceScope): ScopedReferenceDocument {
  validateNativeReferences(document);
  if (document.scope.host !== scope.host || document.scope.directory !== scope.directory || document.references.some(ref => ref.scope && !sameReferenceScope(ref.scope, document.scope))) throw new Error('native-reference-scope-mismatch');
  return { text: document.text, scope: { ...scope }, references: document.references.map(ref => ({ ...ref, ...(ref.scope ? { scope: { ...scope } } : {}) })) };
}

export type NativeNewSessionHandoff = { target: ChatTarget; hostID: string; generation: number; inputID: string; workspaceContext?: string };
type NativeChat = ReturnType<typeof createChat>;

/** Only consumes an already installed stable-ID submission; never recreates it or POSTs a prompt itself. */
export async function sendNewSessionHandoff(chat: NativeChat, handoff: NativeNewSessionHandoff, options: SendOptions = {}, send?: ReturnType<typeof captureHostRequest>, authority?: {
  operation: PageOperation; source: { ownedScope: () => boolean; hostID: string; generation: number }; reconcileOnly: boolean; continueAfterNavigation?: boolean;
}) {
  const request = send ?? captureHostRequest();
  await chat.draftReady;
  const current = () => (authority?.continueAfterNavigation || chat.active()) && (authority
    ? authority.source.ownedScope() && authority.source.hostID === handoff.hostID && authority.source.generation === handoff.generation
      && authority.operation.current() && chat.messageScope.hostID === handoff.hostID && chat.messageScope.generation === authority.operation.generation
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
    try {
      const inbox = inboxFrom(await request(`${sessionPath(handoff.target.id, 'inbox')}?${query(handoff.target.directory)}`));
      if (!current()) return false;
      if (inbox.some(item => item.id === handoff.inputID)) return !pending?.command && pending?.inputMode !== 'shell';
    } catch { if (!current()) return false; }
    try {
      const value = record(unwrap(await request(`${sessionPath(handoff.target.id, `message/${encodeURIComponent(handoff.inputID)}`)}?${query(handoff.target.directory)}`)));
      return current() && !pending?.command && pending?.inputMode !== 'shell' && (record(value.info).id ?? value.id) === handoff.inputID;
    } catch (failure) { if (record(failure).status === 404 || !current()) return false; throw failure; }
  }
  if (pending.command?.name.toLowerCase() === 'compact' && pending.inputMode !== 'shell' && !pending.references?.references.length) {
    // Web's no-session /compact misses the local handler. After the ordinary
    // draft is materialized, routeMessage resolves a Host command or plain prompt.
    const original = pending;
    const [payload, skillPayload] = await Promise.all([
      request(`/api/command?location%5Bdirectory%5D=${encodeURIComponent(handoff.target.directory)}`),
      request(referenceRoute('skill', handoff.target.directory, '')),
    ]);
    if (!current() || chat.pendingSend() !== original) return false;
    const commands = Array.isArray(payload) ? payload : record(payload).data;
    const skills = Array.isArray(skillPayload) ? skillPayload : record(skillPayload).data;
    if (!Array.isArray(commands) || !Array.isArray(skills)) throw new Error('Invalid command catalog');
    const skill = skills.map(record).find(item => text(item.name).toLowerCase() === 'compact');
    if (skill && !text(skill.id)) throw new Error('Invalid skill catalog');
    const registered = commands.map(record).find(item => text(item.name).toLowerCase() === 'compact');
    if (skill || !registered || registered.isBuiltIn === false) {
      const { command, ...prompt } = original;
      const suffix = command?.text ? ` ${command.text}` : '';
      const compiledText = skill ? `[skill:${text(skill.id)}]${suffix}` : registered ? `[command:${text(registered.reference) || text(registered.name)}]${suffix}` : original.preparedText ?? original.text;
      pending = { ...prompt, compiled: { text: compiledText, ...(skill ? { skills: [{ id: text(skill.id) }] } : {}) } };
      chat.pendingSend.set(pending);
      await chat.flushDraft();
      if (!current() || chat.pendingSend() !== pending) return false;
    }
  }
  const workspaceContext = pending.inputMode !== 'shell' && !pending.command ? handoff.workspaceContext : undefined;
  const withWorkspaceContext = (compiled: NonNullable<Submission['compiled']>) => ({ ...compiled, text: [compiled.text, workspaceContext].filter(Boolean).join('\n\n') });
  if (workspaceContext && pending.compiled && !pending.compiled.text.endsWith(workspaceContext)) {
    pending = { ...pending, compiled: withWorkspaceContext(pending.compiled) };
    chat.pendingSend.set(pending);
    await chat.flushDraft();
    if (!current() || chat.pendingSend() !== pending) return false;
  }
  const compile = options.prepare ?? (pending.inputMode !== 'shell' && (workspaceContext || magicCommand(pending.text) || pending.references?.references.length) ? (input: Parameters<typeof compileNativePrompt>[0]) => {
    if (!request) throw new Error('new-session-request-owner-required');
    return compileNativePrompt(input, request);
  } : undefined);
  const prepare: SendOptions['prepare'] = workspaceContext && compile ? async input => withWorkspaceContext(await compile(input)) : compile;
  const admitted = await chat.retrySend({ ...options, ...(prepare ? { prepare } : {}) });
  return admitted === true && current();
}

/** Headless draft owner. Opening/typing/selecting never creates a remote session. */
export function openNativeNewSession(options: DraftLocation & { sessionMetadata?: Row; active: () => boolean; operation?: () => PageOperation | null; deviceChatPreferences?: () => { persistChatDraft: boolean; allowPromptingSubagentSessions?: boolean } | null }) {
  const remoteProject = options.remote, remote = remoteProject?.remote;
  const lifetime = createPageOperations(undefined, remote);
  const operation = signal<PageOperation | null>(null);
  const { connection, hostID, project, directory, workspaceId, folderId, context, key } = newSessionScope(options);
  const connectionID = connection.id;
  const generation = epoch();
  const draftOptions = options.deviceChatPreferences ? { persistChatDraft: () => options.deviceChatPreferences!()?.persistChatDraft ?? null } : {};
  const durable = openDraft(hostID, localTarget(directory, context), { ...draftOptions,
    discardLocalAttachment: async uri => {
      const lane = operation();
      if (lane?.current() && lane.scope) await native('runtime.discardStagedAttachment', { uri, expectedHost: lane.scope });
    },
  }), owner = ++nextOwner;
  const lane: Lane = lanes.get(key) ?? { tail: Promise.resolve(), owner };
  lane.owner = owner; lanes.set(key, lane);
  const receipt = signal<Receipt>({ version: 1, revision: 0, phase: 'draft', selection: {} });
  const status = signal<'loading' | 'ready' | 'error'>('loading'), error = signal(''), submitting = signal(false);
  let alive = true, hydrated = false, snapshotRevision = 0, restoredRemote = false;
  const knownCreated = signal<ChatTarget | null>(null);
  let submitFlight: Promise<NativeNewSessionHandoff | null> | undefined;
  let submitOperation: PageOperation | null = null;
  let firstOperation: PageOperation | null = null;
  let retired = false, externalOperation = false;
  let admissionWriteUnknown = false;
  const ownsJournal = () => alive && lane.owner === owner;
  const ownedScope = () => {
    const next = app.connection();
    if (next?.id !== connection.id || next?.url !== connection.url || next?.authorizationID !== connection.authorizationID) retired = true;
    return ownsJournal() && !retired;
  };
  const current = () => ownedScope() && operation()?.current() === true && options.active();
  function assignOperation(next: PageOperation | null) {
    if (!ownedScope() || next && (!next.current() || next.scope?.hostID && next.scope.hostID !== connectionID)) { operation.set(null); return false; }
    if (operation() === next) return true;
    operation.set(next); return true;
  }
  function replaceOperation(next: PageOperation | null) { externalOperation = true; return assignOperation(next); }
  effect(() => { app.connection(); const next = options.operation ? options.operation() : lifetime.operation(); untracked(() => { ownedScope(); if (!externalOperation) assignOperation(next); }); });
  function captureOperation(requireActive = true) {
    const assigned = operation();
    const current = () => ownedScope() && operation() === assigned && assigned?.current() === true && (!requireActive || options.active());
    if (!assigned || !current()) throw new Error('new-session-scope-changed');
    return Object.freeze({ ...assigned, current, request: async (path: string, method = 'GET', body?: unknown) => {
      if (!current()) throw new Error('new-session-scope-changed');
      try { return await assigned.request(path, method, body); }
      catch (failure) { if (!current()) throw new Error('new-session-scope-changed'); throw failure; }
    } });
  }
  const assertCurrent = (captured: Pick<PageOperation, 'current'>) => { if (!captured.current()) throw new Error('new-session-scope-changed'); };
  function enqueue<T>(work: () => Promise<T>) {
    const flight = lane.tail.catch(() => {}).then(work); lane.tail = flight; return flight;
  }
  const restore = () => enqueue(async () => {
    try {
      const saved = receiptFrom(await draftStorage.getItem(key), directory, remoteProject);
      if (!hydrated) restoredRemote = saved.phase !== 'draft';
      receipt.set(saved); hydrated = true; status.set('ready'); error.set('');
    }
    catch (failure) { status.set('error'); error.set('new-session-restore-failed'); throw failure; }
  });
  let restoration = Promise.all([durable.ready, restore()]).then(() => {
    const pending = durable.pendingSend(), saved = receipt();
    if (saved.phase === 'draft' && saved.createRejected && pending && !durable.draft() && !durable.draftRevision()) {
      durable.setDocument(pending.references ?? { text: pending.text, references: [], scope: durable.scope });
    }
  });
  const ready = restoration;
  void ready.catch(() => {});
  async function write(next: Receipt, captured: Pick<PageOperation, 'current'>, allowRetired = false) {
    return enqueue(async () => {
      if (!hydrated) throw new Error('new-session-not-restored');
      if (!(allowRetired ? lane.owner === owner : ownsJournal())) throw new Error('new-session-source-retired');
      if (!allowRetired) assertCurrent(captured);
      const stored = receiptFrom(await draftStorage.getItem(key), directory, remoteProject);
      if (!allowRetired) assertCurrent(captured);
      if (stored.revision !== next.revision) throw new Error('new-session-receipt-conflict');
      const saved: Receipt = { ...next, revision: stored.revision + 1 };
      await draftStorage.setItem(key, JSON.stringify(saved));
      receipt.set(saved); return saved;
    });
  }
  let selectionFlight: Promise<void> | undefined;
  /** A pick closes its picker before the write lands; submit waits for it so the first send never uses a stale selection. */
  function select(selection: NativeNewSessionSelection) {
    const flight = (async () => {
      const captured = captureOperation();
      await restoration; assertCurrent(captured);
      if (receipt().phase !== 'draft' || submitting()) throw new Error('new-session-selection-frozen');
      await write({ ...receipt(), selection: selectionFrom(selection) }, captured);
    })();
    selectionFlight = flight;
    const settle = () => { if (selectionFlight === flight) selectionFlight = undefined; };
    flight.then(settle, settle);
    return flight;
  }
  const setDraftText = (value: string) => { if (!current()) return false; durable.setDraftText(value); return true; };
  const setAttachments = (value: Attachment[]) => { if (!current()) return false; durable.attachments.set(value.map(file => ({ ...file }))); return true; };
  const insertReference = (...args: Parameters<typeof durable.insertReference>) => { if (!current()) return false; durable.insertReference(...args); return true; };
  /** The server reports an unset variant as "default"; both mean the model's default effort. */
  const variantOf = (value: unknown) => { const variant = text(value); return variant === 'default' ? '' : variant; };
  async function configure(target: ChatTarget, selection: NativeNewSessionSelection, captured: PageOperation, readOnly: boolean) {
    const request = captured.request;
    // A newly created session is idle. Apply the captured selection once, before
    // handing ownership to Chat; retries of an installed inbox never reapply it.
    if (selection.model && !readOnly && !receipt().configuration?.model) {
      assertCurrent(captured);
      const { providerID, id, variant } = selection.model;
      await write({ ...receipt(), configuration: { ...receipt().configuration, model: 'unknown' } }, captured);
      await request(`${sessionPath(target.id, 'model')}?${query(directory)}`, 'POST', { model: { providerID, id, ...(variant ? { variant } : {}) } });
      await write({ ...receipt(), configuration: { ...receipt().configuration, model: 'acknowledged' } }, captured);
    }
    if (selection.agent && !readOnly && !receipt().configuration?.agent) {
      assertCurrent(captured);
      await write({ ...receipt(), configuration: { ...receipt().configuration, agent: 'unknown' } }, captured);
      await request(`${sessionPath(target.id, 'agent')}?${query(directory)}`, 'POST', { agent: selection.agent });
      await write({ ...receipt(), configuration: { ...receipt().configuration, agent: 'acknowledged' } }, captured);
    }
    assertCurrent(captured);
    if (!selection.model && !selection.agent) return;
    const authority = record(unwrap(await request(`/api/session/${encodeURIComponent(target.id)}?${query(directory)}`)));
    assertCurrent(captured);
    const model = record(authority.model);
    if (authority.id !== target.id || selection.agent && authority.agent !== selection.agent || selection.model && (model.id !== selection.model.id || model.providerID !== selection.model.providerID || variantOf(model.variant) !== variantOf(selection.model.variant))) throw new Error('new-session-selection-not-confirmed');
  }
  function submit(sendOptions: Pick<SendOptions, 'inputMode'> & { presetText?: string; onPreview?: (submission: Pick<Submission, 'id' | 'text' | 'files'>) => void } = {}, acceptedOperation?: PageOperation): Promise<NativeNewSessionHandoff | null> {
    if (submitFlight) return submitFlight;
    let captured: ReturnType<typeof captureOperation>;
    try { captured = captureOperation(); } catch (failure) { return Promise.reject(failure); }
    const assigned = operation()!;
    if (acceptedOperation) {
      if (!acceptedOperation.current() || acceptedOperation.generation !== assigned.generation) return Promise.reject(new Error('new-session-scope-changed'));
      captured = { ...acceptedOperation, current: () => ownedScope() && acceptedOperation.current() };
    }
    firstOperation ??= assigned;
    submitOperation = assigned;
    const flight = (async () => {
      submitting.set(true); error.set('');
      try {
        if (!hydrated || durable.status() !== 'ready') await restoration;
        if (selectionFlight) await selectionFlight.catch(() => {});
        assertCurrent(captured);
        if (!directory) throw new Error('new-session-directory-required');
        let value = receipt();
        if (value.phase === 'draft') { firstOperation = assigned; restoredRemote = false; }
        const readOnly = value.phase !== 'draft' && (firstOperation !== assigned || restoredRemote);
        if (value.phase === 'draft') {
          if (!durable.pendingSend() && !durable.draft().trim() && !durable.attachments().length) return null;
          if (durable.queueEdit()) throw new Error('new-session-queue-edit-blocked');
          let submission = durable.pendingSend();
          if (value.createRejected && submission && !durable.matches(submission.text, submission.files, submission.references?.references)) submission = null;
          if (!submission) {
            const document = untracked(durable.document), mode = sendOptions.inputMode ?? 'normal';
            if (mode === 'shell' && (document.references.length || durable.attachments().length)) throw new Error('new-session-shell-references-unsupported');
            const capturedText = sendOptions.presetText ?? document.text;
            snapshotRevision = durable.draftRevision();
            submission = { id: id(), text: document.text, files: durable.attachments().map(file => ({ ...file })), delivery: 'steer', uncertain: false, inputMode: mode,
              references: relocate(document, durable.scope), ...(sendOptions.presetText !== undefined ? { preparedText: sendOptions.presetText } : {}) };
            if (mode !== 'shell' && !document.references.length && !magicCommand(document.text)) {
              const command = slashCommand(capturedText.replace(/^(\s*)\/\u2003/, '$1/'));
              if (command) submission.command = command;
            }
            durable.pendingSend.set(submission);
          }
          if (submission.inputMode !== 'shell' && !submission.command && (submission.text.trim() || submission.preparedText?.trim() || submission.files.length)) {
            try { sendOptions.onPreview?.({ id: submission.id, text: submission.text || submission.preparedText || '', files: submission.files }); } catch { /* The draft receipt owns submission. */ }
          }
          // Persist exact text/sidecars/files before the create write-ahead record.
          await durable.flush(); assertCurrent(captured);
          const workspacePatch = buildSessionWorkspaceMetadataPatch(workspaceId);
          const metadata = workspacePatch ? { ...options.sessionMetadata, yuri: { ...record(options.sessionMetadata?.yuri), ...record(workspacePatch.yuri) } } : options.sessionMetadata;
          const expectedWorkspaceId = readSessionWorkspaceId({ metadata });
          const workspaceContext = workspaceId ? buildWorkspacePromptContext({ ...project, label: project.name }, directory) : null;
          value = await write({ version: 1, revision: value.revision, selection: value.selection, phase: 'creating', inputID: submission.id,
            ...(expectedWorkspaceId ? { workspaceId: expectedWorkspaceId } : {}), ...(workspaceContext ? { workspaceContext } : {}) }, captured);
          assertCurrent(captured);
          knownCreated.set(null);
          let response: Row;
          try {
            response = record(unwrap(await captured.request('/api/session', 'POST', { location: { directory }, ...(metadata ? { metadata } : {}) })));
          } catch (failure) {
            const status = record(failure).status;
            if ((status === 400 || status === 422) && captured.current()) {
              await write({ version: 1, revision: value.revision, phase: 'draft', createRejected: true, selection: value.selection }, captured);
            }
            throw failure;
          }
          if (!text(response.id)) throw new Error('Server returned no session ID');
          const created: ChatTarget = { kind: 'session', id: text(response.id), title: text(response.title) || project.name, directory,
            ...(remoteProject ? { remote, remoteProject: { ...remoteProject, folderId: undefined } } : {}) };
          knownCreated.set(created);
          // Retain a known target even if this page was closed during creation.
          value = await write({ ...value, phase: 'created', inputID: submission.id, target: created }, captured, true);
        } else if (value.phase === 'creating') {
          // Session.create has no caller idempotency key. Unknown is not permission
          // to create again, even after process restart or a repeated plus press.
          const created = knownCreated();
          if (!created) throw new Error('new-session-create-outcome-unknown');
          value = await write({ ...value, phase: 'created', target: created }, captured);
        }
        assertCurrent(captured);
        if (value.phase !== 'created' && value.phase !== 'installed') throw new Error('new-session-invalid-receipt');
        if (value.phase === 'created') {
          const submission = durable.pendingSend();
          if (!submission || submission.id !== value.inputID || !submission.references) throw new Error('new-session-snapshot-missing');
          await configure(value.target, value.selection, captured, readOnly); assertCurrent(captured);
          if (folderId) {
            const snapshot = record(await captured.request('/api/session-folders'));
            const foldersMap = record(snapshot.foldersMap), folders = foldersMap[directory];
            if (!Array.isArray(folders) || !Array.isArray(snapshot.collapsedFolderIds)) throw new Error('Invalid remote session folders');
            const destination = folders.find(folder => folder.id === folderId);
            if (!destination) throw new Error('Remote target folder no longer exists');
            const sessionID = value.target.id;
            if (!Array.isArray(destination.sessionIds) || !destination.sessionIds.includes(sessionID)) {
              const next = folders.map(folder => ({ ...folder, sessionIds: [...(Array.isArray(folder.sessionIds) ? folder.sessionIds.filter((id: unknown) => id !== sessionID) : []), ...(folder.id === folderId ? [sessionID] : [])] }));
              await captured.request('/api/session-folders', 'POST', { ...snapshot, foldersMap: { ...foldersMap, [directory]: next }, updatedAt: Date.now() });
              assertCurrent(captured);
            }
          }
          const destination = openDraft(hostID, value.target, draftOptions);
          try {
            await destination.ready; assertCurrent(captured);
            const references = relocate(submission.references, destination.scope);
            const transferred: Submission = { ...submission, files: submission.files.map(file => ({ ...file })), references };
            // Resume a crash/write failure between destination flush and the
            // installed receipt without overwriting an unrelated destination.
            const pending = destination.pendingSend();
            const referenceIdentity = (document: ScopedReferenceDocument | undefined) => document && JSON.stringify([document.text, document.scope.host, document.scope.draft, document.scope.directory,
              document.references.map(ref => [ref.kind, ref.value, ref.label, ref.display, ref.start, ref.end, ref.directory, ref.description])]);
            const staged = pending?.id === value.inputID && pending.text === transferred.text && pending.delivery === transferred.delivery && pending.inputMode === transferred.inputMode
              && pending.command?.name === transferred.command?.name && pending.command?.text === transferred.command?.text
              && pending.files.length === transferred.files.length && pending.files.every((file, index) => sameAttachment(file, transferred.files[index]))
              && referenceIdentity(pending.references) === referenceIdentity(references) && !destination.queueEdit();
            if (!staged) {
              if (destination.pendingSend() || destination.queueEdit() || destination.draft() || destination.attachments().length) throw new Error('new-session-destination-not-empty');
              destination.setDocument(references); destination.attachments.set(transferred.files); destination.pendingSend.set(transferred);
            }
            await destination.flush(); assertCurrent(captured);
            value = await write({ ...receipt(), phase: 'installed', target: value.target, inputID: value.inputID }, captured);
          } finally { await destination.close(); }
        }
        assertCurrent(captured);
        if (value.phase !== 'installed') throw new Error('new-session-invalid-receipt');
        status.set('ready');
        return { target: { ...value.target }, hostID, generation, inputID: value.inputID, ...(value.workspaceContext ? { workspaceContext: value.workspaceContext } : {}) };
      } catch (failure) {
        if (captured.current()) { status.set('error'); error.set(failure instanceof Error ? failure.message : 'new-session-submit-failed'); }
        throw failure;
      } finally { if (submitOperation === assigned) submitting.set(false); }
    })();
    submitFlight = flight;
    void flight.finally(() => { if (submitFlight === flight) submitFlight = undefined; if (!alive && lane.owner === owner) lanes.delete(key); }).catch(() => {});
    return flight;
  }
  /** Call only after Chat confirms admission. Later edits remain a separate draft. */
  async function complete(handoff: NativeNewSessionHandoff) {
    const capturedOperation = captureOperation(false);
    await restoration;
    assertCurrent(capturedOperation);
    const value = receipt(), captured = durable.pendingSend();
    if (value.phase !== 'installed' || value.inputID !== handoff.inputID || value.target.id !== handoff.target.id || value.target.directory !== handoff.target.directory || handoff.target.kind !== 'session' || handoff.hostID !== hostID || handoff.generation !== generation) throw new Error('new-session-handoff-input-mismatch');
    if (captured) {
      if (durable.draftRevision() === snapshotRevision && durable.matchesDocument(captured.text, captured.references?.references)) durable.setDocument({ text: '', references: [], scope: durable.scope });
      durable.attachments.set(durable.attachments().filter(file => !captured.files.some(sent => sameAttachment(file, sent))));
    }
    durable.pendingSend.set(null); await durable.flush();
    assertCurrent(capturedOperation);
    await write({ version: 1, revision: value.revision, phase: 'draft', selection: value.selection }, capturedOperation);
    knownCreated.set(null);
    status.set('ready'); error.set('');
  }
  /** Explicit page-level recovery for an `installed` receipt whose handoff never reached `complete`
   *  (app killed, Chat never confirmed). Resets to draft keeping the selection and returns the
   *  unconfirmed text to the composer so nothing is lost. Never runs implicitly on open. */
  async function discardStale() {
    const captured = captureOperation(false);
    await restoration; assertCurrent(captured);
    const value = receipt();
    if (value.phase !== 'installed' || submitting()) return false;
    const pending = durable.pendingSend();
    if (pending) {
      if (!durable.draft().trim() && !durable.attachments().length) {
        durable.setDocument({ text: pending.text, references: [], scope: durable.scope });
        durable.attachments.set(pending.files.map(file => ({ ...file })));
      }
      durable.pendingSend.set(null); await durable.flush(); assertCurrent(captured);
    }
    await write({ version: 1, revision: value.revision, phase: 'draft', selection: value.selection }, captured);
    knownCreated.set(null); status.set('ready'); error.set('');
    return true;
  }
  async function retryStorage() {
    restoration = Promise.all([durable.retry(), !hydrated ? restore() : Promise.resolve()]).then(() => {});
    await restoration; status.set('ready'); error.set('');
  }
  /** Explicit recovery only: a user-selected, authoritative empty idle session. */
  async function recoverCreatedSession(sessionID: string) {
    const captured = captureOperation(), request = captured.request;
    await restoration; assertCurrent(captured);
    const value = receipt();
    if (value.phase !== 'creating' || submitting()) throw new Error('new-session-recovery-not-available');
    const selectedID = sessionID.trim();
    if (!selectedID) throw new Error('new-session-recovery-id-required');
    const [session, messages, inbox, active] = await Promise.all([
      request(`/api/session/${encodeURIComponent(selectedID)}?${query(directory)}`),
      request(`${sessionPath(selectedID, 'message')}?${query(directory)}&limit=1`),
      request(`${sessionPath(selectedID, 'inbox')}?${query(directory)}`),
      request('/api/session/active'),
    ]);
    assertCurrent(captured);
    const authority = record(unwrap(session));
    if (authority.id !== selectedID || (text(record(authority.location).directory) || text(authority.directory)) !== directory) throw new Error('new-session-recovery-directory-mismatch');
    if (value.workspaceId && readSessionWorkspaceId(authority) !== value.workspaceId) throw new Error('new-session-recovery-directory-mismatch');
    if (rowsFrom(messages).length || rowsFrom(inbox).length || activeFrom(active, selectedID)) throw new Error('new-session-recovery-not-empty');
    const target: ChatTarget = { kind: 'session', id: selectedID, title: text(authority.title) || project.name, directory,
      ...(remoteProject ? { remote, remoteProject } : {}) };
    knownCreated.set(target);
    await write({ ...value, phase: 'created', target }, captured);
    status.set('ready'); error.set('');
  }
  async function close() {
    alive = false;
    await submitFlight?.catch(() => {});
    await durable.close();
    if (lane.owner === owner && !submitFlight) lanes.delete(key);
  }
  async function noteAdmission(handoff: NativeNewSessionHandoff, phase: 'preparing' | 'unknown' | 'acknowledged', captured: PageOperation) {
    await restoration; assertCurrent(captured);
    if (admissionWriteUnknown) throw new Error('new-session-admission-storage-unknown');
    const value = receipt();
    if (value.phase !== 'installed' || value.inputID !== handoff.inputID || value.target.id !== handoff.target.id || handoff.hostID !== hostID || handoff.generation !== generation || handoff.target.directory !== directory) throw new Error('new-session-handoff-input-mismatch');
    if (value.admission === 'acknowledged' || value.admission === phase) return;
    try { await write({ ...value, admission: phase }, captured); }
    catch (failure) { if (captured.current()) admissionWriteUnknown = true; throw failure; }
  }
  function retainSubmission() {
    let resolve!: () => void;
    const done = new Promise<void>(finish => { resolve = finish; });
    lane.submission = done;
    return () => { if (lane.submission === done) lane.submission = undefined; resolve(); };
  }
  return { directory, hostID, generation, project: { ...project }, remoteProject, durable, ready, status, error, submitting, current, replaceOperation, captureOperation, operation, ownedScope, noteAdmission, retainSubmission, admission: () => admissionWriteUnknown ? 'unknown' as const : receipt().admission,
    selection: () => selectionFrom(receipt().selection),
    phase: () => receipt().phase, target: () => { const value = receipt(); return value.phase === 'created' || value.phase === 'installed' ? { ...value.target } : null; },
    creationUnknown: () => receipt().phase === 'creating' && !knownCreated(), inputID: () => { const value = receipt(); return value.phase === 'draft' ? durable.pendingSend()?.id : value.inputID; },
    setDraftText, setAttachments, insertReference, select, submit, complete, discardStale, retryStorage, recoverCreatedSession, close };
}

export type NativeNewSessionOwner = ReturnType<typeof openNativeNewSession>;
export type NativeNewSessionPageHandoff = { receipt: NativeNewSessionHandoff; owner: NativeNewSessionOwner; release: () => Promise<void>; released: () => boolean };

/** Page cleanup and navigation handoff have separate, explicit ownership. */
export function createNativeNewSessionOwnership(options: Parameters<typeof openNativeNewSession>[0]) {
  const transferred = signal(false), released = signal(false);
  let attached = true, releaseFlight: Promise<void> | undefined, handoff: NativeNewSessionPageHandoff | undefined;
  const owner = openNativeNewSession({ ...options, active: () => attached && !transferred() && options.active() });
  let submission: Promise<unknown> | undefined;
  let finishSubmission: (() => void) | undefined;
  function submit(work: () => Promise<unknown>) {
    if (submission) return submission;
    finishSubmission = owner.retainSubmission();
    const pending = work();
    submission = pending;
    void pending.finally(() => {
      submission = undefined;
      if (attached && !transferred()) finishSubmission?.();
    }).catch(() => {});
    return pending;
  }
  function release() {
    if (!releaseFlight) releaseFlight = owner.close().finally(() => { finishSubmission?.(); released.set(true); });
    return releaseFlight;
  }
  function transfer(receipt: NativeNewSessionHandoff, acceptedOperation?: PageOperation): NativeNewSessionPageHandoff {
    if (handoff) {
      if (handoff.receipt.inputID !== receipt.inputID || released()) throw new Error('new-session-handoff-input-mismatch');
      return handoff;
    }
    const authorized = owner.current() || !!submission && owner.ownedScope() && acceptedOperation?.current() === true;
    if (!authorized || owner.phase() !== 'installed' || owner.inputID() !== receipt.inputID || owner.hostID !== receipt.hostID || owner.generation !== receipt.generation || owner.target()?.id !== receipt.target.id || owner.directory !== receipt.target.directory) throw new Error('new-session-handoff-scope-mismatch');
    transferred.set(true);
    handoff = { receipt, owner, release, released };
    return handoff;
  }
  function reclaim(value: NativeNewSessionPageHandoff) {
    if (!attached || handoff !== value || released()) return false;
    handoff = undefined; transferred.set(false); return true;
  }
  async function disposePage() {
    attached = false;
    await submission?.catch(() => {});
    if (!transferred()) await release();
  }
  return { owner, submit, transfer, reclaim, disposePage, transferred, released, handoff: () => handoff };
}
