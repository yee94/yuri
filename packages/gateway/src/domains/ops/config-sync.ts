import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyEdits, modify, parse, parseTree } from 'jsonc-parser';
import type { GatewayRouter, RouteContext } from '../../core/router.ts';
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
const AGENTS_MARKER = '__AGENTS_ROOT__';
const GENERATIONS = 5;
const MAX_BYTES = 512 * 1024 * 1024;
const MAX_FILES = 20_000;

/** Credential and Magpie transfer belong to the host; absent means unsupported, never silently skipped. */
export interface ConfigSyncTransfer {
  readonly inventory: () => Promise<unknown>;
  readonly import: (payload: Buffer) => Promise<unknown>;
  readonly download: () => Promise<Buffer>;
  readonly ensureGateway?: () => Promise<unknown>;
}

export interface ConfigSyncDeps {
  readonly home: string;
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

  async function backupRun(root: string, id: string) {
    const run = path.join(root, id);
    await fs.rm(run, { recursive: true, force: true });
    await fs.mkdir(run, { recursive: true });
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

  async function prepare(plan: Body, id: string) {
    if (inflight) throw fail(409, 'sync_in_progress', `Config sync already in progress (${inflight.id})`, { syncRunId: inflight.id });
    const { files, deletes } = validatePlan(plan);
    inflight = { id, prepared: false, kinds: new Set(), plan };
    try {
      await fs.mkdir(configDir, { recursive: true });
      const run = await backupRun(path.join(configDir, BACKUP_DIR), id);
      for (const rel of [...files, ...deletes]) await copyIfExists(path.join(configDir, rel), path.join(run, rel));
      for (const rel of deletes) await fs.rm(path.join(configDir, rel), { recursive: true, force: true });
      if (plan.agentsRoot) {
        const agentsRun = await backupRun(path.join(deps.home, AGENTS_BACKUP_DIR), id);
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

  async function extract(payload: Buffer, destination: string, allowed: (top: string) => boolean) {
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

  async function readPayload(request: Request) {
    if (Number(request.headers.get('content-length') ?? 0) > MAX_BYTES) {
      throw fail(413, 'sync_payload_too_large', 'Config sync payload exceeds size limit');
    }
    const payload = Buffer.from(await request.arrayBuffer());
    if (payload.length > MAX_BYTES) throw fail(413, 'sync_payload_too_large', 'Config sync payload exceeds size limit');
    return payload;
  }

  async function put(id: string, kind: string, request: Request) {
    const flight = requireInflight(id);
    if (!flight.prepared) throw fail(409, 'sync_not_prepared', 'Config sync prepare must complete before put');
    if (!['config', 'agents', 'credentials', 'magpie'].includes(kind)) throw fail(400, 'sync_invalid_kind', `Unsupported put kind: ${kind}`);
    const payload = await readPayload(request);
    if (kind === 'config') {
      const entries = await extract(payload, configDir, (top) => MANAGED.has(top));
      const received = entries.filter((parts) => parts.length === 1).map((parts) => parts[0]!);
      await stripLocalPlugins(configDir, received).catch(async (error) => {
        for (const name of received.filter((entry) => FILE_GROUPS.flat().includes(entry))) {
          await fs.rm(path.join(configDir, name), { force: true });
        }
        throw error;
      });
    }
    else if (kind === 'agents') await extract(payload, deps.home, (top) => top === '.agents');
    else {
      const selected = kind === 'credentials' ? flight.plan.providerCredentials : flight.plan.magpie;
      if (!selected) throw fail(400, 'sync_invalid_kind', `${kind} was not selected`);
      await requireTransfer(kind as 'credentials' | 'magpie').import(payload);
    }
    flight.kinds.add(kind);
    return { ok: true, kind, bytes: payload.length };
  }

  async function download(kind: string): Promise<Buffer> {
    if (kind === 'config') {
      const snapshot = await inventory();
      const entries = [...snapshot.files, ...snapshot.directories].map((entry) => entry.path);
      if (snapshot.directories.reduce((sum, d) => sum + d.fileCount, snapshot.files.length) > MAX_FILES) {
        throw fail(413, 'sync_too_many_files', 'Config sync exceeds file count limit');
      }
      return pack(configDir, entries);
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

  function register(router: GatewayRouter) {
    const base = '/api/yuri/config-sync';
    router.post(`${base}/probe`, route(async (ctx) => json(await probe((await planOf(ctx)).plan ?? {}))));
    router.post(`${base}/prepare`, route(async (ctx) => {
      const { input, plan } = await planOf(ctx);
      if (!plan) throw fail(400, 'validation_error', 'plan and syncRunId are required');
      return json(await prepare(plan, runId(input.syncRunId)));
    }));
    router.put(`${base}/put/:kind`, route(async (ctx) => json(await put(runId(ctx.query.get('syncRunId')), ctx.params.kind!, ctx.request))));
    router.get(`${base}/magpie/inventory`, route(async () => json({ magpie: await requireTransfer('magpie').inventory() })));
    router.put(`${base}/magpie`, route(async (ctx) => json(await requireTransfer('magpie').import(await readPayload(ctx.request)))));
    router.post(`${base}/magpie/gateway`, route(async () => {
      const ensure = requireTransfer('magpie').ensureGateway;
      if (!ensure) throw fail(503, 'magpie_gateway_failed', 'Magpie gateway could not be prepared');
      return json(await ensure());
    }));
    router.get(`${base}/credentials/inventory`, route(async () => json({ providerCredentials: await requireTransfer('credentials').inventory() })));
    router.put(`${base}/credentials`, route(async (ctx) => json(await requireTransfer('credentials').import(await readPayload(ctx.request)))));
    router.get(`${base}/download/:kind`, route(async (ctx) => {
      const kind = ctx.params.kind!;
      return new Response(new Uint8Array(await download(kind)), {
        headers: {
          'Content-Type': kind === 'credentials' || kind === 'magpie' ? 'application/octet-stream' : 'application/gzip',
          'Cache-Control': 'no-store',
        },
      });
    }));
    router.post(`${base}/finalize`, route(async (ctx) => json(await finalize(runId((await body(ctx)).syncRunId)))));
    router.post(`${base}/abort`, route(async (ctx) => json(abort(text((await body(ctx)).syncRunId) || undefined))));
  }

  return { register, probe, prepare, put, download, finalize, abort };
}
