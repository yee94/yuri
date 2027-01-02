import { cleanup, colorScheme, computed, effect, lifecycle, signal, untracked } from 'nsh';
import { isAvailable as isDesktopAvailable, Menu, type MenuItem } from 'nsh/desktop';
import { iconSpriteData } from '../ui/src/components/icon/sprite';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { orderProjectsById, sortProjectEntries } from '../ui/src/lib/projectOrder';
import { locationSessionKey } from '../ui/src/lib/remote-projects/location';
import { readRemoteTaskRunStartedAt, type RemoteHostSummaries } from '../ui/src/lib/remote-projects/summaries';
import {
  parseHostCatalog,
  type HostConnectionState,
  type RemoteHost,
  type RemoteProject,
} from '../ui/src/lib/remote-projects/types';
import { getWorkspacePaths } from '../ui/src/lib/workspacePaths';
import type { HubProjectLayout } from '../ui/src/queries/hubProjectLayout';
import type { Point } from 'nsh';
import { nativeAppearance } from './appearance';
import { nativeWebThemeForVariant } from './appearance-core';
import { useDesktopWindowActions, useDesktopWindowState } from './desktop-state';
import { openDesktopRemoteDesktopWindow } from './desktop-remote-desktop-window';
import { subscribeDesktopPrimaryModifier } from './desktop-shortcuts';
import { resolveDesktopSessionHoverModel } from './desktop-session-hover-core';
import {
  formatWorktreeDirectorySubtitle,
  remoteSessionEntityKey,
  remoteSessionLocationIdentity,
  type RemoteProjectSourceInput,
  type RemoteTaskSourceInput,
} from './desktop-sidebar-model';
import { desktopPalette } from './desktop-theme';
import { resolveProjectAccentColor } from './settings-projects-core';
import { showNativeConfirm } from './confirm-dialog';
import { Icon } from './Icon';
import { t } from './i18n';
import {
  createDebouncedCallback,
  createRuntimeEvent,
  createStore,
  type ScopeLaneController,
} from './kit';
import { nameOf, record, text, type ChatTarget, type ProjectSortOrder, type RemoteProjectDraftTarget } from './model';
import { NativeProjectIcon } from './projects-icon';
import { configuredProjectIcon } from './projects-presentation';
import {
  createRemoteProjectCatalog,
  REMOTE_CATALOG_PREWARM_FRESH_MS,
  remoteCatalogCacheScope,
  remoteProjectCatalogCache,
  remoteProjectDraft,
  type RemoteProjectEntry,
  type RemoteProjectSessionTarget,
} from './projects-remote-catalog';
import { bindRemoteRequest, observeRemoteCatalog, type RemoteRuntimeTarget } from './runtime';
import { sameRuntimeScope } from './runtime-scope';
import { app, subscribeRemoteSessionActivity, subscribeRemoteSessionTitle } from './state';
import { followRemoteSmartSessionTitle, requestSmartSessionTitle } from './session-title-actions';
import {
  buildSessionReorderMutation,
  effectiveRemoteOrder,
  remoteOrderScopeKey,
  orderScopedSessions,
  parseSessionOrderSnapshot,
  type SessionOrderSnapshot,
} from './session-order';

export type RemoteHostStatusTone = 'online' | 'connecting' | 'warning' | 'offline';

export type RemoteHostStatusDisplay = Readonly<{
  state: HostConnectionState;
  tone: RemoteHostStatusTone;
  labelKey: I18nKey;
  online: boolean;
  unauthorized: boolean;
  unavailable: boolean;
  canRetry: boolean;
}>;

export type RemoteSidebarSessionRow = Readonly<{
  id: string;
  title: string;
  directory: string;
  updated: number;
  activity: number;
  created: number;
  workspaceId: string | null;
  archived: boolean;
  archivedAt: number;
  hasChildren?: boolean;
  branch?: string;
  model?: { providerID: string; id: string; variant?: string };
  metadata?: Record<string, unknown>;
  sourceDeviceName?: string;
  swarmWriterEpoch?: number;
}>;

export type RemoteProjectStateLike = Readonly<{
  rows: readonly RemoteSidebarSessionRow[];
  summary?: RemoteHostSummaries;
  hasMore: boolean;
  online: boolean;
  loading: boolean;
  complete: boolean;
}>;

export type RemoteSidebarProjectItem = Readonly<{
  entry: RemoteProjectEntry;
  label: string;
  hostName: string;
  isSshHost: boolean;
  online: boolean;
  loading: boolean;
  hasMore: boolean;
  complete: boolean;
  status: RemoteHostStatusDisplay;
  rows: readonly RemoteSidebarSessionRow[];
  runningSessionIds: ReadonlySet<string>;
  unreadSessionIds: ReadonlySet<string>;
  pinnedSessionIds: ReadonlySet<string>;
  runStartedAtBySessionId: ReadonlyMap<string, number>;
}>;

export type RemoteHostGroup = Readonly<{
  hostId: string;
  hostName: string;
  host?: RemoteHost;
  status: RemoteHostStatusDisplay;
  projects: readonly RemoteSidebarProjectItem[];
}>;

export type RemoteTaskItem = Readonly<{
  key: string;
  hostId: string;
  hostName: string;
  entry: RemoteProjectEntry;
  projectLabel: string;
  session: RemoteSidebarSessionRow;
  running: boolean;
  unread: boolean;
  pinned: boolean;
  branch?: string;
  worktreeLabel?: string;
  runStartedAt?: number | null;
}>;

export type DesktopRemoteTaskEntry = RemoteTaskItem & Readonly<{
  identity: string;
}>;

export type RemoteCatalogMeta = Readonly<{
  supported: boolean;
  hubId: string;
  hosts: readonly RemoteHost[];
}>;

type RemoteMenuIconName = keyof typeof iconSpriteData;
const remoteMenuIconCache = new Map<string, string>();
function remoteMenuIcon(name: RemoteMenuIconName): string | undefined {
  const cached = remoteMenuIconCache.get(name);
  if (cached) return cached;
  const body = iconSpriteData[name];
  if (!body) return undefined;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  const uri = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  remoteMenuIconCache.set(name, uri);
  return uri;
}

export const DEFAULT_REMOTE_VISIBLE_SESSIONS = 5;
const VISIBLE_SESSIONS_STEP = 10;

export function parseRemoteCatalogSnapshot(payload: unknown): RemoteCatalogMeta | null {
  try {
    const parsed = parseHostCatalog(payload);
    return {
      supported: parsed.supported,
      hubId: parsed.hubId,
      hosts: parsed.hosts,
    };
  } catch {
    return null;
  }
}

export function shouldShowRemoteSection(input: {
  supported: boolean;
  hosts: readonly RemoteHost[];
  entries: readonly RemoteProjectEntry[];
}): boolean {
  return input.supported && input.entries.length > 0;
}

