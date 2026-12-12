import { unique } from 'radashi';
import { cleanup, signal } from 'nsh';
import { t } from './i18n';
import { errMsg, record, text, type ChatTarget, type Row } from './model';
import { app } from './state';
import { createInfiniteQuery, createKeySet, createMutation, createQuery, createQueryClient, createScopeLane, type ScopeLane, type ScopeLaneController } from './kit';

/** `projectId === ''` identifies a global (project-less) script task. */
export type TaskIdentity = { projectId: string; taskId: string };
export type ScriptCaller = { kind: 'user' } | { kind: 'assistant'; assistantID: string } | { kind: 'session'; sessionID: string };
export type ScriptTraceEntry = {
  seq: number; line: number; name: string; args: string; ok: boolean; result?: string;
  error?: { code: string; message: string }; startedAt: number; durationMs: number;
};
export type ScheduledRunStatus = 'running' | 'success' | 'error' | 'skipped' | 'cancelled';
/** Wire DTO from the Host scheduled-task run store; the script fields exist only for script runs (`trace`/`logs`/`sourceSnapshot` only in detail reads). */
export type ScheduledTaskRun = {
  id: string; projectId: string; taskId: string; taskName: string; trigger: 'scheduled' | 'manual' | 'event' | 'adhoc'; status: ScheduledRunStatus;
  sessionId: string | null; directory: string | null; error: string | null; startedAt: number; finishedAt: number | null; durationMs: number | null;
  caller?: ScriptCaller | null; skipReason?: string | null; result?: unknown; errorCode?: string | null; errorLine?: number | null;
  trace?: ScriptTraceEntry[]; logs?: string; sourceSnapshot?: string | null;
  triggerId?: string | null; assistantId?: string | null; event?: Record<string, unknown> | null;
};
export const isScriptRun = (run: Pick<ScheduledTaskRun, 'caller' | 'skipReason' | 'sourceSnapshot'>) => run.caller !== undefined || run.skipReason !== undefined || typeof run.sourceSnapshot === 'string';

let catalogRevision = 0;
const catalogSuspends = new Set<() => void>();
const catalogFlights = new Map<string, Promise<unknown>>();
function readCatalog(lane: ScopeLane, key: string) {
  const existing = catalogFlights.get(key);
  if (existing) return existing;
  const flight = lane.request('/api/yuri/scheduled-tasks');
  catalogFlights.set(key, flight);
  const clear = () => { if (catalogFlights.get(key) === flight) catalogFlights.delete(key); };
  void flight.then(clear, clear);
  return flight;
}
/** Call after any confirmed editor write, before refreshing the shared task catalog. */
export function noteScheduledCatalogWrite() { catalogRevision++; catalogSuspends.forEach(fn => fn()); }

export const taskIdentity = (item: Row): TaskIdentity => ({ projectId: text(item.projectId), taskId: text(record(item.task).id) });
/** Project tasks live under their project; global script tasks (`projectId === ''`) only under the Yuri task routes. */
export const taskPaths = ({ projectId, taskId }: TaskIdentity) => {
  const collection = projectId ? `/api/projects/${encodeURIComponent(projectId)}/scheduled-tasks` : '/api/yuri/scheduled-tasks';
  const entry = `${collection}/${encodeURIComponent(taskId)}`, scope = projectId ? '' : '?projectId=';
  return { collection, one: `${entry}${scope}`, run: `${entry}/run${scope}` };
};
export const isScriptTask = (item: Row) => record(record(item.task).execution).kind === 'script';
/** Finds a task by `{ projectId, taskId }` where `projectId` may be `''` (global); undefined while the catalog has not delivered it. */
export const findScheduledTask = (identity: TaskIdentity) => app.tasks().find(i => text(i.projectId) === identity.projectId && text(record(i.task).id) === identity.taskId);
/** Cold-cache lookup of one task by identity (`projectId === ''` reads the global task); undefined unless the Host returns exactly that task. */
export async function fetchScheduledTask(request: (path: string) => Promise<unknown>, identity: TaskIdentity): Promise<Row | undefined> {
  const response = record(await request(taskPaths(identity).one)), task = record(response.task);
  return response.projectId === identity.projectId && task.id === identity.taskId ? { projectId: identity.projectId, task } : undefined;
}
export const taskKey = (item: Row) => JSON.stringify([item.projectId, record(item.task).id]);
export const sortScheduledTasks = (items: Row[]) => [...items].sort((l, r) => { const a = record(l.task), b = record(r.task); return a.enabled !== b.enabled ? (a.enabled ? -1 : 1) : text(a.name).localeCompare(text(b.name)); });

const weekdayKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export function scheduleSummary(task: Row, timezone = false, strict = false) {
  const s = record(task.schedule), kind = text(s.kind), zone = timezone && text(s.timezone), suf = zone ? 'WithTimezone' : '';
  const raw = Array.isArray(s.times) ? s.times : [s.time];
  const times = strict ? raw.filter((v): v is string => typeof v === 'string').join(', ')
    : unique(raw.filter((v): v is string => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v))).sort().join(', ') || '--:--';
  const key = (k: string) => `sessions.scheduledTasks.dialog.schedule.${k}${suf}` as Parameters<typeof t>[0];
  if (kind === 'daily') return t(key('daily'), { time: times, timezone: zone || '' });
  if (kind === 'weekly') {
    const days = (Array.isArray(s.weekdays) ? s.weekdays : []).filter((d): d is number => !strict || (typeof d === 'number' && d >= 0 && d < 7 && Number.isInteger(d)))
      .map(d => t(`sessions.scheduledTasks.dialog.schedule.weekdayShort.${typeof d === 'number' && weekdayKeys[d] ? weekdayKeys[d] : 'unknown'}`)).join(', ');
    return t(key('weekly'), { time: times, days, timezone: zone || '' });
  }
  if (kind === 'once') return t(key('once'), { date: text(s.date) || (strict ? '' : t('sessions.scheduledTasks.dialog.schedule.unknownDate')), time: text(s.time) || (strict ? '' : '--:--'), timezone: zone || '' });
  return kind === 'cron' || !strict ? t(key('cron'), { cron: text(s.cron), timezone: zone || '' }) : t('assistants.contact.card.schedule.timeUnavailable');
}

export const scheduledStatusLabel = (status: unknown) =>
  t(status === 'success' ? 'sessions.scheduledTasks.dialog.status.success' : status === 'error' ? 'sessions.scheduledTasks.dialog.status.error' : status === 'running' ? 'sessions.scheduledTasks.dialog.status.running' : status === 'skipped' ? 'sessions.scheduledTasks.script.status.skipped' : status === 'cancelled' ? 'sessions.scheduledTasks.script.status.cancelled' : 'sessions.scheduledTasks.dialog.status.idle');

const validTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 8.64e15;
const failedResponse = (v: Row) => v.ok === false || v.failed === true || v.partial === true;
/** Global task runs carry `projectId: ''` and ad-hoc script runs `taskId: ''`; only the run id is mandatory. */
export const isRun = (value: unknown): value is ScheduledTaskRun => {
  const r = record(value);
  return !!text(r.id) && typeof r.projectId === 'string' && typeof r.taskId === 'string' && typeof r.taskName === 'string'
    && ['scheduled', 'manual', 'event', 'adhoc'].includes(text(r.trigger)) && ['running', 'success', 'error', 'skipped', 'cancelled'].includes(text(r.status))
    && ['sessionId', 'directory', 'error'].every(k => r[k] === null || typeof r[k] === 'string')
    && validTime(r.startedAt) && (r.finishedAt === null || validTime(r.finishedAt))
    && (r.durationMs === null || typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) && r.durationMs >= 0);
};

function createSuspendableLane(active: () => boolean) {
  let alive = true, gen = 0;
  const base = createScopeLane({ active: () => alive && active() }), retireFns = new Set<(prev: ScopeLane | null) => void>();
  const wrap = (l: ScopeLane | null): ScopeLane | null => {
    if (!l) return null;
    const cap = gen, current = () => cap === gen && l.current();
    return Object.freeze({ ...l, current, request: async (p, m, b) => { if (!current()) throw new Error('page_operation_stale'); const r = await l.request(p, m, b); if (!current()) throw new Error('page_operation_stale'); return r; } });
  };
  const notify = (prev: ScopeLane | null) => { gen++; retireFns.forEach(fn => fn(prev)); };
  const unsub = base.onRetire(notify), suspend = () => notify(null), dispose = () => { alive = false; suspend(); unsub(); retireFns.clear(); };
  cleanup(dispose);
  return { lane: { ...base, lane: () => wrap(base.lane()), onRetire: (fn: (prev: ScopeLane | null) => void) => { retireFns.add(fn); return () => retireFns.delete(fn); } } as ScopeLaneController, base, suspend, dispose };
}

