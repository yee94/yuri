import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import { startGatewayServer, type GatewayServerController } from '../server.ts';
import { engines, engineProvider, type AgentTurn } from './agent-turn.ts';
import { SHARED_SERVICE_INSTANCE_ID } from './supervisor.ts';

const { runCodex } = vi.hoisted(() => ({ runCodex: vi.fn(async (turn: AgentTurn) => {
  turn.onText('worker reply');
  return {};
}) }));
vi.mock('./drivers/codex.ts', () => ({ runCodex }));
vi.mock('../plugins/agent-availability.ts', () => ({ privateEngineAvailable: async (engine: string, model?: string) =>
  engine === 'codex' || (engine === 'opencode' && model === 'openai/native') }));

const codex = { providerID: 'yuri-cli-codex', id: '__default__' };
const original = { providerID: 'openai', id: 'native', variant: 'high' };
const servers = new Set<GatewayServerController>();
const dirs: string[] = [];
afterEach(async () => {
  for (const server of servers) await server.stop();
  servers.clear();
  runCodex.mockClear();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function setup(endpoint = 'http://127.0.0.1:4096', existingDir?: string) {
  const dir = existingDir ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-routing-')));
  if (!existingDir) {
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ sessionTitleRefreshEnabled: false }));
  }
  const calls: string[] = [];
  const sessions = ['ses_a', 'ses_b', 'ses_c'].map((id, i) => ({
    id, agent: 'build', model: original, projectID: 'project', location: { directory: dir }, time: { created: 1, updated: 10 - i },
  }));
  const state = { broken: false, busy: false, duplicate: false, legacy: false, offline: false,
    onPage: async () => {}, sessions };
  const upstream = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const route = url.pathname;
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${route}`);
    if (state.offline) throw new Error('offline');
    if (method === 'POST') return Response.json({ upstream: true });
    if (route === '/api/agent') return Response.json({ data: [{ id: 'build' }], location: { directory: dir } });
    if (route === '/api/session/active') return Response.json({ data: state.legacy ? [] : { [state.busy ? 'ses_a' : 'ses_b']: { type: 'running' } } });
    if (route === '/api/permission/request') return Response.json({ data: [{ sessionID: 'ses_b', id: 'other' }] });
    if (route === '/api/session') {
      const start = Number(url.searchParams.get('cursor') ?? 0);
      const end = start + Number(url.searchParams.get('limit') ?? 50);
      return Response.json({ data: sessions.slice(start, end), cursor: { next: end < sessions.length ? String(end) : null } });
    }
    if (route.endsWith('/message')) {
      await state.onPage();
      if (!url.searchParams.has('cursor')) return Response.json({
        data: [{ id: 'user', type: 'user', text: 'previous', time: { created: 1 } }], cursor: { next: 'next+page' },
      });
      if (state.broken || url.searchParams.get('cursor') !== 'next+page') return new Response(null, { status: 503 });
      return Response.json({ data: [{ id: state.duplicate ? 'user' : 'answer', type: 'assistant', content: [], time: { created: 2 } }] });
    }
    const session = sessions.find(item => route === `/api/session/${item.id}`);
    return session ? Response.json({ data: session }) : new Response(null, { status: 404 });
  }) as typeof fetch;
  const server = await startGatewayServer({
    runtime: 'test', dataDir: dir, opencodeWorkspaceDir: dir, opencodeMode: endpoint ? 'shared-service' : 'builtin',
    listen: false, attachSignals: false, messageQueueDispatchIntervalMs: 0,
    runtimeOptions: {
      sharedService: { endpointUrl: endpoint, bridgeEvents: false, fetch: upstream }, remoteFetch: upstream,
      loadCatalog: () => ({ agents: [{ id: 'codex', mode: 'subagent' }, { id: 'build' }] }),
      turnExecutor: async turn => {
        await turn.ask('permission', { action: 'test' });
        await turn.emitText('allowed');
      },
    },
  });
  servers.add(server);
  const call = (route: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') =>
    server.fetch(new Request(`http://127.0.0.1${route}`, {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
  const read = async (route: string) => (await call(route)).json() as Promise<{ data: Array<{ id: string; mode: string; sessionID: string }>; cursor: { next: string | null } }>;
  return { call, read, server, calls, dir, state };
}

