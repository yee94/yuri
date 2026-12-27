import { randomUUID } from 'node:crypto';
import { isRecord } from '../../core/values.ts';
import { withAgentMcp } from '../../plugins/agent-mcp.ts';
import { withPrivateAgent } from '../../plugins/private-agent.ts';
import { externalTerminals, ResumeUnavailable, type AgentTurn, type RunTurn } from '../agent-turn.ts';
import { AcpRequestError, connectAcp, INTERRUPT_GRACE_MS, spawnTransport, type AcpCommand } from './acp.ts';

type Fields = Record<string, unknown>;
type Client = ReturnType<typeof connectAcp>;
const setupTimeout = 30_000;
const records = (value: unknown): Fields[] => Array.isArray(value) ? value.filter(isRecord) : [];

type McpServers = { name: string; command: string; args: string[]; env: { name: string; value: string }[] }[];
type AcpRun = (turn: AgentTurn, command: AcpCommand, servers: McpServers, registered?: () => Promise<void>) => ReturnType<RunTurn>;

export async function withAcpSession(engine: string, command: AcpCommand, turn: AgentTurn, run: AcpRun) {
  const { extensions } = turn;
  if (!extensions) return run(turn, command, []);
  if (extensions.system || extensions.developer) throw new Error('ACP instruction channel unavailable');
  const signal = AbortSignal.any([turn.signal, extensions.signal]);
  signal.throwIfAborted();
  const fresh = { ...turn, signal, resume: undefined };
  return withPrivateAgent(engine, signal, async isolatedEnv => {
    const launch = { command: command.command, args: command.args, isolatedEnv };
    if (!extensions.tools.length) return run(fresh, launch, []);
    let active = false;
    const call: typeof extensions.call = async (...args) => {
      signal.throwIfAborted();
      if (!active) throw new Error('Inactive ACP turn');
      return extensions.call(...args);
    };
    return withAgentMcp({ ...extensions, signal, call }, async server => {
      const { name, command, args, env } = server;
      const servers = [{ name, command, args, env: Object.entries(env).map(([name, value]) => ({ name, value })) }];
      try {
        return await run(fresh, launch, servers, async () => {
          await server.waitForTools(signal);
          active = true;
        });
      } catch (error) {
        // The peer may echo the complete server configuration in an RPC error.
        if (error instanceof AcpRequestError) throw new Error('Private ACP request failed');
        throw error;
      } finally {
        active = false;
      }
    });
  });
}

function modelState(session: Fields) {
  const selects = records(session.configOptions).filter(o => typeof o.id === 'string' && o.id &&
    (o.type === undefined || o.type === 'select'));
  const selector = selects.find(o => o.category === 'model') ?? selects.find(o => o.id === 'model');
  const legacy = isRecord(session.models) ? session.models : undefined;
  const choices = selector ? records(selector.options).flatMap(o => Array.isArray(o.options) ? records(o.options) : [o])
    : records(legacy?.availableModels);
  const models = new Map<string, string>();
  for (const choice of choices) {
    const id = selector ? choice.value : choice.modelId;
    if (typeof id !== 'string' || !id.trim() || models.has(id)) continue;
    models.set(id, typeof choice.name === 'string' && choice.name.trim() ? choice.name : id);
  }
  return { selector, models, current: selector ? selector.currentValue : legacy?.currentModelId ?? session.currentModelId };
}

