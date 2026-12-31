import { orderProjectsById, sortProjectEntries } from '../ui/src/lib/projectOrder';
import { locationSessionKey } from '../ui/src/lib/remote-projects/location';
import { list, record, sessionActivityAt, text, type Project, type ProjectSortOrder, type Row, type Session } from './model';
import type { RemoteProjectEntry } from './projects-remote-catalog';
import {
  orderPinnedSessions,
  orderTaskSessions,
  PINNED_SESSION_ORDER_SCOPE,
  TASK_SESSION_ORDER_SCOPE,
  type SessionOrderSnapshot,
} from './session-order';
import type { RemoteHostStatusDisplay, RemoteSidebarSessionRow } from './desktop-sidebar-remote';
import {
  hasMultipleSourceDevices,
  readSessionSourceDeviceFields,
  resolveSessionListSourceDeviceLabel,
  resolveVerifiedSourceDeviceName,
  type SessionSourceDisplayContext,
} from './session-source-device';

/**
 * Matches Electron `compactHostName` (`RemoteHostIndicator.tsx`):
 * hides the `user@` prefix for SSH hosts while keeping explicit friendly names intact.
 */
export function compactRemoteHostName(name: string, isSsh: boolean): string {
  return isSsh && /^[^\s@]+@[^\s@]+$/.test(name) ? name.slice(name.indexOf('@') + 1) : name;
}

/**
 * Canonical Hub-scoped identity for a remote session, matching Electron `RemoteProjectSection.tsx`
 * (`locationSessionKey({ hubId, hostId, directory }, sessionId)`) so `__pinned__` and `__tasks__`
 * manual order interoperates seamlessly across Electron, Web, Mobile, and NSH Desktop.
 */
export function remoteSessionLocationIdentity(
  entry: RemoteProjectEntry,
  directory: string,
  sessionId: string,
): string {
  const dir = directory.trim() || entry.project.path;
  if (entry.target) {
    return locationSessionKey(
      {
        hubId: entry.target.hubId,
        hostId: entry.project.hostId,
        directory: dir,
      },
      sessionId,
    );
  }
  return `yuri-remote-session:${JSON.stringify([entry.project.hostId, dir, sessionId])}`;
}

export function localSessionEntityKey(sessionId: string): string {
  return `local:${sessionId}`;
}

export function remoteSessionEntityKey(identity: string): string {
  return `remote:${identity}`;
}

export type UnifiedProjectOrigin =
  | Readonly<{ kind: 'local'; project: Project }>
  | Readonly<{
      kind: 'remote';
      entry: RemoteProjectEntry;
      hostName: string;
      isSshHost: boolean;
      online: boolean;
      loading: boolean;
      hasMore: boolean;
      complete: boolean;
      status: RemoteHostStatusDisplay;
    }>;

export type UnifiedProjectRecord = Readonly<{
  id: string;
  label: string;
  path: string;
  addedAt?: number;
  lastOpenedAt?: number;
  sessionCount: number;
  origin: UnifiedProjectOrigin;
}>;

export type UnifiedSessionOrigin =
  | Readonly<{ kind: 'local'; session: Session }>
  | Readonly<{
      kind: 'remote';
      entry: RemoteProjectEntry;
      row: RemoteSidebarSessionRow;
      hostName: string;
      projectLabel: string;
      online: boolean;
      orderedRows: readonly RemoteSidebarSessionRow[];
    }>;

/**
 * Unified sidebar session record consumed by both Projects tree rows and Tasks cards.
 * High-frequency status flags (active/busy/unread/pinned/runStartAt) are subscribed
 * via O(1) leaf key-sets/maps keyed by `entityKey`, so live status ticks never force
 * structural sidebar row rebuilds.
 */
export type DesktopSidebarSessionSubtitle = Readonly<
  | { kind: 'branch'; label: string }
  | { kind: 'worktree'; label: string }
>;

function normalizeSidebarDir(value?: string | null): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return '';
  return trimmed.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
}

function sidebarDirBasename(value?: string | null): string {
  const normalized = normalizeSidebarDir(value);
  if (!normalized || normalized === '/') return '';
  const segments = normalized.split('/').filter(Boolean);
  return segments[segments.length - 1] ?? '';
}

/**
 * Formats the directory label for a branchless linked worktree (e.g. Detached HEAD):
 * shows the worktree directory name (plus relative subpath if nested inside a monorepo worktree).
 */
export function formatWorktreeDirectorySubtitle(
  checkoutPath?: string | null,
  sessionDirectory?: string | null,
  preferredName?: string | null,
): string {
  const normCheckout = normalizeSidebarDir(checkoutPath);
  const normSession = normalizeSidebarDir(sessionDirectory);
  const base =
    preferredName?.trim() ||
    sidebarDirBasename(normCheckout) ||
    sidebarDirBasename(normSession);
  if (!base) return '';
  if (normCheckout && normSession && normSession !== normCheckout) {
    const prefix = normCheckout === '/' ? '/' : `${normCheckout}/`;
    if (normSession.startsWith(prefix)) {
      const relative = normSession.slice(prefix.length).replace(/^\/+|\/+$/g, '');
      if (relative) return `${base}/${relative}`;
    }
  }
  return base;
}

