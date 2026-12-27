import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isRecord } from '../../core/values.ts';
import { withPrivateAgent } from '../../plugins/private-agent.ts';
import { ResumeUnavailable, type AgentTurn, type RunTurn } from '../agent-turn.ts';
import { spawnAgentProcess } from './acp.ts';

type Engine = 'pi' | 'omp';
type Model = { id: string; name: string };

function parseModels(engine: Engine, output: string): Model[] {
  const models = new Map<string, Model>();
  const invalid = new Error(`Invalid ${engine} model catalog`);
  if (engine === 'pi') {
    if (output.startsWith('No models available')) return [];
    const [header, ...rows] = output.trim().split(/\r?\n/);
    if (!/^provider\s+model\s+context\b/.test(header)) throw invalid;
    const model = header.indexOf('model');
    const context = header.indexOf('context');
    for (const row of rows) {
      const provider = row.slice(0, model).trim();
      const name = row.slice(model, context).trim();
      if (!provider || !name || !row.slice(context).trim()) throw invalid;
      const id = `${provider}/${name}`;
      models.set(id, { id, name: id });
    }
  } else {
    let data: unknown;
    try { data = JSON.parse(output); } catch { throw invalid; }
    if (!isRecord(data) || !Array.isArray(data.models)) throw invalid;
    for (const item of data.models) {
      if (!isRecord(item)) throw invalid;
      if (item.kind !== undefined && item.kind !== 'chat') continue;
      const id = item.selector || item.id;
      if (typeof id !== 'string' || !id) throw invalid;
      models.set(id, { id, name: typeof item.name === 'string' && item.name || id });
    }
  }
  return [...models.values()];
}

export async function listPiModels(engine: Engine, directory: string): Promise<Model[]> {
  const args = engine === 'pi' ? ['--list-models'] : ['models', '--json'];
  const { child, close } = spawnAgentProcess({ command: engine, args, env: { NO_COLOR: '1' } }, directory);
  let output = '';
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error(`${engine} model discovery timed out`)), 15_000);
    child.once('error', reject);
    child.stdin.on('error', reject);
    child.stdout.on('error', reject);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      if (output.length > 16 * 1024 * 1024) reject(new Error(`${engine} model catalog too large`));
    });
    child.once('close', code => {
      clearTimeout(deadline);
      if (code === 0) resolve();
      else reject(new Error(`${engine} model discovery failed (${code})`));
    });
    child.stdin.end();
  }).finally(() => close(true));
  return parseModels(engine, output);
}

// Pi has no built-in approval mode. Require a handshake from the process-local
// extension before submitting anything, since Pi can continue after a load error.
function gate(extensions: AgentTurn['extensions']) {
  const config = JSON.stringify({ tools: extensions?.tools ?? [], system: extensions?.system ?? '' });
  return `export default function (pi) {
  const { tools, system } = JSON.parse(${JSON.stringify(config)});
  const names = new Set(tools.map(tool => tool.name));
  for (const { name, description, inputSchema } of tools) {
    pi.registerTool({ name, label: name, description, parameters: inputSchema,
      async execute(callID, input, signal, _onUpdate, ctx) {
        const value = await ctx.ui.input('yuri-tool', JSON.stringify({ callID, name, input }), { signal });
        if (value === undefined) throw new Error('Yuri tool failed');
        return { content: [{ type: 'text', text: value }], details: {} };
      }
    });
  }
  if (system) pi.on('before_agent_start', event => ({ systemPrompt: event.systemPrompt + '\\n\\n' + system }));
  pi.on('tool_call', async (event, ctx) => {
    if (names.has(event.toolName)) return;
    if (ctx.hasUI && await ctx.ui.confirm(event.toolName, JSON.stringify(event.input)) === true) return;
    return { block: true, reason: 'Permission denied' };
  });
  pi.on('session_start', (_event, ctx) => {
    if (tools.length && !tools.every(tool => pi.getActiveTools().includes(tool.name))) return;
    ctx.ui.setStatus('yuri-approval', ${extensions ? "'private-ready'" : "'ready'"});
  });
}`;
}

