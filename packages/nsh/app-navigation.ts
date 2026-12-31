import { batch, signal } from 'nsh';
import { createNavStack } from 'nsh/base';
import { getWorkspacePaths } from '../ui/src/lib/workspacePaths';
import type { BtwOwner } from './chat-btw-model';
import type { ChangesSource } from './chat-changes-model';
import type { ConnectionEditorMutation } from './connection-editor-core';
import { createBotCreationContext, type BotDefaultContext } from './features-bot-defaults';
import { t } from './i18n';
import { createScopeLane } from './kit/scope';
import type { ChatTarget, ContactAttachment, Project, Row } from './model';
import type { NativeNewSessionPageHandoff } from './new-session';
import type { NativeFirstSendPresentation } from './new-session-page';
import type { PageOperation } from './page-operations';
import type { ProjectsNavigation } from './projects';
import type { ProjectSearchCommand } from './projects-search';
import { createResourceConnectionClear } from './resource-retirement';
import { directResourcePreviewKind, resourcePath, resourceWithin } from './resources-model';
import type { RemoteRuntimeTarget } from './runtime';
import type { RuntimeScope } from './runtime-scope';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { SETTINGS_ENTRIES } from './settings-entries';
import type { QuotaCredentialProvider } from './settings-quota-credentials-core';
import type { RetentionController } from './settings-retention-controller';
import type { createNativeSetupTour, SetupTourDetail } from './setup-tour';
import { app, type createChat, epoch, run, switchConnection } from './state';
import type { TaskEditorCreationContext } from './task-editor-defaults';
import type { ScheduledTaskRun } from './schedules-state';
import { wideLayout } from './wide-layout';
import { createWideNavigation } from './wide-navigation';
import { tabForWideOnlyDetailRoute } from './wide-shell';

/** Shared button/field class tokens used by application-level route shells. */
export const appClass = {
  action: 'min-h-11 px-4 py-3 rounded-xl bg-secondary active:bg-accent disabled:opacity-40 items-center justify-center',
  quiet: 'min-h-11 px-3 py-2 rounded-xl active:bg-accent items-center justify-center',
  field: 'min-h-12 px-3 py-3 rounded-xl bg-card text-foreground android:placeholder:text-foreground/70',
} as const;

export type TourOwner = { id: string; hostID: string; identity: string; directory?: string; controller: ReturnType<typeof createNativeSetupTour> };
export type Route =
  | { kind: 'root' } | { kind: 'connect'; initialPanel?: 'swarm'; edit?: ConnectionEditorMutation } | { kind: 'connection-editor'; id: string }
  | { kind: 'project'; project: Project; createWorktree?: boolean } | { kind: 'project-directory' } | { kind: 'remote-desktop' }
  | { kind: 'chat'; target: ChatTarget; messageID?: string; handoff?: NativeNewSessionPageHandoff; firstSend?: NativeFirstSendPresentation; forked?: boolean }
  | { kind: 'new-session'; project?: Project; directory?: string; initialPrompt?: string; remote?: import('./projects-remote-catalog').RemoteProjectDraftTarget }
  | { kind: 'project-search'; directory?: string } | { kind: 'session-switcher'; source?: ChatTarget }
  | { kind: 'files'; directory: string; path: string; registering?: boolean; sessionId?: string; remote?: RemoteRuntimeTarget; workspaceDirectories?: readonly string[] }
  | { kind: 'preview'; title: string; content: string } | { kind: 'contact-attachment-preview'; file: ContactAttachment; expectedHost: RuntimeScope }
  | { kind: 'resource-preview'; directory: string; path: string; targetLine?: number; expectedHost?: RuntimeScope | null; tourOwner?: TourOwner; sessionId?: string; remote?: RemoteRuntimeTarget }
  | { kind: 'task-run'; runs: ScheduledTaskRun[] }
  | { kind: 'task'; item: Row } | { kind: 'bot-editor'; bot?: Row; defaultContext?: BotDefaultContext } | { kind: 'assistant-details'; bot: Row }
  | { kind: 'settings'; route: SettingsRoute; tourOwner?: TourOwner } | { kind: 'setup-tour'; owner: TourOwner } | { kind: 'setup-tour-detail'; owner: TourOwner; detail: SetupTourDetail }
  | { kind: 'settings-home'; directory?: string } | { kind: 'settings-quota'; provider: QuotaCredentialProvider; providerName: string; directory?: string; hostID: string; generation: number }
  | { kind: 'context-usage'; source: Extract<Route, { kind: 'chat' }>; chat: ReturnType<typeof createChat>; current: () => boolean }
  | { kind: 'btw'; source: Extract<Route, { kind: 'chat' }>; owner: BtwOwner; state: () => ReturnType<BtwOwner['snapshot']>; target: ChatTarget; operation: () => PageOperation | null; model: () => { providerID?: string; modelID: string; label: string } | undefined; onOpenLink?: (href: string) => void; active: () => boolean }
  | { kind: 'assistant-home' } | { kind: 'scheduled-home' } | { kind: 'usage-insights' }
  | { kind: 'task-editor'; item?: Row; creationContext?: TaskEditorCreationContext } | { kind: 'models'; target: ChatTarget };

