import crypto from 'node:crypto';
import { clamp } from 'radashi';
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import type { GatewayConfigData } from '../../core/config.ts';
import type { NativeEngineService } from '../../core/native-engine.ts';
import type { GatewayRouter, RouteContext } from '../../core/router.ts';
import { readJsonObject, writeFileAtomic } from '../config/settings-store.ts';
import { canonicalize, expandPath, isWithin, mimeFor } from './fs-service.ts';
import { body, fail, isRecord, json, required, route, text, type Body } from './http.ts';

const MAX_OUTPUT = 64 * 1024 * 1024;
const DIFF_STATS_MAX_FILES = 500;
const UNTRACKED_STATS_MAX_BYTES = 1024 * 1024;
const UNTRACKED_STATS_CONCURRENCY = 16;
const SUB_REPO_SCAN_MAX_ENTRIES = 256;
const SUB_REPO_MAX_RESULTS = 32;
const SUB_REPO_GITFILE_MAX_BYTES = 4096;
const SUB_REPO_SKIP_NAMES = new Set(['node_modules']);
const HASH = /^[0-9a-fA-F]{7,40}$/;

async function hasGitMarker(directory: string): Promise<boolean> {
  const dotGit = path.join(directory, '.git');
  const stat = await fsp.stat(dotGit).catch(() => null);
  if (!stat) return false;
  if (stat.isDirectory()) {
    return fsp.access(path.join(dotGit, 'HEAD')).then(() => true, () => false);
  }
  if (stat.isFile() && stat.size > 0 && stat.size <= SUB_REPO_GITFILE_MAX_BYTES) {
    const raw = await fsp.readFile(dotGit, 'utf8').catch(() => '');
    return /^gitdir:\s*\S+/i.test(raw.trim());
  }
  return false;
}

/**
 * Bounded, non-recursive depth-1 scan for immediate child Git repositories under a
 * non-Git parent directory. Never descends into grandchildren; callers only invoke
 * this after confirming `directory` itself is not a Git repository (nearest-first).
 */
export async function discoverSubRepositories(directory: string): Promise<string[]> {
  const entries = await fsp.readdir(directory, { withFileTypes: true }).catch(() => null);
  if (!entries?.length) return [];

  const canonicalParent = await canonicalize(directory);
  const seenCanonical = new Set<string>([canonicalParent]);
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const results: string[] = [];
  let inspected = 0;

  for (const entry of sorted) {
    if (entry.name.startsWith('.') || SUB_REPO_SKIP_NAMES.has(entry.name)) continue;
    const isDir = entry.isDirectory();
    const isSymlink = !isDir && entry.isSymbolicLink();
    if (!isDir && !isSymlink) continue;

    inspected += 1;
    if (inspected > SUB_REPO_SCAN_MAX_ENTRIES) break;

    const child = path.join(directory, entry.name);
    if (isSymlink) {
      const targetStat = await fsp.stat(child).catch(() => null);
      if (!targetStat?.isDirectory()) continue;
    }
    if (!(await hasGitMarker(child))) continue;

    const canonicalChild = await canonicalize(child);
    if (seenCanonical.has(canonicalChild) || isWithin(canonicalChild, canonicalParent)) continue;
    seenCanonical.add(canonicalChild);
    results.push(child);
    if (results.length >= SUB_REPO_MAX_RESULTS) break;
  }

  return results;
}

function countTextLines(buffer: Buffer): number {
  if (!buffer.length || buffer.subarray(0, 8000).includes(0)) return 0;
  let lines = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0x0a) lines += 1;
  }
  return buffer[buffer.length - 1] === 0x0a ? lines : lines + 1;
}

async function countUntrackedLines(root: string, relativePath: string): Promise<number> {
  const mime = mimeFor(relativePath);
  if (mime.startsWith('image/') && mime !== 'image/svg+xml') return 0;
  const absolute = path.resolve(root, relativePath);
  if (!isWithin(root, absolute) || absolute === root) return 0;
  try {
    const parent = await canonicalize(path.dirname(absolute));
    const resolved = path.join(parent, path.basename(absolute));
    if (!isWithin(root, resolved) || resolved === root) return 0;
    const stats = await fsp.lstat(resolved);
    if (!stats.isFile() || stats.size === 0 || stats.size > UNTRACKED_STATS_MAX_BYTES) return 0;
    return countTextLines(await fsp.readFile(resolved));
  } catch {
    return 0;
  }
}

/** Optional message-queue coupling for worktree activation; absent until the queue domain is wired. */
export interface WorktreeQueueHooks {
  readonly markWorktreeActive: (directory: string) => Promise<'active' | 'stale'>;
}

export interface GitServiceDeps {
  readonly config: GatewayConfigData;
  readonly native: NativeEngineService;
  readonly queue?: WorktreeQueueHooks;
  readonly onTopologyChanged?: (event: { projectDirectory: string; directory: string; operation: 'added' | 'removed' }) => void;
}

interface GitRun {
  code: number;
  stdout: string;
  stderr: string;
}

const GLOBAL_CONFIG_ACCESS_ERR = /unable to access ['"].+['"]:\s*(?:Operation not permitted|Permission denied)/i;
const GLOBAL_CONFIG_FATAL_ERR = /(?:unknown error occurred while reading the configuration files|unable to read config file)/i;

export function isUnreadableGlobalGitConfigError(stderr: string): boolean {
  return GLOBAL_CONFIG_ACCESS_ERR.test(stderr) && GLOBAL_CONFIG_FATAL_ERR.test(stderr);
}

function execGit(cwd: string, args: string[], env: NodeJS.ProcessEnv, input?: string): Promise<GitRun> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      { cwd, maxBuffer: MAX_OUTPUT, windowsHide: true, env },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') reject(error);
        else resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
      },
    );
    if (input !== undefined) child.stdin?.end(input);
  });
}

