import { guard } from 'radashi';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanupSupersededContactErrors, ensureAssistantSchema } from '../domains/assistants/schema.ts';
import type { GatewayConfigData } from './config.ts';
import { openSqliteDb, type SqliteDb } from './sqlite.ts';
import { errorMessage, isRecord, trimTrailingSlashes } from './values.ts';

export const LEGACY_MIGRATION_VERSION = 6;
/** Highest version reachable without the production-only assistant migration added in v4. */
const PRE_ASSISTANT_MIGRATION_VERSION = 3;
const MARKER_FILENAME = '.yuri-legacy-migration-v1.json';
const GATEWAY_LOCAL_RUNTIME_KEY = crypto.createHash('sha256').update('local-managed-opencode').digest('hex');
const CONTENT_SEARCH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS_PER_PROJECT = 30;
const MAX_TOTAL_SESSIONS = 5000;

/** Settings keys that carry live production identity/secrets and must stay isolated in dev mode. */
const DEV_REDACTED_SETTINGS_KEYS = new Set([
  'privateRelay',
  'relayHostId',
  'relayHostToken',
  'relayUrl',
  'relayClientTokens',
  'remoteClients',
  'pairedClients',
  'uiPasswordHash',
  'desktopLanAccessEnabled',
  'publicOrigin',
]);

export interface LegacyMigrationSources {
  readonly yuriConfigDir?: string;
  readonly electronAppDataDir?: string;
  readonly opencodeDataDir?: string;
}

export interface LegacyMigrationSummary {
  readonly ran: boolean;
  readonly skippedReason?: string;
  readonly settingsMigrated: boolean;
  readonly projectsMigrated: number;
  readonly assistantsMigrated: number;
  readonly scheduledTasksMigrated: number;
  readonly sessionIndexMigrated: boolean;
  readonly sessionsMigrated: number;
  readonly contentSearchMigrated: boolean;
  readonly contentSearchSessionsMigrated: number;
  readonly contentSearchMessagesMigrated: number;
  readonly auxFilesCopied: string[];
  readonly assistantDbMerged?: boolean;
  readonly assistantMergedSources?: string[];
  readonly assistantAttachmentsCopied?: boolean;
  readonly remoteHostsMigrated?: boolean;
  readonly remoteProjectsMigrated?: number;
}

interface RawSessionV2Row {
  id: string;
  project_id: string | null;
  parent_id: string | null;
  directory: string | null;
  title: string | null;
  metadata: string | null;
  cost: number | null;
  tokens_input: number | null;
  tokens_output: number | null;
  tokens_reasoning: number | null;
  tokens_cache_read: number | null;
  tokens_cache_write: number | null;
  agent: string | null;
  model: string | null;
  time_created: number | null;
  time_updated: number | null;
  time_archived: number | null;
  time_idle: number | null;
  idle_outcome: string | null;
}

const normalizeDir = (value: unknown): string | null => {
  if (typeof value !== 'string' || !value.trim()) return null;
  return trimTrailingSlashes(value.trim());
};

const safeJsonParse = <T = unknown>(raw: string | null | undefined): T | undefined => {
  if (!raw || typeof raw !== 'string') return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
};

const isEphemeralTestPath = (targetPath: string): boolean => {
  const normalized = targetPath.replace(/\\/g, '/');
  if (
    normalized.startsWith('/tmp/') ||
    normalized.startsWith('/private/tmp/') ||
    normalized.startsWith('/var/folders/') ||
    normalized.startsWith('/private/var/folders/')
  ) {
    return true;
  }
  const sysTmp = os.tmpdir().replace(/\\/g, '/').replace(/\/+$/, '');
  return Boolean(sysTmp && (normalized === sysTmp || normalized.startsWith(`${sysTmp}/`)));
};

function resolveDefaultLegacySources(): Required<LegacyMigrationSources> {
  const home = os.homedir();
  const yuriConfigDir = path.join(home, '.config', 'yuri');
  const electronAppDataDir =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Yuri')
      : process.platform === 'win32'
        ? path.join(process.env.APPDATA || home, 'Yuri')
        : path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'yuri');
  const opencodeDataDir =
    process.env.OPENCODE_DATA_DIR?.trim() ||
    path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode');
  return { yuriConfigDir, electronAppDataDir, opencodeDataDir };
}

function sameResolvedPath(a: string, b: string): boolean {
  try {
    return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  } catch {
    return a === b;
  }
}

function writeJsonAtomicSync(targetPath: string, payload: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode });
    fs.renameSync(tmp, targetPath);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
  }
}

function copyDirIfMissing(srcDir: string, dstDir: string): boolean {
  if (!fs.existsSync(srcDir) || fs.existsSync(dstDir)) return false;
  return guard(() => {
    fs.cpSync(srcDir, dstDir, { recursive: true, errorOnExist: false });
    return true;
  }) ?? false;
}

function copyFileIfMissing(srcFile: string, dstFile: string, mode?: number): boolean {
  if (!fs.existsSync(srcFile) || fs.existsSync(dstFile)) return false;
  return guard(() => {
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    fs.copyFileSync(srcFile, dstFile);
    if (mode !== undefined) fs.chmodSync(dstFile, mode);
    return true;
  }) ?? false;
}

/**
 * File-level additive copy: existing destination files are never replaced, symlinks are not
 * followed, and each file appears atomically so an interrupted copy is retried next time.
 */
function copyMissingFiles(srcDir: string, dstDir: string): { copied: number; failed: boolean } {
  const result = { copied: 0, failed: false };
  const walk = (from: string, to: string) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const source = path.join(from, entry.name);
      const target = path.join(to, entry.name);
      try {
        if (entry.isDirectory()) {
          walk(source, target);
        } else if (entry.isFile() && !fs.existsSync(target)) {
          fs.mkdirSync(to, { recursive: true, mode: 0o700 });
          const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
          try {
            fs.copyFileSync(source, tmp);
            fs.chmodSync(tmp, 0o600);
            fs.renameSync(tmp, target);
            result.copied += 1;
          } finally {
            fs.rmSync(tmp, { force: true });
          }
        }
      } catch {
        result.failed = true;
      }
    }
  };
  try {
    if (fs.existsSync(srcDir)) walk(srcDir, dstDir);
  } catch {
    result.failed = true;
  }
  return result;
}

function migrateSpeechConfig(srcSpeechDir: string, dstSpeechDir: string): boolean {
  if (!fs.existsSync(srcSpeechDir)) return false;
  // Never overwrite voice settings that the user has already saved in the target profile.
  if (fs.existsSync(path.join(dstSpeechDir, 'settings.json'))) return false;
  const candidates = ['settings.json', 'volcengine.json'];
  const toCopy = candidates.filter(
    (name) => fs.existsSync(path.join(srcSpeechDir, name)) && !fs.existsSync(path.join(dstSpeechDir, name)),
  );
  if (toCopy.length === 0) return false;
  try {
    fs.mkdirSync(dstSpeechDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dstSpeechDir, 0o700);
    let copied = false;
    for (const name of toCopy) {
      if (copyFileIfMissing(path.join(srcSpeechDir, name), path.join(dstSpeechDir, name), 0o600)) {
        copied = true;
      }
    }
    return copied;
  } catch {
    return false;
  }
}

function tableExists(db: SqliteDb, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get<{ name: string }>(tableName);
  return Boolean(row?.name);
}

function tableColumns(db: SqliteDb, tableName: string): string[] {
  return db
    .prepare(`PRAGMA table_info(${tableName})`)
    .all<{ name: string }>()
    .map((col) => col.name);
}

function copyCommonRows(
  srcDb: SqliteDb,
  dstDb: SqliteDb,
  tableName: string,
  options: {
    orderBy?: string;
    /** Return null to skip a source row. */
    mapRow?: (row: Record<string, unknown>) => Record<string, unknown> | null;
  } = {},
): number {
  if (!tableExists(srcDb, tableName) || !tableExists(dstDb, tableName)) return 0;
  const srcCols = new Set(tableColumns(srcDb, tableName));
  const dstCols = tableColumns(dstDb, tableName);
  const shared = dstCols.filter((col) => srcCols.has(col));
  if (shared.length === 0) return 0;

  const selectSql = `SELECT ${shared.join(', ')} FROM ${tableName}${options.orderBy ? ` ORDER BY ${options.orderBy}` : ''}`;
  const insertSql = `INSERT OR IGNORE INTO ${tableName} (${shared.join(', ')}) VALUES (${shared.map(() => '?').join(', ')})`;
  const rows = srcDb.prepare(selectSql).all<Record<string, unknown>>();
  if (rows.length === 0) return 0;

  const insert = dstDb.prepare(insertSql);
  let inserted = 0;
  dstDb.transaction(() => {
    for (const sourceRow of rows) {
      const row = options.mapRow ? options.mapRow(sourceRow) : sourceRow;
      if (!row) continue;
      const res = insert.run(...shared.map((col) => row[col] ?? null));
      inserted += res.changes;
    }
  });
  return inserted;
}

