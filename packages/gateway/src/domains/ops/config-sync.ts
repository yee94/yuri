import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyEdits, modify, parse, parseTree } from 'jsonc-parser';
import type { GatewayRouter, RouteContext } from '../../core/router.ts';
import { openSqliteDb, type SqliteDb } from '../../core/sqlite.ts';
import { body, fail, isRecord, json, route, text, type Body } from '../workspace/http.ts';

const FILE_GROUPS = [['config.json', 'opencode.json', 'opencode.jsonc']];
const SINGLE_FILES = ['AGENTS.md', 'cursor-models.json'];
const DIRECTORIES = [
  { path: 'agents', legacy: 'agent' }, { path: 'commands', legacy: 'command' }, { path: 'skills', legacy: 'skill' },
  { path: 'snippet' }, { path: 'snippets' }, { path: 'plugins' },
] as Array<{ path: string; legacy?: string }>;
const MANAGED = new Set([...FILE_GROUPS.flat(), ...SINGLE_FILES, ...DIRECTORIES.flatMap((d) => [d.path, ...(d.legacy ? [d.legacy] : [])])]);
const BACKUP_DIR = '.yuri.sync-backup';
const AGENTS_BACKUP_DIR = '.yuri.sync-backup-agents';
const MAGPIE_BACKUP_DIR = '.yuri.sync-backup-magpie';
const AGENTS_MARKER = '__AGENTS_ROOT__';
const GENERATIONS = 5;
const MAX_BYTES = 512 * 1024 * 1024;
const MAX_FILES = 20_000;
const MAGPIE_SKIP_NAMES = new Set(['node_modules', 'logs', 'cache', '.venv-asc']);

export type ConfigSyncRuntimeRequest = (runtimePath: string, init?: RequestInit) => Promise<Response>;

/** Credential and Magpie transfer belong to the host; absent means unsupported, never silently skipped. */
export interface ConfigSyncTransfer {
  readonly inventory: () => Promise<unknown>;
  readonly import: (payload: Buffer) => Promise<unknown>;
  readonly download: () => Promise<Buffer>;
  readonly ensureGateway?: () => Promise<unknown>;
}

export interface ConfigSyncRemoteHostsAdapter {
  readonly prepareHost?: (hostId: string) => Promise<Record<string, unknown>>;
}

export interface ConfigSyncRunSummary {
  readonly files: number;
  readonly directories: number;
  readonly agentsRoot: boolean;
  readonly providerCredentials: boolean;
  readonly magpie: boolean;
}

export interface ConfigSyncRunRecord {
  readonly id: string;
  readonly instanceId: string;
  readonly direction: 'push' | 'pull';
  readonly status: 'success' | 'failure';
  readonly startedAt: number;
  readonly endedAt: number;
  readonly summary: ConfigSyncRunSummary;
  readonly error?: string;
}

export interface ConfigSyncDeps {
  readonly home: string;
  readonly dataDir?: string;
  readonly fetchImpl?: typeof fetch;
  readonly remoteHostsAdapter?: ConfigSyncRemoteHostsAdapter;
  readonly credentials?: ConfigSyncTransfer;
  readonly magpie?: ConfigSyncTransfer;
}

const exists = (target: string) => fs.stat(target).catch(() => null);

function tar(args: string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // A UTF-8 locale keeps listed names literal, so they can be matched against the filesystem.
    const env = { ...process.env, LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8', COPYFILE_DISABLE: '1' };
    const child = spawn('tar', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
    const chunks: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.stdin.on('error', () => {});
    child.on('close', (code) =>
      code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error((stderr || 'Local tar failed').trim())),
    );
    child.stdin.end(input);
  });
}

async function walk(directory: string): Promise<{ fileCount: number; bytes: number }> {
  let fileCount = 0;
  let bytes = 0;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.endsWith('.backup')) continue;
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = await walk(target);
      fileCount += nested.fileCount;
      bytes += nested.bytes;
    } else if (entry.isFile()) {
      fileCount += 1;
      bytes += (await fs.stat(target)).size;
    }
  }
  return { fileCount, bytes };
}

/** Registry specs and selectors only: paths, URLs and git or file specs do not resolve on another machine. */
const NPM_SPEC = /^-?(?:npm:)?(?:\*|(?:@[a-z0-9~*-][a-z0-9._~*-]*\/)?[a-z0-9~*-][a-z0-9._~*-]*(?:@[^/\\:]*)?)$/i;

const isNpmPlugin = (entry: unknown): boolean => {
  const spec = Array.isArray(entry) ? entry[0] : isRecord(entry) ? entry.package : entry;
  return typeof spec === 'string' && NPM_SPEC.test(spec);
};

/** Rewrites the config files under `directory` in place so that only NPM plugin specs remain. */
async function stripLocalPlugins(directory: string, names: string[]) {
  for (const name of names.filter((entry) => FILE_GROUPS.flat().includes(entry))) {
    const file = path.join(directory, name);
    if (!(await fs.lstat(file).catch(() => null))?.isFile()) continue;
    const original = await fs.readFile(file, 'utf8');
    let content = original;
    const errors: never[] = [];
    const read = () => parse(content, errors, { allowTrailingComma: true }) as unknown;
    for (const key of ['plugin', 'plugins']) {
      const config = read();
      if (!isRecord(config) || config[key] === undefined) continue;
      const list = Array.isArray(config[key]) ? (config[key] as unknown[]) : [];
      const kept = list.filter(isNpmPlugin);
      if (Array.isArray(config[key]) && kept.length === list.length) continue;
      content = applyEdits(content, modify(content, [key], kept, {}));
    }
    const result = read();
    // An unparseable file or a duplicated key cannot be proven clean, so it is never transferred.
    const clean = isRecord(result) && ['plugin', 'plugins'].every((key) =>
      result[key] === undefined || (Array.isArray(result[key]) && (result[key] as unknown[]).every(isNpmPlugin)));
    const keys = (parseTree(content)?.children ?? []).map((property) => property.children?.[0]?.value as unknown);
    if (errors.length || !clean || new Set(keys).size !== keys.length) {
      throw fail(422, 'sync_invalid_config', `${name} cannot be filtered for config sync`);
    }
    if (content !== original) await fs.writeFile(file, content);
  }
}

