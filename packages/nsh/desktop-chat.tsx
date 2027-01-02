import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import { shake } from 'radashi';
import {
  batch,
  cleanup,
  Clipboard,
  computed,
  createMotion,
  effect,
  Image,
  keymap,
  lifecycle,
  List,
  openUrl,
  platform,
  reduceMotion,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  windowSize,
  type InputRef,
  type JSX,
  type ListRef,
  type PasteEvent,
  type ViewRef,
} from 'nsh';
import { hasMacGlass } from './glass-surface';
import { Button, Input, Popover } from 'nsh/base';
import {
  clampPasteSelection,
  DESKTOP_PASTE_MAX_BYTES,
  discardStagedResults,
  insertPastedPaths,
  isRemoteDesktopPasteTarget,
  planDesktopPaste,
  splicePastedText,
  stagePastedAttachments,
  type PastedPathEntry,
  type PasteSelectionRange,
} from './desktop-paste';
import { collectTurnWorkspaceToolChanges } from '../ui/src/components/chat/lib/turns/workspaceTurnChanges';
import { isRestartNotice } from '../ui/src/components/chat/message/assistantErrorPresentation';
import { getAgentDisplayName, isPrimaryMode } from '../ui/src/components/chat/mobileControlsUtils';
import { createSessionOwnershipIndex } from '../ui/src/components/session/sidebar/sessionOwnership';
import {
  buildSessionWorkspaceMetadataPatch,
  buildWorkspacePromptContext,
  getWorkspacePaths,
} from '../ui/src/lib/workspacePaths';
import { compileNativePrompt, magicCommand } from './composer';
import { localSessionReferenceCandidates } from './composer-references';
import {
  buildSessionContextUsage,
  scanContextTokenBaseline,
  type ContextBaselineMessage,
  type ContextTokenRecord,
} from '../ui/src/sync/context-token-baseline';
import { nativeAppearance } from './appearance';
import { createLazyComponent } from './lazy-component';

const LazyAssistantAvatar = createLazyComponent<
  Parameters<typeof import('./assistants-avatar-live').AssistantAvatar>[0]
