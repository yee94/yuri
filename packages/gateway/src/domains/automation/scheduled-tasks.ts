import { guard } from 'radashi';
import { errorMessage } from '../../core/values.ts';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import cronParser from 'cron-parser';

const { parseExpression } = cronParser;
import { Context, Effect, Layer, Schedule } from 'effect';
import { GatewayConfig, type GatewayConfigData } from '../../core/config.ts';
import { CanonicalEventBus, type CanonicalEventBusService } from '../../core/event-bus.ts';
import { SqliteManager, type SqliteDb } from '../../core/sqlite.ts';
import { createSettingsStore, localProjects, projectRoots } from '../config/settings-store.ts';
import { AssistantsService, type AssistantsServiceShape } from '../assistants/service.ts';
import { addColumn, httpError, invalid, isPlainObject, notFound, optionalText, requireText } from '../assistants/support.ts';
import { ScriptRunnerError, type ScriptRunner } from '../scripts/contract.ts';
import { missingScriptDependencies, scanScriptDependencies, type ScriptDependency } from '../scripts/task-dependencies.ts';
import { AutomationPorts, type AutomationPortsData } from './ports.ts';
import { makeScriptRunStore } from './script-run-store.ts';
import { generateLegacyTaskScript, type SessionTaskExecution } from './legacy-task-script.ts';
export { parseScheduledCommandPrompt } from './legacy-task-script.ts';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;
const PROMPT_MAX = 100_000;
const SCRIPT_SOURCE_MAX = 200_000;
export const DEFAULT_MAX_RUN_MS = 2 * 60 * 60 * 1000;
const TASK_TITLE_MAX_LENGTH = 120;
const SCHEDULED_TITLE_PREFIX = '[Scheduled] ';
export const MANAGED_SCHEDULED_TASK_PATH = '/api/internal/managed-opencode/scheduled-task';
export const MANAGED_SCHEDULED_TASK_TOKEN_HEADER = 'x-yuri-scheduled-task-token';

export interface ScheduledTaskSessionState {
  readonly settled: boolean;
  readonly status?: 'succeeded' | 'failed';
  readonly error?: string;
  readonly outputSummary?: string;
  readonly hasActiveChildren?: boolean;
}

export type TaskSchedule =
  | { kind: 'daily'; times: string[]; timezone: string }
  | { kind: 'weekly'; times: string[]; weekdays: number[]; timezone: string }
  | { kind: 'once'; date: string; time: string; timezone: string }
  | { kind: 'cron'; cron: string; timezone: string };

/** Legacy configuration is projected for older clients and partial writes. */
export interface ScriptTaskExecution extends Partial<Omit<SessionTaskExecution, 'kind'>> {
  kind: 'script';
  source: string;
}

export type TaskExecution = SessionTaskExecution | ScriptTaskExecution;

export interface ScheduledTaskSwarmCoordinator {
  claimScheduledSlot(input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly scheduleRevision: string;
    readonly scheduledInstant: string;
    readonly slotAt: number;
    readonly ownerInstanceId?: string | null;
  }): Promise<{
    readonly action: 'run_local' | 'skip_deduplicated' | 'defer_unknown';
    readonly acceptedByInstanceId?: string;
    readonly reason?: string;
  }>;
  onTaskUpserted?(info: {
    readonly projectId: string;
    readonly taskId: string;
    readonly updatedAt: number;
    readonly enabled: boolean;
    readonly name: string;
    readonly schedule: TaskSchedule;
    readonly ownerInstanceId?: string | null;
  }): void | Promise<void>;
  onRunSettled?(info: {
    readonly projectId: string;
    readonly taskId: string;
    readonly scheduleRevision: string;
    readonly scheduledInstant: string;
    readonly runId: string;
    readonly status: 'completed' | 'failed';
    readonly error?: string | null;
  }): void | Promise<void>;
}

export interface ScheduledTask {
  id: string;
  name: string;
  enabled: boolean;
  schedule: TaskSchedule;
  execution: TaskExecution;
  ownerInstanceId?: string | null;
  missingDependencies?: ScriptDependency[];
  state: {
    createdAt: number;
    updatedAt: number;
    nextRunAt: number | null;
    lastRunAt: number | null;
    lastStatus: string | null;
    lastError: string | null;
    lastSessionId: string | null;
  };
}

export const isScriptExecution = (execution: TaskExecution): execution is ScriptTaskExecution =>
  execution.kind === 'script';

interface TaskRow {
  project_id: string;
  task_id: string;
  name: string;
  enabled: number;
  schedule: string;
  execution: string;
  legacy_execution: string | null;
  script_state: string | null;
  script_dependencies: string | null;
  created_at: number;
  updated_at: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_status: string | null;
  last_error: string | null;
  last_session_id: string | null;
  owner_instance_id?: string | null;
}

