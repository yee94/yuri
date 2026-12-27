import type { AgentAccess, AgentPlugin, AgentPluginScope } from './agent-contract.ts';
import { assertAgentPlugin } from './agent-package.ts';
import { validPluginToolSegment } from './tool-name.ts';

type Metadata = Pick<AgentPlugin, 'id' | 'name' | 'version' | 'engines'>;
type Contributions = Omit<AgentPlugin, keyof Metadata>;
type Cleanup = () => void | Promise<void>;
type SetupResult = void | Cleanup;

interface Definition extends Metadata {
  setup(ctx: {
    register(contributions: Contributions): void;
    onDispose(cleanup: Cleanup): void;
    signal: AbortSignal;
  }): SetupResult | Promise<SetupResult>;
}

export interface ActiveAgentPlugin {
  readonly plugin: AgentPlugin;
  dispose(): Promise<void>;
}

// Only explicitly imported, trusted implementations may enter this API.
async function activate(definition: Definition): Promise<ActiveAgentPlugin> {
  const { id, name, version, engines } = definition;
  const lifetime = new AbortController();
  const cleanups: Cleanup[] = [];
  let closing: Promise<void> | undefined;
  let contributions: Contributions | undefined;
  let settingUp = true;
  function dispose() {
    closing ??= Promise.resolve().then(async () => {
      const failures: unknown[] = [];
      for (const cleanup of cleanups.reverse()) {
        try { await cleanup(); } catch (error) { failures.push(error); }
      }
      cleanups.length = 0;
      if (failures.length) throw new AggregateError(failures, 'Agent plugin cleanup failed');
    });
    lifetime.abort();
    return closing;
  }
  function onDispose(cleanup: Cleanup) {
    if (!settingUp || typeof cleanup !== 'function') throw new Error('Invalid agent plugin cleanup');
    cleanups.push(cleanup);
  }
  try {
    const cleanup = await definition.setup({
      signal: lifetime.signal, onDispose,
      register(value) {
        if (!settingUp || contributions) throw new Error('Register contributions once during setup');
        contributions = value;
      },
    });
    if (cleanup !== undefined) onDispose(cleanup);
    settingUp = false;
    if (!contributions) throw new Error('Missing agent plugin contributions');
    assertAgentPlugin({ ...contributions, id, name, version, engines });
    const { methods, hooks, instructions, tools, skills } = contributions;
    const guardedHooks: AgentPlugin['hooks'] = {};
    for (const [key, hook] of Object.entries(hooks ?? {})) {
      guardedHooks[key as keyof typeof guardedHooks] = async event => {
        lifetime.signal.throwIfAborted();
        return hook(event);
      };
    }
    return {
      plugin: {
        id, name, version, engines, tools, skills, hooks: guardedHooks,
        instructions: instructions?.map(item => {
          const compose = item.content;
          if (typeof compose === 'string') return item;
          return { ...item, content: async (event: Parameters<typeof compose>[0]) => {
            const signal = AbortSignal.any([event.signal, lifetime.signal]);
            signal.throwIfAborted();
            return compose({ ...event, signal });
          } };
        }),
        methods: methods?.map(({ execute, ...method }) => ({
          ...method,
          async execute(input, scope) {
            const signal = AbortSignal.any([scope.signal, lifetime.signal]);
            signal.throwIfAborted();
            return execute(input, { ...scope, signal });
          },
        })),
      },
      dispose,
    };
  } catch (error) {
    settingUp = false;
    try { await dispose(); } catch (failure) {
      throw new AggregateError([error, failure], 'Agent plugin setup and rollback failed', { cause: failure });
    }
    throw error;
  }
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
interface V2Policy extends Omit<Metadata, 'id'> {
  access: Readonly<Record<string, AgentAccess>>;
  options?: Record<string, Json>;
  /** Supplied only when the host has a durable, plugin-scoped store. */
  storage?: {
    get(key: string): Promise<Json | undefined>;
    set(key: string, value: Json): Promise<void>;
    remove(key: string): Promise<void>;
  };
}
interface V2Tool {
  name: string;
  description: string;
  input: Record<string, unknown>;
  execute(input: Record<string, unknown>, context: Pick<AgentPluginScope, 'sessionID' | 'messageID' | 'signal'>): Promise<{ content: string }>;
}
interface V2Context {
  options: Record<string, Json>;
  storage: NonNullable<V2Policy['storage']>;
  tool: {
    transform(callback: (editor: { add(tool: V2Tool): void }) => void): Promise<{ dispose(): Promise<void> }>;
  };
}

function subset<T extends object>(path: string, api: T): T {
  return new Proxy(Object.freeze(api), {
    get(target, key) {
      if (key === 'then') return undefined; // Promise resolution checks registration objects for thenables.
      if (!Object.hasOwn(target, key)) throw new Error(`Unsupported OpenCode V2 API: ${path}.${String(key)}`);
      return Reflect.get(target, key);
    },
  });
}

function checkFields(value: object, allowed: string[]) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`Unsupported OpenCode V2 field: ${key}`);
  }
}

