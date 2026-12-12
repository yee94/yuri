import type { JsonObject, ScriptHandlerMap } from '../contract.ts';
import {
  guarded,
  optionalBoolean,
  optionalInteger,
  optionsArg,
  parseTarget,
  requireArgCount,
  requireString,
  resolveScopeDirectory,
  withTarget,
  type ExecutionTarget,
  type ResolveDirectory,
} from './script-args.ts';

interface GitCall {
  readonly directory: string;
  readonly target?: ExecutionTarget;
  readonly signal: AbortSignal;
}

export interface GitHandlerDeps {
  readonly resolveDirectory: ResolveDirectory;
  readonly status: (input: GitCall) => Promise<JsonObject>;
  readonly diff: (input: GitCall & { path: string; staged: boolean; context: number }) => Promise<JsonObject>;
  readonly diffSummary: (input: GitCall & { staged: boolean }) => Promise<JsonObject>;
}

const SCOPE_KEYS = ['project', 'directory', 'target'] as const;

export function makeGitHandlers(deps: GitHandlerDeps): ScriptHandlerMap {
  const scope = async (options: JsonObject, signal: AbortSignal) => {
    const target = parseTarget(options.target);
    const directory = (await resolveScopeDirectory(deps.resolveDirectory, options, target, signal, true))!;
    return { directory, ...withTarget(target), signal };
  };

  return {
    'git.status': async (args, ctx) => {
      requireArgCount(args, 1, 1, 'git.status({ project | directory, target? })');
      const options = optionsArg(args[0], SCOPE_KEYS, 'git.status');
      const call = await scope(options, ctx.signal);
      return guarded(() => deps.status(call));
    },
    'git.diff': async (args, ctx) => {
      requireArgCount(args, 1, 1, 'git.diff({ project | directory, path, staged?, context?, target? })');
      const options = optionsArg(args[0], [...SCOPE_KEYS, 'path', 'staged', 'context'], 'git.diff');
      const path = requireString(options.path, 'path', 4096);
      const staged = optionalBoolean(options.staged, 'staged') ?? false;
      const context = optionalInteger(options.context, 'context', 0, 1000) ?? 3;
      const call = await scope(options, ctx.signal);
      return guarded(() => deps.diff({ ...call, path, staged, context }));
    },
    'git.diffSummary': async (args, ctx) => {
      requireArgCount(args, 1, 1, 'git.diffSummary({ project | directory, staged?, target? })');
      const options = optionsArg(args[0], [...SCOPE_KEYS, 'staged'], 'git.diffSummary');
      const staged = optionalBoolean(options.staged, 'staged') ?? false;
      const call = await scope(options, ctx.signal);
      return guarded(() => deps.diffSummary({ ...call, staged }));
    },
  };
}