export async function runGit(cwd: string, args: string[], input?: string): Promise<GitRun> {
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', LC_ALL: 'C' };
  const result = await execGit(cwd, args, baseEnv, input);
  if (result.code !== 0 && baseEnv.GIT_CONFIG_GLOBAL !== os.devNull && isUnreadableGlobalGitConfigError(result.stderr)) {
    return execGit(cwd, args, { ...baseEnv, GIT_CONFIG_GLOBAL: os.devNull }, input);
  }
  return result;
}

export async function git(cwd: string, args: string[], input?: string): Promise<string> {
  const result = await runGit(cwd, args, input);
  if (result.code !== 0) throw fail(500, 'git_failed', result.stderr.trim() || result.stdout.trim() || 'git failed');
  return result.stdout;
}

/** User-supplied refs/remotes must never be parsed as options. */
const ref = (value: unknown, name: string): string => {
  const result = required(value, name);
  if (result.startsWith('-') || /[\0\r\n]/.test(result)) throw fail(400, 'validation_error', `Invalid ${name}`);
  return result;
};

const commitHash = (value: unknown): string => {
  if (typeof value !== 'string' || !HASH.test(value)) throw fail(400, 'validation_error', 'Invalid commit hash');
  return value;
};

const unquote = (value: string): string => {
  if (!value.startsWith('"')) return value;
  try {
    return JSON.parse(value) as string;
  } catch {
    return value.slice(1, -1);
  }
};

const repoRoot = async (directory: string) => (await git(directory, ['rev-parse', '--show-toplevel'])).trim();

async function repoFile(directory: string, filePath: string) {
  const root = await canonicalize(await repoRoot(directory));
  const requested = path.isAbsolute(filePath) ? filePath : path.join(root, filePath);
  const absolute = path.join(await canonicalize(path.dirname(requested)), path.basename(requested));
  if (!isWithin(root, absolute) || absolute === root) {
    throw fail(400, 'validation_error', 'File path is outside the repository');
  }
  return { root, absolute, relative: path.relative(root, absolute).split(path.sep).join('/') };
}

const filePaths = (input: Body): string[] => {
  const values = (Array.isArray(input.paths) ? input.paths : [input.path]).map(text).filter(Boolean);
  if (!values.length) throw fail(400, 'validation_error', 'path parameter is required');
  return values;
};

const repoFiles = async (directory: string, values: string[]) =>
  Promise.all(values.map(async (value) => (await repoFile(directory, value)).relative));

