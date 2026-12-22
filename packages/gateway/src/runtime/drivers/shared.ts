import { Effect, Stream } from 'effect';
import type { CanonicalEventBusService } from '../../core/event-bus.ts';
import { GatewayRuntimeError, type GatewayError } from '../../core/errors.ts';
import type { RouteTier, GatewayRouter, HttpMethod, RouteHandler } from '../../core/router.ts';
import type { CanonicalEvent, RuntimeInstance, RuntimeSessionHandle } from '../../core/types.ts';

const HOP_BY_HOP_HEADERS = [
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
];

export function stripHopByHopHeaders(input: Headers): Headers {
  const headers = new Headers(input);
  const listed = (headers.get('connection') || '').split(',').map((name) => name.trim().toLowerCase());
  for (const name of [...HOP_BY_HOP_HEADERS, ...listed]) {
    if (/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) headers.delete(name);
  }
  return headers;
}

export const runtimeError = (instanceId: string, code: string, message: string, recoverable = true) =>
  new GatewayRuntimeError({ instanceId, code, message, recoverable });

/**
 * Upstream OpenCode v2 events whose durable `evt_*` ID derives the persisted
 * `msg_*` message ID in `GET /api/session/:id/message`. Preserving the upstream
 * ID keeps live overlays aligned with authoritative history snapshots.
 */
export const PRESERVE_UPSTREAM_EVENT_ID_TYPES: ReadonlySet<string> = new Set([
  'session.compaction.started',
  'session.shell.started',
  'session.synthetic',
]);

export function sessionEvents(
  bus: CanonicalEventBusService,
  instanceId: string,
  sessionId: string,
): Stream.Stream<CanonicalEvent, GatewayError> {
  return bus.subscribe().pipe(
    Stream.filter((event) => event.instanceId === instanceId && event.sessionId === sessionId),
  );
}

/** Builds a session handle over any driver that speaks the OpenCode v2 HTTP surface. */
export function openCodeSessionHandle(input: {
  readonly instance: RuntimeInstance;
  readonly sessionId: string;
  readonly directory: string;
  readonly bus: CanonicalEventBusService;
  readonly send: (request: Request, path: string) => Effect.Effect<Response, GatewayError>;
}): RuntimeSessionHandle {
  const { instance, sessionId, directory, bus, send } = input;
  const base = `/api/session/${encodeURIComponent(sessionId)}`;

  const call = (path: string, body: unknown) =>
    Effect.gen(function* () {
      const response = yield* send(
        new Request(`http://runtime.invalid${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        path,
      );
      if (!response.ok) {
        return yield* Effect.fail(
          runtimeError(instance.id, 'RUNTIME_REQUEST_FAILED', `Runtime request failed with status ${response.status}`),
        );
      }
      if (response.status === 204) return {} as Record<string, unknown>;
      return yield* Effect.tryPromise({
        try: () => response.json() as Promise<Record<string, unknown>>,
        catch: () => runtimeError(instance.id, 'RUNTIME_INVALID_RESPONSE', 'Runtime returned an invalid response'),
      });
    });

  const dataId = (payload: Record<string, unknown>) => {
    const data = payload.data as { id?: unknown } | undefined;
    return typeof data?.id === 'string' ? data.id : '';
  };

  return {
    instanceId: instance.id,
    sessionId,
    directory,
    events: sessionEvents(bus, instance.id, sessionId),
    sendPrompt: (prompt) =>
      Effect.gen(function* () {
        if (prompt.model || prompt.agent) {
          if (prompt.agent) yield* call(`${base}/agent`, { agent: prompt.agent });
          if (prompt.model) {
            const [providerID, ...rest] = prompt.model.split('/');
            yield* call(`${base}/model`, {
              model: { providerID, id: rest.join('/'), ...(prompt.variant ? { variant: prompt.variant } : {}) },
            });
          }
        }
        const text = prompt.parts
          .filter((part) => part.type === 'text' && typeof part.text === 'string')
          .map((part) => part.text as string)
          .join('\n');
        const files = prompt.parts.filter((part) => part.type === 'file');
        const payload = yield* call(`${base}/prompt`, {
          text,
          ...(files.length ? { files } : {}),
          ...(prompt.system ? { metadata: { system: prompt.system } } : {}),
        });
        return { messageId: dataId(payload), accepted: true };
      }),
    abort: () => Effect.asVoid(call(`${base}/interrupt`, {})),
    respondToRequest: (requestId, response) =>
      Effect.asVoid(call(`${base}/permission/${encodeURIComponent(requestId)}/reply`, response)),
    ...(instance.capabilities.fork
      ? {
          fork: (messageId?: string) =>
            Effect.map(call(`${base}/fork`, messageId ? { before: messageId } : {}), (payload) => ({
              sessionId: dataId(payload),
            })),
        }
      : {}),
    ...(instance.capabilities.rewind
      ? {
          rewind: (messageId: string) =>
            Effect.asVoid(
              Effect.andThen(call(`${base}/revert/stage`, { messageID: messageId }), call(`${base}/revert/commit`, {})),
            ),
        }
      : {}),
  };
}

const WILDCARD_DEPTH = 12;

/**
 * Registers `prefix/*`. The core router currently does not expand a trailing `*`,
 * so each segment depth is registered explicitly as well.
 */
export function addWildcardRoute(
  router: GatewayRouter,
  method: HttpMethod,
  prefix: string,
  handler: RouteHandler,
  tier: RouteTier,
): void {
  router.add(method, `${prefix}/*`, handler, tier);
  let pattern = prefix;
  for (let depth = 1; depth <= WILDCARD_DEPTH; depth += 1) {
    pattern += `/:wildcard${depth}`;
    router.add(method, pattern, handler, tier);
  }
}
