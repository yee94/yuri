import { record } from './model';

export const LOCAL_SOURCE_INSTANCE = 'local' as const;

export const TASK_KINDS = [
  'client-update',
  'host-update',
  'voice-download',
  'session-index',
  'memory',
  'memory-backfill',
  'swarm-sync',
] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const TASK_STATES = [
  'queued',
  'running',
  'waiting',
  'paused',
  'failed',
  'completed',
  'cancelled',
  'unknown',
] as const;
export type TaskState = (typeof TASK_STATES)[number];

export const TASK_ACTIONS = ['retry', 'pause', 'resume', 'cancel'] as const;
export type TaskAction = (typeof TASK_ACTIONS)[number];

export const TASK_PROGRESS_UNITS = ['percent', 'directories', 'sessions'] as const;
export type TaskProgressUnit = (typeof TASK_PROGRESS_UNITS)[number];

export type TaskProgress = Readonly<{
  completed: number;
  total?: number;
  unit: TaskProgressUnit;
}>;

export type TaskDetail = Readonly<{
  modelID?: string;
  sid?: string;
  sessionTitle?: string;
  retryCount?: number;
  consumer?: 'memory' | 'matter' | 'summary';
  days?: number | 'all';
  syncedScopes?: number;
  totalScopes?: number;
  gaps?: number;
  mirrorReady?: boolean;
  missingSources?: readonly string[];
  pendingDirectories?: number;
  failedDirectories?: number;
}>;

export type Task = Readonly<{
  id: string;
  sourceInstance: string;
  deviceName?: string;
  kind: TaskKind;
  state: TaskState;
  updatedAt: number;
  revision: number;
  actions: readonly TaskAction[];
  progress?: TaskProgress;
  phase?: string;
  detail?: TaskDetail;
}>;

export type TaskCategory = 'all' | 'downloads' | 'memory' | 'sync' | 'index' | 'devices';

export type TaskFilter = Readonly<{
  category?: TaskCategory;
  device?: string;
  query?: string;
}>;

export type TaskSummary = Readonly<{
  total: number;
  unfinished: number;
  active: number;
  failed: number;
  singleMeasuredPercent: number | null;
  visibleInBadge: boolean;
}>;

export type TaskDayGroup = Readonly<{
  key: string;
  kind: 'today' | 'yesterday' | 'date';
  timestamp: number;
  tasks: readonly Task[];
}>;

export type TasksSnapshotResponse = Readonly<{
  tasks: readonly Task[];
  partial: boolean;
  selfInstanceId?: string;
}>;

export type TaskCommandPayload = Readonly<{
  id: string;
  sourceInstance: string;
  revision: number;
  action: TaskAction;
  commandId: string;
}>;

export type TaskCommandResponse = Readonly<{
  accepted: boolean;
}>;

/** Whitelisted machine-readable phase codes; raw errors or untranslated strings are rejected. */
export const KNOWN_TASK_PHASES: ReadonlySet<string> = new Set([
  // Memory & automation DeliveryStage / run states
  'pending',
  'leased',
  'assigned',
  'input_fetched',
  'model_dispatched',
  'computed',
  'submitted',
  'accepted',
  'committed',
  'rejected',
  'cancelled',
  'retry_wait',
  'needs_review',
  // Backfill lifecycle
  'planning',
  'backfilling',
  'paused',
  'stopping',
  // Client / host / voice download & update
  'checking',
  'downloading',
  'verifying',
  'extracting',
  'installing',
  'ready',
  'restarting',
  'downloadFailed',
  'download_failed',
  'checkFailed',
  'check_failed',
  'update_failed',
  'version_expired',
  // Session index
  'scanning',
  'indexing',
  'refreshing',
  'completed',
  // Swarm mirror join & sync
  'preparing',
  'uploading',
  'receiving',
  'merging',
  'verifying_integrity',
  'syncing',
  'waiting_mirror',
  'mirror_ready',
  'offline',
]);

const KIND_SET: ReadonlySet<string> = new Set(TASK_KINDS);
const STATE_SET: ReadonlySet<string> = new Set(TASK_STATES);
const ACTION_SET: ReadonlySet<string> = new Set(TASK_ACTIONS);
const UNIT_SET: ReadonlySet<string> = new Set(TASK_PROGRESS_UNITS);
const KIND_ORDER = new Map<TaskKind, number>(TASK_KINDS.map((k, i) => [k, i]));

