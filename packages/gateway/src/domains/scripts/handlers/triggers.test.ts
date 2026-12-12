import { describe, expect, it, vi } from 'vitest';
import type { ScriptCallContext } from '../contract.ts';
import { makeTriggersHandlers } from './triggers.ts';

const ctx = (): ScriptCallContext => ({
  runId: 'run_1',
  trigger: 'adhoc',
  caller: { kind: 'user' },
  task: null,
  signal: new AbortController().signal,
});

describe('yuri.triggers.* handlers', () => {
  it('supports list, get, create, update, remove, and runs with assistant resolution', async () => {
    const deps = {
      resolveAssistant: vi.fn(async (ref: string) => ({ assistantID: ref === 'Alice' ? 'asst_a' : ref })),
      list: vi.fn(() => [{ id: 'trig_1', name: 'Watch' }]),
      get: vi.fn(() => ({ id: 'trig_1', name: 'Watch' })),
      create: vi.fn((_aid, input) => ({ id: 'trig_2', ...input })),
      update: vi.fn((_aid, id, patch) => ({ id, ...patch })),
      remove: vi.fn((_aid, id) => ({ deleted: true, triggerId: id })),
      listRuns: vi.fn(() => ({ runs: [{ id: 'run_9', status: 'success' }], nextCursor: null })),
    };
    const handlers = makeTriggersHandlers(deps);

    expect(await handlers['triggers.list']!(['Alice'], ctx())).toEqual({
      items: [{ id: 'trig_1', name: 'Watch' }],
      nextCursor: null,
    });
    expect(deps.list).toHaveBeenCalledWith('asst_a');

    expect(
      await handlers['triggers.create']!(
        ['Alice', { name: 'On settle', kind: 'session.settled', config: { status: 'complete' }, source: 'return 1;', once: true }],
        ctx(),
      ),
    ).toMatchObject({ id: 'trig_2', name: 'On settle', once: true });

    expect(await handlers['triggers.update']!(['Alice', 'trig_1', { enabled: false }], ctx())).toMatchObject({
      id: 'trig_1',
      enabled: false,
    });

    expect(await handlers['triggers.runs']!(['Alice', 'trig_1', { limit: 5 }], ctx())).toEqual({
      items: [{ id: 'run_9', status: 'success' }],
      nextCursor: null,
    });
    expect(deps.listRuns).toHaveBeenCalledWith('asst_a', 'trig_1', { limit: 5 });

    expect(await handlers['triggers.remove']!(['Alice', 'trig_1'], ctx())).toEqual({
      deleted: true,
      triggerId: 'trig_1',
    });
  });

  it('rejects invalid arguments', async () => {
    const handlers = makeTriggersHandlers({
      resolveAssistant: async () => ({ assistantID: 'asst_a' }),
      list: () => [],
      get: () => ({}),
      create: () => ({}),
      update: () => ({}),
      remove: () => ({}),
      listRuns: () => ({ runs: [], nextCursor: null }),
    });

    await expect(handlers['triggers.create']!(['a', { name: 'x', source: 'return 1;', extra: 1 } as any], ctx())).rejects.toMatchObject({ code: 'validation_error' });
    await expect(handlers['triggers.update']!(['a', 't1', {}], ctx())).rejects.toMatchObject({ code: 'validation_error' });
    await expect(handlers['triggers.runs']!(['a', 't1', { limit: 0 }], ctx())).rejects.toMatchObject({ code: 'validation_error' });
  });
});
