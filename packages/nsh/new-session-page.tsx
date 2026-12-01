import { cleanup, computed, effect, Keyboard, keyboardFrame, lifecycle, Overlay, safeArea, signal, Scroll, Text, token, untracked, View, windowSize, type ViewRef } from 'nsh';
import { Speech, type SpeechSession } from './system-speech';
import { Button, Input } from 'nsh/base';
import { NavPage } from './navigation-page';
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
import type { NativeSendFlightSource } from './assistants-send-flight';
import { NativeToast, type ToastMessage } from './error-notice';
import { nativeDensity } from './appearance';
import { Icon } from './Icon';
import { t } from './i18n';
import { nameOf, record, rowsFrom, sessionsFrom, text, type ChatTarget, type Project, type Row, type Session } from './model';
import { createNativeNewSessionOwnership, type NativeNewSessionPageHandoff } from './new-session';
import { newSessionText } from './new-session-copy';
import { NativeNewSessionModal } from './new-session-modal';
import { createDraftBranchCatalog, NewSessionBranches } from './new-session-branches';
import { NativeNewSessionInputAX } from './new-session-native-owners';
import { NativeSheetSearch } from './sheet-search';
import { NativeModelPickerHandle, type ModelPickerSheet } from './model-picker-presentation';
import { NativeProjectIcon } from './projects-icon';
import { native } from './runtime';
import { app, captureHostRequest, reportOwnedError } from './state';
import { createAttachmentPick } from './attachment-pick';
import { NativeAttachmentCard } from './attachment-card';
import { getAgentDisplayName, getCycledPrimaryAgentName } from '../ui/src/components/chat/mobileControlsUtils';
import { createNewSessionCatalog } from './new-session-selection';
import { agentDraftSelection, closestStarter, defaultDraftSelection, findDraftAgent, getBuiltInStarter, globalStarterRefs, moveStarter, projectStarterConfig, projectStarterLocation, resolveStarters, sanitizeStarterRefs, STARTER_TRASH, starterKey, starterOptions, starterShifts, type DraftStarterRef, type StarterGroup, type StarterItem, type StarterRect } from './new-session-ui-helpers';
import { getWorkspacePaths, getWorkspacePrimaryPath, isBlankWorkspace, isMultiPathWorkspace, normalizeWorkspacePath } from '../ui/src/lib/workspacePaths';
import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';

type Ownership = ReturnType<typeof createNativeNewSessionOwnership>;
const action = 'min-h-11 px-3 py-2 rounded-xl bg-secondary active:bg-accent disabled:opacity-40 items-center justify-center';

export type NativeFirstSendPresentation = { source?: NativeSendFlightSource; sourceInset: number; viewport: { width: number; height: number }; focus: boolean };

export interface NativeNewSessionPageProps {
  deviceChatPreferences?: Parameters<typeof createNativeNewSessionOwnership>[0]['deviceChatPreferences'];
  project?: Project;
  directory?: string;
  sessionMetadata?: Parameters<typeof createNativeNewSessionOwnership>[0]['sessionMetadata'];
  active: boolean;
  projects?: Project[];
  /** Current active owner only; undefined clears the model but retains directory. */
  onSelection?: (directory: string, selection?: { providerID: string; modelID: string; variant?: string }, agent?: string) => void;
  onOpenChat: (target: ChatTarget, handoff: NativeNewSessionPageHandoff, presentation?: NativeFirstSendPresentation) => void;
  /** Notification only: native NavStack has already popped. Do not pop again. */
  onBack?: () => void;
}

