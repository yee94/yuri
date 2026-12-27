import type { SqliteDb } from '../../core/sqlite.ts';
import {
  TERMINAL_DELEGATION_STATUSES,
  type DelegationListFilter,
  type DelegationMode,
  type DelegationParentKind,
  type DelegationReport,
  type DelegationStatus,
  type RemoteDelegationRecord,
  type RemoteDelegationTarget,
} from './types.ts';

interface DelegationRow {
  id: string;
  launch_key: string;
  parent_kind: string;
  parent_id: string;
  parent_directory: string | null;
  host_id: string;
  host_name: string;
  host_alias: string | null;
  target_json: string | null;
  mode: string;
  engine: RemoteDelegationRecord['engine'] | null;
  directory: string | null;
  remote_session_id: string | null;
  remote_assistant_id: string | null;
  remote_message_id: string | null;
  title: string | null;
  prompt: string;
  status: string;
  report_json: string | null;
  error_code: string | null;
  error_message: string | null;
  stop_owed: number;
  stop_count: number;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export interface InsertPendingInput {
  readonly id: string;
  readonly launchKey: string;
  readonly parentKind: DelegationParentKind;
  readonly parentId: string;
  readonly parentDirectory?: string;
  readonly hostId: string;
  readonly hostName: string;
  readonly hostAlias?: string;
  readonly target?: RemoteDelegationTarget;
  readonly mode: DelegationMode;
  readonly engine?: RemoteDelegationRecord['engine'];
  readonly directory?: string;
  readonly remoteAssistantId?: string;
  readonly title?: string;
  readonly prompt: string;
}

export interface RemotePatch {
  readonly engine?: RemoteDelegationRecord['engine'];
  readonly target?: RemoteDelegationTarget;
  readonly directory?: string;
  readonly remoteSessionId?: string;
  readonly remoteAssistantId?: string;
  readonly remoteMessageId?: string;
  readonly title?: string;
  readonly prompt?: string;
}

export interface RunningPatch extends RemotePatch {
  /** Re-open a settled delegation for a follow-up turn: clears report / error / stop debt. */
  readonly reopen?: boolean;
}

export interface SettleInput {
  readonly status: 'completed' | 'failed' | 'cancelled';
  readonly report?: DelegationReport;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface InsertPendingResult {
  readonly record: RemoteDelegationRecord;
  /** False when `launchKey` already existed (idempotent replay). */
  readonly created: boolean;
}

export interface RemoteDelegationStore {
  insertPending(input: InsertPendingInput): InsertPendingResult;
  getById(id: string): RemoteDelegationRecord | undefined;
  getByLaunchKey(launchKey: string): RemoteDelegationRecord | undefined;
  list(filter?: DelegationListFilter): RemoteDelegationRecord[];
  updateRemote(id: string, patch: RemotePatch): RemoteDelegationRecord | undefined;
  markRunning(id: string, patch?: RunningPatch): RemoteDelegationRecord | undefined;
  markWaitingInput(id: string, report?: DelegationReport): RemoteDelegationRecord | undefined;
  /** Returns undefined when the record is missing or already terminal (first settle wins). */
  markSettled(id: string, input: SettleInput): RemoteDelegationRecord | undefined;
  requestStop(id: string): RemoteDelegationRecord | undefined;
  markStopConfirmed(id: string): RemoteDelegationRecord | undefined;
  listOpenForRecovery(): RemoteDelegationRecord[];
}

const OPEN_STATUSES = ['pending', 'running', 'waiting_input'] as const;
const TERMINAL_SQL = TERMINAL_DELEGATION_STATUSES.map((status) => `'${status}'`).join(', ');

const parseJson = <T>(raw: string | null): T | undefined => {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
};

const toRecord = (row: DelegationRow): RemoteDelegationRecord => {
  const target = parseJson<RemoteDelegationTarget>(row.target_json);
  const report = parseJson<DelegationReport>(row.report_json);
  return {
    id: row.id,
    launchKey: row.launch_key,
    parentKind: row.parent_kind as DelegationParentKind,
    parentId: row.parent_id,
    ...(row.parent_directory ? { parentDirectory: row.parent_directory } : {}),
    hostId: row.host_id,
    hostName: row.host_name,
    ...(row.host_alias ? { hostAlias: row.host_alias } : {}),
    ...(target ? { target } : {}),
    mode: row.mode as DelegationMode,
    ...(row.engine !== null ? { engine: row.engine } : {}),
    ...(row.directory ? { directory: row.directory } : {}),
    ...(row.remote_session_id ? { remoteSessionId: row.remote_session_id } : {}),
    ...(row.remote_assistant_id ? { remoteAssistantId: row.remote_assistant_id } : {}),
    ...(row.remote_message_id ? { remoteMessageId: row.remote_message_id } : {}),
    ...(row.title ? { title: row.title } : {}),
    prompt: row.prompt,
    status: row.status as DelegationStatus,
    ...(report ? { report } : {}),
    ...(row.error_code ? { errorCode: row.error_code } : {}),
    ...(row.error_message ? { errorMessage: row.error_message } : {}),
    stopOwed: row.stop_owed === 1,
    stopCount: row.stop_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
  };
};

export function createRemoteDelegationStore(db: SqliteDb, clock: () => number = Date.now): RemoteDelegationStore {
  db.exec(`
    CREATE TABLE IF NOT EXISTS remote_delegation (
      id TEXT PRIMARY KEY,
      launch_key TEXT NOT NULL UNIQUE,
      parent_kind TEXT NOT NULL,
      parent_id TEXT NOT NULL,
      parent_directory TEXT,
      host_id TEXT NOT NULL,
      host_name TEXT NOT NULL,
      host_alias TEXT,
      target_json TEXT,
      mode TEXT NOT NULL,
      engine TEXT,
      directory TEXT,
      remote_session_id TEXT,
      remote_assistant_id TEXT,
      remote_message_id TEXT,
      title TEXT,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      report_json TEXT,
      error_code TEXT,
      error_message TEXT,
      stop_owed INTEGER NOT NULL DEFAULT 0,
      stop_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_remote_delegation_parent
      ON remote_delegation(parent_kind, parent_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_remote_delegation_status
      ON remote_delegation(status, updated_at DESC);
  `);

  if (!db.prepare('PRAGMA table_info(remote_delegation)').all<{ name: string }>().some(column => column.name === 'engine')) {
    db.exec('ALTER TABLE remote_delegation ADD COLUMN engine TEXT');
  }

  const getById = (id: string): RemoteDelegationRecord | undefined => {
    const row = db.prepare('SELECT * FROM remote_delegation WHERE id = ?').get<DelegationRow>(id);
    return row ? toRecord(row) : undefined;
  };

  const getByLaunchKey = (launchKey: string): RemoteDelegationRecord | undefined => {
    const row = db.prepare('SELECT * FROM remote_delegation WHERE launch_key = ?').get<DelegationRow>(launchKey);
    return row ? toRecord(row) : undefined;
  };

  const patchParams = (patch: RemotePatch) => [
    patch.engine ?? null,
    patch.target ? JSON.stringify(patch.target) : null,
    patch.directory ?? null,
    patch.remoteSessionId ?? null,
    patch.remoteAssistantId ?? null,
    patch.remoteMessageId ?? null,
    patch.title ?? null,
    patch.prompt ?? null,
  ];

  const PATCH_SQL = `
      engine = COALESCE(?, engine),
      target_json = COALESCE(?, target_json),
      directory = COALESCE(?, directory),
      remote_session_id = COALESCE(?, remote_session_id),
      remote_assistant_id = COALESCE(?, remote_assistant_id),
      remote_message_id = COALESCE(?, remote_message_id),
      title = COALESCE(?, title),
      prompt = COALESCE(?, prompt)`;

  return {
    insertPending(input) {
      const now = clock();
      const result = db
        .prepare(
          `INSERT OR IGNORE INTO remote_delegation (
             id, launch_key, parent_kind, parent_id, parent_directory, host_id, host_name, host_alias,
             target_json, mode, engine, directory, remote_assistant_id, title, prompt, status,
             stop_owed, stop_count, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, 0, ?, ?)`,
        )
        .run(
          input.id,
          input.launchKey,
          input.parentKind,
          input.parentId,
          input.parentDirectory ?? null,
          input.hostId,
          input.hostName,
          input.hostAlias ?? null,
          input.target ? JSON.stringify(input.target) : null,
            input.mode,
            input.engine ?? null,
          input.directory ?? null,
          input.remoteAssistantId ?? null,
          input.title ?? null,
          input.prompt,
          now,
          now,
        );
      const record = getByLaunchKey(input.launchKey);
      if (!record) throw new Error('remote_delegation insert failed');
      return { record, created: result.changes > 0 };
    },

    getById,
    getByLaunchKey,

    list(filter = {}) {
      const where: string[] = [];
      const params: unknown[] = [];
      if (filter.parentKind) {
        where.push('parent_kind = ?');
        params.push(filter.parentKind);
      }
      if (filter.parentId) {
        where.push('parent_id = ?');
        params.push(filter.parentId);
      }
      if (filter.hostId) {
        where.push('host_id = ?');
        params.push(filter.hostId);
      }
      if (filter.status) {
        where.push('status = ?');
        params.push(filter.status);
      }
      const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 50) || 50, 1), 200);
      params.push(limit);
      return db
        .prepare(
          `SELECT * FROM remote_delegation ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
           ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all<DelegationRow>(...params)
        .map(toRecord);
    },

    updateRemote(id, patch) {
      db.prepare(`UPDATE remote_delegation SET ${PATCH_SQL}, updated_at = ? WHERE id = ?`).run(
        ...patchParams(patch),
        clock(),
        id,
      );
      return getById(id);
    },

    markRunning(id, patch = {}) {
      const reopen = patch.reopen === true;
      db.prepare(
        `UPDATE remote_delegation SET status = 'running', ${PATCH_SQL},
           ${
             reopen
               ? 'report_json = NULL, error_code = NULL, error_message = NULL, completed_at = NULL, stop_owed = 0,'
               : 'report_json = NULL,'
           }
           updated_at = ?
         WHERE id = ? AND (${reopen ? `status IN (${TERMINAL_SQL}) OR ` : ''}status IN ('pending', 'running', 'waiting_input'))`,
      ).run(...patchParams(patch), clock(), id);
      return getById(id);
    },

    markWaitingInput(id, report) {
      db.prepare(
        `UPDATE remote_delegation SET status = 'waiting_input', report_json = ?, updated_at = ?
         WHERE id = ? AND status IN ('running', 'waiting_input')`,
      ).run(report ? JSON.stringify(report) : null, clock(), id);
      return getById(id);
    },

    markSettled(id, input) {
      const now = clock();
      const result = db
        .prepare(
          `UPDATE remote_delegation SET status = ?, report_json = ?, error_code = ?, error_message = ?,
             updated_at = ?, completed_at = ?
           WHERE id = ? AND status NOT IN (${TERMINAL_SQL})`,
        )
        .run(
          input.status,
          input.report ? JSON.stringify(input.report) : null,
          input.errorCode ?? null,
          input.errorMessage ?? null,
          now,
          now,
          id,
        );
      return result.changes > 0 ? getById(id) : undefined;
    },

    requestStop(id) {
      db.prepare(
        'UPDATE remote_delegation SET stop_owed = 1, stop_count = stop_count + 1, updated_at = ? WHERE id = ?',
      ).run(clock(), id);
      return getById(id);
    },

    markStopConfirmed(id) {
      const now = clock();
      db.prepare(
        `UPDATE remote_delegation SET stop_owed = 0,
           status = CASE WHEN status IN ('completed', 'failed') THEN status ELSE 'cancelled' END,
           completed_at = COALESCE(completed_at, ?), updated_at = ?
         WHERE id = ?`,
      ).run(now, now, id);
      return getById(id);
    },

    listOpenForRecovery() {
      return db
        .prepare(
          `SELECT * FROM remote_delegation
           WHERE status IN ('running', 'waiting_input') OR stop_owed = 1
           ORDER BY created_at, rowid`,
        )
        .all<DelegationRow>()
        .map(toRecord);
    },
  };
}

export const isTerminalStatus = (status: DelegationStatus): boolean =>
  (TERMINAL_DELEGATION_STATUSES as ReadonlyArray<string>).includes(status);

export const isOpenStatus = (status: DelegationStatus): boolean =>
  (OPEN_STATUSES as ReadonlyArray<string>).includes(status);