/** Native history follows the Host DTO and keeps its cursor opaque. */
export function createScheduledHistory(identity?: TaskIdentity, active = () => true) {
  const { lane, suspend, dispose } = createSuspendableLane(active);
  let started = false, failedOlder = false;
  const query = createInfiniteQuery<ScheduledTaskRun, string>({
    lane, dedupeBy: r => r.id,
    key: () => started ? ['scheduled-history', identity?.projectId ?? '', identity?.taskId ?? ''] : null,
    queryFn: async ({ request, cursor: before, previous }): Promise<{ items: readonly ScheduledTaskRun[]; nextCursor: string | null; complete: boolean }> => {
      const params = `limit=20${before ? `&before=${encodeURIComponent(before)}` : ''}${identity ? `&projectId=${encodeURIComponent(identity.projectId)}&taskId=${encodeURIComponent(identity.taskId)}` : ''}`;
      const page = record(await request(`/api/yuri/scheduled-task-runs?${params}`)), pageRuns = page.runs;
      if (failedResponse(page) || !Array.isArray(pageRuns) || !pageRuns.every(isRun) || typeof page.complete !== 'boolean'
        || !(page.nextCursor === null || typeof page.nextCursor === 'string' && page.nextCursor.length > 0)
        || page.complete !== (page.nextCursor === null) || before !== null && page.nextCursor === before
        || identity && pageRuns.some(r => r.projectId !== identity.projectId || r.taskId !== identity.taskId)) throw new Error(t('sessions.scheduledTasks.history.error.description'));
      // A refreshed first page must not discard already loaded older pages. Only
      // retain a suffix when the page overlaps it, so a missing gap is never hidden.
      const seen = new Set<string>(), unique = pageRuns.filter(r => seen.has(r.id) ? false : (seen.add(r.id), true));
      const prev = previous ?? [], last = unique[unique.length - 1], overlap = !before && page.nextCursor !== null && last ? prev.findIndex(r => r.id === last.id) : -1;
      const suffix = overlap >= 0 ? prev.slice(overlap + 1).filter(r => !seen.has(r.id)) : [];
      return suffix.length
        ? { items: [...unique, ...suffix], nextCursor: query.cursor(), complete: query.complete() }
        : { items: unique, nextCursor: typeof page.nextCursor === 'string' ? page.nextCursor : null, complete: page.complete };
    },
  });
  const refresh = async (force = true) => { started = true; failedOlder = false; await query.refetch(force); };
  const loadOlder = async () => { failedOlder = false; if (!(await query.fetchNextPage()) && query.error()) failedOlder = true; };
  return {
    runs: query.items, loading: query.isFetching, loadingMore: query.isFetchingNextPage, error: query.error, complete: query.complete, loaded: query.isReady,
    load: async (older = false) => { if (older) await loadOlder(); else await refresh(true); },
    revalidate: () => refresh(false), invalidate: query.invalidate, suspend: () => { query.invalidate(); suspend(); },
    retry: async () => { if (failedOlder) await loadOlder(); else await refresh(true); }, current: lane.current, dispose,
  };
}

