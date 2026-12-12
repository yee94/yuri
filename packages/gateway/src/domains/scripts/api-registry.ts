import { type JsonObject, type ScriptHandler } from './contract.ts';
import { optionalToken, requireArgCount } from './handlers/script-args.ts';
import { toJson } from './handlers/service-result.ts';

export interface ScriptApiMethod {
  readonly name: string;
  readonly signature: string;
  readonly description: string;
  readonly inputSchema?: JsonObject;
  readonly remote: boolean;
  readonly source: 'builtin' | 'plugin' | 'mcp';
}

const describeMethod: ScriptApiMethod = {
  name: 'yuri.api.describe', signature: 'describe(prefix?)',
  description: 'List the current script methods and their parameter schemas.', remote: false, source: 'builtin',
};

export function makeScriptApiRegistry(
  builtin: readonly ScriptApiMethod[],
  extensions?: () => readonly ScriptApiMethod[],
) {
  const base = new Map<string, ScriptApiMethod>();
  for (const method of [...builtin, describeMethod]) {
    if (base.has(method.name)) throw new Error(`Duplicate script API method: ${method.name}`);
    base.set(method.name, method);
  }
  const describe = (prefix?: string) => {
    const methods = new Map(base);
    for (const method of extensions?.() ?? []) {
      if (methods.has(method.name)) throw new Error(`Duplicate script API method: ${method.name}`);
      methods.set(method.name, method);
    }
    const scope = !prefix ? 'yuri' : (prefix === 'yuri' || prefix.startsWith('yuri.') ? prefix : `yuri.${prefix}`).replace(/\.$/, '');
    return [...methods.values()]
      .filter(({ name }) => name === scope || name.startsWith(`${scope}.`) || name.startsWith(`${scope}[`))
      .sort((left, right) => left.name.localeCompare(right.name));
  };
  const handler: ScriptHandler = async (args) => {
    requireArgCount(args, 0, 1, 'api.describe(prefix?)');
    return toJson(describe(optionalToken(args[0], 'prefix', 512)));
  };
  return { describe, handler };
}
