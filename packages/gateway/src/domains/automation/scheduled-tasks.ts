import { guard } from 'radashi';
import { errorMessage } from '../../core/values.ts';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import cronParser from 'cron-parser';

const { parseExpression } = cronParser;
import { Context, Effect, Layer, Schedule, Stream } from 'effect';
import { GatewayConfig, type GatewayConfigData } from '../../core/config.ts';
import { CanonicalEventBus, type CanonicalEventBusService } from '../../core/event-bus.ts';
import { SqliteManager, type SqliteDb } from '../../core/sqlite.ts';
import type { CanonicalEvent } from '../../core/types.ts';
import { createSettingsStore, localProjects, projectRoots } from '../config/settings-store.ts';
import { AssistantsService, type AssistantsServiceShape } from '../assistants/service.ts';
import { addColumn, httpError, invalid, isPlainObject, notFound, optionalText, requireText } from '../assistants/support.ts';
import { AutomationPorts, type AutomationPortsData } from './ports.ts';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;
const PROMPT_MAX = 100_000;
export const DEFAULT_MAX_RUN_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_SETTLEMENT_POLL_MS = 2_000;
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

export interface ScheduledTaskExecutorStartInput {
  readonly projectId: string;
  readonly directory: string;
  readonly runId: string;
  readonly task: ScheduledTask;
  readonly reuseSession: boolean;
  readonly lastSessionId: string | null;
}

export interface ScheduledTaskExecutorResult {
  readonly sessionId: string;
  readonly status?: 'success' | 'error';
  readonly error?: string;
}

export interface ScheduledTaskSessionExecutor {
  readonly start: (input: ScheduledTaskExecutorStartInput) => Promise<ScheduledTaskExecutorResult>;
}

declare module './ports.ts' {
  interface AutomationPortsData {
    readonly sessionExecutor?: ScheduledTaskSessionExecutor;
    readonly checkSessionState?: (input: {
      sessionId: string;
      projectPath?: string;
    }) => Promise<ScheduledTaskSessionState | null>;
  }
}

export type TaskSchedule =
  | { kind: 'daily'; times: string[]; timezone: string }
  | { kind: 'weekly'; times: string[]; weekdays: number[]; timezone: string }
  | { kind: 'once'; date: string; time: string; timezone: string }
  | { kind: 'cron'; cron: string; timezone: string };

export interface TaskExecution {
  prompt: string;
  providerID: string;
  modelID: string;
  agent?: string;
  variant?: string;
  goalEnabled?: boolean;
  reuseSession?: boolean;
}

