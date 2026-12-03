import {
  batch,
  cleanup,
  Clipboard,
  computed,
  effect,
  host,
  Image,
  keymap,
  Keyboard,
  keyboardFrame,
  openUrl,
  lifecycle,
  List,
  Overlay,
  platform,
  safeArea,
  Scroll,
  setColorScheme,
  signal,
  Storage,
  Text,
  token,
  untracked,
  View,
  windowSize,
  reduceMotion,
  type JSX,
  type NativeComponentRef,
  type ViewRef,
  type ListRef,
  type InputRef,
} from "nsh";
import { Haptics } from 'nsh/mobile';
import { chatPressFeedback, chatStreamFeedback } from './chat-haptics';
import {
  AlertDialog,
  Button,
  createNavStack,
  Input,
  NavStack,
  TextView,
  type TextViewRef,
} from "nsh/base";
import { NativeSelect as Select } from './native-select';
import { createChatChromeState, createNativeChatChrome } from './chat-chrome';
import { NativeChatBackButton, NativeChatHeaderCollapse, NativeChatHeaderEdge } from './chat-chrome-native';
import { HEADER_FADE_LENGTH } from './outer-header-core';
import { headerFadeStyle } from './outer-header';
import { androidChatHeaderLayout, chatHeaderLayout } from './chat-header-layout';
import { nextStreamingHeightFloor } from './streaming-height-floor';
import { NativeComposerChrome, NativeComposerResizeHandle, NativeReadOnlyPromptBanner } from './chat-chrome-surfaces';
import { NativeTabBar } from "./native-tab-bar";
import { language, t } from "./i18n";
import {
  id,
  list,
  messageFrom,
  nameOf,
  record,
  text,
  unwrap,
  type Attachment,
  type ChatTarget,
  type ContactAttachment,
  type ContactAttachmentDescriptor,
  type Message,
  type Project,
  type Row,
} from "./model";
import { assistantPath, connectionSnapshotFrom, native, query, request, sessionPath } from "./runtime";
import { createPageOperations, type PageOperation } from './page-operations';
import { attachmentFrom } from './attachments';
import { NativeAttachmentCard } from './attachment-card';
import { nativeAttachmentSource, nativeMarkdownLink, type NativeMediaSource } from './attachment-presentation';
import { NativeImagePreview } from './native-image-preview';
import {
  app,
  createChat,
  captureHostRequest,
  captureHostOperation,
  awaitNotificationCatalogReady,
  disconnectConnection,
  epoch,
  loadConnections,
  observeRuntime,
  refresh,
  report,
  reportOwnedError,
  registerFeedbackPageOwner,
  run,
  runtimeLifecycle,
  sessionWork,
  switchConnection,
  type SendOptions,
} from "./state";
import { assistantAvatarSvg } from "../ui/src/lib/assistant-avatar/engine";
import { firstAssistantNavigationContact } from '../ui/src/components/assistants/sortAssistantContacts';
import { BotEditor, TaskEditor } from "./features";
import { createBotCreationContext, type BotDefaultContext } from './features-bot-defaults';
import type { TaskEditorCreationContext } from './task-editor-defaults';
import type { ConnectionEditorMutation, ConnectionEditorSnapshot } from './connection-editor-core';
import { NativeConnectionEditor } from './connection-editor';
import { BlockingRequests } from "./blocking";
import { Icon } from './Icon';
import { navigationIconActionClass } from './navigation-actions';
import { YuriMark, YuriWordmark } from './branding';
import { ChatModels } from './chat-models';
import { ChatHeaderActions, NativeChatHeader, type ChatHeaderOption } from './chat-header';
import { TranscriptSearchBar } from './transcript-search-bar';
import { searchTranscriptRows, stepTranscriptSearchIndex, type TranscriptSearchHit } from './transcript-search';
import { compileNativePrompt, magicCommand } from './composer';
import { NativeCommandSuggestions } from './composer-controls';
import { NativeSessionComposer } from './session-composer';
import { observeAndroidGlassMotion } from './glass-surface';
import { createChatComposerCommands } from './chat-composer-commands';
import { isNativeBtwCommand, type NativeCommandIntent } from './composer-command-router';
import { createNativeBtwOwner, NativeBtwPage, NativeConversationQuoteChips } from './chat-btw';
import type { BtwOwner } from './chat-btw-model';
import { createBtwRoutePresentation } from './chat-btw-presentation';
import { appendComposerQuote, EMPTY_COMPOSER_QUOTES } from '../ui/src/stores/composerQuotes';
import { NativeChatTimeline } from './chat-timeline';
import { ContactAttachmentPreview, resolveResourceLink } from './resources';
import { ResourceFilesPage, ResourcePreviewPage, SessionResourceSheet } from './resource-navigation';
import { createResourceConnectionClear } from './resource-retirement';
import { bindResourceWebPreview, resourceWebPreviewIntent } from './resource-web-preview';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { createReadSWR } from './read-swr';
import { resourceParent, resourcePath, resourceWithin } from './resources-model';
import { NativeChatQueue, NativeQueueEditRecovery } from './chat-queue';
import { NativeChatBackgroundWork } from './chat-background-work';
import { NativeChatMcp } from './chat-mcp';
import { NativeChangesSheet, NativeComposerChanges } from './chat-changes';
import type { ChangesSource } from './chat-changes-model';
import { NativeComposerSelection } from './chat-composer-selection';
import { NativeComposerSend } from './composer-send';
import { nativeDensity } from './appearance';
import { NativeReferencePicker } from './composer-references-controls';
import { createNativeReferenceKeyboard } from './composer-reference-keyboard-native';
import { nativeAppearance, nativeChatTextStyle, nativeCodeTextViewStyles } from './appearance';
import { confirmNativeHistoryRevert, createNativeTranscriptHistory, NativeMessageActions } from './transcript-actions';
import { createTranscriptActions } from './transcript-actions-core';
import { NativeTurnChangesCard } from './transcript-changes';
import { turnChangesSignature, workspaceTurnChange } from './transcript-changes-model';
import { isRestartNotice } from '../ui/src/components/chat/message/assistantErrorPresentation';
import { nativeMessageEntry, type NativeBodyRow } from './transcript-body-model';
import { getWorkspacePaths } from '../ui/src/lib/workspacePaths';
import { createSessionOwnershipIndex } from '../ui/src/components/session/sidebar/sessionOwnership';
import { collectTurnWorkspaceToolChanges } from '../ui/src/components/chat/lib/turns/workspaceTurnChanges';
import { createNativeCompactionDisclosure, createNativeRetainedState, NativeTranscriptBody } from './transcript-body';
import type { TranscriptViewport } from './send-flight-plan';
import { createNativeHistoryRows } from './history-rows';
import { createNativeHistoryList } from './history-list';
import { createNativeHistoryScroll } from './history-scroll';
import { createNativeReadingHold } from './history-reading-hold';
import { NativeHistoryLoading } from './history-loading';
import { createNativeHistoryFocus, type NativeHistoryFocusState } from './history-focus';
import { createNativeHistoryFooterController } from './history-footer-controller';
import { createNativePendingHeaders, nativeRowTurnPresentation, nativeSessionReplyStatus, nativeSessionRowGap, nativeTurnHeaderMessage, nativeUserActionsVisible } from './transcript-tools-turn-model';
import { createNativeReplyStatusPresentation, createNativeTurnModelNames, NativeSessionReplyFooter, NativeSessionReplyStatus, NativeTurnError, NativeTurnHeader } from './transcript-tools-turn';
import { ProjectsHome, ProjectDetail, type ProjectsNavigation } from './projects';
import { ProjectsHomeSheet, type ProjectHomeSheetIntent } from './projects-home-sheet';
import { createGuiAppsController, type GuiAppsController, type GuiAppsSource } from './gui-apps';
import { AndroidGuiPreviewSheet, GuiAppsButton, GuiAppsSheet } from './gui-apps-sheet';
import { createNativeGuiAppsSource } from './gui-apps-native';
import { ProjectDirectoryPage } from './projects-directory';
import { ProjectsSearchPage, type ProjectSearchCommand } from './projects-search';
import { createSessionSwitcherSheet, NativeSessionSwitcherPage, NativeSessionSwitcherSheet } from './session-switcher';
import { projectsAttention } from './projects-attention';
import { ScheduledHome, ScheduledTaskDetail } from './schedules';
import { AssistantHome, AssistantDetails, AssistantSettings, assistantChatTarget } from './assistants';
import { AssistantAvatar } from './assistants-avatar-live';
import { AssistantConversationHeader, AssistantProcessing, AssistantTranscriptRow, AssistantWallpaper, assistantTranscriptTopInset } from './assistants-workspace';
import { AssistantComposerField } from './assistants-composer-field';
import { AssistantContactCard, createContactCardBranches } from './assistants-contact-card';
import { NativeSendFlightRow, NativeSubmittedComposerText, createNativeSendFlight } from './assistants-send-flight';
import { sameAttachment } from './drafts';
import { createSessionReplyMotion, SessionReplyMotionRow, SessionReplyMotionTail } from './session-reply-motion';
import { SETTINGS_ENTRIES, SettingsHome, SettingsPage, type SettingsRoute, type SettingsCallbacks } from './settings';
import { SettingsQuotaCredentialsPage } from './settings-quota-credentials';
import type { QuotaCredentialProvider } from './settings-quota-credentials-core';
import { ContextUsageRoute } from './context-usage-route';
import { createNativeRetentionOwner } from './settings-retention';
import type { RetentionController } from './settings-retention-controller';
import { NativeAppearanceSync } from './appearance';
import { NativeToast, type ToastMessage } from './error-notice';
import { NativeDeviceChatPreferences } from './device-chat-preferences-root';
import { deviceChatPreferences } from './settings-preferences-device';
import { createAttachmentPick } from './attachment-pick';
import { NativeComposerAttachmentMenu } from './composer-attachment-menu';
import { createNativeSpeech, createNativeSpeechFollow, invalidateNativeSpeechSettings, NativeSpeechFollowButton } from './speech';
import { retrySpeechSettingsRead } from './speech-core';
import { NativeVoiceActivityIcon } from './voice-activity-icon';
import { createNativeAutoRead } from './native-auto-read';
import { NativeRemoteDesktopPage } from './remote-desktop';
import { createRouteRenderer, type RouteContext, type RouteRenderers } from './route-registry';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { hasUIKitNavigation, NavPage } from './navigation-page';
import { NativeNewSessionPage, type NativeFirstSendPresentation } from './new-session-page';
import { NativeForkProgress, type NativeForkStage } from './fork-progress';
import type { NativeNewSessionPageHandoff, NativeNewSessionSelection } from './new-session';
import { createNewSessionAdmission, type NewSessionAdmissionState } from './new-session-admission';
import { NativeGoalChip, NativeGoalObjectiveCounter, NativeGoalRow } from './chat-goal';
import { createNativeChatStatusPopovers, NativeComposerTasks } from './chat-tasks';
import { createNativeNotificationRoot, nativeNotificationScope } from './notification-root';
import { nativeNotificationAuthorization } from './notification-runtime';
import { installIosLiveActivity } from './ios-live-activity';
import { createNativeAboutDiagnosticsRoot } from './settings-about-root';
import { createNativeSetupTour, NativeSetupTourPage, type SetupTourDetail } from './setup-tour';
import { NativeSetupTourDetailPage } from './setup-tour-details';
import { createNativeHistoryImport, NativeHistoryImportTaskEntry, NativeHistoryImportTasksPage } from './history-import';
import { createSetupTourProgress } from './setup-tour-progress';
import type { HistoryImportController } from './history-import-core';
import { createSettingsVoiceRecognitionAdapter } from './settings-voice-recognition';
import type { VoiceTestAsrAdapter } from './settings-voice-test-core';
import { createChatHoldToTalk } from './chat-hold-to-talk';
import { NativeHoldToTalkOverlay, NativeHoldToTalkTouch } from './chat-hold-to-talk-view';
import type { SpeechSettings } from '../ui/src/lib/voice/speechSettings';
import { connectErrorKey, homeSurfacePhase, isCameraScanCancelled, parseDirectOrPairingScan } from './mobile-init-model';
import {
  createWelcomeUiController,
  MobileConnectionWelcome,
  StartupConnectionSplash,
  type MobileConnectionWelcomeProps,
  type PendingWelcomeConnection,
} from './mobile-welcome';

const action =
  "min-h-11 px-4 py-3 rounded-xl bg-secondary active:bg-accent disabled:opacity-40 items-center justify-center";
const quiet =
  "min-h-11 px-3 py-2 rounded-xl active:bg-accent items-center justify-center";
const field = "min-h-12 px-3 py-3 rounded-xl bg-card text-foreground android:placeholder:text-foreground/70";
const appearancePreference = signal<"system" | "light" | "dark">("system");
type TourOwner = { id: string; hostID: string; identity: string; directory?: string; controller: ReturnType<typeof createNativeSetupTour> };
type Route =
  | { kind: "root" }
  | { kind: "connect"; link?: string; edit?: ConnectionEditorMutation }
  | { kind: 'connection-editor'; id: string }
  | { kind: "project"; project: Project; createWorktree?: boolean }
  | { kind: "chat"; target: ChatTarget; messageID?: string; handoff?: NativeNewSessionPageHandoff; firstSend?: NativeFirstSendPresentation; forked?: boolean }
  | { kind: 'new-session'; project?: Project; directory?: string }
  | { kind: 'project-directory' }
  | { kind: 'remote-desktop' }
  | { kind: 'project-search'; directory?: string }
  | { kind: 'session-switcher'; source?: ChatTarget }
  | { kind: "files"; directory: string; path: string; registering?: boolean; sessionId?: string }
  | { kind: "preview"; title: string; content: string }
  | { kind: 'resource-preview'; directory: string; path: string; targetLine?: number; expectedHost?: RuntimeScope | null; tourOwner?: TourOwner; sessionId?: string }
  | { kind: 'contact-attachment-preview'; file: ContactAttachment; expectedHost: RuntimeScope }
  | { kind: "task"; item: Row }
  | { kind: "bot-editor"; bot?: Row; defaultContext?: BotDefaultContext }
  | { kind: 'assistant-details'; bot: Row }
  | { kind: 'settings'; route: SettingsRoute; tourOwner?: TourOwner }
  | { kind: 'setup-tour'; owner: TourOwner }
  | { kind: 'setup-tour-detail'; owner: TourOwner; detail: SetupTourDetail }
  | { kind: 'history-import-tasks'; history: HistoryImportController; owner?: TourOwner }
  | { kind: 'settings-home'; directory?: string }
  | { kind: 'settings-quota'; provider: QuotaCredentialProvider; providerName: string; directory?: string; hostID: string; generation: number }
  | { kind: 'context-usage'; source: Extract<Route, { kind: 'chat' }>; chat: ReturnType<typeof createChat>; current: () => boolean }
  | {
      kind: 'btw';
      source: Extract<Route, { kind: 'chat' }>;
      owner: BtwOwner;
      state: () => ReturnType<BtwOwner['snapshot']>;
      target: ChatTarget;
      operation: () => PageOperation | null;
      model: () => { providerID?: string; modelID: string; label: string } | undefined;
      onOpenLink?: (href: string) => void;
      active: () => boolean;
    }
  | { kind: "task-editor"; item?: Row; creationContext?: TaskEditorCreationContext }
  | { kind: "models"; target: ChatTarget };
const nav = createNavStack<Route>([{ kind: "root" }]);
const resourceConnectionClear = createResourceConnectionClear(nav);
const tourProgress = createSetupTourProgress(Storage);
const tourHistoryOwners = new Map<string, ReturnType<typeof createNativeHistoryImport>>();
const tourOwners = new Set<TourOwner>();
const tourRootOperation = signal<ReturnType<typeof captureHostOperation> | null>(null);
const voiceSettingsRevision = signal(0);
const voiceSettingsScope = () => app.runtimeScope()?.lease;
const voiceSettingsRead = createReadSWR(voiceSettingsScope);
let dictationSnapshot: { scope: RuntimeScope; provider: SpeechSettings['sttProvider'] | null } | undefined;
let nextChatVoiceOwner = 0;
const tourHistoryMonitor = signal<ReturnType<typeof createNativeHistoryImport> | null>(null);
function closeTour(owner: TourOwner) {
  nav.setRoutes(nav.routes().filter(route => !(route.kind === 'setup-tour' || route.kind === 'setup-tour-detail' || route.kind === 'history-import-tasks') || route.owner !== owner).filter(route => !(route.kind === 'settings' || route.kind === 'resource-preview') || route.tourOwner !== owner));
}
function setupHistory(directory: string | undefined, operation: ReturnType<typeof captureHostOperation>) {
  const connection = app.connection();
  if (!connection || !operation.current()) throw new Error('host_operation_stale');
  const key = JSON.stringify([connection.id, connection.url, connection.authorizationID, directory ?? null]);
  let owner = tourHistoryOwners.get(key);
  if (!owner) {
    owner = createNativeHistoryImport({ directory, operation, onJobsSettled: () => {
      const admitted = tourRootOperation(), selected = app.connection();
      if (admitted?.current() && selected?.id === connection.id && selected.url === connection.url && selected.authorizationID === connection.authorizationID) return refresh();
    } });
    tourHistoryOwners.set(key, owner);
  } else if (!owner.current()) void owner.replaceLane(operation).then(adopted => { if (adopted) return owner?.ensureDiscovery(); }).catch(report);
  tourHistoryMonitor.set(owner);
  return owner;
}
async function openSetupTour(directory?: string) {
  const operation = tourRootOperation(), hostID = app.connection()?.id;
  if (!operation?.current() || !hostID) return;
  const saved = await tourProgress.read(hostID);
  if (!operation.current()) return;
  const connection = app.connection(), identity = JSON.stringify([connection?.id, connection?.url, connection?.authorizationID]);
  const retained = [...tourOwners].find(owner => owner.identity === identity && owner.directory === directory);
  if (retained) {
    if (nav.routes().some(route => route.kind === 'setup-tour' && route.owner === retained)) return;
    if (retained.controller.reopen()) nav.push({ kind: 'setup-tour', owner: retained });
    return;
  }
  const historyImport = setupHistory(directory, operation);
  let owner: TourOwner;
  const controller = createNativeSetupTour({ directory, historyImport, operation, step: saved?.step,
    onMove: step => { void tourProgress.save(hostID, { step, dismissed: false }).catch(report); },
    onClose: () => { void tourProgress.save(hostID, { step: owner.controller.snapshot().step, dismissed: true }).catch(report); closeTour(owner); },
  });
  owner = { id: id(), hostID, identity, directory, controller };
  tourOwners.add(owner); nav.push({ kind: 'setup-tour', owner });
}
const mountedChats = new WeakMap<Extract<Route, { kind: 'chat' }>, ReturnType<typeof createChat>>();
function retainedChatRoute(): Extract<Route, { kind: 'chat' }> | undefined {
  const routes = nav.routes(), top = routes.at(-1);
  if (top?.kind === 'chat') return top;
  if (top?.kind === 'context-usage') return top.source;
  if (top?.kind === 'btw') return top.source;
  const source = top?.kind === 'project-search' ? routes.at(-2) : top;
  if (source?.kind === 'chat') return source;
  if (source?.kind === 'session-switcher') {
    const chat = routes.at(top?.kind === 'project-search' ? -3 : -2);
    if (chat?.kind === 'chat' && chat.target === source.source) return chat;
  }
}
const retentionController = signal<RetentionController | undefined>(undefined);
const botCreationContext = createBotCreationContext(epoch);
const openBotEditor = (bot?: Row) => nav.push({ kind: 'bot-editor', bot, defaultContext: bot ? undefined : botCreationContext.snapshot() });
function openTaskEditor(item?: Row) {
  const context = item ? undefined : botCreationContext.snapshot();
  const project = context?.directory ? app.projects().filter(project => resourceWithin(context.directory!, project.path)).sort((a, b) => b.path.length - a.path.length)[0] : undefined;
  nav.push({ kind: 'task-editor', item, creationContext: context?.directory && context.selection && project ? {
    projectID: project.id, directory: context.directory, selection: { ...context.selection, ...(context.agent ? { agent: context.agent } : {}) },
  } : undefined });
}
const projectChangesSource = signal<Extract<ChangesSource, { kind: 'workspace' }> | null>(null);
function showChat(route: Extract<Route, { kind: 'chat' }>) {
  nav.setRoutes([...nav.routes().slice(0, 1), route]);
}
const openChat = (target: ChatTarget, options?: { messageID?: string; forked?: boolean }) => showChat({ kind: 'chat', target, messageID: options?.messageID, ...(options?.forked ? { forked: true } : {}) });
function openResourceFile(path: string, directory: string, targetLine?: number) {
  const root = resourcePath(directory), absolute = resourcePath(path.startsWith('/') ? path : root + '/' + path);
  if (!resourceWithin(absolute, root)) throw new Error(t('mobile.files.error.readUnavailable'));
  const source = nav.routes().at(-1);
  const sessionId = source?.kind === 'chat' && source.target.kind === 'session' && resourcePath(source.target.directory) === root ? source.target.id
    : (source?.kind === 'resource-preview' || source?.kind === 'files') && resourcePath(source.directory) === root ? source.sessionId : undefined;
  nav.push({ kind: 'resource-preview', directory: root, path: absolute, targetLine, ...(sessionId ? { sessionId } : {}) });
}
function replaceCollectionDirectory(directory: string | undefined, route: SettingsRoute) {
  const source = nav.routes().at(-1);
  if (source?.kind !== 'settings' || source.route.page !== route.page) return;
  nav.replace({ ...source, route: { ...route, directory } });
}
const settingsCallbacks: SettingsCallbacks = {
  onOpen: route => {
    const source = nav.routes().at(-1);
    const directory = route.directory ?? (source?.kind === 'settings' ? source.route.directory
      : source?.kind === 'settings-home' || source?.kind === 'project-search' ? source.directory
      : source?.kind === 'chat' ? source.target.directory
      : source?.kind === 'new-session' ? source.directory ?? source.project?.path
       : source?.kind === 'project' ? source.project.path
       : source?.kind === 'setup-tour' || source?.kind === 'setup-tour-detail' ? source.owner.directory : undefined);
    const tourOwner = source?.kind === 'setup-tour' || source?.kind === 'setup-tour-detail' ? source.owner : source?.kind === 'settings' ? source.tourOwner : undefined;
    nav.push({ kind: 'settings', route: { ...route, ...(directory ? { directory } : {}) }, ...(tourOwner ? { tourOwner } : {}) });
  },
  onBack: () => nav.pop(),
  onCollectionDirectory: replaceCollectionDirectory,
  onConnect: () => nav.push({ kind: 'connect' }),
  onEditConnection: id => nav.push({ kind: 'connection-editor', id }),
  onAssistants: () => settingsCallbacks.onOpen({ page: 'assistants' }),
  onManageQuotaCredentials: (provider, providerName, directory) => {
    const source = nav.routes().at(-1), hostID = app.connection()?.id;
    if (!hostID || source?.kind !== 'settings' || source.route.page !== 'providers' || source.route.directory !== directory) return;
    nav.push({ kind: 'settings-quota', provider, providerName, directory, hostID, generation: epoch() });
  },
};
const projectsNavigation: ProjectsNavigation = {
  onOpenChat: openChat,
  onOpenProject: project => nav.push({ kind: 'project', project }),
  onOpenFiles: directory => nav.push({ kind: 'files', directory, path: directory }),
  onOpenChanges: (directory, project?: Project) => projectChangesSource.set({ kind: 'workspace', directory, workspaceDirectories: getWorkspacePaths(project) }),
  onEditProject: project => nav.push({ kind: 'settings', route: { page: 'projects', entity: project.id, directory: project.path } }),
  onAddProject: () => nav.push({ kind: 'project-directory' }),
  onOpenSearch: () => nav.push({ kind: 'project-search' }),
  onNewWorktree: project => nav.push({ kind: 'project', project, createWorktree: true }),
  onOpenArchivedSessions: () => nav.push({ kind: 'settings', route: { page: 'archived-sessions' } }),
  onRemoteDesktop: () => nav.push({ kind: 'remote-desktop' }),
  onNewSession: project => nav.push({ kind: 'new-session', project }),
  onWorktreeCreated: (project, directory) => nav.push({ kind: 'new-session', project, directory }),
  onScanQr: () => {
    void scanWelcomeConnection({ fromConnectedHome: true });
  },
  onSwitchInstance: id => { if (id) void run(() => switchConnection(id)); else nav.push({ kind: 'settings', route: { page: 'instances' } }); },
};
function pageScope() {
  return createPageOperations().displayCurrent;
}
function projectSearchCommands(directory?: string): ProjectSearchCommand[] {
  const project = directory ? app.projects().filter(project => resourceWithin(directory, project.path)).sort((a, b) => b.path.length - a.path.length)[0] : undefined;
  const previous = nav.routes().at(-2);
  const source = previous?.kind === 'chat' ? previous.target : undefined;
  const sourceRoute = retainedChatRoute();
  const sourceChat = sourceRoute ? mountedChats.get(sourceRoute) : undefined;
  const closeAndOpen = (route: Route) => { batch(() => { nav.pop(); nav.push(route); }); };
  return [
    ...SETTINGS_ENTRIES.map(entry => ({ id: `settings:${entry.page}`, title: t(entry.title), group: 'settings' as const, onSelect: () => closeAndOpen({ kind: 'settings', route: { page: entry.page, directory } }) })),
    { id: 'new-session', title: t('commandPalette.item.newSession'), group: 'commands', onSelect: () => closeAndOpen({ kind: 'new-session', project, directory }) },
    { id: 'setup-tour', title: t('tour.open'), group: 'commands', onSelect: () => { nav.pop(); void run(() => openSetupTour(directory)); } },
    { id: 'toggle-sidebar', title: t('commandPalette.item.showSessionSwitcher'), group: 'commands', onSelect: () => closeAndOpen({ kind: 'session-switcher', source }) },
    ...(sourceRoute?.target.kind === 'session' && sourceChat ? [{ id: 'show-context-usage', title: t('commandPalette.item.showContextUsage'), group: 'commands' as const, onSelect: () => {
      if (mountedChats.get(sourceRoute) !== sourceChat || epoch() !== sourceChat.messageScope.generation || app.connection()?.id !== sourceChat.messageScope.hostID) return;
      closeAndOpen({ kind: 'context-usage', source: sourceRoute, chat: sourceChat, current: () => mountedChats.get(sourceRoute) === sourceChat && epoch() === sourceChat.messageScope.generation && app.connection()?.id === sourceChat.messageScope.hostID });
    } }] : []),
    ...(project ? [{ id: 'new-worktree', title: t('commandPalette.item.newWorktreeDraft'), group: 'commands' as const, onSelect: () => closeAndOpen({ kind: 'project', project, createWorktree: true }) }] : []),
    { id: 'project:add', title: t('commandPalette.item.addProject'), group: 'commands', onSelect: () => closeAndOpen({ kind: 'project-directory' }) },
    { id: 'connect', title: t('mobile.connect.connectButton'), group: 'commands', onSelect: () => closeAndOpen({ kind: 'connect' }) },
    { id: 'open-settings', title: t('commandPalette.item.openSettings'), group: 'commands', onSelect: () => closeAndOpen({ kind: 'settings-home', directory }) },
  ];
}
function Group(props: { title: string; children?: JSX.Element }) {
  return (
    <View class="gap-2">
      <Text class="text-xs text-muted-foreground px-1">{props.title}</Text>
      <View class="rounded-2xl bg-card p-3 gap-3">{props.children}</View>
    </View>
  );
}
function Hint(props: { value: string }) {
  return <Text class="text-sm text-muted-foreground py-4">{props.value}</Text>;
}

