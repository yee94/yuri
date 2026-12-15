import type { ProjectEntry } from '@/lib/api/types';
import type { ProjectSortOrder } from '@/lib/projectOrder';
import type { HubProjectLayout } from '@/queries/hubProjectLayout';
import { getInjectedBootOutcome } from '@/lib/desktopBoot';
import type { DraftStarterRef } from '@/lib/draftStarters';
import type { MobileKeyboardMode } from '@/lib/mobileKeyboardMode';
import type { MobileUpdateDecision } from '@/lib/mobile-updates/types';
import { getRuntimeApiBaseUrl, getRuntimeKey } from '@/lib/runtime-switch';
import { isRelayModeActive } from '@/lib/relay/runtime-tunnel';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import type { NativeGuiBridge } from '@/lib/gui-plugins/native-types';
import type { DesktopViewExportBridge } from '@/lib/view-export/types';

export type UpdateInfo = {
  otaDecision?: MobileUpdateDecision;
  available: boolean;
  version?: string;
  currentVersion: string;
  body?: string;
  date?: string;
  releaseUrl?: string;
  downloadUrl?: string;
  nextSuggestedCheckInSec?: number;
  /** True when desktop resources are queued for the next launch. */
  downloaded?: boolean;
  /** True when main is downloading an update. */
  downloading?: boolean;
  /** Latest transferred bytes while `downloading` is true. */
  progress?: UpdateProgress | null;
  // Web-specific fields
  packageManager?: string;
  updateCommand?: string;
  /** The update was found through GitHub Releases and must be installed manually. */
  manualUpdate?: boolean;
  /** Desktop/mobile resource OTA that can be downloaded and applied in-app. */
  inAppApply?: boolean;
  /**
   * The shared OTA service is offering a stable-channel rollback from a newer
   * beta/prerelease bundle. UI should confirm "roll back to stable" before
   * calling the existing download → restart flow.
   */
  isChannelRollback?: boolean;
  /** Set when the update service or instance proxy could not produce a definitive result. */
  error?: string;
};

export type UpdateProgress = {
  downloaded: number;
  total?: number;
};

export type SkillCatalogConfig = {
  id: string;
  label: string;
  source: string;
  subpath?: string;
  gitIdentityId?: string;
};

export type DesktopWindowControlsPosition = 'auto' | 'left' | 'right';
export type DesktopWindowControlsSide = 'left' | 'right';

