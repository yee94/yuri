import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Effect, Stream } from 'effect';
import type { CanonicalEventBusService } from '../../core/event-bus.ts';
import { GatewayRuntimeError, type GatewayError } from '../../core/errors.ts';
import type { RouteTier, GatewayRouter, HttpMethod, RouteHandler } from '../../core/router.ts';
import type { CanonicalEvent, RuntimeInstance, RuntimeSessionHandle } from '../../core/types.ts';
import { ProviderDispatchError, type ProviderTransport } from '../../domains/swarm/provider/index.ts';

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

export interface ProviderTransportCapability {
  readonly supported: boolean;
  readonly mode: 'in-process' | 'isolated-loopback' | 'unsupported';
  readonly isolated: boolean;
  readonly reason?: string;
}

export interface IsolatedProviderLoopbackBridge {
  readonly url: string;
  readonly token: string;
  readonly providerBaseUrl: (providerId: string) => string;
  readonly close: () => Promise<void>;
}

function timingSafeTokenMatch(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Per-runtime isolated loopback HTTP adapter (`127.0.0.1:0`, random per-process bearer token)
 * that routes provider HTTP requests through Y6 `ProviderTransport` without system VPN,
 * global proxy env vars, or mutating native client configs.
 */
export async function startIsolatedProviderLoopbackBridge(
  providerTransport: ProviderTransport,
): Promise<IsolatedProviderLoopbackBridge> {
  const token = crypto.randomBytes(24).toString('base64url');

  const server = http.createServer((req, res) => {
    void (async () => {
      const rawAuth = req.headers.authorization ?? '';
      const bearer = rawAuth.startsWith('Bearer ') ? rawAuth.slice(7).trim() : '';
      const altToken = typeof req.headers['x-yuri-bridge-token'] === 'string'
        ? req.headers['x-yuri-bridge-token'].trim()
        : '';
      const authorized =
        (altToken.length > 0 && timingSafeTokenMatch(altToken, token)) ||
        (bearer.length > 0 && timingSafeTokenMatch(bearer, token));
      if (!authorized) {
        res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      const rawUrl = req.url ?? '/';
      const parsed = new URL(rawUrl, 'http://127.0.0.1');
      const prefix = '/provider/';
      if (!parsed.pathname.startsWith(prefix)) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }
      const rest = parsed.pathname.slice(prefix.length);
      const slashIdx = rest.indexOf('/');
      const rawProviderId = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
      let providerId: string;
      try {
        providerId = decodeURIComponent(rawProviderId);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_provider_id' }));
        return;
      }
      const subPath = (slashIdx >= 0 ? rest.slice(slashIdx) : '/') + parsed.search;

      if (!(await providerTransport.hasBinding(providerId))) {
        res.writeHead(404, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'x-yuri-provider-bridge': 'unmapped',
        });
        res.end(JSON.stringify({ error: 'provider_not_mapped' }));
        return;
      }

      const normalizedSubPath = providerTransport.relativePathForUrl
        ? await providerTransport.relativePathForUrl(providerId, `http://127.0.0.1${subPath.startsWith('/') ? subPath : `/${subPath}`}`)
        : subPath;

      const controller = new AbortController();
      res.once('close', () => {
        if (!res.writableEnded) controller.abort();
      });

      const method = (req.method ?? 'GET').toUpperCase();
      let body: Uint8Array<ArrayBuffer> | undefined;
      if (method !== 'GET' && method !== 'HEAD') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        }
        if (chunks.length > 0) {
          const merged = Buffer.concat(chunks);
          body = new Uint8Array(merged.byteLength);
          body.set(merged);
        }
      }

      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        const lower = name.toLowerCase();
        if (lower === 'authorization' || lower === 'x-yuri-bridge-token' || lower === 'host') continue;
        headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      }

      let upstream: Response;
      try {
        upstream = await providerTransport.fetch(providerId, normalizedSubPath, {
          method,
          headers,
          ...(body ? { body } : {}),
          signal: controller.signal,
          purpose: 'runtime.isolated-bridge',
        });
      } catch (error) {
        const status = error instanceof ProviderDispatchError ? error.status : 502;
        const code = error instanceof ProviderDispatchError ? error.code : 'upstream_error';
        if (!res.headersSent) {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: code }));
        }
        return;
      }

      const outHeaders: Record<string, string> = {};
      upstream.headers.forEach((val, key) => {
        outHeaders[key] = val;
      });
      res.writeHead(upstream.status, outHeaders);
      if (!upstream.body) {
        res.end();
        return;
      }

      const reader = upstream.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0 && !res.destroyed) {
            res.write(value);
          }
        }
        if (!res.writableEnded) res.end();
      } catch {
        if (!res.destroyed) res.destroy();
      } finally {
        await reader.cancel().catch(() => {});
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    token,
    providerBaseUrl: (providerId: string) => `${url}/provider/${encodeURIComponent(providerId)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
