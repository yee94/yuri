import { batch, signal } from 'nsh';
import { createNavStack } from 'nsh/base';
import { getWorkspacePaths } from '../ui/src/lib/workspacePaths';
import type { SpeechSettings } from '../ui/src/lib/voice/speechSettings';
import type { BtwOwner } from './chat-btw-model';
import type { ChangesSource } from './chat-changes-model';
import { createBotCreationContext, type BotDefaultContext } from './features-bot-defaults';
import type { TaskEditorCreationContext } from './task-editor-defaults';
import type { ConnectionEditorMutation } from './connection-editor-core';
import { t } from './i18n';
import type { ChatTarget, ContactAttachment, Project, Row } from './model';
import type { NativeNewSessionPageHandoff } from './new-session';
import type { NativeFirstSendPresentation } from './new-session-page';
import { createPageOperations, type PageOperation } from './page-operations';
import type { ProjectsNavigation } from './projects';
import type { ProjectSearchCommand } from './projects-search';
import { createReadSWR } from './read-swr';
import { createResourceConnectionClear } from './resource-retirement';
import { directResourcePreviewKind, resourcePath, resourceWithin } from './resources-model';
import type { RemoteRuntimeTarget } from './runtime';
import type { RuntimeScope } from './runtime-scope';
import { SETTINGS_ENTRIES, type SettingsCallbacks, type SettingsRoute } from './settings';
import type { QuotaCredentialProvider } from './settings-quota-credentials-core';
import type { RetentionController } from './settings-retention-controller';
import type { createNativeSetupTour, SetupTourDetail } from './setup-tour';
import {
  app,
  type createChat,
  epoch,
  run,
  switchConnection,
} from './state';

/** Shared button/field class tokens used by application-level route shells. */
export const appClass = {
  action: 'min-h-11 px-4 py-3 rounded-xl bg-secondary active:bg-accent disabled:opacity-40 items-center justify-center',
  quiet: 'min-h-11 px-3 py-2 rounded-xl active:bg-accent items-center justify-center',
  field: 'min-h-12 px-3 py-3 rounded-xl bg-card text-foreground android:placeholder:text-foreground/70',
} as const;

export type TourOwner = {
  id: string;
  hostID: string;
  identity: string;
  directory?: string;
  controller: ReturnType<typeof createNativeSetupTour>;
};

export type Route =
  | { kind: 'root' }
  | { kind: 'connect'; link?: string; edit?: ConnectionEditorMutation }
  | { kind: 'connection-editor'; id: string }
  | { kind: 'project'; project: Project; createWorktree?: boolean }
  | { kind: 'chat'; target: ChatTarget; messageID?: string; handoff?: NativeNewSessionPageHandoff; firstSend?: NativeFirstSendPresentation; forked?: boolean }
  | { kind: 'new-session'; project?: Project; directory?: string; remote?: import('./projects-remote-catalog').RemoteProjectDraftTarget }
  | { kind: 'project-directory' }
  | { kind: 'remote-desktop' }
  | { kind: 'project-search'; directory?: string }
  | { kind: 'session-switcher'; source?: ChatTarget }
  | { kind: 'files'; directory: string; path: string; registering?: boolean; sessionId?: string; remote?: RemoteRuntimeTarget; workspaceDirectories?: readonly string[] }
  | { kind: 'preview'; title: string; content: string }
  | { kind: 'resource-preview'; directory: string; path: string; targetLine?: number; expectedHost?: RuntimeScope | null; tourOwner?: TourOwner; sessionId?: string; remote?: RemoteRuntimeTarget }
  | { kind: 'contact-attachment-preview'; file: ContactAttachment; expectedHost: RuntimeScope }
  | { kind: 'task'; item: Row }
  | { kind: 'bot-editor'; bot?: Row; defaultContext?: BotDefaultContext }
  | { kind: 'assistant-details'; bot: Row }
  | { kind: 'settings'; route: SettingsRoute; tourOwner?: TourOwner }
  | { kind: 'setup-tour'; owner: TourOwner }
  | { kind: 'setup-tour-detail'; owner: TourOwner; detail: SetupTourDetail }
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
  | { kind: 'task-editor'; item?: Row; creationContext?: TaskEditorCreationContext }
  | { kind: 'models'; target: ChatTarget };

