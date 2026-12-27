import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isRecord } from '../../core/values.ts';
import { ResumeUnavailable, type AgentTurn, type RunTurn } from '../agent-turn.ts';
import { spawnAgentProcess } from './acp.ts';

type Terminal = 'amp' | 'devin' | 'grok';
type Frame = Record<string, unknown>;

async function execute(command: Terminal, directory: string, args: string[], signal: AbortSignal,
  receive: (chunk: string) => void, input = '') {
  signal.throwIfAborted();
  const { child, close } = spawnAgentProcess({ command, args, env: { PWD: directory } }, directory);
  const abort = () => void close(true);
  let failed = false;
  signal.addEventListener('abort', abort, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => {
        failed = true;
        reject(new Error(`${command} CLI failed`));
      };
      child.once('error', fail);
      child.stdin.on('error', fail);
      child.stdout.on('error', fail);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (failed || signal.aborted) return;
        try { receive(chunk); } catch (error) { failed = true; reject(error); }
      });
      child.once('close', code => code === 0 ? resolve() : fail());
      child.stdin.end(input);
    });
  } finally {
    signal.removeEventListener('abort', abort);
    await close(true);
    signal.throwIfAborted();
  }
}

async function probe(engine: Terminal, directory: string, args: string[]) {
  let output = '';
  await execute(engine, directory, args, AbortSignal.timeout(15_000), chunk => {
    output += chunk;
    if (output.length > 4_000_000) throw new Error('CLI catalog too large');
  });
  return output;
}

export async function listTerminalModels(engine: Terminal, directory: string): Promise<{ id: string; name: string }[]> {
  const models = new Map<string, string>();
  function add(id: unknown, name?: unknown) {
    if (typeof id !== 'string' || !id.trim() || id === '__default__' || models.has(id)) return;
    models.set(id, typeof name === 'string' && name.trim() ? name : id);
  }
  if (engine === 'grok') {
    const output = await probe(engine, directory, ['models']);
    for (const row of output.matchAll(/^\s*[*-]\s+(\S+)(?:[ \t]+\(default\))?\s*$/gm)) add(row[1]);
  } else if (engine === 'amp') {
    // Mode names change between Amp releases. Only take the enumerated keys, never the explanatory examples.
    const help = await probe(engine, directory, ['--help']);
    const modes = /--mode <[^>]+>\s+Set the agent mode \(([^)]+)\)/i.exec(help)?.[1];
    for (const item of modes?.split(',') ?? []) {
      const key = item.trim();
      if (!/^[\w-]+$/.test(key)) break;
      add(key);
    }
  } else {
    const data: unknown = JSON.parse(await probe(engine, directory, ['models', 'list', '--format', 'json']));
    const families = isRecord(data) ? data.families : data;
    if (Array.isArray(families)) for (const family of families) {
      if (!isRecord(family)) continue;
      for (const model of Array.isArray(family.variants) ? family.variants : [family]) {
        if (isRecord(model)) add(model.model_uid, model.label);
      }
    }
  }
  if (!models.size) throw new Error(`${engine} CLI returned no models`);
  return Array.from(models, ([id, name]) => ({ id, name }));
}

function options(turn: AgentTurn, engine: Terminal) {
  const args: string[] = [];
  if (turn.model && turn.model !== '__default__') {
    args.push(`--${engine === 'amp' && !turn.model.includes('/') ? 'mode' : 'model'}=${turn.model}`);
  }
  if (turn.resume) {
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(turn.resume)) throw new ResumeUnavailable();
    if (engine === 'amp') args.unshift('threads', 'continue', turn.resume);
    else args.push(`--resume=${turn.resume}`);
  }
  return args;
}

