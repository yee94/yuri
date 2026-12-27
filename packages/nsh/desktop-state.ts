import { shake } from 'radashi';
import * as nshModule from 'nsh';
import { batch, Storage, untracked, type Context, type JSX, type Signal } from 'nsh';
import { createKeySet, createStore, type StoreUpdater } from './kit/store';
import { iconSpriteData } from '../ui/src/components/icon/sprite';
import { guiPreferencesKey } from '../ui/src/lib/gui-plugins/preferences';
import { nativeGuiRuntimeKey } from './gui-plugin-native-context';
import {
  readGuiBranding,
  readGuiChromeDecorations,
  type GuiChromeDecoration,
  type GuiWireBranding,
} from '../ui/src/lib/gui-plugins/chrome-decorations';
import { isValidTheme } from '../ui/src/contexts/theme-validation';
import type { Theme } from '../ui/src/types/theme';
import {
  readGuiAppCatalog,
  readGuiPluginCommandShortcuts,
  readGuiPreviewActions,
  type GuiApp,
  type GuiPluginCommandShortcut,
  type GuiPreviewActionWire,
  type GuiWorkStatusWireInput,
} from './gui-plugin-preview';
import {
  validateGuiPluginWireRequest,
  type GuiPluginWireRequest,
} from './gui-plugin-transport';
import { record, type Attachment, type ChatTarget, type Project, type RemoteProjectDraftTarget, type Row, type Session } from './model';
import type { ChangesSource } from './chat-changes-model';
import type { RemoteRuntimeTarget } from './runtime';
import { runtimeScopeFrom, sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import type { SettingsRoute } from './settings';
import { normalizeSettingsPage } from './settings-entries';
import type { UsageInsightsSegment } from './usage-insights-core';
import { desktopConfigureDisclosureLayout, type DesktopToastAction, type DesktopToastMessage } from './desktop-motion';
import { pushCodeNavEntry, type DesktopCodeNavEntry } from './desktop-code-navigation';
import type { DesktopLastDraftTarget } from './desktop-draft-target';
import { DESKTOP_GEOMETRY } from './desktop-theme';
import { DESKTOP_CHAT_COLUMN_MAX_WIDTH, DESKTOP_WORK_STATUS_RESERVE } from './desktop-chat-layout';

export type DesktopMainTab = 'chat' | 'assistant' | 'schedule' | 'usage' | 'plugin';
export type DesktopSidebarView = 'tasks' | 'projects';
export type DesktopRightSidebarTab = 'files' | 'git';

export type DesktopFirstSendHandoff = Readonly<{
  messageID: string;
  text: string;
  files: readonly Attachment[];
  quotes: readonly string[];
  createdAt: number;
  model?: { providerID: string; id: string; variant?: string };
  agent?: string;
  isCommand?: boolean;
  workspaceId?: string;
  workspaceContext?: string;
}>;

const pendingFirstSendHandoffs = new Map<string, DesktopFirstSendHandoff>();

function desktopFirstSendKey(windowId: string, target: Pick<ChatTarget, 'kind' | 'id' | 'directory'>): string {
  return `${windowId}::${target.kind}:${target.id}:${target.directory}`;
}

export function consumeDesktopFirstSendHandoff(target: Pick<ChatTarget, 'kind' | 'id' | 'directory'>): DesktopFirstSendHandoff | null {
  const win = resolveDesktopWindowState();
  const key = desktopFirstSendKey(win.windowId, target);
  const handoff = pendingFirstSendHandoffs.get(key) ?? null;
  if (handoff) pendingFirstSendHandoffs.delete(key);
  return handoff;
}

export type DesktopContextUsage = Readonly<{
  totalTokens: number;
  contextLimit: number;
  outputLimit: number;
  percentage: number;
  pending: boolean;
}>;

export type DesktopDiffScope = 'working' | 'staged' | 'turn';

export type DesktopDiffContextTab = {
  id: string;
  kind: 'diff';
  title: string;
  directory: string;
  mode?: 'diff' | 'file-diff';
  scope?: DesktopDiffScope;
  path?: string;
  staged?: boolean;
  targetLine?: number;
  turnSource?: Extract<ChangesSource, { kind: 'turn' }>;
  sessionID?: string;
  remote?: RemoteRuntimeTarget;
  navigationKey?: number;
};

export type DesktopFileContextTab = {
  id: string;
  kind: 'file';
  title: string;
  directory: string;
  path: string;
  remote?: RemoteRuntimeTarget;
  targetLine?: number;
  targetColumn?: number;
  navigationKey?: number;
};

export type DesktopBrowserContextTab = {
  id: string;
  kind: 'browser';
  title: string;
  directory: string;
  url?: string;
  remote?: RemoteRuntimeTarget;
  navigationNonce?: number;
};

export type DesktopContextTab =
  | DesktopFileContextTab
  | DesktopDiffContextTab
  | { id: string; kind: 'context'; title: string; sessionId: string; directory: string }
  | DesktopBrowserContextTab
  | { id: string; kind: 'btw'; title: string; sessionId: string; directory: string; remote?: RemoteRuntimeTarget }
  | { id: string; kind: 'chat'; title: string; target: ChatTarget };

export type DesktopServicesTab = 'instance' | 'usage' | 'mcp';

const STORAGE_KEY = 'yuri.nsh.desktop.layout.v1';
const LAST_DRAFT_TARGET_STORAGE_KEY = 'yuri.nsh.desktop.lastDraftTarget.v1';
export const DESKTOP_WINDOW_SESSION_STORAGE_KEY = 'yuri.nsh.desktop.windowSession.v1';
const MAIN_WINDOW_ID = 'main';

export const DESKTOP_ZOOM_MIN = 0.5;
export const DESKTOP_ZOOM_MAX = 3;
export const DESKTOP_ZOOM_STEP = 0.1;
export const DESKTOP_ZOOM_DEFAULT = 1;

export function clampDesktopZoomFactor(factor: number): number {
  if (!Number.isFinite(factor)) return DESKTOP_ZOOM_DEFAULT;
  return Math.min(
    DESKTOP_ZOOM_MAX,
    Math.max(DESKTOP_ZOOM_MIN, Math.round(factor * 100) / 100),
  );
}

type DesktopTurnSource = Extract<ChangesSource, { kind: 'turn' }>;

type PersistedDesktopSessionWorkspace = {
  contextPanelOpen: boolean;
  contextPanelWidth?: number;
  contextTabs?: DesktopContextTab[];
  activeContextTabId?: string | null;
  rightSidebarOpen: boolean;
  rightSidebarTab: DesktopRightSidebarTab;
  bottomTerminalOpen: boolean;
  touchedAt?: number;
};

type PersistedDesktopLayout = {
  sidebarOpen?: boolean;
  sidebarWidth?: number;
  sidebarView?: DesktopSidebarView;
  contextPanelOpen?: boolean;
  contextPanelWidth?: number;
  contextTabs?: DesktopContextTab[];
  activeContextTabId?: string | null;
  contextTabsConnectionId?: string | null;
  sessionWorkspaces?: Record<string, PersistedDesktopSessionWorkspace>;
  rightSidebarOpen?: boolean;
  rightSidebarTab?: DesktopRightSidebarTab;
  rightSidebarWidth?: number;
  bottomTerminalOpen?: boolean;
  bottomTerminalHeight?: number;
  workStatusPanelEnabled?: boolean;
  promptNavigatorEnabled?: boolean;
  collapsedProjects?: string[];
  zoomFactor?: number;
};

const PERSISTED_CONTEXT_TABS_MAX = 12;
const PERSISTED_SESSION_WORKSPACES_MAX = 20;
const PERSISTED_TURN_FILES_MAX = 200;

function sanitizePersistedTurnSource(raw: unknown): DesktopTurnSource | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = record(raw);
  if (r.kind !== 'turn') return undefined;
  const directory = typeof r.directory === 'string' && r.directory.trim() ? r.directory : '';
  const sessionID = typeof r.sessionID === 'string' && r.sessionID.trim() ? r.sessionID.trim() : '';
  const messageID = typeof r.messageID === 'string' && r.messageID.trim() ? r.messageID.trim() : '';
  if (!directory || !sessionID || !messageID) return undefined;
  const rawFiles = Array.isArray(r.files) ? r.files : [];
  const files: DesktopTurnSource['files'] = [];
  for (const item of rawFiles) {
    if (files.length >= PERSISTED_TURN_FILES_MAX) break;
    const f = record(item);
    const path = typeof f.path === 'string' && f.path.trim() ? f.path : '';
    if (!path) continue;
    const status =
      f.status === 'added' || f.status === 'deleted' || f.status === 'modified' || f.status === 'renamed'
        ? f.status
        : undefined;
    files.push(shake({
      path,
      ...(typeof f.repoDirectory === 'string' && f.repoDirectory ? { repoDirectory: f.repoDirectory } : {}),
      ...(typeof f.repoRelativePath === 'string' && f.repoRelativePath ? { repoRelativePath: f.repoRelativePath } : {}),
      status: status || undefined,
      ...(typeof f.additions === 'number' && Number.isFinite(f.additions) ? { additions: f.additions } : {}),
      ...(typeof f.deletions === 'number' && Number.isFinite(f.deletions) ? { deletions: f.deletions } : {}),
    }));
  }
  const path = typeof r.path === 'string' && r.path.trim() ? r.path : undefined;
  const targetLine =
    typeof r.targetLine === 'number' && Number.isFinite(r.targetLine) && r.targetLine >= 0
      ? Math.floor(r.targetLine)
      : undefined;
  const revision =
    typeof r.revision === 'string' || (typeof r.revision === 'number' && Number.isFinite(r.revision))
      ? r.revision
      : undefined;
  const remote = sanitizeRemoteTarget(r.remote);
  return shake({
    kind: 'turn',
    directory,
    sessionID,
    messageID,
    files,
    path,
    targetLine,
    revision,
    remote: remote || undefined,
  });
}

function sanitizePersistedContextTab(raw: unknown): DesktopContextTab | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = record(raw);
  const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : '';
  const kind = r.kind;
  if (!id || typeof kind !== 'string') return null;
  // BTW conversations live in memory only (aligned with Electron useUIStore partialize).
  if (kind === 'btw') return null;

  if (kind === 'file') {
    const remote = sanitizeRemoteTarget(r.remote);
    if (r.remote != null && !remote) return null;
    const path = typeof r.path === 'string' && r.path.trim() ? r.path : '';
    if (!path) return null;
    const directory = typeof r.directory === 'string' ? r.directory : '';
    const title = typeof r.title === 'string' && r.title.trim() ? r.title : fileBaseTitle(path) || path;
    const targetLine =
      typeof r.targetLine === 'number' && Number.isFinite(r.targetLine) && r.targetLine >= 0
        ? Math.floor(r.targetLine)
        : undefined;
    const targetColumn =
      targetLine !== undefined &&
      typeof r.targetColumn === 'number' &&
      Number.isFinite(r.targetColumn) &&
      r.targetColumn >= 0
        ? Math.floor(r.targetColumn)
        : undefined;
    return shake({
      id,
      kind: 'file',
      title,
      directory,
      path,
      remote,
      targetLine,
      targetColumn,
    });
  }

  if (kind === 'diff') {
    const directory = typeof r.directory === 'string' && r.directory.trim() ? r.directory : '';
    if (!directory) return null;
    const mode = r.mode === 'diff' || r.mode === 'file-diff' ? r.mode : undefined;
    const scope = r.scope === 'working' || r.scope === 'staged' || r.scope === 'turn' ? r.scope : undefined;
    const path = typeof r.path === 'string' && r.path.trim() ? r.path : undefined;
    if (mode === 'file-diff' && !path) return null;
    const title =
      typeof r.title === 'string' && r.title.trim()
        ? r.title
        : path
          ? diffBasename(path) || path
          : diffBasename(directory) || directory;
    const staged = typeof r.staged === 'boolean' ? r.staged : undefined;
    const targetLine =
      typeof r.targetLine === 'number' && Number.isFinite(r.targetLine) && r.targetLine >= 0
        ? Math.floor(r.targetLine)
        : undefined;
    const turnSource = sanitizePersistedTurnSource(r.turnSource);
    const sessionID = typeof r.sessionID === 'string' && r.sessionID.trim() ? r.sessionID.trim() : undefined;
    const remote = sanitizeRemoteTarget(r.remote);
    return shake<DesktopDiffContextTab>({
      id,
      kind: 'diff',
      title,
      directory,
      mode,
      scope,
      path,
      staged,
      targetLine,
      turnSource: turnSource || undefined,
      sessionID,
      remote: remote || undefined,
    });
  }

  if (kind === 'context') {
    const sessionId = typeof r.sessionId === 'string' && r.sessionId.trim() ? r.sessionId.trim() : '';
    if (!sessionId) return null;
    const directory = typeof r.directory === 'string' ? r.directory : '';
    const title = typeof r.title === 'string' && r.title.trim() ? r.title : sessionId;
    return { id, kind: 'context', title, sessionId, directory };
  }

  if (kind === 'browser') {
    const directory = typeof r.directory === 'string' ? r.directory : '';
    const title = typeof r.title === 'string' && r.title.trim() ? r.title : 'Browser';
    const url = typeof r.url === 'string' && r.url.trim() ? r.url.trim() : undefined;
    const remote = sanitizeRemoteTarget(r.remote);
    return shake({ id, kind: 'browser', title, directory, url, remote: remote || undefined });
  }

  if (kind === 'chat') {
    const target = sanitizePersistedChat(r.target);
    if (!target || target.kind !== 'session') return null;
    const chatTarget: ChatTarget = {
      kind: 'session',
      id: target.id,
      title: target.title,
      directory: target.directory,
      ...(target.remote ? { remote: target.remote } : {}),
    };
    const title = typeof r.title === 'string' && r.title.trim() ? r.title : target.title || target.id;
    return { id, kind: 'chat', title, target: chatTarget };
  }

  return null;
}

function sanitizePersistedContextTabs(raw: unknown): DesktopContextTab[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const tabs: DesktopContextTab[] = [];
  for (const item of raw) {
    const parsed = sanitizePersistedContextTab(item);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    tabs.push(parsed);
  }
  return tabs.length > PERSISTED_CONTEXT_TABS_MAX
    ? tabs.slice(tabs.length - PERSISTED_CONTEXT_TABS_MAX)
    : tabs;
}

function resolvePersistedActiveContextTabId(
  tabs: readonly DesktopContextTab[],
  rawId: unknown,
): string | null {
  if (tabs.length === 0) return null;
  if (typeof rawId === 'string' && tabs.some(tab => tab.id === rawId)) return rawId;
  return tabs.at(-1)?.id ?? null;
}

