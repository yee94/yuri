import { spawnAgentProcess } from './acp.ts';
import { createInterface } from 'node:readline';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isRecord } from '../../core/values.ts';
import { withAgentMcp } from '../../plugins/agent-mcp.ts';
import { withPrivateAgent } from '../../plugins/private-agent.ts';
import { ResumeUnavailable, type AgentTurn, type RunTurn } from '../agent-turn.ts';

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap(block => isRecord(block) && typeof block.text === 'string' ? [block.text] : []).join('\n');
}

export const runClaudeCode: RunTurn = async turn => {
  const { extensions } = turn;
  if (!extensions) return runProcess(turn);
  if (extensions.developer) throw new Error('Claude Code does not support developer instructions');
  const signal = AbortSignal.any([turn.signal, extensions.signal]);
  return withPrivateAgent('claude-code', signal, async env => {
    const args = ['--bare', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', ''];
    if (extensions.system) {
      const path = join(env.HOME, 'system.txt');
      await writeFile(path, extensions.system, { mode: 0o600, flag: 'wx' });
      args.push('--append-system-prompt-file', path);
    }
    const privateTurn = { ...turn, signal, resume: undefined };
    if (!extensions.tools.length) return runProcess(privateTurn, env, args);
    return withAgentMcp(extensions, server => runProcess(privateTurn, env, args, server));
  });
};

type McpServer = Parameters<Parameters<typeof withAgentMcp>[1]>[0];

async function runProcess(turn: AgentTurn, isolatedEnv?: Record<string, string>, options: string[] = [], server?: McpServer): ReturnType<RunTurn> {
  const { signal, model, resume } = turn;
  signal.throwIfAborted();
  const args = ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--include-partial-messages', '--permission-mode', 'default', '--permission-prompt-tool', 'stdio'];
  if (model) args.push(`--model=${model}`);
  if (turn.agent) args.push(`--agent=${turn.agent}`);
  if (resume) {
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(resume)) throw new ResumeUnavailable();
    args.push(`--resume=${resume}`);
  }
  const { child, close } = spawnAgentProcess({ command: 'claude', args: [...args, ...options], isolatedEnv }, turn.directory);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Set<string>();
  const tools = new Map<string, string>();
  let session: string | undefined;
  let streamed = 0;
  let hasText = false;
  let done = false;

  return new Promise((resolve, reject) => {
    let stopped = false;
    let submitted = false;
    let handshake: ReturnType<typeof setTimeout> | undefined;
    function stop(error: unknown) {
      if (stopped) return;
      stopped = true;
      clearTimeout(handshake);
      signal.removeEventListener('abort', abort);
      pending.clear();
      lines.close();
      void close(true).then(() => reject(signal.aborted ? signal.reason : error), reject);
    }
    function abort() { stop(signal.reason); }
    function send(frame: unknown) {
      child.stdin.write(`${JSON.stringify(frame)}\n`);
    }
    let stage = 'initialize';
    function configure(subtype: string, fields = {}) {
      stage = subtype;
      send({ type: 'control_request', request_id: subtype, request: { subtype, ...fields } });
    }
    function submit() {
      clearTimeout(handshake);
      submitted = true;
      const content: unknown[] = turn.images.map(({ mime, data }) => ({ type: 'image', source: { type: 'base64', media_type: mime, data } }));
      if (turn.prompt) content.push({ type: 'text', text: turn.prompt });
      send({ type: 'user', message: { role: 'user', content } });
    }
    async function permission(id: string, request: unknown) {
      if (pending.has(id)) throw new Error('Duplicate Claude Code request');
      pending.add(id);
      let response: Record<string, unknown> = { behavior: 'deny', message: 'Permission denied' };
      if (isRecord(request) && request.subtype === 'can_use_tool' && typeof request.tool_name === 'string' && isRecord(request.input)) {
        const description = `${request.tool_name} ${JSON.stringify(request.input)}`;
        try {
          if (await turn.approve(id, description) === true) response = { behavior: 'allow', updatedInput: request.input };
        } catch { /* An unavailable permission handler cannot grant access. */ }
      }
      if (pending.delete(id) && !stopped && !done) {
        send({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
      }
    }
    function receive(frame: Record<string, unknown>) {
      if (!submitted && server) {
        if (frame.type === 'result') throw new Error('Claude Code initialization failed');
        if (frame.type !== 'control_response') return;
        const reply = frame.response;
        if (!isRecord(reply) || reply.request_id !== stage || reply.subtype !== 'success' || !isRecord(reply.response)) {
          throw new Error('Claude Code MCP configuration failed');
        }
        // Only the control pipe carries the bridge credentials. Confirm discovery before sending user data.
        const { name, ...config } = server;
        if (stage === 'initialize') return configure('mcp_set_servers', { servers: { [name]: { type: 'stdio', ...config } } });
        if (stage === 'mcp_set_servers') return configure('mcp_status');
        const servers = reply.response.mcpServers;
        const entry = Array.isArray(servers) && servers.find(s => isRecord(s) && s.name === name);
        const catalog = isRecord(entry) && entry.status === 'connected' && entry.tools;
        if (!Array.isArray(catalog) || turn.extensions?.tools.some(tool => !catalog.some(t => isRecord(t) && t.name === tool.name))) {
          throw new Error('Claude Code did not register the requested tools');
        }
        return submit();
      }
      if (!submitted && resume) {
        if (frame.type === 'result') {
          if (frame.subtype === 'error_during_execution' && Array.isArray(frame.errors) &&
            frame.errors.length === 1 && frame.errors[0] === `No conversation found with session ID: ${resume}`) {
            throw new ResumeUnavailable();
          }
          throw new Error('Claude Code initialization failed');
        }
        if (frame.type === 'control_response' && isRecord(frame.response) && frame.response.request_id === 'resume-init') {
          if (frame.response.subtype !== 'success') throw new Error('Claude Code initialization failed');
          submit();
        }
        return;
      }
      if (frame.type === 'control_request' && typeof frame.request_id === 'string') {
        void permission(frame.request_id, frame.request).catch(stop);
      } else if (frame.type === 'control_cancel_request' && typeof frame.request_id === 'string') {
        pending.delete(frame.request_id);
      } else if (frame.type === 'system' && frame.subtype === 'init' && typeof frame.session_id === 'string') {
        session = frame.session_id;
      } else if (frame.type === 'stream_event' && !frame.parent_tool_use_id && isRecord(frame.event)) {
        const { type, delta } = frame.event;
        if (type === 'message_start' || type === 'content_block_start') streamed = 0;
        if (type === 'content_block_delta' && isRecord(delta) && delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
          streamed += delta.text.length;
          hasText = true;
          turn.onText(delta.text);
        }
      } else if ((frame.type === 'assistant' || frame.type === 'user') && isRecord(frame.message) && Array.isArray(frame.message.content)) {
        if (frame.type === 'assistant' && frame.error) throw new Error('Claude Code model request failed');
        for (const block of frame.message.content) {
          if (!isRecord(block)) continue;
          if (frame.type === 'assistant' && block.type === 'text' && !frame.parent_tool_use_id && typeof block.text === 'string') {
            // Claude echoes each completed block before content_block_stop.
            const tail = block.text.slice(streamed);
            streamed = 0;
            if (tail) { hasText = true; turn.onText(tail); }
          } else if (frame.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
            tools.set(block.id, block.name);
            turn.onTool(block.id, block.name, 'running', JSON.stringify(block.input ?? {}));
          } else if (frame.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
            const name = tools.get(block.tool_use_id);
            if (name) {
              tools.delete(block.tool_use_id);
              if (!block.is_error && Array.isArray(block.content)) {
                for (const item of block.content) {
                  if (isRecord(item) && item.type === 'image' && isRecord(item.source) && item.source.type === 'base64' &&
                    typeof item.source.media_type === 'string' && typeof item.source.data === 'string') {
                    turn.onImage?.(item.source.media_type, item.source.data);
                  }
                }
              }
              turn.onTool(block.tool_use_id, name, block.is_error ? 'error' : 'completed', resultText(block.content));
            }
          }
        }
      } else if (frame.type === 'result') {
        if (frame.is_error || frame.subtype !== 'success' || (server && !session)) throw new Error('Claude Code turn failed');
        if (!hasText && typeof frame.result === 'string' && frame.result) turn.onText(frame.result);
        if (typeof frame.session_id === 'string') session = frame.session_id;
        done = true;
        pending.clear();
        void close();
      }
    }
    child.once('error', stop);
    child.stdin.on('error', stop);
    child.stdout.on('error', stop);
    lines.on('error', stop);
    lines.on('line', line => {
      if (stopped || done || !line.trim()) return;
      let frame: unknown;
      try { frame = JSON.parse(line); } catch { return stop(new Error('Invalid Claude Code JSON')); }
      if (!isRecord(frame)) return stop(new Error('Invalid Claude Code frame'));
      try { receive(frame); } catch (error) { stop(error); }
    });
    child.once('close', code => {
      clearTimeout(handshake);
      signal.removeEventListener('abort', abort);
      if (stopped) return;
      stopped = true;
      pending.clear();
      if (!done || code !== 0) reject(new Error(`Claude Code exited without success (${code})`));
      else resolve(turn.extensions ? {} : { resume: session });
    });
    signal.addEventListener('abort', abort, { once: true });
    if (server) {
      handshake = setTimeout(() => stop(new Error('Claude Code initialization timed out')), 30_000);
      configure('initialize');
    } else if (resume) {
      // Keep the user frame off the pipe until --resume has loaded the conversation.
      handshake = setTimeout(() => stop(new Error('Claude Code initialization timed out')), 30_000);
      send({ type: 'control_request', request_id: 'resume-init', request: { subtype: 'initialize' } });
    } else submit();
  });
}
