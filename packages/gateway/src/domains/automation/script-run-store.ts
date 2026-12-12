import { Effect } from 'effect';
import type { CanonicalEventBusService } from '../../core/event-bus.ts';
import type { SqliteDb } from '../../core/sqlite.ts';
import type { JsonObject, ScriptRunBegin, ScriptRunFinish, ScriptRunStore, ScriptTaskMemory, ScriptTaskRef } from '../scripts/contract.ts';

const ERROR_MAX = 2000;
export const INTERRUPTED_ERROR = 'interrupted';

export interface ScriptRunStoreOptions {
  readonly bus?: Pick<CanonicalEventBusService, 'publish'>;
  readonly clock?: () => number;
  /** Called after a task run ended in success or error, once the row is durable. */
  readonly onFinished?: (runId: string) => Promise<void>;
}

export interface ScriptRunStoreShape extends ScriptRunStore {
  /** Marks every unfinished script run as `error: interrupted`. Runs are never replayed. */
  recoverInterrupted(): Promise<number>;
  /** Records a host-skipped assistant trigger run (e.g. overlap, queue_full, loop_guard) without starting QuickJS. */
  recordTriggerSkip(input: {
    readonly runId: string;
    readonly triggerId: string;
    readonly assistantId: string;
    readonly name: string;
    readonly source: string;
    readonly skipReason: string;
    readonly event?: unknown;
    readonly at: number;
  }): Promise<void>;
}

interface RunningRow {
  run_id: string;
  project_id: string;
  task_id: string;
  started_at: number;
  session_id: string | null;
  trigger_id: string | null;
  assistant_id: string | null;
}

const parseState = (text: string | null | undefined): JsonObject => {
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as JsonObject) : {};
  } catch {
    return {};
  }
};