function migrateSettings(
  srcSettingsPath: string,
  dstSettingsPath: string,
  devMode: boolean,
): { migrated: boolean; projects: Array<Record<string, unknown>> } {
  if (!fs.existsSync(srcSettingsPath)) return { migrated: false, projects: [] };
  const srcRaw = safeJsonParse<Record<string, unknown>>(fs.readFileSync(srcSettingsPath, 'utf8'));
  if (!isRecord(srcRaw)) return { migrated: false, projects: [] };

  const existing = fs.existsSync(dstSettingsPath)
    ? safeJsonParse<Record<string, unknown>>(fs.readFileSync(dstSettingsPath, 'utf8'))
    : undefined;
  const existingObj = isRecord(existing) ? existing : {};
  const existingProjects = Array.isArray(existingObj.projects) ? existingObj.projects : [];
  if (existingProjects.length > 0) {
    return {
      migrated: false,
      projects: existingProjects.filter(isRecord),
    };
  }

  const rawProjects = Array.isArray(srcRaw.projects) ? srcRaw.projects : [];
  const cleanProjects: Array<Record<string, unknown>> = [];
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();

  for (const entry of rawProjects) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    const rawPath = typeof entry.path === 'string' ? entry.path.trim() : '';
    if (!id || !rawPath || seenIds.has(id)) continue;
    const isRemote = typeof entry.hostId === 'string' && entry.hostId.trim().length > 0;
    if (!isRemote && isEphemeralTestPath(rawPath) && !fs.existsSync(rawPath)) {
      continue;
    }
    const normPath = normalizeDir(rawPath) ?? rawPath;
    if (!isRemote && seenPaths.has(normPath)) continue;
    seenIds.add(id);
    if (!isRemote) seenPaths.add(normPath);
    cleanProjects.push({ ...entry, id, path: rawPath });
  }

  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(srcRaw)) {
    if (devMode && DEV_REDACTED_SETTINGS_KEYS.has(key)) continue;
    merged[key] = value;
  }
  // Keep any settings already present in destination (e.g., bootstrap tokens/overrides).
  for (const [key, value] of Object.entries(existingObj)) {
    if (key !== 'projects' && value !== undefined) {
      merged[key] = value;
    }
  }
  merged.projects = cleanProjects;

  const activeId = typeof merged.activeProjectId === 'string' ? merged.activeProjectId : '';
  if (!cleanProjects.some((p) => p.id === activeId)) {
    const first = cleanProjects[0];
    if (first && typeof first.id === 'string') {
      merged.activeProjectId = first.id;
      if (typeof first.path === 'string') merged.lastDirectory = first.path;
    }
  }

  writeJsonAtomicSync(dstSettingsPath, merged, 0o600);
  return { migrated: true, projects: cleanProjects };
}

const ASSISTANT_TABLES = [
  'assistant_meta',
  'assistant_v2',
  'assistant_topic',
  'assistant_turn',
  'assistant_session_history',
  'assistant_contact_message',
  'assistant_contact_part',
  'assistant_contact_watch',
  'assistant_contact_context_boundary',
  'assistant_contact_summary',
  'assistant_contact_generation',
  'assistant_contact_read_state',
  'assistant_contact_attachment',
  'assistant_project_watch',
  'assistant_project_watch_delivery',
  'assistant_scheduled_task',
  'assistant_scheduled_result',
  'assistant_share_operation',
  'assistant_memory',
] as const;

/** Tables a gateway-side chat reset empties; legacy rows must not come back afterwards. */
const ASSISTANT_TRANSCRIPT_TABLES = new Set<string>([
  'assistant_contact_message',
  'assistant_contact_watch',
  'assistant_contact_context_boundary',
  'assistant_contact_summary',
  'assistant_contact_read_state',
  'assistant_contact_attachment',
]);

function normalizeSourceKey(targetPath: string): string {
  try {
    return path.resolve(targetPath);
  } catch {
    return targetPath;
  }
}

function hasSourceKey(keys: ReadonlySet<string>, targetPath: string): boolean {
  const normalized = normalizeSourceKey(targetPath);
  if (keys.has(normalized)) return true;
  for (const existing of keys) {
    if (sameResolvedPath(existing, normalized)) return true;
  }
  return false;
}

function hasNonEmptyWalSidecar(dbPath: string): boolean {
  try {
    return fs.statSync(`${dbPath}-wal`).size > 0;
  } catch {
    return false;
  }
}

function toImmutableSqliteUri(dbPath: string): string {
  const resolved = path.resolve(dbPath).replace(/\\/g, '/');
  const prefixed = resolved.startsWith('/') ? resolved : `/${resolved}`;
  return `file:${encodeURI(prefixed).replace(/\?/g, '%3F').replace(/#/g, '%23')}?immutable=1`;
}

/**
 * Opens a legacy SQLite database without mutating user tables.
 *
 * SQLite WAL-mode databases cleanly closed by older hosts remove `-wal`/`-shm` while keeping WAL
 * format bytes in the header. `bun:sqlite` rejects `{ readonly: true }` on such files with
 * `SQLITE_CANTOPEN` because SQLite cannot create `-shm` read-only. In that case we reopen with
 * `readwrite + create: false + PRAGMA query_only = ON` (preserving any uncheckpointed `-wal`),
 * and only fall back to `?immutable=1` when the path is non-writable and no non-empty `-wal` exists.
 */
async function openLegacySourceSqlite(dbPath: string): Promise<SqliteDb> {
  try {
    const db = await openSqliteDb(dbPath, { readonly: true, foreignKeys: false });
    try {
      // Force SQLite to open the header/WAL index immediately so WAL-without-shm fails here.
      db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
      return db;
    } catch (err) {
      db.close();
      throw err;
    }
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    const msg = errorMessage(err);
    const isCantOpen =
      code === 'SQLITE_CANTOPEN' ||
      code === 'SQLITE_READONLY' ||
      msg.includes('unable to open database file');
    if (!isCantOpen) throw err;

    try {
      const db = await openSqliteDb(dbPath, {
        readonly: false,
        create: false,
        foreignKeys: false,
        wal: false,
      });
      try {
        db.exec('PRAGMA query_only = ON');
        db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
        return db;
      } catch (retryErr) {
        db.close();
        throw retryErr;
      }
    } catch (rwErr) {
      if (!hasNonEmptyWalSidecar(dbPath)) {
        const db = await openSqliteDb(toImmutableSqliteUri(dbPath), {
          readonly: true,
          foreignKeys: false,
        });
        try {
          db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
          return db;
        } catch (immutableErr) {
          db.close();
          throw immutableErr;
        }
      }
      throw rwErr;
    }
  }
}

/**
 * Merges every legacy assistant table from one or more source DBs into the gateway DB in one
 * transaction. Existing gateway rows always win, and assistants deleted or reset in the gateway
 * do not get their legacy data back. When multiple candidate sources contain assistants, the most
 * recently updated source is merged first so fresher rows win INSERT OR IGNORE.
 */