export function NativeNewSessionPage(props: NativeNewSessionPageProps) {
  let alive = true;
  const current = () => alive && props.active && lifecycle() === 'active';
  const ownership = signal<Ownership | null>(null), switching = signal(false), error = signal(''), starterGesture = signal(false);
  const branchNotice = signal<ToastMessage | null>(null);
  function open(project?: Project, directory?: string) {
    try {
      const initialDirectory = props.directory ?? getWorkspacePrimaryPath(props.project);
      const sessionMetadata = project?.id === props.project?.id && (directory ?? getWorkspacePrimaryPath(project)) === initialDirectory ? props.sessionMetadata : undefined;
      const next = createNativeNewSessionOwnership({ project, directory, sessionMetadata, active: current, deviceChatPreferences: props.deviceChatPreferences });
      ownership.set(next);
      // A receipt left in `installed` by an interrupted handoff would freeze Agent/Model forever.
      void next.owner.ready.then(() => next.owner.phase() === 'installed' && !next.transferred() ? next.owner.discardStale() : false).catch(() => {});
    }
    catch { error.set(t('common.unavailable')); }
  }
  open(props.project, props.directory);
  async function changeProject(project: Project | undefined, directory: string) {
    const previous = ownership();
    if (!current() || switching() || !previous || previous.owner.phase() !== 'draft' || previous.owner.submitting()) return;
    const operation = previous.owner.operation()!;
    switching.set(true); error.set('');
    try {
      // Flush before retiring the current partition. Failed persistence keeps the
      // existing page/input instead of silently opening an empty new partition.
      await previous.owner.durable.flush();
      if (!current() || !operation.current()) return;
      await previous.disposePage();
      if (!alive || !operation.current()) return;
      open(project, directory);
    } catch (failure) {
      reportOwnedError(failure, { scope: operation.scope, current: () => current() && operation.current() });
    }
    finally { if (alive) switching.set(false); }
  }
  effect(() => {
    const entry = ownership();
    if (!current() || !entry?.transferred() || !entry.released()) return;
    open(entry.owner.project.id ? entry.owner.project : undefined, entry.owner.directory);
  });
  cleanup(() => { alive = false; void ownership()?.disposePage().catch(() => {}); });
  return <NavPage testID="new-session-page" title={t('mobile.menu.newSession')} headerBackTitle="" class="flex-1 bg-background" popOnSwipe={!current() || !starterGesture()} onDismiss={() => { starterGesture.set(false); void ownership()?.disposePage().catch(() => {}); props.onBack?.(); }}>
    <NativeToast testID="new-session-branch-complete" message={branchNotice()} active={current()} />
    <If when={!!error()}><View class="p-4 gap-2"><Text role="alert" class="text-sm text-destructive">{error()}</Text><If when={!ownership()}><Button class={action} onPress={() => { error.set(''); open(props.project, props.directory); }}><Text class="text-foreground">{t('chat.questionDelegate.retry')}</Text></Button></If></View></If>
    <Each of={ownership() ? [ownership()!] : []}>{entry => <NewSessionBody ownership={entry()} active={current} projects={() => props.projects ?? app.projects()} switching={switching} onChangeProject={changeProject} onOpenChat={props.onOpenChat} onSelection={props.onSelection} onStarterGestureChange={active => starterGesture.set(active)} onBranchNotice={branchNotice.set} />}</Each>
  </NavPage>;
}

