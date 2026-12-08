import { beforeEach, describe, expect, it, vi } from 'vitest';
import { messageFrom, type Message, type Row } from './model';

const host = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock('nsh', () => ({ host: { available: () => true, call: host.call } }));
import { createTranscriptActions, nativeEditFiles, nativeRevertFrom, type NativeRevert } from './transcript-actions-core';

const target = { kind: 'session' as const, id: 's/one', title: 'Neutral session', directory: '/workspace/space one' };
const root = '/api/session/s%2Fone/';
const raw = { id: 'message/one', type: 'user', content: [{ type: 'text', text: 'Authoritative input' }, { type: 'file', source: { type: 'uri', uri: 'file:///host/upload.txt' }, filename: 'upload.txt', mime: 'text/plain' }] };
let selected: Message | undefined, current: boolean, busy: boolean;
let handle: (path: string, method: string, body: unknown) => unknown;
const requests = () => host.call.mock.calls.map(([, input]) => input as { path: string; method: string; body?: Row });
function setup(extra: Partial<Parameters<typeof createTranscriptActions>[0]> = {}) {
  const onEditDraft = vi.fn(), onRevert = vi.fn(), onChanged = vi.fn(), onOpenChat = vi.fn();
  const send = async (path: string, method = 'GET', body?: unknown) => (await host.call('runtime.request', { path, method, ...(body === undefined ? {} : { body }) })).body;
  const actions = createTranscriptActions({ target, send, scope: { key: 'fixture-host-generation', current: () => current, busy: () => busy, message: () => selected }, onEditDraft, onRevert, onChanged, onOpenChat, ...extra });
  return { actions, onEditDraft, onRevert, onChanged, onOpenChat };
}
beforeEach(() => {
  selected = messageFrom({ ...raw, content: [{ type: 'text', text: 'Stale visible input' }] })!;
  current = true; busy = false;
  handle = (path, method, body) => {
    if (path === '/api/session/active') return { data: {} };
    if (path.startsWith(`${root}message/message%2Fone?`)) return { data: raw };
    if (path.startsWith(`${root}revert/stage?`)) return { data: { messageID: (body as Row).messageID, files: [] } };
    if (method === 'DELETE') return null;
    throw new Error('Unexpected fixture request: ' + path);
  };
  host.call.mockReset().mockImplementation(async (name, input) => {
    expect(name).toBe('runtime.request');
    return { status: 200, body: await handle(input.path, input.method, input.body) };
  });
});