const TRANSIENT_DELAY_KINDS: ReadonlySet<TaskKind> = new Set([
  'session-index',
  'swarm-sync',
  'memory',
]);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function cleanBoundedString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || hasControlChar(trimmed)) return undefined;
  return trimmed;
}

function nonNegFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseProgress(raw: unknown): TaskProgress | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const unit = typeof obj.unit === 'string' && UNIT_SET.has(obj.unit) ? (obj.unit as TaskProgressUnit) : undefined;
  const completed = nonNegFinite(obj.completed);
  if (!unit || completed === undefined) return undefined;
  const totalRaw = obj.total;
  const total = typeof totalRaw === 'number' && Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : undefined;
  return total !== undefined ? { completed, total, unit } : { completed, unit };
}

function parseDetail(raw: unknown): TaskDetail | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: {
    modelID?: string;
    sid?: string;
    sessionTitle?: string;
    retryCount?: number;
    consumer?: 'memory' | 'matter' | 'summary';
    days?: number | 'all';
    syncedScopes?: number;
    totalScopes?: number;
    gaps?: number;
    mirrorReady?: boolean;
    missingSources?: readonly string[];
    pendingDirectories?: number;
    failedDirectories?: number;
  } = {};
  let hasField = false;

  const modelID = cleanBoundedString(obj.modelID, 256);
  if (modelID) { out.modelID = modelID; hasField = true; }

  const sid = cleanBoundedString(obj.sid, 512);
  if (sid) { out.sid = sid; hasField = true; }

  const sessionTitle = cleanBoundedString(obj.sessionTitle, 512);
  if (sessionTitle) { out.sessionTitle = sessionTitle; hasField = true; }

  const retryCount = nonNegInt(obj.retryCount);
  if (obj.consumer === 'memory' || obj.consumer === 'matter' || obj.consumer === 'summary') {
    out.consumer = obj.consumer;
    hasField = true;
  }
  if (retryCount !== undefined) { out.retryCount = retryCount; hasField = true; }

  if (obj.days === 'all') {
    out.days = 'all';
    hasField = true;
  } else {
    const days = nonNegInt(obj.days);
    if (days !== undefined) { out.days = days; hasField = true; }
  }

  const syncedScopes = nonNegInt(obj.syncedScopes);
  if (syncedScopes !== undefined) { out.syncedScopes = syncedScopes; hasField = true; }

  const totalScopes = nonNegInt(obj.totalScopes);
  if (totalScopes !== undefined) { out.totalScopes = totalScopes; hasField = true; }

  const gaps = nonNegInt(obj.gaps);
  if (gaps !== undefined) { out.gaps = gaps; hasField = true; }

  if (typeof obj.mirrorReady === 'boolean') {
    out.mirrorReady = obj.mirrorReady;
    hasField = true;
  }

  if (Array.isArray(obj.missingSources)) {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of obj.missingSources) {
      const cleaned = cleanBoundedString(item, 128);
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        list.push(cleaned);
      }
    }
    if (list.length > 0) {
      out.missingSources = list;
      hasField = true;
    }
  }

  const pendingDirectories = nonNegInt(obj.pendingDirectories);
  if (pendingDirectories !== undefined) { out.pendingDirectories = pendingDirectories; hasField = true; }

  const failedDirectories = nonNegInt(obj.failedDirectories);
  if (failedDirectories !== undefined) { out.failedDirectories = failedDirectories; hasField = true; }

  return hasField ? out : undefined;
}

export function taskKey(task: Pick<Task, 'sourceInstance' | 'id'>): string {
  return `${task.sourceInstance}\0${task.id}`;
}

export function isTerminalTaskState(state: TaskState): boolean {
  return state === 'completed' || state === 'cancelled';
}

export function isUnfinishedTaskState(state: TaskState): boolean {
  return !isTerminalTaskState(state);
}