async function selectModel(client: Client, sessionId: string, session: Fields, model: string, caps: Fields, directory: string, mcpServers: McpServers) {
  const { selector, models, current } = modelState(session);
  if (current === model) return;
  if (!selector && !models.size) throw new Error('ACP agent does not support model selection');
  if (models.size && !models.has(model)) throw new Error('Requested ACP model is unavailable');
  const result = selector
    ? await client.request('session/set_config_option', { sessionId, configId: selector.id, value: model }, setupTimeout)
    : await client.request('session/set_model', { sessionId, modelId: model }, setupTimeout);
  let confirmed = modelState(result);
  // Without session/load, a successful empty set_model result is the only acknowledgement.
  if (!selector && caps.loadSession !== true && Object.keys(result).length === 0) return;
  if (!selector && confirmed.current === undefined && caps.loadSession === true) {
    const loaded = await client.request('session/load', { sessionId, cwd: directory, mcpServers }, setupTimeout);
    if (loaded.sessionId !== undefined && loaded.sessionId !== sessionId) throw new Error('Invalid ACP session');
    confirmed = modelState(loaded);
  }
  if (confirmed.current !== model || (selector && confirmed.selector?.id !== selector.id)) {
    throw new Error('ACP agent did not confirm the requested model');
  }
}

async function openSession(client: Client, caps: Fields, cwd: string, sessionId?: string, mcpServers: McpServers = []) {
  const params = { cwd, mcpServers, sessionId };
  if (!sessionId) return client.request('session/new', params, setupTimeout);
  const resume = isRecord(caps.sessionCapabilities) && isRecord(caps.sessionCapabilities.resume);
  try {
    if (resume) {
      try {
        return await client.request('session/resume', params, setupTimeout);
      } catch (error) {
        if (!(error instanceof AcpRequestError) || error.code !== -32601) throw error;
      }
    }
    if (caps.loadSession !== true) throw new ResumeUnavailable();
    return await client.request('session/load', params, setupTimeout);
  } catch (error) {
    if (error instanceof AcpRequestError) {
      const message = error.message.replace(/^Invalid params: /i, '').toLowerCase();
      if (error.code === -32601 || (error.code === -32002 && isRecord(error.data) && error.data.sessionId === sessionId) ||
        message === 'session not found' || message === `session not found: ${sessionId.toLowerCase()}`) throw new ResumeUnavailable();
    }
    throw error;
  }
}

async function permission(turn: AgentTurn, params: Fields) {
  const options = records(params.options);
  const once = (kind: string) => {
    const id = options.find(o => o.kind === kind)?.optionId;
    return typeof id === 'string' && id && options.filter(o => o.optionId === id).length === 1 ? id : undefined;
  };
  const allow = once('allow_once');
  const tool = isRecord(params.toolCall) ? params.toolCall : {};
  const description = [tool.title, JSON.stringify(tool.rawInput), JSON.stringify(tool.content), JSON.stringify(tool.locations)]
    .filter(Boolean).join('\n');
  if (allow && description.trim()) {
    try {
      if (await turn.approve(randomUUID(), description) === true) return allow;
    } catch {
      // A failed review cannot grant access.
    }
  }
  return once('reject_once');
}

function stream(turn: AgentTurn, tools: Map<string, string>, update: Fields) {
  function content(block: Fields) {
    if (block.type === 'image' && typeof block.mimeType === 'string' && typeof block.data === 'string') {
      turn.onImage?.(block.mimeType, block.data);
    }
    return typeof block.text === 'string' ? block.text : '';
  }
  if (update.sessionUpdate === 'agent_message_chunk' && isRecord(update.content)) {
    const text = content(update.content);
    if (text) turn.onText(text);
    return;
  }
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;
  const id = update.toolCallId;
  if (typeof id !== 'string' || !id) return;
  const name = typeof update.title === 'string' ? update.title : tools.get(id) ?? String(update.kind ?? 'tool');
  const state = update.status === 'completed' ? 'completed' : update.status === 'failed' ? 'error' : 'running';
  if (state === 'running') tools.set(id, name);
  else tools.delete(id);
  const text = records(update.content).map(item => isRecord(item.content) ? content(item.content) : item.path).filter(Boolean).join('\n');
  const raw = update.rawOutput ?? update.rawInput;
  turn.onTool(id, name, state, text || (typeof raw === 'string' ? raw : JSON.stringify(raw) ?? ''));
}

function reply(client: Client, id: unknown, optionId?: string) {
  const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
  client.send({ id, result: { outcome } });
}

