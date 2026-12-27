import { OpenCode } from '@opencode/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openSqliteDb, type SqliteDb } from '../core/sqlite.ts';
import type { AgentExtensions, AgentPluginScope } from './agent-contract.ts';
import { type AgentIntegrations, createAgentIntegrations } from './agent-integrations.ts';
import { AgentRegistry } from './agent-registry.ts';

const scope: AgentPluginScope = {
  instanceID: 'fixture', directory: process.cwd(), engine: 'codex', sessionID: 's1', messageID: 'm1',
  signal: new AbortController().signal, approve: async () => { throw new Error('Unexpected approval'); },
};
const engines = [scope.engine];
let db: SqliteDb;
let registry: AgentRegistry;
beforeEach(async () => {
  db = await openSqliteDb(':memory:');
  registry = new AgentRegistry(db, scope.instanceID);
});
afterEach(() => { registry.close(); db.close(); });

function install(options: AgentIntegrations) {
  for (const plugin of createAgentIntegrations(options)) registry.register(plugin, 'native');
  expect(registry.revision(scope.directory, scope.engine)).toBe('');
  for (const row of registry.list(scope.directory)) registry.enable(scope.directory, row.id, row.revision, true);
}

function run(execute: (extensions: AgentExtensions) => Promise<void>, approve = scope.approve) {
  return registry.run({ ...scope, approve }, registry.revision(scope.directory, scope.engine), execute);
}

const task = { id: 't-1', reqId: 'req-1', title: 'Task', status: 'done', note: '', updatedAt: '2026-01-01', order: 1 };
const requirement = { id: 'req-1', title: 'Requirement', stage: 'active', docs: [], note: '', order: 1 };
const board = { title: 'Board', updatedAt: task.updatedAt, tasks: [task], requirements: [requirement] };

// Exercise the installed SDK's actual wire encoding. No transport leaves the test process.
function tapTable(responses: unknown[], allowWrites = false) {
  const requests: unknown[] = [];
  const client = OpenCode.make({ baseUrl: 'https://fixture.invalid', fetch: (async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    expect(url.pathname).toBe('/api/rpc/taptable/request');
    expect(url.searchParams.get('location[directory]')).toBe(scope.directory);
    requests.push(await request.json());
    return Response.json({ output: responses.shift() });
  }) as typeof fetch });
  install({ engines, taptable: { version: '0.1.1', rpc: client.rpc, allowWrites } });
  return requests;
}

it('requires explicit host bindings and verified engines', () => {
  expect(createAgentIntegrations()).toEqual([]);
  expect(createAgentIntegrations({ engines })).toEqual([]);
  expect(createAgentIntegrations({ engines: [], taptable: { version: '1', rpc: { call: async () => ({}) } } })).toEqual([]);
});

it('routes only the two trusted Eficy tools and validates both diagnostic variants', async () => {
  const source = 'export default function Demo(){ return <div>Hello</div> }';
  const template = { path: 'analytics.eficy', source, validator: 'eficy_validate', demoData: true };
  const success = { valid: true, bytes: 57, imports: [] };
  const failure = { valid: false, code: 'default-export', error: 'Expected exactly one direct default export of a React component.' };
  let calls = 0;
  install({ engines, eficy: {
    version: '0.5.10',
    async template(input, context) {
      calls++;
      expect(input).toEqual({ preset: 'analytics' });
      expect(context.directory).toBe(scope.directory);
      expect(context.signal.aborted).toBe(false);
      return { content: JSON.stringify(template) };
    },
    async validate(input) {
      calls++;
      return { content: JSON.stringify(input.source === source ? success : input.source === 'oops' ? failure : { valid: true }) };
    },
  } });
  await run(async ({ call }) => {
    await expect(call('a', 'eficy_template', { preset: '../demo' })).rejects.toThrow();
    expect(await call('b', 'eficy_template', { preset: 'analytics' })).toEqual(template);
    expect(await call('c', 'eficy_validate', { path: template.path, source })).toEqual(success);
    expect(await call('d', 'eficy_validate', { path: template.path, source: 'oops' })).toEqual(failure);
    await expect(call('e', 'eficy_validate', { path: template.path, source: '' })).rejects.toThrow();
  });
  expect(calls).toBe(4);
});

it('limits default TapTable access to fixed reads and rejects error bodies and malformed data', async () => {
  const requests = tapTable([{ status: 200, text: JSON.stringify(board) }, { status: 200, text: '# Board' },
    { status: 404, text: 'private error' }, { status: 200, text: '{}' }]);
  await run(async ({ call, tools }) => {
    expect(tools.map(tool => tool.name)).toEqual(['taptable_list', 'taptable_markdown']);
    await expect(call('a', 'taptable_list', { method: 'DELETE', path: '/api/tasks/t-1' })).rejects.toThrow();
    await expect(call('b', 'taptable_task_status', { id: task.id, status: 'done' })).rejects.toThrow();
    expect(await call('c', 'taptable_list', {})).toEqual(board);
    expect(await call('d', 'taptable_markdown', {})).toBe('# Board');
    await expect(call('e', 'taptable_list', {})).rejects.toThrow('TAPTABLE_REQUEST_FAILED');
    await expect(call('f', 'taptable_list', {})).rejects.toThrow();
  });
  expect(requests).toEqual(['/api/board', '/api/export/markdown', '/api/board', '/api/board'].map(path => ({ input: { method: 'GET', path } })));
});

it('requires approval of the exact field and target, observes cancellation and never retries an ambiguous write', async () => {
  const requests = tapTable([{ status: 200, text: JSON.stringify({ task, board }) },
    { status: 200, text: JSON.stringify({ requirement, board }) }], true);
  const input = { id: task.id, status: task.status };
  const cancel = new AbortController();
  const approvals: string[] = [];
  await run(async ({ call }) => {
    const name = 'taptable_task_status';
    await expect(call('extra', name, { ...input, note: 'unapproved' })).rejects.toThrow();
    await expect(call('deny', name, input)).rejects.toThrow('PLUGIN_DENIED');
    await expect(call('cancel', name, input, cancel.signal)).rejects.toThrow();
    await expect(call('path', name, { ...input, id: '../tasks' })).rejects.toThrow('TAPTABLE_INPUT_INVALID');
    expect(requests).toEqual([]);
    expect(await Promise.all([call('ok', name, input), call('ok', name, input)])).toEqual([task, task]);
    await expect(call('ok', name, { ...input, status: 'todo' })).rejects.toThrow('PLUGIN_CALL_CONFLICT');
    const note = () => call('unknown', 'taptable_requirement_note', { id: requirement.id, note: 'changed' });
    await expect(note()).rejects.toThrow('TAPTABLE_UPDATE_UNCONFIRMED');
    await expect(note()).rejects.toThrow('TAPTABLE_UPDATE_UNCONFIRMED');
  }, async (id, description) => {
    approvals.push(description);
    if (id === 'cancel') cancel.abort();
    return id !== 'deny';
  });
  expect(approvals).toHaveLength(5);
  expect(approvals[3]).toContain(JSON.stringify(input));
  expect(requests).toEqual([
    { input: { method: 'PATCH', path: '/api/tasks/t-1', payload: { status: 'done' } } },
    { input: { method: 'PATCH', path: '/api/requirements/req-1', payload: { note: 'changed' } } },
  ]);
});
