import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guard } from 'radashi';
import { cleanupSupersededContactErrors, ensureAssistantSchema } from '../domains/assistants/schema.ts';
import { ensureScheduledTaskSchema } from '../domains/automation/scheduled-tasks.ts';
import { rawSessionV2ToBuiltinInfo, type RawSessionV2Row } from '../runtime/drivers/opencode-session-row.ts';
import type { GatewayConfigData } from './config.ts';
import { openSqliteDb, type SqliteDb } from './sqlite.ts';
import { errorMessage, isRecord, trimTrailingSlashes } from './values.ts';

export const LOCAL_UPGRADE_DB_NAME = 'local-upgrade.sqlite';
const GATEWAY_LOCAL_RUNTIME_KEY = crypto.createHash('sha256').update('local-managed-opencode').digest('hex');
const SESSION_INDEX_SCHEMA_VERSION = 6;
const DEFAULT_HEAD_LIMIT = 100;
const DEFAULT_PAGE_SIZE = 500;
const SNAPSHOT_COPY_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Legacy identity, Relay, pairing, LAN auth, and remote-host credential keys.
 * Strictly stripped in EVERY mode (both production and dev) so no legacy identity
 * or Relay authorization ever leaks into the upgraded standalone/Swarm runtime.
 */
const ALWAYS_STRIPPED_SETTINGS_KEYS = new Set([
  'privateRelay',
  'relayHostId',
  'relayHostToken',
  'relayUrl',
  'relayClientTokens',
  'relayPairing',
  'remoteClients',
  'pairedClients',
  'pairingTokens',
  'uiPasswordHash',
  'desktopLanAccessEnabled',
  'publicOrigin',
  'remoteHosts',
  'swarmAccount',
  'tandemAccount',
  'accountRecoveryKey',
]);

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

const ASSISTANT_TRANSCRIPT_TABLES = new Set<string>([
  'assistant_contact_message',
  'assistant_contact_watch',
  'assistant_contact_context_boundary',
  'assistant_contact_summary',
  'assistant_contact_read_state',
  'assistant_contact_attachment',
]);

export interface LocalUpgradeSources {
  readonly legacyGatewayDataDir?: string;
  readonly yuriConfigDir?: string;
  readonly electronAppDataDir?: string;
  readonly opencodeDataDir?: string;
}

export interface LocalUpgradePrepareOptions {
  readonly headLimit?: number;
}

export interface LocalUpgradeBackfillOptions {
  readonly pageSize?: number;
  readonly signal?: AbortSignal;
  readonly onPageCommitted?: (info: { readonly sourceKey: string; readonly processed: number }) => void;
}

export interface LocalUpgradeSourceState {
  readonly sourceKey: string;
  readonly kind: string;
  readonly sourcePath: string;
  readonly status: 'pending' | 'in_progress' | 'completed' | 'failed';
  readonly processedCount: number;
  readonly totalVerified: number;
  readonly error?: string;
  readonly updatedAt: number;
}

export interface LocalUpgradeStatus {
  readonly state: 'none' | 'in_progress' | 'completed' | 'partial';
  readonly installId?: string;
  readonly mappedSessions: number;
  readonly verifiedSessions: number;
  readonly pendingSources: readonly string[];
  readonly failedSources: readonly string[];
  readonly sources: readonly LocalUpgradeSourceState[];
}

export interface LocalUpgradePrepareSummary {
  readonly active: boolean;
  readonly skippedReason?: string;
  readonly needsBackfill: boolean;
  readonly failedSources: readonly string[];
  readonly headSessionsRestored: number;
}

export interface LocalUpgradeBackfillResult {
  readonly completed: boolean;
  readonly aborted: boolean;
  readonly processedSessions: number;
  readonly verifiedSessions: number;
  readonly failedSources: readonly string[];
}