function NewSessionBody(props: { ownership: Ownership; active: () => boolean; projects: () => Project[]; switching: () => boolean; onChangeProject: (project: Project | undefined, directory: string) => Promise<void>; onOpenChat: NativeNewSessionPageProps['onOpenChat']; onSelection?: NativeNewSessionPageProps['onSelection']; onStarterGestureChange?: (active: boolean) => void; onBranchNotice: (message: ToastMessage) => void }) {
  const request = captureHostRequest();
  const ownership = props.ownership, owner = ownership.owner;
  const panel = signal<'model' | 'agent' | 'project' | 'branch' | null>(null), mode = signal<'normal' | 'shell'>('normal');
  const branchBusy = signal(false);
  const error = signal(''), pending = signal(false), attaching = signal(false), recording = signal(false), commands = signal<Row[]>([]);
  const anchor = signal<ViewRef | null>(null);
  let editor: ViewRef | null = null, attachmentStrip: ViewRef | null = null, editorFocused = false;
  let alive = true, speech: SpeechSession | undefined, speechOperation = 0;
  let pendingProject: { project: Project | undefined; directory: string } | undefined;
  const current = () => alive && props.active() && owner.current() && !props.switching();
  const attachmentPicker = createAttachmentPick({ target: { kind: 'session', id: 'new-session-draft' }, current, call: native,
    busy: value => attaching.set(value), receive: attachment => owner.setAttachments([...owner.durable.attachments(), attachment]),
    failed: (phase, failure, retirement) => { if (alive) error.set(newSessionText('operationFailed')); if (phase === 'cancel' && retirement) reportOwnedError(failure, retirement, 'chat.attachments.retirementPending'); } });
  const selectionEnabled = () => current() && owner.phase() === 'draft' && !owner.submitting();
  const branchRoot = isBlankWorkspace(owner.project) || isMultiPathWorkspace(owner.project) ? '' : getWorkspacePrimaryPath(owner.project);
  const branches = createDraftBranchCatalog(owner, branchRoot, current);
  const pickerLabelStyle = { fontSize: 11, lineHeight: 14, fontWeight: '500', opacity: 0.8, flexShrink: 1, numberOfLines: 1 } as const;
  const pickerChip = 'h-[26px] px-1.5 flex-row items-center gap-1.5 rounded-lg active:bg-accent disabled:opacity-40';
  const catalog = createNewSessionCatalog(owner.directory, () => alive && owner.current(), request, app.runtimeScope() ? JSON.stringify(app.runtimeScope()) : undefined);
  let publishedSelection: string | undefined;
  effect(() => {
    if (!props.onSelection || !current()) { publishedSelection = undefined; return; }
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
      model: () => { Keyboard.dismiss(); panel.set('model'); },
      // This route already is the unsent draft. Reopening it is idempotent and
      // must not replace its durable owner, selection, references or attachments.
      new: () => { Keyboard.dismiss(); panel.set(null); },
    },
    notify: notice => error.set(t(notice === 'session-required' ? 'chat.btw.sessionRequired' : notice === 'plain-text-required' ? 'chat.btw.plainTextRequired' : 'common.unavailable')),
    submitPass: presetText => { void submit(presetText); },
  });
  const keyboard = createNativeReferenceKeyboard({ active: () => current() && !panel() && mode() === 'normal' && !recording(), scope: () => owner.durable.scope, text: owner.durable.draft, references: owner.durable.references, insert: owner.insertReference,
    chooseCommand: commandRouter.choose,
    commandActions: () => ['new', 'model', 'compact'],
    commandOwner: owner.operation,
  });
  const stopSpeech = () => { speechOperation++; speech?.abort(); speech = undefined; recording.set(false); };
  effect(() => {
    owner.operation();
    untracked(attachmentPicker.sync);
    if (current()) return;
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
    pending.set(true); error.set('');
    try { await work(); }
    catch (failure) {
      if (alive && props.active()) error.set(failure instanceof Error && failure.message === 'new-session-recovery-not-empty' ? newSessionText('recoveryNotEmpty') : failure instanceof Error && failure.message === 'new-session-recovery-directory-mismatch' ? newSessionText('recoveryMismatch') : newSessionText('operationFailed'));
    } finally { if (alive) pending.set(false); }
  }
  async function submit(presetText?: string, starter?: ViewRef | null) {
    if (!current() || owner.submitting() || ownership.transferred() || branchBusy() || keyboard.composing()) return;
    if (owner.phase() === 'draft' && !owner.durable.pendingSend() && !owner.durable.queueEdit() && commandRouter.submit() !== 'pass') return;
    const starterSource = starter?.measure().catch(() => null);
    const starterViewport = starter ? windowSize() : undefined;
    await perform(async () => {
      const receipt = await owner.submit({ inputMode: mode(), ...(presetText !== undefined ? { presetText } : {}) });
      if (!receipt || !current()) return;
      const pending = owner.durable.pendingSend();
      const source = pending?.files.length ? attachmentStrip : editor;
      const useStarter = !pending?.files.length && !!starterSource;
      const viewport = (useStarter ? starterViewport : undefined) ?? windowSize();
      const measurement = await (useStarter ? starterSource : source?.measure().catch(() => null));
      if (!current()) return;
      const presentation = { source: measurement ? Promise.resolve(measurement) : undefined, sourceInset: !useStarter && source === editor ? 10 : 0,
        viewport, focus: editorFocused };
      panel.set(null); stopSpeech();
      const handoff = ownership.transfer(receipt);
      try { props.onOpenChat(receipt.target, handoff, presentation); }
      catch (failure) { ownership.reclaim(handoff); throw failure; }
    });
  }
  async function attach(kind: 'images' | 'files') {
    if (!current() || attaching() || mode() === 'shell') return;
    const captured = owner.captureOperation();
    const added = await attachmentPicker.pick(captured, kind);
    if (added && captured.current() && current() && !panel() && mode() === 'normal' && !recording()) keyboard.focus();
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
      speech.on('end', result => { if (operation === speechOperation) { speech = undefined; recording.set(false); if (result.error && current()) error.set(t('chat.dictation.failed')); } });
    } catch { if (current() && operation === speechOperation) error.set(t('chat.dictation.failed')); }
  }
  async function loadCommands() {
    if (!current() || !owner.directory) return;
    const captured = owner.captureOperation();
    const result = rowsFrom(await captured.request(`/api/command?location%5Bdirectory%5D=${encodeURIComponent(owner.directory)}`));
    if (current() && captured.current()) commands.set(result);
  }
  const hasContent = () => !!owner.durable.draft().trim() || owner.durable.attachments().length > 0;
  const welcomeTitle = () => owner.project.name ? t('chat.emptyState.draftTitleWithProject', { project: owner.project.name }) : t('chat.emptyState.draftTitle');
  const projectTitleIndex = () => owner.project.name ? welcomeTitle().indexOf(owner.project.name) : -1;
  return <View class="flex-1">
    <If when={ownership.transferred()} else={<>
      <Scroll class="flex-1" contentClass="grow justify-center px-6 py-4 gap-4" contentStyle={nativeDensity().chat.welcome}>
        <View class="items-center">
          <Text class="text-foreground" style={{ fontSize: 30, lineHeight: 36, fontWeight: '400', letterSpacing: -0.75, textAlign: 'center', maxWidth: 448 }}><If when={projectTitleIndex() >= 0} else={welcomeTitle()}>{welcomeTitle().slice(0, projectTitleIndex())}<Text style={{ fontWeight: '500' }}>{owner.project.name}</Text>{welcomeTitle().slice(projectTitleIndex() + owner.project.name.length)}</If></Text>
          <NativeNewSessionStarters owner={owner} active={() => selectionEnabled() && !panel()} visible={() => owner.phase() === 'draft' && keyboardFrame().height === 0} onGestureActiveChange={props.onStarterGestureChange} onSubmit={(item, source) => {
            if (!selectionEnabled() || pending() || recording() || attaching()) return;
            const draft = owner.durable.draft();
            mode.set('normal');
            if (item.ref.type === 'skill') owner.insertReference({ kind: 'skill', value: item.ref.name, label: item.ref.name, scope: owner.durable.scope }, 0, 0);
            else owner.setDraftText(`${item.submitText}${draft.trim() ? `\n${draft}` : ''}`);
            void submit(undefined, source);
          }} />
        </View>
        <If when={owner.creationUnknown() && !owner.submitting()}><NewSessionRecovery owner={owner} current={current} pending={pending} perform={perform} /></If>
        <If when={owner.phase() !== 'draft' && !owner.submitting() && !!owner.durable.pendingSend()}><View testID="new-session-captured-input" class="rounded-xl bg-card p-3 gap-2"><Text class="text-xs text-muted-foreground">{newSessionText('capturedInput')}</Text><Text class="text-sm text-foreground">{owner.durable.pendingSend()?.text}</Text><Each of={owner.durable.pendingSend()?.files ?? []}>{file => <Text class="text-xs text-muted-foreground">{file().name}</Text>}</Each></View></If>
        <If when={!!owner.target()}><Text testID="new-session-existing-target" class="text-sm text-muted-foreground">{newSessionText('selectedSession', { id: owner.target()?.id ?? '' })}</Text></If>
        <If when={owner.status() === 'loading' || owner.durable.status() === 'loading'}><Text class="text-sm text-muted-foreground">{t('common.loading')}</Text></If>
        <If when={!storageFailed() && (owner.status() === 'error' || !!error())}><View testID="new-session-error" class="gap-2"><Text role="alert" class="text-sm text-destructive">{error() || (owner.creationUnknown() ? newSessionText('unknownTitle') : newSessionText('operationFailed'))}</Text><Button testID="new-session-storage-retry" class={action} disabled={!current() || pending() || owner.submitting()} onPress={() => { void perform(owner.retryStorage); }}><Text class="text-foreground">{t('chat.questionDelegate.retry')}</Text></Button></View></If>
      </Scroll>
      <View class="px-3 pt-2" style={{ ...nativeDensity().chat.composerOuter, paddingBottom: keyboardFrame().height > 0 ? 'calc(env(keyboard-inset-height) + 12px)' : 'calc(env(safe-area-inset-bottom) + 16px)' }}>
        <View class="mb-1.5 px-0.5 flex-row items-center gap-1.5">
          <Button testID="new-session-project" class={pickerChip} style={{ maxWidth: '46%' }} hitSlop={{ top: 8, bottom: 4 }} disabled={!selectionEnabled()}
            accessibilityLabel={`${owner.project.name || t('sessions.scheduledTasks.dialog.error.chooseProjectFirst')}${owner.directory ? ` ${owner.directory}` : ''}`} onPress={() => { Keyboard.dismiss(); panel.set('project'); }}>
            <NativeProjectIcon project={owner.project} active={current()} size={14} fallback={<Icon name="folder" size={14} />} />
            <Text class="text-foreground" style={pickerLabelStyle}>{owner.project.name || t('sessions.scheduledTasks.dialog.error.chooseProjectFirst')}</Text>
          </Button>
          <If when={!!branchRoot && (!!branches.branch() || branches.chipError())}>
            <Button testID="new-session-branch" class={pickerChip} style={{ maxWidth: '50%' }} hitSlop={{ top: 8, bottom: 4 }} disabled={!selectionEnabled()}
              accessibilityLabel={branches.branch() || t('chat.chatInput.branch')} onPress={() => { Keyboard.dismiss(); panel.set('branch'); }}>
              <Icon name="git-branch" size={14} /><Text class="text-foreground" style={pickerLabelStyle}>{branches.branch() || t('chat.chatInput.branch')}</Text>
            </Button>
          </If>
        </View>
        <NativeSessionComposer inputID="new-session-composer" attachID="new-session-attach" dictationID="new-session-dictate"
          surfaceRef={node => anchor.set(node)} editorRef={node => { editor = node; }} onFocus={() => { editorFocused = true; }} onBlur={() => { editorFocused = false; }} keyboard={keyboard} active={current() && !panel()} decorate={current()}
          value={owner.durable.draft()} decorationText={owner.durable.draft()} references={owner.durable.references()}
          attachments={mode() === 'normal' ? owner.durable.attachments() : undefined}
          label={t(mode() === 'shell' ? 'chat.chatInput.placeholder.shell' : 'chat.chatInput.placeholder.chatCompact')}
          placeholder={t(mode() === 'shell' ? 'chat.chatInput.placeholder.shell' : 'chat.chatInput.placeholder.chatCompact')} readonly={recording() || !current()}
          onChange={event => { const value = keyboard.beforeChange(event.value); if (!owner.durable.draft() && mode() === 'normal' && value.startsWith('!')) { mode.set('shell'); owner.setDraftText(value.slice(1)); } else owner.setDraftText(value); keyboard.refresh(); }}
          onAttach={kind => { void attach(kind); }} attachDisabled={!current() || attaching() || mode() === 'shell'}
          voiceVisible recording={recording()} voiceDisabled={!current() || owner.submitting()} onDictation={() => { void dictate(); }}
          modeControl={<If when={mode() === 'shell'}><Button testID="new-session-normal-mode" class="min-h-10 px-1" accessibilityLabel={t('settings.common.actions.cancel')} onPress={() => mode.set('normal')}><Text class="text-xs text-foreground">! ×</Text></Button></If>}
          accessories={<View ref={node => { attachmentStrip = node; }} class="flex-row flex-wrap gap-2"><Each of={owner.durable.attachments()}>{attachment => <NativeAttachmentCard file={attachment()} target={{ kind: 'session', id: 'new-session-draft', title: '', directory: owner.directory }} compact current={current} removeDisabled={owner.submitting()} removeTestID={`new-session-remove-attachment-${attachment().name}`} onRemove={() => owner.durable.removeAttachment(attachment())} />}</Each></View>}>
          <NativeNewSessionSelection owner={owner} catalog={catalog} active={selectionEnabled} onOpen={value => { Keyboard.dismiss(); panel.set(value); }} onError={() => error.set(newSessionText('operationFailed'))} />
          <NativeComposerSend filledWhenDisabled hasContent={hasContent()} inFlight={owner.submitting()} disabled={!current() || owner.status() === 'loading' || owner.durable.status() !== 'ready' || pending() || attaching() || recording() || keyboard.composing() || !owner.directory || !hasContent() && owner.phase() === 'draft' || owner.creationUnknown()} onPress={() => { void submit(); }} />
        </NativeSessionComposer>
        <If when={!!keyboard.commandTrigger() && !!anchor() && !panel()}><Overlay testID="new-session-command-panel" anchor={anchor()} placement="top" align="start" offset={8} margin={12} style={{ width: windowSize().width - 24 }} onPressOutside={keyboard.dismiss} onCancel={keyboard.dismiss}><NativeCommandSuggestions scope={owner.durable.scope} keyboard={keyboard} commands={commands()} loadCommands={loadCommands} context={commandContext} /></Overlay></If>
        <If when={!!keyboard.trigger() && !!anchor() && !panel()}><Overlay testID="new-session-reference-panel" anchor={anchor()} placement="top" align="start" offset={8} margin={12} style={{ width: windowSize().width - 24 }} onPressOutside={keyboard.dismiss} onCancel={keyboard.dismiss}><NativeReferencePicker scope={owner.durable.scope} keyboard={keyboard} open query={keyboard.trigger()?.query} request={request} onClose={keyboard.dismiss} /></Overlay></If>
      </View>
    </>}><View testID="new-session-transferred" class="p-5 gap-3"><Text class="text-sm text-muted-foreground">{newSessionText('handedOff')}</Text></View></If>
    <NativeNewSessionModal value={panel()} active={selectionEnabled} dismissible={!branchBusy()} onClose={() => panel.set(null)} onDismiss={value => {
      if (value !== 'project' && value !== 'branch') return;
      const choice = pendingProject; pendingProject = undefined;
      if (choice && selectionEnabled() && !panel() && (choice.directory !== owner.directory || choice.project?.id !== (owner.project.id || undefined))) void props.onChangeProject(choice.project, choice.directory);
    }} height={pickerSheetHeight(windowSize().height, safeArea())}>{(value, active, close, sheet) => <>
      <If when={value === 'model' || value === 'agent'}><ChatModels draft={owner} initialTab={value === 'agent' ? 'agent' : 'model'} active={active} onDone={close} sheet={sheet} embedded /></If>
      <If when={value === 'project'}><NewSessionProjects owner={owner} sheet={sheet} projects={props.projects} current={active} onChoose={async (project, directory) => { if (active()) { pendingProject = { project, directory }; close(); } }} /></If>
      <If when={value === 'branch'}><NewSessionBranches owner={owner} sheet={sheet} catalog={branches} active={active} close={close} onBusy={value => branchBusy.set(value)} onNotice={props.onBranchNotice}
        onChoose={directory => { if (active()) { pendingProject = { project: owner.project.id ? owner.project : undefined, directory }; close(); } }} /></If>
    </>}</NativeNewSessionModal>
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
    modelLoading={!model().modelID && catalog.busy()} modelUnavailable={false} modelDisabled={!current()} onCycle={() => { void cycle(); }} onOpen={value => { if (current()) props.onOpen(value); }} />;
}

