import { Effect } from 'effect';
import type { CanonicalEventBusService } from '../../core/event-bus.ts';
import type { AgentRuntimeDriver, RuntimeInstance } from '../../core/types.ts';
import { isRecord } from '../../core/values.ts';
import { ResumeUnavailable } from '../agent-turn.ts';
import { turnAttachment } from '../agent-attachments.ts';
import type { TurnContext, TurnExecutor } from './builtin-engine.ts';

type Row = Record<string, unknown>;
type Call = (path: string, method?: string, body?: Row) => Promise<Response>;

export function serviceWorkerParent(session: unknown) {
  const metadata = isRecord(session) && session.metadata;
  const yuri = isRecord(metadata) && metadata.yuri;
  const worker = isRecord(yuri) && yuri.worker;
  return isRecord(worker) && worker.kind === 'engine-return' && typeof worker.parentSessionID === 'string'
    ? worker.parentSessionID : undefined;
}

async function checked(response: Response) {
  if (!response.ok) {
    void response.body?.cancel();
    throw new Error(`OpenCode service request failed (${response.status})`);
  }
  return response;
}

async function payload(response: Response) {
  const value: unknown = await (await checked(response)).json();
  if (!isRecord(value) || value.partial) throw new Error('Incomplete OpenCode response');
  return value;
}

async function openWorker(ctx: TurnContext, call: Call) {
  const { agent, model, location, id: parentSessionID } = ctx.session;
  if (ctx.resume && (ctx.resume === parentSessionID || !/^ses_[\w-]+$/.test(ctx.resume))) throw new ResumeUnavailable();
  const response = ctx.resume ? await call(`/api/session/${ctx.resume}`) : await call('/api/session', 'POST', {
    agent, model, location, metadata: { yuri: { worker: { kind: 'engine-return', parentSessionID } } },
  });
  if (ctx.resume && response.status === 404) {
    void response.body?.cancel();
    throw new ResumeUnavailable();
  }
  const { data } = await payload(response);
  if (!isRecord(data) || typeof data.id !== 'string' || !/^ses_[\w-]+$/.test(data.id) || data.id === parentSessionID ||
      (ctx.resume && data.id !== ctx.resume) || serviceWorkerParent(data) !== parentSessionID ||
      !isRecord(data.location) || data.location.directory !== location.directory ||
      (agent && data.agent !== agent) || (model && (!isRecord(data.model) || data.model.providerID !== model.providerID ||
        data.model.id !== model.id || (model.variant !== undefined && data.model.variant !== model.variant)))) {
    if (ctx.resume) throw new ResumeUnavailable();
    throw new Error('OpenCode service did not confirm the worker session');
  }
  return data.id;
}

// Stop at this admission, even if an older turn also has a completed assistant message.
async function readTurn(call: Call, base: string, messageID: string) {
  const messages: Row[] = [];
  const seen = new Set<string>();
  let query = 'order=desc';
  for (;;) {
    const page = await payload(await call(`${base}/message?limit=50&${query}`));
    if (!Array.isArray(page.data)) throw new Error('Invalid OpenCode message page');
    for (const message of page.data) {
      if (!isRecord(message)) throw new Error('Invalid OpenCode message');
      if (message.type === 'user') {
        if (message.id !== messageID) throw new Error('OpenCode worker received a different prompt');
        return messages.reverse();
      }
      if (message.type === 'idle' && message.outcome !== 'succeeded') throw new Error('OpenCode worker did not complete');
      if (message.type === 'assistant') messages.push(message);
    }
    const next = isRecord(page.cursor) && page.cursor.next;
    if (typeof next !== 'string' || !next || seen.has(next)) throw new Error('OpenCode admission missing from worker history');
    seen.add(next);
    query = `cursor=${encodeURIComponent(next)}`;
  }
}