export type DesktopSettings = {
  themeId?: string;
  useSystemTheme?: boolean;
  themeVariant?: 'light' | 'dark';
  lightThemeId?: string;
  darkThemeId?: string;
  splashBgLight?: string;
  splashFgLight?: string;
  splashBgDark?: string;
  splashFgDark?: string;
  lastDirectory?: string;
  homeDirectory?: string;
  // Optional absolute path to `opencode` binary.
  opencodeBinary?: string;
  desktopLanAccessEnabled?: boolean;
  desktopKeepAwakeEnabled?: boolean;
  desktopMinimizeToTrayEnabled?: boolean;
  desktopUiPassword?: string;
  projects?: ProjectEntry[];
  hasRemoteProjects?: boolean;
  hubProjectLayout?: HubProjectLayout;
  projectSortOrder?: ProjectSortOrder;
  activeProjectId?: string;
  securityScopedBookmarks?: string[];
  pinnedDirectories?: string[];
  showReasoningTraces?: boolean;
  collapsibleThinkingBlocks?: boolean;
  showDeletionDialog?: boolean;
  nativeNotificationsEnabled?: boolean;
  notificationMode?: 'always' | 'hidden-only';
  notifyOnSubtasks?: boolean;

  // Event toggles (which events trigger notifications)
  notifyOnCompletion?: boolean;
  notifyOnError?: boolean;
  notifyOnQuestion?: boolean;
  notifyOnPermission?: boolean;
  notifyOnScheduledTasks?: boolean;
  notifyOnAssistants?: boolean;
  notifyOnGoals?: boolean;

  // Per-event notification templates
  notificationTemplates?: {
    completion: { title: string; message: string };
    error: { title: string; message: string };
    question: { title: string; message: string };
    subtask: { title: string; message: string };
  };

  // Summarization settings
  summarizeLastMessage?: boolean;
  summaryThreshold?: number;
  summaryLength?: number;
  maxLastMessageLength?: number;

  usageAutoRefresh?: boolean;
  usageRefreshIntervalMs?: number;
  usageDisplayMode?: 'usage' | 'remaining';
  usageShowPredValues?: boolean;
  usageDropdownProviders?: string[];
  usageProviderOrder?: string[];
  magpieUsageUrl?: string;
  magpieHiddenProviders?: string[];
  usageSelectedModels?: Record<string, string[]>;  // Map of providerId -> selected model names
  usageCollapsedFamilies?: Record<string, string[]>;  // Map of providerId -> collapsed family IDs (UsagePage)
  usageExpandedFamilies?: Record<string, string[]>;  // Map of providerId -> EXPANDED family IDs (header dropdown - inverted)
  usageModelGroups?: Record<string, {
    customGroups?: Array<{id: string; label: string; models: string[]; order: number}>;
    modelAssignments?: Record<string, string>;  // modelName -> groupId
    renamedGroups?: Record<string, string>;  // groupId -> custom label
  }>;  // Per-provider custom model groups configuration
  autoDeleteEnabled?: boolean;
  autoDeleteAfterDays?: number;
  sessionRetentionAction?: 'archive' | 'delete';
  defaultModel?: string; // format: "provider/model"
  defaultVariant?: string;
  defaultAgent?: string;
  smallModelUseDefault?: boolean;
  sessionTitleRefreshEnabled?: boolean;
  sessionGoalEnabled?: boolean;
  smallModelOverride?: string; // format: "provider/model"
  summaryModelMode?: 'provider' | 'custom';
  summaryProviderID?: string;
  summaryModelID?: string;
  summaryCustomModelID?: string;
  summaryCustomBaseURL?: string;
  summaryCustomAPIToken?: string;
  hasSummaryCustomAPIToken?: boolean;
  summaryCommitPrompt?: string;
  summarySessionTitlePrompt?: string;
  defaultGitIdentityId?: string; // ''/undefined = unset, 'global' or profile id
  openInAppId?: string;
  autoCreateWorktree?: boolean;
  followUpBehavior?: 'steer' | 'queue';
  queueModeEnabled?: boolean;
  gitmojiEnabled?: boolean;
  defaultFileViewerPreview?: boolean;
  zenModel?: string;
  gitProviderId?: string;
  gitModelId?: string;
  pwaAppName?: string;
  sidebarBrandName?: string;
  pwaOrientation?: 'system' | 'portrait' | 'landscape';
  mobileKeyboardMode?: MobileKeyboardMode;
  desktopWindowControlsPosition?: DesktopWindowControlsPosition;
  inputSpellcheckEnabled?: boolean;
  showOpenCodeUpdateNotifications?: boolean;
  openCodeUpdateToastDismissedVersion?: string;
  showToolFileIcons?: boolean;
  codeBlockLineWrap?: boolean;
  showTurnChangedFiles?: boolean;
  showExpandedBashTools?: boolean;
  showSubagentTaskDetails?: boolean;
  timeFormatPreference?: 'auto' | '12h' | '24h';
  weekStartPreference?: 'auto' | 'sunday' | 'monday';
  chatRenderMode?: 'sorted' | 'live';
  sidebarView?: 'tasks' | 'projects';
  messageStreamTransport?: 'auto' | 'ws' | 'sse';
  activityRenderMode?: 'collapsed' | 'summary';
  userMessageRenderingMode?: 'markdown' | 'plain';
  collapsibleUserMessages?: boolean;
  stickyUserHeader?: boolean;
  promptNavigatorEnabled?: boolean;
  wideChatLayoutEnabled?: boolean;
  showSplitAssistantMessageActions?: boolean;
  showAssistantTps?: boolean;
  fontSize?: number;
  terminalFontSize?: number;
  editorFontSize?: number;
  uiFont?: string;
  monoFont?: string;
  padding?: number;
  cornerRadius?: number;
  inputBarOffset?: number;
  shortcutOverrides?: Record<string, string>;

  favoriteModels?: Array<{ providerID: string; modelID: string; variant?: string }>;
  hiddenModels?: Array<{ providerID: string; modelID: string }>;
  collapsedModelProviders?: string[];
  providerOrder?: string[];
  recentModels?: Array<{ providerID: string; modelID: string; variant?: string }>;
  recentAgents?: string[];
  recentEfforts?: Record<string, string[]>;
  diffLayoutPreference?: 'dynamic' | 'inline' | 'side-by-side';
  gitChangesViewMode?: 'flat' | 'tree';
  directoryShowHidden?: boolean;
  filesViewShowGitignored?: boolean;

  // Message limit — controls fetch, trim, and Load More chunk size (default: 200)
  messageLimit?: number;

  // User-added skills catalogs (persisted to ~/.config/yuri/settings.json)
  skillCatalogs?: SkillCatalogConfig[];
  // Opt-in to send anonymous usage reports for update checks (default: false)
  reportUsage?: boolean;

  // Global behavior prompt — synced to ~/.config/opencode/AGENTS.md
  globalBehaviorPrompt?: string;
  responseStyleEnabled?: boolean;
  responseStylePreset?: 'concise' | 'detailed' | 'mentor' | 'pushback' | 'noFiller' | 'matchEnergy' | 'warmPeer' | 'custom';
  responseStyleCustomInstructions?: string;
  dictationEnabled?: boolean;
  sttProvider?: 'local' | 'openai-compatible' | 'volcengine' | `plugin:${string}`;
  sttServerUrl?: string;
  sttModel?: string;
  sttLocalModel?: string;
  sttLanguage?: string;
  // Global draft welcome starters (pinned commands/skills), persisted to settings.json
  draftStarters?: DraftStarterRef[];
  // One-time migration marker: Craft a Goal was offered in the starter row.
  draftStartersCraftGoalAdded?: boolean;
};

export type DesktopMenuShortcutsBridge = {
  claim(combos: string[]): Promise<void>;
  fallback(combo: string): Promise<boolean>;
};

export type DesktopSessionLinkProbeResult =
  | { status: 'found'; directory: string }
  | { status: 'not-found' };

