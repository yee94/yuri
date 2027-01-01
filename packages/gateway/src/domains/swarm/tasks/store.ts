import type { SqliteDb } from '../../../core/sqlite.ts';
import {
  folioMilestoneFingerprint,
  isTerminalState,
  type FolioTaskSummary,
  type TaskAction,
  type TaskDetail,
  type TaskKind,
  type TaskProgress,
  type TaskState,
} from './types.ts';

const MAX_TERMINAL_PER_SOURCE = 200;
const MAX_COMMAND_RECEIPTS = 1000;

interface SummaryRow {
  source_instance: string;
  task_id: string;
  device_id: string;
  device_name: string | null;
  kind: string;
  state: string;
  phase: string | null;
  revision: number;
  updated_at: number;
  progress_json: string | null;
  detail_json: string | null;
  deleted: number;
  fingerprint: string;
}

export interface CommandReceiptRecord {
  readonly commandId: string;
  readonly callerDeviceId: string;
  readonly sourceInstance: string;
  readonly taskId: string;
  readonly action: TaskAction;
  readonly accepted: boolean;
  readonly revision: number;
  readonly reason?: string;
  readonly createdAt: number;
}

interface CommandRow {
  command_id: string;
  caller_device_id: string;
  source_instance: string;
  task_id: string;
  action: string;
  accepted: number;
  revision: number;
  reason: string | null;
  created_at: number;
}

function rowToSummary(row: SummaryRow): FolioTaskSummary {
  let progress: TaskProgress | undefined;
  let detail: Omit<TaskDetail, 'sessionTitle' | 'missingSources'> | undefined;
  if (row.progress_json) {
    try {
      progress = JSON.parse(row.progress_json) as TaskProgress;
    } catch {
      progress = undefined;
    }
  }
  if (row.detail_json) {
    try {
      detail = JSON.parse(row.detail_json) as Omit<TaskDetail, 'sessionTitle' | 'missingSources'>;
    } catch {
      detail = undefined;
    }
  }
  return {
    id: row.task_id,
    sourceInstance: row.source_instance,
    deviceId: row.device_id,
    ...(row.device_name ? { deviceName: row.device_name } : {}),
    kind: row.kind as TaskKind,
    state: row.state as TaskState,
    ...(row.phase ? { phase: row.phase } : {}),
    revision: row.revision,
    updatedAt: row.updated_at,
    ...(progress ? { progress } : {}),
    ...(detail ? { detail } : {}),
    ...(row.deleted ? { deleted: true } : {}),
  };
}

export interface TasksStore {
  getSummary(sourceInstance: string, taskId: string): FolioTaskSummary | null;
  listSummaries(filter?: { readonly excludeSourceInstance?: string; readonly sourceInstance?: string }): readonly FolioTaskSummary[];
  /**
   * Upserts a local-originated summary with monotonic revision & terminal-state protection.
   * Returns `shouldPublish: true` only when the milestone fingerprint changed (not on high-frequency progress ticks).
   */
  upsertLocalSummary(
    summary: FolioTaskSummary,
    options?: { readonly preserveExplicitRevision?: boolean },
  ): { readonly summary: FolioTaskSummary; readonly shouldPublish: boolean };
  /**
   * Upserts a remote Folio-replicated summary (read-only cache; never overwrites a higher revision or terminal state with stale data).
   */
  upsertRemoteSummary(summary: FolioTaskSummary): boolean;
  deleteRemoteByDevice(deviceId: string): number;
  getCommandReceipt(commandId: string): CommandReceiptRecord | null;
  saveCommandReceipt(receipt: CommandReceiptRecord): void;
}

