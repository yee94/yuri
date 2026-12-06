import { batch, cleanup, colorScheme, computed, effect, host, lifecycle, List, Overlay, PanResponder, platform, reduceMotion, safeArea, Scroll, signal, Storage, Text, token, untracked, View, windowSize, type JSX, type ScrollRef, type ScrollEvent, type ViewRef, type GestureResponderEvent } from 'nsh';
import { AlertDialog, Button, Input } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { NavPage } from './navigation-page';
import { Haptics } from 'nsh/mobile';
import { NativeSheet as Sheet } from './native-sheet';
import { Icon } from './Icon';
import { NativeToast, type ToastMessage } from './error-notice';
import { androidFlatSurface } from './glass-surface';
import { navigationIconActionClass } from './navigation-actions';
import { t } from './i18n';
import { activeFrom, createSessionStatusEventFence, eventBusy, eventSessionID, list, messagesFrom, nameOf, projectsFrom, record, runtimeEventFrom, sessionWorkLifecycleEvent, text, unwrap, type ChatTarget, type Project, type Session } from './model';
import { runtimeScopeFrom, sameRuntimeScope } from './runtime-scope';
import { query, sessionPath } from './runtime';
import { app, captureHostRequest, createSession, epoch, invalidateSessionHistoryValidation, sessionWork } from './state';
import { createPageOperations } from './page-operations';
import { createReadSWR } from './read-swr';
import { createProjectsDeletes } from './projects-delete';
import { projectsAttention } from './projects-attention';
import { readProjectsBlocking } from './projects-attention-blocking';
import { ProjectsSessionIndicator } from './projects-attention-indicator';
import { resolveMobileSessionIndicator } from '../ui/src/mobile/projects/mobileSessionIndicator';
import { formatSessionChangeCounts, readSessionChangeSummary } from '../ui/src/lib/sessionChangeSummary';
import { formatRelativeShort as relative } from '../ui/src/lib/time-format-core';
import { readRemoteTaskRunStartedAt } from '../ui/src/lib/remote-projects/summaries';
import { createProjectsOrderGesture, type ProjectsOrderGeometry, type ProjectsOrderGesturePhase } from './projects-order-gesture';
import { createProjectsSessionDrag, type ProjectsSessionGeometry, type ProjectsSessionDragProjection, type ProjectsOrderScroll } from './projects-order-touch';
import { configuredProjectIcon, projectArchiveRailColors, projectHomeControl, projectHomeDivider, projectHomeDensityGeometry, projectHomeGeometry as geometry, projectHomeSurface } from './projects-presentation';
import { NativeProjectIcon } from './projects-icon';
import { nativeAppearance, nativeChatTextStyle, nativeDensity } from './appearance';
import { createOuterHeaderCollapse, OuterHeader, OuterHeaderAction, OuterHeaderAddMenu, outerHeaderOverlap } from './outer-header';
import { outerHeaderContentTop } from './outer-header-core';
import { nativeProjectHomeSummaries } from './projects-summary';
import { NativeWorktreeFields } from './projects-worktree-fields';
import { buildProjectMenuItems, buildSessionMenuItems, type MobileMenuItem } from '../ui/src/mobile/sessionMenuModel';
import { createWorktreeForm, requestWorktree } from './projects-worktree-form';
import { createSessionOwnershipIndex } from '../ui/src/components/session/sidebar/sessionOwnership';
import { getWorkspacePaths } from '../ui/src/lib/workspacePaths';
import { formatSessionCheckoutWorktree, formatWorktreeFooterLabel, indexSessionCheckouts, readSessionWorktreeMetadata, type SessionCheckout } from '../ui/src/lib/worktrees/sessionWorktreeMetadata';
import { createSettingsArchiveRestore } from './settings-protocol';
import { ProjectsTaskCard, type TaskRailAction } from './projects-task-card';
import { ProjectsRowMenu, ProjectsTasksEmpty, rowMenuContentHeight, type ProjectsRowMenuItem } from './projects-task-presentation';
import { createRemoteProjectsList, RemoteProjectCard, type RemoteList, type RemoteProjectNavigation } from './projects-remote-list';

export interface ProjectsNavigation {
  active?: boolean;
  onOpenChat: (target: ChatTarget) => void;
  onOpenProject: (project: Project) => void;
  onOpenFiles: (directory: string, project?: Project) => void;
  onOpenChanges: (directory: string, project?: Project) => void;
  onAddProject: () => void;
  onEditProject: (project: Project) => void;
  onNewSession?: (project?: Project) => void;
  onScanQr?: () => void;
  onSwitchInstance?: (id?: string) => void;
  onRemoteDesktop?: () => void;
  onOpenSearch?: () => void;
  leadingActions?: () => JSX.Element;
  onNewWorktree?: (project: Project) => void;
  onWorktreeCreated?: (project: Project, directory: string) => void;
  onOpenArchivedSessions?: () => void;
  activeProjectId?: string;
  instanceOptions?: Array<{ id: string; label: string; active: boolean; disabled: boolean }>;
}
export type ProjectsHomeProps = ProjectsNavigation & Partial<RemoteProjectNavigation> & { topInset?: number; bottomInset?: number };
export type ProjectDetailProps = Omit<ProjectsNavigation, 'onOpenProject' | 'onAddProject'> & { project: Project; initialCreateWorktree?: boolean; sheet?: boolean; onSheetClose?: () => void; onPendingChange?: (pending: boolean) => void; onOrderGesture?: (phase: ProjectsOrderGesturePhase) => void };
type ProjectSession = Session & { pinned: boolean; archived: boolean; archivedAt?: number; settledAt?: number; activity?: number; created?: number; changes?: string };
type OrderSnapshot = { revision: number; sessionOrderByScope: Record<string, string[]>; sessionOrderActivityByScope: Record<string, Record<string, number>> };
type Page = { sessions: ProjectSession[]; cursor: string | null };
type Bucket = { sessions: ProjectSession[]; cursor: string | null; loaded: boolean; hasMore: boolean; indexed?: ReadonlyMap<string, number | undefined>; indexedRunStarts?: ReadonlyMap<string, number> };
type Worktree = { path: string; name: string; branch: string };
type WorktreeOrder = { projectDirectory: string; revision: number; orderedPaths: string[] };
const treeOrderRoute = '/api/yuri/message-queue/worktrees/order';
const worktreeArchiveJournals = new Map<string, Map<string, ProjectSession[]>>();
const ARCHIVE_UNDO_MS = 5_000;
const worktreeRemovalFlights = new Set<string>();
let deletionJournal: { key: string; controller: ReturnType<typeof createProjectsDeletes<ProjectSession>> } | undefined;
function projectsDeleteJournal() {
  const captured = epoch(), hostID = app.connection()?.id, key = JSON.stringify([captured, hostID]);
  if (deletionJournal?.key === key) return deletionJournal.controller;
  deletionJournal?.controller.cancelStale();
  const request = captureHostRequest();
  const controller = createProjectsDeletes<ProjectSession>({
    current: () => captured === epoch() && app.connection()?.id === hostID && !!hostID,
    async remove(row) {
      try {
        const result = unwrap(await request(`/api/session/${encodeURIComponent(row.id)}?${query(row.directory)}`, 'DELETE'));
        if (result !== true) throw new Error(t('sessions.sidebar.session.delete.error'));
      } catch (failure) { if (record(failure).status !== 404) throw failure; }
    },
    committed(rows) { const ids = new Set(rows.map(row => row.id)); app.sessions.set(app.sessions().filter(row => !ids.has(row.id))); },
  });
  deletionJournal = { key, controller }; return controller;
}
function archiveJournal() {
  const connectionID = app.connection()?.id;
  if (!connectionID) throw new Error('Worktree deletion requires a selected connection');
  let journal = worktreeArchiveJournals.get(connectionID);
  if (!journal) { journal = new Map(); worktreeArchiveJournals.set(connectionID, journal); }
  return journal;
}
const normalizePath = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
function treeOrderFrom(value: unknown, directory: string): WorktreeOrder {
  const row = record(value);
  if (row.projectDirectory !== directory || !Number.isSafeInteger(row.revision) || Number(row.revision) < 0 || !Array.isArray(row.orderedPaths) || !row.orderedPaths.every(path => typeof path === 'string')) throw new Error('Invalid worktree order');
  return row as WorktreeOrder;
}
const quiet = 'min-h-11 px-3 py-2 rounded-xl active:bg-accent items-center justify-center';
const action = `${quiet} bg-secondary`;
const field = 'min-h-12 rounded-xl bg-secondary px-3 py-3 text-foreground android:placeholder:text-foreground/70';
const shell = 'rounded-3xl border border-border bg-card p-3 gap-2';
const homeGeometry = computed(() => projectHomeDensityGeometry(nativeAppearance.current()?.padding, platform.os));
const addMenuSymbols = {
  'chat-new': 'bubble.left.and.bubble.right',
  folder: 'folder',
  'scan-2': 'qrcode.viewfinder',
  server: 'server.rack',
  computer: 'desktopcomputer',
} as const;
const homeGroupStyle = () => ({ borderWidth: 1, borderColor: projectHomeDivider(token('foreground'), colorScheme() === 'dark'), borderRadius: homeGeometry().groupRadius });
const sessionCount = (count: number) => count === 1 ? t('mobile.sessions.project.sessionsSingle') : t('mobile.sessions.project.sessionsPlural', { count });

function sessionFrom(value: unknown, directory = ''): ProjectSession {
  const row = record(value), time = record(row.time);
  const path = text(record(row.location).directory) || text(row.directory) || directory;
  if (!text(row.id) || !path) throw new Error('Invalid session identity');
  return { id: text(row.id), title: text(row.title), directory: path, updated: Number(time.updated) || Number(time.created) || 0,
    parentID: text(row.parentID) || undefined, pinned: !!time.pinned, archived: Number(time.archived) > 0,
    ...(text(row.projectID) ? { projectID: text(row.projectID) } : {}),
    ...(row.metadata ? { metadata: record(row.metadata) } : {}),
    ...(Number(time.archived) > 0 ? { archivedAt: Number(time.archived) } : {}),
    ...(typeof time.settled === 'number' && Number.isFinite(time.settled) && time.settled > 0 ? { settledAt: time.settled } : {}),
    created: Number(time.created) || 0, changes: formatSessionChangeCounts(readSessionChangeSummary(row)) ?? undefined,
    activity: Number(record(record(record(row.metadata).yuri).titleRefresh).activityUpdatedAt) || Number(time.updated) || Number(time.created) || 0 };
}
function orderSnapshot(payload: unknown): OrderSnapshot {
  const value = record(payload), orders = record(value.sessionOrderByScope), activity = record(value.sessionOrderActivityByScope);
  if (!Number.isSafeInteger(value.revision) || Number(value.revision) < 0 || !value.sessionOrderByScope || !value.sessionOrderActivityByScope
    || typeof value.sessionOrderByScope !== 'object' || typeof value.sessionOrderActivityByScope !== 'object'
    || Array.isArray(value.sessionOrderByScope) || Array.isArray(value.sessionOrderActivityByScope)
    || !Object.values(orders).every(ids => Array.isArray(ids) && ids.every(id => typeof id === 'string'))
    || !Object.values(activity).every(entries => entries && typeof entries === 'object' && !Array.isArray(entries) && Object.values(entries).every(time => typeof time === 'number' && Number.isFinite(time)))) throw new Error('Invalid session order snapshot');
  return value as OrderSnapshot;
}
/** Native equivalent of Web's effective drag order: only newer activity promotes saved members. */
export function orderedProjectSessions(rows: ProjectSession[], scope: string, snapshot: OrderSnapshot | null, pinned: string[]): ProjectSession[] {
  const saved = snapshot?.sessionOrderByScope[scope], baseline = snapshot?.sessionOrderActivityByScope[scope];
  const activity = (row: ProjectSession) => row.activity ?? row.updated;
  const natural = [...rows].sort((a, b) => scope === '__pinned__' ? (b.created ?? 0) - (a.created ?? 0) : Number(pinned.includes(b.id)) - Number(pinned.includes(a.id)) || activity(b) - activity(a));
  if (!saved?.length) return natural;
  const ranks = new Map(saved.map((id, rank) => [id, rank]));
  const base = [...natural].sort((a, b) => (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity));
  if (scope === '__pinned__' || !baseline) return base;
  const bumped = (row: ProjectSession) => baseline[row.id] === undefined ? !ranks.has(row.id) : activity(row) > baseline[row.id]!;
  return [...base.filter(bumped).sort((a, b) => activity(b) - activity(a)), ...base.filter(row => !bumped(row))];
}
function visibleSession(value: unknown) {
  const row = record(value), yuri = record(record(row.metadata).yuri);
  if (text(row.parentID) || text(row.title) === 'smartfetch-secondary' || /^\[(Scheduled|Assistant|yuri-llm)\]/.test(text(row.title))) return false;
  return record(yuri.assigned).from === 'contact' || ![record(yuri.assistant).assistantID, record(yuri.scheduledTask).taskID, record(yuri.smallModel).purpose, record(yuri.llm).purpose].some(value => !!text(value));
}
export function projectsSessionPage(payload: unknown, directory = ''): Page {
  const value = record(payload);
  if (!Array.isArray(value.data)) throw new Error('Invalid session page');
  return { sessions: value.data.filter(visibleSession).map(row => sessionFrom(row, directory)), cursor: text(record(value.cursor).next) || null };
}
export function projectPathHint(path: string) {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/').filter(Boolean);
  return parts.length <= 1 ? normalized : parts.length === 2 ? parts[0]! : parts.slice(-3, -1).join('/');
}
function merge(previous: ProjectSession[], next: ProjectSession[]) {
  const rows = new Map(previous.map(row => [row.id, row]));
  next.forEach(row => rows.set(row.id, row));
  return [...rows.values()].sort((a, b) => b.updated - a.updated);
}
/** A non-authoritative directory read refreshes the rows it returns, but never changes membership. */
function refreshRows(previous: ProjectSession[], next: ProjectSession[]) {
  const latest = new Map(next.map(row => [row.id, row]));
  let changed = false;
  const rows = previous.map(row => {
    const value = latest.get(row.id);
    if (!value || value.updated < row.updated || (value.updated === row.updated && value.title === row.title)) return row;
    changed = true;
    return value;
  });
  return changed ? rows : previous;
}

