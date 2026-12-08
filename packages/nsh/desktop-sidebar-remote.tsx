import { cleanup, colorScheme, computed, effect, Scroll, signal, Text, untracked, View, type Point } from 'nsh';
import { Button } from 'nsh/base';
import { isAvailable as isDesktopAvailable, Menu, type MenuItem } from 'nsh/desktop';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { orderProjectsById, sortProjectEntries } from '../ui/src/lib/projectOrder';
import type { RemoteHostSummaries } from '../ui/src/lib/remote-projects/summaries';
import {
  parseHostCatalog,
  type HostConnectionState,
  type RemoteHost,
  type RemoteProject,
} from '../ui/src/lib/remote-projects/types';
import { formatRelativeShort } from '../ui/src/lib/time-format-core';
import { getWorkspacePaths } from '../ui/src/lib/workspacePaths';
import { nativeAppearance } from './appearance';
import {
  DESKTOP_BTN_TRANSITION,
  DesktopBusyRing,
  desktopConfigureDisclosureLayout,
} from './desktop-motion';
import {
  desktopColorWithAlpha,
  desktopGlassTaskCardHoverBg,
  desktopGlassTaskCardStyle,
  desktopPalette,
} from './desktop-theme';
import { Icon } from './Icon';
import { t } from './i18n';
import {
  createActive,
  createDebouncedCallback,
  createKeySet,
  createRuntimeEvent,
  createScopeLane,
  createStore,
  type ScopeLane,
  type ScopeLaneController,
} from './kit';
import { nameOf, record, text, type ChatTarget, type RemoteProjectDraftTarget } from './model';
import { NativeProjectIcon } from './projects-icon';
import { configuredProjectIcon } from './projects-presentation';
import {
  createRemoteProjectCatalog,
  remoteProjectDraft,
  type RemoteProjectEntry,
  type RemoteProjectSessionTarget,
} from './projects-remote-catalog';
import { bindRemoteRequest, observeRemoteCatalog, type RemoteRuntimeTarget } from './runtime';
import { createSessionListMotion, SessionListAnimatedRow } from './session-list-motion';
import { app } from './state';

export type DesktopSidebarRemoteSectionProps = {
  viewMode: () => 'projects' | 'tasks';
  searchQuery: () => string;
  activeChat: () => ChatTarget | null;
  onOpenRemoteSession: (target: RemoteProjectSessionTarget, entry: RemoteProjectEntry) => void;
  onNewRemoteSession: (draft: RemoteProjectDraftTarget) => void;
  active?: () => boolean;
  maxHeight?: () => number;
};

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
  online: boolean;
  loading: boolean;
  hasMore: boolean;
  complete: boolean;
  status: RemoteHostStatusDisplay;
  rows: readonly RemoteSidebarSessionRow[];
  runningSessionIds: ReadonlySet<string>;
  unreadSessionIds: ReadonlySet<string>;
  pinnedSessionIds: ReadonlySet<string>;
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
}>;

export type RemoteCatalogMeta = Readonly<{
  supported: boolean;
  hubId: string;
  hosts: readonly RemoteHost[];
}>;

const DEFAULT_VISIBLE_SESSIONS = 5;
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
  return input.supported && (input.hosts.length > 0 || input.entries.length > 0);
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
} {
  const runningSessionIds = new Set<string>();
  const unreadSessionIds = new Set<string>();
  const pinnedSessionIds = new Set<string>(summary?.pinnedSessionIds ?? []);
  if (!summary) return { runningSessionIds, unreadSessionIds, pinnedSessionIds };
  if (online) {
    for (const dir of summary.directories) {
      for (const session of dir.sessions) {
        const statusType = text(record(record(record(session.metadata).yuri).sessionStatus).type);
        if (statusType === 'busy' || statusType === 'retry') {
          runningSessionIds.add(session.id);
        }
      }
    }
  }
  for (const [sid, unread] of Object.entries(summary.unread?.sessions ?? {})) {
    if (unread.unreadCount > 0) unreadSessionIds.add(sid);
  }
  return { runningSessionIds, unreadSessionIds, pinnedSessionIds };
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
            Math.max(b.activity, b.updated) - Math.max(a.activity, a.updated),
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
        online: state.online,
        loading: state.loading,
        hasMore: state.hasMore,
        complete: state.complete,
        status: resolveRemoteHostStatus(entry.host ?? host, entry.project, state.online),
        rows: filteredRows,
        runningSessionIds: flags.runningSessionIds,
        unreadSessionIds: flags.unreadSessionIds,
        pinnedSessionIds: flags.pinnedSessionIds,
      });
    }

    if (q && !hostMatches && projects.length === 0) continue;
    groups.push({ hostId, hostName, host, status: hostStatus, projects });
  }

  return groups;
}

