import { Effect } from 'effect';
import type { YuriPluginTool } from '../../../plugins/plugin-host.ts';
import { scriptPluginToolName } from '../../../plugins/tool-name.ts';
import type { ScriptApiMethod } from '../api-registry.ts';
import { ScriptCallError, type JsonObject, type JsonValue, type ScriptHandler } from '../contract.ts';
import { invalid, isPlainObject, requireArgCount } from './script-args.ts';

export { scriptPluginToolName } from '../../../plugins/tool-name.ts';

const MAX_PLUGIN_RESULT_BYTES = 1024 * 1024;
const SENSITIVE_KEY_RE = /(?:api[_-]?key|secret|token|password|passwd|authorization|cookie|private[_-]?key)/i;
const RAW_SECRET_VALUE_RE = /^(?:sk-|ghp_|gho_|xox[baprs]-|AIza|Bearer\s+)/i;

function redactSensitiveJson(value: JsonValue): JsonValue {
  if (typeof value === 'string') return RAW_SECRET_VALUE_RE.test(value.trim()) ? '[REDACTED]' : value;
  if (Array.isArray(value)) return value.map(redactSensitiveJson);
  if (value && typeof value === 'object') {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : redactSensitiveJson(v);
    }
    return out;
  }
  return value;
}

function jsonResult(value: unknown, sensitive = false): JsonValue {
  const invalidResult = () => new ScriptCallError('invalid_plugin_result', 'Plugin tools must return a JSON value.');
  let encoded: string;
  try {
    encoded = JSON.stringify(value, function (key, projected: unknown) {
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
  } catch {
    throw invalidResult();
  }
  if (Buffer.byteLength(encoded, 'utf8') > MAX_PLUGIN_RESULT_BYTES) {
    throw new ScriptCallError('plugin_result_too_large', 'Plugin tool result exceeds maximum allowed size.');
  }
  const parsed = JSON.parse(encoded) as JsonValue;
  return sensitive ? redactSensitiveJson(parsed) : parsed;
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
          if (!tool || (tool !== definition && (tool.pluginId !== definition.pluginId || tool.name !== definition.name || tool.version !== definition.version))) {
            throw new ScriptCallError('plugin_unavailable', 'Plugin tool is unavailable.');
          }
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
          return jsonResult(result, Boolean(definition.sensitive));
        };
        if (definition.sensitive) Object.assign(handler, { sensitive: true });
        handlers[key] = handler;
      }
      return handlers;
    },
  };
}