function bridge(ctx: TurnContext, worker: string, call: Call, bus: CanonicalEventBusService, instanceId: string, fail: (error: unknown) => void) {
  const base = `/api/session/${worker}`;
  const requests = new Set<string>();
  const tools = new Map<string, { name: string; input: Row }>();
  let closed = false;
  let streamed = '';
  let output = Promise.resolve();
  const enqueue = (emit: () => Promise<void>) => {
    output = output.then(emit);
    void output.catch(fail);
  };
  const ask = async (kind: 'permission' | 'form', row: Row) => {
    const { id, sessionID, ...fields } = row;
    if (closed || sessionID !== worker || typeof id !== 'string' || !id || requests.has(id)) return;
    requests.add(id);
    const answer = await ctx.ask(kind === 'form' ? 'question' : 'permission', fields);
    if (closed || ctx.signal.aborted) return;
    const path = `${base}/${kind}/${encodeURIComponent(id)}`;
    const cancel = kind === 'form' && answer.cancelled === true;
    const reply = cancel ? await call(path, 'DELETE') : await call(`${path}/reply`, 'POST', answer);
    if (reply.status !== 404) await checked(reply);
    void reply.body?.cancel();
  };
  const unsubscribe = bus.onEvent?.(event => {
    if (closed || event.instanceId !== instanceId) return;
    const data = event.properties;
    if (event.type === 'form.created' && isRecord(data.form)) {
      void ask('form', data.form).catch(fail);
      return;
    }
    if (event.sessionId !== worker) return;
    if (event.type === 'permission.asked') void ask('permission', data).catch(fail);
    if (event.type === 'session.text.delta' || (event.type === 'message.part.delta' && data.field === 'text')) {
      const delta = data.delta;
      if (typeof delta === 'string' && delta) {
        streamed += delta;
        enqueue(() => ctx.emitText(delta));
      }
    }
    const id = data.id;
    if (typeof id !== 'string' || !event.type.startsWith('session.tool.')) return;
    if (event.type === 'session.tool.input.started' && typeof data.name === 'string') tools.set(id, { name: data.name, input: {} });
    const tool = tools.get(id);
    if (!tool) return;
    if (event.type === 'session.tool.called' && isRecord(data.input)) tool.input = data.input;
    const state: Row = { status: 'running', input: tool.input };
    if (event.type === 'session.tool.success' || event.type === 'session.tool.failed') {
      state.status = event.type === 'session.tool.success' ? 'completed' : 'error';
      state.content = data.content;
      if (data.error) state.error = data.error;
      tools.delete(id);
    } else if (event.type !== 'session.tool.called' && event.type !== 'session.tool.input.started') return;
    enqueue(() => ctx.emitTool({ type: 'tool', id, name: tool.name, state }));
  });
  // A service reconnect can lose a non-durable permission or form event. Only inspect this worker.
  const recover = async (kind: 'permission' | 'form') => {
    const { data } = await payload(await call(`${base}/${kind}`));
    if (Array.isArray(data)) for (const row of data) if (isRecord(row)) void ask(kind, row).catch(fail);
  };
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    timer = setTimeout(() => {
      void Promise.allSettled([recover('permission'), recover('form')]).then(() => { if (!closed) schedule(); });
    }, 3000);
  };
  schedule();
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    unsubscribe?.();
  };
  return {
    close,
    finish: async (messages: Row[]) => {
      close();
      await output;
      if (!messages.length) throw new Error('OpenCode returned no assistant message');
      let text = '';
      for (const message of messages) {
        if (message.error || message.finish === 'error') throw new Error('OpenCode assistant failed');
        for (const file of Array.isArray(message.files) ? message.files : []) {
          if (!isRecord(file)) continue;
          const { data, mime } = await turnAttachment(file, ctx.dataDir);
          if (data && /^image\/(png|jpeg|gif|webp)$/i.test(mime)) ctx.emitImage(mime, data);
        }
        for (const part of Array.isArray(message.content) ? message.content : []) {
          if (part.type === 'text' && typeof part.text === 'string') {
            text += part.text;
            if (text.length > streamed.length && text.startsWith(streamed)) {
              await ctx.emitText(text.slice(streamed.length));
              streamed = text;
            }
          } else if (part.type === 'tool' && typeof part.id === 'string' && typeof part.name === 'string' && isRecord(part.state)) {
            await ctx.emitTool({ type: 'tool', id: part.id, name: part.name, state: part.state });
          }
        }
      }
      if (streamed !== text) throw new Error('OpenCode stream differs from saved answer');
    },
  };
}

/** Bypass the routing driver: an adopted session is never the target of an upstream write. */
export function createServiceTurns(driver: AgentRuntimeDriver, instance: () => RuntimeInstance | undefined, bus: CanonicalEventBusService) {
  const active = new Set<string>();
  const execute: TurnExecutor = async ctx => {
    let stage = 'OPEN';
    const runtime = instance();
    if (!runtime || runtime.driverKind !== driver.kind) throw new Error('OpenCode runtime unavailable');
    const controller = new AbortController();
    const signal = AbortSignal.any([ctx.signal, controller.signal]);
    const request = (path: string, method: string, body: Row | undefined, signal: AbortSignal) => {
      signal.throwIfAborted();
      const req = new Request(`http://runtime.invalid${path}`, { method, signal,
        ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      return Effect.runPromise(driver.handleRequest(runtime, req, path), { signal });
    };
    const call: Call = (path, method = 'GET', body) => request(path, method, body, signal);
    const failure = (error: unknown) => {
      if (error instanceof ResumeUnavailable || ctx.signal.aborted) throw error;
      const reason = error instanceof Error ? error : new Error('OpenCode service failed');
      throw Object.assign(reason, { type: `OPENCODE_SERVICE_${stage}_FAILED` });
    };
    const worker = await openWorker(ctx, call).catch(failure);
    if (active.has(worker)) throw new Error('OpenCode worker is already running');
    active.add(worker);
    const base = `/api/session/${worker}`;
    const stream = bridge(ctx, worker, call, bus, runtime.id, error => controller.abort(error));
    let submitted = false;
    let settled = false;
    try {
      signal.throwIfAborted();
      stage = 'PROMPT';
      submitted = true;
      // The local engine deduplicates client IDs. Let the service issue its own native message ID;
      // an ambiguous admission must never cause a second prompt or a fresh worker retry.
      const admission = await payload(await call(`${base}/prompt`, 'POST', {
        text: ctx.prompt.text ?? '', files: ctx.prompt.files,
      }));
      if (!isRecord(admission.data) || typeof admission.data.id !== 'string' || !admission.data.id ||
          (admission.data.sessionID !== undefined && admission.data.sessionID !== worker)) throw new Error('Invalid OpenCode admission');
      stage = 'WAIT';
      await checked(await call(`/api/experimental/session/${worker}/wait`, 'POST'));
      settled = true;
      stage = 'HISTORY';
      const messages = await readTurn(call, base, admission.data.id);
      stage = 'OUTPUT';
      await stream.finish(messages);
      signal.throwIfAborted();
      ctx.checkpoint(worker);
    } catch (error) {
      failure(error);
    } finally {
      stream.close();
      controller.abort();
      try {
        if (submitted && !settled) {
          const interrupted = await request(`${base}/interrupt`, 'POST', undefined, AbortSignal.timeout(5000));
          void interrupted.body?.cancel();
        }
      } finally {
        active.delete(worker);
      }
    }
  };
  return { execute, isWorker: (id: string) => active.has(id) };
}
