import crypto from 'node:crypto';
import { openSqliteDb, type SqliteDb } from '../../../core/sqlite.ts';
import type {
  AttemptRecord,
  ConflictBranch,
  ConsumerCursorRecord,
  ConsumerKind,
  DeliveryStage,
  DispatchMode,
  Identity,
  InputRef,
  JobKeyParts,
  JobReceipt,
  JobRecord,
  JobResultPayload,
  JobState,
  KnowledgeEntityType,
  MatterHistoryEvent,
  MatterLinkRef,
  MatterRecord,
  MatterStatus,
  MemoryBackfillBatch,
  MemoryBackfillDays,
  MemoryBackfillState,
  MemoryRecord,
  MemoryRun,
  MemorySourceRef,
  MutationOrigin,
  ScheduleDefinitionRecord,
  ScheduledTriggerRecord,
  SummaryEvidenceRef,
  SummaryRecord,
  TurnRange,
} from './contracts.ts';

export function buildJobKey(parts: JobKeyParts): string {
  return JSON.stringify([
    parts.spaceId,
    parts.sid,
    parts.settledTurnRange.from,
    parts.settledTurnRange.to,
    parts.inputRevision,
    parts.consumer,
    parts.recipeVersion,
  ]);
}

export function stableHash(value: unknown): string {
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    if (rec[key] === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(rec[key])}`);
  }
  return `{${pairs.join(',')}}`;
}

export interface OutboxRow {
  readonly id: number;
  readonly scope: string;
  readonly key: string;
  readonly value: string | null;
  readonly createdAt: number;
}

export interface WorkerDedupRow {
  readonly jobId: string;
  readonly attempt: number;
  readonly sourceInstanceId: string;
  readonly writerEpoch: number;
  readonly grantToken: string;
  readonly state: 'running' | 'computed' | 'submitted' | 'accepted' | 'rejected' | 'cancelled' | 'needs_review';
  readonly modelRequestId?: string;
  readonly resultJson?: string;
  readonly resultDigest?: string;
  readonly updatedAt: number;
}

export interface AutomationMeta {
  readonly writerEpoch: number;
}

export interface MemoryInitRequestRow {
  readonly requestId: string;
  readonly daysJson: string;
  readonly selectedJson: string;
  readonly batchId: string | null;
  readonly createdAt: number;
}

export interface PersistedBackfillBatch {
  readonly id: string;
  readonly requestId: string;
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly revision: number;
  readonly days: Exclude<MemoryBackfillDays, 0>;
  readonly state: MemoryBackfillState;
  readonly cutoffAt: number;
  readonly windowStart: number | null;
  readonly policySince: number;
  readonly policyEpoch: number;
  readonly modelID?: string;
  readonly callerPrincipal: Identity;
  readonly scanCursor: string | null;
  readonly manifestFinalized: boolean;
  readonly completed: number;
  readonly total: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface BackfillSessionRow {
  readonly batchId: string;
  readonly sid: string;
  readonly projectId: string;
  readonly sortOrder: number;
  readonly turnCursor: string | null;
  readonly turnsScanned: number;
  readonly status: 'queued' | 'scanning' | 'processing' | 'completed' | 'failed' | 'cancelled';
  readonly updatedAt: number;
}

export function toPublicBackfillBatch(batch: PersistedBackfillBatch): MemoryBackfillBatch {
  return {
    id: batch.id,
    revision: batch.revision,
    days: batch.days,
    state: batch.state,
    completed: batch.completed,
    ...(batch.manifestFinalized && batch.total !== null ? { total: batch.total } : {}),
    updatedAt: batch.updatedAt,
    ...(batch.modelID ? { modelID: batch.modelID } : {}),
  };
}

interface JobDbRow {
  job_id: string;
  job_key: string;
  space_id: string;
  sid: string;
  project_id: string;
  settled_turn_from: string;
  settled_turn_to: string;
  settled_turn_from_order: number;
  settled_turn_to_order: number;
  input_revision: string;
  consumer: string;
  recipe_version: string;
  state: string;
  writer_epoch: number;
  attempt: number;
  worker_instance_id: string | null;
  expires_at: number | null;
  input_ref_json: string;
  expected_entity_versions_json: string;
  next_retry_at: number | null;
  retry_count: number;
  max_retries: number;
  dispatch_mode: string;
  purpose: string | null;
  batch_id: string | null;
  receipt_json: string | null;
  created_at: number;
  updated_at: number;
}

interface AttemptDbRow {
  job_id: string;
  attempt: number;
  worker_instance_id: string;
  worker_device_id: string;
  grant_token_hash: string;
  lease_expires_at: number;
  cancelled: number;
  model_request_id: string | null;
  delivery_stage: string;
  result_digest: string | null;
  created_at: number;
  updated_at: number;
}

interface CursorDbRow {
  source_instance: string;
  writer_epoch: number;
  consumer: string;
  last_event_seq: number;
  last_settled_turn_id: string | null;
  last_settled_turn_order: number;
  updated_at: number;
}

interface MemoryDbRow {
  id: string;
  scope: string;
  agent_key: string | null;
  kind: string;
  body: string;
  revision: number;
  sources_json: string;
  forgotten_revision: number | null;
  forgotten_at: number | null;
  conflict_branches_json: string;
  status: string;
  updated_at: number;
  updated_by: string;
  last_origin: string;
}

interface MatterDbRow {
  id: string;
  project_id: string;
  title: string;
  progress: string;
  status: string;
  locked_fields_json: string;
  links_json: string;
  revision: number;
  history_refs_json: string;
  conflict_branches_json: string;
  updated_at: number;
  updated_by: string;
  last_origin: string;
}

interface SummaryDbRow {
  id: string;
  sid: string;
  project_id: string;
  range_json: string;
  input_revision: string;
  recipe_version: string;
  conclusions_json: string;
  remaining_json: string;
  evidence_refs_json: string;
  status: string;
  job_id: string | null;
  revision: number;
  updated_at: number;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class AutomationStore {
  constructor(public readonly db: SqliteDb) {}

  static async open(dbPath: string): Promise<AutomationStore> {
    const db = await openSqliteDb(dbPath, { wal: true, foreignKeys: true });
    const store = new AutomationStore(db);
    store.migrate();
    store.ensureScheduledTriggerColumns();
    store.ensureAutomationJobColumns();
    return store;
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS automation_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS consumer_cursor (
        source_instance TEXT NOT NULL,
        writer_epoch INTEGER NOT NULL,
        consumer TEXT NOT NULL,
        last_event_seq INTEGER NOT NULL,
        last_settled_turn_id TEXT,
        last_settled_turn_order INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (source_instance, writer_epoch, consumer)
      );

      CREATE TABLE IF NOT EXISTS automation_job (
        job_id TEXT PRIMARY KEY,
        job_key TEXT NOT NULL UNIQUE,
        space_id TEXT NOT NULL,
        sid TEXT NOT NULL,
        project_id TEXT NOT NULL,
        settled_turn_from TEXT NOT NULL,
        settled_turn_to TEXT NOT NULL,
        settled_turn_from_order INTEGER NOT NULL,
        settled_turn_to_order INTEGER NOT NULL,
        input_revision TEXT NOT NULL,
        consumer TEXT NOT NULL,
        recipe_version TEXT NOT NULL,
        state TEXT NOT NULL,
        writer_epoch INTEGER NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        worker_instance_id TEXT,
        expires_at INTEGER,
        input_ref_json TEXT NOT NULL,
        expected_entity_versions_json TEXT NOT NULL DEFAULT '{}',
        next_retry_at INTEGER,
        retry_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 3,
        dispatch_mode TEXT NOT NULL DEFAULT 'source',
        purpose TEXT,
        batch_id TEXT,
        receipt_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_auto_job_state ON automation_job(state, next_retry_at);
      CREATE INDEX IF NOT EXISTS idx_auto_job_sid_consumer ON automation_job(sid, consumer, state);
      CREATE INDEX IF NOT EXISTS idx_auto_memory_runs ON automation_job(updated_at DESC, job_id)
        WHERE consumer IN ('memory','matter','summary');

      CREATE TABLE IF NOT EXISTS automation_attempt (
        job_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        worker_instance_id TEXT NOT NULL,
        worker_device_id TEXT NOT NULL,
        grant_token_hash TEXT NOT NULL,
        lease_expires_at INTEGER NOT NULL,
        cancelled INTEGER NOT NULL DEFAULT 0,
        model_request_id TEXT,
        delivery_stage TEXT NOT NULL,
        result_digest TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (job_id, attempt),
        FOREIGN KEY (job_id) REFERENCES automation_job(job_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS automation_result (
        job_id TEXT PRIMARY KEY,
        writer_epoch INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        input_revision TEXT NOT NULL,
        expected_entity_versions_json TEXT NOT NULL,
        result_digest TEXT NOT NULL,
        proposed_changes_json TEXT NOT NULL,
        accepted_at INTEGER NOT NULL,
        FOREIGN KEY (job_id) REFERENCES automation_job(job_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS worker_attempt_dedup (
        job_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        source_instance_id TEXT NOT NULL,
        writer_epoch INTEGER NOT NULL,
        grant_token TEXT NOT NULL,
        state TEXT NOT NULL,
        model_request_id TEXT,
        result_json TEXT,
        result_digest TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (job_id, attempt)
      );

      CREATE TABLE IF NOT EXISTS scheduled_trigger_run (
        run_key TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        schedule_revision TEXT NOT NULL,
        scheduled_instant TEXT NOT NULL,
        accepted_by_instance_id TEXT NOT NULL,
        authority_instance_id TEXT,
        status TEXT NOT NULL,
        result_json TEXT,
        error TEXT,
        accepted_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schedule_definition (
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        owner_instance_id TEXT NOT NULL,
        schedule_revision TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        name TEXT NOT NULL,
        schedule_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, task_id)
      );

      CREATE TABLE IF NOT EXISTS replica_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS knowledge_memory (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        agent_key TEXT,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        revision INTEGER NOT NULL,
        sources_json TEXT NOT NULL DEFAULT '[]',
        forgotten_revision INTEGER,
        forgotten_at INTEGER,
        conflict_branches_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active',
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL,
        last_origin TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_k_memory_scope ON knowledge_memory(scope, status);

      CREATE TABLE IF NOT EXISTS knowledge_forgotten_barrier (
        memory_id TEXT NOT NULL,
        sid TEXT NOT NULL,
        message_id TEXT NOT NULL,
        input_revision TEXT NOT NULL,
        forgotten_revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (memory_id, sid, message_id, input_revision)
      );
      CREATE INDEX IF NOT EXISTS idx_k_barrier_source ON knowledge_forgotten_barrier(sid, message_id, input_revision);

      CREATE TABLE IF NOT EXISTS knowledge_matter (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        progress TEXT NOT NULL,
        status TEXT NOT NULL,
        locked_fields_json TEXT NOT NULL DEFAULT '[]',
        links_json TEXT NOT NULL DEFAULT '[]',
        revision INTEGER NOT NULL,
        history_refs_json TEXT NOT NULL DEFAULT '[]',
        conflict_branches_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL,
        last_origin TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_k_matter_project ON knowledge_matter(project_id, status);

      CREATE TABLE IF NOT EXISTS knowledge_summary (
        id TEXT PRIMARY KEY,
        sid TEXT NOT NULL,
        project_id TEXT NOT NULL,
        range_json TEXT NOT NULL,
        input_revision TEXT NOT NULL,
        recipe_version TEXT NOT NULL,
        conclusions_json TEXT NOT NULL DEFAULT '[]',
        remaining_json TEXT NOT NULL DEFAULT '[]',
        evidence_refs_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active',
        job_id TEXT,
        revision INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_k_summary_sid ON knowledge_summary(sid, status);
      CREATE INDEX IF NOT EXISTS idx_k_summary_job ON knowledge_summary(job_id);

      CREATE TABLE IF NOT EXISTS knowledge_mutation_op (
        operation_id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        outcome_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS knowledge_partition_state (
        partition_key TEXT PRIMARY KEY,
        job_id TEXT,
        synced INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memory_init_request (
        request_id TEXT PRIMARY KEY,
        days_json TEXT NOT NULL,
        selected_json TEXT NOT NULL,
        batch_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memory_backfill_batch (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL UNIQUE,
        space_id TEXT NOT NULL,
        source_instance TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        days_raw TEXT NOT NULL,
        state TEXT NOT NULL,
        cutoff_at INTEGER NOT NULL,
        window_start INTEGER,
        policy_since INTEGER NOT NULL,
        policy_epoch INTEGER NOT NULL,
        model_id TEXT,
        caller_principal_json TEXT NOT NULL,
        scan_cursor TEXT,
        manifest_finalized INTEGER NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0,
        total INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_backfill_batch_scope
        ON memory_backfill_batch(space_id, source_instance, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_backfill_batch_state
        ON memory_backfill_batch(state, created_at ASC);

      CREATE TABLE IF NOT EXISTS memory_backfill_session (
        batch_id TEXT NOT NULL,
        sid TEXT NOT NULL,
        project_id TEXT NOT NULL,
        sort_order INTEGER NOT NULL,
        turn_cursor TEXT,
        turns_scanned INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'queued',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (batch_id, sid),
        FOREIGN KEY (batch_id) REFERENCES memory_backfill_batch(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_backfill_session_status
        ON memory_backfill_session(batch_id, status, sort_order ASC);

      CREATE TABLE IF NOT EXISTS memory_turn_coverage (
        space_id TEXT NOT NULL,
        source_instance TEXT NOT NULL,
        sid TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        input_revision TEXT NOT NULL,
        consumer TEXT NOT NULL,
        recipe_version TEXT NOT NULL,
        job_id TEXT NOT NULL,
        covered_at INTEGER NOT NULL,
        PRIMARY KEY (space_id, source_instance, sid, turn_id, input_revision, consumer, recipe_version)
      );
      CREATE INDEX IF NOT EXISTS idx_turn_coverage_sid
        ON memory_turn_coverage(space_id, sid, consumer, recipe_version);
    `);
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn);
  }

  close(): void {
    this.db.close();
  }

  // -------------------------------------------------------------------------
  // Metadata
  // -------------------------------------------------------------------------

  ensureWriterEpoch(explicitEpoch?: number): number {
    const row = this.db
      .prepare('SELECT value FROM automation_meta WHERE key = ?')
      .get<{ value: string }>('writer_epoch');
    const persisted = row ? Number(row.value) : 0;
    const effective = Math.max(persisted || 1, explicitEpoch ?? 1);
    this.db
      .prepare('INSERT OR REPLACE INTO automation_meta (key, value) VALUES (?, ?)')
      .run('writer_epoch', String(effective));
    return effective;
  }

  getPolicyEpoch(): number {
    const row = this.db
      .prepare('SELECT value FROM automation_meta WHERE key = ?')
      .get<{ value: string }>('policy_epoch');
    const parsed = row ? Number(row.value) : 1;
    if (!row || !Number.isFinite(parsed) || parsed < 1) {
      this.db
        .prepare('INSERT OR REPLACE INTO automation_meta (key, value) VALUES (?, ?)')
        .run('policy_epoch', '1');
      return 1;
    }
    return Math.floor(parsed);
  }

  bumpPolicyEpoch(): number {
    const next = this.getPolicyEpoch() + 1;
    this.db
      .prepare('INSERT OR REPLACE INTO automation_meta (key, value) VALUES (?, ?)')
      .run('policy_epoch', String(next));
    return next;
  }

  private ensureAutomationJobColumns(): void {
    const cols = this.db
      .prepare('PRAGMA table_info(automation_job)')
      .all<{ name: string }>()
      .map((c) => c.name);
    if (!cols.includes('batch_id')) {
      this.db.exec('ALTER TABLE automation_job ADD COLUMN batch_id TEXT');
    }
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_auto_job_batch ON automation_job(batch_id, state) WHERE batch_id IS NOT NULL',
    );
  }

  // -------------------------------------------------------------------------
  // Consumer cursors
  // -------------------------------------------------------------------------

  getCursor(sourceInstance: string, writerEpoch: number, consumer: ConsumerKind): ConsumerCursorRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM consumer_cursor
         WHERE source_instance = ? AND writer_epoch = ? AND consumer = ?`,
      )
      .get<CursorDbRow>(sourceInstance, writerEpoch, consumer);
    return row ? this.mapCursor(row) : null;
  }

  listCursors(): ConsumerCursorRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM consumer_cursor ORDER BY source_instance, writer_epoch, consumer')
      .all<CursorDbRow>();
    return rows.map((r) => this.mapCursor(r));
  }

  upsertCursor(cursor: ConsumerCursorRecord): void {
    this.db
      .prepare(
        `INSERT INTO consumer_cursor (
          source_instance, writer_epoch, consumer, last_event_seq,
          last_settled_turn_id, last_settled_turn_order, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_instance, writer_epoch, consumer) DO UPDATE SET
          last_event_seq = MAX(consumer_cursor.last_event_seq, excluded.last_event_seq),
          last_settled_turn_id = CASE
            WHEN excluded.last_settled_turn_order >= consumer_cursor.last_settled_turn_order
            THEN excluded.last_settled_turn_id
            ELSE consumer_cursor.last_settled_turn_id
          END,
          last_settled_turn_order = MAX(consumer_cursor.last_settled_turn_order, excluded.last_settled_turn_order),
          updated_at = excluded.updated_at`,
      )
      .run(
        cursor.sourceInstance,
        cursor.writerEpoch,
        cursor.consumer,
        cursor.lastEventSeq,
        cursor.lastSettledTurnId ?? null,
        cursor.lastSettledTurnOrder,
        cursor.updatedAt,
      );
  }

  private mapCursor(row: CursorDbRow): ConsumerCursorRecord {
    return {
      sourceInstance: row.source_instance,
      writerEpoch: row.writer_epoch,
      consumer: row.consumer as ConsumerKind,
      lastEventSeq: row.last_event_seq,
      ...(row.last_settled_turn_id ? { lastSettledTurnId: row.last_settled_turn_id } : {}),
      lastSettledTurnOrder: row.last_settled_turn_order,
      updatedAt: row.updated_at,
    };
  }

  // -------------------------------------------------------------------------
  // Jobs, attempts, results
  // -------------------------------------------------------------------------

  private mapJob(row: JobDbRow): JobRecord {
    return {
      jobId: row.job_id,
      key: row.job_key,
      spaceId: row.space_id,
      sid: row.sid,
      projectId: row.project_id,
      settledTurnRange: {
        from: row.settled_turn_from,
        to: row.settled_turn_to,
        fromOrder: row.settled_turn_from_order,
        toOrder: row.settled_turn_to_order,
      },
      inputRevision: row.input_revision,
      consumer: row.consumer as ConsumerKind,
      recipeVersion: row.recipe_version,
      state: row.state as JobState,
      writerEpoch: row.writer_epoch,
      attempt: row.attempt,
      ...(row.worker_instance_id ? { worker: row.worker_instance_id } : {}),
      ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
      inputRef: safeJsonParse<InputRef>(row.input_ref_json, {
        refId: '',
        sid: row.sid,
        projectId: row.project_id,
        turnRange: {
          from: row.settled_turn_from,
          to: row.settled_turn_to,
          fromOrder: row.settled_turn_from_order,
          toOrder: row.settled_turn_to_order,
        },
        inputRevision: row.input_revision,
        expiresAt: 0,
      }),
      expectedEntityVersions: safeJsonParse<Record<string, number>>(row.expected_entity_versions_json, {}),
      ...(row.next_retry_at !== null ? { nextRetry: row.next_retry_at } : {}),
      retryCount: row.retry_count,
      maxRetries: row.max_retries,
      dispatchMode: row.dispatch_mode as DispatchMode,
      ...(row.purpose ? { purpose: row.purpose } : {}),
      ...(row.batch_id ? { batchId: row.batch_id } : {}),
      ...(row.receipt_json ? { receipt: safeJsonParse<JobReceipt | undefined>(row.receipt_json, undefined) } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getJobById(jobId: string): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM automation_job WHERE job_id = ?').get<JobDbRow>(jobId);
    return row ? this.mapJob(row) : null;
  }

  getJobByKey(key: string): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM automation_job WHERE job_key = ?').get<JobDbRow>(key);
    return row ? this.mapJob(row) : null;
  }

  memoryRuns(limit: number, offset: number, allowed?: (projectId: string) => boolean) {
    const where = `j.consumer IN ('memory','matter','summary')`;
    const total = this.db.prepare(`SELECT count(*) AS n FROM automation_job j WHERE ${where}`).get<{ n: number }>()?.n ?? 0;
    const query = this.db.prepare(`SELECT j.job_id AS jobId, j.consumer, j.state, j.created_at AS createdAt,
      j.updated_at AS updatedAt, j.attempt, j.retry_count AS retryCount, j.project_id AS projectId, j.sid,
      a.delivery_stage AS stage, json_extract(j.receipt_json, '$.model.providerID') AS providerID,
      json_extract(j.receipt_json, '$.model.modelID') AS modelID
      FROM automation_job j LEFT JOIN automation_attempt a ON a.job_id = j.job_id AND a.attempt = j.attempt
      WHERE ${where} ORDER BY j.updated_at DESC, j.job_id LIMIT ? OFFSET ?`);
    if (!allowed) return { items: query.all<MemoryRun>(limit, offset), total };
    const items: MemoryRun[] = [];
    let count = 0;
    for (let at = 0; at < total; at += 256) {
      for (const row of query.all<MemoryRun>(256, at)) {
        if (!allowed(row.projectId)) continue;
        if (count++ >= offset && items.length < limit) items.push(row);
      }
    }
    return { items, total: count };
  }

  listJobs(filter?: { state?: JobState; sid?: string; consumer?: ConsumerKind; batchId?: string }): JobRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.state) {
      clauses.push('state = ?');
      params.push(filter.state);
    }
    if (filter?.sid) {
      clauses.push('sid = ?');
      params.push(filter.sid);
    }
    if (filter?.consumer) {
      clauses.push('consumer = ?');
      params.push(filter.consumer);
    }
    if (filter?.batchId) {
      clauses.push('batch_id = ?');
      params.push(filter.batchId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM automation_job ${where} ORDER BY created_at ASC, job_id ASC`)
      .all<JobDbRow>(...params);
    return rows.map((r) => this.mapJob(r));
  }

  listPendingJobsPrioritized(): JobRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM automation_job
         WHERE state = 'pending'
         ORDER BY CASE WHEN batch_id IS NULL THEN 0 ELSE 1 END ASC, created_at ASC, job_id ASC`,
      )
      .all<JobDbRow>();
    return rows.map((r) => this.mapJob(r));
  }

  listActiveJobsByBatch(batchId: string): JobRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM automation_job
         WHERE batch_id = ? AND state NOT IN ('committed', 'cancelled', 'superseded')
         ORDER BY created_at ASC, job_id ASC`,
      )
      .all<JobDbRow>(batchId);
    return rows.map((r) => this.mapJob(r));
  }

  summarizeActiveBatchJobs(batchId: string): {
    pending: number;
    leased: number;
    retryWait: number;
    minNextRetry: number | null;
  } {
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
           COALESCE(SUM(CASE WHEN state = 'leased' THEN 1 ELSE 0 END), 0) AS leased,
           COALESCE(SUM(CASE WHEN state = 'retry_wait' THEN 1 ELSE 0 END), 0) AS retryWait,
           MIN(CASE WHEN state = 'retry_wait' THEN next_retry_at ELSE NULL END) AS minNextRetry
         FROM automation_job
         WHERE batch_id = ? AND state IN ('pending', 'leased', 'retry_wait')`,
      )
      .get<{ pending: number; leased: number; retryWait: number; minNextRetry: number | null }>(batchId);
    return {
      pending: row?.pending ?? 0,
      leased: row?.leased ?? 0,
      retryWait: row?.retryWait ?? 0,
      minNextRetry: row?.minNextRetry ?? null,
    };
  }

  findCoveringJob(
    spaceId: string,
    sid: string,
    consumer: ConsumerKind,
    recipeVersion: string,
    turnOrder: number,
  ): JobRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM automation_job
         WHERE space_id = ? AND sid = ? AND consumer = ? AND recipe_version = ?
           AND state NOT IN ('cancelled', 'superseded')
           AND settled_turn_from_order <= ? AND settled_turn_to_order >= ?
         LIMIT 1`,
      )
      .get<JobDbRow>(spaceId, sid, consumer, recipeVersion, turnOrder, turnOrder);
    return row ? this.mapJob(row) : null;
  }

  findBlockingFailedJobBefore(
    spaceId: string,
    sid: string,
    consumer: ConsumerKind,
    recipeVersion: string,
    turnOrder: number,
  ): JobRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM automation_job
         WHERE space_id = ? AND sid = ? AND consumer = ? AND recipe_version = ?
           AND state IN ('retry_wait', 'needs_review')
           AND settled_turn_to_order < ?
         ORDER BY settled_turn_to_order DESC
         LIMIT 1`,
      )
      .get<JobDbRow>(spaceId, sid, consumer, recipeVersion, turnOrder);
    return row ? this.mapJob(row) : null;
  }

  findMergeablePendingJob(
    spaceId: string,
    sid: string,
    consumer: ConsumerKind,
    recipeVersion: string,
    turnOrder: number,
  ): JobRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM automation_job
         WHERE space_id = ? AND sid = ? AND consumer = ? AND recipe_version = ?
           AND state = 'pending' AND settled_turn_to_order = ?
         LIMIT 1`,
      )
      .get<JobDbRow>(spaceId, sid, consumer, recipeVersion, turnOrder - 1);
    return row ? this.mapJob(row) : null;
  }

  insertJob(job: JobRecord): void {
    this.db
      .prepare(
        `INSERT INTO automation_job (
          job_id, job_key, space_id, sid, project_id,
          settled_turn_from, settled_turn_to, settled_turn_from_order, settled_turn_to_order,
          input_revision, consumer, recipe_version, state, writer_epoch, attempt,
          worker_instance_id, expires_at, input_ref_json, expected_entity_versions_json,
          next_retry_at, retry_count, max_retries, dispatch_mode, purpose, batch_id, receipt_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        job.jobId,
        job.key,
        job.spaceId,
        job.sid,
        job.projectId,
        job.settledTurnRange.from,
        job.settledTurnRange.to,
        job.settledTurnRange.fromOrder,
        job.settledTurnRange.toOrder,
        job.inputRevision,
        job.consumer,
        job.recipeVersion,
        job.state,
        job.writerEpoch,
        job.attempt,
        job.worker ?? null,
        job.expiresAt ?? null,
        JSON.stringify(job.inputRef),
        JSON.stringify(job.expectedEntityVersions),
        job.nextRetry ?? null,
        job.retryCount,
        job.maxRetries,
        job.dispatchMode,
        job.purpose ?? null,
        job.batchId ?? null,
        job.receipt ? JSON.stringify(job.receipt) : null,
        job.createdAt,
        job.updatedAt,
      );
  }

  updatePendingJobRange(
    jobId: string,
    newRange: TurnRange,
    newInputRevision: string,
    newKey: string,
    newInputRef: InputRef,
    updatedAt: number,
  ): void {
    this.db
      .prepare(
        `UPDATE automation_job
         SET job_key = ?, settled_turn_from = ?, settled_turn_to = ?,
             settled_turn_from_order = ?, settled_turn_to_order = ?,
             input_revision = ?, input_ref_json = ?, updated_at = ?
         WHERE job_id = ? AND state = 'pending'`,
      )
      .run(
        newKey,
        newRange.from,
        newRange.to,
        newRange.fromOrder,
        newRange.toOrder,
        newInputRevision,
        JSON.stringify(newInputRef),
        updatedAt,
        jobId,
      );
  }

  updateJobState(
    jobId: string,
    patch: {
      state: JobState;
      attempt?: number;
      worker?: string | null;
      expiresAt?: number | null;
      nextRetry?: number | null;
      retryCount?: number;
      receipt?: JobReceipt | null;
      updatedAt: number;
    },
  ): void {
    const current = this.getJobById(jobId);
    if (!current) return;
    this.db
      .prepare(
        `UPDATE automation_job
         SET state = ?, attempt = ?, worker_instance_id = ?, expires_at = ?,
             next_retry_at = ?, retry_count = ?, receipt_json = ?, updated_at = ?
         WHERE job_id = ?`,
      )
      .run(
        patch.state,
        patch.attempt ?? current.attempt,
        patch.worker === undefined ? (current.worker ?? null) : patch.worker,
        patch.expiresAt === undefined ? (current.expiresAt ?? null) : patch.expiresAt,
        patch.nextRetry === undefined ? (current.nextRetry ?? null) : patch.nextRetry,
        patch.retryCount ?? current.retryCount,
        patch.receipt === undefined
          ? (current.receipt ? JSON.stringify(current.receipt) : null)
          : patch.receipt
            ? JSON.stringify(patch.receipt)
            : null,
        patch.updatedAt,
        jobId,
      );
  }

  insertAttempt(attempt: AttemptRecord & { grantTokenHash: string }): void {
    this.db
      .prepare(
        `INSERT INTO automation_attempt (
          job_id, attempt, worker_instance_id, worker_device_id, grant_token_hash,
          lease_expires_at, cancelled, model_request_id, delivery_stage, result_digest,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        attempt.jobId,
        attempt.attempt,
        attempt.workerInstanceId,
        attempt.workerDeviceId,
        attempt.grantTokenHash,
        attempt.leaseExpiresAt,
        attempt.cancelled ? 1 : 0,
        attempt.modelRequestId ?? null,
        attempt.deliveryStage,
        attempt.resultDigest ?? null,
        attempt.createdAt,
        attempt.updatedAt,
      );
  }

  getAttempt(jobId: string, attempt: number): (AttemptRecord & { grantTokenHash: string }) | null {
    const row = this.db
      .prepare('SELECT * FROM automation_attempt WHERE job_id = ? AND attempt = ?')
      .get<AttemptDbRow>(jobId, attempt);
    if (!row) return null;
    return {
      jobId: row.job_id,
      attempt: row.attempt,
      workerInstanceId: row.worker_instance_id,
      workerDeviceId: row.worker_device_id,
      grantTokenHash: row.grant_token_hash,
      leaseExpiresAt: row.lease_expires_at,
      cancelled: row.cancelled === 1,
      ...(row.model_request_id ? { modelRequestId: row.model_request_id } : {}),
      deliveryStage: row.delivery_stage as DeliveryStage,
      ...(row.result_digest ? { resultDigest: row.result_digest } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listAttempts(jobId: string): AttemptRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM automation_attempt WHERE job_id = ? ORDER BY attempt ASC')
      .all<AttemptDbRow>(jobId);
    return rows.map((row) => ({
      jobId: row.job_id,
      attempt: row.attempt,
      workerInstanceId: row.worker_instance_id,
      workerDeviceId: row.worker_device_id,
      leaseExpiresAt: row.lease_expires_at,
      cancelled: row.cancelled === 1,
      ...(row.model_request_id ? { modelRequestId: row.model_request_id } : {}),
      deliveryStage: row.delivery_stage as DeliveryStage,
      ...(row.result_digest ? { resultDigest: row.result_digest } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  updateAttempt(
    jobId: string,
    attempt: number,
    patch: {
      leaseExpiresAt?: number;
      cancelled?: boolean;
      modelRequestId?: string;
      deliveryStage?: DeliveryStage;
      resultDigest?: string;
      updatedAt: number;
    },
  ): void {
    const cur = this.getAttempt(jobId, attempt);
    if (!cur) return;
    this.db
      .prepare(
        `UPDATE automation_attempt
         SET lease_expires_at = ?, cancelled = ?, model_request_id = ?,
             delivery_stage = ?, result_digest = ?, updated_at = ?
         WHERE job_id = ? AND attempt = ?`,
      )
      .run(
        patch.leaseExpiresAt ?? cur.leaseExpiresAt,
        patch.cancelled === undefined ? (cur.cancelled ? 1 : 0) : patch.cancelled ? 1 : 0,
        patch.modelRequestId ?? cur.modelRequestId ?? null,
        patch.deliveryStage ?? cur.deliveryStage,
        patch.resultDigest ?? cur.resultDigest ?? null,
        patch.updatedAt,
        jobId,
        attempt,
      );
  }

  getResult(jobId: string): (JobResultPayload & { acceptedAt: number }) | null {
    const row = this.db
      .prepare('SELECT * FROM automation_result WHERE job_id = ?')
      .get<{
        job_id: string;
        writer_epoch: number;
        attempt: number;
        input_revision: string;
        expected_entity_versions_json: string;
        result_digest: string;
        proposed_changes_json: string;
        accepted_at: number;
      }>(jobId);
    if (!row) return null;
    return {
      jobId: row.job_id,
      writerEpoch: row.writer_epoch,
      attempt: row.attempt,
      inputRevision: row.input_revision,
      expectedEntityVersions: safeJsonParse<Record<string, number>>(row.expected_entity_versions_json, {}),
      resultDigest: row.result_digest,
      proposedChanges: safeJsonParse(row.proposed_changes_json, {}),
      acceptedAt: row.accepted_at,
    };
  }

  insertResult(result: JobResultPayload, acceptedAt: number): void {
    this.db
      .prepare(
        `INSERT INTO automation_result (
          job_id, writer_epoch, attempt, input_revision,
          expected_entity_versions_json, result_digest, proposed_changes_json, accepted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        result.jobId,
        result.writerEpoch,
        result.attempt,
        result.inputRevision,
        JSON.stringify(result.expectedEntityVersions),
        result.resultDigest,
        JSON.stringify(result.proposedChanges),
        acceptedAt,
      );
  }

  // -------------------------------------------------------------------------
  // Worker-side persistent dedup & staged results
  // -------------------------------------------------------------------------

  getWorkerAttempt(jobId: string, attempt: number): WorkerDedupRow | null {
    const row = this.db
      .prepare('SELECT * FROM worker_attempt_dedup WHERE job_id = ? AND attempt = ?')
      .get<{
        job_id: string;
        attempt: number;
        source_instance_id: string;
        writer_epoch: number;
        grant_token: string;
        state: string;
        model_request_id: string | null;
        result_json: string | null;
        result_digest: string | null;
        updated_at: number;
      }>(jobId, attempt);
    if (!row) return null;
    return {
      jobId: row.job_id,
      attempt: row.attempt,
      sourceInstanceId: row.source_instance_id,
      writerEpoch: row.writer_epoch,
      grantToken: row.grant_token,
      state: row.state as WorkerDedupRow['state'],
      ...(row.model_request_id ? { modelRequestId: row.model_request_id } : {}),
      ...(row.result_json ? { resultJson: row.result_json } : {}),
      ...(row.result_digest ? { resultDigest: row.result_digest } : {}),
      updatedAt: row.updated_at,
    };
  }

  upsertWorkerAttempt(entry: WorkerDedupRow): void {
    this.db
      .prepare(
        `INSERT INTO worker_attempt_dedup (
          job_id, attempt, source_instance_id, writer_epoch, grant_token,
          state, model_request_id, result_json, result_digest, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(job_id, attempt) DO UPDATE SET
          state = excluded.state,
          model_request_id = COALESCE(excluded.model_request_id, worker_attempt_dedup.model_request_id),
          result_json = COALESCE(excluded.result_json, worker_attempt_dedup.result_json),
          result_digest = COALESCE(excluded.result_digest, worker_attempt_dedup.result_digest),
          updated_at = excluded.updated_at`,
      )
      .run(
        entry.jobId,
        entry.attempt,
        entry.sourceInstanceId,
        entry.writerEpoch,
        entry.grantToken,
        entry.state,
        entry.modelRequestId ?? null,
        entry.resultJson ?? null,
        entry.resultDigest ?? null,
        entry.updatedAt,
      );
  }

  listWorkerStagedResults(): WorkerDedupRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM worker_attempt_dedup WHERE state = 'computed' ORDER BY updated_at ASC`)
      .all<{
        job_id: string;
        attempt: number;
        source_instance_id: string;
        writer_epoch: number;
        grant_token: string;
        state: string;
        model_request_id: string | null;
        result_json: string | null;
        result_digest: string | null;
        updated_at: number;
      }>();
    return rows.map((row) => ({
      jobId: row.job_id,
      attempt: row.attempt,
      sourceInstanceId: row.source_instance_id,
      writerEpoch: row.writer_epoch,
      grantToken: row.grant_token,
      state: row.state as WorkerDedupRow['state'],
      ...(row.model_request_id ? { modelRequestId: row.model_request_id } : {}),
      ...(row.result_json ? { resultJson: row.result_json } : {}),
      ...(row.result_digest ? { resultDigest: row.result_digest } : {}),
      updatedAt: row.updated_at,
    }));
  }

  // -------------------------------------------------------------------------
  // Scheduled trigger logical runs & schedule definitions
  // -------------------------------------------------------------------------

  private ensureScheduledTriggerColumns(): void {
    const cols = this.db
      .prepare('PRAGMA table_info(scheduled_trigger_run)')
      .all<{ name: string }>()
      .map((c) => c.name);
    if (!cols.includes('authority_instance_id')) {
      this.db.exec('ALTER TABLE scheduled_trigger_run ADD COLUMN authority_instance_id TEXT');
    }
    if (!cols.includes('error')) {
      this.db.exec('ALTER TABLE scheduled_trigger_run ADD COLUMN error TEXT');
    }
  }

  getScheduledTrigger(runKey: string): ScheduledTriggerRecord | null {
    const row = this.db
      .prepare('SELECT * FROM scheduled_trigger_run WHERE run_key = ?')
      .get<{
        run_key: string;
        task_id: string;
        schedule_revision: string;
        scheduled_instant: string;
        accepted_by_instance_id: string;
        authority_instance_id: string | null;
        status: string;
        result_json: string | null;
        error: string | null;
        accepted_at: number;
        updated_at: number;
      }>(runKey);
    if (!row) return null;
    return {
      runKey: row.run_key,
      taskId: row.task_id,
      scheduleRevision: row.schedule_revision,
      scheduledInstant: row.scheduled_instant,
      acceptedByInstanceId: row.accepted_by_instance_id,
      ...(row.authority_instance_id ? { authorityInstanceId: row.authority_instance_id } : {}),
      status: row.status as ScheduledTriggerRecord['status'],
      ...(row.result_json ? { result: safeJsonParse<Record<string, unknown>>(row.result_json, {}) } : {}),
      ...(row.error ? { error: row.error } : {}),
      acceptedAt: row.accepted_at,
      updatedAt: row.updated_at,
    };
  }

  insertScheduledTrigger(record: ScheduledTriggerRecord): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO scheduled_trigger_run (
          run_key, task_id, schedule_revision, scheduled_instant,
          accepted_by_instance_id, authority_instance_id, status, result_json, error, accepted_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.runKey,
        record.taskId,
        record.scheduleRevision,
        record.scheduledInstant,
        record.acceptedByInstanceId,
        record.authorityInstanceId ?? null,
        record.status,
        record.result ? JSON.stringify(record.result) : null,
        record.error ?? null,
        record.acceptedAt,
        record.updatedAt,
      );
    return res.changes > 0;
  }

  upsertScheduledTrigger(record: ScheduledTriggerRecord): void {
    this.db
      .prepare(
        `INSERT INTO scheduled_trigger_run (
          run_key, task_id, schedule_revision, scheduled_instant,
          accepted_by_instance_id, authority_instance_id, status, result_json, error, accepted_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_key) DO UPDATE SET
          accepted_by_instance_id = excluded.accepted_by_instance_id,
          authority_instance_id = COALESCE(excluded.authority_instance_id, scheduled_trigger_run.authority_instance_id),
          status = excluded.status,
          result_json = COALESCE(excluded.result_json, scheduled_trigger_run.result_json),
          error = excluded.error,
          updated_at = MAX(scheduled_trigger_run.updated_at, excluded.updated_at)`,
      )
      .run(
        record.runKey,
        record.taskId,
        record.scheduleRevision,
        record.scheduledInstant,
        record.acceptedByInstanceId,
        record.authorityInstanceId ?? null,
        record.status,
        record.result ? JSON.stringify(record.result) : null,
        record.error ?? null,
        record.acceptedAt,
        record.updatedAt,
      );
  }

  deleteScheduledTrigger(runKey: string): void {
    this.db.prepare('DELETE FROM scheduled_trigger_run WHERE run_key = ?').run(runKey);
  }

  getScheduleDefinition(projectId: string, taskId: string): ScheduleDefinitionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM schedule_definition WHERE project_id = ? AND task_id = ?')
      .get<{
        project_id: string;
        task_id: string;
        owner_instance_id: string;
        schedule_revision: string;
        enabled: number;
        name: string;
        schedule_json: string;
        updated_at: number;
      }>(projectId, taskId);
    if (!row) return null;
    return {
      projectId: row.project_id,
      taskId: row.task_id,
      ownerInstanceId: row.owner_instance_id,
      scheduleRevision: row.schedule_revision,
      enabled: row.enabled === 1,
      name: row.name,
      schedule: safeJsonParse<Record<string, unknown>>(row.schedule_json, {}),
      updatedAt: row.updated_at,
    };
  }

  upsertScheduleDefinition(def: ScheduleDefinitionRecord): void {
    this.db
      .prepare(
        `INSERT INTO schedule_definition (
          project_id, task_id, owner_instance_id, schedule_revision,
          enabled, name, schedule_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, task_id) DO UPDATE SET
          owner_instance_id = excluded.owner_instance_id,
          schedule_revision = excluded.schedule_revision,
          enabled = excluded.enabled,
          name = excluded.name,
          schedule_json = excluded.schedule_json,
          updated_at = excluded.updated_at
        WHERE excluded.updated_at >= schedule_definition.updated_at`,
      )
      .run(
        def.projectId,
        def.taskId,
        def.ownerInstanceId,
        def.scheduleRevision,
        def.enabled ? 1 : 0,
        def.name,
        JSON.stringify(def.schedule),
        def.updatedAt,
      );
  }

  // -------------------------------------------------------------------------
  // Replica outbox (written atomically inside SQLite transactions)
  // -------------------------------------------------------------------------

  enqueueOutbox(scope: string, key: string, value: string | null, createdAt: number): void {
    this.db
      .prepare('INSERT INTO replica_outbox (scope, key, value, created_at) VALUES (?, ?, ?, ?)')
      .run(scope, key, value, createdAt);
  }

  listOutbox(limit = 200): OutboxRow[] {
    const rows = this.db
      .prepare('SELECT id, scope, key, value, created_at FROM replica_outbox ORDER BY id ASC LIMIT ?')
      .all<{ id: number; scope: string; key: string; value: string | null; created_at: number }>(limit);
    return rows.map((r) => ({
      id: r.id,
      scope: r.scope,
      key: r.key,
      value: r.value,
      createdAt: r.created_at,
    }));
  }

  deleteOutboxIds(ids: readonly number[]): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(',');
    this.db.prepare(`DELETE FROM replica_outbox WHERE id IN (${placeholders})`).run(...ids);
  }

  // -------------------------------------------------------------------------
  // Y8 · Knowledge tables (Memory, Forgotten Barriers, Matter, Summary, Ops)
  // -------------------------------------------------------------------------

  private mapMemory(row: MemoryDbRow): MemoryRecord {
    return {
      id: row.id,
      scope: row.scope,
      ...(row.agent_key ? { agentKey: row.agent_key } : {}),
      kind: row.kind,
      body: row.body,
      revision: row.revision,
      sources: safeJsonParse<MemorySourceRef[]>(row.sources_json, []),
      ...(row.forgotten_revision !== null ? { forgottenRevision: row.forgotten_revision } : {}),
      ...(row.forgotten_at !== null ? { forgottenAt: row.forgotten_at } : {}),
      conflictBranches: safeJsonParse<ConflictBranch[]>(row.conflict_branches_json, []),
      status: row.status as MemoryRecord['status'],
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      lastOrigin: row.last_origin as MutationOrigin,
    };
  }

  getMemory(id: string): MemoryRecord | null {
    const row = this.db.prepare('SELECT * FROM knowledge_memory WHERE id = ?').get<MemoryDbRow>(id);
    return row ? this.mapMemory(row) : null;
  }

  listMemories(): MemoryRecord[] {
    const rows = this.db.prepare('SELECT * FROM knowledge_memory ORDER BY updated_at DESC, id ASC').all<MemoryDbRow>();
    return rows.map((r) => this.mapMemory(r));
  }

  upsertMemory(record: MemoryRecord): void {
    this.db
      .prepare(
        `INSERT INTO knowledge_memory (
          id, scope, agent_key, kind, body, revision, sources_json,
          forgotten_revision, forgotten_at, conflict_branches_json,
          status, updated_at, updated_by, last_origin
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          scope = excluded.scope,
          agent_key = excluded.agent_key,
          kind = excluded.kind,
          body = excluded.body,
          revision = excluded.revision,
          sources_json = excluded.sources_json,
          forgotten_revision = excluded.forgotten_revision,
          forgotten_at = excluded.forgotten_at,
          conflict_branches_json = excluded.conflict_branches_json,
          status = excluded.status,
          updated_at = excluded.updated_at,
          updated_by = excluded.updated_by,
          last_origin = excluded.last_origin`,
      )
      .run(
        record.id,
        record.scope,
        record.agentKey ?? null,
        record.kind,
        record.body,
        record.revision,
        JSON.stringify(record.sources),
        record.forgottenRevision ?? null,
        record.forgottenAt ?? null,
        JSON.stringify(record.conflictBranches),
        record.status,
        record.updatedAt,
        record.updatedBy,
        record.lastOrigin,
      );
  }

  addForgottenBarrier(memoryId: string, source: MemorySourceRef, forgottenRevision: number, createdAt: number): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO knowledge_forgotten_barrier (
          memory_id, sid, message_id, input_revision, forgotten_revision, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(memoryId, source.sid, source.messageId, source.inputRevision, forgottenRevision, createdAt);
  }

  hasForgottenBarrierForSource(source: MemorySourceRef): { memoryId: string; forgottenRevision: number } | null {
    const row = this.db
      .prepare(
        `SELECT memory_id, forgotten_revision FROM knowledge_forgotten_barrier
         WHERE sid = ? AND message_id = ? AND input_revision = ?
         LIMIT 1`,
      )
      .get<{ memory_id: string; forgotten_revision: number }>(source.sid, source.messageId, source.inputRevision);
    return row ? { memoryId: row.memory_id, forgottenRevision: row.forgotten_revision } : null;
  }

  listForgottenBarriersForMemory(memoryId: string): Array<MemorySourceRef & { forgottenRevision: number }> {
    const rows = this.db
      .prepare(
        `SELECT sid, message_id, input_revision, forgotten_revision
         FROM knowledge_forgotten_barrier WHERE memory_id = ?`,
      )
      .all<{ sid: string; message_id: string; input_revision: string; forgotten_revision: number }>(memoryId);
    return rows.map((r) => ({
      sid: r.sid,
      messageId: r.message_id,
      inputRevision: r.input_revision,
      forgottenRevision: r.forgotten_revision,
    }));
  }

  private mapMatter(row: MatterDbRow): MatterRecord {
    return {
      id: row.id,
      projectId: row.project_id,
      title: row.title,
      progress: row.progress,
      status: row.status as MatterStatus,
      lockedFields: safeJsonParse<string[]>(row.locked_fields_json, []),
      links: safeJsonParse<MatterLinkRef[]>(row.links_json, []),
      revision: row.revision,
      historyRefs: safeJsonParse<MatterHistoryEvent[]>(row.history_refs_json, []),
      conflictBranches: safeJsonParse<ConflictBranch[]>(row.conflict_branches_json, []),
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      lastOrigin: row.last_origin as MutationOrigin,
    };
  }

  getMatter(id: string): MatterRecord | null {
    const row = this.db.prepare('SELECT * FROM knowledge_matter WHERE id = ?').get<MatterDbRow>(id);
    return row ? this.mapMatter(row) : null;
  }

  listMatters(): MatterRecord[] {
    const rows = this.db.prepare('SELECT * FROM knowledge_matter ORDER BY updated_at DESC, id ASC').all<MatterDbRow>();
    return rows.map((r) => this.mapMatter(r));
  }

  upsertMatter(record: MatterRecord): void {
    this.db
      .prepare(
        `INSERT INTO knowledge_matter (
          id, project_id, title, progress, status, locked_fields_json,
          links_json, revision, history_refs_json, conflict_branches_json,
          updated_at, updated_by, last_origin
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          project_id = excluded.project_id,
          title = excluded.title,
          progress = excluded.progress,
          status = excluded.status,
          locked_fields_json = excluded.locked_fields_json,
          links_json = excluded.links_json,
          revision = excluded.revision,
          history_refs_json = excluded.history_refs_json,
          conflict_branches_json = excluded.conflict_branches_json,
          updated_at = excluded.updated_at,
          updated_by = excluded.updated_by,
          last_origin = excluded.last_origin`,
      )
      .run(
        record.id,
        record.projectId,
        record.title,
        record.progress,
        record.status,
        JSON.stringify(record.lockedFields),
        JSON.stringify(record.links),
        record.revision,
        JSON.stringify(record.historyRefs),
        JSON.stringify(record.conflictBranches),
        record.updatedAt,
        record.updatedBy,
        record.lastOrigin,
      );
  }

  private mapSummary(row: SummaryDbRow): SummaryRecord {
    return {
      id: row.id,
      sid: row.sid,
      projectId: row.project_id,
      range: safeJsonParse<TurnRange>(row.range_json, { from: '', to: '', fromOrder: 0, toOrder: 0 }),
      inputRevision: row.input_revision,
      recipeVersion: row.recipe_version,
      conclusions: safeJsonParse<string[]>(row.conclusions_json, []),
      remaining: safeJsonParse<string[]>(row.remaining_json, []),
      evidenceRefs: safeJsonParse<SummaryEvidenceRef[]>(row.evidence_refs_json, []),
      status: row.status as SummaryRecord['status'],
      ...(row.job_id ? { jobId: row.job_id } : {}),
      revision: row.revision,
      updatedAt: row.updated_at,
    };
  }

  getSummary(id: string): SummaryRecord | null {
    const row = this.db.prepare('SELECT * FROM knowledge_summary WHERE id = ?').get<SummaryDbRow>(id);
    return row ? this.mapSummary(row) : null;
  }

  listSummaries(): SummaryRecord[] {
    const rows = this.db.prepare('SELECT * FROM knowledge_summary ORDER BY updated_at DESC, id ASC').all<SummaryDbRow>();
    return rows.map((r) => this.mapSummary(r));
  }

  upsertSummary(record: SummaryRecord): void {
    this.db
      .prepare(
        `INSERT INTO knowledge_summary (
          id, sid, project_id, range_json, input_revision, recipe_version,
          conclusions_json, remaining_json, evidence_refs_json,
          status, job_id, revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          sid = excluded.sid,
          project_id = excluded.project_id,
          range_json = excluded.range_json,
          input_revision = excluded.input_revision,
          recipe_version = excluded.recipe_version,
          conclusions_json = excluded.conclusions_json,
          remaining_json = excluded.remaining_json,
          evidence_refs_json = excluded.evidence_refs_json,
          status = excluded.status,
          job_id = excluded.job_id,
          revision = excluded.revision,
          updated_at = excluded.updated_at`,
      )
      .run(
        record.id,
        record.sid,
        record.projectId,
        JSON.stringify(record.range),
        record.inputRevision,
        record.recipeVersion,
        JSON.stringify(record.conclusions),
        JSON.stringify(record.remaining),
        JSON.stringify(record.evidenceRefs),
        record.status,
        record.jobId ?? null,
        record.revision,
        record.updatedAt,
      );
  }

  getMutationOp(operationId: string): { entityType: KnowledgeEntityType; entityId: string; outcomeJson: string } | null {
    const row = this.db
      .prepare('SELECT entity_type, entity_id, outcome_json FROM knowledge_mutation_op WHERE operation_id = ?')
      .get<{ entity_type: string; entity_id: string; outcome_json: string }>(operationId);
    if (!row) return null;
    return {
      entityType: row.entity_type as KnowledgeEntityType,
      entityId: row.entity_id,
      outcomeJson: row.outcome_json,
    };
  }

  recordMutationOp(
    operationId: string,
    entityType: KnowledgeEntityType,
    entityId: string,
    outcomeJson: string,
    createdAt: number,
  ): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO knowledge_mutation_op (
          operation_id, entity_type, entity_id, outcome_json, created_at
        ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(operationId, entityType, entityId, outcomeJson, createdAt);
  }

  setPartitionState(partitionKey: string, jobId: string | null, synced: boolean, updatedAt: number): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO knowledge_partition_state (partition_key, job_id, synced, updated_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(partitionKey, jobId, synced ? 1 : 0, updatedAt);
  }

  listMissingPartitions(jobId?: string): string[] {
    const rows = jobId
      ? this.db
          .prepare('SELECT partition_key FROM knowledge_partition_state WHERE synced = 0 AND job_id = ?')
          .all<{ partition_key: string }>(jobId)
      : this.db
          .prepare('SELECT partition_key FROM knowledge_partition_state WHERE synced = 0')
          .all<{ partition_key: string }>();
    return rows.map((r) => r.partition_key);
  }

  // -------------------------------------------------------------------------
  // Knowledge initialization idempotency, backfill batches & turn coverage
  // -------------------------------------------------------------------------

  getMemoryInitRequest(requestId: string): MemoryInitRequestRow | null {
    const row = this.db
      .prepare('SELECT * FROM memory_init_request WHERE request_id = ?')
      .get<{
        request_id: string;
        days_json: string;
        selected_json: string;
        batch_id: string | null;
        created_at: number;
      }>(requestId);
    if (!row) return null;
    return {
      requestId: row.request_id,
      daysJson: row.days_json,
      selectedJson: row.selected_json,
      batchId: row.batch_id,
      createdAt: row.created_at,
    };
  }

  insertMemoryInitRequest(row: MemoryInitRequestRow): void {
    this.db
      .prepare(
        `INSERT INTO memory_init_request (request_id, days_json, selected_json, batch_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(row.requestId, row.daysJson, row.selectedJson, row.batchId, row.createdAt);
  }

  private mapBackfillBatch(row: {
    id: string;
    request_id: string;
    space_id: string;
    source_instance: string;
    revision: number;
    days_raw: string;
    state: string;
    cutoff_at: number;
    window_start: number | null;
    policy_since: number;
    policy_epoch: number;
    model_id: string | null;
    caller_principal_json: string;
    scan_cursor: string | null;
    manifest_finalized: number;
    completed: number;
    total: number | null;
    created_at: number;
    updated_at: number;
  }): PersistedBackfillBatch {
    const days = row.days_raw === 'all' ? 'all' : (Number(row.days_raw) as Exclude<MemoryBackfillDays, 0>);
    return {
      id: row.id,
      requestId: row.request_id,
      spaceId: row.space_id,
      sourceInstance: row.source_instance,
      revision: row.revision,
      days,
      state: row.state as MemoryBackfillState,
      cutoffAt: row.cutoff_at,
      windowStart: row.window_start,
      policySince: row.policy_since,
      policyEpoch: row.policy_epoch,
      ...(row.model_id ? { modelID: row.model_id } : {}),
      callerPrincipal: safeJsonParse<Identity>(row.caller_principal_json, {
        issuerId: '',
        accountId: '',
        networkId: '',
        appId: '',
        deviceId: '',
        instanceId: row.source_instance,
      }),
      scanCursor: row.scan_cursor,
      manifestFinalized: row.manifest_finalized === 1,
      completed: row.completed,
      total: row.total,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  insertBackfillBatch(batch: PersistedBackfillBatch): void {
    this.db
      .prepare(
        `INSERT INTO memory_backfill_batch (
          id, request_id, space_id, source_instance, revision, days_raw, state,
          cutoff_at, window_start, policy_since, policy_epoch, model_id,
          caller_principal_json, scan_cursor, manifest_finalized, completed, total,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        batch.id,
        batch.requestId,
        batch.spaceId,
        batch.sourceInstance,
        batch.revision,
        String(batch.days),
        batch.state,
        batch.cutoffAt,
        batch.windowStart,
        batch.policySince,
        batch.policyEpoch,
        batch.modelID ?? null,
        JSON.stringify(batch.callerPrincipal),
        batch.scanCursor,
        batch.manifestFinalized ? 1 : 0,
        batch.completed,
        batch.total,
        batch.createdAt,
        batch.updatedAt,
      );
  }

  getBackfillBatch(id: string): PersistedBackfillBatch | null {
    const row = this.db
      .prepare('SELECT * FROM memory_backfill_batch WHERE id = ?')
      .get<Parameters<AutomationStore['mapBackfillBatch']>[0]>(id);
    return row ? this.mapBackfillBatch(row) : null;
  }

  listBackfillBatches(spaceId: string, sourceInstance: string): PersistedBackfillBatch[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_backfill_batch
         WHERE space_id = ? AND source_instance = ?
         ORDER BY created_at DESC, id DESC`,
      )
      .all<Parameters<AutomationStore['mapBackfillBatch']>[0]>(spaceId, sourceInstance);
    return rows.map((r) => this.mapBackfillBatch(r));
  }

  listActiveBackfillBatches(spaceId: string, sourceInstance: string): PersistedBackfillBatch[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_backfill_batch
         WHERE space_id = ? AND source_instance = ? AND state IN ('running', 'waiting')
         ORDER BY created_at ASC, id ASC`,
      )
      .all<Parameters<AutomationStore['mapBackfillBatch']>[0]>(spaceId, sourceInstance);
    return rows.map((r) => this.mapBackfillBatch(r));
  }

  listNonTerminalBackfillBatches(spaceId: string, sourceInstance: string): PersistedBackfillBatch[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_backfill_batch
         WHERE space_id = ? AND source_instance = ? AND state IN ('running', 'waiting', 'paused')
         ORDER BY created_at ASC, id ASC`,
      )
      .all<Parameters<AutomationStore['mapBackfillBatch']>[0]>(spaceId, sourceInstance);
    return rows.map((r) => this.mapBackfillBatch(r));
  }

  updateBackfillBatch(
    id: string,
    patch: {
      state?: MemoryBackfillState;
      scanCursor?: string | null;
      manifestFinalized?: boolean;
      completed?: number;
      total?: number | null;
      updatedAt: number;
    },
  ): PersistedBackfillBatch | null {
    const cur = this.getBackfillBatch(id);
    if (!cur) return null;
    const nextState = patch.state ?? cur.state;
    const nextCursor = patch.scanCursor === undefined ? cur.scanCursor : patch.scanCursor;
    const nextFinalized = patch.manifestFinalized ?? cur.manifestFinalized;
    const nextCompleted = patch.completed ?? cur.completed;
    const nextTotal = patch.total === undefined ? cur.total : patch.total;
    const changed =
      nextState !== cur.state ||
      nextCursor !== cur.scanCursor ||
      nextFinalized !== cur.manifestFinalized ||
      nextCompleted !== cur.completed ||
      nextTotal !== cur.total;
    if (!changed) return cur;
    this.db
      .prepare(
        `UPDATE memory_backfill_batch
         SET state = ?, scan_cursor = ?, manifest_finalized = ?, completed = ?, total = ?,
             revision = revision + 1, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextState,
        nextCursor,
        nextFinalized ? 1 : 0,
        nextCompleted,
        nextTotal,
        patch.updatedAt,
        id,
      );
    return this.getBackfillBatch(id);
  }

  private mapBackfillSession(row: {
    batch_id: string;
    sid: string;
    project_id: string;
    sort_order: number;
    turn_cursor: string | null;
    turns_scanned: number;
    status: string;
    updated_at: number;
  }): BackfillSessionRow {
    return {
      batchId: row.batch_id,
      sid: row.sid,
      projectId: row.project_id,
      sortOrder: row.sort_order,
      turnCursor: row.turn_cursor,
      turnsScanned: row.turns_scanned,
      status: row.status as BackfillSessionRow['status'],
      updatedAt: row.updated_at,
    };
  }

  insertBackfillSessionIgnore(row: BackfillSessionRow): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO memory_backfill_session (
          batch_id, sid, project_id, sort_order, turn_cursor, turns_scanned, status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.batchId,
        row.sid,
        row.projectId,
        row.sortOrder,
        row.turnCursor,
        row.turnsScanned,
        row.status,
        row.updatedAt,
      );
    return res.changes > 0;
  }

  getBackfillSession(batchId: string, sid: string): BackfillSessionRow | null {
    const row = this.db
      .prepare('SELECT * FROM memory_backfill_session WHERE batch_id = ? AND sid = ?')
      .get<Parameters<AutomationStore['mapBackfillSession']>[0]>(batchId, sid);
    return row ? this.mapBackfillSession(row) : null;
  }

  listBackfillSessionsByStatus(
    batchId: string,
    statuses: readonly BackfillSessionRow['status'][],
    limit: number,
  ): BackfillSessionRow[] {
    if (statuses.length === 0 || limit <= 0) return [];
    const placeholders = statuses.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_backfill_session
         WHERE batch_id = ? AND status IN (${placeholders})
         ORDER BY sort_order ASC, sid ASC
         LIMIT ?`,
      )
      .all<Parameters<AutomationStore['mapBackfillSession']>[0]>(batchId, ...statuses, limit);
    return rows.map((r) => this.mapBackfillSession(r));
  }

  maxBackfillSessionSortOrder(batchId: string): number {
    const row = this.db
      .prepare('SELECT MAX(sort_order) AS m FROM memory_backfill_session WHERE batch_id = ?')
      .get<{ m: number | null }>(batchId);
    return row?.m ?? -1;
  }

  countBackfillSessions(batchId: string): {
    total: number;
    queued: number;
    scanning: number;
    processing: number;
    completed: number;
    failed: number;
    cancelled: number;
  } {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS n FROM memory_backfill_session WHERE batch_id = ? GROUP BY status')
      .all<{ status: string; n: number }>(batchId);
    const counts = { total: 0, queued: 0, scanning: 0, processing: 0, completed: 0, failed: 0, cancelled: 0 };
    for (const r of rows) {
      counts.total += r.n;
      if (r.status in counts && r.status !== 'total') {
        counts[r.status as keyof Omit<typeof counts, 'total'>] = r.n;
      }
    }
    return counts;
  }

  updateBackfillSession(
    batchId: string,
    sid: string,
    patch: {
      turnCursor?: string | null;
      turnsScanned?: number;
      status?: BackfillSessionRow['status'];
      updatedAt: number;
    },
  ): void {
    const cur = this.getBackfillSession(batchId, sid);
    if (!cur) return;
    this.db
      .prepare(
        `UPDATE memory_backfill_session
         SET turn_cursor = ?, turns_scanned = ?, status = ?, updated_at = ?
         WHERE batch_id = ? AND sid = ?`,
      )
      .run(
        patch.turnCursor === undefined ? cur.turnCursor : patch.turnCursor,
        patch.turnsScanned ?? cur.turnsScanned,
        patch.status ?? cur.status,
        patch.updatedAt,
        batchId,
        sid,
      );
  }

  cancelUnfinishedBackfillSessions(batchId: string, updatedAt: number): void {
    this.db
      .prepare(
        `UPDATE memory_backfill_session
         SET status = 'cancelled', updated_at = ?
         WHERE batch_id = ? AND status IN ('queued', 'scanning', 'processing')`,
      )
      .run(updatedAt, batchId);
  }

  recordTurnCoverage(input: {
    spaceId: string;
    sourceInstance: string;
    sid: string;
    turnId: string;
    inputRevision: string;
    consumer: ConsumerKind;
    recipeVersion: string;
    jobId: string;
    coveredAt: number;
  }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO memory_turn_coverage (
          space_id, source_instance, sid, turn_id, input_revision,
          consumer, recipe_version, job_id, covered_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.spaceId,
        input.sourceInstance,
        input.sid,
        input.turnId,
        input.inputRevision,
        input.consumer,
        input.recipeVersion,
        input.jobId,
        input.coveredAt,
      );
  }

  isTurnCovered(input: {
    spaceId: string;
    sourceInstance: string;
    sid: string;
    turnId: string;
    turnOrder: number;
    inputRevision: string;
    consumer: ConsumerKind;
    recipeVersion: string;
  }): boolean {
    const cov = this.db
      .prepare(
        `SELECT 1 AS hit FROM memory_turn_coverage
         WHERE space_id = ? AND source_instance = ? AND sid = ? AND turn_id = ?
           AND input_revision = ? AND consumer = ? AND recipe_version = ?
         LIMIT 1`,
      )
      .get<{ hit: number }>(
        input.spaceId,
        input.sourceInstance,
        input.sid,
        input.turnId,
        input.inputRevision,
        input.consumer,
        input.recipeVersion,
      );
    if (cov) return true;

    const job = this.db
      .prepare(
        `SELECT 1 AS hit FROM automation_job
         WHERE space_id = ? AND sid = ? AND consumer = ? AND recipe_version = ?
           AND state NOT IN ('cancelled', 'superseded')
           AND (
             settled_turn_from = ? OR settled_turn_to = ?
             OR (settled_turn_from_order <= ? AND settled_turn_to_order >= ? AND settled_turn_from_order < settled_turn_to_order)
           )
         LIMIT 1`,
      )
      .get<{ hit: number }>(
        input.spaceId,
        input.sid,
        input.consumer,
        input.recipeVersion,
        input.turnId,
        input.turnId,
        input.turnOrder,
        input.turnOrder,
      );
    return Boolean(job);
  }

  deleteTurnCoverageForSession(spaceId: string, sid: string): void {
    this.db.prepare('DELETE FROM memory_turn_coverage WHERE space_id = ? AND sid = ?').run(spaceId, sid);
  }
}