const UPGRADE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS upgrade_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS upgrade_source_state (
  source_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  source_path TEXT NOT NULL,
  status TEXT NOT NULL,
  cursor TEXT,
  processed_count INTEGER NOT NULL DEFAULT 0,
  total_verified INTEGER NOT NULL DEFAULT 0,
  fingerprint TEXT,
  error TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS local_upgrade_entity_map (
  install_id TEXT NOT NULL,
  runtime_id TEXT NOT NULL,
  entity_kind TEXT NOT NULL,
  native_workspace_id TEXT NOT NULL,
  native_id TEXT NOT NULL,
  canonical_id TEXT NOT NULL,
  parent_native_id TEXT,
  local_directory TEXT NOT NULL DEFAULT '',
  archived_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER,
  source_key TEXT NOT NULL,
  PRIMARY KEY (install_id, runtime_id, entity_kind, native_workspace_id, native_id)
);
CREATE INDEX IF NOT EXISTS idx_upgrade_entity_source ON local_upgrade_entity_map(source_key, entity_kind);
CREATE INDEX IF NOT EXISTS idx_upgrade_entity_native ON local_upgrade_entity_map(entity_kind, native_id);

CREATE TABLE IF NOT EXISTS legacy_remote_reference (
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  host_id TEXT,
  display_name TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  discovered_at INTEGER NOT NULL,
  PRIMARY KEY (kind, ref_id)
);
`;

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
  const normalized = targetPath.split('\\').join('/');
  if (
    normalized.startsWith('/tmp/') ||
    normalized.startsWith('/private/tmp/') ||
    normalized.startsWith('/var/folders/') ||
    normalized.startsWith('/private/var/folders/')
  ) {
    return true;
  }
  const sysTmp = os.tmpdir().split('\\').join('/').replace(/\/+$/, '');
  return Boolean(sysTmp && (normalized === sysTmp || normalized.startsWith(`${sysTmp}/`)));
};

function sameResolvedPath(a: string, b: string): boolean {
  try {
    return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  } catch {
    return a === b;
  }
}

function stableCanonicalId(prefix: string, parts: readonly string[]): string {
  const digest = crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
  return `${prefix}_${digest}`;
}

function resolveDefaultUpgradeSources(): Required<LocalUpgradeSources> {
  const home = os.homedir();
  const yuriConfigDir = path.join(home, '.config', 'yuri');
  const legacyGatewayDataDir =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'yuri')
      : process.platform === 'win32'
        ? path.join(process.env.APPDATA || home, 'yuri')
        : path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'yuri');
  const electronAppDataDir =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Yuri')
      : process.platform === 'win32'
        ? path.join(process.env.APPDATA || home, 'Yuri')
        : path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'yuri');
  const opencodeDataDir =
    process.env.OPENCODE_DATA_DIR?.trim() ||
    path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode');
  return { legacyGatewayDataDir, yuriConfigDir, electronAppDataDir, opencodeDataDir };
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
      // ignore cleanup error
    }
  }
}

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

function hasNonEmptyWalSidecar(dbPath: string): boolean {
  try {
    return fs.statSync(`${dbPath}-wal`).size > 0;
  } catch {
    return false;
  }
}

function toImmutableSqliteUri(dbPath: string): string {
  const resolved = path.resolve(dbPath).split('\\').join('/');
  const prefixed = resolved.startsWith('/') ? resolved : `/${resolved}`;
  return `file:${encodeURI(prefixed).replace(/\?/g, '%3F').replace(/#/g, '%23')}?immutable=1`;
}

/**
 * Opens a legacy SQLite database strictly without modifying the original files.
 * When an uncheckpointed `-wal` sidecar exists (or WAL-without-shm prevents readonly open),
 * copies db + `-wal` + `-shm` into an isolated temporary snapshot directory so unmerged
 * WAL transactions are read consistently while the original stays byte-for-byte untouched.
 */
async function withReadOnlySnapshotSqlite<T>(
  dbPath: string,
  fn: (db: SqliteDb) => Promise<T> | T,
): Promise<T> {
  const stat = fs.statSync(dbPath);
  const walNonEmpty = hasNonEmptyWalSidecar(dbPath);
  const shmExists = fs.existsSync(`${dbPath}-shm`);
  const needsSnapshotCopyFirst = walNonEmpty && (!shmExists || stat.size <= SNAPSHOT_COPY_MAX_BYTES);

  const runOnSnapshotCopy = async (): Promise<T> => {
    const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-upg-snap-'));
    const snapDbPath = path.join(snapDir, path.basename(dbPath));
    let db: SqliteDb | null = null;
    try {
      fs.copyFileSync(dbPath, snapDbPath);
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = `${dbPath}${suffix}`;
        if (fs.existsSync(sidecar)) {
          fs.copyFileSync(sidecar, `${snapDbPath}${suffix}`);
        }
      }
      db = await openSqliteDb(snapDbPath, {
        readonly: false,
        create: false,
        foreignKeys: false,
        wal: false,
      });
      db.exec('PRAGMA query_only = ON');
      db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
      return await fn(db);
    } finally {
      db?.close();
      fs.rmSync(snapDir, { recursive: true, force: true });
    }
  };

  if (needsSnapshotCopyFirst) {
    return runOnSnapshotCopy();
  }

  let db: SqliteDb | null = null;
  try {
    db = await openSqliteDb(dbPath, { readonly: true, foreignKeys: false });
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
  } catch (err) {
    db?.close();
    const code = (err as { code?: unknown } | null)?.code;
    const msg = errorMessage(err);
    const isCantOpen =
      code === 'SQLITE_CANTOPEN' ||
      code === 'SQLITE_READONLY' ||
      msg.includes('unable to open database file');
    if (!isCantOpen) throw err;

    if (!walNonEmpty) {
      db = await openSqliteDb(toImmutableSqliteUri(dbPath), {
        readonly: true,
        foreignKeys: false,
      });
      try {
        db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
      } catch (immutableErr) {
        db.close();
        throw immutableErr;
      }
    } else {
      return runOnSnapshotCopy();
    }
  }

  try {
    return await fn(db);
  } finally {
    db.close();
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

function distinctExistingDirs(candidates: ReadonlyArray<string | undefined>, excludeDir: string): string[] {
  const out: string[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (sameResolvedPath(candidate, excludeDir)) continue;
    if (!fs.existsSync(candidate)) continue;
    if (out.some((existing) => sameResolvedPath(existing, candidate))) continue;
    out.push(candidate);
  }
  return out;
}

function ensureUpgradeDb(db: SqliteDb): string {
  db.exec(UPGRADE_SCHEMA_SQL);
  const existing = db.prepare("SELECT value FROM upgrade_meta WHERE key = 'install_id'").get<{ value: string }>();
  if (existing?.value) return existing.value;
  const installId = `inst_${crypto.randomBytes(12).toString('hex')}`;
  db.prepare("INSERT OR IGNORE INTO upgrade_meta(key, value) VALUES ('install_id', ?)").run(installId);
  return (
    db.prepare("SELECT value FROM upgrade_meta WHERE key = 'install_id'").get<{ value: string }>()?.value ?? installId
  );
}

function getSourceState(db: SqliteDb, sourceKey: string): LocalUpgradeSourceState | null {
  const row = db
    .prepare(
      `SELECT source_key, kind, source_path, status, processed_count, total_verified, error, updated_at
       FROM upgrade_source_state WHERE source_key = ?`,
    )
    .get<{
      source_key: string;
      kind: string;
      source_path: string;
      status: 'pending' | 'in_progress' | 'completed' | 'failed';
      processed_count: number;
      total_verified: number;
      error: string | null;
      updated_at: number;
    }>(sourceKey);
  if (!row) return null;
  return {
    sourceKey: row.source_key,
    kind: row.kind,
    sourcePath: row.source_path,
    status: row.status,
    processedCount: row.processed_count,
    totalVerified: row.total_verified,
    ...(row.error ? { error: row.error } : {}),
    updatedAt: row.updated_at,
  };
}

function upsertSourceState(
  db: SqliteDb,
  input: {
    readonly sourceKey: string;
    readonly kind: string;
    readonly sourcePath: string;
    readonly status: 'pending' | 'in_progress' | 'completed' | 'failed';
    readonly cursor?: string | null;
    readonly processedCount?: number;
    readonly totalVerified?: number;
    readonly fingerprint?: string | null;
    readonly error?: string | null;
  },
): void {
  db.prepare(
    `INSERT INTO upgrade_source_state (
       source_key, kind, source_path, status, cursor, processed_count, total_verified, fingerprint, error, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_key) DO UPDATE SET
       status = excluded.status,
       cursor = excluded.cursor,
       processed_count = excluded.processed_count,
       total_verified = excluded.total_verified,
       fingerprint = COALESCE(excluded.fingerprint, upgrade_source_state.fingerprint),
       error = excluded.error,
       updated_at = excluded.updated_at`,
  ).run(
    input.sourceKey,
    input.kind,
    input.sourcePath,
    input.status,
    input.cursor ?? null,
    input.processedCount ?? 0,
    input.totalVerified ?? 0,
    input.fingerprint ?? null,
    input.error ?? null,
    Date.now(),
  );
}

function recordLegacyRemoteRef(
  db: SqliteDb,
  ref: {
    readonly kind: 'host' | 'project' | 'ssh';
    readonly refId: string;
    readonly hostId?: string;
    readonly displayName?: string;
    readonly path?: string;
    readonly source?: string;
    readonly metadata?: Record<string, unknown>;
    readonly preferDisplayName?: boolean;
  },
): void {
  const existing = db
    .prepare('SELECT display_name, path, metadata_json FROM legacy_remote_reference WHERE kind = ? AND ref_id = ?')
    .get<{ display_name: string; path: string; metadata_json: string }>(ref.kind, ref.refId);
  if (!existing) {
    db.prepare(
      `INSERT INTO legacy_remote_reference(
         kind, ref_id, host_id, display_name, path, source, metadata_json, discovered_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      ref.kind,
      ref.refId,
      ref.hostId ?? null,
      ref.displayName ?? '',
      ref.path ?? '',
      ref.source ?? '',
      JSON.stringify(ref.metadata ?? {}),
      Date.now(),
    );
    return;
  }
  const prevMeta = safeJsonParse<Record<string, unknown>>(existing.metadata_json) ?? {};
  const mergedMeta = { ...prevMeta, ...(ref.metadata ?? {}) };
  const nextDisplay =
    ref.displayName && (ref.preferDisplayName || !existing.display_name)
      ? ref.displayName
      : existing.display_name;
  const nextPath = existing.path || ref.path || '';
  db.prepare(
    `UPDATE legacy_remote_reference
     SET display_name = ?, path = ?, metadata_json = ?
     WHERE kind = ? AND ref_id = ?`,
  ).run(nextDisplay, nextPath, JSON.stringify(mergedMeta), ref.kind, ref.refId);
}

function upsertEntityMapping(
  db: SqliteDb,
  input: {
    readonly installId: string;
    readonly runtimeId: string;
    readonly entityKind: 'project' | 'location' | 'session';
    readonly nativeWorkspaceId: string;
    readonly nativeId: string;
    readonly parentNativeId?: string | null;
    readonly localDirectory?: string;
    readonly archivedAt?: number;
    readonly updatedAt?: number;
    readonly sourceKey: string;
  },
): string {
  const existing = db
    .prepare(
      `SELECT canonical_id FROM local_upgrade_entity_map
       WHERE install_id = ? AND runtime_id = ? AND entity_kind = ? AND native_workspace_id = ? AND native_id = ?`,
    )
    .get<{ canonical_id: string }>(
      input.installId,
      input.runtimeId,
      input.entityKind,
      input.nativeWorkspaceId,
      input.nativeId,
    );
  const prefix = input.entityKind === 'project' ? 'lprj' : input.entityKind === 'location' ? 'lloc' : 'lses';
  const canonicalId =
    existing?.canonical_id ??
    stableCanonicalId(prefix, [
      input.installId,
      input.runtimeId,
      input.entityKind,
      input.nativeWorkspaceId,
      input.nativeId,
    ]);

  db.prepare(
    `INSERT INTO local_upgrade_entity_map(
       install_id, runtime_id, entity_kind, native_workspace_id, native_id, canonical_id,
       parent_native_id, local_directory, archived_at, updated_at, deleted_at, source_key
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
     ON CONFLICT(install_id, runtime_id, entity_kind, native_workspace_id, native_id) DO UPDATE SET
       parent_native_id = COALESCE(excluded.parent_native_id, local_upgrade_entity_map.parent_native_id),
       local_directory = CASE WHEN excluded.local_directory != '' THEN excluded.local_directory ELSE local_upgrade_entity_map.local_directory END,
       archived_at = excluded.archived_at,
       updated_at = MAX(local_upgrade_entity_map.updated_at, excluded.updated_at),
       deleted_at = NULL`,
  ).run(
    input.installId,
    input.runtimeId,
    input.entityKind,
    input.nativeWorkspaceId,
    input.nativeId,
    canonicalId,
    input.parentNativeId ?? null,
    input.localDirectory ?? '',
    input.archivedAt ?? 0,
    input.updatedAt ?? 0,
    input.sourceKey,
  );
  return canonicalId;
}

function isRemoteLocatorPath(rawPath: string): boolean {
  return rawPath.startsWith('yuri-remote-location:');
}

function upgradeSettingsAdditive(
  upgDb: SqliteDb,
  installId: string,
  sourceDirs: readonly string[],
  dstSettingsPath: string,
): { readonly localProjects: Array<Record<string, unknown>>; readonly failedKeys: string[] } {
  const failedKeys: string[] = [];
  const existingParsed = fs.existsSync(dstSettingsPath)
    ? safeJsonParse<Record<string, unknown>>(fs.readFileSync(dstSettingsPath, 'utf8'))
    : undefined;
  const target: Record<string, unknown> = isRecord(existingParsed) ? { ...existingParsed } : {};
  const existingProjects = Array.isArray(target.projects)
    ? target.projects.filter((p): p is Record<string, unknown> => isRecord(p) && !(typeof p.hostId === 'string' && p.hostId.trim()))
    : [];
  const mergedProjects: Array<Record<string, unknown>> = [...existingProjects];
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();

  for (const p of existingProjects) {
    if (typeof p.id === 'string' && p.id.trim()) seenIds.add(p.id.trim());
    const norm = normalizeDir(p.path);
    if (norm) seenPaths.add(norm);
  }

  let dirty = false;

  for (const dir of sourceDirs) {
    const srcPath = path.join(dir, 'settings.json');
    if (!fs.existsSync(srcPath)) continue;
    const sourceKey = `settings:${path.resolve(srcPath)}`;
    if (getSourceState(upgDb, sourceKey)?.status === 'completed') continue;

    try {
      const rawText = fs.readFileSync(srcPath, 'utf8');
      const parsed = JSON.parse(rawText) as unknown;
      if (!isRecord(parsed)) throw new Error('settings.json is not a JSON object');

      // Extract non-authoritative SSH/remote host hints for reference only
      if (Array.isArray(parsed.remoteHosts)) {
        for (const host of parsed.remoteHosts) {
          if (!isRecord(host)) continue;
          const refId = typeof host.id === 'string' && host.id.trim() ? host.id.trim() : '';
          if (!refId) continue;
          recordLegacyRemoteRef(upgDb, {
            kind: host.source === 'ssh' ? 'ssh' : 'host',
            refId,
            hostId: refId,
            displayName: typeof host.name === 'string' ? host.name : typeof host.host === 'string' ? host.host : refId,
            source: typeof host.source === 'string' ? host.source : 'legacy-settings',
            metadata: {
              ...(typeof host.host === 'string' ? { host: host.host } : {}),
              ...(typeof host.user === 'string' ? { user: host.user } : {}),
              ...(typeof host.port === 'number' ? { port: host.port } : {}),
            },
          });
        }
      }

      // Copy safe non-identity keys without overwriting existing NSH settings
      for (const [key, value] of Object.entries(parsed)) {
        if (key === 'projects' || ALWAYS_STRIPPED_SETTINGS_KEYS.has(key)) continue;
        if (target[key] === undefined && value !== undefined) {
          target[key] = value;
          dirty = true;
        }
      }

      // Filter projects: ONLY genuine local projects enter active settings; legacy remote projects go to non-authoritative reference table
      const rawProjects = Array.isArray(parsed.projects) ? parsed.projects : [];
      let addedCount = 0;
      for (const entry of rawProjects) {
        if (!isRecord(entry)) continue;
        const id = typeof entry.id === 'string' ? entry.id.trim() : '';
        const rawPath = typeof entry.path === 'string' ? entry.path.trim() : '';
        if (!id || !rawPath) continue;

        const hostId = typeof entry.hostId === 'string' ? entry.hostId.trim() : '';
        if (hostId || isRemoteLocatorPath(rawPath)) {
          recordLegacyRemoteRef(upgDb, {
            kind: 'project',
            refId: id,
            hostId: hostId || undefined,
            displayName: typeof entry.label === 'string' ? entry.label : path.basename(rawPath) || rawPath,
            path: rawPath,
            source: 'legacy-settings',
            metadata: { label: entry.label, icon: entry.icon, color: entry.color },
          });
          continue;
        }

        if (isEphemeralTestPath(rawPath) && !fs.existsSync(rawPath)) continue;
        const normPath = normalizeDir(rawPath) ?? rawPath;
        // Distinct paths with the same label/title MUST stay separate; only exact same normalized path deduplicates.
        if (seenPaths.has(normPath)) continue;

        const safeId = seenIds.has(id)
          ? stableCanonicalId('prj', [installId, 'local', normPath])
          : id;
        seenIds.add(safeId);
        seenPaths.add(normPath);
        mergedProjects.push({ ...entry, id: safeId, path: rawPath });
        upsertEntityMapping(upgDb, {
          installId,
          runtimeId: 'local',
          entityKind: 'project',
          nativeWorkspaceId: normPath,
          nativeId: safeId,
          localDirectory: normPath,
          sourceKey,
        });
        addedCount += 1;
        dirty = true;
      }

      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'settings',
        sourcePath: srcPath,
        status: 'completed',
        processedCount: addedCount,
        totalVerified: addedCount,
      });
    } catch (error) {
      failedKeys.push(sourceKey);
      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'settings',
        sourcePath: srcPath,
        status: 'failed',
        error: errorMessage(error),
      });
    }
  }

  // Strip any legacy identity keys even if destination already had leftovers
  for (const forbidden of ALWAYS_STRIPPED_SETTINGS_KEYS) {
    if (forbidden in target) {
      delete target[forbidden];
      dirty = true;
    }
  }

  if (dirty) {
    target.projects = mergedProjects;
    const activeId = typeof target.activeProjectId === 'string' ? target.activeProjectId : '';
    if (!mergedProjects.some((p) => p.id === activeId)) {
      const first = mergedProjects[0];
      if (first && typeof first.id === 'string') {
        target.activeProjectId = first.id;
        if (typeof first.path === 'string') target.lastDirectory = first.path;
      }
    }
    writeJsonAtomicSync(dstSettingsPath, target, 0o600);
  }

  return { localProjects: mergedProjects, failedKeys };
}

async function extractLegacyRemoteReferences(
  upgDb: SqliteDb,
  sourceDirs: readonly string[],
): Promise<string[]> {
  const failedKeys: string[] = [];
  for (const dir of sourceDirs) {
    const srcPath = path.join(dir, 'remote-hosts.sqlite');
    if (!fs.existsSync(srcPath)) continue;
    const sourceKey = `remote_refs:${path.resolve(srcPath)}`;
    if (getSourceState(upgDb, sourceKey)?.status === 'completed') continue;

    try {
      let count = 0;
      await withReadOnlySnapshotSqlite(srcPath, (srcDb) => {
        if (tableExists(srcDb, 'remote_host_display')) {
          const rows = srcDb
            .prepare('SELECT id, name, source FROM remote_host_display')
            .all<{ id: string; name: string; source: string }>();
          for (const row of rows) {
            recordLegacyRemoteRef(upgDb, {
              kind: row.source === 'ssh' ? 'ssh' : 'host',
              refId: row.id,
              hostId: row.id,
              displayName: row.name,
              source: row.source,
              preferDisplayName: true,
            });
            count += 1;
          }
        }
        if (tableExists(srcDb, 'remote_project')) {
          const rows = srcDb
            .prepare('SELECT id, host_id, path, remote_project_id, metadata FROM remote_project')
            .all<{ id: string; host_id: string; path: string; remote_project_id: string; metadata: string }>();
          for (const row of rows) {
            const meta = safeJsonParse<Record<string, unknown>>(row.metadata) ?? {};
            recordLegacyRemoteRef(upgDb, {
              kind: 'project',
              refId: row.id,
              hostId: row.host_id,
              displayName: typeof meta.label === 'string' ? meta.label : path.basename(row.path) || row.path,
              path: row.path,
              source: 'legacy-remote-hosts-db',
              metadata: { ...meta, remoteProjectId: row.remote_project_id },
            });
            count += 1;
          }
        }
      });
      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'remote_refs',
        sourcePath: srcPath,
        status: 'completed',
        processedCount: count,
        totalVerified: count,
      });
    } catch (error) {
      failedKeys.push(sourceKey);
      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'remote_refs',
        sourcePath: srcPath,
        status: 'failed',
        error: errorMessage(error),
      });
    }
  }
  return failedKeys;
}

function upgradeJsonRecordFileAdditive(
  upgDb: SqliteDb,
  kind: string,
  sourceDirs: readonly string[],
  fileName: string,
  dstPath: string,
  merge: (existing: Record<string, unknown>, incoming: Record<string, unknown>) => { next: Record<string, unknown>; added: number },
): string[] {
  const failedKeys: string[] = [];
  for (const dir of sourceDirs) {
    const srcPath = path.join(dir, fileName);
    if (!fs.existsSync(srcPath)) continue;
    const sourceKey = `${kind}:${path.resolve(srcPath)}`;
    if (getSourceState(upgDb, sourceKey)?.status === 'completed') continue;

    try {
      const incoming = JSON.parse(fs.readFileSync(srcPath, 'utf8')) as unknown;
      if (!isRecord(incoming)) throw new Error(`${fileName} is not a JSON object`);

      const existing = fs.existsSync(dstPath)
        ? safeJsonParse<Record<string, unknown>>(fs.readFileSync(dstPath, 'utf8'))
        : undefined;
      const base = isRecord(existing) ? existing : {};
      const { next, added } = merge(base, incoming);
      if (added > 0 || !fs.existsSync(dstPath)) {
        writeJsonAtomicSync(dstPath, next, 0o600);
      }
      upsertSourceState(upgDb, {
        sourceKey,
        kind,
        sourcePath: srcPath,
        status: 'completed',
        processedCount: added,
        totalVerified: added,
      });
    } catch (error) {
      failedKeys.push(sourceKey);
      upsertSourceState(upgDb, {
        sourceKey,
        kind,
        sourcePath: srcPath,
        status: 'failed',
        error: errorMessage(error),
      });
    }
  }
  return failedKeys;
}

async function upgradeUnreadStore(
  upgDb: SqliteDb,
  sourceDirs: readonly string[],
  dstUnreadDbPath: string,
): Promise<string[]> {
  const failedKeys: string[] = [];
  for (const dir of sourceDirs) {
    const srcPath = path.join(dir, 'session-unread.sqlite');
    if (!fs.existsSync(srcPath)) continue;
    const sourceKey = `session_unread:${path.resolve(srcPath)}`;
    if (getSourceState(upgDb, sourceKey)?.status === 'completed') continue;

    try {
      // Read and validate source completely BEFORE touching destination (never write empty DB on failure)
      const extracted = await withReadOnlySnapshotSqlite(srcPath, (srcDb) => {
        if (!tableExists(srcDb, 'session_unread')) {
          return { rows: [] as Record<string, unknown>[], srcRevision: 0 };
        }
        const cols = tableColumns(srcDb, 'session_unread');
        const rows = srcDb.prepare(`SELECT ${cols.join(', ')} FROM session_unread`).all<Record<string, unknown>>();
        const srcRevision = tableExists(srcDb, 'unread_meta')
          ? Number(srcDb.prepare('SELECT revision FROM unread_meta WHERE id = 1').get<{ revision: number }>()?.revision ?? 0)
          : 0;
        return { rows, srcRevision };
      });

      let copied = 0;
      if (extracted.rows.length > 0 || extracted.srcRevision > 0) {
        let dstDb: SqliteDb | null = null;
        try {
          dstDb = await openSqliteDb(dstUnreadDbPath, { foreignKeys: false });
          dstDb.exec(`
            CREATE TABLE IF NOT EXISTS unread_meta (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL);
            INSERT OR IGNORE INTO unread_meta VALUES (1, 0);
            CREATE TABLE IF NOT EXISTS session_unread (
              id TEXT PRIMARY KEY, directory TEXT NOT NULL DEFAULT '',
              unreadCount INTEGER NOT NULL DEFAULT 0, hasError INTEGER NOT NULL DEFAULT 0,
              manual INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
              terminal INTEGER NOT NULL DEFAULT 0, eventAt INTEGER NOT NULL DEFAULT 0,
              sequence INTEGER NOT NULL DEFAULT 0, scheduledTaskKey TEXT
            );
          `);
          const insert = dstDb.prepare(
            `INSERT OR IGNORE INTO session_unread (
               id, directory, unreadCount, hasError, manual, revision, terminal, eventAt, sequence, scheduledTaskKey
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          const targetDb = dstDb;
          targetDb.transaction(() => {
            for (const row of extracted.rows) {
              const res = insert.run(
                row.id ?? '',
                row.directory ?? '',
                row.unreadCount ?? 0,
                row.hasError ?? 0,
                row.manual ?? 0,
                row.revision ?? 0,
                row.terminal ?? 0,
                row.eventAt ?? 0,
                row.sequence ?? 0,
                row.scheduledTaskKey ?? null,
              );
              copied += res.changes;
            }
            const maxRowRev = Number(
              targetDb.prepare('SELECT COALESCE(MAX(revision), 0) AS r FROM session_unread').get<{ r: number }>()?.r ?? 0,
            );
            const targetRev = Math.max(
              Number.isSafeInteger(extracted.srcRevision) && extracted.srcRevision >= 0 ? extracted.srcRevision : 0,
              Number.isSafeInteger(maxRowRev) && maxRowRev >= 0 ? maxRowRev : 0,
            );
            targetDb.prepare('UPDATE unread_meta SET revision = MAX(revision, ?) WHERE id = 1').run(targetRev);
          });
        } finally {
          dstDb?.close();
        }
      }

      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'session_unread',
        sourcePath: srcPath,
        status: 'completed',
        processedCount: copied,
        totalVerified: extracted.rows.length,
      });
    } catch (error) {
      failedKeys.push(sourceKey);
      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'session_unread',
        sourcePath: srcPath,
        status: 'failed',
        error: errorMessage(error),
      });
    }
  }
  return failedKeys;
}

