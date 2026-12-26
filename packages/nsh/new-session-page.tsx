import { mobilePressClass } from './mobile-press-motion';
import { batch, cleanup, computed, createMotion, effect, Keyboard, keyboardFrame, lifecycle, Overlay, platform, reduceMotion, safeArea, signal, Scroll, Text, token, untracked, View, windowSize, type InputRef, type JSX, type ViewRef } from 'nsh';
import { Button, Input } from 'nsh/base';
import { NativeInlineVoiceComposer } from './chat-hold-to-talk-view';
import { getAgentDisplayName, getCycledPrimaryAgentName } from '../ui/src/components/chat/mobileControlsUtils';
import { getProviderModelDisplayName } from '../ui/src/lib/modelDisplay';
import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';
import { getWorkspacePaths, getWorkspacePrimaryPath, isBlankWorkspace, isMultiPathWorkspace, normalizeWorkspacePath } from '../ui/src/lib/workspacePaths';
import { nativeDensity } from './appearance';
import { createNativeSendFlight, NativeSendFlightRow, NativeSubmittedComposerText, type NativeSendFlightSource } from './assistants-send-flight';
import { NativeAttachmentCard } from './attachment-card';
import { createAttachmentPick } from './attachment-pick';
import { clampAttachmentsToLimit, discardLocalAttachments, MAX_DRAFT_ATTACHMENTS, pickedAttachmentsFrom, remainingAttachmentSlots } from './attachments';
import { catalogHydrationRevision, stableCatalogScope } from './catalog-persistence';
import { NativeComposerSelectionControls } from './chat-composer-selection';
import { createComposerOutsideTap } from './chat-chrome';
import { chatHeaderLayout } from './chat-header-layout';
import { createChatModeAdapter } from './chat-mode';
import { ChatModels } from './chat-models';
import { pickerPreferences, pickerSheetHeight } from './chat-models-helpers';
import { createNativeComposerCommandRouter, tryEnterNativeShellMode } from './composer-command-router';
import { NativeCommandSuggestions } from './composer-controls';
import { createNativeReferenceKeyboard } from './composer-reference-keyboard-native';
import { localSessionReferenceCandidates } from './composer-references';
import { NativeReferencePicker } from './composer-references-controls';
import { NativeComposerSend } from './composer-send';
import { DesktopChromeSlot } from './desktop-chrome-slot';
import { bindChatAmbientBackdropSession, ChatAmbientBackdrop } from './chat-ambient-backdrop';
import type { ChatAmbientBackdropId } from '../ui/src/lib/chatAmbientBackdrop';
import { WelcomeHeroArtwork } from './welcome-hero-artwork';
import { NativeToast, type ToastMessage } from './error-notice';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive, createStore, createTimeout } from './kit';
import { messageFrom, nameOf, record, rowsFrom, text, type ChatTarget, type Message, type Project, type Row } from './model';
import { ModelPickerFooter } from './model-picker-footer';
import { NativeModelPickerHandle, type ModelPickerSheet } from './model-picker-presentation';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { NavPage } from './navigation-page';
import { detailColumnInset, detailHeaderHeight } from './detail-chat-column';
import { DetailPaneHeader } from './detail-pane-page';
import { inDetailPane, paneSize, wideLayout } from './wide-layout';
import { createNativeNewSessionOwnership, pendingNativeNewSession, type NativeNewSessionPageHandoff } from './new-session';
import { deliverDetachedNewSession } from './new-session-admission';
import { createDraftBranchCatalog, NewSessionBranches } from './new-session-branches';
import { newSessionText } from './new-session-copy';
import { NativeNewSessionModal } from './new-session-modal';
import { NativeNewSessionInputAX } from './new-session-native-owners';
import { createNewSessionCatalog } from './new-session-selection';
import {
  DESKTOP_NEW_SESSION_CHROME_EXIT_DURATION_MS,
  DESKTOP_NEW_SESSION_FLIGHT_SYNC_FALLBACK_MS,
  DESKTOP_NEW_SESSION_GLIDE_DURATION_MS,
  DESKTOP_NEW_SESSION_MESSAGE_FLIGHT_DURATION_MS,
  DESKTOP_NEW_SESSION_SCRIM_ENTER_DURATION_MS,
  DESKTOP_NEW_SESSION_STARTERS_EXIT_DURATION_MS,
  DESKTOP_NEW_SESSION_STATUS_ENTER_DELAY_MS,
  DESKTOP_NEW_SESSION_STATUS_ENTER_DURATION_MS,
  DESKTOP_NEW_SESSION_TRANSITION_EASING,
  DESKTOP_NEW_SESSION_TRANSITION_TIMEOUT_MS,
  measurementToTransitionRect,
  planNewSessionComposerGlide,
  planShellPreviewGlide,
  type DesktopTransitionRect,
} from './new-session-transition';
import { agentDraftSelection, closestStarter, defaultDraftSelection, findDraftAgent, getBuiltInStarter, globalStarterRefs, moveStarter, projectStarterConfig, projectStarterLocation, resolveStarters, sanitizeStarterRefs, STARTER_TRASH, starterKey, starterShifts, type DraftStarterRef, type StarterGroup, type StarterItem, type StarterRect } from './new-session-ui-helpers';
import { createNewSessionVoice } from './new-session-voice';
import { ProjectDirectorySheet } from './project-directory-sheet';
import { NativeProjectIcon } from './projects-icon';
import { configuredProjectIcon } from './projects-presentation';
import { remoteProjectDraft, remoteProjectEntries, type RemoteProjectDraftTarget } from './projects-remote-catalog';
import { native } from './runtime';
import { NativeSessionComposer } from './session-composer';
import { NativeSheetSearch } from './sheet-search';
import { app, captureHostOperation, reportOwnedError } from './state';
import { NativeProvisionalUserActions } from './transcript-actions';
import { NativeTranscriptBody } from './transcript-body';
import { nativeBodyRows } from './transcript-body-model';
import { createNativeReplyStatusPresentation, NativeSessionReplyStatus, NativeTurnHeader } from './transcript-tools-turn';
import { nativeSessionReplyStatus } from './transcript-tools-turn-model';

type Ownership = ReturnType<typeof createNativeNewSessionOwnership>;
const action = () => `min-h-11 px-3 py-2 rounded-xl bg-secondary ${mobilePressClass('control')} disabled:opacity-40 items-center justify-center`;
const projectRowClass = () => `min-h-[64px] px-3 py-2 gap-3 flex-row items-center rounded-xl ${mobilePressClass('row')} disabled:opacity-40`;

export type NativeFirstSendPresentation = { source?: NativeSendFlightSource; sourceInset: number; viewport: { width: number; height: number }; focus: boolean; keyboardHandoff?: number; preview?: Message };
export interface NativeNewSessionPageProps {
  deviceChatPreferences?: Parameters<typeof createNativeNewSessionOwnership>[0]['deviceChatPreferences'];
  project?: Project; directory?: string; initialPrompt?: string; remote?: RemoteProjectDraftTarget;
  sessionMetadata?: Parameters<typeof createNativeNewSessionOwnership>[0]['sessionMetadata'];
  active: boolean; projects?: Project[];
  /** Current active owner only; undefined clears the model but retains directory. */
  onSelection?: (directory: string, selection?: { providerID: string; modelID: string; variant?: string }, agent?: string) => void;
  onOpenChat: (target: ChatTarget, handoff: NativeNewSessionPageHandoff, presentation?: NativeFirstSendPresentation) => void;
  onOpenProviders?: (directory: string) => void; page?: typeof NavPage;
  /** Optional leading action rendered inside DetailPaneHeader when mounted in the wide detail column. */
  headerLeading?: JSX.Element;
  /** Notification only: native NavStack has already popped. Do not pop again. */
  onBack?: () => void;
}

export function NativeNewSessionPage(props: NativeNewSessionPageProps) {
  const Page = props.page ?? NavPage, alive = createActive(() => true, false), current = () => alive() && props.active && lifecycle() === 'active';
  const [state, setState] = createStore({ ownership: null as Ownership | null, switching: false, notice: null as ToastMessage | null, starterGesture: false, branchNotice: null as ToastMessage | null });

  function open(project?: Project, directory?: string, remote?: RemoteProjectDraftTarget) {
    try {
      const pending = pendingNativeNewSession({ project, directory, remote });
      if (pending) { void pending.then(() => { if (alive()) open(project, directory, remote); }); return; }
      const initialDirectory = props.directory ?? getWorkspacePrimaryPath(props.project);
      const sessionMetadata = project?.id === props.project?.id && (directory ?? getWorkspacePrimaryPath(project)) === initialDirectory ? props.sessionMetadata : undefined;
      const next = createNativeNewSessionOwnership({ project, directory, remote, sessionMetadata, active: current, deviceChatPreferences: props.deviceChatPreferences });
      setState('ownership', next);
      // A receipt left in `installed` by an interrupted handoff would freeze Agent/Model forever.
      if (!remote) void next.owner.ready.then(() => next.owner.phase() === 'installed' && !next.transferred() ? next.owner.discardStale() : false).catch(() => {});
    } catch { setState('notice', { kind: 'error', title: t('common.unavailable') }); }
  }
  let userPickedProject = false;
  const explicitTarget = Boolean(props.project || props.directory || props.remote);
  const resolveDefaultProject = () => {
    const projects = props.projects ?? app.projects();
    if (!projects.length) return undefined;
    const activeId = app.activeProjectId?.();
    return (activeId ? projects.find(p => p.id === activeId) : undefined) ?? projects[0];
  };
  // Same default as the WebView draft: active project, then the first one. Only when the caller picked nothing.
  const defaultProject = !explicitTarget ? resolveDefaultProject() : undefined;
  open(props.remote?.project ?? props.project ?? defaultProject, props.remote?.directory ?? props.directory, props.remote);

  let pendingMigratedDraft: string | undefined;
  if (!explicitTarget) {
    effect(() => {
      const entry = state.ownership();
      if (!alive() || userPickedProject || state.switching() || !entry || entry.owner.directory || entry.transferred() || entry.owner.phase() !== 'draft' || entry.owner.submitting()) return;
      const nextProject = resolveDefaultProject();
      if (!nextProject || !getWorkspacePrimaryPath(nextProject)) return;
      untracked(() => {
        const carriedText = entry.owner.durable.draft();
        if (carriedText) pendingMigratedDraft = carriedText;
        void entry.disposePage().catch(() => {});
        if (alive()) open(nextProject, undefined, undefined);
      });
    });
    effect(() => {
      const owner = state.ownership()?.owner;
      if (!pendingMigratedDraft || !current() || !owner || !owner.directory || owner.status() !== 'ready' || owner.durable.status() !== 'ready'
        || owner.phase() !== 'draft' || !owner.operation()?.current()) return;
      const carried = pendingMigratedDraft;
      pendingMigratedDraft = undefined;
      untracked(() => { if (!owner.durable.draftRevision() && !owner.durable.draft() && !owner.durable.pendingSend()) owner.setDraftText(carried); });
    });
  }

  let initialPrompt = props.initialPrompt;
  if (initialPrompt) effect(() => {
    const owner = state.ownership()?.owner;
    if (!initialPrompt || !current() || !owner || owner.status() !== 'ready' || owner.durable.status() !== 'ready'
      || owner.phase() !== 'draft' || !owner.operation()?.current()) return;
    const prompt = initialPrompt;
    initialPrompt = undefined;
    untracked(() => { if (!owner.durable.draftRevision() && !owner.durable.draft() && !owner.durable.pendingSend()) owner.setDraftText(prompt); });
  });

  async function changeProject(project: Project | undefined, directory: string, remote?: RemoteProjectDraftTarget) {
    const previous = state.ownership();
    if (!current() || state.switching() || !previous || previous.owner.phase() !== 'draft' || previous.owner.submitting()) return;
    userPickedProject = true;
    const operation = previous.owner.operation()!;
    setState({ switching: true, notice: null });
    try {
      // Flush before retiring the current partition. Failed persistence keeps the
      // existing page/input instead of silently opening an empty new partition.
      await previous.owner.durable.flush();
      if (!current() || !operation.current()) return;
      await previous.disposePage();
      if (alive() && operation.current()) open(project, directory, remote);
    } catch (failure) { reportOwnedError(failure, { scope: operation.scope, current: () => current() && operation.current() }); }
    finally { if (alive()) setState('switching', false); }
  }
  effect(() => { const entry = state.ownership(); if (current() && entry?.transferred() && entry.released()) open(entry.owner.project.id ? entry.owner.project : undefined, entry.owner.directory, entry.owner.remoteProject); });
  cleanup(() => { void state.ownership()?.disposePage().catch(() => {}); });

  return <Page testID="new-session-page" title={t('mobile.menu.newSession')} headerBackTitle="" headerTransparent headerShadowVisible={false} headerClass="text-foreground tint-foreground" overlayContent class="flex-1 bg-background" popOnSwipe={!current() || !state.starterGesture()} onDismiss={() => { setState('starterGesture', false); void state.ownership()?.disposePage().catch(() => {}); props.onBack?.(); }}>
    <If when={inDetailPane()}><DetailPaneHeader title="" leading={props.headerLeading} /></If>
    <NativeToast testID="new-session-branch-complete" message={state.branchNotice()} active={current()} /><NativeToast testID="new-session-open-notice" message={state.notice()} active={current()} />
    <Each of={state.ownership() ? [state.ownership()!] : []}>{entry => <NewSessionBody ownership={entry()} active={current} visible={() => alive() && props.active} projects={() => props.projects ?? app.projects()} switching={state.switching} onChangeProject={changeProject} onOpenChat={props.onOpenChat} onOpenProviders={props.onOpenProviders} onSelection={props.onSelection} onStarterGestureChange={active => setState('starterGesture', active)} onBranchNotice={message => setState('branchNotice', message)} transparentHeader deviceChatPreferences={props.deviceChatPreferences} />}</Each>
  </Page>;
}

