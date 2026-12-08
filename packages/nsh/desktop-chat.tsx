import {
  cleanup,
  computed,
  createMotion,
  effect,
  Image,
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
} from 'nsh';
import { Button, Input, Popover } from 'nsh/base';
import { collectTurnWorkspaceToolChanges } from '../ui/src/components/chat/lib/turns/workspaceTurnChanges';
import { isRestartNotice } from '../ui/src/components/chat/message/assistantErrorPresentation';
import { isPrimaryMode } from '../ui/src/components/chat/mobileControlsUtils';
import { createSessionOwnershipIndex } from '../ui/src/components/session/sidebar/sessionOwnership';
import { getWorkspacePaths } from '../ui/src/lib/workspacePaths';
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
const LazyChatModels = createLazyComponent<
  Parameters<typeof import('./chat-models').ChatModels>[0]
>(() => import('./chat-models').then(m => m.ChatModels));
import { AssistantContactCard, createContactCardBranches } from './assistants-contact-card';
import { AssistantProcessing, AssistantTranscriptRow } from './assistants-workspace';
import {
  nativeAttachmentName,
  nativeAttachmentSource,
  nativeMarkdownLink,
} from './attachment-presentation';
import { BlockingRequests } from './blocking';
import { HistoricalDiffUnavailable, type ChangesSource } from './chat-changes-model';
import {
  DesktopGoalPanelCard,
  NativeGoalChip,
  NativeGoalObjectiveCounter,
  NativeGoalRow,
} from './chat-goal';
import { NativeAgentAvatar, NativeModelLogo } from './chat-identity';
import { compactVariantLabel, variantLabel } from './chat-models-helpers';
import { NativeChatQueue, NativeQueueEditRecovery } from './chat-queue';
import {
  cacheDesktopCatalog,
  cachedCatalogFor,
  nextThinkingVariant,
  resolveModelDisplayName,
  type DesktopCatalogModel,
} from './desktop-model-catalog';
import {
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
  desktopCloseButtonHoverStyle,
  desktopFloatingPillHoverStyle,
  desktopIconSpringHoverStyle,
  desktopSendButtonHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import { createDesktopScrollController } from './desktop-scroll-controller';
import { DesktopLeaderKeyHint, subscribeDesktopShortcutCommand } from './desktop-shortcuts';
import {
  desktopHasOpenModal,
  desktopOpenContextTab,
  desktopOpenFileDiff,
  desktopOpenMainTab,
  desktopOpenNewSession,
  desktopOpenRightSidebar,
  desktopOpenSession,
  desktopOpenSettings,
  desktopOpenTurnDiff,
  desktopState,
  type DesktopContextUsage,
} from './desktop-state';
import {
  DESKTOP_GEOMETRY,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopGlassPillStyle,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';
import {
  createDesktopDictation,
  DesktopDictationButton,
  desktopDictationAvailable,
  desktopVoiceInputPlaceholder,
} from './desktop-voice';
import { DesktopWorkStatusPanel } from './desktop-work-status';
import { NativeForkProgress, type NativeForkStage } from './fork-progress';
import { createNativeHistoryList } from './history-list';
import { createNativeHistoryRows } from './history-rows';
import { Icon } from './Icon';
import { t } from './i18n';
import {
  createActive,
  createKeySet,
  createMutation,
  createQuery,
  createScopeLane,
  createStore,
  createTimeout,
  type ScopeLane,
} from './kit';
import { id as generateId, list, nameOf, record, text, unwrap, type ChatTarget, type Row } from './model';
import { createNativeAutoRead } from './native-auto-read';
import { resourceKind, type ResourceContent } from './resources-model';
import { bindContactAttachmentRead, bindResourceRead } from './resources-request';
import { assistantPath, native, query, sessionPath } from './runtime';
import {
  createSessionReplyMotion,
  SessionReplyMotionRow,
  SessionReplyMotionTail,
} from './session-reply-motion';
import { deviceChatPreferences } from './settings-preferences-device';
import {
  createNativeSpeech,
  createNativeSpeechFollow,
  NativeSpeechFollowButton,
} from './speech';
import { app, cachedTurnChanges, createChat, epoch, refresh, run, sessionWork } from './state';
import { NativeShimmerText } from './text-motion';
import { createNativeTranscriptHistory, NativeMessageActions } from './transcript-actions';
import { createTranscriptActions } from './transcript-actions-core';
import {
  createNativeCompactionDisclosure,
  createNativeRetainedState,
  NativeTranscriptBody,
} from './transcript-body';
import { nativeMessageEntry, type NativeBodyRow } from './transcript-body-model';
import { NativeTurnChangesCard } from './transcript-changes';
import {
  needsTurnChangesRead,
  turnChangeRows,
  turnChangesCacheKey,
  turnChangesMessageID,
  turnChangesSignature,
  workspaceTurnChange,
} from './transcript-changes-model';
import {
  createNativeReplyStatusPresentation,
  createNativeTurnModelNames,
  NativeSessionReplyStatus,
  NativeTurnHeader,
  NativeTurnInterruption,
} from './transcript-tools-turn';
import {
  createNativePendingHeaders,
  nativeRowTurnPresentation,
  nativeSessionReplyStatus,
  nativeTurnHeaderMessage,
  nativeUserActionsVisible,
} from './transcript-tools-turn-model';

const ASSISTANT_CHAT_MAX_WIDTH = 728;
const ASSISTANT_CATALOG_CLEARANCE_PX = 300;
const COLUMN_WIDTH_BUCKET_PX = 24;
const SKELETON_DELAY_MS = 150;
const REVEAL_FALLBACK_MS = 60;
const SLASH_CAPTURE_KEYS = ['up', 'down', 'enter', 'tab', 'escape', 'mod+enter'];
const COMPOSER_SESSION_CAPTURE_KEYS = ['tab', 'shift+tab', 'mod+enter'];
const COMPOSER_CAPTURE_KEYS = ['mod+enter'];
const USER_REVEAL_KEYFRAMES = [{ opacity: 0, translateY: 6 }, { opacity: 1, translateY: 0 }];
const FOOTER_FADE_KEYFRAMES = [{ opacity: 0 }, { opacity: 1 }];

type DesktopModelInfo = {
  modelLabel: string;
  agentLabel: string;
  providerId?: string;
  modelId?: string;
  variant?: string;
  contextLimit?: number;
};

type DesktopAssistantPreviewState = {
  title: string;
  kind: 'image' | 'text' | 'unsupported';
  src?: string;
  content?: string;
  externalUrl?: string;
  loading?: boolean;
  error?: string;
  lease?: string;
};

function resolveDesktopPath(filePath: string, directory: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  if (normalized.startsWith('/')) return normalized;
  const base = directory.replace(/\\/g, '/').replace(/\/+$/, '');
  return base ? `${base}/${normalized}` : normalized;
}

function releaseResourceLease(lease: string | undefined) {
  if (!lease) return;
  void native('resources.close', { lease })
    .catch(() => {})
    .then(() => native('resources.release', { lease }))
    .catch(() => {});
}

function DesktopEnterMotion(props: {
  animate: boolean;
  keyframes: ReadonlyArray<{ opacity?: number; translateY?: number }>;
  duration: number;
  onAnimate?: () => void;
  children?: JSX.Element;
}) {
  if (props.animate) untracked(() => props.onAnimate?.());
  const motion = createMotion(
    props.animate && !untracked(reduceMotion)
      ? { enter: { keyframes: [...props.keyframes] }, duration: props.duration, easing: 'easeOut' }
      : undefined,
  );
  effect(() => {
    if (reduceMotion()) motion.reset();
  });
  cleanup(() => motion.stop());
  return <View style={props.animate && !reduceMotion() ? motion.style : undefined}>{props.children}</View>;
}

function DesktopTranscriptSkeleton(props: { assistantSurface?: boolean }) {
  const p = () => desktopPalette();
  const pulse = createMotion();
  effect(() => {
    if (reduceMotion()) {
      pulse.reset();
      return;
    }
    void pulse.play(
      { keyframes: [{ offset: 0, opacity: 0.45 }, { offset: 0.5, opacity: 0.85 }, { offset: 1, opacity: 0.45 }] },
      { duration: 1400, easing: 'easeInOut', iterations: 'infinite' },
    );
  });
  cleanup(() => pulse.stop());
  return (
    <View
      testID="desktop-chat-loading-skeleton"
      style={{ flex: 1, alignItems: 'center', paddingHorizontal: 24, paddingTop: props.assistantSurface ? 112 : 36 }}
    >
      <View
        style={{
          ...pulse.style,
          width: '100%',
          maxWidth: props.assistantSurface ? ASSISTANT_CHAT_MAX_WIDTH : DESKTOP_GEOMETRY.chatMaxWidth,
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
          let item = app
            .tasks()
            .find(entry => entry.projectId === card.projectID && record(entry.task).id === card.taskID);
          if (!item && text(card.projectID)) {
            const task = list(
              record(await req(`/api/projects/${encodeURIComponent(text(card.projectID))}/scheduled-tasks`)).tasks,
            ).find(entry => entry.id === card.taskID);
            if (task) item = { projectId: text(card.projectID), task };
          }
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
  contactBot?: () => Row | null;
  onTitleChange?: (title: string) => void;
  onContextUsageChange?: (usage: DesktopContextUsage | null) => void;
  onOpenFile?: (path: string, directory: string) => void;
  onOpenDiff?: (directory: string, path?: string) => void;
};

export function DesktopChat(props: DesktopChatProps) {
  const p = () => desktopPalette();
  const session = props.target.kind === 'session';
  const assistantSurface = () => props.assistantSurface === true;
  const chatMaxWidth = () => (assistantSurface() ? ASSISTANT_CHAT_MAX_WIDTH : DESKTOP_GEOMETRY.chatMaxWidth);
  const resolvedContactBot = computed<Row>(
    () =>
      props.contactBot?.() ??
      app.bots().find(b => text(b.id) === props.target.id) ?? {
        id: props.target.id,
        name: props.target.title,
      },
  );
  const remote = !!props.target.remote;
  const remoteIdentityParts = remote
    ? [
        props.target.remote?.hubId,
        props.target.remote?.hostId,
        props.target.remote?.instanceId,
        props.target.remote?.scopeGeneration,
      ]
    : [];

  const mounted = createActive(undefined, false);
  const lane = createScopeLane({ active: mounted, remote: props.target.remote });
  const current = lane.displayCurrent;
  const contactBranches = createContactCardBranches(lane.lane);

  let holdReadingPositionRef: (() => Promise<() => void>) | undefined;
  const chat = createChat(props.target, {
    deviceChatPreferences,
    messageStreamTransport: () => nativeAppearance.current()?.messageStreamTransport ?? 'auto',
    followUpBehavior: () => nativeAppearance.current()?.followUpBehavior ?? null,
    onGoalError: () => showActionToast(t('chat.goal.toast.actionFailed'), 'error'),
    beforeOlderHistoryCommit: () => holdReadingPositionRef?.(),
    ...(session ? { loadLatestUser: true } : {}),
  });
  cleanup(() => { chat.active.set(false); });

  const viewActive = () => props.active?.() ?? true;
  const readOnlyPrompt = computed(chat.subagentPromptReadOnly);
  const statusCurrent = createActive(() => current() && chat.active() && viewActive());
  const goalEnabled = () => !remote && session && nativeAppearance.current()?.sessionGoalEnabled === true;

  function estimateInitialColumnWidth(): number | undefined {
    const winW = untracked(() => windowSize().width);
    if (!(winW > 0)) return undefined;
    const sidebarW = untracked(() => (desktopState.sidebarOpen() ? desktopState.sidebarWidth() : 0));
    const assistantW = assistantSurface() ? ASSISTANT_CATALOG_CLEARANCE_PX : 0;
    const rightW =
      !assistantSurface() && untracked(() => desktopState.contextPanelOpen())
        ? untracked(() => desktopState.contextPanelWidth())
        : 0;
    const available = Math.max(240, winW - sidebarW - assistantW - rightW - (assistantSurface() ? 32 : 48));
    const maxW = chatMaxWidth();
    const clamped = Math.min(available, maxW);
    return clamped >= maxW ? maxW : Math.round(clamped / COLUMN_WIDTH_BUCKET_PX) * COLUMN_WIDTH_BUCKET_PX;
  }

  const hostScope = computed(() => {
    const conn = app.connection();
    return conn ? `${conn.id}:${conn.authorizationID ?? ''}` : '';
  });

  const [ui, setUi] = createStore({
    listRef: null as ListRef | null,
    columnWidth: estimateInitialColumnWidth() as number | undefined,
    slashSelectedIndex: 0,
    slashDismissed: false,
    pickerOpen: null as 'model' | 'agent' | null,
    goalPanelOpen: false,
    forkStage: null as NativeForkStage | null,
    assistantPreview: null as DesktopAssistantPreviewState | null,
    actionToast: null as { title: string; kind?: 'error' | 'info' | 'success' } | null,
    composerHeight: 0,
    skeletonDelayReady: false,
    listRevealed: false,
    historyPrimed: false,
    activityChoices: {} as Record<string, boolean>,
  });
  const [meta, setMeta] = createStore({
    primaryAgents: ['build', 'plan'] as string[],
    catalogModels: (cachedCatalogFor(untracked(hostScope), props.target.directory) ?? []) as DesktopCatalogModel[],
    modelInfo: { modelLabel: '', agentLabel: 'build' } as DesktopModelInfo,
  });

  const toastTimer = createTimeout();
  const pickerTimer = createTimeout();
  const composerFocusTimer = createTimeout();
  const skeletonTimer = createTimeout();
  const revealFallbackTimer = createTimeout();

  function showActionToast(title: string, kind: 'info' | 'success' | 'error' = 'info') {
    setUi('actionToast', { title, kind });
    toastTimer.schedule(() => { if (mounted()) setUi('actionToast', null); }, 2400);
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

  const scopedChatTarget = (target: ChatTarget): ChatTarget =>
    target.kind === 'session' && props.target.remote
      ? {
          ...target,
          remote: props.target.remote,
          remoteProject: props.target.remoteProject && {
            ...props.target.remoteProject,
            directory: target.directory,
          },
        }
      : target;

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
      if (current() && chat.active()) desktopOpenSession(scopedChatTarget(target));
    },
    onForkStage: stage => setUi('forkStage', stage),
  });

  const sessionProject = computed(() => {
    if (!session || remote) return undefined;
    const item =
      app.sessions().find(entry => entry.id === props.target.id && entry.directory === props.target.directory) ??
      props.target;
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

  const turnModelName = createNativeTurnModelNames(() => !remote && current() && chat.active(), props.target.directory);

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
  // For large transcripts (> 28 messages), project only the bottom tail initially and expand
  // upward on demand via onLoadMoreAtStart / Load Older while preserving exact reading position.
  const INITIAL_TAIL_MESSAGES = 10;
  const TAIL_WINDOW_STEP = 16;
  const visibleTailCount = signal(INITIAL_TAIL_MESSAGES);
  const projectHistoryRows = createNativeHistoryRows(
    !session ? props.target.id : undefined,
    session ? props.target.directory : undefined,
  );
  const rawMessages = computed(() => chat.presentedMessages?.() ?? chat.visibleMessages?.() ?? chat.messages());
  const hasLocalPrefix = computed(() => rawMessages().length > visibleTailCount());
  const canLoadOlder = computed(() => hasLocalPrefix() || chat.more());
  const windowedMessages = computed(() => {
    const all = rawMessages();
    const limit = visibleTailCount();
    if (all.length <= limit) return all;
    return all.slice(all.length - limit);
  });
  const bodyRows = computed(() =>
    projectHistoryRows(
      windowedMessages(),
      workspaceDirectories(),
      nativeAppearance.current()?.showTurnChangedFiles !== false,
    ),
  );
  const noBodyRows: readonly NativeBodyRow[] = [];
  const coldOpeningRows = computed(() =>
    session && !chat.historyDisplayable() && chat.initialHistoryPending() ? noBodyRows : bodyRows(),
  );
  const historyList = createNativeHistoryList(coldOpeningRows);
  const latestRowKey = computed(() => coldOpeningRows().at(-1)?.key);
  const latestIsReply = computed(() => coldOpeningRows().at(-1)?.head.role === 'assistant');

  const scroll = createDesktopScrollController({
    listRef: ui.listRef,
    keys: historyList.keys,
    indexOf: historyList.indexOf,
  });
  holdReadingPositionRef = () => scroll.holdReadingPosition();
  cleanup(scroll.dispose);

  let expandingLocalPrefix = false;
  async function loadOlderMessages() {
    if (untracked(hasLocalPrefix)) {
      if (expandingLocalPrefix) return;
      expandingLocalPrefix = true;
      try {
        const release = await scroll.holdReadingPosition();
        try {
          if (mounted()) {
            visibleTailCount.set(untracked(visibleTailCount) + TAIL_WINDOW_STEP);
          }
        } finally {
          release();
        }
      } finally {
        expandingLocalPrefix = false;
      }
      return;
    }
    if (chat.more() && !chat.olderLoading()) {
      await chat.loadOlder();
    }
  }

  const asrSupported = () => desktopDictationAvailable();
  let composerInputRef: InputRef | null = null;

  const speech = createNativeSpeech({
    current: () => !remote && current() && chat.active(),
    operation: lane.lane,
    onError: key => {
      if (key === 'chat.messageBody.tts.failed') showActionToast(t(key), 'error');
    },
  });

  const speechFollow = createNativeSpeechFollow({
    speech,
    viewport: ui.listRef,
    current: () => !remote && current() && chat.active(),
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

  const dictation = createDesktopDictation({
    getText: () => chat.draft(),
    setText: next => chat.setDraftText(next),
    disabled: () => readOnlyPrompt(),
    onError: msg => showActionToast(msg, 'error'),
    onRecordingChange: active => {
      if (active) void autoRead.beginRecognition().catch(() => {});
      else autoRead.endRecognition();
    },
  });

  const autoReadScope = () =>
    JSON.stringify([
      app.connection()?.id,
      epoch(),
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
      active: !remote && session && current() && chat.active(),
      resolved: chat.messagesResolved() && !chat.historyRepairPending(),
      recognizing: dictation.recording(),
      messages: chat.visibleMessages(),
    }),
    onError: key => showActionToast(t(key), 'error'),
  });

  lane.onRetire(() => {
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

  const openingHistory = computed(() => {
    if (chat.messageReadError() && !chat.loading()) return false;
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

  effect(() => {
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
    scroll.pinImmediately();
    const finish = () => {
      clearRevealTimers();
      if (!mounted() || untracked(ui.listRevealed)) return;
      if (untracked(scroll.following)) scroll.pinImmediately();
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
  const desktopStreamingLock = () => platform.desktop === true && isStreaming();

  const replyMotion = createSessionReplyMotion(
    () => scroll.following() && ui.listRevealed() && statusCurrent() && !desktopStreamingLock(),
    historyList.indexOf,
    scroll.viewport,
  );

  // Track newly submitted user bubbles and newly settled assistant footers for reveal animations.
  // Never animate rows that were already present during initial hydration / before list reveal.
  const knownRowKeys = new Set<string>();
  const enteringUserKeys = createKeySet<string>();
  const settledFooterOnLoad = new Set<string>();
  const animatedFooterKeys = new Set<string>();
  let enteringUserPending = false;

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
        if (knownRowKeys.has(r.key)) continue;
        knownRowKeys.add(r.key);
        if (r.head.role === 'user' && (enteringUserPending || chat.sending())) {
          enteringUserKeys.add(r.key);
          enteringUserPending = false;
        }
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
    if (!assistantSurface() || !statusCurrent() || openingHistory() || !ui.listRevealed() || !scroll.following()) {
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
    session && statusCurrent() && !chat.forms().length
      ? nativeSessionReplyStatus(bodyRows().at(-1), {
          sending: chat.sending(),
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
  const statusInListFooter = () => !latestIsReply() && !!replyStatusPresentation?.displayed();
  const pendingHeaders = computed(() =>
    projectPendingHeaders(
      bodyRows(),
      chat.busy() || (chat.sending() && !!replyStatus()?.label),
      chat.streamingMessageIDs().size > 0,
    ),
  );
  const pendingTailHeader = computed(() => {
    const row = bodyRows().at(-1);
    return row && pendingHeaders().has(row.head.id) ? row : undefined;
  });
  const suppressTailGap = computed(() => statusBelowRows() && statusInListFooter() && !pendingTailHeader());

  const rowDisclosures = createNativeRetainedState();
  const compactionScope = computed(() =>
    JSON.stringify([app.connection()?.id, props.target.directory, props.target.id]),
  );
  const compactionDisclosure = computed(() => {
    compactionScope();
    return createNativeCompactionDisclosure();
  });

  effect(() => {
    chat.draft();
    untracked(() => setUi('slashDismissed', false));
  });

  const slashOpen = computed(() => {
    if (assistantSurface() || ui.slashDismissed()) return false;
    const val = chat.draft();
    return val.startsWith('/') && !val.includes(' ') && val.length <= 32;
  });

  effect(() => {
    const title = chat.title();
    if (title) props.onTitleChange?.(title);
  });

  // Compute context usage using the same authoritative token-baseline scan as Electron (`contextRaw`),
  // only when message count changes or streaming settles, never on 32ms token deltas.
  const rawMessageCount = computed(() => rawMessages().length);
  let lastContextKey = '';
  function emitContextUsage(next: DesktopContextUsage) {
    const key = `${next.pending ? 1 : 0}:${next.totalTokens}:${next.contextLimit}:${next.percentage.toFixed(2)}`;
    if (key !== lastContextKey) {
      lastContextKey = key;
      untracked(() => props.onContextUsageChange?.(next));
    }
  }

  effect(() => {
    if (!session || assistantSurface()) return;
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

  const sessionMetaQuery = createQuery<boolean>({
    lane,
    key: () => (session ? ['desktop-session-meta', props.target.id, props.target.directory] : null),
    staleTime: 0,
    queryFn: async ({ request, current: queryCurrent }) => {
      const sessionId = props.target.id;
      const dir = props.target.directory;
      const scopeKey = untracked(hostScope);
      const cachedCatalog = scopeKey ? cachedCatalogFor(scopeKey, dir) : undefined;
      if (cachedCatalog && cachedCatalog.length > 0) setMeta('catalogModels', cachedCatalog);

      const [sessionRes, agentsRes, catalogRes] = await Promise.allSettled([
        request(`/api/session/${encodeURIComponent(sessionId)}?${query(dir)}`),
        request(`/api/agent?${query(dir)}`),
        cachedCatalog && cachedCatalog.length > 0
          ? Promise.resolve(null)
          : request(`/api/config/catalog/providers?${query(dir)}`),
      ]);
      if (!queryCurrent() || props.target.id !== sessionId) return false;

      let models = untracked(meta.catalogModels);
      if (catalogRes.status === 'fulfilled' && catalogRes.value !== null) {
        const parsedCatalog = cacheDesktopCatalog(scopeKey, dir, catalogRes.value);
        if (parsedCatalog.length > 0) {
          models = parsedCatalog;
          setMeta('catalogModels', parsedCatalog);
        }
      }
      if (agentsRes.status === 'fulfilled') {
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
          if (names.length > 0) setMeta('primaryAgents', names);
        }
      }
      if (sessionRes.status !== 'fulfilled') return true;

      const raw = record(sessionRes.value);
      const data = record(raw.data ?? raw);
      const model = record(data.model);
      const agent = text(data.agent);
      const providerId = text(model.providerID) || text(data.providerID);
      const modelId = text(model.id) || text(model.modelID) || text(data.modelID);
      const variant = text(model.variant);
      const usage = record(data.contextUsage ?? data.usage);
      const catalogMatch = models.find(m => (!providerId || m.providerID === providerId) && m.id === modelId);
      const contextLimit =
        typeof usage.contextLimit === 'number' && usage.contextLimit > 0
          ? usage.contextLimit
          : catalogMatch?.contextLimit ?? 200_000;
      setMeta('modelInfo', {
        modelLabel: resolveModelDisplayName(providerId || undefined, modelId || undefined, models),
        agentLabel: agent || 'build',
        providerId: providerId || undefined,
        modelId: modelId || undefined,
        variant: variant || undefined,
        contextLimit,
      });

      const pct = typeof usage.percentage === 'number' ? usage.percentage : null;
      const total = typeof usage.totalTokens === 'number' ? usage.totalTokens : 0;
      const outputLimit = typeof usage.outputLimit === 'number' && usage.outputLimit > 0 ? usage.outputLimit : 0;
      if (pct != null || total > 0) {
        emitContextUsage({
          totalTokens: total,
          contextLimit,
          outputLimit,
          percentage: pct ?? (contextLimit > 0 ? Math.min(999, (total / contextLimit) * 100) : 0),
          pending: usage.pending === true,
        });
      }
      return true;
    },
  });

  const refreshSessionMeta = () => {
    void sessionMetaQuery.refetch(true);
  };

  const agentMutation = createMutation<string, unknown>({
    lane,
    lockKey: nextAgent => nextAgent,
    onMutate: nextAgent => {
      setMeta('modelInfo', prev => ({ ...prev, agentLabel: nextAgent }));
    },
    mutationFn: (nextAgent, { request }) =>
      request(`${sessionPath(props.target.id, 'agent')}?${query(props.target.directory)}`, 'POST', {
        agent: nextAgent,
      }),
    onError: refreshSessionMeta,
  });

  const thinkingMutation = createMutation<{ providerId: string; modelId: string; next: string | undefined }, unknown>({
    lane,
    lockKey: ({ next }) => String(next ?? 'default'),
    onMutate: ({ next }) => {
      setMeta('modelInfo', prev => ({ ...prev, variant: next }));
      showActionToast(
        `${t('chat.modelControls.thinking')}: ${variantLabel(next, t('chat.modelControls.default'))}`,
        'info',
      );
    },
    mutationFn: ({ providerId, modelId, next }, { request }) =>
      request(`${sessionPath(props.target.id, 'model')}?${query(props.target.directory)}`, 'POST', {
        model: { providerID: providerId, id: modelId, ...(next ? { variant: next } : {}) },
      }),
    onError: () => {
      refreshSessionMeta();
      showActionToast(t('assistants.composer.selectionSaveFailed'), 'error');
    },
  });

  async function cycleThinkingVariant() {
    if (!session || readOnlyPrompt()) return;
    const info = meta.modelInfo();
    if (!info.providerId || !info.modelId) return;
    const next = nextThinkingVariant(info.providerId, info.modelId, info.variant, meta.catalogModels());
    if (next === null) return;
    await thinkingMutation.mutateAsync({ providerId: info.providerId, modelId: info.modelId, next });
  }

  async function cycleAgent(dir: 1 | -1) {
    if (!session || readOnlyPrompt()) return;
    const agents = meta.primaryAgents().length > 0 ? meta.primaryAgents() : ['build', 'plan'];
    if (agents.length <= 1) return;
    const currentAgent = meta.modelInfo().agentLabel || 'build';
    const idx = agents.indexOf(currentAgent);
    const nextAgent = agents[((idx >= 0 ? idx : 0) + dir + agents.length) % agents.length];
    if (!nextAgent || nextAgent === currentAgent) return;
    await agentMutation.mutateAsync(nextAgent);
  }

  async function triggerCompactSession() {
    if (!session || readOnlyPrompt()) return;
    showActionToast(t('chat.activity.compacting'), 'info');
    try {
      await chat.compact?.();
    } catch (cause) {
      if (mounted()) {
        showActionToast(
          cause instanceof Error && cause.message ? cause.message : t('chat.chatInput.toast.compactFailed'),
          'error',
        );
      }
    }
  }

  let restoreComposerFocusAfterPicker = false;
  function focusComposerNow() {
    if (!mounted() || assistantSurface() || !chat.active() || readOnlyPrompt()) return;
    if (desktopState.activeMainTab() !== 'chat') return;
    if (untracked(ui.pickerOpen) !== null || untracked(ui.goalPanelOpen) || desktopHasOpenModal()) return;
    composerInputRef?.focus();
  }

  function openPicker(kind: 'model' | 'agent') {
    restoreComposerFocusAfterPicker = false;
    setUi('pickerOpen', kind);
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

  effect(() => {
    if (!chat.active()) return;
    cleanup(
      subscribeDesktopShortcutCommand(cmd => {
        if (!mounted() || !chat.active()) return;
        const isAssistant = assistantSurface();
        const tabActive = isAssistant
          ? desktopState.activeMainTab() === 'assistant'
          : desktopState.activeMainTab() === 'chat';
        if (!tabActive) return;

        if (cmd === 'focus-input') {
          if (!readOnlyPrompt()) composerInputRef?.focus();
          return;
        }
        if (cmd === 'abort-active-run') {
          if (chat.busy()) void chat.stop();
          return;
        }
        if (cmd === 'toggle-dictation') {
          if (!readOnlyPrompt() && asrSupported()) dictation.toggle();
          return;
        }
        if (isAssistant) return;

        if (cmd === 'toggle-model-picker') togglePicker('model');
        else if (cmd === 'toggle-agent-picker') togglePicker('agent');
        else if (cmd === 'cycle-thinking-variant') void cycleThinkingVariant();
        else if (cmd === 'compact-session') void triggerCompactSession();
      }),
    );
  });

  effect(() => {
    props.target.id;
    untracked(() => { void chat.loadCommands?.().catch(() => {}); });
  });

  const filteredCommands = computed(() => {
    if (!slashOpen()) return [];
    const q = chat.draft().slice(1).toLowerCase();
    return chat
      .commands()
      .filter(cmd => !q || text(cmd.name).toLowerCase().includes(q))
      .slice(0, 8);
  });

  effect(() => {
    const count = filteredCommands().length;
    untracked(() => {
      if (count === 0 || ui.slashSelectedIndex() >= count) setUi('slashSelectedIndex', 0);
    });
  });

  const canSendNow = computed(
    () => !readOnlyPrompt() && (chat.draft().trim().length > 0 || chat.attachments().length > 0) && !chat.sending(),
  );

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
    const resolved = resolveDesktopPath(filePath, directory);
    const title = nameOf(resolved) || resolved;
    const kind = resourceKind(resolved);
    const isImage = kind === 'image' || kind === 'svg';
    beginAssistantPreview(title, isImage ? 'image' : 'text', async (activeLane, isStillCurrent) => {
      if (isImage) {
        const raw = await bindResourceRead(activeLane.scope!, native)(resolved, generateId());
        applyResourcePreview(title, raw as ResourceContent, isStillCurrent);
        return;
      }
      const fsPath = `/api/fs/read?path=${encodeURIComponent(resolved)}${directory ? `&${query(directory)}` : ''}`;
      const body = record(await activeLane.request(fsPath));
      if (!isStillCurrent()) return;
      const textContent =
        typeof body.content === 'string' ? body.content : typeof body.text === 'string' ? body.text : undefined;
      replaceAssistantPreview(
        textContent !== undefined
          ? { title, kind: 'text', content: textContent }
          : { title, kind: 'unsupported', error: t('assistants.contact.attachment.loadFailed') },
      );
    });
  }

  function openDesktopFile(filePath: string, directory: string) {
    const resolved = resolveDesktopPath(filePath, directory);
    if (assistantSurface()) {
      openAssistantFilePreview(resolved, directory);
      return;
    }
    if (props.onOpenFile) {
      props.onOpenFile(resolved, directory);
      return;
    }
    desktopOpenContextTab({
      id: `file:${resolved}`,
      kind: 'file',
      title: nameOf(resolved),
      path: resolved,
      directory,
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
      ...(props.target.remote ? { remote: props.target.remote } : {}),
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
      desktopOpenFileDiff(directory, filePath, false, props.target.remote);
      return;
    }
    if (props.onOpenDiff) props.onOpenDiff(directory);
    else desktopOpenRightSidebar('git');
  }

  // Keep the latest settled/diff-bearing turn of the active session available for
  // the Diff workbench's ChangeScopeSelector ("Last turn"), matching Electron DiffView.
  effect(() => {
    if (!session || assistantSurface()) return;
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
    untracked(() => {
      const cur = desktopState.latestTurnChanges();
      if (cur && cur.sessionID === props.target.id) desktopState.latestTurnChanges.set(null);
    });
  });

  function openDesktopMarkdownLink(href: string) {
    const activeLane = lane.lane();
    if (!activeLane?.scope || !statusCurrent()) return;
    const link = nativeMarkdownLink(href, props.target, activeLane.scope.hostID, app.connection()?.url);
    if (link?.kind === 'external') void openUrl(link.href).catch(() => {});
    else if (link?.kind === 'file') openDesktopFile(link.path, props.target.directory);
  }

  function openDesktopAttachment(file: Row) {
    const activeLane = lane.lane();
    if (!activeLane?.scope || !statusCurrent()) return;
    const source = nativeAttachmentSource(file, props.target, activeLane.scope.hostID, app.connection()?.url);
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
    else if (source.kind === 'direct' && /^https?:/.test(source.src)) void openUrl(source.src).catch(() => {});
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

  async function handlePickAttachment() {
    const scope = app.runtimeScope();
    if (!scope) return;
    const adoption = chat.captureAttachment?.();
    let adopted = false;
    try {
      const picked = await native('runtime.pickAttachment', { expectedHost: scope, mode: 'file' });
      if (picked && adoption) {
        adoption.adopt(picked);
        adopted = true;
      }
    } catch {
      // User cancelled or attachment pick failed.
    } finally {
      if (!adopted) adoption?.retire();
    }
  }

  async function handleSubmit() {
    const trimmed = chat.draft().trim();
    if ((!trimmed && chat.attachments().length === 0) || readOnlyPrompt()) return;
    if (!assistantSurface()) {
      const localSlash: Record<string, (() => Promise<unknown> | void) | undefined> = {
        '/clear': () => desktopOpenNewSession(),
        '/new': () => desktopOpenNewSession(),
        '/compact': () => run(async () => { await chat.compact?.(); }),
        ...(session
          ? {
              '/undo': () => run(() => history.sessionActions.undo()),
              '/redo': () => run(() => history.sessionActions.redo()),
              '/fork': () => run(() => history.sessionActions.fork()),
            }
          : {}),
      };
      const handler = localSlash[trimmed];
      if (handler) {
        chat.setDraftText('');
        await handler();
        return;
      }
    }
    enteringUserPending = true;
    scroll.pinImmediately();
    await run(async () => { await chat.send(); });
  }

  let prevComposerHeight = 0;
  function onComposerContainerLayout(height: number) {
    if (!(height > 0)) return;
    setUi('composerHeight', height);
    if (prevComposerHeight > 0 && height > prevComposerHeight + 1 && untracked(scroll.following)) {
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
    let focusSearch: (() => void) | null = null;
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
        onOpen={() => {
          focusSearch?.();
        }}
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
          transformOrigin: 'bottom right',
          transitionProperty: 'opacity, transform',
          transitionDuration: '150ms',
          transitionTimingFunction: 'ease-out',
        }}
        popupStartingClass="opacity-0 scale-95"
        popupEndingClass="opacity-0 scale-95"
        trigger={pProps.trigger}
      >
        <View
          testID={pProps.contentTestID}
          style={pProps.kind === 'model' ? { flex: 1, flexDirection: 'column' } : { width: '100%', flexDirection: 'column' }}
        >
          <If when={mountedPicker()}>
            <LazyChatModels
              target={props.target}
              active={() => ui.pickerOpen() === pProps.kind}
              initialTab={pProps.kind}
              embedded
              focusSearchRef={fn => {
                focusSearch = fn;
                if (fn && untracked(ui.pickerOpen) === pProps.kind) fn();
              }}
              onCycleAgent={dir => cycleAgent(dir)}
              onDone={() => {
                closePicker(true);
                refreshSessionMeta();
              }}
            />
          </If>
        </View>
      </Popover>
    );
  }

  function DesktopComposerStopButton(bProps: { size: number; marginBottom?: number; secondary?: boolean }) {
    const isSecondary = () => bProps.secondary === true;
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
          backgroundColor: isSecondary() ? desktopGlassInsetFill() : p().foreground,
          borderWidth: isSecondary() ? 0.5 : 0,
          borderColor: p().dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.08)',
          alignItems: 'center',
          justifyContent: 'center',
          ...desktopSpringTransition(440, 26),
        }}
        hoverStyle={
          isSecondary()
            ? desktopIconSpringHoverStyle(desktopGlassActiveFill(), 1.06)
            : desktopSendButtonHoverStyle()
        }
        activeStyle={DESKTOP_SEND_ACTIVE_STYLE}
        onPress={() => { void chat.stop(); }}
      >
        <View style={{ width: 9, height: 9, borderRadius: 2, backgroundColor: isSecondary() ? p().foreground : p().background }} />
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
    const wake = createMotion();
    let wasReady = untracked(canSendNow);
    effect(() => {
      const ready = canSendNow();
      if (!ready) hovered.set(false);
      const woke = ready && !wasReady;
      wasReady = ready;
      if (!woke || reduceMotion()) return;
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
    cleanup(() => wake.stop());
    return (
      <View
        style={{
          ...wake.style,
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
            backgroundColor: canSendNow() || chat.sending() ? p().foreground : bProps.emptyBg(),
            alignItems: 'center',
            justifyContent: 'center',
            ...(bProps.dimWhenDisabled ? { opacity: canSendNow() || chat.sending() ? 1 : 0.45 } : {}),
            ...desktopSpringTransition(440, 26),
          }}
          hoverStyle={canSendNow() ? desktopSendButtonHoverStyle() : undefined}
          activeStyle={canSendNow() ? DESKTOP_SEND_ACTIVE_STYLE : undefined}
          onPress={() => { void handleSubmit(); }}
        >
          <If
            when={chat.sending()}
            else={
              <View
                style={{
                  pointerEvents: 'none',
                  transform: [{ translateY: hovered() && canSendNow() && !reduceMotion() ? -1.5 : 0 }],
                  ...desktopSpringTransition(460, 24),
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

  return (
    <View
      testID="desktop-chat-view"
      style={{
        flex: 1,
        position: 'relative',
        backgroundColor: assistantSurface() ? 'transparent' : p().background,
        flexDirection: 'column',
      }}
    >
      <If when={ui.forkStage()}>
        {stage => <NativeForkProgress stage={stage} current={() => current() && chat.active()} />}
      </If>

      {/* Virtualized Transcript List powered by NSH's full turn-grouped transcript engine */}
      <View
        style={{ flex: 1, position: 'relative' }}
        onLayout={e => {
          const width = e.bounds.size.width;
          if (!(width > 0)) return;
          const maxW = chatMaxWidth();
          const clamped = Math.min(width, maxW);
          const prev = untracked(ui.columnWidth);
          if (prev === undefined) {
            setUi('columnWidth', clamped);
            return;
          }
          const quantized =
            clamped >= maxW ? maxW : Math.round(clamped / COLUMN_WIDTH_BUCKET_PX) * COLUMN_WIDTH_BUCKET_PX;
          if (Math.abs(quantized - prev) >= COLUMN_WIDTH_BUCKET_PX || (quantized === maxW && prev !== maxW)) {
            setUi('columnWidth', quantized);
            if (untracked(scroll.following) && untracked(ui.listRevealed)) scroll.pinImmediately();
          }
        }}
      >
        <If when={openingHistory() && ui.skeletonDelayReady()}>
          <DesktopTranscriptSkeleton assistantSurface={assistantSurface()} />
        </If>

        <If when={coldHistoryError()}>
          <View
            testID="desktop-chat-history-error"
            style={{
              flex: 1,
              alignItems: 'center',
              justifyContent: 'center',
              paddingHorizontal: 24,
              paddingTop: assistantSurface() ? 120 : 24,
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
          <If
            when={
              assistantSurface() &&
              coldOpeningRows().length === 0 &&
              !chat.loading() &&
              !chat.more() &&
              !chat.error()
            }
            else={() => (
              <View style={{ flex: 1, opacity: ui.listRevealed() ? 1 : 0 }} onLayout={() => scheduleListReveal()}>
                <List
                  ref={r => {
                    setUi('listRef', r);
                    if (r && !untracked(openingHistory) && !untracked(ui.listRevealed)) scheduleListReveal();
                  }}
                  testID="desktop-chat-transcript"
                  style={{ flex: 1 }}
                  estimatedItemSize={120}
                  initialScrollAtEnd
                  maintainVisibleContentPosition={scroll.maintainVisibleContentPosition()}
                  onScroll={e => {
                    scroll.onScroll(e);
                    speechFollow.onScroll(e);
                  }}
                  onScrollDragStart={() => {
                    scroll.onScrollDragStart();
                    speechFollow.onTouchStart();
                    speechFollow.pause();
                  }}
                  onScrollDragEnd={() => {
                    scroll.onScrollDragEnd();
                    speechFollow.onTouchEnd();
                  }}
                  onMomentumStart={scroll.onMomentumStart}
                  onMomentumEnd={scroll.onMomentumEnd}
                  onScrollEnd={scroll.onScrollEnd}
                  onLoadMoreAtStart={() => {
                    if (!openingHistory() && ui.listRevealed() && canLoadOlder()) {
                      void loadOlderMessages();
                    }
                  }}
                  each={historyList.keys()}
                  keyExtractor={key => key}
                  header={() => (
                    <View
                      style={{
                        alignItems: 'center',
                        paddingHorizontal: assistantSurface() ? 16 : 24,
                        paddingTop: assistantSurface() ? 120 : 16,
                      }}
                    >
                      <View style={{ width: '100%', maxWidth: chatMaxWidth() }}>
                        <If when={canLoadOlder()}>
                          <View style={{ alignItems: 'center', paddingBottom: 12 }}>
                            <Button
                              style={{
                                height: 30,
                                paddingHorizontal: 14,
                                borderRadius: 15,
                                backgroundColor: p().buttonSolid,
                                alignItems: 'center',
                                justifyContent: 'center',
                                ...DESKTOP_BTN_TRANSITION,
                              }}
                              hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                              disabled={!hasLocalPrefix() && chat.olderLoading()}
                              onPress={() => { void loadOlderMessages(); }}
                            >
                              <NativeShimmerText
                                active={!hasLocalPrefix() && chat.olderLoading()}
                                text={!hasLocalPrefix() && chat.olderLoading() ? t('chat.history.loadingMore') : t('chat.history.loadOlder')}
                                shimmerBaseColor={p().mutedForeground}
                                highlightColor={p().foreground}
                                style={{ fontSize: 12, color: p().foreground, flexShrink: 0 }}
                              />
                            </Button>
                          </View>
                        </If>
                        <If when={!!chat.error()}>
                          <View
                            style={{
                              padding: 12,
                              borderRadius: 10,
                              borderWidth: 1,
                              borderColor: p().error,
                              backgroundColor: p().card,
                              marginBottom: 8,
                            }}
                          >
                            <Text style={{ fontSize: 13, color: p().error }}>{chat.error()}</Text>
                          </View>
                        </If>
                      </View>
                    </View>
                  )}
                  footer={() => (
                    <View
                      style={{
                        alignItems: 'center',
                        paddingHorizontal: assistantSurface() ? 16 : 24,
                        paddingBottom: assistantSurface() ? 16 : 24,
                      }}
                    >
                      <View style={{ width: '100%', maxWidth: chatMaxWidth(), alignSelf: 'center' }}>
                        <If when={session}>
                          <SessionReplyMotionTail
                            motion={replyMotion}
                            enabled={ui.listRevealed() && !desktopStreamingLock()}
                            gap={pendingTailHeader() || (statusInListFooter() && statusBelowRows()) ? 24 : 0}
                          >
                            <If when={!!pendingTailHeader() || (statusInListFooter() && statusBelowRows())}>
                              <View style={{ paddingTop: 24 }}>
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
                                    current={statusCurrent}
                                  />
                                </If>
                              </View>
                            </If>
                          </SessionReplyMotionTail>
                        </If>
                        <If when={assistantSurface() && chat.active() && chat.busy() && !chat.sending()}>
                          <AssistantProcessing bot={resolvedContactBot()} active={chat.active()} />
                        </If>
                        <View style={{ paddingTop: 8 }}>
                          <BlockingRequests chat={chat} />
                        </View>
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
                          const working = () => row().isLastTurn && chat.busy();
                          const presentation = computed(() =>
                            session ? nativeRowTurnPresentation(row(), working()) : undefined,
                          );
                          const hasTurnHeader = () =>
                            row().head.role === 'assistant' && presentation()?.header === true;
                          const hasPendingHeader = () =>
                            session && latestRowKey() !== row().key && pendingHeaders().has(row().head.id);
                          const hasReplyFooter = () => session && presentation()?.footer === true;
                          const followedByStatus = () => latestRowKey() === row().key && statusBelowRows();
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
                            if (isTail && suppressTailGap()) return 0;
                            if (currentRow.head.role === 'user' && !isRestart()) return 28;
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
                          const rowHovered = signal(false);
                          const rowID = () => row().key;
                          const shouldAnimateUserEnter = () =>
                            ui.historyPrimed() && ui.listRevealed() && enteringUserKeys.has(rowID());
                          const trackRow = () => {
                            if (desktopStreamingLock() || !ui.historyPrimed() || !ui.listRevealed()) return false;
                            const id = rowID();
                            if (!session) return row().head.role === 'assistant' && latestRowKey() === id;
                            const count = historyList.keys().length;
                            const isTracked =
                              latestRowKey() === id ||
                              (latestIsReply() && count >= 2 && historyList.indexOf(id) === count - 2);
                            return isTracked && !chat.initialHistoryPending();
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
                              history={history}
                              message={item}
                              speech={remote ? undefined : speech}
                              tps={presentation()?.tps}
                              duration={presentation()?.duration}
                              class={
                                footer
                                  ? footer.followsChanges
                                    ? 'pt-1.5 pb-2 justify-center'
                                    : 'pt-0.5 pb-2 justify-center'
                                  : undefined
                              }
                              style={footer ? { minHeight: footer.followsChanges ? 38 : 34, marginLeft: -5 } : undefined}
                            />
                          );

                          return (
                            <SessionReplyMotionRow
                              motion={replyMotion}
                              rowKey={rowID()}
                              track={trackRow()}
                              entering={false}
                              gap={gap()}
                            >
                              <View
                                style={{ alignItems: 'center', paddingHorizontal: assistantSurface() ? 16 : 24 }}
                                onMouseEnter={isUserRow() ? () => rowHovered.set(true) : undefined}
                                onMouseLeave={isUserRow() ? () => rowHovered.set(false) : undefined}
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
                                  style={{ width: '100%', maxWidth: chatMaxWidth(), alignSelf: 'center', minWidth: 0 }}
                                >
                                  <If when={hasTurnHeader()}>
                                    <NativeTurnHeader
                                      message={turnHeader(row())}
                                      modelName={turnModelName(turnHeader(row()))}
                                      identityKey={row().turn?.turnId}
                                    />
                                  </If>

                                  <DesktopEnterMotion
                                    animate={shouldAnimateUserEnter()}
                                    keyframes={USER_REVEAL_KEYFRAMES}
                                    duration={220}
                                  >
                                    <AssistantTranscriptRow
                                      enabled={assistantSurface()}
                                      outgoing={row().head.role === 'user' && row().head.contextRaw?.role !== 'peer'}
                                      bot={sender()}
                                      active={chat.active()}
                                      queued={chat.queuedAssistantTurn?.(row().head)}
                                      date={row().contact?.date}
                                      joinedBefore={row().contact?.joinedBefore}
                                      joinedAfter={row().contact?.joinedAfter}
                                      failed={!!row().head.error}
                                    >
                                      <NativeTranscriptBody
                                        row={row()}
                                        containerWidth={ui.columnWidth}
                                        speech={remote ? undefined : speech}
                                        speechFollow={remote ? undefined : speechFollow}
                                        autoRead={remote ? undefined : autoRead}
                                        autoReadScope={autoReadScope()}
                                        contactBot={assistantSurface() ? resolvedContactBot() : undefined}
                                        live={working()}
                                        streaming={streaming()}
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
                                        childExecuting={remote ? undefined : id => sessionWork().executing.has(id)}
                                        onOpenChat={target => desktopOpenSession(scopedChatTarget(target))}
                                        onOpenFile={(filePath, target) => openDesktopFile(filePath, target.directory)}
                                        onOpenReadImageFile={(filePath, directory) => openDesktopFile(filePath, directory)}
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
                                              ...(props.target.remote ? { remote: props.target.remote } : {}),
                                            },
                                            row(),
                                          );
                                        }}
                                        onOpenAttachment={openDesktopAttachment}
                                        onOpenLink={openDesktopMarkdownLink}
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
                                      />
                                    </AssistantTranscriptRow>
                                  </DesktopEnterMotion>

                                  <If when={isUserRow()}>
                                    <View
                                      style={{
                                        opacity: rowHovered() ? 1 : 0,
                                        transitionProperty: 'opacity',
                                        transitionDuration: '150ms',
                                        transitionTimingFunction: 'ease-out',
                                      }}
                                    >
                                      {renderActions()}
                                    </View>
                                  </If>

                                  <If when={hasPendingHeader()}>
                                    <View style={{ marginTop: 28 }}>
                                      <NativeTurnHeader
                                        message={turnHeader(row())}
                                        modelName={turnModelName(turnHeader(row()))}
                                        identityKey={row().turn?.turnId}
                                      />
                                    </View>
                                  </If>

                                  <If when={session}>
                                    <NativeTurnInterruption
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
                                      current={statusCurrent}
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
                          );
                        }}
                      </If>
                    );
                  }}
                </List>
              </View>
            )}
          >
            <View
              style={{
                flex: 1,
                alignItems: 'center',
                justifyContent: 'center',
                paddingHorizontal: 24,
                paddingTop: 120,
                paddingBottom: 24,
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
        </If>

        {/* Floating scroll-to-bottom & TTS follow controls anchored above composer */}
        <View
          style={{
            position: 'absolute',
            bottom: 12,
            left: 0,
            right: 0,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
            pointerEvents: 'box-none',
            zIndex: 10,
          }}
        >
          <If when={!remote && speechFollow.visible()}>
            <NativeSpeechFollowButton speech={speech} resume={speechFollow.resume} />
          </If>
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
                ...desktopSpringTransition(440, 26),
              }}
              hoverStyle={desktopFloatingPillHoverStyle()}
              activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
              onPress={() => { scroll.resumeFollowing({ animated: true }); }}
            >
              <Icon name="arrow-down" size={16} color={p().foreground} />
            </Button>
          </DesktopFadeSlide>
        </View>
      </View>

      {/* Bottom Desktop Composer Column */}
      <View
        onLayout={e => onComposerContainerLayout(e.bounds.size.height)}
        style={{
          flexShrink: 0,
          paddingHorizontal: assistantSurface() ? 16 : 24,
          paddingTop: 6,
          paddingBottom: 16,
          alignItems: 'center',
          backgroundColor: 'transparent',
        }}
      >
        <View style={{ width: '100%', maxWidth: chatMaxWidth(), alignSelf: 'center', gap: 8 }}>
          <If when={!assistantSurface()}>
            <history.Indicator />
          </If>

          {/* Background shells/subagents and Todos live in the right-side DesktopWorkStatusPanel on PC (matching Electron). */}

          <NativeQueueEditRecovery chat={chat} onEdited={focusComposerNow} />

          <If when={chat.attachments().length > 0}>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
              <Each of={chat.attachments()} key={att => att.uri || att.name}>
                {att => (
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 6,
                      paddingHorizontal: 10,
                      paddingVertical: 5,
                      borderRadius: 10,
                      borderWidth: 0,
                      backgroundColor: desktopGlassInsetFill(),
                    }}
                  >
                    <Icon name="file-text" size={13} color={p().mutedForeground} />
                    <Text
                      style={{
                        fontSize: 12,
                        color: p().foreground,
                        maxWidth: 180,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {att().name}
                    </Text>
                    <Button
                      accessibilityLabel={t('chat.fileAttachment.actions.removeNamed', { name: att().name })}
                      style={{
                        width: 16,
                        height: 16,
                        borderRadius: 4,
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: p().hover }}
                      onPress={() => chat.removeAttachment(att())}
                    >
                      <Icon name="close" size={11} color={p().mutedForeground} />
                    </Button>
                  </View>
                )}
              </Each>
            </View>
          </If>

          <If when={!assistantSurface()}>
            <DesktopFadeSlide open={() => slashOpen() && filteredCommands().length > 0} offsetY={6}>
              <View
                testID="desktop-slash-popup"
                style={{ ...desktopGlassPopoverStyle(14), padding: 6, gap: 2, overflow: 'hidden' }}
              >
                <Each of={filteredCommands()} key={cmd => text(cmd.name)}>
                  {(cmd, index) => (
                    <Button
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 7,
                        borderRadius: 9,
                        borderWidth: 0,
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                        backgroundColor:
                          ui.slashSelectedIndex() === index() ? desktopGlassActiveFill() : 'transparent',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{
                        backgroundColor:
                          ui.slashSelectedIndex() === index() ? desktopGlassActiveFill() : desktopGlassHoverFill(),
                      }}
                      onMouseEnter={() => setUi('slashSelectedIndex', index())}
                      onPress={() => chat.setDraftText(`/${text(cmd().name)} `)}
                    >
                      <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                        /{text(cmd().name)}
                      </Text>
                      <Text
                        style={{
                          fontSize: 12,
                          color: p().mutedForeground,
                          flex: 1,
                          textAlign: 'right',
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {text(cmd().description)}
                      </Text>
                    </Button>
                  )}
                </Each>
              </View>
            </DesktopFadeSlide>
          </If>

          <If
            when={assistantSurface()}
            else={() => (
              <View style={{ width: '100%', flexDirection: 'column', gap: 0 }}>
                <DesktopTraySlide
                  open={() =>
                    chat.inbox().length > 0 ||
                    !!chat.pendingInboxAdmission() ||
                    !!chat.queueError() ||
                    (goalEnabled() && !!chat.goal.state().goal)
                  }
                >
                  <NativeChatQueue
                    chat={chat}
                    visible={chat.active()}
                    docked
                    onEdited={focusComposerNow}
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
                <View style={{ position: 'relative', width: '100%', zIndex: 1 }}>
                  <DesktopLeaderKeyHint />
                  <View
                    testID="desktop-composer-card"
                  style={{
                    borderRadius: 20,
                    borderWidth: 0,
                    backgroundColor: p().composerSurface,
                    paddingHorizontal: 16,
                    paddingTop: 14,
                    paddingBottom: 10,
                    gap: 8,
                    ...(platform.os === 'android'
                      ? {}
                      : {
                          boxShadow: p().dark
                            ? '0 6px 24px rgba(0, 0, 0, 0.30), 0 1px 4px rgba(0, 0, 0, 0.16)'
                            : '0 4px 20px rgba(0, 0, 0, 0.06), 0 1px 3px rgba(0, 0, 0, 0.04)',
                        }),
                  }}
                >
                  <Input
                    ref={r => { composerInputRef = r; }}
                    testID="desktop-composer-input"
                    multiline
                    submitBehavior="submit"
                    disabled={readOnlyPrompt()}
                    value={chat.draft()}
                    captureKeys={
                      slashOpen() && filteredCommands().length > 0
                        ? SLASH_CAPTURE_KEYS
                        : session
                          ? COMPOSER_SESSION_CAPTURE_KEYS
                          : COMPOSER_CAPTURE_KEYS
                    }
                    onKeyDown={e => {
                      if (e.key === 'Enter' && (e.modifiers.platform || e.modifiers.control)) {
                        void handleSubmit();
                        return;
                      }
                      const cmds = slashOpen() ? filteredCommands() : [];
                      if (cmds.length > 0) {
                        if (e.key === 'ArrowDown') {
                          setUi('slashSelectedIndex', prev => (prev + 1) % cmds.length);
                        } else if (e.key === 'ArrowUp') {
                          setUi('slashSelectedIndex', prev => (prev - 1 + cmds.length) % cmds.length);
                        } else if ((e.key === 'Enter' || e.key === 'Tab') && !e.modifiers.shift) {
                          const picked = cmds[ui.slashSelectedIndex()] ?? cmds[0];
                          if (picked) chat.setDraftText(`/${text(picked.name)} `);
                        } else if (e.key === 'Escape') {
                          setUi('slashDismissed', true);
                        }
                        return;
                      }
                      if (
                        session &&
                        e.key === 'Tab' &&
                        !e.modifiers.control &&
                        !e.modifiers.platform &&
                        !e.modifiers.alt
                      ) {
                        void cycleAgent(e.modifiers.shift ? -1 : 1);
                      }
                    }}
                    onChange={e => chat.setDraftText(e.value)}
                    onSubmit={() => { void handleSubmit(); }}
                    placeholder={desktopVoiceInputPlaceholder(asrSupported())}
                    style={{
                      minHeight: 44,
                      maxHeight: 192,
                      fontSize: 14,
                      lineHeight: 22,
                      color: p().foreground,
                      paddingHorizontal: 2,
                    }}
                  />

                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      paddingTop: 2,
                    }}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                      <Button
                        testID="desktop-composer-attach"
                        accessibilityLabel={t('chat.chatInput.actions.addAttachment')}
                        disabled={readOnlyPrompt()}
                        style={{
                          width: 28,
                          height: 28,
                          borderRadius: 7,
                          alignItems: 'center',
                          justifyContent: 'center',
                          ...desktopSpringTransition(),
                        }}
                        hoverStyle={desktopIconSpringHoverStyle()}
                        activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
                        onPress={() => { void handlePickAttachment(); }}
                      >
                        <Icon name="attachment-2" size={16} color={p().mutedForeground} />
                      </Button>
                      <If when={asrSupported()}>
                        <DesktopDictationButton
                          testID="desktop-composer-dictation"
                          dictation={dictation}
                          disabled={readOnlyPrompt()}
                        />
                      </If>
                      <If when={session}>
                        <NativeGoalChip owner={chat.goal} enabled={goalEnabled()} />
                        <NativeGoalObjectiveCounter armed={goalEnabled() && chat.goal.state().armed} length={chat.draft().length} />
                      </If>
                    </View>

                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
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
                                width: 26,
                                height: 26,
                                borderRadius: 7,
                                borderWidth: 0,
                                alignItems: 'center',
                                justifyContent: 'center',
                                backgroundColor: ui.pickerOpen() === 'agent' ? p().selection : 'transparent',
                                ...DESKTOP_BTN_TRANSITION,
                              }}
                              hoverStyle={{ backgroundColor: p().hover }}
                              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                            >
                              <NativeAgentAvatar name={meta.modelInfo().agentLabel || 'build'} size={18} />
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
                                paddingHorizontal: 8,
                                borderRadius: 8,
                                borderWidth: 0,
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 5,
                                backgroundColor: ui.pickerOpen() === 'model' ? p().selection : 'transparent',
                                ...DESKTOP_BTN_TRANSITION,
                              }}
                              hoverStyle={{ backgroundColor: p().hover }}
                              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                            >
                              <If when={!!meta.modelInfo().modelId}>
                                <NativeModelLogo
                                  modelID={meta.modelInfo().modelId}
                                  providerID={meta.modelInfo().providerId}
                                  size={14}
                                />
                              </If>
                              <Text
                                style={{
                                  fontSize: 12.5,
                                  color: p().foreground,
                                  maxWidth: 180,
                                  numberOfLines: 1,
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {displayModelLabel() || t('chat.modelControls.model')}
                              </Text>
                              <If when={!!compactVariantLabel(meta.modelInfo().variant)}>
                                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                                  {compactVariantLabel(meta.modelInfo().variant)}
                                </Text>
                              </If>
                            </View>
                          }
                        />
                      </If>

                      <If when={chat.busy()}>
                        <DesktopComposerStopButton size={28} secondary={canSendNow() || chat.sending()} />
                      </If>
                      <If when={!chat.busy() || canSendNow() || chat.sending()}>
                        <DesktopComposerSendButton
                          size={28}
                          label={t('chat.chatInput.actions.sendMessageAria')}
                          emptyBg={emptySendFill}
                        />
                      </If>
                    </View>
                  </View>
                </View>
                </View>
              </View>
            )}
          >
            <View style={{ width: '100%', gap: 8 }}>
              <NativeChatQueue chat={chat} visible={chat.active()} docked={false} onEdited={focusComposerNow} />
              {/* WebView-matched Floating Single-Line Pill Composer for Assistant Contact Mode */}
              <View
                testID="desktop-composer-card"
              style={{
                ...desktopGlassPillStyle(24),
                minHeight: 44,
                paddingLeft: 8,
                paddingRight: 7,
                paddingVertical: 6,
                flexDirection: 'row',
                alignItems: 'flex-end',
                gap: 6,
              }}
            >
              <Button
                testID="desktop-composer-attach"
                accessibilityLabel={t('assistants.contact.addFiles')}
                disabled={readOnlyPrompt()}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 15,
                  alignItems: 'center',
                  justifyContent: 'center',
                  marginBottom: 1,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={() => { void handlePickAttachment(); }}
              >
                <Icon name="attachment-2" size={16} color={p().mutedForeground} />
              </Button>
              <If when={asrSupported()}>
                <View style={{ marginBottom: 2 }}>
                  <DesktopDictationButton
                    testID="desktop-assistant-dictation"
                    dictation={dictation}
                    disabled={readOnlyPrompt()}
                  />
                </View>
              </If>

              <Input
                ref={r => { composerInputRef = r; }}
                testID="desktop-composer-input"
                multiline
                submitBehavior="submit"
                disabled={readOnlyPrompt()}
                value={chat.draft()}
                captureKeys={COMPOSER_CAPTURE_KEYS}
                onKeyDown={e => {
                  if (e.key === 'Enter' && (e.modifiers.platform || e.modifiers.control)) void handleSubmit();
                }}
                onChange={e => chat.setDraftText(e.value)}
                onSubmit={() => { void handleSubmit(); }}
                placeholder={t('assistants.contact.placeholder', {
                  name: text(resolvedContactBot().name) || props.target.title || t('assistants.title'),
                })}
                style={{
                  flex: 1,
                  minWidth: 0,
                  minHeight: 32,
                  maxHeight: 160,
                  fontSize: 14,
                  lineHeight: 20,
                  color: p().foreground,
                  paddingVertical: 5,
                  paddingHorizontal: 2,
                }}
              />

              <If
                when={chat.busy() && !canSendNow() && !chat.sending()}
                else={() => (
                  <DesktopComposerSendButton
                    size={30}
                    label={t('assistants.contact.send')}
                    emptyBg={() => p().muted}
                    dimWhenDisabled
                    marginBottom={1}
                  />
                )}
              >
                <DesktopComposerStopButton size={30} marginBottom={1} />
              </If>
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
                      ...desktopSpringTransition(460, 26),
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
                <View style={{ padding: 36, alignItems: 'center', gap: 10 }}>
                  <Icon name="file-text" size={28} color={p().mutedForeground} />
                  <Text style={{ fontSize: 13, color: p().mutedForeground, textAlign: 'center' }}>
                    {preview.error || t('assistants.contact.attachment.loadFailed')}
                  </Text>
                </View>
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

      <If when={session && !assistantSurface()}>
        <DesktopWorkStatusPanel target={props.target} messages={rawMessages} busy={chat.busy} />
      </If>

      <DesktopToastHost
        testID="desktop-chat-action-toast"
        message={ui.actionToast()}
        onDismiss={() => setUi('actionToast', null)}
      />
    </View>
  );
}
