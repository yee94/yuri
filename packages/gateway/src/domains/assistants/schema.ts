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
    CREATE INDEX IF NOT EXISTS assistant_contact_part_message
      ON assistant_contact_part(message_id, ordinal, part_id);
    CREATE TABLE IF NOT EXISTS assistant_contact_watch (
      assistant_id TEXT NOT NULL, session_id TEXT NOT NULL, directory TEXT, status TEXT NOT NULL,
      updated_at INTEGER NOT NULL, PRIMARY KEY (assistant_id, session_id)
    );
    CREATE INDEX IF NOT EXISTS assistant_contact_watch_session
      ON assistant_contact_watch(session_id, status);
    CREATE TABLE IF NOT EXISTS assistant_contact_context_boundary (
      assistant_id TEXT PRIMARY KEY, after_ordinal INTEGER NOT NULL,
      assistant_after_ordinal INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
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
    CREATE INDEX IF NOT EXISTS assistant_contact_attachment_assistant
      ON assistant_contact_attachment(assistant_id, generation, attachment_id);
    CREATE TABLE IF NOT EXISTS assistant_share_operation (
      operation_id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL, payload_hash TEXT NOT NULL, phase TEXT NOT NULL,
      session_id TEXT, message_id TEXT, state TEXT NOT NULL, response TEXT, error_code TEXT,
      attempt INTEGER NOT NULL DEFAULT 0, lease_expires_at INTEGER, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS assistant_share_operation_expiry ON assistant_share_operation(updated_at);
    CREATE TABLE IF NOT EXISTS assistant_scheduled_task (
      assistant_id TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (assistant_id, project_id, task_id)
    );
    CREATE TABLE IF NOT EXISTS assistant_scheduled_result (
      assistant_id TEXT NOT NULL, run_id TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY (assistant_id, run_id)
    );
    CREATE INDEX IF NOT EXISTS assistant_scheduled_task_assistant
      ON assistant_scheduled_task(assistant_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS assistant_scheduled_task_owner
      ON assistant_scheduled_task(project_id, task_id);
    CREATE TABLE IF NOT EXISTS assistant_topic (
      topic_id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL, title TEXT NOT NULL, session_id TEXT,
      session_workspace_path TEXT, revision INTEGER NOT NULL, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, tombstone_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS assistant_turn (
      turn_id TEXT PRIMARY KEY, topic_id TEXT NOT NULL, ordinal INTEGER NOT NULL, kind TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'composer', parts TEXT NOT NULL, assistant_revision INTEGER NOT NULL,
      session_id TEXT, message_id TEXT, operation_id TEXT, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assistant_operation (
      operation_id TEXT PRIMARY KEY, topic_id TEXT, type TEXT, payload_hash TEXT NOT NULL, state TEXT NOT NULL,
      phase TEXT NOT NULL DEFAULT 'admitted', response TEXT, error_code TEXT, attempt INTEGER NOT NULL DEFAULT 0,
      lease_expires_at INTEGER, session_id TEXT, message_id TEXT, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assistant_session_history (
      assistant_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, directory TEXT,
      created_at INTEGER NOT NULL, PRIMARY KEY (assistant_id, session_id)
    );
    CREATE INDEX IF NOT EXISTS assistant_session_history_ordinal
      ON assistant_session_history(assistant_id, ordinal);
    CREATE TABLE IF NOT EXISTS assistant_message_mirror (
      assistant_id TEXT NOT NULL, session_id TEXT NOT NULL, message_id TEXT NOT NULL, info_json TEXT NOT NULL,
      ordinal INTEGER NOT NULL, covered INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      PRIMARY KEY (assistant_id, session_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS assistant_message_mirror_page
      ON assistant_message_mirror(assistant_id, session_id, ordinal, message_id);
    CREATE TABLE IF NOT EXISTS assistant_message_part_mirror (
      assistant_id TEXT NOT NULL, session_id TEXT NOT NULL, message_id TEXT NOT NULL, part_id TEXT NOT NULL,
      part_json TEXT NOT NULL, ordinal INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (assistant_id, session_id, message_id, part_id)
    );
    CREATE INDEX IF NOT EXISTS assistant_message_part_mirror_message
      ON assistant_message_part_mirror(assistant_id, session_id, message_id, ordinal, part_id);
    CREATE TABLE IF NOT EXISTS assistant_message_backfill (
      assistant_id TEXT NOT NULL, session_id TEXT NOT NULL, cursor TEXT, complete INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL, PRIMARY KEY (assistant_id, session_id)
    );
    CREATE TABLE IF NOT EXISTS assistant_project_watch (
      id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL, project_id TEXT NOT NULL, directory TEXT NOT NULL,
      instructions TEXT NOT NULL, qa_model TEXT NOT NULL, fixer_model TEXT, reuse_source INTEGER NOT NULL,
      qa_session_id TEXT, created_at INTEGER NOT NULL, UNIQUE (assistant_id, project_id)
    );
    CREATE INDEX IF NOT EXISTS assistant_project_watch_directory ON assistant_project_watch(directory);
    CREATE TABLE IF NOT EXISTS assistant_project_watch_delivery (
      id INTEGER PRIMARY KEY AUTOINCREMENT, watch_id TEXT NOT NULL, source_id TEXT NOT NULL,
      source_message_id TEXT NOT NULL, session_id TEXT NOT NULL, message_id TEXT,
      stage TEXT NOT NULL DEFAULT 'source', fix_count INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'queued', status TEXT NOT NULL DEFAULT 'complete', claimed_at INTEGER,
      UNIQUE (watch_id, source_id, source_message_id)
    );
    CREATE INDEX IF NOT EXISTS assistant_project_watch_delivery_state
      ON assistant_project_watch_delivery(watch_id, state, id);
    CREATE INDEX IF NOT EXISTS assistant_project_watch_worker ON assistant_project_watch_delivery(message_id);
    CREATE TABLE IF NOT EXISTS assistant_trigger (
      trigger_id TEXT PRIMARY KEY,
      assistant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      kind TEXT NOT NULL,
      config TEXT NOT NULL,
      source TEXT NOT NULL,
      once INTEGER NOT NULL DEFAULT 0,
      overlap TEXT NOT NULL DEFAULT 'queue',
      script_state TEXT,
      script_dependencies TEXT,
      last_run_at INTEGER,
      last_status TEXT,
      last_error TEXT,
      last_run_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS assistant_trigger_assistant
      ON assistant_trigger(assistant_id, enabled, created_at DESC);
    CREATE INDEX IF NOT EXISTS assistant_trigger_kind
      ON assistant_trigger(kind, enabled);
    CREATE TABLE IF NOT EXISTS assistant_trigger_event (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trigger_id TEXT NOT NULL,
      assistant_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      source TEXT NOT NULL,
      name TEXT NOT NULL,
      payload TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      run_id TEXT,
      UNIQUE (trigger_id, event_id)
    );
    CREATE INDEX IF NOT EXISTS assistant_trigger_event_queue
      ON assistant_trigger_event(trigger_id, status, id);
  `);
  addColumn(db, 'assistant_v2', 'variant', 'TEXT');
  addColumn(db, 'assistant_v2', 'mode', "TEXT NOT NULL DEFAULT 'continuous'");
  addColumn(db, 'assistant_v2', 'avatar_seed', 'TEXT');
  addColumn(db, 'assistant_v2', 'pinned_at', 'INTEGER');
  addColumn(db, 'assistant_contact_message', 'from_assistant_id', 'TEXT');
  addColumn(db, 'assistant_contact_message', 'from_assistant_name', 'TEXT');
  addColumn(db, 'assistant_contact_context_boundary', 'assistant_after_ordinal', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'assistant_contact_watch', 'resume_allowed', 'INTEGER NOT NULL DEFAULT 1');
  // Subscription lifetime is separate from notification permission and baseline status.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('assistant_contact_watch') WHERE name = 'active'").get()) {
    db.transaction(() => {
      db.exec('ALTER TABLE assistant_contact_watch ADD COLUMN active INTEGER NOT NULL DEFAULT 1');
      db.exec("UPDATE assistant_contact_watch SET active=0 WHERE status NOT IN ('busy','question')");
    });
  }
  // Delivery watermark: assign prompt message ID so reused-session settle
  // only counts assistant tails that belong to this delivery.
  addColumn(db, 'assistant_contact_watch', 'message_id', 'TEXT');
  addColumn(db, 'assistant_contact_watch', 'remote_resume_pending', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'assistant_contact_attachment', 'retired_at', 'INTEGER');
  addColumn(db, 'assistant_session_history', 'directory', 'TEXT');
  addColumn(db, 'assistant_message_mirror', 'covered', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'assistant_share_operation', 'attempt', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'assistant_share_operation', 'lease_expires_at', 'INTEGER');

  // Recover the latest error, but remove legacy errors superseded by newer contact updates.
  db.transaction(() => cleanupSupersededContactErrors(db));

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

/** Removes contact error rows superseded by a newer message in the same assistant transcript. */
export function cleanupSupersededContactErrors(db: SqliteDb): void {
  const superseded = `SELECT m.message_id FROM assistant_contact_message m
      WHERE m.status = 'error' AND EXISTS (
        SELECT 1 FROM assistant_contact_message newer
        WHERE newer.assistant_id = m.assistant_id
          AND (newer.ordinal > m.ordinal OR (newer.ordinal = m.ordinal AND newer.message_id > m.message_id))
      )`;
  db.exec(`
      DELETE FROM assistant_contact_part WHERE message_id IN (
        ${superseded}
      );
      DELETE FROM assistant_contact_message WHERE message_id IN (${superseded});
    `);
}
