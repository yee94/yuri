import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Layer, ManagedRuntime } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildGatewayConfig, GatewayConfig } from '../../core/config.ts';
import { CanonicalEventBusLive } from '../../core/event-bus.ts';
import { GatewayRouter } from '../../core/router.ts';
import { SqliteManagerLive } from '../../core/sqlite.ts';
import {
  assistantsAndAutomationServices,
  AssistantsAndAutomationLive,
  AssistantsPorts,
  AutomationPorts,
  registerAssistantsAndAutomationRoutes,
  type AssistantsPortsData,
} from '../assistants/index.ts';
import { isVisibleSession } from '../sessions/session-index.ts';
import type { SessionDomainServices } from '../sessions/index.ts';
import type { ScriptHandlerMap, ScriptRunner } from './contract.ts';
import { makeProjectRegistry } from './project-registry.ts';
import { makeScriptRunner } from './runner.ts';
import { registerScriptRoutes } from './routes.ts';
import { makeAssistantRunScript, makeScriptHandlerMap } from './wiring.ts';

type Loose = any;

let dir: string;
const cleanups: Array<() => Promise<unknown>> = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-script-integration-'));
  vi.stubEnv('YURI_CHANNELS_ENABLED', '');
  vi.stubEnv('YURI_WEIXIN_ENABLED', '');
  vi.stubEnv('YURI_SCHEDULER_ENABLED', '');
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function boot() {
  const projectDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'project-')));
  const created: Loose[] = [];
  const prompts: Loose[] = [];
  const switchedModels: Loose[] = [];
  const client = {
    session: {
      create: async (input: Loose) => {
        created.push(input);
        return { id: `ses_${created.length}` };
      },
      switchModel: async (input: Loose) => {
        switchedModels.push(input);
        return {};
      },
      prompt: async (input: Loose) => {
        prompts.push(input);
        return {};
      },
      active: async () => ({}),
    },
  };
  let settings: Record<string, unknown> = { projects: [{ id: 'prj_1', path: projectDir, label: 'Main' }] };
  const projectRegistry = makeProjectRegistry(() => ({
    read: async () => settings,
    persist: async (changes) => {
      settings = { ...settings, ...changes };
    },
  }));

  let runner: ScriptRunner | null = null;
  let ports!: AssistantsPortsData;
  const config = buildGatewayConfig({ dataDir: dir, devMode: false, runtime: 'test' });
  const core = CanonicalEventBusLive.pipe(
    Layer.provideMerge(SqliteManagerLive),
    Layer.provideMerge(Layer.succeed(GatewayConfig, config)),
  );
  ports = {
    executor: { reply: async () => ({ bubbles: ['done'] }) },
    openCodeClient: () => client,
    defaultModel: async () => ({ providerID: 'provider', modelID: 'model' }),
    allowedRoots: () => [projectDir],
    runScript: makeAssistantRunScript(() => runner),
  };
  const layers = Layer.mergeAll(
    Layer.succeed(AssistantsPorts, ports),
    Layer.succeed(AutomationPorts, { scriptRunner: () => runner }),
  );
  const runtime = ManagedRuntime.make(AssistantsAndAutomationLive.pipe(Layer.provide(layers), Layer.provideMerge(core)));
  cleanups.push(() => runtime.dispose());
  const services = await runtime.runPromise(assistantsAndAutomationServices);

  const sessions = {
    index: {
      snapshot: () => ({ directories: [] }),
      setSettled: () => true,
      clearSettled: () => true,
      setPinned: () => true,
      clearPinned: () => true,
      publishChange: () => {},
      enqueue: () => {},
    },
    metadata: { titles: { cancel: () => {} }, metadata: { set: async () => ({}) } },
  } as unknown as Pick<SessionDomainServices, 'index' | 'metadata'>;

  let handlers: ScriptHandlerMap | null = null;
  runner = makeScriptRunner({
    handlers: () =>
      (handlers ??= {
        ...makeScriptHandlerMap({
          automation: services,
          sessions,
          ports: () => ports,
          dataDir: dir,
          readSettings: async () => settings,
          projectRegistry,
          remoteHosts: () => null,
          git: () => null,
        }),
        'test.block': (_args, ctx) =>
          new Promise((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          }),
      }),
    store: services.scheduledTasks.scriptRunStore,
  });

  const router = registerAssistantsAndAutomationRoutes(new GatewayRouter(), services);
  const importSession = vi.fn(async (input: Record<string, unknown>) => ({ imported: true, directory: input.directory }));
  registerScriptRoutes(router, { runner: () => runner, scheduledTasks: services.scheduledTasks, importSession });
  const call = async (method: string, url: string, body?: unknown) => {
    const response = await runtime.runPromise(
      router.handle(
        new Request(`http://gateway.test${url}`, {
          method,
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      ),
    );
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const run = async (source: string, name?: string) =>
    call('POST', '/api/yuri/scripts/run?wait=1', { source, ...(name ? { name } : {}) });
  const waitForRun = async (runId: string) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const { body } = await call('GET', `/api/yuri/scripts/runs/${runId}`);
      if (body.run.status !== 'running') return body.run as Loose;
      await sleep(25);
    }
    throw new Error('run did not finish');
  };
  const createScriptTask = async (source: string) => {
    const result = await services.scheduledTasks.upsert('', {
      name: 'Digest',
      schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' },
      execution: { kind: 'script', source },
    });
    return result.task.id as string;
  };
  return { call, run, runner, waitForRun, createScriptTask, created, prompts, switchedModels, projectDir, services, ports, importSession };
}