export type DesktopSessionLinksBridge = {
  /** Answer main-process probes; a rejected handler reports "could not check". */
  handleProbe(handler: (sessionId: string) => Promise<DesktopSessionLinkProbeResult>): () => void;
};

type DesktopGitHubStarBridge = {
  check(): Promise<'starred' | 'cli' | 'browser'>;
  star(useCli: boolean): Promise<'starred' | 'opened'>;
};

type SetupTourHandoff = { kind: 'chat'; initialPrompt?: string };
export type SetupTourRemoteHost = { url: string; label: string; redeemUrl?: string };
type DesktopSetupTourBridge = {
  surface: 'workspace';
  open(input: { directory: string | null; runtimeKey: string }): Promise<SetupTourHandoff | null>;
  takeStartupHandoff?(): Promise<SetupTourHandoff | null>;
} | {
  surface: 'guide';
  context(): Promise<{ directory: string | null; runtimeKey: string; firstRun?: boolean }>;
  ready(): Promise<void>;
  finish(handoff?: SetupTourHandoff | { kind: 'unavailable' } | ({ kind: 'remote' } & SetupTourRemoteHost)): Promise<void>;
};

type DesktopBridgeGlobal = {
  isDocumentRestricted?: () => boolean;
  githubStar?: DesktopGitHubStarBridge;
  sessionLinks?: DesktopSessionLinksBridge;
  setupTour?: DesktopSetupTourBridge;
  menuShortcuts?: DesktopMenuShortcutsBridge;
  viewExport?: DesktopViewExportBridge;
  guiPlugins?: NativeGuiBridge;
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  openDialog?: (options: Record<string, unknown>) => Promise<unknown>;
  grantFileAccess?: (path: string) => Promise<unknown>;
  getPathForFile?: (file: File) => string | null;
  openExternal?: (url: string) => Promise<unknown>;
  listen?: (
    event: string,
    handler: (evt: { payload?: unknown }) => void,
  ) => Promise<() => void>;
};

type ElectronRuntimeGlobal = {
  runtime?: string;
  packaged?: boolean;
  macVibrancy?: boolean;
  macVibrancySupported?: boolean;
};

const getElectronRuntime = (): ElectronRuntimeGlobal | null => {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { __YURI_ELECTRON__?: ElectronRuntimeGlobal }).__YURI_ELECTRON__ ?? null;
};

const getDesktopBridge = (): DesktopBridgeGlobal | null => {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { __YURI_DESKTOP__?: DesktopBridgeGlobal }).__YURI_DESKTOP__ ?? null;
};

export const isElectronShell = (): boolean => getElectronRuntime()?.runtime === 'electron';

export const isPackagedElectronShell = (): boolean => {
  return isElectronShell() && getElectronRuntime()?.packaged === true;
};

export const getElectronPathForFile = (file: File): string | null => {
  if (!isElectronShell()) return null;
  const path = getDesktopBridge()?.getPathForFile?.(file);
  return typeof path === 'string' && path.trim() ? path : null;
};

export const getElectronPlatform = (): string | null => {
  if (typeof window === 'undefined') return null;
  const platform = (window as unknown as { __YURI_PLATFORM__?: string }).__YURI_PLATFORM__;
  return typeof platform === 'string' ? platform : null;
};

/** Width of the three in-app window control buttons (3 × w-11). */
export const DESKTOP_WINDOW_CONTROLS_WIDTH_PX = 132;

/** Windows and Linux use frameless windows with in-app minimize/maximize/close controls. */
export const usesFramelessElectronChrome = (): boolean => {
  if (!isElectronShell()) return false;
  const platform = getElectronPlatform();
  return platform === 'win32' || platform === 'linux';
};

export const getDefaultDesktopWindowControlsSide = (platform: string | null = getElectronPlatform()): DesktopWindowControlsSide => {
  if (platform === 'linux') {
    return 'left';
  }
  return 'right';
};

export const resolveDesktopWindowControlsSide = (
  preference: DesktopWindowControlsPosition | undefined,
  platform: string | null = getElectronPlatform(),
): DesktopWindowControlsSide => {
  if (preference === 'left' || preference === 'right') {
    return preference;
  }
  return getDefaultDesktopWindowControlsSide(platform);
};

export const hasDesktopInvoke = (): boolean => {
  return typeof getDesktopBridge()?.invoke === 'function';
};

export const canUseElectronDesktopIPC = (): boolean => isElectronShell() && hasDesktopInvoke();

export const canManageDesktopHosts = (): boolean => hasDesktopInvoke()
  && isDesktopLocalOriginActive() && getDesktopBridge()?.isDocumentRestricted?.() !== true;

export const getDesktopGuiPluginBridge = (): NativeGuiBridge | undefined =>
  isElectronShell() && isDesktopLocalOriginActive() ? getDesktopBridge()?.guiPlugins : undefined;

/** Only used to irrevocably restrict this document before evaluating window-only code. */
export const getDesktopGuiPluginWindowBridge = (): NativeGuiBridge | undefined =>
  isElectronShell() ? getDesktopBridge()?.guiPlugins : undefined;

/** Device-owned export stays available when the app connects to a remote runtime. */
export const getDesktopViewExportBridge = (): DesktopViewExportBridge | undefined =>
  isElectronShell() ? getDesktopBridge()?.viewExport : undefined;

