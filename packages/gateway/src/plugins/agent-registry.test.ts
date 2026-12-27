import { afterEach, beforeEach, expect, it } from 'vitest';
import { openSqliteDb, type SqliteDb } from '../core/sqlite.ts';
import { AgentRegistry } from './agent-registry.ts';
import type { AgentPlugin, AgentPluginScope } from './agent-contract.ts';

let db: SqliteDb;
let registry: AgentRegistry;
let executed = 0;
const scope: AgentPluginScope = {
  instanceID: 'local', directory: process.cwd(), engine: 'codex', sessionID: 'ses_1', messageID: 'msg_1',
  signal: new AbortController().signal, approve: async () => true,
};
const schema = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false };
const plugin: AgentPlugin = {
  id: 'boards', name: 'Boards', version: '1.0.0', engines: ['codex'],
  skills: [{ id: 'board', summary: 'Read a board', content: 'Only the requested board.' }],
  methods: [{ id: 'update', access: 'write', inputSchema: schema, execute: async input => { executed++; return input; } }],
  tools: [{ name: 'board_update', method: 'update', description: 'Update board' }],
};
beforeEach(async () => {
  executed = 0;
  db = await openSqliteDb(':memory:');
  registry = new AgentRegistry(db, 'local');
  registry.register(plugin, 'native');
});
afterEach(() => { registry.close(); db.close(); });
const enable = (enabled = true) => {
  const row = registry.list(scope.directory).find(item => item.id === 'boards')!;
  registry.enable(scope.directory, row.id, row.revision, enabled);
};
it('keeps grants private to the instance and canonical directory, including after restart', () => {
  expect(registry.revision(scope.directory, scope.engine)).toBe('');
  enable();
  expect(registry.revision(scope.directory, 'codex')).not.toBe('');
  expect(registry.revision(scope.directory, 'pi')).toBe('');
  expect(registry.revision('/', 'codex')).toBe('');
  const other = new AgentRegistry(db, 'other');
  other.register(plugin, 'native');
  expect(other.revision(scope.directory, 'codex')).toBe('');
  const reopened = new AgentRegistry(db, 'local');
  reopened.register(plugin, 'native');
  expect(reopened.revision(scope.directory, 'codex')).toEqual(registry.revision(scope.directory, 'codex'));
  other.close(); reopened.close();
});
it('exposes only exported tools, validates parameters and deduplicates concurrent calls', async () => {
  enable();
  const revision = registry.revision(scope.directory, 'codex');
  await registry.run({ ...scope, skills: ['board'] }, revision, async extensions => {
    expect(extensions.context).toContain('Only the requested board.');
    expect(await extensions.call('lookup', 'yuri_skill_load', { id: 'board' })).toBe('Only the requested board.');
    await expect(extensions.call('missing', 'yuri_skill_load', { id: 'other' })).rejects.toThrow();
    await expect(extensions.call('hidden', 'update', {})).rejects.toThrow();
    await expect(extensions.call('bad', 'board_update', { key: 12 })).rejects.toThrow();
    const invoke = () => extensions.call('one', 'board_update', { key: 'x' });
    expect(await Promise.all([invoke(), invoke()])).toEqual([{ key: 'x' }, { key: 'x' }]);
    await expect(extensions.call('one', 'board_update', { key: 'y' })).rejects.toThrow();
  });
  expect(executed).toBe(1);
});
it('revoking and re-enabling during approval invalidates the pending and queued grant', async () => {
  enable();
  const revision = registry.revision(scope.directory, 'codex');
  await expect(registry.run({ ...scope, approve: async () => { enable(false); enable(); return true; } }, revision,
    async extensions => { await extensions.call('x', 'board_update', { key: 'x' }); })).rejects.toThrow();
  await expect(registry.run(scope, revision, async () => { executed++; })).rejects.toThrow();
  expect(executed).toBe(0);
});
it('does not retry an external write after an unknown result', async () => {
  registry.register({ ...plugin, id: 'other', skills: [], methods: [{ ...plugin.methods![0]!, execute: async () => { executed++; throw Error('unknown'); } }] }, 'native');
  const row = registry.list(scope.directory).find(item => item.id === 'other')!;
  registry.enable(scope.directory, row.id, row.revision, true);
  const run = () => registry.run(scope, registry.revision(scope.directory, 'codex'), async extensions => {
    await extensions.call('write1', 'board_update', { key: 'x' });
  });
  await expect(run()).rejects.toThrow();
  await expect(run()).rejects.toThrow();
  expect(executed).toBe(1);
});