interface RunRow {
  run_id: string;
  project_id: string;
  task_id: string;
  task_name: string;
  trigger: string;
  status: string;
  session_id: string | null;
  directory: string | null;
  error: string | null;
  started_at: number;
  finished_at: number | null;
  duration_ms: number | null;
  execution_prompt: string | null;
  caller: string | null;
  source_snapshot: string | null;
  trace: string | null;
  logs: string | null;
  result: string | null;
  skip_reason: string | null;
  error_code: string | null;
  error_line: number | null;
  trigger_id: string | null;
  assistant_id: string | null;
  event_json: string | null;
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

const isTimezone = (value: string) => {
  return guard(() => {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  }) ?? false;
};

const cronAt = (time: string, day: string, month = '*', weekdays = '*') => {
  const [hour, minute] = time.split(':').map(Number);
  return `${minute} ${hour} ${day} ${month} ${weekdays}`;
};

const nextCron = (expression: string, timezone: string, after: number) =>
  parseExpression(expression, { tz: timezone, currentDate: new Date(after) }).next();

/** Next occurrence strictly after `after`, or `null` when the schedule is exhausted. */
export function computeNextRunAt(schedule: TaskSchedule, after: number): number | null {
  try {
    if (schedule.kind === 'cron') return nextCron(schedule.cron, schedule.timezone, after).getTime();
    if (schedule.kind === 'once') {
      const [, year, month, day] = DATE.exec(schedule.date)!;
      const next = nextCron(cronAt(schedule.time, String(Number(day)), String(Number(month))), schedule.timezone, after);
      const occurrenceYear = new Intl.DateTimeFormat('en-US', { timeZone: schedule.timezone, year: 'numeric' }).format(
        next.getTime(),
      );
      return Number(occurrenceYear) === Number(year) ? next.getTime() : null;
    }
    const weekdays = schedule.kind === 'weekly' ? schedule.weekdays.join(',') : '*';
    return Math.min(
      ...schedule.times.map((time) => nextCron(cronAt(time, '*', '*', weekdays), schedule.timezone, after).getTime()),
    );
  } catch {
    return null;
  }
}

export function normalizeSchedule(value: unknown, existing?: TaskSchedule): TaskSchedule {
  if (!isPlainObject(value)) throw invalid('schedule is required', 'schedule');
  const kind = value.kind ?? existing?.kind;
  const merged: Record<string, unknown> =
    existing && kind === existing.kind ? { ...existing, ...value } : { ...value };
  const timezone =
    optionalText(merged.timezone, 'schedule.timezone', 128) ??
    existing?.timezone ??
    Intl.DateTimeFormat().resolvedOptions().timeZone ??
    'UTC';
  if (!isTimezone(timezone)) throw invalid('schedule.timezone must be a valid IANA timezone', 'schedule');
  const times = () => {
    const raw: unknown[] = Array.isArray(merged.times) ? merged.times : merged.time !== undefined ? [merged.time] : [];
    if (!raw.length || raw.length > 48 || !raw.every((time) => typeof time === 'string' && TIME.test(time))) {
      throw invalid('schedule.times must include HH:mm values', 'schedule');
    }
    return [...new Set(raw as string[])].sort();
  };
  if (kind === 'daily') return { kind, times: times(), timezone };
  if (kind === 'weekly') {
    const weekdays = Array.isArray(merged.weekdays) ? [...new Set(merged.weekdays)] : [];
    if (!weekdays.length || !weekdays.every((d) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)) {
      throw invalid('schedule.weekdays must include values from 0 to 6', 'schedule');
    }
    return { kind, times: times(), weekdays: (weekdays as number[]).sort(), timezone };
  }
  if (kind === 'once') {
    const date = requireText(merged.date, 'schedule.date', 10);
    const time = requireText(merged.time, 'schedule.time', 5);
    const parsed = new Date(`${date}T00:00:00Z`);
    if (!DATE.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      throw invalid('schedule.date must be YYYY-MM-DD', 'schedule');
    }
    if (!TIME.test(time)) throw invalid('schedule.time must be HH:mm', 'schedule');
    return { kind, date, time, timezone };
  }
  if (kind === 'cron') {
    const cron = requireText(merged.cron, 'schedule.cron', 128);
    try {
      nextCron(cron, timezone, Date.now());
    } catch {
      throw invalid('schedule.cron is invalid', 'schedule');
    }
    return { kind, cron, timezone };
  }
  throw invalid('schedule.kind must be daily, weekly, once, or cron', 'schedule');
}

function normalizeExecution(value: unknown, existing?: ScriptTaskExecution, legacy?: SessionTaskExecution): TaskExecution {
  if (!isPlainObject(value)) throw invalid('execution is required', 'execution');
  const kind = value.kind ?? ('source' in value ? 'script' : 'session');
  if (kind !== 'script' && kind !== 'session') throw invalid('execution.kind must be session or script', 'execution');
  if (kind === 'script') {
    const source = value.source ?? (existing && isScriptExecution(existing) ? existing.source : undefined);
    if (typeof source !== 'string' || !source.trim() || source.length > SCRIPT_SOURCE_MAX) {
      throw invalid('execution.source is required', 'execution');
    }
    return { kind: 'script', source };
  }
  // Switching form never carries fields over from the other form.
  const { kind: _kind, ...fields } = value;
  const merged: Record<string, unknown> = { ...legacy, ...fields };
  const prompt = merged.prompt;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > PROMPT_MAX) {
    throw invalid('execution.prompt is required', 'execution');
  }
  const agent = optionalText(merged.agent, 'execution.agent');
  const variant = optionalText(merged.variant, 'execution.variant');
  if (merged.goalEnabled !== undefined && typeof merged.goalEnabled !== 'boolean') {
    throw invalid('execution.goalEnabled must be a boolean', 'execution');
  }
  if (merged.reuseSession !== undefined && typeof merged.reuseSession !== 'boolean') {
    throw invalid('execution.reuseSession must be a boolean', 'execution');
  }
  const goalEnabled = merged.goalEnabled === true;
  const reuseSession = merged.reuseSession === true;
  return {
    prompt: prompt.trim(),
    providerID: requireText(merged.providerID, 'execution.providerID'),
    modelID: requireText(merged.modelID, 'execution.modelID'),
    ...(agent ? { agent } : {}),
    ...(variant ? { variant } : {}),
    ...(goalEnabled ? { goalEnabled: true } : {}),
    ...(reuseSession ? { reuseSession: true } : {}),
  };
}

export function formatScheduledSessionTitle(
  taskName: string | { name?: string | null; schedule?: { timezone?: string | null } | null },
  now: Date | number = Date.now(),
  timezone?: string,
): string {
  const rawName = typeof taskName === 'string' ? taskName : taskName?.name;
  const taskTimezone = typeof taskName === 'object' && taskName !== null ? taskName.schedule?.timezone : undefined;
  const preferredTimezone =
    typeof taskTimezone === 'string' && taskTimezone.trim()
      ? taskTimezone.trim()
      : typeof timezone === 'string' && timezone.trim()
        ? timezone.trim()
        : (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const resolvedTimezone = isTimezone(preferredTimezone) ? preferredTimezone : 'UTC';
  const timestamp =
    now instanceof Date ? now.getTime() : typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: resolvedTimezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(timestamp));
  const byType = new Map(parts.map((part) => [part.type, part.value]));
  const year = byType.get('year') ?? '0000';
  const month = byType.get('month') ?? '01';
  const day = byType.get('day') ?? '01';
  const rawHour = byType.get('hour') ?? '00';
  const hour = rawHour === '24' ? '00' : rawHour;
  const minute = byType.get('minute') ?? '00';
  const stamp = `${year}-${month}-${day} ${hour}:${minute}`;
  const cleanName = typeof rawName === 'string' && rawName.trim().length > 0 ? rawName.trim() : 'Schedule';
  const suffix = ` ${stamp}`;
  const maxTaskNameLength = Math.max(1, TASK_TITLE_MAX_LENGTH - SCHEDULED_TITLE_PREFIX.length - suffix.length);
  const trimmedName = cleanName.length > maxTaskNameLength ? cleanName.slice(0, maxTaskNameLength) : cleanName;
  return `${SCHEDULED_TITLE_PREFIX}${trimmedName}${suffix}`;
}

const ASSISTANT_SUCCESS_FINISH = new Set(['stop']);
const ASSISTANT_ERROR_FINISH = new Set(['error', 'length', 'content-filter']);