function serializeSessionWorkspaceSnapshots(
  snapshots: ReadonlyMap<string, DesktopSessionWorkspaceSnapshot>,
): Record<string, PersistedDesktopSessionWorkspace> | undefined {
  if (snapshots.size === 0) return undefined;
  const sorted = [...snapshots.entries()].sort((a, b) => b[1].touchedAt - a[1].touchedAt);
  const result: Record<string, PersistedDesktopSessionWorkspace> = {};
  let count = 0;
  for (const [scopeKey, snap] of sorted) {
    if (count >= PERSISTED_SESSION_WORKSPACES_MAX) break;
    const tabs = sanitizePersistedContextTabs(snap.contextTabs);
    const activeTabId = resolvePersistedActiveContextTabId(tabs, snap.activeContextTabId);
    const contextPanelOpen = snap.contextPanelOpen && (tabs.length > 0 || snap.rightSidebarOpen);
    if (!contextPanelOpen && tabs.length === 0 && !snap.rightSidebarOpen && !snap.bottomTerminalOpen) {
      continue;
    }
    result[scopeKey] = {
      contextPanelOpen,
      contextPanelWidth: snap.contextPanelWidth,
      contextTabs: tabs,
      activeContextTabId: activeTabId,
      rightSidebarOpen: snap.rightSidebarOpen,
      rightSidebarTab: snap.rightSidebarTab,
      bottomTerminalOpen: snap.bottomTerminalOpen,
      touchedAt: snap.touchedAt,
    };
    count++;
  }
  return count > 0 ? result : undefined;
}

function hydrateSessionWorkspaceSnapshots(
  raw: unknown,
  fallbackWidth: number,
): Array<[string, DesktopSessionWorkspaceSnapshot]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const entries: Array<[string, DesktopSessionWorkspaceSnapshot]> = [];
  for (const [scopeKey, value] of Object.entries(record(raw))) {
    const key = scopeKey.trim();
    if (!key || !value || typeof value !== 'object') continue;
    const row = record(value);
    const tabs = sanitizePersistedContextTabs(row.contextTabs);
    const activeTabId = resolvePersistedActiveContextTabId(tabs, row.activeContextTabId);
    const rightSidebarOpen = row.rightSidebarOpen === true;
    const rightSidebarTab: DesktopRightSidebarTab = row.rightSidebarTab === 'git' ? 'git' : 'files';
    const contextPanelOpen = row.contextPanelOpen === true && (tabs.length > 0 || rightSidebarOpen);
    const contextPanelWidth =
      typeof row.contextPanelWidth === 'number'
        ? clamp(row.contextPanelWidth, DESKTOP_GEOMETRY.contextPanelMinWidth, DESKTOP_GEOMETRY.contextPanelMaxWidth)
        : fallbackWidth;
    const bottomTerminalOpen = row.bottomTerminalOpen === true;
    const touchedAt =
      typeof row.touchedAt === 'number' && Number.isFinite(row.touchedAt) ? row.touchedAt : 0;
    entries.push([
      key,
      {
        contextPanelOpen,
        contextPanelExpanded: false,
        contextPanelWidth,
        contextTabs: tabs,
        activeContextTabId: activeTabId,
        rightSidebarOpen,
        rightSidebarTab,
        latestTurnChanges: null,
        bottomTerminalOpen,
        bottomTerminalExpanded: false,
        touchedAt,
      },
    ]);
  }
  entries.sort((a, b) => b[1].touchedAt - a[1].touchedAt);
  return entries.slice(0, PERSISTED_SESSION_WORKSPACES_MAX);
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

type SignalStore<T extends Record<string, unknown>> = { [K in keyof T]: Signal<T[K]> };

function createModuleTimeout() {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (handle !== undefined) {
      clearTimeout(handle);
      handle = undefined;
    }
  };
  const schedule = (fn: () => void, delayMs: number) => {
    clear();
    handle = setTimeout(() => {
      handle = undefined;
      fn();
    }, Math.max(0, delayMs));
  };
  return { schedule, clear };
}

function createModuleDebounce(fn: () => void, waitMs: number) {
  const timer = createModuleTimeout();
  return { run: () => timer.schedule(fn, waitMs), cancel: timer.clear };
}

function syncKeySet(target: ReturnType<typeof createKeySet<string>>, next: Iterable<string>) {
  const desired = new Set(next);
  batch(() => {
    for (const prev of untracked(target.values)) {
      if (!desired.has(prev)) target.delete(prev);
    }
    for (const key of desired) target.add(key);
  });
}

function createMirroredKeySet(rawSignal: Signal<Set<string>>) {
  const inner = createKeySet<string>();
  const mirrorToSignal = () => rawSignal.set(new Set(untracked(inner.values)));
  const keySet = {
    has: inner.has,
    peekHas: inner.peekHas,
    values: inner.values,
    size: inner.size,
    add(key: string) {
      if (inner.peekHas(key)) return;
      batch(() => { inner.add(key); mirrorToSignal(); });
    },
    delete(key: string) {
      if (!inner.peekHas(key)) return;
      batch(() => { inner.delete(key); mirrorToSignal(); });
    },
    toggle(key: string) {
      let next = false;
      batch(() => { next = inner.toggle(key); mirrorToSignal(); });
      return next;
    },
    clear() {
      if (untracked(inner.values).length === 0) return;
      batch(() => { inner.clear(); mirrorToSignal(); });
    },
  };
  const setFromExternal = (next: Set<string>) => {
    batch(() => {
      syncKeySet(inner, next);
      rawSignal.set(new Set(next));
    });
  };
  const bridged = (() => rawSignal()) as Signal<Set<string>>;
  bridged.set = setFromExternal;
  bridged.update = fn => setFromExternal(fn(untracked(rawSignal)));
  return { keySet, signal: bridged, syncFromExternal: (next: Set<string>) => syncKeySet(inner, next) };
}

function createDefaultDesktopStateFields(inherited?: PersistedDesktopLayout) {
  return {
    // Primary navigation (Electron MainLayout)
    activeMainTab: 'chat' as DesktopMainTab,
    activeChat: null as ChatTarget | null,
    navPreviewChat: null as ChatTarget | null,
    newSessionDraftOpen: true,
    draftProject: null as Project | null,
    draftRemoteProject: null as RemoteProjectDraftTarget | null,
    draftDirectory: '',
    draftDirectoryExplicit: false,
    draftSourceSessionId: null as string | null,
    draftInitialPrompt: '',
    pendingPairingLink: '',
    deepLinkReady: false,
    lastSessionDirectory: '',
    lastDraftTarget: null as DesktopLastDraftTarget | null,
    activeProjectId: null as string | null,

    // Left sidebar
    sidebarOpen: inherited?.sidebarOpen ?? true,
    sidebarWidth: inherited?.sidebarWidth ?? (DESKTOP_GEOMETRY.sidebarDefaultWidth as number),
    sidebarView: inherited?.sidebarView ?? ('projects' as DesktopSidebarView),
    sidebarSearchOpen: false,
    sidebarSearchQuery: '',
    sidebarFocusRevision: 0,
    sidebarFocusProjectId: null as string | null,
    remoteCatalogSyncRevision: 0,
    collapsedProjects: new Set<string>(),
    settledShelfOpen: false,

    // Right workbench (ContextPanel + inner RightSidebar)
    contextPanelOpen: false,
    contextPanelExpanded: false,
    contextPanelWidth: inherited?.contextPanelWidth ?? (DESKTOP_GEOMETRY.contextPanelDefaultWidth as number),
    contextTabs: [] as DesktopContextTab[],
    activeContextTabId: null as string | null,
    rightSidebarOpen: inherited?.rightSidebarOpen ?? false,
    rightSidebarTab: inherited?.rightSidebarTab ?? ('files' as DesktopRightSidebarTab),
    rightSidebarWidth: inherited?.rightSidebarWidth ?? (DESKTOP_GEOMETRY.rightSidebarDefaultWidth as number),
    latestTurnChanges: null as Extract<ChangesSource, { kind: 'turn' }> | null,
    gitStatusRevision: 0,
    gitRevalidateRevision: 0,

    // Bottom Terminal Dock
    bottomTerminalOpen: false,
    bottomTerminalExpanded: false,
    bottomTerminalHeight: inherited?.bottomTerminalHeight ?? (DESKTOP_GEOMETRY.bottomTerminalDefaultHeight as number),

    // Work-status column / overlay (aligned with Electron WorkStatusPanel)
    workStatusPanelEnabled: inherited?.workStatusPanelEnabled ?? true,
    workStatusOverlayOpen: false,

    // Prompt navigator rail (aligned with Electron PromptNavigatorRail)
    promptNavigatorEnabled: inherited?.promptNavigatorEnabled ?? true,
    promptNavigatorPanelOpen: false,

    // Desktop viewport zoom (aligned with Electron Cmd+ / Cmd- / Cmd+0)
    zoomFactor: inherited?.zoomFactor ?? (DESKTOP_ZOOM_DEFAULT as number),

    // Exclusive view selections
    activePluginPageKey: null as string | null,
    guiPluginPages: [] as readonly GuiApp[],
    guiPluginShortcuts: [] as readonly GuiPluginCommandShortcut[],
    guiPluginsEnabledCount: 0,
    guiPluginsLoading: false,
    guiWorkStatusScope: null as RuntimeScope | null,
    guiWorkStatusPluginIds: [] as readonly string[],
    usageInsightsTab: 'overview' as UsageInsightsSegment,
    selectedAssistantId: null as string | null,
    selectedScheduleTask: null as Row | null,
    editingScheduleTask: null as Row | null,
    creatingScheduleTask: false,
    editingBot: null as Row | null,
    creatingBot: false,

    // Modals & Popovers
    settingsOpen: false,
    settingsRoute: { page: 'general' } as SettingsRoute,
    commandPaletteOpen: false,
    shortcutsHelpOpen: false,
    servicesMenuOpen: false,
    servicesTab: 'instance' as DesktopServicesTab,
    addProjectDialogOpen: false,
    addConnectionDialogOpen: false,
    addDeviceDialogOpen: false,
    setupTourOpen: false,
    firstRunTourActive: false,
    sessionSwitcherOpen: false,

    // Session actions feedback
    renamingSessionId: null as string | null,
    renameDraft: '',
    sidebarEnterRenameTarget: null as { entityKey: string; rowKey: string | null; view: DesktopSidebarView } | null,
    toast: null as DesktopToastMessage | null,
    sessionSyncRevision: {} as Record<string, number>,
    pendingFocusMessage: null as { sessionId: string; directory: string; messageID: string; nonce: number } | null,
    pendingComposerFocus: null as { targetKey: string | null; nonce: number } | null,
    codeNavBackStack: [] as DesktopCodeNavEntry[],
    codeNavForwardStack: [] as DesktopCodeNavEntry[],
  };
}

type DesktopStateFields = ReturnType<typeof createDefaultDesktopStateFields>;
type MirroredKeySet = ReturnType<typeof createMirroredKeySet>['keySet'];

export type DesktopSessionWorkspaceSnapshot = Readonly<{
  contextPanelOpen: boolean;
  contextPanelExpanded: boolean;
  contextPanelWidth: number;
  contextTabs: readonly DesktopContextTab[];
  activeContextTabId: string | null;
  rightSidebarOpen: boolean;
  rightSidebarTab: DesktopRightSidebarTab;
  latestTurnChanges: Extract<ChangesSource, { kind: 'turn' }> | null;
  bottomTerminalOpen: boolean;
  bottomTerminalExpanded: boolean;
  touchedAt: number;
}>;

const DESKTOP_SESSION_WORKSPACE_SNAPSHOT_MAX = 60;

export function desktopChatSessionScopeKey(chat: ChatTarget | null | undefined): string | null {
  if (!chat) return null;
  const id = typeof chat.id === 'string' ? chat.id.trim() : '';
  if (!id) return null;
  if (chat.remote) {
    const hubId = (chat.remote.hubId ?? '').trim();
    const hostId = (chat.remote.hostId ?? '').trim();
    return `remote:${hubId}:${hostId}:${id}`;
  }
  return `session:${id}`;
}

export function desktopTerminalScopeKey(
  chat: ChatTarget | null | undefined,
  draftDirectory: string,
): string {
  const sessionKey = desktopChatSessionScopeKey(chat);
  if (sessionKey) return sessionKey;
  const normalizedDir = draftDirectory.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return `draft:${normalizedDir || '.'}`;
}

function captureSessionWorkspaceSnapshot(s: DesktopStateFields): DesktopSessionWorkspaceSnapshot {
  return {
    contextPanelOpen: s.contextPanelOpen,
    contextPanelExpanded: s.contextPanelExpanded,
    contextPanelWidth: s.contextPanelWidth,
    contextTabs: [...s.contextTabs],
    activeContextTabId: s.activeContextTabId,
    rightSidebarOpen: s.rightSidebarOpen,
    rightSidebarTab: s.rightSidebarTab,
    latestTurnChanges: s.latestTurnChanges,
    bottomTerminalOpen: s.bottomTerminalOpen,
    bottomTerminalExpanded: s.bottomTerminalExpanded,
    touchedAt: Date.now(),
  };
}

function clampSessionWorkspaceSnapshots(
  snapshots: Map<string, DesktopSessionWorkspaceSnapshot>,
): void {
  if (snapshots.size <= DESKTOP_SESSION_WORKSPACE_SNAPSHOT_MAX) return;
  const sorted = [...snapshots.entries()].sort((a, b) => b[1].touchedAt - a[1].touchedAt);
  snapshots.clear();
  for (const [key, value] of sorted.slice(0, DESKTOP_SESSION_WORKSPACE_SNAPSHOT_MAX)) {
    snapshots.set(key, value);
  }
}

function buildSessionWorkspaceSwitchPatch(
  win: DesktopWindowState,
  previousChat: ChatTarget | null | undefined,
  nextChat: ChatTarget | null | undefined,
): Partial<DesktopStateFields> {
  const prevKey = desktopChatSessionScopeKey(previousChat);
  const nextKey = desktopChatSessionScopeKey(nextChat);
  if (prevKey === nextKey) return {};

  const s = win.setState.peek();
  if (prevKey) {
    win.sessionWorkspaceSnapshots.set(prevKey, captureSessionWorkspaceSnapshot(s));
    clampSessionWorkspaceSnapshots(win.sessionWorkspaceSnapshots);
  }

  const nextSnapshot = nextKey ? win.sessionWorkspaceSnapshots.get(nextKey) : undefined;
  // Preserve persisted startup layout on the very first session selection before any snapshot exists.
  if (!prevKey && !nextSnapshot && win.sessionWorkspaceSnapshots.size === 0 && s.contextTabs.length === 0) {
    return {};
  }

  if (nextSnapshot) {
    return {
      contextPanelOpen: nextSnapshot.contextPanelOpen,
      contextPanelExpanded: nextSnapshot.contextPanelExpanded,
      contextPanelWidth: nextSnapshot.contextPanelWidth,
      contextTabs: [...nextSnapshot.contextTabs],
      activeContextTabId: nextSnapshot.activeContextTabId,
      rightSidebarOpen: nextSnapshot.rightSidebarOpen,
      rightSidebarTab: nextSnapshot.rightSidebarTab,
      latestTurnChanges: nextSnapshot.latestTurnChanges,
      bottomTerminalOpen: nextSnapshot.bottomTerminalOpen,
      bottomTerminalExpanded: nextSnapshot.bottomTerminalExpanded,
    };
  }

  return {
    contextPanelOpen: false,
    contextPanelExpanded: false,
    contextTabs: [],
    activeContextTabId: null,
    rightSidebarOpen: false,
    latestTurnChanges: null,
    bottomTerminalOpen: false,
    bottomTerminalExpanded: false,
  };
}

