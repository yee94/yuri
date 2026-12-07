import { batch, signal, Storage } from 'nsh';
import { iconSpriteData } from '../ui/src/components/icon/sprite';
import { guiPreferencesKey } from '../ui/src/lib/gui-plugins/preferences';
import { nativeGuiRuntimeKey } from './gui-plugin-native-context';
import { readGuiAppCatalog, type GuiApp } from './gui-plugin-preview';
import {
  validateGuiPluginWireRequest,
  type GuiPluginWireRequest,
} from './gui-plugin-transport';
import { record, type ChatTarget, type Project, type Row, type Session } from './model';
import { runtimeScopeFrom, sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import type { SettingsRoute } from './settings';
import type { UsageInsightsSegment } from './usage-insights-core';
import { desktopConfigureDisclosureLayout, desktopConfigurePanelLayout } from './desktop-motion';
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

export type DesktopContextTab =
  | { id: string; kind: 'file'; title: string; directory: string; path: string }
  | { id: string; kind: 'diff'; title: string; directory: string; path?: string; staged?: boolean }
  | { id: string; kind: 'context'; title: string; sessionId: string; directory: string }
  | { id: string; kind: 'browser'; title: string; directory: string; url?: string }
  | { id: string; kind: 'btw'; title: string; sessionId: string; directory: string }
  | { id: string; kind: 'chat'; title: string; target: ChatTarget };

export type DesktopServicesTab = 'instance' | 'usage' | 'mcp';

const STORAGE_KEY = 'yuri.nsh.desktop.layout.v1';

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
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export const desktopState = {
  // Primary navigation (Electron MainLayout)
  activeMainTab: signal<DesktopMainTab>('chat'),
  activeChat: signal<ChatTarget | null>(null),
  newSessionDraftOpen: signal(true),
  draftProject: signal<Project | null>(null),
  draftDirectory: signal<string>(''),
  activeProjectId: signal<string | null>(null),

  // Left sidebar
  sidebarOpen: signal(true),
  sidebarWidth: signal<number>(DESKTOP_GEOMETRY.sidebarDefaultWidth),
  sidebarView: signal<DesktopSidebarView>('projects'),
  sidebarSearchOpen: signal(false),
  sidebarSearchQuery: signal(''),
  collapsedProjects: signal<Set<string>>(new Set()),
  pinnedSessionIds: signal<Set<string>>(new Set()),
  settledShelfOpen: signal(false),

  // Right workbench (ContextPanel + inner RightSidebar)
  contextPanelOpen: signal(false),
  contextPanelExpanded: signal(false),
  contextPanelWidth: signal<number>(DESKTOP_GEOMETRY.contextPanelDefaultWidth),
  contextTabs: signal<DesktopContextTab[]>([]),
  activeContextTabId: signal<string | null>(null),
  rightSidebarOpen: signal(true),
  rightSidebarTab: signal<DesktopRightSidebarTab>('files'),
  rightSidebarWidth: signal<number>(DESKTOP_GEOMETRY.rightSidebarDefaultWidth),

  // Bottom Terminal Dock
  bottomTerminalOpen: signal(false),
  bottomTerminalExpanded: signal(false),
  bottomTerminalHeight: signal<number>(DESKTOP_GEOMETRY.bottomTerminalDefaultHeight),

  // Work-status column / overlay (aligned with Electron WorkStatusPanel)
  workStatusPanelEnabled: signal(true),
  workStatusOverlayOpen: signal(false),

  // Exclusive view selections
  activePluginPageKey: signal<string | null>(null),
  usageInsightsTab: signal<UsageInsightsSegment>('overview'),
  selectedAssistantId: signal<string | null>(null),
  selectedScheduleTask: signal<Row | null>(null),
  creatingScheduleTask: signal(false),
  editingBot: signal<Row | null>(null),
  creatingBot: signal(false),

  // Modals & Popovers
  settingsOpen: signal(false),
  settingsRoute: signal<SettingsRoute>({ page: 'appearance' }),
  commandPaletteOpen: signal(false),
  shortcutsHelpOpen: signal(false),
  servicesMenuOpen: signal(false),
  servicesTab: signal<DesktopServicesTab>('instance'),
  addProjectDialogOpen: signal(false),
  addConnectionDialogOpen: signal(false),
  sessionSwitcherOpen: signal(false),

  // Session actions feedback
  renamingSessionId: signal<string | null>(null),
  renameDraft: signal(''),
  toast: signal<{ title: string; kind: 'success' | 'error' | 'info' } | null>(null),
  sessionSyncRevision: signal<Record<string, number>>({}),
};

let toastTimer: ReturnType<typeof setTimeout> | undefined;

export function desktopShowToast(
  title: string,
  kind: 'success' | 'error' | 'info' = 'info',
) {
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  desktopState.toast.set({ title, kind });
  toastTimer = setTimeout(() => {
    toastTimer = undefined;
    desktopState.toast.set(null);
  }, 3200);
}

export function desktopDismissToast() {
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  toastTimer = undefined;
  desktopState.toast.set(null);
}

export function desktopBumpSessionSync(sessionId: string) {
  const prev = desktopState.sessionSyncRevision();
  desktopState.sessionSyncRevision.set({
    ...prev,
    [sessionId]: (prev[sessionId] ?? 0) + 1,
  });
}

let persistTimer: ReturnType<typeof setTimeout> | undefined;

export function schedulePersistDesktopLayout() {
  if (persistTimer !== undefined) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = undefined;
    const payload: PersistedDesktopLayout = {
      sidebarOpen: desktopState.sidebarOpen(),
      sidebarWidth: desktopState.sidebarWidth(),
      sidebarView: desktopState.sidebarView(),
      contextPanelOpen: desktopState.contextPanelOpen(),
      contextPanelWidth: desktopState.contextPanelWidth(),
      rightSidebarOpen: desktopState.rightSidebarOpen(),
      rightSidebarTab: desktopState.rightSidebarTab(),
      rightSidebarWidth: desktopState.rightSidebarWidth(),
      bottomTerminalOpen: desktopState.bottomTerminalOpen(),
      bottomTerminalHeight: desktopState.bottomTerminalHeight(),
      workStatusPanelEnabled: desktopState.workStatusPanelEnabled(),
      collapsedProjects: [...desktopState.collapsedProjects()],
      pinnedSessionIds: [...desktopState.pinnedSessionIds()],
    };
    void Storage.setItem(STORAGE_KEY, JSON.stringify(payload)).catch(() => {});
  }, 200);
}

