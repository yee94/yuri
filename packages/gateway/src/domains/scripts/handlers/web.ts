import type { JsonObject, ScriptHandlerMap } from '../contract.ts';
import { runOpenCodeTool, scopeOptions, type OpenCodeToolRunner } from './opencode-tool.ts';
import { optionalInteger, optionalToken, optionsArg, requireArgCount, requireString } from './script-args.ts';

export interface WebHandlerDeps {
  /** Runs `websearch` / `list_websearch_providers`; see `OpenCodeToolRunner` for the wiring. */
  readonly runTool: OpenCodeToolRunner;
}

export function makeWebHandlers(deps: WebHandlerDeps): ScriptHandlerMap {
  return {
    'web.search': async (args, ctx) => {
      requireArgCount(args, 1, 2, 'web.search(query, { providerID?, limit?, target?, directory? })');
      const query = requireString(args[0], 'query', 4000);
      const options = optionsArg(args[1], ['providerID', 'limit', 'target', 'directory'], 'web.search');
      const providerID = optionalToken(options.providerID, 'providerID', 256);
      const limit = optionalInteger(options.limit, 'limit', 1, 10);
      const params: JsonObject = {
        query,
        ...(providerID ? { providerID } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...scopeOptions(options),
      } as unknown as JsonObject;
      return runOpenCodeTool(deps.runTool, 'websearch', params, ctx.signal);
    },

    'web.providers': async (args, ctx) => {
      requireArgCount(args, 0, 1, 'web.providers({ target?, directory? })');
      const options = optionsArg(args[0], ['target', 'directory'], 'web.providers');
      return runOpenCodeTool(deps.runTool, 'list_websearch_providers', { ...scopeOptions(options) } as JsonObject, ctx.signal);
    },
  };
}