export function resolveRemoteHostStatus(
  host?: RemoteHost,
  project?: RemoteProject,
  entryOnline?: boolean,
): RemoteHostStatusDisplay {
  if (project?.remoteState === 'remote-removed') {
    return {
      state: host?.state ?? 'offline',
      tone: 'offline',
      labelKey: 'remoteProjects.remote-removed',
      online: false,
      unauthorized: false,
      unavailable: true,
      canRetry: false,
    };
  }
  if (project?.remoteState === 'host-unavailable' || !host || host.available === false) {
    return {
      state: host?.state ?? 'offline',
      tone: 'offline',
      labelKey: 'remoteProjects.host-unavailable',
      online: false,
      unauthorized: host?.state === 'unauthorized',
      unavailable: true,
      canRetry: !!host && host.available !== false,
    };
  }
  if (host.state === 'connected') {
    if (entryOnline === false) {
      return {
        state: 'connected',
        tone: 'warning',
        labelKey: 'remoteProjects.unknown',
        online: false,
        unauthorized: false,
        unavailable: false,
        canRetry: true,
      };
    }
    return {
      state: 'connected',
      tone: 'online',
      labelKey: 'remoteProjects.state.connected',
      online: true,
      unauthorized: false,
      unavailable: false,
      canRetry: false,
    };
  }
  if (host.state === 'connecting') {
    return {
      state: 'connecting',
      tone: 'connecting',
      labelKey: 'remoteProjects.state.connecting',
      online: false,
      unauthorized: false,
      unavailable: false,
      canRetry: false,
    };
  }
  if (host.state === 'unauthorized') {
    return {
      state: 'unauthorized',
      tone: 'warning',
      labelKey: 'remoteProjects.state.unauthorized',
      online: false,
      unauthorized: true,
      unavailable: true,
      canRetry: true,
    };
  }
  if (host.state === 'degraded') {
    return {
      state: 'degraded',
      tone: 'warning',
      labelKey: 'remoteProjects.state.degraded',
      online: false,
      unauthorized: false,
      unavailable: false,
      canRetry: true,
    };
  }
  if (host.state === 'incompatible') {
    return {
      state: 'incompatible',
      tone: 'offline',
      labelKey: 'remoteProjects.state.incompatible',
      online: false,
      unauthorized: false,
      unavailable: true,
      canRetry: false,
    };
  }
  if (host.state === 'idle') {
    return {
      state: 'idle',
      tone: 'offline',
      labelKey: 'remoteProjects.state.idle',
      online: false,
      unauthorized: false,
      unavailable: false,
      canRetry: true,
    };
  }
  return {
    state: 'offline',
    tone: 'offline',
    labelKey: 'remoteProjects.state.offline',
    online: false,
    unauthorized: false,
    unavailable: true,
    canRetry: true,
  };
}

function remoteProjectLabel(project: RemoteProject): string {
  return project.label?.trim() || nameOf(project.path.replace(/\\/g, '/'));
}

function extractSummarySessionFlags(summary: RemoteHostSummaries | undefined, online: boolean): {
  runningSessionIds: Set<string>;
  unreadSessionIds: Set<string>;
  pinnedSessionIds: Set<string>;
  runStartedAtBySessionId: Map<string, number>;
} {
  const runningSessionIds = new Set<string>();
  const unreadSessionIds = new Set<string>();
  const pinnedSessionIds = new Set<string>(summary?.pinnedSessionIds ?? []);
  const runStartedAtBySessionId = new Map<string, number>();
  if (!summary) return { runningSessionIds, unreadSessionIds, pinnedSessionIds, runStartedAtBySessionId };
  if (online && !summary.stale) {
    for (const dir of summary.directories) {
      for (const session of dir.sessions) {
        const status = record(record(record(session.metadata).yuri).sessionStatus);
        const statusType = text(status.type);
        if (statusType === 'busy' || statusType === 'retry') {
          runningSessionIds.add(session.id);
          const changedAt =
            typeof status.changedAt === 'number' && Number.isFinite(status.changedAt) && status.changedAt > 0
              ? status.changedAt
              : 0;
          if (changedAt > 0) runStartedAtBySessionId.set(session.id, changedAt);
        }
      }
    }
  }
  for (const [sid, unread] of Object.entries(summary.unread?.sessions ?? {})) {
    if (unread.unreadCount > 0) unreadSessionIds.add(sid);
  }
  return { runningSessionIds, unreadSessionIds, pinnedSessionIds, runStartedAtBySessionId };
}

export function groupRemoteProjectsByHost(input: {
  supported: boolean;
  hosts: readonly RemoteHost[];
  entries: readonly RemoteProjectEntry[];
  stateFor: (entry: RemoteProjectEntry) => RemoteProjectStateLike;
  searchQuery: string;
}): RemoteHostGroup[] {
  if (!input.supported) return [];
  const q = input.searchQuery.trim().toLowerCase();
  const hostOrder: string[] = [];
  const hostMap = new Map<string, RemoteHost | undefined>();
  const projectsByHost = new Map<string, RemoteProjectEntry[]>();

  const ensureHost = (hostId: string, host?: RemoteHost) => {
    if (!hostMap.has(hostId)) {
      hostOrder.push(hostId);
      hostMap.set(hostId, host);
      projectsByHost.set(hostId, []);
    } else if (host && !hostMap.get(hostId)) {
      hostMap.set(hostId, host);
    }
  };

  for (const host of input.hosts) ensureHost(host.id, host);
  for (const entry of input.entries) {
    ensureHost(entry.project.hostId, entry.host);
    projectsByHost.get(entry.project.hostId)!.push(entry);
  }

  const groups: RemoteHostGroup[] = [];
  for (const hostId of hostOrder) {
    const host = hostMap.get(hostId);
    const hostName = host?.name || hostId;
    const isSshHost = host?.source === 'ssh';
    const hostMatches = !q || hostName.toLowerCase().includes(q);
    const hostStatus = resolveRemoteHostStatus(host);
    const rawEntries = projectsByHost.get(hostId) ?? [];
    const projects: RemoteSidebarProjectItem[] = [];

    for (const entry of rawEntries) {
      const state = input.stateFor(entry);
      const label = remoteProjectLabel(entry.project);
      const flags = extractSummarySessionFlags(state.summary, state.online);
      const sortedRows = [...state.rows]
        .filter(row => !row.archived)
        .sort(
          (a, b) =>
            Number(flags.pinnedSessionIds.has(b.id)) - Number(flags.pinnedSessionIds.has(a.id)) ||
            b.activity - a.activity,
        );
      const projectMatches =
        hostMatches ||
        label.toLowerCase().includes(q) ||
        entry.project.path.toLowerCase().includes(q);
      const filteredRows = projectMatches
        ? sortedRows
        : sortedRows.filter(
            row => row.title.toLowerCase().includes(q) || row.directory.toLowerCase().includes(q),
          );
      if (q && !projectMatches && filteredRows.length === 0) continue;
      projects.push({
        entry,
        label,
        hostName: entry.host?.name || hostName,
        isSshHost: (entry.host ?? host)?.source === 'ssh' || isSshHost,
        online: state.online,
        loading: state.loading,
        hasMore: state.hasMore,
        complete: state.complete,
        status: resolveRemoteHostStatus(entry.host ?? host, entry.project, state.online),
        rows: filteredRows,
        runningSessionIds: flags.runningSessionIds,
        unreadSessionIds: flags.unreadSessionIds,
        pinnedSessionIds: flags.pinnedSessionIds,
        runStartedAtBySessionId: flags.runStartedAtBySessionId,
      });
    }

    if (projects.length === 0) continue;
    groups.push({ hostId, hostName, host, status: hostStatus, projects });
  }

  return groups;
}

export function projectRemoteTaskItems(input: {
  supported: boolean;
  entries: readonly RemoteProjectEntry[];
  stateFor: (entry: RemoteProjectEntry) => RemoteProjectStateLike;
  worktreeFor?: (key: string, dir: string) => { branch?: string; path?: string; name?: string } | undefined;
  searchQuery: string;
}): RemoteTaskItem[] {
  if (!input.supported) return [];
  const q = input.searchQuery.trim().toLowerCase();
  const byKey = new Map<string, RemoteTaskItem>();

  for (const entry of input.entries) {
    const state = input.stateFor(entry);
    if (!state.rows.length) continue;
    const hostName = entry.host?.name ?? entry.project.hostId;
    const projectLabel = remoteProjectLabel(entry.project);
    const flags = extractSummarySessionFlags(state.summary, state.online);

    for (const row of state.rows) {
      if (row.archived) continue;
      if (q) {
        const matched =
          row.title.toLowerCase().includes(q) ||
          row.directory.toLowerCase().includes(q) ||
          projectLabel.toLowerCase().includes(q) ||
          hostName.toLowerCase().includes(q);
        if (!matched) continue;
      }
      const dedupeKey = JSON.stringify([
        entry.target?.hubId ?? '',
        entry.project.hostId,
        entry.target?.instanceId ?? '',
        row.id,
      ]);
      const wt = input.worktreeFor?.(entry.key, row.directory);
      const branchRaw = wt?.branch?.trim();
      const branch = branchRaw && branchRaw !== 'HEAD' ? branchRaw : undefined;
      const worktreeLabel = !branch && wt ? formatWorktreeDirectorySubtitle(wt.path ?? row.directory, row.directory, wt.name) : '';
      const runStartedAt = flags.runStartedAtBySessionId.get(row.id) ?? null;
      const candidate: RemoteTaskItem = {
        key: dedupeKey,
        hostId: entry.project.hostId,
        hostName,
        entry,
        projectLabel,
        session: row,
        running: flags.runningSessionIds.has(row.id),
        unread: flags.unreadSessionIds.has(row.id),
        pinned: flags.pinnedSessionIds.has(row.id),
        ...(branch ? { branch } : {}),
        ...(worktreeLabel ? { worktreeLabel } : {}),
        ...(runStartedAt !== null ? { runStartedAt } : {}),
      };
      const existing = byKey.get(dedupeKey);
      if (
        !existing ||
        candidate.session.activity > existing.session.activity
      ) {
        byKey.set(dedupeKey, candidate);
      }
    }
  }

  return [...byKey.values()].sort((a, b) => b.session.activity - a.session.activity);
}