export const nav = createNavStack<Route>([{ kind: 'root' }]);
type DraftRoute = Extract<Route, { kind: 'new-session' }>;
type ChatRoute = Extract<Route, { kind: 'chat' }>;
const draftChats = new WeakMap<DraftRoute, ReturnType<typeof signal<ChatRoute | undefined>>>();

export function draftChatRoute(route: DraftRoute) {
  let chat = draftChats.get(route);
  if (!chat) {
    chat = signal<ChatRoute | undefined>(undefined);
    draftChats.set(route, chat);
  }
  return chat;
}

export function displayedRoute(route: Route | undefined): Route | undefined {
  return route?.kind === 'new-session' ? draftChatRoute(route)() ?? route : route;
}

export const resourceConnectionClear = createResourceConnectionClear(nav);
export const mountedChats = new WeakMap<Extract<Route, { kind: 'chat' }>, ReturnType<typeof createChat>>();
export const retentionController = signal<RetentionController | undefined>(undefined);
export const botCreationContext = createBotCreationContext(epoch);
export const projectChangesSource = signal<Extract<ChangesSource, { kind: 'workspace' }> | null>(null);
export type AppDirectResource = { directory: string; path: string; remote?: RemoteRuntimeTarget; expectedHost: RuntimeScope; route?: Route };
export const appDirectResource = signal<AppDirectResource | null>(null);

/** Shared voice settings SWR cache & owner-ID counter across Chat route instances. */
const voiceSettingsScope = () => app.runtimeScope()?.lease;
let dictationSnapshot: { scope: RuntimeScope; provider: SpeechSettings['sttProvider'] | null } | undefined;
let nextChatVoiceOwner = 0;

export const voiceSettingsBridge = {
  revision: signal(0),
  read: createReadSWR(voiceSettingsScope),
  getDictationSnapshot: () => dictationSnapshot,
  setDictationSnapshot(next: { scope: RuntimeScope; provider: SpeechSettings['sttProvider'] | null } | undefined) {
    dictationSnapshot = next;
  },
  nextOwnerID: () => ++nextChatVoiceOwner,
  invalidate() {
    voiceSettingsBridge.read.invalidate();
    voiceSettingsBridge.revision.set(voiceSettingsBridge.revision() + 1);
  },
};

export function retainedChatRoute(): Extract<Route, { kind: 'chat' }> | undefined {
  const routes = nav.routes(), top = displayedRoute(routes.at(-1));
  if (top?.kind === 'chat') return top;
  if (top?.kind === 'context-usage') return top.source;
  if (top?.kind === 'btw') return top.source;
  const source = top?.kind === 'project-search' ? displayedRoute(routes.at(-2)) : top;
  if (source?.kind === 'chat') return source;
  if (source?.kind === 'session-switcher') {
    const chat = displayedRoute(routes.at(top?.kind === 'project-search' ? -3 : -2));
    if (chat?.kind === 'chat' && chat.target === source.source) return chat;
  }
}

export function openBotEditor(bot?: Row) {
  nav.push({ kind: 'bot-editor', bot, defaultContext: bot ? undefined : botCreationContext.snapshot() });
}

export function openTaskEditor(item?: Row) {
  const context = item ? undefined : botCreationContext.snapshot();
  const project = context?.directory
    ? app.projects().filter(project => resourceWithin(context.directory!, project.path)).sort((a, b) => b.path.length - a.path.length)[0]
    : undefined;
  nav.push({
    kind: 'task-editor',
    item,
    creationContext: context?.directory && context.selection && project ? {
      projectID: project.id,
      directory: context.directory,
      selection: { ...context.selection, ...(context.agent ? { agent: context.agent } : {}) },
    } : undefined,
  });
}

export function showChat(route: Extract<Route, { kind: 'chat' }>) {
  nav.setRoutes([...nav.routes().slice(0, 1), route]);
}

export function openChat(target: ChatTarget, options?: { messageID?: string; forked?: boolean }) {
  showChat({ kind: 'chat', target, messageID: options?.messageID, ...(options?.forked ? { forked: true } : {}) });
}

