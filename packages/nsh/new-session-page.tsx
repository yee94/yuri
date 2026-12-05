import { batch, cleanup, computed, effect, Keyboard, keyboardFrame, lifecycle, Overlay, platform, safeArea, signal, Scroll, Text, token, untracked, View, windowSize, type ViewRef } from 'nsh';
import { Speech, type SpeechSession } from './system-speech';
import { Button, Input } from 'nsh/base';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { NavPage } from './navigation-page';
import { chatHeaderLayout } from './chat-header-layout';
import { createChatModeAdapter } from './chat-mode';
import { getProviderModelDisplayName } from '../ui/src/lib/modelDisplay';
import { pickerPreferences, pickerSheetHeight } from './chat-models-helpers';
import { ChatModels } from './chat-models';
import { NativeComposerSelectionControls } from './chat-composer-selection';
import { NativeCommandSuggestions } from './composer-controls';
import { NativeSessionComposer } from './session-composer';
import { createNativeComposerCommandRouter } from './composer-command-router';
import { createNativeReferenceKeyboard } from './composer-reference-keyboard-native';
import { NativeReferencePicker } from './composer-references-controls';
import { NativeComposerSend } from './composer-send';
import { createNativeSendFlight, NativeSendFlightRow, NativeSubmittedComposerText, type NativeSendFlightSource } from './assistants-send-flight';
import { NativeTranscriptBody } from './transcript-body';
import { nativeBodyRows } from './transcript-body-model';
import { createNativeReplyStatusPresentation, NativeSessionReplyStatus, NativeTurnHeader } from './transcript-tools-turn';
import { nativeSessionReplyStatus } from './transcript-tools-turn-model';
import { NativeProvisionalUserActions } from './transcript-actions';
import { NativeToast, type ToastMessage } from './error-notice';
import { nativeDensity } from './appearance';
import { Icon } from './Icon';
import { t } from './i18n';
import { messageFrom, nameOf, record, rowsFrom, sessionsFrom, text, type ChatTarget, type Message, type Project, type Row, type Session } from './model';
import { createNativeNewSessionOwnership, pendingNativeNewSession, type NativeNewSessionPageHandoff } from './new-session';
import { deliverDetachedNewSession } from './new-session-admission';
import { newSessionText } from './new-session-copy';
import { NativeNewSessionModal } from './new-session-modal';
import { createDraftBranchCatalog, NewSessionBranches } from './new-session-branches';
import { NativeNewSessionInputAX } from './new-session-native-owners';
import { createNewSessionVoice } from './new-session-voice';
import { NativeSheetSearch } from './sheet-search';
import { ModelPickerFooter } from './model-picker-footer';
import { NativeModelPickerHandle, type ModelPickerSheet } from './model-picker-presentation';
import { NativeProjectIcon } from './projects-icon';
import { native } from './runtime';
import { app, captureHostOperation, reportOwnedError } from './state';
import { remoteProjectDraft, remoteProjectEntries, type RemoteProjectDraftTarget } from './projects-remote-catalog';
import { ProjectDirectorySheet } from './project-directory-sheet';
import { createAttachmentPick } from './attachment-pick';
import { NativeAttachmentCard } from './attachment-card';
import { pickedAttachmentsFrom } from './attachments';
import { getAgentDisplayName, getCycledPrimaryAgentName } from '../ui/src/components/chat/mobileControlsUtils';
import { createNewSessionCatalog } from './new-session-selection';
import { agentDraftSelection, closestStarter, defaultDraftSelection, findDraftAgent, getBuiltInStarter, globalStarterRefs, moveStarter, projectStarterConfig, projectStarterLocation, resolveStarters, sanitizeStarterRefs, STARTER_TRASH, starterKey, starterShifts, type DraftStarterRef, type StarterGroup, type StarterItem, type StarterRect } from './new-session-ui-helpers';
import { getWorkspacePaths, getWorkspacePrimaryPath, isBlankWorkspace, isMultiPathWorkspace, normalizeWorkspacePath } from '../ui/src/lib/workspacePaths';
import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';

type Ownership = ReturnType<typeof createNativeNewSessionOwnership>;
const action = 'min-h-11 px-3 py-2 rounded-xl bg-secondary active:bg-accent disabled:opacity-40 items-center justify-center';

export type NativeFirstSendPresentation = { source?: NativeSendFlightSource; sourceInset: number; viewport: { width: number; height: number }; focus: boolean; keyboardHandoff?: number; preview?: Message };

export interface NativeNewSessionPageProps {
  deviceChatPreferences?: Parameters<typeof createNativeNewSessionOwnership>[0]['deviceChatPreferences'];
  project?: Project;
  directory?: string;
  remote?: RemoteProjectDraftTarget;
  sessionMetadata?: Parameters<typeof createNativeNewSessionOwnership>[0]['sessionMetadata'];
  active: boolean;
  projects?: Project[];
  /** Current active owner only; undefined clears the model but retains directory. */
  onSelection?: (directory: string, selection?: { providerID: string; modelID: string; variant?: string }, agent?: string) => void;
  onOpenChat: (target: ChatTarget, handoff: NativeNewSessionPageHandoff, presentation?: NativeFirstSendPresentation) => void;
  onOpenProviders?: (directory: string) => void;
  page?: typeof NavPage;
  /** Notification only: native NavStack has already popped. Do not pop again. */
  onBack?: () => void;
}

export function NativeNewSessionPage(props: NativeNewSessionPageProps) {
  const Page = props.page ?? NavPage;
  let alive = true;
  const current = () => alive && props.active && lifecycle() === 'active';
  const ownership = signal<Ownership | null>(null), switching = signal(false), notice = signal<ToastMessage | null>(null), starterGesture = signal(false);
  const branchNotice = signal<ToastMessage | null>(null);
  function open(project?: Project, directory?: string, remote?: RemoteProjectDraftTarget) {
    try {
      const pending = pendingNativeNewSession({ project, directory, remote });
      if (pending) {
        void pending.then(() => { if (alive) open(project, directory, remote); });
        return;
      }
      const initialDirectory = props.directory ?? getWorkspacePrimaryPath(props.project);
      const sessionMetadata = project?.id === props.project?.id && (directory ?? getWorkspacePrimaryPath(project)) === initialDirectory ? props.sessionMetadata : undefined;
      const next = createNativeNewSessionOwnership({ project, directory, remote, sessionMetadata, active: current, deviceChatPreferences: props.deviceChatPreferences });
      ownership.set(next);
      // A receipt left in `installed` by an interrupted handoff would freeze Agent/Model forever.
      if (!remote) void next.owner.ready.then(() => next.owner.phase() === 'installed' && !next.transferred() ? next.owner.discardStale() : false).catch(() => {});
    }
    catch { notice.set({ kind: 'error', title: t('common.unavailable') }); }
  }
  // Same default as the WebView draft: active project, then the first one. Only when the caller picked nothing.
  const defaultProject = !props.project && !props.directory && !props.remote ? app.projects().find(project => project.id === app.activeProjectId()) ?? app.projects()[0] : undefined;
  open(props.remote?.project ?? props.project ?? defaultProject, props.remote?.directory ?? props.directory, props.remote);
  async function changeProject(project: Project | undefined, directory: string, remote?: RemoteProjectDraftTarget) {
    const previous = ownership();
    if (!current() || switching() || !previous || previous.owner.phase() !== 'draft' || previous.owner.submitting()) return;
    const operation = previous.owner.operation()!;
    switching.set(true); notice.set(null);
    try {
      // Flush before retiring the current partition. Failed persistence keeps the
      // existing page/input instead of silently opening an empty new partition.
      await previous.owner.durable.flush();
      if (!current() || !operation.current()) return;
      await previous.disposePage();
      if (!alive || !operation.current()) return;
      open(project, directory, remote);
    } catch (failure) {
      reportOwnedError(failure, { scope: operation.scope, current: () => current() && operation.current() });
    }
    finally { if (alive) switching.set(false); }
  }
  effect(() => {
    const entry = ownership();
    if (!current() || !entry?.transferred() || !entry.released()) return;
    open(entry.owner.project.id ? entry.owner.project : undefined, entry.owner.directory, entry.owner.remoteProject);
  });
  cleanup(() => { alive = false; void ownership()?.disposePage().catch(() => {}); });
  return <Page testID="new-session-page" title={t('mobile.menu.newSession')} headerBackTitle="" overlayContent class="flex-1 bg-background" popOnSwipe={!current() || !starterGesture()} onDismiss={() => { starterGesture.set(false); void ownership()?.disposePage().catch(() => {}); props.onBack?.(); }}>
    <NativeToast testID="new-session-branch-complete" message={branchNotice()} active={current()} />
     <NativeToast testID="new-session-open-notice" message={notice()} active={current()} />
    <Each of={ownership() ? [ownership()!] : []}>{entry => <NewSessionBody ownership={entry()} active={current} projects={() => props.projects ?? app.projects()} switching={switching} onChangeProject={changeProject} onOpenChat={props.onOpenChat} onOpenProviders={props.onOpenProviders} onSelection={props.onSelection} onStarterGestureChange={active => starterGesture.set(active)} onBranchNotice={branchNotice.set} transparentHeader={!!props.page} deviceChatPreferences={props.deviceChatPreferences} />}</Each>
  </Page>;
}

