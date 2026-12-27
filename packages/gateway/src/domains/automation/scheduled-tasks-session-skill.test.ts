import { makeScheduledTaskTestRunner } from './scheduled-task-test-runner.ts';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Effect, Stream } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildGatewayConfig } from '../../core/config.ts';
import type { CanonicalEventBusService } from '../../core/event-bus.ts';
import { GatewayRouter } from '../../core/router.ts';
import { openSqliteDb, type SqliteDb } from '../../core/sqlite.ts';
import { formatSessionSkillCommand, type SkillSessionClient } from '../gui-customization/skill-caller.ts';
import { createPrivateSkillHelpers, createPrivateSkillPlugins } from '../gui-customization/private-skills.ts';
import { AgentRegistry } from '../../plugins/agent-registry.ts';
import type { ScriptRunRequest, ScriptRunner } from '../scripts/contract.ts';
import { makeScheduledTasksService } from './scheduled-tasks.ts';
import {
  createScheduledTaskSessionSkill,
  SCHEDULED_TASK_SKILL_PATH,
  SCHEDULED_TASKS_SKILL_PATH,
} from './scheduled-tasks-session-skill.ts';

function legacyCommand(sessionID: string, binding: Record<string, string>, operation = 'describe') {
  const encoded = Buffer.from(JSON.stringify({ ...binding, sessionID })).toString('base64url');
  return formatSessionSkillCommand(process.execPath, path.join(import.meta.dirname, 'scheduled-task-client.mjs'), encoded, operation);
}

function runCommand(command: string, input?: unknown, rawInput?: string): Promise<{ code: number | null; stdout: string; stderr: string; value: any }> {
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
    child.stdin.end(rawInput ?? (input === undefined ? '' : JSON.stringify(input)));
  });
}

async function startRouterHttpServer(
  router: GatewayRouter,
  peerIps: WeakMap<Request, string>,
): Promise<{ server: http.Server; origin: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const url = `http://127.0.0.1:${port}${req.url ?? '/'}`;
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
          res.end(Buffer.from(await webRes.arrayBuffer()));
        })
        .catch(() => {
          res.writeHead(500);
          res.end(JSON.stringify({ error: 'Internal Server Error' }));
        });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    server,
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function createStubBus(): CanonicalEventBusService {
  let seq = 0;
  return {
    publish: (input) =>
      Effect.succeed({
        id: `evt_${++seq}`,
        seq,
        timestamp: Date.now(),
        type: input.type,
        instanceId: input.instanceId ?? 'local',
        directory: input.directory,
        sessionId: input.sessionId,
        targetHostId: input.targetHostId,
        properties: input.properties ?? {},
      }),
    replaySince: () => Effect.succeed([]),
    latestSeq: () => Effect.succeed(seq),
    subscribe: () => Stream.empty,
    createSseResponse: () => Effect.succeed(new Response(null, { status: 200 })),
  };
}