/** Page-owned authority: neither the twenty-row index nor failed reads mean a complete directory. */
export function createProjectsController(active: () => boolean = () => true, trackTasks = false) {
  const operations = createPageOperations(active);
  const swr = createReadSWR(epoch);
  const buckets = signal<Record<string, Bucket>>({}), pins = signal<string[]>([]), legacyRunning = signal<string[]>([]);
  const indexedCheckouts = signal<ReadonlyMap<string, SessionCheckout>>(new Map());
  const running = computed(() => {
    const work = sessionWork();
    return work.authoritative ? [...work.executing] : legacyRunning();
  });
  const taskRunObservedAt = signal<ReadonlyMap<string, number>>(new Map());
  if (trackTasks) effect(() => {
    const live = new Set([...running(), ...sessionWork().running]);
    untracked(() => {
      const previous = taskRunObservedAt();
      if (previous.size === live.size && [...live].every(id => previous.has(id))) return;
      const now = Date.now();
      taskRunObservedAt.set(new Map([...live].map(id => [id, previous.get(id) ?? now])));
    });
  });
  const indexReady = signal(false);
  const taskSettleSupported = signal(true);
  const taskSettlements = signal<ReadonlyMap<string, { settled: boolean; acknowledged: boolean }>>(new Map());
  const visibleCounts = signal<Record<string, number>>({});
  const visibleCount = (directory: string) => visibleCounts()[directory] ?? 3;
  const setVisibleCount = (key: string, count: number) => {
    if (current()) visibleCounts.set({ ...visibleCounts(), [key]: count });
  };
  function showFewer(directory: string) {
    setVisibleCount(directory, 3);
  }
  function showMore(directory: string) {
    if (!current() || pending().includes(directory)) return;
    const next = visibleCount(directory) + 7;
    setVisibleCount(directory, next);
    const bucket = buckets()[directory];
    if ((byDirectory().get(directory)?.length ?? 0) < next && (!bucket || bucket.hasMore)) void loadDirectory(directory);
  }
  const worktrees = signal<Record<string, Worktree[]>>({}), error = signal(''), loading = signal(false), pending = signal<string[]>([]);
  const branches = signal<string[]>([]);
  const taskGit = signal(new Map<string, { isGitRepository: boolean; branch: string | null }>());
  const taskGitFlights = new Map<string, Promise<void>>();
  const treeOrders = signal<Record<string, WorktreeOrder>>({}), dirty = signal<Record<string, boolean>>({});
  const remoteDeletes = signal<Array<{ project: Project; tree: Worktree }>>([]);
  const order = signal<OrderSnapshot | null>(null), undoRows = signal<ProjectSession[]>([]);
  const archiveUndoDeadline = signal(0);
  let archiveUndoTimer: ReturnType<typeof setTimeout> | undefined;
  function dismissArchiveUndo() {
    clearTimeout(archiveUndoTimer);
    batch(() => { archiveUndoDeadline.set(0); undoRows.set([]); });
  }
  const notice = signal('');
  const archiveFailures = signal<ProjectSession[]>([]);
  const archiveOperations = new Map<string, ProjectSession[]>();
  const searchResults = signal<ProjectSession[]>([]), searchMore = signal(false), searching = signal(false);
  const deletes = projectsDeleteJournal();
  const deleteBatches = signal(deletes.batches()), deletedIDs = signal(deletes.hiddenIDs());
  const publishDeletes = () => { deleteBatches.set(deletes.batches()); deletedIDs.set(deletes.hiddenIDs()); };
  const stopDeletes = deletes.observe(publishDeletes);
  const attentionKey = () => JSON.stringify([epoch(), app.connection()?.id]);
  const attention = signal(projectsAttention.snapshot(attentionKey()));
  let observedAttentionKey: string | undefined, stopAttention: (() => void) | undefined;
  let displayRevision = app.hostDisplayRevision();
  let acceptLegacyStatus = createSessionStatusEventFence();
  let alive = true, searchRevision = 0, searchCursor: string | null = null, searchTerm = '';
  let activityRevision = 0, catalogRevision = 0, taskWriteRevision = 0;
  // The fallback follows the event-driven authority while it lasts. Otherwise a foreground resume or reconnect
  // would show the page's first active snapshot again, and runs finished since then would read as running.
  effect(() => {
    const work = sessionWork();
    if (!work.authoritative) return;
    untracked(() => {
      const previous = legacyRunning();
      if (previous.length === work.executing.size && previous.every(id => work.executing.has(id))) return;
      activityRevision++;
      legacyRunning.set([...work.executing]);
    });
  });
  effect(() => {
    app.runtimeScope(); operations.operation(); lifecycle();
    const key = attentionKey(), displayed = app.hostDisplayRevision();
    untracked(() => {
      if (displayed !== displayRevision) {
        displayRevision = displayed;
        legacyRunning.set([]);
      }
      if (!alive || !operations.displayCurrent() || key === observedAttentionKey) return;
      if (observedAttentionKey !== undefined) acceptLegacyStatus = createSessionStatusEventFence();
      stopAttention?.();
      observedAttentionKey = key;
      stopAttention = projectsAttention.observe(key, () => attention.set(projectsAttention.snapshot(key)));
      attention.set(projectsAttention.snapshot(key));
    });
  });
  const flights = new Map<string, Promise<void>>();
  const treeOrderFlights = new Map<string, Promise<WorktreeOrder>>(), treeCatalogRevisions = new Map<string, number>();
  const current = () => alive && operations.current();
  const scope = () => { const lane = operations.capture(); return () => alive && lane.current(); };
  operations.onRetire(() => {
    searchRevision++; swr.suspend(); flights.clear(); treeOrderFlights.clear(); taskGitFlights.clear();
    dismissArchiveUndo();
    loading.set(false); searching.set(false); pending.set([]);
  });
  const fail = (failure: unknown) => { if (current()) error.set(failure instanceof Error ? failure.message : String(failure)); };
  const sessions = computed(() => {
    const seed = app.sessions().filter(row => !buckets()[row.directory]?.loaded).map(row => ({ ...row, pinned: pins().includes(row.id), archived: false }));
    const retained = deleteBatches().flatMap(batch => batch.rows);
    return merge(retained, merge(seed, Object.values(buckets()).flatMap(bucket => bucket.sessions))).filter(row => !row.archived && !row.parentID && !deletedIDs().has(row.id));
  });
  const byDirectory = computed(() => {
    const index = new Map<string, ProjectSession[]>();
    for (const row of sessions()) { const bucket = index.get(row.directory) ?? []; bucket.push(row); index.set(row.directory, bucket); }
    for (const [directory, rows] of index) index.set(directory, orderedProjectSessions(rows, directory, order(), pins()));
    return index;
  });
  const projectRegistry = computed(() => app.projects().map(project => ({ id: project.id, normalizedPath: project.path, paths: project.paths })));
  const projectTrees = computed(() => {
    const registry = projectRegistry(), localTrees = worktrees();
    const registryByRoot = new Map(registry.map(project => [normalizePath(project.normalizedPath), project.id]));
    const known = new Map(registry.map(project => [project.id, [...(localTrees[project.normalizedPath] ?? [])]]));
    const linked = new Map<string, { projectID: string; tree: Worktree } | null>();
    for (const row of sessions()) {
      const meta = readSessionWorktreeMetadata(row);
      if (!meta || normalizePath(row.directory) !== normalizePath(meta.path)) continue;
      const projectID = meta.projectId && known.has(meta.projectId) ? meta.projectId : registryByRoot.get(meta.projectDirectory);
      if (!projectID) continue;
      const prior = linked.get(meta.path);
      if (prior === null || (prior && prior.projectID !== projectID)) linked.set(meta.path, null);
      else if (!prior) linked.set(meta.path, { projectID, tree: { path: meta.path, name: meta.name ?? nameOf(meta.path), branch: meta.branch ?? '' } });
    }
    for (const link of linked.values()) if (link) known.get(link.projectID)?.push(link.tree);
    const byRoot = new Map<string, Worktree[]>();
    for (const project of registry) {
      byRoot.set(project.normalizedPath, [...(byRoot.get(project.normalizedPath) ?? []), ...(known.get(project.id) ?? [])]);
    }
    return byRoot;
  });
  const baseOwnership = computed(() => createSessionOwnershipIndex(sessions(), projectRegistry(), projectTrees(), false));
  const canonicalRoots = signal<ReadonlyMap<string, string>>(new Map());
  const unresolvedKey = computed(() => baseOwnership().unresolvedOpenCodeProjectIds.join('\n'));
  effect(() => {
    const key = trackTasks ? unresolvedKey() : '';
    const lane = operations.operation();
    if (!key || !lane?.current()) return;
    untracked(() => { void lane.request('/api/project').then(value => {
      if (!lane.current() || !Array.isArray(unwrap(value))) return;
      canonicalRoots.set(new Map(list(unwrap(value)).flatMap(project => {
        const id = text(project.id), root = normalizePath(text(project.canonical));
        return id && root ? [[id, root] as const] : [];
      })));
    }).catch(fail); });
  });
  const projectOwnership = computed(() => baseOwnership().unresolvedOpenCodeProjectIds.some(id => canonicalRoots().has(id))
    ? createSessionOwnershipIndex(sessions(), projectRegistry(), projectTrees(), false, [], canonicalRoots())
    : baseOwnership());
  const worktreesByDirectory = computed(() => new Map([...projectTrees().values()].flat().map(tree => [normalizePath(tree.path), tree])));
  const checkoutFor = (directory: string) => indexedCheckouts().get(normalizePath(directory));
  function branchLabel(row: ProjectSession) {
    const checkout = checkoutFor(row.directory);
    if (checkout) return formatSessionCheckoutWorktree(checkout);
    const explicit = sessionBranchLabel(row);
    const linked = worktreesByDirectory().get(normalizePath(row.directory));
    return explicit ?? (linked ? formatWorktreeFooterLabel({ ...linked, label: linked.branch || linked.name }) : null);
  }
  const taskProjectGit = (directory: string) => taskGit().get(normalizePath(directory));
  async function loadTaskProjectGit(directory: string) {
    const key = normalizePath(directory);
    if (!trackTasks || !key || !current()) return;
    const existing = taskGitFlights.get(key);
    if (existing) return existing;
    const lane = operations.capture();
    const flight = (async () => {
      try {
        const result = record(await lane.request(`/api/git/status?${query(directory)}&mode=light`));
        if (!lane.current()) return;
        const isGitRepository = result.isGitRepository !== false;
        if (isGitRepository && result.current !== null && typeof result.current !== 'string') return;
        const branch = isGitRepository ? text(result.current).trim() || null : null;
        const previous = taskGit().get(key);
        if (previous?.branch === branch && previous.isGitRepository === isGitRepository) return;
        const next = new Map(taskGit());
        next.delete(key);
        next.set(key, { isGitRepository, branch });
        if (next.size > 100) next.delete(next.keys().next().value!);
        taskGit.set(next);
      } catch {
        // This optional label keeps its last confirmed value on a failed read.
      }
    })();
    taskGitFlights.set(key, flight);
    try { await flight; } finally { if (taskGitFlights.get(key) === flight) taskGitFlights.delete(key); }
  }
  async function loadOrder() {
    const request = operations.capture().request;
    const valid = scope(), value = orderSnapshot(await request('/api/session-folders/order'));
    if (valid() && (!order() || value.revision >= order()!.revision)) order.set(value);
  }
  async function reorder(scopeKey: string, activeID: string, overID: string, visibleIDs?: readonly string[], projectID?: string) {
    const request = operations.capture().request;
    if (!current() || pending().includes(`order:${scopeKey}`) || activeID === overID) return;
    const valid = scope(); error.set(''); pending.set([...pending(), `order:${scopeKey}`]);
    try {
      // Read the shared Host rank before writing so unloaded/hidden ranks are retained.
      await loadOrder(); if (!valid()) return;
      const rows = projectID
        ? orderedProjectSessions(projectOwnership().sessionsByProject.get(projectID) ?? [], scopeKey, order(), pins())
        : scopeKey === '__pinned__' ? orderedProjectSessions(sessions().filter(row => pins().includes(row.id)), scopeKey, order(), pins()) : byDirectory().get(scopeKey) ?? [];
      const visible = visibleIDs ? new Set(visibleIDs) : undefined;
      const known = new Set(rows.map(row => row.id));
      if (visibleIDs && visible && (visible.size !== visibleIDs.length || visibleIDs.some(id => !known.has(id)))) return;
      const ids = rows.filter(row => !visible || visible.has(row.id)).map(row => row.id), from = ids.indexOf(activeID), to = ids.indexOf(overID);
      if (from < 0 || to < 0) return;
      ids.splice(from, 1); ids.splice(to, 0, activeID);
      const visibleOrder = new Set(ids);
      const hidden = (order()?.sessionOrderByScope[scopeKey] ?? []).filter(id => !visibleOrder.has(id));
      const activity = scopeKey === '__pinned__' ? {} : Object.fromEntries(rows.map(row => [row.id, row.activity ?? row.updated]));
      const result = orderSnapshot(await request('/api/session-folders/order', 'POST', { scopeKey, order: [...ids, ...hidden], activity, onlyIfAbsent: false }));
      if (valid() && (!order() || result.revision >= order()!.revision)) order.set(result);
    } catch (failure) { if (valid()) fail(failure); }
    finally { if (valid()) pending.set(pending().filter(key => key !== `order:${scopeKey}`)); }
  }
  function removeRows(ids: Set<string>) {
    catalogRevision++;
    const next = { ...buckets() };
    for (const [path, bucket] of Object.entries(next)) next[path] = { ...bucket, sessions: bucket.sessions.filter(item => !ids.has(item.id)) };
    buckets.set(next); pins.set(pins().filter(id => !ids.has(id)));
    app.sessions.set(app.sessions().filter(item => !ids.has(item.id)));
    searchResults.set(searchResults().filter(item => !ids.has(item.id)));
  }
  async function collectSessionTrees(seeds: ProjectSession[]) {
    const request = operations.capture().request;
    const valid = scope(), rows = [...seeds], positions = new Map(rows.map((row, index) => [row.id, index]));
    // A bounded index cannot enumerate descendants. Walk official parent-filtered pages first.
    for (let index = 0; index < rows.length; index++) {
      const parent = rows[index]!; let cursor: string | null = null;
      const cursors = new Set<string>();
      do {
        const result = record(await request(`/api/session?parentID=${encodeURIComponent(parent.id)}&limit=50&order=desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`));
        if (!valid()) return null;
        if (!Array.isArray(result.data)) throw new Error('Invalid child session page');
        for (const value of result.data) {
          const child = sessionFrom(value, parent.directory);
          if (child.parentID !== parent.id) throw new Error('Invalid child session parent');
          const position = positions.get(child.id);
          if (position === undefined) { positions.set(child.id, rows.length); rows.push(child); }
          else {
            if (rows[position]?.parentID !== child.parentID) throw new Error('Invalid cyclic session tree');
            rows[position] = child;
          }
        }
        cursor = text(record(result.cursor).next) || null;
        if (cursor && cursors.has(cursor)) throw new Error('Child session cursor did not advance');
        if (cursor) cursors.add(cursor);
      } while (cursor);
    }
    return rows;
  }
  async function scheduleDelete(root: ProjectSession) {
    if (!current() || pending().includes(root.id) || deletedIDs().has(root.id)) return;
    const valid = scope(); error.set(''); pending.set([...pending(), root.id]);
    try {
      const rows = await collectSessionTrees([root]);
      if (!rows || !valid()) return;
      // Keep the actual records/ranks/pins intact until commit; a mask makes Undo lossless.
      catalogRevision++;
      deletes.schedule(rows);
    } catch (failure) { if (valid()) fail(failure); }
    finally { if (valid()) pending.set(pending().filter(id => id !== root.id)); }
  }
  function markViewed(id: string) { if (current()) projectsAttention.markSessionViewed(attentionKey(), id); }
  function markUnread(id: string) { if (current()) projectsAttention.markSessionUnread(attentionKey(), id); }
  function undoDelete(id: string) {
    if (!current()) return false;
    const rows = deletes.batches().find(batch => batch.id === id)?.rows;
    if (!rows || !deletes.undo(id)) return false;
    catalogRevision++;
    const next = { ...buckets() };
    for (const row of rows) {
      const bucket = next[row.directory];
      next[row.directory] = { ...bucket, sessions: merge([row], bucket?.sessions ?? []), cursor: bucket?.cursor ?? null, loaded: bucket?.loaded ?? false, hasMore: bucket?.hasMore ?? true };
    }
    buckets.set(next); return true;
  }
  async function archiveRows(rows: ProjectSession[], onArchived?: (row: ProjectSession) => void) {
    const request = operations.capture().request;
    const valid = scope(), archived: ProjectSession[] = [], failures: unknown[] = [];
    catalogRevision++;
    for (const row of [...rows].reverse()) {
      if (!valid()) return;
      if (row.archived) continue;
      try {
        const result = record(await request(`/api/yuri/sessions/${encodeURIComponent(row.id)}/archive`, 'PUT', { archivedAt: Date.now(), directory: row.directory }));
        if (record(result.session).id !== row.id) throw new Error('Invalid archive response');
        const confirmed = sessionFrom(result.session, row.directory);
        if (!confirmed.archived || normalizePath(confirmed.directory) !== normalizePath(row.directory)) throw new Error('Session archive was not confirmed');
        if (valid()) { archived.push(row); removeRows(new Set([row.id])); onArchived?.(row); }
      } catch (failure) { failures.push(failure); }
    }
    if (!valid()) return;
    if (archived.length) {
      const now = Date.now();
      const prior = archiveUndoDeadline() > now ? undoRows() : [];
      clearTimeout(archiveUndoTimer);
      batch(() => { undoRows.set(merge(prior, archived)); archiveUndoDeadline.set(now + ARCHIVE_UNDO_MS); });
      archiveUndoTimer = setTimeout(dismissArchiveUndo, ARCHIVE_UNDO_MS);
    }
    if (failures.length) fail(failures[0]);
    return failures.length === 0;
  }
  async function archiveTree(root: ProjectSession) {
    if (!current() || pending().includes(root.id)) return;
    const valid = scope(); error.set(''); pending.set([...pending(), root.id]);
    try {
      const rows = await collectSessionTrees(archiveOperations.get(root.id) ?? [root]);
      if (!rows || !valid()) return;
      archiveOperations.set(root.id, rows);
      const ok = await archiveRows(rows, archived => { const position = rows.findIndex(row => row.id === archived.id); rows[position] = { ...archived, archived: true }; });
      if (!valid()) return;
      archiveFailures.set(ok ? archiveFailures().filter(row => row.id !== root.id) : [...archiveFailures().filter(row => row.id !== root.id), root]);
      if (ok) archiveOperations.delete(root.id);
      return ok;
    } catch (failure) { if (valid()) fail(failure); }
    finally { if (valid()) pending.set(pending().filter(id => id !== root.id)); }
  }
  async function undoArchive() {
    if (!current() || pending().includes('undo-archive') || Date.now() >= archiveUndoDeadline()) return;
    const request = operations.capture().request;
    const valid = scope(); error.set(''); pending.set([...pending(), 'undo-archive']);
    const byID = new Map(undoRows().map(row => [row.id, row]));
    const unresolved = new Set(byID.keys());
    try {
      // Parents first; each restored entity commits independently and failures remain retryable.
      const depth = (row: ProjectSession) => { let count = 0, parent = row.parentID; const seen = new Set<string>(); while (parent && byID.has(parent) && !seen.has(parent)) { seen.add(parent); count++; parent = byID.get(parent)?.parentID; } return count; };
      catalogRevision++;
      for (const row of [...byID.values()].sort((a, b) => depth(a) - depth(b))) {
        if (!valid()) return;
        if (row.parentID && unresolved.has(row.parentID)) continue;
        try {
          const result = record(await request(`/api/yuri/sessions/${encodeURIComponent(row.id)}/archive`, 'PUT', { archivedAt: 0, directory: row.directory }));
          const restored = sessionFrom(result.session, row.directory);
          if (restored.id !== row.id || restored.archived) throw new Error('Invalid unarchive response');
          if (!valid()) return;
          catalogRevision++;
          const old = buckets()[restored.directory];
          buckets.set({ ...buckets(), [restored.directory]: { ...old, sessions: merge(old?.sessions ?? [], [restored]), cursor: old?.cursor ?? null, loaded: old?.loaded ?? false, hasMore: old?.hasMore ?? true } });
          unresolved.delete(row.id);
          undoRows.set(undoRows().filter(item => item.id !== row.id));
           const journal = archiveJournal();
           for (const [path, operation] of journal) journal.set(path, operation.map(item => item.id === restored.id ? restored : item));
           for (const [root, operation] of archiveOperations) archiveOperations.set(root, operation.map(item => item.id === restored.id ? restored : item));
           if (!restored.parentID) { archiveOperations.delete(restored.id); archiveFailures.set(archiveFailures().filter(root => root.id !== restored.id)); }
        } catch { /* The failed entry remains available for an explicit retry. */ }
      }
      return valid() ? unresolved.size === 0 : undefined;
    } finally { if (valid()) pending.set(pending().filter(id => id !== 'undo-archive')); }
  }
  async function snapshot() {
    const request = operations.capture().request;
    const valid = scope(), revision = catalogRevision, taskRevision = taskWriteRevision;
    const value = record(await request('/api/yuri/session-index'));
    if (value.available !== true || !Array.isArray(value.directories)) throw new Error('Session index unavailable');
    if (!valid() || revision !== catalogRevision || taskRevision !== taskWriteRevision) return false;
    const sync = record(value.sync);
    const syncPaths = (key: string) => new Set(Array.isArray(sync[key]) ? (sync[key] as unknown[]).filter((path): path is string => typeof path === 'string').map(normalizePath) : []);
    const failed = syncPaths('failedDirectories'), pendingDirectories = syncPaths('pendingDirectories'), completed = syncPaths('completedDirectories');
    const incomplete = value.partial === true || value.complete === false || sync.active === true
      || (typeof sync.completed === 'number' && typeof sync.total === 'number' && sync.completed < sync.total);
    let complete = !incomplete && !failed.size && !pendingDirectories.size;
    const next = { ...buckets() };
    const seen = new Set<string>();
    const verifiedSettlements: string[] = [];
    const previousSettlements = trackTasks ? taskSettlements() : undefined;
    const reportedPins = Array.isArray(value.pinnedSessionIds)
      ? value.pinnedSessionIds.filter((id): id is string => typeof id === 'string') : null;
    for (const directory of list(value.directories)) {
      const path = text(directory.directory), key = normalizePath(path);
      if (!path || !Array.isArray(directory.sessions)) { complete = false; continue; }
      seen.add(path);
      const old = next[path];
      const known = !failed.has(key) && !pendingDirectories.has(key) && (!incomplete || completed.has(key));
      const head = directory.sessions.filter(visibleSession).map(row => sessionFrom(row, path));
      if (failed.has(key) || (trackTasks && !known && old)) {
        const sessions = old ? refreshRows(old.sessions, head) : undefined;
        if (old && sessions && sessions !== old.sessions) next[path] = { ...old, sessions };
        continue;
      }
      const indexed = trackTasks && known ? new Map(head.map(row => [row.id, row.settledAt])) : undefined;
      const indexedRunStarts = indexed && new Map(head.flatMap(row => {
        const startedAt = readRemoteTaskRunStartedAt(row);
        return startedAt === null ? [] : [[row.id, startedAt] as const];
      }));
      if (indexed && previousSettlements?.size) {
        for (const [id, settledAt] of indexed) {
          const change = previousSettlements.get(id);
          if (change && change.settled === Boolean(settledAt)) {
            verifiedSettlements.push(id);
          }
        }
      }
      if (old?.loaded && head.length === 0 && directory.hasMore === true) {
        if (indexed) next[path] = { ...old, indexed, indexedRunStarts };
        continue;
      }
      const boundary = head.length ? Math.min(...head.map(row => row.updated)) : 0;
      const tail = old?.loaded && directory.hasMore === true ? old.sessions.filter(row => row.updated <= boundary) : [];
      next[path] = { sessions: old?.loaded ? merge(tail, head) : head,
        ...(indexed ? { indexed, indexedRunStarts } : {}),
        cursor: directory.hasMore === true ? old?.cursor ?? null : null, loaded: old?.loaded ?? false, hasMore: old?.loaded && directory.hasMore === true ? old.hasMore : directory.hasMore === true };
    }
    if (trackTasks && complete) {
      for (const [path, bucket] of Object.entries(next)) {
        if (!seen.has(path) && bucket.indexed?.size) next[path] = { ...bucket, indexed: new Map(), indexedRunStarts: undefined };
      }
    }
    batch(() => {
      indexedCheckouts.set(indexSessionCheckouts(list(value.directories).map(entry => ({
        directory: text(entry.directory), checkout: entry.checkout,
      })), indexedCheckouts()));
      buckets.set(next);
    });
    indexReady.set(complete);
    if (trackTasks && typeof value.supportsTaskSettle === 'boolean') taskSettleSupported.set(value.supportsTaskSettle);
    if (reportedPins) pins.set(reportedPins);
    if (verifiedSettlements.length) {
      const remaining = new Map(taskSettlements());
      for (const id of verifiedSettlements) remaining.delete(id);
      taskSettlements.set(remaining);
    }
    // Pins outside the bounded index are resolved explicitly; one miss never clears other rows.
    await Promise.allSettled(pins().filter(id => !sessions().some(row => row.id === id)).map(async id => {
      const hit = record(await request(`/api/yuri/session-index/session/${encodeURIComponent(id)}`));
      const row = sessionFrom(hit.session);
      if (!valid() || revision !== catalogRevision || taskRevision !== taskWriteRevision) return;
      const old = buckets()[row.directory];
      buckets.set({ ...buckets(), [row.directory]: { ...old, sessions: merge(old?.sessions ?? [], [row]), cursor: old?.cursor ?? null, loaded: old?.loaded ?? false, hasMore: old?.hasMore ?? true } });
    }));
    return true;
  }
  async function changeTaskSettlement(row: ProjectSession, settled: boolean) {
    const indexed = () => buckets()[row.directory]?.indexed;
    const key = `task-settle:${row.id}`;
    if (!current() || !taskSettleSupported() || row.archived || pending().some(id => id.startsWith('task-settle:')) || !indexed()?.has(row.id)) return;
    const operation = operations.capture();
    const previous = taskSettlements().get(row.id);
    const desired = previous?.settled ?? settled;
    const matches = () => indexed()?.has(row.id) && Boolean(indexed()?.get(row.id)) === desired;
    const remember = (acknowledged: boolean) => taskSettlements.set(new Map(taskSettlements()).set(row.id, { settled: desired, acknowledged }));
    const clear = () => { const next = new Map(taskSettlements()); next.delete(row.id); taskSettlements.set(next); };
    pending.set([...pending(), key]);
    try {
      if (previous) {
        if (!await snapshot() || !operation.current()) return;
        if (matches() || previous.acknowledged) { clear(); return; }
        if (!taskSettleSupported() || !indexed()?.has(row.id)) return;
      }
      const blocking = readProjectsBlocking(attention().blockingByDirectory, row.directory, row.id);
      if (desired && (running().includes(row.id) || sessionWork().running.has(row.id) || blocking.hasPendingQuestion || blocking.hasPendingPermission)) return;
      remember(false);
      await operation.request(`/api/yuri/session-index/session/${encodeURIComponent(row.id)}/settle`, desired ? 'POST' : 'DELETE');
      if (!operation.current()) return;
      taskWriteRevision++;
      remember(true);
      if (await snapshot() && operation.current() && matches()) clear();
    } catch (failure) {
      // Never move the card optimistically; retry first reconciles the Host's index.
      if (operation.current() && record(failure).status === 501) { taskSettleSupported.set(false); clear(); }
    } finally {
      if (operation.current()) pending.set(pending().filter(id => id !== key));
    }
  }
  function refresh(force = true) {
    if (!current()) return Promise.resolve();
    const lane = operations.capture();
    return swr.load(async ticket => {
      const valid = () => ticket() && alive && lane.current();
      if (!valid()) return false;
      loading.set(true); error.set('');
      const activityAtStart = activityRevision;
      try {
        const [index, ...others] = await Promise.allSettled([snapshot(), loadOrder(), (async () => {
          if (sessionWork().authoritative) return;
          const value = unwrap(await lane.request('/api/session/active'));
          if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some(item => record(item).type !== 'running')) throw new Error('Invalid active snapshot');
          if (valid() && activityAtStart === activityRevision) legacyRunning.set(Object.keys(value));
        })()] as const);
        for (const result of [index, ...others]) if (valid() && result.status === 'rejected') fail(result.reason);
        return valid() && index.status === 'fulfilled' && index.value && indexReady() && others.every(result => result.status === 'fulfilled');
      } finally { if (valid()) loading.set(false); }
    }, force);
  }
  async function loadDirectory(directory: string, reset = false) {
    const request = operations.capture().request;
    if (!current()) return;
    const valid = scope(), revision = catalogRevision;
    if (flights.has(directory)) return flights.get(directory);
    const old = buckets()[directory];
    if (!reset && old?.loaded && !old.hasMore) return;
    pending.set([...pending(), directory]);
    const flight = (async () => {
      try {
        const cursor = reset ? null : old?.cursor;
        const page = projectsSessionPage(await request(`/api/session?${query(directory)}&parentID=null&limit=20&order=desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`), directory);
        if (!valid() || revision !== catalogRevision) return;
        if (page.cursor && page.cursor === cursor) throw new Error('Session cursor did not advance');
        const rows = page.sessions.filter(row => row.directory === directory && !row.archived);
        buckets.set({ ...buckets(), [directory]: { ...buckets()[directory], sessions: reset ? rows : merge(buckets()[directory]?.sessions ?? [], rows), loaded: true, cursor: page.cursor, hasMore: !!page.cursor } });
      } catch (failure) { if (valid()) fail(failure); }
      finally { if (valid()) { flights.delete(directory); pending.set(pending().filter(path => path !== directory)); } }
    })();
    flights.set(directory, flight); return flight;
  }
  async function search(term: string, more = false) {
    const lane = operations.capture(), request = lane.request;
    const current = lane.current;
    if (!current()) return;
    const valid = scope(), catalogAtStart = catalogRevision;
    const revision = ++searchRevision; const normalized = term.trim();
    if (!more) { searchTerm = normalized; searchCursor = null; }
    const cursor = more ? searchCursor : null;
    searching.set(true);
    try {
      const page = projectsSessionPage(await request(`/api/session?parentID=null&limit=30&order=desc${normalized ? `&search=${encodeURIComponent(normalized)}` : ''}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`));
      if (!valid() || catalogAtStart !== catalogRevision || revision !== searchRevision || normalized !== searchTerm) return;
      searchResults.set(more ? merge(searchResults(), page.sessions) : page.sessions);
      searchCursor = page.cursor; searchMore.set(!!page.cursor && cursor !== page.cursor);
    } catch (failure) { if (revision === searchRevision) fail(failure); }
    finally { if (current() && revision === searchRevision) searching.set(false); }
  }
  function cancelSearch() { searchRevision++; searchCursor = null; searchTerm = ''; searching.set(false); }
  async function loadWorktrees(project: Project) {
    const request = operations.capture().request;
    if (!current()) return;
    const valid = scope(), revision = treeCatalogRevisions.get(project.path) ?? 0;
    try {
      const value = await request(`/api/git/worktrees?${query(project.path)}`);
      if (!Array.isArray(value)) throw new Error('Invalid worktree catalog');
      const rows = list(value).map(row => ({ path: text(row.path), name: text(row.name), branch: text(row.branch) })).filter(row => row.path);
      if (valid() && revision === (treeCatalogRevisions.get(project.path) ?? 0)) worktrees.set({ ...worktrees(), [project.path]: rows });
    } catch (failure) { if (valid()) fail(failure); }
    if (valid()) { try { await loadTreeOrder(project); } catch (failure) { if (valid()) fail(failure); } }
  }
  function orderedWorktrees(project: Project) {
    const ranks = new Map((treeOrders()[normalizePath(project.path)]?.orderedPaths ?? []).map((path, index) => [normalizePath(path), index]));
    return (worktrees()[project.path] ?? []).filter(tree => normalizePath(tree.path) !== normalizePath(project.path)).slice().sort((a, b) => (ranks.get(normalizePath(a.path)) ?? Infinity) - (ranks.get(normalizePath(b.path)) ?? Infinity));
  }
  async function loadTreeOrder(project: Project) {
    const request = operations.capture().request;
    const valid = scope(), path = normalizePath(project.path);
    const existing = treeOrderFlights.get(path); if (existing) return existing;
    const flight = (async () => {
      const next = treeOrderFrom(await request(`${treeOrderRoute}?projectDirectory=${encodeURIComponent(path)}`), path);
      if (valid() && (!treeOrders()[path] || next.revision > treeOrders()[path]!.revision)) treeOrders.set({ ...treeOrders(), [path]: next });
      return next;
    })();
    treeOrderFlights.set(path, flight);
    try { return await flight; } finally { if (treeOrderFlights.get(path) === flight) treeOrderFlights.delete(path); }
  }
  async function reorderWorktree(project: Project, active: string, over: string) {
    const request = operations.capture().request;
    const key = `tree-order:${project.path}`;
    if (!current() || pending().includes(key) || active === over) return;
    const valid = scope(); pending.set([...pending(), key]); error.set('');
    try {
      // Read authority first, then rebase a conflicting gesture over the latest revision.
      for (let attempt = 0; attempt < 2; attempt++) {
        const snapshot = await loadTreeOrder(project); if (!valid()) return;
        const paths = orderedWorktrees(project).map(tree => tree.path), from = paths.indexOf(active), to = paths.indexOf(over);
        if (from < 0 || to < 0) return;
        paths.splice(from, 1); paths.splice(to, 0, active);
        const orderedPaths = [...paths, ...snapshot.orderedPaths.filter(path => !paths.some(visible => normalizePath(visible) === normalizePath(path)))];
        try {
          const result = record(await request(treeOrderRoute, 'PUT', { requestID: `nsh-tree-order-${Date.now()}-${Math.random().toString(36).slice(2)}`, projectDirectory: snapshot.projectDirectory, expectedRevision: snapshot.revision, orderedPaths }));
          if (!Number.isSafeInteger(result.revision) || Number(result.revision) < 0) throw new Error('Invalid worktree order result');
          if (valid()) { treeOrderFlights.delete(normalizePath(project.path)); await loadTreeOrder(project); }
          return;
        } catch (failure) { if (!valid()) return; if (record(failure).status !== 409 || attempt === 1) throw failure; }
      }
    } catch (failure) { if (valid()) fail(failure); }
    finally { if (valid()) pending.set(pending().filter(item => item !== key)); }
  }
  async function loadWorktreeStatus(tree: Worktree) {
    const request = operations.capture().request;
    if (!current()) return;
    const valid = scope();
    try {
      const result = record(await request(`/api/git/status?${query(tree.path)}`));
      if (typeof result.isClean !== 'boolean') throw new Error('Invalid worktree status');
      if (valid()) { dirty.set({ ...dirty(), [tree.path]: !result.isClean }); return true; }
    } catch (failure) { if (valid()) fail(failure); }
  }
  async function deleteRemote(project: Project, tree: Worktree) {
    const request = operations.capture().request;
    const key = `remote:${tree.path}`;
    if (!current() || pending().includes(key) || !tree.branch.trim()) return;
    const valid = scope(); pending.set([...pending(), key]);
    try {
      const result = record(await request(`/api/git/remote-branches?${query(project.path)}`, 'DELETE', { branch: tree.branch.replace(/^refs\/heads\//, '').trim() }));
      if (result.success !== true) throw new Error('Remote branch removal failed');
      if (valid()) { remoteDeletes.set(remoteDeletes().filter(item => item.tree.path !== tree.path)); return true; }
    } catch (failure) { if (valid()) { fail(failure); if (!remoteDeletes().some(item => item.tree.path === tree.path)) remoteDeletes.set([...remoteDeletes(), { project, tree }]); } }
    finally { if (valid()) pending.set(pending().filter(item => item !== key)); }
  }
  async function mutate(row: ProjectSession, kind: 'pin' | 'archive' | 'stop' | 'delete' | 'rename', title?: string) {
    const request = operations.capture().request;
    if (kind === 'archive') return archiveTree(row);
    if (kind === 'delete') return scheduleDelete(row);
    if (!current() || pending().includes(row.id)) return;
    const valid = scope();
    error.set(''); pending.set([...pending(), row.id]);
    try {
      if (kind === 'pin') {
        const pinned = pins().includes(row.id);
        await request(`/api/yuri/session-index/session/${encodeURIComponent(row.id)}/pin`, pinned ? 'DELETE' : 'POST');
        if (valid()) pins.set(pinned ? pins().filter(id => id !== row.id) : [...pins(), row.id]);
      } else if (kind === 'stop') {
        await request(`${sessionPath(row.id, 'interrupt')}?${query(row.directory)}`, 'POST', {});
        if (valid()) await refresh();
      } else if (kind === 'rename') {
        if (!title?.trim()) return;
        const metadata = record(await request(`/api/yuri/sessions/${encodeURIComponent(row.id)}/metadata`, 'PUT', { directory: row.directory, patch: { yuri: {
          titleAuthority: { sessionID: row.id, title: title.trim(), revision: `nsh-title-${Date.now()}-${Math.random().toString(36).slice(2)}`, source: 'manual' },
          titleRefresh: { activityUpdatedAt: row.activity ?? row.updated, isGenerating: null, requestedAt: null, lastError: null, failedAt: null },
        } } }));
        if (!valid()) return;
        if (!metadata.metadata || typeof metadata.metadata !== 'object' || Array.isArray(metadata.metadata)) throw new Error('Invalid metadata response');
        await request(`/api/session/${encodeURIComponent(row.id)}`, 'PATCH', { title: title.trim() });
        if (!valid()) return;
        const next = { ...buckets() };
        for (const [path, bucket] of Object.entries(next)) next[path] = { ...bucket, sessions: bucket.sessions.map(item => item.id === row.id ? { ...item, title: title.trim() } : item) };
        buckets.set(next);
        app.sessions.set(app.sessions().map(item => item.id === row.id ? { ...item, title: title.trim() } : item));
        searchResults.set(searchResults().map(item => item.id === row.id ? { ...item, title: title.trim() } : item));
        return true;
      }
    } catch (failure) { if (valid()) fail(failure); }
    finally { if (valid()) pending.set(pending().filter(id => id !== row.id)); }
  }
  async function loadBranches(project: Project) {
    const request = operations.capture().request;
    if (!current()) return;
    const valid = scope();
    try {
      const value = record(await request(`/api/git/branches?${query(project.path)}`));
      if (!Array.isArray(value.all)) throw new Error('Invalid branch catalog');
      if (valid()) branches.set(value.all.filter((branch): branch is string => typeof branch === 'string'));
    } catch (failure) { if (valid()) fail(failure); }
  }
  async function loadRepository(project: Project) {
    const request = operations.capture().request;
    if (!current()) return;
    const valid = scope();
    try {
      const result = record(await request(`/api/git/check?${query(project.path)}`));
      if (typeof result.isGitRepository !== 'boolean') throw new Error('Invalid repository status');
      if (valid()) return result.isGitRepository;
    } catch (failure) { if (valid()) fail(failure); }
  }
  async function smartTitle(row: ProjectSession) {
    const request = operations.capture().request;
    if (!current() || pending().includes(row.id)) return;
    const valid = scope(); error.set(''); pending.set([...pending(), row.id]);
    try {
      const titleRefresh = { ...(row.title.trim() ? { lastAutoTitle: row.title.trim() } : {}), requestedAt: Date.now(), isGenerating: null, lastError: null, failedAt: null };
      const result = record(await request(`/api/yuri/sessions/${encodeURIComponent(row.id)}/metadata`, 'PUT', { directory: row.directory, patch: { yuri: { titleRefresh } } }));
      if (!result.metadata || typeof result.metadata !== 'object' || Array.isArray(result.metadata)) throw new Error('Invalid metadata response');
      if (valid()) return true;
    } catch (failure) { if (valid()) fail(failure); }
    finally { if (valid()) pending.set(pending().filter(id => id !== row.id)); }
  }
  async function syncMessages(row: ProjectSession) {
    const request = operations.capture().request;
    if (!current() || running().includes(row.id) || pending().includes(row.id)) return;
    const valid = scope(); error.set(''); pending.set([...pending(), row.id]);
    try {
      if (activeFrom(await request('/api/session/active'), row.id)) throw new Error(t('sessions.sidebar.session.status.active'));
      if (!valid()) return;
      invalidateSessionHistoryValidation({ kind: 'session', id: row.id, directory: row.directory, title: row.title });
      messagesFrom(await request(`${sessionPath(row.id, 'message')}?${query(row.directory)}&limit=20&order=desc`), false);
      if (valid()) notice.set(t('sessions.sidebar.session.menu.refreshTranscriptSuccess'));
    } catch (failure) { if (valid()) fail(failure); }
    finally { if (valid()) pending.set(pending().filter(id => id !== row.id)); }
  }
  async function updateProjectCatalog(kind: 'close' | 'reorder', projectID: string, overID?: string) {
    const request = operations.capture().request;
    if (!current() || pending().includes('project-catalog')) return;
    const valid = scope(); error.set(''); pending.set([...pending(), 'project-catalog']);
    try {
      const settings = record(unwrap(await request('/api/config/settings')));
      if (!Array.isArray(settings.projects)) throw new Error('Invalid project catalog');
      if (!valid()) return;
      let projects = list(settings.projects);
      const from = projects.findIndex(project => project.id === projectID);
      if (from < 0) return;
      const label = text(projects[from]?.label) || text(projects[from]?.name) || nameOf(text(projects[from]?.path));
      if (kind === 'close') projects = projects.filter(project => project.id !== projectID);
      else { const to = projects.findIndex(project => project.id === overID); if (to < 0 || to === from) return; const [moved] = projects.splice(from, 1); projects.splice(to, 0, moved!); }
      const activeProjectId = projects.some(project => project.id === settings.activeProjectId) ? settings.activeProjectId : projects[0]?.id;
      const result = record(unwrap(await request('/api/config/settings', 'PUT', { projects, ...(activeProjectId ? { activeProjectId } : {}) })));
      if (!Array.isArray(result.projects)) throw new Error('Invalid saved project catalog');
      if (valid()) { app.projects.set(projectsFrom(result)); notice.set(kind === 'close' ? t('mobile.sessions.toast.projectRemoved', { label }) : ''); return true; }
    } catch (failure) { if (valid()) fail(failure); }
    finally { if (valid()) pending.set(pending().filter(key => key !== 'project-catalog')); }
  }
  async function syncProject(project: Project) {
    const request = operations.capture().request;
    if (!current()) return;
    const valid = scope();
    await loadWorktrees(project); if (!valid()) return;
    const directories = [project.path, ...(worktrees()[project.path] ?? []).map(tree => tree.path)];
    try { await request('/api/yuri/session-index/sync', 'POST', { directories: [...new Set(directories)] }); if (valid()) await refresh(); }
    catch (failure) { if (valid()) fail(failure); }
  }
  async function removeWorktree(project: Project, tree: Worktree, deleteLocalBranch: boolean, deleteRemoteBranch = false) {
    const request = operations.capture().request;
    if (!current() || normalizePath(tree.path) === normalizePath(project.path) || pending().includes(tree.path)) return;
    const connectionID = app.connection()?.id;
    if (!connectionID) { fail(new Error('Worktree deletion requires a selected connection')); return; }
    const operationFlight = JSON.stringify([connectionID, normalizePath(tree.path)]);
    if (worktreeRemovalFlights.has(operationFlight)) { fail(new Error('Worktree deletion is already pending')); return; }
    worktreeRemovalFlights.add(operationFlight);
    const valid = scope(); pending.set([...pending(), tree.path]); error.set('');
    try {
      // Enumerate every root page before archiving; a bounded sidebar is not a deletion inventory.
      const roots: ProjectSession[] = []; let cursor: string | null = null; const seen = new Set<string>();
      do {
        const page = record(await request(`/api/session?${query(tree.path)}&parentID=null&limit=50&order=desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`));
        if (!valid()) return;
        if (!Array.isArray(page.data)) throw new Error('Invalid worktree session catalog');
        for (const value of page.data) { const row = sessionFrom(value, tree.path); if (normalizePath(row.directory) !== normalizePath(tree.path) || row.parentID) throw new Error('Invalid worktree session scope'); roots.push(row); }
        cursor = text(record(page.cursor).next) || null;
        if (cursor && seen.has(cursor)) throw new Error('Worktree session cursor did not advance');
        if (cursor) seen.add(cursor);
      } while (cursor);
      const operationKey = normalizePath(tree.path);
      const worktreeArchiveOperations = archiveJournal();
      const seeds = new Map((worktreeArchiveOperations.get(operationKey) ?? []).map(row => [row.id, row]));
      for (const root of roots) seeds.set(root.id, root);
      const operation = await collectSessionTrees([...seeds.values()]);
      if (!valid() || !operation) return;
      if (operation.some(row => normalizePath(row.directory) !== normalizePath(tree.path))) throw new Error('Invalid worktree descendant scope');
      // Retain the complete inventory until directory removal commits, including failed children of archived parents.
      worktreeArchiveOperations.set(operationKey, operation);
      const positions = new Map(operation.map((row, index) => [row.id, index]));
      if (!await archiveRows(operation, row => { operation[positions.get(row.id)!] = { ...row, archived: true }; })) return;
      if (!valid()) return;
      const removed = record(await request(`/api/git/worktrees?${query(project.path)}`, 'DELETE', { directory: tree.path, deleteLocalBranch: !!tree.branch.trim() && deleteLocalBranch }));
      if (removed.success !== true) throw new Error('Worktree removal failed');
      if (!valid()) return;
      worktreeArchiveOperations.delete(operationKey);
      treeCatalogRevisions.set(project.path, (treeCatalogRevisions.get(project.path) ?? 0) + 1);
      worktrees.set({ ...worktrees(), [project.path]: (worktrees()[project.path] ?? []).filter(row => row.path !== tree.path) });
      if (deleteRemoteBranch && tree.branch.trim()) await deleteRemote(project, tree);
      if (!valid()) return;
      await loadWorktrees(project); return valid();
    } catch (failure) { if (valid()) fail(failure); }
    finally { worktreeRemovalFlights.delete(operationFlight); if (valid()) pending.set(pending().filter(path => path !== tree.path)); }
  }
  async function createWorktree(project: Project, branch: string, folder: string, startRef: string, mode: 'new' | 'existing' = 'new') {
    const request = operations.capture().request;
    if (!current() || pending().includes('worktree')) return;
    const valid = scope();
    pending.set([...pending(), 'worktree']);
    error.set('');
    try {
      const path = await requestWorktree({ request, current: valid }, project.path, { mode, branch, folder, startRef });
      if (path && valid()) { treeCatalogRevisions.set(project.path, (treeCatalogRevisions.get(project.path) ?? 0) + 1); await loadWorktrees(project); if (valid()) return path; }
    } catch (failure) { if (valid()) fail(failure); }
    finally { if (valid()) pending.set(pending().filter(id => id !== 'worktree')); }
  }
  let timer: ReturnType<typeof setTimeout> | undefined, treeOrderTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = host.on('runtime.event', payload => {
    const event = runtimeEventFrom(payload); if (!event) return;
    const global = event.key === 'global';
    const indexChanged = global && ['reconnected', 'yuri:session-index-changed'].includes(event.type);
    const orderChanged = global && event.type === 'yuri:session-order-changed';
    const queueChanged = global && event.type === 'yuri:message-queue-changed';
    const work = sessionWork().authoritative ? undefined : sessionWorkLifecycleEvent(event);
    const busy = work && eventBusy(work);
    if (busy === undefined && !indexChanged && !orderChanged && !queueChanged) return;
    let eventScope;
    try { eventScope = runtimeScopeFrom(record(payload).expectedHost); } catch { return; }
    if (!sameRuntimeScope(eventScope, app.runtimeScope())) return;
    if (indexChanged || orderChanged) swr.invalidate();
    if (lifecycle() !== 'active') return;
    if (work && busy !== undefined && operations.displayCurrent() && (global || current())) {
      const id = eventSessionID(work);
      if (id && acceptLegacyStatus(id, work)) {
        activityRevision++;
        const previous = legacyRunning();
        if (busy !== previous.includes(id)) legacyRunning.set(busy ? [...previous, id] : previous.filter(item => item !== id));
      }
    }
    if (!current()) return;
    if ((queueChanged || global && event.type === 'reconnected') && !treeOrderTimer) {
      treeOrderTimer = setTimeout(() => {
        treeOrderTimer = undefined;
        if (!current() || lifecycle() !== 'active') return;
        const valid = scope();
        void (async () => { const paths = Object.keys(worktrees()); for (let i = 0; i < paths.length && valid(); i += 2) await Promise.all(paths.slice(i, i + 2).map(path => loadTreeOrder({ id: path, path, name: path }).catch(failure => { if (valid()) fail(failure); }))); })();
      }, 120);
    }
    if (queueChanged) return;
    if (orderChanged) { const valid = scope(); void loadOrder().catch(failure => { if (valid()) fail(failure); }); return; }
    if (!indexChanged || timer) return;
    timer = setTimeout(() => { timer = undefined; if (current()) void refresh(false); }, record(event.body.sync).active ? 1000 : 120);
  });
  const dispose = () => { alive = false; dismissArchiveUndo(); swr.suspend(); searchRevision++; stop(); stopDeletes(); stopAttention?.(); if (timer) clearTimeout(timer); if (treeOrderTimer) clearTimeout(treeOrderTimer); };
  cleanup(dispose);
  return { buckets, indexReady, taskSettleSupported, taskSettlements, changeTaskSettlement, visibleCount, setVisibleCount, showMore, showFewer, pins, running, taskRunObservedAt, worktrees, branches, order, treeOrders, dirty, remoteDeletes, orderedWorktrees, loadTreeOrder, reorderWorktree, loadWorktreeStatus, deleteRemote, undoRows, archiveUndoDeadline, dismissArchiveUndo, archiveFailures, deleteBatches, undoDelete, retryDelete: (id: string) => deletes.retry(id), attention, markViewed, markUnread, notice, error, loading, pending, sessions, byDirectory, projectOwnership, branchLabel, checkoutFor, taskProjectGit, loadTaskProjectGit, searchResults: () => searchResults().filter(row => !deletedIDs().has(row.id)), searchMore, searching, current, captureWorktreeOperation: () => operations.capture(), refresh, loadOrder, reorder, undoArchive, smartTitle, syncMessages, updateProjectCatalog, syncProject, loadDirectory, search, cancelSearch, loadWorktrees, loadBranches, loadRepository, removeWorktree, mutate, createWorktree, dispose };
}
type Controller = ReturnType<typeof createProjectsController>;

function WorktreeRow(props: { project: Project; tree: Worktree; controller: Controller; geometry?: ProjectsOrderGeometry; scroll?: ProjectsScroll; onOrderGesture?: (phase: ProjectsOrderGesturePhase) => void; expanded?: boolean; onSelect: () => void; onNewSession: () => void; onRemoved?: () => void; home?: boolean }) {
  const offset = signal(0), deleting = signal(false), local = signal(false), remote = signal(false), checked = signal(false), dragOffset = signal(0), dragX = signal(0);
  let headerRef: ViewRef | undefined;
  let start = 0, suppress = false, checkRevision = 0;
  effect(() => { app.connection(); untracked(() => { checkRevision++; checked.set(false); deleting.set(false); offset.set(0); }); });
  const rows = () => props.controller.orderedWorktrees(props.project);
  const pending = () => props.controller.pending().includes(props.tree.path);
  const pan = PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => !props.scroll?.dragging() && !pending() && Math.abs(g.dx) > 10 && Math.abs(g.dx) > Math.abs(g.dy),
    onPanResponderGrant: () => { start = offset(); suppress = true; },
    onPanResponderMove: (_, g) => offset.set(Math.max(-112, Math.min(0, start + g.dx))),
    onPanResponderRelease: () => offset.set(offset() < -39 ? -112 : 0),
    onPanResponderTerminate: () => offset.set(start),
  });
  const gesture = props.geometry ? createProjectsOrderGesture({
    id: props.tree.path, ids: () => rows().map(row => row.path), geometry: props.geometry,
    current: () => props.controller.current() && !props.controller.pending().includes(`tree-order:${props.project.path}`), generation: epoch,
    offset: value => dragOffset.set(value), horizontal: value => dragX.set(value), started: () => { suppress = true; offset.set(0); },
    claim: () => props.scroll?.drag.claim() ?? null, audit: props.onOrderGesture,
    commit: over => { void props.controller.reorderWorktree(props.project, props.tree.path, over); },
  }) : undefined;
  const unregister = gesture ? props.scroll?.register(gesture.cancel) : undefined;
  effect(() => { props.controller.current(); props.controller.pending(); props.controller.worktrees(); props.controller.treeOrders(); epoch(); untracked(() => gesture?.reconcile()); });
  cleanup(() => { unregister?.(); gesture?.dispose(); if (props.geometry?.get(props.tree.path) === headerRef) props.geometry?.delete(props.tree.path); });
  const check = async () => { const revision = ++checkRevision; checked.set(false); const result = await props.controller.loadWorktreeStatus(props.tree); if (props.controller.current() && revision === checkRevision) checked.set(result === true); };
  const openDelete = () => { offset.set(0); local.set(false); remote.set(false); deleting.set(true); void check(); };
  const menu = async () => {
    const started = epoch();
    const result = await AlertDialog.show({ title: props.tree.branch || props.tree.name, presentation: 'actionSheet', actions: [
      { id: 'new', label: t('mobile.sessions.startNewChat') },
      { id: 'delete', label: t('mobile.projectEdit.deleteWorktreeConfirmButton'), role: 'destructive' },
      { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' },
    ] });
    if (!props.controller.current() || started !== epoch()) return;
    if (result.action === 'new') props.onNewSession();
    if (result.action === 'delete') openDelete();
  };
  return <View class="gap-1" style={{ transform: [{ translateX: dragX() }, { translateY: dragOffset() }], zIndex: dragOffset() || dragX() ? 1 : 0 }}>
    <View class="overflow-hidden rounded-xl">
      <If when={offset() < 0}><View class="absolute right-0 top-0 bottom-0 flex-row" style={{ width: 112 }}>
        <Button class="flex-1 bg-secondary items-center justify-center" onPress={() => { offset.set(0); props.onNewSession(); }} accessibilityLabel={t('mobile.sessions.newSessionAria')}><Icon name="add" size={18} /></Button>
        <Button class="flex-1 bg-muted items-center justify-center" disabled={pending()} onPress={openDelete} accessibilityLabel={t('mobile.projectEdit.deleteWorktreeAria', { label: props.tree.branch || props.tree.name })}><Icon name="delete-bin" size={18} /></Button>
      </View></If>
      <View ref={node => { headerRef = node; props.geometry?.set(props.tree.path, node); }} {...pan.panHandlers} class={props.home ? 'flex-row items-center bg-transparent' : 'flex-row items-center bg-card'} style={{ transform: [{ translateX: offset() }], height: props.home ? homeGeometry().worktreeHeight : nativeDensity().forms.worktree.minHeight, ...(props.home && props.expanded ? { borderBottomWidth: 1, borderColor: projectHomeDivider(token('foreground'), colorScheme() === 'dark') } : {}) }}>
        <If when={!!gesture}><View testID={`project-worktree-drag-${props.tree.path}`} {...gesture?.handlers} class="min-w-11 min-h-11 items-center justify-center" accessibilityLabel={t('mobile.projectEdit.dragWorktreeAria', { label: props.tree.branch || props.tree.name })}><Icon name="drag-move-2" size={15} /></View></If>
        <View class="flex-1" onLongPress={() => { suppress = true; void menu(); }}><Button testID={`project-worktree-${props.tree.path}`} class={props.home ? 'flex-1 flex-row items-center gap-1.5 px-2.5 py-1.5' : `flex-1 flex-row gap-2 ${quiet}`} style={props.home ? { minHeight: homeGeometry().worktreeHeight, paddingHorizontal: 10 * nativeDensity().scale, paddingVertical: 6 * nativeDensity().scale, gap: 6 * nativeDensity().scale } : { ...nativeDensity().forms.quiet, ...nativeDensity().forms.inline }} onPress={() => { if (suppress) { suppress = false; return; } if (offset()) { offset.set(0); return; } props.onSelect(); }}><Icon name="git-branch" size={props.home ? 14 : 15} /><Text class={props.home ? 'flex-1 font-semibold text-foreground' : 'flex-1 text-foreground'} style={{ numberOfLines: 1, ...(props.home ? geometry.title : { fontSize: 14 }) }}>{props.tree.branch || props.tree.name}</Text><If when={props.expanded !== undefined}><Text class="text-muted-foreground" style={{ fontSize: props.home ? 11 : 12 }}>{sessionCount(props.controller.byDirectory().get(props.tree.path)?.length ?? 0)}</Text><Icon name={props.expanded ? 'arrow-down-s' : 'arrow-right-s'} size={14} /></If></Button></View>
        <Button class={props.home ? 'w-9 h-9 items-center justify-center' : quiet} style={props.home ? { width: homeGeometry().action, height: homeGeometry().action } : nativeDensity().forms.quiet} accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')} onPress={() => { void menu(); }}><Icon name="more-2" size={props.home ? 14 : 16} /></Button>
      </View>
    </View>
    <Sheet open={deleting()} closeOnSwipe={!pending()} closeOnBackdropPress={!pending()} closeOnEscape={!pending()} onOpenChange={event => { if (!pending()) { deleting.set(event.open); if (!event.open) checkRevision++; } }} popupClass="bg-background rounded-t-3xl p-5 gap-3">
      <Text class="text-xl font-semibold text-foreground">{t('mobile.projectEdit.deleteWorktreeTitle')}</Text>
      <Text class="text-sm text-muted-foreground">{t('mobile.projectEdit.deleteWorktreeConfirm', { name: props.tree.branch || props.tree.name })}</Text>
      <If when={props.controller.dirty()[props.tree.path]}><Text class="text-sm text-foreground">{t('mobile.projectEdit.deleteWorktreeDirty')}</Text></If>
      <If when={props.controller.byDirectory().get(props.tree.path)?.length}><Text class="text-sm text-muted-foreground">{t('mobile.projectEdit.deleteWorktreeArchiveNote', { count: props.controller.byDirectory().get(props.tree.path)?.length ?? 0 })}</Text></If>
      <If when={!!props.tree.branch.trim()}><View><Button class={quiet} disabled={pending()} onPress={() => local.set(!local())}><Text class="text-foreground">{t('mobile.projectEdit.deleteLocalBranch')}{local() ? ' ✓' : ''}</Text></Button><Button class={quiet} disabled={pending()} onPress={() => remote.set(!remote())}><Text class="text-foreground">{t('mobile.projectEdit.deleteRemoteBranch')}{remote() ? ' ✓' : ''}</Text></Button></View></If>
      <If when={props.controller.error()}><Text class="text-sm text-destructive">{props.controller.error()}</Text></If>
      <If when={!checked()}><Button class={quiet} style={nativeDensity().forms.quiet} onPress={() => { void check(); }}><Text class="text-foreground">{t('layout.browserProvider.retry')}</Text></Button></If>
      <Button class={action} disabled={!checked() || pending()} onPress={() => { void (async () => { if (await props.controller.removeWorktree(props.project, props.tree, local(), remote())) { deleting.set(false); props.onRemoved?.(); } })(); }}><Text class="text-destructive">{t('mobile.projectEdit.deleteWorktreeConfirmButton')}</Text></Button>
      <Button class={quiet} style={nativeDensity().forms.quiet} disabled={pending()} onPress={() => { checkRevision++; deleting.set(false); }}><Text class="text-muted-foreground">{t('gitView.common.cancel')}</Text></Button>
    </Sheet>
  </View>;
}

function RemoteDeleteRetries(props: { controller: Controller }) {
  return <View><Each of={props.controller.remoteDeletes()}>{item => <Button class={action} disabled={props.controller.pending().includes(`remote:${item().tree.path}`)} onPress={() => { void props.controller.deleteRemote(item().project, item().tree); }}><Text class="text-destructive">{t('mobile.projectEdit.deleteRemoteBranch')} · {item().tree.branch}</Text></Button>}</Each></View>;
}

function ProjectsMutationRecovery(props: { controller: Controller }) {
  return <View class="gap-2"><Each of={props.controller.deleteBatches()}>{batch => <View class="gap-1 rounded-2xl bg-secondary px-3 py-2">
    <Text class="text-sm text-foreground">{batch().phase === 'failed' ? t('sessions.sidebar.session.delete.error') : batch().rows.length === 1 ? t('sessions.sidebar.session.delete.success') : t('sessions.sidebar.bulkActions.deletedPlural', { count: batch().rows.length })}</Text>
    <If when={batch().phase === 'failed'}><Text class="text-sm text-destructive">{batch().error}</Text></If>
    <Button testID={`projects-delete-${batch().phase}-${batch().id}`} class={quiet} disabled={batch().phase === 'committing'} onPress={() => { if (batch().phase === 'undo') props.controller.undoDelete(batch().id); else if (batch().phase === 'failed') void props.controller.retryDelete(batch().id); }}><Text class="text-foreground">{t(batch().phase === 'undo' ? 'sessions.sidebar.undo' : batch().phase === 'failed' ? 'layout.browserProvider.retry' : 'sessions.sidebar.undo')}</Text></Button>
  </View>}</Each><Each of={props.controller.archiveFailures()}>{row => <Button class={action} disabled={props.controller.pending().includes(row().id)} onPress={() => { void props.controller.mutate(row(), 'archive'); }}><Text class="text-foreground">{t('sessions.sidebar.bulkActions.archive')} · {row().title} · {t('layout.browserProvider.retry')}</Text></Button>}</Each></View>;
}

function ProjectsArchiveToast(props: { controller: Controller; active?: boolean; onOpenArchivedSessions?: () => void }) {
  const controller = props.controller;
  const feedback = signal<ToastMessage | null>(null);
  effect(() => { if (controller.archiveUndoDeadline()) feedback.set(null); });
  const message = computed(() => {
    const deadline = controller.archiveUndoDeadline();
    if (!deadline || !controller.undoRows().length || controller.pending().includes('undo-archive')) return null;
    return {
      title: t('sessions.sidebar.session.archive.success'),
      deadline,
      duration: ARCHIVE_UNDO_MS,
      undo: { label: t('sessions.sidebar.undo'), onPress: () => {
        if (controller.archiveUndoDeadline() !== deadline) return;
        void controller.undoArchive().then(restored => {
          const latest = controller.archiveUndoDeadline();
          if (restored === false && (!latest || latest === deadline)) feedback.set({ kind: 'error', title: t('sessions.sidebar.session.archive.undoFailed') });
        });
      } },
      secondary: props.onOpenArchivedSessions ? { label: t('settings.yuri.archivedSessions.actions.view'), onPress: () => {
        if (!controller.current() || controller.archiveUndoDeadline() !== deadline || Date.now() >= deadline) return;
        controller.dismissArchiveUndo();
        props.onOpenArchivedSessions?.();
      } } : undefined,
    };
  });
  const active = () => props.active !== false && controller.current();
  return <NativeToast testID={feedback() ? 'projects-archive-undo-error' : 'projects-archive-toast'} active={active()} message={feedback() ?? message()} />;
}
export function createProjectsScroll() {
  const dragging = signal(false);
  const cancellations = new Set<() => void>();
  const cancel = () => cancellations.forEach(stop => stop());
  let closeRevealedSwipe: (() => void) | undefined;
  function dismissSwipe() {
    const close = closeRevealedSwipe;
    closeRevealedSwipe = undefined;
    close?.();
  }
  let node: ScrollRef | undefined, content: ViewRef | undefined, offset = 0, maximum = 0;
  const drag: ProjectsOrderScroll = {
    viewport: async () => { const [measured, body] = await Promise.all([node?.measure(), content?.measure()]); if (!measured || !body) return null; maximum = Math.max(0, body.bounds.size.height - measured.bounds.size.height); return { top: measured.pagePosition.y, height: measured.bounds.size.height }; },
    offset: () => offset, max: () => maximum,
    scrollTo: y => node?.scrollTo({ y, animated: false }),
    claim() { if (dragging()) return null; dragging.set(true); let released = false; return () => { if (!released) { released = true; dragging.set(false); } }; },
  };
  return { drag, dragging, cancel, dismissSwipe, measure: () => node?.measure(),
    revealSwipe(close: () => void) { if (closeRevealedSwipe !== close) { dismissSwipe(); closeRevealedSwipe = close; } },
    releaseSwipe(close: () => void) { if (closeRevealedSwipe === close) closeRevealedSwipe = undefined; },
    register(stop: () => void) { cancellations.add(stop); return () => { cancellations.delete(stop); }; },
    ref: (ref: ScrollRef) => { node = ref; }, contentRef: (ref: ViewRef) => { content = ref; },
    onTouchStartCapture: (event: GestureResponderEvent) => { if (event.touches.length > 1) cancel(); },
    onScrollDragStart() { dismissSwipe(); cancel(); }, onContentLayout: cancel,
    onScroll: (event: ScrollEvent) => { offset = Math.max(0, event.offset.y); maximum = Math.max(0, event.contentSize.height - event.size.height); },
  };
}
type ProjectsScroll = ReturnType<typeof createProjectsScroll>;
type ShowRowOptions = (kind: 'session' | 'project', title: string, items: ProjectsRowMenuItem[], current: () => boolean) => Promise<{ action?: string }>;

function ProjectsSessionGroup(props: { controller: Controller; scope: string; projectID?: string; rows: () => ProjectSession[]; scroll: ProjectsScroll; onOpen: ProjectsNavigation['onOpenChat']; subtitle?: (row: ProjectSession) => string; branch?: (row: ProjectSession) => string | null; home?: boolean; pagination?: boolean; showRowOptions?: ShowRowOptions }) {
  const capturedScope = props.scope, capturedProjectID = props.projectID;
  const geometry: ProjectsSessionGeometry = new Map();
  const overlay = signal<ProjectsSessionDragProjection | null>(null), draggedID = signal<string | null>(null), shifts = signal<ReadonlyMap<string, number>>(new Map());
  const draggedTitle = computed(() => props.rows().find(row => row.id === draggedID())?.title ?? '');
  const firstID = computed(() => props.rows()[0]?.id), lastID = computed(() => props.rows().at(-1)?.id);
  const ids = () => props.rows().map(row => row.id);
  const current = () => props.scope === capturedScope && props.projectID === capturedProjectID && props.controller.current() && !props.controller.pending().includes(`order:${capturedScope}`);
  const drag = createProjectsSessionDrag({ ids, geometry, scroll: props.scroll.drag, generation: epoch, current,
    changed(value) { overlay.set(value); if (draggedID() !== (value?.id ?? null)) draggedID.set(value?.id ?? null); if (shifts() !== value?.shifts) shifts.set(value?.shifts ?? new Map()); },
    commit: (active, over, visibleIDs) => {
      if (capturedProjectID) void props.controller.reorder(capturedScope, active, over, visibleIDs, capturedProjectID);
      else void props.controller.reorder(capturedScope, active, over, visibleIDs);
    },
  });
  const unregister = props.scroll.register(drag.cancel);
  effect(() => { const members = ids(), admitted = current(); epoch(); untracked(() => { const retained = new Set(members); for (const id of geometry.keys()) if (!retained.has(id)) geometry.delete(id); if (!admitted) drag.cancel(); else drag.reconcile(members); }); });
  cleanup(() => { unregister(); drag.dispose(); geometry.clear(); });
  return <View>
    <View testID={`projects-session-group-${props.scope}`} class={props.home ? 'gap-0' : 'gap-1'} style={props.home ? undefined : nativeDensity().forms.rowGap}>
    <Each of={props.rows()} key={row => row.id}>{row => <View ref={ref => geometry.set(row().id, ref)} style={{ opacity: draggedID() === row().id ? .3 : 1, transform: [{ translateY: shifts().get(row().id) ?? 0 }], transitionProperty: 'transform', transitionDuration: draggedID() ? 200 : 0 }}>
      <SessionRow row={row()} controller={props.controller} onOpen={props.onOpen} subtitle={props.subtitle?.(row())} branch={props.branch?.(row())} showRowOptions={props.showRowOptions}
        drag={drag} dragScope={props.scope} dragActive={() => draggedID() === row().id} home={props.home} scroll={props.home ? props.scroll : undefined} first={row().id === firstID()} divider={props.pagination || row().id !== lastID()} />
    </View>}</Each>
    </View>
    <If when={overlay() !== null}><Overlay testID={`projects-session-drag-overlay-${props.scope}`} onCancel={drag.cancel} style={{ position: 'absolute', top: overlay()?.y ?? 0, left: overlay()?.x ?? 0, width: overlay()?.width ?? 0, height: overlay()?.height ?? 0, pointerEvents: 'none' }}>
      <View class="flex-1 flex-row items-center gap-2 rounded-lg border border-border bg-card px-3"><Icon name="chat-thread" size={16} /><Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>{draggedTitle()}</Text></View>
    </Overlay></If>
  </View>;
}

const homePressStyle = () => ({ backgroundColor: projectHomeDivider(token('foreground'), colorScheme() === 'dark', 'press') });
const mutedIcon = () => String(token('muted-foreground'));

function SessionRow(props: { row: ProjectSession; controller: Controller; onOpen: (target: ChatTarget) => void; subtitle?: string; branch?: string | null; drag?: ReturnType<typeof createProjectsSessionDrag>; dragScope?: string; dragActive?: () => boolean; home?: boolean; scroll?: ProjectsScroll; first?: boolean; divider?: boolean; showRowOptions?: ShowRowOptions }) {
  const offset = signal(0), renaming = signal<(() => boolean) | null>(null), title = signal(props.row.title); let start = 0, swiped = false;
  let mounted = true;
  const swiping = signal(false), pressed = signal(false);
  const unread = () => (props.controller.attention().unseenBySession[props.row.id] ?? 0) > 0;
  const indicator = computed(() => resolveMobileSessionIndicator({ ...readProjectsBlocking(props.controller.attention().blockingByDirectory, props.row.directory, props.row.id), running: props.controller.running().includes(props.row.id) || sessionWork().running.has(props.row.id), unread: unread() }));
  const pinned = () => props.controller.pins().includes(props.row.id);
  const pinLabel = () => t(pinned() ? 'sessions.sidebar.session.menu.unpin' : 'sessions.sidebar.session.menu.pin');
  const width = signal(0);
  const archiveAvailable = () => {
    const status = indicator();
    return status !== 'running' && status !== 'permission' && status !== 'question';
  };
  const actionWidth = props.home ? geometry.sessionRailWidth / 2 : 56;
  const railWidth = () => !props.home || archiveAvailable() ? actionWidth * 2 : actionWidth;
  const canFullSwipe = computed(() => !!props.home && archiveAvailable() && !props.row.archived && !props.controller.pending().includes(props.row.id) && width() > 0);
  const fullTravel = () => Math.max(railWidth() + 96, width());
  const fullDistance = () => railWidth() + Math.max(64, (fullTravel() - railWidth()) * .55);
  const fullProgress = computed(() => canFullSwipe() ? Math.max(0, Math.min(1, (-offset() - railWidth()) / (fullDistance() - railWidth()))) : 0);
  let swipeCurrent: (() => boolean) | undefined, startedWithArchive = false, hapticDelivered = false;
  const closeRail = () => {
    swipeCurrent = undefined;
    swiping.set(false);
    pressed.set(false);
    offset.set(0);
    props.scroll?.releaseSwipe(closeRail);
  };
  const mutate = (kind: 'pin' | 'archive') => {
    closeRail();
    if (kind === 'pin' || !props.home || archiveAvailable()) void props.controller.mutate(props.row, kind);
  };
  cleanup(() => { mounted = false; swipeCurrent = undefined; props.scroll?.releaseSwipe(closeRail); });
  effect(() => {
    if (props.dragActive?.()) untracked(() => { closeRail(); start = 0; swiped = true; });
  });
  effect(() => {
    if (!props.home) return;
    const admitted = canFullSwipe(), limit = railWidth();
    if (!admitted) untracked(() => {
      startedWithArchive = false;
      if (offset() < -limit) offset.set(-limit);
    });
  });
  const pan = PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => props.controller.current() && !props.drag?.claimed(props.row.id) && g.numberActiveTouches === 1 && Math.abs(g.dx) > 10 && Math.abs(g.dx) > Math.abs(g.dy) && (g.dx < 0 || offset() < 0),
    onPanResponderGrant: () => {
      props.drag?.cancel();
      start = offset();
      swiped = true;
      startedWithArchive = canFullSwipe();
      hapticDelivered = false;
      pressed.set(false);
      swiping.set(true);
      props.scroll?.revealSwipe(closeRail);
      swipeCurrent = undefined;
      if (props.home && props.controller.current()) swipeCurrent = props.controller.captureWorktreeOperation().current;
    },
    onPanResponderMove: (_, g) => {
      if (props.home && (!swipeCurrent?.() || g.numberActiveTouches !== 1)) {
        closeRail();
        return;
      }
      const limit = startedWithArchive && canFullSwipe() ? fullTravel() : railWidth();
      const next = Math.max(-limit, Math.min(0, start + g.dx));
      if (startedWithArchive && canFullSwipe() && !hapticDelivered && -next >= fullDistance()) {
        hapticDelivered = true;
        Haptics.impact('medium');
      }
      offset.set(next);
    },
    onPanResponderRelease: () => {
      const admitted = !props.home || swipeCurrent?.();
      swipeCurrent = undefined;
      swiping.set(false);
      pressed.set(false);
      if (!admitted || props.drag?.claimed(props.row.id)) { closeRail(); return; }
      if (startedWithArchive && canFullSwipe() && -offset() >= fullDistance()) { mutate('archive'); return; }
      const closing = start < 0 && offset() - start > 10;
      if (!closing && offset() < -railWidth() * .35) offset.set(-railWidth());
      else closeRail();
    },
    onPanResponderTerminate: () => {
      const admitted = !props.home || swipeCurrent?.();
      swipeCurrent = undefined;
      swiping.set(false);
      pressed.set(false);
      if (admitted && start < 0) offset.set(Math.max(-railWidth(), start));
      else closeRail();
    },
  });
  async function menu() {
    if (!props.controller.current()) return;
    props.drag?.cancel();
    closeRail();
    const { id, directory } = props.row;
    const operation = props.controller.captureWorktreeOperation();
    const current = () => mounted && operation.current() && props.row.id === id && props.row.directory === directory;
    const executing = () => props.controller.running().includes(id);
    const running = () => executing() || sessionWork().running.has(id);
    const pending = () => props.controller.pending().includes(id);
    const rename = () => { title.set(props.row.title); renaming.set(current); };
    const stop = () => { if (executing()) void props.controller.mutate(props.row, 'stop'); };
    const sync = () => { if (!running()) void props.controller.syncMessages(props.row); };
    const remove = async () => {
      const confirmed = await showNativeConfirm({ title: t('sessions.sidebar.dialogs.deleteSession.title'), description: t('sessions.sidebar.dialogs.deleteSession.single', { sessionTitle: props.row.title }), actions: [{ id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' }, { id: 'delete', label: t('sessions.sidebar.dialogs.deleteSession.titleAction'), role: 'destructive' }] });
      if (confirmed.action === 'delete' && current()) void props.controller.mutate(props.row, 'delete');
    };
    if (props.showRowOptions) {
      const rowTitle = props.row.title.trim() || t('mobile.sessions.untitled');
      const items: ProjectsRowMenuItem[] = buildSessionMenuItems({
        pinned: pinned(), shared: false, unread: unread(),
        onTogglePin: () => mutate('pin'),
        onToggleRead: !props.row.parentID && !running() ? () => {
          if (!running()) (unread() ? props.controller.markViewed : props.controller.markUnread)(id);
        } : undefined,
        onRename: rename,
        onRefreshTranscript: sync, refreshTranscriptDisabled: pending() || executing(),
        onArchive: archiveAvailable() ? () => mutate('archive') : undefined,
        onDelete: () => { void remove(); },
      }).map(item => ({ ...item, disabled: item.disabled || (item.id !== 'toggleRead' && pending()) }));
      if (executing()) items.splice(items.findIndex(item => item.id === 'refreshTranscript'), 0, {
        id: 'stop', icon: 'stop-circle', labelKey: 'mobile.sessions.stopSessionAria', label: t('mobile.sessions.stopSessionAria', { title: rowTitle }),
        disabled: pending(), onClick: stop,
      });
      const result = await props.showRowOptions('session', rowTitle, items, current);
      if (!current()) return;
      items.find(item => item.id === result.action && !item.disabled && (item.id === 'toggleRead' || !pending()))?.onClick();
      return;
    }
    const result = await AlertDialog.show({ title: props.row.title, presentation: 'actionSheet', actions: [
      { id: 'rename', label: t('sessions.sidebar.session.menu.rename') }, { id: 'pin', label: pinLabel() },
      ...(props.controller.running().includes(props.row.id) ? [{ id: 'stop', label: t('mobile.sessions.stopSessionAria', { title: props.row.title }) }] : []),
      ...(!props.controller.running().includes(props.row.id) ? [{ id: 'sync', label: t('sessions.sidebar.session.menu.refreshTranscript') }] : []),
      ...(!props.home || archiveAvailable() ? [{ id: 'archive', label: t('sessions.sidebar.bulkActions.archive'), role: 'destructive' as const }] : []),
      { id: 'delete', label: t('sessions.sidebar.dialogs.deleteSession.titleAction'), role: 'destructive' },
      { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' },
    ] });
    if (!current()) return;
    if (result.action === 'pin' || result.action === 'archive') mutate(result.action);
    if (result.action === 'rename') rename();
    if (result.action === 'stop') stop();
    if (result.action === 'sync') sync();
    if (result.action === 'delete') await remove();
  }
  const rowCorners = () => {
    const corner = geometry.groupRadius - 1;
    return {
      borderTopLeftRadius: props.first ? corner : 0, borderTopRightRadius: props.first ? corner : 0,
      borderBottomLeftRadius: props.divider ? 0 : corner, borderBottomRightRadius: props.divider ? 0 : corner,
    };
  };
  return <View class={props.home ? 'overflow-hidden' : 'overflow-hidden rounded-xl'} style={props.home ? rowCorners() : undefined}
    onLayout={props.home ? event => { const next = event.bounds.size.width; if (next !== width()) width.set(next); } : undefined}>
    <If when={offset() < 0}><View class="absolute right-0 top-0 bottom-0 flex-row" style={{ width: Math.max(railWidth(), -offset()), transform: [{ translateX: Math.max(0, railWidth() + offset()) }] }}>
      <Button class="bg-accent items-center justify-center" style={{ width: actionWidth, gap: 3, opacity: 1 - fullProgress() }} disabled={props.controller.pending().includes(props.row.id)} onPress={() => mutate('pin')}><Icon name={pinned() ? 'unpin' : 'pushpin'} size={18} /><Text class="font-medium text-foreground" style={{ fontSize: 10, lineHeight: 12 }}>{pinLabel()}</Text></Button>
      <If when={!props.home || archiveAvailable()}>
         <Button class="absolute right-0 top-0 bottom-0 bg-destructive items-center justify-center"
           style={{ width: actionWidth + (Math.max(railWidth(), -offset()) - actionWidth) * fullProgress(), gap: 3, backgroundColor: props.home ? projectArchiveRailColors.background : undefined }}
          disabled={props.controller.pending().includes(props.row.id)} onPress={() => { if (!props.home || archiveAvailable()) mutate('archive'); }}>
           <Icon name="archive" size={18} color={props.home ? projectArchiveRailColors.foreground : undefined} /><Text class="font-medium text-white" style={{ fontSize: 10, lineHeight: 12 }}>{t('sessions.sidebar.bulkActions.archive')}</Text>
        </Button>
      </If>
    </View></If>
     <View {...pan.panHandlers} class={props.home ? 'flex-row items-center bg-transparent' : `flex-row items-center min-h-12 ${props.controller.attention().currentSessionID === props.row.id ? 'bg-accent' : 'bg-card'}`} style={{ transform: [{ translateX: offset() }], transitionProperty: 'transform', transitionTimingFunction: 'ease-out', transitionDuration: props.home && !swiping() && !reduceMotion() ? 150 : 0, minHeight: props.home ? homeGeometry().rowHeight : nativeDensity().forms.session.minHeight, ...(props.home && pressed() && !swiping() && !props.dragActive?.() ? homePressStyle() : {}) }}>
      <View testID={`project-session-touch-${props.dragScope ?? 'plain'}-${props.row.id}`} class="flex-1"
        onTouchStartCapture={event => props.drag?.start(props.row.id, event)} onTouchMoveCapture={event => props.drag?.move(props.row.id, event)} onTouchEndCapture={event => props.drag?.finish(props.row.id, event)} onTouchCancelCapture={() => props.drag?.cancel()}
        onMoveShouldSetResponderCapture={() => props.drag?.claimed(props.row.id) ?? false} onResponderGrant={() => props.drag?.claimed(props.row.id) ?? false}
        onResponderMove={event => props.drag?.move(props.row.id, event)} onResponderRelease={event => props.drag?.finish(props.row.id, event)} onResponderTerminate={() => props.drag?.cancel()} onResponderTerminationRequest={() => !props.drag?.claimed(props.row.id)}>
      <Button testID={`project-session-${props.row.id}`} class={props.home ? 'flex-1 flex-row items-center bg-transparent' : 'flex-1 flex-row items-center gap-2 px-3 py-3 min-h-12'} style={props.home ? { minHeight: homeGeometry().rowHeight, ...homeGeometry().sessionMain } : nativeDensity().forms.session}
        onPressDown={() => { if (!props.drag?.claimed(props.row.id)) { swiped = false; pressed.set(true); } }} onPressUp={() => pressed.set(false)} onPress={() => {
        pressed.set(false);
        if (props.drag?.consumeClick(props.row.id)) { swiped = false; return; }
         if (swiped) { swiped = false; return; } if (offset()) { closeRail(); return; } props.scroll?.dismissSwipe(); props.controller.markViewed(props.row.id); props.onOpen({ kind: 'session', ...props.row });
      }}>
        <ProjectsSessionIndicator indicator={indicator()} sessionID={props.row.id} active={props.controller.current()} />
        <View class="flex-1 min-w-0" style={{ gap: 2 * nativeDensity().scale }}>
          <View class="flex-row items-center" style={{ gap: 6 * nativeDensity().scale }}>
            <Text class={props.home ? `text-foreground ${unread() ? 'font-semibold' : 'font-medium'}` : `text-sm font-medium ${props.controller.attention().currentSessionID === props.row.id ? 'text-primary' : 'text-foreground'}`}
              style={{ numberOfLines: 1, flexShrink: 1, ...(props.home ? geometry.sessionTitle : {}) }}>{props.row.title.trim() || t('mobile.sessions.untitled')}</Text>
            <If when={props.row.changes}><Text class="shrink-0 text-muted-foreground" style={props.home ? geometry.sessionMeta : { fontSize: 12 }}>{props.row.changes}</Text></If>
          </View>
          <If when={props.subtitle} else={
            props.branch ? <View testID={`project-session-branch-${props.row.id}`} class="flex-row items-center min-w-0" style={{ gap: 4 * nativeDensity().scale, opacity: .7 }}>
              <Icon name="git-branch" size={10 * nativeDensity().scale} color={mutedIcon()} />
              <Text class="flex-1 min-w-0 text-muted-foreground" style={{ ...geometry.branch, numberOfLines: 1 }}>{props.branch}</Text>
            </View> : null
          }><Text class="text-muted-foreground" style={{ numberOfLines: 1, ...(props.home ? geometry.sessionMeta : { fontSize: 12 }) }}>{props.subtitle}</Text></If>
        </View>
        <If when={props.row.updated > 0}><Text class="shrink-0 text-muted-foreground" style={props.home ? geometry.sessionMeta : { fontSize: 12 }}>{relative(props.row.updated)}</Text></If>
      </Button>
      </View>
      <Button testID={`project-session-menu-${props.row.id}`} class={props.home ? 'shrink-0 rounded-full items-center justify-center' : 'min-h-11 min-w-9 items-center justify-center'} style={props.home ? { width: 36, height: 36, marginRight: 4 * nativeDensity().scale } : undefined}
        accessibilityLabel={t('sessions.sidebar.session.menu.label')} onPress={() => { void menu(); }}><Icon name="more-2" size={props.home ? 14 : 16} color={props.home ? mutedIcon() : undefined} /></Button>
    </View>
    {props.home && props.divider ? <View style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 1, pointerEvents: 'none', backgroundColor: projectHomeDivider(token('foreground'), colorScheme() === 'dark', 'row') }} /> : null}
    <Sheet open={renaming()?.() === true} closeOnSwipe={!props.controller.pending().includes(props.row.id)} closeOnEscape={!props.controller.pending().includes(props.row.id)} closeOnBackdropPress={!props.controller.pending().includes(props.row.id)} onOpenChange={event => { if (!event.open && !props.controller.pending().includes(props.row.id)) renaming.set(null); }} popupClass="bg-background rounded-t-3xl p-5 gap-3">
      <Text class="text-lg font-semibold text-foreground">{t('sessions.sidebar.session.menu.rename')}</Text>
      <Input class={field} style={nativeDensity().settings.field} value={title()} onChange={event => title.set(event.value)} accessibilityLabel={t('sessions.sidebar.session.menu.rename')} />
      <If when={props.controller.error()}><Text class="text-sm text-destructive">{props.controller.error()}</Text></If>
      <Button class={action} disabled={!title().trim() || props.controller.pending().includes(props.row.id)} onPress={() => { void (async () => { if (renaming()?.() && await props.controller.mutate(props.row, 'rename', title())) renaming.set(null); })(); }}><Text class="text-foreground">{t('sessions.sidebar.session.rename.save')}</Text></Button>
      <Button class={quiet} style={nativeDensity().forms.quiet} disabled={props.controller.pending().includes(props.row.id)} onPress={() => { void (async () => { if (renaming()?.() && await props.controller.smartTitle(props.row)) renaming.set(null); })(); }}><Icon name="pencil-ai" size={18} /><Text class="text-foreground">{t('sessions.sidebar.session.rename.smartTitle')}</Text></Button>
      <Button class={quiet} style={nativeDensity().forms.quiet} disabled={props.controller.pending().includes(props.row.id)} onPress={() => renaming.set(null)}><Text class="text-muted-foreground">{t('gitView.common.cancel')}</Text></Button>
    </Sheet>
  </View>;
}

const paginationStyle = (divider: boolean) => ({
  ...homeGeometry().pagination,
  ...(divider ? { borderTopWidth: 1, borderColor: projectHomeDivider(token('foreground'), colorScheme() === 'dark') } : {}),
});

function DirectoryRows(props: { directory: string; controller: Controller; scroll: ProjectsScroll; onOpenChat: ProjectsNavigation['onOpenChat']; home?: boolean; embedded?: boolean }) {
  const count = () => props.controller.visibleCount(props.directory);
  const rows = () => props.controller.byDirectory().get(props.directory) ?? [];
  const visible = () => {
    const running = new Set([...props.controller.running(), ...sessionWork().running]), currentID = props.controller.attention().currentSessionID;
    return rows().filter((row, index) => index < count() || running.has(row.id) || currentID === row.id);
  };
  return <View class={props.home ? 'gap-0' : 'gap-1'} style={props.home ? !props.embedded ? homeGroupStyle() : undefined : nativeDensity().forms.rowGap}>
    <Each of={[props.directory]}>{scope => <ProjectsSessionGroup controller={props.controller} scope={scope()} rows={visible} scroll={props.scroll} onOpen={props.onOpenChat} home={props.home} />}</Each>
    <If when={count() > 3 && rows().length > 3}><Button testID={`projects-fewer-${props.directory}`} class={props.home ? 'flex-row items-center' : quiet} style={props.home ? paginationStyle(rows().length > 0) : nativeDensity().forms.quiet} onPress={() => props.controller.showFewer(props.directory)}><Text class={props.home ? 'flex-1 font-medium text-muted-foreground' : 'text-sm text-muted-foreground'} style={props.home ? { numberOfLines: 1, fontSize: 12, lineHeight: 16 } : undefined}>{t('sessions.sidebar.group.showFewer')}</Text><If when={!!props.home}><Icon name="arrow-up-s" size={16} /></If></Button></If>
    <If when={rows().length > count() || props.controller.buckets()[props.directory]?.hasMore || !props.controller.buckets()[props.directory]}>
      <Button testID={`projects-more-${props.directory}`} class={props.home ? 'flex-row items-center' : quiet} style={props.home ? paginationStyle(rows().length > 0 && !(count() > 3 && rows().length > 3)) : nativeDensity().forms.quiet} disabled={props.controller.pending().includes(props.directory)} onPress={() => props.controller.showMore(props.directory)}><Text class={props.home ? 'flex-1 font-medium text-muted-foreground' : 'text-sm text-muted-foreground'} style={props.home ? { numberOfLines: 1, fontSize: 12, lineHeight: 16 } : undefined}>{t('sessions.sidebar.group.showMore')}</Text><If when={!!props.home}><Icon name="arrow-right-s" size={16} /></If></Button>
    </If>
  </View>;
}

function sessionBranchLabel(row: ProjectSession): string | null {
  const metadata = readSessionWorktreeMetadata(row);
  if (!metadata || normalizePath(row.directory) !== normalizePath(metadata.path)) return null;
  return formatWorktreeFooterLabel({
    ...metadata,
    branch: metadata.branch ?? '',
    name: metadata.name ?? '',
    label: metadata.branch ?? metadata.name ?? metadata.path,
  });
}

function ProjectHomeRows(props: { project: Project; controller: Controller; scroll: ProjectsScroll; onOpen: ProjectsNavigation['onOpenChat']; showRowOptions: ShowRowOptions }) {
  const { controller } = props;
  const pageKey = () => `project:${props.project.id}`;
  const limit = () => controller.visibleCount(pageKey());
  const scope = () => normalizePath(props.project.path) || props.project.id;
  const rows = computed(() => orderedProjectSessions(controller.projectOwnership().sessionsByProject.get(props.project.id) ?? [], scope(), controller.order(), controller.pins()));
  const visible = computed(() => {
    const running = new Set([...controller.running(), ...sessionWork().running]), currentID = controller.attention().currentSessionID;
    return rows().filter((row, index) => index < limit() || running.has(row.id) || currentID === row.id);
  });
  const branch = (row: ProjectSession) => normalizePath(row.directory) !== scope() ? controller.branchLabel(row) : null;
  const pageable = computed(() => {
    const directories = new Map(getWorkspacePaths(props.project).map(directory => [directory, directory]));
    for (const row of rows()) directories.set(normalizePath(row.directory), row.directory);
    const buckets = controller.buckets();
    return [...directories.values()].filter(directory => !buckets[directory] || buckets[directory].hasMore);
  });
  const pending = () => pageable().some(directory => controller.pending().includes(directory));
  const showFewer = () => limit() > 3 && rows().length > 3;
  const showMore = () => visible().length < rows().length || pageable().length > 0;
  function more() {
    if (!controller.current() || pending()) return;
    const next = limit() + 7;
    controller.setVisibleCount(pageKey(), next);
    if (rows().length < next) for (const directory of pageable().slice(0, 2)) void controller.loadDirectory(directory);
  }
  return <If when={rows().length > 0 || pageable().length > 0} else={
    <Text class="px-3 py-3 text-muted-foreground" style={geometry.meta}>{t('mobile.sessions.empty.noSessionsTitle')}</Text>
  }>
    <View style={homeGroupStyle()}>
      <ProjectsSessionGroup controller={controller} scope={scope()} projectID={props.project.id} rows={visible} scroll={props.scroll} onOpen={props.onOpen} branch={branch} pagination={showFewer() || showMore()} showRowOptions={props.showRowOptions} home />
      <If when={showFewer()}><Button testID={`projects-fewer-${scope()}`} class="flex-row items-center" style={paginationStyle(false)} activeStyle={homePressStyle()} onPress={() => controller.showFewer(pageKey())}>
        <Text class="flex-1 font-medium text-muted-foreground" style={{ ...geometry.title, numberOfLines: 1 }}>{t('sessions.sidebar.group.showFewer')}</Text>
        <Icon name="arrow-right-s" size={geometry.chevron} color={mutedIcon()} />
      </Button></If>
      <If when={showMore()}><Button testID={`projects-more-${scope()}`} class="flex-row items-center" style={paginationStyle(false)} activeStyle={homePressStyle()}
        disabled={pending()} accessibilityHint={pending() ? t('common.loading') : undefined} onPress={more}>
        <Text class="flex-1 font-medium text-muted-foreground" style={{ ...geometry.title, numberOfLines: 1 }}>{t('sessions.sidebar.group.showMore')}</Text>
        <If when={pending()}><Text class="text-muted-foreground" accessible={false}>…</Text></If>
        <Icon name="arrow-right-s" size={geometry.chevron} color={mutedIcon()} />
      </Button></If>
    </View>
  </If>;
}

// Serialize device-local reads/writes across remounts of the same project's Home.
const projectCollapseLanes = new Map<string, Promise<void>>();
function ProjectCollapsePreference(props: { collapsed: { (): string[]; set(value: string[]): void }; controller: Controller }) {
  const connection = app.connection();
  if (!connection) return null;
  const { id, url, authorizationID } = connection;
  const key = `yuri.mobile.project-collapse:${encodeURIComponent(JSON.stringify([id, authorizationID ?? null]))}`;
  let disposed = false, reading = false, loaded = false;
  let displayed = props.collapsed();
  const changes = new Map<string, boolean>();
  const samePageHost = () => {
    const selected = app.connection();
    return !disposed && selected?.id === id && selected.url === url && selected.authorizationID === authorizationID;
  };
  const enqueue = (work: () => Promise<void>) => {
    const operation = (projectCollapseLanes.get(key) ?? Promise.resolve()).then(work).catch(() => {});
    projectCollapseLanes.set(key, operation);
    void operation.then(() => { if (projectCollapseLanes.get(key) === operation) projectCollapseLanes.delete(key); });
  };
  const save = () => {
    const serialized = JSON.stringify(displayed);
    enqueue(() => Storage.setItem(key, serialized));
  };
  effect(() => {
    const current = props.controller.current(), next = props.collapsed();
    untracked(() => {
      if (!samePageHost()) return;
      if (next !== displayed) {
        const before = new Set(displayed), after = new Set(next);
        for (const projectID of before) if (!after.has(projectID)) changes.set(projectID, false);
        for (const projectID of after) if (!before.has(projectID)) changes.set(projectID, true);
        displayed = next;
        if (loaded) { save(); changes.clear(); }
      }
      if (!current || loaded || reading) return;
      reading = true;
      enqueue(async () => {
        try {
          if (!samePageHost()) return;
          const raw = await Storage.getItem(key);
          if (!samePageHost()) return;
          const value: unknown = raw === null ? [] : JSON.parse(raw);
          if (!Array.isArray(value) || value.some(id => typeof id !== 'string')) return;
          const restored = new Set<string>(value);
          for (const [projectID, collapsed] of changes) {
            if (collapsed) restored.add(projectID);
            else restored.delete(projectID);
          }
          loaded = true;
          displayed = [...restored];
          props.collapsed.set(displayed);
          if (changes.size > 0) { save(); changes.clear(); }
        } finally { reading = false; }
      });
    });
  });
  cleanup(() => { disposed = true; });
  return null;
}

const taskFilters = [
  { id: 'active', label: 'mobile.tasks.status.active', icon: 'list-check-2' },
  { id: 'unread', label: 'sessions.sidebar.session.swipe.markUnread', icon: 'mail' },
  { id: 'archived', label: 'sessions.sidebar.task.shelf.settled', icon: 'inbox-archive' },
] as const;
type TaskFilter = typeof taskFilters[number]['id'];
const taskPageSize = 30;
const taskArchiveKey = (row: ProjectSession) => JSON.stringify([row.id, row.directory]);

export type TaskListViewport = {
  measure: () => ReturnType<ScrollRef['measure']> | undefined;
  onScroll?: (event: ScrollEvent) => void;
};

export function ProjectsTaskList(props: { active: boolean; controller: Controller; filter: TaskFilter; onFilter?: (filter: TaskFilter) => void; onOpen: ProjectsNavigation['onOpenChat']; selected?: (target: ChatTarget) => boolean; onArchive?: () => void; onNewSession?: () => void; archiveRefresh?: number; inset?: number; viewport: TaskListViewport; remote?: RemoteList; onOpenRemoteSession?: RemoteProjectNavigation['onOpenRemoteSession']; hideEmpty?: boolean }) {
  const { controller } = props;
  const archiveLane = createPageOperations(() => props.active && props.filter === 'archived');
  const taskLane = createPageOperations(() => props.active);
  const revealed = signal<string | null>(null);
  const archives = signal<Page | null>(null), archiveBusy = signal(false), archiveFailure = signal<'refresh' | 'more' | null>(null);
  const restoring = signal<string | null>(null), retryRestore = signal<ReadonlySet<string>>(new Set());
  const restoreArchived = createSettingsArchiveRestore(async () => { throw new Error('page_operation_stale'); }, () => false);
  const taskLimit = signal(taskPageSize), archiveLimit = signal(taskPageSize);
  const windowLimit = () => props.filter === 'archived' ? archiveLimit() : taskLimit();
  archiveLane.onRetire(() => {
    archiveBusy.set(false);
    restoring.set(null);
    restoreArchived.replaceLane(null);
  });
  effect(() => { restoreArchived.replaceLane(archiveLane.operation()); });

  async function restoreArchive(row: ProjectSession) {
    const operation = archiveLane.operation();
    const key = taskArchiveKey(row);
    if (!operation?.current() || archiveBusy() || restoring() || !row.archived) return;
    if (!archives()?.sessions.some(session => session.id === row.id && session.directory === row.directory)) return;
    restoring.set(key);
    retryRestore.set(new Set([...retryRestore(), key]));
    try {
      await restoreArchived(row);
      if (!operation.current()) return;
      const page = archives();
      if (!page) return;
      archives.set({ ...page, sessions: page.sessions.filter(session => session.id !== row.id || session.directory !== row.directory) });
      const next = new Set(retryRestore()); next.delete(key); retryRestore.set(next);
    } catch {
      // The existing restore owner keeps uncertain writes for exact read-back on retry.
    } finally {
      if (operation.current()) restoring.set(null);
    }
  }
  async function loadArchive(reset: boolean) {
    const operation = archiveLane.operation();
    if (!operation?.current() || archiveBusy() || restoring()) return;
    const cursor = reset ? null : archives()?.cursor;
    if (!reset && !cursor) return;
    archiveBusy.set(true);
    try {
      const page = projectsSessionPage(await operation.request(`/api/session?limit=${taskPageSize}&archived=true${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`));
      if (!operation.current()) return;
      if (page.sessions.some(row => !row.archived) || (cursor && page.cursor === cursor)) throw new Error('Invalid archived session page');
      const prior = archives()?.sessions ?? [];
      const retained = reset ? prior.filter(row => retryRestore().has(taskArchiveKey(row))) : prior;
      archives.set({ sessions: merge(retained, page.sessions), cursor: page.cursor });
      archiveFailure.set(null);
      if (!reset) archiveLimit.set(archiveLimit() + taskPageSize);
    } catch {
      if (operation.current()) archiveFailure.set(reset ? 'refresh' : 'more');
    } finally {
      if (operation.current()) archiveBusy.set(false);
    }
  }
  // Covering the homepage or switching filters retires I/O, but does not replace the displayed page.
  let refreshed = props.archiveRefresh;
  effect(() => {
    const revision = props.archiveRefresh;
    if (!archiveLane.current()) return;
    untracked(() => {
      if (revision !== refreshed || (!archives() && !archiveFailure())) {
        refreshed = revision;
        void loadArchive(true);
      }
    });
  });

  const taskBlocking = computed(() => controller.attention().blockingByDirectory);
  const taskUnread = computed(() => controller.attention().unseenBySession);
  let displayRows: ProjectSession[] = [];
  const rows = computed(() => {
    if (!props.active) return displayRows;
    const filter = props.filter, sessions = controller.sessions(), buckets = controller.buckets(), indexReady = controller.indexReady();
    const blockingByDirectory = taskBlocking();
    const unseenBySession = filter === 'unread' ? taskUnread() : undefined;
    const pinned = new Set(controller.pins()), running = new Set([...controller.running(), ...sessionWork().running]);
    const active: ProjectSession[] = [], pinnedRows: ProjectSession[] = [], settled: ProjectSession[] = [];
    const pendingRequests = new Set<string>();
    for (const row of sessions) {
      const { hasPendingQuestion, hasPendingPermission } = readProjectsBlocking(blockingByDirectory, row.directory, row.id);
      const blocked = hasPendingQuestion || hasPendingPermission, unread = (unseenBySession?.[row.id] ?? 0) > 0;
      const live = blocked || running.has(row.id);
      if (pinned.has(row.id)) {
        if (filter === 'active' || (filter === 'unread' && unread)) pinnedRows.push(row);
        continue;
      }
      const indexed = buckets[row.directory]?.indexed;
      if (!live && (indexed ? !indexed.has(row.id) : indexReady)) continue;
      const settledAt = indexed?.get(row.id);
      if (!live && settledAt) {
        if (filter === 'archived') settled.push(row.settledAt === settledAt ? row : { ...row, settledAt });
        continue;
      }
      if (filter === 'archived' || (filter === 'unread' && !unread)) continue;
      if (blocked) pendingRequests.add(row.id);
      active.push(row);
    }
    const byActivity = (a: ProjectSession, b: ProjectSession) => (b.activity ?? b.updated) - (a.activity ?? a.updated);
    if (filter === 'archived') {
      displayRows = merge(settled, archives()?.sessions ?? []).sort((a, b) =>
        (b.archivedAt ?? b.settledAt ?? 0) - (a.archivedAt ?? a.settledAt ?? 0) || byActivity(a, b));
    } else {
      active.sort((a, b) => Number(pendingRequests.has(b.id)) - Number(pendingRequests.has(a.id)) || byActivity(a, b));
      displayRows = [...orderedProjectSessions(pinnedRows, '__pinned__', controller.order(), [...pinned]), ...active];
    }
    return displayRows;
  });
  const remotePage = computed(() => props.active && props.remote?.entries().find(entry => {
    const state = props.remote!.state(entry.key);
    return state.online && !state.loading && state.hasMore;
  }));
  const taskRows = computed(() => {
    const filter = props.filter, pins = new Set(controller.pins()), requests = taskBlocking();
    const local = rows().map(row => {
      const blocked = readProjectsBlocking(requests, row.directory, row.id);
      return { key: taskArchiveKey(row), id: row.id, local: row, remote: undefined, pinned: pins.has(row.id),
        pending: blocked.hasPendingQuestion || blocked.hasPendingPermission, created: row.created ?? 0, activity: row.activity ?? row.updated,
        archivedAt: row.archivedAt ?? row.settledAt ?? 0 };
    });
    const remote = (props.active ? props.remote?.taskRows() ?? [] : []).filter(item => item.row.archived === (filter === 'archived') && (filter !== 'unread' || item.unread))
      .map(item => ({ key: item.key, id: item.key, local: undefined, remote: item, pinned: item.pinned, pending: false,
        created: item.row.created, activity: item.row.activity, archivedAt: item.row.archivedAt }));
    if (!remote.length) return local;
    const order = new Map(controller.order()?.sessionOrderByScope.__pinned__?.map((id, index) => [id, index]));
    return [...local, ...remote].sort((a, b) => {
      if (filter === 'archived') return b.archivedAt - a.archivedAt || b.activity - a.activity;
      if (a.pinned && b.pinned) return (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || b.created - a.created;
      return Number(b.pinned) - Number(a.pinned) || Number(b.pending) - Number(a.pending) || b.activity - a.activity;
    });
  });
  const display = computed(() => taskRows().slice(0, windowLimit()));
  const visible = computed(() => display().flatMap(item => item.local ? [item.local] : []));
  const hasMore = () => taskRows().length > windowLimit() || (props.filter === 'archived' && !!archives()?.cursor && !archiveFailure()) || !!remotePage();
  const remoteLoading = () => !!props.active && !!props.remote?.entries().some(entry => props.remote!.state(entry.key).loading);
  function loadMore() {
    if (!props.active || !controller.current() || !hasMore()) return;
    const limit = props.filter === 'archived' ? archiveLimit : taskLimit;
    if (taskRows().length > limit()) limit.set(limit() + taskPageSize);
    else if (props.filter === 'archived' && archives()?.cursor && !archiveFailure()) void loadArchive(false);
    else { const next = remotePage(); if (next) void props.remote?.more(next.key); }
  }
  const viewport = props.viewport;
  viewport.onScroll = event => {
    if (event.offset.y >= 0 && event.size.height > 0 && event.contentSize.height - event.offset.y - event.size.height <= 24) void checkEndReached();
  };
  let endMarker: ViewRef | undefined;
  let measuringEnd = false;
  cleanup(() => { viewport.onScroll = undefined; endMarker = undefined; });
  async function checkEndReached() {
    if (measuringEnd || !endMarker || !props.active || archiveBusy() || !hasMore()) return;
    const marker = endMarker, filter = props.filter;
    measuringEnd = true;
    const [end, frame] = await Promise.all([marker.measure(), viewport.measure()]).finally(() => { measuringEnd = false; });
    if (marker !== endMarker || filter !== props.filter || !end || !frame || !frame.bounds.size.height) return;
    const bottom = frame.pagePosition.y + frame.bounds.size.height;
    if (end.pagePosition.y >= frame.pagePosition.y && end.pagePosition.y <= bottom) loadMore();
  }
  const projects = computed(() => new Map(app.projects().map(project => [project.id, project])));
  const projectsByPath = computed(() => new Map(app.projects().flatMap(project => getWorkspacePaths(project).map(path => [normalizePath(path), project] as const))));
  const taskProjects = computed(() => {
    const ownership = controller.projectOwnership();
    return visible().map(row => {
      const owner = ownership.bySessionId.get(row.id);
      const project = owner ? projects().get(owner.projectId) : projectsByPath().get(normalizePath(row.directory));
      const checkout = controller.checkoutFor(row.directory);
      const linkedBranch = controller.branchLabel(row);
      const rootPath = project && !checkout && !linkedBranch && owner?.kind !== 'worktree'
        && normalizePath(owner?.scopeDirectory ?? row.directory) === normalizePath(project.path) ? project.path : undefined;
      return { key: taskArchiveKey(row), project, checkout, linkedBranch, rootPath };
    });
  });
  const branchDemand = computed(() => !props.active ? '' : JSON.stringify([...new Set(taskProjects().flatMap(({ rootPath }) =>
    rootPath ? [rootPath] : []))].sort()));
  effect(() => {
    const demand = branchDemand();
    props.archiveRefresh;
    if (!demand || !taskLane.current()) return;
    untracked(() => {
      for (const directory of JSON.parse(demand) as string[]) void controller.loadTaskProjectGit(directory);
    });
  });
  const metadata = computed(() => new Map(taskProjects().map(({ key, project, checkout, linkedBranch, rootPath }) => {
    const status = rootPath ? controller.taskProjectGit(rootPath) : undefined;
    const candidate = (linkedBranch ?? status?.branch)?.trim();
    const branch = checkout ? linkedBranch ?? checkout.branch ?? undefined
      : candidate && candidate !== 'HEAD' && candidate !== project?.name ? candidate : undefined;
    return [key, {
      project: project?.name || t('sessions.sidebar.task.unassigned'),
      projectIcon: project?.icon,
      projectColor: project?.color,
      projectMark: project,
      branch,
      branchState: branch || checkout || (project && !rootPath) ? null : !project || status?.isGitRepository === false ? 'no-git' as const : 'loading' as const,
      pathLabel: project && status?.isGitRepository === false && !branch ? project.path.replace(/\/+$/, '') || '/' : undefined,
      multiPath: !!project && getWorkspacePaths(project).length > 1,
    }];
  })));
  const live = computed(() => new Set([...controller.running(), ...sessionWork().running]));
  const executing = computed(() => new Set([...controller.running(), ...sessionWork().executing]));
  function taskStartedAt(row: ProjectSession): number | undefined {
    const work = sessionWork();
    const liveStart = work.executionStartedAt.get(row.id);
    if (liveStart !== undefined) return liveStart;
    if (executing().has(row.id)) {
      const bucket = controller.buckets()[row.directory];
      const indexed = bucket?.indexed?.has(row.id) ? bucket.indexedRunStarts?.get(row.id) : readRemoteTaskRunStartedAt(row);
      if (indexed != null) return indexed;
    }
    return work.runStartedAt.get(row.id);
  }
  const pins = computed(() => new Set(controller.pins()));
  const current = () => taskLane.current() && controller.current();
  const isArchived = () => props.filter === 'archived';
  const isUnread = (row: ProjectSession) => (controller.attention().unseenBySession[row.id] ?? 0) > 0;
  const blocking = (row: ProjectSession) => readProjectsBlocking(controller.attention().blockingByDirectory, row.directory, row.id);
  function taskActions(row: ProjectSession): TaskRailAction[] {
    const actions: TaskRailAction[] = [];
    const pending = controller.pending(), running = live().has(row.id), pinned = pins().has(row.id);
    if (!row.parentID && !running) {
      const unread = isUnread(row);
      actions.push({ id: 'read', icon: unread ? 'mail-open' : 'mail', label: unread ? 'sessions.sidebar.session.swipe.markRead' : 'sessions.sidebar.session.swipe.markUnread',
        accessibilityLabel: unread ? 'sessions.sidebar.session.menu.markRead' : 'sessions.sidebar.session.menu.markUnread' });
    }
    if (!isArchived()) actions.push({ id: 'pin', icon: pinned ? 'unpin' : 'pushpin', label: pinned ? 'sessions.sidebar.session.menu.unpin' : 'sessions.sidebar.session.menu.pin', disabled: pending.includes(row.id) });
    if (row.archived) {
      const retry = retryRestore().has(taskArchiveKey(row));
      actions.push({ id: 'restore', icon: retry ? 'refresh' : 'undo-2', label: retry ? 'layout.browserProvider.retry' : 'sessions.sidebar.session.menu.unsettle', disabled: !archiveLane.current() || archiveBusy() || !!restoring(), fullSwipe: !retry });
    } else if (controller.taskSettleSupported() && controller.buckets()[row.directory]?.indexed?.has(row.id)) {
      const settle = !isArchived(), retry = controller.taskSettlements().has(row.id);
      const { hasPendingQuestion, hasPendingPermission } = blocking(row);
      if (retry || !settle || (!running && !hasPendingQuestion && !hasPendingPermission)) {
        actions.push({ id: 'settle', icon: retry ? 'refresh' : settle ? 'inbox-archive' : 'undo-2',
          label: retry ? 'layout.browserProvider.retry' : settle ? 'sessions.sidebar.bulkActions.archive' : 'sessions.sidebar.session.menu.unsettle',
          destructive: settle, disabled: pending.includes(row.id) || pending.some(id => id.startsWith('task-settle:')), fullSwipe: !retry });
      }
    }
    return actions;
  }
  function runTaskAction(row: ProjectSession, id: TaskRailAction['id']) {
    if (!current() || !taskActions(row).some(action => action.id === id && !action.disabled)) return;
    if (id === 'pin') void controller.mutate(row, 'pin');
    if (id === 'read') (isUnread(row) ? controller.markViewed : controller.markUnread)(row.id);
    if (id === 'restore') void restoreArchive(row);
    if (id === 'settle') void controller.changeTaskSettlement(row, !isArchived());
  }
  const viewRevision = signal(0);
  const menu = signal<{ row: ProjectSession; revision: number; operation: NonNullable<ReturnType<typeof taskLane.operation>> } | null>(null);
  type Target = NonNullable<ReturnType<typeof menu>>;
  const menuOpen = signal(false), menuHeight = signal(0), renaming = signal<Target | null>(null), draft = signal('');
  let picked: (() => void) | undefined;
  const targetRow = (target: Target) => target.operation.current() && target.revision === viewRevision()
    ? visible().find(row => taskArchiveKey(row) === taskArchiveKey(target.row) && row.archived === target.row.archived)
    : undefined;
  const closeMenu = () => { picked = undefined; menuOpen.set(false); };
  effect(() => {
    props.filter;
    untracked(() => { viewRevision.set(viewRevision() + 1); revealed.set(null); closeMenu(); renaming.set(null); });
  });
  taskLane.onRetire(() => { revealed.set(null); closeMenu(); renaming.set(null); });
  function openMenu(row: ProjectSession) {
    const operation = taskLane.operation();
    if (!operation?.current() || menu()) return;
    revealed.set(null);
    menu.set({ row, revision: viewRevision(), operation });
    menuHeight.set(rowMenuContentHeight(menuItems())); menuOpen.set(true);
  }
  const menuItems = computed(() => {
    const target = menu(), row = target && targetRow(target);
    if (!target || !row) return [];
    const actions = taskActions(row), pin = actions.find(item => item.id === 'pin'), read = actions.find(item => item.id === 'read');
    const archive = actions.find(item => item.id === 'settle' || item.id === 'restore');
    const run = (id: TaskRailAction['id']) => () => { const next = targetRow(target); if (next) runTaskAction(next, id); };
    const pending = controller.pending().includes(row.id), archived = isArchived(), running = controller.running().includes(row.id);
    const archiveItem: MobileMenuItem[] = archive ? [{ id: archive.id, icon: archive.icon, disabled: archive.disabled, onClick: run(archive.id), labelKey: archive.label }] : [];
    return buildSessionMenuItems({
      // The Web V2 public-session gate is off. Native message-text sharing is a different operation.
      pinned: pins().has(row.id), shared: false, unread: isUnread(row),
      onTogglePin: pin && run('pin'), onToggleRead: read && run('read'),
      onRename: !archived ? () => { const next = targetRow(target); if (next) { draft.set(next.title); renaming.set(target); } } : undefined,
      onRefreshTranscript: !archived ? () => { const next = targetRow(target); if (next) void controller.syncMessages(next); } : undefined,
      refreshTranscriptDisabled: pending || running,
      onDelete: !archived ? () => { void (async () => {
        const next = targetRow(target);
        if (!next) return;
        const result = await showNativeConfirm({ title: t('sessions.sidebar.dialogs.deleteSession.title'), description: t('sessions.sidebar.dialogs.deleteSession.single', { sessionTitle: next.title }), actions: [{ id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' }, { id: 'delete', label: t('sessions.sidebar.dialogs.deleteSession.titleAction'), role: 'destructive' }] });
        const latest = targetRow(target);
        if (latest && result.action === 'delete') void controller.mutate(latest, 'delete');
      })(); } : undefined,
    }).map(item => ({ ...item, disabled: item.disabled || (item.id === 'pin' ? pin?.disabled : item.id === 'rename' || item.id === 'delete' ? pending : false) }))
      .flatMap<MobileMenuItem>(item => item.id === 'delete' ? [...archiveItem, item] : [item])
      .concat(archived ? archiveItem : []);
  });
  const renameRow = () => { const target = renaming(); return target ? targetRow(target) : undefined; };
  const renameBusy = () => controller.pending().includes(renameRow()?.id ?? '');
  const shelfReady = () => controller.indexReady() && !controller.loading() && !controller.error() && !app.notificationCatalog().sessionIssues;
  const allDone = computed(() => props.active && props.filter === 'active' && shelfReady() && rows().every(row => pins().has(row.id)));
  return <View testID="projects-task-view" class="flex-col" style={{ gap: 8 }}>
    <If when={controller.deleteBatches().length > 0 || controller.archiveFailures().length > 0}><ProjectsMutationRecovery controller={controller} /></If>
    <If when={props.onFilter}><View class="flex-row items-center" accessibilityLabel={t('mobile.tasks.status.aria')}>
      <Each of={taskFilters}>{(option, index) => <Button testID={`projects-task-filter-${option().id}`} class="relative flex-1 flex-row items-center justify-center gap-1 active:bg-accent"
        style={{ height: 36 }} selected={props.filter === option().id} accessibilityLabel={t(option().label)} onPress={() => { revealed.set(null); props.onFilter?.(option().id); }}>
        <If when={index() > 0}><View class="absolute left-0 bg-foreground" style={{ width: 1, height: 12, top: 12, opacity: .14, pointerEvents: 'none' }} /></If>
        <Icon name={option().icon} size={14} color={String(token(props.filter === option().id ? 'foreground' : 'muted-foreground'))} />
        <Text class={props.filter === option().id ? 'text-foreground font-medium' : 'text-muted-foreground'} style={{ flexShrink: 1, fontSize: 12, lineHeight: 16, numberOfLines: 1 }}>{t(option().label)}</Text>
      </Button>}</Each>
    </View></If>
    <View class="flex-col" style={{ marginHorizontal: -(props.inset ?? geometry.pageInset) }}>
      <Each of={display()} key={item => item.key}>{item => {
        if (item().remote && props.remote && props.onOpenRemoteSession) return <RemoteProjectCard entry={item().remote!.entry}
          list={props.remote} taskRow={item().remote!.row} onOpenRemoteSession={props.onOpenRemoteSession}
          revealed={revealed()} onReveal={value => revealed.set(value)}
          selected={target => props.selected?.({ kind: 'session', id: target.sessionId, title: target.title, directory: target.directory, remote: target }) === true} />;
        const row = () => item().local!;
        const details = () => metadata().get(taskArchiveKey(row()));
        const actions = computed(() => taskActions(row()));
        const identity = () => `${props.filter}:${taskArchiveKey(row())}:${row().archived}`;
        const target = () => ({ kind: 'session' as const, id: row().id, title: row().title, directory: row().directory });
        return <ProjectsTaskCard id={row().id} identity={identity()} title={row().title || t('mobile.sessions.untitled')} project={details()?.project}
          projectIcon={details()?.projectIcon} projectColor={details()?.projectColor} projectMark={details()?.projectMark}
          branch={details()?.branch} branchState={details()?.branchState} pathLabel={details()?.pathLabel} multiPath={details()?.multiPath} activity={relative(row().activity ?? row().updated)}
          startedAt={taskStartedAt(row())} observedRunningAt={controller.taskRunObservedAt().get(row().id)}
          indicator={resolveMobileSessionIndicator({ ...blocking(row()), running: live().has(row().id), unread: isUnread(row()) })} unread={isUnread(row())} pinned={pins().has(row().id)}
          actions={actions()} current={current()} selected={props.selected?.(target())} revealed={revealed()} onReveal={value => revealed.set(value)}
          onMenu={() => openMenu(row())} onAction={id => runTaskAction(row(), id)} onSelect={() => {
            if (!current()) return;
            if (!row().archived) controller.markViewed(row().id);
            props.onOpen(target());
          }} />;
      }}</Each>
    </View>
    <ProjectsRowMenu open={menuOpen()} title={menu()?.row.title || t('mobile.sessions.untitled')} contentHeight={menuHeight()} items={menuItems()}
      onDismiss={closeMenu} onClose={() => { const run = picked; picked = undefined; menu.set(null); run?.(); }}
      onPick={item => { if (menuOpen() && !item.disabled) { picked = item.onClick; menuOpen.set(false); } }} />
    <Sheet open={!!renaming()} onOpenChange={event => { if (!event.open && !renameBusy()) renaming.set(null); }} closeOnSwipe={!renameBusy()} closeOnBackdropPress={!renameBusy()} closeOnEscape={!renameBusy()} popupClass="bg-background p-5 gap-3">
      <Text class="text-lg font-semibold text-foreground">{t('sessions.sidebar.session.menu.rename')}</Text>
      <Input value={draft()} class={field} accessibilityLabel={t('sessions.sidebar.session.menu.rename')} onChange={event => draft.set(event.value)} />
      <Button class={action} disabled={!draft().trim() || renameBusy()} onPress={() => { void (async () => { const row = renameRow(); if (row && await controller.mutate(row, 'rename', draft())) renaming.set(null); })(); }}><Text class="text-foreground">{t('sessions.sidebar.session.rename.save')}</Text></Button>
      <Button class={quiet} disabled={renameBusy()} onPress={() => { void (async () => { const row = renameRow(); if (row && await controller.smartTitle(row)) renaming.set(null); })(); }}><Text class="text-foreground">{t('sessions.sidebar.session.rename.smartTitle')}</Text></Button>
    </Sheet>
    <If when={props.active && (isArchived() ? archiveBusy() : !display().length && (controller.loading() || remoteLoading()))}>
      <View testID="projects-task-loading" class="min-h-8 items-center justify-center" role="progressbar" accessibilityLabel={t('common.loading')}>
        <View accessibilityElementsHidden class={props.active && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="loader-4" size={18} color={token('muted-foreground')} /></View>
      </View>
    </If>
    <If when={props.filter === 'archived' && archiveFailure()}><Button testID="projects-task-archive-retry" class={quiet}
      disabled={archiveBusy() || !!restoring()}
      onPress={() => { void loadArchive(archiveFailure() !== 'more'); }}><Text class="text-foreground">{t('layout.browserProvider.retry')}</Text></Button></If>
    <If when={!props.hideEmpty && allDone() && !display().some(item => item.remote && !item.pinned) && !remoteLoading() && !remotePage()}><ProjectsTasksEmpty onNewSession={props.onNewSession} disabled={!current()} /></If>
    <If when={props.filter !== 'active' && !display().length && !remoteLoading() && !remotePage() && (props.filter === 'archived' ? archives() && !archiveFailure() && !archiveBusy() : shelfReady())}>
      <ProjectsTasksEmpty filtered />
    </If>
    <If when={props.filter === 'archived' && props.onArchive}><Button class={quiet} onPress={() => props.onArchive?.()}><Text class="text-foreground">{t('settings.yuri.archivedSessions.actions.view')}</Text></Button></If>
    <If when={props.active && hasMore() && !archiveBusy()}><View class="h-px" ref={ref => { endMarker = ref; }} onLayout={() => { void checkEndReached(); }} /></If>
  </View>;
}

export function ProjectsHome(props: ProjectsHomeProps) {
  const scroll = createProjectsScroll();
  const taskViewport: TaskListViewport = { measure: scroll.measure };
  const controller = createProjectsController(() => props.active !== false, true), collapsed = signal<string[]>([]), pinnedClosed = signal(false), searching = signal(false), term = signal(''), newChat = signal(false), newSessionPending = signal(false);
  const homeView = signal<'projects' | 'tasks'>('projects'), projectsMounted = signal(true), tasksVisited = signal(false), taskFilter = signal<TaskFilter>('active'), archiveRefresh = signal(0), pullRefreshing = signal(false);
  const remote = createRemoteProjectsList(() => !!props.onOpenRemoteSession && props.active !== false && !searching(), () => homeView() === 'tasks' && taskFilter() === 'archived');
  let viewChanged = false, disposed = false;
  void Storage.getItem('yuri.mobile.homeView').then(value => {
    if (!disposed && !viewChanged && value === 'tasks') { tasksVisited.set(true); projectsMounted.set(false); homeView.set('tasks'); }
  }).catch(() => {});
  cleanup(() => { disposed = true; });
  let debounce: ReturnType<typeof setTimeout> | undefined;
  type RowOptions = { kind: 'project' | 'session'; title: string; items: ProjectsRowMenuItem[]; height: number; current: () => boolean };
  const optionsOpen = signal(false), rowOptions = signal<RowOptions | null>(null);
  let optionResult: string | undefined, resolveOptions: ((result: { action?: string }) => void) | undefined;
  const showRowOptions: ShowRowOptions = (kind, title, items, current) => {
    const available = () => homeView() === 'projects' && current();
    if (rowOptions() || !available()) return Promise.resolve({});
    rowOptions.set({ kind, title, items, height: rowMenuContentHeight(items), current: available });
    return new Promise<{ action?: string }>(resolve => { resolveOptions = resolve; optionsOpen.set(true); });
  };
  function pickOption(item: ProjectsRowMenuItem) {
    if (optionsOpen() && !item.disabled && rowOptions()?.current()) { optionResult = item.id; optionsOpen.set(false); }
  }
  function dismissOptions() { optionResult = undefined; optionsOpen.set(false); }
  function finishOptions() {
    const resolve = resolveOptions, result = rowOptions()?.current() ? { action: optionResult } : {};
    resolveOptions = undefined; optionResult = undefined; rowOptions.set(null);
    resolve?.(result);
  }
  cleanup(() => { const resolve = resolveOptions; resolveOptions = undefined; resolve?.({}); });
  effect(() => { const target = rowOptions(); if (target && !target.current()) untracked(dismissOptions); });
  effect(() => { if (controller.current()) untracked(() => { newSessionPending.set(false); void controller.refresh(false); }); });
  const hasProjectSnapshot = signal(false);
  effect(() => {
    if (app.projects().length > 0 || controller.indexReady()) hasProjectSnapshot.set(true);
  });
  cleanup(() => { if (debounce) clearTimeout(debounce); });
  function closeSearch() { if (debounce) clearTimeout(debounce); debounce = undefined; controller.cancelSearch(); searching.set(false); }
  const pinnedRows = computed(() => {
    const pins = controller.pins();
    if (!pins.length) return [];
    return orderedProjectSessions(controller.sessions().filter(row => pins.includes(row.id)), '__pinned__', controller.order(), pins);
  });
  const remotePins = computed(() => homeView() === 'projects' ? remote.taskRows().filter(item => item.pinned && !item.row.archived).sort((a, b) => b.row.created - a.row.created) : []);
  const pinnedCount = () => pinnedRows().length + remotePins().length;
  const projectSummaries = computed(() => nativeProjectHomeSummaries(app.projects(), controller.sessions(), controller.worktrees(), controller.buckets(), app.notificationCatalog().sessionIssues, controller.projectOwnership()));
  const isCollapsed = (project: Project) => remote.layout()?.collapsed[project.id] ?? collapsed().includes(project.id);
  const toggle = (project: Project) => {
    if (remote.setCollapsed(project.id, !isCollapsed(project))) return;
    collapsed.set(collapsed().includes(project.id) ? collapsed().filter(id => id !== project.id) : [...collapsed(), project.id]);
  };
  const homeProjects = computed(() => {
    const local = app.projects().map(project => ({ ...project, iconImage: undefined, key: `local:${project.id}`, project, entry: undefined }));
    const hosted = remote.entries().map(entry => ({ ...entry.project, key: entry.key, project: undefined, entry }));
    return remote.orderProjects([...local, ...hosted]);
  });
  function projectMove(id: string) {
    const items = homeProjects(), position = items.findIndex(item => item.id === id);
    if (!remote.canOrder() || position < 0) return;
    return { up: position > 0, down: position < items.length - 1, move(delta: -1 | 1) {
      if (!remote.canOrder()) return;
      const order = homeProjects().map(item => item.id);
      const from = order.indexOf(id), to = from + delta;
      if (from < 0 || to < 0 || to >= order.length) return;
      order.splice(from, 1);
      order.splice(to, 0, id);
      remote.saveOrder(order);
    } };
  }
  const homeTitle = () => t(homeView() === 'projects' ? 'mobile.sessions.section.projects' : 'sessions.sidebar.view.tasks');
  function switchHomeView(view: 'projects' | 'tasks') {
    if (!controller.current() || view === homeView()) return;
    scroll.dismissSwipe();
    viewChanged = true;
    if (view === 'tasks') tasksVisited.set(true);
    if (view === 'projects') projectsMounted.set(true);
    homeView.set(view);
    void Storage.setItem('yuri.mobile.homeView', view).catch(() => {});
    scroll.drag.scrollTo(0);
  }
  const viewMenu = {
    get label() { return t('mobile.home.view.aria'); },
    testID: 'projects-home-view',
    get active() { return controller.current() && !rowOptions() && !newChat(); },
    get options() {
      return [
        { testID: 'projects-option-tasks', label: t('sessions.sidebar.view.tasks'), icon: 'list-check-2', symbol: 'checklist', selected: homeView() === 'tasks', onSelect: () => switchHomeView('tasks') },
        { testID: 'projects-option-projects', label: t('mobile.sessions.section.projects'), icon: 'folder-tree', symbol: 'folder', selected: homeView() === 'projects', onSelect: () => switchHomeView('projects') },
      ] as const;
    },
  };
  const create = async (project: Project) => {
    if (newSessionPending() || !controller.current()) return;
    if (props.onNewSession) { newChat.set(false); props.onNewSession(project); return; }
    const started = epoch(); newSessionPending.set(true);
    try { const target = await createSession(project); if (controller.current() && started === epoch()) { newChat.set(false); props.onOpenChat(target); } }
    catch (failure) { if (controller.current() && started === epoch()) controller.error.set(String(failure)); }
    finally { if (controller.current() && started === epoch()) newSessionPending.set(false); }
  };
  async function projectMenu(project: Project) {
    if (!controller.current() || rowOptions()) return;
    const operation = controller.captureWorktreeOperation();
    const current = () => operation.current() && homeView() === 'projects' && app.projects().some(item => item.id === project.id && item.path === project.path);
    const gitRepository = await controller.loadRepository(project);
    if (!current()) return;
    const move = projectMove(project.id);
    const items = buildProjectMenuItems({
      gitRepository: gitRepository === true,
      onNewSession: () => { void create(project); },
      onNewWorktree: () => { if (props.onNewWorktree) props.onNewWorktree(project); else props.onOpenProject(project); },
      onSyncSessions: () => { void controller.syncProject(project); },
      onEditProject: () => props.onEditProject(project),
      onCloseProject: () => { void (async () => {
        const result = await showNativeConfirm({ title: t('sessions.sidebar.project.actions.closeProject'), description: t('mobile.projects.closeConfirmMessage', { title: project.name }), actions: [{ id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' }, { id: 'close', label: t('mobile.sessions.confirmRemoveProject'), role: 'destructive' }] });
        if (result.action === 'close' && current()) void controller.updateProjectCatalog('close', project.id);
      })(); },
      extraItems: [
        { id: 'open', labelKey: 'mobile.projectEdit.worktreesTitle', icon: 'node-tree', onClick: () => props.onOpenProject(project) },
        { id: 'files', labelKey: 'mobile.menu.files', icon: 'folder', onClick: () => props.onOpenFiles(project.path, project) },
        { id: 'changes', labelKey: 'mobile.menu.changes', icon: 'git-branch', onClick: () => props.onOpenChanges(project.path, project) },
      ],
    });
    const orderItems: ProjectsRowMenuItem[] = [];
    if (move?.up) orderItems.push({ id: 'move-up', labelKey: 'mobile.sessions.moveUpAria', label: t('mobile.sessions.moveUpAria', { label: project.name }), icon: 'arrow-up', onClick: () => move.move(-1) });
    if (move?.down) orderItems.push({ id: 'move-down', labelKey: 'mobile.sessions.moveDownAria', label: t('mobile.sessions.moveDownAria', { label: project.name }), icon: 'arrow-down', onClick: () => move.move(1) });
    const result = await showRowOptions('project', project.name, [...items.slice(0, -1), ...orderItems, ...items.slice(-1)], current);
    if (!current()) return;
    [...items, ...orderItems].find(item => item.id === result.action)?.onClick();
  }
  function openNewSession() {
    if (!controller.current()) return;
    if (props.onNewSession) props.onNewSession();
    else newChat.set(true);
  }
  const addMenu = {
    testID: 'projects-open-menu',
    get label() { return t('mobile.projects.menu.label'); },
    get active() { return viewMenu.active; },
    get options() {
      const instances = props.instanceOptions ?? [];
      return ([
        { testID: 'projects-option-chat', label: t('mobile.projects.menu.newChat'), icon: 'chat-new', onSelect: openNewSession },
        { testID: 'projects-option-project', label: t('mobile.projects.menu.newProject'), icon: 'folder', onSelect: () => props.onAddProject() },
        ...(props.onScanQr ? [{ testID: 'projects-option-scan', label: t('mobile.projects.menu.scanQr'), icon: 'scan-2' as const, onSelect: () => props.onScanQr?.() }] : []),
        ...(props.onSwitchInstance && instances.length ? instances.map(instance => ({
          testID: `projects-option-${instance.id}`, label: instance.label, icon: 'server' as const,
          accessibilityLabel: t('desktopHostSwitcher.actions.switchToAria', { instance: instance.label }),
          disabled: instance.disabled || instance.active, selected: instance.active,
          onSelect: () => {
            if (props.instanceOptions?.some(option => option.id === instance.id && !option.disabled && !option.active)) props.onSwitchInstance?.(instance.id);
          },
        })) : props.onSwitchInstance ? [{ testID: 'projects-option-instance', label: t('mobile.projects.menu.switchInstance'), icon: 'server' as const, onSelect: () => props.onSwitchInstance?.() }] : []),
        ...(props.onRemoteDesktop ? [{ testID: 'projects-option-desktop', label: t('remoteDesktop.title'), icon: 'computer' as const, onSelect: () => props.onRemoteDesktop?.() }] : []),
      ] as const).map(option => ({ ...option, symbol: addMenuSymbols[option.icon] }));
    },
  };
  const headerCollapse = createOuterHeaderCollapse();
  const homeWidth = () => homeView() === 'projects' ? 452 : undefined;
  const dark = () => colorScheme() === 'dark';
  const android = platform.os === 'android';
  const cardMaterial = computed(() => android ? { ...androidFlatSurface(), borderRadius: geometry.radius } : projectHomeSurface(token('card'), dark()));
  const iconMaterial = computed(() => ({
    ...(android ? androidFlatSurface(token('secondary')) : projectHomeControl(dark())), width: homeGeometry().icon, height: homeGeometry().icon,
  }));
  return <View class="flex-1 bg-background">
    <OuterHeader title={homeTitle()} titleMenu={viewMenu} collapse={headerCollapse} topInset={props.topInset}>
        {props.leadingActions?.()}
        <OuterHeaderAction testID="projects-open-search" accessibilityLabel={t('mobile.sessions.searchAria')} onPress={() => { if (props.onOpenSearch) props.onOpenSearch(); else { searching.set(true); void controller.search(term()); } }}>
          <Icon name="search" size={16} opacity={.55} />
        </OuterHeaderAction>
        <OuterHeaderAddMenu menu={addMenu} />
    </OuterHeader>
    <Scroll testID="projects-home-scroll" ref={scroll.ref} scrollsToTop={props.active !== false} onScroll={event => { scroll.onScroll(event); headerCollapse.onScroll(event); taskViewport.onScroll?.(event); }} onTouchStartCapture={scroll.onTouchStartCapture} onScrollDragStart={scroll.onScrollDragStart} scrollEventThrottle={16} scrollable={!scroll.dragging()} class="flex-1" style={outerHeaderOverlap(props.topInset)} contentStyle={{ paddingTop: outerHeaderContentTop(props.topInset), paddingBottom: props.bottomInset ?? 0 }} refreshing={pullRefreshing()} onRefresh={() => { pullRefreshing.set(true); archiveRefresh.set(archiveRefresh() + 1); void Promise.all([controller.refresh(), remote.refresh()]).finally(() => { if (!disposed) pullRefreshing.set(false); }); }}>
      <View style={{ maxWidth: homeWidth(), width: '100%', alignSelf: 'center' }}>
      <View ref={scroll.contentRef} onLayout={scroll.onContentLayout} class="pb-6" style={{ paddingHorizontal: homeGeometry().pageInset, paddingBottom: 24 * nativeDensity().scale, gap: homeGeometry().pageGap }}>
      <If when={controller.notice()}><Text class="text-sm text-muted-foreground px-2">{controller.notice()}</Text></If>
       <If when={homeView() === 'projects' && (controller.deleteBatches().length > 0 || controller.archiveFailures().length > 0)}><ProjectsMutationRecovery controller={controller} /></If>
        <If when={controller.remoteDeletes().length > 0}><RemoteDeleteRetries controller={controller} /></If>
       <If when={tasksVisited()}><View class="flex-col self-stretch" style={{ display: homeView() === 'tasks' ? 'flex' : 'none' }}>
          <ProjectsTaskList active={props.active !== false && homeView() === 'tasks' && !searching()} controller={controller} filter={taskFilter()} onFilter={filter => taskFilter.set(filter)}
            viewport={taskViewport} inset={homeGeometry().pageInset} onOpen={props.onOpenChat} onArchive={props.onOpenArchivedSessions} onNewSession={openNewSession} archiveRefresh={archiveRefresh()}
            remote={props.onOpenRemoteSession ? remote : undefined} onOpenRemoteSession={props.onOpenRemoteSession} />
       </View></If>
       <If when={projectsMounted()}><View class="flex-col self-stretch" style={{ display: homeView() === 'projects' ? 'flex' : 'none', gap: homeGeometry().pageGap }}>
        <If when={pinnedCount() > 0}><View testID="projects-pinned-card" style={cardMaterial()}>
         <View class="flex-row items-center" role="button" accessible accessibilityLabel={`${t('directoryTree.section.pinned')}, ${sessionCount(pinnedCount())}`}
           style={{ minHeight: homeGeometry().headerHeight, padding: homeGeometry().headerInset, gap: homeGeometry().headerGap, borderRadius: geometry.radius }}
           activeStyle={homePressStyle()} accessibilityState={{ expanded: !pinnedClosed() }} onPress={() => pinnedClosed.set(!pinnedClosed())}>
           <View class="rounded-full shrink-0 items-center justify-center" style={iconMaterial()}><Icon name="pushpin" size={homeGeometry().glyph} color={mutedIcon()} /></View>
           <View class="flex-1 gap-1"><Text class="font-semibold text-foreground" style={{ ...geometry.title, numberOfLines: 1 }}>{t('directoryTree.section.pinned')}</Text><Text class="text-muted-foreground" style={geometry.meta}>{sessionCount(pinnedCount())}</Text></View>
           <View class="shrink-0" style={{ transform: [{ rotate: pinnedClosed() ? '-90deg' : '0deg' }] }}><Icon name="arrow-down-s" size={geometry.chevron} color={mutedIcon()} /></View>
         </View>
        <If when={!pinnedClosed()}><View style={{ paddingHorizontal: homeGeometry().groupsInset, paddingTop: homeGeometry().groupsTop, paddingBottom: homeGeometry().groupsBottom, gap: homeGeometry().groupGap }}>
          <View style={homeGroupStyle()}><If when={pinnedRows().length > 0}><ProjectsSessionGroup controller={controller} scope="__pinned__" rows={pinnedRows} scroll={scroll} onOpen={props.onOpenChat} showRowOptions={showRowOptions} home subtitle={row => app.projects().find(project => project.path === row.directory)?.name || nameOf(row.directory)} /></If>
            <Each of={remotePins()} key={item => item.key}>{item => <RemoteProjectCard entry={item().entry} list={remote} taskRow={item().row} compact onOpenRemoteSession={(target, draft) => props.onOpenRemoteSession?.(target, draft)} />}</Each>
          </View>
        </View></If>
      </View></If>
       <ProjectCollapsePreference collapsed={collapsed} controller={controller} />
       <NativeToast testID="projects-layout-notice" message={remote.layoutError()} active={props.active !== false} />
       <Each of={homeProjects()} key={item => item.key}>{item => {
         if (item().entry) return <If when={homeView() === 'projects' && !!props.onOpenRemoteSession}><RemoteProjectCard entry={item().entry!} list={remote} scroll={scroll} projectMove={projectMove(item().id)}
           onOpenRemoteSession={(target, draft) => props.onOpenRemoteSession?.(target, draft)} onNewRemoteSession={props.onNewRemoteSession} onRemoteFiles={props.onRemoteFiles} onRemoteChanges={props.onRemoteChanges} /></If>;
         const project = () => item().project!;
         let suppressToggle = false;
         const expanded = () => !isCollapsed(project());
         const summary = () => projectSummaries().get(project().id);
         const count = () => sessionCount(summary()?.count ?? 0) + (summary()?.partial ? '+' : '');
         const activity = () => relative(summary()?.latest ?? 0);
         const path = () => projectPathHint(project().path);
         const isActive = () => props.activeProjectId === project().id;
          return <View testID={`projects-card-${project().id}`} style={cardMaterial()}>
         <View class="flex-row items-center" style={{ minHeight: homeGeometry().headerHeight, borderRadius: geometry.radius, overflow: 'hidden' }}>
           <View testID={`projects-toggle-${project().id}`} class="flex-1 min-w-0 flex-row items-center" role="button" accessible
             accessibilityLabel={[project().name, count(), activity(), path(), isActive() ? t('mobile.sessions.activeProjectAria') : ''].filter(Boolean).join(', ')}
             accessibilityState={{ expanded: expanded() }}
             style={{ minHeight: homeGeometry().headerHeight, padding: homeGeometry().headerInset, gap: homeGeometry().headerGap }}
             activeStyle={homePressStyle()}
             onTouchStart={() => { suppressToggle = false; }}
             onLongPress={() => { suppressToggle = true; void projectMenu(project()); }}
             onPress={() => { if (suppressToggle) { suppressToggle = false; return; } if (controller.current()) toggle(project()); }}
             accessibilityActions={[{ name: 'activate' }]} onAccessibilityAction={event => { if (event.actionName === 'activate' && controller.current()) toggle(project()); }}>
              <View class="rounded-full shrink-0 items-center justify-center" style={iconMaterial()}>
                <NativeProjectIcon project={project()} size={24} active={controller.current() && homeView() === 'projects' && !searching()}
                  fallback={<Icon name={configuredProjectIcon(project().icon) ?? (getWorkspacePaths(project()).length > 1 ? 'folders' : 'code-box')} size={homeGeometry().glyph} color={mutedIcon()} />} />
             </View>
             <View class="flex-1 min-w-0 gap-1">
               <View class="flex-row items-center gap-2">
                 <Text class="shrink font-semibold text-foreground" style={{ ...geometry.title, numberOfLines: 1 }}>{project().name}</Text>
                 <If when={isActive()}><View class="w-2 h-2 shrink-0 rounded-full bg-success" /></If>
               </View>
               <View class="flex-row items-center min-w-0" style={{ gap: 5 * nativeDensity().scale }}>
                 <Text class="shrink-0 text-muted-foreground" style={geometry.meta}>{count()}</Text>
                 <If when={activity()}>
                   <Text class="shrink-0 text-muted-foreground" style={{ ...geometry.meta, opacity: .5 }}>·</Text>
                   <Text class="shrink-0 text-muted-foreground" style={geometry.meta}>{activity()}</Text>
                 </If>
                 <If when={path()}>
                   <Text class="shrink-0 text-muted-foreground" style={{ ...geometry.meta, opacity: .5 }}>·</Text>
                   <Text class="min-w-0 shrink text-muted-foreground" style={{ ...geometry.meta, numberOfLines: 1 }}>{path()}</Text>
                 </If>
               </View>
             </View>
             <View class="shrink-0" style={{ transform: [{ rotate: expanded() ? '0deg' : '-90deg' }] }}><Icon name="arrow-down-s" size={geometry.chevron} color={mutedIcon()} /></View>
           </View>
           <Button testID={`projects-menu-${project().id}`} class="shrink-0 rounded-full items-center justify-center" style={{ width: homeGeometry().action, height: homeGeometry().action, marginRight: 4 * nativeDensity().scale }} accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')} onPress={() => { void projectMenu(project()); }}><Icon name="more-2" size={16} color={mutedIcon()} /></Button>
         </View>
         <If when={expanded()}><View style={{ paddingHorizontal: homeGeometry().groupsInset, paddingTop: homeGeometry().groupsTop, paddingBottom: homeGeometry().groupsBottom }}>
          <ProjectHomeRows project={project()} controller={controller} scroll={scroll} onOpen={props.onOpenChat} showRowOptions={showRowOptions} />
        </View></If>
      </View>;
      }}</Each>
       <If when={app.projects().length === 0 && remote.ready() && remote.entries().length === 0}>
         <View testID="projects-home-empty" class="items-center justify-center px-6" style={{ minHeight: windowSize().height * .52 }}>
           <View class="mb-4 size-14 items-center justify-center rounded-2xl bg-secondary"><Icon name="folder-add" size={24} color={token('muted-foreground')} /></View>
           <Text role="header" class="text-center font-semibold text-foreground" style={nativeChatTextStyle('uiLabel')}>{t('mobile.sessions.empty.noProjectsTitle')}</Text>
           <Text class="mt-1.5 max-w-xs text-center text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('mobile.sessions.empty.noProjectsDescription')}</Text>
           <Button class="mt-4 min-h-10 flex-row items-center justify-center gap-2 rounded-full bg-secondary px-5 active:bg-accent" onPress={props.onAddProject}>
             <Icon name="folder-add" size={16} /><Text class="font-medium text-foreground" style={nativeChatTextStyle('uiLabel')}>{t('sessions.sidebar.header.actions.addProject')}</Text>
           </Button>
         </View>
       </If>
       </View></If>
       </View>
      </View>
    </Scroll>
    <ProjectsArchiveToast controller={controller} active={!searching()} onOpenArchivedSessions={props.onOpenArchivedSessions} />
    <If when={!!rowOptions()}>
      <ProjectsRowMenu kind={rowOptions()?.kind} open={optionsOpen()} title={rowOptions()?.title ?? ''} contentHeight={rowOptions()?.height ?? 0} items={rowOptions()?.items ?? []}
        onDismiss={dismissOptions} onClose={finishOptions} onPick={pickOption} />
    </If>
    <Sheet open={searching()} detents={[.85]} viewportDetents onOpenChange={event => { if (!event.open) closeSearch(); }} closeOnSwipe popupClass="bg-background rounded-t-3xl p-4 gap-3" popupStyle={{ paddingBottom: 0 }}>
      <View class="flex-row items-center gap-2" style={nativeDensity().forms.inline}><Input testID="projects-search" class={`flex-1 ${field}`} style={nativeDensity().settings.field} value={term()} placeholder={t('mobile.sessions.search.placeholder')} onChange={event => { term.set(event.value); if (debounce) clearTimeout(debounce); debounce = setTimeout(() => { if (searching()) void controller.search(term()); }, 250); }} /><Button testID="projects-search-close" class={quiet} style={nativeDensity().forms.quiet} accessibilityLabel={t('mobile.surface.closeAria')} onPress={closeSearch}><Icon name="close" size={20} /></Button></View>
      <If when={controller.error()}><Text class="text-destructive text-sm">{controller.error()}</Text></If>
      <If when={controller.notice()}><Text class="text-sm text-muted-foreground">{controller.notice()}</Text></If>
      <ProjectsMutationRecovery controller={controller} />
      <ProjectsArchiveToast controller={controller} active={searching()} />
      <If when={!controller.searching() && !controller.error() && controller.searchResults().length === 0}><Text class="text-muted-foreground">{t('mobile.sessions.empty.searchTitle')}</Text></If>
      <If when={controller.error()}><Button class={quiet} style={nativeDensity().forms.quiet} onPress={() => { void controller.search(term()); }}><Text class="text-foreground">{t('layout.browserProvider.retry')}</Text></Button></If>
      <List class="flex-1" contentInset={{ bottom: Math.max(16 * nativeDensity().scale, safeArea().bottom) }} each={controller.searchResults()} keyExtractor={row => row.id} onLoadMore={() => { if (controller.searchMore() && !controller.searching()) void controller.search(term(), true); }}>
        {row => <SessionRow row={row()} controller={controller} onOpen={target => { closeSearch(); props.onOpenChat(target); }} subtitle={row().directory} />}
      </List>
    </Sheet>
    <Sheet open={newChat()} onOpenChange={event => newChat.set(event.open)} closeOnSwipe popupClass="bg-background rounded-t-3xl p-5 gap-3">
      <Text class="text-xl font-semibold text-foreground">{t('mobile.sessions.section.otherProjects')}</Text>
      <If when={controller.error()}><Text class="text-sm text-destructive">{controller.error()}</Text></If>
      <Each of={app.projects()}>{project => <Button class={action} disabled={newSessionPending()} onPress={() => { void create(project()); }}><Text class="text-foreground">{project().name}</Text><Text class="text-xs text-muted-foreground">{project().path}</Text></Button>}</Each>
      <Button class={quiet} style={nativeDensity().forms.quiet} onPress={() => newChat.set(false)}><Text class="text-muted-foreground">{t('gitView.common.cancel')}</Text></Button>
    </Sheet>
  </View>;
}

export function ProjectDetail(props: ProjectDetailProps) {
  const treeGeometry: ProjectsOrderGeometry = new Map();
  const scroll = createProjectsScroll();
  const controller = createProjectsController(() => props.active !== false), directory = signal(props.project.path), creating = signal(props.initialCreateWorktree === true);
  const connection = app.connection();
  const form = createWorktreeForm({ directory: props.project.path, hostKey: JSON.stringify([connection?.id, connection?.url, connection?.authorizationID]), active: () => creating() && props.active !== false, current: controller.current, capture: controller.captureWorktreeOperation, worktrees: () => controller.worktrees()[props.project.path] });
  const worktreePending = () => controller.pending().includes('worktree') || form.submitting();
  const sessionPending = signal(false);
  effect(() => { props.onPendingChange?.(controller.pending().length > 0 || sessionPending() || form.submitting()); });
  effect(() => { if (controller.current()) untracked(() => { void controller.refresh(); void controller.loadWorktrees(props.project); void controller.loadDirectory(directory(), true); }); });
  const select = (path: string) => { directory.set(path); void controller.loadDirectory(path); };
  async function create() {
    if (sessionPending() || !controller.current()) return;
    if (props.onNewSession) { props.onNewSession({ ...props.project, path: directory() }); return; }
    const started = epoch(); sessionPending.set(true);
    try { const target = await createSession({ ...props.project, path: directory() }); if (controller.current() && started === epoch()) props.onOpenChat(target); }
    catch (failure) { if (controller.current() && started === epoch()) controller.error.set(String(failure)); }
    finally { if (controller.current() && started === epoch()) sessionPending.set(false); }
  }
  const closeCreation = () => { if (worktreePending()) return; if (props.sheet && props.initialCreateWorktree) props.onSheetClose?.(); else creating.set(false); };
  function openCreation() {
    form.reset(); creating.set(true);
  }
  function creationForm() {
    return <NativeWorktreeFields form={form} pending={worktreePending} error={controller.error} title={!props.sheet || !props.initialCreateWorktree}
      fieldClass={field} quietClass={quiet} actionClass={action} onClose={closeCreation} onSubmit={() => {
        void form.submit(() => controller.createWorktree(props.project, form.selectedBranch(), form.selectedFolder(), form.source(), form.mode())).then(path => {
          if (!path || !controller.current()) return;
          if (!props.sheet) creating.set(false);
          select(path); props.onWorktreeCreated?.(props.project, path);
        });
      }} />;
  }
  return <NavPage title={props.project.name} popOnSwipe={!scroll.dragging()} headerVisible={!props.sheet} overlayContent={!props.sheet} headerBackTitle="" class="flex-1 bg-background" headerRight={<Button class={navigationIconActionClass()} accessibilityLabel={t('mobile.sessions.newSessionAria')} disabled={sessionPending()} onPress={() => { void create(); }}><Icon name="add" /></Button>}>
    <If when={!props.sheet || !creating()}>
    <Scroll ref={scroll.ref} scrollsToTop={props.active !== false} onScroll={scroll.onScroll} onTouchStartCapture={scroll.onTouchStartCapture} onScrollDragStart={scroll.onScrollDragStart} scrollEventThrottle={16} scrollable={!scroll.dragging()} class="flex-1" refreshing={controller.loading()} onRefresh={() => { void controller.refresh(); void controller.loadDirectory(directory(), true); void controller.loadWorktrees(props.project); }}>
      <View ref={scroll.contentRef} onLayout={scroll.onContentLayout} class="p-4 gap-4" style={androidNavigationHeaderTopInset() > 0 ? { ...nativeDensity().pages.projectDetail, paddingTop: nativeDensity().pages.projectDetail.padding + androidNavigationHeaderTopInset() } : nativeDensity().pages.projectDetail}>
      <If when={controller.error()}><Text class="text-destructive text-sm">{controller.error()}</Text></If>
      <RemoteDeleteRetries controller={controller} />
      <ProjectsMutationRecovery controller={controller} />
      <View class="flex-row gap-2" style={nativeDensity().forms.inline}><Button class={`flex-1 ${action}`} style={nativeDensity().forms.quiet} onPress={() => props.onOpenFiles(directory(), props.project)}><Icon name="folder" size={17} /><Text class="text-foreground">{t('mobile.menu.files')}</Text></Button><Button class={`flex-1 ${action}`} style={nativeDensity().forms.quiet} onPress={() => props.onOpenChanges(directory(), props.project)}><Icon name="git-branch" size={17} /><Text class="text-foreground">{t('mobile.menu.changes')}</Text></Button><Button class={action} style={nativeDensity().forms.quiet} onPress={() => props.onEditProject(props.project)}><Icon name="edit" size={17} /></Button></View>
      <View class={shell} style={nativeDensity().forms.card}><Text class="text-sm font-semibold text-foreground">{t('mobile.projectEdit.worktreesTitle')}</Text>
        <Button class={quiet} style={nativeDensity().forms.quiet} onPress={() => select(props.project.path)}><Text class="text-foreground">{t('mobile.sessions.mainWorkspace')}{directory() === props.project.path ? ' ✓' : ''}</Text><Text class="text-xs text-muted-foreground">{props.project.path}</Text></Button>
        <Each of={controller.orderedWorktrees(props.project)}>{tree => <WorktreeRow project={props.project} tree={tree()} controller={controller} geometry={treeGeometry} scroll={scroll} onOrderGesture={props.onOrderGesture} onSelect={() => select(tree().path)} onNewSession={() => { select(tree().path); void create(); }} onRemoved={() => { if (directory() === tree().path) select(props.project.path); }} />}</Each>
        <Button class={action} style={nativeDensity().forms.quiet} onPress={openCreation}><Icon name="add" size={17} /><Text class="text-foreground">{t('session.newWorktree.actions.createWorktree')}</Text></Button>
      </View>
      <View class={shell} style={nativeDensity().forms.card}><DirectoryRows directory={directory()} controller={controller} scroll={scroll} onOpenChat={props.onOpenChat} /><Button class={action} style={nativeDensity().forms.quiet} disabled={sessionPending()} onPress={() => { void create(); }}><Text class="text-foreground">{t('mobile.sessions.startNewChat')}</Text></Button></View>
      </View>
    </Scroll>
    </If>
    <ProjectsArchiveToast controller={controller} onOpenArchivedSessions={props.onOpenArchivedSessions} />
    <If when={props.sheet && creating()}>{creationForm()}</If>
    <If when={!props.sheet}><Sheet open={creating()} onOpenChange={event => { if (!controller.pending().includes('worktree')) creating.set(event.open); }} closeOnSwipe={!controller.pending().includes('worktree')} closeOnEscape={!controller.pending().includes('worktree')} closeOnBackdropPress={!controller.pending().includes('worktree')} popupClass="bg-background rounded-t-3xl p-5 gap-3">{creationForm()}</Sheet></If>
  </NavPage>;
}
