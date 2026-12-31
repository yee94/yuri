import { describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { makeScriptPluginHandlers, scriptPluginToolName } from './plugins.ts';
import type { ScriptCallContext } from '../contract.ts';

const ctx: ScriptCallContext = {
  runId: 'run_1', trigger: 'adhoc', caller: { kind: 'user' }, task: null, signal: new AbortController().signal,
};

describe('script plugin tools', () => {
  it('exposes separate plugin namespaces with bracket access and sends scoped call context', async () => {
    const execute = vi.fn(() => Effect.succeed({ done: true }));
    const definitions = [
      { pluginId: 'one', name: 'read', description: 'Read.', execute },
      { pluginId: 'two.example', name: 'read', description: 'Read.', execute, sensitive: true as const },
    ];
    const registry = makeScriptPluginHandlers(() => definitions);
    expect(registry.describe().map(({ name }) => name)).toEqual(['yuri.plugins.one.read', 'yuri.plugins["two.example"].read']);
    const handler = registry.handlers()['plugins["two.example"].read']!;
    expect(handler.sensitive).toBe(true);
    await expect(handler([{ item: 1 }], ctx)).resolves.toEqual({ done: true });
    expect(execute).toHaveBeenCalledWith({ item: 1 }, {
      signal: ctx.signal, caller: ctx.caller, runId: ctx.runId, task: null, surface: 'script',
    });
  });

  it('rechecks availability for handlers captured before a plugin is disabled', async () => {
    let enabled = true;
    const tool = { pluginId: 'one', name: 'read', description: 'Read.', execute: () => Effect.succeed({}) };
    const registry = makeScriptPluginHandlers(() => enabled ? [tool] : []);
    const handler = registry.handlers()['plugins.one.read']!;
    enabled = false;
    expect(registry.describe()).toEqual([]);
    await expect(handler([{}], ctx)).rejects.toMatchObject({ code: 'plugin_unavailable' });
  });

  it('rejects unsafe or duplicate names and remote calls before execution', async () => {
    const execute = vi.fn(() => Effect.succeed({}));
    const definition = { pluginId: 'one', name: 'read', description: 'Read.', execute };
    expect(() => scriptPluginToolName('__proto__', 'read')).toThrow();
    expect(() => makeScriptPluginHandlers(() => [definition, definition]).handlers()).toThrow('Duplicate plugin tool');
    const handler = makeScriptPluginHandlers(() => [definition]).handlers()['plugins.one.read']!;
    await expect(handler([{ target: { hubId: 'h', hostId: 'host', instanceId: 'instance' } }], ctx)).rejects.toMatchObject({ code: 'remote_unsupported' });
    await expect(handler([{ target: null }], ctx)).rejects.toMatchObject({ code: 'remote_unsupported' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps plugin diagnostics out of guest errors', async () => {
    const definitions = [{
      pluginId: 'one', name: 'read', description: 'Read.', execute: () => Effect.die(new Error('private diagnostic')),
    }];
    const registry = makeScriptPluginHandlers(() => definitions);
    await expect(registry.handlers()['plugins.one.read']!([{}], ctx)).rejects.toMatchObject({
      code: 'plugin_error', message: 'Plugin tool execution failed.',
    });
  });

  it.each([undefined, { nested: undefined }, new Date(0), { nested: Infinity }, new Map(), [Symbol('invalid')]])('rejects non-JSON data (%s)', async (value) => {
    const definitions = [{
      pluginId: 'one', name: 'read', description: 'Read.', execute: () => Effect.succeed(value),
    }];
    const registry = makeScriptPluginHandlers(() => definitions);
    await expect(registry.handlers()['plugins.one.read']!([{}], ctx)).rejects.toMatchObject({ code: 'invalid_plugin_result' });
  });

  it('redacts sensitive fields in sensitive plugin outputs and enforces result size limit', async () => {
    const definitions = [
      {
        pluginId: 'one',
        name: 'secret',
        description: 'Sensitive.',
        sensitive: true as const,
        execute: () => Effect.succeed({ ok: true, apiKey: 'sk-123', token: 'tok', nested: { note: 'Bearer abc' } }),
      },
      {
        pluginId: 'one',
        name: 'huge',
        description: 'Oversized.',
        execute: () => Effect.succeed({ payload: 'a'.repeat(1024 * 1024 + 32) }),
      },
    ];
    const registry = makeScriptPluginHandlers(() => definitions);
    const out = await registry.handlers()['plugins.one.secret']!([{}], ctx);
    expect(out).toEqual({ ok: true, apiKey: '[REDACTED]', token: '[REDACTED]', nested: { note: '[REDACTED]' } });
    await expect(registry.handlers()['plugins.one.huge']!([{}], ctx)).rejects.toMatchObject({
      code: 'plugin_result_too_large',
    });
  });
});
