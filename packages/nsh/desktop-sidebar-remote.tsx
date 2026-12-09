import { batch, cleanup, colorScheme, computed, effect, Overlay, reduceMotion, Scroll, signal, Text, untracked, View, type GestureResponderEvent, type Point, type ScrollEvent, type ScrollRef, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { isAvailable as isDesktopAvailable, Menu, type MenuItem } from 'nsh/desktop';
import { iconSpriteData } from '../ui/src/components/icon/sprite';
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
import { nativeWebThemeForVariant } from './appearance-core';
import {
  DESKTOP_BTN_TRANSITION,
  DesktopBusyRing,
} from './desktop-motion';
import { desktopShowToast } from './desktop-state';
import { subscribeDesktopShortcutCommand } from './desktop-shortcuts';
import {
  resolveRemoteSidebarFocusPlan,
  scrollDesktopSidebarScrollRowIntoView,
} from './desktop-sidebar-focus';
import { resolveDesktopSessionHoverModel } from './desktop-session-hover-core';
import { createSessionHoverCardController, DesktopSessionHoverCard } from './desktop-session-hover';
import {
  desktopColorWithAlpha,
  desktopGlassTaskCardHoverBg,
  desktopGlassTaskCardStyle,
  desktopPalette,
} from './desktop-theme';
import { showNativeConfirm } from './confirm-dialog';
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
import {
  createProjectsSessionDrag,
  sessionDragHandlers,
  type ProjectsOrderScroll,
  type ProjectsSessionDragProjection,
  type ProjectsSessionGeometry,
} from './projects-order-touch';
import { configuredProjectIcon } from './projects-presentation';
import {
  createRemoteProjectCatalog,
  remoteProjectDraft,
  type RemoteProjectEntry,
  type RemoteProjectSessionTarget,
} from './projects-remote-catalog';
import { bindRemoteRequest, observeRemoteCatalog, type RemoteRuntimeTarget } from './runtime';
import { createSessionListMotion, SessionListAnimatedRow } from './session-list-motion';
import { projectChevronStyle, ProjectsCollapsible } from './projects-collapsible';
import { createSessionTitleGeneratingSignal } from './session-title-generation';
import { NativeShimmerText } from './text-motion';
import {
  buildSessionReorderMutation,
  orderScopedSessions,
  parseSessionOrderSnapshot,
  resolveAdjacentSessionReorder,
  type SessionOrderSnapshot,
} from './session-order';
import { app, epoch } from './state';

export type DesktopSidebarRemoteSectionProps = {
  windowId?: string;
  viewMode: () => 'projects' | 'tasks';
  searchQuery: () => string;
  activeChat: () => ChatTarget | null;
  focusRevision?: () => number;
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
  branch?: string;
  model?: { providerID: string; id: string; variant?: string };
  metadata?: Record<string, unknown>;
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

    if (projects.length === 0) continue;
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

/**
 * Selects the compact visible slice for an expanded remote project and appends
 * any running or currently active sessions past the Show-more fold boundary.
 */
export function selectVisibleRemoteProjectRows(
  rows: readonly RemoteSidebarSessionRow[],
  visibleLimit: number,
  runningSessionIds: ReadonlySet<string>,
  isActive: (row: RemoteSidebarSessionRow) => boolean,
): RemoteSidebarSessionRow[] {
  const boundary = Math.min(rows.length, Math.max(0, visibleLimit));
  const visible = rows.slice(0, boundary);
  for (let i = boundary; i < rows.length; i++) {
    const row = rows[i];
    if (row && (runningSessionIds.has(row.id) || isActive(row))) visible.push(row);
  }
  return visible;
}

function remoteProjectIconColor(key: string | null | undefined): string {
  const p = desktopPalette();
  if (!key) return p.mutedForeground;
  const colors = nativeWebThemeForVariant(nativeAppearance.current(), colorScheme())?.colors;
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
  const [ui, setUi] = createStore({
    sectionOpen: true,
    visibleLimits: {} as Record<string, number>,
    orderOverrides: {} as Record<string, SessionOrderSnapshot>,
  });

  const remoteDragging = signal(false);
  let remoteScrollNode: ScrollRef | null = null;
  let remoteScrollOffset = 0;
  let remoteScrollMax = 0;
  const remoteRowNodes = new Map<string, ViewRef>();
  const remoteFocusReady = signal(0);
  let pendingRemoteFocusRowKey: string | null = null;
  let lastRemoteFocusView: 'projects' | 'tasks' | null = null;
  let remoteFocusViewCycle = 0;
  let expandedRemoteAncestorToken: string | null = null;
  let revealedRemoteFocusToken: string | null = null;
  let remoteFocusScrollSeq = 0;
  const bindRemoteRowNode = (key: string, node: ViewRef | null) => {
    if (node) {
      remoteRowNodes.set(key, node);
      if (pendingRemoteFocusRowKey === key) remoteFocusReady.update(v => v + 1);
    } else {
      remoteRowNodes.delete(key);
    }
  };
  const remoteDragCancels = new Set<() => void>();
  const cancelAllRemoteDrags = () => {
    remoteDragCancels.forEach(fn => fn());
  };
  const remoteScroll: ProjectsOrderScroll = {
    async viewport() {
      const m = await remoteScrollNode?.measure();
      return m ? { top: m.pagePosition.y, height: m.bounds.size.height } : null;
    },
    offset: () => remoteScrollOffset,
    max: () => remoteScrollMax,
    scrollTo: y => remoteScrollNode?.scrollTo({ y, animated: false }),
    claim() {
      if (untracked(remoteDragging)) return null;
      remoteDragging.set(true);
      let released = false;
      return () => {
        if (!released) {
          released = true;
          remoteDragging.set(false);
        }
      };
    },
  };
  const registerRemoteDrag = (cancel: () => void) => {
    remoteDragCancels.add(cancel);
    return () => {
      remoteDragCancels.delete(cancel);
    };
  };
  const remoteReorderHandlers = new Set<(delta: -1 | 1) => boolean>();
  const registerRemoteReorder = (handler: (delta: -1 | 1) => boolean) => {
    remoteReorderHandlers.add(handler);
    return () => {
      remoteReorderHandlers.delete(handler);
    };
  };
  cleanup(
    subscribeDesktopShortcutCommand((cmd, targetWindowId) => {
      if (cmd !== 'move-session-up' && cmd !== 'move-session-down') return;
      if (targetWindowId && props.windowId && targetWindowId !== props.windowId) return;
      if (!alive() || untracked(props.viewMode) !== 'projects' || !untracked(ui.sectionOpen) || untracked(remoteDragging)) return;
      const chat = untracked(props.activeChat);
      if (!chat || chat.kind !== 'session' || !chat.remote) return;
      const delta: -1 | 1 = cmd === 'move-session-up' ? -1 : 1;
      for (const handler of [...remoteReorderHandlers]) {
        if (handler(delta)) break;
      }
    }),
  );
  cleanup(() => {
    cancelAllRemoteDrags();
    remoteDragCancels.clear();
    remoteReorderHandlers.clear();
    remoteFocusScrollSeq++;
    pendingRemoteFocusRowKey = null;
    remoteRowNodes.clear();
    remoteScrollNode = null;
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
      cancelAllRemoteDrags();
      projectStateCache.clear();
      expandedRemoteAncestorToken = null;
      revealedRemoteFocusToken = null;
      pendingRemoteFocusRowKey = null;
      remoteFocusScrollSeq++;
      setUi('orderOverrides', {});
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
        icon: remoteMenuIcon(unread ? 'mail-open' : 'mail'),
        onSelect: () => {
          void mutateRemoteSessionUnread(entry, row, !unread);
        },
      },
    ];
    void Menu.popup(items, position);
  }

  async function closeRemoteProject(entry: RemoteProjectEntry) {
    const label = entry.project.label || nameOf(entry.project.path.replace(/\\/g, '/'));
    const result = await showNativeConfirm({
      title: t('sessions.sidebar.project.actions.closeProject'),
      description: t('mobile.projects.closeConfirmMessage', { title: label }),
      actions: [
        { id: 'close', label: t('mobile.sessions.confirmRemoveProject'), role: 'destructive' },
        { id: 'cancel', label: t('sessions.sidebar.dialogs.cancel'), role: 'cancel' },
      ],
    });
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

  function showRemoteProjectContextMenu(entry: RemoteProjectEntry, position?: Point) {
    if (!isDesktopAvailable) return;
    const draft = catalog.draft(entry.key);
    const items: (MenuItem | false | null | undefined)[] = [
      entry.online && !!draft && {
        label: t('sessions.sidebar.project.actions.newSession'),
        icon: remoteMenuIcon('add'),
        onSelect: () => {
          const latest = catalog.draft(entry.key);
          if (latest) props.onNewRemoteSession(latest);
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
    collapsedProjects.toggle(projectId);
  }

  const resolvedMaxHeight = () => props.maxHeight?.() ?? 300;
  const remoteTasksMotion = createSessionListMotion<RemoteTaskItem>({
    items: remoteTasks,
    keyOf: item => item.key,
    resetKey: () => `${props.viewMode()}\0${props.searchQuery().trim()}`,
    disabled: () => !alive() || !ui.sectionOpen() || props.viewMode() !== 'tasks',
    rowStep: 58,
    exitMode: 'layout',
  });

  // Auto-reveal & scroll focused remote session row on Cmd+E view switches and external navigation.
  effect(() => {
    const view = props.viewMode();
    const chat = props.activeChat();
    const focusRev = props.focusRevision?.() ?? 0;
    const q = props.searchQuery().trim();
    const sectionOpen = ui.sectionOpen();
    const visible = sectionVisible();
    const groups = hostGroups();
    const tasks = remoteTasks();
    const dragging = remoteDragging();
    remoteFocusReady();

    if (lastRemoteFocusView !== null && lastRemoteFocusView !== view) {
      remoteFocusViewCycle++;
      if (view === 'tasks') expandedRemoteAncestorToken = null;
    }
    lastRemoteFocusView = view;

    if (!alive() || !visible || q.length > 0 || dragging) return;
    if (!chat || chat.kind !== 'session' || !chat.remote) {
      pendingRemoteFocusRowKey = null;
      return;
    }

    const requestToken = `${view}:${remoteFocusViewCycle}:${focusRev}:${chat.remote.hostId}:${chat.directory}:${chat.id}`;
    if (revealedRemoteFocusToken === requestToken) return;

    untracked(() => {
      let activeSessionKey: string | null = null;
      let activeProjectKey: string | null = null;
      let sessionIndexInProject = -1;
      let hasTaskRow = false;

      if (view === 'tasks') {
        const matchedTask = tasks.find(task =>
          isRemoteSessionActive(chat, task.entry.target, task.session.id, task.session.directory),
        );
        if (matchedTask) {
          hasTaskRow = true;
          activeSessionKey = `remote-task:${matchedTask.key}`;
        }
      } else {
        for (const hostGroup of groups) {
          for (const projectItem of hostGroup.projects) {
            const proj = projectItem.entry.project;
            const orderScope = proj.path.replace(/\\/g, '/').replace(/\/+$/, '') || proj.id;
            const snap = ui.orderOverrides()[projectItem.entry.key] ?? catalog.projectState(projectItem.entry.key).summary?.order ?? null;
            const ordered = orderScopedSessions(projectItem.rows, orderScope, snap, r => Math.max(r.activity, r.updated));
            const idx = ordered.findIndex(r => isRemoteSessionActive(chat, projectItem.entry.target, r.id, r.directory));
            if (idx >= 0) {
              const matchedRow = ordered[idx]!;
              activeProjectKey = proj.id;
              sessionIndexInProject = idx;
              activeSessionKey = `remote-ses:${proj.id}:${matchedRow.directory}\0${matchedRow.id}`;
              break;
            }
          }
          if (activeSessionKey) break;
        }
      }

      const currentLimit = activeProjectKey
        ? (ui.visibleLimits()[activeProjectKey] ?? DEFAULT_VISIBLE_SESSIONS)
        : DEFAULT_VISIBLE_SESSIONS;
      const plan = resolveRemoteSidebarFocusPlan({
        view,
        sectionOpen,
        allowAncestorExpand: expandedRemoteAncestorToken !== requestToken,
        activeSessionKey,
        activeProjectKey,
        sessionIndexInProject,
        projectCollapsed: activeProjectKey ? collapsedProjects.peekHas(activeProjectKey) : false,
        currentVisibleLimit: currentLimit,
        hasTaskRow,
      });

      if (plan.kind === 'reveal-ancestors') {
        expandedRemoteAncestorToken = requestToken;
        if (plan.openSection) setUi('sectionOpen', true);
        if (plan.expandProjectKey) collapsedProjects.delete(plan.expandProjectKey);
        if (plan.expandProjectKey && plan.requiredVisibleCount !== null) {
          setUi('visibleLimits', prev => ({
            ...prev,
            [plan.expandProjectKey!]: Math.max(prev[plan.expandProjectKey!] ?? DEFAULT_VISIBLE_SESSIONS, plan.requiredVisibleCount!),
          }));
        } else if (activeProjectKey && plan.requiredVisibleCount !== null) {
          setUi('visibleLimits', prev => ({
            ...prev,
            [activeProjectKey!]: Math.max(prev[activeProjectKey!] ?? DEFAULT_VISIBLE_SESSIONS, plan.requiredVisibleCount!),
          }));
        }
        return;
      }

      if (plan.kind === 'scroll') {
        const scrollNode = remoteScrollNode;
        const rowNode = remoteRowNodes.get(plan.rowKey) ?? null;
        if (!scrollNode || !rowNode) {
          pendingRemoteFocusRowKey = plan.rowKey;
          return;
        }
        pendingRemoteFocusRowKey = null;
        revealedRemoteFocusToken = requestToken;
        expandedRemoteAncestorToken = requestToken;
        const mySeq = ++remoteFocusScrollSeq;
        void scrollDesktopSidebarScrollRowIntoView({
          scroll: scrollNode,
          row: rowNode,
          getScrollOffset: () => remoteScrollOffset,
          getScrollMax: () => remoteScrollMax,
          animated: !untracked(reduceMotion),
          isCurrent: () =>
            alive() &&
            mySeq === remoteFocusScrollSeq &&
            untracked(ui.sectionOpen) &&
            !untracked(remoteDragging),
        });
      }
    });
  });

  function renderRemoteHoverProjectBadge(entry: RemoteProjectEntry) {
    const iconImage = entry.project.iconImage;
    const remote = entry.target;
    const iconMark = iconImage && remote
      ? { id: entry.project.remoteProjectId, iconImage, remote }
      : undefined;
    const fallbackIcon =
      configuredProjectIcon(entry.project.icon ?? undefined) ??
      (getWorkspacePaths(entry.project).length > 1 ? 'folders' : 'folder-open');
    return (
      <NativeProjectIcon
        project={iconMark}
        active={alive()}
        size={14}
        fallback={<Icon name={fallbackIcon} size={14} color={remoteProjectIconColor(entry.project.color)} />}
      />
    );
  }

  function resolveRemoteSessionHoverDetails(
    entry: RemoteProjectEntry,
    row: RemoteSidebarSessionRow,
    hostName: string,
    projectLabel: string,
  ) {
    const stamp = row.activity || row.updated;
    const wtBranch = catalog.worktree(entry.key, row.directory)?.branch?.trim();
    const workspacePaths = getWorkspacePaths(entry.project);
    return resolveDesktopSessionHoverModel({
      sessionId: row.id,
      title: row.title || t('sessions.switcher.draftTitle'),
      time: stamp > 0 ? formatRelativeShort(stamp) : '',
      directory: row.directory,
      projectLabel,
      branch: wtBranch || row.branch || null,
      model: row.model ?? null,
      remoteHostLabel: hostName,
      remoteWorkspacePaths: workspacePaths.length > 1 ? workspacePaths : null,
      localHostLabel: t('desktopHostSwitcher.instance.local'),
      detachedHeadLabel: t('gitView.branch.detachedHead'),
    });
  }

  function RemoteProjectRow(rowProps: { item: () => RemoteSidebarProjectItem; hostName: () => string }) {
    const project = () => rowProps.item().entry.project;
    const entry = () => rowProps.item().entry;
    const projectId = () => project().id;
    const collapsed = () => collapsedProjects.has(projectId());
    // Only a press animates the fold; auto-reveal and Host switches commit immediately.
    const toggleSeq = signal(0);
    const visibleLimit = () => ui.visibleLimits()[projectId()] ?? DEFAULT_VISIBLE_SESSIONS;
    const orderScopeKey = () => project().path.replace(/\\/g, '/').replace(/\/+$/, '') || project().id;
    const orderedRows = computed(() => {
      const key = entry().key;
      const snap = ui.orderOverrides()[key] ?? catalog.projectState(key).summary?.order ?? null;
      return orderScopedSessions(rowProps.item().rows, orderScopeKey(), snap, r => Math.max(r.activity, r.updated));
    });
    const visibleRows = computed(() => {
      const q = props.searchQuery().trim();
      const rows = orderedRows();
      if (q) return rows;
      const runningIds = rowProps.item().runningSessionIds;
      const chat = props.activeChat();
      const target = entry().target;
      return selectVisibleRemoteProjectRows(rows, visibleLimit(), runningIds, row =>
        isRemoteSessionActive(chat, target, row.id, row.directory),
      );
    });
    const geometry: ProjectsSessionGeometry = new Map();
    const dragOverlay = signal<ProjectsSessionDragProjection | null>(null);
    const draggedKey = signal<string | null>(null);
    const dragShifts = signal<ReadonlyMap<string, number>>(new Map());
    const dragRowKeys = computed(() => visibleRows().map(r => `${r.directory}\0${r.id}`));
    const dragCurrent = () => alive() && hostLane.current() && rowProps.item().online && !collapsed() && ui.sectionOpen();

    let remoteOrderWriteSeq = 0;
    let remoteOrderWriteQueue: Promise<void> = Promise.resolve();
    let confirmedRemoteOrder: SessionOrderSnapshot | null | undefined = undefined;

    function commitRemoteOrder(activeKey: string, overKey: string, visibleKeys: readonly string[]) {
      const op = hostLane.lane();
      const curEntry = entry();
      const remote = curEntry.target;
      if (!op?.scope || !op.current() || !remote) return;
      const allRows = untracked(orderedRows);
      const keyToId = new Map(allRows.map(r => [`${r.directory}\0${r.id}`, r.id]));
      const activeId = keyToId.get(activeKey);
      const overId = keyToId.get(overKey);
      const visibleIds = visibleKeys.map(k => keyToId.get(k)).filter((id): id is string => !!id);
      if (!activeId || !overId) return;
      const scope = orderScopeKey();
      const baseConfirmed = catalog.projectState(curEntry.key).summary?.order ?? null;
      if (confirmedRemoteOrder === undefined) confirmedRemoteOrder = baseConfirmed;
      const prevSnap = untracked(ui.orderOverrides)[curEntry.key] ?? baseConfirmed;
      const mutation = buildSessionReorderMutation({
        snapshot: prevSnap,
        scopeKey: scope,
        visibleIds,
        allScopeIds: allRows.map(r => r.id),
        activityById: Object.fromEntries(allRows.map(r => [r.id, Math.max(r.activity, r.updated)])),
        activeId,
        overId,
      });
      if (!mutation) return;
      const mySeq = ++remoteOrderWriteSeq;
      setUi('orderOverrides', prev => ({ ...prev, [curEntry.key]: mutation.optimistic }));
      remoteOrderWriteQueue = remoteOrderWriteQueue
        .catch(() => {})
        .then(async () => {
          if (!op.current()) return;
          try {
            const raw = await bindRemoteRequest(op.scope, remote)('/api/session-folders/order', 'POST', {
              scopeKey: scope,
              order: mutation.order,
              activity: mutation.activity,
              onlyIfAbsent: false,
            });
            if (!op.current()) return;
            const confirmed = parseSessionOrderSnapshot(raw);
            confirmedRemoteOrder = confirmed;
            if (mySeq === remoteOrderWriteSeq) {
              setUi('orderOverrides', prev => ({ ...prev, [curEntry.key]: confirmed }));
            }
            invalidate();
          } catch {
            if (!op.current()) return;
            if (mySeq === remoteOrderWriteSeq) {
              const fallback = confirmedRemoteOrder ?? catalog.projectState(curEntry.key).summary?.order ?? null;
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
    }

    const drag = createProjectsSessionDrag({
      ids: dragRowKeys,
      geometry,
      scroll: remoteScroll,
      generation: epoch,
      current: dragCurrent,
      batch,
      activation: 'auto',
      distancePx: 8,
      changed(v) {
        batch(() => {
          dragOverlay.set(v);
          if (draggedKey() !== (v?.id ?? null)) draggedKey.set(v?.id ?? null);
          if (dragShifts() !== v?.shifts) dragShifts.set(v?.shifts ?? new Map());
        });
      },
      commit(activeKey, overKey, visibleKeys) {
        rowsMotion.suppressNext();
        commitRemoteOrder(activeKey, overKey, visibleKeys);
      },
    });
    const draggedTitle = computed(() => {
      const k = draggedKey();
      if (!k) return '';
      const found = visibleRows().find(r => `${r.directory}\0${r.id}` === k);
      return found?.title || t('sessions.switcher.draftTitle');
    });
    const unregisterDrag = registerRemoteDrag(drag.cancel);
    const unregisterReorder = registerRemoteReorder(delta => {
      if (!dragCurrent()) return false;
      const curEntry = entry();
      const chat = untracked(props.activeChat);
      const rows = untracked(visibleRows);
      const matched = rows.find(r => isRemoteSessionActive(chat, curEntry.target, r.id, r.directory));
      if (!matched) return false;
      const visibleKeys = rows.map(r => `${r.directory}\0${r.id}`);
      const activeKey = `${matched.directory}\0${matched.id}`;
      const step = resolveAdjacentSessionReorder(visibleKeys, activeKey, delta);
      if (!step) return true;
      commitRemoteOrder(step.activeId, step.overId, step.visibleIds);
      const focusKey = `remote-ses:${untracked(projectId)}:${activeKey}`;
      const scrollNode = remoteScrollNode;
      const rowNode = remoteRowNodes.get(focusKey) ?? null;
      if (scrollNode && rowNode) {
        const mySeq = ++remoteFocusScrollSeq;
        void scrollDesktopSidebarScrollRowIntoView({
          scroll: scrollNode,
          row: rowNode,
          getScrollOffset: () => remoteScrollOffset,
          getScrollMax: () => remoteScrollMax,
          animated: !untracked(reduceMotion),
          isCurrent: () =>
            alive() &&
            mySeq === remoteFocusScrollSeq &&
            untracked(ui.sectionOpen) &&
            !untracked(remoteDragging),
        });
      }
      return true;
    });
    effect(() => {
      const keys = dragRowKeys();
      const ok = dragCurrent();
      epoch();
      untracked(() => {
        const keep = new Set(keys);
        for (const k of geometry.keys()) if (!keep.has(k)) geometry.delete(k);
        if (!ok) drag.cancel();
        else drag.reconcile(keys);
      });
    });
    cleanup(() => {
      unregisterDrag();
      unregisterReorder();
      drag.dispose();
      geometry.clear();
    });

    const rowsMotion = createSessionListMotion<RemoteSidebarSessionRow>({
      items: visibleRows,
      keyOf: r => `${r.directory}\0${r.id}`,
      resetKey: () => `${entry().key}\0${props.searchQuery().trim()}`,
      disabled: () => !alive() || collapsed() || !ui.sectionOpen() || draggedKey() !== null,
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
          onContextMenu={e => {
            showRemoteProjectContextMenu(entry(), e.pagePosition);
          }}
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
            onPress={() => { toggleSeq.update(value => value + 1); toggleProject(projectId()); }}
          >
            <View style={{ flexShrink: 0, ...projectChevronStyle(!collapsed(), toggleSeq() > 0) }}>
              <Icon
                name="arrow-down-s"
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
            <View
              style={{
                flexShrink: 0,
                maxWidth: 96,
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
                {rowProps.hostName()}
              </Text>
            </View>
          </Button>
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
          <Button
            testID={`desktop-remote-project-menu-${projectId()}`}
            accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')}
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
            onPress={() => showRemoteProjectContextMenu(entry())}
          >
            <Icon name="more-2" size={13} color={p().mutedForeground} />
          </Button>
        </View>

        <ProjectsCollapsible expanded={() => !collapsed()} animateToken={toggleSeq}>{() => (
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
                const isTitleGenerating = createSessionTitleGeneratingSignal(() => row().metadata);
                const hoverDisabled = () => !alive() || draggedKey() !== null;
                const hoverCard = createSessionHoverCardController(() => `${entry().key}:${row().id}`, hoverDisabled);
                const trigger = () => (
                    <View {...sessionDragHandlers(drag, animated().key)} style={{ width: '100%', minWidth: 0 }}>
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
                      onContextMenu={e => {
                        drag.cancel();
                        hoverCard.close();
                        showRemoteSessionContextMenu(entry(), row(), e.pagePosition);
                      }}
                      onPress={() => {
                        hoverCard.close();
                        if (drag.consumeClick(animated().key)) return;
                        handleOpenSession(entry(), row(), orderedRows());
                      }}
                    >
                      <If when={!busy() && unread()}>
                        <View
                          testID={`desktop-remote-session-unread-dot-${row().id}`}
                          accessibilityLabel={t('sessions.sidebar.session.status.unread')}
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: 4,
                            backgroundColor: p().sessionUnread,
                            flexShrink: 0,
                          }}
                        />
                      </If>
                      <If when={!busy() && pinned()}>
                        <View style={{ flexShrink: 0 }}>
                          <Icon name="pushpin" size={11} color={p().mutedForeground} />
                        </View>
                      </If>
                      <NativeShimmerText
                        active={isTitleGenerating()}
                        text={row().title || t('sessions.switcher.draftTitle')}
                        shimmerBaseColor={p().sidebarMutedForeground}
                        highlightColor={p().sidebarInk}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          fontSize: 13,
                          fontWeight: active() ? '500' : '400',
                          color: p().sidebarInk,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      />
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
                    </View>
                );
                return (
                  <SessionListAnimatedRow
                    controller={rowsMotion}
                    itemKey={() => animated().key}
                    exiting={() => animated().exiting}
                    slotRef={ref => {
                      const k = untracked(() => animated().key);
                      const focusKey = `remote-ses:${untracked(projectId)}:${k}`;
                      if (ref) geometry.set(k, ref);
                      else geometry.delete(k);
                      bindRemoteRowNode(focusKey, ref);
                    }}
                    style={() => {
                      const currentDragged = draggedKey();
                      if (!currentDragged) return undefined;
                      const k = animated().key;
                      if (currentDragged === k) return { opacity: 0.3 };
                      return {
                        transform: [{ translateY: dragShifts().get(k) ?? 0 }],
                        transitionProperty: 'transform',
                        transitionDuration: 180,
                      };
                    }}
                  >
                    <DesktopSessionHoverCard
                      controller={hoverCard}
                      trigger={trigger()}
                      details={() =>
                        resolveRemoteSessionHoverDetails(entry(), row(), rowProps.hostName(), rowProps.item().label)
                      }
                      projectBadge={() => renderRemoteHoverProjectBadge(entry())}
                    />
                  </SessionListAnimatedRow>
                );
              }}
            </Each>
            <If when={dragOverlay() !== null}>
              <Overlay
                testID={`desktop-remote-drag-overlay-${projectId()}`}
                onCancel={drag.cancel}
                style={{
                  position: 'absolute',
                  top: dragOverlay()?.y ?? 0,
                  left: dragOverlay()?.x ?? 0,
                  width: dragOverlay()?.width ?? 0,
                  height: dragOverlay()?.height ?? 0,
                  pointerEvents: 'none',
                }}
              >
                <View
                  style={{
                    flex: 1,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 8,
                    paddingHorizontal: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: p().border,
                    backgroundColor: p().elevated,
                  }}
                >
                  <Icon name="chat-thread" size={14} color={p().mutedForeground} />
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
                    {draggedTitle()}
                  </Text>
                </View>
              </Overlay>
            </If>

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
        )}</ProjectsCollapsible>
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
          paddingTop: 2,
          paddingBottom: 4,
        }}
      >
        <Scroll
          testID="desktop-sidebar-remote-scroll"
            ref={node => {
              const becameReady = !remoteScrollNode && !!node;
              remoteScrollNode = node;
              if (becameReady) remoteFocusReady.update(v => v + 1);
            }}
            scrollable={!remoteDragging()}
            scrollEventThrottle={16}
            onScroll={(e: ScrollEvent) => {
              remoteScrollOffset = Math.max(0, e.offset.y);
              remoteScrollMax = Math.max(0, e.contentSize.height - e.size.height);
            }}
            onScrollDragStart={() => {
              if (!untracked(remoteDragging)) cancelAllRemoteDrags();
            }}
            onTouchStartCapture={(e: GestureResponderEvent) => {
              if (e.touches.length > 1) cancelAllRemoteDrags();
            }}
            style={{ maxHeight: resolvedMaxHeight(), width: '100%' }}
            contentStyle={{ paddingHorizontal: 10, paddingBottom: 4, gap: 2 }}
          >
            <If
              when={props.viewMode() === 'projects'}
              else={() => (
                <View testID="desktop-sidebar-remote-tasks" style={{ width: '100%' }}>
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
                      const isTitleGenerating = createSessionTitleGeneratingSignal(() => task().session.metadata);
                      const iconMark = () => {
                        const iconImage = task().entry.project.iconImage;
                        const remote = task().entry.target;
                        return iconImage && remote
                          ? { id: task().entry.project.remoteProjectId, iconImage, remote }
                          : undefined;
                      };
                      const hoverDisabled = () => !alive();
                      const hoverCard = createSessionHoverCardController(
                        () => `${task().entry.key}:${task().session.id}`,
                        hoverDisabled,
                      );
                      const trigger = () => (
                        <Button
                          testID={`desktop-remote-task-${task().entry.project.id}-${task().session.id}`}
                          disabled={!task().entry.online}
                          style={{
                            width: '100%',
                            minWidth: 0,
                            paddingHorizontal: 8,
                            paddingVertical: 4,
                            marginVertical: 2,
                            flexDirection: 'column',
                            gap: 1,
                            ...desktopGlassTaskCardStyle(active(), 8),
                          }}
                          hoverStyle={{ backgroundColor: desktopGlassTaskCardHoverBg(active()) }}
                          onContextMenu={e => {
                             hoverCard.close();
                            showRemoteSessionContextMenu(task().entry, task().session, e.pagePosition);
                          }}
                           onPress={() => {
                             hoverCard.close();
                             handleOpenSession(task().entry, task().session);
                           }}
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
                            <If when={!task().running && task().unread}>
                              <View
                                testID={`desktop-remote-task-unread-dot-${task().session.id}`}
                                accessibilityLabel={t('sessions.sidebar.session.status.unread')}
                                style={{
                                  width: 8,
                                  height: 8,
                                  borderRadius: 4,
                                  backgroundColor: p().sessionUnread,
                                  flexShrink: 0,
                                }}
                              />
                            </If>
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
                            <NativeShimmerText
                              active={isTitleGenerating()}
                              text={task().session.title || t('sessions.switcher.draftTitle')}
                              shimmerBaseColor={p().sidebarMutedForeground}
                              highlightColor={p().sidebarInk}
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
                            />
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
                      );
                      return (
                        <SessionListAnimatedRow
                          controller={remoteTasksMotion}
                          itemKey={() => animated().key}
                          exiting={() => animated().exiting}
                          slotRef={ref => {
                            bindRemoteRowNode(`remote-task:${untracked(() => animated().key)}`, ref);
                          }}
                        >
                          <DesktopSessionHoverCard
                            controller={hoverCard}
                            trigger={trigger()}
                            details={() =>
                              resolveRemoteSessionHoverDetails(
                                task().entry,
                                { ...task().session, branch: task().branch || task().session.branch },
                                task().hostName,
                                task().projectLabel,
                              )
                            }
                            projectBadge={() => renderRemoteHoverProjectBadge(task().entry)}
                          />
                        </SessionListAnimatedRow>
                      );
                    }}
                  </Each>
                </View>
              )}
            >
              <View testID="desktop-sidebar-remote-hosts" style={{ width: '100%', gap: 2 }}>
                <Each of={hostGroups()} key={group => group.hostId}>
                  {group => (
                    <View
                      testID={`desktop-remote-host-${group().hostId}`}
                      style={{ width: '100%', minWidth: 0, gap: 1 }}
                    >
                      <Each of={group().projects} key={item => item.entry.key}>
                        {item => <RemoteProjectRow item={item} hostName={() => group().hostName} />}
                      </Each>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </Scroll>
      </View>
    </If>
  );
}