function NativeNewSessionStarters(props: { owner: Ownership['owner']; active: () => boolean; visible: () => boolean; onSubmit: (item: StarterItem, source?: ViewRef | null) => void; onGestureActiveChange?: (active: boolean) => void }) {
  const request = captureHostRequest();
  const global = signal<DraftStarterRef[]>([]), project = signal<DraftStarterRef[]>([]), commands = signal<Row[]>([]), skills = signal<Row[]>([]);
  const globalReady = signal(false), projectReady = signal(false), loading = signal(false), catalogBusy = signal(false), saving = signal(false), error = signal('');
  const open = signal(false), search = signal(''), expanded = signal(false), overflow = signal(false);
  const drag = signal<{ id: string; dx: number; dy: number; over: string | null; rects: StarterRect[]; hidden: Set<string>; shifts: Map<string, { x: number; y: number }> } | null>(null);
  const refs = new Map<string, ViewRef>();
  const chipRects = signal(new Map<string, StarterRect>());
  let alive = true, wasActive = false, timer: ReturnType<typeof setTimeout> | undefined, gesture = 0, suppressed = false, origin: { x: number; y: number } | undefined;
  let layout: { width: number; height: number } | undefined;
  let touchActive = false, pressedID: string | undefined, measuredItems: StarterItem[] | undefined;
  const current = () => alive && props.active() && props.owner.current();
  const chipsActive = () => current() && props.visible() && !open();
  const chipVisible = (id: string) => { const rect = chipRects().get(id); return expanded() || !!rect && rect.y >= 0 && rect.y + rect.height <= 28; };
  const hasProject = !!props.owner.project.id && !!props.owner.project.path;
  const items = computed(() => [...resolveStarters(global(), 'global', commands(), skills(), t), ...resolveStarters(project(), 'project', commands(), skills(), t)]);
  const options = computed(() => starterOptions(global(), project(), commands(), skills(), t).filter(item => (item.group !== 'project' || hasProject) && `${item.label} ${item.ref.name}`.toLocaleLowerCase().includes(search().trim().toLocaleLowerCase())));
  async function send(path: string, method?: string, body?: unknown) {
    if (!current()) throw new Error('new-session-stale-starters');
    const result = await request(path, method, body);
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
    for (let index = 0; index < results.length; index++) {
      const result = results[index];
      if (result.status === 'rejected') { error.set(t('common.unavailable')); continue; }
      const rows = record(result.value)[index === 0 ? 'commands' : 'skills'];
      if (!Array.isArray(rows)) { error.set(t('common.unavailable')); continue; }
      (index === 0 ? commands : skills).set(rows.map(record));
    }
    catalogBusy.set(false);
  }
  async function load() {
    if (!current() || loading()) return;
    loading.set(true); error.set('');
    const results = await Promise.allSettled([send('/api/config/settings'), hasProject ? projectConfig() : Promise.resolve(null)]);
    if (!current()) { if (alive) loading.set(false); return; }
    const shared = results[0], scoped = results[1];
    if (shared.status === 'fulfilled' && pickerPreferences(shared.value)) { global.set(globalStarterRefs(record(shared.value))); globalReady.set(true); }
    else error.set(t('common.unavailable'));
    if (scoped.status === 'fulfilled') { project.set(scoped.value ? sanitizeStarterRefs(scoped.value.config.draftStarters) : []); projectReady.set(true); }
    else error.set(t('common.unavailable'));
    loading.set(false);
    if ([...global(), ...project()].some(ref => ref.type === 'skill' || !getBuiltInStarter(ref.name))) await loadCatalog();
  }
  async function persist(group: StarterGroup, update: (previous: DraftStarterRef[]) => DraftStarterRef[], active: () => boolean = current) {
    if (!current() || !active() || saving() || !(group === 'global' ? globalReady() : projectReady())) return;
    saving.set(true); error.set('');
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
      if (current() && active()) open.set(false);
    } catch { if (current() && active()) error.set(t('common.unavailable')); }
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
    untracked(() => { if (!active) { wasActive = false; open.set(false); } else if (!wasActive) { wasActive = true; void load(); } if (!enabled) { suppressed = true; cancelDrag(); } });
  });
  cleanup(() => { alive = false; suppressed = true; cancelDrag(); refs.clear(); });
  return <>
    <If when={props.visible()}><View class="mt-8 w-full gap-2" style={{ maxWidth: 448 }}>
      <View class="flex-row items-start gap-0.5">
        <View class="flex-1" style={{ maxHeight: expanded() ? undefined : 28, overflow: expanded() || !!drag() ? 'visible' : 'hidden' }}><View class="flex-row flex-wrap items-center justify-center gap-0.5" onLayout={event => layoutChips(event.bounds.size)}><Each of={items()}>{item => <View ref={ref => refs.set(item().id, ref)} onLayout={event => layoutChip(item().id, event.bounds)} accessibilityElementsHidden={!chipVisible(item().id)} style={{ zIndex: drag()?.id === item().id ? 10 : 0, opacity: !chipVisible(item().id) ? 0 : drag()?.id === item().id ? 0.6 : 1, pointerEvents: !chipVisible(item().id) ? 'none' : 'auto', transform: [{ translateX: translation(item().id).x }, { translateY: translation(item().id).y }], transitionProperty: 'transform', transitionDuration: drag()?.id === item().id ? 0 : 200, transitionTimingFunction: 'ease' }} onTouchStartCapture={event => { if (event.touches.length > 1) { touchActive = true; pressedID = undefined; suppressed = true; cancelDrag(); } else startDrag(item(), event.pageX, event.pageY); }} onTouchMoveCapture={event => moveDrag(event.pageX, event.pageY, event.touches.length)} onTouchEndCapture={finishDrag} onTouchCancel={() => { touchActive = false; suppressed = true; cancelDrag(); }} onMoveShouldSetResponderCapture={() => !!drag()} onResponderGrant={() => true} onResponderMove={event => moveDrag(event.pageX, event.pageY, event.touches.length)} onResponderRelease={finishDrag} onResponderTerminate={() => { touchActive = false; suppressed = true; cancelDrag(); }} onResponderTerminationRequest={() => !drag()} onBlur={() => { suppressed = true; cancelDrag(); }}>
          <Button testID={`new-session-preset-${item().submitText.startsWith('/') ? item().submitText.slice(1) : `skill-${item().ref.name}`}`} class="h-7 px-2 flex-row items-center gap-1 rounded-md active:bg-accent disabled:opacity-40" disabled={!chipsActive() || !chipVisible(item().id) || saving()} onPressDown={() => { if (!touchActive && chipsActive() && chipVisible(item().id) && !saving()) { pressedID = item().id; suppressed = false; } }} onPress={() => pressStarter(item())}><View style={{ opacity: 0.6 }}><Icon name={item().icon} size={12} color={token('muted-foreground')} /></View><Text class="text-xs text-muted-foreground">{item().label}</Text></Button>
        </View>}</Each></View></View>
        <If when={overflow() || expanded()}><Button testID="new-session-presets-expand" class="size-6 rounded-md items-center justify-center active:bg-accent" hitSlop={6} accessibilityLabel={t(expanded() ? 'chat.draftStarters.collapse' : 'chat.draftStarters.expand')} onPress={() => { if (!chipsActive() || saving()) return; if (touchActive) suppressed = true; cancelDrag(); expanded.set(!expanded()); }}><Icon name={expanded() ? 'arrow-up-s' : 'arrow-down-s'} size={14} /></Button></If>
        <View ref={ref => refs.set(STARTER_TRASH, ref)}><If when={!!drag()} else={<Button testID="new-session-presets-add" class="size-6 rounded-md items-center justify-center active:bg-accent disabled:opacity-40" hitSlop={6} disabled={!props.active() || loading() || saving() || !globalReady() || !projectReady()} accessibilityLabel={t('chat.draftStarters.add')} onPress={() => { if (!chipsActive() || loading() || saving() || !globalReady() || !projectReady()) return; suppressed = true; cancelDrag(); Keyboard.dismiss(); search.set(''); open.set(true); error.set(''); void loadCatalog(); }}><Icon name="add" size={14} color={token('muted-foreground')} /></Button>}><View testID="new-session-presets-trash" accessibilityLabel={t('chat.draftStarters.remove')} class="size-6 items-center justify-center rounded-md"><Icon name="delete-bin" size={14} color={token(drag()?.over === STARTER_TRASH ? 'destructive' : 'muted-foreground')} /></View></If></View>
      </View>
      <If when={loading()}><Text class="text-xs text-muted-foreground">{t('common.loading')}</Text></If>
      <If when={!!error() && !open()}><Text role="alert" class="text-xs text-destructive">{error()}</Text><Button testID="new-session-presets-retry" class={action} disabled={loading() || saving()} onPress={() => { void load(); }}><Text class="text-foreground">{t('chat.questionDelegate.retry')}</Text></Button></If>
    </View></If>
    <NativeNewSessionModal value={open() ? 'presets' : null} active={current} onClose={() => open.set(false)} height={pickerSheetHeight(windowSize().height, safeArea())}>{(_value, active) => <View class="flex-1 px-4 pt-4 gap-2"><Text class="text-base text-foreground font-semibold">{t('chat.draftStarters.add')}</Text><Input testID="new-session-presets-search" class="min-h-9 rounded-xl bg-card px-3 text-foreground android:placeholder:text-foreground/70" value={search()} readonly={!active()} onChange={event => { if (active()) search.set(event.value); }} placeholder={t('chat.draftStarters.searchPlaceholder')} accessibilityLabel={t('chat.draftStarters.searchPlaceholder')} /><NativeNewSessionInputAX field="presets" label={t('chat.draftStarters.searchPlaceholder')} />
      <If when={catalogBusy()}><Text class="text-sm text-muted-foreground">{t('common.loading')}</Text></If><If when={!!error()}><Text role="alert" class="text-sm text-destructive">{error()}</Text><Button testID="new-session-presets-catalog-retry" class={action} disabled={!active() || catalogBusy() || saving()} onPress={() => { if (active()) { error.set(''); void loadCatalog(); } }}><Text class="text-foreground">{t('chat.questionDelegate.retry')}</Text></Button></If>
      <Scroll class="flex-1" contentClass="gap-2" contentStyle={{ paddingBottom: safeArea().bottom }}><Each of={['built-in', 'command', 'skill'] as const}>{section => <If when={options().some(item => item.section === section())}><View class="gap-1"><Text class="text-xs text-muted-foreground">{t(section() === 'built-in' ? 'chat.draftStarters.sectionBuiltIn' : section() === 'command' ? 'chat.draftStarters.sectionCommands' : 'chat.draftStarters.sectionSkills')}</Text><Each of={options().filter(item => item.section === section())}>{item => <Button testID={`new-session-pin-${item().ref.type}-${item().ref.name}`} class="min-h-11 px-2 rounded-lg active:bg-accent disabled:opacity-40" disabled={!active() || saving()} onPress={() => { const selected = item(); void persist(selected.group, refs => refs.some(ref => starterKey(ref) === starterKey(selected.ref)) ? refs : [...refs, selected.ref], active); }}><Text class="text-sm text-foreground">{item().label}</Text></Button>}</Each></View></If>}</Each><If when={!catalogBusy() && !error() && !options().length}><Text class="text-sm text-muted-foreground">{t('chat.draftStarters.empty')}</Text></If></Scroll>
    </View>}</NativeNewSessionModal>
  </>;
}