function ReauthorizeConnection(props: { edit: ConnectionEditorMutation }) {
  const link = signal(""),
    url = signal(props.edit.url),
    password = signal(""),
    credential = signal(""),
    label = signal(props.edit.label),
    pending = signal(false),
    scanning = signal(false),
    error = signal(""),
    pasteError = signal("");
  const advanced = signal(!!props.edit.url);
  async function pasteLink() {
    if (pending() || scanning()) return;
    error.set("");
    pasteError.set("");
    try {
      const value = (await Clipboard.readText()).trim();
      if (!value) { pasteError.set(t("mobile.connect.link.pasteFallback")); return; }
      link.set(value);
      const parsed = parseDirectOrPairingScan(value);
      if (parsed.kind !== "pairing") error.set(t("mobile.connect.link.invalid"));
    } catch {
      pasteError.set(t("mobile.connect.link.pasteFallback"));
    }
  }
  async function scanQr() {
    if (pending() || scanning()) return;
    const source = nav.routes().at(-1);
    const generation = epoch();
    scanning.set(true);
    error.set("");
    pasteError.set("");
    try {
      const raw = await native<string>("camera.scan", platform.os === 'android' ? { backLabel: t('header.actions.backAria') } : undefined);
      if (nav.routes().at(-1) !== source || generation !== epoch() || !raw) return;
      const parsed = parseDirectOrPairingScan(raw);
      if (parsed.kind === "pairing") await connect({ pairingLink: parsed.link, url: "" });
      else if (parsed.kind === "url") {
        advanced.set(true);
        url.set(parsed.url);
        await connect({ pairingLink: "", url: parsed.url });
      }
      else error.set(t("mobile.connect.scan.invalid"));
    } catch (failure) {
      if (!isCameraScanCancelled(failure)) error.set(t(connectErrorKey(failure)));
    } finally {
      scanning.set(false);
    }
  }
  async function connect(scanned?: { pairingLink: string; url: string }) {
    if (pending() || (scanning() && !scanned)) return;
    error.set("");
    pasteError.set("");
    pending.set(true);
    try {
      const snapshot = await native<ConnectionEditorSnapshot>("connection.connect", {
        id: props.edit.id,
        version: props.edit.version,
        pairingLink: scanned?.pairingLink ?? link(),
        url: scanned?.url ?? url(),
        password: scanned ? "" : password(),
        token: scanned ? "" : credential(),
        label: label(),
      });
      snapshot.connections = connectionSnapshotFrom(snapshot).connections;
      link.set("");
      password.set("");
      credential.set("");
      if (snapshot.runtimeInvalidated === true) {
        await loadConnections({ forceReconnect: true });
        await refresh();
      } else app.connections.set(snapshot.connections);
      if (snapshot.runtimeInvalidated !== true) nav.pop(2); else nav.popToRoot();
    } catch (failure) {
      error.set(t(connectErrorKey(failure)));
    } finally {
      pending.set(false);
    }
  }
  return (
    <NavPage
      title={t("mobile.connect.welcome.title")}
      overlayContent
      class="flex-1 bg-background"
    >
      <Scroll class="flex-1" contentClass="p-5 gap-6 pb-10" contentStyle={androidNavigationHeaderTopInset() > 0 ? { paddingTop: 20 + androidNavigationHeaderTopInset() } : undefined}>
        <View class="py-6 gap-3">
          <YuriMark size="hero" decorative />
          <YuriWordmark size="hero" />
          <Hint value={t("mobile.connect.welcome.pairingHint")} />
        </View>
        <If when={canScanQr()}><Button
          testID="connect-scan-qr"
          class={action}
          disabled={pending() || scanning()}
          onPress={() => { void scanQr(); }}
        >
          <View class="flex-row items-center gap-2">
            <Icon name="scan-2" size={18} />
            <Text class="text-foreground">{t("mobile.connect.scanQr")}</Text>
          </View>
        </Button></If>
        <Group title={t("mobile.connect.link.label")}>
          <View class="flex-row items-center gap-2">
            <Input
              testID="pairing-link"
              class={field + " flex-1 min-w-0"}
              value={link()}
              onChange={(e) => { link.set(e.value); error.set(""); pasteError.set(""); }}
              placeholder={t("mobile.connect.link.placeholder")}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Button
              testID="pairing-link-paste"
              class={action}
              disabled={pending() || scanning()}
              accessibilityLabel={t("mobile.connect.link.paste")}
              onPress={() => { void pasteLink(); }}
            >
              <Icon name="clipboard" size={18} />
            </Button>
          </View>
          <Text class="text-xs text-muted-foreground">
            {t("mobile.connect.link.help")}
          </Text>
          <If when={!!pasteError()}>
            <Text class="text-xs text-destructive">{pasteError()}</Text>
          </If>
        </Group>
        <If when={!!error()}>
          <Text testID="connect-error" class="text-sm text-destructive">{error()}</Text>
        </If>
        <Button
          testID="connect-submit"
          class="min-h-12 px-4 py-3 rounded-full bg-primary active:opacity-90 disabled:opacity-40 items-center justify-center"
          disabled={pending() || scanning()}
          onPress={() => {
            void connect();
          }}
        >
          <Text class="text-primary-foreground font-medium">
            {pending()
              ? t("mobile.connect.connecting")
              : t("mobile.connect.connectButton")}
          </Text>
        </Button>
        <Button class={quiet} onPress={() => advanced.set(!advanced())}>
          <Text class="text-muted-foreground">
            {t("mobile.connect.manual.toggle")}
          </Text>
        </Button>
        <If when={advanced()}>
          <Group title={t("mobile.connect.advanced")}>
            <Input
              testID="server-url"
              class={field}
              value={url()}
              onChange={(e) => { url.set(e.value); error.set(""); }}
              placeholder={t("mobile.connect.url.label")}
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Input
              class={field}
              value={label()}
              onChange={(e) => label.set(e.value)}
              placeholder={t("mobile.instances.label.placeholder")}
            />
            <Input
              class={field}
              masked
              value={password()}
              onChange={(e) => { password.set(e.value); error.set(""); }}
              placeholder={t("mobile.connect.password.label")}
            />
            <Input
              class={field}
              masked
              value={credential()}
              onChange={(e) => { credential.set(e.value); error.set(""); }}
              placeholder={t("mobile.connect.token.label")}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </Group>
        </If>
        <If when={app.connections().length > 0}>
          <Group title={t("mobile.connect.saved.title")}>
            <Each of={app.connections()}>
              {(connection) => (
                <Button
                  class={quiet}
                  disabled={pending() || scanning()}
                  onPress={() => {
                    error.set("");
                    pending.set(true);
                    void (async () => {
                      try { await switchConnection(connection().id); nav.popToRoot(); }
                      catch (failure) { error.set(t(connectErrorKey(failure))); }
                      finally { pending.set(false); }
                    })();
                  }}
                >
                  <View class="flex-row items-center gap-2">
                    <Text class="text-foreground flex-1">{connection().label}</Text>
                    <If when={connection().transport === "relay"}>
                      <Text class="text-xs text-muted-foreground">{t("mobile.connect.relay.badge")}</Text>
                    </If>
                  </View>
                  <Text class="text-xs text-muted-foreground">
                    {connection().url}
                  </Text>
                </Button>
              )}
            </Each>
          </Group>
        </If>
      </Scroll>
    </NavPage>
  );
}

function Projects() {
  const current = pageScope();
  const request = captureHostRequest();
  const search = signal("");
  return (
    <View class="flex-1 gap-2">
      <View class="px-5 gap-2">
        <Input
          class={field}
          value={search()}
          onChange={(e) => search.set(e.value)}
          placeholder={t("mobile.sessions.search.placeholder")}
        />
        <Button
          class={quiet}
          onPress={() => {
            void run(async () => {
              const home = record(await request("/api/fs/home"));
              const path = text(home.home);
              nav.push({
                kind: "files",
                directory: path,
                path,
                registering: true,
              });
            });
          }}
        >
          <Text class="text-foreground">
            {t("sessions.sidebar.header.actions.addProject")}
          </Text>
        </Button>
      </View>
      <Scroll class="flex-1" contentClass="p-5 gap-4">
        <If when={app.projects().length === 0}>
          <Hint value={t("mobile.sessions.empty.noProjectsTitle")} />
        </If>
        <Each of={app.projects()}>
          {(project) => (
            <View class="bg-card rounded-2xl p-4 gap-3">
              <Button
                class="min-h-11 gap-1"
                onPress={() =>
                  nav.push({ kind: "project", project: project() })
                }
              >
                <Text class="text-xl font-semibold text-foreground">
                  {project().name}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {project().path}
                </Text>
              </Button>
              <Each
                of={app
                  .sessions()
                  .filter(
                    (s) =>
                      s.directory === project().path &&
                      (!search() ||
                        s.title.toLowerCase().includes(search().toLowerCase())),
                  )
                  .slice(0, 12)}
              >
                {(session) => (
                  <Button
                    class="min-h-12 py-2 border-t border-border"
                    onPress={() => openChat({ kind: "session", ...session() })}
                  >
                    <Text class="text-base text-foreground">
                      {session().title}
                    </Text>
                  </Button>
                )}
              </Each>
              <Button
                class={action}
                onPress={() => {
                  if (current()) nav.push({ kind: 'new-session', project: project() });
                }}
              >
                <Text class="text-foreground">
                  {t("sessions.switcher.draftTitle")}
                </Text>
              </Button>
            </View>
          )}
        </Each>
      </Scroll>
    </View>
  );
}
function ProjectPage(props: { project: Project }) {
  const current = pageScope();
  return (
    <NavPage
      title={props.project.name}
      class="flex-1 bg-background"
      headerRight={
        <Button
          class={navigationIconActionClass()}
          accessibilityLabel={t('mobile.sessions.newSessionAria')}
          onPress={() => {
            if (current()) nav.push({ kind: 'new-session', project: props.project });
          }}
        >
          <Icon name="add" />
        </Button>
      }
    >
      <View class="flex-row px-4 gap-2">
        <Button
          class={action}
          onPress={() =>
            nav.push({
              kind: "files",
              directory: props.project.path,
              path: props.project.path,
            })
          }
        >
          <Text class="text-foreground">{t("mobile.menu.files")}</Text>
        </Button>
        <Button
          class={action}
          onPress={() =>
            projectChangesSource.set({ kind: 'workspace', directory: props.project.path, workspaceDirectories: getWorkspacePaths(props.project) })
          }
        >
          <Text class="text-foreground">{t("mobile.menu.changes")}</Text>
        </Button>
      </View>
      <List
        class="flex-1"
        contentClass="p-5 gap-2"
        each={app.sessions().filter((s) => s.directory === props.project.path)}
        keyExtractor={(s) => s.id}
      >
        {(item) => (
          <Button
            class="min-h-14 py-3 border-b border-border"
            onPress={() => openChat({ kind: "session", ...item() })}
          >
            <Text class="text-foreground">{item().title}</Text>
          </Button>
        )}
      </List>
    </NavPage>
  );
}
function Bots() {
  return (
    <Scroll class="flex-1" contentClass="p-5 gap-3">
      <Button class={action} onPress={() => openBotEditor()}>
        <Text class="text-foreground">{t("assistants.settings.create")}</Text>
      </Button>
      <Each of={app.bots()}>
        {(bot) => (
          <Button
            class="bg-card rounded-2xl p-4 min-h-20 flex-row gap-4 items-center"
            onPress={() =>
              openChat({
                kind: "assistant",
                id: text(bot().id),
                title: text(bot().name),
                directory: text(bot().effectiveWorkspacePath),
              })
            }
          >
            <Image
              src={
                "data:image/svg+xml," +
                encodeURIComponent(
                  assistantAvatarSvg(text(bot().avatarSeed) || text(bot().id)),
                )
              }
              style={{ width: 48, height: 48 }}
            />
            <View class="flex-1 gap-1">
              <Text class="text-lg font-semibold text-foreground">
                {text(bot().name)}
              </Text>
              <Text class="text-sm text-muted-foreground">
                {text(record(bot().latestMessagePreview).text) ||
                  text(bot().modelID)}
              </Text>
            </View>
            <If when={bot().working === true}>
              <Text class="text-muted-foreground">
                {t("mobile.tabs.activity.loading")}
              </Text>
            </If>
          </Button>
        )}
      </Each>
    </Scroll>
  );
}

function Schedules() {
  return (
    <Scroll class="flex-1" contentClass="p-5 gap-3">
      <Button class={action} onPress={() => openTaskEditor()}>
        <Text class="text-foreground">
          {t("sessions.scheduledTasks.dialog.actions.create")}
        </Text>
      </Button>
      <Each of={app.tasks()}>
        {(item) => (
          <Button
            class="bg-card rounded-2xl p-4 gap-2 min-h-20"
            onPress={() => nav.push({ kind: "task", item: item() })}
          >
            <Text class="text-lg text-foreground">
              {text(record(item().task).name)}
            </Text>
            <Text class="text-sm text-muted-foreground">
              {record(item().task).enabled
                ? t("sessions.scheduledTasks.editor.enabled.label")
                : t("sessions.scheduledTasks.dialog.taskToggle.paused")}
            </Text>
          </Button>
        )}
      </Each>
    </Scroll>
  );
}
function SchedulePage(props: { item: Row }) {
  const current = pageScope();
  const request = captureHostRequest();
  const fallback = signal(record(props.item.task));
  const task = () =>
    record(
      app
        .tasks()
        .find(
          (item) =>
            item.projectId === props.item.projectId &&
            record(item.task).id === fallback().id,
        )?.task ?? fallback(),
    );
  const pending = signal(false);
  const notice = signal("");
  const base = `/api/projects/${encodeURIComponent(text(props.item.projectId))}/scheduled-tasks`;
  async function mutate(work: () => Promise<unknown>) {
    if (pending() || !current()) return;
    pending.set(true);
    await run(async () => {
      await work();
      if (current()) await refresh();
    });
    pending.set(false);
  }
  return (
    <NavPage
      title={text(task().name)}
      overlayContent
      class="flex-1 bg-background"
      headerRight={
        <Button
          class={navigationIconActionClass()}
          accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.edit')}
          onPress={() =>
            nav.push({
              kind: "task-editor",
              item: { ...props.item, task: task() },
            })
          }
        >
          <Icon name="edit" />
        </Button>
      }
    >
      <Scroll class="flex-1" contentClass="p-5 gap-5" contentStyle={androidNavigationHeaderTopInset() > 0 ? { paddingTop: 20 + androidNavigationHeaderTopInset() } : undefined}>
        <Group title={t("sessions.scheduledTasks.editor.prompt.label")}>
          <TextView
            markdown={text(record(task().execution).prompt)}
            styles={nativeCodeTextViewStyles()}
            selectable
            class="text-foreground"
          />
        </Group>
        <Group title={t("sessions.scheduledTasks.editor.scheduleType.label")}>
          <Text class="text-foreground">
            {scheduleSummary(record(task().schedule))}
          </Text>
        </Group>
        <If when={notice()}>
          <Text class="text-sm text-muted-foreground">{notice()}</Text>
        </If>
        <Button
          class={action}
          disabled={pending()}
          onPress={() => {
            void mutate(async () => {
              const enabled = !task().enabled;
              const response = record(
                await request(base, "PATCH", {
                  task: { id: task().id, enabled },
                }),
              );
              if (current()) fallback.set({ ...task(), enabled });
              if (current())
                notice.set(
                  response.schedulerSynced === false
                    ? t("sessions.scheduledTasks.dialog.toast.saved") +
                        " · " +
                        t("sessions.scheduledTasks.dialog.status.error")
                    : "",
                );
            });
          }}
        >
          <Text class="text-foreground">
            {task().enabled
              ? t("sessions.scheduledTasks.dialog.actions.pause")
              : t("sessions.scheduledTasks.dialog.actions.resume")}
          </Text>
        </Button>
        <Button
          class={action}
          disabled={pending() || !task().enabled}
          onPress={() => {
            void mutate(() =>
              request(
                `${base}/${encodeURIComponent(text(task().id))}/run`,
                "POST",
                {},
              ),
            );
          }}
        >
          <Text class="text-foreground">
            {t("sessions.scheduledTasks.dialog.actions.runNow")}
          </Text>
        </Button>
      </Scroll>
    </NavPage>
  );
}

function scheduleSummary(schedule: Row): string {
  const kind = text(schedule.kind);
  const label =
    kind === "daily"
      ? t("sessions.scheduledTasks.editor.scheduleType.daily")
      : kind === "weekly"
        ? t("sessions.scheduledTasks.editor.scheduleType.weekly")
        : kind === "once"
          ? t("sessions.scheduledTasks.editor.scheduleType.once")
          : t("sessions.scheduledTasks.editor.scheduleType.cron");
  const times = Array.isArray(schedule.times)
    ? schedule.times.filter((value) => typeof value === "string").join(", ")
    : text(schedule.time);
  return [
    label,
    text(schedule.date),
    kind === "cron" ? text(schedule.cron) : times,
    text(schedule.timezone),
  ]
    .filter(Boolean)
    .join(" · ");
}

function Settings() {
  const appearance = appearancePreference;
  const filter = signal("");
  function setAppearance(value: "system" | "light" | "dark") {
    appearance.set(value);
    setColorScheme(value);
    void Storage.setItem("appearance", value).catch(report);
  }
  return (
    <Scroll class="flex-1" contentClass="p-5 gap-5">
      <Input
        class={field}
        value={filter()}
        onChange={(e) => filter.set(e.value)}
        placeholder={t("mobile.connect.saved.title")}
      />
      <Group title={t("mobile.connect.saved.title")}>
        <Each of={app.connections().filter((c) => c.label.includes(filter()))}>
          {(connection) => (
            <View class="gap-1">
              <Button
                class={quiet}
                onPress={() => {
                  void run(() => switchConnection(connection().id));
                }}
              >
                <Text class="text-foreground">{connection().label}</Text>
                <Text class="text-xs text-muted-foreground">
                  {connection().url}
                </Text>
              </Button>
              <Button
                class={quiet}
                onPress={() => {
                  void run(async () => {
                    const answer = await AlertDialog.show({
                      title: t("mobile.connect.history.remove"),
                      description: t("mobile.connect.history.removeHint", {
                        name: connection().label,
                      }),
                      actions: [
                        {
                          id: "cancel",
                          label: t("mobile.instances.cancelEdit"),
                          role: "cancel",
                        },
                        {
                          id: "delete",
                          label: t("mobile.instances.delete"),
                          role: "destructive",
                        },
                      ],
                    });
                    if (answer.action === "delete") {
                      await native("connection.remove", {
                        id: connection().id,
                      });
                      await loadConnections();
                    }
                  });
                }}
              >
                <Text class="text-destructive">
                  {t("mobile.instances.delete")}
                </Text>
              </Button>
            </View>
          )}
        </Each>
        <Button class={action} onPress={() => nav.push({ kind: "connect" })}>
          <Text class="text-foreground">{t("mobile.instances.addTitle")}</Text>
        </Button>
      </Group>
      <Group title={t("settings.page.appearance.title")}>
        <View class="flex-row gap-2">
          <Each of={["system", "light", "dark"] as const}>
            {(value) => (
              <Button
                class={action + " selected:bg-accent"}
                selected={appearance() === value()}
                onPress={() => setAppearance(value())}
              >
                <Text class="text-foreground">
                  {t(`settings.yuri.visual.option.themeMode.${value()}`)}
                </Text>
              </Button>
            )}
          </Each>
        </View>
      </Group>
      <Group title={t("settings.appearance.language.label")}>
        <Select
          value={language()}
          accessibilityLabel={t("settings.appearance.language.label")}
          items={[
            {
              value: "system",
              title: t("settings.yuri.visual.option.themeMode.system"),
            },
            { value: "en", title: t("common.language.english") },
            { value: "zh-CN", title: t("common.language.simplifiedChinese") },
            { value: "zh-TW", title: t("common.language.traditionalChinese") },
            { value: "ja", title: t("common.language.japanese") },
            { value: "ko", title: t("common.language.korean") },
            { value: "fr", title: t("common.language.french") },
            { value: "es", title: t("common.language.spanish") },
            { value: "pl", title: t("common.language.polish") },
            { value: "pt-BR", title: t("common.language.brazilianPortuguese") },
            { value: "uk", title: t("common.language.ukrainian") },
          ]}
          onChange={(event) => {
            if (event.value) {
              language.set(event.value);
              void Storage.setItem("language", event.value).catch(report);
            }
          }}
          popupClass="bg-card p-3 rounded-2xl"
          itemClass="min-h-12 p-3 text-foreground selected:bg-accent"
          trigger={
            <View class={field}>
              <Text class="text-foreground">
                {language() === "system"
                  ? t("settings.yuri.visual.option.themeMode.system")
                  : language()}
              </Text>
            </View>
          }
        />
      </Group>
      <Group title={t("sessions.sidebar.footer.actions.aboutYuri")}>
        <YuriMark size="standard" decorative />
        <YuriWordmark size="standard" />
        <Text class="text-foreground">Yuri Native · 0.1.0</Text>
        <Text class="text-sm text-muted-foreground">NSH 0.4 · iOS</Text>
      </Group>
    </Scroll>
  );
}

