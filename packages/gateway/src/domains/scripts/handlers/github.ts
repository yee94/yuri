import { ScriptCallError, type JsonValue, type ScriptHandler, type ScriptHandlerMap } from '../contract.ts';
import { asScriptError, isPlainObject, optionalInteger, optionsArg, parseTarget, requireArgCount, resolveScopeDirectory, type ExecutionTarget, type ResolveDirectory } from './script-args.ts';
import { toJson } from './service-result.ts';

export type GithubReadEndpoint = 'issues/list' | 'issues/get' | 'issues/comments' | 'pulls/list';
export type GithubRead = (endpoint: GithubReadEndpoint, query: Record<string, string>, signal: AbortSignal) => Promise<unknown>;

interface GithubHandlerDeps {
  readonly resolveDirectory: ResolveDirectory;
  readonly local: GithubRead;
  readonly remote: (target: ExecutionTarget, ...args: Parameters<GithubRead>) => Promise<unknown>;
}

const methods = [
  { name: 'github.issues.list', endpoint: 'issues/list', field: 'issues', page: true },
  { name: 'github.issues.get', endpoint: 'issues/get', field: 'issue', page: false },
  { name: 'github.issues.comments', endpoint: 'issues/comments', field: 'comments', page: false },
  { name: 'github.pulls.list', endpoint: 'pulls/list', field: 'prs', page: true },
] as const;

const invalidResponse = () => new ScriptCallError('upstream_error', 'GitHub returned an invalid repository response.');

export function makeGithubHandlers(deps: GithubHandlerDeps): ScriptHandlerMap {
  const handlers: Record<string, ScriptHandler> = {};
  for (const { name, endpoint, field, page } of methods) {
    handlers[name] = async (args, { signal }) => {
      requireArgCount(args, 1, 1, `${name}({ project | directory, ${page ? 'page?' : 'number'}, target? })`);
      const options = optionsArg(args[0], ['project', 'directory', 'target', page ? 'page' : 'number'], name);
      const index = optionalInteger(page ? options.page ?? 1 : options.number ?? 0, page ? 'page' : 'number', 1, Number.MAX_SAFE_INTEGER)!;
      const target = parseTarget(options.target);
      const directory = (await resolveScopeDirectory(deps.resolveDirectory, options, target, signal, true))!;
      const query = { directory, [page ? 'page' : 'number']: String(index) };
      let result: JsonValue;
      try {
        const response = target ? await deps.remote(target, endpoint, query, signal) : await deps.local(endpoint, query, signal);
        result = toJson(response);
      } catch (error) {
        if ((error as { name?: string } | null)?.name === 'AbortError') throw error;
        throw new ScriptCallError(asScriptError(error).code, 'GitHub repository read failed.');
      }
      if (!isPlainObject(result)) throw invalidResponse();
      const value = result[field];
      if (field === 'issue') {
        if (!isPlainObject(value)) throw invalidResponse();
        return value;
      }
      if (!Array.isArray(value) || (page && (result.page !== index || typeof result.hasMore !== 'boolean'))) throw invalidResponse();
      return { items: value, nextCursor: page && result.hasMore ? index + 1 : null };
    };
  }
  return handlers;
}
