import {
  batch, cleanup, colorScheme, computed, effect, Keyboard, keyboardFrame, keymap, lifecycle, List, openUrl, Overlay, platform, reduceMotion, safeArea, Scroll, signal, Text, token, untracked, View, windowSize,
  type GestureResponderEvent, type InputRef, type JSX, type NativeComponentRef, type Signal, type ViewRef, type ViewStyle,
} from 'nsh';
import { Haptics } from 'nsh/mobile';
import { Button } from 'nsh/base';
import { isRestartNotice } from '../ui/src/components/chat/message/assistantErrorPresentation';
import { collectTurnWorkspaceToolChanges } from '../ui/src/components/chat/lib/turns/workspaceTurnChanges';
import { createSessionOwnershipIndex } from '../ui/src/components/session/sidebar/sessionOwnership';
import { getWorkspacePaths } from '../ui/src/lib/workspacePaths';
import { EMPTY_COMPOSER_QUOTES } from '../ui/src/stores/composerQuotes';
import { appClass, botCreationContext, btwRoutes, detailNav, leftSidebarHidden, mountedChats, nav, openAppResourceFile, openChat, openChildChat, openResourceFile, pushBtwRoute, removeBtwRoute, replaceBtwRoute, resourceConnectionClear, routeOnTop, showNewSession, sideNav, toggleWideSidebar, wideNavigation, type Route } from './app-navigation';
import { detailBackVisible, detailColumnInset } from './detail-chat-column';
import { detailColumnFrame } from './detail-pane-page';
import { inDetailPane, inSidePane, paneSize, wideLayout } from './wide-layout';
import { nativeAppearance, nativeChatTextStyle, nativeDensity } from './appearance';
import { AssistantComposerField } from './assistants-composer-field';
import { createContactCardBranches } from './assistants-contact-card';
import { NativeSendFlightRow, NativeSubmittedComposerText } from './assistants-send-flight';
import { AssistantAvatar } from './assistants-avatar-live';
import { assistantNativeBackTopInset, AssistantConversationHeader, AssistantProcessing, AssistantTranscriptRow, AssistantWallpaper } from './assistants-workspace';
import { NativeAttachmentCard } from './attachment-card';
import { nativeAttachmentAudio, nativeAttachmentImage, nativeAttachmentSource, nativeAttachmentVideo, nativeMarkdownLink } from './attachment-presentation';
import { resourceWebPreviewIntent } from './resource-web-preview';
import { attachmentFrom } from './attachments';
import { BlockingRequests } from './blocking';
import { createChatBackgroundWork, NativeChatBackgroundWork } from './chat-background-work';
import { NativeConversationQuoteChips } from './chat-btw';
import { NativeChangesSheet, NativeComposerChanges } from './chat-changes';
import { HistoricalDiffUnavailable, type ChangesSource } from './chat-changes-model';
import { createComposerOutsideTap } from './chat-chrome';
import { NativeChatBackButton, NativeChatHeaderCollapse, NativeChatHeaderEdge } from './chat-chrome-native';
import { NativeComposerChrome, NativeComposerResizeHandle, NativeReadOnlyPromptBanner } from './chat-chrome-surfaces';
import { DesktopChromeSlot } from './desktop-chrome-slot';
import { ChatAmbientBackdrop } from './chat-ambient-backdrop';
import { WelcomeHeroArtwork } from './welcome-hero-artwork';
import { NativeComposerSelection } from './chat-composer-selection';
import { createChatDispatchController, type ChatDispatchController } from './chat-dispatch-controller';
import { NativeGoalChip, NativeGoalObjectiveCounter, NativeGoalRow } from './chat-goal';
import { createSessionPermissionAutoAccept } from './permission-auto-accept';
import { PermissionAutoAcceptToggle } from './permission-auto-accept-toggle';
import { chatPressFeedback, chatStreamFeedback } from './chat-haptics';
import { androidGlass } from './glass-surface';
import { chatHeaderContextColor, ChatHeaderActions, ChatHeaderSidebarToggle, ChatHeaderTitle, NativeChatHeader, type ChatHeaderOption } from './chat-header';
import { chatHeaderTitleWidth } from './chat-header-layout';
import { chatHeaderContextRatio } from './chat-header-metadata';
import { ChatSessionInfoSheet, createChatHeaderDisplay } from './chat-session-info';
import { inlineVoiceTransition, NativeHoldToTalkOverlay, NativeHoldToTalkTouch, NativeInlineVoiceComposer } from './chat-hold-to-talk-view';
import { androidChatComposerSurface, compactComposerPressGlowStyle, compactComposerPressStyle, nativeComposerSurface } from './composer-surface';
import { mobileComposerFrostBorderStyle } from './desktop-theme';
import { NativeChatMcp } from './chat-mcp';
import { createChatModeAdapter } from './chat-mode';
import { createChatOverlayCoordinator, type ChatOverlayCoordinator, type ChatResource } from './chat-overlay-coordinator';
import { NativeChatQueue } from './chat-queue';
import { createChatScrollController, type ChatScrollController } from './chat-scroll-controller';
import { createChatSelectionController, type ChatSelectionController } from './chat-selection-controller';
import { NativeComposerTasks } from './chat-tasks';
import { NativeChatTimeline } from './chat-timeline';
import { NativeChatTurnHandle } from './chat-turn-handle';
import { createChatTurnHandleController, TURN_HANDLE_VIEWABILITY_CONFIG, type ChatTurnHandleController } from './chat-turn-handle-model';
import { createChatVoiceController, type ChatVoiceController } from './chat-voice-controller';
import { NativeComposerAttachmentMenu } from './composer-attachment-menu';
import { tryEnterNativeShellMode } from './composer-command-router';
import { NativeCommandSuggestions } from './composer-controls';
import { localSessionReferenceCandidates } from './composer-references';
import { NativeReferencePicker } from './composer-references-controls';
import { NativeComposerSend } from './composer-send';
import { mobilePressClass } from './mobile-press-motion';
import { NativeVoiceActivityIcon } from './voice-activity-icon';
import { deviceChatPreferences } from './settings-preferences-device';
import { createExecutionErrorNoticeTracker } from './error-feedback';
import { NativeToast, type ToastMessage } from './error-notice';
import { claimMobileComposerAnchor, getGlobalSpeech } from './global-speech';
import { NativeForkProgress, type NativeForkStage } from './fork-progress';
import { createNativeHistoryFocus, type NativeHistoryFocusState } from './history-focus';
import { createNativeHistoryList } from './history-list';
import type { NativeHistoryPresentation } from './history-presentation';
import { NativeHistoryLoading } from './history-loading';
import { createNativeHistoryRows } from './history-rows';
import { markdownSessionLink, openScopedSessionLink } from './deep-links';
import { language, t } from './i18n';
import { Icon } from './Icon';
import { createStore, createTimeout } from './kit';
import { id, nameOf, record, text, type ChatTarget, type ContactAttachment, type Row } from './model';
import { hasFixedNavigationBack, NavPage } from './navigation-page';
import { NativeImagePreview } from './native-image-preview';
import { createNativeMediaSaver } from './native-media-save';
import { createSessionMediaGallery } from './native-media-gallery';
import type { NativeNewSessionPageHandoff } from './new-session';
import { peekNewSessionProviders, rememberNewSessionProviders } from './new-session-selection';
import { stableCatalogScope } from './catalog-persistence';
import { createChatSyncHintSmoother, shouldShowChatSyncHint } from './chat-sync-hint';
import { headerFadeStyle } from './outer-header';
import { HEADER_FADE_LENGTH } from './outer-header-core';
import { createPageOperations } from './page-operations';
import { MobileLoopbackPreviewSheet, type MobileLoopbackPreviewTarget } from './mobile-loopback-preview-sheet';
import { SessionResourceSheet } from './resource-navigation';
import { directResourcePreviewKind, resolveResourcePath, resourceAbsolute, resourceKind, resourceParent, resourcePath, resourceWithin } from './resources-model';
import { native } from './runtime';
import { sameRuntimeScope } from './runtime-scope';
import { CompactComposerPreview, MobilePromptHint, NativeSessionComposer } from './session-composer';
import { createNextPrompt } from './chat-next-prompt';
import { createSessionReplyMotion, replyMotionTrackStart, SessionReplyMotionRow, SessionReplyMotionTail } from './session-reply-motion';
import { createSessionSwitcherSheet, NativeSessionSwitcherSheet } from './session-switcher';
import { app, createChat, epoch, report, reportOwnedError, run } from './state';
import { isSwarmRemoteTarget } from './swarm-catalog-client';
import { createMobileSwarmChat, createMobileSwarmPageOperations } from './mobile-swarm-chat';
import { createStreamingHeightFloor } from './streaming-height-floor';
import { createNativeTranscriptHistory, NativeFailedUserActions, NativeMessageActions } from './transcript-actions';
import { applyComposerPasteFromChange } from './composer-clipboard';
import { createTranscriptActions } from './transcript-actions-core';
import { createNativeCompactionDisclosure, createNativeRetainedState, NativeTranscriptBody } from './transcript-body';
import { nativeMessageEntry, nativeMessageRole, type NativeBodyRow } from './transcript-body-model';
import { NativeTurnChangesCard } from './transcript-changes';
import { turnChangesMessageID, turnChangesSignature, workspaceTurnChange } from './transcript-changes-model';
import { TranscriptSearchBar } from './transcript-search-bar';
import { createNativeReplyStatusPresentation, createNativeTurnModelNames, NativeSessionReplyStatus, NativeTurnError, NativeTurnInterruption, NativeTurnHeader } from './transcript-tools-turn';
import { createNativePendingHeaders, hasNativeTurnErrorSource, isEmptyInitialAssistantRow, nativeRowTurnPresentation, nativeSessionReplyStatus, nativeSessionRowGap, nativeTurnHeaderMessage, nativeUserActionsVisible } from './transcript-tools-turn-model';
import { ResourceCard } from './workspace-surfaces';

