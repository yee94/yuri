import crypto from 'node:crypto';
import { clamp } from 'radashi';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Effect } from 'effect';
import type { GatewayConfigData } from '../../core/config.ts';
import type { NativeEngineService } from '../../core/native-engine.ts';
import type { GatewayRouter, RouteContext } from '../../core/router.ts';
import { localProjects, projectRoots, writeFileAtomic, type SettingsStore } from '../config/settings-store.ts';
import { body, fail, json, required, route, text } from './http.ts';

export const EXEC_JOB_TTL_MS = 30 * 60 * 1000;
export const OUTSIDE_FILE_GRANT_TTL_MS = 10 * 60 * 1000;
export const MAX_SERVE_BYTES = 100 * 1024 * 1024;
export const MAX_TEMP_PROMPT_ATTACHMENT_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_FINGERPRINT_BYTES = 32 * 1024 * 1024;
const FINGERPRINT_MEMO_LIMIT = 128;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_EXEC_OUTPUT_BYTES = 8 * 1024 * 1024;

const MIME: Record<string, string> = {
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'application/javascript',
  '.mjs': 'application/javascript', '.json': 'application/json', '.wasm': 'application/wasm',
  '.xml': 'application/xml', '.txt': 'text/plain', '.md': 'text/markdown', '.pdf': 'application/pdf',
  '.csv': 'text/csv', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.flac': 'audio/flac',
  '.opus': 'audio/ogg', '.oga': 'audio/ogg', '.mp4': 'video/mp4', '.m4v': 'video/mp4',
  '.mov': 'video/quicktime', '.webm': 'video/webm', '.ogv': 'video/ogg', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.bmp': 'image/bmp', '.avif': 'image/avif',
  '.heic': 'image/heic', '.heif': 'image/heif', '.tif': 'image/tiff', '.tiff': 'image/tiff',
};

export const mimeFor = (filePath: string) => MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';

export type GrantScope = 'stat' | 'read' | 'raw' | 'write' | 'delete' | 'rename';

const OUTSIDE_FILE_GRANT_HEADER = 'x-yuri-outside-file-grant';
const WRITABLE_DATA_DIRS = ['projects', 'themes', 'workspaces'];
const READABLE_DATA_DIRS = [...WRITABLE_DATA_DIRS, 'prompt-attachments', 'assistant-workspaces'];

export const isWithin = (root: string, candidate: string): boolean => {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
};

export const expandPath = (value: string): string =>
  path.resolve(value === '~' ? os.homedir() : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value);