async function migrateAssistants(
  srcAssistantsDbPaths: readonly string[],
  dstAssistantsDbPath: string,
): Promise<{ assistantsMigrated: number; mergedSources: string[]; failed: boolean }> {
  const uniqueSources = srcAssistantsDbPaths.filter(
    (candidate, idx, arr) =>
      !sameResolvedPath(candidate, dstAssistantsDbPath) &&
      arr.findIndex((p) => sameResolvedPath(p, candidate)) === idx,
  );
  if (uniqueSources.length === 0) {
    return { assistantsMigrated: 0, mergedSources: [], failed: false };
  }

  const mergedSources: string[] = [];
  const openedSources: Array<{ path: string; db: SqliteDb; maxUpdated: number }> = [];
  let failed = false;

  for (const srcPath of uniqueSources) {
    const key = normalizeSourceKey(srcPath);
    if (!fs.existsSync(srcPath)) {
      mergedSources.push(key);
      continue;
    }
    let srcDb: SqliteDb | null = null;
    try {
      srcDb = await openLegacySourceSqlite(srcPath);
      if (!tableExists(srcDb, 'assistant_v2')) {
        srcDb.close();
        mergedSources.push(key);
        continue;
      }
      const stats = srcDb
        .prepare('SELECT COUNT(*) AS count, COALESCE(MAX(updated_at), 0) AS maxUpdated FROM assistant_v2')
        .get<{ count: number; maxUpdated: number }>();
      if (!stats || Number(stats.count ?? 0) === 0) {
        srcDb.close();
        mergedSources.push(key);
        continue;
      }
      openedSources.push({ path: key, db: srcDb, maxUpdated: Number(stats.maxUpdated ?? 0) });
      srcDb = null;
    } catch (error) {
      srcDb?.close();
      failed = true;
      console.warn(
        `[legacy-migration] assistants merge failed (${srcPath}):`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  if (openedSources.length === 0) {
    return { assistantsMigrated: 0, mergedSources, failed };
  }

  // Merge fresher legacy sources first so INSERT OR IGNORE preserves the latest user edits.
  openedSources.sort((a, b) => b.maxUpdated - a.maxUpdated);

  let dstDb: SqliteDb | null = null;
  try {
    dstDb = await openSqliteDb(dstAssistantsDbPath, { foreignKeys: false });
    ensureAssistantSchema(dstDb, Date.now());
    const target = dstDb;

    const added = target.transaction(() => {
      const ids = (sql: string) => new Set(target.prepare(sql).all<{ id: string }>().map((row) => row.id));
      const hadAssistants = Boolean(target.prepare('SELECT 1 FROM assistant_v2 LIMIT 1').get());
      const deleted = ids('SELECT assistant_id AS id FROM assistant_v2 WHERE tombstone_at IS NOT NULL');
      // v1-v3 never copied generations, so any existing one comes from a reset made in the gateway.
      const reset = ids('SELECT assistant_id AS id FROM assistant_contact_generation WHERE generation > 0');
      const messagesWithParts = ids('SELECT DISTINCT message_id AS id FROM assistant_contact_part');
      const messageExists = target.prepare('SELECT 1 FROM assistant_contact_message WHERE message_id = ?');
      const watchExists = target.prepare('SELECT 1 FROM assistant_project_watch WHERE id = ?');
      const deliveryIdTaken = target.prepare('SELECT 1 FROM assistant_project_watch_delivery WHERE id = ?');
      let pinned = Boolean(
        target.prepare('SELECT 1 FROM assistant_v2 WHERE pinned_at IS NOT NULL AND tombstone_at IS NULL').get(),
      );
      const assistantExists = target.prepare('SELECT 1 FROM assistant_v2 WHERE assistant_id = ?');

      let assistantsCopied = 0;
      let rowsCopied = 0;
      let maxLegacyRevision = 0;

      for (const { db: source } of openedSources) {
        if (tableExists(source, 'assistant_meta')) {
          const rev =
            Number(
              source.prepare("SELECT value FROM assistant_meta WHERE key = 'revision'").get<{ value: string }>()?.value,
            ) || 0;
          if (rev > maxLegacyRevision) maxLegacyRevision = rev;
        }
        for (const table of ASSISTANT_TABLES) {
          const copied = copyCommonRows(source, target, table, {
            orderBy:
              table === 'assistant_v2' && tableColumns(source, table).includes('pinned_at')
                ? 'pinned_at DESC'
                : table === 'assistant_project_watch_delivery'
                  ? 'id'
                  : undefined,
            mapRow: (row) => {
              const assistantID = String(row.assistant_id ?? '');
              if (table === 'assistant_v2') {
                // Only one live pin is allowed; an unpinned copy beats a silently ignored assistant.
                if (row.pinned_at == null || row.tombstone_at || assistantExists.get(assistantID)) return row;
                if (pinned) return { ...row, pinned_at: null };
                pinned = true;
                return row;
              }
              if (deleted.has(assistantID)) return null;
              if (ASSISTANT_TRANSCRIPT_TABLES.has(table) && reset.has(assistantID)) return null;
              if (table === 'assistant_contact_part') {
                const messageID = String(row.message_id);
                return !messagesWithParts.has(messageID) && messageExists.get(messageID) ? row : null;
              }
              if (table === 'assistant_project_watch_delivery') {
                if (!watchExists.get(row.watch_id)) return null;
                return deliveryIdTaken.get(row.id) ? { ...row, id: null } : row;
              }
              return row;
            },
          });
          rowsCopied += copied;
          if (table === 'assistant_v2') assistantsCopied += copied;
        }
      }

      if (rowsCopied > 0) {
        // Keep the snapshot revision monotonic so clients holding the old one refetch.
        target
          .prepare(
            `UPDATE assistant_meta SET value = MAX(CAST(value AS INTEGER), CAST(? AS INTEGER)) + CAST(? AS INTEGER)
             WHERE key = 'revision'`,
          )
          .run(maxLegacyRevision, hadAssistants ? 1 : 0);
      }
      // Remove errors superseded by merged rows atomically in the same transaction.
      cleanupSupersededContactErrors(target);
      return assistantsCopied;
    });

    for (const entry of openedSources) {
      mergedSources.push(entry.path);
    }
    return { assistantsMigrated: added, mergedSources, failed };
  } catch (error) {
    console.warn('[legacy-migration] assistants merge failed:', error instanceof Error ? error.message : error);
    return { assistantsMigrated: 0, mergedSources, failed: true };
  } finally {
    for (const entry of openedSources) entry.db.close();
    dstDb?.close();
  }
}

function dirHasEntries(dirPath: string): boolean {
  try {
    return fs.existsSync(dirPath) && fs.readdirSync(dirPath).length > 0;
  } catch {
    return false;
  }
}

function copyDirFromSourcesIfMissing(
  sourceDirs: readonly string[],
  dirName: string,
  dstDir: string,
  requiredEntry?: string,
): boolean {
  if (fs.existsSync(dstDir)) {
    if (!requiredEntry || fs.existsSync(path.join(dstDir, requiredEntry))) return false;
  }
  const candidates = sourceDirs.map((dir) => path.join(dir, dirName));
  const hasEntry = (src: string) =>
    requiredEntry ? fs.existsSync(path.join(src, requiredEntry)) : dirHasEntries(src);
  const chosen =
    candidates.find(hasEntry) ??
    candidates.find(dirHasEntries) ??
    candidates.find((src) => fs.existsSync(src));
  if (!chosen) return false;
  if (!fs.existsSync(dstDir)) {
    return copyDirIfMissing(chosen, dstDir);
  }
  return copyMissingFiles(chosen, dstDir).copied > 0;
}

/**
 * Assistant rows plus the attachment bytes, workspaces, and channel DBs they reference. Production only.
 * A merged DB source is never merged again: its copied generations would read as gateway resets, and rows
 * deleted in the gateway since then would come back.
 */
async function migrateAssistantData(
  sourceDirs: readonly string[],
  config: GatewayConfigData,
  alreadyMergedSources: ReadonlySet<string> = new Set(),
) {
  const distinctDirs = sourceDirs.filter(
    (dir, idx, arr) =>
      !sameResolvedPath(dir, config.dataDir) && arr.findIndex((p) => sameResolvedPath(p, dir)) === idx,
  );
  const pendingDbPaths = distinctDirs
    .map((dir) => path.join(dir, 'assistants.sqlite'))
    .filter((dbPath) => !hasSourceKey(alreadyMergedSources, dbPath));

  const dbResult = await migrateAssistants(pendingDbPaths, config.assistantsDbPath);
  const mergedSources = [...alreadyMergedSources];
  for (const source of dbResult.mergedSources) {
    if (!mergedSources.some((existing) => sameResolvedPath(existing, source))) {
      mergedSources.push(source);
    }
  }

  let attachmentsCopied = 0;
  let attachmentsFailed = false;
  for (const dir of distinctDirs) {
    const res = copyMissingFiles(path.join(dir, 'prompt-attachments'), path.join(config.dataDir, 'prompt-attachments'));
    attachmentsCopied += res.copied;
    if (res.failed) attachmentsFailed = true;
  }

  let workspacesCopied = 0;
  for (const dir of distinctDirs) {
    const res = copyMissingFiles(
      path.join(dir, 'assistant-workspaces'),
      path.join(config.dataDir, 'assistant-workspaces'),
    );
    workspacesCopied += res.copied;
  }

  const copiedDirs: string[] = [];
  if (workspacesCopied > 0) copiedDirs.push('assistant-workspaces/');
  for (const dirName of ['channels', 'weixin'] as const) {
    if (copyDirFromSourcesIfMissing(distinctDirs, dirName, path.join(config.dataDir, dirName), 'channel.sqlite')) {
      copiedDirs.push(`${dirName}/`);
    }
  }

  return {
    assistantsMigrated: dbResult.assistantsMigrated,
    attachmentsCopied,
    copiedDirs,
    assistantDbMerged: !dbResult.failed,
    assistantMergedSources: mergedSources,
    assistantAttachmentsCopied: !attachmentsFailed,
  };
}

/** Dev mode never reaches v4, so a later production start still migrates assistant data. */
function markerVersion(
  config: GatewayConfigData,
  assistantData: Awaited<ReturnType<typeof migrateAssistantData>> | undefined,
): number {
  const complete = assistantData?.assistantDbMerged && assistantData.assistantAttachmentsCopied;
  return !config.devMode && complete ? LEGACY_MIGRATION_VERSION : PRE_ASSISTANT_MIGRATION_VERSION;
}

async function migrateScheduledTasks(
  srcProjectsDir: string,
  dstScheduledTasksDbPath: string,
  projects: Array<Record<string, unknown>>,
): Promise<number> {
  if (!fs.existsSync(srcProjectsDir)) return 0;

  const projectIdByPath = new Map<string, string>();
  const projectIdById = new Set<string>();
  for (const project of projects) {
    const id = typeof project.id === 'string' ? project.id : '';
    const p = normalizeDir(project.path);
    if (id) projectIdById.add(id);
    if (id && p) projectIdByPath.set(p, id);
  }

  let dstDb: SqliteDb | null = null;
  try {
    dstDb = await openSqliteDb(dstScheduledTasksDbPath, { foreignKeys: false });
    dstDb.exec(`
      CREATE TABLE IF NOT EXISTS scheduled_task (
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        schedule TEXT NOT NULL,
        execution TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_status TEXT,
        last_error TEXT,
        last_session_id TEXT,
        PRIMARY KEY (project_id, task_id)
      );
    `);

    const existingCount =
      dstDb.prepare('SELECT COUNT(*) AS count FROM scheduled_task').get<{ count: number }>()?.count ?? 0;
    if (existingCount > 0) return 0;

    const entries = fs.readdirSync(srcProjectsDir).filter((name) => name.endsWith('.json') && !name.includes('.tmp-'));
    const insert = dstDb.prepare(`
      INSERT OR IGNORE INTO scheduled_task (
        project_id, task_id, name, enabled, schedule, execution,
        created_at, updated_at, next_run_at, last_run_at, last_status, last_error, last_session_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let migrated = 0;
    const now = Date.now();
    dstDb.transaction(() => {
      for (const fileName of entries) {
        const parsed = safeJsonParse<{ scheduledTasks?: unknown[] }>(
          fs.readFileSync(path.join(srcProjectsDir, fileName), 'utf8'),
        );
        const tasks = Array.isArray(parsed?.scheduledTasks) ? parsed.scheduledTasks : [];
        if (tasks.length === 0) continue;

        const baseId = fileName.slice(0, -'.json'.length);
        let projectId = projectIdById.has(baseId) ? baseId : '';
        if (!projectId && baseId.startsWith('path_')) {
          try {
            const decodedPath = normalizeDir(Buffer.from(baseId.slice('path_'.length), 'base64url').toString('utf8'));
            if (decodedPath && projectIdByPath.has(decodedPath)) {
              projectId = projectIdByPath.get(decodedPath)!;
            }
          } catch {
            // ignore invalid base64url filename
          }
        }
        if (!projectId) continue;

        for (const item of tasks) {
          if (!isRecord(item)) continue;
          const taskId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : '';
          const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '';
          if (!taskId || !name || !isRecord(item.schedule) || !isRecord(item.execution)) continue;
          const state = isRecord(item.state) ? item.state : {};
          const res = insert.run(
            projectId,
            taskId,
            name,
            item.enabled === false ? 0 : 1,
            JSON.stringify(item.schedule),
            JSON.stringify(item.execution),
            typeof state.createdAt === 'number' ? Math.trunc(state.createdAt) : now,
            typeof state.updatedAt === 'number' ? Math.trunc(state.updatedAt) : now,
            typeof state.nextRunAt === 'number' ? Math.trunc(state.nextRunAt) : null,
            typeof state.lastRunAt === 'number' ? Math.trunc(state.lastRunAt) : null,
            typeof state.lastStatus === 'string' ? state.lastStatus : null,
            typeof state.lastError === 'string' ? state.lastError : null,
            typeof state.lastSessionId === 'string' ? state.lastSessionId : null,
          );
          migrated += res.changes;
        }
      }
    });
    return migrated;
  } catch {
    return 0;
  } finally {
    dstDb?.close();
  }
}

async function migrateRemoteHostsDb(
  candidateSrcPaths: readonly string[],
  dstRemoteHostsDbPath: string,
  devMode: boolean,
): Promise<{ migrated: boolean; remoteProjectsMigrated: number }> {
  const uniqueSources = candidateSrcPaths.filter(
    (candidate, idx, arr) =>
      fs.existsSync(candidate) &&
      !sameResolvedPath(candidate, dstRemoteHostsDbPath) &&
      arr.findIndex((p) => sameResolvedPath(p, candidate)) === idx,
  );
  if (uniqueSources.length === 0) {
    return { migrated: true, remoteProjectsMigrated: 0 };
  }

  let dstDb: SqliteDb | null = null;
  let remoteProjectsMigrated = 0;
  let failed = false;
  try {
    fs.mkdirSync(path.dirname(dstRemoteHostsDbPath), { recursive: true });
    dstDb = await openSqliteDb(dstRemoteHostsDbPath, { foreignKeys: false });
    dstDb.exec(`
      CREATE TABLE IF NOT EXISTS remote_project (id TEXT PRIMARY KEY, host_id TEXT NOT NULL, path TEXT NOT NULL,
        remote_project_id TEXT NOT NULL, metadata TEXT NOT NULL, state TEXT NOT NULL, added_at INTEGER NOT NULL, paths TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS remote_project_single_path ON remote_project(host_id, path) WHERE paths IS NULL;
      CREATE TABLE IF NOT EXISTS remote_host_authority (host_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS remote_hub_identity (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS remote_host_receipt (host_id TEXT PRIMARY KEY, connected_at INTEGER, synced_at INTEGER,
        error_code TEXT, error_message TEXT);
      CREATE TABLE IF NOT EXISTS remote_host_display (id TEXT PRIMARY KEY, name TEXT NOT NULL, source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS remote_organization (host_id TEXT NOT NULL, kind TEXT NOT NULL, snapshot TEXT NOT NULL,
        PRIMARY KEY(host_id, kind));
    `);

    const insertProject = dstDb.prepare(
      `INSERT OR IGNORE INTO remote_project
         (id, host_id, path, remote_project_id, metadata, state, added_at, paths)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertDisplay = dstDb.prepare(
      'INSERT OR IGNORE INTO remote_host_display (id, name, source) VALUES (?, ?, ?)',
    );
    const insertOrg = dstDb.prepare(
      'INSERT OR IGNORE INTO remote_organization (host_id, kind, snapshot) VALUES (?, ?, ?)',
    );
    const insertAuthority = dstDb.prepare(
      'INSERT OR IGNORE INTO remote_host_authority (host_id, instance_id) VALUES (?, ?)',
    );
    const insertHubId = dstDb.prepare(
      'INSERT INTO remote_hub_identity (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM remote_hub_identity)',
    );

    const targetDb = dstDb;
    for (const srcPath of uniqueSources) {
      let srcDb: SqliteDb | null = null;
      try {
        srcDb = await openLegacySourceSqlite(srcPath);
        const projects = tableExists(srcDb, 'remote_project')
          ? srcDb
              .prepare(
                `SELECT id, host_id, path, remote_project_id, metadata, state, added_at, paths
                 FROM remote_project`,
              )
              .all<{
                id: string;
                host_id: string;
                path: string;
                remote_project_id: string;
                metadata: string;
                state: string;
                added_at: number;
                paths: string | null;
              }>()
          : [];
        const displays = tableExists(srcDb, 'remote_host_display')
          ? srcDb
              .prepare('SELECT id, name, source FROM remote_host_display')
              .all<{ id: string; name: string; source: string }>()
          : [];
        const orgs = tableExists(srcDb, 'remote_organization')
          ? srcDb
              .prepare('SELECT host_id, kind, snapshot FROM remote_organization')
              .all<{ host_id: string; kind: string; snapshot: string }>()
          : [];
        const authorities = tableExists(srcDb, 'remote_host_authority')
          ? srcDb
              .prepare('SELECT host_id, instance_id FROM remote_host_authority')
              .all<{ host_id: string; instance_id: string }>()
          : [];
        const hubRow =
          !devMode && tableExists(srcDb, 'remote_hub_identity')
            ? srcDb.prepare('SELECT id FROM remote_hub_identity LIMIT 1').get<{ id: string }>()
            : undefined;

        targetDb.transaction(() => {
          if (hubRow?.id) {
            insertHubId.run(hubRow.id);
          }
          for (const row of projects) {
            const res = insertProject.run(
              row.id,
              row.host_id,
              row.path,
              row.remote_project_id,
              row.metadata,
              row.state,
              row.added_at,
              row.paths ?? null,
            );
            remoteProjectsMigrated += Number(res.changes ?? 0);
          }
          for (const row of displays) {
            insertDisplay.run(row.id, row.name, row.source);
          }
          for (const row of orgs) {
            insertOrg.run(row.host_id, row.kind, row.snapshot);
          }
          for (const row of authorities) {
            insertAuthority.run(row.host_id, row.instance_id);
          }
        });
      } catch (err) {
        failed = true;
        console.warn(`[legacy-migration] remote-hosts merge failed (${srcPath}): ${errorMessage(err)}`);
      } finally {
        srcDb?.close();
      }
    }
    return { migrated: !failed, remoteProjectsMigrated };
  } catch (err) {
    console.warn(`[legacy-migration] remote-hosts migration failed: ${errorMessage(err)}`);
    return { migrated: false, remoteProjectsMigrated };
  } finally {
    dstDb?.close();
  }
}

/**
 * Dev mode generates its own Hub identity instead of copying the production one, so a migrated
 * `hubProjectLayout` would carry the legacy hubId and be discarded by the client. Re-key it to
 * the destination hubId while keeping `order` / `collapsed` intact.
 */
async function alignHubProjectLayoutHubId(settingsPath: string, remoteHostsDbPath: string): Promise<boolean> {
  if (!fs.existsSync(settingsPath)) return false;
  const settings = safeJsonParse<Record<string, unknown>>(fs.readFileSync(settingsPath, 'utf8'));
  if (!isRecord(settings) || !isRecord(settings.hubProjectLayout)) return false;
  const layout = settings.hubProjectLayout;

  let db: SqliteDb | null = null;
  let hubId = '';
  try {
    fs.mkdirSync(path.dirname(remoteHostsDbPath), { recursive: true });
    db = await openSqliteDb(remoteHostsDbPath, { foreignKeys: false });
    db.exec('CREATE TABLE IF NOT EXISTS remote_hub_identity (id TEXT PRIMARY KEY)');
    db.prepare('INSERT INTO remote_hub_identity (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM remote_hub_identity)').run(
      crypto.randomUUID(),
    );
    hubId = db.prepare('SELECT id FROM remote_hub_identity LIMIT 1').get<{ id: string }>()?.id ?? '';
  } catch (err) {
    console.warn(`[legacy-migration] hub layout alignment skipped: ${errorMessage(err)}`);
    return false;
  } finally {
    db?.close();
  }
  if (!hubId || layout.hubId === hubId) return false;
  writeJsonAtomicSync(settingsPath, { ...settings, hubProjectLayout: { ...layout, hubId } }, 0o600);
  return true;
}

async function migrateSessionIndexState(
  srcSessionIndexDbPath: string,
  dstSessionIndexDbPath: string,
): Promise<{ migrated: boolean; indexedSessionIds: string[] }> {
  if (!fs.existsSync(srcSessionIndexDbPath)) return { migrated: false, indexedSessionIds: [] };

  const inPlace = sameResolvedPath(srcSessionIndexDbPath, dstSessionIndexDbPath);
  let srcDb: SqliteDb | null = null;
  let dstDb: SqliteDb | null = null;
  try {
    dstDb = await openSqliteDb(dstSessionIndexDbPath, { foreignKeys: false });
    srcDb = inPlace ? dstDb : await openLegacySourceSqlite(srcSessionIndexDbPath);
    if (!tableExists(srcDb, 'session_summary')) return { migrated: false, indexedSessionIds: [] };

    const activeRuntime = inPlace
      ? srcDb
          .prepare(
            `SELECT runtime_key
             FROM session_summary
             WHERE runtime_key != ?
             GROUP BY runtime_key
             ORDER BY MAX(activity_updated_at) DESC, COUNT(*) DESC
             LIMIT 1`,
          )
          .get<{ runtime_key: string }>(GATEWAY_LOCAL_RUNTIME_KEY)
      : srcDb
          .prepare(
            `SELECT runtime_key
             FROM session_summary
             GROUP BY runtime_key
             ORDER BY MAX(activity_updated_at) DESC, COUNT(*) DESC
             LIMIT 1`,
          )
          .get<{ runtime_key: string }>();
    if (!activeRuntime?.runtime_key) return { migrated: false, indexedSessionIds: [] };
    const sourceKey = activeRuntime.runtime_key;

    const indexedSessionIds = srcDb
      .prepare(
        `SELECT DISTINCT session_id
         FROM session_summary
         WHERE runtime_key = ?
         ORDER BY activity_updated_at DESC
         LIMIT ?`,
      )
      .all<{ session_id: string }>(sourceKey, MAX_TOTAL_SESSIONS)
      .map((row) => row.session_id);

    const baselineRow = tableExists(srcDb, 'session_settle_baseline')
      ? srcDb
          .prepare('SELECT baseline_at FROM session_settle_baseline WHERE runtime_key = ?')
          .get<{ baseline_at: number }>(sourceKey)
      : undefined;
    const pinRows = tableExists(srcDb, 'session_pin')
      ? srcDb
          .prepare('SELECT session_id, pinned_at FROM session_pin WHERE runtime_key = ?')
          .all<{ session_id: string; pinned_at: number }>(sourceKey)
      : [];
    const settleRows = tableExists(srcDb, 'session_settle')
      ? srcDb
          .prepare('SELECT session_id, override, settled_at FROM session_settle WHERE runtime_key = ?')
          .all<{ session_id: string; override: string; settled_at: number }>(sourceKey)
      : [];

    dstDb.exec(`
      CREATE TABLE IF NOT EXISTS session_pin (
        runtime_key TEXT NOT NULL, session_id TEXT NOT NULL, pinned_at INTEGER NOT NULL,
        PRIMARY KEY (runtime_key, session_id)
      );
      CREATE TABLE IF NOT EXISTS session_settle (
        runtime_key TEXT NOT NULL, session_id TEXT NOT NULL,
        override TEXT NOT NULL CHECK (override IN ('settled', 'active')),
        settled_at INTEGER NOT NULL, PRIMARY KEY (runtime_key, session_id)
      );
      CREATE TABLE IF NOT EXISTS session_settle_baseline (
        runtime_key TEXT PRIMARY KEY, baseline_at INTEGER NOT NULL
      );
    `);

    const insertPin = dstDb.prepare(
      'INSERT OR IGNORE INTO session_pin (runtime_key, session_id, pinned_at) VALUES (?, ?, ?)',
    );
    const insertSettle = dstDb.prepare(
      'INSERT OR IGNORE INTO session_settle (runtime_key, session_id, override, settled_at) VALUES (?, ?, ?, ?)',
    );

    const targetDb = dstDb;
    targetDb.transaction(() => {
      if (baselineRow && typeof baselineRow.baseline_at === 'number') {
        targetDb
          .prepare(
            `INSERT INTO session_settle_baseline (runtime_key, baseline_at) VALUES (?, ?)
             ON CONFLICT(runtime_key) DO UPDATE SET baseline_at = MIN(baseline_at, excluded.baseline_at)`,
          )
          .run(GATEWAY_LOCAL_RUNTIME_KEY, baselineRow.baseline_at);
      }
      for (const pin of pinRows) {
        insertPin.run(GATEWAY_LOCAL_RUNTIME_KEY, pin.session_id, pin.pinned_at);
      }
      for (const row of settleRows) {
        if (row.override === 'settled' || row.override === 'active') {
          insertSettle.run(GATEWAY_LOCAL_RUNTIME_KEY, row.session_id, row.override, row.settled_at);
        }
      }
    });

    return { migrated: true, indexedSessionIds };
  } catch {
    return { migrated: false, indexedSessionIds: [] };
  } finally {
    if (srcDb && srcDb !== dstDb) srcDb.close();
    dstDb?.close();
  }
}

export function rawSessionV2ToBuiltinInfo(row: RawSessionV2Row): Record<string, unknown> {
  const directory = row.directory || os.homedir();
  const model = safeJsonParse<Record<string, unknown>>(row.model);
  const metadata = safeJsonParse<Record<string, unknown>>(row.metadata);
  const created = typeof row.time_created === 'number' ? row.time_created : Date.now();
  const updated = typeof row.time_updated === 'number' ? row.time_updated : created;
  return {
    id: row.id,
    ...(row.parent_id ? { parentID: row.parent_id } : {}),
    projectID:
      row.project_id || `prj_${crypto.createHash('sha256').update(directory).digest('hex').slice(0, 16)}`,
    ...(row.agent ? { agent: row.agent } : {}),
    ...(isRecord(model) && typeof model.providerID === 'string'
      ? {
          model: {
            providerID: model.providerID,
            id: typeof model.id === 'string' ? model.id : String(model.modelID ?? ''),
            ...(typeof model.variant === 'string' ? { variant: model.variant } : {}),
          },
        }
      : {}),
    cost: typeof row.cost === 'number' ? row.cost : 0,
    tokens: {
      input: row.tokens_input ?? 0,
      output: row.tokens_output ?? 0,
      reasoning: row.tokens_reasoning ?? 0,
      cache: {
        read: row.tokens_cache_read ?? 0,
        write: row.tokens_cache_write ?? 0,
      },
    },
    ...(row.idle_outcome === 'succeeded' || row.idle_outcome === 'failed' || row.idle_outcome === 'interrupted'
      ? { outcome: row.idle_outcome }
      : {}),
    time: {
      created,
      updated,
      ...(typeof row.time_idle === 'number' ? { idle: row.time_idle } : {}),
      ...(typeof row.time_archived === 'number' && row.time_archived > 0 ? { archived: row.time_archived } : {}),
    },
    ...(row.title ? { title: row.title } : {}),
    ...(isRecord(metadata) ? { metadata } : {}),
    location: { directory },
  };
}

async function migrateOpenCodeSessions(
  opencodeDbPath: string,
  builtinDbPath: string,
  projectDirectories: string[],
  prioritySessionIds: string[],
  options?: { mergeExisting?: boolean },
): Promise<number> {
  if (!fs.existsSync(opencodeDbPath)) return 0;

  let srcDb: SqliteDb | null = null;
  let dstDb: SqliteDb | null = null;
  try {
    srcDb = await openLegacySourceSqlite(opencodeDbPath);
    if (!tableExists(srcDb, 'session_v2')) return 0;

    dstDb = await openSqliteDb(builtinDbPath, { foreignKeys: false });
    dstDb.exec(`
      CREATE TABLE IF NOT EXISTS builtin_sessions (
        id TEXT PRIMARY KEY, updated INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS builtin_messages (
        position INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
        UNIQUE(session_id, id)
      );
    `);

    if (!options?.mergeExisting) {
      const existingCount =
        dstDb.prepare('SELECT COUNT(*) AS count FROM builtin_sessions').get<{ count: number }>()?.count ?? 0;
      if (existingCount > 0) return 0;
    }

    const selectCols = `
      id, project_id, parent_id, directory, title, metadata,
      cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
      agent, model, time_created, time_updated, time_archived, time_idle, idle_outcome
    `;
    const byId = new Map<string, RawSessionV2Row>();
    const since30d = Date.now() - CONTENT_SEARCH_RETENTION_MS;

    // 1. All sessions tracked in Electron's active session-index (chunked IN queries).
    for (let i = 0; i < prioritySessionIds.length && byId.size < MAX_TOTAL_SESSIONS; i += 200) {
      const chunk = prioritySessionIds.slice(i, i + 200);
      if (chunk.length === 0) continue;
      const rows = srcDb
        .prepare(`SELECT ${selectCols} FROM session_v2 WHERE id IN (${chunk.map(() => '?').join(',')})`)
        .all<RawSessionV2Row>(...chunk);
      for (const row of rows) byId.set(row.id, row);
    }

    // 2. All non-archived root sessions updated within the 30-day retention window so global
    // title search (/api/session?search=) and content-search catalog stay in full parity with Electron.
    if (byId.size < MAX_TOTAL_SESSIONS) {
      const recent30d = srcDb
        .prepare(
          `SELECT ${selectCols} FROM session_v2
           WHERE parent_id IS NULL AND (time_archived IS NULL OR time_archived = 0) AND time_updated >= ?
           ORDER BY time_updated DESC
           LIMIT ?`,
        )
        .all<RawSessionV2Row>(since30d, MAX_TOTAL_SESSIONS - byId.size);
      for (const row of recent30d) {
        if (!byId.has(row.id)) byId.set(row.id, row);
      }
    }

    // 3. Top recent root sessions per migrated project directory (covers older projects > 30 days).
    const perDirStmt = srcDb.prepare(
      `SELECT ${selectCols} FROM session_v2
       WHERE directory = ? AND parent_id IS NULL AND (time_archived IS NULL OR time_archived = 0)
       ORDER BY time_updated DESC
       LIMIT ?`,
    );
    for (const dir of projectDirectories) {
      if (byId.size >= MAX_TOTAL_SESSIONS) break;
      const rows = perDirStmt.all<RawSessionV2Row>(dir, MAX_SESSIONS_PER_PROJECT);
      for (const row of rows) {
        if (!byId.has(row.id)) byId.set(row.id, row);
      }
    }

    // 4. Fallback if no projects/index matched: most recent 100 root sessions overall.
    if (byId.size === 0) {
      const recent = srcDb
        .prepare(
          `SELECT ${selectCols} FROM session_v2
           WHERE parent_id IS NULL AND (time_archived IS NULL OR time_archived = 0)
           ORDER BY time_updated DESC
           LIMIT 100`,
        )
        .all<RawSessionV2Row>();
      for (const row of recent) byId.set(row.id, row);
    }

    if (byId.size === 0) return 0;

    const insert = dstDb.prepare(
      'INSERT OR IGNORE INTO builtin_sessions (id, updated, data) VALUES (?, ?, ?)',
    );
    let inserted = 0;
    dstDb.transaction(() => {
      for (const row of byId.values()) {
        const info = rawSessionV2ToBuiltinInfo(row);
        const updated = (info.time as { updated: number }).updated;
        const res = insert.run(row.id, updated, JSON.stringify(info));
        inserted += res.changes;
      }
    });
    return inserted;
  } catch {
    return 0;
  } finally {
    srcDb?.close();
    dstDb?.close();
  }
}

async function pickActiveContentSearchSource(
  candidatePaths: string[],
  dstContentSearchDbPath: string,
): Promise<{ dbPath: string; runtime: string; maxUpdated: number } | null> {
  let best: { dbPath: string; runtime: string; maxUpdated: number } | null = null;
  for (const candidate of candidatePaths) {
    if (!fs.existsSync(candidate)) continue;
    const inPlace = sameResolvedPath(candidate, dstContentSearchDbPath);
    let db: SqliteDb | null = null;
    try {
      db = await openLegacySourceSqlite(candidate);
      if (!tableExists(db, 'search_session') || !tableExists(db, 'search_message')) continue;
      const row = inPlace
        ? db
            .prepare(
              `SELECT runtime, MAX(updated) AS max_updated
               FROM search_session
               WHERE runtime != ?
               GROUP BY runtime
               ORDER BY MAX(updated) DESC, COUNT(*) DESC
               LIMIT 1`,
            )
            .get<{ runtime: string; max_updated: number | null }>(GATEWAY_LOCAL_RUNTIME_KEY)
        : db
            .prepare(
              `SELECT runtime, MAX(updated) AS max_updated
               FROM search_session
               GROUP BY runtime
               ORDER BY MAX(updated) DESC, COUNT(*) DESC
               LIMIT 1`,
            )
            .get<{ runtime: string; max_updated: number | null }>();
      if (!row?.runtime) continue;
      const maxUpdated = Number(row.max_updated ?? 0);
      if (!best || maxUpdated > best.maxUpdated) {
        best = { dbPath: candidate, runtime: row.runtime, maxUpdated };
      }
    } catch {
      // ignore unreadable source candidate
    } finally {
      db?.close();
    }
  }
  return best;
}

async function migrateContentSearch(
  candidateSourcePaths: string[],
  dstContentSearchDbPath: string,
  builtinDbPath: string,
): Promise<{ migrated: boolean; sessions: number; messages: number }> {
  const chosen = await pickActiveContentSearchSource(candidateSourcePaths, dstContentSearchDbPath);
  if (!chosen) return { migrated: false, sessions: 0, messages: 0 };

  const inPlace = sameResolvedPath(chosen.dbPath, dstContentSearchDbPath);
  let srcDb: SqliteDb | null = null;
  let dstDb: SqliteDb | null = null;
  let builtinDb: SqliteDb | null = null;
  try {
    dstDb = await openSqliteDb(dstContentSearchDbPath, { foreignKeys: false });
    srcDb = inPlace ? dstDb : await openLegacySourceSqlite(chosen.dbPath);
    dstDb.exec(`
      CREATE TABLE IF NOT EXISTS search_session(runtime TEXT, id TEXT, directory TEXT, title TEXT, updated REAL, since REAL, indexed_at REAL, PRIMARY KEY(runtime,id));
      CREATE TABLE IF NOT EXISTS search_message(id INTEGER PRIMARY KEY, runtime TEXT, session TEXT, message TEXT, role TEXT, created REAL, body TEXT, UNIQUE(runtime,session,message));
      CREATE INDEX IF NOT EXISTS search_message_scope ON search_message(runtime,session);
      CREATE TABLE IF NOT EXISTS search_coverage(runtime TEXT PRIMARY KEY, started_at REAL NOT NULL, completed_at REAL, since REAL, verified_at REAL);
      CREATE TABLE IF NOT EXISTS search_dirty(runtime TEXT, id TEXT, revision INTEGER NOT NULL, PRIMARY KEY(runtime,id));
      CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(body, content='search_message', content_rowid='id', tokenize='trigram');
    `);

    const since = Date.now() - CONTENT_SEARCH_RETENTION_MS;
    const sourceSessions = srcDb
      .prepare(
        `SELECT id, directory, title, updated, since, indexed_at
         FROM search_session
         WHERE runtime = ? AND updated >= ?`,
      )
      .all<{
        id: string;
        directory: string;
        title: string;
        updated: number;
        since: number;
        indexed_at: number;
      }>(chosen.runtime, since);

    const sourceCoverage = tableExists(srcDb, 'search_coverage')
      ? srcDb
          .prepare(
            `SELECT started_at, completed_at, since, verified_at
             FROM search_coverage
             WHERE runtime = ?`,
          )
          .get<{
            started_at: number;
            completed_at: number | null;
            since: number | null;
            verified_at: number | null;
          }>(chosen.runtime)
      : undefined;

    const readMsgs = srcDb.prepare(
      `SELECT session, message, role, created, body
       FROM search_message
       WHERE runtime = ? AND session = ? AND created >= ?`,
    );

    const targetDb = dstDb;
    let sessionsInserted = 0;
    let messagesInserted = 0;

    targetDb.transaction(() => {
      // Drop FTS row triggers during bulk import, then rebuild FTS and restore triggers atomically.
      targetDb.exec('DROP TRIGGER IF EXISTS search_insert; DROP TRIGGER IF EXISTS search_delete;');
      const insertSession = targetDb.prepare(
        `INSERT OR IGNORE INTO search_session(runtime, id, directory, title, updated, since, indexed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertMessage = targetDb.prepare(
        `INSERT OR IGNORE INTO search_message(runtime, session, message, role, created, body)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );

      for (const s of sourceSessions) {
        const sr = insertSession.run(
          GATEWAY_LOCAL_RUNTIME_KEY,
          s.id,
          s.directory ?? '',
          s.title ?? '',
          s.updated ?? 0,
          s.since ?? since,
          s.indexed_at ?? Date.now(),
        );
        if (sr.changes > 0) {
          sessionsInserted += sr.changes;
          const msgs = readMsgs.all<{
            session: string;
            message: string;
            role: string;
            created: number;
            body: string;
          }>(chosen.runtime, s.id, since);
          for (const m of msgs) {
            const mr = insertMessage.run(
              GATEWAY_LOCAL_RUNTIME_KEY,
              m.session,
              m.message,
              m.role,
              m.created,
              m.body,
            );
            messagesInserted += mr.changes;
          }
        }
      }

      if (sourceCoverage && typeof sourceCoverage.started_at === 'number') {
        targetDb
          .prepare(
            `INSERT OR IGNORE INTO search_coverage(runtime, started_at, completed_at, since, verified_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(
            GATEWAY_LOCAL_RUNTIME_KEY,
            sourceCoverage.started_at,
            sourceCoverage.completed_at,
            sourceCoverage.since,
            sourceCoverage.verified_at,
          );
      }

      if (messagesInserted > 0) {
        targetDb.exec("INSERT INTO search_fts(search_fts) VALUES('rebuild')");
      }

      targetDb.exec(`
        CREATE TRIGGER IF NOT EXISTS search_insert AFTER INSERT ON search_message BEGIN
          INSERT INTO search_fts(rowid,body) VALUES(new.id,new.body); END;
        CREATE TRIGGER IF NOT EXISTS search_delete AFTER DELETE ON search_message BEGIN
          INSERT INTO search_fts(search_fts,rowid,body) VALUES('delete',old.id,old.body); END;
      `);
    });

    // Mark any 30-day builtin sessions that are missing or newer than the migrated index as dirty so
    // incremental sync catches up deltas cleanly without rebuilding everything from scratch.
    if (fs.existsSync(builtinDbPath)) {
      try {
        builtinDb = await openSqliteDb(builtinDbPath, { readonly: true, foreignKeys: false });
        if (tableExists(builtinDb, 'builtin_sessions')) {
          const indexedMap = new Map<string, number>();
          for (const row of targetDb
            .prepare('SELECT id, updated FROM search_session WHERE runtime = ?')
            .all<{ id: string; updated: number }>(GATEWAY_LOCAL_RUNTIME_KEY)) {
            indexedMap.set(row.id, Number(row.updated ?? 0));
          }
          const builtinRows = builtinDb
            .prepare('SELECT id, updated, data FROM builtin_sessions WHERE updated >= ?')
            .all<{ id: string; updated: number; data: string }>(since);
          const markDirty = targetDb.prepare(
            'INSERT OR IGNORE INTO search_dirty(runtime, id, revision) VALUES (?, ?, 1)',
          );
          targetDb.transaction(() => {
            for (const row of builtinRows) {
              const parsed = safeJsonParse<{ parentID?: unknown; hidden?: unknown }>(row.data);
              if (parsed?.parentID || parsed?.hidden) continue;
              const indexedUpdated = indexedMap.get(row.id);
              if (indexedUpdated === undefined || row.updated > indexedUpdated) {
                markDirty.run(GATEWAY_LOCAL_RUNTIME_KEY, row.id);
              }
            }
          });
        }
      } catch {
        // best-effort delta enqueue
      }
    }

    return {
      migrated: sessionsInserted > 0 || messagesInserted > 0,
      sessions: sessionsInserted,
      messages: messagesInserted,
    };
  } catch {
    return { migrated: false, sessions: 0, messages: 0 };
  } finally {
    builtinDb?.close();
    if (srcDb && srcDb !== dstDb) srcDb.close();
    dstDb?.close();
  }
}

async function migrateSessionUnread(srcUnreadDbPath: string, dstUnreadDbPath: string): Promise<boolean> {
  if (!fs.existsSync(srcUnreadDbPath)) return false;
  let srcDb: SqliteDb | null = null;
  let dstDb: SqliteDb | null = null;
  try {
    srcDb = await openLegacySourceSqlite(srcUnreadDbPath);
    if (!tableExists(srcDb, 'session_unread')) return false;
    dstDb = await openSqliteDb(dstUnreadDbPath, { foreignKeys: false });
    if (tableExists(dstDb, 'session_unread')) {
      const count = dstDb.prepare('SELECT COUNT(*) AS count FROM session_unread').get<{ count: number }>()?.count ?? 0;
      if (count > 0) return false;
    } else {
      const ddl = srcDb
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'session_unread'")
        .get<{ sql: string | null }>()?.sql;
      if (ddl) dstDb.exec(ddl);
    }
    const copied = copyCommonRows(srcDb, dstDb, 'session_unread');
    if (copied > 0) {
      dstDb.exec(`
        CREATE TABLE IF NOT EXISTS unread_meta (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL);
        INSERT OR IGNORE INTO unread_meta VALUES (1, 0);
      `);
      let srcRevision = 0;
      if (tableExists(srcDb, 'unread_meta')) {
        srcRevision = Number(
          srcDb.prepare('SELECT revision FROM unread_meta WHERE id = 1').get<{ revision: number }>()?.revision ?? 0,
        );
      }
      const maxRowRevision = Number(
        dstDb
          .prepare('SELECT COALESCE(MAX(revision), 0) AS maxRevision FROM session_unread')
          .get<{ maxRevision: number }>()?.maxRevision ?? 0,
      );
      const targetRevision = Math.max(
        Number.isSafeInteger(srcRevision) && srcRevision >= 0 ? srcRevision : 0,
        Number.isSafeInteger(maxRowRevision) && maxRowRevision >= 0 ? maxRowRevision : 0,
      );
      dstDb.prepare('UPDATE unread_meta SET revision = MAX(revision, ?) WHERE id = 1').run(targetRevision);
    }
    return copied > 0;
  } catch {
    return false;
  } finally {
    srcDb?.close();
    dstDb?.close();
  }
}

/**
 * Automatically and idempotently migrates legacy Electron Yuri + OpenCode data into the gateway's
 * data directory on first startup. All legacy sources are strictly read-only.
 *
 * Dev mode (`config.devMode`) is strictly isolated from production Relay identity, live IM channel
 * credentials, passkeys, remote-client auth state, assistants DB/workspaces, and scheduled tasks.
 */
export async function runLegacyMigration(
  config: GatewayConfigData,
  explicitSources?: LegacyMigrationSources,
): Promise<LegacyMigrationSummary> {
  const empty = (skippedReason: string): LegacyMigrationSummary => ({
    ran: false,
    skippedReason,
    settingsMigrated: false,
    projectsMigrated: 0,
    assistantsMigrated: 0,
    scheduledTasksMigrated: 0,
    sessionIndexMigrated: false,
    sessionsMigrated: 0,
    contentSearchMigrated: false,
    contentSearchSessionsMigrated: 0,
    contentSearchMessagesMigrated: 0,
    auxFilesCopied: [],
  });

  if (!explicitSources) {
    const runtimeEnv = process.env;
    const nodeEnvKey = 'NODE_ENV';
    if (
      config.runtime === 'test' ||
      runtimeEnv.VITEST ||
      runtimeEnv[nodeEnvKey] === 'test' ||
      isEphemeralTestPath(config.dataDir)
    ) {
      return empty('test-runtime');
    }
    if (runtimeEnv.YURI_DISABLE_LEGACY_MIGRATION === '1') return empty('disabled-by-env');
  }

  const markerPath = path.join(config.dataDir, MARKER_FILENAME);
  let priorMarker:
    | { version?: number; devMode?: boolean; summary?: Partial<LegacyMigrationSummary> }
    | undefined;
  let priorVersion = 0;
  if (fs.existsSync(markerPath)) {
    priorMarker = safeJsonParse<NonNullable<typeof priorMarker>>(fs.readFileSync(markerPath, 'utf8'));
    priorVersion = typeof priorMarker?.version === 'number' ? priorMarker.version : 1;
    // Earlier builds stamped dev runs as v4 although they skipped the assistant migration.
    if (!config.devMode && priorMarker?.devMode === true && !priorMarker.summary?.assistantDbMerged) {
      priorVersion = Math.min(priorVersion, PRE_ASSISTANT_MIGRATION_VERSION);
    }
    const remoteHostsUpToDate = priorMarker?.summary?.remoteHostsMigrated === true;
    const devUpToDate =
      config.devMode &&
      priorMarker?.devMode === true &&
      priorVersion >= PRE_ASSISTANT_MIGRATION_VERSION &&
      remoteHostsUpToDate;
    if ((priorVersion >= LEGACY_MIGRATION_VERSION && remoteHostsUpToDate) || devUpToDate) {
      return empty('already-migrated');
    }
  }

  const defaults = resolveDefaultLegacySources();
  const sources: Required<LegacyMigrationSources> = {
    yuriConfigDir: explicitSources?.yuriConfigDir ?? defaults.yuriConfigDir,
    electronAppDataDir: explicitSources?.electronAppDataDir ?? defaults.electronAppDataDir,
    opencodeDataDir: explicitSources?.opencodeDataDir ?? defaults.opencodeDataDir,
  };

  const sameAsYuriConfig = sameResolvedPath(config.dataDir, sources.yuriConfigDir);
  const sameAsElectronAppData = sameResolvedPath(config.dataDir, sources.electronAppDataDir);

  const hasYuriConfig = fs.existsSync(sources.yuriConfigDir);
  const hasElectronAppData = fs.existsSync(sources.electronAppDataDir);
  const opencodeDbPath = path.join(sources.opencodeDataDir, 'opencode.db');
  const hasOpenCodeDb = fs.existsSync(opencodeDbPath);

  if (!hasYuriConfig && !hasElectronAppData && !hasOpenCodeDb) {
    return empty('no-legacy-sources');
  }

  fs.mkdirSync(config.dataDir, { recursive: true });
  const builtinDbPath = path.join(config.dataDir, 'opencode-builtin.sqlite');
  const contentSearchSources = [
    ...(!sameAsElectronAppData ? [path.join(sources.electronAppDataDir, 'content-search.sqlite')] : []),
    path.join(sources.yuriConfigDir, 'content-search.sqlite'),
    ...(sameAsElectronAppData ? [path.join(sources.electronAppDataDir, 'content-search.sqlite')] : []),
  ].filter((candidate, idx, arr) => arr.findIndex((p) => sameResolvedPath(p, candidate)) === idx);
  const remoteHostsSources = [
    path.join(sources.yuriConfigDir, 'remote-hosts.sqlite'),
    path.join(sources.electronAppDataDir, 'remote-hosts.sqlite'),
  ];
  const assistantSourceDirs = [sources.electronAppDataDir, sources.yuriConfigDir].filter(
    (dir, idx, arr) => !sameResolvedPath(dir, config.dataDir) && arr.findIndex((p) => sameResolvedPath(p, dir)) === idx,
  );

  // Upgrade path for installations that completed v1/v2 migration before newer assets existed:
  // v1 -> v2: backfill missing 30-day sessions and migrate Electron content-search.sqlite via INSERT OR IGNORE.
  // v2 -> v3: backfill legacy speech/ (TTS + ASR settings and Volcengine config) without overwriting existing files.
  // v3 -> v4 (production only): merge all assistant tables and prompt-attachments/ without overwriting gateway data.
  // v5 -> v6 (production only): support WAL-without-shm sources under bun:sqlite, inspect electronAppDataDir,
  //   and backfill missing assistant-workspaces/channels/weixin without re-merging already-merged DB sources.
  if (priorMarker) {
    let sessionsMigrated = 0;
    let contentSearchResult = {
      migrated: Boolean(priorMarker.summary?.contentSearchMigrated),
      sessions: typeof priorMarker.summary?.contentSearchSessionsMigrated === 'number'
        ? priorMarker.summary.contentSearchSessionsMigrated
        : 0,
      messages: typeof priorMarker.summary?.contentSearchMessagesMigrated === 'number'
        ? priorMarker.summary.contentSearchMessagesMigrated
        : 0,
    };

    if (priorVersion < 2) {
      const existingSettings = fs.existsSync(config.settingsPath)
        ? safeJsonParse<{ projects?: unknown[] }>(fs.readFileSync(config.settingsPath, 'utf8'))
        : undefined;
      const localProjectDirs = (Array.isArray(existingSettings?.projects) ? existingSettings.projects : [])
        .filter((p): p is Record<string, unknown> => isRecord(p) && !(typeof p.hostId === 'string' && p.hostId.trim()))
        .flatMap((p) => {
          const dirs: string[] = [];
          if (typeof p.path === 'string' && p.path.trim()) dirs.push(p.path.trim());
          if (Array.isArray(p.paths)) {
            for (const extra of p.paths) {
              if (typeof extra === 'string' && extra.trim()) dirs.push(extra.trim());
            }
          }
          return dirs;
        });

      sessionsMigrated = config.opencodeBuiltinEnabled
        ? await migrateOpenCodeSessions(opencodeDbPath, builtinDbPath, [...new Set(localProjectDirs)], [], {
            mergeExisting: true,
          })
        : 0;
      contentSearchResult = await migrateContentSearch(
        contentSearchSources,
        config.contentSearchDbPath,
        builtinDbPath,
      );
    }

    const prev = priorMarker.summary ?? {};
    const auxFilesCopied = Array.isArray(prev.auxFilesCopied) ? [...prev.auxFilesCopied] : [];
    if (migrateSpeechConfig(path.join(sources.yuriConfigDir, 'speech'), path.join(config.dataDir, 'speech'))) {
      if (!auxFilesCopied.includes('speech/')) auxFilesCopied.push('speech/');
    }

    const prevMergedSources = new Set<string>();
    if (Array.isArray(prev.assistantMergedSources)) {
      for (const s of prev.assistantMergedSources) {
        if (typeof s === 'string' && s.trim()) prevMergedSources.add(normalizeSourceKey(s));
      }
    } else if (prev.assistantDbMerged === true) {
      // Earlier v4/v5 markers merged only yuriConfigDir/assistants.sqlite without listing sources.
      prevMergedSources.add(normalizeSourceKey(path.join(sources.yuriConfigDir, 'assistants.sqlite')));
    }

    const assistantData = !config.devMode
      ? assistantSourceDirs.length === 0
        ? {
            assistantsMigrated: 0,
            attachmentsCopied: 0,
            copiedDirs: [],
            assistantDbMerged: true,
            assistantMergedSources: [...prevMergedSources],
            assistantAttachmentsCopied: true,
          }
        : await migrateAssistantData(assistantSourceDirs, config, prevMergedSources)
      : undefined;
    if (assistantData?.attachmentsCopied && !auxFilesCopied.includes('prompt-attachments/')) {
      auxFilesCopied.push('prompt-attachments/');
    }
    for (const dir of assistantData?.copiedDirs ?? []) {
      if (!auxFilesCopied.includes(dir)) auxFilesCopied.push(dir);
    }

    const remoteHostsResult =
      prev.remoteHostsMigrated === true
        ? {
            migrated: true,
            remoteProjectsMigrated:
              typeof prev.remoteProjectsMigrated === 'number' ? prev.remoteProjectsMigrated : 0,
          }
        : await migrateRemoteHostsDb(remoteHostsSources, config.remoteHostsDbPath, config.devMode);
    if (config.devMode) await alignHubProjectLayoutHubId(config.settingsPath, config.remoteHostsDbPath);
    if (remoteHostsResult.remoteProjectsMigrated > 0 && !auxFilesCopied.includes('remote-hosts.sqlite')) {
      auxFilesCopied.push('remote-hosts.sqlite');
    }

    const summary: LegacyMigrationSummary = {
      ran: true,
      settingsMigrated: Boolean(prev.settingsMigrated),
      projectsMigrated: typeof prev.projectsMigrated === 'number' ? prev.projectsMigrated : 0,
      assistantsMigrated:
        (typeof prev.assistantsMigrated === 'number' ? prev.assistantsMigrated : 0) +
        (assistantData?.assistantsMigrated ?? 0),
      scheduledTasksMigrated: typeof prev.scheduledTasksMigrated === 'number' ? prev.scheduledTasksMigrated : 0,
      sessionIndexMigrated: Boolean(prev.sessionIndexMigrated),
      sessionsMigrated: (typeof prev.sessionsMigrated === 'number' ? prev.sessionsMigrated : 0) + sessionsMigrated,
      contentSearchMigrated: contentSearchResult.migrated,
      contentSearchSessionsMigrated: contentSearchResult.sessions,
      contentSearchMessagesMigrated: contentSearchResult.messages,
      auxFilesCopied,
      assistantDbMerged: assistantData?.assistantDbMerged ?? prev.assistantDbMerged ?? false,
      ...(assistantData?.assistantMergedSources
        ? { assistantMergedSources: assistantData.assistantMergedSources }
        : Array.isArray(prev.assistantMergedSources)
          ? { assistantMergedSources: prev.assistantMergedSources }
          : {}),
      assistantAttachmentsCopied:
        assistantData?.assistantAttachmentsCopied ?? prev.assistantAttachmentsCopied ?? false,
      remoteHostsMigrated: remoteHostsResult.migrated,
      remoteProjectsMigrated:
        (typeof prev.remoteProjectsMigrated === 'number' ? prev.remoteProjectsMigrated : 0) +
        (prev.remoteHostsMigrated === true ? 0 : remoteHostsResult.remoteProjectsMigrated),
    };

    writeJsonAtomicSync(
      markerPath,
      {
        // An unfinished assistant migration stays at v3 so the next production startup retries it.
        version: markerVersion(config, assistantData),
        migratedAt: Date.now(),
        devMode: config.devMode,
        sources,
        summary,
      },
      0o600,
    );

    return summary;
  }

  // 1. Settings & projects (in-place CLI/SSH-remote keeps existing settings.json directly)
  const settingsResult = sameAsYuriConfig
    ? (() => {
        const existing = fs.existsSync(config.settingsPath)
          ? safeJsonParse<{ projects?: unknown[] }>(fs.readFileSync(config.settingsPath, 'utf8'))
          : undefined;
        const projects = Array.isArray(existing?.projects) ? existing.projects.filter(isRecord) : [];
        return { migrated: false, projects };
      })()
    : migrateSettings(
        path.join(sources.yuriConfigDir, 'settings.json'),
        config.settingsPath,
        config.devMode,
      );

  // 2. Auxiliary Yuri state & voice/speech configuration files
  const auxFilesCopied: string[] = [];
  if (!sameAsYuriConfig) {
    const auxFiles: Array<[string, number | undefined]> = [
      ['sessions-metadata.json', 0o600],
      ['session-order.json', 0o600],
      ['magic-prompts.json', 0o600],
    ];
    for (const [name, mode] of auxFiles) {
      if (copyFileIfMissing(path.join(sources.yuriConfigDir, name), path.join(config.dataDir, name), mode)) {
        auxFilesCopied.push(name);
      }
    }
    if (migrateSpeechConfig(path.join(sources.yuriConfigDir, 'speech'), path.join(config.dataDir, 'speech'))) {
      auxFilesCopied.push('speech/');
    }
    if (copyDirIfMissing(path.join(sources.yuriConfigDir, 'project-icons'), path.join(config.dataDir, 'project-icons'))) {
      auxFilesCopied.push('project-icons/');
    }
    // Live IM channel credentials, auth artifacts, assistants, and scheduled tasks are ONLY migrated
    // in production mode so dev mode keeps isolated assistant & scheduled-task DBs while sharing OpenCode sessions.
    if (!config.devMode) {
      for (const fileName of ['ui-passkeys.json', 'apns-tokens.json', 'remote-clients.json']) {
        if (copyFileIfMissing(path.join(sources.yuriConfigDir, fileName), path.join(config.dataDir, fileName), 0o600)) {
          auxFilesCopied.push(fileName);
        }
      }
    }
  }

  // 3. Unread state
  if (
    !sameAsYuriConfig &&
    (await migrateSessionUnread(path.join(sources.yuriConfigDir, 'session-unread.sqlite'), config.notificationsDbPath))
  ) {
    auxFilesCopied.push('session-unread.sqlite');
  }

  // 4. Assistants DB + contact attachments + workspaces + IM channels (production only; dev mode stays isolated)
  const assistantData = !config.devMode
    ? assistantSourceDirs.length === 0
      ? {
          assistantsMigrated: 0,
          attachmentsCopied: 0,
          copiedDirs: [],
          assistantDbMerged: true,
          assistantMergedSources: [],
          assistantAttachmentsCopied: true,
        }
      : await migrateAssistantData(assistantSourceDirs, config)
    : undefined;
  const assistantsMigrated = assistantData?.assistantsMigrated ?? 0;
  if (assistantData?.attachmentsCopied) auxFilesCopied.push('prompt-attachments/');
  for (const dir of assistantData?.copiedDirs ?? []) {
    if (!auxFilesCopied.includes(dir)) auxFilesCopied.push(dir);
  }

  // 5. Scheduled tasks (production only; dev mode keeps an isolated scheduled-tasks.sqlite)
  const scheduledTasksMigrated = !config.devMode
    ? await migrateScheduledTasks(
        path.join(sources.yuriConfigDir, 'projects'),
        config.scheduledTasksDbPath,
        settingsResult.projects,
      )
    : 0;

  // 6. Session-index settle baseline, pins, and explicit settle/active overrides
  // Check both electronAppDataDir and yuriConfigDir (covers both PC Electron and Linux CLI/SSH-remote in-place upgrades).
  const sessionIndexCandidates = [
    ...(!sameAsElectronAppData ? [path.join(sources.electronAppDataDir, 'session-index.sqlite')] : []),
    path.join(sources.yuriConfigDir, 'session-index.sqlite'),
    ...(sameAsElectronAppData ? [path.join(sources.electronAppDataDir, 'session-index.sqlite')] : []),
  ].filter((candidate, idx, arr) => arr.findIndex((p) => sameResolvedPath(p, candidate)) === idx);
  let sessionIndexResult: { migrated: boolean; indexedSessionIds: string[] } = {
    migrated: false,
    indexedSessionIds: [],
  };
  for (const candidate of sessionIndexCandidates) {
    const res = await migrateSessionIndexState(candidate, config.sessionIndexDbPath);
    if (res.migrated) {
      sessionIndexResult = res;
      break;
    }
  }

  // 7. OpenCode session metadata (messages/parts hydrate lazily on demand from opencode.db)
  const localProjectDirs = settingsResult.projects
    .filter((p) => !(typeof p.hostId === 'string' && p.hostId.trim()))
    .flatMap((p) => {
      const dirs: string[] = [];
      if (typeof p.path === 'string' && p.path.trim()) dirs.push(p.path.trim());
      if (Array.isArray(p.paths)) {
        for (const extra of p.paths) {
          if (typeof extra === 'string' && extra.trim()) dirs.push(extra.trim());
        }
      }
      return dirs;
    });

  const sessionsMigrated = config.opencodeBuiltinEnabled
    ? await migrateOpenCodeSessions(
        opencodeDbPath,
        builtinDbPath,
        [...new Set(localProjectDirs)],
        sessionIndexResult.indexedSessionIds,
      )
    : 0;

  // 8. Global content search FTS5 index (30-day sessions & messages from Electron / legacy Yuri)
  const contentSearchResult = await migrateContentSearch(
    contentSearchSources,
    config.contentSearchDbPath,
    builtinDbPath,
  );

  // 9. Remote projects & hub metadata (remote-hosts.sqlite)
  const remoteHostsResult = await migrateRemoteHostsDb(
    remoteHostsSources,
    config.remoteHostsDbPath,
    config.devMode,
  );
  if (config.devMode) await alignHubProjectLayoutHubId(config.settingsPath, config.remoteHostsDbPath);
  if (remoteHostsResult.remoteProjectsMigrated > 0 && !auxFilesCopied.includes('remote-hosts.sqlite')) {
    auxFilesCopied.push('remote-hosts.sqlite');
  }

  const summary: LegacyMigrationSummary = {
    ran: true,
    settingsMigrated: settingsResult.migrated,
    projectsMigrated: settingsResult.projects.length,
    assistantsMigrated,
    scheduledTasksMigrated,
    sessionIndexMigrated: sessionIndexResult.migrated,
    sessionsMigrated,
    contentSearchMigrated: contentSearchResult.migrated,
    contentSearchSessionsMigrated: contentSearchResult.sessions,
    contentSearchMessagesMigrated: contentSearchResult.messages,
    auxFilesCopied,
    assistantDbMerged: assistantData?.assistantDbMerged ?? false,
    ...(assistantData?.assistantMergedSources ? { assistantMergedSources: assistantData.assistantMergedSources } : {}),
    assistantAttachmentsCopied: assistantData?.assistantAttachmentsCopied ?? false,
    remoteHostsMigrated: remoteHostsResult.migrated,
    remoteProjectsMigrated: remoteHostsResult.remoteProjectsMigrated,
  };

  writeJsonAtomicSync(
    markerPath,
    {
      version: markerVersion(config, assistantData),
      migratedAt: Date.now(),
      devMode: config.devMode,
      sources,
      summary,
    },
    0o600,
  );

  return summary;
}