async function upgradeSessionIndexState(
  upgDb: SqliteDb,
  sourceDirs: readonly string[],
  dstSessionIndexDbPath: string,
): Promise<{ readonly pinnedIds: string[]; readonly failedKeys: string[] }> {
  const failedKeys: string[] = [];
  const pinnedIds = new Set<string>();

  for (const dir of sourceDirs) {
    const srcPath = path.join(dir, 'session-index.sqlite');
    if (!fs.existsSync(srcPath)) continue;
    const sourceKey = `session_index:${path.resolve(srcPath)}`;
    if (getSourceState(upgDb, sourceKey)?.status === 'completed') continue;

    try {
      const extracted = await withReadOnlySnapshotSqlite(srcPath, (srcDb) => {
        const hasSummary = tableExists(srcDb, 'session_summary');
        const activeRuntime = hasSummary
          ? srcDb
              .prepare(
                `SELECT runtime_key FROM session_summary
                 GROUP BY runtime_key
                 ORDER BY MAX(activity_updated_at) DESC, COUNT(*) DESC
                 LIMIT 1`,
              )
              .get<{ runtime_key: string }>()
          : undefined;

        const pinRuntime =
          activeRuntime?.runtime_key ??
          (tableExists(srcDb, 'session_pin')
            ? srcDb.prepare('SELECT runtime_key FROM session_pin LIMIT 1').get<{ runtime_key: string }>()?.runtime_key
            : undefined);
        if (!pinRuntime) {
          return { baselineAt: null as number | null, pins: [], settles: [] };
        }

        const baselineRow = tableExists(srcDb, 'session_settle_baseline')
          ? srcDb
              .prepare('SELECT baseline_at FROM session_settle_baseline WHERE runtime_key = ?')
              .get<{ baseline_at: number }>(pinRuntime)
          : undefined;
        const pins = tableExists(srcDb, 'session_pin')
          ? srcDb
              .prepare('SELECT session_id, pinned_at FROM session_pin WHERE runtime_key = ?')
              .all<{ session_id: string; pinned_at: number }>(pinRuntime)
          : [];
        const settles = tableExists(srcDb, 'session_settle')
          ? srcDb
              .prepare('SELECT session_id, override, settled_at FROM session_settle WHERE runtime_key = ?')
              .all<{ session_id: string; override: string; settled_at: number }>(pinRuntime)
          : [];
        return {
          baselineAt: typeof baselineRow?.baseline_at === 'number' ? baselineRow.baseline_at : null,
          pins,
          settles,
        };
      });

      for (const pin of extracted.pins) pinnedIds.add(pin.session_id);

      let written = 0;
      if (extracted.baselineAt !== null || extracted.pins.length > 0 || extracted.settles.length > 0) {
        let dstDb: SqliteDb | null = null;
        try {
          dstDb = await openSqliteDb(dstSessionIndexDbPath, { foreignKeys: false });
          dstDb.exec(`
            CREATE TABLE IF NOT EXISTS session_index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            INSERT OR IGNORE INTO session_index_meta(key, value) VALUES ('schema_version', '${SESSION_INDEX_SCHEMA_VERSION}');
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
            'INSERT OR IGNORE INTO session_pin(runtime_key, session_id, pinned_at) VALUES (?, ?, ?)',
          );
          const insertSettle = dstDb.prepare(
            'INSERT OR IGNORE INTO session_settle(runtime_key, session_id, override, settled_at) VALUES (?, ?, ?, ?)',
          );
          const targetDb = dstDb;
          targetDb.transaction(() => {
            if (extracted.baselineAt !== null) {
              targetDb
                .prepare(
                  `INSERT INTO session_settle_baseline(runtime_key, baseline_at) VALUES (?, ?)
                   ON CONFLICT(runtime_key) DO UPDATE SET baseline_at = MIN(baseline_at, excluded.baseline_at)`,
                )
                .run(GATEWAY_LOCAL_RUNTIME_KEY, extracted.baselineAt);
            }
            for (const pin of extracted.pins) {
              written += insertPin.run(GATEWAY_LOCAL_RUNTIME_KEY, pin.session_id, pin.pinned_at).changes;
            }
            for (const row of extracted.settles) {
              if (row.override === 'settled' || row.override === 'active') {
                written += insertSettle.run(GATEWAY_LOCAL_RUNTIME_KEY, row.session_id, row.override, row.settled_at).changes;
              }
            }
          });
        } finally {
          dstDb?.close();
        }
      }

      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'session_index',
        sourcePath: srcPath,
        status: 'completed',
        processedCount: written,
        totalVerified: extracted.pins.length + extracted.settles.length,
      });
    } catch (error) {
      failedKeys.push(sourceKey);
      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'session_index',
        sourcePath: srcPath,
        status: 'failed',
        error: errorMessage(error),
      });
    }
  }

  // Also collect pins already in destination DB so head backfill always covers pinned sessions
  if (fs.existsSync(dstSessionIndexDbPath)) {
    try {
      await withReadOnlySnapshotSqlite(dstSessionIndexDbPath, (db) => {
        if (!tableExists(db, 'session_pin')) return;
        for (const row of db.prepare('SELECT session_id FROM session_pin').all<{ session_id: string }>()) {
          pinnedIds.add(row.session_id);
        }
      });
    } catch {
      // ignore
    }
  }

  return { pinnedIds: [...pinnedIds], failedKeys };
}

async function upgradeAssistantsData(
  upgDb: SqliteDb,
  sourceDirs: readonly string[],
  config: GatewayConfigData,
): Promise<string[]> {
  const failedKeys: string[] = [];
  if (config.devMode) return failedKeys;

  // Validate and open candidate assistant DBs first (fresher sources merged first)
  const pendingCandidates: Array<{ sourceKey: string; srcPath: string }> = [];
  for (const dir of sourceDirs) {
    const srcPath = path.join(dir, 'assistants.sqlite');
    if (!fs.existsSync(srcPath)) continue;
    const sourceKey = `assistants_db:${path.resolve(srcPath)}`;
    if (getSourceState(upgDb, sourceKey)?.status === 'completed') continue;
    pendingCandidates.push({ sourceKey, srcPath });
  }

  type LoadedAssistantSource = {
    sourceKey: string;
    srcPath: string;
    maxUpdated: number;
    maxRevision: number;
    tables: Map<string, Array<Record<string, unknown>>>;
  };

  const loadedSources: LoadedAssistantSource[] = [];
  for (const candidate of pendingCandidates) {
    try {
      const loaded = await withReadOnlySnapshotSqlite(candidate.srcPath, (srcDb) => {
        if (!tableExists(srcDb, 'assistant_v2')) return null;
        const stats = srcDb
          .prepare('SELECT COUNT(*) AS count, COALESCE(MAX(updated_at), 0) AS maxUpdated FROM assistant_v2')
          .get<{ count: number; maxUpdated: number }>();
        if (!stats || Number(stats.count ?? 0) === 0) return null;
        const maxRevision = tableExists(srcDb, 'assistant_meta')
          ? Number(
              srcDb.prepare("SELECT value FROM assistant_meta WHERE key = 'revision'").get<{ value: string }>()?.value ?? 0,
            ) || 0
          : 0;
        const tables = new Map<string, Array<Record<string, unknown>>>();
        for (const table of ASSISTANT_TABLES) {
          if (!tableExists(srcDb, table)) continue;
          const cols = tableColumns(srcDb, table);
          const orderBy =
            table === 'assistant_v2' && cols.includes('pinned_at')
              ? ' ORDER BY pinned_at DESC'
              : table === 'assistant_project_watch_delivery'
                ? ' ORDER BY id'
                : '';
          tables.set(table, srcDb.prepare(`SELECT ${cols.join(', ')} FROM ${table}${orderBy}`).all<Record<string, unknown>>());
        }
        return {
          sourceKey: candidate.sourceKey,
          srcPath: candidate.srcPath,
          maxUpdated: Number(stats.maxUpdated ?? 0),
          maxRevision,
          tables,
        };
      });
      if (!loaded) {
        upsertSourceState(upgDb, {
          sourceKey: candidate.sourceKey,
          kind: 'assistants_db',
          sourcePath: candidate.srcPath,
          status: 'completed',
          processedCount: 0,
          totalVerified: 0,
        });
      } else {
        loadedSources.push(loaded);
      }
    } catch (error) {
      // Never write an empty destination DB on source read failure!
      failedKeys.push(candidate.sourceKey);
      upsertSourceState(upgDb, {
        sourceKey: candidate.sourceKey,
        kind: 'assistants_db',
        sourcePath: candidate.srcPath,
        status: 'failed',
        error: errorMessage(error),
      });
    }
  }

  if (loadedSources.length > 0) {
    loadedSources.sort((a, b) => b.maxUpdated - a.maxUpdated);
    let dstDb: SqliteDb | null = null;
    try {
      dstDb = await openSqliteDb(config.assistantsDbPath, { foreignKeys: false });
      ensureAssistantSchema(dstDb, Date.now());
      const target = dstDb;

      target.transaction(() => {
        const ids = (sql: string) => new Set(target.prepare(sql).all<{ id: string }>().map((row) => row.id));
        const hadAssistants = Boolean(target.prepare('SELECT 1 FROM assistant_v2 LIMIT 1').get());
        const deleted = ids('SELECT assistant_id AS id FROM assistant_v2 WHERE tombstone_at IS NOT NULL');
        const reset = ids('SELECT assistant_id AS id FROM assistant_contact_generation WHERE generation > 0');
        const messagesWithParts = ids('SELECT DISTINCT message_id AS id FROM assistant_contact_part');
        const messageExists = target.prepare('SELECT 1 FROM assistant_contact_message WHERE message_id = ?');
        const watchExists = target.prepare('SELECT 1 FROM assistant_project_watch WHERE id = ?');
        const deliveryIdTaken = target.prepare('SELECT 1 FROM assistant_project_watch_delivery WHERE id = ?');
        const assistantExists = target.prepare('SELECT 1 FROM assistant_v2 WHERE assistant_id = ?');
        let pinned = Boolean(
          target.prepare('SELECT 1 FROM assistant_v2 WHERE pinned_at IS NOT NULL AND tombstone_at IS NULL').get(),
        );

        let rowsCopied = 0;
        let maxLegacyRevision = 0;

        for (const source of loadedSources) {
          if (source.maxRevision > maxLegacyRevision) maxLegacyRevision = source.maxRevision;
          for (const table of ASSISTANT_TABLES) {
            const rows = source.tables.get(table);
            if (!rows || rows.length === 0 || !tableExists(target, table)) continue;
            const dstCols = tableColumns(target, table);
            const sampleCols = new Set(Object.keys(rows[0]!));
            const shared = dstCols.filter((c) => sampleCols.has(c));
            if (shared.length === 0) continue;
            const insert = target.prepare(
              `INSERT OR IGNORE INTO ${table} (${shared.join(', ')}) VALUES (${shared.map(() => '?').join(', ')})`,
            );
            for (const rawRow of rows) {
              const assistantID = String(rawRow.assistant_id ?? '');
              let row: Record<string, unknown> | null = rawRow;
              if (table === 'assistant_v2') {
                if (row.pinned_at != null && !row.tombstone_at && !assistantExists.get(assistantID)) {
                  if (pinned) row = { ...row, pinned_at: null };
                  else pinned = true;
                }
              } else {
                if (deleted.has(assistantID)) row = null;
                else if (ASSISTANT_TRANSCRIPT_TABLES.has(table) && reset.has(assistantID)) row = null;
                else if (table === 'assistant_contact_watch') {
                  // Never replay historical contact watches or channel resumes on upgrade!
                  row = {
                    ...row,
                    active: 0,
                    remote_resume_pending: 0,
                  };
                } else if (table === 'assistant_contact_part') {
                  const messageID = String(row.message_id);
                  if (messagesWithParts.has(messageID) || !messageExists.get(messageID)) row = null;
                } else if (table === 'assistant_project_watch_delivery') {
                  if (!watchExists.get(row.watch_id)) row = null;
                  else if (deliveryIdTaken.get(row.id)) row = { ...row, id: null };
                }
              }
              if (!row) continue;
              const res = insert.run(...shared.map((c) => row![c] ?? null));
              rowsCopied += res.changes;
            }
          }
        }

        if (rowsCopied > 0) {
          target
            .prepare(
              `UPDATE assistant_meta SET value = MAX(CAST(value AS INTEGER), CAST(? AS INTEGER)) + CAST(? AS INTEGER)
               WHERE key = 'revision'`,
            )
            .run(maxLegacyRevision, hadAssistants ? 1 : 0);
        }
        cleanupSupersededContactErrors(target);
      });

      for (const source of loadedSources) {
        const count = source.tables.get('assistant_v2')?.length ?? 0;
        upsertSourceState(upgDb, {
          sourceKey: source.sourceKey,
          kind: 'assistants_db',
          sourcePath: source.srcPath,
          status: 'completed',
          processedCount: count,
          totalVerified: count,
        });
      }
    } catch (error) {
      for (const source of loadedSources) {
        failedKeys.push(source.sourceKey);
        upsertSourceState(upgDb, {
          sourceKey: source.sourceKey,
          kind: 'assistants_db',
          sourcePath: source.srcPath,
          status: 'failed',
          error: errorMessage(error),
        });
      }
    } finally {
      dstDb?.close();
    }
  }

  // Additive attachment & workspace copy (preserve existing files, never overwrite)
  for (const dir of sourceDirs) {
    for (const sub of ['prompt-attachments', 'assistant-workspaces'] as const) {
      const srcSub = path.join(dir, sub);
      if (!fs.existsSync(srcSub)) continue;
      const sourceKey = `assistants_files:${path.resolve(srcSub)}`;
      if (getSourceState(upgDb, sourceKey)?.status === 'completed') continue;
      const res = copyMissingFiles(srcSub, path.join(config.dataDir, sub));
      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'assistants_files',
        sourcePath: srcSub,
        status: res.failed ? 'failed' : 'completed',
        processedCount: res.copied,
        totalVerified: res.copied,
        error: res.failed ? 'partial_copy_failed' : null,
      });
      if (res.failed) failedKeys.push(sourceKey);
    }
  }

  return failedKeys;
}

async function upgradeScheduledTasksAndReceipts(
  upgDb: SqliteDb,
  sourceDirs: readonly string[],
  dstScheduledTasksDbPath: string,
  localProjects: ReadonlyArray<Record<string, unknown>>,
): Promise<string[]> {
  const failedKeys: string[] = [];
  const projectIdByPath = new Map<string, string>();
  const projectIdById = new Set<string>();
  for (const project of localProjects) {
    const id = typeof project.id === 'string' ? project.id : '';
    const p = normalizeDir(project.path);
    if (id) projectIdById.add(id);
    if (id && p) projectIdByPath.set(p, id);
  }

  // 1. Legacy Gateway scheduled-tasks.sqlite (tasks + execution receipts, neutralizing running/pending replay)
  for (const dir of sourceDirs) {
    const srcPath = path.join(dir, 'scheduled-tasks.sqlite');
    if (!fs.existsSync(srcPath)) continue;
    const sourceKey = `scheduled_tasks_db:${path.resolve(srcPath)}`;
    if (getSourceState(upgDb, sourceKey)?.status === 'completed') continue;

    try {
      const extracted = await withReadOnlySnapshotSqlite(srcPath, (srcDb) => {
        const tasks = tableExists(srcDb, 'scheduled_task')
          ? srcDb.prepare(`SELECT ${tableColumns(srcDb, 'scheduled_task').join(', ')} FROM scheduled_task`).all<Record<string, unknown>>()
          : [];
        const runs = tableExists(srcDb, 'scheduled_task_run')
          ? srcDb.prepare(`SELECT ${tableColumns(srcDb, 'scheduled_task_run').join(', ')} FROM scheduled_task_run`).all<Record<string, unknown>>()
          : [];
        return { tasks, runs };
      });

      let inserted = 0;
      if (extracted.tasks.length > 0 || extracted.runs.length > 0) {
        let dstDb: SqliteDb | null = null;
        try {
          dstDb = await openSqliteDb(dstScheduledTasksDbPath, { foreignKeys: false });
          ensureScheduledTaskSchema(dstDb);
          const targetDb = dstDb;
          const now = Date.now();

          const insertRows = (table: string, rows: Record<string, unknown>[], mapRow?: (r: Record<string, unknown>) => Record<string, unknown>) => {
            if (rows.length === 0 || !tableExists(targetDb, table)) return 0;
            const dstCols = tableColumns(targetDb, table);
            const srcCols = new Set(Object.keys(rows[0]!));
            const shared = dstCols.filter((c) => srcCols.has(c));
            if (shared.length === 0) return 0;
            const stmt = targetDb.prepare(
              `INSERT OR IGNORE INTO ${table} (${shared.join(', ')}) VALUES (${shared.map(() => '?').join(', ')})`,
            );
            let count = 0;
            for (const raw of rows) {
              const mapped = mapRow ? mapRow(raw) : raw;
              count += stmt.run(...shared.map((c) => mapped[c] ?? null)).changes;
            }
            return count;
          };

          targetDb.transaction(() => {
            inserted += insertRows('scheduled_task', extracted.tasks, (row) => ({
              ...row,
              // Clear old instance ownership so standalone upgraded tasks remain clean until re-bound
              owner_instance_id: null,
              // Prevent immediate overdue replay burst by keeping last_status settled if it was 'running'
              last_status: row.last_status === 'running' ? 'error' : row.last_status,
            }));
            inserted += insertRows('scheduled_task_run', extracted.runs, (row) => {
              const wasRunning = row.status === 'running';
              return {
                ...row,
                status: wasRunning ? 'error' : row.status,
                error: wasRunning ? (row.error ?? 'interrupted') : row.error,
                finished_at: wasRunning ? (row.finished_at ?? now) : row.finished_at,
                // Never replay historical completion events or assistant callbacks on upgrade!
                result_pending: 0,
              };
            });
          });
        } finally {
          dstDb?.close();
        }
      }

      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'scheduled_tasks_db',
        sourcePath: srcPath,
        status: 'completed',
        processedCount: inserted,
        totalVerified: extracted.tasks.length + extracted.runs.length,
      });
    } catch (error) {
      failedKeys.push(sourceKey);
      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'scheduled_tasks_db',
        sourcePath: srcPath,
        status: 'failed',
        error: errorMessage(error),
      });
    }
  }

  // 2. Legacy Electron per-project JSON scheduled tasks (`projects/*.json`)
  for (const dir of sourceDirs) {
    const srcProjectsDir = path.join(dir, 'projects');
    if (!fs.existsSync(srcProjectsDir)) continue;
    const sourceKey = `scheduled_tasks_json:${path.resolve(srcProjectsDir)}`;
    if (getSourceState(upgDb, sourceKey)?.status === 'completed') continue;

    try {
      const entries = fs.readdirSync(srcProjectsDir).filter((name) => name.endsWith('.json') && !name.includes('.tmp-'));
      const toInsert: Array<{ projectId: string; item: Record<string, unknown> }> = [];

      for (const fileName of entries) {
        const parsed = JSON.parse(fs.readFileSync(path.join(srcProjectsDir, fileName), 'utf8')) as {
          scheduledTasks?: unknown[];
        };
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
          if (isRecord(item)) toInsert.push({ projectId, item });
        }
      }

      let migrated = 0;
      if (toInsert.length > 0) {
        let dstDb: SqliteDb | null = null;
        try {
          dstDb = await openSqliteDb(dstScheduledTasksDbPath, { foreignKeys: false });
          ensureScheduledTaskSchema(dstDb);
          const insert = dstDb.prepare(`
            INSERT OR IGNORE INTO scheduled_task (
              project_id, task_id, name, enabled, schedule, execution,
              created_at, updated_at, next_run_at, last_run_at, last_status, last_error, last_session_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          const now = Date.now();
          dstDb.transaction(() => {
            for (const { projectId, item } of toInsert) {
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
          });
        } finally {
          dstDb?.close();
        }
      }

      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'scheduled_tasks_json',
        sourcePath: srcProjectsDir,
        status: 'completed',
        processedCount: migrated,
        totalVerified: toInsert.length,
      });
    } catch (error) {
      failedKeys.push(sourceKey);
      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'scheduled_tasks_json',
        sourcePath: srcProjectsDir,
        status: 'failed',
        error: errorMessage(error),
      });
    }
  }

  return failedKeys;
}

async function upgradeMessageQueueAndAttachments(
  upgDb: SqliteDb,
  sourceDirs: readonly string[],
  config: GatewayConfigData,
): Promise<string[]> {
  const failedKeys: string[] = [];

  for (const dir of sourceDirs) {
    const srcAttDir = path.join(dir, 'message-queue-attachments');
    if (fs.existsSync(srcAttDir)) {
      const attKey = `message_queue_attachments:${path.resolve(srcAttDir)}`;
      if (getSourceState(upgDb, attKey)?.status !== 'completed') {
        const res = copyMissingFiles(srcAttDir, config.messageQueueAttachmentRoot);
        upsertSourceState(upgDb, {
          sourceKey: attKey,
          kind: 'message_queue_attachments',
          sourcePath: srcAttDir,
          status: res.failed ? 'failed' : 'completed',
          processedCount: res.copied,
          totalVerified: res.copied,
          error: res.failed ? 'partial_copy_failed' : null,
        });
        if (res.failed) failedKeys.push(attKey);
      }
    }

    const srcDbPath = path.join(dir, 'message-queue.sqlite');
    if (!fs.existsSync(srcDbPath)) continue;
    const sourceKey = `message_queue_db:${path.resolve(srcDbPath)}`;
    if (getSourceState(upgDb, sourceKey)?.status === 'completed') continue;

    // Never overwrite an already populated NSH message-queue.sqlite
    if (fs.existsSync(config.messageQueueDbPath)) {
      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'message_queue_db',
        sourcePath: srcDbPath,
        status: 'completed',
        processedCount: 0,
        totalVerified: 0,
      });
      continue;
    }

    try {
      // Verify schema v5 before copying snapshot
      const isV5 = await withReadOnlySnapshotSqlite(srcDbPath, (srcDb) => {
        if (!tableExists(srcDb, 'queue_meta')) return false;
        const ver = srcDb.prepare("SELECT value FROM queue_meta WHERE key = 'schema_version'").get<{ value: string }>()?.value;
        return ver === '5';
      });
      if (isV5) {
        await withReadOnlySnapshotSqlite(srcDbPath, async (srcDb) => {
          let dstDb: SqliteDb | null = null;
          try {
            fs.mkdirSync(path.dirname(config.messageQueueDbPath), { recursive: true });
            dstDb = await openSqliteDb(config.messageQueueDbPath, { foreignKeys: false });
            const ddlRows = srcDb
              .prepare("SELECT sql FROM sqlite_master WHERE type IN ('table', 'index') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'")
              .all<{ sql: string }>();
            for (const row of ddlRows) {
              dstDb.exec(row.sql);
            }
            const tables = srcDb
              .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
              .all<{ name: string }>()
              .map((r) => r.name);
            for (const table of tables) {
              copyCommonRows(srcDb, dstDb, table, {
                mapRow:
                  table === 'queue_item'
                    ? (row) => ({
                        ...row,
                        // Prevent auto-replaying in-flight sends from before upgrade
                        status: row.status === 'sending' || row.status === 'reconciling' ? 'unresolved' : row.status,
                      })
                    : undefined,
              });
            }
          } finally {
            dstDb?.close();
          }
        });
      }
      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'message_queue_db',
        sourcePath: srcDbPath,
        status: 'completed',
        processedCount: isV5 ? 1 : 0,
        totalVerified: isV5 ? 1 : 0,
      });
    } catch (error) {
      failedKeys.push(sourceKey);
      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'message_queue_db',
        sourcePath: srcDbPath,
        status: 'failed',
        error: errorMessage(error),
      });
    }
  }

  return failedKeys;
}

function upgradeSpeechAndPlugins(
  upgDb: SqliteDb,
  sourceDirs: readonly string[],
  config: GatewayConfigData,
): string[] {
  const failedKeys: string[] = [];
  for (const dir of sourceDirs) {
    // Speech config (settings.json, volcengine.json, asr-plugin-configs.json) - additive only, never overwrite NSH voice settings
    const srcSpeech = path.join(dir, 'speech');
    if (fs.existsSync(srcSpeech)) {
      const sourceKey = `speech:${path.resolve(srcSpeech)}`;
      if (getSourceState(upgDb, sourceKey)?.status !== 'completed') {
        const dstSpeech = path.join(config.dataDir, 'speech');
        const dstHasSettings = fs.existsSync(path.join(dstSpeech, 'settings.json'));
        let copied = 0;
        let failed = false;
        const candidates = dstHasSettings
          ? ['asr-plugin-configs.json']
          : ['settings.json', 'volcengine.json', 'asr-plugin-configs.json'];
        for (const name of candidates) {
          const from = path.join(srcSpeech, name);
          const to = path.join(dstSpeech, name);
          if (!fs.existsSync(from) || fs.existsSync(to)) continue;
          const ok = guard(() => {
            fs.mkdirSync(dstSpeech, { recursive: true, mode: 0o700 });
            const tmp = `${to}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
            try {
              fs.copyFileSync(from, tmp);
              fs.chmodSync(tmp, 0o600);
              fs.renameSync(tmp, to);
            } finally {
              fs.rmSync(tmp, { force: true });
            }
            return true;
          });
          if (ok) copied += 1;
          else failed = true;
        }
        upsertSourceState(upgDb, {
          sourceKey,
          kind: 'speech',
          sourcePath: srcSpeech,
          status: failed ? 'failed' : 'completed',
          processedCount: copied,
          totalVerified: copied,
          error: failed ? 'speech_copy_failed' : null,
        });
        if (failed) failedKeys.push(sourceKey);
      }
    }

    // Plugins (`yuri-config/`), `project-icons/`, `magic-prompts.json` (additive, never overwrite)
    for (const sub of ['yuri-config', 'project-icons'] as const) {
      const srcSub = path.join(dir, sub);
      if (!fs.existsSync(srcSub)) continue;
      const sourceKey = `plugins_dir:${path.resolve(srcSub)}`;
      if (getSourceState(upgDb, sourceKey)?.status === 'completed') continue;
      const res = copyMissingFiles(srcSub, path.join(config.dataDir, sub));
      upsertSourceState(upgDb, {
        sourceKey,
        kind: 'plugins',
        sourcePath: srcSub,
        status: res.failed ? 'failed' : 'completed',
        processedCount: res.copied,
        totalVerified: res.copied,
        error: res.failed ? 'plugin_dir_copy_failed' : null,
      });
      if (res.failed) failedKeys.push(sourceKey);
    }

    const srcMagic = path.join(dir, 'magic-prompts.json');
    if (fs.existsSync(srcMagic)) {
      const sourceKey = `magic_prompts:${path.resolve(srcMagic)}`;
      if (getSourceState(upgDb, sourceKey)?.status !== 'completed') {
        const dstMagic = path.join(config.dataDir, 'magic-prompts.json');
        let copied = 0;
        let failed = false;
        if (!fs.existsSync(dstMagic)) {
          const ok = guard(() => {
            fs.copyFileSync(srcMagic, dstMagic);
            fs.chmodSync(dstMagic, 0o600);
            return true;
          });
          if (ok) copied = 1;
          else failed = true;
        }
        upsertSourceState(upgDb, {
          sourceKey,
          kind: 'plugins',
          sourcePath: srcMagic,
          status: failed ? 'failed' : 'completed',
          processedCount: copied,
          totalVerified: copied,
          error: failed ? 'magic_prompts_copy_failed' : null,
        });
        if (failed) failedKeys.push(sourceKey);
      }
    }
  }
  return failedKeys;
}

const SESSION_V2_SELECT = `
  rowid AS _rowid,
  id, project_id, parent_id, directory, title, metadata,
  cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
  agent, model, time_created, time_updated, time_archived, time_idle, idle_outcome
`;

type RawSessionV2WithRowId = RawSessionV2Row & { readonly _rowid: number };

function ensureBuiltinSessionSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS builtin_sessions (
      id TEXT PRIMARY KEY, updated INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS builtin_messages (
      position INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
      UNIQUE(session_id, id)
    );
  `);
}

function mapAndStoreSessionRows(input: {
  readonly upgDb: SqliteDb;
  readonly builtinDb: SqliteDb | null;
  readonly installId: string;
  readonly runtimeId: string;
  readonly sourceKey: string;
  readonly rows: readonly RawSessionV2Row[];
}): number {
  const { upgDb, builtinDb, installId, runtimeId, sourceKey, rows } = input;
  if (rows.length === 0) return 0;

  upgDb.transaction(() => {
    for (const row of rows) {
      const dir = normalizeDir(row.directory) ?? row.directory ?? '';
      if (!dir || isRemoteLocatorPath(dir)) continue;
      const nativeWorkspaceId = row.project_id || dir;
      upsertEntityMapping(upgDb, {
        installId,
        runtimeId,
        entityKind: 'session',
        nativeWorkspaceId,
        nativeId: row.id,
        parentNativeId: row.parent_id ?? null,
        localDirectory: dir,
        archivedAt: typeof row.time_archived === 'number' && row.time_archived > 0 ? Math.trunc(row.time_archived) : 0,
        updatedAt: typeof row.time_updated === 'number' ? Math.trunc(row.time_updated) : 0,
        sourceKey,
      });
    }
  });

  if (builtinDb) {
    const insert = builtinDb.prepare('INSERT OR IGNORE INTO builtin_sessions (id, updated, data) VALUES (?, ?, ?)');
    builtinDb.transaction(() => {
      for (const row of rows) {
        const dir = normalizeDir(row.directory) ?? row.directory ?? '';
        if (!dir || isRemoteLocatorPath(dir)) continue;
        const info = rawSessionV2ToBuiltinInfo(row);
        const updated = (info.time as { updated: number }).updated;
        insert.run(row.id, updated, JSON.stringify(info));
      }
    });
  }

  return rows.length;
}

function resolveSources(
  config: GatewayConfigData,
  explicitSources?: LocalUpgradeSources,
): { readonly skipReason?: string; readonly sources: Required<LocalUpgradeSources>; readonly sourceDirs: string[]; readonly opencodeDbPath: string } {
  if (!explicitSources) {
    const runtimeEnv = process.env;
    const nodeEnvKey = 'NODE_ENV';
    if (
      config.runtime === 'test' ||
      runtimeEnv.VITEST ||
      runtimeEnv[nodeEnvKey] === 'test' ||
      isEphemeralTestPath(config.dataDir)
    ) {
      return {
        skipReason: 'test-runtime',
        sources: { legacyGatewayDataDir: '', yuriConfigDir: '', electronAppDataDir: '', opencodeDataDir: '' },
        sourceDirs: [],
        opencodeDbPath: '',
      };
    }
    if (runtimeEnv.YURI_DISABLE_LOCAL_UPGRADE === '1') {
      return {
        skipReason: 'disabled-by-env',
        sources: { legacyGatewayDataDir: '', yuriConfigDir: '', electronAppDataDir: '', opencodeDataDir: '' },
        sourceDirs: [],
        opencodeDbPath: '',
      };
    }
  }

  const defaults = resolveDefaultUpgradeSources();
  const sources: Required<LocalUpgradeSources> = {
    legacyGatewayDataDir: explicitSources?.legacyGatewayDataDir ?? defaults.legacyGatewayDataDir,
    yuriConfigDir: explicitSources?.yuriConfigDir ?? defaults.yuriConfigDir,
    electronAppDataDir: explicitSources?.electronAppDataDir ?? defaults.electronAppDataDir,
    opencodeDataDir: explicitSources?.opencodeDataDir ?? defaults.opencodeDataDir,
  };

  // Order: newer legacy gateway -> ~/.config/yuri -> Electron AppData
  const sourceDirs = distinctExistingDirs(
    [sources.legacyGatewayDataDir, sources.yuriConfigDir, sources.electronAppDataDir],
    config.dataDir,
  );
  const opencodeDbPath = sources.opencodeDataDir ? path.join(sources.opencodeDataDir, 'opencode.db') : '';
  const hasOpenCodeDb = Boolean(opencodeDbPath && fs.existsSync(opencodeDbPath));

  if (sourceDirs.length === 0 && !hasOpenCodeDb) {
    return { skipReason: 'no-legacy-sources', sources, sourceDirs, opencodeDbPath };
  }

  return { sources, sourceDirs, opencodeDbPath };
}

/**
 * Fast, non-blocking startup phase for standalone local upgrade.
 * Restores local projects, metadata, pins/settle, unread, order, folders, speech, plugins,
 * assistants, scheduled tasks + receipts (without replaying history), isolates ALL legacy
 * identity/Relay credentials, and seeds only the initial readable head of engine sessions so
 * offline local use starts immediately while full history backfills asynchronously.
 */
export async function prepareLocalUpgrade(
  config: GatewayConfigData,
  explicitSources?: LocalUpgradeSources,
  options: LocalUpgradePrepareOptions = {},
): Promise<LocalUpgradePrepareSummary> {
  const resolved = resolveSources(config, explicitSources);
  if (resolved.skipReason) {
    return {
      active: false,
      skippedReason: resolved.skipReason,
      needsBackfill: false,
      failedSources: [],
      headSessionsRestored: 0,
    };
  }

  fs.mkdirSync(config.dataDir, { recursive: true });
  const upgDbPath = path.join(config.dataDir, LOCAL_UPGRADE_DB_NAME);
  const upgDb = await openSqliteDb(upgDbPath, { foreignKeys: false });

  try {
    const installId = ensureUpgradeDb(upgDb);
    const failedSources: string[] = [];

    // 1. Settings & local projects (always strips legacy identity / Relay / remote hosts)
    const settingsRes = upgradeSettingsAdditive(upgDb, installId, resolved.sourceDirs, config.settingsPath);
    failedSources.push(...settingsRes.failedKeys);

    // 2. Non-authoritative remote display preferences & SSH hints (never populates active remote-hosts.sqlite)
    failedSources.push(...(await extractLegacyRemoteReferences(upgDb, resolved.sourceDirs)));

    // 3. Session metadata (Host archive stamps), order, and folders
    failedSources.push(
      ...upgradeJsonRecordFileAdditive(
        upgDb,
        'session_metadata',
        resolved.sourceDirs,
        'sessions-metadata.json',
        path.join(config.dataDir, 'sessions-metadata.json'),
        (existing, incoming) => {
          const next = { ...existing };
          let added = 0;
          for (const [k, v] of Object.entries(incoming)) {
            if (!(k in next)) {
              next[k] = v;
              added += 1;
            }
          }
          return { next, added };
        },
      ),
    );
    failedSources.push(
      ...upgradeJsonRecordFileAdditive(
        upgDb,
        'session_order',
        resolved.sourceDirs,
        'session-order.json',
        path.join(config.dataDir, 'session-order.json'),
        (existing, incoming) => {
          const baseOrder = isRecord(existing.sessionOrderByScope) ? { ...existing.sessionOrderByScope } : {};
          const baseActivity = isRecord(existing.sessionOrderActivityByScope) ? { ...existing.sessionOrderActivityByScope } : {};
          const incOrder = isRecord(incoming.sessionOrderByScope) ? incoming.sessionOrderByScope : {};
          const incActivity = isRecord(incoming.sessionOrderActivityByScope) ? incoming.sessionOrderActivityByScope : {};
          let added = 0;
          for (const [scope, list] of Object.entries(incOrder)) {
            if (!(scope in baseOrder)) {
              baseOrder[scope] = list;
              added += 1;
            }
          }
          for (const [scope, act] of Object.entries(incActivity)) {
            if (!(scope in baseActivity)) {
              baseActivity[scope] = act;
            }
          }
          const rev = Math.max(
            typeof existing.revision === 'number' ? existing.revision : 0,
            typeof incoming.revision === 'number' ? incoming.revision : 0,
          );
          return {
            next: { revision: rev, sessionOrderByScope: baseOrder, sessionOrderActivityByScope: baseActivity },
            added,
          };
        },
      ),
    );
    failedSources.push(
      ...upgradeJsonRecordFileAdditive(
        upgDb,
        'session_folders',
        resolved.sourceDirs,
        'sessions-directories.json',
        path.join(config.dataDir, 'sessions-directories.json'),
        (existing, incoming) => {
          const baseFolders = isRecord(existing.foldersMap) ? { ...existing.foldersMap } : {};
          const incFolders = isRecord(incoming.foldersMap) ? incoming.foldersMap : {};
          let added = 0;
          for (const [k, v] of Object.entries(incFolders)) {
            if (!(k in baseFolders)) {
              baseFolders[k] = v;
              added += 1;
            }
          }
          const collapsed = Array.isArray(existing.collapsedFolderIds)
            ? existing.collapsedFolderIds
            : Array.isArray(incoming.collapsedFolderIds)
              ? incoming.collapsedFolderIds
              : [];
          return {
            next: {
              version: 1,
              foldersMap: baseFolders,
              collapsedFolderIds: collapsed,
              updatedAt: Math.max(
                typeof existing.updatedAt === 'number' ? existing.updatedAt : 0,
                typeof incoming.updatedAt === 'number' ? incoming.updatedAt : 0,
              ),
            },
            added,
          };
        },
      ),
    );

    // 4. Unread state & session-index pins/settle/baseline (reads uncheckpointed WAL cleanly)
    failedSources.push(...(await upgradeUnreadStore(upgDb, resolved.sourceDirs, config.notificationsDbPath)));
    const idxRes = await upgradeSessionIndexState(upgDb, resolved.sourceDirs, config.sessionIndexDbPath);
    failedSources.push(...idxRes.failedKeys);

    // 5. Assistants, scheduled tasks + receipts, message-queue drafts/attachments, speech & plugins
    failedSources.push(...(await upgradeAssistantsData(upgDb, resolved.sourceDirs, config)));
    failedSources.push(
      ...(await upgradeScheduledTasksAndReceipts(
        upgDb,
        resolved.sourceDirs,
        config.scheduledTasksDbPath,
        settingsRes.localProjects,
      )),
    );
    failedSources.push(...(await upgradeMessageQueueAndAttachments(upgDb, resolved.sourceDirs, config)));
    failedSources.push(...upgradeSpeechAndPlugins(upgDb, resolved.sourceDirs, config));

    // 6. Fast head-only recovery of OpenCode engine sessions (full history runs asynchronously in runLocalUpgradeBackfill)
    let headSessionsRestored = 0;
    let needsBackfill = false;
    const headLimit = Math.max(10, Math.min(500, options.headLimit ?? DEFAULT_HEAD_LIMIT));

    if (resolved.opencodeDbPath && fs.existsSync(resolved.opencodeDbPath)) {
      const sourceKey = `engine:opencode:${path.resolve(resolved.opencodeDbPath)}`;
      const prevState = getSourceState(upgDb, sourceKey);
      if (prevState?.status !== 'completed') {
        try {
          const headRows = await withReadOnlySnapshotSqlite(resolved.opencodeDbPath, (ocDb) => {
            if (!tableExists(ocDb, 'session_v2')) return { rows: [] as RawSessionV2Row[], totalCount: 0 };
            const totalCount = ocDb.prepare('SELECT COUNT(*) AS c FROM session_v2').get<{ c: number }>()?.c ?? 0;
            const byId = new Map<string, RawSessionV2Row>();
            // Always restore pinned sessions immediately for first screen
            for (let i = 0; i < idxRes.pinnedIds.length; i += 200) {
              const chunk = idxRes.pinnedIds.slice(i, i + 200);
              const rows = ocDb
                .prepare(`SELECT ${SESSION_V2_SELECT} FROM session_v2 WHERE id IN (${chunk.map(() => '?').join(',')})`)
                .all<RawSessionV2Row>(...chunk);
              for (const row of rows) byId.set(row.id, row);
            }
            const recent = ocDb
              .prepare(`SELECT ${SESSION_V2_SELECT} FROM session_v2 ORDER BY time_updated DESC LIMIT ?`)
              .all<RawSessionV2Row>(headLimit);
            for (const row of recent) byId.set(row.id, row);
            return { rows: [...byId.values()], totalCount };
          });

          let builtinDb: SqliteDb | null = null;
          try {
            if (config.opencodeBuiltinEnabled && headRows.rows.length > 0) {
              builtinDb = await openSqliteDb(path.join(config.dataDir, 'opencode-builtin.sqlite'), { foreignKeys: false });
              ensureBuiltinSessionSchema(builtinDb);
            }
            headSessionsRestored = mapAndStoreSessionRows({
              upgDb,
              builtinDb,
              installId,
              runtimeId: 'opencode',
              sourceKey,
              rows: headRows.rows,
            });
          } finally {
            builtinDb?.close();
          }

          if (headRows.totalCount === 0) {
            upsertSourceState(upgDb, {
              sourceKey,
              kind: 'engine:opencode',
              sourcePath: resolved.opencodeDbPath,
              status: 'completed',
              cursor: null,
              processedCount: 0,
              totalVerified: 0,
            });
          } else {
            // Preserve existing pagination cursor if resuming an interrupted upgrade!
            const existingCursorRow = upgDb
              .prepare('SELECT cursor, processed_count FROM upgrade_source_state WHERE source_key = ?')
              .get<{ cursor: string | null; processed_count: number }>(sourceKey);
            upsertSourceState(upgDb, {
              sourceKey,
              kind: 'engine:opencode',
              sourcePath: resolved.opencodeDbPath,
              status: 'in_progress',
              cursor: existingCursorRow?.cursor ?? null,
              processedCount: Math.max(existingCursorRow?.processed_count ?? 0, headSessionsRestored),
              totalVerified: 0,
            });
            needsBackfill = true;
          }
        } catch (error) {
          failedSources.push(sourceKey);
          upsertSourceState(upgDb, {
            sourceKey,
            kind: 'engine:opencode',
            sourcePath: resolved.opencodeDbPath,
            status: 'failed',
            error: errorMessage(error),
          });
        }
      }
    }

    return {
      active: true,
      needsBackfill,
      failedSources,
      headSessionsRestored,
    };
  } finally {
    upgDb.close();
  }
}

/**
 * Resumable, paginated full-history backfill & source-level reconciliation.
 * Processes all sessions (including archived & child sessions, with no 5,000 cap or 30-day window),
 * commits durable rowid checkpoints per page, yields between pages, and finishes with an
 * authoritative ID-set reconciliation handling concurrent writes & deletes during the scan.
 */
export async function runLocalUpgradeBackfill(
  config: GatewayConfigData,
  explicitSources?: LocalUpgradeSources,
  options: LocalUpgradeBackfillOptions = {},
): Promise<LocalUpgradeBackfillResult> {
  const resolved = resolveSources(config, explicitSources);
  if (resolved.skipReason) {
    return { completed: true, aborted: false, processedSessions: 0, verifiedSessions: 0, failedSources: [] };
  }

  const upgDbPath = path.join(config.dataDir, LOCAL_UPGRADE_DB_NAME);
  if (!fs.existsSync(upgDbPath)) {
    return { completed: true, aborted: false, processedSessions: 0, verifiedSessions: 0, failedSources: [] };
  }

  const pageSize = Math.max(50, Math.min(2000, options.pageSize ?? DEFAULT_PAGE_SIZE));
  const upgDb = await openSqliteDb(upgDbPath, { foreignKeys: false });
  const failedSources: string[] = [];
  let totalProcessed = 0;
  let totalVerified = 0;
  let aborted = false;

  try {
    const installId = ensureUpgradeDb(upgDb);
    const pendingEngineSources = upgDb
      .prepare(
        `SELECT source_key, source_path, cursor, processed_count
         FROM upgrade_source_state
         WHERE kind = 'engine:opencode' AND status != 'completed'`,
      )
      .all<{ source_key: string; source_path: string; cursor: string | null; processed_count: number }>();

    if (pendingEngineSources.length === 0) {
      const existingVerified =
        upgDb
          .prepare("SELECT COALESCE(SUM(total_verified), 0) AS c FROM upgrade_source_state WHERE kind = 'engine:opencode'")
          .get<{ c: number }>()?.c ?? 0;
      return { completed: true, aborted: false, processedSessions: 0, verifiedSessions: existingVerified, failedSources: [] };
    }

    let builtinDb: SqliteDb | null = null;
    try {
      if (config.opencodeBuiltinEnabled) {
        builtinDb = await openSqliteDb(path.join(config.dataDir, 'opencode-builtin.sqlite'), { foreignKeys: false });
        ensureBuiltinSessionSchema(builtinDb);
      }

      for (const src of pendingEngineSources) {
        if (options.signal?.aborted) {
          aborted = true;
          break;
        }
        if (!fs.existsSync(src.source_path)) {
          failedSources.push(src.source_key);
          upsertSourceState(upgDb, {
            sourceKey: src.source_key,
            kind: 'engine:opencode',
            sourcePath: src.source_path,
            status: 'failed',
            cursor: src.cursor,
            processedCount: src.processed_count,
            error: 'source_file_missing',
          });
          continue;
        }

        try {
          let lastRowId = src.cursor ? Number(src.cursor) : 0;
          if (!Number.isFinite(lastRowId) || lastRowId < 0) lastRowId = 0;
          let processed = src.processed_count;

          const finishedPagination = await withReadOnlySnapshotSqlite(src.source_path, async (ocDb) => {
            if (!tableExists(ocDb, 'session_v2')) return true;

            const pageStmt = ocDb.prepare(
              `SELECT ${SESSION_V2_SELECT}
               FROM session_v2
               WHERE rowid > ?
               ORDER BY rowid ASC
               LIMIT ?`,
            );

            while (true) {
              if (options.signal?.aborted) {
                aborted = true;
                return false;
              }
              const page = pageStmt.all<RawSessionV2WithRowId>(lastRowId, pageSize);
              if (page.length === 0) return true;

              mapAndStoreSessionRows({
                upgDb,
                builtinDb,
                installId,
                runtimeId: 'opencode',
                sourceKey: src.source_key,
                rows: page,
              });

              lastRowId = page[page.length - 1]!._rowid;
              processed += page.length;
              totalProcessed += page.length;

              upsertSourceState(upgDb, {
                sourceKey: src.source_key,
                kind: 'engine:opencode',
                sourcePath: src.source_path,
                status: 'in_progress',
                cursor: String(lastRowId),
                processedCount: processed,
                totalVerified: 0,
              });

              options.onPageCommitted?.({ sourceKey: src.source_key, processed });

              if (options.signal?.aborted) {
                aborted = true;
                return false;
              }
              // Yield to the event loop so local interactive chat remains responsive
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          });

          if (!finishedPagination) break;

          // Authoritative ID-set & parent-reference reconciliation (handles concurrent writes & deletes)
          const verifiedCount = await withReadOnlySnapshotSqlite(src.source_path, (ocDb) => {
            if (!tableExists(ocDb, 'session_v2')) return 0;

            const liveSourceIds = new Set<string>();
            const idStmt = ocDb.prepare(
              `SELECT rowid AS _rowid, id, project_id, parent_id, directory, time_archived, time_updated
               FROM session_v2
               WHERE rowid > ?
               ORDER BY rowid ASC
               LIMIT ?`,
            );
            const fullRowStmt = ocDb.prepare(`SELECT ${SESSION_V2_SELECT} FROM session_v2 WHERE id = ?`);

            const existingMapped = new Map<string, { updatedAt: number; archivedAt: number; deletedAt: number | null }>();
            for (const row of upgDb
              .prepare(
                `SELECT native_id, updated_at, archived_at, deleted_at
                 FROM local_upgrade_entity_map
                 WHERE source_key = ? AND entity_kind = 'session'`,
              )
              .all<{ native_id: string; updated_at: number; archived_at: number; deleted_at: number | null }>(
                src.source_key,
              )) {
              existingMapped.set(row.native_id, {
                updatedAt: row.updated_at,
                archivedAt: row.archived_at,
                deletedAt: row.deleted_at,
              });
            }

            let scanRowId = 0;
            const missingOrUpdatedRows: RawSessionV2Row[] = [];
            while (true) {
              const batch = idStmt.all<{
                _rowid: number;
                id: string;
                project_id: string;
                parent_id: string | null;
                directory: string;
                time_archived: number | null;
                time_updated: number;
              }>(scanRowId, pageSize);
              if (batch.length === 0) break;
              scanRowId = batch[batch.length - 1]!._rowid;

              for (const item of batch) {
                const dir = normalizeDir(item.directory) ?? item.directory ?? '';
                if (!dir || isRemoteLocatorPath(dir)) continue;
                liveSourceIds.add(item.id);
                const mapped = existingMapped.get(item.id);
                const archived = typeof item.time_archived === 'number' && item.time_archived > 0 ? Math.trunc(item.time_archived) : 0;
                if (
                  !mapped ||
                  mapped.deletedAt !== null ||
                  item.time_updated > mapped.updatedAt ||
                  archived !== mapped.archivedAt
                ) {
                  const full = fullRowStmt.get<RawSessionV2Row>(item.id);
                  if (full) missingOrUpdatedRows.push(full);
                }
              }
            }

            if (missingOrUpdatedRows.length > 0) {
              mapAndStoreSessionRows({
                upgDb,
                builtinDb,
                installId,
                runtimeId: 'opencode',
                sourceKey: src.source_key,
                rows: missingOrUpdatedRows,
              });
            }

            // Mark sessions deleted from source during scan as deleted in entity map
            const nowTs = Date.now();
            const markDeleted = upgDb.prepare(
              `UPDATE local_upgrade_entity_map
               SET deleted_at = ?
               WHERE source_key = ? AND entity_kind = 'session' AND native_id = ? AND deleted_at IS NULL`,
            );
            upgDb.transaction(() => {
              for (const [nativeId, info] of existingMapped.entries()) {
                if (!liveSourceIds.has(nativeId) && info.deletedAt === null) {
                  markDeleted.run(nowTs, src.source_key, nativeId);
                }
              }
            });

            return liveSourceIds.size;
          });

          totalVerified += verifiedCount;
          upsertSourceState(upgDb, {
            sourceKey: src.source_key,
            kind: 'engine:opencode',
            sourcePath: src.source_path,
            status: 'completed',
            cursor: null,
            processedCount: verifiedCount,
            totalVerified: verifiedCount,
            error: null,
          });
        } catch (error) {
          failedSources.push(src.source_key);
          upsertSourceState(upgDb, {
            sourceKey: src.source_key,
            kind: 'engine:opencode',
            sourcePath: src.source_path,
            status: 'failed',
            cursor: src.cursor,
            processedCount: src.processed_count,
            error: errorMessage(error),
          });
        }
      }
    } finally {
      builtinDb?.close();
    }

    const remainingPending =
      upgDb
        .prepare("SELECT COUNT(*) AS c FROM upgrade_source_state WHERE status IN ('pending', 'in_progress')")
        .get<{ c: number }>()?.c ?? 0;

    return {
      completed: !aborted && remainingPending === 0 && failedSources.length === 0,
      aborted,
      processedSessions: totalProcessed,
      verifiedSessions: totalVerified,
      failedSources,
    };
  } finally {
    upgDb.close();
  }
}

export async function getLocalUpgradeStatus(dataDir: string): Promise<LocalUpgradeStatus> {
  const upgDbPath = path.join(dataDir, LOCAL_UPGRADE_DB_NAME);
  if (!fs.existsSync(upgDbPath)) {
    return {
      state: 'none',
      mappedSessions: 0,
      verifiedSessions: 0,
      pendingSources: [],
      failedSources: [],
      sources: [],
    };
  }

  return withReadOnlySnapshotSqlite(upgDbPath, (db) => {
    const installId = tableExists(db, 'upgrade_meta')
      ? db.prepare("SELECT value FROM upgrade_meta WHERE key = 'install_id'").get<{ value: string }>()?.value
      : undefined;
    const rows = tableExists(db, 'upgrade_source_state')
      ? db
          .prepare(
            `SELECT source_key, kind, source_path, status, processed_count, total_verified, error, updated_at
             FROM upgrade_source_state ORDER BY source_key ASC`,
          )
          .all<{
            source_key: string;
            kind: string;
            source_path: string;
            status: 'pending' | 'in_progress' | 'completed' | 'failed';
            processed_count: number;
            total_verified: number;
            error: string | null;
            updated_at: number;
          }>()
      : [];
    const sources: LocalUpgradeSourceState[] = rows.map((r) => ({
      sourceKey: r.source_key,
      kind: r.kind,
      sourcePath: r.source_path,
      status: r.status,
      processedCount: r.processed_count,
      totalVerified: r.total_verified,
      ...(r.error ? { error: r.error } : {}),
      updatedAt: r.updated_at,
    }));
    const pendingSources = sources.filter((s) => s.status === 'pending' || s.status === 'in_progress').map((s) => s.sourceKey);
    const failedSources = sources.filter((s) => s.status === 'failed').map((s) => s.sourceKey);
    const mappedSessions = tableExists(db, 'local_upgrade_entity_map')
      ? (db
          .prepare("SELECT COUNT(*) AS c FROM local_upgrade_entity_map WHERE entity_kind = 'session' AND deleted_at IS NULL")
          .get<{ c: number }>()?.c ?? 0)
      : 0;
    const verifiedSessions = sources
      .filter((s) => s.kind.startsWith('engine:') && s.status === 'completed')
      .reduce((acc, s) => acc + s.totalVerified, 0);

    const state: LocalUpgradeStatus['state'] =
      sources.length === 0
        ? 'none'
        : pendingSources.length > 0
          ? 'in_progress'
          : failedSources.length > 0
            ? 'partial'
            : 'completed';

    return {
      state,
      ...(installId ? { installId } : {}),
      mappedSessions,
      verifiedSessions,
      pendingSources,
      failedSources,
      sources,
    };
  });
}