export const nav = createNavStack<Route>([{ kind: 'root' }]);
/** Conversations shown beside Home in the two-pane layout; empty on phones. */
export const detailNav = createNavStack<Route>([]);
/** Right side pane stack (sidechat, subagents, context) that closes the left session list while open; empty on phones. */
export const sideNav = createNavStack<Route>([]);
/** User toggle for hiding the left session list while no right side pane is open. */
export const leftSidebarHidden = signal(false);
type DraftRoute = Extract<Route, { kind: 'new-session' }>;
type ChatRoute = Extract<Route, { kind: 'chat' }>;
export type WideMainTabKind = 'assistant-home' | 'scheduled-home' | 'usage-insights';
export const wideNavigation = createWideNavigation<Route>({
  main: nav,
  detail: detailNav,
  side: sideNav,
  wide: wideLayout,
  isDetailRoute: route => route.kind === 'chat' || route.kind === 'new-session',
  isSideRoute: route => route.kind === 'btw' || route.kind === 'context-usage',
  isWideOnlyDetailRoute: route => tabForWideOnlyDetailRoute(route) !== null,
  onDropWideOnlyDetail: route => { const tab = tabForWideOnlyDetailRoute(route); if (tab !== null) app.tab.set(tab); },
});
/** Opens a top-level PC sidebar section (Assistant, Schedules, Usage) in the main workspace when wide. */
export function openWideMainTab(kind: WideMainTabKind) {
  if (!wideLayout()) {
    const tab = tabForWideOnlyDetailRoute({ kind });
    if (tab !== null) { app.tab.set(tab); nav.popToRoot(); }
    return;
  }
  batch(() => {
    leftSidebarHidden.set(false);
    wideNavigation.showDetail({ kind });
  });
}
/** Whether `route` is a page the user can currently interact with (wide layouts can keep main chat and side pane active together). */
export const routeOnTop = (route: Route) => wideNavigation.routeOnTop(route);
const draftChats = new WeakMap<DraftRoute, ReturnType<typeof signal<ChatRoute | undefined>>>();
export function draftChatRoute(route: DraftRoute) { let chat = draftChats.get(route); if (!chat) draftChats.set(route, (chat = signal<ChatRoute | undefined>(undefined))); return chat; }
export const displayedRoute = (route: Route | undefined): Route | undefined => (route?.kind === 'new-session' ? draftChatRoute(route)() ?? route : route);
/** The displayed route with primary focus, across the main stack, right side pane, and detail pane. */
export const topDisplayedRoute = (): Route | undefined => displayedRoute(wideNavigation.topRoute());
/** Whether `route` is currently displayed on top of an active pane (handles both draft-promoted chats and side-by-side panes). */
export function isDisplayedRouteOnTop(route: Route): boolean {
  const main = nav.routes();
  if (!wideLayout() || main.length > 1) return displayedRoute(main.at(-1)) === route;
  const sideTop = sideNav.routes().at(-1), detailTop = detailNav.routes().at(-1);
  return (sideTop !== undefined && displayedRoute(sideTop) === route)
    || (detailTop !== undefined && displayedRoute(detailTop) === route)
    || (sideTop === undefined && displayedRoute(main[0]) === route);
}
/** Closes any open right side pane to bring back the left session list, or toggles the list when no side pane is open. */
export function toggleWideSidebar() {
  if (sideNav.routes().length > 0) {
    batch(() => { wideNavigation.closeSide(); leftSidebarHidden.set(false); });
    return;
  }
  leftSidebarHidden.set(!leftSidebarHidden());
}
export const resourceConnectionClear = createResourceConnectionClear(nav);
export const mountedChats = new WeakMap<ChatRoute, ReturnType<typeof createChat>>();
export const retentionController = signal<RetentionController | undefined>(undefined);
export const botCreationContext = createBotCreationContext(epoch);
export const projectChangesSource = signal<Extract<ChangesSource, { kind: 'workspace' }> | null>(null);
export type AppDirectResource = { directory: string; path: string; remote?: RemoteRuntimeTarget; expectedHost: RuntimeScope; route?: Route };
export const appDirectResource = signal<AppDirectResource | null>(null);
const projectForDirectory = (dir?: string) => (dir ? app.projects().filter(p => resourceWithin(dir, p.path)).sort((a, b) => b.path.length - a.path.length)[0] : undefined);
export const routeDirectory = (route: Route | undefined, includeSwitcher = false): string | undefined =>
  route?.kind === 'settings' ? route.route.directory : route?.kind === 'settings-home' || route?.kind === 'project-search' ? route.directory
    : route?.kind === 'chat' ? (route.target.remote ? undefined : route.target.directory) : route?.kind === 'new-session' ? route.directory ?? route.project?.path
    : route?.kind === 'project' ? route.project.path : route?.kind === 'setup-tour' || route?.kind === 'setup-tour-detail' ? route.owner.directory
    : includeSwitcher && route?.kind === 'session-switcher' ? route.source?.directory : undefined;

