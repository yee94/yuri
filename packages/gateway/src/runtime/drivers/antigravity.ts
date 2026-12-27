import { randomUUID } from 'node:crypto';
import { isRecord } from '../../core/values.ts';
import { ResumeUnavailable, type AgentTurn, type RunTurn } from '../agent-turn.ts';
import { AcpRequestError, connectAcp, INTERRUPT_GRACE_MS, spawnTransport, type AcpCommand, type AcpTransport } from './acp.ts';
import { withAcpSession } from './external-acp.ts';

type Fields = Record<string, unknown>;

function current(config: Fields, id: string) {
  return Array.isArray(config.configOptions)
    ? config.configOptions.filter(isRecord).find(option => option.id === id)?.currentValue : undefined;
}

async function permission(turn: AgentTurn, params: Fields) {
  const options = Array.isArray(params.options) ? params.options.filter(isRecord) : [];
  const once = (kind: string) => {
    const id = options.find(option => option.kind === kind)?.optionId;
    return typeof id === 'string' && id && options.filter(option => option.optionId === id).length === 1 ? id : undefined;
  };
  const allow = once('allow_once');
  const tool = isRecord(params.toolCall) ? params.toolCall : {};
  const description = [tool.title, JSON.stringify(tool.rawInput), JSON.stringify(tool.content), JSON.stringify(tool.locations)]
    .filter(Boolean).join('\n');
  if (allow && description) {
    try {
      if (await turn.approve(randomUUID(), description) === true) return allow;
    } catch {
      // A failed review cannot grant access.
    }
  }
  return once('reject_once');
}

function toolUpdate(turn: AgentTurn, tools: Map<string, string>, update: Fields) {
  const id = update.toolCallId;
  if (typeof id !== 'string' || !id) return;
  const name = typeof update.title === 'string' ? update.title : tools.get(id) ?? String(update.kind ?? 'tool');
  const state = update.status === 'completed' ? 'completed' : update.status === 'failed' ? 'error' : 'running';
  if (state === 'running') tools.set(id, name);
  else tools.delete(id);
  const content = Array.isArray(update.content) ? update.content.filter(isRecord).map(item =>
    isRecord(item.content) ? item.content.text : item.path).filter(Boolean).join('\n') : '';
  const detail = update.rawOutput ?? update.rawInput;
  turn.onTool(id, name, state, content || (typeof detail === 'string' ? detail : JSON.stringify(detail) ?? ''));
}

type PrivateOpenCodeLauncher = {
  privateOpenCode: (env: Readonly<Record<string, string>>, signal: AbortSignal) => Promise<AcpTransport>;
};

