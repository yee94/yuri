import { describe, expect, it, vi } from 'vitest';
import { ScriptCallError, type ScriptCallContext } from '../contract.ts';
import { makeTasksHandlers, type TasksHandlerDeps } from './tasks.ts';

const ctx: ScriptCallContext = {
  runId: 'run_1',
  trigger: 'adhoc',
  caller: { kind: 'user' },
  task: null,
  signal: new AbortController().signal,
};

const make = (overrides: Partial<TasksHandlerDeps> = {}) => {
  const deps: TasksHandlerDeps = {
    list: vi.fn(async () => [
      { projectId: '', task: { id: 't1', name: 'Morning digest' } },
      { projectId: 'p1', task: { id: 't2', name: 'Cleanup' } },
    ]),
    get: vi.fn(async () => ({ projectId: '', task: { id: 't1' } })),
    upsert: vi.fn(async () => ({ created: true })),
    patch: vi.fn(async () => ({ created: false })),
    remove: vi.fn(async () => ({ deleted: true })),
    setEnabled: vi.fn(async () => ({ created: false })),
    runNow: vi.fn(async () => ({ ok: true })),
    listRuns: vi.fn(async () => ({ runs: [{ runId: 'r1' }], nextCursor: 'c2' })),
    ...overrides,
  };
  return { deps, handlers: makeTasksHandlers(deps) };
};

const schedule = { kind: 'daily', times: ['09:00'], timezone: 'UTC' };

describe('tasks handlers', () => {
  it('lists with a name filter', async () => {
    const { handlers } = make();
    const result = (await handlers['tasks.list']!([{ query: 'clean' }], ctx)) as any;
    expect(result.items).toHaveLength(1);
    expect(result.items[0].task.id).toBe('t2');
  });

  it('passes script through as a script execution and defaults enabled to true', async () => {
    const { handlers, deps } = make();
    await handlers['tasks.create']!([{ name: 'N', schedule, script: 'return 1' }], ctx);
    expect(deps.upsert).toHaveBeenCalledWith('', {
      name: 'N',
      schedule,
      execution: { kind: 'script', source: 'return 1' },
      enabled: true,
    });
  });

  it('accepts the legacy execution form but requires a project for it', async () => {
    const { handlers, deps } = make();
    const execution = { prompt: 'hi', providerID: 'p', modelID: 'm' };
    await handlers['tasks.create']!([{ name: 'N', schedule, execution, project: 'p1', enabled: false }], ctx);
    expect(deps.upsert).toHaveBeenCalledWith('p1', { name: 'N', schedule, execution, enabled: false });
    await expect(handlers['tasks.create']!([{ name: 'N', schedule, execution }], ctx)).rejects.toMatchObject({
      code: 'validation_error',
    });
  });

  it('rejects invalid create input', async () => {
    const { handlers, deps } = make();
    await expect(handlers['tasks.create']!([{ name: 'N', schedule }], ctx)).rejects.toBeInstanceOf(ScriptCallError);
    await expect(handlers['tasks.create']!([{ name: 'N', schedule, script: 'x', execution: {} }], ctx)).rejects.toBeInstanceOf(
      ScriptCallError,
    );
    await expect(handlers['tasks.create']!([{ name: '', schedule, script: 'x' }], ctx)).rejects.toBeInstanceOf(ScriptCallError);
    await expect(handlers['tasks.create']!([{ name: 'N', schedule: 'daily', script: 'x' }], ctx)).rejects.toBeInstanceOf(
      ScriptCallError,
    );
    expect(deps.upsert).not.toHaveBeenCalled();
  });

  it('update maps script and rejects empty patches', async () => {
    const { handlers, deps } = make();
    await handlers['tasks.update']!(['t1', { script: 'return 2', enabled: false }], ctx);
    expect(deps.patch).toHaveBeenCalledWith('t1', { execution: { kind: 'script', source: 'return 2' }, enabled: false });
    await expect(handlers['tasks.update']!(['t1', {}], ctx)).rejects.toBeInstanceOf(ScriptCallError);
  });

  it('pause, resume and remove call the matching service', async () => {
    const { handlers, deps } = make();
    await handlers['tasks.pause']!(['t1'], ctx);
    await handlers['tasks.resume']!(['t1'], ctx);
    await handlers['tasks.remove']!(['t1'], ctx);
    expect(deps.setEnabled).toHaveBeenNthCalledWith(1, 't1', false);
    expect(deps.setEnabled).toHaveBeenNthCalledWith(2, 't1', true);
    expect(deps.remove).toHaveBeenCalledWith('t1');
  });

  it('runNow maps overlap to conflict and keeps other codes', async () => {
    const overlap = Object.assign(new Error('Schedule already running'), { status: 409, code: 'already_running' });
    const { handlers } = make({ runNow: vi.fn(async () => Promise.reject(overlap)) });
    await expect(handlers['tasks.runNow']!(['t1'], ctx)).rejects.toMatchObject({ code: 'conflict' });
    const missing = Object.assign(new Error('x'), { _tag: 'GatewayNotFoundError' });
    const other = make({ runNow: vi.fn(async () => Promise.reject(missing)) });
    await expect(other.handlers['tasks.runNow']!(['t1'], ctx)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('runs pages with a cursor', async () => {
    const { handlers, deps } = make();
    const result = await handlers['tasks.runs']!([{ taskId: 't1', limit: 5, cursor: 'c1' }], ctx);
    expect(deps.listRuns).toHaveBeenCalledWith({ taskId: 't1', limit: 5, before: 'c1' });
    expect(result).toEqual({ items: [{ runId: 'r1' }], nextCursor: 'c2' });
  });
});
