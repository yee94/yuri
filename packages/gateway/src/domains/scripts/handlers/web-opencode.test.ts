import { describe, expect, it, vi } from 'vitest';
import { ScriptCallError, type ScriptCallContext } from '../contract.ts';
import type { OpenCodeToolRunner } from './opencode-tool.ts';
import { makeOpenCodeHandlers } from './opencode.ts';
import { makeWebHandlers } from './web.ts';

const ctx: ScriptCallContext = {
  runId: 'run_1',
  trigger: 'adhoc',
  caller: { kind: 'user' },
  task: null,
  signal: new AbortController().signal,
};
const target = { hubId: 'h', hostId: 'x', instanceId: 'i' };

describe('web handlers', () => {
  it('passes search params through the tool runner', async () => {
    const runTool = vi.fn<OpenCodeToolRunner>(async () => ({ details: { providerID: 'p', results: [] } }));
    const handlers = makeWebHandlers({ runTool });
    expect(await handlers['web.search']!(['q', { limit: 3, providerID: 'p' }], ctx)).toEqual({ providerID: 'p', results: [] });
    expect(runTool).toHaveBeenCalledWith('websearch', { query: 'q', providerID: 'p', limit: 3 }, ctx.signal);
  });

  it('validates input and refuses a malformed target', async () => {
    const runTool = vi.fn<OpenCodeToolRunner>(async () => ({ details: {} }));
    const handlers = makeWebHandlers({ runTool });
    await expect(handlers['web.search']!([''], ctx)).rejects.toBeInstanceOf(ScriptCallError);
    await expect(handlers['web.search']!(['q', { limit: 99 }], ctx)).rejects.toBeInstanceOf(ScriptCallError);
    await expect(handlers['web.search']!(['q', { target: { hubId: 'h' } }], ctx)).rejects.toBeInstanceOf(ScriptCallError);
    await expect(handlers['web.search']!(['q', { directory: '/x' }], ctx)).rejects.toBeInstanceOf(ScriptCallError);
    expect(runTool).not.toHaveBeenCalled();
  });

  it('maps a tool-level failure to its category', async () => {
    const runTool = vi.fn<OpenCodeToolRunner>(async () => ({
      details: { error: 'authentication_required', status: 401 },
      isError: true,
    }));
    const error = await makeWebHandlers({ runTool })['web.providers']!([], ctx).catch((e) => e);
    expect(error.code).toBe('authentication_required');
  });

  it('forwards the remote target to providers', async () => {
    const runTool = vi.fn<OpenCodeToolRunner>(async () => ({ details: { providers: [] } }));
    await makeWebHandlers({ runTool })['web.providers']!([{ target, directory: '/p' }], ctx);
    expect(runTool).toHaveBeenCalledWith('list_websearch_providers', { target, directory: '/p' }, ctx.signal);
  });
});

describe('opencode handlers', () => {
  it('lists a resource and reads a skill', async () => {
    const runTool = vi.fn<OpenCodeToolRunner>(async (name) => ({ details: { name } }));
    const handlers = makeOpenCodeHandlers({ runTool });
    expect(await handlers['opencode.list']!(['skills', { query: 'a', limit: 5 }], ctx)).toEqual({
      name: 'list_opencode_capabilities',
    });
    expect(runTool).toHaveBeenLastCalledWith('list_opencode_capabilities', { resource: 'skills', query: 'a', limit: 5 }, ctx.signal);
    await handlers['opencode.readSkill']!(['opencode', { maxChars: 100 }], ctx);
    expect(runTool).toHaveBeenLastCalledWith('read_opencode_skill', { id: 'opencode', maxChars: 100 }, ctx.signal);
  });

  it('rejects unknown resources and unknown options', async () => {
    const handlers = makeOpenCodeHandlers({ runTool: vi.fn<OpenCodeToolRunner>(async () => ({ details: {} })) });
    await expect(handlers['opencode.list']!(['plugins'], ctx)).rejects.toBeInstanceOf(ScriptCallError);
    await expect(handlers['opencode.list']!(['skills', { traget: target }], ctx)).rejects.toBeInstanceOf(ScriptCallError);
    await expect(handlers['opencode.readSkill']!([''], ctx)).rejects.toBeInstanceOf(ScriptCallError);
  });
});