export interface ScheduledTask {
  id: string;
  name: string;
  enabled: boolean;
  schedule: TaskSchedule;
  execution: TaskExecution;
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

interface TaskRow {
  project_id: string;
  task_id: string;
  name: string;
  enabled: number;
  schedule: string;
  execution: string;
  created_at: number;
  updated_at: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_status: string | null;
  last_error: string | null;
  last_session_id: string | null;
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

function normalizeExecution(value: unknown, existing?: TaskExecution): TaskExecution {
  if (!isPlainObject(value)) throw invalid('execution is required', 'execution');
  const merged: Record<string, unknown> = { ...existing, ...value };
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

export function parseScheduledCommandPrompt(prompt: string): { command: string; arguments: string } | null {
  if (typeof prompt !== 'string') return null;
  const trimmed = prompt.trim();
  if (!trimmed.startsWith('/')) return null;
  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? '';
  const [head, ...tail] = firstLine.split(/\s+/);
  const commandName = (head ?? '').slice(1).trim();
  if (!commandName) return null;
  return {
    command: commandName,
    arguments: tail.join(' ').trim(),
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

function readSessionStatusType(properties: Record<string, unknown>): string | null {
  const nested = isPlainObject(properties.data) ? properties.data : undefined;
  const candidates = [properties.status, properties.info, nested?.status, nested?.info];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().toLowerCase();
    if (isPlainObject(candidate) && typeof candidate.type === 'string' && candidate.type.trim()) {
      return candidate.type.trim().toLowerCase();
    }
  }
  return null;
}

function classifyUpstreamMessageTail(messages: unknown[]): ScheduledTaskSessionState {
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
  execution: JSON.parse(row.execution),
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

/** Public run shape never carries the private prompt. */
const toRun = (row: RunRow) => ({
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
  db.exec(`
    CREATE INDEX IF NOT EXISTS scheduled_task_run_started_desc ON scheduled_task_run (started_at DESC, run_id DESC);
    CREATE INDEX IF NOT EXISTS scheduled_task_run_project_started_desc
      ON scheduled_task_run (project_id, started_at DESC, run_id DESC);
    CREATE INDEX IF NOT EXISTS scheduled_task_run_task_started_desc
      ON scheduled_task_run (task_id, started_at DESC, run_id DESC);
    CREATE INDEX IF NOT EXISTS scheduled_task_run_project_task_started_desc
      ON scheduled_task_run (project_id, task_id, started_at DESC, run_id DESC);
    CREATE INDEX IF NOT EXISTS scheduled_task_run_pending_result ON scheduled_task_run (started_at DESC, run_id DESC)
      WHERE result_pending=1 AND status IN ('success','error');
    CREATE UNIQUE INDEX IF NOT EXISTS scheduled_task_run_scheduled_slot
      ON scheduled_task_run (project_id, task_id, slot_at) WHERE trigger = 'scheduled' AND slot_at IS NOT NULL;
  `);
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
  assistants?: Pick<AssistantsServiceShape, 'reportScheduledTaskResult' | 'linkScheduledTask' | 'hasAssistant'>;
  clock?: () => number;
  maxRunMs?: number;
}) {
  const { config, db, bus, ports = {}, assistants, clock = Date.now, maxRunMs = DEFAULT_MAX_RUN_MS } = options;
  const settings = createSettingsStore(config);
  const inFlight = new Set<string>();
  const settlingRuns = new Set<string>();
  const parentBySession = new Map<string, string>();
  const activeSessions = new Set<string>();
  const pendingSettlement = new Map<string, { status: 'success' | 'error'; error: string | null }>();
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
    const rows = projectId
      ? [findRow(projectId, taskId)].filter((row): row is TaskRow => Boolean(row))
      : db.prepare('SELECT * FROM scheduled_task WHERE task_id=?').all<TaskRow>(taskId);
    if (!rows.length) throw notFound('scheduled task');
    if (rows.length > 1) throw httpError(409, 'ambiguous_task', 'projectId is required for this task id');
    return rows[0]!;
  };

  const list = (projectId?: string) =>
    (projectId
      ? db.prepare('SELECT * FROM scheduled_task WHERE project_id=? ORDER BY created_at, task_id').all<TaskRow>(projectId)
      : db.prepare('SELECT * FROM scheduled_task ORDER BY project_id, created_at, task_id').all<TaskRow>()
    ).map((row) => ({ projectId: row.project_id, task: toTask(row) }));

  const listForProject = async (projectId: string) => {
    await requireProject(projectId);
    return list(projectId).map((entry) => entry.task);
  };

  const upsert = async (projectId: string, input: Record<string, unknown>) => {
    await requireProject(projectId);
    const taskId = optionalText(input.id, 'id') ?? `task_${randomUUID()}`;
    const existing = findRow(projectId, taskId);
    const previous = existing ? toTask(existing) : undefined;
    const name = requireText(input.name ?? previous?.name, 'name', 200);
    const enabled = typeof input.enabled === 'boolean' ? input.enabled : (previous?.enabled ?? true);
    const schedule =
      input.schedule === undefined && previous ? previous.schedule : normalizeSchedule(input.schedule, previous?.schedule);
    const execution =
      input.execution === undefined && previous ? previous.execution : normalizeExecution(input.execution, previous?.execution);
    const assistantID = optionalText(input.assistantID, 'assistantID');
    if (assistantID && !assistants?.hasAssistant(assistantID)) throw notFound('assistant');
    const now = clock();
    // An unchanged schedule keeps its pending slot; renaming must not postpone a due run.
    const reschedule =
      !previous || previous.enabled !== enabled || JSON.stringify(previous.schedule) !== JSON.stringify(schedule);
    const nextRunAt = !enabled ? null : reschedule ? computeNextRunAt(schedule, now) : previous.state.nextRunAt;
    db.prepare(
      `INSERT INTO scheduled_task(project_id,task_id,name,enabled,schedule,execution,created_at,updated_at,next_run_at)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(project_id,task_id) DO UPDATE SET name=excluded.name,enabled=excluded.enabled,
         schedule=excluded.schedule,execution=excluded.execution,updated_at=excluded.updated_at,next_run_at=excluded.next_run_at`,
    ).run(projectId, taskId, name, enabled ? 1 : 0, JSON.stringify(schedule), JSON.stringify(execution), now, now, nextRunAt);
    if (assistantID) assistants!.linkScheduledTask(assistantID, projectId, taskId);
    await emitChanged({ projectId, taskId, change: previous ? 'updated' : 'created' });
    return {
      created: !previous,
      task: toTask(findRow(projectId, taskId)!),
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
    db.prepare('DELETE FROM scheduled_task WHERE project_id=? AND task_id=?').run(row.project_id, row.task_id);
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

  const finishRun = async (runId: string, status: 'success' | 'error', error?: string | null) => {
    const finishedAt = clock();
    const message = status === 'error' ? (error?.trim().slice(0, 2000) || 'Unknown error') : null;
    const changed = db
      .prepare(
        `UPDATE scheduled_task_run SET status=?, error=?, finished_at=?, duration_ms=MAX(0, ? - started_at), result_pending=1
         WHERE run_id=? AND status='running'`,
      )
      .run(status, message, finishedAt, finishedAt, runId).changes;
    if (!changed) return null;
    const row = findRun(runId)!;
    db.prepare(
      `UPDATE scheduled_task
       SET last_status=?, last_error=?, last_run_at=COALESCE(last_run_at, ?), last_session_id=COALESCE(?, last_session_id), updated_at=?
       WHERE project_id=? AND task_id=?`,
    ).run(status, message, row.started_at, row.session_id, finishedAt, row.project_id, row.task_id);
    if (row.session_id) {
      pendingSettlement.delete(row.session_id);
      activeSessions.delete(row.session_id);
    }
    await emitRan({
      projectId: row.project_id,
      taskId: row.task_id,
      runId,
      ranAt: finishedAt,
      status,
      ...(row.session_id ? { sessionId: row.session_id } : {}),
      ...(message ? { error: message } : {}),
    });
    // The result stays pending until a linked assistant has durably accepted it.
    const handled = await assistants
      ?.reportScheduledTaskResult({ ...toRun(row), prompt: row.execution_prompt })
      .catch(() => false);
    if (handled) acknowledgeResult(runId);
    return toRun(findRun(runId)!);
  };

  const run = async (row: TaskRow, trigger: 'manual' | 'scheduled', slotAt: number | null = null) => {
    const executor = ports.sessionExecutor ?? ports.executor;
    if (!executor) throw httpError(503, 'executor_unavailable', 'Scheduled task execution is unavailable');
    const key = JSON.stringify([row.project_id, row.task_id]);
    if (inFlight.has(key)) throw httpError(409, 'already_running', 'Schedule already running');
    inFlight.add(key);
    try {
      const project = await requireProject(row.project_id);
      const task = toTask(row);
      const directory = project.paths[0] ?? null;
      if (!directory) throw httpError(409, 'project_directory_missing', 'Project has no directory');
      const runId = `run_${randomUUID()}`;
      const startedAt = clock();
      // The unique scheduled slot is the cross-process claim.
      const claimed = db
        .prepare(
          `INSERT OR IGNORE INTO scheduled_task_run
             (run_id,project_id,task_id,task_name,trigger,status,directory,started_at,slot_at,result_pending,execution_prompt)
           VALUES (?,?,?,?,?,'running',?,?,?,1,?)`,
        )
        .run(runId, row.project_id, row.task_id, task.name, trigger, directory, startedAt, slotAt, task.execution.prompt).changes;
      if (!claimed) return null;
      db.prepare(
        "UPDATE scheduled_task SET last_run_at=?, last_status='running', last_error=NULL WHERE project_id=? AND task_id=?",
      ).run(startedAt, row.project_id, row.task_id);
      await emitRan({
        projectId: row.project_id,
        taskId: row.task_id,
        runId,
        ranAt: startedAt,
        status: 'running',
      });
      try {
        const startInput: ScheduledTaskExecutorStartInput = {
          projectId: row.project_id,
          directory,
          runId,
          task,
          reuseSession: task.execution.reuseSession === true,
          lastSessionId: task.state.lastSessionId,
        };
        const started = await executor.start(startInput);
        if (started.sessionId) {
          db.prepare('UPDATE scheduled_task_run SET session_id=? WHERE run_id=?').run(started.sessionId, runId);
          db.prepare('UPDATE scheduled_task SET last_session_id=? WHERE project_id=? AND task_id=?').run(
            started.sessionId,
            row.project_id,
            row.task_id,
          );
        }
        if (started.status) await finishRun(runId, started.status, started.error);
      } catch (error) {
        await finishRun(runId, 'error', errorMessage(error));
      }
      return toRun(findRun(runId)!);
    } finally {
      inFlight.delete(key);
    }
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
        await run(row, 'scheduled', slot).catch((error) => {
          const message = errorMessage(error);
          db.prepare("UPDATE scheduled_task SET last_status='error', last_error=? WHERE project_id=? AND task_id=?").run(
            message.slice(0, 2000),
            row.project_id,
            row.task_id,
          );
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

  const isDescendantOf = (sessionId: string, ancestorId: string): boolean => {
    let current = parentBySession.get(sessionId);
    const seen = new Set<string>([sessionId]);
    while (current) {
      if (current === ancestorId) return true;
      if (seen.has(current)) return false;
      seen.add(current);
      current = parentBySession.get(current);
    }
    return false;
  };

  const hasTrackedActiveDescendant = (rootSessionId: string): boolean => {
    for (const activeId of activeSessions) {
      if (activeId !== rootSessionId && isDescendantOf(activeId, rootSessionId)) return true;
    }
    return false;
  };

  const ancestorsOf = (sessionId: string): string[] => {
    const ancestors: string[] = [];
    let current = parentBySession.get(sessionId);
    const seen = new Set<string>([sessionId]);
    while (current && !seen.has(current)) {
      seen.add(current);
      ancestors.push(current);
      current = parentBySession.get(current);
    }
    return ancestors;
  };

  const checkUpstreamFamilyBusy = async (
    rootSessionId: string,
    directory?: string,
    includeSelf = true,
  ): Promise<'busy' | 'clear' | 'unavailable'> => {
    if (!ports.upstream) return 'unavailable';
    try {
      const activeRes = await ports.upstream('/api/session/active', { directory });
      if (!activeRes.ok) return 'unavailable';
      const raw =
        isPlainObject(activeRes.body) && isPlainObject(activeRes.body.data)
          ? activeRes.body.data
          : isPlainObject(activeRes.body)
            ? activeRes.body
            : null;
      if (!raw) return 'unavailable';
      if (includeSelf && Object.prototype.hasOwnProperty.call(raw, rootSessionId)) return 'busy';
      const activeIds = Object.keys(raw).filter((id) => id !== rootSessionId);
      for (const activeId of activeIds) {
        let current: string | null = activeId;
        const seen = new Set<string>();
        while (current) {
          if (current === rootSessionId) return 'busy';
          if (seen.has(current)) return 'busy';
          seen.add(current);
          const cached = parentBySession.get(current);
          if (cached) {
            current = cached;
            continue;
          }
          const sessionRes = await ports.upstream(`/api/session/${encodeURIComponent(current)}`, { directory });
          const info =
            isPlainObject(sessionRes.body) && isPlainObject(sessionRes.body.data)
              ? sessionRes.body.data
              : isPlainObject(sessionRes.body)
                ? sessionRes.body
                : null;
          if (!sessionRes.ok || !info || info.id !== current) return 'busy';
          const parentId = typeof info.parentID === 'string' && info.parentID ? info.parentID : null;
          if (parentId) parentBySession.set(current, parentId);
          current = parentId;
        }
      }
      return 'clear';
    } catch {
      return 'unavailable';
    }
  };

  const probeUpstreamSessionState = async (
    sessionId: string,
    directory?: string,
  ): Promise<ScheduledTaskSessionState | null> => {
    if (!ports.upstream) return null;
    const family = await checkUpstreamFamilyBusy(sessionId, directory, true);
    if (family === 'busy') return { settled: false, hasActiveChildren: true };
    if (family === 'unavailable') return null;
    try {
      const messagesRes = await ports.upstream(
        `/api/session/${encodeURIComponent(sessionId)}/message?limit=50&order=desc`,
        { directory },
      );
      if (messagesRes.status === 404) {
        return { settled: true, status: 'failed', error: 'session not found' };
      }
      if (!messagesRes.ok) return null;
      const body = messagesRes.body as Record<string, unknown> | unknown[];
      const messages = Array.isArray(body) ? body : isPlainObject(body) && Array.isArray(body.data) ? body.data : null;
      if (!messages) return null;
      return classifyUpstreamMessageTail(messages);
    } catch {
      return null;
    }
  };

  const settleRunningRows = async (
    rows: ReadonlyArray<RunRow>,
    status: 'success' | 'error',
    error: string | null,
  ) => {
    for (const row of rows) {
      if (settlingRuns.has(row.run_id)) continue;
      settlingRuns.add(row.run_id);
      try {
        await finishRun(row.run_id, status, error);
      } finally {
        settlingRuns.delete(row.run_id);
      }
    }
  };

  const trySettleSession = async (
    sessionId: string,
    rows: ReadonlyArray<RunRow>,
    candidate: { status: 'success' | 'error'; error: string | null },
  ) => {
    if (!rows.length) return;
    if (hasTrackedActiveDescendant(sessionId)) {
      pendingSettlement.set(sessionId, candidate);
      return;
    }
    const directory = rows[0]?.directory ?? undefined;
    if (ports.checkSessionState) {
      let state: ScheduledTaskSessionState | null;
      try {
        state = await ports.checkSessionState({ sessionId, projectPath: directory });
      } catch {
        pendingSettlement.set(sessionId, candidate);
        return;
      }
      if (state !== null) {
        if (state.hasActiveChildren === true || state.settled !== true) {
          pendingSettlement.set(sessionId, candidate);
          return;
        }
        const finalStatus: 'success' | 'error' =
          state.status === 'failed' ? 'error' : state.status === 'succeeded' ? 'success' : candidate.status;
        const finalError =
          finalStatus === 'error' ? (state.error ?? candidate.error ?? 'scheduled run failed') : null;
        pendingSettlement.delete(sessionId);
        await settleRunningRows(rows, finalStatus, finalError);
        return;
      }
    } else if (ports.upstream && candidate.status === 'success') {
      const family = await checkUpstreamFamilyBusy(sessionId, directory, false);
      if (family === 'busy') {
        pendingSettlement.set(sessionId, candidate);
        return;
      }
    }
    pendingSettlement.delete(sessionId);
    await settleRunningRows(rows, candidate.status, candidate.error);
  };

  const handleEvent = async (event: CanonicalEvent) => {
    const properties = isPlainObject(event.properties) ? event.properties : {};
    const nestedData = isPlainObject(properties.data) ? properties.data : undefined;
    const info = isPlainObject(properties.info) ? properties.info : nestedData ?? properties;
    const sessionId =
      event.sessionId ??
      (typeof properties.sessionID === 'string' && properties.sessionID ? properties.sessionID : undefined) ??
      (typeof properties.sessionId === 'string' && properties.sessionId ? properties.sessionId : undefined) ??
      (typeof nestedData?.sessionID === 'string' && nestedData.sessionID ? nestedData.sessionID : undefined) ??
      (typeof info.id === 'string' && info.id ? info.id : undefined);
    const parentId =
      typeof info.parentID === 'string' && info.parentID
        ? info.parentID
        : typeof properties.parentID === 'string' && properties.parentID
          ? properties.parentID
          : undefined;
    if (sessionId && parentId && sessionId !== parentId) {
      parentBySession.set(sessionId, parentId);
    }
    if (!sessionId) return;

    const type = event.type;
    if (type === 'session.deleted') {
      activeSessions.delete(sessionId);
      parentBySession.delete(sessionId);
      pendingSettlement.delete(sessionId);
      return;
    }

    const statusType = type === 'session.status' ? readSessionStatusType(properties) : null;
    const interruptReason =
      typeof properties.reason === 'string'
        ? properties.reason
        : typeof nestedData?.reason === 'string'
          ? nestedData.reason
          : null;

    if (
      type === 'turn.started' ||
      type === 'session.execution.started' ||
      (type === 'session.status' && (statusType === 'busy' || statusType === 'running' || statusType === 'retry')) ||
      (type === 'session.execution.interrupted' && interruptReason === 'shutdown')
    ) {
      activeSessions.add(sessionId);
      pendingSettlement.delete(sessionId);
      return;
    }

    const candidateStatus: 'success' | 'error' | null =
      type === 'turn.completed' ||
      type === 'session.execution.succeeded' ||
      type === 'session.idle' ||
      (type === 'session.status' && statusType === 'idle')
        ? 'success'
        : type === 'turn.failed' ||
            type === 'turn.interrupted' ||
            type === 'session.execution.failed' ||
            type === 'session.execution.interrupted' ||
            type === 'session.error' ||
            (type === 'session.status' && statusType === 'error')
          ? 'error'
          : null;
    if (!candidateStatus) return;

    activeSessions.delete(sessionId);
    const candidateError =
      candidateStatus === 'error'
        ? (extractErrorText(
            properties.error ??
              (isPlainObject(properties.status) ? properties.status.error : undefined) ??
              nestedData?.error ??
              properties.message,
          ) ??
            (type === 'session.execution.interrupted' && interruptReason
              ? `session execution interrupted: ${interruptReason}`
              : type === 'session.status'
                ? 'session.status:error'
                : type))
        : null;

    const rows = db
      .prepare("SELECT * FROM scheduled_task_run WHERE session_id=? AND status='running'")
      .all<RunRow>(sessionId);
    if (rows.length > 0) {
      await trySettleSession(sessionId, rows, { status: candidateStatus, error: candidateError });
    }

    for (const ancestorId of ancestorsOf(sessionId)) {
      const deferred = pendingSettlement.get(ancestorId);
      if (!deferred || activeSessions.has(ancestorId)) continue;
      const ancestorRows = db
        .prepare("SELECT * FROM scheduled_task_run WHERE session_id=? AND status='running'")
        .all<RunRow>(ancestorId);
      if (ancestorRows.length > 0) {
        await trySettleSession(ancestorId, ancestorRows, deferred);
      } else {
        pendingSettlement.delete(ancestorId);
      }
    }
  };

  /** Polls running runs for missed settlement events, family completion, and max-run timeouts. */
  const pollRunningRuns = async () => {
    const runningRows = db
      .prepare("SELECT * FROM scheduled_task_run WHERE status='running' ORDER BY started_at ASC, run_id ASC")
      .all<RunRow>();
    if (!runningRows.length) return;
    const now = clock();
    for (const row of runningRows) {
      if (settlingRuns.has(row.run_id)) continue;
      if (now - row.started_at >= maxRunMs) {
        await settleRunningRows([row], 'error', 'schedule run timed out');
        continue;
      }
      if (!row.session_id) continue;
      if (hasTrackedActiveDescendant(row.session_id)) continue;

      let state: ScheduledTaskSessionState | null = null;
      if (ports.checkSessionState) {
        try {
          state = await ports.checkSessionState({
            sessionId: row.session_id,
            projectPath: row.directory ?? undefined,
          });
        } catch {
          continue;
        }
      } else if (ports.upstream) {
        state = await probeUpstreamSessionState(row.session_id, row.directory ?? undefined);
      }

      if (!state || !state.settled || state.hasActiveChildren === true) continue;
      const deferred = pendingSettlement.get(row.session_id);
      const finalStatus: 'success' | 'error' =
        state.status === 'failed'
          ? 'error'
          : state.status === 'succeeded'
            ? 'success'
            : (deferred?.status ?? 'success');
      const finalError =
        finalStatus === 'error' ? (state.error ?? deferred?.error ?? 'scheduled run failed') : null;
      await settleRunningRows([row], finalStatus, finalError);
    }
  };

  const queryRuns = (query: RunQuery, pendingOnly: boolean) => {
    const limit = query.limit == null || query.limit === '' ? DEFAULT_LIMIT : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1) throw invalid('Invalid limit', 'limit');
    const size = Math.min(MAX_LIMIT, limit);
    const filters: string[] = [];
    const params: unknown[] = [];
    if (pendingOnly) filters.push("result_pending=1 AND status IN ('success','error')");
    const projectId = typeof query.projectId === 'string' ? query.projectId.trim() : '';
    const taskId = typeof query.taskId === 'string' ? query.taskId.trim() : '';
    if (projectId) {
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
      runs: page.map((row) => (pendingOnly ? { ...toRun(row), prompt: row.execution_prompt } : toRun(row))),
      nextCursor: hasMore ? encodeCursor(page[page.length - 1]!) : null,
      complete: !hasMore,
    };
  };

  const status = () => {
    const tasks = list();
    const enabled = tasks.filter((entry) => entry.task.enabled).length;
    const running = tasks.filter((entry) => entry.task.state.lastStatus === 'running').length;
    return {
      schedulerEnabled,
      ...(schedulerEnabled ? {} : { disabledReason: 'dev_mode' }),
      nativeAutomationsDisabled: config.disableOpenCodeNativeAutomations,
      executionAvailable: Boolean(ports.sessionExecutor ?? ports.executor),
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
      return { projectId: row.project_id, task: toTask(row) };
    },
    upsert,
    patch,
    remove,
    setEnabled,
    runNow,
    tick,
    resume,
    finishRun,
    handleEvent,
    pollRunningRuns,
    listRuns: (query: RunQuery = {}) => queryRuns(query, false),
    listPendingResults: (query: RunQuery = {}) => queryRuns(query, true),
    acknowledgeResult,
    status,
    managedTool,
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
    const SCHED_SKIP_TYPES = new Set([
      'message.part.delta',
      'message.part.updated',
      'message.part.removed',
      'session.text.delta',
      'session.reasoning.delta',
      'session.next.reasoning.delta',
      'session.tool.input.delta',
      'session.compaction.delta',
    ]);
    const onBusEvent = (event: Parameters<typeof service.handleEvent>[0]) => {
      if (SCHED_SKIP_TYPES.has(event.type)) return;
      void service.handleEvent(event).catch(() => console.warn('[scheduled-tasks] event handling failed'));
    };
    if (bus.onEvent) {
      const unsubscribe = bus.onEvent(onBusEvent);
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    } else {
      yield* bus.subscribe().pipe(
        Stream.runForEach((event) =>
          Effect.promise(() => service.handleEvent(event).catch(() => console.warn('[scheduled-tasks] event handling failed'))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
    }
    yield* Effect.promise(() =>
      service.pollRunningRuns().catch(() => console.warn('[scheduled-tasks] settlement poll failed')),
    ).pipe(Effect.repeat(Schedule.spaced(DEFAULT_SETTLEMENT_POLL_MS)), Effect.forkScoped);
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