function NewSessionBody(props: { ownership: Ownership; active: () => boolean; visible: () => boolean; projects: () => Project[]; switching: () => boolean; onChangeProject: (project: Project | undefined, directory: string, remote?: RemoteProjectDraftTarget) => Promise<void>; onOpenChat: NativeNewSessionPageProps['onOpenChat']; onOpenProviders?: NativeNewSessionPageProps['onOpenProviders']; onSelection?: NativeNewSessionPageProps['onSelection']; onStarterGestureChange?: (active: boolean) => void; onBranchNotice: (message: ToastMessage) => void; transparentHeader?: boolean; deviceChatPreferences?: NativeNewSessionPageProps['deviceChatPreferences'] }) {
  const ownership = props.ownership, owner = ownership.owner, remote = owner.remoteProject?.remote;
  const request: ReturnType<typeof owner.captureOperation>['request'] = async (path, method, body) => owner.captureOperation().request(path, method, body);
  const [state, setState] = createStore({ panel: null as 'model' | 'agent' | 'project' | 'branch' | null, mode: 'normal' as 'normal' | 'shell', branchBusy: false, addingProject: false, notice: null as ToastMessage | null, pending: false, attaching: false, recording: false, commands: [] as Row[], anchor: null as ViewRef | null, preview: null as ReturnType<typeof nativeBodyRows>[number] | null, resume: false, launchTransition: false });
  let activeBackdropId: ChatAmbientBackdropId | undefined;
  let addProjectRequested = false, openProvidersRequested = false, editor: InputRef | null = null, attachmentStrip: ViewRef | null = null, editorFocused = false, restoreModelKeyboard = false, publishedSelection: string | undefined;
  let rootView: ViewRef | null = null, composerCardRef: ViewRef | null = null, shellPreviewRowRef: ViewRef | null = null;
  let launchSeq = 0, glideMeasureFrame: number | undefined, shellMeasureFrame: number | undefined, onFlightTakeoff: (() => void) | null = null;
  let pendingProject: { project: Project | undefined; directory: string; remote?: RemoteProjectDraftTarget } | undefined;
  const alive = createActive(() => true, false), current = () => alive() && props.active() && owner.current() && !props.switching(), backdropActive = () => alive() && props.visible() && owner.current() && !props.switching();
  const previewTarget: ChatTarget = { kind: 'session', id: 'new-session-draft', title: '', directory: owner.directory, ...(remote ? { remote } : {}) };
  const previewMode = createChatModeAdapter(previewTarget, { transcriptDensity: () => nativeDensity().chat.transcript });
  const embedded = inDetailPane(), columnInset = () => embedded ? detailColumnInset(paneSize().width, false) : 0;
  const headerInset = () => embedded ? detailHeaderHeight(platform.os, safeArea().top) : props.transparentHeader && platform.os === 'ios' ? safeArea().top + chatHeaderLayout.top + chatHeaderLayout.contentHeight : androidNavigationHeaderTopInset();
  const previewFlight = createNativeSendFlight(false), showError = (title: string) => setState('notice', { kind: 'error', title }), showInfo = (title: string) => setState('notice', { kind: 'info', title });
  const welcomeTopChromeMotion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  const welcomeBottomChromeMotion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  const composerGlideMotion = createMotion({ initial: { translateY: 0 } });
  const composerScrimMotion = createMotion({ initial: { opacity: 0 } });
  const previewStatusMotion = createMotion({ initial: { opacity: 0, translateY: 6 } });
  const shellPreviewMotion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  const statusRevealTimer = createTimeout(), flightSyncTimer = createTimeout(), transitionDeadlineTimer = createTimeout();
  const submittedText = () => { const msg = state.preview()?.head; return msg ? previewFlight.composerSnapshot('', true, msg) : ''; };
  const showDraftAttachments = () => { const row = state.preview(); return !row || previewFlight.awaitsReveal(row.head.id); };
  // Chat derives the same establishing label and turn clock for this input ID, so the handoff repaints nothing.
  const previewStatus = createNativeReplyStatusPresentation(() => { const row = state.preview(); return row ? nativeSessionReplyStatus(row, { sending: false, pendingID: row.head.id, establishing: true, live: false, sessionID: '', translate: t }) : null; }, current);
  const attachmentPicker = createAttachmentPick({
    target: previewTarget, current, call: native, busy: value => setState('attaching', value),
    truncated: () => { if (current()) showInfo(t('chat.chatInput.toast.attachmentsTruncated', { max: MAX_DRAFT_ATTACHMENTS })); },
    failed: (phase, failure, retirement) => {
      if (current()) {
        if (/attachment_(file|photo)_limit/.test(String(failure ?? ''))) showInfo(t('chat.chatInput.toast.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }));
        else showError(newSessionText('operationFailed'));
      }
      if (phase === 'cancel' && retirement) reportOwnedError(failure, retirement, 'chat.attachments.retirementPending');
    },
  });
  const selectionEnabled = () => current() && owner.phase() === 'draft' && !owner.submitting();
  const openPanel = (value: 'model' | 'agent' | 'project' | 'branch') => { if (state.panel() === value) return; restoreModelKeyboard = !wideLayout() && value === 'model' && editorFocused && keyboardFrame().height > 0; Keyboard.dismiss(); setState('panel', value); };
  const restoreModelPanelKeyboard = (value: string) => { if (value !== 'model' || state.panel()) return; const shouldRestore = restoreModelKeyboard; restoreModelKeyboard = false; if (!wideLayout() && shouldRestore && selectionEnabled() && !editorFocused) keyboard.focus(); };
  const branchRoot = isBlankWorkspace(owner.project) || isMultiPathWorkspace(owner.project) ? '' : getWorkspacePrimaryPath(owner.project), branches = createDraftBranchCatalog(owner, branchRoot, current);
  const pickerLabelStyle = { fontSize: 11, lineHeight: 14, fontWeight: '500', opacity: 0.8, flexShrink: 1, numberOfLines: 1 } as const;
  const pickerChip = () => `h-[26px] px-1.5 flex-row items-center gap-1.5 rounded-lg ${mobilePressClass('control')} disabled:opacity-40`;
  const catalogScope = stableCatalogScope(app.connection?.(), remote) ?? (remote ? JSON.stringify([app.runtimeScope(), remote]) : app.runtimeScope() ? JSON.stringify(app.runtimeScope()) : undefined);
  const catalog = createNewSessionCatalog(owner.directory, () => alive() && owner.current(), request, catalogScope, !!remote);
  effect(() => {
    if (remote || !props.onSelection || !current()) { publishedSelection = undefined; return; }
    const draftSelection = owner.selection(), model = draftSelection.model;
    const selection = model?.providerID && model.id ? { providerID: model.providerID, modelID: model.id, ...(model.variant !== undefined ? { variant: model.variant } : {}) } : undefined;
    const signature = JSON.stringify([owner.directory, selection, draftSelection.agent]);
    if (signature === publishedSelection) return;
    publishedSelection = signature; untracked(() => props.onSelection?.(owner.directory, selection, draftSelection.agent));
  });
  effect(() => {
    const moving = previewFlight.moving?.() ?? false;
    const pending = previewFlight.pending?.() ?? null;
    const revealed = pending ? (previewFlight.naturalRevealed?.(pending.id) ?? false) : false;
    if (!onFlightTakeoff) return;
    if (moving || revealed || !pending) {
      const cb = onFlightTakeoff;
      onFlightTakeoff = null;
      flightSyncTimer.clear();
      untracked(cb);
    }
  });
  effect(() => { catalogHydrationRevision(); untracked(() => catalog.syncFromCache?.()); });
  function cancelTransitionFrames() {
    if (glideMeasureFrame !== undefined) { cancelAnimationFrame(glideMeasureFrame); glideMeasureFrame = undefined; }
    if (shellMeasureFrame !== undefined) { cancelAnimationFrame(shellMeasureFrame); shellMeasureFrame = undefined; }
  }
  function stopLaunchMotions() {
    onFlightTakeoff = null;
    cancelTransitionFrames();
    flightSyncTimer.clear();
    statusRevealTimer.clear();
    transitionDeadlineTimer.clear();
    welcomeTopChromeMotion.stop();
    welcomeBottomChromeMotion.stop();
    composerGlideMotion.stop();
    composerScrimMotion.stop();
    previewStatusMotion.stop();
    shellPreviewMotion.stop();
  }
  function resetLaunchTransition() {
    launchSeq += 1;
    stopLaunchMotions();
    welcomeTopChromeMotion.opacity.set(1);
    welcomeTopChromeMotion.translateY.set(0);
    welcomeBottomChromeMotion.opacity.set(1);
    welcomeBottomChromeMotion.translateY.set(0);
    composerGlideMotion.translateY.set(0);
    composerScrimMotion.opacity.set(0);
    previewStatusMotion.opacity.set(0);
    previewStatusMotion.translateY.set(6);
    shellPreviewMotion.opacity.set(1);
    shellPreviewMotion.translateY.set(0);
    setState('launchTransition', false);
  }
  const commandContext = { hasSession: false, hasMessages: false, hasNewDraft: true };
  const commandRouter = createNativeComposerCommandRouter({
    read: () => { const op = owner.operation(); return !current() || !op?.current() || owner.phase() !== 'draft' || owner.submitting() || ownership.transferred() || owner.durable.status() !== 'ready' || owner.durable.pendingSend() || owner.durable.queueEdit() ? null : { owner: op, revision: owner.durable.revision(), document: owner.durable.document(), context: commandContext, inputMode: state.mode() }; },
    write: (next, expected) => { if (!current() || owner.operation() !== expected.owner || owner.durable.revision() !== expected.revision) return false; owner.durable.setDocument(next); return true; },
    actions: {
      model: () => openPanel('model'),
      // This route already is the unsent draft. Reopening it is idempotent and
      // must not replace its durable owner, selection, references or attachments.
      new: () => { Keyboard.dismiss(); setState('panel', null); },
    },
    notify: notice => showError(t(notice === 'session-required' ? 'chat.btw.sessionRequired' : notice === 'plain-text-required' ? 'chat.btw.plainTextRequired' : 'common.unavailable')),
    submitPass: presetText => { void submit(presetText); },
  });
  const keyboard = createNativeReferenceKeyboard({ active: () => current() && !state.panel() && state.mode() === 'normal' && !state.recording(), scope: () => owner.durable.scope, text: owner.durable.draft, references: owner.durable.references, attachments: owner.durable.attachments, insert: owner.insertReference, editAttachmentCitations: owner.durable.editAttachmentCitations, chooseCommand: commandRouter.choose, commandActions: () => ['new', 'model', 'compact'], commandOwner: owner.operation });
  const hasContent = () => !!owner.durable.draft().trim() || owner.durable.attachments().length > 0;
  const storageFailed = () => owner.durable.status() === 'error' || owner.error() === 'new-session-restore-failed';
  const sendDisabled = () => !current() || owner.status() === 'loading' || owner.durable.status() === 'loading' || storageFailed() || state.pending() || state.attaching() || state.recording() || keyboard.composing() || !owner.directory || (!hasContent() && owner.phase() === 'draft');
  const voice = createNewSessionVoice({
    remote,
    current, enabled: () => state.mode() === 'normal', canHold: () => owner.durable.draft() === '' && keyboardFrame().height === 0,
    canStart: () => state.mode() === 'normal' && !keyboard.composing() && !state.panel() && !state.addingProject() && !state.preview() && !state.pending() && !state.attaching() && !state.branchBusy() && !ownership.transferred() && owner.status() === 'ready' && owner.phase() === 'draft' && !owner.submitting() && owner.durable.status() === 'ready' && !owner.durable.pendingSend() && !owner.durable.queueEdit(),
    recording: () => state.recording(), setRecording: value => setState('recording', value), draft: owner.durable.draft, draftRevision: owner.durable.draftRevision, attachments: owner.durable.attachments,
    setDraft: owner.setDraftText, send: () => { if (!sendDisabled()) void submit(); }, focus: () => keyboard.focus(), blur: () => editor?.blur(), failed: () => showError(t('chat.dictation.failed')),
  });
  const composerPlaceholder = () => t(state.mode() === 'shell' ? 'chat.chatInput.placeholder.shell' : voice.live() ? 'chat.dictation.listening' : 'chat.dictation.inputPlaceholder');
  effect(() => { owner.operation(); untracked(attachmentPicker.sync); if (current()) return; restoreModelKeyboard = false; setState('panel', null); keyboard.dismiss(); voice.cancel(); void owner.durable.flush().catch(() => {}); });
  cleanup(() => { launchSeq += 1; stopLaunchMotions(); attachmentPicker.dispose(); catalog.dispose(); });
  effect(() => { const op = owner.operation(); if (storageFailed() && current() && op?.current()) untracked(() => reportOwnedError(undefined, { scope: op.scope, current: () => current() && owner.operation() === op && op.current(), retry: owner.retryStorage })); });

  async function perform(work: () => Promise<unknown>) {
    if (!current() || state.pending()) return;
    setState({ pending: true, notice: null });
    try { await work(); }
    catch { if (current() && !storageFailed()) showError(newSessionText('operationFailed')); }
    finally { if (alive()) setState('pending', false); }
  }
  async function submit(presetText?: string, starter?: ViewRef | null) {
    if (!current() || state.pending() || owner.submitting() || ownership.transferred() || state.branchBusy() || keyboard.composing()) return;
    if (owner.phase() === 'draft' && !owner.durable.pendingSend() && !owner.durable.queueEdit() && commandRouter.submit() !== 'pass') return;
    const isShell = state.mode() === 'shell';
    if (isShell && (owner.durable.attachments().length > 0 || owner.durable.references().length > 0)) {
      showError(t('chat.btw.plainTextRequired'));
      return;
    }
    const pressedFiles = owner.durable.pendingSend()?.files ?? owner.durable.attachments(), pressedSource = isShell ? (composerCardRef ?? editor) : pressedFiles.length ? attachmentStrip : starter ?? editor;
    const pressedViewport = windowSize(), pressedMeasurement = (!isShell || embedded) ? pressedSource?.measure().catch(() => null) : undefined, operation = captureHostOperation(remote);
    const animateEmbedded = embedded && !untracked(reduceMotion);
    const beforeRootPromise = embedded ? rootView?.measure().catch(() => null) : undefined;
    const beforeComposerPromise = embedded ? composerCardRef?.measure().catch(() => null) : undefined;
    const draftSnapshot = owner.durable.draft();
    const needsPostClearMeasure = pressedFiles.length > 0 || draftSnapshot.includes('\n') || draftSnapshot.length > 48;
    const dockBottomInset = keyboardFrame().height > 0 ? keyboardFrame().height + 12 : safeArea().bottom + 16;
    const submittedBackdropId = activeBackdropId;
    const keepForeground = async (receipt: Parameters<typeof ownership.transfer>[0]) => { if (current()) return true; await deliverDetachedNewSession(ownership.transfer(receipt, operation), operation, props.deviceChatPreferences); return false; };
    await batch(() => ownership.submit(() => perform(async () => {
      const [beforeRootM, beforeComposerM] = embedded ? await Promise.all([beforeRootPromise ?? null, beforeComposerPromise ?? null]) : [null, null];
      if (!current()) return;
      const beforeRootRect = measurementToTransitionRect(beforeRootM);
      const beforeComposerRect = measurementToTransitionRect(beforeComposerM);
      let launchTransitionPromise: Promise<void> = Promise.resolve();
      let launchStarted = false;
      const startEmbeddedLaunch = (options: { hasPreview: boolean; useBubbleFlight: boolean; useShellGlide: boolean }) => {
        if (!embedded || launchStarted) return;
        launchStarted = true;
        const currentLaunchSeq = ++launchSeq;
        const launchStillActive = () => alive() && launchSeq === currentLaunchSeq;
        setState('launchTransition', true);
        if (!animateEmbedded) {
          welcomeTopChromeMotion.opacity.set(0);
          welcomeBottomChromeMotion.opacity.set(0);
          composerScrimMotion.opacity.set(1);
          previewStatusMotion.opacity.set(1);
          previewStatusMotion.translateY.set(0);
          if (beforeRootRect && beforeComposerRect) {
            const instantPlan = planNewSessionComposerGlide({ root: beforeRootRect, before: beforeComposerRect, bottomInset: dockBottomInset });
            if (instantPlan) composerGlideMotion.translateY.set(instantPlan.endY);
          }
          return;
        }
        previewStatusMotion.opacity.set(0);
        previewStatusMotion.translateY.set(6);
        const runComposerGlide = (afterRect?: DesktopTransitionRect | null): Promise<unknown> => {
          if (!launchStillActive()) return Promise.resolve();
          const plan = planNewSessionComposerGlide({ root: beforeRootRect, before: beforeComposerRect, after: afterRect, bottomInset: dockBottomInset });
          if (!plan) return Promise.resolve();
          composerGlideMotion.translateY.set(plan.startY);
          return composerGlideMotion.play(
            { keyframes: [{ translateY: plan.startY }, { translateY: plan.endY }] },
            { duration: DESKTOP_NEW_SESSION_GLIDE_DURATION_MS, easing: DESKTOP_NEW_SESSION_TRANSITION_EASING },
          ).catch(() => {});
        };
        const startDockMotions = (): Promise<unknown> => {
          if (!launchStillActive()) return Promise.resolve();
          const chromeTopDone = welcomeTopChromeMotion.play(
            { keyframes: [{ opacity: 1, translateY: 0 }, { opacity: 0, translateY: -14 }] },
            { duration: DESKTOP_NEW_SESSION_CHROME_EXIT_DURATION_MS, easing: DESKTOP_NEW_SESSION_TRANSITION_EASING },
          ).catch(() => {});
          const chromeBottomDone = welcomeBottomChromeMotion.play(
            { keyframes: [{ opacity: 1, translateY: 0 }, { opacity: 0, translateY: 10 }] },
            { duration: DESKTOP_NEW_SESSION_STARTERS_EXIT_DURATION_MS, easing: DESKTOP_NEW_SESSION_TRANSITION_EASING },
          ).catch(() => {});
          const scrimDone = composerScrimMotion.play(
            { keyframes: [{ opacity: 0 }, { opacity: 1 }] },
            { duration: DESKTOP_NEW_SESSION_SCRIM_ENTER_DURATION_MS, easing: 'easeOut' },
          ).catch(() => {});
          const composerGlideDone: Promise<unknown> = beforeRootRect && beforeComposerRect
            ? needsPostClearMeasure && typeof requestAnimationFrame === 'function'
              ? new Promise<void>(resolve => {
                  glideMeasureFrame = requestAnimationFrame(() => {
                    glideMeasureFrame = undefined;
                    if (!launchStillActive()) { resolve(); return; }
                    void (composerCardRef?.measure().catch(() => null) ?? Promise.resolve(null))
                      .then(afterM => runComposerGlide(measurementToTransitionRect(afterM)))
                      .then(() => resolve(), () => resolve());
                  });
                })
              : runComposerGlide(beforeComposerRect)
            : Promise.resolve();
          return Promise.all([chromeTopDone, chromeBottomDone, scrimDone, composerGlideDone]);
        };
        const flightPending = previewFlight.pending?.() ?? null;
        const flightMoving = previewFlight.moving?.() ?? false;
        const dockDone: Promise<unknown> = options.useBubbleFlight && flightPending && !flightMoving
          ? new Promise<void>(resolve => {
              let fired = false;
              const trigger = () => {
                if (fired) return;
                fired = true;
                onFlightTakeoff = null;
                flightSyncTimer.clear();
                void startDockMotions().then(() => resolve(), () => resolve());
              };
              onFlightTakeoff = trigger;
              flightSyncTimer.schedule(trigger, DESKTOP_NEW_SESSION_FLIGHT_SYNC_FALLBACK_MS);
            })
          : startDockMotions();
        const shellGlideDone: Promise<unknown> = options.useShellGlide && pressedMeasurement && typeof requestAnimationFrame === 'function'
          ? new Promise<void>(resolve => {
              shellPreviewMotion.opacity.set(0);
              shellMeasureFrame = requestAnimationFrame(() => {
                shellMeasureFrame = undefined;
                if (!launchStillActive()) { resolve(); return; }
                void Promise.all([pressedMeasurement, shellPreviewRowRef?.measure().catch(() => null) ?? Promise.resolve(null)])
                  .then(([srcM, dstM]) => {
                    if (!launchStillActive()) return;
                    const dy = planShellPreviewGlide({ source: measurementToTransitionRect(srcM), target: measurementToTransitionRect(dstM) });
                    if (dy <= 0) { shellPreviewMotion.opacity.set(1); shellPreviewMotion.translateY.set(0); return; }
                    shellPreviewMotion.translateY.set(dy);
                    shellPreviewMotion.opacity.set(1);
                    return shellPreviewMotion.play(
                      { keyframes: [{ opacity: 0.9, translateY: dy }, { opacity: 1, translateY: 0 }] },
                      { duration: DESKTOP_NEW_SESSION_MESSAGE_FLIGHT_DURATION_MS, easing: DESKTOP_NEW_SESSION_TRANSITION_EASING },
                    ).catch(() => {});
                  })
                  .then(() => resolve(), () => resolve());
              });
            })
          : Promise.resolve();
        const statusRevealDone: Promise<void> = options.hasPreview
          ? new Promise<void>(resolve => {
              statusRevealTimer.schedule(() => {
                if (!launchStillActive()) { resolve(); return; }
                void previewStatusMotion.play(
                  { keyframes: [{ opacity: 0, translateY: 6 }, { opacity: 1, translateY: 0 }] },
                  { duration: DESKTOP_NEW_SESSION_STATUS_ENTER_DURATION_MS, easing: DESKTOP_NEW_SESSION_TRANSITION_EASING },
                ).then(() => resolve(), () => resolve());
              }, DESKTOP_NEW_SESSION_STATUS_ENTER_DELAY_MS);
            })
          : Promise.resolve();
        const flightDone = previewFlight.whenSettled() ?? Promise.resolve();
        const allSettled = Promise.all([dockDone, shellGlideDone, statusRevealDone, flightDone]).then(() => undefined);
        launchTransitionPromise = new Promise<void>(resolve => {
          let done = false;
          const finish = () => { if (done) return; done = true; transitionDeadlineTimer.clear(); resolve(); };
          transitionDeadlineTimer.schedule(finish, DESKTOP_NEW_SESSION_TRANSITION_TIMEOUT_MS);
          void allSettled.then(finish, finish);
        });
      };
      const receipt = await owner.submit({ inputMode: state.mode(), ...(presetText !== undefined ? { presetText } : {}), onPreview: input => {
        if (!current()) return;
        if (isShell) {
          const msg = messageFrom({ id: input.id, type: 'shell', command: input.text, status: 'running', time: { created: Date.now() } });
          const row = msg && nativeBodyRows([msg])[0];
          if (row) batch(() => { setState('preview', row); startEmbeddedLaunch({ hasPreview: true, useBubbleFlight: false, useShellGlide: true }); });
          return;
        }
        const sel = owner.selection(), media = input.files.length > 0;
        const msg = messageFrom({ id: input.id, role: 'user', parts: [...(input.text.trim() ? [{ type: 'text', text: input.text }] : []), ...input.files.map(file => ({ ...file, type: 'file', filename: file.name }))], model: sel.model, agent: sel.agent, time: { created: Date.now() } });
        const row = msg && nativeBodyRows([msg])[0];
        if (row) batch(() => {
          if (pressedMeasurement) previewFlight.begin(input.id, pressedMeasurement, { sourceInset: media || starter ? 0 : 10, requireUpward: false, media, ...(embedded ? { followToEnd: false, duration: DESKTOP_NEW_SESSION_MESSAGE_FLIGHT_DURATION_MS } : {}) });
          setState('preview', row);
          startEmbeddedLaunch({ hasPreview: true, useBubbleFlight: Boolean(animateEmbedded && pressedMeasurement), useShellGlide: false });
        });
      } }, operation);
      if (!receipt) return;
      bindChatAmbientBackdropSession(receipt.target.id, submittedBackdropId);
      if (!(await keepForeground(receipt))) return;
      if (embedded && !launchStarted) startEmbeddedLaunch({ hasPreview: false, useBubbleFlight: false, useShellGlide: false });
      if (embedded) await launchTransitionPromise;
      const flight = previewFlight.whenSettled(); if (flight) await flight;
      if (!(await keepForeground(receipt))) return;
      const pending = owner.durable.pendingSend(), useStarter = !pending?.files.length && !!starter, source = pending?.files.length ? attachmentStrip : starter ?? editor;
      const viewport = source === pressedSource ? pressedViewport : windowSize(), previewMessage = state.preview()?.head;
      const measurement = previewMessage ? null : await (source === pressedSource ? pressedMeasurement : source?.measure().catch(() => null));
      if (!(await keepForeground(receipt))) return;
      const mobile = platform.os === 'ios' || platform.os === 'android', hasSoftKeyboard = keyboardFrame().height > 0, focus = editorFocused && (!mobile || (wideLayout() ? !hasSoftKeyboard && embedded : hasSoftKeyboard || embedded));
      const keyboardHandoff = mobile && !wideLayout() && editorFocused && hasSoftKeyboard ? await native<number | null>('navigation.keyboard-handoff', {}, { timeout: 250 }).catch(() => null) : null;
      const cancelKeyboardHandoff = () => { if (keyboardHandoff != null) void native('navigation.keyboard-handoff', { cancel: keyboardHandoff }).catch(() => {}); };
      if (!current()) { cancelKeyboardHandoff(); await keepForeground(receipt); return; }
      const presentation = { source: measurement ? Promise.resolve(measurement) : undefined, sourceInset: !useStarter && source === editor ? 10 : 0, viewport, focus, keyboardHandoff: keyboardHandoff ?? undefined, preview: previewMessage };
      setState({ panel: null, mode: 'normal' }); voice.cancel();
      let handoff: NativeNewSessionPageHandoff | undefined;
      try { handoff = ownership.transfer(receipt); props.onOpenChat(receipt.target, handoff, presentation); }
      catch (failure) { if (handoff) ownership.reclaim(handoff); if (keyboardHandoff != null && current()) keyboard.focus(); cancelKeyboardHandoff(); throw failure; }
    })));
    if (!ownership.transferred()) batch(() => { previewFlight.cancel(); resetLaunchTransition(); setState({ preview: null, ...(!current() && owner.phase() !== 'draft' ? { resume: true } : {}) }); });
  }
  // Backgrounding retires the page operation mid-submit; the durable receipt continues once it returns.
  effect(() => { if (current() && state.resume()) untracked(() => { setState('resume', false); void submit(); }); });
  const attachDisabled = () => !current() || !!state.preview() || state.attaching() || state.mode() === 'shell' || owner.durable.status() !== 'ready';
  async function attach(kind: 'images' | 'files') {
    if (attachDisabled()) return;
    const remaining = remainingAttachmentSlots(untracked(owner.durable.attachments).length);
    if (remaining <= 0) {
      showInfo(t('chat.chatInput.toast.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }));
      return;
    }
    const captured = owner.captureOperation(); if (!captured.scope) return;
    const attachmentOwner = { hostID: captured.scope.hostID, target: previewTarget }, selection = keyboard.selection(), revision = owner.durable.draftRevision();
    let caret: number | undefined, insertedRevision: number | undefined, wasTruncated = false;
    const added = await attachmentPicker.pick(captured, kind, {
      adopt(raw) {
        let files;
        try { files = pickedAttachmentsFrom(raw, attachmentOwner); } catch { return false; }
        const { accepted, dropped, truncated } = clampAttachmentsToLimit(untracked(owner.durable.attachments).length, files);
        wasTruncated = truncated;
        if (dropped.length) {
          discardLocalAttachments(dropped, uri => native('runtime.discardStagedAttachment', { uri, expectedHost: captured.scope! }));
        }
        if (!accepted.length) return false;
        caret = owner.durable.addPickedAttachments(accepted, revision === owner.durable.draftRevision() ? selection : undefined);
        insertedRevision = owner.durable.draftRevision();
        return true;
      },
      truncated: () => wasTruncated,
      retire() {},
    }, { maxCount: remaining });
    if (!added || wideLayout() || !captured.current() || !current() || state.panel() || state.mode() !== 'normal' || state.recording()) return;
    if (caret !== undefined && insertedRevision === owner.durable.draftRevision()) keyboard.restoreSelection(caret, true); else keyboard.focus();
  }
  const loadCommands = async () => { if (!current() || !owner.directory) return; const cap = owner.captureOperation(), result = rowsFrom(await cap.request(`/api/command?location%5Bdirectory%5D=${encodeURIComponent(owner.directory)}`)); if (current() && cap.current()) setState('commands', result); };
  const welcomeTitle = () => owner.project.name ? t('chat.emptyState.draftTitleWithProject', { project: owner.project.name }) : t('chat.emptyState.draftTitle');
  const projectTitleIndex = () => owner.project.name ? welcomeTitle().indexOf(owner.project.name) : -1;
  const outsideTap = createComposerOutsideTap(
    () => current() && (editorFocused || (wideLayout() && keyboardFrame().height > 0)),
    () => { if (editorFocused) editor?.blur(); Keyboard.dismiss(); },
  );
  const outsideTouch = !platform.desktop ? outsideTap : undefined;
  const overlayProps = () => ({ anchor: state.anchor()!, placement: 'top' as const, align: 'start' as const, offset: 8, margin: 12, style: { width: Math.max(240, paneSize().width - 2 * (embedded ? nativeDensity().chat.composerOuter.paddingHorizontal + columnInset() : 12)) }, onPressOutside: keyboard.dismiss, onCancel: keyboard.dismiss });
  const liquidGlass = platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  const composerScrimBackground = () => {
    const rgb = String(token('background')).slice(0, 7);
    if (liquidGlass) return `linear-gradient(to bottom, ${rgb}00 0%, ${rgb}52 65%, ${rgb}e6 100%)`;
    return `linear-gradient(to bottom, ${rgb}00 0%, ${rgb}99 20%, ${rgb}e6 55%, ${rgb}e6 100%)`;
  };
  const onStarterSubmit = (item: StarterItem, source?: ViewRef | null) => {
    if (!selectionEnabled() || state.pending() || state.recording() || state.attaching()) return;
    const draft = owner.durable.draft(); setState('mode', 'normal');
    if (item.ref.type === 'skill') owner.insertReference({ kind: 'skill', value: item.ref.name, label: item.ref.name, scope: owner.durable.scope }, 0, 0);
    else owner.setDraftText(`${item.submitText}${draft.trim() ? `\n${draft}` : ''}`);
    void submit(undefined, source);
  };
  const renderTargetChips = () => <View class="mb-1.5 px-0.5 flex-row items-center gap-1.5">
    <Button testID="new-session-project" class={pickerChip()} style={{ maxWidth: '46%' }} hitSlop={{ top: 8, bottom: 4 }} disabled={!selectionEnabled()} accessibilityLabel={`${owner.project.name || t('sessions.scheduledTasks.dialog.error.chooseProjectFirst')}${owner.directory ? ` ${owner.directory}` : ''}`} onPress={() => openPanel('project')}>
      <NativeProjectIcon project={{ ...owner.project, remote }} active={current()} size={14} fallback={<Icon name={configuredProjectIcon(owner.project.icon) ?? 'folder'} size={14} />} />
      <Text class="text-foreground" style={pickerLabelStyle}>{owner.project.name || t('sessions.scheduledTasks.dialog.error.chooseProjectFirst')}</Text>
    </Button>
    <If when={!!remote}><Text testID="new-session-remote-host" class="min-w-0 shrink text-muted-foreground" style={pickerLabelStyle}>{owner.remoteProject?.hostLabel}</Text></If>
    <If when={!!branchRoot && (!!branches.branch() || branches.chipError())}><Button testID="new-session-branch" class={pickerChip()} style={{ maxWidth: '50%' }} hitSlop={{ top: 8, bottom: 4 }} disabled={!selectionEnabled()} accessibilityLabel={branches.branch() || t('chat.chatInput.branch')} onPress={() => openPanel('branch')}><Icon name="git-branch" size={14} /><Text class="text-foreground" style={pickerLabelStyle}>{branches.branch() || t('chat.chatInput.branch')}</Text></Button></If>
  </View>;
  const renderComposer = () => <>
    <NativeInlineVoiceComposer voice={voice.inlineVoice}>
    <NativeSessionComposer inputID="new-session-composer" attachID="new-session-attach" surfaceRef={node => setState('anchor', node)} editorRef={node => { editor = node; }} onFocus={() => { editorFocused = true; }} onBlur={() => { editorFocused = false; }} keyboard={keyboard} active={current() && !state.panel()} decorate={current()}
      value={state.preview() || state.launchTransition() ? '' : owner.durable.draft()} decorationText={state.preview() || state.launchTransition() ? '' : owner.durable.draft()} references={state.preview() || state.launchTransition() ? [] : owner.durable.references()}
      showingSubmittedPreview={!!submittedText()} submittedPreview={<NativeSubmittedComposerText text={submittedText()} multiline />} attachments={state.mode() === 'normal' ? owner.durable.attachments() : undefined}
      label={composerPlaceholder()} placeholder={composerPlaceholder()} readonly={voice.readonly() || !current() || !!state.preview() || state.launchTransition()}
      onChange={event => { if (state.preview() || state.launchTransition()) return; const value = keyboard.beforeChange(event.value); if (!tryEnterNativeShellMode({ enabled: true, isShellMode: state.mode() === 'shell', composing: keyboard.composing(), previousDraft: owner.durable.draft(), nextValue: value, setShellMode: () => setState('mode', 'shell'), setDraftText: owner.setDraftText, input: editor, restoreSelection: pos => keyboard.restoreSelection(pos, false) })) owner.setDraftText(value); keyboard.refresh(); }}
      onAttach={kind => { void attach(kind); }} attachDisabled={attachDisabled()} hasContent={hasContent()} secondaryDictation={wideLayout() || hasContent()} dictation={voice.dictation} dictationTouch={wideLayout() ? voice.micTouch : undefined} dictating={voice.live()} voiceTouch={voice.touch}
      shellMode={state.mode() === 'shell'}
      shellExitTestID="new-session-normal-mode"
      onExitShellMode={() => setState('mode', 'normal')}
      accessories={<View ref={node => { attachmentStrip = node; }} class="w-full"><If when={showDraftAttachments() && owner.durable.attachments().length > 0}><Scroll horizontal bounces={false} scrollbar={false} scrollsToTop={false} keyboardShouldPersistTaps="handled" class="w-full"><View class="flex-row items-center gap-2"><Each of={owner.durable.attachments()}>{attachment => <NativeAttachmentCard file={attachment()} target={previewTarget} compact current={current} removeDisabled={owner.submitting()} removeTestID={`new-session-remove-attachment-${attachment().name}`} onRemove={() => owner.durable.removeAttachment(attachment())} />}</Each></View></Scroll></If></View>}>
      <NativeNewSessionSelection owner={owner} catalog={catalog} active={selectionEnabled} onOpen={openPanel} onError={() => showError(newSessionText('operationFailed'))} />
      <NativeComposerSend filledWhenDisabled active={current()} dictation={wideLayout() ? undefined : voice.dictation} dictationTouch={wideLayout() ? undefined : voice.micTouch} dictationID="send-dictation" optimistic={!!state.preview() || state.launchTransition()} hasContent={hasContent()} inFlight={owner.submitting()} disabled={sendDisabled()} onPress={() => { void submit(); }} />
    </NativeSessionComposer>
    </NativeInlineVoiceComposer>
    <If when={!!keyboard.commandTrigger() && !!state.anchor() && !state.panel()}><Overlay testID="new-session-command-panel" {...overlayProps()}><NativeCommandSuggestions scope={owner.durable.scope} keyboard={keyboard} commands={state.commands()} loadCommands={loadCommands} context={commandContext} /></Overlay></If>
    <If when={!!keyboard.trigger() && !!state.anchor() && !state.panel()}><Overlay testID="new-session-reference-panel" {...overlayProps()}><NativeReferencePicker localSessions={remote ? undefined : () => localSessionReferenceCandidates(untracked(app.sessions), untracked(app.projects))} scope={owner.durable.scope} keyboard={keyboard} open query={keyboard.trigger()?.query} request={request} onClose={keyboard.dismiss} /></Overlay></If>
  </>;
  const renderSendPreview = (row: () => ReturnType<typeof nativeBodyRows>[number], animatedStatus: boolean) => <View testID="new-session-send-preview" style={{ ...(animatedStatus ? { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 5, pointerEvents: 'none', overflow: 'hidden' } : {}), paddingHorizontal: nativeDensity().chat.transcript.paddingHorizontal + columnInset(), paddingTop: (props.transparentHeader ? previewMode.headerPaddingTop() : headerInset()) + nativeDensity().chat.transcript.paddingTop + 8 }}>
    {/* Same row geometry as Chat: bubble, its provisional footer once landed (server actions disabled, copy enabled), then the 28pt user-row gap before the reply. */}
    <NativeSendFlightRow flight={previewFlight} id={row().head.id} hasAttachments={row().head.files.length > 0} render={() => <View ref={node => { shellPreviewRowRef = node; }} style={{ flexShrink: 0, ...(animatedStatus && state.mode() === 'shell' ? shellPreviewMotion.style : {}) }}><NativeTranscriptBody row={row()} stagedAttachmentPreview sendFlight={previewFlight} target={previewTarget} current={current} renderCard={() => null} /><NativeProvisionalUserActions message={() => row().head} concealed={previewFlight.hidden(row().head.id)} /></View>} />
    <View style={{ marginTop: 28, ...(animatedStatus ? previewStatusMotion.style : {}) }}><NativeTurnHeader message={row().head} modelName={getProviderModelDisplayName(catalog.providers().find(p => p.id === row().head.providerID), row().head.modelID)} /><NativeSessionReplyStatus presentation={previewStatus} current={current} /></View>
  </View>;

  return <View ref={node => { rootView = node; if (embedded) previewFlight.transcriptRef(node); }} class="flex-1" style={{ position: 'relative' }}>
    <ChatAmbientBackdrop
      variant="welcome"
      active={backdropActive}
      loading={() => owner.submitting() || state.launchTransition()}
      modelHint={() => {
        const m = owner.selection().model;
        return m ? { modelID: m.id, providerID: m.providerID } : undefined;
      }}
      onSceneChange={id => {
        activeBackdropId = id;
      }}
    />
    <DesktopChromeSlot
      slot="window.backdrop"
      active={backdropActive}
      lazy
      containerStyle={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', overflow: 'hidden', pointerEvents: 'none' }}
    />
    <DesktopChromeSlot
      slot="workspace.backdrop"
      active={backdropActive}
      lazy
      compact
      containerStyle={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', overflow: 'hidden', pointerEvents: 'none' }}
    />
    <NativeToast testID="new-session-action-notice" message={state.notice()} active={current()} />
    <If when={ownership.transferred() && !state.preview()} else={embedded ? <>
      <If when={state.launchTransition()}><View testID="new-session-composer-scrim" accessible={false} accessibilityElementsHidden style={{ position: 'absolute', left: 0, right: 0, bottom: keyboardFrame().height, height: 140, pointerEvents: 'none', zIndex: 0, backgroundImage: platform.os === 'android' ? undefined : composerScrimBackground(), ...composerScrimMotion.style }} /></If>
      <View testID="new-session-wide-welcome" class="flex-1 justify-center" onTouchStartCapture={outsideTouch?.onTouchStartCapture} onTouchMoveCapture={outsideTouch?.onTouchMoveCapture} onTouchEndCapture={outsideTouch?.onTouchEndCapture} onTouchCancelCapture={outsideTouch?.onTouchCancelCapture} style={{ position: 'relative', zIndex: 1, paddingHorizontal: nativeDensity().chat.composerOuter.paddingHorizontal + columnInset(), paddingTop: headerInset(), paddingBottom: keyboardFrame().height > 0 ? 'calc(env(keyboard-inset-height) + 12px)' : 48 }}>
        <View accessibilityElementsHidden={state.launchTransition()} style={{ ...(state.launchTransition() ? welcomeTopChromeMotion.style : {}), pointerEvents: state.launchTransition() ? 'none' : 'auto' }}>
          <View class="items-center" style={{ marginBottom: 20 }}>
            <View style={{ display: keyboardFrame().height === 0 ? 'flex' : 'none', marginBottom: 12 }}>
              <WelcomeHeroArtwork active={() => backdropActive() && !state.launchTransition() && keyboardFrame().height === 0} lazy />
            </View>
            <Text class="text-foreground" style={{ fontSize: 30, lineHeight: 36, fontWeight: '400', letterSpacing: -0.75, textAlign: 'center', maxWidth: 448 }}><If when={projectTitleIndex() >= 0} else={welcomeTitle()}>{welcomeTitle().slice(0, projectTitleIndex())}<Text style={{ fontWeight: '500' }}>{owner.project.name}</Text>{welcomeTitle().slice(projectTitleIndex() + owner.project.name.length)}</If></Text>
          </View>
          {renderTargetChips()}
        </View>
        <View ref={node => { composerCardRef = node; }} testID="new-session-wide-composer" onTouchStartCapture={outsideTouch?.onTouchCancelCapture} style={{ position: 'relative', width: '100%', ...(state.launchTransition() ? composerGlideMotion.style : {}) }}>
          {renderComposer()}
        </View>
        <View accessibilityElementsHidden={state.launchTransition()} style={{ ...(state.launchTransition() ? welcomeBottomChromeMotion.style : {}), pointerEvents: state.launchTransition() ? 'none' : 'auto' }}>
          <If when={!remote}><NativeNewSessionStarters belowComposer owner={owner} active={() => selectionEnabled() && !state.panel() && !state.launchTransition()} visible={() => owner.phase() === 'draft' && keyboardFrame().height === 0} onGestureActiveChange={props.onStarterGestureChange} onSubmit={onStarterSubmit} /></If>
        </View>
      </View>
      <If when={state.preview()}>{row => renderSendPreview(row, true)}</If>
    </> : <>
      <View class="flex-1" ref={previewFlight.transcriptRef} onTouchStartCapture={outsideTouch?.onTouchStartCapture} onTouchMoveCapture={outsideTouch?.onTouchMoveCapture} onTouchEndCapture={outsideTouch?.onTouchEndCapture} onTouchCancelCapture={outsideTouch?.onTouchCancelCapture}>
        <If when={state.preview()} else={<Scroll testID="new-session-scroll" class="flex-1" keyboardDismissMode="interactive" contentClass="grow justify-center px-6 py-4 gap-4" contentStyle={{ ...nativeDensity().chat.welcome, paddingTop: nativeDensity().chat.welcome.paddingVertical + headerInset() }}>
          <View class="items-center">
            <View style={{ display: keyboardFrame().height === 0 ? 'flex' : 'none', marginBottom: 12 }}>
              <WelcomeHeroArtwork active={() => backdropActive() && keyboardFrame().height === 0} lazy />
            </View>
            <Text class="text-foreground" style={{ fontSize: 30, lineHeight: 36, fontWeight: '400', letterSpacing: -0.75, textAlign: 'center', maxWidth: 448 }}><If when={projectTitleIndex() >= 0} else={welcomeTitle()}>{welcomeTitle().slice(0, projectTitleIndex())}<Text style={{ fontWeight: '500' }}>{owner.project.name}</Text>{welcomeTitle().slice(projectTitleIndex() + owner.project.name.length)}</If></Text>
            <If when={!remote}><NativeNewSessionStarters owner={owner} active={() => selectionEnabled() && !state.panel()} visible={() => owner.phase() === 'draft' && keyboardFrame().height === 0} onGestureActiveChange={props.onStarterGestureChange} onSubmit={onStarterSubmit} /></If>
          </View>
        </Scroll>}>{row => renderSendPreview(row, false)}</If>
      </View>
      <View class="px-3 pt-2" style={{ ...nativeDensity().chat.composerOuter, paddingBottom: keyboardFrame().height > 0 ? 'calc(env(keyboard-inset-height) + 12px)' : 'calc(env(safe-area-inset-bottom) + 16px)' }}>
        {/* Chat has no target bar; it leaves on send so the flying bubble is never covered and the handoff keeps the composer still. */}
        <If when={!state.preview() && !owner.submitting()}>{renderTargetChips()}</If>
        {renderComposer()}
      </View>
    </>}><View testID="new-session-transferred" class="p-5 gap-3"><Text class="text-sm text-muted-foreground">{newSessionText('handedOff')}</Text></View></If>
    {voice.overlay}
    <NativeNewSessionModal value={state.panel()} active={selectionEnabled} dismissible={!state.branchBusy()} onClose={() => setState('panel', null)} onDismissing={restoreModelPanelKeyboard} onDismiss={value => {
      if (value === 'model' && openProvidersRequested) { openProvidersRequested = false; restoreModelKeyboard = false; if (selectionEnabled() && !state.panel()) props.onOpenProviders?.(owner.directory); return; }
      restoreModelPanelKeyboard(value);
      if (value !== 'project' && value !== 'branch') return;
      if (addProjectRequested) { addProjectRequested = false; if (selectionEnabled() && !state.panel()) setState('addingProject', true); return; }
      const choice = pendingProject; pendingProject = undefined;
      if (choice && selectionEnabled() && !state.panel() && (choice.directory !== owner.directory || choice.project?.id !== (owner.project.id || undefined) || JSON.stringify(choice.remote?.remote) !== JSON.stringify(remote))) void props.onChangeProject(choice.project, choice.directory, choice.remote);
    }} height={pickerSheetHeight(windowSize().height, safeArea())}>{(value, active, close, sheet) => <>
      <If when={value === 'model' || value === 'agent'}><ChatModels draft={owner} initialTab={value === 'agent' ? 'agent' : 'model'} active={active} onDone={close} onOpenProviders={!remote && props.onOpenProviders ? () => { if (active()) { openProvidersRequested = true; close(); } } : undefined} sheet={sheet} embedded /></If>
      <If when={value === 'project'}><NewSessionProjects owner={owner} sheet={sheet} projects={props.projects} current={active} onChoose={async (project, directory, remote) => { if (active()) { pendingProject = { project, directory, remote }; close(); } }} onAddProject={() => { if (active()) { addProjectRequested = true; close(); } }} /></If>
      <If when={value === 'branch'}><NewSessionBranches owner={owner} sheet={sheet} catalog={branches} active={active} close={close} onBusy={value => setState('branchBusy', value)} onNotice={props.onBranchNotice} onChoose={directory => { if (active()) { pendingProject = { project: owner.project.id ? owner.project : undefined, directory, remote: owner.remoteProject && { ...owner.remoteProject, directory, folderId: undefined } }; close(); } }} /></If>
    </>}</NativeNewSessionModal>
    <If when={state.addingProject()}><ProjectDirectorySheet active={selectionEnabled} onClosed={() => setState('addingProject', false)} onAdded={project => { void props.onChangeProject(project, getWorkspacePrimaryPath(project)); }} onRemoteAdded={draft => { void props.onChangeProject(draft.project, draft.directory, draft); }} /></If>
  </View>;
}

function NativeNewSessionSelection(props: { owner: Ownership['owner']; catalog: ReturnType<typeof createNewSessionCatalog>; active: () => boolean; onOpen: (value: 'agent' | 'model') => void; onError: () => void }) {
  const alive = createActive(() => true, false), labelTimer = createTimeout(), catalog = props.catalog, current = () => alive() && props.active() && props.owner.current();
  const [state, setState] = createStore({ pending: false, labelVisible: false });
  let wasActive = false;
  let initializing: Promise<void> | undefined;
  const primaryAgents = computed(() => catalog.agents().map(agent => ({ name: text(agent.name), mode: agent.mode === 'primary' ? 'primary' as const : agent.mode === 'all' ? 'all' as const : undefined })));
  async function applyDefaults() {
    const selection = props.owner.selection();
    // Selections saved before agent projection hold the display label ("Plan"); the server needs the id.
    const stored = selection.agent ? findDraftAgent(catalog.agents(), selection.agent) : undefined, canonical = stored && text(stored.name) !== selection.agent ? text(stored.name) : undefined;
    if (!current() || (selection.agent && selection.model && !canonical) || props.owner.phase() !== 'draft' || props.owner.submitting() || (!catalog.agents().length && !catalog.providers().length)) return;
    const defaults = defaultDraftSelection(catalog.agents(), catalog.providers(), catalog.preferences(), catalog.opencode());
    // Fill only what is missing; a remembered/explicit pick always wins.
    const agent = canonical ?? selection.agent ?? defaults.agent, model = selection.model ?? defaults.model;
    if (!agent && !model) return;
    try { await props.owner.select({ ...(agent ? { agent } : {}), ...(model ? { model } : {}) }); } catch { /* A concurrent explicit pick wins; the next load retries. */ }
  }
  async function load(forceAgent = false) {
    const jobs = [
      ...(forceAgent || !catalog.agentsReady() ? [catalog.load('agent')] : []),
      ...(!catalog.providersReady() ? [catalog.load('model')] : !catalog.preferencesReady() ? [catalog.load('preferences')] : []),
      ...(props.owner.ready ? [props.owner.ready] : []),
    ];
    if (jobs.length) await Promise.allSettled(jobs);
    if (!current()) return;
    const s = props.owner.selection();
    const stored = s.agent ? findDraftAgent(catalog.agents(), s.agent) : undefined;
    const needsCanonicalAgent = !!stored && text(stored.name) !== s.agent;
    if (!s.agent || !s.model || needsCanonicalAgent) { if (!catalog.opencode().defaultAgent && !catalog.opencode().defaultModel) await catalog.loadOpencode(); if (current()) await applyDefaults(); }
  }
  async function cycle() {
    if (!current() || state.pending()) return;
    setState('pending', true);
    try {
      if (initializing && !props.owner.selection().agent) await initializing;
      if (!current()) return;
      if (!catalog.agents().length) await load(true);
      if (!current()) return;
      if (!catalog.agents().length) throw new Error('catalog-unavailable');
      const previous = props.owner.selection().agent, next = getCycledPrimaryAgentName(primaryAgents(), previous);
      if (!next) return;
      await props.owner.select(agentDraftSelection(props.owner.selection(), next, catalog.agents(), catalog.providers()));
      if (!current() || !previous || previous === next) return;
      setState('labelVisible', true); labelTimer.schedule(() => { if (alive()) setState('labelVisible', false); }, 1000);
    } catch { if (current()) props.onError(); } finally { if (alive()) setState('pending', false); }
  }
  effect(() => {
    if (!current()) { wasActive = false; setState('labelVisible', false); labelTimer.clear(); }
    else if (!wasActive) {
      wasActive = true;
      untracked(() => {
        catalog.syncFromCache?.();
        const s = props.owner.selection();
        if (catalog.agentsReady() && catalog.providersReady() && catalog.preferencesReady() && s.agent && s.model) return;
        const job = initializing = load();
        void job.finally(() => { if (initializing === job) initializing = undefined; });
      });
    }
  });
  effect(() => {
    catalogHydrationRevision();
    if (!current()) return;
    // A partial catalog must not turn fallback values into remembered picks ahead of settings.
    if (initializing || (!catalog.agentsReady() && !catalog.providersReady())) return;
    const s = props.owner.selection();
    if (!s.agent || !s.model) untracked(() => { void Promise.resolve(props.owner.ready).catch(() => {}).then(() => { if (current()) return applyDefaults(); }); });
  });
  const agent = () => props.owner.selection().agent ?? '', agentLabel = () => agent() ? getAgentDisplayName(primaryAgents(), agent()) : t('chat.modelControls.selectAgent');
  const model = computed(() => { const s = props.owner.selection().model; return { providerID: s?.providerID ?? '', modelID: s?.id ?? '', variant: s?.variant }; });
  const modelLabel = () => getProviderModelDisplayName(catalog.providers().find(p => p.id === model().providerID), model().modelID) || t('chat.modelControls.selectModel');
  return <NativeComposerSelectionControls agentID="new-session-agent" modelID="new-session-model" agent={agent()} agentLabel={agentLabel()} agentAccessibilityLabel={agentLabel()} agentLabelVisible={state.labelVisible()} agentDisabled={!current() || state.pending()} model={model()} modelLabel={modelLabel()} modelLoading={false} modelUnavailable={false} modelDisabled={!current()} active={current()} onCycle={() => { void cycle(); }} onOpen={value => { if (current()) props.onOpen(value); }} />;
}

function NativeNewSessionStarters(props: { owner: Ownership['owner']; active: () => boolean; visible: () => boolean; belowComposer?: boolean; onSubmit: (item: StarterItem, source?: ViewRef | null) => void; onGestureActiveChange?: (active: boolean) => void }) {
  const [state, setState] = createStore({
    global: [] as DraftStarterRef[], project: [] as DraftStarterRef[], commands: [] as Row[], skills: [] as Row[],
    globalReady: false, projectReady: false, loading: false, catalogBusy: false, saving: false, notice: null as ToastMessage | null, expanded: false, overflow: false,
    drag: null as { id: string; dx: number; dy: number; over: string | null; rects: StarterRect[]; hidden: Set<string>; shifts: Map<string, { x: number; y: number }> } | null, chipRects: new Map<string, StarterRect>(),
  });
  const refs = new Map<string, ViewRef>(), alive = createActive(() => true, false), holdTimer = createTimeout();
  let wasActive = false, gesture = 0, suppressed = false, origin: { x: number; y: number } | undefined, layout: { width: number; height: number } | undefined, touchActive = false, pressedID: string | undefined, measuredItems: StarterItem[] | undefined;
  const current = () => alive() && props.active() && props.owner.current(), chipsActive = () => current() && props.visible(), hasProject = !!props.owner.project.id && !!props.owner.project.path;
  const chipVisible = (id: string) => { const rect = state.chipRects().get(id); return state.expanded() || (!!rect && rect.y >= 0 && rect.y + rect.height <= 30); };
  const items = computed(() => [...resolveStarters(state.global(), 'global', state.commands(), state.skills(), t), ...resolveStarters(state.project(), 'project', state.commands(), state.skills(), t)]);
  const send = async (path: string, method?: string, body?: unknown) => { if (!current()) throw new Error('new-session-stale-starters'); const r = await props.owner.captureOperation().request(path, method, body); if (!current()) throw new Error('new-session-stale-starters'); return r; };
  const projectConfig = async () => { const loc = projectStarterLocation(text(record(await send('/api/fs/home')).home), props.owner.project.path), raw = await send(`/api/fs/read?path=${encodeURIComponent(loc.path)}&optional=true`); return { location: loc, config: projectStarterConfig(typeof raw === 'string' && !raw.trim() ? await send(`/api/fs/read?path=${encodeURIComponent(loc.legacy)}&optional=true`) : raw) }; };
  async function loadCatalog() {
    if (!current() || state.catalogBusy()) return;
    setState('catalogBusy', true);
    const dir = encodeURIComponent(props.owner.directory);
    const [cmdRes, skillRes] = await Promise.allSettled([send(`/api/config/commands/metadata?directory=${dir}`, 'POST', { catalog: true }), send(`/api/config/skills?summary=true&directory=${dir}`)]);
    if (!current()) { if (alive()) setState('catalogBusy', false); return; }
    const cmds = cmdRes.status === 'fulfilled' ? record(cmdRes.value).commands : undefined, sks = skillRes.status === 'fulfilled' ? record(skillRes.value).skills : undefined;
    setState({ ...(Array.isArray(cmds) ? { commands: cmds.map(record) } : {}), ...(Array.isArray(sks) ? { skills: sks.map(record) } : {}), catalogBusy: false });
  }
  async function load() {
    if (!current() || state.loading()) return;
    setState('loading', true);
    const [shared, scoped] = await Promise.allSettled([send('/api/config/settings'), hasProject ? projectConfig() : null]);
    if (!current()) { if (alive()) setState('loading', false); return; }
    setState({ ...(shared.status === 'fulfilled' && pickerPreferences(shared.value) ? { global: globalStarterRefs(record(shared.value)), globalReady: true } : {}), ...(scoped.status === 'fulfilled' ? { project: scoped.value ? sanitizeStarterRefs(scoped.value.config.draftStarters) : [], projectReady: true } : {}), loading: false });
    if ([...state.global(), ...state.project()].some(ref => ref.type === 'skill' || !getBuiltInStarter(ref.name))) await loadCatalog();
  }
  async function persist(group: StarterGroup, update: (previous: DraftStarterRef[]) => DraftStarterRef[], active: () => boolean = current) {
    if (!current() || !active() || state.saving() || !(group === 'global' ? state.globalReady() : state.projectReady())) return;
    setState({ saving: true, notice: null });
    try {
      if (group === 'global') {
        const settings = pickerPreferences(await send('/api/config/settings'));
        if (!active()) return;
        if (!settings) throw new Error('invalid-settings');
        const next = update(globalStarterRefs(settings)), res = record(await send('/api/config/settings', 'PUT', { draftStarters: next }));
        if (res.ok === false || res.success === false) throw new Error('save-failed');
        setState('global', next);
      } else if (hasProject) {
        const { location, config } = await projectConfig(), next = update(sanitizeStarterRefs(config.draftStarters));
        if (!active()) return;
        const made = record(await send('/api/fs/mkdir', 'POST', { path: location.directory }));
        if (!active()) return;
        if (made.success !== true) throw new Error('mkdir-failed');
        if (record(await send('/api/fs/write', 'POST', { path: location.path, content: JSON.stringify({ ...config, draftStarters: next, projectPath: location.root }, null, 2) })).success !== true) throw new Error('save-failed');
        setState('project', next);
      }
    } catch { if (current() && active()) setState('notice', { kind: 'error', title: newSessionText('operationFailed') }); }
    finally { if (alive()) setState('saving', false); }
  }
  const cancelDrag = () => { const held = !!origin; gesture++; holdTimer.clear(); origin = undefined; setState('drag', null); if (held) props.onGestureActiveChange?.(false); };
  const abortDrag = () => { suppressed = true; cancelDrag(); };
  async function beginDrag(item: StarterItem, ticket: number) {
    const measured = await Promise.all([...items().map(i => i.id), STARTER_TRASH].map(async id => { const size = await refs.get(id)?.measure(); return size ? { id, x: size.pagePosition.x, y: size.pagePosition.y, width: size.bounds.size.width, height: size.bounds.size.height } : null; }));
    if (!chipsActive() || ticket !== gesture || !origin) { if (ticket === gesture) cancelDrag(); return; }
    const rects = measured.filter((rect): rect is StarterRect => !!rect), hidden = new Set(rects.filter(r => r.id !== STARTER_TRASH && !chipVisible(r.id)).map(r => r.id));
    if (!rects.some(rect => rect.id === item.id) || hidden.has(item.id)) { cancelDrag(); return; }
    suppressed = true; setState('drag', { id: item.id, dx: 0, dy: 0, over: item.id, rects: rects.filter(r => !hidden.has(r.id)), hidden, shifts: new Map() });
  }
  function startDrag(item: StarterItem, x: number, y: number) {
    cancelDrag(); touchActive = true; pressedID = item.id; suppressed = true;
    if (!chipsActive() || !chipVisible(item.id) || state.saving()) return;
    suppressed = false; origin = { x, y }; props.onGestureActiveChange?.(true); const ticket = gesture;
    holdTimer.schedule(() => { suppressed = true; void beginDrag(item, ticket).catch(() => { if (ticket === gesture) cancelDrag(); }); }, 200);
  }
  function moveDrag(x: number, y: number, fingers: number) {
    if (!origin) return;
    if (fingers > 1) { abortDrag(); return; }
    const dx = x - origin.x, dy = y - origin.y, active = state.drag();
    if (!active) { if (Math.hypot(dx, dy) > 6) abortDrag(); return; }
    const over = closestStarter(active.rects, active.rects.find(rect => rect.id === active.id)!, dx, dy);
    setState('drag', { ...active, dx, dy, over, shifts: over === active.over ? active.shifts : starterShifts(active.id, over, active.rects) });
  }
  function finishDrag(event?: { touches: readonly unknown[] }) {
    if (event && event.touches.length > 0) { touchActive = true; abortDrag(); return; }
    touchActive = false; const active = state.drag(); cancelDrag();
    if (!active || !chipsActive()) return;
    suppressed = true; const item = items().find(i => i.id === active.id);
    if (!item || !active.over) return;
    if (active.over === STARTER_TRASH) void persist(item.group, refs => refs.filter(ref => starterKey(ref) !== starterKey(item.ref)), chipsActive);
    else if (active.over !== active.id && active.over.startsWith(`${item.group}:`)) void persist(item.group, refs => moveStarter(refs, item.group, active.id, active.over!), chipsActive);
  }
  const layoutChips = (next: { width: number; height: number }) => { if (layout && (next.width !== layout.width || next.height !== layout.height) && origin) abortDrag(); layout = { width: next.width, height: next.height }; const more = next.height > 32; setState({ overflow: more, ...(!more && state.expanded() ? { expanded: false } : {}) }); };
  const layoutChip = (id: string, bounds: { origin: { x: number; y: number }; size: { width: number; height: number } }) => {
    const next = { id, x: bounds.origin.x, y: bounds.origin.y, width: bounds.size.width, height: bounds.size.height }, prev = state.chipRects().get(id);
    if (prev && prev.x === next.x && prev.y === next.y && prev.width === next.width && prev.height === next.height) return;
    if (origin) abortDrag();
    const rects = new Map(state.chipRects()); rects.set(id, next); setState('chipRects', rects);
  };
  const pressStarter = (item: StarterItem) => { if (suppressed || !chipsActive() || !chipVisible(item.id) || state.saving() || (pressedID && pressedID !== item.id)) return; const cur = items().find(n => n.id === item.id); if (cur) { suppressed = true; props.onSubmit(cur, refs.get(cur.id)); } };
  const translation = (id: string) => { const a = state.drag(); return !a ? { x: 0, y: 0 } : a.id === id ? { x: a.dx, y: a.dy } : a.shifts.get(id) ?? { x: 0, y: 0 }; };
  effect(() => { const next = items(); untracked(() => { if (measuredItems && measuredItems !== next && origin) abortDrag(); measuredItems = next; const ids = new Set(next.map(i => i.id)), prev = state.chipRects(); for (const id of refs.keys()) if (id !== STARTER_TRASH && !ids.has(id)) refs.delete(id); if ([...prev.keys()].some(id => !ids.has(id))) setState('chipRects', new Map([...prev].filter(([id]) => ids.has(id)))); }); });
  effect(() => { const active = props.active(), enabled = chipsActive(); untracked(() => { if (!active) wasActive = false; else if (!wasActive) { wasActive = true; void load(); } if (!enabled) abortDrag(); }); });
  cleanup(() => { abortDrag(); refs.clear(); });
  return <>
    <If when={props.visible()}><View class={props.belowComposer ? 'mt-2.5 w-full gap-2' : 'mt-8 w-full gap-2'} style={props.belowComposer ? undefined : { maxWidth: 448 }}><View class="flex-row items-start gap-0.5">
      <View class="flex-1" style={{ maxHeight: state.expanded() ? undefined : 28, overflow: state.expanded() || !!state.drag() ? 'visible' : 'hidden' }}><View class="flex-row flex-wrap items-center justify-center gap-0.5" onLayout={e => layoutChips(e.bounds.size)}><Each of={items()}>{item => <View ref={ref => refs.set(item().id, ref)} onLayout={e => layoutChip(item().id, e.bounds)} accessibilityElementsHidden={!chipVisible(item().id)} style={{ zIndex: state.drag()?.id === item().id ? 10 : 0, opacity: !chipVisible(item().id) ? 0 : state.drag()?.id === item().id ? 0.6 : 1, pointerEvents: !chipVisible(item().id) ? 'none' : 'auto', transform: [{ translateX: translation(item().id).x }, { translateY: translation(item().id).y }], transitionProperty: 'transform', transitionDuration: state.drag()?.id === item().id ? 0 : 200, transitionTimingFunction: 'ease' }} onTouchStartCapture={e => { if (e.touches.length > 1) { touchActive = true; pressedID = undefined; abortDrag(); } else startDrag(item(), e.pageX, e.pageY); }} onTouchMoveCapture={e => moveDrag(e.pageX, e.pageY, e.touches.length)} onTouchEndCapture={finishDrag} onTouchCancel={() => { touchActive = false; abortDrag(); }} onMoveShouldSetResponderCapture={() => !!state.drag()} onResponderGrant={() => true} onResponderMove={e => moveDrag(e.pageX, e.pageY, e.touches.length)} onResponderRelease={finishDrag} onResponderTerminate={() => { touchActive = false; abortDrag(); }} onResponderTerminationRequest={() => !state.drag()} onBlur={abortDrag}>
        <Button testID={`new-session-preset-${item().submitText.startsWith('/') ? item().submitText.slice(1) : `skill-${item().ref.name}`}`} class={`h-[28px] px-2 flex-row items-center gap-1 rounded-md disabled:opacity-40 ${mobilePressClass('control')}`} disabled={!chipsActive() || !chipVisible(item().id) || state.saving()} onPressDown={() => { if (!touchActive && chipsActive() && chipVisible(item().id) && !state.saving()) { pressedID = item().id; suppressed = false; } }} onPress={() => pressStarter(item())}><View style={{ opacity: 0.6 }}><Icon name={item().icon} size={12} color={token('muted-foreground')} /></View><Text class="text-xs text-muted-foreground">{item().label}</Text></Button>
      </View>}</Each></View></View>
      <If when={state.overflow() || state.expanded()}><Button testID="new-session-presets-expand" class={`size-6 rounded-md items-center justify-center ${mobilePressClass('icon')}`} hitSlop={6} accessibilityLabel={t(state.expanded() ? 'chat.draftStarters.collapse' : 'chat.draftStarters.expand')} onPress={() => { if (!chipsActive() || state.saving()) return; if (touchActive) suppressed = true; cancelDrag(); setState('expanded', !state.expanded()); }}><Icon name={state.expanded() ? 'arrow-up-s' : 'arrow-down-s'} size={14} /></Button></If>
      <View ref={ref => refs.set(STARTER_TRASH, ref)} class="absolute -top-8 right-0 h-8 w-9" style={{ pointerEvents: 'none' }}><If when={!!state.drag()}><View testID="new-session-presets-trash" accessibilityLabel={t('chat.draftStarters.remove')} class="flex-1 items-center justify-center rounded-md"><Icon name="delete-bin" size={14} color={token(state.drag()?.over === STARTER_TRASH ? 'destructive' : 'muted-foreground')} /></View></If></View>
    </View></View></If>
    <NativeToast testID="new-session-presets-write-notice" message={state.notice()} active={props.active()} />
  </>;
}

function NewSessionProjects(props: { owner: Ownership['owner']; sheet: ModelPickerSheet; projects: () => Project[]; current: () => boolean; onChoose: (project: Project | undefined, directory: string, remote?: RemoteProjectDraftTarget) => Promise<void>; onAddProject: () => void }) {
  const directory = signal(props.owner.directory), [state, setState] = createStore({ pending: false, search: '', remoteProjects: [] as ReturnType<typeof remoteProjectEntries>['entries'] }), operation = captureHostOperation();
  if (operation.scope) void operation.request('/api/hosts').then(value => { if (operation.current() && props.current()) setState('remoteProjects', remoteProjectEntries(value).entries); }).catch(() => {});
  const results = computed(() => scoreByFuzzyQuery(props.projects(), state.search().trim(), project => [project.name, ...getWorkspacePaths(project)]).map(e => e.item));
  const remoteResults = computed(() => scoreByFuzzyQuery(state.remoteProjects(), state.search().trim(), ({ project, host }) => [project.label || nameOf(project.path), project.path, host?.name ?? '']).map(e => e.item));
  const choose = async (project: Project | undefined, path: string, remote?: RemoteProjectDraftTarget) => { if (!props.current() || state.pending() || !path.trim()) return; setState('pending', true); try { await props.onChoose(project, path.trim(), remote); } finally { setState('pending', false); } };
  function chooseDirectory() {
    const path = normalizeWorkspacePath(directory()), match = (p: Project) => getWorkspacePaths(p).reduce((size, root) => path === root || path.startsWith(root === '/' ? '/' : `${root}/`) ? Math.max(size, root.length) : size, 0), cur = props.owner.project;
    if (cur.id && (path === normalizeWorkspacePath(props.owner.directory) || match(cur))) { const remote = props.owner.remoteProject; void choose(cur, path, remote && { ...remote, directory: path, folderId: path === remote.directory ? remote.folderId : undefined }); return; }
    if (props.owner.remoteProject) return;
    const matches = props.projects().map(project => ({ project, size: match(project) })).filter(e => e.size > 0).sort((a, b) => b.size - a.size);
    void choose((matches[0]?.size !== matches[1]?.size ? matches[0]?.project : undefined) ?? { id: '', name: nameOf(path), path }, path);
  }
  const projectLabel = (title: string, subtitle: string) => <View class="flex-1 min-w-0 gap-1"><Text class="text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{title}</Text><Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{subtitle}</Text></View>;
  return <View class="flex-1 px-4 gap-3">
    <View class="pt-3"><NativeModelPickerHandle sheet={props.sheet} /><NativeSheetSearch compact testID="new-session-project-search" value={state.search()} readonly={!props.current()} placeholder={t('chat.chatInput.draftPicker.searchProjects')} accessibilityLabel={t('chat.chatInput.draftPicker.searchProjects')} registration={<NativeNewSessionInputAX field="project" label={t('chat.chatInput.draftPicker.searchProjects')} />} onChange={event => { if (props.current()) setState('search', event.value); }} onClear={() => setState('search', '')} /></View>
    <Scroll class="flex-1" keyboardShouldPersistTaps="handled" contentClass="pb-4" contentStyle={props.sheet.native ? { paddingBottom: 16 + props.sheet.clippedBottom() } : undefined}>
      <If when={results().length > 0}><View class="rounded-2xl bg-card overflow-hidden px-1 py-1"><Each of={results()}>{project => <Button testID={`new-session-project-${project().id}`} class={projectRowClass()} disabled={!props.current() || state.pending()} selected={!props.owner.remoteProject && project().id === props.owner.project.id} onPress={() => { void choose(project(), !props.owner.remoteProject && project().id === props.owner.project.id ? props.owner.directory : getWorkspacePrimaryPath(project())); }}><NativeProjectIcon project={project()} active={props.current()} size={20} fallback={<Icon name={configuredProjectIcon(project().icon) ?? 'folder'} size={20} />} />{projectLabel(project().name, getWorkspacePrimaryPath(project()))}<If when={!props.owner.remoteProject && project().id === props.owner.project.id}><Icon name="check" size={16} /></If></Button>}</Each></View></If>
      <Each of={remoteResults()} key={entry => entry.key}>{value => { const entry = value(), hostLabel = entry.host?.name ?? entry.project.hostId; return <Button testID={`new-session-remote-project-${entry.project.id}`} class={projectRowClass()} disabled={!props.current() || state.pending() || !entry.online} onPress={() => { if (!entry.target) return; const draft = remoteProjectDraft(entry.project, entry.target, hostLabel); void choose(draft.project, draft.directory, draft); }}><NativeProjectIcon project={entry.target && entry.project.iconImage ? { id: entry.project.remoteProjectId, iconImage: entry.project.iconImage, remote: entry.target } : undefined} active={props.current() && entry.online} size={20} fallback={<Icon name={configuredProjectIcon(entry.project.icon ?? undefined) ?? 'folder'} size={20} />} />{projectLabel(entry.project.label || nameOf(entry.project.path), `${hostLabel} · ${entry.project.path}`)}</Button>; }}</Each>
      <If when={state.search().trim() && !results().length && !remoteResults().length}><Text class="p-3 text-sm text-muted-foreground">{t('commandPalette.empty.noResults')}</Text></If>
    </Scroll>
    <ModelPickerFooter sheet={props.sheet} nativeClass="px-4">{() => <View class="gap-1 pt-2" style={{ paddingBottom: 12 + (keyboardFrame().height > 0 ? 0 : safeArea().bottom) }}>
      <View class="flex-row gap-2">
        <Input testID="new-session-directory" class="flex-1 min-h-11 rounded-xl bg-card px-3 text-foreground android:placeholder:text-foreground/70" value={directory()} onChange={event => directory.set(event.value)} readonly={!props.current()} placeholder={t('directoryExplorerDialog.pathInput.placeholder')} accessibilityLabel={t('directoryExplorerDialog.pathInput.placeholder')} autoCapitalize="none" autoCorrect={false} />
        <NativeNewSessionInputAX field="directory" label={t('directoryExplorerDialog.pathInput.placeholder')} />
        <Button testID="new-session-directory-choose" class={action()} disabled={!props.current() || state.pending() || !directory().trim()} onPress={chooseDirectory}><Text class="text-foreground">{t('directoryExplorerDialog.footer.select')}</Text></Button>
      </View>
      <Button testID="new-session-add-project" class={`min-h-11 px-2 flex-row items-center gap-2 rounded-xl disabled:opacity-40 ${mobilePressClass('row')}`} disabled={!props.current() || state.pending()} onPress={props.onAddProject}><Icon name="folder-add" size={16} /><Text class="text-sm text-foreground">{t('chat.chatInput.draftPicker.newProject')}</Text></Button>
    </View>}</ModelPickerFooter>
  </View>;
}