/** Packs a filtered copy: links are left out rather than followed, so nothing outside the roots is read. */
async function pack(root: string, entries: string[]): Promise<Buffer> {
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'yuri-config-sync-'));
  try {
    const packed: string[] = [];
    for (const entry of entries) {
      await fs.cp(path.join(root, entry), path.join(staging, entry), {
        recursive: true,
        filter: async (source) => {
          const name = path.basename(source);
          if (name === 'node_modules' || name === '.venv-asc' || name.endsWith('.backup')) return false;
          const stat = await fs.lstat(source);
          return stat.isFile() || stat.isDirectory();
        },
      });
      if (await fs.lstat(path.join(staging, entry)).catch(() => null)) packed.push(entry);
    }
    await stripLocalPlugins(staging, packed);
    return packed.length ? await tar(['-czf', '-', '-C', staging, ...packed]) : Buffer.alloc(0);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

/** Extraction writes through existing links, so none may sit on any entry's path below `destination`. */
async function assertNoSymlinks(destination: string, entries: string[][]) {
  const checked = new Set<string>();
  for (const parts of entries) {
    let current = destination;
    for (const part of parts) {
      current = path.join(current, part);
      if (checked.has(current)) continue;
      const stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
      });
      if (stat?.isSymbolicLink()) throw fail(400, 'sync_invalid_symlink', 'Sync destination contains a symbolic link');
      checked.add(current);
    }
  }
}

async function extractArchive(payload: Buffer, destination: string, allowed: (top: string) => boolean) {
  // Reject symlinks, hardlinks, and entries escaping the allowlisted roots before anything touches disk.
  const listing = (await tar(['-tvzf', '-'], payload)).toString('utf8').split('\n').filter(Boolean);
  if (listing.length > MAX_FILES) throw fail(413, 'sync_too_many_files', 'Config sync exceeds file count limit');
  for (const line of listing) {
    if (line.startsWith('l') || line.startsWith('h') || line.includes(' -> ') || line.includes(' link to ')) {
      throw fail(400, 'sync_invalid_symlink', 'Archive must not contain symlinks or hardlinks');
    }
  }
  const names = (await tar(['-tzf', '-'], payload)).toString('utf8').split('\n').filter(Boolean);
  if (names.length > MAX_FILES) throw fail(413, 'sync_too_many_files', 'Config sync exceeds file count limit');
  const entries: string[][] = [];
  for (const name of names) {
    const parts = name.replace(/^\.\//, '').split('/').filter((part) => part && part !== '.');
    if (!parts.length) continue;
    // A backslash is how tar escapes a name it cannot print, which would dodge the link check below.
    if (path.isAbsolute(name) || name.includes('\\') || parts.includes('..') || !allowed(parts[0]!)) {
      throw fail(400, 'sync_invalid_path', 'Archive contains a path outside the sync allowlist');
    }
    entries.push(parts);
  }
  await fs.mkdir(destination, { recursive: true });
  await assertNoSymlinks(destination, entries);
  await tar(['-xzf', '-', '--no-same-owner', '--no-same-permissions', '-C', destination], payload);
  return entries;
}

async function rotateBackupRun(root: string, id: string) {
  const run = path.join(root, id);
  await fs.rm(run, { recursive: true, force: true });
  await fs.mkdir(run, { recursive: true, mode: 0o700 });
  const entries = await Promise.all(
    (await fs.readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name !== id)
      .map(async (entry) => ({ name: entry.name, mtime: (await fs.stat(path.join(root, entry.name))).mtimeMs })),
  );
  for (const stale of entries.sort((a, b) => b.mtime - a.mtime).slice(GENERATIONS - 1)) {
    await fs.rm(path.join(root, stale.name), { recursive: true, force: true });
  }
  return run;
}

async function copyIfExists(from: string, to: string) {
  if (!(await exists(from))) return;
  await fs.mkdir(path.dirname(to), { recursive: true });
  await fs.cp(from, to, { recursive: true, force: true });
}

function resolveOpenCodeDataDir(home: string, env: NodeJS.ProcessEnv): string {
  const explicit = env.OPENCODE_DATA_DIR?.trim();
  if (explicit && path.isAbsolute(explicit)) return explicit;
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'opencode');
  return path.join(home, '.local', 'share', 'opencode');
}

function resolveMagpieConfigDir(home: string, env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'magpie');
  return path.join(home, '.config', 'magpie');
}

interface ExportedCredentialEntry {
  readonly integrationID: string;
  readonly label?: string;
  readonly value: Record<string, unknown>;
  readonly active?: boolean;
  readonly legacyAuthEntry?: Record<string, unknown>;
}

function authJsonEntryToCredentialValue(raw: Record<string, unknown>): Record<string, unknown> | null {
  const type = typeof raw.type === 'string' ? raw.type.trim() : '';
  if (type === 'api' || type === 'key') {
    const key = typeof raw.key === 'string' ? raw.key : '';
    if (!key) return null;
    return { type: 'key', key };
  }
  if (type === 'oauth') {
    const access = typeof raw.access === 'string' ? raw.access : typeof raw.accessToken === 'string' ? raw.accessToken : '';
    const refresh = typeof raw.refresh === 'string' ? raw.refresh : typeof raw.refreshToken === 'string' ? raw.refreshToken : '';
    if (!access && !refresh) return null;
    return {
      type: 'oauth',
      ...(access ? { access } : {}),
      ...(refresh ? { refresh } : {}),
      ...(typeof raw.expires === 'number' ? { expires: raw.expires } : {}),
      ...(typeof raw.accountId === 'string' ? { accountId: raw.accountId } : {}),
    };
  }
  if (type) return { ...raw };
  return null;
}

function credentialValueToAuthJsonEntry(value: Record<string, unknown>): Record<string, unknown> | null {
  const type = typeof value.type === 'string' ? value.type.trim() : '';
  if (type === 'key' || type === 'api') {
    const key = typeof value.key === 'string' ? value.key : '';
    if (!key) return null;
    return { type: 'api', key };
  }
  if (type === 'oauth') {
    const access = typeof value.access === 'string' ? value.access : typeof value.accessToken === 'string' ? value.accessToken : '';
    const refresh = typeof value.refresh === 'string' ? value.refresh : typeof value.refreshToken === 'string' ? value.refreshToken : '';
    if (!access && !refresh) return null;
    return {
      type: 'oauth',
      ...(access ? { access } : {}),
      ...(refresh ? { refresh } : {}),
      ...(typeof value.expires === 'number' ? { expires: value.expires } : {}),
      ...(typeof value.accountId === 'string' ? { accountId: value.accountId } : {}),
    };
  }
  return null;
}