export type UnifiedSessionRecord = Readonly<{
  /** Stable cross-origin key for O(1) leaf reactivity (`local:<id>` or `remote:<identity>`). */
  entityKey: string;
  /** Canonical persistence ID for `__pinned__` / `__tasks__` order (`session.id` or `locationSessionKey`). */
  orderId: string;
  sessionId: string;
  directory: string;
  title: string;
  activityAt: number;
  createdAt: number;
  metadata?: Row;
  branch?: string;
  /** Directory label when a remote session lives in a branchless linked worktree (Detached HEAD). */
  worktreeLabel?: string;
  projectLabel?: string;
  /** Verified compact source computer name shown on session list rows when multi-device disambiguation is useful. */
  sourceDeviceName?: string;
  origin: UnifiedSessionOrigin;
}>;

/**
 * Unified 6-kind flat virtualized row schema for DesktopSidebar `<List>`.
 * Local and remote rows share the exact same visual row kinds and components,
 * eliminating parallel local/remote rendering and drag/focus branches.
 */
export type UnifiedSidebarRow =
  | Readonly<{ kind: 'section-header'; key: string; label: string }>
  | Readonly<{ kind: 'project-header'; key: string; project: UnifiedProjectRecord }>
  | Readonly<{ kind: 'session-row'; key: string; item: UnifiedSessionRecord; depth: number; dragScope: string }>
  | Readonly<{ kind: 'task-card'; key: string; item: UnifiedSessionRecord; dragScope: string }>
  | Readonly<{
      kind: 'project-footer';
      key: string;
      projectId: string;
      mode: 'show-more' | 'show-fewer' | 'notice';
      remaining: number;
      project: UnifiedProjectRecord;
    }>
  | Readonly<{ kind: 'empty-state'; key: 'empty-projects' | 'empty-tasks'; view: 'projects' | 'tasks' }>;

export type RemoteProjectSourceInput = Readonly<{
  latestActivity?: number;
  entry: RemoteProjectEntry;
  label: string;
  hostName: string;
  isSshHost: boolean;
  online: boolean;
  loading: boolean;
  hasMore: boolean;
  complete: boolean;
  status: RemoteHostStatusDisplay;
  orderedRows: readonly RemoteSidebarSessionRow[];
  runningSessionIds: ReadonlySet<string>;
}>;

export type RemoteTaskSourceInput = Readonly<{
  identity: string;
  hostName: string;
  projectLabel: string;
  entry: RemoteProjectEntry;
  session: RemoteSidebarSessionRow;
  pinned: boolean;
  branch?: string;
  worktreeLabel?: string;
  sourceDeviceName?: string;
}>;

export type LocalProjectSourceInput = Readonly<{
  project: Project;
  sessions: readonly Session[];
  allSessions: readonly Session[];
}>;

export type LocalSessionSourceOptions = Readonly<{
  sourceDeviceName?: string | null;
  verifiedDeviceNames?: ReadonlyMap<string, string> | null;
  sourceDisplayContext?: SessionSourceDisplayContext;
}>;

export function toLocalSessionRecord(
  session: Session,
  options?: LocalSessionSourceOptions,
): UnifiedSessionRecord {
  const fields = readSessionSourceDeviceFields(session);
  const sourceDeviceName = resolveSessionListSourceDeviceLabel({
    sourceDeviceName: options?.sourceDeviceName ?? fields.sourceDeviceName,
    sourceDeviceId: fields.sourceDeviceId,
    isRemote: false,
    verifiedDeviceNames: options?.verifiedDeviceNames,
    context: options?.sourceDisplayContext,
  });
  return {
    entityKey: localSessionEntityKey(session.id),
    orderId: session.id,
    sessionId: session.id,
    directory: session.directory,
    title: session.title,
    activityAt: sessionActivityAt(session),
    createdAt: session.created ?? 0,
    metadata: session.metadata,
    ...(sourceDeviceName ? { sourceDeviceName } : {}),
    origin: { kind: 'local', session },
  };
}

export function toRemoteSessionRecord(input: {
  entry: RemoteProjectEntry;
  row: RemoteSidebarSessionRow;
  hostName: string;
  projectLabel: string;
  online: boolean;
  branch?: string;
  worktreeLabel?: string;
  identity?: string;
  orderedRows?: readonly RemoteSidebarSessionRow[];
  sourceDeviceName?: string | null;
  verifiedDeviceNames?: ReadonlyMap<string, string> | null;
  sourceDisplayContext?: SessionSourceDisplayContext;
}): UnifiedSessionRecord {
  const identity = input.identity ?? remoteSessionLocationIdentity(input.entry, input.row.directory, input.row.id);
  const fields = readSessionSourceDeviceFields(input.row);
  const isSshHost = input.entry.host?.source === 'ssh';
  const sourceDeviceName = resolveSessionListSourceDeviceLabel({
    sourceDeviceName: input.sourceDeviceName ?? fields.sourceDeviceName,
    sourceDeviceId: fields.sourceDeviceId,
    remoteHostName: input.hostName,
    isRemote: true,
    isSshHost,
    verifiedDeviceNames: input.verifiedDeviceNames,
    context: input.sourceDisplayContext,
  });
  return {
    entityKey: remoteSessionEntityKey(identity),
    orderId: identity,
    sessionId: input.row.id,
    directory: input.row.directory,
    title: input.row.title,
    activityAt: input.row.activity,
    createdAt: input.row.created ?? 0,
    metadata: input.row.metadata,
    ...(input.branch ? { branch: input.branch } : {}),
    ...(!input.branch && input.worktreeLabel ? { worktreeLabel: input.worktreeLabel } : {}),
    projectLabel: input.projectLabel,
    ...(sourceDeviceName ? { sourceDeviceName } : {}),
    origin: {
      kind: 'remote',
      entry: input.entry,
      row: input.row,
      hostName: input.hostName,
      projectLabel: input.projectLabel,
      online: input.online,
      orderedRows: input.orderedRows ?? [input.row],
    },
  };
}

