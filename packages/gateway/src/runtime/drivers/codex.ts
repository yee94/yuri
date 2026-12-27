import { INTERRUPT_GRACE_MS, spawnAgentProcess } from './acp.ts';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { isRecord } from '../../core/values.ts';
import { withPrivateAgent } from '../../plugins/private-agent.ts';
import { ResumeUnavailable, type AgentTurn, type RunTurn } from '../agent-turn.ts';

type Fields = Record<string, unknown>;
const tools = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall',
  'collabAgentToolCall', 'webSearch', 'imageView', 'imageGeneration', 'sleep']);

function toolDetail(item: Fields): string {
  if (Array.isArray(item.changes)) return item.changes.filter(isRecord).map(change => change.path).join('\n');
  if (typeof item.tool === 'string') return [item.server, item.tool].filter(Boolean).join('/');
  return String(item.command ?? item.query ?? item.path ?? '');
}

async function approval(turn: AgentTurn, method: string, p: Fields, detail: string, active: boolean) {
  const permissions = method === 'item/permissions/requestApproval';
  const command = method === 'item/commandExecution/requestApproval';
  if (!permissions && !command && method !== 'item/fileChange/requestApproval') {
    return { error: { code: -32601, message: 'Unsupported Codex request' } };
  }
  const action = permissions ? p.permissions : command ? p.command ?? p.networkApprovalContext : detail;
  const description = [method, p.cwd, typeof action === 'string' ? action : JSON.stringify(action),
    p.grantRoot, p.reason, JSON.stringify(p.additionalPermissions), p.command && JSON.stringify(p.networkApprovalContext)]
    .filter(Boolean).join('\n');
  const choices = Array.isArray(p.availableDecisions) ? p.availableDecisions : undefined;
  let accepted = false;
  if (active && action && (!choices || choices.includes('accept'))) {
    try {
      accepted = await turn.approve(randomUUID(), description) === true;
    } catch {
      // A disconnected or failed reviewer grants nothing.
    }
  }
  if (permissions) return { result: { permissions: accepted ? p.permissions : {}, scope: 'turn' } };
  return { result: { decision: accepted ? 'accept' : choices && !choices.includes('decline') ? 'cancel' : 'decline' } };
}

async function dynamicTool(turn: AgentTurn, p: Fields, active: boolean) {
  const ext = turn.extensions;
  if (active && ext && !ext.signal.aborted && p.namespace == null && typeof p.callId === 'string' && p.callId &&
      typeof p.tool === 'string' && ext.tools.some(tool => tool.name === p.tool) && isRecord(p.arguments)) {
    try {
      const value = await ext.call(p.callId, p.tool, p.arguments);
      const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
      return { result: { success: true, contentItems: [{ type: 'inputText', text }] } };
    } catch { /* Do not forward host errors to the model. */ }
  }
  return { result: { success: false, contentItems: [{ type: 'inputText', text: 'Tool call failed' }] } };
}

export const runCodex: RunTurn = async turn => {
  if (!turn.extensions) return runServer(turn);
  if (turn.extensions.system) throw new Error('Codex does not support appending system instructions');
  const signal = AbortSignal.any([turn.signal, turn.extensions.signal]);
  return withPrivateAgent('codex', signal, env => runServer({ ...turn, signal, resume: undefined }, env));
};

