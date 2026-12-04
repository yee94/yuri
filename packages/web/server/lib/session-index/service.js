import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const SCHEMA_VERSION = 6;
const MAX_ROOT_SESSIONS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_SETTLE_AFTER_DAYS = 7;
export const MIN_SETTLE_AFTER_DAYS = 1;
export const MAX_SETTLE_AFTER_DAYS = 90;

const clampSettleAfterDays = (value) => {
  if (!Number.isFinite(value)) return DEFAULT_SETTLE_AFTER_DAYS;
  return Math.min(MAX_SETTLE_AFTER_DAYS, Math.max(MIN_SETTLE_AFTER_DAYS, Math.trunc(value)));
};
const HIDDEN_SESSION_TITLES = new Set(['smartfetch-secondary']);
const BACKGROUND_SESSION_TITLE = /^\[(?:Scheduled|Assistant|yuri-llm)\]/;

const nonEmptySystemID = (value) => typeof value === 'string' && value.length > 0;

/** System sessions are isolated by authoritative metadata only — never by title prefix. */
const isContactAssignedSession = (yuri) => yuri?.assigned?.from === 'contact';

const isSystemSession = (session) => {
  const yuri = session?.metadata?.yuri;
  if (!yuri || typeof yuri !== 'object') return false;
  if (nonEmptySystemID(yuri.worker?.parentSessionID)) return true;
  // Contact-assigned workers stay visible in Chat. Only archived Assistant
  // bindings use `yuri.assistant` as a hide marker.
  if (nonEmptySystemID(yuri.assistant?.assistantID) && !isContactAssignedSession(yuri)) return true;
  if (nonEmptySystemID(yuri.scheduledTask?.taskID)) return true;
  if (nonEmptySystemID(yuri.smallModel?.purpose)) return true;
  if (nonEmptySystemID(yuri.llm?.purpose)) return true;
  return false;
};

export const isVisibleSession = (session) => {
  if (!session) return false;
  if (HIDDEN_SESSION_TITLES.has(session.title)) return false;
  if (typeof session.title === 'string' && BACKGROUND_SESSION_TITLE.test(session.title)) return false;
  if (isSystemSession(session)) return false;
  return true;
};

const normalizeDirectory = (value) => {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized || null;
};

const toTimestamp = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0);

const toBooleanInt = (value) => (value ? 1 : 0);

const normalizeModel = (model) => {
  const bounded = (value) => typeof value === 'string' && value.trim() && value.length <= 512;
  if (!model || !bounded(model.providerID) || !bounded(model.id)) return null;
  return { providerID: model.providerID, id: model.id,
    ...(bounded(model.variant) ? { variant: model.variant } : {}) };
};

const modelFromJson = (value) => value ? normalizeModel(JSON.parse(value)) : null;

const normalizeWorktree = (worktree, resolveDirectory = normalizeDirectory) => {
  if (!worktree || typeof worktree !== 'object' || Array.isArray(worktree)) return null;
  const projectDirectory = resolveDirectory(worktree.projectDirectory);
  const path = resolveDirectory(worktree.path);
  if (!projectDirectory || !path) return null;
  const worktreeRoot = resolveDirectory(worktree.worktreeRoot) || path;
  const bounded = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 512;
  return {
    ...(bounded(worktree.projectId) ? { projectId: worktree.projectId.trim() } : {}),
    projectDirectory,
    worktreeRoot,
    path,
    ...(bounded(worktree.branch) ? { branch: worktree.branch.trim() } : {}),
    ...(bounded(worktree.name) ? { name: worktree.name.trim() } : {}),
    ...(bounded(worktree.relativePath) ? { relativePath: worktree.relativePath.trim().replace(/^\/+|\/+$/g, '') } : {}),
  };
};

const worktreeFromJson = (value) => {
  if (!value) return null;
  try {
    return normalizeWorktree(JSON.parse(value));
  } catch {
    return null;
  }
};

const mergeModel = (summary, previous) => {
  const usePrevious = previous?.modelJson && (!summary.modelJson
    || summary.modelUpdatedAt < previous.modelUpdatedAt
    || (summary.modelUpdatedAt === previous.modelUpdatedAt && previous.modelSequence != null));
  return usePrevious ? { modelJson: previous.modelJson, modelUpdatedAt: previous.modelUpdatedAt,
    modelSequence: previous.modelSequence } : {
    modelJson: summary.modelJson, modelUpdatedAt: summary.modelUpdatedAt, modelSequence: previous?.modelSequence ?? null,
  };
};

const getActivityUpdatedAt = (session) => {
  const activityUpdatedAt = session?.metadata?.yuri?.titleRefresh?.activityUpdatedAt;
  return Math.max(toTimestamp(activityUpdatedAt), toTimestamp(session?.time?.updated), toTimestamp(session?.time?.created));
};

const runtimeKeyFor = (runtimeConfig) => {
  const source = typeof runtimeConfig?.apiBaseUrl === 'string' && runtimeConfig.apiBaseUrl.trim()
    ? runtimeConfig.apiBaseUrl.trim()
    : 'local-managed-opencode';
  return crypto.createHash('sha256').update(source).digest('hex');
};

const normalizeWorkspaceId = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 256 ? trimmed : null;
};

const toSummary = (session, fallbackDirectory, resolveDirectory = normalizeDirectory) => {
  if (!session || !isVisibleSession(session) || typeof session.id !== 'string' || !session.id) return null;
  const directory = resolveDirectory(session.location?.directory ?? session.directory ?? session.project?.worktree ?? fallbackDirectory);
  if (!directory) return null;
  const yuri = session.metadata?.yuri;
  const assistant = yuri?.assistant;
  const hideAssistantMarker = isContactAssignedSession(yuri);
  const model = normalizeModel(session.model);
  const worktree = normalizeWorktree(yuri?.worktree, resolveDirectory);
  const workspaceId = normalizeWorkspaceId(yuri?.workspaceId);
  return {
    id: session.id,
    directory,
    title: typeof session.title === 'string' ? session.title : '',
    createdAt: toTimestamp(session.time?.created),
    updatedAt: toTimestamp(session.time?.updated),
    activityUpdatedAt: getActivityUpdatedAt(session),
    archivedAt: toTimestamp(session.time?.archived),
    parentID: typeof session.parentID === 'string' ? session.parentID : null,
    hasChildren: typeof session.hasChildren === 'boolean' ? session.hasChildren : null,
    assistantID: hideAssistantMarker || typeof assistant?.assistantID !== 'string' ? null : assistant.assistantID,
    assistantName: hideAssistantMarker || typeof assistant?.name !== 'string' ? null : assistant.name,
    modelJson: model ? JSON.stringify(model) : null,
    modelUpdatedAt: model ? toTimestamp(session.time?.updated) : 0,
    worktreeJson: worktree ? JSON.stringify(worktree) : null,
    workspaceId,
    projectID: normalizeWorkspaceId(session.projectID),
  };
};