/**
 * Interleaves local and remote projects in one unified list using Electron's exact
 * `SidebarProjectsList` + `projectOrder.ts` rules (`hubProjectLayout.order` + `sortProjectEntries`).
 */
export function projectUnifiedProjects(input: {
  activityAt?: (id: string) => number;
  localGroups: readonly LocalProjectSourceInput[];
  remoteProjects: readonly RemoteProjectSourceInput[];
  layoutOrder?: readonly string[];
  sortOrder?: ProjectSortOrder;
}): UnifiedProjectRecord[] {
  const combined: UnifiedProjectRecord[] = [
    ...input.localGroups.map(group => ({
      id: group.project.id,
      label: group.project.label || group.project.name,
      path: group.project.path,
      ...(group.project.addedAt !== undefined ? { addedAt: group.project.addedAt } : {}),
      ...(group.project.lastOpenedAt !== undefined ? { lastOpenedAt: group.project.lastOpenedAt } : {}),
      sessionCount: group.sessions.length,
      origin: { kind: 'local' as const, project: group.project },
    })),
    ...input.remoteProjects.map(remote => ({
      id: remote.entry.project.id,
      label: remote.label,
      path: remote.entry.project.path,
      ...(remote.entry.project.addedAt !== undefined ? { addedAt: remote.entry.project.addedAt } : {}),
      ...(remote.entry.project.lastOpenedAt !== undefined ? { lastOpenedAt: remote.entry.project.lastOpenedAt } : {}),
      sessionCount: remote.orderedRows.length,
      origin: {
        kind: 'remote' as const,
        entry: remote.entry,
        hostName: remote.hostName,
        isSshHost: remote.isSshHost,
        online: remote.online,
        loading: remote.loading,
        hasMore: remote.hasMore,
        complete: remote.complete,
        status: remote.status,
      },
    })),
  ];

  const byLayout = orderProjectsById(combined, input.layoutOrder);
  if (!input.sortOrder || input.sortOrder === 'manual') return byLayout;
  if (input.sortOrder === 'recent' && input.activityAt) {
    return sortProjectEntries(byLayout.map(p => ({ ...p, lastOpenedAt: Math.max(p.lastOpenedAt ?? 0, input.activityAt!(p.id)) })), 'recent');
  }
  return sortProjectEntries(byLayout, input.sortOrder);
}

/**
 * Merges local pinned sessions and remote pinned sessions under `__pinned__` manual order,
 * falling back to activity time desc then creation time desc.
 */
export function projectUnifiedPinned(input: {
  localPinned: readonly Session[];
  remoteTasks: readonly RemoteTaskSourceInput[];
  sessionOrder: SessionOrderSnapshot | null | undefined;
  verifiedDeviceNames?: ReadonlyMap<string, string> | null;
  sourceDisplayContext?: SessionSourceDisplayContext;
  resolveLocalSourceDeviceName?: (session: Session) => string | undefined;
}): UnifiedSessionRecord[] {
  type Orderable = {
    id: string;
    updated: number;
    created: number;
    metadata?: Row;
    record: UnifiedSessionRecord;
  };

  const items: Orderable[] = [];
  const seenRemote = new Set<string>();
  const pinnedRemotes = input.remoteTasks.filter(task => task.pinned && !task.session.archived);
  const localRawNames = input.localPinned.map(session => {
    const fields = readSessionSourceDeviceFields(session);
    return resolveVerifiedSourceDeviceName({
      sourceDeviceName: input.resolveLocalSourceDeviceName?.(session) ?? fields.sourceDeviceName,
      sourceDeviceId: fields.sourceDeviceId,
      verifiedDeviceNames: input.verifiedDeviceNames,
    });
  });
  const effectiveContext: SessionSourceDisplayContext | undefined =
    input.sourceDisplayContext === undefined
      ? undefined
      : {
          ...input.sourceDisplayContext,
          hasMultipleDevices:
            input.sourceDisplayContext.hasMultipleDevices ??
            hasMultipleSourceDevices(
              [
                ...localRawNames.map(sourceDeviceName => ({ sourceDeviceName, isRemote: false })),
                ...pinnedRemotes.map(task => ({
                  sourceDeviceName: resolveVerifiedSourceDeviceName({
                    sourceDeviceName: task.sourceDeviceName ?? task.session.sourceDeviceName,
                    remoteHostName: task.hostName,
                    isSshHost: task.entry.host?.source === 'ssh',
                    verifiedDeviceNames: input.verifiedDeviceNames,
                  }),
                  isRemote: true,
                })),
              ],
              input.sourceDisplayContext.localDeviceName,
            ),
        };

  for (let i = 0; i < input.localPinned.length; i += 1) {
    const session = input.localPinned[i]!;
    const rec = toLocalSessionRecord(session, {
      sourceDeviceName: localRawNames[i],
      verifiedDeviceNames: input.verifiedDeviceNames,
      sourceDisplayContext: effectiveContext,
    });
    items.push({
      id: rec.orderId,
      updated: rec.activityAt,
      created: rec.createdAt,
      metadata: rec.metadata,
      record: rec,
    });
  }

  for (const task of pinnedRemotes) {
    if (seenRemote.has(task.identity)) continue;
    seenRemote.add(task.identity);
    const rec = toRemoteSessionRecord({
      entry: task.entry,
      row: task.session,
      hostName: task.hostName,
      projectLabel: task.projectLabel,
      online: task.entry.online,
      branch: task.branch,
      worktreeLabel: task.worktreeLabel,
      identity: task.identity,
      sourceDeviceName: task.sourceDeviceName,
      verifiedDeviceNames: input.verifiedDeviceNames,
      sourceDisplayContext: effectiveContext,
    });
    items.push({
      id: rec.orderId,
      updated: rec.activityAt,
      created: rec.createdAt,
      metadata: rec.metadata,
      record: rec,
    });
  }

  return orderPinnedSessions(items, input.sessionOrder, item => item.updated).map(item => item.record);
}