export function retainedChatRoute(): ChatRoute | undefined {
  const routes = nav.routes(), top = displayedRoute(routes.at(-1));
  if (top?.kind === 'chat') return top;
  if (top?.kind === 'context-usage' || top?.kind === 'btw') return top.source;
  const source = top?.kind === 'project-search' ? displayedRoute(routes.at(-2)) : top;
  if (source?.kind === 'chat') return source;
  if (source?.kind === 'session-switcher') { const chat = displayedRoute(routes.at(top?.kind === 'project-search' ? -3 : -2)); if (chat?.kind === 'chat' && chat.target === source.source) return chat; }
  const sideTop = wideLayout() ? displayedRoute(sideNav.routes().at(-1)) : undefined;
  if (sideTop?.kind === 'context-usage' || sideTop?.kind === 'btw') return sideTop.source;
  const pane = wideLayout() ? displayedRoute(detailNav.routes().at(-1)) : undefined;
  if (pane?.kind === 'chat') return pane;
}

export const openBotEditor = (bot?: Row) => nav.push({ kind: 'bot-editor', bot, defaultContext: bot ? undefined : botCreationContext.snapshot() });
export function openTaskEditor(item?: Row) {
  const ctx = item ? undefined : botCreationContext.snapshot(), project = projectForDirectory(ctx?.directory);
  nav.push({ kind: 'task-editor', item, creationContext: ctx?.directory && ctx.selection && project ? { projectID: project.id, directory: ctx.directory, selection: { ...ctx.selection, ...(ctx.agent ? { agent: ctx.agent } : {}) } } : undefined });
}
export const showChat = (route: ChatRoute) => wideNavigation.showDetail(route);
export const openChat = (target: ChatTarget, options?: { messageID?: string; forked?: boolean }) => showChat({ kind: 'chat', target, messageID: options?.messageID, ...(options?.forked ? { forked: true } : {}) });
/**
 * A Chat opened from global search stacks over the search page so Back returns to the same query and results.
 * Re-opening the Chat the search was launched from replaces it instead, so one session never mounts twice.
 */
