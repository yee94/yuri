import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildGatewayConfig } from '../../core/config.ts';
import { openSqliteDb } from '../../core/sqlite.ts';
import {
  ScriptRunnerError,
  type ScriptRunBegin,
  type ScriptRunOutcome,
  type ScriptRunRequest,
  type ScriptRunner,
} from '../scripts/contract.ts';
import { ensureScheduledTaskSchema, makeScheduledTasksService } from './scheduled-tasks.ts';

const daily = { kind: 'daily' as const, times: ['09:00'], timezone: 'UTC' };
const sessionExecution = { prompt: 'Summarize', providerID: 'openai', modelID: 'gpt-5' };

describe('scheduled script tasks', () => {
  let tmpDir: string;
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-scheduled-script-'));
  });
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Fake runner that records through the real run store, like the production runner does. */
  function fakeRunner(getStore: () => { begin(run: ScriptRunBegin): Promise<void> }) {
    const requests: ScriptRunRequest[] = [];
    const cancelled: string[] = [];
    const running = new Set<string>();
    let overlap = false;
    let counter = 0;
    const runner: ScriptRunner = {
      async start(request) {
        requests.push(request);
        if (overlap) throw new ScriptRunnerError('overlap', 'already running');
        const runId = `run_fake_${++counter}`;
        await getStore().begin({
          runId,
          trigger: request.trigger,
          caller: request.caller,
          task: request.task,
          name: request.name ?? 'Script',
          source: request.source,
          startedAt: 1_000,
        });
        running.add(runId);
        return { runId, done: new Promise<ScriptRunOutcome>(() => undefined) };
      },
      cancel(runId) {
        cancelled.push(runId);
        return running.delete(runId);
      },
      isTaskRunning: () => overlap,
    };
    return { runner, requests, cancelled, setOverlap: (value: boolean) => (overlap = value) };
  }

  async function createHarness(options: { withRunner?: boolean; clock?: () => number } = {}) {
    const db = await openSqliteDb(':memory:');
    cleanups.push(() => db.close());
    const events: Array<Record<string, any>> = [];
    let service!: ReturnType<typeof makeScheduledTasksService>;
    const fake = fakeRunner(() => service.scriptRunStore);
    service = makeScheduledTasksService({
      config: buildGatewayConfig({ dataDir: tmpDir, devMode: false }),
      db,
      bus: {
        publish: (event: Record<string, unknown>) => {
          events.push(event);
          return Effect.succeed(event);
        },
      } as never,
      clock: options.clock ?? (() => 5_000),
      ports: { listProjects: async () => [{ id: 'p1', paths: ['/work/p1'] }] },
      scriptRunner: options.withRunner === false ? () => null : () => fake.runner,
    });
    return { db, service, events, ...fake };
  }

  const outcome = (runId: string, patch: Partial<ScriptRunOutcome> = {}): ScriptRunOutcome => ({
    runId,
    status: 'success',
    trace: [],
    logs: '',
    startedAt: 1_000,
    finishedAt: 1_500,
    ...patch,
  });

  it('adds the script columns to an existing database without them, idempotently', async () => {
    const db = await openSqliteDb(':memory:');
    cleanups.push(() => db.close());
    db.exec(`
      CREATE TABLE scheduled_task (
        project_id TEXT NOT NULL, task_id TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL,
        schedule TEXT NOT NULL, execution TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        next_run_at INTEGER, last_run_at INTEGER, last_status TEXT, last_error TEXT, last_session_id TEXT,
        PRIMARY KEY (project_id, task_id)
      );
      CREATE TABLE scheduled_task_run (
        run_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL, task_name TEXT NOT NULL,
        trigger TEXT NOT NULL, status TEXT NOT NULL, session_id TEXT, directory TEXT, error TEXT,
        started_at INTEGER NOT NULL, finished_at INTEGER, duration_ms INTEGER
      );
      INSERT INTO scheduled_task VALUES ('p1','t_old','Old',1,'${JSON.stringify(daily)}','${JSON.stringify(sessionExecution)}',1,1,NULL,NULL,NULL,NULL,NULL);
      INSERT INTO scheduled_task_run (run_id,project_id,task_id,task_name,trigger,status,started_at)
        VALUES ('run_old','p1','t_old','Old','manual','success',10);
    `);
    ensureScheduledTaskSchema(db);
    ensureScheduledTaskSchema(db);
    const columns = (table: string) =>
      db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all<{ name: string }>().map((c) => c.name);
    expect(columns('scheduled_task')).toContain('script_state');
    expect(columns('scheduled_task_run')).toEqual(
      expect.arrayContaining(['caller', 'source_snapshot', 'trace', 'logs', 'result', 'skip_reason']),
    );
    const service = makeScheduledTasksService({
      config: buildGatewayConfig({ dataDir: tmpDir, devMode: false }),
      db,
      bus: { publish: (event: unknown) => Effect.succeed(event) } as never,
    });
    expect(service.get('t_old', 'p1').task.execution).toMatchObject({ ...sessionExecution, kind: 'script' });
    const { runs } = service.listRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]).not.toHaveProperty('caller');
  });

  it('upserts, normalizes and validates script executions', async () => {
    const { service } = await createHarness();
    const created = await service.upsert('p1', {
      name: 'Digest',
      schedule: daily,
      execution: { kind: 'script', source: '  return 1;\n', prompt: 'ignored', providerID: 'x' },
    });
    expect(created.task.execution).toEqual({ kind: 'script', source: '  return 1;\n' });

    const edited = await service.patch(created.task.id, { execution: { source: 'return 2;' } }, 'p1');
    expect(edited.task.execution).toEqual({ kind: 'script', source: 'return 2;' });
    const renamed = await service.patch(created.task.id, { name: 'Renamed' }, 'p1');
    expect(renamed.task.execution).toEqual({ kind: 'script', source: 'return 2;' });

    await expect(
      service.upsert('p1', { name: 'Bad', schedule: daily, execution: { kind: 'script', source: '   ' } }),
    ).rejects.toMatchObject({ code: 'validation_error' });
    await expect(
      service.upsert('p1', { name: 'Bad', schedule: daily, execution: { kind: 'shell', source: 'x' } }),
    ).rejects.toMatchObject({ code: 'validation_error' });

    const toSession = await service.patch(created.task.id, { execution: { kind: 'session', ...sessionExecution } }, 'p1');
    expect(toSession.task.execution).toMatchObject({ ...sessionExecution, kind: 'script' });
    const backToScript = await service.patch(created.task.id, { execution: { kind: 'script', source: 'return 3;' } }, 'p1');
    expect(backToScript.task.execution).toEqual({ kind: 'script', source: 'return 3;' });
  });

  it('supports global script tasks and keeps per-project listing correct', async () => {
    const { service } = await createHarness();
    const global = await service.upsert('', {
      name: 'Global',
      schedule: daily,
      execution: { kind: 'script', source: 'return 1;' },
    });
    const scoped = await service.upsert('p1', {
      name: 'Scoped',
      schedule: daily,
      execution: { kind: 'script', source: 'return 2;' },
    });
    expect(global.created).toBe(true);
    expect(global.tasks.map((task) => task.name)).toEqual(['Global']);
    expect(scoped.tasks.map((task) => task.name)).toEqual(['Scoped']);
    expect(service.get(global.task.id).projectId).toBe('');
    expect((await service.listForProject('')).map((task) => task.name)).toEqual(['Global']);
    expect((await service.listForProject('p1')).map((task) => task.name)).toEqual(['Scoped']);
    expect(service.list().map((entry) => entry.task.name).sort()).toEqual(['Global', 'Scoped']);
    expect(service.list('').map((entry) => entry.task.name)).toEqual(['Global']);

    await expect(
      service.upsert('', { name: 'No project', schedule: daily, execution: sessionExecution }),
    ).rejects.toMatchObject({ _tag: 'GatewayNotFoundError', resource: 'project' });
    await expect(
      service.upsert('missing', { name: 'Ghost', schedule: daily, execution: { kind: 'script', source: 'x' } }),
    ).rejects.toMatchObject({ _tag: 'GatewayNotFoundError', resource: 'project' });

    const removed = await service.remove(global.task.id);
    expect(removed).toMatchObject({ deleted: true, projectId: '', tasks: [] });
  });

  it('dispatches due script tasks through the runner and disables once-schedules', async () => {
    let now = Date.UTC(2026, 0, 1, 8, 59, 0);
    const { service, requests, db, events } = await createHarness({ clock: () => now });
    const created = await service.upsert('p1', {
      name: 'Digest',
      schedule: { kind: 'once', date: '2026-01-01', time: '09:00', timezone: 'UTC' },
      execution: { kind: 'script', source: 'return 1;' },
    });
    expect(created.task.state.nextRunAt).toBe(Date.UTC(2026, 0, 1, 9, 0, 0));
    now = Date.UTC(2026, 0, 1, 9, 0, 5);
    await service.tick();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      source: 'return 1;',
      name: 'Digest',
      trigger: 'scheduled',
      caller: { kind: 'user' },
      task: { taskId: created.task.id, projectId: 'p1', name: 'Digest' },
      scheduledAt: Date.UTC(2026, 0, 1, 9, 0, 0),
    });
    expect(service.get(created.task.id, 'p1').task.state.nextRunAt).toBeNull();
    const run = db.prepare('SELECT * FROM scheduled_task_run').get<Record<string, unknown>>()!;
    expect(run).toMatchObject({ status: 'running', trigger: 'scheduled', source_snapshot: 'return 1;' });
    expect(events.some((e) => e.type === 'yuri:scheduled-task-ran' && e.properties.status === 'running')).toBe(true);
    await service.tick();
    expect(requests).toHaveLength(1);
  });

  it('runNow dispatches manual script runs and returns the running record', async () => {
    const { service, requests } = await createHarness();
    const created = await service.upsert('', {
      name: 'Global digest',
      schedule: daily,
      execution: { kind: 'script', source: 'return 1;' },
    });
    const result = await service.runNow(created.task.id);
    expect(result.ok).toBe(true);
    expect(result.projectId).toBe('');
    expect(result.run).toMatchObject({ status: 'running', trigger: 'manual', caller: { kind: 'user' } });
    expect(requests[0]).toMatchObject({ trigger: 'manual', task: { projectId: '', taskId: created.task.id } });
    expect(requests[0]).not.toHaveProperty('scheduledAt');
  });

  it('records an overlap skip for scheduled triggers and a 409 for manual ones', async () => {
    let now = 10_000;
    const { service, setOverlap } = await createHarness({ clock: () => now });
    const created = await service.upsert('p1', {
      name: 'Digest',
      schedule: { kind: 'cron', cron: '* * * * *', timezone: 'UTC' },
      execution: { kind: 'script', source: 'return 1;' },
    });
    setOverlap(true);
    now = Date.UTC(2030, 0, 1, 0, 1, 0);
    await service.tick();
    const [skipped] = service.listRuns({ taskId: created.task.id }).runs;
    expect(skipped).toMatchObject({ status: 'skipped', skipReason: 'overlap', trigger: 'scheduled', caller: { kind: 'user' } });
    expect(service.get(created.task.id, 'p1').task.state.lastStatus).not.toBe('skipped');

    await expect(service.runNow(created.task.id, 'p1')).rejects.toMatchObject({ status: 409, code: 'already_running' });
    expect(service.listRuns({ taskId: created.task.id }).runs).toHaveLength(1);
  });

  it('fails the run visibly when no script runner is configured', async () => {
    const { service } = await createHarness({ withRunner: false });
    const created = await service.upsert('p1', {
      name: 'Digest',
      schedule: daily,
      execution: { kind: 'script', source: 'return 1;' },
    });
    const result = await service.runNow(created.task.id, 'p1');
    expect(result.ok).toBe(false);
    expect(result.run).toMatchObject({ status: 'error', error: 'Script runtime is unavailable', errorCode: 'runtime_unavailable' });
    expect(result.task?.state).toMatchObject({ lastStatus: 'error', lastError: 'Script runtime is unavailable' });
  });

  it('round-trips begin/finish with state write-back and lastRun', async () => {
    const { service, db, events } = await createHarness();
    const created = await service.upsert('p1', {
      name: 'Digest',
      schedule: daily,
      execution: { kind: 'script', source: 'return 1;' },
    });
    const task = { taskId: created.task.id, projectId: 'p1', name: 'Digest' };
    const store = service.scriptRunStore;

    expect(await store.loadTaskMemory(task)).toEqual({ state: {}, lastRun: null });

    await store.begin({
      runId: 'run_a',
      trigger: 'manual',
      caller: { kind: 'assistant', assistantID: 'as_1' },
      task,
      name: 'Digest',
      source: 'return 1;',
      startedAt: 1_000,
    });
    expect(service.get(task.taskId, 'p1').task.state).toMatchObject({ lastStatus: 'running', lastRunAt: 1_000 });
    expect(await store.loadTaskMemory(task)).toMatchObject({ lastRun: null });

    await store.finish({
      outcome: outcome('run_a', {
        result: { ok: true },
        trace: [{ seq: 1, line: 1, name: 'projects.list', args: '[]', ok: true, startedAt: 1_100, durationMs: 5 }],
        logs: '[info] hi',
      }),
      state: { cursor: 42 },
    });
    const detail = service.getRun('run_a')!;
    expect(detail).toMatchObject({
      status: 'success',
      caller: { kind: 'assistant', assistantID: 'as_1' },
      result: { ok: true },
      logs: '[info] hi',
      sourceSnapshot: 'return 1;',
      durationMs: 500,
      finishedAt: 1_500,
      error: null,
    });
    expect(detail.trace).toHaveLength(1);
    const listed = service.listRuns({ taskId: task.taskId }).runs[0]!;
    expect(listed).toMatchObject({ id: 'run_a', result: { ok: true } });
    expect(listed).not.toHaveProperty('trace');
    expect(service.listRuns({ detail: true }).runs[0]).toHaveProperty('trace');
    expect(service.get(task.taskId, 'p1').task.state).toMatchObject({ lastStatus: 'success', lastError: null });
    expect(await store.loadTaskMemory(task)).toEqual({
      state: { cursor: 42 },
      lastRun: { at: 1_000, status: 'success' },
    });
    expect(events.filter((e) => e.type === 'yuri:scheduled-task-ran').map((e) => e.properties.status)).toEqual([
      'running',
      'success',
    ]);

    // A failed run records the error and leaves the previous state untouched.
    await store.begin({ runId: 'run_b', trigger: 'scheduled', caller: { kind: 'user' }, task, name: 'Digest', source: 's', startedAt: 2_000 });
    await store.finish({
      outcome: outcome('run_b', { status: 'error', error: { code: 'script_error', message: 'boom', line: 3 }, startedAt: 2_000, finishedAt: 2_100 }),
    });
    expect(service.getRun('run_b')).toMatchObject({ status: 'error', error: 'boom (line 3)', errorCode: 'script_error', errorLine: 3 });
    expect(service.get(task.taskId, 'p1').task.state).toMatchObject({ lastStatus: 'error', lastError: 'boom (line 3)' });
    expect((await store.loadTaskMemory(task)).state).toEqual({ cursor: 42 });

    // A skip reports its reason and may still write state back.
    await store.begin({ runId: 'run_c', trigger: 'scheduled', caller: { kind: 'user' }, task, name: 'Digest', source: 's', startedAt: 3_000 });
    await store.finish({
      outcome: outcome('run_c', { status: 'skipped', skipReason: 'nothing new', startedAt: 3_000, finishedAt: 3_001 }),
      state: { cursor: 43 },
    });
    expect(service.getRun('run_c')).toMatchObject({ status: 'skipped', skipReason: 'nothing new' });
    expect(await store.loadTaskMemory(task)).toEqual({ state: { cursor: 43 }, lastRun: { at: 3_000, status: 'skipped' } });
    expect(db.prepare('SELECT COUNT(*) AS n FROM scheduled_task_run').get<{ n: number }>()!.n).toBe(3);
  });

  it('stores adhoc runs with an empty task id and no task bookkeeping', async () => {
    const { service } = await createHarness();
    const store = service.scriptRunStore;
    const globalTask = await service.upsert('', {
      name: 'Global Digest',
      schedule: daily,
      execution: { kind: 'script', source: 'return 1;' },
    });
    await store.begin({
      runId: 'run_task',
      trigger: 'manual',
      caller: { kind: 'user' },
      task: { taskId: globalTask.task.id, projectId: '', name: 'Global Digest' },
      name: 'Global Digest',
      source: 'return 1;',
      startedAt: 900,
    });
    await store.finish({ outcome: outcome('run_task', { result: 1, startedAt: 900, finishedAt: 950 }) });
    await store.begin({ runId: 'run_adhoc', trigger: 'adhoc', caller: { kind: 'session', sessionID: 's1' }, task: null, name: 'Quick', source: 'return 1', startedAt: 1_000 });
    await store.finish({ outcome: outcome('run_adhoc', { result: 7 }) });
    expect(service.getRun('run_adhoc')).toMatchObject({
      taskId: '',
      projectId: '',
      taskName: 'Quick',
      trigger: 'adhoc',
      status: 'success',
      result: 7,
      caller: { kind: 'session', sessionID: 's1' },
    });
    expect(service.listRuns().runs.map((run) => run.id)).toEqual(['run_task']);
    expect(service.listRuns({ projectId: '' }).runs.map((run) => run.id)).toEqual(['run_task']);
    expect(service.listPendingResults().runs.map((run) => run.id)).toEqual(['run_task']);
  });

  it('treats malformed or non-object script_state as empty', async () => {
    const { service, db } = await createHarness();
    const created = await service.upsert('p1', {
      name: 'Digest',
      schedule: daily,
      execution: { kind: 'script', source: 'return 1;' },
    });
    const task = { taskId: created.task.id, projectId: 'p1', name: 'Digest' };
    for (const bad of ['{not json', '[1,2]', '"text"', 'null']) {
      db.prepare('UPDATE scheduled_task SET script_state=? WHERE task_id=?').run(bad, task.taskId);
      expect((await service.scriptRunStore.loadTaskMemory(task)).state).toEqual({});
    }
    expect((await service.scriptRunStore.loadTaskMemory({ taskId: 'gone', projectId: 'p1', name: 'x' })).state).toEqual({});
  });

  it('marks unfinished script runs interrupted on recovery including legacy session runs', async () => {
    const { service, db } = await createHarness();
    const created = await service.upsert('p1', {
      name: 'Digest',
      schedule: daily,
      execution: { kind: 'script', source: 'return 1;' },
    });
    const task = { taskId: created.task.id, projectId: 'p1', name: 'Digest' };
    await service.scriptRunStore.begin({ runId: 'run_script', trigger: 'manual', caller: { kind: 'user' }, task, name: 'Digest', source: 's', startedAt: 1_000 });
    await service.scriptRunStore.begin({ runId: 'run_adhoc', trigger: 'adhoc', caller: { kind: 'user' }, task: null, name: 'Quick', source: 's', startedAt: 1_000 });
    db.prepare(
      "INSERT INTO scheduled_task_run (run_id,project_id,task_id,task_name,trigger,status,session_id,started_at) VALUES ('run_session','p1','t_sess','S','manual','running','ses_1',1000)",
    ).run();

    expect(await service.recoverInterruptedScriptRuns()).toBe(3);
    expect(service.getRun('run_script')).toMatchObject({ status: 'error', error: 'interrupted', errorCode: 'interrupted', finishedAt: 5_000 });
    expect(service.getRun('run_adhoc')).toMatchObject({ status: 'error', error: 'interrupted' });
    expect(service.getRun('run_session')).toMatchObject({ status: 'error', error: 'interrupted', sessionId: 'ses_1' });
    expect(service.sessionTaskKeys(['ses_1']).get('ses_1')).toBe('["p1","t_sess"]');
    expect(service.get(task.taskId, 'p1').task.state).toMatchObject({ lastStatus: 'error', lastError: 'interrupted' });
    expect(await service.recoverInterruptedScriptRuns()).toBe(0);
  });

  it('keeps long-running script runs out of the session max-run timeout', async () => {
    let now = 1_000;
    const { service } = await createHarness({ clock: () => now });
    await service.scriptRunStore.begin({ runId: 'run_long', trigger: 'adhoc', caller: { kind: 'user' }, task: null, name: 'Long', source: 's', startedAt: 1_000 });
    now += 10 * 60 * 60 * 1000;
    await service.tick();
    expect(service.getRun('run_long')).toMatchObject({ status: 'running' });
  });

  it('cancels running script runs through the runner and reports unknown or finished runs as false', async () => {
    const { service, cancelled } = await createHarness();
    const created = await service.upsert('p1', {
      name: 'Digest',
      schedule: daily,
      execution: { kind: 'script', source: 'return 1;' },
    });
    const started = await service.runNow(created.task.id, 'p1');
    const runId = started.run!.id;
    expect(service.cancelRun(runId)).toBe(true);
    expect(cancelled).toEqual([runId]);
    // The fake runner no longer owns it, mirroring a run that ended meanwhile.
    expect(service.cancelRun(runId)).toBe(false);
    expect(cancelled).toEqual([runId, runId]);

    expect(service.cancelRun('run_missing')).toBe(false);
    await service.scriptRunStore.finish({ outcome: outcome(runId, { status: 'cancelled' }) });
    expect(service.getRun(runId)).toMatchObject({ status: 'cancelled' });
    // Finished runs never reach the runner.
    expect(service.cancelRun(runId)).toBe(false);
    expect(cancelled).toEqual([runId, runId]);
  });
});