it.each(['', 'http://127.0.0.1:4096'])('preserves OpenCode roles and runs the selected terminal model (%s)', async endpoint => {
  const { read, call } = await setup(endpoint);
  const { data } = await read('/api/agent');
  expect(data).toEqual(endpoint ? [{ id: 'build' }] : [{ id: 'codex', mode: 'subagent' }, { id: 'build' }]);
  const created = await call('/api/session', { agent: 'plan', model: codex });
  const { data: { id } } = await created.json() as { data: { id: string } };
  expect((await call(`/api/session/${id}/prompt`, { text: 'test' })).ok).toBe(true);
  expect((await call(`/api/experimental/session/${id}/wait`, {})).status).toBe(204);
  expect(runCodex).toHaveBeenCalledTimes(1);
  expect(runCodex.mock.calls[0]?.[0].model).toBeUndefined();
  expect(runCodex.mock.calls[0]?.[0].agent).toBeUndefined();
  expect(await (await call(`/api/session/${id}`)).json()).toMatchObject({ data: { agent: 'plan', model: codex } });
});

it.each(['', 'http://127.0.0.1:4096'])('serves the Host terminal catalog through gateway and internal requests (%s)', async endpoint => {
  const { call, server, dir, calls } = await setup(endpoint);
  const route = `/api/engines?directory=${encodeURIComponent(dir)}&engine=opencode`;
  const response = await call(route);
  expect(response.status).toBe(200);
  const catalog = await response.json();
  expect(catalog).toEqual({ data: [{ id: 'opencode', name: 'OpenCode', available: true, models: [] }] });
  const internal = await Effect.runPromise(server.supervisor.handleRuntimeRequest(
    server.supervisor.defaultInstanceId(), new Request('http://runtime.invalid/internal?directory=relative'), route,
  ));
  expect(await internal.json()).toEqual(catalog);
  expect((await call('/api/engines?directory=relative&engine=opencode')).status).toBe(400);
  expect(calls).not.toContain('GET /api/engines');
});

it('forwards both OpenCode fork forms unchanged and only copies history on a terminal switch', async () => {
  const { call, calls, read } = await setup();
  calls.length = 0;
  for (const body of [{}, { before: 'answer' }]) {
    const response = await call('/api/session/ses_a/fork?directory=%2Frepo', body);
    expect(await response.json()).toEqual({ upstream: true });
  }
  await call('/api/session/ses_a/agent', { agent: 'plan' });
  await call('/api/session/ses_a/model', { model: original });
  expect(calls).toEqual(['POST /api/session/ses_a/fork', 'POST /api/session/ses_a/fork',
    'POST /api/session/ses_a/agent', 'POST /api/session/ses_a/model']);
  expect((await call('/api/session/ses_a/model', { model: codex })).status).toBe(204);
  expect((await read('/api/session/ses_a/message?order=asc')).data.map(row => row.id)).toEqual(['user', 'answer']);
  expect((await call('/api/session/ses_a/model', { model: { ...codex, id: 'other' } })).status).toBe(204);
  expect(calls.filter(item => item === 'GET /api/session/ses_a/message')).toHaveLength(2);
});