async function readAuthJsonFile(filePath: string): Promise<Record<string, Record<string, unknown>>> {
  const raw = await fs.readFile(filePath, 'utf8').catch(() => null);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return {};
    const out: Record<string, Record<string, unknown>> = {};
    for (const [providerId, value] of Object.entries(parsed)) {
      if (providerId && isRecord(value)) out[providerId] = value;
    }
    return out;
  } catch {
    return {};
  }
}

async function writeAuthJsonAtomic(filePath: string, data: Record<string, Record<string, unknown>>) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    await fs.chmod(tempPath, 0o600).catch(() => {});
    await fs.rename(tempPath, filePath);
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
}

async function readOpenCodeDbCredentials(dbPath: string): Promise<ExportedCredentialEntry[]> {
  if (!(await exists(dbPath))?.isFile()) return [];
  let db: SqliteDb | null = null;
  try {
    db = await openSqliteDb(dbPath, { readonly: true, foreignKeys: false });
    const cols = db
      .prepare('PRAGMA table_info(credential)')
      .all<{ name?: string }>()
      .map((col) => String(col.name ?? ''));
    if (!cols.includes('integration_id')) return [];
    const hasValue = cols.includes('value');
    const hasLabel = cols.includes('label');
    const hasActive = cols.includes('active');
    const selectCols = ['integration_id', hasLabel ? 'label' : 'NULL AS label', hasValue ? 'value' : 'NULL AS value', hasActive ? 'active' : '1 AS active'];
    const rows = db
      .prepare(`SELECT ${selectCols.join(', ')} FROM credential`)
      .all<{ integration_id?: unknown; label?: unknown; value?: unknown; active?: unknown }>();
    const entries: ExportedCredentialEntry[] = [];
    for (const row of rows) {
      const integrationID = typeof row.integration_id === 'string' ? row.integration_id.trim() : '';
      if (!integrationID) continue;
      let parsedValue: Record<string, unknown> | null = null;
      if (typeof row.value === 'string' && row.value.trim()) {
        try {
          const parsed = JSON.parse(row.value) as unknown;
          if (isRecord(parsed) && typeof parsed.type === 'string') parsedValue = parsed;
        } catch {
          // ignore unparseable value
        }
      }
      if (!parsedValue) continue;
      entries.push({
        integrationID,
        ...(typeof row.label === 'string' && row.label.trim() ? { label: row.label.trim() } : {}),
        value: parsedValue,
        active: row.active === 1 || row.active === true,
      });
    }
    return entries;
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

export function createDefaultCredentialsTransfer(options: {
  readonly home: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly runtimeRequest?: ConfigSyncRuntimeRequest;
}): ConfigSyncTransfer {
  const env = options.env ?? process.env;
  const dataDir = resolveOpenCodeDataDir(options.home, env);
  const authPath = path.join(dataDir, 'auth.json');
  const dbPath = path.join(dataDir, 'opencode.db');

  async function collectExportable(): Promise<ExportedCredentialEntry[]> {
    const dbEntries = await readOpenCodeDbCredentials(dbPath);
    const seen = new Set(dbEntries.map((entry) => entry.integrationID));
    const authJson = await readAuthJsonFile(authPath);
    const out: ExportedCredentialEntry[] = [...dbEntries];
    for (const [providerId, raw] of Object.entries(authJson)) {
      if (seen.has(providerId)) continue;
      const value = authJsonEntryToCredentialValue(raw);
      if (!value) continue;
      out.push({
        integrationID: providerId,
        label: providerId,
        value,
        active: true,
        legacyAuthEntry: raw,
      });
    }
    return out;
  }

  return {
    async inventory() {
      const providers = new Set<string>();
      for (const entry of await collectExportable()) {
        providers.add(entry.integrationID);
      }
      if (options.runtimeRequest) {
        try {
          const res = await options.runtimeRequest('/api/credential');
          if (res.ok) {
            const parsed = (await res.json()) as unknown;
            const list = Array.isArray(parsed)
              ? parsed
              : isRecord(parsed) && Array.isArray(parsed.data)
                ? parsed.data
                : [];
            for (const row of list) {
              if (isRecord(row) && typeof row.integrationID === 'string' && row.integrationID.trim()) {
                providers.add(row.integrationID.trim());
              }
            }
          }
        } catch {
          // Runtime may be idle or unavailable; filesystem inventory still applies.
        }
      }
      if (providers.size === 0) return null;
      const sorted = [...providers].sort();
      return { count: sorted.length, providers: sorted };
    },

    async download() {
      const entries = await collectExportable();
      return Buffer.from(JSON.stringify({ version: 1, entries }), 'utf8');
    },

    async import(payload: Buffer) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload.toString('utf8'));
      } catch {
        throw fail(400, 'sync_invalid_credentials', 'Invalid credentials payload');
      }
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
        throw fail(400, 'sync_invalid_credentials', 'Unsupported credentials payload format');
      }
      const entries = parsed.entries.filter(
        (entry): entry is ExportedCredentialEntry =>
          isRecord(entry) &&
          typeof entry.integrationID === 'string' &&
          entry.integrationID.trim().length > 0 &&
          isRecord(entry.value) &&
          typeof entry.value.type === 'string',
      );
      if (entries.length === 0) {
        return { ok: true, imported: 0, skipped: 0 };
      }

      let importedViaRuntime = 0;
      let importedViaAuthJson = 0;
      const fallbackEntries: Array<[string, Record<string, unknown>]> = [];

      for (const entry of entries) {
        const integrationID = entry.integrationID.trim();
        let applied = false;
        if (options.runtimeRequest) {
          try {
            const res = await options.runtimeRequest('/api/credential', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                integrationID,
                label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : integrationID,
                value: entry.value,
                activate: entry.active !== false,
              }),
            });
            if (res.ok) {
              importedViaRuntime += 1;
              applied = true;
            }
          } catch {
            // Fall through to legacy auth.json merge below when possible.
          }
        }
        const legacy = isRecord(entry.legacyAuthEntry)
          ? entry.legacyAuthEntry
          : credentialValueToAuthJsonEntry(entry.value);
        if (!applied && legacy) {
          fallbackEntries.push([integrationID, legacy]);
        }
      }

      if (fallbackEntries.length > 0) {
        const existing = await readAuthJsonFile(authPath);
        const merged: Record<string, Record<string, unknown>> = { ...existing };
        for (const [providerId, legacy] of fallbackEntries) {
          merged[providerId] = legacy;
          importedViaAuthJson += 1;
        }
        await writeAuthJsonAtomic(authPath, merged);
      }

      const imported = importedViaRuntime + importedViaAuthJson;
      if (imported === 0) {
        throw fail(502, 'sync_credentials_import_failed', 'Unable to import provider credentials on destination');
      }
      return { ok: true, imported, skipped: entries.length - imported };
    },
  };
}

