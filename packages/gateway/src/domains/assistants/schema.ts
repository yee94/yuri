import type { SqliteDb } from '../../core/sqlite.ts';
import { addColumn } from './support.ts';

/**
 * `assistants.sqlite` is shared with the legacy host: table and column names are
 * the persisted contract. Changes here must stay additive.
 */
export function ensureAssistantSchema(db: SqliteDb, now: number): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS assistant_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS assistant_v2 (
      assistant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, enabled INTEGER NOT NULL, name TEXT NOT NULL,
      default_prompt TEXT NOT NULL, workspace_path TEXT, provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
      agent TEXT, variant TEXT, mode TEXT NOT NULL DEFAULT 'continuous', current_session_id TEXT,
      session_generation INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      tombstone_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS assistant_contact_message (
      message_id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL, role TEXT NOT NULL, turn_id TEXT NOT NULL,
      bubble_index INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, ordinal INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'complete', from_assistant_id TEXT, from_assistant_name TEXT
    );
    CREATE INDEX IF NOT EXISTS assistant_contact_message_page
      ON assistant_contact_message(assistant_id, ordinal, message_id);
    CREATE TABLE IF NOT EXISTS assistant_contact_part (
      message_id TEXT NOT NULL, part_id TEXT NOT NULL, ordinal INTEGER NOT NULL, part_json TEXT NOT NULL,
      PRIMARY KEY (message_id, part_id)
    );
    CREATE TABLE IF NOT EXISTS assistant_contact_watch (
      assistant_id TEXT NOT NULL, session_id TEXT NOT NULL, directory TEXT, status TEXT NOT NULL,
      updated_at INTEGER NOT NULL, PRIMARY KEY (assistant_id, session_id)
    );
    CREATE TABLE IF NOT EXISTS assistant_remote_watch (
      assistant_id TEXT NOT NULL, target_key TEXT NOT NULL, session_id TEXT NOT NULL, directory TEXT,
      status TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (assistant_id, target_key, session_id)
    );
    CREATE TABLE IF NOT EXISTS assistant_contact_summary (
      assistant_id TEXT PRIMARY KEY, summary_text TEXT NOT NULL, covers_through_ordinal INTEGER NOT NULL,
      after_ordinal INTEGER NOT NULL, assistant_after_ordinal INTEGER NOT NULL, generation INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assistant_memory (
      assistant_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (assistant_id, key)
    );
    CREATE TABLE IF NOT EXISTS assistant_contact_generation (
      assistant_id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS assistant_contact_read_state (
      assistant_id TEXT PRIMARY KEY, last_read_ordinal INTEGER NOT NULL DEFAULT 0,
      last_read_message_id TEXT NOT NULL DEFAULT '', generation INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assistant_contact_attachment (
      attachment_id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT NOT NULL, size INTEGER NOT NULL, mime TEXT NOT NULL, filename TEXT, relative_path TEXT NOT NULL,
      upload_id TEXT, retired_at INTEGER, created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS assistant_contact_attachment_upload
      ON assistant_contact_attachment(assistant_id, upload_id) WHERE upload_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS assistant_share_operation (
      operation_id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL, payload_hash TEXT NOT NULL, phase TEXT NOT NULL,
      session_id TEXT, message_id TEXT, state TEXT NOT NULL, response TEXT, error_code TEXT,
      attempt INTEGER NOT NULL DEFAULT 0, lease_expires_at INTEGER, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assistant_scheduled_task (
      assistant_id TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (assistant_id, project_id, task_id)
    );
    CREATE TABLE IF NOT EXISTS assistant_scheduled_result (
      assistant_id TEXT NOT NULL, run_id TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY (assistant_id, run_id)
    );
  `);
  addColumn(db, 'assistant_v2', 'variant', 'TEXT');
  addColumn(db, 'assistant_v2', 'mode', "TEXT NOT NULL DEFAULT 'continuous'");
  addColumn(db, 'assistant_v2', 'avatar_seed', 'TEXT');
  addColumn(db, 'assistant_v2', 'pinned_at', 'INTEGER');

  db.transaction(() => {
    const pinned = db
      .prepare(
        `SELECT assistant_id FROM assistant_v2 WHERE pinned_at IS NOT NULL AND tombstone_at IS NULL
         ORDER BY pinned_at DESC, created_at, rowid LIMIT 1`,
      )
      .get<{ assistant_id: string }>();
    if (pinned) {
      db.prepare('UPDATE assistant_v2 SET pinned_at=NULL, updated_at=? WHERE pinned_at IS NOT NULL AND assistant_id!=?').run(
        now,
        pinned.assistant_id,
      );
    }
    db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS assistant_single_pin ON assistant_v2 ((1)) WHERE pinned_at IS NOT NULL AND tombstone_at IS NULL',
    );
    db.prepare("INSERT OR IGNORE INTO assistant_meta(key,value) VALUES ('enabled','1')").run();
    db.prepare("INSERT OR IGNORE INTO assistant_meta(key,value) VALUES ('revision','0')").run();
  });
}