it('keeps an explicitly isolated session local through admission failure and terminal changes', async () => {
  const { call, calls, read, server } = await setup();
  expect((await call('/api/session', { privateOpenCode: true })).status).toBe(403);
  const client = await server.auth.clients.createClient({ authMethod: 'pairing', pairingId: 'engine-routing', usesRelay: false });
  const authorized = (route: string, body: unknown) => server.fetch(new Request(`http://127.0.0.1${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${client.token}` }, body: JSON.stringify(body),
  }));
  expect((await authorized('/api/session', { privateOpenCode: true, model: { ...original, id: 'not-configured' } })).status).toBe(409);
  const fork = await authorized('/api/session', { privateOpenCode: true, model: original });
  expect(fork.status).toBe(200);
  const { data: { id } } = await fork.json();
  expect(id).not.toBe('ses_a');
  const path = `/api/session/${id}`;
  expect((await call(`${path}/prompt`, { text: 'reject', skills: [{ name: 'unavailable' }] })).status).toBe(403);
  expect((await read(`${path}/message`)).data).toHaveLength(0);
  expect((await call(`${path}/model`, { model: codex })).ok).toBe(true);
  expect((await call(`${path}/prompt`, { text: 'isolated' })).ok).toBe(true);
  await call(`/api/experimental/session/${id}/wait`, {});
  expect(runCodex.mock.calls[0]?.[0].extensions?.tools).toEqual([]);
  expect(calls.some(request => request.startsWith('POST /api/session'))).toBe(false);
  expect(await (await call('/api/session/ses_a/prompt', { text: 'shared' })).json()).toEqual({ upstream: true });
});

it('routes registered terminal providers by exact ID and leaves role and ordinary model requests upstream', async () => {
  const { call, calls } = await setup();
  for (const engine of engines) {
    const model = { providerID: engineProvider(engine), id: 'vendor/native/model' };
    expect(await (await call('/api/session', { model })).json()).toMatchObject({ data: { model } });
  }
  expect(await (await call('/api/session', { agent: 'codex' })).json()).toEqual({ upstream: true });
  expect(await (await call('/api/session/ses_a/agent', { agent: 'claude-code' })).json()).toEqual({ upstream: true });
  expect(await (await call('/api/session/ses_a/prompt', { agent: 'codex', text: 'hi' })).json()).toEqual({ upstream: true });
  for (const providerID of ['codex', 'openai']) {
    expect(await (await call('/api/session/ses_a/model', { model: { providerID, id: 'codex' } })).json()).toEqual({ upstream: true });
  }
  for (const model of [{ ...codex, id: '' }, { ...codex, id: 'bad\nid' }, { ...codex, variant: 'high' }, { ...codex, providerID: 'yuri-cli-other' }]) {
    expect((await call('/api/session/ses_a/model', { model })).status).toBe(400);
  }
  expect(calls).not.toContain('GET /api/session/ses_a/message');
});

it('adopts an existing session by handle model and preserves the complete native ID and original role', async () => {
  const { server, dir, call, calls } = await setup();
  const model = { ...codex, id: 'vendor/native/model' };
  const open = (selection: string) => Effect.runPromise(Effect.scoped(server.supervisor.openSession(SHARED_SERVICE_INSTANCE_ID, {
    directory: dir, sessionId: 'ses_a', model: selection,
  })));
  const handle = await open(`${model.providerID}/${model.id}`);
  expect(handle.sessionId).toBe('ses_a');
  await Effect.runPromise(handle.sendPrompt({ parts: [{ type: 'text', text: 'continue' }] }));
  expect((await call('/api/experimental/session/ses_a/wait', {})).status).toBe(204);
  expect(runCodex.mock.calls[0]?.[0]).toMatchObject({ model: model.id, prompt: expect.stringContaining('previous') });
  expect(runCodex.mock.calls[0]?.[0].agent).toBeUndefined();
  expect(await (await call('/api/session/ses_a')).json()).toMatchObject({ data: { model, agent: 'build' } });
  await open('openai/native');
  expect(await (await call('/api/session/ses_a')).json()).toMatchObject({ data: { model: { providerID: 'openai', id: 'native' }, agent: 'build' } });
  expect(calls).not.toContain('POST /api/session/ses_a/agent');
});