export function openChatFromSearch(target: ChatTarget, options?: { messageID?: string }) {
  const routes = nav.routes(), searchIndex = routes.length - 1, below = searchIndex > 0 ? displayedRoute(routes[searchIndex - 1]) : undefined;
  // Wide windows show the result beside Home, so the search page closes instead of staying underneath.
  if (wideLayout() || routes[searchIndex]?.kind !== 'project-search' || (below?.kind === 'chat' && below.target.kind === target.kind && below.target.id === target.id && !below.target.remote === !target.remote)) { openChat(target, options); return; }
  nav.push({ kind: 'chat', target, messageID: options?.messageID });
}
const sameChatTarget = (a: ChatTarget, b: ChatTarget) =>
  a.kind === b.kind && a.id === b.id && a.directory === b.directory
  && a.remote?.hubId === b.remote?.hubId && a.remote?.hostId === b.remote?.hostId && a.remote?.instanceId === b.remote?.instanceId;
/**
 * Sub-agent sessions open in the right side pane on wide layouts (closing the left session list
 * so parent and sub-agent stay side-by-side); grandchild sub-agents stack inside the side pane.
 * Phones keep the single-stack push behavior.
 */
export function openChildChat(target: ChatTarget, options?: { fromSide?: boolean }) {
  if (!wideLayout()) { nav.push({ kind: 'chat', target }); return; }
  const topSide = sideNav.routes().at(-1);
  if (topSide?.kind === 'chat' && sameChatTarget(topSide.target, target)) {
    if (nav.routes().length > 1) nav.popToRoot();
    return;
  }
  if (options?.fromSide) wideNavigation.pushSide({ kind: 'chat', target });
  else wideNavigation.showSide({ kind: 'chat', target });
}
/** Route view and mutations for BTW side-chat presentation across main and side stacks. */
export const btwRoutes = () => (wideLayout() ? [...nav.routes(), ...sideNav.routes()] : nav.routes());
export const pushBtwRoute = (route: Extract<Route, { kind: 'btw' }>, fromSide = false) => {
  if (!wideLayout()) { nav.push(route); return; }
  if (fromSide) wideNavigation.pushSide(route);
  else wideNavigation.showSide(route);
};
export const replaceBtwRoute = (previous: Extract<Route, { kind: 'btw' }>, next: Extract<Route, { kind: 'btw' }>) => wideNavigation.replaceRoute(previous, next);
export const removeBtwRoute = (route: Extract<Route, { kind: 'btw' }>) => wideNavigation.removeRoute(route);
/** A draft started from a conversation replaces it like `showChat`, so Back returns to Home. */
export const showNewSession = (route: DraftRoute) => wideNavigation.showDetail(route);
/** A draft opened from Home stacks over it on phones; wide windows show it in the detail pane. */
export const pushNewSession = (route: DraftRoute) => { if (wideLayout()) showNewSession(route); else nav.push(route); };
/** Uncovers a mounted conversation in whichever stack holds it; false when it is not mounted anywhere. */
export function revealChatRoute(route: Route): boolean {
  const shows = (entry: Route) => displayedRoute(entry) === route;
  const index = nav.routes().findIndex(shows);
  if (index >= 0) { while (nav.routes().length - 1 > index) nav.pop(); return true; }
  if (!wideLayout()) return false;
  const detail = detailNav.routes(), detailIndex = detail.findIndex(shows);
  if (detailIndex >= 0) {
    nav.popToRoot();
    if (detailIndex < detail.length - 1) detailNav.setRoutes(detail.slice(0, detailIndex + 1));
    return true;
  }
  const side = sideNav.routes(), sideIndex = side.findIndex(shows);
  if (sideIndex < 0) return false;
  nav.popToRoot();
  if (sideIndex < side.length - 1) sideNav.setRoutes(side.slice(0, sideIndex + 1));
  return true;
}