function Chat(props: { route: Extract<Route, { kind: 'chat' }>; target: ChatTarget; messageID?: string; handoff?: NativeNewSessionPageHandoff }) {
  const remote = props.target.remote;
  const remoteIdentity = remote ? [remote.hubId, remote.hostId, remote.instanceId] : [];
  const operations = createPageOperations(() => nav.routes().at(-1) === props.route);
  const current = operations.displayCurrent;
  const chatToast = signal<ToastMessage | null>(null);
  const showChatError = (key: Parameters<typeof t>[0]) => {
    if (operations.current()) chatToast.set({ kind: 'error', title: t(key) });
  };
  operations.onRetire(() => chatToast.set(null));
  const footerExperiment = signal(false);
  const footer = createNativeHistoryFooterController({
    current: () => current() && nav.routes().at(-1) === props.route && lifecycle() === 'active',
    changed: value => footerState.set(value),
  });
  const footerState = signal(footer.snapshot());
  cleanup(footer.dispose);
  let pendingModelWrite: Promise<boolean> | undefined;
  const conversationQuotes = signal<readonly string[]>(EMPTY_COMPOSER_QUOTES);
  const showReasoningFeedback = () => nativeAppearance.current()?.showReasoningTraces !== false;
  const chat = createChat(props.target, { deviceChatPreferences, messageStreamTransport: () => nativeAppearance.current()?.messageStreamTransport ?? 'auto', followUpBehavior: () => nativeAppearance.current()?.followUpBehavior ?? null, beforeHistoryPresentationFlush: footer.beforeHistoryPresentationFlush, pendingModelWrite: () => pendingModelWrite,
    onGoalError: () => showChatError('chat.goal.toast.actionFailed'),
    onQuotesAdmitted: quotes => {
      const staged = conversationQuotes();
      if (staged.length === quotes.length && staged.every((quote, index) => quote === quotes[index])) conversationQuotes.set(EMPTY_COMPOSER_QUOTES);
    },
    ...(props.target.kind === 'session' ? { beforeInboxDelivery: animateInboxDelivery, loadLatestUser: true, disableInitialContextFill: !!props.route.firstSend || !!props.messageID, beforeOlderHistoryCommit: holdReadingPosition, onLiveContent: (event, previous) => {
      if (nav.routes().at(-1) === props.route && !sessionResource() && !changesSource() && !modelPicker() && !timelineOpen() && !mcpPanel() && !btw()?.state().open) {
        chatStreamFeedback(event, previous, showReasoningFeedback);
      }
    } } : {}) });
  const readOnlyPrompt = computed(chat.subagentPromptReadOnly);
  effect(() => {
    const operation = operations.operation();
    if (chat.draftStatus() !== 'error' || !chat.active() || !operation?.current()) return;
    untracked(() => reportOwnedError(undefined, {
      scope: operation.scope,
      current: () => operation.current() && chat.active(),
      retry: chat.retryDraft,
    }));
  });
  effect(() => {
    current(); nav.routes(); lifecycle();
    untracked(footer.syncActivity);
  });
  effect(() => {
    const enabled = footerExperiment();
    untracked(() => { footer.setEnabled(enabled); });
  });
  effect(() => {
    const appearance = nativeAppearance.current();
    const contentKey = JSON.stringify([language(), windowSize().width, appearance?.fontSize, appearance?.fonts]);
    untracked(() => footer.setContentKey(contentKey));
  });
  mountedChats.set(props.route, chat);
  cleanup(() => mountedChats.delete(props.route));
  const admissionState = signal<NewSessionAdmissionState>(props.handoff ? 'idle' : 'complete');
  // The first send replaces the draft page in place: UIKit takes the entering page's animation for a replace, so it must not slide in.
  const enteringFromDraft = signal(!!props.handoff);
  effect(() => {
    if (!enteringFromDraft() || !operations.current()) return;
    requestAnimationFrame(() => enteringFromDraft.set(false));
  });
  let firstSend = props.route.firstSend;
  const messageSpeech = createNativeSpeech({ current: () => !remote && current() && chat.active(), operation: operations.operation, onError: showChatError });
  const forkStage = signal<Exclude<NativeForkStage, 'loading'> | null>(null);
  const history = createNativeTranscriptHistory({ chat, target: props.target, current, operation: operations.operation,
    key: remote ? JSON.stringify([epoch(), ...remoteIdentity, props.target.directory, props.target.id]) : `${epoch()}:${props.target.kind}:${props.target.directory}:${props.target.id}`,
    storageKey: encodeURIComponent(JSON.stringify([app.connection()?.id, ...remoteIdentity, props.target.directory, props.target.kind, props.target.id])),
    onOpenChat: target => { if (current() && chat.active()) openChat(target, { forked: true }); },
    onForkStage: forkStage.set,
  });
  // The loading step is the opened page's own: it covers the cold first page until history resolves.
  const forkProgressStage = computed<NativeForkStage | null>(() => forkStage() ?? (props.route.forked && chat.initialHistoryPending() && !chat.historySeedShown() ? 'loading' : null));
  effect(() => { if (forkStage() === 'opening' && nav.routes().at(-1) !== props.route) forkStage.set(null); });
  operations.onRetire(() => forkStage.set(null));
  const sessionProject = computed(() => {
    if (props.target.kind !== 'session' || remote) return undefined;
    const session = app.sessions().find(item => item.id === props.target.id && item.directory === props.target.directory) ?? props.target;
    const projects = app.projects();
    const registry = projects.map(project => ({ id: project.id, normalizedPath: project.path, paths: project.paths }));
    const owner = createSessionOwnershipIndex([session], registry, new Map(), false).bySessionId.get(session.id);
    return projects.find(project => project.id === owner?.projectId);
  });
  const workspaceDirectories = computed(() => getWorkspacePaths(sessionProject()));
  const projectHistoryRows = createNativeHistoryRows(props.target.kind === 'assistant' ? props.target.id : undefined, props.target.kind === 'session' ? props.target.directory : undefined);
  const contactBranches = props.target.kind === 'assistant' ? createContactCardBranches(operations.operation) : undefined;
  const composerHeight = signal(160);
  let transcriptScrollMetrics: TranscriptViewport | null = null;
  let transcriptViewportHeight = 0;
  const readTranscriptMetrics = (): TranscriptViewport | null => {
    if (transcriptScrollMetrics) return transcriptScrollMetrics;
    if (transcriptViewportHeight > 0 && bodyRows().length <= 1) {
      return { contentHeight: composerHeight() + 64, viewportHeight: transcriptViewportHeight };
    }
    return null;
  };
  // Session rows hand later layout changes to the reply motion created with the history list below.
  const sendFlight = createNativeSendFlight(props.target.kind === 'assistant', composerHeight, props.target.kind === 'assistant' ? undefined : {
    observe: (id, listener) => replyMotion.observe(id, listener) }, readTranscriptMetrics, () => headerBottom());
  const contactFlight = props.target.kind === 'assistant' ? sendFlight : undefined;
  const submittedComposer = signal<{ id?: string; revision: number; text: string } | null>(null);
  const sendDispatch = signal<{ message: Message; draftRevision?: number; attachments: readonly Attachment[]; quotes?: readonly string[] } | null>(null);
  const queueFlightSources = new Map<string, { view: ViewRef; list: () => ViewRef | null }>();
  const heldQueueSource = signal<{ item: Row; index: number } | null>(null);
  let queueEntranceID: string | undefined;
  let dispatchTimeout: ReturnType<typeof setTimeout> | undefined;
  function clearDispatch() { clearTimeout(dispatchTimeout); batch(() => { submittedComposer.set(null); sendDispatch.set(null); }); }
  function keepDispatchUntilEcho() {
    clearTimeout(dispatchTimeout);
    dispatchTimeout = setTimeout(clearDispatch, 3500);
  }
  function bindQueueFlightSource(id: string, view: ViewRef | null, list: () => ViewRef | null) {
    if (view) queueFlightSources.set(id, { view, list });
    else queueFlightSources.delete(id);
  }
  function takeQueueEntrance(id: string) {
    if (queueEntranceID !== id) return false;
    queueEntranceID = undefined;
    return true;
  }
  function animateInboxDelivery(item: Row) {
    const id = text(item.id), source = queueFlightSources.get(id), listView = source?.list();
    if (queueEntranceID === id) queueEntranceID = undefined;
    if (!source || !listView || reduceMotion() || !current() || !sessionFollowing() || searchOpen() || !chrome.atLatest() || chromeState().dock >= 1 || sendFlight.pending() || sendDispatch()?.message.id === id) return;
    const payload = record(item.payload);
    const hold = { item, index: chat.inbox().indexOf(item) };
    heldQueueSource.set(hold);
    // UIKit may replace the queue subtree when the inbox and its held row update together.
    const measurement = new Promise<void>(resolve => { requestAnimationFrame(() => resolve()); }).then(async () => {
      if (heldQueueSource() !== hold) return null;
      const visibleSource = queueFlightSources.get(id);
      const [row, viewport] = await Promise.all([visibleSource?.view.measure(), visibleSource?.list()?.measure()]);
      if (!row || !viewport) return null;
      const top = row.pagePosition.y, clipTop = viewport.pagePosition.y;
      return top >= clipTop - .5 && top + row.bounds.size.height <= clipTop + viewport.bounds.size.height + .5 ? row : null;
    }).catch(() => null).finally(() => {
      if (heldQueueSource() === hold) heldQueueSource.set(null);
    });
    sendFlight.begin(id, measurement, { reserveRow: true, media: list(payload.files).length > 0, requireUpward: true });
  }
  function presentFirstSend(input: Parameters<NonNullable<SendOptions['onPromptDispatch']>>[0]) {
    const presentation = firstSend;
    firstSend = undefined;
    const handoff = props.handoff;
    if (!presentation || !handoff || input.id !== handoff.receipt.inputID || !operations.current() || input.delivery !== 'steer') return;
    const original = handoff.owner.durable.pendingSend();
    const attachments = chat.attachments().filter(file => original?.files.some(sent => sameAttachment(sent, file)));
    const { width, height } = windowSize();
    const source = width === presentation.viewport.width && height === presentation.viewport.height ? presentation.source : undefined;
    const selection = handoff.owner.selection();
    const message = outgoingMessage(input.id, input.text, input.files, attachments, selection);
    if (!message) return;
    const media = input.files.length > 0;
    batch(() => {
      if (source) sendFlight.begin(input.id, source, { sourceInset: media ? 0 : presentation.sourceInset, reserveRow: true, media });
      if (source && original?.text === chat.draft()) submittedComposer.set({ id: input.id, revision: input.draftRevision, text: original.text });
      sendDispatch.set({ message, draftRevision: original?.text === chat.draft() ? input.draftRevision : undefined, attachments });
    });
  }
  const admission = props.handoff ? createNewSessionAdmission({ chat, handoff: props.handoff,
    operation: operations.operation, current: () => current() && chat.active() && lifecycle() === 'active', onPromptPreview: presentFirstSend, onPromptDispatch: presentFirstSend,
    changed: value => {
      admissionState.set(value);
      if (value === 'sending' || sendDispatch()?.message.id !== props.handoff?.receipt.inputID) return;
      if (value === 'complete') keepDispatchUntilEcho();
      else { sendFlight.cancel(); clearDispatch(); }
    } }) : undefined;
  let admissionAttempted = false;
  let admissionOperation: ReturnType<typeof operations.operation> = null;
  effect(() => {
    const operation = operations.operation(), active = chat.active() && lifecycle() === 'active';
    untracked(() => {
      if (!admission || !active || !operation?.current() || admissionOperation === operation) return;
      admissionOperation = operation;
      admission.replaceOperation(operation);
      if (!admissionAttempted) {
        admissionAttempted = true;
        const original = props.handoff?.owner.durable.pendingSend();
        if (firstSend?.previewed && original) presentFirstSend({ id: original.id, text: original.text || original.preparedText || '', files: [], draftRevision: chat.draftRevision(), delivery: 'steer' });
        void admission.run();
      }
      else void admission.reconcile();
    });
  });
  cleanup(() => { void admission?.close().catch(() => {}); });
  operations.onRetire(() => { if (admissionAttempted && admissionState() === 'sending') admissionState.set('unconfirmed'); });
  const visibleMessages = computed(chat.presentedMessages);
  const optimisticMessage = computed(() => {
    const message = sendDispatch()?.message;
    return message && !visibleMessages().some(row => row.id === message.id) ? message : undefined;
  });
  const displayedMessages = computed(() => {
    const rows = visibleMessages(), pending = optimisticMessage();
    if (!pending) return rows;
    const reply = rows.findIndex(row => row.projectionInfo?.parentID === pending.id);
    return reply < 0 ? [...rows, pending] : [...rows.slice(0, reply), pending, ...rows.slice(reply)];
  });
  const displayingSubmittedDraft = () => (submittedComposer()?.revision ?? sendDispatch()?.draftRevision) === chat.draftRevision();
  const displayedDraft = () => displayingSubmittedDraft() ? '' : chat.draft();
  const submittedText = () => sendFlight.composerSnapshot(chat.draft(), displayingSubmittedDraft(), submittedComposer());
  const setComposerText = (value: string) => {
    const replacesSubmittedDraft = displayingSubmittedDraft();
    batch(() => {
      submittedComposer.set(null);
      // Advance the revision even if the first paste repeats the submitted text verbatim.
      if (replacesSubmittedDraft) chat.setDraftText('');
      chat.setDraftText(value);
    });
  };
  const displayedAttachments = computed(() => {
    const attachments = chat.attachments(), submitted = sendDispatch()?.attachments;
    return submitted?.length ? attachments.filter(file => !submitted.includes(file)) : attachments;
  });
  // NSH evaluates computed values on creation, so the signal must come first.
  const inputMode = signal<'normal' | 'shell'>('normal');
  const displayedQuotes = computed(() => {
    if (inputMode() !== 'normal') return EMPTY_COMPOSER_QUOTES;
    const quotes = conversationQuotes(), submitted = sendDispatch()?.quotes;
    return submitted?.length && quotes.length === submitted.length && quotes.every((quote, index) => quote === submitted[index]) ? EMPTY_COMPOSER_QUOTES : quotes;
  });
  operations.onRetire(() => { firstSend = undefined; queueEntranceID = undefined; heldQueueSource.set(null); sendFlight.cancel(); clearDispatch(); });
  cleanup(clearDispatch);
  if (contactFlight) effect(() => {
    const dispatch = sendDispatch();
    if (dispatch && !sendFlight.awaitsReveal(dispatch.message.id) && !chat.sending() && !optimisticMessage()) clearDispatch();
  });
  let priorContactTail: string | undefined;
  let enteringContactRows = new Set<string>();
  let priorSessionTail: string | undefined, enteringSessionReply: string | undefined;
  const contactFollowing = signal(true);
  const sessionFollowing = signal(true);
  const bodyRows = computed(() => {
    const rows = projectHistoryRows(displayedMessages(), workspaceDirectories(), nativeAppearance.current()?.showTurnChangedFiles !== false);
    if (contactFlight) {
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
  const hasTranscript = () => props.target.kind === 'assistant' ? bodyRows().length > 0 : displayedMessages().length > 0 || !!replyStatusPresentation?.displayed();
  // A cold open reveals the first page and its automatic older pages together instead of growing page by page.
  const noBodyRows: readonly NativeBodyRow[] = [];
  const coldOpeningRows = computed(() => props.target.kind === 'session' && !sendDispatch() && !props.route.firstSend && !chat.historySeedShown() && chat.initialHistoryPending() ? noBodyRows : bodyRows());
  // NSH matches List items by ===; keyExtractor only labels viewability tokens.
  const historyList = createNativeHistoryList(coldOpeningRows);
  const latestRowKey = computed(() => bodyRows().at(-1)?.key);
  const latestIsReply = computed(() => bodyRows().at(-1)?.head.role === 'assistant');
  const statusBelowRows = () => !!latestRowKey() && !!replyStatusPresentation?.displayed();
  const statusInListFooter = () => !latestIsReply() && !!replyStatusPresentation?.displayed();
  const transcriptRef = signal<ListRef | null>(null);
  const searchOpen = signal(false), searchQuery = signal(''), searchIndex = signal(0);
  const replyMotion = createSessionReplyMotion(() => (contactFlight ? contactFollowing() : sessionFollowing()) && !searchOpen() && operations.current() && chat.active() && lifecycle() === 'active', historyList.indexOf, readTranscriptMetrics);
  const searchHits = computed(() => searchOpen() ? searchTranscriptRows(bodyRows(), searchQuery()) : []);
  const activeSearchIndex = () => searchHits().length ? Math.min(Math.max(0, searchIndex()), searchHits().length - 1) : 0;
  const activeSearchHit = computed<TranscriptSearchHit | null>(() => searchHits()[activeSearchIndex()] ?? null);
  function revealSearchHit(hit: TranscriptSearchHit | null) {
    if (!hit) return;
    if (!contactFlight) sessionFollowing.set(false);
    else contactFollowing.set(false);
    const index = historyList.indexOf(hit.rowKey) ?? hit.rowIndex;
    transcriptRef()?.scrollToIndex({ index, animated: true, viewPosition: 0.5 });
  }
  function closeSearch() {
    searchOpen.set(false);
    searchQuery.set('');
    searchIndex.set(0);
  }
  function updateSearchQuery(value: string) {
    searchQuery.set(value);
    searchIndex.set(0);
    revealSearchHit(searchHits()[0] ?? null);
  }
  function stepSearch(delta: -1 | 1) {
    const hits = searchHits();
    if (!hits.length) return;
    const next = stepTranscriptSearchIndex(activeSearchIndex(), hits.length, delta);
    searchIndex.set(next);
    revealSearchHit(hits[next] ?? null);
  }
  cleanup(keymap.bind('mod+f', () => untracked(() => {
    if (current() && chat.active() && lifecycle() === 'active') searchOpen.set(true);
  })));
  effect(() => {
    if (!searchOpen() || !current() || !chat.active() || lifecycle() !== 'active') return;
    return keymap.bind('escape', () => untracked(() => { closeSearch(); }));
  });
  effect(() => { if (!current() || !chat.active()) untracked(closeSearch); });
  const focusState = signal<Readonly<NativeHistoryFocusState> | null>(null);
  const focusScope = () => JSON.stringify([app.connection()?.id, ...remoteIdentity, epoch(), props.target.kind, props.target.directory, props.target.id, chat.historyGeneration()]);
  const messageFocus = createNativeHistoryFocus({
    current: () => current() && chat.active() && lifecycle() === 'active' && chat.messagesResolved(),
    scope: focusScope,
    hasMessage: id => coldOpeningRows().some(row => row.messages.some(message => message.id === id)),
    isHidden: id => {
      const boundary = chat.revert()?.messageID;
      if (!boundary) return false;
      const messages = chat.messages(), cut = messages.findIndex(message => message.id === boundary), index = messages.findIndex(message => message.id === id);
      return cut >= 0 && index >= cut;
    },
    more: chat.more, olderLoading: chat.olderLoading, historyError: chat.historyError,
    loadOlder: () => chat.loadOlder(),
    reveal: id => {
      const list = transcriptRef(), row = coldOpeningRows().find(entry => entry.messages.some(message => message.id === id));
      const index = row ? historyList.indexOf(row.key) : undefined;
      if (!list || index === undefined) return false;
      if (!contactFlight) sessionFollowing.set(false);
      else contactFollowing.set(false);
      list.scrollToIndex({ index, animated: false, viewPosition: .5 });
      return true;
    },
    changed: value => focusState.set(value),
  });
  let focusedScope: string | undefined;
  effect(() => {
    const scope = focusScope(), active = current() && chat.active() && lifecycle() === 'active';
    if (!active || focusedScope && focusedScope !== scope) { messageFocus.cancel(); return; }
    if (!props.messageID || !chat.messagesResolved() || !transcriptRef() || chat.historyRepairPending()) return;
    bodyRows();
    if (focusedScope) return;
    focusedScope = scope;
    void messageFocus.focus(props.messageID);
  });
  cleanup(() => messageFocus.cancel());
  const projectPendingHeaders = createNativePendingHeaders();
  const statusCurrent = () => current() && chat.active() && lifecycle() === 'active';
  const replyStatus = computed(() => props.target.kind === 'session' && statusCurrent() && !chat.forms().length
    ? nativeSessionReplyStatus(bodyRows().at(-1), { sending: chat.sending(), pendingID: sendDispatch()?.message.id, live: chat.busy(),
      sessionID: props.target.id, translate: t, retry: chat.retry(), permission: chat.permissions().length > 0, executionFailed: !!chat.executionError() }) : null);
  const replyStatusPresentation = props.target.kind === 'session' ? createNativeReplyStatusPresentation(replyStatus, statusCurrent) : undefined;
  const renderReplyStatus = () => <View style={{ opacity: sendFlight.pending() ? 0 : undefined }} accessibilityElementsHidden={!!sendFlight.pending()}>
    <NativeSessionReplyStatus presentation={replyStatusPresentation!} current={statusCurrent} />
  </View>;
  if (!contactFlight) effect(() => {
    const dispatch = sendDispatch();
    if (dispatch && !sendFlight.awaitsReveal(dispatch.message.id) && !chat.sending() && !optimisticMessage() && !replyStatus()?.label) clearDispatch();
  });
  const pendingHeaders = computed(() => projectPendingHeaders(bodyRows(), chat.busy() || !!sendDispatch() && !!replyStatus()?.label, chat.streamingMessageIDs().size > 0));
  const pendingTailHeader = computed(() => {
    const row = bodyRows().at(-1);
    return row && pendingHeaders().has(row.head.id) ? row : undefined;
  });
  const sessionRowGaps = computed(() => {
    if (contactFlight) return new Map<string, number>();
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
  const headerSelection = signal<Row>({});
  const changesGenerationContext = () => {
    const selection = headerSelection(), model = record(selection.model);
    return {
      ...(props.target.kind === 'session' ? { sessionID: props.target.id } : {}),
      preferredProviderID: text(model.providerID) || text(selection.providerID) || undefined,
      preferredModelID: text(model.id) || text(model.modelID) || text(selection.modelID) || undefined,
    };
  };
  function turnHeader(row: ReturnType<typeof projectHistoryRows>[number]) {
    const selection = headerSelection(), model = record(selection.model);
    const selected = { providerId: text(model.providerID) || text(selection.providerID), modelId: text(model.id) || text(model.modelID) || text(selection.modelID) };
    return nativeTurnHeaderMessage(row, { active: row.isLastTurn && (chat.busy() || row.turn?.completionDisposition === 'active'), composer: selected, session: selected, agent: text(selection.agent) || undefined });
  }
  let historyOlderEdge: ViewRef | undefined;
  const keepSessionHistorySlot = signal(false);
  effect(() => { if (props.target.kind === 'session' && chat.more()) keepSessionHistorySlot.set(true); });
  const historyLoadingVisible = signal(false);
  const historyScroll = createNativeHistoryScroll({
    current: () => current() && chat.active() && lifecycle() === 'active',
    loading: () => chat.olderLoading(),
    more: chat.more, error: chat.historyError, loadOlder: async automatic => {
      const operation = operations.operation();
      await chat.loadOlder(automatic);
      if (operation?.current() && chat.historyError()) showChatError('chat.history.loadOlderFailed');
    },
    onLoadingVisible: visible => historyLoadingVisible.set(visible),
    loadLatest: () => {
      if (chat.loading() || chat.olderLoading()) return Promise.resolve();
      footerEvents().onLatest();
      // NSH raises this as soon as the reader leaves the newest rows; a live, contiguous window has nothing newer to read.
      if (!chat.hasGap() && chat.streamState() === 'live') return Promise.resolve();
      return chat.load(false, ['messages']);
    },
    atOlderEdge: async () => {
      const list = transcriptRef(), edge = historyOlderEdge;
      if (!list || !edge) return false;
      const [viewport, marker] = await Promise.all([list.measure(), edge.measure()]);
      return list === transcriptRef() && edge === historyOlderEdge && !!viewport && !!marker
        && viewport.bounds.size.height > 0 && marker.pagePosition.y >= viewport.pagePosition.y - 1
        && marker.pagePosition.y < viewport.pagePosition.y + viewport.bounds.size.height;
    },
  });
  // An older page commits only at rest, and the reader's row stays where it was across the commit.
  const readingHold = createNativeReadingHold({
    list: transcriptRef, keys: historyList.keys, indexOf: historyList.indexOf,
    atLatest: () => chrome.atLatest(), pinEdge: historyScroll.atRequestedOlderEdge,
    interaction: historyScroll.interaction, idle: historyScroll.idle,
  });
  async function holdReadingPosition() {
    do {
      const rest = historyScroll.waitForRest();
      if (rest) await rest;
      const afterCommit = await readingHold.prepare();
      if (historyScroll.idle()) return afterCommit;
    } while (current() && chat.active());
  }
  effect(() => { chat.historyGeneration(); transcriptScrollMetrics = null; });
  effect(() => { if (!current() || !chat.active() || lifecycle() !== 'active') { historyScroll.reset(); readingHold.cancel(); } });
  cleanup(() => { historyScroll.reset(); readingHold.cancel(); });
  const turnModelName = createNativeTurnModelNames(() => !remote && current() && chat.active(), props.target.directory);
  const recording = signal(false), tapRecording = signal(false),
    attaching = signal(false);
  const chromeState = signal(createChatChromeState()), editorFocused = signal(false), contactComposing = signal(false);
  const chrome = createNativeChatChrome(value => chromeState.set(value));
  let contactEndOffset = 0;
  let footerEventGeneration = -1, footerEventSource: ReturnType<typeof footer.captureEvents> | undefined;
  const footerEvents = computed(() => {
    const generation = footerState().eventGeneration;
    return untracked(() => {
      if (!footerEventSource || generation !== footerEventGeneration) {
        footerEventGeneration = generation;
        footerEventSource = footer.captureEvents();
      }
      return footerEventSource;
    });
  });
  const listHistoryEvents = computed(() => {
    const events = footerEvents(), generation = footerState().eventGeneration;
    const admitted = () => generation === footerState().eventGeneration && current() && chat.active() && lifecycle() === 'active';
    return {
      onScrollDragStart: (event: Parameters<typeof historyScroll.onScrollDragStart>[0]) => { if (!admitted()) return; speechFollow.pause(); (contactFlight ? contactFollowing : sessionFollowing).set(false); if (sendFlight.pending()) sendFlight.cancel(); events.onScrollDragStart(event); historyScroll.onScrollDragStart(event); chrome.begin(event); },
      onScroll: (event: Parameters<typeof historyScroll.onScroll>[0]) => { if (!admitted()) return; if (event.size.height > 0) { transcriptViewportHeight = event.size.height; transcriptScrollMetrics = { contentHeight: event.contentSize.height, viewportHeight: event.size.height }; } speechFollow.onScroll(event); if (contactFlight) contactEndOffset = Math.max(0, event.contentSize.height - event.size.height); events.onScroll(event); historyScroll.onScroll(event); chrome.scroll(event); },
      onScrollEnd: (event: Parameters<typeof events.onScrollEnd>[0]) => { if (!admitted()) return; if (contactFlight) contactFollowing.set(contactEndOffset - event.offset.y <= 8); events.onScrollEnd(event); historyScroll.onScrollEnd(); chrome.end(); if (!contactFlight) sessionFollowing.set(chrome.atLatest()); },
      onScrollDragEnd: () => { if (admitted()) chrome.release(); },
      onMomentumEnd: () => { if (admitted()) chrome.end(); },
      onLoadMore: () => { if (admitted()) historyScroll.onLoadMore(); },
      onLoadMoreAtStart: () => { if (admitted()) historyScroll.onLoadMoreAtStart(); },
      onTouchStart: (event: Parameters<typeof historyScroll.onTouchStart>[0]) => { if (!admitted()) return; speechFollow.onTouchStart(); historyScroll.onTouchStart(event); },
      onTouchEnd: (event: Parameters<typeof historyScroll.onTouchEnd>[0]) => { if (!admitted()) return; speechFollow.onTouchEnd(); historyScroll.onTouchEnd(event); },
      onTouchCancel: () => { if (!admitted()) return; speechFollow.onTouchEnd(); historyScroll.onTouchCancel(); },
    };
  });
  let editor: InputRef | undefined;
  let compactEditor: ViewRef | null = null;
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
      const phase = admissionState();
      if (sendFlight.pending() || !sendDispatch() && (phase === 'idle' || phase === 'sending')) return;
    }
    firstFocusFrame = requestAnimationFrame(() => {
      firstFocusFrame = undefined;
      restoreFirstFocus = false;
      if (canRestoreFirstFocus() && !editorFocused()) editor?.focus();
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
  cleanup(chrome.dispose);
  effect(() => { if (!current() || !chat.active() || lifecycle() !== 'active') untracked(chrome.reset); });
  const autoReadScope = () => JSON.stringify([app.connection()?.id, epoch(), props.target.kind, props.target.directory, props.target.id, chat.historyGeneration()]);
  const autoRead = createNativeAutoRead({ speech: messageSpeech, snapshot: () => ({
    scope: autoReadScope(), sessionID: props.target.id, active: !remote && props.target.kind === 'session' && current() && chat.active(),
    resolved: chat.messagesResolved() && !chat.historyRepairPending(), recognizing: recording(), messages: chat.visibleMessages(),
  }), onError: showChatError, onWarning: showChatError });
  const autoReadHeader = () => !remote && props.target.kind === 'session' ? { preferred: autoRead.state().preferred, available: autoRead.state().available, onToggle: () => { void autoRead.toggle(); } } : undefined;
  const goalPanel = signal(false);
  const uncertainGoal = () => { const pending = chat.pendingSend(); return pending?.uncertain && pending.command?.name === 'goal'; };
  const statusPopovers = createNativeChatStatusPopovers();
  const goalEnabled = () => !remote && props.target.kind === 'session' && nativeAppearance.current()?.sessionGoalEnabled === true;
  effect(() => {
    if (!goalEnabled()) { goalPanel.set(false); chat.goal.controller.setArmed(false); return; }
    if (!current() || !chat.active() || lifecycle() !== 'active') return;
    return chat.goal.observe();
  });
  effect(() => {
    if (!chat.active() || lifecycle() !== 'active') { goalPanel.set(false); statusPopovers.close(); }
  });
  const modelPicker = signal<'model' | 'agent' | null>(null);
  const timelineOpen = signal(false);
  const btw = signal<(ReturnType<typeof createNativeBtwOwner> & { operation: NonNullable<ReturnType<typeof operations.operation>> }) | null>(null);
  const selectedQuote = signal<{ source: TextViewRef; text: string; markdown?: string } | null>(null);
  const btwModel = computed(() => {
    const { preferredProviderID: providerID, preferredModelID: modelID } = changesGenerationContext();
    return modelID ? { providerID, modelID, label: turnModelName({ providerID, modelID }) || modelID } : undefined;
  });
  const btwOnTop = () => {
    const top = nav.routes().at(-1);
    return top?.kind === 'btw' && top.source === props.route;
  };
  const btwRouteActive = () => nav.routes().at(-1) === props.route || btwOnTop();
  const btwOperations = createPageOperations(btwRouteActive);
  const btwOperation = computed(() => {
    const operation = btwOperations.operation(), runtime = app.runtimeScope();
    const active = !remote && props.target.kind === 'session' && lifecycle() === 'active' && btwRouteActive();
    return active && operation?.current() && runtime && sameRuntimeScope(operation.scope, runtime) ? operation : null;
  });
  effect(() => {
    const operation = btwOperation();
    if (!operation?.scope) { untracked(() => timelineOpen.set(false)); return; }
    untracked(() => timelineOpen.set(false));
    const capturedRuntime = Object.freeze({ ...operation.scope });
    const binding = createNativeBtwOwner({ runtime: capturedRuntime, sessionID: props.target.id, directory: props.target.directory },
      () => !readOnlyPrompt() && operation === btwOperations.operation() && operation.current() && sameRuntimeScope(capturedRuntime, app.runtimeScope()) && lifecycle() === 'active' && btwRouteActive());
    untracked(() => btw.set({ ...binding, operation }));
    cleanup(binding.owner.retire);
  });
  const btwPresentation = createBtwRoutePresentation<Extract<Route, { kind: 'btw' }>>({
    findRoute: () => nav.routes().find((route): route is Extract<Route, { kind: 'btw' }> => route.kind === 'btw' && route.source === props.route),
    isSourceOnTop: () => nav.routes().at(-1) === props.route,
    createRoute: owner => {
      const binding = btw();
      return {
        kind: 'btw',
        source: props.route,
        owner,
        state: binding?.owner === owner ? binding.state : () => owner.snapshot(),
        target: props.target,
        operation: btwOperations.operation,
        model: btwModel,
        onOpenLink: openBtwMarkdownLink,
        active: () => btw()?.owner === owner && btw()?.operation === btwOperations.operation() && btwOperations.current() && lifecycle() === 'active',
      };
    },
    pushRoute: route => nav.push(route),
    replaceRoute: (previous, next) => nav.setRoutes(nav.routes().map(route => route === previous ? next : route)),
    removeRoute: route => {
      const routes = nav.routes();
      if (routes.at(-1) === route) nav.pop();
      else nav.setRoutes(routes.filter(item => item !== route));
    },
  });
  effect(() => {
    const binding = btw(), operation = btwOperation();
    const state = binding?.state() ?? null;
    nav.routes();
    const active = !!operation && binding?.operation === operation && !readOnlyPrompt();
    untracked(() => btwPresentation.sync(binding?.owner ?? null, state, active));
  });
  cleanup(btwPresentation.dispose);
  const commandContext = () => ({ hasSession: props.target.kind === 'session', hasMessages: chat.messages().length > 0, hasNewDraft: false });
  const commandRouter = createChatComposerCommands({
    read: () => {
      const operation = operations.operation();
      if (remote || props.target.kind !== 'session' || !operation?.current() || !chat.canSend() || nav.routes().at(-1) !== props.route || chat.draftStatus() !== 'ready' || admissionState() !== 'complete') return null;
      return { owner: operation, revision: chat.draftRevision(), document: chat.referenceDocument(), inputMode: inputMode(), context: commandContext() };
    },
    write: (document, expected) => !readOnlyPrompt() && operations.operation() === expected.owner && chat.draftRevision() === expected.revision && chat.setReferenceDocument(document, expected.document),
    btw: () => { const binding = btw(); return binding?.operation === btwOperations.operation() && binding.operation.current() ? binding.owner : null; },
    openNewDraft: openNewSessionDraft,
    openModel: () => { Keyboard.dismiss(); openSelection(); },
    openTimeline: () => timelineOpen.set(true),
    actions: {
      undo: intent => runLocalCommand(intent, history.sessionActions.undo),
      redo: intent => runLocalCommand(intent, history.sessionActions.redo),
      fork: intent => runLocalCommand(intent, history.sessionActions.fork),
      compact: intent => runLocalCommand(intent, chat.compact, true),
    },
    notify: showChatError,
  });
  function runLocalCommand(intent: NativeCommandIntent, work: () => Promise<boolean | void>, compact = false) {
    if (!intent.current()) return;
    const failed = () => {
      if (!intent.current()) return;
      showChatError(compact ? 'chat.chatInput.toast.compactFailed' : 'miniChat.actions.failed');
    };
    try { void work().then(accepted => { if (accepted === false) failed(); }).catch(failed); }
    catch { failed(); }
  }
  const changesSource = signal<ChangesSource | null>(null);
  function openTurnChanges(source: Extract<ChangesSource, { kind: 'turn' }>, row: NativeBodyRow) {
    const lane = operations.operation();
    if (!lane?.current()) return;
    const secondary = row.turn?.turnWorkspaceChanges;
    const directories = workspaceDirectories();
    modelPicker.set(null);
    changesSource.set({ ...source, loadFile: secondary?.length ? async path => {
      const file = secondary.find(item => item.file === path);
      if (!file) return undefined;
      if (!lane.current() || !file.hasSlimParts) throw new Error('Historical diff body unavailable');
      await chat.activityMaterialization.request(file.sourceMessageIds);
      if (!lane.current()) throw new Error('Historical diff source changed');
      const messages = new Set(file.sourceMessageIds);
      const entries = chat.visibleMessages().filter(message => messages.has(message.id)).map(nativeMessageEntry);
      const full = collectTurnWorkspaceToolChanges(entries, source.directory, directories).find(item => item.absolutePath === file.absolutePath);
      if (!full || full.hasSlimParts || entries.length !== messages.size) throw new Error('Historical diff body unavailable');
      return workspaceTurnChange(full);
    } : undefined });
  }
  async function revertTurnChanges(messageID: string, stillVisible: () => boolean) {
    if (readOnlyPrompt() || chat.busy() || chat.sending() || chat.historyBusy()) return;
    const lane = operations.operation();
    if (!lane?.current()) return;
    const message = () => stillVisible() ? chat.visibleMessages().find(item => item.id === messageID) : undefined;
    const options = history.props(message);
    const actions = createTranscriptActions(options);
    if (!message() || actions.pending() || !await confirmNativeHistoryRevert() || !lane.current() || readOnlyPrompt() || !message()) return;
    try { await actions.revert(true); }
    catch (failure) { options.onError(failure); }
  }
  type ChatResource = { directory: string } & (
    { path?: string; targetLine?: number; media?: undefined } | { media: NativeMediaSource }
  );
  const sessionResource = signal<(ChatResource & { expectedHost: RuntimeScope }) | null>(null);
  const linkedImage = signal<{ src: string; current: () => boolean } | null>(null);
  const mcpPanel = signal(false);
  effect(() => { if (!chat.active() || lifecycle() !== 'active') mcpPanel.set(false); });
  effect(() => { if (!chat.active() || lifecycle() !== 'active') changesSource.set(null); });
  const composerAnchor = signal<ViewRef | null>(null);
  const composerActionsAnchor = signal<ViewRef | null>(null);
  const fullscreenComposer = signal(false);
  const composerDragTop = signal<number | null>(null);
  const composerAccessoriesHeight = signal(0);
  const resizedComposer = computed(() => fullscreenComposer() || composerDragTop() !== null);
  const canExpandComposer = computed(() => props.target.kind === 'session' && (displayedDraft().length > 0 || !!submittedText()));
  const suggestionsAnchor = () => resizedComposer() ? composerActionsAnchor() : composerAnchor();
  const referenceKeyboard = createNativeReferenceKeyboard({
    active: () => !remote && !readOnlyPrompt() && props.target.kind === 'session' && current() && chat.active() && lifecycle() === 'active' && inputMode() === 'normal' && !recording(),
    scope: () => chat.referenceScope, text: displayedDraft, references: () => displayingSubmittedDraft() ? [] : chat.references(),
    editAttachmentCitations: value => displayingSubmittedDraft() ? null : chat.editAttachmentCitations(value),
    insert: (candidate, start, end) => chat.insertReference(candidate, start, end),
    chooseCommand: commandRouter.choose,
    commandOwner: operations.operation,
    commandActions: () => ['new', 'undo', 'redo', 'fork', 'compact', 'model', 'btw'],
  });
  const referenceTrigger = referenceKeyboard.trigger;
  const dismissReferences = referenceKeyboard.dismiss;
  effect(() => {
    if (readOnlyPrompt() || !canExpandComposer()) {
      fullscreenComposer.set(false);
      composerDragTop.set(null);
    }
  });
  effect(() => {
    const pinned = resizedComposer() || editorFocused() || keyboardFrame().height > 0 || tapRecording() || attaching() || !!modelPicker() || goalPanel() || !!changesSource() || mcpPanel() || timelineOpen() || btw()?.state().open === true;
    untracked(() => chrome.pin(pinned));
  });
  const canEditDraft = () => current() && chat.active() && lifecycle() === 'active' && !readOnlyPrompt();
  function editCompactDraft() {
    if (!canEditDraft()) return;
    chrome.expand();
    editor?.focus();
    requestAnimationFrame(() => { if (canEditDraft() && !selectionBar() && !editorFocused()) editor?.focus(); });
  }
  function resumeLatest() { if (current() && chat.active()) { chrome.expand(); transcriptRef()?.scrollToEnd({ animated: true }); if (!contactFlight) sessionFollowing.set(true); else contactFollowing.set(true); } }
  const hasComposerContent = () => !!chat.draft().trim() || !!chat.attachments().length || inputMode() === 'normal' && conversationQuotes().length > 0;
  const btwDraft = () => !remote && props.target.kind === 'session' && isNativeBtwCommand(chat.draft(), inputMode());
  const composerComposing = () => contactFlight ? contactComposing() : referenceKeyboard.composing();
  function sendDisabled() {
    if (composerComposing()) return true;
    if (btwDraft()) return !operations.current() || !chat.canSend() || admissionState() !== 'complete' || chat.draftStatus() !== 'ready' || recording() || attaching();
    return !chat.canSend() || chat.sending() || admissionState() !== 'complete' || chat.historyBusy() || chat.historyRepairPending() || chat.draftStatus() !== 'ready' || !!chat.queueEdit() || recording() || attaching() || !hasComposerContent();
  }
  let composerAttachmentStrip: ViewRef | null = null;
  const bindComposerAttachmentStrip = (view: ViewRef | null) => { composerAttachmentStrip = view; };
  function outgoingMessage(messageID: string, body: string, files: Array<{ uri: string; name?: string } | ContactAttachmentDescriptor>, sourceAttachments: readonly Attachment[], selection?: NativeNewSessionSelection) {
    const createdAt = Date.now();
    return messageFrom({ messageID, role: 'user', createdAt, time: { created: createdAt },
      model: selection?.model, agent: selection?.agent,
      parts: [...(contactFlight || body.trim() ? [{ type: 'text', text: body }] : []), ...files.map(file => {
        if ('attachmentID' in file) return file;
        const attachment = sourceAttachments.find(item => item.kind !== 'contact' && (item.uri === file.uri || item.name === file.name));
        return { ...file, type: 'file', filename: file.name, mime: attachment?.mime };
      })] });
  }
  function sendDraft() {
    if (readOnlyPrompt() || selectionBar() || composerComposing()) return;
    const lane = operations.operation(); if (!lane?.current()) return;
    if (!remote && props.target.kind === 'session' && commandRouter.submit() !== 'pass') return;
    const sourceRevision = chat.draftRevision();
    const sourceAttachments = chat.attachments();
    const sourceQuotes = inputMode() === 'normal' && !chat.draft().trimStart().startsWith('/') ? conversationQuotes() : EMPTY_COMPOSER_QUOTES;
    const pressedKeyboardHeight = keyboardFrame().height;
    const attachmentSource = sourceAttachments.length && chromeState().dock < 1 ? composerAttachmentStrip?.measure().catch(() => null) : undefined;
    // Measured while the draft still shows: once it is hidden the editor shrinks to one line.
    const pressedEditor = !contactFlight && chromeState().dock >= 1 ? compactEditor : editor;
    const editorSource = pressedEditor?.measure().catch(() => null);
    let capturedRevision: number | undefined;
    let presentedID: string | undefined, enqueuedID: string | undefined;
    function stage(messageID: string, body: string, draftRevision: number, files: Array<{ uri: string; name?: string } | ContactAttachmentDescriptor>) {
      if (!lane?.current() || presentedID === messageID) return;
      const message = outgoingMessage(messageID, body, files, sourceAttachments);
      if (!message) return;
      presentedID = messageID;
      clearTimeout(dispatchTimeout);
      const dock = chromeState().dock;
      const media = files.length > 0 || sourceQuotes.length > 0;
      const sourceView = !contactFlight && dock >= 1 ? compactEditor : editor;
      const stripSource = files.length > 0 && dock < 1 && keyboardFrame().height === pressedKeyboardHeight ? attachmentSource : undefined;
      const pressedSource = sourceView === pressedEditor && keyboardFrame().height === pressedKeyboardHeight ? editorSource : undefined;
      const isCurrentDraft = draftRevision === chat.draftRevision();
      const source = draftRevision === sourceRevision ? stripSource ?? pressedSource ?? (isCurrentDraft ? sourceView?.measure().catch(() => null) : undefined) : undefined;
      const reserveRow = chrome.atLatest() && (!contactFlight || contactFollowing());
      if (contactFlight && !contactFollowing()) transcriptRef()?.scrollToEnd({ animated: true });
      if (!contactFlight && chromeState().dock > 0) resumeLatest();
      else chrome.expand();
      batch(() => {
        if (source) sendFlight.begin(messageID, source, { sourceInset: !contactFlight && !media && dock < 1 ? 10 : 0, reserveRow, media, followToEnd: reserveRow || !!contactFlight || dock > 0 });
        const held = submittedComposer();
        submittedComposer.set(source && isCurrentDraft ? { id: messageID, revision: draftRevision, text: held?.text ?? chat.draft() } : null);
        if (contactFlight) contactFollowing.set(true);
        sendDispatch.set({ message, draftRevision, attachments: files.length ? sourceAttachments : [], quotes: sourceQuotes });
      });
    }
    void chat.send({
      inputMode: inputMode(),
      quotes: sourceQuotes,
      onDraftCaptured: (revision, text) => {
        capturedRevision = revision;
        submittedComposer.set({ revision, text });
      },
      ...(contactFlight ? { onContactDispatch: stage } : {
        onPromptPreview: input => stage(input.id, input.text, input.draftRevision, input.files),
        onPromptDispatch: input => {
          if (input.delivery === 'queue') {
            if (lane.current() && current() && chromeState().dock < 1) queueEntranceID = enqueuedID = input.id;
          } else stage(input.id, input.text, input.draftRevision, input.files);
        },
      }),
      ...(!remote && props.target.kind === 'session' && inputMode() === 'normal' && (magicCommand(chat.draft()) || chat.references().length) ? { prepare: input => compileNativePrompt(input, lane.request) } : {}),
    }).then(success => {
      const held = submittedComposer();
      if (held && !held.id && held.revision === capturedRevision) submittedComposer.set(null);
      if (!success && enqueuedID === queueEntranceID) queueEntranceID = undefined;
      if (!success && lane.current() && chat.active() && chat.error() && chat.draftStatus() !== 'error') {
        if (uncertainGoal()) showChatError('chat.goal.toast.actionFailed');
        else if (!chat.pendingSend()) showChatError(props.target.kind === 'session' ? 'chat.chatInput.toast.messageSendFailed' : 'assistants.contact.sendFailed');
      }
      if (!lane.current() || !presentedID || sendDispatch()?.message.id !== presentedID) return;
      if (!success) { sendFlight.cancel(); clearDispatch(); }
      else if (!contactFlight) keepDispatchUntilEcho();
    });
  }
  const selectionAllowed = () => props.target.kind === 'session' && operations.current() && statusCurrent() && nav.routes().at(-1) === props.route && !readOnlyPrompt() && !resizedComposer() && !btw()?.state().open && !recording();
  const selectionBar = computed(() => selectionAllowed() && !!selectedQuote());
  let selectionClearTimer: ReturnType<typeof setTimeout> | undefined;
  let selectionBarReleaseTimer: ReturnType<typeof setTimeout> | undefined;
  let selectionBarPressed = false;
  let selectionClearedWhilePressed = false;
  function cancelSelectionBarTimers() {
    clearTimeout(selectionClearTimer);
    selectionClearTimer = undefined;
    clearTimeout(selectionBarReleaseTimer);
    selectionBarReleaseTimer = undefined;
  }
  function holdSelectionBarPress() {
    selectionBarPressed = true;
    selectionClearedWhilePressed = false;
    cancelSelectionBarTimers();
  }
  function releaseSelectionBarPress() {
    clearTimeout(selectionBarReleaseTimer);
    selectionBarReleaseTimer = setTimeout(() => {
      selectionBarReleaseTimer = undefined;
      selectionBarPressed = false;
      if (selectionClearedWhilePressed) {
        selectionClearedWhilePressed = false;
        selectedQuote.set(null);
      }
    }, 120);
  }
  cleanup(() => { selectionBarPressed = false; selectionClearedWhilePressed = false; cancelSelectionBarTimers(); });
  function clearQuoteSelection() {
    selectionBarPressed = false;
    selectionClearedWhilePressed = false;
    cancelSelectionBarTimers();
    const selected = selectedQuote();
    if (!selected) return;
    selectedQuote.set(null);
    selected.source.node.clearSelection();
  }
  function onQuoteSelection(source: TextViewRef, text: string) {
    const previous = selectedQuote();
    if (!text.trim()) {
      if (previous?.source !== source) return;
      if (selectionBarPressed) {
        selectionClearedWhilePressed = true;
        return;
      }
      clearTimeout(selectionClearTimer);
      selectionClearTimer = setTimeout(() => {
        selectionClearTimer = undefined;
        if (!selectionBarPressed && selectedQuote() === previous) selectedQuote.set(null);
      }, 80);
      return;
    }
    selectionClearedWhilePressed = false;
    clearTimeout(selectionClearTimer);
    selectionClearTimer = undefined;
    if (!selectionAllowed() || previous?.source === source && previous.text === text) return;
    const entry: { source: TextViewRef; text: string; markdown?: string } = { source, text };
    selectedQuote.set(entry);
    void source.selectedText({ format: 'markdown' }).then(markdown => {
      if (selectedQuote() === entry && markdown.trim()) entry.markdown = markdown.trim();
    }).catch(() => {});
    if (previous && previous.source !== source) previous.source.node.clearSelection();
    if (editorFocused()) Keyboard.dismiss();
  }
  effect(() => { if (!selectionAllowed()) untracked(clearQuoteSelection); });
  effect(() => { app.runtimeScope(); untracked(() => conversationQuotes.set(EMPTY_COMPOSER_QUOTES)); });
  async function quoteSelection(toBtw: boolean) {
    selectionBarPressed = false;
    selectionClearedWhilePressed = false;
    cancelSelectionBarTimers();
    const selected = selectedQuote(), operation = operations.operation(), btwOp = btwOperations.operation(), binding = btw();
    if (!selected || !operation?.current() || !selectionAllowed()) return;
    if (toBtw ? !btwOp?.current() || !binding?.owner.isCurrent() : chat.sending() || inputMode() !== 'normal' || !chat.canSend()) return;
    const markdown = await selected.source.selectedText({ format: 'markdown' }).catch(() => '');
    if (selectedQuote() !== selected || !operation.current() || !selectionAllowed()) return;
    const quote = markdown.trim() || selected.markdown || selected.text.trim();
    if (toBtw) {
      if (binding?.operation !== btwOp || !btwOp.current() || !binding.owner.addQuote(quote)) return;
      clearQuoteSelection();
    } else {
      if (chat.sending() || inputMode() !== 'normal' || !chat.canSend()) return;
      conversationQuotes.set(appendComposerQuote(conversationQuotes(), quote));
      clearQuoteSelection();
      editCompactDraft();
    }
  }
  const speechFollow = createNativeSpeechFollow({ speech: messageSpeech, viewport: transcriptRef,
    current: () => statusCurrent() && !sessionResource(), owns: () => !sessionResource(), bottomInset: composerHeight,
    reveal: id => {
      const row = coldOpeningRows().find(entry => entry.messages.some(message => message.id === id));
      const index = row ? historyList.indexOf(row.key) : undefined;
      if (index !== undefined) {
        if (!contactFlight) sessionFollowing.set(false);
        else contactFollowing.set(false);
        transcriptRef()?.scrollToIndex({ index, animated: false, viewPosition: .5 });
      }
    },
  });
  const stopReply = () => { if (session) { sendFlight.cancel(); clearDispatch(); } void run(chat.stop); };
  function chooseAttachment(kind: 'images' | 'files') {
    if (remote) return;
    void run(() => attach(kind));
  }
  const voiceProvider = signal<SpeechSettings['sttProvider'] | null>(null);
  const voiceEnabled = () => voiceProvider() !== null && inputMode() === 'normal';
  const voiceCanStart = (hold: boolean) => voiceEnabled() && !readOnlyPrompt() && statusCurrent() && operations.current()
    && chat.canSend() && !chat.sending() && !attaching() && !displayingSubmittedDraft() && chat.draftStatus() === 'ready'
    && admissionState() === 'complete' && !chat.historyBusy() && !chat.historyRepairPending() && !chat.queueEdit() && !chat.pendingSend()
    && (!hold || (chat.draft() === '' && !composerComposing() && keyboardFrame().height === 0));
  effect(() => {
    const lane = operations.operation(), revision = voiceSettingsRevision();
    if (!lane?.scope || (platform.os !== 'ios' && platform.os !== 'android')) return;
    const scope = lane.scope;
    let currentRead = true;
    const publish = () => {
      if (!currentRead || !lane.current() || !dictationSnapshot || !sameRuntimeScope(dictationSnapshot.scope, scope)) return;
      const next = dictationSnapshot.provider;
      if (voiceProvider() !== next) { holdToTalk.cancel(); voiceProvider.set(next); }
    };
    untracked(() => {
      publish();
      const operation = captureHostOperation();
      void voiceSettingsRead.load(async current => {
        const valid = () => current() && operation.current() && sameRuntimeScope(operation.scope, scope) && voiceSettingsRevision() === revision;
        if (!valid()) return false;
        const settings = record(await retrySpeechSettingsRead(() => operation.request('/api/voice/settings'), valid));
        if (!valid() || typeof settings.dictationEnabled !== 'boolean') return false;
        const provider = settings.sttProvider;
        if (provider !== 'local' && provider !== 'volcengine' && provider !== 'openai-compatible') return false;
        dictationSnapshot = { scope, provider: settings.dictationEnabled ? provider : null };
        return true;
      }, false).then(publish, () => {});
    });
    return () => { currentRead = false; };
  });
  let speechDraftRevision = 0;
  let speechAttachments: ReturnType<typeof chat.attachments>;
  const draftWithTranscript = (draft: string, transcript: string) =>
    transcript ? `${draft}${draft && !/\s$/.test(draft) ? ' ' : ''}${transcript}` : draft;
  const holdToTalk = createChatHoldToTalk({
    canStart: voiceCanStart,
    active: (active, held) => {
      if (active) { speechDraftRevision = chat.draftRevision(); speechAttachments = chat.attachments(); }
      batch(() => { recording.set(active); tapRecording.set(active && !held); });
      if (!active) autoRead.endRecognition();
    },
    async start(capture) {
      const lane = operations.capture(), provider = voiceProvider();
      const currentCapture = () => capture.current() && lane.current() && statusCurrent() && !readOnlyPrompt() && voiceProvider() === provider;
      await autoRead.beginRecognition();
      if (!provider || !currentCapture()) throw new Error('voice_capture_stale');
      const adapter = await createSettingsVoiceRecognitionAdapter({ expectedHost: lane.scope, call: native, on: (name, callback) => host.on(name, callback),
        current: currentCapture, invalidated: capture.invalidated, level: capture.level });
      let disposal: Promise<void> | undefined;
      const dispose = () => disposal ??= adapter.dispose().catch(async () => adapter.dispose());
      if (!currentCapture()) { await dispose(); throw new Error('voice_capture_stale'); }
      capture.onCancel(dispose);
      const owner = `chat-voice:${++nextChatVoiceOwner}`;
      return adapter.start({ owner, revision: 1, provider, partial: capture.partial });
    },
    haptic: style => Haptics.impact(style),
    focus: editCompactDraft,
    complete: (intent, transcript) => {
      if (!statusCurrent() || !operations.current() || readOnlyPrompt() || !voiceEnabled() || chat.draftStatus() !== 'ready') return;
      const sameDraft = chat.draftRevision() === speechDraftRevision && chat.attachments() === speechAttachments;
      if (session && intent === 'send' && !sameDraft) return;
      chat.setDraftText(draftWithTranscript(chat.draft(), transcript));
      if (intent === 'send' && sameDraft && !sendDisabled()) sendDraft();
      else if (intent === 'edit') editCompactDraft();
    },
    failed: () => { if (statusCurrent()) showChatError('chat.dictation.failed'); },
  });
  const voiceTouchVisible = () => holdToTalk.held() || (!recording() && voiceCanStart(true));
  const composerText = () => tapRecording() ? draftWithTranscript(displayedDraft(), holdToTalk.caption().trim()) : displayedDraft();
  const voiceReadonly = () => tapRecording() || (recording() && holdToTalk.phase() !== 'processing');
  const composerPlaceholder = () => t('chat.dictation.inputPlaceholder');
  const sessionComposerPlaceholder = () => inputMode() === 'shell' ? t('chat.chatInput.placeholder.shell') : composerPlaceholder();
  function pressDictation() { holdToTalk.toggle(); }
  effect(() => {
    const top = nav.routes().at(-1);
    batch(() => {
      const retained = retainedChatRoute();
      chat.syncActive.set(top !== props.route && retained === props.route && current());
      chat.active.set(top === props.route);
    });
  });
  effect(() => {
    voiceProvider();
    if (!statusCurrent() || readOnlyPrompt() || !voiceEnabled()) untracked(holdToTalk.cancel);
  });
  cleanup(holdToTalk.cancel);
  const attachmentPicker = createAttachmentPick({ target: props.target, current: () => !readOnlyPrompt() && current() && chat.active() && lifecycle() === 'active', call: native,
    busy: value => attaching.set(value),
    failed: (phase, failure, retirement) => {
      const code = String(failure ?? '');
      const message = t(code.includes('attachment_original_authorization_unavailable') ? 'chat.attachments.originalAuthorizationUnavailable'
        : code.includes('attachment_upload_pending_capacity') ? 'chat.attachments.pendingCapacity'
        : code.includes('attachment_receipt_storage_failed') ? 'chat.attachments.receiptStorageFailed'
        : /attachment_(capture|upload)_not_dispatched/.test(code) ? 'chat.attachments.notDispatched'
        : phase === 'cancel' ? 'chat.attachments.retirementPending'
        : /attachment_upload_unknown|networkConnectionLost|lost ACK/.test(code) ? 'chat.attachments.receiptPending' : 'common.unavailable');
      if (current() && chat.active()) chat.error.set(message);
      if (phase === 'cancel' && retirement) reportOwnedError(failure, retirement, 'chat.attachments.retirementPending');
    } });
  effect(() => { readOnlyPrompt(); chat.active(); lifecycle(); operations.operation(); untracked(attachmentPicker.sync); });
  effect(() => {
    if (!readOnlyPrompt()) return;
    untracked(() => {
      if (chat.active() && editorFocused()) Keyboard.dismiss();
      editorFocused.set(false);
      holdToTalk.cancel();
      modelPicker.set(null);
      goalPanel.set(false);
      statusPopovers.close();
      if (btw()?.state().open) btw()?.owner.close();
      chrome.reset();
    });
  });
  cleanup(attachmentPicker.dispose);
  operations.onRetire(() => { holdToTalk.cancel(); voiceProvider.set(null); void attachmentPicker.cancel(); });
  async function attach(kind: "files" | "images", lane = operations.capture()) {
    if (readOnlyPrompt() || attaching() || inputMode() === 'shell' || !lane.current() || !chat.active()) return;
    const selection = chat.captureAttachment(lane, referenceKeyboard.selection());
    if (!selection.expectedHost || !sameRuntimeScope(selection.expectedHost, lane.scope) || selection.target.kind !== props.target.kind || selection.target.id !== props.target.id) {
      selection.retire(); chat.error.set(t('common.unavailable')); return;
    }
    const added = await attachmentPicker.pick(lane, kind, selection);
    if (!added || !lane.current() || !canEditDraft() || inputMode() === 'shell' || recording()) return;
    chrome.expand();
    const caret = selection.caret();
    if (caret !== undefined) referenceKeyboard.restoreSelection(caret, true);
    else editor?.focus();
  }
  function previewAttachment(file: ContactAttachment) {
    if (!current() || !chat.active()) return;
    const lane = operations.operation();
    if (!lane?.current() || !lane.scope || props.target.kind !== 'assistant' || file.hostID !== lane.scope.hostID || file.assistantID !== props.target.id || !chat.attachments().includes(file)) return;
    try {
      const snapshot = attachmentFrom(file, { hostID: lane.scope.hostID, target: props.target });
      if (snapshot.kind !== 'contact') return;
      nav.push({ kind: 'contact-attachment-preview', file: Object.freeze(snapshot), expectedHost: Object.freeze({ ...lane.scope }) });
    } catch { chat.error.set(t('common.unavailable')); }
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
    if (!lane?.current() || !lane.scope || !chat.active() || nav.routes().at(-1) !== props.route || sessionResource()) return;
    sessionResource.set({ ...resource, expectedHost: lane.scope });
  }
  function openChatMedia(media: NativeMediaSource) {
    openChatResource({ directory: props.target.directory, media });
  }
  function openChatLinkedFile(path: string, directory: string, targetLine?: number) {
    if (remote) return;
    const project = directory.startsWith('/') ? resourcePath(directory) : undefined;
    const root = project && resourceWithin(path, project) ? project : resourceParent(path, '/') ?? '/';
    openChatResource({ directory: root, path, targetLine });
  }
  function openChatFile(path: string | undefined, directory: string, targetLine?: number) {
    if (remote) return;
    if (props.target.kind !== 'session') {
      if (path === undefined) nav.push({ kind: 'files', directory, path: directory });
      else openResourceFile(path, directory, targetLine);
      return;
    }
    const root = resourcePath(directory), absolute = path === undefined ? undefined : resourcePath(path.startsWith('/') ? path : root + '/' + path);
    if (absolute !== undefined && !resourceWithin(absolute, root)) throw new Error(t('mobile.files.error.readUnavailable'));
    openChatResource({ directory: root, path: absolute, targetLine });
  }
  function openChatMarkdownLink(href: string) {
    const lane = operations.operation();
    const linkCurrent = () => lane === operations.operation() && !!lane?.current() && statusCurrent() && nav.routes().at(-1) === props.route;
    if (!lane?.scope || !linkCurrent()) return;
    const link = nativeMarkdownLink(href, props.target, lane.scope.hostID, app.connection()?.url);
    if (link?.kind === 'file') void run(async () => openChatLinkedFile(link.path, props.target.directory, link.line), { current: linkCurrent });
    else if (link?.kind === 'inlineMedia' || link?.kind === 'publicMedia' || link?.kind === 'remoteMedia') openChatMedia(link);
    else if (link?.kind === 'image') {
      if (!linkedImage()) linkedImage.set({ src: link.src, current: linkCurrent });
    } else if (link?.kind === 'external') void openUrl(link.href).catch(() => {});
  }
  function openBtwMarkdownLink(href: string) {
    const lane = btwOperations.operation();
    const linkCurrent = () => lane === btwOperations.operation() && !!lane?.current() && btwOnTop() && lifecycle() === 'active';
    if (!lane?.scope || !linkCurrent()) return;
    const link = nativeMarkdownLink(href, props.target, lane.scope.hostID, app.connection()?.url);
    if (link?.kind === 'external') void openUrl(link.href).catch(() => {});
    else if (link?.kind === 'file') void run(async () => openResourceFile(link.path, props.target.directory, link.line), { current: linkCurrent });
  }
  function openSelection() {
    if (props.target.kind === 'assistant') {
      const bot = app.bots().find(bot => bot.id === props.target.id);
      if (bot) nav.push({ kind: 'assistant-details', bot });
      else report(new Error(t('common.unavailable')));
    } else if (!readOnlyPrompt()) modelPicker.set('model');
  }
  function openNewSessionDraft() {
    if (remote) return;
    nav.push({ kind: 'new-session', project: sessionProject(), directory: props.target.directory });
  }
  const contactBot = computed(() => app.bots().find(bot => bot.id === props.target.id) ?? { ...headerSelection(), id: props.target.id, name: props.target.title });
  async function openOptions(action: ChatHeaderOption) {
    if (!current() || !chat.active()) return;
    if (remote && action !== 'refresh') return;
    if (action === 'new-session') {
      openNewSessionDraft();
    }
    if (action === 'selection') openSelection();
    if (action === 'files') openChatFile(undefined, props.target.directory);
    if (action === 'changes') { modelPicker.set(null); changesSource.set({ kind: 'workspace', directory: props.target.directory, workspaceDirectories: workspaceDirectories() }); }
    if (action === 'remote-desktop') nav.push({ kind: 'remote-desktop' });
    if (action === 'mcp') { statusPopovers.close(); modelPicker.set(null); changesSource.set(null); mcpPanel.set(true); }
    if (action === 'search') {
      if (searchOpen()) closeSearch();
      else { statusPopovers.close(); modelPicker.set(null); changesSource.set(null); mcpPanel.set(false); searchOpen.set(true); }
    }
    if (action === 'refresh') await chat.load();
    if (action === 'auto-read') await autoRead.toggle();
  }
  const session = props.target.kind === 'session';
  let iosBackButton: NativeComponentRef | undefined;
  const androidSession = platform.os === 'android' && session;
  const ios = platform.os === 'ios';
  const headerBottom = () => !session ? assistantTranscriptTopInset(safeArea().top) : androidSession
    ? Math.max(safeArea().top, androidChatHeaderLayout.top) + androidChatHeaderLayout.contentHeight
    : safeArea().top + chatHeaderLayout.top + chatHeaderLayout.contentHeight;
  const openingHistory = () => session && !sendDispatch() && !props.route.firstSend && !chat.historySeedShown() && chat.active() && lifecycle() === 'active' && chat.initialHistoryPending();
  const coldHistoryError = () => !chat.historySeedShown() && !hasTranscript() && !chat.messagesResolved() && !!chat.messageReadError() && !chat.loading();
  const transcriptListReady = () => !coldHistoryError() && !openingHistory()
    && (hasTranscript() || chat.more() || !!chat.historyError() || !!chat.revert() || chat.historyRepairPending());
  const followBottom = computed(() => !searchOpen() && focusState()?.status !== 'loading'
    && (chat.busy() || chat.sending() || !!sendDispatch() || !!sendFlight.pending()
      || chat.streamingMessageIDs().size > 0 || !!replyStatusPresentation?.displayed()
      || keyboardFrame().height > 0));
  const followBottomActive = { autoscrollToBottomThreshold: 40 } as const;
  const followBottomIdle = {} as const;
  const followBottomConfig = computed(() => followBottom() ? followBottomActive : followBottomIdle);
  const syncingHistory = signal(false);
  const waitingForHistory = computed(() => !chat.historySeedShown() && !chat.messagesResolved() && !hasTranscript() && (openingHistory() || chat.streamState() === 'disconnected'));
  effect(() => {
    if (!session || !current() || !chat.active() || lifecycle() !== 'active') {
      syncingHistory.set(false);
      return;
    }
    const cold = waitingForHistory();
    if (cold === untracked(syncingHistory)) return;
    const timer = setTimeout(() => syncingHistory.set(cold), cold ? 250 : 1000);
    return () => clearTimeout(timer);
  });
  const voiceOverlayVisible = () => recording() && !tapRecording();
  function goBack() {
    if (voiceOverlayVisible() || !current() || !chat.active()) return;
    if (sessionSheet.modal()) sessionSheet.close();
    else nav.pop();
  }
  const headerOptions = (action: ChatHeaderOption) => { if (!sessionSheet.modal()) void run(() => openOptions(action)); };
  const headerHistory = {
    ready: chat.messagesResolved, seeded: chat.historySeedShown,
    page: () => chat.messagesResolved() || chat.historySeedShown()
      ? { data: chat.messages().slice(-20).reverse().flatMap(row => row.contextRaw ? [row.contextRaw] : []) }
      : undefined,
  };
  const renderHeader = () => <NativeChatHeader target={props.target} title={chat.title()} active={chat.active()} busy={chat.busy()} current={current}
    operation={operations.operation} history={headerHistory} autoRead={autoReadHeader()} subtitle={syncingHistory() ? t('mobile.chat.syncingMessages') : undefined} chrome={androidSession ? chromeState() : undefined} onBack={goBack} onOptions={headerOptions} />;
  const sessionSheet = createSessionSwitcherSheet(() => session && (ios || androidSession) && operations.current() && chat.active()
    && lifecycle() === 'active' && nav.routes().at(-1) === props.route && !searchOpen() && !selectedQuote()
    && !resizedComposer() && !editorFocused() && !keyboardFrame().height && !attaching() && !recording() && !voiceOverlayVisible()
    && !mcpPanel() && !goalPanel() && !modelPicker() && !timelineOpen() && !changesSource() && !sessionResource()
    && !statusPopovers.opened() && !btw()?.state().open,
  armed => Haptics.impact(armed ? 'medium' : 'light'));
  function renderPage(content: JSX.Element) {
    return <NavPage
      title={session && !ios ? chat.title() : ''}
      hidesBottomBarWhenPushed
      animation={enteringFromDraft() ? 'none' : undefined}
      headerTransparent
      headerBackTitle=""
      headerClass="text-foreground tint-foreground"
      headerVisible={session && !androidSession && !voiceOverlayVisible()}
      headerBackVisible={false}
      popOnBack={!voiceOverlayVisible() && !sessionSheet.modal()}
      popOnSwipe={!voiceOverlayVisible() && !sessionSheet.modal()}
      onBackPress={() => sessionSheet.close()}
      headerRight={session && !androidSession ? <ChatHeaderActions native target={props.target} active={chat.active()} busy={chat.busy()} current={current} operation={operations.operation} history={headerHistory} autoRead={autoReadHeader()} onOptions={headerOptions} /> : undefined}
      header={session && !androidSession ? renderHeader() : undefined}
      class="flex-1 bg-background"
    >
      {content}
    </NavPage>;
  }
  // Keep the touch responder mounted when NavPage updates its recording chrome.
  return renderPage(
    <>
      <If when={props.target.kind === 'assistant'}><AssistantWallpaper /></If>
       <If when={ios}>
         <NativeChatBackButton label={t('header.actions.backAria')}
          ref={view => { iosBackButton = view; }}
          duration={!voiceOverlayVisible() && chromeState().swap.phase === 'snapping' ? 240 : 0} progress={voiceOverlayVisible() ? 1 : session ? chromeState().swap.progress : 0}
          onPress={() => {
            if (voiceOverlayVisible() || !current() || !chat.active()) return;
            if (sessionSheet.modal()) { sessionSheet.close(); return; }
            chatPressFeedback();
            iosBackButton?.command('pop');
          }} style={{ position: 'absolute', width: 0, height: 0 }} />
         <NativeChatHeaderCollapse progress={chromeState().swap.progress} duration={chromeState().swap.phase === 'snapping' ? 240 : 0}
          active={session && current() && chat.active() && lifecycle() === 'active'} accessible={false} accessibilityElementsHidden style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }} />
         <NativeChatHeaderEdge color={String(token('background'))} fade={session && !voiceOverlayVisible()} title={session ? chat.title() : undefined}
          titleColor={String(token('foreground'))} accessible={false} accessibilityElementsHidden style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }} />
       </If>
       <If when={platform.os !== 'ios' && session && !androidSession}><View testID="chat-header-fade" accessible={false} accessibilityElementsHidden style={{
         position: 'absolute', top: 0, left: 0, right: 0, zIndex: 1, pointerEvents: 'none',
         height: headerBottom() + HEADER_FADE_LENGTH,
         ...headerFadeStyle(headerBottom() + HEADER_FADE_LENGTH, safeArea().top),
      }} /></If>
      <If when={!remote}><NativeChatMcp directory={props.target.directory} active={chat.active()} open={mcpPanel()} onOpenChange={value => mcpPanel.set(value)} onCreate={() => { if (current() && chat.active()) nav.push({ kind: 'settings', route: { page: 'mcp', directory: props.target.directory, create: true } }); }} /></If>
      <TranscriptSearchBar
        open={searchOpen()}
         topInset={headerBottom()}
        query={searchQuery()}
        selectedIndex={activeSearchIndex()}
        total={searchHits().length}
        onQueryChange={updateSearchQuery}
        onNavigate={stepSearch}
        onClose={closeSearch}
      />
      <NativeToast testID="chat-toast" active={current() && chat.active() && !goalPanel()} message={chatToast()} topInset={headerBottom()} />
      <If when={forkProgressStage()}>{stage => <NativeForkProgress stage={stage} current={() => current() && chat.active()} />}</If>
      <If when={!readOnlyPrompt() && !chat.sending() && ((!!chat.pendingSend() && !uncertainGoal()) || ['unconfirmed', 'error'].includes(admissionState()))}>
        <Button
          class={quiet}
          testID="chat-send-retry"
          disabled={chat.sending() || admissionState() === 'sending'}
          onPress={() => {
            if (readOnlyPrompt()) return;
            if (admission && admissionState() !== 'complete') void admission.run();
            else void chat.retrySend();
          }}
        >
          <Text class="text-foreground">
            {t("chat.questionDelegate.retry")}
          </Text>
        </Button>
      </If>
      <View class="flex-1" accessibilityElementsHidden={sessionSheet.modal()} {...sessionSheet.transcript}>
      <If when={coldHistoryError()}>
        <View testID="chat-history-load-error" class="flex-1 items-center justify-center px-6 gap-2" style={{ paddingBottom: composerHeight() }}>
          <View class="size-10 rounded-full bg-secondary items-center justify-center mb-2"><Icon name="error-warning" size={20} color={token('destructive')} /></View>
          <Text role="alert" class="text-base font-semibold text-foreground text-center">{t(session ? 'chat.history.loadFailedTitle' : 'assistants.contact.loadFailed')}</Text>
          <If when={session}><Text class="text-sm text-muted-foreground text-center">{t('chat.history.loadFailedDescription')}</Text></If>
          <Button class="flex-row items-center justify-center gap-2 rounded-xl bg-secondary px-4 py-2 mt-3" onPress={() => { void chat.load(false, ['messages']); }}><Icon name="refresh" size={16} /><Text class="text-sm text-foreground">{t('chat.history.retry')}</Text></Button>
        </View>
      </If>
      <If when={!coldHistoryError() && !openingHistory() && !chat.loading() && (chat.messagesResolved() || chat.historySeedShown()) && !hasTranscript() && !chat.more() && !chat.historyError() && !chat.revert() && !chat.historyRepairPending()}>
        <View testID="chat-empty" class={`flex-1 items-center justify-center ${session ? 'px-10' : 'px-6'}`} style={{ paddingBottom: session ? 0 : 64 }}>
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
        accessibilityElementsHidden={resizedComposer()}
        ref={value => { transcriptRef.set(value); sendFlight.transcriptRef(value); }}
        class="flex-1"
        estimatedItemSize={session ? 260 : 120}
        scrollEventThrottle={platform.os === 'android' ? 32 : undefined}
        onLayout={event => { if (event.bounds.size.height > 0) transcriptViewportHeight = event.bounds.size.height; }}
        contentStyle={session ? { ...nativeDensity().chat.transcript, gap: 0 } : {
          ...nativeDensity().chat.transcript, paddingHorizontal: undefined,
          paddingLeft: nativeDensity().chat.transcript.paddingHorizontal + safeArea().left,
          paddingRight: nativeDensity().chat.transcript.paddingHorizontal + safeArea().right,
        }}
        initialScrollAtEnd
        maintainVisibleContentPosition={followBottomConfig()}
        header={() => <View style={{ minHeight: footerState().minHeight, paddingTop: !session ? assistantTranscriptTopInset(safeArea().top) : androidSession ? headerBottom() : 0 }}>
          <Each of={[footerState().naturalGeneration]} key={generation => String(generation)}>{() => {
            const natural = footer.captureNatural();
            return <View class="gap-2" ref={value => { if (natural.ref(value) && value) void natural.confirm(); }} onLayout={natural.onLayout}>
           <If when={keepSessionHistorySlot() || chat.more() || chat.olderLoading()}><View ref={value => { historyOlderEdge = value ?? undefined; }} class="min-h-7" /></If>
            </View>;
          }}</Each>
        </View>}
        footer={() => <View>
          {/* The pending model and status hand their combined footprint to the first reply. */}
          <If when={session}><SessionReplyMotionTail motion={replyMotion} enabled gap={pendingTailHeader() || statusInListFooter() && statusBelowRows() ? 32 : 0}>
            <If when={pendingTailHeader()}>{row => <View style={{ opacity: sendFlight.pending() ? 0 : undefined }} accessibilityElementsHidden={!!sendFlight.pending()}>
              <NativeTurnHeader message={turnHeader(row())} modelName={turnModelName(turnHeader(row()))} identityKey={row().turn?.turnId} />
            </View>}</If>
            <If when={statusInListFooter()}>{renderReplyStatus()}</If>
          </SessionReplyMotionTail></If>
          <BlockingRequests chat={chat} />
          <If when={!session}><SessionReplyMotionTail motion={replyMotion} enabled gap={0}>
            <If when={chat.active() && chat.busy() && !chat.sending()}><AssistantProcessing bot={contactBot()} active={chat.active()} pauseAvatar={!!contactFlight?.pending()} /></If>
          </SessionReplyMotionTail></If>
          <View testID="transcript-composer-inset" style={{ height: sendFlight.composerInset() + 16 }} /></View>}
        onScrollDragStart={event => { clearQuoteSelection(); listHistoryEvents().onScrollDragStart(event); }}
        onScroll={listHistoryEvents().onScroll}
        onScrollDragEnd={listHistoryEvents().onScrollDragEnd}
        onScrollEnd={listHistoryEvents().onScrollEnd}
        onMomentumEnd={listHistoryEvents().onMomentumEnd}
        onTouchStartCapture={listHistoryEvents().onTouchStart}
        onTouchEndCapture={listHistoryEvents().onTouchEnd}
        onTouchCancelCapture={listHistoryEvents().onTouchCancel}
        onLoadMore={listHistoryEvents().onLoadMore}
        onLoadMoreAtStart={listHistoryEvents().onLoadMoreAtStart}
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
          const hasReplyFooter = () => session && !remote && presentation()?.footer === true;
          const followedByStatus = () => latestRowKey() === row().key && statusBelowRows();
          const provisionalActions = () => item().role === 'user' && (sendFlight.hidden(item().id) || optimisticMessage()?.id === item().id);
          const cardTurn = () => session && !remote && nativeAppearance.current()?.showTurnChangedFiles !== false && presentation()?.changes ? row().turn : undefined;
          const renderActions = (footer?: { followsChanges: boolean }) => (
            /* A sent message holds its footer's footprint from the start; the actions stay inert until the Host echo. */
            <NativeMessageActions history={history} message={item} speech={messageSpeech} tps={presentation()?.tps} duration={presentation()?.duration}
              provisional={provisionalActions()}
              class={footer ? (footer.followsChanges ? 'pt-1.5 pb-2 justify-center' : 'pt-0.5 pb-2 justify-center') : undefined}
              style={footer ? { minHeight: footer.followsChanges ? 38 : 34 } : undefined} />
          );
          const searchFocused = () => searchOpen() && activeSearchHit()?.rowKey === row().key;
          const sender = () => {
            if (props.target.kind !== 'assistant') return {};
            const message = row().head.contextRaw, peerID = message?.role === 'peer' ? text(message.fromAssistantID) : '';
            return peerID ? app.bots().find(bot => bot.id === peerID) ?? { id: peerID, name: text(message?.fromAssistantName) } : contactBot();
          };
          const isRestart = () => isRestartNotice(nativeMessageEntry(row().head).info);
          const needsContentLayout = () => streaming() || sendFlight.reserves(row().head.id);
          const renderContent = (measure: (height: number) => void) => (
          <View class={(!session ? '' : item().role === 'user' && !isRestart() ? 'pt-2' : row().head.role === 'assistant' || isRestart() ? '' : 'gap-2') + (searchFocused() ? ' rounded-xl bg-accent/20 border border-primary/40 px-1' : '')} style={{ flexShrink: 0, minHeight: streaming() && floor() > 0 ? floor() : undefined }}
            onLayout={needsContentLayout() ? event => {
              const height = event.bounds.size.height;
              measure(height);
              const rowKey = untracked(() => row().key);
              const current = untracked(() => {
                const state = floorState();
                return state.key === rowKey ? state.height : 0;
              });
              const next = nextStreamingHeightFloor(current, height, untracked(streaming));
              if (next !== current) floorState.set({ key: rowKey, height: next });
            } : undefined}>
            <If when={hasTurnHeader()}><NativeTurnHeader message={turnHeader(row())} modelName={turnModelName(turnHeader(row()))} identityKey={row().turn?.turnId} /></If>
            <AssistantTranscriptRow enabled={props.target.kind === 'assistant'} outgoing={row().head.role === 'user' && row().head.contextRaw?.role !== 'peer'} bot={sender()} active={chat.active()} pauseAvatar={!!contactFlight?.pending()} queued={chat.queuedAssistantTurn?.(row().head)}
              date={row().contact?.date} joinedBefore={row().contact?.joinedBefore} joinedAfter={row().contact?.joinedAfter} failed={!!row().head.error}>
            <NativeTranscriptBody row={row()} sendFlight={sendFlight} contactBot={props.target.kind === 'assistant' ? contactBot() : undefined} live={working()} activityMaterialization={chat.activityMaterialization} autoRead={remote ? undefined : autoRead} autoReadScope={autoReadScope()} streaming={streaming()} collapsibleUserMessages={deviceChatPreferences()?.collapsibleUserMessages ?? null} renderCard={card => remote ? <></> : <ResourceCard card={card} contact={props.target.kind === 'assistant'} branches={contactBranches} operation={operations.operation} />} target={props.target} current={statusCurrent} onOpenAttachment={previewMessageAttachment} onOpenSkill={remote ? undefined : name => { if (current() && chat.active()) nav.push({ kind: 'settings', route: { page: 'skills.installed', entity: name, directory: props.target.directory } }); }}
              hasTurnHeader={hasTurnHeader()} trailingReplyChrome={session && row().head.role === 'assistant' && (followedByStatus() || hasReplyFooter() && !cardTurn())}
              speech={remote ? undefined : messageSpeech} speechFollow={remote ? undefined : speechFollow}
              onQuoteSelection={session ? onQuoteSelection : undefined}
              retained={rowDisclosures} compactionDisclosure={compactionDisclosure()} activityChoice={activityChoices()[row().turn?.turnId ?? row().key]} onToggleActivity={(turnID, expanded) => {
                const present = new Set(bodyRows().map(entry => entry.turn?.turnId ?? entry.key));
                activityChoices.set({ ...Object.fromEntries(Object.entries(activityChoices()).filter(([key]) => present.has(key))), [turnID]: expanded });
              }}
              childExecuting={remote ? undefined : id => sessionWork().executing.has(id)} onOpenChat={remote ? undefined : target => openChat(target)}
              onOpenFile={(path, target, line) => { void run(async () => { if (current() && chat.active()) openChatFile(path, target.directory, line); }); }}
              onOpenReadImageFile={(path, directory) => { void run(async () => {
                if (statusCurrent()) openChatLinkedFile(path, directory);
              }); }}
              onOpenLink={openChatMarkdownLink}
              onOpenDiff={(path, target, messageID, files) => {
                if (remote || !current() || !chat.active() || target.kind !== 'session') return;
                modelPicker.set(null);
                changesSource.set({ kind: 'turn', directory: target.directory, sessionID: target.id, messageID, files, path });
              }}
            />
            </AssistantTranscriptRow>
            <If when={session && !remote && nativeUserActionsVisible(row())}>{renderActions()}</If>
            <If when={hasPendingHeader()}><View style={{ marginTop: 28 }}><NativeTurnHeader message={turnHeader(row())} modelName={turnModelName(turnHeader(row()))} identityKey={row().turn?.turnId} /></View></If>
            <If when={session}><NativeTurnError row={row()} executionError={row().isLastTurn && chat.active() && !readOnlyPrompt() ? chat.executionError() : undefined} /></If>
            <If when={cardTurn()}>{turn => (
              <View class={row().head.role === 'assistant' ? 'mt-2' : ''}><NativeTurnChangesCard turn={turn()} disclosure={rowDisclosures(`changes:${turn().turnId}`, () => signal(false))} target={props.target} directories={workspaceDirectories()} operation={operations.operation}
                onOpen={source => openTurnChanges(source, row())}
                onRevert={readOnlyPrompt() ? undefined : messageID => {
                  const snapshot = turn(), signature = turnChangesSignature(snapshot);
                  return revertTurnChanges(messageID, () => {
                    const visible = cardTurn();
                    return !!visible && visible.turnId === snapshot.turnId && turnChangesSignature(visible) === signature;
                  });
                }} revertDisabled={chat.busy() || chat.sending() || chat.historyBusy()} /></View>
            )}</If>
            <If when={session && followedByStatus() && row().head.role === 'assistant'}>{renderReplyStatus()}</If>
            <If when={hasReplyFooter()}>{renderActions({ followsChanges: !!cardTurn() })}</If>
          </View>
          );
          const renderFlightRow = (render: typeof renderContent) => <NativeSendFlightRow flight={sendFlight} id={row().head.id} hasAttachments={row().head.role === 'user' && row().head.files.length > 0} render={render} />;
          if (session) {
            const gap = () => sessionRowGaps().get(row().key) ?? 0;
            const track = (id: string) => {
              const count = historyList.keys().length;
              return latestRowKey() === id || latestIsReply() && count >= 2 && historyList.indexOf(id) === count - 2;
            };
            const rowID = () => row().key;
            const entering = () => {
              const id = rowID();
              if (enteringSessionReply === id) { enteringSessionReply = undefined; return true; }
              return false;
            };
            return renderFlightRow(measure => <SessionReplyMotionRow motion={replyMotion} rowKey={rowID()} track={track(rowID()) && !sendFlight.locksRow(rowID())}
              translationPaused={sendFlight.media(rowID())} entering={entering()} gap={gap()}>
              {renderContent(height => measure(height + gap()))}
            </SessionReplyMotionRow>);
          }
          const contactRowID = () => row().key;
          const contactEntering = () => enteringContactRows.has(contactRowID());
          return renderFlightRow(measure => <SessionReplyMotionRow motion={replyMotion} rowKey={contactRowID()} entering={contactEntering()} gap={0} translationPaused={sendFlight.media(contactRowID())}
            track={contactEntering() || row().head.role === 'assistant' && latestRowKey() === contactRowID()}>{renderContent(measure)}</SessionReplyMotionRow>);
        }}</If>;
        }}
      </List>
      </If>
      </View>
      <If when={openingHistory()}><View testID="history-initial-loading" class="absolute inset-x-0 items-center" style={{ top: headerBottom() + 8, zIndex: 2, pointerEvents: 'none' }}><NativeHistoryLoading /></View></If>
      <If when={!openingHistory() && historyLoadingVisible() && chat.olderLoading() && statusCurrent() && !resizedComposer() && !sessionSheet.modal() && !voiceOverlayVisible()}>
        <NativeHistoryLoading topInset={headerBottom()} />
      </If>
      <If when={!!focusState() && !['idle', 'revealed', 'cancelled'].includes(focusState()!.status)}><View class="px-3 py-2 gap-2">
        <Text testID="history-focus-status" class="text-sm text-muted-foreground">{t(focusState()?.status === 'not-found' ? 'chat.history.focusMissing' : focusState()?.status === 'hidden' ? 'chat.history.focusHidden' : focusState()?.status === 'loading' ? 'mobile.chat.syncingMessages' : 'commandPalette.error.messages')}</Text>
        <If when={focusState()?.status === 'error'}><Button testID="history-focus-retry" class={quiet} onPress={() => { void messageFocus.retry(); }}><Text class="text-foreground">{t('chat.questionDelegate.retry')}</Text></Button></If>
      </View></If>
      <If when={!session && !voiceOverlayVisible()}><AssistantConversationHeader bot={contactBot()} active={chat.active()} pauseAvatar={!!contactFlight?.pending()} onBack={goBack} onOpenSettings={openSelection} /></If>
      <If when={statusCurrent() && chromeState().swap.phase === 'rest' && speechFollow.visible()}>
        <View class="absolute" style={{ right: safeArea().right + 16, bottom: composerHeight() + 8, pointerEvents: 'box-none' }}>
          <NativeSpeechFollowButton speech={messageSpeech} resume={speechFollow.resume} />
        </View>
      </If>
      <If when={readOnlyPrompt()}>
        <NativeReadOnlyPromptBanner messages={chat.messages()} modelName={turnModelName} onHeight={value => composerHeight.set(value)} />
      </If>
      <If when={!session}>
        <View testID="bot-composer" class="absolute inset-x-0 bottom-0 gap-2 pt-2" style={{
          paddingLeft: safeArea().left + 12,
          paddingRight: safeArea().right + 12,
          paddingBottom: keyboardFrame().height > 0 ? 'calc(env(keyboard-inset-height) + 8px)' : 'calc(env(safe-area-inset-bottom) + 8px)',
          opacity: holdToTalk.held() ? .02 : 1,
          pointerEvents: 'box-none',
        }} onLayout={event => { if (event.bounds.size.height > 0) composerHeight.set(event.bounds.size.height); }}>
          <NativeChatQueue chat={chat} />
          <If when={displayedAttachments().length > 0}><View ref={bindComposerAttachmentStrip} class="flex-row flex-wrap gap-2"><Each of={displayedAttachments()}>{attachment => <NativeAttachmentCard file={attachment()} target={props.target} compact current={statusCurrent} removeDisabled={chat.sending()}
            onOpen={() => { const file = attachment(); if (file.kind === 'contact') previewAttachment(file); else previewMessageAttachment(file); }} onRemove={() => chat.removeAttachment(attachment())} />}</Each></View></If>
          <AssistantComposerField value={composerText()} submittedText={submittedText()} placeholder={composerPlaceholder()} editorRef={node => { editor = node; }}
            attachment={merged => <NativeComposerAttachmentMenu glass={merged() ? 'grouped' : 'standalone'} testID="composer-attach" disabled={!statusCurrent() || attaching()} onSelect={chooseAttachment} />}
            readonly={voiceReadonly() || !chat.canSend()}
            onFocusChange={focused => editorFocused.set(focused)} onCompositionChange={composing => contactComposing.set(composing)}
            onChange={setComposerText} onSubmit={() => { if (!sendDisabled()) sendDraft(); }}
            holdToTalk={<If when={voiceTouchVisible()}><NativeHoldToTalkTouch owner={holdToTalk} testID="composer-voice-hold" /></If>}>
            <If when={voiceEnabled()}><Button testID="bot-composer-dictation" class="size-9 rounded-full items-center justify-center active:bg-accent"
              accessibilityLabel={t(recording() ? 'settings.voice.volcengine.finishRecording' : 'chat.dictation.start')} onPress={pressDictation}>
              <NativeVoiceActivityIcon kind="mic" active={recording()} size={18} />
            </Button></If>
            <NativeComposerSend canAbort={chat.busy()} hasContent={hasComposerContent()} onStop={stopReply} inFlight={chat.sending()} disabled={sendDisabled()} onPress={sendDraft} />
          </AssistantComposerField>
        </View>
      </If>
      <If when={session && !readOnlyPrompt()}>
      <NativeComposerChrome state={chromeState()} covered={selectionBar()} voiceHeld={holdToTalk.held()} bottom={safeArea().bottom + 16} fullscreenTop={composerDragTop() ?? (fullscreenComposer() ? headerBottom() : undefined)} onHeight={value => composerHeight.set(value)} compact={<>
        <NativeComposerAttachmentMenu testID="compact-attach" compact disabled={!statusCurrent() || attaching() || inputMode() === 'shell' || chromeState().swap.progress < 1} onSelect={chooseAttachment} />
        <View class="flex-1 min-w-0"><Button testID="compact-edit" class="min-h-11 justify-center" accessibilityLabel={composerPlaceholder()} onPress={editCompactDraft}><View ref={value => { compactEditor = value; }}><Text class={composerText().trim() ? 'text-foreground' : 'text-muted-foreground android:text-foreground/70'} style={{ numberOfLines: 1, fontSize: 14 }}>{composerText().trim() || composerPlaceholder()}</Text></View></Button>
          <If when={voiceTouchVisible()}><NativeHoldToTalkTouch owner={holdToTalk} testID="compact-voice-hold" /></If></View>
        <If when={voiceEnabled()}><Button testID="compact-dictation" class="size-8 android:w-6 android:h-9 shrink-0 items-center justify-center" hitSlop={androidSession ? { top: 4, bottom: 4 } : undefined} accessibilityLabel={t(recording() ? 'settings.voice.volcengine.finishRecording' : 'chat.dictation.start')} onPress={pressDictation}><NativeVoiceActivityIcon kind="mic" active={recording()} size={18} /></Button></If>
        <Button testID="compact-latest" class="size-8 android:w-6 android:h-9 shrink-0 items-center justify-center" hitSlop={androidSession ? { top: 4, bottom: 4 } : undefined} accessibilityLabel={t('chat.scrollToBottom.aria')} onPress={resumeLatest}><Icon name="arrow-down-s" size={androidSession ? 18 : 20} /></Button>
        <NativeComposerSend testIDPrefix="compact-" compact optimistic={!!sendDispatch()} canAbort={chat.busy()} hasContent={hasComposerContent()} onStop={stopReply} inFlight={chat.sending() && !btwDraft()} disabled={sendDisabled()} onPress={sendDraft} />
      </>}>
      <View class={resizedComposer() ? 'flex-1 min-h-0' : undefined}>
      <View
        style={{
          ...nativeDensity().chat.composerOuter,
          ...(resizedComposer() ? {
            paddingLeft: nativeDensity().chat.composerOuter.paddingHorizontal + safeArea().left,
            paddingRight: nativeDensity().chat.composerOuter.paddingHorizontal + safeArea().right,
          } : {}),
          paddingBottom: keyboardFrame().height > 0
            ? 'calc(env(keyboard-inset-height) + 12px)'
            : 'calc(env(safe-area-inset-bottom) + 16px)',
        }}
        class={resizedComposer() ? 'flex-1 min-h-0 px-3 pt-2' : 'px-3 pt-2'}
      >
        <View class="flex-col" style={{ display: resizedComposer() ? 'none' : 'flex' }} accessibilityElementsHidden={resizedComposer()}
          onLayout={event => { if (!resizedComposer()) composerAccessoriesHeight.set(event.bounds.size.height); }}>
        <history.Indicator />
        <If when={props.target.kind === 'session' && !remote}>
          <NativeChatBackgroundWork sessionID={props.target.id} directory={props.target.directory} messages={chat.visibleMessages}
            active={current() && chat.active()} expanded={chromeState().swap.progress < .5} historyReady={chat.messagesResolved()}
            onOpenChat={target => { if (current() && chat.active()) openChat(target); }} />
          <View accessibilityElementsHidden={chromeState().dock >= 1} style={{ opacity: 1 - chromeState().dock, pointerEvents: chromeState().dock >= 1 ? 'none' : 'auto' }}><View testID="composer-status-row" class="flex-row items-center gap-2 px-3 py-0.5" style={nativeDensity().chat.status}>
            <View class="flex-1 min-w-0"><NativeComposerChanges directory={props.target.directory} workspaceDirectories={workspaceDirectories()} active={chat.active()} expanded={statusPopovers.opened() === 'changes'} onExpandedChange={open => statusPopovers.changes(open)} generationContext={changesGenerationContext()} diffLayoutPreference={nativeAppearance.current()?.diffLayoutPreference ?? null} onOpenPreview={(path, line, directory) => { statusPopovers.close(); void run(async () => openChatFile(path, directory ?? props.target.directory, line)); }} /></View>
            <NativeComposerTasks todos={chat.tasks()} liveWorking={chat.busy()} active={chat.active()} expanded={statusPopovers.opened() === 'tasks'} onExpandedChange={open => statusPopovers.tasks(open)} />
          </View></View>
        </If>
        <View accessibilityElementsHidden={chromeState().dock >= 1} style={{ opacity: 1 - chromeState().dock, pointerEvents: chromeState().dock >= 1 ? 'none' : 'auto' }}><NativeChatQueue chat={chat} heldSource={heldQueueSource()} onFlightSource={bindQueueFlightSource} takeEntrance={takeQueueEntrance} trailingVisible={props.target.kind === 'session' && goalEnabled() && !!chat.goal.state().goal} trailing={<NativeGoalRow owner={chat.goal} enabled={goalEnabled()} active={chat.active()} open={goalPanel()} notification={chatToast()} onOpenChange={open => { if (open) statusPopovers.close(); goalPanel.set(open); }} />} /></View>
        </View>
        <NativeSessionComposer inputID="composer" attachID="composer-attach" dictationID="composer-dictation" resized={resizedComposer()}
          surfaceRef={view => composerAnchor.set(view)} actionsRef={view => composerActionsAnchor.set(view)} editorRef={bindSessionEditor}
          keyboard={referenceKeyboard} active={chat.active() && lifecycle() === 'active'} decorate={!displayingSubmittedDraft() && chat.active() && lifecycle() === 'active'}
          value={composerText()} showingSubmittedPreview={!!submittedText()}
          submittedPreview={<NativeSubmittedComposerText text={submittedText()} multiline />}
          decorationText={displayedDraft()} references={chat.references()} attachments={inputMode() === 'normal' ? displayedAttachments() : undefined}
          label={t(inputMode() === 'shell' ? 'chat.chatInput.placeholder.shell' : 'chat.chatInput.placeholder.chatCompact')}
          placeholder={sessionComposerPlaceholder()} readonly={selectionBar() || voiceReadonly() || !canEditDraft()}
          onFocus={() => { editorFocused.set(true); chrome.pin(true); }} onBlur={() => editorFocused.set(false)}
          onChange={e => {
            if (readOnlyPrompt()) return;
            const value = referenceKeyboard.beforeChange(e.value);
            if (!remote && props.target.kind === 'session' && inputMode() === 'normal' && !displayedDraft() && value.startsWith('!')) {
              inputMode.set('shell'); setComposerText(value.slice(1));
            } else setComposerText(value);
            referenceKeyboard.refresh();
          }}
          onAttach={chooseAttachment} attachDisabled={!statusCurrent() || attaching() || inputMode() === 'shell' || chromeState().swap.progress >= .5}
          voiceVisible={voiceEnabled()} recording={recording()} onDictation={pressDictation}
          voiceTouch={<If when={voiceTouchVisible()}><NativeHoldToTalkTouch owner={holdToTalk} testID="composer-voice-hold" /></If>}
          modeControl={<If when={inputMode() === 'shell'}><Button testID="composer-normal-mode" class={quiet} accessibilityLabel={t('settings.common.actions.cancel')} onPress={() => inputMode.set('normal')}><Text class="text-foreground text-xs">! ×</Text></Button></If>}
          accessories={<>
           <If when={editorFocused() || canExpandComposer()}><NativeComposerResizeHandle active={canExpandComposer() && current() && chat.active() && lifecycle() === 'active'} fullscreen={fullscreenComposer()}
            top={headerBottom()} restingTop={Math.max(headerBottom(), windowSize().height - composerHeight() + composerAccessoriesHeight())}
            onDrag={composerDragTop.set} onSnap={fullscreenComposer.set} /></If>
          <NativeQueueEditRecovery chat={chat} />
          <NativeConversationQuoteChips quotes={displayedQuotes()} disabled={chat.sending()} onRemove={index => { if (!chat.sending()) conversationQuotes.set(conversationQuotes().filter((_, position) => position !== index)); }} />
          <View ref={bindComposerAttachmentStrip} class="flex-row flex-wrap gap-2"><Each of={displayedAttachments()}>{attachment => <NativeAttachmentCard file={attachment()} target={props.target} compact current={() => current() && chat.active()} removeDisabled={chat.sending()} onOpen={() => { const file = attachment(); if (file.kind === 'contact') previewAttachment(file); else previewMessageAttachment(file); }} onRemove={() => chat.removeAttachment(attachment())} />}</Each></View>
          </>}>
            <NativeGoalChip owner={chat.goal} enabled={goalEnabled()} />
            <NativeGoalObjectiveCounter armed={goalEnabled() && chat.goal.state().armed} length={chat.draft().length} />
            <If when={session && !remote}><NativeComposerSelection target={props.target} active={chat.active()} open={modelPicker()} onOpenChange={value => modelPicker.set(value)} onModelWrite={pending => { pendingModelWrite = pending; }} onSelection={authority => {
              headerSelection.set(authority);
              if (!current() || !chat.active()) return;
              const model = record(authority.model);
              botCreationContext.update(props.target.directory, {
                providerID: text(model.providerID) || text(authority.providerID),
                modelID: text(model.id) || text(model.modelID) || text(authority.modelID),
                variant: text(model.variant) || text(authority.variant) || undefined,
              }, text(authority.agent) || undefined);
            }} /></If>
            <NativeComposerSend
              filledWhenDisabled
              optimistic={!!sendDispatch()}
              canAbort={chat.busy()}
              hasContent={hasComposerContent()}
              onStop={stopReply}
              inFlight={chat.sending() && !btwDraft()}
              disabled={sendDisabled()}
              onPress={sendDraft}
            />
        </NativeSessionComposer>
        <If when={!!referenceKeyboard.commandTrigger() && !!suggestionsAnchor()}>
          <Overlay testID="composer-command-panel" anchor={suggestionsAnchor()} placement="top" align="start" offset={8} margin={12} style={{ width: windowSize().width - 24 }} onPressOutside={dismissReferences} onCancel={dismissReferences}>
            <NativeCommandSuggestions scope={chat.referenceScope} keyboard={referenceKeyboard} commands={chat.commands()} loadCommands={chat.loadCommands} context={commandContext()} maxHeight={Math.min(320, Math.max(0, windowSize().height - safeArea().top - safeArea().bottom) * .4)} />
          </Overlay>
        </If>
        <If when={!!referenceTrigger() && !!suggestionsAnchor()}>
          <Overlay testID="composer-reference-panel" anchor={suggestionsAnchor()} placement="top" align="start" offset={8} margin={12} style={{ width: windowSize().width - 24 }} onPressOutside={dismissReferences} onCancel={dismissReferences}>
            <NativeReferencePicker scope={chat.referenceScope} keyboard={referenceKeyboard} currentSessionID={props.target.id} maxHeight={Math.min(320, Math.max(0, windowSize().height - safeArea().top - safeArea().bottom) * .4)} open={!!referenceTrigger()} query={referenceTrigger()?.query} request={operations.operation()?.request ?? (() => Promise.reject(new Error('page_operation_stale')))} onClose={dismissReferences} />
          </Overlay>
        </If>
      </View>
      </View>
      </NativeComposerChrome>
      </If>
      <If when={selectionBar()}><View testID="chat-selection-actions" class="absolute inset-x-0 bottom-0 flex-row items-center justify-center gap-2 bg-background" style={{ minHeight: Math.max(64 + safeArea().bottom, chromeState().dock >= 1 ? 0 : composerHeight()), paddingTop: 12, paddingLeft: Math.max(16, safeArea().left), paddingRight: Math.max(16, safeArea().right), paddingBottom: Math.max(12, safeArea().bottom), zIndex: 2 }}
        onTouchStartCapture={holdSelectionBarPress} onTouchEndCapture={releaseSelectionBarPress} onTouchCancelCapture={releaseSelectionBarPress}>
        <Button testID="chat-selection-quote" class="min-h-9 rounded-lg bg-secondary px-3 items-center justify-center active:bg-accent disabled:opacity-40" style={{ maxWidth: 176 }} disabled={chat.sending() || !chat.canSend() || inputMode() !== 'normal'} onPressDown={holdSelectionBarPress} onPress={() => { void quoteSelection(false); }}><Text class="text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), numberOfLines: 1 }}>{t('chat.textSelection.actions.addToChat')}</Text></Button>
        <If when={!remote && btw()?.owner.isCurrent()}><Button testID="chat-selection-btw" class="min-h-9 rounded-lg bg-secondary px-3 items-center justify-center active:bg-accent" style={{ maxWidth: 176 }} onPressDown={holdSelectionBarPress} onPress={() => { void quoteSelection(true); }}><Text class="text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), numberOfLines: 1 }}>{t('chat.textSelection.actions.addToSideChat')}</Text></Button></If>
      </View></If>
       <If when={androidSession && !voiceOverlayVisible()}>{renderHeader()}</If>
      <If when={props.target.kind === 'session'}><NativeChatTimeline open={timelineOpen()} operation={operations.operation()} onOpenChange={value => timelineOpen.set(value)} messages={chat.messages} messagesResolved={chat.messagesResolved} focusedMessageID={() => focusState()?.messageID ?? props.messageID ?? null} more={chat.more} olderLoading={chat.olderLoading} historyError={chat.historyError} loadOlder={chat.loadOlder} focusMessage={messageFocus.focus} resumeLatest={resumeLatest} messageOptions={history.props} /></If>
      <If when={!!changesSource()}><NativeChangesSheet source={changesSource()!} open active={chat.active()} generationContext={changesGenerationContext()} diffLayoutPreference={nativeAppearance.current()?.diffLayoutPreference ?? null} onClose={() => changesSource.set(null)} onOpenPreview={(path, line, directory) => { void run(async () => { changesSource.set(null); openChatFile(path, directory ?? props.target.directory, line); }); }} /></If>
      <Each of={sessionResource() ? [sessionResource()!] : []} key={preview => preview}>{preview => {
        const file = preview();
        return <SessionResourceSheet {...file} sessionId={props.target.kind === 'session' ? props.target.id : undefined} speech={messageSpeech} active={chat.active()}
          connectionExit={owner => resourceConnectionClear.register(props.route, owner)} onClose={() => { if (sessionResource() === file) sessionResource.set(null); }}
          onOpen={path => {
            if (sameRuntimeScope(file.expectedHost, app.runtimeScope()) && resourceWithin(path, file.directory)) openChatResource({ directory: file.directory, path });
          }} />;
      }}</Each>
      <If when={linkedImage()}>{image => <NativeImagePreview open items={[{ src: image().src }]} active={image().current()} current={image().current}
        onOpenChange={() => {}} onClosed={() => linkedImage.set(null)} />}</If>
      <If when={voiceOverlayVisible()}><NativeHoldToTalkOverlay owner={holdToTalk} /></If>
      <If when={session && (ios || androidSession)}>
        <NativeSessionSwitcherSheet sheet={sessionSheet} currentTarget={props.target} onOpenChat={openChat}
          onNewSession={(project, directory) => nav.push({ kind: 'new-session', project, directory })} />
      </If>
    </>
  );
}

