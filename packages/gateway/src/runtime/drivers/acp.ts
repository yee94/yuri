import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { join } from 'node:path';
import { Effect } from 'effect';
import type { CanonicalEventBusService, PublishEventInput } from '../../core/event-bus.ts';
import type { GatewayError } from '../../core/errors.ts';
import { isRecord } from '../../core/values.ts';
import type {
  AgentRuntimeDriver,
  OpenSessionSpec,
  RuntimeCapabilities,
  RuntimeInstance,
  RuntimeSessionHandle,
} from '../../core/types.ts';
import { runtimeError, sessionEvents } from './shared.ts';
import { buildSharedServiceEnv } from './opencode-shared-service.ts';
import { resolveTerminalCommand } from './terminal-command.ts';
import { privateAgentProcesses } from '../../plugins/private-agent.ts';

export const ACP_CAPABILITIES: RuntimeCapabilities = Object.freeze({
  sessions: true,
  streaming: true,
  fork: false,
  rewind: false,
  midTurnSteer: false,
  subagents: false,
  structuredQuestions: false,
  approvals: true,
  nativeTools: true,
  guiPlugins: false,
  pty: false,
  builtinInProcess: false,
  extensionPassThrough: false,
});

/** NDJSON line transport to one ACP agent. */
export interface AcpTransport {
  readonly write: (line: string) => void;
  readonly onData: (listener: (chunk: string) => void) => void;
  readonly onClose: (listener: () => void) => void;
  readonly close: (cancelled?: boolean) => void | Promise<void>;
}

export interface AcpCommand {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  /** Complete replacement. Never overlay the native profile or command.env. */
  readonly isolatedEnv?: Readonly<Record<string, string>>;
}

export interface AcpDriverOptions {
  readonly bus: CanonicalEventBusService;
  /**
   * Host-owned launch configuration. Commands are never read from the instance record,
   * which can be registered over HTTP.
   */
  readonly resolveCommand?: (instance: RuntimeInstance) => AcpCommand | null;
  readonly connect?: (instance: RuntimeInstance) => AcpTransport;
  readonly requestTimeoutMs?: number;
}

const MAX_LINE_BYTES = 16 * 1024 * 1024;

// Give the protocol interrupt a chance to flush. Windows needs a live parent for /T.
export const INTERRUPT_GRACE_MS = process.platform === 'win32' ? 0 : 100;

export class AcpRequestError extends Error {
  constructor(readonly code: unknown, message: string, readonly data: unknown) {
    super(message);
  }
}

function nativeAgentEnv(command: AcpCommand, windows: boolean) {
  const env = { ...process.env, ...command.env };
  // Apply the service's removals, keeping the configured CLI search path intact.
  const keys = Object.keys(env);
  const overrides = buildSharedServiceEnv(windows ? Object.fromEntries(keys.map(key => [key.toUpperCase(), env[key]])) : env);
  for (const key of keys) {
    const name = windows ? key.toUpperCase() : key;
    if (Object.hasOwn(overrides, name) && overrides[name] === undefined) delete env[key];
  }
  return env;
}

