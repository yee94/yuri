import { batch, Storage, untracked, type Signal } from 'nsh';
import { createKeySet, createStore, type StoreUpdater } from './kit/store';
import { iconSpriteData } from '../ui/src/components/icon/sprite';
import { guiPreferencesKey } from '../ui/src/lib/gui-plugins/preferences';
import { nativeGuiRuntimeKey } from './gui-plugin-native-context';
import { readGuiAppCatalog, type GuiApp } from './gui-plugin-preview';
import {
  validateGuiPluginWireRequest,
  type GuiPluginWireRequest,
} from './gui-plugin-transport';
import { record, type ChatTarget, type Project, type Row, type Session } from './model';
import type { ChangesSource } from './chat-changes-model';
import type { RemoteRuntimeTarget } from './runtime';
import { runtimeScopeFrom, sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import type { SettingsRoute } from './settings';
import type { UsageInsightsSegment } from './usage-insights-core';
import { desktopConfigureDisclosureLayout } from './desktop-motion';
import type { DesktopLastDraftTarget } from './desktop-draft-target';
import { DESKTOP_GEOMETRY } from './desktop-theme';

export type DesktopMainTab = 'chat' | 'assistant' | 'schedule' | 'usage' | 'plugin';
export type DesktopSidebarView = 'tasks' | 'projects';
export type DesktopRightSidebarTab = 'files' | 'git';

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

export type DesktopContextTab =
  | { id: string; kind: 'file'; title: string; directory: string; path: string }
  | DesktopDiffContextTab
  | { id: string; kind: 'context'; title: string; sessionId: string; directory: string }
  | { id: string; kind: 'browser'; title: string; directory: string; url?: string }
  | { id: string; kind: 'btw'; title: string; sessionId: string; directory: string }
  | { id: string; kind: 'chat'; title: string; target: ChatTarget };

export type DesktopServicesTab = 'instance' | 'usage' | 'mcp';

const STORAGE_KEY = 'yuri.nsh.desktop.layout.v1';
const LAST_DRAFT_TARGET_STORAGE_KEY = 'yuri.nsh.desktop.lastDraftTarget.v1';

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

type PersistedDesktopLayout = {
  sidebarOpen?: boolean;
  sidebarWidth?: number;
  sidebarView?: DesktopSidebarView;
  contextPanelOpen?: boolean;
  contextPanelWidth?: number;
  rightSidebarOpen?: boolean;
  rightSidebarTab?: DesktopRightSidebarTab;
  rightSidebarWidth?: number;
  bottomTerminalOpen?: boolean;
  bottomTerminalHeight?: number;
  workStatusPanelEnabled?: boolean;
  collapsedProjects?: string[];
  pinnedSessionIds?: string[];
  zoomFactor?: number;
};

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

const [rawDesktopState, setRawDesktopState] = createStore({
  // Primary navigation (Electron MainLayout)
  activeMainTab: 'chat' as DesktopMainTab,
  activeChat: null as ChatTarget | null,
  newSessionDraftOpen: true,
  draftProject: null as Project | null,
  draftDirectory: '',
  draftDirectoryExplicit: false,
  draftSourceSessionId: null as string | null,
  lastSessionDirectory: '',
  lastDraftTarget: null as DesktopLastDraftTarget | null,
  activeProjectId: null as string | null,

  // Left sidebar
  sidebarOpen: true,
  sidebarWidth: DESKTOP_GEOMETRY.sidebarDefaultWidth as number,
  sidebarView: 'projects' as DesktopSidebarView,
  sidebarSearchOpen: false,
  sidebarSearchQuery: '',
  collapsedProjects: new Set<string>(),
  pinnedSessionIds: new Set<string>(),
  settledShelfOpen: false,

  // Right workbench (ContextPanel + inner RightSidebar)
  contextPanelOpen: false,
  contextPanelExpanded: false,
  contextPanelWidth: DESKTOP_GEOMETRY.contextPanelDefaultWidth as number,
  contextTabs: [] as DesktopContextTab[],
  activeContextTabId: null as string | null,
  rightSidebarOpen: true,
  rightSidebarTab: 'files' as DesktopRightSidebarTab,
  rightSidebarWidth: DESKTOP_GEOMETRY.rightSidebarDefaultWidth as number,
  latestTurnChanges: null as Extract<ChangesSource, { kind: 'turn' }> | null,
  gitStatusRevision: 0,

  // Bottom Terminal Dock
  bottomTerminalOpen: false,
  bottomTerminalExpanded: false,
  bottomTerminalHeight: DESKTOP_GEOMETRY.bottomTerminalDefaultHeight as number,

  // Work-status column / overlay (aligned with Electron WorkStatusPanel)
  workStatusPanelEnabled: true,
  workStatusOverlayOpen: false,

  // Desktop viewport zoom (aligned with Electron Cmd+ / Cmd- / Cmd+0)
  zoomFactor: DESKTOP_ZOOM_DEFAULT as number,

  // Exclusive view selections
  activePluginPageKey: null as string | null,
  usageInsightsTab: 'overview' as UsageInsightsSegment,
  selectedAssistantId: null as string | null,
  selectedScheduleTask: null as Row | null,
  creatingScheduleTask: false,
  editingBot: null as Row | null,
  creatingBot: false,

  // Modals & Popovers
  settingsOpen: false,
  settingsRoute: { page: 'appearance' } as SettingsRoute,
  commandPaletteOpen: false,
  shortcutsHelpOpen: false,
  servicesMenuOpen: false,
  servicesTab: 'instance' as DesktopServicesTab,
  addProjectDialogOpen: false,
  addConnectionDialogOpen: false,
  sessionSwitcherOpen: false,

  // Session actions feedback
  renamingSessionId: null as string | null,
  renameDraft: '',
  toast: null as { title: string; kind: 'success' | 'error' | 'info' } | null,
  sessionSyncRevision: {} as Record<string, number>,
});

type DesktopStateFields = ReturnType<typeof setRawDesktopState.peek>;
const rawDesktopSignals = rawDesktopState as unknown as SignalStore<DesktopStateFields>;
const collapsedMirror = createMirroredKeySet(rawDesktopSignals.collapsedProjects);
const pinnedMirror = createMirroredKeySet(rawDesktopSignals.pinnedSessionIds);

export const desktopCollapsedProjectKeys = collapsedMirror.keySet;
export const desktopPinnedSessionKeys = pinnedMirror.keySet;

export const desktopState: SignalStore<DesktopStateFields> = {
  ...rawDesktopSignals,
  collapsedProjects: collapsedMirror.signal,
  pinnedSessionIds: pinnedMirror.signal,
};

export const setDesktopState = ((
  keyOrPartial: keyof DesktopStateFields | Partial<DesktopStateFields> | ((prev: DesktopStateFields) => Partial<DesktopStateFields>),
  value?: unknown,
) => {
  const prevCollapsed = untracked(rawDesktopState.collapsedProjects);
  const prevPinned = untracked(rawDesktopState.pinnedSessionIds);
  if (typeof keyOrPartial === 'string') {
    (setRawDesktopState as (k: keyof DesktopStateFields, v: unknown) => void)(keyOrPartial, value);
  } else {
    setRawDesktopState(keyOrPartial);
  }
  const nextCollapsed = untracked(rawDesktopState.collapsedProjects);
  const nextPinned = untracked(rawDesktopState.pinnedSessionIds);
  if (nextCollapsed !== prevCollapsed) collapsedMirror.syncFromExternal(nextCollapsed);
  if (nextPinned !== prevPinned) pinnedMirror.syncFromExternal(nextPinned);
}) as StoreUpdater<DesktopStateFields>;
setDesktopState.reset = (next?: Partial<DesktopStateFields>) => {
  setRawDesktopState.reset(next);
  collapsedMirror.syncFromExternal(untracked(rawDesktopState.collapsedProjects));
  pinnedMirror.syncFromExternal(untracked(rawDesktopState.pinnedSessionIds));
};
setDesktopState.peek = setRawDesktopState.peek;

function invalidateDesktopQueries(matcher: (key: readonly unknown[]) => boolean) {
  void import('./kit/query')
    .then(mod => mod.queryClient.invalidateQueries(matcher))
    .catch(() => {});
}

const toastTimer = createModuleTimeout();

export function desktopShowToast(
  title: string,
  kind: 'success' | 'error' | 'info' = 'info',
) {
  setDesktopState('toast', { title, kind });
  toastTimer.schedule(() => setDesktopState('toast', null), 3200);
}

export function desktopDismissToast() {
  toastTimer.clear();
  setDesktopState('toast', null);
}

export function desktopBumpSessionSync(sessionId: string) {
  setDesktopState('sessionSyncRevision', prev => ({
    ...prev,
    [sessionId]: (prev[sessionId] ?? 0) + 1,
  }));
  invalidateDesktopQueries(key => key.includes(sessionId));
}

const persistDesktopLayout = createModuleDebounce(() => {
  const s = setDesktopState.peek();
  const payload: PersistedDesktopLayout = {
    sidebarOpen: s.sidebarOpen,
    sidebarWidth: s.sidebarWidth,
    sidebarView: s.sidebarView,
    contextPanelOpen: s.contextPanelOpen,
    contextPanelWidth: s.contextPanelWidth,
    rightSidebarOpen: s.rightSidebarOpen,
    rightSidebarTab: s.rightSidebarTab,
    rightSidebarWidth: s.rightSidebarWidth,
    bottomTerminalOpen: s.bottomTerminalOpen,
    bottomTerminalHeight: s.bottomTerminalHeight,
    workStatusPanelEnabled: s.workStatusPanelEnabled,
    collapsedProjects: [...untracked(desktopCollapsedProjectKeys.values)],
    pinnedSessionIds: [...untracked(desktopPinnedSessionKeys.values)],
    zoomFactor: s.zoomFactor,
  };
  void Storage.setItem(STORAGE_KEY, JSON.stringify(payload)).catch(() => {});
}, 200);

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
  persistDesktopLayout.run();
}