/**
 * Merges local active task sessions and unpinned remote task sessions into one unified list,
 * matching Electron `deriveTaskBuckets({ remoteSessions })` + `orderTaskSessions`:
 * 1. Pending permission/question requests first (attention rank 0 vs 1).
 * 2. Activity timestamp descending across local and remote together.
 * 3. Persisted `__tasks__` manual order + activity-bump promotion.
 */
export function projectUnifiedActiveTasks(input: {
  localActive: readonly Session[];
  remoteTasks: readonly RemoteTaskSourceInput[];
  pendingRequestSessionIds: ReadonlySet<string>;
  sessionOrder: SessionOrderSnapshot | null | undefined;
  verifiedDeviceNames?: ReadonlyMap<string, string> | null;
  sourceDisplayContext?: SessionSourceDisplayContext;
  resolveLocalSourceDeviceName?: (session: Session) => string | undefined;
}): UnifiedSessionRecord[] {
  type Orderable = {
    id: string;
    updated: number;
    created: number;
    attention: number;
    metadata?: Row;
    record: UnifiedSessionRecord;
  };

  const combined: Orderable[] = [];
  const seenRemote = new Set<string>();
  const activeRemotes = input.remoteTasks.filter(task => !task.pinned && !task.session.archived);
  const localRawNames = input.localActive.map(session => {
    const fields = readSessionSourceDeviceFields(session);
    return resolveVerifiedSourceDeviceName({
      sourceDeviceName: input.resolveLocalSourceDeviceName?.(session) ?? fields.sourceDeviceName,
      sourceDeviceId: fields.sourceDeviceId,
      verifiedDeviceNames: input.verifiedDeviceNames,
    });
  });
  const effectiveContext: SessionSourceDisplayContext | undefined =
    input.sourceDisplayContext === undefined
      ? undefined
      : {
          ...input.sourceDisplayContext,
          hasMultipleDevices:
            input.sourceDisplayContext.hasMultipleDevices ??
            hasMultipleSourceDevices(
              [
                ...localRawNames.map(sourceDeviceName => ({ sourceDeviceName, isRemote: false })),
                ...activeRemotes.map(task => ({
                  sourceDeviceName: resolveVerifiedSourceDeviceName({
                    sourceDeviceName: task.sourceDeviceName ?? task.session.sourceDeviceName,
                    remoteHostName: task.hostName,
                    isSshHost: task.entry.host?.source === 'ssh',
                    verifiedDeviceNames: input.verifiedDeviceNames,
                  }),
                  isRemote: true,
                })),
              ],
              input.sourceDisplayContext.localDeviceName,
            ),
        };

  for (let i = 0; i < input.localActive.length; i += 1) {
    const session = input.localActive[i]!;
    const rec = toLocalSessionRecord(session, {
      sourceDeviceName: localRawNames[i],
      verifiedDeviceNames: input.verifiedDeviceNames,
      sourceDisplayContext: effectiveContext,
    });
    combined.push({
      id: rec.orderId,
      updated: rec.activityAt,
      created: rec.createdAt,
      attention: input.pendingRequestSessionIds.has(session.id) ? 0 : 1,
      metadata: rec.metadata,
      record: rec,
    });
  }

  for (const task of activeRemotes) {
    if (seenRemote.has(task.identity)) continue;
    seenRemote.add(task.identity);
    const rec = toRemoteSessionRecord({
      entry: task.entry,
      row: task.session,
      hostName: task.hostName,
      projectLabel: task.projectLabel,
      online: task.entry.online,
      branch: task.branch,
      worktreeLabel: task.worktreeLabel,
      identity: task.identity,
      sourceDeviceName: task.sourceDeviceName,
      verifiedDeviceNames: input.verifiedDeviceNames,
      sourceDisplayContext: effectiveContext,
    });
    combined.push({
      id: rec.orderId,
      updated: rec.activityAt,
      created: rec.createdAt,
      attention: 1,
      metadata: rec.metadata,
      record: rec,
    });
  }

  combined.sort((a, b) => a.attention - b.attention || b.updated - a.updated);
  return orderTaskSessions(combined, input.sessionOrder, item => item.updated).map(item => item.record);
}

function selectVisibleSlice<T>(
  items: readonly T[],
  limit: number,
  isAlwaysVisible: (item: T) => boolean,
): T[] {
  const boundary = Math.min(items.length, Math.max(0, limit));
  const visible = items.slice(0, boundary);
  for (let i = boundary; i < items.length; i++) {
    const item = items[i];
    if (item && isAlwaysVisible(item)) visible.push(item);
  }
  return visible;
}

export type LocalDirectoryPaginationCandidate = Readonly<{
  directory: string;
  hasMore: boolean;
  loading: boolean;
  oldestLoadedAt: number | null;
}>;

