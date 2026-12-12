import { signal, untracked } from 'nsh';
import { runWithHostRuntime, useHostRuntime } from './desktop-host-pool';
import {
  desktopOpenNewSession,
  desktopOpenSession,
  desktopOpenSettings,
  desktopShowToast,
  desktopState,
  runWithDesktopWindowState,
  useDesktopWindowState,
  type DesktopWindowState,
} from './desktop-state';
import { t } from './i18n';
import type { ScopeLane } from './kit';
import { query } from './runtime';
import { app, refresh, sessionIndexPins, sessionIndexSupportsTaskSettle } from './state';
import type { Session } from './model';

/** Matches Electron `SESSION_DELETE_UNDO_MS`. */
export const DESKTOP_SESSION_UNDO_MS = 5_000;

type MutationLane = Pick<ScopeLane, 'request' | 'current'>;

/** The window, Host runtime and Host lease an action started in. Deferred work never leaves them. */
type MutationScope = {
  lane: MutationLane;
  window: DesktopWindowState;
  run: (work: () => void) => void;
};

type ArchiveBatch = MutationScope & {
  rows: Session[];
  settledIds: Set<string>;
  deadline: number;
};

type DeleteBatch = MutationScope & {
  rows: Session[];
  activeRow: Session | null;
  timer: ReturnType<typeof setTimeout> | undefined;
};

const pendingDeletesByHost = new WeakMap<object, ReturnType<typeof createPendingDeletes>>();
function createPendingDeletes() {
  return signal<ReadonlySet<string>>(new Set<string>());
}
function pendingDeletes() {
  const owner = useHostRuntime() ?? useDesktopWindowState();
  let ids = pendingDeletesByHost.get(owner);
  if (!ids) {
    ids = createPendingDeletes();
    pendingDeletesByHost.set(owner, ids);
  }
  return ids;
}
const archiveBatches = new WeakMap<DesktopWindowState, ArchiveBatch>();
const deleteBatches = new WeakMap<DesktopWindowState, DeleteBatch>();
const pendingPinWrites = new WeakMap<object, Set<string>>();
const sidebarOrders = new WeakMap<DesktopWindowState, () => readonly Session[]>();

/** Sessions removed optimistically while their delete is pending or done; a refresh must not revive them. */
export const desktopPendingDeletedSessionIds = () => pendingDeletes()();

export function collectDesktopSessionDescendants(sessions: readonly Session[], rootId: string): Session[] {
  const result: Session[] = [];
  const seen = new Set([rootId]);
  const visit = (parentId: string) => {
    for (const session of sessions) {
      if (session.parentID !== parentId || seen.has(session.id)) continue;
      seen.add(session.id);
      result.push(session);
      visit(session.id);
    }
  };
  visit(rootId);
  return result;
}

function captureScope(lane: MutationLane): MutationScope {
  const window = useDesktopWindowState();
  const host = useHostRuntime();
  return { lane, window, run: work => runWithHostRuntime(host, () => runWithDesktopWindowState(window, work)) };
}

function hideSessions(ids: readonly string[], hidden: boolean) {
  const pendingDeletedIds = pendingDeletes();
  const next = new Set(pendingDeletedIds());
  for (const id of ids) {
    if (hidden) next.add(id);
    else next.delete(id);
  }
  pendingDeletedIds.set(next);
}

function patchSessions(patches: ReadonlyMap<string, Partial<Session>>) {
  app.sessions.set(app.sessions().map(session => {
    const patch = patches.get(session.id);
    return patch ? { ...session, ...patch } : session;
  }));
}

function reinsertSessions(rows: readonly Session[]) {
  const present = new Set(app.sessions().map(session => session.id));
  const missing = rows.filter(row => !present.has(row.id));
  if (missing.length > 0) app.sessions.set([...app.sessions(), ...missing]);
}

function removeSessions(ids: ReadonlySet<string>) {
  app.sessions.set(app.sessions().filter(session => !ids.has(session.id)));
}

function activeLocalSessionId(): string | null {
  const chat = desktopState.activeChat();
  return chat?.kind === 'session' && !chat.remote ? chat.id : null;
}

/** The sidebar publishes its full top-to-bottom row order so archiving can advance past the 9 shortcut slots. */
export function provideDesktopSidebarSessionOrder(read: () => readonly Session[]): void {
  sidebarOrders.set(useDesktopWindowState(), read);
}