/** Optional installer-owned window capability; absent on other runtimes and old shells. */
export const getDesktopMenuShortcutsBridge = (): DesktopMenuShortcutsBridge | undefined =>
  isElectronShell() ? getDesktopBridge()?.menuShortcuts : undefined;

/** Optional installer-owned window capability; absent on other runtimes and old shells. */
export const getDesktopSessionLinksBridge = (): DesktopSessionLinksBridge | undefined =>
  isElectronShell() ? getDesktopBridge()?.sessionLinks : undefined;

export const getDesktopSetupTourBridge = (): DesktopSetupTourBridge | undefined =>
  isElectronShell() ? getDesktopBridge()?.setupTour : undefined;

export const getDesktopGitHubStarBridge = (): DesktopGitHubStarBridge | undefined => {
  if (!isElectronShell() || !isDesktopLocalOriginActive()) return undefined;
  const bridge = getDesktopBridge();
  return bridge?.isDocumentRestricted?.() === true ? undefined : bridge?.githubStar;
};

export const invokeDesktop = async <T = unknown>(command: string, args?: Record<string, unknown>): Promise<T | null> => {
  const bridge = getDesktopBridge();
  if (typeof bridge?.invoke !== 'function') return null;
  return bridge.invoke(command, args ?? {}) as Promise<T>;
};

type DesktopRemoteDesktopStatus = {
  supported: boolean;
  enabled: boolean;
  screenRecording: string;
  accessibility: boolean;
  helperAvailable: boolean;
  ready: boolean;
};

export const configureDesktopRemoteDesktop = async (
  action: { type: 'status' } | { type: 'enabled'; enabled: boolean } | { type: 'permission'; permission: 'screen' | 'accessibility' },
): Promise<DesktopRemoteDesktopStatus> => {
  if (!canUseElectronDesktopIPC() || !isDesktopLocalOriginActive()) throw new Error('unsupported');
  const command = action.type === 'status' ? 'desktop_remote_desktop_status'
    : action.type === 'enabled' ? 'desktop_remote_desktop_enable' : 'desktop_remote_desktop_permission';
  const result = await invokeDesktop<DesktopRemoteDesktopStatus>(command, { ...action });
  if (!result || typeof result.supported !== 'boolean' || typeof result.enabled !== 'boolean'
    || typeof result.screenRecording !== 'string' || typeof result.accessibility !== 'boolean'
    || typeof result.helperAvailable !== 'boolean' || typeof result.ready !== 'boolean') throw new Error('invalid_desktop_status');
  return result;
};

type LaunchAtLoginStatus = {
  supported: boolean;
  enabled: boolean;
};

type KeepAwakeStatus = {
  supported: boolean;
  enabled: boolean;
  active: boolean;
};

type MinimizeToTrayStatus = {
  supported: boolean;
  enabled: boolean;
};

export const getDesktopLaunchAtLogin = async (): Promise<LaunchAtLoginStatus | null> => {
  if (!canUseElectronDesktopIPC() || !isDesktopLocalOriginActive()) {
    return null;
  }

  try {
    const result = await invokeDesktop<LaunchAtLoginStatus>('desktop_get_launch_at_login');
    if (!result || typeof result.supported !== 'boolean' || typeof result.enabled !== 'boolean') {
      return null;
    }
    return result;
  } catch (error) {
    console.warn('Failed to get launch at login status', error);
    return null;
  }
};

export const setDesktopLaunchAtLogin = async (enabled: boolean): Promise<LaunchAtLoginStatus | null> => {
  if (!canUseElectronDesktopIPC() || !isDesktopLocalOriginActive()) {
    return null;
  }

  try {
    const result = await invokeDesktop<LaunchAtLoginStatus>('desktop_set_launch_at_login', { enabled });
    if (!result || typeof result.supported !== 'boolean' || typeof result.enabled !== 'boolean') {
      return null;
    }
    return result;
  } catch (error) {
    console.warn('Failed to set launch at login status', error);
    return null;
  }
};

export const getDesktopMinimizeToTray = async (): Promise<MinimizeToTrayStatus | null> => {
  if (!canUseElectronDesktopIPC() || !isDesktopLocalOriginActive()) {
    return null;
  }

  try {
    const result = await invokeDesktop<MinimizeToTrayStatus>('desktop_get_minimize_to_tray');
    if (!result || typeof result.supported !== 'boolean' || typeof result.enabled !== 'boolean') {
      return null;
    }
    return result;
  } catch (error) {
    console.warn('Failed to get minimize to tray status', error);
    return null;
  }
};

export const setDesktopMinimizeToTray = async (enabled: boolean): Promise<MinimizeToTrayStatus | null> => {
  if (!canUseElectronDesktopIPC() || !isDesktopLocalOriginActive()) {
    return null;
  }

  try {
    const result = await invokeDesktop<MinimizeToTrayStatus>('desktop_set_minimize_to_tray', { enabled });
    if (!result || typeof result.supported !== 'boolean' || typeof result.enabled !== 'boolean') {
      return null;
    }
    return result;
  } catch (error) {
    console.warn('Failed to set minimize to tray status', error);
    return null;
  }
};

