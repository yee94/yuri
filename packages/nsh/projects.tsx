import { unique } from 'radashi';
import { batch, cleanup, colorScheme, computed, effect, lifecycle, List, Overlay, PanResponder, platform, reduceMotion, safeArea, Scroll, signal, Storage, Text, token, untracked, View, windowSize, type JSX, type ScrollRef, type ScrollEvent, type ViewRef, type GestureResponderEvent } from 'nsh';
import { Button, Input } from 'nsh/base';
import { Haptics } from 'nsh/mobile';
import { showNativeConfirm } from './confirm-dialog';
import { NativeActionMenuButton, showNativeActionSheet, supportsAnchoredActionMenu, type NativeActionMenuItem } from './native-action-menu';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { NavPage } from './navigation-page';
import { NativeSheet as Sheet } from './native-sheet';
import { Icon } from './Icon';
import { NativeToast, type ToastMessage } from './error-notice';
import { androidFlatSurface } from './glass-surface';
import { navigationIconActionClass } from './navigation-actions';
import { t } from './i18n';
import { errMsg, activeFrom, createSessionStatusEventFence, eventBusy, eventSessionID, list, messagesFrom, nameOf, projectsFrom, record, sessionActivityAt, sessionArchiveTime, sessionWorkLifecycleEvent, text, unwrap, type ChatTarget, type Project, type Session } from './model';
import { query, sessionPath } from './runtime';
import { app, captureHostRequest, createSession, epoch, invalidateSessionHistoryValidation, prefetchSessionHistory, sessionIndexSnapshot, sessionWork } from './state';
import { createReadSWR } from './read-swr';
import { createProjectsDeletes } from './projects-delete';
import { projectsAttention } from './projects-attention';
import { wideLayout } from './wide-layout';
import { rowSelected } from './wide-selection';
import { sessionSelectionKey } from './wide-shell';
import type { ProjectsSidebarControls } from './wide-sidebar';
import { readProjectsBlocking } from './projects-attention-blocking';
import { ProjectsSessionIndicator } from './projects-attention-indicator';
import { resolveMobileSessionIndicator } from '../ui/src/mobile/projects/mobileSessionIndicator';
import { formatSessionChangeCounts, readSessionChangeSummary } from '../ui/src/lib/sessionChangeSummary';
import { formatRelativeShort as relative } from '../ui/src/lib/time-format-core';
import { readRemoteTaskRunStartedAt } from '../ui/src/lib/remote-projects/summaries';
import { createProjectsOrderGesture, type ProjectsOrderGeometry, type ProjectsOrderGesturePhase } from './projects-order-gesture';
import { createProjectsSessionDrag, sessionDragHandlers, type ProjectsSessionGeometry, type ProjectsSessionDragProjection, type ProjectsOrderScroll } from './projects-order-touch';
import { configuredProjectIcon, mergePinnedHomeEntries, projectArchiveRailColors, projectHomeControl, projectHomeDivider, projectHomeDensityGeometry, projectHomeGeometry as geometry, projectHomeSurface, readPinnedSessionBranch, resolvePinnedSessionCheckout, type PinnedHomeEntry, type PinnedSessionCheckout } from './projects-presentation';
import { projectChevronStyle, ProjectsCollapsible } from './projects-collapsible';
import { mobilePressActiveStyle, mobilePressTransition } from './mobile-press-motion';
import { NativeProjectIcon } from './projects-icon';
import { nativeAppearance, nativeChatTextStyle, nativeDensity } from './appearance';
import { createOuterHeaderCollapse, OuterHeader, OuterHeaderAction, OuterHeaderAddMenu, outerHeaderOverlap } from './outer-header';
import { outerHeaderContentTop, outerHeaderHeight } from './outer-header-core';
import { DesktopChromeSlot, hasActiveChromeSlot } from './desktop-chrome-slot';
import { nativeProjectHomeSummaries } from './projects-summary';
import { NativeWorktreeFields } from './projects-worktree-fields';
import { buildProjectMenuItems, buildSessionMenuItems, type MobileMenuItem } from '../ui/src/mobile/sessionMenuModel';
import { createWorktreeForm, requestWorktree } from './projects-worktree-form';
import { createSessionOwnershipIndex } from '../ui/src/components/session/sidebar/sessionOwnership';
import { isVisibleGlobalSession } from '../ui/src/lib/session-retention-policy';
import { orderPinnedSessions, orderScopedSessions, orderTaskSessions, PINNED_SESSION_ORDER_SCOPE, TASK_SESSION_ORDER_SCOPE } from './session-order';
import { getWorkspacePaths } from '../ui/src/lib/workspacePaths';
import { formatSessionCheckoutWorktree, formatWorktreeFooterLabel, indexSessionCheckouts, readSessionWorktreeMetadata, type SessionCheckout } from '../ui/src/lib/worktrees/sessionWorktreeMetadata';
import { createSettingsArchiveRestore, readArchivePage } from './settings-protocol';
import { ProjectsTaskCard, type TaskRailAction } from './projects-task-card';
import type { IconName } from '../ui/src/components/icon/icons';
import { ProjectsPagination, ProjectsPinnedSubtitle, ProjectsRenameSheet, ProjectsRowMenu, ProjectsSidebarRenameInput, ProjectsSidebarTrailingStatus, ProjectsSidebarUnreadDot, ProjectsTasksEmpty, projectsSidebarRowInset, rowMenuContentHeight, type ProjectsRowMenuItem } from './projects-task-presentation';

const toActionMenuItems = (items: readonly ProjectsRowMenuItem[]): NativeActionMenuItem[] => items.map(i => ({
  id: i.id,
  label: i.label ?? t(i.labelKey),
  icon: i.icon as IconName | undefined,
  role: i.destructive ? 'destructive' : 'default',
  disabled: i.disabled,
}));
import { createRemoteProjectsList, RemoteProjectCard, type RemoteList, type RemoteProjectNavigation } from './projects-remote-list';
import { createSessionListMotion, SessionListAnimatedRow } from './session-list-motion';
import { applySessionLiveEvent, applySessionMove, isSessionLiveUpdateEvent } from './session-catalog';
import { sessionIndexOwner, sessionIndexReader } from './session-index-read';
import {
  hasMultipleSourceDevices,
  normalizeSourceDeviceName,
  readSessionSourceDeviceFields,
  resolveSessionListSourceDeviceLabel,
  resolveVerifiedSourceDeviceName,
  type SessionSourceDisplayContext,
} from './session-source-device';
import { createSessionTitleGeneratingSignal } from './session-title-generation';
import { putSessionTitleMetadata, requestSmartSessionTitle } from './session-title-actions';
import { NativeShimmerText } from './text-motion';
import { readSessionTitleGeneration } from './text-motion-model';
import { createDebouncedCallback, createKeySet, createPullToRefresh, createRuntimeEvent, createScopeLane, createStore, createTimeout, type ScopeLane, type ScopeLaneRequest } from './kit';

export interface ProjectsNavigation {
  active?: boolean; onOpenChat: (target: ChatTarget) => void; onOpenProject: (project: Project) => void; onOpenFiles: (directory: string, project?: Project) => void; onOpenChanges: (directory: string, project?: Project) => void;
  onAddProject: () => void; onEditProject: (project: Project) => void; onNewSession?: (project?: Project) => void; onScanQr?: () => void; onRemoteDesktop?: () => void; onOpenSearch?: () => void;
  leadingActions?: () => JSX.Element; onNewWorktree?: (project: Project) => void; onWorktreeCreated?: (project: Project, directory: string) => void; onOpenArchivedSessions?: () => void; activeProjectId?: string;
}
/** `visible`: on screen or revealable (covered by a pushed route); `active`: the interactive top page. */
export type ProjectsHomeProps = ProjectsNavigation & Partial<RemoteProjectNavigation> & {
  topInset?: number; bottomInset?: number; visible?: boolean;
  /** Compact PC-sidebar tree presentation used inside the wide left sidebar. */
  sidebar?: boolean;
  sidebarChrome?: { header: (controls: ProjectsSidebarControls) => JSX.Element; footer: () => JSX.Element };
  footerSlot?: () => JSX.Element;
  sourceDeviceContext?: () => SessionSourceDisplayContext | undefined;
  verifiedDeviceNames?: () => ReadonlyMap<string, string> | null | undefined;
  resolveSourceDeviceName?: (session: Session) => string | undefined;
};
export type ProjectDetailProps = Omit<ProjectsNavigation, 'onOpenProject' | 'onAddProject'> & { project: Project; initialCreateWorktree?: boolean; sheet?: boolean; onSheetClose?: () => void; onPendingChange?: (pending: boolean) => void; onOrderGesture?: (phase: ProjectsOrderGesturePhase) => void };
type ProjectSession = Session & { pinned: boolean; archived: boolean; archivedAt?: number; settledAt?: number; activity?: number; created?: number; changes?: string; sourceDeviceName?: string };
type OrderSnapshot = { revision: number; sessionOrderByScope: Record<string, string[]>; sessionOrderActivityByScope: Record<string, Record<string, number>> };
type Page = { sessions: ProjectSession[]; cursor: string | null };
type Bucket = { sessions: ProjectSession[]; cursor: string | null; loaded: boolean; hasMore: boolean; indexed?: ReadonlyMap<string, number | undefined>; indexedRunStarts?: ReadonlyMap<string, number> };
type Worktree = { path: string; name: string; branch: string };
type WorktreeOrder = { projectDirectory: string; revision: number; orderedPaths: string[] };

const treeOrderRoute = '/api/yuri/message-queue/worktrees/order', ARCHIVE_UNDO_MS = 5_000;
const worktreeArchiveJournals = new Map<string, Map<string, ProjectSession[]>>(), worktreeRemovalFlights = new Set<string>();
let deletionJournal: { key: string; controller: ReturnType<typeof createProjectsDeletes<ProjectSession>> } | undefined;

