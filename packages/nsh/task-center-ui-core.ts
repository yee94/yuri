import type { IconName } from '../ui/src/components/icon/icons';
import type { TaskCenterI18nKey } from '../ui/src/lib/i18n/messages/task-center';
import type { Task, TaskAction } from './task-center-core';

export type TaskCenterTask = Task;
export type TaskCenterAction = TaskAction;
export type TaskCenterKind = Task['kind'];
export type TaskCenterState = Task['state'];
export type TaskCenterMode = 'closed' | 'quick' | 'expanded';
export type TaskCategoryId = 'all' | 'download' | 'memory' | 'sync' | 'index' | 'device';
export type TaskEndTone = 'working' | 'syncing' | 'complete' | 'held' | 'lost' | 'failed';

export const TASK_CENTER_ROW_HEIGHT_WIDE = 72;
export const TASK_CENTER_ROW_HEIGHT_NARROW = 92;
export const TASK_CENTER_NARROW_BREAKPOINT = 630;
export const TASK_CENTER_COMPACT_NAV_BREAKPOINT = 930;
export const TASK_CENTER_ALL_DEVICES = '__all__';

export type TaskCategoryDef = Readonly<{
  id: TaskCategoryId;
  labelKey: TaskCenterI18nKey;
  icon: IconName;
}>;

export const TASK_CENTER_CATEGORIES: readonly TaskCategoryDef[] = Object.freeze([
  { id: 'all', labelKey: 'taskCenter.category.all', icon: 'stack' },
  { id: 'download', labelKey: 'taskCenter.category.download', icon: 'download' },
  { id: 'memory', labelKey: 'taskCenter.category.memory', icon: 'brain' },
  { id: 'sync', labelKey: 'taskCenter.category.sync', icon: 'refresh' },
  { id: 'index', labelKey: 'taskCenter.category.index', icon: 'database-2' },
  { id: 'device', labelKey: 'taskCenter.category.device', icon: 'devices-connected' },
]);

export type TaskCenterSemanticColors = Readonly<{
  working: string;
  syncing: string;
  complete: string;
  held: string;
  lost: string;
  failed: string;
  failedCopy: string;
  retryText: string;
  retryBg: string;
  retryHoverBg: string;
  retryHoverText: string;
  trackBg: string;
  trackFill: string;
  disclosure: string;
  iconMuted: string;
  warn: string;
}>;

export function resolveTaskCenterColors(dark: boolean): TaskCenterSemanticColors {
  if (dark) {
    return {
      working: '#9ec5ff',
      syncing: '#bfb2fc',
      complete: '#90cdb1',
      held: '#e3c188',
      lost: '#aaaab3',
      failed: '#f2b77c',
      failedCopy: '#eeb288',
      retryText: '#ffc398',
      retryBg: 'transparent',
      retryHoverBg: 'rgba(255, 174, 112, 0.14)',
      retryHoverText: '#ffd8ba',
      trackBg: 'rgba(255, 255, 255, 0.10)',
      trackFill: '#e3e3e7',
      disclosure: '#a3a3aa',
      iconMuted: '#b8b8bf',
      warn: '#f2b77c',
    };
  }
  return {
    working: '#2563eb',
    syncing: '#7c3aed',
    complete: '#15803d',
    held: '#b45309',
    lost: '#6b7280',
    failed: '#c2410c',
    failedCopy: '#c2410c',
    retryText: '#c2410c',
    retryBg: 'transparent',
    retryHoverBg: 'rgba(234, 88, 12, 0.10)',
    retryHoverText: '#9a3412',
    trackBg: 'rgba(15, 23, 42, 0.10)',
    trackFill: '#27272a',
    disclosure: '#71717a',
    iconMuted: '#52525b',
    warn: '#d97706',
  };
}

export function taskKey(task: Pick<Task, 'sourceInstance' | 'id'>): string {
  return `${task.sourceInstance}:${task.id}`;
}

export function taskCategoryForKind(kind: Task['kind']): Exclude<TaskCategoryId, 'all'> {
  switch (kind) {
    case 'client-update':
    case 'voice-download':
      return 'download';
    case 'memory':
    case 'memory-backfill':
      return 'memory';
    case 'swarm-sync':
      return 'sync';
    case 'session-index':
      return 'index';
    case 'host-update':
      return 'device';
  }
}

export function taskIconForKind(kind: Task['kind']): IconName {
  switch (kind) {
    case 'client-update':
      return 'download';
    case 'host-update':
      return 'macbook';
    case 'voice-download':
      return 'mic';
    case 'session-index':
      return 'database-2';
    case 'memory':
    case 'memory-backfill':
      return 'brain';
    case 'swarm-sync':
      return 'refresh';
  }
}