function NewSessionProjects(props: { owner: Ownership['owner']; sheet: ModelPickerSheet; projects: () => Project[]; current: () => boolean; onChoose: (project: Project | undefined, directory: string) => Promise<void> }) {
  const directory = signal(props.owner.directory), pending = signal(false), search = signal('');
  const results = computed(() => scoreByFuzzyQuery(props.projects(), search().trim(), project => [project.name, ...getWorkspacePaths(project)]).map(entry => entry.item));
  async function choose(project: Project | undefined, path: string) { if (!props.current() || pending() || !path.trim()) return; pending.set(true); try { await props.onChoose(project, path.trim()); } finally { pending.set(false); } }
  function chooseDirectory() {
    const path = normalizeWorkspacePath(directory());
    const match = (project: Project) => getWorkspacePaths(project).reduce((size, root) => path === root || path.startsWith(root === '/' ? '/' : `${root}/`) ? Math.max(size, root.length) : size, 0);
    const current = props.owner.project;
    if (current.id && (path === normalizeWorkspacePath(props.owner.directory) || match(current))) { void choose(current, path); return; }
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
    <Scroll class="flex-1" keyboardShouldPersistTaps="handled" contentClass="pb-4">
      <If when={results().length > 0}><View class="rounded-2xl bg-card overflow-hidden px-1 py-1">
      <Each of={results()}>{project => <Button testID={`new-session-project-${project().id}`} class="min-h-[64px] px-3 py-2 gap-3 flex-row items-center rounded-xl active:bg-accent disabled:opacity-40"
        disabled={!props.current() || pending()} selected={project().id === props.owner.project.id} onPress={() => { void choose(project(), project().id === props.owner.project.id ? props.owner.directory : getWorkspacePrimaryPath(project())); }}>
        <NativeProjectIcon project={project()} active={props.current()} size={20} fallback={<Icon name="folder" size={20} />} />
        <View class="flex-1 min-w-0 gap-1"><Text class="text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{project().name}</Text><Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{getWorkspacePrimaryPath(project())}</Text></View>
        <If when={project().id === props.owner.project.id}><Icon name="check" size={16} /></If>
      </Button>}</Each></View></If>
      <If when={search().trim() && !results().length}><Text class="p-3 text-sm text-muted-foreground">{t('commandPalette.empty.noResults')}</Text></If>
    </Scroll>
    <View class="flex-row gap-2 pt-2" style={{ paddingBottom: 12 + (keyboardFrame().height > 0 ? 0 : safeArea().bottom) }}>
      <Input testID="new-session-directory" class="flex-1 min-h-11 rounded-xl bg-card px-3 text-foreground android:placeholder:text-foreground/70" value={directory()} onChange={event => directory.set(event.value)} readonly={!props.current()}
        placeholder={t('directoryExplorerDialog.pathInput.placeholder')} accessibilityLabel={t('directoryExplorerDialog.pathInput.placeholder')} autoCapitalize="none" autoCorrect={false} />
      <NativeNewSessionInputAX field="directory" label={t('directoryExplorerDialog.pathInput.placeholder')} />
      <Button testID="new-session-directory-choose" class={action} disabled={!props.current() || pending() || !directory().trim()} onPress={chooseDirectory}><Text class="text-foreground">{t('directoryExplorerDialog.footer.select')}</Text></Button>
    </View>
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