function BtwRoutePage(props: { route: Extract<Route, { kind: 'btw' }>; active: boolean }) {
  const speech = createNativeSpeech({
    current: () => props.active && props.route.active(),
    operation: props.route.operation,
  });
  return <NativeBtwPage
    owner={props.route.owner}
    state={props.route.state}
    target={props.route.target}
    speech={speech}
    model={props.route.model()}
    onOpenLink={props.route.onOpenLink}
    active={props.active && props.route.active()}
  />;
}

function ResourceCard(props: { card: Row; contact?: boolean; branches?: ReturnType<typeof createContactCardBranches>; operation?: ReturnType<typeof createPageOperations>['operation'] }) {
  const operations = createPageOperations();
  const current = operations.current,
    pending = signal(false);
  operations.onRetire(() => pending.set(false));
  async function open() {
    if (!current() || pending()) return;
    const lane = operations.capture(), request = lane.request;
    const valid = lane.current;
    pending.set(true);
    await run(async () => {
      const card = props.card;
      if (card.cardType === "session") {
        if (card.target != null) return;
        const sessionID = text(card.sessionID);
        let directory =
          text(card.directory) ||
          app.sessions().find((session) => session.id === sessionID)
            ?.directory ||
          "";
        if (!directory)
          directory = text(
            record(
              record(
                await request(
                  `/api/yuri/session-index/session/${encodeURIComponent(sessionID)}`,
                ),
              ).session,
            ).directory,
          );
        if (!valid()) return;
        if (!sessionID || !directory) throw new Error(t("common.unavailable"));
        openChat({
          kind: "session",
          id: sessionID,
          title: text(card.title) || sessionID,
          directory,
        });
      } else if (card.cardType === "assistant") {
        let bot = app.bots().find((item) => item.id === card.assistantID);
        if (!bot)
          bot = list(
            record(await request("/api/yuri/assistants/snapshot")).assistants,
          ).find((item) => item.id === card.assistantID);
        if (!valid()) return;
        if (!bot) throw new Error(t("common.unavailable"));
        openChat({
          kind: "assistant",
          id: text(bot.id),
          title: text(bot.name),
          directory: text(bot.effectiveWorkspacePath),
        });
      } else if (card.cardType === "schedule") {
        let item = app
          .tasks()
          .find(
            (item) =>
              item.projectId === card.projectID &&
              record(item.task).id === card.taskID,
          );
        if (!item) {
          const task = list(
            record(
              await request(
                `/api/projects/${encodeURIComponent(text(card.projectID))}/scheduled-tasks`,
              ),
            ).tasks,
          ).find((task) => task.id === card.taskID);
          if (task) item = { projectId: card.projectID, task };
        }
        if (!valid()) return;
        if (!item) throw new Error(t("common.unavailable"));
        nav.push({ kind: "task", item });
      }
    });
    if (valid()) pending.set(false);
  }
  if (props.contact) return <AssistantContactCard card={props.card} branches={props.branches} operation={props.operation} disabled={pending() || props.card.target != null} onOpen={() => { void open(); }} />;
  return (
    <View class="bg-card rounded-2xl p-4 gap-2">
      <If when={props.card.type === "card"}>
        <Button
          class={quiet}
          disabled={pending()}
          onPress={() => {
            void open();
          }}
        >
          <Text class="text-base text-foreground">
            {text(props.card.title) ||
              text(props.card.name) ||
              (props.card.cardType === "session"
                ? t("sessions.switcher.draftTitle")
                : props.card.cardType === "schedule"
                  ? t("mobile.tabs.scheduled")
                  : t("mobile.tabs.assistant"))}
          </Text>
          <Text class="text-xs text-muted-foreground">
            {text(props.card.status)}
          </Text>
        </Button>
      </If>
    </View>
  );
}