/** Moves off an archived active session to the row below it, else the row above. */
export function openDesktopSessionAfterArchive(removedIds: ReadonlySet<string>): void {
  const activeId = activeLocalSessionId();
  if (!activeId || !removedIds.has(activeId)) return;
  const order = sidebarOrders.get(useDesktopWindowState())?.() ?? [];
  const index = order.findIndex(row => row.id === activeId);
  const stays = (row: Session) => !removedIds.has(row.id);
  const next = order.slice(index + 1).find(stays) ?? order.slice(0, Math.max(index, 0)).reverse().find(stays);
  if (next) desktopOpenSession(next);
  else desktopOpenNewSession();
}

const refreshQuietly = () => { void refresh()?.catch(() => {}); };

const writeArchive = (lane: MutationLane, row: Session, archivedAt: number) =>
  lane.request(`/api/yuri/sessions/${encodeURIComponent(row.id)}/archive`, 'PUT', { directory: row.directory, archivedAt });

const writeSettle = (lane: MutationLane, id: string, settled: boolean) =>
  lane.request(`/api/yuri/session-index/session/${encodeURIComponent(id)}/settle`, settled ? 'POST' : 'DELETE');

function showArchiveUndoToast(batch: ArchiveBatch, failedCount: number) {
  const count = batch.rows.length;
  const archived = count === 1
    ? t('sessions.sidebar.session.archive.success')
    : t('sessions.sidebar.bulkActions.archivedPlural', { count });
  const failed = failedCount === 0
    ? ''
    : failedCount === 1
      ? t('sessions.sidebar.bulkActions.failedArchiveSingle', { count: failedCount })
      : t('sessions.sidebar.bulkActions.failedArchivePlural', { count: failedCount });
  desktopShowToast(failed ? `${archived} · ${failed}` : archived, failed ? 'error' : 'success', {
    durationMs: DESKTOP_SESSION_UNDO_MS,
    countdown: true,
    action: { label: t('sessions.sidebar.undo'), onPress: () => { void undoArchive(batch); } },
    secondaryAction: {
      label: t('settings.yuri.archivedSessions.actions.view'),
      onPress: () => batch.run(() => desktopOpenSettings({ page: 'archived-sessions' })),
    },
  });
}

/**
 * Archives optimistically, then offers undo. `settle` also moves the first row to the task shelf,
 * as the Electron archive shortcut does; failure and undo restore it.
 */
export async function archiveDesktopSessions(
  lane: MutationLane,
  sessions: readonly Session[],
  options?: { settle?: boolean },
): Promise<void> {
  const rows = sessions.filter(row => !row.archivedAt);
  if (rows.length === 0 || !lane.current()) return;
  const scope = captureScope(lane);
  const settleId = options?.settle && sessionIndexSupportsTaskSettle() && !rows[0].settledAt ? rows[0].id : null;
  const archivedAt = Date.now();
  const archivedPatch = (row: Session): Partial<Session> =>
    ({ archivedAt, ...(row.id === settleId ? { settledAt: archivedAt } : {}) });
  // Switch before patching: the order still contains the rows that are about to leave.
  openDesktopSessionAfterArchive(new Set(rows.map(row => row.id)));
  patchSessions(new Map(rows.map(row => [row.id, archivedPatch(row)])));

  const settle = settleId
    ? writeSettle(lane, settleId, true).then(() => true, () => false)
    : Promise.resolve(false);
  const results = await Promise.allSettled(rows.map(row => writeArchive(lane, row, archivedAt)));
  const settled = await settle;
  if (!lane.current()) return;

  scope.run(() => {
    const done = rows.filter((_, index) => results[index].status === 'fulfilled');
    const failed = rows.filter((_, index) => results[index].status === 'rejected');
    patchSessions(new Map([
      ...done.map(row => [row.id, archivedPatch(row)] as const),
      ...failed.map(row => [row.id, { archivedAt: row.archivedAt, settledAt: row.settledAt }] as const),
    ]));
    if (settled && settleId && !done.some(row => row.id === settleId)) {
      void writeSettle(lane, settleId, false).catch(() => {});
    }
    refreshQuietly();
    if (done.length === 0) {
      desktopShowToast(
        failed.length === 1
          ? t('sessions.sidebar.session.archive.error')
          : t('sessions.sidebar.bulkActions.failedArchivePlural', { count: failed.length }),
        'error',
      );
      return;
    }
    // One toast slot: archives inside the same window share one undo.
    const previous = archiveBatches.get(scope.window);
    const merged = previous && previous.lane === lane && previous.deadline > Date.now() ? previous : null;
    const batch: ArchiveBatch = {
      ...scope,
      rows: [...(merged?.rows.filter(row => !done.some(next => next.id === row.id)) ?? []), ...done],
      settledIds: new Set([...(merged?.settledIds ?? []), ...(settled && settleId ? [settleId] : [])]),
      deadline: Date.now() + DESKTOP_SESSION_UNDO_MS,
    };
    archiveBatches.set(scope.window, batch);
    showArchiveUndoToast(batch, failed.length);
  });
}

