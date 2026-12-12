import type { JsonObject, ScriptHandlerMap } from '../contract.ts';
import { runOpenCodeTool, scopeOptions, type OpenCodeToolRunner } from './opencode-tool.ts';
import { invalid, optionalInteger, optionalString, optionsArg, requireArgCount, requireString } from './script-args.ts';

export interface OpenCodeHandlerDeps {
  /** Runs `list_opencode_capabilities` / `read_opencode_skill`; see `OpenCodeToolRunner` for the wiring. */
  readonly runTool: OpenCodeToolRunner;
}

const RESOURCES = ['skills', 'agents', 'commands', 'mcp', 'references'] as const;

export function makeOpenCodeHandlers(deps: OpenCodeHandlerDeps): ScriptHandlerMap {
  return {
    'opencode.list': async (args, ctx) => {
      requireArgCount(args, 1, 2, 'opencode.list(resource, { query?, limit?, offset?, target?, directory? })');
      const resource = requireString(args[0], 'resource', 32);
      if (!(RESOURCES as ReadonlyArray<string>).includes(resource)) {
        throw invalid(`resource must be one of: ${RESOURCES.join(', ')}.`);
      }
      const options = optionsArg(args[1], ['query', 'limit', 'offset', 'target', 'directory'], 'opencode.list');
      const query = optionalString(options.query, 'query', 500);
      const limit = optionalInteger(options.limit, 'limit', 1, 50);
      const offset = optionalInteger(options.offset, 'offset', 0, Number.MAX_SAFE_INTEGER);
      const params: JsonObject = {
        resource,
        ...(query ? { query } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...scopeOptions(options),
      } as unknown as JsonObject;
      return runOpenCodeTool(deps.runTool, 'list_opencode_capabilities', params, ctx.signal);
    },

    'opencode.readSkill': async (args, ctx) => {
      requireArgCount(args, 1, 2, 'opencode.readSkill(id, { offset?, maxChars?, target?, directory? })');
      const id = requireString(args[0], 'id', 256);
      const options = optionsArg(args[1], ['offset', 'maxChars', 'target', 'directory'], 'opencode.readSkill');
      const offset = optionalInteger(options.offset, 'offset', 0, Number.MAX_SAFE_INTEGER);
      const maxChars = optionalInteger(options.maxChars, 'maxChars', 1, 12_000);
      const params: JsonObject = {
        id,
        ...(offset !== undefined ? { offset } : {}),
        ...(maxChars !== undefined ? { maxChars } : {}),
        ...scopeOptions(options),
      } as unknown as JsonObject;
      return runOpenCodeTool(deps.runTool, 'read_opencode_skill', params, ctx.signal);
    },
  };
}