// All stdio drivers own one CLI process tree. A leader can exit before its tools,
// including tools which inherited stdout and would otherwise prevent `close`.
export function spawnAgentProcess(command: AcpCommand, cwd: string | undefined) {
  const windows = process.platform === 'win32';
  const children = privateAgentProcesses(command.isolatedEnv);
  // Node otherwise propagates the host coverage directory even with a replacement env.
  const env = command.isolatedEnv === undefined ? nativeAgentEnv(command, windows)
    : { NODE_V8_COVERAGE: '', ...command.isolatedEnv };
  const launch = resolveTerminalCommand(command.command, command.args ?? [], env);
  if (!launch) throw new Error('No supported terminal executable found');
  const child = spawn(launch.command, launch.args, {
    cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: !windows, shell: false,
  });
  const pid = child.pid;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closing = false;
  let exited = false;
  let tree: Promise<void> | undefined;
  function killTree() {
    if (!pid || pid <= 1 || tree) return;
    if (!windows) {
      try { process.kill(-pid, 'SIGKILL'); } catch { if (!exited) child.kill('SIGKILL'); }
      return;
    }
    if (exited) return;
    // taskkill needs the parent PID while it still exists.
    tree = new Promise<void>(resolve => {
      const killer = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/F', '/T', '/PID', String(pid)], { env, stdio: 'ignore', windowsHide: true });
      const fallback = () => { if (!exited) child.kill('SIGKILL'); };
      const deadline = setTimeout(() => {
        fallback();
        killer.kill('SIGKILL');
        resolve();
      }, 3000);
      killer.once('error', fallback);
      killer.once('close', code => {
        clearTimeout(deadline);
        if (code !== 0) fallback();
        resolve();
      });
    });
  }
  child.once('exit', () => {
    exited = true;
    clearTimeout(timer);
    if (!windows) killTree();
    // After the leader exits, taskkill /T cannot reliably find orphaned writers.
    // Allow buffered frames to drain, then release any pipe held by a descendant
    // outside our control. This deadline never applies to a running generation.
    timer = setTimeout(() => {
      child.stdout.destroy();
      child.stdin.destroy();
    }, 500);
    timer.unref();
  });
  const closed = new Promise<void>(resolve => child.once('close', () => {
    exited = true;
    clearTimeout(timer);
    resolve(tree);
  }));
  function close(cancelled = false) {
    if (!exited && pid && (!closing || cancelled)) {
      closing = true;
      clearTimeout(timer);
      if (cancelled) killTree();
      else {
        child.stdin.end();
        timer = setTimeout(killTree, 1500);
        timer.unref();
      }
    }
    return closed;
  }
  if (children) {
    const stop = () => close(true);
    children.add(stop);
    void closed.then(() => children.delete(stop));
  }
  return { child, close };
}

export function spawnTransport(command: AcpCommand, cwd: string | undefined): AcpTransport {
  const { child, close } = spawnAgentProcess(command, cwd);
  child.stdin.on('error', () => void close(true));
  child.stdout.on('error', () => void close(true));
  child.stdout.setEncoding('utf8');
  return {
    write: (line) => {
      child.stdin.write(line);
    },
    onData: (listener) => {
      child.stdout.on('data', listener);
    },
    onClose: (listener) => {
      child.once('error', listener);
      child.once('close', listener);
    },
    close,
  };
}

interface AcpSession {
  readonly directory: string;
  turn: string | null;
}

interface PendingPermission {
  readonly rpcId: unknown;
  readonly sessionId: string;
  readonly options: Array<{ optionId: string; kind?: string }>;
}

interface AcpConnection {
  readonly sessions: Map<string, AcpSession>;
  readonly permissions: Map<string, PendingPermission>;
  readonly request: (method: string, params: unknown, timeoutMs?: number) => Promise<Record<string, unknown>>;
  readonly send: (message: Record<string, unknown>) => void;
  initialized: Promise<Record<string, unknown>>;
  readonly close: (error?: Error, cancelled?: boolean) => Promise<void>;
}

export class AcpRuntimeDriver implements AgentRuntimeDriver {
  readonly kind = 'acp' as const;
  private readonly connections = new Map<string, AcpConnection>();

  constructor(private readonly options: AcpDriverOptions) {}

  readonly capabilities = () => ACP_CAPABILITIES;

  readonly activeTurns = (instance: RuntimeInstance) =>
    Effect.sync(() =>
      [...(this.connections.get(instance.id)?.sessions.values() ?? [])].filter((session) => session.turn).length,
    );

  readonly probe: AgentRuntimeDriver['probe'] = (instance) => {
    const launchable = Boolean(this.options.connect || this.options.resolveCommand?.(instance));
    if (!launchable) {
      return Effect.succeed({
        available: false,
        ready: false,
        version: null,
        mode: 'unavailable' as const,
        error: 'No ACP command is configured for this instance',
      });
    }
    const connected = this.connections.has(instance.id);
    return Effect.succeed({ available: true, ready: connected, version: instance.version ?? null, mode: 'acp' as const });
  };

  private publish(instanceId: string, input: Omit<PublishEventInput, 'instanceId'>) {
    return Effect.runPromise(this.options.bus.publish({ ...input, instanceId }));
  }

