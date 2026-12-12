import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildGatewayConfig, GatewayConfig, type GatewayConfigData } from '../../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive, type CanonicalEventBusService } from '../../core/event-bus.ts';
import { openSqliteDb, SqliteManagerLive } from '../../core/sqlite.ts';
import { ensureScheduledTaskSchema, makeScheduledTasksService } from '../automation/scheduled-tasks.ts';
import { makeScriptRunner } from '../scripts/runner.ts';
import { sessionProvenance } from '../scripts/handlers/sessions.ts';
import { makeAssistantsService } from './service.ts';
import { ensureAssistantSchema } from './schema.ts';
import { createAssistantTriggerManager } from './triggers.ts';

const dirs: string[] = [];
const cleanups: Array<() => Promise<unknown>> = [];
const makeTempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-assistant-triggers-'));
  dirs.push(dir);
  return dir;
};

const makeBus = async (config: GatewayConfigData): Promise<CanonicalEventBusService> => {
  const layer = CanonicalEventBusLive.pipe(
    Layer.provide(SqliteManagerLive),
    Layer.provide(Layer.succeed(GatewayConfig, config)),
  );
  const rt = ManagedRuntime.make(layer);
  cleanups.push(() => rt.dispose());
  return rt.runPromise(CanonicalEventBus);
};

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!().catch(() => undefined);
  }
  while (dirs.length) {
    fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('assistant Code Mode triggers', () => {
  const setup = async () => {
    const dir = makeTempDir();
    const assistantsDb = await openSqliteDb(path.join(dir, 'assistants.sqlite'));
    ensureAssistantSchema(assistantsDb, 1000);
    const tasksDb = await openSqliteDb(path.join(dir, 'scheduled-tasks.sqlite'));
    ensureScheduledTaskSchema(tasksDb);

    let now = 10_000;
    const clock = () => {
      now += 10;
      return now;
    };
    const config = buildGatewayConfig({ dataDir: dir, opencodeWorkspaceDir: dir });
    const bus = await makeBus(config);
    const scheduled = makeScheduledTasksService({
      db: tasksDb,
      bus,
      config,
      clock,
    });

    const recordedCalls: Array<{ name: string; args: unknown[]; ctx: Record<string, unknown> }> = [];
    const runner = makeScriptRunner({
      handlers: () => ({
        'test.record': async (args, ctx) => {
          recordedCalls.push({ name: 'test.record', args: [...args], ctx: { ...ctx } });
          return { ok: true, provenance: sessionProvenance(ctx) as any };
        },
        'test.slow': async (args) => {
          const ms = Number(args[0] ?? 40);
          await new Promise((resolve) => setTimeout(resolve, ms));
          return { waited: ms };
        },
      }),
      store: scheduled.scriptRunStore,
      clock,
    });

    const activeAssistants = new Set(['asst_1']);
    const manager = createAssistantTriggerManager({
      db: assistantsDb,
      clock,
      assertAssistantActive: (id) => {
        if (!activeAssistants.has(id)) throw Object.assign(new Error('not found'), { code: 'not_found' });
      },
      hasAssistant: (id) => activeAssistants.has(id),
      getScriptRunner: () => runner,
      triggerRuns: {
        list: (query) => scheduled.listRuns(query) as any,
        get: (runId) => scheduled.getRun(runId) as any,
        recordSkip: (input) => scheduled.scriptRunStore.recordTriggerSkip(input),
      },
      listProjects: () => [{ id: 'prj_a', path: path.join(dir, 'proj-a') }],
    });

    fs.mkdirSync(path.join(dir, 'proj-a'), { recursive: true });
    return { dir, assistantsDb, tasksDb, scheduled, runner, manager, recordedCalls, activeAssistants };
  };

  it('supports trigger CRUD, validation, and cascade removal when an assistant is removed', async () => {
    const { manager } = await setup();
    expect(() => manager.create('asst_1', { name: '', source: 'return 1;' })).toThrow();
    expect(() => manager.create('asst_1', { name: 'Bad kind', kind: 'unknown.event', source: 'return 1;' })).toThrow();
    expect(() => manager.create('asst_1', { name: 'Bad overlap', overlap: 'bogus', source: 'return 1;' })).toThrow();

    const created = manager.create('asst_1', {
      name: 'Review completed sessions',
      kind: 'session.settled',
      config: { projectId: 'prj_a', status: 'complete' },
      source: 'return { seen: run.event.data.sessionID };',
    });
    expect(created.enabled).toBe(true);
    expect(created.once).toBe(false);
    expect(created.overlap).toBe('queue');
    expect(manager.list('asst_1')).toHaveLength(1);

    const updated = manager.update('asst_1', created.id, { enabled: false, once: true, overlap: 'skip' });
    expect(updated.enabled).toBe(false);
    expect(updated.once).toBe(true);
    expect(updated.overlap).toBe('skip');

    manager.removeAssistant('asst_1');
    expect(manager.list('asst_1')).toEqual([]);
  });

  it('prefilters on the host without starting QuickJS, passes run.event/run.assistantId/run.state, and keeps scheduled-task history isolated', async () => {
    const { dir, manager, scheduled, recordedCalls } = await setup();
    const projectDir = fs.realpathSync(path.join(dir, 'proj-a'));

    const trig = manager.create('asst_1', {
      name: 'On project session complete',
      kind: 'session.settled',
      config: { projectId: 'prj_a', status: 'complete' },
      source: `
        run.state.count = (run.state.count || 0) + 1;
        const r = await yuri.test.record(run.assistantId, run.event.data.sessionID, run.state.count);
        return { count: run.state.count, sid: run.event.data.sessionID, assistantId: run.assistantId, meta: r.provenance.metadata };
      `,
    });

    // Non-matching status, directory, and system session must NOT start QuickJS.
    await manager.dispatch({ kind: 'session.settled', source: 'session', name: 'session.settled', id: 'e_err', data: { sessionID: 's1', status: 'error', directory: projectDir } });
    await manager.dispatch({ kind: 'session.settled', source: 'session', name: 'session.settled', id: 'e_other', data: { sessionID: 's2', status: 'complete', directory: '/other/dir' } });
    await manager.dispatch({ kind: 'session.settled', source: 'session', name: 'session.settled', id: 'e_sys', isSystemSession: true, data: { sessionID: 's3', status: 'complete', directory: projectDir } });
    await manager.waitUntilIdle();
    expect(recordedCalls).toHaveLength(0);

    // Matching event fires and persists run.state; duplicate event ID is deduplicated.
    await manager.dispatch({ kind: 'session.settled', source: 'session', name: 'session.settled', id: 'e_ok_1', data: { sessionID: 's_real', status: 'complete', directory: projectDir } });
    await manager.dispatch({ kind: 'session.settled', source: 'session', name: 'session.settled', id: 'e_ok_1', data: { sessionID: 's_real', status: 'complete', directory: projectDir } });
    await manager.waitUntilIdle();
    expect(recordedCalls).toHaveLength(1);

    // Second event sees incremented run.state.
    await manager.dispatch({ kind: 'session.settled', source: 'session', name: 'session.settled', id: 'e_ok_2', data: { sessionID: 's_real_2', status: 'complete', directory: projectDir } });
    await manager.waitUntilIdle();
    expect(recordedCalls).toHaveLength(2);

    const runs = manager.listRuns('asst_1', trig.id, { detail: true });
    expect(runs.runs).toHaveLength(2);
    expect(runs.runs[0]).toMatchObject({
      status: 'success',
      trigger: 'event',
      triggerId: trig.id,
      assistantId: 'asst_1',
      result: {
        count: 2,
        sid: 's_real_2',
        assistantId: 'asst_1',
        meta: { yuri: { assistantTrigger: { triggerId: trig.id, assistantId: 'asst_1', causalDepth: 1 } } },
      },
    });
    expect((runs.runs[0] as any).event?.data?.sessionID).toBe('s_real_2');

    // Scheduled task history query without triggerId must NOT include assistant trigger runs.
    expect(scheduled.listRuns({}).runs).toHaveLength(0);
  });

  it('enforces one-shot auto-disable, overlap skip, loop guard, and testRun without consuming once', async () => {
    const { manager, recordedCalls } = await setup();

    // 1. One-shot trigger + testRun does not consume `once`.
    const onceTrig = manager.create('asst_1', {
      name: 'Watch single session',
      kind: 'session.settled',
      config: { sessionId: 'ses_target', status: 'any' },
      once: true,
      source: 'await yuri.test.record(run.trigger, run.event.data.sessionID); return { ok: true };',
    });

    const tested = await manager.testRun('asst_1', onceTrig.id, { wait: true });
    expect((tested.run as any)?.status).toBe('success');
    expect((tested.run as any)?.trigger).toBe('manual');
    expect(manager.get('asst_1', onceTrig.id).enabled).toBe(true);

    await manager.dispatch({ kind: 'session.settled', source: 'session', name: 'session.settled', id: 'e_once_1', data: { sessionID: 'ses_target', status: 'complete' } });
    await manager.waitUntilIdle();
    expect(manager.get('asst_1', onceTrig.id).enabled).toBe(false);

    // 2. Overlap 'skip' records skipped(overlap) when an event arrives during an active run.
    const skipTrig = manager.create('asst_1', {
      name: 'Skip overlap',
      kind: 'session.settled',
      config: { status: 'complete' },
      overlap: 'skip',
      source: 'await yuri.test.slow(80); return { id: run.event.id };',
    });
    const first = manager.dispatch({ kind: 'session.settled', source: 'session', name: 'session.settled', id: 'ov_1', data: { sessionID: 'sa', status: 'complete' } });
    await first;
    const second = await manager.dispatch({ kind: 'session.settled', source: 'session', name: 'session.settled', id: 'ov_2', data: { sessionID: 'sb', status: 'complete' } });
    expect(second.skipped).toContain(skipTrig.id);
    await manager.waitUntilIdle();
    const skipRuns = manager.listRuns('asst_1', skipTrig.id);
    expect(skipRuns.runs.some((r: any) => r.status === 'skipped' && r.skipReason === 'overlap')).toBe(true);
    expect(skipRuns.runs.some((r: any) => r.status === 'success')).toBe(true);

    // 3. Loop guard: self-spawned session ignored; causalDepth >= 3 recorded as skipped(loop_guard).
    const loopTrig = manager.create('asst_1', {
      name: 'Loop guarded',
      kind: 'session.settled',
      config: { status: 'complete', includeSystemSessions: true },
      source: 'await yuri.test.record("loop"); return true;',
    });
    const beforeCalls = recordedCalls.length;
    await manager.dispatch({
      kind: 'session.settled',
      source: 'session',
      name: 'session.settled',
      id: 'self_evt',
      originTriggerId: loopTrig.id,
      causalDepth: 1,
      data: { sessionID: 's_self', status: 'complete' },
    });
    await manager.dispatch({
      kind: 'session.settled',
      source: 'session',
      name: 'session.settled',
      id: 'deep_evt',
      originTriggerId: 'trig_other',
      causalDepth: 3,
      data: { sessionID: 's_deep', status: 'complete' },
    });
    await manager.waitUntilIdle();
    expect(recordedCalls.length).toBe(beforeCalls);
    expect(manager.listRuns('asst_1', loopTrig.id).runs).toEqual([
      expect.objectContaining({ status: 'skipped', skipReason: 'loop_guard' }),
    ]);
  });

  it('supports registering future custom event sources via registerSource', async () => {
    const { manager } = await setup();
    manager.registerSource({
      kind: 'plugin:github/issue.opened',
      normalizeConfig: (raw) => (raw && typeof raw === 'object' ? (raw as any) : {}),
      matches: (trigger, event) => (trigger.config as any).repo === event.data.repo,
      sampleEvent: (_t, at) => ({ source: 'plugin:github', name: 'issue.opened', id: 's', at, data: { repo: 'yuri' } }),
    });
    const trig = manager.create('asst_1', {
      name: 'New GitHub issue',
      kind: 'plugin:github/issue.opened',
      config: { repo: 'yee94/yuri' },
      source: 'return { issue: run.event.data.number };',
    });
    await manager.dispatch({
      kind: 'plugin:github/issue.opened',
      source: 'plugin:github',
      name: 'issue.opened',
      id: 'gh_42',
      data: { repo: 'yee94/yuri', number: 42 },
    });
    await manager.waitUntilIdle();
    const runs = manager.listRuns('asst_1', trig.id, { detail: true });
    expect(runs.runs[0]).toMatchObject({ status: 'success', result: { issue: 42 } });
  });

  it('recovers interrupted events without replaying and drains pending events after restart', async () => {
    const { assistantsDb, manager } = await setup();
    const trig = manager.create('asst_1', {
      name: 'Restart recovery',
      kind: 'session.settled',
      config: { status: 'complete' },
      source: 'return { id: run.event.id };',
    });
    assistantsDb
      .prepare(
        `INSERT INTO assistant_trigger_event (trigger_id, assistant_id, event_id, source, name, payload, received_at, status)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        trig.id,
        'asst_1',
        'evt_was_running',
        'session',
        'session.settled',
        JSON.stringify({ event: { source: 'session', name: 'session.settled', id: 'evt_was_running', at: 100, data: { sessionID: 's_old', status: 'complete' } }, causalDepth: 0 }),
        100,
        'running',
      );
    assistantsDb
      .prepare(
        `INSERT INTO assistant_trigger_event (trigger_id, assistant_id, event_id, source, name, payload, received_at, status)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        trig.id,
        'asst_1',
        'evt_was_pending',
        'session',
        'session.settled',
        JSON.stringify({ event: { source: 'session', name: 'session.settled', id: 'evt_was_pending', at: 200, data: { sessionID: 's_new', status: 'complete' } }, causalDepth: 0 }),
        200,
        'pending',
      );

    manager.recoverAndDrain();
    await manager.waitUntilIdle();

    const runs = manager.listRuns('asst_1', trig.id, { detail: true });
    expect(runs.runs).toHaveLength(1);
    expect(runs.runs[0]).toMatchObject({ status: 'success', result: { id: 'evt_was_pending' } });
  });

  it('end-to-end: live CanonicalEventBus session.status idle fires assistant trigger through AssistantsService', async () => {
    const dir = makeTempDir();
    const projectDir = path.join(dir, 'repo');
    fs.mkdirSync(projectDir, { recursive: true });

    const config = buildGatewayConfig({ dataDir: dir, opencodeWorkspaceDir: dir });
    const bus = await makeBus(config);
    const assistantsDb = await openSqliteDb(path.join(dir, 'assistants.sqlite'));
    const tasksDb = await openSqliteDb(path.join(dir, 'scheduled-tasks.sqlite'));
    ensureScheduledTaskSchema(tasksDb);
    const scheduled = makeScheduledTasksService({
      db: tasksDb,
      bus,
      config,
    });

    const observed: Array<Record<string, unknown>> = [];
    const runner = makeScriptRunner({
      handlers: () => ({
        'test.capture': async (args) => {
          observed.push(args[0] as Record<string, unknown>);
          return { captured: true };
        },
      }),
      store: scheduled.scriptRunStore,
    });

    const assistants = makeAssistantsService(
      config,
      assistantsDb,
      bus,
      {
        scriptRunner: () => runner,
        triggerRuns: {
          list: (query) => scheduled.listRuns(query) as any,
          get: (runId) => scheduled.getRun(runId) as any,
          recordSkip: (input) => scheduled.scriptRunStore.recordTriggerSkip(input),
        },
        openCodeClient: () => ({
          session: {
            get: vi.fn(async ({ sessionID }: { sessionID: string }) => ({
              data: { id: sessionID, title: 'Fix bug', directory: projectDir, metadata: {} },
            })),
            messages: vi.fn(async () => ({
              data: [{ info: { id: 'msg_done_1', role: 'assistant', time: { completed: Date.now() } }, parts: [{ type: 'text', text: 'All tests passed.' }] }],
            })),
          },
        }),
      },
    );

    try {
      const bot = assistants.createAssistant({ name: 'Reviewer', providerID: 'openai', modelID: 'gpt-5' });
      const trig = assistants.createTrigger(bot.id, {
        name: 'Auto check completed chats',
        kind: 'session.settled',
        config: { directory: projectDir, status: 'complete' },
        source: `
          await yuri.test.capture({
            assistantId: run.assistantId,
            sessionID: run.event.data.sessionID,
            title: run.event.data.title,
            lastText: run.event.data.lastText,
          });
          return { done: true };
        `,
      });

      await Effect.runPromise(
        bus.publish({
          type: 'session.status',
          sessionId: 'ses_live_1',
          directory: projectDir,
          properties: { sessionID: 'ses_live_1', status: { type: 'idle' } },
          persist: false,
        }),
      );

      // Wait briefly for the async watch fiber + trigger drain to complete.
      for (let i = 0; i < 40 && observed.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await assistants.waitUntilTriggersIdle();

      expect(observed).toEqual([
        {
          assistantId: bot.id,
          sessionID: 'ses_live_1',
          title: 'Fix bug',
          lastText: 'All tests passed.',
        },
      ]);
      const runs = assistants.listTriggerRuns(bot.id, trig.id, { detail: true });
      expect(runs.runs).toHaveLength(1);
      expect(runs.runs[0]).toMatchObject({ status: 'success', trigger: 'event', result: { done: true } });
    } finally {
      await assistants.close();
    }
  });

  it('HTTP routes /api/yuri/assistants/:id/triggers* and /api/yuri/scripts/run with event + assistantId work end to end', async () => {
    const { GatewayRouter } = await import('../../core/router.ts');
    const { registerAssistantsAndAutomationRoutes } = await import('./index.ts');
    const { registerScriptRoutes } = await import('../scripts/routes.ts');

    const dir = makeTempDir();
    const config = buildGatewayConfig({ dataDir: dir, opencodeWorkspaceDir: dir });
    const bus = await makeBus(config);
    const assistantsDb = await openSqliteDb(path.join(dir, 'assistants.sqlite'));
    const tasksDb = await openSqliteDb(path.join(dir, 'scheduled-tasks.sqlite'));
    ensureScheduledTaskSchema(tasksDb);
    const scheduled = makeScheduledTasksService({ db: tasksDb, bus, config });

    const runner = makeScriptRunner({
      handlers: () => ({}),
      store: scheduled.scriptRunStore,
    });
    const assistants = makeAssistantsService(config, assistantsDb, bus, {
      scriptRunner: () => runner,
      triggerRuns: {
        list: (query) => scheduled.listRuns(query) as any,
        get: (runId) => scheduled.getRun(runId) as any,
        recordSkip: (input) => scheduled.scriptRunStore.recordTriggerSkip(input),
      },
    });
    try {
      const bot = assistants.createAssistant({ name: 'AutoBot', providerID: 'openai', modelID: 'gpt-5' });
      const router = new GatewayRouter();
      registerAssistantsAndAutomationRoutes(router, {
        assistants,
        scheduledTasks: scheduled,
        channels: {} as any,
        weixin: {} as any,
        policies: { permission: {} as any, question: {} as any },
      });
      registerScriptRoutes(router, {
        runner: () => runner,
        scheduledTasks: scheduled,
      });

      const call = async (method: string, urlPath: string, body?: unknown) => {
        const res = await Effect.runPromise(
          router.handle(
            new Request(`http://127.0.0.1${urlPath}`, {
              method,
              headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
              body: body !== undefined ? JSON.stringify(body) : undefined,
            }),
          ),
        );
        return { status: res.status, body: await res.json() };
      };

      const created = await call('POST', `/api/yuri/assistants/${bot.id}/triggers`, {
        name: 'On chat done',
        kind: 'session.settled',
        config: { status: 'complete' },
        source: 'return { a: run.assistantId, s: run.event?.data?.sessionID };',
      });
      expect(created.status).toBe(201);
      const tid = created.body.trigger.id;

      const listed = await call('GET', `/api/yuri/assistants/${bot.id}/triggers`);
      expect(listed.status).toBe(200);
      expect(listed.body.triggers).toHaveLength(1);
      expect(listed.body.kinds).toContain('session.settled');

      const tested = await call('POST', `/api/yuri/assistants/${bot.id}/triggers/${tid}/test?wait=1`, {
        event: { source: 'session', name: 'session.settled', data: { sessionID: 'ses_http', status: 'complete' } },
      });
      expect(tested.status).toBe(200);
      expect(tested.body.run).toMatchObject({
        status: 'success',
        trigger: 'manual',
        result: { a: bot.id, s: 'ses_http' },
      });

      const runs = await call('GET', `/api/yuri/assistants/${bot.id}/triggers/${tid}/runs?detail=1`);
      expect(runs.status).toBe(200);
      expect(runs.body.runs).toHaveLength(1);

      const dry = await call('POST', '/api/yuri/scripts/run?wait=1', {
        name: 'Dry trigger',
        assistantId: bot.id,
        event: { source: 'session', name: 'session.settled', id: 'dry_1', at: 1, data: { sessionID: 'ses_dry', status: 'complete' } },
        source: 'return { a: run.assistantId, sid: run.event.data.sessionID };',
      });
      expect(dry.status).toBe(200);
      expect(dry.body.run).toMatchObject({ status: 'success', result: { a: bot.id, sid: 'ses_dry' } });

      const patched = await call('PATCH', `/api/yuri/assistants/${bot.id}/triggers/${tid}`, { enabled: false });
      expect(patched.status).toBe(200);
      expect(patched.body.trigger.enabled).toBe(false);

      const deleted = await call('DELETE', `/api/yuri/assistants/${bot.id}/triggers/${tid}`);
      expect(deleted.status).toBe(200);
      expect((await call('GET', `/api/yuri/assistants/${bot.id}/triggers`)).body.triggers).toEqual([]);

      // Active session watches and project watches also surface automatically in GET /triggers (read-only).
      assistants.watchSession(bot.id, { sessionID: 'ses_active_1', directory: dir, status: 'busy' });
      assistants.configureProjectWatch(bot.id, {
        projectID: 'prj_watch',
        directory: dir,
        enabled: true,
        instructions: 'Review every completed session.',
        qaModel: { providerID: 'openai', modelID: 'gpt-5' },
        fixerModel: null,
      });
      const projected = await call('GET', `/api/yuri/assistants/${bot.id}/triggers`);
      expect(projected.status).toBe(200);
      expect(projected.body.triggers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'watch:session:ses_active_1',
            origin: 'session_watch',
            readonly: true,
            once: true,
            config: expect.objectContaining({ sessionId: 'ses_active_1' }),
          }),
          expect.objectContaining({
            origin: 'project_watch',
            readonly: true,
            once: false,
            config: expect.objectContaining({ projectId: 'prj_watch' }),
          }),
        ]),
      );
    } finally {
      await assistants.close();
    }
  });
});