describe('script runtime wiring', () => {
  it('leaves model selection to Fleet and scopes saved task calls across runs', async () => {
    const { ports, call, createScriptTask, waitForRun } = await boot();
    const fleet = {
      delegate: vi.fn(async () => ({ id: 'd1', status: 'running' }))
        .mockRejectedValueOnce(Object.assign(new Error('No host default'), { code: 'delegation_model_required' })),
      getStatus: vi.fn(async () => ({ delegations: [] })),
      cancel: vi.fn(async () => ({ delegation: { id: 'd1' } })),
    };
    Object.assign(ports, { fleet });
    const taskId = await createScriptTask(`
      if (run.state.id) {
        await yuri.fleet.status({ delegationId: run.state.id });
        return await yuri.fleet.cancel(run.state.id);
      }
      const input = { host: 'worker', task: 'private prompt' };
      try { await yuri.fleet.delegate(input); } catch (e) { if (e.code !== 'delegation_model_required') throw e; }
      run.state.id = (await yuri.fleet.delegate({ ...input, model: 'p/m', wait: 'async' })).id;
      return run.state.id;
    `);
    const start = async (id: string) => waitForRun((await call('POST', `/api/yuri/scheduled-tasks/${id}/run`)).body.run.id);
    const first = await start(taskId);
    expect(first).toMatchObject({ status: 'success', result: 'd1' });
    expect(first.trace[0].error.code).toBe('delegation_model_required');
    expect(first.trace[1]).toMatchObject({ args: '[redacted]', result: '[redacted]' });
    expect(fleet.delegate).toHaveBeenCalledTimes(2);
    const owner = { parentKind: 'api', parentId: `script:${JSON.stringify(['task', '', taskId])}` };
    expect(fleet.delegate).toHaveBeenNthCalledWith(1, expect.objectContaining({ model: undefined, wait: 'sync' }), owner, expect.any(AbortSignal));
    expect(fleet.delegate).toHaveBeenCalledWith(expect.objectContaining({ model: 'p/m', wait: 'async' }), owner, expect.any(AbortSignal));
    expect(await start(taskId)).toMatchObject({ status: 'success', result: { delegation: { id: 'd1' } } });
    expect(fleet.getStatus).toHaveBeenCalledWith({ delegationId: 'd1' }, owner);
    expect(fleet.cancel).toHaveBeenCalledWith('d1', owner);
    const other = await createScriptTask('return await yuri.fleet.status();');
    expect(await start(other)).toMatchObject({ status: 'success' });
    const parentId = `script:${JSON.stringify(['task', '', other])}`;
    expect(parentId).not.toBe(owner.parentId);
    expect(fleet.getStatus).toHaveBeenLastCalledWith({ parentId }, { parentKind: 'api', parentId });
  });

  it('inherits session and assistant models and blocks delegated sessions before Fleet or scheduled re-entry', async () => {
    const { runner, ports, services, projectDir } = await boot();
    const model = { providerID: 'p', modelID: 'm', variant: 'high' };
    const fleet = { delegate: vi.fn(async () => ({ id: 'd' })), execOnHost: vi.fn() };
    Object.assign(ports, {
      fleet,
      openCodeClient: () => ({ session: { get: async ({ sessionID }: { sessionID: string }) => ({ data: {
        id: sessionID, directory: projectDir, model: { providerID: 'p', id: 'm', variant: 'high' },
        metadata: sessionID === 'child' ? { yuri: { delegatedFrom: { delegationId: 'origin' } } } : {},
      } }) } }),
    });
    const script = `return await yuri.fleet.delegate({ host: 'worker', task: 'check' });`;
    const runSession = async (sessionID: string, source: string) => (await runner.start({
      trigger: 'adhoc', caller: { kind: 'session', sessionID }, task: null, source,
    })).done;
    expect(await runSession('parent', script)).toMatchObject({ status: 'success' });
    const assistant = services.assistants.createAssistant({ name: 'Worker', ...model });
    expect((await ports.runScript!({ source: script, assistantID: assistant.id, wait: true })).outcome).toMatchObject({ status: 'success' });
    for (const index of [1, 2]) {
      expect(fleet.delegate).toHaveBeenNthCalledWith(index, expect.objectContaining({ wait: 'sync', model: undefined }),
        expect.objectContaining({ parentKind: 'api', model }), expect.any(AbortSignal));
    }
    const blocked = await runSession('child', `
      const errors = [];
      for (const invoke of [
        () => yuri.fleet.delegate({ host: 'worker', task: 'check', model: 'p/m', delegationId: 'd' }),
        () => yuri.fleet.exec({ host: 'worker', command: 'uname' }),
        () => yuri.tasks.runNow('other'),
        () => yuri.triggers.create('a', { source: 'return 1' }),
      ]) { try { await invoke(); } catch (e) { errors.push(e.code); } }
      return errors;
    `);
    expect(blocked.result).toEqual(Array(4).fill('delegation_recursion_denied'));
    expect(fleet.delegate).toHaveBeenCalledTimes(2);
    expect(fleet.execOnHost).not.toHaveBeenCalled();
  });

  it('runs yuri.projects.list against the registered projects', async () => {
    const { run } = await boot();
    const { status, body } = await run('const { projects, complete } = await yuri.projects.list(); return { ids: projects.map((p) => p.id), complete };');
    expect(status).toBe(200);
    expect(body.run).toMatchObject({ status: 'success', trigger: 'adhoc', caller: { kind: 'user' }, result: { ids: ['prj_1'], complete: true } });
    expect(body.run.trace).toHaveLength(1);
    expect(body.run.trace[0]).toMatchObject({ name: 'projects.list', ok: true });
  });

  it('creates a script task through yuri.tasks.create and lists it with yuri.tasks.list', async () => {
    const { run, services } = await boot();
    const { body } = await run(`
      const created = await yuri.tasks.create({
        name: 'Nightly check',
        schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' },
        script: 'return 1;',
      });
      const listed = await yuri.tasks.list({ query: 'nightly' });
      return { id: created.task.id, names: listed.items.map((entry) => entry.task.name) };
    `);
    expect(body.run.status).toBe('success');
    expect(body.run.result.names).toEqual(['Nightly check']);
    const stored = services.scheduledTasks.get(body.run.result.id as string);
    expect(stored.projectId).toBe('');
    expect(stored.task.execution).toEqual({ kind: 'script', source: 'return 1;' });
  });

  it('lets a script catch a handler error', async () => {
    const { run } = await boot();
    const { body } = await run(`
      try {
        await yuri.projects.update('prj_missing', { label: 'Nope' });
        return 'unexpected';
      } catch (error) {
        return { code: error.code };
      }
    `);
    expect(body.run).toMatchObject({ status: 'success', result: { code: 'project_not_found' } });
    expect(body.run.trace[0]).toMatchObject({ name: 'projects.update', ok: false, error: { code: 'project_not_found' } });
  });

  it('records run.skip as a skipped run', async () => {
    const { run } = await boot();
    const { body } = await run("run.skip('nothing to do'); return 1;");
    expect(body.run).toMatchObject({ status: 'skipped', skipReason: 'nothing to do' });
  });

  it('rejects invalid requests with 400 and unknown runs with 404', async () => {
    const { call } = await boot();
    expect((await call('POST', '/api/yuri/scripts/run', {})).status).toBe(400);
    expect((await call('POST', '/api/yuri/scripts/run', { source: 'return 1', name: '' })).status).toBe(400);
    expect((await call('GET', '/api/yuri/scripts/runs/run_missing')).status).toBe(404);
    expect((await call('POST', '/api/yuri/scripts/runs/run_missing/cancel')).status).toBe(404);
  });

  it('validates session import on the destination gateway and forwards the admitted body', async () => {
    const { call, importSession, projectDir } = await boot();
    const route = '/api/yuri/sessions/import';
    expect((await call('POST', route, { directory: 'relative', messages: [] })).status).toBe(400);
    expect(importSession).not.toHaveBeenCalled();
    const input = { directory: projectDir, messages: [{ role: 'user', text: 'Historical message' }] };
    expect(await call('POST', route, input)).toEqual({ status: 200, body: { imported: true, directory: projectDir } });
    expect(importSession).toHaveBeenCalledExactlyOnceWith(input, expect.any(AbortSignal));
  });

  it('starts without waiting and cancels a running run', async () => {
    const { call, waitForRun } = await boot();
    const started = await call('POST', '/api/yuri/scripts/run', { source: 'await yuri.test.block();', name: 'Blocked' });
    expect(started.status).toBe(200);
    expect(started.body.run).toMatchObject({ status: 'running', taskName: 'Blocked' });
    const runId = started.body.run.id as string;
    expect((await call('POST', `/api/yuri/scripts/runs/${runId}/cancel`)).body).toEqual({ cancelled: true });
    expect(await waitForRun(runId)).toMatchObject({ status: 'cancelled' });
    expect((await call('POST', `/api/yuri/scripts/runs/${runId}/cancel`)).body).toEqual({ cancelled: false });
  });

  it('answers 409 already_running for a script task that is still running', async () => {
    const { call, createScriptTask, waitForRun } = await boot();
    const taskId = await createScriptTask('await yuri.test.block();');
    const first = await call('POST', `/api/yuri/scheduled-tasks/${taskId}/run`);
    expect(first.status).toBe(200);
    const runId = first.body.run.id as string;
    const second = await call('POST', `/api/yuri/scheduled-tasks/${taskId}/run`);
    expect(second.status).toBe(409);
    expect(second.body.code ?? second.body.error?.code).toBe('already_running');
    await call('POST', `/api/yuri/scripts/runs/${runId}/cancel`);
    expect(await waitForRun(runId)).toMatchObject({ status: 'cancelled' });
  });

  it('hides sessions created by a task run and records the provenance in metadata.yuri', async () => {
    const { call, createScriptTask, waitForRun, created, prompts, projectDir } = await boot();
    const taskId = await createScriptTask(
      `const s = await yuri.sessions.create({ directory: ${JSON.stringify(projectDir)}, prompt: 'Summarize' }); return s.sessionID;`,
    );
    const started = await call('POST', `/api/yuri/scheduled-tasks/${taskId}/run`);
    const finished = await waitForRun(started.body.run.id as string);
    expect(finished).toMatchObject({ status: 'success', result: 'ses_1' });
    expect(created).toHaveLength(1);
    expect(created[0].metadata).toEqual({
      yuri: { scheduledTask: { taskID: taskId, projectId: '', runId: finished.id } },
    });
    expect(created[0].title).toMatch(/^\[Scheduled\] Digest /);
    expect(isVisibleSession({ title: created[0].title, metadata: created[0].metadata })).toBe(false);
    expect(prompts[0]).toMatchObject({ sessionID: 'ses_1', text: 'Summarize' });
  });

  it('shows task-created sessions in the outer session list when visible: true and binds workspaceId for workspaces', async () => {
    const { call, createScriptTask, waitForRun, created, projectDir } = await boot();
    const subA = path.join(projectDir, 'sub-a');
    const subB = path.join(projectDir, 'sub-b');
    fs.mkdirSync(subA);
    fs.mkdirSync(subB);
    const addWs = await call('POST', '/api/yuri/scripts/run?wait=1', {
      source: `return await yuri.projects.add({ paths: [${JSON.stringify(subA)}, ${JSON.stringify(subB)}], label: 'Combo' });`,
    });
    const wsId = addWs.body.run.result.project.id as string;
    expect(addWs.body.run.result.project.paths).toEqual([subA, subB]);

    const taskId = await createScriptTask(
      `const s = await yuri.sessions.create({ project: ${JSON.stringify(wsId)}, prompt: 'Fix #13', title: 'CNB Issue #13: Fix login', visible: true }); return s.sessionID;`,
    );
    const started = await call('POST', `/api/yuri/scheduled-tasks/${taskId}/run`);
    const finished = await waitForRun(started.body.run.id as string);
    expect(finished).toMatchObject({ status: 'success', result: 'ses_1' });
    expect(created).toHaveLength(1);
    expect(created[0].title).toBe('CNB Issue #13: Fix login');
    expect(created[0].metadata).toEqual({
      yuri: {
        scheduledTask: { taskID: taskId, projectId: '', runId: finished.id, visible: true },
        workspaceId: wsId,
      },
    });
    expect(isVisibleSession({ title: created[0].title, metadata: created[0].metadata })).toBe(true);
  });

  it('hides adhoc sessions by default and opts into outer visibility with visible: true', async () => {
    const { run, created, ports, projectDir } = await boot();
    const hiddenSource = `const s = await yuri.sessions.create({ directory: ${JSON.stringify(projectDir)}, prompt: 'Do it', title: 'Hidden Work' }); return s.sessionID;`;
    const hiddenUser = await run(hiddenSource);
    expect(hiddenUser.body.run.status).toBe('success');
    expect(created[0].metadata).toEqual({ yuri: { script: { runId: hiddenUser.body.run.id, visible: false } } });
    expect(isVisibleSession({ title: created[0].title, metadata: created[0].metadata })).toBe(false);

    const hiddenAssistant = await ports.runScript!({ source: hiddenSource, assistantID: 'ast_1', wait: true });
    expect(hiddenAssistant.outcome).toMatchObject({ status: 'success' });
    expect(created[1].metadata).toEqual({ yuri: { assistant: { assistantID: 'ast_1' } } });
    expect(isVisibleSession({ title: created[1].title, metadata: created[1].metadata })).toBe(false);

    const visibleSource = `const s = await yuri.sessions.create({ directory: ${JSON.stringify(projectDir)}, prompt: 'Do it', title: 'Visible Work', visible: true }); return s.sessionID;`;
    expect((await run(visibleSource)).body.run.status).toBe('success');
    expect(created[2].metadata).toEqual({});
    expect(isVisibleSession({ title: created[2].title, metadata: created[2].metadata })).toBe(true);

    const visibleAssistant = await ports.runScript!({ source: visibleSource, assistantID: 'ast_1', wait: true });
    expect(visibleAssistant.outcome).toMatchObject({ status: 'success' });
    expect(created[3].metadata).toEqual({
      yuri: { assistant: { assistantID: 'ast_1' }, assigned: { from: 'contact', assistantID: 'ast_1' } },
    });
    expect(isVisibleSession({ title: created[3].title, metadata: created[3].metadata })).toBe(true);
  });

  it('cancels an assistant-started run when its signal aborts', async () => {
    const { ports, waitForRun } = await boot();
    const controller = new AbortController();
    const pending = ports.runScript!({ source: 'await yuri.test.block();', assistantID: 'ast_1', wait: true, signal: controller.signal });
    await sleep(100);
    controller.abort();
    const result = await pending;
    expect(result.outcome).toMatchObject({ status: 'cancelled' });
    expect(await waitForRun(result.runId)).toMatchObject({ status: 'cancelled', caller: { kind: 'assistant', assistantID: 'ast_1' } });
  });

  it('reads git state from the remote machine through its execution lease', async () => {
    const { run, ports } = await boot();
    const requested: string[] = [];
    let released = 0;
    (ports as Loose).acquireExecution = async () => ({
      api: {},
      projects: async () => [{ id: 'rprj', path: '/remote/repo' }],
      resolveDirectory: async () => '/remote/repo',
      json: async (url: string) => {
        requested.push(url);
        return url.startsWith('/api/git/diff?') ? { diff: 'patch' } : { isGitRepository: true, branch: 'main' };
      },
      release: () => { released += 1; },
    });
    const target = { hubId: 'hub', hostId: 'host', instanceId: 'inst' };
    const { body } = await run(`
      const target = ${JSON.stringify(target)};
      const status = await yuri.git.status({ project: 'rprj', target });
      const diff = await yuri.git.diff({ project: 'rprj', path: 'a.ts', target });
      return { branch: status.branch, diff: diff.diff };
    `);
    expect(body.run.status).toBe('success');
    expect(body.run.result).toEqual({ branch: 'main', diff: 'patch' });
    expect(requested).toEqual([
      '/api/git/status?directory=%2Fremote%2Frepo',
      '/api/git/diff?directory=%2Fremote%2Frepo&path=a.ts&staged=false&context=3',
    ]);
    expect(released).toBe(4);
  });

  it('keeps remote targets fail-closed', async () => {
    const { run } = await boot();
    const target = { hubId: 'hub', hostId: 'host', instanceId: 'inst' };
    const { body } = await run(`
      const outcome = {};
      try { await yuri.projects.list({ target: ${JSON.stringify(target)} }); } catch (e) { outcome.projects = e.code; }
      try { await yuri.sessions.read('ses_1', { target: ${JSON.stringify(target)} }); } catch (e) { outcome.sessions = e.code; }
      try { await yuri.git.status({ directory: '/tmp', target: ${JSON.stringify(target)} }); } catch (e) { outcome.git = e.code; }
      return outcome;
    `);
    expect(body.run.result.projects).toBe('remote_unavailable');
    expect(body.run.result.sessions).toBe('remote_unavailable');
    expect(body.run.result.git).toBe('remote_unavailable');
  });

  it('uses the target index, mutation routes, import and model preferences through its lease', async () => {
    const { run, ports } = await boot();
    const target = { hubId: 'hub', hostId: 'host', instanceId: 'inst' };
    const requests: Array<[string, string, unknown]> = [];
    let releases = 0;
    (ports as Loose).loadModels = async () => ({ models: [{ providerID: 'p', modelID: 'm', name: 'Remote' }] });
    (ports as Loose).readModelPreferences = () => { throw new Error('Local preferences called'); };
    (ports as Loose).acquireExecution = async (coordinate: unknown) => {
      expect(coordinate).toEqual(target);
      return {
        api: { session: {
          get: async () => ({ id: 'remote', directory: '/remote' }),
          update: async (input: unknown) => { requests.push(['SDK', 'update', input]); },
        } },
        json: async (url: string, init: RequestInit) => {
          requests.push([init.method ?? 'GET', url, init.body ? JSON.parse(String(init.body)) : null]);
          if (url === '/api/yuri/session-index') return { available: true, supportsTaskSettle: true, directories: [{ directory: '/remote', sessions: [
            { id: 'remote', time: { settled: 9, pinned: 8, archived: 7 } }, { id: 'active', time: { updated: 10 } },
          ] }] };
          if (url === '/api/config/settings') return { defaultModel: { providerID: 'p', modelID: 'm' }, defaultVariant: 'high', favoriteModels: [{ providerID: 'p', modelID: 'm' }] };
          if (url === '/api/yuri/sessions/import') return { imported: true, session: { id: 's' } };
          return {};
        },
        request: async (url: string, init: RequestInit) => {
          requests.push([init.method!, url, null]);
          return new Response(null, { status: 204 });
        },
        release: () => { releases += 1; },
      };
    };
    const { body } = await run(`
      const target = ${JSON.stringify(target)};
      const listed = await yuri.sessions.list({ target, settled: true });
      await yuri.sessions.update('remote', { target, title: 'Remote title', pinned: true });
      await yuri.sessions.settle('remote', { target });
      await yuri.sessions.unsettle('remote', { target });
      const imported = await yuri.sessions.import({ directory: '/remote', messages: [{ role: 'user', text: 'history' }] }, { target });
      const { preferences } = await yuri.models.list({ target });
      return { listed, imported, preferences };
    `);
    expect(body.run).toMatchObject({ status: 'success', result: {
      listed: { items: [{ sessionID: 'remote', settled: true, pinned: true, archivedAt: 7, target }] },
      imported: { imported: true, target },
      preferences: { defaultModel: { providerID: 'p', modelID: 'm', variant: 'high' }, favoriteModels: [{ providerID: 'p', modelID: 'm' }] },
    } });
    expect(body.run.result.listed.items).toHaveLength(1);
    expect(requests.map(([method, url]) => `${method} ${url}`)).toEqual([
      'GET /api/yuri/session-index', 'SDK update', 'PUT /api/yuri/sessions/remote/metadata',
      'POST /api/yuri/session-index/session/remote/pin', 'POST /api/yuri/session-index/session/remote/settle',
      'DELETE /api/yuri/session-index/session/remote/settle', 'POST /api/yuri/sessions/import', 'GET /api/config/settings',
    ]);
    expect(releases).toBe(6);
  });

  it('passes explicit model objects straight through even when the location catalog is still warming up', async () => {
    const { run, ports, switchedModels } = await boot();
    (ports as Loose).loadModels = async (input: Loose) =>
      input?.directory ? { models: [], connected: [], providers: [], catalogAvailable: true }
        : { models: [{ providerID: 'p', modelID: 'm', name: 'M' }], connected: ['p'], providers: [], catalogAvailable: true };
    const { body } = await run(`
      const model = await yuri.models.pick(['p/m']);
      return await yuri.sessions.create({ project: 'prj_1', prompt: 'hi', model });
    `);
    expect(body.run.status).toBe('success');
    expect(switchedModels[0].model).toMatchObject({ providerID: 'p', id: 'm' });
  });

  it('allows POST /api/yuri/scheduled-tasks without projectId for global scripts and rejects session-form without projectId', async () => {
    const { call } = await boot();
    const globalRes = await call('POST', '/api/yuri/scheduled-tasks', {
      name: 'Global via omit',
      schedule: { kind: 'daily', times: ['09:00'], timezone: 'UTC' },
      execution: { kind: 'script', source: 'return 1;' },
    });
    expect(globalRes.status).toBe(201);
    expect(globalRes.body.task.execution.kind).toBe('script');
    const fetched = await call('GET', `/api/yuri/scheduled-tasks/${globalRes.body.task.id}?projectId=`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.projectId).toBe('');

    const legacyRes = await call('POST', '/api/yuri/scheduled-tasks', {
      name: 'Legacy without project',
      schedule: { kind: 'daily', times: ['09:00'], timezone: 'UTC' },
      execution: { prompt: 'hi', providerID: 'p', modelID: 'm' },
    });
    expect(legacyRes.status).toBe(404);
  });
});