export function openResourceFile(path: string, directory: string, targetLine?: number, remote?: RemoteRuntimeTarget) {
  const root = resourcePath(directory), absolute = resourcePath(path.startsWith('/') ? path : root + '/' + path);
  if (!resourceWithin(absolute, root)) throw new Error(t('mobile.files.error.readUnavailable'));
  const source = topDisplayedRoute();
  const sessionId = source?.kind === 'chat' && source.target.kind === 'session' && resourcePath(source.target.directory) === root ? source.target.id
    : (source?.kind === 'resource-preview' || source?.kind === 'files') && resourcePath(source.directory) === root ? source.sessionId : undefined;
  const target = remote ?? (source?.kind === 'chat' ? source.target.remote : source?.kind === 'files' || source?.kind === 'resource-preview' ? source.remote : undefined);
  nav.push({ kind: 'resource-preview', directory: root, path: absolute, targetLine, sessionId, remote: target });
}

export function openAppResourceFile(path: string, directory: string, targetLine?: number, remote?: RemoteRuntimeTarget) {
  const root = resourcePath(directory), absolute = resourcePath(path.startsWith('/') ? path : root + '/' + path);
  if (!resourceWithin(absolute, root)) throw new Error(t('mobile.files.error.readUnavailable'));
  const source = topDisplayedRoute(), scope = app.runtimeScope(), top = wideNavigation.topRoute();
  const target = remote ?? (source?.kind === 'chat' ? source.target.remote : source?.kind === 'files' || source?.kind === 'resource-preview' ? source.remote : undefined);
  if (directResourcePreviewKind(absolute) && scope && !appDirectResource()) { appDirectResource.set({ directory: root, path: absolute, remote: target, expectedHost: scope, route: top && top.kind !== 'root' ? top : undefined }); return; }
  openResourceFile(path, directory, targetLine, remote);
}

export function replaceCollectionDirectory(directory: string | undefined, route: SettingsRoute) {
  const source = nav.routes().at(-1);
  if (source?.kind === 'settings' && source.route.page === route.page) nav.replace({ ...source, route: { ...route, directory } });
}

export const settingsCallbacks: SettingsCallbacks = {
  onOpen: route => {
    const source = topDisplayedRoute(), directory = route.directory ?? routeDirectory(source);
    const tourOwner = source?.kind === 'setup-tour' || source?.kind === 'setup-tour-detail' ? source.owner : source?.kind === 'settings' ? source.tourOwner : undefined;
    nav.push({ kind: 'settings', route: { ...route, ...(directory ? { directory } : {}) }, ...(tourOwner ? { tourOwner } : {}) });
  },
  onBack: () => nav.pop(), onCollectionDirectory: replaceCollectionDirectory, onConnect: () => nav.push({ kind: 'connect' }),
  onEditConnection: id => nav.push({ kind: 'connection-editor', id }), onAssistants: () => settingsCallbacks.onOpen({ page: 'assistants' }),
  onManageQuotaCredentials: (provider, providerName, directory) => { const source = nav.routes().at(-1), hostID = app.connection()?.id; if (hostID && source?.kind === 'settings' && source.route.page === 'providers' && source.route.directory === directory) nav.push({ kind: 'settings-quota', provider, providerName, directory, hostID, generation: epoch() }); },
};

export const createProjectsNavigation = (options: { onScanQr: () => void }): ProjectsNavigation => ({
  onOpenChat: openChat, onOpenProject: project => nav.push({ kind: 'project', project }), onOpenFiles: directory => nav.push({ kind: 'files', directory, path: directory }),
  onOpenChanges: (directory, project?: Project) => projectChangesSource.set({ kind: 'workspace', directory, workspaceDirectories: getWorkspacePaths(project) }),
  onEditProject: project => nav.push({ kind: 'settings', route: { page: 'projects', entity: project.id, directory: project.path } }),
  onAddProject: () => nav.push({ kind: 'project-directory' }), onOpenSearch: () => nav.push({ kind: 'project-search' }),
  onNewWorktree: project => nav.push({ kind: 'project', project, createWorktree: true }), onOpenArchivedSessions: () => nav.push({ kind: 'settings', route: { page: 'archived-sessions' } }),
  onRemoteDesktop: () => nav.push({ kind: 'remote-desktop' }), onNewSession: project => pushNewSession({ kind: 'new-session', project }),
  onWorktreeCreated: (project, directory) => pushNewSession({ kind: 'new-session', project, directory }), onScanQr: options.onScanQr,
  onSwitchInstance: id => { if (id) void run(() => switchConnection(id)); else nav.push({ kind: 'settings', route: { page: 'instances' } }); },
});

