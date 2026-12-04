import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  floorToHourMs,
  formatProjectLabel,
  formatProviderLabel,
  normalizeModelId,
  normalizeProviderId,
  normalizeTimestampMs,
} from './normalize.js';
import { resolveOpenCodeDbSources } from './resolve-sources.js';

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const INITIAL_SYNC_DAYS = 14;
const BACKFILL_MAX_DAYS = 365;
const BACKFILL_CHUNK_DAYS = 14;
const OVERLAP_MS = 15 * 60 * 1000;
const IN_FLIGHT_SETTLE_MS = 120 * 1000;
const TAIL_RETENTION_MS = 2 * HOUR_MS;
const SYNC_COOLDOWN_MS = 15 * 1000;
const HEATMAP_DAYS = 371; // 53 full weeks

const VALID_RANGES = new Set(['24h', '7d', '30d', '90d', 'all']);
const VALID_GROUP_BY = new Set(['total', 'provider', 'model', 'project']);

const CACHE_SCHEMA_SQL = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA temp_store = MEMORY;

  CREATE TABLE IF NOT EXISTS source_state (
    source_path TEXT PRIMARY KEY,
    schema_kind TEXT NOT NULL DEFAULT 'unknown',
    last_synced_ts INTEGER NOT NULL DEFAULT 0,
    earliest_synced_ts INTEGER NOT NULL DEFAULT 0,
    backfill_done INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS ingested_tail (
    source_path TEXT NOT NULL,
    msg_id TEXT NOT NULL,
    time_created INTEGER NOT NULL,
    PRIMARY KEY (source_path, msg_id)
  );
  CREATE INDEX IF NOT EXISTS idx_ingested_tail_time ON ingested_tail (source_path, time_created);

  CREATE TABLE IF NOT EXISTS usage_hourly (
    hour_ts INTEGER NOT NULL,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    project_dir TEXT NOT NULL,
    agent TEXT NOT NULL,
    cost_usd REAL NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    turns INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (hour_ts, provider_id, model_id, project_dir, agent)
  );
  CREATE INDEX IF NOT EXISTS idx_usage_hourly_ts ON usage_hourly (hour_ts);
  CREATE INDEX IF NOT EXISTS idx_usage_hourly_provider ON usage_hourly (provider_id, hour_ts);
  CREATE INDEX IF NOT EXISTS idx_usage_hourly_project ON usage_hourly (project_dir, hour_ts);

  CREATE TABLE IF NOT EXISTS usage_session_hour (
    hour_ts INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    project_dir TEXT NOT NULL,
    agent TEXT NOT NULL,
    PRIMARY KEY (hour_ts, session_id, provider_id, model_id, project_dir, agent)
  );
  CREATE INDEX IF NOT EXISTS idx_usage_session_hour_ts ON usage_session_hour (hour_ts);
`;

function safeNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function safeInt(value) {
  return Math.max(0, Math.round(safeNumber(value)));
}

function detectSourceTables(srcDb) {
  const rows = srcDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  const names = new Set(rows.map((r) => r.name));
  const hasV2 = names.has('session_message') && names.has('session_v2');
  let hasV2TypeColumn = false;
  if (hasV2) {
    const cols = srcDb.prepare('PRAGMA table_info(session_message)').all();
    hasV2TypeColumn = cols.some((c) => c.name === 'type');
  }
  return {
    hasV2,
    hasV2TypeColumn,
    hasV1: names.has('message') && names.has('session'),
  };
}

function parseProjectedV2Row(row) {
  const createdMs = normalizeTimestampMs(row.time_created)
    ?? normalizeTimestampMs(row.json_created);
  if (!createdMs) return null;

  const completedMs = normalizeTimestampMs(row.json_completed);
  const inputTokens = safeInt(row.input_tokens);
  const outputTokens = safeInt(row.output_tokens);
  const reasoningTokens = safeInt(row.reasoning_tokens);
  const cacheReadTokens = safeInt(row.cache_read_tokens);
  const cacheWriteTokens = safeInt(row.cache_write_tokens);
  const costUsd = Math.max(0, safeNumber(row.cost));

  const rawModel = row.model_id || row.legacy_model_id || '';
  const rawProvider = row.provider_id || row.legacy_provider_id || '';
  const providerId = normalizeProviderId(rawProvider, rawModel);
  const modelId = normalizeModelId(rawModel);
  const projectDir = typeof row.directory === 'string' && row.directory.trim()
    ? row.directory.trim()
    : '';
  const agent = typeof row.agent === 'string' && row.agent.trim()
    ? row.agent.trim()
    : 'default';
  const hasError = Boolean(row.has_error) || row.finish === 'error' ? 1 : 0;

  return {
    msgId: `v2:${row.id}`,
    sessionId: String(row.session_id || ''),
    createdMs,
    completedMs,
    hourTs: floorToHourMs(createdMs),
    providerId,
    modelId,
    projectDir,
    agent,
    costUsd,
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    errors: hasError,
  };
}

function parseAssistantRow(row, schemaKind) {
  let payload;
  try {
    payload = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;

  if (schemaKind === 'v2') {
    if (payload.type && payload.type !== 'assistant') return null;
  } else if (schemaKind === 'v1') {
    if (payload.role && payload.role !== 'assistant') return null;
  }

  const createdMs = normalizeTimestampMs(row.time_created)
    ?? normalizeTimestampMs(payload?.time?.created);
  if (!createdMs) return null;

  const completedMs = normalizeTimestampMs(payload?.time?.completed);
  const tokens = payload.tokens && typeof payload.tokens === 'object' ? payload.tokens : {};
  const cache = tokens.cache && typeof tokens.cache === 'object' ? tokens.cache : {};

  const inputTokens = safeInt(tokens.input);
  const outputTokens = safeInt(tokens.output);
  const reasoningTokens = safeInt(tokens.reasoning);
  const cacheReadTokens = safeInt(cache.read);
  const cacheWriteTokens = safeInt(cache.write);
  const costUsd = Math.max(0, safeNumber(payload.cost));

  const rawModel = schemaKind === 'v2'
    ? (payload?.model?.id || payload?.modelID || '')
    : (payload?.modelID || payload?.model?.id || '');
  const rawProvider = schemaKind === 'v2'
    ? (payload?.model?.providerID || payload?.providerID || '')
    : (payload?.providerID || payload?.model?.providerID || '');

  const providerId = normalizeProviderId(rawProvider, rawModel);
  const modelId = normalizeModelId(rawModel);
  const projectDir = typeof row.directory === 'string' && row.directory.trim()
    ? row.directory.trim()
    : '';
  const agent = typeof payload.agent === 'string' && payload.agent.trim()
    ? payload.agent.trim()
    : 'default';
  const hasError = Boolean(payload.error) || payload.finish === 'error' ? 1 : 0;

  return {
    msgId: `${schemaKind}:${row.id}`,
    sessionId: String(row.session_id || ''),
    createdMs,
    completedMs,
    hourTs: floorToHourMs(createdMs),
    providerId,
    modelId,
    projectDir,
    agent,
    costUsd,
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    errors: hasError,
  };
}

function querySourceWindow(srcDb, schemaKind, startMs, endMs, tables) {
  if (schemaKind === 'v2') {
    if (tables?.hasV2TypeColumn) {
      const stmt = srcDb.prepare(`
        SELECT
          m.id,
          m.session_id,
          m.time_created,
          s.directory,
          json_extract(m.data, '$.time.created') AS json_created,
          json_extract(m.data, '$.time.completed') AS json_completed,
          json_extract(m.data, '$.agent') AS agent,
          json_extract(m.data, '$.model.id') AS model_id,
          json_extract(m.data, '$.modelID') AS legacy_model_id,
          json_extract(m.data, '$.model.providerID') AS provider_id,
          json_extract(m.data, '$.providerID') AS legacy_provider_id,
          json_extract(m.data, '$.cost') AS cost,
          json_extract(m.data, '$.tokens.input') AS input_tokens,
          json_extract(m.data, '$.tokens.output') AS output_tokens,
          json_extract(m.data, '$.tokens.reasoning') AS reasoning_tokens,
          json_extract(m.data, '$.tokens.cache.read') AS cache_read_tokens,
          json_extract(m.data, '$.tokens.cache.write') AS cache_write_tokens,
          json_extract(m.data, '$.finish') AS finish,
          CASE WHEN json_extract(m.data, '$.error') IS NOT NULL THEN 1 ELSE 0 END AS has_error
        FROM session_message m
        LEFT JOIN session_v2 s ON s.id = m.session_id
        WHERE m.time_created >= ? AND m.time_created < ?
          AND m.type = 'assistant'
        ORDER BY m.time_created ASC
      `);
      return stmt.all(startMs, endMs);
    }
    const stmt = srcDb.prepare(`
      SELECT m.id, m.session_id, m.time_created, m.data, s.directory
      FROM session_message m
      LEFT JOIN session_v2 s ON s.id = m.session_id
      WHERE m.time_created >= ? AND m.time_created < ?
        AND m.data LIKE '%"type":"assistant"%'
      ORDER BY m.time_created ASC
    `);
    return stmt.all(startMs, endMs);
  }
  const stmt = srcDb.prepare(`
    SELECT m.id, m.session_id, m.time_created, m.data, s.directory
    FROM message m
    LEFT JOIN session s ON s.id = m.session_id
    WHERE m.time_created >= ? AND m.time_created < ?
      AND m.data LIKE '%"role":"assistant"%'
    ORDER BY m.time_created ASC
  `);
  return stmt.all(startMs, endMs);
}

function querySourceEarliestTs(srcDb, schemaKind) {
  const table = schemaKind === 'v2' ? 'session_message' : 'message';
  const row = srcDb.prepare(`SELECT MIN(time_created) AS min_ts FROM ${table}`).get();
  return normalizeTimestampMs(row?.min_ts);
}

function computeDeltaPct(current, previous) {
  if (!Number.isFinite(previous) || previous <= 0) {
    return current > 0 ? null : 0;
  }
  return Number((((current - previous) / previous) * 100).toFixed(1));
}

function formatDayKey(tsMs, tzOffsetMinutes) {
  const shifted = new Date(tsMs - tzOffsetMinutes * 60000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function startOfLocalDayUtcMs(tsMs, tzOffsetMinutes) {
  const offsetMs = tzOffsetMinutes * 60000;
  const shifted = new Date(tsMs - offsetMs);
  const dayStartShifted = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
  return dayStartShifted + offsetMs;
}

function formatBucketLabel(tsMs, granularity, tzOffsetMinutes) {
  const shifted = new Date(tsMs - tzOffsetMinutes * 60000);
  const m = shifted.getUTCMonth() + 1;
  const d = shifted.getUTCDate();
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  if (granularity === 'hour') return `${hh}:00`;
  return `${m}/${d}`;
}

function buildFilterClause({ provider, model, project, startTs, endTs }) {
  const clauses = [];
  const params = [];
  if (typeof startTs === 'number') {
    clauses.push('hour_ts >= ?');
    params.push(startTs);
  }
  if (typeof endTs === 'number') {
    clauses.push('hour_ts < ?');
    params.push(endTs);
  }
  if (provider) {
    clauses.push('provider_id = ?');
    params.push(provider);
  }
  if (model) {
    clauses.push('model_id = ?');
    params.push(model);
  }
  if (project) {
    clauses.push('project_dir = ?');
    params.push(project);
  }
  return {
    where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

export function createUsageAnalyticsStore({
  cacheDbPath,
  resolveSources = resolveOpenCodeDbSources,
  nowProvider = () => Date.now(),
  initialSyncDays = INITIAL_SYNC_DAYS,
  backfillMaxDays = BACKFILL_MAX_DAYS,
  backfillChunkDays = BACKFILL_CHUNK_DAYS,
  autoScheduleBackfill = true,
} = {}) {
  if (!cacheDbPath) {
    throw new Error('cacheDbPath is required for UsageAnalyticsStore');
  }

  fs.mkdirSync(path.dirname(cacheDbPath), { recursive: true });
  const db = new Database(cacheDbPath);
  db.exec(CACHE_SCHEMA_SQL);

  const stmts = {
    getSourceState: db.prepare('SELECT * FROM source_state WHERE source_path = ?'),
    upsertSourceState: db.prepare(`
      INSERT INTO source_state (source_path, schema_kind, last_synced_ts, earliest_synced_ts, backfill_done, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_path) DO UPDATE SET
        schema_kind = excluded.schema_kind,
        last_synced_ts = excluded.last_synced_ts,
        earliest_synced_ts = excluded.earliest_synced_ts,
        backfill_done = excluded.backfill_done,
        updated_at = excluded.updated_at
    `),
    hasIngestedMsg: db.prepare('SELECT 1 FROM ingested_tail WHERE source_path = ? AND msg_id = ?'),
    insertIngestedMsg: db.prepare('INSERT OR IGNORE INTO ingested_tail (source_path, msg_id, time_created) VALUES (?, ?, ?)'),
    pruneIngestedTail: db.prepare('DELETE FROM ingested_tail WHERE source_path = ? AND time_created < ?'),
    upsertHourly: db.prepare(`
      INSERT INTO usage_hourly (
        hour_ts, provider_id, model_id, project_dir, agent,
        cost_usd, input_tokens, output_tokens, reasoning_tokens,
        cache_read_tokens, cache_write_tokens, turns, errors
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(hour_ts, provider_id, model_id, project_dir, agent) DO UPDATE SET
        cost_usd = cost_usd + excluded.cost_usd,
        input_tokens = input_tokens + excluded.input_tokens,
        output_tokens = output_tokens + excluded.output_tokens,
        reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
        cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
        cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
        turns = turns + 1,
        errors = errors + excluded.errors
    `),
    insertSessionHour: db.prepare(`
      INSERT OR IGNORE INTO usage_session_hour (
        hour_ts, session_id, provider_id, model_id, project_dir, agent
      ) VALUES (?, ?, ?, ?, ?, ?)
    `),
  };

  let closed = false;
  let lastSyncCheckAt = 0;
  let lastDiscoveredSources = [];
  let backfillTimer = null;
  let backfillRunning = false;

  const ingestBatch = db.transaction((sourcePath, records, dedupeByTail) => {
    let inserted = 0;
    let maxCreated = 0;
    for (const rec of records) {
      if (dedupeByTail) {
        if (stmts.hasIngestedMsg.get(sourcePath, rec.msgId)) {
          continue;
        }
        stmts.insertIngestedMsg.run(sourcePath, rec.msgId, rec.createdMs);
      }
      stmts.upsertHourly.run(
        rec.hourTs,
        rec.providerId,
        rec.modelId,
        rec.projectDir,
        rec.agent,
        rec.costUsd,
        rec.inputTokens,
        rec.outputTokens,
        rec.reasoningTokens,
        rec.cacheReadTokens,
        rec.cacheWriteTokens,
        rec.errors,
      );
      if (rec.sessionId) {
        stmts.insertSessionHour.run(
          rec.hourTs,
          rec.sessionId,
          rec.providerId,
          rec.modelId,
          rec.projectDir,
          rec.agent,
        );
      }
      inserted += 1;
      if (rec.createdMs > maxCreated) maxCreated = rec.createdMs;
    }
    return { inserted, maxCreated };
  });

  function ingestSourceRange(srcDb, sourcePath, tables, startMs, endMs, nowMs, dedupeByTail) {
    const records = [];
    const kinds = [];
    if (tables.hasV2) kinds.push('v2');
    if (tables.hasV1) kinds.push('v1');

    for (const kind of kinds) {
      const rawRows = querySourceWindow(srcDb, kind, startMs, endMs, tables);
      const useProjectedV2 = kind === 'v2' && tables.hasV2TypeColumn;
      for (const row of rawRows) {
        const parsed = useProjectedV2 ? parseProjectedV2Row(row) : parseAssistantRow(row, kind);
        if (!parsed) continue;
        // Skip very recent unsettled streaming turns so they are cleanly ingested once completed.
        const settled = parsed.completedMs !== null || parsed.createdMs < nowMs - IN_FLIGHT_SETTLE_MS;
        if (!settled) continue;
        records.push(parsed);
      }
    }

    if (records.length === 0) return { inserted: 0, maxCreated: 0 };
    return ingestBatch(sourcePath, records, dedupeByTail);
  }

  function openSourceReadonly(sourcePath) {
    const srcDb = new Database(sourcePath, { readonly: true, fileMustExist: true });
    try {
      srcDb.pragma('busy_timeout = 2000');
    } catch {
      // Best-effort pragma on readonly connection.
    }
    return srcDb;
  }

  function syncSourceIncremental(source, nowMs) {
    let srcDb;
    try {
      srcDb = openSourceReadonly(source.path);
      const tables = detectSourceTables(srcDb);
      if (!tables.hasV2 && !tables.hasV1) return { needsBackfill: false };

      const schemaKind = tables.hasV2 && tables.hasV1 ? 'v1+v2' : tables.hasV2 ? 'v2' : 'v1';
      const existing = stmts.getSourceState.get(source.path);

      if (!existing) {
        const windowStart = Math.max(0, nowMs - initialSyncDays * DAY_MS);
        const { maxCreated } = ingestSourceRange(srcDb, source.path, tables, windowStart, nowMs + 60000, nowMs, true);
        const earliestInDb = Math.min(
          tables.hasV2 ? (querySourceEarliestTs(srcDb, 'v2') ?? windowStart) : Infinity,
          tables.hasV1 ? (querySourceEarliestTs(srcDb, 'v1') ?? windowStart) : Infinity,
        );
        const backfillFloor = Math.max(0, nowMs - backfillMaxDays * DAY_MS);
        const backfillDone = !Number.isFinite(earliestInDb) || earliestInDb >= windowStart || windowStart <= backfillFloor ? 1 : 0;

        stmts.upsertSourceState.run(
          source.path,
          schemaKind,
          maxCreated || nowMs,
          windowStart,
          backfillDone,
          nowMs,
        );
        stmts.pruneIngestedTail.run(source.path, (maxCreated || nowMs) - TAIL_RETENTION_MS);
        return { needsBackfill: backfillDone === 0 };
      }

      const scanStart = Math.max(existing.earliest_synced_ts, existing.last_synced_ts - OVERLAP_MS);
      const { maxCreated } = ingestSourceRange(srcDb, source.path, tables, scanStart, nowMs + 60000, nowMs, true);
      const nextLastSynced = Math.max(existing.last_synced_ts, maxCreated || existing.last_synced_ts);

      stmts.upsertSourceState.run(
        source.path,
        schemaKind,
        nextLastSynced,
        existing.earliest_synced_ts,
        existing.backfill_done,
        nowMs,
      );
      stmts.pruneIngestedTail.run(source.path, nextLastSynced - TAIL_RETENTION_MS);
      return { needsBackfill: existing.backfill_done === 0 };
    } catch {
      return { needsBackfill: false };
    } finally {
      try {
        srcDb?.close();
      } catch {
        // ignore close error
      }
    }
  }

  function runBackfillChunk() {
    if (closed) return false;
    const nowMs = nowProvider();
    const backfillFloor = Math.max(0, nowMs - backfillMaxDays * DAY_MS);
    const pendingRows = db.prepare('SELECT * FROM source_state WHERE backfill_done = 0').all();
    if (pendingRows.length === 0) {
      backfillRunning = false;
      return false;
    }

    backfillRunning = true;
    let hasMore = false;

    for (const row of pendingRows) {
      const chunkEnd = row.earliest_synced_ts;
      const chunkStart = Math.max(backfillFloor, chunkEnd - backfillChunkDays * DAY_MS);

      if (chunkEnd <= backfillFloor) {
        stmts.upsertSourceState.run(row.source_path, row.schema_kind, row.last_synced_ts, chunkEnd, 1, nowMs);
        continue;
      }

      let srcDb;
      try {
        srcDb = openSourceReadonly(row.source_path);
        const tables = detectSourceTables(srcDb);
        if (tables.hasV2 || tables.hasV1) {
          // Backfill windows strictly precede earliest_synced_ts, so no overlap with already-ingested ranges.
          ingestSourceRange(srcDb, row.source_path, tables, chunkStart, chunkEnd, nowMs, false);
        }
        const earliestInDb = Math.min(
          tables.hasV2 ? (querySourceEarliestTs(srcDb, 'v2') ?? chunkStart) : Infinity,
          tables.hasV1 ? (querySourceEarliestTs(srcDb, 'v1') ?? chunkStart) : Infinity,
        );
        const done = !Number.isFinite(earliestInDb) || chunkStart <= earliestInDb || chunkStart <= backfillFloor ? 1 : 0;
        stmts.upsertSourceState.run(row.source_path, row.schema_kind, row.last_synced_ts, chunkStart, done, nowMs);
        if (done === 0) hasMore = true;
      } catch {
        // Mark done if source disappeared or cannot be read so we do not spin forever.
        stmts.upsertSourceState.run(row.source_path, row.schema_kind, row.last_synced_ts, chunkEnd, 1, nowMs);
      } finally {
        try {
          srcDb?.close();
        } catch {
          // ignore
        }
      }
    }

    if (!hasMore) {
      backfillRunning = false;
    }
    return hasMore;
  }

  function scheduleBackfill() {
    if (closed || !autoScheduleBackfill || backfillTimer) return;
    backfillRunning = true;
    backfillTimer = setTimeout(() => {
      backfillTimer = null;
      const more = runBackfillChunk();
      if (more && !closed) {
        scheduleBackfill();
      }
    }, 80);
    if (typeof backfillTimer.unref === 'function') {
      backfillTimer.unref();
    }
  }

  function syncNow({ force = false } = {}) {
    if (closed) return;
    const nowMs = nowProvider();
    if (!force && lastSyncCheckAt > 0 && nowMs - lastSyncCheckAt < SYNC_COOLDOWN_MS) {
      return;
    }
    lastSyncCheckAt = nowMs;
    const sources = resolveSources();
    lastDiscoveredSources = sources;

    let anyNeedsBackfill = false;
    for (const source of sources) {
      const { needsBackfill } = syncSourceIncremental(source, nowMs);
      if (needsBackfill) anyNeedsBackfill = true;
    }

    if (anyNeedsBackfill) {
      scheduleBackfill();
    }
  }

  function querySummary(filterArgs) {
    const { where, params } = buildFilterClause(filterArgs);
    const agg = db.prepare(`
      SELECT
        COALESCE(SUM(cost_usd), 0) AS cost_usd,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(turns), 0) AS turns,
        COALESCE(SUM(errors), 0) AS errors
      FROM usage_hourly
      ${where}
    `).get(...params);

    const sessRow = db.prepare(`
      SELECT COUNT(DISTINCT session_id) AS sessions
      FROM usage_session_hour
      ${where}
    `).get(...params);

    const inputTokens = safeInt(agg.input_tokens);
    const outputTokens = safeInt(agg.output_tokens);
    const reasoningTokens = safeInt(agg.reasoning_tokens);
    const cacheReadTokens = safeInt(agg.cache_read_tokens);
    const cacheWriteTokens = safeInt(agg.cache_write_tokens);
    const totalTokens = inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens;
    const cacheDenominator = inputTokens + cacheReadTokens;
    const cacheHitRate = cacheDenominator > 0 ? Number((cacheReadTokens / cacheDenominator).toFixed(4)) : 0;
    const costUsd = Number(safeNumber(agg.cost_usd).toFixed(4));
    const sessions = safeInt(sessRow.sessions);
    const turns = safeInt(agg.turns);
    const errors = safeInt(agg.errors);

    return {
      costUsd,
      totalTokens,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheHitRate,
      sessions,
      turns,
      errors,
      avgTokensPerTurn: turns > 0 ? Math.round(totalTokens / turns) : 0,
      avgCostPerSession: sessions > 0 ? Number((costUsd / sessions).toFixed(4)) : 0,
    };
  }

  function queryBuckets({ startTs, endTs, granularity, groupBy, provider, model, project, tzOffsetMinutes }) {
    const { where, params } = buildFilterClause({ startTs, endTs, provider, model, project });
    const rows = db.prepare(`
      SELECT
        hour_ts, provider_id, model_id, project_dir,
        cost_usd, input_tokens, output_tokens, reasoning_tokens,
        cache_read_tokens, cache_write_tokens, turns
      FROM usage_hourly
      ${where}
      ORDER BY hour_ts ASC
    `).all(...params);

    const sessRows = db.prepare(`
      SELECT hour_ts, session_id, provider_id, model_id, project_dir
      FROM usage_session_hour
      ${where}
    `).all(...params);

    const bucketKeyForTs = (tsMs) => {
      if (granularity === 'hour') return floorToHourMs(tsMs);
      if (granularity === 'week') {
        const dayStart = startOfLocalDayUtcMs(tsMs, tzOffsetMinutes);
        const shifted = new Date(dayStart - tzOffsetMinutes * 60000);
        const dow = (shifted.getUTCDay() + 6) % 7; // Monday = 0
        return dayStart - dow * DAY_MS;
      }
      return startOfLocalDayUtcMs(tsMs, tzOffsetMinutes);
    };

    const stepMs = granularity === 'hour' ? HOUR_MS : granularity === 'week' ? 7 * DAY_MS : DAY_MS;
    const firstBucket = bucketKeyForTs(startTs);
    const lastBucket = bucketKeyForTs(Math.max(startTs, endTs - 1));

    const bucketMap = new Map();
    for (let ts = firstBucket; ts <= lastBucket; ts += stepMs) {
      bucketMap.set(ts, {
        ts,
        label: formatBucketLabel(ts, granularity, tzOffsetMinutes),
        totalCostUsd: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        sessions: 0,
        turns: 0,
        _sessionIds: new Set(),
        _breakdownRaw: new Map(),
      });
    }

    const groupTotals = new Map();
    const resolveGroupKey = (row) => {
      if (groupBy === 'total') return 'total';
      if (groupBy === 'model') return row.model_id;
      if (groupBy === 'project') return row.project_dir || '__unknown__';
      return row.provider_id;
    };

    for (const row of rows) {
      const bTs = bucketKeyForTs(row.hour_ts);
      let bucket = bucketMap.get(bTs);
      if (!bucket) {
        bucket = {
          ts: bTs,
          label: formatBucketLabel(bTs, granularity, tzOffsetMinutes),
          totalCostUsd: 0,
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          sessions: 0,
          turns: 0,
          _sessionIds: new Set(),
          _breakdownRaw: new Map(),
        };
        bucketMap.set(bTs, bucket);
      }

      const tokens = row.input_tokens + row.output_tokens + row.reasoning_tokens + row.cache_read_tokens + row.cache_write_tokens;
      bucket.totalCostUsd += row.cost_usd;
      bucket.totalTokens += tokens;
      bucket.inputTokens += row.input_tokens;
      bucket.outputTokens += row.output_tokens;
      bucket.reasoningTokens += row.reasoning_tokens;
      bucket.cacheReadTokens += row.cache_read_tokens;
      bucket.cacheWriteTokens += row.cache_write_tokens;
      bucket.turns += row.turns;

      const key = resolveGroupKey(row);
      const prev = bucket._breakdownRaw.get(key) || { costUsd: 0, tokens: 0, turns: 0, sessionIds: new Set() };
      prev.costUsd += row.cost_usd;
      prev.tokens += tokens;
      prev.turns += row.turns;
      bucket._breakdownRaw.set(key, prev);

      groupTotals.set(key, (groupTotals.get(key) || 0) + (row.cost_usd > 0 ? row.cost_usd : tokens * 1e-9));
    }

    for (const sr of sessRows) {
      const bTs = bucketKeyForTs(sr.hour_ts);
      const bucket = bucketMap.get(bTs);
      if (!bucket) continue;
      bucket._sessionIds.add(sr.session_id);
      const key = resolveGroupKey(sr);
      const entry = bucket._breakdownRaw.get(key);
      if (entry) entry.sessionIds.add(sr.session_id);
    }

    const sortedGroupKeys = [...groupTotals.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k]) => k);

    const topKeys = groupBy === 'total' ? ['total'] : sortedGroupKeys.slice(0, 5);
    const hasOther = groupBy !== 'total' && sortedGroupKeys.length > 5;
    const topKeySet = new Set(topKeys);
    const seriesKeys = hasOther ? [...topKeys, '__other__'] : topKeys;

    const seriesMeta = seriesKeys.map((key) => {
      if (key === 'total') return { key, label: 'Total' };
      if (key === '__other__') return { key, label: 'Other' };
      if (groupBy === 'provider') return { key, label: formatProviderLabel(key) };
      if (groupBy === 'project') return { key, label: key === '__unknown__' ? 'Unknown Workspace' : formatProjectLabel(key) };
      return { key, label: key };
    });

    const buckets = [...bucketMap.values()]
      .sort((a, b) => a.ts - b.ts)
      .map((bucket) => {
        const breakdown = {};
        const otherAcc = { costUsd: 0, tokens: 0, turns: 0, sessions: 0 };
        for (const [key, val] of bucket._breakdownRaw.entries()) {
          if (topKeySet.has(key)) {
            breakdown[key] = {
              costUsd: Number(val.costUsd.toFixed(4)),
              tokens: Math.round(val.tokens),
              turns: val.turns,
              sessions: val.sessionIds.size,
            };
          } else {
            otherAcc.costUsd += val.costUsd;
            otherAcc.tokens += val.tokens;
            otherAcc.turns += val.turns;
            otherAcc.sessions += val.sessionIds.size;
          }
        }
        if (hasOther && (otherAcc.tokens > 0 || otherAcc.costUsd > 0 || otherAcc.turns > 0)) {
          breakdown.__other__ = {
            costUsd: Number(otherAcc.costUsd.toFixed(4)),
            tokens: Math.round(otherAcc.tokens),
            turns: otherAcc.turns,
            sessions: otherAcc.sessions,
          };
        }

        return {
          ts: bucket.ts,
          label: bucket.label,
          totalCostUsd: Number(bucket.totalCostUsd.toFixed(4)),
          totalTokens: Math.round(bucket.totalTokens),
          inputTokens: Math.round(bucket.inputTokens),
          outputTokens: Math.round(bucket.outputTokens),
          reasoningTokens: Math.round(bucket.reasoningTokens),
          cacheReadTokens: Math.round(bucket.cacheReadTokens),
          cacheWriteTokens: Math.round(bucket.cacheWriteTokens),
          sessions: bucket._sessionIds.size,
          turns: bucket.turns,
          breakdown,
        };
      });

    return { buckets, series: seriesMeta };
  }

  function queryLeaderboards(filterArgs, totalCostUsd, totalTokens) {
    const { where, params } = buildFilterClause(filterArgs);
    const shareOf = (cost, tokens) => {
      if (totalCostUsd > 0) return Number((cost / totalCostUsd).toFixed(4));
      if (totalTokens > 0) return Number((tokens / totalTokens).toFixed(4));
      return 0;
    };

    const providerSess = new Map(
      db.prepare(`SELECT provider_id, COUNT(DISTINCT session_id) AS c FROM usage_session_hour ${where} GROUP BY provider_id`)
        .all(...params)
        .map((r) => [r.provider_id, safeInt(r.c)]),
    );
    const providers = db.prepare(`
      SELECT
        provider_id,
        SUM(cost_usd) AS cost_usd,
        SUM(input_tokens) AS input_tokens,
        SUM(output_tokens) AS output_tokens,
        SUM(reasoning_tokens) AS reasoning_tokens,
        SUM(cache_read_tokens) AS cache_read_tokens,
        SUM(cache_write_tokens) AS cache_write_tokens,
        SUM(turns) AS turns
      FROM usage_hourly
      ${where}
      GROUP BY provider_id
      ORDER BY cost_usd DESC, (SUM(input_tokens) + SUM(output_tokens) + SUM(reasoning_tokens) + SUM(cache_read_tokens) + SUM(cache_write_tokens)) DESC
    `).all(...params).map((r) => {
      const tokens = safeInt(r.input_tokens) + safeInt(r.output_tokens) + safeInt(r.reasoning_tokens) + safeInt(r.cache_read_tokens) + safeInt(r.cache_write_tokens);
      const cost = Number(safeNumber(r.cost_usd).toFixed(4));
      return {
        id: r.provider_id,
        label: formatProviderLabel(r.provider_id),
        costUsd: cost,
        totalTokens: tokens,
        inputTokens: safeInt(r.input_tokens),
        outputTokens: safeInt(r.output_tokens),
        reasoningTokens: safeInt(r.reasoning_tokens),
        cacheReadTokens: safeInt(r.cache_read_tokens),
        cacheWriteTokens: safeInt(r.cache_write_tokens),
        sessions: providerSess.get(r.provider_id) || 0,
        turns: safeInt(r.turns),
        share: shareOf(cost, tokens),
      };
    });

    const modelSess = new Map(
      db.prepare(`SELECT provider_id, model_id, COUNT(DISTINCT session_id) AS c FROM usage_session_hour ${where} GROUP BY provider_id, model_id`)
        .all(...params)
        .map((r) => [`${r.provider_id}\u0000${r.model_id}`, safeInt(r.c)]),
    );
    const models = db.prepare(`
      SELECT
        provider_id,
        model_id,
        SUM(cost_usd) AS cost_usd,
        SUM(input_tokens) AS input_tokens,
        SUM(output_tokens) AS output_tokens,
        SUM(reasoning_tokens) AS reasoning_tokens,
        SUM(cache_read_tokens) AS cache_read_tokens,
        SUM(cache_write_tokens) AS cache_write_tokens,
        SUM(turns) AS turns
      FROM usage_hourly
      ${where}
      GROUP BY provider_id, model_id
      ORDER BY cost_usd DESC, (SUM(input_tokens) + SUM(output_tokens) + SUM(reasoning_tokens) + SUM(cache_read_tokens) + SUM(cache_write_tokens)) DESC
      LIMIT 25
    `).all(...params).map((r) => {
      const tokens = safeInt(r.input_tokens) + safeInt(r.output_tokens) + safeInt(r.reasoning_tokens) + safeInt(r.cache_read_tokens) + safeInt(r.cache_write_tokens);
      const cost = Number(safeNumber(r.cost_usd).toFixed(4));
      return {
        id: r.model_id,
        label: r.model_id,
        providerId: r.provider_id,
        providerLabel: formatProviderLabel(r.provider_id),
        costUsd: cost,
        totalTokens: tokens,
        inputTokens: safeInt(r.input_tokens),
        outputTokens: safeInt(r.output_tokens),
        reasoningTokens: safeInt(r.reasoning_tokens),
        cacheReadTokens: safeInt(r.cache_read_tokens),
        cacheWriteTokens: safeInt(r.cache_write_tokens),
        sessions: modelSess.get(`${r.provider_id}\u0000${r.model_id}`) || 0,
        turns: safeInt(r.turns),
        share: shareOf(cost, tokens),
      };
    });

    const projectSess = new Map(
      db.prepare(`SELECT project_dir, COUNT(DISTINCT session_id) AS c FROM usage_session_hour ${where} GROUP BY project_dir`)
        .all(...params)
        .map((r) => [r.project_dir, safeInt(r.c)]),
    );
    const projects = db.prepare(`
      SELECT
        project_dir,
        SUM(cost_usd) AS cost_usd,
        SUM(input_tokens) AS input_tokens,
        SUM(output_tokens) AS output_tokens,
        SUM(reasoning_tokens) AS reasoning_tokens,
        SUM(cache_read_tokens) AS cache_read_tokens,
        SUM(cache_write_tokens) AS cache_write_tokens,
        SUM(turns) AS turns
      FROM usage_hourly
      ${where}
      GROUP BY project_dir
      ORDER BY cost_usd DESC, (SUM(input_tokens) + SUM(output_tokens) + SUM(reasoning_tokens) + SUM(cache_read_tokens) + SUM(cache_write_tokens)) DESC
      LIMIT 25
    `).all(...params).map((r) => {
      const tokens = safeInt(r.input_tokens) + safeInt(r.output_tokens) + safeInt(r.reasoning_tokens) + safeInt(r.cache_read_tokens) + safeInt(r.cache_write_tokens);
      const cost = Number(safeNumber(r.cost_usd).toFixed(4));
      return {
        dir: r.project_dir,
        label: formatProjectLabel(r.project_dir),
        costUsd: cost,
        totalTokens: tokens,
        sessions: projectSess.get(r.project_dir) || 0,
        turns: safeInt(r.turns),
        share: shareOf(cost, tokens),
      };
    });

    return { providers, models, projects };
  }

  function queryHeatmap({ nowMs, provider, model, project, tzOffsetMinutes }) {
    const todayStart = startOfLocalDayUtcMs(nowMs, tzOffsetMinutes);
    const startTs = todayStart - (HEATMAP_DAYS - 1) * DAY_MS;
    const endTs = todayStart + DAY_MS;
    const { where, params } = buildFilterClause({ startTs, endTs, provider, model, project });

    const rows = db.prepare(`
      SELECT
        hour_ts,
        SUM(cost_usd) AS cost_usd,
        SUM(input_tokens + output_tokens + reasoning_tokens + cache_read_tokens + cache_write_tokens) AS total_tokens,
        SUM(turns) AS turns
      FROM usage_hourly
      ${where}
      GROUP BY hour_ts
    `).all(...params);

    const sessRows = db.prepare(`
      SELECT hour_ts, session_id
      FROM usage_session_hour
      ${where}
    `).all(...params);

    const dayMap = new Map();
    for (let i = 0; i < HEATMAP_DAYS; i++) {
      const dayTs = startTs + i * DAY_MS;
      const date = formatDayKey(dayTs, tzOffsetMinutes);
      dayMap.set(date, { date, ts: dayTs, costUsd: 0, totalTokens: 0, turns: 0, sessionIds: new Set() });
    }

    for (const r of rows) {
      const date = formatDayKey(r.hour_ts, tzOffsetMinutes);
      const cell = dayMap.get(date);
      if (!cell) continue;
      cell.costUsd += safeNumber(r.cost_usd);
      cell.totalTokens += safeInt(r.total_tokens);
      cell.turns += safeInt(r.turns);
    }

    for (const sr of sessRows) {
      const date = formatDayKey(sr.hour_ts, tzOffsetMinutes);
      const cell = dayMap.get(date);
      if (!cell) continue;
      cell.sessionIds.add(sr.session_id);
    }

    const cells = [...dayMap.values()];
    const nonZeroTokens = cells.map((c) => c.totalTokens).filter((v) => v > 0).sort((a, b) => a - b);
    const q1 = nonZeroTokens.length ? nonZeroTokens[Math.floor(nonZeroTokens.length * 0.25)] : 0;
    const q2 = nonZeroTokens.length ? nonZeroTokens[Math.floor(nonZeroTokens.length * 0.5)] : 0;
    const q3 = nonZeroTokens.length ? nonZeroTokens[Math.floor(nonZeroTokens.length * 0.78)] : 0;

    let activeDays = 0;
    let longestStreakDays = 0;
    let runningStreak = 0;

    const heatmap = cells.map((cell) => {
      let level = 0;
      if (cell.totalTokens > 0 || cell.turns > 0) {
        activeDays += 1;
        runningStreak += 1;
        if (runningStreak > longestStreakDays) longestStreakDays = runningStreak;
        if (cell.totalTokens <= q1) level = 1;
        else if (cell.totalTokens <= q2) level = 2;
        else if (cell.totalTokens <= q3) level = 3;
        else level = 4;
      } else {
        runningStreak = 0;
      }
      return {
        date: cell.date,
        ts: cell.ts,
        costUsd: Number(cell.costUsd.toFixed(4)),
        totalTokens: cell.totalTokens,
        turns: cell.turns,
        sessions: cell.sessionIds.size,
        level,
      };
    });

    // Current streak: count backwards from today (allow today to be 0 if yesterday was active)
    let currentStreakDays = 0;
    let idx = heatmap.length - 1;
    if (idx >= 0 && heatmap[idx].level === 0) idx -= 1;
    while (idx >= 0 && heatmap[idx].level > 0) {
      currentStreakDays += 1;
      idx -= 1;
    }

    return { heatmap, activeDays, currentStreakDays, longestStreakDays };
  }

  function queryAvailableFilters(startTs, endTs) {
    const { where, params } = buildFilterClause({ startTs, endTs });
    const providers = db.prepare(`
      SELECT provider_id, SUM(cost_usd) AS c, SUM(turns) AS t
      FROM usage_hourly ${where}
      GROUP BY provider_id
      ORDER BY c DESC, t DESC
    `).all(...params).map((r) => ({ id: r.provider_id, label: formatProviderLabel(r.provider_id) }));

    const models = db.prepare(`
      SELECT model_id, provider_id, SUM(cost_usd) AS c, SUM(turns) AS t
      FROM usage_hourly ${where}
      GROUP BY model_id, provider_id
      ORDER BY c DESC, t DESC
      LIMIT 40
    `).all(...params).map((r) => ({
      id: r.model_id,
      label: r.model_id,
      providerId: r.provider_id,
      providerLabel: formatProviderLabel(r.provider_id),
    }));

    const projects = db.prepare(`
      SELECT project_dir, SUM(cost_usd) AS c, SUM(turns) AS t
      FROM usage_hourly ${where}
      GROUP BY project_dir
      ORDER BY c DESC, t DESC
      LIMIT 40
    `).all(...params)
      .filter((r) => Boolean(r.project_dir))
      .map((r) => ({ dir: r.project_dir, label: formatProjectLabel(r.project_dir) }));

    return { providers, models, projects };
  }

  function getAnalytics(options = {}) {
    syncNow({ force: Boolean(options.refresh) });

    const nowMs = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : nowProvider();
    const range = VALID_RANGES.has(options.range) ? options.range : '7d';
    const groupBy = VALID_GROUP_BY.has(options.groupBy) ? options.groupBy : 'provider';
    const provider = typeof options.provider === 'string' && options.provider.trim() ? options.provider.trim() : null;
    const model = typeof options.model === 'string' && options.model.trim() ? options.model.trim() : null;
    const project = typeof options.project === 'string' && options.project.trim() ? options.project.trim() : null;
    const tzOffsetMinutes = typeof options.tzOffsetMinutes === 'number' && Number.isFinite(options.tzOffsetMinutes)
      ? Math.max(-840, Math.min(840, Math.round(options.tzOffsetMinutes)))
      : new Date(nowMs).getTimezoneOffset();

    const endTs = floorToHourMs(nowMs) + HOUR_MS;
    let startTs;
    let durationMs = null;
    let granularity = 'day';

    if (range === '24h') {
      durationMs = 24 * HOUR_MS;
      startTs = endTs - durationMs;
      granularity = 'hour';
    } else if (range === '7d') {
      durationMs = 7 * DAY_MS;
      startTs = startOfLocalDayUtcMs(nowMs, tzOffsetMinutes) - 6 * DAY_MS;
      granularity = 'day';
    } else if (range === '30d') {
      durationMs = 30 * DAY_MS;
      startTs = startOfLocalDayUtcMs(nowMs, tzOffsetMinutes) - 29 * DAY_MS;
      granularity = 'day';
    } else if (range === '90d') {
      durationMs = 90 * DAY_MS;
      startTs = startOfLocalDayUtcMs(nowMs, tzOffsetMinutes) - 89 * DAY_MS;
      granularity = 'day';
    } else {
      const minRow = db.prepare('SELECT MIN(hour_ts) AS min_ts FROM usage_hourly').get();
      startTs = minRow?.min_ts ? startOfLocalDayUtcMs(minRow.min_ts, tzOffsetMinutes) : startOfLocalDayUtcMs(nowMs, tzOffsetMinutes) - 29 * DAY_MS;
      granularity = endTs - startTs > 95 * DAY_MS ? 'week' : 'day';
    }

    const summary = querySummary({ startTs, endTs, provider, model, project });

    let previousPeriod = null;
    if (durationMs !== null) {
      const prevStartTs = startTs - durationMs;
      const prevEndTs = startTs;
      const prev = querySummary({ startTs: prevStartTs, endTs: prevEndTs, provider, model, project });
      previousPeriod = {
        costUsd: prev.costUsd,
        totalTokens: prev.totalTokens,
        sessions: prev.sessions,
        turns: prev.turns,
        costDeltaPct: computeDeltaPct(summary.costUsd, prev.costUsd),
        tokensDeltaPct: computeDeltaPct(summary.totalTokens, prev.totalTokens),
        sessionsDeltaPct: computeDeltaPct(summary.sessions, prev.sessions),
        turnsDeltaPct: computeDeltaPct(summary.turns, prev.turns),
      };
    }

    const { buckets, series } = queryBuckets({
      startTs,
      endTs,
      granularity,
      groupBy,
      provider,
      model,
      project,
      tzOffsetMinutes,
    });

    const { providers, models, projects } = queryLeaderboards(
      { startTs, endTs, provider, model, project },
      summary.costUsd,
      summary.totalTokens,
    );

    const { heatmap, activeDays, currentStreakDays, longestStreakDays } = queryHeatmap({
      nowMs,
      provider,
      model,
      project,
      tzOffsetMinutes,
    });

    const availableFilters = queryAvailableFilters(startTs, endTs);
    const sourceStates = db.prepare('SELECT * FROM source_state').all();
    const backfilling = backfillRunning || sourceStates.some((s) => s.backfill_done === 0);
    const backfillEarliestTs = sourceStates.reduce(
      (min, s) => (s.earliest_synced_ts > 0 ? Math.min(min, s.earliest_synced_ts) : min),
      Infinity,
    );
    const lastSyncedAt = sourceStates.reduce((max, s) => Math.max(max, s.updated_at || 0), 0) || null;

    let emptyReason = null;
    if (summary.turns === 0) {
      if (lastDiscoveredSources.length === 0 && sourceStates.length === 0) {
        emptyReason = 'no_opencode_db';
      } else if (provider || model || project) {
        emptyReason = 'filtered_empty';
      } else {
        emptyReason = 'no_usage_in_range';
      }
    }

    return {
      summary: {
        ...summary,
        activeDays,
        currentStreakDays,
        longestStreakDays,
      },
      previousPeriod,
      buckets,
      series,
      providers,
      models,
      projects,
      heatmap,
      availableFilters,
      meta: {
        range,
        groupBy,
        bucketGranularity: granularity,
        startTs,
        endTs,
        sourcesCount: lastDiscoveredSources.length,
        lastSyncedAt,
        backfilling,
        backfillEarliestTs: Number.isFinite(backfillEarliestTs) ? backfillEarliestTs : null,
        emptyReason,
        generatedAt: nowMs,
      },
    };
  }

  function close() {
    closed = true;
    if (backfillTimer) {
      clearTimeout(backfillTimer);
      backfillTimer = null;
    }
    backfillRunning = false;
    try {
      db.close();
    } catch {
      // ignore close error
    }
  }

  return {
    syncNow,
    runBackfillChunk,
    getAnalytics,
    close,
  };
}