const runServer = (turn: AgentTurn, isolatedEnv?: Record<string, string>): ReturnType<RunTurn> => new Promise((resolve, reject) => {
  const { signal } = turn;
  signal.throwIfAborted();
  const { extensions } = turn;
  const args = ['app-server'];
  // Both stores must stay under the private CODEX_HOME, including on keychain-enabled hosts.
  if (extensions) args.push('-c', 'cli_auth_credentials_store="file"', '-c', 'mcp_oauth_credentials_store="file"');
  const { child, close } = spawnAgentProcess({ command: 'codex', args, isolatedEnv }, turn.directory);
  const lines = createInterface({ input: child.stdout });
  const streamed = new Set<string>();
  const running = new Map<string, { name: string; detail: string }>();
  const pending = new Map<string | number, Promise<unknown>>();
  let threadId = '';
  let resuming = false;
  let turnId = '';
  let done = false;
  let interruptTimer: ReturnType<typeof setTimeout> | undefined;

  function send(frame: Fields) {
    if (!done) child.stdin.write(JSON.stringify(frame) + '\n');
  }
  function finish(error?: unknown) {
    if (done) return;
    done = true;
    clearTimeout(interruptTimer);
    lines.close();
    pending.clear();
    const closed = close(signal.aborted || error !== undefined);
    try {
      for (const [id, tool] of running) turn.onTool(id, tool.name, 'error', tool.detail);
    } catch (cause) {
      error ??= cause;
    }
    void closed.then(() => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) reject(signal.reason);
      else if (error !== undefined) reject(error);
      else resolve(extensions ? {} : { resume: threadId });
    }, reject);
  }
  function abort() {
    if (done) return void close(true);
    if (!turnId) return finish();
    send({ id: 4, method: 'turn/interrupt', params: { threadId, turnId } });
    if (!INTERRUPT_GRACE_MS) return finish();
    interruptTimer = setTimeout(finish, INTERRUPT_GRACE_MS);
  }

  function response(id: unknown, result: Fields) {
    if (id === 1 && !threadId && !resuming) {
      send({ method: 'initialized' });
      resuming = !!turn.resume;
      send({ id: 2, method: turn.resume ? 'thread/resume' : 'thread/start', params: {
        ...(turn.resume ? { threadId: turn.resume, excludeTurns: true } : {}),
        ...(extensions && {
          ephemeral: true,
          developerInstructions: extensions.developer || undefined,
          dynamicTools: extensions.tools.map(({ name, description, inputSchema }) => ({ type: 'function', name, description, inputSchema })),
        }),
        cwd: turn.directory, model: turn.model, sandbox: 'read-only', approvalPolicy: 'untrusted', approvalsReviewer: 'user',
      } });
    } else if (id === 2 && !threadId) {
      resuming = false;
      if (!isRecord(result.thread) || typeof result.thread.id !== 'string' || !result.thread.id ||
          (turn.resume && result.thread.id !== turn.resume)) throw new Error('Invalid Codex thread');
      if (result.approvalPolicy !== 'untrusted' || result.approvalsReviewer !== 'user' ||
          !isRecord(result.sandbox) || result.sandbox.type !== 'readOnly' || result.sandbox.networkAccess === true) {
        throw new Error('Unsafe Codex approval policy');
      }
      if (extensions && result.thread.ephemeral !== true) throw new Error('Codex did not create an ephemeral thread');
      threadId = result.thread.id;
      send({ id: 3, method: 'turn/start', params: { threadId, input: [
        { type: 'text', text: turn.prompt, text_elements: [] },
        ...turn.images.map(({ mime, data }) => ({ type: 'image', url: `data:${mime};base64,${data}` })),
      ] } });
    } else if (id === 3) {
      if (!isRecord(result.turn) || typeof result.turn.id !== 'string' || !result.turn.id) throw new Error('Invalid Codex turn');
      turnId = result.turn.id;
    }
  }

  function receive(frame: Fields) {
    const { method, id, error, result } = frame;
    if (typeof method !== 'string') {
      if (isRecord(error)) {
        if (id === 2 && resuming && (error.code === -32601 ||
          error.message === `no rollout found for thread id ${turn.resume}` || error.message === `thread not found: ${turn.resume}`)) {
          throw new ResumeUnavailable();
        }
        throw new Error(String(error.message ?? 'Codex request failed'));
      }
      if (!isRecord(result)) throw new Error('Invalid Codex response');
      response(id, result);
      return;
    }
    const p = isRecord(frame.params) ? frame.params : {};
    const active = !!turnId && p.threadId === threadId && p.turnId === turnId;
    if (id !== undefined) {
      // Keep reading while the user decides, including interruption and server exit.
      if (signal.aborted) return;
      if ((typeof id !== 'number' && typeof id !== 'string') || pending.has(id)) throw new Error('Invalid Codex request ID');
      const file = running.get(String(p.itemId));
      const detail = file?.name === 'fileChange' ? file.detail : '';
      const review = extensions && method === 'item/tool/call' ? dynamicTool(turn, p, active) : approval(turn, method, p, detail, active);
      pending.set(id, review);
      void review.then(reply => {
        if (pending.get(id) !== review || signal.aborted) return;
        pending.delete(id);
        send({ id, ...reply });
      }).catch(finish);
      return;
    }
    if (!threadId || p.threadId !== threadId) return;
    if (method === 'serverRequest/resolved' && (typeof p.requestId === 'number' || typeof p.requestId === 'string')) {
      pending.delete(p.requestId);
    }
    if (method === 'turn/completed' && isRecord(p.turn) && turnId && p.turn.id === turnId) {
      if (p.turn.status === 'completed') return finish();
      throw new Error(isRecord(p.turn.error) ? String(p.turn.error.message) : `Codex turn ${p.turn.status}`);
    }
    if (!active || signal.aborted) return;
    if (method === 'item/agentMessage/delta' && typeof p.itemId === 'string' && typeof p.delta === 'string' && p.delta) {
      streamed.add(p.itemId);
      turn.onText(p.delta);
    }
    if (method !== 'item/started' && method !== 'item/completed') return;
    const item = p.item;
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.type !== 'string') return;
    const completed = method === 'item/completed';
    if (completed && item.type === 'imageGeneration' && item.status === 'completed' && typeof item.result === 'string') {
      const mime = item.result.startsWith('/9j/') ? 'image/jpeg' : item.result.startsWith('UklGR') ? 'image/webp' : 'image/png';
      turn.onImage?.(mime, item.result);
    }
    if (item.type === 'agentMessage' && completed && !streamed.has(item.id) && typeof item.text === 'string') {
      turn.onText(item.text);
    }
    if (!tools.has(item.type)) return;
    const detail = toolDetail(item) || running.get(item.id)?.detail || '';
    if (completed) running.delete(item.id);
    else running.set(item.id, { name: item.type, detail });
    const failed = item.status === 'failed' || item.status === 'declined' || item.success === false ||
      (typeof item.exitCode === 'number' && item.exitCode !== 0);
    const output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : '';
    turn.onTool(item.id, item.type, completed ? failed ? 'error' : 'completed' : 'running', output || detail);
  }

  child.once('error', finish);
  child.stdin.on('error', finish);
  child.stdout.on('error', finish);
  lines.on('error', finish);
  child.once('close', code => finish(new Error(`Codex exited before turn completion (${code})`)));
  lines.on('line', line => {
    if (done || !line.trim()) return;
    try {
      receive(JSON.parse(line));
    } catch (error) {
      finish(error);
    }
  });
  signal.addEventListener('abort', abort, { once: true });
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'yuri', version: '1' },
    ...(extensions && { capabilities: { experimentalApi: true } }),
  } });
});