function projectsDeleteJournal() {
  const cap = epoch(), hostID = app.connection()?.id, key = JSON.stringify([cap, hostID]);
  if (deletionJournal?.key === key) return deletionJournal.controller;
  deletionJournal?.controller.cancelStale();
  const req = captureHostRequest();
  return (deletionJournal = { key, controller: createProjectsDeletes<ProjectSession>({
    current: () => cap === epoch() && app.connection()?.id === hostID && !!hostID,
    remove: async row => { try { if (unwrap(await req(`/api/session/${encodeURIComponent(row.id)}?${query(row.directory)}`, 'DELETE')) !== true) throw new Error(t('sessions.sidebar.session.delete.error')); } catch (f) { if (record(f).status !== 404) throw f; } },
    committed: rows => { const ids = new Set(rows.map(r => r.id)); app.sessions.set(app.sessions().filter(r => !ids.has(r.id))); },
  }) }).controller;
}
const archiveJournal = () => { const id = app.connection()?.id; if (!id) throw new Error('Worktree deletion requires a selected connection'); return worktreeArchiveJournals.get(id) ?? worktreeArchiveJournals.set(id, new Map()).get(id)!; };
const normalizePath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
const confirmDestructive = (title: string, description: string, id: string, label: string) => showNativeConfirm({ title, description, actions: [{ id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' }, { id, label, role: 'destructive' }] });
const quiet = 'min-h-11 px-3 py-2 rounded-xl active:bg-accent items-center justify-center', action = `${quiet} bg-secondary`;
const field = 'min-h-12 rounded-xl bg-secondary px-3 py-3 text-foreground android:placeholder:text-foreground/70', shell = 'rounded-3xl border border-border bg-card p-3 gap-2';
const homeGeometry = computed(() => projectHomeDensityGeometry(nativeAppearance.current()?.padding, platform.os));
const addMenuSymbols = { 'chat-new': 'bubble.left.and.bubble.right', folder: 'folder', 'scan-2': 'qrcode.viewfinder', server: 'server.rack', computer: 'desktopcomputer' } as const;
const homeGroupStyle = () => ({ borderWidth: 1, borderColor: projectHomeDivider(token('foreground'), colorScheme() === 'dark'), borderRadius: homeGeometry().groupRadius });
const mutedIcon = () => String(token('muted-foreground'));
const sessionCount = (n: number) => n === 1 ? t('mobile.sessions.project.sessionsSingle') : t('mobile.sessions.project.sessionsPlural', { count: n });
const paginationStyle = (divider: boolean) => ({ ...homeGeometry().pagination, ...(divider ? { borderTopWidth: 1, borderColor: projectHomeDivider(token('foreground'), colorScheme() === 'dark') } : {}) });
const projectSessionActivity = (r: Pick<ProjectSession, 'updated' | 'created' | 'metadata' | 'activity'>) => {
  const fromMeta = sessionActivityAt(r);
  return fromMeta > 0 ? fromMeta : (r.activity ?? 0);
};
const merge = (prev: ProjectSession[], next: ProjectSession[]) => [...new Map([...prev, ...next].map(r => [r.id, r])).values()].sort((a, b) => projectSessionActivity(b) - projectSessionActivity(a) || b.updated - a.updated);
function applyProjectSessionLiveEvent(rows: ProjectSession[], event: Parameters<typeof applySessionLiveEvent>[1]): ProjectSession[] {
  const updated = applySessionLiveEvent(rows, event);
  if (updated === rows) return rows;
  return updated.map((row, idx) => {
    if (row === rows[idx]) return row;
    const nextActivity = sessionActivityAt(row);
    return row.activity === nextActivity ? row : { ...row, activity: nextActivity };
  });
}
function dedupeFlight<T>(map: Map<string, Promise<T>>, key: string, work: () => Promise<T>): Promise<T> {
  const existing = map.get(key); if (existing) return existing;
  const flight = work().finally(() => { if (map.get(key) === flight) map.delete(key); });
  map.set(key, flight); return flight;
}

function treeOrderFrom(value: unknown, directory: string): WorktreeOrder {
  const r = record(value);
  if (r.projectDirectory !== directory || !Number.isSafeInteger(r.revision) || Number(r.revision) < 0 || !Array.isArray(r.orderedPaths) || !r.orderedPaths.every(p => typeof p === 'string')) throw new Error('Invalid worktree order');
  return r as WorktreeOrder;
}
function sessionFrom(value: unknown, directory = ''): ProjectSession {
  const r = record(value), time = record(r.time), path = text(record(r.location).directory) || text(r.directory) || directory;
  if (!text(r.id) || !path) throw new Error('Invalid session identity');
  const archivedAt = sessionArchiveTime(r);
  const { sourceDeviceName } = readSessionSourceDeviceFields(r);
  return {
    id: text(r.id), title: text(r.title), directory: path, updated: Number(time.updated) || Number(time.created) || 0, parentID: text(r.parentID) || undefined, pinned: !!time.pinned, archived: archivedAt > 0,
    ...(text(r.projectID) ? { projectID: text(r.projectID) } : {}), ...(r.metadata ? { metadata: record(r.metadata) } : {}), ...(archivedAt ? { archivedAt } : {}),
    ...(typeof time.settled === 'number' && Number.isFinite(time.settled) && time.settled > 0 ? { settledAt: time.settled } : {}),
    created: Number(time.created) || 0, changes: formatSessionChangeCounts(readSessionChangeSummary(r)) ?? undefined,
    activity: Number(record(record(record(r.metadata).yuri).titleRefresh).activityUpdatedAt) || Number(time.updated) || Number(time.created) || 0,
    ...(sourceDeviceName ? { sourceDeviceName } : {}),
  };
}
function orderSnapshot(payload: unknown): OrderSnapshot {
  const v = record(payload), orders = record(v.sessionOrderByScope), activity = record(v.sessionOrderActivityByScope);
  if (!Number.isSafeInteger(v.revision) || Number(v.revision) < 0 || !v.sessionOrderByScope || !v.sessionOrderActivityByScope || typeof v.sessionOrderByScope !== 'object' || typeof v.sessionOrderActivityByScope !== 'object' || Array.isArray(v.sessionOrderByScope) || Array.isArray(v.sessionOrderActivityByScope) || !Object.values(orders).every(ids => Array.isArray(ids) && ids.every(id => typeof id === 'string')) || !Object.values(activity).every(e => e && typeof e === 'object' && !Array.isArray(e) && Object.values(e).every(t => typeof t === 'number' && Number.isFinite(t)))) throw new Error('Invalid session order snapshot');
  return v as OrderSnapshot;
}
export function orderedProjectSessions(rows: ProjectSession[], scope: string, snapshot: OrderSnapshot | null, pinned: string[], taskActivity: (row: ProjectSession) => number = projectSessionActivity): ProjectSession[] {
  if (scope === TASK_SESSION_ORDER_SCOPE) return orderTaskSessions(rows, snapshot, taskActivity);
  if (scope === PINNED_SESSION_ORDER_SCOPE) return orderPinnedSessions(rows, snapshot, projectSessionActivity);
  return orderScopedSessions(rows, scope, snapshot, projectSessionActivity, pinned.length > 0 ? { pinnedIds: new Set(pinned) } : undefined);
}
const visibleSession = (value: unknown) => {
  const r = record(value);
  return isVisibleGlobalSession({ title: text(r.title), parentID: text(r.parentID), metadata: record(r.metadata), fork: r.fork });
};
export function projectsSessionPage(payload: unknown, directory = ''): Page {
  const v = record(payload); if (!Array.isArray(v.data)) throw new Error('Invalid session page');
  return { sessions: v.data.filter(visibleSession).map(r => sessionFrom(r, directory)), cursor: text(record(v.cursor).next) || null };
}
export function projectPathHint(path: string) {
  const clean = path.replace(/\\/g, '/').replace(/\/+$/, ''), parts = clean.split('/').filter(Boolean);
  return parts.length <= 1 ? clean : parts.length === 2 ? parts[0]! : parts.slice(-3, -1).join('/');
}
function sameTitleGeneration(a: ProjectSession, b: ProjectSession) {
  const left = readSessionTitleGeneration(a.metadata), right = readSessionTitleGeneration(b.metadata);
  return left.active === right.active && left.expiresAt === right.expiresAt;
}
function refreshRows(prev: ProjectSession[], next: ProjectSession[]) {
  const latest = new Map(next.map(r => [r.id, r])); let changed = false;
  const rows = prev.map(r => {
    const v = latest.get(r.id);
    if (!v) return r;
    const prevAct = projectSessionActivity(r), nextAct = projectSessionActivity(v);
    if (v.updated < r.updated && nextAct <= prevAct) return r;
    if (v.updated === r.updated && nextAct <= prevAct && v.title === r.title && sameTitleGeneration(v, r)) return r;
    changed = true;
    return v;
  });
  return changed ? rows : prev;
}

/** Page-owned authority: neither the twenty-row index nor failed reads mean a complete directory. */
export function createProjectsController(active: () => boolean = () => true, trackTasks = false) {
  const ops = createScopeLane({ active }), swr = createReadSWR(epoch), pendingSet = createKeySet<string>();
  const buckets = signal<Record<string, Bucket>>({}), pins = signal<string[]>([]), legacyRunning = signal<string[]>([]), indexedCheckouts = signal<ReadonlyMap<string, SessionCheckout>>(new Map());
  const taskRunObservedAt = signal<ReadonlyMap<string, number>>(new Map()), indexReady = signal(false), taskSettleSupported = signal(true), taskSettlements = signal<ReadonlyMap<string, { settled: boolean; acknowledged: boolean }>>(new Map());
  const visibleCounts = signal<Record<string, number>>({}), worktrees = signal<Record<string, Worktree[]>>({}), branches = signal<string[]>([]), error = signal(''), loading = signal(false), notice = signal('');
  const order = signal<OrderSnapshot | null>(null), treeOrders = signal<Record<string, WorktreeOrder>>({}), dirty = signal<Record<string, boolean>>({}), remoteDeletes = signal<Array<{ project: Project; tree: Worktree }>>([]);
  const undoRows = signal<ProjectSession[]>([]), archiveUndoDeadline = signal(0), archiveFailures = signal<ProjectSession[]>([]), searchResults = signal<ProjectSession[]>([]), searchMore = signal(false), searching = signal(false);
  const taskGit = signal(new Map<string, { isGitRepository: boolean; branch: string | null }>()), canonicalRoots = signal<ReadonlyMap<string, string>>(new Map()), pending = () => pendingSet.values() as string[];
  const running = computed(() => { const w = sessionWork(); return w.authoritative ? [...w.executing] : legacyRunning(); });
  if (trackTasks) effect(() => { const live = new Set([...running(), ...sessionWork().running]); untracked(() => { const prev = taskRunObservedAt(); if (prev.size !== live.size || [...live].some(id => !prev.has(id))) { const now = Date.now(); taskRunObservedAt.set(new Map([...live].map(id => [id, prev.get(id) ?? now]))); } }); });

  const archiveUndoTimer = createTimeout(), indexTimer = createTimeout(), treeOrderTimer = createTimeout();
  const dismissArchiveUndo = () => { archiveUndoTimer.clear(); batch(() => { archiveUndoDeadline.set(0); undoRows.set([]); }); };
  const archiveOps = new Map<string, ProjectSession[]>(), taskGitFlights = new Map<string, Promise<void>>(), flights = new Map<string, Promise<void>>(), treeOrderFlights = new Map<string, Promise<WorktreeOrder>>(), treeCatalogRevs = new Map<string, number>();
  const deletes = projectsDeleteJournal(), deleteBatches = signal(deletes.batches()), deletedIDs = signal(deletes.hiddenIDs());
  const stopDeletes = deletes.observe(() => { deleteBatches.set(deletes.batches()); deletedIDs.set(deletes.hiddenIDs()); });
  const attentionKey = () => JSON.stringify([epoch(), app.connection()?.id]), attention = signal(projectsAttention.snapshot(attentionKey()));
  let observedAttKey: string | undefined, stopAttention: (() => void) | undefined, displayRev = app.hostDisplayRevision(), acceptLegacyStatus = createSessionStatusEventFence();
  let alive = true, searchRev = 0, searchCursor: string | null = null, searchTerm = '', activityRev = 0, catalogRev = 0, taskWriteRev = 0, appliedRootIndexSeq = 0;
  let wasOnline = untracked(() => (typeof app.online === 'function' ? app.online() : true));

  effect(() => { const w = sessionWork(); if (w.authoritative) untracked(() => { const p = legacyRunning(); if (p.length !== w.executing.size || p.some(id => !w.executing.has(id))) { activityRev++; legacyRunning.set([...w.executing]); } }); });
  effect(() => {
    app.runtimeScope(); ops.lane(); lifecycle(); const key = attentionKey(), displayed = app.hostDisplayRevision();
    untracked(() => {
      if (displayed !== displayRev) { displayRev = displayed; legacyRunning.set([]); }
      if (!alive || !ops.displayCurrent() || key === observedAttKey) return;
      if (observedAttKey !== undefined) acceptLegacyStatus = createSessionStatusEventFence();
      stopAttention?.(); observedAttKey = key;
      stopAttention = projectsAttention.observe(key, () => attention.set(projectsAttention.snapshot(key)));
      attention.set(projectsAttention.snapshot(key));
    });
  });

  const current = () => alive && ops.current(), scope = () => { const lane = ops.capture(); return () => alive && lane.current(); };
  const fail = (f: unknown) => { if (current()) error.set(errMsg(f)); };
  ops.onRetire(() => { searchRev++; swr.suspend(); flights.clear(); treeOrderFlights.clear(); taskGitFlights.clear(); dismissArchiveUndo(); loading.set(false); searching.set(false); pendingSet.clear(); });

  async function runLane<T>(work: (req: ScopeLaneRequest, valid: () => boolean) => Promise<T>, onError = fail): Promise<T | undefined> {
    const lane = ops.capture(), valid = () => alive && lane.current(); if (!current()) return;
    try { return await work(lane.request, valid); } catch (f) { if (valid()) onError(f); }
  }
  async function withPending<T>(key: string, work: (req: ScopeLaneRequest, valid: () => boolean) => Promise<T>): Promise<T | undefined> {
    const lane = ops.capture(); if (!current() || pendingSet.peekHas(key)) return;
    const valid = () => alive && lane.current(); error.set(''); pendingSet.add(key);
    try { return await work(lane.request, valid); } catch (f) { if (valid()) fail(f); } finally { if (valid()) pendingSet.delete(key); }
  }
  async function walkPages(req: ScopeLaneRequest, valid: () => boolean, baseUrl: string, onRow: (value: unknown) => void, pageErr: string, cursorErr: string) {
    const seen = new Set<string>(); let cursor: string | null = null;
    do {
      const page = record(await req(`${baseUrl}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)); if (!valid()) return false;
      if (!Array.isArray(page.data)) throw new Error(pageErr);
      for (const value of page.data) onRow(value);
      cursor = text(record(page.cursor).next) || null;
      if (cursor && seen.has(cursor)) throw new Error(cursorErr);
      if (cursor) seen.add(cursor);
    } while (cursor);
    return true;
  }
  const setArchived = async (req: ScopeLaneRequest, row: ProjectSession, archivedAt: number) => {
    const res = record(await req(`/api/yuri/sessions/${encodeURIComponent(row.id)}/archive`, 'PUT', { archivedAt, directory: row.directory }));
    if (archivedAt > 0 && record(res.session).id !== row.id) throw new Error('Invalid archive response');
    return sessionFrom(res.session, row.directory);
  };

  const visibleCount = (dir: string) => visibleCounts()[dir] ?? 3;
  const setVisibleCount = (k: string, n: number) => { if (current()) visibleCounts.set({ ...visibleCounts(), [k]: n }); };
  const showFewer = (dir: string) => setVisibleCount(dir, 3);
  const showMore = (dir: string) => { if (current() && !pendingSet.peekHas(dir)) { const next = visibleCount(dir) + 7; setVisibleCount(dir, next); const b = buckets()[dir]; if ((byDirectory().get(dir)?.length ?? 0) < next && (!b || b.hasMore)) void loadDirectory(dir); } };

  const sessions = computed(() => {
    const currentBuckets = buckets();
    const bucketRows = Object.values(currentBuckets).flatMap(b => b.sessions);
    const bucketById = new Map(bucketRows.map(r => [r.id, r]));
    const pinSet = new Set(pins());
    const merged = new Map<string, ProjectSession>();
    for (const row of bucketRows) merged.set(row.id, row);
    for (const raw of app.sessions()) {
      const existing = bucketById.get(raw.id);
      if (existing) {
        const rawAct = sessionActivityAt(raw), existingAct = projectSessionActivity(existing);
        const fresher = rawAct > existingAct || raw.updated > existing.updated || (raw.title !== existing.title && raw.updated >= existing.updated);
        if (fresher) {
          merged.set(raw.id, {
            ...existing,
            ...raw,
            pinned: existing.pinned || pinSet.has(raw.id),
            archived: false,
            activity: rawAct > 0 ? rawAct : existing.activity,
          });
        }
        continue;
      }
      if (!currentBuckets[raw.directory]?.loaded) {
        merged.set(raw.id, { ...raw, pinned: pinSet.has(raw.id), archived: false, activity: sessionActivityAt(raw) });
      }
    }
    return merge(deleteBatches().flatMap(b => b.rows), [...merged.values()]).filter(r => !r.archived && !r.parentID && !deletedIDs().has(r.id));
  });
  const byDirectory = computed(() => {
    const idx = new Map<string, ProjectSession[]>();
    for (const r of sessions()) (idx.get(r.directory) ?? idx.set(r.directory, []).get(r.directory)!).push(r);
    for (const [dir, rows] of idx) idx.set(dir, orderedProjectSessions(rows, normalizePath(dir), order(), pins()));
    return idx;
  });
  const projectRegistry = computed(() => app.projects().map(p => ({ id: p.id, normalizedPath: p.path, paths: p.paths })));
  const projectTrees = computed(() => {
    const reg = projectRegistry(), localTrees = worktrees(), byRootID = new Map(reg.map(p => [normalizePath(p.normalizedPath), p.id]));
    const known = new Map(reg.map(p => [p.id, [...(localTrees[p.normalizedPath] ?? [])]])), linked = new Map<string, { projectID: string; tree: Worktree } | null>();
    for (const row of sessions()) {
      const m = readSessionWorktreeMetadata(row); if (!m || normalizePath(row.directory) !== normalizePath(m.path)) continue;
      const pid = m.projectId && known.has(m.projectId) ? m.projectId : byRootID.get(m.projectDirectory); if (!pid) continue;
      const prior = linked.get(m.path);
      if (prior === null || (prior && prior.projectID !== pid)) linked.set(m.path, null);
      else if (!prior) linked.set(m.path, { projectID: pid, tree: { path: m.path, name: m.name ?? nameOf(m.path), branch: m.branch ?? '' } });
    }
    for (const link of linked.values()) if (link) known.get(link.projectID)?.push(link.tree);
    const byRoot = new Map<string, Worktree[]>();
    for (const p of reg) byRoot.set(p.normalizedPath, [...(byRoot.get(p.normalizedPath) ?? []), ...(known.get(p.id) ?? [])]);
    return byRoot;
  });
  const baseOwnership = computed(() => createSessionOwnershipIndex(sessions(), projectRegistry(), projectTrees(), false));
  const unresolvedKey = computed(() => baseOwnership().unresolvedOpenCodeProjectIds.join('\n'));
  // Canonical roots are stable per Host project id; a lane change on the same Host skips the read until an id it has not answered appears.
  let canonicalRootsOwner: unknown, canonicalRootsAsked = new Set<string>();
  effect(() => {
    const key = trackTasks ? unresolvedKey() : '', lane = ops.lane(); if (!key || !lane?.current()) return;
    untracked(() => {
      const owner = app.hostDisplayRevision() + '\0' + (app.connection()?.id ?? ''), ids = key.split('\n');
      if (owner === canonicalRootsOwner && ids.every(id => canonicalRootsAsked.has(id))) return;
      void lane.request('/api/project').then(v => { if (lane.current() && Array.isArray(unwrap(v))) { canonicalRootsOwner = owner; canonicalRootsAsked = new Set(ids); canonicalRoots.set(new Map(list(unwrap(v)).flatMap(p => { const id = text(p.id), root = normalizePath(text(p.canonical)); return id && root ? [[id, root] as const] : []; }))); } }).catch(fail);
    });
  });
  const projectOwnership = computed(() => baseOwnership().unresolvedOpenCodeProjectIds.some(id => canonicalRoots().has(id)) ? createSessionOwnershipIndex(sessions(), projectRegistry(), projectTrees(), false, [], canonicalRoots()) : baseOwnership());
  const worktreesByDir = computed(() => new Map([...projectTrees().values()].flat().map(w => [normalizePath(w.path), w])));
  const checkoutFor = (dir: string) => indexedCheckouts().get(normalizePath(dir));
  const branchLabel = (row: ProjectSession) => { const co = checkoutFor(row.directory); if (co) return formatSessionCheckoutWorktree(co); const linked = worktreesByDir().get(normalizePath(row.directory)); return sessionBranchLabel(row) ?? (linked ? formatWorktreeFooterLabel({ ...linked, label: linked.branch || linked.name }) : null); };
  const taskProjectGit = (dir: string) => taskGit().get(normalizePath(dir));
  const loadTaskProjectGit = (dir: string) => {
    const key = normalizePath(dir); if (!trackTasks || !key || !current()) return Promise.resolve();
    return dedupeFlight(taskGitFlights, key, () => runLane(async (req, valid) => {
      const res = record(await req(`/api/git/status?${query(dir)}&mode=light`)); if (!valid()) return;
      const isGitRepository = res.isGitRepository !== false; if (isGitRepository && res.current !== null && typeof res.current !== 'string') return;
      const branch = isGitRepository ? text(res.current).trim() || null : null, prev = taskGit().get(key);
      if (prev?.branch === branch && prev.isGitRepository === isGitRepository) return;
      const next = new Map(taskGit()); next.delete(key); next.set(key, { isGitRepository, branch });
      if (next.size > 100) next.delete(next.keys().next().value!);
      taskGit.set(next);
    }, () => {}));
  };

  async function loadOrder() { const lane = ops.capture(), val = orderSnapshot(await lane.request('/api/session-folders/order')); if (alive && lane.current() && (!order() || val.revision >= order()!.revision)) order.set(val); }
  const executingTasks = computed(() => new Set([...running(), ...sessionWork().executing]));
  const taskStartedAt = (r: ProjectSession): number | undefined => {
    const w = sessionWork(), start = w.executionStartedAt.get(r.id);
    if (start !== undefined) return start;
    if (executingTasks().has(r.id)) {
      const b = buckets()[r.directory];
      const indexed = b?.indexed?.has(r.id) ? b.indexedRunStarts?.get(r.id) : readRemoteTaskRunStartedAt(r);
      if (indexed != null) return indexed;
    }
    return w.runStartedAt.get(r.id);
  };
  const taskActivity = (row: ProjectSession, snapshot = order()) => {
    const activity = projectSessionActivity(row), baseline = snapshot?.sessionOrderActivityByScope[TASK_SESSION_ORDER_SCOPE]?.[row.id];
    if (baseline === undefined || activity <= baseline) return activity;
    // Progress within a run already covered by the drop must not promote the row again.
    const start = taskStartedAt(row);
    const sameRun = start === undefined ? taskRunObservedAt().has(row.id) : start <= baseline;
    return sameRun ? baseline : activity;
  };
  const reorder = (scopeKey: string, activeID: string, overID: string, visibleIDs?: readonly string[], projectID?: string, extraItems?: readonly { id: string; activity: number; projectId?: string }[]) =>
    activeID === overID ? Promise.resolve() : withPending(`order:${scopeKey}`, async (req, valid) => {
      const extras = scopeKey === PINNED_SESSION_ORDER_SCOPE || scopeKey === TASK_SESSION_ORDER_SCOPE ? (extraItems ?? []) : [];
      const resolveRows = (snap: OrderSnapshot | null) => {
        if (projectID) return orderedProjectSessions(projectOwnership().sessionsByProject.get(projectID) ?? [], scopeKey, snap, pins());
        if (scopeKey === PINNED_SESSION_ORDER_SCOPE) { const pinSet = new Set(pins()); return orderedProjectSessions(sessions().filter(r => pinSet.has(r.id)), scopeKey, snap, pins()); }
        if (scopeKey === TASK_SESSION_ORDER_SCOPE) { const pinSet = new Set(pins()); return orderedProjectSessions(sessions().filter(r => !pinSet.has(r.id) && !r.archived), scopeKey, snap, pins(), r => taskActivity(r, snap)); }
        const norm = normalizePath(scopeKey);
        return orderedProjectSessions(sessions().filter(r => normalizePath(r.directory) === norm), norm, snap, pins());
      };
      const buildOrder = (snap: OrderSnapshot | null, rows: ProjectSession[]) => {
        const localIds = rows.map(r => r.id), allowed = new Set(localIds), rowIds = [...localIds];
        for (const item of extras) if (!allowed.has(item.id)) { allowed.add(item.id); rowIds.push(item.id); }
        if (!allowed.has(activeID) || !allowed.has(overID)) return null;
        const ids = visibleIDs ? visibleIDs.filter(id => allowed.has(id)) : [...rowIds];
        const from = ids.indexOf(activeID), to = ids.indexOf(overID);
        if (from < 0 || to < 0 || from === to) return null;
        ids.splice(from, 1); ids.splice(to, 0, activeID);
        const seen = new Set(ids), hidden: string[] = [];
        for (const id of rowIds) if (!seen.has(id)) { seen.add(id); hidden.push(id); }
        for (const id of snap?.sessionOrderByScope[scopeKey] ?? []) if (!seen.has(id)) { seen.add(id); hidden.push(id); }
        const activity: Record<string, number> = Object.fromEntries(rows.map((r, i) => [localIds[i]!, scopeKey === TASK_SESSION_ORDER_SCOPE
          ? Math.max(projectSessionActivity(r), taskStartedAt(r) ?? 0) : r.activity ?? sessionActivityAt(r)]));
        for (const item of extras) if (!(item.id in activity)) activity[item.id] = item.activity;
        return { order: [...ids, ...hidden], activity };
      };
      const confirmedBefore = order(), initialRows = resolveRows(confirmedBefore), initial = buildOrder(confirmedBefore, initialRows);
      if (!initial) return;
      order.set({
        revision: confirmedBefore?.revision ?? 0,
        sessionOrderByScope: { ...(confirmedBefore?.sessionOrderByScope ?? {}), [scopeKey]: initial.order },
        sessionOrderActivityByScope: { ...(confirmedBefore?.sessionOrderActivityByScope ?? {}), [scopeKey]: initial.activity },
      });
      let latest = confirmedBefore;
      try {
        latest = orderSnapshot(await req('/api/session-folders/order'));
        if (!valid()) return;
        const rows = resolveRows(latest), payload = buildOrder(latest, rows);
        if (!payload) { order.set(latest); return; }
        const res = orderSnapshot(await req('/api/session-folders/order', 'POST', { scopeKey, order: payload.order, activity: payload.activity, onlyIfAbsent: false }));
        if (valid() && (!order() || res.revision >= (latest?.revision ?? 0))) order.set(res);
      } catch (failure) {
        if (valid()) order.set(latest ?? confirmedBefore);
        throw failure;
      }
      if (!valid()) return;
      const owner = projectID ?? projectOwnership().bySessionId.get(activeID)?.projectId ?? extras.find(i => i.id === activeID)?.projectId;
      if (owner) await req('/api/config/settings', 'PUT', { promoteProjects: { activity: { [owner]: Date.now() } } });
    });

  const patchBuckets = (fn: (rows: ProjectSession[]) => ProjectSession[]) => buckets.set(Object.fromEntries(Object.entries(buckets()).map(([p, b]) => [p, { ...b, sessions: fn(b.sessions) }])));
  const upsertBucket = (row: ProjectSession) => { const old = buckets()[row.directory]; buckets.set({ ...buckets(), [row.directory]: { ...old, sessions: merge(old?.sessions ?? [], [row]), cursor: old?.cursor ?? null, loaded: old?.loaded ?? false, hasMore: old?.hasMore ?? true } }); };
  const removeRows = (ids: Set<string>) => { catalogRev++; patchBuckets(rows => rows.filter(i => !ids.has(i.id))); pins.set(pins().filter(id => !ids.has(id))); app.sessions.set(app.sessions().filter(i => !ids.has(i.id))); searchResults.set(searchResults().filter(i => !ids.has(i.id))); };
  async function collectSessionTrees(seeds: ProjectSession[]) {
    const lane = ops.capture(), valid = () => alive && lane.current(), rows = [...seeds], pos = new Map(rows.map((r, i) => [r.id, i]));
    for (let i = 0; i < rows.length; i++) {
      const parent = rows[i]!;
      if (!await walkPages(lane.request, valid, `/api/session?parentID=${encodeURIComponent(parent.id)}&limit=50&order=desc`, value => {
        const child = sessionFrom(value, parent.directory); if (child.parentID !== parent.id) throw new Error('Invalid child session parent');
        const idx = pos.get(child.id);
        if (idx === undefined) { pos.set(child.id, rows.length); rows.push(child); } else { if (rows[idx]?.parentID !== child.parentID) throw new Error('Invalid cyclic session tree'); rows[idx] = child; }
      }, 'Invalid child session page', 'Child session cursor did not advance')) return null;
    }
    return rows;
  }
  const scheduleDelete = (root: ProjectSession) => deletedIDs().has(root.id) ? Promise.resolve() : withPending(root.id, async (_req, valid) => { const rows = await collectSessionTrees([root]); if (rows && valid()) { catalogRev++; deletes.schedule(rows); } });
  function undoDelete(id: string) {
    if (!current()) return false;
    const rows = deletes.batches().find(b => b.id === id)?.rows; if (!rows || !deletes.undo(id)) return false;
    catalogRev++; const next = { ...buckets() };
    for (const row of rows) { const old = next[row.directory]; next[row.directory] = { ...old, sessions: merge([row], old?.sessions ?? []), cursor: old?.cursor ?? null, loaded: old?.loaded ?? false, hasMore: old?.hasMore ?? true }; }
    buckets.set(next); return true;
  }
  async function archiveRows(rows: ProjectSession[], onArchived?: (row: ProjectSession) => void) {
    const lane = ops.capture(), valid = () => alive && lane.current(), archived: ProjectSession[] = [], failures: unknown[] = [];
    catalogRev++;
    for (const row of [...rows].reverse()) {
      if (!valid()) return;
      if (row.archived) continue;
      try {
        const confirmed = await setArchived(lane.request, row, Date.now());
        if (!confirmed.archived || normalizePath(confirmed.directory) !== normalizePath(row.directory)) throw new Error('Session archive was not confirmed');
        if (valid()) { archived.push(row); removeRows(new Set([row.id])); onArchived?.(row); }
      } catch (f) { failures.push(f); }
    }
    if (!valid()) return;
    if (archived.length) {
      const now = Date.now(), prior = archiveUndoDeadline() > now ? undoRows() : [];
      batch(() => { undoRows.set(merge(prior, archived)); archiveUndoDeadline.set(now + ARCHIVE_UNDO_MS); });
      archiveUndoTimer.schedule(dismissArchiveUndo, ARCHIVE_UNDO_MS);
    }
    if (failures.length) fail(failures[0]);
    return !failures.length;
  }
  const archiveTree = (root: ProjectSession) => withPending(root.id, async (_req, valid) => {
    const rows = await collectSessionTrees(archiveOps.get(root.id) ?? [root]); if (!rows || !valid()) return;
    archiveOps.set(root.id, rows);
    const ok = await archiveRows(rows, a => { rows[rows.findIndex(r => r.id === a.id)] = { ...a, archived: true }; }); if (!valid()) return;
    archiveFailures.set(ok ? archiveFailures().filter(r => r.id !== root.id) : [...archiveFailures().filter(r => r.id !== root.id), root]);
    if (ok) archiveOps.delete(root.id); return ok;
  });
  const undoArchive = () => Date.now() >= archiveUndoDeadline() ? Promise.resolve(undefined) : withPending('undo-archive', async (req, valid) => {
    const byID = new Map(undoRows().map(r => [r.id, r])), unresolved = new Set(byID.keys());
    const depth = (r: ProjectSession) => { let n = 0, p = r.parentID; const seen = new Set<string>(); while (p && byID.has(p) && !seen.has(p)) { seen.add(p); n++; p = byID.get(p)?.parentID; } return n; };
    catalogRev++;
    for (const row of [...byID.values()].sort((a, b) => depth(a) - depth(b))) {
      if (!valid()) return; if (row.parentID && unresolved.has(row.parentID)) continue;
      try {
        const restored = await setArchived(req, row, 0); if (restored.id !== row.id || restored.archived) throw new Error('Invalid unarchive response');
        if (!valid()) return;
        catalogRev++; upsertBucket(restored); unresolved.delete(row.id); undoRows.set(undoRows().filter(i => i.id !== row.id));
        for (const map of [archiveJournal(), archiveOps]) for (const [k, op] of map) map.set(k, op.map(i => i.id === restored.id ? restored : i));
        if (!restored.parentID) { archiveOps.delete(restored.id); archiveFailures.set(archiveFailures().filter(r => r.id !== restored.id)); }
      } catch {}
    }
    return valid() ? unresolved.size === 0 : undefined;
  });

  function adoptIndexPayload(raw: unknown) {
    const value = record(raw);
    if (value.available !== true || !Array.isArray(value.directories)) throw new Error('Session index unavailable');
    const sync = record(value.sync), syncPaths = (k: string) => new Set(Array.isArray(sync[k]) ? (sync[k] as unknown[]).filter((p): p is string => typeof p === 'string').map(normalizePath) : []);
    const failed = syncPaths('failedDirectories'), pendingDirs = syncPaths('pendingDirectories'), completed = syncPaths('completedDirectories');
    const unexplainedDeficit = typeof sync.completed === 'number' && typeof sync.total === 'number' && sync.completed + failed.size < sync.total;
    const syncIncomplete = value.complete === false || sync.active === true || unexplainedDeficit;
    const incomplete = value.partial === true || syncIncomplete;
    let complete = !incomplete && !failed.size && !pendingDirs.size;
    const next = { ...buckets() }, seen = new Set<string>(), verified: string[] = [], prevSettle = trackTasks ? taskSettlements() : undefined;
    const reportedPins = Array.isArray(value.pinnedSessionIds) ? value.pinnedSessionIds.filter((id): id is string => typeof id === 'string') : null;
    const parsedDirs: Array<{ dir: ReturnType<typeof record>; path: string; key: string; head: ProjectSession[] }> = [];
    const authoritativeDirById = new Map<string, { key: string; activity: number; updated: number }>();
    for (const dir of list(value.directories)) {
      const path = text(dir.directory), key = normalizePath(path); if (!path || !Array.isArray(dir.sessions)) { complete = false; continue; }
      seen.add(path);
      const head = dir.sessions.filter(visibleSession).map(r => sessionFrom(r, path));
      parsedDirs.push({ dir, path, key, head });
      for (const r of head) {
        const act = projectSessionActivity(r), prevOwner = authoritativeDirById.get(r.id);
        if (!prevOwner || act > prevOwner.activity || (act === prevOwner.activity && r.updated >= prevOwner.updated)) {
          authoritativeDirById.set(r.id, { key, activity: act, updated: r.updated });
        }
      }
    }
    const ownedElsewhere = (id: string, key: string) => {
      const owner = authoritativeDirById.get(id);
      return Boolean(owner && owner.key !== key);
    };
    for (const { dir, path, key, head } of parsedDirs) {
      const old = next[path];
      const oldSessions = old ? old.sessions.filter(r => !ownedElsewhere(r.id, key)) : undefined;
      const filteredHead = head.filter(r => !ownedElsewhere(r.id, key));
      const known = !failed.has(key) && !pendingDirs.has(key) && dir.partial !== true && (!incomplete || completed.has(key) || (!syncIncomplete && dir.partial === false));
      if (failed.has(key) || (trackTasks && !known && old)) {
        if (old) {
          const ref = oldSessions ? refreshRows(oldSessions, filteredHead) : undefined;
          if (ref && ref !== old.sessions) next[path] = { ...old, sessions: ref };
        } else if (filteredHead.length) {
          next[path] = { sessions: filteredHead, cursor: null, loaded: false, hasMore: dir.hasMore === true };
        }
        continue;
      }
      const indexed = trackTasks && known ? new Map(filteredHead.map(r => [r.id, r.settledAt])) : undefined;
      const indexedRunStarts = indexed && new Map(filteredHead.flatMap(r => { const s = readRemoteTaskRunStartedAt(r); return s === null ? [] : [[r.id, s] as const]; }));
      if (indexed && prevSettle?.size) for (const [id, sa] of indexed) if (prevSettle.get(id)?.settled === Boolean(sa)) verified.push(id);
      if (old?.loaded && !filteredHead.length && dir.hasMore === true) {
        const sessionsAfterEvict = oldSessions ?? old.sessions;
        if (indexed || sessionsAfterEvict.length !== old.sessions.length) next[path] = { ...old, sessions: sessionsAfterEvict, ...(indexed ? { indexed, indexedRunStarts } : {}) };
        continue;
      }
      const boundary = filteredHead.length ? Math.min(...filteredHead.map(projectSessionActivity)) : 0;
      const tail = old?.loaded && dir.hasMore === true ? (oldSessions ?? []).filter(r => projectSessionActivity(r) <= boundary) : [];
      const indexCursor = typeof dir.nextCursor === 'string' && dir.nextCursor.trim() ? dir.nextCursor.trim() : null;
      next[path] = { sessions: old?.loaded ? merge(tail, filteredHead) : filteredHead, ...(indexed ? { indexed, indexedRunStarts } : {}), cursor: dir.hasMore === true ? (old?.loaded ? old.cursor ?? null : old?.cursor ?? indexCursor) : null, loaded: old?.loaded ?? false, hasMore: old?.loaded && dir.hasMore === true ? old.hasMore : dir.hasMore === true };
    }
    for (const [p, b] of Object.entries(next)) {
      const key = normalizePath(p);
      const evicted = b.sessions.filter(r => !ownedElsewhere(r.id, key));
      if (evicted.length !== b.sessions.length) next[p] = { ...b, sessions: evicted };
    }
    if (trackTasks && complete) for (const [p, b] of Object.entries(next)) if (!seen.has(p) && b.indexed?.size) next[p] = { ...b, indexed: new Map(), indexedRunStarts: undefined };
    batch(() => {
      indexedCheckouts.set(indexSessionCheckouts(list(value.directories).map(e => ({ directory: text(e.directory), checkout: e.checkout })), indexedCheckouts()));
      buckets.set(next); indexReady.set(complete);
      if (trackTasks && typeof value.supportsTaskSettle === 'boolean') taskSettleSupported.set(value.supportsTaskSettle);
      if (reportedPins) pins.set(reportedPins);
      if (verified.length) { const rem = new Map(taskSettlements()); verified.forEach(id => rem.delete(id)); taskSettlements.set(rem); }
    });
    return complete;
  }

  async function snapshot() {
    const lane = ops.capture(), valid = () => alive && lane.current(), rev = catalogRev, taskRev = taskWriteRev;
    const raw = await sessionIndexReader.read(path => lane.request(path), sessionIndexOwner(app.connection()?.id, app.connection()?.authorizationID));
    const value = record(raw);
    if (value.available !== true || !Array.isArray(value.directories)) throw new Error('Session index unavailable');
    if (!valid() || rev !== catalogRev || taskRev !== taskWriteRev) return false;
    adoptIndexPayload(raw);
    await Promise.allSettled(pins().filter(id => !sessions().some(r => r.id === id)).map(async id => { const row = sessionFrom(record(await lane.request(`/api/yuri/session-index/session/${encodeURIComponent(id)}`)).session); if (valid() && rev === catalogRev && taskRev === taskWriteRev) upsertBucket(row); }));
    return true;
  }
  async function changeTaskSettlement(row: ProjectSession, settled: boolean) {
    const indexed = () => buckets()[row.directory]?.indexed, key = `task-settle:${row.id}`;
    if (!current() || !taskSettleSupported() || row.archived || pending().some(id => id.startsWith('task-settle:')) || !indexed()?.has(row.id)) return;
    const op = ops.capture(), prev = taskSettlements().get(row.id), desired = prev?.settled ?? settled;
    const matches = () => indexed()?.has(row.id) && Boolean(indexed()?.get(row.id)) === desired;
    const remember = (acknowledged: boolean) => taskSettlements.set(new Map(taskSettlements()).set(row.id, { settled: desired, acknowledged }));
    const clear = () => { const next = new Map(taskSettlements()); next.delete(row.id); taskSettlements.set(next); };
    pendingSet.add(key);
    try {
      if (prev) { if (!await snapshot() || !op.current()) return; if (matches() || prev.acknowledged) return clear(); if (!taskSettleSupported() || !indexed()?.has(row.id)) return; }
      const blk = readProjectsBlocking(attention().blockingByDirectory, row.directory, row.id);
      if (desired && (running().includes(row.id) || sessionWork().running.has(row.id) || blk.hasPendingQuestion || blk.hasPendingPermission)) return;
      remember(false); await op.request(`/api/yuri/session-index/session/${encodeURIComponent(row.id)}/settle`, desired ? 'POST' : 'DELETE'); if (!op.current()) return;
      taskWriteRev++; remember(true); if (await snapshot() && op.current() && matches()) clear();
    } catch (f) { if (op.current() && record(f).status === 501) { taskSettleSupported.set(false); clear(); } }
    finally { if (op.current()) pendingSet.delete(key); }
  }
  function refresh(force = true) {
    if (!current()) return Promise.resolve();
    const lane = ops.capture();
    return swr.load(async ticket => {
      const valid = () => ticket() && alive && lane.current(); if (!valid()) return false;
      loading.set(true); error.set(''); const actStart = activityRev;
      try {
        const [index, ...others] = await Promise.allSettled([snapshot(), loadOrder(), (async () => {
          if (sessionWork().authoritative) return;
          const v = unwrap(await lane.request('/api/session/active'));
          if (!v || typeof v !== 'object' || Array.isArray(v) || Object.values(v).some(i => record(i).type !== 'running')) throw new Error('Invalid active snapshot');
          if (valid() && actStart === activityRev) legacyRunning.set(Object.keys(v));
        })()] as const);
        for (const r of [index, ...others]) if (valid() && r.status === 'rejected') fail(r.reason);
        return valid() && index.status === 'fulfilled' && index.value && indexReady() && others.every(r => r.status === 'fulfilled');
      } finally { if (valid()) loading.set(false); }
    }, force);
  }
  const loadDirectory = (directory: string, reset = false) => {
    const lane = ops.capture(), old = buckets()[directory];
    if (!current() || (!flights.has(directory) && !reset && old?.loaded && !old.hasMore)) return Promise.resolve();
    return dedupeFlight(flights, directory, async () => {
      const valid = () => alive && lane.current(), rev = catalogRev; pendingSet.add(directory);
      try {
        const initialCursor = reset ? null : old?.cursor;
        let cursor = initialCursor;
        let page = projectsSessionPage(await lane.request(`/api/session?${query(directory)}&parentID=null&limit=20&order=desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`), directory);
        if (!valid() || rev !== catalogRev) return;
        if (page.cursor && page.cursor === cursor) throw new Error('Session cursor did not advance');
        let rows = page.sessions.filter(r => r.directory === directory && !r.archived);
        if (!reset && !initialCursor && page.cursor && old?.sessions.length) {
          const knownIds = new Set(old.sessions.map(r => r.id));
          if (rows.every(r => knownIds.has(r.id))) {
            cursor = page.cursor;
            const nextPage = projectsSessionPage(await lane.request(`/api/session?${query(directory)}&parentID=null&limit=20&order=desc&cursor=${encodeURIComponent(cursor)}`), directory);
            if (!valid() || rev !== catalogRev) return;
            if (nextPage.cursor && nextPage.cursor === cursor) throw new Error('Session cursor did not advance');
            rows = merge(rows, nextPage.sessions.filter(r => r.directory === directory && !r.archived));
            page = nextPage;
          }
        }
        buckets.set({ ...buckets(), [directory]: { ...buckets()[directory], sessions: reset ? rows : merge(buckets()[directory]?.sessions ?? [], rows), loaded: true, cursor: page.cursor, hasMore: !!page.cursor } });
      } catch (f) { if (valid()) fail(f); } finally { if (valid()) pendingSet.delete(directory); }
    });
  };
  async function search(term: string, more = false) {
    const lane = ops.capture(); if (!lane.current()) return;
    const valid = () => alive && lane.current(), catStart = catalogRev, rev = ++searchRev, norm = term.trim();
    if (!more) { searchTerm = norm; searchCursor = null; }
    const cursor = more ? searchCursor : null; searching.set(true);
    try {
      const page = projectsSessionPage(await lane.request(`/api/session?parentID=null&limit=30&order=desc${norm ? `&search=${encodeURIComponent(norm)}` : ''}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`));
      if (!valid() || catStart !== catalogRev || rev !== searchRev || norm !== searchTerm) return;
      searchResults.set(more ? merge(searchResults(), page.sessions) : page.sessions); searchCursor = page.cursor; searchMore.set(!!page.cursor && cursor !== page.cursor);
    } catch (f) { if (rev === searchRev) fail(f); } finally { if (lane.current() && rev === searchRev) searching.set(false); }
  }
  const loadTreeOrder = (project: Project) => {
    const lane = ops.capture(), valid = () => alive && lane.current(), path = normalizePath(project.path);
    return dedupeFlight(treeOrderFlights, path, async () => {
      const next = treeOrderFrom(await lane.request(`${treeOrderRoute}?projectDirectory=${encodeURIComponent(path)}`), path);
      if (valid() && (!treeOrders()[path] || next.revision > treeOrders()[path]!.revision)) treeOrders.set({ ...treeOrders(), [path]: next });
      return next;
    });
  };
  const loadWorktrees = (project: Project) => runLane(async (req, valid) => {
    const rev = treeCatalogRevs.get(project.path) ?? 0;
    try {
      const value = await req(`/api/git/worktrees?${query(project.path)}`); if (!Array.isArray(value)) throw new Error('Invalid worktree catalog');
      const rows = list(value).map(r => ({ path: text(r.path), name: text(r.name), branch: text(r.branch) })).filter(r => r.path);
      if (valid() && rev === (treeCatalogRevs.get(project.path) ?? 0)) worktrees.set({ ...worktrees(), [project.path]: rows });
    } catch (f) { if (valid()) fail(f); }
    if (valid()) { try { await loadTreeOrder(project); } catch (f) { if (valid()) fail(f); } }
  });
  const orderedWorktrees = (project: Project) => { const ranks = new Map((treeOrders()[normalizePath(project.path)]?.orderedPaths ?? []).map((p, i) => [normalizePath(p), i])); return (worktrees()[project.path] ?? []).filter(w => normalizePath(w.path) !== normalizePath(project.path)).slice().sort((a, b) => (ranks.get(normalizePath(a.path)) ?? Infinity) - (ranks.get(normalizePath(b.path)) ?? Infinity)); };
  const reorderWorktree = (project: Project, activePath: string, overPath: string) =>
    activePath === overPath ? Promise.resolve() : withPending(`tree-order:${project.path}`, async (req, valid) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const snap = await loadTreeOrder(project); if (!valid()) return;
        const paths = orderedWorktrees(project).map(w => w.path), from = paths.indexOf(activePath), to = paths.indexOf(overPath); if (from < 0 || to < 0) return;
        paths.splice(from, 1); paths.splice(to, 0, activePath);
        const orderedPaths = [...paths, ...snap.orderedPaths.filter(p => !paths.some(v => normalizePath(v) === normalizePath(p)))];
        try {
          const res = record(await req(treeOrderRoute, 'PUT', { requestID: `nsh-tree-order-${Date.now()}-${Math.random().toString(36).slice(2)}`, projectDirectory: snap.projectDirectory, expectedRevision: snap.revision, orderedPaths }));
          if (!Number.isSafeInteger(res.revision) || Number(res.revision) < 0) throw new Error('Invalid worktree order result');
          if (valid()) { treeOrderFlights.delete(normalizePath(project.path)); await loadTreeOrder(project); } return;
        } catch (f) { if (!valid()) return; if (record(f).status !== 409 || attempt === 1) throw f; }
      }
    });
  const loadWorktreeStatus = (tree: Worktree) => runLane(async (req, valid) => { const res = record(await req(`/api/git/status?${query(tree.path)}`)); if (typeof res.isClean !== 'boolean') throw new Error('Invalid worktree status'); if (valid()) { dirty.set({ ...dirty(), [tree.path]: !res.isClean }); return true; } });
  async function deleteRemote(project: Project, tree: Worktree) {
    const lane = ops.capture(), key = `remote:${tree.path}`; if (!current() || pendingSet.peekHas(key) || !tree.branch.trim()) return;
    const valid = () => alive && lane.current(); pendingSet.add(key);
    try {
      if (record(await lane.request(`/api/git/remote-branches?${query(project.path)}`, 'DELETE', { branch: tree.branch.replace(/^refs\/heads\//, '').trim() })).success !== true) throw new Error('Remote branch removal failed');
      if (valid()) { remoteDeletes.set(remoteDeletes().filter(i => i.tree.path !== tree.path)); return true; }
    } catch (f) { if (valid()) { fail(f); if (!remoteDeletes().some(i => i.tree.path === tree.path)) remoteDeletes.set([...remoteDeletes(), { project, tree }]); } }
    finally { if (valid()) pendingSet.delete(key); }
  }
  const mutate = (row: ProjectSession, kind: 'pin' | 'archive' | 'stop' | 'delete' | 'rename', title?: string) =>
    kind === 'archive' ? archiveTree(row) : kind === 'delete' ? scheduleDelete(row) : withPending(row.id, async (req, valid) => {
      if (kind === 'pin') {
        const pinned = pins().includes(row.id);
        try {
          await req(`/api/yuri/session-index/session/${encodeURIComponent(row.id)}/pin`, pinned ? 'DELETE' : 'POST');
        } catch (err) {
          if (!pinned || record(err).status !== 404) throw err;
        }
        if (valid()) pins.set(pinned ? pins().filter(id => id !== row.id) : [...pins(), row.id]);
      }
      else if (kind === 'stop') { await req(`${sessionPath(row.id, 'interrupt')}?${query(row.directory)}`, 'POST', {}); if (valid()) await refresh(); }
      else if (kind === 'rename' && title?.trim()) {
        const trimmed = title.trim();
        await putSessionTitleMetadata(req, row, { titleAuthority: { sessionID: row.id, title: trimmed, revision: `nsh-title-${Date.now()}-${Math.random().toString(36).slice(2)}`, source: 'manual' }, titleRefresh: { activityUpdatedAt: row.activity ?? row.updated, isGenerating: null, requestedAt: null, lastError: null, failedAt: null } });
        if (!valid()) return; await req(`/api/session/${encodeURIComponent(row.id)}`, 'PATCH', { title: trimmed }); if (!valid()) return;
        const rename = <T extends { id: string; title: string }>(rows: T[]) => rows.map(i => i.id === row.id ? { ...i, title: trimmed } : i);
        patchBuckets(rename); app.sessions.set(rename(app.sessions())); searchResults.set(rename(searchResults())); return true;
      }
    });
  const loadBranches = (p: Project) => runLane(async (req, valid) => { const v = record(await req(`/api/git/branches?${query(p.path)}`)); if (!Array.isArray(v.all)) throw new Error('Invalid branch catalog'); if (valid()) branches.set(v.all.filter((b): b is string => typeof b === 'string')); });
  const loadRepository = (p: Project) => runLane(async (req, valid) => { const r = record(await req(`/api/git/check?${query(p.path)}`)); if (typeof r.isGitRepository !== 'boolean') throw new Error('Invalid repository status'); if (valid()) return r.isGitRepository; });
  const smartTitle = (row: ProjectSession) => withPending(row.id, async (req, valid) => { await requestSmartSessionTitle(req, row); if (valid()) return true; });
  const syncMessages = (row: ProjectSession) => running().includes(row.id) ? Promise.resolve() : withPending(row.id, async (req, valid) => {
    if (activeFrom(await req('/api/session/active'), row.id)) throw new Error(t('sessions.sidebar.session.status.active')); if (!valid()) return;
    invalidateSessionHistoryValidation({ kind: 'session', id: row.id, directory: row.directory, title: row.title });
    messagesFrom(await req(`${sessionPath(row.id, 'message')}?${query(row.directory)}&limit=20&order=desc`), false);
    if (valid()) notice.set(t('sessions.sidebar.session.menu.refreshTranscriptSuccess'));
  });
  const updateProjectCatalog = (kind: 'close' | 'reorder', projectID: string, overID?: string) => withPending('project-catalog', async (req, valid) => {
    const settings = record(unwrap(await req('/api/config/settings'))); if (!Array.isArray(settings.projects)) throw new Error('Invalid project catalog'); if (!valid()) return;
    let projects = list(settings.projects); const from = projects.findIndex(p => p.id === projectID); if (from < 0) return;
    const label = text(projects[from]?.label) || text(projects[from]?.name) || nameOf(text(projects[from]?.path));
    if (kind === 'close') projects = projects.filter(p => p.id !== projectID);
    else { const to = projects.findIndex(p => p.id === overID); if (to < 0 || to === from) return; const [moved] = projects.splice(from, 1); projects.splice(to, 0, moved!); }
    const activeProjectId = projects.some(p => p.id === settings.activeProjectId) ? settings.activeProjectId : projects[0]?.id;
    const res = record(unwrap(await req('/api/config/settings', 'PUT', { projects, ...(activeProjectId ? { activeProjectId } : {}) }))); if (!Array.isArray(res.projects)) throw new Error('Invalid saved project catalog');
    if (valid()) { app.projects.set(projectsFrom(res)); notice.set(kind === 'close' ? t('mobile.sessions.toast.projectRemoved', { label }) : ''); return true; }
  });
  const syncProject = (p: Project) => runLane(async (req, valid) => { await loadWorktrees(p); if (!valid()) return; await req('/api/yuri/session-index/sync', 'POST', { directories: unique([p.path, ...(worktrees()[p.path] ?? []).map(w => w.path)]) }); if (valid()) await refresh(); });
  async function removeWorktree(project: Project, tree: Worktree, deleteLocalBranch: boolean, deleteRemoteBranch = false) {
    const lane = ops.capture(); if (!current() || normalizePath(tree.path) === normalizePath(project.path) || pendingSet.peekHas(tree.path)) return;
    const connID = app.connection()?.id; if (!connID) { fail(new Error('Worktree deletion requires a selected connection')); return; }
    const opFlight = JSON.stringify([connID, normalizePath(tree.path)]); if (worktreeRemovalFlights.has(opFlight)) { fail(new Error('Worktree deletion is already pending')); return; }
    worktreeRemovalFlights.add(opFlight); const valid = () => alive && lane.current(); pendingSet.add(tree.path); error.set('');
    try {
      const roots: ProjectSession[] = [];
      if (!await walkPages(lane.request, valid, `/api/session?${query(tree.path)}&parentID=null&limit=50&order=desc`, value => { const row = sessionFrom(value, tree.path); if (normalizePath(row.directory) !== normalizePath(tree.path) || row.parentID) throw new Error('Invalid worktree session scope'); roots.push(row); }, 'Invalid worktree session catalog', 'Worktree session cursor did not advance')) return;
      const opKey = normalizePath(tree.path), journal = archiveJournal(), seeds = new Map((journal.get(opKey) ?? []).map(r => [r.id, r]));
      roots.forEach(r => seeds.set(r.id, r));
      const operation = await collectSessionTrees([...seeds.values()]); if (!valid() || !operation) return;
      if (operation.some(r => normalizePath(r.directory) !== normalizePath(tree.path))) throw new Error('Invalid worktree descendant scope');
      journal.set(opKey, operation); const pos = new Map(operation.map((r, i) => [r.id, i]));
      if (!await archiveRows(operation, r => { operation[pos.get(r.id)!] = { ...r, archived: true }; }) || !valid()) return;
      if (record(await lane.request(`/api/git/worktrees?${query(project.path)}`, 'DELETE', { directory: tree.path, deleteLocalBranch: !!tree.branch.trim() && deleteLocalBranch })).success !== true) throw new Error('Worktree removal failed');
      if (!valid()) return;
      journal.delete(opKey); treeCatalogRevs.set(project.path, (treeCatalogRevs.get(project.path) ?? 0) + 1);
      worktrees.set({ ...worktrees(), [project.path]: (worktrees()[project.path] ?? []).filter(r => r.path !== tree.path) });
      if (deleteRemoteBranch && tree.branch.trim()) await deleteRemote(project, tree);
      if (valid()) { await loadWorktrees(project); return valid(); }
    } catch (f) { if (valid()) fail(f); } finally { worktreeRemovalFlights.delete(opFlight); if (valid()) pendingSet.delete(tree.path); }
  }
  const createWorktree = (project: Project, branch: string, folder: string, startRef: string, mode: 'new' | 'existing' = 'new') =>
    withPending('worktree', async (req, valid) => { const path = await requestWorktree({ request: req, current: valid }, project.path, { mode, branch, folder, startRef }); if (path && valid()) { treeCatalogRevs.set(project.path, (treeCatalogRevs.get(project.path) ?? 0) + 1); await loadWorktrees(project); if (valid()) return path; } });

  effect(() => {
    const snap = typeof sessionIndexSnapshot === 'function' ? sessionIndexSnapshot() : null;
    untracked(() => {
      if (!alive || !snap || snap.seq <= appliedRootIndexSeq || !ops.displayCurrent()) return;
      if (snap.hostID !== app.connection()?.id) return;
      appliedRootIndexSeq = snap.seq;
      try { adoptIndexPayload(snap.payload); } catch { /* Invalid snapshot payload is ignored; explicit refresh handles error reporting. */ }
    });
  });

  effect(() => {
    const onlineNow = typeof app.online === 'function' ? app.online() : true;
    const isCur = current();
    untracked(() => {
      const recovered = onlineNow && !wasOnline;
      wasOnline = onlineNow;
      if (recovered && isCur && (!swr.isFresh() || Boolean(error()))) void refresh(false);
    });
  });

  createRuntimeEvent({ key: 'any', active: () => alive }, events => events.forEach(event => {
    const isGlobal = event.key === 'global';
    const liveEvent = isGlobal && event.type === 'yuri:session-work' ? sessionWorkLifecycleEvent(event) : event;
    const indexChanged = isGlobal && (
      event.type === 'reconnected' ||
      event.type === 'yuri:event-stream-ready' ||
      event.type === 'yuri:session-work-ready' ||
      event.type === 'yuri:session-index-changed' ||
      liveEvent.type === 'session.created' ||
      liveEvent.type === 'session.moved' ||
      liveEvent.type === 'session.deleted'
    );
    const orderChanged = isGlobal && event.type === 'yuri:session-order-changed', queueChanged = isGlobal && event.type === 'yuri:message-queue-changed';
    if (isGlobal && ops.displayCurrent() && liveEvent.type === 'session.moved') {
      const info = record(liveEvent.body.info);
      const sessionID = text(liveEvent.body.sessionID) || text(liveEvent.body.sessionId) || text(info.sessionID) || text(info.id) || text(liveEvent.body.id);
      const targetDir = text(record(liveEvent.body.location).directory) || text(liveEvent.body.directory) || text(info.directory) || liveEvent.directory;
      const projectID = text(liveEvent.body.projectID) || text(info.projectID) || undefined;
      if (sessionID && targetDir) {
        const currentBuckets = buckets();
        let movedRow: ProjectSession | undefined;
        let bucketsChanged = false;
        const nextBuckets: Record<string, Bucket> = {};
        for (const [p, b] of Object.entries(currentBuckets)) {
          const hit = b.sessions.find(r => r.id === sessionID);
          if (hit && normalizePath(p) !== normalizePath(targetDir)) {
            movedRow = applySessionMove([hit], sessionID, targetDir, { projectID })[0] as ProjectSession | undefined;
            bucketsChanged = true;
            nextBuckets[p] = { ...b, sessions: b.sessions.filter(r => r.id !== sessionID) };
          } else {
            nextBuckets[p] = b;
          }
        }
        if (movedRow) {
          const destKey = Object.keys(nextBuckets).find(p => normalizePath(p) === normalizePath(targetDir)) ?? targetDir;
          const dest = nextBuckets[destKey];
          nextBuckets[destKey] = { ...dest, sessions: merge(dest?.sessions ?? [], [movedRow]), cursor: dest?.cursor ?? null, loaded: dest?.loaded ?? false, hasMore: dest?.hasMore ?? true };
        }
        if (bucketsChanged) buckets.set(nextBuckets);
      }
    }
    if (isGlobal && ops.displayCurrent() && isSessionLiveUpdateEvent(liveEvent)) {
      const currentBuckets = buckets();
      let bucketsChanged = false;
      const nextBuckets: Record<string, Bucket> = {};
      for (const [p, b] of Object.entries(currentBuckets)) {
        const updated = applyProjectSessionLiveEvent(b.sessions, liveEvent);
        if (updated !== b.sessions) { bucketsChanged = true; nextBuckets[p] = { ...b, sessions: [...updated] }; }
        else nextBuckets[p] = b;
      }
      if (bucketsChanged) buckets.set(nextBuckets);
      const prevSearch = searchResults();
      const nextSearch = applyProjectSessionLiveEvent(prevSearch, liveEvent);
      if (nextSearch !== prevSearch) searchResults.set([...nextSearch]);
    }
    const work = sessionWork().authoritative ? undefined : sessionWorkLifecycleEvent(event), busy = work && eventBusy(work);
    if (busy === undefined && !indexChanged && !orderChanged && !queueChanged) return;
    if (indexChanged || orderChanged) swr.invalidate();
    if (lifecycle() !== 'active') return;
    if (work && busy !== undefined && ops.displayCurrent() && (isGlobal || current())) {
      const id = eventSessionID(work);
      if (id && acceptLegacyStatus(id, work)) { activityRev++; const prev = legacyRunning(); if (busy !== prev.includes(id)) legacyRunning.set(busy ? [...prev, id] : prev.filter(i => i !== id)); }
    }
    if (!current()) return;
    if ((queueChanged || (isGlobal && event.type === 'reconnected')) && !treeOrderTimer.active()) treeOrderTimer.schedule(() => { if (!current() || lifecycle() !== 'active') return; const valid = scope(); void (async () => { const paths = Object.keys(worktrees()); for (let i = 0; i < paths.length && valid(); i += 2) await Promise.all(paths.slice(i, i + 2).map(p => loadTreeOrder({ id: p, path: p, name: p }).catch(f => { if (valid()) fail(f); }))); })(); }, 120);
    if (queueChanged) return;
    if (orderChanged) { const valid = scope(); void loadOrder().catch(f => { if (valid()) fail(f); }); return; }
    if (indexChanged && !indexTimer.active()) indexTimer.schedule(() => { if (current()) void refresh(false); }, record(event.body.sync).active ? 1000 : 120);
  }));
  const dispose = () => { alive = false; dismissArchiveUndo(); swr.suspend(); searchRev++; stopDeletes(); stopAttention?.(); indexTimer.clear(); treeOrderTimer.clear(); };
  cleanup(dispose);
  return {
    buckets, indexReady, taskSettleSupported, taskSettlements, changeTaskSettlement, visibleCount, setVisibleCount, showMore, showFewer, pins, running, taskRunObservedAt, worktrees, branches, order, treeOrders, dirty, remoteDeletes, orderedWorktrees, loadTreeOrder, reorderWorktree,
    loadWorktreeStatus, deleteRemote, undoRows, archiveUndoDeadline, dismissArchiveUndo, archiveFailures, deleteBatches, undoDelete, retryDelete: (id: string) => deletes.retry(id), attention,
    markViewed: (id: string) => { if (current()) projectsAttention.markSessionViewed(attentionKey(), id); }, markUnread: (id: string) => { if (current()) projectsAttention.markSessionUnread(attentionKey(), id); },
    notice, error, loading, pending, sessions, byDirectory, projectOwnership, branchLabel, checkoutFor, worktreeFor: (dir: string) => worktreesByDir().get(normalizePath(dir)), canonicalRootFor: (projectID: string) => canonicalRoots().get(projectID), taskProjectGit, loadTaskProjectGit, taskStartedAt, taskActivity, searchResults: () => searchResults().filter(r => !deletedIDs().has(r.id)),
    searchMore, searching, current, captureWorktreeOperation: () => ops.capture(), refresh, loadOrder, reorder, undoArchive, smartTitle, syncMessages, updateProjectCatalog, syncProject, loadDirectory, search,
    cancelSearch: () => { searchRev++; searchCursor = null; searchTerm = ''; searching.set(false); }, loadWorktrees, loadBranches, loadRepository, removeWorktree, mutate, createWorktree, dispose,
  };
}
type Controller = ReturnType<typeof createProjectsController>;

function WorktreeRow(props: { project: Project; tree: Worktree; controller: Controller; geometry?: ProjectsOrderGeometry; scroll?: ProjectsScroll; onOrderGesture?: (phase: ProjectsOrderGesturePhase) => void; expanded?: boolean; onSelect: () => void; onNewSession: () => void; onRemoved?: () => void; home?: boolean }) {
  const offset = signal(0), deleting = signal(false), local = signal(false), remote = signal(false), checked = signal(false), dragOffset = signal(0), dragX = signal(0);
  let headerRef: ViewRef | undefined, start = 0, suppress = false, checkRev = 0;
  effect(() => { app.connection(); untracked(() => { checkRev++; checked.set(false); deleting.set(false); offset.set(0); }); });
  const rows = () => props.controller.orderedWorktrees(props.project), pending = () => props.controller.pending().includes(props.tree.path);
  const pan = PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => !props.scroll?.dragging() && !pending() && Math.abs(g.dx) > 10 && Math.abs(g.dx) > Math.abs(g.dy),
    onPanResponderGrant: () => { start = offset(); suppress = true; }, onPanResponderMove: (_, g) => offset.set(Math.max(-112, Math.min(0, start + g.dx))),
    onPanResponderRelease: () => offset.set(offset() < -39 ? -112 : 0), onPanResponderTerminate: () => offset.set(start),
  });
  const gesture = props.geometry ? createProjectsOrderGesture({ id: props.tree.path, ids: () => rows().map(r => r.path), geometry: props.geometry, current: () => props.controller.current() && !props.controller.pending().includes(`tree-order:${props.project.path}`), generation: epoch, offset: v => dragOffset.set(v), horizontal: v => dragX.set(v), started: () => { suppress = true; offset.set(0); }, claim: () => props.scroll?.drag.claim() ?? null, audit: props.onOrderGesture, commit: over => { void props.controller.reorderWorktree(props.project, props.tree.path, over); } }) : undefined;
  const unregister = gesture ? props.scroll?.register(gesture.cancel) : undefined;
  effect(() => { props.controller.current(); props.controller.pending(); props.controller.worktrees(); props.controller.treeOrders(); epoch(); untracked(() => gesture?.reconcile()); });
  cleanup(() => { unregister?.(); gesture?.dispose(); if (props.geometry?.get(props.tree.path) === headerRef) props.geometry?.delete(props.tree.path); });
  const check = async () => { const rev = ++checkRev; checked.set(false); const ok = await props.controller.loadWorktreeStatus(props.tree); if (props.controller.current() && rev === checkRev) checked.set(ok === true); };
  const openDelete = () => { offset.set(0); local.set(false); remote.set(false); deleting.set(true); void check(); };
  const worktreeMenuItems = computed((): NativeActionMenuItem[] => [{ id: 'new', label: t('mobile.sessions.startNewChat'), icon: 'add' }, { id: 'delete', label: t('mobile.projectEdit.deleteWorktreeConfirmButton'), icon: 'delete-bin', role: 'destructive' }]);
  const runWorktreeAction = (action: string | null) => { if (action === 'new') props.onNewSession(); else if (action === 'delete') openDelete(); };
  const menu = async () => { Haptics.impact('light'); const started = epoch(), { action } = await showNativeActionSheet({ title: props.tree.branch || props.tree.name, items: worktreeMenuItems() }); if (props.controller.current() && started === epoch()) runWorktreeAction(action); };
  return <View class="gap-1" style={{ transform: [{ translateX: dragX() }, { translateY: dragOffset() }], zIndex: dragOffset() || dragX() ? 1 : 0 }}>
    <View class="overflow-hidden rounded-xl">
      <If when={offset() < 0}><View class="absolute right-0 top-0 bottom-0 flex-row" style={{ width: 112 }}><Button class="flex-1 bg-secondary items-center justify-center" onPress={() => { offset.set(0); props.onNewSession(); }} accessibilityLabel={t('mobile.sessions.newSessionAria')}><Icon name="add" size={18} /></Button><Button class="flex-1 bg-muted items-center justify-center" disabled={pending()} onPress={openDelete} accessibilityLabel={t('mobile.projectEdit.deleteWorktreeAria', { label: props.tree.branch || props.tree.name })}><Icon name="delete-bin" size={18} /></Button></View></If>
      <View ref={n => { headerRef = n; props.geometry?.set(props.tree.path, n); }} {...pan.panHandlers} class={props.home ? 'flex-row items-center bg-transparent' : 'flex-row items-center bg-card'} style={{ transform: [{ translateX: offset() }], height: props.home ? homeGeometry().worktreeHeight : nativeDensity().forms.worktree.minHeight, ...(props.home && props.expanded ? { borderBottomWidth: 1, borderColor: projectHomeDivider(token('foreground'), colorScheme() === 'dark') } : {}) }}>
        <If when={!!gesture}><View testID={`project-worktree-drag-${props.tree.path}`} {...gesture?.handlers} class="min-w-11 min-h-11 items-center justify-center" accessibilityLabel={t('mobile.projectEdit.dragWorktreeAria', { label: props.tree.branch || props.tree.name })}><Icon name="drag-move-2" size={15} /></View></If>
        <View class="flex-1" onLongPress={() => { suppress = true; void menu(); }}><Button testID={`project-worktree-${props.tree.path}`} class={props.home ? 'flex-1 flex-row items-center gap-1.5 px-2.5 py-1.5' : 'flex-1 flex-row gap-2 min-h-11 px-3 py-2 rounded-xl items-center justify-center'} style={props.home ? { minHeight: homeGeometry().worktreeHeight, paddingHorizontal: 10 * nativeDensity().scale, paddingVertical: 6 * nativeDensity().scale, gap: 6 * nativeDensity().scale, ...mobilePressTransition('row') } : { ...nativeDensity().forms.quiet, ...nativeDensity().forms.inline, ...mobilePressTransition('row') }} activeStyle={mobilePressActiveStyle('row')} onPress={() => { if (suppress) { suppress = false; return; } if (offset()) { offset.set(0); return; } Haptics.impact('light'); props.onSelect(); }}><Icon name="git-branch" size={props.home ? 14 : 15} /><Text class={props.home ? 'flex-1 font-semibold text-foreground' : 'flex-1 text-foreground'} style={{ numberOfLines: 1, ...(props.home ? geometry.title : { fontSize: 14 }) }}>{props.tree.branch || props.tree.name}</Text><If when={props.expanded !== undefined}><Text class="text-muted-foreground" style={{ fontSize: props.home ? 11 : 12 }}>{sessionCount(props.controller.byDirectory().get(props.tree.path)?.length ?? 0)}</Text><Icon name={props.expanded ? 'arrow-down-s' : 'arrow-right-s'} size={14} /></If></Button></View>
        <If when={supportsAnchoredActionMenu()} else={<Button class={props.home ? 'w-9 h-9 items-center justify-center rounded-full' : 'min-h-11 px-3 py-2 rounded-xl items-center justify-center'} style={props.home ? { width: homeGeometry().action, height: homeGeometry().action, ...mobilePressTransition('icon') } : { ...nativeDensity().forms.quiet, ...mobilePressTransition('icon') }} activeStyle={mobilePressActiveStyle('icon')} accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')} onPress={() => { void menu(); }}><Icon name="more-2" size={props.home ? 14 : 16} /></Button>}>
          <NativeActionMenuButton title={props.tree.branch || props.tree.name} class={props.home ? 'w-9 h-9 items-center justify-center rounded-full' : 'min-h-11 px-3 py-2 rounded-xl items-center justify-center'} style={props.home ? { width: homeGeometry().action, height: homeGeometry().action } : nativeDensity().forms.quiet} coverOffset={props.home ? -homeGeometry().action : -44} accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')} items={worktreeMenuItems()} onOpenChange={open => { if (open && offset()) offset.set(0); }} onSelect={action => { if (props.controller.current()) runWorktreeAction(action); }}><Icon name="more-2" size={props.home ? 14 : 16} /></NativeActionMenuButton>
        </If>
      </View>
    </View>
    <Sheet open={deleting()} onOpenChange={e => { if (!pending()) deleting.set(e.open); }} closeOnSwipe={!pending()} closeOnEscape={!pending()} closeOnBackdropPress={!pending()} popupClass="bg-background rounded-t-3xl p-5 gap-3">
      <Text class="text-lg font-semibold text-foreground">{t('mobile.projectEdit.deleteWorktreeTitle')}</Text>
      <Text class="text-sm text-muted-foreground">{t('mobile.projectEdit.deleteWorktreeConfirm', { name: props.tree.branch || props.tree.name })}</Text>
      <If when={props.controller.dirty()[props.tree.path]}><Text class="text-sm text-destructive">{t('mobile.projectEdit.deleteWorktreeDirty')}</Text></If>
      <If when={!!props.tree.branch.trim()}><View class="gap-2"><Button class={quiet} style={nativeDensity().forms.quiet} disabled={pending()} onPress={() => local.set(!local())}><Text class="text-foreground">{t('mobile.projectEdit.deleteLocalBranch')}{local() ? ' ✓' : ''}</Text></Button><Button class={quiet} style={nativeDensity().forms.quiet} disabled={pending()} onPress={() => remote.set(!remote())}><Text class="text-foreground">{t('mobile.projectEdit.deleteRemoteBranch')}{remote() ? ' ✓' : ''}</Text></Button></View></If>
      <If when={props.controller.error()}><Text class="text-sm text-destructive">{props.controller.error()}</Text></If>
      <If when={!checked()}><Button class={quiet} style={nativeDensity().forms.quiet} disabled={pending()} onPress={() => { void check(); }}><Text class="text-foreground">{t('layout.browserProvider.retry')}</Text></Button></If>
      <Button class={action} disabled={!checked() || pending()} onPress={() => { void props.controller.removeWorktree(props.project, props.tree, local(), remote()).then(ok => { if (ok) { deleting.set(false); props.onRemoved?.(); } }); }}><Text class="text-destructive">{t('mobile.projectEdit.deleteWorktreeConfirmButton')}</Text></Button>
      <Button class={quiet} style={nativeDensity().forms.quiet} disabled={pending()} onPress={() => deleting.set(false)}><Text class="text-muted-foreground">{t('gitView.common.cancel')}</Text></Button>
    </Sheet>
  </View>;
}

const RemoteDeleteRetries = (props: { controller: Controller }) => <View><Each of={props.controller.remoteDeletes()}>{i => <Button class={action} disabled={props.controller.pending().includes(`remote:${i().tree.path}`)} onPress={() => { void props.controller.deleteRemote(i().project, i().tree); }}><Text class="text-destructive">{t('mobile.projectEdit.deleteRemoteBranch')} · {i().tree.branch}</Text></Button>}</Each></View>;
const ProjectsMutationRecovery = (props: { controller: Controller }) => <View class="gap-2">
  <Each of={props.controller.deleteBatches()}>{b => <View class="gap-1 rounded-2xl bg-secondary px-3 py-2"><Text class="text-sm text-foreground">{b().phase === 'failed' ? t('sessions.sidebar.session.delete.error') : b().rows.length === 1 ? t('sessions.sidebar.session.delete.success') : t('sessions.sidebar.bulkActions.deletedPlural', { count: b().rows.length })}</Text><If when={b().phase === 'failed'}><Text class="text-sm text-destructive">{b().error}</Text></If><Button testID={`projects-delete-${b().phase}-${b().id}`} class={quiet} disabled={b().phase === 'committing'} onPress={() => { if (b().phase === 'undo') props.controller.undoDelete(b().id); else if (b().phase === 'failed') void props.controller.retryDelete(b().id); }}><Text class="text-foreground">{t(b().phase === 'failed' ? 'layout.browserProvider.retry' : 'sessions.sidebar.undo')}</Text></Button></View>}</Each>
  <Each of={props.controller.archiveFailures()}>{r => <Button class={action} disabled={props.controller.pending().includes(r().id)} onPress={() => { void props.controller.mutate(r(), 'archive'); }}><Text class="text-foreground">{t('sessions.sidebar.bulkActions.archive')} · {r().title} · {t('layout.browserProvider.retry')}</Text></Button>}</Each>
</View>;

function ProjectsArchiveToast(props: { controller: Controller; active?: boolean; onOpenArchivedSessions?: () => void }) {
  const { controller } = props, feedback = signal<ToastMessage | null>(null);
  effect(() => { if (controller.archiveUndoDeadline()) feedback.set(null); });
  const message = computed(() => {
    const deadline = controller.archiveUndoDeadline(); if (!deadline || !controller.undoRows().length || controller.pending().includes('undo-archive')) return null;
    return {
      title: t('sessions.sidebar.session.archive.success'), deadline, duration: ARCHIVE_UNDO_MS,
      undo: { label: t('sessions.sidebar.undo'), onPress: () => { if (controller.archiveUndoDeadline() === deadline) void controller.undoArchive().then(ok => { const cur = controller.archiveUndoDeadline(); if (ok === false && (!cur || cur === deadline)) feedback.set({ kind: 'error', title: t('sessions.sidebar.session.archive.undoFailed') }); }); } },
      secondary: props.onOpenArchivedSessions ? { label: t('settings.yuri.archivedSessions.actions.view'), onPress: () => { if (controller.current() && controller.archiveUndoDeadline() === deadline && Date.now() < deadline) { controller.dismissArchiveUndo(); props.onOpenArchivedSessions?.(); } } } : undefined,
    };
  });
  return <NativeToast testID={feedback() ? 'projects-archive-undo-error' : 'projects-archive-toast'} active={props.active !== false && controller.current()} message={feedback() ?? message()} />;
}

export function createProjectsScroll() {
  const dragging = signal(false), cancellations = new Set<() => void>(), cancel = () => cancellations.forEach(s => s());
  let closeRevealed: (() => void) | undefined, node: ScrollRef | undefined, content: ViewRef | undefined, offset = 0, maximum = 0;
  const dismissSwipe = () => { const c = closeRevealed; closeRevealed = undefined; c?.(); };
  const drag: ProjectsOrderScroll = {
    viewport: async () => { const [m, body] = await Promise.all([node?.measure(), content?.measure()]); if (!m || !body) return null; maximum = Math.max(0, body.bounds.size.height - m.bounds.size.height); return { top: m.pagePosition.y, height: m.bounds.size.height }; },
    offset: () => offset, max: () => maximum, scrollTo: y => node?.scrollTo({ y, animated: false }),
    claim() { if (dragging()) return null; dragging.set(true); let released = false; return () => { if (!released) { released = true; dragging.set(false); } }; },
  };
  return {
    drag, dragging, cancel, dismissSwipe, measure: () => node?.measure(),
    revealSwipe: (c: () => void) => { if (closeRevealed !== c) { dismissSwipe(); closeRevealed = c; } },
    releaseSwipe: (c: () => void) => { if (closeRevealed === c) closeRevealed = undefined; },
    register: (stop: () => void) => { cancellations.add(stop); return () => { cancellations.delete(stop); }; },
    ref: (r: ScrollRef) => { node = r; }, contentRef: (r: ViewRef) => { content = r; },
    onTouchStartCapture: (e: GestureResponderEvent) => { if (e.touches.length > 1) cancel(); },
    onScrollDragStart() { dismissSwipe(); cancel(); }, onContentLayout: cancel,
    onScroll: (e: ScrollEvent) => { offset = Math.max(0, e.offset.y); maximum = Math.max(0, e.contentSize.height - e.size.height); },
  };
}
type ProjectsScroll = ReturnType<typeof createProjectsScroll>;
/** Task cards only carry a selected state while wide; phones keep it undefined. */
const wideRowSelected = (target: ChatTarget) => wideLayout() ? rowSelected(sessionSelectionKey(target)) : undefined;
type ShowRowOptions = (kind: 'session' | 'project', title: string, items: ProjectsRowMenuItem[], current: () => boolean, titleLeading?: () => JSX.Element) => Promise<{ action?: string }>;

function ProjectsSessionGroup(props: { controller: Controller; scope: string; projectID?: string; rows: () => ProjectSession[]; scroll: ProjectsScroll; onOpen: ProjectsNavigation['onOpenChat']; subtitle?: (row: ProjectSession) => string; branch?: (row: ProjectSession) => string | null; sourceDeviceName?: (row: ProjectSession) => string | undefined; home?: boolean; sidebar?: boolean; pagination?: boolean; showRowOptions?: ShowRowOptions }) {
  const capScope = props.scope, capProjectID = props.projectID, geometry: ProjectsSessionGeometry = new Map();
  const overlay = signal<ProjectsSessionDragProjection | null>(null), draggedID = signal<string | null>(null), shifts = signal<ReadonlyMap<string, number>>(new Map());
  const draggedTitle = computed(() => props.rows().find(r => r.id === draggedID())?.title ?? ''), firstID = computed(() => props.rows()[0]?.id), lastID = computed(() => props.rows().at(-1)?.id), ids = () => props.rows().map(r => r.id);
  const current = () => props.scope === capScope && props.projectID === capProjectID && props.controller.current() && !props.controller.pending().includes(`order:${capScope}`);
  const rowMotion = createSessionListMotion({
    items: props.rows,
    keyOf: r => r.id,
    resetKey: () => `${props.scope}\0${props.projectID ?? ''}\0${epoch()}`,
    disabled: () => draggedID() !== null,
    rowStep: () => (props.sidebar ? 34 : props.home ? homeGeometry().rowHeight : nativeDensity().forms.session.minHeight),
    rowGap: () => (props.home ? 0 : (nativeDensity().forms.rowGap?.gap ?? 4)),
    exitMode: 'layout',
  });
  const drag = createProjectsSessionDrag({
    ids, geometry, scroll: props.scroll.drag, generation: epoch, current, batch, holdMovePx: 4,
    onLift: () => Haptics.impact('light'),
    changed(v) { batch(() => { overlay.set(v); if (draggedID() !== (v?.id ?? null)) draggedID.set(v?.id ?? null); if (shifts() !== v?.shifts) shifts.set(v?.shifts ?? new Map()); }); },
    commit: (a, o, vis) => { rowMotion.suppressNext(); if (capProjectID) void props.controller.reorder(capScope, a, o, vis, capProjectID); else void props.controller.reorder(capScope, a, o, vis); },
  });
  const unregister = props.scroll.register(drag.cancel);
  effect(() => { const members = ids(), admitted = current(); epoch(); untracked(() => { const keep = new Set(members); for (const id of geometry.keys()) if (!keep.has(id)) geometry.delete(id); if (!admitted) drag.cancel(); else drag.reconcile(members); }); });
  cleanup(() => { unregister(); drag.dispose(); geometry.clear(); });
  return <View>
    <View testID={`projects-session-group-${props.scope}`} class={props.home ? 'gap-0' : 'gap-1'} style={props.home ? undefined : nativeDensity().forms.rowGap}>
      <Each of={rowMotion.entries()} key={e => e.key}>{entry => {
        const row = () => entry().item;
        return <SessionListAnimatedRow controller={rowMotion} itemKey={() => entry().key} exiting={() => entry().exiting} slotRef={ref => { if (ref) geometry.set(entry().key, ref); else geometry.delete(entry().key); }} style={() => ({ opacity: draggedID() === entry().key ? .3 : 1, transform: [{ translateY: shifts().get(entry().key) ?? 0 }], transitionProperty: 'transform', transitionDuration: draggedID() ? 200 : 0 })}><SessionRow row={row()} controller={props.controller} onOpen={props.onOpen} subtitle={props.subtitle?.(row())} branch={props.branch?.(row())} sourceDeviceName={props.sourceDeviceName?.(row())} showRowOptions={props.showRowOptions} drag={drag} dragScope={props.scope} dragActive={() => draggedID() === entry().key} home={props.home} sidebar={props.sidebar} scroll={props.home ? props.scroll : undefined} first={row().id === firstID()} divider={props.pagination || row().id !== lastID()} /></SessionListAnimatedRow>;
      }}</Each>
    </View>
    <If when={overlay() !== null}><Overlay testID={`projects-session-drag-overlay-${props.scope}`} onCancel={drag.cancel} style={{ position: 'absolute', top: overlay()?.y ?? 0, left: overlay()?.x ?? 0, width: overlay()?.width ?? 0, height: overlay()?.height ?? 0, pointerEvents: 'none' }}><View class="flex-1 flex-row items-center gap-2 rounded-lg border border-border bg-card px-3"><Icon name="chat-thread" size={16} /><Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>{draggedTitle()}</Text></View></Overlay></If>
  </View>;
}

type RemotePinnedEntry = ReturnType<RemoteList['taskRows']>[number];

function ProjectsPinnedGroup(props: {
  controller: Controller;
  remote: RemoteList;
  entries: () => PinnedHomeEntry<ProjectSession, RemotePinnedEntry>[];
  scroll: ProjectsScroll;
  onOpen: ProjectsNavigation['onOpenChat'];
  onOpenRemoteSession?: RemoteProjectNavigation['onOpenRemoteSession'];
  showRowOptions?: ShowRowOptions;
  pinnedSubtitle: (row: ProjectSession) => { projectLabel: string; checkout: PinnedSessionCheckout | null };
  sourceDeviceName?: (row: ProjectSession) => string | undefined;
  sidebar?: boolean;
}) {
  const geometry: ProjectsSessionGeometry = new Map();
  const overlay = signal<ProjectsSessionDragProjection | null>(null), draggedID = signal<string | null>(null), shifts = signal<ReadonlyMap<string, number>>(new Map());
  const draggedTitle = computed(() => {
    const id = draggedID(), entry = id ? props.entries().find(e => e.orderId === id) : undefined;
    return entry ? (entry.kind === 'local' ? entry.local.title : entry.remote.row.title) : '';
  });
  const firstKey = computed(() => props.entries()[0]?.key), lastKey = computed(() => props.entries().at(-1)?.key), ids = () => props.entries().map(e => e.orderId);
  const current = () => props.controller.current() && !props.controller.pending().includes(`order:${PINNED_SESSION_ORDER_SCOPE}`);
  const rowMotion = createSessionListMotion({
    items: props.entries,
    keyOf: e => e.key,
    resetKey: () => `${PINNED_SESSION_ORDER_SCOPE}\0${epoch()}`,
    disabled: () => draggedID() !== null,
    rowStep: () => homeGeometry().rowHeight,
    rowGap: () => 0,
    exitMode: 'layout',
  });
  const drag = createProjectsSessionDrag({
    ids, geometry, scroll: props.scroll.drag, generation: epoch, current, batch, holdMovePx: 4,
    onLift: () => Haptics.impact('light'),
    changed(v) { batch(() => { overlay.set(v); if (draggedID() !== (v?.id ?? null)) draggedID.set(v?.id ?? null); if (shifts() !== v?.shifts) shifts.set(v?.shifts ?? new Map()); }); },
    commit: (a, o, vis) => {
      rowMotion.suppressNext();
      const extraItems = props.entries().flatMap(e => e.kind === 'remote' ? [{ id: e.orderId, activity: e.activity, projectId: e.remote.entry.project.id }] : []);
      void props.controller.reorder(PINNED_SESSION_ORDER_SCOPE, a, o, vis, undefined, extraItems);
    },
  });
  const unregister = props.scroll.register(drag.cancel);
  effect(() => { const members = ids(), admitted = current(); epoch(); untracked(() => { const keep = new Set(members); for (const id of geometry.keys()) if (!keep.has(id)) geometry.delete(id); if (!admitted) drag.cancel(); else drag.reconcile(members); }); });
  cleanup(() => { unregister(); drag.dispose(); geometry.clear(); });
  return <View>
    <View testID={`projects-session-group-${PINNED_SESSION_ORDER_SCOPE}`} class="gap-0">
      <Each of={rowMotion.entries()} key={e => e.key}>{animated => {
        const item = () => animated().item;
        const first = () => item().key === firstKey(), divider = () => item().key !== lastKey();
        const remoteDrag = (() => {
          const orderId = untracked(() => item().orderId);
          return {
            dragHandlers: sessionDragHandlers(drag, orderId),
            dragActive: () => draggedID() === orderId,
            dragClaimed: () => drag.claimed(orderId),
            consumeDragClick: () => drag.consumeClick(orderId),
            cancelDrag: () => drag.cancel(),
          };
        })();
        return <SessionListAnimatedRow
          controller={rowMotion}
          itemKey={() => animated().key}
          exiting={() => animated().exiting}
          slotRef={ref => {
            const cur = item();
            if (ref) geometry.set(cur.orderId, ref);
            else geometry.delete(cur.orderId);
          }}
          style={() => {
            const cur = item();
            return { opacity: draggedID() === cur.orderId ? .3 : 1, transform: [{ translateY: shifts().get(cur.orderId) ?? 0 }], transitionProperty: 'transform', transitionDuration: draggedID() ? 200 : 0 };
          }}
        >
          <If when={item().kind === 'local'} else={<RemoteProjectCard entry={item().remote!.entry} list={props.remote} taskRow={item().remote!.row} compact sidebar={props.sidebar} first={first()} divider={divider()} taskDrag={remoteDrag} onOpenRemoteSession={(target, draft) => props.onOpenRemoteSession?.(target, draft)} />}>
            <SessionRow row={item().local!} controller={props.controller} onOpen={props.onOpen} pinnedSubtitle={props.pinnedSubtitle(item().local!)} sourceDeviceName={props.sourceDeviceName?.(item().local!)} showRowOptions={props.showRowOptions} drag={drag} dragScope={PINNED_SESSION_ORDER_SCOPE} dragActive={() => draggedID() === item().local!.id} home sidebar={props.sidebar} scroll={props.scroll} first={first()} divider={divider()} />
          </If>
        </SessionListAnimatedRow>;
      }}</Each>
    </View>
    <If when={overlay() !== null}><Overlay testID={`projects-session-drag-overlay-${PINNED_SESSION_ORDER_SCOPE}`} onCancel={drag.cancel} style={{ position: 'absolute', top: overlay()?.y ?? 0, left: overlay()?.x ?? 0, width: overlay()?.width ?? 0, height: overlay()?.height ?? 0, pointerEvents: 'none' }}><View class="flex-1 flex-row items-center gap-2 rounded-lg border border-border bg-card px-3"><Icon name="chat-thread" size={16} /><Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>{draggedTitle()}</Text></View></Overlay></If>
  </View>;
}

function SessionRow(props: { row: ProjectSession; controller: Controller; onOpen: (target: ChatTarget) => void; subtitle?: string; pinnedSubtitle?: { projectLabel: string; checkout: PinnedSessionCheckout | null }; branch?: string | null; sourceDeviceName?: string; drag?: ReturnType<typeof createProjectsSessionDrag>; dragScope?: string; dragActive?: () => boolean; home?: boolean; sidebar?: boolean; scroll?: ProjectsScroll; first?: boolean; divider?: boolean; showRowOptions?: ShowRowOptions }) {
  const offset = signal(0), swiping = signal(false), width = signal(0), renaming = signal<(() => boolean) | null>(null), renameMounted = signal(false), title = signal('');
  let start = 0, base = 0, fingerX: number | undefined, swiped = false, mounted = true, hapticDelivered = false, startedWithArchive = false, swipeCurrent: (() => boolean) | undefined, renameTimer: ReturnType<typeof setTimeout> | undefined;
  const swipeActivation = { activeOffsetX: 10, failOffsetY: 12 } as const, revealActivation = { activeOffsetX: 10, failOffsetY: 12, direction: 'left' } as const;
  const actionWidth = () => props.home ? 64 : 56, pinned = () => props.controller.pins().includes(props.row.id);
  const running = () => props.controller.running().includes(props.row.id) || sessionWork().running.has(props.row.id), unread = () => (props.controller.attention().unseenBySession[props.row.id] ?? 0) > 0;
  const titleGenerating = createSessionTitleGeneratingSignal(() => props.row.metadata);
  const blocking = () => readProjectsBlocking(props.controller.attention().blockingByDirectory, props.row.directory, props.row.id);
  const indicator = () => resolveMobileSessionIndicator({ ...blocking(), running: running(), unread: unread() });
  const archiveAvailable = () => { const b = blocking(); return !running() && !b.hasPendingQuestion && !b.hasPendingPermission; };
  const railWidth = () => !props.home || archiveAvailable() ? actionWidth() * 2 : actionWidth(), canFullSwipe = () => !!props.home && archiveAvailable() && width() >= railWidth() + 48;
  const fullDistance = () => Math.min(width() - 16, Math.max(railWidth() + 56, width() * .68)), fullTravel = () => Math.max(fullDistance() + 16, width() - 16);
  const fullProgress = () => !canFullSwipe() ? 0 : Math.max(0, Math.min(1, (-offset() - railWidth()) / Math.max(1, fullDistance() - railWidth())));
  const pinLabel = () => t(pinned() ? 'sessions.sidebar.session.menu.unpin' : 'sessions.sidebar.session.menu.pin');
  const closeRail = () => { offset.set(0); props.scroll?.releaseSwipe(closeRail); }, mutate = (kind: 'pin' | 'archive') => { closeRail(); void props.controller.mutate(props.row, kind); };
  effect(() => {
    const valid = renaming();
    if (valid && !valid()) untracked(() => renaming.set(null));
    else if (valid) untracked(() => { clearTimeout(renameTimer); renameMounted.set(true); });
    else if (untracked(renameMounted)) untracked(() => { clearTimeout(renameTimer); renameTimer = setTimeout(() => { if (!untracked(renaming)) renameMounted.set(false); }, 350); });
  });
  effect(() => { if (!props.controller.current() || props.dragActive?.()) untracked(closeRail); else if (props.home && !archiveAvailable() && offset() < -railWidth()) untracked(() => offset.set(-railWidth())); });
  cleanup(() => { mounted = false; clearTimeout(renameTimer); props.scroll?.releaseSwipe(closeRail); });
  const pan = PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => !props.drag?.claimed(props.row.id) && !props.controller.pending().includes(props.row.id) && Math.abs(g.dx) > 10 && Math.abs(g.dx) > Math.abs(g.dy) && (offset() < 0 || g.dx < 0),
    onPanResponderGrant: e => {
      props.drag?.cancel(); start = offset(); base = start + (fingerX === undefined || e?.pageX === undefined ? 0 : e.pageX - fingerX); swiped = true; hapticDelivered = false; startedWithArchive = archiveAvailable(); swiping.set(true);
      if (props.home) { const { id, directory } = props.row, op = props.controller.captureWorktreeOperation(); swipeCurrent = () => mounted && op.current() && props.row.id === id && props.row.directory === directory; props.scroll?.revealSwipe(closeRail); }
      const lim = startedWithArchive && canFullSwipe() ? fullTravel() : railWidth();
      offset.set(Math.max(-lim, Math.min(0, base)));
    },
    onPanResponderMove: (_, g) => {
      if (props.drag?.claimed(props.row.id) || (props.home && !swipeCurrent?.())) return closeRail();
      const lim = startedWithArchive && canFullSwipe() ? fullTravel() : railWidth(), next = Math.max(-lim, Math.min(0, base + g.dx));
      if (startedWithArchive && canFullSwipe() && !hapticDelivered && -next >= fullDistance()) { hapticDelivered = true; Haptics.impact('medium'); }
      offset.set(next);
    },
    onPanResponderRelease: (_, g) => {
      const admitted = !props.home || swipeCurrent?.(); swipeCurrent = undefined; swiping.set(false);
      if (!admitted || props.drag?.claimed(props.row.id)) return closeRail();
      if (startedWithArchive && canFullSwipe() && -offset() >= fullDistance()) return mutate('archive');
      const vx = g?.vx ?? 0, open = start < 0 ? !(offset() - start > 10 || vx >= 600) : (offset() < -railWidth() * .35 || (vx <= -600 && offset() <= -railWidth() * .2));
      if (open) offset.set(-railWidth()); else closeRail();
    },
    onPanResponderTerminate: () => { const admitted = !props.home || swipeCurrent?.(); swipeCurrent = undefined; swiping.set(false); if (admitted && start < 0) offset.set(Math.max(-railWidth(), start)); else closeRail(); },
    onPanResponderTerminationRequest: () => !swiping(),
    onShouldBlockNativeResponder: () => swiping(),
  });
  const buildRowActionItems = (current: () => boolean = () => mounted && props.controller.current()): ProjectsRowMenuItem[] => {
    const { id } = props.row;
    const executing = () => props.controller.running().includes(id), isRunning = () => executing() || sessionWork().running.has(id), isPending = () => props.controller.pending().includes(id);
    const rename = () => { title.set(props.row.title); renaming.set(current); }, stop = () => { if (executing()) void props.controller.mutate(props.row, 'stop'); }, sync = () => { if (!isRunning()) void props.controller.syncMessages(props.row); };
    const remove = async () => { const res = await showNativeConfirm({ title: t('sessions.sidebar.dialogs.deleteSession.title'), description: t('sessions.sidebar.dialogs.deleteSession.single', { sessionTitle: props.row.title }), actions: [{ id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' }, { id: 'delete', label: t('sessions.sidebar.dialogs.deleteSession.titleAction'), role: 'destructive' }] }); if (res.action === 'delete' && current()) void props.controller.mutate(props.row, 'delete'); };
    const rowTitle = props.row.title.trim() || t('mobile.sessions.untitled');
    const items: ProjectsRowMenuItem[] = buildSessionMenuItems({ pinned: pinned(), shared: false, unread: unread(), onTogglePin: () => mutate('pin'), onToggleRead: !props.row.parentID && !isRunning() ? () => { if (!isRunning()) (unread() ? props.controller.markViewed : props.controller.markUnread)(id); } : undefined, onRename: rename, onRefreshTranscript: sync, refreshTranscriptDisabled: isPending() || executing(), onArchive: (!props.home || archiveAvailable()) ? () => mutate('archive') : undefined, onDelete: () => { void remove(); } }).map(i => ({ ...i, disabled: i.disabled || (i.id !== 'toggleRead' && isPending()) }));
    if (executing()) items.splice(items.findIndex(i => i.id === 'refreshTranscript'), 0, { id: 'stop', icon: 'stop-circle', labelKey: 'mobile.sessions.stopSessionAria', label: t('mobile.sessions.stopSessionAria', { title: rowTitle }), disabled: isPending(), onClick: stop });
    return items;
  };
  const anchoredRowItems = computed<NativeActionMenuItem[]>(() => supportsAnchoredActionMenu() ? toActionMenuItems(buildRowActionItems()) : []);
  const selectRowAction = (action: string) => {
    if (!props.controller.current()) return;
    props.drag?.cancel(); closeRail();
    const { id, directory } = props.row, op = props.controller.captureWorktreeOperation(), current = () => mounted && op.current() && props.row.id === id && props.row.directory === directory;
    const isPending = props.controller.pending().includes(id);
    buildRowActionItems(current).find(i => i.id === action && !i.disabled && (i.id === 'toggleRead' || !isPending))?.onClick();
  };
  async function menu() {
    if (!props.controller.current()) return;
    Haptics.impact('light'); props.drag?.cancel(); closeRail();
    const { id, directory } = props.row, op = props.controller.captureWorktreeOperation(), current = () => mounted && op.current() && props.row.id === id && props.row.directory === directory;
    const isPending = () => props.controller.pending().includes(id);
    const items = buildRowActionItems(current);
    const rowTitle = props.row.title.trim() || t('mobile.sessions.untitled');
    if (props.showRowOptions) {
      const res = await props.showRowOptions('session', rowTitle, items, current);
      if (current()) items.find(i => i.id === res.action && !i.disabled && (i.id === 'toggleRead' || !isPending()))?.onClick();
      return;
    }
    const { action } = await showNativeActionSheet({ title: props.row.title, items: toActionMenuItems(items) });
    if (!current()) return;
    items.find(i => i.id === action && !i.disabled && (i.id === 'toggleRead' || !isPending()))?.onClick();
  }
  const rowCorners = () => { const c = geometry.groupRadius - 1; return { borderTopLeftRadius: props.first ? c : 0, borderTopRightRadius: props.first ? c : 0, borderBottomLeftRadius: props.divider ? 0 : c, borderBottomRightRadius: props.divider ? 0 : c }; };
  const sb = () => props.sidebar === true;
  const sbHeight = () => (props.pinnedSubtitle || props.branch || props.subtitle ? 42 : 32);
  const selected = () => rowSelected(`session:${props.row.id}`);
  const sbInset = () => props.pinnedSubtitle ? 8 : projectsSidebarRowInset;
  const sourceDeviceLabel = () => normalizeSourceDeviceName(props.sourceDeviceName ?? props.row.sourceDeviceName);
  const commitInlineRename = () => {
    if (!renaming()?.() || props.controller.pending().includes(props.row.id)) return;
    const next = title().trim();
    if (!next || next === props.row.title.trim()) { renaming.set(null); return; }
    void (async () => { if (renaming()?.() && await props.controller.mutate(props.row, 'rename', next)) renaming.set(null); })();
  };
  return <View class={sb() ? 'overflow-hidden rounded-lg' : props.home ? 'overflow-hidden' : 'overflow-hidden rounded-xl'} style={sb() ? { marginVertical: 1 } : props.home ? rowCorners() : undefined} onLayout={props.home ? e => { const n = e.bounds.size.width; if (n !== width()) width.set(n); } : undefined}>
    <If when={offset() < 0}><View class="absolute right-0 top-0 bottom-0 flex-row" style={{ width: Math.max(railWidth(), -offset()), transform: [{ translateX: Math.max(0, railWidth() + offset()) }] }}>
      <Button class="bg-accent items-center justify-center" style={{ width: actionWidth(), gap: 3, opacity: 1 - fullProgress() }} disabled={props.controller.pending().includes(props.row.id)} onPress={() => mutate('pin')}><Icon name={pinned() ? 'unpin' : 'pushpin'} size={18} /><Text class="font-medium text-foreground" style={{ fontSize: 10, lineHeight: 12 }}>{pinLabel()}</Text></Button>
      <If when={!props.home || archiveAvailable()}><Button class="absolute right-0 top-0 bottom-0 bg-destructive items-center justify-center" style={{ width: actionWidth() + (Math.max(railWidth(), -offset()) - actionWidth()) * fullProgress(), gap: 3, backgroundColor: props.home ? projectArchiveRailColors.background : undefined }} disabled={props.controller.pending().includes(props.row.id)} onPress={() => { if (!props.home || archiveAvailable()) mutate('archive'); }}><Icon name="archive" size={18} color={props.home ? projectArchiveRailColors.foreground : undefined} /><Text class="font-medium text-white" style={{ fontSize: 10, lineHeight: 12 }}>{t('sessions.sidebar.bulkActions.archive')}</Text></Button></If>
    </View></If>
    <View {...pan.panHandlers} panActivation={props.dragActive?.() || props.controller.pending().includes(props.row.id) || (sb() && !!renaming()) ? undefined : offset() < 0 ? swipeActivation : revealActivation} onTouchStart={e => { fingerX = e.pageX; }} class={props.home ? `flex-row items-center ${selected() ? 'bg-accent' : 'bg-transparent'}` : `flex-row items-center min-h-12 ${props.controller.attention().currentSessionID === props.row.id ? 'bg-accent' : 'bg-card'}`} style={{ transform: [{ translateX: offset() }], transitionProperty: 'transform', transitionTimingFunction: 'ease-out', transitionDuration: props.home && !swiping() && !reduceMotion() ? 150 : 0, minHeight: sb() ? sbHeight() : props.home ? homeGeometry().rowHeight : nativeDensity().forms.session.minHeight }}>
      <If when={!(sb() && renaming())} else={() => <ProjectsSidebarRenameInput testID={`project-session-rename-${props.row.id}`} value={title()} pending={props.controller.pending().includes(props.row.id)} inset={sbInset()} minHeight={sbHeight()} onChange={v => title.set(v)} onCommit={commitInlineRename} onSmartTitle={() => { void (async () => { if (renaming()?.() && await props.controller.smartTitle(props.row)) renaming.set(null); })(); }} />}><>
      <View testID={`project-session-touch-${props.dragScope ?? 'plain'}-${props.row.id}`} class="flex-1" onTouchStartCapture={e => props.drag?.start(props.row.id, e)} onTouchMoveCapture={e => props.drag?.move(props.row.id, e)} onTouchEndCapture={e => props.drag?.finish(props.row.id, e)} onTouchCancelCapture={() => props.drag?.cancel()} onMoveShouldSetResponderCapture={() => props.drag?.claimed(props.row.id) ?? false} onResponderGrant={() => props.drag?.claimed(props.row.id) ?? false} onResponderMove={e => props.drag?.move(props.row.id, e)} onResponderRelease={e => props.drag?.finish(props.row.id, e)} onResponderTerminate={() => props.drag?.cancel()} onResponderTerminationRequest={() => !props.drag?.claimed(props.row.id)}>
        <Button testID={`project-session-${props.row.id}`} class={props.home ? 'flex-1 flex-row items-center bg-transparent' : 'flex-1 flex-row items-center gap-2 px-3 py-3 min-h-12'} style={sb() ? { minHeight: sbHeight(), paddingLeft: sbInset(), paddingRight: 4, paddingVertical: 4, gap: 6, ...mobilePressTransition('row') } : props.home ? { minHeight: homeGeometry().rowHeight, ...homeGeometry().sessionMain, ...mobilePressTransition('row') } : { ...nativeDensity().forms.session, ...mobilePressTransition('row') }} activeStyle={mobilePressActiveStyle('row')} onPressDown={() => { if (!props.drag?.claimed(props.row.id)) { swiped = false; if (!offset()) prefetchSessionHistory({ kind: 'session', ...props.row }); } }} onPress={() => { if (props.drag?.consumeClick(props.row.id) || swiped) { swiped = false; return; } if (offset()) return closeRail(); Haptics.impact('light'); props.scroll?.dismissSwipe(); props.controller.markViewed(props.row.id); props.onOpen({ kind: 'session', ...props.row }); }}>
          <If when={!sb()}><ProjectsSessionIndicator indicator={indicator()} sessionID={props.row.id} active={props.controller.current()} pinned={!!props.pinnedSubtitle || pinned()} /></If>
          <View class="flex-1 min-w-0" style={{ gap: 2 * nativeDensity().scale }}>
            <View class="flex-row items-center" style={{ gap: 6 * nativeDensity().scale }}><If when={sb() && indicator() === 'completed-unread'}><ProjectsSidebarUnreadDot sessionID={props.row.id} /></If><If when={sb() && (!!props.pinnedSubtitle || (!running() && pinned()))}><Icon name="pushpin" size={12} color={mutedIcon()} /></If><NativeShimmerText active={titleGenerating()} text={props.row.title.trim() || t('mobile.sessions.untitled')} class={sb() ? `text-foreground ${selected() ? 'font-medium' : 'font-normal'}` : props.home ? `text-foreground ${unread() ? 'font-semibold' : 'font-medium'}` : `text-sm font-medium ${props.controller.attention().currentSessionID === props.row.id ? 'text-primary' : 'text-foreground'}`} shimmerBaseColor={String(token('muted-foreground'))} highlightColor={String(token(props.home || props.controller.attention().currentSessionID !== props.row.id ? 'foreground' : 'primary'))} style={{ numberOfLines: 1, flexShrink: 1, color: token(props.home || props.controller.attention().currentSessionID !== props.row.id ? 'foreground' : 'primary'), ...(sb() ? { fontSize: 13, lineHeight: 17 } : props.home ? geometry.sessionTitle : {}) }} current={props.controller.current} /><If when={!props.pinnedSubtitle && !props.branch && !props.subtitle ? sourceDeviceLabel() : undefined}>{device => <View class="flex-row items-center min-w-0" style={{ gap: 2 * nativeDensity().scale, flexShrink: 1, maxWidth: '38%' }}><Icon name="computer" size={10 * nativeDensity().scale} color={mutedIcon()} style={{ flexShrink: 0 }} /><Text testID={`project-session-source-device-${props.row.id}`} class="min-w-0 text-muted-foreground" style={{ ...(props.home ? geometry.sessionMeta : { fontSize: 11, lineHeight: 14 }), flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>{device()}</Text></View>}</If><If when={!sb() && !!props.row.changes}><Text class="shrink-0 text-muted-foreground" style={props.home ? geometry.sessionMeta : { fontSize: 12 }}>{props.row.changes}</Text></If></View>
            <If when={props.pinnedSubtitle} else={<If when={props.subtitle} else={props.branch ? <View testID={`project-session-branch-${props.row.id}`} class="flex-row items-center min-w-0" style={{ gap: 4 * nativeDensity().scale, opacity: .7 }}><Icon name="git-branch" size={10 * nativeDensity().scale} color={mutedIcon()} /><Text class="flex-1 min-w-0 text-muted-foreground" style={{ ...geometry.branch, numberOfLines: 1 }}>{props.branch}</Text><If when={sourceDeviceLabel()}>{device => <View class="flex-row items-center min-w-0" style={{ gap: 2 * nativeDensity().scale, flexShrink: 1, maxWidth: '42%' }}><Icon name="computer" size={10 * nativeDensity().scale} color={mutedIcon()} style={{ flexShrink: 0 }} /><Text testID={`project-session-source-device-${props.row.id}`} class="min-w-0 text-muted-foreground" style={{ ...geometry.branch, flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>{device()}</Text></View>}</If></View> : null}><View class="flex-row items-center min-w-0" style={{ gap: 4 * nativeDensity().scale }}><Text class="flex-1 min-w-0 text-muted-foreground" style={{ numberOfLines: 1, ...(props.home ? geometry.sessionMeta : { fontSize: 12 }) }}>{props.subtitle}</Text><If when={sourceDeviceLabel()}>{device => <View class="flex-row items-center min-w-0" style={{ gap: 2 * nativeDensity().scale, flexShrink: 1, maxWidth: '42%' }}><Icon name="computer" size={10 * nativeDensity().scale} color={mutedIcon()} style={{ flexShrink: 0 }} /><Text testID={`project-session-source-device-${props.row.id}`} class="min-w-0 text-muted-foreground" style={{ ...(props.home ? geometry.sessionMeta : { fontSize: 11, lineHeight: 14 }), flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>{device()}</Text></View>}</If></View></If>}>{pinned => <ProjectsPinnedSubtitle sessionID={props.row.id} projectLabel={pinned().projectLabel} checkout={pinned().checkout} sourceDeviceName={sourceDeviceLabel()} />}</If>
          </View>
          <If when={sb()} else={<If when={(props.row.activity || props.row.updated) > 0}><Text class="shrink-0 text-muted-foreground" style={props.home ? geometry.sessionMeta : { fontSize: 12 }}>{relative(props.row.activity || props.row.updated)}</Text></If>}><ProjectsSidebarTrailingStatus indicator={indicator()} sessionID={props.row.id} time={(props.row.activity || props.row.updated) > 0 ? relative(props.row.activity || props.row.updated) : ''} active={props.controller.current()} /></If>
        </Button>
      </View>
      <If when={supportsAnchoredActionMenu()} else={<Button testID={`project-session-menu-${props.row.id}`} class={sb() ? 'shrink-0 rounded-md items-center justify-center' : props.home ? 'shrink-0 rounded-full items-center justify-center' : 'min-h-11 min-w-9 items-center justify-center rounded-full'} style={sb() ? { width: 24, height: 24, marginRight: 2, ...mobilePressTransition('icon') } : props.home ? { width: 36, height: 36, marginRight: 4 * nativeDensity().scale, ...mobilePressTransition('icon') } : mobilePressTransition('icon')} activeStyle={mobilePressActiveStyle('icon')} accessibilityLabel={t('sessions.sidebar.session.menu.label')} onPress={() => { void menu(); }}><Icon name="more-2" size={sb() ? 13 : props.home ? 14 : 16} color={props.home ? mutedIcon() : undefined} /></Button>}>
        <NativeActionMenuButton testID={`project-session-menu-${props.row.id}`} title={props.row.title.trim() || t('mobile.sessions.untitled')} class={sb() ? 'shrink-0 rounded-md items-center justify-center' : props.home ? 'shrink-0 rounded-full items-center justify-center' : 'min-h-11 min-w-9 items-center justify-center rounded-full'} style={sb() ? { width: 24, height: 24, marginRight: 2 } : props.home ? { width: 36, height: 36, marginRight: 4 * nativeDensity().scale } : undefined} coverOffset={sb() ? -24 : props.home ? -36 : -44} accessibilityLabel={t('sessions.sidebar.session.menu.label')} items={anchoredRowItems()} onOpenChange={open => { if (open) { props.drag?.cancel(); closeRail(); } }} onSelect={selectRowAction}><Icon name="more-2" size={sb() ? 13 : props.home ? 14 : 16} color={props.home ? mutedIcon() : undefined} /></NativeActionMenuButton>
      </If>
      </></If>
    </View>
    <If when={!sb() && !!props.home && !!props.divider}><View style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 1, pointerEvents: 'none', backgroundColor: projectHomeDivider(token('foreground'), colorScheme() === 'dark', 'row') }} /></If>
    <If when={!sb() && renameMounted()}><ProjectsRenameSheet open={renaming()?.() === true} title={t('sessions.sidebar.session.menu.rename')} value={title()} pending={props.controller.pending().includes(props.row.id)} error={props.controller.error()} onChange={v => title.set(v)} onDismiss={() => renaming.set(null)} onClose={() => { if (!renaming()) { clearTimeout(renameTimer); renameMounted.set(false); } }} onSave={() => { void (async () => { if (renaming()?.() && await props.controller.mutate(props.row, 'rename', title())) renaming.set(null); })(); }} onSmartTitle={() => { void (async () => { if (renaming()?.() && await props.controller.smartTitle(props.row)) renaming.set(null); })(); }} /></If>
  </View>;
}

function DirectoryRows(props: { directory: string; controller: Controller; scroll: ProjectsScroll; onOpenChat: ProjectsNavigation['onOpenChat']; home?: boolean; embedded?: boolean }) {
  const count = () => props.controller.visibleCount(props.directory), rows = () => props.controller.byDirectory().get(props.directory) ?? [];
  const visible = () => {
    const live = new Set([...props.controller.running(), ...sessionWork().running]), att = props.controller.attention(), cur = att.currentSessionID;
    return rows().filter((r, i) => {
      if (i < count() || live.has(r.id) || cur === r.id) return true;
      const b = readProjectsBlocking(att.blockingByDirectory, r.directory, r.id);
      return b.hasPendingQuestion || b.hasPendingPermission;
    });
  };
  return <View class={props.home ? 'gap-0' : 'gap-1'} style={props.home ? !props.embedded ? homeGroupStyle() : undefined : nativeDensity().forms.rowGap}>
    <Each of={[props.directory]}>{scope => <ProjectsSessionGroup controller={props.controller} scope={scope()} rows={visible} scroll={props.scroll} onOpen={props.onOpenChat} home={props.home} />}</Each>
    <If when={count() > 3 && rows().length > 3}><Button testID={`projects-fewer-${props.directory}`} class={props.home ? 'flex-row items-center' : 'min-h-11 px-3 py-2 rounded-xl items-center justify-center'} style={props.home ? { ...paginationStyle(rows().length > 0), ...mobilePressTransition('row') } : { ...nativeDensity().forms.quiet, ...mobilePressTransition('row') }} activeStyle={mobilePressActiveStyle('row')} onPress={() => { Haptics.impact('light'); props.controller.showFewer(props.directory); }}><Text class={props.home ? 'flex-1 font-medium text-muted-foreground' : 'text-sm text-muted-foreground'} style={props.home ? { numberOfLines: 1, fontSize: 12, lineHeight: 16 } : undefined}>{t('sessions.sidebar.group.showFewer')}</Text><If when={!!props.home}><Icon name="arrow-up-s" size={16} /></If></Button></If>
    <If when={visible().length < rows().length || props.controller.buckets()[props.directory]?.hasMore || !props.controller.buckets()[props.directory]}><Button testID={`projects-more-${props.directory}`} class={props.home ? 'flex-row items-center' : 'min-h-11 px-3 py-2 rounded-xl items-center justify-center'} style={props.home ? { ...paginationStyle(rows().length > 0 && !(count() > 3 && rows().length > 3)), ...mobilePressTransition('row') } : { ...nativeDensity().forms.quiet, ...mobilePressTransition('row') }} activeStyle={mobilePressActiveStyle('row')} disabled={props.controller.pending().includes(props.directory)} onPress={() => { Haptics.impact('light'); props.controller.showMore(props.directory); }}><Text class={props.home ? 'flex-1 font-medium text-muted-foreground' : 'text-sm text-muted-foreground'} style={props.home ? { numberOfLines: 1, fontSize: 12, lineHeight: 16 } : undefined}>{t('sessions.sidebar.group.showMore')}</Text><If when={!!props.home}><Icon name="arrow-right-s" size={16} /></If></Button></If>
  </View>;
}

const sessionBranchLabel = (row: ProjectSession): string | null => { const m = readSessionWorktreeMetadata(row); return !m || normalizePath(row.directory) !== normalizePath(m.path) ? null : formatWorktreeFooterLabel({ ...m, branch: m.branch ?? '', name: m.name ?? '', label: m.branch ?? m.name ?? m.path }); };

function ProjectHomeRows(props: { project: Project; controller: Controller; scroll: ProjectsScroll; onOpen: ProjectsNavigation['onOpenChat']; showRowOptions: ShowRowOptions; sourceDeviceName?: (row: ProjectSession) => string | undefined; sidebar?: boolean }) {
  const { controller } = props, pageKey = () => `project:${props.project.id}`, limit = () => controller.visibleCount(pageKey()), scope = () => normalizePath(props.project.path) || props.project.id;
  const rows = computed(() => orderedProjectSessions(controller.projectOwnership().sessionsByProject.get(props.project.id) ?? [], scope(), controller.order(), controller.pins()));
  const visible = computed(() => {
    const live = new Set([...controller.running(), ...sessionWork().running]), att = controller.attention(), cur = att.currentSessionID;
    return rows().filter((r, i) => {
      if (i < limit() || live.has(r.id) || cur === r.id) return true;
      const b = readProjectsBlocking(att.blockingByDirectory, r.directory, r.id);
      return b.hasPendingQuestion || b.hasPendingPermission;
    });
  });
  const branch = (r: ProjectSession) => normalizePath(r.directory) !== scope() ? controller.branchLabel(r) : null;
  const pageable = computed(() => { const dirs = new Map(getWorkspacePaths(props.project).map(d => [d, d])); rows().forEach(r => dirs.set(normalizePath(r.directory), r.directory)); const b = controller.buckets(); return [...dirs.values()].filter(d => !b[d] || b[d].hasMore); });
  const pending = () => pageable().some(d => controller.pending().includes(d)), showFewer = () => limit() > 3 && rows().length > 3, showMore = () => visible().length < rows().length || pageable().length > 0;
  const more = () => { if (controller.current() && !pending()) { const next = limit() + 7; controller.setVisibleCount(pageKey(), next); if (rows().length < next) pageable().slice(0, 2).forEach(d => { void controller.loadDirectory(d); }); } };
  return <If when={rows().length > 0 || pageable().length > 0} else={<Text class={props.sidebar ? 'pl-6 py-1.5 text-muted-foreground' : 'px-3 py-3 text-muted-foreground'} style={geometry.meta}>{t('mobile.sessions.empty.noSessionsTitle')}</Text>}><View style={props.sidebar ? undefined : homeGroupStyle()}>
    <ProjectsSessionGroup controller={controller} scope={scope()} projectID={props.project.id} rows={visible} scroll={props.scroll} onOpen={props.onOpen} branch={branch} sourceDeviceName={props.sourceDeviceName} pagination={showFewer() || showMore()} showRowOptions={props.showRowOptions} home sidebar={props.sidebar} />
    <ProjectsPagination showFewer={showFewer()} showMore={showMore()} fewerTestID={`projects-fewer-${scope()}`} moreTestID={`projects-more-${scope()}`} onFewer={() => controller.showFewer(pageKey())} onMore={more} style={props.sidebar ? undefined : paginationStyle(false)} loading={pending()} showBusyDots sidebar={props.sidebar} />
  </View></If>;
}

const projectCollapseLanes = new Map<string, Promise<void>>();
function ProjectCollapsePreference(props: { collapsed: { (): string[]; set(value: string[]): void }; controller: Controller }) {
  const conn = app.connection(); if (!conn) return null;
  const { id, url, authorizationID } = conn, key = `yuri.mobile.project-collapse:${encodeURIComponent(JSON.stringify([id, authorizationID ?? null]))}`;
  let disposed = false, reading = false, loaded = false, displayed = props.collapsed();
  const changes = new Map<string, boolean>(), sameHost = () => { const s = app.connection(); return !disposed && s?.id === id && s.url === url && s.authorizationID === authorizationID; };
  const enqueue = (work: () => Promise<void>) => { const op = (projectCollapseLanes.get(key) ?? Promise.resolve()).then(work).catch(() => {}); projectCollapseLanes.set(key, op); void op.then(() => { if (projectCollapseLanes.get(key) === op) projectCollapseLanes.delete(key); }); };
  const save = () => { const raw = JSON.stringify(displayed); enqueue(() => Storage.setItem(key, raw)); };
  effect(() => {
    const cur = props.controller.current(), next = props.collapsed();
    untracked(() => {
      if (!sameHost()) return;
      if (next !== displayed) { const b = new Set(displayed), a = new Set(next); b.forEach(p => { if (!a.has(p)) changes.set(p, false); }); a.forEach(p => { if (!b.has(p)) changes.set(p, true); }); displayed = next; if (loaded) { save(); changes.clear(); } }
      if (!cur || loaded || reading) return;
      reading = true;
      enqueue(async () => {
        try {
          if (!sameHost()) return; const raw = await Storage.getItem(key); if (!sameHost()) return;
          const val: unknown = raw === null ? [] : JSON.parse(raw); if (!Array.isArray(val) || val.some(v => typeof v !== 'string')) return;
          const restored = new Set<string>(val); changes.forEach((c, pid) => { if (c) restored.add(pid); else restored.delete(pid); });
          loaded = true; displayed = [...restored]; props.collapsed.set(displayed); if (changes.size) { save(); changes.clear(); }
        } finally { reading = false; }
      });
    });
  });
  cleanup(() => { disposed = true; });
  return null;
}

const taskFilters = [{ id: 'active', label: 'mobile.tasks.status.active', icon: 'list-check-2' }, { id: 'unread', label: 'sessions.sidebar.session.swipe.markUnread', icon: 'mail' }, { id: 'archived', label: 'sessions.sidebar.task.shelf.settled', icon: 'inbox-archive' }] as const;
type TaskFilter = typeof taskFilters[number]['id'];
const taskPageSize = 30, taskArchiveKey = (r: ProjectSession) => JSON.stringify([r.id, r.directory]);
export type TaskListViewport = { measure: () => ReturnType<ScrollRef['measure']> | undefined; onScroll?: (event: ScrollEvent) => void };

export function ProjectsTaskList(props: { active: boolean; visible?: boolean; controller: Controller; filter: TaskFilter; onFilter?: (filter: TaskFilter) => void; onOpen: ProjectsNavigation['onOpenChat']; selected?: (target: ChatTarget) => boolean; onArchive?: () => void; onNewSession?: () => void; archiveRefresh?: number; inset?: number; viewport: TaskListViewport; scroll?: ProjectsScroll; remote?: RemoteList; onOpenRemoteSession?: RemoteProjectNavigation['onOpenRemoteSession']; hideEmpty?: boolean; sidebar?: boolean; sourceDeviceContext?: () => SessionSourceDisplayContext | undefined; verifiedDeviceNames?: () => ReadonlyMap<string, string> | null | undefined; resolveSourceDeviceName?: (session: Session) => string | undefined }) {
  const swarmOnly = () => props.remote?.swarmOnly?.() === true;
  const { controller } = props, archiveLane = createScopeLane({ active: () => props.active && !swarmOnly() && props.filter === 'archived' }), taskLane = createScopeLane({ active: () => props.active && !swarmOnly() });
  type Target = { row: ProjectSession; revision: number; operation: ScopeLane };
  const [st, setSt] = createStore({ revealed: null as string | null, archives: null as Page | null, archiveBusy: false, archiveFailure: null as 'refresh' | 'more' | null, restoring: null as string | null, retryRestore: new Set<string>() as ReadonlySet<string>, taskLimit: taskPageSize, archiveLimit: taskPageSize, viewRevision: 0, menu: null as Target | null, menuOpen: false, menuHeight: 0, renaming: null as Target | null, draft: '' });
  const restoreArchived = createSettingsArchiveRestore(async () => { throw new Error('page_operation_stale'); }, () => false), windowLimit = () => props.filter === 'archived' ? st.archiveLimit() : st.taskLimit();
  let picked: (() => void) | undefined, refreshed = props.archiveRefresh, endMarker: ViewRef | undefined, measuringEnd = false;
  archiveLane.onRetire(() => { setSt({ archiveBusy: false, restoring: null }); restoreArchived.replaceLane(null); });
  effect(() => { restoreArchived.replaceLane(archiveLane.lane()); });

  async function restoreArchive(row: ProjectSession) {
    const op = archiveLane.lane(), key = taskArchiveKey(row);
    if (!op?.current() || st.archiveBusy() || st.restoring() || !(row.archived || row.settledAt) || !st.archives()?.sessions.some(s => s.id === row.id && s.directory === row.directory)) return;
    setSt({ restoring: key, retryRestore: new Set([...st.retryRestore(), key]) });
    try { await restoreArchived(row, !row.archived); const page = st.archives(); if (!op.current() || !page) return; const nextRetry = new Set(st.retryRestore()); nextRetry.delete(key); setSt({ archives: { ...page, sessions: page.sessions.filter(s => s.id !== row.id || s.directory !== row.directory) }, retryRestore: nextRetry }); }
    catch {} finally { if (op.current()) setSt('restoring', null); }
  }
  async function loadArchive(reset: boolean) {
    const op = archiveLane.lane(); if (!op?.current() || st.archiveBusy() || st.restoring()) return;
    const cursor = reset ? null : st.archives()?.cursor; if (!reset && !cursor) return;
    setSt('archiveBusy', true);
    try {
      const page = projectsSessionPage(await readArchivePage(op.request, cursor ?? null, true)); if (!op.current()) return;
      if (page.sessions.some(r => !r.archived && !r.settledAt) || (cursor && page.cursor === cursor)) throw new Error('Invalid archived session page');
      const prior = st.archives()?.sessions ?? [], retained = reset ? prior.filter(r => st.retryRestore().has(taskArchiveKey(r))) : prior;
      setSt({ archives: { sessions: merge(retained, page.sessions), cursor: page.cursor }, archiveFailure: null, ...(reset ? {} : { archiveLimit: st.archiveLimit() + taskPageSize }) });
    } catch { if (op.current()) setSt('archiveFailure', reset ? 'refresh' : 'more'); } finally { if (op.current()) setSt('archiveBusy', false); }
  }
  effect(() => { const rev = props.archiveRefresh; if (archiveLane.current()) untracked(() => { if (rev !== refreshed || (!st.archives() && !st.archiveFailure())) { refreshed = rev; void loadArchive(true); } }); });

  const taskBlocking = computed(() => controller.attention().blockingByDirectory), taskUnread = computed(() => controller.attention().unseenBySession);
  const rows = computed(() => {
    if (swarmOnly()) return [];
    const filter = props.filter, b = controller.buckets(), ready = controller.indexReady(), blkMap = taskBlocking(), unseen = filter === 'unread' ? taskUnread() : undefined;
    const pinnedSet = new Set(controller.pins()), liveSet = new Set([...controller.running(), ...sessionWork().running]);
    const active: ProjectSession[] = [], pinnedRows: ProjectSession[] = [], settled: ProjectSession[] = [], pendingReqs = new Set<string>();
    for (const row of controller.sessions()) {
      const { hasPendingQuestion, hasPendingPermission } = readProjectsBlocking(blkMap, row.directory, row.id);
      const blocked = hasPendingQuestion || hasPendingPermission, isUnread = (unseen?.[row.id] ?? 0) > 0, isLive = blocked || liveSet.has(row.id);
      if (pinnedSet.has(row.id)) { if (filter === 'active' || (filter === 'unread' && isUnread)) pinnedRows.push(row); continue; }
      const indexed = b[row.directory]?.indexed; if (!isLive && (indexed ? !indexed.has(row.id) : ready)) continue;
      const settledAt = indexed?.get(row.id);
      if (!isLive && settledAt) { if (filter === 'archived') settled.push(row.settledAt === settledAt ? row : { ...row, settledAt }); continue; }
      if (filter === 'archived' || (filter === 'unread' && !isUnread)) continue;
      if (blocked) pendingReqs.add(row.id); active.push(row);
    }
    const byAct = (a: ProjectSession, b: ProjectSession) => projectSessionActivity(b) - projectSessionActivity(a);
    const activeNatural = active.sort((a, b) => Number(pendingReqs.has(b.id)) - Number(pendingReqs.has(a.id)) || byAct(a, b));
    const orderedActive = filter === 'active'
      ? orderedProjectSessions(activeNatural, TASK_SESSION_ORDER_SCOPE, controller.order(), [...pinnedSet], controller.taskActivity)
      : activeNatural;
    const history = filter === 'archived' ? st.archives()?.sessions.filter(row => {
      if (row.archived) return true;
      if (b[row.directory]?.indexed?.has(row.id) || pinnedSet.has(row.id) || liveSet.has(row.id)) return false;
      const blocking = readProjectsBlocking(blkMap, row.directory, row.id);
      return !blocking.hasPendingQuestion && !blocking.hasPendingPermission;
    }) : undefined;
    return filter === 'archived' ? merge(settled, history ?? []).sort((a, b) => (b.archivedAt ?? b.settledAt ?? 0) - (a.archivedAt ?? a.settledAt ?? 0) || byAct(a, b))
      : [...orderedProjectSessions(pinnedRows, PINNED_SESSION_ORDER_SCOPE, controller.order(), [...pinnedSet]), ...orderedActive];
  });
  const remotePage = computed(() => props.active && props.remote?.entries().find(e => { const s = props.remote!.state(e.key); return s.online && !s.loading && s.hasMore; }));
  const projectTaskRows = () => {
    const filter = props.filter, pinnedSet = new Set(controller.pins()), reqs = taskBlocking(), liveSet = new Set([...controller.running(), ...sessionWork().running]);
    const local = rows().map(row => { const b = readProjectsBlocking(reqs, row.directory, row.id); return { key: taskArchiveKey(row), id: row.id, local: row, remote: undefined, pinned: pinnedSet.has(row.id), running: liveSet.has(row.id), pending: b.hasPendingQuestion || b.hasPendingPermission, created: row.created ?? 0, activity: projectSessionActivity(row), archivedAt: row.archivedAt ?? row.settledAt ?? 0 }; });
    const remote = (props.remote?.taskRows() ?? []).filter(i => i.row.archived === (filter === 'archived') && (filter !== 'unread' || i.unread)).map(i => ({ key: i.key, id: i.key, local: undefined, remote: i, pinned: i.pinned, running: i.running, pending: false, created: i.row.created, activity: i.row.activity, archivedAt: i.row.archivedAt }));
    if (!remote.length) return local;
    const order = new Map(controller.order()?.sessionOrderByScope[PINNED_SESSION_ORDER_SCOPE]?.map((id, i) => [id, i]));
    const combined = [...local, ...remote].sort((a, b) => filter === 'archived' ? b.archivedAt - a.archivedAt || b.activity - a.activity : (a.pinned && b.pinned ? (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || b.activity - a.activity || b.created - a.created : Number(b.pinned) - Number(a.pinned) || Number(b.pending) - Number(a.pending) || b.activity - a.activity));
    if (filter !== 'active') return combined;
    const pinnedPart = combined.filter(i => i.pinned), activePart = combined.filter(i => !i.pinned);
    const rankedActive = orderTaskSessions(activePart.map(i => ({ ...i, updated: i.activity })), controller.order(), i => i.local ? controller.taskActivity(i.local) : i.activity);
    return [...pinnedPart, ...rankedActive];
  };
  // Freeze both local and remote rows off screen. Removing remote entries here would
  // reconcile the entire keyed list during collapse. A covered, revealable page stays live.
  const taskRows = computed<ReturnType<typeof projectTaskRows>>(previous =>
    (props.visible ?? props.active) ? projectTaskRows() : previous ?? []);
  const display = computed(() => taskRows().slice(0, windowLimit())), visible = computed(() => display().flatMap(i => i.local ? [i.local] : []));
  const swarmPhase = () => props.remote?.swarmPhase?.() ?? 'inactive';
  const hasMore = () => taskRows().length > windowLimit() || (props.filter === 'archived' && !!st.archives()?.cursor && !st.archiveFailure()) || !!remotePage();
  const remoteLoading = () => !!props.active && (swarmOnly() ? swarmPhase() === 'loading' : !!props.remote?.entries().some(e => props.remote!.state(e.key).loading));
  const loadMore = () => { if (!props.active || (!controller.current() && !props.remote?.current()) || !hasMore()) return; if (taskRows().length > windowLimit()) setSt(props.filter === 'archived' ? 'archiveLimit' : 'taskLimit', windowLimit() + taskPageSize); else if (props.filter === 'archived' && st.archives()?.cursor && !st.archiveFailure()) void loadArchive(false); else { const next = remotePage(); if (next) void props.remote?.more(next.key); } };
  props.viewport.onScroll = e => { if (e.offset.y >= 0 && e.size.height > 0 && e.contentSize.height - e.offset.y - e.size.height <= 24) void checkEndReached(); };
  cleanup(() => { props.viewport.onScroll = undefined; endMarker = undefined; });
  async function checkEndReached() {
    if (measuringEnd || !endMarker || !props.active || st.archiveBusy() || !hasMore()) return;
    const marker = endMarker, filter = props.filter; measuringEnd = true;
    const [end, frame] = await Promise.all([marker.measure(), props.viewport.measure()]).finally(() => { measuringEnd = false; });
    if (marker === endMarker && filter === props.filter && end && frame && frame.bounds.size.height && end.pagePosition.y >= frame.pagePosition.y && end.pagePosition.y <= frame.pagePosition.y + frame.bounds.size.height) loadMore();
  }

  const projects = computed(() => new Map(app.projects().map(p => [p.id, p]))), projectsByPath = computed(() => new Map(app.projects().flatMap(p => getWorkspacePaths(p).map(d => [normalizePath(d), p] as const))));
  const taskProjects = computed(() => {
    const own = controller.projectOwnership();
    return visible().map(row => {
      const owner = own.bySessionId.get(row.id), project = owner ? projects().get(owner.projectId) : projectsByPath().get(normalizePath(row.directory));
      const checkout = controller.checkoutFor(row.directory), linkedBranch = controller.branchLabel(row);
      const rootPath = project && !checkout && !linkedBranch && owner?.kind !== 'worktree' && normalizePath(owner?.scopeDirectory ?? row.directory) === normalizePath(project.path) ? project.path : undefined;
      return { key: taskArchiveKey(row), project, checkout, linkedBranch, rootPath };
    });
  });
  const branchDemand = computed(() => !props.active ? '' : JSON.stringify(unique(taskProjects().flatMap(({ rootPath }) => rootPath ? [rootPath] : [])).sort()));
  effect(() => { const d = branchDemand(); props.archiveRefresh; if (d && taskLane.current()) untracked(() => { (JSON.parse(d) as string[]).forEach(dir => { void controller.loadTaskProjectGit(dir); }); }); });
  const metadata = computed(() => new Map(taskProjects().map(({ key, project, checkout, linkedBranch, rootPath }) => {
    const status = rootPath ? controller.taskProjectGit(rootPath) : undefined, cand = (linkedBranch ?? status?.branch)?.trim();
    const branch = checkout ? linkedBranch ?? checkout.branch ?? undefined : cand && cand !== 'HEAD' && cand !== project?.name ? cand : undefined;
    return [key, { project: project?.name || t('sessions.sidebar.task.unassigned'), projectIcon: project?.icon, projectColor: project?.color, projectMark: project, branch, branchState: branch || checkout || (project && !rootPath) ? null : !project || status?.isGitRepository === false ? 'no-git' as const : 'loading' as const, pathLabel: project && status?.isGitRepository === false && !branch ? project.path.replace(/\/+$/, '') || '/' : undefined, multiPath: !!project && getWorkspacePaths(project).length > 1 }];
  })));
  const live = computed(() => new Set([...controller.running(), ...sessionWork().running]));
  const pins = computed(() => new Set(controller.pins())), current = () => taskLane.current() && controller.current(), isArchived = () => props.filter === 'archived';
  const taskSourceDisplayContext = computed<SessionSourceDisplayContext | undefined>(() => {
    const base = props.sourceDeviceContext?.();
    if (!base) return undefined;
    const verified = props.verifiedDeviceNames?.();
    const listHasMultiple = base.hasMultipleDevices ?? hasMultipleSourceDevices(
      taskRows().map(item => {
        if (item.remote) {
          const entry = item.remote.entry;
          return {
            sourceDeviceName: resolveVerifiedSourceDeviceName({
              sourceDeviceName: item.remote.row.sourceDeviceName,
              remoteHostName: entry.host?.name ?? entry.project.hostId,
              isSshHost: entry.host?.source === 'ssh',
              verifiedDeviceNames: verified,
            }),
            isRemote: true,
          };
        }
        const row = item.local!;
        const fields = readSessionSourceDeviceFields(row);
        return {
          sourceDeviceName: resolveVerifiedSourceDeviceName({
            sourceDeviceName: props.resolveSourceDeviceName?.(row) ?? fields.sourceDeviceName,
            sourceDeviceId: fields.sourceDeviceId,
            verifiedDeviceNames: verified,
          }),
          isRemote: false,
        };
      }),
      base.localDeviceName,
    );
    return { ...base, hasMultipleDevices: listHasMultiple };
  });
  const localTaskSourceDevice = (row: ProjectSession) => {
    const fields = readSessionSourceDeviceFields(row);
    return resolveSessionListSourceDeviceLabel({
      sourceDeviceName: props.resolveSourceDeviceName?.(row) ?? fields.sourceDeviceName,
      sourceDeviceId: fields.sourceDeviceId,
      isRemote: false,
      verifiedDeviceNames: props.verifiedDeviceNames?.(),
      context: taskSourceDisplayContext(),
    });
  };
  const isUnread = (r: ProjectSession) => (controller.attention().unseenBySession[r.id] ?? 0) > 0, blocking = (r: ProjectSession) => readProjectsBlocking(controller.attention().blockingByDirectory, r.directory, r.id);
  const taskStartedAt = controller.taskStartedAt;
  function taskActions(row: ProjectSession): TaskRailAction[] {
    const actions: TaskRailAction[] = [], pending = controller.pending(), running = live().has(row.id), pinned = pins().has(row.id), unread = isUnread(row);
    if (!row.parentID && !running) actions.push({ id: 'read', icon: unread ? 'mail-open' : 'mail', label: unread ? 'sessions.sidebar.session.swipe.markRead' : 'sessions.sidebar.session.swipe.markUnread', accessibilityLabel: unread ? 'sessions.sidebar.session.menu.markRead' : 'sessions.sidebar.session.menu.markUnread' });
    if (!isArchived()) actions.push({ id: 'pin', icon: pinned ? 'unpin' : 'pushpin', label: pinned ? 'sessions.sidebar.session.menu.unpin' : 'sessions.sidebar.session.menu.pin', disabled: pending.includes(row.id) });
    if (row.archived || (isArchived() && row.settledAt && !controller.buckets()[row.directory]?.indexed?.has(row.id))) {
      const retry = st.retryRestore().has(taskArchiveKey(row));
      actions.push({ id: 'restore', icon: retry ? 'refresh' : 'undo-2', label: retry ? 'layout.browserProvider.retry' : 'sessions.sidebar.session.menu.unsettle', disabled: !archiveLane.current() || st.archiveBusy() || !!st.restoring(), fullSwipe: !retry });
    } else if (controller.taskSettleSupported() && controller.buckets()[row.directory]?.indexed?.has(row.id)) {
      const settle = !isArchived(), retry = controller.taskSettlements().has(row.id), b = blocking(row);
      if (retry || !settle || (!running && !b.hasPendingQuestion && !b.hasPendingPermission))
        actions.push({ id: 'settle', icon: retry ? 'refresh' : settle ? 'inbox-archive' : 'undo-2', label: retry ? 'layout.browserProvider.retry' : settle ? 'sessions.sidebar.bulkActions.archive' : 'sessions.sidebar.session.menu.unsettle', destructive: settle, disabled: pending.includes(row.id) || pending.some(id => id.startsWith('task-settle:')), fullSwipe: !retry });
    }
    return actions;
  }
  function runTaskAction(row: ProjectSession, id: TaskRailAction['id']) {
    if (!current() || !taskActions(row).some(a => a.id === id && !a.disabled)) return;
    if (id === 'pin') void controller.mutate(row, 'pin');
    else if (id === 'read') (isUnread(row) ? controller.markViewed : controller.markUnread)(row.id);
    else if (id === 'restore') void restoreArchive(row);
    else void controller.changeTaskSettlement(row, !isArchived());
  }
  const closeMenu = () => { picked = undefined; setSt('menuOpen', false); };
  const targetRow = (t: Target) => t.revision === st.viewRevision() && t.operation.current() && controller.current() ? visible().find(r => r.id === t.row.id && r.directory === t.row.directory && r.archived === t.row.archived) : undefined;
  effect(() => { props.active; props.filter; untracked(() => { picked = undefined; setSt({ viewRevision: st.viewRevision() + 1, revealed: null, menuOpen: false, menu: null, renaming: null }); }); });
  effect(() => { const m = st.menu(), r = st.renaming(); if ((m && !targetRow(m)) || (r && !targetRow(r))) untracked(() => { if (m && !targetRow(m)) closeMenu(); if (r && !targetRow(r)) setSt('renaming', null); }); });
  const openMenu = (row: ProjectSession) => { const op = taskLane.lane(); if (!op?.current() || !controller.current()) return; setSt({ revealed: null, menu: { row, revision: st.viewRevision(), operation: op }, menuHeight: 0, menuOpen: false }); const items = menuItems(); if (!items.length) return setSt('menu', null); Haptics.impact('light'); setSt({ menuHeight: rowMenuContentHeight(items), menuOpen: true }); };
  const buildTaskMenuFor = (row: ProjectSession, target?: Target): MobileMenuItem[] => {
    const resolve = () => target ? targetRow(target) : (current() ? visible().find(r => r.id === row.id && r.directory === row.directory && r.archived === row.archived) : undefined);
    const actions = taskActions(row), pin = actions.find(i => i.id === 'pin'), read = actions.find(i => i.id === 'read'), arch = actions.find(i => i.id === 'settle' || i.id === 'restore');
    const run = (id: TaskRailAction['id']) => () => { const n = resolve(); if (n) runTaskAction(n, id); }, isPending = controller.pending().includes(row.id), archived = isArchived(), isRunning = controller.running().includes(row.id);
    const archiveItem: MobileMenuItem[] = arch ? [{ id: arch.id, icon: arch.icon, disabled: arch.disabled, onClick: run(arch.id), labelKey: arch.label }] : [];
    const captureTarget = (): Target | null => {
      if (target) return target;
      const op = taskLane.lane();
      return op?.current() ? { row, revision: st.viewRevision(), operation: op } : null;
    };
    return buildSessionMenuItems({
      pinned: pins().has(row.id), shared: false, unread: isUnread(row), onTogglePin: pin && run('pin'), onToggleRead: read && run('read'),
      onRename: !archived ? () => { const n = resolve(), captured = captureTarget(); if (n && captured) setSt({ draft: n.title, renaming: captured }); } : undefined,
      onRefreshTranscript: !archived ? () => { const n = resolve(); if (n) void controller.syncMessages(n); } : undefined, refreshTranscriptDisabled: isPending || isRunning,
      onDelete: !archived ? () => { void (async () => { const n = resolve(), captured = captureTarget(); if (!n || !captured) return; const res = await confirmDestructive(t('sessions.sidebar.dialogs.deleteSession.title'), t('sessions.sidebar.dialogs.deleteSession.single', { sessionTitle: n.title }), 'delete', t('sessions.sidebar.dialogs.deleteSession.titleAction')); const latest = targetRow(captured); if (latest && res.action === 'delete') void controller.mutate(latest, 'delete'); })(); } : undefined,
    }).map(i => ({ ...i, disabled: i.disabled || (i.id === 'pin' ? pin?.disabled : i.id === 'rename' || i.id === 'delete' ? isPending : false) })).flatMap<MobileMenuItem>(i => i.id === 'delete' ? [...archiveItem, i] : [i]).concat(archived ? archiveItem : []);
  };
  const menuItems = computed<MobileMenuItem[]>(() => {
    const target = st.menu(), row = target && targetRow(target); if (!target || !row) return [];
    return buildTaskMenuFor(row, target);
  });
  const renameRow = () => { const target = st.renaming(); return target ? targetRow(target) : undefined; }, renameBusy = () => controller.pending().includes(renameRow()?.id ?? '');
  const shelfReady = () => swarmOnly()
    ? (swarmPhase() === 'empty' || (swarmPhase() === 'ready' && props.remote?.swarmOffline?.() !== true))
    : (controller.indexReady() && !controller.loading() && !controller.error() && !app.notificationCatalog().sessionIssues);
  const allDone = computed(() => props.active && props.filter === 'active' && shelfReady() && rows().every(r => pins().has(r.id)));
  const taskGeometry: ProjectsSessionGeometry = new Map();
  const taskDragOverlay = signal<ProjectsSessionDragProjection | null>(null), taskDraggedKey = signal<string | null>(null), taskDragShifts = signal<ReadonlyMap<string, number>>(new Map());
  let taskDragScope: typeof PINNED_SESSION_ORDER_SCOPE | typeof TASK_SESSION_ORDER_SCOPE | null = null;
  const taskDragIds = (scope: typeof PINNED_SESSION_ORDER_SCOPE | typeof TASK_SESSION_ORDER_SCOPE | null): string[] => {
    if (!scope || props.filter !== 'active') return [];
    return scope === PINNED_SESSION_ORDER_SCOPE
      ? display().filter(i => i.pinned).map(i => i.key)
      : display().filter(i => !i.pinned).map(i => i.key);
  };
  const taskDragAdmitted = () => props.active && props.filter === 'active' && current() && !st.menuOpen() && !st.renaming()
    && !controller.pending().includes(`order:${PINNED_SESSION_ORDER_SCOPE}`)
    && !controller.pending().includes(`order:${TASK_SESSION_ORDER_SCOPE}`);
  const taskDrag = props.scroll && createProjectsSessionDrag({
    ids: () => taskDragIds(taskDragScope),
    geometry: taskGeometry,
    holdMovePx: 4,
    onLift: () => Haptics.impact('light'),
    scroll: props.scroll.drag,
    generation: epoch,
    current: () => taskDragAdmitted() && taskDragScope !== null,
    batch,
    changed(v) {
      batch(() => {
        taskDragOverlay.set(v);
        if (taskDraggedKey() !== (v?.id ?? null)) taskDraggedKey.set(v?.id ?? null);
        if (taskDragShifts() !== v?.shifts) taskDragShifts.set(v?.shifts ?? new Map());
      });
    },
    commit(activeKey, overKey, visibleKeys) {
      const scope = taskDragScope;
      taskDragScope = null;
      if (!scope) return;
      taskMotion.suppressNext();
      const entries = scope === PINNED_SESSION_ORDER_SCOPE
        ? taskRows().filter(i => i.pinned)
        : taskRows().filter(i => !i.pinned);
      const byKey = new Map(entries.map(i => [i.key, i.id]));
      const activeId = byKey.get(activeKey), overId = byKey.get(overKey), visibleIds = visibleKeys.map(k => byKey.get(k)).filter((id): id is string => !!id);
      const extraItems = entries.flatMap(i => i.remote ? [{ id: i.id, activity: i.activity, projectId: i.remote.entry.project.id }] : []);
      if (activeId && overId && visibleIds.length > 1) void controller.reorder(scope, activeId, overId, visibleIds, undefined, extraItems);
    },
  });
  const taskDraggedTitle = computed(() => {
    const key = taskDraggedKey();
    const found = key ? display().find(i => i.key === key) : undefined;
    return found?.local?.title || found?.remote?.row.title || t('mobile.sessions.untitled');
  });
  const unregisterTaskDrag = taskDrag && props.scroll?.register(() => { taskDragScope = null; taskDrag.cancel(); });
  if (taskDrag) effect(() => {
    const keys = display().map(i => i.key), ok = taskDragAdmitted(); epoch();
    untracked(() => {
      const keep = new Set(keys);
      for (const k of taskGeometry.keys()) if (!keep.has(k)) taskGeometry.delete(k);
      if (!ok || !taskDragScope) { taskDragScope = null; taskDrag.cancel(); return; }
      taskDrag.reconcile(taskDragIds(taskDragScope));
    });
  });
  cleanup(() => { unregisterTaskDrag?.(); taskDragScope = null; taskDrag?.dispose(); taskGeometry.clear(); });
  const taskDragHandlersFor = (scope: () => '__pinned__' | '__tasks__' | null, key: () => string) => !taskDrag ? undefined : {
    onTouchStartCapture: (e: GestureResponderEvent) => { const s = scope(); if (!s) return; taskDragScope = s; taskDrag.start(key(), e); },
    onTouchMoveCapture: (e: GestureResponderEvent) => taskDrag.move(key(), e),
    onTouchEndCapture: (e: GestureResponderEvent) => { const k = key(); taskDrag.finish(k, e); if (!taskDrag.claimed(k)) taskDragScope = null; },
    onTouchCancelCapture: () => { taskDragScope = null; taskDrag.cancel(); },
    onMoveShouldSetResponderCapture: () => taskDrag.claimed(key()),
    onResponderGrant: () => taskDrag.claimed(key()),
    onResponderMove: (e: GestureResponderEvent) => taskDrag.move(key(), e),
    onResponderRelease: (e: GestureResponderEvent) => { const k = key(); taskDrag.finish(k, e); if (!taskDrag.claimed(k)) taskDragScope = null; },
    onResponderTerminate: () => { taskDragScope = null; taskDrag.cancel(); },
    onResponderTerminationRequest: () => !taskDrag.claimed(key()),
  };
  const taskMotion = createSessionListMotion({
    items: display,
    keyOf: i => i.key,
    resetKey: () => `${props.filter}\0${epoch()}`,
    disabled: () => !props.active || taskDraggedKey() !== null,
    rowStep: 78,
    exitMode: 'layout',
  });
  return <View testID="projects-task-view" class="flex-col" style={{ gap: 8 }}>
    <If when={controller.deleteBatches().length > 0 || controller.archiveFailures().length > 0}><ProjectsMutationRecovery controller={controller} /></If>
    <If when={props.onFilter}><View class="flex-row items-center" accessibilityLabel={t('mobile.tasks.status.aria')}><Each of={taskFilters}>{(opt, index) => <Button testID={`projects-task-filter-${opt().id}`} class="relative flex-1 flex-row items-center justify-center gap-1" style={{ height: props.sidebar ? 30 : 36, ...mobilePressTransition('control') }} activeStyle={mobilePressActiveStyle('control')} selected={props.filter === opt().id} accessibilityLabel={t(opt().label)} onPress={() => { if (props.filter !== opt().id) Haptics.impact('light'); setSt('revealed', null); props.onFilter?.(opt().id); }}><If when={index() > 0}><View class="absolute left-0 bg-foreground" style={{ width: 1, height: 12, top: props.sidebar ? 9 : 12, opacity: .14, pointerEvents: 'none' }} /></If><Icon name={opt().icon} size={props.sidebar ? 13 : 14} color={String(token(props.filter === opt().id ? 'foreground' : 'muted-foreground'))} /><Text class={props.filter === opt().id ? 'text-foreground font-medium' : 'text-muted-foreground'} style={{ flexShrink: 1, fontSize: props.sidebar ? 11 : 12, lineHeight: 15, numberOfLines: 1 }}>{t(opt().label)}</Text></Button>}</Each></View></If>
    <View class="flex-col" style={props.sidebar ? undefined : { marginHorizontal: -(props.inset ?? geometry.pageInset) }}><Each of={taskMotion.entries()} key={e => e.key}>{entry => {
      const item = () => entry().item, itemKey = () => entry().key;
      const scope = () => props.filter !== 'active' ? null : item().pinned ? PINNED_SESSION_ORDER_SCOPE : TASK_SESSION_ORDER_SCOPE;
      const taskDragProps = { dragHandlers: taskDragHandlersFor(scope, itemKey), dragActive: () => taskDraggedKey() === itemKey(), dragClaimed: () => taskDrag?.claimed(itemKey()) ?? false, consumeDragClick: () => taskDrag?.consumeClick(itemKey()) ?? false, cancelDrag: () => { taskDragScope = null; taskDrag?.cancel(); } };
      const content = item().remote && props.remote && props.onOpenRemoteSession
        ? <RemoteProjectCard sidebar={props.sidebar} entry={item().remote!.entry} list={props.remote} taskRow={item().remote!.row} onOpenRemoteSession={props.onOpenRemoteSession} revealed={st.revealed()} onReveal={v => setSt('revealed', v)} selected={target => props.selected ? props.selected({ kind: 'session', id: target.sessionId, title: target.title, directory: target.directory, remote: target }) === true : rowSelected(sessionSelectionKey({ kind: 'session', id: target.sessionId, title: target.title, directory: target.directory, remote: target }))} taskDrag={taskDragProps} />
        : (() => {
            const row = () => item().local!, d = () => metadata().get(taskArchiveKey(row())), actions = computed(() => taskActions(row())), target = () => ({ kind: 'session' as const, id: row().id, title: row().title, directory: row().directory });
            const titleGenerating = createSessionTitleGeneratingSignal(() => row().metadata);
            const cardMenuItems = computed(() => supportsAnchoredActionMenu() ? toActionMenuItems(buildTaskMenuFor(row())) : undefined);
            return <ProjectsTaskCard sidebar={props.sidebar} id={row().id} identity={`${props.filter}:${taskArchiveKey(row())}:${row().archived}`} title={row().title || t('mobile.sessions.untitled')} titleGenerating={titleGenerating()} project={d()?.project} sourceDeviceName={localTaskSourceDevice(row())} projectIcon={d()?.projectIcon} projectColor={d()?.projectColor} projectMark={d()?.projectMark} branch={d()?.branch} branchState={d()?.branchState} pathLabel={d()?.pathLabel} multiPath={d()?.multiPath} activity={relative(row().activity ?? row().updated)} startedAt={taskStartedAt(row())} observedRunningAt={controller.taskRunObservedAt().get(row().id)} indicator={resolveMobileSessionIndicator({ ...blocking(row()), running: live().has(row().id), unread: isUnread(row()) })} unread={isUnread(row())} pinned={pins().has(row().id)} actions={actions()} current={current()} selected={props.selected ? props.selected(target()) : wideRowSelected(target())} revealed={st.revealed()} onReveal={v => setSt('revealed', v)} onMenu={() => openMenu(row())} menuItems={cardMenuItems()} onMenuSelect={id => { buildTaskMenuFor(row()).find(i => i.id === id && !i.disabled)?.onClick(); }} onAction={id => runTaskAction(row(), id)} onSelect={() => { if (!current()) return; Haptics.impact('light'); if (!row().archived) controller.markViewed(row().id); props.onOpen(target()); }} {...taskDragProps} />;
          })();
      return <SessionListAnimatedRow controller={taskMotion} itemKey={itemKey} exiting={() => entry().exiting} slotRef={ref => { if (ref) taskGeometry.set(itemKey(), ref); else taskGeometry.delete(itemKey()); }} style={() => taskDraggedKey() === null ? undefined : ({ opacity: taskDraggedKey() === itemKey() ? .3 : 1, transform: [{ translateY: taskDragShifts().get(itemKey()) ?? 0 }], transitionProperty: 'transform', transitionDuration: taskDraggedKey() ? 200 : 0 })}>{content}</SessionListAnimatedRow>;
    }}</Each></View>
    <If when={taskDragOverlay() !== null}><Overlay testID="projects-task-drag-overlay" onCancel={() => { taskDragScope = null; taskDrag?.cancel(); }} style={{ position: 'absolute', top: taskDragOverlay()?.y ?? 0, left: taskDragOverlay()?.x ?? 0, width: taskDragOverlay()?.width ?? 0, height: taskDragOverlay()?.height ?? 0, pointerEvents: 'none' }}><View class="flex-1 flex-row items-center gap-2 rounded-lg border border-border bg-card px-3"><Icon name="chat-thread" size={16} /><Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>{taskDraggedTitle()}</Text></View></Overlay></If>
    <ProjectsRowMenu open={st.menuOpen()} title={st.menu()?.row.title || t('mobile.sessions.untitled')} contentHeight={st.menuHeight()} items={menuItems()} onDismiss={closeMenu} onClose={() => { const run = picked; picked = undefined; setSt('menu', null); run?.(); }} onPick={item => { if (st.menuOpen() && !item.disabled) { picked = item.onClick; setSt('menuOpen', false); } }} />
    <ProjectsRenameSheet open={!!st.renaming()} title={t('sessions.sidebar.session.menu.rename')} value={st.draft()} pending={renameBusy()} error={controller.error()} onChange={v => setSt('draft', v)} onDismiss={() => setSt('renaming', null)} onSave={() => { void (async () => { const r = renameRow(); if (r && await controller.mutate(r, 'rename', st.draft())) setSt('renaming', null); })(); }} onSmartTitle={() => { void (async () => { const r = renameRow(); if (r && await controller.smartTitle(r)) setSt('renaming', null); })(); }} />
    <If when={props.active && (isArchived() ? (swarmOnly() ? swarmPhase() === 'loading' : st.archiveBusy()) : !display().length && (controller.loading() || remoteLoading()))}><View testID="projects-task-loading" class="min-h-8 items-center justify-center" role="progressbar" accessibilityLabel={t('common.loading')}><View accessibilityElementsHidden class={props.active && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="loader-4" size={18} color={token('muted-foreground')} /></View></View></If>
    <If when={props.active && swarmOnly() && !display().length && swarmPhase() === 'syncing'}><View testID="projects-task-swarm-syncing" class="items-center justify-center px-6 py-12"><View class="mb-3 size-12 items-center justify-center rounded-2xl bg-secondary"><View accessibilityElementsHidden class={props.active && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="refresh" size={20} color={token('muted-foreground')} /></View></View><Text role="header" class="text-center font-semibold text-foreground" style={nativeChatTextStyle('uiLabel')}>{t('settings.swarm.sync.joinLoading')}</Text></View></If>
    <If when={props.active && swarmOnly() && !display().length && swarmPhase() === 'offline'}><View testID="projects-task-swarm-offline" class="items-center justify-center px-6 py-12"><View class="mb-3 size-12 items-center justify-center rounded-2xl bg-secondary"><Icon name="cloud-off" size={20} color={token('muted-foreground')} /></View><Text role="header" class="text-center font-semibold text-foreground" style={nativeChatTextStyle('uiLabel')}>{t('remoteProjects.state.offline')}</Text><Text class="mt-1.5 max-w-xs text-center text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('settings.swarm.sync.joinWaiting')}</Text><Button testID="projects-task-swarm-retry" class="mt-4 min-h-10 flex-row items-center justify-center gap-2 rounded-full bg-secondary px-5" style={mobilePressTransition('control')} activeStyle={mobilePressActiveStyle('control')} onPress={() => { void props.remote?.refresh(true); }}><Icon name="refresh" size={16} /><Text class="font-medium text-foreground" style={nativeChatTextStyle('uiLabel')}>{t('layout.browserProvider.retry')}</Text></Button></View></If>
    <If when={props.filter === 'archived' && st.archiveFailure()}><Button testID="projects-task-archive-retry" class={quiet} disabled={st.archiveBusy() || !!st.restoring()} onPress={() => { void loadArchive(st.archiveFailure() !== 'more'); }}><Text class="text-foreground">{t('layout.browserProvider.retry')}</Text></Button></If>
    <If when={!props.hideEmpty && allDone() && !display().some(i => i.remote && !i.pinned) && !remoteLoading() && !remotePage()}><ProjectsTasksEmpty onNewSession={props.onNewSession} disabled={!current() && !props.remote?.current()} /></If>
    <If when={props.filter !== 'active' && !display().length && !remoteLoading() && !remotePage() && (props.filter === 'archived' ? (swarmOnly() ? shelfReady() : st.archives() && !st.archiveFailure() && !st.archiveBusy()) : shelfReady())}><ProjectsTasksEmpty filtered /></If>
    <If when={props.filter === 'archived' && props.onArchive}><Button class={quiet} onPress={() => props.onArchive?.()}><Text class="text-foreground">{t('settings.yuri.archivedSessions.actions.view')}</Text></Button></If>
    <If when={props.active && hasMore() && !st.archiveBusy()}><View class="h-px" ref={ref => { endMarker = ref; }} onLayout={() => { void checkEndReached(); }} /></If>
  </View>;
}

export function ProjectsHome(props: ProjectsHomeProps) {
  const scroll = createProjectsScroll(), taskViewport: TaskListViewport = { measure: scroll.measure }, collapsedSet = createKeySet<string>(), pinnedToggleSeq = signal(0);
  const collapsed = Object.assign(() => collapsedSet.values() as string[], {
    set(next: string[]) {
      const target = new Set(next), current = collapsedSet.values();
      batch(() => {
        for (const id of current) if (!target.has(id)) collapsedSet.delete(id);
        for (const id of target) if (!collapsedSet.peekHas(id)) collapsedSet.add(id);
      });
    },
  });
  type RowOptions = { kind: 'project' | 'session'; title: string; titleLeading?: () => JSX.Element; items: ProjectsRowMenuItem[]; height: number; current: () => boolean };
  const [ui, setUi] = createStore({ pinnedClosed: false, searching: false, term: '', newChat: false, newSessionPending: false, homeView: 'projects' as 'projects' | 'tasks', projectsMounted: true, tasksVisited: false, taskFilter: 'active' as TaskFilter, archiveRefresh: 0, optionsOpen: false, rowOptions: null as RowOptions | null });
  const remote = createRemoteProjectsList(() => !!props.onOpenRemoteSession && props.active !== false && !ui.searching(), () => ui.homeView() === 'tasks' && ui.taskFilter() === 'archived');
  const swarmOnly = () => remote.swarmOnly?.() === true;
  const controller = createProjectsController(() => props.active !== false && !swarmOnly(), true);
  const pull = createPullToRefresh(() => { setUi('archiveRefresh', ui.archiveRefresh() + 1); return swarmOnly() ? remote.refresh(true) : Promise.all([controller.refresh(), remote.refresh()]); }, { active: () => !disposed });
  const debouncedSearch = createDebouncedCallback(() => { if (ui.searching()) void controller.search(ui.term()); }, 250);
  let viewChanged = false, disposed = false, optionResult: string | undefined, resolveOptions: ((r: { action?: string }) => void) | undefined;
  void Storage.getItem('yuri.mobile.homeView').then(v => { if (!disposed && !viewChanged && v === 'tasks') setUi({ tasksVisited: true, projectsMounted: false, homeView: 'tasks' }); }).catch(() => {});
  cleanup(() => { disposed = true; const r = resolveOptions; resolveOptions = undefined; r?.({}); });

  const showRowOptions: ShowRowOptions = (kind, title, items, current, titleLeading) => { const avail = () => ui.homeView() === 'projects' && current(); if (ui.rowOptions() || !avail()) return Promise.resolve({}); setUi('rowOptions', { kind, title, titleLeading, items, height: rowMenuContentHeight(items), current: avail }); return new Promise(resolve => { resolveOptions = resolve; setUi('optionsOpen', true); }); };
  const pickOption = (item: ProjectsRowMenuItem) => { if (ui.optionsOpen() && !item.disabled && ui.rowOptions()?.current()) { optionResult = item.id; setUi('optionsOpen', false); } };
  const dismissOptions = () => { optionResult = undefined; setUi('optionsOpen', false); };
  const finishOptions = () => { const resolve = resolveOptions, res = ui.rowOptions()?.current() ? { action: optionResult } : {}; resolveOptions = undefined; optionResult = undefined; setUi('rowOptions', null); resolve?.(res); };
  effect(() => { const t = ui.rowOptions(); if (t && !t.current()) untracked(dismissOptions); });
  effect(() => { if (controller.current()) untracked(() => { setUi('newSessionPending', false); void controller.refresh(false); }); });
  const closeSearch = () => { debouncedSearch.cancel(); controller.cancelSearch(); setUi('searching', false); };

  const pinnedRows = computed(() => { if (swarmOnly()) return []; const p = controller.pins(); return p.length ? orderedProjectSessions(controller.sessions().filter(r => p.includes(r.id)), '__pinned__', controller.order(), p) : []; });
  const remotePins = computed(() => ui.homeView() !== 'projects' ? [] : remote.taskRows().filter(i => i.pinned && !i.row.archived));
  const pinnedEntries = computed(() => mergePinnedHomeEntries(
    pinnedRows().map(row => ({ item: row, id: row.id, created: row.created ?? 0, activity: projectSessionActivity(row) })),
    remotePins().map(item => ({ item, key: item.key, created: item.row.created, activity: item.row.activity })),
    controller.order()?.sessionOrderByScope[PINNED_SESSION_ORDER_SCOPE],
  ));
  const pinnedCount = () => pinnedEntries().length;
  const projectsByID = computed(() => new Map(app.projects().map(p => [p.id, p])));
  const projectsByPath = computed(() => new Map(app.projects().flatMap(p => getWorkspacePaths(p).map(d => [normalizePath(d), p] as const))));
  const pinnedGitDemand = computed(() => {
    if (ui.homeView() !== 'projects' || props.active === false) return '';
    return JSON.stringify(unique(pinnedRows().flatMap(row => {
      const dir = row.directory?.trim();
      if (!dir || controller.checkoutFor(dir) || readPinnedSessionBranch(row)) return [];
      return [dir];
    })).sort());
  });
  effect(() => {
    const demand = pinnedGitDemand();
    if (demand && controller.current()) untracked(() => { (JSON.parse(demand) as string[]).forEach(dir => { void controller.loadTaskProjectGit(dir); }); });
  });
  const homeSourceDisplayContext = computed<SessionSourceDisplayContext | undefined>(() => {
    const base = props.sourceDeviceContext?.();
    if (!base) return undefined;
    const verified = props.verifiedDeviceNames?.();
    const listHasMultiple = base.hasMultipleDevices ?? hasMultipleSourceDevices(
      [
        ...controller.sessions().map(row => {
          const fields = readSessionSourceDeviceFields(row);
          return {
            sourceDeviceName: resolveVerifiedSourceDeviceName({
              sourceDeviceName: props.resolveSourceDeviceName?.(row) ?? fields.sourceDeviceName,
              sourceDeviceId: fields.sourceDeviceId,
              verifiedDeviceNames: verified,
            }),
            isRemote: false,
          };
        }),
        ...remote.entries().map(entry => ({
          sourceDeviceName: resolveVerifiedSourceDeviceName({
            remoteHostName: entry.host?.name ?? entry.project.hostId,
            isSshHost: entry.host?.source === 'ssh',
            verifiedDeviceNames: verified,
          }),
          isRemote: true,
        })),
      ],
      base.localDeviceName,
    );
    return { ...base, hasMultipleDevices: listHasMultiple };
  });
  const localHomeSourceDevice = (row: ProjectSession) => {
    const fields = readSessionSourceDeviceFields(row);
    return resolveSessionListSourceDeviceLabel({
      sourceDeviceName: props.resolveSourceDeviceName?.(row) ?? fields.sourceDeviceName,
      sourceDeviceId: fields.sourceDeviceId,
      isRemote: false,
      verifiedDeviceNames: props.verifiedDeviceNames?.(),
      context: homeSourceDisplayContext(),
    });
  };
  const pinnedSubtitleFor = (row: ProjectSession) => {
    const owner = controller.projectOwnership().bySessionId.get(row.id);
    const project = owner ? projectsByID().get(owner.projectId) : projectsByPath().get(normalizePath(row.directory));
    const canonical = row.projectID ? controller.canonicalRootFor(row.projectID) : undefined;
    const wt = readSessionWorktreeMetadata(row);
    const projectLabel = project?.name || (canonical ? nameOf(canonical) : '') || (wt?.projectDirectory ? nameOf(wt.projectDirectory) : '') || nameOf(row.directory) || t('sessions.sidebar.task.unassigned');
    const checkout = resolvePinnedSessionCheckout({
      session: row,
      projectPath: project?.path,
      projectPaths: project ? getWorkspacePaths(project) : undefined,
      projectLabel,
      ownerKind: owner?.kind,
      indexedCheckout: controller.checkoutFor(row.directory),
      linkedWorktree: controller.worktreeFor(row.directory),
      liveBranch: controller.taskProjectGit(row.directory)?.branch,
    });
    return { projectLabel, checkout };
  };
  const projectSummaries = computed(() => nativeProjectHomeSummaries(app.projects(), controller.sessions(), controller.worktrees(), controller.buckets(), app.notificationCatalog().sessionIssues, controller.projectOwnership()));
  effect(() => {
    if (!controller.current() || !remote.current() || ui.searching() || remote.serverManagedOrder() || (ui.homeView() === 'tasks' && ui.taskFilter() === 'archived')) return;
    const activity = new Map<string, number>();
    for (const [id, summary] of projectSummaries()) activity.set(id, summary.latest);
    // Track reactive dependency on remote entries/states while letting remote.promote filter initial connect baselines.
    for (const entry of remote.entries()) remote.state(entry.key);
    untracked(() => { void remote.promote(activity); });
  });
  const isCollapsed = (p: Project) => remote.collapsed(p.id) ?? collapsedSet.has(p.id);
  const toggle = (p: Project) => { const next = !isCollapsed(p); scroll.dismissSwipe(); if (!remote.setCollapsed(p.id, next)) { if (next) collapsedSet.add(p.id); else collapsedSet.delete(p.id); } };
  const homeProjects = computed(() => swarmOnly()
    ? remote.orderedEntries().map(entry => ({ ...entry.project, key: entry.key, project: undefined, entry }))
    : remote.orderProjects([...app.projects().map(project => ({ ...project, iconImage: undefined, key: `local:${project.id}`, project, entry: undefined })), ...remote.entries().map(entry => ({ ...entry.project, key: entry.key, project: undefined, entry }))]));
  const projectMove = (id: string) => { const items = homeProjects(), pos = items.findIndex(i => i.id === id); return !remote.canOrder() || pos < 0 ? undefined : { up: pos > 0, down: pos < items.length - 1, move(delta: -1 | 1) { if (!remote.canOrder()) return; const order = homeProjects().map(i => i.id), from = order.indexOf(id), to = from + delta; if (from >= 0 && to >= 0 && to < order.length) { order.splice(from, 1); order.splice(to, 0, id); remote.saveOrder(order); } } }; };
  const switchHomeView = (view: 'projects' | 'tasks') => { if ((!controller.current() && !remote.current()) || view === ui.homeView()) return; scroll.dismissSwipe(); viewChanged = true; setUi({ homeView: view, ...(view === 'tasks' ? { tasksVisited: true } : { projectsMounted: true }) }); void Storage.setItem('yuri.mobile.homeView', view).catch(() => {}); scroll.drag.scrollTo(0); };
  const viewMenu = { get label() { return t('mobile.home.view.aria'); }, testID: 'projects-home-view', get active() { return (controller.current() || remote.current()) && !ui.rowOptions() && !ui.newChat(); }, get options() { return [{ testID: 'projects-option-tasks', label: t('sessions.sidebar.view.tasks'), icon: 'list-check-2', symbol: 'checklist', selected: ui.homeView() === 'tasks', onSelect: () => switchHomeView('tasks') }, { testID: 'projects-option-projects', label: t('mobile.sessions.section.projects'), icon: 'folder-tree', symbol: 'folder', selected: ui.homeView() === 'projects', onSelect: () => switchHomeView('projects') }] as const; } };
  async function create(project: Project) {
    if (ui.newSessionPending() || !controller.current()) return;
    if (props.onNewSession) { setUi('newChat', false); props.onNewSession(project); return; }
    const started = epoch(); setUi('newSessionPending', true);
    try { const target = await createSession(project); if (controller.current() && started === epoch()) { setUi('newChat', false); props.onOpenChat(target); } }
    catch (f) { if (controller.current() && started === epoch()) controller.error.set(String(f)); } finally { if (controller.current() && started === epoch()) setUi('newSessionPending', false); }
  }
  const buildProjectHeaderMenu = (project: Project, gitRepository: boolean, current: () => boolean) => {
    const move = projectMove(project.id);
    const items = buildProjectMenuItems({
      gitRepository, onNewSession: () => { void create(project); }, onNewWorktree: () => { if (props.onNewWorktree) props.onNewWorktree(project); else props.onOpenProject(project); },
      onSyncSessions: () => { void controller.syncProject(project); }, onEditProject: () => props.onEditProject(project),
      onCloseProject: () => { void confirmDestructive(t('sessions.sidebar.project.actions.closeProject'), t('mobile.projects.closeConfirmMessage', { title: project.name }), 'close', t('mobile.sessions.confirmRemoveProject')).then(r => { if (r.action === 'close' && current()) void controller.updateProjectCatalog('close', project.id); }); },
      extraItems: [{ id: 'open', labelKey: 'mobile.projectEdit.worktreesTitle', icon: 'node-tree', onClick: () => props.onOpenProject(project) }, { id: 'files', labelKey: 'mobile.menu.files', icon: 'folder', onClick: () => props.onOpenFiles(project.path, project) }, { id: 'changes', labelKey: 'mobile.menu.changes', icon: 'git-branch', onClick: () => props.onOpenChanges(project.path, project) }],
    });
    const orderItems: ProjectsRowMenuItem[] = [...(move?.up ? [{ id: 'move-up', labelKey: 'mobile.sessions.moveUpAria' as const, label: t('mobile.sessions.moveUpAria', { label: project.name }), icon: 'arrow-up' as const, onClick: () => move.move(-1) }] : []), ...(move?.down ? [{ id: 'move-down', labelKey: 'mobile.sessions.moveDownAria' as const, label: t('mobile.sessions.moveDownAria', { label: project.name }), icon: 'arrow-down' as const, onClick: () => move.move(1) }] : [])];
    return [...items.slice(0, -1), ...orderItems, ...items.slice(-1)];
  };
  async function projectMenu(project: Project) {
    if (!controller.current() || ui.rowOptions()) return;
    Haptics.impact('light');
    const op = controller.captureWorktreeOperation(), current = () => op.current() && ui.homeView() === 'projects' && app.projects().some(i => i.id === project.id && i.path === project.path);
    const gitRepository = await controller.loadRepository(project); if (!current()) return;
    const all = buildProjectHeaderMenu(project, gitRepository === true, current);
    const titleLeading = () => (
      <View
        testID="projects-menu-project-avatar"
        class="shrink-0 items-center justify-center rounded-full overflow-hidden"
        style={{
          width: 24,
          height: 24,
          backgroundColor: `color-mix(in srgb, ${token('muted')} 65%, transparent)`,
          borderWidth: 0.5,
          borderColor: `color-mix(in srgb, ${token('foreground')} 8%, transparent)`,
        }}
      >
        <NativeProjectIcon
          project={project}
          size={16}
          active={current()}
          fallback={<Icon name={configuredProjectIcon(project.icon) ?? (getWorkspacePaths(project).length > 1 ? 'folders' : 'code-box')} size={14} color={mutedIcon()} />}
        />
      </View>
    );
    const res = await showRowOptions('project', project.name, all, current, titleLeading);
    if (current()) all.find(i => i.id === res.action)?.onClick();
  }
  const openNewSession = () => { if (controller.current() || remote.current()) { if (props.onNewSession) props.onNewSession(); else setUi('newChat', true); } };
  const addMenu = {
    testID: 'projects-open-menu', get label() { return t('mobile.projects.menu.label'); }, get active() { return viewMenu.active; },
    get options() {
      return ([
        { testID: 'projects-option-chat', label: t('mobile.projects.menu.newChat'), icon: 'chat-new', onSelect: openNewSession }, { testID: 'projects-option-project', label: t('mobile.projects.menu.newProject'), icon: 'folder', onSelect: () => props.onAddProject() },
        ...(props.onScanQr ? [{ testID: 'projects-option-scan', label: t('mobile.projects.menu.scanQr'), icon: 'scan-2' as const, onSelect: () => props.onScanQr?.() }] : []),
        ...(props.onRemoteDesktop ? [{ testID: 'projects-option-desktop', label: t('remoteDesktop.title'), icon: 'computer' as const, onSelect: () => props.onRemoteDesktop?.() }] : []),
      ] as const).map(opt => ({ ...opt, symbol: addMenuSymbols[opt.icon] }));
    },
  };
  const headerCollapse = createOuterHeaderCollapse(), dark = () => colorScheme() === 'dark', android = platform.os === 'android';
  const cardMaterial = computed(() => android ? { ...androidFlatSurface(), borderRadius: geometry.radius } : projectHomeSurface(token('card'), dark()));
  const iconMaterial = computed(() => ({ ...(android ? androidFlatSurface(token('secondary')) : projectHomeControl(dark())), width: homeGeometry().icon, height: homeGeometry().icon }));

  const garlandOpacity = () => Math.max(0, 1 - headerCollapse.progress() * 1.4);
  const hasWindowBackdrop = computed(() => hasActiveChromeSlot('window.backdrop'));
  const hasTitleLeading = computed(() => hasActiveChromeSlot('titlebar.leading'));
  const hasTopCanopy = computed(() => hasActiveChromeSlot('sidebar.top-canopy'));
  const hasFooterCorner = computed(() => hasActiveChromeSlot('sidebar.footer-corner'));
  const sb = () => props.sidebar === true;
  const collapseAll = () => batch(() => {
    for (const item of homeProjects()) {
      if (item.entry) remote.setCollapsed(item.entry.project.id, true);
      else if (item.project && !remote.setCollapsed(item.project.id, true)) collapsedSet.add(item.project.id);
    }
  });
  const expandAll = () => batch(() => {
    for (const item of homeProjects()) {
      if (item.entry) remote.setCollapsed(item.entry.project.id, false);
      else if (item.project && !remote.setCollapsed(item.project.id, false)) collapsedSet.delete(item.project.id);
    }
  });
  const sidebarControls: ProjectsSidebarControls = {
    homeView: () => ui.homeView(),
    switchHomeView,
    hasProjects: () => homeProjects().length > 0,
    anyCollapsed: () => homeProjects().some(item => item.entry ? remote.collapsed(item.entry.project.id) === true : item.project ? isCollapsed(item.project) : false),
    collapseAll,
    expandAll,
    onAddProject: () => props.onAddProject(),
    onOpenSearch: () => { if (props.onOpenSearch) props.onOpenSearch(); else { setUi('searching', true); void controller.search(ui.term()); } },
  };

  return <View class={sb() ? 'flex-1' : hasWindowBackdrop() ? 'flex-1' : 'flex-1 bg-background'} style={{ position: 'relative' }}>
    <If when={sb()} else={<OuterHeader title={t(ui.homeView() === 'projects' ? 'mobile.sessions.section.projects' : 'sessions.sidebar.view.tasks')} titlePrefix={<If when={hasTitleLeading()}><DesktopChromeSlot slot="titlebar.leading" scale={1.35} active={() => props.visible !== false} lazy /></If>} titleMenu={viewMenu} collapse={headerCollapse} topInset={props.topInset} scrollTargets="projects-home-scroll">{props.leadingActions?.()}<OuterHeaderAction testID="projects-open-search" accessibilityLabel={t('mobile.sessions.searchAria')} onPress={() => { if (props.onOpenSearch) props.onOpenSearch(); else { setUi('searching', true); void controller.search(ui.term()); } }}><Icon name="search" size={18} /></OuterHeaderAction><OuterHeaderAddMenu menu={addMenu} /></OuterHeader>}>
      {props.sidebarChrome?.header(sidebarControls)}
    </If>
    <If when={!sb() && hasTopCanopy()}>
      <View style={{ position: 'absolute', left: 0, right: 0, top: outerHeaderHeight(props.topInset) + 2, zIndex: 3, opacity: garlandOpacity() > 0.02 ? garlandOpacity() : 0, pointerEvents: garlandOpacity() > 0.35 ? 'box-none' : 'none' }}>
        <DesktopChromeSlot slot="sidebar.top-canopy" active={() => props.visible !== false && !ui.searching()} lazy containerStyle={{ position: 'relative', width: '100%', marginTop: 0, marginBottom: 0 }} />
      </View>
    </If>
    <Scroll testID="projects-home-scroll" ref={scroll.ref} scrollsToTop={props.active !== false} onScroll={e => { scroll.onScroll(e); if (!sb()) headerCollapse.onScroll(e); taskViewport.onScroll?.(e); }} onTouchStartCapture={scroll.onTouchStartCapture} onScrollDragStart={scroll.onScrollDragStart} scrollEventThrottle={16} scrollable={!scroll.dragging()} class="flex-1" style={sb() ? undefined : outerHeaderOverlap(props.topInset)} contentStyle={sb() ? { paddingTop: 2, paddingBottom: 12 } : { paddingTop: outerHeaderContentTop(props.topInset) + (hasTopCanopy() ? 12 : 0), paddingBottom: props.bottomInset ?? 0 }} refreshing={pull.refreshing()} onRefresh={pull.trigger}>
      <View style={{ maxWidth: !sb() && ui.homeView() === 'projects' ? 452 : undefined, width: '100%', alignSelf: 'center' }}>
        <View ref={scroll.contentRef} onLayout={scroll.onContentLayout} class={sb() ? 'pb-2' : 'pb-6'} style={sb() ? { paddingHorizontal: 8, gap: 4 } : { paddingHorizontal: homeGeometry().pageInset, paddingBottom: 24 * nativeDensity().scale, gap: homeGeometry().pageGap }}>
          <If when={controller.notice()}><Text class="text-sm text-muted-foreground px-2">{controller.notice()}</Text></If>
          <If when={ui.homeView() === 'projects' && (controller.deleteBatches().length > 0 || controller.archiveFailures().length > 0)}><ProjectsMutationRecovery controller={controller} /></If>
          <If when={controller.remoteDeletes().length > 0}><RemoteDeleteRetries controller={controller} /></If>
          <If when={ui.tasksVisited()}><View class="flex-col self-stretch" style={{ display: ui.homeView() === 'tasks' ? 'flex' : 'none' }}><ProjectsTaskList sidebar={sb()} active={props.active !== false && ui.homeView() === 'tasks' && !ui.searching()} visible={(props.visible ?? props.active !== false) && ui.homeView() === 'tasks' && !ui.searching()} controller={controller} filter={ui.taskFilter()} onFilter={f => setUi('taskFilter', f)} viewport={taskViewport} scroll={scroll} inset={sb() ? 0 : homeGeometry().pageInset} onOpen={props.onOpenChat} onArchive={props.onOpenArchivedSessions} onNewSession={openNewSession} archiveRefresh={ui.archiveRefresh()} remote={props.onOpenRemoteSession ? remote : undefined} onOpenRemoteSession={props.onOpenRemoteSession} sourceDeviceContext={props.sourceDeviceContext} verifiedDeviceNames={props.verifiedDeviceNames} resolveSourceDeviceName={props.resolveSourceDeviceName} /></View></If>
          <If when={ui.projectsMounted()}><View class="flex-col self-stretch" style={{ display: ui.homeView() === 'projects' ? 'flex' : 'none', gap: sb() ? 2 : homeGeometry().pageGap }}>
            <If when={pinnedCount() > 0}><View testID="projects-pinned-card" style={sb() ? undefined : cardMaterial()}>
              <If when={sb()} else={
                <View class="flex-row items-center" role="button" accessible accessibilityLabel={`${t('directoryTree.section.pinned')}, ${sessionCount(pinnedCount())}`} style={{ minHeight: homeGeometry().headerHeight, padding: homeGeometry().headerInset, gap: homeGeometry().headerGap, borderRadius: geometry.radius, ...mobilePressTransition('header') }} activeStyle={mobilePressActiveStyle('header')} accessibilityState={{ expanded: !ui.pinnedClosed() }} onPress={() => batch(() => { Haptics.impact('light'); scroll.dismissSwipe(); pinnedToggleSeq.set(pinnedToggleSeq() + 1); setUi('pinnedClosed', !ui.pinnedClosed()); })}>
                  <View class="rounded-full shrink-0 items-center justify-center" style={iconMaterial()}><Icon name="pushpin" size={homeGeometry().glyph} color={mutedIcon()} /></View>
                  <View class="flex-1 gap-1"><Text class="font-semibold text-foreground" style={{ ...geometry.title, numberOfLines: 1 }}>{t('directoryTree.section.pinned')}</Text><Text class="text-muted-foreground" style={geometry.meta}>{sessionCount(pinnedCount())}</Text></View>
                  <View class="shrink-0" style={projectChevronStyle(!ui.pinnedClosed(), pinnedToggleSeq() > 0)}><Icon name="arrow-down-s" size={geometry.chevron} color={mutedIcon()} /></View>
                </View>
              }>
                <View class="flex-row items-center" role="button" accessible accessibilityLabel={`${t('directoryTree.section.pinned')}, ${sessionCount(pinnedCount())}`} style={{ height: 28, paddingHorizontal: 6, gap: 6, borderRadius: 7, ...mobilePressTransition('row') }} activeStyle={mobilePressActiveStyle('row')} accessibilityState={{ expanded: !ui.pinnedClosed() }} onPress={() => batch(() => { Haptics.impact('light'); scroll.dismissSwipe(); pinnedToggleSeq.set(pinnedToggleSeq() + 1); setUi('pinnedClosed', !ui.pinnedClosed()); })}>
                  <View class="shrink-0" style={projectChevronStyle(!ui.pinnedClosed(), pinnedToggleSeq() > 0)}><Icon name="arrow-down-s" size={13} color={mutedIcon()} /></View>
                  <Icon name="pushpin" size={13} color={mutedIcon()} />
                  <Text class="flex-1 font-medium text-muted-foreground" style={{ fontSize: 12, lineHeight: 16, numberOfLines: 1 }}>{t('directoryTree.section.pinned')}</Text>
                  <Text class="text-muted-foreground" style={{ fontSize: 11, lineHeight: 14 }}>{String(pinnedCount())}</Text>
                </View>
              </If>
              <ProjectsCollapsible expanded={() => !ui.pinnedClosed()} animateToken={pinnedToggleSeq} radius={sb() ? 8 : geometry.radius} style={() => sb() ? { paddingTop: 1, paddingBottom: 4 } : ({ paddingHorizontal: homeGeometry().groupsInset, paddingTop: homeGeometry().groupsTop, paddingBottom: homeGeometry().groupsBottom, gap: homeGeometry().groupGap })}>
                {() => <View style={sb() ? undefined : homeGroupStyle()}>
                  <ProjectsPinnedGroup controller={controller} remote={remote} entries={pinnedEntries} scroll={scroll} onOpen={props.onOpenChat} onOpenRemoteSession={props.onOpenRemoteSession} showRowOptions={showRowOptions} pinnedSubtitle={pinnedSubtitleFor} sourceDeviceName={localHomeSourceDevice} sidebar={sb()} />
                </View>}
              </ProjectsCollapsible>
            </View></If>
            <ProjectCollapsePreference collapsed={collapsed} controller={controller} />
            <NativeToast testID="projects-layout-notice" message={remote.layoutError()} active={props.active !== false} />
            <Each of={homeProjects()} key={i => i.key}>{item => {
              if (item().entry) return <If when={ui.homeView() === 'projects' && !!props.onOpenRemoteSession}><RemoteProjectCard sidebar={sb()} entry={item().entry!} list={remote} scroll={scroll} projectMove={projectMove(item().id)} onOpenRemoteSession={(target, draft) => props.onOpenRemoteSession?.(target, draft)} onNewRemoteSession={props.onNewRemoteSession} onRemoteFiles={props.onRemoteFiles} onRemoteChanges={props.onRemoteChanges} /></If>;
              const project = () => item().project!, expanded = () => !isCollapsed(project()), summary = () => projectSummaries().get(project().id), toggleSeq = signal(0);
              const count = () => sessionCount(summary()?.count ?? 0) + (summary()?.partial ? '+' : ''), activity = () => relative(summary()?.latest ?? 0), path = () => projectPathHint(project().path), isActive = () => props.activeProjectId === project().id;
              const triggerToggle = () => batch(() => { Haptics.impact('light'); toggleSeq.set(toggleSeq() + 1); toggle(project()); });
              let suppressToggle = false;
              return <View testID={`projects-card-${project().id}`} style={sb() ? undefined : cardMaterial()}>
                <If when={sb()} else={
                  <View class="flex-row items-center" style={{ minHeight: homeGeometry().headerHeight, borderRadius: geometry.radius }}>
                    <View testID={`projects-toggle-${project().id}`} class="flex-1 min-w-0 flex-row items-center" role="button" accessible accessibilityLabel={[project().name, count(), activity(), path(), isActive() ? t('mobile.sessions.activeProjectAria') : ''].filter(Boolean).join(', ')} accessibilityState={{ expanded: expanded() }} style={{ minHeight: homeGeometry().headerHeight, padding: homeGeometry().headerInset, gap: homeGeometry().headerGap, ...mobilePressTransition('header') }} activeStyle={mobilePressActiveStyle('header')} onTouchStart={() => { suppressToggle = false; }} onLongPress={() => { suppressToggle = true; void projectMenu(project()); }} onPress={() => { if (suppressToggle) { suppressToggle = false; return; } if (controller.current()) triggerToggle(); }} accessibilityActions={[{ name: 'activate' }]} onAccessibilityAction={e => { if (e.actionName === 'activate' && controller.current()) triggerToggle(); }}>
                      <View class="rounded-full shrink-0 items-center justify-center" style={iconMaterial()}><NativeProjectIcon project={project()} size={24} active={controller.current() && ui.homeView() === 'projects' && !ui.searching()} fallback={<Icon name={configuredProjectIcon(project().icon) ?? (getWorkspacePaths(project()).length > 1 ? 'folders' : 'code-box')} size={homeGeometry().glyph} color={mutedIcon()} />} /></View>
                      <View class="flex-1 min-w-0 gap-1">
                        <View class="flex-row items-center gap-2"><Text class="shrink font-semibold text-foreground" style={{ ...geometry.title, numberOfLines: 1 }}>{project().name}</Text><If when={isActive()}><View class="w-2 h-2 shrink-0 rounded-full bg-success" /></If></View>
                        <View class="flex-row items-center min-w-0" style={{ gap: 5 * nativeDensity().scale }}><Text class="shrink-0 text-muted-foreground" style={geometry.meta}>{count()}</Text><If when={activity()}><Text class="shrink-0 text-muted-foreground" style={{ ...geometry.meta, opacity: .5 }}>·</Text><Text class="shrink-0 text-muted-foreground" style={geometry.meta}>{activity()}</Text></If><If when={path()}><Text class="shrink-0 text-muted-foreground" style={{ ...geometry.meta, opacity: .5 }}>·</Text><Text class="min-w-0 shrink text-muted-foreground" style={{ ...geometry.meta, numberOfLines: 1 }}>{path()}</Text></If></View>
                      </View>
                      <View class="shrink-0" style={projectChevronStyle(expanded(), toggleSeq() > 0)}><Icon name="arrow-down-s" size={geometry.chevron} color={mutedIcon()} /></View>
                    </View>
                    <If when={supportsAnchoredActionMenu()} else={<Button testID={`projects-menu-${project().id}`} class="shrink-0 rounded-full items-center justify-center" style={{ width: homeGeometry().action, height: homeGeometry().action, marginRight: 4 * nativeDensity().scale, ...mobilePressTransition('icon') }} activeStyle={mobilePressActiveStyle('icon')} accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')} onPress={() => { void projectMenu(project()); }}><Icon name="more-2" size={16} color={mutedIcon()} /></Button>}>
                      <NativeActionMenuButton testID={`projects-menu-${project().id}`} title={project().name} class="shrink-0 rounded-full items-center justify-center" style={{ width: homeGeometry().action, height: homeGeometry().action, marginRight: 4 * nativeDensity().scale }} coverOffset={-homeGeometry().action} accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')} items={toActionMenuItems(buildProjectHeaderMenu(project(), (controller.worktrees()[project().path]?.length ?? 0) > 0, () => controller.current() && ui.homeView() === 'projects' && app.projects().some(i => i.id === project().id && i.path === project().path)))} onSelect={action => { if (!controller.current()) return; const p = project(), op = controller.captureWorktreeOperation(), cur = () => op.current() && ui.homeView() === 'projects' && app.projects().some(i => i.id === p.id && i.path === p.path); if (cur()) buildProjectHeaderMenu(p, (controller.worktrees()[p.path]?.length ?? 0) > 0, cur).find(i => i.id === action)?.onClick(); }}><Icon name="more-2" size={16} color={mutedIcon()} /></NativeActionMenuButton>
                    </If>
                  </View>
                }>
                  <View class="flex-row items-center" style={{ height: 30, marginTop: 2, borderRadius: 8, paddingLeft: 4, paddingRight: 2, gap: 2 }}>
                    <View testID={`projects-toggle-${project().id}`} class="flex-1 min-w-0 flex-row items-center" role="button" accessible accessibilityLabel={[project().name, count(), activity(), path(), isActive() ? t('mobile.sessions.activeProjectAria') : ''].filter(Boolean).join(', ')} accessibilityState={{ expanded: expanded() }} style={{ height: 30, borderRadius: 7, paddingHorizontal: 4, gap: 6, ...mobilePressTransition('row') }} activeStyle={mobilePressActiveStyle('row')} onTouchStart={() => { suppressToggle = false; }} onLongPress={() => { suppressToggle = true; void projectMenu(project()); }} onPress={() => { if (suppressToggle) { suppressToggle = false; return; } if (controller.current()) triggerToggle(); }} accessibilityActions={[{ name: 'activate' }]} onAccessibilityAction={e => { if (e.actionName === 'activate' && controller.current()) triggerToggle(); }}>
                      <View class="shrink-0" style={projectChevronStyle(expanded(), toggleSeq() > 0)}><Icon name="arrow-down-s" size={14} color={mutedIcon()} /></View>
                      <View class="shrink-0"><NativeProjectIcon project={project()} size={15} active={controller.current() && ui.homeView() === 'projects' && !ui.searching()} fallback={<Icon name={configuredProjectIcon(project().icon) ?? (getWorkspacePaths(project()).length > 1 ? 'folders' : 'code-box')} size={15} color={mutedIcon()} />} /></View>
                      <Text class="flex-1 min-w-0 font-medium text-foreground" style={{ fontSize: 13, lineHeight: 17, numberOfLines: 1 }}>{project().name}</Text>
                      <If when={isActive()}><View class="w-1.5 h-1.5 shrink-0 rounded-full bg-success" /></If>
                    </View>
                    <Button testID={`projects-new-${project().id}`} class="shrink-0 rounded-md items-center justify-center" style={{ width: 24, height: 24, ...mobilePressTransition('icon') }} activeStyle={mobilePressActiveStyle('icon')} accessibilityLabel={t('sessions.sidebar.header.actions.newSession')} onPress={() => { Haptics.impact('light'); void create(project()); }}><Icon name="add" size={14} color={mutedIcon()} /></Button>
                    <If when={supportsAnchoredActionMenu()} else={<Button testID={`projects-menu-${project().id}`} class="shrink-0 rounded-md items-center justify-center" style={{ width: 24, height: 24, ...mobilePressTransition('icon') }} activeStyle={mobilePressActiveStyle('icon')} accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')} onPress={() => { void projectMenu(project()); }}><Icon name="more-2" size={13} color={mutedIcon()} /></Button>}>
                      <NativeActionMenuButton testID={`projects-menu-${project().id}`} title={project().name} class="shrink-0 rounded-md items-center justify-center" style={{ width: 24, height: 24 }} coverOffset={-24} accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')} items={toActionMenuItems(buildProjectHeaderMenu(project(), (controller.worktrees()[project().path]?.length ?? 0) > 0, () => controller.current() && ui.homeView() === 'projects' && app.projects().some(i => i.id === project().id && i.path === project().path)))} onSelect={action => { if (!controller.current()) return; const p = project(), op = controller.captureWorktreeOperation(), cur = () => op.current() && ui.homeView() === 'projects' && app.projects().some(i => i.id === p.id && i.path === p.path); if (cur()) buildProjectHeaderMenu(p, (controller.worktrees()[p.path]?.length ?? 0) > 0, cur).find(i => i.id === action)?.onClick(); }}><Icon name="more-2" size={13} color={mutedIcon()} /></NativeActionMenuButton>
                    </If>
                  </View>
                </If>
                <ProjectsCollapsible expanded={expanded} animateToken={toggleSeq} radius={sb() ? 8 : geometry.radius} style={() => sb() ? { paddingTop: 1, paddingBottom: 2 } : ({ paddingHorizontal: homeGeometry().groupsInset, paddingTop: homeGeometry().groupsTop, paddingBottom: homeGeometry().groupsBottom })}>
                  {() => <ProjectHomeRows project={project()} controller={controller} scroll={scroll} onOpen={props.onOpenChat} showRowOptions={showRowOptions} sourceDeviceName={localHomeSourceDevice} sidebar={sb()} />}
                </ProjectsCollapsible>
              </View>;
            }}</Each>
            <If when={swarmOnly() && remote.entries().length === 0 && remote.swarmPhase?.() === 'loading'}><View testID="projects-home-swarm-loading" class="items-center justify-center px-6" style={{ minHeight: windowSize().height * .52 }}><View class="mb-4 size-14 items-center justify-center rounded-2xl bg-secondary"><View accessibilityElementsHidden class={props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="loader-4" size={24} color={token('muted-foreground')} /></View></View><Text role="header" class="text-center font-semibold text-foreground" style={nativeChatTextStyle('uiLabel')}>{t('settings.swarm.sync.joinLoading')}</Text></View></If>
            <If when={swarmOnly() && remote.entries().length === 0 && remote.swarmPhase?.() === 'syncing'}><View testID="projects-home-swarm-syncing" class="items-center justify-center px-6" style={{ minHeight: windowSize().height * .52 }}><View class="mb-4 size-14 items-center justify-center rounded-2xl bg-secondary"><View accessibilityElementsHidden class={props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="refresh" size={24} color={token('muted-foreground')} /></View></View><Text role="header" class="text-center font-semibold text-foreground" style={nativeChatTextStyle('uiLabel')}>{t('settings.swarm.sync.joinLoading')}</Text></View></If>
            <If when={swarmOnly() && remote.entries().length === 0 && remote.swarmPhase?.() === 'offline'}><View testID="projects-home-swarm-offline" class="items-center justify-center px-6" style={{ minHeight: windowSize().height * .52 }}><View class="mb-4 size-14 items-center justify-center rounded-2xl bg-secondary"><Icon name="cloud-off" size={24} color={token('muted-foreground')} /></View><Text role="header" class="text-center font-semibold text-foreground" style={nativeChatTextStyle('uiLabel')}>{t('remoteProjects.state.offline')}</Text><Text class="mt-1.5 max-w-xs text-center text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('settings.swarm.sync.joinWaiting')}</Text><Button testID="projects-home-swarm-retry" class="mt-4 min-h-10 flex-row items-center justify-center gap-2 rounded-full bg-secondary px-5" style={mobilePressTransition('control')} activeStyle={mobilePressActiveStyle('control')} onPress={() => { void remote.refresh(true); }}><Icon name="refresh" size={16} /><Text class="font-medium text-foreground" style={nativeChatTextStyle('uiLabel')}>{t('layout.browserProvider.retry')}</Text></Button></View></If>
            <If when={(swarmOnly() ? remote.swarmPhase?.() === 'empty' : app.projects().length === 0 && remote.ready()) && remote.entries().length === 0}><View testID="projects-home-empty" class="items-center justify-center px-6" style={{ minHeight: windowSize().height * .52 }}><View class="mb-4 size-14 items-center justify-center rounded-2xl bg-secondary"><Icon name="folder-add" size={24} color={token('muted-foreground')} /></View><Text role="header" class="text-center font-semibold text-foreground" style={nativeChatTextStyle('uiLabel')}>{t('mobile.sessions.empty.noProjectsTitle')}</Text><Text class="mt-1.5 max-w-xs text-center text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('mobile.sessions.empty.noProjectsDescription')}</Text><If when={!swarmOnly()}><Button class="mt-4 min-h-10 flex-row items-center justify-center gap-2 rounded-full bg-secondary px-5" style={mobilePressTransition('control')} activeStyle={mobilePressActiveStyle('control')} onPress={props.onAddProject}><Icon name="folder-add" size={16} /><Text class="font-medium text-foreground" style={nativeChatTextStyle('uiLabel')}>{t('sessions.sidebar.header.actions.addProject')}</Text></Button></If></View></If>
            <If when={!sb() && hasFooterCorner()}>
              <View class="items-center pt-4 pb-2" style={{ pointerEvents: 'box-none' }}>
                <DesktopChromeSlot slot="sidebar.footer-corner" active={() => props.visible !== false && !ui.searching()} lazy scale={104 / 88} testID="projects-home-christmas-diorama" containerStyle={{ position: 'relative' }} />
              </View>
            </If>
          </View></If>
          <If when={!sb()}>{props.footerSlot?.()}</If>
        </View>
      </View>
    </Scroll>
    <If when={sb()}>{props.sidebarChrome?.footer()}</If>
    <ProjectsArchiveToast controller={controller} active={!ui.searching()} onOpenArchivedSessions={props.onOpenArchivedSessions} />
    <If when={!!ui.rowOptions()}><ProjectsRowMenu kind={ui.rowOptions()?.kind} open={ui.optionsOpen()} title={ui.rowOptions()?.title ?? ''} titleLeading={ui.rowOptions()?.titleLeading} contentHeight={ui.rowOptions()?.height ?? 0} items={ui.rowOptions()?.items ?? []} onDismiss={dismissOptions} onClose={finishOptions} onPick={pickOption} /></If>
    <Sheet open={ui.searching()} detents={[.85]} viewportDetents onOpenChange={e => { if (!e.open) closeSearch(); }} closeOnSwipe popupClass="bg-background rounded-t-3xl p-4 gap-3" popupStyle={{ paddingBottom: 0 }}>
      <View class="flex-row items-center gap-2" style={nativeDensity().forms.inline}><Input testID="projects-search" class={`flex-1 ${field}`} style={nativeDensity().settings.field} value={ui.term()} placeholder={t('mobile.sessions.search.placeholder')} onChange={e => { setUi('term', e.value); debouncedSearch.run(); }} /><Button testID="projects-search-close" class={quiet} style={nativeDensity().forms.quiet} accessibilityLabel={t('mobile.surface.closeAria')} onPress={closeSearch}><Icon name="close" size={20} /></Button></View>
      <If when={controller.error()}><Text class="text-destructive text-sm">{controller.error()}</Text></If><If when={controller.notice()}><Text class="text-sm text-muted-foreground">{controller.notice()}</Text></If>
      <ProjectsMutationRecovery controller={controller} /><ProjectsArchiveToast controller={controller} active={ui.searching()} />
      <If when={!controller.searching() && !controller.error() && controller.searchResults().length === 0}><Text class="text-muted-foreground">{t('mobile.sessions.empty.searchTitle')}</Text></If>
      <If when={controller.error()}><Button class={quiet} style={nativeDensity().forms.quiet} onPress={() => { void controller.search(ui.term()); }}><Text class="text-foreground">{t('layout.browserProvider.retry')}</Text></Button></If>
      <List class="flex-1" contentInset={{ bottom: Math.max(16 * nativeDensity().scale, safeArea().bottom) }} each={controller.searchResults()} keyExtractor={r => r.id} onLoadMore={() => { if (controller.searchMore() && !controller.searching()) void controller.search(ui.term(), true); }}>{row => <SessionRow row={row()} controller={controller} onOpen={target => { closeSearch(); props.onOpenChat(target); }} subtitle={row().directory} />}</List>
    </Sheet>
    <Sheet open={ui.newChat()} onOpenChange={e => setUi('newChat', e.open)} closeOnSwipe popupClass="bg-background rounded-t-3xl p-5 gap-3">
      <Text class="text-xl font-semibold text-foreground">{t('mobile.sessions.section.otherProjects')}</Text>
      <If when={controller.error()}><Text class="text-sm text-destructive">{controller.error()}</Text></If>
      <Each of={app.projects()}>{p => <Button class={action} disabled={ui.newSessionPending()} onPress={() => { void create(p()); }}><Text class="text-foreground">{p().name}</Text><Text class="text-xs text-muted-foreground">{p().path}</Text></Button>}</Each>
      <Button class={quiet} style={nativeDensity().forms.quiet} onPress={() => setUi('newChat', false)}><Text class="text-muted-foreground">{t('gitView.common.cancel')}</Text></Button>
    </Sheet>
  </View>;
}

export function ProjectDetail(props: ProjectDetailProps) {
  const treeGeometry: ProjectsOrderGeometry = new Map(), scroll = createProjectsScroll(), controller = createProjectsController(() => props.active !== false);
  const directory = signal(props.project.path), creating = signal(props.initialCreateWorktree === true), sessionPending = signal(false), conn = app.connection();
  const form = createWorktreeForm({ directory: props.project.path, hostKey: JSON.stringify([conn?.id, conn?.url, conn?.authorizationID]), active: () => creating() && props.active !== false, current: controller.current, capture: controller.captureWorktreeOperation, worktrees: () => controller.worktrees()[props.project.path] });
  const worktreePending = () => controller.pending().includes('worktree') || form.submitting();
  effect(() => { props.onPendingChange?.(controller.pending().length > 0 || sessionPending() || form.submitting()); });
  effect(() => { if (controller.current()) untracked(() => { void controller.refresh(); void controller.loadWorktrees(props.project); void controller.loadDirectory(directory(), true); }); });
  const select = (p: string) => { directory.set(p); void controller.loadDirectory(p); };
  async function create() {
    if (sessionPending() || !controller.current()) return;
    if (props.onNewSession) return props.onNewSession({ ...props.project, path: directory() });
    const started = epoch(); sessionPending.set(true);
    try { const target = await createSession({ ...props.project, path: directory() }); if (controller.current() && started === epoch()) props.onOpenChat(target); }
    catch (f) { if (controller.current() && started === epoch()) controller.error.set(String(f)); } finally { if (controller.current() && started === epoch()) sessionPending.set(false); }
  }
  const closeCreation = () => { if (!worktreePending()) { if (props.sheet && props.initialCreateWorktree) props.onSheetClose?.(); else creating.set(false); } };
  const creationForm = () => <NativeWorktreeFields form={form} pending={worktreePending} error={controller.error} title={!props.sheet || !props.initialCreateWorktree} fieldClass={field} quietClass={quiet} actionClass={action} onClose={closeCreation} onSubmit={() => { void form.submit(() => controller.createWorktree(props.project, form.selectedBranch(), form.selectedFolder(), form.source(), form.mode())).then(p => { if (p && controller.current()) { if (!props.sheet) creating.set(false); select(p); props.onWorktreeCreated?.(props.project, p); } }); }} />;
  return <NavPage title={props.project.name} popOnSwipe={!scroll.dragging()} headerVisible={!props.sheet} overlayContent={!props.sheet} headerBackTitle="" class="flex-1 bg-background" headerRight={<Button class={navigationIconActionClass()} accessibilityLabel={t('mobile.sessions.newSessionAria')} disabled={sessionPending()} onPress={() => { void create(); }}><Icon name="add" /></Button>}>
    <If when={!props.sheet || !creating()}><Scroll ref={scroll.ref} scrollsToTop={props.active !== false} onScroll={scroll.onScroll} onTouchStartCapture={scroll.onTouchStartCapture} onScrollDragStart={scroll.onScrollDragStart} scrollEventThrottle={16} scrollable={!scroll.dragging()} class="flex-1" refreshing={controller.loading()} onRefresh={() => { void controller.refresh(); void controller.loadDirectory(directory(), true); void controller.loadWorktrees(props.project); }}>
      <View ref={scroll.contentRef} onLayout={scroll.onContentLayout} class="p-4 gap-4" style={androidNavigationHeaderTopInset() > 0 ? { ...nativeDensity().pages.projectDetail, paddingTop: nativeDensity().pages.projectDetail.padding + androidNavigationHeaderTopInset() } : nativeDensity().pages.projectDetail}>
        <If when={controller.error()}><Text class="text-destructive text-sm">{controller.error()}</Text></If>
        <RemoteDeleteRetries controller={controller} /><ProjectsMutationRecovery controller={controller} />
        <View class="flex-row gap-2" style={nativeDensity().forms.inline}><Button class={`flex-1 ${action}`} style={nativeDensity().forms.quiet} onPress={() => props.onOpenFiles(directory(), props.project)}><Icon name="folder" size={17} /><Text class="text-foreground">{t('mobile.menu.files')}</Text></Button><Button class={`flex-1 ${action}`} style={nativeDensity().forms.quiet} onPress={() => props.onOpenChanges(directory(), props.project)}><Icon name="git-branch" size={17} /><Text class="text-foreground">{t('mobile.menu.changes')}</Text></Button><Button class={action} style={nativeDensity().forms.quiet} onPress={() => props.onEditProject(props.project)}><Icon name="edit" size={17} /></Button></View>
        <View class={shell} style={nativeDensity().forms.card}><Text class="text-sm font-semibold text-foreground">{t('mobile.projectEdit.worktreesTitle')}</Text><Button class={quiet} style={nativeDensity().forms.quiet} onPress={() => select(props.project.path)}><Text class="text-foreground">{t('mobile.sessions.mainWorkspace')}{directory() === props.project.path ? ' ✓' : ''}</Text><Text class="text-xs text-muted-foreground">{props.project.path}</Text></Button><Each of={controller.orderedWorktrees(props.project)}>{tree => <WorktreeRow project={props.project} tree={tree()} controller={controller} geometry={treeGeometry} scroll={scroll} onOrderGesture={props.onOrderGesture} onSelect={() => select(tree().path)} onNewSession={() => { select(tree().path); void create(); }} onRemoved={() => { if (directory() === tree().path) select(props.project.path); }} />}</Each><Button class={action} style={nativeDensity().forms.quiet} onPress={() => { form.reset(); creating.set(true); }}><Icon name="add" size={17} /><Text class="text-foreground">{t('session.newWorktree.actions.createWorktree')}</Text></Button></View>
        <View class={shell} style={nativeDensity().forms.card}><DirectoryRows directory={directory()} controller={controller} scroll={scroll} onOpenChat={props.onOpenChat} /><Button class={action} style={nativeDensity().forms.quiet} disabled={sessionPending()} onPress={() => { void create(); }}><Text class="text-foreground">{t('mobile.sessions.startNewChat')}</Text></Button></View>
      </View>
    </Scroll></If>
    <ProjectsArchiveToast controller={controller} onOpenArchivedSessions={props.onOpenArchivedSessions} />
    <If when={props.sheet && creating()}>{creationForm()}</If>
    <If when={!props.sheet}><Sheet open={creating()} onOpenChange={e => { if (!controller.pending().includes('worktree')) creating.set(e.open); }} closeOnSwipe={!controller.pending().includes('worktree')} closeOnEscape={!controller.pending().includes('worktree')} closeOnBackdropPress={!controller.pending().includes('worktree')} popupClass="bg-background rounded-t-3xl p-5 gap-3">{creationForm()}</Sheet></If>
  </NavPage>;
}