it('waits for Host startup and rechecks project membership after approval', async () => {
  let present = true;
  registry.beginStartup(async () => present ? [scope.directory] : []);
  enable();
  const revision = registry.revision(scope.directory, 'codex');
  let admitted = false;
  const pending = registry.run({ ...scope, approve: async () => { present = false; return true; } }, revision, async extensions => {
    admitted = true;
    await extensions.call('one', 'board_update', { key: 'x' });
  });
  await Promise.resolve();
  expect(admitted).toBe(false);
  registry.ready();
  await expect(pending).rejects.toThrow('PLUGIN_PROJECT_UNAVAILABLE');
  expect(admitted).toBe(true);
  expect(executed).toBe(0);
});

it('drops optional unsupported instruction channels, rejects required ones and does not mutate user history', async () => {
  const append = { channel: 'system' as const, content: 'system-only', required: false };
  registry.register({ id: 'prompt', name: 'Prompt', version: '1', engines: ['codex', 'claude-code'],
    instructions: [append, { channel: 'developer', content: async event => `developer-${event.engine}`, required: false }] }, 'native');
  const row = registry.list(scope.directory).find(item => item.id === 'prompt')!;
  registry.enable(scope.directory, row.id, row.revision, true);
  for (const engine of ['codex', 'claude-code']) {
    await registry.run({ ...scope, engine }, registry.revision(scope.directory, engine), async ext => {
      expect(ext.context).toBe('');
      expect(ext.system).toBe(engine === 'codex' ? '' : 'system-only');
      expect(ext.developer).toBe(engine === 'codex' ? 'developer-codex' : '');
    });
  }
  registry.register({ id: 'strict', name: 'Strict', version: '1', engines: ['codex'], instructions: [{ ...append, required: true }] }, 'native');
  const strict = registry.list(scope.directory).find(item => item.id === 'strict')!;
  expect(strict.engines).toEqual([]);
  expect(() => registry.enable(scope.directory, strict.id, strict.revision, true)).toThrow('PLUGIN_INSTRUCTION_UNSUPPORTED');
});

it('runs policy hooks once per call and publishes only a local outcome without arguments or private context', async () => {
  const events: unknown[] = [];
  const hooks: string[] = [];
  const host = new AgentRegistry(db, 'hook-host', (_, event) => events.push(event));
  host.register({ ...plugin, hooks: {
    'turn.before': async () => { hooks.push('before'); },
    'tool.before': async event => { hooks.push(event.tool!); return event.callID === 'denied' ? 'deny' : undefined; },
    'tool.after': async () => { hooks.push('after'); },
    'turn.completed': async () => { hooks.push('done'); throw new Error('observer failure'); },
  } }, 'native');
  const row = host.list(scope.directory)[0]!;
  host.enable(scope.directory, row.id, row.revision, true);
  await host.run({ ...scope, instanceID: 'hook-host' }, host.revision(scope.directory, 'codex'), async extensions => {
    await expect(extensions.call('denied', 'board_update', { key: 'private' })).rejects.toThrow('PLUGIN_DENIED');
    await extensions.call('accepted', 'board_update', { key: 'private' });
  });
  expect(hooks).toEqual(['before', 'board_update', 'board_update', 'after', 'done']);
  expect(events).toHaveLength(1);
  expect(JSON.stringify(events)).not.toContain('private');
  expect(executed).toBe(1);
  host.close();
});
