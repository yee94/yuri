import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type { PublishEventInput } from '../core/event-bus.ts';
import { openSqliteDb } from '../core/sqlite.ts';
import { AgentRegistry } from '../plugins/agent-registry.ts';
import { makeEngineExecutor } from './engine-executor.ts';
import { createBuiltinEngine, type BuiltinEngineOptions, type TurnContext } from './drivers/builtin-engine.ts';
import { OPENCODE_SHARED_SERVICE_CAPABILITIES, SHARED_SERVICE_INSTANCE_ID } from './drivers/opencode-shared-service.ts';
import { routeLocalEngines } from './engine-routing.ts';

const instance = { id: SHARED_SERVICE_INSTANCE_ID, label: 'test', driverKind: 'opencode-shared-service',
  capabilities: OPENCODE_SHARED_SERVICE_CAPABILITIES, scope: { kind: 'local' }, idleTtlMs: 0, createdAt: 1 } as const;

async function setup(options: Pick<BuiltinEngineOptions, 'pluginAdmission' | 'turnExecutor'>) {
  const db = await openSqliteDb(':memory:');
  const events: PublishEventInput[] = [];
  const approval = latch();
  const bus = { publish: (event: PublishEventInput) => {
    events.push(event);
    if (event.type === 'runtime.request.created') approval.open();
    return Effect.succeed({});
  } } as never;
  const calls: string[] = [];
  const original = { id: 'original', location: { directory: '/workspace' }, time: { created: 1, updated: 2 }, metadata: { hidden: true } };
  const boot = () => createBuiltinEngine({ ...options, db, bus, instanceId: instance.id, directory: '/workspace', version: 'test' });
  let engine = boot();
  const route = () => routeLocalEngines({
    kind: instance.driverKind, capabilities: () => instance.capabilities,
    openSession: () => { throw new Error('unexpected open'); }, probe: () => { throw new Error('unexpected probe'); },
    handleRequest: (_, request, path) => {
      calls.push(`${request.method} ${path}`);
      const data = path === '/api/session/active' ? {} : path.includes('/message?') ? [
        { id: 'a', type: 'user', text: 'hello', metadata: { instructions: 'hidden' }, time: { created: 1 } },
        { id: 'hidden', type: 'user', text: 'hidden', synthetic: true, time: { created: 1 } },
        { id: 'b', type: 'assistant', content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: 'world' }], time: { created: 2 } },
      ] : original;
      return Effect.succeed(Response.json({ data }));
    },
  }, engine, bus, db, () => false);
  let driver = route();
  const call = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => Effect.runPromise(driver.handleRequest(instance,
    new Request(`http://runtime.invalid/api/${path}`, { method, body: JSON.stringify(body) }), `/api/${path}`));
  return { calls, call, db, events, approval, restart: async () => { await engine.close(); engine = boot(); driver = route(); },
    close: async () => { await engine.close(); db.close(); } };
}

it('keeps ordinary forks of existing isolated sessions private and copies visible history only', async () => {
  const turns: TurnContext[] = [];
  const { calls, call, close, restart, db } = await setup({ turnExecutor: async ctx => { turns.push(ctx); } });
  try {
    const { data: source } = await (await call('session', { privateOpenCode: true })).json();
    const { data: messages } = await (await call('session/original/message?order=asc')).json();
    for (const message of messages) db.prepare('INSERT INTO builtin_messages (session_id,id,data) VALUES (?,?,?)')
      .run(source.id, message.id, JSON.stringify(message));
    const { data } = await (await call(`session/${source.id}/fork`, {})).json();
    expect(data.id).not.toBe('original');
    expect(data.privateOpenCode).toBe(true);
    expect(JSON.stringify(data)).not.toContain('hidden');
    expect(calls.every(path => path.startsWith('GET '))).toBe(true);
    await restart();
    calls.length = 0;
    const history = await (await call(`session/${data.id}/message?order=asc`)).json();
    expect(history.data).toMatchObject([{ text: 'hello' }, { content: [{ type: 'text', text: 'world' }] }]);
    expect(JSON.stringify(history)).not.toContain('hidden');
    const fork = await (await call(`session/${data.id}/fork`, { before: 'b', privateOpenCode: false })).json();
    await call(`session/${fork.data.id}/prompt`, { text: 'test' });
    await call(`experimental/session/${fork.data.id}/wait`, {});
    expect(turns[0]).toMatchObject({ privateOpenCode: true, managed: true, pluginRevision: '' });
    expect(turns[0]?.history).toHaveLength(2);
    expect(calls).toEqual([]);
    await call('session/original/prompt', { text: 'still shared' });
    await call('session', { privateOpenCode: 'true', metadata: { privateOpenCode: true } });
    expect(calls).toEqual(['POST /api/session/original/prompt', 'POST /api/session']);
  } finally { await close(); }
});