export function projectRemoteTaskItems(input: {
  supported: boolean;
  entries: readonly RemoteProjectEntry[];
  stateFor: (entry: RemoteProjectEntry) => RemoteProjectStateLike;
  worktreeFor?: (key: string, dir: string) => { branch?: string } | undefined;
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
      const branchRaw = input.worktreeFor?.(entry.key, row.directory)?.branch?.trim();
      const branch = branchRaw && branchRaw !== 'HEAD' ? branchRaw : undefined;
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
      };
      const existing = byKey.get(dedupeKey);
      if (
        !existing ||
        Math.max(candidate.session.activity, candidate.session.updated) >
          Math.max(existing.session.activity, existing.session.updated)
      ) {
        byKey.set(dedupeKey, candidate);
      }
    }
  }

  return [...byKey.values()].sort(
    (a, b) =>
      Math.max(b.session.activity, b.session.updated) -
      Math.max(a.session.activity, a.session.updated),
  );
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

function remoteProjectIconColor(key: string | null | undefined): string {
  const p = desktopPalette();
  if (!key) return p.mutedForeground;
  const colors = nativeAppearance.current()?.webTheme?.[colorScheme()]?.colors;
  if (colors) {
    if (key === 'keyword' || key === 'string' || key === 'number' || key === 'type' || key === 'comment') {
      return colors.syntax.base[key];
    }
    if (key === 'constant') return colors.syntax.tokens?.constant ?? p.mutedForeground;
    if (key === 'error' || key === 'success') return colors.status[key];
    if (key === 'primary') return colors.primary.base;
  }
  return key === 'error' ? p.error : key === 'success' ? p.success : key === 'primary' ? p.primary : p.mutedForeground;
}

function statusDotColor(tone: RemoteHostStatusTone): string {
  const p = desktopPalette();
  if (tone === 'online') return p.success;
  if (tone === 'connecting') return p.info;
  if (tone === 'warning') return p.warning;
  return p.mutedForeground;
}

/** Connection-aware ScopeLane wrapper so the persistent desktop sidebar survives Host switches. */
function createDesktopRemoteHostLane(active: () => boolean): ScopeLaneController {
  const [st, setSt] = createStore<{ ctrl: ScopeLaneController | null }>({ ctrl: null });
  const retireListeners = new Set<(prev: ScopeLane | null) => void>();
  const laneListeners = new Set<(next: ScopeLane | null) => void>();
  const connKey = computed(() => {
    const c = app.connection();
    return c ? `${c.id}\0${c.url}\0${c.authorizationID ?? ''}` : '';
  });

  effect(() => {
    if (!connKey()) {
      setSt('ctrl', null);
      return;
    }
    const next = untracked(() => createScopeLane({ active, requireLifecycleActive: false }));
    const u1 = next.onRetire(prev => retireListeners.forEach(fn => fn(prev)));
    const u2 = next.onLane(l => laneListeners.forEach(fn => fn(l)));
    setSt('ctrl', next);
    cleanup(() => {
      u1();
      u2();
    });
  });
  cleanup(() => {
    retireListeners.clear();
    laneListeners.clear();
  });

  return {
    lane: () => st.ctrl()?.lane() ?? null,
    current: () => st.ctrl()?.current() ?? false,
    displayCurrent: () => st.ctrl()?.displayCurrent() ?? false,
    active: () => st.ctrl()?.active() ?? false,
    get identityKey() {
      return untracked(st.ctrl)?.identityKey ?? '';
    },
    capture: () => {
      const ctrl = untracked(st.ctrl);
      if (!ctrl) throw new Error('page_operation_stale');
      return ctrl.capture();
    },
    onRetire: fn => {
      retireListeners.add(fn);
      return () => retireListeners.delete(fn);
    },
    onLane: fn => {
      laneListeners.add(fn);
      return () => laneListeners.delete(fn);
    },
  };
}

