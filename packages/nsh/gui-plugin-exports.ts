import type { ViewExportAPI, ViewExportOptions } from '../ui/src/lib/view-export/types';
import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';

/** Container-owned exports stay independent of Host RPC and plugin main.
 * The genuine native export implementation must be supplied by its owner;
 * absence leaves the existing host contracts inactive. */
export function captureGuiPluginExports(input: {
  scope: RuntimeScope; signal: AbortSignal; isCurrent(expectedHost: RuntimeScope): boolean; capture(expectedHost: RuntimeScope): ViewExportAPI | undefined;
}): ViewExportAPI | undefined {
  const expectedHost = runtimeScopeFrom(input.scope);
  if (!expectedHost) throw new Error('scope_required');
  const check = (signal = input.signal) => {
    signal.throwIfAborted(); input.signal.throwIfAborted();
    if (!input.isCurrent(expectedHost)) throw new Error('runtime_host_scope_stale');
  };
  check();
  const api = input.capture(expectedHost);
  if (!api) return undefined;
  const runExport = async <TInput extends { snapshot: object }, TResult>(
    fn: (value: TInput, config: ViewExportOptions) => Promise<TResult>, value: TInput, config: ViewExportOptions = {},
  ) => {
    const signal = AbortSignal.any([input.signal, ...(config.signal ? [config.signal] : [])]);
    check(signal);
    const result = await fn({ ...value, snapshot: { ...value.snapshot } }, { signal, onProgress: p => { check(signal); config.onProgress?.(p); } });
    check(signal);
    return result;
  };
  return {
    async capabilities() { check(); const value = await api.capabilities(); check(); return value; },
    exportPDF: (value, config) => runExport(api.exportPDF.bind(api), value, config),
    exportLongImage: (value, config) => runExport(api.exportLongImage.bind(api), value, config),
  };
}
