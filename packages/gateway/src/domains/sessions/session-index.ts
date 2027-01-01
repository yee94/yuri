import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Context, Effect, Layer, Stream } from 'effect';
import { GatewayConfig } from '../../core/config.ts';
import { CanonicalEventBus } from '../../core/event-bus.ts';
import type { GatewayRouter } from '../../core/router.ts';
import { SqliteManager, type SqliteDb } from '../../core/sqlite.ts';
import type { CanonicalEvent } from '../../core/types.ts';
import {
  SessionUpstream, bodyRoute, isLocalUpstream, isNotFound, isPlainObject, json, noContent, route, sha256,
  type Json, type SessionUpstreamService,
} from './shared.ts';

const SCHEMA_VERSION = 6;
const MAX_ROOT_SESSIONS = 20;
const SCAN_PAGE_BUDGET = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SETTLE_AFTER_DAYS = 7;
const BACKGROUND_TITLE = /^\[(?:Scheduled|Assistant|yuri-llm)\]/;

const timestamp = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0);
const bounded = (value: unknown, max = 512): string | null =>
  typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : null;

/** Forks copy the source title and metadata, but are independent of its scheduled run. */
export const forkSourceID = (session: { fork?: unknown }): string | null =>
  isPlainObject(session.fork) ? bounded(session.fork.sessionID) : null;

/** Same visibility contract as the sidebar: subagent workers, hidden scheduled/trigger/script, assistant and LLM helpers stay out. */
export const isVisibleSession = (session: Json | null | undefined): boolean => {
  if (!session) return false;
  if (session.title === 'smartfetch-secondary') return false;
  if (typeof session.title === 'string' && BACKGROUND_TITLE.test(session.title)
    && !(session.title.startsWith('[Scheduled]') && forkSourceID(session))) return false;
  const yuri = session.metadata?.yuri;
  if (!isPlainObject(yuri)) return true;
  if (yuri.worker?.parentSessionID) return false;
  if (yuri.script?.visible === false) return false;
  if (yuri.smallModel?.purpose || yuri.llm?.purpose) return false;
  if (yuri.assistant?.assistantID && yuri.assigned?.from !== 'contact' && yuri.assistantTrigger?.visible !== true) return false;
  if (yuri.scheduledTask?.taskID && yuri.scheduledTask?.visible !== true && !forkSourceID(session)) return false;
  return true;
};

const lexicalDirectory = (value: unknown): string | null => {
  if (typeof value !== 'string' || !value.trim()) return null;
  return value.trim().replace(/\\/g, '/').replace(/\/+$/, '') || '/';
};

/** Bounded realpath cache. Only successful resolutions are cached so recreated paths recover. */
export const createDirectoryResolver = (isLocal: () => boolean, maxEntries = 512) => {
  const cache = new Map<string, string>();
  return (value: unknown): string | null => {
    const input = lexicalDirectory(value);
    if (!input || !isLocal() || !path.isAbsolute(input)) return input;
    const hit = cache.get(input);
    if (hit) return hit;
    try {
      const resolved = lexicalDirectory(fsSync.realpathSync.native(input)) ?? input;
      cache.set(input, resolved);
      if (cache.size > maxEntries) cache.delete(cache.keys().next().value!);
      return resolved;
    } catch {
      return input;
    }
  };
};

const normalizeModel = (model: unknown): Json | null => {
  if (!isPlainObject(model)) return null;
  const providerID = bounded(model.providerID);
  const id = bounded(model.id ?? model.modelID);
  if (!providerID || !id) return null;
  const variant = bounded(model.variant);
  return { providerID, id, ...(variant ? { variant } : {}) };
};

interface SummaryRow {
  session_id: string;
  directory: string;
  title: string;
  created_at: number;
  updated_at: number;
  activity_updated_at: number;
  archived_at: number;
  status: string | null;
  status_changed_at: number;
  parent_id: string | null;
  fork_session_id: string | null;
  has_children: number;
  assistant_id: string | null;
  assistant_name: string | null;
  model_json: string | null;
  worktree_json: string | null;
  workspace_id: string | null;
  project_id: string | null;
}

const COLUMNS: Array<keyof SummaryRow> = [
  'session_id', 'directory', 'title', 'created_at', 'updated_at', 'activity_updated_at', 'archived_at', 'status',
  'status_changed_at', 'parent_id', 'has_children', 'assistant_id', 'assistant_name', 'model_json', 'worktree_json',
  'workspace_id', 'project_id', 'fork_session_id',
];

export interface SessionIndexOptions {
  readonly db: SqliteDb;
  readonly upstream: SessionUpstreamService;
  readonly getSettleAfterDays?: () => number;
  readonly now?: () => number;
  /** Folds Host-owned metadata/archive onto upstream or indexed sessions. Throwing keeps the previous snapshot. */
  readonly projectSession?: (session: Json) => Promise<Json> | Json;
  /** Optional batch projection hook to avoid per-session async overhead during catalog reads. */
  readonly projectSessions?: (sessions: Json[]) => Promise<Json[]> | Json[];
  readonly publishTip?: (revision: number) => void;
  /** Optional coalesce window (ms) for high-frequency tip bursts; 0 publishes synchronously. */
  readonly publishTipCoalesceMs?: number;
  /** Sessions below this Host-owned root belong to assistants, including ones created without metadata. */
  readonly assistantWorkspaceRoot?: string;
}