function extractErrorText(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (!isPlainObject(value)) return null;
  const candidates = [
    value.message,
    isPlainObject(value.data) ? value.data.message : undefined,
    value.error,
    value.reason,
    value.name,
    value.type,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    if (isPlainObject(candidate)) {
      const nested = extractErrorText(candidate);
      if (nested) return nested;
    }
  }
  return null;
}

export function classifyUpstreamMessageTail(messages: unknown[]): ScheduledTaskSessionState {
  if (!Array.isArray(messages) || messages.length === 0) return { settled: false };
  const readInfo = (entry: unknown) =>
    isPlainObject(entry) ? (isPlainObject(entry.info) ? entry.info : entry) : null;
  const isAssistant = (info: Record<string, unknown> | null) =>
    Boolean(info && (info.type === 'assistant' || info.role === 'assistant'));
  const latest = readInfo(messages[0]);
  if (!latest) return { settled: false };
  if (latest.type === 'idle') {
    if (latest.outcome === 'succeeded') return { settled: true, status: 'succeeded' };
    if (latest.outcome === 'failed' || latest.outcome === 'interrupted') {
      if (latest.outcome === 'failed') {
        for (let idx = 1; idx < messages.length; idx += 1) {
          const info = readInfo(messages[idx]);
          if (info?.type === 'idle') break;
          if (isAssistant(info) && info?.error) {
            return { settled: true, status: 'failed', error: extractErrorText(info.error) ?? 'assistant error' };
          }
        }
      }
      return { settled: true, status: 'failed', error: `session execution ${String(latest.outcome)}` };
    }
    return { settled: false };
  }
  if (isAssistant(latest)) {
    if (latest.error) {
      return { settled: true, status: 'failed', error: extractErrorText(latest.error) ?? 'assistant error' };
    }
    const finish = typeof latest.finish === 'string' ? latest.finish.trim() : '';
    if (finish === 'tool-calls') return { settled: false };
    if (ASSISTANT_ERROR_FINISH.has(finish)) {
      return {
        settled: true,
        status: 'failed',
        error: finish === 'error' ? 'assistant error' : `assistant finish ${finish}`,
      };
    }
    const time = isPlainObject(latest.time) ? latest.time : null;
    if (time?.completed && (!finish || ASSISTANT_SUCCESS_FINISH.has(finish))) {
      return { settled: true, status: 'succeeded' };
    }
  }
  return { settled: false };
}

const toTask = (row: TaskRow): ScheduledTask => ({
  id: row.task_id,
  name: row.name,
  enabled: row.enabled === 1,
  schedule: JSON.parse(row.schedule),
  execution: { ...JSON.parse(row.legacy_execution ?? '{}'), ...JSON.parse(row.execution) },
  ...(row.owner_instance_id ? { ownerInstanceId: row.owner_instance_id } : {}),
  state: {
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    lastSessionId: row.last_session_id,
  },
});