function Files(props: {
  directory: string;
  path: string;
  registering?: boolean;
}) {
  const operations = createPageOperations();
  const current = operations.current;
  const entries = signal<Row[]>([]);
  effect(() => {
    const lane = operations.operation();
    if (!lane?.current()) return;
    untracked(() => { void run(async () => {
    const value = await lane.request(
      `/api/fs/list?path=${encodeURIComponent(props.path)}`,
    );
    if (lane.current())
      entries.set(list(record(value).entries));
    }); });
  });
  return (
    <NavPage title={nameOf(props.path)} class="flex-1 bg-background">
      <If when={props.registering}>
        <Button
          class={action}
          onPress={() => {
            void run(async () => {
              const lane = operations.capture();
              await lane.request("/api/opencode/directory", "POST", {
                path: props.path,
              });
              if (!lane.current()) return;
              await refresh();
              if (lane.current()) nav.popToRoot();
            });
          }}
        >
          <Text class="text-foreground">
            {t("directoryExplorerDialog.actions.addProject")}
          </Text>
        </Button>
      </If>
      <List
        class="flex-1"
        contentClass="p-5 gap-2"
        each={entries().filter(
          (e) => !props.registering || e.isDirectory === true,
        )}
      >
        {(item) => (
          <Button
            class="min-h-12 py-3 border-b border-border"
            onPress={() => {
              void run(async () => {
                const lane = operations.capture();
                const entry = item();
                const path =
                  text(entry.path) || `${props.path}/${text(entry.name)}`;
                if (entry.isDirectory || entry.type === "directory") {
                  if (!lane.current()) return;
                  nav.push({
                    kind: "files",
                    directory: props.directory,
                    path,
                    registering: props.registering,
                  });
                } else {
                  const result = await lane.request(
                    `/api/fs/read?path=${encodeURIComponent(path)}&${query(props.directory)}`,
                  );
                  if (!lane.current()) return;
                  nav.push({
                    kind: "preview",
                    title: nameOf(path),
                    content: "```\n" + text(result) + "\n```",
                  });
                }
              });
            }}
          >
            <Text class="text-foreground">{text(item().name)}</Text>
          </Button>
        )}
      </List>
    </NavPage>
  );
}