function NewSessionBody(props: { ownership: Ownership; active: () => boolean; projects: () => Project[]; switching: () => boolean; onChangeProject: (project: Project | undefined, directory: string, remote?: RemoteProjectDraftTarget) => Promise<void>; onOpenChat: NativeNewSessionPageProps['onOpenChat']; onOpenProviders?: NativeNewSessionPageProps['onOpenProviders']; onSelection?: NativeNewSessionPageProps['onSelection']; onStarterGestureChange?: (active: boolean) => void; onBranchNotice: (message: ToastMessage) => void; transparentHeader?: boolean; deviceChatPreferences?: NativeNewSessionPageProps['deviceChatPreferences'] }) {
  const ownership = props.ownership, owner = ownership.owner;
  const remote = owner.remoteProject?.remote;
  const request: ReturnType<typeof owner.captureOperation>['request'] = async (path, method, body) => owner.captureOperation().request(path, method, body);
  const panel = signal<'model' | 'agent' | 'project' | 'branch' | null>(null), mode = signal<'normal' | 'shell'>('normal');
  const branchBusy = signal(false), addingProject = signal(false);
  let addProjectRequested = false, openProvidersRequested = false;
  const notice = signal<ToastMessage | null>(null), pending = signal(false), attaching = signal(false), recording = signal(false), commands = signal<Row[]>([]);
  const anchor = signal<ViewRef | null>(null);
  let editor: ViewRef | null = null, attachmentStrip: ViewRef | null = null, editorFocused = false;
  let alive = true, speech: SpeechSession | undefined, speechOperation = 0;
  let pendingProject: { project: Project | undefined; directory: string; remote?: RemoteProjectDraftTarget } | undefined;
  const current = () => alive && props.active() && owner.current() && !props.switching();
  const previewTarget: ChatTarget = { kind: 'session', id: 'new-session-draft', title: '', directory: owner.directory, ...(remote ? { remote } : {}) };
  const previewMode = createChatModeAdapter(previewTarget, { transcriptDensity: () => nativeDensity().chat.transcript });
  const preview = signal<ReturnType<typeof nativeBodyRows>[number] | null>(null);
  const headerInset = () => props.transparentHeader && platform.os === 'ios'
    ? safeArea().top + chatHeaderLayout.top + chatHeaderLayout.contentHeight
    : androidNavigationHeaderTopInset();
  const previewFlight = createNativeSendFlight(false);
  const submittedText = () => {
    const message = preview()?.head;
    return message ? previewFlight.composerSnapshot('', true, message) : '';
  };
  const showDraftAttachments = () => {
    const row = preview();
    return !row || previewFlight.awaitsReveal(row.head.id);
  };
  // Chat derives the same establishing label and turn clock for this input ID, so the handoff repaints nothing.
  const previewStatus = createNativeReplyStatusPresentation(() => {
    const row = preview();
    return row ? nativeSessionReplyStatus(row, { sending: false, pendingID: row.head.id, establishing: true, live: false, sessionID: '', translate: t }) : null;
  }, current);
  const showError = (title: string) => notice.set({ kind: 'error', title });
  const attachmentPicker = createAttachmentPick({ target: previewTarget, current, call: native,
    busy: value => attaching.set(value),
    failed: (phase, failure, retirement) => { if (current()) showError(newSessionText('operationFailed')); if (phase === 'cancel' && retirement) reportOwnedError(failure, retirement, 'chat.attachments.retirementPending'); } });
  const selectionEnabled = () => current() && owner.phase() === 'draft' && !owner.submitting();
  let restoreModelKeyboard = false;
  function openPanel(value: 'model' | 'agent' | 'project' | 'branch') {
    if (panel() === value) return;
    restoreModelKeyboard = value === 'model' && editorFocused && keyboardFrame().height > 0;
    Keyboard.dismiss();
    panel.set(value);
  }
  function restoreModelPanelKeyboard(value: string) {
    if (value !== 'model' || panel()) return;
    const shouldRestore = restoreModelKeyboard;
    restoreModelKeyboard = false;
    if (shouldRestore && selectionEnabled() && !editorFocused) keyboard.focus();
  }
  const branchRoot = isBlankWorkspace(owner.project) || isMultiPathWorkspace(owner.project) ? '' : getWorkspacePrimaryPath(owner.project);
  const branches = createDraftBranchCatalog(owner, branchRoot, current);
  const pickerLabelStyle = { fontSize: 11, lineHeight: 14, fontWeight: '500', opacity: 0.8, flexShrink: 1, numberOfLines: 1 } as const;
  const pickerChip = 'h-[26px] px-1.5 flex-row items-center gap-1.5 rounded-lg active:bg-accent disabled:opacity-40';
  const catalog = createNewSessionCatalog(owner.directory, () => alive && owner.current(), request, remote ? JSON.stringify([app.runtimeScope(), remote]) : app.runtimeScope() ? JSON.stringify(app.runtimeScope()) : undefined, !!remote);
  let publishedSelection: string | undefined;
  effect(() => {
    if (remote || !props.onSelection || !current()) { publishedSelection = undefined; return; }
    const draftSelection = owner.selection(), model = draftSelection.model;
    const selection = model?.providerID && model.id ? { providerID: model.providerID, modelID: model.id, ...(model.variant !== undefined ? { variant: model.variant } : {}) } : undefined;
    const signature = JSON.stringify([owner.directory, selection, draftSelection.agent]);
    if (signature === publishedSelection) return;
    publishedSelection = signature;
    untracked(() => props.onSelection?.(owner.directory, selection, draftSelection.agent));
  });
  const commandContext = { hasSession: false, hasMessages: false, hasNewDraft: true };
  const commandRouter = createNativeComposerCommandRouter({
    read: () => {
      const operation = owner.operation();
      if (!current() || !operation?.current() || owner.phase() !== 'draft' || owner.submitting() || ownership.transferred() || owner.durable.status() !== 'ready' || owner.durable.pendingSend() || owner.durable.queueEdit()) return null;
      return { owner: operation, revision: owner.durable.revision(), document: owner.durable.document(), context: commandContext, inputMode: mode() };
    },
    write: (next, expected) => {
      if (!current() || owner.operation() !== expected.owner || owner.durable.revision() !== expected.revision) return false;
      owner.durable.setDocument(next); return true;
    },
    actions: {
      model: () => openPanel('model'),
      // This route already is the unsent draft. Reopening it is idempotent and
      // must not replace its durable owner, selection, references or attachments.
      new: () => { Keyboard.dismiss(); panel.set(null); },
    },
    notify: notice => showError(t(notice === 'session-required' ? 'chat.btw.sessionRequired' : notice === 'plain-text-required' ? 'chat.btw.plainTextRequired' : 'common.unavailable')),
    submitPass: presetText => { void submit(presetText); },
  });
  const keyboard = createNativeReferenceKeyboard({ active: () => current() && !panel() && mode() === 'normal' && !recording(), scope: () => owner.durable.scope, text: owner.durable.draft, references: owner.durable.references, insert: owner.insertReference,
    editAttachmentCitations: owner.durable.editAttachmentCitations,
    chooseCommand: commandRouter.choose,
    commandActions: () => ['new', 'model', 'compact'],
    commandOwner: owner.operation,
  });
  const hasContent = () => !!owner.durable.draft().trim() || owner.durable.attachments().length > 0;
  const sendDisabled = () => !current() || owner.status() === 'loading' || owner.durable.status() !== 'ready' || pending() || attaching() || recording() || keyboard.composing() || !owner.directory || !hasContent() && owner.phase() === 'draft' || owner.creationUnknown();
  const voice = createNewSessionVoice({
    current,
    canStart: hold => mode() === 'normal' && !panel() && !preview() && !pending() && !attaching() && !branchBusy() && !ownership.transferred()
      && owner.phase() === 'draft' && !owner.submitting() && owner.durable.status() === 'ready' && !owner.durable.pendingSend() && !owner.durable.queueEdit() && !owner.creationUnknown()
      && (!hold || (owner.durable.draft() === '' && !keyboard.composing() && keyboardFrame().height === 0)),
    recording: () => recording(),
    setRecording: value => recording.set(value),
    draft: owner.durable.draft,
    draftRevision: owner.durable.draftRevision,
    attachments: owner.durable.attachments,
    setDraft: owner.setDraftText,
    send: () => { if (!sendDisabled()) void submit(); },
    focus: () => keyboard.focus(),
    failed: () => showError(t('chat.dictation.failed')),
  });
  const stopSpeech = () => { speechOperation++; speech?.abort(); speech = undefined; recording.set(false); voice.cancel(); };
  effect(() => {
    owner.operation();
    untracked(attachmentPicker.sync);
    if (current()) return;
    restoreModelKeyboard = false;
    panel.set(null); keyboard.dismiss(); stopSpeech(); void owner.durable.flush().catch(() => {});
  });
  cleanup(() => { alive = false; stopSpeech(); attachmentPicker.dispose(); catalog.dispose(); });
  const storageFailed = () => owner.durable.status() === 'error' || owner.error() === 'new-session-restore-failed';
  effect(() => {
    const operation = owner.operation();
    if (!storageFailed() || !current() || !operation?.current()) return;
    untracked(() => reportOwnedError(undefined, {
      scope: operation.scope,
      current: () => current() && owner.operation() === operation && operation.current(),
      retry: owner.retryStorage,
    }));
  });
  async function perform(work: () => Promise<unknown>) {
    if (!current() || pending()) return;
    pending.set(true); notice.set(null);
    try { await work(); }
    catch (failure) {
      if (current() && !storageFailed()) showError(failure instanceof Error && failure.message === 'new-session-recovery-not-empty' ? newSessionText('recoveryNotEmpty') : failure instanceof Error && failure.message === 'new-session-recovery-directory-mismatch' ? newSessionText('recoveryMismatch') : newSessionText('operationFailed'));
    } finally { if (alive) pending.set(false); }
  }
  async function submit(presetText?: string, starter?: ViewRef | null) {
    if (!current() || pending() || owner.submitting() || ownership.transferred() || branchBusy() || keyboard.composing()) return;
    if (owner.phase() === 'draft' && !owner.durable.pendingSend() && !owner.durable.queueEdit() && commandRouter.submit() !== 'pass') return;
    const pressedFiles = owner.durable.pendingSend()?.files ?? owner.durable.attachments();
    const pressedSource = pressedFiles.length ? attachmentStrip : starter ?? editor;
    const pressedViewport = windowSize();
    const pressedMeasurement = pressedSource?.measure().catch(() => null);
    const operation = captureHostOperation(remote);
    const deliverInBackground = (receipt: Parameters<typeof ownership.transfer>[0]) =>
      deliverDetachedNewSession(ownership.transfer(receipt, operation), operation, props.deviceChatPreferences);
    await batch(() => ownership.submit(() => perform(async () => {
      const receipt = await owner.submit({ inputMode: mode(), ...(presetText !== undefined ? { presetText } : {}), onPreview: input => {
        if (!current()) return;
        const selection = owner.selection();
        const media = input.files.length > 0;
        const message = messageFrom({ id: input.id, role: 'user', parts: [
          ...(input.text.trim() ? [{ type: 'text', text: input.text }] : []),
          ...input.files.map(file => ({ ...file, type: 'file', filename: file.name })),
        ], model: selection.model, agent: selection.agent, time: { created: Date.now() } });
        const row = message && nativeBodyRows([message])[0];
        if (!row) return;
        batch(() => {
          if (pressedMeasurement) previewFlight.begin(input.id, pressedMeasurement, { sourceInset: media || starter ? 0 : 10, requireUpward: false, media });
          preview.set(row);
        });
      } }, operation);
      if (!receipt) return;
      if (!current()) { await deliverInBackground(receipt); return; }
      const flight = previewFlight.whenSettled();
      if (flight) await flight;
      if (!current()) { await deliverInBackground(receipt); return; }
      const pending = owner.durable.pendingSend();
      const useStarter = !pending?.files.length && !!starter;
      const source = pending?.files.length ? attachmentStrip : starter ?? editor;
      const viewport = source === pressedSource ? pressedViewport : windowSize();
      const previewMessage = preview()?.head;
      const measurement = previewMessage ? null : await (source === pressedSource ? pressedMeasurement : source?.measure().catch(() => null));
      if (!current()) { await deliverInBackground(receipt); return; }
      const mobile = platform.os === 'ios' || platform.os === 'android';
      const focus = editorFocused && (!mobile || keyboardFrame().height > 0);
      const keyboardHandoff = mobile && focus
        ? await native<number | null>('navigation.keyboard-handoff', {}, { timeout: 250 }).catch(() => null) : null;
      const cancelKeyboardHandoff = () => {
        if (keyboardHandoff != null) void native('navigation.keyboard-handoff', { cancel: keyboardHandoff }).catch(() => {});
      };
      if (!current()) { cancelKeyboardHandoff(); await deliverInBackground(receipt); return; }
      const presentation = { source: measurement ? Promise.resolve(measurement) : undefined, sourceInset: !useStarter && source === editor ? 10 : 0,
        viewport, focus, keyboardHandoff: keyboardHandoff ?? undefined, preview: previewMessage };
      panel.set(null); stopSpeech();
      let handoff: NativeNewSessionPageHandoff | undefined;
      try {
        handoff = ownership.transfer(receipt);
        props.onOpenChat(receipt.target, handoff, presentation);
      } catch (failure) {
        if (handoff) ownership.reclaim(handoff);
        if (keyboardHandoff != null && current()) keyboard.focus();
        cancelKeyboardHandoff();
        throw failure;
      }
    })));
    if (!ownership.transferred()) batch(() => { previewFlight.cancel(); preview.set(null); });
  }
  const attachDisabled = () => !current() || !!preview() || attaching() || mode() === 'shell' || owner.durable.status() !== 'ready';
  async function attach(kind: 'images' | 'files') {
    if (attachDisabled()) return;
    const captured = owner.captureOperation();
    if (!captured.scope) return;
    const attachmentOwner = { hostID: captured.scope.hostID, target: previewTarget };
    const selection = keyboard.selection(), revision = owner.durable.draftRevision();
    let caret: number | undefined, insertedRevision: number | undefined;
    const added = await attachmentPicker.pick(captured, kind, {
      adopt(raw) {
        let files;
        try { files = pickedAttachmentsFrom(raw, attachmentOwner); }
        catch { return false; }
        caret = owner.durable.addPickedAttachments(files, revision === owner.durable.draftRevision() ? selection : undefined);
        insertedRevision = owner.durable.draftRevision();
        return true;
      },
      retire() {},
    });
    if (!added || !captured.current() || !current() || panel() || mode() !== 'normal' || recording()) return;
    if (caret !== undefined && insertedRevision === owner.durable.draftRevision()) keyboard.restoreSelection(caret, true);
    else keyboard.focus();
  }
  async function dictate() {
    if (recording()) { speech?.stop(); return; }
    if (!current()) return;
    const captured = owner.captureOperation();
    const operation = ++speechOperation;
    try {
      if (!await Speech.available()) throw new Error('unavailable');
      if (!current() || !captured.current() || operation !== speechOperation) return;
      const initial = owner.durable.draft(); speech = Speech.start({ interim: true }); recording.set(true);
      speech.on('result', result => { if (current() && captured.current() && operation === speechOperation) owner.setDraftText(initial + (initial ? '\n' : '') + result.text); });
      speech.on('end', result => { if (operation === speechOperation) { speech = undefined; recording.set(false); if (result.error && current()) showError(t('chat.dictation.failed')); } });
    } catch { if (current() && operation === speechOperation) showError(t('chat.dictation.failed')); }
  }
  async function loadCommands() {
    if (!current() || !owner.directory) return;
    const captured = owner.captureOperation();
    const result = rowsFrom(await captured.request(`/api/command?location%5Bdirectory%5D=${encodeURIComponent(owner.directory)}`));
    if (current() && captured.current()) commands.set(result);
  }
  const welcomeTitle = () => owner.project.name ? t('chat.emptyState.draftTitleWithProject', { project: owner.project.name }) : t('chat.emptyState.draftTitle');
  const projectTitleIndex = () => owner.project.name ? welcomeTitle().indexOf(owner.project.name) : -1;
  return <View class="flex-1">
    <NativeToast testID="new-session-action-notice" message={notice()} active={current()} />
    <If when={ownership.transferred() && !preview()} else={<>
      <View class="flex-1" ref={previewFlight.transcriptRef}>
      <If when={preview()} else={<Scroll class="flex-1" contentClass="grow justify-center px-6 py-4 gap-4" contentStyle={{ ...nativeDensity().chat.welcome, paddingTop: nativeDensity().chat.welcome.paddingVertical + headerInset() }}>
        <View class="items-center">
          <Text class="text-foreground" style={{ fontSize: 30, lineHeight: 36, fontWeight: '400', letterSpacing: -0.75, textAlign: 'center', maxWidth: 448 }}><If when={projectTitleIndex() >= 0} else={welcomeTitle()}>{welcomeTitle().slice(0, projectTitleIndex())}<Text style={{ fontWeight: '500' }}>{owner.project.name}</Text>{welcomeTitle().slice(projectTitleIndex() + owner.project.name.length)}</If></Text>
          <If when={!remote}><NativeNewSessionStarters owner={owner} active={() => selectionEnabled() && !panel()} visible={() => owner.phase() === 'draft' && keyboardFrame().height === 0} onGestureActiveChange={props.onStarterGestureChange} onSubmit={(item, source) => {
            if (!selectionEnabled() || pending() || recording() || attaching()) return;
            const draft = owner.durable.draft();
            mode.set('normal');
            if (item.ref.type === 'skill') owner.insertReference({ kind: 'skill', value: item.ref.name, label: item.ref.name, scope: owner.durable.scope }, 0, 0);
            else owner.setDraftText(`${item.submitText}${draft.trim() ? `\n${draft}` : ''}`);
            void submit(undefined, source);
          }} /></If>
        </View>
        <If when={owner.creationUnknown() && !owner.submitting()}><NewSessionRecovery owner={owner} current={current} pending={pending} perform={perform} /></If>
        <If when={owner.phase() !== 'draft' && !owner.submitting() && !!owner.durable.pendingSend()}><View testID="new-session-captured-input" class="rounded-xl bg-card p-3 gap-2"><Text class="text-xs text-muted-foreground">{newSessionText('capturedInput')}</Text><Text class="text-sm text-foreground">{owner.durable.pendingSend()?.text}</Text><Each of={owner.durable.pendingSend()?.files ?? []}>{file => <Text class="text-xs text-muted-foreground">{file().name}</Text>}</Each></View></If>
        <If when={!!owner.target()}><Text testID="new-session-existing-target" class="text-sm text-muted-foreground">{newSessionText('selectedSession', { id: owner.target()?.id ?? '' })}</Text></If>
      </Scroll>}>{row => <View testID="new-session-send-preview" style={{ paddingHorizontal: nativeDensity().chat.transcript.paddingHorizontal, paddingTop: (props.transparentHeader ? previewMode.headerPaddingTop() : headerInset()) + nativeDensity().chat.transcript.paddingTop + 8 }}>
        {/* Same row geometry as Chat: bubble, its inert footer once landed, then the 28pt user-row gap before the reply. */}
        <NativeSendFlightRow flight={previewFlight} id={row().head.id} hasAttachments={row().head.files.length > 0} render={() => <View style={{ flexShrink: 0 }}>
          <NativeTranscriptBody row={row()} stagedAttachmentPreview sendFlight={previewFlight} target={previewTarget} current={current} renderCard={() => null} />
          <NativeProvisionalUserActions message={() => row().head} concealed={previewFlight.hidden(row().head.id)} />
        </View>} />
        <View style={{ marginTop: 28 }}>
          <NativeTurnHeader message={row().head} modelName={getProviderModelDisplayName(catalog.providers().find(provider => provider.id === row().head.providerID), row().head.modelID)} />
          <NativeSessionReplyStatus presentation={previewStatus} current={current} />
        </View>
      </View>}</If>
      </View>
      <View class="px-3 pt-2" style={{ ...nativeDensity().chat.composerOuter, paddingBottom: keyboardFrame().height > 0 ? 'calc(env(keyboard-inset-height) + 12px)' : 'calc(env(safe-area-inset-bottom) + 16px)' }}>
        {/* Chat has no target bar; it leaves on send so the flying bubble is never covered and the handoff keeps the composer still. */}
        <If when={!preview() && !owner.submitting()}><View class="mb-1.5 px-0.5 flex-row items-center gap-1.5">
          <Button testID="new-session-project" class={pickerChip} style={{ maxWidth: '46%' }} hitSlop={{ top: 8, bottom: 4 }} disabled={!selectionEnabled()}
            accessibilityLabel={`${owner.project.name || t('sessions.scheduledTasks.dialog.error.chooseProjectFirst')}${owner.directory ? ` ${owner.directory}` : ''}`} onPress={() => openPanel('project')}>
            <If when={!!remote} else={<NativeProjectIcon project={owner.project} active={current()} size={14} fallback={<Icon name="folder" size={14} />} />}><Icon name="computer" size={14} /></If>
            <Text class="text-foreground" style={pickerLabelStyle}>{owner.project.name || t('sessions.scheduledTasks.dialog.error.chooseProjectFirst')}</Text>
          </Button>
          <If when={!!remote}><Text testID="new-session-remote-host" class="min-w-0 shrink text-muted-foreground" style={pickerLabelStyle}>{owner.remoteProject?.hostLabel}</Text></If>
          <If when={!!branchRoot && (!!branches.branch() || branches.chipError())}>
            <Button testID="new-session-branch" class={pickerChip} style={{ maxWidth: '50%' }} hitSlop={{ top: 8, bottom: 4 }} disabled={!selectionEnabled()}
              accessibilityLabel={branches.branch() || t('chat.chatInput.branch')} onPress={() => openPanel('branch')}>
              <Icon name="git-branch" size={14} /><Text class="text-foreground" style={pickerLabelStyle}>{branches.branch() || t('chat.chatInput.branch')}</Text>
            </Button>
          </If>
        </View></If>
        <NativeSessionComposer inputID="new-session-composer" attachID="new-session-attach"
          surfaceRef={node => anchor.set(node)} editorRef={node => { editor = node; }} onFocus={() => { editorFocused = true; }} onBlur={() => { editorFocused = false; }} keyboard={keyboard} active={current() && !panel()} decorate={current()}
          value={preview() ? '' : owner.durable.draft()} decorationText={preview() ? '' : owner.durable.draft()} references={preview() ? [] : owner.durable.references()}
          showingSubmittedPreview={!!submittedText()} submittedPreview={<NativeSubmittedComposerText text={submittedText()} multiline />}
          attachments={mode() === 'normal' ? owner.durable.attachments() : undefined}
          label={t(mode() === 'shell' ? 'chat.chatInput.placeholder.shell' : 'chat.chatInput.placeholder.chatCompact')}
          placeholder={t(mode() === 'shell' ? 'chat.chatInput.placeholder.shell' : 'chat.chatInput.placeholder.chatCompact')} readonly={recording() || !current() || !!preview()}
          onChange={event => { if (preview()) return; const value = keyboard.beforeChange(event.value); if (!owner.durable.draft() && mode() === 'normal' && value.startsWith('!')) { mode.set('shell'); owner.setDraftText(value.slice(1)); } else owner.setDraftText(value); keyboard.refresh(); }}
           onAttach={kind => { void attach(kind); }} attachDisabled={attachDisabled()}
          dictation={{ id: 'new-session-dictate', recording: recording(), disabled: !current() || owner.submitting(), onPress: () => { void dictate(); } }}
          voiceTouch={voice.touch}
          modeControl={<If when={mode() === 'shell'}><Button testID="new-session-normal-mode" class="min-h-10 px-1" accessibilityLabel={t('settings.common.actions.cancel')} onPress={() => mode.set('normal')}><Text class="text-xs text-foreground">! ×</Text></Button></If>}
          accessories={<View ref={node => { attachmentStrip = node; }} class="flex-row flex-wrap gap-2"><Each of={showDraftAttachments() ? owner.durable.attachments() : []}>{attachment => <NativeAttachmentCard file={attachment()} target={previewTarget} compact current={current} removeDisabled={owner.submitting()} removeTestID={`new-session-remove-attachment-${attachment().name}`} onRemove={() => owner.durable.removeAttachment(attachment())} />}</Each></View>}>
           <NativeNewSessionSelection owner={owner} catalog={catalog} active={selectionEnabled} onOpen={openPanel} onError={() => showError(newSessionText('operationFailed'))} />
          <NativeComposerSend filledWhenDisabled optimistic={!!preview()} hasContent={hasContent()} inFlight={owner.submitting()} disabled={sendDisabled()} onPress={() => { void submit(); }} />
        </NativeSessionComposer>
        <If when={!!keyboard.commandTrigger() && !!anchor() && !panel()}><Overlay testID="new-session-command-panel" anchor={anchor()} placement="top" align="start" offset={8} margin={12} style={{ width: windowSize().width - 24 }} onPressOutside={keyboard.dismiss} onCancel={keyboard.dismiss}><NativeCommandSuggestions scope={owner.durable.scope} keyboard={keyboard} commands={commands()} loadCommands={loadCommands} context={commandContext} /></Overlay></If>
        <If when={!!keyboard.trigger() && !!anchor() && !panel()}><Overlay testID="new-session-reference-panel" anchor={anchor()} placement="top" align="start" offset={8} margin={12} style={{ width: windowSize().width - 24 }} onPressOutside={keyboard.dismiss} onCancel={keyboard.dismiss}><NativeReferencePicker scope={owner.durable.scope} keyboard={keyboard} open query={keyboard.trigger()?.query} request={request} onClose={keyboard.dismiss} /></Overlay></If>
      </View>
    </>}><View testID="new-session-transferred" class="p-5 gap-3"><Text class="text-sm text-muted-foreground">{newSessionText('handedOff')}</Text></View></If>
    {voice.overlay}
    <NativeNewSessionModal value={panel()} active={selectionEnabled} dismissible={!branchBusy()} onClose={() => panel.set(null)} onDismissing={restoreModelPanelKeyboard} onDismiss={value => {
      if (value === 'model' && openProvidersRequested) {
        openProvidersRequested = false; restoreModelKeyboard = false;
        if (selectionEnabled() && !panel()) props.onOpenProviders?.(owner.directory);
        return;
      }
      restoreModelPanelKeyboard(value);
      if (value !== 'project' && value !== 'branch') return;
      if (addProjectRequested) { addProjectRequested = false; if (selectionEnabled() && !panel()) addingProject.set(true); return; }
      const choice = pendingProject; pendingProject = undefined;
      if (choice && selectionEnabled() && !panel() && (choice.directory !== owner.directory || choice.project?.id !== (owner.project.id || undefined) || JSON.stringify(choice.remote?.remote) !== JSON.stringify(remote))) void props.onChangeProject(choice.project, choice.directory, choice.remote);
    }} height={pickerSheetHeight(windowSize().height, safeArea())}>{(value, active, close, sheet) => <>
      <If when={value === 'model' || value === 'agent'}><ChatModels draft={owner} initialTab={value === 'agent' ? 'agent' : 'model'} active={active} onDone={close} onOpenProviders={!remote && props.onOpenProviders ? () => { if (active()) { openProvidersRequested = true; close(); } } : undefined} sheet={sheet} embedded /></If>
      <If when={value === 'project'}><NewSessionProjects owner={owner} sheet={sheet} projects={props.projects} current={active} onChoose={async (project, directory, remote) => { if (active()) { pendingProject = { project, directory, remote }; close(); } }}
        onAddProject={() => { if (active()) { addProjectRequested = true; close(); } }} /></If>
      <If when={value === 'branch'}><NewSessionBranches owner={owner} sheet={sheet} catalog={branches} active={active} close={close} onBusy={value => branchBusy.set(value)} onNotice={props.onBranchNotice}
        onChoose={directory => { if (active()) { pendingProject = { project: owner.project.id ? owner.project : undefined, directory, remote: owner.remoteProject && { ...owner.remoteProject, directory, folderId: undefined } }; close(); } }} /></If>
    </>}</NativeNewSessionModal>
    <If when={addingProject()}><ProjectDirectorySheet active={selectionEnabled} onClosed={() => addingProject.set(false)}
      onAdded={project => { void props.onChangeProject(project, getWorkspacePrimaryPath(project)); }}
      onRemoteAdded={draft => { void props.onChangeProject(draft.project, draft.directory, draft); }} /></If>
  </View>;
}