// The full upstream Context is deliberately wider. Runtime admission is by capability, not by type assertion.
function fromOpenCodeV2(source: { id: string; setup(ctx: V2Context): SetupResult | Promise<SetupResult> }, policy: V2Policy): Definition;
function fromOpenCodeV2(source: { id: string; setup(ctx: never): SetupResult | Promise<SetupResult> }, policy: V2Policy): Definition;
function fromOpenCodeV2(source: { id: string; setup(ctx: V2Context): SetupResult | Promise<SetupResult> }, policy: V2Policy): Definition {
  checkFields(source, ['id', 'setup', 'server']);
  if (typeof source.setup !== 'function') throw new Error('Expected OpenCode V2 Promise plugin setup');
  const { access, options, storage, name, version, engines } = policy;
  return {
    id: source.id, name, version, engines,
    async setup({ register, onDispose, signal }) {
      const entries = new Map<string, V2Tool>();
      let open = true;
      const tool = subset<V2Context['tool']>('ctx.tool', {
        transform(callback) {
          if (!open) throw new Error('OpenCode V2 tool registration requires setup');
          const batch = new Map<string, V2Tool>();
          let editing = true;
          try {
            const result: unknown = callback(subset('editor', {
              add(item: V2Tool) {
                if (!editing) throw new Error('Expired OpenCode V2 editor');
                checkFields(item, ['name', 'description', 'input', 'execute']);
                const key = item.name;
                if (!validPluginToolSegment(key) || !/^[a-zA-Z0-9_-]+$/.test(key) || !Object.hasOwn(access, key)
                  || !['read', 'write', 'external'].includes(access[key]) || typeof item.execute !== 'function'
                  || typeof item.description !== 'string' || item.input?.type !== 'object') throw new Error(`Invalid or unauthorized OpenCode V2 tool: ${key}`);
                if (entries.has(key) || batch.has(key)) throw new Error(`Duplicate OpenCode V2 tool: ${key}`);
                batch.set(key, { ...item, input: structuredClone(item.input) });
              },
            }));
            if (result !== undefined) {
              void Promise.resolve(result).catch(() => {});
              throw new Error('OpenCode V2 transforms must be synchronous and return void');
            }
          } finally { editing = false; }
          for (const [key, item] of batch) entries.set(key, item);
          return Promise.resolve(subset('registration', {
            async dispose() {
              for (const [key, item] of batch) if (entries.get(key) === item) entries.delete(key);
            },
          }));
        },
      });
      onDispose(() => entries.clear());
      try {
        const cleanup = await source.setup(subset('ctx', {
          options: structuredClone(options ?? {}), tool,
          get storage() {
            if (!storage) throw new Error('Unsupported OpenCode V2 API: ctx.storage');
            return subset('ctx.storage', { get: storage.get.bind(storage), set: storage.set.bind(storage), remove: storage.remove.bind(storage) });
          },
        }));
        if (cleanup !== undefined) onDispose(cleanup);
      } finally { open = false; }
      const active = [...entries.values()];
      register({
        tools: active.map(({ name, description }) => ({ name, description, method: name })),
        methods: active.map(item => ({
          id: item.name, access: access[item.name], inputSchema: item.input,
          async execute(input, scope) {
            if (signal.aborted || entries.get(item.name) !== item) throw new Error('OpenCode V2 registration disposed');
            const result = await item.execute(input, subset('context', {
              sessionID: scope.sessionID, messageID: scope.messageID, signal: scope.signal,
            }));
            checkFields(result, ['content']);
            if (typeof result.content !== 'string') throw new Error('Expected OpenCode V2 text content');
            return result.content;
          },
        })),
      });
    },
  };
}

export const Plugin = { define: (definition: Definition) => definition, activate, fromOpenCodeV2 };