async function undoArchive(batch: ArchiveBatch): Promise<void> {
  if (archiveBatches.get(batch.window) !== batch) return;
  archiveBatches.delete(batch.window);
  await restoreArchivedDesktopSessions(batch, batch.rows, batch.settledIds);
}

async function restoreArchivedDesktopSessions(
  scope: MutationScope,
  rows: readonly Session[],
  settledIds: ReadonlySet<string>,
): Promise<void> {
  const { lane } = scope;
  const failedMessage = (count: number) => count === 1
    ? t('sessions.sidebar.session.archive.undoFailed')
    : t('sessions.sidebar.bulkActions.archiveUndoFailed', { count });
  // A Host switch or reconnect retires the lease: never write the old undo into the new one.
  if (!lane.current()) {
    scope.run(() => desktopShowToast(failedMessage(rows.length), 'error'));
    return;
  }
  const restored = (row: Session): Session => ({
    ...row,
    archivedAt: undefined,
    ...(settledIds.has(row.id) ? { settledAt: undefined } : {}),
  });
  scope.run(() => {
    reinsertSessions(rows.map(restored));
    patchSessions(new Map(rows.map(row => [row.id, {
      archivedAt: undefined,
      ...(settledIds.has(row.id) ? { settledAt: undefined } : {}),
    }])));
  });
  const results = await Promise.allSettled(rows.map(async row => {
    await writeArchive(lane, row, 0);
    if (settledIds.has(row.id)) await writeSettle(lane, row.id, false);
  }));
  if (!lane.current()) return;
  scope.run(() => {
    const failed = rows.filter((_, index) => results[index].status === 'rejected');
    if (failed.length > 0) {
      patchSessions(new Map(failed.map(row => [row.id, { archivedAt: row.archivedAt || Date.now() }])));
      desktopShowToast(failedMessage(failed.length), 'error');
    }
    refreshQuietly();
  });
}

/** Restores one archived session from the task shelf (no toast of its own unless it fails). */
export async function unarchiveDesktopSession(lane: MutationLane, session: Session): Promise<void> {
  if (!lane.current()) return;
  await restoreArchivedDesktopSessions(captureScope(lane), [session], new Set());
}

function restoreDeleted(batch: DeleteBatch, rows: readonly Session[]) {
  hideSessions(rows.map(row => row.id), false);
  if (!batch.lane.current()) return;
  reinsertSessions(rows);
  if (batch.activeRow && rows.some(row => row.id === batch.activeRow?.id)) desktopOpenSession(batch.activeRow);
}

function undoDelete(batch: DeleteBatch) {
  if (batch.timer === undefined) return;
  clearTimeout(batch.timer);
  batch.timer = undefined;
  if (deleteBatches.get(batch.window) === batch) deleteBatches.delete(batch.window);
  batch.run(() => restoreDeleted(batch, batch.rows));
}

async function commitDelete(batch: DeleteBatch): Promise<void> {
  batch.timer = undefined;
  if (deleteBatches.get(batch.window) === batch) deleteBatches.delete(batch.window);
  const deleted = new Set<string>();
  const failed: Session[] = [];
  for (const row of batch.rows) {
    if (!batch.lane.current()) break;
    try {
      await batch.lane.request(`/api/session/${encodeURIComponent(row.id)}?${query(row.directory)}`, 'DELETE');
      deleted.add(row.id);
    } catch (error) {
      // The server cascades to child sessions, so a child may already be gone.
      if ((error as { status?: number } | null)?.status === 404) deleted.add(row.id);
      else failed.push(row);
    }
  }
  // Rows never sent because the Host lease retired become visible again.
  const unresolved = batch.rows.filter(row => !deleted.has(row.id));
  batch.run(() => {
    if (batch.lane.current()) {
      removeSessions(deleted);
      restoreDeleted(batch, failed);
      refreshQuietly();
    } else {
      hideSessions(unresolved.map(row => row.id), false);
    }
    if (unresolved.length > 0) desktopShowToast(t('sessions.sidebar.session.delete.error'), 'error');
  });
}