function run(engine: Engine, turn: AgentTurn, isolatedEnv?: Record<string, string>) {
  const { signal, model, resume, extensions } = turn;
  signal.throwIfAborted();
  const args = ['--mode', 'rpc'];
  if (resume) {
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(resume)) throw new ResumeUnavailable();
    args.push('--session-id', resume);
  }
  // RPC set_model persists a new user default. Use a per-process selector instead.
  if (model && model !== '__default__') {
    if (model.startsWith('-')) throw new Error(`Invalid ${engine} model`);
    args.push('--model', model);
  }
  if (extensions) args.push('--no-session', '--no-extensions', '--no-approve', '--offline');
  const temp = engine === 'pi' ? mkdtempSync(join(isolatedEnv?.TMPDIR ?? tmpdir(), 'yuri-pi-')) : undefined;
  return new Promise<{ resume?: string }>((resolve, reject) => {
    if (temp) {
      const extension = join(temp, 'approval.mjs');
      writeFileSync(extension, gate(extensions), { mode: 0o600 });
      args.push('--extension', extension);
    } else {
      // OMP otherwise changes directory to a temporary folder when cwd is HOME.
      args.push('--cwd', '.', '--approval-mode', 'always-ask');
    }
    const { child, close } = spawnAgentProcess({ command: engine, args, isolatedEnv }, turn.directory);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let ready = engine === 'omp';
    let submitted = false;
    let finished = false;
    let session: string | undefined;
    let streamed = 0;
    let failed = false;
    const pending = new Set<string>();
    const deadline = setTimeout(() => stop(new Error(`${engine} initialization timed out`)), 30_000);
    function stop(error?: unknown) {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      signal.removeEventListener('abort', abort);
      lines.close();
      void close(error !== undefined).then(() => {
        if (error !== undefined) reject(error);
        else resolve(extensions ? {} : { resume: session });
      }, reject);
    }
    function abort() { stop(signal.reason); }
    function send(frame: unknown) {
      if (!finished) child.stdin.write(`${JSON.stringify(frame)}\n`);
    }
    async function dialog(frame: Record<string, unknown>) {
      const { id, method, options, title, message } = frame;
      if (method === 'setStatus' && frame.statusKey === 'yuri-approval' && frame.statusText === (extensions ? 'private-ready' : 'ready')) ready = true;
      if (typeof id !== 'string' || typeof method !== 'string' || !['confirm', 'select', 'input', 'editor', 'ask'].includes(method)) return;
      if (pending.has(id)) throw new Error(`Duplicate ${engine} permission request`);
      pending.add(id);
      if (extensions && submitted && method === 'input' && title === 'yuri-tool' && typeof frame.placeholder === 'string') {
        try {
          const request: unknown = JSON.parse(frame.placeholder);
          if (!isRecord(request) || typeof request.callID !== 'string' || !request.callID || typeof request.name !== 'string' ||
            !extensions.tools.some(tool => tool.name === request.name) || !isRecord(request.input)) throw new Error('Invalid tool request');
          signal.throwIfAborted();
          const result = await extensions.call(request.callID, request.name, request.input);
          send({ type: 'extension_ui_response', id, value: typeof result === 'string' ? result : JSON.stringify(result ?? null) });
        } catch {
          send({ type: 'extension_ui_response', id, cancelled: true });
        } finally {
          pending.delete(id);
        }
        return;
      }
      const once = method === 'select' && frame.approval === true && Array.isArray(options)
        ? options.find(option => option === 'Approve Once') ?? options.find(option => option === 'Approve') : undefined;
      const description = [title, message].filter(value => typeof value === 'string').join('\n');
      let allowed = false;
      if (submitted && description && (method === 'confirm' || once)) {
        try { allowed = await turn.approve(id, description) === true; } catch { /* Deny on handler failure. */ }
      }
      pending.delete(id);
      send({ type: 'extension_ui_response', id, ...(method === 'confirm' ? { confirmed: allowed } : allowed ? { value: once } : { cancelled: true }) });
    }
    function receive(frame: Record<string, unknown>) {
      const { type, data, message, assistantMessageEvent: event, toolCallId, toolName, result } = frame;
      if (type === 'extension_ui_request') return void dialog(frame).catch(stop);
      if (type === 'response') {
        if (frame.success !== true) throw new Error(`${engine} RPC request failed`);
        if (frame.command === 'prompt' && isRecord(data) && data.agentInvoked === false) return stop();
        if (frame.command !== 'get_state' || frame.id !== 'state' || submitted) return;
        if (!ready || !isRecord(data) || (extensions && (data.sessionFile || data.messageCount !== 0))) throw new Error(`${engine} initialization failed`);
        if (typeof data.sessionId === 'string') session = data.sessionId;
        if (resume && (session !== resume || data.messageCount === 0)) throw new ResumeUnavailable();
        if (model && model !== '__default__') {
          const selected = data.model;
          if (!isRecord(selected) || (model.includes('/') ? `${selected.provider}/${selected.id}` : selected.id) !== model) {
            throw new Error(`${engine} model mismatch`);
          }
        }
        clearTimeout(deadline);
        submitted = true;
        send({ type: 'prompt', id: 'turn', message: turn.prompt,
          images: turn.images.map(({ mime, data }) => ({ type: 'image', mimeType: mime, data })) });
        return;
      }
      if (!submitted) return;
      if (type === 'message_update' && isRecord(event) && event.type === 'text_delta' && typeof event.delta === 'string') {
        streamed += event.delta.length;
        turn.onText(event.delta);
      } else if (type === 'message_end' && isRecord(message) && message.role === 'assistant') {
        failed = message.stopReason === 'error' || message.stopReason === 'aborted';
        if (Array.isArray(message.content)) {
          const text = message.content.flatMap(block => isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('');
          if (text.length > streamed) turn.onText(text.slice(streamed));
        }
        streamed = 0;
      } else if (type === 'tool_execution_start' && typeof toolCallId === 'string' && typeof toolName === 'string') {
        turn.onTool(toolCallId, toolName, 'running', JSON.stringify(frame.args ?? {}));
      } else if (type === 'tool_execution_end' && typeof toolCallId === 'string' && typeof toolName === 'string') {
        const text: string[] = [];
        if (isRecord(result) && Array.isArray(result.content)) for (const item of result.content) {
          if (!isRecord(item)) continue;
          if (item.type === 'text' && typeof item.text === 'string') text.push(item.text);
          if (!frame.isError && item.type === 'image' && typeof item.mimeType === 'string' && typeof item.data === 'string') turn.onImage?.(item.mimeType, item.data);
        }
        turn.onTool(toolCallId, toolName, frame.isError ? 'error' : 'completed', text.join('\n'));
      } else if (type === 'prompt_result' && frame.id === 'turn') {
        if (frame.status !== 'completed') throw new Error(`${engine} turn failed`);
        stop();
      } else if (type === 'agent_end' && !frame.willRetry) {
        if (failed || frame.error) throw new Error(`${engine} turn failed`);
        stop();
      }
    }
    child.once('error', stop);
    child.stdin.on('error', stop);
    child.stdout.on('error', stop);
    lines.on('error', stop);
    lines.on('line', line => {
      if (finished || !line.trim()) return;
      let frame: unknown;
      try { frame = JSON.parse(line); } catch { return stop(new Error(`Invalid ${engine} JSON`)); }
      if (!isRecord(frame)) return stop(new Error(`Invalid ${engine} frame`));
      try { receive(frame); } catch (error) { stop(error); }
    });
    child.once('close', code => stop(new Error(`${engine} exited without success (${code})`)));
    signal.addEventListener('abort', abort, { once: true });
    send({ type: 'get_state', id: 'state' });
  }).finally(() => { if (temp) rmSync(temp, { recursive: true, force: true }); });
}

export const runPi: RunTurn = async turn => {
  const { extensions } = turn;
  if (!extensions) return run('pi', turn);
  if (extensions.developer) throw new Error('Pi developer instruction channel unavailable');
  const names = new Set(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']);
  for (const { name } of extensions.tools) {
    if (names.has(name)) throw new Error('Duplicate Pi tool');
    names.add(name);
  }
  const signal = AbortSignal.any([turn.signal, extensions.signal]);
  return withPrivateAgent('pi', signal, async env => {
    const model = env.YURI_PI_MODEL;
    if (!model) throw new Error('Pi private credentials unavailable');
    if (turn.model !== undefined && turn.model !== '__default__' && turn.model !== model) throw new Error('Pi private model unavailable');
    return run('pi', { ...turn, signal, model, resume: undefined }, env);
  });
};
export const runOmp: RunTurn = async turn => {
  if (turn.extensions) throw new Error('OMP private extensions unavailable');
  return run('omp', turn);
};
