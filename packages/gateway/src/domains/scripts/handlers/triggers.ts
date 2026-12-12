import { ScriptCallError, type JsonObject, type JsonValue, type ScriptHandlerMap } from '../contract.ts';
import {
  asScriptError,
  optionalBoolean,
  optionalString,
  optionsArg,
  requireArgCount,
  requireString,
} from './script-args.ts';

const toJson = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value ?? null)) as JsonValue;

export interface TriggersHandlerDeps {
  readonly resolveAssistant: (ref: string) => Promise<{ readonly assistantID: string }>;
  readonly list: (assistantID: string) => ReadonlyArray<Record<string, unknown>>;
  readonly get: (assistantID: string, triggerId: string) => Record<string, unknown>;
  readonly create: (assistantID: string, input: Record<string, unknown>) => Record<string, unknown>;
  readonly update: (assistantID: string, triggerId: string, patch: Record<string, unknown>) => Record<string, unknown>;
  readonly remove: (assistantID: string, triggerId: string) => Record<string, unknown>;
  readonly listRuns: (
    assistantID: string,
    triggerId: string,
    query?: { readonly limit?: number },
  ) => { readonly runs: ReadonlyArray<Record<string, unknown>>; readonly nextCursor: string | null };
}

const MAX_SOURCE = 256 * 1024;
const invalid = (message: string) => new ScriptCallError('validation_error', message);

async function serviceCall<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw asScriptError(error);
  }
}

export function makeTriggersHandlers(deps: TriggersHandlerDeps): ScriptHandlerMap {
  const resolveId = async (value: JsonValue | undefined) => {
    const ref = requireString(value, 'assistant', 256);
    const resolved = await serviceCall(() => deps.resolveAssistant(ref));
    return resolved.assistantID;
  };

  return {
    'triggers.list': async (args) => {
      requireArgCount(args, 1, 1, 'triggers.list(assistant)');
      const assistantID = await resolveId(args[0]);
      const items = await serviceCall(() => deps.list(assistantID));
      return toJson({ items, nextCursor: null });
    },

    'triggers.get': async (args) => {
      requireArgCount(args, 2, 2, 'triggers.get(assistant, triggerId)');
      const assistantID = await resolveId(args[0]);
      const triggerId = requireString(args[1], 'triggerId', 256);
      return toJson(await serviceCall(() => deps.get(assistantID, triggerId)));
    },

    'triggers.create': async (args) => {
      requireArgCount(args, 2, 2, 'triggers.create(assistant, { name, kind?, config?, source, enabled?, once?, overlap? })');
      const assistantID = await resolveId(args[0]);
      const input = optionsArg(
        args[1],
        ['name', 'kind', 'config', 'source', 'enabled', 'once', 'overlap'],
        'triggers.create',
      );
      const name = requireString(input.name, 'name', 120);
      const source = requireString(input.source, 'source', MAX_SOURCE);
      const kind = optionalString(input.kind, 'kind', 128);
      const enabled = optionalBoolean(input.enabled, 'enabled');
      const once = optionalBoolean(input.once, 'once');
      const overlap = optionalString(input.overlap, 'overlap', 16);
      if (input.config !== undefined && (typeof input.config !== 'object' || input.config === null || Array.isArray(input.config))) {
        throw invalid('config must be an object');
      }
      return toJson(
        await serviceCall(() =>
          deps.create(assistantID, {
            name,
            source,
            ...(kind ? { kind } : {}),
            ...(input.config !== undefined ? { config: input.config as JsonObject } : {}),
            ...(enabled !== undefined ? { enabled } : {}),
            ...(once !== undefined ? { once } : {}),
            ...(overlap ? { overlap } : {}),
          }),
        ),
      );
    },

    'triggers.update': async (args) => {
      requireArgCount(args, 3, 3, 'triggers.update(assistant, triggerId, patch)');
      const assistantID = await resolveId(args[0]);
      const triggerId = requireString(args[1], 'triggerId', 256);
      const patch = optionsArg(
        args[2],
        ['name', 'kind', 'config', 'source', 'enabled', 'once', 'overlap'],
        'triggers.update',
      );
      if (Object.keys(patch).length === 0) throw invalid('patch must include at least one field');
      if (patch.config !== undefined && (typeof patch.config !== 'object' || patch.config === null || Array.isArray(patch.config))) {
        throw invalid('config must be an object');
      }
      return toJson(await serviceCall(() => deps.update(assistantID, triggerId, patch)));
    },

    'triggers.remove': async (args) => {
      requireArgCount(args, 2, 2, 'triggers.remove(assistant, triggerId)');
      const assistantID = await resolveId(args[0]);
      const triggerId = requireString(args[1], 'triggerId', 256);
      return toJson(await serviceCall(() => deps.remove(assistantID, triggerId)));
    },

    'triggers.runs': async (args) => {
      requireArgCount(args, 2, 3, 'triggers.runs(assistant, triggerId, { limit? }?)');
      const assistantID = await resolveId(args[0]);
      const triggerId = requireString(args[1], 'triggerId', 256);
      const opts = args[2] === undefined ? {} : optionsArg(args[2], ['limit'], 'triggers.runs');
      let limit: number | undefined;
      if (opts.limit !== undefined) {
        if (typeof opts.limit !== 'number' || !Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 100) {
          throw invalid('limit must be an integer between 1 and 100');
        }
        limit = opts.limit;
      }
      const page = await serviceCall(() => deps.listRuns(assistantID, triggerId, { limit }));
      return toJson({ items: page.runs, nextCursor: page.nextCursor });
    },
  };
}