/** Persistence port for the script runner over the `scheduled_task*` tables; the schema must already exist. */
export function makeScriptRunStore(db: SqliteDb, options: ScriptRunStoreOptions = {}): ScriptRunStoreShape {
  const { bus, clock = Date.now, onFinished } = options;

  const emitRan = async (properties: Record<string, unknown>) => {
    if (!bus) return;
    await Effect.runPromise(bus.publish({ type: 'yuri:scheduled-task-ran', properties, persist: false })).then(() => undefined);
  };

  const settle = async (
    runId: string,
    values: {
      status: string;
      error: string | null;
      errorCode?: string | null;
      errorLine?: number | null;
      result: string | null;
      trace: string | null;
      logs: string | null;
      skipReason: string | null;
      finishedAt: number;
    },
    state?: JsonObject,
  ) => {
    const row = db
      .prepare('SELECT run_id, project_id, task_id, started_at, session_id, trigger_id, assistant_id FROM scheduled_task_run WHERE run_id=?')
      .get<RunningRow>(runId);
    if (!row) return false;
    const isTask = row.task_id !== '';
    const pending = isTask && (values.status === 'success' || values.status === 'error') ? 1 : 0;
    const changed = db.transaction(() => {
      const updated = db
        .prepare(
          `UPDATE scheduled_task_run
           SET status=?, error=?, error_code=?, error_line=?, result=?, trace=?, logs=?, skip_reason=?, finished_at=?, duration_ms=MAX(0, ? - started_at), result_pending=?
           WHERE run_id=? AND status='running'`,
        )
        .run(
          values.status,
          values.error,
          values.errorCode ?? null,
          values.errorLine ?? null,
          values.result,
          values.trace,
          values.logs,
          values.skipReason,
          values.finishedAt,
          values.finishedAt,
          pending,
          runId,
        ).changes;
      if (!updated) return false;
      if (isTask) {
        db.prepare(
          `UPDATE scheduled_task
           SET last_status=?, last_error=?, last_run_at=COALESCE(last_run_at, ?), updated_at=?
           WHERE project_id=? AND task_id=?`,
        ).run(values.status, values.error, row.started_at, values.finishedAt, row.project_id, row.task_id);
        if (state !== undefined) {
          db.prepare('UPDATE scheduled_task SET script_state=? WHERE project_id=? AND task_id=?').run(
            JSON.stringify(state),
            row.project_id,
            row.task_id,
          );
        }
      }
      return true;
    });
    if (!changed) return false;
    await emitRan({
      projectId: row.project_id,
      taskId: row.task_id,
      ...(row.trigger_id ? { triggerId: row.trigger_id } : {}),
      ...(row.assistant_id ? { assistantId: row.assistant_id } : {}),
      runId,
      ranAt: values.finishedAt,
      status: values.status,
      ...(row.session_id ? { sessionId: row.session_id } : {}),
      ...(values.error ? { error: values.error } : {}),
    });
    if (pending && onFinished) await onFinished(runId).catch(() => undefined);
    return true;
  };

  return {
    async begin(run: ScriptRunBegin) {
      const task = run.task;
      const triggerId = run.assistantTrigger?.triggerId ?? null;
      const assistantId = run.assistantId ?? run.assistantTrigger?.assistantId ?? null;
      const eventJson = run.event ? JSON.stringify(run.event) : null;
      db.transaction(() => {
        db.prepare(
          `INSERT INTO scheduled_task_run
             (run_id,project_id,task_id,task_name,trigger,status,started_at,result_pending,caller,source_snapshot,slot_at,execution_prompt,trigger_id,assistant_id,event_json)
           VALUES (?,?,?,?,?,'running',?,0,?,?,?,(SELECT json_extract(legacy_execution, '$.prompt') FROM scheduled_task WHERE project_id=? AND task_id=?),?,?,?)`,
        ).run(
          run.runId,
          task?.projectId ?? '',
          task?.taskId ?? '',
          run.name,
          run.trigger,
          run.startedAt,
          JSON.stringify(run.caller),
          run.source,
          run.scheduledAt ?? null,
          task?.projectId ?? '',
          task?.taskId ?? '',
          triggerId,
          assistantId,
          eventJson,
        );
        if (task) {
          db.prepare(
            "UPDATE scheduled_task SET last_run_at=?, last_status='running', last_error=NULL WHERE project_id=? AND task_id=?",
          ).run(run.startedAt, task.projectId, task.taskId);
        }
      });
      await emitRan({
        projectId: task?.projectId ?? '',
        taskId: task?.taskId ?? '',
        ...(triggerId ? { triggerId } : {}),
        ...(assistantId ? { assistantId } : {}),
        runId: run.runId,
        ranAt: run.startedAt,
        status: 'running',
      });
    },

    async recordTriggerSkip(input) {
      const eventJson = input.event ? JSON.stringify(input.event) : null;
      db.prepare(
        `INSERT INTO scheduled_task_run
           (run_id,project_id,task_id,task_name,trigger,status,started_at,finished_at,duration_ms,result_pending,caller,source_snapshot,trace,logs,skip_reason,trigger_id,assistant_id,event_json)
         VALUES (?,'','',?,'event','skipped',?,?,0,0,?,?,'[]','',?,?,?,?)`,
      ).run(
        input.runId,
        input.name,
        input.at,
        input.at,
        JSON.stringify({ kind: 'assistant', assistantID: input.assistantId }),
        input.source,
        input.skipReason,
        input.triggerId,
        input.assistantId,
        eventJson,
      );
      await emitRan({
        projectId: '',
        taskId: '',
        triggerId: input.triggerId,
        assistantId: input.assistantId,
        runId: input.runId,
        ranAt: input.at,
        status: 'skipped',
      });
    },

    async linkSession(runId, sessionID, directory) {
      db.transaction(() => {
        const changed = db.prepare(`UPDATE scheduled_task_run SET session_id=?, directory=?
          WHERE run_id=? AND task_id<>'' AND status='running' AND session_id IS NULL`).run(sessionID, directory, runId).changes;
        if (!changed) return;
        db.prepare(`UPDATE scheduled_task SET last_session_id=? WHERE (project_id, task_id)=
          (SELECT project_id, task_id FROM scheduled_task_run WHERE run_id=?)`).run(sessionID, runId);
      });
    },

    async finish({ outcome, state }: ScriptRunFinish) {
      const error = outcome.error
        ? `${outcome.error.message}${outcome.error.line && outcome.error.code !== 'session_failed' ? ` (line ${outcome.error.line})` : ''}`.slice(0, ERROR_MAX)
        : null;
      await settle(
        outcome.runId,
        {
          status: outcome.status,
          error,
          errorCode: outcome.error?.code ?? null,
          errorLine: outcome.error?.line ?? null,
          result: outcome.result === undefined ? null : JSON.stringify(outcome.result),
          trace: JSON.stringify(outcome.trace),
          logs: outcome.logs,
          skipReason: outcome.skipReason ?? null,
          finishedAt: outcome.finishedAt,
        },
        state,
      );
    },

    async loadTaskMemory(task: ScriptTaskRef): Promise<ScriptTaskMemory> {
      const taskRow = db
        .prepare('SELECT script_state, last_session_id, legacy_execution FROM scheduled_task WHERE project_id=? AND task_id=?')
        .get<{ script_state: string | null; last_session_id: string | null; legacy_execution: string | null }>(task.projectId, task.taskId);
      // Overlap skips never executed the script, so they are not a "previous run".
      const last = db
        .prepare(
          `SELECT started_at, status FROM scheduled_task_run
           WHERE project_id=? AND task_id=? AND status<>'running' AND COALESCE(skip_reason,'')<>'overlap'
           ORDER BY started_at DESC, run_id DESC LIMIT 1`,
        )
        .get<{ started_at: number; status: string }>(task.projectId, task.taskId);
      const state = parseState(taskRow?.script_state);
      if (taskRow?.last_session_id && parseState(taskRow.legacy_execution).reuseSession === true) state.lastSessionId = taskRow.last_session_id;
      return {
        state,
        lastRun: last ? { at: last.started_at, status: last.status } : null,
      };
    },

    async recoverInterrupted() {
      const rows = db
        .prepare("SELECT run_id FROM scheduled_task_run WHERE status='running'")
        .all<{ run_id: string }>();
      let recovered = 0;
      for (const { run_id: runId } of rows) {
        const done = await settle(runId, {
          status: 'error',
          error: INTERRUPTED_ERROR,
          errorCode: INTERRUPTED_ERROR,
          result: null,
          trace: null,
          logs: null,
          skipReason: null,
          finishedAt: clock(),
        });
        if (done) recovered += 1;
      }
      return recovered;
    },
  };
}
