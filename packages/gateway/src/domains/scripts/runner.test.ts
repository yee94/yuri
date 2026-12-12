import { describe, expect, it } from 'vitest';
import {
  ScriptCallError,
  ScriptRunnerError,
  type JsonValue,
  type ScriptHandlerMap,
  type ScriptRunBegin,
  type ScriptRunFinish,
  type ScriptRunOutcome,
  type ScriptRunRequest,
  type ScriptRunStore,
  type ScriptTaskMemory,
  type ScriptTaskRef,
} from './contract.ts';
import type { ScriptLimits } from './engine.ts';
import { makeScriptRunner } from './runner.ts';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function makeStore(memory: ScriptTaskMemory = { state: {}, lastRun: null }) {
  const begins: ScriptRunBegin[] = [];
  const finishes: ScriptRunFinish[] = [];
  const events: string[] = [];
  const store: ScriptRunStore = {
    async begin(run) {
      events.push('begin');
      begins.push(run);
    },
    async finish(run) {
      events.push('finish');
      finishes.push(run);
    },
    async loadTaskMemory() {
      return memory;
    },
  };
  return { store, begins, finishes, events };
}

const task: ScriptTaskRef = { taskId: 'task_1', projectId: '', name: 'Nightly' };

const echoHandlers: ScriptHandlerMap = {
  'test.echo': async (args) => args[0] ?? null,
  'test.fail': async () => {
    throw new ScriptCallError('project_not_found', 'no such project');
  },
  'test.crash': async () => {
    throw new Error('boom');
  },
  'sessions.create': async (args) => ({ sessionID: 'ses_1', args: [...args] }),
};

function setup(options: { handlers?: ScriptHandlerMap; limits?: Partial<ScriptLimits>; memory?: ScriptTaskMemory } = {}) {
  const fixture = makeStore(options.memory);
  let n = 0;
  const runner = makeScriptRunner({
    handlers: () => options.handlers ?? echoHandlers,
    store: fixture.store,
    limits: options.limits,
    newRunId: () => `run_${++n}`,
  });
  const run = async (
    source: string,
    overrides: Partial<ScriptRunRequest> = {},
  ): Promise<ScriptRunOutcome> => {
    const handle = await runner.start({ source, trigger: 'adhoc', caller: { kind: 'user' }, task: null, ...overrides });
    return handle.done;
  };
  return { ...fixture, runner, run };
}

describe('script runner: basics', () => {
  it('supports top-level await and returns JSON', async () => {
    const { run } = setup();
    const outcome = await run(`const v = await yuri.test.echo({ a: [1, 'x', null], b: { c: true } });\nreturn { v };`);
    expect(outcome.status).toBe('success');
    expect(outcome.result).toEqual({ v: { a: [1, 'x', null], b: { c: true } } });
  });

  it('has no ambient capabilities', async () => {
    const { run } = setup();
    const outcome = await run(
      `return ['fetch','require','setTimeout','process','std','os','__yuriCall'].map((k) => typeof globalThis[k]);`,
    );
    expect(outcome.result).toEqual(Array(7).fill('undefined'));
  });

  it('exposes run globals', async () => {
    const { run } = setup({ memory: { state: { n: 1 }, lastRun: { at: 5, status: 'success' } } });
    const outcome = await run(`return { id: run.id, trigger: run.trigger, caller: run.caller, lastRun: run.lastRun, state: run.state, at: run.scheduledAt };`, {
      trigger: 'scheduled',
      task,
      scheduledAt: 1234,
      caller: { kind: 'assistant', assistantID: 'a1' },
    });
    expect(outcome.result).toEqual({
      id: 'run_1',
      trigger: 'scheduled',
      caller: { kind: 'assistant', assistantID: 'a1' },
      lastRun: { at: 5, status: 'success' },
      state: { n: 1 },
      at: 1234,
    });
  });

  it('records console output as logs', async () => {
    const { run } = setup();
    const outcome = await run(`console.log('hi', 1, {a:1}); console.warn('careful'); console.error(new Error('bad').message);`);
    expect(outcome.logs.split('\n')).toEqual(['[log] hi 1 {"a":1}', '[warn] careful', '[error] bad']);
  });

  it('succeeds with no result for scripts that return nothing', async () => {
    const { run } = setup();
    const outcome = await run(`await yuri.test.echo(1);`);
    expect(outcome.status).toBe('success');
    expect(outcome).not.toHaveProperty('result');
  });
});