export const createSessionIndexService = ({
  dbPath,
  getRuntimeConfig = () => null,
  resolveDirectory = (value) => value,
  getSettleAfterDays = () => DEFAULT_SETTLE_AFTER_DAYS,
  now = () => Date.now(),
} = {}) => {
  if (typeof dbPath !== 'string' || !dbPath.trim()) return null;

  const normalizeDirectory = (value) => {
    if (typeof value !== 'string' || !value.trim()) return null;
    const input = value.trim().replace(/\\/g, '/').replace(/\/+$/, '') || '/';
    try { return resolveDirectory(input) || input; } catch { return input; }
  };

  const Database = require('better-sqlite3');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  const existingTables = new Set(db.prepare(`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name IN ('session_index_meta', 'runtime_directory', 'session_summary', 'session_child')
  `).all().map((row) => row.name));
  const hasMetaTable = existingTables.has('session_index_meta');
  const storedSchemaVersion = hasMetaTable
    ? Number(db.prepare("SELECT value FROM session_index_meta WHERE key = 'schema_version'").get()?.value)
    : 0;
  if (existingTables.size > 0 && storedSchemaVersion !== SCHEMA_VERSION) {
    // This database is only an acceleration index. Schema changes deliberately
    // rebuild from OpenCode instead of carrying migration compatibility code.
    db.exec(`
      DROP TABLE IF EXISTS session_summary;
      DROP TABLE IF EXISTS session_child;
      DROP TABLE IF EXISTS runtime_directory;
      DROP TABLE IF EXISTS session_index_meta;
    `);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_index_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runtime_directory (
      runtime_key TEXT NOT NULL,
      directory TEXT NOT NULL,
      cursor INTEGER,
      has_more INTEGER NOT NULL DEFAULT 0,
      last_synced_at INTEGER NOT NULL DEFAULT 0,
      last_full_synced_at INTEGER NOT NULL DEFAULT 0,
      last_accessed_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (runtime_key, directory)
    );
    CREATE TABLE IF NOT EXISTS session_summary (
      runtime_key TEXT NOT NULL,
      directory TEXT NOT NULL,
      session_id TEXT NOT NULL,
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      activity_updated_at INTEGER NOT NULL,
      archived_at INTEGER NOT NULL DEFAULT 0,
      pinned_at INTEGER,
      status TEXT,
      status_changed_at INTEGER NOT NULL DEFAULT 0,
      parent_id TEXT,
      has_children INTEGER NOT NULL DEFAULT 0,
      assistant_id TEXT,
      assistant_name TEXT,
      PRIMARY KEY (runtime_key, directory, session_id),
      FOREIGN KEY (runtime_key, directory)
        REFERENCES runtime_directory(runtime_key, directory)
        ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS session_child (
      runtime_key TEXT NOT NULL,
      directory TEXT NOT NULL,
      session_id TEXT NOT NULL,
      parent_id TEXT NOT NULL,
      PRIMARY KEY (runtime_key, directory, session_id)
    );
    CREATE INDEX IF NOT EXISTS session_summary_runtime_activity
      ON session_summary(runtime_key, directory, activity_updated_at DESC, session_id DESC);
    CREATE INDEX IF NOT EXISTS session_child_parent
      ON session_child(runtime_key, directory, parent_id);
    CREATE TABLE IF NOT EXISTS session_pin (
      runtime_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      pinned_at INTEGER NOT NULL,
      PRIMARY KEY (runtime_key, session_id)
    );
    CREATE TABLE IF NOT EXISTS session_settle (
      runtime_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      override TEXT NOT NULL CHECK (override IN ('settled', 'active')),
      settled_at INTEGER NOT NULL,
      PRIMARY KEY (runtime_key, session_id)
    );
    CREATE TABLE IF NOT EXISTS session_settle_baseline (
      runtime_key TEXT PRIMARY KEY,
      baseline_at INTEGER NOT NULL
    );
  `);
  const sessionSummaryColumns = new Set(
    db.prepare("SELECT name FROM pragma_table_info('session_summary')").all().map((column) => column.name),
  );
  if (!sessionSummaryColumns.has('pinned_at')) {
    db.exec('ALTER TABLE session_summary ADD COLUMN pinned_at INTEGER');
  }
  db.transaction(() => {
    for (const [column, type] of [['model_json', 'TEXT'], ['model_updated_at', 'INTEGER NOT NULL DEFAULT 0'], ['model_sequence', 'INTEGER'], ['worktree_json', 'TEXT'], ['workspace_id', 'TEXT'], ['project_id', 'TEXT']]) {
      if (!sessionSummaryColumns.has(column)) db.exec(`ALTER TABLE session_summary ADD COLUMN ${column} ${type}`);
    }
  })();
  db.prepare(`
    INSERT OR IGNORE INTO session_pin(runtime_key, session_id, pinned_at)
    SELECT runtime_key, session_id, pinned_at
    FROM session_summary
    WHERE pinned_at IS NOT NULL
  `).run();
  db.prepare('INSERT OR REPLACE INTO session_index_meta(key, value) VALUES (?, ?)')
    .run('schema_version', String(SCHEMA_VERSION));

  // Older indexes admitted title-only background runs. Prune every runtime once
  // on open, before they can consume retention slots or receive activity writes.
  db.transaction(() => {
    const rows = db.prepare('SELECT runtime_key, session_id, title FROM session_summary').all();
    const deleteSummary = db.prepare('DELETE FROM session_summary WHERE runtime_key = ? AND session_id = ?');
    const deletePin = db.prepare('DELETE FROM session_pin WHERE runtime_key = ? AND session_id = ?');
    const deleteSettle = db.prepare('DELETE FROM session_settle WHERE runtime_key = ? AND session_id = ?');
    const deleteChildren = db.prepare('DELETE FROM session_child WHERE runtime_key = ? AND (session_id = ? OR parent_id = ?)');
    for (const row of rows) {
      if (isVisibleSession(row)) continue;
      deleteSummary.run(row.runtime_key, row.session_id);
      deletePin.run(row.runtime_key, row.session_id);
      deleteSettle.run(row.runtime_key, row.session_id);
      deleteChildren.run(row.runtime_key, row.session_id, row.session_id);
    }
  })();

  // Upgrade only the current runtime's acceleration index. Never rewrite the
  // upstream session database or resolve another runtime's paths on this host.
  const reconcileDirectoryAliases = db.transaction((key) => {
    const directories = db.prepare('SELECT * FROM runtime_directory WHERE runtime_key = ?').all(key);
    for (const source of directories) {
      const target = normalizeDirectory(source.directory);
      if (!target || target === source.directory) continue;
      db.prepare(`INSERT OR IGNORE INTO runtime_directory(runtime_key, directory, last_accessed_at)
        VALUES (?, ?, ?)`).run(key, target, source.last_accessed_at);
      const rows = db.prepare('SELECT * FROM session_summary WHERE runtime_key = ? AND directory IN (?, ?)')
        .all(key, source.directory, target);
      const merged = new Map();
      for (const row of rows) {
        const previous = merged.get(row.session_id);
        if (!previous) { merged.set(row.session_id, row); continue; }
        const newest = row.updated_at > previous.updated_at ? row : previous;
        const status = row.status_changed_at > previous.status_changed_at ? row : previous;
        const model = !previous.model_json || (row.model_json && (row.model_updated_at > previous.model_updated_at
          || (row.model_updated_at === previous.model_updated_at && (row.model_sequence ?? -1) > (previous.model_sequence ?? -1))))
          ? row : previous;
        merged.set(row.session_id, { ...newest,
          activity_updated_at: Math.max(row.activity_updated_at, previous.activity_updated_at),
          status: status.status, status_changed_at: status.status_changed_at,
          has_children: Math.max(row.has_children, previous.has_children),
          pinned_at: row.pinned_at ?? previous.pinned_at,
          model_json: model.model_json, model_updated_at: model.model_updated_at, model_sequence: model.model_sequence,
          worktree_json: newest.worktree_json ?? row.worktree_json ?? previous.worktree_json,
          workspace_id: newest.workspace_id ?? row.workspace_id ?? previous.workspace_id,
          project_id: newest.project_id ?? row.project_id ?? previous.project_id,
        });
      }
      db.prepare('DELETE FROM session_summary WHERE runtime_key = ? AND directory IN (?, ?)').run(key, source.directory, target);
      const retained = [...merged.values()].sort((a, b) => b.activity_updated_at - a.activity_updated_at
        || b.session_id.localeCompare(a.session_id)).slice(0, MAX_ROOT_SESSIONS);
      const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
      const insert = columns.length > 0
        ? db.prepare(`INSERT INTO session_summary (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`) : null;
      for (const row of retained) {
        insert.run(...columns.map((column) => column === 'directory' ? target : row[column]));
      }
      db.prepare('UPDATE OR IGNORE session_child SET directory = ? WHERE runtime_key = ? AND directory = ?')
        .run(target, key, source.directory);
      db.prepare('DELETE FROM session_child WHERE runtime_key = ? AND directory = ?').run(key, source.directory);
      db.prepare(`UPDATE runtime_directory SET cursor = NULL, has_more = 1, last_full_synced_at = 0,
        last_accessed_at = MAX(last_accessed_at, ?) WHERE runtime_key = ? AND directory = ?`)
        .run(source.last_accessed_at, key, target);
      db.prepare('DELETE FROM runtime_directory WHERE runtime_key = ? AND directory = ?').run(key, source.directory);
      db.prepare(`DELETE FROM session_child WHERE runtime_key = ? AND directory = ? AND parent_id NOT IN
        (SELECT session_id FROM session_summary WHERE runtime_key = ? AND directory = ?)`)
        .run(key, target, key, target);
    }
  });
  const runtimeKey = () => runtimeKeyFor(getRuntimeConfig());
  const readSettleOverrides = db.prepare('SELECT session_id AS id, override, settled_at AS settledAt FROM session_settle WHERE runtime_key = ?');
  const upsertSettle = db.prepare(`
    INSERT INTO session_settle(runtime_key, session_id, override, settled_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(runtime_key, session_id) DO UPDATE SET override = excluded.override, settled_at = excluded.settled_at
    WHERE session_settle.override != excluded.override
  `);
  const deleteSettle = db.prepare('DELETE FROM session_settle WHERE runtime_key = ? AND session_id = ?');
  const expireSettle = db.prepare('DELETE FROM session_settle WHERE runtime_key = ? AND session_id = ? AND settled_at < ?');
  const insertSettleBaseline = db.prepare('INSERT OR IGNORE INTO session_settle_baseline(runtime_key, baseline_at) VALUES (?, ?)');
  const readSettleBaseline = db.prepare('SELECT baseline_at AS baselineAt FROM session_settle_baseline WHERE runtime_key = ?');
  const ensureSettleBaseline = (key, observedAt = now()) => {
    const previous = readSettleBaseline.get(key);
    if (previous) return previous.baselineAt;
    insertSettleBaseline.run(key, observedAt);
    return readSettleBaseline.get(key).baselineAt;
  };
  const touchDirectory = db.prepare(`
    INSERT INTO runtime_directory(runtime_key, directory, cursor, has_more, last_synced_at, last_full_synced_at, last_accessed_at)
    VALUES (@runtimeKey, @directory, @cursor, @hasMore, @lastSyncedAt, @lastFullSyncedAt, @lastAccessedAt)
    ON CONFLICT(runtime_key, directory) DO UPDATE SET
      cursor = excluded.cursor,
      has_more = excluded.has_more,
      last_synced_at = excluded.last_synced_at,
      last_full_synced_at = CASE
        WHEN @fullSync = 1 THEN excluded.last_synced_at
        ELSE runtime_directory.last_full_synced_at
      END,
      last_accessed_at = excluded.last_accessed_at
  `);
  const touchExistingDirectory = db.prepare(`
    INSERT INTO runtime_directory(runtime_key, directory, cursor, has_more, last_synced_at, last_full_synced_at, last_accessed_at)
    VALUES (@runtimeKey, @directory, NULL, 0, 0, 0, @lastAccessedAt)
    ON CONFLICT(runtime_key, directory) DO UPDATE SET
      last_accessed_at = excluded.last_accessed_at
  `);
  const deleteDirectoryRows = db.prepare('DELETE FROM session_summary WHERE runtime_key = ? AND directory = ?');
  const existingSummaryState = db.prepare(`
    SELECT session_id, has_children AS hasChildren, activity_updated_at AS activityUpdatedAt,
      status, status_changed_at AS statusChangedAt, pinned_at AS pinnedAt,
      model_json AS modelJson, model_updated_at AS modelUpdatedAt, model_sequence AS modelSequence,
      worktree_json AS worktreeJson, workspace_id AS workspaceId, project_id AS projectID
    FROM session_summary WHERE runtime_key = ? AND directory = ?
  `);
  const readSummary = db.prepare(`
    SELECT title, created_at AS createdAt, updated_at AS updatedAt,
      activity_updated_at AS activityUpdatedAt, archived_at AS archivedAt,
      parent_id AS parentID, has_children AS hasChildren,
      model_json AS modelJson, model_updated_at AS modelUpdatedAt, model_sequence AS modelSequence,
      worktree_json AS worktreeJson, workspace_id AS workspaceId, project_id AS projectID
    FROM session_summary
    WHERE runtime_key = ? AND directory = ? AND session_id = ?
  `);
  const readRootRetentionCutoff = db.prepare(`
    SELECT session_id AS id, activity_updated_at AS activityUpdatedAt
    FROM session_summary
    WHERE runtime_key = ? AND directory = ?
    ORDER BY activity_updated_at DESC, session_id DESC
    LIMIT 1 OFFSET ?
  `);
  const insertSummary = db.prepare(`
    INSERT INTO session_summary(runtime_key, directory, session_id, title, created_at, updated_at, activity_updated_at, archived_at, pinned_at, status, status_changed_at, parent_id, has_children, assistant_id, assistant_name, model_json, model_updated_at, model_sequence, worktree_json, workspace_id, project_id)
    VALUES (@runtimeKey, @directory, @id, @title, @createdAt, @updatedAt, @activityUpdatedAt, @archivedAt, @pinnedAt, @status, @statusChangedAt, @parentID, @hasChildren, @assistantID, @assistantName, @modelJson, @modelUpdatedAt, @modelSequence, @worktreeJson, @workspaceId, @projectID)
  `);
  const upsertSummary = db.prepare(`
    INSERT INTO session_summary(runtime_key, directory, session_id, title, created_at, updated_at, activity_updated_at, archived_at, status, status_changed_at, parent_id, has_children, assistant_id, assistant_name, model_json, model_updated_at, model_sequence, worktree_json, workspace_id, project_id)
    VALUES (@runtimeKey, @directory, @id, @title, @createdAt, @updatedAt, @activityUpdatedAt, @archivedAt, NULL, 0, @parentID, @hasChildren, @assistantID, @assistantName, @modelJson, @modelUpdatedAt, @modelSequence, @worktreeJson, @workspaceId, @projectID)
    ON CONFLICT(runtime_key, directory, session_id) DO UPDATE SET
      title = excluded.title,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      activity_updated_at = MAX(session_summary.activity_updated_at, excluded.activity_updated_at),
      archived_at = excluded.archived_at,
      parent_id = excluded.parent_id,
      has_children = excluded.has_children,
      assistant_id = excluded.assistant_id,
      assistant_name = excluded.assistant_name,
      model_json = excluded.model_json,
      model_updated_at = excluded.model_updated_at,
      model_sequence = excluded.model_sequence,
      worktree_json = COALESCE(excluded.worktree_json, session_summary.worktree_json),
      workspace_id = COALESCE(excluded.workspace_id, session_summary.workspace_id),
      project_id = COALESCE(excluded.project_id, session_summary.project_id)
  `);
  const writeModel = db.prepare(`UPDATE session_summary
    SET model_json = @modelJson, model_updated_at = @modelUpdatedAt, model_sequence = @modelSequence
    WHERE runtime_key = @runtimeKey AND session_id = @id`);
  const setHasChildren = db.prepare(`
    UPDATE session_summary SET has_children = ?
    WHERE runtime_key = ? AND directory = ? AND session_id = ?
  `);
  const upsertChild = db.prepare(`
    INSERT INTO session_child(runtime_key, directory, session_id, parent_id)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(runtime_key, directory, session_id) DO UPDATE SET parent_id = excluded.parent_id
  `);
  const deleteChildrenForParent = db.prepare(`
    DELETE FROM session_child WHERE runtime_key = ? AND directory = ? AND parent_id = ?
  `);
  const insertChild = db.prepare(`
    INSERT INTO session_child(runtime_key, directory, session_id, parent_id) VALUES (?, ?, ?, ?)
  `);
  const parentForChild = db.prepare(`
    SELECT directory, parent_id AS parentID FROM session_child
    WHERE runtime_key = ? AND session_id = ?
  `);
  const deleteChild = db.prepare('DELETE FROM session_child WHERE runtime_key = ? AND session_id = ?');
  const deleteChildrenWithParent = db.prepare('DELETE FROM session_child WHERE runtime_key = ? AND parent_id = ?');
  const deleteOrphanChildRows = db.prepare(`
    DELETE FROM session_child
    WHERE runtime_key = ? AND directory = ?
      AND parent_id NOT IN (
        SELECT session_id FROM session_summary WHERE runtime_key = ? AND directory = ?
      )
  `);
  const countChildrenForParent = db.prepare(`
    SELECT COUNT(*) AS count FROM session_child
    WHERE runtime_key = ? AND directory = ? AND parent_id = ?
  `);
  const readPins = db.prepare(`
    SELECT session_id AS id, pinned_at AS pinnedAt
    FROM session_pin
    WHERE runtime_key = ?
    ORDER BY pinned_at DESC, session_id DESC
  `);
  const upsertPin = db.prepare(`
    INSERT INTO session_pin(runtime_key, session_id, pinned_at)
    VALUES (?, ?, ?)
    ON CONFLICT(runtime_key, session_id) DO UPDATE SET pinned_at = excluded.pinned_at
  `);
  const deletePin = db.prepare('DELETE FROM session_pin WHERE runtime_key = ? AND session_id = ?');
  const writeSummaryPinnedAt = db.prepare(`
    UPDATE session_summary
    SET pinned_at = ?
    WHERE runtime_key = ? AND session_id = ?
  `);
  // The baseline is written once per runtime, the first time that runtime is
  // observed. Sessions whose last activity predates it are settled by default;
  // no per-session rows are backfilled.
  ensureSettleBaseline(runtimeKey(), now());

  const movedLocations = new Map();
  const isStaleLocation = (session, directory) => {
    const moved = movedLocations.get(`${runtimeKey()}:${session?.id}`);
    return moved && moved.directory !== normalizeDirectory(directory) && toTimestamp(session?.time?.updated) <= moved.at;
  };
  const move = db.transaction((sessionID, directory, at = Date.now(), sequence, projectID) => {
    directory = normalizeDirectory(directory);
    projectID = normalizeWorkspaceId(projectID);
    if (!sessionID || !directory) return false;
    const key = runtimeKey();
    const fenceKey = `${key}:${sessionID}`;
    const previous = movedLocations.get(fenceKey);
    if (previous && (sequence !== undefined && previous.sequence !== undefined
      ? sequence <= previous.sequence
      : at < previous.at || (at === previous.at && previous.directory === directory))) return false;
    movedLocations.set(fenceKey, { directory, at, sequence });
    touchExistingDirectory.run({ runtimeKey: key, directory, lastAccessedAt: at });
    const roots = db.prepare('UPDATE OR REPLACE session_summary SET directory = ? WHERE runtime_key = ? AND session_id = ? AND directory != ?').run(directory, key, sessionID, directory);
    const children = db.prepare('UPDATE OR REPLACE session_child SET directory = ? WHERE runtime_key = ? AND session_id = ? AND directory != ?').run(directory, key, sessionID, directory);
    if (projectID) {
      db.prepare('UPDATE session_summary SET project_id = ? WHERE runtime_key = ? AND session_id = ?').run(projectID, key, sessionID);
    }
    db.prepare(`DELETE FROM session_summary WHERE runtime_key = ? AND directory = ? AND session_id IN (
      SELECT session_id FROM session_summary WHERE runtime_key = ? AND directory = ? ORDER BY activity_updated_at DESC, session_id DESC LIMIT -1 OFFSET ?
    )`).run(key, directory, key, directory, MAX_ROOT_SESSIONS);
    return roots.changes > 0 || children.changes > 0;
  });

  const replaceDirectoryRows = ({ directory, sessions, cursor, hasMore, fullSync = true, now = Date.now() }) => {
    const normalizedDirectory = normalizeDirectory(directory);
    if (!normalizedDirectory) throw new Error('directory is required');
    const key = runtimeKey();
    const previousStateByID = new Map(
      existingSummaryState.all(key, normalizedDirectory).map((row) => [row.session_id, row]),
    );
    // Active-only: archived sessions never enter the cold-start index. Host
    // archive projection must set time.archived before replaceDirectory so a
    // stale unarchived cache cannot resurrect them.
    const summaries = Array.isArray(sessions)
      ? sessions
        .filter((session) => !isStaleLocation(session, normalizedDirectory))
        .map((session) => toSummary(session, normalizedDirectory, normalizeDirectory))
        .filter((summary) => summary && !summary.archivedAt)
        .slice(0, MAX_ROOT_SESSIONS)
      : [];
    touchDirectory.run({
      runtimeKey: key,
      directory: normalizedDirectory,
      cursor: typeof cursor === 'number' && Number.isFinite(cursor) ? Math.trunc(cursor) : null,
      hasMore: toBooleanInt(hasMore),
      lastSyncedAt: toTimestamp(now),
      lastFullSyncedAt: fullSync ? toTimestamp(now) : 0,
      lastAccessedAt: toTimestamp(now),
      fullSync: toBooleanInt(fullSync),
    });
    deleteDirectoryRows.run(key, normalizedDirectory);
    for (const summary of summaries) {
      const previous = previousStateByID.get(summary.id);
      insertSummary.run({
        ...summary,
        ...mergeModel(summary, previous),
        worktreeJson: summary.worktreeJson ?? previous?.worktreeJson ?? null,
        workspaceId: summary.workspaceId ?? previous?.workspaceId ?? null,
        projectID: summary.projectID ?? previous?.projectID ?? null,
        activityUpdatedAt: Math.max(summary.activityUpdatedAt, toTimestamp(previous?.activityUpdatedAt)),
        pinnedAt: previous?.pinnedAt != null ? toTimestamp(previous.pinnedAt) : null,
        status: typeof previous?.status === 'string' ? previous.status : null,
        statusChangedAt: toTimestamp(previous?.statusChangedAt),
        hasChildren: toBooleanInt(summary.hasChildren ?? Boolean(previous?.hasChildren)),
        runtimeKey: key,
        directory: normalizedDirectory,
      });
    }
    deleteOrphanChildRows.run(key, normalizedDirectory, key, normalizedDirectory);
  };
  const replaceDirectory = db.transaction((input) => {
    reconcileDirectoryAliases(runtimeKey());
    replaceDirectoryRows(input);
  });
  const replaceDirectories = db.transaction((directories, now = Date.now()) => {
    if (!Array.isArray(directories)) throw new Error('directories must be an array');
    reconcileDirectoryAliases(runtimeKey());
    for (const directory of directories) {
      replaceDirectoryRows({ ...directory, now });
    }
  });

  const upsertMutation = db.transaction((session, now = Date.now(), options = {}) => {
    if (isStaleLocation(session, session?.location?.directory ?? session?.directory)) return { accepted: false, changed: false };
    if (!isVisibleSession(session)) {
      const changed = remove(session?.id);
      return { accepted: changed, changed };
    }
    const summary = toSummary(session, null, normalizeDirectory);
    if (!summary) return { accepted: false, changed: false };
    const key = runtimeKey();
    if (summary.archivedAt) {
      return { accepted: true, changed: remove(summary.id) };
    }
    if (summary.parentID) {
      const existingChild = parentForChild.get(key, summary.id);
      const parent = readSummary.get(key, summary.directory, summary.parentID);
      const membershipChanged = existingChild?.directory !== summary.directory
        || existingChild?.parentID !== summary.parentID;
      const parentFlagChanged = Boolean(parent) && !Boolean(parent.hasChildren);
      if (!membershipChanged && !parentFlagChanged) {
        return { accepted: true, changed: false };
      }
      touchExistingDirectory.run({
        runtimeKey: key,
        directory: summary.directory,
        lastAccessedAt: toTimestamp(now),
      });
      upsertChild.run(key, summary.directory, summary.id, summary.parentID);
      setHasChildren.run(1, key, summary.directory, summary.parentID);
      return { accepted: true, changed: true };
    }
    const existing = readSummary.get(key, summary.directory, summary.id);
    const model = mergeModel(summary, existing);
    const activityUpdatedAt = options.preserveActivity === true && existing
      ? toTimestamp(existing.activityUpdatedAt)
      : Math.max(toTimestamp(existing?.activityUpdatedAt), summary.activityUpdatedAt, toTimestamp(options.userActivityAt));
    const hasChildren = toBooleanInt(summary.hasChildren ?? Boolean(existing?.hasChildren));
    const worktreeJson = summary.worktreeJson ?? existing?.worktreeJson ?? null;
    const workspaceId = summary.workspaceId ?? existing?.workspaceId ?? null;
    const projectID = summary.projectID ?? existing?.projectID ?? null;
    if (existing) {
      const unchanged = existing.title === summary.title
        && toTimestamp(existing.createdAt) === summary.createdAt
        && toTimestamp(existing.updatedAt) === summary.updatedAt
        && toTimestamp(existing.activityUpdatedAt) === activityUpdatedAt
        && toTimestamp(existing.archivedAt) === summary.archivedAt
        && (existing.parentID ?? null) === summary.parentID
        && toBooleanInt(existing.hasChildren) === hasChildren
        && existing.modelJson === model.modelJson
        && (existing.worktreeJson ?? null) === worktreeJson
        && (existing.workspaceId ?? null) === workspaceId
        && (existing.projectID ?? null) === projectID;
      if (unchanged) {
        if (existing.modelUpdatedAt !== model.modelUpdatedAt || existing.modelSequence !== model.modelSequence) {
          writeModel.run({ ...model, runtimeKey: key, id: summary.id });
        }
        return { accepted: true, changed: false };
      }
    } else {
      const cutoff = readRootRetentionCutoff.get(key, summary.directory, MAX_ROOT_SESSIONS - 1);
      const fallsOutsideBound = cutoff
        && (activityUpdatedAt < toTimestamp(cutoff.activityUpdatedAt)
          || (activityUpdatedAt === toTimestamp(cutoff.activityUpdatedAt) && summary.id < cutoff.id));
      if (fallsOutsideBound) return { accepted: true, changed: false };
    }
    touchExistingDirectory.run({
      runtimeKey: key,
      directory: summary.directory,
      lastAccessedAt: toTimestamp(now),
    });
    upsertSummary.run({
      ...summary,
      ...model,
      worktreeJson,
      workspaceId,
      projectID,
      activityUpdatedAt,
      hasChildren,
      runtimeKey: key,
    });
    const extra = db.prepare(`
      SELECT session_id FROM session_summary
      WHERE runtime_key = ? AND directory = ?
      ORDER BY activity_updated_at DESC, session_id DESC
      LIMIT -1 OFFSET ?
    `).all(key, summary.directory, MAX_ROOT_SESSIONS);
    if (extra.length > 0) {
      const remove = db.prepare('DELETE FROM session_summary WHERE runtime_key = ? AND directory = ? AND session_id = ?');
      for (const row of extra) remove.run(key, summary.directory, row.session_id);
    }
    return { accepted: true, changed: true };
  });
  const upsert = (...args) => upsertMutation(...args).accepted;
  const upsertAndReportChange = (...args) => upsertMutation(...args).changed;

  const snapshot = () => {
    const key = runtimeKey();
    reconcileDirectoryAliases(key);
    const pinRows = readPins.all(key);
    const pinById = new Map(pinRows.map((row) => [row.id, row.pinnedAt]));
    const settleOverrides = new Map(readSettleOverrides.all(key).map((row) => [row.id, row]));
    const baselineAt = ensureSettleBaseline(key);
    const cooldownMs = clampSettleAfterDays(getSettleAfterDays()) * DAY_MS;
    const observedAt = now();
    // Live state (running, pending questions/permissions) is overlaid by the
    // client; this projection depends only on the override, baseline and clock.
    const settledAtFor = (sessionID, activityUpdatedAt) => {
      const override = settleOverrides.get(sessionID);
      if (override) return override.override === 'settled' ? override.settledAt : 0;
      if (activityUpdatedAt < baselineAt) return baselineAt;
      return observedAt - activityUpdatedAt >= cooldownMs ? activityUpdatedAt + cooldownMs : 0;
    };
    const directories = db.prepare(`
      SELECT directory, cursor, has_more AS hasMore, last_synced_at AS lastSyncedAt,
        last_full_synced_at AS lastFullSyncedAt, last_accessed_at AS lastAccessedAt
      FROM runtime_directory WHERE runtime_key = ? ORDER BY last_accessed_at DESC, directory ASC
    `).all(key).map((directory) => ({
      ...directory,
      hasMore: Boolean(directory.hasMore),
      sessions: db.prepare(`
        SELECT session_id AS id, title, created_at AS createdAt, updated_at AS updatedAt,
          activity_updated_at AS activityUpdatedAt, archived_at AS archivedAt,
          pinned_at AS pinnedAt,
          status, status_changed_at AS statusChangedAt, parent_id AS parentID,
          has_children AS hasChildren, assistant_id AS assistantID, assistant_name AS assistantName,
          model_json AS modelJson, worktree_json AS worktreeJson, workspace_id AS workspaceId,
          project_id AS projectID
        FROM session_summary WHERE runtime_key = ? AND directory = ?
        ORDER BY activity_updated_at DESC, id DESC
      `).all(key, directory.directory)
        .map((session) => {
          const worktree = session.worktreeJson ? worktreeFromJson(session.worktreeJson) : null;
          const workspaceId = normalizeWorkspaceId(session.workspaceId);
          const projectID = normalizeWorkspaceId(session.projectID);
          return ({
            id: session.id,
            title: session.title,
            ...(projectID ? { projectID } : {}),
            ...(session.modelJson ? { model: modelFromJson(session.modelJson) } : {}),
            directory: directory.directory,
            time: {
              created: session.createdAt,
              updated: session.updatedAt,
              ...(session.archivedAt ? { archived: session.archivedAt } : {}),
              ...((pinById.get(session.id) ?? session.pinnedAt)
                ? { pinned: pinById.get(session.id) ?? session.pinnedAt }
                : {}),
              ...(settledAtFor(session.id, session.activityUpdatedAt)
                ? { settled: settledAtFor(session.id, session.activityUpdatedAt) }
                : {}),
            },
            metadata: {
              yuri: {
                titleRefresh: { activityUpdatedAt: session.activityUpdatedAt },
                sessionStatus: { type: session.status ?? 'idle', changedAt: session.statusChangedAt },
                ...(session.assistantID ? { assistant: { assistantID: session.assistantID, ...(session.assistantName ? { name: session.assistantName } : {}) } } : {}),
                ...(worktree ? { worktree } : {}),
                ...(workspaceId ? { workspaceId } : {}),
              },
            },
            ...(session.parentID ? { parentID: session.parentID } : {}),
            ...(session.hasChildren ? { hasChildren: true } : {}),
          });
        })
        .filter(isVisibleSession),
    }));
    return {
      directories,
      pinnedSessionIds: pinRows.map((row) => row.id),
      supportsTaskSettle: true,
    };
  };

  const remove = db.transaction((sessionID) => {
    if (typeof sessionID !== 'string' || !sessionID) return false;
    const key = runtimeKey();
    const parent = parentForChild.get(key, sessionID);
    const pinResult = deletePin.run(key, sessionID);
    const settleResult = deleteSettle.run(key, sessionID);
    const result = db.prepare('DELETE FROM session_summary WHERE runtime_key = ? AND session_id = ?').run(key, sessionID);
    deleteChildrenWithParent.run(key, sessionID);
    deleteChild.run(key, sessionID);
    if (parent) {
      setHasChildren.run(
        toBooleanInt(Number(countChildrenForParent.get(key, parent.directory, parent.parentID)?.count ?? 0) > 0),
        key,
        parent.directory,
        parent.parentID,
      );
    }
    return result.changes > 0 || pinResult.changes > 0 || settleResult.changes > 0;
  });

  /**
   * Lookup a session by id across all directories for the current runtime.
   * Used for deep-link /session/$id when the UI list has not hydrated the row.
   */
  function findBySessionId(sessionID) {
    if (typeof sessionID !== 'string' || !sessionID) return null;
    const key = runtimeKey();
    const row = db.prepare(`
      SELECT directory, session_id AS id, title, created_at AS createdAt, updated_at AS updatedAt,
        activity_updated_at AS activityUpdatedAt, archived_at AS archivedAt,
        parent_id AS parentID, has_children AS hasChildren,
        assistant_id AS assistantID, assistant_name AS assistantName, model_json AS modelJson,
        worktree_json AS worktreeJson, workspace_id AS workspaceId, project_id AS projectID
      FROM session_summary
      WHERE runtime_key = ? AND session_id = ?
      ORDER BY activity_updated_at DESC, updated_at DESC
      LIMIT 1
    `).get(key, sessionID);
    if (!row || typeof row.directory !== 'string' || !row.directory) return null;
    const worktree = row.worktreeJson ? worktreeFromJson(row.worktreeJson) : null;
    const workspaceId = normalizeWorkspaceId(row.workspaceId);
    const yuriMeta = {
      ...(worktree ? { worktree } : {}),
      ...(workspaceId ? { workspaceId } : {}),
    };
    return {
      id: row.id,
      directory: normalizeDirectory(row.directory),
      title: typeof row.title === 'string' ? row.title : '',
      ...(row.modelJson ? { model: modelFromJson(row.modelJson) } : {}),
      ...(normalizeWorkspaceId(row.projectID) ? { projectID: normalizeWorkspaceId(row.projectID) } : {}),
      ...(Object.keys(yuriMeta).length > 0 ? { metadata: { yuri: yuriMeta } } : {}),
      createdAt: toTimestamp(row.createdAt),
      updatedAt: toTimestamp(row.updatedAt),
      activityUpdatedAt: toTimestamp(row.activityUpdatedAt),
      archivedAt: toTimestamp(row.archivedAt),
      parentID: typeof row.parentID === 'string' ? row.parentID : null,
      hasChildren: Boolean(row.hasChildren),
      assistantID: typeof row.assistantID === 'string' ? row.assistantID : null,
      assistantName: typeof row.assistantName === 'string' ? row.assistantName : null,
    };
  }

  const touchActivity = (sessionID, observedAt, key = runtimeKey()) => {
    if (typeof sessionID !== 'string' || !sessionID) return false;
    const timestamp = toTimestamp(observedAt);
    if (!timestamp) return false;
    const result = db.prepare(`
      UPDATE session_summary
      SET activity_updated_at = ?
      WHERE runtime_key = ? AND session_id = ? AND activity_updated_at < ?
    `).run(timestamp, key, sessionID, timestamp);
    return result.changes > 0;
  };
  const touchUserActivity = db.transaction((sessionID, observedAt) => {
    if (typeof sessionID !== 'string' || !sessionID) return false;
    const timestamp = toTimestamp(observedAt);
    if (!timestamp) return false;
    const key = runtimeKey();
    const touched = touchActivity(sessionID, timestamp, key);
    const expired = expireSettle.run(key, sessionID, timestamp).changes > 0;
    return touched || expired;
  });

  const adoptUserActivity = db.transaction((session, activityAt) => {
    const result = upsertMutation(session, now(), { userActivityAt: activityAt });
    if (!result.accepted || !isVisibleSession(session) || session.time?.archived) return result.changed;
    const touched = touchUserActivity(session.id, activityAt);
    return result.changed || touched;
  });

  const updateModel = db.transaction((sessionID, model, observedAt, sequence) => {
    const normalized = normalizeModel(model);
    const timestamp = toTimestamp(observedAt);
    if (!sessionID || !normalized || !timestamp) return false;
    const key = runtimeKey();
    const previous = db.prepare(`SELECT model_json AS modelJson, model_updated_at AS modelUpdatedAt,
      model_sequence AS modelSequence FROM session_summary WHERE runtime_key = ? AND session_id = ?`).get(key, sessionID);
    if (!previous) return false;
    const seq = Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : null;
    if (seq != null && previous.modelSequence != null
      ? seq <= previous.modelSequence
      : timestamp < previous.modelUpdatedAt) return false;
    const modelJson = JSON.stringify(normalized);
    if (previous.modelJson === modelJson && previous.modelUpdatedAt === timestamp && previous.modelSequence === seq) return false;
    writeModel.run({ runtimeKey: key, id: sessionID, modelJson,
      modelUpdatedAt: Math.max(timestamp, previous.modelUpdatedAt), modelSequence: seq });
    return previous.modelJson !== modelJson;
  });

  const rename = (sessionID, title, observedAt) => {
    if (typeof sessionID !== 'string' || !sessionID || typeof title !== 'string') return false;
    const timestamp = toTimestamp(observedAt);
    if (!timestamp) return false;
    const key = runtimeKey();
    if (!isVisibleSession({ title })) {
      const current = db.prepare('SELECT updated_at FROM session_summary WHERE runtime_key = ? AND session_id = ?').get(key, sessionID);
      return current && current.updated_at <= timestamp ? remove(sessionID) : false;
    }
    const result = db.prepare(`
      UPDATE session_summary SET title = ?, updated_at = ?
      WHERE runtime_key = ? AND session_id = ? AND updated_at <= ?
        AND (title != ? OR updated_at != ?)
    `).run(title, timestamp, key, sessionID, timestamp, title, timestamp);
    return result.changes > 0;
  };

  const updateStatus = (sessionID, status, observedAt) => {
    if (typeof sessionID !== 'string' || !sessionID) return false;
    if (status !== 'busy' && status !== 'retry' && status !== 'idle') return false;
    const timestamp = toTimestamp(observedAt);
    if (!timestamp) return false;
    const result = db.prepare(`
      UPDATE session_summary
      SET status = ?, status_changed_at = ?
      WHERE runtime_key = ? AND session_id = ? AND status_changed_at <= ?
    `).run(status, timestamp, runtimeKey(), sessionID, timestamp);
    return result.changes > 0;
  };

  const setPinned = db.transaction((sessionID, pinnedAt = Date.now()) => {
    if (typeof sessionID !== 'string' || !sessionID) return false;
    const timestamp = toTimestamp(pinnedAt);
    if (!timestamp) return false;
    const key = runtimeKey();
    upsertPin.run(key, sessionID, timestamp);
    writeSummaryPinnedAt.run(timestamp, key, sessionID);
    return true;
  });

  const clearPinned = db.transaction((sessionID) => {
    if (typeof sessionID !== 'string' || !sessionID) return false;
    const key = runtimeKey();
    const pinResult = deletePin.run(key, sessionID);
    const summaryResult = writeSummaryPinnedAt.run(null, key, sessionID);
    return pinResult.changes > 0 || summaryResult.changes > 0;
  });

  const clearSettleOverride = (sessionID) => {
    if (typeof sessionID !== 'string' || !sessionID) return false;
    return deleteSettle.run(runtimeKey(), sessionID).changes > 0;
  };
  const writeSettleOverride = db.transaction((sessionID, override, unpin = false) => {
    if (typeof sessionID !== 'string' || !sessionID) return false;
    const key = runtimeKey(), timestamp = now();
    ensureSettleBaseline(key, timestamp);
    upsertSettle.run(key, sessionID, override, timestamp);
    if (unpin) {
      deletePin.run(key, sessionID);
      writeSummaryPinnedAt.run(null, key, sessionID);
    }
    return true;
  });
  const setSettled = (sessionID, { unpin = false } = {}) => writeSettleOverride(sessionID, 'settled', unpin);
  const clearSettled = (sessionID) => writeSettleOverride(sessionID, 'active');

  const replaceChildSessions = db.transaction((directory, parentSessionID, children) => {
    const normalizedDirectory = normalizeDirectory(directory);
    if (!normalizedDirectory || typeof parentSessionID !== 'string' || !parentSessionID) return false;
    const key = runtimeKey();
    const childIDs = Array.isArray(children)
      ? children
        .filter((child) => child && typeof child.id === 'string' && child.id)
        .map((child) => child.id)
      : [];
    deleteChildrenForParent.run(key, normalizedDirectory, parentSessionID);
    for (const childID of childIDs) insertChild.run(key, normalizedDirectory, childID, parentSessionID);
    const result = setHasChildren.run(toBooleanInt(childIDs.length > 0), key, normalizedDirectory, parentSessionID);
    return result.changes > 0;
  });

  const removeEmptyDirectory = (directory) => db.prepare(`
    DELETE FROM runtime_directory WHERE runtime_key = ? AND directory = ? AND has_more = 0
      AND NOT EXISTS (SELECT 1 FROM session_summary s
        WHERE s.runtime_key = runtime_directory.runtime_key AND s.directory = runtime_directory.directory)
      AND NOT EXISTS (SELECT 1 FROM session_child c
        WHERE c.runtime_key = runtime_directory.runtime_key AND c.directory = runtime_directory.directory)
  `).run(runtimeKey(), directory).changes > 0;

  try { reconcileDirectoryAliases(runtimeKey()); } catch (error) { db.close(); throw error; }
  // v2 reruns the bounded pass once so indexed rows gain the OpenCode project reference.
  const historyKey = () => `history_backfill:model_project_ref_v2:${runtimeKey()}`;
  const getHistoryBackfill = () => {
    const row = db.prepare('SELECT value FROM session_index_meta WHERE key = ?').get(historyKey());
    return row ? JSON.parse(row.value) : null;
  };
  const commitHistoryPage = db.transaction(({ sessions, progress, expectedRuntimeKey }) => {
    if (expectedRuntimeKey !== runtimeKey()) return false;
    for (const session of sessions) {
      // Live events and already indexed summaries win over historical reads.
      const existing = findBySessionId(session.id);
      if (!existing) {
        upsert(session);
        const directory = normalizeDirectory(session?.location?.directory ?? session?.directory);
        // The bounded 30-day import is not proof that older history is empty.
        db.prepare('UPDATE runtime_directory SET has_more = 1 WHERE runtime_key = ? AND directory = ? AND last_full_synced_at = 0')
          .run(expectedRuntimeKey, directory);
      } else if (isVisibleSession(session) && !session.time?.archived) {
        const model = existing.model ? null : normalizeModel(session.model);
        if (model) writeModel.run({ runtimeKey: expectedRuntimeKey, id: session.id,
          modelJson: JSON.stringify(model), modelUpdatedAt: toTimestamp(session.time?.updated), modelSequence: null });
        const projectID = existing.projectID ? null : normalizeWorkspaceId(session.projectID);
        if (projectID) {
          db.prepare('UPDATE session_summary SET project_id = ? WHERE runtime_key = ? AND session_id = ? AND project_id IS NULL')
            .run(projectID, expectedRuntimeKey, session.id);
        }
      }
    }
    db.prepare('INSERT OR REPLACE INTO session_index_meta(key, value) VALUES (?, ?)')
      .run(historyKey(), JSON.stringify(progress));
    return true;
  });
  return {
    getHistoryBackfill,
    commitHistoryPage,
    replaceDirectory,
    removeEmptyDirectory,
    replaceDirectories,
    upsert,
    upsertAndReportChange,
    touchActivity,
    touchUserActivity,
    adoptUserActivity,
    updateStatus,
    updateModel,
    rename,
    move,
    setPinned,
    clearPinned,
    setSettled,
    clearSettled,
    clearSettleOverride,
    remove,
    findBySessionId,
    replaceChildSessions,
    snapshot,
    getRuntimeKey: runtimeKey,
    close: () => db.close(),
  };
};