function shouldSkipMagpieEntry(name: string): boolean {
  return (
    MAGPIE_SKIP_NAMES.has(name) ||
    name.endsWith('.log') ||
    name.endsWith('.tmp') ||
    name.endsWith('.backup')
  );
}

async function walkMagpie(directory: string): Promise<{ fileCount: number; bytes: number }> {
  let fileCount = 0;
  let bytes = 0;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (shouldSkipMagpieEntry(entry.name)) continue;
    const target = path.join(directory, entry.name);
    const stat = await fs.lstat(target).catch(() => null);
    if (!stat || stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      const nested = await walkMagpie(target);
      fileCount += nested.fileCount;
      bytes += nested.bytes;
    } else if (stat.isFile()) {
      fileCount += 1;
      bytes += stat.size;
    }
  }
  return { fileCount, bytes };
}

export function createDefaultMagpieTransfer(options: {
  readonly home: string;
  readonly env?: NodeJS.ProcessEnv;
}): ConfigSyncTransfer {
  const env = options.env ?? process.env;
  const magpieDir = resolveMagpieConfigDir(options.home, env);

  return {
    async inventory() {
      const stat = await exists(magpieDir);
      if (!stat?.isDirectory()) return null;
      const walked = await walkMagpie(magpieDir);
      if (walked.fileCount === 0) return null;
      return { configured: true, fileCount: walked.fileCount, bytes: walked.bytes };
    },

    async download() {
      const stat = await exists(magpieDir);
      if (!stat?.isDirectory()) return Buffer.alloc(0);
      const walked = await walkMagpie(magpieDir);
      if (walked.fileCount > MAX_FILES) {
        throw fail(413, 'sync_too_many_files', 'Magpie config sync exceeds file count limit');
      }
      if (walked.fileCount === 0) return Buffer.alloc(0);
      const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'yuri-magpie-sync-'));
      try {
        const packed: string[] = [];
        for (const entry of await fs.readdir(magpieDir, { withFileTypes: true })) {
          if (shouldSkipMagpieEntry(entry.name)) continue;
          const src = path.join(magpieDir, entry.name);
          const lstat = await fs.lstat(src).catch(() => null);
          if (!lstat || lstat.isSymbolicLink()) continue;
          await fs.cp(src, path.join(staging, entry.name), {
            recursive: true,
            filter: async (source) => {
              const name = path.basename(source);
              if (shouldSkipMagpieEntry(name)) return false;
              const s = await fs.lstat(source);
              return s.isFile() || s.isDirectory();
            },
          });
          if (await fs.lstat(path.join(staging, entry.name)).catch(() => null)) {
            packed.push(entry.name);
          }
        }
        return packed.length ? await tar(['-czf', '-', '-C', staging, ...packed]) : Buffer.alloc(0);
      } finally {
        await fs.rm(staging, { recursive: true, force: true });
      }
    },

    async import(payload: Buffer) {
      if (payload.length === 0) return { ok: true, files: 0 };
      const parent = path.dirname(magpieDir);
      await fs.mkdir(parent, { recursive: true });
      if ((await exists(magpieDir))?.isDirectory()) {
        const backupId = `magpie-${Date.now()}`;
        const runDir = await rotateBackupRun(path.join(parent, MAGPIE_BACKUP_DIR), backupId);
        await copyIfExists(magpieDir, path.join(runDir, 'magpie'));
      }
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });
      const entries = await extractArchive(payload, magpieDir, (top) => !shouldSkipMagpieEntry(top));
      await fs.chmod(magpieDir, 0o700).catch(() => {});
      return { ok: true, files: entries.length };
    },
  };
}

const runId = (value: unknown) => {
  const id = text(value);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) throw fail(400, 'sync_invalid_run_id', 'syncRunId is required');
  return id;
};

const planPaths = (list: unknown): string[] =>
  (Array.isArray(list) ? list : []).map((entry) => (typeof entry === 'string' ? entry : text((entry as Body)?.path)));

/** Plans may only name allowlisted top-level entries, so a peer cannot delete or back up arbitrary paths. */
function validatePlan(plan: Body) {
  const files = [...planPaths(plan.files), ...planPaths(plan.directories)];
  const deletes = planPaths(plan.deletes);
  for (const rel of [...files, ...deletes]) {
    if (!MANAGED.has(rel)) throw fail(400, 'sync_invalid_path', 'Plan contains a path outside the sync allowlist');
  }
  return { files, deletes };
}

