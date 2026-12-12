import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Octokit } from '@octokit/rest';
import type { GatewayConfigData } from '../../core/config.ts';
import type { GatewayRouter, GatewayWebSocket, RouteContext, WsHandler } from '../../core/router.ts';
import { localProjects, readJsonObject, writeFileAtomic, type LocalProject, type Settings, type SettingsStore } from '../config/settings-store.ts';
import { dialUpstreamSocket, type UpstreamSocket } from '../realtime/upstream-ws.ts';
import { expandPath, isWithin, MAX_SERVE_BYTES, mimeFor } from './fs-service.ts';
import { git, runGit } from './git-service.ts';
import { body, fail, isRecord, json, required, route, text, type Body } from './http.ts';

const MAX_WORKSPACE_PATHS = 24;
const MAX_ICON_BYTES = 5 * 1024 * 1024;
const PREVIEW_TTL_MS = 30 * 60 * 1000;
const PREVIEW_COOKIE = 'yuri_preview_token';

export const PREVIEW_SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
} as const;

const ICON_TYPES: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/svg+xml': 'svg', 'image/webp': 'webp', 'image/x-icon': 'ico',
};

export const projectIdFromPath = (projectPath: string) =>
  `path_${Buffer.from(projectPath.replace(/\\/g, '/').replace(/\/+$/, '') || projectPath, 'utf8').toString('base64url')}`;

/** Active PTY owner outside this process (NSH desktop host or a remote runtime). */
export type TerminalDelegate = (request: Request, pathname: string) => Promise<Response>;

export interface ProjectsDeps {
  readonly config: GatewayConfigData;
  readonly settings: SettingsStore;
  readonly terminalDelegate?: TerminalDelegate;
  readonly githubFactory?: (token: string) => Octokit;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly assertPreviewFileAllowed?: (canonicalPath: string) => Promise<void>;
}

interface PreviewTarget {
  id: string;
  token: string;
  expiresAt: number;
  origin: string | null;
  root: string | null;
}

