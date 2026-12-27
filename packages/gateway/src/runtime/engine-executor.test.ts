import { Effect } from 'effect';
import { afterEach, expect, it } from 'vitest';
import { openSqliteDb } from '../core/sqlite.ts';
import { createBuiltinEngine, type BuiltinMessage } from './drivers/builtin-engine.ts';
import { engines, ResumeUnavailable, type AgentTurn, type RunTurn } from './agent-turn.ts';
import { makeEngineExecutor } from './engine-executor.ts';

function selection(id: string) {
  return { providerID: id === 'opencode' ? 'open-provider' : `yuri-cli-${id}`, id: `${id}/selected-model` };
}

const cleanup: Array<() => Promise<void>> = [];
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

async function fixture(execute: (agent: string, turn: AgentTurn) => ReturnType<RunTurn>) {
  const db = await openSqliteDb(':memory:');
  const runner = (agent: string): RunTurn => input => execute(agent, input);
  const turnExecutor = makeEngineExecutor(undefined, Object.fromEntries([...engines, 'opencode'].map(id => [id, runner(id)])));
  const create = () => createBuiltinEngine({ db, instanceId: 'self', version: 'test', directory: '/workspace', turnExecutor,
    bus: { publish: () => Effect.succeed({}) } as never });
  let engine = create();
  cleanup.push(async () => { await engine.close(); db.close(); });
  const call = (path: string, body?: unknown) => engine.fetch(new Request(`http://host/api/${path}`,
    body ? { method: 'POST', body: JSON.stringify(body) } : {}));
  const messages = async (id: string): Promise<BuiltinMessage[]> => (await (await call(`session/${id}/message`)).json()).data;
  const submit = async (id: string, body: unknown) => {
    expect((await call(`session/${id}/prompt`, body)).ok).toBe(true);
    await call(`experimental/session/${id}/wait`, {});
    return (await messages(id)).at(-1)!;
  };
  return { call, messages, submit, restart: async () => { await engine.close(); engine = create(); } };
}

it('switches engines using model refs alone, preserves roles, images and history and isolates resume across forks', async () => {
  const runs: AgentTurn[] = [];
  const { call, submit, restart } = await fixture(async (agent, turn) => {
    runs.push(turn);
    turn.onText(`from ${agent}`);
    return { resume: `handle-${agent}` };
  });
  const agents = [...engines, 'opencode'];
  for (const source of agents) for (const target of agents) {
    if (source === target) continue;
    const id = `${source}-${target}`;
    await call('session', { id, agent: 'plan', model: selection('codex') });
    await call(`session/${id}/model`, { model: selection(source) });
    await submit(id, { text: 'paint', files: [{ url: 'data:image/png;base64,YQ==' }] });
    await restart();
    await submit(id, { text: 'continue' });
    expect(runs.at(-1)?.resume).toBe(`handle-${source}`);
    await call(`session/${id}/model`, { model: selection(target) });
    const reply = await submit(id, { text: 'revise' });
    expect(reply.agent).toBe('plan');
    expect(reply.model).toEqual(selection(target));
    expect(runs.at(-1)?.agent).toBe(target === 'opencode' ? 'plan' : undefined);
    expect(runs.at(-1)?.model).toBe((target === 'opencode' ? 'open-provider/' : '') + selection(target).id);
    expect(reply.content?.at(-1)?.text).toBe(`from ${target}`);
    expect(runs.at(-1)?.prompt).toContain(`from ${source}`);
    expect(runs.at(-1)?.images).toEqual([{ mime: 'image/png', data: 'YQ==' }]);
    expect(runs.at(-1)?.resume).toBeUndefined();
    const fork = await (await call(`session/${id}/fork`, {})).json();
    await submit(fork.data.id, { text: 'forked' });
    expect(runs.at(-1)?.resume).toBeUndefined();
  }
});

it('only starts explicitly delegated children, preserves partial results and deduplicates retries', async () => {
  const gate = latch();
  let starts = 0;
  const { submit, call } = await fixture(async (agent, turn) => {
    if (++starts === 3) gate.resolve();
    await gate.promise;
    if (agent === 'antigravity') throw new Error('offline');
    if (agent === 'claude-code') turn.onImage?.('image/png', 'Yw==');
    turn.onTool('x', 'read', 'running', '');
    turn.onTool('x', 'read', 'completed', 'file');
    turn.onText(agent);
    return {};
  });
  await call('session', { id: 'root', agent: 'build' });
  const input = { id: 'one', text: '/delegate claude-code,codex,antigravity review' };
  const reply = await submit('root', input);
  expect(reply.error).toBeUndefined();
  expect(reply.content?.at(-1)?.text).toContain('offline');
  expect(reply.files).toEqual([{ type: 'file', mime: 'image/png', data: 'Yw==' }]);
  expect(reply.content?.filter(part => part.type === 'tool').map(part => part.state.status)).toEqual(['completed', 'completed', 'error']);
  expect((await (await call('session?parentID=root')).json()).data).toHaveLength(3);
  await submit('root', input);
  expect(starts).toBe(3);
});