function ConnectionEditorPage(props: { route: Extract<Route, { kind: 'connection-editor' }> }) {
  const current = pageScope();
  const active = () => nav.routes().at(-1) === props.route;
  return <NativeConnectionEditor id={props.route.id} active={active()} current={current}
    onCancel={() => { if (current() && active()) nav.pop(); }}
    onSaved={snapshot => { if (!current() || !active()) return; app.connections.set(snapshot.connections); nav.pop(); }}
    onReauthorize={edit => { if (current() && active()) nav.push({ kind: 'connect', edit }); }} />;
}

/** Keep the settings page/Scroll mounted; Settings owns retained edits and pending confirmations. */
function SettingsOperationPage(props: { route: Extract<Route, { kind: 'settings' }> }) {
  const operations = createPageOperations(() => nav.routes().at(-1) === props.route);
  return <SettingsPage {...settingsCallbacks} {...props.route.route} active={nav.routes().at(-1) === props.route} retention={retentionController()}
    operationToken={operations.operation()} onCollectionDirectory={(directory, route) => {
      if (nav.routes().at(-1) === props.route && operations.displayCurrent()) replaceCollectionDirectory(directory, route);
    }} />;
}

function SettingsQuotaOperationPage(props: { route: Extract<Route, { kind: 'settings-quota' }> }) {
  const current = pageScope(), route = props.route;
  return <SettingsQuotaCredentialsPage providerId={route.provider} providerName={route.providerName} directory={route.directory}
    active={current() && nav.routes().at(-1) === route && app.connection()?.id === route.hostID}
    onBack={() => { if (current() && nav.routes().at(-1) === route) nav.pop(); }} />;
}

