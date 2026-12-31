import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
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
import type { ProviderTransport } from '../../domains/swarm/provider/index.ts';
import { runtimeError, sessionEvents, type ProviderTransportCapability } from './shared.ts';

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
  readonly close: () => void;
}

export interface AcpCommand {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  /** True only when the external ACP command accepts an isolated per-process Y6 provider endpoint. */
  readonly isolatedProviderTransport?: boolean;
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
  readonly providerTransport?: ProviderTransport;
}

const MAX_LINE_BYTES = 16 * 1024 * 1024;

function spawnTransport(command: AcpCommand, cwd: string | undefined): AcpTransport {
  const child = spawn(command.command, [...(command.args ?? [])], {
    cwd,
    env: { ...process.env, ...command.env },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  child.stdin.on('error', () => {});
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
    close: () => {
      child.kill();
    },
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
  readonly transport: AcpTransport;
  readonly sessions: Map<string, AcpSession>;
  readonly permissions: Map<string, PendingPermission>;
  readonly request: (method: string, params: unknown, timeoutMs?: number) => Promise<Record<string, unknown>>;
  readonly send: (message: Record<string, unknown>) => void;
  initialized: Promise<unknown>;
}

export class AcpRuntimeDriver implements AgentRuntimeDriver {
  readonly kind = 'acp' as const;
  private readonly connections = new Map<string, AcpConnection>();

  constructor(private readonly options: AcpDriverOptions) {
    this.options.providerTransport?.reportCapabilityGap({
      runtimeKind: this.kind,
      reason: 'external_cli_transport_not_isolatable',
      message:
        'External ACP CLI runtime does not expose an isolated Y6 provider transport hook by default; Yuri never injects global proxy or system VPN.',
    });
  }

  readonly capabilities = () => ACP_CAPABILITIES;

  readonly providerTransportCapability = (instance?: RuntimeInstance): ProviderTransportCapability => {
    const command = instance ? this.options.resolveCommand?.(instance) : null;
    if (this.options.providerTransport && command?.isolatedProviderTransport === true) {
      return { supported: true, mode: 'isolated-loopback', isolated: true };
    }
    return {
      supported: false,
      mode: 'unsupported',
      isolated: false,
      reason: 'external_cli_transport_not_isolatable',
    };
  };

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

    let nextId = 0;
    let buffer = '';
    const waiting = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
    const send = (message: Record<string, unknown>) => transport.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    const connection: AcpConnection = {
      transport,
      send,
      sessions: new Map(),
      permissions: new Map(),
      initialized: Promise.resolve(),
      request: (method, params, timeoutMs) =>
        new Promise((resolve, reject) => {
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
      while (newline >= 0) {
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
          this.receive(instance.id, connection, message.method, message);
          continue;
        }
        const pending = typeof message.id === 'number' ? waiting.get(message.id) : undefined;
        if (!pending) continue;
        waiting.delete(message.id as number);
        if (isRecord(message.error)) pending.reject(new Error(String(message.error.message ?? 'ACP request failed')));
        else pending.resolve(isRecord(message.result) ? message.result : {});
      }
      if (buffer.length > MAX_LINE_BYTES) transport.close();
    });

    transport.onClose(() => {
      if (this.connections.get(instance.id) === connection) this.connections.delete(instance.id);
      for (const pending of waiting.values()) pending.reject(new Error('ACP agent exited'));
      waiting.clear();
      connection.permissions.clear();
    });

    this.connections.set(instance.id, connection);
    connection.initialized = connection.request(
      'initialize',
      { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
      this.options.requestTimeoutMs ?? 30_000,
    );
    connection.initialized.catch(() => {
      if (this.connections.get(instance.id) === connection) this.connections.delete(instance.id);
      transport.close();
    });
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
    Effect.sync(() => {
      const connection = this.connections.get(instance.id);
      this.connections.delete(instance.id);
      connection?.transport.close();
    });
}