export type DesktopWindowState = Readonly<{
  windowId: string;
  boundConnectionId: Signal<string | null>;
  windowFocused: Signal<boolean>;
  placement: Signal<unknown>;
  state: SignalStore<DesktopStateFields>;
  setState: StoreUpdater<DesktopStateFields>;
  sessionWorkspaceSnapshots: Map<string, DesktopSessionWorkspaceSnapshot>;
  collapsedProjectKeys: MirroredKeySet;
  layoutStorageKey: string;
  draftTargetStorageKey: string;
  schedulePersistLayout: () => void;
  flushPersistLayout: () => Promise<void>;
  hydrateLayout: () => Promise<void>;
  reconcilePersistedWorkspaceConnection: (
    connectionId: string,
    options?: { clearMismatched?: boolean },
  ) => void;
  isLayoutHydrating: () => boolean;
  showToast: (
    title: string,
    kind?: 'success' | 'error' | 'info',
    options?: DesktopToastOptions,
  ) => void;
  dismissToast: () => void;
  dispose: () => void;
}>;

function createOptionalNshContext<T>(defaultValue: T): Context<T> | null {
  try {
    const create = (nshModule as { context?: <V>(v: V) => Context<V> }).context;
    return typeof create === 'function' ? create(defaultValue) : null;
  } catch {
    return null;
  }
}

function createWindowSignal<T>(initial: T): Signal<T> {
  try {
    const create = (nshModule as { signal?: <V>(v: V) => Signal<V> }).signal;
    if (typeof create === 'function') return create(initial);
  } catch {
    // Fall back to createStore when test VM mocks nsh without signal.
  }
  const [store] = createStore({ value: initial });
  return store.value as unknown as Signal<T>;
}

const windowRegistry = new Map<string, DesktopWindowState>();
const DesktopWindowStateContext = createOptionalNshContext<DesktopWindowState | null>(null);
const windowStateStack: DesktopWindowState[] = [];
let focusedDesktopWindowId: string | null = null;

function inheritedLayoutFromMain(): PersistedDesktopLayout | undefined {
  const main = windowRegistry.get(MAIN_WINDOW_ID);
  if (!main) return undefined;
  const s = main.setState.peek();
  return {
    sidebarOpen: s.sidebarOpen,
    sidebarWidth: s.sidebarWidth,
    sidebarView: s.sidebarView,
    contextPanelWidth: s.contextPanelWidth,
    rightSidebarOpen: s.rightSidebarOpen,
    rightSidebarTab: s.rightSidebarTab,
    rightSidebarWidth: s.rightSidebarWidth,
    bottomTerminalHeight: s.bottomTerminalHeight,
    workStatusPanelEnabled: s.workStatusPanelEnabled,
    promptNavigatorEnabled: s.promptNavigatorEnabled,
    zoomFactor: s.zoomFactor,
  };
}

export function createDesktopWindowState(
  windowId: string,
  options?: { initialConnectionId?: string | null; placement?: unknown },
): DesktopWindowState {
  const normalizedId = windowId.trim() || MAIN_WINDOW_ID;
  const existing = windowRegistry.get(normalizedId);
  if (existing) {
    if (options?.initialConnectionId !== undefined && untracked(existing.boundConnectionId) === null) {
      existing.boundConnectionId.set(options.initialConnectionId);
    }
    if (options?.placement !== undefined && untracked(existing.placement) === undefined) {
      existing.placement.set(options.placement);
    }
    return existing;
  }

  const isMain = normalizedId === MAIN_WINDOW_ID;
  const layoutStorageKey = isMain ? STORAGE_KEY : `${STORAGE_KEY}:${normalizedId}`;
  const draftTargetStorageKey = isMain
    ? LAST_DRAFT_TARGET_STORAGE_KEY
    : `${LAST_DRAFT_TARGET_STORAGE_KEY}:${normalizedId}`;

  const [rawState, setRawState] = createStore(
    createDefaultDesktopStateFields(isMain ? undefined : inheritedLayoutFromMain()),
  );
  const rawSignals = rawState as unknown as SignalStore<DesktopStateFields>;
  const collapsedMirror = createMirroredKeySet(rawSignals.collapsedProjects);

  const state: SignalStore<DesktopStateFields> = {
    ...rawSignals,
    collapsedProjects: collapsedMirror.signal,
  };

  const setState = ((
    keyOrPartial:
      | keyof DesktopStateFields
      | Partial<DesktopStateFields>
      | ((prev: DesktopStateFields) => Partial<DesktopStateFields>),
    value?: unknown,
  ) => {
    const prevCollapsed = untracked(rawState.collapsedProjects);
    if (typeof keyOrPartial === 'string') {
      (setRawState as (k: keyof DesktopStateFields, v: unknown) => void)(keyOrPartial, value);
    } else {
      setRawState(keyOrPartial);
    }
    const nextCollapsed = untracked(rawState.collapsedProjects);
    if (nextCollapsed !== prevCollapsed) collapsedMirror.syncFromExternal(nextCollapsed);
  }) as StoreUpdater<DesktopStateFields>;
  setState.reset = (next?: Partial<DesktopStateFields>) => {
    setRawState.reset(next);
    collapsedMirror.syncFromExternal(untracked(rawState.collapsedProjects));
  };
  setState.peek = setRawState.peek;

  const boundConnectionId = createWindowSignal<string | null>(options?.initialConnectionId ?? null);
  const windowFocused = createWindowSignal<boolean>(true);
  const placement = createWindowSignal<unknown>(options?.placement);
  const sessionWorkspaceSnapshots = new Map<string, DesktopSessionWorkspaceSnapshot>();
  const toastTimer = createModuleTimeout();
  let layoutHydrating = 0;
  let persistedTabsConnectionId: string | null = null;

  const buildPersistedLayoutPayload = (): PersistedDesktopLayout => {
    const s = setState.peek();
    const persistedTabs = sanitizePersistedContextTabs(s.contextTabs);
    const activeContextTabId = resolvePersistedActiveContextTabId(persistedTabs, s.activeContextTabId);
    const contextPanelOpen = s.contextPanelOpen && (persistedTabs.length > 0 || s.rightSidebarOpen);
    const connId = untracked(boundConnectionId)?.trim() || null;
    const sessionWorkspaces = serializeSessionWorkspaceSnapshots(sessionWorkspaceSnapshots);
    return shake({
      sidebarOpen: s.sidebarOpen,
      sidebarWidth: s.sidebarWidth,
      sidebarView: s.sidebarView,
      contextPanelOpen,
      contextPanelWidth: s.contextPanelWidth,
      contextTabs: persistedTabs,
      activeContextTabId,
      ...(connId ? { contextTabsConnectionId: connId } : {}),
      sessionWorkspaces: sessionWorkspaces || undefined,
      rightSidebarOpen: s.rightSidebarOpen,
      rightSidebarTab: s.rightSidebarTab,
      rightSidebarWidth: s.rightSidebarWidth,
      bottomTerminalOpen: s.bottomTerminalOpen,
      bottomTerminalHeight: s.bottomTerminalHeight,
      workStatusPanelEnabled: s.workStatusPanelEnabled,
      promptNavigatorEnabled: s.promptNavigatorEnabled,
      collapsedProjects: [...untracked(collapsedMirror.keySet.values)],
      zoomFactor: s.zoomFactor,
    });
  };

  const writePersistedLayout = async () => {
    try {
      await Storage.setItem(layoutStorageKey, JSON.stringify(buildPersistedLayoutPayload()));
    } catch {
      // Ignore storage write failures without interrupting UI updates.
    }
  };

  const persistLayout = createModuleDebounce(() => {
    void writePersistedLayout();
  }, 200);

  const flushPersistLayout = async () => {
    persistLayout.cancel();
    await writePersistedLayout();
  };

  const clearMismatchedPersistedWorkspace = () => {
    sessionWorkspaceSnapshots.clear();
    const s = setState.peek();
    const patch: Partial<DesktopStateFields> = {
      contextTabs: [],
      activeContextTabId: null,
      latestTurnChanges: null,
    };
    if (s.contextPanelOpen && !s.rightSidebarOpen) {
      patch.contextPanelOpen = false;
      patch.contextPanelExpanded = false;
    }
    setState(patch);
  };

  const reconcilePersistedWorkspaceConnection = (
    connectionId: string,
    options?: { clearMismatched?: boolean },
  ) => {
    const normalizedConn = connectionId.trim();
    if (!normalizedConn) return;
    const mismatched =
      options?.clearMismatched === true ||
      Boolean(persistedTabsConnectionId && persistedTabsConnectionId !== normalizedConn);
    persistedTabsConnectionId = normalizedConn;
    if (mismatched) {
      clearMismatchedPersistedWorkspace();
    }
  };

  async function hydrateLayout() {
    try {
      const [raw, rawDraftTarget] = await Promise.all([
        Storage.getItem(layoutStorageKey),
        Storage.getItem(draftTargetStorageKey),
      ]);
      const patch: Partial<DesktopStateFields> = {};
      if (rawDraftTarget) {
        try {
          const parsed = JSON.parse(rawDraftTarget) as { projectId?: unknown; directory?: unknown };
          const projectId = typeof parsed?.projectId === 'string' && parsed.projectId.trim() ? parsed.projectId.trim() : null;
          const directory = typeof parsed?.directory === 'string' && parsed.directory.trim() ? parsed.directory.trim() : null;
          if (projectId || directory) {
            patch.lastDraftTarget = { projectId, directory };
          }
        } catch {
          // Ignore malformed persisted draft target.
        }
      }
      if (raw) {
        const data = JSON.parse(raw) as PersistedDesktopLayout;
        if (typeof data.sidebarOpen === 'boolean') patch.sidebarOpen = data.sidebarOpen;
        if (typeof data.sidebarWidth === 'number') {
          patch.sidebarWidth = clamp(data.sidebarWidth, DESKTOP_GEOMETRY.sidebarMinWidth, DESKTOP_GEOMETRY.sidebarMaxWidth);
        }
        if (data.sidebarView === 'tasks' || data.sidebarView === 'projects') patch.sidebarView = data.sidebarView;
        if (typeof data.contextPanelOpen === 'boolean') patch.contextPanelOpen = data.contextPanelOpen;
        if (typeof data.contextPanelWidth === 'number') {
          patch.contextPanelWidth = clamp(data.contextPanelWidth, DESKTOP_GEOMETRY.contextPanelMinWidth, DESKTOP_GEOMETRY.contextPanelMaxWidth);
        }
        if (typeof data.rightSidebarOpen === 'boolean') patch.rightSidebarOpen = data.rightSidebarOpen;
        if (data.rightSidebarTab === 'files' || data.rightSidebarTab === 'git') patch.rightSidebarTab = data.rightSidebarTab;
        if (typeof data.rightSidebarWidth === 'number') {
          patch.rightSidebarWidth = clamp(data.rightSidebarWidth, DESKTOP_GEOMETRY.rightSidebarMinWidth, DESKTOP_GEOMETRY.rightSidebarMaxWidth);
        }
        const savedConnId =
          typeof data.contextTabsConnectionId === 'string' && data.contextTabsConnectionId.trim()
            ? data.contextTabsConnectionId.trim()
            : null;
        const currentConnId = untracked(boundConnectionId)?.trim() || null;
        const hostMismatch = Boolean(currentConnId && savedConnId && currentConnId !== savedConnId);
        persistedTabsConnectionId = hostMismatch ? currentConnId : (savedConnId ?? currentConnId);

        if (!hostMismatch && Array.isArray(data.contextTabs)) {
          const restoredTabs = sanitizePersistedContextTabs(data.contextTabs);
          patch.contextTabs = restoredTabs;
          patch.activeContextTabId = resolvePersistedActiveContextTabId(restoredTabs, data.activeContextTabId);
        }
        if (!hostMismatch && data.sessionWorkspaces && sessionWorkspaceSnapshots.size === 0) {
          const fallbackWidth = patch.contextPanelWidth ?? untracked(rawState.contextPanelWidth);
          for (const [scopeKey, snapshot] of hydrateSessionWorkspaceSnapshots(data.sessionWorkspaces, fallbackWidth)) {
            sessionWorkspaceSnapshots.set(scopeKey, snapshot);
          }
        }
        const resolvedRightSidebarOpen = patch.rightSidebarOpen ?? untracked(rawState.rightSidebarOpen);
        const resolvedTabs = patch.contextTabs ?? untracked(rawState.contextTabs);
        if (patch.contextPanelOpen === true && resolvedTabs.length === 0 && !resolvedRightSidebarOpen) {
          patch.contextPanelOpen = false;
          patch.contextPanelExpanded = false;
        }
        if (typeof data.bottomTerminalOpen === 'boolean') patch.bottomTerminalOpen = data.bottomTerminalOpen;
        if (typeof data.workStatusPanelEnabled === 'boolean') patch.workStatusPanelEnabled = data.workStatusPanelEnabled;
        if (typeof data.promptNavigatorEnabled === 'boolean') patch.promptNavigatorEnabled = data.promptNavigatorEnabled;
        if (typeof data.bottomTerminalHeight === 'number') {
          patch.bottomTerminalHeight = clamp(data.bottomTerminalHeight, DESKTOP_GEOMETRY.bottomTerminalMinHeight, DESKTOP_GEOMETRY.bottomTerminalMaxHeight);
        }
        if (Array.isArray(data.collapsedProjects)) {
          patch.collapsedProjects = new Set(data.collapsedProjects.filter((v): v is string => typeof v === 'string'));
        }
        if (typeof data.zoomFactor === 'number') {
          patch.zoomFactor = clampDesktopZoomFactor(data.zoomFactor);
        }
      }
      if (Object.keys(patch).length === 0) return;
      layoutHydrating++;
      try {
        setState(patch);
      } finally {
        layoutHydrating--;
      }
    } catch {
      // Ignore malformed persisted layout state.
    }
  }

  const showToast = (
    title: string,
    kind: 'success' | 'error' | 'info' = 'info',
    options?: DesktopToastOptions,
  ) => {
    const ms = options?.durationMs ?? (options?.action ? 6000 : 3200);
    setState('toast', {
      title,
      kind,
      ...(options?.action ? { action: options.action } : {}),
      ...(options?.secondaryAction ? { secondaryAction: options.secondaryAction } : {}),
      ...(options?.countdown ? { countdown: { deadline: Date.now() + ms, duration: ms } } : {}),
    });
    toastTimer.schedule(() => setState('toast', null), ms);
  };

  const dismissToast = () => {
    toastTimer.clear();
    setState('toast', null);
  };

  const dispose = () => {
    toastTimer.clear();
    persistLayout.cancel();
    sessionWorkspaceSnapshots.clear();
    const prefix = `${normalizedId}::`;
    for (const key of pendingFirstSendHandoffs.keys()) {
      if (key.startsWith(prefix)) pendingFirstSendHandoffs.delete(key);
    }
  };

  const instance: DesktopWindowState = Object.freeze({
    windowId: normalizedId,
    boundConnectionId,
    windowFocused,
    placement,
    state,
    setState,
    sessionWorkspaceSnapshots,
    collapsedProjectKeys: collapsedMirror.keySet,
    layoutStorageKey,
    draftTargetStorageKey,
    schedulePersistLayout: persistLayout.run,
    flushPersistLayout,
    hydrateLayout,
    reconcilePersistedWorkspaceConnection,
    isLayoutHydrating: () => layoutHydrating > 0,
    showToast,
    dismissToast,
    dispose,
  });

  windowRegistry.set(normalizedId, instance);
  return instance;
}