// Avoid exposing the transcript in process listings or hitting the OS argument size limit.
async function withPrompt<T>(turn: AgentTurn, run: (arg: string) => Promise<T>) {
  turn.signal.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), 'yuri-prompt-'));
  try {
    const path = join(dir, turn.images.length ? 'prompt.json' : 'prompt.txt');
    const payload = turn.images.length ? JSON.stringify([
      { type: 'text', text: turn.prompt },
      ...turn.images.map(({ mime, data }) => ({ type: 'image', mimeType: mime, data })),
    ]) : turn.prompt;
    await writeFile(path, payload, { mode: 0o600 });
    return await run(`--prompt-file=${path}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const runDevin: RunTurn = async turn => {
  if (turn.images.length) throw new Error('Devin print mode does not accept image blocks');
  const args = [...options(turn, 'devin'), '--process-model=in-process', '--permission-mode=normal',
    '--respect-workspace-trust=true', '--verbosity=0', '--print'];
  return withPrompt(turn, async arg => {
    let text = false;
    await execute('devin', turn.directory, [...args, arg], turn.signal, chunk => {
      const delta = chunk.replaceAll('\x1b[?2004h', '').replaceAll('\x1b[?2004l', '');
      if (delta.trim()) text = true;
      if (delta) turn.onText(delta);
    });
    if (!text) throw new Error('Devin returned no response');
    // Print mode supplies no new session ID. The executor replays history on the next turn.
    return { resume: turn.resume };
  });
};

async function stream(engine: 'amp' | 'grok', turn: AgentTurn, args: string[], input: string,
  handle: (frame: Frame) => void) {
  let pending = '';
  function line(raw: string) {
    if (turn.signal.aborted || !raw.trim()) return;
    if (engine === 'amp' && raw.startsWith('No API key found.')) throw new Error('Amp login required');
    let frame: unknown;
    try { frame = JSON.parse(raw); } catch { throw new Error(`Invalid ${engine} CLI output`); }
    if (!isRecord(frame) || frame.type === 'error') throw new Error(`${engine} turn failed`);
    handle(frame);
  }
  await execute(engine, turn.directory, args, turn.signal, chunk => {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop() ?? '';
    if (pending.length > 16 * 1024 * 1024) throw new Error('CLI frame too large');
    for (const raw of lines) line(raw);
  }, input);
  line(pending);
}

export const runGrok: RunTurn = async turn => {
  const args = [...options(turn, 'grok'), '--permission-mode', 'default', '--output-format', 'streaming-json'];
  const tools = new Map<string, string>();
  let resume: string | undefined;
  const run = (arg: string) => stream('grok', turn, [...args, arg], '', frame => {
    if (frame.type === 'text' && typeof frame.data === 'string') turn.onText(frame.data);
    if (frame.type === 'tool_call' || frame.type === 'tool_call_update') {
      const id = frame.toolCallId;
      if (typeof id !== 'string' || !frame.status) return;
      const name = typeof frame.toolName === 'string' ? frame.toolName : tools.get(id) ?? 'tool';
      const state = frame.status === 'completed' ? 'completed' : frame.status === 'failed' ? 'error' : 'running';
      if (state === 'running') tools.set(id, name);
      else tools.delete(id);
      turn.onTool(id, name, state, JSON.stringify(frame.rawOutput ?? frame.rawInput) ?? '');
    }
    if (frame.type === 'end') {
      if (frame.stopReason !== 'end_turn' || typeof frame.sessionId !== 'string') throw new Error('Grok turn failed');
      resume = frame.sessionId;
    }
  });
  await withPrompt(turn, run);
  if (!resume) throw new Error('Incomplete Grok response');
  return { resume };
};

export const runAmp: RunTurn = async turn => {
  const args = [...options(turn, 'amp'), '--execute', '--stream-json', '--stream-json-input'];
  const content = [{ type: 'text', text: turn.prompt }, ...turn.images.map(({ mime, data }) =>
    ({ type: 'image', source: { type: 'base64', media_type: mime, data } }))];
  const input = JSON.stringify({ type: 'user', message: { role: 'user', content } });
  const tools = new Map<string, string>();
  let text = false;
  let resume: string | undefined;
  await stream('amp', turn, args, `${input}\n`, frame => {
    if (frame.parent_tool_use_id) return;
    if (frame.type === 'result') {
      if (frame.is_error || frame.subtype !== 'success' || typeof frame.session_id !== 'string') throw new Error('Amp turn failed');
      resume = frame.session_id;
      if (!text && typeof frame.result === 'string') turn.onText(frame.result);
    } else if (isRecord(frame.message) && Array.isArray(frame.message.content)) {
      for (const block of frame.message.content) {
        if (!isRecord(block)) continue;
        if (frame.type === 'assistant' && block.type === 'text' && typeof block.text === 'string') {
          text ||= Boolean(block.text);
          turn.onText(block.text);
        } else if (frame.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
          tools.set(block.id, block.name);
          turn.onTool(block.id, block.name, 'running', JSON.stringify(block.input) ?? '');
        } else if (frame.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          const name = tools.get(block.tool_use_id);
          if (name) turn.onTool(block.tool_use_id, name, block.is_error ? 'error' : 'completed',
            typeof block.content === 'string' ? block.content : JSON.stringify(block.content) ?? '');
          tools.delete(block.tool_use_id);
        }
      }
    }
  });
  if (!resume) throw new Error('Incomplete Amp response');
  return { resume };
};