export function parseTask(raw: unknown): Task | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = cleanBoundedString(obj.id, 512);
  const sourceInstance = cleanBoundedString(obj.sourceInstance, 512);
  if (!id || !sourceInstance) return null;
  if (typeof obj.kind !== 'string' || !KIND_SET.has(obj.kind)) return null;
  if (typeof obj.state !== 'string' || !STATE_SET.has(obj.state)) return null;
  const updatedAt = nonNegFinite(obj.updatedAt);
  const revision = nonNegInt(obj.revision);
  if (updatedAt === undefined || revision === undefined) return null;

  const state = obj.state as TaskState;
  const actions: TaskAction[] = [];
  if (state !== 'unknown' && Array.isArray(obj.actions)) {
    const seen = new Set<TaskAction>();
    for (const candidate of obj.actions) {
      if (typeof candidate === 'string' && ACTION_SET.has(candidate)) {
        const action = candidate as TaskAction;
        if (!seen.has(action)) {
          seen.add(action);
          actions.push(action);
        }
      }
    }
  }

  const deviceName = cleanBoundedString(obj.deviceName, 128);
  const progress = parseProgress(obj.progress);
  const phase = typeof obj.phase === 'string' && KNOWN_TASK_PHASES.has(obj.phase) ? obj.phase : undefined;
  const detail = parseDetail(obj.detail);

  return {
    id,
    sourceInstance,
    ...(deviceName ? { deviceName } : {}),
    kind: obj.kind as TaskKind,
    state,
    updatedAt,
    revision,
    actions,
    ...(progress ? { progress } : {}),
    ...(phase ? { phase } : {}),
    ...(detail ? { detail } : {}),
  };
}

export function parseTasksResponse(raw: unknown): TasksSnapshotResponse | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = record(raw);
  if (!Array.isArray(obj.tasks)) return null;
  const tasks: Task[] = [];
  for (const item of obj.tasks) {
    const parsed = parseTask(item);
    if (parsed) tasks.push(parsed);
  }
  const selfInstanceId = cleanBoundedString(obj.selfInstanceId, 512);
  return {
    tasks,
    partial: obj.partial === true,
    ...(selfInstanceId ? { selfInstanceId } : {}),
  };
}

export function parseTaskCommandResponse(raw: unknown): TaskCommandResponse | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = record(raw);
  if (typeof obj.accepted !== 'boolean') return null;
  return { accepted: obj.accepted };
}

/**
 * Strips sensitive fields (session titles, SIDs, paths, device names) before pushing local tasks
 * to Gateway `POST /api/yuri/swarm/tasks/local`. Rejects any non-local task.
 */
export function sanitizeLocalTaskForGateway(task: Task): Task | null {
  if (task.sourceInstance !== LOCAL_SOURCE_INSTANCE) return null;
  if (task.kind !== 'client-update' && task.kind !== 'voice-download') return null;
  const parsed = parseTask(task);
  if (!parsed || parsed.sourceInstance !== LOCAL_SOURCE_INSTANCE || parsed.state === 'unknown') return null;

  let detail: TaskDetail | undefined;
  if (parsed.detail) {
    const safe: {
      modelID?: string;
      retryCount?: number;
      days?: number | 'all';
      syncedScopes?: number;
      totalScopes?: number;
      gaps?: number;
      mirrorReady?: boolean;
      pendingDirectories?: number;
      failedDirectories?: number;
    } = {};
    let hasSafe = false;
    if (
      parsed.detail.modelID &&
      parsed.detail.modelID.length <= 128 &&
      !parsed.detail.modelID.includes('/') &&
      !parsed.detail.modelID.includes('\\')
    ) {
      safe.modelID = parsed.detail.modelID;
      hasSafe = true;
    }
    if (parsed.detail.retryCount !== undefined) { safe.retryCount = parsed.detail.retryCount; hasSafe = true; }
    if (parsed.detail.days !== undefined) { safe.days = parsed.detail.days; hasSafe = true; }
    if (parsed.detail.syncedScopes !== undefined) { safe.syncedScopes = parsed.detail.syncedScopes; hasSafe = true; }
    if (parsed.detail.totalScopes !== undefined) { safe.totalScopes = parsed.detail.totalScopes; hasSafe = true; }
    if (parsed.detail.gaps !== undefined) { safe.gaps = parsed.detail.gaps; hasSafe = true; }
    if (parsed.detail.mirrorReady !== undefined) { safe.mirrorReady = parsed.detail.mirrorReady; hasSafe = true; }
    if (parsed.detail.pendingDirectories !== undefined) { safe.pendingDirectories = parsed.detail.pendingDirectories; hasSafe = true; }
    if (parsed.detail.failedDirectories !== undefined) { safe.failedDirectories = parsed.detail.failedDirectories; hasSafe = true; }
    if (hasSafe) detail = safe;
  }

  return {
    id: parsed.id,
    sourceInstance: LOCAL_SOURCE_INSTANCE,
    kind: parsed.kind,
    state: parsed.state,
    updatedAt: parsed.updatedAt,
    revision: parsed.revision,
    actions: parsed.actions,
    ...(parsed.progress ? { progress: parsed.progress } : {}),
    ...(parsed.phase ? { phase: parsed.phase } : {}),
    ...(detail ? { detail } : {}),
  };
}

