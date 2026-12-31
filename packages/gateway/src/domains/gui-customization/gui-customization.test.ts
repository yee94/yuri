import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayRouter } from '../../core/router.ts';
import { runRemoteProjectOperation } from './projects-remote.ts';
import { openSqliteDb, type SqliteDb } from '../../core/sqlite.ts';
import { createSettingsStore } from '../config/settings-store.ts';
import { createSessionIndex } from '../sessions/session-index.ts';
import { createSessionMetadata } from '../sessions/metadata-and-folders.ts';
import { createProjectsPreviewTerminal } from '../workspace/projects-preview-terminal.ts';
import { buildGatewayConfig } from '../../core/config.ts';
import {
  authorizeSkillRequest,
  createCustomizationSkillInstaller,
  createProjectSessionLifecycle,
  isBoundSkillCaller,
  parseSkillCaller,
  PROJECTS_SKILL_PATH,
  registerCustomizationSessionSkill,
  registerGuiCustomizationRoutes,
  registerRemoteConnectionsSkill,
  REMOTE_CONNECTIONS_SKILL_PATH,
  resolveHostOrigin,
  type RemoteHostGatewayLike,
  type SkillSessionClient,
} from './index.ts';
import {
  installYuriOpenCodeSkill,
  readScheduledTaskSkillReference,
  readYuriGuiSkillDefinition,
  readYuriSkillDefinition,
  YURI_GUI_SKILL_ID,
  YURI_SKILL_ID,
} from './session-skill.ts';

it('bounds discovery, retains host order and reports unavailable Relay pairings without leaking errors', async () => {
  const hosts = Array.from({ length: 9 }, (_, i) => ({ id: String(i), name: `Box ${i}`, source: 'relay' }));
  let active = 0, peak = 0;
  const release = vi.fn();
  const result = await runRemoteProjectOperation({
    supported: true,
    list: async () => ({ supported: true, hubId: 'hub', hosts, projects: [] }),
    acquireTask: async hostId => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, hostId === '0' ? 10 : 0));
      active--;
      if (hostId === '1') throw Object.assign(new Error('internal details'), { code: 'remote_authorization_required' });
      return { target: { hubId: 'hub', hostId, instanceId: `i${hostId}` }, release, request: vi.fn(), json: vi.fn() };
    },
  }, 'remote-hosts', {});
  expect(peak).toBe(4);
  expect(result.complete).toBe(false);
  expect(result.failed).toEqual([{ hostId: '1', name: 'Box 1', source: 'relay', code: 'remote_authorization_required' }]);
  expect(result.hosts).toMatchObject(hosts.filter(h => h.id !== '1').map(h => ({ name: h.name, target: { hostId: h.id } })));
  expect(release).toHaveBeenCalledTimes(8);
});

function runCommand(command: string, input?: unknown): Promise<{ code: number | null; stdout: string; stderr: string; value: any }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      const raw = code === 0 ? stdout : stderr;
      try {
        resolve({ code, stdout, stderr, value: JSON.parse(raw) });
      } catch (error) {
        reject(new Error(`Failed to parse CLI output (code=${code}): stdout=${stdout} stderr=${stderr} (${String(error)})`));
      }
    });
    child.stdin.end(input === undefined ? '' : JSON.stringify(input));
  });
}