function receive(turn?: AgentTurn) {
  const pending = new Set<unknown>();
  const tools = new Map<string, string>();
  // session/load replays history. Only forward events while our prompt is outstanding.
  let active: string | undefined;
  const handler: Parameters<typeof connectAcp>[1] = (client, method, { id, params }) => {
    const live = turn && active && !turn.signal.aborted && isRecord(params) && params.sessionId === active;
    if (id !== undefined) {
      if (method !== 'session/request_permission') client.send({ id, error: { code: -32601, message: 'Method not found' } });
      else if (!live) reply(client, id);
      else if (pending.has(id)) throw new Error('Duplicate ACP permission request');
      else {
        pending.add(id);
        void permission(turn, params).then(option => {
          if (pending.delete(id) && active && !turn.signal.aborted) reply(client, id, option);
        });
      }
    } else if (live && method === 'session/update' && isRecord(params.update)) stream(turn, tools, params.update);
  };
  return {
    handler,
    start(sessionId: string) { active = sessionId; },
    stop(client: Client, cancel = false) {
      const sessionId = active;
      active = undefined;
      if (cancel && sessionId) client.send({ method: 'session/cancel', params: { sessionId } });
      for (const id of pending) reply(client, id);
      pending.clear();
      return Boolean(sessionId);
    },
  };
}

export async function listExternalAcpModels(command: AcpCommand, directory: string): Promise<{ id: string; name: string }[]> {
  const client = connectAcp(spawnTransport(command, directory), receive().handler);
  try {
    await client.initialized;
    const session = await openSession(client, {}, directory);
    if (typeof session.sessionId !== 'string' || !session.sessionId) throw new Error('Invalid ACP session');
    const { models } = modelState(session);
    if (!models.size) throw new Error('ACP agent did not advertise available models');
    return Array.from(models, ([id, name]) => ({ id, name }));
  } finally {
    await client.close();
  }
}

export async function runExternalAcp(command: AcpCommand, turn: AgentTurn): ReturnType<RunTurn> {
  const engine = turn.extensions && [...externalTerminals].find(([, preset]) => preset === command)?.[0];
  return withAcpSession(engine ?? 'acp', command, turn, execute);
}

const execute: AcpRun = async (turn, command, servers, registered) => {
  const { signal, directory, resume, model } = turn;
  signal.throwIfAborted();
  const events = receive(turn);
  const client = connectAcp(spawnTransport(command, directory), events.handler);
  let timer: ReturnType<typeof setTimeout> | undefined;
  function abort() {
    if (events.stop(client, true) && INTERRUPT_GRACE_MS) {
      timer = setTimeout(() => void client.close(undefined, true), INTERRUPT_GRACE_MS);
    } else void client.close(undefined, true);
  }
  signal.addEventListener('abort', abort, { once: true });
  try {
    const { agentCapabilities } = await client.initialized;
    const caps = isRecord(agentCapabilities) ? agentCapabilities : {};
    if (turn.images.length && !(isRecord(caps.promptCapabilities) && caps.promptCapabilities.image === true)) {
      throw new Error('ACP agent does not support image prompts');
    }
    const session = await openSession(client, caps, directory, resume, servers);
    const sessionId = session.sessionId ?? resume;
    if (typeof sessionId !== 'string' || !sessionId || (resume && resume !== sessionId)) throw new Error('Invalid ACP session');
    if (model) await selectModel(client, sessionId, session, model, caps, directory, servers);
    if (registered) await registered();
    signal.throwIfAborted();
    events.start(sessionId);
    const prompt = [{ type: 'text', text: turn.prompt }, ...turn.images.map(({ mime, data }) => ({ type: 'image', mimeType: mime, data }))];
    const { stopReason } = await client.request('session/prompt', { sessionId, prompt });
    if (stopReason !== 'end_turn') throw new Error(`ACP turn stopped: ${String(stopReason)}`);
    return turn.extensions ? {} : { resume: sessionId };
  } finally {
    events.stop(client);
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    await client.close(undefined, signal.aborted);
    signal.throwIfAborted();
  }
};
