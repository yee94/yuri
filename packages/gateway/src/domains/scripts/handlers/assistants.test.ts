import { describe, expect, it, vi } from 'vitest';
import type { ScriptCallContext } from '../contract.ts';
import { makeAssistantsHandlers, type AssistantsHandlerDeps } from './assistants.ts';

const base: ScriptCallContext = {
  runId: 'run_1',
  trigger: 'adhoc',
  caller: { kind: 'user' },
  task: null,
  signal: new AbortController().signal,
};

const roster = [
  { id: 'a1', name: 'Yuri', revision: 3 },
  { id: 'a2', name: 'Twin', revision: 1 },
  { id: 'a3', name: 'Twin', revision: 1 },
];

const make = (overrides: Partial<AssistantsHandlerDeps> = {}) => {
  const deps: AssistantsHandlerDeps = {
    listAssistants: vi.fn(async () => roster),
    createAssistant: vi.fn(async (input) => ({ id: 'new', name: input.name, revision: 1 })),
    updateAssistant: vi.fn(async (id) => ({ id, name: 'Renamed', revision: 4 })),
    removeAssistant: vi.fn(async () => ({})),
    defaultModel: vi.fn(async () => ({ providerID: 'dp', modelID: 'dm' })),
    deliverPeerMessage: vi.fn(async () => ({})),
    deliverScriptMessage: vi.fn(async () => ({})),
    watchTurn: vi.fn(async () => undefined),
    turnReply: vi.fn(() => ({ replied: true, text: 'done' })),
    clearContactMemory: vi.fn(() => ({ memoryCleared: true })),
    resetContact: vi.fn(() => ({ reset: true })),
    searchMemory: vi.fn(() => ({ matches: [] })),
    readMemory: vi.fn(() => ({ text: 'x' })),
    ...overrides,
  };
  return { deps, handlers: makeAssistantsHandlers(deps) };
};