export type ChatPageProps = {
  route: Extract<Route, { kind: 'chat' }>; target: ChatTarget; messageID?: string;
  handoff?: NativeNewSessionPageHandoff; footerExperiment?: Signal<boolean>; page?: typeof NavPage; pageRoute?: Route;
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
  const Page = props.page ?? NavPage, pageRoute = props.pageRoute ?? props.route;
  const embedded = inDetailPane(), sidePane = inSidePane();
  const keepComposerExpanded = embedded && platform.os === 'ios';
  const mode = createChatModeAdapter(props.target, embedded ? { embedded: { paneWidth: () => paneSize().width } } : undefined);
  const { isSession: session, isRemote: remote, usesAndroidSessionHeader: androidSession, usesIosNativeHeader: ios, usesInPageHeader: inPageHeader } = mode;
  const sessionGlass = session && platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  const nativeBotBack = !session && !embedded && hasFixedNavigationBack();
  const isRouteOnTop = () => routeOnTop(pageRoute);
  const headerBackVisible = () => !embedded || detailBackVisible((sidePane ? sideNav : detailNav).routes().length);
  const ComposerColumn = detailColumnFrame(embedded);
  const columnInset = () => embedded ? detailColumnInset(paneSize().width, !session) : 0;
  const swarmSession = session && typeof isSwarmRemoteTarget === 'function' && isSwarmRemoteTarget(props.target.remote);
  const operations = swarmSession && typeof createMobileSwarmPageOperations === 'function'
    ? createMobileSwarmPageOperations(isRouteOnTop, undefined, props.target)
    : createPageOperations(isRouteOnTop, props.target.remote), current = operations.displayCurrent;
  const [pageUi, setPageUi] = createStore({
    toast: null as ToastMessage | null, editorFocused: false, focusedAnswers: 0, contactComposing: false,
    openingEditor: Boolean(embedded && props.route.firstSend?.focus === true), forkStage: null as NativeForkStage | null, syncHintVisible: false, focusState: null as Readonly<NativeHistoryFocusState> | null,
  });
  const showChatError = (key: Parameters<typeof t>[0], params?: Parameters<typeof t>[1]) => { if (operations.current()) setPageUi('toast', { kind: 'error', title: t(key, params) }); };
  const showChatInfo = (key: Parameters<typeof t>[0], params?: Parameters<typeof t>[1]) => { if (operations.current()) setPageUi('toast', { kind: 'info', title: t(key, params) }); };
  const loopbackPreview = signal<MobileLoopbackPreviewTarget | null>(null);
  let pendingModelWrite: Promise<boolean> | undefined;
  let editor: InputRef | undefined, compactEditor: ViewRef | null = null, iosBackButton: NativeComponentRef | undefined;
  let replyStatusAccessor: (() => { label?: string } | null) | undefined, pendingPresentationFlush: NativeHistoryPresentation | undefined;
  operations.onRetire(() => { setPageUi({ toast: null, forkStage: null }); loopbackPreview.set(null); });

  const conversationQuotes = signal<readonly string[]>(EMPTY_COMPOSER_QUOTES);
  // A question's custom answer owns the keyboard: the composer stays unfocused, collapsed and out of the keyboard's way.
  const answerOwnsKeyboard = () => pageUi.focusedAnswers() > 0 && keyboardFrame().height > 0;
  const recording = signal(false), attaching = signal(false), composerHeight = signal(160);

  // Controller handles bound in strict DAG order (NSH evaluates computed/effect eagerly).
  let overlays!: ChatOverlayCoordinator, selection!: ChatSelectionController, scroll!: ChatScrollController;
  let dispatch!: ChatDispatchController, voice!: ChatVoiceController, replyMotion!: ReturnType<typeof createSessionReplyMotion>;
  let turnHandle: ChatTurnHandleController | undefined;

  const chat = (swarmSession && typeof createMobileSwarmChat === 'function' ? createMobileSwarmChat : createChat)(props.target, {
    deviceChatPreferences,
    messageStreamTransport: () => nativeAppearance.current()?.messageStreamTransport ?? 'auto',
    includeReasoning: nativeAppearance.showReasoningTraces,
    followUpBehavior: () => nativeAppearance.current()?.followUpBehavior ?? null,
    beforeHistoryPresentationFlush: o => { if (scroll) scroll.footer.beforeHistoryPresentationFlush(o); else pendingPresentationFlush = o; },
    pendingModelWrite: () => pendingModelWrite, onGoalError: () => showChatError('chat.goal.toast.actionFailed'),
    onQueueError: kind => {
      if (!operations.current()) return;
      const edit = chat.queueEdit();
      setPageUi('toast', {
        kind: 'error',
        title: t(kind === 'unknown' ? 'chat.chatInput.toast.queueOperationStatusUnknown' : 'chat.chatInput.toast.queueOperationFailed'),
        ...(kind === 'unknown' && edit ? {
          action: {
            label: t('chat.questionDelegate.retry'),
            onPress: () => { void chat.editInbox(edit.id).then(ok => { if (ok) focusQueueDraft(); }); },
          },
        } : {}),
      });
    },
    ...(session ? {} : { canMarkAssistantRead: () => isRouteOnTop() && scroll?.following() === true && !overlays.searchOpen() && !overlays.liveContentBlocked() }),
    onQuotesAdmitted: quotes => {
      const staged = conversationQuotes();
      if (staged.length === quotes.length && staged.every((q, i) => q === quotes[i])) {
        conversationQuotes.set(EMPTY_COMPOSER_QUOTES);
      } else if (staged.length > 0 && quotes.length > 0) {
        const admittedSet = new Set(quotes);
        const remaining = staged.filter(q => !admittedSet.has(q));
        if (remaining.length !== staged.length) conversationQuotes.set(remaining.length ? remaining : EMPTY_COMPOSER_QUOTES);
      }
      dispatch?.clearAdmittedQuotes(quotes);
    },
    ...(session ? {
      beforeInboxDelivery: item => dispatch.animateInboxDelivery(item), loadLatestUser: true,
      disableInitialContextFill: !!props.route.firstSend || !!props.messageID, createdRootSession: !!props.handoff,
      beforeOlderHistoryCommit: () => scroll.holdReadingPosition(),
      onLiveContent: (e, prev) => { if (isRouteOnTop() && !overlays.liveContentBlocked()) chatStreamFeedback(e, prev, nativeAppearance.showReasoningTraces); },
    } : {}),
  });

  const readOnlyPrompt = computed(chat.subagentPromptReadOnly), liveChat = () => current() && chat.active(), statusCurrent = () => liveChat() && lifecycle() === 'active';
  effect(() => { const op = operations.operation(); if (chat.draftStatus() === 'error' && chat.active() && op?.current()) untracked(() => reportOwnedError(undefined, { scope: op.scope, current: () => op.current() && chat.active(), retry: chat.retryDraft })); });
  mountedChats.set(props.route, chat); cleanup(() => mountedChats.delete(props.route));

  const scopedChatTarget = chat.scopedChatTarget;
  const openSubagentTarget = (target: ChatTarget) => {
    if (!liveChat()) return;
    openChildChat(scopedChatTarget(target), { fromSide: sidePane });
  };
  const swarmHistoryKey = swarmSession ? chat.historyActionStorageKey : null;
  const history = createNativeTranscriptHistory({
    chat, target: props.target, current, operation: operations.operation,
    key: swarmHistoryKey ?? (remote ? JSON.stringify([epoch(), ...mode.remoteIdentityParts, props.target.directory, props.target.id]) : `${epoch()}:${props.target.kind}:${props.target.directory}:${props.target.id}`),
    storageKey: swarmHistoryKey ? encodeURIComponent(swarmHistoryKey) : encodeURIComponent(JSON.stringify([app.connection()?.id, ...mode.remoteIdentityParts, props.target.directory, props.target.kind, props.target.id])),
    onOpenChat: target => { if (liveChat()) openChat(scopedChatTarget(target), { forked: true }); },
    onForkStage: s => setPageUi('forkStage', s), onFocusComposer: () => { if (canEditDraft() && !wideLayout()) editCompactDraft(); }, onNotify: m => { if (operations.current()) setPageUi('toast', m); },
  });
  effect(() => { if (pageUi.forkStage() === 'opening' && !isRouteOnTop()) setPageUi('forkStage', null); });

  const sessionProject = computed(() => {
    if (!session || remote) return undefined;
    const item = app.sessions().find(e => e.id === props.target.id && e.directory === props.target.directory) ?? props.target, projects = app.projects();
    return projects.find(p => p.id === createSessionOwnershipIndex([item], projects.map(pr => ({ id: pr.id, normalizedPath: pr.path, paths: pr.paths })), new Map(), false).bySessionId.get(item.id)?.projectId);
  });
  const workspaceDirectories = computed(() => getWorkspacePaths(props.target.remoteProject?.project ?? sessionProject()));
  const projectHistoryRows = createNativeHistoryRows(mode.isAssistant ? props.target.id : undefined, session ? props.target.directory : undefined);
  const contactBranches = mode.isAssistant ? createContactCardBranches(operations.operation) : undefined;

  const headerSelection = signal<Row>({});
  // Seed from the persisted/picker catalog keyed by stable Host identity so names survive foreground leases.
  const catalogScope = stableCatalogScope(app.connection(), props.target.remote) ?? (app.runtimeScope() ? JSON.stringify(app.runtimeScope()) : undefined);
  const turnModelName = createNativeTurnModelNames(() => !remote && liveChat(), props.target.directory, remote ? [] : peekNewSessionProviders(props.target.directory, catalogScope),
    { awaitCatalog: !remote, peek: remote ? undefined : () => peekNewSessionProviders(props.target.directory, catalogScope), remember: body => rememberNewSessionProviders(props.target.directory, catalogScope, body) });
  const selectedModelFrom = (value: Row) => { const m = record(value.model); return { providerID: text(m.providerID) || text(value.providerID), modelID: text(m.id) || text(m.modelID) || text(value.modelID), variant: text(m.variant) || text(value.variant) || undefined }; };
  const changesGenerationContext = () => { const c = selectedModelFrom(headerSelection()); return { ...(session ? { sessionID: props.target.id } : {}), preferredProviderID: c.providerID || undefined, preferredModelID: c.modelID || undefined }; };
  const turnHeader = (row: ReturnType<typeof projectHistoryRows>[number]) => {
    const sel = headerSelection(), { providerID: providerId, modelID: modelId } = selectedModelFrom(sel), chosen = { providerId, modelId };
    return nativeTurnHeaderMessage(row, { active: row.isLastTurn && (chat.busy() || row.turn?.completionDisposition === 'active'), composer: chosen, session: chosen, agent: text(sel.agent) || undefined });
  };
  const uncertainGoal = () => { const p = chat.pendingSend(); return !!(p?.uncertain && p.command?.name === 'goal'); };
  const goalEnabled = () => session && !swarmSession && nativeAppearance.current()?.sessionGoalEnabled === true;
  const permissionAutoAccept = createSessionPermissionAutoAccept({
    sessionID: () => (session ? props.target.id : ''),
    directory: () => props.target.directory,
    active: () => session && !swarmSession && statusCurrent() && !readOnlyPrompt(),
    agentID: () => text(headerSelection().agent) || undefined,
    sessionRow: () => headerSelection(),
    remote: props.target.remote,
  });

  // 1. Facade: optimistic dispatch, send flight, admission, queue animations, slash commands, references.
  dispatch = createChatDispatchController({
    target: props.target, handoff: props.handoff, firstSend: props.route.firstSend, chat, operations, conversationQuotes, readOnlyPrompt, composerHeight,
    headerBottom: mode.headerBottom, readTranscriptMetrics: () => scroll.readTranscriptMetrics(), observeReplyMotion: (id, l) => replyMotion.observe(id, l),
    isRouteOnTop, chromeState: () => scroll.chromeState(), atLatest: () => scroll.atLatest(), editorExpanded: () => editorExpanded(),
    following: () => scroll.following(), setFollowing: next => scroll.setFollowing(next), resumeLatest: () => scroll.resumeLatest(),
    scrollTranscriptToEnd: animated => scroll.transcriptRef()?.scrollToEnd({ animated }), searchOpen: () => overlays.searchOpen(),
    recording, attaching, selectionBar: () => selection.selectionBar(), contactComposing: pageUi.contactComposing, uncertainGoal,
    editor: () => editor, compactEditor: () => compactEditor, btwOwner: () => overlays.btw()?.owner ?? null,
    openNewSessionDraft, openSelection, openTimeline: () => overlays.timelineOpen.set(true),
    historyActions: () => ({ undo: history.sessionActions.undo, redo: history.sessionActions.redo, fork: history.sessionActions.fork }),
    showChatError, replyStatusLabel: () => replyStatusAccessor?.()?.label,
  });
  const hasComposerContent = computed(dispatch.hasComposerContent);

  let priorContactTail: string | undefined, enteringContactRows = new Set<string>(), priorSessionTail: string | undefined, enteringSessionReply: string | undefined, enteringSessionReplyKey: string | undefined;
  const bodyRows = computed(() => {
    const rows = projectHistoryRows(dispatch.displayedMessages(), workspaceDirectories(), nativeAppearance.current()?.showTurnChangedFiles !== false);
    const tail = rows.at(-1);
    if (mode.isAssistant) {
      if (tail?.key !== priorContactTail) {
        const prev = priorContactTail ? rows.findIndex(r => r.key === priorContactTail) : -1;
        enteringContactRows = new Set(prev >= 0 && prev < rows.length - 1 ? rows.slice(prev + 1).filter(r => r.head.role === 'assistant').map(r => r.key) : []);
        priorContactTail = tail?.key;
      }
    } else if (tail?.key !== priorSessionTail) {
      const nextEntering = tail && (tail.head.role === 'user' || tail.head.role === 'assistant' && !isEmptyInitialAssistantRow(tail)) && rows.length >= 2 && rows.at(-2)?.key === priorSessionTail ? tail.key : undefined;
      enteringSessionReply = nextEntering;
      enteringSessionReplyKey = nextEntering;
      priorSessionTail = tail?.key;
    }
    return rows;
  });
  const noBodyRows: readonly NativeBodyRow[] = [];
  // A cold open without a displayable window still reveals the first page and its automatic older pages together
  // instead of growing page by page.
  const coldOpeningRows = computed(() => session && !dispatch.sendDispatch() && !props.route.firstSend && !chat.historyDisplayable() && chat.initialHistoryPending() ? noBodyRows : bodyRows());
  // NSH matches List items by ===; keyExtractor only labels viewability tokens.
  const historyList = createNativeHistoryList(coldOpeningRows);
  const replyTrackStart = computed(() => replyMotionTrackStart(coldOpeningRows()));
  const latestRowKey = computed(() => bodyRows().at(-1)?.key), latestIsReply = computed(() => bodyRows().at(-1)?.head.role === 'assistant');
  const sessionGallery = createSessionMediaGallery({
    target: () => props.target,
    rows: bodyRows,
    scope: () => operations.operation()?.scope,
    current: () => statusCurrent() && isRouteOnTop(),
  });

  const projectPendingHeaders = createNativePendingHeaders();
  // A failed send has nothing on the way; its message carries the failure instead.
  const replyStatus = computed(() => session && statusCurrent() && !chat.forms().length && !dispatch.failedMessageID() ? nativeSessionReplyStatus(bodyRows().at(-1), {
    sending: chat.sending(), pendingID: dispatch.sendDispatch()?.message.id, establishing: !!props.handoff && dispatch.sendDispatch()?.message.id === props.handoff.receipt.inputID,
    live: chat.busy(), sessionID: props.target.id, translate: t, retry: chat.retry(), permission: chat.permissions().length > 0, executionFailed: !!chat.executionError(),
  }) : null);
  replyStatusAccessor = replyStatus;
  /** The outgoing message's own delivery mark: a spinner while it uploads and posts, a retry badge after a retryable failure. */
  const userSendState = (id: string): 'sending' | 'failed' | undefined =>
    !session || dispatch.optimisticMessage()?.id !== id ? undefined : dispatch.failedMessageID() === id ? 'failed' : chat.sending() && !dispatch.sendFlight.hidden(id) ? 'sending' : undefined;
  const replyStatusPresentation = session ? createNativeReplyStatusPresentation(replyStatus, statusCurrent) : undefined;
  const statusBelowRows = () => !!latestRowKey() && !!replyStatusPresentation?.displayed(), statusInListFooter = () => !latestIsReply() && statusBelowRows();
  const pendingHeaders = computed(() => projectPendingHeaders(bodyRows(), chat.busy() || (!!dispatch.sendDispatch() && !!replyStatus()?.label), chat.streamingMessageIDs().size > 0));
  const pendingTailHeader = computed(() => { const r = bodyRows().at(-1); return r && pendingHeaders().has(r.head.id) ? r : undefined; });
  const sessionRowGaps = computed(() => {
    const map = new Map<string, number>(), rows = bodyRows(), suppressTailGap = statusBelowRows() && statusInListFooter() && !pendingTailHeader();
    if (!mode.isAssistant) rows.forEach((r, i) => map.set(r.key, nativeSessionRowGap(rows, i, { suppressTailGap })));
    return map;
  });

  const activityChoices = signal<Record<string, boolean>>({}), rowDisclosures = createNativeRetainedState();
  const compactionScope = computed(() => JSON.stringify([app.connection()?.id, props.target.directory, props.target.id]));
  const compactionDisclosure = computed(() => { compactionScope(); return createNativeCompactionDisclosure(); });
  const composerAnchor = signal<ViewRef | null>(null), composerActionsAnchor = signal<ViewRef | null>(null);
  const suggestionsAnchor = () => overlays.resizedComposer() ? composerActionsAnchor() : composerAnchor();

  const canEditDraft = () => current() && chat.active() && lifecycle() === 'active' && !readOnlyPrompt();
  const focusTimer = createTimeout();
  const editorEngaged = () => !overlays.tapRecording() && (pageUi.openingEditor() || overlays.composerPinned());
  const editorExpanded = () => keepComposerExpanded ? !overlays.tapRecording() : editorEngaged();
  const finishOpeningEditor = () => { focusTimer.clear(); setPageUi('openingEditor', false); };
  const blurComposer = () => { finishOpeningEditor(); if (pageUi.editorFocused()) { editor?.blur(); Keyboard.dismiss(); } };
  const outsideTapActive = () => statusCurrent() && (pageUi.editorFocused() || (wideLayout() && keyboardFrame().height > 0));
  const outsideTap = createComposerOutsideTap(outsideTapActive, () => {
    if (pageUi.editorFocused()) blurComposer();
    else if (wideLayout() && keyboardFrame().height > 0) Keyboard.dismiss();
  });
  const outsideTouch = () => !platform.desktop ? outsideTap : undefined;
  operations.onRetire(finishOpeningEditor);
  const showEditor = () => { setPageUi('openingEditor', true); focusTimer.schedule(finishOpeningEditor, 350); };
  if (pageUi.openingEditor()) focusTimer.schedule(finishOpeningEditor, 350);
  function editCompactDraft(caret?: number) {
    if (!canEditDraft()) return;
    showEditor();
    requestAnimationFrame(() => { if (pageUi.openingEditor() && canEditDraft() && !selection.selectionBar()) { if (caret !== undefined) dispatch.referenceKeyboard.restoreSelection(caret, true); else editor?.focus(); } });
  }
  function handleSessionLink(href: string, request: (path: string) => Promise<unknown>, current: () => boolean) {
    const link = markdownSessionLink(href);
    if (!link) return false;
    void openScopedSessionLink(link, { current, request },
      session => openChat(scopedChatTarget({ ...session, kind: 'session' })),
      () => showChatError('sessions.toast.linkUnavailable'));
    return true;
  }
  function openBtwMarkdownLink(href: string) {
    const lane = overlays.btwOperations?.operation();
    const linkCurrent = () => lane === overlays.btwOperations?.operation() && !!lane?.current() && overlays.btwOnTop() && lifecycle() === 'active';
    if (!lane?.scope || !linkCurrent() || handleSessionLink(href, lane.request, linkCurrent)) return;
    if (resourceWebPreviewIntent({ directory: props.target.directory, href }).supported) {
      loopbackPreview.set({ url: href, expectedHost: lane.scope, ...(props.target.remote ? { remote: props.target.remote } : {}) });
      return;
    }
    const link = nativeMarkdownLink(href, props.target, lane.scope.hostID, app.connection()?.url);
    if (link?.kind === 'external') void openUrl(link.href).catch(() => {});
    else if (link?.kind === 'remoteMedia') void run(async () => openAppResourceFile(link.path, link.directory, undefined, link.target), { current: linkCurrent });
    else if (link?.kind === 'file') void run(async () => openAppResourceFile(link.path, props.target.directory, link.line, props.target.remote), { current: linkCurrent });
  }

  // 2. Mediator: overlays, search, resize, voice flags, and BTW lifecycle.
  const btwSideBySide = () => wideLayout() && !sidePane;
  const keyboardElsewhere = () => answerOwnsKeyboard() || (wideLayout() && sideNav.routes().length > 0 && !pageUi.editorFocused() && !pageUi.openingEditor());
  overlays = createChatOverlayCoordinator({
    target: props.target, mode, current, active: chat.active, readOnlyPrompt, goalEnabled,
    onGoalDisabled: () => chat.goal.controller.setArmed(false), editorFocused: pageUi.editorFocused, keyboardElsewhere,
    selectedQuote: () => selection.selectedQuote(), bodyRows, workspaceDirectories, recording, attaching,
    onRevealSearchHit: hit => { if (hit) { scroll.setFollowing(false); scroll.transcriptRef()?.scrollToIndex({ index: historyList.indexOf(hit.rowKey) ?? hit.rowIndex, animated: true, viewPosition: 0.5 }); } },
    btwSideBySide,
    allowSearchShortcut: () => !sidePane,
    btw: { route: props.route, pageRoute, routes: btwRoutes, isRouteOnTop: routeOnTop, pushRoute: r => pushBtwRoute(r, sidePane), replaceRoute: replaceBtwRoute, removeRoute: removeBtwRoute, runtimeScope: app.runtimeScope, createPageOperations, changesGenerationContext, turnModelName, onOpenLink: openBtwMarkdownLink },
  });
  effect(() => { if (!goalEnabled()) { overlays.goalPanel.set(false); chat.goal.controller.setArmed(false); return; } if (statusCurrent()) return chat.goal.observe(); });

  // 3. State machine: transcript text selection & quoting.
  selection = createChatSelectionController({
    mode, operation: operations.operation, operationCurrent: operations.current, btwOperation: overlays.btwOperation, btw: overlays.btw, btwSideBySide,
    statusCurrent, isRouteOnTop, readOnlyPrompt, resizedComposer: overlays.resizedComposer, recording: overlays.recording,
    editorFocused: pageUi.editorFocused, sending: chat.sending, canSend: chat.canSend, inputMode: dispatch.inputMode,
    conversationQuotes, runtimeScope: app.runtimeScope, editCompactDraft: () => { if (!wideLayout()) editCompactDraft(); },
  });

  // 4. Single-writer scroll controller: list ref, chrome dock, history pagination, reading hold, followBottom, keyboard/composer auto-scroll.
  scroll = createChatScrollController({
    mode, current, active: chat.active, isRouteOnTop, operation: operations.operation, historyGeneration: chat.historyGeneration,
    bodyRowCount: () => bodyRows().length, historyKeys: historyList.keys, historyIndexOf: historyList.indexOf,
    more: chat.more, loading: chat.loading, olderLoading: chat.olderLoading, historyError: chat.historyError, hasGap: chat.hasGap, streamState: chat.streamState,
    loadOlder: a => chat.loadOlder(a), loadLatestMessages: () => chat.load(false, ['messages']),
    onLoadOlderError: () => showChatError('chat.history.loadOlderFailed'), busy: chat.busy, sending: chat.sending,
    sendDispatchActive: () => !!dispatch.sendDispatch(), sendFlightPending: () => !!dispatch.sendFlight.pending(), cancelSendFlight: dispatch.sendFlight.cancel,
    streamingCount: () => chat.streamingMessageIDs().size, replyStatusDisplayed: () => !!replyStatusPresentation?.displayed(),
    searchOpen: overlays.searchOpen, focusLoading: () => pageUi.focusState()?.status === 'loading', editorFocused: pageUi.editorFocused,
    onReadHistory: session ? blurComposer : undefined, onContentHeightChange: () => replyStatusPresentation?.heightChanged(), composerHeight, footerExperiment: props.footerExperiment,
    footerContentKey: () => { const a = nativeAppearance.current(); return JSON.stringify([language(), paneSize().width, a?.fontSize, a?.fonts]); },
    speechFollow: () => voice?.speechFollow, clearQuoteSelection: selection.clearQuoteSelection,
    turnHandleObserver: { onDragStart: e => turnHandle?.onDragStart(e), onScroll: e => turnHandle?.onScroll(e), onScrollEnd: () => turnHandle?.onScrollEnd(), onMomentumEnd: () => turnHandle?.onMomentumEnd(), reset: () => turnHandle?.reset() },
  });
  if (pendingPresentationFlush) { scroll.footer.beforeHistoryPresentationFlush(pendingPresentationFlush); pendingPresentationFlush = undefined; }
  effect(() => { if (scroll.chromeState().dock > 0) untracked(overlays.statusPopovers.close); });
  const focusQueueDraft = () => { if (scroll.chromeState().dock === 0 && !wideLayout()) editCompactDraft(); };

  replyMotion = createSessionReplyMotion(() => scroll.following() && !overlays.searchOpen() && operations.current() && chat.active() && lifecycle() === 'active', historyList.indexOf, scroll.readTranscriptMetrics);

  const nextPrompt = createNextPrompt(chat, props.target, () => session && canEditDraft() && isRouteOnTop() && !selection.selectionBar()
    && !conversationQuotes().length && !overlays.recording() && !overlays.attaching() && !dispatch.composerComposing()
    && dispatch.inputMode() === 'normal' && !dispatch.displayingSubmittedDraft() && !chat.historyBusy());
  function editSuggestedDraft() {
    const value = nextPrompt.text();
    if (!value || chat.draft()) return;
    dispatch.setComposerText(value);
    if (!wideLayout()) editCompactDraft(value.length);
  }
  effect(() => {
    if (!nextPrompt.text() || !pageUi.editorFocused() || typeof keymap?.bind !== 'function') return;
    cleanup(keymap.bind('tab', editSuggestedDraft, { when: 'always', overFocused: true }));
  });

  // 5. Facade: speech playback, auto-read, voice dictation, hold-to-talk, attachments, route sync/active.
  voice = createChatVoiceController({
    route: props.route, target: props.target, chat, operations, statusCurrent, readOnlyPrompt,
    recording: overlays.recording, tapRecording: overlays.tapRecording, liveDictating: overlays.liveDictating, attaching: overlays.attaching,
    inputMode: dispatch.inputMode, admissionState: dispatch.admissionState, displayingSubmittedDraft: dispatch.displayingSubmittedDraft,
    displayedDraft: dispatch.displayedDraft, composerComposing: dispatch.composerComposing, sendDisabled: dispatch.sendDisabled,
    sendDraft: dispatch.sendDraft, cancelSendDispatch: () => { dispatch.sendFlight.cancel(); dispatch.clearDispatch(); },
    editCompactDraft, canEditDraft, focusEditor: editCompactDraft, referenceSelection: dispatch.referenceKeyboard.selection,
    blurComposer: () => batch(() => { blurComposer(); overlays.composerDragTop.set(null); overlays.fullscreenComposer.set(false); }),
    composerHeight: scroll.composerHeight, transcriptRef: scroll.transcriptRef, coldOpeningRows, indexOfRow: historyList.indexOf,
    setFollowing: scroll.setFollowing, hasSessionResource: () => !!overlays.sessionResource(), showChatError, showChatInfo,
    onReadOnlyPrompt: () => { overlays.modelPicker.set(null); overlays.goalPanel.set(false); overlays.statusPopovers.close(); dispatch.dismissReferences(); },
  });
  const composerDictation = { enabled: voice.voiceEnabled, recording: voice.dictationRecording, onPress: voice.pressDictation };
  const expandedComposerDictation = { ...composerDictation, disabled: () => !editorExpanded() || (!voice.dictationRecording() && (overlays.recording() || !voice.voiceCanStart(false))) };
  const previewDraft = computed(() => editorExpanded() ? '' : dispatch.displayedDraft().trim() || dispatch.submittedText());
  const compactGlassActive = () => statusCurrent() && !editorExpanded() && !overlays.fullscreenComposer() && overlays.composerDragTop() === null && !overlays.tapRecording() && !voice.holdToTalk.held() && !selection.selectionBar() && !answerOwnsKeyboard();
  const compactSurface = () => androidSession ? androidChatComposerSurface(!compactGlassActive()) : nativeComposerSurface;
  const compactVoiceMorph = `compact-voice:${props.target.directory}:${props.target.id}`;
  const compactPress = signal<{ active: boolean; x: number }>({ active: false, x: 50 });
  let compactPillWidth = 0, compactInputLeft = 0, compactTouchId: number | null = null;
  const compactPressX = (e: GestureResponderEvent) => {
    const localX = Number.isFinite(e.locationX) ? e.locationX : 0;
    return compactPillWidth > 0 ? Math.max(14, Math.min(86, ((compactInputLeft + localX) / compactPillWidth) * 100)) : 50;
  };
  const beginCompactPress = (e?: GestureResponderEvent) => {
    if (editorExpanded() || overlays.tapRecording() || voice.holdToTalk.held()) return;
    if (e) {
      if (compactTouchId !== null && compactTouchId !== e.identifier) return;
      compactTouchId = e.identifier;
      compactPress.set({ active: true, x: compactPressX(e) });
      return;
    }
    compactPress.set({ active: true, x: untracked(compactPress).x });
  };
  const moveCompactPress = (e: GestureResponderEvent) => {
    if (compactTouchId !== null && e.identifier !== compactTouchId) return;
    if (!untracked(compactPress).active) return;
    compactPress.set({ active: true, x: compactPressX(e) });
  };
  const endCompactPress = (e?: GestureResponderEvent) => {
    if (e && compactTouchId !== null && e.identifier !== compactTouchId) return;
    compactTouchId = null;
    const prev = untracked(compactPress);
    if (prev.active) compactPress.set({ active: false, x: prev.x });
  };
  effect(() => {
    if (editorExpanded() || overlays.tapRecording() || voice.holdToTalk.held() || selection.selectionBar() || answerOwnsKeyboard() || lifecycle() !== 'active') {
      untracked(() => endCompactPress());
    }
  });
  const richPreview = computed(() => !editorExpanded() && dispatch.inputMode() === 'normal' && !dispatch.displayingSubmittedDraft()
    && !!(chat.references().length || dispatch.displayedAttachments().length || dispatch.displayedQuotes().length));

  // History focus reveal (deep-link messageID / timeline jump).
  const focusScope = () => JSON.stringify([app.connection()?.id, ...mode.remoteIdentityParts, epoch(), props.target.kind, props.target.directory, props.target.id, chat.historyGeneration()]);
  const messageFocus = createNativeHistoryFocus({
    current: () => statusCurrent() && chat.messagesResolved(), scope: focusScope,
    hasMessage: id => coldOpeningRows().some(r => r.messages.some(m => m.id === id)),
    isHidden: id => { const boundary = chat.revert()?.messageID; if (!boundary) return false; const msgs = chat.messages(), cut = msgs.findIndex(m => m.id === boundary); return cut >= 0 && msgs.findIndex(m => m.id === id) >= cut; },
    more: chat.more, olderLoading: chat.olderLoading, historyError: chat.historyError, loadOlder: () => chat.loadOlder(),
    reveal: id => { const list = scroll.transcriptRef(), row = coldOpeningRows().find(e => e.messages.some(m => m.id === id)), index = row ? historyList.indexOf(row.key) : undefined; if (!list || index === undefined) return false; scroll.setFollowing(false); list.scrollToIndex({ index, animated: false, viewPosition: .5 }); return true; },
    changed: v => setPageUi('focusState', v),
  });
  let focusedScope: string | undefined;
  effect(() => {
    const scope = focusScope();
    if (!statusCurrent() || (focusedScope && focusedScope !== scope)) { messageFocus.cancel(); return; }
    if (!props.messageID || !chat.messagesResolved() || !scroll.transcriptRef() || chat.historyRepairPending()) return;
    bodyRows();
    if (!focusedScope) { focusedScope = scope; void messageFocus.focus(props.messageID); }
  });
  cleanup(() => messageFocus.cancel());

  // First-send keyboard handoff focus restoration.
  let restoreFirstFocus = props.route.firstSend?.focus === true, firstFocusFrame: number | undefined;
  const firstKeyboardHandoff = props.route.firstSend?.keyboardHandoff;
  const firstAttachmentOnIOS = restoreFirstFocus && firstKeyboardHandoff == null && platform.os === 'ios' && !!props.handoff?.owner.durable.pendingSend()?.files.length;
  const canRestoreFirstFocus = () => current() && (firstKeyboardHandoff == null ? chat.canSend() : chat.active() && lifecycle() === 'active' && !readOnlyPrompt());
  function restoreFirstEditorFocus() {
    if (!restoreFirstFocus || !canRestoreFirstFocus() || !editor || firstFocusFrame !== undefined) return;
    // On older iOS shells, reopening the keyboard would change the attachment's landing geometry.
    if (firstAttachmentOnIOS && (dispatch.sendFlight.pending() || (!dispatch.sendDispatch() && ['idle', 'sending'].includes(dispatch.admissionState())))) return;
    showEditor();
    firstFocusFrame = requestAnimationFrame(() => { firstFocusFrame = undefined; restoreFirstFocus = false; if (pageUi.openingEditor() && canRestoreFirstFocus() && !pageUi.editorFocused()) editor?.focus(); });
  }
  const bindSessionEditor = (node: InputRef) => { editor = node; restoreFirstEditorFocus(); };
  effect(() => { if (restoreFirstFocus) restoreFirstEditorFocus(); });
  const cancelFirstFocus = () => {
    if (firstKeyboardHandoff != null) void native('navigation.keyboard-handoff', { cancel: firstKeyboardHandoff }).catch(() => {});
    restoreFirstFocus = false; if (firstFocusFrame !== undefined) cancelAnimationFrame(firstFocusFrame); firstFocusFrame = undefined;
  };
  operations.onRetire(cancelFirstFocus); cleanup(cancelFirstFocus);

  // Page-local turn diff, resource, link, and header option helpers.
  function openTurnChanges(source: Extract<ChangesSource, { kind: 'turn' }>, row: NativeBodyRow) {
    const lane = operations.operation(); if (!lane?.current()) return;
    const secondary = row.turn?.turnWorkspaceChanges, directories = workspaceDirectories();
    overlays.modelPicker.set(null);
    overlays.changesSource.set({
      ...source, ...(props.target.remote ? { remote: props.target.remote } : {}),
      loadFile: secondary?.length ? async path => {
        const file = secondary.find(i => i.file === path); if (!file) return undefined;
        if (!lane.current() || !file.hasSlimParts) throw new HistoricalDiffUnavailable('Historical diff body unavailable');
        await chat.activityMaterialization.request(file.sourceMessageIds);
        if (!lane.current()) throw new Error('Historical diff source changed');
        const ids = new Set(file.sourceMessageIds), entries = chat.visibleMessages().filter(m => ids.has(m.id)).map(nativeMessageEntry);
        const full = collectTurnWorkspaceToolChanges(entries, source.directory, directories).find(i => i.absolutePath === file.absolutePath);
        if (!full || full.hasSlimParts || entries.length !== ids.size) throw new HistoricalDiffUnavailable('Historical diff body unavailable');
        return workspaceTurnChange(full);
      } : undefined,
    });
  }
  async function revertTurnChanges(messageID: string, stillVisible: () => boolean) {
    const lane = operations.operation();
    if (readOnlyPrompt() || chat.busy() || chat.sending() || chat.historyBusy() || !lane?.current()) return;
    const message = () => stillVisible() ? chat.visibleMessages().find(i => i.id === messageID) : undefined;
    const options = history.props(message), actions = createTranscriptActions(options);
    if (!message() || actions.pending() || !lane.current() || readOnlyPrompt()) return;
    try { await actions.revert(true); } catch (failure) { options.onError(failure, 'revert'); }
  }
  const pushContactPreview = (file: ContactAttachment, scope: NonNullable<NonNullable<ReturnType<typeof operations.operation>>['scope']>) =>
    nav.push({ kind: 'contact-attachment-preview', file: Object.freeze(file), expectedHost: Object.freeze({ ...scope }) });
  function previewAttachment(file: ContactAttachment) {
    const lane = operations.operation();
    if (!current() || !chat.active() || !lane?.current() || !lane.scope || !mode.isAssistant || file.hostID !== lane.scope.hostID || file.assistantID !== props.target.id || !chat.attachments().includes(file)) return;
    try { const snap = attachmentFrom(file, { hostID: lane.scope.hostID, target: props.target }); if (snap.kind === 'contact') pushContactPreview(snap, lane.scope); } catch { showChatError('native.feedback.operation'); }
  }
  const openChatResource = (resource: ChatResource) => {
    const lane = operations.operation();
    if (lane?.current() && lane.scope && chat.active() && isRouteOnTop() && !overlays.sessionResource()) overlays.sessionResource.set({ ...resource, expectedHost: lane.scope });
  };
  const openChatLinkedFile = (path: string, directory: string, targetLine?: number) => {
    const project = resourceAbsolute(directory) ? resourcePath(directory) : undefined;
    openChatResource({ directory: project && resourceWithin(path, project) ? project : resourceParent(path) ?? path, path, targetLine });
  };
  const openChatToolFile = (path: string, directory: string, targetLine?: number) => session && resourceAbsolute(path) ? openChatLinkedFile(resourcePath(path), directory, targetLine) : openChatFile(path, directory, targetLine);
  function openChatFile(path: string | undefined, directory: string, targetLine?: number) {
    if (!session && path === undefined) { nav.push({ kind: 'files', directory, path: directory }); return; }
    const root = resourcePath(directory), absolute = path === undefined ? undefined : resourcePath(resolveResourcePath(path, root));
    if (absolute !== undefined && !resourceWithin(absolute, root)) throw new Error(t('mobile.files.error.readUnavailable'));
    if (!session && absolute !== undefined && !directResourcePreviewKind(absolute)) { openResourceFile(path!, directory, targetLine); return; }
    openChatResource({ directory: root, path: absolute, targetLine });
  }
  function previewMessageAttachment(file: Row) {
    const lane = operations.operation(); if (!lane?.current() || !lane.scope || !chat.active()) return;
    if ((nativeAttachmentVideo(file) || nativeAttachmentAudio(file) || nativeAttachmentImage(file)) && sessionGallery.openFile(file)) return;
    const src = nativeAttachmentSource(file, props.target, lane.scope.hostID, app.connection()?.url);
    if (src.kind === 'contact') pushContactPreview(src.file, lane.scope);
    else if (src.kind === 'file') openChatFile(src.path, props.target.directory);
    else if (src.kind === 'inlineMedia' || src.kind === 'publicMedia' || src.kind === 'remoteMedia') openChatResource({ directory: props.target.directory, media: src });
    else if (src.kind === 'direct' && /^https?:/.test(src.src)) {
      if (resourceWebPreviewIntent({ directory: props.target.directory, href: src.src }).supported) {
        loopbackPreview.set({ url: src.src, expectedHost: lane.scope, ...(props.target.remote ? { remote: props.target.remote } : {}) });
      } else {
        void run(async () => { if (!(await openUrl(src.src)).opened) throw new Error(t('mobile.files.error.readUnavailable')); });
      }
    }
  }
  function openChatMarkdownLink(href: string) {
    const lane = operations.operation();
    const linkCurrent = () => lane === operations.operation() && !!lane?.current() && statusCurrent() && isRouteOnTop();
    if (!lane?.scope || !linkCurrent() || handleSessionLink(href, lane.request, linkCurrent)) return;
    if (resourceWebPreviewIntent({ directory: props.target.directory, href }).supported) {
      loopbackPreview.set({ url: href, expectedHost: lane.scope, ...(props.target.remote ? { remote: props.target.remote } : {}) });
      return;
    }
    const link = nativeMarkdownLink(href, props.target, lane.scope.hostID, app.connection()?.url);
    if (link?.kind === 'file') {
      const kind = resourceKind(link.path);
      if ((kind === 'image' || kind === 'video' || kind === 'audio') && sessionGallery.openLink(href, kind, link.path)) return;
      void run(async () => openChatLinkedFile(link.path, props.target.directory, link.line), { current: linkCurrent });
    } else if (link?.kind === 'inlineMedia' || link?.kind === 'publicMedia' || link?.kind === 'remoteMedia') {
      const kind = resourceKind(link.name, link.kind === 'remoteMedia' ? '' : link.mime);
      if ((kind === 'image' || kind === 'video' || kind === 'audio') && sessionGallery.openLink(href, kind)) return;
      openChatResource({ directory: props.target.directory, media: link });
    } else if (link?.kind === 'image') {
      if (sessionGallery.openLink(href, 'image')) return;
      if (!overlays.linkedImage()) overlays.linkedImage.set({ src: link.src, current: linkCurrent });
    } else if (link?.kind === 'external') void openUrl(link.href).catch(() => {});
  }
  async function openReferencedSession(sessionID: string, directory?: string) {
    if (!sessionID || !liveChat()) return;
    const lane = operations.operation();
    if (!lane?.current()) return;
    const known = remote ? undefined : untracked(app.sessions).find(item => item.id === sessionID);
    let resolvedDir = directory?.trim() || known?.directory || '';
    if (!resolvedDir) {
      try {
        resolvedDir = text(
          record(record(await lane.request(`/api/yuri/session-index/session/${encodeURIComponent(sessionID)}`)).session)
            .directory,
        );
      } catch {
        resolvedDir = '';
      }
    }
    if (!liveChat() || !lane.current()) return;
    if (!resolvedDir) { showChatError('common.unavailable'); return; }
    openChat(scopedChatTarget({ kind: 'session', id: sessionID, title: known?.title || sessionID, directory: resolvedDir }));
  }
  let modelKeyboardOperation: ReturnType<typeof operations.operation> = null;
  function setComposerSelectionPicker(value: 'model' | 'agent' | null) {
    if (value === overlays.modelPicker()) return;
    if (value) { modelKeyboardOperation = !wideLayout() && value === 'model' && pageUi.editorFocused() && keyboardFrame().height > 0 ? operations.operation() : null; Keyboard.dismiss(); }
    overlays.modelPicker.set(value);
  }
  function restoreModelKeyboard() {
    const op = modelKeyboardOperation; modelKeyboardOperation = null;
    if (!wideLayout() && op?.current() && canEditDraft() && !selection.selectionBar() && !voice.voiceReadonly() && !overlays.liveContentBlocked() && !overlays.searchOpen() && !pageUi.editorFocused() && editor) { showEditor(); editor.focus(); }
  }
  function openSelection() {
    if (mode.isAssistant) { const bot = app.bots().find(i => i.id === props.target.id); if (bot) nav.push({ kind: 'assistant-details', bot }); else report(new Error(t('native.feedback.operation'))); }
    else if (!readOnlyPrompt()) setComposerSelectionPicker('model');
  }
  function openNewSessionDraft() {
    if (remote) { if (props.target.remoteProject) showNewSession({ kind: 'new-session', remote: props.target.remoteProject }); return; }
    showNewSession({ kind: 'new-session', project: sessionProject(), directory: props.target.directory });
  }
  const contactBot = computed(() => app.bots().find(b => b.id === props.target.id) ?? { ...headerSelection(), id: props.target.id, name: props.target.title });
  const openOptions = (action: ChatHeaderOption) => overlays.openHeaderOption(action, {
    onNewSession: openNewSessionDraft,
    onBtw: () => { overlays.btw()?.owner.open(); },
    onSelection: openSelection,
    onFiles: () => openChatFile(undefined, props.target.directory), onRemoteDesktop: () => nav.push({ kind: 'remote-desktop' }),
    onRefresh: () => chat.load(), onAutoRead: voice.autoRead.toggle,
  });

  const hasTranscript = () => bodyRows().length > 0;
  const openingHistory = () => session && !dispatch.sendDispatch() && !props.route.firstSend && !chat.historyDisplayable() && chat.active() && lifecycle() === 'active' && chat.initialHistoryPending();
  const firstAdmissionPending = () => Boolean(props.handoff && ['idle', 'sending'].includes(dispatch.admissionState()));
  const syncHintSmoother = createChatSyncHintSmoother(v => setPageUi('syncHintVisible', v));
  cleanup(() => syncHintSmoother.cancel());
  effect(() => {
    const raw = swarmSession && readOnlyPrompt()
      ? false
      : shouldShowChatSyncHint({ session, remote, active: statusCurrent(), operationReady: operations.current(), online: app.online?.() ?? true, streamState: chat.streamState(), loading: chat.loading(), hasTranscript: hasTranscript(), messageReadError: chat.messageReadError(), activityFailed: chat.activityMaterialization?.hasFailed?.() === true, authExpired: app.authExpired?.() ?? false, relayAuthFailed: app.relayAuthFailed?.() ?? false });
    untracked(() => syncHintSmoother.setRaw(raw));
  });
  const reconnectingOrOffline = () => session && !(app.authExpired?.() ?? false) && !(app.relayAuthFailed?.() ?? false) && (!operations.current() || (!remote && !(app.online?.() ?? true)) || chat.streamState() === 'connecting' || chat.streamState() === 'disconnected');
  const coldHistoryError = () => !chat.historySeedShown() && !hasTranscript() && !chat.messagesResolved() && !!chat.messageReadError() && !chat.loading() && !reconnectingOrOffline();
  const executionErrorNotice = createExecutionErrorNoticeTracker(t);
  effect(() => {
    const notice = executionErrorNotice.consume(
      chat.executionError(),
      () => !coldHistoryError() && operations.current() && chat.active(),
    );
    if (notice) untracked(() => setPageUi('toast', { kind: 'error', title: notice }));
  });
  const transcriptListReady = () => !coldHistoryError() && !openingHistory() && (hasTranscript() || chat.more() || !!chat.historyError() || !!chat.revert() || chat.historyRepairPending());

  const sessionSheet = createSessionSwitcherSheet(() => session && !embedded && (ios || androidSession) && operations.current() && chat.active() && lifecycle() === 'active' && isRouteOnTop() && overlays.sheetSwipeAllowed(), armed => Haptics.impact(armed ? 'medium' : 'light'));
  const infoModal = () => overlays.sessionInfo() !== 'closed';
  const turnHandleEnabled = () =>
    !platform.desktop && statusCurrent() && isRouteOnTop() && !editorEngaged() && keyboardFrame().height === 0
    && !selection.selectionBar() && !overlays.searchOpen() && !overlays.resizedComposer() && !overlays.voiceOverlayVisible()
    && !overlays.timelineOpen() && !sessionSheet.modal() && !infoModal();
  turnHandle = platform.desktop ? undefined : createChatTurnHandleController({
    enabled: turnHandleEnabled,
    isAssistant: mode.isAssistant,
    rows: coldOpeningRows,
    indexOfRow: historyList.indexOf,
    listRef: scroll.transcriptRef,
    headerTopInset: mode.headerBottom,
    reduceMotion,
    resumeLatest: scroll.resumeLatest,
    beforeJumpUp: () => {
      if (dispatch.sendFlight.pending()) dispatch.sendFlight.cancel();
      voice.speechFollow.pause();
      scroll.setFollowing(false);
    },
    onPressFeedback: chatPressFeedback,
  });
  effect(() => { if (!turnHandleEnabled()) untracked(() => turnHandle?.hide()); });
  const playerAnchor = claimMobileComposerAnchor();
  effect(() => {
    const active = !sidePane && statusCurrent() && !overlays.voiceOverlayVisible() && !selection.selectionBar();
    playerAnchor.update(scroll.composerHeight(), active);
  });
  cleanup(() => playerAnchor.release());
  const goBack = () => { if (overlays.voiceOverlayVisible() || !current() || !chat.active()) return; if (sessionSheet.modal()) sessionSheet.close(); else if (infoModal()) overlays.closeSessionInfo(); else if (!embedded) nav.pop(); else if (sidePane) wideNavigation.popSide(); else if (headerBackVisible()) wideNavigation.popDetail(); };
  const headerOptions = (action: ChatHeaderOption) => { if (!sessionSheet.modal()) void run(() => openOptions(action)); };
  const headerCurrent = () => operations.current() && chat.active() && !sessionSheet.modal() && !infoModal();
  const headerProject = () => props.target.remoteProject?.project ?? sessionProject(), headerTitle = () => chat.title().trim() || t('mobile.sessions.untitled');
  const headerSubtitle = () => { if (pageUi.syncHintVisible() && !(swarmSession && readOnlyPrompt())) return t('mobile.chat.syncingMessages'); const project = headerProject()?.name || nameOf(props.target.directory.replace(/\\/g, '/')), host = props.target.remoteProject?.hostLabel; return host && project ? `${host}/${project}` : project; };
  const headerDisplay = createChatHeaderDisplay({
    target: props.target, current: statusCurrent, operation: operations.operation, busy: chat.busy,
    historyReady: () => chat.messagesResolved() || chat.historySeedShown(),
    messagePage: () => chat.messagesResolved() || chat.historySeedShown() ? { data: chat.messages().slice(-20).reverse().flatMap(r => r.contextRaw ? [r.contextRaw] : []) } : undefined,
  });
  const backgroundWork = session ? createChatBackgroundWork({
    fromSessionStream: swarmSession,
    target: props.target, current: statusCurrent, operation: operations.operation, sessionWork: chat.sessionWork, messages: chat.visibleMessages,
    historyReady: () => chat.messagesResolved() || chat.historySeedShown(), busy: chat.busy,
  }) : undefined;
  const contextRatio = () => chatHeaderContextRatio(headerDisplay.metadata());
  const openSessionInfo = () => { if (headerCurrent() && !overlays.voiceOverlayVisible()) { overlays.closeTransientPanels(); overlays.sessionInfo.set('open'); } };
  const canOpenBtw = () => session && !swarmSession && !readOnlyPrompt() && !!overlays.btw()?.owner.isCurrent();
  const headerSidebarToggle = () => embedded && !sidePane && !headerBackVisible()
    ? <ChatHeaderSidebarToggle open={!leftSidebarHidden() && sideNav.routes().length === 0} disabled={!headerCurrent()} onPress={toggleWideSidebar} />
    : undefined;
  const renderHeader = () => <NativeChatHeader target={props.target} title={<ChatHeaderTitle title={headerTitle()} subtitle={headerSubtitle()} contextRatio={contextRatio()} open={infoModal()} disabled={!headerCurrent()} fill={sidePane} onPress={openSessionInfo} />} current={headerCurrent} autoRead={voice.autoReadHeader()} chrome={inPageHeader ? scroll.chromeState() : undefined} outsideTouch={outsideTouch()} inPage={embedded} onBack={headerBackVisible() ? goBack : undefined} leading={headerSidebarToggle()} onClose={sidePane ? () => wideNavigation.closeSide() : undefined} canBtw={canOpenBtw()} onOptions={headerOptions} />;
  const renderTurnHeader = (row: () => NativeBodyRow) => <NativeTurnHeader message={turnHeader(row())} modelName={turnModelName(turnHeader(row()))} identityKey={row().turn?.turnId} />;
  const renderVoiceTouch = (testID: string, onTap?: () => void, hitSlop?: number | { top?: number; right?: number; bottom?: number; left?: number }) => <If when={voice.voiceTouchVisible()}><NativeHoldToTalkTouch owner={voice.holdToTalk} testID={testID} onTap={onTap} hitSlop={hitSlop} /></If>;
  const hidesPostFlightChrome = () => dispatch.sendFlight.hidesPostFlightChrome?.() ?? !!dispatch.sendFlight.pending();
  const postFlightRevealStyle = (): ViewStyle => ({
    opacity: hidesPostFlightChrome() ? 0 : 1,
    ...(hidesPostFlightChrome() || reduceMotion()
      ? {}
      : { transitionProperty: 'opacity', transitionDuration: '180ms' as const, transitionTimingFunction: 'ease-out' }),
  });
  const renderReplyStatus = () => <View style={postFlightRevealStyle()} accessibilityElementsHidden={hidesPostFlightChrome()}><NativeSessionReplyStatus presentation={replyStatusPresentation!} current={() => statusCurrent() && !hidesPostFlightChrome() && !replyStatusPresentation?.hidden()} /></View>;
  const renderAttachmentStrip = (cardCurrent: () => boolean) => <View ref={dispatch.bindComposerAttachmentStrip} class="w-full"><If when={dispatch.displayedAttachments().length > 0}><Scroll horizontal bounces={false} scrollbar={false} scrollsToTop={false} keyboardShouldPersistTaps="handled" class="w-full"><View class="flex-row items-center gap-2"><Each of={dispatch.displayedAttachments()}>{attachment => <NativeAttachmentCard file={attachment()} target={props.target} compact current={cardCurrent} removeDisabled={chat.sending()} onOpen={() => { const f = attachment(); if (f.kind === 'contact') previewAttachment(f); else previewMessageAttachment(f); }} onRemove={() => chat.removeAttachment(attachment())} />}</Each></View></Scroll></If></View>;
  const renderSuggestionOverlay = (testID: string, children: JSX.Element) => <Overlay testID={testID} anchor={suggestionsAnchor()} placement="top" align="start" offset={8} margin={12} style={{ width: Math.max(240, paneSize().width - columnInset() * 2 - 24) }} onPressOutside={dispatch.dismissReferences} onCancel={dispatch.dismissReferences}>{children}</Overlay>;
  const selectionBtn = (testID: string, label: Parameters<typeof t>[0], btw: boolean, disabled?: () => boolean) => <Button testID={testID} class="min-h-9 rounded-lg bg-secondary px-3 items-center justify-center active:bg-accent disabled:opacity-40" style={{ maxWidth: 176 }} disabled={disabled?.()} onPressDown={selection.holdSelectionBarPress} onPress={() => { void selection.quoteSelection(btw); }}><Text class="text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), numberOfLines: 1 }}>{t(label)}</Text></Button>;
  const suggestionMaxHeight = () => Math.min(320, Math.max(0, windowSize().height - safeArea().top - safeArea().bottom) * .4);

  // Keep the touch responder mounted when NavPage updates its recording chrome.
  return (
    <Page title={session && !ios ? chat.title() : ''} hidesBottomBarWhenPushed animation={dispatch.enteringFromDraft() ? 'none' : undefined} headerTransparent headerShadowVisible={false} headerBackTitle="" headerClass="text-foreground tint-foreground" headerVisible={session && !inPageHeader && !overlays.voiceOverlayVisible()} headerBackVisible={false} popOnBack={!overlays.voiceOverlayVisible() && !sessionSheet.modal() && !infoModal()} popOnSwipe={!overlays.voiceOverlayVisible() && !sessionSheet.modal() && !infoModal()} onBackPress={() => { sessionSheet.close(); overlays.closeSessionInfo(); }} headerRight={session && !inPageHeader ? <ChatHeaderActions native target={props.target} current={headerCurrent} autoRead={voice.autoReadHeader()} canBtw={canOpenBtw()} onOptions={headerOptions} /> : undefined} header={session && !inPageHeader ? renderHeader() : undefined} class="flex-1 bg-background">
      <View class="flex-1">
        <If when={!session}><AssistantWallpaper /></If>
        <If when={session}>
          <ChatAmbientBackdrop
            sessionKey={() => props.target.id}
            modelHint={() => {
              const sel = selectedModelFrom(headerSelection());
              if (sel.modelID || sel.providerID) {
                return { modelID: sel.modelID || undefined, providerID: sel.providerID || undefined };
              }
              const messages = chat.messages();
              for (let i = messages.length - 1; i >= 0; i -= 1) {
                const m = messages[i];
                if (m && (m.modelID || m.providerID)) {
                  return { modelID: m.modelID, providerID: m.providerID };
                }
              }
              return undefined;
            }}
            loading={() => chat.busy() || chat.sending() || firstAdmissionPending() || chat.streamingMessageIDs().size > 0}
            active={liveChat}
          />
          <DesktopChromeSlot
            slot="window.backdrop"
            active={liveChat}
            lazy
            quiet
            containerStyle={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', overflow: 'hidden', pointerEvents: 'none' }}
          />
          <DesktopChromeSlot
            slot="workspace.backdrop"
            active={liveChat}
            lazy
            quiet
            scale={0.65}
            containerStyle={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', overflow: 'hidden', pointerEvents: 'none', opacity: 0.65 }}
          />
        </If>
        <If when={ios || nativeBotBack}>
          <NativeChatBackButton label={t('header.actions.backAria')} ref={v => { iosBackButton = v; }} duration={overlays.voiceOverlayVisible() ? 0 : 180} progress={overlays.voiceOverlayVisible() ? 1 : session ? scroll.chromeState().dock : 0} topInset={session ? undefined : assistantNativeBackTopInset} onPress={() => {
            if (overlays.voiceOverlayVisible() || !liveChat()) return;
            if (sessionSheet.modal()) { sessionSheet.close(); return; }
            if (infoModal()) { overlays.closeSessionInfo(); return; }
            chatPressFeedback(); iosBackButton?.command('pop');
          }} style={{ position: 'absolute', width: 0, height: 0 }} />
        </If>
        <If when={ios}>
          <NativeChatHeaderCollapse duration={180} progress={scroll.chromeState().dock} active={session && statusCurrent()} accessible={false} accessibilityElementsHidden style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }} />
          <NativeChatHeaderEdge scrollReady={!!scroll.transcriptRef()} fade={session && !overlays.voiceOverlayVisible()} title={session && mode.usesIosBackButton && isRouteOnTop() && !overlays.voiceOverlayVisible() ? headerTitle() : undefined} subtitle={session && mode.usesIosBackButton ? headerSubtitle() : undefined} titleWidth={chatHeaderTitleWidth(windowSize().width, safeArea().left, safeArea().right)} titleColor={String(token('foreground'))} subtitleColor={String(token('muted-foreground'))} contextProgress={contextRatio() ?? 0} contextColor={chatHeaderContextColor(contextRatio() ?? 0)} titleHint={t('mobile.header.openMetadataAria')} titleEnabled={headerCurrent() && !overlays.voiceOverlayVisible()} onPress={() => { if (headerCurrent()) { chatPressFeedback(); openSessionInfo(); } }} accessible={false} accessibilityElementsHidden style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }} />
        </If>
        <If when={platform.os !== 'ios' && session && !androidSession}><View testID="chat-header-fade" accessible={false} accessibilityElementsHidden style={{ position: 'absolute', top: 0, left: 0, right: 0, height: mode.headerBottom() + HEADER_FADE_LENGTH, zIndex: 1, pointerEvents: 'none', ...headerFadeStyle(mode.headerBottom() + HEADER_FADE_LENGTH, safeArea().top) }} /></If>
        <If when={!remote}><NativeChatMcp directory={props.target.directory} active={chat.active()} open={overlays.mcpPanel()} onOpenChange={v => overlays.mcpPanel.set(v)} onCreate={() => { if (liveChat()) nav.push({ kind: 'settings', route: { page: 'mcp', directory: props.target.directory, create: true } }); }} /></If>
        <TranscriptSearchBar open={overlays.searchOpen()} topInset={mode.headerBottom()} query={overlays.searchQuery()} selectedIndex={overlays.activeSearchIndex()} total={overlays.searchMatches().length} onQueryChange={overlays.updateSearchQuery} onNavigate={overlays.stepSearch} onClose={overlays.closeSearch} />
        <NativeToast testID="chat-toast" active={liveChat() && !overlays.goalPanel()} message={pageUi.toast()} topInset={mode.headerBottom()} />
        <If when={pageUi.forkStage()}>{stage => <NativeForkProgress stage={stage} current={liveChat} />}</If>
        {/* Failed prompts are retried from their message; this only covers pending input without one (queue, commands). */}
        <If when={!readOnlyPrompt() && !chat.sending() && !firstAdmissionPending() && !dispatch.failedSend() && ((!!chat.pendingSend() && !uncertainGoal()) || ['unconfirmed', 'error'].includes(dispatch.admissionState()))}>
          <Button testID="chat-send-retry" class={appClass.quiet} disabled={chat.sending() || dispatch.admissionState() === 'sending'} onPress={() => { if (!readOnlyPrompt()) { if (dispatch.admission && dispatch.admissionState() !== 'complete') void dispatch.admission.run(); else void chat.retrySend(); } }}><Text class="text-foreground">{t('chat.questionDelegate.retry')}</Text></Button>
        </If>

        {/* Transcript area */}
        <View class="flex-1" accessibilityElementsHidden={sessionSheet.modal() || infoModal()} {...sessionSheet.transcript} onTouchStartCapture={outsideTouch()?.onTouchStartCapture} onTouchMoveCapture={outsideTouch()?.onTouchMoveCapture} onTouchEndCapture={outsideTouch()?.onTouchEndCapture} onTouchCancelCapture={outsideTouch()?.onTouchCancelCapture}>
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
              <If when={!session} else={<View class="items-center"><View style={{ marginBottom: 14 }}><WelcomeHeroArtwork active={liveChat} seedKey={() => props.target.id} lazy /></View><Text class="text-3xl text-foreground text-center" style={{ maxWidth: 300, letterSpacing: -1 }}>{t('chat.emptyState.draftTitleWithProject', { project: sessionProject()?.name || nameOf(props.target.directory) })}</Text></View>}>
                <View style={{ opacity: .9 }}><AssistantAvatar bot={contactBot()} size={48} active={chat.active()} testID="assistant-contact-empty-avatar" /></View>
                <Text class="mt-5 text-center font-medium text-foreground" style={{ ...nativeChatTextStyle('uiHeader'), letterSpacing: -.2 }}>{t('assistants.conversation.emptyTitle', { name: text(contactBot().name) || props.target.title })}</Text>
                <Text class="mt-2 max-w-xs text-center text-muted-foreground" style={{ ...nativeChatTextStyle('markdown'), lineHeight: 24, opacity: .8 }}>{t('assistants.contact.empty')}</Text>
              </If>
            </View>
          </If>
          <If when={transcriptListReady()}>
            <List testID="transcript" scrollable={!sessionSheet.tracking()} accessibilityElementsHidden={overlays.resizedComposer()} ref={v => { scroll.bindTranscriptRef(v); dispatch.sendFlight.transcriptRef(v); }} class="flex-1" estimatedItemSize={mode.estimatedItemSize} scrollEventThrottle={platform.os === 'android' ? 32 : undefined} onLayout={e => scroll.onListLayout(e.bounds.size.height)} onContentSizeChange={e => scroll.onContentSizeChange(e.size.height)} contentStyle={mode.transcriptContentStyle()} initialScrollAtEnd maintainVisibleContentPosition={scroll.followBottomConfig()}
              header={() => <View style={{ minHeight: scroll.footerState().minHeight, paddingTop: mode.headerPaddingTop() }}><Each of={[scroll.footerState().naturalGeneration]} key={g => String(g)}>{() => { const natural = scroll.footer.captureNatural(); return <View class="gap-2" ref={v => { if (natural.ref(v) && v) void natural.confirm(); }} onLayout={natural.onLayout}><If when={scroll.keepSessionHistorySlot() || chat.more() || chat.olderLoading()}><View ref={v => { scroll.bindHistoryOlderEdge(v); }} class="min-h-7" /></If></View>; }}</Each></View>}
              footer={() => <View>
                {/* The pending model and status hand their combined footprint to the first reply. */}
                <If when={session}><SessionReplyMotionTail motion={replyMotion} enabled={!latestIsReply() || enteringSessionReplyKey === latestRowKey()} gap={pendingTailHeader() || (statusInListFooter() && statusBelowRows()) ? 32 : 0}><If when={pendingTailHeader()}>{row => <View style={postFlightRevealStyle()} accessibilityElementsHidden={hidesPostFlightChrome()}>{renderTurnHeader(row)}</View>}</If><If when={statusInListFooter()}>{renderReplyStatus()}</If></SessionReplyMotionTail></If>
                <BlockingRequests chat={chat} delegation={session && !remote} onNotice={m => { if (operations.current()) setPageUi('toast', m); }} onAnswerFocusChange={f => setPageUi('focusedAnswers', prev => Math.max(0, prev + (f ? 1 : -1)))} />
                <If when={!session}><SessionReplyMotionTail motion={replyMotion} enabled gap={0}><If when={chat.active() && chat.busy() && !chat.sending()}><AssistantProcessing bot={contactBot()} active={chat.active()} pauseAvatar={!!dispatch.contactFlight?.pending()} /></If></SessionReplyMotionTail></If>
                <View testID="transcript-composer-inset" style={{ height: dispatch.sendFlight.composerInset() + (sessionGlass && !readOnlyPrompt() ? 0 : 16) }} />
              </View>}
              onScrollDragStart={scroll.listHistoryEvents().onScrollDragStart} onScroll={scroll.listHistoryEvents().onScroll} onScrollEnd={scroll.listHistoryEvents().onScrollEnd} onMomentumEnd={scroll.listHistoryEvents().onMomentumEnd} onTouchStartCapture={scroll.listHistoryEvents().onTouchStart} onTouchEndCapture={scroll.listHistoryEvents().onTouchEnd} onTouchCancelCapture={scroll.listHistoryEvents().onTouchCancel} onLoadMore={scroll.listHistoryEvents().onLoadMore} onLoadMoreAtStart={scroll.listHistoryEvents().onLoadMoreAtStart} viewabilityConfig={platform.desktop ? undefined : TURN_HANDLE_VIEWABILITY_CONFIG} onViewableItemsChange={platform.desktop ? undefined : info => { turnHandle?.onViewableItemsChange(info.viewableItems.filter(item => item.isViewable).map(item => item.key)); }} each={historyList.keys()} keyExtractor={k => k} keyboardDismissMode="interactive">
              {key => {
                const observedRow = historyList.observe(key);
                return <If when={observedRow()}>{row => {
                  const item = () => row().tail, rowID = () => row().key;
                  const streaming = computed(() => chat.streamingMessageIDs().has(item().id)), working = () => row().isLastTurn && chat.busy();
                  const floor = createStreamingHeightFloor(streaming, rowID, () => item().id);
                  const presentation = computed(() => session ? nativeRowTurnPresentation(row(), working()) : undefined);
                  const hasTurnHeader = () => row().head.role === 'assistant' && presentation()?.header === true, hasPendingHeader = () => session && latestRowKey() !== row().key && pendingHeaders().has(row().head.id);
                  const hasReplyFooter = () => session && presentation()?.footer === true, followedByStatus = () => latestIsReply() && latestRowKey() === row().key && statusBelowRows() && !hasReplyFooter();
                  const provisionalActions = () => item().role === 'user' && (dispatch.sendFlight.hidden(item().id) || dispatch.optimisticMessage()?.id === item().id), concealedActions = () => item().role === 'user' && dispatch.sendFlight.hidden(item().id);
                  const cardTurn = () => session && nativeAppearance.current()?.showTurnChangedFiles !== false && presentation()?.changes ? row().turn : undefined;
                  const renderActions = (footer?: () => boolean) => (
                    /* A sent message holds its footer's footprint from the start; server actions stay disabled until the Host echo, while copy works once landed. */
                    <NativeMessageActions history={history} message={item} speech={voice.messageSpeech} tps={presentation()?.tps} duration={presentation()?.duration} startedAt={presentation()?.startedAt} backgroundCount={session && item().role !== 'user' ? backgroundWork?.countForRow(row()) : undefined} current={statusCurrent} provisional={provisionalActions()} concealed={concealedActions()} class={footer ? (footer() ? 'pt-1.5 pb-2 justify-center' : 'pt-0.5 pb-2 justify-center') : undefined} style={footer ? { minHeight: footer() ? 38 : 34 } : undefined} />
                  );
                  const searchFocused = () => overlays.searchOpen() && overlays.searchMatch()?.rowKey === row().key;
                  const turnHighlighted = () => turnHandle?.highlightedRowKey() === row().key;
                  const sender = () => { if (!mode.isAssistant) return {}; const m = row().head.contextRaw, peerID = m?.role === 'peer' ? text(m.fromAssistantID) : ''; return peerID ? app.bots().find(b => b.id === peerID) ?? { id: peerID, name: text(m?.fromAssistantName) } : contactBot(); };
                  const isRestart = () => isRestartNotice(nativeMessageEntry(row().head).info), gap = () => session ? sessionRowGaps().get(rowID()) ?? 0 : 0;
                  const entering = () => { const id = rowID(); if (!session) return enteringContactRows.has(id); if (enteringSessionReply === id) { enteringSessionReply = undefined; return true; } return false; };
                  // The opening fill still grows rows above the reader, so a cold open applies its heights directly
                  // instead of springing every late measurement into view.
                  const track = () => {
                    const id = rowID();
                    if (!session) return entering() || (row().head.role === 'assistant' && latestRowKey() === id);
                    return (historyList.indexOf(id) ?? -1) >= replyTrackStart() && !chat.initialHistoryPending() && !dispatch.sendFlight.locksRow(id);
                  };
                  return <NativeSendFlightRow flight={dispatch.sendFlight} id={row().head.id} hasAttachments={row().head.role === 'user' && row().head.files.length > 0} render={measure => (
                    <SessionReplyMotionRow motion={replyMotion} rowKey={rowID()} track={track()} translationPaused={nativeMessageRole(row().head) === 'compaction' || dispatch.sendFlight.media(rowID())} entering={entering()} gap={gap()}>
                      <View class={(!session ? '' : item().role === 'user' && !isRestart() ? 'pt-2' : row().head.role === 'assistant' || isRestart() ? '' : 'gap-2') + (searchFocused() ? ' rounded-xl bg-accent/20 border border-primary/40 px-1' : turnHighlighted() ? ' rounded-xl bg-accent/20' : '')} style={{ flexShrink: 0, minHeight: floor.minHeight() }}
                        onLayout={streaming() || dispatch.sendFlight.reserves(row().head.id) ? event => { const height = event.bounds.size.height; measure(height + gap()); floor.measure(height); } : undefined}>
                        <If when={hasTurnHeader()}>{renderTurnHeader(row)}</If>
                        <AssistantTranscriptRow enabled={mode.isAssistant} outgoing={row().head.role === 'user' && row().head.contextRaw?.role !== 'peer'} bot={sender()} active={chat.active()} pauseAvatar={!!dispatch.contactFlight?.pending()} date={row().contact?.date} joinedBefore={row().contact?.joinedBefore} joinedAfter={row().contact?.joinedAfter} failed={!!row().head.error}>
                          <NativeTranscriptBody row={row()} containerWidth={embedded ? mode.transcriptContentWidth : undefined} searchHighlight={overlays.searchRowHighlight(row().key)} sessionGallery={sessionGallery.gallery} rowOrder={historyList.indexOf(rowID()) ?? 0} sendFlight={dispatch.sendFlight} stagedAttachmentPreview={dispatch.optimisticMessage()?.id === row().head.id} userSendState={userSendState(row().head.id)} onRetrySend={dispatch.retryFailedSend} sessions={remote ? undefined : () => app.sessions()} contactBot={mode.isAssistant ? contactBot() : undefined} live={working()} activityMaterialization={chat.activityMaterialization} autoRead={voice.autoRead} autoReadScope={voice.autoReadScope()} streaming={streaming()} streamFadeInitial={transcriptListReady() && !chat.initialHistoryPending()} collapsibleUserMessages={deviceChatPreferences()?.collapsibleUserMessages ?? null} renderCard={card => remote ? <></> : <ResourceCard card={card} contact={mode.isAssistant} branches={contactBranches} operation={operations.operation} />} target={props.target} current={statusCurrent} onOpenAttachment={previewMessageAttachment} onOpenSkill={remote ? undefined : name => { if (liveChat()) nav.push({ kind: 'settings', route: { page: 'skills.installed', entity: name, directory: props.target.directory } }); }} onOpenSession={(sessionId, directory) => { void openReferencedSession(sessionId, directory); }} hasTurnHeader={hasTurnHeader()} trailingReplyChrome={session && row().head.role === 'assistant' && (followedByStatus() || (hasReplyFooter() && !cardTurn()))} speech={voice.messageSpeech} speechFollow={voice.speechFollow} onQuoteSelection={session ? selection.onQuoteSelection : undefined} retained={rowDisclosures} compactionDisclosure={compactionDisclosure()} activityChoice={activityChoices()[row().turn?.turnId ?? row().key]} onToggleActivity={(turnID, expanded) => { const present = new Set(bodyRows().map(e => e.turn?.turnId ?? e.key)); activityChoices.set({ ...Object.fromEntries(Object.entries(activityChoices()).filter(([k]) => present.has(k))), [turnID]: expanded }); }} onActivityCollapsingChange={collapsing => replyMotion.setDirectShrink(rowID(), collapsing)} childExecuting={id => chat.sessionWork().running.has(id)} onOpenChat={openSubagentTarget} onOpenFile={(p, tgt, line) => { void run(async () => { if (liveChat()) openChatToolFile(p, tgt.directory, line); }); }} onOpenReadImageFile={(p, dir) => { void run(async () => { if (statusCurrent()) openChatLinkedFile(p, dir); }); }} onOpenLink={openChatMarkdownLink} onError={showChatError}
                            onOpenDiff={(p, tgt, messageID, files) => {
                              if (!liveChat() || tgt.kind !== 'session') return;
                              overlays.modelPicker.set(null);
                              // A tool part belongs to an assistant message; historical session.diff only accepts the turn's user message as `from`.
                              const turn = row().turn;
                              overlays.changesSource.set({ kind: 'turn', directory: tgt.directory, sessionID: tgt.id, messageID: turn ? turnChangesMessageID(turn) : messageID, files, path: p, ...(props.target.remote ? { remote: props.target.remote } : {}) });
                            }} />
                        </AssistantTranscriptRow>
                        <If when={session && nativeUserActionsVisible(row())}><If when={dispatch.failedMessageID() === row().head.id} else={renderActions()}><NativeFailedUserActions message={item} editDisabled={!dispatch.canEditFailedSend()} onEdit={dispatch.editFailedSend} /></If></If>
                        <If when={hasPendingHeader()}><View style={{ marginTop: 28 }}>{renderTurnHeader(row)}</View></If>
                        <If when={session && hasNativeTurnErrorSource(row(), row().isLastTurn && chat.active() && !readOnlyPrompt() ? chat.executionError() : undefined)}>
                          <NativeTurnInterruption row={row()} executionError={row().isLastTurn && chat.active() && !readOnlyPrompt() ? chat.executionError() : undefined} />
                          <NativeTurnError row={row()} executionError={row().isLastTurn && chat.active() && !readOnlyPrompt() ? chat.executionError() : undefined} />
                        </If>
                        <If when={cardTurn()}>{turn => <View class={row().head.role === 'assistant' ? 'mt-2' : ''}><NativeTurnChangesCard turn={turn()} disclosure={rowDisclosures(`changes:${turn().turnId}`, () => signal(false))} target={props.target} directories={workspaceDirectories()} operation={operations.operation} onOpen={src => openTurnChanges(src, row())} revertDisabled={chat.busy() || chat.sending() || chat.historyBusy()} onRevert={readOnlyPrompt() ? undefined : messageID => { const snap = turn(), sig = turnChangesSignature(snap); return revertTurnChanges(messageID, () => { const v = cardTurn(); return !!v && v.turnId === snap.turnId && turnChangesSignature(v) === sig; }); }} /></View>}</If>
                        <If when={session && followedByStatus() && row().head.role === 'assistant'}>{renderReplyStatus()}</If>
                        <If when={hasReplyFooter()}>{renderActions(() => !!cardTurn())}</If>
                      </View>
                    </SessionReplyMotionRow>
                  )} />;
                }}</If>;
              }}
            </List>
          </If>
        </View>

        {/* Floating indicators & assistant header */}
        <If when={openingHistory()}><View testID="history-initial-loading" class="absolute inset-x-0 items-center" style={{ top: mode.headerBottom() + 8, zIndex: 2, pointerEvents: 'none' }}><NativeHistoryLoading active={statusCurrent()} /></View></If>
        <If when={!openingHistory() && scroll.historyLoadingVisible() && chat.olderLoading() && statusCurrent() && !overlays.resizedComposer() && !sessionSheet.modal() && !overlays.voiceOverlayVisible()}><NativeHistoryLoading topInset={mode.headerBottom()} active={statusCurrent()} /></If>
        <If when={!!pageUi.focusState() && !['idle', 'loading', 'revealed', 'cancelled'].includes(pageUi.focusState()!.status)}><View class="px-3 py-2 gap-2"><Text testID="history-focus-status" class="text-sm text-muted-foreground">{t(pageUi.focusState()?.status === 'not-found' ? 'chat.history.focusMissing' : pageUi.focusState()?.status === 'hidden' ? 'chat.history.focusHidden' : 'commandPalette.error.messages')}</Text><If when={pageUi.focusState()?.status === 'error'}><Button testID="history-focus-retry" class={appClass.quiet} onPress={() => { void messageFocus.retry(); }}><Text class="text-foreground">{t('chat.questionDelegate.retry')}</Text></Button></If></View></If>
        <If when={!session && !overlays.voiceOverlayVisible()}><AssistantConversationHeader bot={contactBot()} active={chat.active()} pauseAvatar={!!dispatch.contactFlight?.pending()} nativeBack={nativeBotBack || !headerBackVisible()} onBack={goBack} onOpenSettings={openSelection} /></If>
        <If when={!!turnHandle}><NativeChatTurnHandle controller={turnHandle!} bottom={scroll.composerHeight() + (getGlobalSpeech().visible() ? 66 : 14)} /></If>

        {/* Composer dock (read-only / assistant / session) */}
        <If when={readOnlyPrompt()}>
          <NativeReadOnlyPromptBanner
            messages={chat.messages()}
            modelName={turnModelName}
            busy={chat.busy()}
            offline={swarmSession}
            onStop={swarmSession ? undefined : voice.stopReply}
            onOpenSettings={swarmSession ? undefined : () => { if (liveChat()) nav.push({ kind: 'settings', route: { page: 'chat', target: 'chat.subagent-read-only-banner' } }); }}
            accessories={<>
              <history.Indicator />
              <If when={!!backgroundWork}><NativeChatBackgroundWork remote={props.target.remote} directory={props.target.directory} work={backgroundWork!} active={liveChat()} expanded onOpenChat={openSubagentTarget} /></If>
            </>}
            onHeight={v => scroll.composerHeight.set(v)}
          />
        </If>
        <If when={!session}>
          <View testID="bot-composer" class="absolute inset-x-0 bottom-0 gap-2 pt-2" style={{ paddingLeft: safeArea().left + 12, paddingRight: safeArea().right + 12, paddingBottom: keyboardFrame().height > 0 ? 'calc(env(keyboard-inset-height) + 8px)' : 'calc(env(safe-area-inset-bottom) + 8px)', opacity: answerOwnsKeyboard() ? 0 : voice.holdToTalk.held() ? .02 : 1, pointerEvents: answerOwnsKeyboard() ? 'none' : 'box-none' }} accessibilityElementsHidden={answerOwnsKeyboard()} onLayout={e => { if (e.bounds.size.height > 0) scroll.composerHeight.set(e.bounds.size.height); }}>
            <If when={dispatch.displayedAttachments().length > 0}>{renderAttachmentStrip(statusCurrent)}</If>
            <NativeInlineVoiceComposer voice={voice.inlineVoice}>
              <AssistantComposerField glassVisible={statusCurrent() && !answerOwnsKeyboard() && !voice.holdToTalk.held() && !overlays.tapRecording()} value={dispatch.displayedDraft()} submittedText={dispatch.submittedText()} placeholder={voice.composerPlaceholder()} surfaceRef={v => composerAnchor.set(v)} editorRef={n => { editor = n; }} keyboard={dispatch.referenceKeyboard} references={chat.references()} decorate={!dispatch.displayingSubmittedDraft() && chat.active() && lifecycle() === 'active'} attachment={merged => <NativeComposerAttachmentMenu glass={merged() ? 'grouped' : 'standalone'} testID="composer-attach" disabled={!statusCurrent() || overlays.attaching()} onSelect={voice.chooseAttachment} />} readonly={voice.voiceReadonly() || !chat.canSend()} onFocusChange={f => setPageUi('editorFocused', f)} onCompositionChange={c => setPageUi('contactComposing', c)} onChange={dispatch.setComposerText} holdToTalk={renderVoiceTouch('composer-voice-hold')}><NativeComposerSend testIDPrefix="bot-" active={statusCurrent()} dictation={composerDictation} dictationTouch={renderVoiceTouch('bot-voice-hold-mic', voice.pressDictation, nativeDensity().chat.send.hitSlop)} inFlight={chat.sending()} canAbort={false} hasContent={hasComposerContent()} disabled={dispatch.sendDisabled()} onPress={dispatch.sendDraft} /></AssistantComposerField>
            </NativeInlineVoiceComposer>
          </View>
          <If when={!!dispatch.referenceTrigger() && !!suggestionsAnchor()}>{renderSuggestionOverlay('composer-reference-panel', <NativeReferencePicker sessionOnly localSessions={(_scope, currentID) => localSessionReferenceCandidates(untracked(app.sessions), untracked(app.projects), currentID)} scope={chat.referenceScope} keyboard={dispatch.referenceKeyboard} maxHeight={suggestionMaxHeight()} open={!!dispatch.referenceTrigger()} query={dispatch.referenceTrigger()?.query} request={operations.operation()?.request ?? (() => Promise.reject(new Error('page_operation_stale')))} onClose={dispatch.dismissReferences} />)}</If>
        </If>
        <If when={session && !readOnlyPrompt()}>
          <ComposerColumn inset={columnInset}>
          <NativeComposerChrome active={statusCurrent()} state={scroll.chromeState()} expanded={editorExpanded()} covered={selection.selectionBar() || answerOwnsKeyboard()} voiceHeld={voice.holdToTalk.held()} voiceInline={overlays.tapRecording()} splitCompact bottomPadding={keyboardFrame().height > 0 ? 'calc(env(keyboard-inset-height) + 12px)' : 'calc(env(safe-area-inset-bottom) + 16px)'} fullscreenTop={overlays.composerDragTop() ?? (overlays.fullscreenComposer() ? mode.headerBottom() : undefined)} onHeight={v => scroll.composerHeight.set(v)}
            compact={<NativeInlineVoiceComposer voice={voice.inlineVoice} morphKey={compactVoiceMorph}>
              <View
                testID="compact-preview-surface"
                class="relative flex-row items-center gap-1 px-2"
                sharedBounds={reduceMotion() || overlays.tapRecording() || editorExpanded() ? undefined : compactVoiceMorph}
                sharedTransition={inlineVoiceTransition}
                onLayout={e => { if (e.bounds.size.width > 0) compactPillWidth = e.bounds.size.width; }}
                style={{
                  ...compactSurface(),
                  ...nativeDensity().chat.compact,
                  ...(androidSession ? { gap: 8, paddingHorizontal: 10 } : {}),
                  ...(dispatch.inputMode() !== 'shell' ? mobileComposerFrostBorderStyle(Number(nativeComposerSurface.borderRadius ?? 24)) : {}),
                  ...(androidGlass() ? {} : compactComposerPressStyle(compactPress().active, { shellMode: dispatch.inputMode() === 'shell' })),
                }}
              >
                <If when={!androidGlass()}><View testID="compact-press-glow" accessible={false} accessibilityElementsHidden style={compactComposerPressGlowStyle(compactPress().active, compactPress().x, { shellMode: dispatch.inputMode() === 'shell' })} /></If>
                <NativeComposerAttachmentMenu testID="compact-attach" compact disabled={!statusCurrent() || overlays.attaching() || dispatch.inputMode() === 'shell'} onSelect={voice.chooseAttachment} />
                <If when={dispatch.inputMode() === 'shell'}><View testID="compact-shell-badge" class="items-center justify-center rounded-md" style={{ width: 20, height: 20, backgroundColor: colorScheme() === 'dark' ? '#F59E0B' : '#D97706', ...(platform.os === 'android' ? {} : { boxShadow: colorScheme() === 'dark' ? '0 0 8px rgba(245, 158, 11, 0.54), 0 0 2px rgba(251, 191, 36, 0.70)' : '0 0 6px rgba(217, 119, 6, 0.42), 0 0 2px rgba(217, 119, 6, 0.52)' }), flexShrink: 0 }}><Icon name="terminal-box" size={12} strokeWidth={2.1} color={colorScheme() === 'dark' ? '#18181B' : '#FFFFFF'} /></View></If>
                <View
                  class="flex-1 min-w-0"
                  onLayout={e => { compactInputLeft = e.bounds.origin.x; }}
                  onTouchStartCapture={androidGlass() ? undefined : beginCompactPress}
                  onTouchMoveCapture={androidGlass() ? undefined : moveCompactPress}
                  onTouchEndCapture={androidGlass() ? undefined : endCompactPress}
                  onTouchCancelCapture={androidGlass() ? undefined : endCompactPress}
                >
                  <Button testID="compact-edit" class="min-h-11 justify-center" accessibilityLabel={voice.sessionComposerPlaceholder()} onPressDown={androidGlass() ? undefined : () => beginCompactPress()} onPressUp={androidGlass() ? undefined : () => endCompactPress()} onPress={() => editCompactDraft()}>
                    <View ref={v => { compactEditor = v; }}>
                      <If when={richPreview()} else={<Text class={previewDraft() ? 'text-foreground' : 'text-muted-foreground android:text-foreground/70'} style={{ numberOfLines: 1, fontSize: 14, ...(dispatch.inputMode() === 'shell' ? { fontFamily: 'monospace' } : {}) }}>{previewDraft() || (nextPrompt.text() ? '' : voice.sessionComposerPlaceholder())}</Text>}>
                        <CompactComposerPreview text={dispatch.displayedDraft()} references={chat.references()} attachments={dispatch.displayedAttachments()} quotes={dispatch.displayedQuotes()} />
                      </If>
                    </View>
                  </Button>
                  {renderVoiceTouch('compact-voice-hold')}
                  <If when={!!nextPrompt.text() && !previewDraft() && !richPreview()}><MobilePromptHint compact text={nextPrompt.text()} onAccept={editSuggestedDraft} /></If>
                </View>
                <If when={!editorExpanded() && composerDictation.enabled() && !voice.dictationRecording() && !hasComposerContent() && chat.busy()}>
                  <View class="relative shrink-0">
                    <Button
                      testID="compact-dictation"
                      class={`w-8 h-11 android:w-6 android:h-9 shrink-0 rounded-full items-center justify-center ${mobilePressClass('icon')} disabled:opacity-40`}
                      hitSlop={platform.os === 'android' ? { top: 4, bottom: 4, left: 4, right: 2 } : { left: 4, right: 2 }}
                      disabled={overlays.recording() || !voice.voiceCanStart(false)}
                      accessibilityLabel={t('chat.dictation.start')}
                      onPress={() => { if (!overlays.recording() && voice.voiceCanStart(false)) voice.pressDictation(); }}
                    >
                      <NativeVoiceActivityIcon kind="mic" active={false} visible={statusCurrent()} size={18} />
                    </Button>
                    {renderVoiceTouch('compact-voice-hold-mic', voice.pressDictation, platform.os === 'android' ? { top: 4, bottom: 4, left: 4, right: 2 } : { left: 4, right: 2 })}
                  </View>
                </If>
                 <NativeComposerSend testIDPrefix="compact-" compact filledWhenDisabled active={statusCurrent()} dictation={composerDictation} dictationTouch={renderVoiceTouch('compact-voice-hold-mic', voice.pressDictation, platform.os === 'android' ? { top: 4, bottom: 4, right: 5 } : { left: 3, right: 5 })} inFlight={chat.sending() && !dispatch.btwDraft()} optimistic={!!dispatch.sendDispatch() || !!chat.pendingInboxAdmission()} canAbort={chat.busy()} hasContent={hasComposerContent()} onStop={voice.stopReply} disabled={dispatch.sendDisabled()} onPress={dispatch.sendDraft} />
              </View>
            </NativeInlineVoiceComposer>}
            accessories={<View class="flex-col" onLayout={e => { if (!overlays.resizedComposer()) overlays.composerAccessoriesHeight.set(e.bounds.size.height); }}>
              <history.Indicator />
              <If when={!!backgroundWork}><NativeChatBackgroundWork remote={props.target.remote} directory={props.target.directory} work={backgroundWork!} active={liveChat()} expanded={scroll.chromeState().dock === 0} onOpenChat={openSubagentTarget} /></If>
              <If when={session || !remote}>
                <View testID="composer-status-row" class="flex-row items-center gap-2 px-3 py-0.5" style={sessionGlass ? { ...nativeDensity().chat.status, paddingVertical: 0 } : nativeDensity().chat.status}>
                  <View class="flex-1 min-w-0"><NativeComposerChanges remote={props.target.remote} directory={props.target.directory} workspaceDirectories={workspaceDirectories()} active={chat.active() && !swarmSession} expanded={overlays.statusPopovers.opened() === 'changes'} onExpandedChange={o => overlays.statusPopovers.changes(o)} generationContext={changesGenerationContext()} diffLayoutPreference={nativeAppearance.current()?.diffLayoutPreference ?? null} onOpenPreview={(p, line, dir) => { overlays.statusPopovers.close(); void run(async () => openChatFile(p, dir ?? props.target.directory, line)); }} /></View>
                  <NativeComposerTasks todos={chat.tasks()} liveWorking={chat.busy()} active={chat.active()} expanded={overlays.statusPopovers.opened() === 'tasks'} onExpandedChange={o => overlays.statusPopovers.tasks(o)} />
                </View>
              </If>
              <NativeChatQueue chat={chat} visible={scroll.chromeState().dock === 0 && !overlays.resizedComposer()} sessions={remote ? undefined : () => app.sessions()} onEdited={focusQueueDraft} heldSource={dispatch.heldQueueSource()} onFlightSource={dispatch.bindQueueFlightSource} trailingVisible={goalEnabled() && !!chat.goal.state().goal} trailing={<NativeGoalRow owner={chat.goal} enabled={goalEnabled()} active={chat.active()} open={overlays.goalPanel()} notification={pageUi.toast()} onOpenChange={o => { if (o) overlays.statusPopovers.close(); overlays.goalPanel.set(o); }} />} />
            </View>}>
            <NativeSessionComposer inputID="composer" attachID="composer-attach" resized={overlays.resizedComposer()} surfaceRef={v => composerAnchor.set(v)} actionsRef={v => composerActionsAnchor.set(v)} editorRef={bindSessionEditor} keyboard={dispatch.referenceKeyboard} active={chat.active() && lifecycle() === 'active'} chromeActive={editorExpanded() && chat.active() && lifecycle() === 'active'} decorate={!dispatch.displayingSubmittedDraft() && chat.active() && lifecycle() === 'active'} value={dispatch.displayedDraft()} showingSubmittedPreview={!!dispatch.submittedText()} submittedPreview={<NativeSubmittedComposerText text={dispatch.submittedText()} multiline />} decorationText={dispatch.displayedDraft()} references={chat.references()} attachments={dispatch.inputMode() === 'normal' ? dispatch.displayedAttachments() : undefined} label={t(dispatch.inputMode() === 'shell' ? 'chat.chatInput.placeholder.shell' : 'chat.chatInput.placeholder.chatCompact')} placeholder={voice.sessionComposerPlaceholder()} readonly={selection.selectionBar() || voice.voiceReadonly() || !canEditDraft()} onFocus={() => { setPageUi('editorFocused', true); finishOpeningEditor(); }} onBlur={() => setPageUi('editorFocused', false)}
              onChange={e => { if (readOnlyPrompt()) return; const val = dispatch.referenceKeyboard.beforeChange(e.value); if (!tryEnterNativeShellMode({ enabled: session, isShellMode: dispatch.inputMode() === 'shell', composing: dispatch.referenceKeyboard.composing(), previousDraft: dispatch.displayedDraft(), nextValue: val, setShellMode: () => dispatch.inputMode.set('shell'), setDraftText: dispatch.setComposerText, input: editor, restoreSelection: pos => dispatch.referenceKeyboard.restoreSelection(pos, false) })) { const pasted = session && dispatch.inputMode() === 'normal' ? applyComposerPasteFromChange({ text: dispatch.displayedDraft(), references: chat.references(), files: dispatch.displayedAttachments() }, val, { sessions: remote ? undefined : app.sessions(), includeIconSlot: true, pastedTextLabel: (index, count) => t('chat.chatInput.pastedTextReference', { index, count }) }) : null; if (pasted && chat.applyPastedContent(pasted)) { /* Restored copied chips and attachments. */ } else dispatch.setComposerText(val); } dispatch.referenceKeyboard.refresh(); }}
              suggestion={nextPrompt.text()} onAcceptSuggestion={editSuggestedDraft}
              onAttach={voice.chooseAttachment} attachDisabled={!statusCurrent() || overlays.attaching() || dispatch.inputMode() === 'shell' || !editorExpanded()} hasContent={hasComposerContent()} secondaryDictation={wideLayout() || hasComposerContent() || chat.busy()} dictation={expandedComposerDictation} dictationTouch={wideLayout() ? renderVoiceTouch('composer-voice-hold-mic', voice.pressDictation, { left: 2, right: 2 }) : undefined} dictating={voice.dictationRecording()} voiceTouch={renderVoiceTouch('composer-voice-hold')}
              sharedGlass
              shellMode={dispatch.inputMode() === 'shell'}
              shellExitTestID="composer-normal-mode"
               onExitShellMode={() => dispatch.inputMode.set('normal')}
               hasResizeHandle
               resizeHandle={<If when={editorExpanded()}><NativeComposerResizeHandle active={canEditDraft() && !selection.selectionBar() && !voice.voiceReadonly()} fullscreen={overlays.fullscreenComposer()} top={mode.headerBottom()} restingTop={Math.max(mode.headerBottom(), windowSize().height - scroll.composerHeight() + overlays.composerAccessoriesHeight())} onDrag={v => overlays.composerDragTop.set(v)} onSnap={v => overlays.fullscreenComposer.set(v)} /></If>}
               leadingActions={<><If when={session && !swarmSession && !readOnlyPrompt()}><PermissionAutoAcceptToggle testID="composer-permission-auto-accept" controller={permissionAutoAccept} disabled={readOnlyPrompt()} onToggleError={() => showChatError('chat.chatInput.toast.togglePermissionAutoAcceptFailed')} /></If><If when={goalEnabled() && (chat.goal.state().armed || !!chat.goal.state().goal)}><View class="flex-row items-center gap-1"><NativeGoalChip owner={chat.goal} enabled={goalEnabled()} /><NativeGoalObjectiveCounter armed={goalEnabled() && chat.goal.state().armed} length={chat.draft().length} /></View></If></>}
               accessories={<><NativeConversationQuoteChips quotes={dispatch.displayedQuotes()} listRef={dispatch.bindComposerQuoteStrip} disabled={chat.sending()} onRemove={idx => { if (!chat.sending()) { const targetQuote = dispatch.displayedQuotes()[idx]; const realIdx = targetQuote !== undefined ? conversationQuotes().indexOf(targetQuote) : -1; if (realIdx >= 0) conversationQuotes.set(conversationQuotes().filter((_, p) => p !== realIdx)); } }} />{renderAttachmentStrip(liveChat)}</>}>
               <If when={session}><NativeComposerSelection target={props.target} active={chat.active() && !swarmSession} open={overlays.modelPicker()} onOpenChange={setComposerSelectionPicker} onDismissing={restoreModelKeyboard} onClosed={restoreModelKeyboard} onOpenProviders={remote ? undefined : () => { if (liveChat()) nav.push({ kind: 'settings', route: { page: 'providers', directory: props.target.directory } }); }} onNotify={m => setPageUi('toast', m)} onModelWrite={p => { pendingModelWrite = p; }} onSelection={a => { headerSelection.set(a); if (!remote && liveChat()) botCreationContext.update(props.target.directory, selectedModelFrom(a), text(a.agent) || undefined); }} /></If>
              <NativeComposerSend filledWhenDisabled active={statusCurrent()} dictation={wideLayout() ? undefined : expandedComposerDictation} dictationTouch={wideLayout() ? undefined : renderVoiceTouch('composer-voice-hold-mic', voice.pressDictation, platform.os === 'android' ? { top: 2, bottom: 2, right: 5 } : { left: 3, right: 5 })} dictationID="send-dictation" inFlight={chat.sending() && !dispatch.btwDraft()} optimistic={!!dispatch.sendDispatch() || !!chat.pendingInboxAdmission()} canAbort={chat.busy()} hasContent={hasComposerContent()} onStop={voice.stopReply} disabled={dispatch.sendDisabled()} onPress={dispatch.sendDraft} />
            </NativeSessionComposer>
            <If when={!!dispatch.referenceKeyboard.commandTrigger() && !!suggestionsAnchor()}>{renderSuggestionOverlay('composer-command-panel', <NativeCommandSuggestions scope={chat.referenceScope} keyboard={dispatch.referenceKeyboard} commands={chat.commands()} loadCommands={chat.loadCommands} context={dispatch.commandContext()} maxHeight={suggestionMaxHeight()} />)}</If>
            <If when={!!dispatch.referenceTrigger() && !!suggestionsAnchor()}>{renderSuggestionOverlay('composer-reference-panel', <NativeReferencePicker localSessions={remote ? undefined : (_scope, currentID) => localSessionReferenceCandidates(untracked(app.sessions), untracked(app.projects), currentID)} scope={chat.referenceScope} keyboard={dispatch.referenceKeyboard} currentSessionID={props.target.id} maxHeight={suggestionMaxHeight()} open={!!dispatch.referenceTrigger()} query={dispatch.referenceTrigger()?.query} request={operations.operation()?.request ?? (() => Promise.reject(new Error('page_operation_stale')))} onClose={dispatch.dismissReferences} />)}</If>
          </NativeComposerChrome>
          </ComposerColumn>
        </If>

        {/* Text selection bar & overlay sheets */}
        <If when={selection.selectionBar()}><View testID="chat-selection-actions" class="absolute inset-x-0 bottom-0 flex-row items-center justify-center gap-2 bg-background" style={{ minHeight: Math.max(64 + safeArea().bottom, scroll.chromeState().dock >= 1 ? 0 : scroll.composerHeight()), paddingTop: 12, paddingLeft: Math.max(16, safeArea().left), paddingRight: Math.max(16, safeArea().right), paddingBottom: Math.max(12, safeArea().bottom), zIndex: 2 }} onTouchStartCapture={selection.holdSelectionBarPress} onTouchEndCapture={selection.releaseSelectionBarPress} onTouchCancelCapture={selection.releaseSelectionBarPress}>{selectionBtn('chat-selection-quote', 'chat.textSelection.actions.addToChat', false, () => chat.sending() || !chat.canSend() || dispatch.inputMode() !== 'normal')}<If when={canOpenBtw()}>{selectionBtn('chat-selection-btw', 'chat.textSelection.actions.addToSideChat', true)}</If></View></If>
        <If when={inPageHeader && !overlays.voiceOverlayVisible()}>{renderHeader()}</If>
        <If when={session}>
          <ChatSessionInfoSheet target={props.target} title={headerTitle()} project={headerProject()} open={overlays.sessionInfo() === 'open'} presented={infoModal()} current={statusCurrent} operation={operations.operation} header={headerDisplay} backgroundWork={backgroundWork} messages={chat.visibleMessages} tasks={chat.tasks} busy={chat.busy()} onRequestClose={overlays.closeSessionInfo} onClosed={child => { overlays.sessionInfo.set('closed'); if (child && statusCurrent() && isRouteOnTop()) openSubagentTarget(child); }} />
          <NativeChatTimeline open={overlays.timelineOpen()} operation={operations.operation()} onOpenChange={v => overlays.timelineOpen.set(v)} messages={chat.messages} messagesResolved={chat.messagesResolved} focusedMessageID={() => pageUi.focusState()?.messageID ?? props.messageID ?? null} more={chat.more} olderLoading={chat.olderLoading} historyError={chat.historyError} loadOlder={chat.loadOlder} focusMessage={messageFocus.focus} resumeLatest={scroll.resumeLatest} messageOptions={history.props} />
        </If>
        <If when={!!overlays.changesSource()}><NativeChangesSheet source={overlays.changesSource()!} open active={chat.active()} generationContext={changesGenerationContext()} diffLayoutPreference={nativeAppearance.current()?.diffLayoutPreference ?? null} onClose={() => overlays.changesSource.set(null)}
          onOpenPreview={session && overlays.changesSource()?.kind === 'turn'
            ? (path, line, directory = props.target.directory) => { void run(async () => openChatLinkedFile(resourcePath(resolveResourcePath(path, directory)), directory, line)); }
            : (path, line, directory = props.target.directory) => { void run(async () => openChatFile(path, directory, line)); }} /></If>
        <Each of={overlays.sessionResource() ? [overlays.sessionResource()!] : []} key={p => p}>{preview => { const file = preview(); return <SessionResourceSheet {...file} resumableHost remote={props.target.remote} sessionId={session ? props.target.id : undefined} speech={voice.messageSpeech} active={chat.active()} connectionExit={o => resourceConnectionClear.register(pageRoute, o)} onClose={() => { if (overlays.sessionResource() === file) overlays.sessionResource.set(null); }} onError={() => showChatError('mobile.files.error.readUnavailable')} onOpen={p => { const lane = operations.operation(); if (lane?.current() && lane.scope?.hostID === file.expectedHost.hostID && resourceWithin(p, file.directory)) openChatResource({ directory: file.directory, path: p }); }} />; }}</Each>
        <Each of={loopbackPreview() ? [loopbackPreview()!] : []} key={p => p}>{preview => { const item = preview(); return <MobileLoopbackPreviewSheet {...item} active={chat.active()} onClose={() => { if (loopbackPreview() === item) loopbackPreview.set(null); }} onError={title => { if (operations.current()) setPageUi('toast', { kind: 'error', title }); }} />; }}</Each>
        <If when={overlays.linkedImage()}>{image => <NativeImagePreview open items={[{ src: image().src, save: createNativeMediaSaver({ directSrc: image().src, kind: 'image', getScope: () => operations.operation()?.scope ?? app.runtimeScope() }), saveKey: image().src }]} active={image().current()} current={image().current} onOpenChange={() => {}} onClosed={() => overlays.linkedImage.set(null)} />}</If>
        {sessionGallery.renderHost()}
        <If when={overlays.voiceOverlayVisible()}><NativeHoldToTalkOverlay owner={voice.holdToTalk} /></If>
        <If when={session && !embedded && (ios || androidSession)}><NativeSessionSwitcherSheet sheet={sessionSheet} currentTarget={props.target} onOpenChat={openChat} onNewSession={(project, directory, remote) => showNewSession({ kind: 'new-session', project, directory, remote })} /></If>
      </View>
    </Page>
  );
}

export { Chat as ChatPage };