it('does not treat role names as launchers and delegates to exactly the requested terminal', async () => {
  const calls: string[] = [];
  const { call, submit } = await fixture(async (id, turn) => {
    calls.push(id);
    turn.onText('done');
    return {};
  });
  await call('session', { id: 'roles', agent: 'codex', model: selection('pi') });
  await submit('roles', { text: 'ordinary turn' });
  expect(calls).toEqual(['pi']);
  for (const engine of [...engines, 'opencode']) {
    await submit('roles', { text: `/delegate ${engine} verify` });
    expect(calls.at(-1)).toBe(engine);
  }
  expect(calls).toHaveLength(engines.length + 2);
  const session = (await (await call('session/roles')).json()).data;
  expect(session).toMatchObject({ agent: 'codex', model: selection('pi') });
});

it('replays context only on a pre-dispatch resume failure and never repeats a submitted turn', async () => {
  const runs: AgentTurn[] = [];
  const { call, submit } = await fixture(async (_, turn) => {
    runs.push(turn);
    if (runs.length === 2) throw new ResumeUnavailable();
    if (runs.length === 4) throw new Error('Transport lost after submission');
    turn.onText('original result');
    return { resume: 'thread' };
  });
  await call('session', { id: 'r', model: selection('codex') });
  expect((await call('session/r/model', { model: selection('unknown') })).status).toBe(400);
  await submit('r', { text: 'original' });
  await submit('r', { text: 'follow up' });
  expect(runs[1]?.resume).toBe('thread');
  expect(runs[2]?.resume).toBeUndefined();
  expect(runs[2]?.prompt).toContain('original result');
  const failed = await submit('r', { text: 'last' });
  expect(failed.error?.message).toContain('Transport lost');
  expect(runs).toHaveLength(4);
});

it('waits for process cleanup during restart, never repeats the interrupted action and recovers queued work', async () => {
  const entered = latch();
  const stopping = latch();
  const release = latch();
  const runs: string[] = [];
  const { call, restart, messages } = await fixture(async (_, turn) => {
    runs.push(turn.prompt);
    if (runs.length === 1) {
      turn.signal.addEventListener('abort', stopping.resolve, { once: true });
      entered.resolve();
      await release.promise;
    }
    turn.onText('done');
    return {};
  });
  await call('session', { id: 'q', model: selection('codex') });
  await call('session/q/prompt', { id: 'first', text: 'first' });
  await entered.promise;
  await call('session/q/prompt', { id: 'second', text: 'second', delivery: 'queue' });
  const restarting = restart();
  await stopping.promise;
  expect(runs).toEqual(['first']);
  release.resolve();
  await restarting;
  await call('experimental/session/q/wait', {});
  expect((await messages('q')).at(-1)?.content?.[0]?.text).toBe('done');
  expect((await (await call('session/q/prompt', { id: 'first', text: 'first' })).json()).data.state).toBe('interrupted');
  expect(runs).toHaveLength(2);
  expect(runs[1]).toContain('second');
});

it('hands over generated bytes, keeps permission scoped to the child and rejects an unrelated reply', async () => {
  const ready = latch();
  let allowed = false;
  let received: AgentTurn['images'] = [];
  const { call, submit } = await fixture(async (agent, turn) => {
    if (agent === 'codex') turn.onImage?.('image/png', 'Yg==');
    else {
      received = turn.images;
      const answer = turn.approve('request', 'write file');
      ready.resolve();
      allowed = await answer;
    }
    turn.onText('ok');
    return {};
  });
  await call('session', { id: 'art', model: selection('codex') });
  await submit('art', { text: 'paint' });
  const pending = submit('art', { text: '/delegate claude-code revise' });
  await ready.promise;
  const [approval] = (await (await call('permission/request')).json()).data;
  expect(approval.sessionID).not.toBe('art');
  expect((await call(`session/art/permission/${approval.id}/reply`, { decision: 'once' })).status).toBe(404);
  expect((await call(`session/${approval.sessionID}/permission/${approval.id}/reply`, { decision: 'once' })).ok).toBe(true);
  await pending;
  expect(allowed).toBe(true);
  expect(received).toEqual([{ mime: 'image/png', data: 'Yg==' }]);
});

it('blocks switching during execution, cancels children, rejects malformed delegation and supports single-worker follow-up', async () => {
  const ready = latch();
  const signals: AbortSignal[] = [];
  const { submit, call } = await fixture(async (agent, turn) => {
    signals.push(turn.signal);
    if (signals.length === 2) ready.resolve();
    if (signals.length <= 2) await new Promise(resolve => turn.signal.addEventListener('abort', resolve, { once: true }));
    turn.onText(agent);
    return {};
  });
  await call('session', { id: 'p', agent: 'build' });
  await call('session/p/prompt', { text: '/delegate codex,antigravity review' });
  await ready.promise;
  expect((await call('session/p/model', { model: selection('codex') })).status).toBe(409);
  await call('session/p/interrupt', {});
  expect(signals.every(signal => signal.aborted)).toBe(true);
  expect((await submit('p', { text: '/delegate unknown no' })).error).toBeDefined();
  expect((await submit('p', { text: '/delegate codex verify' })).content?.at(-1)?.text).toContain('codex');
  expect(signals).toHaveLength(3);
});
