import {
  cleanup,
  computed,
  effect,
  Keyboard,
  keyboardFrame,
  lifecycle,
  List,
  openUrl,
  Overlay,
  platform,
  safeArea,
  signal,
  Text,
  token,
  untracked,
  View,
  windowSize,
  type InputRef,
  type JSX,
  type NativeComponentRef,
  type Signal,
  type ViewRef,
} from 'nsh';
import { Haptics } from 'nsh/mobile';
import { Button } from 'nsh/base';
import { isRestartNotice } from '../ui/src/components/chat/message/assistantErrorPresentation';
import { collectTurnWorkspaceToolChanges } from '../ui/src/components/chat/lib/turns/workspaceTurnChanges';
import { createSessionOwnershipIndex } from '../ui/src/components/session/sidebar/sessionOwnership';
import { getWorkspacePaths } from '../ui/src/lib/workspacePaths';
import { EMPTY_COMPOSER_QUOTES } from '../ui/src/stores/composerQuotes';
import {
  appClass,
  botCreationContext,
  mountedChats,
  nav,
  openAppResourceFile,
  openChat,
  openChildChat,
  openResourceFile,
  resourceConnectionClear,
  showNewSession,
  type Route,
} from './app-navigation';
import { nativeAppearance, nativeChatTextStyle, nativeDensity } from './appearance';
import { AssistantComposerField } from './assistants-composer-field';
import { createContactCardBranches } from './assistants-contact-card';
import { NativeSendFlightRow, NativeSubmittedComposerText } from './assistants-send-flight';
import { AssistantAvatar } from './assistants-avatar-live';
import { assistantNativeBackTopInset, AssistantConversationHeader, AssistantProcessing, AssistantTranscriptRow, AssistantWallpaper } from './assistants-workspace';
import { NativeAttachmentCard } from './attachment-card';
import { nativeAttachmentSource, nativeMarkdownLink, type NativeMediaSource } from './attachment-presentation';
import { bindResourceWebPreview, resourceWebPreviewIntent } from './resource-web-preview';
import { attachmentFrom } from './attachments';
import { BlockingRequests } from './blocking';
import { NativeChatBackgroundWork } from './chat-background-work';
import { NativeConversationQuoteChips } from './chat-btw';
import { NativeChangesSheet, NativeComposerChanges } from './chat-changes';
import { HistoricalDiffUnavailable, type ChangesSource } from './chat-changes-model';
import { createComposerOutsideTap } from './chat-chrome';
import { NativeChatBackButton, NativeChatHeaderCollapse, NativeChatHeaderEdge } from './chat-chrome-native';
import { NativeComposerChrome, NativeComposerResizeHandle, NativeReadOnlyPromptBanner } from './chat-chrome-surfaces';
import { NativeComposerSelection } from './chat-composer-selection';
import { createChatDispatchController, type ChatDispatchController } from './chat-dispatch-controller';
import { NativeGoalChip, NativeGoalObjectiveCounter, NativeGoalRow } from './chat-goal';
import { chatPressFeedback, chatStreamFeedback } from './chat-haptics';
import { chatHeaderContextColor, ChatHeaderActions, ChatHeaderTitle, NativeChatHeader, type ChatHeaderOption } from './chat-header';
import { chatHeaderTitleWidth } from './chat-header-layout';
import { chatHeaderContextRatio } from './chat-header-metadata';
import { ChatSessionInfoSheet, createChatHeaderDisplay } from './chat-session-info';
import { NativeHoldToTalkOverlay, NativeHoldToTalkTouch } from './chat-hold-to-talk-view';
import { NativeChatMcp } from './chat-mcp';
import { createChatModeAdapter } from './chat-mode';
import { createChatOverlayCoordinator, type ChatOverlayCoordinator, type ChatResource } from './chat-overlay-coordinator';
import { NativeChatQueue, NativeQueueEditRecovery } from './chat-queue';
import { createChatScrollController, type ChatScrollController } from './chat-scroll-controller';
import { createChatSelectionController, type ChatSelectionController } from './chat-selection-controller';
import { NativeComposerTasks } from './chat-tasks';
import { NativeChatTimeline } from './chat-timeline';
import { createChatVoiceController, type ChatVoiceController } from './chat-voice-controller';
import { NativeComposerAttachmentMenu } from './composer-attachment-menu';
import { NativeCommandSuggestions } from './composer-controls';
import { NativeReferencePicker } from './composer-references-controls';
import { NativeComposerSend } from './composer-send';
import { deviceChatPreferences } from './settings-preferences-device';
import { NativeToast, type ToastMessage } from './error-notice';
import { NativeForkProgress, type NativeForkStage } from './fork-progress';
import { createNativeHistoryFocus, type NativeHistoryFocusState } from './history-focus';
import { createNativeHistoryList } from './history-list';
import type { NativeHistoryPresentation } from './history-presentation';
import { NativeHistoryLoading } from './history-loading';
import { createNativeHistoryRows } from './history-rows';
import { language, t } from './i18n';
import { Icon } from './Icon';
import { id, nameOf, record, text, type ChatTarget, type ContactAttachment, type Row } from './model';
import { hasFixedNavigationBack, NavPage } from './navigation-page';
import { NativeImagePreview } from './native-image-preview';
import type { NativeNewSessionPageHandoff } from './new-session';
import { peekNewSessionProviders, rememberNewSessionProviders } from './new-session-selection';
import { stableCatalogScope } from './catalog-persistence';
import { createChatSyncHintSmoother, shouldShowChatSyncHint } from './chat-sync-hint';
import { headerFadeStyle } from './outer-header';
import { HEADER_FADE_LENGTH } from './outer-header-core';
import { createPageOperations } from './page-operations';
import { SessionResourceSheet } from './resource-navigation';
import { directResourcePreviewKind, resourceParent, resourcePath, resourceWithin } from './resources-model';
import { native } from './runtime';
import { sameRuntimeScope } from './runtime-scope';
import { NativeSessionComposer } from './session-composer';
import { createSessionReplyMotion, SessionReplyMotionRow, SessionReplyMotionTail } from './session-reply-motion';
import { createSessionSwitcherSheet, NativeSessionSwitcherSheet } from './session-switcher';
import { NativeSpeechFollowButton } from './speech';
import { app, createChat, epoch, report, reportOwnedError, run, sessionWork } from './state';
import { nextStreamingHeightFloor } from './streaming-height-floor';
import { createNativeTranscriptHistory, NativeFailedUserActions, NativeMessageActions } from './transcript-actions';
import { createTranscriptActions } from './transcript-actions-core';
import { createNativeCompactionDisclosure, createNativeRetainedState, NativeTranscriptBody } from './transcript-body';
import { nativeMessageEntry, type NativeBodyRow } from './transcript-body-model';
import { NativeTurnChangesCard } from './transcript-changes';
import { turnChangesMessageID, turnChangesSignature, workspaceTurnChange } from './transcript-changes-model';
import { TranscriptSearchBar } from './transcript-search-bar';
import {
  createNativeReplyStatusPresentation,
  createNativeTurnModelNames,
  NativeSessionReplyStatus,
  NativeTurnInterruption,
  NativeTurnHeader,
} from './transcript-tools-turn';
import {
  createNativePendingHeaders,
  nativeRowTurnPresentation,
  nativeSessionReplyStatus,
  nativeSessionRowGap,
  nativeTurnHeaderMessage,
  nativeUserActionsVisible,
} from './transcript-tools-turn-model';
import { ResourceCard } from './workspace-surfaces';

export type ChatPageProps = {
  route: Extract<Route, { kind: 'chat' }>;
  target: ChatTarget;
  messageID?: string;
  handoff?: NativeNewSessionPageHandoff;
  footerExperiment?: Signal<boolean>;
  page?: typeof NavPage;
  pageRoute?: Route;
};

/**
 * Thin Chat composition view assembling five deep domain controllers:
 * - `chat-mode`: session vs assistant / remote strategy adapter
 * - `chat-overlay-coordinator`: mediator for all 11+ chat overlays, search, resize, and BTW
 * - `chat-selection-controller`: transcript quote selection state machine
 * - `chat-scroll-controller`: single-writer transcript scroll, chrome dock, history paging, and keyboard follow
 * - `chat-dispatch-controller` & `chat-voice-controller`: sending/flight/commands and speech/dictation/attachments
 */
