import { guard, shake } from 'radashi';
import { Effect, Stream } from 'effect';
import type { CanonicalEventBusService } from '../../core/event-bus.ts';
import type { GatewayError } from '../../core/errors.ts';
import { isSessionGenerateRequest } from '../../core/router.ts';
import type {
  AgentRuntimeDriver,
  CanonicalEvent,
  RuntimeCapabilities,
  RuntimeInstance,
} from '../../core/types.ts';
import type { ProviderTransport } from '../../domains/swarm/provider/index.ts';
import {
  openCodeSessionHandle,
  runtimeError,
  stripHopByHopHeaders,
  type ProviderTransportCapability,
} from './shared.ts';

export const OPENCODE_REMOTE_CAPABILITIES: RuntimeCapabilities = Object.freeze({
  sessions: true,
  streaming: true,
  fork: true,
  rewind: true,
  midTurnSteer: true,
  subagents: true,
  structuredQuestions: true,
  approvals: true,
  nativeTools: true,
  // A remote source is never trusted to ship GUI code into the client.
  guiPlugins: false,
  pty: true,
  builtinInProcess: false,
  extensionPassThrough: true,
});

export interface OpenCodeRemoteDriverOptions {
  readonly bus: CanonicalEventBusService;
  readonly fetch?: typeof fetch;
  readonly probeTimeoutMs?: number;
  readonly providerTransport?: ProviderTransport;
}

const CLIENT_CREDENTIAL_HEADERS = ['authorization', 'cookie', 'origin', 'referer', 'forwarded', 'x-real-ip'];
const CLIENT_CREDENTIAL_QUERY = ['yuri_url_token', 'auth_token'];

/** Caller credentials belong to this gateway; only the instance's own headers go upstream. */
export function remoteRequestHeaders(input: Headers, instance: RuntimeInstance): Headers {
  const headers = stripHopByHopHeaders(input);
  for (const name of [...headers.keys()]) {
    if (CLIENT_CREDENTIAL_HEADERS.includes(name) || name.startsWith('x-forwarded-') || name.startsWith('x-yuri-')) {
      headers.delete(name);
    }
  }
  for (const [name, value] of Object.entries(instance.scope.headers ?? {})) headers.set(name, value);
  return headers;
}