/** Stable display owners survive foreground leases; only operation objects are replaced. */
function NativeSetupTourOwners() {
  const connection = app.connection();
  const identity = JSON.stringify([connection?.id, connection?.url, connection?.authorizationID]);
  const prefix = identity.slice(0, -1) + ',';
  const operations = createPageOperations();
  let assigned: ReturnType<typeof captureHostOperation> | null = null;
  effect(() => {
    const operation = operations.operation(); tourHistoryMonitor();
    untracked(() => {
      assigned = operation; tourRootOperation.set(operation);
      if (!operation?.current()) return;
      for (const [key, owner] of tourHistoryOwners) if (key.startsWith(prefix) && !owner.current()) void owner.replaceLane(operation).then(adopted => { if (adopted) return owner.ensureDiscovery(); }).catch(report);
      for (const owner of tourOwners) if (owner.identity === identity && !owner.controller.current()) void owner.controller.replaceLane(operation).catch(report);
      if (!tourHistoryMonitor()) setupHistory(undefined, operation);
    });
  });
  cleanup(() => {
    const retired = new Set<HistoryImportController>();
    for (const [key, owner] of tourHistoryOwners) if (key.startsWith(prefix)) { owner.dispose(); retired.add(owner); tourHistoryOwners.delete(key); }
    if (tourHistoryMonitor() && retired.has(tourHistoryMonitor()!)) tourHistoryMonitor.set(null);
    for (const owner of tourOwners) if (owner.identity === identity) { closeTour(owner); owner.controller.dispose(); tourOwners.delete(owner); }
    nav.setRoutes(nav.routes().filter(route => route.kind !== 'history-import-tasks' || !retired.has(route.history)));
    if (tourRootOperation() === assigned) tourRootOperation.set(null);
  });
  return <></>;
}

function SetupTourRoutePage(props: { route: Extract<Route, { kind: 'setup-tour' }> }) {
  const operations = createPageOperations(() => nav.routes().at(-1) === props.route);
  let binding: { operation: ReturnType<typeof captureHostOperation>; preview: ReturnType<typeof bindResourceWebPreview> } | null = null;
  effect(() => { const operation = operations.operation(); untracked(() => {
    const prior = binding; binding = operation ? { operation, preview: bindResourceWebPreview(operation.scope, native, id) } : null;
    if (prior) void prior.preview.close();
  }); });
  cleanup(() => { if (binding) void binding.preview.close(); });
  const owner = props.route.owner;
  async function readmeLink(href: string) {
    const captured = binding, directory = owner.directory;
    if (!captured?.operation.current()) throw new Error('host_operation_stale');
    const path = directory ? resolveResourceLink(directory + '/README.md', href, directory) : null;
    if (path && directory) {
      if (/\.html?$/i.test(path)) await captured.preview.present({ directory, path });
      else nav.push({ kind: 'resource-preview', directory, path, expectedHost: captured.operation.scope, tourOwner: owner });
    } else if (resourceWebPreviewIntent({ directory: directory ?? '', href }).supported) await captured.preview.present({ directory: directory ?? '', href });
    else {
      if (!/^(?:https?:\/\/|mailto:)/i.test(href) || /^https?:\/\/[^/]*@/i.test(href) || /[\u0000-\u0020\u007f]/.test(href)) throw new Error('unsupported_resource_link');
      if (!(await openUrl(href)).opened) throw new Error('resource_link_failed');
    }
  }
  return <NativeSetupTourPage controller={owner.controller} active={nav.routes().at(-1) === props.route}
    onOpenDetail={detail => { if (owner.controller.current()) nav.push({ kind: 'setup-tour-detail', owner, detail }); }}
    onOpenHistoryTasks={() => { if (owner.controller.current()) nav.push({ kind: 'history-import-tasks', history: owner.controller.historyImport, owner }); }}
    onOpenReadmeLink={readmeLink} />;
}

function SetupTourDetailRoutePage(props: { route: Extract<Route, { kind: 'setup-tour-detail' }> }) {
  const operations = createPageOperations(() => nav.routes().at(-1) === props.route);
  const recognition = signal<(VoiceTestAsrAdapter & { dispose: () => Promise<void> }) | null>(null);
  const recognitionReady = signal(false);
  let version = 0;
  effect(() => {
    const operation = operations.operation(), active = props.route.detail.kind === 'voice' && props.route.detail.section === 'doubao' && nav.routes().at(-1) === props.route && lifecycle() === 'active';
    untracked(() => {
      const ticket = ++version, prior = recognition(); recognition.set(null); recognitionReady.set(false);
      void (async () => {
        await prior?.dispose();
        if (!active || !operation?.current() || ticket !== version) return;
        const adapter = await createSettingsVoiceRecognitionAdapter({ expectedHost: operation.scope, call: native, on: (name, callback) => host.on(name, callback), current: () => ticket === version && operation.current(), invalidated: () => { if (ticket === version) { const previous = recognition(); recognition.set(null); void previous?.dispose().catch(report); } } });
        if (ticket !== version || !operation.current()) { await adapter.dispose(); return; }
        recognition.set(adapter); recognitionReady.set(true);
      })().catch(cause => { if (ticket === version) recognitionReady.set(true); report(cause); });
    });
  });
  cleanup(() => { version++; const previous = recognition(); recognition.set(null); void previous?.dispose().catch(report); });
  return <NativeSetupTourDetailPage {...settingsCallbacks} detail={props.route.detail} directory={props.route.owner.directory}
    active={nav.routes().at(-1) === props.route} operationToken={operations.operation()} asrAdapter={recognition()} asrReady={recognitionReady()}
    onBack={() => { if (nav.routes().at(-1) === props.route) nav.remove(props.route); }}
    onComplete={() => props.route.owner.controller.completeVoice()} />;
}

function ProjectsHomeSurface(props: { active: boolean; topInset?: number; bottomInset?: number; guiApps?: GuiAppsController }) {
  const sheet = signal<ProjectHomeSheetIntent | null>(null);
  const open = (intent: ProjectHomeSheetIntent) => { if (props.active && !sheet()) sheet.set(intent); };
  const appsAction = props.guiApps ? { leadingActions: () => <GuiAppsButton apps={props.guiApps!} disabled={!!sheet()} /> } : {};
  return <>
    <ProjectsHome {...projectsNavigation} {...appsAction} active={props.active} topInset={props.topInset} bottomInset={props.bottomInset}
      onOpenRemoteSession={({ sessionId, title, directory, hubId, hostId, instanceId, scopeGeneration }) => openChat({ kind: 'session', id: sessionId, title, directory, remote: { hubId, hostId, instanceId, ...(scopeGeneration ? { scopeGeneration } : {}) } })}
      onOpenProject={project => open({ kind: 'worktrees', project })}
      onEditProject={project => open({ kind: 'edit', project })}
      onAddProject={() => open({ kind: 'directory' })}
      onNewWorktree={project => open({ kind: 'new-worktree', project })}
      instanceOptions={app.connections().map(connection => ({ id: connection.id, label: connection.label, active: connection.id === app.connection()?.id, disabled: false }))} />
    <If when={!!sheet()}><ProjectsHomeSheet intent={sheet()!} active={props.active} navigation={projectsNavigation} onReplace={intent => sheet.set(intent)} onClosed={() => sheet.set(null)} /></If>
  </>;
}

const RECOVERY_DELAY_MS = 8000;
const welcomeController = createWelcomeUiController();
const welcomeBusy = signal(false);
const canScanQr = signal(false);
let welcomeScanInFlight = false;
const welcomeError = signal<string | null>(null);
const pendingPasswordTarget = signal<{ id: string; url: string; label: string } | null>(null);
const recoveryElapsed = signal(false);

const homeSurface = computed(() => homeSurfacePhase({
  connectionsReady: (app as { connectionsReady?: () => boolean }).connectionsReady?.() ?? true,
  connection: app.connection(),
  connections: app.connections(),
  online: app.online(),
  authExpired: (app as { authExpired?: () => boolean }).authExpired?.() ?? false,
  relayAuthFailed: (app as { relayAuthFailed?: () => boolean }).relayAuthFailed?.() ?? false,
  everConnectedForHost: (app as { everConnectedForHost?: () => boolean }).everConnectedForHost?.() ?? false,
  recoveryElapsed: recoveryElapsed(),
}));

const activePendingWelcome = computed<PendingWelcomeConnection>(() => {
  const pw = pendingPasswordTarget();
  if (pw) return { id: pw.id, label: pw.label, reason: 'password' };
  const s = homeSurface();
  const conn = app.connection();
  if (s.phase === 'welcome' && s.pendingReason === 'pairing' && conn) {
    return { id: conn.id, label: conn.label, reason: 'pairing' };
  }
  return null;
});

async function redeemFromWelcome(link: string) {
  if (welcomeBusy()) return;
  welcomeBusy.set(true);
  welcomeError.set(null);
  try {
    const snapshot = await native<ConnectionEditorSnapshot>("connection.connect", {
      pairingLink: link,
      url: "",
      password: "",
      token: "",
      label: "",
    });
    snapshot.connections = connectionSnapshotFrom(snapshot).connections;
    welcomeController.pairingLink.set('');
    welcomeController.panel.set(null);
    pendingPasswordTarget.set(null);
    await loadConnections({ forceReconnect: true });
    await refresh();
    nav.popToRoot();
  } catch (failure) {
    welcomeError.set(t(connectErrorKey(failure)));
  } finally {
    welcomeBusy.set(false);
  }
}

async function connectDirectFromWelcome(target: { id?: string; url: string; label: string; password?: string }) {
  if (welcomeBusy()) return;
  welcomeBusy.set(true);
  welcomeError.set(null);
  try {
    await native<ConnectionEditorSnapshot>("connection.connect", {
      pairingLink: "",
      url: target.url,
      password: target.password ?? "",
      token: "",
      label: target.label,
    });
    pendingPasswordTarget.set(null);
    welcomeController.panel.set(null);
    await loadConnections({ forceReconnect: true });
    await refresh();
    nav.popToRoot();
  } catch (failure) {
    const msg = failure instanceof Error ? failure.message : String(failure ?? '');
    if (msg === 'auth_required' && !target.password) {
      pendingPasswordTarget.set({ id: target.id ?? '', url: target.url, label: target.label });
      welcomeError.set(null);
    } else {
      welcomeError.set(t(connectErrorKey(failure)));
    }
  } finally {
    welcomeBusy.set(false);
  }
}

async function scanWelcomeConnection(options?: { fromConnectedHome: boolean }) {
  if (welcomeBusy() || welcomeScanInFlight || !canScanQr()) return;
  const route = nav.routes().at(-1);
  const generation = epoch();
  const current = () => generation === epoch() && nav.routes().at(-1) === route;
  welcomeScanInFlight = true;
  welcomeError.set(null);
  try {
    const scanned = await native<string>("camera.scan", platform.os === 'android' ? { backLabel: t('header.actions.backAria') } : undefined);
    if (!current() || !scanned) return;
    const parsed = parseDirectOrPairingScan(scanned);
    if (parsed.kind === 'pairing') await redeemFromWelcome(parsed.link);
    else if (parsed.kind === 'url') await connectDirectFromWelcome({ url: parsed.url, label: parsed.url });
    else welcomeError.set(t('mobile.connect.scan.invalid'));
    if (options?.fromConnectedHome && current() && pendingPasswordTarget()) {
      nav.push({ kind: 'connect' });
    }
  } catch (failure) {
    if (current() && !isCameraScanCancelled(failure)) welcomeError.set(t(connectErrorKey(failure)));
  } finally {
    welcomeScanInFlight = false;
    if (options?.fromConnectedHome && current() && welcomeError()) {
      report(new Error(welcomeError()!));
    }
  }
}

