import { OpenCode } from '@opencode/client';
import { describe, expect, it } from 'vitest';
import { observeSessionForWait } from './session-observation.ts';

const prompt = { type: 'user', id: 'msg_prompt' };
const reply = { type: 'assistant', id: 'msg_reply', time: { completed: 12 }, content: [{ type: 'text', text: 'done' }] };
const routes: Record<string, unknown> = {
  '/api/session/active': { data: {} },
  '/api/session/ses_1/permission': { data: [] },
  '/api/session/ses_1/form': { data: [] },
  '/api/session/ses_1/message': { data: [reply, prompt], cursor: {} },
};

function observe(overrides: Record<string, unknown>, since = prompt.id) {
  const responses = { ...routes, ...overrides };
  const api = OpenCode.make({ baseUrl: 'http://opencode.internal', fetch: async (input, init) => {
    const url = new URL(new Request(input, init).url);
    const cursor = url.searchParams.get('cursor');
    if (url.pathname.endsWith('/message')) expect(url.searchParams.get('order')).toBe(cursor ? null : 'desc');
    const result = responses[cursor ?? url.pathname] ?? responses[url.pathname];
    return result instanceof Response ? result : Response.json(result);
  } });
  return observeSessionForWait(api, (entry) => entry.id === reply.id ? 'done' : 'old', 'ses_1', since);
}

describe('OpenCode session wait observation', () => {
  const busy = { '/api/session/active': { data: { ses_1: { type: 'running' } } } };

  it('uses the SDK active map before considering historical output', async () => {
    expect(await observe(busy)).toEqual({ status: 'running', settled: false });
  });

  it.each([
    ['permission', { action: 'edit', resources: [] }, 'permission', 'edit'],
    ['form', { title: 'Choose', metadata: { kind: 'question' }, fields: [] }, 'question', 'Choose'],
    ['form', { fields: [{ id: 'f1', label: 'Confirm' }] }, 'question', 'Question pending'],
  ] as const)('surfaces a pending %s even while running', async (path, payload, kind, summary) => {
    expect(await observe({ ...busy, [`/api/session/ses_1/${path}`]: { data: [
      { sessionID: 'ses_other', id: 'other' }, { sessionID: 'ses_1', id: 'pending', ...payload },
    ] } })).toEqual({ status: 'waiting_input', settled: false, pendingRequest: { kind, id: 'pending', summary } });
  });

  it.each(Object.keys(routes))('propagates upstream failures and invalid payloads from %s', async (path) => {
    await expect(observe({ [path]: new Response(null, { status: 503 }) })).rejects.toThrow();
    await expect(observe({ [path]: { error: 'invalid' } })).rejects.toThrow();
  });

  it('never infers the missing prompt from a continuation cursor', async () => {
    expect(await observe({ '/api/session/ses_1/message': { data: [reply], cursor: { next: 'older' } }, older: { data: [prompt] } }))
      .toMatchObject({ status: 'completed', lastReply: 'done' });
    expect(await observe({}, 'unseen')).toEqual({ status: 'idle', settled: false });
    expect(await observe({ '/api/session/ses_1/message': { data: [reply], cursor: { next: 'older' } } }))
      .toEqual({ status: 'idle', settled: false });
  });

  it('does not report unrelated forms or leak replies across turns', async () => {
    const data = [{ type: 'idle', outcome: 'succeeded' }, { type: 'user', id: 'next' }, reply, prompt];
    const result = await observe({
      '/api/session/ses_1/form': { data: [{ sessionID: 'ses_1', id: 'other', metadata: { kind: 'other' } }] },
      '/api/session/ses_1/message': { data },
    });
    expect(result.status).toBe('completed');
    expect(result.lastReply).toBeUndefined();
  });

  it('ignores previous completed steps behind unfinished output', async () => {
    expect(await observe({ '/api/session/ses_1/message': { data: [{ id: 'new', type: 'assistant' }, reply, prompt] } }))
      .toEqual({ status: 'idle', settled: false });
  });

  it('reads the reply after a matched prompt and honors terminal failure', async () => {
    expect(await observe({})).toMatchObject({ status: 'completed', settled: true, messageID: reply.id, lastReply: 'done' });
    const failed = { type: 'idle', id: 'end', outcome: 'failed' };
    expect(await observe({ '/api/session/ses_1/message': { data: [failed, reply, prompt] } }))
      .toMatchObject({ status: 'failed', settled: true });
  });
});