export const getDesktopKeepAwake = async (): Promise<KeepAwakeStatus | null> => {
  if (!canUseElectronDesktopIPC() || !isDesktopLocalOriginActive()) {
    return null;
  }

  try {
    const result = await invokeDesktop<KeepAwakeStatus>('desktop_get_keep_awake');
    if (!result || typeof result.supported !== 'boolean' || typeof result.enabled !== 'boolean' || typeof result.active !== 'boolean') {
      return null;
    }
    return result;
  } catch (error) {
    console.warn('Failed to get keep awake status', error);
    return null;
  }
};

export const setDesktopKeepAwake = async (enabled: boolean): Promise<KeepAwakeStatus | null> => {
  if (!canUseElectronDesktopIPC() || !isDesktopLocalOriginActive()) {
    return null;
  }

  try {
    const result = await invokeDesktop<KeepAwakeStatus>('desktop_set_keep_awake', { enabled });
    if (!result || typeof result.supported !== 'boolean' || typeof result.enabled !== 'boolean' || typeof result.active !== 'boolean') {
      return null;
    }
    return result;
  } catch (error) {
    console.warn('Failed to set keep awake status', error);
    return null;
  }
};

const normalizeOrigin = (raw: string): string | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    try {
      return new URL(trimmed.endsWith('/') ? trimmed : `${trimmed}/`).origin;
    } catch {
      return null;
    }
  }
};

const parseUrl = (raw: string): URL | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed);
  } catch {
    try {
      return new URL(trimmed.endsWith('/') ? trimmed : `${trimmed}/`);
    } catch {
      return null;
    }
  }
};

const normalizeHost = (rawHost: string): string => rawHost.replace(/^\[|\]$/g, '').toLowerCase();

const isLoopbackHost = (host: string): boolean => {
  const normalized = normalizeHost(host);
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
};

export const isDesktopLocalOriginActive = (): boolean => {
  if (typeof window === 'undefined') return false;
  if (!isDesktopShell()) return false;

  // Relay uses the shell's loopback as a virtual API address, not as identity.
  // A saved remote Host must not gain local filesystem/cache behavior from it.
  if (isRelayModeActive()) return false;
  const runtimeKey = getRuntimeKey();
  if (runtimeKey.startsWith('host:')) return false;
  if (runtimeKey === 'local') {
    return true;
  }

  const local = typeof window.__YURI_LOCAL_ORIGIN__ === 'string' ? window.__YURI_LOCAL_ORIGIN__ : '';
  const localUrl = parseUrl(local);
  const runtimeApiUrl = parseUrl(getRuntimeApiBaseUrl());

  if (!runtimeApiUrl && localUrl && getInjectedBootOutcome()?.target === 'local') {
    return true;
  }

  if (localUrl && runtimeApiUrl) {
    if (localUrl.origin === runtimeApiUrl.origin) {
      return true;
    }

    const localPort = localUrl.port || (localUrl.protocol === 'https:' ? '443' : '80');
    const runtimePort = runtimeApiUrl.port || (runtimeApiUrl.protocol === 'https:' ? '443' : '80');

    return (
      localUrl.protocol === runtimeApiUrl.protocol &&
      localPort === runtimePort &&
      isLoopbackHost(localUrl.hostname) &&
      isLoopbackHost(runtimeApiUrl.hostname)
    );
  }

  const currentUrl = parseUrl(window.location.origin);

  if (localUrl && currentUrl) {
    if (localUrl.origin === currentUrl.origin) {
      return true;
    }

    const localPort = localUrl.port || (localUrl.protocol === 'https:' ? '443' : '80');
    const currentPort = currentUrl.port || (currentUrl.protocol === 'https:' ? '443' : '80');

    return (
      localUrl.protocol === currentUrl.protocol &&
      localPort === currentPort &&
      isLoopbackHost(localUrl.hostname) &&
      isLoopbackHost(currentUrl.hostname)
    );
  }

  const localOrigin = normalizeOrigin(local);
  const currentOrigin = normalizeOrigin(window.location.origin) || window.location.origin;
  if (localOrigin && currentOrigin && localOrigin === currentOrigin) {
    return true;
  }

  return Boolean(currentUrl && isLoopbackHost(currentUrl.hostname));
};

export const isDesktopShell = (): boolean => {
  if (typeof window === 'undefined') return false;
  return isElectronShell();
};

export const startDesktopWindowDrag = async (): Promise<boolean> => {
  if (!isDesktopShell()) {
    return false;
  }

  try {
    await invokeDesktop('desktop_start_window_drag');
    return true;
  } catch {
    return false;
  }
};

export const isVSCodeRuntime = (): boolean => {
  const apis = getRegisteredRuntimeAPIs();
  return apis?.runtime?.isVSCode === true;
};

export const isWebRuntime = (): boolean => {
  const apis = getRegisteredRuntimeAPIs();
  const platform = apis?.runtime?.platform;
  if (platform === 'web') {
    return true;
  }
  if (platform === 'desktop' || platform === 'vscode') {
    return false;
  }
  // Default: anything that's not VSCode behaves like web (HTTP UI).
  return !isVSCodeRuntime();
};

export const getDesktopHomeDirectory = async (): Promise<string | null> => {
  if (typeof window !== 'undefined') {
    const embedded = window.__YURI_HOME__;
    if (embedded && embedded.length > 0) {
      return embedded;
    }
  }

  return null;
};