export function remoteEndpoint(instance: RuntimeInstance): URL | null {
  return guard(() => {
    const url = new URL(instance.scope.endpointUrl ?? '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return url;
  }) ?? null;
}

export class OpenCodeRemoteDriver implements AgentRuntimeDriver {
  readonly kind = 'opencode-remote' as const;

  constructor(private readonly options: OpenCodeRemoteDriverOptions) {}

  readonly capabilities = () => OPENCODE_REMOTE_CAPABILITIES;

  readonly providerTransportCapability = (): ProviderTransportCapability => ({
    supported: false,
    mode: 'unsupported',
    isolated: false,
    reason: 'remote_host_owns_provider_transport',
  });

  private get fetch(): typeof fetch {
    return this.options.fetch ?? fetch;
  }

  readonly handleRequest = (
    instance: RuntimeInstance,
    request: Request,
    strippedPath: string,
  ): Effect.Effect<Response, GatewayError> => {
    const endpoint = remoteEndpoint(instance);
    if (!endpoint) {
      return Effect.fail(runtimeError(instance.id, 'REMOTE_ENDPOINT_INVALID', 'Remote endpoint is not valid', false));
    }
    const source = new URL(request.url);
    const target = new URL(endpoint);
    // Assigning `pathname` keeps a `//host` path from replacing the authority.
    target.pathname = `${endpoint.pathname.replace(/\/+$/, '')}${strippedPath.split('?')[0]}`;
    target.search = strippedPath.includes('?') ? strippedPath.slice(strippedPath.indexOf('?')) : source.search;
    for (const name of CLIENT_CREDENTIAL_QUERY) {
      if (target.searchParams.has(name)) target.searchParams.delete(name);
    }

    return Effect.gen({ self: this }, function* () {
      const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
      const upstream = yield* Effect.tryPromise({
        try: (signal) =>
          this.fetch(target, {
            method: request.method,
            headers: remoteRequestHeaders(request.headers, instance),
            ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
            ...(isSessionGenerateRequest(request.method, strippedPath.split('?')[0] ?? '') ? { timeout: false } : {}),
            redirect: 'manual',
            signal: AbortSignal.any([signal, request.signal]),
          } as RequestInit),
        // The cause may embed the endpoint or its credentials.
        catch: () => runtimeError(instance.id, 'REMOTE_UNAVAILABLE', 'Remote runtime is unavailable'),
      });
      if (upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304) {
        return yield* Effect.fail(
          runtimeError(instance.id, 'REMOTE_REDIRECT_REJECTED', 'Remote runtime attempted a redirect', false),
        );
      }
      const headers = stripHopByHopHeaders(upstream.headers);
      headers.delete('set-cookie');
      headers.delete('content-encoding');
      return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
    });
  };

  private getJson(instance: RuntimeInstance, path: string) {
    return Effect.gen({ self: this }, function* () {
      const response = yield* this.handleRequest(instance, new Request(`http://runtime.invalid${path}`), path);
      if (!response.ok) {
        return yield* Effect.fail(
          runtimeError(instance.id, 'RUNTIME_REQUEST_FAILED', `Runtime request failed with status ${response.status}`),
        );
      }
      return yield* Effect.tryPromise({
        try: () => response.json() as Promise<Record<string, unknown>>,
        catch: () => runtimeError(instance.id, 'RUNTIME_INVALID_RESPONSE', 'Runtime returned an invalid response'),
      });
    });
  }

  /** `null` means unknown, which callers must not treat as idle. */
  readonly activeTurns = (instance: RuntimeInstance): Effect.Effect<number | null> =>
    this.getJson(instance, '/api/session/active').pipe(
      Effect.timeout(this.options.probeTimeoutMs ?? 5_000),
      Effect.map((payload) =>
        payload.data && typeof payload.data === 'object' ? Object.keys(payload.data).length : null,
      ),
      Effect.catch(() => Effect.succeed(null)),
    );

  readonly probe: AgentRuntimeDriver['probe'] = (instance) =>
    this.getJson(instance, '/api/health').pipe(
      Effect.timeout(this.options.probeTimeoutMs ?? 5_000),
      Effect.map((payload) => ({
        available: true,
        ready: payload.healthy !== false,
        version: typeof payload.version === 'string' ? payload.version : null,
        mode: 'remote' as const,
      })),
      Effect.catch((error) =>
        Effect.succeed({
          available: false,
          ready: false,
          version: null,
          mode: 'unavailable' as const,
          error: error.message,
        }),
      ),
    );

  readonly openSession: AgentRuntimeDriver['openSession'] = (instance, spec) =>
    Effect.gen({ self: this }, function* () {
      let sessionId = spec.sessionId;
      if (sessionId) {
        yield* this.getJson(instance, `/api/session/${encodeURIComponent(sessionId)}`);
      } else {
        const request = new Request('http://runtime.invalid/api/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            location: { directory: spec.directory },
            ...shake({ title: spec.title, agent: spec.agent, metadata: spec.metadata }, (value) => !value),
          }),
        });
        const response = yield* this.handleRequest(instance, request, '/api/session');
        const payload = yield* Effect.tryPromise({
          try: () => response.json() as Promise<{ data?: { id?: string } }>,
          catch: () => runtimeError(instance.id, 'RUNTIME_INVALID_RESPONSE', 'Runtime returned an invalid response'),
        });
        sessionId = response.ok ? payload.data?.id : undefined;
        if (!sessionId) {
          return yield* Effect.fail(runtimeError(instance.id, 'SESSION_CREATE_FAILED', 'Runtime did not create a session'));
        }
      }
      const handle = openCodeSessionHandle({
        instance,
        sessionId,
        directory: spec.directory,
        bus: this.options.bus,
        send: (request, path) => this.handleRequest(instance, request, path),
      });
      return { ...handle, events: this.events(instance, sessionId, spec.directory) };
    });

  private events(instance: RuntimeInstance, sessionId: string, directory: string) {
    const open = this.handleRequest(instance, new Request('http://runtime.invalid/api/event'), '/api/event');
    return Stream.unwrap(
      Effect.flatMap(open, (response) =>
        response.ok && response.body
          ? Effect.succeed(
              Stream.fromAsyncIterable(readRemoteEvents(response.body, instance.id, sessionId, directory), () =>
                runtimeError(instance.id, 'REMOTE_EVENT_STREAM_FAILED', 'Remote event stream failed'),
              ),
            )
          : Effect.fail(runtimeError(instance.id, 'REMOTE_EVENT_STREAM_FAILED', 'Remote event stream failed')),
      ),
    );
  }
}

const CANONICAL_EVENT_TYPES: Record<string, string> = {
  'session.execution.started': 'turn.started',
  'session.execution.succeeded': 'turn.completed',
  'session.execution.failed': 'turn.failed',
  'session.execution.interrupted': 'turn.interrupted',
  'session.text.delta': 'message.part.delta',
};

async function* readRemoteEvents(
  body: ReadableStream<Uint8Array>,
  instanceId: string,
  sessionId: string,
  directory: string,
): AsyncGenerator<CanonicalEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let seq = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true }).replace(/\r/g, '');
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (!data) continue;
        let event: { id?: string; type?: string; created?: number; data?: Record<string, unknown> };
        try {
          event = JSON.parse(data);
        } catch {
          continue;
        }
        if (!event.type || event.data?.sessionID !== sessionId) continue;
        seq += 1;
        yield {
          seq,
          id: event.id ?? `${instanceId}:${seq}`,
          type: CANONICAL_EVENT_TYPES[event.type] ?? event.type,
          timestamp: event.created ?? Date.now(),
          instanceId,
          directory,
          sessionId,
          properties: event.data,
        };
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