type TaskTitleKey = TaskCenterI18nKey | 'insights.memory.matter' | 'insights.memory.summary';
export function taskTitleKeyForKind(kind: Task['kind'], detail?: Task['detail']): TaskTitleKey {
  switch (kind) {
    case 'client-update':
      return 'taskCenter.kind.clientUpdate';
    case 'host-update':
      return 'taskCenter.kind.hostUpdate';
    case 'voice-download':
      return 'taskCenter.kind.voiceDownload';
    case 'session-index':
      return 'taskCenter.kind.sessionIndex';
    case 'memory':
      if (detail?.consumer === 'matter') return 'insights.memory.matter';
      if (detail?.consumer === 'summary') return 'insights.memory.summary';
      return 'taskCenter.kind.memory';
    case 'memory-backfill':
      return 'taskCenter.kind.memoryBackfill';
    case 'swarm-sync':
      return 'taskCenter.kind.swarmSync';
  }
}

export function taskDeviceLabel(task: Pick<Task, 'sourceInstance' | 'deviceName'>, localLabel: string): string {
  const name = task.deviceName?.trim();
  if (name) return name;
  return task.sourceInstance === 'local' ? localLabel : task.sourceInstance;
}

export function isTaskCompleted(task: Pick<Task, 'state'>): boolean {
  return task.state === 'completed';
}

export function isTaskTerminal(task: Pick<Task, 'state'>): boolean {
  return task.state === 'completed' || task.state === 'cancelled';
}

export function isTaskUnfinished(task: Pick<Task, 'state'>): boolean {
  return !isTaskTerminal(task);
}

export function isTaskOffline(task: Pick<Task, 'state' | 'kind' | 'phase'>): boolean {
  if (task.state === 'unknown') return true;
  if (task.kind === 'swarm-sync' && task.phase === 'offline') return true;
  return false;
}

export function isTaskRetryable(task: Pick<Task, 'state' | 'actions' | 'kind' | 'phase'>): boolean {
  return task.state === 'failed' && !isTaskOffline(task) && task.actions.includes('retry');
}

export function measureTaskPercent(task: Pick<Task, 'progress'>): number | null {
  const p = task.progress;
  if (!p || !Number.isFinite(p.completed) || p.completed < 0) return null;
  if (p.unit === 'percent') {
    return Math.max(0, Math.min(100, Math.round(p.completed)));
  }
  if (typeof p.total === 'number' && Number.isFinite(p.total) && p.total > 0) {
    return Math.max(0, Math.min(100, Math.round((p.completed * 100) / p.total)));
  }
  return null;
}

export function shouldShowProgressBar(task: Pick<Task, 'state' | 'kind' | 'phase' | 'progress'>): boolean {
  if (isTaskTerminal(task) || task.state === 'failed' || isTaskOffline(task)) return false;
  return measureTaskPercent(task) !== null;
}

export type TaskTriggerState = Readonly<{
  visible: boolean;
  unfinishedCount: number;
  hasFailed: boolean;
  mode: 'failed' | 'done' | 'ring' | 'busy';
  ringPercent: number | null;
}>;

export function resolveTaskTriggerState(tasks: readonly Task[], open: boolean): TaskTriggerState {
  const unfinished = tasks.filter(isTaskUnfinished);
  const unfinishedCount = unfinished.length;
  const hasFailed = unfinished.some(t => t.state === 'failed');
  const visible = unfinishedCount > 0 || open;
  if (hasFailed) {
    return { visible, unfinishedCount, hasFailed: true, mode: 'failed', ringPercent: null };
  }
  if (unfinishedCount === 0) {
    return { visible, unfinishedCount: 0, hasFailed: false, mode: 'done', ringPercent: null };
  }
  if (unfinishedCount === 1) {
    const only = unfinished[0]!;
    if (only.state !== 'paused' && !isTaskOffline(only)) {
      const pct = measureTaskPercent(only);
      if (pct !== null) {
        return { visible, unfinishedCount: 1, hasFailed: false, mode: 'ring', ringPercent: pct };
      }
    }
  }
  return { visible, unfinishedCount, hasFailed: false, mode: 'busy', ringPercent: null };
}

/**
 * Avoids duplicate download indicators in DesktopSidebarFooter while client-update
 * downloading / downloadFailed is actively represented in Task Center.
 * Ready-to-restart and idle update offers stay on DesktopSidebarUpdateButton.
 */
export function shouldSuppressSidebarUpdateButton(tasks: readonly Task[]): boolean {
  return tasks.some(
    t => t.kind === 'client-update' && (t.state === 'running' || t.state === 'queued' || t.state === 'failed'),
  );
}