export const requestDirectoryAccess = async (
  directoryPath: string
): Promise<{ success: boolean; path?: string; projectId?: string; error?: string }> => {
  // Desktop shell on local instance: use native folder picker.
  if (hasDesktopInvoke() && isDesktopLocalOriginActive()) {
    try {
      const selected = await getDesktopBridge()?.openDialog?.({
        directory: true,
        multiple: false,
        title: 'Select Working Directory',
      });
      if (!selected || typeof selected !== 'string') {
        return { success: false, error: 'Directory selection cancelled' };
      }
      return { success: true, path: selected };
    } catch (error) {
      console.warn('Failed to request directory access', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  return { success: true, path: directoryPath };
};

const isDesktopFileGrantResult = (
  value: unknown
): value is { path?: unknown; outsideFileGrant?: unknown } => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

export const requestFileAccess = async (
  options?: { filters?: Array<{ name: string; extensions: string[] }>; defaultPath?: string }
): Promise<{ success: boolean; path?: string; outsideFileGrant?: string; error?: string }> => {
  if (hasDesktopInvoke() && isDesktopLocalOriginActive()) {
    try {
      const selected = await getDesktopBridge()?.openDialog?.({
        directory: false,
        multiple: false,
        title: 'Select File',
        returnGrant: true,
        ...(options?.filters ? { filters: options.filters } : {}),
        ...(options?.defaultPath ? { defaultPath: options.defaultPath } : {}),
      });
      if (!selected) {
        return { success: false, error: 'File selection cancelled' };
      }
      if (typeof selected === 'string') {
        return { success: true, path: selected };
      }
      if (!isDesktopFileGrantResult(selected)) {
        return { success: false, error: 'File selection cancelled' };
      }
      const path = typeof selected.path === 'string' ? selected.path : '';
      if (!path) {
        return { success: false, error: 'File selection cancelled' };
      }
      return {
        success: true,
        path,
        outsideFileGrant: typeof selected.outsideFileGrant === 'string' ? selected.outsideFileGrant : undefined,
      };
    } catch (error) {
      console.warn('Failed to request file access', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  return { success: false, error: 'Native file picker not available' };
};

export const requestExistingFileAccess = async (
  path: string
): Promise<{ success: boolean; path?: string; outsideFileGrant?: string; error?: string }> => {
  const targetPath = typeof path === 'string' ? path.trim() : '';
  if (!targetPath) {
    return { success: false, error: 'Path is required' };
  }
  if (!hasDesktopInvoke() || !isDesktopLocalOriginActive()) {
    return { success: false, error: 'Native file access not available' };
  }

  try {
    const selected = await getDesktopBridge()?.grantFileAccess?.(targetPath);
    if (!isDesktopFileGrantResult(selected)) {
      return { success: false, error: 'File access was not granted' };
    }
    const grantedPath = typeof selected.path === 'string' ? selected.path : '';
    const outsideFileGrant = typeof selected.outsideFileGrant === 'string' ? selected.outsideFileGrant : '';
    if (!grantedPath || !outsideFileGrant) {
      return { success: false, error: 'File access was not granted' };
    }
    return { success: true, path: grantedPath, outsideFileGrant };
  } catch (error) {
    console.warn('Failed to request existing file access', error);
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
};

export const startAccessingDirectory = async (
  directoryPath: string
): Promise<{ success: boolean; error?: string }> => {
  void directoryPath;
  return { success: true };
};

export const stopAccessingDirectory = async (
  directoryPath: string
): Promise<{ success: boolean; error?: string }> => {
  void directoryPath;
  return { success: true };
};

export const checkForDesktopUpdates = async (channelOverride?: 'beta' | 'stable' | null): Promise<UpdateInfo | null> => {
  if (!hasDesktopInvoke()) {
    throw new Error('Desktop update checker is unavailable');
  }

  const info = await invokeDesktop<UpdateInfo>('desktop_check_for_updates', { channelOverride });
  if (!info) {
    throw new Error('Desktop update checker returned no result');
  }
  return info;
};

export const notifyDesktopOtaReady = async (version: string): Promise<void> => {
  if (hasDesktopInvoke()) await invokeDesktop('desktop_ota_ready', { version });
};

export const getDesktopAppVersion = (): Promise<string | null> => invokeDesktop<string>('desktop_get_app_version');

/** Subscribe to main-process update progress (manual or idle auto-download). */
export const listenDesktopUpdateProgress = async (
  onProgress: (event: { event?: string; data?: Record<string, unknown> }) => void,
): Promise<null | (() => void | Promise<void>)> => {
  const bridge = getDesktopBridge();
  if (typeof bridge?.listen !== 'function') return null;

  return bridge.listen('yuri:update-progress', (evt) => {
    const payload = evt?.payload;
    if (!payload || typeof payload !== 'object') return;
    const data = payload as { event?: unknown; data?: unknown };
    onProgress({
      event: typeof data.event === 'string' ? data.event : undefined,
      data: data.data && typeof data.data === 'object' ? (data.data as Record<string, unknown>) : undefined,
    });
  });
};

/** Fired when an idle/manual download finishes and restart-to-update is ready. */
export const listenDesktopUpdateReady = async (
  onReady: (payload: { version?: string | null; downloaded?: boolean }) => void,
): Promise<null | (() => void | Promise<void>)> => {
  const bridge = getDesktopBridge();
  if (typeof bridge?.listen !== 'function') return null;

  return bridge.listen('yuri:update-ready', (evt) => {
    const payload = evt?.payload;
    if (!payload || typeof payload !== 'object') return;
    const data = payload as { version?: unknown; downloaded?: unknown };
    onReady({
      version: typeof data.version === 'string' ? data.version : null,
      downloaded: data.downloaded === true,
    });
  });
};

export const downloadDesktopUpdate = async (
  onProgress?: (progress: UpdateProgress) => void
): Promise<boolean> => {
  if (!hasDesktopInvoke()) {
    return false;
  }

  const bridge = getDesktopBridge();
  let unlisten: null | (() => void | Promise<void>) = null;
  let downloaded = 0;
  let total: number | undefined;

  try {
    if (typeof onProgress === 'function' && bridge?.listen) {
      unlisten = await bridge.listen('yuri:update-progress', (evt) => {
        const payload = evt?.payload;
        if (!payload || typeof payload !== 'object') return;
        const data = payload as { event?: unknown; data?: unknown };
        const eventName = typeof data.event === 'string' ? data.event : null;
        const eventData = data.data && typeof data.data === 'object' ? (data.data as Record<string, unknown>) : null;

        if (eventName === 'Started') {
          downloaded = 0;
          total = typeof eventData?.contentLength === 'number' ? (eventData.contentLength as number) : undefined;
          onProgress({ downloaded, total });
          return;
        }

        if (eventName === 'Progress') {
          const d = eventData?.downloaded;
          const t = eventData?.total;
          if (typeof d === 'number') downloaded = d;
          if (typeof t === 'number') total = t;
          onProgress({ downloaded, total });
          return;
        }

        if (eventName === 'Finished') {
          onProgress({ downloaded, total });
        }
      });
    }

    await invokeDesktop('desktop_download_and_install_update');
    return true;
  } catch (error) {
    // Propagate actionable updater capability / install errors to the UI store.
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    if (unlisten) {
      try {
        const result = unlisten();
        if (result instanceof Promise) {
          await result;
        }
      } catch {
        // ignored
      }
    }
  }
};

export const restartToApplyUpdate = async (): Promise<boolean> => {
  if (!hasDesktopInvoke()) {
    return false;
  }

  return restartDesktopApp({ applyUpdate: true });
};

export const restartDesktopApp = async ({ applyUpdate = false }: { applyUpdate?: boolean } = {}): Promise<boolean> => {
  if (!hasDesktopInvoke()) {
    return false;
  }

  try {
    await invokeDesktop('desktop_restart', applyUpdate ? { applyUpdate: true } : undefined);
    return true;
  } catch (error) {
    console.warn('Failed to restart desktop app', error);
    return false;
  }
};

export const getDesktopLanAddress = async (): Promise<string | null> => {
  if (!hasDesktopInvoke() || !isDesktopLocalOriginActive()) {
    return null;
  }

  try {
    const result = await invokeDesktop<string>('desktop_get_lan_address');
    return typeof result === 'string' && result.trim().length > 0 ? result.trim() : null;
  } catch (error) {
    console.warn('Failed to get desktop LAN address', error);
    return null;
  }
};

/**
 * True when the window's active server runs on this machine, including when the
 * desktop reaches its own server through a LAN address. Authority is the main process.
 */
export const isDesktopLocalMachineRuntime = async (): Promise<boolean> => {
  if (!hasDesktopInvoke()) return false;
  if (isDesktopLocalOriginActive()) return true;
  try {
    return await invokeDesktop<boolean>('desktop_runtime_is_local_machine') === true;
  } catch {
    return false;
  }
};

export const openDesktopPath = async (path: string, app?: string | null): Promise<boolean> => {
  if (!await isDesktopLocalMachineRuntime()) {
    return false;
  }

  const trimmed = path?.trim();
  if (!trimmed) {
    return false;
  }

  try {
    await invokeDesktop('desktop_open_path', {
      path: trimmed,
      app: typeof app === 'string' && app.trim().length > 0 ? app.trim() : undefined,
    });
    return true;
  } catch (error) {
    console.warn('Failed to open path', error);
    return false;
  }
};

export const isDesktopBinaryPath = async (path: string): Promise<boolean | null> => {
  if (!hasDesktopInvoke() || !isDesktopLocalOriginActive()) {
    return null;
  }

  const trimmed = path?.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const result = await invokeDesktop<unknown>('desktop_is_binary_path', { path: trimmed });
    return typeof result === 'boolean' ? result : null;
  } catch {
    return null;
  }
};

export const isDesktopDirectoryPath = async (path: string): Promise<boolean> => {
  if (!hasDesktopInvoke() || !isDesktopLocalOriginActive() || !path.trim()) return false;
  try {
    return await invokeDesktop<boolean>('desktop_is_directory_path', { path: path.trim() }) === true;
  } catch {
    return false;
  }
};

export const revealDesktopPath = async (path: string): Promise<boolean> => {
  if (!hasDesktopInvoke() || !isDesktopLocalOriginActive()) {
    return false;
  }

  const trimmed = path?.trim();
  if (!trimmed) {
    return false;
  }

  try {
    await invokeDesktop('desktop_reveal_path', {
      path: trimmed,
    });
    return true;
  } catch {
    return openDesktopPath(trimmed);
  }
};

export const saveDesktopMarkdownFile = async (
  defaultFileName: string,
  content: string,
): Promise<string | null> => {
  if (!hasDesktopInvoke() || !isDesktopLocalOriginActive()) {
    return null;
  }

  const trimmedFileName = defaultFileName?.trim();
  if (!trimmedFileName) {
    return null;
  }

  try {
    const result = await invokeDesktop<string>('desktop_save_markdown_file', {
      defaultFileName: trimmedFileName,
      content,
    });
    return typeof result === 'string' && result.trim().length > 0 ? result : null;
  } catch (error) {
    console.warn('Failed to save markdown file', error);
    return null;
  }
};

export const openDesktopProjectInApp = async (
  projectPath: string,
  appId: string,
  appName: string,
  sshHostId?: string,
): Promise<boolean> => {
  if (!hasDesktopInvoke() || (!sshHostId && !isDesktopLocalOriginActive())) {
    return false;
  }

  if (sshHostId) {
    if (getRuntimeKey() !== `host:${sshHostId}`) return false;
    await invokeDesktop('desktop_open_ssh_in_app', { projectPath, appId, hostId: sshHostId });
    return true;
  }

  const trimmedProjectPath = projectPath?.trim();
  const trimmedAppId = appId?.trim();
  const trimmedAppName = appName?.trim();

  if (!trimmedProjectPath || !trimmedAppId || !trimmedAppName) {
    return false;
  }

  try {
    await invokeDesktop('desktop_open_in_app', {
      projectPath: trimmedProjectPath,
      appId: trimmedAppId,
      appName: trimmedAppName,
    });
    return true;
  } catch (error) {
    console.warn('Failed to open project in app', error);
    return false;
  }
};

export const openDesktopFileInApp = async (
  filePath: string,
  appId: string,
  appName: string,
): Promise<boolean> => {
  if (!hasDesktopInvoke() || !isDesktopLocalOriginActive()) {
    return false;
  }

  const trimmedFilePath = filePath?.trim();
  const trimmedAppId = appId?.trim();
  const trimmedAppName = appName?.trim();

  if (!trimmedFilePath || !trimmedAppId || !trimmedAppName) {
    return false;
  }

  try {
    await invokeDesktop('desktop_open_file_in_app', {
      filePath: trimmedFilePath,
      appId: trimmedAppId,
      appName: trimmedAppName,
    });
    return true;
  } catch (error) {
    console.warn('Failed to open file in app', error);
    return false;
  }
};

export type InstalledDesktopAppInfo = {
  name: string;
  appName?: string;
  label?: string;
  iconDataUrl?: string | null;
};

export type FetchDesktopInstalledAppsResult = {
  apps: InstalledDesktopAppInfo[];
  success: boolean;
  hasCache: boolean;
  isCacheStale: boolean;
};

export const fetchDesktopInstalledApps = async (
  apps: string[],
  force?: boolean
): Promise<FetchDesktopInstalledAppsResult> => {
  if (!hasDesktopInvoke()) {
    return { apps: [], success: false, hasCache: false, isCacheStale: false };
  }

  // Linux desktop does not resolve installed GUI apps; skip the IPC round-trip.
  if (getElectronPlatform() === 'linux') {
    return { apps: [], success: true, hasCache: false, isCacheStale: false };
  }

  const candidate = Array.isArray(apps) ? apps.filter((value) => typeof value === 'string') : [];
  if (candidate.length === 0) {
    return { apps: [], success: true, hasCache: false, isCacheStale: false };
  }

  try {
    const result = await invokeDesktop<unknown>('desktop_get_installed_apps', {
      apps: candidate,
      force: force === true ? true : undefined,
    });
    if (!result || typeof result !== 'object') {
      return { apps: [], success: false, hasCache: false, isCacheStale: false };
    }
    const payload = result as { apps?: unknown; hasCache?: unknown; isCacheStale?: unknown; supported?: unknown };
    if (payload.supported === false) {
      return { apps: [], success: true, hasCache: false, isCacheStale: false };
    }
    if (!Array.isArray(payload.apps)) {
      return { apps: [], success: false, hasCache: false, isCacheStale: false };
    }
    const installedApps = payload.apps
      .filter((entry) => entry && typeof entry === 'object')
      .map((entry) => {
        const record = entry as { name?: unknown; appName?: unknown; label?: unknown; iconDataUrl?: unknown };
        return {
          name: typeof record.name === 'string' ? record.name : '',
          appName: typeof record.appName === 'string' ? record.appName : undefined,
          label: typeof record.label === 'string' ? record.label : undefined,
          iconDataUrl: typeof record.iconDataUrl === 'string' ? record.iconDataUrl : null,
        };
      })
      .filter((entry) => entry.name.length > 0);
    return {
      apps: installedApps,
      success: true,
      hasCache: payload.hasCache === true,
      isCacheStale: payload.isCacheStale === true,
    };
  } catch (error) {
    console.warn('Failed to fetch installed apps', error);
    return { apps: [], success: false, hasCache: false, isCacheStale: false };
  }
};