function NativeNewSessionSelection(props: { owner: Ownership['owner']; catalog: ReturnType<typeof createNewSessionCatalog>; active: () => boolean; onOpen: (value: 'agent' | 'model') => void; onError: () => void }) {
  let alive = true, wasActive = false, labelTimer: ReturnType<typeof setTimeout> | undefined;
  const current = () => alive && props.active() && props.owner.current();
  const catalog = props.catalog, pending = signal(false), labelVisible = signal(false);
  const primaryAgents = computed(() => catalog.agents().map(agent => ({ name: text(agent.name), mode: agent.mode === 'primary' ? 'primary' as const : agent.mode === 'all' ? 'all' as const : undefined })));
  async function applyDefaults() {
    const selection = props.owner.selection();
    // Selections saved before agent projection hold the display label ("Plan"); the server needs the id.
    const stored = selection.agent ? findDraftAgent(catalog.agents(), selection.agent) : undefined, canonical = stored && text(stored.name) !== selection.agent ? text(stored.name) : undefined;
    if (!current() || (selection.agent && selection.model && !canonical) || props.owner.phase() !== 'draft' || props.owner.submitting() || catalog.error() || !catalog.agents().length) return;
    const defaults = defaultDraftSelection(catalog.agents(), catalog.providers(), catalog.preferences(), catalog.opencode());
    // Fill only what is missing; a remembered/explicit pick always wins.
    const agent = canonical ?? selection.agent ?? defaults.agent, model = selection.model ?? defaults.model;
    const next = { ...(agent ? { agent } : {}), ...(model ? { model } : {}) };
    if (!next.agent && !next.model) return;
    try { await props.owner.select(next); } catch { /* A concurrent explicit pick wins; the next load retries. */ }
  }
  async function load() { await catalog.load('agent'); if (current() && !catalog.error()) await catalog.load('model'); if (current() && !catalog.error()) await catalog.loadOpencode(); await applyDefaults(); }
  async function cycle() {
    if (!current() || pending()) return;
    pending.set(true);
    try {
      if (!catalog.resolved() || catalog.error()) await load();
      if (!current()) return;
      if (catalog.error()) throw new Error('catalog-unavailable');
      const previous = props.owner.selection().agent, next = getCycledPrimaryAgentName(primaryAgents(), previous);
      if (!next) return;
      await props.owner.select(agentDraftSelection(props.owner.selection(), next, catalog.agents(), catalog.providers()));
      if (!current() || !previous || previous === next) return;
      if (labelTimer) clearTimeout(labelTimer);
      labelVisible.set(true); labelTimer = setTimeout(() => { labelTimer = undefined; if (alive) labelVisible.set(false); }, 1000);
    } catch { if (current()) props.onError(); }
    finally { if (alive) pending.set(false); }
  }
  effect(() => {
    if (!current()) { wasActive = false; labelVisible.set(false); if (labelTimer) clearTimeout(labelTimer); labelTimer = undefined; }
    else if (!wasActive) { wasActive = true; untracked(() => { void load(); }); }
  });
  cleanup(() => { alive = false; if (labelTimer) clearTimeout(labelTimer); });
  const agent = () => props.owner.selection().agent ?? '';
  const agentLabel = () => agent() ? getAgentDisplayName(primaryAgents(), agent()) : t('chat.modelControls.selectAgent');
  const model = computed(() => {
    const selected = props.owner.selection().model;
    return { providerID: selected?.providerID ?? '', modelID: selected?.id ?? '', variant: selected?.variant };
  });
  const modelLabel = () => getProviderModelDisplayName(catalog.providers().find(provider => provider.id === model().providerID), model().modelID) || t('chat.modelControls.selectModel');
  return <NativeComposerSelectionControls agentID="new-session-agent" modelID="new-session-model" agent={agent()} agentLabel={agentLabel()} agentAccessibilityLabel={agentLabel()}
    agentLabelVisible={labelVisible()} agentDisabled={!current() || pending()} model={model()} modelLabel={modelLabel()}
    modelLoading={false} modelUnavailable={false} modelDisabled={!current()} onCycle={() => { void cycle(); }} onOpen={value => { if (current()) props.onOpen(value); }} />;
}