describe('script runner: errors and trace', () => {
  it('reports uncaught errors with the user source line', async () => {
    const { run } = setup();
    const outcome = await run(`const a = 1;\n\nfunction f() {\n  throw new Error('nope');\n}\nf();`);
    expect(outcome.status).toBe('error');
    expect(outcome.error).toMatchObject({ code: 'script_error', message: 'nope', line: 4 });
  });

  it('reports syntax errors', async () => {
    const { run } = setup();
    const outcome = await run(`const = ;`);
    expect(outcome.status).toBe('error');
    expect(outcome.error?.code).toBe('syntax_error');
  });

  it('records trace entries with call lines', async () => {
    const { run } = setup();
    const outcome = await run(`await yuri.test.echo('a');\n\nawait yuri.test.echo({ k: 2 });`);
    expect(outcome.trace.map((t) => [t.seq, t.line, t.name, t.args, t.ok, t.result])).toEqual([
      [1, 1, 'test.echo', '["a"]', true, '"a"'],
      [2, 3, 'test.echo', '[{"k":2}]', true, '{"k":2}'],
    ]);
    expect(outcome.trace[0]?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('turns handler failures into catchable YuriError', async () => {
    const { run } = setup();
    const outcome = await run(`
try { await yuri.test.fail(); } catch (e) {
  return { name: e.name, code: e.code, message: e.message, isYuri: e instanceof YuriError, isError: e instanceof Error };
}`);
    expect(outcome.result).toEqual({ name: 'YuriError', code: 'project_not_found', message: 'no such project', isYuri: true, isError: true });
    expect(outcome.trace[0]).toMatchObject({ ok: false, line: 2, error: { code: 'project_not_found', message: 'no such project' } });
  });

  it('maps unexpected handler errors to internal_error', async () => {
    const { run } = setup();
    const outcome = await run(`try { await yuri.test.crash(); } catch (e) { return e.code + ':' + e.message; }`);
    expect(outcome.result).toBe('internal_error:boom');
  });

  it('fails the run with the YuriError code and call line when uncaught', async () => {
    const { run } = setup();
    const outcome = await run(`await yuri.test.echo(1);\nawait yuri.test.fail();`);
    expect(outcome.status).toBe('error');
    expect(outcome.error).toMatchObject({ code: 'project_not_found', line: 2 });
  });

  it('answers unknown_method for names the host cannot dispatch', async () => {
    const fixture = makeStore();
    // The guest namespace is built from the keys; the proxy hides one key from lookups.
    const known: ScriptHandlerMap = { 'a.b': async () => 1 };
    const proxy = new Proxy(known, {
      ownKeys: () => ['a.b', 'a.c'],
      getOwnPropertyDescriptor: (_t, key) => (key === 'a.b' || key === 'a.c' ? { enumerable: true, configurable: true, value: undefined } : undefined),
    });
    const runner = makeScriptRunner({ handlers: () => proxy, store: fixture.store });
    const handle = await runner.start({
      source: `try { await yuri.a.c(); } catch (e) { return e.code; }`,
      trigger: 'adhoc',
      caller: { kind: 'user' },
      task: null,
    });
    const outcome = await handle.done;
    expect(outcome.result).toBe('unknown_method');
    expect(outcome.trace[0]).toMatchObject({ ok: false, error: { code: 'unknown_method' } });
  });
});

describe('script runner: limits', () => {
  it('interrupts runaway guest CPU', async () => {
    const { run } = setup({ limits: { guestCpuMs: 150 } });
    const outcome = await run(`while (true) {}`);
    expect(outcome.status).toBe('error');
    expect(outcome.error?.code).toBe('cpu_limit');
  });

  it('stops one long synchronous slice so the event loop is not blocked', async () => {
    const { run } = setup({ limits: { guestSliceMs: 50 } });
    const started = Date.now();
    const outcome = await run(`while (true) {}`);
    expect(outcome.status).toBe('error');
    expect(outcome.error?.code).toBe('cpu_slice_exceeded');
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('accumulates CPU across slices separated by host calls', async () => {
    const { run } = setup({ limits: { guestCpuMs: 150, guestSliceMs: 100 } });
    const outcome = await run(`for (;;) { const t = Date.now(); while (Date.now() - t < 40) {} await yuri.test.echo(1); }`);
    expect(outcome.status).toBe('error');
    expect(outcome.error?.code).toBe('cpu_limit');
  });

  it('does not count time spent waiting on host calls as CPU', async () => {
    const handlers: ScriptHandlerMap = { 'test.slow': async () => { await sleep(300); return 'ok'; } };
    const { run } = setup({ handlers, limits: { guestCpuMs: 100 } });
    const outcome = await run(`return await yuri.test.slow();`);
    expect(outcome.status).toBe('success');
    expect(outcome.result).toBe('ok');
  });

  it('enforces the memory limit', async () => {
    const { run } = setup({ limits: { memoryBytes: 4 * 1024 * 1024, guestSliceMs: 60_000 } });
    const outcome = await run(`const a = []; while (true) { a.push(new Array(10000).fill(1)); }`);
    expect(outcome.status).toBe('error');
    expect(outcome.error?.code).toBe('memory_limit');
  });

  it('rejects the call after the limit and fails the run', async () => {
    const { run } = setup({ limits: { maxCalls: 3 } });
    const outcome = await run(`for (let i = 0; i < 10; i++) { try { await yuri.test.echo(i); } catch (e) { if (e.code !== 'call_limit') throw e; } }\nreturn 'done';`);
    expect(outcome.status).toBe('error');
    expect(outcome.error?.code).toBe('call_limit');
    expect(outcome.trace.filter((t) => t.ok)).toHaveLength(3);
    expect(outcome.trace.at(-1)).toMatchObject({ ok: false, error: { code: 'call_limit' } });
  });

  it('exposes call_limit to the script as YuriError', async () => {
    const { run } = setup({ limits: { maxCalls: 1 } });
    const outcome = await run(`await yuri.test.echo(1);\nawait yuri.test.echo(2);`);
    expect(outcome.error).toMatchObject({ code: 'call_limit', line: 2 });
  });

  it('rejects oversized results', async () => {
    const { run } = setup({ limits: { maxResultBytes: 100 } });
    const outcome = await run(`return 'x'.repeat(500);`);
    expect(outcome.status).toBe('error');
    expect(outcome.error?.code).toBe('result_too_large');
    expect(outcome).not.toHaveProperty('result');
  });

  it('truncates logs by line count and bytes', async () => {
    const lines = setup({ limits: { maxLogLines: 3 } });
    const byLines = await lines.run(`for (let i = 0; i < 10; i++) console.log('line' + i);`);
    expect(byLines.status).toBe('success');
    expect(byLines.logs.split('\n')).toEqual(['[log] line0', '[log] line1', '[log] line2', '[truncated] log output limit reached']);

    const bytes = setup({ limits: { maxLogBytes: 40 } });
    const byBytes = await bytes.run(`console.log('a'.repeat(30)); console.log('b'.repeat(30)); console.log('c');`);
    expect(byBytes.logs.split('\n')).toEqual([`[log] ${'a'.repeat(30)}`, '[truncated] log output limit reached']);
  });

  it('truncates trace summaries', async () => {
    const { run } = setup({ limits: { maxTraceFieldBytes: 32 } });
    const outcome = await run(`await yuri.test.echo('x'.repeat(200));`);
    const entry = outcome.trace[0];
    expect(entry?.args.length).toBeLessThanOrEqual(32);
    expect(entry?.args.endsWith('...')).toBe(true);
    expect(entry?.result?.length).toBeLessThanOrEqual(32);
  });

  it('fails a script that awaits a promise that never settles', async () => {
    const { run } = setup();
    const outcome = await run(`await new Promise(() => {});`);
    expect(outcome.status).toBe('error');
    expect(outcome.error?.code).toBe('script_stalled');
  });
});

describe('script runner: skip, cancel, overlap', () => {
  it('ends the run as skipped', async () => {
    const { run } = setup();
    const outcome = await run(`await yuri.test.echo(1);\nrun.skip('nothing to do');\nawait yuri.test.echo(2);`);
    expect(outcome.status).toBe('skipped');
    expect(outcome.skipReason).toBe('nothing to do');
    expect(outcome.trace).toHaveLength(1);
  });

  it('stays skipped even if the script catches the skip signal', async () => {
    const { run } = setup();
    const outcome = await run(`try { run.skip('x'); } catch (e) {}\nwhile (true) {}`);
    expect(outcome.status).toBe('skipped');
  });

  it('cancels during a pending host call', async () => {
    let seen: AbortSignal | undefined;
    const handlers: ScriptHandlerMap = {
      'test.wait': (_args, ctx) => {
        seen = ctx.signal;
        return new Promise<JsonValue>((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => reject(new ScriptCallError('cancelled', 'aborted')));
        });
      },
    };
    const { runner, finishes } = setup({ handlers });
    const handle = await runner.start({ source: `await yuri.test.wait(); return 1;`, trigger: 'adhoc', caller: { kind: 'user' }, task: null });
    await sleep(30);
    expect(runner.cancel(handle.runId)).toBe(true);
    const outcome = await handle.done;
    expect(outcome.status).toBe('cancelled');
    expect(seen?.aborted).toBe(true);
    expect(outcome.trace[0]).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(finishes[0]?.outcome.status).toBe('cancelled');
    expect(runner.cancel(handle.runId)).toBe(false);
  });

  it('rejects overlapping runs of the same task and frees the slot afterwards', async () => {
    const handlers: ScriptHandlerMap = { 'test.slow': async () => { await sleep(80); return 1; } };
    const { runner, events } = setup({ handlers });
    const request = { source: `await yuri.test.slow();`, trigger: 'scheduled' as const, caller: { kind: 'user' as const }, task };
    const first = await runner.start(request);
    expect(runner.isTaskRunning('task_1')).toBe(true);
    await expect(runner.start(request)).rejects.toMatchObject({ code: 'overlap' });
    await expect(runner.start(request)).rejects.toBeInstanceOf(ScriptRunnerError);
    await first.done;
    expect(runner.isTaskRunning('task_1')).toBe(false);
    const again = await runner.start(request);
    await again.done;
    expect(events).toEqual(['begin', 'finish', 'begin', 'finish']);
  });

  it('allows adhoc runs to overlap', async () => {
    const handlers: ScriptHandlerMap = { 'test.slow': async () => { await sleep(40); return 1; } };
    const { run } = setup({ handlers });
    const outcomes = await Promise.all([run(`return await yuri.test.slow();`), run(`return await yuri.test.slow();`)]);
    expect(outcomes.map((o) => o.status)).toEqual(['success', 'success']);
  });
});

describe('script runner: request validation and store protocol', () => {
  it('validates requests', async () => {
    const { runner } = setup();
    const base = { caller: { kind: 'user' } as const };
    await expect(runner.start({ ...base, source: '  ', trigger: 'adhoc', task: null })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(runner.start({ ...base, source: '1', trigger: 'manual', task: null })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(runner.start({ ...base, source: '1', trigger: 'scheduled', task: null })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(runner.start({ ...base, source: '1', trigger: 'adhoc', task })).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('calls store.begin before resolving the handle and records the run metadata', async () => {
    const { runner, begins } = setup();
    const handle = await runner.start({ source: 'return 1;', trigger: 'manual', caller: { kind: 'session', sessionID: 's' }, task, name: 'Custom' });
    expect(begins).toHaveLength(1);
    expect(begins[0]).toMatchObject({ runId: handle.runId, trigger: 'manual', task, name: 'Custom', source: 'return 1;' });
    await handle.done;
  });

  it('survives store failures without rejecting done', async () => {
    const reported: string[] = [];
    const runner = makeScriptRunner({
      handlers: () => echoHandlers,
      store: {
        async begin() { throw new Error('db down'); },
        async finish() { throw new Error('db down'); },
        async loadTaskMemory() { return { state: {}, lastRun: null }; },
      },
      onStoreError: (phase) => reported.push(phase),
    });
    const handle = await runner.start({ source: 'return 7;', trigger: 'adhoc', caller: { kind: 'user' }, task: null });
    await expect(handle.done).resolves.toMatchObject({ status: 'success', result: 7 });
    expect(reported).toEqual(['begin', 'finish']);
  });
});

describe('script runner: run.state write-back', () => {
  const taskRun = { trigger: 'scheduled' as const, task };

  it('writes state back on success', async () => {
    const { run, finishes } = setup({ memory: { state: { count: 1 }, lastRun: null } });
    const outcome = await run(`run.state.count += 1; run.state.items = ['a'];`, taskRun);
    expect(outcome.status).toBe('success');
    expect(finishes[0]?.state).toEqual({ count: 2, items: ['a'] });
  });

  it('writes state back on skip', async () => {
    const { run, finishes } = setup();
    const outcome = await run(`run.state.cursor = 'abc'; run.skip('idle');`, taskRun);
    expect(outcome.status).toBe('skipped');
    expect(finishes[0]?.state).toEqual({ cursor: 'abc' });
  });

  it('does not write state on error or cancel', async () => {
    const { run, finishes } = setup();
    await run(`run.state.x = 1; throw new Error('late');`, taskRun);
    expect(finishes[0]?.outcome.status).toBe('error');
    expect(finishes[0]).not.toHaveProperty('state');
  });

  it('never writes state for adhoc runs and starts them with an empty object', async () => {
    const { run, finishes } = setup({ memory: { state: { leaked: true }, lastRun: null } });
    const outcome = await run(`const before = { ...run.state }; run.state.x = 1; return before;`);
    expect(outcome.result).toEqual({});
    expect(finishes[0]).not.toHaveProperty('state');
  });

  it('fails the run when state is too large', async () => {
    const { run, finishes } = setup({ limits: { maxStateBytes: 50 } });
    const outcome = await run(`run.state.blob = 'x'.repeat(200);`, taskRun);
    expect(outcome.status).toBe('error');
    expect(outcome.error?.code).toBe('state_too_large');
    expect(finishes[0]).not.toHaveProperty('state');
  });

  it('rejects non-object state', async () => {
    const { run } = setup();
    const outcome = await run(`run.state = [1];`, taskRun);
    expect(outcome.error?.code).toBe('invalid_state');
  });

  it('keeps run read-only apart from state', async () => {
    const { run } = setup();
    const outcome = await run(`'use strict'; try { run.id = 'x'; } catch (e) {} run = null;`);
    expect(outcome.status).toBe('error');
  });
});

describe('yuri.links', () => {
  it('builds deep links', async () => {
    const { run } = setup();
    const outcome = await run(`
return [
  yuri.links.session('ses_1', { directory: '/a b/c' }),
  yuri.links.session('ses_2'),
  yuri.links.newSession({ directory: '/p', prompt: 'fix & go' }),
  yuri.links.project('/p q'),
  yuri.links.host('h/1'),
  yuri.links.settings('models'),
];`);
    expect(outcome.result).toEqual([
      'yuri://session/ses_1?directory=%2Fa%20b%2Fc',
      'yuri://session/ses_2',
      'yuri://new-session?directory=%2Fp&prompt=fix%20%26%20go',
      'yuri://open-project?directory=%2Fp%20q',
      'yuri://host/h%2F1',
      'yuri://settings/models',
    ]);
  });

  it('rejects empty ids', async () => {
    const { run } = setup();
    const outcome = await run(`try { yuri.links.session(''); } catch (e) { return e.code; }`);
    expect(outcome.result).toBe('validation_error');
  });
});

describe('script runner: namespaces', () => {
  it('maps dotted handler names to nested namespaces and passes positional args', async () => {
    const { run } = setup();
    const outcome = await run(`return await yuri.sessions.create({ project: 'p' }, undefined, 3);`);
    expect(outcome.result).toEqual({ sessionID: 'ses_1', args: [{ project: 'p' }, null, 3] });
  });

  it('passes the call context to handlers', async () => {
    let captured: unknown;
    const handlers: ScriptHandlerMap = {
      'test.ctx': async (_args, ctx) => {
        captured = { runId: ctx.runId, trigger: ctx.trigger, caller: ctx.caller, task: ctx.task };
        return null;
      },
    };
    const { run } = setup({ handlers });
    await run(`await yuri.test.ctx();`, { trigger: 'manual', task, caller: { kind: 'assistant', assistantID: 'a' } });
    expect(captured).toEqual({ runId: 'run_1', trigger: 'manual', caller: { kind: 'assistant', assistantID: 'a' }, task });
  });

  it('keeps runs isolated from each other', async () => {
    const { run } = setup();
    await run(`globalThis.leak = 1;`);
    const outcome = await run(`return typeof globalThis.leak;`);
    expect(outcome.result).toBe('undefined');
  });

  it('has no leaked handles after many runs', async () => {
    const { run } = setup();
    for (let i = 0; i < 5; i++) {
      const outcome = await run(`await Promise.all([yuri.test.echo(1), yuri.test.echo(2)]); return 1;`);
      expect(outcome.status).toBe('success');
    }
  });
});