let layoutHydrating = 0;

/** True while `hydrateDesktopLayout` is restoring persisted panel state on startup. */
export function isDesktopLayoutHydrating(): boolean {
  return layoutHydrating > 0;
}

export function desktopSetLastDraftTarget(target: DesktopLastDraftTarget | null) {
  const prev = untracked(desktopState.lastDraftTarget);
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
  setDesktopState('lastDraftTarget', next);
  if (next) {
    void Storage.setItem(LAST_DRAFT_TARGET_STORAGE_KEY, JSON.stringify(next)).catch(() => {});
  }
}

export async function hydrateDesktopLayout() {
  try {
    const [raw, rawDraftTarget] = await Promise.all([
      Storage.getItem(STORAGE_KEY),
      Storage.getItem(LAST_DRAFT_TARGET_STORAGE_KEY),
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
      if (typeof data.bottomTerminalOpen === 'boolean') patch.bottomTerminalOpen = data.bottomTerminalOpen;
      if (typeof data.workStatusPanelEnabled === 'boolean') patch.workStatusPanelEnabled = data.workStatusPanelEnabled;
      if (typeof data.bottomTerminalHeight === 'number') {
        patch.bottomTerminalHeight = clamp(data.bottomTerminalHeight, DESKTOP_GEOMETRY.bottomTerminalMinHeight, DESKTOP_GEOMETRY.bottomTerminalMaxHeight);
      }
      if (Array.isArray(data.collapsedProjects)) {
        patch.collapsedProjects = new Set(data.collapsedProjects.filter((v): v is string => typeof v === 'string'));
      }
      if (Array.isArray(data.pinnedSessionIds)) {
        patch.pinnedSessionIds = new Set(data.pinnedSessionIds.filter((v): v is string => typeof v === 'string'));
      }
      if (typeof data.zoomFactor === 'number') {
        patch.zoomFactor = clampDesktopZoomFactor(data.zoomFactor);
      }
    }
    if (Object.keys(patch).length === 0) return;
    layoutHydrating++;
    try {
      setDesktopState(patch);
    } finally {
      layoutHydrating--;
    }
  } catch {
    // Ignore malformed persisted layout state.
  }
}

export function desktopOpenSession(session: Session | ChatTarget) {
  const target: ChatTarget = 'kind' in session ? session : { ...session, kind: 'session' };
  setDesktopState({
    activeMainTab: 'chat',
    newSessionDraftOpen: false,
    activeChat: target,
    draftSourceSessionId: null,
    ...(target.kind === 'session' && !target.remote && target.directory ? { lastSessionDirectory: target.directory } : {}),
    sessionSwitcherOpen: false,
    commandPaletteOpen: false,
  });
}

export function desktopOpenNewSession(project?: Project | null, directory?: string) {
  const prevChat = untracked(desktopState.activeChat);
  const patch: Partial<DesktopStateFields> = {
    activeMainTab: 'chat',
    activeChat: null,
    newSessionDraftOpen: true,
    sessionSwitcherOpen: false,
    commandPaletteOpen: false,
  };
  if (project !== undefined) {
    patch.draftProject = project;
    patch.draftSourceSessionId = null;
    if (project) patch.activeProjectId = project.id;
    if (directory !== undefined) {
      patch.draftDirectory = directory;
      patch.draftDirectoryExplicit = Boolean(directory);
    } else {
      patch.draftDirectory = project ? project.path : '';
      patch.draftDirectoryExplicit = false;
    }
  } else if (directory !== undefined) {
    patch.draftProject = null;
    patch.draftSourceSessionId = null;
    patch.draftDirectory = directory;
    patch.draftDirectoryExplicit = Boolean(directory);
  } else if (prevChat?.kind === 'session' && !prevChat.remote && prevChat.directory) {
    // Align with Electron openNewSessionDraft: live conversation directory
    // (including worktree/branch checkout) wins over stale draft/active project.
    patch.draftProject = null;
    patch.draftSourceSessionId = prevChat.id;
    patch.draftDirectory = prevChat.directory;
    patch.draftDirectoryExplicit = true;
  } else if (!untracked(desktopState.draftDirectory) && !untracked(desktopState.draftProject)) {
    const fallbackSessionDir = untracked(desktopState.lastSessionDirectory);
    if (fallbackSessionDir) {
      patch.draftProject = null;
      patch.draftSourceSessionId = null;
      patch.draftDirectory = fallbackSessionDir;
      patch.draftDirectoryExplicit = true;
    }
  }
  setDesktopState(patch);
}

export function desktopOpenMainTab(tab: DesktopMainTab) {
  setDesktopState({
    activeMainTab: tab,
    commandPaletteOpen: false,
    sessionSwitcherOpen: false,
  });
}

export function desktopOpenPluginPage(pageKey: string) {
  setDesktopState({
    activePluginPageKey: pageKey,
    activeMainTab: 'plugin',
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

export function desktopBumpGitStatus() {
  setDesktopState('gitStatusRevision', prev => prev + 1);
  invalidateDesktopQueries(key =>
    key.some(part => part === 'git' || part === 'git-status' || part === 'desktop-git' || part === 'changes'),
  );
}

export function desktopOpenFileDiff(
  directory: string,
  filePath: string,
  staged = false,
  remote?: RemoteRuntimeTarget,
) {
  const cleanPath = filePath.trim();
  if (!directory || !cleanPath) return;
  desktopOpenContextTab({
    id: `file-diff:${directory}:${cleanPath}:${staged ? 's' : 'u'}`,
    kind: 'diff',
    mode: 'file-diff',
    scope: staged ? 'staged' : 'working',
    title: diffBasename(cleanPath) || cleanPath,
    directory,
    path: cleanPath,
    staged,
    ...(remote ? { remote } : {}),
    navigationKey: ++diffNavigationSeq,
  });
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
  const next = [...existing];
  next[idx] = {
    ...current,
    scope,
    staged: scope === 'staged',
    navigationKey: ++diffNavigationSeq,
  };
  setDesktopState('contextTabs', next);
}

export function desktopOpenContextTab(tab: DesktopContextTab) {
  const existing = untracked(desktopState.contextTabs);
  const index = existing.findIndex(item => item.id === tab.id);
  const contextTabs =
    index >= 0
      ? existing.map((item, i) => (i === index ? tab : item))
      : [...(existing.length >= 12 ? existing.slice(existing.length - 11) : existing), tab];
  setDesktopState({
    contextTabs,
    activeContextTabId: tab.id,
    contextPanelOpen: true,
    activeMainTab: 'chat',
  });
  schedulePersistDesktopLayout();
}

export function desktopCloseContextTab(tabId: string) {
  const s = setDesktopState.peek();
  const remaining = s.contextTabs.filter(tab => tab.id !== tabId);
  const closePanel = remaining.length === 0 && !s.rightSidebarOpen;
  setDesktopState({
    contextTabs: remaining,
    ...(s.activeContextTabId === tabId ? { activeContextTabId: remaining.at(-1)?.id ?? null } : {}),
    ...(closePanel ? { contextPanelOpen: false, contextPanelExpanded: false } : {}),
  });
  schedulePersistDesktopLayout();
}

export function desktopOpenRightSidebar(tab: DesktopRightSidebarTab) {
  const s = setDesktopState.peek();
  const alreadyOpen = s.contextPanelOpen && s.rightSidebarOpen && s.rightSidebarTab === tab;
  if (alreadyOpen) {
    setDesktopState({
      rightSidebarOpen: false,
      ...(s.contextTabs.length === 0 ? { contextPanelOpen: false, contextPanelExpanded: false } : {}),
    });
  } else {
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

export function desktopToggleBottomTerminal() {
  const next = !untracked(desktopState.bottomTerminalOpen);
  setDesktopState({
    bottomTerminalOpen: next,
    ...(!next ? { bottomTerminalExpanded: false } : { activeMainTab: 'chat' }),
  });
  schedulePersistDesktopLayout();
}

export function desktopWorkStatusFits(viewportWidth: number): boolean {
  return viewportWidth >= 1440 && !desktopState.contextPanelOpen();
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

function toggleExclusiveContextTab(tab: DesktopContextTab) {
  const s = setDesktopState.peek();
  if (s.contextPanelOpen && s.activeContextTabId === tab.id) {
    setDesktopState({ contextPanelOpen: false, contextPanelExpanded: false });
    schedulePersistDesktopLayout();
    return;
  }
  desktopOpenContextTab(tab);
}

export function desktopToggleBrowserTab(directory: string, title: string, url?: string) {
  toggleExclusiveContextTab({
    id: `browser:${directory || 'default'}`,
    kind: 'browser',
    title,
    directory,
    ...(url ? { url } : {}),
  });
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

export function desktopToggleSessionPinned(sessionId: string) {
  desktopPinnedSessionKeys.toggle(sessionId);
  schedulePersistDesktopLayout();
}

export function desktopHasOpenModal(): boolean {
  return (
    desktopState.settingsOpen() ||
    desktopState.commandPaletteOpen() ||
    desktopState.shortcutsHelpOpen() ||
    desktopState.addProjectDialogOpen() ||
    desktopState.addConnectionDialogOpen()
  );
}

const CLOSED_MODALS: Partial<DesktopStateFields> = {
  settingsOpen: false,
  commandPaletteOpen: false,
  shortcutsHelpOpen: false,
  addProjectDialogOpen: false,
  addConnectionDialogOpen: false,
  sessionSwitcherOpen: false,
  servicesMenuOpen: false,
};

export function desktopCloseAllModals() {
  setDesktopState({ ...CLOSED_MODALS, workStatusOverlayOpen: false });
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

export function desktopOpenSettings(route: SettingsRoute = { page: 'appearance' }) {
  setDesktopState({
    ...CLOSED_MODALS,
    workStatusOverlayOpen: false,
    settingsRoute: route,
    settingsOpen: true,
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
  setDesktopState({
    activeMainTab: 'chat',
    activeChat: null,
    newSessionDraftOpen: true,
    draftProject: null,
    draftDirectory: '',
    draftDirectoryExplicit: false,
    draftSourceSessionId: null,
    lastSessionDirectory: '',
    lastDraftTarget: null,
    activeProjectId: null,
    contextTabs: [],
    activeContextTabId: null,
    activePluginPageKey: null,
    selectedAssistantId: null,
    selectedScheduleTask: null,
    creatingScheduleTask: false,
    editingBot: null,
    creatingBot: false,
    sessionSwitcherOpen: false,
    servicesMenuOpen: false,
    workStatusOverlayOpen: false,
    renamingSessionId: null,
    renameDraft: '',
  });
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
  getThemeContext(): { locale: string; mode: 'light' | 'dark'; themeCSS: string };
  getLabels(): { loading: string; failed: string; retry: string; source: string; preview: string };
  sendRequest(
    wire: GuiPluginWireRequest,
    scope: RuntimeScope,
  ): Promise<DesktopGuiWireResponse>;
  onState?(phase: DesktopGuiPluginPhase): void;
  onCatalog?(catalog: { apps: readonly GuiApp[]; enabledPluginCount: number }): void;
  onDevice?(method: string, input: Record<string, unknown>): Promise<unknown>;
}) {
  const capturedScope = runtimeScopeFrom(options.scope);
  if (!capturedScope) throw new Error('scope_required');
  const scope: RuntimeScope = capturedScope;
  const cancelledIds = new Set<string>();
  let disposed = false;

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
    if (disposed) throw new Error('runtime_host_scope_stale');
    const name = typeof payload.name === 'string' ? payload.name : '';

    if (name === 'bootstrap') {
      const theme = options.getThemeContext();
      const runtimeKey = nativeGuiRuntimeKey(scope);
      const preferenceKey = guiPreferencesKey(runtimeKey);
      return {
        intent: buildIntentPayload(),
        labels: options.getLabels(),
        runtimeKey,
        preferenceKey,
        locale: theme.locale,
        mode: theme.mode,
        themeCSS: theme.themeCSS,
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
      if (disposed || (reqId && cancelledIds.has(reqId))) {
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
      const parsed = readGuiAppCatalog({
        apps: payload.apps,
        enabledPluginCount: payload.enabledPluginCount,
      });
      options.onCatalog?.(parsed);
      return true;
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
        if (disposed) return null;
        return JSON.stringify({ __yuriGuiPort: 1, callId, ok: true, value });
      } catch (err) {
        if (disposed) return null;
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