function NativeNewSessionStarters(props: { owner: Ownership['owner']; active: () => boolean; visible: () => boolean; onSubmit: (item: StarterItem, source?: ViewRef | null) => void; onGestureActiveChange?: (active: boolean) => void }) {
  const global = signal<DraftStarterRef[]>([]), project = signal<DraftStarterRef[]>([]), commands = signal<Row[]>([]), skills = signal<Row[]>([]);
  const globalReady = signal(false), projectReady = signal(false), loading = signal(false), catalogBusy = signal(false), saving = signal(false);
  const notice = signal<ToastMessage | null>(null);
  const expanded = signal(false), overflow = signal(false);
  const drag = signal<{ id: string; dx: number; dy: number; over: string | null; rects: StarterRect[]; hidden: Set<string>; shifts: Map<string, { x: number; y: number }> } | null>(null);
  const refs = new Map<string, ViewRef>();
  const chipRects = signal(new Map<string, StarterRect>());
  let alive = true, wasActive = false, timer: ReturnType<typeof setTimeout> | undefined, gesture = 0, suppressed = false, origin: { x: number; y: number } | undefined;
  let layout: { width: number; height: number } | undefined;
  let touchActive = false, pressedID: string | undefined, measuredItems: StarterItem[] | undefined;
  const current = () => alive && props.active() && props.owner.current();
  const chipsActive = () => current() && props.visible();
  const chipVisible = (id: string) => { const rect = chipRects().get(id); return expanded() || !!rect && rect.y >= 0 && rect.y + rect.height <= 28; };
  const hasProject = !!props.owner.project.id && !!props.owner.project.path;
  const canWrite = (group: StarterGroup) => group === 'global' ? globalReady() : projectReady();
  const items = computed(() => [...resolveStarters(global(), 'global', commands(), skills(), t), ...resolveStarters(project(), 'project', commands(), skills(), t)]);
  async function send(path: string, method?: string, body?: unknown) {
    if (!current()) throw new Error('new-session-stale-starters');
    const result = await props.owner.captureOperation().request(path, method, body);
    if (!current()) throw new Error('new-session-stale-starters');
    return result;
  }
  async function projectConfig() {
    const home = record(await send('/api/fs/home'));
    const location = projectStarterLocation(text(home.home), props.owner.project.path);
    const raw = await send(`/api/fs/read?path=${encodeURIComponent(location.path)}&optional=true`);
    const config = projectStarterConfig(raw);
    if (typeof raw === 'string' && !raw.trim()) return { location, config: projectStarterConfig(await send(`/api/fs/read?path=${encodeURIComponent(location.legacy)}&optional=true`)) };
    return { location, config };
  }
  async function loadCatalog() {
    if (!current() || catalogBusy()) return;
    catalogBusy.set(true);
    const directory = encodeURIComponent(props.owner.directory);
    const results = await Promise.allSettled([send(`/api/config/commands/metadata?directory=${directory}`, 'POST', { catalog: true }), send(`/api/config/skills?summary=true&directory=${directory}`)]);
    if (!current()) { if (alive) catalogBusy.set(false); return; }
    const [commandResult, skillResult] = results;
    const commandRows = commandResult.status === 'fulfilled' ? record(commandResult.value).commands : undefined;
    const skillRows = skillResult.status === 'fulfilled' ? record(skillResult.value).skills : undefined;
    if (Array.isArray(commandRows)) commands.set(commandRows.map(record));
    if (Array.isArray(skillRows)) skills.set(skillRows.map(record));
    catalogBusy.set(false);
  }
  async function load() {
    if (!current() || loading()) return;
    loading.set(true);
    const results = await Promise.allSettled([send('/api/config/settings'), hasProject ? projectConfig() : null]);
    if (!current()) { if (alive) loading.set(false); return; }
    const shared = results[0], scoped = results[1];
    if (shared.status === 'fulfilled' && pickerPreferences(shared.value)) { global.set(globalStarterRefs(record(shared.value))); globalReady.set(true); }
    if (scoped.status === 'fulfilled') { project.set(scoped.value ? sanitizeStarterRefs(scoped.value.config.draftStarters) : []); projectReady.set(true); }
    loading.set(false);
    if ([...global(), ...project()].some(ref => ref.type === 'skill' || !getBuiltInStarter(ref.name))) await loadCatalog();
  }
  async function persist(group: StarterGroup, update: (previous: DraftStarterRef[]) => DraftStarterRef[], active: () => boolean = current) {
    if (!current() || !active() || saving() || !canWrite(group)) return;
    saving.set(true); notice.set(null);
    try {
      if (group === 'global') {
        const settings = pickerPreferences(await send('/api/config/settings'));
        if (!active()) return;
        if (!settings) throw new Error('invalid-settings');
        const next = update(globalStarterRefs(settings));
        const result = record(await send('/api/config/settings', 'PUT', { draftStarters: next }));
        if (result.ok === false || result.success === false) throw new Error('save-failed');
        global.set(next);
      } else {
        if (!hasProject) return;
        const { location, config } = await projectConfig(), next = update(sanitizeStarterRefs(config.draftStarters));
        if (!active()) return;
        const made = record(await send('/api/fs/mkdir', 'POST', { path: location.directory }));
        if (!active()) return;
        if (made.success !== true) throw new Error('mkdir-failed');
        const result = record(await send('/api/fs/write', 'POST', { path: location.path, content: JSON.stringify({ ...config, draftStarters: next, projectPath: location.root }, null, 2) }));
        if (result.success !== true) throw new Error('save-failed');
        project.set(next);
      }
    } catch { if (current() && active()) notice.set({ kind: 'error', title: newSessionText('operationFailed') }); }
    finally { if (alive) saving.set(false); }
  }
  function cancelDrag() { const held = !!origin; gesture++; if (timer) clearTimeout(timer); timer = undefined; origin = undefined; drag.set(null); if (held) props.onGestureActiveChange?.(false); }
  async function beginDrag(item: StarterItem, ticket: number) {
    const measured = await Promise.all([...items().map(item => item.id), STARTER_TRASH].map(async id => { const size = await refs.get(id)?.measure(); return size ? { id, x: size.pagePosition.x, y: size.pagePosition.y, width: size.bounds.size.width, height: size.bounds.size.height } : null; }));
    if (!chipsActive() || ticket !== gesture || !origin) { if (ticket === gesture) cancelDrag(); return; }
    const rects = measured.filter((rect): rect is StarterRect => !!rect), own = rects.find(rect => rect.id === item.id);
    if (!own) { cancelDrag(); return; }
    const hidden = new Set(rects.filter(rect => rect.id !== STARTER_TRASH && !chipVisible(rect.id)).map(rect => rect.id));
    if (hidden.has(item.id)) { cancelDrag(); return; }
    suppressed = true; drag.set({ id: item.id, dx: 0, dy: 0, over: item.id, rects: rects.filter(rect => !hidden.has(rect.id)), hidden, shifts: new Map() });
  }
  function startDrag(item: StarterItem, x: number, y: number) {
    cancelDrag(); touchActive = true; pressedID = item.id; suppressed = true;
    if (!chipsActive() || !chipVisible(item.id) || saving()) return;
    suppressed = false;
    origin = { x, y }; props.onGestureActiveChange?.(true); const ticket = gesture;
    timer = setTimeout(() => { timer = undefined; suppressed = true; void beginDrag(item, ticket).catch(() => { if (ticket === gesture) cancelDrag(); }); }, 200);
  }
  function moveDrag(x: number, y: number, fingers: number) {
    if (!origin) return;
    if (fingers > 1) { suppressed = true; cancelDrag(); return; }
    const dx = x - origin.x, dy = y - origin.y, active = drag();
    if (!active) { if (Math.hypot(dx, dy) > 6) { suppressed = true; cancelDrag(); } return; }
    const own = active.rects.find(rect => rect.id === active.id)!;
    const over = closestStarter(active.rects, own, dx, dy);
    drag.set({ ...active, dx, dy, over, shifts: over === active.over ? active.shifts : starterShifts(active.id, over, active.rects) });
  }
  function finishDrag(event?: { touches: readonly unknown[] }) {
    if (event && event.touches.length > 0) { touchActive = true; suppressed = true; cancelDrag(); return; }
    touchActive = false;
    const active = drag(); cancelDrag();
    if (!active || !chipsActive()) return;
    suppressed = true;
    const item = items().find(item => item.id === active.id);
    if (!item || !active.over) return;
    if (active.over === STARTER_TRASH) void persist(item.group, refs => refs.filter(ref => starterKey(ref) !== starterKey(item.ref)), chipsActive);
    else if (active.over !== active.id && active.over.startsWith(`${item.group}:`)) void persist(item.group, refs => moveStarter(refs, item.group, active.id, active.over!), chipsActive);
  }
  function layoutChips(next: { width: number; height: number }) {
    if (layout && (next.width !== layout.width || next.height !== layout.height) && origin) { suppressed = true; cancelDrag(); }
    layout = { width: next.width, height: next.height };
    const more = next.height > 32; overflow.set(more); if (!more && expanded()) expanded.set(false);
  }
  function layoutChip(id: string, bounds: { origin: { x: number; y: number }; size: { width: number; height: number } }) {
    const next = { id, x: bounds.origin.x, y: bounds.origin.y, width: bounds.size.width, height: bounds.size.height }, previous = chipRects().get(id);
    if (previous && previous.x === next.x && previous.y === next.y && previous.width === next.width && previous.height === next.height) return;
    if (origin) { suppressed = true; cancelDrag(); }
    const rects = new Map(chipRects()); rects.set(id, next); chipRects.set(rects);
  }
  function pressStarter(item: StarterItem) {
    if (suppressed || !chipsActive() || !chipVisible(item.id) || saving() || pressedID && pressedID !== item.id) return;
    const currentItem = items().find(next => next.id === item.id);
    if (!currentItem) return;
    suppressed = true; props.onSubmit(currentItem, refs.get(currentItem.id));
  }
  const translation = (id: string) => { const active = drag(); return !active ? { x: 0, y: 0 } : active.id === id ? { x: active.dx, y: active.dy } : active.shifts.get(id) ?? { x: 0, y: 0 }; };
  effect(() => {
    const next = items();
    untracked(() => {
      if (measuredItems && measuredItems !== next && origin) { suppressed = true; cancelDrag(); }
      measuredItems = next;
      const ids = new Set(next.map(item => item.id)), previous = chipRects();
      for (const id of refs.keys()) if (id !== STARTER_TRASH && !ids.has(id)) refs.delete(id);
      if ([...previous.keys()].some(id => !ids.has(id))) chipRects.set(new Map([...previous].filter(([id]) => ids.has(id))));
    });
  });
  effect(() => {
    const active = props.active(), enabled = chipsActive();
    untracked(() => { if (!active) wasActive = false; else if (!wasActive) { wasActive = true; void load(); } if (!enabled) { suppressed = true; cancelDrag(); } });
  });
  cleanup(() => { alive = false; suppressed = true; cancelDrag(); refs.clear(); });
  return <>
    <If when={props.visible()}><View class="mt-8 w-full gap-2" style={{ maxWidth: 448 }}>
      <View class="flex-row items-start gap-0.5">
        <View class="flex-1" style={{ maxHeight: expanded() ? undefined : 28, overflow: expanded() || !!drag() ? 'visible' : 'hidden' }}><View class="flex-row flex-wrap items-center justify-center gap-0.5" onLayout={event => layoutChips(event.bounds.size)}><Each of={items()}>{item => <View ref={ref => refs.set(item().id, ref)} onLayout={event => layoutChip(item().id, event.bounds)} accessibilityElementsHidden={!chipVisible(item().id)} style={{ zIndex: drag()?.id === item().id ? 10 : 0, opacity: !chipVisible(item().id) ? 0 : drag()?.id === item().id ? 0.6 : 1, pointerEvents: !chipVisible(item().id) ? 'none' : 'auto', transform: [{ translateX: translation(item().id).x }, { translateY: translation(item().id).y }], transitionProperty: 'transform', transitionDuration: drag()?.id === item().id ? 0 : 200, transitionTimingFunction: 'ease' }} onTouchStartCapture={event => { if (event.touches.length > 1) { touchActive = true; pressedID = undefined; suppressed = true; cancelDrag(); } else startDrag(item(), event.pageX, event.pageY); }} onTouchMoveCapture={event => moveDrag(event.pageX, event.pageY, event.touches.length)} onTouchEndCapture={finishDrag} onTouchCancel={() => { touchActive = false; suppressed = true; cancelDrag(); }} onMoveShouldSetResponderCapture={() => !!drag()} onResponderGrant={() => true} onResponderMove={event => moveDrag(event.pageX, event.pageY, event.touches.length)} onResponderRelease={finishDrag} onResponderTerminate={() => { touchActive = false; suppressed = true; cancelDrag(); }} onResponderTerminationRequest={() => !drag()} onBlur={() => { suppressed = true; cancelDrag(); }}>
          <Button testID={`new-session-preset-${item().submitText.startsWith('/') ? item().submitText.slice(1) : `skill-${item().ref.name}`}`} class="h-7 px-2 flex-row items-center gap-1 rounded-md active:bg-accent disabled:opacity-40" disabled={!chipsActive() || !chipVisible(item().id) || saving()} onPressDown={() => { if (!touchActive && chipsActive() && chipVisible(item().id) && !saving()) { pressedID = item().id; suppressed = false; } }} onPress={() => pressStarter(item())}><View style={{ opacity: 0.6 }}><Icon name={item().icon} size={12} color={token('muted-foreground')} /></View><Text class="text-xs text-muted-foreground">{item().label}</Text></Button>
        </View>}</Each></View></View>
        <If when={overflow() || expanded()}><Button testID="new-session-presets-expand" class="size-6 rounded-md items-center justify-center active:bg-accent" hitSlop={6} accessibilityLabel={t(expanded() ? 'chat.draftStarters.collapse' : 'chat.draftStarters.expand')} onPress={() => { if (!chipsActive() || saving()) return; if (touchActive) suppressed = true; cancelDrag(); expanded.set(!expanded()); }}><Icon name={expanded() ? 'arrow-up-s' : 'arrow-down-s'} size={14} /></Button></If>
        <View ref={ref => refs.set(STARTER_TRASH, ref)} class="absolute -top-8 right-0 h-8 w-9" style={{ pointerEvents: 'none' }}><If when={!!drag()}><View testID="new-session-presets-trash" accessibilityLabel={t('chat.draftStarters.remove')} class="flex-1 items-center justify-center rounded-md"><Icon name="delete-bin" size={14} color={token(drag()?.over === STARTER_TRASH ? 'destructive' : 'muted-foreground')} /></View></If></View>
      </View>
     </View></If>
     <NativeToast testID="new-session-presets-write-notice" message={notice()} active={props.active()} />
  </>;
}