>(() => import('./assistants-avatar-live').then(m => m.AssistantAvatar));
import { ChatModels } from './chat-models';
import { AssistantContactCard, createContactCardBranches } from './assistants-contact-card';
import {
  createNativeSendFlight,
  NativeSendFlightRow,
  NativeSubmittedComposerText,
} from './assistants-send-flight';
import { AssistantProcessing, AssistantTranscriptRow } from './assistants-workspace';
import { NativeAttachmentCard } from './attachment-card';
import { MAX_DRAFT_ATTACHMENTS, remainingAttachmentSlots } from './attachments';
import {
  nativeAttachmentAudio,
  nativeAttachmentImage,
  nativeAttachmentName,
  nativeAttachmentSource,
  nativeAttachmentVideo,
  nativeMarkdownLink,
} from './attachment-presentation';
import { createSessionMediaGallery } from './native-media-gallery';
import { resolveContextPanelSessionExecution } from '../ui/src/components/layout/contextPanelSessionExecution';
import { BlockingRequests } from './blocking';
import { NativeConversationQuoteChips } from './chat-btw';
import { createNativeChatStatusPopovers } from './chat-tasks';
import { DesktopComposerStatus } from './desktop-composer-status';
import type { DesktopWorkspaceGitStatus } from './desktop-composer-status-model';
import { HistoricalDiffUnavailable, type ChangesSource } from './chat-changes-model';
import { buildWelcomeGreetingArtworkUri } from '../ui/src/lib/welcomeGreetingArtwork';
import { desktopCanOpenBtw, desktopOpenBtw, desktopSyncBtwModel } from './desktop-btw';
import {
  createDesktopTextSelectionController,
  DesktopSelectionActionMenu,
  desktopAddConversationQuote,
  desktopClearAdmittedConversationQuotes,
  desktopConversationQuoteKey,
  desktopConversationQuotes,
  desktopRemoveConversationQuote,
} from './desktop-selection';
import { expandDesktopWindowedTailCount, resolveDesktopWindowedStartIndex } from './history-context';
import {
  DesktopGoalPanelCard,
  NativeGoalChip,
  NativeGoalObjectiveCounter,
  NativeGoalRow,
} from './chat-goal';
import { AGENT_CYCLE_LABEL_HOLD_MS, NativeAgentAvatar, NativeAgentCycleLabel, NativeModelLogo } from './chat-identity';
import { compactVariantLabel, modelRefs, pickerPreferences, preferenceUpdate, wireModelOf, type ModelRef } from './chat-models-helpers';
import { NativeChatQueue } from './chat-queue';
import {
  cacheDesktopCatalog,
  cachePrimaryAgents,
  cachedCatalogFor,
  cachedCatalogProvidersFor,
  cachedPrimaryAgentsFor,
  nextThinkingVariant,
  resolveModelDisplayName,
  type DesktopCatalogModel,
} from './desktop-model-catalog';
import {
  createDesktopSessionEntranceMotion,
  DESKTOP_BTN_TRANSITION,
  DESKTOP_CLOSE_ACTIVE_STYLE,
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DESKTOP_SEND_ACTIVE_STYLE,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopFadeSlide,
  DesktopModalOverlay,
  DesktopSpinner,
  DesktopToastHost,
  DesktopTraySlide,
  type DesktopToastAction,
  type DesktopToastMessage,
  desktopCloseButtonHoverStyle,
  desktopFloatingPillHoverStyle,
  desktopSendButtonHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import { DesktopChatEmptyState, DesktopConnectingState, DesktopFileNonPreviewable, DesktopFilePreviewError } from './desktop-illustrations';
import { DesktopChromeSlot } from './desktop-chrome-slot';
import { ChatAmbientBackdrop } from './chat-ambient-backdrop';
import { createDesktopComposerController } from './desktop-composer-controller';
import { createNextPrompt } from './chat-next-prompt';
import { desktopUsesInlineChips, NativeComposerInlineChips } from './native-composer-inline-chips';
import {
  DesktopComposerPopups,
  DesktopComposerReferenceChips,
  DesktopComposerShellIndicator,
  desktopComposerShellAccentStyle,
} from './desktop-composer-popups';
import { createDesktopScrollController, desktopScrollSnapshots } from './desktop-scroll-controller';
import {
  desktopShortcutOverrides,
  getEffectiveDesktopShortcutCombos,
  safeBindDesktopKeymap,
  shortcutComboToNshKeystroke,
} from './desktop-shortcut-registry';
import {
  consumeDesktopComposerGlideOrigin,
  DESKTOP_CHAT_SEND_FLIGHT_DURATION_MS,
  DESKTOP_NEW_SESSION_CHAT_ENTRY_GLIDE_DURATION_MS,
  DESKTOP_NEW_SESSION_TRANSITION_EASING,
  measurementToTransitionRect,
  planChatComposerEntryGlide,
  type DesktopTransitionRect,
} from './desktop-new-session-transition';
import {
  consumeDesktopWindowFirstSend,
  desktopShortcutsForWindow,
  DesktopKbd,
  DesktopLeaderKeyHint,
  isDesktopTerminalFocused,
  nextDesktopFavoriteModel,
  subscribeDesktopShortcutCommand,
} from './desktop-shortcuts';
import {
  createDesktopAbortEscapeController,
  hasDesktopEscapeBlocker,
} from './desktop-abort-escape';
import { hasNativeConfirmation } from './confirm-dialog';
import { EMPTY_COMPOSER_QUOTES, messageWithComposerQuotes } from '../ui/src/stores/composerQuotes';
import { deliverAttachmentCitations } from './composer-attachments';
import {
  applyComposerPaste,
  stashComposerCopy,
} from './composer-clipboard';
import { parseLoopbackHttpUrl } from './desktop-browser-url';
import {
  desktopComposerFocusTargetKey,
  desktopWorkStatusFits,
  subscribeDesktopComposerPathInserts,
  useDesktopWindowState,
  type DesktopContextUsage,
  useDesktopWindowActions,
} from './desktop-state';
import {
  DESKTOP_ASSISTANT_CHAT_MAX_WIDTH,
  DESKTOP_CHAT_COLUMN_WIDTH_BUCKET_PX,
  quantizeDesktopChatContentWidth,
  resolveDesktopChatColumnLayout,
  resolveDesktopChatContentWidth,
} from './desktop-chat-layout';
import {
  DESKTOP_GEOMETRY,
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassComposerStyle,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopGlassPillStyle,
  DESKTOP_GLASS_POPOVER_FADE_CLASS,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopGlassPopoverStyle,
  desktopPalette,
  desktopStageOpaqueColor,
  desktopStageSurfaceColor,
} from './desktop-theme';
import {
  createDesktopDictation,
  DESKTOP_COMPOSER_LEFT_GAP,
  DesktopComposerAttachButton,
  DesktopDictationButton,
  DesktopDictationCaret,
  desktopDictationRingStyle,
  desktopVoiceInputPlaceholder,
  desktopVoiceRecordingPlaceholder,
} from './desktop-voice';
import { NativeChatBackgroundWork } from './chat-background-work';
import { createRemoteShells } from './chat-background-work-model';
import { createSessionPermissionAutoAccept } from './permission-auto-accept';
import { PermissionAutoAcceptToggle } from './permission-auto-accept-toggle';
import { DesktopWorkStatusPanel } from './desktop-work-status';
import { DesktopPromptNavigatorRail } from './desktop-prompt-navigator';
import {
  buildDesktopPromptNavigatorModel,
  EMPTY_PROMPT_NAVIGATOR_MODEL,
  resolveActivePromptTurnId,
} from './desktop-prompt-navigator-core';
import {
  createDesktopTranscriptFind,
  DesktopTranscriptFindBar,
} from './desktop-transcript-find';
import { sameAttachment } from './drafts';
import { createExecutionErrorNoticeTracker, feedbackDiagnosticCode, resolveNativeChatErrorNotice } from './error-feedback';
import { NativeForkProgress, type NativeForkStage } from './fork-progress';
import { createNativeHistoryFocus } from './history-focus';
import { createNativeHistoryList } from './history-list';
import { createNativeHistoryRows } from './history-rows';
import { Icon } from './Icon';
import { markdownSessionLink, openScopedSessionLink } from './deep-links';
import { openDesktopSessionLink } from './desktop-session-link';
import { t } from './i18n';
import {
  createActive,
  createMutation,
  createQuery,
  createScopeLane,
  createStore,
  createTimeout,
  type ScopeLane,
} from './kit';
import {
  eventSessionID,
  id as generateId,
  list,
  messageFrom,
  nameOf,
  record,
  slashCommand,
  text,
  unwrap,
  type Attachment,
  type ChatTarget,
  type CompiledSubmission,
  type ContactAttachmentDescriptor,
  type Message,
  type Row,
} from './model';
import { createNativeAutoRead } from './native-auto-read';
import { resolveResourcePath, resourceKind, type ResourceContent } from './resources-model';
import {
  isDesktopLocalMachineConnection,
  isDesktopSystemOpenPath,
  loadDesktopFileContent,
} from './desktop-file-preview';
import { bindContactAttachmentRead, bindResourceRead } from './resources-request';
import { assistantPath, native, query, sessionPath } from './runtime';
import type { TranscriptViewport } from './send-flight-plan';
import {
  createSessionReplyMotion,
  replyMotionTrackStart,
  SessionReplyMotionRow,
  SessionReplyMotionTail,
} from './session-reply-motion';
import { deviceChatPreferences } from './settings-preferences-device';
import { fetchScheduledTask, findScheduledTask } from './schedules-state';
import {
  bindGlobalSpeechSurface,
  claimDesktopComposerAnchor,
  getGlobalSpeech,
} from './global-speech';
import {
  createNativeSpeechFollow,
} from './speech';
import { createDesktopFirstSendController } from './desktop-first-send';
import { app, cachedTurnChanges, captureHostOperation, createChat, epoch, peekPrefetchedSessionRecord, refresh, resolveActiveHostRuntime, run, type SendOptions } from './state';
import { createSwarmDesktopChat } from './desktop-swarm-chat';
import { isSwarmChatTarget } from './swarm-catalog-client';
import { createStreamingHeightFloor } from './streaming-height-floor';
import { NativeShimmerText } from './text-motion';
import {
  createNativeTranscriptHistory,
  NativeFailedUserActions,
  NativeMessageActions,
} from './transcript-actions';
import { createTranscriptActions } from './transcript-actions-core';
import {
  createNativeCompactionDisclosure,
  createNativeRetainedState,
  NativeTranscriptBody,
} from './transcript-body';
import { nativeMessageEntry, nativeMessageRole, type NativeBodyRow } from './transcript-body-model';
import { NativeTurnChangesCard } from './transcript-changes';
import {
  needsTurnChangesRead,
  turnChangeRows,
  turnChangesCacheKey,
  turnChangesMessageID,
  turnChangesSignature,
  workspaceTurnChange,
} from './transcript-changes-model';
import { formatAssistantFooterTimestamp } from './transcript-time-core';
import {
  createNativeReplyStatusPresentation,
  createNativeTurnModelNames,
  NativeSessionReplyStatus,
  NativeTurnHeader,
  NativeTurnError,
  NativeTurnInterruption,
} from './transcript-tools-turn';
import {
  createNativePendingHeaders,
  hasNativeTurnErrorSource,
  isEmptyInitialAssistantRow,
  nativeRowTurnPresentation,
  nativeSessionReplyStatus,
  nativeTurnHeaderMessage,
  nativeUserActionsVisible,
} from './transcript-tools-turn-model';

const ASSISTANT_CHAT_MAX_WIDTH = DESKTOP_ASSISTANT_CHAT_MAX_WIDTH;
const ASSISTANT_CATALOG_CLEARANCE_PX = 300;
const COLUMN_WIDTH_BUCKET_PX = DESKTOP_CHAT_COLUMN_WIDTH_BUCKET_PX;
const SKELETON_DELAY_MS = 150;
const REVEAL_FALLBACK_MS = 60;
const FOOTER_FADE_KEYFRAMES = [{ opacity: 0 }, { opacity: 1 }];

type DesktopModelInfo = {
  modelLabel: string;
  agentLabel: string;
  providerId?: string;
  modelId?: string;
  variant?: string;
  contextLimit?: number;
};

type DesktopSessionMetaSnapshot = {
  session: Row;
  modelInfo: DesktopModelInfo;
  primaryAgents?: string[];
  catalogModels?: DesktopCatalogModel[];
  contextUsage?: DesktopContextUsage;
};

type DesktopAssistantPreviewState = {
  title: string;
  kind: 'image' | 'text' | 'unsupported';
  src?: string;
  content?: string;
  externalUrl?: string;
  localPath?: string;
  loading?: boolean;
  error?: string;
  lease?: string;
};

function releaseResourceLease(lease: string | undefined) {
  if (!lease) return;
  void native('resources.close', { lease })
    .catch(() => {})
    .then(() => native('resources.release', { lease }))
    .catch(() => {});
}

function DesktopEnterMotionActive(props: {
  keyframes: ReadonlyArray<{ opacity?: number; translateY?: number }>;
  duration: number;
  onAnimate?: () => void;
  children?: JSX.Element;
}) {
  untracked(() => props.onAnimate?.());
  const motion = createMotion({
    enter: { keyframes: [...props.keyframes] },
    duration: props.duration,
    easing: 'easeOut',
  });
  effect(() => {
    if (reduceMotion()) motion.reset();
  });
  cleanup(() => motion.stop());
  return <View style={!reduceMotion() ? motion.style : undefined}>{props.children}</View>;
}

function DesktopEnterMotion(props: {
  animate: boolean;
  keyframes: ReadonlyArray<{ opacity?: number; translateY?: number }>;
  duration: number;
  onAnimate?: () => void;
  children?: JSX.Element;
}) {
  if (!props.animate || untracked(reduceMotion)) {
    return <>{props.children}</>;
  }
  return (
    <DesktopEnterMotionActive
      keyframes={props.keyframes}
      duration={props.duration}
      onAnimate={props.onAnimate}
    >
      {props.children}
    </DesktopEnterMotionActive>
  );
}

function DesktopTranscriptSkeleton(props: {
  assistantSurface?: boolean;
  contextPanel?: boolean;
  miniChat?: boolean;
  bottomInset?: number;
  maxWidth?: number;
  paddingInline?: number;
  rightReserve?: number;
}) {
  const p = () => desktopPalette();
  const pulse = createMotion();
  effect(() => {
    if (reduceMotion()) {
      pulse.reset();
      return;
    }
    void pulse.play(
      { keyframes: [{ offset: 0, opacity: 0.45 }, { offset: 0.5, opacity: 0.85 }, { offset: 1, opacity: 0.45 }] },
      { duration: 1400, easing: 'easeInOut', iterations: 'infinite', frameRate: 24 },
    );
  });
  cleanup(() => pulse.stop());
  return (
    <View
      testID="desktop-chat-loading-skeleton"
      style={{
        flex: 1,
        alignItems: 'center',
        paddingRight: props.rightReserve ?? 0,
        paddingTop: props.assistantSurface && !props.miniChat ? 112 : props.contextPanel ? 24 : 64,
        paddingBottom: props.bottomInset ?? 0,
      }}
    >
      <View
        style={{
          ...pulse.style,
          width: '100%',
          maxWidth: props.maxWidth ?? (props.assistantSurface ? ASSISTANT_CHAT_MAX_WIDTH : DESKTOP_GEOMETRY.chatMaxWidth),
          paddingHorizontal: props.paddingInline ?? (props.contextPanel ? 16 : 24),
          gap: 20,
        }}
      >
        <View style={{ alignItems: 'flex-end' }}>
          <View style={{ width: 220, height: 36, borderRadius: 16, backgroundColor: p().muted }} />
        </View>
        <View style={{ gap: 10 }}>
          <View style={{ width: 120, height: 14, borderRadius: 7, backgroundColor: p().muted }} />
          <View style={{ width: '92%', height: 13, borderRadius: 6, backgroundColor: p().muted }} />
          <View style={{ width: '78%', height: 13, borderRadius: 6, backgroundColor: p().muted }} />
          <View style={{ width: '54%', height: 13, borderRadius: 6, backgroundColor: p().muted }} />
        </View>
      </View>
    </View>
  );
}

function DesktopContactCard(props: {
  card: Row;
  contact: boolean;
  branches: ReturnType<typeof createContactCardBranches>;
  operation: () => ScopeLane | null;
  current: () => boolean;
  fallbackDirectory: string;
}) {
  const { desktopOpenMainTab, desktopOpenSession, desktopState } = useDesktopWindowActions();
  const pending = signal(false);

  async function open() {
    if (!props.current() || pending()) return;
    const activeLane = props.operation();
    if (!activeLane?.current()) return;
    const req = activeLane.request;
    const valid = () => props.current() && activeLane.current();
    pending.set(true);
    try {
      await run(async () => {
        const card = props.card;
        if (card.cardType === 'session') {
          if (card.target != null) return;
          const sessionID = text(card.sessionID);
          let directory =
            text(card.directory) ||
            app.sessions().find(item => item.id === sessionID)?.directory ||
            props.fallbackDirectory;
          if (!directory && sessionID) {
            directory = text(
              record(record(await req(`/api/yuri/session-index/session/${encodeURIComponent(sessionID)}`)).session)
                .directory,
            );
          }
          if (!valid()) return;
          if (!sessionID || !directory) throw new Error(t('common.unavailable'));
          desktopOpenSession({ kind: 'session', id: sessionID, title: text(card.title) || sessionID, directory });
        } else if (card.cardType === 'assistant') {
          let bot = app.bots().find(item => text(item.id) === text(card.assistantID));
          if (!bot) {
            bot = list(record(await req('/api/yuri/assistants/snapshot')).assistants).find(
              item => text(item.id) === text(card.assistantID),
            );
          }
          if (!valid()) return;
          if (!bot) throw new Error(t('common.unavailable'));
          desktopState.creatingBot.set(false);
          desktopState.editingBot.set(null);
          desktopState.selectedAssistantId.set(text(bot.id));
          desktopOpenMainTab('assistant');
        } else if (card.cardType === 'schedule') {
          const identity = { projectId: typeof card.projectID === 'string' ? card.projectID : '', taskId: text(card.taskID) };
          const item = typeof card.projectID === 'string' && identity.taskId
            ? findScheduledTask(identity) ?? await fetchScheduledTask(req, identity)
            : undefined;
          if (!valid()) return;
          if (!item) throw new Error(t('common.unavailable'));
          desktopState.creatingScheduleTask.set(false);
          desktopState.selectedScheduleTask.set(item);
          desktopOpenMainTab('schedule');
        }
      });
    } finally {
      if (valid()) pending.set(false);
    }
  }

  if (props.contact) {
    return (
      <AssistantContactCard
        card={props.card}
        branches={props.branches}
        operation={props.operation}
        disabled={pending() || props.card.target != null}
        onOpen={() => { void open(); }}
      />
    );
  }

  const p = () => desktopPalette();
  const cardTitle = () =>
    text(props.card.title) ||
    text(props.card.name) ||
    (props.card.cardType === 'session'
      ? text(props.card.sessionID) || t('sessions.switcher.draftTitle')
      : props.card.cardType === 'schedule'
        ? t('mobile.tabs.scheduled')
        : t('mobile.tabs.assistant'));
  const iconName = () =>
    props.card.cardType === 'schedule'
      ? 'calendar'
      : props.card.cardType === 'assistant'
        ? 'robot-2'
        : 'chat-ai-3';

  return (
    <Button
      disabled={pending() || props.card.target != null}
      style={{
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: p().border,
        backgroundColor: p().card,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        ...DESKTOP_BTN_TRANSITION,
      }}
      hoverStyle={{ backgroundColor: p().hover }}
      onPress={() => { void open(); }}
    >
      <Icon name={iconName()} size={14} color={p().mutedForeground} />
      <Text
        style={{
          flex: 1,
          minWidth: 0,
          fontSize: 13,
          color: p().foreground,
          numberOfLines: 1,
          textOverflow: 'ellipsis',
        }}
      >
        {cardTitle()}
      </Text>
      <Icon name="arrow-right-s" size={14} color={p().mutedForeground} />
    </Button>
  );
}

export type DesktopChatProps = {
  target: ChatTarget;
  active?: () => boolean;
  assistantSurface?: boolean;
  miniChat?: boolean;
  /** Native window hosting this surface when it has no window state of its own (MiniChat). */
  windowId?: string;
  /** Focus state of the hosting window (used by MiniChat; main/secondary windows read DesktopWindowState). */
  windowFocused?: () => boolean;
  /** Embedded inside the right workbench context panel (e.g. subagent session tab). */
  contextPanel?: boolean;
  /** Play crisp session-switch entrance motion once transcript reveal settles. */
  animateEntrance?: boolean;
  /** Monotonic session-switch token for warm-retained views returning from hidden state. */
  transitionToken?: () => number;
  contactBot?: () => Row | null;
  onTitleChange?: (title: string) => void;
  onContextUsageChange?: (usage: DesktopContextUsage | null) => void;
  registerStarPromptBlocker?: (blocked: () => boolean) => () => void;
  onOpenFile?: (path: string, directory: string) => void;
  onOpenDiff?: (directory: string, path?: string) => void;
  swarmOffline?: () => boolean;
  sourceOffline?: () => boolean;
  refreshDevices?: () => Promise<void>;
};

export function DesktopChat(props: DesktopChatProps) {
  const {
    consumeDesktopFirstSendHandoff,
    runInWindow,
    desktopBumpRemoteCatalogSync,
    desktopBumpSessionSync,
    desktopClearPendingComposerFocus,
    desktopClearPendingFocusMessage,
    desktopClearSidebarEnterRename,
    desktopHasOpenModal,
    desktopOpenBrowserTab,
    desktopOpenFileAtLocation,
    desktopOpenFileDiff,
    desktopOpenMainTab,
    desktopOpenNewSession,
    desktopOpenRightSidebar,
    desktopOpenSession,
    desktopOpenSettings,
    desktopOpenSubagentTab,
    desktopOpenTurnDiff,
    desktopSetPromptNavigatorPanelOpen,
    desktopShowToast,
    desktopState,
    desktopTogglePromptNavigatorPanel,
  } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const session = props.target.kind === 'session';
  const assistantSurface = () => props.assistantSurface === true;
  const contextPanel = () => props.contextPanel === true;
  const workStatusInline = computed(
    () =>
      session &&
      !assistantSurface() &&
      !props.miniChat &&
      !contextPanel() &&
      desktopWorkStatusFits(windowSize().width) &&
      desktopState.workStatusPanelEnabled(),
  );
  const chatLayout = computed(() =>
    resolveDesktopChatColumnLayout({
      windowWidth: windowSize().width,
      paddingPercent: nativeAppearance.current()?.padding,
      wideChatLayout: nativeAppearance.current()?.wideChatLayoutEnabled === true,
      assistantSurface: assistantSurface(),
      contextPanel: contextPanel(),
      miniChat: props.miniChat,
      workStatusInline: workStatusInline(),
    }),
  );
  const chatMaxWidth = () => chatLayout().maxWidth;
  const chatPaddingInline = () => chatLayout().paddingInline;
  const workStatusReserve = () => chatLayout().rightReserve;
  // The tall assistant identity header only exists in the main window; MiniChat floats a 48px header.
  const tallHeader = () => assistantSurface() && !props.miniChat;
  const resolvedContactBot = computed<Row>(
    () =>
      props.contactBot?.() ??
      app.bots().find(b => text(b.id) === props.target.id) ?? {
        id: props.target.id,
        name: props.target.title,
      },
  );
  const remote = !!props.target.remote;
  const isSwarm = isSwarmChatTarget(props.target);
  const legacyHubRemote = isSwarm ? undefined : props.target.remote;
  const remoteIdentityParts = remote
    ? [
        props.target.remote?.hubId,
        props.target.remote?.hostId,
        props.target.remote?.instanceId,
        props.target.remote?.scopeGeneration,
      ]
    : [];

  const desktopWindow = useDesktopWindowState();
  const { desktopLeaderKey, desktopShortcutCaptureActive } = desktopShortcutsForWindow(desktopWindow);
  const effectiveWindowId = props.windowId ?? desktopWindow.windowId;
  const initialFirstSend = session
    ? consumeDesktopWindowFirstSend(effectiveWindowId, props.target)
      ?? (props.miniChat ? null : consumeDesktopFirstSendHandoff(props.target))
    : null;
  const firstSendPending = signal(Boolean(initialFirstSend));
  const boundHostRuntime = resolveActiveHostRuntime();
  const mounted = createActive(undefined, false);
  const lane = createScopeLane({ active: mounted, remote: isSwarm ? undefined : props.target.remote, requireLifecycleActive: false });
  const current = lane.displayCurrent;
  const contactBranches = createContactCardBranches(lane.lane);

  const quoteKey = () => desktopConversationQuoteKey(props.target);
  const conversationQuotes = () => (session ? desktopConversationQuotes(quoteKey(), effectiveWindowId) : EMPTY_COMPOSER_QUOTES);

  let beforeOlderHistoryCommitRef: (() => Promise<(() => void) | undefined>) | undefined;
  let animateInboxDeliveryRef: ((item: Row) => void) | undefined;
  let clearAdmittedDispatchQuotesRef: ((admitted: readonly string[]) => void) | undefined;
  const chatDeps: Parameters<typeof createChat>[1] = {
    deviceChatPreferences,
    messageStreamTransport: () => nativeAppearance.current()?.messageStreamTransport ?? 'auto',
    includeReasoning: nativeAppearance.showReasoningTraces,
    followUpBehavior: () => nativeAppearance.current()?.followUpBehavior ?? null,
    onQuotesAdmitted: admitted => {
      desktopClearAdmittedConversationQuotes(quoteKey(), admitted, effectiveWindowId);
      clearAdmittedDispatchQuotesRef?.(admitted);
    },
    onGoalError: () => showActionToast(t('chat.goal.toast.actionFailed'), 'error'),
    onQueueError: kind => {
      if (!current() || !viewActive()) return;
      const edit = chat.queueEdit();
      showActionToast(
        t(kind === 'unknown' ? 'chat.chatInput.toast.queueOperationStatusUnknown' : 'chat.chatInput.toast.queueOperationFailed'),
        'error',
        kind === 'unknown' && edit
          ? {
              action: {
                label: t('chat.questionDelegate.retry'),
                onPress: () => {
                  void chat.editInbox(edit.id).then(ok => {
                    if (ok) focusComposerNow();
                  });
                },
              },
            }
          : undefined,
      );
    },
    beforeOlderHistoryCommit: () => beforeOlderHistoryCommitRef?.(),
    canMarkRemoteViewed: () => (props.active?.() ?? true) && lifecycle() === 'active' && desktopWindow.windowFocused(),
    ...(session ? { loadLatestUser: true, beforeInboxDelivery: item => animateInboxDeliveryRef?.(item) } : {}),
    ...(isSwarm && props.swarmOffline ? { swarmOffline: props.swarmOffline } : {}),
  };
  const swarmChat = isSwarm ? createSwarmDesktopChat(props.target, {
    ...chatDeps, sourceOffline: props.sourceOffline, refreshDevices: props.refreshDevices,
  }) : undefined;
  const chat = swarmChat ?? createChat(props.target, chatDeps);
  cleanup(() => { chat.active.set(false); });

  effect(() => {
    if (chat.draftStatus() !== 'error' || !chat.active() || !current()) return;
    const message = untracked(chat.draftError) || t('chat.chatInput.toast.reloadFailed');
    untracked(() => {
      showActionToast(message, 'error', {
        action: {
          label: t('chat.questionDelegate.retry'),
          onPress: () => {
            void chat.retryDraft().catch(() => {});
          },
        },
      });
    });
  });

  const viewActive = () => props.active?.() ?? true;
  // Sync chat.active with viewActive so warm-retained background views pause polling,
  // SSE streams, and shortcut listeners with zero background CPU/network churn.
  effect(() => {
    const isActive = mounted() && viewActive();
    untracked(() => {
      if (chat.active() !== isActive) chat.active.set(isActive);
    });
  });
  const readOnlyPrompt = computed(chat.subagentPromptReadOnly);
  const peerOffline = computed(() => !!swarmChat && !props.swarmOffline?.() && swarmChat.sourceOffline());
  const reconnecting = signal(false);
  const reconnectFailed = signal(false);
  let probing = false;
  async function reconnectSource(manual: boolean) {
    if (probing || !viewActive() || !peerOffline()) return;
    probing = true;
    if (manual) reconnecting.set(true);
    try {
      await props.refreshDevices?.();
      if (!mounted() || !viewActive() || !peerOffline()) return;
      if (!props.sourceOffline?.()) await chat.refreshHistory();
    } finally {
      probing = false;
      if (manual && mounted()) {
        reconnecting.set(false);
        reconnectFailed.set(peerOffline());
      }
    }
  }
  if (isSwarm) effect(() => {
    if (!peerOffline()) { reconnectFailed.set(false); return; }
    if (!viewActive() || !chat.active() || !desktopWindow.windowFocused() || lifecycle() !== 'active') return;
    let delay = 4000;
    let cancelled = false;
    const check = async () => {
      await reconnectSource(false);
      if (!cancelled && peerOffline()) timer = setTimeout(check, delay = Math.min(30000, delay * 2));
    };
    let timer = setTimeout(check, delay);
    cleanup(() => { cancelled = true; clearTimeout(timer); });
  });
  const statusCurrent = createActive(() => current() && chat.active() && viewActive(), false);
  const remoteShells = createRemoteShells(props.target, () => !isSwarm && statusCurrent());
  const goalEnabled = () => session && nativeAppearance.current()?.sessionGoalEnabled === true;
  const statusPopovers = createNativeChatStatusPopovers();

  function estimateInitialColumnWidth(): number | undefined {
    const winW = untracked(() => windowSize().width);
    if (!(winW > 0)) return undefined;
    const sidebarW = untracked(() => (!props.miniChat && desktopState.sidebarOpen() ? desktopState.sidebarWidth() : 0));
    const assistantW = tallHeader() ? ASSISTANT_CATALOG_CLEARANCE_PX : 0;
    const rightW =
      !assistantSurface() && !props.miniChat && untracked(() => desktopState.contextPanelOpen())
        ? untracked(() => desktopState.contextPanelWidth())
        : 0;
    const paneW = Math.max(240, winW - sidebarW - assistantW - rightW);
    return quantizeDesktopChatContentWidth(paneW, untracked(chatLayout), COLUMN_WIDTH_BUCKET_PX);
  }

  const hostScope = computed(() => {
    const conn = app.connection();
    if (!conn) return '';
    const base = `${conn.id}:${conn.authorizationID ?? ''}`;
    if (!props.target.remote) return base;
    return `${base}:remote:${props.target.remote.hubId}:${props.target.remote.hostId}:${props.target.remote.instanceId}`;
  });

  const [ui, setUi] = createStore({
    listRef: null as ListRef | null,
    columnWidth: estimateInitialColumnWidth() as number | undefined,
    viewportWidth: 0,
    viewportHeight: 0,
    pickerOpen: null as 'model' | 'agent' | null,
    goalPanelOpen: false,
    forkStage: null as NativeForkStage | null,
    assistantPreview: null as DesktopAssistantPreviewState | null,
    actionToast: null as DesktopToastMessage | null,
    composerHeight: 0,
    skeletonDelayReady: false,
    listRevealed: Boolean(initialFirstSend),
    historyPrimed: false,
    activityChoices: {} as Record<string, boolean>,
  });
  const initialCatalogModels = (cachedCatalogFor(untracked(hostScope), props.target.directory) ?? []) as DesktopCatalogModel[];
  const initialPrefetchedSession = session ? peekPrefetchedSessionRecord(props.target) : null;
  const initialModelInfo: DesktopModelInfo = (() => {
    if (!initialPrefetchedSession) return { modelLabel: '', agentLabel: 'build' };
    const model = record(initialPrefetchedSession.model);
    const agent = text(initialPrefetchedSession.agent);
    const providerId = text(model.providerID) || text(initialPrefetchedSession.providerID);
    const modelId = text(model.id) || text(model.modelID) || text(initialPrefetchedSession.modelID);
    const variant = text(model.variant) || text(initialPrefetchedSession.variant);
    const usage = record(initialPrefetchedSession.contextUsage ?? initialPrefetchedSession.usage);
    const catalogMatch = initialCatalogModels.find(m => (!providerId || m.providerID === providerId) && m.id === modelId);
    const contextLimit =
      typeof usage.contextLimit === 'number' && usage.contextLimit > 0
        ? usage.contextLimit
        : catalogMatch?.contextLimit ?? 200_000;
    return {
      modelLabel: resolveModelDisplayName(providerId || undefined, modelId || undefined, initialCatalogModels),
      agentLabel: agent || 'build',
      providerId: providerId || undefined,
      modelId: modelId || undefined,
      variant: variant || undefined,
      contextLimit,
    };
  })();
  const [meta, setMeta] = createStore({
    primaryAgents: ['build', 'plan'] as string[],
    catalogModels: initialCatalogModels,
    modelInfo: initialModelInfo,
    sessionRow: (initialPrefetchedSession ?? {}) as Row,
  });

  const permissionAutoAccept = createSessionPermissionAutoAccept({
    sessionID: () => (session ? props.target.id : ''),
    directory: () => props.target.directory,
    active: () => session && !isSwarm && viewActive() && !readOnlyPrompt(),
    agentID: () => meta.modelInfo().agentLabel || undefined,
    sessionRow: () => meta.sessionRow(),
    remote: isSwarm ? undefined : props.target.remote,
  });

  const toastTimer = createTimeout();
  const pickerTimer = createTimeout();
  const composerFocusTimer = createTimeout();
  const skeletonTimer = createTimeout();
  const revealFallbackTimer = createTimeout();
  // Armed only by an explicit cycle, so session meta hydration never reveals the name.
  const agentLabelTimer = createTimeout();

  const contentRevealMotion = createDesktopSessionEntranceMotion({
    animate: props.animateEntrance === true && !initialFirstSend,
    revealed: () => ui.listRevealed(),
    active: viewActive,
    transitionToken: props.transitionToken,
    durationMs: 120,
    offsetY: 6,
  });

  let composerEntryMotion: ReturnType<typeof createMotion> | null = null;
  const ensureComposerEntryMotion = () => {
    if (!composerEntryMotion) composerEntryMotion = createMotion({ initial: { translateY: 0 } });
    return composerEntryMotion;
  };
  const composerEntryAnimating = signal(false);
  let composerCardRef: ViewRef | null = null;
  let composerEntryFrame: number | undefined;
  let pendingComposerOrigin: DesktopTransitionRect | null = null;
  let composerEntrySeq = 0;

  function cancelComposerEntryFrame() {
    if (composerEntryFrame !== undefined) {
      cancelAnimationFrame(composerEntryFrame);
      composerEntryFrame = undefined;
    }
  }

  function runComposerEntryGlideIfPending() {
    const origin = pendingComposerOrigin;
    if (!origin || !composerCardRef || !mounted() || !untracked(viewActive)) return;
    pendingComposerOrigin = null;
    const seq = ++composerEntrySeq;
    const viewport = untracked(windowSize);
    cancelComposerEntryFrame();
    const runMeasure = () => {
      if (seq !== composerEntrySeq || !mounted() || !untracked(viewActive) || !composerCardRef) return;
      void composerCardRef.measure().then(
        measurement => {
          if (seq !== composerEntrySeq || !mounted() || !untracked(viewActive) || untracked(reduceMotion)) return;
          const target = measurementToTransitionRect(measurement);
          const deltaY = planChatComposerEntryGlide({
            origin,
            target,
            viewportHeight: viewport.height,
          });
          if (deltaY >= 0) return;
          const entryMotion = ensureComposerEntryMotion();
          entryMotion.translateY.set(deltaY);
          composerEntryAnimating.set(true);
          void entryMotion
            .play(
              {
                keyframes: [
                  { translateY: deltaY },
                  { translateY: 0 },
                ],
              },
              {
                duration: DESKTOP_NEW_SESSION_CHAT_ENTRY_GLIDE_DURATION_MS,
                easing: DESKTOP_NEW_SESSION_TRANSITION_EASING,
              },
            )
            .catch(() => {})
            .finally(() => {
              if (seq === composerEntrySeq && mounted()) {
                entryMotion.translateY.set(0);
                composerEntryAnimating.set(false);
              }
            });
        },
        () => {},
      );
    };
    if (typeof requestAnimationFrame === 'function') {
      composerEntryFrame = requestAnimationFrame(() => {
        composerEntryFrame = undefined;
        runMeasure();
      });
    } else {
      runMeasure();
    }
  }

  effect(() => {
    const active = viewActive();
    props.transitionToken?.();
    if (!active) {
      untracked(() => {
        composerEntrySeq += 1;
        cancelComposerEntryFrame();
        pendingComposerOrigin = null;
        composerEntryMotion?.stop();
        composerEntryMotion?.translateY.set(0);
        composerEntryAnimating.set(false);
      });
      return;
    }
    if (initialFirstSend || assistantSurface() || contextPanel() || props.miniChat) return;
    untracked(() => {
      if (reduceMotion()) return;
      const origin = consumeDesktopComposerGlideOrigin(effectiveWindowId, windowSize());
      if (!origin) return;
      pendingComposerOrigin = origin;
      runComposerEntryGlideIfPending();
    });
  });

  cleanup(() => {
    composerEntrySeq += 1;
    cancelComposerEntryFrame();
    pendingComposerOrigin = null;
    composerEntryMotion?.stop();
    composerEntryAnimating.set(false);
    composerCardRef = null;
  });

  function showActionToast(
    title: string,
    kind: 'info' | 'success' | 'error' = 'info',
    options?: { action?: DesktopToastAction; durationMs?: number; description?: string },
  ) {
    setUi('actionToast', { title, kind, description: options?.description, ...(options?.action ? { action: options.action } : {}) });
    const ms = options?.durationMs ?? (options?.action ? 6000 : 2400);
    toastTimer.schedule(() => { if (mounted()) setUi('actionToast', null); }, ms);
  }

  const displayModelLabel = computed(() =>
    resolveModelDisplayName(meta.modelInfo().providerId, meta.modelInfo().modelId, meta.catalogModels()),
  );

  let previewAbort: AbortController | null = null;
  function closeAssistantPreview() {
    previewAbort?.abort();
    previewAbort = null;
    const prev = untracked(ui.assistantPreview);
    if (prev) {
      releaseResourceLease(prev.lease);
      setUi('assistantPreview', null);
    }
  }
  function replaceAssistantPreview(next: DesktopAssistantPreviewState) {
    const prev = untracked(ui.assistantPreview);
    if (prev?.lease && prev.lease !== next.lease) releaseResourceLease(prev.lease);
    setUi('assistantPreview', next);
  }
  cleanup(() => {
    previewAbort?.abort();
    previewAbort = null;
    releaseResourceLease(untracked(ui.assistantPreview)?.lease);
  });

  const scopedChatTarget = chat.scopedChatTarget;

  const openSubagentTarget = (target: ChatTarget) => {
    const scoped = scopedChatTarget(target);
    if (props.miniChat) {
      desktopOpenSession(scoped);
      return;
    }
    desktopOpenSubagentTab(scoped);
  };

  const openReferencedSession = async (sessionID: string, directory?: string) => {
    if (!sessionID || !current() || !chat.active()) return;
    const activeLane = lane.lane();
    if (!activeLane?.current()) return;
    const known = remote ? undefined : untracked(app.sessions).find(item => item.id === sessionID);
    let resolvedDir = directory?.trim() || known?.directory || '';
    if (!resolvedDir) {
      try {
        resolvedDir = text(
          record(record(await activeLane.request(`/api/yuri/session-index/session/${encodeURIComponent(sessionID)}`)).session)
            .directory,
        );
      } catch {
        resolvedDir = '';
      }
    }
    if (!current() || !chat.active() || !activeLane.current()) return;
    if (!resolvedDir) {
      showActionToast(t('common.unavailable'), 'error');
      return;
    }
    desktopOpenSession(scopedChatTarget({
      kind: 'session',
      id: sessionID,
      title: known?.title || sessionID,
      directory: resolvedDir,
    }));
  };

  const history = createNativeTranscriptHistory({
    chat,
    target: props.target,
    current,
    operation: lane.lane,
    key: remote
      ? JSON.stringify([epoch(), ...remoteIdentityParts, props.target.directory, props.target.id])
      : `${epoch()}:${props.target.kind}:${props.target.directory}:${props.target.id}`,
    storageKey: encodeURIComponent(
      JSON.stringify([
        app.connection()?.id,
        ...remoteIdentityParts,
        props.target.directory,
        props.target.kind,
        props.target.id,
      ]),
    ),
    onOpenChat: target => {
      try {
        if (current() && chat.active()) desktopOpenSession(scopedChatTarget(target));
      } finally {
        setUi('forkStage', null);
      }
    },
    onForkStage: stage => setUi('forkStage', stage),
  });
  effect(() => {
    if (ui.forkStage() === 'opening' && !viewActive()) setUi('forkStage', null);
  });
  // Row actions offer Fork only when they can open the forked chat; MiniChat does not offer it.
  const rowHistory: typeof history = props.miniChat
    ? { ...history, props: message => ({ ...history.props(message), onOpenChat: undefined as never }) }
    : history;

  const sessionProject = computed(() => {
    if (!session || remote) return undefined;
    const indexed = app.sessions().find(
      entry => entry.id === props.target.id && entry.directory === props.target.directory,
    );
    const liveMetadata = meta.sessionRow().metadata;
    const item = indexed
      ? !indexed.metadata && liveMetadata
        ? { ...indexed, metadata: record(liveMetadata) }
        : indexed
      : {
          ...props.target,
          ...(liveMetadata
            ? { metadata: record(liveMetadata) }
            : initialFirstSend?.workspaceId
              ? { metadata: buildSessionWorkspaceMetadataPatch(initialFirstSend.workspaceId) }
              : {}),
        };
    const projects = app.projects();
    const registry = projects.map(project => ({
      id: project.id,
      normalizedPath: project.path,
      paths: project.paths,
    }));
    const owner = createSessionOwnershipIndex([item], registry, new Map(), false).bySessionId.get(item.id);
    return projects.find(project => project.id === owner?.projectId);
  });
  const workspaceDirectories = computed(() =>
    getWorkspacePaths(props.target.remoteProject?.project ?? sessionProject()),
  );
  const composerGitStatus = signal<{ read: () => DesktopWorkspaceGitStatus } | null>(null);
  const appendWorkspacePromptContext = (
    compiled: CompiledSubmission,
    workspaceContext: string | undefined,
  ): CompiledSubmission => {
    if (!workspaceContext || compiled.text.endsWith(workspaceContext)) return compiled;
    return { ...compiled, text: [compiled.text, workspaceContext].filter(Boolean).join('\n\n') };
  };
  const resolveFirstTurnWorkspaceContext = (): string | undefined => {
    if (!session) return undefined;
    const project = props.target.remoteProject?.project ?? sessionProject();
    if (!project) return undefined;
    return (
      buildWorkspacePromptContext(
        { ...project, label: project.label ?? project.name },
        props.target.directory,
      ) ?? undefined
    );
  };

  const turnModelName = createNativeTurnModelNames(
    () => !remote && current() && chat.active(),
    props.target.directory,
    cachedCatalogProvidersFor(untracked(hostScope), props.target.directory) ?? [],
    {
      peek: () => cachedCatalogProvidersFor(untracked(hostScope), props.target.directory) ?? [],
      remember: body => {
        const scopeKey = untracked(hostScope);
        if (scopeKey) cacheDesktopCatalog(scopeKey, props.target.directory, body);
      },
    },
  );

  function turnHeader(row: NativeBodyRow) {
    const info = meta.modelInfo();
    const chosen = { providerId: info.providerId, modelId: info.modelId };
    return nativeTurnHeaderMessage(row, {
      active: row.isLastTurn && (chat.busy() || row.turn?.completionDisposition === 'active'),
      composer: chosen,
      session: chosen,
      agent: info.agentLabel || undefined,
    });
  }

  // Real NSH transcript row grouping + virtualized list projection.
  // Align local windowing to an authored-user turn boundary so we never slice a turn in half.
  // Start with the latest 3 turns (6 messages) so cold opens fill a typical desktop viewport
  // without triggering post-reveal autofill bursts; short-turn viewports still auto-fill gently.
  const INITIAL_TAIL_MESSAGES = 6;
  const VIEWPORT_AUTOFILL_STEP = 6;
  const TAIL_WINDOW_STEP = 24;
  const MAX_VIEWPORT_AUTOFILL_STEPS = 3;
  const scrollSnapshotKey = JSON.stringify([
    desktopWindow.windowId,
    untracked(() => app.connection()?.id ?? 'local'),
    ...remoteIdentityParts,
    props.target.kind,
    props.target.directory,
    props.target.id,
  ]);
  const pendingFocusForThisSession = untracked(() => {
    const pending = desktopState.pendingFocusMessage();
    return Boolean(pending && pending.sessionId === props.target.id);
  });
  const savedScrollSnapshot = pendingFocusForThisSession
    ? undefined
    : desktopScrollSnapshots.get(scrollSnapshotKey);
  const restoreDetachedSnapshot =
    savedScrollSnapshot && !savedScrollSnapshot.following ? savedScrollSnapshot : null;
  const visibleTailCount = signal(
    restoreDetachedSnapshot?.visibleTailCount
      ? Math.max(INITIAL_TAIL_MESSAGES, restoreDetachedSnapshot.visibleTailCount)
      : INITIAL_TAIL_MESSAGES,
  );
  const expandingLocalPrefix = signal(false);
  const projectHistoryRows = createNativeHistoryRows(
    !session ? props.target.id : undefined,
    session ? props.target.directory : undefined,
  );
  const submittedComposer = signal<{ id?: string; revision: number; text: string } | null>(null);
  const sendDispatch = signal<{ message: Message; draftRevision?: number; attachments: readonly Attachment[]; quotes?: readonly string[] } | null>(null);
  clearAdmittedDispatchQuotesRef = admitted => {
    const active = untracked(sendDispatch);
    if (!active?.quotes?.length || admitted.length === 0) return;
    const admittedSet = new Set(admitted);
    const remaining = active.quotes.filter(q => !admittedSet.has(q));
    if (remaining.length !== active.quotes.length) {
      sendDispatch.set({ ...active, quotes: remaining.length > 0 ? remaining : undefined });
    }
  };
  const heldQueueSource = signal<{ item: Row; index: number } | null>(null);
  const queueFlightSources = new Map<string, { view: ViewRef; list: () => ViewRef | null }>();
  let composerAttachmentStrip: ViewRef | null = null;
  let composerQuoteStrip: ViewRef | null = null;
  let dispatchTimeout: ReturnType<typeof setTimeout> | undefined;
  let listViewportHeight = 0;
  let listContentHeight: number | undefined;

  const clearDispatch = () => {
    clearTimeout(dispatchTimeout);
    batch(() => {
      submittedComposer.set(null);
      sendDispatch.set(null);
    });
  };
  const keepDispatchUntilEcho = () => {
    clearTimeout(dispatchTimeout);
    dispatchTimeout = setTimeout(clearDispatch, 3500);
  };
  const bindQueueFlightSource = (id: string, view: ViewRef | null, listView: () => ViewRef | null) => {
    if (view) queueFlightSources.set(id, { view, list: listView });
    else queueFlightSources.delete(id);
  };

  function outgoingMessage(
    messageID: string,
    body: string,
    files: Array<{ uri: string; name?: string } | ContactAttachmentDescriptor>,
    sourceAttachments: readonly Attachment[],
    meta?: { createdAt?: number; model?: { providerID: string; id: string; variant?: string }; agent?: string },
  ) {
    const createdAt = meta?.createdAt ?? Date.now();
    return messageFrom({
      messageID,
      role: 'user',
      createdAt,
      time: { created: createdAt },
      ...(meta?.model ? { model: meta.model } : {}),
      ...(meta?.agent ? { agent: meta.agent } : {}),
      parts: [
        ...(assistantSurface() || body.trim() ? [{ type: 'text', text: body }] : []),
        ...files.map(f =>
          'attachmentID' in f
            ? f
            : {
                ...f,
                type: 'file',
                filename: f.name,
                mime: sourceAttachments.find(i => i.kind !== 'contact' && (i.uri === f.uri || i.name === f.name))?.mime,
              },
        ),
      ],
    });
  }

  if (initialFirstSend && !initialFirstSend.isCommand) {
    const previewBody = messageWithComposerQuotes(
      initialFirstSend.quotes,
      deliverAttachmentCitations(initialFirstSend.text, [...initialFirstSend.files]),
    );
    const previewFiles = initialFirstSend.files.map(f =>
      f.kind === 'contact' ? f : { uri: f.uri, ...(f.name ? { name: f.name } : {}) },
    );
    const previewMessage = outgoingMessage(
      initialFirstSend.messageID,
      previewBody,
      previewFiles,
      initialFirstSend.files,
      {
        createdAt: initialFirstSend.createdAt,
        model: initialFirstSend.model,
        agent: initialFirstSend.agent,
      },
    );
    if (previewMessage) {
      sendDispatch.set({
        message: previewMessage,
        attachments: initialFirstSend.files,
      });
    }
  }

  const visibleMessages = computed(() => chat.presentedMessages?.() ?? chat.visibleMessages?.() ?? chat.messages());
  const failedSend = computed(() => {
    if (chat.sending() || firstSendPending()) return null;
    const pending = chat.pendingSend();
    return !pending ||
      pending.command ||
      pending.inputMode === 'shell' ||
      (session && pending.delivery !== 'steer') ||
      visibleMessages().some(r => r.id === pending.id)
      ? null
      : pending;
  });
  const failedMessageID = () => {
    const id = failedSend()?.id;
    return id && sendDispatch()?.message.id === id ? id : undefined;
  };
  const optimisticMessage = computed(() => {
    const m = sendDispatch()?.message;
    return m && !visibleMessages().some(r => r.id === m.id) ? m : undefined;
  });
  const rawMessages = computed(() => {
    const rows = visibleMessages();
    const pending = optimisticMessage();
    if (!pending) return rows;
    const reply = rows.findIndex(r => r.projectionInfo?.parentID === pending.id);
    return reply < 0 ? [...rows, pending] : [...rows.slice(0, reply), pending, ...rows.slice(reply)];
  });
  const displayingSubmittedDraft = () =>
    (submittedComposer()?.revision ?? sendDispatch()?.draftRevision) === chat.draftRevision();
  const displayedDraft = () => (displayingSubmittedDraft() ? '' : chat.draft());
  const setComposerText = (value: string) => {
    if (!props.miniChat && !contextPanel()) desktopClearSidebarEnterRename(effectiveWindowId);
    const replaces = displayingSubmittedDraft();
    batch(() => {
      submittedComposer.set(null);
      if (replaces) chat.setDraftText('');
      chat.setDraftText(value);
    });
  };
  const displayedAttachments = computed(() => {
    const attachments = chat.attachments();
    const submitted = chat.pendingInboxAdmission()?.payload.files ?? sendDispatch()?.attachments;
    return submitted?.length ? attachments.filter(f => !submitted.some(s => sameAttachment(s, f))) : attachments;
  });
  const displayedQuotes = computed(() => {
    const quotes = conversationQuotes();
    const submitted = chat.pendingInboxAdmission()?.quotes ?? sendDispatch()?.quotes;
    if (!submitted?.length || quotes.length === 0) return quotes;
    if (quotes.length === submitted.length && quotes.every((q, i) => q === submitted[i])) {
      return EMPTY_COMPOSER_QUOTES;
    }
    const submittedSet = new Set(submitted);
    const remaining = quotes.filter(q => !submittedSet.has(q));
    return remaining.length === quotes.length ? quotes : remaining;
  });
  const windowedStartIndex = computed(() =>
    resolveDesktopWindowedStartIndex(rawMessages(), visibleTailCount(), session),
  );
  const hasLocalPrefix = computed(() => windowedStartIndex() > 0);
  const canLoadOlder = computed(() => hasLocalPrefix() || chat.more());
  const loadingOlder = computed(() => expandingLocalPrefix() || chat.olderLoading());
  const windowedMessages = computed(() => {
    const all = rawMessages();
    const start = windowedStartIndex();
    return start > 0 ? all.slice(start) : all;
  });
  let priorContactTail: string | undefined,
    enteringContactRows = new Set<string>(),
    priorSessionTail: string | undefined,
    enteringSessionReply: string | undefined,
    enteringSessionReplyKey: string | undefined;
  const bodyRows = computed(() => {
    const rows = projectHistoryRows(
      windowedMessages(),
      workspaceDirectories(),
      nativeAppearance.current()?.showTurnChangedFiles !== false,
    );
    const tail = rows.at(-1);
    if (assistantSurface()) {
      if (tail?.key !== priorContactTail) {
        const prev = priorContactTail ? rows.findIndex(r => r.key === priorContactTail) : -1;
        enteringContactRows = new Set(
          prev >= 0 && prev < rows.length - 1
            ? rows.slice(prev + 1).filter(r => r.head.role === 'assistant').map(r => r.key)
            : [],
        );
        priorContactTail = tail?.key;
      }
    } else if (tail?.key !== priorSessionTail) {
      const nextEntering =
        tail &&
        (tail.head.role === 'user' || (tail.head.role === 'assistant' && !isEmptyInitialAssistantRow(tail))) &&
        rows.length >= 2 &&
        rows.at(-2)?.key === priorSessionTail
          ? tail.key
          : undefined;
      enteringSessionReply = nextEntering;
      enteringSessionReplyKey = nextEntering;
      priorSessionTail = tail?.key;
    }
    return rows;
  });
  const noBodyRows: readonly NativeBodyRow[] = [];
  const coldOpeningRows = computed(() =>
    session && !sendDispatch() && !chat.historyDisplayable() && chat.initialHistoryPending() ? noBodyRows : bodyRows(),
  );
  const openingHistory = computed(() => {
    if (sendDispatch() || (chat.messageReadError() && !chat.loading())) return false;
    if (session) {
      if (chat.historyDisplayable()) return false;
      if (chat.initialHistoryPending()) return true;
      return !chat.messagesResolved() && bodyRows().length === 0;
    }
    if (chat.historySeedShown() || bodyRows().length > 0) return false;
    return !chat.messagesResolved();
  });
  const coldHistoryError = computed(
    () =>
      !openingHistory() &&
      !chat.loading() &&
      !chat.historySeedShown() &&
      coldOpeningRows().length === 0 &&
      !chat.messagesResolved() &&
      !!chat.messageReadError(),
  );
  const historyList = createNativeHistoryList(coldOpeningRows);
  const emptyOffline = computed(() => peerOffline() && coldHistoryError());
  const latestRowKey = computed(() => coldOpeningRows().at(-1)?.key);
  const latestIsReply = computed(() => coldOpeningRows().at(-1)?.head.role === 'assistant');
  const replyTrackStart = computed(() => replyMotionTrackStart(coldOpeningRows()));

  const promptNavigatorViewabilityConfig = Object.freeze({ itemVisibleThreshold: 0.01 });
  const visibleRowKeys = signal<ReadonlySet<string>>(new Set());
  const promptNavigatorAvailable = computed(
    () => session && !assistantSurface() && !props.miniChat && !contextPanel() && desktopState.promptNavigatorEnabled(),
  );
  const promptNavigatorModel = computed(() =>
    promptNavigatorAvailable()
      ? buildDesktopPromptNavigatorModel(windowedMessages(), coldOpeningRows(), remote ? undefined : app.sessions())
      : EMPTY_PROMPT_NAVIGATOR_MODEL,
  );
  const visiblePromptTurnIds = computed((previous: ReadonlySet<string> | undefined): ReadonlySet<string> => {
    const model = promptNavigatorModel();
    const rowKeys = visibleRowKeys();
    if (model.entries.length === 0 || rowKeys.size === 0) {
      return previous && previous.size === 0 ? previous : new Set<string>();
    }
    const next = new Set<string>();
    for (const key of rowKeys) {
      const turnId = model.rowKeyToTurnId.get(key);
      if (turnId) next.add(turnId);
    }
    if (previous && previous.size === next.size) {
      let same = true;
      for (const id of next) {
        if (!previous.has(id)) { same = false; break; }
      }
      if (same) return previous;
    }
    return next;
  });
  // Defer secondary peripheral rails (PromptNavigator + WorkStatus inline body) by one animation frame
  // after listRevealed so they never contend with Frame 0 of the transcript reveal transition.
  const postRevealReady = signal(Boolean(initialFirstSend));
  let postRevealRaf: number | undefined;
  effect(() => {
    if (!ui.listRevealed() || untracked(postRevealReady)) return;
    if (untracked(reduceMotion) || typeof requestAnimationFrame !== 'function') {
      postRevealReady.set(true);
      return;
    }
    if (postRevealRaf !== undefined) return;
    postRevealRaf = requestAnimationFrame(() => {
      postRevealRaf = undefined;
      if (mounted()) postRevealReady.set(true);
    });
  });
  cleanup(() => {
    if (postRevealRaf !== undefined) {
      cancelAnimationFrame(postRevealRaf);
      postRevealRaf = undefined;
    }
  });
  const showPromptNavigator = computed(
    () =>
      promptNavigatorAvailable() &&
      !openingHistory() &&
      !coldHistoryError() &&
      postRevealReady() &&
      promptNavigatorModel().entries.length >= 2,
  );
  const sessionGallery = createSessionMediaGallery({
    target: () => props.target,
    rows: bodyRows,
    scope: () => lane.lane()?.scope,
    current: statusCurrent,
  });

  let loadOlderMessagesRef: ((automatic?: boolean) => Promise<void>) | null = null;
  let isTranscriptFindProgrammaticScroll: () => boolean = () => false;
  const scroll = createDesktopScrollController({
    listRef: ui.listRef,
    keys: historyList.keys,
    indexOf: historyList.indexOf,
    initialSnapshot: restoreDetachedSnapshot,
    canAutoPin: () => untracked(viewActive) && untracked(ui.listRevealed),
    canLoadOlderHistory: () =>
      !untracked(openingHistory) &&
      untracked(ui.listRevealed) &&
      untracked(canLoadOlder) &&
      !untracked(chat.historyError) &&
      !untracked(isTranscriptFindProgrammaticScroll),
    isLoadingOlderHistory: () => untracked(loadingOlder),
    onNeedOlderHistory: () => {
      void loadOlderMessagesRef?.(true);
    },
  });
  const activePromptTurnId = computed(() =>
    resolveActivePromptTurnId(promptNavigatorModel().entries, visiblePromptTurnIds(), scroll.following()),
  );
  function handlePromptNavigatorSelect(turnId: string) {
    const list = untracked(ui.listRef);
    if (!list) return;
    const entry = untracked(promptNavigatorModel).entryByTurnId.get(turnId);
    const rows = untracked(coldOpeningRows);
    let idx = entry ? historyList.indexOf(entry.rowKey) : undefined;
    if (idx === undefined || idx < 0) {
      idx = rows.findIndex(r => r.head.id === turnId || r.turn?.turnId === turnId || r.messages.some(m => m.id === turnId));
    }
    if (idx === undefined || idx < 0) return;
    if (untracked(sendFlight.pending)) sendFlight.cancel();
    speechFollow.pause();
    scroll.following.set(false);
    list.scrollToIndex({
      index: idx,
      viewPosition: 0,
      viewOffset: DESKTOP_GEOMETRY.headerHeight + 16,
      animated: !reduceMotion(),
    });
  }
  effect(() => {
    if (!showPromptNavigator() && viewActive() && untracked(desktopState.promptNavigatorPanelOpen)) {
      desktopSetPromptNavigatorPanelOpen(false);
    }
  });
  effect(() => {
    if (!viewActive()) return;
    const width = ui.viewportWidth();
    if (!(width > 0)) return;
    const layout = chatLayout();
    const maxContent = Math.max(0, layout.maxWidth - layout.paddingInline * 2);
    const prev = untracked(ui.columnWidth);
    if (prev === undefined) {
      untracked(() => setUi('columnWidth', resolveDesktopChatContentWidth(width, layout)));
      return;
    }
    const quantized = quantizeDesktopChatContentWidth(width, layout, COLUMN_WIDTH_BUCKET_PX);
    if (Math.abs(quantized - prev) >= COLUMN_WIDTH_BUCKET_PX || (quantized === maxContent && prev !== maxContent)) {
      untracked(() => {
        setUi('columnWidth', quantized);
        if (scroll.following() && ui.listRevealed()) scroll.pinImmediately();
      });
    }
  });
  beforeOlderHistoryCommitRef = async () => {
    const release = await scroll.holdReadingPosition();
    const prevAll = untracked(rawMessages);
    const prevStart = untracked(windowedStartIndex);
    const prevHeadId = prevAll[prevStart]?.id;
    return () => {
      if (mounted() && prevHeadId && untracked(chat.historyDisplayable)) {
        const nextAll = untracked(rawMessages);
        const prevHeadInNext = nextAll.findIndex(m => m.id === prevHeadId);
        if (prevHeadInNext > 0 && untracked(windowedStartIndex) >= prevHeadInNext) {
          visibleTailCount.set(
            expandDesktopWindowedTailCount(
              nextAll,
              prevHeadInNext,
              untracked(visibleTailCount),
              TAIL_WINDOW_STEP,
              session,
            ),
          );
        }
      }
      release();
    };
  };
  let restoredInitialSnapshot = false;
  const persistScrollSnapshot = () => {
    if (!untracked(ui.listRevealed) && !restoredInitialSnapshot) return;
    const snapshot = scroll.captureSnapshot({ visibleTailCount: untracked(visibleTailCount) });
    if (snapshot) desktopScrollSnapshots.set(scrollSnapshotKey, snapshot);
  };
  cleanup(() => {
    persistScrollSnapshot();
    scroll.dispose();
  });

  async function loadOlderMessages(automatic = false, step = TAIL_WINDOW_STEP) {
    if (untracked(hasLocalPrefix)) {
      if (untracked(expandingLocalPrefix)) return;
      expandingLocalPrefix.set(true);
      try {
        const release = await scroll.holdReadingPosition();
        try {
          if (mounted()) {
            const all = untracked(rawMessages);
            const start = untracked(windowedStartIndex);
            visibleTailCount.set(
              expandDesktopWindowedTailCount(
                all,
                start,
                untracked(visibleTailCount),
                step,
                session,
              ),
            );
          }
        } finally {
          release();
        }
      } finally {
        expandingLocalPrefix.set(false);
      }
      return;
    }
    if (chat.more() && !chat.olderLoading()) {
      await chat.loadOlder(automatic);
    }
  }
  loadOlderMessagesRef = loadOlderMessages;

  // On tall PC monitors, a single short turn can fit below viewport height even though
  // older history exists (preventing upward scroll). Automatically fill up to 3 pages
  // until content overflows the viewport or history completes.
  let viewportAutofillSteps = 0;
  effect(() => {
    if (!viewActive()) return;
    const metrics = scroll.viewportMetrics();
    const revealed = ui.listRevealed();
    const opening = openingHistory();
    const more = canLoadOlder();
    const busy = loadingOlder();
    const err = chat.historyError();
    if (!metrics || !revealed || opening || !more || busy || err) return;
    if (viewportAutofillSteps >= MAX_VIEWPORT_AUTOFILL_STEPS) return;
    if (metrics.viewportHeight > 0 && metrics.contentHeight <= metrics.viewportHeight + 80) {
      viewportAutofillSteps += 1;
      untracked(() => { void loadOlderMessages(true, VIEWPORT_AUTOFILL_STEP); });
    }
  });

  let composerInputRef: InputRef | null = null;
  const composerInputReady = signal(false);
  let composerInputBoxRef: ViewRef | null = null;
  let composerSelectionNonEmpty = false;
  let composerSelection: PasteSelectionRange | undefined;
  let sessionEditorHeight: number | undefined;
  let assistantEditorHeight: number | undefined;

  const speechScopeKey = () =>
    JSON.stringify([app.connection()?.id, props.target.kind, props.target.directory, props.target.id, ...remoteIdentityParts]);
  const revealPlayingMessage = (id: string) => {
    desktopOpenMainTab('chat');
    if (props.target.kind === 'session') {
      desktopOpenSession(props.target);
    }
    const all = untracked(rawMessages);
    const rawIdx = all.findIndex(m => m.id === id);
    if (rawIdx >= 0 && all.length - rawIdx > untracked(visibleTailCount)) {
      visibleTailCount.set(all.length - rawIdx + 8);
    }
    const row = coldOpeningRows().find(entry => entry.messages.some(message => message.id === id));
    const idx = row ? historyList.indexOf(row.key) : historyList.keys().findIndex(k => k.includes(id));
    if (idx !== undefined && idx >= 0) {
      scroll.following.set(false);
      ui.listRef()?.scrollToIndex({ index: idx, animated: true, viewPosition: 0.5 });
    }
  };
  const speech = bindGlobalSpeechSurface({
    current: () => current(),
    remote: isSwarm ? undefined : props.target.remote, scopeKey: speechScopeKey,
    operation: lane.lane,
    title: () => (props.target.kind === 'session' ? chat.title().trim() || 'Yuri' : props.target.id || 'Yuri'),
    subtitle: () => 'Yuri',
    onReveal: revealPlayingMessage,
    onError: key => {
      if (key === 'chat.messageBody.tts.notConfigured') {
        showActionToast(t(key), 'error', {
          action: {
            label: t('settings.providers.noModel.configure'),
            onPress: () => desktopOpenSettings({ page: 'voice', target: 'voice.voiceProvider' }),
          },
        });
      } else if (key === 'chat.messageBody.tts.failed') {
        showActionToast(t(key), 'error');
      }
    },
  });

  if (!props.miniChat) {
    const desktopAnchor = claimDesktopComposerAnchor(effectiveWindowId);
    effect(() => {
      const active = viewActive() && chat.active();
      desktopAnchor.update(ui.composerHeight(), workStatusReserve(), active);
    });
    cleanup(() => desktopAnchor.release());
  }

  const speechFollow = createNativeSpeechFollow({
    speech,
    viewport: ui.listRef,
    current: () => current() && chat.active(),
    owns: () => true,
    bottomInset: ui.composerHeight,
    reveal: id => {
      const all = untracked(rawMessages);
      const rawIdx = all.findIndex(m => m.id === id);
      if (rawIdx >= 0 && all.length - rawIdx > untracked(visibleTailCount)) {
        visibleTailCount.set(all.length - rawIdx + 8);
      }
      const row = coldOpeningRows().find(entry => entry.messages.some(message => message.id === id));
      const idx = row ? historyList.indexOf(row.key) : historyList.keys().findIndex(k => k.includes(id));
      if (idx !== undefined && idx >= 0) {
        scroll.following.set(false);
        ui.listRef()?.scrollToIndex({ index: idx, animated: false, viewPosition: 0.5 });
      }
    },
  });
  cleanup(getGlobalSpeech().registerFollowResume(speechScopeKey, speechFollow.resume, () => viewActive() && chat.active()));

  // History focus reveal (global content-search jump to exact messageID across paginated turns).
  const focusScope = () =>
    JSON.stringify([
      app.connection()?.id,
      epoch(),
      props.target.kind,
      props.target.directory,
      props.target.id,
      chat.historyGeneration(),
    ]);
  const messageFocus = createNativeHistoryFocus({
    current: () => current() && chat.messagesResolved(),
    scope: focusScope,
    hasMessage: id =>
      rawMessages().some(m => m.id === id) ||
      coldOpeningRows().some(r => r.messages.some(m => m.id === id)),
    isHidden: id => {
      const boundary = chat.revert()?.messageID;
      if (!boundary) return false;
      const msgs = chat.messages();
      const cut = msgs.findIndex(m => m.id === boundary);
      return cut >= 0 && msgs.findIndex(m => m.id === id) >= cut;
    },
    more: canLoadOlder,
    olderLoading: loadingOlder,
    historyError: chat.historyError,
    loadOlder: () => loadOlderMessages(false),
    reveal: id => {
      const list = ui.listRef();
      if (!list) return false;
      const all = untracked(rawMessages);
      const rawIdx = all.findIndex(m => m.id === id);
      if (rawIdx >= 0 && all.length - rawIdx > untracked(visibleTailCount)) {
        visibleTailCount.set(all.length - rawIdx + 8);
      }
      const row = coldOpeningRows().find(entry => entry.messages.some(message => message.id === id));
      const idx = row ? historyList.indexOf(row.key) : historyList.keys().findIndex(k => k.includes(id));
      if (idx === undefined || idx < 0) return false;
      scroll.following.set(false);
      list.scrollToIndex({ index: idx, animated: false, viewPosition: 0.5 });
      return true;
    },
  });
  let lastFocusNonce = 0;
  effect(() => {
    if (!viewActive()) return;
    const pending = desktopState.pendingFocusMessage();
    focusScope();
    if (
      !pending ||
      pending.sessionId !== props.target.id ||
      pending.nonce === lastFocusNonce ||
      !current() ||
      !chat.messagesResolved() ||
      !ui.listRef() ||
      chat.historyRepairPending()
    ) {
      return;
    }
    bodyRows();
    lastFocusNonce = pending.nonce;
    const targetNonce = pending.nonce;
    const targetMessageID = pending.messageID;
    untracked(() => {
      void messageFocus.focus(targetMessageID).then(state => {
        desktopClearPendingFocusMessage(targetNonce);
        if (state.status === 'not-found') {
          showActionToast(t('chat.history.focusMissing'), 'info');
        } else if (state.status === 'hidden') {
          showActionToast(t('chat.history.focusHidden'), 'info');
        } else if (state.status === 'error') {
          showActionToast(t('commandPalette.error.messages'), 'error');
        }
      });
    });
  });
  lane.onRetire(() => {
    messageFocus.cancel();
  });
  cleanup(() => {
    messageFocus.cancel();
  });

  const hasComposerContent = () => !!displayedDraft().trim() || !!displayedAttachments().length || (!composer.isShellMode() && !!displayedQuotes().length);
  const dictation = createDesktopDictation({
    remote: () => (isSwarm ? undefined : props.target.remote),
    getText: () => displayedDraft(),
    setText: next => setComposerText(next),
    scope: () => lane.lane()?.scope,
    disabled: () => readOnlyPrompt(),
    hasSelection: () => composerSelectionNonEmpty,
    getInputBoxRef: () => composerInputBoxRef,
    // MiniChat is its own window: main-window dialogs never cover it.
    surfaceActive: () => current() && chat.active() && (props.miniChat || (!desktopState.settingsOpen() && !desktopState.commandPaletteOpen())),
    onBeforeStart: () => {
      void speech.stop('lifecycle').catch(() => {});
    },
    onSubmit: () => handleSubmit(),
    onError: (msg, meta) => {
      if (meta?.needsConfig) {
        showActionToast(msg, 'error', {
          action: {
            label: t('settings.providers.noModel.configure'),
            onPress: () => desktopOpenSettings({ page: 'voice', target: 'voice.sttProvider' }),
          },
        });
      } else {
        showActionToast(msg, 'error');
      }
    },
    onRecordingChange: active => {
      if (active) void autoRead.beginRecognition().catch(() => {});
      else autoRead.endRecognition();
    },
    blurInput: () => composerInputRef?.blur(),
    focusInput: () => {
      composerInputRef?.focus();
      const len = untracked(displayedDraft).length;
      composerInputRef?.setSelection(len, len);
    },
  });
  const asrSupported = () => dictation.enabled();

  const autoReadScope = () =>
    JSON.stringify([
      app.connection()?.id,
      epoch(),
      ...remoteIdentityParts,
      props.target.kind,
      props.target.directory,
      props.target.id,
      chat.historyGeneration(),
    ]);
  const autoRead = createNativeAutoRead({
    speech,
    snapshot: () => ({
      scope: autoReadScope(),
      sessionID: props.target.id,
      active: session && current() && chat.active(),
      resolved: chat.messagesResolved() && !chat.historyRepairPending(),
      recognizing: dictation.recording(),
      messages: chat.visibleMessages(),
    }),
    onError: key => showActionToast(t(key), 'error'),
  });

  // Composer popovers are exclusive with every other transient surface of this chat.
  effect(() => {
    if (
      !viewActive() ||
      !chat.active() ||
      readOnlyPrompt() ||
      ui.pickerOpen() !== null ||
      ui.goalPanelOpen() ||
      desktopHasOpenModal() ||
      desktopState.sessionSwitcherOpen()
    ) {
      untracked(statusPopovers.close);
    }
  });

  lane.onRetire(() => {
    statusPopovers.close();
    setUi('forkStage', null);
    setUi('goalPanelOpen', false);
    closeAssistantPreview();
    dictation.cancel();
  });

  effect(() => {
    if (!goalEnabled() || readOnlyPrompt()) {
      setUi('goalPanelOpen', false);
      chat.goal.controller.setArmed(false);
      return;
    }
    if (statusCurrent()) return chat.goal.observe();
  });

  // Background reads and stream retries share chat.error(). Only surface it after a failed action.
  function showChatActionFailure() {
    const raw = chat.error();
    if (!raw || !viewActive() || raw === chat.executionError()) return;
    if (
      raw === t('chat.chatInput.toast.queueOperationFailed') ||
      raw === t('chat.chatInput.toast.queueOperationStatusUnknown')
    ) return;
    const notice = resolveNativeChatErrorNotice(raw, t);
    if (notice) showActionToast(notice, 'error', { description: feedbackDiagnosticCode(raw) });
  }

  const executionErrorNotice = createExecutionErrorNoticeTracker(t);
  effect(() => {
    const notice = executionErrorNotice.consume(
      chat.executionError(),
      () => !coldHistoryError() && viewActive(),
    );
    if (notice) untracked(() => showActionToast(notice, 'error'));
  });

  effect(() => {
    if (!viewActive()) {
      skeletonTimer.clear();
      return;
    }
    const waiting = openingHistory() && coldOpeningRows().length === 0;
    skeletonTimer.clear();
    if (!waiting) {
      untracked(() => setUi('skeletonDelayReady', false));
      return;
    }
    skeletonTimer.schedule(() => {
      if (mounted() && untracked(openingHistory)) setUi('skeletonDelayReady', true);
    }, SKELETON_DELAY_MS);
  });

  // Stage List reveal at opacity 0 until first layout/frame settles at the bottom so Frame 0 never flashes top-of-list.
  let revealRaf: number | undefined;
  function clearRevealTimers() {
    if (revealRaf !== undefined) {
      cancelAnimationFrame(revealRaf);
      revealRaf = undefined;
    }
    revealFallbackTimer.clear();
  }
  cleanup(clearRevealTimers);

  function scheduleListReveal() {
    if (untracked(ui.listRevealed) || untracked(openingHistory)) return;
    if (untracked(coldOpeningRows).length === 0) {
      clearRevealTimers();
      setUi('listRevealed', true);
      return;
    }
    if (revealRaf !== undefined || untracked(revealFallbackTimer.active)) return;
    const applyInitialPosition = () => {
      if (restoreDetachedSnapshot && !scroll.hasUserInteracted()) {
        if (scroll.restoreSnapshot(restoreDetachedSnapshot)) {
          restoredInitialSnapshot = true;
        }
      } else if (untracked(scroll.following)) {
        scroll.pinImmediately();
      }
    };
    applyInitialPosition();
    const finish = () => {
      clearRevealTimers();
      if (!mounted() || untracked(ui.listRevealed)) return;
      applyInitialPosition();
      setUi('listRevealed', true);
    };
    if (typeof requestAnimationFrame === 'function') {
      revealRaf = requestAnimationFrame(() => {
        revealRaf = undefined;
        finish();
      });
    }
    revealFallbackTimer.schedule(finish, REVEAL_FALLBACK_MS);
  }

  effect(() => {
    if (!viewActive()) return;
    const opening = openingHistory();
    const rowCount = coldOpeningRows().length;
    const ref = ui.listRef();
    untracked(() => {
      if (opening) return;
      if (rowCount === 0) {
        clearRevealTimers();
        setUi('listRevealed', true);
        return;
      }
      if (ref || !ui.listRevealed()) scheduleListReveal();
    });
  });

  const isStreaming = computed(
    () => chat.busy() || chat.sending() || (chat.streamingMessageIDs?.().size ?? 0) > 0,
  );

  // Idle historical sessions never stream or grow rows until the user sends or a live turn starts.
  // Deferring reply-motion registration until live activity engages avoids 20+ native AnimatedValues
  // and per-row onLayout subscriptions on every cold historical session switch.
  const replyMotionEngaged = signal(!session || untracked(isStreaming));

  const replyMotion = createSessionReplyMotion(
    () => replyMotionEngaged() && scroll.following() && ui.listRevealed() && statusCurrent() && lifecycle() !== 'background',
    historyList.indexOf,
    // Short transcripts grow without emitting scroll events. Measure their actual
    // free space so only the portion crossing the bottom moves existing messages.
    () => listContentHeight !== undefined && listViewportHeight > 0
      ? { contentHeight: listContentHeight, viewportHeight: listViewportHeight }
      : scroll.viewport(),
    () => replyMotionEngaged() && mounted() && ui.listRevealed() && lifecycle() !== 'background',
  );

  const readTranscriptMetrics = (): TranscriptViewport | null =>
    scroll.viewport() ??
    (listViewportHeight > 0
      ? { contentHeight: ui.composerHeight() + 64, viewportHeight: listViewportHeight }
      : null);

  const sendFlight = createNativeSendFlight(
    assistantSurface(),
    ui.composerHeight,
    assistantSurface() ? undefined : { observe: (id, listener) => replyMotion.observe(id, listener) },
    readTranscriptMetrics,
    () => 0,
    desktopState.zoomFactor,
  );

  let wasSendFlightPending = false;
  effect(() => {
    const activeFlight = Boolean(sendFlight.pending());
    if (!untracked(replyMotionEngaged) && (isStreaming() || activeFlight)) {
      replyMotionEngaged.set(true);
    }
    if (wasSendFlightPending && !activeFlight && untracked(viewActive) && untracked(ui.listRevealed)) {
      untracked(() => scroll.reconcileBottom());
    }
    wasSendFlightPending = activeFlight;
  });
  const submittedText = () =>
    sendFlight.composerSnapshot(chat.draft(), displayingSubmittedDraft(), submittedComposer());
  const userSendState = (id: string): 'sending' | 'failed' | undefined =>
    optimisticMessage()?.id !== id
      ? undefined
      : failedMessageID() === id
        ? 'failed'
        : (chat.sending() || firstSendPending()) && !sendFlight.hidden(id)
          ? 'sending'
          : undefined;

  function animateInboxDelivery(item: Row) {
    const id = text(item.id);
    const source = queueFlightSources.get(id);
    const listView = source?.list();
    if (
      !source ||
      !listView ||
      reduceMotion() ||
      !current() ||
      !scroll.following() ||
      sendFlight.pending() ||
      sendDispatch()?.message.id === id
    ) {
      return;
    }
    const hold = { item, index: chat.inbox().indexOf(item) };
    heldQueueSource.set(hold);
    const measurement = new Promise<void>(resolve => {
      requestAnimationFrame(() => resolve());
    })
      .then(async () => {
        if (heldQueueSource() !== hold) return null;
        const visible = queueFlightSources.get(id);
        const [row, viewport] = await Promise.all([visible?.view.measure(), visible?.list()?.measure()]);
        if (!row || !viewport) return null;
        const top = (row.pagePosition.y - viewport.pagePosition.y) / desktopState.zoomFactor();
        return top >= -0.5 && top + row.bounds.size.height <= viewport.bounds.size.height + 0.5
          ? row
          : null;
      })
      .catch(() => null)
      .finally(() => {
        if (heldQueueSource() === hold) heldQueueSource.set(null);
      });
    sendFlight.begin(id, measurement, {
      reserveRow: true,
      media: list(record(item.payload).files).length > 0,
      requireUpward: true,
      duration: DESKTOP_CHAT_SEND_FLIGHT_DURATION_MS,
    });
  }
  animateInboxDeliveryRef = animateInboxDelivery;

  lane.onRetire(() => {
    heldQueueSource.set(null);
    sendFlight.cancel();
    clearDispatch();
  });
  cleanup(clearDispatch);

  const firstSendController = initialFirstSend
    ? createDesktopFirstSendController({
        messageID: initialFirstSend.messageID,
        chat,
        captureHostOperation: () =>
          boundHostRuntime
            ? boundHostRuntime.captureHostOperation(isSwarm ? undefined : props.target.remote)
            : captureHostOperation(isSwarm ? undefined : props.target.remote),
        hasActiveLane: () => lane.lane()?.current() === true,
        mounted,
        prepare: !isSwarm && !initialFirstSend.isCommand && initialFirstSend.workspaceContext
          ? req => async input =>
              appendWorkspacePromptContext(
                await compileNativePrompt(input, req),
                initialFirstSend.workspaceContext!,
              )
          : undefined,
        onSettled: result => {
          firstSendPending.set(false);
          // The new remote session is not in the Hub catalog until the first turn lands; refresh the sidebar.
          if (props.target.remote && (result.kind === 'sent' || result.kind === 'already-cleared')) {
            desktopBumpRemoteCatalogSync();
          }
          if (!mounted() || !current()) return;
          if (sendDispatch()?.message.id !== initialFirstSend.messageID) return;
          if (result.kind === 'sent' || result.kind === 'already-cleared') {
            keepDispatchUntilEcho();
            return;
          }
          if (failedSend()?.id !== initialFirstSend.messageID) clearDispatch();
          if (chat.active() && viewActive() && chat.draftStatus() !== 'error') {
            if (result.silent) showActionToast(t('chat.chatInput.toast.messageSendFailed'), 'error');
            else showChatActionFailure();
          }
        },
      })
    : null;
  if (firstSendController) {
    cleanup(() => firstSendController.dispose());
    effect(() => {
      firstSendController.trigger();
    });
  }

  const retryFailedSend = () => {
    const pending = failedSend();
    if (!pending || readOnlyPrompt() || chat.sending()) return;
    const activeLane = lane.lane();
    if (!activeLane?.current()) return;
    clearTimeout(dispatchTimeout);
    const workspaceContext =
      !pending.compiled && !pending.command && pending.inputMode !== 'shell' && chat.messages().length === 0
        ? ((!initialFirstSend?.isCommand && initialFirstSend?.messageID === pending.id
            ? initialFirstSend.workspaceContext
            : undefined) ?? resolveFirstTurnWorkspaceContext())
        : undefined;
    const prepare: SendOptions['prepare'] = workspaceContext
      ? async input =>
          appendWorkspacePromptContext(
            await compileNativePrompt(input, activeLane.request),
            workspaceContext,
          )
      : undefined;
    void chat.retrySend(prepare ? { prepare } : undefined).then(ok => {
      if (!activeLane.current() || sendDispatch()?.message.id !== pending.id) return;
      if (ok) {
        keepDispatchUntilEcho();
        return;
      }
      if (failedSend()?.id !== pending.id) clearDispatch();
      if (chat.active() && chat.draftStatus() !== 'error') showChatActionFailure();
    });
  };
  const canEditFailedSend = () => !!failedSend() && !failedSend()!.uncertain && !readOnlyPrompt();
  const editFailedSend = () => {
    const pending = failedSend();
    const activeLane = lane.lane();
    if (!pending || !canEditFailedSend() || !activeLane?.current()) return;
    void chat.editPendingSend().then(
      restored => {
        if (!restored || !activeLane.current()) return;
        if (sendDispatch()?.message.id === pending.id) clearDispatch();
        composerInputRef?.focus();
      },
      () => {
        if (activeLane.current()) showActionToast(t('miniChat.actions.failed'), 'error');
      },
    );
  };

  effect(() => {
    const pending = failedSend();
    if (!pending || sendDispatch()) return;
    untracked(() => {
      const preview = current() ? chat.pendingPreview?.() : undefined;
      if (!preview || preview.id !== pending.id) return;
      const message = outgoingMessage(preview.id, preview.text, preview.files, pending.files);
      if (!message) return;
      const draftShown =
        pending.text === chat.draft() &&
        pending.files.length === chat.attachments().length &&
        pending.files.every(f => chat.attachments().some(v => sameAttachment(v, f)));
      sendDispatch.set({
        message,
        draftRevision: draftShown ? chat.draftRevision() : undefined,
        attachments: pending.files,
        ...(pending.quotes?.length ? { quotes: pending.quotes } : {}),
      });
    });
  });

  // Track newly settled assistant footers for reveal animations.
  // Never animate rows that were already present during initial hydration / before list reveal.
  const knownRowKeys = new Set<string>();
  const settledFooterOnLoad = new Set<string>();
  const animatedFooterKeys = new Set<string>();

  effect(() => {
    const rows = coldOpeningRows();
    const resolved = chat.messagesResolved();
    const revealed = ui.listRevealed();
    untracked(() => {
      if (!ui.historyPrimed()) {
        for (const r of rows) {
          knownRowKeys.add(r.key);
          if (session && r.head.role === 'assistant') {
            const pres = nativeRowTurnPresentation(r, r.isLastTurn && chat.busy());
            if (pres.footer) settledFooterOnLoad.add(r.key);
          }
        }
        if (resolved && revealed) setUi('historyPrimed', true);
        return;
      }
      for (const r of rows) {
        if (!knownRowKeys.has(r.key)) knownRowKeys.add(r.key);
      }
    });
  });

  // Mark assistant contact read once visible & following at bottom (deduplicated per watermark).
  let lastMarkedReadKey = '';
  const markReadMutation = createMutation<{ botID: string; tip: Row; readKey: string }, unknown>({
    lane,
    lockKey: input => input.readKey,
    mutationFn: ({ botID, tip }, { request }) => request(assistantPath(botID, 'contact/read'), 'POST', { ...tip }),
    onSuccess: () => { void run(refresh); },
    onError: (_err, { readKey }) => {
      if (lastMarkedReadKey === readKey) lastMarkedReadKey = '';
    },
  });

  effect(() => {
    if (!assistantSurface() || !statusCurrent() || openingHistory() || !ui.listRevealed() || !scroll.following() || lifecycle() !== 'active' || !desktopWindow.windowFocused()) {
      return;
    }
    const bot = resolvedContactBot();
    const botID = text(bot.id) || props.target.id;
    const tip = record(bot.readTip);
    if (!botID || !(Number(bot.unreadCount ?? 0) > 0) || typeof tip.generation !== 'number') return;
    const readKey = JSON.stringify([botID, tip.generation, tip.ordinal ?? null, tip.messageID ?? null]);
    if (readKey === lastMarkedReadKey || markReadMutation.isPending()) return;
    if (!lane.current()) return;
    lastMarkedReadKey = readKey;
    markReadMutation.mutate({ botID, tip, readKey });
  });

  const projectPendingHeaders = createNativePendingHeaders();
  const replyStatus = computed(() =>
    session && statusCurrent() && !chat.forms().length && !failedMessageID()
      ? nativeSessionReplyStatus(bodyRows().at(-1), {
          sending: chat.sending() || firstSendPending(),
          pendingID: sendDispatch()?.message.id,
          establishing:
            firstSendPending() ||
            (!!initialFirstSend && sendDispatch()?.message.id === initialFirstSend.messageID),
          live: chat.busy(),
          sessionID: props.target.id,
          translate: t,
          retry: chat.retry(),
          permission: chat.permissions().length > 0,
          executionFailed: !!chat.executionError(),
        })
      : null,
  );
  const replyStatusPresentation = session ? createNativeReplyStatusPresentation(replyStatus, statusCurrent) : undefined;
  const statusBelowRows = () => !!latestRowKey() && !!replyStatusPresentation?.displayed();
  const statusInListFooter = () => !latestIsReply() && statusBelowRows();
  const pendingHeaders = computed(() =>
    projectPendingHeaders(
      bodyRows(),
      chat.busy() || (!!sendDispatch() && !!replyStatus()?.label),
      chat.streamingMessageIDs().size > 0,
    ),
  );
  const pendingTailHeader = computed(() => {
    const row = bodyRows().at(-1);
    return row && pendingHeaders().has(row.head.id) ? row : undefined;
  });
  const suppressTailGap = computed(() => statusBelowRows() && statusInListFooter() && !pendingTailHeader());

  effect(() => {
    const d = sendDispatch();
    if (
      d &&
      !sendFlight.awaitsReveal(d.message.id) &&
      !chat.sending() &&
      !firstSendPending() &&
      !optimisticMessage() &&
      (assistantSurface() || !replyStatus()?.label)
    ) {
      clearDispatch();
    }
  });

  const rowDisclosures = createNativeRetainedState();
  const compactionScope = computed(() =>
    JSON.stringify([app.connection()?.id, props.target.directory, props.target.id]),
  );
  const compactionDisclosure = computed(() => {
    compactionScope();
    return createNativeCompactionDisclosure();
  });

  effect(() => {
    if (!viewActive()) return;
    const title = chat.title();
    if (title) props.onTitleChange?.(title);
  });

  // Compute context usage using the same authoritative token-baseline scan as Electron (`contextRaw`),
  // only when message count changes or streaming settles, never on 32ms token deltas.
  const rawMessageCount = computed(() => rawMessages().length);
  let lastContextKey = '';
  function emitContextUsage(next: DesktopContextUsage) {
    if (!untracked(viewActive)) return;
    const key = `${next.pending ? 1 : 0}:${next.totalTokens}:${next.contextLimit}:${next.percentage.toFixed(2)}`;
    if (key !== lastContextKey) {
      lastContextKey = key;
      untracked(() => props.onContextUsageChange?.(next));
    }
  }

  effect(() => {
    if (!session || assistantSurface()) return;
    if (!viewActive()) {
      lastContextKey = '';
      return;
    }
    const streaming = isStreaming();
    const limit = meta.modelInfo().contextLimit ?? 200_000;
    const msgs = streaming ? (rawMessageCount(), untracked(rawMessages)) : rawMessages();
    const partsById = new Map<string, readonly unknown[]>();
    const baselineMessages: ContextBaselineMessage[] = msgs.map(m => {
      const raw = record(m.contextRaw);
      const info = record(raw.info);
      const wireTokens = record(raw.tokens ?? info.tokens);
      const tokens: ContextTokenRecord | undefined =
        Object.keys(wireTokens).length > 0
          ? (wireTokens as ContextTokenRecord)
          : m.tokens
            ? { output: m.tokens.output, reasoning: m.tokens.reasoning }
            : undefined;
      if (m.content) partsById.set(m.id, m.content);
      return {
        id: m.id,
        role: m.role,
        type: text(raw.type) || m.role,
        clientRole: text(raw.clientRole) || text(info.clientRole) || undefined,
        status: text(raw.status) || text(info.status) || undefined,
        tokens,
      };
    });
    const built = buildSessionContextUsage(
      scanContextTokenBaseline(baselineMessages, id => partsById.get(id)),
      limit,
      0,
    );
    if (built) {
      emitContextUsage({
        totalTokens: built.totalTokens,
        contextLimit: built.contextLimit,
        outputLimit: built.outputLimit ?? 0,
        percentage: built.contextLimit > 0 ? Math.min(999, (built.totalTokens / built.contextLimit) * 100) : built.percentage,
        pending: Boolean(built.pending),
      });
    }
  });

  let forceSessionMetaRead = false;
  const sessionMetaQuery = createQuery<DesktopSessionMetaSnapshot>({
    active: () => !isSwarm && mounted() && viewActive(),
    remote: isSwarm ? undefined : props.target.remote,
    key: () => (session ? ['desktop-session-meta', props.target.id, props.target.directory] : null),
    staleTime: 30_000,
    invalidateOn: session
      ? {
          key: 'any',
          debounceMs: 120,
          match: event => {
            if (event.directory && event.directory !== props.target.directory) return false;
            if (event.type === 'reconnected' || event.type === 'server.connected') return true;
            if (!/^session\.(updated|model\.|agent\.)/.test(event.type)) return false;
            const sid =
              eventSessionID(event) ||
              (event.type === 'session.updated' ? text(record(event.body.info).id) : '');
            return sid === props.target.id;
          },
        }
      : undefined,
    queryFn: async ({ request, signal, current: queryCurrent, previous }) => {
      const sessionId = props.target.id;
      const dir = props.target.directory;
      const scopeKey = untracked(hostScope);
      const forceFresh = forceSessionMetaRead;
      forceSessionMetaRead = false;
      const cachedCatalog = scopeKey ? cachedCatalogFor(scopeKey, dir) : undefined;
      if (cachedCatalog && cachedCatalog.length > 0 && untracked(meta.catalogModels).length === 0) {
        setMeta('catalogModels', cachedCatalog);
      }
      const cachedAgents = scopeKey ? cachedPrimaryAgentsFor(scopeKey, dir) : undefined;
      if (cachedAgents && cachedAgents.length > 0 && untracked(meta.primaryAgents).length === 0) {
        setMeta('primaryAgents', cachedAgents);
      }

      const [sessionRes, agentsRes, catalogRes] = await Promise.allSettled([
        // Only the first load may share history's recent record; a refetch must not roll back a newer selection.
        !forceFresh && !previous && chat.readSessionRecord
          ? chat.readSessionRecord(5_000).catch(() => request(`/api/session/${encodeURIComponent(sessionId)}?${query(dir)}`))
          : request(`/api/session/${encodeURIComponent(sessionId)}?${query(dir)}`),
        cachedAgents && cachedAgents.length > 0
          ? Promise.resolve(null)
          : request(`/api/agent?${query(dir)}`),
        cachedCatalog && cachedCatalog.length > 0
          ? Promise.resolve(null)
          : request(`/api/config/catalog/providers?${query(dir)}`),
      ]);
      if (signal.aborted || props.target.id !== sessionId) {
        throw new Error('page_operation_stale');
      }

      let models = cachedCatalog && cachedCatalog.length > 0 ? cachedCatalog : untracked(meta.catalogModels);
      let parsedCatalog: DesktopCatalogModel[] | undefined;
      if (catalogRes.status === 'fulfilled' && catalogRes.value !== null) {
        const nextCatalog = cacheDesktopCatalog(scopeKey, dir, catalogRes.value);
        if (nextCatalog.length > 0) {
          models = nextCatalog;
          parsedCatalog = nextCatalog;
        }
      }
      let primaryAgents: string[] | undefined = cachedAgents && cachedAgents.length > 0 ? cachedAgents : undefined;
      if (agentsRes.status === 'fulfilled' && agentsRes.value !== null) {
        const rawAgents = unwrap(agentsRes.value);
        if (Array.isArray(rawAgents)) {
          const names = [
            ...new Set(
              list(rawAgents)
                .filter(
                  agent =>
                    agent.hidden !== true &&
                    text(agent.name) &&
                    isPrimaryMode(typeof agent.mode === 'string' ? agent.mode : undefined),
                )
                .map(agent => text(agent.id) || text(agent.name))
                .filter(Boolean),
            ),
          ];
          if (names.length > 0) primaryAgents = cachePrimaryAgents(scopeKey, dir, names);
        }
      }
      if (sessionRes.status !== 'fulfilled') {
        if (queryCurrent()) {
          if (parsedCatalog) setMeta('catalogModels', parsedCatalog);
          if (primaryAgents) setMeta('primaryAgents', primaryAgents);
        }
        throw sessionRes.reason instanceof Error
          ? sessionRes.reason
          : new Error(String(sessionRes.reason ?? 'session-meta-unavailable'));
      }

      const raw = record(sessionRes.value);
      const data = record(raw.data ?? raw);
      const returnedId = text(data.id);
      if (returnedId && returnedId !== sessionId) {
        throw new Error('session-meta-mismatch');
      }
      const model = record(data.model);
      const agent = text(data.agent);
      const providerId = text(model.providerID) || text(data.providerID);
      const modelId = text(model.id) || text(model.modelID) || text(data.modelID);
      const variant = text(model.variant) || text(data.variant);
      const usage = record(data.contextUsage ?? data.usage);
      const catalogMatch = models.find(m => (!providerId || m.providerID === providerId) && m.id === modelId);
      const contextLimit =
        typeof usage.contextLimit === 'number' && usage.contextLimit > 0
          ? usage.contextLimit
          : catalogMatch?.contextLimit ?? 200_000;
      const modelInfo: DesktopModelInfo = {
        modelLabel: resolveModelDisplayName(providerId || undefined, modelId || undefined, models),
        agentLabel: agent || 'build',
        providerId: providerId || undefined,
        modelId: modelId || undefined,
        variant: variant || undefined,
        contextLimit,
      };

      const pct = typeof usage.percentage === 'number' ? usage.percentage : null;
      const total = typeof usage.totalTokens === 'number' ? usage.totalTokens : 0;
      const outputLimit = typeof usage.outputLimit === 'number' && usage.outputLimit > 0 ? usage.outputLimit : 0;
      const contextUsage: DesktopContextUsage | undefined =
        pct != null || total > 0
          ? {
              totalTokens: total,
              contextLimit,
              outputLimit,
              percentage: pct ?? (contextLimit > 0 ? Math.min(999, (total / contextLimit) * 100) : 0),
              pending: usage.pending === true,
            }
          : undefined;

      return shake({
        session: data,
        modelInfo,
        primaryAgents: primaryAgents || undefined,
        ...(parsedCatalog ? { catalogModels: parsedCatalog } : models.length > 0 ? { catalogModels: models } : {}),
        contextUsage: contextUsage || undefined,
      });
    },
  });

  let lastAppliedMetaSnap: DesktopSessionMetaSnapshot | undefined;
  effect(() => {
    const snap = sessionMetaQuery.data();
    const active = viewActive();
    if (!snap) return;
    untracked(() => {
      if (snap !== lastAppliedMetaSnap) {
        lastAppliedMetaSnap = snap;
        setMeta({
          sessionRow: snap.session,
          modelInfo: snap.modelInfo,
          ...(snap.primaryAgents && snap.primaryAgents.length > 0 ? { primaryAgents: snap.primaryAgents } : {}),
          ...(snap.catalogModels && snap.catalogModels.length > 0 ? { catalogModels: snap.catalogModels } : {}),
        });
      }
      if (active && snap.contextUsage) emitContextUsage(snap.contextUsage);
    });
  });

  let lastMissingModelRetryCount = 0;
  effect(() => {
    if (!session || assistantSurface() || !viewActive()) return;
    const count = rawMessageCount();
    const hasModel = !!meta.modelInfo().modelId;
    if (hasModel) {
      lastMissingModelRetryCount = 0;
      return;
    }
    if (count > 0 && count !== lastMissingModelRetryCount && sessionMetaQuery.lane.current() && !untracked(sessionMetaQuery.isFetching)) {
      lastMissingModelRetryCount = count;
      untracked(() => {
        void sessionMetaQuery.refetch(true);
      });
    }
  });

  const refreshSessionMeta = async (): Promise<boolean> => {
    if (swarmChat) {
      const choice = untracked(swarmChat.selection);
      if (choice.agent || choice.model) applySavedSessionSelection(choice);
      return true;
    }
    forceSessionMetaRead = true;
    const result = await sessionMetaQuery.refetch(true);
    return result !== undefined;
  };

  function applySavedSessionSelection(body: {
    model?: { providerID: string; id: string; variant?: string };
    agent?: string;
  }) {
    const prev = untracked(meta.modelInfo);
    const models = untracked(meta.catalogModels);
    const nextProviderId = body.model ? text(body.model.providerID) || undefined : prev.providerId;
    const nextModelId = body.model ? text(body.model.id) || undefined : prev.modelId;
    const nextVariant = body.model ? text(body.model.variant) || undefined : prev.variant;
    const nextAgent = body.agent ? text(body.agent) || prev.agentLabel : prev.agentLabel;
    const catalogMatch = models.find(
      m => (!nextProviderId || m.providerID === nextProviderId) && m.id === nextModelId,
    );
    const nextModelInfo: DesktopModelInfo = {
      ...prev,
      agentLabel: nextAgent || 'build',
      providerId: nextProviderId,
      modelId: nextModelId,
      variant: nextVariant,
      modelLabel: resolveModelDisplayName(nextProviderId, nextModelId, models),
      contextLimit: catalogMatch?.contextLimit ?? prev.contextLimit ?? 200_000,
    };
    const nextSessionRow: Row = {
      ...untracked(meta.sessionRow),
      id: props.target.id,
      agent: nextModelInfo.agentLabel,
      ...(nextProviderId || nextModelId
        ? {
            model: {
              ...(nextProviderId ? { providerID: nextProviderId } : {}),
              ...(nextModelId ? { id: nextModelId } : {}),
              ...(nextVariant ? { variant: nextVariant } : {}),
            },
          }
        : {}),
    };
    setMeta({ modelInfo: nextModelInfo, sessionRow: nextSessionRow });
    sessionMetaQuery.setData(existing => ({
      ...(existing ?? {}),
      session: nextSessionRow,
      modelInfo: nextModelInfo,
    }));
  }

  if (swarmChat) effect(() => {
    const choice = swarmChat.selection();
    if (choice.agent || choice.model) untracked(() => applySavedSessionSelection(choice));
  });

  const desktopSessionSelectionRow = computed<Row>(() => {
    const info = meta.modelInfo();
    const base = meta.sessionRow();
    return {
      ...base,
      id: props.target.id,
      agent: info.agentLabel,
      ...(info.providerId || info.modelId
        ? {
            model: {
              ...(info.providerId ? { providerID: info.providerId } : {}),
              ...(info.modelId ? { id: info.modelId } : {}),
              ...(info.variant ? { variant: info.variant } : {}),
            },
          }
        : {}),
    };
  });

  const agentMutation = createMutation<string, unknown>({
    lane,
    lockKey: nextAgent => nextAgent,
    onMutate: nextAgent => {
      applySavedSessionSelection({ agent: nextAgent });
    },
    mutationFn: (nextAgent, { request }) =>
      swarmChat ? swarmChat.saveSelection({ agent: nextAgent }) : request(`${sessionPath(props.target.id, 'agent')}?${query(props.target.directory)}`, 'POST', {
        agent: nextAgent,
      }),
    onSuccess: () => {
      void refreshSessionMeta();
    },
    onError: () => {
      void refreshSessionMeta();
    },
  });

  let thinkingMutationSeq = 0;
  const thinkingMutation = createMutation<{ providerId: string; modelId: string; next: string | undefined; seq: number }, unknown>({
    lane,
    lockKey: ({ seq }) => `thinking:${seq}`,
    onMutate: ({ providerId, modelId, next }) => {
      applySavedSessionSelection({
        model: { providerID: providerId, id: modelId, ...(next ? { variant: next } : {}) },
      });
    },
    mutationFn: ({ providerId, modelId, next }, { request }) =>
      swarmChat ? swarmChat.saveSelection({model:{providerID:providerId,id:modelId,...(next ? {variant:next} : {})}}) : request(`${sessionPath(props.target.id, 'model')}?${query(props.target.directory)}`, 'POST', {
        model: { providerID: providerId, id: modelId, ...(next ? { variant: next } : {}) },
      }),
    onSuccess: (_result, { seq }) => {
      if (seq === thinkingMutationSeq) void refreshSessionMeta();
    },
    onError: (_cause, { seq }) => {
      if (seq === thinkingMutationSeq) {
        void refreshSessionMeta();
        showActionToast(t('assistants.composer.selectionSaveFailed'), 'error');
      }
    },
  });

  async function cycleThinkingVariant() {
    if (!session || readOnlyPrompt()) return;
    let info = untracked(meta.modelInfo);
    if (!info.providerId || !info.modelId) return;
    let catalog = untracked(meta.catalogModels);
    let next = nextThinkingVariant(info.providerId, info.modelId, info.variant, catalog);
    if (next === null) {
      const activeLane = untracked(lane.lane);
      if (activeLane?.current()) {
        try {
          const raw = await activeLane.request(`/api/config/catalog/providers?${query(props.target.directory)}`);
          if (!activeLane.current()) return;
          const fresh = cacheDesktopCatalog(untracked(hostScope), props.target.directory, raw);
          if (fresh.length > 0) {
            setMeta('catalogModels', fresh);
            catalog = fresh;
            info = untracked(meta.modelInfo);
            if (!info.providerId || !info.modelId) return;
            next = nextThinkingVariant(info.providerId, info.modelId, info.variant, catalog);
          }
        } catch {
          // Non-fatal: keep existing catalog state.
        }
      }
    }
    const providerId = info.providerId;
    const modelId = info.modelId;
    if (next === null || !providerId || !modelId) return;
    const seq = ++thinkingMutationSeq;
    await thinkingMutation.mutateAsync({ providerId, modelId, next, seq });
  }

  const favoriteModelMutation = createMutation<ModelRef, unknown>({
    lane,
    lockKey: ref => `${ref.providerID}/${ref.modelID}`,
    onMutate: ref => {
      applySavedSessionSelection({ model: wireModelOf(ref) });
    },
    mutationFn: (ref, { request }) =>
      swarmChat ? swarmChat.saveSelection({model:wireModelOf(ref)}) : request(`${sessionPath(props.target.id, 'model')}?${query(props.target.directory)}`, 'POST', { model: wireModelOf(ref) }),
    onSuccess: () => {
      void refreshSessionMeta();
    },
    onError: () => {
      void refreshSessionMeta();
      showActionToast(t('assistants.composer.selectionSaveFailed'), 'error');
    },
  });

  async function cycleFavoriteModel(delta: 1 | -1) {
    const activeLane = lane.lane();
    if (!session || remote || readOnlyPrompt() || !activeLane?.current()) return;
    let preferences: Row | undefined;
    try {
      preferences = pickerPreferences(await activeLane.request('/api/config/settings'));
    } catch {
      return;
    }
    if (!preferences || !activeLane.current()) return;
    const info = untracked(meta.modelInfo);
    const next = nextDesktopFavoriteModel(modelRefs(preferences.favoriteModels), { providerID: info.providerId, modelID: info.modelId }, delta);
    if (!next) return;
    const known = untracked(meta.catalogModels).find(m => m.providerID === next.providerID && m.id === next.modelID);
    const variant = next.variant && known?.variants.includes(next.variant) ? next.variant : undefined;
    const ref = shake({ providerID: next.providerID, modelID: next.modelID, variant: variant || undefined });
    await favoriteModelMutation.mutateAsync(ref).then(
      () => activeLane.request('/api/config/settings', 'PUT', preferenceUpdate(preferences, 'recent', ref)),
    ).catch(() => {});
  }

  async function cycleAgent(dir: 1 | -1) {
    if (!session || readOnlyPrompt()) return;
    const agents = meta.primaryAgents().length > 0 ? meta.primaryAgents() : ['build', 'plan'];
    if (agents.length <= 1) return;
    const currentAgent = meta.modelInfo().agentLabel || 'build';
    const idx = agents.indexOf(currentAgent);
    const nextAgent = agents[((idx >= 0 ? idx : 0) + dir + agents.length) % agents.length];
    if (!nextAgent || nextAgent === currentAgent) return;
    agentLabelTimer.schedule(() => {}, AGENT_CYCLE_LABEL_HOLD_MS);
    await agentMutation.mutateAsync(nextAgent);
  }

  async function triggerCompactSession() {
    if (!session || readOnlyPrompt()) return;
    showActionToast(t('chat.activity.compacting'), 'info');
    try {
      if (await chat.compact?.() === false && mounted()) showActionToast(t('chat.chatInput.toast.compactFailed'), 'error');
    } catch (cause) {
      if (mounted()) {
        showActionToast(
          cause instanceof Error && cause.message ? cause.message : t('chat.chatInput.toast.compactFailed'),
          'error',
        );
      }
    }
  }

  function isMainChatPaneVisible(): boolean {
    return (
      !(desktopState.contextPanelOpen() && desktopState.contextPanelExpanded()) &&
      !(desktopState.bottomTerminalOpen() && desktopState.bottomTerminalExpanded())
    );
  }

  let restoreComposerFocusAfterPicker = false;
  let expectingAutoComposerFocus = false;
  function focusComposerNow() {
    if (!mounted() || assistantSurface() || !chat.active() || !viewActive() || readOnlyPrompt()) return;
    if (!props.miniChat) {
      if (desktopState.activeMainTab() !== 'chat' || !isMainChatPaneVisible()) return;
      if (desktopState.renamingSessionId()) return;
      if (desktopHasOpenModal() || desktopState.setupTourOpen() || desktopState.sessionSwitcherOpen()) return;
    }
    if (untracked(ui.pickerOpen) !== null || untracked(ui.goalPanelOpen)) return;
    composerInputRef?.focus();
  }

  function focusComposerForSessionSwitch() {
    if (!mounted() || !chat.active() || !viewActive() || readOnlyPrompt()) return;
    const isAssistant = assistantSurface();
    if (!props.miniChat) {
      if (isAssistant) {
        if (desktopState.activeMainTab() !== 'assistant') return;
      } else {
        if (desktopState.activeMainTab() !== 'chat' || !isMainChatPaneVisible()) return;
      }
      if (desktopState.renamingSessionId()) return;
      if (desktopHasOpenModal() || desktopState.setupTourOpen() || desktopState.sessionSwitcherOpen()) return;
    }
    if (untracked(ui.pickerOpen) !== null || untracked(ui.goalPanelOpen)) return;
    const input = composerInputRef;
    if (!input) return;
    const len = untracked(displayedDraft).length;
    expectingAutoComposerFocus = !untracked(composer.inputFocused);
    input.focus();
    if (len > 0) input.setSelection?.(len, len);
  }

  const composerFocusKey = desktopComposerFocusTargetKey(props.target);
  let lastConsumedComposerFocusNonce = 0;
  let miniChatAutoFocused = false;
  effect(() => {
    if (contextPanel()) return;
    const ready = composerInputReady();
    const active = chat.active();
    const visible = viewActive();
    const readOnly = readOnlyPrompt();
    if (props.miniChat) {
      if (miniChatAutoFocused || !ready || !active || !visible || readOnly || !composerInputRef) return;
      miniChatAutoFocused = true;
      untracked(() => {
        composerFocusTimer.schedule(focusComposerForSessionSwitch, 0);
      });
      return;
    }
    const pending = desktopState.pendingComposerFocus();
    if (!pending || pending.nonce === lastConsumedComposerFocusNonce) return;
    if (pending.targetKey !== null && pending.targetKey !== composerFocusKey) return;
    const isAssistant = assistantSurface();
    const tabMatches = isAssistant
      ? desktopState.activeMainTab() === 'assistant'
      : desktopState.activeMainTab() === 'chat';
    if (!tabMatches || !active || !visible) return;
    if (
      readOnly ||
      desktopState.renamingSessionId() ||
      desktopHasOpenModal() ||
      desktopState.setupTourOpen() ||
      desktopState.sessionSwitcherOpen() ||
      (!isAssistant && !isMainChatPaneVisible())
    ) {
      lastConsumedComposerFocusNonce = pending.nonce;
      untracked(() => desktopClearPendingComposerFocus(pending.nonce));
      return;
    }
    if (!ready || !composerInputRef) return;
    lastConsumedComposerFocusNonce = pending.nonce;
    untracked(() => {
      desktopClearPendingComposerFocus(pending.nonce);
      composerFocusTimer.schedule(focusComposerForSessionSwitch, 0);
    });
  });

  function openPicker(kind: 'model' | 'agent') {
    if (!props.miniChat && !contextPanel()) desktopClearSidebarEnterRename(effectiveWindowId);
    restoreComposerFocusAfterPicker = false;
    setUi('pickerOpen', kind);
    if (
      session &&
      (!untracked(sessionMetaQuery.isReady) || !untracked(meta.modelInfo).modelId || !!untracked(sessionMetaQuery.error))
    ) {
      void refreshSessionMeta();
    }
  }

  function closePicker(restoreFocus: boolean) {
    restoreComposerFocusAfterPicker = restoreFocus;
    setUi('pickerOpen', null);
    if (restoreFocus) composerFocusTimer.schedule(focusComposerNow, 0);
  }

  function handlePickerClosed() {
    if (!restoreComposerFocusAfterPicker) return;
    restoreComposerFocusAfterPicker = false;
    focusComposerNow();
  }

  function togglePicker(kind: 'model' | 'agent') {
    if (ui.pickerOpen() === kind) {
      closePicker(true);
      return;
    }
    pickerTimer.schedule(() => {
      if (mounted() && !assistantSurface() && chat.active()) openPicker(kind);
    }, 0);
  }

  let openTranscriptFindRef: (() => void) | null = null;
  effect(() => {
    if (!chat.active() || contextPanel()) return;
    cleanup(
      subscribeDesktopShortcutCommand((cmd, targetWindowId) => {
        if (!mounted() || !chat.active()) return;
        if (targetWindowId !== effectiveWindowId) return;
        const isAssistant = assistantSurface();
        if (!props.miniChat && desktopState.activeMainTab() !== (isAssistant ? 'assistant' : 'chat')) return;

        if (cmd === 'focus-input') {
          expectingAutoComposerFocus = false;
          if (!props.miniChat && !contextPanel()) desktopClearSidebarEnterRename(effectiveWindowId);
          if (!readOnlyPrompt()) composerInputRef?.focus();
          return;
        }
        if (cmd === 'find-in-conversation') {
          if (!props.miniChat && !contextPanel()) desktopClearSidebarEnterRename(effectiveWindowId);
          openTranscriptFindRef?.();
          return;
        }
        if (cmd === 'toggle-dictation') {
          if (!props.miniChat && !contextPanel()) desktopClearSidebarEnterRename(effectiveWindowId);
          if (!readOnlyPrompt() && asrSupported()) dictation.toggle();
          return;
        }
        if (isAssistant) return;

        if (cmd === 'abort-active-run') {
          abortEscape.clear();
          if (chat.busy()) void chat.stop();
          return;
        }

        if (cmd === 'toggle-prompt-navigator') {
          if (untracked(showPromptNavigator)) desktopTogglePromptNavigatorPanel();
          return;
        }
        if (cmd === 'toggle-model-picker') togglePicker('model');
        else if (cmd === 'toggle-agent-picker') togglePicker('agent');
        else if (cmd === 'cycle-thinking-variant') void cycleThinkingVariant();
        else if (cmd === 'cycle-favorite-model-forward') void cycleFavoriteModel(1);
        else if (cmd === 'cycle-favorite-model-backward') void cycleFavoriteModel(-1);
        else if (cmd === 'compact-session') void triggerCompactSession();
      }),
    );
    if (!props.miniChat && !assistantSurface() && typeof subscribeDesktopComposerPathInserts === 'function') {
      cleanup(
        subscribeDesktopComposerPathInserts(effectiveWindowId, entry => {
          if (!mounted() || !chat.active() || readOnlyPrompt()) return false;
          if (desktopState.activeMainTab() !== 'chat') return false;
          return Boolean(applyPastedPaths([{ path: entry.path, isDirectory: Boolean(entry.directory) }], composerSelection));
        }),
      );
    }
  });

  let dispatchChatMessageRef: ((sendOpts?: SendOptions) => Promise<boolean>) | null = null;
  const assistantInputFocused = signal(false);

  const hostWindowFocused = () =>
    props.windowFocused ? props.windowFocused() : desktopWindow.windowFocused();
  const nextPrompt = createNextPrompt(chat, props.target, (): boolean =>
    session && current() && viewActive() && hostWindowFocused() && !readOnlyPrompt() && !displayingSubmittedDraft() && !conversationQuotes().length &&
    !dictation.active() && !composer.composing() && !composer.isShellMode() && !chat.historyBusy());
  const composer = createDesktopComposerController({
    nextPrompt,
    enabled: () => !readOnlyPrompt(),
    mode: assistantSurface() ? 'session-only' : 'full',
    keymapScope: props.miniChat === true || effectiveWindowId !== 'main' ? 'window' : undefined,
    trackFocus: true,
    focusedComposerHasSelection: desktopLeaderKey.focusedComposerHasSelection,
    keyboardActive: () =>
      current() &&
      chat.active() &&
      viewActive() &&
      desktopWindowAcceptsKeys() &&
      (props.miniChat || !desktopHasOpenModal()) &&
      ui.pickerOpen() === null &&
      !ui.goalPanelOpen() &&
      statusPopovers.opened() === null &&
      !dictation.active(),
    sessionID: () => (session ? props.target.id : undefined),
    scope: () => chat.referenceScope,
    owner: () => lane.lane(),
    draft: () => displayedDraft(),
    draftRevision: () => chat.draftRevision(),
    references: () => chat.references(),
    referenceDocument: () => chat.referenceDocument(),
    attachments: () => displayedAttachments(),
    commands: () => chat.commands(),
    commandContext: () => ({
      hasSession: session,
      hasMessages: chat.messages().length > 0,
      hasNewDraft: false,
    }),
    loadCommands: () => chat.loadCommands?.() ?? Promise.resolve(),
    request: path => {
      const activeLane = lane.lane();
      if (!activeLane?.current()) return Promise.reject(new Error('inactive'));
      return activeLane.request(path);
    },
    recentFiles: assistantSurface()
      ? undefined
      : scope => {
          const tabs = untracked(desktopState.contextTabs);
          const activeId = untracked(desktopState.activeContextTabId);
          const root = scope.directory.replace(/\\/g, '/').replace(/\/+$/, '');
          const ordered = [
            ...tabs.filter(tab => tab.kind === 'file' && tab.id === activeId),
            ...tabs.filter(tab => tab.kind === 'file' && tab.id !== activeId).reverse(),
          ];
          const seen = new Set<string>();
          const items: Array<{ kind: 'file'; value: string; label: string }> = [];
          for (const tab of ordered) {
            if (tab.kind !== 'file' || !tab.path) continue;
            const normalized = tab.path.replace(/\\/g, '/');
            const tabDir = tab.directory.replace(/\\/g, '/').replace(/\/+$/, '');
            if (root && tabDir && tabDir !== root && !normalized.startsWith(`${root}/`)) continue;
            const value = root && normalized.startsWith(`${root}/`)
              ? normalized.slice(root.length + 1)
              : normalized;
            if (!value || seen.has(value)) continue;
            seen.add(value);
            items.push({ kind: 'file', value, label: value });
          }
          return items;
        },
    localSessions: (_scope, currentID) =>
      localSessionReferenceCandidates(untracked(app.sessions), untracked(app.projects), currentID),
    setDraftText: setComposerText,
    setReferenceDocument: (next, expected) => {
      if (untracked(displayingSubmittedDraft)) return false;
      return chat.setReferenceDocument(next, expected);
    },
    insertReference: (candidate, start, end) => {
      if (untracked(displayingSubmittedDraft)) return false;
      return chat.insertReference(candidate, start, end);
    },
    editAttachmentCitations: assistantSurface()
      ? undefined
      : value => (untracked(displayingSubmittedDraft) ? null : chat.editAttachmentCitations(value)),
    applyDocumentSnapshot: next => {
      if (untracked(displayingSubmittedDraft)) return false;
      submittedComposer.set(null);
      return chat.applyPastedContent(next);
    },
    draftReady: () => chat.draftStatus() !== 'loading',
    historyPaused: () => displayingSubmittedDraft(),
    sessions: remote ? undefined : () => untracked(app.sessions),
    send: opts => dispatchChatMessageRef?.(opts) ?? Promise.resolve(false),
    onModEnter: () => { void handleSubmit(assistantSurface() ? undefined : { steerAfterAdmit: true }); },
    inputRef: () => composerInputRef,
    onCycleAgent: assistantSurface() ? undefined : dir => { void cycleAgent(dir); },
    onCycleThinkingVariant: session ? () => { void cycleThinkingVariant(); } : undefined,
    thinkingVariantCombos: () =>
      getEffectiveDesktopShortcutCombos('cycle_thinking_variant', desktopShortcutOverrides())
        .map(shortcutComboToNshKeystroke)
        .filter((k): k is string => Boolean(k)),
    actions: {
      new: () => desktopOpenNewSession(),
      compact: () => triggerCompactSession(),
      model: () => openPicker('model'),
      ...(session
        ? {
            undo: () => run(() => history.sessionActions.undo()),
            redo: () => run(() => history.sessionActions.redo()),
            fork: () => run(() => history.sessionActions.fork()),
            btw: intent => {
              if (readOnlyPrompt() || !desktopCanOpenBtw(props.target)) {
                showActionToast(t('common.unavailable'), 'error');
                return false;
              }
              return runInWindow(() => desktopOpenBtw({
                target: props.target,
                ...(intent.argument ? { question: intent.argument } : {}),
                model: untracked(btwModelBadge),
              }));
            },
          }
        : {}),
    },
    goalArm: session
      ? { available: () => goalEnabled() && !readOnlyPrompt(), arm: () => chat.goal.controller.setArmed(true) }
      : undefined,
    onToast: (msg, kind) => showActionToast(msg, kind ?? 'info'),
  });
  if (props.registerStarPromptBlocker) {
    cleanup(props.registerStarPromptBlocker(() =>
      composer.composing() || (composer.inputFocused() && !!displayedDraft().trim()) ||
      ui.pickerOpen() !== null || ui.goalPanelOpen() || statusPopovers.opened() !== null,
    ));
  }

  effect(() => {
    if (props.miniChat || contextPanel() || !chat.active() || !viewActive()) return;
    if (
      (!assistantSurface() && (composer.activePopup() !== null || composer.composing() || composer.isShellMode())) ||
      ui.pickerOpen() !== null ||
      ui.goalPanelOpen() ||
      statusPopovers.opened() !== null ||
      dictation.active()
    ) {
      untracked(() => desktopClearSidebarEnterRename(effectiveWindowId));
    }
  });

  const canSendNow = computed(
    () =>
      !readOnlyPrompt() &&
      !dictation.active() &&
      hasComposerContent() &&
      !chat.sending(),
  );

  // Double-Escape abort confirmation (3000ms window, matching Electron useKeyboardShortcuts.ts)
  // and input-focus preservation (preventing NSH macOS `<Input>` cancelOperation from blurring on Esc).
  const abortPromptActive = signal(false);
  const canAbortRun = computed(() => !assistantSurface() && (chat.busy() || chat.sending() || firstSendPending()));
  const abortEscape = createDesktopAbortEscapeController({
    onArm: () => abortPromptActive.set(true),
    onClear: () => abortPromptActive.set(false),
    onAbort: () => {
      if (untracked(canAbortRun)) {
        void chat.stop();
      }
    },
  });
  cleanup(() => abortEscape.clear());

  const composerHasFocus = () =>
    assistantSurface() ? assistantInputFocused() : composer.inputFocused();

  const projectFindHistoryRows = createNativeHistoryRows(
    !session ? props.target.id : undefined,
    session ? props.target.directory : undefined,
  );
  const fullLoadedRowsForFind = computed(() => {
    if (!hasLocalPrefix()) return coldOpeningRows();
    return projectFindHistoryRows(
      rawMessages(),
      workspaceDirectories(),
      nativeAppearance.current()?.showTurnChangedFiles !== false,
    );
  });
  const transcriptFind = createDesktopTranscriptFind({
    rows: fullLoadedRowsForFind,
    isContact: assistantSurface,
    listRef: ui.listRef,
    indexOf: historyList.indexOf,
    topInset: () => (tallHeader() ? 120 : contextPanel() ? 16 : DESKTOP_GEOMETRY.headerHeight) + 46,
    bottomInset: () => Math.max(0, ui.composerHeight()),
    ensureMessageWindowed: id => {
      const all = untracked(rawMessages);
      const rawIdx = all.findIndex(m => m.id === id);
      if (rawIdx >= 0 && all.length - rawIdx > untracked(visibleTailCount)) {
        visibleTailCount.set(all.length - rawIdx + 8);
      }
    },
    getScrollMetrics: () => {
      const vp = scroll.viewport();
      if (!vp) return null;
      const maxY = Math.max(0, vp.contentHeight - vp.viewportHeight);
      const y = Math.max(0, maxY - untracked(scroll.distanceFromBottom));
      return { y, maxY };
    },
    onBeforeScroll: () => {
      if (untracked(sendFlight.pending)) sendFlight.cancel();
      speechFollow.pause();
      scroll.following.set(false);
    },
    isComposerFocused: () => untracked(composerHasFocus),
    restoreComposerFocus: () => {
      if (mounted() && untracked(viewActive) && untracked(chat.active) && !untracked(readOnlyPrompt)) {
        composerInputRef?.focus();
      }
    },
  });
  isTranscriptFindProgrammaticScroll = transcriptFind.isProgrammaticScroll;
  openTranscriptFindRef = transcriptFind.openFind;

  const chatFocused = signal(false);
  const conversationOwnsFind = () => props.miniChat === true ||
    (chatFocused() && !isDesktopTerminalFocused(effectiveWindowId));
  effect(() => {
    if (props.miniChat || contextPanel() || !viewActive() || !chat.active() || !hostWindowFocused() ||
        !desktopWindowAcceptsKeys() || desktopShortcutCaptureActive() || desktopHasOpenModal() || !conversationOwnsFind()) return;
    for (const combo of getEffectiveDesktopShortcutCombos('find_in_conversation', desktopShortcutOverrides())) {
      cleanup(safeBindDesktopKeymap(shortcutComboToNshKeystroke(combo), () => {
        desktopClearSidebarEnterRename(effectiveWindowId);
        transcriptFind.openFind();
      }, { when: 'always', scope: effectiveWindowId === 'main' ? undefined : 'window' }));
    }
  });
  effect(() => {
    if (!viewActive() || !chat.active()) {
      untracked(() => transcriptFind.closeFind(false));
    }
  });

  const escapeOverlayBlocking = computed(() => {
    if (
      transcriptFind.open() ||
      desktopShortcutCaptureActive() ||
      hasNativeConfirmation(effectiveWindowId) ||
      hasDesktopEscapeBlocker(effectiveWindowId)
    ) {
      return true;
    }
    if (!props.miniChat) {
      if (
        desktopHasOpenModal() ||
        desktopState.sessionSwitcherOpen() ||
        desktopState.servicesMenuOpen() ||
        desktopState.workStatusOverlayOpen() ||
        desktopState.promptNavigatorPanelOpen() ||
        desktopState.setupTourOpen() ||
        desktopLeaderKey.pending() ||
        isDesktopTerminalFocused(effectiveWindowId)
      ) {
        return true;
      }
      if (desktopState.activeMainTab() !== (assistantSurface() ? 'assistant' : 'chat')) {
        return true;
      }
    }
    return (
      (!assistantSurface() && (composer.activePopup() !== null || composer.isShellMode())) ||
      ui.pickerOpen() !== null ||
      ui.goalPanelOpen() ||
      ui.assistantPreview() !== null ||
      statusPopovers.opened() !== null ||
      dictation.active()
    );
  });

  const canHandleEscape = computed(
    () =>
      !contextPanel() &&
      current() &&
      chat.active() &&
      viewActive() &&
      hostWindowFocused() &&
      !escapeOverlayBlocking(),
  );

  effect(() => {
    if (!canAbortRun() || !canHandleEscape()) {
      untracked(() => abortEscape.clear());
    }
  });

  effect(() => {
    if (typeof keymap?.bind !== 'function') return;
    if (!desktopWindowAcceptsKeys()) return;
    if (!canHandleEscape()) return;
    const abortable = canAbortRun();
    const focused = composerHasFocus();
    if (!abortable && !focused) return;
    const isSecondaryOrMini = props.miniChat === true || effectiveWindowId !== 'main';
    cleanup(
      keymap.bind(
        'escape',
        () => {
          if (untracked(canAbortRun)) {
            abortEscape.press();
          }
          // When idle with composer focused, consuming Escape prevents macOS NSTextView's
          // `cancelOperation:` from blurring the input (matching Electron's textarea behavior).
        },
        isSecondaryOrMini
          ? { when: 'always', overFocused: true, scope: 'window' }
          : { when: 'always', overFocused: true },
      ),
    );
  });

  const showTranscriptAbortPrompt = () =>
    session && !assistantSurface() && abortPromptActive() && statusBelowRows() && !scroll.showJumpToBottom();
  const showComposerAbortPrompt = () =>
    !assistantSurface() && abortPromptActive() && !showTranscriptAbortPrompt();
  const composerTrayOpen = () =>
    chat.inbox().length > 0 ||
    !!chat.pendingInboxAdmission() ||
    !!heldQueueSource() ||
    (goalEnabled() && !!chat.goal.state().goal);

  const btwModelBadge = computed(() => {
    const info = meta.modelInfo();
    if (!info.modelId) return undefined;
    return {
      providerID: info.providerId,
      modelID: info.modelId,
      label: displayModelLabel() || info.modelLabel || info.modelId,
    };
  });

  effect(() => {
    if (!session || !viewActive()) return;
    desktopSyncBtwModel(props.target, btwModelBadge(), effectiveWindowId);
  });

  const textSelection = createDesktopTextSelectionController({
    windowId: effectiveWindowId,
    allowed: () =>
      session &&
      !assistantSurface() &&
      current() &&
      chat.active() &&
      viewActive() &&
      !readOnlyPrompt() &&
      !desktopHasOpenModal(),
    canAddToChat: () => !readOnlyPrompt() && !chat.sending(),
    canAddToSideChat: () => desktopCanOpenBtw(props.target),
    onAddToChat: markdown => {
      desktopAddConversationQuote(markdown, props.target, { windowId: effectiveWindowId, focusComposer: false });
      focusComposerNow();
    },
    onAddToSideChat: markdown => {
      runInWindow(() => desktopOpenBtw({
        target: props.target,
        quote: markdown,
        model: untracked(btwModelBadge),
      }));
    },
  });

  effect(() => {
    if (!viewActive()) {
      untracked(() => {
        persistScrollSnapshot();
        pickerTimer.clear();
        composerFocusTimer.clear();
        skeletonTimer.clear();
        if (ui.pickerOpen() !== null) setUi('pickerOpen', null);
        if (ui.goalPanelOpen()) setUi('goalPanelOpen', false);
        if (desktopState.promptNavigatorPanelOpen()) desktopSetPromptNavigatorPanelOpen(false);
        if (ui.assistantPreview()) closeAssistantPreview();
        if (textSelection.open()) textSelection.dismiss();
        dictation.cancel();
      });
    }
  });

  function applyResourcePreview(title: string, content: ResourceContent, isStillCurrent: () => boolean) {
    if (!isStillCurrent()) {
      releaseResourceLease(content?.lease);
      return;
    }
    if (content.thumbnail) {
      replaceAssistantPreview({ title, kind: 'image', src: content.thumbnail, lease: content.lease });
    } else if (content.text !== undefined) {
      replaceAssistantPreview({ title, kind: 'text', content: content.text, lease: content.lease });
    } else {
      replaceAssistantPreview({
        title,
        kind: 'unsupported',
        error: t('assistants.contact.attachment.loadFailed'),
        lease: content.lease,
      });
    }
  }

  function beginAssistantPreview(
    title: string,
    initialKind: 'image' | 'text',
    load: (activeLane: ScopeLane, isStillCurrent: () => boolean) => Promise<void>,
  ) {
    const activeLane = lane.lane();
    if (!activeLane?.scope || !activeLane.current()) return;
    previewAbort?.abort();
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    previewAbort = ac;
    const isStillCurrent = () => mounted() && activeLane.current() && (!ac || !ac.signal.aborted);
    replaceAssistantPreview({ title, kind: initialKind, loading: true });
    void load(activeLane, isStillCurrent).catch(() => {
      if (isStillCurrent()) {
        replaceAssistantPreview({
          title,
          kind: 'unsupported',
          error: t('assistants.contact.attachment.loadFailed'),
        });
      }
    });
  }

  function openAssistantFilePreview(filePath: string, directory: string) {
    const resolved = resolveResourcePath(filePath, directory);
    const title = nameOf(resolved) || resolved;
    const kind = resourceKind(resolved);
    const media = kind === 'audio' || kind === 'video';
    if (media && sessionGallery.openLink(resolved, kind, resolved)) return;
    if (media || isDesktopSystemOpenPath(resolved)) {
      previewAbort?.abort();
      previewAbort = null;
      replaceAssistantPreview({
        title,
        kind: 'unsupported',
        localPath: resolved,
        error: t('filesView.binary.description'),
      });
      return;
    }
    const isImage = kind === 'image' || kind === 'svg';
    beginAssistantPreview(title, isImage ? 'image' : 'text', async (activeLane, isStillCurrent) => {
      if (isImage) {
        const raw = await bindResourceRead(activeLane.scope!, native)(resolved, generateId());
        applyResourcePreview(title, raw as ResourceContent, isStillCurrent);
        return;
      }
      const loaded = await loadDesktopFileContent(activeLane.request, resolved, directory || undefined);
      if (!isStillCurrent()) return;
      replaceAssistantPreview(
        loaded.kind === 'text'
          ? { title, kind: 'text', content: loaded.content }
          : {
              title,
              kind: 'unsupported',
              localPath: resolved,
              error: t('filesView.binary.description'),
            },
      );
    });
  }

  function openDesktopFile(filePath: string, directory: string, line?: number) {
    const resolved = resolveResourcePath(filePath, directory);
    if (assistantSurface()) {
      openAssistantFilePreview(resolved, directory);
      return;
    }
    if (props.onOpenFile && line === undefined && !props.target.remote) {
      props.onOpenFile(resolved, directory);
      return;
    }
    if (isSwarm) return;
    desktopOpenFileAtLocation({
      line: line === undefined ? undefined : Math.max(0, line - 1),
      title: nameOf(resolved),
      path: resolved,
      directory,
      ...(legacyHubRemote ? { remote: legacyHubRemote } : {}),
    });
  }

  function attachTurnWorkspaceLoader(
    source: Extract<ChangesSource, { kind: 'turn' }>,
    row: NativeBodyRow | undefined,
  ): Extract<ChangesSource, { kind: 'turn' }> {
    const activeLane = lane.lane();
    const secondary = row?.turn?.turnWorkspaceChanges;
    const directories = workspaceDirectories();
    return {
      ...source,
      ...(legacyHubRemote ? { remote: legacyHubRemote } : {}),
      loadFile: secondary?.length
        ? async path => {
            const file = secondary.find(i => i.file === path);
            if (!file) return undefined;
            if (!activeLane?.current() || !file.hasSlimParts) {
              throw new HistoricalDiffUnavailable('Historical diff body unavailable');
            }
            await chat.activityMaterialization.request(file.sourceMessageIds);
            if (!activeLane.current()) throw new Error('Historical diff source changed');
            const ids = new Set(file.sourceMessageIds);
            const entries = chat
              .visibleMessages()
              .filter(m => ids.has(m.id))
              .map(nativeMessageEntry);
            const full = collectTurnWorkspaceToolChanges(entries, source.directory, directories).find(
              i => i.absolutePath === file.absolutePath,
            );
            if (!full || full.hasSlimParts || entries.length !== ids.size) {
              throw new HistoricalDiffUnavailable('Historical diff body unavailable');
            }
            return workspaceTurnChange(full);
          }
        : undefined,
    };
  }

  function openDesktopTurnChanges(source: Extract<ChangesSource, { kind: 'turn' }>, row?: NativeBodyRow) {
    if (!lane.current()) return;
    desktopOpenTurnDiff(attachTurnWorkspaceLoader(source, row), t('contextPanel.mode.diff'));
  }

  function openDesktopDiff(filePath: string | undefined, directory: string) {
    if (filePath) {
      if (isSwarm) return;
      desktopOpenFileDiff(directory, filePath, false, legacyHubRemote);
      return;
    }
    if (props.onOpenDiff) props.onOpenDiff(directory);
    else desktopOpenRightSidebar('git', { toggle: false });
  }

  // Keep the latest settled/diff-bearing turn of the active session available for
  // the Diff workbench's ChangeScopeSelector ("Last turn"), matching Electron DiffView.
  effect(() => {
    if (!session || assistantSurface() || props.miniChat || !viewActive()) return;
    const active = desktopState.activeChat();
    if (!active || active.id !== props.target.id || active.directory !== props.target.directory) return;
    const rows = bodyRows();
    const dirs = workspaceDirectories();
    let latestRow: NativeBodyRow | undefined;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const turn = rows[i]?.turn;
      if (
        turn &&
        (turn.diffStats?.hasDiffs ||
          (turn.turnDiffFiles?.length ?? 0) > 0 ||
          (turn.changedFiles?.length ?? 0) > 0 ||
          (turn.turnWorkspaceChanges?.length ?? 0) > 0)
      ) {
        latestRow = rows[i];
        break;
      }
    }
    untracked(() => {
      if (!latestRow?.turn) {
        const cur = desktopState.latestTurnChanges();
        if (cur && cur.sessionID === props.target.id) desktopState.latestTurnChanges.set(null);
        return;
      }
      const turn = latestRow.turn;
      const cached = needsTurnChangesRead(turn)
        ? cachedTurnChanges(props.target, turnChangesCacheKey(turn))
        : undefined;
      const source = attachTurnWorkspaceLoader(
        {
          kind: 'turn',
          directory: props.target.directory,
          sessionID: props.target.id,
          messageID: turnChangesMessageID(turn),
          files: turnChangeRows(turn, props.target.directory, dirs, cached),
          revision: turnChangesSignature(turn),
        },
        latestRow,
      );
      const prev = desktopState.latestTurnChanges();
      if (
        prev &&
        prev.sessionID === source.sessionID &&
        prev.messageID === source.messageID &&
        prev.revision === source.revision &&
        prev.files.length === source.files.length
      ) {
        return;
      }
      desktopState.latestTurnChanges.set(source);
    });
  });

  cleanup(() => {
    if (props.miniChat) return;
    untracked(() => {
      const cur = desktopState.latestTurnChanges();
      if (cur && cur.sessionID === props.target.id) desktopState.latestTurnChanges.set(null);
    });
  });

  function openDesktopMarkdownLink(href: string) {
    const activeLane = lane.lane();
    if (!activeLane?.scope || !statusCurrent()) return;
    const sessionLink = markdownSessionLink(href);
    if (sessionLink) {
      const linkCurrent = () => statusCurrent() && activeLane.current() && lane.lane() === activeLane;
      if (remote) {
        void openScopedSessionLink(sessionLink, { current: linkCurrent, request: activeLane.request },
          session => desktopOpenSession(scopedChatTarget({ ...session, kind: 'session' })),
          () => showActionToast(t('sessions.toast.linkUnavailable'), 'error'));
      } else {
        void openDesktopSessionLink(sessionLink, desktopWindow, linkCurrent, 'markdown');
      }
      return;
    }
    const loopback = parseLoopbackHttpUrl(href);
    if (loopback) {
      if (isSwarm) return;
      desktopOpenBrowserTab(
        props.target.directory,
        t('contextPanel.mode.browser'),
        loopback.href,
        legacyHubRemote,
      );
      return;
    }
    const link = nativeMarkdownLink(href, props.target, activeLane.scope.hostID, app.connection()?.url);
    if (!link) return;
    if (link.kind === 'image') {
      if (sessionGallery.openLink(href, 'image')) return;
    } else if (link.kind === 'publicMedia' || link.kind === 'inlineMedia' || link.kind === 'remoteMedia') {
      const kind = resourceKind(link.name, link.kind === 'remoteMedia' ? '' : link.mime);
      if ((kind === 'image' || kind === 'video' || kind === 'audio') && sessionGallery.openLink(href, kind)) return;
      if (link.kind === 'publicMedia') void openUrl(link.url).catch(() => {});
      return;
    } else if (link.kind === 'file') {
      const kind = resourceKind(link.path);
      if ((kind === 'image' || kind === 'audio' || kind === 'video') && sessionGallery.openLink(href, kind, link.path)) return;
      openDesktopFile(link.path, props.target.directory, link.line);
      return;
    }
    if (link.kind === 'external') void openUrl(link.href).catch(() => {});
  }

  function openDesktopAttachment(file: Row) {
    const activeLane = lane.lane();
    if (!activeLane?.scope || !statusCurrent()) return;
    const source = nativeAttachmentSource(file, props.target, activeLane.scope.hostID, app.connection()?.url);
    if (!assistantSurface() && source.kind === 'file' && isDesktopSystemOpenPath(source.path)) {
      openDesktopFile(source.path, props.target.directory);
      return;
    }
    if (nativeAttachmentVideo(file) || nativeAttachmentAudio(file) || nativeAttachmentImage(file)) {
      if (sessionGallery.openFile(file)) return;
    }
    if (assistantSurface()) {
      const title = nativeAttachmentName(file) || t('assistants.contact.attachment.file');
      if (source.kind === 'direct') {
        const isImg = /^data:image\//i.test(source.src) || resourceKind(title, text(file.mime)) === 'image';
        if (isImg) {
          replaceAssistantPreview({
            title,
            kind: 'image',
            src: source.src,
            externalUrl: /^https?:/i.test(source.src) ? source.src : undefined,
          });
        } else if (/^https?:/i.test(source.src)) {
          void openUrl(source.src).catch(() => {});
        } else {
          replaceAssistantPreview({ title, kind: 'unsupported', error: t('assistants.contact.attachment.loadFailed') });
        }
        return;
      }
      if (source.kind === 'contact') {
        beginAssistantPreview(title, 'image', async (curLane, isStillCurrent) => {
          const raw = await bindContactAttachmentRead(curLane.scope!, native)(source.file, generateId());
          applyResourcePreview(title, raw as ResourceContent, isStillCurrent);
        });
        return;
      }
      if (source.kind === 'file') {
        openAssistantFilePreview(source.path, props.target.directory);
        return;
      }
      if (source.kind === 'publicMedia') {
        void openUrl(source.url).catch(() => {});
        return;
      }
      replaceAssistantPreview({ title, kind: 'unsupported', error: t('assistants.contact.attachment.loadFailed') });
      return;
    }

    if (source.kind === 'file') openDesktopFile(source.path, props.target.directory);
    else if (source.kind === 'direct' && /^https?:/.test(source.src)) {
      const loopback = parseLoopbackHttpUrl(source.src);
      if (loopback) {
        if (isSwarm) return;
        desktopOpenBrowserTab(
          props.target.directory,
          t('contextPanel.mode.browser'),
          loopback.href,
          legacyHubRemote,
        );
      } else {
        void openUrl(source.src).catch(() => {});
      }
    }
  }

  async function revertTurnChanges(messageID: string, stillVisible: () => boolean) {
    if (readOnlyPrompt() || chat.busy() || chat.sending() || chat.historyBusy()) return;
    const activeLane = lane.lane();
    if (!activeLane?.current()) return;
    const message = () => (stillVisible() ? chat.visibleMessages().find(item => item.id === messageID) : undefined);
    const options = history.props(message);
    const actions = createTranscriptActions(options);
    if (!message() || actions.pending() || !activeLane.current() || readOnlyPrompt()) return;
    try {
      await actions.revert(true);
    } catch (failure) {
      options.onError(failure);
    }
  }

  function adoptAttachmentPayload(
    payload: unknown,
    selection?: PasteSelectionRange,
    preCaptured?: ReturnType<NonNullable<typeof chat.captureAttachment>>,
  ): { adopted: boolean; truncated: boolean } {
    if (assistantSurface()) {
      const adoption = preCaptured ?? chat.captureAttachment?.();
      if (!adoption) return { adopted: false, truncated: false };
      const adopted = adoption.adopt(payload);
      const truncated = adoption.truncated?.() ?? false;
      if (adopted) {
        focusComposerNow();
        return { adopted: true, truncated };
      }
      adoption.retire();
      return { adopted: false, truncated };
    }
    const adoption = preCaptured ?? chat.captureAttachment?.(undefined, selection, { includeIconSlot: false });
    if (!adoption) return { adopted: false, truncated: false };
    const adopted = adoption.adopt(payload);
    const truncated = adoption.truncated?.() ?? false;
    if (!adopted) {
      adoption.retire();
      return { adopted: false, truncated };
    }
    const caret = adoption.caret();
    if (caret !== undefined) {
      composer.restoreFocusAndCaret(caret);
    } else {
      focusComposerNow();
    }
    return { adopted: true, truncated };
  }

  async function handlePickAttachment() {
    const scope = app.runtimeScope();
    if (!scope || readOnlyPrompt()) return;
    const remaining = remainingAttachmentSlots(untracked(chat.attachments).length);
    if (remaining <= 0) {
      showActionToast(t('chat.chatInput.toast.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }), 'info');
      return;
    }
    const operation = chat.captureOperation();
    const selection = composerSelection;
    const adoption = chat.captureAttachment?.(undefined, selection, { includeIconSlot: false });
    let adopted = false;
    try {
      const picked = await native('runtime.pickAttachment', {
        expectedHost: scope,
        mode: 'file',
        maxCount: remaining,
      });
      if (!picked) return;
      if (!operation.current()) {
        discardStagedResults(picked, scope);
        return;
      }
      const outcome = adoptAttachmentPayload(picked, selection, adoption);
      adopted = outcome.adopted;
      if (!adopted) {
        discardStagedResults(picked, scope);
        if (outcome.truncated) {
          showActionToast(t('chat.chatInput.toast.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }), 'info');
        }
      } else if (outcome.truncated) {
        showActionToast(t('chat.chatInput.toast.attachmentsTruncated', { max: MAX_DRAFT_ATTACHMENTS }), 'info');
      }
    } catch (failure) {
      if (operation.current()) {
        const msg = failure instanceof Error ? failure.message : String(failure);
        if (msg.includes('attachment_file_limit') || msg.includes('attachment_photo_limit')) {
          showActionToast(t('chat.chatInput.toast.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }), 'info');
        } else {
          showActionToast(t('chat.chatInput.toast.attachFileFailed'), 'error');
        }
      }
    } finally {
      if (!adopted) adoption?.retire();
    }
  }

  function applyPastedPaths(
    entries: readonly PastedPathEntry[],
    selection?: PasteSelectionRange,
    remoteTarget = false,
  ): PasteSelectionRange | undefined {
    const shellMode = !assistantSurface() && composer.isShellMode();
    const nextSel = insertPastedPaths({
      entries,
      selection,
      workspaceDirectory: props.target.directory,
      shellMode,
      insertReference:
        !remoteTarget && !assistantSurface() && !shellMode
          ? (candidate, start, end) => chat.insertReference(candidate, start, end)
          : undefined,
      getDraft: () => displayedDraft(),
      getReferenceCount: () => chat.references().length,
      setDraftText: next => {
        if (assistantSurface()) {
          setComposerText(next);
        } else {
          composer.handleChange(next);
        }
      },
    });
    if (nextSel) {
      composerSelection = nextSel;
      composerSelectionNonEmpty = false;
      if (assistantSurface()) {
        composerInputRef?.focus();
        composerInputRef?.setSelection(nextSel.start);
      } else {
        composer.restoreFocusAndCaret(nextSel.start);
      }
    }
    return nextSel;
  }

  async function handlePasteAttachment(event: PasteEvent) {
    const scope = app.runtimeScope();
    const remotePaste = isRemoteDesktopPasteTarget(untracked(app.connection), props.target.remote);
    const remaining = remainingAttachmentSlots(untracked(chat.attachments).length);
    const plan = planDesktopPaste(event, { remote: remotePaste, maxAttachments: remaining });
    if (!plan.hasFiles && plan.pathsToInsert.length === 0) {
      if (!readOnlyPrompt()) {
        if (plan.textToInsert) {
          dictation.cancelPendingInputHold();
          const currentDraft = displayedDraft();
          const pastedChips =
            !assistantSurface() && !composer.isShellMode()
              ? applyComposerPaste(
                  {
                    text: currentDraft,
                    references: displayingSubmittedDraft() ? [] : chat.references(),
                    files: displayedAttachments(),
                    selection: composerSelection ?? { start: currentDraft.length, end: currentDraft.length },
                  },
                  plan.textToInsert,
                  { sessions: remote ? undefined : untracked(app.sessions), includeIconSlot: false, pastedTextLabel: (index, count) => t('chat.chatInput.pastedTextReference', { index, count }) },
                )
              : null;
          if (pastedChips && chat.applyPastedContent(pastedChips)) {
            submittedComposer.set(null);
            composerSelection = { start: pastedChips.caret, end: pastedChips.caret };
            composerSelectionNonEmpty = false;
            composer.restoreFocusAndCaret(pastedChips.caret);
          } else if (composerInputRef) {
            composerInputRef.insertText(plan.textToInsert);
          } else {
            const spliced = splicePastedText(displayedDraft(), plan.textToInsert, composerSelection);
            composerSelection = spliced.selection;
            if (assistantSurface()) {
              setComposerText(spliced.text);
            } else {
              composer.handleChange(spliced.text);
            }
          }
        }
        if (plan.truncated) {
          showActionToast(t('chat.chatInput.toast.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }), 'info');
        } else if (plan.hasTooLarge) {
          showActionToast(t('chat.chatInput.toast.attachmentsTooLarge'), 'error');
        }
      }
      return;
    }
    if (readOnlyPrompt()) return;
    dictation.cancelPendingInputHold();
    let targetSelection = composerSelection;
    if (plan.textToInsert) {
      const currentDraft = displayedDraft();
      const pastedChips =
        !assistantSurface() && !composer.isShellMode()
          ? applyComposerPaste(
              {
                text: currentDraft,
                references: displayingSubmittedDraft() ? [] : chat.references(),
                files: displayedAttachments(),
                selection: composerSelection ?? { start: currentDraft.length, end: currentDraft.length },
              },
              plan.textToInsert,
              { sessions: remote ? undefined : untracked(app.sessions), includeIconSlot: false, pastedTextLabel: (index, count) => t('chat.chatInput.pastedTextReference', { index, count }) },
            )
          : null;
      if (pastedChips && chat.applyPastedContent(pastedChips)) {
        submittedComposer.set(null);
        targetSelection = { start: pastedChips.caret, end: pastedChips.caret };
        composerSelection = targetSelection;
        composerSelectionNonEmpty = false;
        composer.restoreFocusAndCaret(pastedChips.caret);
      } else {
        const spliced = splicePastedText(currentDraft, plan.textToInsert, composerSelection);
        targetSelection = spliced.selection;
        composerSelection = spliced.selection;
        if (assistantSurface()) {
          setComposerText(spliced.text);
        } else {
          composer.handleChange(spliced.text);
        }
      }
    }
    if (plan.pathsToInsert.length > 0) {
      targetSelection = applyPastedPaths(plan.pathsToInsert, targetSelection, remotePaste) ?? targetSelection;
    }
    if (!plan.hasFiles) {
      if (plan.truncated) {
        showActionToast(t('chat.chatInput.toast.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }), 'info');
      } else if (plan.hasTooLarge) {
        showActionToast(t('chat.chatInput.toast.attachmentsTooLarge'), 'info');
      }
      return;
    }
    if (!scope) return;
    const operation = chat.captureOperation();
    let adopted = false;
    let adoptedTruncated = false;
    try {
      const result = await stagePastedAttachments(event, scope, undefined, plan);
      if (!operation.current()) {
        discardStagedResults(result.staged, scope);
        return;
      }
      if (result.fallbackPaths.length > 0) {
        targetSelection = applyPastedPaths(result.fallbackPaths, targetSelection, remotePaste) ?? targetSelection;
      }
      if (result.staged.length > 0) {
        const selection = assistantSurface()
          ? undefined
          : clampPasteSelection(displayedDraft(), targetSelection);
        const outcome = adoptAttachmentPayload(result.staged, selection);
        adopted = outcome.adopted;
        adoptedTruncated = outcome.truncated;
        if (!adopted) {
          discardStagedResults(result.staged, scope);
        }
      }
      if (plan.truncated || result.truncated || adoptedTruncated) {
        showActionToast(
          t(adopted ? 'chat.chatInput.toast.attachmentsTruncated' : 'chat.chatInput.toast.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }),
          'info',
        );
      } else if (plan.hasTooLarge) {
        showActionToast(t('chat.chatInput.toast.attachmentsTooLarge'), 'info');
      }
    } catch (failure) {
      if (operation.current()) {
        const msg = failure instanceof Error ? failure.message : String(failure);
        showActionToast(
          t(
            msg.includes('attachment_too_large')
              ? 'chat.chatInput.toast.attachmentsTooLarge'
              : 'chat.chatInput.toast.clipboardAttachFailed',
          ),
          'error',
        );
      }
    }
  }

  async function dispatchChatMessage(sendOpts?: SendOptions): Promise<boolean> {
    const activeLane = lane.lane();
    if (readOnlyPrompt() || !activeLane?.current()) return false;
    const isShell = sendOpts?.inputMode === 'shell';
    const sourceDraft = displayedDraft();
    const quotes = session && !isShell && !sourceDraft.trimStart().startsWith('/')
      ? [...untracked(displayedQuotes)]
      : [];

    const sourceRevision = chat.draftRevision();
    const sourceAttachments = chat.attachments();
    const attachmentSource =
      !isShell && sourceAttachments.length
        ? composerAttachmentStrip?.measure().catch(() => null)
        : undefined;
    const quoteSource =
      !isShell && quotes.length > 0 && !sourceDraft.trim() && sourceAttachments.length === 0
        ? composerQuoteStrip?.measure().catch(() => null)
        : undefined;
    // Measured while the draft still shows: once it is hidden the editor shrinks to one line.
    const editorSource = !isShell ? composerInputRef?.measure().catch(() => null) : undefined;
    let capturedRevision: number | undefined;
    let presentedID: string | undefined;

    const stage = (
      messageID: string,
      body: string,
      draftRevision: number,
      files: Array<{ uri: string; name?: string } | ContactAttachmentDescriptor>,
    ) => {
      if (!activeLane.current() || presentedID === messageID) return;
      const message = outgoingMessage(messageID, body, files, sourceAttachments);
      if (!message) return;
      presentedID = messageID;
      clearTimeout(dispatchTimeout);
      const media = files.length > 0;
      const isCurrentDraft = draftRevision === chat.draftRevision();
      const fallbackSource =
        editorSource ??
        (isCurrentDraft ? composerInputRef?.measure().catch(() => null) : undefined);
      const primarySource = files.length > 0 ? attachmentSource : quoteSource;
      const source =
        draftRevision === sourceRevision
          ? primarySource && fallbackSource
            ? primarySource.then(rect => (rect && rect.bounds.size.height > 0 ? rect : fallbackSource))
            : (primarySource ?? fallbackSource)
          : undefined;
      const wasFollowing = untracked(scroll.following);
      const wasAtBottom = wasFollowing && untracked(scroll.distanceFromBottom) <= 4;
      batch(() => {
        // Send request fires immediately; when detached in older history, snap straight to the
        // bottom (animated: false) instead of a slow 300ms+ animated crawl so takeoff happens immediately.
        if (source) {
          sendFlight.begin(messageID, source, {
            sourceInset: media ? 0 : assistantSurface() ? 5 : 0,
            reserveRow: true,
            media,
            followToEnd: true,
            fromDetached: !wasAtBottom,
            duration: DESKTOP_CHAT_SEND_FLIGHT_DURATION_MS,
          });
        }
        submittedComposer.set(
          source && isCurrentDraft
            ? { id: messageID, revision: draftRevision, text: submittedComposer()?.text ?? chat.draft() }
            : null,
        );
        scroll.following.set(true);
        sendDispatch.set({
          message,
          draftRevision,
          attachments: files.length ? sourceAttachments : [],
          ...(quotes.length > 0 ? { quotes } : {}),
        });
      });
      if (!wasAtBottom) scroll.pinImmediately();
    };

    if (isShell) scroll.pinImmediately();

    const normalizedFirstDraft = displayedDraft().replace(/^(\s*)\/\u2003/, '$1/');
    const isNonMagicSlash = Boolean(slashCommand(normalizedFirstDraft) && !magicCommand(normalizedFirstDraft));
    const firstTurnWorkspaceContext =
      session && !isShell && !isNonMagicSlash && chat.messagesResolved() && chat.messages().length === 0
        ? resolveFirstTurnWorkspaceContext()
        : undefined;
    const basePrepare = sendOpts?.prepare;
    const prepare: SendOptions['prepare'] = firstTurnWorkspaceContext
      ? async input =>
          appendWorkspacePromptContext(
            await (basePrepare ? basePrepare(input) : compileNativePrompt(input, activeLane.request)),
            firstTurnWorkspaceContext,
          )
      : basePrepare;

    const ok = Boolean(await chat.send(shake({
      ...sendOpts,
      prepare: prepare || undefined,
      ...(quotes.length > 0 ? { quotes } : {}),
      onDraftCaptured: (revision, value, queuing) => {
        capturedRevision = revision;
        if (!isShell) submittedComposer.set({ revision, text: queuing ? '' : value });
      },
      ...(assistantSurface()
        ? { onContactPreview: stage, onContactDispatch: stage }
        : isShell
          ? {}
          : {
              onPromptPreview: i => stage(i.id, i.text, i.draftRevision, i.files),
              onPromptDispatch: i => {
                if (i.delivery === 'steer') stage(i.id, i.text, i.draftRevision, i.files);
              },
            }),
    })));
    if (ok && props.target.remote) desktopBumpRemoteCatalogSync();
    const held = submittedComposer();
    if (held && !held.id && held.revision === capturedRevision) submittedComposer.set(null);
    if (!activeLane.current()) return ok;
    if (!ok && chat.draftStatus() !== 'error') showChatActionFailure();
    if (!presentedID || sendDispatch()?.message.id !== presentedID) return ok;
    if (ok) {
      if (!assistantSurface()) keepDispatchUntilEcho();
    } else if (failedSend()?.id !== presentedID) {
      sendFlight.cancel();
      clearDispatch();
    }
    return ok;
  }
  dispatchChatMessageRef = dispatchChatMessage;

  async function handleSubmit(intent?: Pick<SendOptions, 'steerAfterAdmit'>) {
    const activeLane = lane.lane();
    if (readOnlyPrompt() || !activeLane?.current()) return;
    if (failedSend()) {
      if (!displayedDraft().trim() && !displayedAttachments().length && !displayedQuotes().length) retryFailedSend();
      else showActionToast(t('chat.chatInput.toast.resendFailedFirst'), 'info');
      return;
    }
    const trimmed = displayedDraft().trim();
    const quotes = session && !composer.isShellMode() ? untracked(displayedQuotes) : [];
    if (!trimmed && displayedAttachments().length === 0 && quotes.length === 0) return;
    if (assistantSurface()) {
      await dispatchChatMessage();
      return;
    }
    if (!trimmed && displayedAttachments().length === 0 && quotes.length > 0) {
      await dispatchChatMessage({ ...intent, inputMode: 'normal' });
      return;
    }
    await composer.submit(intent);
  }

  let prevComposerHeight = 0;
  function onComposerContainerLayout(height: number) {
    if (!untracked(viewActive) || !(height > 0)) return;
    setUi('composerHeight', height);
    if (
      (prevComposerHeight > 0 ? height > prevComposerHeight + 1 : untracked(ui.listRevealed)) &&
      untracked(scroll.following) &&
      !untracked(sendFlight.pending)
    ) {
      scroll.pinImmediately();
    }
    prevComposerHeight = height;
  }

  const emptySendFill = () => (p().dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.10)');

  function DesktopPickerPopover(pProps: {
    kind: 'agent' | 'model';
    width: number;
    height?: number;
    maxHeight?: number;
    contentTestID: string;
    trigger: JSX.Element;
  }) {
    const mountedPicker = signal(false);
    effect(() => {
      if (ui.pickerOpen() === pProps.kind && !untracked(mountedPicker)) {
        mountedPicker.set(true);
      }
    });
    return (
      <Popover
        open={ui.pickerOpen() === pProps.kind}
        placement="top"
        align="end"
        offset={6}
        margin={12}
        closeOnEscape
        closeOnPressOutside
        onOpenChange={e => {
          if (e.open) openPicker(pProps.kind);
          else closePicker(e.reason !== 'pressOutside' && e.reason !== 'backdropPress');
        }}
        onClose={handlePickerClosed}
        popupStyle={{
          ...desktopGlassPopoverStyle(18),
          width: pProps.width,
          maxWidth: '90%',
          ...(pProps.height !== undefined ? { height: pProps.height } : {}),
          ...(pProps.maxHeight !== undefined ? { maxHeight: pProps.maxHeight } : {}),
          overflow: 'hidden',
          flexDirection: 'column',
          ...DESKTOP_GLASS_POPOVER_TRANSITION,
        }}
        popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
        popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
        trigger={pProps.trigger}
      >
        <View
          testID={pProps.contentTestID}
          style={pProps.kind === 'model' ? { flex: 1, flexDirection: 'column' } : { width: '100%', flexDirection: 'column' }}
        >
          <If when={mountedPicker()}>
            <ChatModels
              target={props.target}
              active={() => ui.pickerOpen() === pProps.kind}
              initialTab={pProps.kind}
              embedded
              sessionSelection={{
                value: desktopSessionSelectionRow,
                ready: () => !!swarmChat || sessionMetaQuery.isReady() || !!meta.modelInfo().modelId,
                save: swarmChat?.saveSelection,
                loading: () => sessionMetaQuery.isLoading(),
                reload: refreshSessionMeta,
                onSaved: applySavedSessionSelection,
              }}
              onCycleAgent={dir => cycleAgent(dir)}
              onDone={() => {
                closePicker(true);
                void refreshSessionMeta();
              }}
            />
          </If>
        </View>
      </Popover>
    );
  }

  function DesktopComposerStopButton(bProps: { size: number; marginBottom?: number }) {
    return (
      <Button
        testID="desktop-composer-stop"
        accessibilityLabel={t('chat.chatInput.actions.stopGeneratingAria')}
        style={{
          width: bProps.size,
          height: bProps.size,
          borderRadius: bProps.size / 2,
          flexShrink: 0,
          ...(bProps.marginBottom ? { marginBottom: bProps.marginBottom } : {}),
          backgroundColor: p().foreground,
          borderWidth: 0,
          alignItems: 'center',
          justifyContent: 'center',
          ...desktopSpringTransition(),
        }}
        hoverStyle={desktopSendButtonHoverStyle()}
        activeStyle={DESKTOP_SEND_ACTIVE_STYLE}
        onPress={() => { void chat.stop(); }}
      >
        <View style={{ width: 9, height: 9, borderRadius: 2, backgroundColor: p().background }} />
      </Button>
    );
  }

  function DesktopComposerSendButton(bProps: {
    size: number;
    label: string;
    emptyBg: () => string;
    dimWhenDisabled?: boolean;
    marginBottom?: number;
  }) {
    const hovered = signal(false);
    let wake: ReturnType<typeof createMotion> | null = null;
    const wakeStyle = signal<ReturnType<typeof createMotion>['style'] | undefined>(undefined);
    let wasReady = untracked(canSendNow);
    effect(() => {
      const ready = canSendNow();
      if (!ready) hovered.set(false);
      const woke = ready && !wasReady;
      wasReady = ready;
      if (!woke || reduceMotion()) return;
      if (!wake) {
        wake = createMotion();
        wakeStyle.set(wake.style);
      }
      void wake.play(
        {
          keyframes: [
            { scale: 0.84 },
            { scale: 1.09, offset: 0.55 },
            { scale: 1 },
          ],
        },
        { duration: 260, easing: 'easeOut' },
      );
    });
    cleanup(() => wake?.stop());
    const playLaunchKick = () => {
      if (reduceMotion()) return;
      if (!wake) {
        wake = createMotion();
        wakeStyle.set(wake.style);
      }
      void wake.play(
        {
          keyframes: [
            { scale: 1, translateY: 0 },
            { scale: 0.9, translateY: -2.5, offset: 0.35 },
            { scale: 1.04, translateY: 0.5, offset: 0.72 },
            { scale: 1, translateY: 0 },
          ],
        },
        { duration: 200, easing: 'easeOut' },
      );
    };
    const sendLoading = () => chat.sending() && !sendDispatch() && !chat.pendingInboxAdmission();
    return (
      <View
        style={{
          ...(wakeStyle() ?? {}),
          width: bProps.size,
          height: bProps.size,
          flexShrink: 0,
          ...(bProps.marginBottom ? { marginBottom: bProps.marginBottom } : {}),
        }}
      >
        <Button
          testID="desktop-composer-send"
          accessibilityLabel={bProps.label}
          disabled={!canSendNow()}
          onMouseEnter={() => { if (canSendNow()) hovered.set(true); }}
          onMouseLeave={() => hovered.set(false)}
          style={{
            width: bProps.size,
            height: bProps.size,
            borderRadius: bProps.size / 2,
            backgroundColor: canSendNow() || sendLoading() ? p().foreground : bProps.emptyBg(),
            alignItems: 'center',
            justifyContent: 'center',
            ...(bProps.dimWhenDisabled ? { opacity: canSendNow() || sendLoading() ? 1 : 0.45 } : {}),
            ...desktopSpringTransition(),
          }}
          hoverStyle={canSendNow() ? desktopSendButtonHoverStyle() : undefined}
          activeStyle={canSendNow() ? DESKTOP_SEND_ACTIVE_STYLE : undefined}
          onPress={() => { playLaunchKick(); void handleSubmit(); }}
        >
          <If
            when={sendLoading()}
            else={
              <View
                style={{
                  pointerEvents: 'none',
                  transform: [{ translateY: hovered() && canSendNow() && !reduceMotion() ? -1 : 0 }],
                  ...desktopSpringTransition(),
                }}
              >
                <Icon name="arrow-up" size={15} color={canSendNow() ? p().background : p().mutedForeground} />
              </View>
            }
          >
            <DesktopSpinner size={14} color={p().background} />
          </If>
        </Button>
      </View>
    );
  }

  const showReadOnlySubagentBanner = () => session && !assistantSurface() && readOnlyPrompt() && !peerOffline();
  const reconnectButton = (compact: boolean) => (
    <Button testID="desktop-source-reconnect" disabled={reconnecting()} onPress={() => { void reconnectSource(true); }}
      style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, flexShrink: 0,
        paddingHorizontal: compact ? 11 : 17, height: compact ? 27 : 34, borderRadius: 17,
        backgroundColor: p().buttonSolid, opacity: reconnecting() ? 0.65 : 1 }}
      hoverStyle={{ backgroundColor: p().buttonSolidHover }} activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}>
      <Icon name="refresh" size={13} color={p().foreground} />
      <Text style={{ fontSize: compact ? 12 : 13, fontWeight: '500', color: p().foreground }}>
        {t(reconnecting() ? 'sessionAuth.sshExpired.reconnecting' : 'sessionAuth.sshExpired.reconnect')}
      </Text>
    </Button>
  );
  const swarmReadOnlyOffline = () => isSwarm && (props.swarmOffline?.() === true || readOnlyPrompt());
  const authorityRecovering = signal(false);
  const showAuthorityRetiredBanner = () =>
    mounted() &&
    viewActive() &&
    Boolean(app.connection()) &&
    (chat.authorityRetired() || !current());

  async function handleRecoverRetiredAuthority() {
    if (authorityRecovering()) return;
    authorityRecovering.set(true);
    try {
      const targetRemote = props.target.remote;
      if (targetRemote && !isSwarm) {
        const op = captureHostOperation();
        if (op.current()) {
          await op.request(`/api/hosts/${encodeURIComponent(targetRemote.hostId)}/connect`, 'POST').catch(() => {});
          const raw = await op.request('/api/hosts').catch(() => null);
          const catalog = record(raw);
          const hosts = Array.isArray(catalog.hosts) ? catalog.hosts.map(item => record(item)) : [];
          const matched = hosts.find(item => text(item.id) === targetRemote.hostId);
          const nextScope = text(matched?.scopeGeneration);
          const hubMatches = text(catalog.hubId) === targetRemote.hubId;
          const instanceMatches = text(matched?.instanceId) === targetRemote.instanceId;
          if (hubMatches && instanceMatches && nextScope && nextScope !== targetRemote.scopeGeneration) {
            const cur = untracked(desktopState.activeChat);
            if (
              cur?.kind === 'session' &&
              cur.id === props.target.id &&
              cur.directory === props.target.directory &&
              cur.remote?.hostId === targetRemote.hostId &&
              cur.remote?.hubId === targetRemote.hubId &&
              cur.remote?.instanceId === targetRemote.instanceId
            ) {
              const nextRemote = { ...cur.remote, scopeGeneration: nextScope };
              desktopState.activeChat.set({
                ...cur,
                remote: nextRemote,
                ...(cur.remoteProject ? { remoteProject: { ...cur.remoteProject, remote: nextRemote } } : {}),
              });
              desktopBumpRemoteCatalogSync();
              return;
            }
          }
        }
        desktopBumpRemoteCatalogSync();
      }
      desktopBumpSessionSync(props.target.id);
    } finally {
      if (mounted()) authorityRecovering.set(false);
    }
  }
  const readOnlyExecution = computed(() => {
    const messages = chat.messages();
    const resolved = resolveContextPanelSessionExecution(messages.map(info => ({ info })));
    const sessionRow = sessionMetaQuery.isReady() ? meta.sessionRow() : undefined;
    const sessionModel = sessionRow ? record(sessionRow.model) : undefined;
    const agentName = resolved.agentName || (sessionRow ? text(sessionRow.agent) || undefined : undefined);
    const providerId =
      resolved.providerId ||
      (sessionRow ? text(sessionModel?.providerID) || text(sessionRow.providerID) || undefined : undefined);
    const modelId =
      resolved.modelId ||
      (sessionRow ? text(sessionModel?.id) || text(sessionModel?.modelID) || text(sessionRow.modelID) || undefined : undefined);
    let variant: string | undefined;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (!m) continue;
      if (modelId && m.modelID && m.modelID !== modelId) continue;
      const v = text(m.variant) || text(record(m.contextRaw).variant);
      if (v) {
        variant = v;
        break;
      }
    }
    if (
      !variant &&
      sessionRow &&
      (!modelId || modelId === (text(sessionModel?.id) || text(sessionModel?.modelID) || text(sessionRow.modelID)))
    ) {
      variant = text(sessionModel?.variant) || text(sessionRow.variant) || undefined;
    }
    return { agentName, providerId, modelId, variant };
  });
  const readOnlyAgentLabel = () => {
    const name = readOnlyExecution().agentName;
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : '';
  };
  const readOnlyModelLabel = () => {
    const exec = readOnlyExecution();
    return turnModelName({ modelID: exec.modelId, providerID: exec.providerId });
  };
  const compactReadOnlySettings = () => ui.viewportWidth() > 0 && ui.viewportWidth() < 420;

  return (
    <View
      testID="desktop-chat-view"
      onFocusIn={() => chatFocused.set(true)}
      onFocusOut={() => chatFocused.set(false)}
      style={{
        flex: 1,
        position: 'relative',
        backgroundColor: assistantSurface() ? 'transparent' : props.miniChat ? desktopStageSurfaceColor() : 'transparent',
        flexDirection: 'column',
      }}
    >
      <If when={session && !assistantSurface() && !contextPanel() && viewActive()}>
        <ChatAmbientBackdrop
          sessionKey={() => props.target.id}
          modelHint={() => {
            const info = meta.modelInfo();
            if (info.modelId || info.providerId) {
              return { modelID: info.modelId, providerID: info.providerId };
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
          loading={() => chat.busy() || chat.sending() || firstSendPending() || (chat.streamingMessageIDs?.().size ?? 0) > 0}
          active={viewActive}
        />
      </If>
      <If when={!props.miniChat && viewActive()}>
        <DesktopChromeSlot
          slot="workspace.backdrop"
          active={viewActive}
          quiet
          containerStyle={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', overflow: 'hidden', pointerEvents: 'none' }}
        />
      </If>
      <If when={ui.forkStage()}>
        {stage => <NativeForkProgress stage={stage} current={() => current() && chat.active()} />}
      </If>

      {/* Virtualized Transcript List powered by NSH's full turn-grouped transcript engine */}
      <View
        style={{ flex: 1, position: 'relative' }}
        onLayout={e => {
          if (!untracked(viewActive)) return;
          const width = e.bounds.size.width;
          const height = e.bounds.size.height;
          if (height > 0 && Math.abs(height - untracked(ui.viewportHeight)) > 1) {
            setUi('viewportHeight', height);
          }
          if (width > 0 && Math.abs(width - untracked(ui.viewportWidth)) > 1) {
            setUi('viewportWidth', width);
          }
        }}
      >
        <If when={openingHistory() && ui.skeletonDelayReady()}>
          <If
            when={remote && !assistantSurface()}
            else={() => (
              <DesktopTranscriptSkeleton
                assistantSurface={assistantSurface()}
                contextPanel={contextPanel()}
                miniChat={props.miniChat}
                bottomInset={ui.composerHeight()}
                maxWidth={chatMaxWidth()}
                paddingInline={chatPaddingInline()}
                rightReserve={workStatusReserve()}
              />
            )}
          >
            <DesktopConnectingState
              overlay
              testID="desktop-chat-opening-connecting-state"
              bottomInset={ui.composerHeight()}
              rightReserve={workStatusReserve()}
              title={
                props.target.remoteProject?.hostLabel
                  ? t('desktopHostSwitcher.startup.connectingTo', { host: props.target.remoteProject.hostLabel })
                  : t('remoteProjects.state.connecting')
              }
            />
          </If>
        </If>

        <If when={emptyOffline()}>
          <View testID="desktop-source-offline-empty" style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, paddingLeft: 24, paddingRight: 24 + workStatusReserve() }}>
            <Image accessible={false} src={buildWelcomeGreetingArtworkUri('source-offline', p())} style={{ width: 144, height: 104, objectFit: 'contain', marginBottom: 6 }} />
            <Text style={{ fontSize: 17, fontWeight: '600', textAlign: 'center', color: p().foreground }}>
              {t('chat.source.offline', { device: props.target.remoteProject?.hostLabel || t('remoteProjects.unknown') })}
            </Text>
            <Text style={{ fontSize: 13, lineHeight: 20, textAlign: 'center', color: p().mutedForeground, maxWidth: 360, marginBottom: 5 }}>
              {t(reconnectFailed() ? 'chat.source.check' : 'chat.source.wait')}
            </Text>
            {reconnectButton(false)}
          </View>
        </If>
        <If when={coldHistoryError() && !emptyOffline()}>
          <View
            testID="desktop-chat-history-error"
            style={{
              flex: 1,
              alignItems: 'center',
              justifyContent: 'center',
              paddingLeft: chatPaddingInline(),
              paddingRight: chatPaddingInline() + workStatusReserve(),
              paddingTop: tallHeader() ? 120 : contextPanel() ? 16 : 64,
              paddingBottom: ui.composerHeight(),
              gap: 10,
            }}
          >
            <View
              style={{
                width: 40,
                height: 40,
                borderRadius: 20,
                backgroundColor: p().muted,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Icon name="error-warning" size={20} color={p().error} />
            </View>
            <Text role="alert" style={{ fontSize: 15, fontWeight: '600', color: p().foreground, textAlign: 'center' }}>
              {t(session ? 'chat.history.loadFailedTitle' : 'assistants.contact.loadFailed')}
            </Text>
            <If when={session}>
              <Text style={{ fontSize: 13, color: p().mutedForeground, textAlign: 'center', maxWidth: 360 }}>
                {t('chat.history.loadFailedDescription')}
              </Text>
            </If>
            <Button
              testID="desktop-chat-history-retry"
              style={{
                marginTop: 6,
                height: 34,
                paddingHorizontal: 16,
                borderRadius: 10,
                backgroundColor: p().buttonSolid,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().buttonSolidHover }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => { void chat.load(false, ['messages']); }}
            >
              <Icon name="refresh" size={14} color={p().foreground} />
              <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>{t('chat.history.retry')}</Text>
            </Button>
          </View>
        </If>

        <If when={!openingHistory() && !coldHistoryError()}>
          <View
            style={{ flex: 1, position: 'relative', ...contentRevealMotion.style }}
            onLayout={() => { if (untracked(viewActive)) scheduleListReveal(); }}
          >
                <List
                  ref={r => {
                    if (!r) listContentHeight = undefined;
                    setUi('listRef', r);
                    sendFlight.transcriptRef(r);
                    if (r && !untracked(openingHistory) && !untracked(ui.listRevealed)) scheduleListReveal();
                  }}
                  testID="desktop-chat-transcript"
                  style={{ flex: 1 }}
                  estimatedItemSize={120}
                  scrollEventThrottle={platform.os === 'android' ? 32 : undefined}
                  initialScrollAtEnd={!restoreDetachedSnapshot}
                  maintainVisibleContentPosition={scroll.maintainVisibleContentPosition()}
                  onContentSizeChange={event => {
                    const height = event.size.height;
                    const prev = listContentHeight;
                    if (prev !== undefined && Math.abs(height - prev) < 0.5) return;
                    listContentHeight = height;
                    if (untracked(viewActive)) scroll.onContentSizeChange(height);
                    if (prev !== undefined) replyStatusPresentation?.heightChanged();
                  }}
                  onLayout={e => {
                    if (untracked(viewActive) && e.bounds.size.height > 0) {
                      listViewportHeight = e.bounds.size.height;
                      scroll.onViewportLayout(e.bounds.size.height);
                    }
                  }}
                  onScroll={e => {
                    scroll.onScroll(e);
                    if (!untracked(scroll.following) && untracked(sendFlight.pending)) sendFlight.cancel();
                    speechFollow.onScroll(e);
                    transcriptFind.onScroll(e);
                    if (untracked(textSelection.open)) textSelection.dismiss();
                  }}
                  onWheel={() => {
                    transcriptFind.onUserScroll();
                  }}
                  onScrollDragStart={() => {
                    scroll.onScrollDragStart();
                    if (untracked(sendFlight.pending)) sendFlight.cancel();
                    speechFollow.onTouchStart();
                    speechFollow.pause();
                    transcriptFind.onUserScroll();
                  }}
                  onScrollDragEnd={() => {
                    scroll.onScrollDragEnd();
                    speechFollow.onTouchEnd();
                  }}
                  onMomentumStart={scroll.onMomentumStart}
                  onMomentumEnd={scroll.onMomentumEnd}
                  onScrollEnd={e => {
                    scroll.onScrollEnd(e);
                  }}
                  onLoadMoreAtStart={() => {
                    if (
                      !openingHistory() &&
                      ui.listRevealed() &&
                      canLoadOlder() &&
                      !chat.historyError() &&
                      !untracked(transcriptFind.isProgrammaticScroll)
                    ) {
                      void loadOlderMessages(true);
                    }
                  }}
                  viewabilityConfig={promptNavigatorViewabilityConfig}
                  onViewableItemsChange={info => {
                    if (!untracked(promptNavigatorAvailable)) return;
                    const next = new Set<string>();
                    for (const token of info.viewableItems) {
                      if (token.isViewable && typeof token.key === 'string') {
                        next.add(token.key);
                      }
                    }
                    const prev = untracked(visibleRowKeys);
                    if (prev.size === next.size) {
                      let same = true;
                      for (const key of next) {
                        if (!prev.has(key)) { same = false; break; }
                      }
                      if (same) return;
                    }
                    visibleRowKeys.set(next);
                  }}
                  each={historyList.keys()}
                  keyExtractor={key => key}
                  header={() => (
                    <View
                      style={{
                        alignItems: 'center',
                        paddingRight: workStatusReserve(),
                        paddingTop: tallHeader() ? 120 : contextPanel() ? 16 : 64,
                      }}
                    >
                      <View style={{ width: '100%', maxWidth: chatMaxWidth(), paddingHorizontal: chatPaddingInline() }} />
                    </View>
                  )}
                  footer={() => (
                    <View
                      style={{
                        alignItems: 'center',
                        paddingRight: workStatusReserve(),
                      }}
                    >
                      <View
                        style={{
                          width: '100%',
                          maxWidth: chatMaxWidth(),
                          paddingHorizontal: chatPaddingInline(),
                          alignSelf: 'center',
                        }}
                      >
                        <If when={session}>
                          <SessionReplyMotionTail
                            motion={replyMotion}
                            enabled={ui.listRevealed() && (!latestIsReply() || enteringSessionReplyKey === latestRowKey())}
                            gap={pendingTailHeader() || (statusInListFooter() && statusBelowRows()) ? 32 : 0}
                          >
                            <If when={!!pendingTailHeader() || (statusInListFooter() && statusBelowRows())}>
                              <View
                                style={{
                                  opacity: sendFlight.hidesPostFlightChrome() ? 0 : 1,
                                  ...(sendFlight.hidesPostFlightChrome() || reduceMotion()
                                    ? {}
                                    : { transitionProperty: 'opacity', transitionDuration: '180ms' as const, transitionTimingFunction: 'ease-out' }),
                                }}
                                accessibilityElementsHidden={sendFlight.hidesPostFlightChrome()}
                              >
                                <If when={pendingTailHeader()}>
                                  {row => (
                                    <NativeTurnHeader
                                      message={turnHeader(row())}
                                      modelName={turnModelName(turnHeader(row()))}
                                      identityKey={row().turn?.turnId}
                                    />
                                  )}
                                </If>
                                <If when={statusInListFooter()}>
                                  <NativeSessionReplyStatus
                                    presentation={replyStatusPresentation!}
                                    current={() => statusCurrent() && !sendFlight.hidesPostFlightChrome() && !replyStatusPresentation!.hidden()}
                                    abortPrompt={showTranscriptAbortPrompt}
                                  />
                                </If>
                              </View>
                            </If>
                          </SessionReplyMotionTail>
                        </If>
                        <If when={assistantSurface()}>
                          <SessionReplyMotionTail motion={replyMotion} enabled={ui.listRevealed()} gap={0}>
                            <If when={chat.active() && chat.busy() && !chat.sending()}>
                              <AssistantProcessing
                                bot={resolvedContactBot()}
                                active={chat.active()}
                                pauseAvatar={!!sendFlight.pending()}
                              />
                            </If>
                          </SessionReplyMotionTail>
                        </If>
                        <View
                          style={{ paddingTop: 8 }}
                          onFocusIn={() => {
                            if (!props.miniChat && !contextPanel()) desktopClearSidebarEnterRename(effectiveWindowId);
                          }}
                        >
                          <BlockingRequests
                            chat={chat}
                            delegation={session && !remote}
                            onNotice={m => {
                              if (current() && viewActive()) {
                                showActionToast(
                                  m.title,
                                  m.kind === 'error' ? 'error' : m.kind === 'success' ? 'success' : 'info',
                                );
                              }
                            }}
                          />
                        </View>
                        <View
                          testID="desktop-transcript-composer-inset"
                          style={{ height: sendFlight.composerInset() + (assistantSurface() ? 16 : 24) }}
                        />
                      </View>
                    </View>
                  )}
                >
                  {key => {
                    const observedRow = historyList.observe(key);
                    return (
                      <If when={observedRow()}>
                        {row => {
                          const item = () => row().tail;
                          const streaming = computed(() => chat.streamingMessageIDs().has(item().id));
                          const floor = createStreamingHeightFloor(streaming, () => row().key, () => item().id);
                          const working = () => row().isLastTurn && chat.busy();
                          const presentation = computed(() =>
                            session ? nativeRowTurnPresentation(row(), working()) : undefined,
                          );
                          const hasTurnHeader = () =>
                            row().head.role === 'assistant' && presentation()?.header === true;
                          const hasPendingHeader = () =>
                            session && latestRowKey() !== row().key && pendingHeaders().has(row().head.id);
                          const hasReplyFooter = () => session && presentation()?.footer === true;
                          const followedByStatus = () => latestIsReply() && latestRowKey() === row().key && statusBelowRows() && !hasReplyFooter();
                          const cardTurn = () =>
                            session &&
                            nativeAppearance.current()?.showTurnChangedFiles !== false &&
                            presentation()?.changes
                              ? row().turn
                              : undefined;
                          const isRestart = () => isRestartNotice(nativeMessageEntry(row().head).info);
                          const nextRowKey = computed(() => {
                            if (!session) return '';
                            const currentRow = row();
                            if (
                              currentRow.head.role === 'user' &&
                              !isRestartNotice(nativeMessageEntry(currentRow.head).info)
                            ) {
                              return '';
                            }
                            const keys = historyList.keys();
                            const idx = historyList.indexOf(currentRow.key);
                            return idx !== undefined && idx + 1 < keys.length ? keys[idx + 1]! : '';
                          });
                          const nextObservedRow = session ? historyList.observe(nextRowKey) : undefined;
                          const gap = computed(() => {
                            if (!session) return 0;
                            const currentRow = row();
                            const keys = historyList.keys();
                            const idx = historyList.indexOf(currentRow.key);
                            if (idx === undefined) return 0;
                            const isTail = idx === keys.length - 1;
                            if (currentRow.head.role === 'user' && !isRestart()) {
                              return session && nativeUserActionsVisible(currentRow) ? 24 : 28;
                            }
                            if (isTail && suppressTailGap()) return 0;
                            if (isTail) return 32;
                            const next = nextObservedRow?.();
                            if (
                              next &&
                              ((next.turn && next.turn === currentRow.turn) ||
                                isRestartNotice(nativeMessageEntry(next.head).info))
                            ) {
                              return 0;
                            }
                            return 32;
                          });
                          const isUserRow = () => session && nativeUserActionsVisible(row());
                          const tracksRowHover = () => isUserRow() || (session && row().head.role === 'assistant');
                          const rowHovered = signal(false);
                          const rowHoverArmed = signal(false);
                          const userActionsMounted = () =>
                            rowHoverArmed() ||
                            rowHovered() ||
                            rowHistory.stagedEdit?.() === item().id ||
                            rowHistory.committingEdit?.() === item().id;
                          const rowID = () => row().key;
                          const provisionalActions = () =>
                            item().role === 'user' &&
                            (sendFlight.hidden(item().id) || optimisticMessage()?.id === item().id);
                          const concealedActions = () => item().role === 'user' && sendFlight.hidden(item().id);
                          const entering = () => {
                            const id = rowID();
                            if (!session) return enteringContactRows.has(id);
                            if (enteringSessionReply === id) {
                              enteringSessionReply = undefined;
                              return true;
                            }
                            return false;
                          };
                          const trackRow = () => {
                            if (!ui.historyPrimed() || !ui.listRevealed()) return false;
                            const id = rowID();
                            if (!session) return entering() || (row().head.role === 'assistant' && latestRowKey() === id);
                            const isTracked = (historyList.indexOf(id) ?? -1) >= replyTrackStart();
                            return isTracked && !chat.initialHistoryPending() && !sendFlight.locksRow(id);
                          };
                          const sender = () => {
                            if (!assistantSurface()) return {};
                            const message = row().head.contextRaw;
                            const peerID = message?.role === 'peer' ? text(message.fromAssistantID) : '';
                            return peerID
                              ? app.bots().find(bot => text(bot.id) === peerID) ?? {
                                  id: peerID,
                                  name: text(message?.fromAssistantName),
                                }
                              : resolvedContactBot();
                          };
                          const renderActions = (footer?: { followsChanges: boolean }) => (
                            <NativeMessageActions
                              desktop
                              history={rowHistory}
                              message={item}
                              speech={props.miniChat ? undefined : speech}
                              tps={presentation()?.tps}
                              duration={presentation()?.duration}
                              timestamp={footer ? formatAssistantFooterTimestamp(item().time) : undefined}
                              timestampVisible={footer ? rowHovered() : undefined}
                              provisional={provisionalActions()}
                              concealed={concealedActions()}
                              class={
                                footer
                                  ? footer.followsChanges
                                    ? 'pt-1.5 pb-2 justify-center'
                                    : 'pt-0.5 pb-2 justify-center'
                                  : undefined
                              }
                              style={footer ? { minHeight: footer.followsChanges ? 38 : 36, marginLeft: -5 } : undefined}
                            />
                          );

                          return (
                            <NativeSendFlightRow
                              flight={sendFlight}
                              id={row().head.id}
                              hasAttachments={row().head.role === 'user' && row().head.files.length > 0}
                              render={measure => (
                                <SessionReplyMotionRow
                                  motion={replyMotion}
                                  rowKey={rowID()}
                                  track={trackRow()}
                                  translationPaused={nativeMessageRole(row().head) === 'compaction' || sendFlight.media(rowID())}
                                  entering={entering()}
                                  gap={gap()}
                                >
                                  <View
                                    style={{
                                      flexShrink: 0,
                                      minHeight: floor.minHeight(),
                                      alignItems: 'center',
                                      paddingRight: workStatusReserve(),
                                    }}
                                    onLayout={
                                      streaming() || sendFlight.reserves(row().head.id)
                                        ? event => {
                                            const height = event.bounds.size.height;
                                            measure(height + gap());
                                            floor.measure(height);
                                          }
                                        : undefined
                                    }
                                    onMouseEnter={
                                      tracksRowHover()
                                        ? () => {
                                            if (!untracked(rowHoverArmed)) rowHoverArmed.set(true);
                                            rowHovered.set(true);
                                          }
                                        : undefined
                                    }
                                    onMouseLeave={tracksRowHover() ? () => rowHovered.set(false) : undefined}
                                  >
                                    <View
                                      class={
                                        !session
                                          ? ''
                                          : item().role === 'user' && !isRestart()
                                            ? 'pt-2'
                                            : row().head.role === 'assistant' || isRestart()
                                              ? ''
                                              : 'gap-2'
                                      }
                                      style={{
                                        width: '100%',
                                        maxWidth: chatMaxWidth(),
                                        paddingHorizontal: chatPaddingInline(),
                                        alignSelf: 'center',
                                        minWidth: 0,
                                      }}
                                    >
                                      <If when={hasTurnHeader()}>
                                        <NativeTurnHeader
                                          message={turnHeader(row())}
                                          modelName={turnModelName(turnHeader(row()))}
                                          identityKey={row().turn?.turnId}
                                        />
                                      </If>

                                      {(() => {
                                        const body = (
                                          <NativeTranscriptBody
                                            row={row()}
                                            searchHighlight={transcriptFind.rowHighlight(row().key)}
                                            sessionGallery={sessionGallery.gallery}
                                            rowOrder={historyList.indexOf(row().key) ?? 0}
                                            sendFlight={sendFlight}
                                            stagedAttachmentPreview={optimisticMessage()?.id === row().head.id}
                                            userSendState={userSendState(row().head.id)}
                                            onRetrySend={retryFailedSend}
                                            containerWidth={ui.columnWidth}
                                            sessions={remote ? undefined : () => app.sessions()}
                                            speech={props.miniChat ? undefined : speech}
                                            speechFollow={props.miniChat ? undefined : speechFollow}
                                            autoRead={props.miniChat ? undefined : autoRead}
                                            autoReadScope={autoReadScope()}
                                            contactBot={assistantSurface() ? resolvedContactBot() : undefined}
                                            live={working()}
                                            streaming={streaming()}
                                            streamFadeInitial={ui.listRevealed()}
                                            activityMaterialization={chat.activityMaterialization}
                                            collapsibleUserMessages={deviceChatPreferences()?.collapsibleUserMessages ?? null}
                                            renderCard={card =>
                                              remote ? (
                                                <></>
                                              ) : (
                                                <DesktopContactCard
                                                  card={card}
                                                  contact={assistantSurface()}
                                                  branches={contactBranches}
                                                  operation={lane.lane}
                                                  current={statusCurrent}
                                                  fallbackDirectory={props.target.directory}
                                                />
                                              )
                                            }
                                            target={props.target}
                                            current={statusCurrent}
                                            hasTurnHeader={hasTurnHeader()}
                                            trailingReplyChrome={
                                              session &&
                                              row().head.role === 'assistant' &&
                                              (followedByStatus() || (hasReplyFooter() && !cardTurn()))
                                            }
                                            retained={rowDisclosures}
                                            compactionDisclosure={compactionDisclosure()}
                                            activityChoice={ui.activityChoices()[row().turn?.turnId ?? row().key]}
                                            onToggleActivity={(turnID, expanded) => {
                                              const present = new Set(
                                                coldOpeningRows().map(entry => entry.turn?.turnId ?? entry.key),
                                              );
                                              setUi('activityChoices', prev => ({
                                                ...Object.fromEntries(Object.entries(prev).filter(([k]) => present.has(k))),
                                                [turnID]: expanded,
                                              }));
                                            }}
                                            onActivityCollapsingChange={collapsing => replyMotion.setDirectShrink(rowID(), collapsing)}
                                            childExecuting={id => chat.sessionWork().executing.has(id)}
                                            onOpenChat={target => openSubagentTarget(target)}
                                            onOpenFile={(filePath, target, line) => openDesktopFile(filePath, target.directory, line)}
                                            onOpenReadImageFile={(filePath, directory) => {
                                              if (!sessionGallery.openReadImage(filePath)) openDesktopFile(filePath, directory);
                                            }}
                                            onOpenDiff={(filePath, target, messageID, files) => {
                                              if (target.kind !== 'session') {
                                                openDesktopDiff(filePath, target.directory);
                                                return;
                                              }
                                              const turn = row().turn;
                                              openDesktopTurnChanges(
                                                {
                                                  kind: 'turn',
                                                  directory: target.directory,
                                                  sessionID: target.id,
                                                  messageID: turn ? turnChangesMessageID(turn) : messageID,
                                                  files,
                                                  path: filePath,
                                                  ...(legacyHubRemote ? { remote: legacyHubRemote } : {}),
                                                },
                                                row(),
                                              );
                                            }}
                                            onOpenAttachment={openDesktopAttachment}
                                            onOpenLink={openDesktopMarkdownLink}
                                            onQuoteSelection={
                                              session && !assistantSurface() ? textSelection.onQuoteSelection : undefined
                                            }
                                            onOpenSkill={
                                              remote
                                                ? undefined
                                                : name =>
                                                    desktopOpenSettings({
                                                      page: 'skills.installed',
                                                      entity: name,
                                                      directory: props.target.directory,
                                                    })
                                            }
                                            onOpenSession={openReferencedSession}
                                          />
                                        );
                                        if (!untracked(assistantSurface)) return body;
                                        return (
                                          <AssistantTranscriptRow
                                            enabled={assistantSurface()}
                                            outgoing={row().head.role === 'user' && row().head.contextRaw?.role !== 'peer'}
                                            bot={sender()}
                                            active={chat.active()}
                                            pauseAvatar={!!(assistantSurface() && sendFlight.pending())}
                                            date={row().contact?.date}
                                            joinedBefore={row().contact?.joinedBefore}
                                            joinedAfter={row().contact?.joinedAfter}
                                            failed={!!row().head.error}
                                          >
                                            {body}
                                          </AssistantTranscriptRow>
                                        );
                                      })()}

                                  <If when={isUserRow() || (assistantSurface() && failedMessageID() === row().head.id)}>
                                    <If
                                      when={failedMessageID() === row().head.id}
                                      else={
                                        <View
                                          style={{
                                            marginTop: 4,
                                            minHeight: 24,
                                            opacity: concealedActions() ? 0 : rowHovered() ? 1 : 0,
                                            pointerEvents: concealedActions() ? 'none' : 'auto',
                                            transitionProperty: 'opacity',
                                            transitionDuration: '150ms',
                                            transitionTimingFunction: 'ease-out',
                                          }}
                                        >
                                          <If when={userActionsMounted()}>
                                            {renderActions()}
                                          </If>
                                        </View>
                                      }
                                    >
                                      <View style={{ marginTop: 4 }}>
                                        <NativeFailedUserActions
                                          message={item}
                                          editDisabled={!canEditFailedSend()}
                                          onEdit={editFailedSend}
                                        />
                                      </View>
                                    </If>
                                  </If>

                                  <If when={hasPendingHeader()}>
                                    <View style={{ marginTop: isUserRow() ? 24 : 28 }}>
                                      <NativeTurnHeader
                                        message={turnHeader(row())}
                                        modelName={turnModelName(turnHeader(row()))}
                                        identityKey={row().turn?.turnId}
                                      />
                                    </View>
                                  </If>

                                  <If
                                    when={
                                      session &&
                                      hasNativeTurnErrorSource(
                                        row(),
                                        row().isLastTurn && chat.active() && !readOnlyPrompt()
                                          ? chat.executionError()
                                          : undefined,
                                      )
                                    }
                                  >
                                    <NativeTurnInterruption
                                      row={row()}
                                      executionError={
                                        row().isLastTurn && chat.active() && !readOnlyPrompt()
                                          ? chat.executionError()
                                          : undefined
                                      }
                                    />
                                    <NativeTurnError
                                      row={row()}
                                      executionError={
                                        row().isLastTurn && chat.active() && !readOnlyPrompt()
                                          ? chat.executionError()
                                          : undefined
                                      }
                                    />
                                  </If>

                                  <If when={cardTurn()}>
                                    {turn => (
                                      <View class={row().head.role === 'assistant' ? 'mt-2' : ''}>
                                        <NativeTurnChangesCard
                                          turn={turn()}
                                          disclosure={rowDisclosures(`changes:${turn().turnId}`, () => signal(false))}
                                          target={props.target}
                                          directories={workspaceDirectories()}
                                          operation={lane.lane}
                                          onOpen={source => openDesktopTurnChanges(source, row())}
                                          onRevert={
                                            readOnlyPrompt()
                                              ? undefined
                                              : messageID => {
                                                  const snapshot = turn();
                                                  const signature = turnChangesSignature(snapshot);
                                                  return revertTurnChanges(messageID, () => {
                                                    const visible = cardTurn();
                                                    return (
                                                      !!visible &&
                                                      visible.turnId === snapshot.turnId &&
                                                      turnChangesSignature(visible) === signature
                                                    );
                                                  });
                                                }
                                          }
                                          revertDisabled={chat.busy() || chat.sending() || chat.historyBusy()}
                                        />
                                      </View>
                                    )}
                                  </If>

                                  <If when={session && followedByStatus() && row().head.role === 'assistant'}>
                                    <NativeSessionReplyStatus
                                      presentation={replyStatusPresentation!}
                                      current={() => statusCurrent() && !replyStatusPresentation!.hidden()}
                                      abortPrompt={showTranscriptAbortPrompt}
                                    />
                                  </If>

                                  <If when={hasReplyFooter()}>
                                    {() => {
                                      const id = untracked(rowID);
                                      const animate =
                                        untracked(ui.historyPrimed) &&
                                        untracked(ui.listRevealed) &&
                                        !settledFooterOnLoad.has(id) &&
                                        !animatedFooterKeys.has(id);
                                      return (
                                        <DesktopEnterMotion
                                          animate={animate}
                                          keyframes={FOOTER_FADE_KEYFRAMES}
                                          duration={350}
                                          onAnimate={() => animatedFooterKeys.add(id)}
                                        >
                                          {renderActions({ followsChanges: !!cardTurn() })}
                                        </DesktopEnterMotion>
                                      );
                                    }}
                                  </If>
                                </View>
                              </View>
                            </SessionReplyMotionRow>
                              )}
                            />
                          );
                        }}
                      </If>
                    );
                  }}
                </List>
          <If
            when={
              assistantSurface() &&
              coldOpeningRows().length === 0 &&
              !chat.loading() &&
              !chat.more() &&
              !chat.error()
            }
          >
            <View
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                alignItems: 'center',
                justifyContent: 'center',
                paddingHorizontal: 24,
                paddingTop: tallHeader() ? 120 : 64,
                paddingBottom: ui.composerHeight() + 24,
                pointerEvents: 'box-none',
              }}
            >
              <View
                testID="desktop-assistant-empty-card"
                style={{
                  width: '100%',
                  maxWidth: 360,
                  borderRadius: DESKTOP_GEOMETRY.assistantPanelRadius,
                  backgroundColor: p().dark ? '#272727' : '#F7F7F7',
                  paddingHorizontal: 28,
                  paddingVertical: 24,
                  alignItems: 'center',
                  gap: 10,
                  ...(platform.os === 'android'
                    ? {}
                    : { boxShadow: p().dark ? 'none' : '0 3px 10px rgba(33, 33, 33, 0.14)' }),
                }}
              >
                <LazyAssistantAvatar
                  bot={resolvedContactBot()}
                  size={48}
                  blinkOnMount={2}
                  interactive
                  followPointer
                  active={chat.active() && viewActive()}
                  testID="desktop-assistant-empty-avatar"
                />
                <Text style={{ fontSize: 15, fontWeight: '600', color: p().foreground, textAlign: 'center' }}>
                  {t('assistants.conversation.emptyTitle', {
                    name: text(resolvedContactBot().name) || props.target.title || t('assistants.title'),
                  })}
                </Text>
                <Text style={{ fontSize: 13, lineHeight: 20, color: p().mutedForeground, textAlign: 'center' }}>
                  {t('assistants.contact.empty')}
                </Text>
              </View>
            </View>
          </If>
          <If
            when={
              !assistantSurface() &&
              coldOpeningRows().length === 0 &&
              chat.loading() &&
              !chat.error()
            }
          >
            <DesktopConnectingState
              overlay
              testID="desktop-chat-connecting-state"
              bottomInset={ui.composerHeight()}
              rightReserve={workStatusReserve()}
              title={
                props.target.remote
                  ? (props.target.remoteProject?.hostLabel
                      ? t('desktopHostSwitcher.startup.connectingTo', { host: props.target.remoteProject.hostLabel })
                      : t('remoteProjects.state.connecting'))
                  : t('common.loading')
              }
            />
          </If>
          <If
            when={
              !assistantSurface() &&
              coldOpeningRows().length === 0 &&
              !chat.loading() &&
              !chat.more() &&
              !chat.error() &&
              !chat.busy() &&
              !chat.sending()
            }
          >
            <DesktopChatEmptyState bottomInset={ui.composerHeight()} rightReserve={workStatusReserve()} />
          </If>
          </View>
        </If>

        {/* Floating top Liquid Glass status disc while loading older history, plus gap/error recovery pill */}
        <View
          style={{
            position: 'absolute',
            top: tallHeader() || contextPanel() ? 12 : 60,
            left: 0,
            right: workStatusReserve(),
            alignItems: 'center',
            gap: 8,
            pointerEvents: 'box-none',
            zIndex: 12,
          }}
        >
          <DesktopFadeSlide open={() => !openingHistory() && ui.listRevealed() && loadingOlder()} offsetY={-6}>
            <View
              testID="desktop-history-loading-disc"
              accessibilityLabel={t('chat.history.loadingMore')}
              style={{
                ...desktopGlassPillStyle(999),
                width: 32,
                height: 32,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <DesktopSpinner size={15} color={p().mutedForeground} />
            </View>
          </DesktopFadeSlide>
          <If when={!openingHistory() && ui.listRevealed() && !loadingOlder() && (chat.hasGap() || !!chat.historyError())}>
            <Button
              testID="desktop-history-recovery-pill"
              style={{
                ...desktopGlassPillStyle(999),
                height: 30,
                paddingHorizontal: 12,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={desktopFloatingPillHoverStyle()}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => {
                if (chat.hasGap()) void chat.load(false, ['messages']);
                else void loadOlderMessages(false);
              }}
            >
              <Icon name="refresh" size={13} color={p().foreground} />
              <Text style={{ fontSize: 12, color: p().foreground }}>
                {chat.hasGap() ? t('sessions.sidebar.session.menu.refreshTranscript') : t('chat.history.loadOlderFailed')}
              </Text>
            </Button>
          </If>
        </View>

        {/* Floating scroll-to-bottom & TTS follow controls anchored above composer */}
        <View
          style={{
            position: 'absolute',
            bottom: ui.composerHeight() + (getGlobalSpeech().visible() ? 66 : 12),
            left: 0,
            right: workStatusReserve(),
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
            pointerEvents: 'box-none',
            zIndex: 10,
          }}
        >
          <DesktopFadeSlide open={() => scroll.showJumpToBottom()} offsetY={8}>
            <Button
              testID="desktop-scroll-to-bottom"
              accessibilityLabel={t('chat.scrollToBottom.aria')}
              style={{
                ...desktopGlassPillStyle(999),
                width: 32,
                height: 32,
                alignItems: 'center',
                justifyContent: 'center',
                ...desktopSpringTransition(),
              }}
              hoverStyle={desktopFloatingPillHoverStyle()}
              activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
              onPress={() => { scroll.resumeFollowing({ animated: true }); }}
            >
              <Icon name="arrow-down" size={16} color={p().foreground} />
            </Button>
          </DesktopFadeSlide>
        </View>

        <If when={!contextPanel()}>
          <DesktopTranscriptFindBar
            controller={transcriptFind}
            acceptsKeys={conversationOwnsFind}
            windowId={effectiveWindowId}
            active={() => viewActive() && chat.active() && !contextPanel()}
            topOffset={() => (tallHeader() ? 108 : DESKTOP_GEOMETRY.headerHeight + 8)}
            rightReserve={workStatusReserve}
            viewportWidth={() => ui.viewportWidth()}
            miniChat={props.miniChat}
          />
        </If>

        <If when={showPromptNavigator()}>
          <DesktopPromptNavigatorRail
            entries={() => promptNavigatorModel().entries}
            visibleTurnIds={visiblePromptTurnIds}
            activeTurnId={activePromptTurnId}
            canLoadEarlier={canLoadOlder}
            isLoadingOlder={loadingOlder}
            onLoadEarlier={() => { void loadOlderMessages(false); }}
            onSelectTurn={handlePromptNavigatorSelect}
            viewportWidth={() => ui.viewportWidth()}
            viewportHeight={() => ui.viewportHeight()}
            maxColumnWidth={chatMaxWidth}
            workStatusReserve={workStatusReserve}
            topInset={() => DESKTOP_GEOMETRY.headerHeight}
            bottomInset={() => Math.max(0, ui.composerHeight())}
            active={() => viewActive() && chat.active() && showPromptNavigator()}
            sessions={remote ? undefined : () => app.sessions()}
          />
        </If>
      </View>

      {/* Bottom Desktop Composer Column (floats over full-height List so send-flight bubbles launch unclipped) */}
      <View
        onLayout={e => onComposerContainerLayout(e.bounds.size.height)}
        style={{
          display: emptyOffline() ? 'none' : 'flex',
          flexDirection: 'column',
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: 0,
          paddingRight: workStatusReserve(),
          paddingTop: 6,
          paddingBottom: 16,
          alignItems: 'center',
          backgroundColor: 'transparent',
          pointerEvents: 'box-none',
          zIndex: 11,
        }}
      >
        <If when={!assistantSurface()}>
          <View
            testID="desktop-composer-scrim"
            accessible={false}
            accessibilityElementsHidden
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              top: -16,
              bottom: 0,
              pointerEvents: 'none',
              backgroundImage: (() => {
                const total = Math.max(48, ui.composerHeight()) + 16;
                const bg = contextPanel()
                  ? (p().dark ? p().card : p().workspaceSurface)
                  : desktopStageOpaqueColor();
                const at = (o: number) => `${Math.min(100, (o / total) * 100).toFixed(2)}%`;
                if (hasMacGlass()) {
                  if (!p().dark) {
                    return `linear-gradient(to bottom, ${desktopColorWithAlpha(bg, 0)} 0%, ${desktopColorWithAlpha(bg, 0.22)} ${at(18)}, ${desktopColorWithAlpha(bg, 0.62)} 76%, ${desktopColorWithAlpha(bg, 0.96)} 100%)`;
                  }
                  return `linear-gradient(to bottom, ${desktopColorWithAlpha(bg, 0)} 0%, ${desktopColorWithAlpha(bg, 0.28)} ${at(18)}, ${desktopColorWithAlpha(bg, 0.64)} 78%, ${desktopColorWithAlpha(bg, 0.94)} 100%)`;
                }
                return `linear-gradient(to bottom, ${desktopColorWithAlpha(bg, 0)} 0%, ${desktopColorWithAlpha(bg, 0.65)} ${at(16)}, ${desktopColorWithAlpha(bg, 0.94)} ${at(40)}, ${desktopColorWithAlpha(bg, 0.98)} 100%)`;
              })(),
            }}
          />
        </If>
        <View
          style={{
            width: '100%',
            maxWidth: chatMaxWidth(),
            paddingHorizontal: chatPaddingInline(),
            alignSelf: 'center',
            minWidth: 0,
            gap: 8,
            pointerEvents: 'box-none',
          }}
        >
          <If when={!assistantSurface()}>
            <history.Indicator />
          </If>

          <If when={session && !assistantSurface() && !isSwarm && rawMessages().length > 0}>
            <NativeChatBackgroundWork
              sessionWork={chat.sessionWork}
              remote={props.target.remote}
              remoteShells={remoteShells}
              sessionID={props.target.id}
              directory={props.target.directory}
              messages={rawMessages}
              active={viewActive() && chat.active()}
              expanded
              historyReady={chat.messagesResolved()}
              onOpenChat={target => {
                if (current() && chat.active()) openSubagentTarget(target);
              }}
              onNotify={(title, kind) => showActionToast(title, kind)}
            />
          </If>

          <If
            when={assistantSurface()}
            else={() => (
              <View style={{ width: '100%', flexDirection: 'column', gap: 0, pointerEvents: 'box-none' }}>
                <If when={showAuthorityRetiredBanner()}>
                  <View
                    testID="desktop-chat-authority-retired-banner"
                    style={{
                      width: '100%',
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      paddingHorizontal: 12,
                      paddingVertical: 8,
                      marginBottom: 8,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: p().border,
                      backgroundColor: p().dark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(15, 23, 42, 0.04)',
                    }}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
                      <Icon name="error-warning" size={14} color={p().mutedForeground} />
                      <Text style={{ fontSize: 12, lineHeight: 16, color: p().foreground, flex: 1 }}>
                        {t('sessionAuth.sshExpired.title')}
                      </Text>
                    </View>
                    <Button
                      testID="desktop-chat-authority-recover-button"
                      disabled={authorityRecovering()}
                      onPress={() => {
                        void handleRecoverRetiredAuthority();
                      }}
                      style={{
                        height: 26,
                        paddingHorizontal: 10,
                        borderRadius: 6,
                        alignItems: 'center',
                        justifyContent: 'center',
                        backgroundColor: p().primary,
                        opacity: authorityRecovering() ? 0.6 : 1,
                      }}
                    >
                      <Text style={{ fontSize: 12, fontWeight: '500', color: p().primaryForeground }}>
                        {authorityRecovering() ? t('sessionAuth.sshExpired.reconnecting') : t('sessionAuth.sshExpired.reconnect')}
                      </Text>
                    </Button>
                  </View>
                </If>
                <If when={showComposerAbortPrompt()}>
                  <View
                    testID="desktop-composer-abort-prompt"
                    accessibilityLiveRegion="polite"
                    accessibilityLabel={t('chat.statusRow.abortPrompt')}
                    accessible
                    style={{
                      width: '100%',
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 6,
                      paddingHorizontal: 12,
                      paddingBottom: 6,
                      minHeight: 24,
                      pointerEvents: 'none',
                    }}
                  >
                    <Icon name="error-warning" size={14} color={p().mutedForeground} />
                    <NativeShimmerText
                      testID="desktop-composer-abort-prompt-label"
                      active
                      text={t('chat.statusRow.abortPrompt')}
                      shimmerBaseColor={p().mutedForeground}
                      highlightColor={p().foreground}
                      style={{ fontSize: 13, lineHeight: 20, color: p().mutedForeground, numberOfLines: 1 }}
                      current={statusCurrent}
                    />
                  </View>
                </If>
                <If when={peerOffline() && !emptyOffline()}>
                  <View testID="desktop-source-offline-banner" style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10, paddingBottom: 8 }}>
                    <Icon name="cloud-off" size={15} color={p().warning} />
                    <Text style={{ flex: 1, fontSize: 12, lineHeight: 17, color: p().mutedForeground }}>{t(reconnectFailed() ? 'chat.source.check' : 'chat.source.draft')}</Text>
                    {reconnectButton(true)}
                  </View>
                </If>
                <If
                  when={showReadOnlySubagentBanner()}
                  else={() => (
                    <>
                <If when={session && !readOnlyPrompt() && !contextPanel()}>
                  <DesktopComposerStatus
                    target={props.target}
                    workspaceDirectories={workspaceDirectories()}
                    active={current() && chat.active() && viewActive()}
                    todos={chat.tasks()}
                    liveWorking={chat.busy()}
                    popovers={statusPopovers}
                    trayOpen={composerTrayOpen()}
                    miniChat={props.miniChat}
                    generationContext={{
                      sessionID: props.target.id,
                      preferredProviderID: meta.modelInfo().providerId || undefined,
                      preferredModelID: meta.modelInfo().modelId || undefined,
                    }}
                    diffLayoutPreference={nativeAppearance.current()?.diffLayoutPreference ?? null}
                    onOpenPreview={
                      props.miniChat
                        ? undefined
                        : (path, line, directory) => openDesktopFile(path, directory ?? props.target.directory, line)
                    }
                    onWorkspaceGitStatus={(next, prev) => {
                      if (next) composerGitStatus.set(next);
                      else if (!prev || untracked(composerGitStatus) === prev) composerGitStatus.set(null);
                    }}
                  />
                </If>
                <DesktopTraySlide open={composerTrayOpen}>
                  <NativeChatQueue
                    chat={chat}
                    zoom={desktopState.zoomFactor}
                    visible={chat.active()}
                    docked
                    sessions={remote ? undefined : () => app.sessions()}
                    onEdited={focusComposerNow}
                    heldSource={heldQueueSource()}
                    onFlightSource={bindQueueFlightSource}
                    trailingVisible={goalEnabled() && !!chat.goal.state().goal}
                    trailing={
                      <NativeGoalRow
                        owner={chat.goal}
                        enabled={goalEnabled()}
                        active={chat.active()}
                        open={ui.goalPanelOpen()}
                        renderPanel={false}
                        onOpenChange={open => {
                          if (open) setUi('pickerOpen', null);
                          setUi('goalPanelOpen', open);
                        }}
                      />
                    }
                  />
                </DesktopTraySlide>
                <View
                  style={{
                    position: 'relative',
                    width: '100%',
                    zIndex: 1,
                    ...(composerEntryAnimating() ? ensureComposerEntryMotion().style : {}),
                  }}
                >
                  <DesktopLeaderKeyHint
                    active={() => !props.miniChat && viewActive() && !contextPanel() && !assistantSurface()}
                    leader={desktopLeaderKey}
                    inputFocused={composer.inputFocused}
                    composing={composer.composing}
                    restoreFocus={focusComposerNow}
                  />
                  <View style={{ position: 'absolute', left: 0, right: 0, bottom: '100%', zIndex: 20 }}>
                    <DesktopComposerPopups controller={composer} />
                  </View>
                  <View
                    ref={r => {
                      composerCardRef = r;
                      if (r && pendingComposerOrigin) runComposerEntryGlideIfPending();
                    }}
                    testID="desktop-composer-card"
                  style={{
                    position: 'relative',
                    ...desktopGlassComposerStyle(DESKTOP_GEOMETRY.composerRadius),
                    paddingHorizontal: 16,
                    paddingTop: 14,
                    paddingBottom: 10,
                    gap: 8,
                    ...desktopComposerShellAccentStyle(composer.isShellMode()),
                    ...desktopDictationRingStyle(dictation.listening()),
                  }}
                >
                  <DesktopChromeSlot
                    slot="composer.backdrop"
                    active={viewActive}
                    containerStyle={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, borderRadius: DESKTOP_GEOMETRY.composerRadius, overflow: 'hidden', pointerEvents: 'none', zIndex: 0 }}
                  />
                  <If when={displayedAttachments().length > 0}>
                    <View
                      ref={v => { composerAttachmentStrip = v; }}
                      testID="desktop-composer-attachments"
                      style={{ width: '100%' }}
                    >
                      <Scroll
                        horizontal
                        bounces={false}
                        scrollbar={false}
                        scrollsToTop={false}
                        style={{ width: '100%' }}
                      >
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                          <Each
                            of={displayedAttachments()}
                            key={att => (att.kind === 'contact' ? att.attachmentID : att.uri || att.name)}
                          >
                            {att => (
                              <NativeAttachmentCard
                                file={att()}
                                target={props.target}
                                compact
                                current={statusCurrent}
                                removeDisabled={chat.sending() || readOnlyPrompt()}
                                removeTestID={`desktop-remove-attachment-${att().name}`}
                                onOpen={() => openDesktopAttachment(att())}
                                onRemove={() => {
                                  chat.removeAttachment(att());
                                  composerInputRef?.focus();
                                }}
                              />
                            )}
                          </Each>
                        </View>
                      </Scroll>
                    </View>
                  </If>
                  <If when={!desktopUsesInlineChips()}>
                    <DesktopComposerReferenceChips
                      references={chat.references()}
                      disabled={readOnlyPrompt()}
                      onRemove={composer.removeReference}
                    />
                  </If>
                  <If when={session && !composer.isShellMode()}>
                    <NativeConversationQuoteChips
                      quotes={displayedQuotes()}
                      listRef={v => { composerQuoteStrip = v; }}
                      disabled={chat.sending() || readOnlyPrompt()}
                      onRemove={idx => {
                        if (!chat.sending() && !readOnlyPrompt()) {
                          const targetQuote = displayedQuotes()[idx];
                          const realIdx = targetQuote !== undefined ? conversationQuotes().indexOf(targetQuote) : -1;
                          if (realIdx >= 0) desktopRemoveConversationQuote(quoteKey(), realIdx, effectiveWindowId);
                        }
                      }}
                    />
                  </If>
                  <View
                    testID="desktop-composer-editor"
                    ref={r => { composerInputBoxRef = r; }}
                    style={{
                      position: 'relative',
                      minHeight: (submittedText() || dictation.active()) && sessionEditorHeight ? sessionEditorHeight : undefined,
                    }}
                    onLayout={({ bounds }) => {
                      if (bounds.size.height > 0 && !submittedText() && !dictation.active()) {
                        sessionEditorHeight = bounds.size.height;
                      }
                    }}
                    onPressDown={e => {
                      expectingAutoComposerFocus = false;
                      if (!props.miniChat && !contextPanel()) desktopClearSidebarEnterRename(effectiveWindowId);
                      dictation.onInputPressDown(e);
                    }}
                    onMouseMove={dictation.onInputMouseMove}
                    onPressUp={dictation.onInputPressUp}
                    onMouseUp={dictation.onInputPressUp}
                    onContextMenu={dictation.onInputContextMenu}
                  >
                    <NativeSubmittedComposerText
                      text={submittedText()}
                      multiline
                      paddingVertical={0}
                      paddingHorizontal={2}
                      justifyContent="flex-start"
                      textStyle={{ fontSize: 14, lineHeight: 22, color: p().foreground }}
                    />
                    <NativeComposerInlineChips
                      ownerID="desktop-composer-editor"
                      inputID="desktop-composer-input"
                      textLength={displayedDraft().length}
                      text={displayedDraft()}
                      attachments={composer.isShellMode() ? undefined : displayedAttachments()}
                      references={composer.isShellMode() ? [] : chat.references()}
                      active={
                        !displayingSubmittedDraft() &&
                        current() &&
                        chat.active() &&
                        viewActive() &&
                        !composer.isShellMode()
                      }
                      foreground={p().foreground}
                    />
                    <Input
                      ref={r => {
                        composerInputRef = r;
                        composerInputReady.set(Boolean(r));
                      }}
                      testID="desktop-composer-input"
                      autoCorrect={!composer.isShellMode()}
                      multiline
                      scrollbar={false}
                      submitBehavior="submit"
                      caret={!dictation.active()}
                      disabled={readOnlyPrompt() && !peerOffline()}
                      value={displayedDraft()}
                      selectedRange={dictation.selectedRange() ?? composer.selectedRange()}
                      onFocus={() => {
                        if (!props.miniChat && !contextPanel()) {
                          if (expectingAutoComposerFocus) {
                            expectingAutoComposerFocus = false;
                          } else {
                            desktopClearSidebarEnterRename(effectiveWindowId);
                          }
                        }
                        composer.handleFocus();
                      }}
                      onBlur={() => {
                        expectingAutoComposerFocus = false;
                        composer.handleBlur();
                      }}
                      onKeyPress={e => {
                        if (!props.miniChat && !contextPanel()) {
                          const mods = (e as { modifiers?: { platform?: boolean; control?: boolean; alt?: boolean; shift?: boolean } }).modifiers;
                          const k = e.key?.toLowerCase();
                          const isPlainEnter =
                            k === 'enter' && !mods?.platform && !mods?.control && !mods?.alt && !mods?.shift;
                          if (!isPlainEnter) desktopClearSidebarEnterRename(effectiveWindowId);
                        }
                        dictation.cancelPendingInputHold();
                        const mods = (e as { modifiers?: { platform?: boolean; control?: boolean; alt?: boolean } }).modifiers;
                        const k = e.key?.toLowerCase();
                        const sel = composerSelection;
                        if ((mods?.platform || mods?.control) && !mods?.alt && (k === 'c' || k === 'x') && !assistantSurface() && !composer.isShellMode() && sel && sel.end > sel.start) {
                          stashComposerCopy(displayedDraft(), chat.references(), displayedAttachments(), sel);
                        }
                        composer.handleKeyPress(e);
                      }}
                      onChange={e => {
                        if (!props.miniChat && !contextPanel()) desktopClearSidebarEnterRename(effectiveWindowId);
                        dictation.cancelPendingInputHold();
                        composer.handleChange(e.value);
                      }}
                      onSelectionChange={e => {
                        composerSelectionNonEmpty = e.start !== e.end;
                        composerSelection = { start: e.start, end: e.end };
                        composer.handleSelectionChange(e);
                      }}
                      pasteBehavior="report"
                      pasteMaxSize={DESKTOP_PASTE_MAX_BYTES}
                      onPaste={e => {
                        if (!props.miniChat && !contextPanel()) desktopClearSidebarEnterRename(effectiveWindowId);
                        void handlePasteAttachment(e);
                      }}
                      onCaretMove={dictation.onCaretMove}
                      onCompositionChange={e => {
                        if (e.composing && !props.miniChat && !contextPanel()) {
                          desktopClearSidebarEnterRename(effectiveWindowId);
                        }
                        composer.handleCompositionChange(e);
                      }}
                      onSubmit={() => {
                        if (dictation.active()) {
                          void dictation.finish({ restoreFocus: true });
                          return;
                        }
                        if (composer.activePopup() !== null) {
                          composer.handleInputSubmit();
                        } else {
                          void handleSubmit();
                        }
                      }}
                      placeholder={
                        submittedText() || nextPrompt.text()
                          ? ''
                          : composer.isShellMode()
                            ? composer.placeholder()
                            : desktopVoiceInputPlaceholder(asrSupported(), dictation.listening(), {
                                heldMode: dictation.heldMode(),
                                heldEditMode: dictation.heldEditMode(),
                                autoSend: dictation.supportsAutoSend,
                              })
                      }
                      style={{
                        minHeight: 44,
                        maxHeight: 192,
                        fontSize: 14,
                        lineHeight: 22,
                        ...(composer.isShellMode() ? { fontFamily: 'monospace' } : {}),
                        color: p().foreground,
                        placeholderColor: p().mutedForeground,
                        paddingHorizontal: 2,
                      }}
                    />
                    <If when={!!nextPrompt.text() && !submittedText()}>
                      <View style={{ position: 'absolute', left: 2, right: 2, top: 0, flexDirection: 'row', alignItems: 'center', gap: 6, pointerEvents: 'box-none' }}>
                        <View style={{ minWidth: 0, flexShrink: 1, pointerEvents: 'none' }}>
                          <Text testID="desktop-next-prompt-text" style={{ fontSize: 14, lineHeight: 22, numberOfLines: 1, color: p().mutedForeground }}>{nextPrompt.text()}</Text>
                        </View>
                        <Button testID="desktop-next-prompt-key" accessibilityLabel={nextPrompt.text()} onPress={() => composer.acceptNextPrompt()}
                          style={{ flexShrink: 0, opacity: 0.65 }} hoverStyle={{ opacity: 0.9 }} activeStyle={{ opacity: 1, transform: [{ scale: 0.94 }] }}>
                          <DesktopKbd token="Tab" variant="default" style={{ borderRadius: 5, borderWidth: 1, borderBottomWidth: 2 }} />
                        </Button>
                      </View>
                    </If>
                    <DesktopDictationCaret dictation={dictation} paddingLeft={2} paddingTop={0} lineHeight={22} />
                  </View>

                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      paddingTop: 2,
                    }}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: DESKTOP_COMPOSER_LEFT_GAP }}>
                      <DesktopComposerAttachButton
                        testID="desktop-composer-attach"
                        disabled={readOnlyPrompt() || composer.isShellMode()}
                        dimmed={dictation.active()}
                        onPress={() => { void handlePickAttachment(); }}
                      />
                      <If when={asrSupported()}>
                        <DesktopDictationButton
                          testID="desktop-composer-dictation"
                          dictation={dictation}
                          disabled={readOnlyPrompt()}
                        />
                      </If>
                      <DesktopComposerShellIndicator
                        testID="desktop-shell-mode-indicator"
                        controller={composer}
                        dimmed={dictation.active()}
                      />
                      <If when={session && !readOnlyPrompt()}>
                        <PermissionAutoAcceptToggle
                          testID="desktop-composer-permission-auto-accept"
                          controller={permissionAutoAccept}
                          disabled={readOnlyPrompt()}
                          dimmed={dictation.active()}
                          onToggleError={() => showActionToast(t('chat.chatInput.toast.togglePermissionAutoAcceptFailed'), 'error')}
                        />
                      </If>
                      <If when={session && goalEnabled() && (chat.goal.state().armed || !!chat.goal.state().goal)}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, opacity: dictation.active() ? 0.4 : 1 }}>
                          <NativeGoalChip owner={chat.goal} enabled={goalEnabled()} />
                          <NativeGoalObjectiveCounter armed={goalEnabled() && chat.goal.state().armed} length={displayedDraft().length} />
                        </View>
                      </If>
                    </View>

                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0 }}>
                      <If when={session}>
                        <DesktopPickerPopover
                          kind="agent"
                          width={300}
                          maxHeight={340}
                          contentTestID="desktop-agent-picker-popover"
                          trigger={
                            <View
                              testID="desktop-composer-agent-button"
                              role="button"
                              accessibilityLabel={t('chat.modelControls.selectAgent')}
                              style={{
                                minWidth: 28,
                                height: 28,
                                paddingHorizontal: 4,
                                borderRadius: 7,
                                borderWidth: 0,
                                flexDirection: 'row',
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0,
                                backgroundColor: ui.pickerOpen() === 'agent' ? p().selection : 'transparent',
                                opacity: dictation.active() ? 0.4 : 1,
                                ...DESKTOP_BTN_TRANSITION,
                              }}
                              hoverStyle={{ backgroundColor: p().hover }}
                              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                            >
                              <NativeAgentAvatar name={meta.modelInfo().agentLabel || 'build'} size={20} />
                              <NativeAgentCycleLabel
                                testID="desktop-composer-agent-cycle-label"
                                agent={meta.modelInfo().agentLabel || 'build'}
                                label={getAgentDisplayName([], meta.modelInfo().agentLabel || 'build') ?? ''}
                                visible={agentLabelTimer.active()}
                              />
                            </View>
                          }
                        />
                        <DesktopPickerPopover
                          kind="model"
                          width={388}
                          height={390}
                          contentTestID="desktop-model-picker-modal"
                          trigger={
                            <View
                              testID="desktop-composer-model-button"
                              role="button"
                              accessibilityLabel={t('chat.modelControls.selectModel')}
                              style={{
                                height: 28,
                                paddingHorizontal: 10,
                                borderRadius: 8,
                                borderWidth: 0,
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 6,
                                flexShrink: 1,
                                minWidth: 0,
                                backgroundColor: ui.pickerOpen() === 'model' ? p().selection : 'transparent',
                                opacity: dictation.active() ? 0.4 : 1,
                                ...DESKTOP_BTN_TRANSITION,
                              }}
                              hoverStyle={{ backgroundColor: p().hover }}
                              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                            >
                              <If when={!!meta.modelInfo().modelId}>
                                <NativeModelLogo
                                  modelID={meta.modelInfo().modelId}
                                  providerID={meta.modelInfo().providerId}
                                  size={16}
                                />
                              </If>
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, flexShrink: 1, minWidth: 0 }}>
                                <Text
                                  style={{
                                    fontSize: 14,
                                    fontWeight: '500',
                                    color: p().foreground,
                                    maxWidth: 220,
                                    flexShrink: 1,
                                    minWidth: 0,
                                    numberOfLines: 1,
                                    textOverflow: 'ellipsis',
                                  }}
                                >
                                  {displayModelLabel() || t('chat.modelControls.model')}
                                </Text>
                                <If when={!!compactVariantLabel(meta.modelInfo().variant)}>
                                  <Text
                                    testID="desktop-composer-model-variant"
                                    style={{ fontSize: 14, fontWeight: '400', color: p().mutedForeground, flexShrink: 0 }}
                                  >
                                    {compactVariantLabel(meta.modelInfo().variant)}
                                  </Text>
                                </If>
                              </View>
                            </View>
                          }
                        />
                      </If>

                      <View style={{ opacity: dictation.active() ? 0.4 : 1 }}>
                        <If
                          when={chat.busy()}
                          else={() => (
                            <DesktopComposerSendButton
                              size={28}
                              label={t('chat.chatInput.actions.sendMessageAria')}
                              emptyBg={emptySendFill}
                            />
                          )}
                        >
                          <DesktopComposerStopButton size={28} />
                        </If>
                      </View>
                    </View>
                  </View>
                  <DesktopChromeSlot
                    slot="composer.frame"
                    active={viewActive}
                    containerStyle={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 2 }}
                  />
                  <If when={chat.busy() && (canSendNow() || chat.sending())}>
                    <View
                      testID="desktop-composer-floating-send"
                      style={{
                        position: 'absolute',
                        right: 16,
                        bottom: 42,
                        zIndex: 30,
                        opacity: dictation.active() ? 0.4 : 1,
                      }}
                    >
                      <DesktopComposerSendButton
                        size={28}
                        label={t('chat.chatInput.actions.sendMessageAria')}
                        emptyBg={emptySendFill}
                      />
                    </View>
                  </If>
                </View>
                </View>
                    </>
                  )}
                >
                  <View
                    testID="read-only-prompt-banner"
                    style={{
                      position: 'relative',
                      width: '100%',
                      ...desktopGlassComposerStyle(DESKTOP_GEOMETRY.composerRadius),
                      paddingHorizontal: 16,
                      paddingTop: swarmReadOnlyOffline() ? 12 : 14,
                      paddingBottom: swarmReadOnlyOffline() ? 12 : 10,
                      gap: 10,
                    }}
                  >
                    <View
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                        minHeight: 26,
                        paddingHorizontal: 2,
                      }}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, flex: 1, minWidth: 0 }}>
                        <Icon name={swarmReadOnlyOffline() ? 'cloud-off' : 'lock'} size={14} color={p().mutedForeground} />
                        <Text
                          style={{
                            fontSize: 14,
                            lineHeight: 20,
                            color: p().mutedForeground,
                            flexShrink: 1,
                            minWidth: 0,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {t(swarmReadOnlyOffline() ? 'remoteProjects.state.offline' : 'chat.container.readOnlySubagentPromptBanner')}
                        </Text>
                      </View>
                      <If when={!props.miniChat && !swarmReadOnlyOffline()}>
                        <Button
                          testID="read-only-prompt-open-settings"
                          accessibilityLabel={t('settings.yuri.visual.field.allowPromptingSubagentSessions')}
                          style={{
                            height: 26,
                            ...(compactReadOnlySettings() ? { width: 26, justifyContent: 'center' } : { paddingHorizontal: 9 }),
                            borderRadius: 8,
                            borderWidth: 0,
                            flexDirection: 'row',
                            alignItems: 'center',
                            gap: 5,
                            flexShrink: 0,
                            backgroundColor: 'transparent',
                            ...DESKTOP_BTN_TRANSITION,
                          }}
                          hoverStyle={{ backgroundColor: p().hover }}
                          activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                          onPress={() => desktopOpenSettings({ page: 'chat', target: 'chat.subagent-read-only-banner' })}
                        >
                          <Icon name="settings-3" size={13} color={p().mutedForeground} />
                          <If when={!compactReadOnlySettings()}>
                            <Text style={{ fontSize: 12, fontWeight: '500', color: p().mutedForeground, numberOfLines: 1 }}>
                              {t('gitView.pr.actions.openSettings')}
                            </Text>
                          </If>
                        </Button>
                      </If>
                    </View>
                    <If when={!swarmReadOnlyOffline() && (!!readOnlyAgentLabel() || !!readOnlyModelLabel() || chat.busy())}>
                      <View
                        style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 12,
                          paddingTop: 2,
                          minHeight: 28,
                        }}
                      >
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0 }}>
                          <If when={!!readOnlyAgentLabel()}>
                            <View
                              accessible
                              accessibilityLabel={`${t('chat.leaderKey.action.agent')}: ${readOnlyAgentLabel()}`}
                              style={{
                                height: 28,
                                paddingHorizontal: 2,
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 7,
                                minWidth: 0,
                                flexShrink: 1,
                              }}
                            >
                              <NativeAgentAvatar name={readOnlyExecution().agentName} size={18} />
                              <Text
                                style={{
                                  fontSize: 13,
                                  fontWeight: '500',
                                  color: p().foreground,
                                  minWidth: 0,
                                  flexShrink: 1,
                                  numberOfLines: 1,
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {readOnlyAgentLabel()}
                              </Text>
                            </View>
                          </If>
                        </View>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, minWidth: 0 }}>
                          <If when={!!readOnlyModelLabel()}>
                            <View
                              accessible
                              accessibilityLabel={`${t('chat.leaderKey.action.model')}: ${readOnlyModelLabel()}`}
                              style={{
                                height: 28,
                                paddingHorizontal: 4,
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 6,
                                minWidth: 0,
                                flexShrink: 1,
                              }}
                            >
                              <NativeModelLogo
                                providerID={readOnlyExecution().providerId}
                                modelID={readOnlyExecution().modelId}
                                size={16}
                              />
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, minWidth: 0, flexShrink: 1 }}>
                                <Text
                                  style={{
                                    fontSize: 13,
                                    fontWeight: '500',
                                    color: p().foreground,
                                    maxWidth: 220,
                                    minWidth: 0,
                                    flexShrink: 1,
                                    numberOfLines: 1,
                                    textOverflow: 'ellipsis',
                                  }}
                                >
                                  {readOnlyModelLabel()}
                                </Text>
                                <If when={!!compactVariantLabel(readOnlyExecution().variant)}>
                                  <Text
                                    style={{
                                      fontSize: 13,
                                      fontWeight: '400',
                                      color: p().mutedForeground,
                                      flexShrink: 0,
                                    }}
                                  >
                                    {compactVariantLabel(readOnlyExecution().variant)}
                                  </Text>
                                </If>
                              </View>
                            </View>
                          </If>
                          <If when={chat.busy()}>
                            <DesktopComposerStopButton size={28} />
                          </If>
                        </View>
                      </View>
                    </If>
                  </View>
                </If>
              </View>
            )}
          >
            <View style={{ width: '100%', gap: 8 }}>
              <If when={displayedAttachments().length > 0}>
                <View
                  ref={v => { composerAttachmentStrip = v; }}
                  testID="desktop-composer-attachments"
                  style={{ width: '100%' }}
                >
                  <Scroll
                    horizontal
                    bounces={false}
                    scrollbar={false}
                    scrollsToTop={false}
                    style={{ width: '100%' }}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                      <Each
                        of={displayedAttachments()}
                        key={att => (att.kind === 'contact' ? att.attachmentID : att.uri || att.name)}
                      >
                        {att => (
                          <NativeAttachmentCard
                            file={att()}
                            target={props.target}
                            compact
                            current={statusCurrent}
                            removeDisabled={chat.sending() || readOnlyPrompt()}
                            removeTestID={`desktop-remove-attachment-${att().name}`}
                            onOpen={() => openDesktopAttachment(att())}
                            onRemove={() => {
                              chat.removeAttachment(att());
                              composerInputRef?.focus();
                            }}
                          />
                        )}
                      </Each>
                    </View>
                  </Scroll>
                </View>
              </If>
              <If when={!desktopUsesInlineChips()}>
                <DesktopComposerReferenceChips
                  references={chat.references()}
                  disabled={readOnlyPrompt()}
                  onRemove={composer.removeReference}
                />
              </If>
              {/* WebView-matched Floating Single-Line Pill Composer for Assistant Contact Mode */}
              <View style={{ position: 'relative', width: '100%' }}>
                <View style={{ position: 'absolute', left: 0, right: 0, bottom: '100%', zIndex: 20 }}>
                  <DesktopComposerPopups controller={composer} />
                </View>
                <View
                  testID="desktop-composer-card"
                  style={{
                    ...desktopGlassPillStyle(24),
                    ...desktopDictationRingStyle(dictation.listening()),
                    minHeight: 44,
                    paddingLeft: 8,
                    paddingRight: 7,
                    paddingVertical: 6,
                    flexDirection: 'row',
                    alignItems: 'flex-end',
                    gap: 6,
                  }}
                >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2, marginBottom: 1, flexShrink: 0 }}>
                <DesktopComposerAttachButton
                  testID="desktop-composer-attach"
                  variant="inline"
                  label={t('assistants.contact.addFiles')}
                  disabled={readOnlyPrompt()}
                  dimmed={dictation.active()}
                  onPress={() => { void handlePickAttachment(); }}
                />
                <If when={asrSupported()}>
                  <DesktopDictationButton
                    testID="desktop-assistant-dictation"
                    variant="inline"
                    dictation={dictation}
                    disabled={readOnlyPrompt()}
                  />
                </If>
              </View>

              <View
                testID="desktop-assistant-composer-editor"
                ref={r => { composerInputBoxRef = r; }}
                style={{
                  flex: 1,
                  minWidth: 0,
                  position: 'relative',
                  minHeight: (submittedText() || dictation.active()) && assistantEditorHeight ? assistantEditorHeight : undefined,
                }}
                onLayout={({ bounds }) => {
                  if (bounds.size.height > 0 && !submittedText() && !dictation.active()) {
                    assistantEditorHeight = bounds.size.height;
                  }
                }}
                onPressDown={dictation.onInputPressDown}
                onMouseMove={dictation.onInputMouseMove}
                onPressUp={dictation.onInputPressUp}
                onMouseUp={dictation.onInputPressUp}
                onContextMenu={dictation.onInputContextMenu}
              >
                <NativeSubmittedComposerText
                  text={submittedText()}
                  multiline
                  paddingVertical={5}
                  paddingHorizontal={2}
                  justifyContent="flex-start"
                  textStyle={{ fontSize: 14, lineHeight: 20, color: p().foreground }}
                />
                <NativeComposerInlineChips
                  ownerID="desktop-assistant-composer-editor"
                  inputID="desktop-composer-input"
                  textLength={displayedDraft().length}
                  text={displayedDraft()}
                  references={chat.references()}
                  active={!displayingSubmittedDraft() && current() && chat.active() && viewActive()}
                  foreground={p().foreground}
                />
                <Input
                  ref={r => {
                    composerInputRef = r;
                    composerInputReady.set(Boolean(r));
                  }}
                  testID="desktop-composer-input"
                  multiline
                  scrollbar={false}
                  submitBehavior="submit"
                  caret={!dictation.active()}
                  disabled={readOnlyPrompt()}
                  value={displayedDraft()}
                  selectedRange={dictation.selectedRange() ?? composer.selectedRange()}
                  onFocus={() => {
                    assistantInputFocused.set(true);
                    composer.handleFocus();
                  }}
                  onBlur={() => {
                    assistantInputFocused.set(false);
                    composer.handleBlur();
                  }}
                  onKeyPress={e => {
                    dictation.cancelPendingInputHold();
                    composer.handleKeyPress(e);
                  }}
                  onChange={e => {
                    dictation.cancelPendingInputHold();
                    composer.handleChange(e.value);
                  }}
                  onSelectionChange={e => {
                    composerSelectionNonEmpty = e.start !== e.end;
                    composerSelection = { start: e.start, end: e.end };
                    composer.handleSelectionChange(e);
                  }}
                  onCompositionChange={e => composer.handleCompositionChange(e)}
                  pasteBehavior="report"
                  pasteMaxSize={DESKTOP_PASTE_MAX_BYTES}
                  onPaste={e => { void handlePasteAttachment(e); }}
                  onCaretMove={dictation.onCaretMove}
                  onSubmit={() => {
                    if (dictation.active()) {
                      void dictation.finish({ restoreFocus: true });
                      return;
                    }
                    if (composer.mentionOpen() && composer.mentionRows().length > 0) {
                      const picked = composer.mentionRows()[composer.mentionSelectedIndex()] ?? composer.mentionRows()[0];
                      if (picked) {
                        composer.selectMention(picked);
                        return;
                      }
                    }
                    void handleSubmit();
                  }}
                  placeholder={
                    submittedText()
                      ? ''
                      : dictation.active()
                        ? desktopVoiceRecordingPlaceholder({
                            heldMode: dictation.heldMode(),
                            heldEditMode: dictation.heldEditMode(),
                            autoSend: dictation.supportsAutoSend,
                          })
                        : t('assistants.contact.placeholder', {
                            name: text(resolvedContactBot().name) || props.target.title || t('assistants.title'),
                          })
                  }
                  style={{
                    minHeight: 32,
                    maxHeight: 160,
                    fontSize: 14,
                    lineHeight: 20,
                    color: p().foreground,
                    placeholderColor: p().mutedForeground,
                    paddingVertical: 5,
                    paddingHorizontal: 2,
                  }}
                />
                <DesktopDictationCaret dictation={dictation} paddingLeft={2} paddingTop={5} lineHeight={20} />
              </View>

              <DesktopComposerSendButton
                size={30}
                label={t('assistants.contact.send')}
                emptyBg={() => p().muted}
                dimWhenDisabled
                marginBottom={1}
              />
                </View>
              </View>
            </View>
          </If>
        </View>
      </View>

      {/* Centered Attachment / File Preview Modal when in Assistant Contact Mode */}
      <DesktopModalOverlay
        open={() => ui.assistantPreview() !== null}
        onClose={closeAssistantPreview}
        testID="desktop-assistant-preview-modal"
      >
        {() => {
          const preview = ui.assistantPreview();
          if (!preview) return <></>;
          return (
            <View
              style={{
                ...desktopGlassModalStyle(20),
                width: '100%',
                maxWidth: 760,
                maxHeight: '85%',
                overflow: 'hidden',
                flexDirection: 'column',
              }}
            >
              <View
                style={{
                  height: 48,
                  paddingHorizontal: 16,
                  borderBottomWidth: 0.5,
                  borderBottomColor: desktopGlassDividerColor(),
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  flexShrink: 0,
                }}
              >
                <Text
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 14,
                    fontWeight: '600',
                    color: p().foreground,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                >
                  {preview.title}
                </Text>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <If when={!!preview.externalUrl}>
                    <Button
                      accessibilityLabel={t('assistants.contact.attachment.download')}
                      style={{
                        height: 28,
                        paddingHorizontal: 10,
                        borderRadius: 8,
                        borderWidth: 0,
                        backgroundColor: desktopGlassInsetFill(),
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: desktopGlassActiveFill() }}
                      onPress={() => {
                        if (preview.externalUrl) void openUrl(preview.externalUrl).catch(() => {});
                      }}
                    >
                      <Icon name="external-link" size={14} color={p().foreground} />
                    </Button>
                  </If>
                  <Button
                    testID="desktop-assistant-preview-close"
                    accessibilityLabel={t('dialog.common.actions.close')}
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 8,
                      borderWidth: 0,
                      alignItems: 'center',
                      justifyContent: 'center',
                      ...desktopSpringTransition(),
                    }}
                    hoverStyle={desktopCloseButtonHoverStyle(true)}
                    activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
                    onPress={closeAssistantPreview}
                  >
                    <Icon name="close" size={16} color={p().mutedForeground} />
                  </Button>
                </View>
              </View>

              <If when={preview.loading === true}>
                <View style={{ padding: 48, alignItems: 'center', justifyContent: 'center' }}>
                  <DesktopSpinner size={20} color={p().mutedForeground} />
                </View>
              </If>

              <If when={!preview.loading && preview.kind === 'image' && !!preview.src}>
                <View
                  style={{
                    padding: 16,
                    alignItems: 'center',
                    justifyContent: 'center',
                    minHeight: 240,
                    maxHeight: 560,
                  }}
                >
                  <Image src={preview.src!} style={{ width: '100%', height: 480, objectFit: 'contain' }} />
                </View>
              </If>

              <If when={!preview.loading && preview.kind === 'text' && preview.content !== undefined}>
                <Scroll style={{ maxHeight: 540, padding: 16 }}>
                  <Text style={{ fontSize: 13, lineHeight: 20, color: p().foreground, fontFamily: 'monospace' }}>
                    {preview.content ?? ''}
                  </Text>
                </Scroll>
              </If>

              <If when={!preview.loading && preview.kind === 'unsupported'}>
                <If
                  when={!!preview.localPath}
                  else={() => (
                    <DesktopFilePreviewError
                      message={preview.error || t('assistants.contact.attachment.loadFailed')}
                      style={{ flex: 0, minHeight: 220 }}
                    />
                  )}
                >
                  {() => {
                    const localOpen = isDesktopLocalMachineConnection(app.connection(), props.target.remote);
                    const copyPath = () => {
                      if (!preview.localPath) return;
                      void Clipboard.writeText(preview.localPath)
                        .then(() => desktopShowToast(t('sidebarFilesTree.toast.pathCopied'), 'success'))
                        .catch(() => desktopShowToast(t('sidebarFilesTree.toast.copyFailed'), 'error'));
                    };
                    return (
                      <DesktopFileNonPreviewable
                        badge={localOpen ? 'external' : 'download'}
                        description={t(localOpen ? 'filesView.binary.desktopDescription' : 'filesView.binary.description')}
                        primaryLabel={localOpen ? t('filesView.binary.openSystemApp') : t('sidebarFilesTree.menu.copyPath')}
                        primaryTestID={localOpen ? 'desktop-assistant-preview-open-system-app' : 'desktop-assistant-preview-copy-path'}
                        onPrimary={
                          localOpen
                            ? () => {
                                if (!preview.localPath) return;
                                void native('desktop.openInApp', { path: preview.localPath }).catch(() => {
                                  desktopShowToast(t('sidebarFilesTree.toast.operationFailed'), 'error');
                                });
                              }
                            : copyPath
                        }
                        secondaryLabel={
                          localOpen
                            ? t(platform.os === 'windows' ? 'common.revealPath.fileExplorer' : 'common.revealPath.finder')
                            : undefined
                        }
                        secondaryTestID={localOpen ? 'desktop-assistant-preview-reveal' : undefined}
                        onSecondary={
                          localOpen
                            ? () => {
                                if (!preview.localPath) return;
                                void native('desktop.revealInFolder', { path: preview.localPath }).catch(() => {
                                  desktopShowToast(t('sidebarFilesTree.toast.revealFailed'), 'error');
                                });
                              }
                            : undefined
                        }
                        tertiaryLabel={localOpen ? t('sidebarFilesTree.menu.copyPath') : undefined}
                        tertiaryTestID={localOpen ? 'desktop-assistant-preview-copy-path' : undefined}
                        onTertiary={localOpen ? copyPath : undefined}
                        style={{ flex: 0, paddingVertical: 32 }}
                      />
                    );
                  }}
                </If>
              </If>
            </View>
          );
        }}
      </DesktopModalOverlay>

      {/* Centered Liquid Glass Goal Management Modal */}
      <DesktopModalOverlay
        open={() => ui.goalPanelOpen() && goalEnabled() && chat.active()}
        onClose={() => setUi('goalPanelOpen', false)}
        testID="desktop-goal-modal"
      >
        {() => (
          <DesktopGoalPanelCard
            owner={chat.goal}
            onClose={() => setUi('goalPanelOpen', false)}
          />
        )}
      </DesktopModalOverlay>

      <If when={session && !assistantSurface() && !props.miniChat && !contextPanel()}>
        <DesktopWorkStatusPanel
          sessionWork={chat.sessionWork}
          onOpenChat={openSubagentTarget}
          remoteShells={remoteShells}
          target={props.target}
          messages={rawMessages}
          busy={chat.busy}
          active={viewActive}
          ready={postRevealReady}
          project={props.target.remoteProject?.project ?? sessionProject() ?? null}
          workspaceDirectories={workspaceDirectories()}
          sharedGitStatus={() => composerGitStatus()?.read() ?? null}
        />
      </If>

      <DesktopSelectionActionMenu
        open={textSelection.open}
        anchor={textSelection.anchor}
        canAddToChat={() => !readOnlyPrompt() && !chat.sending()}
        canAddToSideChat={() => desktopCanOpenBtw(props.target)}
        onAddToChat={textSelection.addToChat}
        onAddToSideChat={textSelection.addToSideChat}
        onHoldPress={textSelection.holdMenuPress}
        onReleasePress={textSelection.releaseMenuPress}
        onCancel={textSelection.clearSelection}
        onPressOutside={textSelection.handlePressOutside}
        onDismiss={textSelection.dismiss}
      />

      {sessionGallery.renderHost()}

      <DesktopToastHost
        testID="desktop-chat-action-toast"
        message={ui.actionToast()}
        onDismiss={() => setUi('actionToast', null)}
      />
    </View>
  );
}