export function openResourceFile(path: string, directory: string, targetLine?: number, remote?: RemoteRuntimeTarget) {
  const root = resourcePath(directory), absolute = resourcePath(path.startsWith('/') ? path : root + '/' + path);
  if (!resourceWithin(absolute, root)) throw new Error(t('mobile.files.error.readUnavailable'));
  const source = displayedRoute(nav.routes().at(-1));
  const sessionId = source?.kind === 'chat' && source.target.kind === 'session' && resourcePath(source.target.directory) === root ? source.target.id
    : (source?.kind === 'resource-preview' || source?.kind === 'files') && resourcePath(source.directory) === root ? source.sessionId : undefined;
  const target = remote ?? (source?.kind === 'chat' ? source.target.remote : source?.kind === 'files' || source?.kind === 'resource-preview' ? source.remote : undefined);
  nav.push({ kind: 'resource-preview', directory: root, path: absolute, targetLine, sessionId, remote: target });
}

export function openAppResourceFile(path: string, directory: string, targetLine?: number, remote?: RemoteRuntimeTarget) {
  const root = resourcePath(directory), absolute = resourcePath(path.startsWith('/') ? path : root + '/' + path);
  if (!resourceWithin(absolute, root)) throw new Error(t('mobile.files.error.readUnavailable'));
  const source = displayedRoute(nav.routes().at(-1));
  const target = remote ?? (source?.kind === 'chat' ? source.target.remote : source?.kind === 'files' || source?.kind === 'resource-preview' ? source.remote : undefined);
  const scope = app.runtimeScope();
  if (directResourcePreviewKind(absolute) && scope && !appDirectResource()) {
    const top = nav.routes().at(-1);
    appDirectResource.set({ directory: root, path: absolute, remote: target, expectedHost: scope, route: top && top.kind !== 'root' ? top : undefined });
    return;
  }
  openResourceFile(path, directory, targetLine, remote);
}

export function replaceCollectionDirectory(directory: string | undefined, route: SettingsRoute) {
  const source = nav.routes().at(-1);
  if (source?.kind !== 'settings' || source.route.page !== route.page) return;
  nav.replace({ ...source, route: { ...route, directory } });
}

export const settingsCallbacks: SettingsCallbacks = {
  onOpen: route => {
    const source = displayedRoute(nav.routes().at(-1));
    const directory = route.directory ?? (source?.kind === 'settings' ? source.route.directory
      : source?.kind === 'settings-home' || source?.kind === 'project-search' ? source.directory
      : source?.kind === 'chat' ? source.target.remote ? undefined : source.target.directory
      : source?.kind === 'new-session' ? source.directory ?? source.project?.path
      : source?.kind === 'project' ? source.project.path
      : source?.kind === 'setup-tour' || source?.kind === 'setup-tour-detail' ? source.owner.directory : undefined);
    const tourOwner = source?.kind === 'setup-tour' || source?.kind === 'setup-tour-detail' ? source.owner
      : source?.kind === 'settings' ? source.tourOwner : undefined;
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

export function createProjectsNavigation(options: { onScanQr: () => void }): ProjectsNavigation {
  return {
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
    onScanQr: options.onScanQr,
    onSwitchInstance: id => { if (id) void run(() => switchConnection(id)); else nav.push({ kind: 'settings', route: { page: 'instances' } }); },
  };
}

export function pageScope() {
  return createPageOperations().displayCurrent;
}

export function projectSearchCommands(options: { directory?: string; onOpenSetupTour: (directory?: string) => Promise<void> }): ProjectSearchCommand[] {
  const { directory, onOpenSetupTour } = options;
  const project = directory ? app.projects().filter(project => resourceWithin(directory, project.path)).sort((a, b) => b.path.length - a.path.length)[0] : undefined;
  const previous = displayedRoute(nav.routes().at(-2));
  const source = previous?.kind === 'chat' ? previous.target : undefined;
  const sourceRoute = retainedChatRoute();
  const sourceChat = sourceRoute ? mountedChats.get(sourceRoute) : undefined;
  const closeAndOpen = (route: Route) => { batch(() => { nav.pop(); nav.push(route); }); };
  return [
    ...SETTINGS_ENTRIES.map(entry => ({ id: `settings:${entry.page}`, title: t(entry.title), group: 'settings' as const, onSelect: () => closeAndOpen({ kind: 'settings', route: { page: entry.page, directory } }) })),
    { id: 'new-session', title: t('commandPalette.item.newSession'), group: 'commands', onSelect: () => closeAndOpen({ kind: 'new-session', project, directory }) },
    { id: 'setup-tour', title: t('tour.open'), group: 'commands', onSelect: () => { nav.pop(); void run(() => onOpenSetupTour(directory)); } },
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