function ensureMainWindowState(): DesktopWindowState {
  return windowRegistry.get(MAIN_WINDOW_ID) ?? createDesktopWindowState(MAIN_WINDOW_ID);
}

// Initialize the default main window up front so legacy callers work out of the box.
ensureMainWindowState();

export function getDesktopWindowState(windowId: string): DesktopWindowState | undefined {
  return windowRegistry.get(windowId);
}

export function listDesktopWindowIds(): string[] {
  return [...windowRegistry.keys()];
}

type DesktopWindowLifecycleHooks = {
  onContextTabClose?: (windowId: string, tabId: string) => void;
  onHostReset?: (windowId: string) => void;
  onWindowDispose?: (windowId: string) => void;
};

const desktopLifecycleHooks = new Set<DesktopWindowLifecycleHooks>();

export function registerDesktopLifecycleHooks(hooks: DesktopWindowLifecycleHooks): () => void {
  desktopLifecycleHooks.add(hooks);
  return () => {
    desktopLifecycleHooks.delete(hooks);
  };
}

export function disposeDesktopWindowState(windowId: string): void {
  const existing = windowRegistry.get(windowId);
  if (!existing) return;
  for (const hooks of desktopLifecycleHooks) {
    try {
      hooks.onWindowDispose?.(windowId);
    } catch {
      // Ignore listener teardown errors.
    }
  }
  existing.dispose();
  windowRegistry.delete(windowId);
  lastGitRevalidateByWindow.delete(windowId);
  if (focusedDesktopWindowId === windowId) {
    focusedDesktopWindowId = windowRegistry.has(MAIN_WINDOW_ID)
      ? MAIN_WINDOW_ID
      : (windowRegistry.keys().next().value ?? null);
  }
}

export function setFocusedDesktopWindowId(windowId: string | null): void {
  focusedDesktopWindowId = windowId && windowId.trim() ? windowId.trim() : null;
}

export function getFocusedDesktopWindowId(): string | null {
  return focusedDesktopWindowId;
}

/** Window id for the currently executing desktop window scope (stack > context > focused > main). */
export function currentDesktopWindowId(): string {
  return resolveDesktopWindowState().windowId;
}

export function DesktopWindowStateProvider(props: {
  value: DesktopWindowState | null;
  children?: JSX.Element;
}): JSX.Element {
  if (DesktopWindowStateContext) {
    return DesktopWindowStateContext.Provider(props);
  }
  return (props.children ?? null) as JSX.Element;
}

function resolveDesktopWindowState(): DesktopWindowState {
  if (windowStateStack.length > 0) {
    return windowStateStack[windowStateStack.length - 1]!;
  }
  if (DesktopWindowStateContext) {
    try {
      const ctx = DesktopWindowStateContext();
      if (ctx) return ctx;
    } catch {
      // Ignore context lookup outside a component tree.
    }
  }
  if (focusedDesktopWindowId) {
    const focused = windowRegistry.get(focusedDesktopWindowId);
    if (focused) return focused;
  }
  return windowRegistry.values().next().value ?? ensureMainWindowState();
}

export function useDesktopWindowState(): DesktopWindowState {
  return resolveDesktopWindowState();
}

// NSH listeners and promise continuations can run outside the rendering owner.
// Capture the actual window object while building the component, never its focus.
function createWindowActions(win: DesktopWindowState) {
  function bind<Args extends unknown[], Result>(action: (...args: Args) => Result) {
    return (...args: Args) => runWithDesktopWindowState(win, () => action(...args));
  }
  return {
    owner: win,
    runInWindow: <T>(work: () => T) => runWithDesktopWindowState(win, work),
    desktopState: win.state,
    setDesktopState: win.setState,
    desktopShowToast: win.showToast,
    desktopDismissToast: win.dismissToast,
    hydrateDesktopLayout: win.hydrateLayout,
    isDesktopLayoutHydrating: win.isLayoutHydrating,
    schedulePersistDesktopLayout: win.schedulePersistLayout,
    consumeDesktopFirstSendHandoff: bind(consumeDesktopFirstSendHandoff),
    desktopArmSidebarEnterRename: bind(desktopArmSidebarEnterRename),
    desktopBumpGitStatus: bind(desktopBumpGitStatus),
    desktopBumpRemoteCatalogSync: bind(desktopBumpRemoteCatalogSync),
    desktopBumpSessionSync: bind(desktopBumpSessionSync),
    desktopCanNavigateCodeBack: bind(desktopCanNavigateCodeBack),
    desktopCanNavigateCodeForward: bind(desktopCanNavigateCodeForward),
    desktopClearNavPreviewChat: bind(desktopClearNavPreviewChat),
    desktopClearPendingComposerFocus: bind(desktopClearPendingComposerFocus),
    desktopClearPendingFocusMessage: bind(desktopClearPendingFocusMessage),
    desktopClearSidebarEnterRename: bind(desktopClearSidebarEnterRename),
    desktopCloseActiveContextPanelTab: bind(desktopCloseActiveContextPanelTab),
    desktopCloseContextTab: bind(desktopCloseContextTab),
    desktopCurrentDirectory: bind(desktopCurrentDirectory),
    desktopHasOpenModal: bind(desktopHasOpenModal),
    desktopNavigateCodeBack: bind(desktopNavigateCodeBack),
    desktopNavigateCodeForward: bind(desktopNavigateCodeForward),
    desktopOpenAddConnection: bind(desktopOpenAddConnection),
    desktopOpenAddDevice: bind(desktopOpenAddDevice),
    desktopOpenAddProject: bind(desktopOpenAddProject),
    desktopOpenBrowserTab: bind(desktopOpenBrowserTab),
    desktopOpenCommandPalette: bind(desktopOpenCommandPalette),
    desktopOpenContextTab: bind(desktopOpenContextTab),
    desktopOpenFileAtLocation: bind(desktopOpenFileAtLocation),
    desktopOpenFileDiff: bind(desktopOpenFileDiff),
    desktopOpenMainTab: bind(desktopOpenMainTab),
    desktopOpenNewSession: bind(desktopOpenNewSession),
    desktopOpenPluginPage: bind(desktopOpenPluginPage),
    desktopOpenRightSidebar: bind(desktopOpenRightSidebar),
    desktopOpenSession: bind(desktopOpenSession),
    desktopOpenSettings: bind(desktopOpenSettings),
    desktopOpenSetupTour: bind(desktopOpenSetupTour),
    desktopOpenShellLogTab: bind(desktopOpenShellLogTab),
    desktopOpenShortcutsHelp: bind(desktopOpenShortcutsHelp),
    desktopOpenSubagentTab: bind(desktopOpenSubagentTab),
    desktopOpenTurnDiff: bind(desktopOpenTurnDiff),
    desktopRequestComposerFocus: bind(desktopRequestComposerFocus),
    desktopResetForHostSwitch: bind(desktopResetForHostSwitch),
    desktopResetZoom: bind(desktopResetZoom),
    desktopSelectContextTab: bind(desktopSelectContextTab),
    desktopSetLastDraftTarget: bind(desktopSetLastDraftTarget),
    desktopSetNavPreviewChat: bind(desktopSetNavPreviewChat),
    desktopSetPromptNavigatorPanelOpen: bind(desktopSetPromptNavigatorPanelOpen),
    desktopToggleBottomTerminal: bind(desktopToggleBottomTerminal),
    desktopToggleBrowserTab: bind(desktopToggleBrowserTab),
    desktopToggleContextPanel: bind(desktopToggleContextPanel),
    desktopToggleContextUsageTab: bind(desktopToggleContextUsageTab),
    desktopTogglePromptNavigatorPanel: bind(desktopTogglePromptNavigatorPanel),
    desktopToggleSidebar: bind(desktopToggleSidebar),
    desktopToggleWorkStatus: bind(desktopToggleWorkStatus),
    desktopUpdateBrowserTabUrl: bind(desktopUpdateBrowserTabUrl),
    desktopUpdateContextTabTitle: bind(desktopUpdateContextTabTitle),
    desktopUpdateDiffTabScope: bind(desktopUpdateDiffTabScope),
    desktopZoomIn: bind(desktopZoomIn),
    desktopZoomOut: bind(desktopZoomOut),
  };
}

const windowActions = new WeakMap<DesktopWindowState, ReturnType<typeof createWindowActions>>();
export function useDesktopWindowActions() {
  const win = useDesktopWindowState();
  let actions = windowActions.get(win);
  if (!actions) {
    actions = createWindowActions(win);
    windowActions.set(win, actions);
  }
  return actions;
}

export function runWithDesktopWindowState<T>(
  windowOrId: string | DesktopWindowState,
  fn: () => T,
): T {
  const target =
    typeof windowOrId === 'string'
      ? (windowRegistry.get(windowOrId) ?? createDesktopWindowState(windowOrId))
      : windowOrId;
  windowStateStack.push(target);
  try {
    return fn();
  } finally {
    windowStateStack.pop();
  }
}

function createRoutedWindowKeySet(pick: (win: DesktopWindowState) => MirroredKeySet): MirroredKeySet {
  return {
    has: key => pick(resolveDesktopWindowState()).has(key),
    peekHas: key => pick(resolveDesktopWindowState()).peekHas(key),
    values: () => pick(resolveDesktopWindowState()).values(),
    size: () => pick(resolveDesktopWindowState()).size(),
    add: key => pick(resolveDesktopWindowState()).add(key),
    delete: key => pick(resolveDesktopWindowState()).delete(key),
    toggle: key => pick(resolveDesktopWindowState()).toggle(key),
    clear: () => pick(resolveDesktopWindowState()).clear(),
  };
}

export const desktopCollapsedProjectKeys: MirroredKeySet = createRoutedWindowKeySet(w => w.collapsedProjectKeys);

const DESKTOP_STATE_KEYS = Object.keys(createDefaultDesktopStateFields()) as Array<keyof DesktopStateFields>;

function createRoutedWindowSignal<K extends keyof DesktopStateFields>(key: K): Signal<DesktopStateFields[K]> {
  const fn = (() => resolveDesktopWindowState().state[key]()) as Signal<DesktopStateFields[K]>;
  fn.set = (next: DesktopStateFields[K]) => {
    resolveDesktopWindowState().state[key].set(next);
  };
  fn.update = (updater: (prev: DesktopStateFields[K]) => DesktopStateFields[K]) => {
    resolveDesktopWindowState().state[key].update(updater);
  };
  return fn;
}

export const desktopState: SignalStore<DesktopStateFields> = DESKTOP_STATE_KEYS.reduce(
  (acc, key) => {
    (acc as Record<string, unknown>)[key] = createRoutedWindowSignal(key);
    return acc;
  },
  {} as SignalStore<DesktopStateFields>,
);

export const setDesktopState = ((
  keyOrPartial:
    | keyof DesktopStateFields
    | Partial<DesktopStateFields>
    | ((prev: DesktopStateFields) => Partial<DesktopStateFields>),
  value?: unknown,
) => {
  const win = resolveDesktopWindowState();
  if (typeof keyOrPartial === 'string') {
    (win.setState as (k: keyof DesktopStateFields, v: unknown) => void)(keyOrPartial, value);
  } else {
    win.setState(keyOrPartial);
  }
}) as StoreUpdater<DesktopStateFields>;
setDesktopState.reset = (next?: Partial<DesktopStateFields>) => {
  resolveDesktopWindowState().setState.reset(next);
};
setDesktopState.peek = () => resolveDesktopWindowState().setState.peek();

function invalidateDesktopQueries(matcher: (key: readonly unknown[]) => boolean) {
  void import('./kit/query')
    .then(mod => mod.queryClient.invalidateQueries(matcher))
    .catch(() => {});
}

type DesktopToastOptions = {
  action?: DesktopToastAction;
  secondaryAction?: DesktopToastAction;
  countdown?: boolean;
  durationMs?: number;
};

export function desktopShowToast(
  title: string,
  kind: 'success' | 'error' | 'info' = 'info',
  options?: DesktopToastOptions,
) {
  resolveDesktopWindowState().showToast(title, kind, options);
}

export function desktopDismissToast() {
  resolveDesktopWindowState().dismissToast();
}

export function desktopBumpSessionSync(sessionId: string) {
  setDesktopState('sessionSyncRevision', prev => ({
    ...prev,
    [sessionId]: (prev[sessionId] ?? 0) + 1,
  }));
  invalidateDesktopQueries(key => key.includes(sessionId));
}

export function desktopSetZoomFactor(factor: number): number {
  const next = clampDesktopZoomFactor(factor);
  if (untracked(desktopState.zoomFactor) !== next) {
    setDesktopState('zoomFactor', next);
    schedulePersistDesktopLayout();
  }
  return next;
}

export function desktopZoomIn(): number {
  return desktopSetZoomFactor(untracked(desktopState.zoomFactor) + DESKTOP_ZOOM_STEP);
}

export function desktopZoomOut(): number {
  return desktopSetZoomFactor(untracked(desktopState.zoomFactor) - DESKTOP_ZOOM_STEP);
}

export function desktopResetZoom(): number {
  return desktopSetZoomFactor(DESKTOP_ZOOM_DEFAULT);
}

export function schedulePersistDesktopLayout() {
  resolveDesktopWindowState().schedulePersistLayout();
}

export async function flushAllDesktopLayouts(): Promise<void> {
  await Promise.all([...windowRegistry.values()].map(win => win.flushPersistLayout()));
}

/** True while `hydrateDesktopLayout` is restoring persisted panel state on startup. */
export function isDesktopLayoutHydrating(): boolean {
  return resolveDesktopWindowState().isLayoutHydrating();
}

export function desktopSetLastDraftTarget(target: DesktopLastDraftTarget | null) {
  const win = resolveDesktopWindowState();
  const prev = untracked(win.state.lastDraftTarget);
  const next = target
    ? {
        projectId: target.projectId ?? null,
        directory: target.directory ?? null,
      }
    : null;
  if (
    prev?.projectId === next?.projectId &&
    prev?.directory === next?.directory &&
    Boolean(prev) === Boolean(next)
  ) {
    return;
  }
  win.setState('lastDraftTarget', next);
  if (next) {
    void Storage.setItem(win.draftTargetStorageKey, JSON.stringify(next)).catch(() => {});
  }
}