export function createProjectsPreviewTerminal(deps: ProjectsDeps) {
  const { config, settings, now = Date.now } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const targets = new Map<string, PreviewTarget>();
  const githubAuthPath = path.join(config.dataDir, 'github-auth.json');
  const iconDirectory = path.join(config.dataDir, 'project-icons');

  // ---- projects ----

  const directory = async (value: unknown, name: string) => {
    const target = expandPath(required(value, name));
    const stats = await fsp.stat(target).catch(() => null);
    if (!stats?.isDirectory()) throw fail(400, 'validation_error', `Directory is unavailable: ${target}`);
    return target;
  };

  const directories = async (value: unknown) => {
    if (!Array.isArray(value) || value.length > MAX_WORKSPACE_PATHS) {
      throw fail(400, 'validation_error', `paths must be an array of at most ${MAX_WORKSPACE_PATHS} directories`);
    }
    return [...new Set(await Promise.all(value.map((entry) => directory(entry, 'paths'))))];
  };

  const register = async (input: Body) => {
    const label = input.label === undefined ? undefined : required(input.label, 'label').slice(0, 80);
    let paths: string[] | undefined;
    let primary: string;
    let id: string;
    const workspace = Array.isArray(input.paths)
      && (input.paths.length !== 1 || input.createWorkspace === true || input.workspace === true);
    if (workspace) {
      paths = await directories(input.paths);
      if (input.primaryPath !== undefined) {
        const chosen = await directory(input.primaryPath, 'primaryPath');
        if (!paths.includes(chosen)) throw fail(400, 'validation_error', 'primaryPath must be one of the workspace directories');
        paths = [chosen, ...paths.filter((entry) => entry !== chosen)];
      }
      if (!paths.length && !label) throw fail(400, 'validation_error', 'label is required for an empty workspace');
      const requestId = input.workspaceRequestId;
      if (requestId !== undefined && (typeof requestId !== 'string' || !/^[0-9a-f]{32}$/.test(requestId))) {
        throw fail(400, 'validation_error', 'Invalid workspace request ID');
      }
      id = `ws_${requestId ?? crypto.randomBytes(16).toString('hex')}`;
      primary = paths[0] ?? path.join(config.dataDir, 'workspaces', id);
      await fsp.mkdir(primary, { recursive: true });
    } else {
      primary = await directory(Array.isArray(input.paths) ? input.paths[0] : input.path, 'path');
      id = projectIdFromPath(primary);
    }
    let created = false;
    let project: LocalProject | undefined;
    const next = await settings.persist((current) => {
      const all = Array.isArray(current.projects) ? (current.projects as Settings[]) : [];
      project = localProjects(current).find((entry) => entry.id === id || (!paths && !entry.paths && entry.path === primary));
      if (project) return {};
      created = true;
      project = { id, path: primary, ...(paths ? { paths } : {}), ...(label ? { label } : {}), addedAt: now(), lastOpenedAt: now() };
      return {
        projects: input.prepend === true ? [project, ...all] : [...all, project],
        ...(input.activate === true ? { activeProjectId: project.id } : {}),
      };
    });
    return { project: project!, created, settings: next };
  };

  const updateProject = async (projectId: string, change: (project: LocalProject) => Promise<LocalProject> | LocalProject) => {
    let updated: LocalProject | undefined;
    const next = await settings.persist(async (current) => {
      const all = Array.isArray(current.projects) ? (current.projects as LocalProject[]) : [];
      const target = localProjects(current).find((entry) => entry.id === projectId);
      if (!target) throw fail(404, 'project_not_found', 'Project not found');
      updated = await change(target);
      return { projects: all.map((entry) => (entry === target ? updated : entry)) };
    });
    return { project: updated!, settings: next };
  };

  const metadata = (input: Body) =>
    Object.fromEntries(['label', 'icon', 'iconImage', 'iconBackground', 'color']
      .filter((key) => Object.hasOwn(input, key)).map((key) => [key, input[key]]));

  const updateWorkspace = (projectId: string, input: Body) =>
    updateProject(projectId, async (project) => {
      let paths = project.paths;
      const touchesPaths = ['paths', 'addPath', 'removePath', 'primaryPath'].some((key) => input[key] !== undefined);
      if (touchesPaths) {
        if (!Array.isArray(paths)) throw fail(400, 'validation_error', 'Project is not a workspace');
        if (input.paths !== undefined) paths = await directories(input.paths);
        if (input.addPath !== undefined) paths = await directories([...new Set([...paths, expandPath(required(input.addPath, 'addPath'))])]);
        if (input.removePath !== undefined) paths = paths.filter((entry) => entry !== expandPath(required(input.removePath, 'removePath')));
        if (input.primaryPath !== undefined) {
          const chosen = expandPath(required(input.primaryPath, 'primaryPath'));
          if (!paths.includes(chosen)) throw fail(400, 'validation_error', 'primaryPath must be one of the workspace directories');
          paths = [chosen, ...paths.filter((entry) => entry !== chosen)];
        }
      }
      return {
        ...project,
        ...(input.label !== undefined ? { label: required(input.label, 'label').slice(0, 80) } : {}),
        ...(touchesPaths ? { paths, path: paths![0] ?? path.join(config.dataDir, 'workspaces', project.id) } : {}),
      };
    });

  const iconBase = (projectId: string) => `project-${crypto.createHash('sha1').update(projectId).digest('hex')}`;
  const findIcon = async (projectId: string) => {
    for (const extension of Object.values(ICON_TYPES)) {
      const candidate = path.join(iconDirectory, `${iconBase(projectId)}.${extension}`);
      if (await fsp.stat(candidate).catch(() => null)) return candidate;
    }
    return null;
  };
  const removeIcons = async (projectId: string) => {
    for (const extension of Object.values(ICON_TYPES)) {
      await fsp.rm(path.join(iconDirectory, `${iconBase(projectId)}.${extension}`), { force: true });
    }
  };
  const saveIcon = async (projectId: string, mime: string, bytes: Buffer, source: 'custom' | 'auto') => {
    const extension = ICON_TYPES[mime];
    if (!extension) throw fail(400, 'validation_error', 'Unsupported icon type');
    if (!bytes.length || bytes.length > MAX_ICON_BYTES) throw fail(400, 'validation_error', 'Icon is empty or exceeds 5 MB');
    return updateProject(projectId, async (project) => {
      await removeIcons(projectId);
      await writeFileAtomic(path.join(iconDirectory, `${iconBase(projectId)}.${extension}`), bytes);
      return { ...project, iconImage: { mime, updatedAt: now(), source } };
    });
  };

  // ---- github ----

  const githubAccounts = async () => {
    const stored = await readJsonObject(githubAuthPath);
    return { accounts: Array.isArray(stored.accounts) ? stored.accounts.filter(isRecord) : [], active: text(stored.active) };
  };
  const saveGithub = (accounts: Body[], active: string) =>
    writeFileAtomic(githubAuthPath, JSON.stringify({ accounts, active }, null, 2), 0o600);

  const octokit = async () => {
    const { accounts, active } = await githubAccounts();
    const account = accounts.find((entry) => entry.id === active) ?? accounts[0];
    const token = text(account?.token);
    if (!token) throw fail(401, 'github_not_connected', 'GitHub account is not connected');
    return deps.githubFactory ? deps.githubFactory(token) : new Octokit({ auth: token });
  };

  const addGithubToken = async (token: string) => {
    const client = deps.githubFactory ? deps.githubFactory(token) : new Octokit({ auth: token });
    const { data } = await client.rest.users.getAuthenticated();
    const user = { login: data.login, id: data.id, avatarUrl: data.avatar_url, name: data.name, email: data.email };
    const { accounts } = await githubAccounts();
    const id = String(data.id);
    await saveGithub([...accounts.filter((entry) => entry.id !== id), { id, token, user }], id);
    return { connected: true, user };
  };

  const repository = async (ctx: RouteContext | null, input: Body = {}) => {
    const cwd = expandPath(required(input.directory ?? ctx?.query.get('directory'), 'directory'));
    const remote = text(input.remote ?? ctx?.query.get('remote')) || 'origin';
    if (remote.startsWith('-')) throw fail(400, 'validation_error', 'Invalid remote');
    const url = (await runGit(cwd, ['config', '--get', `remote.${remote}.url`])).stdout.trim();
    const match = /github\.com[:/]([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(url);
    if (!match) throw fail(400, 'not_a_github_repository', 'Directory has no GitHub remote');
    return { owner: match[1]!, repo: match[2]!, cwd };
  };

  const pullNumber = (value: unknown) => {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number <= 0) throw fail(400, 'validation_error', 'number is required');
    return number;
  };

  const githubReads = {
    'issues/list': async (input: Body, signal?: AbortSignal) => {
      const client = await octokit();
      const { owner, repo } = await repository(null, input);
      const page = Math.max(1, Number(input.page) || 1);
      const { data } = await client.rest.issues.listForRepo({ owner, repo, state: 'open', per_page: 50, page, ...(signal ? { request: { signal } } : {}) });
      return { connected: true, issues: data.filter((entry) => !entry.pull_request), page, hasMore: data.length === 50 };
    },
    'issues/get': async (input: Body, signal?: AbortSignal) => {
      const client = await octokit();
      const { owner, repo } = await repository(null, input);
      return { connected: true, issue: (await client.rest.issues.get({ owner, repo, issue_number: pullNumber(input.number), ...(signal ? { request: { signal } } : {}) })).data };
    },
    'issues/comments': async (input: Body, signal?: AbortSignal) => {
      const client = await octokit();
      const { owner, repo } = await repository(null, input);
      return { connected: true, comments: (await client.rest.issues.listComments({ owner, repo, issue_number: pullNumber(input.number), per_page: 100, ...(signal ? { request: { signal } } : {}) })).data };
    },
    'pulls/list': async (input: Body, signal?: AbortSignal) => {
      const client = await octokit();
      const { owner, repo } = await repository(null, input);
      const page = Math.max(1, Number(input.page) || 1);
      const { data } = await client.rest.pulls.list({ owner, repo, state: 'open', per_page: 50, page, ...(signal ? { request: { signal } } : {}) });
      return { connected: true, prs: data, page, hasMore: data.length === 50 };
    },
  };

  const readGithub = (endpoint: keyof typeof githubReads, input: Body, signal?: AbortSignal) => githubReads[endpoint](input, signal);

  const registerGithub = (router: GatewayRouter) => {
    const get = (pattern: string, handler: (ctx: RouteContext) => Promise<unknown>) =>
      router.get(`/api/github/${pattern}`, route(async (ctx) => json(await handler(ctx))));
    const post = (pattern: string, handler: (input: Body) => Promise<unknown>) =>
      router.post(`/api/github/${pattern}`, route(async (ctx) => json(await handler(await body(ctx)))));
    const publicAccounts = async () => {
      const { accounts, active } = await githubAccounts();
      return accounts.map((entry) => ({ id: entry.id, user: entry.user, current: entry.id === active }));
    };

    get('auth/status', async () => {
      const accounts = await publicAccounts();
      const current = accounts.find((entry) => entry.current) ?? accounts[0];
      return { connected: Boolean(current), user: current?.user, accounts };
    });
    post('auth/complete', async (input) => addGithubToken(required(input.token, 'token')));
    post('auth/gh-cli', async () => {
      const { execFile } = await import('node:child_process');
      const token = await new Promise<string>((resolve) => {
        execFile('gh', ['auth', 'token'], { timeout: 10_000 }, (error, stdout) => resolve(error ? '' : stdout.trim()));
      });
      if (!token) throw fail(404, 'gh_cli_unavailable', 'GitHub CLI credential is unavailable');
      return addGithubToken(token);
    });
    post('auth/start', async () => {
      throw fail(501, 'github_device_flow_unavailable', 'Device flow is not available; connect with GitHub CLI or a token');
    });
    post('auth/cancel', async () => ({ success: true }));
    post('auth/activate', async (input) => {
      const { accounts } = await githubAccounts();
      const id = required(input.accountId, 'accountId');
      if (!accounts.some((entry) => entry.id === id)) throw fail(404, 'account_not_found', 'Account not found');
      await saveGithub(accounts, id);
      return { connected: true, accounts: await publicAccounts() };
    });
    router.delete('/api/github/auth', route(async () => {
      const { accounts, active } = await githubAccounts();
      const remaining = accounts.filter((entry) => entry.id !== active);
      await saveGithub(remaining, text(remaining[0]?.id));
      return json({ removed: remaining.length !== accounts.length });
    }));
    get('me', async () => (await (await octokit()).rest.users.getAuthenticated()).data);

    get('pr/status', async (ctx) => {
      const client = await octokit();
      const { owner, repo, cwd } = await repository(ctx);
      const branch = text(ctx.query.get('branch')) || (await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
      const { data } = await client.rest.pulls.list({ owner, repo, head: `${owner}:${branch}`, state: 'all', per_page: 1 });
      return { connected: true, repo: { owner, repo }, branch, pr: data[0] ?? null };
    });
    post('pr/create', async (input) => {
      const client = await octokit();
      const { owner, repo } = await repository(null, input);
      return (await client.rest.pulls.create({
        owner, repo, title: required(input.title, 'title'), head: required(input.head, 'head'), base: required(input.base, 'base'),
        body: text(input.body), draft: input.draft === true,
      })).data;
    });
    post('pr/update', async (input) => {
      const client = await octokit();
      const { owner, repo } = await repository(null, input);
      return (await client.rest.pulls.update({
        owner, repo, pull_number: pullNumber(input.number),
        ...(typeof input.title === 'string' ? { title: input.title } : {}),
        ...(typeof input.body === 'string' ? { body: input.body } : {}),
      })).data;
    });
    post('pr/merge', async (input) => {
      const client = await octokit();
      const { owner, repo } = await repository(null, input);
      const method = input.method === 'squash' || input.method === 'rebase' ? input.method : 'merge';
      return (await client.rest.pulls.merge({ owner, repo, pull_number: pullNumber(input.number), merge_method: method })).data;
    });
    post('pr/ready', async (input) => {
      const client = await octokit();
      const { owner, repo } = await repository(null, input);
      const { data } = await client.rest.pulls.get({ owner, repo, pull_number: pullNumber(input.number) });
      await client.graphql('mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){clientMutationId}}', { id: data.node_id });
      return { ready: true };
    });
    get('repo/upstream', async (ctx) => {
      const client = await octokit();
      const { owner, repo } = await repository(ctx);
      const { data } = await client.rest.repos.get({ owner, repo });
      return { upstream: data.parent ? { owner: data.parent.owner.login, repo: data.parent.name, defaultBranch: data.parent.default_branch } : null };
    });
    get('repo/branches', async (ctx) => {
      const client = await octokit();
      const { owner, repo } = await repository(ctx);
      return { branches: (await client.rest.repos.listBranches({ owner, repo, per_page: 100 })).data.map((entry) => entry.name) };
    });
    for (const endpoint of Object.keys(githubReads) as (keyof typeof githubReads)[]) {
      get(endpoint, (ctx) => readGithub(endpoint, {
        directory: ctx.query.get('directory'), remote: ctx.query.get('remote'),
        number: ctx.query.get('number'), page: ctx.query.get('page'),
      }, ctx.request.signal));
    }
    get('pulls/context', async (ctx) => {
      const client = await octokit();
      const { owner, repo } = await repository(ctx);
      const pull_number = pullNumber(ctx.query.get('number'));
      const [pr, files, comments] = await Promise.all([
        client.rest.pulls.get({ owner, repo, pull_number }),
        client.rest.pulls.listFiles({ owner, repo, pull_number, per_page: 100 }),
        client.rest.issues.listComments({ owner, repo, issue_number: pull_number, per_page: 100 }),
      ]);
      return { connected: true, pr: pr.data, files: files.data, issueComments: comments.data };
    });
  };

  // ---- preview ----

  const cookieValue = (header: string | null, name: string) =>
    header?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1) ?? '';

  const activeTarget = (id: string | undefined) => {
    const target = targets.get(id ?? '');
    if (target && target.expiresAt <= now()) {
      targets.delete(target.id);
      return undefined;
    }
    return target;
  };

  const tokenMatches = (expected: string, actual: string) => {
    const expectedBuf = Buffer.from(expected, 'utf8');
    const actualBuf = Buffer.from(actual, 'utf8');
    return actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf);
  };

  const enforcePreviewFileBoundary = async (canonicalPath: string) => {
    if (deps.assertPreviewFileAllowed) {
      await deps.assertPreviewFileAllowed(canonicalPath);
      return;
    }
    // Fail closed against host dataDir secrets even when invoked standalone without fs-service
    const dataRoot = await fsp.realpath(config.dataDir).catch(() => path.resolve(config.dataDir));
    const caseFold = process.platform === 'darwin' || process.platform === 'win32';
    const rootCmp = caseFold ? dataRoot.toLowerCase() : dataRoot;
    const targetCmp = caseFold ? canonicalPath.toLowerCase() : canonicalPath;
    if (isWithin(rootCmp, targetCmp)) {
      throw fail(403, 'outside_workspace', 'Access to host private data directory is denied');
    }
  };

  const createPreviewTarget = async (input: Body) => {
    const ttl = Math.max(15_000, Math.min(PREVIEW_TTL_MS, Number(input.ttlMs) || PREVIEW_TTL_MS));
    const target: PreviewTarget = {
      id: crypto.randomBytes(12).toString('hex'),
      token: crypto.randomBytes(24).toString('base64url'),
      expiresAt: now() + ttl,
      origin: null,
      root: null,
    };
    let entryPath: string | undefined;
    if (input.kind === 'file') {
      target.root = await fsp.realpath(expandPath(required(input.directory, 'directory')));
      const entry = await fsp.realpath(expandPath(required(input.path, 'path')));
      await enforcePreviewFileBoundary(target.root);
      await enforcePreviewFileBoundary(entry);
      if (!isWithin(target.root, entry)) throw fail(403, 'outside_preview_root', 'File is outside the preview directory');
      entryPath = path.relative(target.root, entry).split(path.sep).map(encodeURIComponent).join('/');
    } else {
      const url = URL.canParse(text(input.url)) ? new URL(text(input.url)) : null;
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
        || !['localhost', '127.0.0.1', '0.0.0.0', '[::1]'].includes(url.hostname)) {
        throw fail(400, 'validation_error', 'Preview URL must be a loopback http(s) URL');
      }
      if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1';
      target.origin = url.origin;
    }
    for (const [id, entry] of targets) if (entry.expiresAt <= now()) targets.delete(id);
    targets.set(target.id, target);
    return { target, entryPath };
  };

  const proxy = async (ctx: RouteContext): Promise<Response> => {
    const target = activeTarget(ctx.params.id);
    if (!target) return json({ error: 'Preview target expired' }, 404, PREVIEW_SECURITY_HEADERS);
    const token = ctx.query.get(PREVIEW_COOKIE) || cookieValue(ctx.headers.get('cookie'), PREVIEW_COOKIE);
    const method = ctx.request.method;
    const prefix = `/api/preview/proxy/${target.id}`;
    let rest = ctx.url.pathname.slice(prefix.length) || '/';

    if (target.root) {
      // File envelope: /_file/:previewToken/:urlAuthToken/:relativePath keeps relative references working.
      const envelope = /^\/_file\/([^/]+)\/[^/]+\/(.*)$/.exec(rest);
      if (!tokenMatches(target.token, envelope?.[1] ?? token)) return json({ error: 'Preview token missing' }, 403, PREVIEW_SECURITY_HEADERS);
      if (method !== 'GET' && method !== 'HEAD') return json({ error: 'Method not allowed' }, 405, PREVIEW_SECURITY_HEADERS);
      const segments = (envelope?.[2] ?? rest.slice(1)).split('/').map((segment) => {
        let decoded: string;
        try {
          decoded = decodeURIComponent(segment);
        } catch {
          throw fail(400, 'validation_error', 'Invalid preview path encoding');
        }
        if (decoded === '..' || decoded === '.' || /[\\/\0]/.test(decoded)) throw fail(400, 'validation_error', 'Invalid preview path');
        return decoded;
      });
      let file = await fsp.realpath(path.join(target.root, ...segments));
      if ((await fsp.stat(file)).isDirectory()) file = await fsp.realpath(path.join(file, 'index.html'));
      if (!isWithin(target.root, file)) return json({ error: 'Access denied' }, 403, PREVIEW_SECURITY_HEADERS);
      await enforcePreviewFileBoundary(file);
      if ((await fsp.stat(file)).size > MAX_SERVE_BYTES) return json({ error: 'File too large' }, 413, PREVIEW_SECURITY_HEADERS);
      return new Response(method === 'HEAD' ? null : new Uint8Array(await fsp.readFile(file)), {
        headers: { 'Content-Type': mimeFor(file), ...PREVIEW_SECURITY_HEADERS },
      });
    }

    if (!tokenMatches(target.token, token)) return json({ error: 'Preview token missing' }, 403, PREVIEW_SECURITY_HEADERS);
    // Host cookies, bearer tokens and Yuri headers never reach the previewed server.
    const headers = new Headers();
    for (const [name, value] of ctx.headers) {
      if (['accept', 'accept-language', 'content-type', 'user-agent', 'range', 'if-range'].includes(name)) headers.set(name, value);
    }
    const query = new URLSearchParams(ctx.url.search);
    for (const key of [PREVIEW_COOKIE, 'yuri_url_token', 'yuri_client_token', 'oc_client_token']) query.delete(key);
    // Concatenation (not URL resolution) keeps `//host` paths on the registered origin.
    const upstreamUrl = `${target.origin}${rest}${query.size ? `?${query}` : ''}`;
    let upstream: Response;
    try {
      upstream = await fetchImpl(upstreamUrl, {
        method,
        headers,
        redirect: 'manual',
        signal: ctx.request.signal,
        ...(method === 'GET' || method === 'HEAD' ? {} : { body: await ctx.request.arrayBuffer() }),
      });
    } catch {
      return json({ error: 'Preview server is unreachable' }, 502, PREVIEW_SECURITY_HEADERS);
    }
    const result = new Headers(upstream.headers);
    for (const name of ['set-cookie', 'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'x-frame-options', 'etag', 'expires']) {
      result.delete(name);
    }
    for (const [name, value] of Object.entries(PREVIEW_SECURITY_HEADERS)) result.set(name, value);
    const location = result.get('location');
    if (location) {
      try {
        const next = new URL(location, upstreamUrl);
        if (next.origin === target.origin) result.set('location', `${prefix}${next.pathname}${next.search}${next.hash}`);
        else result.delete('location');
      } catch {
        result.delete('location');
      }
    }
    return new Response(upstream.body, { status: upstream.status, headers: result });
  };

  const ownedTarget = async (ctx: RouteContext) => {
    const input = await body(ctx);
    const target = activeTarget(ctx.params.id);
    if (target && !tokenMatches(target.token, text(input.previewToken))) throw fail(403, 'preview_token_missing', 'Preview token missing');
    return { input, target };
  };

  const registerRoutes = (router: GatewayRouter) => {
    router.get('/api/projects', route(async () => json({ projects: localProjects(await settings.read()) })));
    router.post('/api/projects', route(async (ctx) => {
      const result = await register({ ...(await body(ctx)), activate: false });
      return json({ project: result.project, created: result.created });
    }));
    router.patch('/api/projects/:id', route(async (ctx) => {
      const input = await body(ctx);
      if (input.paths !== undefined) {
        return json({ project: (await updateWorkspace(ctx.params.id!, { paths: input.paths })).project, pathsUpdated: true });
      }
      return json({ project: (await updateProject(ctx.params.id!, (project) => ({ ...project, ...metadata(input) }))).project });
    }));
    router.delete('/api/projects/:id', route(async (ctx) => {
      await settings.persist((current) => ({
        projects: (Array.isArray(current.projects) ? (current.projects as Settings[]) : []).filter((entry) => entry.id !== ctx.params.id || entry.hostId),
      }));
      await removeIcons(ctx.params.id!);
      return json({ success: true });
    }));
    router.post('/api/yuri/workspaces', route(async (ctx) => {
      const result = await register(await body(ctx));
      return json(result, result.created ? 201 : 200);
    }));
    router.patch('/api/yuri/workspaces/:projectId', route(async (ctx) => json(await updateWorkspace(ctx.params.projectId!, await body(ctx)))));

    router.get('/api/projects/:projectId/icon', route(async (ctx) => {
      const file = await findIcon(ctx.params.projectId!);
      if (!file) throw fail(404, 'icon_not_found', 'Project icon not found');
      return new Response(new Uint8Array(await fsp.readFile(file)), {
        headers: {
          'Content-Type': mimeFor(file),
          'Cache-Control': 'private, no-cache',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        },
      });
    }));
    router.put('/api/projects/:projectId/icon', route(async (ctx) => {
      const input = await body(ctx, 8 * 1024 * 1024);
      const match = /^data:([^;,]+);base64,(.+)$/s.exec(text(input.dataUrl));
      if (!match) throw fail(400, 'validation_error', 'dataUrl is required');
      return json(await saveIcon(ctx.params.projectId!, match[1]!, Buffer.from(match[2]!, 'base64'), 'custom'));
    }));
    router.delete('/api/projects/:projectId/icon', route(async (ctx) => {
      const result = await updateProject(ctx.params.projectId!, async ({ iconImage: _removed, ...project }) => {
        await removeIcons(project.id as string);
        return project as LocalProject;
      });
      return json(result);
    }));
    router.post('/api/projects/:projectId/icon/discover', route(async (ctx) => {
      const input = await body(ctx);
      const project = localProjects(await settings.read()).find((entry) => entry.id === ctx.params.projectId);
      if (!project) throw fail(404, 'project_not_found', 'Project not found');
      const current = project.iconImage as { source?: string } | undefined;
      if (current?.source === 'custom' && input.force !== true) return json({ project, skipped: true });
      const root = await fsp.realpath(project.path);
      for (const candidate of ['favicon.ico', 'favicon.png', 'favicon.svg', 'public/favicon.ico', 'public/favicon.png', 'public/favicon.svg', 'static/favicon.ico', 'app/favicon.ico']) {
        const file = await fsp.realpath(path.join(root, candidate)).catch(() => null);
        if (!file || !isWithin(root, file)) continue;
        return json(await saveIcon(project.id, mimeFor(file), await fsp.readFile(file), 'auto'));
      }
      throw fail(404, 'icon_not_found', 'No icon found in project');
    }));

    router.post('/api/opencode/directory', route(async (ctx) => {
      const target = await directory((await body(ctx)).path, 'path');
      const result = await register({ path: target });
      const next = await settings.persist({ activeProjectId: result.project.id, lastDirectory: target });
      return json({ success: true, restarted: false, path: target, settings: { projects: next.projects, activeProjectId: next.activeProjectId } });
    }));

    registerGithub(router);

    router.post('/api/preview/targets', route(async (ctx) => {
      const { target, entryPath } = await createPreviewTarget(await body(ctx));
      const base = `/api/preview/proxy/${target.id}`;
      const maxAge = Math.round((target.expiresAt - now()) / 1000);
      return json(
        {
          id: target.id,
          proxyBasePath: base,
          previewToken: target.token,
          expiresAt: target.expiresAt,
          ...(entryPath !== undefined ? { kind: 'file', entryPath } : {}),
        },
        200,
        {
          'Cache-Control': 'no-store',
          'Set-Cookie': `${PREVIEW_COOKIE}=${target.token}; Path=${base}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`,
        },
      );
    }));
    router.post('/api/preview/targets/:id/extend', route(async (ctx) => {
      const { input, target } = await ownedTarget(ctx);
      if (!target) throw fail(404, 'preview_expired', 'Preview target expired');
      const ttl = Math.max(15_000, Math.min(PREVIEW_TTL_MS, Number(input.ttlMs) || PREVIEW_TTL_MS));
      target.expiresAt = Math.max(target.expiresAt, now() + ttl);
      return json({ id: target.id, expiresAt: target.expiresAt }, 200, { 'Cache-Control': 'no-store' });
    }));
    router.delete('/api/preview/targets/:id', route(async (ctx) => {
      const { target } = await ownedTarget(ctx);
      if (target) targets.delete(target.id);
      return new Response(null, { status: 204 });
    }));
    const proxyRoute = route(proxy);
    router.all('/api/preview/proxy/:id', proxyRoute);
    router.all('/api/preview/proxy/:id/*', proxyRoute);

    interface PreviewWsBridge {
      upstream: UpstreamSocket | null;
      opened: boolean;
      closed: boolean;
      pending: Array<string | Uint8Array>;
      pendingBytes: number;
      teardown: (code?: number, reason?: string) => void;
    }

    const resolvePreviewWsTarget = (ctx: RouteContext) => {
      if (ctx.url.pathname.includes('/_file/')) return { status: 403, reason: 'Forbidden' } as const;
      const target = activeTarget(ctx.params.id);
      if (!target) return { status: 404, reason: 'Not Found' } as const;
      if (target.root || !target.origin) return { status: 403, reason: 'Forbidden' } as const;
      const token = ctx.query.get(PREVIEW_COOKIE) || cookieValue(ctx.headers.get('cookie'), PREVIEW_COOKIE);
      if (!tokenMatches(target.token, token)) return { status: 403, reason: 'Forbidden' } as const;
      return { target, origin: target.origin } as const;
    };

    const previewWsHandler: WsHandler = {
      authorize: (ctx) => {
        const res = resolvePreviewWsTarget(ctx);
        return 'target' in res ? null : res;
      },
      open(ws: GatewayWebSocket, ctx: RouteContext) {
        const res = resolvePreviewWsTarget(ctx);
        if (!('target' in res) || !res.target) {
          ws.close(1008, 'reason' in res ? res.reason : 'Forbidden');
          return;
        }
        const { target, origin } = res;
        const prefix = `/api/preview/proxy/${target.id}`;
        const rest = ctx.url.pathname.slice(prefix.length) || '/';
        const query = new URLSearchParams(ctx.url.search);
        for (const key of [PREVIEW_COOKIE, 'yuri_url_token', 'yuri_client_token', 'oc_client_token']) query.delete(key);
        const wsOrigin = origin.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
        const upstreamUrl = `${wsOrigin}${rest}${query.size ? `?${query}` : ''}`;
        const rawProtocols = ctx.headers.get('sec-websocket-protocol');
        const protocols = rawProtocols
          ? rawProtocols.split(',').map((entry) => entry.trim()).filter(Boolean)
          : undefined;
        const bridge: PreviewWsBridge = {
          upstream: null,
          opened: false,
          closed: false,
          pending: [],
          pendingBytes: 0,
          teardown(code = 1000, reason = '') {
            if (bridge.closed) return;
            bridge.closed = true;
            bridge.pending = [];
            bridge.pendingBytes = 0;
            const upstream = bridge.upstream;
            bridge.upstream = null;
            try {
              upstream?.close(code, reason);
            } catch {
              // ignore
            }
            try {
              ws.close(code, reason);
            } catch {
              // ignore
            }
          },
        };
        ws.data.previewWsBridge = bridge;
        try {
          bridge.upstream = dialUpstreamSocket(
            upstreamUrl,
            { headers: { origin }, protocols },
            {
              open: () => {
                if (bridge.closed) return;
                bridge.opened = true;
                const queued = bridge.pending;
                bridge.pending = [];
                bridge.pendingBytes = 0;
                for (const frame of queued) {
                  if (bridge.closed || !bridge.upstream?.isOpen()) break;
                  bridge.upstream.send(frame);
                }
              },
              message: (data) => {
                if (bridge.closed) return;
                ws.send(data);
              },
              close: (code, reason) => bridge.teardown(code || 1000, reason),
            },
          );
        } catch {
          bridge.teardown(1011, 'preview_ws_dial_failed');
        }
      },
      message(ws, data) {
        const bridge = ws.data.previewWsBridge as PreviewWsBridge | undefined;
        if (!bridge || bridge.closed) return;
        if (bridge.opened && bridge.upstream?.isOpen()) {
          bridge.upstream.send(data);
          return;
        }
        const size = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength;
        if (bridge.pending.length >= 256 || bridge.pendingBytes + size > 1024 * 1024) {
          bridge.teardown(1009, 'backpressure');
          return;
        }
        bridge.pendingBytes += size;
        bridge.pending.push(typeof data === 'string' ? data : data.slice());
      },
      close(ws, code, reason) {
        const bridge = ws.data.previewWsBridge as PreviewWsBridge | undefined;
        bridge?.teardown(code || 1000, reason);
      },
    };
    router.ws('/api/preview/proxy/:id', previewWsHandler);
    router.ws('/api/preview/proxy/:id/*', previewWsHandler);

    if (deps.terminalDelegate) {
      const delegate = deps.terminalDelegate;
      router.all(
        '/api/terminal/*',
        route(async (ctx) => delegate(ctx.request, ctx.url.pathname)),
      );
    }
  };

  return { register: registerRoutes, registerProject: register, readGithub };
}