export function Chat(props: ChatPageProps) {
  const Page = props.page ?? NavPage;
  const pageRoute = props.pageRoute ?? props.route;
  const mode = createChatModeAdapter(props.target);
  const { isSession: session, isRemote: remote, usesAndroidSessionHeader: androidSession, usesIosNativeHeader: ios } = mode;
  const nativeBotBack = !session && hasFixedNavigationBack();
  const isRouteOnTop = () => nav.routes().at(-1) === pageRoute;
  const operations = createPageOperations(isRouteOnTop, props.target.remote);
  const current = operations.displayCurrent;
  const chatToast = signal<ToastMessage | null>(null);
  const showChatError = (key: Parameters<typeof t>[0]) => {
    if (operations.current()) chatToast.set({ kind: 'error', title: t(key) });
  };
  let remoteWebPreview: ReturnType<typeof bindResourceWebPreview> | undefined;
  operations.onRetire(() => { chatToast.set(null); void remoteWebPreview?.close().catch(() => {}); remoteWebPreview = undefined; });

  let pendingModelWrite: Promise<boolean> | undefined;
  const conversationQuotes = signal<readonly string[]>(EMPTY_COMPOSER_QUOTES);
  const editorFocused = signal(false);
  const focusedAnswers = signal(0);
  // A question's custom answer owns the keyboard: the composer stays unfocused, collapsed and out of the keyboard's way.
  const answerOwnsKeyboard = () => focusedAnswers() > 0 && keyboardFrame().height > 0;
  const contactComposing = signal(false);
  const recording = signal(false);
  const attaching = signal(false);
  const composerHeight = signal(160);
  const focusState = signal<Readonly<NativeHistoryFocusState> | null>(null);
  let editor: InputRef | undefined;
  let compactEditor: ViewRef | null = null;
  let iosBackButton: NativeComponentRef | undefined;
  let replyStatusAccessor: (() => { label?: string } | null) | undefined;
  let pendingPresentationFlush: NativeHistoryPresentation | undefined;

  // Controller handles bound in strict DAG order (NSH evaluates computed/effect eagerly).
  let overlays!: ChatOverlayCoordinator;
  let selection!: ChatSelectionController;
  let scroll!: ChatScrollController;
  let dispatch!: ChatDispatchController;
  let voice!: ChatVoiceController;
  let replyMotion!: ReturnType<typeof createSessionReplyMotion>;

  const chat = createChat(props.target, {
    deviceChatPreferences,
    messageStreamTransport: () => nativeAppearance.current()?.messageStreamTransport ?? 'auto',
    followUpBehavior: () => nativeAppearance.current()?.followUpBehavior ?? null,
    beforeHistoryPresentationFlush: options => {
      if (scroll) scroll.footer.beforeHistoryPresentationFlush(options);
      else pendingPresentationFlush = options;
    },
    pendingModelWrite: () => pendingModelWrite,
    onGoalError: () => showChatError('chat.goal.toast.actionFailed'),
    ...(session ? {} : { canMarkAssistantRead: () => isRouteOnTop() && scroll?.following() === true && !overlays.searchOpen() && !overlays.liveContentBlocked() }),
    onQuotesAdmitted: quotes => {
      const staged = conversationQuotes();
      if (staged.length === quotes.length && staged.every((quote, index) => quote === quotes[index])) {
        conversationQuotes.set(EMPTY_COMPOSER_QUOTES);
      }
    },
    ...(session ? {
      beforeInboxDelivery: item => dispatch.animateInboxDelivery(item),
      loadLatestUser: true,
      disableInitialContextFill: !!props.route.firstSend || !!props.messageID,
      beforeOlderHistoryCommit: () => scroll.holdReadingPosition(),
      onLiveContent: (event, previous) => {
        if (isRouteOnTop() && !overlays.liveContentBlocked()) {
          chatStreamFeedback(event, previous, nativeAppearance.showReasoningTraces);
        }
      },
    } : {}),
  });

  const readOnlyPrompt = computed(chat.subagentPromptReadOnly);
  const statusCurrent = () => current() && chat.active() && lifecycle() === 'active';
  effect(() => {
    const operation = operations.operation();
    if (chat.draftStatus() !== 'error' || !chat.active() || !operation?.current()) return;
    untracked(() => reportOwnedError(undefined, {
      scope: operation.scope,
      current: () => operation.current() && chat.active(),
      retry: chat.retryDraft,
    }));
  });
  mountedChats.set(props.route, chat);
  cleanup(() => mountedChats.delete(props.route));

  const forkStage = signal<NativeForkStage | null>(null);
  const scopedChatTarget = (target: ChatTarget): ChatTarget => target.kind === 'session' && props.target.remote
    ? { ...target, remote: props.target.remote, remoteProject: props.target.remoteProject && { ...props.target.remoteProject, directory: target.directory } }
    : target;
  const history = createNativeTranscriptHistory({
    chat,
    target: props.target,
    current,
    operation: operations.operation,
    key: remote
      ? JSON.stringify([epoch(), ...mode.remoteIdentityParts, props.target.directory, props.target.id])
      : `${epoch()}:${props.target.kind}:${props.target.directory}:${props.target.id}`,
    storageKey: encodeURIComponent(JSON.stringify([app.connection()?.id, ...mode.remoteIdentityParts, props.target.directory, props.target.kind, props.target.id])),
    onOpenChat: target => { if (current() && chat.active()) openChat(scopedChatTarget(target), { forked: true }); },
    onForkStage: forkStage.set,
    onFocusComposer: () => { if (canEditDraft()) editCompactDraft(); },
    onNotify: message => { if (operations.current()) chatToast.set(message); },
  });
  effect(() => { if (forkStage() === 'opening' && !isRouteOnTop()) forkStage.set(null); });
  operations.onRetire(() => forkStage.set(null));

  const sessionProject = computed(() => {
    if (!session || remote) return undefined;
    const item = app.sessions().find(entry => entry.id === props.target.id && entry.directory === props.target.directory) ?? props.target;
    const projects = app.projects();
    const registry = projects.map(project => ({ id: project.id, normalizedPath: project.path, paths: project.paths }));
    const owner = createSessionOwnershipIndex([item], registry, new Map(), false).bySessionId.get(item.id);
    return projects.find(project => project.id === owner?.projectId);
  });
  const workspaceDirectories = computed(() => getWorkspacePaths(props.target.remoteProject?.project ?? sessionProject()));
  const projectHistoryRows = createNativeHistoryRows(mode.isAssistant ? props.target.id : undefined, session ? props.target.directory : undefined);
  const contactBranches = mode.isAssistant ? createContactCardBranches(operations.operation) : undefined;

  const headerSelection = signal<Row>({});
  // Seed from the persisted/picker catalog keyed by stable Host identity so names survive foreground leases.
  const catalogScope = stableCatalogScope(app.connection(), props.target.remote) ?? (app.runtimeScope() ? JSON.stringify(app.runtimeScope()) : undefined);
  const turnModelName = createNativeTurnModelNames(() => !remote && current() && chat.active(), props.target.directory,
    remote ? [] : peekNewSessionProviders(props.target.directory, catalogScope),
    {
      awaitCatalog: !remote,
      peek: remote ? undefined : () => peekNewSessionProviders(props.target.directory, catalogScope),
      remember: body => rememberNewSessionProviders(props.target.directory, catalogScope, body),
    });
  const changesGenerationContext = () => {
    const selected = headerSelection(), model = record(selected.model);
    return {
      ...(session ? { sessionID: props.target.id } : {}),
      preferredProviderID: text(model.providerID) || text(selected.providerID) || undefined,
      preferredModelID: text(model.id) || text(model.modelID) || text(selected.modelID) || undefined,
    };
  };
  function turnHeader(row: ReturnType<typeof projectHistoryRows>[number]) {
    const selected = headerSelection(), model = record(selected.model);
    const chosen = {
      providerId: text(model.providerID) || text(selected.providerID),
      modelId: text(model.id) || text(model.modelID) || text(selected.modelID),
    };
    return nativeTurnHeaderMessage(row, {
      active: row.isLastTurn && (chat.busy() || row.turn?.completionDisposition === 'active'),
      composer: chosen,
      session: chosen,
      agent: text(selected.agent) || undefined,
    });
  }

  const uncertainGoal = () => { const pending = chat.pendingSend(); return !!(pending?.uncertain && pending.command?.name === 'goal'); };
  const goalEnabled = () => !remote && session && nativeAppearance.current()?.sessionGoalEnabled === true;

  // 1. Facade: optimistic dispatch, send flight, admission, queue animations, slash commands, references.
  dispatch = createChatDispatchController({
    target: props.target,
    handoff: props.handoff,
    firstSend: props.route.firstSend,
    chat,
    operations,
    conversationQuotes,
    readOnlyPrompt,
    composerHeight,
    headerBottom: mode.headerBottom,
    readTranscriptMetrics: () => scroll.readTranscriptMetrics(),
    observeReplyMotion: (id, listener) => replyMotion.observe(id, listener),
    isRouteOnTop,
    chromeState: () => scroll.chromeState(),
    atLatest: () => scroll.atLatest(),
    editorExpanded: () => editorExpanded(),
    following: () => scroll.following(),
    setFollowing: next => scroll.setFollowing(next),
    resumeLatest: () => scroll.resumeLatest(),
    scrollTranscriptToEnd: animated => scroll.transcriptRef()?.scrollToEnd({ animated }),
    searchOpen: () => overlays.searchOpen(),
    recording,
    attaching,
    selectionBar: () => selection.selectionBar(),
    contactComposing,
    uncertainGoal,
    editor: () => editor,
    compactEditor: () => compactEditor,
    btwOwner: () => overlays.btw()?.owner ?? null,
    openNewSessionDraft,
    openSelection,
    openTimeline: () => overlays.timelineOpen.set(true),
    historyActions: () => ({
      undo: () => history.sessionActions.undo(),
      redo: () => history.sessionActions.redo(),
      fork: () => history.sessionActions.fork(),
    }),
    showChatError,
    replyStatusLabel: () => replyStatusAccessor?.()?.label,
  });
  const hasComposerContent = computed(dispatch.hasComposerContent);

  let priorContactTail: string | undefined;
  let enteringContactRows = new Set<string>();
  let priorSessionTail: string | undefined;
  let enteringSessionReply: string | undefined;

  const bodyRows = computed(() => {
    const rows = projectHistoryRows(dispatch.displayedMessages(), workspaceDirectories(), nativeAppearance.current()?.showTurnChangedFiles !== false);
    if (mode.isAssistant) {
      const tail = rows.at(-1)?.key;
      if (tail !== priorContactTail) {
        const previous = priorContactTail ? rows.findIndex(row => row.key === priorContactTail) : -1;
        enteringContactRows = new Set(previous >= 0 && previous < rows.length - 1 ? rows.slice(previous + 1).filter(row => row.head.role === 'assistant').map(row => row.key) : []);
        priorContactTail = tail;
      }
    } else {
      const tail = rows.at(-1);
      if (tail?.key !== priorSessionTail) {
        enteringSessionReply = tail?.head.role === 'assistant' && rows.length >= 2 && rows.at(-2)?.key === priorSessionTail ? tail.key : undefined;
        priorSessionTail = tail?.key;
      }
    }
    return rows;
  });
  const noBodyRows: readonly NativeBodyRow[] = [];
  // A cold open without a displayable window still reveals the first page and its automatic older pages together
  // instead of growing page by page.
  const coldOpeningRows = computed(() => session && !dispatch.sendDispatch() && !props.route.firstSend && !chat.historyDisplayable() && chat.initialHistoryPending() ? noBodyRows : bodyRows());
  // NSH matches List items by ===; keyExtractor only labels viewability tokens.
  const historyList = createNativeHistoryList(coldOpeningRows);
  const latestRowKey = computed(() => bodyRows().at(-1)?.key);
  const latestIsReply = computed(() => bodyRows().at(-1)?.head.role === 'assistant');

  const projectPendingHeaders = createNativePendingHeaders();
  // A failed send has nothing on the way; its message carries the failure instead.
  const replyStatus = computed(() => session && statusCurrent() && !chat.forms().length && !dispatch.failedMessageID()
    ? nativeSessionReplyStatus(bodyRows().at(-1), {
      sending: chat.sending(),
      pendingID: dispatch.sendDispatch()?.message.id,
      establishing: !!props.handoff && dispatch.sendDispatch()?.message.id === props.handoff.receipt.inputID,
      live: chat.busy(),
      sessionID: props.target.id,
      translate: t,
      retry: chat.retry(),
      permission: chat.permissions().length > 0,
      executionFailed: !!chat.executionError(),
    }) : null);
  replyStatusAccessor = replyStatus;
  /** The outgoing message's own delivery mark: a spinner while it uploads and posts, a retry badge after a retryable failure. */
  const userSendState = (id: string): 'sending' | 'failed' | undefined => {
    if (!session || dispatch.optimisticMessage()?.id !== id) return undefined;
    if (dispatch.failedMessageID() === id) return 'failed';
    return chat.sending() && !dispatch.sendFlight.hidden(id) ? 'sending' : undefined;
  };
  const replyStatusPresentation = session ? createNativeReplyStatusPresentation(replyStatus, statusCurrent) : undefined;
  const hasTranscript = () => mode.isAssistant ? bodyRows().length > 0 : dispatch.displayedMessages().length > 0 || !!replyStatusPresentation?.displayed();
  const statusBelowRows = () => !!latestRowKey() && !!replyStatusPresentation?.displayed();
  const statusInListFooter = () => !latestIsReply() && !!replyStatusPresentation?.displayed();
  const pendingHeaders = computed(() => projectPendingHeaders(bodyRows(), chat.busy() || !!dispatch.sendDispatch() && !!replyStatus()?.label, chat.streamingMessageIDs().size > 0));
  const pendingTailHeader = computed(() => {
    const row = bodyRows().at(-1);
    return row && pendingHeaders().has(row.head.id) ? row : undefined;
  });
  const sessionRowGaps = computed(() => {
    if (mode.isAssistant) return new Map<string, number>();
    const rows = bodyRows(), suppressTailGap = statusBelowRows() && statusInListFooter() && !pendingTailHeader();
    const map = new Map<string, number>();
    for (let index = 0; index < rows.length; index++) {
      map.set(rows[index]!.key, nativeSessionRowGap(rows, index, { suppressTailGap }));
    }
    return map;
  });

  const activityChoices = signal<Record<string, boolean>>({});
  const rowDisclosures = createNativeRetainedState();
  const compactionScope = computed(() => JSON.stringify([app.connection()?.id, props.target.directory, props.target.id]));
  const compactionDisclosure = computed(() => { compactionScope(); return createNativeCompactionDisclosure(); });
  const composerAnchor = signal<ViewRef | null>(null);
  const composerActionsAnchor = signal<ViewRef | null>(null);
  const suggestionsAnchor = () => overlays.resizedComposer() ? composerActionsAnchor() : composerAnchor();

  const canEditDraft = () => current() && chat.active() && lifecycle() === 'active' && !readOnlyPrompt();
  const openingEditor = signal(false);
  let focusTimeout: ReturnType<typeof setTimeout> | undefined;
  const editorExpanded = () => openingEditor() || overlays.composerPinned();
  function finishOpeningEditor() {
    clearTimeout(focusTimeout);
    focusTimeout = undefined;
    openingEditor.set(false);
  }
  function blurComposer() {
    finishOpeningEditor();
    if (editorFocused()) editor?.blur();
  }
  const outsideTap = createComposerOutsideTap(() => editorFocused() && statusCurrent(), blurComposer);
  const outsideTouch = () => androidSession && editorFocused() ? outsideTap : undefined;
  cleanup(finishOpeningEditor);
  operations.onRetire(finishOpeningEditor);
  function showEditor() {
    openingEditor.set(true);
    clearTimeout(focusTimeout);
    focusTimeout = setTimeout(finishOpeningEditor, 350);
  }
  function editCompactDraft(caret?: number) {
    if (!canEditDraft()) return;
    showEditor();
    requestAnimationFrame(() => {
      if (!openingEditor() || !canEditDraft() || selection.selectionBar()) return;
      if (caret !== undefined) dispatch.referenceKeyboard.restoreSelection(caret, true);
      else editor?.focus();
    });
  }

  function openBtwMarkdownLink(href: string) {
    const lane = overlays.btwOperations?.operation();
    const linkCurrent = () => lane === overlays.btwOperations?.operation() && !!lane?.current() && overlays.btwOnTop() && lifecycle() === 'active';
    if (!lane?.scope || !linkCurrent()) return;
    const link = nativeMarkdownLink(href, props.target, lane.scope.hostID, app.connection()?.url);
    if (link?.kind === 'external') void openUrl(link.href).catch(() => {});
    else if (link?.kind === 'file') void run(async () => openAppResourceFile(link.path, props.target.directory, link.line), { current: linkCurrent });
  }

  // 2. Mediator: overlays, search, resize, voice flags, and BTW lifecycle.
  overlays = createChatOverlayCoordinator({
    target: props.target,
    mode,
    current,
    active: () => chat.active(),
    readOnlyPrompt,
    goalEnabled,
    onGoalDisabled: () => chat.goal.controller.setArmed(false),
    editorFocused,
    keyboardElsewhere: answerOwnsKeyboard,
    selectedQuote: () => selection.selectedQuote(),
    bodyRows,
    workspaceDirectories,
    recording,
    attaching,
    onRevealSearchHit: hit => {
      if (!hit) return;
      scroll.setFollowing(false);
      const index = historyList.indexOf(hit.rowKey) ?? hit.rowIndex;
      scroll.transcriptRef()?.scrollToIndex({ index, animated: true, viewPosition: 0.5 });
    },
    btw: {
      route: props.route,
      routes: nav.routes,
      pushRoute: route => nav.push(route),
      replaceRoute: (previous, next) => nav.setRoutes(nav.routes().map(entry => entry === previous ? next : entry)),
      removeRoute: route => nav.setRoutes(nav.routes().filter(entry => entry !== route)),
      runtimeScope: app.runtimeScope,
      createPageOperations,
      changesGenerationContext,
      turnModelName,
      onOpenLink: openBtwMarkdownLink,
    },
  });
  effect(() => {
    if (!goalEnabled()) { overlays.goalPanel.set(false); chat.goal.controller.setArmed(false); return; }
    if (!current() || !chat.active() || lifecycle() !== 'active') return;
    return chat.goal.observe();
  });

  // 3. State machine: transcript text selection & quoting.
  selection = createChatSelectionController({
    mode,
    operation: operations.operation,
    operationCurrent: operations.current,
    btwOperation: () => overlays.btwOperation(),
    btw: () => overlays.btw(),
    statusCurrent,
    isRouteOnTop,
    readOnlyPrompt,
    resizedComposer: () => overlays.resizedComposer(),
    recording: () => overlays.recording(),
    editorFocused,
    sending: () => chat.sending(),
    canSend: () => chat.canSend(),
    inputMode: () => dispatch.inputMode(),
    conversationQuotes,
    runtimeScope: app.runtimeScope,
    editCompactDraft,
  });

  // 4. Single-writer scroll controller: list ref, chrome dock, history pagination, reading hold, followBottom, keyboard/composer auto-scroll.
  scroll = createChatScrollController({
    mode,
    current,
    active: () => chat.active(),
    isRouteOnTop,
    operation: operations.operation,
    historyGeneration: chat.historyGeneration,
    bodyRowCount: () => bodyRows().length,
    historyKeys: historyList.keys,
    historyIndexOf: historyList.indexOf,
    more: chat.more,
    loading: chat.loading,
    olderLoading: chat.olderLoading,
    historyError: chat.historyError,
    hasGap: chat.hasGap,
    streamState: chat.streamState,
    loadOlder: automatic => chat.loadOlder(automatic),
    loadLatestMessages: () => chat.load(false, ['messages']),
    onLoadOlderError: () => showChatError('chat.history.loadOlderFailed'),
    busy: chat.busy,
    sending: chat.sending,
    sendDispatchActive: () => !!dispatch.sendDispatch(),
    sendFlightPending: () => !!dispatch.sendFlight.pending(),
    cancelSendFlight: () => dispatch.sendFlight.cancel(),
    streamingCount: () => chat.streamingMessageIDs().size,
    replyStatusDisplayed: () => !!replyStatusPresentation?.displayed(),
    searchOpen: () => overlays.searchOpen(),
    focusLoading: () => focusState()?.status === 'loading',
    editorFocused,
    onReadHistory: session ? blurComposer : undefined,
    composerHeight,
    footerExperiment: props.footerExperiment,
    footerContentKey: () => {
      const appearance = nativeAppearance.current();
      return JSON.stringify([language(), windowSize().width, appearance?.fontSize, appearance?.fonts]);
    },
    speechFollow: () => voice?.speechFollow,
    clearQuoteSelection: () => selection.clearQuoteSelection(),
    transcriptMotion: {
      scrolled: frame => replyMotion?.scrolled(frame),
      dragStart: () => replyMotion?.dragStart(),
      dragEnd: () => replyMotion?.dragEnd(),
    },
  });
  if (pendingPresentationFlush) {
    scroll.footer.beforeHistoryPresentationFlush(pendingPresentationFlush);
    pendingPresentationFlush = undefined;
  }
  effect(() => {
    if (scroll.chromeState().dock > 0) untracked(overlays.statusPopovers.close);
  });
  function focusQueueDraft() {
    if (scroll.chromeState().dock === 0) editCompactDraft();
  }

  replyMotion = createSessionReplyMotion(
    () => scroll.following() && !overlays.searchOpen() && operations.current() && chat.active() && lifecycle() === 'active',
    historyList.indexOf,
    scroll.readTranscriptMetrics,
    session ? () => !scroll.following() : undefined,
  );

  // 5. Facade: speech playback, auto-read, voice dictation, hold-to-talk, attachments, route sync/active.
  voice = createChatVoiceController({
    route: props.route,
    target: props.target,
    chat,
    operations,
    statusCurrent,
    readOnlyPrompt,
    recording: overlays.recording,
    tapRecording: overlays.tapRecording,
    attaching: overlays.attaching,
    inputMode: dispatch.inputMode,
    admissionState: dispatch.admissionState,
    displayingSubmittedDraft: dispatch.displayingSubmittedDraft,
    displayedDraft: dispatch.displayedDraft,
    composerComposing: dispatch.composerComposing,
    sendDisabled: dispatch.sendDisabled,
    sendDraft: dispatch.sendDraft,
    cancelSendDispatch: () => { dispatch.sendFlight.cancel(); dispatch.clearDispatch(); },
    editCompactDraft,
    canEditDraft,
    focusEditor: editCompactDraft,
    referenceSelection: () => dispatch.referenceKeyboard.selection(),
    composerHeight: scroll.composerHeight,
    transcriptRef: scroll.transcriptRef,
    coldOpeningRows,
    indexOfRow: historyList.indexOf,
    setFollowing: scroll.setFollowing,
    hasSessionResource: () => !!overlays.sessionResource(),
    showChatError,
    onReadOnlyPrompt: () => {
      overlays.modelPicker.set(null);
      overlays.goalPanel.set(false);
      overlays.statusPopovers.close();
      dispatch.dismissReferences();
    },
  });
  const composerDictation = { enabled: voice.voiceEnabled, recording: overlays.tapRecording, onPress: voice.pressDictation };
  const previewDraft = computed(() => editorExpanded() ? '' : voice.composerText().trim() || dispatch.submittedText());

  // History focus reveal (deep-link messageID / timeline jump).
  const focusScope = () => JSON.stringify([app.connection()?.id, ...mode.remoteIdentityParts, epoch(), props.target.kind, props.target.directory, props.target.id, chat.historyGeneration()]);
  const messageFocus = createNativeHistoryFocus({
    current: () => statusCurrent() && chat.messagesResolved(),
    scope: focusScope,
    hasMessage: id => coldOpeningRows().some(row => row.messages.some(message => message.id === id)),
    isHidden: id => {
      const boundary = chat.revert()?.messageID;
      if (!boundary) return false;
      const messages = chat.messages(), cut = messages.findIndex(message => message.id === boundary), index = messages.findIndex(message => message.id === id);
      return cut >= 0 && index >= cut;
    },
    more: chat.more,
    olderLoading: chat.olderLoading,
    historyError: chat.historyError,
    loadOlder: () => chat.loadOlder(),
    reveal: id => {
      const list = scroll.transcriptRef(), row = coldOpeningRows().find(entry => entry.messages.some(message => message.id === id));
      const index = row ? historyList.indexOf(row.key) : undefined;
      if (!list || index === undefined) return false;
      scroll.setFollowing(false);
      list.scrollToIndex({ index, animated: false, viewPosition: .5 });
      return true;
    },
    changed: value => focusState.set(value),
  });
  let focusedScope: string | undefined;
  effect(() => {
    const scope = focusScope(), active = statusCurrent();
    if (!active || focusedScope && focusedScope !== scope) { messageFocus.cancel(); return; }
    if (!props.messageID || !chat.messagesResolved() || !scroll.transcriptRef() || chat.historyRepairPending()) return;
    bodyRows();
    if (focusedScope) return;
    focusedScope = scope;
    void messageFocus.focus(props.messageID);
  });
  cleanup(() => messageFocus.cancel());

  // First-send keyboard handoff focus restoration.
  let restoreFirstFocus = props.route.firstSend?.focus === true;
  const firstKeyboardHandoff = props.route.firstSend?.keyboardHandoff;
  const firstAttachmentOnIOS = restoreFirstFocus && firstKeyboardHandoff == null && platform.os === 'ios' && !!props.handoff?.owner.durable.pendingSend()?.files.length;
  let firstFocusFrame: number | undefined;
  const canRestoreFirstFocus = () => current() && (firstKeyboardHandoff == null
    ? chat.canSend() : chat.active() && lifecycle() === 'active' && !readOnlyPrompt());
  function restoreFirstEditorFocus() {
    if (!restoreFirstFocus || !canRestoreFirstFocus() || !editor || firstFocusFrame !== undefined) return;
    // On older iOS shells, reopening the keyboard would change the attachment's landing geometry.
    if (firstAttachmentOnIOS) {
      const phase = dispatch.admissionState();
      if (dispatch.sendFlight.pending() || !dispatch.sendDispatch() && (phase === 'idle' || phase === 'sending')) return;
    }
    showEditor();
    firstFocusFrame = requestAnimationFrame(() => {
      firstFocusFrame = undefined;
      restoreFirstFocus = false;
      if (openingEditor() && canRestoreFirstFocus() && !editorFocused()) editor?.focus();
    });
  }
  function bindSessionEditor(node: InputRef) { editor = node; restoreFirstEditorFocus(); }
  effect(() => { if (restoreFirstFocus) restoreFirstEditorFocus(); });
  const cancelFirstFocus = () => {
    if (firstKeyboardHandoff != null) void native('navigation.keyboard-handoff', { cancel: firstKeyboardHandoff }).catch(() => {});
    restoreFirstFocus = false;
    if (firstFocusFrame !== undefined) cancelAnimationFrame(firstFocusFrame);
    firstFocusFrame = undefined;
  };
  operations.onRetire(cancelFirstFocus);
  cleanup(cancelFirstFocus);

  // Page-local turn diff, resource, link, and header option helpers.
  function openTurnChanges(source: Extract<ChangesSource, { kind: 'turn' }>, row: NativeBodyRow) {
    const lane = operations.operation();
    if (!lane?.current()) return;
    const secondary = row.turn?.turnWorkspaceChanges;
    const directories = workspaceDirectories();
    overlays.modelPicker.set(null);
    overlays.changesSource.set({
      ...source,
      ...(props.target.remote ? { remote: props.target.remote } : {}),
      loadFile: secondary?.length ? async path => {
        const file = secondary.find(item => item.file === path);
        if (!file) return undefined;
        if (!lane.current() || !file.hasSlimParts) throw new HistoricalDiffUnavailable('Historical diff body unavailable');
        await chat.activityMaterialization.request(file.sourceMessageIds);
        if (!lane.current()) throw new Error('Historical diff source changed');
        const messages = new Set(file.sourceMessageIds);
        const entries = chat.visibleMessages().filter(message => messages.has(message.id)).map(nativeMessageEntry);
        const full = collectTurnWorkspaceToolChanges(entries, source.directory, directories).find(item => item.absolutePath === file.absolutePath);
        if (!full || full.hasSlimParts || entries.length !== messages.size) throw new HistoricalDiffUnavailable('Historical diff body unavailable');
        return workspaceTurnChange(full);
      } : undefined,
    });
  }
  async function revertTurnChanges(messageID: string, stillVisible: () => boolean) {
    if (readOnlyPrompt() || chat.busy() || chat.sending() || chat.historyBusy()) return;
    const lane = operations.operation();
    if (!lane?.current()) return;
    const message = () => stillVisible() ? chat.visibleMessages().find(item => item.id === messageID) : undefined;
    const options = history.props(message);
    const actions = createTranscriptActions(options);
    if (!message() || actions.pending() || !lane.current() || readOnlyPrompt() || !message()) return;
    try { await actions.revert(true); }
    catch (failure) { options.onError(failure, 'revert'); }
  }

  function previewAttachment(file: ContactAttachment) {
    if (!current() || !chat.active()) return;
    const lane = operations.operation();
    if (!lane?.current() || !lane.scope || !mode.isAssistant || file.hostID !== lane.scope.hostID || file.assistantID !== props.target.id || !chat.attachments().includes(file)) return;
    try {
      const snapshot = attachmentFrom(file, { hostID: lane.scope.hostID, target: props.target });
      if (snapshot.kind !== 'contact') return;
      nav.push({ kind: 'contact-attachment-preview', file: Object.freeze(snapshot), expectedHost: Object.freeze({ ...lane.scope }) });
    } catch { showChatError('native.feedback.operation'); }
  }
  function previewMessageAttachment(file: Row) {
    const lane = operations.operation();
    if (!lane?.current() || !lane.scope || !chat.active()) return;
    const source = nativeAttachmentSource(file, props.target, lane.scope.hostID, app.connection()?.url);
    if (source.kind === 'contact') nav.push({ kind: 'contact-attachment-preview', file: Object.freeze(source.file), expectedHost: Object.freeze({ ...lane.scope }) });
    else if (source.kind === 'file') openChatFile(source.path, props.target.directory);
    else if (source.kind === 'inlineMedia' || source.kind === 'publicMedia' || source.kind === 'remoteMedia') openChatMedia(source);
    else if (source.kind === 'direct' && /^https?:/.test(source.src)) void run(async () => { if (!(await openUrl(source.src)).opened) throw new Error(t('mobile.files.error.readUnavailable')); });
  }
  function openChatResource(resource: ChatResource) {
    const lane = operations.operation();
    if (!lane?.current() || !lane.scope || !chat.active() || !isRouteOnTop() || overlays.sessionResource()) return;
    overlays.sessionResource.set({ ...resource, expectedHost: lane.scope });
  }
  function openChatMedia(media: NativeMediaSource) {
    openChatResource({ directory: props.target.directory, media });
  }
  function openChatLinkedFile(path: string, directory: string, targetLine?: number) {
    const project = directory.startsWith('/') ? resourcePath(directory) : undefined;
    const root = project && resourceWithin(path, project) ? project : resourceParent(path, '/') ?? '/';
    openChatResource({ directory: root, path, targetLine });
  }
  function openChatToolFile(path: string, directory: string, targetLine?: number) {
    if (session && path.startsWith('/')) {
      openChatLinkedFile(resourcePath(path), directory, targetLine);
      return;
    }
    openChatFile(path, directory, targetLine);
  }
  function openChatFile(path: string | undefined, directory: string, targetLine?: number) {
    if (!session) {
      if (path === undefined) { nav.push({ kind: 'files', directory, path: directory }); return; }
      const root = resourcePath(directory), absolute = resourcePath(path.startsWith('/') ? path : root + '/' + path);
      if (!resourceWithin(absolute, root)) throw new Error(t('mobile.files.error.readUnavailable'));
      if (directResourcePreviewKind(absolute)) { openChatResource({ directory: root, path: absolute, targetLine }); return; }
      openResourceFile(path, directory, targetLine);
      return;
    }
    const root = resourcePath(directory), absolute = path === undefined ? undefined : resourcePath(path.startsWith('/') ? path : root + '/' + path);
    if (absolute !== undefined && !resourceWithin(absolute, root)) throw new Error(t('mobile.files.error.readUnavailable'));
    openChatResource({ directory: root, path: absolute, targetLine });
  }
  function openChatMarkdownLink(href: string) {
    const lane = operations.operation();
    const linkCurrent = () => lane === operations.operation() && !!lane?.current() && statusCurrent() && isRouteOnTop();
    if (!lane?.scope || !linkCurrent()) return;
    if (props.target.remote && resourceWebPreviewIntent({ directory: props.target.directory, href }).supported) {
      remoteWebPreview ??= bindResourceWebPreview(lane.scope, (name, body) => name === 'resources.web.present'
        ? native(name, body, { timeout: 0 }) : native(name, body), id, props.target.remote);
      void remoteWebPreview.present({ directory: props.target.directory, href }).catch(() => { if (linkCurrent()) showChatError('mobile.files.error.readUnavailable'); });
      return;
    }
    const link = nativeMarkdownLink(href, props.target, lane.scope.hostID, app.connection()?.url);
    if (link?.kind === 'file') void run(async () => openChatLinkedFile(link.path, props.target.directory, link.line), { current: linkCurrent });
    else if (link?.kind === 'inlineMedia' || link?.kind === 'publicMedia' || link?.kind === 'remoteMedia') openChatMedia(link);
    else if (link?.kind === 'image') {
      if (!overlays.linkedImage()) overlays.linkedImage.set({ src: link.src, current: linkCurrent });
    } else if (link?.kind === 'external') void openUrl(link.href).catch(() => {});
  }
  let modelKeyboardOperation: ReturnType<typeof operations.operation> = null;
  function setComposerSelectionPicker(value: 'model' | 'agent' | null) {
    if (value === overlays.modelPicker()) return;
    if (value) {
      modelKeyboardOperation = value === 'model' && editorFocused() && keyboardFrame().height > 0 ? operations.operation() : null;
      Keyboard.dismiss();
    }
    overlays.modelPicker.set(value);
  }
  function restoreModelKeyboard() {
    const operation = modelKeyboardOperation;
    modelKeyboardOperation = null;
    if (!operation?.current() || !canEditDraft() || selection.selectionBar() || voice.voiceReadonly() || overlays.liveContentBlocked() || overlays.searchOpen() || editorFocused() || !editor) return;
    showEditor();
    editor.focus();
  }
  function openSelection() {
    if (mode.isAssistant) {
      const bot = app.bots().find(item => item.id === props.target.id);
      if (bot) nav.push({ kind: 'assistant-details', bot });
      else report(new Error(t('native.feedback.operation')));
    } else if (!readOnlyPrompt()) setComposerSelectionPicker('model');
  }
  function openNewSessionDraft() {
    if (remote) {
      if (props.target.remoteProject) showNewSession({ kind: 'new-session', remote: props.target.remoteProject });
      return;
    }
    showNewSession({ kind: 'new-session', project: sessionProject(), directory: props.target.directory });
  }
  const contactBot = computed(() => app.bots().find(bot => bot.id === props.target.id) ?? { ...headerSelection(), id: props.target.id, name: props.target.title });
  async function openOptions(action: ChatHeaderOption) {
    await overlays.openHeaderOption(action, {
      onNewSession: openNewSessionDraft,
      onSelection: openSelection,
      onFiles: () => openChatFile(undefined, props.target.directory),
      onRemoteDesktop: () => nav.push({ kind: 'remote-desktop' }),
      onRefresh: () => chat.load(),
      onAutoRead: () => voice.autoRead.toggle(),
    });
  }

  const openingHistory = () => session && !dispatch.sendDispatch() && !props.route.firstSend && !chat.historyDisplayable() && chat.active() && lifecycle() === 'active' && chat.initialHistoryPending();
  const firstAdmissionPending = () => Boolean(props.handoff && ['idle', 'sending'].includes(dispatch.admissionState()));
  const syncHintVisible = signal(false);
  const syncHintSmoother = createChatSyncHintSmoother(visible => syncHintVisible.set(visible));
  cleanup(() => syncHintSmoother.cancel());
  effect(() => {
    const raw = shouldShowChatSyncHint({
      session,
      remote,
      active: current() && chat.active() && lifecycle() === 'active',
      operationReady: operations.current(),
      online: app.online?.() ?? true,
      streamState: chat.streamState(),
      loading: chat.loading(),
      hasTranscript: hasTranscript(),
      messageReadError: chat.messageReadError(),
      activityFailed: chat.activityMaterialization?.hasFailed?.() === true,
      authExpired: app.authExpired?.() ?? false,
      relayAuthFailed: app.relayAuthFailed?.() ?? false,
    });
    untracked(() => syncHintSmoother.setRaw(raw));
  });
  const reconnectingOrOffline = () => session && !(app.authExpired?.() ?? false) && !(app.relayAuthFailed?.() ?? false)
    && (!operations.current() || (!remote && !(app.online?.() ?? true)) || chat.streamState() === 'connecting' || chat.streamState() === 'disconnected');
  const coldHistoryError = () => !chat.historySeedShown() && !hasTranscript() && !chat.messagesResolved() && !!chat.messageReadError() && !chat.loading() && !reconnectingOrOffline();
  const transcriptListReady = () => !coldHistoryError() && !openingHistory()
    && (hasTranscript() || chat.more() || !!chat.historyError() || !!chat.revert() || chat.historyRepairPending());

  const sessionSheet = createSessionSwitcherSheet(
    () => session && (ios || androidSession) && operations.current() && chat.active()
      && lifecycle() === 'active' && isRouteOnTop() && overlays.sheetSwipeAllowed(),
    armed => Haptics.impact(armed ? 'medium' : 'light'),
  );
  const infoModal = () => overlays.sessionInfo() !== 'closed';
  function goBack() {
    if (overlays.voiceOverlayVisible() || !current() || !chat.active()) return;
    if (sessionSheet.modal()) sessionSheet.close();
    else if (infoModal()) overlays.closeSessionInfo();
    else nav.pop();
  }
  const headerOptions = (action: ChatHeaderOption) => { if (!sessionSheet.modal()) void run(() => openOptions(action)); };
  const headerCurrent = () => operations.current() && chat.active() && !sessionSheet.modal() && !infoModal();
  const headerProject = () => props.target.remoteProject?.project ?? sessionProject();
  const headerTitle = () => chat.title().trim() || t('mobile.sessions.untitled');
  const headerSubtitle = () => {
    if (syncHintVisible()) return t('mobile.chat.syncingMessages');
    const project = headerProject()?.name || nameOf(props.target.directory.replace(/\\/g, '/'));
    const host = props.target.remoteProject?.hostLabel;
    return host && project ? `${host}/${project}` : project;
  };
  const headerDisplay = createChatHeaderDisplay({ target: props.target, current: statusCurrent, operation: operations.operation, busy: chat.busy,
    historyReady: () => chat.messagesResolved() || chat.historySeedShown(),
    messagePage: () => chat.messagesResolved() || chat.historySeedShown()
      ? { data: chat.messages().slice(-20).reverse().flatMap(row => row.contextRaw ? [row.contextRaw] : []) }
      : undefined,
  });
  const contextRatio = () => chatHeaderContextRatio(headerDisplay.metadata());
  function openSessionInfo() {
    if (!headerCurrent() || overlays.voiceOverlayVisible()) return;
    overlays.closeTransientPanels();
    overlays.sessionInfo.set('open');
  }
  const renderHeaderTitle = () => <ChatHeaderTitle title={headerTitle()}
    subtitle={headerSubtitle()} contextRatio={contextRatio()} open={infoModal()} disabled={!headerCurrent()} onPress={openSessionInfo} />;
  const renderHeader = () => (
    <NativeChatHeader
      target={props.target}
      title={renderHeaderTitle()}
      current={headerCurrent}
      autoRead={voice.autoReadHeader()}
      chrome={androidSession ? scroll.chromeState() : undefined}
      outsideTouch={outsideTouch()}
      onBack={goBack}
      onOptions={headerOptions}
    />
  );
  const renderReplyStatus = () => (
    <View style={{ opacity: dispatch.sendFlight.pending() ? 0 : undefined }} accessibilityElementsHidden={!!dispatch.sendFlight.pending()}>
      <NativeSessionReplyStatus presentation={replyStatusPresentation!} current={statusCurrent} />
    </View>
  );

  function renderPage(content: JSX.Element) {
    return (
      <Page
        title={session && !ios ? chat.title() : ''}
        hidesBottomBarWhenPushed
        animation={dispatch.enteringFromDraft() ? 'none' : undefined}
        headerTransparent
        headerBackTitle=""
        headerClass="text-foreground tint-foreground"
        headerVisible={session && !androidSession && !overlays.voiceOverlayVisible()}
        headerBackVisible={false}
        popOnBack={!overlays.voiceOverlayVisible() && !sessionSheet.modal() && !infoModal()}
        popOnSwipe={!overlays.voiceOverlayVisible() && !sessionSheet.modal() && !infoModal()}
        onBackPress={() => { sessionSheet.close(); overlays.closeSessionInfo(); }}
        headerRight={session && !androidSession ? <ChatHeaderActions native target={props.target} current={headerCurrent} autoRead={voice.autoReadHeader()} onOptions={headerOptions} /> : undefined}
        header={session && !androidSession ? renderHeader() : undefined}
        class="flex-1 bg-background"
      >
        {content}
      </Page>
    );
  }

  // Keep the touch responder mounted when NavPage updates its recording chrome.
  return renderPage(
    <>
      <If when={!session}><AssistantWallpaper /></If>
      <If when={ios || nativeBotBack}>
        <NativeChatBackButton
          label={t('header.actions.backAria')}
          ref={view => { iosBackButton = view; }}
          duration={overlays.voiceOverlayVisible() ? 0 : 180}
          progress={overlays.voiceOverlayVisible() ? 1 : session ? scroll.chromeState().dock : 0}
          topInset={session ? undefined : assistantNativeBackTopInset}
          onPress={() => {
            if (overlays.voiceOverlayVisible() || !current() || !chat.active()) return;
            if (sessionSheet.modal()) { sessionSheet.close(); return; }
            if (infoModal()) { overlays.closeSessionInfo(); return; }
            chatPressFeedback();
            iosBackButton?.command('pop');
          }}
          style={{ position: 'absolute', width: 0, height: 0 }}
        />
      </If>
      <If when={ios}>
        <NativeChatHeaderCollapse
          duration={180}
          progress={scroll.chromeState().dock}
          active={session && current() && chat.active() && lifecycle() === 'active'}
          accessible={false}
          accessibilityElementsHidden
          style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }}
        />
        <NativeChatHeaderEdge
          color={String(token('background'))}
          fade={session && !overlays.voiceOverlayVisible()}
          title={session && mode.usesIosBackButton && isRouteOnTop() && !overlays.voiceOverlayVisible() ? headerTitle() : undefined}
          subtitle={session && mode.usesIosBackButton ? headerSubtitle() : undefined}
          titleWidth={chatHeaderTitleWidth(windowSize().width, safeArea().left, safeArea().right)}
          titleColor={String(token('foreground'))}
          subtitleColor={String(token('muted-foreground'))}
          contextProgress={contextRatio() ?? 0}
          contextColor={chatHeaderContextColor(contextRatio() ?? 0)}
          titleHint={t('mobile.header.openMetadataAria')}
          titleEnabled={headerCurrent() && !overlays.voiceOverlayVisible()}
          onPress={() => { if (headerCurrent()) { chatPressFeedback(); openSessionInfo(); } }}
          accessible={false}
          accessibilityElementsHidden
          style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }}
        />
      </If>
      <If when={platform.os !== 'ios' && session && !androidSession}>
        <View
          testID="chat-header-fade"
          accessible={false}
          accessibilityElementsHidden
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: mode.headerBottom() + HEADER_FADE_LENGTH,
            zIndex: 1,
            pointerEvents: 'none',
            ...headerFadeStyle(mode.headerBottom() + HEADER_FADE_LENGTH, safeArea().top),
          }}
        />
      </If>
      <If when={!remote}>
        <NativeChatMcp
          directory={props.target.directory}
          active={chat.active()}
          open={overlays.mcpPanel()}
          onOpenChange={value => overlays.mcpPanel.set(value)}
          onCreate={() => { if (current() && chat.active()) nav.push({ kind: 'settings', route: { page: 'mcp', directory: props.target.directory, create: true } }); }}
        />
      </If>
      <TranscriptSearchBar
        open={overlays.searchOpen()}
        topInset={mode.headerBottom()}
        query={overlays.searchQuery()}
        selectedIndex={overlays.activeSearchIndex()}
        total={overlays.searchMatches().length}
        onQueryChange={overlays.updateSearchQuery}
        onNavigate={overlays.stepSearch}
        onClose={overlays.closeSearch}
      />
      <NativeToast testID="chat-toast" active={current() && chat.active() && !overlays.goalPanel()} message={chatToast()} topInset={mode.headerBottom()} />
      <If when={forkStage()}>{stage => <NativeForkProgress stage={stage} current={() => current() && chat.active()} />}</If>
      {/* Failed prompts are retried from their message; this only covers pending input without one (queue, commands). */}
      <If when={!readOnlyPrompt() && !chat.sending() && !firstAdmissionPending() && !dispatch.failedSend() && ((!!chat.pendingSend() && !uncertainGoal()) || ['unconfirmed', 'error'].includes(dispatch.admissionState()))}>
        <Button
          testID="chat-send-retry"
          class={appClass.quiet}
          disabled={chat.sending() || dispatch.admissionState() === 'sending'}
          onPress={() => {
            if (readOnlyPrompt()) return;
            if (dispatch.admission && dispatch.admissionState() !== 'complete') {
              void dispatch.admission.run();
            } else {
              void chat.retrySend();
            }
          }}
        >
          <Text class="text-foreground">{t('chat.questionDelegate.retry')}</Text>
        </Button>
      </If>

      {/* Transcript area */}
      <View class="flex-1" accessibilityElementsHidden={sessionSheet.modal() || infoModal()} {...sessionSheet.transcript}
        onTouchStartCapture={outsideTouch()?.onTouchStartCapture}
        onTouchMoveCapture={outsideTouch()?.onTouchMoveCapture}
        onTouchEndCapture={outsideTouch()?.onTouchEndCapture}
        onTouchCancelCapture={outsideTouch()?.onTouchCancelCapture}
      >
        <If when={coldHistoryError()}>
          <View testID="chat-history-load-error" class="flex-1 items-center justify-center px-6 gap-2" style={{ paddingBottom: scroll.composerHeight() }}>
            <View class="size-10 rounded-full bg-secondary items-center justify-center mb-2"><Icon name="error-warning" size={20} color={token('muted-foreground')} /></View>
            <Text role="alert" class="text-base font-semibold text-foreground text-center">{t(session ? 'chat.history.loadFailedTitle' : 'assistants.contact.loadFailed')}</Text>
            <If when={session}><Text class="text-sm text-muted-foreground text-center">{t('chat.history.loadFailedDescription')}</Text></If>
            <Button class="flex-row items-center justify-center gap-2 rounded-xl bg-secondary px-4 py-2 mt-3" onPress={() => { void chat.load(false, ['messages']); }}><Icon name="refresh" size={16} /><Text class="text-sm text-foreground">{t('chat.history.retry')}</Text></Button>
          </View>
        </If>
        <If when={!coldHistoryError() && !openingHistory() && !chat.loading() && (chat.messagesResolved() || chat.historySeedShown()) && !hasTranscript() && !chat.more() && !chat.historyError() && !chat.revert() && !chat.historyRepairPending()}>
          <View testID="chat-empty" class={`flex-1 items-center justify-center ${session ? 'px-10' : 'px-6'}`} style={{ paddingBottom: mode.emptyStatePaddingBottom }}>
            <If when={!session} else={
              <Text class="text-3xl text-foreground text-center" style={{ maxWidth: 300, letterSpacing: -1 }}>
                {t('chat.emptyState.draftTitleWithProject', { project: sessionProject()?.name || nameOf(props.target.directory) })}
              </Text>
            }>
              <View style={{ opacity: .9 }}><AssistantAvatar bot={contactBot()} size={48} active={chat.active()} testID="assistant-contact-empty-avatar" /></View>
              <Text class="mt-5 text-center font-medium text-foreground" style={{ ...nativeChatTextStyle('uiHeader'), letterSpacing: -.2 }}>
                {t('assistants.conversation.emptyTitle', { name: text(contactBot().name) || props.target.title })}
              </Text>
              <Text class="mt-2 max-w-xs text-center text-muted-foreground" style={{ ...nativeChatTextStyle('markdown'), lineHeight: 24, opacity: .8 }}>{t('assistants.contact.empty')}</Text>
            </If>
          </View>
        </If>
        <If when={transcriptListReady()}>
          <List
            testID="transcript"
            scrollable={!sessionSheet.tracking()}
            accessibilityElementsHidden={overlays.resizedComposer()}
            ref={value => { scroll.transcriptRef.set(value); dispatch.sendFlight.transcriptRef(value); }}
            class="flex-1"
            estimatedItemSize={mode.estimatedItemSize}
            scrollEventThrottle={platform.os === 'android' ? 32 : undefined}
            onLayout={event => scroll.onListLayout(event.bounds.size.height)}
            contentStyle={mode.transcriptContentStyle()}
            initialScrollAtEnd
            maintainVisibleContentPosition={scroll.followBottomConfig()}
            header={() => (
              <View style={{ minHeight: scroll.footerState().minHeight, paddingTop: mode.headerPaddingTop() }}>
                <Each of={[scroll.footerState().naturalGeneration]} key={generation => String(generation)}>{() => {
                  const natural = scroll.footer.captureNatural();
                  return (
                    <View class="gap-2" ref={value => { if (natural.ref(value) && value) void natural.confirm(); }} onLayout={natural.onLayout}>
                      <If when={scroll.keepSessionHistorySlot() || chat.more() || chat.olderLoading()}><View ref={value => { scroll.bindHistoryOlderEdge(value); }} class="min-h-7" /></If>
                    </View>
                  );
                }}</Each>
              </View>
            )}
            footer={() => (
              <View>
                {/* The pending model and status hand their combined footprint to the first reply. */}
                <If when={session}>
                  <SessionReplyMotionTail motion={replyMotion} enabled gap={pendingTailHeader() || statusInListFooter() && statusBelowRows() ? 32 : 0}>
                    <If when={pendingTailHeader()}>{row => (
                      <View style={{ opacity: dispatch.sendFlight.pending() ? 0 : undefined }} accessibilityElementsHidden={!!dispatch.sendFlight.pending()}>
                        <NativeTurnHeader message={turnHeader(row())} modelName={turnModelName(turnHeader(row()))} identityKey={row().turn?.turnId} />
                      </View>
                    )}</If>
                    <If when={statusInListFooter()}>{renderReplyStatus()}</If>
                  </SessionReplyMotionTail>
                </If>
                <BlockingRequests chat={chat} delegation={session && !remote} onNotice={message => { if (operations.current()) chatToast.set(message); }}
                  onAnswerFocusChange={focused => focusedAnswers.set(Math.max(0, focusedAnswers() + (focused ? 1 : -1)))} />
                <If when={!session}>
                  <SessionReplyMotionTail motion={replyMotion} enabled gap={0}>
                    <If when={chat.active() && chat.busy() && !chat.sending()}><AssistantProcessing bot={contactBot()} active={chat.active()} pauseAvatar={!!dispatch.contactFlight?.pending()} /></If>
                  </SessionReplyMotionTail>
                </If>
                <View testID="transcript-composer-inset" style={{ height: dispatch.sendFlight.composerInset() + 16 }} />
              </View>
            )}
            onScrollDragStart={scroll.listHistoryEvents().onScrollDragStart}
            onScroll={scroll.listHistoryEvents().onScroll}
            onScrollEnd={scroll.listHistoryEvents().onScrollEnd}
            onMomentumEnd={scroll.listHistoryEvents().onMomentumEnd}
            onTouchStartCapture={scroll.listHistoryEvents().onTouchStart}
            onTouchEndCapture={scroll.listHistoryEvents().onTouchEnd}
            onTouchCancelCapture={scroll.listHistoryEvents().onTouchCancel}
            onLoadMore={scroll.listHistoryEvents().onLoadMore}
            onLoadMoreAtStart={scroll.listHistoryEvents().onLoadMoreAtStart}
            each={historyList.keys()}
            keyExtractor={key => key}
            keyboardDismissMode="interactive"
          >
            {key => {
              const observedRow = historyList.observe(key);
              return <If when={observedRow()}>{(row) => {
                const item = () => row().tail;
                const floorState = signal<{ key: string; height: number }>({ key: '', height: 0 });
                const floor = () => {
                  const state = floorState();
                  return state.key === row().key ? state.height : 0;
                };
                const streaming = computed(() => chat.streamingMessageIDs().has(item().id));
                const working = () => row().isLastTurn && chat.busy();
                const presentation = computed(() => session ? nativeRowTurnPresentation(row(), working()) : undefined);
                const hasTurnHeader = () => row().head.role === 'assistant' && presentation()?.header === true;
                const hasPendingHeader = () => session && latestRowKey() !== row().key && pendingHeaders().has(row().head.id);
                const hasReplyFooter = () => session && presentation()?.footer === true;
                const followedByStatus = () => latestRowKey() === row().key && statusBelowRows();
                const provisionalActions = () => item().role === 'user' && (dispatch.sendFlight.hidden(item().id) || dispatch.optimisticMessage()?.id === item().id);
                const concealedActions = () => item().role === 'user' && dispatch.sendFlight.hidden(item().id);
                const cardTurn = () => session && nativeAppearance.current()?.showTurnChangedFiles !== false && presentation()?.changes ? row().turn : undefined;
                const renderActions = (footer?: { followsChanges: boolean }) => (
                  /* A sent message holds its footer's footprint from the start; the actions stay inert until the Host echo. */
                  <NativeMessageActions
                    history={history}
                    message={item}
                    speech={remote ? undefined : voice.messageSpeech}
                    tps={presentation()?.tps}
                    duration={presentation()?.duration}
                    startedAt={presentation()?.startedAt}
                    provisional={provisionalActions()}
                    concealed={concealedActions()}
                    class={footer ? (footer.followsChanges ? 'pt-1.5 pb-2 justify-center' : 'pt-0.5 pb-2 justify-center') : undefined}
                    style={footer ? { minHeight: footer.followsChanges ? 38 : 34 } : undefined}
                  />
                );
                const searchFocused = () => overlays.searchOpen() && overlays.searchMatch()?.rowKey === row().key;
                const sender = () => {
                  if (!mode.isAssistant) return {};
                  const message = row().head.contextRaw, peerID = message?.role === 'peer' ? text(message.fromAssistantID) : '';
                  return peerID ? app.bots().find(bot => bot.id === peerID) ?? { id: peerID, name: text(message?.fromAssistantName) } : contactBot();
                };
                const isRestart = () => isRestartNotice(nativeMessageEntry(row().head).info);
                const needsContentLayout = () => streaming() || dispatch.sendFlight.reserves(row().head.id);
                const renderContent = (measure: (height: number) => void) => (
                  <View
                    class={(!session ? '' : item().role === 'user' && !isRestart() ? 'pt-2' : row().head.role === 'assistant' || isRestart() ? '' : 'gap-2') + (searchFocused() ? ' rounded-xl bg-accent/20 border border-primary/40 px-1' : '')}
                    style={{ flexShrink: 0, minHeight: streaming() && floor() > 0 ? floor() : undefined }}
                    onLayout={needsContentLayout() ? event => {
                      const height = event.bounds.size.height;
                      measure(height);
                      const rowKey = untracked(() => row().key);
                      const existing = untracked(() => {
                        const state = floorState();
                        return state.key === rowKey ? state.height : 0;
                      });
                      const next = nextStreamingHeightFloor(existing, height, untracked(streaming));
                      if (next !== existing) floorState.set({ key: rowKey, height: next });
                    } : undefined}
                  >
                    <If when={hasTurnHeader()}><NativeTurnHeader message={turnHeader(row())} modelName={turnModelName(turnHeader(row()))} identityKey={row().turn?.turnId} /></If>
                    <AssistantTranscriptRow
                      enabled={mode.isAssistant}
                      outgoing={row().head.role === 'user' && row().head.contextRaw?.role !== 'peer'}
                      bot={sender()}
                      active={chat.active()}
                      pauseAvatar={!!dispatch.contactFlight?.pending()}
                      queued={chat.queuedAssistantTurn?.(row().head)}
                      date={row().contact?.date}
                      joinedBefore={row().contact?.joinedBefore}
                      joinedAfter={row().contact?.joinedAfter}
                      failed={!!row().head.error}
                    >
                      <NativeTranscriptBody
                        row={row()}
                        sendFlight={dispatch.sendFlight}
                        stagedAttachmentPreview={dispatch.optimisticMessage()?.id === row().head.id}
                        userSendState={userSendState(row().head.id)}
                        onRetrySend={dispatch.retryFailedSend}
                        contactBot={mode.isAssistant ? contactBot() : undefined}
                        live={working()}
                        activityMaterialization={chat.activityMaterialization}
                        autoRead={remote ? undefined : voice.autoRead}
                        autoReadScope={voice.autoReadScope()}
                        streaming={streaming()}
                        collapsibleUserMessages={deviceChatPreferences()?.collapsibleUserMessages ?? null}
                        renderCard={card => remote ? <></> : <ResourceCard card={card} contact={mode.isAssistant} branches={contactBranches} operation={operations.operation} />}
                        target={props.target}
                        current={statusCurrent}
                        onOpenAttachment={previewMessageAttachment}
                        onOpenSkill={remote ? undefined : name => { if (current() && chat.active()) nav.push({ kind: 'settings', route: { page: 'skills.installed', entity: name, directory: props.target.directory } }); }}
                        hasTurnHeader={hasTurnHeader()}
                        trailingReplyChrome={session && row().head.role === 'assistant' && (followedByStatus() || hasReplyFooter() && !cardTurn())}
                        speech={remote ? undefined : voice.messageSpeech}
                        speechFollow={remote ? undefined : voice.speechFollow}
                        onQuoteSelection={session ? selection.onQuoteSelection : undefined}
                        retained={rowDisclosures}
                        compactionDisclosure={compactionDisclosure()}
                        activityChoice={activityChoices()[row().turn?.turnId ?? row().key]}
                        onToggleActivity={(turnID, expanded) => {
                          const present = new Set(bodyRows().map(entry => entry.turn?.turnId ?? entry.key));
                          activityChoices.set({ ...Object.fromEntries(Object.entries(activityChoices()).filter(([k]) => present.has(k))), [turnID]: expanded });
                        }}
                        childExecuting={remote ? undefined : id => sessionWork().executing.has(id)}
                        onOpenChat={target => openChildChat(scopedChatTarget(target))}
                        onOpenFile={(path, target, line) => { void run(async () => { if (current() && chat.active()) openChatToolFile(path, target.directory, line); }); }}
                        onOpenReadImageFile={(path, directory) => { void run(async () => { if (statusCurrent()) openChatLinkedFile(path, directory); }); }}
                        onOpenLink={openChatMarkdownLink}
                        onError={showChatError}
                        onOpenDiff={(path, target, messageID, files) => {
                          if (!current() || !chat.active() || target.kind !== 'session') return;
                          overlays.modelPicker.set(null);
                          // A tool part belongs to an assistant message; historical session.diff only accepts the turn's user message as `from`.
                          const turn = row().turn;
                          overlays.changesSource.set({ kind: 'turn', directory: target.directory, sessionID: target.id, messageID: turn ? turnChangesMessageID(turn) : messageID, files, path, ...(props.target.remote ? { remote: props.target.remote } : {}) });
                        }}
                      />
                    </AssistantTranscriptRow>
                    <If when={session && nativeUserActionsVisible(row())}>
                      <If when={dispatch.failedMessageID() === row().head.id} else={renderActions()}>
                        <NativeFailedUserActions message={item} editDisabled={!dispatch.canEditFailedSend()} onEdit={dispatch.editFailedSend} />
                      </If>
                    </If>
                    <If when={hasPendingHeader()}><View style={{ marginTop: 28 }}><NativeTurnHeader message={turnHeader(row())} modelName={turnModelName(turnHeader(row()))} identityKey={row().turn?.turnId} /></View></If>
                    <If when={session}><NativeTurnInterruption row={row()} executionError={row().isLastTurn && chat.active() && !readOnlyPrompt() ? chat.executionError() : undefined} /></If>
                    <If when={cardTurn()}>{turn => (
                      <View class={row().head.role === 'assistant' ? 'mt-2' : ''}>
                        <NativeTurnChangesCard
                          turn={turn()}
                          disclosure={rowDisclosures(`changes:${turn().turnId}`, () => signal(false))}
                          target={props.target}
                          directories={workspaceDirectories()}
                          operation={operations.operation}
                          onOpen={source => openTurnChanges(source, row())}
                          onRevert={readOnlyPrompt() ? undefined : messageID => {
                            const snapshot = turn(), signature = turnChangesSignature(snapshot);
                            return revertTurnChanges(messageID, () => {
                              const visible = cardTurn();
                              return !!visible && visible.turnId === snapshot.turnId && turnChangesSignature(visible) === signature;
                            });
                          }}
                          revertDisabled={chat.busy() || chat.sending() || chat.historyBusy()}
                        />
                      </View>
                    )}</If>
                    <If when={session && followedByStatus() && row().head.role === 'assistant'}>{renderReplyStatus()}</If>
                    <If when={hasReplyFooter()}>{renderActions({ followsChanges: !!cardTurn() })}</If>
                  </View>
                );
                const renderFlightRow = (render: typeof renderContent) => (
                  <NativeSendFlightRow flight={dispatch.sendFlight} id={row().head.id} hasAttachments={row().head.role === 'user' && row().head.files.length > 0} render={render} />
                );
                if (session) {
                  const gap = () => sessionRowGaps().get(row().key) ?? 0;
                  const track = (id: string) => {
                    const count = historyList.keys().length;
                    return latestRowKey() === id || latestIsReply() && count >= 2 && historyList.indexOf(id) === count - 2;
                  };
                  // The opening fill still grows rows above the reader, so a cold open applies its heights directly
                  // instead of springing every late measurement into view.
                  const settled = () => !chat.initialHistoryPending();
                  const rowID = () => row().key;
                  const entering = () => {
                    const id = rowID();
                    if (enteringSessionReply === id) { enteringSessionReply = undefined; return true; }
                    return false;
                  };
                  return renderFlightRow(measure => (
                    <SessionReplyMotionRow
                      motion={replyMotion}
                      rowKey={rowID()}
                      track={track(rowID()) && settled() && !dispatch.sendFlight.locksRow(rowID())}
                      translationPaused={dispatch.sendFlight.media(rowID())}
                      entering={entering()}
                      gap={gap()}
                    >
                      {renderContent(height => measure(height + gap()))}
                    </SessionReplyMotionRow>
                  ));
                }
                const contactRowID = () => row().key;
                const contactEntering = () => enteringContactRows.has(contactRowID());
                return renderFlightRow(measure => (
                  <SessionReplyMotionRow
                    motion={replyMotion}
                    rowKey={contactRowID()}
                    entering={contactEntering()}
                    gap={0}
                    translationPaused={dispatch.sendFlight.media(contactRowID())}
                    track={contactEntering() || row().head.role === 'assistant' && latestRowKey() === contactRowID()}
                  >
                    {renderContent(measure)}
                  </SessionReplyMotionRow>
                ));
              }}</If>;
            }}
          </List>
        </If>
      </View>

      {/* Floating indicators & assistant header */}
      <If when={openingHistory()}><View testID="history-initial-loading" class="absolute inset-x-0 items-center" style={{ top: mode.headerBottom() + 8, zIndex: 2, pointerEvents: 'none' }}><NativeHistoryLoading active={statusCurrent()} /></View></If>
      <If when={!openingHistory() && scroll.historyLoadingVisible() && chat.olderLoading() && statusCurrent() && !overlays.resizedComposer() && !sessionSheet.modal() && !overlays.voiceOverlayVisible()}>
        <NativeHistoryLoading topInset={mode.headerBottom()} active={statusCurrent()} />
      </If>
      <If when={!!focusState() && !['idle', 'loading', 'revealed', 'cancelled'].includes(focusState()!.status)}>
        <View class="px-3 py-2 gap-2">
          <Text testID="history-focus-status" class="text-sm text-muted-foreground">{t(focusState()?.status === 'not-found' ? 'chat.history.focusMissing' : focusState()?.status === 'hidden' ? 'chat.history.focusHidden' : 'commandPalette.error.messages')}</Text>
          <If when={focusState()?.status === 'error'}><Button testID="history-focus-retry" class={appClass.quiet} onPress={() => { void messageFocus.retry(); }}><Text class="text-foreground">{t('chat.questionDelegate.retry')}</Text></Button></If>
        </View>
      </If>
      <If when={!session && !overlays.voiceOverlayVisible()}><AssistantConversationHeader bot={contactBot()} active={chat.active()} pauseAvatar={!!dispatch.contactFlight?.pending()} nativeBack={nativeBotBack} onBack={goBack} onOpenSettings={openSelection} /></If>
      <If when={statusCurrent() && (scroll.chromeState().dock === 0 || scroll.chromeState().dock === 1) && voice.speechFollow.visible()}>
        <View class="absolute" style={{ right: safeArea().right + 16, bottom: scroll.composerHeight() + 8, zIndex: 1, pointerEvents: 'box-none' }}>
          <NativeSpeechFollowButton speech={voice.messageSpeech} resume={voice.speechFollow.resume} />
        </View>
      </If>

      {/* Composer dock (read-only / assistant / session) */}
      <If when={readOnlyPrompt()}>
        <NativeReadOnlyPromptBanner messages={chat.messages()} modelName={turnModelName} onHeight={value => scroll.composerHeight.set(value)} />
      </If>
      <If when={!session}>
        <View
          testID="bot-composer"
          class="absolute inset-x-0 bottom-0 gap-2 pt-2"
          style={{
            paddingLeft: safeArea().left + 12,
            paddingRight: safeArea().right + 12,
            paddingBottom: keyboardFrame().height > 0 ? 'calc(env(keyboard-inset-height) + 8px)' : 'calc(env(safe-area-inset-bottom) + 8px)',
            opacity: answerOwnsKeyboard() ? 0 : voice.holdToTalk.held() ? .02 : 1,
            pointerEvents: answerOwnsKeyboard() ? 'none' : 'box-none',
          }}
          accessibilityElementsHidden={answerOwnsKeyboard()}
          onLayout={event => { if (event.bounds.size.height > 0) scroll.composerHeight.set(event.bounds.size.height); }}
        >
          <NativeChatQueue chat={chat} />
          <If when={dispatch.displayedAttachments().length > 0}>
            <View ref={dispatch.bindComposerAttachmentStrip} class="flex-row flex-wrap gap-2">
              <Each of={dispatch.displayedAttachments()}>{attachment => (
                <NativeAttachmentCard
                  file={attachment()}
                  target={props.target}
                  compact
                  current={statusCurrent}
                  removeDisabled={chat.sending()}
                  onOpen={() => { const file = attachment(); if (file.kind === 'contact') previewAttachment(file); else previewMessageAttachment(file); }}
                  onRemove={() => chat.removeAttachment(attachment())}
                />
              )}</Each>
            </View>
          </If>
          <AssistantComposerField
            value={voice.composerText()}
            submittedText={dispatch.submittedText()}
            placeholder={voice.composerPlaceholder()}
            editorRef={node => { editor = node; }}
            attachment={merged => <NativeComposerAttachmentMenu glass={merged() ? 'grouped' : 'standalone'} testID="composer-attach" disabled={!statusCurrent() || overlays.attaching()} onSelect={voice.chooseAttachment} />}
            readonly={voice.voiceReadonly() || !chat.canSend()}
            onFocusChange={focused => editorFocused.set(focused)}
            onCompositionChange={composing => contactComposing.set(composing)}
            onChange={dispatch.setComposerText}
            holdToTalk={<If when={voice.voiceTouchVisible()}><NativeHoldToTalkTouch owner={voice.holdToTalk} testID="composer-voice-hold" /></If>}
          >
            <NativeComposerSend testIDPrefix="bot-" active={statusCurrent()} dictation={composerDictation} canAbort={chat.busy()} hasContent={hasComposerContent()} onStop={voice.stopReply} inFlight={chat.sending()} disabled={dispatch.sendDisabled()} onPress={dispatch.sendDraft} />
          </AssistantComposerField>
        </View>
      </If>
      <If when={session && !readOnlyPrompt()}>
        <NativeComposerChrome
          state={scroll.chromeState()}
          expanded={editorExpanded()}
          covered={selection.selectionBar() || answerOwnsKeyboard()}
          voiceHeld={voice.holdToTalk.held()}
          bottomPadding={keyboardFrame().height > 0
            ? 'calc(env(keyboard-inset-height) + 12px)'
            : 'calc(env(safe-area-inset-bottom) + 16px)'}
          fullscreenTop={overlays.composerDragTop() ?? (overlays.fullscreenComposer() ? mode.headerBottom() : undefined)}
          onHeight={value => scroll.composerHeight.set(value)}
          compact={
            <>
              <NativeComposerAttachmentMenu testID="compact-attach" compact disabled={!statusCurrent() || overlays.attaching() || dispatch.inputMode() === 'shell'} onSelect={voice.chooseAttachment} />
              <View class="flex-1 min-w-0">
                <Button testID="compact-edit" class="min-h-11 justify-center" accessibilityLabel={voice.composerPlaceholder()} onPress={() => editCompactDraft()}>
                  <View ref={value => { compactEditor = value; }}>
                    <Text class={previewDraft() ? 'text-foreground' : 'text-muted-foreground android:text-foreground/70'} style={{ numberOfLines: 1, fontSize: 14 }}>
                      {previewDraft() || voice.composerPlaceholder()}
                    </Text>
                  </View>
                </Button>
                <If when={voice.voiceTouchVisible()}><NativeHoldToTalkTouch owner={voice.holdToTalk} testID="compact-voice-hold" /></If>
              </View>
              <If when={scroll.chromeState().dock > 0}>
                <Button testID="compact-latest" class="size-8 android:w-6 android:h-9 shrink-0 items-center justify-center" hitSlop={androidSession ? { top: 4, bottom: 4 } : undefined} accessibilityLabel={t('chat.scrollToBottom.aria')} onPress={scroll.resumeLatest}>
                  <Icon name="arrow-down-s" size={androidSession ? 18 : 20} />
                </Button>
              </If>
              <NativeComposerSend testIDPrefix="compact-" compact active={statusCurrent()} dictation={composerDictation} optimistic={!!dispatch.sendDispatch() || !!chat.pendingInboxAdmission()} canAbort={chat.busy()} hasContent={hasComposerContent()} onStop={voice.stopReply} inFlight={chat.sending() && !dispatch.btwDraft()} disabled={dispatch.sendDisabled()} onPress={dispatch.sendDraft} />
            </>
          }
          accessories={
            <View class="flex-col" onLayout={event => { if (!overlays.resizedComposer()) overlays.composerAccessoriesHeight.set(event.bounds.size.height); }}>
              <history.Indicator />
              <If when={!remote}>
                <NativeChatBackgroundWork
                  sessionID={props.target.id}
                  directory={props.target.directory}
                  messages={chat.visibleMessages}
                  active={current() && chat.active()}
                  expanded={scroll.chromeState().dock === 0}
                  historyReady={chat.messagesResolved()}
                  onOpenChat={target => { if (current() && chat.active()) openChildChat(target); }}
                />
                <View testID="composer-status-row" class="flex-row items-center gap-2 px-3 py-0.5" style={nativeDensity().chat.status}>
                  <View class="flex-1 min-w-0">
                    <NativeComposerChanges
                      directory={props.target.directory}
                      workspaceDirectories={workspaceDirectories()}
                      active={chat.active()}
                      expanded={overlays.statusPopovers.opened() === 'changes'}
                      onExpandedChange={open => overlays.statusPopovers.changes(open)}
                      generationContext={changesGenerationContext()}
                      diffLayoutPreference={nativeAppearance.current()?.diffLayoutPreference ?? null}
                      onOpenPreview={(path, line, directory) => { overlays.statusPopovers.close(); void run(async () => openChatFile(path, directory ?? props.target.directory, line)); }}
                    />
                  </View>
                  <NativeComposerTasks todos={chat.tasks()} liveWorking={chat.busy()} active={chat.active()} expanded={overlays.statusPopovers.opened() === 'tasks'} onExpandedChange={open => overlays.statusPopovers.tasks(open)} />
                </View>
              </If>
              <NativeChatQueue
                chat={chat}
                visible={scroll.chromeState().dock === 0 && !overlays.resizedComposer()}
                onEdited={focusQueueDraft}
                heldSource={dispatch.heldQueueSource()}
                onFlightSource={dispatch.bindQueueFlightSource}
                trailingVisible={goalEnabled() && !!chat.goal.state().goal}
                trailing={<NativeGoalRow owner={chat.goal} enabled={goalEnabled()} active={chat.active()} open={overlays.goalPanel()} notification={chatToast()} onOpenChange={open => { if (open) overlays.statusPopovers.close(); overlays.goalPanel.set(open); }} />}
              />
              <NativeQueueEditRecovery chat={chat} onEdited={focusQueueDraft} />
            </View>
          }
        >
              <NativeSessionComposer
                inputID="composer"
                attachID="composer-attach"
                resized={overlays.resizedComposer()}
                surfaceRef={view => composerAnchor.set(view)}
                actionsRef={view => composerActionsAnchor.set(view)}
                editorRef={bindSessionEditor}
                keyboard={dispatch.referenceKeyboard}
                active={chat.active() && lifecycle() === 'active'}
                decorate={!dispatch.displayingSubmittedDraft() && chat.active() && lifecycle() === 'active'}
                value={voice.composerText()}
                showingSubmittedPreview={!!dispatch.submittedText()}
                submittedPreview={<NativeSubmittedComposerText text={dispatch.submittedText()} multiline />}
                decorationText={dispatch.displayedDraft()}
                references={chat.references()}
                attachments={dispatch.inputMode() === 'normal' ? dispatch.displayedAttachments() : undefined}
                label={t(dispatch.inputMode() === 'shell' ? 'chat.chatInput.placeholder.shell' : 'chat.chatInput.placeholder.chatCompact')}
                placeholder={voice.sessionComposerPlaceholder()}
                readonly={selection.selectionBar() || voice.voiceReadonly() || !canEditDraft()}
                onFocus={() => { editorFocused.set(true); finishOpeningEditor(); }}
                onBlur={() => editorFocused.set(false)}
                onChange={e => {
                  if (readOnlyPrompt()) return;
                  const value = dispatch.referenceKeyboard.beforeChange(e.value);
                  if (session && dispatch.inputMode() === 'normal' && !dispatch.displayedDraft() && value.startsWith('!')) {
                    dispatch.inputMode.set('shell');
                    dispatch.setComposerText(value.slice(1));
                  } else dispatch.setComposerText(value);
                  dispatch.referenceKeyboard.refresh();
                }}
                onAttach={voice.chooseAttachment}
                attachDisabled={!statusCurrent() || overlays.attaching() || dispatch.inputMode() === 'shell' || !editorExpanded()}
                voiceTouch={<If when={voice.voiceTouchVisible()}><NativeHoldToTalkTouch owner={voice.holdToTalk} testID="composer-voice-hold" /></If>}
                modeControl={<If when={dispatch.inputMode() === 'shell'}><Button testID="composer-normal-mode" class={appClass.quiet} accessibilityLabel={t('settings.common.actions.cancel')} onPress={() => dispatch.inputMode.set('normal')}><Text class="text-foreground text-xs">! ×</Text></Button></If>}
                resizeHandle={
                  <If when={editorExpanded()}>
                    <NativeComposerResizeHandle
                      active={canEditDraft() && !selection.selectionBar() && !voice.voiceReadonly()}
                      fullscreen={overlays.fullscreenComposer()}
                      top={mode.headerBottom()}
                      restingTop={Math.max(mode.headerBottom(), windowSize().height - scroll.composerHeight() + overlays.composerAccessoriesHeight())}
                      onDrag={overlays.composerDragTop.set}
                      onSnap={overlays.fullscreenComposer.set}
                    />
                  </If>
                }
                accessories={
                  <>
                    <NativeConversationQuoteChips quotes={dispatch.displayedQuotes()} disabled={chat.sending()} onRemove={index => { if (!chat.sending()) conversationQuotes.set(conversationQuotes().filter((_, position) => position !== index)); }} />
                    <View ref={dispatch.bindComposerAttachmentStrip} class="flex-row flex-wrap gap-2">
                      <Each of={dispatch.displayedAttachments()}>{attachment => (
                        <NativeAttachmentCard
                          file={attachment()}
                          target={props.target}
                          compact
                          current={() => current() && chat.active()}
                          removeDisabled={chat.sending()}
                          onOpen={() => { const file = attachment(); if (file.kind === 'contact') previewAttachment(file); else previewMessageAttachment(file); }}
                          onRemove={() => chat.removeAttachment(attachment())}
                        />
                      )}</Each>
                    </View>
                  </>
                }
              >
                <NativeGoalChip owner={chat.goal} enabled={goalEnabled()} />
                <NativeGoalObjectiveCounter armed={goalEnabled() && chat.goal.state().armed} length={chat.draft().length} />
                <If when={session}>
                  <NativeComposerSelection
                    target={props.target}
                    active={chat.active()}
                    open={overlays.modelPicker()}
                    onOpenChange={setComposerSelectionPicker}
                    onDismissing={restoreModelKeyboard}
                    onClosed={restoreModelKeyboard}
                    onOpenProviders={remote ? undefined : () => { if (current() && chat.active()) nav.push({ kind: 'settings', route: { page: 'providers', directory: props.target.directory } }); }}
                    onNotify={message => chatToast.set(message)}
                    onModelWrite={pending => { pendingModelWrite = pending; }}
                    onSelection={authority => {
                      headerSelection.set(authority);
                      if (remote || !current() || !chat.active()) return;
                      const model = record(authority.model);
                      botCreationContext.update(props.target.directory, {
                        providerID: text(model.providerID) || text(authority.providerID),
                        modelID: text(model.id) || text(model.modelID) || text(authority.modelID),
                        variant: text(model.variant) || text(authority.variant) || undefined,
                      }, text(authority.agent) || undefined);
                    }}
                  />
                </If>
                <NativeComposerSend
                  filledWhenDisabled
                  active={statusCurrent()}
                  dictation={composerDictation}
                  optimistic={!!dispatch.sendDispatch() || !!chat.pendingInboxAdmission()}
                  canAbort={chat.busy()}
                  hasContent={hasComposerContent()}
                  onStop={voice.stopReply}
                  inFlight={chat.sending() && !dispatch.btwDraft()}
                  disabled={dispatch.sendDisabled()}
                  onPress={dispatch.sendDraft}
                />
              </NativeSessionComposer>
              <If when={!!dispatch.referenceKeyboard.commandTrigger() && !!suggestionsAnchor()}>
                <Overlay testID="composer-command-panel" anchor={suggestionsAnchor()} placement="top" align="start" offset={8} margin={12} style={{ width: windowSize().width - 24 }} onPressOutside={dispatch.dismissReferences} onCancel={dispatch.dismissReferences}>
                  <NativeCommandSuggestions scope={chat.referenceScope} keyboard={dispatch.referenceKeyboard} commands={chat.commands()} loadCommands={chat.loadCommands} context={dispatch.commandContext()} maxHeight={Math.min(320, Math.max(0, windowSize().height - safeArea().top - safeArea().bottom) * .4)} />
                </Overlay>
              </If>
              <If when={!!dispatch.referenceTrigger() && !!suggestionsAnchor()}>
                <Overlay testID="composer-reference-panel" anchor={suggestionsAnchor()} placement="top" align="start" offset={8} margin={12} style={{ width: windowSize().width - 24 }} onPressOutside={dispatch.dismissReferences} onCancel={dispatch.dismissReferences}>
                  <NativeReferencePicker scope={chat.referenceScope} keyboard={dispatch.referenceKeyboard} currentSessionID={props.target.id} maxHeight={Math.min(320, Math.max(0, windowSize().height - safeArea().top - safeArea().bottom) * .4)} open={!!dispatch.referenceTrigger()} query={dispatch.referenceTrigger()?.query} request={operations.operation()?.request ?? (() => Promise.reject(new Error('page_operation_stale')))} onClose={dispatch.dismissReferences} />
                </Overlay>
              </If>
        </NativeComposerChrome>
      </If>

      {/* Text selection bar & overlay sheets */}
      <If when={selection.selectionBar()}>
        <View
          testID="chat-selection-actions"
          class="absolute inset-x-0 bottom-0 flex-row items-center justify-center gap-2 bg-background"
          style={{
            minHeight: Math.max(64 + safeArea().bottom, scroll.chromeState().dock >= 1 ? 0 : scroll.composerHeight()),
            paddingTop: 12,
            paddingLeft: Math.max(16, safeArea().left),
            paddingRight: Math.max(16, safeArea().right),
            paddingBottom: Math.max(12, safeArea().bottom),
            zIndex: 2,
          }}
          onTouchStartCapture={selection.holdSelectionBarPress}
          onTouchEndCapture={selection.releaseSelectionBarPress}
          onTouchCancelCapture={selection.releaseSelectionBarPress}
        >
          <Button testID="chat-selection-quote" class="min-h-9 rounded-lg bg-secondary px-3 items-center justify-center active:bg-accent disabled:opacity-40" style={{ maxWidth: 176 }} disabled={chat.sending() || !chat.canSend() || dispatch.inputMode() !== 'normal'} onPressDown={selection.holdSelectionBarPress} onPress={() => { void selection.quoteSelection(false); }}><Text class="text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), numberOfLines: 1 }}>{t('chat.textSelection.actions.addToChat')}</Text></Button>
          <If when={!remote && overlays.btw()?.owner.isCurrent()}><Button testID="chat-selection-btw" class="min-h-9 rounded-lg bg-secondary px-3 items-center justify-center active:bg-accent" style={{ maxWidth: 176 }} onPressDown={selection.holdSelectionBarPress} onPress={() => { void selection.quoteSelection(true); }}><Text class="text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), numberOfLines: 1 }}>{t('chat.textSelection.actions.addToSideChat')}</Text></Button></If>
        </View>
      </If>
      <If when={androidSession && !overlays.voiceOverlayVisible()}>{renderHeader()}</If>
      <If when={session}>
        <ChatSessionInfoSheet target={props.target} title={headerTitle()} project={headerProject()} open={overlays.sessionInfo() === 'open'} presented={infoModal()}
          current={statusCurrent} operation={operations.operation} header={headerDisplay} messages={chat.visibleMessages} tasks={chat.tasks} busy={chat.busy()}
          onRequestClose={overlays.closeSessionInfo} onClosed={child => {
            overlays.sessionInfo.set('closed');
            if (child && statusCurrent() && isRouteOnTop()) openChildChat(scopedChatTarget(child));
          }} />
      </If>
      <If when={session}>
        <NativeChatTimeline open={overlays.timelineOpen()} operation={operations.operation()} onOpenChange={value => overlays.timelineOpen.set(value)} messages={chat.messages} messagesResolved={chat.messagesResolved} focusedMessageID={() => focusState()?.messageID ?? props.messageID ?? null} more={chat.more} olderLoading={chat.olderLoading} historyError={chat.historyError} loadOlder={chat.loadOlder} focusMessage={messageFocus.focus} resumeLatest={scroll.resumeLatest} messageOptions={history.props} />
      </If>
      <If when={!!overlays.changesSource()}>
        <NativeChangesSheet source={overlays.changesSource()!} open active={chat.active()} generationContext={changesGenerationContext()} diffLayoutPreference={nativeAppearance.current()?.diffLayoutPreference ?? null} onClose={() => overlays.changesSource.set(null)} onOpenPreview={(path, line, directory) => { void run(async () => { overlays.changesSource.set(null); openChatFile(path, directory ?? props.target.directory, line); }); }} />
      </If>
      <Each of={overlays.sessionResource() ? [overlays.sessionResource()!] : []} key={preview => preview}>{preview => {
        const file = preview();
        return (
          <SessionResourceSheet
            {...file}
            resumableHost
            remote={props.target.remote}
            sessionId={session ? props.target.id : undefined}
            speech={voice.messageSpeech}
            active={chat.active()}
            connectionExit={owner => resourceConnectionClear.register(pageRoute, owner)}
            onClose={() => { if (overlays.sessionResource() === file) overlays.sessionResource.set(null); }}
            onError={() => showChatError('mobile.files.error.readUnavailable')}
            onOpen={path => {
              const lane = operations.operation();
              if (lane?.current() && lane.scope?.hostID === file.expectedHost.hostID && resourceWithin(path, file.directory)) {
                openChatResource({ directory: file.directory, path });
              }
            }}
          />
        );
      }}</Each>
      <If when={overlays.linkedImage()}>{image => (
        <NativeImagePreview open items={[{ src: image().src }]} active={image().current()} current={image().current} onOpenChange={() => {}} onClosed={() => overlays.linkedImage.set(null)} />
      )}</If>
      <If when={overlays.voiceOverlayVisible()}><NativeHoldToTalkOverlay owner={voice.holdToTalk} /></If>
      <If when={session && (ios || androidSession)}>
        <NativeSessionSwitcherSheet sheet={sessionSheet} currentTarget={props.target} onOpenChat={openChat} onNewSession={(project, directory, remote) => showNewSession({ kind: 'new-session', project, directory, remote })} />
      </If>
    </>
  );
}

export { Chat as ChatPage };