  private connection(instance: RuntimeInstance): AcpConnection {
    const existing = this.connections.get(instance.id);
    if (existing) return existing;

    let transport: AcpTransport;
    if (this.options.connect) {
      transport = this.options.connect(instance);
    } else {
      const command = this.options.resolveCommand?.(instance);
      if (!command) throw new Error('No ACP command is configured for this instance');
      transport = spawnTransport(command, instance.scope.directory);
    }

    const connection = connectAcp(
      transport,
      (client, method, message) => this.receive(instance.id, client, method, message),
      (client) => {
        if (this.connections.get(instance.id) === client) this.connections.delete(instance.id);
      },
      this.options.requestTimeoutMs,
    );
    this.connections.set(instance.id, connection);
    return connection;
  }

  private receive(instanceId: string, connection: AcpConnection, method: string, message: Record<string, unknown>) {
    const params = isRecord(message.params) ? message.params : {};
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const session = connection.sessions.get(sessionId);

    if (method === 'session/request_permission' && message.id !== undefined) {
      if (!session) {
        connection.send({ id: message.id, result: { outcome: { outcome: 'cancelled' } } });
        return;
      }
      const requestId = `per_${crypto.randomBytes(8).toString('hex')}`;
      const options = Array.isArray(params.options) ? (params.options as PendingPermission['options']) : [];
      connection.permissions.set(requestId, { rpcId: message.id, sessionId, options });
      void this.publish(instanceId, {
        type: 'runtime.request.created',
        sessionId,
        directory: session.directory,
        properties: { sessionID: sessionId, requestID: requestId, kind: 'permission', payload: params },
      });
      return;
    }

    if (message.id !== undefined) {
      connection.send({ id: message.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }

    if (method !== 'session/update' || !session || !isRecord(params.update)) return;
    const update = params.update;
    const kind = update.sessionUpdate;
    const base = { sessionId, directory: session.directory };
    const content = isRecord(update.content) ? update.content : {};
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      if (typeof content.text !== 'string') return;
      const type = kind === 'agent_thought_chunk' ? 'reasoning' : 'text';
      void this.publish(instanceId, {
        ...base,
        type: 'message.part.delta',
        properties: {
          sessionID: sessionId,
          messageID: session.turn,
          delta: content.text,
          part: { type },
        },
      });
      return;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const { sessionUpdate: _kind, ...tool } = update;
      void this.publish(instanceId, {
        ...base,
        type: 'message.part.updated',
        properties: { sessionID: sessionId, messageID: session.turn, part: { type: 'tool', ...tool } },
      });
      return;
    }
    void this.publish(instanceId, { ...base, type: 'session.updated', properties: { sessionID: sessionId, update } });
  }

  private async newSession(instance: RuntimeInstance, spec: OpenSessionSpec): Promise<string> {
    const connection = this.connection(instance);
    await connection.initialized;
    const result = await connection.request(
      'session/new',
      { cwd: spec.directory, mcpServers: [] },
      this.options.requestTimeoutMs ?? 30_000,
    );
    if (typeof result.sessionId !== 'string' || !result.sessionId) throw new Error('ACP agent returned no sessionId');
    connection.sessions.set(result.sessionId, { directory: spec.directory, turn: null });
    await this.publish(instance.id, {
      type: 'session.created',
      sessionId: result.sessionId,
      directory: spec.directory,
      properties: { sessionID: result.sessionId, title: spec.title },
    });
    return result.sessionId;
  }

  private lookup(instance: RuntimeInstance, sessionId: string) {
    const connection = this.connections.get(instance.id);
    const session = connection?.sessions.get(sessionId);
    return connection && session ? { connection, session } : null;
  }

  private async startPrompt(instance: RuntimeInstance, sessionId: string, text: string): Promise<string> {
    const found = this.lookup(instance, sessionId);
    if (!found) throw runtimeError(instance.id, 'SESSION_NOT_FOUND', 'ACP session is not available', false);
    const { connection, session } = found;
    if (session.turn) throw runtimeError(instance.id, 'SESSION_BUSY', 'ACP session already has an active turn');
    const messageId = `msg_${crypto.randomBytes(8).toString('hex')}`;
    session.turn = messageId;
    const base = { sessionId, directory: session.directory };
    const properties = { sessionID: sessionId, messageID: messageId };
    await this.publish(instance.id, { ...base, type: 'turn.started', properties });

    const finish = async (type: string, extra: Record<string, unknown> = {}) => {
      session.turn = null;
      await this.publish(instance.id, { ...base, type, properties: { ...properties, ...extra } });
    };
    void connection.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }).then(
      (result) => {
        const stopReason = result.stopReason;
        const type =
          stopReason === 'cancelled' ? 'turn.interrupted' : stopReason === 'refusal' ? 'turn.failed' : 'turn.completed';
        return finish(type, { stopReason });
      },
      (error: unknown) =>
        finish('turn.failed', { error: { message: error instanceof Error ? error.message : 'ACP turn failed' } }),
    );
    return messageId;
  }

  private cancel(instance: RuntimeInstance, sessionId: string): boolean {
    const found = this.lookup(instance, sessionId);
    if (!found?.session.turn) return false;
    const { connection } = found;
    connection.send({ method: 'session/cancel', params: { sessionId } });
    for (const [requestId, pending] of connection.permissions) {
      if (pending.sessionId !== sessionId) continue;
      connection.permissions.delete(requestId);
      connection.send({ id: pending.rpcId, result: { outcome: { outcome: 'cancelled' } } });
    }
    return true;
  }

  private async respond(
    instance: RuntimeInstance,
    sessionId: string,
    requestId: string,
    response: Record<string, unknown>,
  ): Promise<void> {
    const found = this.lookup(instance, sessionId);
    const pending = found?.connection.permissions.get(requestId);
    if (!found || !pending || pending.sessionId !== sessionId) {
      throw runtimeError(instance.id, 'REQUEST_NOT_FOUND', 'Pending request not found', false);
    }
    // Only an explicit allow selects an allow option; anything unrecognised rejects.
    const reply = String(response.reply ?? response.decision ?? '');
    const wanted = reply === 'always' ? 'allow_always' : reply === 'once' || reply === 'approved' ? 'allow_once' : 'reject_once';
    const optionId =
      typeof response.optionId === 'string' && pending.options.some((option) => option.optionId === response.optionId)
        ? response.optionId
        : pending.options.find((option) => option.kind === wanted)?.optionId;
    found.connection.permissions.delete(requestId);
    found.connection.send({
      id: pending.rpcId,
      result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } },
    });
    await this.publish(instance.id, {
      type: 'runtime.request.resolved',
      sessionId,
      directory: found.session.directory,
      properties: { sessionID: sessionId, requestID: requestId },
    });
  }

  private attempt<A>(instance: RuntimeInstance, run: () => Promise<A>): Effect.Effect<A, GatewayError> {
    return Effect.tryPromise({
      try: run,
      catch: (cause) =>
        cause && typeof cause === 'object' && '_tag' in cause
          ? (cause as GatewayError)
          : runtimeError(instance.id, 'ACP_FAILED', cause instanceof Error ? cause.message : 'ACP request failed'),
    });
  }

  readonly openSession: AgentRuntimeDriver['openSession'] = (instance, spec) =>
    Effect.gen({ self: this }, function* () {
      if (spec.sessionId && !this.lookup(instance, spec.sessionId)) {
        return yield* Effect.fail(runtimeError(instance.id, 'SESSION_NOT_FOUND', 'ACP session is not available', false));
      }
      const sessionId = spec.sessionId ?? (yield* this.attempt(instance, () => this.newSession(instance, spec)));
      const handle: RuntimeSessionHandle = {
        instanceId: instance.id,
        sessionId,
        directory: spec.directory,
        events: sessionEvents(this.options.bus, instance.id, sessionId),
        sendPrompt: (input) =>
          this.attempt(instance, async () => {
            const text = input.parts
              .filter((part) => part.type === 'text' && typeof part.text === 'string')
              .map((part) => part.text as string)
              .join('\n');
            return { messageId: await this.startPrompt(instance, sessionId, text), accepted: true };
          }),
        abort: () => Effect.sync(() => void this.cancel(instance, sessionId)),
        respondToRequest: (requestId, response) =>
          this.attempt(instance, () => this.respond(instance, sessionId, requestId, response)),
      };
      return handle;
    });

  readonly handleRequest: AgentRuntimeDriver['handleRequest'] = (instance, request, strippedPath) =>
    this.attempt(instance, async () => {
      const segments = strippedPath.split('?')[0]!.split('/').filter(Boolean);
      const [api, resource, sessionId, action, requestId, verb] = segments;
      const unsupported = () =>
        Response.json(
          { error: 'Operation is not supported by this runtime', code: 'CAPABILITY_UNSUPPORTED' },
          { status: 501 },
        );
      if (api !== 'api' || resource !== 'session') return unsupported();
      if (sessionId === 'active' && request.method === 'GET') {
        const running = [...(this.connections.get(instance.id)?.sessions ?? [])].filter(([, session]) => session.turn);
        return Response.json({ data: Object.fromEntries(running.map(([id]) => [id, { type: 'running' }])) });
      }
      if (request.method !== 'POST') return unsupported();
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (!sessionId) {
        const location = isRecord(body.location) ? body.location : {};
        const directory = typeof location.directory === 'string' ? location.directory : instance.scope.directory;
        if (!directory) return Response.json({ error: 'location.directory is required' }, { status: 400 });
        const id = await this.newSession(instance, { directory });
        return Response.json({ data: { id, location: { directory } } });
      }
      if (!this.lookup(instance, sessionId)) {
        return Response.json({ error: 'Session not found', code: 'SESSION_NOT_FOUND' }, { status: 404 });
      }
      if (action === 'prompt') {
        if (typeof body.text !== 'string') return Response.json({ error: 'text is required' }, { status: 400 });
        const id = await this.startPrompt(instance, sessionId, body.text);
        return Response.json({ data: { id, sessionID: sessionId } });
      }
      if (action === 'interrupt' || action === 'abort') {
        return Response.json({ interrupted: this.cancel(instance, sessionId) });
      }
      if (action === 'permission' && requestId && verb === 'reply') {
        await this.respond(instance, sessionId, requestId, body);
        return new Response(null, { status: 204 });
      }
      return unsupported();
    });

  readonly shutdown = (instance: RuntimeInstance) =>
    Effect.promise(async () => {
      const connection = this.connections.get(instance.id);
      this.connections.delete(instance.id);
      await connection?.close();
    });
}

