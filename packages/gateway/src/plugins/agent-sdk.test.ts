import { expect, it } from 'vitest';
import { openSqliteDb } from '../core/sqlite.ts';
import type { AgentPluginScope } from './agent-contract.ts';
import { AgentRegistry } from './agent-registry.ts';
import { Plugin } from './agent-sdk.ts';

const metadata = { id: 'probe', name: 'Probe', version: '1.0.0', engines: ['codex'] };
const policy = { name: 'Probe', version: '1.0.0', engines: ['codex'], access: { probe: 'read' as const } };
const scope: AgentPluginScope = {
  instanceID: 'test', directory: '/fixture', engine: 'codex', sessionID: 'ses_case', messageID: 'msg_case',
  approve: async () => false, signal: new AbortController().signal,
};
const tool = {
  name: 'probe', description: 'Probe', input: { type: 'object', properties: {}, additionalProperties: false },
  execute: async () => ({ content: 'ok' }),
};

it('activates only explicitly, revokes saved handlers and cleans each instance once', async () => {
  const calls: string[] = [];
  const definition = Plugin.define({ ...metadata, setup(ctx) {
    calls.push('setup');
    ctx.onDispose(() => { calls.push('first'); });
    ctx.register({
      skills: [{ id: 'help', summary: 'Probe', content: 'Ask for a probe' }],
      instructions: [{ channel: 'developer', content: 'Probe', required: true }],
      hooks: { 'turn.before': async () => 'deny' },
      methods: [{ id: 'probe', inputSchema: tool.input, access: 'read', execute: async (_, scope) => scope.signal }],
    });
    return async () => { calls.push('last'); };
  } });
  expect(calls).toEqual([]);
  const { plugin, dispose } = await Plugin.activate(definition);
  expect(plugin.skills?.[0].id).toBe('help');
  expect(plugin.instructions?.[0].required).toBe(true);
  expect(await plugin.hooks?.['turn.before']?.(scope)).toBe('deny');
  const execute = plugin.methods![0].execute;
  const signal = await execute({}, scope);
  await Promise.all([dispose(), dispose()]);
  expect(signal).toMatchObject({ aborted: true });
  expect(calls).toEqual(['setup', 'last', 'first']);
  await expect(execute({}, scope)).rejects.toThrow();
  await expect(plugin.hooks!['turn.before']!(scope)).rejects.toThrow();
});

it('rolls back setup even when a cleanup throws', async () => {
  let cleaned = false;
  await expect(Plugin.activate({ ...metadata, setup(ctx) {
    ctx.onDispose(() => { cleaned = true; });
    ctx.onDispose(() => { throw Error('cleanup'); });
    throw Error('setup');
  } })).rejects.toThrow(AggregateError);
  expect(cleaned).toBe(true);
});

it('projects V2 tools with explicit access, cancellation, disposal and setup cleanup', async () => {
  let cleaned = false;
  let remove!: () => Promise<void>;
  const definition = Plugin.fromOpenCodeV2({ id: 'probe', async setup(ctx) {
    const first = await ctx.tool.transform(editor => editor.add(tool));
    await first.dispose();
    const second = await ctx.tool.transform(editor => editor.add({ ...tool, async execute(_, context) {
      return { content: `${context.sessionID}:${context.messageID}:${ctx.options.mode}` };
    } }));
    await first.dispose();
    remove = second.dispose;
    return () => { cleaned = true; };
  } }, { ...policy, options: { mode: 'test' } });
  const active = await Plugin.activate(definition);
  expect(active.plugin.tools).toEqual([{ name: 'probe', description: 'Probe', method: 'probe' }]);
  const method = active.plugin.methods![0];
  expect(method.access).toBe('read');
  expect(await method.execute({}, scope)).toBe('ses_case:msg_case:test');
  await expect(method.execute({}, { ...scope, signal: AbortSignal.abort() })).rejects.toThrow();
  await remove();
  await expect(method.execute({}, scope)).rejects.toThrow('disposed');
  await active.dispose();
  expect(cleaned).toBe(true);
});