export function selectQuickTasks(tasks: readonly Task[]): {
  items: readonly Task[];
  overflowCount: number;
  activeCount: number;
} {
  const active = tasks.filter(isTaskUnfinished);
  const failed = active.filter(t => t.state === 'failed');
  const otherActive = active.filter(t => t.state !== 'failed');
  const completed = tasks.filter(isTaskCompleted);
  const ordered = [...failed, ...otherActive, ...completed];
  return {
    items: ordered.slice(0, 3),
    overflowCount: Math.max(0, active.length - 3),
    activeCount: active.length,
  };
}

export type TaskDeviceOption = Readonly<{ id: string; label: string }>;

export function collectTaskDevices(tasks: readonly Task[], localLabel: string): readonly TaskDeviceOption[] {
  const seen = new Set<string>();
  const out: TaskDeviceOption[] = [{ id: TASK_CENTER_ALL_DEVICES, label: TASK_CENTER_ALL_DEVICES }];
  for (const task of tasks) {
    const label = taskDeviceLabel(task, localLabel);
    if (!seen.has(label)) {
      seen.add(label);
      out.push({ id: label, label });
    }
  }
  return out;
}

export type FilterTasksInput = Readonly<{
  category: TaskCategoryId;
  device: string;
  query: string;
  localLabel: string;
  resolveTitle: (key: TaskTitleKey) => string;
  resolveCategoryLabel: (key: TaskCenterI18nKey) => string;
}>;

export function filterTasks(tasks: readonly Task[], input: FilterTasksInput): readonly Task[] {
  const q = input.query.trim().toLowerCase();
  const categoryLabelMap = new Map<TaskCategoryId, string>();
  for (const c of TASK_CENTER_CATEGORIES) {
    categoryLabelMap.set(c.id, input.resolveCategoryLabel(c.labelKey));
  }
  return tasks.filter(task => {
    const cat = taskCategoryForKind(task.kind);
    if (input.category !== 'all' && cat !== input.category) return false;
    const device = taskDeviceLabel(task, input.localLabel);
    if (input.device !== TASK_CENTER_ALL_DEVICES && device !== input.device) return false;
    if (!q) return true;
    const title = input.resolveTitle(taskTitleKeyForKind(task.kind, task.detail));
    const catLabel = categoryLabelMap.get(cat) ?? '';
    const sessionTitle = task.detail?.sessionTitle ?? '';
    const modelID = task.detail?.modelID ?? '';
    const haystack = `${title} ${device} ${catLabel} ${sessionTitle} ${modelID}`.toLowerCase();
    return haystack.includes(q);
  });
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export type TaskDayGroup = Readonly<{
  key: string;
  label: string;
  tasks: readonly Task[];
}>;

export type TaskCenterListItem =
  | Readonly<{ kind: 'day'; key: string; label: string }>
  | Readonly<{ kind: 'task'; key: string; taskKey: string }>;

export type TaskCenterPendingFocus = Readonly<{
  key: string;
  nonce: number;
}>;

export function buildTaskCenterFlatRows(groups: readonly TaskDayGroup[]): readonly TaskCenterListItem[] {
  const rows: TaskCenterListItem[] = [];
  for (const group of groups) {
    rows.push({ kind: 'day', key: `day:${group.key}`, label: group.label });
    for (const task of group.tasks) {
      const k = taskKey(task);
      rows.push({ kind: 'task', key: `task:${k}`, taskKey: k });
    }
  }
  return rows;
}

/**
 * Preserves the exact array reference when row keys and day labels did not change,
 * preventing virtualized `<List>` reconciliation on progress-only task updates.
 */
export function reconcileTaskCenterFlatRows(
  previous: readonly TaskCenterListItem[],
  next: readonly TaskCenterListItem[],
): readonly TaskCenterListItem[] {
  if (previous.length !== next.length) return next;
  for (let i = 0; i < next.length; i++) {
    const a = previous[i]!;
    const b = next[i]!;
    if (a.kind !== b.kind || a.key !== b.key) return next;
    if (a.kind === 'day' && b.kind === 'day' && a.label !== b.label) return next;
  }
  return previous;
}

export function findTaskFlatRowIndex(rows: readonly TaskCenterListItem[], targetTaskKey: string): number {
  for (let i = 0; i < rows.length; i++) {
    const item = rows[i]!;
    if (item.kind === 'task' && item.taskKey === targetTaskKey) return i;
  }
  return -1;
}

export function reconcileTaskDevices(
  previous: readonly TaskDeviceOption[],
  next: readonly TaskDeviceOption[],
): readonly TaskDeviceOption[] {
  if (previous.length !== next.length) return next;
  for (let i = 0; i < next.length; i++) {
    if (previous[i]!.id !== next[i]!.id || previous[i]!.label !== next[i]!.label) return next;
  }
  return previous;
}

export function groupTasksByDay(
  tasks: readonly Task[],
  nowMs: number,
  labels: { today: string; yesterday: string },
): readonly TaskDayGroup[] {
  const todayStart = startOfLocalDay(nowMs);
  const yesterdayStart = todayStart - 86_400_000;
  const nowYear = new Date(nowMs).getFullYear();
  const groups = new Map<string, { label: string; tasks: Task[] }>();

  for (const task of tasks) {
    const ts = Number.isFinite(task.updatedAt) && task.updatedAt > 0 ? task.updatedAt : nowMs;
    const dayStart = startOfLocalDay(ts);
    let key: string;
    let label: string;
    if (dayStart >= todayStart) {
      key = 'today';
      label = labels.today;
    } else if (dayStart >= yesterdayStart) {
      key = 'yesterday';
      label = labels.yesterday;
    } else {
      const d = new Date(ts);
      key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
      label = d.getFullYear() === nowYear ? `${d.getMonth() + 1}/${d.getDate()}` : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
    }
    let group = groups.get(key);
    if (!group) {
      group = { label, tasks: [] };
      groups.set(key, group);
    }
    group.tasks.push(task);
  }

  return [...groups.entries()].map(([key, value]) => ({
    key,
    label: value.label,
    tasks: value.tasks,
  }));
}

export function formatTaskShortTime(ms: number, nowMs: number, yesterdayLabel: string): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const todayStart = startOfLocalDay(nowMs);
  const yesterdayStart = todayStart - 86_400_000;
  const dayStart = startOfLocalDay(ms);
  if (dayStart >= todayStart) return clock;
  if (dayStart >= yesterdayStart) return `${yesterdayLabel} ${clock}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${clock}`;
}