export function DesktopSidebarRemoteSection(props: DesktopSidebarRemoteSectionProps) {
  const p = () => desktopPalette();
  const alive = createActive(() => props.active?.() ?? true, false);
  const hostLane = createDesktopRemoteHostLane(alive);
  const revision = signal(0);
  const catalogMeta = signal<RemoteCatalogMeta | null>(null);
  const collapsedProjects = createKeySet<string>();
  const reconnectingHosts = createKeySet<string>();
  const [ui, setUi] = createStore({
    sectionOpen: true,
    refreshing: false,
    visibleLimits: {} as Record<string, number>,
  });

  let seq = 0;
  let stopCatalog: (() => void) | undefined;
  let observedLane: ScopeLane | null = null;
  let observedHub: string | undefined;
  const projectStateCache = new Map<string, ReturnType<ReturnType<typeof createRemoteProjectCatalog>['projectState']>>();

  const catalog = createRemoteProjectCatalog(kind => {
    if (kind === 'collapse') return;
    projectStateCache.clear();
    revision.set(++seq);
  });

  const scheduleRefresh = createDebouncedCallback(() => {
    if (hostLane.current()) void catalog.refresh(false);
  }, 150);

  const invalidate = () => {
    catalog.invalidate();
    if (hostLane.current()) scheduleRefresh.run();
  };

  createRuntimeEvent(
    {
      events: ['reconnected', 'yuri:event-stream-ready', 'yuri:projects-changed', 'yuri:project-order-changed'],
      active: hostLane.displayCurrent,
    },
    invalidate,
  );

  effect(() => {
    const op = hostLane.lane();
    const scope = op?.scope;
    untracked(() => {
      scheduleRefresh.cancel();
      projectStateCache.clear();
      reconnectingHosts.clear();
      if (!op || !scope) {
        catalogMeta.set(null);
        catalog.bind(undefined);
        return;
      }
      catalogMeta.set(null);
      catalog.bind({
        cacheKey: JSON.stringify([scope.hostID, scope.lease, op.generation]),
        current: op.current,
        readCatalog: async () => {
          const payload = await op.request('/api/hosts');
          if (op.current()) {
            const parsed = parseRemoteCatalogSnapshot(payload);
            if (parsed) catalogMeta.set(parsed);
          }
          return payload;
        },
        readLayout: () => op.request('/api/config/settings'),
        readPage: (target, path) => bindRemoteRequest(scope, target)(path),
        readSummary: target => bindRemoteRequest(scope, target)('/summaries'),
      });
    });
  });

  const observationHub = computed(() => {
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

  cleanup(() => {
    scheduleRefresh.cancel();
    stopCatalog?.();
    catalog.bind(undefined);
    projectStateCache.clear();
    collapsedProjects.clear();
    reconnectingHosts.clear();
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
    projectStateCache.set(entry.key, computedState);
    return computedState;
  };

  const hasRemoteSection = computed(() => {
    revision();
    const meta = catalogMeta();
    if (!meta || !hostLane.displayCurrent()) return false;
    return shouldShowRemoteSection({
      supported: meta.supported,
      hosts: meta.hosts,
      entries: orderedEntries(),
    });
  });

  const hostGroups = computed<readonly RemoteHostGroup[]>(() => {
    revision();
    const meta = catalogMeta();
    if (!meta || !hostLane.displayCurrent()) return [];
    return groupRemoteProjectsByHost({
      supported: meta.supported,
      hosts: meta.hosts,
      entries: orderedEntries(),
      stateFor: projectStateFor,
      searchQuery: props.searchQuery(),
    });
  });

  const remoteTasks = computed<readonly RemoteTaskItem[]>(() => {
    revision();
    const meta = catalogMeta();
    if (!meta || !hostLane.displayCurrent()) return [];
    return projectRemoteTaskItems({
      supported: meta.supported,
      entries: orderedEntries(),
      stateFor: projectStateFor,
      worktreeFor: (key, dir) => catalog.worktree(key, dir),
      searchQuery: props.searchQuery(),
    });
  });

  const sectionVisible = computed(() => {
    if (!hasRemoteSection()) return false;
    const q = props.searchQuery().trim();
    if (props.viewMode() === 'tasks') {
      return remoteTasks().length > 0;
    }
    if (q && hostGroups().length === 0) return false;
    return hostGroups().length > 0;
  });

  async function refreshCatalog() {
    if (ui.refreshing() || !hostLane.current()) return;
    setUi('refreshing', true);
    try {
      catalog.invalidate();
      await catalog.refresh(true);
    } catch {
      // Degrade silently; never surface raw network errors in sidebar layout.
    } finally {
      if (alive()) setUi('refreshing', false);
    }
  }

  async function retryHost(hostId: string) {
    const op = hostLane.lane();
    if (!op?.current() || reconnectingHosts.peekHas(hostId)) return;
    reconnectingHosts.add(hostId);
    try {
      await op.request(`/api/hosts/${encodeURIComponent(hostId)}/connect`, 'POST').catch(() => {});
      if (op.current()) {
        catalog.invalidate();
        await catalog.refresh(true);
      }
    } catch {
      // Degrade silently and retain existing state.
    } finally {
      reconnectingHosts.delete(hostId);
    }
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

  function showRemoteSessionContextMenu(entry: RemoteProjectEntry, row: RemoteSidebarSessionRow, position: Point) {
    if (!isDesktopAvailable || !entry.online || !entry.target) return;
    const att = remoteUnreadEntry(entry.key, row.id);
    const unread = (att?.unreadCount ?? 0) > 0;
    const items: MenuItem[] = [
      {
        label: unread ? t('sessions.sidebar.session.menu.markRead') : t('sessions.sidebar.session.menu.markUnread'),
        onSelect: () => {
          void mutateRemoteSessionUnread(entry, row, !unread);
        },
      },
    ];
    void Menu.popup(items, position);
  }

  function handleOpenSession(entry: RemoteProjectEntry, row: RemoteSidebarSessionRow, snap?: readonly RemoteSidebarSessionRow[]) {
    const target = catalog.open(entry.key, row, snap);
    if (!target) return;
    void mutateRemoteSessionUnread(entry, row, false);
    props.onOpenRemoteSession(target, entry);
  }

  function handleShowMore(item: RemoteSidebarProjectItem) {
    const pid = item.entry.project.id;
    const currentLimit = untracked(ui.visibleLimits)[pid] ?? DEFAULT_VISIBLE_SESSIONS;
    const nextLimit = currentLimit + VISIBLE_SESSIONS_STEP;
    setUi('visibleLimits', prev => ({ ...prev, [pid]: nextLimit }));
    if (item.rows.length < nextLimit && item.hasMore && !item.loading) {
      void catalog.more(item.entry.key).catch(() => {});
    }
  }

  function toggleProject(projectId: string) {
    desktopConfigureDisclosureLayout(180);
    collapsedProjects.toggle(projectId);
  }

  const resolvedMaxHeight = () => props.maxHeight?.() ?? 300;
  const sectionCount = () =>
    props.viewMode() === 'tasks' ? remoteTasks().length : hostGroups().length;
  const remoteTasksMotion = createSessionListMotion<RemoteTaskItem>({
    items: remoteTasks,
    keyOf: item => item.key,
    resetKey: () => `${props.viewMode()}\0${props.searchQuery().trim()}`,
    disabled: () => !alive() || !ui.sectionOpen() || props.viewMode() !== 'tasks',
    rowStep: 58,
    exitMode: 'layout',
  });

  function RemoteProjectRow(rowProps: { item: () => RemoteSidebarProjectItem }) {
    const project = () => rowProps.item().entry.project;
    const entry = () => rowProps.item().entry;
    const projectId = () => project().id;
    const collapsed = () => collapsedProjects.has(projectId());
    const visibleLimit = () => ui.visibleLimits()[projectId()] ?? DEFAULT_VISIBLE_SESSIONS;
    const visibleRows = computed(() => {
      const q = props.searchQuery().trim();
      const rows = rowProps.item().rows;
      return q ? rows : rows.slice(0, visibleLimit());
    });
    const rowsMotion = createSessionListMotion<RemoteSidebarSessionRow>({
      items: visibleRows,
      keyOf: r => `${r.directory}\0${r.id}`,
      resetKey: () => `${entry().key}\0${props.searchQuery().trim()}\0${visibleLimit()}`,
      disabled: () => !alive() || collapsed() || !ui.sectionOpen(),
      rowStep: 32,
      exitMode: 'layout',
    });
    const showMore = () => {
      const item = rowProps.item();
      if (!item.online) return false;
      const q = props.searchQuery().trim();
      if (q) return false;
      return visibleRows().length < item.rows.length || item.hasMore;
    };
    const iconMark = () => {
      const iconImage = project().iconImage;
      const remote = entry().target;
      return iconImage && remote ? { id: project().remoteProjectId, iconImage, remote } : undefined;
    };

    return (
      <View testID={`desktop-remote-project-group-${projectId()}`} style={{ width: '100%', minWidth: 0 }}>
        <View
          style={{
            width: '100%',
            minWidth: 0,
            height: 30,
            flexDirection: 'row',
            alignItems: 'center',
            borderRadius: 8,
            paddingHorizontal: 6,
            gap: 6,
          }}
          hoverStyle={{ backgroundColor: p().hover }}
        >
          <Button
            testID={`desktop-remote-project-${projectId()}`}
            style={{
              flex: 1,
              height: '100%',
              minWidth: 0,
              overflow: 'hidden',
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
            }}
            onPress={() => toggleProject(projectId())}
          >
            <View style={{ flexShrink: 0 }}>
              <Icon
                name={collapsed() ? 'arrow-right-s' : 'arrow-down-s'}
                size={13}
                color={p().mutedForeground}
              />
            </View>
            <View style={{ flexShrink: 0 }}>
              <NativeProjectIcon
                project={iconMark()}
                active={alive()}
                size={14}
                fallback={
                  <Icon
                    name={
                      configuredProjectIcon(project().icon ?? undefined) ??
                      (getWorkspacePaths(project()).length > 1 ? 'folders' : 'folder-open')
                    }
                    size={14}
                    color={remoteProjectIconColor(project().color)}
                  />
                }
              />
            </View>
            <Text
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: 13,
                fontWeight: '500',
                color: rowProps.item().online ? p().sidebarInk : p().mutedForeground,
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            >
              {rowProps.item().label}
            </Text>
          </Button>
          <If when={project().remoteState !== 'ok'}>
            <Text style={{ fontSize: 10, color: p().mutedForeground, flexShrink: 0 }}>
              {t(rowProps.item().status.labelKey)}
            </Text>
          </If>
          <If when={rowProps.item().online}>
            <Button
              testID={`desktop-remote-project-new-${projectId()}`}
              accessibilityLabel={t('sessions.sidebar.header.actions.newSession')}
              style={{
                width: 20,
                height: 20,
                borderRadius: 4,
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().selection }}
              onPress={() => {
                const draft = catalog.draft(entry().key);
                if (draft) props.onNewRemoteSession(draft);
              }}
            >
              <Icon name="add" size={13} color={p().mutedForeground} />
            </Button>
          </If>
        </View>

        <If when={!collapsed()}>
          <View style={{ width: '100%', minWidth: 0 }}>
            <Each of={rowsMotion.entries()} key={r => r.key}>
              {animated => {
                const row = () => animated().item;
                const active = () =>
                  isRemoteSessionActive(props.activeChat(), entry().target, row().id, row().directory);
                const busy = () => rowProps.item().runningSessionIds.has(row().id);
                const unread = () => rowProps.item().unreadSessionIds.has(row().id);
                const pinned = () => rowProps.item().pinnedSessionIds.has(row().id);
                const stamp = () => row().activity || row().updated;
                return (
                  <SessionListAnimatedRow
                    controller={rowsMotion}
                    itemKey={() => animated().key}
                    exiting={() => animated().exiting}
                  >
                    <Button
                      testID={`desktop-remote-session-${projectId()}-${row().id}`}
                      disabled={!rowProps.item().online}
                      style={{
                        width: '100%',
                        minWidth: 0,
                        height: 30,
                        marginVertical: 1,
                        paddingLeft: 26,
                        paddingRight: 8,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 6,
                        ...desktopGlassTaskCardStyle(active(), 8),
                      }}
                      hoverStyle={{ backgroundColor: desktopGlassTaskCardHoverBg(active()) }}
                      onContextMenu={e => showRemoteSessionContextMenu(entry(), row(), e.pagePosition)}
                      onPress={() => handleOpenSession(entry(), row(), rowProps.item().rows)}
                    >
                      <If when={!busy() && unread()}>
                        <View
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: 3,
                            backgroundColor: p().primary,
                            flexShrink: 0,
                          }}
                        />
                      </If>
                      <If when={!busy() && pinned()}>
                        <View style={{ flexShrink: 0 }}>
                          <Icon name="pushpin" size={11} color={p().mutedForeground} />
                        </View>
                      </If>
                      <Text
                        style={{
                          flex: 1,
                          minWidth: 0,
                          fontSize: 13,
                          fontWeight: active() ? '500' : '400',
                          color: p().sidebarInk,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {row().title || t('sessions.switcher.draftTitle')}
                      </Text>
                      <If
                        when={busy()}
                        else={() => (
                          <If when={stamp() > 0}>
                            <Text
                              style={{
                                fontSize: 11,
                                color: p().mutedForeground,
                                fontVariant: ['tabular-nums'],
                                flexShrink: 0,
                              }}
                            >
                              {formatRelativeShort(stamp())}
                            </Text>
                          </If>
                        )}
                      >
                        <DesktopBusyRing size={12} color={p().primary} active={alive()} />
                      </If>
                    </Button>
                  </SessionListAnimatedRow>
                );
              }}
            </Each>

            <If when={showMore()}>
              <Button
                testID={`desktop-remote-project-more-${projectId()}`}
                disabled={rowProps.item().loading}
                style={{
                  width: '100%',
                  height: 26,
                  paddingLeft: 26,
                  paddingRight: 8,
                  borderRadius: 8,
                  flexDirection: 'row',
                  alignItems: 'center',
                }}
                hoverStyle={{ backgroundColor: p().hover }}
                onPress={() => handleShowMore(rowProps.item())}
              >
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {t('remoteProjects.showMore')}
                </Text>
              </Button>
            </If>

            <If when={rowProps.item().online && rowProps.item().complete && visibleRows().length === 0}>
              <Text
                style={{
                  fontSize: 11,
                  color: p().mutedForeground,
                  paddingLeft: 26,
                  paddingVertical: 4,
                }}
              >
                {t('mobile.sessions.empty.noSessionsTitle')}
              </Text>
            </If>
          </View>
        </If>
      </View>
    );
  }

  return (
    <If when={sectionVisible()}>
      <View
        testID="desktop-sidebar-remote-section"
        style={{
          flexShrink: 0,
          width: '100%',
          borderTopWidth: 1,
          borderTopColor: p().divider,
          paddingTop: 6,
          paddingBottom: 4,
        }}
      >
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            paddingHorizontal: 10,
            paddingBottom: 2,
            gap: 4,
          }}
        >
          <Button
            testID="desktop-sidebar-remote-toggle"
            style={{
              flex: 1,
              minWidth: 0,
              height: 26,
              paddingHorizontal: 6,
              borderRadius: 6,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            onPress={() => {
              desktopConfigureDisclosureLayout(180);
              setUi('sectionOpen', !ui.sectionOpen());
            }}
          >
            <Icon
              name={ui.sectionOpen() ? 'arrow-down-s' : 'arrow-right-s'}
              size={13}
              color={p().mutedForeground}
            />
            <Icon name="server" size={12} color={p().mutedForeground} />
            <Text
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: 11,
                fontWeight: '500',
                color: p().mutedForeground,
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            >
              {t('remoteProjects.machine')}
            </Text>
            <Text
              style={{
                fontSize: 11,
                color: p().mutedForeground,
                fontVariant: ['tabular-nums'],
                flexShrink: 0,
              }}
            >
              {String(sectionCount())}
            </Text>
          </Button>
          <Button
            testID="desktop-sidebar-remote-refresh"
            accessibilityLabel={t('remoteProjects.retry')}
            disabled={ui.refreshing()}
            style={{
              width: 22,
              height: 22,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            onPress={() => { void refreshCatalog(); }}
          >
            <Icon name="refresh" size={12} color={p().mutedForeground} />
          </Button>
        </View>

        <If when={ui.sectionOpen()}>
          <Scroll
            testID="desktop-sidebar-remote-scroll"
            style={{ maxHeight: resolvedMaxHeight(), width: '100%' }}
            contentStyle={{ paddingHorizontal: 10, paddingBottom: 4, gap: 2 }}
          >
            <If
              when={props.viewMode() === 'projects'}
              else={() => (
                <View testID="desktop-sidebar-remote-tasks" style={{ width: '100%', gap: 2 }}>
                  <Each of={remoteTasksMotion.entries()} key={entry => entry.key}>
                    {animated => {
                      const task = () => animated().item;
                      const active = () =>
                        isRemoteSessionActive(
                          props.activeChat(),
                          task().entry.target,
                          task().session.id,
                          task().session.directory,
                        );
                      const stamp = () => task().session.activity || task().session.updated;
                      const iconMark = () => {
                        const iconImage = task().entry.project.iconImage;
                        const remote = task().entry.target;
                        return iconImage && remote
                          ? { id: task().entry.project.remoteProjectId, iconImage, remote }
                          : undefined;
                      };
                      return (
                        <SessionListAnimatedRow
                          controller={remoteTasksMotion}
                          itemKey={() => animated().key}
                          exiting={() => animated().exiting}
                        >
                        <Button
                          testID={`desktop-remote-task-${task().entry.project.id}-${task().session.id}`}
                          disabled={!task().entry.online}
                          style={{
                            width: '100%',
                            minWidth: 0,
                            paddingHorizontal: 8,
                            paddingVertical: 4,
                            marginVertical: 1,
                            flexDirection: 'column',
                            gap: 1,
                            ...desktopGlassTaskCardStyle(active(), 8),
                          }}
                          hoverStyle={{ backgroundColor: desktopGlassTaskCardHoverBg(active()) }}
                          onContextMenu={e => showRemoteSessionContextMenu(task().entry, task().session, e.pagePosition)}
                          onPress={() => handleOpenSession(task().entry, task().session)}
                        >
                          <View style={{ height: 17, width: '100%', minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                            <View style={{ flexShrink: 0 }}>
                              <NativeProjectIcon
                                project={iconMark()}
                                active={alive()}
                                size={13}
                                fallback={
                                  <Icon
                                    name={
                                      configuredProjectIcon(task().entry.project.icon ?? undefined) ??
                                      'folder-open'
                                    }
                                    size={13}
                                    color={remoteProjectIconColor(task().entry.project.color)}
                                  />
                                }
                              />
                            </View>
                            <Text
                              style={{
                                flex: 1,
                                minWidth: 0,
                                fontSize: 11,
                                color: active()
                                  ? desktopColorWithAlpha(p().sidebarInk, 0.80)
                                  : p().sidebarMutedForeground,
                                numberOfLines: 1,
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {task().projectLabel}
                            </Text>
                            <View
                              style={{
                                flexShrink: 0,
                                maxWidth: 88,
                                paddingHorizontal: 5,
                                paddingVertical: 1,
                                borderRadius: 4,
                                backgroundColor: desktopColorWithAlpha(p().sidebarInk, 0.06),
                              }}
                            >
                              <Text
                                style={{
                                  fontSize: 10,
                                  color: p().sidebarMutedForeground,
                                  numberOfLines: 1,
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {task().hostName}
                              </Text>
                            </View>
                            <If
                              when={task().running}
                              else={() => (
                                <If when={stamp() > 0}>
                                  <Text
                                    style={{
                                      fontSize: 10,
                                      color: active()
                                        ? desktopColorWithAlpha(p().sidebarInk, 0.70)
                                        : desktopColorWithAlpha(p().sidebarMutedForeground, 0.70),
                                      fontVariant: ['tabular-nums'],
                                      flexShrink: 0,
                                    }}
                                  >
                                    {formatRelativeShort(stamp())}
                                  </Text>
                                </If>
                              )}
                            >
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3, flexShrink: 0 }}>
                                <DesktopBusyRing size={10} color={p().info} active={alive()} />
                                <Text style={{ fontSize: 10, fontWeight: '500', color: p().info }}>
                                  {t('remoteProjects.running')}
                                </Text>
                              </View>
                            </If>
                          </View>

                          <View style={{ width: '100%', minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                            <If when={!task().running && task().unread}>
                              <View
                                style={{
                                  width: 6,
                                  height: 6,
                                  borderRadius: 3,
                                  backgroundColor: p().unreadBadge,
                                  flexShrink: 0,
                                }}
                              />
                            </If>
                            <Text
                              style={{
                                flex: 1,
                                minWidth: 0,
                                fontSize: 13,
                                lineHeight: 17,
                                fontWeight: active() || task().unread ? '500' : '400',
                                color: p().sidebarInk,
                                numberOfLines: 1,
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {task().session.title || t('sessions.switcher.draftTitle')}
                            </Text>
                          </View>

                          <If when={!!task().branch}>
                            <View style={{ height: 14, width: '100%', minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                              <Icon
                                name="git-branch"
                                size={10}
                                color={active()
                                  ? desktopColorWithAlpha(p().sidebarInk, 0.60)
                                  : desktopColorWithAlpha(p().sidebarMutedForeground, 0.60)}
                              />
                              <Text
                                style={{
                                  flex: 1,
                                  minWidth: 0,
                                  fontSize: 10,
                                  lineHeight: 14,
                                  color: active()
                                    ? desktopColorWithAlpha(p().sidebarInk, 0.60)
                                    : desktopColorWithAlpha(p().sidebarMutedForeground, 0.60),
                                  numberOfLines: 1,
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {task().branch}
                              </Text>
                            </View>
                          </If>
                        </Button>
                        </SessionListAnimatedRow>
                      );
                    }}
                  </Each>
                </View>
              )}
            >
              <View testID="desktop-sidebar-remote-hosts" style={{ width: '100%', gap: 4 }}>
                <Each of={hostGroups()} key={group => group.hostId}>
                  {group => (
                    <View
                      testID={`desktop-remote-host-${group().hostId}`}
                      style={{ width: '100%', minWidth: 0, gap: 1 }}
                    >
                      <View
                        style={{
                          width: '100%',
                          minWidth: 0,
                          height: 24,
                          paddingHorizontal: 6,
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 6,
                        }}
                      >
                        <View
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: 3,
                            backgroundColor: statusDotColor(group().status.tone),
                            flexShrink: 0,
                          }}
                        />
                        <Text
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontSize: 11,
                            fontWeight: '600',
                            color: p().sidebarMutedForeground,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {group().hostName}
                        </Text>
                        <If when={!group().status.online}>
                          <Text
                            style={{
                              fontSize: 10,
                              color:
                                group().status.tone === 'warning'
                                  ? p().warning
                                  : p().mutedForeground,
                              flexShrink: 0,
                            }}
                          >
                            {t(group().status.labelKey)}
                          </Text>
                        </If>
                        <If when={group().status.canRetry}>
                          <Button
                            testID={`desktop-remote-host-retry-${group().hostId}`}
                            accessibilityLabel={t('remoteProjects.retry')}
                            disabled={reconnectingHosts.has(group().hostId)}
                            style={{
                              width: 18,
                              height: 18,
                              borderRadius: 4,
                              alignItems: 'center',
                              justifyContent: 'center',
                              flexShrink: 0,
                              ...DESKTOP_BTN_TRANSITION,
                            }}
                            hoverStyle={{ backgroundColor: p().hover }}
                            onPress={() => { void retryHost(group().hostId); }}
                          >
                            <Icon name="refresh" size={11} color={p().mutedForeground} />
                          </Button>
                        </If>
                      </View>

                      <Each of={group().projects} key={item => item.entry.key}>
                        {item => <RemoteProjectRow item={item} />}
                      </Each>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </Scroll>
        </If>
      </View>
    </If>
  );
}