export function pageScope() { return createScopeLane().displayCurrent; }

export function projectSearchCommands(options: { directory?: string; onOpenSetupTour: (directory?: string) => Promise<void> }): ProjectSearchCommand[] {
  const { directory, onOpenSetupTour } = options, project = projectForDirectory(directory);
  const previous = displayedRoute(nav.routes().at(-2)), pane = wideLayout() ? displayedRoute(detailNav.routes().at(-1)) : undefined;
  const source = previous?.kind === 'chat' ? previous.target : pane?.kind === 'chat' ? pane.target : undefined;
  const sourceRoute = retainedChatRoute(), sourceChat = sourceRoute ? mountedChats.get(sourceRoute) : undefined;
  const closeAndOpen = (route: Route) => batch(() => { nav.pop(); nav.push(route); });
  const chatCurrent = () => !!sourceRoute && !!sourceChat && mountedChats.get(sourceRoute) === sourceChat && epoch() === sourceChat.messageScope.generation && app.connection()?.id === sourceChat.messageScope.hostID;
  return [
    ...SETTINGS_ENTRIES.map(entry => ({ id: `settings:${entry.page}`, title: t(entry.title), group: 'settings' as const, onSelect: () => closeAndOpen({ kind: 'settings', route: { page: entry.page, directory } }) })),
    { id: 'new-session', title: t('commandPalette.item.newSession'), group: 'commands', onSelect: () => { if (wideLayout()) showNewSession({ kind: 'new-session', project, directory }); else closeAndOpen({ kind: 'new-session', project, directory }); } },
    { id: 'setup-tour', title: t('tour.open'), group: 'commands', onSelect: () => { nav.pop(); void run(() => onOpenSetupTour(directory)); } },
    wideLayout()
      ? { id: 'toggle-sidebar', title: t('commandPalette.item.toggleSidebar'), group: 'commands' as const, onSelect: () => { nav.pop(); toggleWideSidebar(); } }
      : { id: 'toggle-sidebar', title: t('commandPalette.item.showSessionSwitcher'), group: 'commands' as const, onSelect: () => closeAndOpen({ kind: 'session-switcher', source }) },
    ...(sourceRoute?.target.kind === 'session' && sourceChat ? [{ id: 'show-context-usage', title: t('commandPalette.item.showContextUsage'), group: 'commands' as const, onSelect: () => { if (!chatCurrent()) return; const route: Route = { kind: 'context-usage', source: sourceRoute, chat: sourceChat, current: chatCurrent }; if (wideLayout()) { nav.pop(); wideNavigation.showSide(route); } else closeAndOpen(route); } }] : []),
    ...(project ? [{ id: 'new-worktree', title: t('commandPalette.item.newWorktreeDraft'), group: 'commands' as const, onSelect: () => closeAndOpen({ kind: 'project', project, createWorktree: true }) }] : []),
    { id: 'project:add', title: t('commandPalette.item.addProject'), group: 'commands', onSelect: () => closeAndOpen({ kind: 'project-directory' }) },
    { id: 'connect', title: t('mobile.connect.connectButton'), group: 'commands', onSelect: () => closeAndOpen({ kind: 'connect' }) },
    { id: 'open-settings', title: t('commandPalette.item.openSettings'), group: 'commands', onSelect: () => closeAndOpen({ kind: 'settings-home', directory }) },
  ];
}
