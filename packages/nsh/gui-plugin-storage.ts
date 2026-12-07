import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';

export type GuiPluginStorageOperation = { method: 'get'; key: string } | { method: 'set'; key: string; value: string } | { method: 'remove'; key: string } | { method: 'keys' } | { method: 'clear' };

/** Official GuiPluginStorage requires synchronous get/set with write failure
 * before adoption. WK's scoped native prompt lane provides that atomic contract;
 * an asynchronous fire-and-forget localStorage mirror would be incorrect. */
export function createGuiPluginStorage(input: {
  scope: RuntimeScope; isCurrent(expectedHost: RuntimeScope): boolean; transact(expectedHost: RuntimeScope, operation: GuiPluginStorageOperation): unknown;
}): Storage {
  const expectedHost = runtimeScopeFrom(input.scope);
  if (!expectedHost) throw new Error('scope_required');
  const run = (op: GuiPluginStorageOperation) => {
    if (!input.isCurrent(expectedHost)) throw new Error('runtime_host_scope_stale');
    const result = input.transact(expectedHost, op);
    if (!input.isCurrent(expectedHost)) throw new Error('runtime_host_scope_stale');
    return result;
  };
  const write = (op: GuiPluginStorageOperation) => { if (run(op) !== true) throw new Error('GUI_STORAGE_WRITE_FAILED'); };
  const keys = (): string[] => {
    const res = run({ method: 'keys' });
    if (!Array.isArray(res) || !res.every((k): k is string => typeof k === 'string')) throw new Error('GUI_STORAGE_INVALID_RESPONSE');
    return res;
  };
  return {
    get length() { return keys().length; },
    key: index => keys()[index] ?? null,
    getItem(key) { const v = run({ method: 'get', key }); if (v !== null && typeof v !== 'string') throw new Error('GUI_STORAGE_INVALID_RESPONSE'); return v; },
    setItem: (key, value) => write({ method: 'set', key, value }),
    removeItem: key => write({ method: 'remove', key }),
    clear: () => write({ method: 'clear' }),
  };
}