function latch() {
  let open!: () => void;
  const ready = new Promise<void>(resolve => { open = resolve; });
  return { open, ready };
}

it('disabling an actual plugin removes its approval and prevents the queued grant from executing', async () => {
  const db = await openSqliteDb(':memory:');
  const plugins = new AgentRegistry(db, instance.id);
  const directory = process.cwd();
  let writes = 0, runs = 0;
  plugins.register({ id: 'boards', name: 'Boards', version: '1.0.0', engines: ['codex'],
    methods: [{ id: 'update', access: 'write', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => { writes++; return {}; } }],
    tools: [{ name: 'board_update', method: 'update', description: 'Update board' }],
  }, 'native');
  const row = plugins.list(directory).find(item => item.id === 'boards')!;
  plugins.enable(directory, row.id, row.revision, true);
  const { call, close, events, approval } = await setup({
    pluginAdmission: session => plugins.revision(session.location.directory, 'codex'),
    turnExecutor: makeEngineExecutor(undefined, { codex: async turn => {
      runs++;
      await turn.extensions!.call('one', 'board_update', {});
      return {};
    } }, undefined, plugins),
  });
  try {
    const { data: { id } } = await (await call('session', { directory, model: { providerID: 'yuri-cli-codex', id: '__default__' } })).json();
    const path = `session/${id}`;
    await call(`${path}/prompt`, { text: 'write' });
    await approval.ready;
    const { data: [request] } = await (await call(`${path}/permission`)).json();
    await call(`${path}/prompt`, { id: 'queued', delivery: 'queue', text: 'again' });
    plugins.enable(directory, row.id, row.revision, false);
    plugins.enable(directory, row.id, row.revision, true);
    expect((await call(`${path}/permission/${request.id}/reply`, { decision: 'once' })).status).toBe(404);
    for (let i = 0; i < 2; i++) await call(`experimental/session/${id}/wait`, {});
    expect((await (await call(`${path}/permission`)).json()).data).toEqual([]);
    expect(events.filter(event => event.type === 'runtime.request.resolved').map(event => event.properties?.requestID)).toEqual([request.id]);
    expect(events.filter(event => event.type === 'turn.failed')).toHaveLength(2);
    expect(runs).toBe(1);
    expect(writes).toBe(0);
  } finally { await close(); plugins.close(); db.close(); }
});

it('revokes just one pending tool approval, rejects late replies and emits one resolution per request', async () => {
  const ready = latch();
  const revoked = latch();
  const first = new AbortController();
  const second = new AbortController();
  const results: unknown[] = [];
  const { call, events, close } = await setup({ turnExecutor: async ctx => {
    const expired = new AbortController();
    expired.abort();
    const reason = (error: unknown) => error instanceof Error ? error.name : 'unknown';
    results.push(await ctx.ask('permission', { action: 'expired' }, expired.signal).catch(reason));
    const a = ctx.ask('permission', { action: 'first' }, first.signal).catch(reason);
    const b = ctx.ask('permission', { action: 'second' }, second.signal);
    ready.open();
    results.push(await a, ctx.signal.aborted);
    revoked.open();
    results.push(await b);
  } });
  try {
    const { data: { id } } = await (await call('session', { privateOpenCode: true })).json();
    const path = `session/${id}/permission`;
    await call(`session/${id}/prompt`, { text: 'approve' });
    await ready.ready;
    const { data: [a, b] } = await (await call(path)).json();
    first.abort();
    expect((await call(`${path}/${a.id}/reply`, { decision: 'once' })).status).toBe(404);
    await revoked.ready;
    expect((await (await call(path)).json()).data).toEqual([b]);
    expect((await call(`${path}/${b.id}/reply`, { decision: 'once' })).status).toBe(204);
    second.abort();
    await call(`experimental/session/${id}/wait`, {});
    expect(results).toEqual(['AbortError', 'AbortError', false, { decision: 'once' }]);
    for (const type of ['runtime.request.created', 'runtime.request.resolved']) {
      expect(events.filter(event => event.type === type).map(event => event.properties?.requestID)).toEqual([a.id, b.id]);
    }
    expect((await (await call(path)).json()).data).toEqual([]);
  } finally { await close(); }
});

