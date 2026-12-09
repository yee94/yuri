import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildGatewayConfig } from '../../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive } from '../../core/event-bus.ts';
import { SqliteManagerLive, openSqliteDb } from '../../core/sqlite.ts';
import { AssistantsService } from '../assistants/service.ts';
import { AutomationPorts } from './ports.ts';
import {
  DEFAULT_MAX_RUN_MS,
  ScheduledTasksService,
  ScheduledTasksServiceLive,
  formatScheduledSessionTitle,
  makeScheduledTasksService,
  parseScheduledCommandPrompt,
  type ScheduledTaskExecutorStartInput,
  type ScheduledTaskSessionState,
} from './scheduled-tasks.ts';
import { GatewayConfig } from '../../core/config.ts';

const baseTask = {
  name: 'Daily report',
  schedule: { kind: 'daily' as const, times: ['09:00'], timezone: 'UTC' },
  execution: {
    prompt: 'Summarize recent commits',
    providerID: 'openai',
    modelID: 'gpt-5',
  },
};

describe('scheduled-tasks pure helpers', () => {
  it('formats scheduled session titles matching legacy runtime.js', () => {
    const fixedMs = Date.UTC(2026, 2, 15, 0, 5);
    expect(formatScheduledSessionTitle('Daily report', fixedMs, 'UTC')).toBe(
      '[Scheduled] Daily report 2026-03-15 00:05',
    );
    expect(formatScheduledSessionTitle('Daily report', new Date(fixedMs), 'UTC')).toBe(
      '[Scheduled] Daily report 2026-03-15 00:05',
    );
    expect(formatScheduledSessionTitle('   ', fixedMs, 'UTC')).toBe('[Scheduled] Schedule 2026-03-15 00:05');

    const longName = 'A'.repeat(150);
    const formatted = formatScheduledSessionTitle(longName, fixedMs, 'UTC');
    expect(formatted.length).toBe(120);
    expect(formatted.startsWith('[Scheduled] ')).toBe(true);
    expect(formatted.endsWith(' 2026-03-15 00:05')).toBe(true);

    expect(
      formatScheduledSessionTitle(
        { name: 'Tokyo sync', schedule: { timezone: 'Asia/Tokyo' } },
        Date.UTC(2026, 2, 15, 0, 5),
      ),
    ).toBe('[Scheduled] Tokyo sync 2026-03-15 09:05');
  });

  it('parses slash command prompts matching legacy runtime.js', () => {
    expect(parseScheduledCommandPrompt('/review --strict src/')).toEqual({
      command: 'review',
      arguments: '--strict src/',
    });
    expect(parseScheduledCommandPrompt('  /deploy   prod   us-east\nignored second line')).toEqual({
      command: 'deploy',
      arguments: 'prod us-east',
    });
    expect(parseScheduledCommandPrompt('/status')).toEqual({
      command: 'status',
      arguments: '',
    });
    expect(parseScheduledCommandPrompt('plain prompt /not-a-command')).toBeNull();
    expect(parseScheduledCommandPrompt('/')).toBeNull();
    expect(parseScheduledCommandPrompt('/   ')).toBeNull();
    expect(parseScheduledCommandPrompt('')).toBeNull();
  });

  it('exports DEFAULT_MAX_RUN_MS as 2 hours', () => {
    expect(DEFAULT_MAX_RUN_MS).toBe(2 * 60 * 60 * 1000);
  });
});