describe('assistants handlers', () => {
  it('resolves by ID or exact name and reports ambiguity', async () => {
    const { handlers } = make();
    expect(((await handlers['assistants.get']!(['a1'], base)) as any).id).toBe('a1');
    expect(((await handlers['assistants.get']!(['Yuri'], base)) as any).id).toBe('a1');
    const ambiguous = await handlers['assistants.get']!(['Twin'], base).catch((e) => e);
    expect(ambiguous.code).toBe('validation_error');
    expect(ambiguous.message).toContain('a2');
    expect(ambiguous.message).toContain('a3');
    const missing = await handlers['assistants.get']!(['nobody'], base).catch((e) => e);
    expect(missing.code).toBe('not_found');
  });

  it('create falls back to the default model and fails when none exists', async () => {
    const { handlers, deps } = make();
    await handlers['assistants.create']!([{ name: 'Bot' }], base);
    expect(deps.createAssistant).toHaveBeenCalledWith({ name: 'Bot', providerID: 'dp', modelID: 'dm' });
    await handlers['assistants.create']!([{ name: 'Bot', model: 'p/org/m' }], base);
    expect(deps.createAssistant).toHaveBeenLastCalledWith({ name: 'Bot', providerID: 'p', modelID: 'org/m' });
    const none = make({ defaultModel: vi.fn(async () => null) });
    await expect(none.handlers['assistants.create']!([{ name: 'Bot' }], base)).rejects.toMatchObject({
      code: 'model_unavailable',
    });
    await expect(handlers['assistants.create']!([{}], base)).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('update passes the current revision and rejects empty patches', async () => {
    const { handlers, deps } = make();
    await handlers['assistants.update']!(['Yuri', { name: 'New', model: 'p/m' }], base);
    expect(deps.updateAssistant).toHaveBeenCalledWith('a1', {
      name: 'New',
      providerID: 'p',
      modelID: 'm',
      variant: null,
      expectedRevision: 3,
    });
    await expect(handlers['assistants.update']!(['a1', {}], base)).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('remove uses the current revision', async () => {
    const { handlers, deps } = make();
    expect(await handlers['assistants.remove']!(['a1'], base)).toMatchObject({ removed: true, assistantID: 'a1' });
    expect(deps.removeAssistant).toHaveBeenCalledWith('a1', 3);
  });

  it('send from an adhoc user run waits for the turn and returns the reply', async () => {
    const { handlers, deps } = make();
    const result = await handlers['assistants.send']!(['a1', 'hello'], base);
    expect(result).toEqual({ replied: true, text: 'done' });
    const [, input] = (deps.deliverScriptMessage as any).mock.calls[0];
    expect(input.turnID).toMatch(/^script_a1_run_1_/);
    expect(input.text).toContain('started by the user');
    expect(input.text).toContain('hello');
    expect(deps.deliverPeerMessage).not.toHaveBeenCalled();
    expect(deps.watchTurn).toHaveBeenCalledWith('a1', input.turnID, expect.any(AbortSignal));
  });

  it('send from a task run uses the scheduled_ prefix and names the task', async () => {
    const { handlers, deps } = make();
    const ctx: ScriptCallContext = {
      ...base,
      runId: 'run_9',
      trigger: 'scheduled',
      task: { taskId: 't1', projectId: '', name: 'Morning digest' },
    };
    await handlers['assistants.send']!(['a1', 'summarize'], ctx);
    const [, input] = (deps.deliverScriptMessage as any).mock.calls[0];
    expect(input.turnID.startsWith('scheduled_a1_run_9')).toBe(true);
    expect(input.text).toContain('scheduled task "Morning digest"');
  });

  it('send from an assistant caller is attributed as a peer message', async () => {
    const { handlers, deps } = make();
    await handlers['assistants.send']!(['a2', 'ping'], { ...base, caller: { kind: 'assistant', assistantID: 'a1' } });
    expect(deps.deliverPeerMessage).toHaveBeenCalledWith(
      'a1',
      expect.objectContaining({ toAssistantID: 'a2', text: 'ping' }),
    );
    expect(deps.deliverScriptMessage).not.toHaveBeenCalled();
  });

  it('send with wait:false returns without waiting', async () => {
    const { handlers, deps } = make();
    const result = (await handlers['assistants.send']!(['a1', 'x', { wait: false }], base)) as any;
    expect(result.queued).toBe(true);
    expect(deps.watchTurn).not.toHaveBeenCalled();
  });

  it('send honors cancellation while waiting, with no deadline of its own', async () => {
    const controller = new AbortController();
    const { handlers } = make({
      watchTurn: vi.fn(
        (_a, _t, signal) =>
          new Promise<void>((_resolve, reject) => {
            if (signal?.aborted) reject(signal.reason);
            else signal?.addEventListener('abort', () => reject(signal.reason));
          }),
      ),
    });
    const pending = handlers['assistants.send']!(['a1', 'x'], { ...base, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort(new Error('stop'));
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('send validates the message and propagates delivery failures', async () => {
    const { handlers } = make();
    await expect(handlers['assistants.send']!(['a1', ''], base)).rejects.toMatchObject({ code: 'validation_error' });
    await expect(handlers['assistants.send']!(['a1', 'x', { wait: 'yes' }], base)).rejects.toMatchObject({
      code: 'validation_error',
    });
    const failing = make({
      deliverScriptMessage: vi.fn(async () => Promise.reject(Object.assign(new Error('no'), { code: 'executor_unavailable' }))),
    });
    await expect(failing.handlers['assistants.send']!(['a1', 'x'], base)).rejects.toMatchObject({
      code: 'executor_unavailable',
    });
  });

  it('memory and history operations resolve the assistant first', async () => {
    const { handlers, deps } = make();
    await handlers['assistants.resetMemory']!(['Yuri'], base);
    await handlers['assistants.clearHistory']!(['Yuri'], base);
    await handlers['assistants.searchMemory']!(['a1', { query: 'q', limit: 5 }], base);
    await handlers['assistants.readMemory']!(['a1', 'msg_1'], base);
    expect(deps.clearContactMemory).toHaveBeenCalledWith('a1');
    expect(deps.resetContact).toHaveBeenCalledWith('a1');
    expect(deps.searchMemory).toHaveBeenCalledWith('a1', { query: 'q', limit: 5 });
    expect(deps.readMemory).toHaveBeenCalledWith('a1', { messageID: 'msg_1' });
    await expect(handlers['assistants.searchMemory']!(['a1', { limit: 99 }], base)).rejects.toMatchObject({
      code: 'validation_error',
    });
  });
});