function NewSessionProjects(props: { owner: Ownership['owner']; sheet: ModelPickerSheet; projects: () => Project[]; current: () => boolean; onChoose: (project: Project | undefined, directory: string, remote?: RemoteProjectDraftTarget) => Promise<void>; onAddProject: () => void }) {
  const directory = signal(props.owner.directory), pending = signal(false), search = signal('');
  const remoteProjects = signal<ReturnType<typeof remoteProjectEntries>['entries']>([]);
  const operation = captureHostOperation();
  if (operation.scope) void operation.request('/api/hosts').then(value => {
    if (operation.current() && props.current()) remoteProjects.set(remoteProjectEntries(value).entries);
  }).catch(() => {});
  const results = computed(() => scoreByFuzzyQuery(props.projects(), search().trim(), project => [project.name, ...getWorkspacePaths(project)]).map(entry => entry.item));
  const remoteResults = computed(() => scoreByFuzzyQuery(remoteProjects(), search().trim(), ({ project, host }) => [project.label || nameOf(project.path), project.path, host?.name ?? '']).map(entry => entry.item));
  async function choose(project: Project | undefined, path: string, remote?: RemoteProjectDraftTarget) { if (!props.current() || pending() || !path.trim()) return; pending.set(true); try { await props.onChoose(project, path.trim(), remote); } finally { pending.set(false); } }
  function chooseDirectory() {
    const path = normalizeWorkspacePath(directory());
    const match = (project: Project) => getWorkspacePaths(project).reduce((size, root) => path === root || path.startsWith(root === '/' ? '/' : `${root}/`) ? Math.max(size, root.length) : size, 0);
    const current = props.owner.project;
    if (current.id && (path === normalizeWorkspacePath(props.owner.directory) || match(current))) {
      const remote = props.owner.remoteProject;
      void choose(current, path, remote && { ...remote, directory: path, folderId: path === remote.directory ? remote.folderId : undefined }); return;
    }
    if (props.owner.remoteProject) return;
    const matches = props.projects().map(project => ({ project, size: match(project) })).filter(entry => entry.size > 0).sort((a, b) => b.size - a.size);
    const project = matches[0]?.size !== matches[1]?.size ? matches[0]?.project : undefined;
    void choose(project ?? { id: '', name: nameOf(path), path }, path);
  }
  return <View class="flex-1 px-4 gap-3">
    <View class="pt-3"><NativeModelPickerHandle sheet={props.sheet} />
    <NativeSheetSearch compact testID="new-session-project-search" value={search()} readonly={!props.current()}
      placeholder={t('chat.chatInput.draftPicker.searchProjects')} accessibilityLabel={t('chat.chatInput.draftPicker.searchProjects')}
      registration={<NativeNewSessionInputAX field="project" label={t('chat.chatInput.draftPicker.searchProjects')} />}
      onChange={event => { if (props.current()) search.set(event.value); }} onClear={() => search.set('')} /></View>
    <Scroll class="flex-1" keyboardShouldPersistTaps="handled" contentClass="pb-4" contentStyle={props.sheet.native ? { paddingBottom: 16 + props.sheet.clippedBottom() } : undefined}>
      <If when={results().length > 0}><View class="rounded-2xl bg-card overflow-hidden px-1 py-1">
      <Each of={results()}>{project => <Button testID={`new-session-project-${project().id}`} class="min-h-[64px] px-3 py-2 gap-3 flex-row items-center rounded-xl active:bg-accent disabled:opacity-40"
        disabled={!props.current() || pending()} selected={!props.owner.remoteProject && project().id === props.owner.project.id} onPress={() => { void choose(project(), !props.owner.remoteProject && project().id === props.owner.project.id ? props.owner.directory : getWorkspacePrimaryPath(project())); }}>
        <NativeProjectIcon project={project()} active={props.current()} size={20} fallback={<Icon name="folder" size={20} />} />
        <View class="flex-1 min-w-0 gap-1"><Text class="text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{project().name}</Text><Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{getWorkspacePrimaryPath(project())}</Text></View>
        <If when={!props.owner.remoteProject && project().id === props.owner.project.id}><Icon name="check" size={16} /></If>
      </Button>}</Each></View></If>
      <Each of={remoteResults()} key={entry => entry.key}>{value => {
        const entry = value(), hostLabel = entry.host?.name ?? entry.project.hostId, label = entry.project.label || nameOf(entry.project.path);
        return <Button testID={`new-session-remote-project-${entry.project.id}`} class="min-h-[64px] px-3 py-2 gap-3 flex-row items-center rounded-xl active:bg-accent disabled:opacity-40" disabled={!props.current() || pending() || !entry.online} onPress={() => {
          if (!entry.target) return;
          const draft = remoteProjectDraft(entry.project, entry.target, hostLabel);
          void choose(draft.project, draft.directory, draft);
        }}><Icon name="computer" size={20} /><View class="flex-1 min-w-0 gap-1"><Text class="text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{label}</Text><Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{hostLabel} · {entry.project.path}</Text></View></Button>;
      }}</Each>
      <If when={search().trim() && !results().length && !remoteResults().length}><Text class="p-3 text-sm text-muted-foreground">{t('commandPalette.empty.noResults')}</Text></If>
    </Scroll>
    <ModelPickerFooter sheet={props.sheet} nativeClass="px-4">{() => <View class="gap-1 pt-2" style={{ paddingBottom: 12 + (keyboardFrame().height > 0 ? 0 : safeArea().bottom) }}><View class="flex-row gap-2">
      <Input testID="new-session-directory" class="flex-1 min-h-11 rounded-xl bg-card px-3 text-foreground android:placeholder:text-foreground/70" value={directory()} onChange={event => directory.set(event.value)} readonly={!props.current()}
        placeholder={t('directoryExplorerDialog.pathInput.placeholder')} accessibilityLabel={t('directoryExplorerDialog.pathInput.placeholder')} autoCapitalize="none" autoCorrect={false} />
      <NativeNewSessionInputAX field="directory" label={t('directoryExplorerDialog.pathInput.placeholder')} />
      <Button testID="new-session-directory-choose" class={action} disabled={!props.current() || pending() || !directory().trim()} onPress={chooseDirectory}><Text class="text-foreground">{t('directoryExplorerDialog.footer.select')}</Text></Button>
    </View>
      <Button testID="new-session-add-project" class="min-h-11 px-2 flex-row items-center gap-2 rounded-xl active:bg-accent disabled:opacity-40" disabled={!props.current() || pending()} onPress={props.onAddProject}>
        <Icon name="folder-add" size={16} /><Text class="text-sm text-foreground">{t('chat.chatInput.draftPicker.newProject')}</Text>
      </Button>
    </View>}</ModelPickerFooter>
  </View>;
}

