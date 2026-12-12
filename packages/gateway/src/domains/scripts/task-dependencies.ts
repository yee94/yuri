export type ScriptDependency =
  | { kind: 'plugin'; pluginId: string; tool: string }
  | { kind: 'mcp'; server: string; tool: string };

const sourceTokens = /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[A-Za-z_$][\w$]*|[^\s]/g;
const identifier = /^[A-Za-z_$][\w$]*$/;

function literal(token?: string): string | undefined {
  if (token?.startsWith('"') || token?.startsWith("'")) {
    const value = token.slice(1, -1);
    if (!value.includes('\\')) return value;
    if (token.startsWith('"')) {
      try { return JSON.parse(token); } catch { return undefined; }
    }
  }
  return undefined;
}

function property(tokens: readonly string[], index: number): { name: string; next: number } | null {
  const separator = tokens[index];
  const token = tokens[index + 1];
  if (separator === '.' && token && identifier.test(token)) return { name: token, next: index + 2 };
  if (separator === '[' && tokens[index + 2] === ']') {
    const name = literal(token);
    if (name) return { name, next: index + 3 };
  }
  return null;
}

export function scanScriptDependencies(source: string): ScriptDependency[] {
  const dependencies = new Map<string, ScriptDependency>();
  const add = (dependency: ScriptDependency) => dependencies.set(JSON.stringify(dependency), dependency);
  if (source.includes('plugins') || source.includes('mcp')) {
    const tokens = (source.match(sourceTokens) ?? []).filter((token) => !token.startsWith('//') && !token.startsWith('/*'));
    for (let index = 0; index < tokens.length; index++) {
      if (tokens[index] !== 'yuri' || tokens[index - 1] === '.') continue;
      const namespace = property(tokens, index + 1);
      if (namespace?.name === 'plugins') {
        const plugin = property(tokens, namespace.next);
        const tool = plugin && property(tokens, plugin.next);
        if (plugin && tool) add({ kind: 'plugin', pluginId: plugin.name, tool: tool.name });
      }
      if (namespace?.name === 'mcp') {
        const call = property(tokens, namespace.next);
        if (call?.name !== 'call' || tokens[call.next] !== '(' || tokens[call.next + 2] !== ',') continue;
        const server = literal(tokens[call.next + 1]);
        const tool = literal(tokens[call.next + 3]);
        if (server && tool && tokens[call.next + 4] === ',') add({ kind: 'mcp', server, tool });
      }
    }
  }
  return [...dependencies.values()];
}

export function missingScriptDependencies(
  dependencies: readonly ScriptDependency[],
  available: (dependency: ScriptDependency) => boolean | undefined,
): ScriptDependency[] {
  return dependencies.filter((dependency) => available(dependency) === false);
}
