import { Effect } from 'effect';
import type { YuriPluginTool } from '../../../plugins/plugin-host.ts';
import { scriptPluginToolName } from '../../../plugins/tool-name.ts';
import type { ScriptApiMethod } from '../api-registry.ts';
import { ScriptCallError, type JsonObject, type JsonValue, type ScriptHandler } from '../contract.ts';
import { invalid, isPlainObject, requireArgCount } from './script-args.ts';

export { scriptPluginToolName } from '../../../plugins/tool-name.ts';

function jsonResult(value: unknown): JsonValue {
  const invalidResult = () => new ScriptCallError('invalid_plugin_result', 'Plugin tools must return a JSON value.');
  try {
    const encoded = JSON.stringify(value, function (key, projected: unknown) {
      const original: unknown = this[key];
      if (original !== projected || original === undefined || typeof original === 'bigint' ||
        typeof original === 'function' || typeof original === 'symbol' ||
        (typeof original === 'number' && !Number.isFinite(original))) throw invalidResult();
      if (original && typeof original === 'object') {
        const proto = Object.getPrototypeOf(original);
        if ((!Array.isArray(original) && proto !== Object.prototype && proto !== null) ||
          Object.getOwnPropertySymbols(original).some((symbol) => Object.prototype.propertyIsEnumerable.call(original, symbol))) throw invalidResult();
      }
      return projected;
    });
    return JSON.parse(encoded) as JsonValue;
  } catch {
    throw invalidResult();
  }
}

type PluginHandler = ScriptHandler & { readonly sensitive?: true };

export function makeScriptPluginHandlers(
  activeTools: () => readonly YuriPluginTool[],
  getTool?: (pluginId: string, name: string) => YuriPluginTool | undefined,
) {
  const snapshot = () => {
    const tools = new Map<string, YuriPluginTool>();
    for (const tool of activeTools()) {
      const key = scriptPluginToolName(tool.pluginId, tool.name);
      if (tools.has(key)) throw new Error(`Duplicate plugin tool: ${key}`);
      tools.set(key, tool);
    }
    return tools;
  };
  return {
    describe(): ScriptApiMethod[] {
      return [...snapshot()].map(([key, tool]) => {
        const schema = isPlainObject(tool.inputSchema) ? tool.inputSchema as JsonObject : undefined;
        return {
          name: `yuri.${key}`, signature: `${key}(input)`, description: tool.description,
          ...(schema ? { inputSchema: schema } : {}), remote: false, source: 'plugin',
        };
      });
    },
    handlers(): Readonly<Record<string, PluginHandler>> {
      const handlers: Record<string, PluginHandler> = {};
      for (const [key, definition] of snapshot()) {
        const handler: PluginHandler = async (args, ctx) => {
          requireArgCount(args, 1, 1, `${key}(input)`);
          const input = args[0];
          if (!isPlainObject(input)) throw invalid('Plugin tool input must be a JSON object.');
          if (Object.hasOwn(input, 'target')) throw new ScriptCallError('remote_unsupported', 'Plugin tools run on this Host.');
          const tool = getTool ? getTool(definition.pluginId, definition.name) : activeTools().find(
            (tool) => tool.pluginId === definition.pluginId && tool.name === definition.name,
          );
          if (tool !== definition) throw new ScriptCallError('plugin_unavailable', 'Plugin tool is unavailable.');
          ctx.signal.throwIfAborted();
          let result: unknown;
          try {
            result = await Effect.runPromise(tool.execute(input, {
              signal: ctx.signal, caller: ctx.caller, runId: ctx.runId, task: ctx.task, surface: 'script',
            }), { signal: ctx.signal });
          } catch {
            ctx.signal.throwIfAborted();
            throw new ScriptCallError('plugin_error', 'Plugin tool execution failed.');
          }
          return jsonResult(result);
        };
        if (definition.sensitive) Object.assign(handler, { sensitive: true });
        handlers[key] = handler;
      }
      return handlers;
    },
  };
}
