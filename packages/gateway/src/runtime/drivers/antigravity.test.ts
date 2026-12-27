import { describe, expect, it, vi } from 'vitest';
import { ResumeUnavailable, type AgentTurn } from '../agent-turn.ts';
import type { AcpTransport } from './acp.ts';
import { acpRunner } from './antigravity.ts';

type Frame = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };
const config = (mode: string) => ({ configOptions: [
  { id: 'mode', currentValue: mode }, { id: 'model', currentValue: 'provider/id' },
] });

function fixture(command: 'agy' | 'opencode' = 'agy', agentCapabilities?: object) {
  const controller = new AbortController();
  const turn: AgentTurn = {
    directory: '/project', prompt: 'hello', images: [], signal: controller.signal,
    onText: vi.fn(), onTool: vi.fn(), approve: vi.fn(async () => false),
  };
  const frames: Frame[] = [];
  let receive: (chunk: string) => void;
  const send = (frame: Frame) => receive(`${JSON.stringify(frame)}\n`);
  const update = (value: object, sessionId = 's') => send({ method: 'session/update', params: { sessionId, update: value } });
  const close = vi.fn();
  const run = (handle: (frame: Frame) => void) => {
    const transport: AcpTransport = {
      onData: fn => { receive = fn; }, onClose: () => {}, close,
      write: line => {
        const frame: Frame = JSON.parse(line);
        frames.push(frame);
        const { id, method } = frame;
        if (method === 'initialize') send({ id, result: { agentCapabilities } });
        else if (method === 'session/new') send({ id, result: { sessionId: 's', ...config(command === 'agy' ? 'default' : 'build') } });
        else handle(frame);
      },
    };
    return acpRunner(command, (launch, cwd) => {
      if (turn.extensions) {
        expect(launch.isolatedEnv?.HOME).toBeTruthy();
        expect(launch.isolatedEnv?.HOME).not.toBe(process.env.HOME);
        expect(launch.args).toContain('--process-per-session');
      } else expect(launch).toEqual({ command, args: ['acp'] });
      expect(cwd).toBe(turn.directory);
      return transport;
    })(turn);
  };
  return { controller, turn, frames, send, update, close, run };
}