describe('scheduled-tasks session-skill', () => {
  let root: string;
  let projectADir: string;
  let projectBDir: string;
  let registrationFile: string;
  let password: string;
  let basicAuth: Record<string, string>;
  let upstreamOrigin: string;
  let peerIps: WeakMap<Request, string>;
  let router: GatewayRouter;
  let httpServer: { server: http.Server; origin: string; close: () => Promise<void> } | null;
  let sqliteDb: SqliteDb | null;
  let sessions: Map<string, Record<string, unknown>>;
  let instructions: Map<string, string>;
  let mockClient: SkillSessionClient;
  let admitScheduledSession: ReturnType<typeof vi.fn<() => Promise<string>>>;
  let sessionSkill: ReturnType<typeof createScheduledTaskSessionSkill>;
  let tasks: ReturnType<typeof makeScheduledTasksService>;
  let scriptRunner: ScriptRunner | null;
  let startedScripts: ScriptRunRequest[];

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-sched-skill-'));
    projectADir = await fs.realpath(await fs.mkdtemp(path.join(root, 'proj-a-')));
    projectBDir = await fs.realpath(await fs.mkdtemp(path.join(root, 'proj-b-')));
    password = randomUUID();
    basicAuth = { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` };
    upstreamOrigin = 'http://127.0.0.1:4096';
    registrationFile = path.join(root, 'service.json');
    await fs.writeFile(registrationFile, JSON.stringify({ url: upstreamOrigin, password }), { mode: 0o600 });

    const config = buildGatewayConfig({ dataDir: root });
    sqliteDb = await openSqliteDb(path.join(root, 'scheduled-tasks.sqlite'));
    const bus = createStubBus();
    const projectList = [
      { id: 'proj_a', name: 'Project A', path: projectADir, paths: [projectADir] },
      { id: 'proj_b', name: 'Project B', path: projectBDir, paths: [projectBDir] },
    ];

    admitScheduledSession = vi.fn(async () => 'ses_run_1');
    const scheduledTasks: ReturnType<typeof makeScheduledTasksService> = makeScheduledTasksService({
      config,
      db: sqliteDb,
      bus,
      ports: {
        listProjects: async () => projectList.map(({ id, paths }) => ({ id, paths })),
        scriptRunner: () => makeScheduledTaskTestRunner(scheduledTasks.scriptRunStore, admitScheduledSession),
      },
    });

    tasks = scheduledTasks;
    sessions = new Map();
    instructions = new Map();
    mockClient = {
      session: {
        get: vi.fn(async ({ sessionID }) => {
          const hit = sessions.get(sessionID);
          if (!hit) throw Object.assign(new Error('Not found'), { status: 404 });
          return hit;
        }),
        instructions: {
          entry: {
            put: vi.fn(async ({ sessionID, key, value }) => {
              instructions.set(`${sessionID}:${key}`, value);
            }),
          },
        },
      },
      model: {
        default: vi.fn(async () => ({ data: { providerID: 'openai', id: 'gpt-5', variant: 'high' } })),
      },
    };

    peerIps = new WeakMap();
    router = new GatewayRouter();
    startedScripts = [];
    scriptRunner = {
      start: vi.fn(async (request) => {
        startedScripts.push(request);
        const outcome = {
          runId: 'run_x', status: 'success' as const, result: { n: 1 }, trace: [], logs: '[log] hi', startedAt: 1, finishedAt: 2,
        };
        return { runId: 'run_x', done: Promise.resolve(outcome) };
      }),
      cancel: vi.fn(() => false),
      isTaskRunning: vi.fn(() => false),
    };
    sessionSkill = createScheduledTaskSessionSkill({ yuriDataDir: root, scriptRunner: () => scriptRunner });
    sessionSkill.registerRoutes(router, {
      scheduledTasks,
      createClient: () => mockClient,
      listProjects: async () => projectList,
      getAuthHeaders: () => basicAuth,
      getClientIp: (req) => peerIps.get(req),
    });

    httpServer = await startRouterHttpServer(router, peerIps);
    sessions.set('ses_one', {
      id: 'ses_one',
      location: { directory: projectADir },
      model: { providerID: 'anthropic', id: 'claude-4', variant: 'medium' },
      agent: 'build',
      metadata: { yuri: { scheduledTaskSkill: { hostOrigin: httpServer.origin } } },
    });
    sessions.set('ses_other', {
      id: 'ses_other',
      location: { directory: projectBDir },
      model: { providerID: 'anthropic', id: 'claude-4' },
      metadata: { yuri: { scheduledTaskSkill: { hostOrigin: httpServer.origin } } },
    });
  });

  afterEach(async () => {
    if (httpServer) await httpServer.close();
    sqliteDb?.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('registers private skill references and gates mutations by operation, approval and call ID', async () => {
    const shared = { hostOrigin: httpServer!.origin, createClient: () => mockClient };
    const setup = vi.fn(async () => ({ id: 'box', running: true, clientToken: password }));
    const options = {
      instanceID: 'local', scheduledSkill: sessionSkill, scheduled: { ...shared, scheduledTasks: tasks },
      gui: { ...shared, yuriDataDir: root, readSettingsFromDiskStrict: async () => ({}), registerProject: vi.fn(),
        adapter: { list: vi.fn(), setup, pair: vi.fn() } },
    };
    const registry = new AgentRegistry(sqliteDb!, 'local');
    const scope = { instanceID: 'local', directory: projectADir, sessionID: 'ses_one', messageID: 'm', engine: 'codex',
      signal: new AbortController().signal, skills: ['yuri'], approve: vi.fn(async () => false) };
    try {
      expect(await createPrivateSkillPlugins({ ...options, engines: [] })).toEqual([]);
      for (const plugin of await createPrivateSkillPlugins({ ...options, engines: [scope.engine] })) registry.register(plugin, 'builtin');
      expect(registry.list(projectADir).map(row => row.enabled)).toEqual([false, false]);
      for (const row of registry.list(projectADir)) registry.enable(projectADir, row.id, row.revision, true);
      await registry.run(scope, registry.revision(projectADir, scope.engine), async extensions => {
        expect(extensions.context).toContain('# Yuri');
        expect(extensions.context).not.toContain(root);
        expect(extensions.context).not.toContain(password);
        await expect(extensions.call('ops-ref', 'yuri_reference', { resource: 'references/projects.md' }))
          .resolves.toContain('Never locate or execute a helper file');
        await expect(extensions.call('ref', 'change_yuri_reference', { resource: 'references/gui-api.md' })).resolves.toContain('Client support matrix');
        const input = { operation: 'setup', input: { id: 'box' } };
        await expect(extensions.call('read', 'yuri_remote_connections_read', input)).rejects.toThrow();
        const invoke = (id: string) => extensions.call(id, 'yuri_remote_connections_external', input);
        await expect(invoke('denied')).rejects.toThrow();
        expect(setup).not.toHaveBeenCalled();
        scope.approve.mockResolvedValue(true);
        const result = await Promise.all([invoke('approved'), invoke('approved')]);
        expect(setup).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(result)).not.toContain(password);
        expect(result[0]).toMatchObject({ id: 'box', running: true });
      });
    } finally { registry.close(); }
  });

  it('uses the same scheduler and caller bindings privately, with no command, credential or session writes', async () => {
    const hostOrigin = httpServer!.origin;
    const listProjects = async () => [{ id: 'proj_a', name: 'Project A', path: projectADir }];
    const shared = { hostOrigin, createClient: () => mockClient, getAuthHeaders: vi.fn(() => basicAuth) };
    const pair = vi.fn(async () => ({ url: 'yuri://connect?fixture' }));
    const deliverPairing = vi.fn(async () => {});
    const delegate = vi.fn(async () => ({ id: 'delegated' }));
    const isPrivateSessionBound = vi.fn(async () => false);
    const options = {
      instanceID: 'local', scheduledSkill: sessionSkill, isPrivateSessionBound,
      scheduled: { ...shared, scheduledTasks: tasks, listProjects },
      gui: {
        ...shared, yuriDataDir: root, readSettingsFromDiskStrict: async () => ({ projects: await listProjects() }),
        registerProject: vi.fn(), adapter: { list: vi.fn(), setup: vi.fn(), pair },
        sessionLifecycle: async () => ({ sessionID: 'ses_one', directory: projectADir,
          project: { id: 'ws_ab', path: projectADir, paths: [projectADir, projectBDir] } }),
        fleet: { delegate, listFleet: vi.fn(), fileOnHost: vi.fn(), execOnHost: vi.fn(), getStatus: vi.fn(), cancel: vi.fn() },
      },
    };
    const call = createPrivateSkillHelpers({ ...options, deliverPairing });
    const controller = new AbortController();
    const scope = { instanceID: 'local', sessionID: 'ses_one', directory: projectADir, messageID: 'm',
      engine: 'test', signal: controller.signal, approve: async () => false };
    await expect(call(scope, 'projects', 'list')).resolves.toMatchObject({ projects: [{ id: 'proj_a' }] });
    await expect(call(scope, 'projects', 'move-session', { projectId: 'ws_ab' })).resolves.toMatchObject({
      workspaceContext: expect.stringContaining(projectBDir),
    });
    await expect(call(scope, 'scheduled-tasks', 'create', {
      name: 'Private task', schedule: { kind: 'daily', times: ['09:00'], timezone: 'Asia/Shanghai' },
      execution: { prompt: 'Check status' },
    })).resolves.toMatchObject({ created: true, projectId: 'proj_a' });
    await expect(call(scope, 'scheduled-tasks', 'list')).resolves.toMatchObject({ tasks: [{ own: true }] });
    await expect(createPrivateSkillHelpers(options)(scope, 'remote-connections', 'pair')).rejects.toThrow('private UI');
    expect(pair).not.toHaveBeenCalled();
    await expect(call(scope, 'remote-connections', 'pair')).resolves.toEqual({ delivered: true });
    expect(deliverPairing).toHaveBeenCalledWith(scope, { url: 'yuri://connect?fixture' });
    expect(shared.getAuthHeaders).not.toHaveBeenCalled();
    expect(instructions.size).toBe(0);
    expect(await fs.readdir(root)).not.toContain('session-skills');
    await expect(call({ ...scope, instanceID: 'other' }, 'fleet', 'delegate')).rejects.toThrow('scope');
    sessions.set('ses_one', { metadata: { yuri: { scheduledTaskSkill: { hostOrigin: 'http://127.0.0.1:1' } } } });
    await expect(call(scope, 'projects', 'list')).rejects.toThrow('403');
    await expect(call(scope, 'scheduled-tasks', 'list')).rejects.toThrow('403');
    expect(isPrivateSessionBound).not.toHaveBeenCalled();
    sessions.set('ses_one', { id: 'ses_one' });
    await expect(call(scope, 'projects', 'list')).rejects.toThrow('403');
    isPrivateSessionBound.mockResolvedValue(true);
    await expect(call(scope, 'projects', 'list')).resolves.toMatchObject({ projects: [{ id: 'proj_a' }] });
    await expect(call(scope, 'scheduled-tasks', 'check')).resolves.toEqual({ ready: true });
    isPrivateSessionBound.mockResolvedValue(false);
    const input = { host: 'self', task: 'check' };
    await expect(call(scope, 'fleet', 'delegate', input)).resolves.toEqual({ id: 'delegated' });
    expect(delegate).toHaveBeenCalledWith(input, { parentKind: 'session', parentId: 'ses_one' }, expect.anything());
    sessions.set('ses_one', { metadata: { yuri: { delegatedFrom: 'other' } } });
    await expect(call(scope, 'fleet', 'delegate', input)).rejects.toThrow('Fleet unavailable');
    controller.abort();
    await expect(call(scope, 'fleet', 'delegate', input)).rejects.toThrow();
    expect(delegate).toHaveBeenCalledTimes(1);
  });

  it('supports legacy preflight, CRUD, run-now and list-runs without session writes or staging', async () => {
    const binding = { hostOrigin: httpServer!.origin, upstreamOrigin, registrationFile };
    expect((await runCommand(legacyCommand('ses_one', binding, 'check'))).value.ready).toBe(true);

    // 1. describe
    const described = await runCommand(legacyCommand('ses_one', binding));
    expect(instructions.size).toBe(0);
    expect(await fs.readdir(root)).not.toContain('session-skills');
    expect(described.code).toBe(0);
    expect(described.value.skill).toContain('# Yuri 内置定时任务');
    expect(described.value.project).toEqual({ id: 'proj_a', name: 'Project A' });
    expect(described.value.projects).toHaveLength(2);
    const cmds = described.value.commands as Record<string, string>;
    expect(Object.keys(cmds)).toEqual(
      expect.arrayContaining(['list', 'get', 'create', 'update', 'pause', 'resume', 'delete', 'run-now', 'list-runs']),
    );

    // 2. create (inherits model & agent from session)
    const created = await runCommand(cmds.create!, {
      name: 'Morning Digest',
      schedule: { kind: 'daily', times: ['09:00'], timezone: 'Asia/Shanghai' },
      execution: { prompt: 'Summarize open PRs' },
    });
    expect(created.code).toBe(0);
    expect(created.value.projectId).toBe('proj_a');
    expect(created.value.schedulerSynced).toBe(true);
    const taskId = created.value.task.id as string;
    expect(taskId).toBeTruthy();

    // 3. list (global, own=true & currentProject=true)
    const listed = await runCommand(cmds.list!, {});
    expect(listed.code).toBe(0);
    expect(listed.value.tasks).toHaveLength(1);
    expect(listed.value.tasks[0]).toMatchObject({
      id: taskId,
      projectId: 'proj_a',
      own: true,
      currentProject: true,
      name: 'Morning Digest',
    });

    // 4. get (full execution inherited from session)
    const fetched = await runCommand(cmds.get!, { projectId: 'proj_a', taskId });
    expect(fetched.code).toBe(0);
    expect(fetched.value.task.execution).toMatchObject({
      prompt: 'Summarize open PRs',
      providerID: 'anthropic',
      modelID: 'claude-4',
      agent: 'build',
      variant: 'medium',
    });

    // 5. update
    const updated = await runCommand(cmds.update!, {
      projectId: 'proj_a',
      taskId,
      name: 'Updated Digest',
      schedule: { kind: 'daily', times: ['10:30'], timezone: 'Asia/Shanghai' },
    });
    expect(updated.code).toBe(0);
    expect(updated.value.task.name).toBe('Updated Digest');

    // 6. pause & resume
    const paused = await runCommand(cmds.pause!, { projectId: 'proj_a', taskId });
    expect(paused.code).toBe(0);
    expect(paused.value.task.enabled).toBe(false);

    const resumed = await runCommand(cmds.resume!, { projectId: 'proj_a', taskId });
    expect(resumed.code).toBe(0);
    expect(resumed.value.task.enabled).toBe(true);

    // 7. run-now
    const runRes = await runCommand(cmds['run-now']!, { projectId: 'proj_a', taskId });
    expect(runRes.code).toBe(0);
    expect(runRes.value.ok).toBe(true);
    expect(runRes.value.sessionId).toBe('ses_run_1');
    expect(runRes.value.run.status).toBe('success');
    expect(admitScheduledSession).toHaveBeenCalledTimes(1);

    // 8. list-runs
    const runs = await runCommand(cmds['list-runs']!, { projectId: 'proj_a', taskId });
    expect(runs.code).toBe(0);
    expect(runs.value.complete).toBe(true);
    expect(runs.value.runs).toHaveLength(1);
    expect(runs.value.runs[0].taskId).toBe(taskId);
    expect(runs.value.runs[0].status).toBe('success');

    // 9. delete
    const deleted = await runCommand(cmds.delete!, { projectId: 'proj_a', taskId });
    expect(deleted.code).toBe(0);
    expect(deleted.value).toMatchObject({ projectId: 'proj_a', taskId, deleted: true, schedulerSynced: true });

    const afterDelete = await runCommand(cmds.list!, {});
    expect(afterDelete.code).toBe(0);
    expect(afterDelete.value.tasks).toEqual([]);
  });

  describe('script operations', () => {
    const attach = async () => {
      const command = legacyCommand('ses_one', {
        hostOrigin: httpServer!.origin,
        upstreamOrigin,
        registrationFile,
      });
      const described = await runCommand(command);
      return described.value.commands as Record<string, string>;
    };

    it('run-script reads source from stdin, runs adhoc for the bound session, and prints the run summary', async () => {
      const cmds = await attach();
      expect(cmds['run-script']).toBeTruthy();
      const out = await runCommand(cmds['run-script']!, undefined, 'return { n: 1 };');
      expect(out.code).toBe(0);
      expect(out.value).toMatchObject({ runId: 'run_x', status: 'success', result: { n: 1 }, logs: '[log] hi', calls: 0 });
      expect(startedScripts).toEqual([
        { source: 'return { n: 1 };', trigger: 'adhoc', caller: { kind: 'session', sessionID: 'ses_one' }, task: null },
      ]);
    });

    it('run-script accepts a file path with --no-wait and --name, returning without an outcome', async () => {
      const cmds = await attach();
      const file = path.join(root, 'probe.js');
      await fs.writeFile(file, 'console.log("x")');
      const out = await runCommand(`${cmds['run-script']!} '${file}' --no-wait --name probe`);
      expect(out.code).toBe(0);
      expect(out.value).toEqual({ runId: 'run_x', status: 'running' });
      expect(startedScripts[0]).toMatchObject({ source: 'console.log("x")', name: 'probe', caller: { kind: 'session', sessionID: 'ses_one' } });
    });

    it('run-script fails without a runner, with empty source, or with an unreadable file', async () => {
      const cmds = await attach();
      scriptRunner = null;
      const unavailable = await runCommand(cmds['run-script']!, undefined, 'return 1');
      expect(unavailable.code).toBe(1);
      expect(unavailable.value.error).toBe('Scheduled task API HTTP 503');
      const empty = await runCommand(cmds['run-script']!, undefined, '   ');
      expect(empty.value.error).toBe('Script source required');
      const missing = await runCommand(`${cmds['run-script']!} '${path.join(root, 'nope.js')}'`);
      expect(missing.value.error).toBe('Script file unreadable');
    });

    it('create and update accept scriptFile / script and store a script-form task', async () => {
      const cmds = await attach();
      const file = path.join(root, 'task.js');
      await fs.writeFile(file, '// nightly\nreturn 1;');
      const created = await runCommand(cmds.create!, {
        name: 'Scripted',
        schedule: { kind: 'daily', times: ['09:00'], timezone: 'UTC' },
        scriptFile: file,
      });
      expect(created.code).toBe(0);
      expect(created.value.task).toMatchObject({ name: 'Scripted', kind: 'script' });
      const taskId = created.value.task.id as string;
      const fetched = await runCommand(cmds.get!, { projectId: 'proj_a', taskId });
      expect(fetched.value.task.execution).toEqual({ kind: 'script', source: '// nightly\nreturn 1;' });

      const updated = await runCommand(cmds.update!, { projectId: 'proj_a', taskId, script: 'return 2;' });
      expect(updated.code).toBe(0);
      const refetched = await runCommand(cmds.get!, { projectId: 'proj_a', taskId });
      expect(refetched.value.task.execution).toEqual({ kind: 'script', source: 'return 2;' });
      const listed = await runCommand(cmds.list!, {});
      expect(listed.value.tasks[0]).toMatchObject({ id: taskId, kind: 'script' });
    });

    it('rejects mixing script with execution and non-string scripts', async () => {
      const post = (input: unknown) => fetch(`${httpServer!.origin}${SCHEDULED_TASKS_SKILL_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...basicAuth },
        body: JSON.stringify({ sessionID: 'ses_one', operation: 'create', taskID: randomUUID(), input }),
      });
      const schedule = { kind: 'daily', times: ['08:00'], timezone: 'UTC' };
      expect((await post({ name: 'a', schedule, script: 'return 1', execution: { prompt: 'x' } })).status).toBe(400);
      expect((await post({ name: 'a', schedule, script: 42 })).status).toBe(400);
      expect((await post({ name: 'a', schedule, script: '  ' })).status).toBe(400);
    });

    it('creates, gets, edits, lists and deletes an explicitly global script task', async () => {
      const cmds = await attach();
      const created = await runCommand(cmds.create!, { projectId: '', name: 'Global', script: 'return 1;', schedule: { kind: 'daily', times: ['08:00'], timezone: 'UTC' } });
      expect(created.code).toBe(0);
      expect(created.value).toMatchObject({ projectId: '', task: { kind: 'script' } });
      const identity = { projectId: '', taskId: created.value.task.id };
      expect((await runCommand(cmds.get!, identity)).value.task.execution).toEqual({ kind: 'script', source: 'return 1;' });
      expect((await runCommand(cmds.update!, { ...identity, script: 'return 2;' })).code).toBe(0);
      expect((await runCommand(cmds.get!, identity)).value.task.execution.source).toBe('return 2;');
      expect((await runCommand(cmds.list!, { projectId: '' })).value.tasks).toEqual([expect.objectContaining({ id: identity.taskId, projectId: '' })]);
      expect((await runCommand(cmds.delete!, identity)).value).toMatchObject({ ...identity, deleted: true });
      expect((await runCommand(cmds.list!, { projectId: '' })).value.tasks).toEqual([]);
    });
  });

  it('supports local-gateway tokenFile auth and legacy singular /scheduled-task endpoint alias', async () => {
    const token = `local_sched_${randomUUID()}`;
    const localRouter = new GatewayRouter();
    const localPeers = new WeakMap<Request, string>();
    const config = buildGatewayConfig({ dataDir: root });
    const db = await openSqliteDb(path.join(root, 'local-sched.sqlite'));
    const svc = makeScheduledTasksService({
      config,
      db,
      bus: createStubBus(),
      ports: { listProjects: async () => [{ id: 'proj_a', paths: [projectADir] }] },
    });
    const localSkill = createScheduledTaskSessionSkill({ yuriDataDir: root });
    localSkill.registerRoutes(localRouter, {
      scheduledTasks: svc,
      createClient: () => mockClient,
      listProjects: async () => [{ id: 'proj_a', name: 'Project A', path: projectADir, paths: [projectADir] }],
      getAuthHeaders: () => ({ 'X-Yuri-Skill-Token': token }),
      getClientIp: (req) => localPeers.get(req),
    });

    const localServer = await startRouterHttpServer(localRouter, localPeers);
    try {
      sessions.set('ses_local', {
        id: 'ses_local',
        location: { directory: projectADir },
        model: { providerID: 'openai', id: 'gpt-5' },
        metadata: { yuri: { scheduledTaskSkill: { hostOrigin: localServer.origin } } },
      });
      const tokenFile = path.join(root, 'fixture-auth');
      await fs.writeFile(tokenFile, token, { mode: 0o600 });
      const command = legacyCommand('ses_local', {
        hostOrigin: localServer.origin,
        tokenFile,
        endpointPath: SCHEDULED_TASK_SKILL_PATH,
      });
      expect(command).not.toContain(token);
      const described = await runCommand(command);
      expect(described.code).toBe(0);
      expect(described.value.project).toEqual({ id: 'proj_a', name: 'Project A' });
    } finally {
      await localServer.close();
      db.close();
    }
  });

  it('enforces auth, origin, host binding, duplicate create 409, and Cache-Control: no-store', async () => {
    const post = (body: unknown, headers: Record<string, string> = basicAuth) =>
      fetch(`${httpServer!.origin}${SCHEDULED_TASKS_SKILL_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });

    // Missing auth -> 403
    const noAuth = await post({ sessionID: 'ses_one', operation: 'check' }, {});
    expect(noAuth.status).toBe(403);
    expect(noAuth.headers.get('cache-control')).toBe('no-store');

    // Origin header -> 403
    const withOrigin = await post(
      { sessionID: 'ses_one', operation: 'check' },
      { ...basicAuth, origin: 'http://127.0.0.1:5173' },
    );
    expect(withOrigin.status).toBe(403);

    // Unbound hostOrigin -> 403
    sessions.set('ses_wrong_host', {
      id: 'ses_wrong_host',
      metadata: { yuri: { scheduledTaskSkill: { hostOrigin: 'http://127.0.0.1:1' } } },
    });
    const wrongHost = await post({ sessionID: 'ses_wrong_host', operation: 'check' });
    expect(wrongHost.status).toBe(403);

    // Duplicate taskID on create -> 409
    const fixedId = randomUUID();
    const firstCreate = await post({
      sessionID: 'ses_one',
      operation: 'create',
      taskID: fixedId,
      input: {
        name: 'Once',
        schedule: { kind: 'daily', times: ['08:00'], timezone: 'UTC' },
        execution: { prompt: 'Run once' },
      },
    });
    expect(firstCreate.status).toBe(200);
    const dupCreate = await post({
      sessionID: 'ses_one',
      operation: 'create',
      taskID: fixedId,
      input: {
        name: 'Duplicate',
        schedule: { kind: 'daily', times: ['08:00'], timezone: 'UTC' },
        execution: { prompt: 'Run duplicate' },
      },
    });
    expect(dupCreate.status).toBe(409);

    // Unknown projectId -> 404
    const badProject = await post({
      sessionID: 'ses_one',
      operation: 'list',
      input: { projectId: 'does-not-exist' },
    });
    expect(badProject.status).toBe(404);
  });
});