function NewSessionRecovery(props: { owner: Ownership['owner']; current: () => boolean; pending: () => boolean; perform: (work: () => Promise<unknown>) => Promise<void> }) {
  const sessionID = signal(''), candidates = signal<Session[]>([]), loading = signal(false);
  async function load() {
    await props.perform(async () => {
      const captured = props.owner.captureOperation();
      loading.set(true);
      try { const sessions = sessionsFrom(await captured.request('/api/yuri/session-index')); if (props.current() && captured.current()) candidates.set(sessions.filter(session => session.directory === props.owner.directory).slice(0, 20)); }
      finally { loading.set(false); }
    });
  }
  return <View testID="new-session-create-unknown" class="rounded-2xl bg-card p-4 gap-3"><Text role="alert" class="text-base font-semibold text-foreground">{newSessionText('unknownTitle')}</Text><Text class="text-sm text-muted-foreground">{newSessionText('unknownBody')}</Text><Text testID="new-session-stable-id" class="text-xs text-muted-foreground">{props.owner.inputID()}</Text><Button testID="new-session-recovery-refresh" class={action} disabled={!props.current() || props.pending() || loading()} onPress={() => { void load(); }}><Text class="text-foreground">{newSessionText('reviewSessions')}</Text></Button><Each of={candidates()}>{session => <Button testID={`new-session-recovery-candidate-${session().id}`} class={action + ' items-start'} disabled={props.pending()} selected={sessionID() === session().id} onPress={() => sessionID.set(session().id)}><Text class="text-foreground">{session().title}</Text><Text class="text-xs text-muted-foreground">{session().id}</Text></Button>}</Each><Input testID="new-session-recovery-id" class="min-h-11 rounded-xl bg-secondary px-3 text-foreground android:placeholder:text-foreground/70" value={sessionID()} onChange={event => sessionID.set(event.value)} autoCapitalize="none" autoCorrect={false} placeholder={newSessionText('recoveryID')} accessibilityLabel={newSessionText('recoveryID')} /><Button testID="new-session-recovery-use" class={action} disabled={!props.current() || props.pending() || !sessionID().trim()} onPress={() => { void props.perform(() => props.owner.recoverCreatedSession(sessionID())); }}><Text class="text-foreground">{newSessionText('recoveryChoose')}</Text></Button></View>;
}