const parseJson = (text: string | null): unknown => {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const isScriptRun = (row: RunRow) => row.source_snapshot !== null;

/**
 * Public run shape never carries the private prompt. Script runs add `caller`, `skipReason` and `result`;
 * `detail` also adds the heavy `trace`, `logs` and `sourceSnapshot`. Session runs keep their original shape.
 */
const toRun = (row: RunRow, detail = false) => ({
  id: row.run_id,
  projectId: row.project_id,
  taskId: row.task_id,
  taskName: row.task_name,
  trigger: row.trigger,
  status: row.status,
  sessionId: row.session_id,
  directory: row.directory,
  error: row.error,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
  durationMs: row.duration_ms,
  ...(isScriptRun(row)
    ? {
        caller: parseJson(row.caller),
        skipReason: row.skip_reason,
        errorCode: row.error_code,
        errorLine: row.error_line,
        result: parseJson(row.result),
        ...(row.trigger_id ? { triggerId: row.trigger_id } : {}),
        ...(row.assistant_id ? { assistantId: row.assistant_id } : {}),
        ...(row.event_json ? { event: parseJson(row.event_json) } : {}),
        ...(detail
          ? { trace: parseJson(row.trace) ?? [], logs: row.logs ?? '', sourceSnapshot: row.source_snapshot }
          : {}),
      }
    : {}),
});

const encodeCursor = (row: RunRow) =>
  Buffer.from(JSON.stringify({ startedAt: row.started_at, runID: row.run_id })).toString('base64url');

function decodeCursor(before: string): { startedAt: number; runID: string } {
  try {
    const parsed = JSON.parse(Buffer.from(before, 'base64url').toString('utf8'));
    if (Number.isInteger(parsed?.startedAt) && typeof parsed?.runID === 'string' && parsed.runID) return parsed;
  } catch {
    // reported below
  }
  throw invalid('Invalid cursor', 'before');
}

export interface RunQuery {
  readonly before?: string | null;
  readonly limit?: string | number | null;
  readonly projectId?: string | null;
  readonly taskId?: string | null;
  readonly triggerId?: string | null;
  readonly assistantId?: string | null;
  /** Include `trace`, `logs` and `sourceSnapshot` for script runs. */
  readonly detail?: boolean;
}

export function ensureScheduledTaskSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_task (
      project_id TEXT NOT NULL, task_id TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL,
      schedule TEXT NOT NULL, execution TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      next_run_at INTEGER, last_run_at INTEGER, last_status TEXT, last_error TEXT, last_session_id TEXT,
      PRIMARY KEY (project_id, task_id)
    );
    CREATE INDEX IF NOT EXISTS scheduled_task_due ON scheduled_task (next_run_at) WHERE enabled = 1;
    CREATE TABLE IF NOT EXISTS scheduled_task_run (
      run_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL, task_name TEXT NOT NULL,
      trigger TEXT NOT NULL, status TEXT NOT NULL, session_id TEXT, directory TEXT, error TEXT,
      started_at INTEGER NOT NULL, finished_at INTEGER, duration_ms INTEGER
    );
  `);
  addColumn(db, 'scheduled_task_run', 'slot_at', 'INTEGER');
  addColumn(db, 'scheduled_task_run', 'result_pending', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'scheduled_task_run', 'execution_prompt', 'TEXT');
  addColumn(db, 'scheduled_task', 'script_state', 'TEXT');
  addColumn(db, 'scheduled_task', 'legacy_execution', 'TEXT');
  addColumn(db, 'scheduled_task', 'script_dependencies', 'TEXT');
  addColumn(db, 'scheduled_task', 'owner_instance_id', 'TEXT');
  for (const column of ['caller', 'source_snapshot', 'trace', 'logs', 'result', 'skip_reason', 'error_code', 'trigger_id', 'assistant_id', 'event_json']) {
    addColumn(db, 'scheduled_task_run', column, 'TEXT');
  }
  addColumn(db, 'scheduled_task_run', 'error_line', 'INTEGER');
  db.exec(`
    CREATE INDEX IF NOT EXISTS scheduled_task_run_started_desc ON scheduled_task_run (started_at DESC, run_id DESC);
    CREATE INDEX IF NOT EXISTS scheduled_task_run_project_started_desc
      ON scheduled_task_run (project_id, started_at DESC, run_id DESC);
    CREATE INDEX IF NOT EXISTS scheduled_task_run_task_started_desc
      ON scheduled_task_run (task_id, started_at DESC, run_id DESC);
    CREATE INDEX IF NOT EXISTS scheduled_task_run_project_task_started_desc
      ON scheduled_task_run (project_id, task_id, started_at DESC, run_id DESC);
    CREATE INDEX IF NOT EXISTS scheduled_task_run_trigger_started_desc
      ON scheduled_task_run (trigger_id, started_at DESC, run_id DESC) WHERE trigger_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS scheduled_task_run_pending_result ON scheduled_task_run (started_at DESC, run_id DESC)
      WHERE result_pending=1 AND status IN ('success','error');
    CREATE UNIQUE INDEX IF NOT EXISTS scheduled_task_run_scheduled_slot
      ON scheduled_task_run (project_id, task_id, slot_at) WHERE trigger = 'scheduled' AND slot_at IS NOT NULL;
  `);
  const migrate = db.prepare('UPDATE scheduled_task SET execution=?, legacy_execution=?, script_state=?, script_dependencies=? WHERE project_id=? AND task_id=? AND execution=?');
  const indexDependencies = db.prepare('UPDATE scheduled_task SET script_dependencies=? WHERE project_id=? AND task_id=? AND execution=? AND script_dependencies IS NULL');
  for (const row of db.prepare('SELECT * FROM scheduled_task').all<TaskRow>()) {
    try {
      const execution = JSON.parse(row.execution);
      if (execution?.kind === 'script') {
        if (row.script_dependencies === null && typeof execution.source === 'string') {
          indexDependencies.run(JSON.stringify(scanScriptDependencies(execution.source)), row.project_id, row.task_id, row.execution);
        }
        continue;
      }
      const legacy = normalizeExecution(execution);
      if (isScriptExecution(legacy) || !row.project_id) throw invalid('Legacy task requires a project');
      const source = generateLegacyTaskScript(legacy, row.project_id);
      const state = parseJson(row.script_state);
      migrate.run(JSON.stringify({ kind: 'script', source }), JSON.stringify(legacy), JSON.stringify({
        ...(isPlainObject(state) ? state : {}),
        ...(legacy.reuseSession && row.last_session_id ? { lastSessionId: row.last_session_id } : {}),
      }), '[]', row.project_id, row.task_id, row.execution);
    } catch {
      console.warn('[scheduled-tasks] Legacy task could not be migrated');
    }
  }
}

export function isSchedulerEnabled(devMode: boolean, configured = process.env.YURI_SCHEDULER_ENABLED): boolean {
  const value = (configured ?? '').trim().toLowerCase();
  return value ? ['1', 'true'].includes(value) : !devMode;
}

export function makeScheduledTasksService(options: {
  config: GatewayConfigData;
  db: SqliteDb;
  bus: CanonicalEventBusService;
  ports?: AutomationPortsData;
  assistants?: Pick<AssistantsServiceShape, 'reportScheduledTaskResult' | 'linkScheduledTask' | 'unlinkScheduledTask' | 'hasAssistant'>;
  clock?: () => number;
  maxRunMs?: number;
  /** Getter, because the runner's tasks handler depends on this service. Defaults to `ports.scriptRunner`. */
  scriptRunner?: () => ScriptRunner | null;
}) {
  const { config, db, bus, ports = {}, assistants, clock = Date.now, maxRunMs = DEFAULT_MAX_RUN_MS } = options;
  const getScriptRunner = () => (options.scriptRunner ?? ports.scriptRunner)?.() ?? null;
  let swarmCoordinator: ScheduledTaskSwarmCoordinator | null = null;
  const settings = createSettingsStore(config);
  /** Dev hosts keep scheduled execution off by default unless explicitly opted in via YURI_SCHEDULER_ENABLED=1. */
  const schedulerEnabled = isSchedulerEnabled(config.devMode);
  ensureScheduledTaskSchema(db);

  const projects = async () =>
    ports.listProjects
      ? ports.listProjects()
      : localProjects(await settings.read()).map((project) => ({ id: project.id, paths: projectRoots(project) }));
  const requireProject = async (projectId: string) => {
    const project = (await projects()).find((entry) => entry.id === projectId);
    if (!project) throw notFound('project');
    return project;
  };

  const emitChanged = (properties: Record<string, unknown>) =>
    Effect.runPromise(bus.publish({ type: 'yuri:scheduled-tasks-changed', properties, persist: false })).then(
      () => undefined,
    );
  const emitRan = (properties: Record<string, unknown>) =>
    Effect.runPromise(bus.publish({ type: 'yuri:scheduled-task-ran', properties, persist: false })).then(() => undefined);

  const findRow = (projectId: string, taskId: string) =>
    db.prepare('SELECT * FROM scheduled_task WHERE project_id=? AND task_id=?').get<TaskRow>(projectId, taskId);

  /** Task routes without a project id resolve it here; an ambiguous id is refused. */
  const locate = (taskId: string, projectId?: string | null): TaskRow => {
    const rows = projectId != null
      ? [findRow(projectId, taskId)].filter((row): row is TaskRow => Boolean(row))
      : db.prepare('SELECT * FROM scheduled_task WHERE task_id=?').all<TaskRow>(taskId);
    if (!rows.length) throw notFound('scheduled task');
    if (rows.length > 1) throw httpError(409, 'ambiguous_task', 'projectId is required for this task id');
    return rows[0]!;
  };

  const readTask = (row: TaskRow): ScheduledTask => {
    const task = toTask(row);
    if (!ports.hasPluginTool || !isScriptExecution(task.execution) || row.script_dependencies === '[]') return task;
    const saved = parseJson(row.script_dependencies);
    const dependencies = Array.isArray(saved) ? saved as ScriptDependency[] : scanScriptDependencies(task.execution.source);
    const missing = missingScriptDependencies(dependencies, (dependency) =>
      dependency.kind === 'plugin' ? ports.hasPluginTool!(dependency.pluginId, dependency.tool) : undefined);
    return missing.length ? { ...task, missingDependencies: missing } : task;
  };

  /** `undefined` lists every task; `''` lists the global (projectless) script tasks. */
  const list = (projectId?: string) =>
    (projectId !== undefined
      ? db.prepare('SELECT * FROM scheduled_task WHERE project_id=? ORDER BY created_at, task_id').all<TaskRow>(projectId)
      : db.prepare('SELECT * FROM scheduled_task ORDER BY project_id, created_at, task_id').all<TaskRow>()
    ).map((row) => ({ projectId: row.project_id, task: readTask(row) }));

  const listForProject = async (projectId: string) => {
    if (projectId) await requireProject(projectId);
    return list(projectId).map((entry) => entry.task);
  };

  const upsert = async (projectId: string, input: Record<string, unknown>) => {
    if (projectId) await requireProject(projectId);
    const taskId = optionalText(input.id, 'id') ?? `task_${randomUUID()}`;
    const existing = findRow(projectId, taskId);
    const previous = existing ? toTask(existing) : undefined;
    const name = requireText(input.name ?? previous?.name, 'name', 200);
    const enabled = typeof input.enabled === 'boolean' ? input.enabled : (previous?.enabled ?? true);
    const schedule =
      input.schedule === undefined && previous ? previous.schedule : normalizeSchedule(input.schedule, previous?.schedule);
    const prior = existing ? parseJson(existing.execution) as TaskExecution | null : null;
    const previousLegacy = existing ? parseJson(existing.legacy_execution) as SessionTaskExecution | null : null;
    const normalized = input.execution === undefined && prior ? prior : normalizeExecution(input.execution,
      prior && isScriptExecution(prior) ? prior : undefined, previousLegacy ?? (prior && !isScriptExecution(prior) ? prior : undefined));
    // Only the session form needs a project; script tasks may be global.
    if (!projectId && !isScriptExecution(normalized)) throw notFound('project');
    const legacy = !isScriptExecution(normalized) ? normalized : prior && isScriptExecution(prior) && normalized.source === prior.source ? previousLegacy : null;
    const execution = isScriptExecution(normalized) ? normalized : { kind: 'script', source: generateLegacyTaskScript(normalized, projectId) };
    const dependencies = prior && isScriptExecution(prior) && prior.source === execution.source && existing?.script_dependencies != null
      ? existing.script_dependencies : JSON.stringify(scanScriptDependencies(execution.source));
    const assistantID = optionalText(input.assistantID, 'assistantID');
    if (assistantID && !assistants?.hasAssistant(assistantID)) throw notFound('assistant');
    const ownerInstanceId =
      input.ownerInstanceId === undefined
        ? (existing?.owner_instance_id ?? null)
        : (optionalText(input.ownerInstanceId, 'ownerInstanceId', 256) ?? null);
    const now = clock();
    // An unchanged schedule keeps its pending slot; renaming must not postpone a due run.
    const reschedule =
      !previous || previous.enabled !== enabled || JSON.stringify(previous.schedule) !== JSON.stringify(schedule);
    const nextRunAt = !enabled ? null : reschedule ? computeNextRunAt(schedule, now) : previous.state.nextRunAt;
    db.prepare(
      `INSERT INTO scheduled_task(project_id,task_id,name,enabled,schedule,execution,created_at,updated_at,next_run_at,legacy_execution,script_dependencies,owner_instance_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(project_id,task_id) DO UPDATE SET name=excluded.name,enabled=excluded.enabled,
         schedule=excluded.schedule,execution=excluded.execution,updated_at=excluded.updated_at,next_run_at=excluded.next_run_at,
         legacy_execution=excluded.legacy_execution,script_dependencies=excluded.script_dependencies,owner_instance_id=excluded.owner_instance_id`,
    ).run(projectId, taskId, name, enabled ? 1 : 0, JSON.stringify(schedule), JSON.stringify(execution), now, now, nextRunAt, legacy ? JSON.stringify(legacy) : null, dependencies, ownerInstanceId);
    if (assistantID) assistants!.linkScheduledTask(assistantID, projectId, taskId);
    await emitChanged({ projectId, taskId, change: previous ? 'updated' : 'created' });
    if (swarmCoordinator?.onTaskUpserted) {
      await Promise.resolve(
        swarmCoordinator.onTaskUpserted({
          projectId,
          taskId,
          updatedAt: now,
          enabled,
          name,
          schedule,
          ownerInstanceId,
        }),
      ).catch(() => undefined);
    }
    return {
      created: !previous,
      task: readTask(findRow(projectId, taskId)!),
      tasks: list(projectId).map((e) => e.task),
      schedulerSynced: true,
    };
  };

  const patch = async (taskId: string, input: Record<string, unknown>, projectId?: string | null) => {
    const row = locate(taskId, projectId);
    const { projectId: _ignored, id: _id, ...changes } = input;
    return upsert(row.project_id, { ...changes, id: row.task_id });
  };

  const remove = async (taskId: string, projectId?: string | null) => {
    const row = locate(taskId, projectId);
    db.transaction(() => {
      db.prepare('DELETE FROM scheduled_task WHERE project_id=? AND task_id=?').run(row.project_id, row.task_id);
      assistants?.unlinkScheduledTask(row.project_id, row.task_id);
    });
    await emitChanged({ projectId: row.project_id, taskId: row.task_id, change: 'deleted' });
    return {
      deleted: true,
      projectId: row.project_id,
      tasks: list(row.project_id).map((e) => e.task),
      schedulerSynced: true,
    };
  };

  const setEnabled = (taskId: string, enabled: boolean, projectId?: string | null) =>
    patch(taskId, { enabled }, projectId);

  const findRun = (runId: string) => db.prepare('SELECT * FROM scheduled_task_run WHERE run_id=?').get<RunRow>(runId);

  const acknowledgeResult = (runId: string) => {
    db.prepare("UPDATE scheduled_task_run SET result_pending=0 WHERE run_id=? AND status IN ('success','error')").run(runId);
  };

  const reviewSummary = (row: Pick<RunRow, 'result' | 'trace'>) => {
    const result = parseJson(row.result);
    if (isPlainObject(result) && typeof result.outputSummary === 'string') return result.outputSummary.slice(0, 1200);
    if (result != null) return (typeof result === 'string' ? result : row.result)?.slice(0, 1200);
    // A script may await a worker without returning its result. Never forward raw trace arguments.
    const trace = parseJson(row.trace);
    if (Array.isArray(trace)) for (let i = trace.length - 1; i >= 0; i--) {
      const call = trace[i];
      if (!call?.ok || !['sessions.create', 'sessions.prompt', 'sessions.wait', 'sessions.command'].includes(call.name)) continue;
      const value = parseJson(call.result);
      if (isPlainObject(value) && typeof value.outputSummary === 'string') return value.outputSummary.slice(0, 1200);
    }
    return undefined;
  };

  const reportResult = async (runId: string) => {
    const row = findRun(runId);
    if (!row) return;
    const previousReview = () => {
      const prior = db.prepare(`SELECT status, error, result, trace FROM scheduled_task_run
        WHERE project_id=? AND task_id=? AND status IN ('success','error') AND started_at<=? AND run_id<>?
        ORDER BY started_at DESC, rowid DESC LIMIT 1`).get<Pick<RunRow, 'status' | 'error' | 'result' | 'trace'>>(
          row.project_id, row.task_id, row.started_at, runId);
      return prior ? { status: prior.status, summary: prior.error?.slice(0, 1200) || reviewSummary(prior) } : undefined;
    };
    const handled = await assistants?.reportScheduledTaskResult({ ...toRun(row), prompt: row.execution_prompt, outputSummary: reviewSummary(row), previousReview }).catch(() => false);
    if (handled) acknowledgeResult(runId);
  };

  const scriptRunStore = makeScriptRunStore(db, { bus, clock, onFinished: reportResult });

  /** Records a run that never reached the runner (`skipped` for overlap, `error` when it could not start). */
  const recordTerminalScriptRun = async (
    row: TaskRow,
    task: ScheduledTask,
    trigger: 'manual' | 'scheduled',
    slotAt: number | null,
    outcome: { status: 'skipped'; skipReason: string } | { status: 'error'; code: string; error: string },
  ) => {
    const runId = `run_${randomUUID()}`;
    const now = clock();
    const error = outcome.status === 'error' ? outcome.error.slice(0, 2000) : null;
    const claimed = db
      .prepare(
        `INSERT OR IGNORE INTO scheduled_task_run
           (run_id,project_id,task_id,task_name,trigger,status,error,started_at,finished_at,duration_ms,slot_at,
            result_pending,caller,source_snapshot,skip_reason,execution_prompt,error_code)
         VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?)`,
      )
      .run(
        runId,
        row.project_id,
        row.task_id,
        task.name,
        trigger,
        outcome.status,
        error,
        now,
        now,
        slotAt,
        outcome.status === 'error' ? 1 : 0,
        JSON.stringify({ kind: 'user' }),
        (task.execution as ScriptTaskExecution).source,
        outcome.status === 'skipped' ? outcome.skipReason : null,
        task.execution.prompt ?? null,
        outcome.status === 'error' ? outcome.code : null,
      ).changes;
    if (!claimed) return null;
    // A skipped overlap must not overwrite the status of the run that is still going.
    if (outcome.status === 'error') {
      db.prepare('UPDATE scheduled_task SET last_run_at=?, last_status=?, last_error=? WHERE project_id=? AND task_id=?').run(
        now,
        'error',
        error,
        row.project_id,
        row.task_id,
      );
    }
    await emitRan({
      projectId: row.project_id,
      taskId: row.task_id,
      runId,
      ranAt: now,
      status: outcome.status,
      ...(error ? { error } : {}),
    });
    if (outcome.status === 'error') await reportResult(runId);
    return toRun(findRun(runId)!);
  };

  /**
   * Dispatches a script task through the runner and returns once the run is recorded as `running`
   * (completion is persisted by the run store). Manual overlap throws `httpError(409, 'already_running')`,
   * preserving the schedule API's conflict response.
   */
  const runScriptTask = async (row: TaskRow, trigger: 'manual' | 'scheduled', slotAt: number | null) => {
    const task = toTask(row);
    const execution = task.execution as ScriptTaskExecution;
    const runner = getScriptRunner();
    if (!runner) {
      return recordTerminalScriptRun(row, task, trigger, slotAt, {
        status: 'error',
        code: 'runtime_unavailable',
        error: 'Script runtime is unavailable',
      });
    }
    try {
      const handle = await runner.start({
        source: execution.source,
        name: task.name,
        trigger,
        caller: { kind: 'user' },
        task: { taskId: row.task_id, projectId: row.project_id, name: task.name },
        ...(row.legacy_execution ? { timeoutMs: maxRunMs } : {}),
        ...(slotAt !== null ? { scheduledAt: slotAt } : {}),
      });
      handle.done.catch(() => undefined);
      const started = findRun(handle.runId);
      return started ? toRun(started) : null;
    } catch (error) {
      if (error instanceof ScriptRunnerError && error.code === 'overlap') {
        if (trigger === 'manual') throw httpError(409, 'already_running', 'Schedule already running');
        return recordTerminalScriptRun(row, task, trigger, slotAt, { status: 'skipped', skipReason: 'overlap' });
      }
      return recordTerminalScriptRun(row, task, trigger, slotAt, { status: 'error', code: 'start_failed', error: errorMessage(error) });
    }
  };

  const run = async (row: TaskRow, trigger: 'manual' | 'scheduled', slotAt: number | null = null) => {
    const execution = parseJson(row.execution) as TaskExecution | null;
    if (!execution || !isScriptExecution(execution)) {
      throw httpError(503, 'task_migration_required', 'Scheduled task could not be migrated');
    }
    return runScriptTask(row, trigger, slotAt);
  };

  const runNow = async (taskId: string, projectId?: string | null) => {
    const row = locate(taskId, projectId);
    const result = await run(row, 'manual');
    const task = findRow(row.project_id, row.task_id);
    return {
      ok: result?.status !== 'error',
      projectId: row.project_id,
      run: result,
      sessionId: result?.sessionId ?? null,
      task: task ? toTask(task) : null,
    };
  };

  /** Fires every due slot once. Exposed so tests drive time without timers. */
  const tick = async () => {
    if (!schedulerEnabled) return;
    const now = clock();
    const due = db
      .prepare('SELECT * FROM scheduled_task WHERE enabled=1 AND next_run_at IS NOT NULL AND next_run_at<=? ORDER BY next_run_at LIMIT 50')
      .all<TaskRow>(now);
    await Promise.all(
      due.map(async (row) => {
        const slot = row.next_run_at!;
        const claim = db
          .prepare('UPDATE scheduled_task SET next_run_at=? WHERE project_id=? AND task_id=? AND next_run_at=?')
          .run(computeNextRunAt(JSON.parse(row.schedule), now), row.project_id, row.task_id, slot);
        // Another process already advanced this slot, so it owns the occurrence.
        if (!claim.changes) return;
        const activeCoordinator = swarmCoordinator;
        const scheduleRevision = String(row.updated_at);
        const scheduledInstant = new Date(slot).toISOString();
        if (activeCoordinator) {
          let decision: Awaited<ReturnType<ScheduledTaskSwarmCoordinator['claimScheduledSlot']>>;
          try {
            decision = await activeCoordinator.claimScheduledSlot({
              projectId: row.project_id,
              taskId: row.task_id,
              scheduleRevision,
              scheduledInstant,
              slotAt: slot,
              ownerInstanceId: row.owner_instance_id ?? null,
            });
          } catch {
            decision = { action: 'defer_unknown', reason: 'coordinator_error' };
          }
          if (decision.action === 'skip_deduplicated') {
            return;
          }
          if (decision.action === 'defer_unknown') {
            await recordTerminalScriptRun(row, toTask(row), 'scheduled', slot, {
              status: 'skipped',
              skipReason: decision.reason ?? 'swarm_authority_unknown',
            }).catch(() => undefined);
            return;
          }
        }
        await run(row, 'scheduled', slot)
          .then(async (startedRun) => {
            if (!activeCoordinator?.onRunSettled || !startedRun) return;
            await Promise.resolve(
              activeCoordinator.onRunSettled({
                projectId: row.project_id,
                taskId: row.task_id,
                scheduleRevision,
                scheduledInstant,
                runId: startedRun.id,
                status: startedRun.status === 'error' ? 'failed' : 'completed',
                error: startedRun.error ?? null,
              }),
            ).catch(() => undefined);
          })
          .catch(async (error) => {
            const message = errorMessage(error);
            db.prepare("UPDATE scheduled_task SET last_status='error', last_error=? WHERE project_id=? AND task_id=?").run(
              message.slice(0, 2000),
              row.project_id,
              row.task_id,
            );
            if (activeCoordinator?.onRunSettled) {
              await Promise.resolve(
                activeCoordinator.onRunSettled({
                  projectId: row.project_id,
                  taskId: row.task_id,
                  scheduleRevision,
                  scheduledInstant,
                  runId: '',
                  status: 'failed',
                  error: message.slice(0, 500),
                }),
              ).catch(() => undefined);
            }
          });
      }),
    );
  };

  /** Slots missed while the host was down are skipped rather than replayed. */
  const resume = () => {
    if (!schedulerEnabled) return;
    const now = clock();
    for (const row of db.prepare('SELECT * FROM scheduled_task WHERE enabled=1').all<TaskRow>()) {
      if (row.next_run_at !== null && row.next_run_at > now) continue;
      db.prepare('UPDATE scheduled_task SET next_run_at=? WHERE project_id=? AND task_id=?').run(
        computeNextRunAt(JSON.parse(row.schedule), now),
        row.project_id,
        row.task_id,
      );
    }
  };

  const queryRuns = (query: RunQuery, pendingOnly: boolean) => {
    const limit = query.limit == null || query.limit === '' ? DEFAULT_LIMIT : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1) throw invalid('Invalid limit', 'limit');
    const size = Math.min(MAX_LIMIT, limit);
    const filters: string[] = [];
    const params: unknown[] = [];
    if (pendingOnly) filters.push("result_pending=1 AND status IN ('success','error')");
    const projectId = typeof query.projectId === 'string' ? query.projectId.trim() : null;
    const taskId = typeof query.taskId === 'string' ? query.taskId.trim() : '';
    const triggerId = typeof query.triggerId === 'string' ? query.triggerId.trim() : '';
    const assistantId = typeof query.assistantId === 'string' ? query.assistantId.trim() : '';
    if (triggerId) {
      filters.push('trigger_id=?');
      params.push(triggerId);
      if (assistantId) {
        filters.push('assistant_id=?');
        params.push(assistantId);
      }
    } else {
      // Assistant trigger runs live in the same run table so `/api/yuri/scripts/runs/:id` works uniformly,
      // but stay out of scheduled-task history unless queried explicitly by `triggerId`.
      filters.push('trigger_id IS NULL');
      // Adhoc script runs (session/assistant one-offs and editor dry-runs) stay queryable by `runId`
      // without appearing in scheduled-task history.
      filters.push("trigger<>'adhoc'");
    }
    if (projectId !== null) {
      filters.push('project_id=?');
      params.push(projectId);
    }
    if (taskId) {
      filters.push('task_id=?');
      params.push(taskId);
    }
    if (query.before) {
      const cursor = decodeCursor(query.before);
      filters.push('(started_at < ? OR (started_at = ? AND run_id < ?))');
      params.push(cursor.startedAt, cursor.startedAt, cursor.runID);
    }
    const rows = db
      .prepare(
        `SELECT * FROM scheduled_task_run ${filters.length ? `WHERE ${filters.join(' AND ')}` : ''}
         ORDER BY started_at DESC, run_id DESC LIMIT ?`,
      )
      .all<RunRow>(...params, size + 1);
    const page = rows.slice(0, size);
    const hasMore = rows.length > size;
    return {
      runs: page.map((row) =>
        pendingOnly ? { ...toRun(row), prompt: row.execution_prompt } : toRun(row, query.detail === true),
      ),
      nextCursor: hasMore ? encodeCursor(page[page.length - 1]!) : null,
      complete: !hasMore,
    };
  };

  /** One run with script detail (`trace`, `logs`, `sourceSnapshot`), or `null` when unknown. */
  const getRun = (runId: string) => {
    const row = findRun(runId);
    return row ? toRun(row, true) : null;
  };

  /** `false` when the run is unknown, not a script run, already finished, or the runner no longer owns it. */
  const cancelRun = (runId: string): boolean => {
    const row = findRun(runId);
    if (!row || row.status !== 'running' || !isScriptRun(row)) return false;
    return getScriptRunner()?.cancel(runId) ?? false;
  };

  const status = () => {
    const tasks = list();
    const enabled = tasks.filter((entry) => entry.task.enabled).length;
    const running = tasks.filter((entry) => entry.task.state.lastStatus === 'running').length;
    return {
      schedulerEnabled,
      ...(schedulerEnabled ? {} : { disabledReason: 'dev_mode' }),
      nativeAutomationsDisabled: config.disableOpenCodeNativeAutomations,
      executionAvailable: Boolean(getScriptRunner()),
      hasEnabledScheduledTasks: enabled > 0,
      hasRunningScheduledTasks: running > 0,
      enabledScheduledTasksCount: enabled,
      runningScheduledTasksCount: running,
    };
  };

  /**
   * Tool entry for the managed OpenCode runtime. Fails closed without the host token,
   * and the project comes from the session's real directory, never from tool input.
   */
  const managedTool = async (token: string | null, body: Record<string, unknown>) => {
    const expected = ports.managedToolToken;
    const given = Buffer.from(token ?? '');
    if (!expected || given.length !== Buffer.byteLength(expected) || !timingSafeEqual(given, Buffer.from(expected))) {
      throw httpError(403, 'forbidden', 'Managed tool authentication failed');
    }
    const onlyKeys = (value: Record<string, unknown>, allowed: string[], field: string) => {
      if (Object.keys(value).some((key) => !allowed.includes(key))) throw invalid(`${field} has unsupported fields`, field);
    };
    onlyKeys(body, ['operation', 'context', 'input'], 'body');
    const { operation, context, input = {} } = body;
    if (!['list', 'create', 'update', 'delete', 'run'].includes(operation as string)) {
      throw invalid('Unsupported operation', 'operation');
    }
    if (!isPlainObject(context) || !isPlainObject(input)) throw invalid('context and input must be objects');
    const sessionID = requireText(context.sessionID, 'context.sessionID');
    const messageID = requireText(context.messageID, 'context.messageID');
    const directory = requireText(context.directory, 'context.directory', 4096);
    if (!ports.upstream) throw httpError(503, 'runtime_unavailable', 'OpenCode is unavailable');

    const session = await ports.upstream(`/api/session/${encodeURIComponent(sessionID)}`, { directory });
    const info = (session.body as any)?.data ?? session.body;
    const sessionDirectory = info?.location?.directory ?? info?.directory;
    if (!session.ok || info?.id !== sessionID || typeof sessionDirectory !== 'string') {
      throw httpError(502, 'invalid_session_context', 'OpenCode returned invalid session context');
    }
    if (path.resolve(sessionDirectory) !== path.resolve(directory)) {
      throw invalid('Session directory does not match the requested context', 'context.directory');
    }
    const target = path.resolve(sessionDirectory);
    // The most specific project root wins when projects nest.
    const project = (await projects())
      .flatMap((entry) => entry.paths.map((root) => ({ id: entry.id, root: path.resolve(root) })))
      .filter(({ root }) => target === root || target.startsWith(`${root}${path.sep}`))
      .sort((a, b) => b.root.length - a.root.length)[0];
    if (!project) throw httpError(404, 'project_not_found', 'No configured project contains this session directory');

    if (operation === 'list') {
      onlyKeys(input, [], 'input');
      return { status: 200, body: { projectId: project.id, tasks: await listForProject(project.id) } };
    }
    if (operation === 'delete' || operation === 'run') {
      onlyKeys(input, ['taskId'], 'input');
      const taskId = requireText(input.taskId, 'input.taskId');
      return {
        status: 200,
        body: operation === 'delete' ? await remove(taskId, project.id) : await runNow(taskId, project.id),
      };
    }
    const fields = ['name', 'enabled', 'schedule', 'execution'];
    if (operation === 'update') {
      onlyKeys(input, ['taskId', ...fields], 'input');
      const { taskId, ...changes } = input;
      const result = await patch(requireText(taskId, 'input.taskId'), changes, project.id);
      return { status: 200, body: { projectId: project.id, ...result } };
    }
    onlyKeys(input, fields, 'input');
    const messages = await ports.upstream(`/api/session/${encodeURIComponent(sessionID)}/message`, { directory });
    const rows = (messages.body as any)?.data ?? messages.body;
    if (!messages.ok || !Array.isArray(rows)) throw httpError(502, 'invalid_message_context');
    const message = rows.map((item: any) => item?.info ?? item).find((item: any) => item?.id === messageID);
    if (!message) throw invalid('context.messageID is not part of this session', 'context.messageID');
    const defaults = message.model ?? message;
    const execution = isPlainObject(input.execution) ? input.execution : {};
    const result = await upsert(project.id, {
      ...input,
      execution: {
        ...execution,
        providerID: execution.providerID || defaults.providerID,
        modelID: execution.modelID || defaults.modelID || defaults.id,
        agent: execution.agent || message.agent,
        variant: execution.variant || defaults.variant,
      },
    });
    return { status: 201, body: { projectId: project.id, ...result } };
  };

  return {
    schedulerEnabled,
    list,
    listForProject,
    get: (taskId: string, projectId?: string | null) => {
      const row = locate(taskId, projectId);
      return { projectId: row.project_id, task: readTask(row) };
    },
    upsert,
    patch,
    remove,
    setEnabled,
    runNow,
    tick,
    resume,
    listRuns: (query: RunQuery = {}) => queryRuns(query, false),
    sessionTaskKeys: (sessionIds: readonly string[]) => {
      const rows = db.prepare(`SELECT session_id, project_id, task_id FROM scheduled_task_run
        WHERE session_id IN (SELECT value FROM json_each(?)) AND task_id <> '' ORDER BY started_at`).all<{ session_id: string; project_id: string; task_id: string }>(JSON.stringify(sessionIds));
      return new Map(rows.map(row => [row.session_id, JSON.stringify([row.project_id, row.task_id])]));
    },
    listPendingResults: (query: RunQuery = {}) => queryRuns(query, true),
    getRun,
    cancelRun,
    scriptRunStore,
    recoverInterruptedScriptRuns: () => scriptRunStore.recoverInterrupted(),
    acknowledgeResult,
    status,
    managedTool,
    setSwarmCoordinator: (coordinator: ScheduledTaskSwarmCoordinator | null) => {
      swarmCoordinator = coordinator;
    },
    getSwarmCoordinator: () => swarmCoordinator,
  };
}

export type ScheduledTasksServiceShape = ReturnType<typeof makeScheduledTasksService>;

export class ScheduledTasksService extends Context.Service<ScheduledTasksService, ScheduledTasksServiceShape>()(
  '@yuriai/gateway/ScheduledTasksService',
) {}

export const ScheduledTasksServiceLive = Layer.effect(
  ScheduledTasksService,
  Effect.gen(function* () {
    const config = yield* GatewayConfig;
    const sqlite = yield* SqliteManager;
    const bus = yield* CanonicalEventBus;
    const ports = yield* AutomationPorts;
    const assistants = yield* AssistantsService;
    const db = yield* sqlite.open(config.scheduledTasksDbPath);
    const service = makeScheduledTasksService({ config, db, bus, ports, assistants });
    yield* Effect.promise(() =>
      service.recoverInterruptedScriptRuns().catch(() => {
        console.warn('[scheduled-tasks] script run recovery failed');
        return 0;
      }),
    );
    if (service.schedulerEnabled) {
      service.resume();
      yield* Effect.promise(() => service.tick().catch(() => console.warn('[scheduled-tasks] tick failed'))).pipe(
        Effect.repeat(Schedule.spaced('1 second')),
        Effect.forkScoped,
      );
    }
    return service;
  }),
);