/** Resolves symlinks even when the leaf does not exist, so a dangling link cannot smuggle a write outside. */
export async function canonicalize(target: string, depth = 0): Promise<string> {
  try {
    return await fsp.realpath(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const link = await fsp.lstat(target).catch(() => null);
  if (link?.isSymbolicLink()) {
    if (depth > 40) throw fail(400, 'symlink_loop', 'Too many symbolic links');
    return canonicalize(path.resolve(path.dirname(target), await fsp.readlink(target)), depth + 1);
  }
  const parent = path.dirname(target);
  if (parent === target) return target;
  return path.join(await canonicalize(parent, depth), path.basename(target));
}

interface ExecResult {
  command: string;
  success: boolean;
  exitCode?: number;
  stdout: string;
  stderr: string;
  error?: string;
}

interface ExecJob {
  jobId: string;
  status: 'running' | 'done';
  success: boolean;
  results: ExecResult[];
  updatedAt: number;
}

export interface FsServiceDeps {
  readonly config: GatewayConfigData;
  readonly native: NativeEngineService;
  readonly settings: SettingsStore;
  readonly now?: () => number;
}

export type FsService = ReturnType<typeof createFsService>;

export function createFsService({ config, native, settings, now = () => Date.now() }: FsServiceDeps) {
  const grants = new Map<string, { path: string; scopes: Set<GrantScope>; expiresAt: number }>();
  const jobs = new Map<string, ExecJob>();
  const fingerprints = new Map<string, string>();

  const projectDirectories = async () => localProjects(await settings.read()).flatMap(projectRoots);
  const dataDirectories = (names: string[]) => {
    const dirs = names.map((name) => path.join(config.dataDir, name));
    if (names.includes('projects')) {
      const legacyProjectsDir = path.join(os.homedir(), '.config', 'yuri', 'projects');
      if (!dirs.includes(legacyProjectsDir)) dirs.push(legacyProjectsDir);
    }
    return dirs;
  };

  const mintOutsideFileGrant = async (targetPath: string, scopes: GrantScope[] = ['stat', 'read', 'raw']) => {
    const canonicalPath = await fsp.realpath(required(targetPath, 'Path'));
    if (!(await fsp.stat(canonicalPath)).isFile()) {
      throw fail(400, 'validation_error', 'Outside file grants require a file path');
    }
    for (const [token, grant] of grants) if (grant.expiresAt <= now()) grants.delete(token);
    const token = crypto.randomUUID();
    const expiresAt = now() + OUTSIDE_FILE_GRANT_TTL_MS;
    grants.set(token, { path: canonicalPath, scopes: new Set(scopes.length ? scopes : ['read']), expiresAt });
    return { path: canonicalPath, outsideFileGrant: token, expiresAt };
  };

  const hasGrant = (token: string, canonicalPath: string, scope: GrantScope): boolean => {
    const grant = grants.get(token);
    if (!grant) return false;
    if (grant.expiresAt <= now()) {
      grants.delete(token);
      return false;
    }
    return grant.path === canonicalPath && grant.scopes.has(scope);
  };

  /** Settings, keys and databases in the data dir stay private even when a workspace root contains them. */
  const isHostPrivate = async (canonical: string): Promise<boolean> => {
    // Default macOS and Windows volumes ignore case, so the denial must too.
    const fold = (value: string) => (process.platform === 'linux' ? value : value.toLowerCase());
    const candidate = fold(canonical);
    const within = async (root: string) => isWithin(fold(await canonicalize(root)), candidate);
    if (candidate === fold(await canonicalize(config.settingsPath))) return true;
    if (!(await within(config.dataDir))) return false;
    for (const root of dataDirectories(READABLE_DATA_DIRS)) if (await within(root)) return false;
    return true;
  };

  const withinWorkspace = async (canonical: string, dataDirs: string[]): Promise<boolean> => {
    const projects = await projectDirectories();
    const roots = [...projects, ...dataDirectories(dataDirs)];
    for (const root of roots) {
      if (isWithin(await canonicalize(root), canonical)) return true;
    }
    for (const root of projects) {
      const worktrees = await Effect.runPromise(native.gitWorktrees(root)).catch(() => []);
      for (const worktree of worktrees) {
        if (isWithin(await canonicalize(worktree.path), canonical)) return true;
      }
    }
    return false;
  };

  const withinRuntimeDirectory = async (canonical: string) =>
    isWithin(await canonicalize(expandPath(config.opencodeWorkspaceDir)), canonical);

  const outsideWorkspace = () => fail(403, 'outside_workspace', 'Path is outside of active workspace');

  /** The workspace boundary for writes, deletes, renames, reveal and exec. */
  const authorizeMutation = async (
    targetPath: string,
    options: { scope?: GrantScope; grant?: string; keepLeaf?: boolean } = {},
  ): Promise<string> => {
    const resolved = expandPath(targetPath);
    // Delete/rename act on the link itself, so only its parent is resolved.
    const canonical = options.keepLeaf
      ? path.join(await canonicalize(path.dirname(resolved)), path.basename(resolved))
      : await canonicalize(resolved);
    if (!(await isHostPrivate(canonical)) && (await withinWorkspace(canonical, WRITABLE_DATA_DIRS))) return canonical;
    if (options.grant && options.scope && hasGrant(options.grant, canonical, options.scope)) return canonical;
    throw outsideWorkspace();
  };

  const isReadable = async (canonical: string, scope?: GrantScope): Promise<boolean> => {
    if (await isHostPrivate(canonical)) return false;
    // Native previews request metadata and bytes separately. Only the resolved file qualifies.
    if (scope === 'stat' || scope === 'raw') {
      const mime = mimeFor(canonical);
      if (mime.startsWith('image/') || mime.startsWith('audio/') || mime.startsWith('video/') || mime === 'application/pdf') return true;
    }
    if ((await withinRuntimeDirectory(canonical)) || (await withinWorkspace(canonical, READABLE_DATA_DIRS))) {
      return true;
    }
    for (const dir of ['yuri-prompt-attachments', 'opencode']) {
      if (isWithin(await canonicalize(path.join(os.tmpdir(), dir)), canonical)) return true;
    }
    return false;
  };

  /** Resolves before checking, and checks before touching the file, so outside paths do not reveal existence. */
  const authorizeRead = async (ctx: RouteContext, targetPath: string, scope?: GrantScope): Promise<string> => {
    const canonical = await canonicalize(expandPath(targetPath));
    if (await isReadable(canonical, scope)) return canonical;
    const grant = text(ctx.query.get('outsideFileGrant')) || text(ctx.headers.get(OUTSIDE_FILE_GRANT_HEADER));
    if (grant && scope && hasGrant(grant, canonical, scope)) return canonical;
    throw outsideWorkspace();
  };

  const fingerprint = async (filePath: string, stats: fs.Stats): Promise<string | undefined> => {
    if (stats.size > MAX_FINGERPRINT_BYTES) return undefined;
    const key = `${filePath}\0${stats.size}\0${stats.mtimeMs}\0${stats.ctimeMs}`;
    let digest = fingerprints.get(key);
    if (digest) {
      fingerprints.delete(key);
    } else {
      digest = (await Effect.runPromise(native.fsStatFast(filePath, true))).fingerprint;
      if (!digest) return undefined;
    }
    fingerprints.set(key, digest);
    if (fingerprints.size > FINGERPRINT_MEMO_LIMIT) fingerprints.delete(fingerprints.keys().next().value!);
    return digest;
  };

  const readTarget = async (ctx: RouteContext, scope: GrantScope) => {
    const filePath = await authorizeRead(ctx, required(ctx.query.get('path'), 'Path'), scope);
    const stats = await fsp.stat(filePath);
    if (!stats.isFile()) throw fail(400, 'not_a_file', 'Specified path is not a file');
    return { filePath, stats };
  };

  const fileResponse = (ctx: RouteContext, filePath: string, size: number, headers: Record<string, string>) => {
    const result = new Headers({ 'Content-Type': mimeFor(filePath), 'Accept-Ranges': 'bytes', ...headers });
    const range = /^bytes=(\d*)-(\d*)$/.exec(ctx.headers.get('range') ?? '');
    let start = 0;
    let end = size - 1;
    let status = 200;
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), size - 1);
      } else {
        start = Math.max(0, size - Number(range[2]));
      }
      if (start > end || start >= size) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      }
      status = 206;
      result.set('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    result.set('Content-Length', String(size === 0 ? 0 : end - start + 1));
    if (ctx.request.method === 'HEAD' || size === 0) return new Response(null, { status, headers: result });
    const stream = Readable.toWeb(fs.createReadStream(filePath, { start, end })) as unknown as ReadableStream<Uint8Array>;
    return new Response(stream, { status, headers: result });
  };

  const runCommand = (command: string, cwd: string): Promise<ExecResult> =>
    new Promise((resolve) => {
      const windows = process.platform === 'win32';
      const shell = process.env.SHELL || (windows ? 'cmd.exe' : '/bin/sh');
      const timeout = Number(process.env.YURI_FS_EXEC_TIMEOUT_MS) || 5 * 60 * 1000;
      execFile(
        shell,
        [windows ? '/c' : '-c', command],
        { cwd, timeout, killSignal: 'SIGKILL', maxBuffer: MAX_EXEC_OUTPUT_BYTES, windowsHide: true },
        (error, stdout, stderr) => {
          const exitCode = error ? (typeof error.code === 'number' ? error.code : undefined) : 0;
          resolve({
            command,
            success: !error,
            exitCode,
            stdout: stdout.trim(),
            stderr: stderr.trim(),
            ...(error?.killed ? { error: `Command timed out after ${timeout}ms` } : {}),
          });
        },
      );
    });

  const pruneJobs = () => {
    for (const [id, job] of jobs) {
      if (job.status === 'done' && now() - job.updatedAt > EXEC_JOB_TTL_MS) jobs.delete(id);
    }
  };

  const cloneRepository = async (remote: string, destination: string, identity?: { userName?: string; userEmail?: string }) => {
    let target = expandPath(destination);
    const inferred = (remote.split(/[?#]/, 1)[0] ?? '').match(/([^/:]+?)(?:\.git)?\/?$/)?.[1] ?? '';
    const intoDirectory = /[\\/]$/.test(destination) || (await fsp.stat(target).catch(() => null))?.isDirectory();
    if (intoDirectory) {
      if (!inferred || inferred === '.' || inferred === '..') {
        throw fail(400, 'validation_error', 'Could not infer repository directory name from URL');
      }
      target = path.join(target, inferred);
    }
    const parent = await canonicalize(path.dirname(target));
    if ((await isHostPrivate(parent))
      || !((await withinRuntimeDirectory(parent)) || (await withinWorkspace(parent, WRITABLE_DATA_DIRS)))) {
      throw outsideWorkspace();
    }
    target = path.join(parent, path.basename(target));
    if (await fsp.lstat(target).catch(() => null)) throw fail(409, 'destination_exists', 'Destination path already exists');
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const run = (args: string[], cwd: string) =>
      new Promise<string>((resolve, reject) => {
        execFile('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout, stderr) => {
          const output = `${stdout}\n${stderr}`.trim();
          if (error) reject(fail(500, 'clone_failed', output || error.message));
          else resolve(output);
        });
      });
    const output = await run(['-c', 'protocol.ext.allow=never', 'clone', '--', remote, target], path.dirname(target));
    if (identity?.userName && identity.userEmail) {
      await run(['config', 'user.name', identity.userName], target);
      await run(['config', 'user.email', identity.userEmail], target);
    }
    return { success: true, path: target, output };
  };

  const register = (router: GatewayRouter, options: { resolveIdentity?: (id: string) => Promise<{ userName?: string; userEmail?: string } | undefined> } = {}) => {
    router.get('/api/fs/home', route(() => json({ home: os.homedir() })));

    router.get('/api/fs/recent-repositories', route(async () => {
      const projects = new Set(localProjects(await settings.read()).flatMap(projectRoots));
      const home = os.homedir();
      const found: Array<{ path: string; name: string; lastModified: number }> = [];
      const bases = [home, ...['code', 'Code', 'projects', 'Projects', 'src', 'repos', 'workspace', 'Developer'].map((name) => path.join(home, name))];
      const seen = new Set<string>();
      for (const base of bases) {
        for (const entry of await fsp.readdir(base, { withFileTypes: true }).catch(() => [])) {
          if (!entry.isDirectory() || entry.name.startsWith('.') || found.length >= 200) continue;
          const candidate = path.join(base, entry.name);
          const stats = await fsp.stat(path.join(candidate, '.git')).catch(() => null);
          if (!stats || projects.has(candidate) || seen.has(candidate)) continue;
          seen.add(candidate);
          found.push({ path: candidate, name: entry.name, lastModified: stats.mtimeMs });
        }
      }
      found.sort((a, b) => b.lastModified - a.lastModified);
      return json({ repositories: found.slice(0, 50) }, 200, { 'Cache-Control': 'no-store' });
    }));

    router.post('/api/fs/mkdir', route(async (ctx) => {
      const input = await body(ctx);
      const target = await authorizeMutation(required(input.path, 'Path'));
      await fsp.mkdir(target, { recursive: true });
      return json({ success: true, path: target });
    }));

    router.get('/api/fs/stat', route(async (ctx) => {
      let target: { filePath: string; stats: fs.Stats };
      try {
        target = await readTarget(ctx, 'stat');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && ctx.query.get('optional') === 'true') {
          return json({ path: ctx.query.get('path'), exists: false });
        }
        throw error;
      }
      const { filePath, stats } = target;
      const fast = await Effect.runPromise(native.fsStatFast(filePath, false));
      const sha256 = ctx.query.get('fingerprint') === 'true' ? await fingerprint(filePath, stats) : undefined;
      return json(
        {
          path: filePath, isFile: true, size: stats.size, mtimeMs: stats.mtimeMs, isBinary: fast.isBinary,
          mimeType: mimeFor(filePath), filename: path.basename(filePath), ...(sha256 ? { sha256 } : {}),
        },
        200,
        { 'Cache-Control': 'no-store' },
      );
    }));

    router.get('/api/fs/read', route(async (ctx) => {
      const optional = ctx.query.get('optional') === 'true';
      const headers: Record<string, string> = { 'Content-Type': 'text/plain; charset=utf-8' };
      try {
        const { filePath, stats } = await readTarget(ctx, 'read');
        if (stats.size > MAX_SERVE_BYTES) throw fail(413, 'file_too_large', 'File too large to read');
        if (optional) headers['x-yuri-file-exists'] = 'true';
        return new Response(await fsp.readFile(filePath, 'utf8'), { headers });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && optional) {
          return new Response('', { headers: { ...headers, 'x-yuri-file-exists': 'false' } });
        }
        throw error;
      }
    }));

    const raw = route(async (ctx) => {
      const { filePath, stats } = await readTarget(ctx, 'raw');
      const headers: Record<string, string> = {
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        ETag: `W/"${stats.size}-${stats.mtimeMs}-${stats.ctimeMs}"`,
      };
      if (mimeFor(filePath) === 'image/svg+xml') headers['Content-Security-Policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
      if (ctx.query.get('download') === 'true') {
        const name = path.basename(filePath);
        const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '') || 'file';
        headers['Content-Disposition'] = `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
      }
      return fileResponse(ctx, filePath, stats.size, headers);
    });
    router.get('/api/fs/raw', raw);
    router.add('HEAD', '/api/fs/raw', raw);

    const serve = route(async (ctx) => {
      if (ctx.query.get('allowOutsideWorkspace') === 'true') {
        throw fail(403, 'access_denied', 'allowOutsideWorkspace is not permitted for this endpoint');
      }
      const filePath = await canonicalize(path.resolve('/', required(ctx.params.path, 'Path')));
      // Served documents can load siblings, so neither grants nor the runtime directory widen this boundary.
      if ((await isHostPrivate(filePath)) || !(await withinWorkspace(filePath, READABLE_DATA_DIRS))) throw outsideWorkspace();
      const stats = await fsp.stat(filePath);
      if (!stats.isFile()) throw fail(400, 'not_a_file', 'Specified path is not a file');
      if (stats.size > MAX_SERVE_BYTES) throw fail(413, 'file_too_large', 'File too large to serve');
      return fileResponse(ctx, filePath, stats.size, {
        'Cache-Control': 'private, no-cache',
        Vary: 'Authorization, Cookie',
        ETag: `W/"${stats.size}-${stats.mtimeMs}-${stats.ctimeMs}"`,
        'X-Content-Type-Options': 'nosniff',
      });
    });
    router.get('/api/fs/serve/:path(*)', serve);
    router.add('HEAD', '/api/fs/serve/:path(*)', serve);

    router.post('/api/fs/write', route(async (ctx) => {
      const input = await body(ctx, MAX_SERVE_BYTES);
      const requested = required(input.path, 'Path');
      if (typeof input.content !== 'string') throw fail(400, 'validation_error', 'Content is required');
      const target = await authorizeMutation(requested, { scope: 'write', grant: text(input.outsideFileGrant) });
      if ((await fsp.readFile(target, 'utf8').catch(() => null)) !== input.content) {
        await writeFileAtomic(target, input.content);
      }
      return json({ success: true, path: expandPath(requested) });
    }));

    router.put('/api/fs/prompt-attachments/:attachmentID', route(async (ctx) => {
      if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(ctx.params.attachmentID ?? '')) {
        throw fail(400, 'validation_error', 'Attachment id is required');
      }
      const expectedSize = Number(ctx.headers.get('x-yuri-content-length') ?? ctx.headers.get('content-length') ?? NaN);
      const temporary = ctx.query.get('storage') === 'temporary';
      const limit = temporary ? MAX_TEMP_PROMPT_ATTACHMENT_BYTES : MAX_ATTACHMENT_BYTES;
      if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) throw fail(400, 'validation_error', 'Attachment size is required');
      if (expectedSize > limit) throw fail(413, 'attachment_too_large', 'Attachment too large');
      const expectedSha256 = ctx.headers.get('x-yuri-sha256') ?? '';
      if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw fail(400, 'validation_error', 'Attachment digest is required');
      const mime = (ctx.headers.get('x-yuri-mime') || ctx.headers.get('content-type') || 'application/octet-stream').split(';', 1)[0]!.trim();
      const extensions: Record<string, string> = {
        'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp',
        'text/plain': '.txt', 'application/pdf': '.pdf',
      };
      const rawFilenameHeader = ctx.headers.get('x-yuri-filename') ?? '';
      let decodedFilename = rawFilenameHeader;
      try {
        decodedFilename = decodeURIComponent(rawFilenameHeader);
      } catch {
        // Keep raw header when percent-decoding fails.
      }
      const rawExt = path.extname(decodedFilename.trim()).toLowerCase();
      const safeExt = /^\.[a-z0-9]{1,10}$/.test(rawExt) ? rawExt : '';
      const ext = extensions[mime] ?? (safeExt || '.bin');
      const root = temporary ? path.join(os.tmpdir(), 'yuri-prompt-attachments') : path.join(config.dataDir, 'prompt-attachments');
      await fsp.mkdir(root, { recursive: true, mode: 0o700 });
      const target = path.join(root, `${expectedSha256}${ext}`);
      const tempTarget = path.join(root, `.${expectedSha256}.${crypto.randomUUID()}.tmp`);
      const hash = crypto.createHash('sha256');
      let size = 0;
      let handle: fsp.FileHandle | null = null;
      let committed = false;
      try {
        handle = await fsp.open(tempTarget, 'wx', 0o600);
        for await (const chunk of (ctx.request.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
          const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
          if (bytes.byteLength === 0) continue;
          size += bytes.byteLength;
          if (size > expectedSize) throw fail(400, 'attachment_size_mismatch', 'Attachment size mismatch');
          hash.update(bytes);
          let offset = 0;
          while (offset < bytes.byteLength) {
            const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
            if (bytesWritten <= 0) throw fail(500, 'attachment_write_failed', 'Failed to write attachment');
            offset += bytesWritten;
          }
        }
        if (size !== expectedSize) throw fail(400, 'attachment_size_mismatch', 'Attachment size mismatch');
        const sha256 = hash.digest('hex');
        if (sha256 !== expectedSha256) throw fail(400, 'attachment_hash_mismatch', 'Attachment digest mismatch');
        await handle.close();
        handle = null;
        await fsp.rename(tempTarget, target);
        committed = true;
        return json({ success: true, path: target, size, mime, sha256 });
      } finally {
        if (handle) {
          await handle.close().catch(() => {});
        }
        if (!committed) {
          await fsp.rm(tempTarget, { force: true }).catch(() => {});
        }
      }
    }));

    router.post('/api/fs/delete', route(async (ctx) => {
      const input = await body(ctx);
      const target = await authorizeMutation(required(input.path, 'Path'), {
        scope: 'delete', grant: text(input.outsideFileGrant), keepLeaf: true,
      });
      await fsp.rm(target, { recursive: true, force: true });
      return json({ success: true, path: target });
    }));

    router.post('/api/fs/rename', route(async (ctx) => {
      const input = await body(ctx);
      const options = { scope: 'rename' as const, grant: text(input.outsideFileGrant), keepLeaf: true };
      const from = await authorizeMutation(required(input.oldPath, 'oldPath'), options);
      const to = await authorizeMutation(required(input.newPath, 'newPath'), options);
      await fsp.rename(from, to);
      return json({ success: true, path: to });
    }));

    router.post('/api/fs/reveal', route(async (ctx) => {
      const auth = ctx.auth;
      if (!auth?.authenticated) throw fail(401, 'authentication_required', 'Authentication required');
      // Revealing opens a window on the host, so only its local owner may ask.
      if (!['cookie', 'bearer', 'loopback'].includes(auth.method) || auth.usesRelay) {
        throw fail(403, 'access_denied', 'Reveal is only available to the local owner');
      }
      const target = await authorizeMutation(required((await body(ctx)).path, 'Path'));
      const stats = await fsp.stat(target);
      const [command, args] =
        process.platform === 'darwin' ? ['open', stats.isDirectory() ? [target] : ['-R', target]]
        : process.platform === 'win32' ? ['explorer.exe', [stats.isDirectory() ? target : `/select,${target}`]]
        : ['xdg-open', [stats.isDirectory() ? target : path.dirname(target)]];
      const child = spawn(command as string, args as string[], { stdio: 'ignore', detached: true, windowsHide: true });
      child.on('error', () => {});
      child.unref();
      return json({ success: true, path: target });
    }));

    router.post('/api/fs/exec', route(async (ctx) => {
      const input = await body(ctx);
      const commands = Array.isArray(input.commands) ? input.commands : [];
      if (!commands.length || commands.some((command) => typeof command !== 'string' || !command.trim())) {
        throw fail(400, 'validation_error', 'Commands array is required');
      }
      const cwd = await authorizeMutation(required(input.cwd, 'Working directory (cwd)'));
      if (!(await fsp.stat(cwd)).isDirectory()) throw fail(400, 'validation_error', 'Specified cwd is not a directory');
      if (input.background === true) {
        throw fail(400, 'background_exec_disabled', 'Background command execution is not allowed');
      }
      pruneJobs();
      const job: ExecJob = { jobId: crypto.randomUUID(), status: 'running', success: false, results: [], updatedAt: now() };
      jobs.set(job.jobId, job);
      for (const command of commands as string[]) {
        job.results.push(await runCommand(command, cwd));
        job.updatedAt = now();
      }
      job.success = job.results.every((result) => result.success);
      job.status = 'done';
      return json({ jobId: job.jobId, status: job.status, success: job.success, results: job.results });
    }));

    router.get('/api/fs/exec/:jobId', route((ctx) => {
      pruneJobs();
      const job = jobs.get(ctx.params.jobId ?? '');
      if (!job) throw fail(404, 'job_not_found', 'Job not found');
      return json({ jobId: job.jobId, status: job.status, success: job.success, results: job.results });
    }));

    router.get('/api/fs/list', route(async (ctx) => {
      const requested = text(ctx.query.get('path')) || os.homedir();
      const directory = await authorizeRead(ctx, requested);
      try {
        await fsp.access(directory);
      } catch (error) {
        if (/\.opencode\/plans\/?$/.test(requested) && (error as NodeJS.ErrnoException).code === 'ENOENT') {
          return json({ path: requested, entries: [] });
        }
        throw error;
      }
      if (!(await fsp.stat(directory)).isDirectory()) throw fail(400, 'validation_error', 'Specified path is not a directory');
      const dirents = await fsp.readdir(directory, { withFileTypes: true });
      let ignored = new Set<string>();
      if (ctx.query.get('respectGitignore') === 'true' && dirents.length) {
        const output = await new Promise<string>((resolve) => {
          execFile('git', ['check-ignore', '--', ...dirents.map((entry) => entry.name)], { cwd: directory, timeout: 2500 },
            (_error, stdout) => resolve(stdout));
        });
        ignored = new Set(output.split('\n').filter(Boolean));
      }
      const entries = await Promise.all(
        dirents.filter((entry) => !ignored.has(entry.name)).map(async (entry) => {
          const entryPath = path.join(directory, entry.name);
          const isDirectory = entry.isSymbolicLink()
            ? Boolean((await fsp.stat(entryPath).catch(() => null))?.isDirectory())
            : entry.isDirectory();
          return { name: entry.name, path: entryPath, isDirectory, isFile: entry.isFile(), isSymbolicLink: entry.isSymbolicLink() };
        }),
      );
      return json({ path: directory, entries });
    }));

    router.get('/api/fs/find', route(async (ctx) => {
      const requested =
        text(ctx.query.get('location[directory]')) ||
        text(ctx.query.get('directory')) ||
        text(ctx.query.get('path')) ||
        os.homedir();
      const root = await fsp.realpath(await authorizeRead(ctx, requested));
      const limit = clamp(Number(ctx.query.get('limit')) || 100, 1, 1000);
      const query = text(ctx.query.get('query'));
      if (ctx.query.get('content') === 'true') {
        const matches = await Effect.runPromise(native.fsSearchContent({
          root, query, limit,
          regex: ctx.query.get('regex') === 'true',
          caseSensitive: ctx.query.get('caseSensitive') === 'true',
        }));
        // Content search follows file links, so every matched file is checked again.
        const readable = new Map<string, boolean>();
        for (const match of matches) {
          if (readable.has(match.path)) continue;
          readable.set(match.path, await canonicalize(path.resolve(root, match.path)).then(isReadable, () => false));
        }
        return json({ root, matches: matches.filter((match) => readable.get(match.path)) });
      }
      const type = ctx.query.get('type');
      const found = await Effect.runPromise(native.fsFind({
        root, query, limit, type: type === 'file' || type === 'directory' ? type : 'all',
      }));
      const hidden = await Promise.all(found.map((entry) => isHostPrivate(path.join(root, entry.path))));
      const entries = found.filter((_entry, index) => !hidden[index]);
      return json({
        root,
        count: entries.length,
        files: entries.map((entry) => ({ ...entry, path: path.join(root, entry.path), relativePath: entry.path })),
        data: entries.map((entry) => ({ path: entry.path, type: entry.type })),
      });
    }));

    router.post('/api/fs/clone', route(async (ctx) => {
      const input = await body(ctx);
      const identity = text(input.gitIdentityId) ? await options.resolveIdentity?.(text(input.gitIdentityId)) : undefined;
      return json(await cloneRepository(required(input.remoteUrl, 'Repository URL'), required(input.destinationPath, 'Destination path'), identity));
    }));
  };

  const assertPreviewFileAllowed = async (canonicalPath: string): Promise<void> => {
    const resolved = await canonicalize(canonicalPath);
    if ((await isHostPrivate(resolved)) || !(await withinWorkspace(resolved, READABLE_DATA_DIRS))) {
      throw outsideWorkspace();
    }
  };

  return {
    mintOutsideFileGrant,
    authorizeMutation,
    authorizeRead,
    isReadable,
    assertPreviewFileAllowed,
    fingerprint,
    fingerprintMemoSize: () => fingerprints.size,
    register,
  };
}