export function acpRunner(command: 'agy' | 'opencode', spawn: typeof spawnTransport | PrivateOpenCodeLauncher = spawnTransport): RunTurn {
  return async input => {
    const privateTurn = command === 'opencode' && input.extensions !== undefined;
    const privateLauncher = typeof spawn !== 'function';
    if (privateTurn !== privateLauncher) {
      throw new Error('Private OpenCode requires its isolated driver');
    }
    const args = input.extensions && command === 'agy'
      ? ['acp', '--process-per-session', '--disable-telemetry', '--include-default-customizations=false'] : ['acp'];
    return withAcpSession(command === 'agy' ? 'antigravity' : command, { command, args }, input, execute);
  };
  async function execute(turn: AgentTurn, launch: AcpCommand, mcpServers: unknown[], registered?: () => Promise<void>) {
    const { signal, directory: cwd, resume, model } = turn;
    signal.throwIfAborted();
    const tools = new Map<string, string>();
    const pending = new Set<unknown>();
    let sessionId = '';
    let active = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let transport: AcpTransport;
    if (typeof spawn === 'function') transport = spawn(launch, cwd);
    else {
      if (!launch.isolatedEnv?.HOME) throw new Error('Missing private OpenCode environment');
      transport = await spawn.privateOpenCode(launch.isolatedEnv, signal);
      if (signal.aborted) {
        await transport.close(true);
        signal.throwIfAborted();
      }
    }
    const client = connectAcp(transport, (connection, method, { id, params }) => {
      const live = active && !signal.aborted && isRecord(params) && params.sessionId === sessionId;
      if (id !== undefined) {
        if (method !== 'session/request_permission') {
          connection.send({ id, error: { code: -32601, message: 'Method not found' } });
        } else if (pending.has(id)) {
          connection.close(new Error('Duplicate ACP permission request'));
        } else if (!live) {
          connection.send({ id, result: { outcome: { outcome: 'cancelled' } } });
        } else {
          pending.add(id);
          void permission(turn, params).then(optionId => {
            if (!pending.delete(id) || !active || signal.aborted) return;
            const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
            connection.send({ id, result: { outcome } });
          });
        }
        return;
      }
      if (!live || method !== 'session/update' || !isRecord(params.update)) return;
      const update = params.update;
      if (update.sessionUpdate === 'agent_message_chunk' && isRecord(update.content) && typeof update.content.text === 'string') {
        turn.onText(update.content.text);
      } else if (update.sessionUpdate === 'agent_message_chunk' && isRecord(update.content) && update.content.type === 'image' &&
        typeof update.content.mimeType === 'string' && typeof update.content.data === 'string') {
        turn.onImage?.(update.content.mimeType, update.content.data);
      } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        toolUpdate(turn, tools, update);
      }
    });
    function abort() {
      if (!active) return void client.close(undefined, true);
      client.send({ method: 'session/cancel', params: { sessionId } });
      for (const id of pending) client.send({ id, result: { outcome: { outcome: 'cancelled' } } });
      pending.clear();
      if (!INTERRUPT_GRACE_MS) return void client.close(undefined, true);
      timer = setTimeout(() => void client.close(undefined, true), INTERRUPT_GRACE_MS);
    }
    signal.addEventListener('abort', abort, { once: true });
    try {
      const { agentCapabilities } = await client.initialized;
      const caps = isRecord(agentCapabilities) ? agentCapabilities : {};
      const canResume = isRecord(caps.sessionCapabilities) && isRecord(caps.sessionCapabilities.resume);
      const open = async (method: 'session/new' | 'session/resume' | 'session/load'): Promise<Fields> => {
        signal.throwIfAborted();
        if (method === 'session/load' && caps.loadSession === false) throw new ResumeUnavailable();
        try {
          return await client.request(method, { cwd, mcpServers, sessionId: resume }, 30_000);
        } catch (error) {
          if (!resume || !(error instanceof AcpRequestError)) throw error;
          const unsupported = error.code === -32601;
          // agy explicitly recommends session/load when its fast resume cannot read a session.
          if (method === 'session/resume' && caps.loadSession === true && (unsupported ||
            error.message === `Failed to read session ${resume}; retry, or load it with session/load`)) {
            return open('session/load');
          }
          const resourceMissing = error.code === -32002 && isRecord(error.data) && error.data.sessionId === resume;
          const missing = error.message.replace(/^Invalid params: /i, '').toLowerCase();
          if (unsupported || resourceMissing || missing === 'session not found' || missing === `session not found: ${resume.toLowerCase()}`) {
            throw new ResumeUnavailable();
          }
          throw error;
        }
      };
      const session = await open(resume ? (canResume ? 'session/resume' : 'session/load') : 'session/new');
      const id = session.sessionId ?? resume;
      if (!id || typeof id !== 'string' || (resume && id !== resume)) throw new Error('Invalid ACP session');
      sessionId = id;
      let config = session;
      const set = async (configId: string, value: string) => {
        config = await client.request('session/set_config_option', { sessionId, configId, value }, 30_000);
        if (current(config, configId) !== value) throw new Error(`ACP did not confirm ${configId}`);
      };
      if (model) {
        if (command === 'agy') await client.request('session/set_model', { sessionId, modelId: model }, 30_000);
        else await set('model', model);
      }
      const mode = command === 'opencode' ? turn.agent : turn.agent === 'plan' ? 'plan' : 'default';
      if (mode && current(config, 'mode') !== mode) await set('mode', mode);
      if (command === 'opencode' && model && current(config, 'model') !== model) throw new Error('ACP model changed');
      if (registered) await registered();
      signal.throwIfAborted();
      active = true;
      const prompt = [{ type: 'text', text: turn.prompt },
        ...turn.images.map(({ mime, data }) => ({ type: 'image', mimeType: mime, data }))];
      const { stopReason } = await client.request('session/prompt', { sessionId, prompt });
      signal.throwIfAborted();
      if (stopReason !== 'end_turn') throw new Error(`ACP turn stopped: ${String(stopReason)}`);
      return turn.extensions ? {} : { resume: sessionId };
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      active = false;
      pending.clear();
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      await client.close(undefined, signal.aborted);
      signal.throwIfAborted();
    }
  }
}

export const runAntigravity: RunTurn = acpRunner('agy');
export const runOpenCode: RunTurn = acpRunner('opencode');