describe('ACP turns', () => {
  it('uses a fresh private session for context-only turns and refuses instruction downgrade', async () => {
    const f = fixture();
    f.turn.resume = 'native';
    f.turn.extensions = { signal: f.turn.signal, tools: [], system: '', developer: '', context: 'visible', call: vi.fn() };
    expect(await f.run(({ id }) => f.send({ id, result: { stopReason: 'end_turn' } }))).toEqual({});
    expect(f.frames.map(frame => frame.method)).toEqual(['initialize', 'session/new', 'session/prompt']);
    expect(f.frames[1]?.params).toEqual({ cwd: f.turn.directory, mcpServers: [] });
    f.turn.extensions = { ...f.turn.extensions, system: 'private' };
    await expect(f.run(() => {})).rejects.toThrow('instruction channel');
    expect(f.frames).toHaveLength(3);
  });

  it('does not grant private extensions to shared OpenCode ACP', async () => {
    const f = fixture('opencode');
    f.turn.extensions = { signal: f.turn.signal, tools: [], system: '', developer: '', context: '', call: vi.fn() };
    await expect(f.run(() => {})).rejects.toThrow('isolated driver');
    expect(f.frames).toHaveLength(0);
  });

  it('confirms a failed fast resume via load before reporting a missing session', async () => {
    const f = fixture('agy', { loadSession: true, sessionCapabilities: { resume: {} } });
    f.turn.resume = 's';
    await expect(f.run(({ method, id }) => f.send({ id, error: method === 'session/resume'
      ? { code: -32603, message: 'Failed to read session s; retry, or load it with session/load' }
      : { code: -32002, message: 'Session not found: s' } }))).rejects.toBeInstanceOf(ResumeUnavailable);
    expect(f.frames.map(frame => frame.method)).toEqual(['initialize', 'session/resume', 'session/load']);
  });

  it('reports unsupported restore without sending a prompt', async () => {
    const f = fixture('opencode', { loadSession: false });
    f.turn.resume = 's';
    await expect(f.run(() => {})).rejects.toBeInstanceOf(ResumeUnavailable);
    expect(f.frames.map(frame => frame.method)).toEqual(['initialize']);
  });

  it('only maps explicit missing sessions on the restore request', async () => {
    const error = { code: -32602, message: 'Invalid params: session not found: s' };
    const f = fixture('opencode');
    f.turn.resume = 's';
    await expect(f.run(({ id }) => f.send({ id, error }))).rejects.toBeInstanceOf(ResumeUnavailable);
    await expect(f.run(({ id }) => f.send({ id, error: { code: -32000, message: 'Authentication required' } }))).rejects.toThrow('Authentication required');
    await expect(f.run(({ id, method }) => f.send(method === 'session/load' ? { id, result: {} } : { id, error }))).rejects.toThrow(error.message);
    expect(f.frames.filter(frame => frame.method === 'session/prompt')).toHaveLength(1);
  });

  it('does not start an agent for an already cancelled turn', async () => {
    const f = fixture();
    f.controller.abort();
    await expect(f.run(() => {})).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.frames).toHaveLength(0);
  });

  it('does not send a prompt when the agent restores a different session', async () => {
    const f = fixture();
    f.turn.resume = 's';
    await expect(f.run(({ id }) => f.send({ id, result: { sessionId: 'other' } }))).rejects.toThrow('Invalid ACP session');
    expect(f.frames.map(frame => frame.method)).toEqual(['initialize', 'session/load']);
    expect(f.close).toHaveBeenCalledTimes(1);
  });

  it('loads without replay, streams only this session and keeps the tool name across partial updates', async () => {
    const f = fixture();
    f.turn.resume = 's';
    f.turn.images = [{ mime: 'image/png', data: 'AA==' }];
    const chunk = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } };
    const result = await f.run(({ method, id }) => {
      if (method === 'session/load') {
        f.update(chunk);
        f.send({ id, result: config('default') });
      } else {
        f.update(chunk, 'other');
        f.update({ ...chunk, sessionUpdate: 'agent_thought_chunk' });
        f.update(chunk);
        f.update({ sessionUpdate: 'tool_call', toolCallId: 't', title: 'read' });
        f.update({ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed', rawOutput: 'ok' });
        f.send({ id, result: { stopReason: 'end_turn' } });
      }
    });
    expect(result.resume).toBe('s');
    expect(f.frames.at(-1)?.params?.prompt).toEqual([{ type: 'text', text: 'hello' }, { type: 'image', mimeType: 'image/png', data: 'AA==' }]);
    expect(f.turn.onText).toHaveBeenCalledExactlyOnceWith('answer');
    expect(f.turn.onTool).toHaveBeenCalledWith('t', 'read', 'completed', 'ok');
    expect(f.close).toHaveBeenCalledTimes(1);
  });

  for (const confirmed of [true, false]) {
    it(`sends an OpenCode plan prompt only after confirmation (${confirmed})`, async () => {
      const f = fixture('opencode');
      f.turn.agent = 'plan';
      f.turn.model = 'provider/id';
      const result = f.run(({ method, id, params }) => {
        if (method === 'session/set_config_option') {
          f.send({ id, result: config(confirmed && params?.configId === 'mode' ? 'plan' : 'build') });
        } else f.send({ id, result: { stopReason: 'end_turn' } });
      });
      if (confirmed) await expect(result).resolves.toEqual({ resume: 's' });
      else await expect(result).rejects.toThrow('confirm mode');
      expect(f.frames.slice(2, 4).map(frame => frame.params)).toEqual([
        { sessionId: 's', configId: 'model', value: 'provider/id' },
        { sessionId: 's', configId: 'mode', value: 'plan' },
      ]);
      expect(f.frames.some(frame => frame.method === 'session/prompt')).toBe(confirmed);
    });
  }

  for (const review of ['allow', 'deny', 'throw', 'abort', 'foreign', 'always-only']) {
    it(`limits permissions to the active turn and explicit one-shot review (${review})`, async () => {
      const f = fixture();
      f.turn.approve = vi.fn(async () => {
        if (review === 'throw') throw new Error('disconnected');
        if (review === 'abort') f.controller.abort();
        return review !== 'deny';
      });
      let promptId: number | undefined;
      const result = f.run(({ method, id }) => {
        if (method === 'session/prompt') {
          promptId = id;
          const options = [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'no', kind: 'reject_once' }];
          if (review !== 'always-only') options.push({ optionId: 'yes', kind: 'allow_once' });
          f.send({ method: 'session/request_permission', id: 99, params: {
            sessionId: review === 'foreign' ? 'other' : 's', toolCall: { title: 'edit' }, options,
          } });
        } else if (id === 99) f.send({ id: promptId, result: { stopReason: 'end_turn' } });
      });
      if (review === 'abort') {
        await expect(result).rejects.toMatchObject({ name: 'AbortError' });
        expect(f.frames.some(frame => frame.method === 'session/cancel')).toBe(true);
      } else await result;
      const outcome = review === 'abort' || review === 'foreign' ? { outcome: 'cancelled' }
        : { outcome: 'selected', optionId: review === 'allow' ? 'yes' : 'no' };
      expect(f.frames.filter(frame => frame.id === 99)).toEqual([{ jsonrpc: '2.0', id: 99, result: { outcome } }]);
      if (review === 'foreign' || review === 'always-only') expect(f.turn.approve).not.toHaveBeenCalled();
    });
  }
});