/** Hides the sessions now and deletes them on the Host once the undo window closes. */
export function deleteDesktopSessionsWithUndo(lane: MutationLane, sessions: readonly Session[]): void {
  const hidden = desktopPendingDeletedSessionIds();
  const rows = sessions.filter(row => !hidden.has(row.id));
  if (rows.length === 0 || !lane.current()) return;
  const scope = captureScope(lane);
  const activeId = activeLocalSessionId();
  const activeRow = rows.find(row => row.id === activeId) ?? null;

  const previous = deleteBatches.get(scope.window);
  const merged = previous && previous.lane === lane && previous.timer !== undefined ? previous : null;
  const batch: DeleteBatch = merged ?? { ...scope, rows: [], activeRow: null, timer: undefined };
  if (batch.timer !== undefined) clearTimeout(batch.timer);
  batch.rows = [...batch.rows, ...rows];
  batch.activeRow = activeRow ?? batch.activeRow;
  batch.timer = setTimeout(() => { void commitDelete(batch); }, DESKTOP_SESSION_UNDO_MS);
  deleteBatches.set(scope.window, batch);

  const ids = rows.map(row => row.id);
  hideSessions(ids, true);
  removeSessions(new Set(ids));
  if (activeRow) desktopOpenNewSession();

  const count = batch.rows.length;
  desktopShowToast(
    count === 1 ? t('sessions.sidebar.session.delete.success') : t('sessions.sidebar.bulkActions.deletedPlural', { count }),
    'success',
    {
      durationMs: DESKTOP_SESSION_UNDO_MS,
      countdown: true,
      action: { label: t('sessions.sidebar.undo'), onPress: () => undoDelete(batch) },
    },
  );
}

function applySessionIndexPin(sessionId: string, pinned: boolean) {
  const prev = untracked(sessionIndexPins);
  const next = pinned
    ? [sessionId, ...prev.filter(item => item !== sessionId)]
    : prev.filter(item => item !== sessionId);
  if (next.length !== prev.length || next.some((item, index) => prev[index] !== item)) {
    sessionIndexPins.set(next);
  }
}

/**
 * Toggles a local session's server-persisted pin state (`POST`/`DELETE /api/yuri/session-index/session/:id/pin`)
 * with optimistic `sessionIndexPins` projection (shared across same-Host windows), 404 idempotent unpin handling,
 * rollback on error, and authoritative refresh for cross-device sync.
 */
export async function toggleDesktopSessionPinned(
  lane: MutationLane,
  sessionId: string,
  currentlyPinned?: boolean,
): Promise<void> {
  const id = sessionId.trim();
  if (!id || !lane.current()) return;
  const host = useHostRuntime();
  const scope = captureScope(lane);
  const guardKey: object = host ?? scope.window;
  let inFlight = pendingPinWrites.get(guardKey);
  if (!inFlight) {
    inFlight = new Set<string>();
    pendingPinWrites.set(guardKey, inFlight);
  }
  if (inFlight.has(id)) return;
  inFlight.add(id);

  let wasPinned = false;
  let nextPinned = true;
  scope.run(() => {
    wasPinned = currentlyPinned ?? untracked(sessionIndexPins).includes(id);
    nextPinned = !wasPinned;
    applySessionIndexPin(id, nextPinned);
  });

  try {
    await lane.request(
      `/api/yuri/session-index/session/${encodeURIComponent(id)}/pin`,
      nextPinned ? 'POST' : 'DELETE',
    );
    if (!lane.current()) return;
    scope.run(refreshQuietly);
  } catch (error) {
    if (!lane.current()) return;
    const status = (error as { status?: number } | null)?.status;
    if (!nextPinned && status === 404) {
      // Another client already unpinned this session; keep unpinned state and reconcile from Host.
      scope.run(refreshQuietly);
      return;
    }
    scope.run(() => {
      applySessionIndexPin(id, wasPinned);
      desktopShowToast(
        t(nextPinned ? 'sessions.sidebar.session.pin.error' : 'sessions.sidebar.session.unpin.error'),
        'error',
      );
    });
  } finally {
    inFlight.delete(id);
  }
}