/**
 * Selects up to `maxDirectories` local directories to fetch the next cursor page for when
 * expanding a local project in the sidebar. Prioritizes the directory with the freshest
 * loaded tail boundary (K-way merge order) so newer unpaged sessions appear before older ones.
 */
export function selectLocalDirectoriesToPaginate(input: {
  candidates: readonly LocalDirectoryPaginationCandidate[];
  loadedSessions: readonly Session[];
  nextVisibleLimit: number;
  maxDirectories?: number;
}): string[] {
  const maxDirs = Math.max(1, input.maxDirectories ?? 2);
  const eligible = input.candidates.filter(c => c.hasMore && !c.loading);
  if (eligible.length === 0) return [];
  const needByCount = input.loadedSessions.length < input.nextVisibleLimit;
  const boundarySession =
    !needByCount && input.nextVisibleLimit > 0
      ? input.loadedSessions[input.nextVisibleLimit - 1]
      : undefined;
  const boundaryAt = boundarySession ? sessionActivityAt(boundarySession) : null;
  const needed = needByCount
    ? eligible
    : eligible.filter(c => c.oldestLoadedAt === null || (boundaryAt !== null && c.oldestLoadedAt >= boundaryAt));
  if (needed.length === 0) return [];
  const sorted = [...needed].sort((a, b) => {
    const aKnown = a.oldestLoadedAt !== null;
    const bKnown = b.oldestLoadedAt !== null;
    if (aKnown && bKnown) return b.oldestLoadedAt! - a.oldestLoadedAt!;
    if (aKnown !== bKnown) return aKnown ? -1 : 1;
    return 0;
  });
  return sorted.slice(0, maxDirs).map(c => c.directory);
}

/**
 * Pure projection from unified projects/pinned/tasks into the flat 6-kind row list
 * rendered by DesktopSidebar's single virtualized `<List>`.
 */