export async function hydrateDesktopLayout() {
  try {
    const raw = await Storage.getItem(STORAGE_KEY);
    if (!raw) return;
    const data = JSON.parse(raw) as PersistedDesktopLayout;
    batch(() => {
      if (typeof data.sidebarOpen === 'boolean') desktopState.sidebarOpen.set(data.sidebarOpen);
      if (typeof data.sidebarWidth === 'number') {
        desktopState.sidebarWidth.set(
          clamp(data.sidebarWidth, DESKTOP_GEOMETRY.sidebarMinWidth, DESKTOP_GEOMETRY.sidebarMaxWidth),
        );
      }
      if (data.sidebarView === 'tasks' || data.sidebarView === 'projects') {
        desktopState.sidebarView.set(data.sidebarView);
      }
      if (typeof data.contextPanelOpen === 'boolean') desktopState.contextPanelOpen.set(data.contextPanelOpen);
      if (typeof data.contextPanelWidth === 'number') {
        desktopState.contextPanelWidth.set(
          clamp(data.contextPanelWidth, DESKTOP_GEOMETRY.contextPanelMinWidth, DESKTOP_GEOMETRY.contextPanelMaxWidth),
        );
      }
      if (typeof data.rightSidebarOpen === 'boolean') desktopState.rightSidebarOpen.set(data.rightSidebarOpen);
      if (data.rightSidebarTab === 'files' || data.rightSidebarTab === 'git') {
        desktopState.rightSidebarTab.set(data.rightSidebarTab);
      }
      if (typeof data.rightSidebarWidth === 'number') {
        desktopState.rightSidebarWidth.set(
          clamp(data.rightSidebarWidth, DESKTOP_GEOMETRY.rightSidebarMinWidth, DESKTOP_GEOMETRY.rightSidebarMaxWidth),
        );
      }
      if (typeof data.bottomTerminalOpen === 'boolean') desktopState.bottomTerminalOpen.set(data.bottomTerminalOpen);
      if (typeof data.workStatusPanelEnabled === 'boolean') {
        desktopState.workStatusPanelEnabled.set(data.workStatusPanelEnabled);
      }
      if (typeof data.bottomTerminalHeight === 'number') {
        desktopState.bottomTerminalHeight.set(
          clamp(
            data.bottomTerminalHeight,
            DESKTOP_GEOMETRY.bottomTerminalMinHeight,
            DESKTOP_GEOMETRY.bottomTerminalMaxHeight,
          ),
        );
      }
      if (Array.isArray(data.collapsedProjects)) {
        desktopState.collapsedProjects.set(new Set(data.collapsedProjects.filter((v): v is string => typeof v === 'string')));
      }
      if (Array.isArray(data.pinnedSessionIds)) {
        desktopState.pinnedSessionIds.set(new Set(data.pinnedSessionIds.filter((v): v is string => typeof v === 'string')));
      }
    });
  } catch {
    // Ignore malformed persisted layout state.
  }
}