export function createConfigSyncReceiver(deps: ConfigSyncDeps) {
  const configDir = path.join(deps.home, '.config', 'opencode');
  let inflight: { id: string; prepared: boolean; kinds: Set<string>; plan: Body } | null = null;

  const requireInflight = (id: string) => {
    if (!inflight || inflight.id !== id) throw fail(409, 'sync_not_prepared', 'No matching in-flight config sync');
    return inflight;
  };

  const requireTransfer = (kind: 'credentials' | 'magpie') => {
    const transfer = deps[kind];
    if (!transfer) throw fail(501, 'sync_transfer_unavailable', `${kind} transfer is not available on this host`);
    return transfer;
  };

  async function inventory() {
    const files: Array<{ path: string; bytes: number }> = [];
    const directories: Array<{ path: string; fileCount: number; bytes: number }> = [];
    for (const candidates of [...FILE_GROUPS, ...SINGLE_FILES.map((name) => [name])]) {
      for (const name of candidates) {
        const stat = await exists(path.join(configDir, name));
        if (!stat?.isFile()) continue;
        files.push({ path: name, bytes: stat.size });
        break;
      }
    }
    for (const { path: name } of DIRECTORIES) {
      if ((await exists(path.join(configDir, name)))?.isDirectory()) {
        directories.push({ path: name, ...(await walk(path.join(configDir, name))) });
      }
    }
    const agents = path.join(deps.home, '.agents');
    const agentsRoot = (await exists(agents))?.isDirectory() ? await walk(agents) : null;
    return { files, directories, agentsRoot };
  }

  async function probe(plan: Body) {
    const snapshot = await inventory();
    const present = new Set([...snapshot.files, ...snapshot.directories].map((entry) => entry.path));
    const wantsCredentials = (plan.selections as Body | undefined)?.providerCredentials === true || Boolean(plan.providerCredentials);
    const providerCredentials = wantsCredentials && deps.credentials ? await deps.credentials.inventory() : null;
    const { files, deletes } = validatePlan(plan);
    return {
      inventory: { ...snapshot, providerCredentials, magpie: deps.magpie ? await deps.magpie.inventory() : null },
      remoteExisting: [...new Set([...files, ...deletes].filter((rel) => present.has(rel)))],
      remoteAgentsRootExists: Boolean(snapshot.agentsRoot),
      remoteProviderCredentialsExists: Boolean(providerCredentials),
      markers: { agentsRoot: AGENTS_MARKER },
    };
  }

  async function prepare(plan: Body, id: string) {
    if (inflight) throw fail(409, 'sync_in_progress', `Config sync already in progress (${inflight.id})`, { syncRunId: inflight.id });
    const { files, deletes } = validatePlan(plan);
    inflight = { id, prepared: false, kinds: new Set(), plan };
    try {
      await fs.mkdir(configDir, { recursive: true });
      const run = await rotateBackupRun(path.join(configDir, BACKUP_DIR), id);
      for (const rel of [...files, ...deletes]) await copyIfExists(path.join(configDir, rel), path.join(run, rel));
      for (const rel of deletes) await fs.rm(path.join(configDir, rel), { recursive: true, force: true });
      if (plan.agentsRoot) {
        const agentsRun = await rotateBackupRun(path.join(deps.home, AGENTS_BACKUP_DIR), id);
        await copyIfExists(path.join(deps.home, '.agents'), path.join(agentsRun, 'agents'));
        await fs.rm(path.join(deps.home, '.agents'), { recursive: true, force: true });
      }
      inflight.prepared = true;
      return { ok: true, syncRunId: id, ready: true };
    } catch (error) {
      inflight = null;
      throw error;
    }
  }

  async function readPayload(request: Request) {
    if (Number(request.headers.get('content-length') ?? 0) > MAX_BYTES * 2) {
      throw fail(413, 'sync_payload_too_large', 'Config sync payload exceeds size limit');
    }
    const contentType = (request.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
    if (contentType === 'application/json') {
      const parsed = (await request.json().catch(() => null)) as unknown;
      if (!isRecord(parsed) || parsed.encoding !== 'base64' || typeof parsed.data !== 'string') {
        throw fail(400, 'sync_invalid_payload', 'Expected base64-encoded sync payload');
      }
      const payload = Buffer.from(parsed.data, 'base64');
      if (payload.length > MAX_BYTES) throw fail(413, 'sync_payload_too_large', 'Config sync payload exceeds size limit');
      return payload;
    }
    const payload = Buffer.from(await request.arrayBuffer());
    if (payload.length > MAX_BYTES) throw fail(413, 'sync_payload_too_large', 'Config sync payload exceeds size limit');
    return payload;
  }

  async function applyPayload(id: string, kind: string, payload: Buffer) {
    const flight = requireInflight(id);
    if (!flight.prepared) throw fail(409, 'sync_not_prepared', 'Config sync prepare must complete before put');
    if (!['config', 'agents', 'credentials', 'magpie'].includes(kind)) throw fail(400, 'sync_invalid_kind', `Unsupported put kind: ${kind}`);
    if (kind === 'config') {
      const entries = await extractArchive(payload, configDir, (top) => MANAGED.has(top));
      const received = entries.filter((parts) => parts.length === 1).map((parts) => parts[0]!);
      await stripLocalPlugins(configDir, received).catch(async (error) => {
        for (const name of received.filter((entry) => FILE_GROUPS.flat().includes(entry))) {
          await fs.rm(path.join(configDir, name), { force: true });
        }
        throw error;
      });
    }
    else if (kind === 'agents') await extractArchive(payload, deps.home, (top) => top === '.agents');
    else {
      const selected = kind === 'credentials' ? flight.plan.providerCredentials : flight.plan.magpie;
      if (!selected) throw fail(400, 'sync_invalid_kind', `${kind} was not selected`);
      await requireTransfer(kind as 'credentials' | 'magpie').import(payload);
    }
    flight.kinds.add(kind);
    return { ok: true, kind, bytes: payload.length };
  }

  async function put(id: string, kind: string, request: Request) {
    requireInflight(id);
    const payload = await readPayload(request);
    return applyPayload(id, kind, payload);
  }

  async function download(kind: string, selectedEntries?: readonly string[]): Promise<Buffer> {
    if (kind === 'config') {
      const snapshot = await inventory();
      const allEntries = [...snapshot.files, ...snapshot.directories].map((entry) => entry.path);
      let entries = allEntries;
      if (selectedEntries && selectedEntries.length > 0) {
        const requested = [...new Set(selectedEntries.map((entry) => entry.trim()).filter(Boolean))];
        for (const rel of requested) {
          if (!MANAGED.has(rel)) throw fail(400, 'sync_invalid_path', 'Download contains a path outside the sync allowlist');
        }
        const available = new Set(allEntries);
        entries = requested.filter((rel) => available.has(rel));
      }
      const entrySet = new Set(entries);
      const selectedFileCount =
        snapshot.files.filter((f) => entrySet.has(f.path)).length +
        snapshot.directories.filter((d) => entrySet.has(d.path)).reduce((sum, d) => sum + d.fileCount, 0);
      if (selectedFileCount > MAX_FILES) {
        throw fail(413, 'sync_too_many_files', 'Config sync exceeds file count limit');
      }
      return entries.length ? pack(configDir, entries) : Buffer.alloc(0);
    }
    if (kind === 'agents') {
      return (await exists(path.join(deps.home, '.agents')))
        ? pack(deps.home, ['.agents'])
        : Buffer.alloc(0);
    }
    if (kind === 'credentials' || kind === 'magpie') return requireTransfer(kind).download();
    throw fail(400, 'sync_invalid_kind', `Unsupported download kind: ${kind}`);
  }

  async function finalize(id: string) {
    const flight = requireInflight(id);
    if (flight.plan.providerCredentials && !flight.kinds.has('credentials')) {
      throw fail(500, 'sync_transfer_incomplete', 'Provider credentials transfer incomplete');
    }
    if (flight.plan.magpie && !flight.kinds.has('magpie')) throw fail(500, 'sync_transfer_incomplete', 'Magpie transfer incomplete');
    if (!(await exists(path.join(configDir, BACKUP_DIR, id)))?.isDirectory()) {
      throw fail(500, 'sync_backup_missing', 'Local sync finalize missing backup generation');
    }
    inflight = null;
    return { ok: true, syncRunId: id, kinds: [...flight.kinds], endedAt: new Date().toISOString() };
  }

  const abort = (id?: string) => {
    if (!id || inflight?.id === id) inflight = null;
    return { ok: true };
  };

  const planOf = async (ctx: RouteContext) => {
    const input = await body(ctx);
    return { input, plan: isRecord(input.plan) ? input.plan : null };
  };

  const parseDownloadEntries = (query: URLSearchParams): string[] | undefined => {
    const repeated = query.getAll('entry').map((entry) => entry.trim()).filter(Boolean);
    const csv = (query.get('entries') ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    const combined = [...repeated, ...csv];
    return combined.length > 0 ? combined : undefined;
  };

  const MAX_RUNS_PER_INSTANCE = 20;
  const runsFilePath = deps.dataDir ? path.join(deps.dataDir, 'config-sync-runs.json') : null;
  const fetchImpl = deps.fetchImpl ?? fetch;

  async function readAllRuns(): Promise<Record<string, ConfigSyncRunRecord[]>> {
    if (!runsFilePath) return {};
    const raw = await fs.readFile(runsFilePath, 'utf8').catch(() => null);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isRecord(parsed) || !isRecord(parsed.byInstance)) return {};
      const out: Record<string, ConfigSyncRunRecord[]> = {};
      for (const [key, list] of Object.entries(parsed.byInstance)) {
        if (!Array.isArray(list)) continue;
        out[key] = list.filter((item): item is ConfigSyncRunRecord => isRecord(item) && typeof item.id === 'string');
      }
      return out;
    } catch {
      return {};
    }
  }

  async function listRuns(instanceId: string): Promise<ConfigSyncRunRecord[]> {
    const key = instanceId.trim();
    if (!key) return [];
    const all = await readAllRuns();
    return all[key] ?? [];
  }

  async function recordRun(record: ConfigSyncRunRecord): Promise<ConfigSyncRunRecord[]> {
    if (!runsFilePath) return [record];
    const all = await readAllRuns();
    const list = [record, ...(all[record.instanceId] ?? [])].slice(0, MAX_RUNS_PER_INSTANCE);
    all[record.instanceId] = list;
    await fs.mkdir(path.dirname(runsFilePath), { recursive: true });
    const tmp = `${runsFilePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fs.writeFile(tmp, `${JSON.stringify({ version: 1, byInstance: all }, null, 2)}\n`, { mode: 0o600 });
      await fs.chmod(tmp, 0o600).catch(() => {});
      await fs.rename(tmp, runsFilePath);
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
    return list;
  }

  const normalizeDirection = (value: unknown): 'push' | 'pull' => {
    const raw = text(value).toLowerCase();
    if (!raw || raw === 'push') return 'push';
    if (raw === 'pull') return 'pull';
    throw fail(400, 'sync_invalid_direction', 'direction must be push or pull');
  };

  const computeGroupDeletes = (selectedFiles: readonly string[], destinationExisting: readonly string[]): string[] => {
    const primaryGroup = FILE_GROUPS[0] ?? [];
    const selectedPrimary = new Set(selectedFiles.filter((name) => primaryGroup.includes(name)));
    if (selectedPrimary.size === 0) return [];
    const existingSet = new Set(destinationExisting);
    return primaryGroup.filter((candidate) => !selectedPrimary.has(candidate) && existingSet.has(candidate));
  };

  async function resolveRemotePeer(rawHostId: string): Promise<{ baseUrl: string; token?: string; resolvedId: string }> {
    const prepareHost = deps.remoteHostsAdapter?.prepareHost;
    if (!prepareHost) {
      throw fail(501, 'remote_sync_unavailable', 'Remote host adapter is not available on this host');
    }
    const trimmed = rawHostId.trim();
    if (!trimmed) throw fail(400, 'sync_invalid_target', 'hostId is required');
    const candidates = trimmed.startsWith('ssh:') ? [trimmed.slice(4), trimmed] : [trimmed];
    let lastError: unknown = null;
    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        const prepared = await prepareHost(candidate);
        const baseUrl = typeof prepared?.baseUrl === 'string' ? prepared.baseUrl.trim() : '';
        if (baseUrl) {
          const token = typeof prepared.token === 'string' && prepared.token.trim() ? prepared.token.trim() : undefined;
          return { baseUrl: baseUrl.replace(/\/+$/, ''), token, resolvedId: candidate };
        }
      } catch (err) {
        lastError = err;
      }
    }
    const status = typeof (lastError as { status?: unknown })?.status === 'number' ? (lastError as { status: number }).status : 404;
    const code = typeof (lastError as { code?: unknown })?.code === 'string' ? (lastError as { code: string }).code : 'host_unavailable';
    throw fail(status, code, code);
  }

  async function peerRequest(
    peer: { baseUrl: string; token?: string },
    endpointPath: string,
    init: { method: string; headers?: Record<string, string>; body?: BodyInit | null; timeoutMs: number },
  ): Promise<Response> {
    const headers: Record<string, string> = {
      ...(init.headers ?? {}),
      ...(peer.token ? { Authorization: `Bearer ${peer.token}` } : {}),
    };
    const response = await fetchImpl(`${peer.baseUrl}${endpointPath}`, {
      method: init.method,
      headers,
      body: init.body ?? undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(init.timeoutMs),
    });
    if (!response.ok) {
      let code = `http_${response.status}`;
      let message = code;
      try {
        const parsed = (await response.json()) as unknown;
        if (isRecord(parsed)) {
          if (typeof parsed.code === 'string' && parsed.code.trim()) code = parsed.code.trim();
          if (typeof parsed.error === 'string' && parsed.error.trim()) message = parsed.error.trim();
          else if (typeof parsed.message === 'string' && parsed.message.trim()) message = parsed.message.trim();
        }
      } catch {
        // Non-JSON upstream error
      }
      throw fail(response.status === 404 ? 404 : response.status >= 400 && response.status < 500 ? response.status : 502, code, message);
    }
    return response;
  }

  async function peerJson<T = Body>(
    peer: { baseUrl: string; token?: string },
    endpointPath: string,
    payload: unknown,
    timeoutMs = 30_000,
  ): Promise<T> {
    const res = await peerRequest(peer, endpointPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs,
    });
    return (await res.json()) as T;
  }

  async function inspectRemote(hostId: string, direction: 'push' | 'pull', instanceId?: string) {
    const peer = await resolveRemotePeer(hostId);
    const runKey = (instanceId?.trim() || hostId.trim());
    const probeReq = { plan: { providerCredentials: true, magpie: true } };

    const sourceProbe =
      direction === 'push'
        ? await probe(probeReq.plan)
        : await peerJson<Awaited<ReturnType<typeof probe>>>(peer, '/api/yuri/config-sync/probe', probeReq);

    const sourceInventory: Body = isRecord(sourceProbe?.inventory) ? (sourceProbe.inventory as Body) : {};
    const srcFiles: string[] = Array.isArray(sourceInventory.files)
      ? sourceInventory.files.map((item) => text((item as Body)?.path)).filter(Boolean)
      : [];
    const srcDirs: string[] = Array.isArray(sourceInventory.directories)
      ? sourceInventory.directories.map((item) => text((item as Body)?.path)).filter(Boolean)
      : [];
    const primaryGroup = FILE_GROUPS[0] ?? [];
    const hasPrimary = srcFiles.some((name) => primaryGroup.includes(name));
    const probeDeletes = hasPrimary ? primaryGroup.filter((candidate) => !srcFiles.includes(candidate)) : [];
    const destPlan: Body = {
      files: srcFiles,
      directories: srcDirs,
      deletes: probeDeletes,
      providerCredentials: true,
      magpie: true,
    };

    const destProbe =
      direction === 'push'
        ? await peerJson<Awaited<ReturnType<typeof probe>>>(peer, '/api/yuri/config-sync/probe', { plan: destPlan })
        : await probe(destPlan);

    const destExisting = Array.isArray(destProbe?.remoteExisting)
      ? destProbe.remoteExisting.filter((item): item is string => typeof item === 'string')
      : [];

    return {
      connectionId: runKey,
      direction,
      sourceInventory,
      destinationExisting: destExisting,
      destinationAgentsRootExists: Boolean(destProbe?.remoteAgentsRootExists),
      destinationProviderCredentialsExists: Boolean(destProbe?.remoteProviderCredentialsExists),
      destinationMagpieExists: Boolean(isRecord(destProbe?.inventory) && destProbe.inventory.magpie),
      runs: await listRuns(runKey),
    };
  }

  async function applyRemote(
    hostId: string,
    direction: 'push' | 'pull',
    rawSelections: Body,
    instanceId?: string,
  ) {
    const files = Array.isArray(rawSelections.files)
      ? [...new Set(rawSelections.files.map((item) => text(item)).filter(Boolean))]
      : [];
    const directories = Array.isArray(rawSelections.directories)
      ? [...new Set(rawSelections.directories.map((item) => text(item)).filter(Boolean))]
      : [];
    const agentsRoot = rawSelections.agentsRoot === true;
    const providerCredentials = rawSelections.providerCredentials === true;
    const magpie = rawSelections.magpie === true;

    for (const rel of [...files, ...directories]) {
      if (!MANAGED.has(rel)) throw fail(400, 'sync_invalid_path', 'Selections contain a path outside the sync allowlist');
    }
    if (!files.length && !directories.length && !agentsRoot && !providerCredentials && !magpie) {
      throw fail(400, 'sync_empty_selection', 'Select at least one item to sync');
    }

    const peer = await resolveRemotePeer(hostId);
    const runKey = (instanceId?.trim() || hostId.trim());
    const startedAt = Date.now();
    const syncRunId = `sync-${startedAt}-${Math.random().toString(16).slice(2, 10)}`;
    const summary: ConfigSyncRunSummary = {
      files: files.length,
      directories: directories.length,
      agentsRoot,
      providerCredentials,
      magpie,
    };

    const primaryGroup = FILE_GROUPS[0] ?? [];
    const probeDeletes = files.some((name) => primaryGroup.includes(name))
      ? primaryGroup.filter((candidate) => !files.includes(candidate))
      : [];

    let preparedDest = false;
    try {
      const destProbePlan: Body = { files, directories, deletes: probeDeletes };
      const destProbe =
        direction === 'push'
          ? await peerJson<Awaited<ReturnType<typeof probe>>>(peer, '/api/yuri/config-sync/probe', { plan: destProbePlan })
          : await probe(destProbePlan);
      const destExisting = Array.isArray(destProbe?.remoteExisting)
        ? destProbe.remoteExisting.filter((item): item is string => typeof item === 'string')
        : [];
      const deletes = computeGroupDeletes(files, destExisting);
      const plan: Body = { files, directories, deletes, agentsRoot, providerCredentials, magpie };

      if (direction === 'push') {
        await peerJson(peer, '/api/yuri/config-sync/prepare', { syncRunId, plan });
      } else {
        await prepare(plan, syncRunId);
      }
      preparedDest = true;

      const runQuery = encodeURIComponent(syncRunId);
      const transferKind = async (kind: 'config' | 'agents' | 'credentials' | 'magpie', entries?: string[]) => {
        const contentType = kind === 'credentials' || kind === 'magpie' ? 'application/octet-stream' : 'application/gzip';
        let payload: Buffer;
        if (direction === 'push') {
          payload = await download(kind, entries);
        } else {
          const query = entries && entries.length > 0 ? `?entries=${encodeURIComponent(entries.join(','))}` : '';
          const dlRes = await peerRequest(peer, `/api/yuri/config-sync/download/${kind}${query}`, {
            method: 'GET',
            headers: { Accept: contentType },
            timeoutMs: 120_000,
          });
          payload = Buffer.from(await dlRes.arrayBuffer());
        }
        if ((kind === 'config' || kind === 'agents') && payload.length === 0) return;
        if (direction === 'push') {
          await peerRequest(peer, `/api/yuri/config-sync/put/${kind}?syncRunId=${runQuery}`, {
            method: 'PUT',
            headers: { 'Content-Type': contentType },
            body: new Uint8Array(payload),
            timeoutMs: 120_000,
          });
        } else {
          await applyPayload(syncRunId, kind, payload);
        }
      };

      if (files.length > 0 || directories.length > 0) {
        await transferKind('config', [...files, ...directories]);
      }
      if (agentsRoot) await transferKind('agents');
      if (providerCredentials) await transferKind('credentials');
      if (magpie) await transferKind('magpie');

      if (direction === 'push') {
        await peerJson(peer, '/api/yuri/config-sync/finalize', { syncRunId });
      } else {
        await finalize(syncRunId);
      }

      const run: ConfigSyncRunRecord = {
        id: syncRunId,
        instanceId: runKey,
        direction,
        status: 'success',
        startedAt,
        endedAt: Date.now(),
        summary,
      };
      const runs = await recordRun(run);
      return { ok: true, syncRunId, run, runs };
    } catch (error) {
      if (preparedDest) {
        if (direction === 'push') {
          await peerJson(peer, '/api/yuri/config-sync/abort', { syncRunId }, 10_000).catch(() => {});
        } else {
          abort(syncRunId);
        }
      }
      const errCode =
        typeof (error as { code?: unknown })?.code === 'string' && (error as { code: string }).code
          ? (error as { code: string }).code
          : error instanceof Error
            ? error.message
            : 'sync_failed';
      await recordRun({
        id: syncRunId,
        instanceId: runKey,
        direction,
        status: 'failure',
        startedAt,
        endedAt: Date.now(),
        summary,
        error: errCode,
      }).catch(() => {});
      throw error;
    }
  }

  const assertNotUrlToken = (ctx: RouteContext) => {
    if (ctx.auth?.method === 'url-token') {
      throw fail(403, 'forbidden', 'URL token cannot perform config sync');
    }
  };

  function register(router: GatewayRouter) {
    const base = '/api/yuri/config-sync';
    router.post(`${base}/probe`, route(async (ctx) => {
      assertNotUrlToken(ctx);
      return json(await probe((await planOf(ctx)).plan ?? {}));
    }));
    router.post(`${base}/prepare`, route(async (ctx) => {
      assertNotUrlToken(ctx);
      const { input, plan } = await planOf(ctx);
      if (!plan) throw fail(400, 'validation_error', 'plan and syncRunId are required');
      return json(await prepare(plan, runId(input.syncRunId)));
    }));
    router.put(`${base}/put/:kind`, route(async (ctx) => {
      assertNotUrlToken(ctx);
      return json(await put(runId(ctx.query.get('syncRunId')), ctx.params.kind!, ctx.request));
    }));
    router.get(`${base}/magpie/inventory`, route(async (ctx) => {
      assertNotUrlToken(ctx);
      return json({ magpie: await requireTransfer('magpie').inventory() });
    }));
    router.put(`${base}/magpie`, route(async (ctx) => {
      assertNotUrlToken(ctx);
      return json(await requireTransfer('magpie').import(await readPayload(ctx.request)));
    }));
    router.post(`${base}/magpie/gateway`, route(async (ctx) => {
      assertNotUrlToken(ctx);
      const ensure = requireTransfer('magpie').ensureGateway;
      if (!ensure) throw fail(503, 'magpie_gateway_failed', 'Magpie gateway could not be prepared');
      return json(await ensure());
    }));
    router.get(`${base}/credentials/inventory`, route(async (ctx) => {
      assertNotUrlToken(ctx);
      return json({ providerCredentials: await requireTransfer('credentials').inventory() });
    }));
    router.put(`${base}/credentials`, route(async (ctx) => {
      assertNotUrlToken(ctx);
      return json(await requireTransfer('credentials').import(await readPayload(ctx.request)));
    }));
    router.get(`${base}/download/:kind`, route(async (ctx) => {
      assertNotUrlToken(ctx);
      const kind = ctx.params.kind!;
      const selectedEntries = kind === 'config' ? parseDownloadEntries(ctx.query) : undefined;
      return new Response(new Uint8Array(await download(kind, selectedEntries)), {
        headers: {
          'Content-Type': kind === 'credentials' || kind === 'magpie' ? 'application/octet-stream' : 'application/gzip',
          'Cache-Control': 'no-store',
        },
      });
    }));
    router.post(`${base}/finalize`, route(async (ctx) => {
      assertNotUrlToken(ctx);
      return json(await finalize(runId((await body(ctx)).syncRunId)));
    }));
    router.post(`${base}/abort`, route(async (ctx) => {
      assertNotUrlToken(ctx);
      return json(abort(text((await body(ctx)).syncRunId) || undefined));
    }));
    router.get(`${base}/runs`, route(async (ctx) => {
      assertNotUrlToken(ctx);
      const instanceId = text(ctx.query.get('instanceId'));
      return json({ runs: await listRuns(instanceId) });
    }));
    router.post(`${base}/runs`, route(async (ctx) => {
      assertNotUrlToken(ctx);
      const input = await body(ctx, 16 * 1024);
      const instanceId = text(input.instanceId);
      if (!instanceId) throw fail(400, 'validation_error', 'instanceId is required');
      const direction = normalizeDirection(input.direction);
      const status = input.status === 'failure' ? 'failure' : 'success';
      const rawSummary = isRecord(input.summary) ? input.summary : {};
      const record: ConfigSyncRunRecord = {
        id: text(input.id) || `sync-${Date.now()}`,
        instanceId,
        direction,
        status,
        startedAt: typeof input.startedAt === 'number' && Number.isFinite(input.startedAt) ? input.startedAt : Date.now(),
        endedAt: typeof input.endedAt === 'number' && Number.isFinite(input.endedAt) ? input.endedAt : Date.now(),
        summary: {
          files: typeof rawSummary.files === 'number' && Number.isFinite(rawSummary.files) ? Math.max(0, Math.floor(rawSummary.files)) : 0,
          directories: typeof rawSummary.directories === 'number' && Number.isFinite(rawSummary.directories) ? Math.max(0, Math.floor(rawSummary.directories)) : 0,
          agentsRoot: rawSummary.agentsRoot === true,
          providerCredentials: rawSummary.providerCredentials === true,
          magpie: rawSummary.magpie === true,
        },
        ...(typeof input.error === 'string' && input.error.trim() ? { error: input.error.trim().slice(0, 200) } : {}),
      };
      return json({ runs: await recordRun(record) });
    }));
    router.post(`${base}/remote/:hostId/inspect`, route(async (ctx) => {
      assertNotUrlToken(ctx);
      const input = await body(ctx, 16 * 1024);
      const direction = normalizeDirection(input.direction);
      const instanceId = text(input.instanceId) || undefined;
      return json(await inspectRemote(ctx.params.hostId!, direction, instanceId));
    }));
    router.post(`${base}/remote/:hostId/apply`, route(async (ctx) => {
      assertNotUrlToken(ctx);
      const input = await body(ctx, 64 * 1024);
      const direction = normalizeDirection(input.direction);
      const selections = isRecord(input.selections) ? input.selections : {};
      const instanceId = text(input.instanceId) || undefined;
      return json(await applyRemote(ctx.params.hostId!, direction, selections, instanceId));
    }));
  }

  return { register, probe, prepare, put, download, finalize, abort, inspectRemote, applyRemote, listRuns };
}