const welcomeSharedProps: MobileConnectionWelcomeProps = {
  controller: welcomeController,
  canScanQr,
  connections: () => app.connections(),
  isBusy: () => welcomeBusy(),
  error: () => welcomeError(),
  setError: message => welcomeError.set(message),
  pendingConnection: () => activePendingWelcome(),
  onCancelPending: () => {
    const hadPassword = !!pendingPasswordTarget();
    pendingPasswordTarget.set(null);
    welcomeError.set(null);
    if (!hadPassword && homeSurface().phase === 'welcome') {
      void disconnectConnection().catch(() => {});
    }
  },
  onScanQr: scanWelcomeConnection,
  onRedeemPairing: redeemFromWelcome,
  onConnectSaved: async saved => {
    if (welcomeBusy()) return;
    welcomeBusy.set(true);
    welcomeError.set(null);
    try {
      await switchConnection(saved.id);
      if (app.online()) nav.popToRoot();
    } catch (failure) {
      const msg = failure instanceof Error ? failure.message : String(failure ?? '');
      if (msg === 'auth_required' && saved.transport !== 'relay') {
        await disconnectConnection().catch(() => {});
        pendingPasswordTarget.set({ id: saved.id, url: saved.url, label: saved.label });
      } else {
        const authOrRelay = ((app as { authExpired?: () => boolean }).authExpired?.() ?? false)
          || ((app as { relayAuthFailed?: () => boolean }).relayAuthFailed?.() ?? false);
        if (!authOrRelay) {
          await disconnectConnection().catch(() => {});
          return t(connectErrorKey(failure));
        }
      }
    } finally {
      welcomeBusy.set(false);
    }
  },
  onSubmitPassword: async password => {
    const target = pendingPasswordTarget();
    if (!target) return;
    await connectDirectFromWelcome({ id: target.id, url: target.url, label: target.label, password });
  },
  onRenameConnection: async (id, label) => {
    if (welcomeBusy()) return false;
    welcomeBusy.set(true);
    welcomeError.set(null);
    try {
      const editor = record(await native('connection.editor', { id }));
      const snapshot = connectionSnapshotFrom(await native('connection.rename', {
        id,
        version: text(editor.version),
        label: label.trim(),
      }));
      app.connections.set(snapshot.connections);
      if (app.connection()?.id === id) {
        const updated = snapshot.connections.find(c => c.id === id);
        if (updated) app.connection.set({ ...updated });
      }
      return true;
    } catch (failure) {
      welcomeError.set(t(connectErrorKey(failure)));
      return false;
    } finally {
      welcomeBusy.set(false);
    }
  },
  onRemoveConnection: async id => {
    if (welcomeBusy()) return false;
    welcomeBusy.set(true);
    welcomeError.set(null);
    try {
      const wasSelected = app.connection()?.id === id;
      const snapshot = connectionSnapshotFrom(await native('connection.remove', { id }));
      app.connections.set(snapshot.connections);
      if (wasSelected) {
        await loadConnections({ forceReconnect: true });
      }
      return true;
    } catch (failure) {
      welcomeError.set(t(connectErrorKey(failure)));
      return false;
    } finally {
      welcomeBusy.set(false);
    }
  },
};

function AddConnectionPage(props: { route: Extract<Route, { kind: 'connect' }> }) {
  const controller = createWelcomeUiController();
  if (props.route.link) {
    controller.pairingLink.set(props.route.link);
    controller.panel.set('more');
  }
  const visible = () => nav.routes().at(-1) === props.route;
  cleanup(() => { pendingPasswordTarget.set(null); });
  return <NavPage title={t('mobile.connect.welcome.title')} headerBackTitle="" class="flex-1 bg-background">
    <MobileConnectionWelcome {...welcomeSharedProps} controller={controller} visible={visible} />
  </NavPage>;
}

function ConnectedHomeTabs(props: { bottomInset: number; guiApps?: GuiAppsController }) {
  const visited = signal(0);
  effect(() => {
    const bit = 1 << app.tab();
    untracked(() => { if (!(visited() & bit)) visited.set(visited() | bit); });
  });
  const shown = (tab: number) => app.tab() === tab;
  const active = (tab: number) => shown(tab) && nav.routes().length === 1;
  const mounted = (tab: number) => shown(tab) || (visited() & (1 << tab)) !== 0;
  const topInset = () => platform.os === 'ios' ? safeArea().top : 0;
  return <>
    <If when={mounted(1)}><View class="absolute inset-0" style={{ display: shown(1) ? 'flex' : 'none', pointerEvents: 'none' }} accessibilityElementsHidden><AssistantWallpaper /></View></If>
    <View class="flex-1" style={{ paddingTop: platform.os === 'ios' ? 0 : safeArea().top, paddingLeft: safeArea().left, paddingRight: safeArea().right }}>
      <If when={mounted(0)}><View class="flex-1 flex-col" style={{ display: shown(0) ? 'flex' : 'none' }} accessibilityElementsHidden={!shown(0)}>
      <ProjectsHomeSurface topInset={topInset()} bottomInset={props.bottomInset} active={active(0)} guiApps={props.guiApps} />
        <If when={!!tourHistoryMonitor()}><View class="px-5 pb-2"><NativeHistoryImportTaskEntry controller={tourHistoryMonitor()!} active={active(0)} onOpen={() => { const history = tourHistoryMonitor(); if (history?.current()) nav.push({ kind: 'history-import-tasks', history }); }} /></View></If>
      </View></If>
      <If when={mounted(1)}><View class="flex-1 flex-col" style={{ display: shown(1) ? 'flex' : 'none' }} accessibilityElementsHidden={!shown(1)}>
        <AssistantHome wallpaper={false} topInset={topInset()} bottomInset={props.bottomInset} active={active(1)} onOpenChat={openChat} onCreate={() => openBotEditor()} onEdit={bot => nav.push({ kind: 'assistant-details', bot })} onOpenSettings={() => nav.push({ kind: 'settings', route: { page: 'assistants' } })} />
      </View></If>
      <If when={mounted(2)}><View class="flex-1 flex-col" style={{ display: shown(2) ? 'flex' : 'none' }} accessibilityElementsHidden={!shown(2)}>
        <ScheduledHome topInset={topInset()} bottomInset={props.bottomInset} active={active(2)} onOpenAssistant={openChat} onCreate={() => openTaskEditor()} onEdit={item => openTaskEditor(item)} onOpenTask={item => nav.push({ kind: 'task', item })} onOpenSession={openChat} />
      </View></If>
      <If when={mounted(3)}><View class="flex-1 flex-col" style={{ display: shown(3) ? 'flex' : 'none' }} accessibilityElementsHidden={!shown(3)}>
        <SettingsHome {...settingsCallbacks} topInset={topInset()} bottomInset={props.bottomInset} active={active(3)} />
      </View></If>
    </View>
  </>;
}

function Home(props: { guiApps?: GuiAppsController }) {
  const tabBarHeight = signal(0);
  const assistantAvatarSeed = computed(() => {
    if (!app.botsEnabled()) return '';
    const first = firstAssistantNavigationContact(app.bots().map(bot => {
      const createdAt = record(bot.latestMessagePreview).createdAt;
      return { bot, enabled: bot.enabled === true, latestMessagePreview: typeof createdAt === 'number' ? { createdAt } : null };
    }));
    return first ? text(first.bot.avatarSeed) || text(first.bot.id) : '';
  });
  const surface = homeSurface;
  const splash = () => {
    const state = surface();
    return state.phase === 'splash' ? state : undefined;
  };
  return (
    <NavPage
      title="Yuri"
      headerBackTitle=""
      class="flex-1 bg-background"
      headerVisible={false}
    >
      <If when={surface().phase === 'splash'}>
        <StartupConnectionSplash surface={splash()} onCancel={() => {
          welcomeError.set(null);
          void disconnectConnection().catch(() => {});
        }} />
      </If>
      <If when={surface().phase === 'welcome'}>
        <MobileConnectionWelcome {...welcomeSharedProps} visible={() => nav.routes().at(-1)?.kind === 'root'} />
      </If>
      <If when={surface().phase === 'connected'}>
        <Each of={app.connection() ? [app.connection()!] : []} key={connection => JSON.stringify([connection.id, connection.url, connection.authorizationID])}>{() => <ConnectedHomeTabs bottomInset={tabBarHeight()} guiApps={props.guiApps} />}</Each>
      </If>
      <If when={surface().phase === 'connected'}>
        <NativeTabBar
          testID="main-tabs"
          onHeight={height => { if (height > 0 && height !== tabBarHeight()) tabBarHeight.set(height); }}
          selectedIndex={app.tab()}
          onChange={index => app.tab.set(index)}
          avatar={assistantAvatarSeed() ? { index: 1, seed: assistantAvatarSeed() } : undefined}
          items={[
            { title: t("mobile.tabs.projects"), icon: "folder", glyph: "folder" },
            { title: t("mobile.tabs.assistant"), icon: "sparkles", glyph: "sparkling" },
            { title: t("mobile.tabs.scheduled"), icon: "calendar", glyph: "calendar" },
            { title: t("mobile.tabs.settings"), icon: "gearshape", glyph: "settings-3" },
          ]}
        />
      </If>
    </NavPage>
  );
}

function NativeRetentionRoot(props: { hostID: string; generation: number }) {
  const hostID = props.hostID, generation = props.generation;
  const current = () => app.connection()?.id === hostID && epoch() === generation;
  const controller = createNativeRetentionOwner({ scope: hostID, current,
    active: () => current() && lifecycle() === 'active',
    protectedIDs: () => new Set(nav.routes().flatMap(route => route.kind === 'chat' && route.target.kind === 'session' ? [route.target.id] : [])),
    autoRun: true,
  });
  retentionController.set(controller);
  cleanup(() => { if (retentionController() === controller) retentionController.set(undefined); });
  return <></>;
}

export function YuriNativeApp(props: { guiApps?: GuiAppsSource } = {}) {
  cleanup(observeAndroidGlassMotion(() => nav.routes().at(-1)));
  const appsScope = () => {
    const operation = captureHostOperation();
    return operation.current() ? operation.scope : null;
  };
  const appsActive = () => homeSurface().phase === 'connected' && app.tab() === 0 && nav.routes().length === 1 && lifecycle() === 'active';
  const appsSource = props.guiApps ?? (platform.os === 'ios' || platform.os === 'android' ? createNativeGuiAppsSource(appsScope, appsActive) : undefined);
  const guiApps = appsSource && createGuiAppsController({
    source: appsSource, scope: appsScope, active: appsActive,
  });
  cleanup(keymap.bind('mod+p', () => untracked(() => {
    if (lifecycle() !== 'active' || !app.connection()) return;
    const top = nav.routes().at(-1);
    if (top?.kind === 'project-search') { nav.pop(); return; }
    const directory = top?.kind === 'chat' ? top.target.directory
      : top?.kind === 'new-session' ? top.directory ?? top.project?.path
      : top?.kind === 'project' ? top.project.path
      : top?.kind === 'settings' ? top.route.directory
       : top?.kind === 'settings-home' ? top.directory
       : top?.kind === 'setup-tour' || top?.kind === 'setup-tour-detail' ? top.owner.directory
       : top?.kind === 'history-import-tasks' ? top.owner?.directory ?? top.history.directory ?? undefined
      : top?.kind === 'session-switcher' ? top.source?.directory : undefined;
    nav.push({ kind: 'project-search', directory });
  })));
  cleanup(keymap.bind('mod+b', () => untracked(() => {
    if (lifecycle() !== 'active' || !app.connection()) return;
    const top = nav.routes().at(-1);
    if (top?.kind === 'session-switcher') nav.pop();
    else if (top?.kind === 'chat') nav.push({ kind: 'session-switcher', source: top.target });
  })));
  let feedbackPageGeneration = 0;
  effect(() => { nav.routes().at(-1); feedbackPageGeneration++; });
  cleanup(registerFeedbackPageOwner(() => {
    const page = nav.routes().at(-1), captured = feedbackPageGeneration;
    return () => nav.routes().at(-1) === page && captured === feedbackPageGeneration;
  }));
  const initializeRoot = async () => {
    // Host appearance is authoritative; legacy unscoped Storage `appearance` must not override it.
    const [savedLanguage, scannerAvailable] = await Promise.all([
      Storage.getItem("language"),
      native<boolean>("camera.canScan").catch(() => false),
    ]);
    language.set(savedLanguage || "system");
    canScanQr.set(scannerAvailable === true);
    await loadConnections();
  };
  void run(initializeRoot, { retry: initializeRoot, current: () => true });
  runtimeLifecycle();
  const notifications = createNativeNotificationRoot<Route>({
    scope: nativeNotificationScope,
    captureRequest: captureHostRequest,
    authorizationID: nativeNotificationAuthorization,
    catalogReady: current => awaitNotificationCatalogReady(nativeNotificationScope(), current),
    catalog: (_target, current) => {
      if (!current() || !app.notificationCatalog().complete) throw new Error('notification_catalog_incomplete');
      return [
        ...app.bots().map(bot => ({ target: { kind: 'assistant' as const, id: text(bot.id) } })),
        ...app.tasks().map(item => ({ target: { kind: 'schedule' as const, id: text(record(item.task).id) }, projectID: text(item.projectId) })),
      ];
    },
    sessions: () => app.sessions(),
    resolve: identity => {
      if (identity.kind === 'session') return [{ kind: 'chat', target: { ...identity.session, kind: 'session' } }];
      if (identity.kind === 'assistant') return app.bots().filter(bot => text(bot.id) === identity.id).map<Route>(bot => ({ kind: 'chat', target: assistantChatTarget(bot) }));
      return app.tasks().filter(item => text(record(item.task).id) === identity.id).map<Route>(item => ({ kind: 'task', item }));
    },
    open: (route, current) => {
      if (!current()) return;
      if (route.kind === 'chat') showChat(route);
      else nav.push(route);
    },
  });
  effect(() => {
    const catalog = app.notificationCatalog(), active = lifecycle() === 'active';
    if (active && catalog.complete) untracked(() => { void notifications.recover(); });
  });
  const iosLiveActivity = installIosLiveActivity(target => {
    if (target.kind === 'session') {
      openChat({ ...target.session, kind: 'session' });
    } else if (target.kind === 'assistant') {
      const assistant = app.bots().find(item => item.id === target.id);
      if (assistant) openChat(assistantChatTarget(assistant));
    } else {
      const item = app.tasks().find(item => record(item.task).id === target.id);
      if (item) nav.push({ kind: 'task', item });
    }
  });
  const diagnostics = createNativeAboutDiagnosticsRoot();
  observeRuntime(() => {
    void run(refresh, { retry: refresh, current: () => true });
  }, (event, scope) => {
    if (event.key === 'global' && event.type === 'yuri:speech-settings-changed') {
      voiceSettingsRead.invalidate();
      invalidateNativeSpeechSettings();
      voiceSettingsRevision.set(voiceSettingsRevision() + 1);
    }
    notifications.onEvent(event, scope);
    iosLiveActivity.onEvent(event);
    diagnostics.onEvent(event, scope);
  });
  effect(() => {
    if (app.authExpired()) untracked(() => nav.popToRoot());
  });
  let attentionScope: string | undefined;
  effect(() => {
    app.runtimeScope();
    const scope = JSON.stringify([epoch(), app.connection()?.id]);
    const route = nav.routes().at(-1);
    if (attentionScope && attentionScope !== scope) projectsAttention.setViewedSession(attentionScope, null);
    attentionScope = scope;
    projectsAttention.setViewedSession(scope, lifecycle() === 'active' && route?.kind === 'chat' && route.target.kind === 'session' && !route.target.remote ? route.target.id : null);
  });
  cleanup(() => { if (attentionScope) projectsAttention.setViewedSession(attentionScope, null); });
  const stopLinks = host.on("connection.link", (value) => {
    const link = text(record(value).url);
    if (!link) return;
    if (!app.connection() && parseDirectOrPairingScan(link).kind === 'pairing') {
      welcomeController.pairingLink.set(link);
      void redeemFromWelcome(link);
    } else {
      nav.push({ kind: "connect", link });
    }
  });
  cleanup(stopLinks);
  effect(() => {
    const needsConnecting = Boolean(
      ((app as { connectionsReady?: () => boolean }).connectionsReady?.() ?? true)
      && app.connection()
      && !app.online()
      && !((app as { everConnectedForHost?: () => boolean }).everConnectedForHost?.() ?? false)
      && !((app as { authExpired?: () => boolean }).authExpired?.() ?? false),
    );
    if (!needsConnecting) {
      untracked(() => recoveryElapsed.set(false));
      return;
    }
    const timer = setTimeout(() => { recoveryElapsed.set(true); }, RECOVERY_DELAY_MS);
    cleanup(() => clearTimeout(timer));
  });
  effect(() => {
    if (homeSurface().phase === 'connected') {
      untracked(() => {
        welcomeController.resetAll();
        pendingPasswordTarget.set(null);
      });
    }
  });
  cleanup(() => projectChangesSource.set(null));
  effect(() => { epoch(); lifecycle(); projectChangesSource.set(null); });
  let previous: string | undefined;
  effect(() => {
    const selected = app.connection()?.id;
    if (previous && selected !== previous) untracked(() => resourceConnectionClear.clear());
    previous = selected;
  });
  const routes: RouteRenderers<Route, RouteContext, JSX.Element> = {
    root: () => <Home guiApps={guiApps} />,
    connect: route => route.edit ? <ReauthorizeConnection edit={route.edit} /> : <AddConnectionPage route={route} />,
    'connection-editor': route => <ConnectionEditorPage route={route} />,
    project: (route, ctx) => <ProjectDetail project={route.project} initialCreateWorktree={route.createWorktree} {...projectsNavigation} active={ctx.active} />,
    'project-directory': () => <ProjectDirectoryPage onAdded={(project, options) => { if (!options.openDraft) return; nav.replace({ kind: 'new-session', project }); }} />,
    'new-session': (route, ctx) => <NativeNewSessionPage project={route.project} directory={route.directory} deviceChatPreferences={deviceChatPreferences} active={ctx.active} onSelection={(directory, selection, agent) => botCreationContext.update(directory, selection, agent)} onOpenChat={(target, handoff, firstSend) => showChat({ kind: 'chat', target, handoff, firstSend })} />,
    'remote-desktop': (_route, ctx) => <NavPage title="" headerVisible={hasUIKitNavigation()} headerBackTitle="" headerTransparent headerClass="tint-foreground" class="flex-1 bg-background"><NativeRemoteDesktopPage scopeKey={`${epoch()}:${app.connection()?.id ?? ''}`} active={ctx.active} nativeBack={hasUIKitNavigation()} onClose={() => nav.pop()} /></NavPage>,
    'project-search': route => <ProjectsSearchPage commands={projectSearchCommands(route.directory)} projects={app.projects()} focusDirectory={route.directory} active={nav.routes().at(-1) === route} onBack={() => nav.pop()} onOpenProject={project => { nav.pop(); nav.push({ kind: 'new-session', project, directory: project.path }); }} onOpenChat={openChat} onOpenFile={(directory, path) => { void run(async () => { nav.pop(); openResourceFile(path, directory); }); }} />,
    'session-switcher': (route, ctx) => <NativeSessionSwitcherPage currentTarget={route.source} active={ctx.active} onClose={() => nav.pop()}
      onOpenChat={openChat}
      onNewSession={(project, directory) => nav.push({ kind: 'new-session', project, directory })} />,
    chat: route => <Chat route={route} target={route.target} messageID={route.messageID} handoff={route.handoff} />,
    btw: (route, ctx) => <BtwRoutePage route={route} active={ctx.active} />,
    'context-usage': (route, ctx) => <ContextUsageRoute chat={route.chat} target={route.source.target} scope={route.chat.messageScope} current={route.current} active={ctx.active} appearance={nativeAppearance.current()} />,
    task: (route, ctx) => <ScheduledTaskDetail item={route.item} active={ctx.active} onDeleted={() => nav.pop()} onEdit={item => nav.push({ kind: 'task-editor', item })} onOpenSession={openChat} />,
    settings: (route, ctx) => route.route.page === 'assistants'
      ? <AssistantSettings active={ctx.active} onCreate={() => openBotEditor()} onEdit={bot => nav.push({ kind: 'assistant-details', bot })} />
      : <SettingsOperationPage route={route} />,
    'settings-home': (_route, ctx) => <NavPage title={t('settings.view.home.title')} headerBackTitle="" overlayContent class="flex-1 bg-background"><SettingsHome {...settingsCallbacks} showTitle={false} active={ctx.active} /></NavPage>,
    'settings-quota': route => <SettingsQuotaOperationPage route={route} />,
    'setup-tour': route => <SetupTourRoutePage route={route} />,
    'setup-tour-detail': route => <SetupTourDetailRoutePage route={route} />,
    'history-import-tasks': (route, ctx) => <NativeHistoryImportTasksPage controller={route.history} active={ctx.active} />,
    'assistant-details': (route, ctx) => <AssistantDetails bot={route.bot} active={ctx.active} onDone={() => nav.pop()} onOpenTask={item => nav.push({ kind: 'task', item })} historyActions={{ clearLabel: t('assistants.contact.clearHistory'), confirmDescription: t('assistants.contact.clearHistoryConfirm'), clearedLabel: t('assistants.contact.historyCleared') }} />,
    'bot-editor': route => <BotEditor bot={route.bot} defaultContext={route.defaultContext} onDone={() => { if (route.bot && !app.bots().some(bot => bot.id === route.bot?.id)) nav.popToRoot(); else nav.pop(); }} />,
    'task-editor': (route, ctx) => <TaskEditor item={route.item} creationContext={route.creationContext} active={ctx.active} onOpenSession={openChat} syncPendingDescription={t('sessions.scheduledTasks.editor.toast.schedulerSyncPending')}
      onDone={() => {
        if (route.item && !app.tasks().some(item => item.projectId === route.item?.projectId && record(item.task).id === record(route.item?.task).id)) nav.pop(2);
        else nav.pop();
      }} />,
    models: route => <ChatModels target={route.target} onDone={() => nav.pop()} />,
    'contact-attachment-preview': (route, ctx) => <NavPage title={route.file.name} headerBackTitle="" class="flex-1 bg-background"><View class="flex-1 p-4"><ContactAttachmentPreview file={route.file} expectedHost={route.expectedHost} active={ctx.active} onClose={ctx.close} /></View></NavPage>,
    files: (route, ctx) => route.registering
      ? <Files directory={route.directory} path={route.path} registering={route.registering} />
      : <ResourceFilesPage title={t('mobile.menu.files')} directory={route.directory} path={route.path} sessionId={route.sessionId} active={ctx.active} connectionExit={owner => resourceConnectionClear.register(route, owner)} onClose={ctx.close} />,
    'resource-preview': (route, ctx) => <ResourcePreviewPage title={nameOf(route.path)} directory={route.directory} path={route.path} sessionId={route.sessionId} targetLine={route.targetLine} expectedHost={route.expectedHost} active={ctx.active} connectionExit={owner => resourceConnectionClear.register(route, owner)} onClose={ctx.close} onOpen={path => { void run(async () => {
      if (route.expectedHost !== undefined) {
        const absolute = resourcePath(path.startsWith('/') ? path : route.directory + '/' + path);
        if (!resourceWithin(absolute, route.directory)) throw new Error(t('mobile.files.error.readUnavailable'));
        nav.push({ kind: 'resource-preview', directory: route.directory, path: absolute, expectedHost: route.expectedHost, tourOwner: route.tourOwner });
      } else openResourceFile(path, route.directory);
    }); }} />,
    preview: route => <NavPage title={route.title} overlayContent class="flex-1 bg-background"><Scroll class="flex-1" contentClass="p-5" contentStyle={androidNavigationHeaderTopInset() > 0 ? { paddingTop: 20 + androidNavigationHeaderTopInset() } : undefined}><TextView markdown={route.content} styles={nativeCodeTextViewStyles()} selectable class="text-foreground" /></Scroll></NavPage>,
  };
  const renderRoute = createRouteRenderer(nav, routes);
  return (
    <View class="flex-1 bg-background">
      <Each of={app.connection() ? [app.connection()!] : []} key={connection => JSON.stringify([connection.id, connection.url, connection.authorizationID])}>{() => <NativeSetupTourOwners />}</Each>
      <Each of={app.connection() ? [{ hostID: app.connection()!.id, generation: epoch() }] : []} key={scope => JSON.stringify([scope.hostID, scope.generation])}>{scope => <NativeRetentionRoot hostID={scope().hostID} generation={scope().generation} />}</Each>
      <NativeAppearanceSync />
      <NativeDeviceChatPreferences />
      <If when={!!guiApps}><GuiAppsSheet apps={guiApps!} /></If>
      <If when={platform.os === 'android'}><AndroidGuiPreviewSheet /></If>
      <NavStack state={nav} class="flex-1">
        {renderRoute}
      </NavStack>
      <Each of={projectChangesSource() ? [projectChangesSource()!] : []} key={source => source.directory}>{value => {
        const source = value();
        return <NativeChangesSheet source={source} open active={lifecycle() === 'active'} diffLayoutPreference={nativeAppearance.current()?.diffLayoutPreference ?? null} onClose={() => projectChangesSource.set(null)} onOpenPreview={(path, line, directory) => { void run(async () => openResourceFile(path, directory ?? source.directory, line)); }} />;
      }}</Each>
    </View>
  );
}