const conflictFiles = async (directory: string) =>
  (await git(directory, ['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(Boolean);

/** Merge/rebase/cherry-pick/revert report conflicts as a result, not a failure. */
async function conflictable(directory: string, args: string[]) {
  const result = await runGit(directory, args);
  if (result.code === 0) return { success: true, conflict: false };
  const conflicts = await conflictFiles(directory);
  if (conflicts.length) return { success: false, conflict: true, conflictFiles: conflicts };
  throw fail(500, 'git_failed', result.stderr.trim() || result.stdout.trim());
}

const parseLog = (raw: string) =>
  raw.split('\x1e').map((entry) => entry.trim()).filter(Boolean).map((record) => {
    const [header = '', ...rest] = record.split('\n');
    const [hash = '', parents = '', author_name = '', author_email = '', date = '', message = '', refs = ''] = header.split('\x1f');
    const stats = rest.join(' ');
    return {
      hash, date, message, refs, body: '', author_name, author_email,
      filesChanged: Number(/(\d+) files? changed/.exec(stats)?.[1] ?? 0),
      insertions: Number(/(\d+) insertions?\(\+\)/.exec(stats)?.[1] ?? 0),
      deletions: Number(/(\d+) deletions?\(-\)/.exec(stats)?.[1] ?? 0),
      parents: parents.split(' ').filter(Boolean),
    };
  });

export type GitService = ReturnType<typeof createGitService>;

export function createGitService({ config, native, queue, onTopologyChanged }: GitServiceDeps) {
  const profilesPath = path.join(config.dataDir, 'git-identities.json');
  const indexLocks = new Map<string, Promise<unknown>>();

  const serialized = async <T>(directory: string, work: () => Promise<T>): Promise<T> => {
    const key = await canonicalize(await repoRoot(directory));
    const previous = indexLocks.get(key) ?? Promise.resolve();
    const next = previous.then(work, work);
    indexLocks.set(key, next.catch(() => {}));
    return next;
  };

  const status = async (directory: string, light = false) => {
    const dirStat = await fsp.stat(directory).catch(() => null);
    if (!dirStat?.isDirectory()) return { isGitRepository: false as const, files: [], branch: null, ahead: 0, behind: 0 };
    const fast = await Effect.runPromise(native.gitStatusFast(directory));
    if (!fast.isGitRepository) {
      const subRepositories = light ? [] : await discoverSubRepositories(directory);
      return {
        isGitRepository: false as const,
        files: [],
        branch: null,
        ahead: 0,
        behind: 0,
        ...(subRepositories.length > 0 ? { subRepositories } : {}),
      };
    }
    const root = await canonicalize(await repoRoot(directory));
    const scope = path.relative(root, await canonicalize(directory)).split(path.sep).join('/');
    const inScope = (file: string) => !scope || file === scope || file.startsWith(`${scope}/`);

    const files: Array<{ path: string; index: string; working_dir: string }> = [];
    for (const file of fast.files) {
      const filePath = unquote(file.path);
      const xy = file.status.replaceAll('.', ' ');
      if (file.status === '??' && filePath.endsWith('/')) {
        const nested = await git(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', filePath]);
        for (const child of nested.split('\0').filter(Boolean)) files.push({ path: child, index: '?', working_dir: '?' });
      } else {
        files.push({ path: filePath, index: xy[0] ?? ' ', working_dir: xy[1] ?? ' ' });
      }
    }
    const scoped = files.filter((file) => inScope(file.path));
    const oversized = scoped.length > DIFF_STATS_MAX_FILES;

    let diffStats: Record<string, { insertions: number; deletions: number }> | undefined;
    if (!light && !oversized) {
      diffStats = {};
      for (const staged of [true, false]) {
        const summary = await Effect.runPromise(native.gitDiffSummary(root, staged));
        for (const entry of summary.files) {
          const name = unquote(entry.file);
          if (!inScope(name)) continue;
          const previous = diffStats[name] ?? { insertions: 0, deletions: 0 };
          diffStats[name] = { insertions: previous.insertions + entry.additions, deletions: previous.deletions + entry.deletions };
        }
      }
      const untracked = scoped.filter((file) => file.index === '?' && file.working_dir === '?' && !diffStats![file.path]);
      for (let i = 0; i < untracked.length; i += UNTRACKED_STATS_CONCURRENCY) {
        const batch = untracked.slice(i, i + UNTRACKED_STATS_CONCURRENCY);
        const counts = await Promise.all(batch.map((file) => countUntrackedLines(root, file.path)));
        for (let j = 0; j < batch.length; j += 1) {
          const insertions = counts[j] ?? 0;
          if (insertions > 0) diffStats[batch[j]!.path] = { insertions, deletions: 0 };
        }
      }
    }

    const mergeHead = await runGit(root, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
    const gitDir = path.resolve(root, (await git(root, ['rev-parse', '--git-dir'])).trim());
    let rebaseInProgress: { headName: string; onto: string } | null = null;
    for (const name of ['rebase-merge', 'rebase-apply']) {
      const headName = await fsp.readFile(path.join(gitDir, name, 'head-name'), 'utf8').catch(() => '');
      const onto = await fsp.readFile(path.join(gitDir, name, 'onto'), 'utf8').catch(() => '');
      if (headName || onto) rebaseInProgress = { headName: headName.trim().replace('refs/heads/', ''), onto: onto.trim().slice(0, 7) };
    }

    return {
      isGitRepository: true as const,
      current: fast.branch === '(detached)' ? '' : (fast.branch ?? ''),
      tracking: fast.upstream,
      ahead: fast.ahead,
      behind: fast.behind,
      files: scoped,
      isClean: scoped.length === 0,
      oversized,
      diffStats,
      mergeInProgress: mergeHead.code === 0
        ? { head: mergeHead.stdout.trim().slice(0, 7), message: (await fsp.readFile(path.join(gitDir, 'MERGE_MSG'), 'utf8').catch(() => '')).split('\n')[0] ?? '' }
        : null,
      rebaseInProgress,
    };
  };

  const worktrees = async (directory: string) => {
    if (!(await fsp.stat(directory).catch(() => null))?.isDirectory()) return [];
    if ((await runGit(directory, ['rev-parse', '--git-dir'])).code !== 0) return [];
    const entries = await Effect.runPromise(native.gitWorktrees(directory));
    return entries.map((entry) => ({ head: entry.head, name: path.basename(entry.path), branch: entry.branch ?? '', path: entry.path }));
  };

  const primaryRoot = async (directory: string) => {
    const entries = await worktrees(directory);
    return entries[0]?.path ?? null;
  };

  const worktreeHome = async (directory: string) => {
    const primary = await primaryRoot(directory);
    if (!primary) throw fail(400, 'not_a_git_repository', 'Not a git repository');
    const id = (await git(primary, ['rev-list', '--max-parents=0', '--all'])).split('\n').filter(Boolean).sort()[0]
      ?? crypto.createHash('sha1').update(primary).digest('hex');
    const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
    return { primary, root: path.join(dataHome, 'opencode', 'worktree', id.slice(0, 40)) };
  };

  const createWorktree = async (directory: string, input: Body) => {
    const { primary, root } = await worktreeHome(directory);
    const existing = input.mode === 'existing';
    const branchInput = text(input.branchName) || text(input.existingBranch);
    const name = (text(input.worktreeName) || text(input.name) || branchInput || `yuri-${crypto.randomBytes(3).toString('hex')}`)
      .toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 80);
    if (!name) throw fail(400, 'validation_error', 'Invalid worktree name');
    const target = path.join(root, name);
    const branch = ref(branchInput || `yuri/${name}`, 'branch');
    await fsp.mkdir(root, { recursive: true });
    const startPoint = text(input.startRef) || text(input.startPoint);
    await git(primary, existing
      ? ['worktree', 'add', '--', target, branch]
      : ['worktree', 'add', '-b', branch, '--', target, ...(startPoint ? [ref(startPoint, 'startPoint')] : [])]);
    onTopologyChanged?.({ projectDirectory: directory, directory: target, operation: 'added' });
    return { head: (await git(target, ['rev-parse', 'HEAD'])).trim(), name, branch, path: target };
  };

  const removeWorktree = async (directory: string, input: Body) => {
    const target = await canonicalize(expandPath(required(input.directory ?? input.path, 'directory')));
    const entries = await worktrees(directory);
    const resolved = await Promise.all(entries.map(async (entry) => ({ entry, path: await canonicalize(entry.path) })));
    const match = resolved.find((item) => item.path === target);
    if (!match) throw fail(404, 'worktree_not_found', 'Worktree not found');
    if (match === resolved[0]) throw fail(400, 'validation_error', 'Cannot remove the primary worktree');
    await git(resolved[0]!.path, ['worktree', 'remove', ...(input.force === true ? ['--force'] : []), '--', target]);
    if (input.deleteLocalBranch === true && match.entry.branch) {
      await git(resolved[0]!.path, ['branch', '-D', '--', match.entry.branch]);
    }
    onTopologyChanged?.({ projectDirectory: directory, directory: target, operation: 'removed' });
    return { success: true };
  };

  const diff = async (directory: string, filePath: string, staged: boolean, context: number) => {
    const file = await repoFile(directory, filePath);
    const base = ['diff', '--no-color', `-U${Math.max(0, context)}`];
    const output = await git(file.root, [...base, ...(staged ? ['--cached'] : []), '--', file.relative]);
    if (output.trim() || staged) return output;
    const tracked = await runGit(file.root, ['ls-files', '--error-unmatch', '--', file.relative]);
    if (tracked.code === 0) return output;
    const untracked = await runGit(file.root, [...base, '--no-index', '--', os.devNull, file.relative]);
    if (untracked.code > 1) throw fail(500, 'git_failed', untracked.stderr.trim());
    return untracked.stdout;
  };

  const execGitBuffer = (cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ error: Error | null; stdout: Buffer; stderr: string }> =>
    new Promise((resolve) => {
      execFile('git', args, { cwd, encoding: 'buffer', maxBuffer: MAX_OUTPUT, windowsHide: true, env }, (error, stdout, stderr) =>
        resolve({
          error,
          stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0),
          stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? ''),
        }));
    });

  const blob = async (cwd: string, spec: string): Promise<Buffer> => {
    const baseEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', LC_ALL: 'C' };
    let result = await execGitBuffer(cwd, ['show', spec], baseEnv);
    if (result.error && baseEnv.GIT_CONFIG_GLOBAL !== os.devNull && isUnreadableGlobalGitConfigError(result.stderr)) {
      result = await execGitBuffer(cwd, ['show', spec], { ...baseEnv, GIT_CONFIG_GLOBAL: os.devNull });
    }
    return result.error ? Buffer.alloc(0) : result.stdout;
  };

  const present = (filePath: string, original: Buffer, modified: Buffer) => {
    const image = mimeFor(filePath).startsWith('image/');
    const binary = !image && (original.subarray(0, 8000).includes(0) || modified.subarray(0, 8000).includes(0));
    const encode = (buffer: Buffer) =>
      binary || !buffer.length ? '' : image ? `data:${mimeFor(filePath)};base64,${buffer.toString('base64')}` : buffer.toString('utf8');
    return { original: encode(original), modified: encode(modified), path: filePath, isBinary: binary };
  };

  const fileDiff = async (directory: string, filePath: string, staged: boolean) => {
    const file = await repoFile(directory, filePath);
    const original = await blob(file.root, `HEAD:${file.relative}`);
    const modified = staged
      ? await blob(file.root, `:${file.relative}`)
      : await fsp.lstat(file.absolute).then(
          async (stats) => (stats.isFile() ? fsp.readFile(file.absolute) : Buffer.alloc(0)),
          () => Buffer.alloc(0),
        );
    return present(filePath, original, modified);
  };

  const commit = (directory: string, input: Body) =>
    serialized(directory, async () => {
      const message = required(input.message, 'message');
      const root = await repoRoot(directory);
      const selected = Array.isArray(input.files) ? input.files.map(text).filter(Boolean) : [];
      const args = ['commit', '-m', message];
      if (input.addAll === true) {
        await git(directory, ['add', '--', '.']);
      } else if (selected.length) {
        const targets = await repoFiles(directory, selected);
        if (Array.isArray(input.stageFiles)) {
          // The caller owns the index split: commit exactly the staged content of the selection.
          const staged = (await git(root, ['diff', '--cached', '--name-only', '-z'])).split('\0').filter(Boolean);
          const held = staged.filter((entry) => !targets.includes(entry));
          const additions = await repoFiles(directory, input.stageFiles.map(text).filter(Boolean));
          const heldPatch = held.length ? await git(root, ['diff', '--cached', '--binary', '--', ...held]) : '';
          if (held.length) await git(root, ['reset', '-q', '--', ...held]);
          try {
            if (additions.length) await git(root, ['add', '-A', '--', ...additions]);
            await git(root, args);
          } finally {
            if (heldPatch) await git(root, ['apply', '--cached', '--binary', '-'], heldPatch);
          }
          return finishCommit(root);
        }
        const untracked = (await git(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...targets])).split('\0').filter(Boolean);
        if (untracked.length) await git(root, ['add', '--', ...untracked]);
        args.push('--only', '--', ...targets);
      }
      await git(root, args);
      return finishCommit(root);
    });

  const finishCommit = async (root: string) => {
    const stats = await git(root, ['show', '--shortstat', '--format=%h', 'HEAD']);
    return {
      success: true,
      commit: stats.split('\n')[0]!.trim(),
      branch: (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(),
      summary: {
        changes: Number(/(\d+) files? changed/.exec(stats)?.[1] ?? 0),
        insertions: Number(/(\d+) insertions?/.exec(stats)?.[1] ?? 0),
        deletions: Number(/(\d+) deletions?/.exec(stats)?.[1] ?? 0),
      },
    };
  };

  const profiles = async (): Promise<Body[]> => {
    const stored = await readJsonObject(profilesPath);
    return Array.isArray(stored.profiles) ? stored.profiles.filter(isRecord) : [];
  };
  const saveProfiles = (next: Body[]) => writeFileAtomic(profilesPath, JSON.stringify({ profiles: next }, null, 2), 0o600);

  const configValue = async (cwd: string, args: string[]) => {
    const result = await runGit(cwd, ['config', ...args]);
    return result.code === 0 ? result.stdout.trim() : null;
  };

  const globalIdentity = async () => ({
    userName: await configValue(os.homedir(), ['--global', '--get', 'user.name']),
    userEmail: await configValue(os.homedir(), ['--global', '--get', 'user.email']),
    sshCommand: await configValue(os.homedir(), ['--global', '--get', 'core.sshCommand']),
  });

  const resolveIdentity = async (id: string) => {
    if (id === 'global') {
      const identity = await globalIdentity();
      return { userName: identity.userName ?? undefined, userEmail: identity.userEmail ?? undefined };
    }
    const profile = (await profiles()).find((entry) => entry.id === id);
    return profile ? { userName: text(profile.userName), userEmail: text(profile.userEmail) } : undefined;
  };

  /** Hosts and usernames only — stored passwords/tokens are never read into the response. */
  const discoverCredentials = async () => {
    const raw = await fsp.readFile(path.join(os.homedir(), '.git-credentials'), 'utf8').catch(() => '');
    return raw.split('\n').flatMap((line) => {
      if (!URL.canParse(line.trim())) return [];
      const url = new URL(line.trim());
      const host = `${url.host}${url.pathname.replace(/\/$/, '')}`.trim();
      const username = decodeURIComponent(url.username).trim();
      if (!host || !username) return [];
      return [{ host, username }];
    });
  };

  const register = (router: GatewayRouter) => {
    const directoryOf = (ctx: RouteContext) => expandPath(required(ctx.query.get('directory'), 'directory parameter'));
    const get = (pattern: string, handler: (directory: string, ctx: RouteContext) => Promise<unknown>) =>
      router.get(`/api/git/${pattern}`, route(async (ctx) => json(await handler(directoryOf(ctx), ctx))));
    type Mutation = (directory: string, input: Body, ctx: RouteContext) => Promise<unknown>;
    const mutate = (handler: Mutation) =>
      route(async (ctx) => json(await handler(directoryOf(ctx), await body(ctx, MAX_OUTPUT), ctx)));
    const post = (pattern: string, handler: Mutation) => router.post(`/api/git/${pattern}`, mutate(handler));
    const remove = (pattern: string, handler: Mutation) => router.delete(`/api/git/${pattern}`, mutate(handler));
    const ok = { success: true };

    router.get('/api/git/identities', route(async () => json(await profiles())));
    router.post('/api/git/identities', route(async (ctx) => {
      const input = await body(ctx);
      const profile = { ...input, id: crypto.randomUUID(), userName: required(input.userName, 'userName'), userEmail: required(input.userEmail, 'userEmail') };
      await saveProfiles([...(await profiles()), profile]);
      return json(profile);
    }));
    router.put('/api/git/identities/:id', route(async (ctx) => {
      const all = await profiles();
      const index = all.findIndex((entry) => entry.id === ctx.params.id);
      if (index < 0) throw fail(404, 'profile_not_found', 'Profile not found');
      all[index] = { ...all[index], ...(await body(ctx)), id: ctx.params.id };
      await saveProfiles(all);
      return json(all[index]);
    }));
    router.delete('/api/git/identities/:id', route(async (ctx) => {
      await saveProfiles((await profiles()).filter((entry) => entry.id !== ctx.params.id));
      return json(ok);
    }));
    router.get('/api/git/global-identity', route(async () => json(await globalIdentity())));
    router.get('/api/git/discover-credentials', route(async () => json(await discoverCredentials())));

    get('check', async (directory) => {
      const dirStat = await fsp.stat(directory).catch(() => null);
      if (!dirStat?.isDirectory()) return { isGitRepository: false };
      return { isGitRepository: (await Effect.runPromise(native.gitStatusFast(directory))).isGitRepository };
    });
    get('remote-url', async (directory, ctx) => ({
      url: await configValue(directory, ['--get', `remote.${ref(ctx.query.get('remote') || 'origin', 'remote')}.url`]),
    }));
    get('current-identity', async (directory) => ({
      userName: await configValue(directory, ['--get', 'user.name']),
      userEmail: await configValue(directory, ['--get', 'user.email']),
      sshCommand: await configValue(directory, ['--get', 'core.sshCommand']),
    }));
    get('has-local-identity', async (directory) => ({
      hasLocalIdentity: Boolean(await configValue(directory, ['--local', '--get', 'user.email'])),
    }));
    post('set-identity', async (directory, input) => {
      const identity = await resolveIdentity(required(input.profileId, 'profileId'));
      if (!identity?.userName || !identity.userEmail) throw fail(404, 'profile_not_found', 'Profile not found');
      await git(directory, ['config', '--local', 'user.name', identity.userName]);
      await git(directory, ['config', '--local', 'user.email', identity.userEmail]);
      return { success: true, profile: identity };
    });

    router.get('/api/git/status', route(async (ctx) => {
      const directory = directoryOf(ctx);
      const light = ctx.query.get('mode') === 'light';
      const result = await status(directory, light);
      if (!result.isGitRepository) return json(result);
      const revision = `${light ? 'light' : 'full'}:${crypto.createHash('sha1').update(JSON.stringify(result)).digest('base64url')}`;
      return json(ctx.query.get('since') === revision ? { unchanged: true, revision } : { ...result, revision });
    }));
    get('primary-root', async (directory) => ({ root: await primaryRoot(directory) }));
    get('toplevel', async (directory) => ({ root: await repoRoot(directory) }));
    get('repositories', async (directory) => {
      const dirStat = await fsp.stat(directory).catch(() => null);
      if (!dirStat?.isDirectory()) return { isGitRepository: false, repositories: [] as string[] };
      const isRepo = (await Effect.runPromise(native.gitStatusFast(directory))).isGitRepository;
      if (isRepo) return { isGitRepository: true, repositories: [directory] };
      return { isGitRepository: false, repositories: await discoverSubRepositories(directory) };
    });
    router.get('/api/git/discover', route(async (ctx) => {
      const directories = ctx.query.getAll('directories').filter(Boolean).slice(0, 200);
      if (!directories.length) throw fail(400, 'validation_error', 'directories parameter is required');
      return json({
        results: await Promise.all(directories.map(async (directory) => {
          try {
            const root = await primaryRoot(expandPath(directory));
            return { directory, isGitRepository: Boolean(root), root };
          } catch {
            return { directory, error: 'discovery_failed' };
          }
        })),
      });
    }));

    get('diff', async (directory, ctx) => {
      const context = Number.parseInt(ctx.query.get('context') ?? '', 10);
      return { diff: await diff(directory, required(ctx.query.get('path'), 'path parameter'), ctx.query.get('staged') === 'true', Number.isFinite(context) ? context : 3) };
    });
    get('diff-summary', async (directory, ctx) =>
      Effect.runPromise(native.gitDiffSummary(directory, ctx.query.get('staged') === 'true')));
    get('file-diff', (directory, ctx) =>
      fileDiff(directory, required(ctx.query.get('path'), 'path parameter'), ctx.query.get('staged') === 'true'));
    get('conflict-details', async (directory) => {
      const rebasing = (await runGit(directory, ['rev-parse', '--verify', '--quiet', 'REBASE_HEAD'])).code === 0;
      const head = await runGit(directory, ['log', '-1', '--format=%H %s', rebasing ? 'REBASE_HEAD' : 'MERGE_HEAD']);
      return {
        statusPorcelain: await git(directory, ['status', '--porcelain']),
        unmergedFiles: await conflictFiles(directory),
        diff: await git(directory, ['diff']),
        headInfo: head.stdout.trim(),
        operation: rebasing ? 'rebase' : 'merge',
      };
    });

    post('revert', (directory, input) =>
      serialized(directory, async () => {
        const file = await repoFile(directory, required(input.path, 'path parameter'));
        if ((await runGit(file.root, ['ls-files', '--error-unmatch', '--', file.relative])).code !== 0) {
          await git(file.root, ['clean', '-f', '-d', '--', file.relative]);
          return ok;
        }
        if (input.scope === 'all') await git(file.root, ['restore', '--staged', '--', file.relative]);
        await git(file.root, ['restore', '--', file.relative]);
        return ok;
      }));
    post('stage', (directory, input) =>
      serialized(directory, async () => {
        await git(await repoRoot(directory), ['add', '-A', '--', ...(await repoFiles(directory, filePaths(input)))]);
        return ok;
      }));
    post('unstage', (directory, input) =>
      serialized(directory, async () => {
        await git(await repoRoot(directory), ['reset', '-q', '--', ...(await repoFiles(directory, filePaths(input)))]);
        return ok;
      }));
    post('apply-hunk', (directory, input) =>
      serialized(directory, async () => {
        const file = await repoFile(directory, required(input.path, 'path parameter'));
        const patch = typeof input.patch === 'string' ? input.patch : '';
        if (!/^@@\s/m.test(patch)) throw fail(400, 'validation_error', 'patch does not contain a hunk header');
        const flags: Record<string, string[]> = { stage: ['--cached'], unstage: ['--cached', '--reverse'], discard: ['--reverse'] };
        const action = text(input.action);
        if (!Object.hasOwn(flags, action)) throw fail(400, 'validation_error', 'action must be stage, unstage, or discard');
        // Every header must name the requested file, so one request cannot patch others.
        const headers = [...patch.matchAll(/^(?:---|\+\+\+) (.+)$/gm)]
          .map((match) => unquote(match[1]!.split('\t')[0]!)).filter((value) => value !== '/dev/null');
        const renames = /^(?:rename|copy) (?:from|to) /m.test(patch);
        if (!headers.length || renames || headers.some((value) => value.replace(/^[ab]\//, '') !== file.relative)) {
          throw fail(400, 'validation_error', 'patch target path does not match the requested file');
        }
        const check = await runGit(file.root, ['apply', ...flags[action]!, '--check', '-'], patch);
        if (check.code !== 0) throw fail(409, 'hunk_stale', `Hunk no longer applies — refresh and try again.\n${check.stderr.trim()}`);
        await git(file.root, ['apply', ...flags[action]!, '-'], patch);
        return ok;
      }));
    post('commit', commit);
    post('commit-summaries', async (directory, input) => {
      const shas = (Array.isArray(input.shas) ? input.shas : []).slice(0, 200).map(commitHash);
      if (!shas.length) return { commits: [] };
      return { commits: parseLog(await git(directory, ['log', '--no-walk', '--format=%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%D', ...shas])) };
    });

    const remoteBranch = async (directory: string, input: Body) => ({
      remote: ref(input.remote || 'origin', 'remote'),
      branch: text(input.branch) ? ref(input.branch, 'branch') : (await git(directory, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(),
    });
    post('pull', async (directory, input) => {
      const target = await remoteBranch(directory, input);
      const output = await git(directory, ['pull', input.rebase === true ? '--rebase' : '--no-rebase', '--no-edit', '--stat', target.remote, target.branch]);
      const insertions = Number(/(\d+) insertions?/.exec(output)?.[1] ?? 0);
      const deletions = Number(/(\d+) deletions?/.exec(output)?.[1] ?? 0);
      const files = [...output.matchAll(/^ (.+?)\s+\|/gm)].map((match) => match[1]!);
      return { success: true, summary: { changes: files.length, insertions, deletions }, files, insertions, deletions };
    });
    post('push', async (directory, input) => {
      const target = await remoteBranch(directory, input);
      const upstream = await runGit(directory, ['rev-parse', '--abbrev-ref', `${target.branch}@{upstream}`]);
      const options = Array.isArray(input.options) ? input.options : Object.keys(isRecord(input.options) ? input.options : {});
      const force = options.includes('--force-with-lease') ? ['--force-with-lease'] : [];
      const output = await git(directory, ['push', '--porcelain', ...force, ...(upstream.code !== 0 ? ['--set-upstream'] : []), target.remote, target.branch]);
      return { success: true, pushed: [{ local: target.branch, remote: `${target.remote}/${target.branch}` }], repo: target.remote, ref: output.trim() };
    });
    post('fetch', async (directory, input) => {
      const branch = text(input.branch) ? [ref(input.branch, 'branch')] : [];
      await git(directory, text(input.remote) || branch.length
        ? ['fetch', '--prune', ref(input.remote || 'origin', 'remote'), ...branch]
        : ['fetch', '--all', '--prune']);
      return ok;
    });

    const stashRef = (value: unknown) => {
      const result = text(value) || 'stash@{0}';
      if (!/^stash@\{\d+\}$/.test(result)) throw fail(400, 'validation_error', 'Invalid stash ref');
      return result;
    };
    const stashes = async (directory: string) =>
      (await git(directory, ['stash', 'list', '--format=%gd%x1f%gs%x1f%cr%x1f%H'])).split('\n').filter(Boolean).map((line) => {
        const [stash = '', message = '', relativeTime = '', hash = ''] = line.split('\x1f');
        return { ref: stash, message, relativeTime, hash };
      });
    const stashApply = async (directory: string, target: string) => {
      if ((await runGit(directory, ['stash', 'apply', '--index', target])).code !== 0) await git(directory, ['stash', 'apply', target]);
    };
    get('stashes', async (directory) => ({ stashes: await stashes(directory) }));
    get('stash', async (directory) => ({ stashes: await stashes(directory) }));
    post('stashes/file-counts', async (directory, input) => {
      const counts: Record<string, number> = {};
      for (const entry of (Array.isArray(input.refs) ? input.refs : []).slice(0, 100)) {
        const target = stashRef(entry);
        const result = await runGit(directory, ['stash', 'show', '--include-untracked', '--name-only', target]);
        if (result.code === 0) counts[target] = result.stdout.split('\n').filter(Boolean).length;
      }
      return { counts };
    });
    post('stash', async (directory, input) => {
      const message = text(input.message) || `Yuri stash ${new Date().toISOString()}`;
      const output = await git(directory, ['stash', 'push', '--include-untracked', '-m', message]);
      return { success: true, created: !/no local changes/i.test(output), message, output: output.trim() };
    });
    post('stash/apply', async (directory, input) => {
      const target = stashRef(input.ref);
      await stashApply(directory, target);
      return { success: true, ref: target };
    });
    post('stash/pop', async (directory, input) => {
      const target = stashRef(input.ref);
      await stashApply(directory, target);
      await git(directory, ['stash', 'drop', target]);
      return { success: true, ref: target };
    });
    post('stash/drop', async (directory, input) => {
      const target = stashRef(input.ref);
      await git(directory, ['stash', 'drop', target]);
      return { success: true, ref: target };
    });

    get('remotes', async (directory) => {
      const output = await runGit(directory, ['remote', '-v']);
      const remotes = new Map<string, { name: string; fetchUrl: string; pushUrl: string }>();
      for (const line of output.stdout.split('\n')) {
        const match = /^(\S+)\s+(.+) \((fetch|push)\)$/.exec(line);
        if (!match) continue;
        const entry = remotes.get(match[1]!) ?? { name: match[1]!, fetchUrl: '', pushUrl: '' };
        entry[match[3] === 'fetch' ? 'fetchUrl' : 'pushUrl'] = match[2]!;
        remotes.set(entry.name, entry);
      }
      return [...remotes.values()];
    });
    remove('remotes', async (directory, input) => {
      await git(directory, ['remote', 'remove', ref(input.remote, 'remote')]);
      return ok;
    });

    post('rebase', (directory, input) => conflictable(directory, ['rebase', ref(input.onto, 'onto')]));
    post('merge', (directory, input) => conflictable(directory, ['merge', '--no-edit', ref(input.branch, 'branch')]));
    post('rebase/continue', (directory) => conflictable(directory, ['rebase', '--continue']));
    post('merge/continue', (directory) => conflictable(directory, ['commit', '--no-edit']));
    post('rebase/abort', async (directory) => {
      await git(directory, ['rebase', '--abort']);
      return ok;
    });
    post('merge/abort', async (directory) => {
      await git(directory, ['merge', '--abort']);
      return ok;
    });

    const branches = async (directory: string) => {
      const result = await runGit(directory, ['for-each-ref', '--format=%(refname)%09%(objectname:short)%09%(committerdate:unix)%09%(contents:subject)', 'refs/heads', 'refs/remotes']);
      if (result.code !== 0) {
        if (/not a git repository/i.test(result.stderr)) {
          return { all: [] as string[], current: '', branches: {} as Record<string, unknown> };
        }
        throw fail(500, 'git_failed', result.stderr.trim() || result.stdout.trim() || 'git failed');
      }
      const current = (await runGit(directory, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
      const all: string[] = [];
      const details: Record<string, unknown> = {};
      for (const line of result.stdout.split('\n').filter(Boolean)) {
        const [refName = '', commitId = '', date = '', label = ''] = line.split('\t');
        const name = refName.startsWith('refs/heads/') ? refName.slice(11) : refName.slice(5);
        if (name.startsWith('remotes/') && name.endsWith('/HEAD')) continue;
        all.push(name);
        details[name] = { current: name === current, name, commit: commitId, label, lastUsedAt: Number(date) || undefined };
      }
      return { all, current, branches: details };
    };
    get('branches', async (directory) => ({ ...(await branches(directory)), supportsCreateWithoutCheckout: true }));
    post('branches', async (directory, input) => {
      const name = ref(input.name, 'name');
      const startPoint = text(input.startPoint) ? [ref(input.startPoint, 'startPoint')] : [];
      await git(directory, input.checkout === false ? ['branch', name, ...startPoint] : ['checkout', '-b', name, ...startPoint]);
      return { success: true, branch: name };
    });
    remove('branches', async (directory, input) => {
      const branch = ref(input.branch, 'branch');
      await git(directory, ['branch', input.force === true ? '-D' : '-d', branch]);
      return { success: true, branch };
    });
    router.put('/api/git/branches/rename', mutate(async (directory, input) => {
      const newName = ref(input.newName, 'newName');
      await git(directory, ['branch', '-m', ref(input.oldName, 'oldName'), newName]);
      return { success: true, branch: newName };
    }));
    get('remote-branches', async (directory) => ({
      branches: (await branches(directory)).all.filter((name) => name.startsWith('remotes/')).map((name) => name.slice(8)),
    }));
    remove('remote-branches', async (directory, input) => {
      const remote = ref(input.remote || 'origin', 'remote');
      const branch = ref(input.branch, 'branch').replace(/^remotes\//, '').replace(new RegExp(`^${remote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`), '');
      await git(directory, ['push', remote, '--delete', branch]);
      return ok;
    });

    post('checkout', async (directory, input) => {
      const branch = ref(input.branch, 'branch');
      await git(directory, ['checkout', branch, '--']);
      return { success: true, branch };
    });
    post('checkout-commit', async (directory, input) => {
      await git(directory, ['checkout', '--detach', commitHash(input.hash)]);
      return ok;
    });
    post('cherry-pick', (directory, input) => conflictable(directory, ['cherry-pick', commitHash(input.hash)]));
    post('revert-commit', (directory, input) => conflictable(directory, ['revert', '--no-edit', commitHash(input.hash)]));
    const reset = async (directory: string, input: Body) => {
      const hash = commitHash(input.hash);
      const mode = text(input.mode);
      if (!['soft', 'mixed', 'hard'].includes(mode)) throw fail(400, 'validation_error', 'mode must be soft, mixed, or hard');
      if (mode === 'hard' && input.force !== true && (await git(directory, ['status', '--porcelain'])).trim()) {
        throw fail(409, 'uncommitted_changes', 'Working tree has uncommitted changes');
      }
      await git(directory, ['reset', `--${mode}`, hash]);
      return ok;
    };
    post('reset-to-commit', reset);
    post('reset', reset);

    router.get('/api/git/worktrees', route(async (ctx) => {
      const directory = directoryOf(ctx);
      try {
        return json(await worktrees(directory));
      } catch {
        return json({ code: 'worktree_catalog_unavailable' }, 503);
      }
    }));
    router.post('/api/git/worktrees', route(async (ctx) => {
      const directory = directoryOf(ctx);
      const created = await createWorktree(directory, await body(ctx));
      if (queue && (await queue.markWorktreeActive(created.path).catch(() => 'stale' as const)) !== 'active') {
        return json({
          code: 'message_queue_activation_pending',
          worktree: created,
          repair: { method: 'POST', path: '/api/git/worktrees/queue-activation', body: { projectDirectory: directory, directory: created.path } },
        }, 503);
      }
      return json(created);
    }));
    router.post('/api/git/worktrees/queue-activation', route(async (ctx) => {
      if (!queue) throw fail(501, 'message_queue_unavailable', 'Message queue service is not available');
      const input = await body(ctx);
      const projectDirectory = required(input.projectDirectory, 'projectDirectory');
      const directory = required(input.directory, 'directory');
      const known = await Promise.all((await worktrees(projectDirectory)).map((entry) => canonicalize(entry.path)));
      if (!known.includes(await canonicalize(directory))) return json({ code: 'worktree_activation_stale' }, 409);
      if ((await queue.markWorktreeActive(directory)) !== 'active') return json({ code: 'worktree_activation_stale' }, 409);
      return json({ directory, state: 'active' });
    }));
    remove('worktrees', removeWorktree);

    get('log', async (directory, ctx) => {
      const maxCount = clamp(Number.parseInt(ctx.query.get('maxCount') ?? '', 10) || 50, 1, 1000);
      const args = ['log', `--max-count=${maxCount}`, '--date=iso', '--pretty=format:%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%ad%x1f%s%x1f%D', '--shortstat'];
      if (ctx.query.get('all') === 'true') args.push('--all', '--topo-order');
      const from = text(ctx.query.get('from'));
      const to = text(ctx.query.get('to'));
      if (from || to) args.push(from ? `${ref(from, 'from')}..${ref(to || 'HEAD', 'to')}` : ref(to, 'to'));
      args.push('--');
      const file = text(ctx.query.get('file'));
      if (file) args.push(path.resolve(await repoRoot(directory), file));
      const result = await runGit(directory, args);
      if (result.code !== 0 && !/does not have any commits/.test(result.stderr)) throw fail(500, 'git_failed', result.stderr.trim());
      const all = parseLog(result.stdout);
      return { all, latest: all[0] ?? null, total: all.length };
    });
    get('commit-files', async (directory, ctx) => {
      const hash = commitHash(ctx.query.get('hash'));
      const statuses = new Map(
        (await git(directory, ['show', '--name-status', '--format=', hash])).split('\n').filter(Boolean).map((line) => {
          const parts = line.split('\t');
          return [parts.at(-1)!, parts[0]![0]!] as const;
        }),
      );
      const files = (await git(directory, ['show', '--numstat', '--format=', hash])).split('\n').filter(Boolean).map((line) => {
        const [insertions = '0', deletions = '0', ...rest] = line.split('\t');
        const filePath = rest.join('\t');
        const destination = filePath.replace(/\{.* => (.*?)\}/, '$1').replace(/^.* => /, '').replaceAll('//', '/');
        return {
          path: filePath,
          insertions: Number(insertions) || 0,
          deletions: Number(deletions) || 0,
          isBinary: insertions === '-',
          changeType: statuses.get(destination) ?? 'M',
        };
      });
      return { files };
    });
    get('commit-file-diff', async (directory, ctx) => {
      const hash = commitHash(ctx.query.get('hash'));
      const filePath = required(ctx.query.get('path'), 'path parameter');
      return present(filePath, await blob(directory, `${hash}^:${filePath}`), await blob(directory, `${hash}:${filePath}`));
    });
  };

  const diffSummary = (directory: string, staged: boolean) => Effect.runPromise(native.gitDiffSummary(directory, staged));

  return { status, diff, diffSummary, worktrees, primaryRoot, createWorktree, resolveIdentity, register };
}