it('rejects unsupported domains, editor operations, tool options and ambiguous registrations', async () => {
  for (const key of ['session', 'provider', 'storage', 'event', 'permission']) {
    await expect(Plugin.activate(Plugin.fromOpenCodeV2({ id: 'probe', setup(ctx) {
      Reflect.get(ctx, key);
    } }, policy))).rejects.toThrow(`ctx.${key}`);
  }
  for (const key of ['remove', 'namespace', 'update']) {
    await expect(Plugin.activate(Plugin.fromOpenCodeV2({ id: 'probe', async setup(ctx) {
      await ctx.tool.transform(editor => { Reflect.get(editor, key); });
    } }, policy))).rejects.toThrow(`editor.${key}`);
  }
  for (const item of [tool, { ...tool, name: 'other' }, { ...tool, options: { permission: 'write' } }]) {
    await expect(Plugin.activate(Plugin.fromOpenCodeV2({ id: 'probe', async setup(ctx) {
      await ctx.tool.transform(editor => { editor.add(tool); editor.add(item); });
    } }, policy))).rejects.toThrow(/Duplicate|unauthorized|options/);
  }
});

it('rejects unsupported tool context and result fields without exposing the host scope', async () => {
  for (const key of ['approve', 'progress', 'metadata']) {
    const active = await Plugin.activate(Plugin.fromOpenCodeV2({ id: 'probe', async setup(ctx) {
      await ctx.tool.transform(editor => editor.add({ ...tool, async execute(_, context) {
        if (key !== 'metadata') Reflect.get(context, key);
        return { content: 'text', metadata: {} };
      } }));
    } }, policy));
    await expect(active.plugin.methods![0].execute({}, scope)).rejects.toThrow(key);
    await active.dispose();
  }
});

it('passes through real registry schema checks and approval before invoking the V2 executor', async () => {
  const db = await openSqliteDb(':memory:');
  const registry = new AgentRegistry(db, scope.instanceID);
  const directory = process.cwd();
  let calls = 0;
  const active = await Plugin.activate(Plugin.fromOpenCodeV2({ id: 'probe', async setup(ctx) {
    await ctx.tool.transform(editor => editor.add({ ...tool, async execute() {
      calls++;
      return { content: 'ok' };
    } }));
  } }, { ...policy, access: { probe: 'external' } }));
  try {
    registry.register(active.plugin, 'native');
    const row = registry.list(directory).find(item => item.id === 'probe')!;
    registry.enable(directory, row.id, row.revision, true);
    let approved = false;
    await registry.run({ ...scope, directory, approve: async () => approved }, registry.revision(directory, scope.engine), async extensions => {
      await expect(extensions.call('bad', 'probe', { unknown: true })).rejects.toThrow();
      await expect(extensions.call('no', 'probe', {})).rejects.toThrow();
      expect(calls).toBe(0);
      approved = true;
      expect(await extensions.call('yes', 'probe', {})).toBe('ok');
      expect(calls).toBe(1);
    });
  } finally {
    registry.close();
    db.close();
    await active.dispose();
  }
});

it('uses only the supplied plugin store and rejects async transforms or late edits', async () => {
  const keys = new Set<string>();
  let late!: () => void;
  const active = await Plugin.activate(Plugin.fromOpenCodeV2({ id: 'probe', async setup(ctx) {
    await ctx.storage.set('key', true);
    expect(await ctx.storage.get('key')).toBe(true);
    expect(() => Reflect.get(ctx.storage, 'scan')).toThrow('ctx.storage.scan');
    await ctx.tool.transform(editor => { late = () => editor.add(tool); });
    return () => ctx.storage.remove('key');
  } }, { ...policy, storage: {
    async get(key) { return keys.has(key); }, async set(key) { keys.add(key); }, async remove(key) { keys.delete(key); },
  } }));
  expect(late).toThrow('Expired');
  await active.dispose();
  expect(keys.size).toBe(0);
  await expect(Plugin.activate(Plugin.fromOpenCodeV2({ id: 'probe', async setup(ctx) {
    await ctx.tool.transform(async editor => { editor.add(tool); });
  } }, policy))).rejects.toThrow('synchronous');
});