export function sanitizeLocalTasksForGateway(tasks: readonly Task[]): Task[] {
  const byId = new Map<string, Task>();
  for (const item of tasks) {
    const clean = sanitizeLocalTaskForGateway(item);
    if (!clean) continue;
    const prev = byId.get(clean.id);
    if (!prev || clean.revision > prev.revision || (clean.revision === prev.revision && clean.updatedAt >= prev.updatedAt)) {
      byId.set(clean.id, clean);
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Deterministic semantic signature used to skip redundant `POST /local` pushes. */
export function localTasksPayloadSignature(tasks: readonly Task[]): string {
  const normalized = sanitizeLocalTasksForGateway(tasks).map(t => ({
    id: t.id,
    kind: t.kind,
    state: t.state,
    revision: t.revision,
    actions: t.actions,
    progress: t.progress ?? null,
    phase: t.phase ?? null,
    detail: t.detail ?? null,
  }));
  return JSON.stringify(normalized);
}

export function reconcileTaskRevision(prev: Task | undefined, incoming: Task): Task {
  if (!prev) return incoming;
  if (prev === incoming) return prev;
  if (incoming.state === 'unknown') return incoming;
  if (incoming.revision < prev.revision) return prev;
  if (incoming.revision === prev.revision && isTerminalTaskState(prev.state) && !isTerminalTaskState(incoming.state)) {
    return prev;
  }
  if (prev.revision === incoming.revision && prev.updatedAt === incoming.updatedAt && prev.kind === incoming.kind &&
    prev.state === incoming.state && prev.phase === incoming.phase && prev.deviceName === incoming.deviceName &&
    prev.progress?.completed === incoming.progress?.completed && prev.progress?.total === incoming.progress?.total &&
    prev.progress?.unit === incoming.progress?.unit && prev.actions.length === incoming.actions.length &&
    prev.actions.every((value, index) => incoming.actions[index] === value) &&
    (prev.detail === incoming.detail || JSON.stringify(prev.detail) === JSON.stringify(incoming.detail))) return prev;
  return incoming;
}

export function markRemoteTasksOffline(tasks: readonly Task[]): Task[] {
  return tasks.map(task => {
    if (task.sourceInstance === LOCAL_SOURCE_INSTANCE && task.kind !== 'host-update' && task.kind !== 'session-index') return task;
    if (isTerminalTaskState(task.state) || task.state === 'failed') {
      return task.actions.length === 0 ? task : { ...task, actions: [] };
    }
    return {
      ...task,
      state: 'unknown',
      actions: [],
    };
  });
}

export function mergeTaskSnapshots(input: {
  localTasks: readonly Task[];
  remoteTasks: readonly Task[];
  selfInstanceId?: string | null;
  localDeviceName?: string;
  previousByKey?: ReadonlyMap<string, Task>;
}): Task[] {
  const { localTasks, remoteTasks, selfInstanceId, localDeviceName, previousByKey } = input;
  const result = new Map<string, Task>();
  const localIds = new Set<string>();
  const localKindIdKeys = new Set<string>();
  const echoDeviceNameByLocalId = new Map<string, string>();

  for (const item of localTasks) {
    const parsed = parseTask({ ...item, sourceInstance: LOCAL_SOURCE_INSTANCE });
    if (!parsed) continue;
    localIds.add(parsed.id);
    localKindIdKeys.add(`${parsed.kind}\0${parsed.id}`);
  }

  // First scan remote tasks to detect GW echoes of our local tasks (and harvest verified device name).
  const keptRemote: Task[] = [];
  const gatewayOwned = new Set<string>();
  for (const item of remoteTasks) {
    // Remote responses have already crossed parseTasksResponse. Keep unchanged row references.
    const parsed = item;
    const isLocalSourceEcho = parsed.sourceInstance === LOCAL_SOURCE_INSTANCE && localIds.has(parsed.id);
    const isSelfInstanceEcho =
      Boolean(selfInstanceId) &&
      parsed.sourceInstance === selfInstanceId &&
      localKindIdKeys.has(`${parsed.kind}\0${parsed.id}`);
    if (isLocalSourceEcho || isSelfInstanceEcho) {
      if (parsed.kind === 'host-update' || parsed.kind === 'session-index') {
        gatewayOwned.add(parsed.id);
        keptRemote.push(parsed);
        continue;
      }
      if (parsed.deviceName && !echoDeviceNameByLocalId.has(parsed.id)) {
        echoDeviceNameByLocalId.set(parsed.id, parsed.deviceName);
      }
      continue;
    }
    keptRemote.push(parsed);
  }

  for (const item of localTasks) {
    if (gatewayOwned.has(item.id)) continue;
    const parsed = parseTask({ ...item, sourceInstance: LOCAL_SOURCE_INSTANCE });
    if (!parsed) continue;
    const resolvedDeviceName = parsed.deviceName || localDeviceName || echoDeviceNameByLocalId.get(parsed.id);
    const candidate: Task = resolvedDeviceName && resolvedDeviceName !== parsed.deviceName
      ? { ...parsed, deviceName: resolvedDeviceName }
      : parsed;
    const key = taskKey(candidate);
    const prev = result.get(key) ?? previousByKey?.get(key);
    result.set(key, reconcileTaskRevision(prev, candidate));
  }

  for (const item of keptRemote) {
    const key = taskKey(item);
    const prev = result.get(key) ?? previousByKey?.get(key);
    result.set(key, reconcileTaskRevision(prev, item));
  }

  return [...result.values()];
}

export function taskCategory(kind: TaskKind): Exclude<TaskCategory, 'all'> {
  if (kind === 'client-update' || kind === 'voice-download') return 'downloads';
  if (kind === 'memory' || kind === 'memory-backfill') return 'memory';
  if (kind === 'swarm-sync') return 'sync';
  if (kind === 'session-index') return 'index';
  return 'devices';
}

export function taskPriorityGroup(state: TaskState): 0 | 1 | 2 | 3 {
  if (state === 'failed') return 0;
  if (state === 'running') return 1;
  if (state === 'waiting' || state === 'paused' || state === 'queued' || state === 'unknown') return 2;
  return 3;
}

export function sortTasks(tasks: readonly Task[], stableOrder?: ReadonlyMap<string, number>): Task[] {
  return [...tasks].sort((a, b) => {
    const ga = taskPriorityGroup(a.state);
    const gb = taskPriorityGroup(b.state);
    if (ga !== gb) return ga - gb;
    if (ga === 3) {
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      return a.sourceInstance.localeCompare(b.sourceInstance) || a.id.localeCompare(b.id);
    }
    if (stableOrder) {
      const oa = stableOrder.get(taskKey(a));
      const ob = stableOrder.get(taskKey(b));
      if (oa !== undefined && ob !== undefined && oa !== ob) return oa - ob;
      if (oa !== undefined && ob === undefined) return -1;
      if (oa === undefined && ob !== undefined) return 1;
    }
    const ka = KIND_ORDER.get(a.kind) ?? 99;
    const kb = KIND_ORDER.get(b.kind) ?? 99;
    if (ka !== kb) return ka - kb;
    return a.sourceInstance.localeCompare(b.sourceInstance) || a.id.localeCompare(b.id);
  });
}

export function selectQuickTasks(
  tasks: readonly Task[],
  limit = 3,
  stableOrder?: ReadonlyMap<string, number>,
): Task[] {
  return sortTasks(tasks, stableOrder).slice(0, Math.max(0, Math.floor(limit)));
}

export function filterTasks(tasks: readonly Task[], filter: TaskFilter): Task[] {
  const category = filter.category && filter.category !== 'all' ? filter.category : null;
  const device = filter.device?.trim() || null;
  const query = filter.query?.trim().toLowerCase() || '';

  return tasks.filter(task => {
    if (category && taskCategory(task.kind) !== category) return false;
    if (device) {
      const label = task.deviceName || task.sourceInstance;
      if (task.sourceInstance !== device && label !== device) return false;
    }
    if (query) {
      const haystack = [
        task.id,
        task.kind,
        task.sourceInstance,
        task.deviceName ?? '',
        task.phase ?? '',
        task.detail?.modelID ?? '',
        task.detail?.sessionTitle ?? '',
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

export function listTaskDevices(tasks: readonly Task[]): Array<{ key: string; label: string }> {
  const seen = new Map<string, string>();
  for (const task of tasks) {
    const label = task.deviceName || task.sourceInstance;
    if (!seen.has(label)) {
      seen.set(label, task.sourceInstance);
    }
  }
  return [...seen.entries()].map(([label, key]) => ({ key, label }));
}

function measuredPercentForTask(task: Task): number | null {
  const p = task.progress;
  if (!p || p.total === undefined || !Number.isFinite(p.total) || p.total <= 0) return null;
  const ratio = p.unit === 'percent' && p.total === 100 ? p.completed : (p.completed / p.total) * 100;
  if (!Number.isFinite(ratio)) return null;
  return Math.max(0, Math.min(100, Math.round(ratio)));
}

export function summarizeTasks(tasks: readonly Task[]): TaskSummary {
  let unfinished = 0;
  let active = 0;
  let failed = 0;
  let soleUnfinished: Task | null = null;

  for (const task of tasks) {
    if (isTerminalTaskState(task.state)) continue;
    unfinished++;
    if (unfinished === 1) soleUnfinished = task;
    else soleUnfinished = null;
    if (task.state === 'failed') failed++;
    if (task.state === 'running' || task.state === 'queued' || task.state === 'waiting' || task.state === 'paused') {
      active++;
    }
  }

  const singleMeasuredPercent =
    unfinished === 1 && soleUnfinished && soleUnfinished.state === 'running'
      ? measuredPercentForTask(soleUnfinished)
      : null;

  return {
    total: tasks.length,
    unfinished,
    active,
    failed,
    singleMeasuredPercent,
    visibleInBadge: unfinished > 0,
  };
}

function startOfLocalDay(ts: number): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function formatDayKey(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function groupTasksByDay(tasks: readonly Task[], now = Date.now()): TaskDayGroup[] {
  const todayStart = startOfLocalDay(now);
  const yesterdayStart = startOfLocalDay(todayStart - 43_200_000);
  const buckets = new Map<string, { kind: 'today' | 'yesterday' | 'date'; timestamp: number; tasks: Task[] }>();

  for (const task of tasks) {
    const dayStart = startOfLocalDay(task.updatedAt);
    const kind: 'today' | 'yesterday' | 'date' =
      dayStart >= todayStart ? 'today' : dayStart === yesterdayStart ? 'yesterday' : 'date';
    const key = kind === 'today' ? 'today' : kind === 'yesterday' ? 'yesterday' : formatDayKey(dayStart);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { kind, timestamp: dayStart, tasks: [] };
      buckets.set(key, bucket);
    }
    bucket.tasks.push(task);
  }

  return [...buckets.entries()]
    .sort(([, a], [, b]) => b.timestamp - a.timestamp)
    .map(([key, bucket]) => ({
      key,
      kind: bucket.kind,
      timestamp: bucket.timestamp,
      tasks: bucket.tasks,
    }));
}

export function hasTaskExtraDetail(task: Task): boolean {
  if (task.state === 'unknown' || !task.detail) return false;
  const d = task.detail;
  return Boolean(
    d.modelID ||
      d.sid ||
      d.sessionTitle ||
      d.retryCount !== undefined ||
      d.days !== undefined ||
      d.syncedScopes !== undefined ||
      d.totalScopes !== undefined ||
      d.gaps !== undefined ||
      d.mirrorReady !== undefined ||
      (d.missingSources && d.missingSources.length > 0) ||
      d.pendingDirectories !== undefined ||
      d.failedDirectories !== undefined,
  );
}

/**
 * Delays surfacing short incremental background updates in the collapsed badge so tiny refreshes
 * don't flash. Errors, pauses, open panel, and user-initiated/long tasks surface immediately.
 */
export function shouldRevealTask(
  task: Task,
  firstSeenAt: number,
  now: number,
  panelOpen: boolean,
  delayMs = 600,
): boolean {
  if (panelOpen) return true;
  if (!TRANSIENT_DELAY_KINDS.has(task.kind)) return true;
  if (task.state !== 'running' && task.state !== 'queued') return true;
  return now - firstSeenAt >= Math.max(0, delayMs);
}

export function canDispatchTaskAction(task: Task, action: TaskAction): boolean {
  return task.state !== 'unknown' && task.actions.includes(action);
}

export function buildTaskCommandPayload(
  task: Task,
  action: TaskAction,
  commandId: string,
): TaskCommandPayload {
  return {
    id: task.id,
    sourceInstance: task.sourceInstance,
    revision: task.revision,
    action,
    commandId,
  };
}
