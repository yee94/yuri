import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildGatewayConfig } from '../../core/config.ts';
import { openSqliteDb } from '../../core/sqlite.ts';
import {
  DEFAULT_MAX_RUN_MS,
  ensureScheduledTaskSchema,
  formatScheduledSessionTitle,
  makeScheduledTasksService,
  parseScheduledCommandPrompt,
} from './scheduled-tasks.ts';
import { generateLegacyTaskScript } from './legacy-task-script.ts';
import { makeScriptRunner } from '../scripts/runner.ts';
import { makeSessionsHandlers, type SessionsHandlerDeps } from '../scripts/handlers/sessions.ts';
import { probeSessionState } from '../scripts/session-state.ts';
import type { ScriptRunner } from '../scripts/contract.ts';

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

const variants = [
  { id: 'plain', execution: baseTask.execution },
  { id: 'slash', execution: { ...baseTask.execution, prompt: '/review  src\nignore', goalEnabled: true } },
  { id: 'goal', execution: { ...baseTask.execution, goalEnabled: true } },
  { id: 'reuse', execution: { ...baseTask.execution, reuseSession: true }, last: 'ses_prior' },
  { id: 'first-reuse', execution: { ...baseTask.execution, reuseSession: true } },
  { id: 'agent', execution: { ...baseTask.execution, agent: 'build', variant: 'high' } },
];