async function startRouterHttpServer(
  router: GatewayRouter,
  peerIps: WeakMap<Request, string>,
  host = '127.0.0.1',
): Promise<{ server: http.Server; origin: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const hostStr = host === '::1' ? `[::1]:${port}` : `127.0.0.1:${port}`;
      const url = `http://${hostStr}${req.url ?? '/'}`;
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(key, value);
        else if (Array.isArray(value)) headers.set(key, value.join(', '));
      }
      const method = (req.method ?? 'GET').toUpperCase();
      const body = method === 'GET' || method === 'HEAD' ? undefined : Buffer.concat(chunks);
      const webReq = new Request(url, { method, headers, body });
      if (req.socket.remoteAddress) peerIps.set(webReq, req.socket.remoteAddress);
      Effect.runPromise(router.handle(webReq))
        .then(async (webRes) => {
          const outHeaders: Record<string, string> = {};
          webRes.headers.forEach((v, k) => { outHeaders[k] = v; });
          res.writeHead(webRes.status, outHeaders);
          const buf = Buffer.from(await webRes.arrayBuffer());
          res.end(buf);
        })
        .catch(() => {
          res.writeHead(500);
          res.end(JSON.stringify({ error: 'Internal Server Error' }));
        });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const origin = host === '::1' ? `http://[::1]:${port}` : `http://127.0.0.1:${port}`;
  return {
    server,
    origin,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('gui-customization session-skills', () => {
  let root: string;
  let workspaceA: string;
  let workspaceB: string;
  let registrationFile: string;
  let password: string;
  let basicAuth: Record<string, string>;
  let upstreamOrigin: string;
  let peerIps: WeakMap<Request, string>;
  let router: GatewayRouter;
  let httpServer: { server: http.Server; origin: string; close: () => Promise<void> } | null;
  let sessions: Map<string, Record<string, unknown>>;
  let instructions: Map<string, string>;
  let mockClient: SkillSessionClient;
  let remoteGateway: RemoteHostGatewayLike;
  let remoteLeaseRequest: ReturnType<typeof vi.fn<(routePath: string, init?: RequestInit) => Promise<Response>>>;
  let remoteLeaseJson: ReturnType<typeof vi.fn<(routePath: string, init?: RequestInit) => Promise<any>>>;
  let remoteLeaseRelease: ReturnType<typeof vi.fn<() => void>>;
  let remoteConnectionsAdapter: {
    list: ReturnType<typeof vi.fn<(input?: Record<string, unknown>) => Promise<unknown>>>;
    setup: ReturnType<typeof vi.fn<(input: { id?: string; sshCommand?: string; nickname?: string }) => Promise<unknown>>>;
    pair: ReturnType<typeof vi.fn<(input: { id?: string; relayUrl?: string; label?: string }) => Promise<unknown>>>;
  };
  let sqliteDb: SqliteDb | null;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-gui-skill-'));
    workspaceA = await fs.realpath(await fs.mkdtemp(path.join(root, 'proj-a-')));
    workspaceB = await fs.realpath(await fs.mkdtemp(path.join(root, 'proj-b-')));
    password = randomUUID();
    basicAuth = { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` };
    upstreamOrigin = 'http://127.0.0.1:4096';
    registrationFile = path.join(root, 'service.json');
    await fs.writeFile(registrationFile, JSON.stringify({ url: upstreamOrigin, password }), { mode: 0o600 });

    peerIps = new WeakMap();
    router = new GatewayRouter();
    httpServer = null;

    sessions = new Map();
    instructions = new Map();
    const now = Date.now();
    sessions.set('ses_active1', {
      id: 'ses_active1',
      title: 'Local Active Task',
      location: { directory: workspaceA },
      directory: workspaceA,
      time: { created: now - 10_000, updated: now - 5_000 },
      metadata: { yuri: { titleRefresh: { activityUpdatedAt: now - 5_000 } } },
    });

    mockClient = {
      session: {
        get: vi.fn(async ({ sessionID }) => {
          const hit = sessions.get(sessionID);
          if (!hit) throw Object.assign(new Error('Not found'), { status: 404 });
          return hit;
        }),
        create: vi.fn(async (input) => {
          const id = (typeof input.id === 'string' && input.id) || `ses_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
          const record = { ...input, id };
          sessions.set(id, record);
          return record;
        }),
        remove: vi.fn(async ({ sessionID }) => {
          sessions.delete(sessionID);
        }),
        move: vi.fn(async ({ sessionID, directory }) => {
          const hit = sessions.get(sessionID);
          if (!hit) throw Object.assign(new Error('not found'), { status: 404 });
          sessions.set(sessionID, { ...hit, directory, location: { directory } });
        }),
        import: vi.fn(async (transfer) => {
          const info = transfer.info as Record<string, unknown>;
          const record = { ...info, location: transfer.location };
          sessions.set(String(info.id), record);
          return record;
        }),
        instructions: {
          entry: {
            put: vi.fn(async ({ sessionID, key, value }) => {
              instructions.set(`${sessionID}:${key}`, value);
            }),
            remove: vi.fn(async ({ sessionID, key }) => {
              instructions.delete(`${sessionID}:${key}`);
            }),
          },
        },
      },
    };

    const config = buildGatewayConfig({ dataDir: root });
    const settingsStore = createSettingsStore(config);
    await settingsStore.persist({ secret: 'top-secret-never-leak', projects: [] });
    const projectsManager = createProjectsPreviewTerminal({ config, settings: settingsStore });

    sqliteDb = await openSqliteDb(path.join(root, 'index.sqlite'));
    const upstreamFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const match = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
      if (match && req.method === 'GET') {
        const hit = sessions.get(decodeURIComponent(match[1]!));
        if (!hit) return Response.json({ error: 'not found' }, { status: 404 });
        return Response.json({ data: hit });
      }
      if (match && req.method === 'PATCH') {
        const id = decodeURIComponent(match[1]!);
        const hit = sessions.get(id);
        if (!hit) return Response.json({ error: 'not found' }, { status: 404 });
        const patch = (await req.json()) as Record<string, unknown>;
        const updated = { ...hit, ...patch };
        sessions.set(id, updated);
        return new Response(null, { status: 204 });
      }
      return Response.json({ data: [] });
    }) as typeof fetch;

    const upstream = { apiBaseUrl: () => 'http://127.0.0.1:4096', fetch: upstreamFetch };
    const sessionMetadata = createSessionMetadata({ dataDir: root, upstream, db: sqliteDb });
    const sessionIndex = createSessionIndex({
      db: sqliteDb,
      upstream,
      projectSession: sessionMetadata.project,
    });
    // Establish settle baseline before inserting an active session.
    sessionIndex.snapshot();
    sessions.set('ses_active1', {
      ...sessions.get('ses_active1')!,
      time: { created: Date.now() + 1_000, updated: Date.now() + 1_000 },
      metadata: { yuri: { titleRefresh: { activityUpdatedAt: Date.now() + 1_000 } } },
    });
    sessionIndex.upsert(sessions.get('ses_active1')!);

    const remoteTarget = { hubId: 'hub_1', hostId: 'host_build', instanceId: 'inst_build' };
    const remoteSession = {
      id: 'ses_remote1',
      title: 'Remote Build',
      location: { directory: '/remote/repo' },
      time: { created: now - 2_000, updated: now - 1_000 },
    };
    remoteLeaseRequest = vi.fn<(routePath: string, init?: RequestInit) => Promise<Response>>(async (routePath: string, init?: RequestInit) => {
      const url = new URL(routePath, 'http://remote.invalid');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/session' && method === 'GET') {
        return Response.json({ data: [remoteSession], cursor: { next: null } });
      }
      if (url.pathname === '/api/session' && method === 'POST') {
        const createdBody = JSON.parse(Buffer.from(init?.body as ArrayBuffer).toString('utf8'));
        return Response.json({ data: { ...remoteSession, id: createdBody.id, title: createdBody.title ?? '' } });
      }
      if (url.pathname === '/api/session/ses_remote1' && method === 'GET') {
        return Response.json({ data: remoteSession });
      }
      if (url.pathname === '/api/session/ses_remote1/prompt' && method === 'POST') {
        return Response.json({ data: { ok: true } });
      }
      return Response.json({ data: {} });
    });
    remoteLeaseJson = vi.fn<(routePath: string, init?: RequestInit) => Promise<any>>(async (routePath: string, _init?: RequestInit) => {
      if (routePath.includes('/archive')) {
        return { session: { id: 'ses_remote1' }, index: { ok: true } };
      }
      return { messages: [{ id: 'm1', role: 'user', text: 'hello' }], complete: true };
    });
    remoteLeaseRelease = vi.fn<() => void>();
    remoteGateway = {
      supported: true,
      hubId: 'hub_1',
      instanceFor: (hostId) => (hostId === 'host_build' ? 'inst_build' : undefined),
      list: vi.fn(async () => ({
        supported: true,
        hubId: 'hub_1',
        hosts: [{ id: 'host_build', name: 'Build Machine', source: 'ssh' }],
        projects: [{ id: 'rp_1', hostId: 'host_build', path: '/remote/repo', label: 'Remote Repo' }],
      })),
      acquireTask: vi.fn(async () => ({
        target: remoteTarget,
        request: remoteLeaseRequest,
        json: remoteLeaseJson,
        release: remoteLeaseRelease,
      })),
      listRemoteProjects: vi.fn(async () => ({
        projects: [
          {
            remoteProjectId: 'ws_remote_multi',
            path: '/remote/app',
            paths: ['/remote/app', '/remote/lib'],
            label: 'Remote Multi',
            alreadyAdded: false,
          },
          {
            remoteProjectId: 'path_L3JlbW90ZS9yZXBv',
            path: '/remote/repo',
            label: 'Remote Repo',
            alreadyAdded: true,
            hubProjectId: 'rp_1',
          },
        ],
        target: remoteTarget,
      })),
      registerProject: vi.fn(async (_hostId, input) => {
        if ('remoteProjectId' in input) {
          if (input.remoteProjectId === 'ws_missing') {
            throw Object.assign(new Error('project_not_found'), { code: 'project_not_found', status: 404 });
          }
          return {
            project: {
              id: 'rp_multi',
              path: '/remote/app',
              paths: ['/remote/app', '/remote/lib'],
              remoteProjectId: input.remoteProjectId,
              label: 'Remote Multi',
            },
            created: true,
          };
        }
        if ('paths' in input) {
          return {
            project: {
              id: 'rp_new_ws',
              path: input.primaryPath ?? input.paths[0],
              paths: [...input.paths],
              remoteProjectId: 'ws_created_1',
              label: input.label,
            },
            created: true,
          };
        }
        return {
          project: { id: 'rp_new', path: input.path, label: input.label },
          created: true,
        };
      }),
      summaries: vi.fn(() => ({
        stale: false,
        pinnedSessionIds: [],
        directories: [
          {
            directory: '/remote/repo',
            sessions: [
              {
                id: 'ses_remote1',
                title: 'Remote Build',
                time: { created: now - 2_000, updated: now - 1_000 },
                metadata: { yuri: { titleRefresh: { activityUpdatedAt: now - 1_000 } } },
              },
            ],
          },
        ],
      })),
    };

    remoteConnectionsAdapter = {
      list: vi.fn<(input?: Record<string, unknown>) => Promise<unknown>>(async () => ({ instances: [{ id: 'ssh_1', phase: 'ready', running: false }] })),
      setup: vi.fn<(input: { id?: string; sshCommand?: string; nickname?: string }) => Promise<unknown>>(async (input) => ({ id: input.id ?? 'ssh_new', running: true })),
      pair: vi.fn<(input: { id?: string; relayUrl?: string; label?: string }) => Promise<unknown>>(async () => ({ url: 'yuri://connect?v=2&p=fixture', expiresAt: '2099-01-01T00:00:00Z' })),
    };

    const lifecycle = createProjectSessionLifecycle({
      sessionIndexService: sessionIndex,
      sessionMetadata,
      createClient: () => mockClient,
      readProjects: async () => {
        const saved = (await settingsStore.read()) as { projects?: Array<{ id: string; path: string; paths?: string[]; label?: string }> };
        return Array.isArray(saved.projects) ? saved.projects : [];
      },
    });

    registerGuiCustomizationRoutes(router, {
      yuriDataDir: root,
      createClient: () => mockClient,
      getAuthHeaders: () => basicAuth,
      getClientIp: (req) => peerIps.get(req),
      hasAssistant: (id) => id === 'ast_live',
      readSettingsFromDiskStrict: () => settingsStore.read(),
      registerProject: async (input) => {
        const res = await projectsManager.registerProject(input);
        return { project: res.project, created: res.created };
      },
      updateProject: async (input) => {
        const projectId = String(input.projectId);
        // Mirror legacy update semantics (label + addPath/removePath/paths/primaryPath)
        const res = await settingsStore.persist(async (current) => {
          const all = Array.isArray(current.projects) ? (current.projects as Array<Record<string, unknown>>) : [];
          const existing = all.find((p) => p.id === projectId);
          if (!existing) throw Object.assign(new Error('not found'), { code: 'not_found' });
          const currentPaths = Array.isArray(existing.paths) ? [...(existing.paths as string[])] : [String(existing.path)];
          let nextPaths = currentPaths;
          if (typeof input.addPath === 'string') {
            const resolved = await fs.realpath(input.addPath);
            nextPaths = [...new Set([...currentPaths, resolved])];
          }
          const updated = {
            ...existing,
            paths: nextPaths,
            path: nextPaths[0] ?? existing.path,
            ...(input.label !== undefined ? { label: input.label } : {}),
          };
          return { projects: all.map((p) => (p.id === projectId ? updated : p)) };
        });
        const updated = (res.projects as Array<Record<string, unknown>>).find((p) => p.id === projectId)!;
        return { project: updated as { id: string; path: string; paths?: string[]; label?: string } };
      },
      removeProject: async (input) => {
        const projectId = String(input.projectId);
        let found = false;
        await settingsStore.persist((current) => {
          const all = Array.isArray(current.projects) ? (current.projects as Array<Record<string, unknown>>) : [];
          found = all.some((p) => p.id === projectId);
          if (!found) throw Object.assign(new Error('not found'), { code: 'not_found' });
          return { projects: all.filter((p) => p.id !== projectId) };
        });
      },
      remoteHostGateway: remoteGateway,
      sessionLifecycle: lifecycle,
      onImported: (session) => sessionIndex.upsert(session),
      adapter: remoteConnectionsAdapter,
    });

    httpServer = await startRouterHttpServer(router, peerIps);
    sessions.set('ses_bound', {
      id: 'ses_bound',
      location: { directory: workspaceA },
      metadata: { yuri: { scheduledTaskSkill: { hostOrigin: httpServer.origin } } },
    });
  });

  afterEach(async () => {
    if (httpServer) await httpServer.close();
    sqliteDb?.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('validates skill callers, IPv4/IPv6 loopback origins, and fail-closed auth', async () => {
    expect(parseSkillCaller({ sessionID: 'ses_1' })).toEqual({ kind: 'session', id: 'ses_1' });
    expect(parseSkillCaller({ assistantID: 'ast_1' })).toEqual({ kind: 'assistant', id: 'ast_1' });
    expect(parseSkillCaller({ sessionID: 'ses_1', assistantID: 'ast_1' })).toBeNull();
    expect(parseSkillCaller({})).toBeNull();
    expect(parseSkillCaller({ sessionID: '' })).toBeNull();

    const ipv6Req = new Request('http://[::1]:4321/api/yuri/session-skills/projects', { method: 'POST' });
    expect(resolveHostOrigin(ipv6Req)).toBe('http://[::1]:4321');
    sessions.set('ses_v6', {
      id: 'ses_v6',
      metadata: { yuri: { scheduledTaskSkill: { hostOrigin: 'http://[::1]:4321' } } },
    });
    expect(await isBoundSkillCaller(ipv6Req, { kind: 'session', id: 'ses_v6' }, { createClient: () => mockClient })).toBe(true);
    expect(await isBoundSkillCaller(new Request('http://127.0.0.1:4321/api/yuri/session-skills/projects', { method: 'POST' }), { kind: 'session', id: 'ses_v6' }, { createClient: () => mockClient })).toBe(false);

    // Fail-closed auth without credentials
    const ctxBase = {
      request: ipv6Req,
      url: new URL(ipv6Req.url),
      params: {},
      query: new URLSearchParams(),
      headers: ipv6Req.headers,
    };
    expect(await authorizeSkillRequest(ctxBase, {})).toBe(false);

    // Rejects browser Origin header
    const withOrigin = new Request('http://127.0.0.1:4321/api/yuri/session-skills/projects', {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:5173', ...basicAuth },
    });
    expect(
      await authorizeSkillRequest(
        { request: withOrigin, url: new URL(withOrigin.url), params: {}, query: new URLSearchParams(), headers: withOrigin.headers },
        { getAuthHeaders: () => basicAuth },
      ),
    ).toBe(false);

    // Accepts custom verifyCallerAuth callback
    const tokenReq = new Request('http://127.0.0.1:4321/api/yuri/session-skills/projects', {
      method: 'POST',
      headers: { 'x-yuri-skill-token': 'local-secret' },
    });
    expect(
      await authorizeSkillRequest(
        { request: tokenReq, url: new URL(tokenReq.url), params: {}, query: new URLSearchParams(), headers: tokenReq.headers },
        { verifyCallerAuth: (ctx) => ctx.headers.get('x-yuri-skill-token') === 'local-secret' },
      ),
    ).toBe(true);
  });

  it('stages skill files, formats assistant commands without leaking secrets, and injects session instructions', async () => {
    const installer = createCustomizationSkillInstaller({ yuriDataDir: root });
    const unbound = await installer.resolve({ sessionID: 'ses_bound' });
    expect(unbound.file).toContain('yuri-customization-');
    expect(unbound.projectsCommand).toBeNull();
    expect(unbound.remoteCommand).toBeNull();
    expect(await fs.readFile(unbound.file!, 'utf8')).toContain(`name: ${YURI_SKILL_ID}`);
    expect(await fs.readFile(path.join(path.dirname(unbound.file!), 'references/projects.md'), 'utf8')).toContain('# Projects');

    const skillToken = 'gateway-loopback-secret-value';
    const assistantSkill = await installer.resolveForAssistant('ast_live', {
      hostOrigin: httpServer!.origin,
      authHeaders: { 'X-Yuri-Skill-Token': skillToken },
      hasRemoteConnections: true,
    });
    expect(assistantSkill.projectsCommand).toBeTruthy();
    expect(assistantSkill.remoteCommand).toBeTruthy();
    // Credentials must NEVER appear in formatted commands!
    expect(assistantSkill.projectsCommand).not.toContain(skillToken);
    expect(assistantSkill.remoteCommand).not.toContain(skillToken);
    expect(assistantSkill.file).not.toBe(unbound.file);

    await installer.injectSessionInstructions(mockClient, 'ses_bound', {
      projectBinding: { hostOrigin: httpServer!.origin, upstreamOrigin, registrationFile },
    });
    const entry = instructions.get('ses_bound:yuri.customization');
    expect(entry).toContain(`skill({"id":"${YURI_SKILL_ID}"})`);
    expect(entry).toContain(`skill({"id":"${YURI_GUI_SKILL_ID}"})`);
    expect(entry).toContain(path.join(root, 'runtime', 'opencode', 'skills'));
    expect(entry).not.toContain('SKILL.md');
    expect(entry).toContain('Bound project helper:');
    expect(entry).toContain('move-session');
    expect(entry).toContain('No bound SSH/Relay command is provided.');
    expect(entry).not.toContain(password);
    // Both operations and GUI skills are staged in Yuri's private runtime skills path even without global install.
    expect(await fs.readFile(path.join(root, 'runtime', 'opencode', 'skills', YURI_SKILL_ID, 'SKILL.md'), 'utf8')).toContain(`name: ${YURI_SKILL_ID}`);
    expect(await fs.readFile(path.join(root, 'runtime', 'opencode', 'skills', YURI_GUI_SKILL_ID, 'SKILL.md'), 'utf8')).toContain(`name: ${YURI_GUI_SKILL_ID}`);
  });

  it('installs both built-in skills in native OpenCode layout, prunes stale refs, and preserves user-owned definitions', async () => {
    const skillsRoot = path.join(root, 'opencode', 'skills');
    await Promise.all([installYuriOpenCodeSkill(skillsRoot), installYuriOpenCodeSkill(skillsRoot)]);
    const opsDirectory = path.join(skillsRoot, YURI_SKILL_ID);
    const guiDirectory = path.join(skillsRoot, YURI_GUI_SKILL_ID);
    const [opsDef, guiDef] = await Promise.all([readYuriSkillDefinition(), readYuriGuiSkillDefinition()]);
    expect(await fs.readFile(path.join(opsDirectory, 'SKILL.md'), 'utf8')).toBe(await fs.readFile(opsDef.path, 'utf8'));
    expect(await fs.readFile(path.join(opsDirectory, 'references', 'scheduled-tasks.md'), 'utf8')).toBe(await readScheduledTaskSkillReference());
    expect(await fs.readFile(path.join(guiDirectory, 'SKILL.md'), 'utf8')).toBe(await fs.readFile(guiDef.path, 'utf8'));
    expect(await fs.readFile(path.join(guiDirectory, 'references', 'gui-api.md'), 'utf8')).toContain('Client support matrix');
    expect((await fs.readdir(skillsRoot)).sort()).toEqual([YURI_SKILL_ID, YURI_GUI_SKILL_ID].sort());

    // Upgrade prunes stale references and retires Yuri-managed legacy directories without touching user-owned ones.
    const staleLegacyRef = path.join(opsDirectory, 'references', 'gui-api.md');
    await fs.writeFile(staleLegacyRef, '# Stale legacy reference\n');
    const legacyManagedDir = path.join(skillsRoot, 'yuri-customization');
    await fs.mkdir(legacyManagedDir, { recursive: true });
    await fs.writeFile(path.join(legacyManagedDir, '.yuri-managed'), 'yuri-customization\n');
    await fs.writeFile(path.join(legacyManagedDir, 'SKILL.md'), '# Legacy managed\n');
    await installYuriOpenCodeSkill(skillsRoot);
    await expect(fs.access(staleLegacyRef)).rejects.toThrow();
    await expect(fs.access(legacyManagedDir)).rejects.toThrow();

    // User-owned definition for one skill (or a user-owned legacy-named directory) is preserved.
    const userRoot = path.join(root, 'user-skills');
    const userSkill = path.join(userRoot, YURI_SKILL_ID, 'SKILL.md');
    const userLegacy = path.join(userRoot, 'yuri-customization', 'SKILL.md');
    await fs.mkdir(path.dirname(userSkill), { recursive: true });
    await fs.mkdir(path.dirname(userLegacy), { recursive: true });
    await fs.writeFile(userSkill, '# User-maintained instructions\n');
    await fs.writeFile(userLegacy, '# User-owned legacy name\n');
    await expect(installYuriOpenCodeSkill(userRoot)).rejects.toThrow('already installed outside Yuri');
    expect(await fs.readFile(userSkill, 'utf8')).toBe('# User-maintained instructions\n');
    expect(await fs.readFile(userLegacy, 'utf8')).toBe('# User-owned legacy name\n');
    expect(await fs.readFile(path.join(userRoot, YURI_GUI_SKILL_ID, 'SKILL.md'), 'utf8')).toBe(await fs.readFile(guiDef.path, 'utf8'));
  });

  it('executes staged projects.mjs end-to-end across local, workspace, lifecycle, import, and remote operations', async () => {
    const installer = createCustomizationSkillInstaller({ yuriDataDir: root });
    const binding = { hostOrigin: httpServer!.origin, upstreamOrigin, registrationFile };
    const resolved = await installer.resolve({ sessionID: 'ses_bound' }, { projectBinding: binding });

    // 1. describe
    const described = await runCommand(resolved.projectsCommand!);
    expect(described.code).toBe(0);
    expect(described.value.supported).toBe(true);
    expect(described.value.remoteSupported).toBe(true);
    expect(described.value.lifecycleSupported).toBe(true);
    expect(described.value.importSupported).toBe(true);
    const cmds = described.value.commands as Record<string, string>;

    // 2. add, list, update, remove
    const added = await runCommand(cmds.add!, { path: workspaceA, label: 'Project A' });
    expect(added.code).toBe(0);
    expect(added.value.created).toBe(true);
    expect(added.value.project.path).toBe(workspaceA);

    const listed = await runCommand(cmds.list!);
    expect(listed.code).toBe(0);
    expect(listed.value.projects).toHaveLength(1);
    expect(JSON.stringify(listed.value)).not.toContain('top-secret-never-leak');

    const updated = await runCommand(cmds.update!, { projectId: added.value.project.id, addPath: workspaceB, label: 'Workspace AB' });
    expect(updated.code).toBe(0);
    expect(updated.value.updated).toBe(true);
    expect(updated.value.project.paths).toEqual([workspaceA, workspaceB]);

    // 3. import-session + idempotent retry
    const importInput = {
      directory: workspaceA,
      title: 'Imported Chat',
      source: 'codex',
      sourceId: 'conv-42',
      messages: [
        { role: 'user', text: 'Hello from history', time: 1700000001000 },
        { role: 'assistant', text: 'Reply from history', thinking: 'hmm', tools: [{ name: 'read', output: 'ok' }], time: 1700000002000 },
      ],
    };
    const imported1 = await runCommand(cmds['import-session']!, importInput);
    expect(imported1.code).toBe(0);
    expect(imported1.value.imported).toBe(true);
    expect(imported1.value.skipped).toBe(false);

    const imported2 = await runCommand(cmds['import-session']!, importInput);
    expect(imported2.code).toBe(0);
    expect(imported2.value.imported).toBe(false);
    expect(imported2.value.skipped).toBe(true);
    expect(imported2.value.session.id).toBe(imported1.value.session.id);

    // 4. lifecycle + task-view
    const taskView = await runCommand(cmds['task-view']!, {});
    expect(taskView.code).toBe(0);
    expect(taskView.value.remoteComplete).toBe(true);
    expect(taskView.value.sessions.map((s: any) => s.sessionID)).toContain('ses_active1');
    expect(taskView.value.sessions.map((s: any) => s.sessionID)).toContain('ses_remote1');

    const state1 = await runCommand(cmds['session-state']!, { sessionID: 'ses_active1' });
    expect(state1.code).toBe(0);
    expect(state1.value.indexed).toBe(true);
    expect(state1.value.settled).toBe(false);

    const settled = await runCommand(cmds['settle-session']!, { sessionID: 'ses_active1' });
    expect(settled.code).toBe(0);
    expect(settled.value.settled).toBe(true);

    const unsettled = await runCommand(cmds['unsettle-session']!, { sessionID: 'ses_active1' });
    expect(unsettled.code).toBe(0);
    expect(unsettled.value.settled).toBe(false);

    const archived = await runCommand(cmds['archive-session']!, { sessionID: 'ses_active1', directory: workspaceA });
    expect(archived.code).toBe(0);
    expect(archived.value.archived).toBe(true);
    expect(archived.value.archivedAt).toBeGreaterThan(0);

    const unarchived = await runCommand(cmds['unarchive-session']!, { sessionID: 'ses_active1', directory: workspaceA });
    expect(unarchived.code).toBe(0);
    expect(unarchived.value.archived).toBe(false);
    expect(unarchived.value.archivedAt).toBe(0);

    // 5. remote-hosts, remote-projects, add-remote, sessions, read-session, create-session, prompt-session, archive-remote-session
    const remoteHosts = await runCommand(cmds['remote-hosts']!);
    expect(remoteHosts.code).toBe(0);
    expect(remoteHosts.value.hosts).toHaveLength(1);
    const target = remoteHosts.value.hosts[0].target;

    const remoteProjects = await runCommand(cmds['remote-projects']!);
    expect(remoteProjects.code).toBe(0);
    expect(remoteProjects.value.projects).toHaveLength(1);

    const remoteHostProjects = await runCommand(cmds['remote-host-projects']!, { target });
    expect(remoteHostProjects.code).toBe(0);
    expect(remoteHostProjects.value.projects).toHaveLength(2);
    expect(remoteHostProjects.value.projects[0]).toMatchObject({
      remoteProjectId: 'ws_remote_multi',
      paths: ['/remote/app', '/remote/lib'],
      label: 'Remote Multi',
      alreadyAdded: false,
    });

    const attachedRemoteWs = await runCommand(cmds['add-remote']!, { target, remoteProjectId: 'ws_remote_multi' });
    expect(attachedRemoteWs.code).toBe(0);
    expect(attachedRemoteWs.value.created).toBe(true);
    expect(attachedRemoteWs.value.project).toMatchObject({
      id: 'rp_multi',
      remoteProjectId: 'ws_remote_multi',
      paths: ['/remote/app', '/remote/lib'],
      label: 'Remote Multi',
    });

    const missingRemoteWs = await runCommand(cmds['add-remote']!, { target, remoteProjectId: 'ws_missing' });
    expect(missingRemoteWs.code).toBe(1);
    expect(missingRemoteWs.value.code).toBe('project_not_found');

    const addedRemoteWs = await runCommand(cmds['add-remote']!, {
      target,
      paths: ['/remote/a', '/remote/b'],
      primaryPath: '/remote/b',
      label: 'Created Remote WS',
    });
    expect(addedRemoteWs.code).toBe(0);
    expect(addedRemoteWs.value.project).toMatchObject({
      path: '/remote/b',
      paths: ['/remote/a', '/remote/b'],
      label: 'Created Remote WS',
    });

    const addedRemote = await runCommand(cmds['add-remote']!, { target, path: '/remote/new', label: 'New Remote' });
    expect(addedRemote.code).toBe(0);
    expect(addedRemote.value.created).toBe(true);

    const remoteSessions = await runCommand(cmds.sessions!, { target, directory: '/remote/repo' });
    expect(remoteSessions.code).toBe(0);
    expect(remoteSessions.value.sessions[0].sessionID).toBe('ses_remote1');

    const readRemote = await runCommand(cmds['read-session']!, { target, directory: '/remote/repo', sessionID: 'ses_remote1' });
    expect(readRemote.code).toBe(0);
    expect(readRemote.value.messages.complete).toBe(true);

    const createdRemote = await runCommand(cmds['create-session']!, { target, directory: '/remote/repo', sessionID: 'ses_remote_new', title: 'New' });
    expect(createdRemote.code).toBe(0);
    expect(createdRemote.value.created).toBe(true);

    const promptedRemote = await runCommand(cmds['prompt-session']!, {
      target,
      directory: '/remote/repo',
      sessionID: 'ses_remote1',
      messageID: 'msg_1',
      text: 'Continue the build',
    });
    expect(promptedRemote.code).toBe(0);
    expect(promptedRemote.value.admitted).toBe(true);

    const archivedRemote = await runCommand(cmds['archive-remote-session']!, {
      target,
      directory: '/remote/repo',
      sessionID: 'ses_remote1',
    });
    expect(archivedRemote.code).toBe(0);
    expect(archivedRemote.value.archived).toBe(true);

    // 6. move-session into multi-path workspace (same primary dir, cross-dir default current session, explicit member dir, and back to single-path)
    const multiAdded = await runCommand(cmds.add!, { paths: [workspaceA, workspaceB], primaryPath: workspaceA, label: 'Multi Workspace' });
    expect(multiAdded.code).toBe(0);
    const multiId = multiAdded.value.project.id as string;
    expect(multiId.startsWith('ws_')).toBe(true);

    // 6a. Same primary directory (ceshiwa-app -> Multi Workspace): rebinds workspaceId without unnecessary OpenCode move, injects yuri.workspace
    const movedSameDir = await runCommand(cmds['move-session']!, { sessionID: 'ses_active1', projectId: multiId });
    expect(movedSameDir.code).toBe(0);
    expect(movedSameDir.value.sessionID).toBe('ses_active1');
    expect(movedSameDir.value.workspaceId).toBe(multiId);
    expect(movedSameDir.value.directory).toBe(workspaceA);
    expect(movedSameDir.value.directoryChanged).toBe(false);
    expect(mockClient.session.move).not.toHaveBeenCalled();
    expect(instructions.get('ses_active1:yuri.workspace')).toContain(workspaceA);
    expect(instructions.get('ses_active1:yuri.workspace')).toContain(workspaceB);

    const stateAfterMove = await runCommand(cmds['session-state']!, { sessionID: 'ses_active1' });
    expect(stateAfterMove.code).toBe(0);
    expect(stateAfterMove.value.workspaceId).toBe(multiId);

    // 6b. Cross-directory move omitting sessionID defaults to current bound session (`ses_bound`) and calls OpenCode session.move
    const prevBound = sessions.get('ses_bound')!;
    const prevBoundMeta = (prevBound.metadata ?? {}) as { yuri?: Record<string, unknown> };
    sessions.set('ses_bound', {
      ...prevBound,
      directory: workspaceB,
      location: { directory: workspaceB },
      metadata: { ...prevBoundMeta, yuri: { ...prevBoundMeta.yuri, worktree: { path: workspaceB, branch: 'old' } } },
    });
    const movedExplicitDir = await runCommand(cmds['move-session']!, { projectId: multiId, directory: workspaceA });
    expect(movedExplicitDir.code).toBe(0);
    expect(movedExplicitDir.value.sessionID).toBe('ses_bound');
    expect(movedExplicitDir.value.workspaceId).toBe(multiId);
    expect(movedExplicitDir.value.directory).toBe(workspaceA);
    expect(movedExplicitDir.value.directoryChanged).toBe(true);
    expect(mockClient.session.move).toHaveBeenCalledWith(
      { sessionID: 'ses_bound', directory: workspaceA, delivery: 'steer' },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect((sessions.get('ses_bound')?.metadata as { yuri?: { workspaceId?: string; worktree?: unknown } })?.yuri?.workspaceId).toBe(multiId);
    expect((sessions.get('ses_bound')?.metadata as { yuri?: { worktree?: unknown } })?.yuri?.worktree).toBeUndefined();
    expect(instructions.get('ses_bound:yuri.workspace')).toContain('Multi Workspace');

    // 6c. Moving back to a single-path project clears `yuri.workspace` instruction
    const singleDir = await fs.realpath(await fs.mkdtemp(path.join(root, 'single-')));
    const singleAdded = await runCommand(cmds.add!, { path: singleDir, label: 'Single Only' });
    expect(singleAdded.code).toBe(0);
    const movedToSingle = await runCommand(cmds['move-session']!, { sessionID: 'ses_active1', projectId: singleAdded.value.project.id });
    expect(movedToSingle.code).toBe(0);
    expect(movedToSingle.value.directoryChanged).toBe(true);
    expect(movedToSingle.value.directory).toBe(singleDir);
    expect(movedToSingle.value.workspaceId).toBe(singleAdded.value.project.id);
    expect(instructions.has('ses_active1:yuri.workspace')).toBe(false);

    // 6d. Rejects directory outside target project and unknown projectId
    const badDir = await runCommand(cmds['move-session']!, { sessionID: 'ses_active1', projectId: multiId, directory: singleDir });
    expect(badDir.code).toBe(1);
    const unknownProj = await runCommand(cmds['move-session']!, { sessionID: 'ses_active1', projectId: 'ws_missing' });
    expect(unknownProj.code).toBe(1);

    // 7. remove local project
    const removed = await runCommand(cmds.remove!, { projectId: added.value.project.id });
    expect(removed.code).toBe(0);
    expect(removed.value.removed).toBe(true);
  });

  it('executes staged remote-connections.mjs end-to-end and supports local-gateway tokenFile auth', async () => {
    // Test with a separate router using local-gateway X-Yuri-Skill-Token auth (builtin mode without service.json)
    const localToken = `yuri_skill_${randomUUID()}`;
    const localRouter = new GatewayRouter();
    const localPeerIps = new WeakMap<Request, string>();
    registerRemoteConnectionsSkill(localRouter, {
      adapter: remoteConnectionsAdapter,
      createClient: () => mockClient,
      hasAssistant: (id) => id === 'ast_live',
      getAuthHeaders: () => ({ 'X-Yuri-Skill-Token': localToken }),
      getClientIp: (req) => localPeerIps.get(req),
    });
    const localServer = await startRouterHttpServer(localRouter, localPeerIps);
    try {
      const installer = createCustomizationSkillInstaller({ yuriDataDir: root });
      const assistantSkill = await installer.resolveForAssistant('ast_live', {
        hostOrigin: localServer.origin,
        authHeaders: { 'X-Yuri-Skill-Token': localToken },
        hasRemoteConnections: true,
      });

      const described = await runCommand(assistantSkill.remoteCommand!);
      expect(described.code).toBe(0);
      expect(described.value.supported).toBe(true);
      const cmds = described.value.commands as Record<string, string>;

      const listed = await runCommand(cmds.list!);
      expect(listed.code).toBe(0);
      expect(listed.value.instances).toHaveLength(1);

      const setup = await runCommand(cmds.setup!, { sshCommand: 'ssh user@build-box', nickname: 'Build' });
      expect(setup.code).toBe(0);
      expect(setup.value.running).toBe(true);

      const paired = await runCommand(cmds.pair!, { relayUrl: 'wss://relay.example.com/ws', label: 'Phone' });
      expect(paired.code).toBe(0);
      expect(paired.value.url).toContain('yuri://connect');

      // Invalid relayUrl rejected with 400
      const badPair = await runCommand(cmds.pair!, { relayUrl: 'https://not-ws.example.com' });
      expect(badPair.code).toBe(1);
      expect(badPair.value.status).toBe(400);
      expect(badPair.value.code).toBe('invalid_input');
    } finally {
      await localServer.close();
    }
  });

  it('returns 501 unsupported when remoteConnectionsAdapter is absent and enforces no-store & auth guards', async () => {
    const noAdapterRouter = new GatewayRouter();
    registerRemoteConnectionsSkill(noAdapterRouter, {
      adapter: null,
      createClient: () => mockClient,
      getAuthHeaders: () => basicAuth,
    });
    const res = await Effect.runPromise(
      noAdapterRouter.handle(
        new Request(`http://127.0.0.1:9999${REMOTE_CONNECTIONS_SKILL_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...basicAuth },
          body: JSON.stringify({ sessionID: 'ses_bound', operation: 'describe', input: {} }),
        }),
      ),
    );
    expect(res.status).toBe(501);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect((await res.json()).code).toBe('remote_connections_unsupported');

    // Direct unauthenticated request to projects bridge returns 403 + no-store
    const unauth = await fetch(`${httpServer!.origin}${PROJECTS_SKILL_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionID: 'ses_bound', operation: 'list', input: {} }),
    });
    expect(unauth.status).toBe(403);
    expect(unauth.headers.get('cache-control')).toBe('no-store');
  });

  it('rolls back session when customization instruction injection fails on POST /api/session', async () => {
    const sessionRouter = new GatewayRouter();
    const failingClient: SkillSessionClient = {
      session: {
        ...mockClient.session,
        instructions: {
          entry: {
            put: vi.fn(async () => {
              throw new Error('upstream unavailable');
            }),
          },
        },
      },
    };
    registerCustomizationSessionSkill(sessionRouter, {
      yuriDataDir: root,
      createClient: () => failingClient,
    });
    const res = await Effect.runPromise(
      sessionRouter.handle(
        new Request('http://127.0.0.1:9999/api/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Will Fail' }),
        }),
      ),
    );
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe('session_skill_initialization_failed');
    expect(body.sessionID).toBeUndefined();
    expect(mockClient.session.remove).toHaveBeenCalledTimes(1);
  });
});