/** Only confirmed task writes update the shared catalog; stale reads cannot undo them. */
export function createScheduledCatalog(active = () => true) {
  const { lane, base, suspend: suspendLane, dispose: disposeLane } = createSuspendableLane(active);
  const client = createQueryClient(), partial = signal<string[]>([]), error = signal(''), actionError = signal(''), pendingKeys = createKeySet<string>();
  let started = false, prefetched: Promise<unknown> | undefined;

  const query = createQuery<boolean>({
    lane, client, key: () => started ? ['scheduled-catalog', catalogRevision] : null,
    queryFn: async ({ request, current }) => {
      const revision = catalogRevision, raw = prefetched; prefetched = undefined;
      const body = record(await (raw ?? request('/api/yuri/scheduled-tasks')));
      if (!current() || revision !== catalogRevision) return false;
      if (failedResponse(body) || !Array.isArray(body.tasks) || body.tasks.some(v => typeof record(v).projectId !== 'string' || !text(record(record(v).task).id))
        || body.failedProjectIds !== undefined && (!Array.isArray(body.failedProjectIds) || body.failedProjectIds.some(v => typeof v !== 'string'))) throw new Error(t('sessions.scheduledTasks.dialog.toast.loadFailed'));
      const failed = Array.isArray(body.failedProjectIds) ? body.failedProjectIds.filter((v): v is string => typeof v === 'string') : [];
      const completeRows = body.tasks.map(record).filter(i => !failed.includes(text(i.projectId)));
      if (new Set(completeRows.map(taskKey)).size !== completeRows.length) throw new Error(t('sessions.scheduledTasks.dialog.toast.loadFailed'));
      app.tasks.set([...completeRows, ...app.tasks().filter(i => failed.includes(text(i.projectId)))]);
      partial.set(failed); return failed.length === 0;
    },
  });

  const suspend = () => { query.invalidate(); suspendLane(); };
  catalogSuspends.add(suspend); base.onRetire(() => pendingKeys.clear());
  const dispose = () => { catalogSuspends.delete(suspend); pendingKeys.clear(); disposeLane(); };
  cleanup(dispose);

  const latest = (item: Row) => app.tasks().find(r => taskKey(r) === taskKey(item));
  const mutation = createMutation<{ item: Row; kind: 'toggle' | 'delete' | 'run' }, { notice: string; target?: ChatTarget }>({
    lane: base, client, globalLock: true, lockKey: ({ item }) => text(item.projectId),
    onMutate: ({ item }) => { actionError.set(''); pendingKeys.add(taskKey(item)); },
    onError: (cause, { kind }) => {
      error.set(errMsg(cause));
      actionError.set(t(kind === 'run' ? 'sessions.scheduledTasks.dialog.toast.runFailed' : 'sessions.scheduledTasks.dialog.toast.updateFailed'));
    },
    successNotice: res => res.notice,
    mutationFn: async ({ item, kind }, { request }) => {
      const entry = latest(item);
      if (!entry) throw new Error(t('sessions.scheduledTasks.dialog.empty.noTasks'));
      const task = record(entry.task), id = taskIdentity(entry), key = taskKey(entry);
      if (!id.taskId) return { notice: '' };
      if (kind === 'run' && (task.enabled !== true || record(task.state).lastStatus === 'running')) throw new Error(t('sessions.scheduledTasks.dialog.toast.runFailed'));
      const dir = app.projects().find(p => p.id === id.projectId)?.path, { collection, one, run } = taskPaths(id);
      try {
        const res = record(await request(kind === 'toggle' ? (id.projectId ? collection : one) : kind === 'run' ? run : one, kind === 'toggle' ? 'PATCH' : kind === 'delete' ? 'DELETE' : 'POST', kind === 'toggle' ? { task: { id: id.taskId, enabled: !task.enabled } } : undefined));
        if (failedResponse(res)) throw new Error(text(res.error) || text(res.message) || t('sessions.scheduledTasks.dialog.toast.updateFailed'));
        const tasks = kind === 'run' ? null : (Array.isArray(res.tasks) && !res.tasks.some(i => !text(record(i).id)) ? res.tasks.map(record) : null);
        if (kind !== 'run' && !tasks) throw new Error(t('sessions.scheduledTasks.dialog.toast.loadFailed'));
        if (kind === 'run' && (res.ok !== true || text(record(res.task).id) !== id.taskId)) throw new Error(t('sessions.scheduledTasks.dialog.toast.runFailed'));
        noteScheduledCatalogWrite();
        if (tasks) {
          app.tasks.set([...app.tasks().filter(r => r.projectId !== id.projectId), ...tasks.map(t => ({ projectId: id.projectId, task: t }))]);
          partial.set(partial().filter(p => p !== id.projectId));
        } else app.tasks.set(app.tasks().map(r => taskKey(r) === key ? { ...r, task: record(res.task) } : r));
        const saved = t(kind === 'delete' ? 'sessions.scheduledTasks.dialog.toast.deleted' : kind === 'run' ? 'sessions.scheduledTasks.dialog.toast.started' : 'sessions.scheduledTasks.dialog.toast.saved');
        return {
          notice: res.schedulerSynced === false ? `${saved} · ${t('sessions.scheduledTasks.dialog.title')} · ${t('sessions.scheduledTasks.dialog.status.error')}` : saved,
          target: kind === 'run' && text(res.sessionId) && dir ? { kind: 'session', id: text(res.sessionId), title: text(task.name), directory: dir } : undefined,
        };
      } finally { pendingKeys.delete(key); }
    },
  });

  const runRead = async (force: boolean) => {
    started = true; error.set('');
    const current = lane.lane();
    if (!current?.current()) return;
    if (force || !client.isFresh([lane.identityKey, 'scheduled-catalog', catalogRevision], 10_000)) {
      const lease = base.lane();
      if (!lease?.current()) return;
      prefetched = readCatalog(lease, JSON.stringify([lane.identityKey, lease.generation, catalogRevision]));
    }
    await query.refetch(force);
    if (query.error()) error.set(query.error());
  };
  return {
    loading: query.isFetching, error, actionError, notice: mutation.notice, partial, pending: pendingKeys.values, loaded: query.isReady,
    load: () => runRead(true), revalidate: () => runRead(partial().length > 0), invalidate: query.invalidate, suspend, latest,
    busy: (item: Row) => mutation.isKeyPending(text(item.projectId)),
    mutate: async (item: Row, kind: 'toggle' | 'delete' | 'run'): Promise<ChatTarget | undefined> => (await mutation.mutateAsync({ item, kind }))?.target,
    capture: base.capture, current: base.current, dispose,
  };
}

export const scheduledRunTarget = (run: ScheduledTaskRun): ChatTarget | undefined =>
  run.sessionId && run.directory ? { kind: 'session', id: run.sessionId, title: run.taskName, directory: run.directory } : undefined;