export function buildUnifiedSidebarRows(input: {
  view: 'projects' | 'tasks';
  pinnedLabel: string;
  searchQuery: string;
  pinned: readonly UnifiedSessionRecord[];
  activeTasks: readonly UnifiedSessionRecord[];
  projects: readonly UnifiedProjectRecord[];
  localSessionsByProjectId: ReadonlyMap<string, readonly Session[]>;
  localHasMoreByProjectId?: ReadonlyMap<string, boolean>;
  remoteSourceByProjectId: ReadonlyMap<string, RemoteProjectSourceInput>;
  collapsedProjects: ReadonlySet<string>;
  localVisibleLimits: Readonly<Record<string, number>>;
  remoteVisibleLimitFor: (projectId: string) => number;
  alwaysVisibleLocalIds: ReadonlySet<string> | null;
  activeRemoteSessionMatchKey: string | null;
  worktreeBranchForRemote: (entryKey: string, directory: string) => string;
  worktreeLabelForRemote?: (entryKey: string, directory: string) => string;
  defaultVisibleLimit?: number;
  verifiedDeviceNames?: ReadonlyMap<string, string> | null;
  sourceDisplayContext?: SessionSourceDisplayContext;
  resolveLocalSourceDeviceName?: (session: Session) => string | undefined;
}): UnifiedSidebarRow[] {
  const defaultLimit = input.defaultVisibleLimit ?? 5;
  const rows: UnifiedSidebarRow[] = [];
  const q = input.searchQuery;

  if (input.view === 'tasks') {
    if (input.pinned.length === 0 && input.activeTasks.length === 0) {
      rows.push({ kind: 'empty-state', key: 'empty-tasks', view: 'tasks' });
      return rows;
    }
    for (const item of input.pinned) {
      rows.push({
        kind: 'task-card',
        key: `pin:${item.orderId}`,
        item,
        dragScope: PINNED_SESSION_ORDER_SCOPE,
      });
    }
    for (const item of input.activeTasks) {
      rows.push({
        kind: 'task-card',
        key: `task:${item.orderId}`,
        item,
        dragScope: TASK_SESSION_ORDER_SCOPE,
      });
    }
    return rows;
  }

  if (input.pinned.length > 0) {
    rows.push({ kind: 'section-header', key: 'hdr:pinned', label: input.pinnedLabel });
    for (const item of input.pinned) {
      rows.push({
        kind: 'session-row',
        key: `pin:${item.orderId}`,
        item,
        depth: 0,
        dragScope: PINNED_SESSION_ORDER_SCOPE,
      });
    }
  }

  if (input.projects.length === 0) {
    rows.push({ kind: 'empty-state', key: 'empty-projects', view: 'projects' });
    return rows;
  }

  for (const project of input.projects) {
    rows.push({ kind: 'project-header', key: `proj:${project.id}`, project });
    if (input.collapsedProjects.has(project.id)) continue;

    if (project.origin.kind === 'local') {
      const sessions = input.localSessionsByProjectId.get(project.id) ?? [];
      const limit = input.localVisibleLimits[project.id] ?? defaultLimit;
      const visible = q
        ? sessions
        : selectVisibleSlice(
            sessions,
            limit,
            s => Boolean(input.alwaysVisibleLocalIds?.has(s.id)),
          );
      const scopeId = `project:${project.id}`;
      const localContext: SessionSourceDisplayContext | undefined =
        input.sourceDisplayContext === undefined
          ? undefined
          : {
              ...input.sourceDisplayContext,
              hasMultipleDevices:
                input.sourceDisplayContext.hasMultipleDevices ??
                hasMultipleSourceDevices(
                  [
                    ...visible.map(s => {
                      const fields = readSessionSourceDeviceFields(s);
                      return {
                        sourceDeviceName: resolveVerifiedSourceDeviceName({
                          sourceDeviceName: input.resolveLocalSourceDeviceName?.(s) ?? fields.sourceDeviceName,
                          sourceDeviceId: fields.sourceDeviceId,
                          verifiedDeviceNames: input.verifiedDeviceNames,
                        }),
                        isRemote: false,
                      };
                    }),
                    ...input.projects
                      .filter(p => p.origin.kind === 'remote')
                      .map(p => ({
                        sourceDeviceName: p.origin.kind === 'remote' ? p.origin.hostName : undefined,
                        isRemote: true,
                      })),
                  ],
                  input.sourceDisplayContext.localDeviceName,
                ),
            };
      for (const s of visible) {
        rows.push({
          kind: 'session-row',
          key: `ses:${s.id}`,
          item: toLocalSessionRecord(s, {
            sourceDeviceName: input.resolveLocalSourceDeviceName?.(s),
            verifiedDeviceNames: input.verifiedDeviceNames,
            sourceDisplayContext: localContext,
          }),
          depth: 1,
          dragScope: scopeId,
        });
      }
      const remaining = q ? 0 : sessions.length - visible.length;
      const hasMore = !q && Boolean(input.localHasMoreByProjectId?.get(project.id));
      const canShowMore = !q && (remaining > 0 || hasMore);
      const canShowFewer = !q && limit > defaultLimit && sessions.length > defaultLimit;
      if (canShowFewer) {
        rows.push({
          kind: 'project-footer',
          key: `fewer:${project.id}`,
          projectId: project.id,
          mode: 'show-fewer',
          remaining: 0,
          project,
        });
      }
      if (canShowMore) {
        rows.push({
          kind: 'project-footer',
          key: `more:${project.id}`,
          projectId: project.id,
          mode: 'show-more',
          remaining,
          project,
        });
      }
    } else {
      const remoteSource = input.remoteSourceByProjectId.get(project.id);
      if (!remoteSource) continue;
      const orderedRows = remoteSource.orderedRows;
      const target = remoteSource.entry.target;
      const limit = input.remoteVisibleLimitFor(project.id);
      const visible = q
        ? orderedRows
        : selectVisibleSlice(
            orderedRows,
            limit,
            row =>
              remoteSource.runningSessionIds.has(row.id) ||
              (input.activeRemoteSessionMatchKey !== null &&
                target !== undefined &&
                remoteSessionMatchKey(target, row.directory, row.id) === input.activeRemoteSessionMatchKey),
          );
      const scopeId = `remote-project:${project.id}`;
      const containerHostName = compactRemoteHostName(remoteSource.hostName, remoteSource.isSshHost);
      const remoteTreeContext: SessionSourceDisplayContext = {
        ...input.sourceDisplayContext,
        containerHostName,
      };
      for (const row of visible) {
        const branch = input.worktreeBranchForRemote(remoteSource.entry.key, row.directory);
        const worktreeLabel = branch ? '' : (input.worktreeLabelForRemote?.(remoteSource.entry.key, row.directory) ?? '');
        rows.push({
          kind: 'session-row',
          key: `remote-ses:${project.id}:${row.directory}\0${row.id}`,
          item: toRemoteSessionRecord({
            entry: remoteSource.entry,
            row,
            hostName: remoteSource.hostName,
            projectLabel: remoteSource.label,
            online: remoteSource.online,
            branch,
            worktreeLabel,
            orderedRows,
            verifiedDeviceNames: input.verifiedDeviceNames,
            sourceDisplayContext: remoteTreeContext,
          }),
          depth: 1,
          dragScope: scopeId,
        });
      }
      const remaining = q ? 0 : Math.max(0, orderedRows.length - visible.length);
      const canShowMore = !q && remoteSource.online && (remaining > 0 || remoteSource.hasMore);
      const canShowFewer = !q && remoteSource.online && limit > defaultLimit && orderedRows.length > defaultLimit;
      if (canShowMore || canShowFewer) {
        if (canShowFewer) {
          rows.push({
            kind: 'project-footer',
            key: `remote-fewer:${project.id}`,
            projectId: project.id,
            mode: 'show-fewer',
            remaining: 0,
            project,
          });
        }
        if (canShowMore) {
          rows.push({
            kind: 'project-footer',
            key: `remote-more:${project.id}`,
            projectId: project.id,
            mode: 'show-more',
            remaining,
            project,
          });
        }
      } else if (visible.length === 0 && (!remoteSource.online || remoteSource.loading || remoteSource.complete)) {
        rows.push({
          kind: 'project-footer',
          key: `remote-notice:${project.id}`,
          projectId: project.id,
          mode: 'notice',
          remaining: 0,
          project,
        });
      }
    }
  }

  return rows;
}

export function remoteSessionMatchKey(
  target: Readonly<{ hubId: string; hostId: string; instanceId: string; scopeGeneration?: string }>,
  directory: string,
  sessionId: string,
): string {
  return `${target.hubId}\0${target.hostId}\0${target.instanceId}\0${target.scopeGeneration ?? ''}\0${directory}\0${sessionId}`;
}