export async function hydrateDesktopLayout() {
  await resolveDesktopWindowState().hydrateLayout();
}

// ---- Multi-Window Session Persistence & Quit-Freeze Restore ----

export type PersistedDesktopWindowChat = {
  kind: 'session' | 'assistant';
  id: string;
  title: string;
  directory: string;
  remote?: RemoteRuntimeTarget;
};

export type PersistedDesktopWindowEntry = {
  windowId: string;
  connectionId: string;
  mainTab?: DesktopMainTab;
  activeChat?: PersistedDesktopWindowChat | null;
  placement?: unknown;
};

export type PlannedDesktopWindowRestore = {
  windowId: string;
  connectionId: string;
  mainTab?: DesktopMainTab;
  activeChat?: PersistedDesktopWindowChat | null;
  placement?: unknown;
  needsSshConnect: boolean;
  sshHostId?: string;
  fallbackApplied: boolean;
};

const VALID_MAIN_TABS = new Set<DesktopMainTab>(['chat', 'assistant', 'schedule', 'usage', 'plugin']);
let windowSessionFrozen = false;
let windowSessionRestoring = false;

function sanitizeRemoteTarget(raw: unknown): RemoteRuntimeTarget | undefined {
  const r = record(raw);
  const hubId = typeof r.hubId === 'string' && r.hubId.trim() ? r.hubId.trim() : '';
  const hostId = typeof r.hostId === 'string' && r.hostId.trim() ? r.hostId.trim() : '';
  const instanceId = typeof r.instanceId === 'string' && r.instanceId.trim() ? r.instanceId.trim() : '';
  if (!hubId || !hostId || !instanceId) return undefined;
  const scopeGeneration =
    typeof r.scopeGeneration === 'string' && r.scopeGeneration.trim() ? r.scopeGeneration.trim() : undefined;
  return shake({
    hubId,
    hostId,
    instanceId,
    scopeGeneration,
  });
}

function sanitizePersistedChat(raw: unknown): PersistedDesktopWindowChat | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const c = record(raw);
  const kind = c.kind === 'session' || c.kind === 'assistant' ? c.kind : null;
  const id = typeof c.id === 'string' && c.id.trim() ? c.id.trim() : '';
  const directory = typeof c.directory === 'string' ? c.directory : '';
  if (!kind || !id) return null;
  const title = typeof c.title === 'string' ? c.title : '';
  const remote = kind === 'session' ? sanitizeRemoteTarget(c.remote) : undefined;
  return shake({
    kind,
    id,
    title,
    directory,
    remote: remote || undefined,
  });
}

function normalizePersistedWindowEntries(rawEntries: unknown): PersistedDesktopWindowEntry[] {
  if (!Array.isArray(rawEntries)) return [];
  const seen = new Set<string>();
  const result: PersistedDesktopWindowEntry[] = [];
  for (const item of rawEntries) {
    const row = record(item);
    const windowId = typeof row.windowId === 'string' && row.windowId.trim() ? row.windowId.trim() : '';
    const connectionId =
      typeof row.connectionId === 'string' && row.connectionId.trim() ? row.connectionId.trim() : '';
    if (!windowId || !connectionId || seen.has(windowId)) continue;
    seen.add(windowId);
    const mainTab =
      typeof row.mainTab === 'string' && VALID_MAIN_TABS.has(row.mainTab as DesktopMainTab)
        ? (row.mainTab as DesktopMainTab)
        : undefined;
    const activeChat = sanitizePersistedChat(row.activeChat);
    const entry: PersistedDesktopWindowEntry = shake({
      windowId,
      connectionId,
      mainTab,
      activeChat,
      ...(row.placement !== undefined ? { placement: row.placement } : {}),
    });
    result.push(entry);
  }
  return result;
}

export function collectOpenDesktopWindowSessionEntries(): PersistedDesktopWindowEntry[] {
  const entries: PersistedDesktopWindowEntry[] = [];
  for (const win of windowRegistry.values()) {
    const connId = untracked(win.boundConnectionId)?.trim() || 'local';
    const mainTab = untracked(win.state.activeMainTab);
    const chat = untracked(win.state.activeChat);
    const placement = untracked(win.placement);
    const persistedChat = chat ? sanitizePersistedChat(chat) ?? null : null;
    entries.push(shake({
      windowId: win.windowId,
      connectionId: connId,
      mainTab,
      activeChat: persistedChat,
      placement,
    }));
  }
  return entries;
}