export function createTasksStore(db: SqliteDb): TasksStore {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_summaries (
      source_instance TEXT NOT NULL,
      task_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      device_name TEXT,
      kind TEXT NOT NULL,
      state TEXT NOT NULL,
      phase TEXT,
      revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      progress_json TEXT,
      detail_json TEXT,
      deleted INTEGER NOT NULL DEFAULT 0,
      fingerprint TEXT NOT NULL,
      PRIMARY KEY (source_instance, task_id)
    );
    CREATE INDEX IF NOT EXISTS idx_task_summaries_device ON task_summaries (device_id);
    CREATE INDEX IF NOT EXISTS idx_task_summaries_updated ON task_summaries (source_instance, updated_at DESC);
    CREATE TABLE IF NOT EXISTS task_commands (
      command_id TEXT PRIMARY KEY,
      caller_device_id TEXT NOT NULL,
      source_instance TEXT NOT NULL,
      task_id TEXT NOT NULL,
      action TEXT NOT NULL,
      accepted INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      reason TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_commands_created ON task_commands (created_at ASC);
  `);

  const selectOne = db.prepare(
    'SELECT * FROM task_summaries WHERE source_instance = ? AND task_id = ?',
  );
  const selectAll = db.prepare(
    'SELECT * FROM task_summaries WHERE deleted = 0 ORDER BY updated_at DESC, source_instance ASC, task_id ASC',
  );
  const selectBySource = db.prepare(
    'SELECT * FROM task_summaries WHERE deleted = 0 AND source_instance = ? ORDER BY updated_at DESC, task_id ASC',
  );
  const selectExcludingSource = db.prepare(
    'SELECT * FROM task_summaries WHERE deleted = 0 AND source_instance != ? ORDER BY updated_at DESC, source_instance ASC, task_id ASC',
  );
  const upsertRow = db.prepare(`
    INSERT INTO task_summaries (
      source_instance, task_id, device_id, device_name, kind, state, phase,
      revision, updated_at, progress_json, detail_json, deleted, fingerprint
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_instance, task_id) DO UPDATE SET
      device_id = excluded.device_id,
      device_name = excluded.device_name,
      kind = excluded.kind,
      state = excluded.state,
      phase = excluded.phase,
      revision = excluded.revision,
      updated_at = excluded.updated_at,
      progress_json = excluded.progress_json,
      detail_json = excluded.detail_json,
      deleted = excluded.deleted,
      fingerprint = excluded.fingerprint
  `);
  const deleteByDeviceStmt = db.prepare('DELETE FROM task_summaries WHERE device_id = ?');
  const selectOldTerminal = db.prepare(`
    SELECT task_id FROM task_summaries
    WHERE source_instance = ? AND state IN ('completed', 'failed', 'cancelled')
    ORDER BY updated_at DESC, task_id DESC
    LIMIT -1 OFFSET ?
  `);
  const deleteOne = db.prepare('DELETE FROM task_summaries WHERE source_instance = ? AND task_id = ?');

  const selectCmd = db.prepare('SELECT * FROM task_commands WHERE command_id = ?');
  const insertCmd = db.prepare(`
    INSERT OR IGNORE INTO task_commands (
      command_id, caller_device_id, source_instance, task_id, action, accepted, revision, reason, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const countCmds = db.prepare('SELECT COUNT(*) AS cnt FROM task_commands');
  const pruneCmds = db.prepare(`
    DELETE FROM task_commands WHERE command_id IN (
      SELECT command_id FROM task_commands ORDER BY created_at ASC LIMIT ?
    )
  `);

  function pruneTerminal(sourceInstance: string): void {
    const stale = selectOldTerminal.all<{ task_id: string }>(sourceInstance, MAX_TERMINAL_PER_SOURCE);
    for (const row of stale) {
      deleteOne.run(sourceInstance, row.task_id);
    }
  }

  return {
    getSummary(sourceInstance, taskId) {
      const row = selectOne.get<SummaryRow>(sourceInstance, taskId);
      return row ? rowToSummary(row) : null;
    },

    listSummaries(filter) {
      const rows = filter?.sourceInstance
        ? selectBySource.all<SummaryRow>(filter.sourceInstance)
        : filter?.excludeSourceInstance
          ? selectExcludingSource.all<SummaryRow>(filter.excludeSourceInstance)
          : selectAll.all<SummaryRow>();
      return rows.map(rowToSummary);
    },

    upsertLocalSummary(incoming, options) {
      const existingRow = selectOne.get<SummaryRow>(incoming.sourceInstance, incoming.id);
      const nextFingerprint = folioMilestoneFingerprint(incoming);

      if (!existingRow) {
        const rev = Math.max(1, incoming.revision);
        const stored: FolioTaskSummary = { ...incoming, revision: rev };
        upsertRow.run(
          stored.sourceInstance,
          stored.id,
          stored.deviceId,
          stored.deviceName ?? null,
          stored.kind,
          stored.state,
          stored.phase ?? null,
          stored.revision,
          stored.updatedAt,
          stored.progress ? JSON.stringify(stored.progress) : null,
          stored.detail ? JSON.stringify(stored.detail) : null,
          stored.deleted ? 1 : 0,
          nextFingerprint,
        );
        if (isTerminalState(stored.state)) pruneTerminal(stored.sourceInstance);
        return { summary: stored, shouldPublish: true };
      }

      const existing = rowToSummary(existingRow);

      // Explicit-revision sources (e.g. memory-backfill, /local) must never regress or overwrite terminal with stale revision.
      if (options?.preserveExplicitRevision) {
        if (incoming.revision < existing.revision) {
          return { summary: existing, shouldPublish: false };
        }
        if (isTerminalState(existing.state) && !isTerminalState(incoming.state) && incoming.revision <= existing.revision) {
          return { summary: existing, shouldPublish: false };
        }
      } else if (isTerminalState(existing.state) && !isTerminalState(incoming.state) && incoming.updatedAt <= existing.updatedAt) {
        return { summary: existing, shouldPublish: false };
      }

      const milestoneChanged = existingRow.fingerprint !== nextFingerprint;
      if (!milestoneChanged) {
        // Keep existing revision and skip Folio write for high-frequency progress ticks
        const nextRev = options?.preserveExplicitRevision ? Math.max(existing.revision, incoming.revision) : existing.revision;
        const stored: FolioTaskSummary = {
          ...existing,
          revision: nextRev,
          updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
        };
        if (nextRev !== existing.revision) {
          upsertRow.run(
            stored.sourceInstance,
            stored.id,
            stored.deviceId,
            stored.deviceName ?? null,
            stored.kind,
            stored.state,
            stored.phase ?? null,
            stored.revision,
            stored.updatedAt,
            stored.progress ? JSON.stringify(stored.progress) : null,
            stored.detail ? JSON.stringify(stored.detail) : null,
            stored.deleted ? 1 : 0,
            existingRow.fingerprint,
          );
        }
        return { summary: stored, shouldPublish: false };
      }

      const nextRev = options?.preserveExplicitRevision
        ? Math.max(existing.revision, incoming.revision)
        : Math.max(existing.revision + 1, incoming.revision);
      const stored: FolioTaskSummary = {
        ...incoming,
        revision: nextRev,
      };
      upsertRow.run(
        stored.sourceInstance,
        stored.id,
        stored.deviceId,
        stored.deviceName ?? null,
        stored.kind,
        stored.state,
        stored.phase ?? null,
        stored.revision,
        stored.updatedAt,
        stored.progress ? JSON.stringify(stored.progress) : null,
        stored.detail ? JSON.stringify(stored.detail) : null,
        stored.deleted ? 1 : 0,
        nextFingerprint,
      );
      if (isTerminalState(stored.state)) pruneTerminal(stored.sourceInstance);
      return { summary: stored, shouldPublish: true };
    },

    upsertRemoteSummary(incoming) {
      const existingRow = selectOne.get<SummaryRow>(incoming.sourceInstance, incoming.id);
      const nextFingerprint = folioMilestoneFingerprint(incoming);
      if (existingRow) {
        if (incoming.revision < existingRow.revision) return false;
        if (incoming.revision === existingRow.revision) {
          const existingTerminal = isTerminalState(existingRow.state as TaskState);
          const incomingTerminal = isTerminalState(incoming.state);
          if (existingTerminal && !incomingTerminal) return false;
          if (existingTerminal === incomingTerminal && incoming.updatedAt <= existingRow.updated_at && existingRow.fingerprint === nextFingerprint) {
            return false;
          }
        }
      }
      upsertRow.run(
        incoming.sourceInstance,
        incoming.id,
        incoming.deviceId,
        incoming.deviceName ?? null,
        incoming.kind,
        incoming.state,
        incoming.phase ?? null,
        incoming.revision,
        incoming.updatedAt,
        incoming.progress ? JSON.stringify(incoming.progress) : null,
        incoming.detail ? JSON.stringify(incoming.detail) : null,
        incoming.deleted ? 1 : 0,
        nextFingerprint,
      );
      if (isTerminalState(incoming.state)) pruneTerminal(incoming.sourceInstance);
      return true;
    },

    deleteRemoteByDevice(deviceId) {
      return deleteByDeviceStmt.run(deviceId).changes;
    },

    getCommandReceipt(commandId) {
      const row = selectCmd.get<CommandRow>(commandId);
      if (!row) return null;
      return {
        commandId: row.command_id,
        callerDeviceId: row.caller_device_id,
        sourceInstance: row.source_instance,
        taskId: row.task_id,
        action: row.action as TaskAction,
        accepted: row.accepted === 1,
        revision: row.revision,
        ...(row.reason ? { reason: row.reason } : {}),
        createdAt: row.created_at,
      };
    },

    saveCommandReceipt(receipt) {
      insertCmd.run(
        receipt.commandId,
        receipt.callerDeviceId,
        receipt.sourceInstance,
        receipt.taskId,
        receipt.action,
        receipt.accepted ? 1 : 0,
        receipt.revision,
        receipt.reason ?? null,
        receipt.createdAt,
      );
      const count = countCmds.get<{ cnt: number }>()?.cnt ?? 0;
      if (count > MAX_COMMAND_RECEIPTS) {
        pruneCmds.run(count - MAX_COMMAND_RECEIPTS);
      }
    },
  };
}