const initializeSchema = (db: SqliteDb) => {
  db.exec('CREATE TABLE IF NOT EXISTS session_index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const version = db.prepare("SELECT value FROM session_index_meta WHERE key = 'schema_version'").get<{ value: string }>();
  if (version && Number(version.value) !== SCHEMA_VERSION) {
    // Acceleration index only: rebuild from OpenCode. Pins and settle state survive.
    db.exec('DROP TABLE IF EXISTS session_summary; DROP TABLE IF EXISTS session_child; DROP TABLE IF EXISTS runtime_directory');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS runtime_directory (
      runtime_key TEXT NOT NULL, directory TEXT NOT NULL, cursor INTEGER, has_more INTEGER NOT NULL DEFAULT 0,
      last_synced_at INTEGER NOT NULL DEFAULT 0, last_full_synced_at INTEGER NOT NULL DEFAULT 0,
      last_accessed_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (runtime_key, directory));
    CREATE TABLE IF NOT EXISTS session_summary (
      runtime_key TEXT NOT NULL, directory TEXT NOT NULL, session_id TEXT NOT NULL, title TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, activity_updated_at INTEGER NOT NULL,
      archived_at INTEGER NOT NULL DEFAULT 0, pinned_at INTEGER, status TEXT, status_changed_at INTEGER NOT NULL DEFAULT 0,
      parent_id TEXT, has_children INTEGER NOT NULL DEFAULT 0, assistant_id TEXT, assistant_name TEXT,
      PRIMARY KEY (runtime_key, directory, session_id),
      FOREIGN KEY (runtime_key, directory) REFERENCES runtime_directory(runtime_key, directory) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS session_child (
      runtime_key TEXT NOT NULL, directory TEXT NOT NULL, session_id TEXT NOT NULL, parent_id TEXT NOT NULL,
      PRIMARY KEY (runtime_key, directory, session_id));
    CREATE INDEX IF NOT EXISTS session_summary_runtime_activity
      ON session_summary(runtime_key, directory, activity_updated_at DESC, session_id DESC);
    CREATE TABLE IF NOT EXISTS session_pin (
      runtime_key TEXT NOT NULL, session_id TEXT NOT NULL, pinned_at INTEGER NOT NULL, PRIMARY KEY (runtime_key, session_id));
    CREATE TABLE IF NOT EXISTS session_settle (
      runtime_key TEXT NOT NULL, session_id TEXT NOT NULL, override TEXT NOT NULL CHECK (override IN ('settled', 'active')),
      settled_at INTEGER NOT NULL, PRIMARY KEY (runtime_key, session_id));
    CREATE TABLE IF NOT EXISTS session_settle_baseline (runtime_key TEXT PRIMARY KEY, baseline_at INTEGER NOT NULL);
  `);
  const addColumns = (table: string, definitions: Array<[string, string]>) => {
    const present = new Set(db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>().map((column) => column.name));
    for (const [name, type] of definitions) if (!present.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  };
  db.transaction(() => {
    addColumns('session_summary', [
      ['fork_session_id', 'TEXT'],
      ['pinned_at', 'INTEGER'], ['model_json', 'TEXT'], ['model_updated_at', 'INTEGER NOT NULL DEFAULT 0'],
      ['model_sequence', 'INTEGER'], ['worktree_json', 'TEXT'], ['workspace_id', 'TEXT'], ['project_id', 'TEXT'],
    ]);
    addColumns('runtime_directory', [['partial', 'INTEGER NOT NULL DEFAULT 0'], ['next_cursor', 'TEXT']]);
    db.prepare('INSERT OR REPLACE INTO session_index_meta(key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
  });
};

export const createSessionIndex = ({
  db, upstream, now = Date.now, getSettleAfterDays = () => DEFAULT_SETTLE_AFTER_DAYS,
  projectSession = (session) => session, projectSessions, publishTip, publishTipCoalesceMs = 0, assistantWorkspaceRoot,
}: SessionIndexOptions) => {
  const projectMany = projectSessions
    ? (sessions: Json[]) => Promise.resolve(projectSessions(sessions))
    : (sessions: Json[]) => Promise.all(sessions.map(projectSession));
  initializeSchema(db);
  const runtimeKey = () => sha256(upstream.apiBaseUrl()?.trim() || 'local-managed-opencode');
  const resolveDirectory = createDirectoryResolver(() => isLocalUpstream(upstream));
  const isAssistantWorkspace = (directory: string): boolean => {
    const root = resolveDirectory(assistantWorkspaceRoot);
    return Boolean(root) && directory.startsWith(`${root}/`);
  };
  let revision = 0;
  let lastPublishedRevision = 0;
  let tipTimer: ReturnType<typeof setTimeout> | undefined;
  let aliasesDirty = true;
  const pending = new Set<string>();
  const completed = new Set<string>();
  const failed = new Set<string>();
  let tail: Promise<void> = Promise.resolve();
  let batchSize = 0;
  let stopped = false;
  const movedSessions = new Map<string, { directory: string; at: number }>();
  const moveFenceKey = (key: string, sessionID: string) => `${key}\0${sessionID}`;
  const rememberMove = (key: string, sessionID: string, directory: string, at: number) => {
    const k = moveFenceKey(key, sessionID);
    const prev = movedSessions.get(k);
    if (prev && prev.at > at) return false;
    movedSessions.delete(k);
    movedSessions.set(k, { directory, at });
    if (movedSessions.size > 512) movedSessions.delete(movedSessions.keys().next().value!);
    return true;
  };
  const isBlockedByMove = (key: string, sessionID: string, directory: string, updatedAt: number): boolean => {
    const moved = movedSessions.get(moveFenceKey(key, sessionID));
    if (!moved) return false;
    if (moved.directory === directory) return false;
    if (updatedAt <= moved.at) return true;
    movedSessions.delete(moveFenceKey(key, sessionID));
    return false;
  };

  const flushTip = () => {
    if (tipTimer !== undefined) {
      clearTimeout(tipTimer);
      tipTimer = undefined;
    }
    if (stopped || revision === lastPublishedRevision) return;
    lastPublishedRevision = revision;
    publishTip?.(revision);
  };

  const publishChange = (coalesce = false) => {
    revision += 1;
    if (!publishTip) return;
    if (!coalesce || publishTipCoalesceMs <= 0) {
      flushTip();
      return;
    }
    if (tipTimer === undefined) {
      tipTimer = setTimeout(flushTip, publishTipCoalesceMs);
      tipTimer.unref?.();
    }
  };

  const baseline = (key: string): number => {
    db.prepare('INSERT OR IGNORE INTO session_settle_baseline(runtime_key, baseline_at) VALUES (?, ?)').run(key, now());
    return db.prepare('SELECT baseline_at FROM session_settle_baseline WHERE runtime_key = ?')
      .get<{ baseline_at: number }>(key)!.baseline_at;
  };
  baseline(runtimeKey());

  const rowsFor = (key: string, directory: string) => db.prepare(
    'SELECT * FROM session_summary WHERE runtime_key = ? AND directory = ? ORDER BY activity_updated_at DESC, session_id DESC',
  ).all<SummaryRow>(key, directory);

  const insertRow = (key: string, row: SummaryRow) => db.prepare(
    `INSERT OR REPLACE INTO session_summary(runtime_key, ${COLUMNS.join(', ')}, pinned_at)
     VALUES (?, ${COLUMNS.map(() => '?').join(', ')}, (SELECT pinned_at FROM session_pin WHERE runtime_key = ? AND session_id = ?))`,
  ).run(key, ...COLUMNS.map((column) => row[column] ?? null), key, row.session_id);

  const ensureDirectory = (key: string, directory: string) => {
    aliasesDirty = true;
    db.prepare(
      `INSERT INTO runtime_directory(runtime_key, directory, last_accessed_at) VALUES (?, ?, ?)
       ON CONFLICT(runtime_key, directory) DO UPDATE SET last_accessed_at = excluded.last_accessed_at`,
    ).run(key, directory, now());
  };

  const trim = (key: string, directory: string) => {
    const res = db.prepare(
      `DELETE FROM session_summary WHERE runtime_key = ? AND directory = ?
         AND session_id NOT IN (SELECT session_id FROM session_pin WHERE runtime_key = ?)
         AND NOT EXISTS (SELECT 1 FROM session_settle t WHERE t.runtime_key = session_summary.runtime_key
           AND t.session_id = session_summary.session_id AND t.override = 'active')
         AND session_id IN (
           SELECT session_id FROM session_summary WHERE runtime_key = ? AND directory = ?
             AND session_id NOT IN (SELECT session_id FROM session_pin WHERE runtime_key = ?)
           ORDER BY activity_updated_at DESC, session_id DESC LIMIT -1 OFFSET ?)`,
    ).run(key, directory, key, key, directory, key, MAX_ROOT_SESSIONS);
    if (res.changes > 0) {
      db.prepare('UPDATE runtime_directory SET has_more = 1, next_cursor = NULL WHERE runtime_key = ? AND directory = ?')
        .run(key, directory);
    }
    return res;
  };

  /** Merge symlink aliases onto the physical directory; any failure rolls the whole conversion back. */
  const reconcileAliases = (key: string) => {
    if (!aliasesDirty) return;
    aliasesDirty = false;
    const aliases = db.prepare('SELECT directory FROM runtime_directory WHERE runtime_key = ?')
      .all<{ directory: string }>(key)
      .map(({ directory }) => ({ source: directory, target: resolveDirectory(directory) }))
      .filter((entry): entry is { source: string; target: string } => Boolean(entry.target) && entry.target !== entry.source);
    if (aliases.length === 0) return;
    db.transaction(() => {
      for (const { source, target } of aliases) {
        ensureDirectory(key, target);
        const merged = new Map<string, SummaryRow>();
        for (const row of [...rowsFor(key, target), ...rowsFor(key, source)]) {
          const previous = merged.get(row.session_id);
          if (!previous) { merged.set(row.session_id, row); continue; }
          const newest = row.updated_at > previous.updated_at ? row : previous;
          const status = row.status_changed_at > previous.status_changed_at ? row : previous;
          merged.set(row.session_id, {
            ...newest,
            activity_updated_at: Math.max(row.activity_updated_at, previous.activity_updated_at),
            status: status.status,
            status_changed_at: status.status_changed_at,
            has_children: Math.max(row.has_children, previous.has_children),
            model_json: newest.model_json ?? row.model_json ?? previous.model_json,
          });
        }
        db.prepare('DELETE FROM session_summary WHERE runtime_key = ? AND directory IN (?, ?)').run(key, source, target);
        for (const row of merged.values()) insertRow(key, { ...row, directory: target });
        trim(key, target);
        db.prepare('UPDATE OR REPLACE session_child SET directory = ? WHERE runtime_key = ? AND directory = ?').run(target, key, source);
        db.prepare('UPDATE runtime_directory SET has_more = 1, next_cursor = NULL, last_full_synced_at = 0 WHERE runtime_key = ? AND directory = ?').run(key, target);
        db.prepare('DELETE FROM runtime_directory WHERE runtime_key = ? AND directory = ?').run(key, source);
      }
    });
    aliasesDirty = false;
  };

  const toRow = (session: Json, fallbackDirectory?: string): SummaryRow | null => {
    if (typeof session?.id !== 'string' || !session.id || !isVisibleSession(session)) return null;
    const directory = resolveDirectory(session.location?.directory ?? session.directory ?? session.project?.worktree ?? fallbackDirectory);
    if (!directory || isAssistantWorkspace(directory)) return null;
    const yuri = session.metadata?.yuri;
    const model = normalizeModel(session.model);
    const assistant = yuri?.assigned?.from === 'contact' ? undefined : yuri?.assistant;
    return {
      session_id: session.id,
      directory,
      title: typeof session.title === 'string' ? session.title : '',
      created_at: timestamp(session.time?.created),
      updated_at: timestamp(session.time?.updated),
      activity_updated_at: Math.max(
        timestamp(yuri?.titleRefresh?.activityUpdatedAt), timestamp(session.time?.updated), timestamp(session.time?.created)),
      archived_at: timestamp(session.time?.archived),
      status: null,
      status_changed_at: 0,
      parent_id: bounded(session.parentID),
      fork_session_id: forkSourceID(session),
      has_children: session.hasChildren ? 1 : 0,
      assistant_id: bounded(assistant?.assistantID),
      assistant_name: bounded(assistant?.name),
      model_json: model ? JSON.stringify(model) : null,
      worktree_json: isPlainObject(yuri?.worktree) ? JSON.stringify(yuri.worktree) : null,
      workspace_id: bounded(yuri?.workspaceId, 256),
      project_id: bounded(session.projectID, 256),
    };
  };

  /** Fields a light refresh omits keep their previous value; clocks never regress. */
  const mergeRow = (row: SummaryRow, previous: SummaryRow | undefined): SummaryRow => previous ? {
    ...row,
    activity_updated_at: Math.max(row.activity_updated_at, previous.activity_updated_at),
    status: previous.status,
    status_changed_at: previous.status_changed_at,
    has_children: Math.max(row.has_children, previous.has_children),
    model_json: row.model_json ?? previous.model_json,
    worktree_json: row.worktree_json ?? (row.directory === previous.directory ? previous.worktree_json : null),
    workspace_id: row.workspace_id ?? previous.workspace_id,
    project_id: row.project_id ?? previous.project_id,
    fork_session_id: row.fork_session_id ?? previous.fork_session_id,
  } : row;

  const findRow = (sessionID: string) => db.prepare(
    'SELECT * FROM session_summary WHERE runtime_key = ? AND session_id = ? ORDER BY activity_updated_at DESC LIMIT 1',
  ).get<SummaryRow>(runtimeKey(), sessionID);

  const remove = (sessionID: string): boolean => {
    const key = runtimeKey();
    return db.transaction(() => {
      let changes = 0;
      for (const table of ['session_pin', 'session_settle', 'session_summary']) {
        changes += db.prepare(`DELETE FROM ${table} WHERE runtime_key = ? AND session_id = ?`).run(key, sessionID).changes;
      }
      db.prepare('DELETE FROM session_child WHERE runtime_key = ? AND (session_id = ? OR parent_id = ?)').run(key, sessionID, sessionID);
      return changes > 0;
    });
  };

  const upsert = (session: Json): boolean => {
    if (session?.fork === undefined && typeof session?.id === 'string'
      && (session.metadata?.yuri?.scheduledTask?.taskID || (typeof session.title === 'string' && session.title.startsWith('[Scheduled]')))) {
      const source = findRow(session.id)?.fork_session_id;
      if (source) session = { ...session, fork: { sessionID: source } };
    }
    if (!isVisibleSession(session) || session.time?.archived) return typeof session?.id === 'string' && remove(session.id);
    const row = toRow(session);
    if (!row) return false;
    const key = runtimeKey();
    if (isBlockedByMove(key, row.session_id, row.directory, row.updated_at)) return false;
    return db.transaction(() => {
      ensureDirectory(key, row.directory);
      if (row.parent_id) {
        db.prepare('INSERT OR REPLACE INTO session_child(runtime_key, directory, session_id, parent_id) VALUES (?, ?, ?, ?)')
          .run(key, row.directory, row.session_id, row.parent_id);
        db.prepare('UPDATE session_summary SET has_children = 1 WHERE runtime_key = ? AND session_id = ?').run(key, row.parent_id);
        return true;
      }
      const previous = findRow(row.session_id);
      const next = mergeRow(row, previous);
      if (previous && COLUMNS.every((column) => (previous[column] ?? null) === (next[column] ?? null))) return false;
      db.prepare('DELETE FROM session_summary WHERE runtime_key = ? AND session_id = ?').run(key, row.session_id);
      insertRow(key, next);
      trim(key, row.directory);
      return true;
    });
  };

  const setPinned = (sessionID: string): boolean => {
    const key = runtimeKey();
    const pinnedAt = timestamp(now());
    return db.transaction(() => {
      db.prepare(`INSERT INTO session_pin(runtime_key, session_id, pinned_at) VALUES (?, ?, ?)
        ON CONFLICT(runtime_key, session_id) DO UPDATE SET pinned_at = excluded.pinned_at`).run(key, sessionID, pinnedAt);
      db.prepare('UPDATE session_summary SET pinned_at = ? WHERE runtime_key = ? AND session_id = ?').run(pinnedAt, key, sessionID);
      return true;
    });
  };

  const clearPinned = (sessionID: string): boolean => {
    const key = runtimeKey();
    return db.transaction(() => {
      const pin = db.prepare('DELETE FROM session_pin WHERE runtime_key = ? AND session_id = ?').run(key, sessionID);
      const summary = db.prepare('UPDATE session_summary SET pinned_at = NULL WHERE runtime_key = ? AND session_id = ?').run(key, sessionID);
      return pin.changes + summary.changes > 0;
    });
  };

  /** Task-view shelf only: never archives, removes the summary, or (unless asked) unpins. */
  const writeSettle = (sessionID: string, override: 'settled' | 'active', unpin = false): boolean => {
    const key = runtimeKey();
    baseline(key);
    db.transaction(() => {
      db.prepare(`INSERT INTO session_settle(runtime_key, session_id, override, settled_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(runtime_key, session_id) DO UPDATE SET override = excluded.override, settled_at = excluded.settled_at
        WHERE session_settle.override != excluded.override`).run(key, sessionID, override, timestamp(now()));
      if (unpin) {
        db.prepare('DELETE FROM session_pin WHERE runtime_key = ? AND session_id = ?').run(key, sessionID);
        db.prepare('UPDATE session_summary SET pinned_at = NULL WHERE runtime_key = ? AND session_id = ?').run(key, sessionID);
      }
    });
    return true;
  };

  const touchActivity = (sessionID: string, at: number, key = runtimeKey()): boolean =>
    db.prepare(
      'UPDATE session_summary SET activity_updated_at = ? WHERE runtime_key = ? AND session_id = ? AND activity_updated_at < ?',
    ).run(at, key, sessionID, at).changes > 0;

  /** A newer user activity advances ordering and lifts an older settle override. */
  const touchUserActivity = (sessionID: string, at: number): boolean => {
    const key = runtimeKey();
    const touched = touchActivity(sessionID, at, key);
    const expired = db.prepare('DELETE FROM session_settle WHERE runtime_key = ? AND session_id = ? AND settled_at < ?')
      .run(key, sessionID, at).changes;
    return touched || expired > 0;
  };

  const toSession = (row: SummaryRow): Json => {
    const worktree = row.worktree_json ? (JSON.parse(row.worktree_json) as Json) : null;
    return {
      id: row.session_id,
      title: row.title,
      directory: row.directory,
      ...(row.project_id ? { projectID: row.project_id } : {}),
      ...(row.model_json ? { model: JSON.parse(row.model_json) as Json } : {}),
      time: { created: row.created_at, updated: row.updated_at, ...(row.archived_at ? { archived: row.archived_at } : {}) },
      metadata: {
        yuri: {
          titleRefresh: { activityUpdatedAt: row.activity_updated_at },
          sessionStatus: { type: row.status ?? 'idle', changedAt: row.status_changed_at },
          ...(row.assistant_id
            ? { assistant: { assistantID: row.assistant_id, ...(row.assistant_name ? { name: row.assistant_name } : {}) } }
            : {}),
          ...(worktree ? { worktree } : {}),
          ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}),
        },
      },
      ...(row.parent_id ? { parentID: row.parent_id } : {}),
      ...(row.fork_session_id ? { fork: { sessionID: row.fork_session_id } } : {}),
      ...(row.has_children ? { hasChildren: true } : {}),
    };
  };

  const syncState = () => ({
    active: pending.size > 0,
    enriching: false,
    completed: completed.size,
    total: batchSize,
    pendingDirectories: [...pending],
    completedDirectories: [...completed],
    failedDirectories: [...failed],
  });

  const snapshot = (): Json => {
    const key = runtimeKey();
    reconcileAliases(key);
    const pins = db.prepare('SELECT session_id, pinned_at FROM session_pin WHERE runtime_key = ? ORDER BY pinned_at DESC, session_id DESC')
      .all<{ session_id: string; pinned_at: number }>(key);
    const pinById = new Map(pins.map((pin) => [pin.session_id, pin.pinned_at]));
    const baselineAt = baseline(key);
    const days = getSettleAfterDays();
    const cooldown = (Number.isFinite(days) ? Math.min(90, Math.max(1, Math.trunc(days))) : DEFAULT_SETTLE_AFTER_DAYS) * DAY_MS;
    const observedAt = now();
    type IndexedRow = SummaryRow & { override: string | null; settled_at: number };
    const settledAt = (row: IndexedRow): number => {
      if (row.override !== null) return row.override === 'settled' ? row.settled_at : 0;
      if (row.activity_updated_at < baselineAt) return baselineAt;
      return observedAt - row.activity_updated_at >= cooldown ? row.activity_updated_at + cooldown : 0;
    };
    const directories = db.prepare(
      'SELECT * FROM runtime_directory WHERE runtime_key = ? ORDER BY last_accessed_at DESC, directory ASC',
    ).all<Json>(key).filter((entry) => !isAssistantWorkspace(entry.directory as string)).map((entry) => ({
      directory: entry.directory as string,
      cursor: entry.cursor ?? null,
      nextCursor: typeof entry.next_cursor === 'string' && entry.next_cursor ? entry.next_cursor : null,
      hasMore: Boolean(entry.has_more),
      partial: Boolean(entry.partial),
      lastSyncedAt: entry.last_synced_at as number,
      lastFullSyncedAt: entry.last_full_synced_at as number,
      lastAccessedAt: entry.last_accessed_at as number,
      sessions: [] as Json[],
    }));
    // Keep directory order independent of the activity index used to stream each directory's rows.
    const buckets = new Map(directories.map(entry => [entry.directory, entry.sessions]));
    const summaries = db.prepare(`SELECT s.*, t.override, t.settled_at FROM session_summary s
      LEFT JOIN session_settle t ON t.runtime_key = s.runtime_key AND t.session_id = s.session_id
      WHERE s.runtime_key = ? ORDER BY s.directory, s.activity_updated_at DESC, s.session_id DESC`);
    for (const row of summaries.iterate<IndexedRow>(key)) {
      const bucket = buckets.get(row.directory);
      if (!bucket) continue;
      const session = toSession(row);
      if (!isVisibleSession(session)) continue;
      const pinned = pinById.get(row.session_id);
      const settled = settledAt(row);
      if (pinned) session.time.pinned = pinned;
      if (settled) session.time.settled = settled;
      bucket.push(session);
    }
    return {
      revision,
      sync: syncState(),
      partial: failed.size > 0 || directories.some((entry) => entry.partial),
      directories,
      pinnedSessionIds: pins.map((pin) => pin.session_id),
      supportsTaskSettle: true,
    };
  };

  /** Upsert: a directory whose very first sync fails must still report `partial`. */
  const markPartial = (key: string, directory: string) => {
    db.prepare(`INSERT INTO runtime_directory(runtime_key, directory, has_more, partial, last_accessed_at) VALUES (?, ?, 1, 1, ?)
      ON CONFLICT(runtime_key, directory) DO UPDATE SET partial = 1, has_more = 1, last_accessed_at = excluded.last_accessed_at
    `).run(key, directory, now());
  };

  const listPage = async (query: Record<string, string>): Promise<{ data: Json[]; next: string | null }> => {
    const url = new URL('/api/session', upstream.apiBaseUrl() ?? 'http://opencode.internal');
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const response = await upstream.fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6_000) });
    if (!response.ok) throw new Error(`OpenCode session list failed (${response.status})`);
    const payload = (await response.json()) as Json;
    if (!Array.isArray(payload?.data)) throw new Error('Invalid OpenCode session list payload');
    const next = payload.cursor?.next;
    return { data: payload.data, next: typeof next === 'string' && next ? next : null };
  };

  // OpenCode's archived filter runs before Host metadata is applied. Read root pages
  // without that filter, including sessions evicted from the directory head.
  const archivePage = async (cursor: string | null, includeTasks: boolean, directory?: string) => {
    const key = runtimeKey();
    const page = await listPage({ parentID: 'null', limit: '500', order: 'desc',
      ...(directory ? { directory } : {}), ...(cursor ? { cursor } : {}) });
    if (cursor && page.next === cursor) throw new Error('Repeated archive cursor');
    const sessions = await projectMany(page.data);
    if (key !== runtimeKey() || stopped) throw new Error('Runtime changed');
    const settled = new Map<string, number>();
    if (includeTasks) {
      const rows = db.prepare(`SELECT session_id, settled_at FROM session_settle
        WHERE runtime_key = ? AND override = 'settled' AND session_id IN (SELECT value FROM json_each(?))`)
        .iterate<{ session_id: string; settled_at: number }>(key, JSON.stringify(sessions.map(s => s.id)));
      for (const row of rows) settled.set(row.session_id, row.settled_at);
    }
    const data: Json[] = [];
    for (const session of sessions) {
      const archived = timestamp(session.time?.archived);
      const task = settled.get(session.id);
      if (!(archived > 0 || task) || session.parentID || !isVisibleSession(session)) continue;
      const path = session.location?.directory ?? session.directory;
      if (!path || isAssistantWorkspace(path) || (directory && path !== directory)) continue;
      data.push({ ...session, time: archived > 0 ? session.time : { ...session.time, settled: task } });
    }
    return { data, cursor: { next: page.data.length ? page.next : null } };
  };

  /** Replaces a directory only on proof of completeness; otherwise the previous snapshot stays, marked partial. */
  const refreshDirectory = async (directory: string): Promise<'completed' | 'discarded'> => {
    const key = runtimeKey();
    if (isLocalUpstream(upstream)) {
      const missing = await fs.stat(directory).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
      if (missing) {
        db.prepare(`DELETE FROM runtime_directory WHERE runtime_key = ? AND directory = ?
          AND (has_more = 0 OR (partial = 1 AND last_synced_at = 0))
          AND NOT EXISTS (SELECT 1 FROM session_summary s WHERE s.runtime_key = runtime_directory.runtime_key AND s.directory = runtime_directory.directory)
          AND NOT EXISTS (SELECT 1 FROM session_child c WHERE c.runtime_key = runtime_directory.runtime_key AND c.directory = runtime_directory.directory)
        `).run(key, directory);
        return 'completed';
      }
    }
    const collected = new Map<string, Json>();
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    let exhausted = false;
    const visible = async () => {
      const projected = await projectMany([...collected.values()]);
      return projected.filter((session) => !session.parentID && !session.time?.archived && isVisibleSession(session)
        && toRow(session, directory)?.directory === directory);
    };
    let active: Json[] = [];
    for (let page = 0; page < SCAN_PAGE_BUDGET; page += 1) {
      const result: { data: Json[]; next: string | null } = await listPage(
        { directory, parentID: 'null', order: 'desc', limit: String(MAX_ROOT_SESSIONS), ...(cursor ? { cursor } : {}) });
      for (const session of result.data) if (typeof session?.id === 'string') collected.set(session.id, session);
      active = await visible();
      cursor = result.next;
      if (!cursor) { exhausted = true; break; }
      if (active.length >= MAX_ROOT_SESSIONS || seenCursors.has(cursor)) break;
      seenCursors.add(cursor);
    }
    if (stopped || key !== runtimeKey()) return 'discarded';
    if (!exhausted && active.length < MAX_ROOT_SESSIONS) throw new Error('Directory scan incomplete; retaining prior session index');
    const rows = active.map((session) => toRow(session, directory)!)
      .sort((left, right) => right.activity_updated_at - left.activity_updated_at || right.session_id.localeCompare(left.session_id));
    const hasMore = !exhausted || rows.length > MAX_ROOT_SESSIONS;
    // Persist the upstream cursor only when no visible row fetched so far was truncated; otherwise
    // keep nextCursor null so on-demand pagination never skips sessions between page boundaries.
    const nextCursor = hasMore && !exhausted && rows.length === MAX_ROOT_SESSIONS ? cursor : null;
    db.transaction(() => {
      reconcileDirectoryRows(key, directory, rows.slice(0, MAX_ROOT_SESSIONS), hasMore, nextCursor);
    });
    return 'completed';
  };

  const reconcileDirectoryRows = (key: string, directory: string, rows: SummaryRow[], hasMore: boolean, nextCursor: string | null = null) => {
    const previous = new Map(rowsFor(key, directory).map((row) => [row.session_id, row]));
    const retainedIds = hasMore
      ? new Set(
          db.prepare(`SELECT session_id FROM session_pin WHERE runtime_key = ?
            UNION ALL SELECT session_id FROM session_settle WHERE runtime_key = ? AND override = 'active'`)
            .all<{ session_id: string }>(key, key)
            .map((entry) => entry.session_id),
        )
      : null;
    const persistedCursor = hasMore ? nextCursor : null;
    db.prepare(`INSERT INTO runtime_directory(runtime_key, directory, has_more, next_cursor, last_synced_at, last_full_synced_at, last_accessed_at, partial)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT(runtime_key, directory) DO UPDATE SET has_more = excluded.has_more, next_cursor = excluded.next_cursor, last_synced_at = excluded.last_synced_at,
        last_full_synced_at = excluded.last_full_synced_at, last_accessed_at = excluded.last_accessed_at, partial = 0
    `).run(key, directory, hasMore ? 1 : 0, persistedCursor, now(), now(), now());
    db.prepare('DELETE FROM session_summary WHERE runtime_key = ? AND directory = ?').run(key, directory);
    const insertedIds = new Set<string>();
    for (const row of rows) {
      if (isBlockedByMove(key, row.session_id, directory, row.updated_at)) continue;
      const existing = previous.get(row.session_id) ?? findRow(row.session_id);
      if (existing && existing.directory !== directory) {
        if (existing.updated_at > row.updated_at) continue;
        db.prepare('DELETE FROM session_summary WHERE runtime_key = ? AND session_id = ?').run(key, row.session_id);
      }
      insertRow(key, mergeRow(row, existing));
      insertedIds.add(row.session_id);
    }
    if (retainedIds && retainedIds.size > 0) {
      for (const [sessionId, prevRow] of previous) {
        if (!insertedIds.has(sessionId) && retainedIds.has(sessionId)) {
          insertRow(key, prevRow);
        }
      }
    }
  };

  const isPinned = (sessionID: string): boolean => Boolean(
    db.prepare('SELECT 1 FROM session_pin WHERE runtime_key = ? AND session_id = ?').get(runtimeKey(), sessionID),
  );

  /** Restores pinned sessions absent from session_summary (e.g. outside the newest-20 window or after rebuild). */
  const hydrateMissingPins = async (key: string): Promise<boolean> => {
    const missing = db.prepare(
      `SELECT p.session_id FROM session_pin p
       WHERE p.runtime_key = ?
         AND NOT EXISTS (
           SELECT 1 FROM session_summary s
           WHERE s.runtime_key = p.runtime_key AND s.session_id = p.session_id
         )
       ORDER BY p.pinned_at DESC, p.session_id DESC`,
    ).all<{ session_id: string }>(key);
    if (missing.length === 0) return false;
    let hydrated = false;
    for (const { session_id: sessionID } of missing) {
      if (stopped || key !== runtimeKey()) break;
      try {
        if (await adopt(sessionID)) hydrated = true;
      } catch {
        // Missing or temporarily unreachable pinned sessions must not fail startup backfill.
      }
    }
    return hydrated;
  };

  /** One bounded 30-day pass; each page and its cursor commit together so failures resume. */
  const backfill = async () => {
    const key = runtimeKey();
    // Revisit recent history once so previously filtered scheduled forks are recovered.
    const metaKey = `history_backfill:fork_source_v3:${key}`;
    const stored = db.prepare('SELECT value FROM session_index_meta WHERE key = ?').get<{ value: string }>(metaKey);
    const progress: { cutoff: number; cursor: string | null; complete: boolean } = stored
      ? JSON.parse(stored.value)
      : { cutoff: now() - 30 * DAY_MS, cursor: null, complete: false };
    if (progress.complete) {
      // Bounded incremental catch-up across all directories/worktrees for sessions created or updated while offline.
      const latestRow = db.prepare('SELECT MAX(updated_at) AS maxUpdated FROM session_summary WHERE runtime_key = ?')
        .get<{ maxUpdated: number | null }>(key);
      const maxUpdated = Number(latestRow?.maxUpdated ?? 0);
      const catchUpCutoff = Math.max(now() - 30 * DAY_MS, maxUpdated > 0 ? maxUpdated - 60_000 : now() - 30 * DAY_MS);
      const seenCursors = new Set<string>();
      let cursor: string | null = null;
      let changedAny = false;
      for (let pageIndex = 0; pageIndex < 3 && !stopped; pageIndex += 1) {
        const page: { data: Json[]; next: string | null } = await listPage(
          { limit: '100', ...(cursor ? { cursor } : { order: 'desc' }) });
        if (page.data.length === 0) break;
        const recent = page.data.filter((session) => timestamp(session.time?.updated ?? session.time?.created) >= catchUpCutoff);
        if (recent.length > 0) {
          const sessions = await projectMany(recent);
          if (stopped || key !== runtimeKey()) return;
          const touchedDirs = new Set<string>();
          db.transaction(() => {
            for (const session of sessions) {
              if (typeof session.id !== 'string') continue;
              if (!isVisibleSession(session) || session.time?.archived) {
                if (findRow(session.id) && remove(session.id)) changedAny = true;
                continue;
              }
              const row = toRow(session);
              if (!row || isBlockedByMove(key, row.session_id, row.directory, row.updated_at)) continue;
              ensureDirectory(key, row.directory);
              if (row.parent_id) {
                db.prepare('INSERT OR REPLACE INTO session_child(runtime_key, directory, session_id, parent_id) VALUES (?, ?, ?, ?)')
                  .run(key, row.directory, row.session_id, row.parent_id);
                db.prepare('UPDATE session_summary SET has_children = 1 WHERE runtime_key = ? AND session_id = ?').run(key, row.parent_id);
                continue;
              }
              const previous = findRow(row.session_id);
              const next = mergeRow(row, previous);
              if (previous && COLUMNS.every((column) => (previous[column] ?? null) === (next[column] ?? null))) continue;
              db.prepare('DELETE FROM session_summary WHERE runtime_key = ? AND session_id = ?').run(key, row.session_id);
              insertRow(key, next);
              touchedDirs.add(row.directory);
              changedAny = true;
            }
            for (const dir of touchedDirs) trim(key, dir);
          });
        }
        if (recent.length !== page.data.length || !page.next || seenCursors.has(page.next)) break;
        seenCursors.add(page.next);
        cursor = page.next;
      }
      const hydratedPins = await hydrateMissingPins(key);
      if ((changedAny || hydratedPins) && !stopped) {
        publishChange(true);
        flushTip();
      }
      return;
    }
    while (!progress.complete && !stopped) {
      const page: { data: Json[]; next: string | null } = await listPage(
        { limit: '100', ...(progress.cursor ? { cursor: progress.cursor } : { order: 'desc' }) });
      if (page.data.some((session) => !session?.id || !(timestamp(session.time?.updated ?? session.time?.created) > 0))) {
        throw new Error('Invalid OpenCode history session');
      }
      const recent = page.data.filter((session) => timestamp(session.time?.updated ?? session.time?.created) >= progress.cutoff);
      const sessions = await projectMany(recent);
      if (stopped || key !== runtimeKey()) return;
      if (page.next && page.next === progress.cursor) throw new Error('Repeated OpenCode history cursor');
      progress.complete = recent.length !== page.data.length || !page.next || page.data.length === 0;
      progress.cursor = page.next;
      const touchedDirs = new Set<string>();
      db.transaction(() => {
        for (const session of sessions) {
          if (typeof session.id !== 'string' || findRow(session.id)) continue;
          if (!isVisibleSession(session) || session.time?.archived) continue;
          const row = toRow(session);
          if (!row || isBlockedByMove(key, row.session_id, row.directory, row.updated_at)) continue;
          ensureDirectory(key, row.directory);
          if (row.parent_id) {
            db.prepare('INSERT OR REPLACE INTO session_child(runtime_key, directory, session_id, parent_id) VALUES (?, ?, ?, ?)')
              .run(key, row.directory, row.session_id, row.parent_id);
            db.prepare('UPDATE session_summary SET has_children = 1 WHERE runtime_key = ? AND session_id = ?').run(key, row.parent_id);
          } else {
            insertRow(key, row);
            touchedDirs.add(row.directory);
          }
        }
        for (const dir of touchedDirs) trim(key, dir);
        db.prepare('INSERT OR REPLACE INTO session_index_meta(key, value) VALUES (?, ?)').run(metaKey, JSON.stringify(progress));
      });
      publishChange(true);
      if (!progress.complete && !stopped && publishTipCoalesceMs > 0) {
        await new Promise<void>((resolve) => {
          const pace = setTimeout(resolve, 15);
          pace.unref?.();
        });
      }
    }
    if (await hydrateMissingPins(key) && !stopped) publishChange(true);
    if (!stopped) flushTip();
  };

  const enqueue = (directories: unknown[], { startup = false } = {}): Json => {
    if (pending.size === 0) {
      completed.clear();
      failed.clear();
      batchSize = 0;
    }
    if (startup) tail = tail.then(() => backfill()).catch(() => { failed.add('history'); publishChange(true); });
    for (const value of directories) {
      const directory = resolveDirectory(value);
      if (!directory || pending.has(directory) || stopped) continue;
      pending.add(directory);
      batchSize += 1;
      tail = tail.then(async () => {
        const key = runtimeKey();
        try {
          if (await refreshDirectory(directory) === 'completed') completed.add(directory);
        } catch {
          if (stopped) return;
          failed.add(directory);
          if (key === runtimeKey()) markPartial(key, directory);
        } finally {
          pending.delete(directory);
          if (!stopped) publishChange(pending.size > 0);
        }
      });
    }
    publishChange(pending.size > 0);
    return snapshot();
  };

  const adopting = new Map<string, Promise<boolean>>();
  /** Brings a session the index does not hold back in (outside the newest-20 window, or resumed from history). */
  const adopt = (sessionID: string, activityAt?: number): Promise<boolean> => {
    const running = adopting.get(sessionID);
    if (running) {
      if (activityAt === undefined || !Number.isFinite(activityAt) || activityAt <= 0) return running;
      const key = runtimeKey();
      return running.then(adopted => key === runtimeKey() && (touchUserActivity(sessionID, activityAt) || adopted));
    }
    const work = (async () => {
      const explicitActivity = typeof activityAt === 'number' && Number.isFinite(activityAt) && activityAt > 0
        ? Math.trunc(activityAt)
        : undefined;
      if (findRow(sessionID)) return explicitActivity !== undefined ? touchUserActivity(sessionID, explicitActivity) : false;
      const url = new URL(`/api/session/${encodeURIComponent(sessionID)}`, upstream.apiBaseUrl() ?? 'http://opencode.internal');
      const response = await upstream.fetch(url, { signal: AbortSignal.timeout(6_000) });
      if (response.status === 404) throw Object.assign(new Error('session_not_found'), { status: 404 });
      if (!response.ok) throw new Error(`OpenCode session read failed (${response.status})`);
      const payload = (await response.json()) as Json;
      const session = await projectSession((payload.data ?? payload) as Json);
      // A row written live meanwhile wins; only explicit user activity lifts updated/retention clocks.
      let upserted = false;
      if (!findRow(sessionID)) {
        upserted = upsert(
          explicitActivity !== undefined
            ? { ...session, time: { ...session.time, updated: Math.max(timestamp(session.time?.updated), explicitActivity) } }
            : session,
        );
      }
      if (explicitActivity !== undefined) touchUserActivity(sessionID, explicitActivity);
      return upserted || Boolean(findRow(sessionID));
    })().finally(() => adopting.delete(sessionID));
    adopting.set(sessionID, work);
    return work;
  };

  // An explicitly restored task can be older than the bounded directory head.
  // Retrieve it before changing the override so a failed read leaves it recoverable.
  const restoreTask = async (sessionID: string) => {
    const key = runtimeKey();
    if (findRow(sessionID)) return writeSettle(sessionID, 'active');
    const url = new URL(`/api/session/${encodeURIComponent(sessionID)}`, upstream.apiBaseUrl() ?? 'http://opencode.internal');
    const response = await upstream.fetch(url, { signal: AbortSignal.timeout(6_000) });
    if (response.status === 404) return false;
    if (!response.ok) throw new Error('Session read failed');
    const payload = await response.json() as Json;
    const session = await projectSession(payload.data ?? payload);
    if (stopped || runtimeKey() !== key) throw new Error('Runtime changed');
    if (session.id !== sessionID || session.parentID || session.time?.archived || !toRow(session)) return false;
    return db.transaction(() => {
      writeSettle(sessionID, 'active');
      if (!findRow(sessionID)) upsert(session);
      if (!findRow(sessionID)) throw new Error('Task unavailable');
      return true;
    });
  };

  const rename = (sessionID: string, title: string, at: number): boolean => {
    const row = findRow(sessionID);
    if (!row || row.updated_at > at) return false;
    if (!isVisibleSession({ title, fork: { sessionID: row.fork_session_id } })) return remove(sessionID);
    return db.prepare('UPDATE session_summary SET title = ?, updated_at = ? WHERE runtime_key = ? AND session_id = ? AND title != ?')
      .run(title, at, runtimeKey(), sessionID, title).changes > 0;
  };

  const move = (
    sessionID: string,
    rawDirectory: unknown,
    at: number,
    options?: { projectID?: unknown; workspaceId?: string | null },
  ): boolean => {
    const targetDirectory = resolveDirectory(rawDirectory);
    if (!targetDirectory) return false;
    const key = runtimeKey();
    const moveAt = timestamp(at) || now();
    if (!rememberMove(key, sessionID, targetDirectory, moveAt)) return false;
    return db.transaction(() => {
      ensureDirectory(key, targetDirectory);
      db.prepare('UPDATE OR REPLACE session_child SET directory = ? WHERE runtime_key = ? AND (session_id = ? OR parent_id = ?)')
        .run(targetDirectory, key, sessionID, sessionID);
      const previous = findRow(sessionID);
      if (!previous) return false;
      const nextProjectId = bounded(options?.projectID, 256) ?? previous.project_id;
      const nextWorkspaceId =
        options?.workspaceId !== undefined
          ? (options.workspaceId === null ? null : bounded(options.workspaceId, 256))
          : previous.workspace_id;
      const sameDirectory = previous.directory === targetDirectory;
      if (sameDirectory && previous.project_id === nextProjectId && previous.workspace_id === nextWorkspaceId) return false;
      const next: SummaryRow = {
        ...previous,
        directory: targetDirectory,
        updated_at: Math.max(previous.updated_at, moveAt),
        activity_updated_at: Math.max(previous.activity_updated_at, moveAt),
        worktree_json: sameDirectory ? previous.worktree_json : null,
        workspace_id: nextWorkspaceId,
        project_id: nextProjectId,
      };
      db.prepare('DELETE FROM session_summary WHERE runtime_key = ? AND session_id = ?').run(key, sessionID);
      insertRow(key, next);
      trim(key, targetDirectory);
      return true;
    });
  };

  const updateStatus = (sessionID: string, rawStatus: unknown, at: number): boolean => {
    const status = rawStatus === 'running' ? 'busy' : typeof rawStatus === 'string' ? rawStatus : '';
    if (!['busy', 'retry', 'idle'].includes(status)) return false;
    return db.prepare(`UPDATE session_summary SET status = ?, status_changed_at = ?
      WHERE runtime_key = ? AND session_id = ? AND status_changed_at <= ? AND COALESCE(status, '') != ?`)
      .run(status, at, runtimeKey(), sessionID, at, status).changes > 0;
  };

  // Runtime activity changes ordering, but does not imply another user turn.
  const executionActivity = async (id: string, at: number) => {
    const adopted = !findRow(id) && await adopt(id).catch(() => false);
    return touchActivity(id, at) || adopted;
  };

  /** Applies canonical runtime events; unknown sessions are never fabricated from partial payloads. */
  const ingestEvent = async (event: CanonicalEvent): Promise<void> => {
    const type = event.type.replace(/\.\d+$/, '');
    const properties = event.properties as Json;
    const info = (isPlainObject(properties.info) ? properties.info : undefined)
      ?? (isPlainObject(properties.session) ? properties.session : undefined)
      ?? (typeof properties.id === 'string' && isPlainObject(properties.location) ? properties : undefined);
    const sessionID = event.sessionId ?? properties.sessionID ?? info?.sessionID ?? info?.id;
    if (typeof sessionID !== 'string' || !sessionID) return;
    let changed = false;
    if (type === 'session.deleted') changed = remove(sessionID);
    else if (type === 'session.moved') {
      const targetDir = properties.location?.directory ?? properties.directory ?? info?.directory ?? event.directory;
      if (findRow(sessionID)) {
        changed = move(sessionID, targetDir, event.timestamp, { projectID: properties.projectID });
      } else {
        const resolved = resolveDirectory(targetDir);
        if (resolved) rememberMove(runtimeKey(), sessionID, resolved, timestamp(event.timestamp) || now());
        changed = await adopt(sessionID, event.timestamp).catch(() => false);
      }
    } else if (type === 'session.created' || type === 'session.updated') {
      if (info?.id) changed = upsert(await projectSession(info));
      else if (type === 'session.created' || !findRow(sessionID)) {
        const at = timestamp(properties.created) || timestamp(event.timestamp) || now();
        changed = await adopt(sessionID, type === 'session.created' ? at : undefined).catch(() => false);
      }
    } else if (type === 'session.forked') {
      const at = timestamp(properties.created) || timestamp(event.timestamp) || now();
      changed = await adopt(sessionID, at).catch(() => false);
    }
    else if (type === 'session.renamed') changed = rename(sessionID, String(properties.title ?? ''), event.timestamp);
    else if (type === 'session.status') changed = updateStatus(sessionID, properties.status?.type ?? properties.status, event.timestamp);
    else if (type === 'session.execution.started') {
      const statusChanged = updateStatus(sessionID, 'busy', event.timestamp);
      const activityChanged = await executionActivity(sessionID, event.timestamp);
      changed = statusChanged || activityChanged;
    } else if (type === 'session.retry.scheduled') changed = updateStatus(sessionID, 'retry', event.timestamp);
    else if (type === 'session.execution.succeeded') {
      const idleChanged = updateStatus(sessionID, 'idle', event.timestamp);
      const activityChanged = await executionActivity(sessionID, event.timestamp);
      changed = idleChanged || activityChanged;
    } else if (type === 'session.execution.failed' || type === 'session.idle' || type === 'session.error') {
      changed = updateStatus(sessionID, 'idle', event.timestamp);
    } else if (type === 'session.execution.interrupted') {
      changed = updateStatus(sessionID, properties.reason === 'shutdown' ? 'busy' : 'idle', event.timestamp);
    } else if (type === 'turn.completed') {
      changed = await executionActivity(sessionID, event.timestamp);
    } else if (type === 'session.inbox.enqueued') {
      const item = isPlainObject(properties.item) ? properties.item : undefined;
      if (!item || item.type === 'user' || item.role === 'user') {
        const at = timestamp(item?.createdAt) || timestamp(item?.time?.created) || timestamp(properties.createdAt) || timestamp(event.timestamp) || now();
        changed = findRow(sessionID) ? touchUserActivity(sessionID, at) : await adopt(sessionID, at).catch(() => false);
      }
    } else if (type === 'message.updated') {
      const message = isPlainObject(properties.info) ? properties.info : (isPlainObject(properties.message) ? properties.message : undefined);
      const role = message?.role ?? message?.type;
      if (message && role === 'user' && message.clientRole !== 'system') {
        const at = timestamp(message.time?.created) || timestamp(message.createdAt) || timestamp(event.timestamp) || now();
        if (findRow(sessionID)) changed = touchUserActivity(sessionID, at);
        else changed = await adopt(sessionID, at).catch(() => false);
      }
    }
    if (changed) publishChange(true);
  };

  return {
    runtimeKey,
    currentRevision: () => revision,
    syncState,
    archivePage,
    snapshot,
    upsert,
    remove,
    findBySessionId: (sessionID: string): Json | null => {
      const row = findRow(sessionID);
      if (!row) return null;
      const session = toSession(row);
      return {
        ...session,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        activityUpdatedAt: row.activity_updated_at,
        archivedAt: row.archived_at,
        parentID: row.parent_id,
        hasChildren: Boolean(row.has_children),
        assistantID: row.assistant_id,
        assistantName: row.assistant_name,
      };
    },
    isChildSession: (sessionID: string): boolean => Boolean(
      db.prepare('SELECT 1 FROM session_child WHERE runtime_key = ? AND session_id = ? LIMIT 1').get(runtimeKey(), sessionID),
    ),
    setPinned,
    clearPinned,
    isPinned,
    setSettled: (sessionID: string, options: { unpin?: boolean } = {}) => writeSettle(sessionID, 'settled', options.unpin),
    clearSettled: (sessionID: string) => writeSettle(sessionID, 'active'),
    restoreTask,
    touchUserActivity,
    updateStatus,
    rename,
    move,
    enqueue,
    adopt,
    ingestEvent,
    publishChange: () => publishChange(false),
    projectSession,
    projectMany,
    whenIdle: () => tail,
    stop: async () => {
      stopped = true;
      if (tipTimer !== undefined) {
        clearTimeout(tipTimer);
        tipTimer = undefined;
      }
      await tail;
    },
  };
};

const SESSION_INDEX_EVENT_TYPES = new Set([
  'session.deleted',
  'session.moved',
  'session.created',
  'session.forked',
  'session.updated',
  'session.renamed',
  'session.status',
  'session.execution.started',
  'session.retry.scheduled',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.idle',
  'session.error',
  'session.execution.interrupted',
  'turn.completed',
  'session.inbox.enqueued',
  'message.updated',
]);

export type SessionIndexApi = ReturnType<typeof createSessionIndex>;

export class SessionIndexService extends Context.Service<SessionIndexService, SessionIndexApi>()(
  '@yuriai/gateway/sessions/SessionIndexService',
) {}

/** Host-owned projection hook, provided by the metadata module. */
export class SessionProjector extends Context.Service<SessionProjector, {
  readonly project: (session: Json) => Promise<Json>;
  readonly projectMany?: (sessions: Json[]) => Promise<Json[]>;
}>()(
  '@yuriai/gateway/sessions/SessionProjector',
) {}

const readSettleAfterDays = (settingsPath: string) => () => {
  try {
    const value = (JSON.parse(fsSync.readFileSync(settingsPath, 'utf8')) as Json).taskSettleAfterDays;
    return typeof value === 'number' ? value : DEFAULT_SETTLE_AFTER_DAYS;
  } catch {
    return DEFAULT_SETTLE_AFTER_DAYS;
  }
};

export const SessionIndexServiceLive = Layer.effect(
  SessionIndexService,
  Effect.gen(function* () {
    const config = yield* GatewayConfig;
    const sqlite = yield* SqliteManager;
    const bus = yield* CanonicalEventBus;
    const upstream = yield* SessionUpstream;
    const projector = yield* SessionProjector;
    const db = yield* sqlite.open(config.sessionIndexDbPath);
    const index = createSessionIndex({
      db,
      upstream,
      getSettleAfterDays: readSettleAfterDays(config.settingsPath),
      projectSession: projector.project,
      projectSessions: projector.projectMany,
      assistantWorkspaceRoot: path.join(config.dataDir, 'assistant-workspaces'),
      publishTipCoalesceMs: 250,
      publishTip: (revision) => {
        const input = {
          type: 'yuri:session-index-changed',
          properties: { revision, occurredAt: Date.now() },
          persist: false,
        };
        if (bus.publishSync) bus.publishSync(input);
        else Effect.runFork(bus.publish(input));
      },
    });
    const onBusEvent = (event: CanonicalEvent) => {
      if (event.targetHostId || event.type.startsWith('yuri:')) return;
      const baseType = event.type.includes('.') ? event.type.replace(/\.\d+$/, '') : event.type;
      if (!SESSION_INDEX_EVENT_TYPES.has(baseType)) return;
      void index.ingestEvent(event).catch(() => {});
    };
    if (bus.onEvent) {
      const unsubscribe = bus.onEvent(onBusEvent);
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    } else {
      yield* Effect.forkScoped(bus.subscribe().pipe(
        Stream.filter((event) => !event.targetHostId && !event.type.startsWith('yuri:')),
        Stream.runForEach((event) => Effect.promise(() => index.ingestEvent(event).catch(() => {}))),
      ));
    }
    yield* Effect.addFinalizer(() => Effect.promise(() => index.stop()));
    return index;
  }),
);

const CHECKOUT_CACHE_TTL_MS = 15_000;
const CHECKOUT_CACHE_MAX_ENTRIES = 2048;

/** Git HEAD of indexed local directories; bounded async reads shared through a 15s cache. */
export const createCheckoutProjector = (isLocal: () => boolean, now = Date.now) => {
  const cache = new Map<string, { until: number; value: Promise<Json | undefined> }>();
  const readSmall = async (file: string) => {
    const info = await fs.stat(file);
    return info.isFile() && info.size < 4096 ? (await fs.readFile(file, 'utf8')).trim() : '';
  };
  return async (snapshot: Json): Promise<Json> => {
    if (!isLocal()) return snapshot;
    // Sibling directories often share every ancestor. Share probes only within this snapshot,
    // after checking each child's own marker so nested worktrees still win.
    const ancestors = new Map<string, Promise<Json | undefined>>();
    const probe = async (root: string): Promise<Json | undefined> => {
      const marker = path.join(root, '.git');
      const entry = await fs.stat(marker).catch(error => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') ancestors.delete(root);
        return null;
      });
      if (entry) {
        let gitDir = marker;
        let linked = false;
        if (entry.isFile()) {
          const pointer = /^gitdir: (.+)$/i.exec(await readSmall(marker));
          if (!pointer) return undefined;
          gitDir = path.resolve(root, pointer[1]!);
          linked = await fs.stat(path.join(gitDir, 'commondir')).then((info) => info.isFile(), () => false);
        }
        const head = await readSmall(path.join(gitDir, 'HEAD'));
        const branch = /^ref: refs\/heads\/([^\s]+)$/.exec(head)?.[1] ?? null;
        return branch || /^[a-f0-9]{40,64}$/i.test(head) ? { path: root.replace(/\\/g, '/'), linked, branch } : undefined;
      }
      const parent = path.dirname(root);
      if (parent === root) return undefined;
      const known = ancestors.get(parent);
      if (known) return known;
      const lookup = probe(parent).catch(error => { ancestors.delete(parent); throw error; });
      if (ancestors.size < CHECKOUT_CACHE_MAX_ENTRIES) ancestors.set(parent, lookup);
      return lookup;
    };
    const directories: Json[] = [...snapshot.directories];
    let next = 0;
    const worker = async () => {
      while (next < directories.length) {
        const index = next++;
        const entry = directories[index]!;
        if (!entry.sessions.length || !path.isAbsolute(entry.directory)) continue;
        let lookup = cache.get(entry.directory);
        if (!lookup || lookup.until <= now()) {
          lookup = { until: now() + CHECKOUT_CACHE_TTL_MS, value: probe(entry.directory).catch(() => undefined) };
          cache.set(entry.directory, lookup);
          if (cache.size > CHECKOUT_CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
        }
        const checkout = await lookup.value;
        if (checkout) directories[index] = { ...entry, checkout };
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return { ...snapshot, directories };
  };
};

export const registerSessionIndexRoutes = (router: GatewayRouter, index: SessionIndexApi, upstream: SessionUpstreamService) => {
  const base = '/api/yuri/session-index';
  const checkouts = createCheckoutProjector(() => isLocalUpstream(upstream));
  const notFound = (sessionId: string) => json({ error: 'session_not_found', sessionId }, 404);
  const unavailable = () => json({ error: 'session metadata is unavailable', code: 'session_metadata_unavailable', retryable: true }, 503);

  /** Committed Host archive authority applies to every list response. */
  const projectList = async (snapshot: Json): Promise<Json> => {
    const hidden = new Set<string>();
    const rawDirs = snapshot.directories as Json[];
    const flatSessions: Json[] = [];
    const counts: number[] = new Array(rawDirs.length);
    for (let i = 0; i < rawDirs.length; i += 1) {
      const list = rawDirs[i]!.sessions as Json[];
      counts[i] = list.length;
      for (let j = 0; j < list.length; j += 1) flatSessions.push(list[j]!);
    }
    const projectedAll = flatSessions.length ? await index.projectMany(flatSessions) : [];
    const directories: Json[] = new Array(rawDirs.length);
    let offset = 0;
    for (let i = 0; i < rawDirs.length; i += 1) {
      const count = counts[i]!;
      const kept: Json[] = [];
      for (let j = 0; j < count; j += 1) {
        const session = projectedAll[offset + j]!;
        if (!session.time?.archived) kept.push(session);
        else hidden.add(session.id);
      }
      offset += count;
      directories[i] = { ...rawDirs[i]!, sessions: kept };
    }
    const rawPins = snapshot.pinnedSessionIds as string[];
    const unhiddenPins = rawPins.filter((id) => !hidden.has(id));
    const projectedPins = unhiddenPins.length
      ? await index.projectMany(unhiddenPins.map((id) => ({ id, time: {} })))
      : [];
    const pinned: string[] = [];
    for (let i = 0; i < unhiddenPins.length; i += 1) {
      if (!projectedPins[i]!.time?.archived) pinned.push(unhiddenPins[i]!);
    }
    return { ...snapshot, directories, pinnedSessionIds: pinned };
  };

  let inFlightGet: { runtime: string; revision: number; promise: Promise<{ status: number; bodyText: string; contentTag?: string }> } | null = null;

  const buildListBody = async (snapshot: Json, status: number, extra: Json = {}): Promise<{ status: number; bodyText: string }> => {
    let projected: Json;
    try {
      projected = await projectList(snapshot);
    } catch {
      return { status: 503, bodyText: JSON.stringify({ error: 'session metadata is unavailable', code: 'session_metadata_unavailable', retryable: true }) };
    }
    const payload = { ...extra, ...(await checkouts(projected)) };
    return { status, bodyText: JSON.stringify(payload) };
  };

  const list = async (snapshot: Json, status: number, extra: Json = {}) => {
    const built = await buildListBody(snapshot, status, extra);
    return new Response(built.bodyText, {
      status: built.status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  };

  router.get(`${base}/archives`, route(async ({ query }) => {
    try {
      return json(await index.archivePage(query.get('cursor'), query.get('tasks') === 'true', query.get('directory') || undefined));
    } catch {
      return unavailable();
    }
  }));
  router.get(base, route(async (ctx) => {
    const runtime = index.runtimeKey();
    const rev = index.currentRevision();
    let flight = inFlightGet;
    if (!flight || flight.runtime !== runtime || flight.revision !== rev) {
      const promise = buildListBody(index.snapshot(), 200, { available: true })
        .then((built) => (built.status === 200 ? { ...built, contentTag: sha256(built.bodyText).slice(0, 32) } : built))
        .finally(() => {
          if (inFlightGet?.promise === promise) inFlightGet = null;
        });
      flight = { runtime, revision: rev, promise };
      inFlightGet = flight;
    }
    const built = await flight.promise;
    const headers = { 'content-type': 'application/json; charset=utf-8' };
    if (!built.contentTag) return new Response(built.bodyText, { status: built.status, headers });
    // The tag digests the exact projected body, so a match proves the client's copy is byte-identical.
    if (ctx.query.get('contentTag') === built.contentTag) {
      return new Response(JSON.stringify({ available: true, unchanged: true, contentTag: built.contentTag }), { status: 200, headers });
    }
    return new Response(`{"contentTag":${JSON.stringify(built.contentTag)},${built.bodyText.slice(1)}`, { status: built.status, headers });
  }));
  router.post(`${base}/sync`, bodyRoute((_ctx, body) => list(
    body.startup === true
      ? index.enqueue([], { startup: true })
      : index.enqueue(Array.isArray(body.directories) ? body.directories.slice(0, 1024) : []),
    202,
    { available: true },
  )));
  router.post(`${base}/adopt`, bodyRoute(async (_ctx, body) => {
    const sessionID = bounded(body.sessionID ?? body.sessionId);
    if (!sessionID) return json({ error: 'sessionId is required' }, 400);
    let adopted = false;
    try {
      adopted = await index.adopt(sessionID, timestamp(body.activityAt) || Date.now());
      if (!adopted && !index.findBySessionId(sessionID)) return notFound(sessionID);
    } catch (error) {
      return isNotFound(error) ? notFound(sessionID) : json({ error: 'upstream' }, 502);
    }
    if (adopted) index.publishChange();
    return noContent();
  }));
  router.get(`${base}/session/:id`, route(async ({ params }) => {
    const sessionID = params.id!;
    let hit = index.findBySessionId(sessionID);
    if (!hit) {
      if (index.isPinned(sessionID)) {
        try {
          const adopted = await index.adopt(sessionID);
          if (adopted) index.publishChange();
        } catch (error) {
          return isNotFound(error) ? notFound(sessionID) : json({ error: 'upstream' }, 502);
        }
        hit = index.findBySessionId(sessionID);
        if (!hit) return notFound(sessionID);
      } else {
        const url = new URL(`/api/session/${encodeURIComponent(sessionID)}`, upstream.apiBaseUrl() ?? 'http://opencode.internal');
        let response: Response;
        try {
          response = await upstream.fetch(url, { signal: AbortSignal.timeout(6_000) });
        } catch {
          return json({ error: 'upstream' }, 502);
        }
        if (response.status === 404) return notFound(sessionID);
        if (!response.ok) return json({ error: 'upstream' }, 502);
        const payload = (await response.json()) as Json;
        hit = (payload.data ?? payload) as Json;
        if (!hit || typeof hit.id !== 'string' || !isVisibleSession(hit)) return notFound(sessionID);
      }
    }
    let session: Json;
    try {
      session = await index.projectSession(hit);
    } catch {
      return unavailable();
    }
    if (session.time?.archived) return notFound(sessionID);
    return json({ available: true, session: { ...session, archivedAt: session.time?.archived ?? 0 } });
  }));

  const mutate = (method: 'post' | 'delete', suffix: string, action: (id: string, query: URLSearchParams) => boolean) => {
    router[method](`${base}/session/:id/${suffix}`, route(({ params, query }) => {
      if (!action(params.id!, query)) return notFound(params.id!);
      index.publishChange();
      return noContent();
    }));
  };
  router.post(`${base}/session/:id/pin`, route(async ({ params }) => {
    const sessionID = params.id!;
    if (!index.setPinned(sessionID)) return notFound(sessionID);
    if (!index.findBySessionId(sessionID)) {
      await index.adopt(sessionID).catch(() => false);
    }
    index.publishChange();
    return noContent();
  }));
  mutate('delete', 'pin', (id) => index.clearPinned(id));
  mutate('post', 'settle', (id, query) => index.setSettled(id, { unpin: query.get('unpin') === 'true' }));
  router.delete(`${base}/session/:id/settle`, route(async ({ params }) => {
    try {
      if (!await index.restoreTask(params.id!)) return notFound(params.id!);
      index.publishChange();
      return noContent();
    } catch {
      return unavailable();
    }
  }));
};
