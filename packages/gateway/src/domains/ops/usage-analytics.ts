import { clamp } from 'radashi';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openSqliteDb, type SqliteDb } from '../../core/sqlite.ts';

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const INITIAL_SYNC_DAYS = 14;
const BACKFILL_MAX_DAYS = 365;
const BACKFILL_CHUNK_DAYS = 3;
const OVERLAP_MS = 15 * 60 * 1000;
const IN_FLIGHT_SETTLE_MS = 120 * 1000;
const TAIL_RETENTION_MS = 2 * HOUR_MS;
const SYNC_COOLDOWN_MS = 15 * 1000;
const HEATMAP_DAYS = 371;

const SCHEMA = `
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

const TOKEN_COLUMNS = ['input_tokens', 'output_tokens', 'reasoning_tokens', 'cache_read_tokens', 'cache_write_tokens'] as const;
const TOKEN_SUM = TOKEN_COLUMNS.join(' + ');

type Row = Record<string, unknown>;

const num = (value: unknown): number => {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
};
const int = (value: unknown) => Math.max(0, Math.round(num(value)));
const round4 = (value: number) => Number(value.toFixed(4));
const floorHour = (ts: number) => Math.floor(ts / HOUR_MS) * HOUR_MS;
const timestampMs = (raw: unknown): number | null => {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
  return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
};

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude', codex: 'Codex', openai: 'OpenAI', gemini: 'Gemini', deepseek: 'DeepSeek', glm: 'GLM',
  qwen: 'Qwen', kimi: 'Kimi', minimax: 'MiniMax', cursor: 'Cursor', copilot: 'GitHub Copilot',
  openrouter: 'OpenRouter', xai: 'xAI', mistral: 'Mistral', bedrock: 'AWS Bedrock', vertex: 'Vertex AI',
  opencode: 'OpenCode', magpie: 'Magpie', unknown: 'Other',
};

export const providerLabel = (id: string) =>
  PROVIDER_LABELS[id] ??
  (id.split(/[-_./]+/).filter(Boolean).map((part) => part[0]!.toUpperCase() + part.slice(1)).join(' ') || 'Other');

const projectLabel = (dir: string) => path.basename(dir.replace(/[\\/]+$/, '')) || 'Unknown Workspace';

const safeDecode = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const MODEL_FAMILIES: Array<[RegExp, string]> = [
  [/claude|sonnet|opus|haiku/, 'claude'], [/codex/, 'codex'], [/gpt-|^o[134](-|$)/, 'openai'], [/gemini/, 'gemini'],
  [/deepseek/, 'deepseek'], [/glm/, 'glm'], [/qwen/, 'qwen'], [/kimi|moonshot/, 'kimi'], [/minimax/, 'minimax'],
  [/grok/, 'xai'], [/mistral|codestral/, 'mistral'],
];

const PROVIDER_FAMILIES: Array<[RegExp, string]> = [
  [/^anthropic$|claude/, 'claude'], [/^(openai-)?codex$/, 'codex'], [/^google(-vertex)?$|gemini/, 'gemini'],
  [/copilot/, 'copilot'], [/^cursor(-|$)/, 'cursor'], [/^deepseek(-|$)/, 'deepseek'], [/^(zhipu(ai)?|z\.ai|zai)$|glm/, 'glm'],
  [/^(qwen|dashscope|alibaba)$/, 'qwen'], [/moonshot|kimi/, 'kimi'], [/^minimax(-|$)/, 'minimax'],
  [/^openrouter$/, 'openrouter'], [/^xai$|grok/, 'xai'], [/^mistral$/, 'mistral'], [/bedrock/, 'bedrock'], [/vertex/, 'vertex'],
];

const matchFamily = (table: Array<[RegExp, string]>, value: string) => table.find(([re]) => re.test(value))?.[1] ?? null;

export function normalizeProviderId(rawProvider: string, rawModel = ''): string {
  const decoded = safeDecode(rawProvider).trim().toLowerCase();
  const inferred = matchFamily(MODEL_FAMILIES, rawModel.toLowerCase());
  if (!decoded) return inferred ?? 'unknown';
  if (decoded.startsWith('magpie')) {
    const tail = decoded.split('/').filter(Boolean).pop() ?? '';
    const fromTail = ['group', 'default', 'remote', 'magpie', 'relay', 'proxy'].includes(tail) || tail.startsWith('magpie')
      ? null
      : tail === 'cc' ? 'claude' : matchFamily(PROVIDER_FAMILIES, tail) ?? (tail.includes('openai') ? 'openai' : null);
    return fromTail ?? inferred ?? 'magpie';
  }
  if (decoded === 'openai' || decoded.startsWith('openai-')) {
    return decoded === 'openai-codex' || inferred === 'codex' ? 'codex' : 'openai';
  }
  const family = matchFamily(PROVIDER_FAMILIES, decoded);
  if (family) return family;
  if (decoded === 'opencode') return inferred ?? 'opencode';
  const last = decoded.split('/').filter(Boolean).pop() ?? decoded;
  return last.replace(/[^a-z0-9._-]/g, '') || inferred || 'unknown';
}

export function normalizeModelId(raw: string): string {
  const value = safeDecode(raw)
    .trim()
    .replace(/^(?:group\/cc-|group\/|codex\/|cursor\/|agy-cli\/|anthropic\/|openai\/|google\/|deepseek\/|openrouter\/|magpie\/)+/i, '')
    .replace(/^auto-/i, '')
    .replace(/\[[^\]]+\]/g, '')
    .replace(/@[0-9a-z._-]+$/i, '')
    .replace(/[-_]20\d{6}$/, '')
    .replace(/(claude-(?:opus|sonnet|haiku)-)(\d+)-(\d+)(?=$|-)/i, '$1$2.$3')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  return value || 'unknown';
}

export function resolveOpenCodeDbSources(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  const dirs = [
    env.OPENCODE_DATA_DIR?.trim(),
    env.XDG_DATA_HOME?.trim() ? path.join(env.XDG_DATA_HOME.trim(), 'opencode') : '',
    path.join(home, '.local', 'share', 'opencode'),
    process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'opencode') : '',
    process.platform === 'win32' && env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'opencode') : '',
  ].filter((dir): dir is string => Boolean(dir));
  const resolved = new Set<string>();
  for (const dir of dirs) {
    for (const name of ['opencode.db', 'opencode-v2.db']) {
      try {
        const candidate = path.join(dir, name);
        const stat = fs.statSync(candidate);
        if (stat.isFile() && stat.size > 0) resolved.add(fs.realpathSync(candidate));
      } catch {
        continue;
      }
    }
  }
  return [...resolved];
}

export type OpenCodeSchemaKind = 'v1' | 'v2';

export function detectOpenCodeKinds(db: SqliteDb): OpenCodeSchemaKind[] {
  const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>().map((r) => r.name));
  const kinds: OpenCodeSchemaKind[] = [];
  if (names.has('session_message') && names.has('session_v2')) kinds.push('v2');
  if (names.has('message') && names.has('session')) kinds.push('v1');
  return kinds;
}

export interface OpenCodeLegacyTurn {
  id: string;
  rawId: string;
  sessionId: string;
  created: number;
  provider: string;
  model: string;
  project: string;
  agent: string;
  cost: number;
  tokens: [number, number, number, number, number];
  errors: number;
}

export function* readOpenCodeTurns(db: SqliteDb, kind: OpenCodeSchemaKind, start: number, end: number, now: number): Generator<OpenCodeLegacyTurn> {
  const messages = kind === 'v2' ? 'session_message' : 'message';
  const sessions = kind === 'v2' ? 'session_v2' : 'session';
  const typed = kind === 'v2' && db.prepare('PRAGMA table_info(session_message)').all<{ name: string }>().some((c) => c.name === 'type');
  const filter = typed
    ? "m.type = 'assistant'"
    : kind === 'v2' ? `m.data LIKE '%"type":"assistant"%'` : `m.data LIKE '%"role":"assistant"%'`;
  const rows = db
    .prepare(
      `SELECT m.id, m.session_id, m.time_created, m.data, s.directory FROM ${messages} m
       LEFT JOIN ${sessions} s ON s.id = m.session_id
       WHERE m.time_created >= ? AND m.time_created < ? AND ${filter} ORDER BY m.time_created ASC`,
    )
    .iterate<Row>(start, end);

  for (const row of rows) {
    let data: Record<string, any>;
    try {
      data = JSON.parse(String(row.data));
    } catch {
      continue;
    }
    if (!data || typeof data !== 'object') continue;
    if (kind === 'v2' && data.type && data.type !== 'assistant') continue;
    if (kind === 'v1' && data.role && data.role !== 'assistant') continue;
    const created = timestampMs(row.time_created) ?? timestampMs(data.time?.created);
    if (!created) continue;
    // Unsettled streaming turns are ingested once they complete.
    if (timestampMs(data.time?.completed) === null && created >= now - IN_FLIGHT_SETTLE_MS) continue;
    const rawModel = String((kind === 'v2' ? data.model?.id || data.modelID : data.modelID || data.model?.id) || '');
    const rawProvider = String(
      (kind === 'v2' ? data.model?.providerID || data.providerID : data.providerID || data.model?.providerID) || '',
    );
    const rawId = String(row.id);
    yield {
      id: `${kind}:${rawId}`,
      rawId,
      sessionId: String(row.session_id || ''),
      created,
      provider: normalizeProviderId(rawProvider, rawModel),
      model: normalizeModelId(rawModel),
      project: typeof row.directory === 'string' ? row.directory.trim() : '',
      agent: typeof data.agent === 'string' && data.agent.trim() ? data.agent.trim() : 'default',
      cost: Math.max(0, num(data.cost)),
      tokens: [int(data.tokens?.input), int(data.tokens?.output), int(data.tokens?.reasoning), int(data.tokens?.cache?.read), int(data.tokens?.cache?.write)],
      errors: data.error || data.finish === 'error' ? 1 : 0,
    };
  }
}

type SchemaKind = OpenCodeSchemaKind;
const detectKinds = detectOpenCodeKinds;
const readTurns = readOpenCodeTurns;

export interface AnalyticsOptions {
  range?: string;
  groupBy?: string;
  provider?: string;
  model?: string;
  project?: string;
  refresh?: boolean;
  tzOffsetMinutes?: number;
}

interface Filter {
  startTs?: number;
  endTs?: number;
  provider?: string;
  model?: string;
  project?: string;
}

function whereClause(filter: Filter) {
  const entries: Array<[string, unknown]> = [
    ['hour_ts >= ?', filter.startTs], ['hour_ts < ?', filter.endTs], ['provider_id = ?', filter.provider],
    ['model_id = ?', filter.model], ['project_dir = ?', filter.project],
  ];
  const used = entries.filter(([, value]) => value !== undefined && value !== '');
  return { where: used.length ? `WHERE ${used.map(([sql]) => sql).join(' AND ')}` : '', params: used.map(([, value]) => value) };
}

export interface ManagedMessageProbe {
  sourcePath: string;
  msgId: string;
  sessionId: string;
  providerRequestId?: string;
}

export interface UsageAnalyticsProvider {
  readonly ledgerId?: string;
  getAnalytics(input?: AnalyticsOptions): Promise<{
    summary: {
      costUsd: number;
      totalTokens: number;
      inputTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      cacheHitRate: number;
      sessions: number;
      turns: number;
      errors: number;
      avgTokensPerTurn: number;
      avgCostPerSession: number;
      activeDays: number;
      currentStreakDays: number;
      longestStreakDays: number;
    };
    previousPeriod: {
      hourly?: Array<{ sessions: number; costUsd: number; totalTokens: number; turns: number }>;
      costUsd: number;
      totalTokens: number;
      sessions: number;
      turns: number;
      costDeltaPct: number | null;
      tokensDeltaPct: number | null;
      sessionsDeltaPct: number | null;
      turnsDeltaPct: number | null;
    } | null;
    series: Array<{ key: string; label: string }>;
    buckets: Array<{
      ts: number;
      label: string;
      totalCostUsd: number;
      totalTokens: number;
      inputTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      sessions: number;
      turns: number;
      breakdown: Record<string, { costUsd: number; tokens: number; turns: number; sessions: number }>;
    }>;
    providers: Array<{
      id: string;
      label: string;
      costUsd: number;
      totalTokens: number;
      inputTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      sessions: number;
      turns: number;
      share: number;
    }>;
    models: Array<{
      id: string;
      label: string;
      providerId: string;
      providerLabel: string;
      costUsd: number;
      totalTokens: number;
      inputTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      sessions: number;
      turns: number;
      share: number;
    }>;
    projects: Array<{
      dir: string;
      label: string;
      costUsd: number;
      totalTokens: number;
      sessions: number;
      turns: number;
      share: number;
    }>;
    heatmap: Array<{
      date: string;
      ts: number;
      costUsd: number;
      totalTokens: number;
      turns: number;
      sessions: number;
      level: number;
    }>;
    availableFilters: {
      providers: Array<{ id: string; label: string }>;
      models: Array<{ id: string; label: string; providerId: string; providerLabel: string }>;
      projects: Array<{ dir: string; label: string }>;
    };
    meta: {
      range: string;
      groupBy: string;
      bucketGranularity: string;
      startTs: number;
      endTs: number;
      sourcesCount: number;
      lastSyncedAt: number | null;
      backfilling: boolean;
      backfillEarliestTs: number | null;
      emptyReason: string | null;
      generatedAt: number;
      [key: string]: unknown;
    };
  }>;
  isManagedMessage?: (msg: { msgId?: string; sessionId?: string; providerRequestId?: string }) => boolean;
  isLegacyMigrationComplete?: (dbPaths?: readonly string[]) => boolean;
}

export interface AnalyticsReadOptions {
  /** 仅本机授权 owner 设为 true；非 owner / 旧配对必须传 false，强制只返回本机统计、不泄露账户跨机统计 */
  allowSwarm?: boolean;
}

export interface UsageAnalyticsStoreOptions {
  cacheDbPath: string;
  resolveSources?: () => string[];
  now?: () => number;
  swarmUsage?: UsageAnalyticsProvider | null;
  isManagedMessage?: (msg: ManagedMessageProbe) => boolean;
}

export async function createUsageAnalyticsStore(options: UsageAnalyticsStoreOptions) {
  const now = options.now ?? Date.now;
  const resolveSources = options.resolveSources ?? (() => resolveOpenCodeDbSources());
  let activeSwarmUsage: UsageAnalyticsProvider | null = options.swarmUsage ?? null;
  const isManagedMessage = (probe: ManagedMessageProbe, includeSwarm: boolean): boolean =>
    Boolean(options.isManagedMessage?.(probe) || (includeSwarm && activeSwarmUsage?.isManagedMessage?.(probe)));
  const db = await openSqliteDb(options.cacheDbPath);
  db.exec(SCHEMA);
  let lastSyncAt = 0;
  let sourceCount = 0;
  let closed = false;

  const state = (source: string) => db.prepare('SELECT * FROM source_state WHERE source_path = ?').get<Row>(source);
  const saveState = (source: string, kind: string, last: number, earliest: number, done: number) => {
    db.prepare(
      `INSERT INTO source_state (source_path, schema_kind, last_synced_ts, earliest_synced_ts, backfill_done, updated_at)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(source_path) DO UPDATE SET schema_kind = excluded.schema_kind,
       last_synced_ts = excluded.last_synced_ts, earliest_synced_ts = excluded.earliest_synced_ts,
       backfill_done = excluded.backfill_done, updated_at = excluded.updated_at`,
    ).run(source, kind, last, earliest, done, now());
  };

  function ingest(source: string, src: SqliteDb, kinds: SchemaKind[], start: number, end: number, dedupe: boolean, includeSwarmManaged = false) {
    let maxCreated = 0;
    const current = now();
    db.transaction(() => {
      const remember = db.prepare('INSERT OR IGNORE INTO ingested_tail (source_path, msg_id, time_created) VALUES (?, ?, ?)');
      const hourly = db.prepare(
        `INSERT INTO usage_hourly (hour_ts, provider_id, model_id, project_dir, agent, cost_usd, ${TOKEN_COLUMNS.join(', ')}, turns, errors)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(hour_ts, provider_id, model_id, project_dir, agent) DO UPDATE SET cost_usd = cost_usd + excluded.cost_usd,
         ${TOKEN_COLUMNS.map((c) => `${c} = ${c} + excluded.${c}`).join(', ')}, turns = turns + 1, errors = errors + excluded.errors`,
      );
      const session = db.prepare('INSERT OR IGNORE INTO usage_session_hour VALUES (?, ?, ?, ?, ?, ?)');
      for (const kind of kinds) {
        for (const turn of readTurns(src, kind, start, end, current)) {
          if (isManagedMessage({ sourcePath: source, msgId: turn.rawId, sessionId: turn.sessionId }, includeSwarmManaged)) continue;
          if (dedupe && remember.run(source, turn.id, turn.created).changes === 0) continue;
          const hour = floorHour(turn.created);
          hourly.run(hour, turn.provider, turn.model, turn.project, turn.agent, turn.cost, ...turn.tokens, turn.errors);
          if (turn.sessionId) session.run(hour, turn.sessionId, turn.provider, turn.model, turn.project, turn.agent);
          maxCreated = Math.max(maxCreated, turn.created);
        }
      }
    });
    return maxCreated;
  }

  async function withSource<T>(source: string, work: (src: SqliteDb, kinds: SchemaKind[]) => T): Promise<T> {
    const src = await openSqliteDb(source, { readonly: true, busyTimeoutMs: 2000, foreignKeys: false });
    try {
      return work(src, detectKinds(src));
    } finally {
      src.close();
    }
  }

  const earliestBySource = new Map<string, number>();
  const earliest = (source: string, src: SqliteDb, kinds: SchemaKind[]) => {
    const cached = earliestBySource.get(source);
    if (cached !== undefined) return cached;
    const computed = Math.min(
      ...kinds.map((kind) => {
        const table = kind === 'v2' ? 'session_message' : 'message';
        return timestampMs(src.prepare(`SELECT MIN(time_created) AS ts FROM ${table}`).get<{ ts: number }>()?.ts) ?? Infinity;
      }),
    );
    earliestBySource.set(source, computed);
    return computed;
  };

  async function syncNow(force = false) {
    if (closed || (!force && lastSyncAt && now() - lastSyncAt < SYNC_COOLDOWN_MS)) return;
    lastSyncAt = now();
    const sources = resolveSources();
    sourceCount = sources.length;
    for (const source of sources) {
      try {
        await withSource(source, (src, kinds) => {
          if (!kinds.length) return;
          const current = now();
          const existing = state(source);
          const windowStart = existing ? num(existing.earliest_synced_ts) : Math.max(0, current - INITIAL_SYNC_DAYS * DAY_MS);
          const previousLast = existing ? num(existing.last_synced_ts) : 0;
          const scanStart = existing ? Math.max(windowStart, previousLast - OVERLAP_MS) : windowStart;
          const maxCreated = ingest(source, src, kinds, scanStart, current + 60_000, true);
          const last = Math.max(previousLast, maxCreated) || current;
          const done = existing ? num(existing.backfill_done) : earliest(source, src, kinds) >= windowStart ? 1 : 0;
          saveState(source, kinds.join('+'), last, windowStart, done);
          db.prepare('DELETE FROM ingested_tail WHERE source_path = ? AND time_created < ?').run(source, last - TAIL_RETENTION_MS);
        });
      } catch {
        // One unreadable source never blocks the others; its cached rows stay.
        continue;
      }
    }
  }

  async function runBackfillChunk(): Promise<boolean> {
    if (closed) return false;
    const floor = Math.max(0, now() - BACKFILL_MAX_DAYS * DAY_MS);
    let more = false;
    for (const row of db.prepare('SELECT * FROM source_state WHERE backfill_done = 0').all<Row>()) {
      const source = String(row.source_path);
      const end = num(row.earliest_synced_ts);
      const start = Math.max(floor, end - BACKFILL_CHUNK_DAYS * DAY_MS);
      const finish = (earliestTs: number, done: number) =>
        saveState(source, String(row.schema_kind), num(row.last_synced_ts), earliestTs, done);
      if (end <= floor) {
        finish(end, 1);
        continue;
      }
      try {
        await withSource(source, (src, kinds) => {
          // Backfill windows strictly precede earliest_synced_ts, so they never overlap ingested ranges.
          ingest(source, src, kinds, start, end, false);
          const done = start <= floor || start <= earliest(source, src, kinds) || !kinds.length ? 1 : 0;
          finish(start, done);
          if (!done) more = true;
        });
      } catch {
        finish(end, 1);
      }
    }
    return more;
  }

  function summary(filter: Filter) {
    const { where, params } = whereClause(filter);
    const agg = db
      .prepare(
        `SELECT SUM(cost_usd) AS cost_usd, ${TOKEN_COLUMNS.map((c) => `SUM(${c}) AS ${c}`).join(', ')},
         SUM(turns) AS turns, SUM(errors) AS errors FROM usage_hourly ${where}`,
      )
      .get<Row>(...params)!;
    const sessions = int(
      db.prepare(`SELECT COUNT(DISTINCT session_id) AS c FROM usage_session_hour ${where}`).get<Row>(...params)?.c,
    );
    const [inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens] = TOKEN_COLUMNS.map((c) => int(agg[c])) as [number, number, number, number, number];
    const totalTokens = inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens;
    const costUsd = round4(num(agg.cost_usd));
    const turns = int(agg.turns);
    return {
      costUsd, totalTokens, inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens,
      cacheHitRate: inputTokens + cacheReadTokens > 0 ? round4(cacheReadTokens / (inputTokens + cacheReadTokens)) : 0,
      sessions, turns, errors: int(agg.errors),
      avgTokensPerTurn: turns ? Math.round(totalTokens / turns) : 0,
      avgCostPerSession: sessions ? round4(costUsd / sessions) : 0,
    };
  }

  const dayStart = (ts: number, tz: number) => {
    const shifted = new Date(ts - tz * 60_000);
    return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) + tz * 60_000;
  };

  function buckets(filter: Required<Pick<Filter, 'startTs' | 'endTs'>> & Filter, granularity: string, groupBy: string, tz: number) {
    const { where, params } = whereClause(filter);
    const rows = db.prepare(`SELECT *, (${TOKEN_SUM}) AS tokens FROM usage_hourly ${where} ORDER BY hour_ts`).iterate<Row>(...params);
    const sessionRows = db.prepare(`SELECT * FROM usage_session_hour ${where}`).iterate<Row>(...params);
    const keyOf = (ts: number) => {
      if (granularity === 'hour') return floorHour(ts);
      const day = dayStart(ts, tz);
      if (granularity !== 'week') return day;
      return day - ((new Date(day - tz * 60_000).getUTCDay() + 6) % 7) * DAY_MS;
    };
    const label = (ts: number) => {
      const d = new Date(ts - tz * 60_000);
      return granularity === 'hour' ? `${String(d.getUTCHours()).padStart(2, '0')}:00` : `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
    };
    const groupOf = (row: Row) =>
      groupBy === 'total' ? 'total'
        : groupBy === 'model' ? String(row.model_id)
          : groupBy === 'project' ? String(row.project_dir) || '__unknown__' : String(row.provider_id);

    type Part = { costUsd: number; tokens: number; turns: number; sessions: Set<string> };
    const map = new Map<number, { sums: number[]; cost: number; turns: number; sessions: Set<string>; parts: Map<string, Part> }>();
    const bucketAt = (ts: number) => {
      let bucket = map.get(ts);
      if (!bucket) map.set(ts, (bucket = { sums: [0, 0, 0, 0, 0], cost: 0, turns: 0, sessions: new Set(), parts: new Map() }));
      return bucket;
    };
    const step = granularity === 'hour' ? HOUR_MS : granularity === 'week' ? 7 * DAY_MS : DAY_MS;
    for (let ts = keyOf(filter.startTs); ts <= keyOf(Math.max(filter.startTs, filter.endTs - 1)); ts += step) bucketAt(ts);

    const totals = new Map<string, number>();
    for (const row of rows) {
      const bucket = bucketAt(keyOf(num(row.hour_ts)));
      TOKEN_COLUMNS.forEach((c, i) => (bucket.sums[i]! += num(row[c])));
      bucket.cost += num(row.cost_usd);
      bucket.turns += num(row.turns);
      const key = groupOf(row);
      const part = bucket.parts.get(key) ?? { costUsd: 0, tokens: 0, turns: 0, sessions: new Set<string>() };
      part.costUsd += num(row.cost_usd);
      part.tokens += num(row.tokens);
      part.turns += num(row.turns);
      bucket.parts.set(key, part);
      totals.set(key, (totals.get(key) ?? 0) + (num(row.cost_usd) > 0 ? num(row.cost_usd) : num(row.tokens) * 1e-9));
    }
    for (const row of sessionRows) {
      const bucket = map.get(keyOf(num(row.hour_ts)));
      bucket?.sessions.add(String(row.session_id));
      bucket?.parts.get(groupOf(row))?.sessions.add(String(row.session_id));
    }

    const sorted = [...totals].sort((a, b) => b[1] - a[1]).map(([key]) => key);
    const top = new Set(groupBy === 'total' ? ['total'] : sorted.slice(0, 5));
    const hasOther = groupBy !== 'total' && sorted.length > 5;
    const series = [...top, ...(hasOther ? ['__other__'] : [])].map((key) => ({
      key,
      label: key === 'total' ? 'Total' : key === '__other__' ? 'Other'
        : groupBy === 'provider' ? providerLabel(key)
          : groupBy === 'project' ? (key === '__unknown__' ? 'Unknown Workspace' : projectLabel(key)) : key,
    }));
    return {
      series,
      buckets: [...map].sort((a, b) => a[0] - b[0]).map(([ts, bucket]) => {
        const breakdown: Record<string, { costUsd: number; tokens: number; turns: number; sessions: number }> = {};
        for (const [key, part] of bucket.parts) {
          const target = top.has(key) ? key : '__other__';
          const acc = (breakdown[target] ??= { costUsd: 0, tokens: 0, turns: 0, sessions: 0 });
          acc.costUsd = round4(acc.costUsd + part.costUsd);
          acc.tokens += part.tokens;
          acc.turns += part.turns;
          acc.sessions += part.sessions.size;
        }
        const [inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens] = bucket.sums;
        return {
          ts, label: label(ts), totalCostUsd: round4(bucket.cost), totalTokens: bucket.sums.reduce((a, b) => a + b, 0),
          inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens,
          sessions: bucket.sessions.size, turns: bucket.turns, breakdown,
        };
      }),
    };
  }

  function leaderboard(columns: string[], filter: Filter, totals: { costUsd: number; totalTokens: number }, limit: number) {
    const { where, params } = whereClause(filter);
    const group = columns.join(', ');
    const key = (row: Row) => columns.map((c) => String(row[c])).join('\u0000');
    const sessions = new Map(
      db.prepare(`SELECT ${group}, COUNT(DISTINCT session_id) AS c FROM usage_session_hour ${where} GROUP BY ${group}`)
        .all<Row>(...params).map((row) => [key(row), int(row.c)]),
    );
    return db
      .prepare(
        `SELECT ${group}, SUM(cost_usd) AS cost_usd, ${TOKEN_COLUMNS.map((c) => `SUM(${c}) AS ${c}`).join(', ')},
         SUM(turns) AS turns FROM usage_hourly ${where} GROUP BY ${group}
         ORDER BY cost_usd DESC, SUM(${TOKEN_SUM}) DESC LIMIT ${limit}`,
      )
      .all<Row>(...params)
      .map((row) => {
        const [inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens] = TOKEN_COLUMNS.map((c) => int(row[c])) as [number, number, number, number, number];
        const totalTokens = inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens;
        const costUsd = round4(num(row.cost_usd));
        return {
          row,
          stats: {
            costUsd, totalTokens, inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens,
            sessions: sessions.get(key(row)) ?? 0, turns: int(row.turns),
            share: totals.costUsd > 0 ? round4(costUsd / totals.costUsd) : totals.totalTokens > 0 ? round4(totalTokens / totals.totalTokens) : 0,
          },
        };
      });
  }

  function heatmap(filter: Filter, tz: number, previousStart?: number) {
    const today = dayStart(now(), tz);
    const start = today - (HEATMAP_DAYS - 1) * DAY_MS;
    const { where, params } = whereClause({ ...filter, startTs: start, endTs: today + DAY_MS });
    const hourly = previousStart === undefined ? undefined : Array.from({ length: 24 }, () => ({ costUsd: 0, totalTokens: 0, turns: 0, ids: new Set<string>() }));
    const priorHour = (ts: number) => previousStart === undefined || ts < previousStart || ts >= previousStart + DAY_MS ? undefined : hourly?.[Math.floor((ts - previousStart) / HOUR_MS)];
    const dayKey = (ts: number) => new Date(ts - tz * 60_000).toISOString().slice(0, 10);
    const cells = new Map(
      Array.from({ length: HEATMAP_DAYS }, (_, i) => {
        const ts = start + i * DAY_MS;
        return [dayKey(ts), { date: dayKey(ts), ts, costUsd: 0, totalTokens: 0, turns: 0, ids: new Set<string>() }] as [string, { date: string; ts: number; costUsd: number; totalTokens: number; turns: number; ids: Set<string> }];
      }),
    );
    for (const row of db.prepare(`SELECT hour_ts, cost_usd, turns, (${TOKEN_SUM}) AS tokens FROM usage_hourly ${where}`).iterate<Row>(...params)) {
      const cell = cells.get(dayKey(num(row.hour_ts)));
      if (!cell) continue;
      cell.costUsd += num(row.cost_usd);
      cell.totalTokens += int(row.tokens);
      cell.turns += int(row.turns);
      const prior = priorHour(num(row.hour_ts));
      if (prior) { prior.costUsd += num(row.cost_usd); prior.totalTokens += int(row.tokens); prior.turns += int(row.turns); }
    }
    for (const row of db.prepare(`SELECT hour_ts, session_id FROM usage_session_hour ${where}`).iterate<Row>(...params)) {
      cells.get(dayKey(num(row.hour_ts)))?.ids.add(String(row.session_id));
      priorHour(num(row.hour_ts))?.ids.add(String(row.session_id));
    }
    const sorted = [...cells.values()].map((c) => c.totalTokens).filter((v) => v > 0).sort((a, b) => a - b);
    const quantile = (q: number) => sorted[Math.floor(sorted.length * q)] ?? 0;
    let activeDays = 0;
    let longestStreakDays = 0;
    let streak = 0;
    const list = [...cells.values()].map(({ ids, ...cell }) => {
      let level = 0;
      if (cell.totalTokens > 0 || cell.turns > 0) {
        activeDays += 1;
        longestStreakDays = Math.max(longestStreakDays, ++streak);
        level = cell.totalTokens <= quantile(0.25) ? 1 : cell.totalTokens <= quantile(0.5) ? 2 : cell.totalTokens <= quantile(0.78) ? 3 : 4;
      } else {
        streak = 0;
      }
      return { ...cell, costUsd: round4(cell.costUsd), sessions: ids.size, level };
    });
    let currentStreakDays = 0;
    let index = list.length - 1;
    if (list[index]?.level === 0) index -= 1;
    while (index >= 0 && list[index]!.level > 0) {
      currentStreakDays += 1;
      index -= 1;
    }
    return { heatmap: list, activeDays, currentStreakDays, longestStreakDays,
      hourly: hourly?.map(({ ids, costUsd, totalTokens, turns }) => ({ sessions: ids.size, costUsd: round4(costUsd), totalTokens, turns })),
    };
  }

  async function getLocalAnalytics(input: AnalyticsOptions = {}) {
    await syncNow(Boolean(input.refresh));
    const current = now();
    const range = ['today', '24h', '7d', '30d', '90d', 'all'].includes(input.range ?? '') ? input.range! : '7d';
    const groupBy = ['total', 'provider', 'model', 'project'].includes(input.groupBy ?? '') ? input.groupBy! : 'provider';
    const dimensions = { provider: input.provider, model: input.model, project: input.project };
    const tz = Number.isFinite(input.tzOffsetMinutes)
      ? clamp(Math.round(input.tzOffsetMinutes!), -840, 840)
      : new Date(current).getTimezoneOffset();
    const endTs = floorHour(current) + HOUR_MS;
    const days = { '7d': 7, '30d': 30, '90d': 90 }[range];
    let startTs: number;
    let duration: number | null = null;
    let granularity = 'day';
    if (range === '24h') {
      duration = DAY_MS;
      startTs = endTs - DAY_MS;
      granularity = 'hour';
    } else if (range === 'today') {
      duration = DAY_MS;
      startTs = dayStart(current, tz);
      granularity = 'hour';
    } else if (days) {
      duration = days * DAY_MS;
      startTs = dayStart(current, tz) - (days - 1) * DAY_MS;
    } else {
      const min = num(db.prepare('SELECT MIN(hour_ts) AS ts FROM usage_hourly').get<Row>()?.ts);
      startTs = min ? dayStart(min, tz) : dayStart(current, tz) - 29 * DAY_MS;
      granularity = endTs - startTs > 95 * DAY_MS ? 'week' : 'day';
    }
    const filter = { ...dimensions, startTs, endTs };
    const totals = summary(filter);
    let previousPeriod: {
      costUsd: number;
      totalTokens: number;
      sessions: number;
      turns: number;
      costDeltaPct: number | null;
      tokensDeltaPct: number | null;
      sessionsDeltaPct: number | null;
      turnsDeltaPct: number | null;
      hourly?: Array<{ sessions: number; costUsd: number; totalTokens: number; turns: number }>;
    } | null = null;
    if (duration !== null) {
      const prev = summary({ ...dimensions, startTs: startTs - duration, endTs: startTs });
      const delta = (a: number, b: number) => (b > 0 ? Number((((a - b) / b) * 100).toFixed(1)) : a > 0 ? null : 0);
      previousPeriod = {
        costUsd: prev.costUsd, totalTokens: prev.totalTokens, sessions: prev.sessions, turns: prev.turns,
        costDeltaPct: delta(totals.costUsd, prev.costUsd), tokensDeltaPct: delta(totals.totalTokens, prev.totalTokens),
        sessionsDeltaPct: delta(totals.sessions, prev.sessions), turnsDeltaPct: delta(totals.turns, prev.turns),
      };
    }
    const providers = leaderboard(['provider_id'], filter, totals, 100).map(({ row, stats }) => ({
      id: String(row.provider_id), label: providerLabel(String(row.provider_id)), ...stats,
    }));
    const models = leaderboard(['provider_id', 'model_id'], filter, totals, dimensions.provider ? -1 : 25).map(({ row, stats }) => ({
      id: String(row.model_id), label: String(row.model_id), providerId: String(row.provider_id),
      providerLabel: providerLabel(String(row.provider_id)), ...stats,
    }));
    const projects = leaderboard(['project_dir'], filter, totals, 25).map(({ row, stats }) => ({
      dir: String(row.project_dir), label: projectLabel(String(row.project_dir)), costUsd: stats.costUsd,
      totalTokens: stats.totalTokens, sessions: stats.sessions, turns: stats.turns, share: stats.share,
    }));
    const unfiltered = { startTs, endTs };
    const available = {
      providers: leaderboard(['provider_id'], unfiltered, totals, 100).map(({ row }) => ({
        id: String(row.provider_id), label: providerLabel(String(row.provider_id)),
      })),
      models: leaderboard(['model_id', 'provider_id'], unfiltered, totals, 40).map(({ row }) => ({
        id: String(row.model_id), label: String(row.model_id), providerId: String(row.provider_id),
        providerLabel: providerLabel(String(row.provider_id)),
      })),
      projects: leaderboard(['project_dir'], unfiltered, totals, 40)
        .filter(({ row }) => Boolean(row.project_dir))
        .map(({ row }) => ({ dir: String(row.project_dir), label: projectLabel(String(row.project_dir)) })),
    };
    const { heatmap: cells, hourly, ...streaks } = heatmap(dimensions, tz, granularity === 'hour' ? startTs - DAY_MS : undefined);
    const states = db.prepare('SELECT * FROM source_state').all<Row>();
    const earliestSynced = states.map((s) => num(s.earliest_synced_ts)).filter((v) => v > 0);
    return {
      summary: { ...totals, ...streaks },
      previousPeriod: hourly && previousPeriod ? { ...previousPeriod, hourly } : previousPeriod,
      ...buckets(filter, granularity, groupBy, tz),
      providers,
      models,
      projects,
      heatmap: cells,
      availableFilters: available,
      meta: {
        range, groupBy, bucketGranularity: granularity, startTs, endTs, sourcesCount: sourceCount,
        lastSyncedAt: Math.max(0, ...states.map((s) => num(s.updated_at))) || null,
        backfilling: states.some((s) => !num(s.backfill_done)),
        backfillEarliestTs: earliestSynced.length ? Math.min(...earliestSynced) : null,
        emptyReason: totals.turns ? null
          : !sourceCount && !states.length ? 'no_opencode_db'
            : input.provider || input.model || input.project ? 'filtered_empty' : 'no_usage_in_range',
        generatedAt: current,
      } as Record<string, unknown> & {
        range: string;
        groupBy: string;
        bucketGranularity: string;
        startTs: number;
        endTs: number;
        sourcesCount: number;
        lastSyncedAt: number | null;
        backfilling: boolean;
        backfillEarliestTs: number | null;
        emptyReason: string | null;
        generatedAt: number;
      },
    };
  }

  async function getAnalytics(input: AnalyticsOptions = {}, readOptions: AnalyticsReadOptions = {}) {
    const provider = readOptions.allowSwarm === false ? null : activeSwarmUsage;
    if (!provider) {
      return getLocalAnalytics(input);
    }
    const sources = resolveSources();
    const migrationComplete =
      sources.length === 0 || (provider.isLegacyMigrationComplete ? provider.isLegacyMigrationComplete(sources) : true);
    if (!migrationComplete) {
      const localData = await getLocalAnalytics(input);
      const hasLocalHistory =
        localData.summary.turns > 0 || localData.heatmap.some((cell) => cell.totalTokens > 0 || cell.turns > 0);
      if (hasLocalHistory) {
        return {
          ...localData,
          meta: {
            ...localData.meta,
            legacyMigrationPending: true,
          },
        };
      }
    }
    const swarmData = await provider.getAnalytics(input);
    const swarmCheckpoint = (swarmData.meta?.swarm as { checkpoint?: { complete?: boolean } } | undefined)?.checkpoint;
    if (swarmData.summary.turns === 0 && swarmCheckpoint?.complete === false && sources.length > 0) {
      const localData = await getLocalAnalytics(input);
      const hasLocalHistory =
        localData.summary.turns > 0 || localData.heatmap.some((cell) => cell.totalTokens > 0 || cell.turns > 0);
      if (hasLocalHistory) {
        return {
          ...localData,
          meta: {
            ...localData.meta,
            legacyMigrationPending: true,
          },
        };
      }
    }
    return swarmData;
  }

  return {
    syncNow,
    runBackfillChunk,
    getAnalytics,
    setSwarmUsage(provider: UsageAnalyticsProvider | null) {
      activeSwarmUsage = provider;
    },
    close() {
      closed = true;
      db.close();
    },
  };
}

export type UsageAnalyticsStore = Awaited<ReturnType<typeof createUsageAnalyticsStore>>;