export function connectAcp(
  transport: AcpTransport,
  receive: (connection: AcpConnection, method: string, message: Record<string, unknown>) => void,
  onClose?: (connection: AcpConnection) => void,
  timeout = 30_000,
): AcpConnection {
  let closed: Error | undefined;
  let closing: Promise<void> | undefined;
  function stop(error: Error) {
    if (closed) return;
    closed = error;
    onClose?.(connection);
    for (const pending of waiting.values()) pending.reject(error);
    waiting.clear();
    connection.permissions.clear();
  }
  let nextId = 0;
  let buffer = '';
  const waiting = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  const send = (message: Record<string, unknown>) => {
    if (!closed) transport.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  const connection: AcpConnection = {
    send,
    sessions: new Map(),
    permissions: new Map(),
    initialized: Promise.resolve({}),
    close: (error = new Error('ACP connection closed'), cancelled = false) => {
      stop(error);
      return closing ??= Promise.resolve(transport.close(cancelled));
    },
    request: (method, params, timeoutMs) =>
      new Promise((resolve, reject) => {
        if (closed) return reject(closed);
        const id = ++nextId;
        const timer = timeoutMs
          ? setTimeout(() => {
              waiting.delete(id);
              reject(new Error(`ACP ${method} timed out`));
            }, timeoutMs)
          : null;
        waiting.set(id, {
          resolve: (value) => {
            if (timer) clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            if (timer) clearTimeout(timer);
            reject(error);
          },
        });
        send({ id, method, params });
      }),
  };

  transport.onData((chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (!closed && newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (!line) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(message)) continue;
      if (typeof message.method === 'string') {
        try {
          receive(connection, message.method, message);
        } catch (error) {
          connection.close(error instanceof Error ? error : new Error('ACP event handler failed'));
        }
        continue;
      }
      const pending = typeof message.id === 'number' ? waiting.get(message.id) : undefined;
      if (!pending) continue;
      waiting.delete(message.id as number);
      if (isRecord(message.error)) pending.reject(new AcpRequestError(message.error.code, String(message.error.message ?? 'ACP request failed'), message.error.data));
      else pending.resolve(isRecord(message.result) ? message.result : {});
    }
    if (buffer.length > MAX_LINE_BYTES) connection.close();
  });

  transport.onClose(() => stop(new Error('ACP agent exited')));
  connection.initialized = connection.request(
    'initialize',
    { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
    timeout,
  );
  connection.initialized.catch(() => connection.close());
  return connection;
}