describe('legacy scheduled tasks through the script runner', () => {
  let dir: string;
  const close: Array<() => void> = [];
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-legacy-schedule-')); });
  afterEach(() => {
    for (const dispose of close.splice(0)) dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('generates readable deterministic scripts for every supported execution variant', () => {
    const generated = Object.fromEntries(variants.map(({ id, execution }) => [id, generateLegacyTaskScript(execution, 'p1')]));
    expect(generated.plain).toContain('const prompt = "Summarize recent commits";');
    expect(generated.slash).toContain('const command = {"name":"review","arguments":"src"};');
    expect(generated.goal).toContain('const command = {"name":"goal","arguments":"Summarize recent commits"};');
    expect(generated.reuse).toContain('reuse: run.state.lastSessionId ?? undefined');
    expect(generated['first-reuse']).toBe(generated.reuse);
    expect(generated.agent).toContain('"variant":"high"');
    expect(generated.agent).toContain('const agent = "build";');
  });

  it('migrates legacy rows independently and idempotently, preserving metadata and history', async () => {
    const db = await openSqliteDb(':memory:');
    close.push(() => db.close());
    ensureScheduledTaskSchema(db);
    const insert = db.prepare(`INSERT INTO scheduled_task(project_id,task_id,name,enabled,schedule,execution,created_at,updated_at,next_run_at,last_session_id)
      VALUES (?,?,'Daily report',1,?,?,100,200,300,?)`);
    const schedule = JSON.stringify(baseTask.schedule);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      insert.run('p1', 'invalid', schedule, '{"prompt":"invalid"}', null);
      for (const { id, execution, last } of variants) insert.run('p1', id, schedule, JSON.stringify(execution), last ?? null);
      insert.run('', 'global', schedule, '{"kind":"script","source":"return 1;"}', null);
      db.exec("INSERT INTO scheduled_task_run(run_id,project_id,task_id,task_name,trigger,status,started_at) VALUES ('old','p1','plain','Daily','manual','success',90)");
      ensureScheduledTaskSchema(db);
      const rows = () => db.prepare('SELECT * FROM scheduled_task ORDER BY task_id').all<Record<string, unknown>>();
      const migrated = rows();
      for (const { id, execution, last } of variants) {
        const row = migrated.find((entry) => entry.task_id === id)!;
        expect(JSON.parse(String(row.execution))).toEqual({ kind: 'script', source: generateLegacyTaskScript(execution, 'p1') });
        expect(row).toMatchObject({ enabled: 1, schedule, created_at: 100, updated_at: 200, next_run_at: 300, last_session_id: last ?? null });
        expect(JSON.parse(String(row.script_state))).toEqual(last ? { lastSessionId: last } : {});
      }
      expect(migrated.find((entry) => entry.task_id === 'global')?.execution).toBe('{"kind":"script","source":"return 1;"}');
      expect(migrated.find((entry) => entry.task_id === 'invalid')?.execution).toBe('{"prompt":"invalid"}');
      expect(db.prepare('SELECT run_id, status FROM scheduled_task_run').all()).toEqual([{ run_id: 'old', status: 'success' }]);
      ensureScheduledTaskSchema(db);
      expect(rows()).toEqual(migrated);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  async function setup(timeoutMs?: number) {
    const db = await openSqliteDb(':memory:');
    close.push(() => db.close());
    let runner: ScriptRunner;
    const report = vi.fn(async () => true);
    const events: unknown[] = [];
    const service = makeScheduledTasksService({
      config: buildGatewayConfig({ dataDir: dir, devMode: true }), db, maxRunMs: timeoutMs,
      bus: { publish: (event: unknown) => { events.push(event); return Effect.succeed(event); } } as never,
      ports: { listProjects: async () => [{ id: 'p1', paths: [dir] }] }, scriptRunner: () => runner,
      assistants: { hasAssistant: () => true, linkScheduledTask: vi.fn(), unlinkScheduledTask: vi.fn(), reportScheduledTaskResult: report },
    });
    const active = new Set<string>();
    const parents = [{ id: 'child', parentID: 'ses_1' }, { id: 'grandchild', parentID: 'child' }];
    const turns = new Map<string, unknown[]>();
    const known = new Set<string>();
    let failures = false;
    const sdk = { session: {
      active: async () => { if (failures) throw new Error('Unavailable'); return [...active]; },
      list: async () => parents,
      messages: async ({ sessionID }: { sessionID: string }) => turns.get(sessionID) ?? [],
    } };
    let sessionNumber = 0;
    let promptNumber = 0;
    const create = vi.fn<SessionsHandlerDeps['createSession']>(async (input) => {
      const reused = !!input.reuse && known.has(input.reuse);
      sessionNumber += 1;
      const sessionID = reused ? input.reuse! : `ses_${sessionNumber}`;
      known.add(sessionID);
      return { sessionID, directory: dir, reused };
    });
    const prompt = vi.fn<SessionsHandlerDeps['promptSession']>(async ({ sessionID }) => {
      const messageID = `msg_${++promptNumber}`;
      turns.set(sessionID, [...(turns.get(sessionID) ?? []), { id: messageID, type: 'user' }]);
      return { sessionID, messageID, directory: dir };
    });
    const command = vi.fn<NonNullable<SessionsHandlerDeps['commandSession']>>(async () => ({ directory: dir }));
    const deps: Pick<SessionsHandlerDeps, 'resolveDirectory' | 'createSession' | 'promptSession' | 'commandSession' | 'getSessionState' | 'waitPollMs'> = {
      resolveDirectory: async () => dir, createSession: create, promptSession: prompt, commandSession: command,
      getSessionState: (input) => probeSessionState(sdk, input), waitPollMs: 5,
    };
    runner = makeScriptRunner({ store: service.scriptRunStore, handlers: () => makeSessionsHandlers(deps as SessionsHandlerDeps) });
    const start = async (id: string) => (await service.runNow(id, 'p1')).run!.id;
    const finish = async (runId: string, sessionID: string, error?: string) => {
      turns.set(sessionID, [...(turns.get(sessionID) ?? []), {
        id: `reply_${runId}`, type: 'assistant', time: { completed: 1 }, finish: error ? 'error' : 'stop', ...(error ? { error: { data: { message: error } } } : {}),
        parts: [{ type: 'text', text: 'Summary' }],
      }]);
      await vi.waitFor(() => expect(service.getRun(runId)?.status).toBe(error ? 'error' : 'success'));
      await vi.waitFor(() => expect(runner.isTaskRunning(service.getRun(runId)!.taskId)).toBe(false));
    };
    return { service, create, prompt, command, start, finish, active, known, report, events, failProbes: (value: boolean) => { failures = value; } };
  }

  it('keeps the previous session through partial edits and replaces it when missing', async () => {
    const { service, create, prompt, start, finish, known, events, report } = await setup();
    const { task } = await service.upsert('p1', { ...baseTask, execution: { ...baseTask.execution, agent: 'build', variant: 'high', reuseSession: true } });
    await service.patch(task.id, { execution: { prompt: 'Updated prompt' } }, 'p1');
    for (const [iteration, sessionID] of ['ses_1', 'ses_1', 'ses_3'].entries()) {
      if (iteration === 2) known.delete('ses_1');
      const runId = await start(task.id);
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(iteration + 1));
      await finish(runId, sessionID);
      expect(service.getRun(runId)).toMatchObject({ sessionId: sessionID, directory: dir, result: { outputSummary: 'Summary' } });
      expect(service.get(task.id, 'p1').task.state.lastSessionId).toBe(sessionID);
      expect(create.mock.calls[iteration]![0]).toMatchObject({
        title: expect.stringContaining('[Scheduled] Daily report'), agent: 'build', variant: 'high',
        metadata: { yuri: { scheduledTask: { taskID: task.id, projectId: 'p1', runId } } },
        ...(iteration ? { reuse: 'ses_1', reuseFallback: true } : {}),
      });
    }
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: 'Updated prompt', sessionId: 'ses_3', outputSummary: 'Summary' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'yuri:scheduled-task-ran', properties: expect.objectContaining({ sessionId: 'ses_3', status: 'success' }) }));
  });

  it.each([['/review src', 'review', 'src'], ['Ship fix', 'goal', 'Ship fix'], ['/status', 'status', '']])('dispatches %s with command precedence', async (text, name, args) => {
    const { service, command, prompt, start, finish } = await setup();
    const { task } = await service.upsert('p1', { ...baseTask, execution: { ...baseTask.execution, prompt: text, goalEnabled: true } });
    const runId = await start(task.id);
    await vi.waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({ name, text: args, wait: true })));
    await finish(runId, 'ses_1');
    expect(prompt).not.toHaveBeenCalled();
    expect((await service.patch(task.id, { execution: { goalEnabled: false } }, 'p1')).task.execution.goalEnabled).toBeUndefined();
  });

  it('waits through unknown state, active descendants and resumed work, then reports the session error', async () => {
    const { service, prompt, active, report, failProbes, start, finish } = await setup();
    const { task } = await service.upsert('p1', baseTask);
    active.add('grandchild');
    const runId = await start(task.id);
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    failProbes(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(service.getRun(runId)?.status).toBe('running');
    failProbes(false);
    active.add('ses_1');
    active.delete('grandchild');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(service.getRun(runId)?.status).toBe('running');
    active.clear();
    await finish(runId, 'ses_1', 'Model interrupted');
    expect(service.getRun(runId)).toMatchObject({ error: 'Model interrupted', sessionId: 'ses_1' });
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ error: 'Model interrupted', sessionId: 'ses_1' }));
  });

  it('keeps hung converted runs bounded and persists their session and timeout', async () => {
    const { service, active, start, report } = await setup(80);
    active.add('ses_1');
    const { task } = await service.upsert('p1', baseTask);
    const runId = await start(task.id);
    await vi.waitFor(() => expect(service.getRun(runId)).toMatchObject({ status: 'error', error: 'schedule run timed out', sessionId: 'ses_1' }));
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ error: 'schedule run timed out' }));
  });
});