describe('production transcript actions with fixture-only Host requests', () => {
  it('stages an edit locally using authoritative text/files without mutating server revert state', async () => {
    const { actions, onEditDraft, onRevert, onChanged } = setup();
    await actions.edit();
    expect(onEditDraft).toHaveBeenCalledWith({ target, messageID: raw.id, text: 'Authoritative input', files: [{ uri: 'file:///host/upload.txt', name: 'upload.txt', mime: 'text/plain' }] });
    expect(onRevert).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
    expect(requests().some(input => input.method !== 'GET')).toBe(false);
  });
  it('refuses editing before any request when a durable/queue recovery blocks transfer', async () => {
    const { actions, onEditDraft } = setup({ canEditDraft: () => false });
    await expect(actions.edit()).rejects.toThrow('草稿');
    expect(requests()).toEqual([]); expect(onEditDraft).not.toHaveBeenCalled();
  });
  it.each([
    [{ type: 'file', uri: 'local-attachment:00000000-0000-0000-0000-000000000001' }],
    [{ type: 'file', uri: 'data:text/plain,hidden' }],
    [{ type: 'subtask', agent: 'build' }],
  ])('rejects an unsafe or unsupported historical attachment before staging: %j', async part => {
    const original = handle;
    handle = (path, method, body) => path.includes('/message/message') ? { ...raw, content: [...raw.content, part] } : original(path, method, body);
    const { actions, onEditDraft } = setup();
    await expect(actions.edit()).rejects.toThrow();
    expect(requests().some(input => input.method !== 'GET')).toBe(false);
    expect(onEditDraft).not.toHaveBeenCalled();
  });
  it('does not change draft/history on server rejection during revert; releases the mutation lock for retry', async () => {
    const { actions, onRevert } = setup();
    const original = handle;
    handle = (path, method, body) => { if (path.includes('/revert/stage?')) throw new Error('Neutral fixture busy'); return original(path, method, body); };
    await expect(actions.revert()).rejects.toThrow('fixture busy');
    expect(onRevert).not.toHaveBeenCalled(); expect(actions.pending()).toBe(false);
    handle = original; await actions.revert(); expect(onRevert).toHaveBeenCalledOnce();
  });
  it('reconciles an unknown stage result instead of claiming rollback or losing recovery authority', async () => {
    const original = handle;
    handle = (path, method, body) => path.includes('/revert/stage?') ? { messageID: raw.id, files: [{}] } : original(path, method, body);
    const onUncertain = vi.fn();
    const { actions, onChanged, onRevert } = setup({ onUncertain });
    await expect(actions.revert()).rejects.toThrow('file diff');
    expect(onChanged).toHaveBeenCalledOnce();
    expect(onUncertain).toHaveBeenCalledOnce();
    expect(onRevert).not.toHaveBeenCalled();
  });
  it('serializes history mutations across separately mounted action rows', async () => {
    let release!: (value: unknown) => void;
    const stage = new Promise(resolve => { release = resolve; });
    const original = handle;
    handle = (path, method, body) => path.includes('/revert/stage?') ? stage : original(path, method, body);
    const first = setup(), second = setup();
    const operation = first.actions.revert();
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(second.actions.pending()).toBe(true);
    await expect(second.actions.redo()).rejects.toThrow('pending');
    release({ messageID: raw.id }); await operation;
    expect(second.actions.pending()).toBe(false);
  });
  it('refuses a changed selected message before any mutation', async () => {
    const original = handle;
    handle = (path, method, body) => {
      const result = original(path, method, body);
      if (path.includes('/message/message')) selected = { ...selected!, id: 'changed-row' };
      return result;
    };
    await expect(setup().actions.edit()).rejects.toThrow('unavailable');
    expect(requests().some(input => input.method === 'POST')).toBe(false);
  });
  it('does not touch server history when local draft restoration fails during edit', async () => {
    const onEditDraft = vi.fn(async () => { throw new Error('Storage unavailable'); });
    const { actions, onRevert } = setup({ onEditDraft });
    await expect(actions.edit()).rejects.toThrow('Storage unavailable');
    expect(onRevert).not.toHaveBeenCalled();
    expect(requests().some(input => input.method !== 'GET')).toBe(false);
  });
  it('restores reverted message text and attachments to the composer on direct revert', async () => {
    const onRevertDraft = vi.fn();
    const { actions, onRevert, onChanged } = setup({ onRevertDraft });
    await actions.revert(true);
    expect(onRevert).toHaveBeenCalledWith({ messageID: raw.id, files: [] });
    expect(onRevertDraft).toHaveBeenCalledWith({ target, messageID: raw.id, text: 'Authoritative input', files: [{ uri: 'file:///host/upload.txt', name: 'upload.txt', mime: 'text/plain' }] });
    expect(onChanged).toHaveBeenCalledOnce();
  });
  it.each([true, false])('blocks local or authoritative live execution (local=%s)', async local => {
    busy = local;
    const original = handle;
    handle = (path, method, body) => path === '/api/session/active' ? { data: { [target.id]: { type: 'running' } } } : original(path, method, body);
    const { actions } = setup();
    await expect(actions.revert()).rejects.toThrow('running');
    await expect(actions.redo()).rejects.toThrow('running');
    expect(requests().some(input => input.method !== 'GET')).toBe(false);
  });
  it('never interprets malformed authority as an idle session', async () => {
    handle = () => ({ data: [] });
    await expect(setup().actions.revert()).rejects.toThrow('Invalid active membership');
  });
  it('fences Host/page changes after a successful request before touching local state', async () => {
    const original = handle;
    handle = (path, method, body) => { const value = original(path, method, body); if (path.includes('/message/message')) current = false; return value; };
    const { actions, onEditDraft, onRevert } = setup();
    await expect(actions.edit()).rejects.toThrow('source changed');
    expect(onEditDraft).not.toHaveBeenCalled(); expect(onRevert).not.toHaveBeenCalled();
  });
  it('rechecks running authority immediately before revert stage', async () => {
    let reads = 0; const original = handle;
    handle = (path, method, body) => path === '/api/session/active' && ++reads === 2 ? { [target.id]: { type: 'running' } } : original(path, method, body);
    await expect(setup().actions.revert()).rejects.toThrow('running');
    expect(requests().some(input => input.method === 'POST')).toBe(false);
  });
  it('redo is session-scoped and remains usable without the reverted message row', async () => {
    const { actions, onRevert, onChanged } = setup();
    await actions.revert(false); selected = undefined; await actions.redo();
    expect(requests().find(input => input.method === 'POST')?.body).toEqual({ messageID: raw.id, files: false });
    expect(requests().find(input => input.method === 'DELETE')?.path).toBe(`${root}revert?directory=%2Fworkspace%2Fspace%20one`);
    expect(onRevert.mock.calls.map(([value]) => value)).toEqual([{ messageID: raw.id, files: [] }, null]);
    expect(onChanged).toHaveBeenCalledTimes(2);
  });
  it('fork resolves exclusive boundaries from authoritative sequence, not message identity ordering', async () => {
    const original = handle;
    selected = messageFrom({ id: 'z-answer', type: 'assistant', text: 'Answer' })!;
    handle = (path, method, body) => {
      if (path.includes('/message/z-answer?')) return { id: 'z-answer', type: 'assistant' };
      if (path.includes('/message?')) return { data: [{ id: 'a-next', type: 'user' }, { id: 'z-answer', type: 'assistant', finish: 'stop' }, { id: 'prior', type: 'user' }], cursor: { next: null } };
      if (path.includes('/fork?')) { expect(body).toEqual({ before: 'a-next' }); return { data: { id: 'forked', title: 'Fork', directory: target.directory } }; }
      return original(path, method, body);
    };
    const { actions, onOpenChat } = setup(); await actions.fork();
    expect(onOpenChat).toHaveBeenCalledWith({ ...target, id: 'forked', title: 'Fork' });
  });
  it('fork validates the selected row in authoritative paged history without requiring a second exact-body projection', async () => {
    selected = messageFrom({ id: 'answer', type: 'assistant', text: 'Answer' })!;
    handle = (path, method) => {
      if (path.includes('/message/answer?')) throw new Error('Selected message is unavailable');
      if (path.includes('/message?')) return { data: [{ id: 'answer', type: 'assistant', finish: 'stop' }, { id: 'input', type: 'user' }], cursor: { next: null } };
      if (path.includes('/fork?') && method === 'POST') return { data: { id: 'forked' } };
      throw new Error('Unexpected request');
    };
    const { actions, onOpenChat } = setup();
    await actions.fork();
    expect(onOpenChat).toHaveBeenCalledOnce();
    expect(requests().filter(input => input.method === 'GET')).toHaveLength(1);
  });
  it('fork never writes when authoritative history does not contain the clicked message', async () => {
    handle = () => ({ data: [{ id: 'other', type: 'assistant', finish: 'stop' }], cursor: { next: null } });
    await expect(setup().actions.fork()).rejects.toThrow('unavailable');
    expect(requests().some(input => input.method === 'POST')).toBe(false);
  });
  it('refuses to fork an incomplete live turn', async () => {
    busy = true; selected = messageFrom({ id: 'answer', type: 'assistant' })!;
    handle = path => path.includes('/message/answer?') ? { id: 'answer', type: 'assistant' } : { data: [{ id: 'answer', type: 'assistant' }] };
    await expect(setup().actions.fork()).rejects.toThrow('still running');
    expect(requests().some(input => input.method === 'POST')).toBe(false);
  });
  it('supports Yuri Host projected { info, parts } exact-message responses with inline image data URLs for edit and revert', async () => {
    const original = handle;
    handle = (path, method, body) => {
      if (path.startsWith(`${root}message/message%2Fone?`)) {
        return {
          info: { id: raw.id, sessionID: target.id, role: 'user', time: { created: 1000 } },
          parts: [
            { id: 'p1', type: 'text', text: '[/var/folders/tmp/yuri-prompt-123/shot.jpg] Projected authoritative text' },
            { id: 'p2', type: 'file', url: 'data:image/jpeg;base64,/9j/4AAQ', filename: 'shot.jpg', mime: 'image/jpeg' },
          ],
        };
      }
      return original(path, method, body);
    };
    const { actions, onEditDraft, onRevert } = setup();
    await actions.edit();
    expect(onEditDraft).toHaveBeenCalledWith({
      target,
      messageID: raw.id,
      text: '[\u2003shot.jpg] Projected authoritative text',
      files: [{ uri: 'data:image/jpeg;base64,/9j/4AAQ', name: 'shot.jpg', mime: 'image/jpeg' }],
    });
    expect(onRevert).not.toHaveBeenCalled();
    expect(requests().some(input => input.method !== 'GET')).toBe(false);

    await actions.revert(true);
    const stageCalls = requests().filter(input => input.path.includes('/revert/stage?'));
    expect(stageCalls).toHaveLength(1);
    expect(stageCalls[0]?.body).toEqual({ messageID: raw.id, files: true });
  });
  it('rejects projected synthetic/assistant rows and slim file parts for edit and revert', async () => {
    const original = handle;
    handle = (path, method, body) => path.startsWith(`${root}message/message%2Fone?`)
      ? { info: { id: raw.id, role: 'user', clientRole: 'system' }, parts: [{ type: 'text', text: 'Synthetic' }] }
      : original(path, method, body);
    await expect(setup().actions.edit()).rejects.toThrow('Only user messages can be edited');
    await expect(setup().actions.revert()).rejects.toThrow('Revert requires a user message');

    handle = (path, method, body) => path.startsWith(`${root}message/message%2Fone?`)
      ? { info: { id: raw.id, role: 'user' }, parts: [{ type: 'file', slim: true, url: 'file:///host/stub.txt', filename: 'stub.txt', mime: 'text/plain' }] }
      : original(path, method, body);
    await expect(setup().actions.edit()).rejects.toThrow('附件');
    expect(requests().some(input => input.method !== 'GET')).toBe(false);
  });
});

it('validates revert file payloads and losslessly adapts durable file references', () => {
  const file = { file: '/workspace/a.txt', status: 'modified', additions: 1, deletions: 2, patch: '@@ neutral' };
  expect(nativeRevertFrom({ data: { messageID: 'm', files: [file] } })).toEqual({ messageID: 'm', files: [file] } satisfies NativeRevert);
  expect(() => nativeRevertFrom({ messageID: 'm', files: [{}] })).toThrow('file diff');
  expect(nativeEditFiles([{ uri: 'file:///host/a', name: 'a' }])).toEqual([{ uri: 'file:///host/a', name: 'a', mime: 'application/octet-stream' }]);
  expect(nativeEditFiles([{ url: 'file:///host/b', filename: 'b.txt', mime: 'text/plain' }])).toEqual([{ uri: 'file:///host/b', name: 'b.txt', mime: 'text/plain' }]);
  expect(() => nativeEditFiles([{ slim: true, url: 'file:///host/b', filename: 'b.txt' }])).toThrow('附件');
});