export function desktopOpenSession(session: Session | ChatTarget) {
  const target: ChatTarget = 'kind' in session ? session : { ...session, kind: 'session' };
  batch(() => {
    desktopState.activeMainTab.set('chat');
    desktopState.newSessionDraftOpen.set(false);
    desktopState.activeChat.set(target);
    desktopState.sessionSwitcherOpen.set(false);
    desktopState.commandPaletteOpen.set(false);
  });
}

export function desktopOpenNewSession(project?: Project | null, directory?: string) {
  batch(() => {
    desktopState.activeMainTab.set('chat');
    desktopState.activeChat.set(null);
    desktopState.newSessionDraftOpen.set(true);
    if (project !== undefined) {
      desktopState.draftProject.set(project);
      if (project) desktopState.activeProjectId.set(project.id);
    }
    if (directory !== undefined) desktopState.draftDirectory.set(directory);
    else if (project) desktopState.draftDirectory.set(project.path);
    desktopState.sessionSwitcherOpen.set(false);
    desktopState.commandPaletteOpen.set(false);
  });
}

export function desktopOpenMainTab(tab: DesktopMainTab) {
  batch(() => {
    desktopState.activeMainTab.set(tab);
    desktopState.commandPaletteOpen.set(false);
    desktopState.sessionSwitcherOpen.set(false);
  });
}

export function desktopOpenPluginPage(pageKey: string) {
  batch(() => {
    desktopState.activePluginPageKey.set(pageKey);
    desktopState.activeMainTab.set('plugin');
    desktopState.commandPaletteOpen.set(false);
    desktopState.sessionSwitcherOpen.set(false);
  });
}

export function desktopOpenContextTab(tab: DesktopContextTab) {
  if (!desktopState.contextPanelOpen()) desktopConfigurePanelLayout(200);
  else desktopConfigureDisclosureLayout(200);
  batch(() => {
    const existing = desktopState.contextTabs();
    const index = existing.findIndex(item => item.id === tab.id);
    if (index >= 0) {
      const next = [...existing];
      next[index] = tab;
      desktopState.contextTabs.set(next);
    } else {
      const capped = existing.length >= 12 ? existing.slice(existing.length - 11) : existing;
      desktopState.contextTabs.set([...capped, tab]);
    }
    desktopState.activeContextTabId.set(tab.id);
    desktopState.contextPanelOpen.set(true);
    desktopState.activeMainTab.set('chat');
  });
  schedulePersistDesktopLayout();
}

export function desktopCloseContextTab(tabId: string) {
  const remainingCount = desktopState.contextTabs().filter(tab => tab.id !== tabId).length;
  if (remainingCount === 0 && !desktopState.rightSidebarOpen()) {
    desktopConfigurePanelLayout(200);
  } else {
    desktopConfigureDisclosureLayout(200);
  }
  batch(() => {
    const remaining = desktopState.contextTabs().filter(tab => tab.id !== tabId);
    desktopState.contextTabs.set(remaining);
    if (desktopState.activeContextTabId() === tabId) {
      desktopState.activeContextTabId.set(remaining.at(-1)?.id ?? null);
    }
    if (remaining.length === 0 && !desktopState.rightSidebarOpen()) {
      desktopState.contextPanelOpen.set(false);
    }
  });
  schedulePersistDesktopLayout();
}

