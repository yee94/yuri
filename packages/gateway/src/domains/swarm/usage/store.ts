import { openSqliteDb, type SqliteDb } from '../../../core/sqlite.ts';
import { formatBucketKey } from './normalize.ts';
import type {
  BucketKeyFields,
  CallStatus,
  LedgerManifest,
  ListCallsQuery,
  LocalCallRecord,
  ReconciliationItem,
  TurnRecord,
  UsageBucketRecord,
} from './types.ts';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS swarm_usage_calls (
    ledger_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    provider_request_id TEXT,
    project_id TEXT NOT NULL DEFAULT '',
    sid TEXT NOT NULL DEFAULT '',
    turn_id TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    agent TEXT NOT NULL DEFAULT 'default',
    purpose TEXT NOT NULL DEFAULT 'chat',
    executor_device_id TEXT NOT NULL DEFAULT '',
    exit_device_id TEXT NOT NULL DEFAULT '',
    observed_at INTEGER NOT NULL,
    settled_at INTEGER,
    interval_start_utc INTEGER NOT NULL,
    interval_end_utc INTEGER NOT NULL,
    status TEXT NOT NULL,
    deduplicated_of TEXT,
    currency TEXT NOT NULL DEFAULT 'USD',
    price_version TEXT NOT NULL DEFAULT 'v1',
    cost_micros INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    error_code TEXT,
    PRIMARY KEY (ledger_id, request_id, attempt_id)
  );
  CREATE INDEX IF NOT EXISTS idx_swarm_calls_provider_req ON swarm_usage_calls (ledger_id, provider_request_id);
  CREATE INDEX IF NOT EXISTS idx_swarm_calls_sid ON swarm_usage_calls (sid, turn_id);
  CREATE INDEX IF NOT EXISTS idx_swarm_calls_observed ON swarm_usage_calls (observed_at);

  CREATE TABLE IF NOT EXISTS swarm_usage_buckets (
    bucket_key TEXT PRIMARY KEY,
    ledger_id TEXT NOT NULL,
    interval_start_utc INTEGER NOT NULL,
    interval_end_utc INTEGER NOT NULL,
    project_id TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    agent TEXT NOT NULL DEFAULT 'default',
    purpose TEXT NOT NULL DEFAULT 'chat',
    currency TEXT NOT NULL DEFAULT 'USD',
    price_version TEXT NOT NULL DEFAULT 'v1',
    revision INTEGER NOT NULL DEFAULT 1,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cost_micros INTEGER NOT NULL DEFAULT 0,
    calls INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    unresolved INTEGER NOT NULL DEFAULT 0,
    covered_through INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_swarm_buckets_interval ON swarm_usage_buckets (interval_start_utc, interval_end_utc);
  CREATE INDEX IF NOT EXISTS idx_swarm_buckets_ledger ON swarm_usage_buckets (ledger_id);

  CREATE TABLE IF NOT EXISTS swarm_usage_turns (
    sid TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    ledger_id TEXT NOT NULL,
    writer_epoch INTEGER NOT NULL DEFAULT 1,
    project_id TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    agent TEXT NOT NULL DEFAULT 'default',
    purpose TEXT NOT NULL DEFAULT 'chat',
    observed_at INTEGER NOT NULL,
    interval_start_utc INTEGER NOT NULL,
    interval_end_utc INTEGER NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (sid, turn_id)
  );
  CREATE INDEX IF NOT EXISTS idx_swarm_turns_interval ON swarm_usage_turns (interval_start_utc, interval_end_utc);
  CREATE INDEX IF NOT EXISTS idx_swarm_turns_ledger ON swarm_usage_turns (ledger_id);

  CREATE TABLE IF NOT EXISTS swarm_usage_ledgers (
    ledger_id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    covered_through INTEGER NOT NULL DEFAULT 0,
    last_published_at INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1,
    retired INTEGER NOT NULL DEFAULT 0,
    handed_off_to TEXT,
    handed_off_from TEXT,
    price_version TEXT NOT NULL DEFAULT 'v1',
    exchange_rate_version TEXT NOT NULL DEFAULT 'fx-v1'
  );

  CREATE TABLE IF NOT EXISTS swarm_usage_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS swarm_usage_bucket_baselines (
    bucket_key TEXT PRIMARY KEY,
    revision INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cost_micros INTEGER NOT NULL DEFAULT 0,
    calls INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    unresolved INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS swarm_usage_legacy_imported (
    source_id TEXT NOT NULL,
    record_id TEXT NOT NULL,
    imported_at INTEGER NOT NULL,
    PRIMARY KEY (source_id, record_id)
  );

  CREATE TABLE IF NOT EXISTS swarm_usage_legacy_claims (
    source_id TEXT PRIMARY KEY,
    importer_ledger_id TEXT NOT NULL,
    cutover_ts INTEGER NOT NULL,
    status TEXT NOT NULL,
    imported_count INTEGER NOT NULL DEFAULT 0,
    skipped_managed_count INTEGER NOT NULL DEFAULT 0,
    conflict_count INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS swarm_usage_legacy_sources (
    db_path TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    cutover_ts INTEGER NOT NULL,
    completed_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS swarm_usage_reconciliation (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    bucket_key TEXT NOT NULL,
    interval_start_utc INTEGER NOT NULL,
    interval_end_utc INTEGER NOT NULL,
    project_id TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    agent TEXT NOT NULL DEFAULT 'default',
    purpose TEXT NOT NULL DEFAULT 'chat',
    currency TEXT NOT NULL DEFAULT 'USD',
    price_version TEXT NOT NULL DEFAULT 'v1',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cost_micros INTEGER NOT NULL DEFAULT 0,
    calls INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending_review',
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  );
`;

type Row = Record<string, unknown>;

function rowToCall(row: Row): LocalCallRecord {
  return {
    ledgerId: String(row.ledger_id),
    requestId: String(row.request_id),
    attemptId: String(row.attempt_id),
    providerRequestId: row.provider_request_id == null ? null : String(row.provider_request_id),
    projectId: String(row.project_id),
    sid: String(row.sid),
    turnId: String(row.turn_id),
    provider: String(row.provider),
    model: String(row.model),
    agent: String(row.agent),
    purpose: String(row.purpose),
    executorDeviceId: String(row.executor_device_id),
    exitDeviceId: String(row.exit_device_id),
    observedAt: Number(row.observed_at),
    settledAt: row.settled_at == null ? null : Number(row.settled_at),
    status: String(row.status) as CallStatus,
    deduplicatedOf: row.deduplicated_of == null ? null : String(row.deduplicated_of),
    currency: String(row.currency),
    priceVersion: String(row.price_version),
    costMicros: Number(row.cost_micros),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    reasoningTokens: Number(row.reasoning_tokens),
    cacheReadTokens: Number(row.cache_read_tokens),
    cacheWriteTokens: Number(row.cache_write_tokens),
    errorCode: row.error_code == null ? null : String(row.error_code),
  };
}

function rowToBucket(row: Row): UsageBucketRecord {
  return {
    bucketKey: String(row.bucket_key),
    ledgerId: String(row.ledger_id),
    intervalStartUtc: Number(row.interval_start_utc),
    intervalEndUtc: Number(row.interval_end_utc),
    projectId: String(row.project_id),
    provider: String(row.provider),
    model: String(row.model),
    agent: String(row.agent),
    purpose: String(row.purpose),
    currency: String(row.currency),
    priceVersion: String(row.price_version),
    revision: Number(row.revision),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    reasoningTokens: Number(row.reasoning_tokens),
    cacheReadTokens: Number(row.cache_read_tokens),
    cacheWriteTokens: Number(row.cache_write_tokens),
    costMicros: Number(row.cost_micros),
    calls: Number(row.calls),
    errors: Number(row.errors),
    unresolved: Number(row.unresolved),
    coveredThrough: Number(row.covered_through),
    updatedAt: Number(row.updated_at),
  };
}

function rowToTurn(row: Row): TurnRecord {
  return {
    sid: String(row.sid),
    turnId: String(row.turn_id),
    ledgerId: String(row.ledger_id),
    writerEpoch: Number(row.writer_epoch),
    projectId: String(row.project_id),
    provider: String(row.provider),
    model: String(row.model),
    agent: String(row.agent),
    purpose: String(row.purpose),
    observedAt: Number(row.observed_at),
    intervalStartUtc: Number(row.interval_start_utc),
    intervalEndUtc: Number(row.interval_end_utc),
    revision: Number(row.revision),
  };
}

function rowToManifest(row: Row): LedgerManifest {
  return {
    ledgerId: String(row.ledger_id),
    deviceId: String(row.device_id),
    instanceId: String(row.instance_id),
    coveredThrough: Number(row.covered_through),
    lastPublishedAt: Number(row.last_published_at),
    revision: Number(row.revision),
    retired: Boolean(Number(row.retired)),
    handedOffTo: row.handed_off_to == null ? null : String(row.handed_off_to),
    handedOffFrom: row.handed_off_from == null ? null : String(row.handed_off_from),
    priceVersion: String(row.price_version),
    exchangeRateVersion: String(row.exchange_rate_version),
  };
}

function rowToReconciliation(row: Row): ReconciliationItem {
  return {
    id: String(row.id),
    sourceId: String(row.source_id),
    bucketKey: String(row.bucket_key),
    intervalStartUtc: Number(row.interval_start_utc),
    intervalEndUtc: Number(row.interval_end_utc),
    projectId: String(row.project_id),
    provider: String(row.provider),
    model: String(row.model),
    agent: String(row.agent),
    purpose: String(row.purpose),
    currency: String(row.currency),
    priceVersion: String(row.price_version),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    reasoningTokens: Number(row.reasoning_tokens),
    cacheReadTokens: Number(row.cache_read_tokens),
    cacheWriteTokens: Number(row.cache_write_tokens),
    costMicros: Number(row.cost_micros),
    calls: Number(row.calls),
    errors: Number(row.errors),
    reason: String(row.reason),
    status: String(row.status) as ReconciliationItem['status'],
    createdAt: Number(row.created_at),
    resolvedAt: row.resolved_at == null ? null : Number(row.resolved_at),
  };
}

export interface LegacyClaimRecord {
  sourceId: string;
  importerLedgerId: string;
  cutoverTs: number;
  status: string;
  importedCount: number;
  skippedManagedCount: number;
  conflictCount: number;
  revision: number;
  updatedAt: number;
}

export async function createUsageLedgerStore(dbPath: string) {
  const db: SqliteDb = await openSqliteDb(dbPath);
  db.exec(SCHEMA);

  const getMeta = (key: string): string | null => {
    const row = db.prepare('SELECT value FROM swarm_usage_meta WHERE key = ?').get<{ value: string }>(key);
    return row ? row.value : null;
  };

  const setMeta = (key: string, value: string): void => {
    db.prepare('INSERT INTO swarm_usage_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  };

  const getCall = (ledgerId: string, requestId: string, attemptId: string): LocalCallRecord | null => {
    const row = db
      .prepare('SELECT * FROM swarm_usage_calls WHERE ledger_id = ? AND request_id = ? AND attempt_id = ?')
      .get<Row>(ledgerId, requestId, attemptId);
    return row ? rowToCall(row) : null;
  };

  const findCallByProviderRequestId = (ledgerId: string, providerRequestId: string): LocalCallRecord | null => {
    const row = db
      .prepare(
        `SELECT * FROM swarm_usage_calls
         WHERE ledger_id = ? AND provider_request_id = ? AND deduplicated_of IS NULL AND status IN ('settled', 'unresolved')
         LIMIT 1`,
      )
      .get<Row>(ledgerId, providerRequestId);
    return row ? rowToCall(row) : null;
  };

  const insertPendingCall = (
    record: Omit<LocalCallRecord, 'settledAt' | 'deduplicatedOf' | 'costMicros' | 'inputTokens' | 'outputTokens' | 'reasoningTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'errorCode' | 'providerRequestId'> & {
      intervalStartUtc: number;
      intervalEndUtc: number;
    },
  ): LocalCallRecord => {
    db.prepare(
      `INSERT OR IGNORE INTO swarm_usage_calls (
        ledger_id, request_id, attempt_id, provider_request_id, project_id, sid, turn_id,
        provider, model, agent, purpose, executor_device_id, exit_device_id,
        observed_at, settled_at, interval_start_utc, interval_end_utc, status,
        deduplicated_of, currency, price_version, cost_micros,
        input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, error_code
      ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?, ?, 0, 0, 0, 0, 0, 0, NULL)`,
    ).run(
      record.ledgerId,
      record.requestId,
      record.attemptId,
      record.projectId,
      record.sid,
      record.turnId,
      record.provider,
      record.model,
      record.agent,
      record.purpose,
      record.executorDeviceId,
      record.exitDeviceId,
      record.observedAt,
      record.intervalStartUtc,
      record.intervalEndUtc,
      record.status,
      record.currency,
      record.priceVersion,
    );
    if (record.exitDeviceId) {
      db.prepare(
        `UPDATE swarm_usage_calls
         SET exit_device_id = ?
         WHERE ledger_id = ? AND request_id = ? AND attempt_id = ? AND status = 'pending' AND exit_device_id != ?`,
      ).run(record.exitDeviceId, record.ledgerId, record.requestId, record.attemptId, record.exitDeviceId);
    }
    return getCall(record.ledgerId, record.requestId, record.attemptId)!;
  };

  const updateSettledCall = (params: {
    ledgerId: string;
    requestId: string;
    attemptId: string;
    providerRequestId: string | null;
    status: CallStatus;
    exitDeviceId?: string;
    deduplicatedOf: string | null;
    currency: string;
    priceVersion: string;
    costMicros: number;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    settledAt: number;
    errorCode: string | null;
  }): { record: LocalCallRecord; intervalStartUtc: number; intervalEndUtc: number; changed: boolean } => {
    const prev = db
      .prepare('SELECT * FROM swarm_usage_calls WHERE ledger_id = ? AND request_id = ? AND attempt_id = ?')
      .get<Row>(params.ledgerId, params.requestId, params.attemptId);
    if (!prev) {
      throw new Error(`Call not found: ${params.ledgerId}/${params.requestId}/${params.attemptId}`);
    }
    const nextExitDeviceId = params.exitDeviceId?.trim() || String(prev.exit_device_id);
    const exitChanged = String(prev.exit_device_id) !== nextExitDeviceId;
    const changed =
      String(prev.status) !== params.status ||
      (prev.provider_request_id == null ? null : String(prev.provider_request_id)) !== params.providerRequestId ||
      (prev.deduplicated_of == null ? null : String(prev.deduplicated_of)) !== params.deduplicatedOf ||
      String(prev.currency) !== params.currency ||
      String(prev.price_version) !== params.priceVersion ||
      Number(prev.cost_micros) !== params.costMicros ||
      Number(prev.input_tokens) !== params.inputTokens ||
      Number(prev.output_tokens) !== params.outputTokens ||
      Number(prev.reasoning_tokens) !== params.reasoningTokens ||
      Number(prev.cache_read_tokens) !== params.cacheReadTokens ||
      Number(prev.cache_write_tokens) !== params.cacheWriteTokens ||
      (prev.error_code == null ? null : String(prev.error_code)) !== params.errorCode;

    if (changed || exitChanged) {
      db.prepare(
        `UPDATE swarm_usage_calls
         SET provider_request_id = ?, status = ?, exit_device_id = ?, deduplicated_of = ?, currency = ?, price_version = ?,
             cost_micros = ?, input_tokens = ?, output_tokens = ?, reasoning_tokens = ?,
             cache_read_tokens = ?, cache_write_tokens = ?, settled_at = ?, error_code = ?
         WHERE ledger_id = ? AND request_id = ? AND attempt_id = ?`,
      ).run(
        params.providerRequestId,
        params.status,
        nextExitDeviceId,
        params.deduplicatedOf,
        params.currency,
        params.priceVersion,
        params.costMicros,
        params.inputTokens,
        params.outputTokens,
        params.reasoningTokens,
        params.cacheReadTokens,
        params.cacheWriteTokens,
        params.settledAt,
        params.errorCode,
        params.ledgerId,
        params.requestId,
        params.attemptId,
      );
    }

    const updated = getCall(params.ledgerId, params.requestId, params.attemptId)!;
    return {
      record: updated,
      intervalStartUtc: Number(prev.interval_start_utc),
      intervalEndUtc: Number(prev.interval_end_utc),
      changed,
    };
  };

  /** 根据本账本在指定桶键上的全部本地明细重新聚合绝对值并递增 revision */
  const recomputeOwnedBucket = (fields: BucketKeyFields, coveredThrough: number, updatedAt: number): UsageBucketRecord => {
    const bucketKey = formatBucketKey(fields);
    const agg = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'settled' AND deduplicated_of IS NULL THEN input_tokens ELSE 0 END), 0) AS input_tokens,
           COALESCE(SUM(CASE WHEN status = 'settled' AND deduplicated_of IS NULL THEN output_tokens ELSE 0 END), 0) AS output_tokens,
           COALESCE(SUM(CASE WHEN status = 'settled' AND deduplicated_of IS NULL THEN reasoning_tokens ELSE 0 END), 0) AS reasoning_tokens,
           COALESCE(SUM(CASE WHEN status = 'settled' AND deduplicated_of IS NULL THEN cache_read_tokens ELSE 0 END), 0) AS cache_read_tokens,
           COALESCE(SUM(CASE WHEN status = 'settled' AND deduplicated_of IS NULL THEN cache_write_tokens ELSE 0 END), 0) AS cache_write_tokens,
           COALESCE(SUM(CASE WHEN status = 'settled' AND deduplicated_of IS NULL THEN cost_micros ELSE 0 END), 0) AS cost_micros,
           COALESCE(SUM(CASE WHEN status = 'settled' AND deduplicated_of IS NULL THEN 1 ELSE 0 END), 0) AS calls,
           COALESCE(SUM(CASE WHEN status = 'failed_error' AND deduplicated_of IS NULL THEN 1 ELSE 0 END), 0) AS errors,
           COALESCE(SUM(CASE WHEN status = 'unresolved' AND deduplicated_of IS NULL THEN 1 ELSE 0 END), 0) AS unresolved
         FROM swarm_usage_calls
         WHERE ledger_id = ? AND interval_start_utc = ? AND interval_end_utc = ?
           AND project_id = ? AND provider = ? AND model = ? AND agent = ?
           AND purpose = ? AND currency = ? AND price_version = ?`,
      )
      .get<Row>(
        fields.ledgerId,
        fields.intervalStartUtc,
        fields.intervalEndUtc,
        fields.projectId,
        fields.provider,
        fields.model,
        fields.agent,
        fields.purpose,
        fields.currency,
        fields.priceVersion,
      )!;

    const existing = db.prepare('SELECT revision FROM swarm_usage_buckets WHERE bucket_key = ?').get<{ revision: number }>(bucketKey);
    const baseline = db.prepare('SELECT * FROM swarm_usage_bucket_baselines WHERE bucket_key = ?').get<Row>(bucketKey);
    const nextRevision = Math.max(existing?.revision ?? 0, Number(baseline?.revision ?? 0)) + 1;
    const record: UsageBucketRecord = {
      ...fields,
      bucketKey,
      revision: nextRevision,
      inputTokens: Number(agg.input_tokens) + Number(baseline?.input_tokens ?? 0),
      outputTokens: Number(agg.output_tokens) + Number(baseline?.output_tokens ?? 0),
      reasoningTokens: Number(agg.reasoning_tokens) + Number(baseline?.reasoning_tokens ?? 0),
      cacheReadTokens: Number(agg.cache_read_tokens) + Number(baseline?.cache_read_tokens ?? 0),
      cacheWriteTokens: Number(agg.cache_write_tokens) + Number(baseline?.cache_write_tokens ?? 0),
      costMicros: Number(agg.cost_micros) + Number(baseline?.cost_micros ?? 0),
      calls: Number(agg.calls) + Number(baseline?.calls ?? 0),
      errors: Number(agg.errors) + Number(baseline?.errors ?? 0),
      unresolved: Number(agg.unresolved) + Number(baseline?.unresolved ?? 0),
      coveredThrough,
      updatedAt,
    };

    upsertBucketDirect(record);
    return record;
  };

  /** 记录交接或历史基线（仅保留既有桶绝对量，不触发重发布；后续同一桶有新调用时在其上累加并递增 revision） */
  const saveBucketBaseline = (bucket: UsageBucketRecord): void => {
    db.prepare(
      `INSERT INTO swarm_usage_bucket_baselines (
        bucket_key, revision, input_tokens, output_tokens, reasoning_tokens,
        cache_read_tokens, cache_write_tokens, cost_micros, calls, errors, unresolved
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bucket_key) DO UPDATE SET
        revision = MAX(swarm_usage_bucket_baselines.revision, excluded.revision),
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        reasoning_tokens = excluded.reasoning_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cache_write_tokens = excluded.cache_write_tokens,
        cost_micros = excluded.cost_micros,
        calls = excluded.calls,
        errors = excluded.errors,
        unresolved = excluded.unresolved`,
    ).run(
      bucket.bucketKey,
      bucket.revision,
      bucket.inputTokens,
      bucket.outputTokens,
      bucket.reasoningTokens,
      bucket.cacheReadTokens,
      bucket.cacheWriteTokens,
      bucket.costMicros,
      bucket.calls,
      bucket.errors,
      bucket.unresolved,
    );
  };

  const upsertBucketDirect = (bucket: UsageBucketRecord): void => {
    db.prepare(
      `INSERT INTO swarm_usage_buckets (
        bucket_key, ledger_id, interval_start_utc, interval_end_utc, project_id, provider, model,
        agent, purpose, currency, price_version, revision,
        input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens,
        cost_micros, calls, errors, unresolved, covered_through, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bucket_key) DO UPDATE SET
        revision = excluded.revision,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        reasoning_tokens = excluded.reasoning_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cache_write_tokens = excluded.cache_write_tokens,
        cost_micros = excluded.cost_micros,
        calls = excluded.calls,
        errors = excluded.errors,
        unresolved = excluded.unresolved,
        covered_through = excluded.covered_through,
        updated_at = excluded.updated_at`,
    ).run(
      bucket.bucketKey,
      bucket.ledgerId,
      bucket.intervalStartUtc,
      bucket.intervalEndUtc,
      bucket.projectId,
      bucket.provider,
      bucket.model,
      bucket.agent,
      bucket.purpose,
      bucket.currency,
      bucket.priceVersion,
      bucket.revision,
      bucket.inputTokens,
      bucket.outputTokens,
      bucket.reasoningTokens,
      bucket.cacheReadTokens,
      bucket.cacheWriteTokens,
      bucket.costMicros,
      bucket.calls,
      bucket.errors,
      bucket.unresolved,
      bucket.coveredThrough,
      bucket.updatedAt,
    );
  };

  /** 接收远端或同步桶：只有当 revision 严格大于本地已存版本时整桶替换，旧版本重放直接忽略 */
  const applySyncedBucket = (bucket: UsageBucketRecord): boolean => {
    const existing = db.prepare('SELECT revision FROM swarm_usage_buckets WHERE bucket_key = ?').get<{ revision: number }>(bucket.bucketKey);
    if (existing && existing.revision >= bucket.revision) {
      return false;
    }
    upsertBucketDirect(bucket);
    return true;
  };

  const getBucket = (bucketKey: string): UsageBucketRecord | null => {
    const row = db.prepare('SELECT * FROM swarm_usage_buckets WHERE bucket_key = ?').get<Row>(bucketKey);
    return row ? rowToBucket(row) : null;
  };

  const listBuckets = (filters?: { startTs?: number; endTs?: number; ledgerId?: string }): UsageBucketRecord[] => {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters?.startTs !== undefined) {
      clauses.push('interval_end_utc > ?');
      params.push(filters.startTs);
    }
    if (filters?.endTs !== undefined) {
      clauses.push('interval_start_utc < ?');
      params.push(filters.endTs);
    }
    if (filters?.ledgerId) {
      clauses.push('ledger_id = ?');
      params.push(filters.ledgerId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return db.prepare(`SELECT * FROM swarm_usage_buckets ${where} ORDER BY interval_start_utc ASC, bucket_key ASC`).all<Row>(...params).map(rowToBucket);
  };

  const upsertTurn = (turn: TurnRecord): { record: TurnRecord; changed: boolean } => {
    const existing = db.prepare('SELECT * FROM swarm_usage_turns WHERE sid = ? AND turn_id = ?').get<Row>(turn.sid, turn.turnId);
    if (existing) {
      const prevEpoch = Number(existing.writer_epoch);
      const prevRev = Number(existing.revision);
      if (turn.writerEpoch < prevEpoch || (turn.writerEpoch === prevEpoch && turn.revision <= prevRev)) {
        return { record: rowToTurn(existing), changed: false };
      }
    }
    db.prepare(
      `INSERT INTO swarm_usage_turns (
        sid, turn_id, ledger_id, writer_epoch, project_id, provider, model, agent, purpose,
        observed_at, interval_start_utc, interval_end_utc, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sid, turn_id) DO UPDATE SET
        ledger_id = excluded.ledger_id,
        writer_epoch = excluded.writer_epoch,
        project_id = excluded.project_id,
        provider = excluded.provider,
        model = excluded.model,
        agent = excluded.agent,
        purpose = excluded.purpose,
        observed_at = excluded.observed_at,
        interval_start_utc = excluded.interval_start_utc,
        interval_end_utc = excluded.interval_end_utc,
        revision = excluded.revision`,
    ).run(
      turn.sid,
      turn.turnId,
      turn.ledgerId,
      turn.writerEpoch,
      turn.projectId,
      turn.provider,
      turn.model,
      turn.agent,
      turn.purpose,
      turn.observedAt,
      turn.intervalStartUtc,
      turn.intervalEndUtc,
      turn.revision,
    );
    return { record: turn, changed: true };
  };

  const listTurns = (filters?: { startTs?: number; endTs?: number }): TurnRecord[] => {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters?.startTs !== undefined) {
      clauses.push('interval_end_utc > ?');
      params.push(filters.startTs);
    }
    if (filters?.endTs !== undefined) {
      clauses.push('interval_start_utc < ?');
      params.push(filters.endTs);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return db.prepare(`SELECT * FROM swarm_usage_turns ${where} ORDER BY observed_at ASC`).all<Row>(...params).map(rowToTurn);
  };

  const upsertManifest = (manifest: LedgerManifest): boolean => {
    const existing = db.prepare('SELECT revision FROM swarm_usage_ledgers WHERE ledger_id = ?').get<{ revision: number }>(manifest.ledgerId);
    if (existing && existing.revision > manifest.revision) {
      return false;
    }
    db.prepare(
      `INSERT INTO swarm_usage_ledgers (
        ledger_id, device_id, instance_id, covered_through, last_published_at, revision,
        retired, handed_off_to, handed_off_from, price_version, exchange_rate_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ledger_id) DO UPDATE SET
        device_id = excluded.device_id,
        instance_id = excluded.instance_id,
        covered_through = excluded.covered_through,
        last_published_at = excluded.last_published_at,
        revision = excluded.revision,
        retired = excluded.retired,
        handed_off_to = excluded.handed_off_to,
        handed_off_from = excluded.handed_off_from,
        price_version = excluded.price_version,
        exchange_rate_version = excluded.exchange_rate_version`,
    ).run(
      manifest.ledgerId,
      manifest.deviceId,
      manifest.instanceId,
      manifest.coveredThrough,
      manifest.lastPublishedAt,
      manifest.revision,
      manifest.retired ? 1 : 0,
      manifest.handedOffTo,
      manifest.handedOffFrom,
      manifest.priceVersion,
      manifest.exchangeRateVersion,
    );
    return true;
  };

  const getManifest = (ledgerId: string): LedgerManifest | null => {
    const row = db.prepare('SELECT * FROM swarm_usage_ledgers WHERE ledger_id = ?').get<Row>(ledgerId);
    return row ? rowToManifest(row) : null;
  };

  const listManifests = (): LedgerManifest[] => {
    return db.prepare('SELECT * FROM swarm_usage_ledgers ORDER BY ledger_id ASC').all<Row>().map(rowToManifest);
  };

  const listCalls = (query: ListCallsQuery = {}): LocalCallRecord[] => {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (query.sid) {
      clauses.push('sid = ?');
      params.push(query.sid);
    }
    if (query.projectId) {
      clauses.push('project_id = ?');
      params.push(query.projectId);
    }
    if (query.status) {
      clauses.push('status = ?');
      params.push(query.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(1, Math.round(query.limit ?? 100)), 500);
    const offset = Math.max(0, Math.round(query.offset ?? 0));
    return db
      .prepare(`SELECT * FROM swarm_usage_calls ${where} ORDER BY observed_at DESC, request_id ASC LIMIT ? OFFSET ?`)
      .all<Row>(...params, limit, offset)
      .map(rowToCall);
  };

  const hasManagedReceipt = (msg: { msgId?: string; sessionId?: string; providerRequestId?: string }): boolean => {
    if (msg.providerRequestId) {
      const hit = db
        .prepare(
          `SELECT 1 FROM swarm_usage_calls
           WHERE provider_request_id = ? AND status IN ('settled', 'unresolved')
             AND request_id NOT LIKE 'legacy:%' AND purpose != 'handoff_tombstone'
           LIMIT 1`,
        )
        .get(msg.providerRequestId);
      if (hit) return true;
    }
    if (msg.msgId) {
      const hitByReq = db
        .prepare(
          `SELECT 1 FROM swarm_usage_calls
           WHERE (request_id = ? OR turn_id = ?) AND status IN ('settled', 'unresolved')
             AND request_id NOT LIKE 'legacy:%' AND purpose != 'handoff_tombstone'
           LIMIT 1`,
        )
        .get(msg.msgId, msg.msgId);
      if (hitByReq) return true;
      if (msg.sessionId) {
        const hitTurn = db
          .prepare(`SELECT 1 FROM swarm_usage_turns WHERE sid = ? AND turn_id = ? AND purpose != 'legacy_import' LIMIT 1`)
          .get(msg.sessionId, msg.msgId);
        if (hitTurn) return true;
      }
    }
    return false;
  };

  const listDedupeKeys = (ledgerId: string): { requestKeys: string[]; providerRequestIds: string[] } => {
    const reqRows = db
      .prepare('SELECT request_id, attempt_id FROM swarm_usage_calls WHERE ledger_id = ?')
      .all<{ request_id: string; attempt_id: string }>(ledgerId);
    const provRows = db
      .prepare('SELECT DISTINCT provider_request_id FROM swarm_usage_calls WHERE ledger_id = ? AND provider_request_id IS NOT NULL')
      .all<{ provider_request_id: string }>(ledgerId);
    return {
      requestKeys: reqRows.map((r) => `${r.request_id}:${r.attempt_id}`),
      providerRequestIds: provRows.map((r) => r.provider_request_id),
    };
  };

  const seedDedupeTombstones = (ledgerId: string, requestKeys: readonly string[], providerRequestIds: readonly string[], nowTs: number): void => {
    db.transaction(() => {
      const insert = db.prepare(
        `INSERT OR IGNORE INTO swarm_usage_calls (
          ledger_id, request_id, attempt_id, provider_request_id, project_id, sid, turn_id,
          provider, model, agent, purpose, executor_device_id, exit_device_id,
          observed_at, settled_at, interval_start_utc, interval_end_utc, status,
          deduplicated_of, currency, price_version, cost_micros,
          input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, error_code
        ) VALUES (?, ?, ?, ?, '', '', '', 'unknown', 'unknown', 'default', 'handoff_tombstone', '', '', ?, ?, 0, 0, 'settled', 'handoff', 'USD', 'v1', 0, 0, 0, 0, 0, 0, NULL)`,
      );
      for (const rk of requestKeys) {
        const sep = rk.lastIndexOf(':');
        if (sep <= 0) continue;
        insert.run(ledgerId, rk.slice(0, sep), rk.slice(sep + 1), null, nowTs, nowTs);
      }
      for (let i = 0; i < providerRequestIds.length; i++) {
        const prid = providerRequestIds[i]!;
        db.prepare(
          `INSERT OR IGNORE INTO swarm_usage_calls (
            ledger_id, request_id, attempt_id, provider_request_id, project_id, sid, turn_id,
            provider, model, agent, purpose, executor_device_id, exit_device_id,
            observed_at, settled_at, interval_start_utc, interval_end_utc, status,
            deduplicated_of, currency, price_version, cost_micros,
            input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, error_code
          ) VALUES (?, ?, 'tombstone', ?, '', '', '', 'unknown', 'unknown', 'default', 'handoff_tombstone', '', '', ?, ?, 0, 0, 'settled', NULL, 'USD', 'v1', 0, 0, 0, 0, 0, 0, NULL)`,
        ).run(ledgerId, `handoff-prid-${i}-${prid}`, prid, nowTs, nowTs);
      }
    });
  };

  const hasLegacyRecord = (sourceId: string, recordId: string): boolean => {
    return Boolean(
      db.prepare('SELECT 1 FROM swarm_usage_legacy_imported WHERE source_id = ? AND record_id = ? LIMIT 1').get(sourceId, recordId),
    );
  };

  const rememberLegacyRecord = (sourceId: string, recordId: string, importedAt: number): boolean => {
    const res = db
      .prepare('INSERT OR IGNORE INTO swarm_usage_legacy_imported (source_id, record_id, imported_at) VALUES (?, ?, ?)')
      .run(sourceId, recordId, importedAt);
    return res.changes > 0;
  };

  const getLegacyClaim = (sourceId: string): LegacyClaimRecord | null => {
    const row = db.prepare('SELECT * FROM swarm_usage_legacy_claims WHERE source_id = ?').get<Row>(sourceId);
    if (!row) return null;
    return {
      sourceId: String(row.source_id),
      importerLedgerId: String(row.importer_ledger_id),
      cutoverTs: Number(row.cutover_ts),
      status: String(row.status),
      importedCount: Number(row.imported_count),
      skippedManagedCount: Number(row.skipped_managed_count),
      conflictCount: Number(row.conflict_count),
      revision: Number(row.revision),
      updatedAt: Number(row.updated_at),
    };
  };

  const upsertLegacyClaim = (claim: LegacyClaimRecord): boolean => {
    const existing = getLegacyClaim(claim.sourceId);
    if (existing && existing.revision > claim.revision) return false;
    db.prepare(
      `INSERT INTO swarm_usage_legacy_claims (
        source_id, importer_ledger_id, cutover_ts, status, imported_count, skipped_managed_count, conflict_count, revision, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        importer_ledger_id = excluded.importer_ledger_id,
        cutover_ts = excluded.cutover_ts,
        status = excluded.status,
        imported_count = excluded.imported_count,
        skipped_managed_count = excluded.skipped_managed_count,
        conflict_count = excluded.conflict_count,
        revision = excluded.revision,
        updated_at = excluded.updated_at`,
    ).run(
      claim.sourceId,
      claim.importerLedgerId,
      claim.cutoverTs,
      claim.status,
      claim.importedCount,
      claim.skippedManagedCount,
      claim.conflictCount,
      claim.revision,
      claim.updatedAt,
    );
    return true;
  };

  const markLegacySourceMigrated = (dbPath: string, sourceId: string, cutoverTs: number, completedAt: number): void => {
    db.prepare(
      `INSERT INTO swarm_usage_legacy_sources (db_path, source_id, cutover_ts, completed_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(db_path) DO UPDATE SET
         source_id = excluded.source_id,
         cutover_ts = excluded.cutover_ts,
         completed_at = excluded.completed_at`,
    ).run(dbPath, sourceId, cutoverTs, completedAt);
  };

  const isLegacySourceMigrated = (dbPath: string): boolean => {
    return Boolean(db.prepare('SELECT 1 FROM swarm_usage_legacy_sources WHERE db_path = ? LIMIT 1').get(dbPath));
  };

  const insertReconciliation = (item: ReconciliationItem): boolean => {
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO swarm_usage_reconciliation (
          id, source_id, bucket_key, interval_start_utc, interval_end_utc,
          project_id, provider, model, agent, purpose, currency, price_version,
          input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens,
          cost_micros, calls, errors, reason, status, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        item.sourceId,
        item.bucketKey,
        item.intervalStartUtc,
        item.intervalEndUtc,
        item.projectId,
        item.provider,
        item.model,
        item.agent,
        item.purpose,
        item.currency,
        item.priceVersion,
        item.inputTokens,
        item.outputTokens,
        item.reasoningTokens,
        item.cacheReadTokens,
        item.cacheWriteTokens,
        item.costMicros,
        item.calls,
        item.errors,
        item.reason,
        item.status,
        item.createdAt,
        item.resolvedAt,
      );
    return res.changes > 0;
  };

  const getReconciliation = (id: string): ReconciliationItem | null => {
    const row = db.prepare('SELECT * FROM swarm_usage_reconciliation WHERE id = ?').get<Row>(id);
    return row ? rowToReconciliation(row) : null;
  };

  const listReconciliation = (status?: ReconciliationItem['status']): ReconciliationItem[] => {
    const rows = status
      ? db.prepare('SELECT * FROM swarm_usage_reconciliation WHERE status = ? ORDER BY created_at ASC').all<Row>(status)
      : db.prepare('SELECT * FROM swarm_usage_reconciliation ORDER BY created_at ASC').all<Row>();
    return rows.map(rowToReconciliation);
  };

  const updateReconciliationStatus = (id: string, status: 'accepted' | 'discarded', resolvedAt: number): ReconciliationItem => {
    db.prepare('UPDATE swarm_usage_reconciliation SET status = ?, resolved_at = ? WHERE id = ?').run(status, resolvedAt, id);
    const updated = getReconciliation(id);
    if (!updated) throw new Error(`Reconciliation item not found: ${id}`);
    return updated;
  };

  const countPendingReconciliation = (): number => {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM swarm_usage_reconciliation WHERE status = 'pending_review'`).get<{ c: number }>();
    return Number(row?.c ?? 0);
  };

  return {
    db,
    getMeta,
    setMeta,
    getCall,
    findCallByProviderRequestId,
    insertPendingCall,
    updateSettledCall,
    recomputeOwnedBucket,
    saveBucketBaseline,
    upsertBucketDirect,
    applySyncedBucket,
    getBucket,
    listBuckets,
    upsertTurn,
    listTurns,
    upsertManifest,
    getManifest,
    listManifests,
    listCalls,
    hasManagedReceipt,
    listDedupeKeys,
    seedDedupeTombstones,
    hasLegacyRecord,
    rememberLegacyRecord,
    getLegacyClaim,
    upsertLegacyClaim,
    markLegacySourceMigrated,
    isLegacySourceMigrated,
    insertReconciliation,
    getReconciliation,
    listReconciliation,
    updateReconciliationStatus,
    countPendingReconciliation,
    close() {
      db.close();
    },
  };
}

export type UsageLedgerStore = Awaited<ReturnType<typeof createUsageLedgerStore>>;