function sameUnifiedProjectRecord(a: UnifiedProjectRecord, b: UnifiedProjectRecord): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.label !== b.label ||
    a.path !== b.path ||
    a.sessionCount !== b.sessionCount ||
    a.origin.kind !== b.origin.kind
  ) {
    return false;
  }
  if (a.origin.kind === 'local' && b.origin.kind === 'local') {
    return a.origin.project === b.origin.project;
  }
  if (a.origin.kind === 'remote' && b.origin.kind === 'remote') {
    return (
      a.origin.entry === b.origin.entry &&
      a.origin.hostName === b.origin.hostName &&
      a.origin.isSshHost === b.origin.isSshHost &&
      a.origin.online === b.origin.online &&
      a.origin.loading === b.origin.loading &&
      a.origin.hasMore === b.origin.hasMore &&
      a.origin.complete === b.origin.complete &&
      a.origin.status.state === b.origin.status.state &&
      a.origin.status.tone === b.origin.status.tone &&
      a.origin.status.labelKey === b.origin.status.labelKey &&
      a.origin.status.canRetry === b.origin.status.canRetry
    );
  }
  return false;
}

function sameUnifiedSessionRecord(a: UnifiedSessionRecord, b: UnifiedSessionRecord): boolean {
  if (a === b) return true;
  if (
    a.entityKey !== b.entityKey ||
    a.orderId !== b.orderId ||
    a.title !== b.title ||
    a.activityAt !== b.activityAt ||
    a.branch !== b.branch ||
    a.worktreeLabel !== b.worktreeLabel ||
    a.projectLabel !== b.projectLabel ||
    a.sourceDeviceName !== b.sourceDeviceName ||
    a.origin.kind !== b.origin.kind
  ) {
    return false;
  }
  if (a.origin.kind === 'local' && b.origin.kind === 'local') {
    return a.origin.session === b.origin.session;
  }
  if (a.origin.kind === 'remote' && b.origin.kind === 'remote') {
    return (
      a.origin.entry === b.origin.entry &&
      a.origin.row === b.origin.row &&
      a.origin.hostName === b.origin.hostName &&
      a.origin.online === b.origin.online
    );
  }
  return false;
}

export function sameUnifiedSidebarRow(a: UnifiedSidebarRow, b: UnifiedSidebarRow): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind || a.key !== b.key) return false;
  switch (a.kind) {
    case 'section-header':
      return a.label === (b as typeof a).label;
    case 'project-header':
      return sameUnifiedProjectRecord(a.project, (b as typeof a).project);
    case 'session-row': {
      const other = b as typeof a;
      return a.depth === other.depth && a.dragScope === other.dragScope && sameUnifiedSessionRecord(a.item, other.item);
    }
    case 'task-card': {
      const other = b as typeof a;
      return a.dragScope === other.dragScope && sameUnifiedSessionRecord(a.item, other.item);
    }
    case 'project-footer': {
      const other = b as typeof a;
      return (
        a.projectId === other.projectId &&
        a.mode === other.mode &&
        a.remaining === other.remaining &&
        sameUnifiedProjectRecord(a.project, other.project)
      );
    }
    case 'empty-state':
      return a.view === (b as typeof a).view;
  }
}

/**
 * O(N) structural sharing over `UnifiedSidebarRow[]` so unchanged `<List>` cells
 * keep identical references and skip downstream re-evaluation.
 */
export function stabilizeUnifiedSidebarRows(
  prevRows: readonly UnifiedSidebarRow[],
  prevByKey: ReadonlyMap<string, UnifiedSidebarRow>,
  rawRows: UnifiedSidebarRow[],
): { rows: UnifiedSidebarRow[]; byKey: Map<string, UnifiedSidebarRow>; unchanged: boolean } {
  let allSame = rawRows.length === prevRows.length;
  const nextByKey = new Map<string, UnifiedSidebarRow>();
  for (let i = 0; i < rawRows.length; i++) {
    const candidate = rawRows[i]!;
    const prev = prevByKey.get(candidate.key);
    const chosen = prev && sameUnifiedSidebarRow(prev, candidate) ? prev : candidate;
    rawRows[i] = chosen;
    nextByKey.set(chosen.key, chosen);
    if (allSame && prevRows[i] !== chosen) allSame = false;
  }
  if (allSame) {
    return { rows: prevRows as UnifiedSidebarRow[], byKey: prevByKey as Map<string, UnifiedSidebarRow>, unchanged: true };
  }
  return { rows: rawRows, byKey: nextByKey, unchanged: false };
}

export function estimateUnifiedRowHeight(
  row: UnifiedSidebarRow,
  hasLocalBranch?: (session: Session) => boolean,
): number {
  switch (row.kind) {
    case 'section-header':
      return 22;
    case 'project-header':
      return 32;
    case 'project-footer':
      return row.mode === 'notice' ? 26 : 28;
    case 'task-card':
      return 58;
    case 'session-row':
      if (row.dragScope === PINNED_SESSION_ORDER_SCOPE) return 49;
      if (row.item.origin.kind === 'local') {
        return hasLocalBranch?.(row.item.origin.session) ? 49 : 35;
      }
      return row.item.branch || row.item.worktreeLabel ? 49 : 35;
    case 'empty-state':
      return 96;
  }
}

/**
 * Builds the `PUT /api/config/settings` patch for a mixed local + remote project reorder.
 * Preserves local `projects` relative order and updates `hubProjectLayout.order` across
 * local and remote project IDs together (matching Electron `useProjectsStore`).
 */