export async function readPersistedDesktopWindowSession(): Promise<PersistedDesktopWindowEntry[]> {
  try {
    const raw = await Storage.getItem(DESKTOP_WINDOW_SESSION_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return normalizePersistedWindowEntries(parsed);
  } catch {
    return [];
  }
}

export async function persistDesktopWindowSession(
  entries?: PersistedDesktopWindowEntry[],
): Promise<void> {
  if (windowSessionFrozen || windowSessionRestoring) return;
  const normalized = normalizePersistedWindowEntries(entries ?? collectOpenDesktopWindowSessionEntries());
  // The final close already saved its window. Late callbacks have no live set to replace it with.
  if (!normalized.length) return;
  try {
    await Storage.setItem(DESKTOP_WINDOW_SESSION_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage write failures without interrupting window lifecycle.
  }
}

export async function freezeDesktopWindowSessionForQuit(
  snapshotEntries?: PersistedDesktopWindowEntry[],
): Promise<void> {
  if (windowSessionFrozen) return;
  const snapshot = normalizePersistedWindowEntries(
    snapshotEntries ?? collectOpenDesktopWindowSessionEntries(),
  );
  // Freeze synchronously before awaiting Storage so sequential window close/dispose callbacks
  // cannot overwrite the captured multi-window snapshot.
  windowSessionFrozen = true;
  if (snapshot.length === 0) return;
  try {
    await Storage.setItem(DESKTOP_WINDOW_SESSION_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignore storage write failures during shutdown.
  }
}

export function unfreezeDesktopWindowSession(): void {
  windowSessionFrozen = false;
}

export function isDesktopWindowSessionFrozen(): boolean {
  return windowSessionFrozen;
}

export function setDesktopWindowSessionRestoring(restoring: boolean): void {
  windowSessionRestoring = Boolean(restoring);
}

export function isDesktopWindowSessionRestoring(): boolean {
  return windowSessionRestoring;
}

export function planDesktopWindowRestore(
  savedEntries: readonly PersistedDesktopWindowEntry[],
  availableConnectionIds: Iterable<string>,
  savedSshHostIds: Iterable<string> | null = [],
): PlannedDesktopWindowRestore[] {
  const availableList = [...availableConnectionIds].filter(id => typeof id === 'string' && id.trim().length > 0);
  const availableSet = new Set(availableList);
  // An unavailable inventory cannot establish deletion. Keep the saved target for reconnect.
  const sshHostSet = savedSshHostIds === null ? null : new Set(
    [...savedSshHostIds].filter(id => typeof id === 'string' && id.trim().length > 0),
  );
  const fallbackConnectionId = availableSet.has('local') ? 'local' : (availableList[0] ?? 'local');

  const normalized = normalizePersistedWindowEntries(savedEntries);
  const planned: PlannedDesktopWindowRestore[] = [];

  for (const entry of normalized) {
    if (entry.connectionId.startsWith('ssh:')) {
      const sshHostId = entry.connectionId.slice('ssh:'.length).trim();
      if (sshHostId && (sshHostSet === null || sshHostSet.has(sshHostId) || availableSet.has(entry.connectionId))) {
        planned.push({
          windowId: entry.windowId,
          connectionId: `ssh:${sshHostId}`,
          ...(entry.mainTab !== undefined ? { mainTab: entry.mainTab } : {}),
          ...(entry.activeChat !== undefined ? { activeChat: entry.activeChat } : {}),
          ...(entry.placement !== undefined ? { placement: entry.placement } : {}),
          needsSshConnect: true,
          sshHostId,
          fallbackApplied: false,
        });
      } else {
        planned.push({
          windowId: entry.windowId,
          connectionId: fallbackConnectionId,
          ...(entry.mainTab !== undefined ? { mainTab: entry.mainTab } : {}),
          activeChat: null,
          ...(entry.placement !== undefined ? { placement: entry.placement } : {}),
          needsSshConnect: false,
          fallbackApplied: true,
        });
      }
      continue;
    }

    if (entry.connectionId === 'local' || availableSet.has(entry.connectionId)) {
      planned.push({
        windowId: entry.windowId,
        connectionId: entry.connectionId,
        ...(entry.mainTab !== undefined ? { mainTab: entry.mainTab } : {}),
        ...(entry.activeChat !== undefined ? { activeChat: entry.activeChat } : {}),
        ...(entry.placement !== undefined ? { placement: entry.placement } : {}),
        needsSshConnect: false,
        fallbackApplied: false,
      });
    } else {
      planned.push({
        windowId: entry.windowId,
        connectionId: fallbackConnectionId,
        ...(entry.mainTab !== undefined ? { mainTab: entry.mainTab } : {}),
        activeChat: null,
        ...(entry.placement !== undefined ? { placement: entry.placement } : {}),
        needsSshConnect: false,
        fallbackApplied: true,
      });
    }
  }

  if (planned.length === 0) {
    return [
      {
        windowId: MAIN_WINDOW_ID,
        connectionId: fallbackConnectionId,
        needsSshConnect: false,
        fallbackApplied: false,
      },
    ];
  }

  const mainIndex = planned.findIndex(item => item.windowId === MAIN_WINDOW_ID);
  if (mainIndex > 0) {
    const [mainEntry] = planned.splice(mainIndex, 1);
    planned.unshift(mainEntry!);
  } else if (mainIndex < 0) {
    planned[0] = { ...planned[0]!, windowId: MAIN_WINDOW_ID };
  }

  return planned;
}

let focusMessageSeq = 0;
let composerFocusSeq = 0;
let sidebarFocusSeq = 0;

export function desktopComposerFocusTargetKey(
  target: Pick<ChatTarget, 'kind' | 'id' | 'directory'>,
): string {
  return target.kind === 'assistant'
    ? `assistant:${target.id}`
    : `${target.kind}:${target.id}:${target.directory}`;
}

export function desktopRequestComposerFocus(targetKey: string | null = null) {
  const win = resolveDesktopWindowState();
  win.setState('pendingComposerFocus', {
    targetKey,
    nonce: ++composerFocusSeq,
  });
}

export function desktopClearPendingComposerFocus(nonce?: number) {
  const win = resolveDesktopWindowState();
  const current = untracked(win.state.pendingComposerFocus);
  if (!current) return;
  if (nonce !== undefined && current.nonce !== nonce) return;
  win.setState('pendingComposerFocus', null);
}

export function desktopSetNavPreviewChat(session: Session | ChatTarget | null) {
  const win = resolveDesktopWindowState();
  if (!session) {
    if (untracked(win.state.navPreviewChat) !== null) {
      win.setState('navPreviewChat', null);
    }
    return;
  }
  const target: ChatTarget = 'kind' in session ? session : { ...session, kind: 'session' };
  win.setState({
    navPreviewChat: target,
    sidebarFocusRevision: ++sidebarFocusSeq,
  });
}

export function desktopClearNavPreviewChat() {
  const win = resolveDesktopWindowState();
  if (untracked(win.state.navPreviewChat) !== null) {
    win.setState('navPreviewChat', null);
  }
}

export function desktopArmSidebarEnterRename(
  entityKey: string,
  rowKey: string | null,
  view: DesktopSidebarView,
) {
  const win = resolveDesktopWindowState();
  win.setState('sidebarEnterRenameTarget', { entityKey, rowKey, view });
}

export function desktopClearSidebarEnterRename(windowId?: string) {
  const win = windowId ? getDesktopWindowState(windowId) : resolveDesktopWindowState();
  if (!win) return;
  if (untracked(win.state.sidebarEnterRenameTarget) !== null) {
    win.setState('sidebarEnterRenameTarget', null);
  }
}

export function desktopOpenSession(
  session: Session | ChatTarget,
  options?: { messageID?: string; focusComposer?: boolean; firstSend?: DesktopFirstSendHandoff },
) {
  const win = resolveDesktopWindowState();
  const prevChat = untracked(win.state.activeChat);
  const target: ChatTarget = 'kind' in session ? session : { ...session, kind: 'session' };
  const focusID = options?.messageID?.trim();
  const workspacePatch = buildSessionWorkspaceSwitchPatch(win, prevChat, target);
  if (options?.firstSend) {
    pendingFirstSendHandoffs.set(desktopFirstSendKey(win.windowId, target), options.firstSend);
  }
  win.setState({
    ...workspacePatch,
    activeMainTab: 'chat',
    newSessionDraftOpen: false,
    activeChat: target,
    navPreviewChat: null,
    draftSourceSessionId: null,
    sidebarEnterRenameTarget: null,
    sidebarFocusRevision: ++sidebarFocusSeq,
    sidebarFocusProjectId: null,
    ...(target.kind === 'session' && !target.remote && target.directory ? { lastSessionDirectory: target.directory } : {}),
    pendingFocusMessage: focusID
      ? {
          sessionId: target.id,
          directory: target.directory,
          messageID: focusID,
          nonce: ++focusMessageSeq,
        }
      : null,
    ...(options?.focusComposer !== false
      ? {
          pendingComposerFocus: {
            targetKey: desktopComposerFocusTargetKey(target),
            nonce: ++composerFocusSeq,
          },
        }
      : {}),
    sessionSwitcherOpen: false,
    commandPaletteOpen: false,
  });
  if (Object.keys(workspacePatch).length > 0) win.schedulePersistLayout();
}

export function desktopClearPendingFocusMessage(nonce?: number) {
  const current = untracked(desktopState.pendingFocusMessage);
  if (!current) return;
  if (nonce !== undefined && current.nonce !== nonce) return;
  setDesktopState('pendingFocusMessage', null);
}

/** Monotonic signal: remote session created/sent, so the remote sidebar catalog must refetch now. */
export function desktopBumpRemoteCatalogSync() {
  const win = resolveDesktopWindowState();
  win.setState('remoteCatalogSyncRevision', untracked(win.state.remoteCatalogSyncRevision) + 1);
}

export function desktopOpenNewSession(
  project?: Project | null,
  directory?: string,
  initialPrompt?: string,
  remoteProject?: RemoteProjectDraftTarget | null,
) {
  const win = resolveDesktopWindowState();
  const prevChat = untracked(win.state.activeChat);
  const workspacePatch = buildSessionWorkspaceSwitchPatch(win, prevChat, null);
  const patch: Partial<DesktopStateFields> = {
    ...workspacePatch,
    activeMainTab: 'chat',
    activeChat: null,
    navPreviewChat: null,
    newSessionDraftOpen: true,
    pendingComposerFocus: {
      targetKey: 'draft',
      nonce: ++composerFocusSeq,
    },
    sessionSwitcherOpen: false,
    commandPaletteOpen: false,
    sidebarEnterRenameTarget: null,
    sidebarFocusProjectId: null,
    ...(initialPrompt !== undefined ? { draftInitialPrompt: initialPrompt } : {}),
  };
  const focusHubProject = (hubProjectId: string | undefined) => {
    if (!hubProjectId) return;
    patch.activeProjectId = hubProjectId;
    patch.sidebarFocusRevision = ++sidebarFocusSeq;
    patch.sidebarFocusProjectId = hubProjectId;
  };
  const prevRemote = prevChat?.kind === 'session' && prevChat.remote ? prevChat.remoteProject : undefined;
  if (remoteProject) {
    patch.draftRemoteProject = remoteProject;
    patch.draftProject = remoteProject.project;
    patch.draftDirectory = directory ?? remoteProject.directory;
    patch.draftDirectoryExplicit = true;
    patch.draftSourceSessionId = null;
    focusHubProject(remoteProject.hubProjectId);
  } else if (project !== undefined) {
    patch.draftRemoteProject = null;
    patch.draftProject = project;
    patch.draftSourceSessionId = null;
    if (project) {
      patch.activeProjectId = project.id;
      patch.sidebarFocusRevision = ++sidebarFocusSeq;
      patch.sidebarFocusProjectId = project.id;
    }
    if (directory !== undefined) {
      patch.draftDirectory = directory;
      patch.draftDirectoryExplicit = Boolean(directory);
    } else {
      patch.draftDirectory = project ? project.path : '';
      patch.draftDirectoryExplicit = false;
    }
  } else if (directory !== undefined) {
    patch.draftRemoteProject = null;
    patch.draftProject = null;
    patch.draftSourceSessionId = null;
    patch.draftDirectory = directory;
    patch.draftDirectoryExplicit = Boolean(directory);
  } else if (prevRemote) {
    // Cmd+N / New Chat while viewing a remote session stays on that remote project and directory.
    const dir = prevChat!.directory || prevRemote.directory;
    patch.draftRemoteProject = { ...prevRemote, directory: dir, folderId: undefined };
    patch.draftProject = prevRemote.project;
    patch.draftSourceSessionId = null;
    patch.draftDirectory = dir;
    patch.draftDirectoryExplicit = true;
    focusHubProject(prevRemote.hubProjectId);
  } else if (prevChat?.kind === 'session' && !prevChat.remote && prevChat.directory) {
    // Align with Electron openNewSessionDraft: live conversation directory
    // (including worktree/branch checkout) wins over stale draft/active project.
    patch.draftRemoteProject = null;
    patch.draftProject = null;
    patch.draftSourceSessionId = prevChat.id;
    patch.draftDirectory = prevChat.directory;
    patch.draftDirectoryExplicit = true;
  } else if (
    !untracked(win.state.draftRemoteProject) &&
    !untracked(win.state.draftDirectory) &&
    !untracked(win.state.draftProject)
  ) {
    const fallbackSessionDir = untracked(win.state.lastSessionDirectory);
    if (fallbackSessionDir) {
      patch.draftRemoteProject = null;
      patch.draftProject = null;
      patch.draftSourceSessionId = null;
      patch.draftDirectory = fallbackSessionDir;
      patch.draftDirectoryExplicit = true;
    }
  }
  win.setState(patch);
  if (Object.keys(workspacePatch).length > 0) win.schedulePersistLayout();
}

export function desktopOpenMainTab(tab: DesktopMainTab) {
  setDesktopState({
    activeMainTab: tab,
    navPreviewChat: null,
    sidebarEnterRenameTarget: null,
    commandPaletteOpen: false,
    sessionSwitcherOpen: false,
  });
}

export function desktopOpenPluginPage(pageKey: string) {
  setDesktopState({
    activePluginPageKey: pageKey,
    activeMainTab: 'plugin',
    navPreviewChat: null,
    sidebarEnterRenameTarget: null,
    commandPaletteOpen: false,
    sessionSwitcherOpen: false,
  });
}


let diffNavigationSeq = 0;

function diffBasename(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

const DESKTOP_GIT_REVALIDATE_MIN_INTERVAL_MS = 1_200;
const lastGitRevalidateByWindow = new Map<string, number>();

export function desktopBumpGitStatus() {
  setDesktopState('gitStatusRevision', prev => prev + 1);
  invalidateDesktopQueries(key =>
    key.some(
      part =>
        part === 'git' ||
        part === 'git-status' ||
        part === 'desktop-git' ||
        part === 'desktop-git-status' ||
        part === 'desktop-work-status' ||
        part === 'desktop-work-status-dir' ||
        part === 'desktop-work-status-worktree' ||
        part === 'changes',
    ),
  );
}

/**
 * Signal visible Git surfaces in the target window to silently revalidate their
 * working-tree status (e.g. after window refocus, app resume, or leaving the
 * integrated terminal). Throttled per window so focus flickers stay cheap.
 */
export function desktopRevalidateGitStatus(windowId?: string, force = false) {
  const win = windowId ? getDesktopWindowState(windowId) : resolveDesktopWindowState();
  if (!win) return;
  const now = Date.now();
  const prev = lastGitRevalidateByWindow.get(win.windowId) ?? 0;
  if (!force && now - prev < DESKTOP_GIT_REVALIDATE_MIN_INTERVAL_MS) return;
  lastGitRevalidateByWindow.set(win.windowId, now);
  win.setState('gitRevalidateRevision', count => count + 1);
}

export function desktopOpenFileDiff(
  directory: string,
  filePath: string,
  staged = false,
  remote?: RemoteRuntimeTarget,
) {
  const cleanPath = filePath.trim();
  if (!directory || !cleanPath) return;
  desktopOpenContextTab(shake<DesktopDiffContextTab>({
    id: `file-diff:${directory}:${cleanPath}:${staged ? 's' : 'u'}`,
    kind: 'diff',
    mode: 'file-diff',
    scope: staged ? 'staged' : 'working',
    title: diffBasename(cleanPath) || cleanPath,
    directory,
    path: cleanPath,
    staged,
    remote: remote || undefined,
    navigationKey: ++diffNavigationSeq,
  }));
}

export function desktopOpenTurnDiff(
  turnSource: Extract<ChangesSource, { kind: 'turn' }>,
  title: string,
) {
  if (!turnSource.directory) return;
  desktopOpenContextTab({
    id: `diff:${turnSource.directory}`,
    kind: 'diff',
    mode: 'diff',
    scope: 'turn',
    title,
    directory: turnSource.directory,
    path: turnSource.path,
    targetLine: turnSource.targetLine,
    turnSource,
    sessionID: turnSource.sessionID,
    ...(turnSource.remote ? { remote: turnSource.remote } : {}),
    navigationKey: ++diffNavigationSeq,
  });
}

export function desktopOpenWorkingDiff(
  directory: string,
  title: string,
  options?: {
    path?: string;
    staged?: boolean;
    scope?: DesktopDiffScope;
    targetLine?: number;
    sessionID?: string;
    remote?: RemoteRuntimeTarget;
  },
) {
  if (!directory) return;
  const scope = options?.scope ?? (options?.staged ? 'staged' : 'working');
  desktopOpenContextTab({
    id: `diff:${directory}`,
    kind: 'diff',
    mode: 'diff',
    scope,
    title,
    directory,
    path: options?.path,
    staged: scope === 'staged',
    targetLine: options?.targetLine,
    sessionID: options?.sessionID,
    ...(options?.remote ? { remote: options.remote } : {}),
    navigationKey: ++diffNavigationSeq,
  });
}

export function desktopUpdateDiffTabScope(tabId: string, scope: DesktopDiffScope) {
  const existing = untracked(desktopState.contextTabs);
  const idx = existing.findIndex(item => item.id === tabId && item.kind === 'diff');
  if (idx < 0) return;
  const current = existing[idx] as DesktopDiffContextTab;
  const latest = untracked(desktopState.latestTurnChanges);
  const dropPinnedTurnSource =
    scope !== 'turn' &&
    Boolean(current.turnSource) &&
    latest?.directory === current.directory;
  const nextTab: DesktopDiffContextTab = {
    ...current,
    scope,
    staged: scope === 'staged',
    navigationKey: ++diffNavigationSeq,
  };
  if (dropPinnedTurnSource) {
    delete nextTab.turnSource;
  }
  const next = [...existing];
  next[idx] = nextTab;
  setDesktopState('contextTabs', next);
  schedulePersistDesktopLayout();
}

function sameDesktopContextTab(a: DesktopContextTab, b: DesktopContextTab): boolean {
  if (a === b) return true;
  if (a.id !== b.id || a.kind !== b.kind || a.title !== b.title) return false;
  if (a.kind === 'file' && b.kind === 'file') {
    return (
      a.directory === b.directory &&
      a.path === b.path &&
      a.targetLine === b.targetLine &&
      a.targetColumn === b.targetColumn &&
      a.navigationKey === b.navigationKey &&
      a.remote?.hubId === b.remote?.hubId &&
      a.remote?.hostId === b.remote?.hostId &&
      a.remote?.instanceId === b.remote?.instanceId &&
      a.remote?.scopeGeneration === b.remote?.scopeGeneration
    );
  }
  return false;
}

export function desktopScopedTabId(id: string, remote?: RemoteRuntimeTarget): string {
  if (!remote) return id;
  const prefix = `remote:${JSON.stringify([remote.hubId, remote.hostId, remote.instanceId])}:`;
  return id.startsWith(prefix) ? id : prefix + id;
}

export function desktopOpenContextTab(tab: DesktopContextTab) {
  const remote = tab.kind === 'chat' ? tab.target.remote : tab.kind === 'file' || tab.kind === 'diff' ? tab.remote : undefined;
  if (remote) tab = { ...tab, id: desktopScopedTabId(tab.id, remote) };
  const prev = setDesktopState.peek();
  const existing = prev.contextTabs;
  const index = existing.findIndex(item => item.id === tab.id);
  const contextTabs =
    index >= 0
      ? sameDesktopContextTab(existing[index]!, tab)
        ? existing
        : existing.map((item, i) => (i === index ? tab : item))
      : [...(existing.length >= 12 ? existing.slice(existing.length - 11) : existing), tab];
  const suppressRightSidebar =
    !prev.contextPanelOpen ||
    tab.kind === 'context' ||
    tab.kind === 'browser' ||
    tab.kind === 'btw' ||
    tab.kind === 'chat';
  setDesktopState({
    contextTabs,
    activeContextTabId: tab.id,
    contextPanelOpen: true,
    activeMainTab: 'chat',
    ...(suppressRightSidebar ? { rightSidebarOpen: false } : {}),
  });
  schedulePersistDesktopLayout();
}

let fileNavigationSeq = 0;

function fileBaseTitle(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export function desktopOpenFileAtLocation(options: {
  directory: string;
  path: string;
  line?: number;
  column?: number;
  title?: string;
  remote?: RemoteRuntimeTarget;
  from?: DesktopCodeNavEntry;
}) {
  if (!options.path) return;
  if (options.from) {
    const cur = setDesktopState.peek();
    setDesktopState({
      codeNavBackStack: pushCodeNavEntry(cur.codeNavBackStack, options.from),
      codeNavForwardStack: [],
    });
  }
  const hasPos = typeof options.line === 'number' && Number.isFinite(options.line) && options.line >= 0;
  const line = hasPos ? Math.floor(options.line!) : undefined;
  const column =
    hasPos && typeof options.column === 'number' && Number.isFinite(options.column) && options.column >= 0
      ? Math.floor(options.column)
      : hasPos
        ? 0
        : undefined;
  desktopOpenContextTab({
    id: `file:${options.path}`,
    kind: 'file',
    title: options.title || fileBaseTitle(options.path) || options.path,
    directory: options.directory,
    path: options.path,
    ...(options.remote ? { remote: options.remote } : {}),
    ...(line !== undefined ? { targetLine: line, targetColumn: column, navigationKey: ++fileNavigationSeq } : {}),
  });
}

export function desktopCanNavigateCodeBack(): boolean {
  return desktopState.codeNavBackStack().length > 0;
}

export function desktopCanNavigateCodeForward(): boolean {
  return desktopState.codeNavForwardStack().length > 0;
}

export function desktopNavigateCodeBack(current?: DesktopCodeNavEntry): boolean {
  const s = setDesktopState.peek();
  const prev = s.codeNavBackStack.at(-1);
  if (!prev) return false;
  const nextBack = s.codeNavBackStack.slice(0, -1);
  const nextForward = current ? pushCodeNavEntry(s.codeNavForwardStack, current) : s.codeNavForwardStack;
  setDesktopState({
    codeNavBackStack: nextBack,
    codeNavForwardStack: nextForward,
  });
  desktopOpenFileAtLocation({
    directory: prev.directory,
    path: prev.path,
    line: prev.line,
    column: prev.column,
    ...(prev.remote ? { remote: prev.remote } : {}),
  });
  return true;
}

export function desktopNavigateCodeForward(current?: DesktopCodeNavEntry): boolean {
  const s = setDesktopState.peek();
  const next = s.codeNavForwardStack.at(-1);
  if (!next) return false;
  const remainingForward = s.codeNavForwardStack.slice(0, -1);
  const nextBack = current ? pushCodeNavEntry(s.codeNavBackStack, current) : s.codeNavBackStack;
  setDesktopState({
    codeNavBackStack: nextBack,
    codeNavForwardStack: remainingForward,
  });
  desktopOpenFileAtLocation({
    directory: next.directory,
    path: next.path,
    line: next.line,
    column: next.column,
    ...(next.remote ? { remote: next.remote } : {}),
  });
  return true;
}

export function desktopOpenSubagentTab(target: ChatTarget) {
  if (target.kind !== 'session' || !target.id) return;
  desktopOpenContextTab({
    id: `session:${target.id}`,
    kind: 'chat',
    title: target.title || target.id,
    target,
  });
}

export function desktopSelectContextTab(tabId: string) {
  const existing = untracked(desktopState.contextTabs);
  if (!existing.some(tab => tab.id === tabId)) return;
  if (untracked(desktopState.activeContextTabId) === tabId) return;
  setDesktopState('activeContextTabId', tabId);
  schedulePersistDesktopLayout();
}

export function desktopUpdateBrowserTabUrl(tabId: string, url: string) {
  const trimmed = url.trim();
  const existing = untracked(desktopState.contextTabs);
  const idx = existing.findIndex(item => item.id === tabId && item.kind === 'browser');
  if (idx < 0) return;
  const current = existing[idx] as Extract<DesktopContextTab, { kind: 'browser' }>;
  const nextUrl = trimmed || undefined;
  if (current.url === nextUrl) return;
  const next = [...existing];
  next[idx] = { ...current, ...(nextUrl !== undefined ? { url: nextUrl } : { url: undefined }) };
  setDesktopState('contextTabs', next);
  schedulePersistDesktopLayout();
}

export function desktopUpdateContextTabTitle(tabId: string, title: string) {
  const trimmed = title.trim();
  if (!trimmed) return;
  const existing = untracked(desktopState.contextTabs);
  const idx = existing.findIndex(item => item.id === tabId);
  if (idx < 0 || existing[idx].title === trimmed) return;
  const next = [...existing];
  next[idx] = { ...existing[idx], title: trimmed };
  setDesktopState('contextTabs', next);
  schedulePersistDesktopLayout();
}

export function desktopCloseContextTab(tabId: string) {
  const win = resolveDesktopWindowState();
  const s = win.setState.peek();
  if (!s.contextTabs.some(tab => tab.id === tabId)) return;
  const remaining = s.contextTabs.filter(tab => tab.id !== tabId);
  const closePanel = remaining.length === 0;
  win.setState({
    contextTabs: remaining,
    ...(s.activeContextTabId === tabId ? { activeContextTabId: remaining.at(-1)?.id ?? null } : {}),
    ...(closePanel ? { contextPanelOpen: false, contextPanelExpanded: false } : {}),
  });
  for (const hooks of desktopLifecycleHooks) {
    try {
      hooks.onContextTabClose?.(win.windowId, tabId);
    } catch {
      // Ignore listener cleanup errors.
    }
  }
  schedulePersistDesktopLayout();
}

export function desktopCloseActiveContextPanelTab(): boolean {
  const s = setDesktopState.peek();
  if (!s.contextPanelOpen) return false;
  if (s.contextTabs.length === 0) {
    setDesktopState({ contextPanelOpen: false, contextPanelExpanded: false });
    schedulePersistDesktopLayout();
    return true;
  }
  const activeTab =
    s.contextTabs.find(tab => tab.id === s.activeContextTabId) ?? s.contextTabs.at(-1) ?? null;
  if (!activeTab) return false;
  desktopCloseContextTab(activeTab.id);
  return true;
}

export function desktopOpenRightSidebar(
  tab: DesktopRightSidebarTab,
  options?: { toggle?: boolean },
) {
  const s = setDesktopState.peek();
  const alreadyOpen = s.contextPanelOpen && s.rightSidebarOpen && s.rightSidebarTab === tab;
  if (alreadyOpen && options?.toggle !== false) {
    setDesktopState({
      rightSidebarOpen: false,
      ...(s.contextTabs.length === 0 ? { contextPanelOpen: false, contextPanelExpanded: false } : {}),
    });
  } else if (!alreadyOpen || s.activeMainTab !== 'chat') {
    setDesktopState({
      rightSidebarTab: tab,
      rightSidebarOpen: true,
      contextPanelOpen: true,
      activeMainTab: 'chat',
    });
  }
  schedulePersistDesktopLayout();
}

export function desktopToggleSidebar() {
  setDesktopState('sidebarOpen', prev => !prev);
  schedulePersistDesktopLayout();
}

export function desktopToggleContextPanel() {
  const s = setDesktopState.peek();
  const next = !s.contextPanelOpen;
  setDesktopState({
    contextPanelOpen: next,
    ...(!next
      ? { contextPanelExpanded: false }
      : s.contextTabs.length === 0 && !s.rightSidebarOpen
        ? { rightSidebarOpen: true }
        : {}),
  });
  schedulePersistDesktopLayout();
}

export type DesktopShellLogRequest = Readonly<{
  remote?: RemoteRuntimeTarget;
  id: string;
  directory: string;
  command?: string;
  title?: string;
  scopeKey?: string;
  fallbackOutput?: string;
}>;

type DesktopShellLogListener = (req: DesktopShellLogRequest) => void;
const desktopShellLogListeners = new Map<string, Set<DesktopShellLogListener>>();
const desktopPendingShellLogRequests = new Map<string, DesktopShellLogRequest[]>();

export function desktopOpenShellLogTab(request: DesktopShellLogRequest) {
  const win = resolveDesktopWindowState();
  const state = win.setState.peek();
  const target = state.activeChat;
  request = {
    ...request,
    scopeKey: request.scopeKey ?? desktopTerminalScopeKey(target, state.draftDirectory),
    remote: 'remote' in request ? request.remote : target?.remote,
  };
  const windowId = win.windowId;
  const listeners = desktopShellLogListeners.get(windowId);
  if (listeners && listeners.size > 0) {
    for (const listener of [...listeners]) {
      try {
        listener(request);
      } catch {
        // Isolate subscriber errors.
      }
    }
  } else {
    const queue = desktopPendingShellLogRequests.get(windowId) ?? [];
    // Deduplicate same shell id in pending queue
    const filtered = queue.filter(item => item.id !== request.id || item.scopeKey !== request.scopeKey);
    filtered.push(request);
    desktopPendingShellLogRequests.set(windowId, filtered);
  }
  const s = win.setState.peek();
  if (!s.bottomTerminalOpen || s.activeMainTab !== 'chat') {
    win.setState({
      bottomTerminalOpen: true,
      activeMainTab: 'chat',
    });
    win.schedulePersistLayout();
  }
}

export function hasPendingDesktopShellLogRequest(windowId: string): boolean {
  const queue = desktopPendingShellLogRequests.get(windowId);
  return Boolean(queue && queue.length > 0);
}

export function subscribeDesktopShellLogRequests(
  windowId: string,
  listener: DesktopShellLogListener,
): () => void {
  let set = desktopShellLogListeners.get(windowId);
  if (!set) {
    set = new Set();
    desktopShellLogListeners.set(windowId, set);
  }
  set.add(listener);
  const pending = desktopPendingShellLogRequests.get(windowId);
  if (pending && pending.length > 0) {
    desktopPendingShellLogRequests.delete(windowId);
    for (const req of pending) {
      try {
        listener(req);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
  return () => {
    const current = desktopShellLogListeners.get(windowId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) desktopShellLogListeners.delete(windowId);
  };
}

export type DesktopComposerPathInsert = Readonly<{
  path: string;
  directory?: boolean;
}>;

type DesktopComposerPathInsertListener = (entry: DesktopComposerPathInsert) => boolean;
const desktopComposerPathInsertListeners = new Map<string, Set<DesktopComposerPathInsertListener>>();

export function desktopInsertComposerPath(
  entry: DesktopComposerPathInsert,
  windowId?: string,
): boolean {
  const targetWindowId = windowId?.trim() || resolveDesktopWindowState().windowId;
  const listeners = desktopComposerPathInsertListeners.get(targetWindowId);
  if (!listeners || listeners.size === 0) return false;
  for (const listener of [...listeners]) {
    try {
      if (listener(entry)) return true;
    } catch {
      // Isolate subscriber errors.
    }
  }
  return false;
}

export function subscribeDesktopComposerPathInserts(
  windowId: string,
  listener: DesktopComposerPathInsertListener,
): () => void {
  let set = desktopComposerPathInsertListeners.get(windowId);
  if (!set) {
    set = new Set();
    desktopComposerPathInsertListeners.set(windowId, set);
  }
  set.add(listener);
  return () => {
    const current = desktopComposerPathInsertListeners.get(windowId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) desktopComposerPathInsertListeners.delete(windowId);
  };
}

export function desktopToggleBottomTerminal() {
  const next = !untracked(desktopState.bottomTerminalOpen);
  setDesktopState({
    bottomTerminalOpen: next,
    ...(!next ? { bottomTerminalExpanded: false } : { activeMainTab: 'chat' }),
  });
  schedulePersistDesktopLayout();
}

export function desktopWorkStatusFits(viewportWidth: number): boolean {
  if (desktopState.contextPanelOpen()) return false;
  if (nshModule.platform.os !== 'windows') return viewportWidth >= 1440;
  const sidebar = desktopState.sidebarOpen() ? desktopState.sidebarWidth() : 0;
  return viewportWidth - sidebar >= DESKTOP_CHAT_COLUMN_MAX_WIDTH + DESKTOP_WORK_STATUS_RESERVE;
}

export function desktopToggleWorkStatus(fits: boolean) {
  const s = setDesktopState.peek();
  setDesktopState(
    !fits
      ? { workStatusPanelEnabled: true, workStatusOverlayOpen: !s.workStatusOverlayOpen }
      : { workStatusOverlayOpen: false, workStatusPanelEnabled: !s.workStatusPanelEnabled },
  );
  schedulePersistDesktopLayout();
}

export function desktopSetPromptNavigatorPanelOpen(open: boolean) {
  if (untracked(desktopState.promptNavigatorPanelOpen) === open) return;
  setDesktopState({ promptNavigatorPanelOpen: open });
}

export function desktopTogglePromptNavigatorPanel() {
  setDesktopState({ promptNavigatorPanelOpen: !untracked(desktopState.promptNavigatorPanelOpen) });
}

export function desktopSetPromptNavigatorEnabled(enabled: boolean) {
  setDesktopState({
    promptNavigatorEnabled: enabled,
    ...(enabled ? {} : { promptNavigatorPanelOpen: false }),
  });
  schedulePersistDesktopLayout();
}

function toggleExclusiveContextTab(tab: DesktopContextTab) {
  const s = setDesktopState.peek();
  if (s.contextPanelOpen && s.activeContextTabId === tab.id) {
    setDesktopState({ contextPanelOpen: false, contextPanelExpanded: false });
    schedulePersistDesktopLayout();
    return;
  }
  desktopOpenContextTab(tab);
}

let browserNavigationSeq = 0;

export function desktopOpenBrowserTab(
  directory: string,
  title: string,
  url: string,
  remote?: RemoteRuntimeTarget,
) {
  const trimmed = url.trim();
  const id = `browser:${directory || 'default'}`;
  const existing = untracked(desktopState.contextTabs).find(
    item => item.id === id && item.kind === 'browser',
  ) as DesktopBrowserContextTab | undefined;
  const resolvedUrl = trimmed || existing?.url || undefined;
  const resolvedRemote = remote ?? existing?.remote;
  desktopOpenContextTab(
    shake({
      id,
      kind: 'browser',
      title: title || existing?.title || 'Browser',
      directory,
      url: resolvedUrl,
      remote: resolvedRemote,
      navigationNonce: ++browserNavigationSeq,
    }),
  );
}

export function desktopToggleBrowserTab(
  directory: string,
  title: string,
  url?: string,
  remote?: RemoteRuntimeTarget,
) {
  const id = `browser:${directory || 'default'}`;
  const existing = untracked(desktopState.contextTabs).find(
    item => item.id === id && item.kind === 'browser',
  ) as DesktopBrowserContextTab | undefined;
  toggleExclusiveContextTab(
    shake({
      id,
      kind: 'browser',
      title,
      directory,
      url: url || existing?.url || undefined,
      remote: remote ?? existing?.remote,
    }),
  );
}

export function desktopToggleContextUsageTab(sessionId: string, directory: string, title: string) {
  toggleExclusiveContextTab({
    id: `context:${sessionId}`,
    kind: 'context',
    title,
    sessionId,
    directory,
  });
}

export function desktopToggleProjectCollapsed(projectId: string) {
  desktopConfigureDisclosureLayout(200);
  desktopCollapsedProjectKeys.toggle(projectId);
  schedulePersistDesktopLayout();
}

export function desktopHasOpenModal(): boolean {
  return (
    desktopState.settingsOpen() ||
    desktopState.commandPaletteOpen() ||
    desktopState.shortcutsHelpOpen() ||
    desktopState.addProjectDialogOpen() ||
    desktopState.addConnectionDialogOpen() ||
    desktopState.addDeviceDialogOpen()
  );
}

const CLOSED_MODALS: Partial<DesktopStateFields> = {
  settingsOpen: false,
  commandPaletteOpen: false,
  shortcutsHelpOpen: false,
  addProjectDialogOpen: false,
  addConnectionDialogOpen: false,
  addDeviceDialogOpen: false,
  sessionSwitcherOpen: false,
  servicesMenuOpen: false,
};

export function desktopCloseAllModals() {
  setDesktopState({ ...CLOSED_MODALS, workStatusOverlayOpen: false, promptNavigatorPanelOpen: false });
}

export function desktopOpenCommandPalette(open?: boolean) {
  const next = open ?? !untracked(desktopState.commandPaletteOpen);
  setDesktopState(next ? { ...CLOSED_MODALS, commandPaletteOpen: true } : { commandPaletteOpen: false });
}

export function desktopOpenShortcutsHelp(open?: boolean) {
  const next = open ?? !untracked(desktopState.shortcutsHelpOpen);
  setDesktopState(next ? { ...CLOSED_MODALS, shortcutsHelpOpen: true } : { shortcutsHelpOpen: false });
}

export function desktopOpenAddProject() {
  setDesktopState({ ...CLOSED_MODALS, addProjectDialogOpen: true });
}

export function desktopOpenAddConnection() {
  setDesktopState({ ...CLOSED_MODALS, addConnectionDialogOpen: true });
}

export function desktopOpenSetupTour(open = true) {
  setDesktopState({ setupTourOpen: open });
}

export function desktopOpenSettings(route: SettingsRoute = { page: 'general' }) {
  const normalizedPage = normalizeSettingsPage(route.page, {
    hasEntity: Boolean(route.entity),
    create: Boolean(route.create),
  });
  setDesktopState({
    ...CLOSED_MODALS,
    workStatusOverlayOpen: false,
    promptNavigatorPanelOpen: false,
    settingsRoute: normalizedPage === route.page ? route : { ...route, page: normalizedPage },
    settingsOpen: true,
  });
}

export function desktopOpenAddDevice() {
  setDesktopState({
    ...CLOSED_MODALS,
    workStatusOverlayOpen: false,
    promptNavigatorPanelOpen: false,
    settingsRoute: { page: 'instances' },
    settingsOpen: true,
    addDeviceDialogOpen: true,
  });
}

export function desktopCurrentDirectory(projects: readonly Project[]): string {
  const chat = desktopState.activeChat();
  if (chat?.directory) return chat.directory;
  if (desktopState.draftDirectory()) return desktopState.draftDirectory();
  const activeId = desktopState.activeProjectId();
  const byId = activeId ? projects.find(p => p.id === activeId) : undefined;
  return byId?.path ?? projects[0]?.path ?? '';
}

export function desktopResetForHostSwitch() {
  const win = resolveDesktopWindowState();
  win.sessionWorkspaceSnapshots.clear();
  for (const hooks of desktopLifecycleHooks) {
    try {
      hooks.onHostReset?.(win.windowId);
    } catch {
      // Ignore listener reset errors.
    }
  }
  win.setState({
    activeMainTab: 'chat',
    activeChat: null,
    navPreviewChat: null,
    newSessionDraftOpen: true,
    draftProject: null,
    draftRemoteProject: null,
    draftDirectory: '',
    draftDirectoryExplicit: false,
    draftSourceSessionId: null,
    lastSessionDirectory: '',
    lastDraftTarget: null,
    activeProjectId: null,
    contextPanelOpen: false,
    contextPanelExpanded: false,
    contextTabs: [],
    activeContextTabId: null,
    codeNavBackStack: [],
    codeNavForwardStack: [],
    latestTurnChanges: null,
    bottomTerminalOpen: false,
    bottomTerminalExpanded: false,
    activePluginPageKey: null,
    guiPluginPages: [],
    guiPluginShortcuts: [],
    guiPluginsEnabledCount: 0,
    guiPluginsLoading: false,
    guiWorkStatusScope: null,
    guiWorkStatusPluginIds: [],
    selectedAssistantId: null,
    selectedScheduleTask: null,
    editingScheduleTask: null,
    creatingScheduleTask: false,
    editingBot: null,
    creatingBot: false,
    sessionSwitcherOpen: false,
    servicesMenuOpen: false,
    workStatusOverlayOpen: false,
    promptNavigatorPanelOpen: false,
    renamingSessionId: null,
    renameDraft: '',
    sidebarEnterRenameTarget: null,
    pendingFocusMessage: null,
    pendingComposerFocus: null,
  });
  win.schedulePersistLayout();
}

// ---- Desktop GUI Plugin Host Bridge (pure TypeScript for Vitest + NSH runtime) ----

export type DesktopGuiPluginPhase =
  | 'loading'
  | 'mounted'
  | 'source'
  | 'unmatched'
  | 'error'
  | 'closed';

export type DesktopGuiPluginBridgeIntent =
  | { kind: 'catalog'; directory?: string }
  | { kind: 'work-status'; directory?: string; pluginIds?: readonly string[] }
  | { kind: 'page'; pageKey: string; directory?: string }
  | { kind: 'file'; path: string; directory: string; sessionId?: string };

export type DesktopGuiWireResponse = Readonly<{
  status: number;
  mime: string;
  base64: string;
  headers?: Readonly<Record<string, string>>;
}>;

export type DesktopPluginIconName = keyof typeof iconSpriteData;

const PLUGIN_ICON_ALIASES: Record<string, DesktopPluginIconName> = {
  globe: 'global',
  server: 'server',
  'circle-check': 'checkbox-circle',
  'circle-x': 'close-circle',
  'window-analytics': 'bar-chart-box',
};

export function resolveDesktopPluginIcon(name?: string): DesktopPluginIconName {
  if (!name) return 'apps-2-ai';
  if (Object.hasOwn(PLUGIN_ICON_ALIASES, name)) return PLUGIN_ICON_ALIASES[name]!;
  return Object.hasOwn(iconSpriteData, name) ? (name as DesktopPluginIconName) : 'apps-2-ai';
}

const VALID_GUI_PHASES = new Set<DesktopGuiPluginPhase>([
  'loading',
  'mounted',
  'source',
  'unmatched',
  'error',
  'closed',
]);

/** Pure host-side handler for the NSH `<WebView>` `window.nsh.postMessage` GUI plugin bridge. */
export function createDesktopGuiPluginBridgeHandler(options: {
  scope: RuntimeScope;
  owner: string;
  intent: DesktopGuiPluginBridgeIntent;
  isCurrent?(): boolean;
  getThemeContext(): { locale: string; mode: 'light' | 'dark'; themeCSS: string };
  getLabels(): { loading: string; failed: string; retry: string; source: string; preview: string };
  getInitialWorkStatus?(): GuiWorkStatusWireInput;
  sendRequest(
    wire: GuiPluginWireRequest,
    scope: RuntimeScope,
  ): Promise<DesktopGuiWireResponse>;
  onBootstrap?(): void;
  onState?(phase: DesktopGuiPluginPhase): void;
  onCatalog?(catalog: {
    apps: readonly GuiApp[];
    enabledPluginCount: number;
    fileExtensions?: readonly string[];
    providerIcons?: readonly import('./gui-plugin-preview').GuiProviderIcon[];
    hasWorkStatus: boolean;
    workStatusPluginIds: readonly string[];
    commandShortcuts?: readonly GuiPluginCommandShortcut[];
    pluginThemes?: readonly Theme[];
    chromeDecorations?: readonly GuiChromeDecoration[];
    pluginBranding?: readonly GuiWireBranding[];
  }): void;
  onResize?(height: number): void;
  nativePreviewControls?: boolean;
  onPreviewActions?(actions: GuiPreviewActionWire[]): void;
  onSwrRead?(key: string): { state: 'fresh' | 'stale'; status: number; contentType: string; body: string } | null;
  onSwrWrite?(key: string, entry: { status: number; contentType: string; body: string }): boolean;
  onDevice?(method: string, input: Record<string, unknown>): Promise<unknown>;
}) {
  const capturedScope = runtimeScopeFrom(options.scope);
  if (!capturedScope) throw new Error('scope_required');
  const scope: RuntimeScope = capturedScope;
  const cancelledIds = new Set<string>();
  let disposed = false;
  const isCurrent = () => !disposed && (options.isCurrent?.() ?? true);

  function buildIntentPayload(): Record<string, unknown> {
    if (options.intent.kind === 'catalog') {
      return {
        expectedHost: scope,
        owner: options.owner,
        kind: 'catalog',
        inventoryOnly: false,
        ...(options.intent.directory ? { directory: options.intent.directory } : {}),
      };
    }
    if (options.intent.kind === 'work-status') {
      return {
        expectedHost: scope,
        owner: options.owner,
        kind: options.intent.kind,
        ...(options.intent.directory ? { directory: options.intent.directory } : {}),
        ...(options.intent.pluginIds?.length ? { pluginIds: [...options.intent.pluginIds] } : {}),
      };
    }
    if (options.intent.kind === 'page') {
      return {
        expectedHost: scope,
        owner: options.owner,
        kind: 'page',
        key: options.intent.pageKey,
        ...(options.intent.directory ? { directory: options.intent.directory } : {}),
      };
    }
    return {
      expectedHost: scope,
      owner: options.owner,
      kind: 'file',
      directory: options.intent.directory,
      path: options.intent.path,
      ...(options.intent.sessionId ? { sessionId: options.intent.sessionId } : {}),
    };
  }

  async function dispatchPayload(payload: Record<string, unknown>): Promise<unknown> {
    if (!isCurrent()) throw new Error('runtime_host_scope_stale');
    const name = typeof payload.name === 'string' ? payload.name : '';

    if (name === 'bootstrap') {
      options.onBootstrap?.();
      const theme = options.getThemeContext();
      const runtimeKey = nativeGuiRuntimeKey(scope);
      const preferenceKey = guiPreferencesKey(runtimeKey);
      const initialWorkStatus =
        options.intent.kind === 'work-status' ? options.getInitialWorkStatus?.() : undefined;
      return {
        intent: buildIntentPayload(),
        labels: options.getLabels(),
        runtimeKey,
        preferenceKey,
        locale: theme.locale,
        mode: theme.mode,
        themeCSS: theme.themeCSS,
        ...(initialWorkStatus ? { workStatus: initialWorkStatus } : {}),
        ...(options.nativePreviewControls ? { nativePreviewControls: true } : {}),
        // Desktop WebView allows both local loopback proxies and arbitrary http/https external iframes.
        network: { ready: true },
      };
    }

    if (name === 'intent') {
      return { expectedHost: scope, owner: options.owner };
    }

    const msgScope = runtimeScopeFrom(payload.expectedHost);
    if (!msgScope || !sameRuntimeScope(msgScope, scope)) {
      throw new Error('runtime_host_scope_stale');
    }

    if (name === 'request') {
      const reqId = typeof payload.id === 'string' ? payload.id : '';
      const rawInput = record(payload.input);
      const wire = validateGuiPluginWireRequest({
        method: typeof rawInput.method === 'string' ? rawInput.method : '',
        route: typeof rawInput.route === 'string' ? rawInput.route : '',
        headers:
          rawInput.headers && typeof rawInput.headers === 'object' && !Array.isArray(rawInput.headers)
            ? (rawInput.headers as Record<string, string>)
            : {},
        ...(typeof rawInput.body === 'string' ? { body: rawInput.body } : {}),
      });
      if (reqId && cancelledIds.has(reqId)) {
        throw new Error('GUI_PLUGIN_ABORTED');
      }
      const res = await options.sendRequest(wire, scope);
      if (!isCurrent() || (reqId && cancelledIds.has(reqId))) {
        throw new Error('GUI_PLUGIN_ABORTED');
      }
      return {
        status: res.status,
        mime: res.mime,
        headers: res.headers ?? {},
        base64: res.base64,
      };
    }

    if (name === 'cancel') {
      const reqId = typeof payload.id === 'string' ? payload.id : '';
      if (reqId) cancelledIds.add(reqId);
      return true;
    }

    if (name === 'state') {
      const phase = typeof payload.phase === 'string' ? payload.phase : '';
      if (!VALID_GUI_PHASES.has(phase as DesktopGuiPluginPhase)) {
        throw new Error('GUI_PLUGIN_INVALID_STATE');
      }
      options.onState?.(phase as DesktopGuiPluginPhase);
      return true;
    }

    if (name === 'catalog') {
      if (options.intent.kind !== 'catalog' || (payload.hasWorkStatus !== undefined && typeof payload.hasWorkStatus !== 'boolean')) {
        throw new Error('GUI_PLUGIN_INVALID_INPUT');
      }
      let workStatusPluginIds: string[] = [];
      if (payload.workStatusPluginIds !== undefined) {
        if (!Array.isArray(payload.workStatusPluginIds) || payload.workStatusPluginIds.length > 64) {
          throw new Error('GUI_PLUGIN_INVALID_INPUT');
        }
        const seenIds = new Set<string>();
        for (const item of payload.workStatusPluginIds) {
          if (typeof item !== 'string' || !item || item.length > 1024 || seenIds.has(item)) {
            throw new Error('GUI_PLUGIN_INVALID_INPUT');
          }
          seenIds.add(item);
          workStatusPluginIds.push(item);
        }
      }
      const parsed = readGuiAppCatalog({
        apps: payload.apps,
        enabledPluginCount: payload.enabledPluginCount,
        ...(payload.fileExtensions !== undefined ? { fileExtensions: payload.fileExtensions } : {}),
        ...(payload.providerIcons !== undefined ? { providerIcons: payload.providerIcons } : {}),
      });
      let commandShortcuts: readonly GuiPluginCommandShortcut[] | undefined;
      if (payload.commandShortcuts !== undefined) {
        const validPageKeys = new Set(parsed.apps.map(app => app.key));
        commandShortcuts = readGuiPluginCommandShortcuts(payload.commandShortcuts, validPageKeys);
        if (commandShortcuts.length > 0 && parsed.enabledPluginCount === 0) {
          throw new Error('GUI_PLUGIN_INVALID_INPUT');
        }
      }
      let pluginThemes: readonly Theme[] | undefined;
      if (payload.pluginThemes !== undefined) {
        if (!Array.isArray(payload.pluginThemes) || payload.pluginThemes.length > 128) {
          throw new Error('GUI_PLUGIN_INVALID_INPUT');
        }
        const validThemes = payload.pluginThemes.filter(isValidTheme);
        if (validThemes.length > 0 && parsed.enabledPluginCount === 0) {
          throw new Error('GUI_PLUGIN_INVALID_INPUT');
        }
        pluginThemes = Object.freeze(validThemes);
      }
      let chromeDecorations: readonly GuiChromeDecoration[] | undefined;
      if (payload.chromeDecorations !== undefined) {
        chromeDecorations = readGuiChromeDecorations(payload.chromeDecorations);
        if (chromeDecorations.length > 0 && parsed.enabledPluginCount === 0) {
          throw new Error('GUI_PLUGIN_INVALID_INPUT');
        }
      }
      let pluginBranding: readonly GuiWireBranding[] | undefined;
      if (payload.pluginBranding !== undefined) {
        pluginBranding = readGuiBranding(payload.pluginBranding);
        if (pluginBranding.length > 0 && parsed.enabledPluginCount === 0) {
          throw new Error('GUI_PLUGIN_INVALID_INPUT');
        }
      }
      const hasWorkStatus = parsed.enabledPluginCount > 0 && payload.hasWorkStatus === true;
      if (!hasWorkStatus) workStatusPluginIds = [];
      options.onCatalog?.({
        ...parsed,
        hasWorkStatus,
        workStatusPluginIds,
        ...(commandShortcuts !== undefined ? { commandShortcuts } : {}),
        ...(pluginThemes !== undefined ? { pluginThemes } : {}),
        ...(chromeDecorations !== undefined ? { chromeDecorations } : {}),
        ...(pluginBranding !== undefined ? { pluginBranding } : {}),
      });
      return true;
    }

    if (name === 'resize') {
      const height = payload.height;
      if (options.intent.kind !== 'work-status' || typeof height !== 'number' || !Number.isInteger(height) || height < 0 || height > 600) {
        throw new Error('GUI_PLUGIN_INVALID_INPUT');
      }
      options.onResize?.(height);
      return true;
    }

    if (name === 'previewActions') {
      if (options.intent.kind !== 'file' || !options.nativePreviewControls) {
        throw new Error('GUI_PLUGIN_INVALID_INPUT');
      }
      options.onPreviewActions?.(readGuiPreviewActions(payload.actions));
      return true;
    }

    if (name === 'swrRead') {
      const key = typeof payload.key === 'string' ? payload.key : '';
      if (options.intent.kind !== 'work-status' || !key || key.length > 1024) {
        throw new Error('GUI_PLUGIN_INVALID_INPUT');
      }
      return options.onSwrRead?.(key) ?? null;
    }

    if (name === 'swrWrite') {
      const key = typeof payload.key === 'string' ? payload.key : '';
      const status = payload.status;
      const contentType = typeof payload.contentType === 'string' ? payload.contentType : '';
      const body = typeof payload.body === 'string' ? payload.body : '';
      if (
        options.intent.kind !== 'work-status' ||
        !key ||
        key.length > 1024 ||
        status !== 200 ||
        contentType.length > 256 ||
        body.length > 262_144
      ) {
        throw new Error('GUI_PLUGIN_INVALID_INPUT');
      }
      return options.onSwrWrite?.(key, { status: 200, contentType, body }) ?? false;
    }

    if (name === 'device') {
      const method = typeof payload.method === 'string' ? payload.method : '';
      const input = record(payload.input);
      if (!options.onDevice) {
        return { ok: false, error: { code: 'GUI_PLUGIN_UNSUPPORTED' } };
      }
      try {
        const value = await options.onDevice(method, input);
        return { ok: true, value };
      } catch (err) {
        const code = err instanceof Error && err.message ? err.message : 'GUI_PLUGIN_FAILED';
        return { ok: false, error: { code } };
      }
    }

    throw new Error('GUI_PLUGIN_UNSUPPORTED');
  }

  return {
    async handleEnvelope(raw: string): Promise<string | null> {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return null;
      }
      const envelope = record(parsed);
      if (envelope.__yuriGuiPort !== 1 || typeof envelope.callId !== 'number') {
        return null;
      }
      const callId = envelope.callId;
      const payload = record(envelope.payload);
      try {
        const value = await dispatchPayload(payload);
        if (!isCurrent()) return null;
        return JSON.stringify({ __yuriGuiPort: 1, callId, ok: true, value });
      } catch (err) {
        if (!isCurrent()) return null;
        const message = err instanceof Error ? err.message : String(err);
        return JSON.stringify({ __yuriGuiPort: 1, callId, ok: false, error: message });
      }
    },
    dispose() {
      disposed = true;
      cancelledIds.clear();
    },
  };
}