export function buildRemoteSessionChatTarget(
  target: RemoteProjectSessionTarget,
  entry: RemoteProjectEntry,
): ChatTarget {
  const remote: RemoteRuntimeTarget = {
    hubId: target.hubId,
    hostId: target.hostId,
    instanceId: target.instanceId,
    ...(target.scopeGeneration ? { scopeGeneration: target.scopeGeneration } : {}),
  };
  const hostLabel = entry.host?.name ?? entry.project.hostId;
  const remoteProject = remoteProjectDraft(entry.project, remote, hostLabel, target.directory);
  return {
    kind: 'session',
    id: target.sessionId,
    title: target.title || remoteProject.project.name,
    directory: target.directory,
    remote,
    remoteProject,
  };
}

function refreshedRemoteTarget(remote: RemoteRuntimeTarget | undefined, meta: RemoteCatalogMeta | null | undefined) {
  if (!remote || !meta?.supported || !meta.hubId || meta.hubId !== remote.hubId) return null;
  const host = meta.hosts.find(item => item.id === remote.hostId);
  if (!host || host.state !== 'connected' || host.available === false || host.instanceId !== remote.instanceId) return null;
  const scopeGeneration = host.scopeGeneration?.trim();
  return scopeGeneration && scopeGeneration !== remote.scopeGeneration ? { ...remote, scopeGeneration } : null;
}

export function reconcileActiveRemoteChatScope(
  activeChat: ChatTarget | null,
  meta: RemoteCatalogMeta | null | undefined,
): ChatTarget | null {
  if (!activeChat || activeChat.kind !== 'session' || !activeChat.remote) return null;
  const nextRemote = refreshedRemoteTarget(activeChat.remote, meta);
  if (!nextRemote) return null;
  return {
    ...activeChat,
    remote: nextRemote,
    ...(activeChat.remoteProject
      ? {
          remoteProject: {
            ...activeChat.remoteProject,
            remote: nextRemote,
          },
        }
      : {}),
  };
}

export function isRemoteSessionActive(
  activeChat: ChatTarget | null,
  target: RemoteRuntimeTarget | undefined,
  sessionId: string,
  directory: string,
): boolean {
  if (!activeChat || activeChat.kind !== 'session' || !activeChat.remote || !target) return false;
  return (
    activeChat.id === sessionId &&
    activeChat.directory === directory &&
    activeChat.remote.hubId === target.hubId &&
    activeChat.remote.hostId === target.hostId &&
    activeChat.remote.instanceId === target.instanceId &&
    (activeChat.remote.scopeGeneration ?? undefined) === (target.scopeGeneration ?? undefined)
  );
}

export function remoteProjectIconColor(key: string | null | undefined): string {
  const p = desktopPalette();
  if (!key) return p.mutedForeground;
  const colors = nativeWebThemeForVariant(nativeAppearance.current(), (nativeAppearance.desktop?.()?.scheme() ?? colorScheme()))?.colors;
  return resolveProjectAccentColor(key, colors, p);
}

export type RemoteSidebarStatusProjection = Readonly<{
  runningEntityKeys: ReadonlySet<string>;
  unreadEntityKeys: ReadonlySet<string>;
  pinnedEntityKeys: ReadonlySet<string>;
  runStartEntries: ReadonlyArray<readonly [string, number]>;
}>;

export type DesktopRemoteSidebarControllerOptions = {
  hostLane: ScopeLaneController;
  alive: () => boolean;
  /** Disables legacy Hub `/api/hosts` catalog fetching, caching, SSE observation, and layout syncing (e.g., while Swarm is resolving or authenticated). */
  enabled?: () => boolean;
  searchQuery: () => string;
  onOpenRemoteSession: (target: RemoteProjectSessionTarget, entry: RemoteProjectEntry) => void;
  onNewRemoteSession: (draft: RemoteProjectDraftTarget) => void;
  onStartRenameRemoteSession?: (entry: RemoteProjectEntry, row: RemoteSidebarSessionRow) => void;
  onHydrateCollapsed?: (collapsedIds: readonly string[]) => void;
};

/**
 * Layer 2 Remote Hub Adapter: owns catalog SWR, SSE observation, per-project memoized
 * row sorting, O(1) leaf status projection, and host-scoped mutations/menus behind a
 * narrow interface consumed by DesktopSidebar.
 */