describe('scheduled-tasks runtime parity', () => {
  let tmpDir: string;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-scheduled-tasks-'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function createHarness(options: {
    clock?: () => number;
    maxRunMs?: number;
    sessionExecutor?: { start: (input: ScheduledTaskExecutorStartInput) => Promise<{ sessionId: string; status?: 'success' | 'error'; error?: string }> };
    checkSessionState?: (input: { sessionId: string; projectPath?: string }) => Promise<ScheduledTaskSessionState | null>;
    upstream?: (path: string, opts?: { directory?: string; method?: 'GET' | 'POST'; body?: unknown }) => Promise<{ ok: boolean; status: number; body: unknown }>;
    reportScheduledTaskResult?: (run: Record<string, unknown>) => Promise<boolean>;
  } = {}) {
    const db = await openSqliteDb(':memory:');
    cleanups.push(() => db.close());
    const reported: Array<Record<string, unknown>> = [];
    const events: Array<Record<string, unknown>> = [];
    const config = buildGatewayConfig({ dataDir: tmpDir, devMode: false });
    const service = makeScheduledTasksService({
      config,
      db,
      bus: {
        publish: (event: Record<string, unknown>) => {
          events.push(event);
          return Effect.succeed(event);
        },
      } as never,
      clock: options.clock,
      maxRunMs: options.maxRunMs,
      ports: {
        listProjects: async () => [
          { id: 'p1', paths: ['/work/p1'] },
          { id: 'p2', paths: ['/work/p2'] },
        ],
        ...(options.sessionExecutor ? { sessionExecutor: options.sessionExecutor } : {}),
        ...(options.checkSessionState ? { checkSessionState: options.checkSessionState } : {}),
        ...(options.upstream ? { upstream: options.upstream } : {}),
      },
      assistants: {
        hasAssistant: () => true,
        linkScheduledTask: () => undefined,
        reportScheduledTaskResult: async (run) => {
          reported.push(run as unknown as Record<string, unknown>);
          if (options.reportScheduledTaskResult) {
            return options.reportScheduledTaskResult(run as unknown as Record<string, unknown>);
          }
          return true;
        },
      },
    });
    return { db, service, reported, events };
  }

  it('persists reuseSession across upsert/patch and passes reuseSession + lastSessionId to sessionExecutor', async () => {
    const calls: ScheduledTaskExecutorStartInput[] = [];
    let counter = 0;
    const { service } = await createHarness({
      sessionExecutor: {
        start: async (input) => {
          calls.push(input);
          counter += 1;
          const sessionId = input.reuseSession && input.lastSessionId ? input.lastSessionId : `ses_${counter}`;
          return { sessionId, status: 'success' };
        },
      },
    });

    const created = await service.upsert('p1', {
      ...baseTask,
      execution: { ...baseTask.execution, reuseSession: true },
    });
    expect(created.task.execution.reuseSession).toBe(true);
    expect(service.get(created.task.id, 'p1').task.execution.reuseSession).toBe(true);

    // Patching unrelated fields preserves reuseSession.
    const renamed = await service.patch(created.task.id, { name: 'Renamed' }, 'p1');
    expect(renamed.task.execution.reuseSession).toBe(true);

    // First run sees lastSessionId: null, second run sees lastSessionId from run 1.
    await service.runNow(created.task.id, 'p1');
    await service.runNow(created.task.id, 'p1');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.reuseSession).toBe(true);
    expect(calls[0]!.lastSessionId).toBeNull();
    expect(calls[1]!.reuseSession).toBe(true);
    expect(calls[1]!.lastSessionId).toBe('ses_1');

    // Patching reuseSession: false disables reuse.
    const disabledReuse = await service.patch(created.task.id, { execution: { reuseSession: false } }, 'p1');
    expect(disabledReuse.task.execution.reuseSession).toBeUndefined();
    await service.runNow(created.task.id, 'p1');
    expect(calls[2]!.reuseSession).toBe(false);
    expect(calls[2]!.lastSessionId).toBe('ses_1');

    // Rejects non-boolean reuseSession.
    await expect(
      service.upsert('p1', {
        ...baseTask,
        execution: { ...baseTask.execution, reuseSession: 'yes' },
      }),
    ).rejects.toThrow(/reuseSession/);
  });

  it('persists goalEnabled and emits yuri:scheduled-tasks-changed and yuri:scheduled-task-ran events', async () => {
    const { service, events } = await createHarness({
      sessionExecutor: {
        start: async () => ({ sessionId: 'ses_goal', status: 'success' }),
      },
    });
    const created = await service.upsert('p1', {
      ...baseTask,
      execution: { ...baseTask.execution, prompt: '  Ship fix  ', goalEnabled: true },
    });
    expect(created.task.execution.prompt).toBe('Ship fix');
    expect(created.task.execution.goalEnabled).toBe(true);
    expect(events.at(-1)).toMatchObject({
      type: 'yuri:scheduled-tasks-changed',
      properties: { projectId: 'p1', taskId: created.task.id, change: 'created' },
    });

    const cleared = await service.patch(created.task.id, { execution: { goalEnabled: false } }, 'p1');
    expect(cleared.task.execution.goalEnabled).toBeUndefined();
    expect(events.at(-1)).toMatchObject({
      type: 'yuri:scheduled-tasks-changed',
      properties: { projectId: 'p1', taskId: created.task.id, change: 'updated' },
    });

    await expect(
      service.upsert('p1', {
        ...baseTask,
        execution: { ...baseTask.execution, goalEnabled: 'yes' },
      }),
    ).rejects.toThrow(/goalEnabled/);

    await service.runNow(created.task.id, 'p1');
    const ranEvents = events.filter((e) => e.type === 'yuri:scheduled-task-ran');
    expect(ranEvents.map((e) => (e.properties as Record<string, unknown>).status)).toEqual(['running', 'success']);
    expect(ranEvents[1]?.properties).toMatchObject({
      projectId: 'p1',
      taskId: created.task.id,
      sessionId: 'ses_goal',
      status: 'success',
    });

    await service.remove(created.task.id, 'p1');
    expect(events.at(-1)).toMatchObject({
      type: 'yuri:scheduled-tasks-changed',
      properties: { projectId: 'p1', taskId: created.task.id, change: 'deleted' },
    });
  });

  it('settles runs on session.status idle/error (both object and string forms) and session.execution.interrupted', async () => {
    let seq = 0;
    const { service, reported } = await createHarness({
      sessionExecutor: {
        start: async () => ({ sessionId: `ses_${++seq}` }),
      },
    });
    const taskId = (await service.upsert('p1', baseTask)).task.id;

    // 1. session.status { status: { type: 'idle' } }
    await service.runNow(taskId, 'p1');
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('running');
    await service.handleEvent({
      type: 'session.status',
      sessionId: 'ses_1',
      properties: { sessionID: 'ses_1', status: { type: 'idle' } },
    } as never);
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('success');
    expect(reported).toHaveLength(1);

    // 2. session.status { status: 'idle' }
    await service.runNow(taskId, 'p1');
    await service.handleEvent({
      type: 'session.status',
      properties: { sessionID: 'ses_2', status: 'idle' },
    } as never);
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('success');

    // 3. session.status { status: { type: 'error', error: 'rate limit' } }
    await service.runNow(taskId, 'p1');
    await service.handleEvent({
      type: 'session.status',
      sessionId: 'ses_3',
      properties: { status: { type: 'error', error: 'rate limit' } },
    } as never);
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('error');
    expect(service.get(taskId, 'p1').task.state.lastError).toBe('rate limit');

    // 4. session.status { status: 'error' }
    await service.runNow(taskId, 'p1');
    await service.handleEvent({
      type: 'session.status',
      sessionId: 'ses_4',
      properties: { status: 'error' },
    } as never);
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('error');
    expect(service.get(taskId, 'p1').task.state.lastError).toBe('session.status:error');

    // 5. session.execution.interrupted: shutdown keeps open, user abort settles as error
    await service.runNow(taskId, 'p1');
    await service.handleEvent({
      type: 'session.execution.interrupted',
      sessionId: 'ses_5',
      properties: { reason: 'shutdown' },
    } as never);
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('running');
    await service.handleEvent({
      type: 'session.execution.interrupted',
      sessionId: 'ses_5',
      properties: { reason: 'user' },
    } as never);
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('error');
    expect(service.get(taskId, 'p1').task.state.lastError).toContain('interrupted');
    expect(reported).toHaveLength(5);
  });

  it('defers settlement under family completion gate while child sessions or goal runs are active', async () => {
    // Part A: via checkSessionState port (active children & active goal)
    let state: ScheduledTaskSessionState = { settled: false, hasActiveChildren: true };
    const { service, reported } = await createHarness({
      sessionExecutor: {
        start: async () => ({ sessionId: 'ses_parent' }),
      },
      checkSessionState: async () => state,
    });
    const taskId = (await service.upsert('p1', baseTask)).task.id;
    await service.runNow(taskId, 'p1');

    // Parent emits idle while subagent children are still running.
    await service.handleEvent({
      type: 'session.status',
      sessionId: 'ses_parent',
      properties: { status: { type: 'idle' } },
    } as never);
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('running');
    expect(reported).toHaveLength(0);

    // Children finish, but goal run is still not settled.
    state = { settled: false, hasActiveChildren: false };
    await service.pollRunningRuns();
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('running');
    expect(reported).toHaveLength(0);

    // Goal completes -> settles cleanly.
    state = { settled: true, status: 'succeeded', hasActiveChildren: false };
    await service.pollRunningRuns();
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('success');
    expect(service.get(taskId, 'p1').task.state.lastError).toBeNull();
    expect(reported).toHaveLength(1);
  });

  it('defers settlement on event-tracked child/grandchild activity and settles once descendants finish', async () => {
    const { service, reported } = await createHarness({
      sessionExecutor: {
        start: async () => ({ sessionId: 'ses_root' }),
      },
    });
    const taskId = (await service.upsert('p1', baseTask)).task.id;
    await service.runNow(taskId, 'p1');

    // Child and grandchild spawn and become busy.
    await service.handleEvent({
      type: 'session.created',
      properties: { info: { id: 'ses_child', parentID: 'ses_root' } },
    } as never);
    await service.handleEvent({
      type: 'session.created',
      properties: { info: { id: 'ses_grandchild', parentID: 'ses_child' } },
    } as never);
    await service.handleEvent({
      type: 'session.status',
      sessionId: 'ses_child',
      properties: { status: { type: 'busy' } },
    } as never);
    await service.handleEvent({
      type: 'session.status',
      sessionId: 'ses_grandchild',
      properties: { status: { type: 'busy' } },
    } as never);

    // Root becomes idle first -> must stay running.
    await service.handleEvent({
      type: 'session.status',
      sessionId: 'ses_root',
      properties: { status: { type: 'idle' } },
    } as never);
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('running');
    expect(reported).toHaveLength(0);

    // Child becomes idle while grandchild is still busy -> root still stays running.
    await service.handleEvent({
      type: 'session.status',
      sessionId: 'ses_child',
      properties: { status: { type: 'idle' } },
    } as never);
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('running');
    expect(reported).toHaveLength(0);

    // Grandchild finishes -> root settles immediately!
    await service.handleEvent({
      type: 'session.status',
      sessionId: 'ses_grandchild',
      properties: { status: { type: 'idle' } },
    } as never);
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('success');
    expect(reported).toHaveLength(1);
  });

  it('cancels deferred settlement if parent resumes busy before child completes', async () => {
    const { service, reported } = await createHarness({
      sessionExecutor: {
        start: async () => ({ sessionId: 'ses_parent' }),
      },
    });
    const taskId = (await service.upsert('p1', baseTask)).task.id;
    await service.runNow(taskId, 'p1');

    await service.handleEvent({
      type: 'session.created',
      properties: { info: { id: 'ses_child', parentID: 'ses_parent' } },
    } as never);
    await service.handleEvent({
      type: 'session.status',
      sessionId: 'ses_child',
      properties: { status: { type: 'running' } },
    } as never);
    await service.handleEvent({
      type: 'session.status',
      sessionId: 'ses_parent',
      properties: { status: { type: 'idle' } },
    } as never);
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('running');

    // Parent resumes turn 2 before child completes -> clears deferred settlement.
    await service.handleEvent({
      type: 'session.status',
      sessionId: 'ses_parent',
      properties: { status: { type: 'busy' } },
    } as never);
    await service.handleEvent({
      type: 'session.status',
      sessionId: 'ses_child',
      properties: { status: { type: 'idle' } },
    } as never);
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('running');
    expect(reported).toHaveLength(0);

    // Parent finishes turn 2 -> settles now.
    await service.handleEvent({
      type: 'session.status',
      sessionId: 'ses_parent',
      properties: { status: { type: 'idle' } },
    } as never);
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('success');
    expect(reported).toHaveLength(1);
  });

  it('falls back to upstream session/active and message tail when checkSessionState is not provided', async () => {
    let activeMap: Record<string, { type: string }> = { ses_child: { type: 'running' } };
    const { service, reported } = await createHarness({
      sessionExecutor: {
        start: async () => ({ sessionId: 'ses_parent' }),
      },
      upstream: async (upstreamPath) => {
        if (upstreamPath === '/api/session/active') {
          return { ok: true, status: 200, body: { data: activeMap } };
        }
        if (upstreamPath === '/api/session/ses_child') {
          return { ok: true, status: 200, body: { data: { id: 'ses_child', parentID: 'ses_parent' } } };
        }
        if (upstreamPath.startsWith('/api/session/ses_parent/message')) {
          return {
            ok: true,
            status: 200,
            body: { data: [{ id: 'm2', type: 'assistant', finish: 'stop', time: { completed: 123 } }] },
          };
        }
        return { ok: false, status: 404, body: null };
      },
    });
    const taskId = (await service.upsert('p1', baseTask)).task.id;
    await service.runNow(taskId, 'p1');

    // Child still active in /api/session/active -> stays running.
    await service.pollRunningRuns();
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('running');

    // Child clears -> message tail shows completed assistant -> settles.
    activeMap = {};
    await service.pollRunningRuns();
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('success');
    expect(reported).toHaveLength(1);
  });

  it('settles missed bus events via polling fallback without treating probe failure as success', async () => {
    let probeBehavior: 'throw' | 'null' | 'failed' = 'throw';
    const { service, reported } = await createHarness({
      sessionExecutor: {
        start: async () => ({ sessionId: 'ses_missed' }),
      },
      checkSessionState: async () => {
        if (probeBehavior === 'throw') throw new Error('temporary network error');
        if (probeBehavior === 'null') return null;
        return { settled: true, status: 'failed', error: 'provider timeout' };
      },
    });
    const taskId = (await service.upsert('p1', baseTask)).task.id;
    await service.runNow(taskId, 'p1');

    // Probe error and null never masquerade as idle success.
    await service.pollRunningRuns();
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('running');
    probeBehavior = 'null';
    await service.pollRunningRuns();
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('running');

    // Authoritative settled failure reconciles run, task state, and assistant callback.
    probeBehavior = 'failed';
    await service.pollRunningRuns();
    const task = service.get(taskId, 'p1').task;
    expect(task.state.lastStatus).toBe('error');
    expect(task.state.lastError).toBe('provider timeout');
    expect(task.state.lastSessionId).toBe('ses_missed');
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({ status: 'error', error: 'provider timeout', sessionId: 'ses_missed' });
  });

  it('settles hung runs cleanly after maxRunMs timeout and updates task state + reports result', async () => {
    let now = 1_000_000;
    const { service, reported } = await createHarness({
      clock: () => now,
      maxRunMs: 60_000,
      sessionExecutor: {
        start: async () => ({ sessionId: 'ses_hung' }),
      },
      checkSessionState: async () => ({ settled: false, hasActiveChildren: true }),
    });
    const taskId = (await service.upsert('p1', baseTask)).task.id;
    await service.runNow(taskId, 'p1');

    // Before timeout: still running.
    now += 59_999;
    await service.pollRunningRuns();
    expect(service.get(taskId, 'p1').task.state.lastStatus).toBe('running');
    expect(reported).toHaveLength(0);

    // At/after timeout: settles as timed out error.
    now += 1;
    await service.pollRunningRuns();
    const task = service.get(taskId, 'p1').task;
    expect(task.state.lastStatus).toBe('error');
    expect(task.state.lastError).toBe('schedule run timed out');
    expect(task.state.lastRunAt).toBe(1_000_000);
    expect(task.state.lastSessionId).toBe('ses_hung');
    const runs = service.listRuns({ taskId }).runs;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: 'error',
      error: 'schedule run timed out',
      durationMs: 60_000,
    });
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({ status: 'error', error: 'schedule run timed out' });
  });

  it('filters listRuns by taskId, projectId, newest-first order, and clamps limit up to 200', async () => {
    let now = 10_000;
    const { service } = await createHarness({
      clock: () => (now += 100),
      sessionExecutor: {
        start: async ({ runId }) => ({ sessionId: `ses_${runId}`, status: 'success' }),
      },
    });
    const t1 = (await service.upsert('p1', { ...baseTask, name: 'Task 1' })).task.id;
    const t2 = (await service.upsert('p1', { ...baseTask, name: 'Task 2' })).task.id;
    const t3 = (await service.upsert('p2', { ...baseTask, name: 'Task 3' })).task.id;

    await service.runNow(t1, 'p1');
    await service.runNow(t2, 'p1');
    await service.runNow(t3, 'p2');
    await service.runNow(t1, 'p1');

    const all = service.listRuns();
    expect(all.runs).toHaveLength(4);
    expect(all.runs[0]!.startedAt).toBeGreaterThan(all.runs[1]!.startedAt);
    expect(all.runs[1]!.startedAt).toBeGreaterThan(all.runs[2]!.startedAt);
    expect(all.runs[0]!.taskId).toBe(t1);

    const byTask = service.listRuns({ taskId: t1 });
    expect(byTask.runs).toHaveLength(2);
    expect(byTask.runs.every((r) => r.taskId === t1)).toBe(true);

    const byProject = service.listRuns({ projectId: 'p2' });
    expect(byProject.runs).toHaveLength(1);
    expect(byProject.runs[0]!.taskId).toBe(t3);

    const byBoth = service.listRuns({ projectId: 'p1', taskId: t2, limit: 1 });
    expect(byBoth.runs).toHaveLength(1);
    expect(byBoth.runs[0]!.taskId).toBe(t2);
    expect(byBoth.complete).toBe(true);

    // Clamps limit above 200 cleanly instead of throwing.
    const clamped = service.listRuns({ limit: 500 });
    expect(clamped.runs).toHaveLength(4);
    expect(() => service.listRuns({ limit: 0 })).toThrow(/limit/i);
  });

  it('starts and cleans up scoped settlement polling fiber and bus listener in ScheduledTasksServiceLive', async () => {
    let polls = 0;
    let reportedCount = 0;
    const configLayer = Layer.succeed(GatewayConfig, buildGatewayConfig({ dataDir: tmpDir, devMode: true }));
    const sqliteLayer = SqliteManagerLive.pipe(Layer.provide(configLayer));
    const busLayer = CanonicalEventBusLive.pipe(Layer.provide(Layer.mergeAll(configLayer, sqliteLayer)));
    const assistantsLayer = Layer.succeed(AssistantsService, {
      hasAssistant: () => false,
      linkScheduledTask: () => undefined,
      reportScheduledTaskResult: async () => {
        reportedCount += 1;
        return true;
      },
    } as never);
    const portsLayer = Layer.succeed(AutomationPorts, {
      listProjects: async () => [{ id: 'p1', paths: ['/work/p1'] }],
      sessionExecutor: { start: async () => ({ sessionId: 'ses_live' }) },
      checkSessionState: async () => {
        polls += 1;
        return { settled: true, status: 'succeeded' };
      },
    });
    const liveLayer = Layer.mergeAll(
      busLayer,
      ScheduledTasksServiceLive.pipe(
        Layer.provide(Layer.mergeAll(configLayer, sqliteLayer, busLayer, assistantsLayer, portsLayer)),
      ),
    );
    const runtime = ManagedRuntime.make(liveLayer);
    try {
      const svc = await runtime.runPromise(ScheduledTasksService);
      const bus = await runtime.runPromise(CanonicalEventBus);
      const taskId = (await svc.upsert('p1', baseTask)).task.id;
      await svc.runNow(taskId, 'p1');
      await runtime.runPromise(
        bus.publish({
          type: 'session.status',
          sessionId: 'ses_live',
          properties: { status: { type: 'idle' } },
          persist: false,
        }),
      );
      await vi.waitFor(() => {
        expect(svc.get(taskId, 'p1').task.state.lastStatus).toBe('success');
        expect(reportedCount).toBe(1);
        expect(svc.listPendingResults().runs).toHaveLength(0);
      });
      expect(polls).toBeGreaterThanOrEqual(1);
    } finally {
      await runtime.dispose();
    }
    const pollsAfterDispose = polls;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(polls).toBe(pollsAfterDispose);
  });
});