export function formatTaskClockOnly(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const KNOWN_PHASE_KEYS: Readonly<Record<string, TaskCenterI18nKey>> = Object.freeze({
  checking: 'taskCenter.phase.checking',
  downloading: 'taskCenter.phase.downloading',
  verifying: 'taskCenter.phase.verifying',
  extracting: 'taskCenter.phase.extracting',
  installing: 'taskCenter.phase.installing',
  ready: 'taskCenter.phase.ready',
  restarting: 'taskCenter.phase.restarting',
  downloadFailed: 'taskCenter.phase.downloadFailed',
  download_failed: 'taskCenter.phase.downloadFailed',
  checkFailed: 'taskCenter.phase.checkFailed',
  check_failed: 'taskCenter.phase.checkFailed',
  update_failed: 'taskCenter.phase.updateFailed',
  version_expired: 'taskCenter.phase.versionExpired',
  assigned: 'taskCenter.phase.assigned',
  input_fetched: 'taskCenter.phase.inputFetched',
  model_dispatched: 'taskCenter.phase.modelDispatched',
  computed: 'taskCenter.phase.computed',
  submitted: 'taskCenter.phase.submitted',
  accepted: 'taskCenter.phase.accepted',
  rejected: 'taskCenter.phase.rejected',
  cancelled: 'taskCenter.phase.cancelled',
  pending: 'taskCenter.phase.pending',
  leased: 'taskCenter.phase.leased',
  committed: 'taskCenter.phase.committed',
  retry_wait: 'taskCenter.phase.retryWait',
  needs_review: 'taskCenter.phase.needsReview',
  superseded: 'taskCenter.phase.superseded',
  planning: 'taskCenter.phase.planning',
  scanning: 'taskCenter.phase.scanning',
  backfilling: 'taskCenter.phase.backfilling',
  paused: 'taskCenter.state.paused',
  stopping: 'taskCenter.phase.stopping',
  completed: 'taskCenter.state.completed',
  preparing: 'taskCenter.phase.preparing',
  uploading: 'taskCenter.phase.uploading',
  receiving: 'taskCenter.phase.receiving',
  merging: 'taskCenter.phase.merging',
  verifying_integrity: 'taskCenter.phase.verifyingIntegrity',
  syncing: 'taskCenter.phase.syncing',
  waiting_mirror: 'taskCenter.phase.waitingMirror',
  mirror_ready: 'taskCenter.phase.mirrorReady',
  offline: 'taskCenter.state.offline',
  indexing: 'taskCenter.phase.indexing',
  refreshing: 'taskCenter.phase.refreshing',
});

export function resolveTaskPhaseKey(phase?: string): TaskCenterI18nKey | null {
  if (!phase) return null;
  return Object.prototype.hasOwnProperty.call(KNOWN_PHASE_KEYS, phase)
    ? KNOWN_PHASE_KEYS[phase]!
    : null;
}

export function resolveTaskStateKey(task: Pick<Task, 'state' | 'kind' | 'phase'>): TaskCenterI18nKey {
  if (task.state === 'completed') return 'taskCenter.state.completed';
  if (task.state === 'unknown') return 'taskCenter.state.unknown';
  if (task.state === 'failed') return 'taskCenter.state.failed';
  if (task.state === 'paused') return 'taskCenter.state.paused';
  if (task.state === 'cancelled') return 'taskCenter.state.cancelled';
  if (task.kind === 'swarm-sync') {
    if (task.state === 'waiting' || task.phase === 'offline') return 'taskCenter.state.offline';
    return 'taskCenter.state.syncing';
  }
  if (task.state === 'waiting') return 'taskCenter.state.waiting';
  if (task.state === 'queued') return 'taskCenter.state.queued';
  return 'taskCenter.state.running';
}

export type TaskEndPresentation =
  | Readonly<{
      kind: 'retry';
      tone: 'failed';
      labelKey: 'taskCenter.action.retry';
    }>
  | Readonly<{
      kind: 'state';
      tone: TaskEndTone;
      icon: IconName;
      spinDurationMs: number | null;
      textKind: 'percent' | 'state';
      percent?: number;
      stateKey: TaskCenterI18nKey;
      pauseAction: 'pause' | 'resume' | null;
    }>;

export function resolveTaskEndPresentation(task: Task, compact: boolean): TaskEndPresentation {
  if (isTaskRetryable(task)) {
    return { kind: 'retry', tone: 'failed', labelKey: 'taskCenter.action.retry' };
  }
  const stateKey = resolveTaskStateKey(task);
  if (task.state === 'completed') {
    return {
      kind: 'state',
      tone: 'complete',
      icon: 'checkbox-circle',
      spinDurationMs: null,
      textKind: 'state',
      stateKey,
      pauseAction: null,
    };
  }
  if (task.state === 'cancelled') {
    return {
      kind: 'state',
      tone: 'lost',
      icon: 'close-circle',
      spinDurationMs: null,
      textKind: 'state',
      stateKey,
      pauseAction: null,
    };
  }
  if (isTaskOffline(task)) {
    return {
      kind: 'state',
      tone: 'lost',
      icon: 'cloud-off',
      spinDurationMs: null,
      textKind: 'state',
      stateKey,
      pauseAction: null,
    };
  }
  if (task.state === 'failed') {
    return {
      kind: 'state',
      tone: 'failed',
      icon: 'alert',
      spinDurationMs: null,
      textKind: 'state',
      stateKey,
      pauseAction: null,
    };
  }
  if (task.state === 'paused') {
    return {
      kind: 'state',
      tone: 'held',
      icon: 'pause',
      spinDurationMs: null,
      textKind: 'state',
      stateKey,
      pauseAction: task.actions.includes('resume') ? 'resume' : null,
    };
  }

  const pauseAction: 'pause' | 'resume' | null = task.actions.includes('pause') ? 'pause' : null;
  const pct = compact ? measureTaskPercent(task) : null;
  const isSync = task.kind === 'swarm-sync';
  const isExecuting = task.state === 'running' || task.state === 'queued';
  return {
    kind: 'state',
    tone: isSync ? 'syncing' : 'working',
    icon: isSync ? 'refresh' : 'loader-4',
    spinDurationMs: isExecuting ? (isSync ? 3000 : 1650) : null,
    textKind: compact && pct !== null ? 'percent' : 'state',
    ...(compact && pct !== null ? { percent: pct } : {}),
    stateKey,
    pauseAction,
  };
}

export type TaskStatusFormatters = Readonly<{
  t: (key: TaskCenterI18nKey, params?: Record<string, string | number>) => string;
  localLabel: string;
  nowMs: number;
}>;

export function resolveTaskStatusLine(
  task: Task,
  fmt: TaskStatusFormatters,
): Readonly<{ text: string; isError: boolean }> {
  const { t, localLabel, nowMs } = fmt;
  const device = taskDeviceLabel(task, localLabel);
  if (task.state === 'unknown') {
    const time = formatTaskShortTime(task.updatedAt, nowMs, t('taskCenter.day.yesterday'));
    return {
      text: time
        ? t('taskCenter.status.offlineUpdated', { device, time })
        : t('taskCenter.state.unknown'),
      isError: false,
    };
  }

  if (task.state === 'failed') {
    switch (task.kind) {
      case 'client-update':
        return { text: t('taskCenter.status.clientFailed'), isError: true };
      case 'voice-download':
        return { text: t('taskCenter.status.voiceFailed'), isError: true };
      case 'host-update':
        return { text: t('taskCenter.status.hostFailed'), isError: true };
      case 'session-index':
        return { text: t('taskCenter.status.indexFailed'), isError: true };
      case 'memory':
      case 'memory-backfill':
        return { text: t('taskCenter.status.memoryFailed'), isError: true };
      case 'swarm-sync': {
        const phaseKey = resolveTaskPhaseKey(task.phase);
        return { text: t(phaseKey ?? 'taskCenter.state.failed'), isError: true };
      }
    }
  }

  if (task.kind === 'swarm-sync') {
    if (task.phase === 'waiting_mirror') return { text: t('taskCenter.status.syncWaitingMirror'), isError: false };
    if (task.state === 'waiting' || task.phase === 'offline') {
      return { text: `${device} ${t('taskCenter.state.offline')}`, isError: false };
    }
    if (task.state === 'completed') {
      return { text: t('taskCenter.status.syncReady'), isError: false };
    }
    if (typeof task.detail?.gaps === 'number' && task.detail.gaps > 0) {
      return { text: t('taskCenter.status.syncGap', { gaps: task.detail.gaps }), isError: false };
    }
    const phaseKey = resolveTaskPhaseKey(task.phase);
    if (phaseKey) return { text: t(phaseKey), isError: false };
    if (typeof task.detail?.totalScopes === 'number' && task.detail.totalScopes > 0) {
      return { text: t('taskCenter.status.syncWaitingMirror'), isError: false };
    }
    return { text: t('taskCenter.status.syncDirectory'), isError: false };
  }

  if (task.kind === 'session-index') {
    if (task.state === 'completed') {
      return { text: t('taskCenter.status.indexCompleted'), isError: false };
    }
    if (task.progress && task.progress.unit === 'directories') {
      if (typeof task.progress.total === 'number' && task.progress.total > 0) {
        return {
          text: t('taskCenter.status.directoriesProgress', {
            completed: task.progress.completed,
            total: task.progress.total,
          }),
          isError: false,
        };
      }
      return {
        text: t('taskCenter.status.directoriesCount', { completed: task.progress.completed }),
        isError: false,
      };
    }
  }

  if (task.kind === 'memory-backfill') {
    if (task.progress && task.progress.unit === 'sessions') {
      if (typeof task.progress.total === 'number' && task.progress.total > 0) {
        return {
          text: t('taskCenter.status.sessionsProgress', {
            completed: task.progress.completed,
            total: task.progress.total,
          }),
          isError: false,
        };
      }
      return {
        text: t('taskCenter.status.sessionsCount', { completed: task.progress.completed }),
        isError: false,
      };
    }
  }

  if (task.kind === 'client-update') {
    if (task.state === 'completed' || task.phase === 'ready') {
      return { text: t('taskCenter.status.clientReady'), isError: false };
    }
    const phaseKey = resolveTaskPhaseKey(task.phase);
    return { text: t(phaseKey ?? 'taskCenter.status.clientDownloading'), isError: false };
  }

  if (task.kind === 'voice-download') {
    if (task.state === 'completed') {
      return { text: t('taskCenter.status.voiceInstalled'), isError: false };
    }
    const phaseKey = resolveTaskPhaseKey(task.phase);
    return { text: t(phaseKey ?? 'taskCenter.status.voiceDownloading'), isError: false };
  }

  if (task.kind === 'host-update') {
    if (task.state === 'completed') {
      return { text: t('taskCenter.status.hostUpdated'), isError: false };
    }
    const phaseKey = resolveTaskPhaseKey(task.phase);
    return { text: t(phaseKey ?? 'taskCenter.status.hostUpdating'), isError: false };
  }

  const phaseKey = resolveTaskPhaseKey(task.phase);
  if (phaseKey) {
    return { text: t(phaseKey), isError: false };
  }
  return { text: t(resolveTaskStateKey(task)), isError: false };
}

export type TaskDetailField = Readonly<{ label: string; value: string }>;

export type TaskDetailFormatters = Readonly<{
  t: (key: TaskCenterI18nKey, params?: Record<string, string | number>) => string;
  nowMs: number;
}>;

export function buildTaskDetailFields(task: Task, fmt: TaskDetailFormatters): readonly TaskDetailField[] {
  const { t, nowMs } = fmt;
  if (task.state === 'unknown') return [];
  const d = task.detail;
  if (!d) return [];
  const fields: TaskDetailField[] = [];

  if (task.kind === 'memory') {
    if (d.sessionTitle) fields.push({ label: t('taskCenter.detail.sourceSession'), value: d.sessionTitle });
    if (d.modelID) fields.push({ label: t('taskCenter.detail.model'), value: d.modelID });
    if (typeof d.retryCount === 'number') {
      fields.push({ label: t('taskCenter.detail.retryCount'), value: String(d.retryCount) });
    }
    if (fields.length > 0 && Number.isFinite(task.updatedAt) && task.updatedAt > 0) {
      fields.push({
        label: t('taskCenter.detail.updatedAt'),
        value: formatTaskShortTime(task.updatedAt, nowMs, t('taskCenter.day.yesterday')),
      });
    }
    return fields;
  }

  if (task.kind === 'memory-backfill') {
    if (d.modelID) fields.push({ label: t('taskCenter.detail.modelSetting'), value: d.modelID });
    if (d.days !== undefined) {
      const rangeValue =
        d.days === 'all'
          ? t('taskCenter.range.all')
          : d.days === 0
            ? t('taskCenter.range.fromNow')
            : t('taskCenter.range.days', { days: d.days });
      fields.push({ label: t('taskCenter.detail.range'), value: rangeValue });
    }
    if (typeof d.retryCount === 'number' && d.retryCount > 0) {
      fields.push({ label: t('taskCenter.detail.retryCount'), value: String(d.retryCount) });
    }
    return fields;
  }

  if (task.kind === 'swarm-sync') {
    if (typeof d.totalScopes === 'number') {
      const value =
        d.totalScopes > 0 && typeof d.syncedScopes === 'number'
          ? t('taskCenter.detail.syncedScopesValue', { synced: d.syncedScopes, total: d.totalScopes })
          : t('taskCenter.detail.syncedScopesEmpty');
      fields.push({ label: t('taskCenter.detail.syncedScopes'), value });
    }
    if (typeof d.mirrorReady === 'boolean') {
      fields.push({
        label: t('taskCenter.detail.mirror'),
        value: d.mirrorReady ? t('taskCenter.detail.mirrorReady') : t('taskCenter.detail.mirrorNotReady'),
      });
    }
    if (d.missingSources && d.missingSources.length > 0) {
      fields.push({
        label: t('taskCenter.detail.missingSources'),
        value: d.missingSources.join(', '),
      });
    }
    return fields;
  }

  if (task.kind === 'session-index') {
    if (typeof d.pendingDirectories === 'number') {
      fields.push({ label: t('taskCenter.detail.pendingDirectories'), value: String(d.pendingDirectories) });
    }
    if (typeof d.failedDirectories === 'number') {
      fields.push({ label: t('taskCenter.detail.failedDirectories'), value: String(d.failedDirectories) });
    }
    return fields;
  }

  if (d.modelID) fields.push({ label: t('taskCenter.detail.model'), value: d.modelID });
  if (typeof d.retryCount === 'number' && d.retryCount > 0) {
    fields.push({ label: t('taskCenter.detail.retryCount'), value: String(d.retryCount) });
  }
  return fields;
}

export function taskHasDetail(task: Task, fmt: TaskDetailFormatters): boolean {
  if (task.state === 'unknown') return false;
  if (buildTaskDetailFields(task, fmt).length > 0) return true;
  return !isTaskTerminal(task) && task.actions.includes('cancel');
}

export function createTaskCenterViewModel() {
  let modeValue: TaskCenterMode = 'closed';
  let fullValue = false;
  let categoryValue: TaskCategoryId = 'all';
  let deviceValue = TASK_CENTER_ALL_DEVICES;
  let queryValue = '';
  let scrollTopValue = 0;
  let focusNonce = 0;
  let pendingFocusValue: TaskCenterPendingFocus | null = null;
  let expandedSet = new Set<string>();
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const clearFilters = () => {
    categoryValue = 'all';
    deviceValue = TASK_CENTER_ALL_DEVICES;
    queryValue = '';
    scrollTopValue = 0;
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    mode: () => modeValue,
    full: () => fullValue,
    category: () => categoryValue,
    device: () => deviceValue,
    query: () => queryValue,
    scrollTop: () => scrollTopValue,
    pendingFocus: () => pendingFocusValue,
    focusedKey: () => pendingFocusValue?.key ?? null,
    expandedKeys: () => expandedSet as ReadonlySet<string>,
    isExpanded: (key: string) => expandedSet.has(key),
    openQuick() {
      modeValue = 'quick';
      notify();
    },
    toggleQuick() {
      modeValue = modeValue === 'closed' ? 'quick' : 'closed';
      if (modeValue === 'closed') pendingFocusValue = null;
      notify();
    },
    /** Expands from quick popover to Task Center, restoring previous filters & scrollTop. */
    expand() {
      modeValue = 'expanded';
      pendingFocusValue = null;
      notify();
    },
    /** "View all tasks": clears filters, resets scrollTop to 0, opens expanded Task Center. */
    expandAll() {
      clearFilters();
      pendingFocusValue = null;
      modeValue = 'expanded';
      notify();
    },
    /**
     * Click a task title in quick popover: expand, clear filters if hidden, unfold detail if available,
     * and always emit a one-shot pendingFocus scroll target (even when the row cannot be expanded).
     */
    expandTask(task: Task, currentlyVisible: readonly Task[], canExpandDetail: boolean) {
      const key = taskKey(task);
      if (!currentlyVisible.some(item => taskKey(item) === key)) {
        clearFilters();
      }
      if (canExpandDetail && !expandedSet.has(key)) {
        expandedSet = new Set(expandedSet);
        expandedSet.add(key);
      }
      focusNonce += 1;
      pendingFocusValue = { key, nonce: focusNonce };
      modeValue = 'expanded';
      notify();
    },
    consumePendingFocus(nonce: number) {
      if (pendingFocusValue?.nonce !== nonce) return;
      pendingFocusValue = null;
      notify();
    },
    clearPendingFocus() {
      if (!pendingFocusValue) return;
      pendingFocusValue = null;
      notify();
    },
    shrinkToQuick() {
      modeValue = 'quick';
      pendingFocusValue = null;
      notify();
    },
    closeAll() {
      modeValue = 'closed';
      pendingFocusValue = null;
      notify();
    },
    toggleFull() {
      fullValue = !fullValue;
      notify();
    },
    setCategory(next: TaskCategoryId) {
      if (categoryValue === next) return;
      categoryValue = next;
      scrollTopValue = 0;
      pendingFocusValue = null;
      notify();
    },
    setDevice(next: string) {
      if (deviceValue === next) return;
      deviceValue = next;
      scrollTopValue = 0;
      pendingFocusValue = null;
      notify();
    },
    setQuery(next: string) {
      if (queryValue === next) return;
      queryValue = next;
      scrollTopValue = 0;
      pendingFocusValue = null;
      notify();
    },
    clearFilters() {
      clearFilters();
      pendingFocusValue = null;
      notify();
    },
    setScrollTop(next: number) {
      scrollTopValue = Math.max(0, next);
    },
    toggleRowExpanded(key: string) {
      const next = new Set(expandedSet);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      expandedSet = next;
      notify();
    },
    collapseAllDetails() {
      if (expandedSet.size === 0) return;
      expandedSet = new Set();
      notify();
    },
    /** Shrinks expanded modal back to quick popover on Escape; closes quick popover on Escape. */
    handleEscape(): boolean {
      if (modeValue === 'expanded') {
        modeValue = 'quick';
        pendingFocusValue = null;
        notify();
        return true;
      }
      if (modeValue === 'quick') {
        modeValue = 'closed';
        pendingFocusValue = null;
        notify();
        return true;
      }
      return false;
    },
    resetForIdentity() {
      modeValue = 'closed';
      fullValue = false;
      clearFilters();
      pendingFocusValue = null;
      expandedSet = new Set();
      notify();
    },
  };
}

/**
 * Leaf-level task distributor: when a snapshot updates one task's progress,
 * only listeners subscribed to that exact task key are notified; unaffected
 * rows incur zero signal updates or recalculations.
 */
export function createTaskLeafDistributor() {
  const entries = new Map<string, { task: Task | undefined; active: boolean; listeners: Set<(task: Task) => void> }>();
  return {
    sync(tasks: readonly Task[]): number {
      let notifications = 0;
      const seen = new Set<string>();
      for (const task of tasks) {
        const key = taskKey(task);
        seen.add(key);
        const existing = entries.get(key);
        if (!existing) {
          entries.set(key, { task, active: true, listeners: new Set() });
        } else {
          existing.active = true;
          if (existing.task !== task) {
            existing.task = task;
            for (const listener of existing.listeners) {
              listener(task);
              notifications += 1;
            }
          }
        }
      }
      for (const [key, entry] of entries) {
        if (!seen.has(key)) {
          entry.active = false;
          if (entry.listeners.size === 0) {
            entries.delete(key);
          }
        }
      }
      return notifications;
    },
    get(key: string): Task | undefined {
      return entries.get(key)?.task;
    },
    subscribe(key: string, listener: (task: Task) => void): () => void {
      let entry = entries.get(key);
      if (!entry) {
        entry = { task: undefined, active: false, listeners: new Set() };
        entries.set(key, entry);
      }
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
        if (entry.listeners.size === 0 && !entry.active) {
          entries.delete(key);
        }
      };
    },
    size(): number {
      return entries.size;
    },
  };
}
