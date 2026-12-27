import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import { startGatewayServer } from '../../server.ts';
import type { AgentTurn } from '../agent-turn.ts';
import type { BuiltinMessage, BuiltinSessionInfo } from './builtin-engine.ts';

vi.mock('./codex.ts', () => ({ runCodex: async (turn: AgentTurn) => {
  turn.onText('Codex reply');
  return {};
} }));

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const model = { providerID: 'private', id: 'native/model', variant: 'high' };
const image = { uri: 'data:image/png;base64,YQ==' };

async function fixture(custom = false, selected: { providerID: string; id: string; variant?: string } = model, fromService = false) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'service-turn-')));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
    sessionTitleRefreshEnabled: false, permissionAutoAccept: { sessions: { ses_parent: false } },
  }));
  const workers = new Map<string, BuiltinSessionInfo>();
  const prompts: Array<{ worker: string; text: string; files: unknown[] }> = [];
  const writes: string[] = [];
  const history: BuiltinMessage[] = [];
  let original: BuiltinSessionInfo | undefined;
  const state = { approval: false, form: false, fail: false, reply: {}, interrupt: 0 };
  let finish = () => {};
  const upstream = async (request: Request) => {
    const route = new URL(request.url).pathname;
    const body = request.body ? JSON.parse(await request.text()) : {};
    if (request.method !== 'GET') writes.push(route);
    if (route === '/api/session') {
      if (request.method === 'GET') return Response.json({ data: [...workers.values(), ...(original ? [original] : [])] });
      if (body.id === 'ses_original') {
        original = { ...body, projectID: 'original', time: { created: 1, updated: 1 } };
        return Response.json({ data: original });
      }
      const worker = { ...body, model: { variant: 'default', ...body.model }, id: `ses_worker_${workers.size}`, time: { created: 1, updated: 1 } };
      workers.set(worker.id, worker);
      return Response.json({ data: worker });
    }
    if (route === '/api/session/active') return Response.json({ data: { ses_worker_0: { type: 'running' } } });
    if (route === '/api/permission/request') return Response.json({ data: [{ sessionID: 'ses_worker_0', id: 'per_1' }] });
    if (route.endsWith('/wait')) {
      if (state.approval || state.form) await new Promise<void>(resolve => {
        finish = resolve;
        request.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return new Response(null, { status: 204 });
    }
    const id = route.split('/')[3]!;
    if (original && id === original.id) {
      if (route.endsWith('/message')) return Response.json({ data: [
        { id: 'msg_initial', type: 'user', text: 'original question', time: { created: 1 } },
        { id: 'msg_answer', type: 'assistant', content: [{ type: 'text', text: 'original reply' }], time: { created: 2 } },
      ] });
      return Response.json({ data: original });
    }
    if (!workers.has(id)) return new Response(null, { status: 404 });
    if (route === `/api/session/${id}`) return Response.json({ data: workers.get(id) });
    if (route.endsWith('/interrupt')) {
      state.interrupt++;
      finish();
      return Response.json({ interrupted: true });
    }
    if (route.endsWith('/prompt')) {
      prompts.push({ ...body, worker: id });
      const messageID = `msg_input_${prompts.length}`;
      history.push({ id: messageID, type: 'user', time: { created: 1 }, text: body.text });
      const publish = (type: string, properties: Record<string, unknown>) => Effect.runPromise(server.eventBus.publish({
        type, instanceId: server.supervisor.defaultInstanceId(), sessionId: id, properties: { sessionID: id, ...properties },
      }));
      await publish('session.text.delta', { delta: 'partial' });
      await Effect.runPromise(server.eventBus.publish({ type: 'session.text.delta', sessionId: id,
        instanceId: 'other', properties: { delta: 'foreign' } }));
      if (state.approval) {
        await publish('permission.asked', { id: 'per_1', action: 'test', resources: [] });
        await publish('permission.asked', { id: 'per_1', action: 'test', resources: [] });
      }
      const content: BuiltinMessage['content'] = [{ type: 'text', text: `partial reply ${prompts.length}` }];
      if (state.form) {
        await publish('session.tool.input.started', { id: 'tool1', name: 'test' });
        await publish('session.tool.called', { id: 'tool1', input: { key: 'value' } });
        await publish('form.created', { form: { sessionID: id, id: 'frm_1', title: 'Select' } });
        content.push({ type: 'tool', id: 'tool1', name: 'test', state: { status: 'completed', input: { key: 'value' } } });
      }
      history.push({ id: `msg_reply_${prompts.length}`, type: 'assistant', time: { created: 2 },
        content, ...(fromService ? {files: [image]} : {}) });
      if (state.fail) return new Response(null, { status: 503 });
      return Response.json({ data: { id: messageID } });
    }
    if (route.endsWith('/permission/per_1/reply') || route.endsWith('/form/frm_1/reply')) {
      state.reply = body;
      finish();
      return new Response(null, { status: 204 });
    }
    if (route.endsWith('/message')) return Response.json({ data: history.slice().reverse() });
    return new Response(null, { status: 404 });
  };
  const server = await startGatewayServer({ runtime: 'test', dataDir: dir, opencodeWorkspaceDir: dir,
    opencodeMode: custom ? 'builtin' : 'shared-service', listen: false, attachSignals: false,
    runtimeOptions: custom ? { bootstrap: () => Effect.succeed({ fetch: upstream }) } : {
      sharedService: { endpointUrl: 'http://127.0.0.1:4096', bridgeEvents: false,
        fetch: ((input, init) => upstream(new Request(input, init))) as typeof fetch },
    },
  });
  cleanups.push(async () => { await server.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = async (route: string, body?: unknown) => {
    const res = await server.fetch(new Request(`http://127.0.0.1/api/${route}`, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
    if (!res.ok) throw new Error(`${route}: ${res.status}`);
    return res.status === 204 ? null : res.json();
  };
  const terminal = { providerID: 'yuri-cli-codex', id: '__default__' };
  const { data: session } = await call('session', { id: fromService ? 'ses_original' : 'ses_parent', agent: 'plan',
    location: { directory: dir }, model: fromService ? selected : terminal });
  const base = `session/${session.id}`;
  const send = (id: string) => call(`${base}/prompt`, { id, text: id });
  const wait = () => call(`experimental/${base}/wait`, {});
  if (fromService) {
    await call(`${base}/model`, { model: terminal });
    await send('codex-turn');
    await wait();
  } else {
    await call(`${base}/prompt`, { text: 'transfer this', files: [image], resume: false });
  }
  await call(`${base}/model`, { model: selected });
  return { state, prompts, workers, writes, call, base, session, send, wait };
}

it('returns an adopted OpenCode session to its original provider without writing to the original session', async () => {
  const { send, wait, workers, prompts, writes, base, call } = await fixture(false, model, true);
  await send('return');
  await wait();
  await send('continue');
  await wait();
  expect(workers.size).toBe(1);
  expect(prompts[0]?.text).toContain('original reply');
  expect(prompts[0]?.text).toContain('Codex reply');
  expect(prompts[1]?.text).toBe('continue');
  expect(writes.some(route => route.includes('ses_original'))).toBe(false);
  expect((await call(`${base}/message`)).data.at(-1).files).toEqual([{ type: 'file', mime: 'image/png', data: 'YQ==' }]);
  expect((await call(base)).data).toMatchObject({ id: 'ses_original', agent: 'plan', model, outcome: 'succeeded' });
});

it.each([false, true])('runs and resumes only the hidden service worker (custom = %s)', async custom => {
  const { send, wait, workers, prompts, writes, base, session, call } = await fixture(custom);
  await send('first');
  await wait();
  await send('first');
  await send('second');
  await wait();
  expect(workers.size).toBe(1);
  expect(workers.get('ses_worker_0')).toMatchObject({ agent: 'plan', model, location: session.location,
    metadata: { yuri: { worker: { parentSessionID: session.id } } } });
  expect(prompts).toEqual([
    expect.objectContaining({ worker: 'ses_worker_0', text: expect.stringContaining('transfer this'), files: [image] }),
    expect.objectContaining({ worker: 'ses_worker_0', text: 'second', files: [] }),
  ]);
  expect(writes.filter(route => route.includes(`/${session.id}/`))).toEqual([]);
  const messages: BuiltinMessage[] = (await call(`${base}/message`)).data;
  expect(messages.filter(row => row.type === 'assistant').map(row => row.content)).toEqual([
    [{ type: 'text', text: 'partial reply 1' }], [{ type: 'text', text: 'partial reply 2' }],
  ]);
  expect((await call('session')).data.map((row: BuiltinSessionInfo) => row.id)).toEqual([session.id]);
});

it('accepts the service default variant when none was requested', async () => {
  const { send, wait, prompts } = await fixture(false, { providerID: model.providerID, id: model.id });
  await send('first');
  await wait();
  await send('second');
  await wait();
  expect(prompts.map(row => row.worker)).toEqual(['ses_worker_0', 'ses_worker_0']);
});

it('relays approvals once, hides the active worker and interrupts only that worker', async () => {
  const { state, send, wait, base, call, session, writes } = await fixture();
  state.approval = true;
  await send('first');
  await vi.waitFor(async () => expect((await call(`${base}/permission`)).data).toHaveLength(1));
  const permissions = (await call('permission/request')).data;
  expect(permissions).toHaveLength(1);
  expect(permissions[0].sessionID).toBe(session.id);
  expect((await call('session/active')).data).toEqual({ [session.id]: { type: 'running' } });
  await call(`${base}/permission/${permissions[0].id}/reply`, { decision: 'once' });
  await wait();
  expect(state.reply).toEqual({ decision: 'once' });
  await send('second');
  await vi.waitFor(async () => expect((await call(`${base}/permission`)).data).toHaveLength(1));
  await call(`${base}/abort`, {});
  expect(state.interrupt).toBe(1);
  expect(writes.filter(route => route.endsWith('/interrupt'))).toEqual(['/api/session/ses_worker_0/interrupt']);
});

it('never retries an ambiguous admission or reuses a worker with changed ownership', async () => {
  const { workers, state, prompts, send, wait, call, base } = await fixture();
  await send('first');
  await wait();
  workers.get('ses_worker_0')!.metadata = {};
  state.fail = true;
  await send('second');
  await wait();
  expect(prompts.map(row => row.worker)).toEqual(['ses_worker_0', 'ses_worker_1']);
  expect(prompts[1]?.text).toContain('transfer this');
  expect((await call(base)).data.outcome).toBe('failed');
});

it('streams tools on the visible session and forwards the matching form reply', async () => {
  const { state, send, wait, call, base } = await fixture();
  state.form = true;
  await send('form');
  await vi.waitFor(async () => {
    const last = (await call(`${base}/message`)).data.at(-1);
    expect(last.content).toContainEqual(expect.objectContaining({ id: 'tool1', state: { status: 'running', input: { key: 'value' } } }));
  });
  const [pending] = (await call(`${base}/form`)).data;
  await call(`${base}/form/${pending.id}/reply`, { answer: { value: 'test' } });
  await wait();
  expect(state.reply).toEqual({ answer: { value: 'test' } });
  const last: BuiltinMessage = (await call(`${base}/message`)).data.at(-1);
  expect(last.content?.filter(item => item.type === 'tool').map(item => item.state.status)).toEqual(['completed']);
});