export function desktopOpenRightSidebar(tab: DesktopRightSidebarTab) {
  desktopConfigurePanelLayout(200);
  batch(() => {
    const alreadyOpen =
      desktopState.contextPanelOpen() &&
      desktopState.rightSidebarOpen() &&
      desktopState.rightSidebarTab() === tab;
    if (alreadyOpen) {
      desktopState.rightSidebarOpen.set(false);
      if (desktopState.contextTabs().length === 0) {
        desktopState.contextPanelOpen.set(false);
      }
    } else {
      desktopState.rightSidebarTab.set(tab);
      desktopState.rightSidebarOpen.set(true);
      desktopState.contextPanelOpen.set(true);
      desktopState.activeMainTab.set('chat');
    }
  });
  schedulePersistDesktopLayout();
}

export function desktopToggleSidebar() {
  desktopConfigurePanelLayout(200);
  desktopState.sidebarOpen.set(!desktopState.sidebarOpen());
  schedulePersistDesktopLayout();
}

export function desktopToggleContextPanel() {
  desktopConfigurePanelLayout(200);
  const next = !desktopState.contextPanelOpen();
  batch(() => {
    desktopState.contextPanelOpen.set(next);
    if (next && desktopState.contextTabs().length === 0 && !desktopState.rightSidebarOpen()) {
      desktopState.rightSidebarOpen.set(true);
    }
  });
  schedulePersistDesktopLayout();
}

export function desktopToggleBottomTerminal() {
  desktopConfigurePanelLayout(300);
  batch(() => {
    const next = !desktopState.bottomTerminalOpen();
    desktopState.bottomTerminalOpen.set(next);
    if (!next) desktopState.bottomTerminalExpanded.set(false);
    if (next) desktopState.activeMainTab.set('chat');
  });
  schedulePersistDesktopLayout();
}

export function desktopWorkStatusFits(viewportWidth: number): boolean {
  return viewportWidth >= 1440 && !desktopState.contextPanelOpen();
}

export function desktopToggleWorkStatus(fits: boolean) {
  if (!fits) {
    batch(() => {
      if (!desktopState.workStatusPanelEnabled()) {
        desktopState.workStatusPanelEnabled.set(true);
      }
      desktopState.workStatusOverlayOpen.set(!desktopState.workStatusOverlayOpen());
    });
    schedulePersistDesktopLayout();
    return;
  }
  batch(() => {
    desktopState.workStatusOverlayOpen.set(false);
    desktopState.workStatusPanelEnabled.set(!desktopState.workStatusPanelEnabled());
  });
  schedulePersistDesktopLayout();
}

export function desktopToggleBrowserTab(directory: string, title: string, url?: string) {
  const tabId = `browser:${directory || 'default'}`;
  const isAlreadyActive =
    desktopState.contextPanelOpen() &&
    desktopState.activeContextTabId() === tabId;
  if (isAlreadyActive) {
    desktopConfigurePanelLayout(200);
    desktopState.contextPanelOpen.set(false);
    schedulePersistDesktopLayout();
    return;
  }
  desktopOpenContextTab({
    id: tabId,
    kind: 'browser',
    title,
    directory,
    ...(url ? { url } : {}),
  });
}

export function desktopToggleContextUsageTab(sessionId: string, directory: string, title: string) {
  const tabId = `context:${sessionId}`;
  const isAlreadyActive =
    desktopState.contextPanelOpen() &&
    desktopState.activeContextTabId() === tabId;
  if (isAlreadyActive) {
    desktopConfigurePanelLayout(200);
    desktopState.contextPanelOpen.set(false);
    schedulePersistDesktopLayout();
    return;
  }
  desktopOpenContextTab({
    id: tabId,
    kind: 'context',
    title,
    sessionId,
    directory,
  });
}

export function desktopToggleProjectCollapsed(projectId: string) {
  desktopConfigureDisclosureLayout(200);
  const next = new Set(desktopState.collapsedProjects());
  if (next.has(projectId)) next.delete(projectId);
  else next.add(projectId);
  desktopState.collapsedProjects.set(next);
  schedulePersistDesktopLayout();
}