it('preserves normal upstream requests and admits only unused client IDs for external sessions', async () => {
  const { call, calls, read, state } = await setup();
  state.legacy = true;
  expect(await (await call('/api/session/active')).json()).toEqual({ data: [] });
  expect(await (await call('/api/session/ses_a/prompt', { text: '/delegated unchanged' })).json()).toEqual({ upstream: true });
  expect(calls.filter(item => item === 'POST /api/session/ses_a/prompt')).toHaveLength(1);
  expect((await call('/api/session', { model: codex, id: 'ses_a' })).status).toBe(409);
  expect((await call('/api/session', { model: codex, id: 'ses_new' })).status).toBe(200);
  expect(await (await call('/api/session/active')).json()).toEqual({ data: {} });
  expect((await call('/api/session', { agent: 'build', id: 'ses_new' })).status).toBe(409);
  expect(await (await call('/api/session/ses_new')).json()).toMatchObject({ data: { model: codex } });
  expect(await (await call('/api/session/%73es_new')).json()).toMatchObject({ data: { model: codex } });
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await read(`/api/session?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
    ids.push(...page.data.map(row => row.id));
    cursor = page.cursor.next;
  } while (cursor && ids.length < 10);
  expect(ids).toEqual(['ses_new', 'ses_a', 'ses_b', 'ses_c']);
});

it('rejects busy or incomplete imports and persists the entire history with local precedence', async () => {
  const { call, state, read, dir, server } = await setup();
  const model = { providerID: 'yuri-cli-antigravity', id: 'vendor/exact/model' };
  const switchModel = () => call('/api/session/ses_a/model', { model });
  state.busy = true;
  expect((await switchModel()).status).toBe(409);
  state.busy = false;
  state.broken = true;
  expect((await switchModel()).status).toBe(503);
  expect(await (await call('/api/session/ses_a')).json()).toMatchObject({ data: { agent: 'build', model: original } });
  state.broken = false;
  state.duplicate = true;
  expect((await switchModel()).status).toBe(502);
  expect(await (await call('/api/session/ses_a')).json()).toMatchObject({ data: { agent: 'build', model: original } });
  state.duplicate = false;
  expect((await switchModel()).status).toBe(204);
  expect((await read('/api/session')).data.filter(row => row.id === 'ses_a')).toHaveLength(1);
  await server.stop();
  servers.delete(server);
  const reopened = await setup(undefined, dir);
  expect((await reopened.read('/api/session/ses_a/message')).data.map(row => row.id)).toEqual(['user', 'answer']);
  expect(await (await reopened.call('/api/session/ses_a')).json()).toMatchObject({ data: { agent: 'build', model } });
  expect((await reopened.call('/api/session/ses_a/model', { model: original })).status).toBe(204);
  expect(await (await reopened.call('/api/session/ses_a')).json()).toMatchObject({ data: { agent: 'build', model: original } });
  expect((await reopened.call('/api/session/ses_a', undefined, 'DELETE')).status).toBe(204);
  expect((await reopened.call('/api/session/ses_a')).status).toBe(404);
  expect((await reopened.read('/api/session')).data.map(row => row.id)).toEqual(['ses_b', 'ses_c']);
});

it('adopts a delegate prompt from a regular session without posting it upstream', async () => {
  const { call, calls, read } = await setup();
  const response = await call('/api/session/ses_a/prompt', { id: 'delegation', parts: [{ type: 'text', text: '/delegate codex review' }] });
  expect(response.ok).toBe(true);
  expect((await call('/api/experimental/session/ses_a/wait', {})).status).toBe(204);
  expect(runCodex).toHaveBeenCalledTimes(1);
  expect(runCodex.mock.calls[0]?.[0].prompt).toContain('previous');
  expect(calls).not.toContain('POST /api/session/ses_a/prompt');
  const transcript = (await read('/api/session/ses_a/message')).data;
  expect(transcript.slice(0, 3).map(row => row.id)).toEqual(['user', 'answer', 'delegation']);
  expect(JSON.stringify(transcript.at(-1))).toContain('worker reply');
});

it('blocks conflicting writes during adoption and rechecks upstream activity and version after paging', async () => {
  const { state, call, calls } = await setup();
  const adopt = () => call('/api/session/ses_a/model', { model: codex });
  const concurrent: number[] = [];
  state.onPage = async () => {
    expect((await call('/api/session/ses_a/generate', { text: 'suggest follow-up' })).status).toBe(200);
    concurrent.push((await call('/api/session/ses_a/prompt', { text: 'overlap' })).status);
    state.sessions[0]!.time.updated++;
  };
  expect((await adopt()).status).toBe(409);
  expect(concurrent).toEqual([409, 409]);
  expect(calls).not.toContain('POST /api/session/ses_a/prompt');
  state.onPage = async () => { state.busy = true; };
  expect((await adopt()).status).toBe(409);
  state.busy = false;
  state.onPage = async () => {};
  expect((await adopt()).status).toBe(204);
});

it('uses the same driver and bus for handles, permissions, switch-back and abort', async () => {
  const { server, read, call, state } = await setup();
  const handle = await Effect.runPromise(Effect.scoped(server.supervisor.openSession(SHARED_SERVICE_INSTANCE_ID, {
    directory: server.config.dataDir, agent: 'build', model: 'yuri-cli-claude-code/__default__', title: 'Local permissions',
  })));
  const { sessionId } = handle;
  const send = () => Effect.runPromise(handle.sendPrompt({ parts: [{ type: 'text', text: 'hi' }], model: 'openai/native' }));
  await send();
  const permissions = async () => (await read('/api/permission/request')).data;
  await vi.waitFor(async () => expect(await permissions()).toHaveLength(2));
  const scoped = (await read(`/api/session/${sessionId}/permission`)).data;
  expect(scoped).toHaveLength(1);
  expect(scoped[0]?.sessionID).toBe(sessionId);
  const wait = call(`/api/experimental/session/${sessionId}/wait`, {});
  expect(await (await call('/api/session/active')).json()).toEqual({ data: { ses_b: { type: 'running' }, [sessionId]: { type: 'running' } } });
  await Effect.runPromise(handle.respondToRequest((await permissions()).find(row => row.sessionID === sessionId)!.id, { decision: 'once' }));
  expect((await wait).status).toBe(204);
  await vi.waitFor(async () => expect((await Effect.runPromise(server.eventBus.replaySince(0, { limit: 200 })))
    .some(e => e.instanceId === handle.instanceId && e.sessionId === sessionId && e.type === 'turn.completed')).toBe(true));
  await send();
  await vi.waitFor(async () => expect(await permissions()).toHaveLength(2));
  state.offline = true;
  for (const [route, data] of [
    ['/api/session/active', { [sessionId]: { type: 'running' } }],
    ['/api/permission/request', [expect.objectContaining({ sessionID: sessionId })]],
  ] as const) {
    const response = await call(route);
    expect(response.status).toBe(206);
    expect(await response.json()).toEqual({ partial: true, data });
  }
  expect((await call('/api/session')).ok).toBe(false);
  await Effect.runPromise(handle.abort());
  state.offline = false;
  expect(await permissions()).toEqual([{ id: 'other', sessionID: 'ses_b' }]);
});

it('keeps remote instances and external shared endpoints outside the local engine', async () => {
  const { call, server, calls } = await setup();
  await call('/api/session', { model: codex, id: 'ses_local' });
  await Effect.runPromise(server.supervisor.registerInstance({ id: 'peer', driverKind: 'opencode-remote', scope: { kind: 'remote', endpointUrl: 'https://peer.invalid' } }));
  expect((await call('/api/instances/peer/ext/api/session/ses_local')).status).toBe(404);
  expect((await call('/api/instances/peer/ext/api/engines')).status).toBe(404);
  expect(calls).not.toContain('GET /api/engines');
  const other = await setup('https://remote.invalid');
  expect((await other.call('/api/engines')).status).toBe(404);
  expect(other.calls).not.toContain('GET /api/engines');
  expect((await other.read('/api/agent')).data).toEqual([{ id: 'build' }]);
  expect(await (await other.call('/api/session', { model: codex })).json()).toEqual({ upstream: true });
  expect(await (await other.call('/api/session/ses_a/model', { model: codex })).json()).toEqual({ upstream: true });
  expect(await (await other.call('/api/session/ses_a/prompt', { text: '/delegate codex review' })).json()).toEqual({ upstream: true });
});