it('isolates delegation from a plugin-enabled terminal even when its parent is not a private fork', async () => {
  const turns: TurnContext[] = [];
  const { call, calls, close } = await setup({ pluginAdmission: () => 'enabled', turnExecutor: async ctx => {
    turns.push(ctx);
    if (!ctx.session.parentID) await ctx.delegate('opencode', 'inspect', [], async () => {});
    await ctx.emitText('ok');
  } });
  try {
    const { data: { id } } = await (await call('session', { model: { providerID: 'yuri-cli-codex', id: '__default__' } })).json();
    await call(`session/${id}/prompt`, { text: 'delegate' });
    await call(`experimental/session/${id}/wait`, {});
    expect(turns[0]).toMatchObject({ privateOpenCode: true, pluginRevision: 'enabled' });
    expect(turns[1]).toMatchObject({ privateOpenCode: true, pluginRevision: '', session: { parentID: id, privateOpenCode: true } });
    expect(calls).toEqual([]);
  } finally { await close(); }
});

it.each(['approval', 'execution'])('stops a delegated child during %s when its calling tool is cancelled', async phase => {
  const started = latch(), finished = latch();
  const cancellation = new AbortController();
  let continued = false;
  let childID = '';
  const { call, close, events } = await setup({ pluginAdmission: () => 'active', turnExecutor: async ctx => {
    if (!ctx.session.parentID) {
      await ctx.delegate('codex', 'child', [], async id => { childID = id; }, cancellation.signal);
      continued = true;
      return;
    }
    try {
      const waiting = phase === 'approval' ? ctx.ask('permission', { action: 'test' }) :
        new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
      started.open();
      await waiting;
      ctx.signal.throwIfAborted();
      continued = true;
    } finally { finished.open(); }
  } });
  try {
    const { data: { id } } = await (await call('session', { model: { providerID: 'yuri-cli-codex', id: '__default__' } })).json();
    await call(`session/${id}/prompt`, { text: 'parent' });
    await started.ready;
    cancellation.abort();
    await finished.ready;
    await call(`experimental/session/${id}/wait`, {});
    expect(continued).toBe(false);
    expect(events.some(event => event.sessionId === childID && event.type === 'turn.interrupted')).toBe(true);
    expect((await (await call(`session/${childID}/permission`)).json()).data).toEqual([]);
  } finally { await close(); }
});

it.each([false, true])('keeps private compaction and a queued empty grant isolated after enablement (restart %s)', async restartWhileQueued => {
  let revision = '';
  const compacting = latch();
  const release = latch();
  const consumed = latch();
  const turns: TurnContext[] = [];
  const { call, calls, close, restart } = await setup({ pluginAdmission: () => revision, turnExecutor: async ctx => {
    turns.push(ctx);
    if (ctx.prompt.metadata?.compaction) {
      ctx.signal.addEventListener('abort', release.open, { once: true });
      compacting.open();
      await release.ready;
    }
    if (ctx.prompt.id === 'queued') consumed.open();
    await ctx.emitText('done');
  } });
  try {
    const { data: { id } } = await (await call('session', { privateOpenCode: true })).json();
    const path = `session/${id}`;
    await call(`${path}/prompt`, { text: 'history', resume: false });
    expect((await call(`${path}/compact`, { pluginRevision: 'forged' })).status).toBe(204);
    await compacting.ready;
    await call(`${path}/prompt`, { delivery: 'queue', id: 'queued', text: 'before enablement' });
    revision = 'enabled';
    if (restartWhileQueued) await restart();
    else release.open();
    await consumed.ready;
    await call(`experimental/session/${id}/wait`, {});
    await call(`${path}/prompt`, { text: 'after enablement' });
    await call(`experimental/session/${id}/wait`, {});
    expect(turns.map(ctx => ctx.pluginRevision)).toEqual(['', '', 'enabled']);
    expect(turns.every(ctx => ctx.privateOpenCode && ctx.managed && !ctx.resume)).toBe(true);
    expect(calls).toEqual([]);
  } finally { release.open(); await close(); }
});