export function desktopToggleSessionPinned(sessionId: string) {
  const next = new Set(desktopState.pinnedSessionIds());
  if (next.has(sessionId)) next.delete(sessionId);
  else next.add(sessionId);
  desktopState.pinnedSessionIds.set(next);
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

export function desktopCloseAllModals() {
  batch(() => {
    desktopState.settingsOpen.set(false);
    desktopState.commandPaletteOpen.set(false);
    desktopState.shortcutsHelpOpen.set(false);
    desktopState.addProjectDialogOpen.set(false);
    desktopState.addConnectionDialogOpen.set(false);
    desktopState.sessionSwitcherOpen.set(false);
    desktopState.servicesMenuOpen.set(false);
    desktopState.workStatusOverlayOpen.set(false);
  });
}

export function desktopOpenCommandPalette(open?: boolean) {
  const next = open ?? !desktopState.commandPaletteOpen();
  batch(() => {
    if (next) {
      desktopState.settingsOpen.set(false);
      desktopState.shortcutsHelpOpen.set(false);
      desktopState.addProjectDialogOpen.set(false);
      desktopState.addConnectionDialogOpen.set(false);
      desktopState.sessionSwitcherOpen.set(false);
      desktopState.servicesMenuOpen.set(false);
    }
    desktopState.commandPaletteOpen.set(next);
  });
}

export function desktopOpenShortcutsHelp(open?: boolean) {
  const next = open ?? !desktopState.shortcutsHelpOpen();
  batch(() => {
    if (next) {
      desktopState.settingsOpen.set(false);
      desktopState.commandPaletteOpen.set(false);
      desktopState.addProjectDialogOpen.set(false);
      desktopState.addConnectionDialogOpen.set(false);
      desktopState.sessionSwitcherOpen.set(false);
      desktopState.servicesMenuOpen.set(false);
    }
    desktopState.shortcutsHelpOpen.set(next);
  });
}

export function desktopOpenAddProject() {
  batch(() => {
    desktopState.settingsOpen.set(false);
    desktopState.commandPaletteOpen.set(false);
    desktopState.shortcutsHelpOpen.set(false);
    desktopState.addConnectionDialogOpen.set(false);
    desktopState.sessionSwitcherOpen.set(false);
    desktopState.servicesMenuOpen.set(false);
    desktopState.addProjectDialogOpen.set(true);
  });
}

export function desktopOpenAddConnection() {
  batch(() => {
    desktopState.settingsOpen.set(false);
    desktopState.commandPaletteOpen.set(false);
    desktopState.shortcutsHelpOpen.set(false);
    desktopState.addProjectDialogOpen.set(false);
    desktopState.sessionSwitcherOpen.set(false);
    desktopState.servicesMenuOpen.set(false);
    desktopState.addConnectionDialogOpen.set(true);
  });
}

export function desktopOpenSettings(route: SettingsRoute = { page: 'appearance' }) {
  batch(() => {
    desktopState.settingsRoute.set(route);
    desktopState.settingsOpen.set(true);
    desktopState.commandPaletteOpen.set(false);
    desktopState.shortcutsHelpOpen.set(false);
    desktopState.addProjectDialogOpen.set(false);
    desktopState.addConnectionDialogOpen.set(false);
    desktopState.sessionSwitcherOpen.set(false);
    desktopState.servicesMenuOpen.set(false);
    desktopState.workStatusOverlayOpen.set(false);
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
  batch(() => {
    desktopState.activeMainTab.set('chat');
    desktopState.activeChat.set(null);
    desktopState.newSessionDraftOpen.set(true);
    desktopState.draftProject.set(null);
    desktopState.draftDirectory.set('');
    desktopState.activeProjectId.set(null);
    desktopState.contextTabs.set([]);
    desktopState.activeContextTabId.set(null);
    desktopState.activePluginPageKey.set(null);
    desktopState.selectedAssistantId.set(null);
    desktopState.selectedScheduleTask.set(null);
    desktopState.creatingScheduleTask.set(false);
    desktopState.editingBot.set(null);
    desktopState.creatingBot.set(false);
    desktopState.sessionSwitcherOpen.set(false);
    desktopState.servicesMenuOpen.set(false);
    desktopState.workStatusOverlayOpen.set(false);
    desktopState.renamingSessionId.set(null);
    desktopState.renameDraft.set('');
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
