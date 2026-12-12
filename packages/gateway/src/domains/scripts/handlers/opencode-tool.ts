import { ScriptCallError, type JsonObject, type JsonValue } from '../contract.ts';
import { optionalToken, parseTarget, withTarget, type ExecutionTarget } from './script-args.ts';
import { toJson } from './service-result.ts';

export type OpenCodeToolName =
  | 'websearch'
  | 'list_websearch_providers'
  | 'list_opencode_capabilities'
  | 'read_opencode_skill';

export interface OpenCodeToolOutcome {
  readonly details: JsonObject;
  /** Tool-level failure; `details.error` carries the category and `details.status` the HTTP status. */
  readonly isError?: boolean;
}

/**
 * Runs one direct OpenCode catalog tool. Wire it to the matching definition from
 * `createOpenCodeContactTools` (assistants/opencode-tools.ts:47) via `definition.execute('script', params, signal)`,
 * returning `{ details, isError }` from the tool result.
 */
export type OpenCodeToolRunner = (
  name: OpenCodeToolName,
  params: JsonObject,
  signal: AbortSignal,
) => Promise<OpenCodeToolOutcome>;

/** Remote scoping shared by `yuri.web.*` and `yuri.opencode.*`. `directory` only matters together with `target`. */
export function scopeOptions(options: JsonObject): { target?: ExecutionTarget; directory?: string } {
  const target = options.target === undefined ? undefined : parseTarget(options.target);
  const directory = optionalToken(options.directory, 'directory', 4096);
  if (directory && !target) {
    throw new ScriptCallError('validation_error', 'directory is only used with a remote target.');
  }
  return { ...withTarget(target), ...(directory ? { directory } : {}) };
}

export async function runOpenCodeTool(
  run: OpenCodeToolRunner,
  name: OpenCodeToolName,
  params: JsonObject,
  signal: AbortSignal,
): Promise<JsonValue> {
  let outcome: OpenCodeToolOutcome;
  try {
    outcome = await run(name, params, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    const code = (error as { code?: unknown } | null)?.code;
    throw new ScriptCallError(typeof code === 'string' ? code : 'upstream_error', `${name} failed.`);
  }
  if (outcome.isError) {
    const category = typeof outcome.details.error === 'string' ? outcome.details.error : 'opencode_failed';
    const status = typeof outcome.details.status === 'number' ? ` (HTTP ${outcome.details.status})` : '';
    throw new ScriptCallError(category, `${name} failed: ${category}${status}.`);
  }
  return toJson(outcome.details);
}