it('pins admission on queue, ignores forged input, and recovers the original revision on restart', async () => {
  let revision = 'deny';
  const turns: TurnContext[] = [];
  const admissions: boolean[] = [];
  const { call, close, restart } = await setup({
    pluginAdmission: (_, __, isolated) => {
      admissions.push(isolated);
      if (revision === 'deny') throw new Error('hidden');
      return revision;
    },
    turnExecutor: async ctx => {
      turns.push(ctx);
      if (ctx.prompt.id === 'first' && !ctx.signal.aborted) await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  });
  try {
    const { data: { id } } = await (await call('session', { privateOpenCode: true })).json();
    const path = `session/${id}/prompt`;
    expect((await call(path, { text: 'denied', agent: 'other' })).status).toBe(403);
    expect((await (await call(`session/${id}/message`)).json()).data).toEqual([]);
    expect((await (await call(`session/${id}`)).json()).data.agent).toBeUndefined();
    revision = 'one';
    await call(path, { id: 'first', text: 'first' });
    revision = 'two';
    await call(path, { delivery: 'queue', id: 'second', text: 'second', pluginRevision: 'fake', metadata: { pluginRevision: 'fake' },
      skills: [{ id: 'review', content: 'hidden' }, { name: 'build' }], agents: [{ name: 'plan', permissions: ['all'] }] });
    revision = 'deny';
    expect((await call(path, { id: 'second', text: 'retry' })).ok).toBe(true);
    await restart();
    await call(`experimental/session/${id}/wait`, {});
    expect(admissions).toEqual([true, true, true]);
    expect(turns.map(ctx => ctx.pluginRevision)).toEqual(['one', 'two']);
    expect(turns[1]?.prompt.skills).toEqual([{ id: 'review' }, { name: 'build' }]);
    expect(turns[1]?.prompt.agents).toEqual([{ name: 'plan' }]);
  } finally { await close(); }
});

it('keeps a private transcript isolated after disabling its last plugin and restarting', async () => {
  const turns: TurnContext[] = [];
  let grant = 'enabled';
  const { call, restart, close } = await setup({ pluginAdmission: () => grant,
    turnExecutor: async ctx => { turns.push(ctx); ctx.checkpoint('handle'); await ctx.emitText('ok'); } });
  const create = async () => (await (await call('session', { model: { providerID: 'yuri-cli-codex', id: '__default__' } })).json()).data.id;
  const send = async (id: string) => {
    await call(`session/${id}/prompt`, { text: 'continue' });
    await call(`experimental/session/${id}/wait`, {});
  };
  try {
    const id = await create();
    await send(id);
    grant = '';
    await restart();
    await send(id);
    const fork = await (await call(`session/${id}/fork`, {})).json();
    await send(fork.data.id);
    await send(await create());
    expect(turns.map(ctx => [ctx.privateOpenCode, ctx.pluginRevision, ctx.resume])).toEqual([
      [true, 'enabled', undefined], [true, '', undefined], [true, '', undefined], [false, '', undefined],
    ]);
  } finally { await close(); }
});

it('keeps delegate isolated without granting child tools or reusing a checkpoint', async () => {
  const turns: TurnContext[] = [];
  let admissions = 0;
  const { call, close } = await setup({
    pluginAdmission: () => { admissions++; return 'allowed'; },
    turnExecutor: async ctx => {
      turns.push(ctx);
      if (!ctx.session.parentID) await ctx.delegate('opencode', 'child', [], async () => {});
      ctx.checkpoint('private');
      await ctx.emitText('ok');
    },
  });
  try {
    const { data: { id } } = await (await call('session', { privateOpenCode: true })).json();
    await call(`session/${id}`, { metadata: { privateOpenCode: false }, privateOpenCode: false }, 'PATCH');
    for (const text of ['first', 'second']) {
      await call(`session/${id}/prompt`, { text });
      await call(`experimental/session/${id}/wait`, {});
    }
    expect(admissions).toBe(2);
    expect(turns.map(ctx => ctx.pluginRevision)).toEqual(['allowed', '', 'allowed', '']);
    expect(turns.every(ctx => ctx.managed && ctx.privateOpenCode && !ctx.resume)).toBe(true);
  } finally { await close(); }
});

it('migrates old queue rows without accepting plugin or private state from metadata', async () => {
  const turns: TurnContext[] = [];
  const { call, close, db, restart } = await setup({ pluginAdmission: () => 'new', turnExecutor: async ctx => { turns.push(ctx); } });
  try {
    const { data: { id } } = await (await call('session', { model: { providerID: 'yuri-cli-codex', id: '__default__' },
      metadata: { privateOpenCode: true } })).json();
    await call(`session/${id}/prompt`, { id: 'old', resume: false, text: 'test', metadata: { pluginRevision: 'forged' } });
    db.exec('ALTER TABLE builtin_turns DROP COLUMN plugin_revision');
    db.prepare("INSERT INTO builtin_turns VALUES (?, 'old', 'queued')").run(id);
    await restart();
    await call(`experimental/session/${id}/wait`, {});
    expect(turns[0]).toMatchObject({ privateOpenCode: false, managed: true, pluginRevision: '' });
  } finally { await close(); }
});

it('leaves the original upstream when the first delegate prompt is denied', async () => {
  const { call, calls, close, db } = await setup({ pluginAdmission: () => { throw new Error('denied'); } });
  try {
    expect((await call('session/original/prompt', { text: '/delegate codex test' })).status).toBe(403);
    expect(db.prepare('SELECT * FROM builtin_sessions').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM adopted_sessions').all()).toEqual([]);
    await call('session/original/prompt', { text: 'ordinary' });
    expect(calls.at(-1)).toBe('POST /api/session/original/prompt');
  } finally { await close(); }
});