export function buildMixedProjectOrderSettingsPatch(input: {
  settings: Row;
  nextVisibleIds: readonly string[];
  activeProjectId: string;
  overProjectId: string;
  hubId?: string | null;
}): Record<string, unknown> {
  if (!Array.isArray(input.settings.projects)) {
    throw new Error('Invalid project catalog');
  }
  const rawProjects = list(input.settings.projects);
  const byId = new Map(rawProjects.map(entry => [text(entry.id), entry]));
  const orderedRaw: Row[] = [];
  const added = new Set<string>();
  for (const id of input.nextVisibleIds) {
    const entry = byId.get(id);
    if (entry && !added.has(id)) {
      added.add(id);
      orderedRaw.push(entry);
    }
  }
  for (const entry of rawProjects) {
    const id = text(entry.id);
    if (!added.has(id)) orderedRaw.push(entry);
  }

  const patch: Record<string, unknown> = { projects: orderedRaw };
  if (typeof input.settings.activeProjectId === 'string' && input.settings.activeProjectId) {
    patch.activeProjectId = input.settings.activeProjectId;
  }

  const rawLayout = record(input.settings.hubProjectLayout);
  const layoutHubId =
    (typeof input.hubId === 'string' && input.hubId.trim()) ||
    (typeof rawLayout.hubId === 'string' && rawLayout.hubId.trim()) ||
    '';

  if (layoutHubId) {
    const prevOrder = Array.isArray(rawLayout.order)
      ? rawLayout.order.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];
    const seen = new Set(input.nextVisibleIds);
    const nextLayoutOrder = [...input.nextVisibleIds, ...prevOrder.filter(id => !seen.has(id))];
    const prevCollapsed =
      rawLayout.collapsed && typeof rawLayout.collapsed === 'object' && !Array.isArray(rawLayout.collapsed)
        ? rawLayout.collapsed
        : {};
    patch.hubProjectLayout = {
      ...rawLayout,
      hubId: layoutHubId,
      order: nextLayoutOrder,
      collapsed: prevCollapsed,
    };
  }

  return patch;
}

export const UNIFIED_PROJECTS_DRAG_SCOPE = '__projects__';

/** `pinned`/`tasks` order by canonical `orderId`; project scopes order by bare session id. */
export type UnifiedDragScopeKind = 'projects' | 'pinned' | 'tasks' | 'project' | 'remote-project';

export function parseUnifiedDragScope(
  scopeKey: string,
): Readonly<{ kind: UnifiedDragScopeKind; projectId?: string }> | null {
  if (scopeKey === UNIFIED_PROJECTS_DRAG_SCOPE) return { kind: 'projects' };
  if (scopeKey === PINNED_SESSION_ORDER_SCOPE) return { kind: 'pinned' };
  if (scopeKey === TASK_SESSION_ORDER_SCOPE) return { kind: 'tasks' };
  if (scopeKey.startsWith('remote-project:')) return { kind: 'remote-project', projectId: scopeKey.slice('remote-project:'.length) };
  if (scopeKey.startsWith('project:')) return { kind: 'project', projectId: scopeKey.slice('project:'.length) };
  return null;
}

/** Rows (in visual order) that participate in the drag scope. */
export function unifiedRowsForDragScope(
  rows: readonly UnifiedSidebarRow[],
  scopeKey: string,
): UnifiedSidebarRow[] {
  if (scopeKey === UNIFIED_PROJECTS_DRAG_SCOPE) return rows.filter(row => row.kind === 'project-header');
  return rows.filter(
    row => (row.kind === 'session-row' || row.kind === 'task-card') && row.dragScope === scopeKey,
  );
}

/**
 * Persistent identity a row contributes to its scope's order:
 * projects -> project id, pinned/tasks -> `orderId` (Hub-scoped for remote), project scopes -> bare session id.
 */
export function unifiedDragRowIdentity(row: UnifiedSidebarRow, scopeKey: string): string | null {
  const scope = parseUnifiedDragScope(scopeKey);
  if (!scope) return null;
  if (scope.kind === 'projects') return row.kind === 'project-header' ? row.project.id : null;
  if (row.kind !== 'session-row' && row.kind !== 'task-card') return null;
  return scope.kind === 'pinned' || scope.kind === 'tasks' ? row.item.orderId : row.item.sessionId;
}

/** Translates drag row keys into scope identities by looking rows up in the current `UnifiedSidebarRow` list. */
export function resolveUnifiedDragCommit(
  rows: readonly UnifiedSidebarRow[],
  scopeKey: string,
  activeKey: string,
  overKey: string,
  visibleKeys: readonly string[],
): Readonly<{ activeId: string; overId: string; visibleIds: string[] }> | null {
  const byKey = new Map<string, UnifiedSidebarRow>();
  for (const row of unifiedRowsForDragScope(rows, scopeKey)) byKey.set(row.key, row);
  const identity = (key: string) => {
    const row = byKey.get(key);
    return row ? unifiedDragRowIdentity(row, scopeKey) : null;
  };
  const activeId = identity(activeKey);
  const overId = identity(overKey);
  if (!activeId || !overId) return null;
  const visibleIds = visibleKeys.map(identity).filter((id): id is string => id !== null);
  return { activeId, overId, visibleIds };
}

/** Orderable shape consumed by `buildSessionReorderMutation` for `__pinned__` / `__tasks__` commits. */
export function unifiedOrderableItems(
  items: readonly UnifiedSessionRecord[],
): Array<{ id: string; updated: number }> {
  return items.map(item => ({ id: item.orderId, updated: item.activityAt }));
}