export function createDesktopRemoteSidebarController(options: DesktopRemoteSidebarControllerOptions) {
  const { desktopClearSidebarEnterRename, desktopShowToast, desktopState, runInWindow } = useDesktopWindowActions();
  const { hostLane, alive } = options;
  const isEnabled = () => (options.enabled ? options.enabled() : true);
  const revision = signal(0);
  const catalogMeta = signal<RemoteCatalogMeta | null>(null);
  const [ui, setUi] = createStore({
    visibleLimits: {} as Record<string, number>,
    orderOverrides: {} as Record<string, SessionOrderSnapshot>,
  });
  const titleOverrides = new Map<string, { remote: RemoteRuntimeTarget; title: string; updated: number }>();
  const titleRevision = signal(0);

  let seq = 0;
  let stopCatalog: (() => void) | undefined;
  let observedLane: ReturnType<ScopeLaneController['lane']> = null;
  let observedHub: string | undefined;
  let hydratedLayoutHub: string | null = null;
  let layoutWriteQueue: Promise<void> = Promise.resolve();

  // Bounded per-revision caches: avoid redundant `projectState` and `orderScopedSessions`
  // work when unrelated local state or collapse toggles recompute `sidebarItems`.
  const projectStateCache = new Map<string, ReturnType<ReturnType<typeof createRemoteProjectCatalog>['projectState']>>();
  function titlesChanged(remote?: RemoteRuntimeTarget) {
    for (const entry of catalog.entries()) {
      if (!remote || (entry.target?.hubId === remote.hubId && entry.target.hostId === remote.hostId)) {
        projectStateCache.delete(entry.key);
      }
    }
    titleRevision.set(untracked(titleRevision) + 1);
  }
  const orderedRowsCache = new Map<
    string,
    {
      rowsRef: readonly RemoteSidebarSessionRow[];
      orderSnap: SessionOrderSnapshot | null;
      pinnedKey: string;
      query: string;
      ordered: RemoteSidebarSessionRow[];
    }
  >();
  const remoteOrderWriteSeqByKey = new Map<string, number>();
  const remoteOrderWriteQueueByKey = new Map<string, Promise<void>>();
  const remoteOrderWriteTimerByKey = new Map<string, { timer: ReturnType<typeof setTimeout>; flush: () => void }>();
  const confirmedRemoteOrderByKey = new Map<string, SessionOrderSnapshot | null>();

  function clearRemoteOrderWriteTimers() {
    for (const pending of remoteOrderWriteTimerByKey.values()) {
      clearTimeout(pending.timer);
    }
    remoteOrderWriteTimerByKey.clear();
  }

  function flushRemoteOrderWriteTimers() {
    if (remoteOrderWriteTimerByKey.size === 0) return;
    const entries = [...remoteOrderWriteTimerByKey.entries()];
    remoteOrderWriteTimerByKey.clear();
    for (const [, pending] of entries) {
      clearTimeout(pending.timer);
      pending.flush();
    }
  }

  cleanup(
    subscribeDesktopPrimaryModifier(held => {
      if (!held) flushRemoteOrderWriteTimers();
    }),
  );

  let activeCacheScope: string | null = null;
  let activeCacheLease: string | null = null;
  let hydrating = false;
  const currentConnection = () => (typeof app.connection === 'function' ? app.connection() : null);

  const catalog = createRemoteProjectCatalog(kind => {
    if (kind === 'collapse') return;
    projectStateCache.clear();
    if (!hydrating && activeCacheScope && hostLane.current()) {
      const snap = catalog.exportSnapshot();
      if (snap) remoteProjectCatalogCache.write(activeCacheScope, snap, { lease: activeCacheLease });
    }
    revision.set(++seq);
  });

  const scheduleRefresh = createDebouncedCallback(() => {
    if (untracked(isEnabled) && hostLane.current()) void catalog.refresh(false);
  }, 150);

  const invalidate = () => {
    if (!untracked(isEnabled)) return;
    catalog.invalidate();
    if (hostLane.current()) scheduleRefresh.run();
  };

  const desktopWindow = useDesktopWindowState();
  let wasFocused = false;
  effect(() => {
    const enabled = isEnabled();
    const focused = enabled && desktopWindow.windowFocused() && lifecycle() === 'active';
    if (focused && !wasFocused && catalog.observationHub()) scheduleRefresh.run();
    wasFocused = focused;
  });

  createRuntimeEvent(
    {
      events: ['reconnected', 'yuri:event-stream-ready', 'yuri:projects-changed', 'yuri:project-order-changed'],
      active: () => isEnabled() && hostLane.displayCurrent(),
    },
    invalidate,
  );

  // Remote session create/send bumps this revision so the sidebar refetches before the upstream SSE channel opens.
  let seenCatalogSyncRevision = untracked(desktopState.remoteCatalogSyncRevision);
  effect(() => {
    const rev = desktopState.remoteCatalogSyncRevision();
    untracked(() => {
      if (rev === seenCatalogSyncRevision) return;
      seenCatalogSyncRevision = rev;
      if (!untracked(isEnabled) || !hostLane.current()) return;
      // invalidate() makes an in-flight refresh queue a follow-up read instead of dropping this one.
      catalog.invalidate();
      void catalog.refresh(true);
    });
  });

  cleanup(
    subscribeRemoteSessionActivity(() => {
      if (!untracked(isEnabled) || !hostLane.current()) return;
      catalog.invalidate();
      void catalog.refresh(true);
    }),
  );

  cleanup(subscribeRemoteSessionTitle((scope, remote, directory, id, title, updated) => {
    const op = untracked(hostLane.lane);
    if (!op?.current() || !sameRuntimeScope(op.scope, scope)) return;
    const identity = locationSessionKey({ hubId: remote.hubId, hostId: remote.hostId, directory }, id);
    const prior = titleOverrides.get(identity);
    if (prior && prior.remote.instanceId === remote.instanceId && prior.remote.scopeGeneration === remote.scopeGeneration && prior.updated > updated) return;
    titleOverrides.set(identity, { remote, title, updated });
    titlesChanged(remote);
  }));

  let boundHostID: string | null = null;
  effect(() => {
    const enabled = isEnabled();
    const op = hostLane.lane();
    const scope = op?.scope;
    untracked(() => {
      scheduleRefresh.cancel();
      if (!enabled) {
        stopCatalog?.();
        stopCatalog = undefined;
        observedLane = null;
        observedHub = undefined;
        activeCacheScope = null;
        activeCacheLease = null;
        boundHostID = null;
        projectStateCache.clear();
        orderedRowsCache.clear();
        hydratedLayoutHub = null;
        clearRemoteOrderWriteTimers();
        remoteOrderWriteSeqByKey.clear();
        remoteOrderWriteQueueByKey.clear();
        confirmedRemoteOrderByKey.clear();
        catalogMeta.set(null);
        catalog.bind(undefined);
        return;
      }
      const hostChanged = !scope || scope.hostID !== boundHostID;
      boundHostID = scope?.hostID ?? null;
      if (hostChanged) {
        projectStateCache.clear();
        orderedRowsCache.clear();
        hydratedLayoutHub = null;
        clearRemoteOrderWriteTimers();
        remoteOrderWriteSeqByKey.clear();
        remoteOrderWriteQueueByKey.clear();
        confirmedRemoteOrderByKey.clear();
        setUi({ visibleLimits: {}, orderOverrides: {} });
        catalogMeta.set(null);
      }
      if (titleOverrides.size && (hostChanged || scope?.lease !== activeCacheLease)) {
        titleOverrides.clear();
        titlesChanged();
      }
      if (!op || !scope) {
        if (hostLane.displayCurrent() && boundHostID !== null) {
          catalog.suspend();
          return;
        }
        activeCacheScope = null;
        activeCacheLease = null;
        catalog.bind(undefined);
        return;
      }
      const persistScope = remoteCatalogCacheScope(currentConnection() ?? { id: scope.hostID }, false);
      activeCacheScope = persistScope;
      activeCacheLease = scope.lease;
      const cached = persistScope ? remoteProjectCatalogCache.peek(persistScope) : undefined;
      const seedLive = Boolean(cached && cached.lease !== null && cached.lease === scope.lease);
      const seedFresh = Boolean(seedLive && cached && Date.now() - cached.updatedAt < REMOTE_CATALOG_PREWARM_FRESH_MS);
      hydrating = true;
      try {
        catalog.bind({
          cacheKey: JSON.stringify([scope.hostID, scope.lease]),
          ...(cached ? { seed: { snapshot: cached.snapshot, live: seedLive, fresh: seedFresh } } : {}),
          current: op.current,
          readCatalog: async () => {
            const payload = await op.request('/api/hosts');
            if (op.current()) {
              const parsed = parseRemoteCatalogSnapshot(payload);
              if (parsed) catalogMeta.set(parsed);
            }
            return payload;
          },
          connectHost: hostId => op.request(`/api/hosts/${encodeURIComponent(hostId)}/connect`, 'POST'),
          readLayout: () => op.request('/api/config/settings'),
          promote: activity => op.request('/api/config/settings', 'PUT', { promoteProjects: { activity } }),
          readPage: (target, path) => bindRemoteRequest(scope, target)(path),
          readSummary: (target, path) => bindRemoteRequest(scope, target)(path),
          readTaskIndex: target => bindRemoteRequest(scope, target)('/api/yuri/session-index'),
          readUnread: target => bindRemoteRequest(scope, target)('/api/yuri/session-unread'),
        });
      } finally {
        hydrating = false;
      }
    });
  });

  const observationHub = computed(() => {
    if (!isEnabled()) return undefined;
    revision();
    const meta = catalogMeta();
    return catalog.observationHub() ?? (meta?.supported && meta.hosts.length > 0 ? meta.hubId : undefined);
  });

  effect(() => {
    const op = hostLane.lane();
    const hubId = observationHub();
    untracked(() => {
      if (op !== observedLane || hubId !== observedHub) {
        observedLane = op;
        observedHub = hubId;
        stopCatalog?.();
        stopCatalog =
          hubId && op?.scope && op.current()
            ? observeRemoteCatalog(op.scope, hubId, invalidate)
            : undefined;
      }
    });
  });

  effect(() => {
    revision();
    const layout = catalog.layout();
    const hubId = catalog.layoutHub();
    if (!hubId || !layout || hydratedLayoutHub === hubId) return;
    hydratedLayoutHub = hubId;
    const collapsedIds = Object.entries(layout.collapsed)
      .filter(([, isCollapsed]) => isCollapsed === true)
      .map(([id]) => id);
    if (collapsedIds.length > 0) {
      untracked(() => {
        options.onHydrateCollapsed?.(collapsedIds);
      });
    }
  });

  effect(() => {
    const meta = catalogMeta();
    const cur = desktopState.activeChat();
    const next = reconcileActiveRemoteChatScope(cur, meta);
    if (!next) return;
    untracked(() => {
      if (desktopState.activeChat() === cur) {
        desktopState.activeChat.set(next);
      }
    });
  });

  effect(() => {
    const meta = catalogMeta();
    if (!meta?.supported) return;
    const tabs = desktopState.contextTabs();
    const next = tabs.map(tab => {
      if (tab.kind === 'chat') {
        const target = reconcileActiveRemoteChatScope(tab.target, meta);
        return target ? { ...tab, target } : tab;
      }
      if (tab.kind !== 'file' && tab.kind !== 'diff' && tab.kind !== 'btw') return tab;
      const remote = refreshedRemoteTarget(tab.remote, meta);
      if (!remote) return tab;
      if (tab.kind === 'diff' && tab.turnSource) return { ...tab, remote, turnSource: { ...tab.turnSource, remote } };
      return { ...tab, remote };
    });
    if (next.some((tab, i) => tab !== tabs[i])) desktopState.contextTabs.set(next);
  });

  cleanup(() => {
    flushRemoteOrderWriteTimers();
    scheduleRefresh.cancel();
    stopCatalog?.();
    catalog.bind(undefined);
    projectStateCache.clear();
    orderedRowsCache.clear();
    remoteOrderWriteSeqByKey.clear();
    remoteOrderWriteQueueByKey.clear();
    confirmedRemoteOrderByKey.clear();
  });

  const orderedEntries = computed<readonly RemoteProjectEntry[]>(() => {
    revision();
    if (!hostLane.displayCurrent()) return [];
    const entries = catalog.entries();
    const layout = catalog.layout();
    const sortOrder = catalog.sortOrder();
    return sortProjectEntries(
      orderProjectsById(
        entries.map(entry => ({ ...entry.project, entry })),
        layout?.order,
      ),
      sortOrder,
    ).map(item => item.entry);
  });

  const projectStateFor = (entry: RemoteProjectEntry) => {
    const cached = projectStateCache.get(entry.key);
    if (cached) return cached;
    const computedState = catalog.projectState(entry.key);
    if (titleOverrides.size && entry.target) {
      const remote = entry.target;
      const confirmed = new Set<string>();
      const pending = new Set<string>();
      const applyTitle = (row: (typeof computedState.rows)[number]) => {
        const identity = remoteSessionLocationIdentity(entry, row.directory, row.id);
        const override = titleOverrides.get(identity);
        if (!override) return row;
        if (remote.instanceId !== override.remote.instanceId || remote.scopeGeneration !== override.remote.scopeGeneration ||
            row.title === override.title || (Number.isFinite(override.updated) && row.updated > override.updated)) {
          confirmed.add(identity);
          return row;
        }
        pending.add(identity);
        return { ...row, title: override.title };
      };
      computedState.rows = computedState.rows.map(applyTitle);
      computedState.taskRows = computedState.taskRows.map(applyTitle);
      // A paginated row and its task-index counterpart can catch up independently.
      for (const identity of confirmed) if (!pending.has(identity)) titleOverrides.delete(identity);
    }
    projectStateCache.set(entry.key, computedState);
    return computedState;
  };

  function resolveCachedOrderedRows(
    entry: RemoteProjectEntry,
    rawRows: readonly RemoteSidebarSessionRow[],
    summaryOrder: SessionOrderSnapshot | null,
    overrideOrder: SessionOrderSnapshot | undefined,
    pinnedIds: ReadonlySet<string>,
    query: string,
    projectMatches: boolean,
  ): RemoteSidebarSessionRow[] {
    const orderSnap = effectiveRemoteOrder(summaryOrder, overrideOrder);
    const filterKey = projectMatches ? '' : query;
    const pinnedKey = pinnedIds.size === 0 ? '' : [...pinnedIds].join('\0');
    const hit = orderedRowsCache.get(entry.key);
    if (
      hit &&
      hit.rowsRef === rawRows &&
      hit.orderSnap === orderSnap &&
      hit.pinnedKey === pinnedKey &&
      hit.query === filterKey
    ) {
      return hit.ordered;
    }
    const unarchived = rawRows.filter(row => !row.archived);
    const ordered = orderScopedSessions(
      unarchived,
      remoteOrderScopeKey(entry.project),
      orderSnap,
      r => r.activity,
      pinnedIds.size > 0 ? { pinnedIds } : undefined,
    );
    const filtered = filterKey
      ? ordered.filter(
          row => row.title.toLowerCase().includes(filterKey) || row.directory.toLowerCase().includes(filterKey),
        )
      : ordered;
    orderedRowsCache.set(entry.key, {
      rowsRef: rawRows,
      orderSnap,
      pinnedKey,
      query: filterKey,
      ordered: filtered,
    });
    return filtered;
  }

  /**
   * Single-pass remote snapshot over all catalog entries: produces project sources,
   * task sources, O(1) lookup map by project ID, and leaf status flags in one O(P + S) sweep.
   */
  const snapshot = computed(() => {
    revision();
    const meta = catalogMeta();
    const orderOverrides = ui.orderOverrides();
    titleRevision();
    if (!isEnabled() || !meta || !meta.supported || !hostLane.displayCurrent()) {
      return {
        projects: [] as RemoteProjectSourceInput[],
        projectById: new Map<string, RemoteProjectSourceInput>(),
        tasks: [] as RemoteTaskSourceInput[],
        status: {
          runningEntityKeys: new Set<string>(),
          unreadEntityKeys: new Set<string>(),
          pinnedEntityKeys: new Set<string>(),
          runStartEntries: [] as Array<readonly [string, number]>,
        } satisfies RemoteSidebarStatusProjection,
      };
    }

    const hostById = new Map(meta.hosts.map(h => [h.id, h]));
    const q = options.searchQuery().trim().toLowerCase();
    const projects: RemoteProjectSourceInput[] = [];
    const projectById = new Map<string, RemoteProjectSourceInput>();
    const tasksByKey = new Map<string, RemoteTaskSourceInput & { stamp: number }>();
    const runningEntityKeys = new Set<string>();
    const unreadEntityKeys = new Set<string>();
    const pinnedEntityKeys = new Set<string>();
    const runStartByEntity = new Map<string, number>();

    for (const entry of orderedEntries()) {
      const host = entry.host ?? hostById.get(entry.project.hostId);
      const hostName = host?.name || entry.project.hostId;
      const isSshHost = host?.source === 'ssh';
      const state = projectStateFor(entry);
      const label = remoteProjectLabel(entry.project);
      const flags = extractSummarySessionFlags(state.summary, state.online);
      const projectMatches =
        !q ||
        hostName.toLowerCase().includes(q) ||
        label.toLowerCase().includes(q) ||
        entry.project.path.toLowerCase().includes(q);
      const orderedRows = resolveCachedOrderedRows(
        entry,
        state.rows,
        state.summary?.order ?? null,
        orderOverrides[entry.key],
        flags.pinnedSessionIds,
        q,
        projectMatches,
      );

      if (!q || projectMatches || orderedRows.length > 0) {
        const source: RemoteProjectSourceInput = {
          entry,
          label,
          hostName,
          isSshHost,
          online: state.online,
          loading: state.loading,
          hasMore: state.hasMore,
          complete: state.complete,
          status: resolveRemoteHostStatus(host, entry.project, state.online),
          orderedRows,
          latestActivity: Math.max(state.rows[0]?.activity ?? 0, state.taskRows[0]?.activity ?? 0),
          runningSessionIds: flags.runningSessionIds,
        };
        projects.push(source);
        projectById.set(entry.project.id, source);
      }

      const taskRows = new Map(
        state.taskRows.map(row => [row.id, row] as const),
      );
      for (const rawRow of state.rows) {
        if (taskRows.has(rawRow.id) || flags.pinnedSessionIds.has(rawRow.id)) {
          taskRows.set(rawRow.id, rawRow);
        }
      }
      for (const row of taskRows.values()) {
        if (row.archived) continue;
        const identity = remoteSessionLocationIdentity(entry, row.directory, row.id);
        const entityKey = remoteSessionEntityKey(identity);
        const isRunning = flags.runningSessionIds.has(row.id);
        const isUnread = flags.unreadSessionIds.has(row.id);
        const isPinned = flags.pinnedSessionIds.has(row.id);
        if (isRunning) {
          runningEntityKeys.add(entityKey);
          const startedAt = flags.runStartedAtBySessionId.get(row.id) ?? readRemoteTaskRunStartedAt(row);
          if (startedAt && startedAt > 0) runStartByEntity.set(entityKey, startedAt);
        }
        if (isUnread) unreadEntityKeys.add(entityKey);
        if (isPinned) pinnedEntityKeys.add(entityKey);

        if (q && !projectMatches) {
          const matched =
            row.title.toLowerCase().includes(q) ||
            row.directory.toLowerCase().includes(q);
          if (!matched) continue;
        }
        const stamp = row.activity;
        const existing = tasksByKey.get(identity);
        if (!existing || stamp > existing.stamp) {
          const wt = catalog.worktree(entry.key, row.directory);
          const branchRaw = wt?.branch?.trim();
          const branch = branchRaw && branchRaw !== 'HEAD' ? branchRaw : undefined;
          const worktreeLabel = !branch && wt ? formatWorktreeDirectorySubtitle(wt.path, row.directory) : '';
          tasksByKey.set(identity, {
            identity,
            hostName,
            projectLabel: label,
            entry,
            session: row,
            pinned: isPinned,
            ...(branch ? { branch } : {}),
            ...(worktreeLabel ? { worktreeLabel } : {}),
            ...(row.sourceDeviceName ? { sourceDeviceName: row.sourceDeviceName } : {}),
            stamp,
          });
        }
      }
    }

    return {
      projects,
      projectById,
      tasks: [...tasksByKey.values()],
      status: {
        runningEntityKeys,
        unreadEntityKeys,
        pinnedEntityKeys,
        runStartEntries: [...runStartByEntity.entries()],
      },
    };
  });

  function visibleLimitFor(projectId: string): number {
    return ui.visibleLimits()[projectId] ?? DEFAULT_REMOTE_VISIBLE_SESSIONS;
  }

  function bumpVisibleLimit(projectId: string, minCount: number) {
    const cur = untracked(ui.visibleLimits)[projectId] ?? DEFAULT_REMOTE_VISIBLE_SESSIONS;
    if (cur >= minCount) return;
    setUi('visibleLimits', prev => ({ ...prev, [projectId]: minCount }));
  }

  function resetVisibleLimit(projectId: string) {
    const prev = untracked(ui.visibleLimits);
    if (prev[projectId] === undefined) return;
    const next = { ...prev };
    delete next[projectId];
    setUi('visibleLimits', next);
  }

  function handleShowMore(projectId: string) {
    const source = untracked(snapshot).projectById.get(projectId);
    if (!source) return;
    const currentLimit = untracked(ui.visibleLimits)[projectId] ?? DEFAULT_REMOTE_VISIBLE_SESSIONS;
    const nextLimit = currentLimit + VISIBLE_SESSIONS_STEP;
    setUi('visibleLimits', prev => ({ ...prev, [projectId]: nextLimit }));
    if (source.orderedRows.length < nextLimit && source.hasMore && !source.loading) {
      void catalog.more(source.entry.key).catch(() => {});
    }
  }

  function handleShowFewer(projectId: string) {
    resetVisibleLimit(projectId);
  }

  function worktreeBranchFor(entryKey: string, directory: string): string {
    const raw = catalog.worktree(entryKey, directory)?.branch?.trim() ?? '';
    return raw && raw !== 'HEAD' ? raw : '';
  }

  function worktreeLabelFor(entryKey: string, directory: string): string {
    const wt = catalog.worktree(entryKey, directory);
    if (!wt) return '';
    const raw = wt.branch.trim();
    if (raw && raw !== 'HEAD') return '';
    return formatWorktreeDirectorySubtitle(wt.path, directory);
  }

  function remoteUnreadEntry(entryKey: string, sessionId: string) {
    return catalog.projectState(entryKey).summary?.unread?.sessions[sessionId];
  }

  async function mutateRemoteSessionUnread(entry: RemoteProjectEntry, row: RemoteSidebarSessionRow, nextUnread: boolean) {
    const op = hostLane.lane();
    const remote = entry.target;
    if (!op?.scope || !op.current() || !remote) return;
    const att = remoteUnreadEntry(entry.key, row.id);
    if (!nextUnread && !att?.unreadCount) return;
    try {
      await bindRemoteRequest(op.scope, remote)(
        `/api/yuri/session-unread/${encodeURIComponent(row.id)}`,
        'PUT',
        nextUnread ? { unread: true } : { unread: false, expectedRevision: att?.revision ?? 0 },
      );
      if (op.current()) invalidate();
    } catch {
      // Preserve authoritative host state on failure.
    }
  }

  async function toggleRemoteSessionPinned(entry: RemoteProjectEntry, row: RemoteSidebarSessionRow, pinned: boolean) {
    const op = hostLane.lane();
    const remote = entry.target;
    if (!op?.scope || !op.current() || !remote) return;
    try {
      await bindRemoteRequest(op.scope, remote)(
        `/api/yuri/session-index/session/${encodeURIComponent(row.id)}/pin`,
        pinned ? 'DELETE' : 'POST',
      );
      if (op.current()) invalidate();
    } catch {
      if (alive()) desktopShowToast(t('native.feedback.operation'), 'error');
    }
  }

  async function renameRemoteSession(entry: RemoteProjectEntry, row: RemoteSidebarSessionRow, nextTitle: string): Promise<boolean> {
    const trimmed = nextTitle.trim();
    if (!trimmed || trimmed === row.title) return false;
    const op = hostLane.lane();
    const remote = entry.target;
    if (!op?.scope || !op.current() || !remote || !entry.online) return false;
    try {
      const dir = row.directory || entry.project.path;
      await bindRemoteRequest(op.scope, remote)(
        `/api/session/${encodeURIComponent(row.id)}?directory=${encodeURIComponent(dir)}`,
        'PATCH',
        { title: trimmed },
      );
      if (!op.current()) return false;
      const identity = remoteSessionLocationIdentity(entry, row.directory, row.id);
      titleOverrides.set(identity, { remote, title: trimmed, updated: row.updated });
      titlesChanged(remote);
      const cur = untracked(desktopState.activeChat);
      if (
        cur?.kind === 'session' &&
        cur.remote &&
        cur.id === row.id &&
        cur.remote.hostId === entry.project.hostId &&
        cur.remote.hubId === remote.hubId
      ) {
        desktopState.activeChat.set({ ...cur, title: trimmed });
      }
      catalog.invalidate();
      void catalog.refresh(true);
      return true;
    } catch {
      if (alive()) desktopShowToast(t('native.feedback.operation'), 'error');
      return false;
    }
  }

  async function smartRenameRemoteSession(entry: RemoteProjectEntry, row: RemoteSidebarSessionRow): Promise<boolean> {
    const op = hostLane.lane();
    const target = catalog.open(entry.key, row);
    if (!op?.scope || !op.current() || !target) return false;
    try {
      const lane = { ...op, request: bindRemoteRequest(op.scope, target) };
      const session = { id: target.sessionId, directory: target.directory, title: target.title };
      const requestedAt = await requestSmartSessionTitle(lane.request, session);
      const identity = remoteSessionLocationIdentity(entry, row.directory, row.id);
      if (titleOverrides.delete(identity)) titlesChanged(target);
      followRemoteSmartSessionTitle(lane, session, requestedAt, invalidate);
      return true;
    } catch {
      if (op.current()) desktopShowToast(t('native.feedback.operation'), 'error');
      return false;
    }
  }

  async function archiveRemoteSession(entry: RemoteProjectEntry, row: RemoteSidebarSessionRow) {
    const op = hostLane.lane();
    const remote = entry.target;
    if (!op?.scope || !op.current() || !remote || !entry.online) return;
    try {
      const dir = row.directory || entry.project.path;
      await bindRemoteRequest(op.scope, remote)(
        `/api/session/${encodeURIComponent(row.id)}?directory=${encodeURIComponent(dir)}`,
        'PATCH',
        { time: { archived: Date.now() } },
      );
      if (op.current()) invalidate();
    } catch {
      if (alive()) desktopShowToast(t('native.feedback.operation'), 'error');
    }
  }

  async function deleteRemoteSession(entry: RemoteProjectEntry, row: RemoteSidebarSessionRow) {
    const title = row.title || t('sessions.switcher.draftTitle');
    const result = await runInWindow(() => showNativeConfirm({
      title: t('sessions.sidebar.dialogs.deleteSession.title'),
      description: t('sessions.sidebar.dialogs.deleteSession.single', { sessionTitle: title }),
      actions: [
        { id: 'delete', label: t('sessions.sidebar.bulkActions.delete'), role: 'destructive' },
        { id: 'cancel', label: t('sessions.sidebar.dialogs.cancel'), role: 'cancel' },
      ],
    }));
    if (!alive() || result.action !== 'delete') return;
    const op = hostLane.lane();
    const remote = entry.target;
    if (!op?.scope || !op.current() || !remote || !entry.online) return;
    try {
      const dir = row.directory || entry.project.path;
      await bindRemoteRequest(op.scope, remote)(
        `/api/session/${encodeURIComponent(row.id)}?directory=${encodeURIComponent(dir)}`,
        'DELETE',
      );
      if (op.current()) invalidate();
    } catch {
      if (alive()) desktopShowToast(t('native.feedback.operation'), 'error');
    }
  }

  async function reconnectRemoteHost(entry: RemoteProjectEntry) {
    try {
      const op = hostLane.capture();
      if (entry.project.remoteState === 'remote-removed' && !entry.project.paths && entry.target) {
        await bindRemoteRequest(op.scope, entry.target)('/projects', 'POST', {
          path: entry.project.path,
          label: entry.project.label,
        });
      } else {
        await op.request(`/api/hosts/${encodeURIComponent(entry.project.hostId)}/connect`, 'POST');
      }
      if (!op.current()) return;
      await catalog.refresh(true);
    } catch {
      if (alive()) desktopShowToast(t('remoteProjects.host-unavailable'), 'error');
    }
  }

  async function closeRemoteProject(entry: RemoteProjectEntry) {
    const label = entry.project.label || nameOf(entry.project.path.replace(/\\/g, '/'));
    const result = await runInWindow(() => showNativeConfirm({
      title: t('sessions.sidebar.project.actions.closeProject'),
      description: t('mobile.projects.closeConfirmMessage', { title: label }),
      actions: [
        { id: 'close', label: t('mobile.sessions.confirmRemoveProject'), role: 'destructive' },
        { id: 'cancel', label: t('sessions.sidebar.dialogs.cancel'), role: 'cancel' },
      ],
    }));
    if (!alive() || result.action !== 'close') return;
    try {
      const op = hostLane.capture();
      await op.request(
        `/api/hosts/${encodeURIComponent(entry.project.hostId)}/projects/${encodeURIComponent(entry.project.id)}`,
        'DELETE',
      );
      if (!op.current()) return;
      await catalog.refresh(true);
      desktopShowToast(t('mobile.sessions.toast.projectRemoved', { label }), 'success');
    } catch {
      if (alive()) desktopShowToast(t('native.feedback.operation'), 'error');
    }
  }

  function saveHubProjectLayoutCollapsed(collapsedPatch: Record<string, boolean>) {
    const hubId = catalog.layoutHub();
    const op = hostLane.lane();
    if (!hubId || !op?.current()) return;
    layoutWriteQueue = layoutWriteQueue
      .catch(() => {})
      .then(async () => {
        if (!op.current() || catalog.layoutHub() !== hubId) return;
        const settings = record(
          await op.request('/api/config/settings', 'PUT', {
            hubProjectLayout: { hubId, order: [], collapsed: collapsedPatch },
          }),
        );
        if (op.current() && settings.hubProjectLayout) {
          try {
            catalog.acceptLayout(settings.hubProjectLayout, hubId, settings.projectOrderActivity);
          } catch {
            // Layout hub changed concurrently; next catalog refresh reconciles.
          }
        }
      });
  }

  function showRemoteProjectContextMenu(entry: RemoteProjectEntry, status: RemoteHostStatusDisplay, position?: Point) {
    if (!isDesktopAvailable) return;
    const draft = catalog.draft(entry.key);
    const items: (MenuItem | false | null | undefined)[] = [
      entry.online && !!draft && {
        label: t('sessions.sidebar.project.actions.newSession'),
        icon: remoteMenuIcon('add'),
        onSelect: () => {
          const latest = catalog.draft(entry.key);
          if (latest) options.onNewRemoteSession(latest);
        },
      },
      !entry.online && status.canRetry && {
        label: t('remoteProjects.retry'),
        icon: remoteMenuIcon('refresh'),
        onSelect: () => {
          void reconnectRemoteHost(entry);
        },
      },
      {
        label: t('remoteDesktop.title'),
        icon: remoteMenuIcon('computer'),
        onSelect: () => {
          openDesktopRemoteDesktopWindow({
            hostId: entry.project.hostId,
            label: entry.host?.name || entry.project.hostId,
          });
        },
      },
      {
        label: t('sessions.sidebar.project.actions.syncSessions'),
        icon: remoteMenuIcon('refresh'),
        onSelect: () => {
          void catalog.refresh(true);
        },
      },
      { type: 'separator' },
      {
        label: t('sessions.sidebar.project.actions.closeProject'),
        icon: remoteMenuIcon('close'),
        destructive: true,
        onSelect: () => {
          void closeRemoteProject(entry);
        },
      },
    ];
    void Menu.popup(items, position);
  }

  function showRemoteSessionContextMenu(
    entry: RemoteProjectEntry,
    row: RemoteSidebarSessionRow,
    pinned: boolean,
    position?: Point,
  ) {
    desktopClearSidebarEnterRename();
    if (!isDesktopAvailable || !entry.target) return;
    const att = remoteUnreadEntry(entry.key, row.id);
    const unread = (att?.unreadCount ?? 0) > 0;
    const op = hostLane.lane();
    const target = catalog.open(entry.key, row);
    const items: (MenuItem | false | null | undefined)[] = [
      {
        label: pinned ? t('sessions.sidebar.session.menu.unpin') : t('sessions.sidebar.session.menu.pin'),
        icon: remoteMenuIcon(pinned ? 'unpin' : 'pushpin'),
        onSelect: () => {
          void toggleRemoteSessionPinned(entry, row, pinned);
        },
      },
      entry.online && {
        label: unread ? t('sessions.sidebar.session.menu.markRead') : t('sessions.sidebar.session.menu.markUnread'),
        icon: remoteMenuIcon(unread ? 'mail-open' : 'mail'),
        onSelect: () => {
          void mutateRemoteSessionUnread(entry, row, !unread);
        },
      },
      entry.online && options.onStartRenameRemoteSession && {
        label: t('sessions.sidebar.session.menu.rename'),
        icon: remoteMenuIcon('pencil-ai'),
        onSelect: () => {
          options.onStartRenameRemoteSession?.(entry, row);
        },
      },
      op?.scope && target && {
        label: t('sessions.sidebar.session.rename.smartTitle'),
        icon: remoteMenuIcon('pencil-ai'),
        onSelect: () => {
          void smartRenameRemoteSession(entry, row);
        },
      },
      entry.online && { type: 'separator' },
      entry.online && {
        label: t('sessions.sidebar.bulkActions.archive'),
        icon: remoteMenuIcon('inbox-archive'),
        onSelect: () => {
          void archiveRemoteSession(entry, row);
        },
      },
      entry.online && {
        label: t('sessions.sidebar.bulkActions.delete'),
        icon: remoteMenuIcon('delete-bin'),
        destructive: true,
        onSelect: () => {
          void deleteRemoteSession(entry, row);
        },
      },
    ];
    void Menu.popup(items, position);
  }

  function handleOpenSession(entry: RemoteProjectEntry, row: RemoteSidebarSessionRow, snap?: readonly RemoteSidebarSessionRow[]) {
    const target = catalog.open(entry.key, row, snap);
    if (!target) return;
    void mutateRemoteSessionUnread(entry, row, false);
    options.onOpenRemoteSession(target, entry);
  }

  function handleNewSession(entry: RemoteProjectEntry) {
    const draft = catalog.draft(entry.key);
    if (draft) options.onNewRemoteSession(draft);
  }

  function commitProjectSessionOrder(
    projectId: string,
    activeKey: string,
    overKey: string,
    visibleKeys: readonly string[],
    options?: { debounceMs?: number },
  ) {
    const source = untracked(snapshot).projectById.get(projectId);
    if (!source) return;
    const op = hostLane.lane();
    const curEntry = source.entry;
    const remote = curEntry.target;
    if (!op?.scope || !op.current() || !remote) return;
    const allRows = source.orderedRows;
    // Accepts bare session ids (UnifiedSessionRecord.sessionId) and legacy `<directory>\0<id>` row keys.
    const keyToId = new Map<string, string>();
    const allScopeIds = new Array<string>(allRows.length);
    const activityById: Record<string, number> = {};
    for (let i = 0; i < allRows.length; i++) {
      const r = allRows[i]!;
      keyToId.set(r.id, r.id);
      keyToId.set(`${r.directory}\0${r.id}`, r.id);
      allScopeIds[i] = r.id;
      activityById[r.id] = r.activity;
    }
    const activeId = keyToId.get(activeKey);
    const overId = keyToId.get(overKey);
    const visibleIds = visibleKeys.map(k => keyToId.get(k)).filter((id): id is string => !!id);
    if (!activeId || !overId) return;
    const scope = remoteOrderScopeKey(curEntry.project);
    const baseConfirmed = catalog.projectState(curEntry.key).summary?.order ?? null;
    if (!confirmedRemoteOrderByKey.has(curEntry.key) || (baseConfirmed?.revision ?? 0) > (confirmedRemoteOrderByKey.get(curEntry.key)?.revision ?? 0)) {
      confirmedRemoteOrderByKey.set(curEntry.key, baseConfirmed);
    }
    const prevSnap = effectiveRemoteOrder(baseConfirmed, untracked(ui.orderOverrides)[curEntry.key]);
    const mutation = buildSessionReorderMutation({
      snapshot: prevSnap,
      scopeKey: scope,
      visibleIds,
      allScopeIds,
      activityById,
      activeId,
      overId,
    });
    if (!mutation) return;
    const mySeq = (remoteOrderWriteSeqByKey.get(curEntry.key) ?? 0) + 1;
    remoteOrderWriteSeqByKey.set(curEntry.key, mySeq);
    setUi('orderOverrides', prev => ({ ...prev, [curEntry.key]: mutation.optimistic }));

    const enqueuePersist = () => {
      const prevQueue = remoteOrderWriteQueueByKey.get(curEntry.key) ?? Promise.resolve();
      const nextQueue = prevQueue
        .catch(() => {})
        .then(async () => {
          const remoteOrderWriteSeq = remoteOrderWriteSeqByKey.get(curEntry.key) ?? 0;
          if (!op.current() || mySeq !== remoteOrderWriteSeq) return;
          try {
            const raw = await bindRemoteRequest(op.scope, remote)('/api/session-folders/order', 'POST', {
              scopeKey: scope,
              order: mutation.order,
              activity: mutation.activity,
              onlyIfAbsent: false,
            });
            if (!op.current()) return;
            const confirmed = parseSessionOrderSnapshot(raw);
            void catalog.promote(new Map([[projectId, Date.now()]]));
            confirmedRemoteOrderByKey.set(curEntry.key, confirmed);
            if (mySeq === (remoteOrderWriteSeqByKey.get(curEntry.key) ?? 0)) {
              setUi('orderOverrides', prev => ({ ...prev, [curEntry.key]: confirmed }));
            }
          } catch {
            if (!op.current()) return;
            if (mySeq === (remoteOrderWriteSeqByKey.get(curEntry.key) ?? 0)) {
              const fallback =
                confirmedRemoteOrderByKey.get(curEntry.key) ??
                catalog.projectState(curEntry.key).summary?.order ??
                null;
              setUi('orderOverrides', prev => {
                const next = { ...prev };
                if (fallback) next[curEntry.key] = fallback;
                else delete next[curEntry.key];
                return next;
              });
            }
            desktopShowToast(t('sessions.order.saveFailed'), 'error');
          }
        });
      remoteOrderWriteQueueByKey.set(curEntry.key, nextQueue);
    };

    const existingTimer = remoteOrderWriteTimerByKey.get(curEntry.key);
    if (existingTimer) {
      clearTimeout(existingTimer.timer);
      remoteOrderWriteTimerByKey.delete(curEntry.key);
    }

    const debounceMs = options?.debounceMs ?? 0;
    if (debounceMs > 0) {
      const timer = setTimeout(() => {
        remoteOrderWriteTimerByKey.delete(curEntry.key);
        enqueuePersist();
      }, debounceMs);
      remoteOrderWriteTimerByKey.set(curEntry.key, { timer, flush: enqueuePersist });
      return;
    }

    enqueuePersist();
  }

  function renderProjectBadge(entry: () => RemoteProjectEntry, size = 14) {
    const iconMark = computed(() => {
      const { project, target } = entry();
      return project.iconImage && target ? { id: project.remoteProjectId, iconImage: project.iconImage, remote: target } : undefined;
    });
    const fallbackIcon = () =>
      configuredProjectIcon(entry().project.icon ?? undefined) ??
      (getWorkspacePaths(entry().project).length > 1 ? 'folders' : 'folder-open');
    return (
      <NativeProjectIcon
        project={iconMark()}
        active={alive() && entry().online}
        size={size}
        fallback={<Icon name={fallbackIcon()} size={size} color={remoteProjectIconColor(entry().project.color)} />}
      />
    );
  }

  function resolveHoverDetails(
    entry: RemoteProjectEntry,
    row: RemoteSidebarSessionRow,
    hostName: string,
    projectLabel: string,
    formatTime: (ms: number) => string,
  ) {
    const stamp = row.activity;
    const wtBranch = worktreeBranchFor(entry.key, row.directory);
    const workspacePaths = getWorkspacePaths(entry.project);
    const rawDir = row.directory.trim();
    const displayDirectory =
      rawDir && !rawDir.startsWith('wsref_') && !rawDir.startsWith('swarm://') && (rawDir.includes('/') || rawDir.includes('\\'))
        ? rawDir
        : '';
    return resolveDesktopSessionHoverModel({
      sessionId: row.id,
      title: row.title || t('sessions.switcher.draftTitle'),
      time: stamp > 0 ? formatTime(stamp) : '',
      directory: displayDirectory,
      projectLabel,
      branch: wtBranch || row.branch || null,
      model: row.model ?? null,
      remoteHostLabel: hostName,
      remoteWorkspacePaths: workspacePaths.length > 1 ? workspacePaths : null,
      localHostLabel: t('desktopHostSwitcher.instance.local'),
      detachedHeadLabel: t('gitView.branch.detachedHead'),
    });
  }

  return {
    revision,
    snapshot,
    supported: () => Boolean(catalogMeta()?.supported),
    layoutHub: () => {
      revision();
      return catalog.layoutHub();
    },
    layout: (): HubProjectLayout | null => {
      revision();
      return catalog.layout();
    },
    sortOrder: (): ProjectSortOrder | undefined => {
      revision();
      return catalog.sortOrder();
    },
    visibleLimitFor,
    bumpVisibleLimit,
    handleShowMore,
    handleShowFewer,
    worktreeBranchFor,
    worktreeLabelFor,
    openSession: handleOpenSession,
    newSession: handleNewSession,
    renameSession: renameRemoteSession,
    smartRenameSession: smartRenameRemoteSession,
    togglePin: toggleRemoteSessionPinned,
    toggleUnread: mutateRemoteSessionUnread,
    archiveSession: archiveRemoteSession,
    deleteSession: deleteRemoteSession,
    reconnectHost: reconnectRemoteHost,
    closeProject: closeRemoteProject,
    syncCatalog: () => catalog.refresh(true),
    saveHubProjectLayoutCollapsed,
    commitProjectSessionOrder,
    showProjectContextMenu: showRemoteProjectContextMenu,
    showSessionContextMenu: showRemoteSessionContextMenu,
    renderProjectBadge,
    resolveHoverDetails,
    promote: catalog.promote,
    activityAt: catalog.activityAt,
    serverManagedOrder: () => {
      revision();
      return catalog.serverManagedOrder();
    },
    acceptLayout: (value: unknown, hubId: string, activity?: unknown) => {
      try {
        catalog.acceptLayout(value, hubId, activity);
      } catch {
        // Ignore stale layout hub updates.
      }
    },
  };
}

export type DesktopRemoteSidebarController = ReturnType<typeof createDesktopRemoteSidebarController>;
