import { describe, expect, it } from 'vitest';
import { makeScriptApiRegistry, type ScriptApiMethod } from './api-registry.ts';
import type { ScriptCallContext } from './contract.ts';

const ctx: ScriptCallContext = {
  runId: 'run_1', trigger: 'adhoc', caller: { kind: 'user' }, task: null, signal: new AbortController().signal,
};

const builtin: ScriptApiMethod = { name: 'yuri.sessions.list', signature: 'list()', description: 'List sessions.', remote: true, source: 'builtin' };
const plugin: ScriptApiMethod = { name: 'yuri.plugins["my-plugin"].fetch', signature: 'fetch(input)', description: 'Load a record.', remote: false, source: 'plugin' };

describe('script API registry', () => {
  it('uses the same metadata for the guest and host and matches namespace boundaries', async () => {
    const registry = makeScriptApiRegistry([builtin], () => [plugin]);
    await expect(registry.handler(['sessions'], ctx)).resolves.toEqual(registry.describe('yuri.sessions.'));
    expect(registry.describe('yuri.sessions')).toEqual([builtin]);
    expect(registry.describe('yuri.session')).toEqual([]);
    expect(registry.describe('plugins')).toEqual([plugin]);
    expect(registry.describe('plugins["my-plugin"]')).toEqual([plugin]);
    expect(registry.describe().map(({ name }) => name)).toEqual([
      'yuri.api.describe', plugin.name, builtin.name,
    ]);
  });

  it('exposes changes to the plugin registry without retaining stale capabilities', () => {
    let enabled = true;
    const registry = makeScriptApiRegistry([builtin], () => enabled ? [plugin] : []);
    expect(registry.describe('plugins')).toEqual([plugin]);
    enabled = false;
    expect(registry.describe('plugins')).toEqual([]);
  });

  it('rejects duplicate methods and invalid guest arguments', async () => {
    expect(() => makeScriptApiRegistry([builtin, builtin])).toThrow('Duplicate script API method');
    const registry = makeScriptApiRegistry([builtin], () => [{ ...builtin, source: 'plugin' }]);
    expect(() => registry.describe()).toThrow('Duplicate script API method');
    await expect(registry.handler([3], ctx)).rejects.toMatchObject({ code: 'validation_error' });
    await expect(registry.handler(['sessions', 'plugins'], ctx)).rejects.toMatchObject({ code: 'validation_error' });
  });
});
