import { guard } from 'radashi';
import { Context, Effect, Layer, Scope, Stream } from 'effect';
import { CanonicalEventBus, type CanonicalEventBusService } from '../../core/event-bus.ts';
import { trimTrailingSlashes } from '../../core/values.ts';
import {
  isAllowedWsPath,
  isSsePath,
  RouteTier,
  type GatewayRouter,
  type GatewayWebSocket,
  type RouteContext,
  type WsHandler,
} from '../../core/router.ts';
import type { CanonicalEvent } from '../../core/types.ts';
import { route } from '../auth/http.ts';
import { hasCrlf, isRequestOriginAllowed, sanitizeForwardHeaders } from '../auth/security.ts';
import type { AuthSecurity } from '../auth/service.ts';
import { createOutboundProjector, createPartTypeRegistry, projectSessionWork, type OutboundOptions } from './projection.ts';
import { dialUpstreamSocket, type DialUpstreamSocket, type UpstreamSocket } from './upstream-ws.ts';

const HEARTBEAT_MS = 15_000;
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
const REPLAY_PAGE = 2000;
const PROXY_SSE_PATH = '/api/yuri/realtime-proxy/sse';
const PROXY_WS_PATH = '/api/yuri/realtime-proxy/ws';
const SHARED_SSE_ENCODER = new TextEncoder();
const HEARTBEAT_BYTES = SHARED_SSE_ENCODER.encode(': heartbeat\n\n');
const YURI_SKIP_DELTA_TYPES = new Set([
  'message.part.delta',
  'message.part.updated',
  'message.part.removed',
  'message.updated',
  'message.created',
  'session.text.delta',
  'session.reasoning.delta',
  'session.next.reasoning.delta',
  'session.tool.input.delta',
  'session.compaction.delta',
]);

export type StreamScope = 'global' | 'directory' | 'yuri';

export interface StreamRequest extends OutboundOptions {
  readonly scope: StreamScope;
  readonly directory?: string;
  /** Replay everything after this sequence; omit for live only. */
  readonly afterSeq?: number;
}

export interface StreamFrame {
  readonly eventId: string;
  readonly directory: string;
  readonly payload: Record<string, unknown>;
}

export interface RealtimeSink {
  readonly event: (frame: StreamFrame) => void;
  readonly ready: () => void;
}

const normalizeDir = (value: string) => trimTrailingSlashes(value);

const toFrame = (scope: StreamScope, event: CanonicalEvent): StreamFrame | null => {
  const base = { eventId: String(event.seq), directory: event.directory ?? 'global' };
  if (scope !== 'yuri') {
    return {
      ...base,
      payload: { id: event.id, type: event.type, created: event.timestamp, properties: event.properties },
    };
  }
  // A published `yuri:session-work` is re-projected so a raw body can never pass through.
  const isWork = event.type === 'yuri:session-work';
  if (event.type.startsWith('yuri:') && !isWork) return { ...base, payload: { type: event.type, properties: event.properties } };
  if (event.type === 'plugin.updated' || event.type === 'config.updated') {
    return {
      ...base,
      payload: {
        type: 'yuri:plugins-changed',
        properties: { source: event.type, occurredAt: event.timestamp },
      },
    };
  }
  const inner = event.properties as { type?: unknown; properties?: unknown; directory?: unknown };
  const work = isWork
    ? projectSessionWork(
        String(inner.type ?? ''),
        (inner.properties as Record<string, unknown>) ?? {},
        typeof inner.directory === 'string' ? inner.directory : event.directory,
      )
    : projectSessionWork(event.type, event.properties, event.directory);
  return work ? { ...base, payload: { type: 'yuri:session-work', properties: work } } : null;
};

const makeRealtime = (bus: CanonicalEventBusService) =>
  Effect.gen(function* () {
    const listeners = new Set<(event: CanonicalEvent) => void>();
    const partTypes = createPartTypeRegistry();
    const dispatchEvent = (event: CanonicalEvent) => {
      partTypes.observe(event);
      if (listeners.size === 0) return;
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          // one broken connection must not affect the others
        }
      }
    };
    // One hub subscription, established before the service is handed out, so no event is missed.
    if (bus.onEvent) {
      const unsubscribe = bus.onEvent(dispatchEvent);
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    } else {
      yield* bus.subscribe().pipe(
        Stream.runForEach((event) => Effect.sync(() => dispatchEvent(event))),
        Effect.forkScoped({ startImmediately: true }),
      );
    }

    /** Delivers `replay -> ready -> live`. Returns an unsubscribe function. */
    const attach = (request: StreamRequest, sink: RealtimeSink): (() => void) => {
      const project = createOutboundProjector(request, partTypes);
      const latest = Effect.runSync(bus.latestSeq());
      // A cursor ahead of this process (unpersisted sequences before a restart) must not mute live events.
      let lastSeq = Math.min(request.afterSeq ?? latest, latest);
      const normalizedRequestDir = request.directory ? normalizeDir(request.directory) : undefined;
      const isYuriScope = request.scope === 'yuri';
      const deliver = (event: CanonicalEvent) => {
        if (event.seq <= lastSeq) return;
        lastSeq = event.seq;
        if (isYuriScope && YURI_SKIP_DELTA_TYPES.has(event.type)) return;
        if (normalizedRequestDir && event.directory && normalizeDir(event.directory) !== normalizedRequestDir) return;
        const projected = project(event);
        const frame = projected && toFrame(request.scope, projected);
        if (frame) sink.event(frame);
      };

      if (request.afterSeq !== undefined) {
        for (;;) {
          const page = Effect.runSync(bus.replaySince(lastSeq, { limit: REPLAY_PAGE }));
          for (const event of page) deliver(event);
          if (page.length < REPLAY_PAGE) break;
        }
      }
      sink.ready();
      listeners.add(deliver);
      return () => void listeners.delete(deliver);
    };

    const createSseResponse = (request: StreamRequest, signal?: AbortSignal, onClose?: () => void): Response => {
      let cleanup = () => {};
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            let detach = () => {};
            let heartbeat: ReturnType<typeof setInterval> | undefined;
            let closed = false;
            cleanup = () => {
              if (closed) return;
              closed = true;
              detach();
              clearInterval(heartbeat);
              signal?.removeEventListener('abort', cleanup);
              onClose?.();
              try {
                controller.close();
              } catch {
                // already cancelled
              }
            };
            const writeBytes = (bytes: Uint8Array) => {
              if (closed) return;
              // A stalled client is dropped; it recovers through Last-Event-ID.
              if ((controller.desiredSize ?? 0) <= 0) return cleanup();
              controller.enqueue(bytes);
            };
            const write = (chunk: string) => {
              if (closed) return;
              if ((controller.desiredSize ?? 0) <= 0) return cleanup();
              controller.enqueue(SHARED_SSE_ENCODER.encode(chunk));
            };
            if (signal?.aborted) return cleanup();
            signal?.addEventListener('abort', cleanup, { once: true });
            detach = attach(request, {
              event: (frame) => {
                const data =
                  request.scope === 'global'
                    ? { directory: frame.directory, payload: frame.payload }
                    : request.scope === 'yuri'
                      ? { ...frame.payload, directory: frame.directory }
                      : frame.payload;
                write(`id: ${frame.eventId}\ndata: ${JSON.stringify(data)}\n\n`);
              },
              ready: () => write(`data: ${JSON.stringify({ type: 'ready', scope: request.scope })}\n\n`),
            });
            if (closed) return detach();
            heartbeat = setInterval(() => writeBytes(HEARTBEAT_BYTES), HEARTBEAT_MS);
            heartbeat.unref?.();
          },
          cancel: () => cleanup(),
        },
        new ByteLengthQueuingStrategy({ highWaterMark: MAX_BUFFERED_BYTES }),
      );
      return new Response(body, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      });
    };

    return { attach, createSseResponse, listenerCount: () => listeners.size };
  });

export type Realtime = Effect.Success<ReturnType<typeof makeRealtime>>;

export class RealtimeService extends Context.Service<RealtimeService, Realtime>()('@yuriai/gateway/RealtimeService') {}

export const createRealtimeService = (bus: CanonicalEventBusService): Effect.Effect<Realtime, never, Scope.Scope> =>
  makeRealtime(bus);

export const RealtimeServiceLive = Layer.effect(
  RealtimeService,
  Effect.gen(function* () {
    return yield* makeRealtime(yield* CanonicalEventBus);
  }),
);

export interface RealtimeProxyRuntimeConfig {
  readonly apiBaseUrl?: string;
  readonly requestHeaders?: Record<string, unknown>;
}

export interface RealtimeRouteOptions {
  readonly auth: AuthSecurity;
  /** Host events (`yuri:host-*`) stay hidden unless this grants them to the connection. */
  readonly createTargetFilter?: (ctx: RouteContext) => ((hostId: string) => boolean) | undefined;
  readonly getRuntimeConfig?: (ctx?: RouteContext) => RealtimeProxyRuntimeConfig | null | undefined;
  readonly fetch?: typeof fetch;
  readonly dial?: DialUpstreamSocket;
}

export function resolveRealtimeProxyTarget(
  requestUrl: URL,
  config: RealtimeProxyRuntimeConfig | null | undefined,
  kind: 'sse' | 'ws',
): { target: URL; headers: Record<string, string> } | null {
  const raw = requestUrl.searchParams.get('url');
  const headers = sanitizeForwardHeaders(config?.requestHeaders);
  if (!raw || hasCrlf(raw) || !config?.apiBaseUrl || Object.keys(headers).length === 0) return null;
  const apiBaseUrl = config.apiBaseUrl;
  const parsedUrls = guard(() => ({ target: new URL(raw), base: new URL(apiBaseUrl) }));
  if (!parsedUrls) return null;
  const { target, base } = parsedUrls;
  const protocols = kind === 'ws' ? ['ws:', 'wss:'] : ['http:', 'https:'];
  if (!protocols.includes(target.protocol) || target.username || target.password) return null;
  const comparable = new URL(target);
  if (kind === 'ws') comparable.protocol = target.protocol === 'wss:' ? 'https:' : 'http:';
  if (comparable.origin !== base.origin) return null;
  if (target.pathname === PROXY_SSE_PATH || target.pathname === PROXY_WS_PATH) return null;
  if (!(kind === 'ws' ? isAllowedWsPath(target.pathname) : isSsePath(target.pathname))) return null;
  return { target, headers };
}

const parseSeq = (value: string | null): number | undefined => {
  const match = value?.trim().match(/^(?:evt_)?(\d+)(?:_[0-9a-f]+)?$/);
  return match ? Number(match[1]) : undefined;
};

export function registerRealtimeRoutes(router: GatewayRouter, service: Realtime, options: RealtimeRouteOptions): void {
  const tier = RouteTier.YURI_CORE_AND_REALTIME;
  const { auth } = options;

  const streamRequest = (ctx: RouteContext, scope: StreamScope, lastEventId: string | null): StreamRequest => ({
    scope,
    directory: scope === 'directory' ? ctx.query.get('directory')?.trim() || undefined : undefined,
    afterSeq: parseSeq(lastEventId),
    includeReasoning: ctx.query.get('includeReasoning') !== 'false',
    targetFilter: options.createTargetFilter?.(ctx),
  });

  const sse = (scope: StreamScope) =>
    route((ctx) => {
      const effectiveScope: StreamScope =
        scope === 'directory' && ctx.query.get('scope') === 'yuri' ? 'yuri' : scope;
      const lastEventId = ctx.headers.get('last-event-id') ?? ctx.query.get('lastEventId');
      return service.createSseResponse(
        streamRequest(ctx, effectiveScope, lastEventId),
        ctx.request.signal,
        auth.trackPresence(ctx.auth?.clientId),
      );
    });
  router.get('/api/event', sse('directory'), tier);
  router.get('/api/global/event', sse('global'), tier);
  router.get('/api/yuri/events', sse('yuri'), tier);

  /** Trusts an upgrade the server already authorized; otherwise authorizes here. Fails closed. */
  const admit = async (ws: GatewayWebSocket, ctx: RouteContext) => {
    if (ctx.auth) {
      if (ctx.auth.authenticated) return ctx.auth;
    } else {
      const result = await auth.authorizeUpgrade(ctx.request);
      if (result.ok) return result.auth;
    }
    ws.close(1008, 'UI authentication required');
    return null;
  };

  const eventSocket = (scope: 'global' | 'directory'): WsHandler => {
    const cleanups = new Map<string, () => void>();
    return {
      async open(ws, ctx) {
        // A close that arrives while authorization is pending removes the placeholder.
        cleanups.set(ws.id, () => {});
        const identity = await admit(ws, ctx);
        if (!identity || !cleanups.has(ws.id)) return void cleanups.delete(ws.id);
        const MAX_EVENT_WS_BUFFERED_BYTES = 2 * 1024 * 1024;
        const send = (frame: unknown) => {
          if ((ws.getBufferedAmount?.() ?? 0) > MAX_EVENT_WS_BUFFERED_BYTES) {
            ws.close(1013, 'slow_consumer');
            return;
          }
          ws.send(JSON.stringify(frame));
        };
        const detach = service.attach(streamRequest(ctx, scope, ctx.query.get('lastEventId')), {
          event: (frame) =>
            send({ type: 'event', payload: frame.payload, eventId: frame.eventId, directory: frame.directory }),
          ready: () => send({ type: 'ready', scope }),
        });
        const heartbeat = setInterval(
          () => send({ type: 'event', payload: { type: 'yuri:heartbeat', timestamp: Date.now() }, directory: 'global' }),
          HEARTBEAT_MS,
        );
        const release = auth.trackPresence(identity.clientId);
        cleanups.set(ws.id, () => {
          detach();
          clearInterval(heartbeat);
          release();
        });
      },
      close(ws) {
        const cleanup = cleanups.get(ws.id);
        cleanups.delete(ws.id);
        cleanup?.();
      },
    };
  };
  router.ws('/api/event/ws', eventSocket('directory'));
  router.ws('/api/global/event/ws', eventSocket('global'));

  const originAllowed = async (request: Request) =>
    isRequestOriginAllowed(request, (await auth.settings.read()).publicOrigin);

  router.get(PROXY_SSE_PATH, route(async (ctx) => {
    const callerAuth = ctx.auth?.authenticated ? ctx.auth : await auth.authenticate(ctx.request);
    if (!callerAuth) {
      return Response.json({ error: 'UI authentication required' }, { status: 401 });
    }
    if (!(await originAllowed(ctx.request))) {
      return Response.json({ error: 'Realtime proxy origin is not allowed' }, { status: 403 });
    }
    const resolved = resolveRealtimeProxyTarget(ctx.url, options.getRuntimeConfig?.({ ...ctx, auth: callerAuth }), 'sse');
    if (!resolved) return Response.json({ error: 'Realtime proxy is unavailable' }, { status: 404 });

    const headers: Record<string, string> = {};
    const accept = ctx.headers.get('accept');
    const lastEventId = ctx.headers.get('last-event-id');
    if (accept) headers.Accept = accept;
    if (lastEventId) headers['Last-Event-ID'] = lastEventId;
    let upstream: Response;
    try {
      upstream = await (options.fetch ?? fetch)(resolved.target.toString(), {
        headers: { ...headers, ...resolved.headers },
        signal: ctx.request.signal,
        redirect: 'manual',
      });
    } catch {
      return Response.json({ error: 'Realtime proxy failed' }, { status: 502 });
    }
    if (!upstream.ok || !upstream.body) {
      void upstream.body?.cancel();
      return new Response(null, { status: upstream.status >= 400 ? upstream.status : 502 });
    }
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        'Content-Type': upstream.headers.get('content-type') || 'text/event-stream',
        'Cache-Control': upstream.headers.get('cache-control') || 'no-cache',
        Connection: 'keep-alive',
      },
    });
  }), tier);

  const proxied = new Map<string, { upstream?: UpstreamSocket; pending: Array<string | Uint8Array>; closed: boolean }>();
  router.ws(PROXY_WS_PATH, {
    async open(ws, ctx) {
      // Registered before the first await so early client messages are buffered, not lost.
      const state: { upstream?: UpstreamSocket; pending: Array<string | Uint8Array>; closed: boolean } = {
        pending: [],
        closed: false,
      };
      proxied.set(ws.id, state);
      const callerAuth = await admit(ws, ctx);
      if (!callerAuth) return;
      if (!(await originAllowed(ctx.request))) return ws.close(1008, 'Realtime proxy origin is not allowed');
      const resolved = resolveRealtimeProxyTarget(ctx.url, options.getRuntimeConfig?.({ ...ctx, auth: callerAuth }), 'ws');
      if (!resolved) return ws.close(1008, 'Realtime proxy is unavailable');
      if (state.closed) return;
      const origin = `${resolved.target.protocol === 'wss:' ? 'https:' : 'http:'}//${resolved.target.host}`;
      state.upstream = (options.dial ?? dialUpstreamSocket)(
        resolved.target.toString(),
        { headers: { ...resolved.headers, Origin: origin } },
        {
          open: () => {
            for (const data of state.pending.splice(0)) state.upstream!.send(data);
          },
          message: (data) => ws.send(data),
          close: (code, reason) => ws.close(code === 1005 || code === 1006 ? 1011 : code, reason),
        },
      );
    },
    message(ws, data) {
      const state = proxied.get(ws.id);
      if (!state) return;
      if (state.upstream?.isOpen()) state.upstream.send(data);
      else if (state.pending.length < 256) state.pending.push(data);
    },
    close(ws) {
      const state = proxied.get(ws.id);
      if (!state) return;
      proxied.delete(ws.id);
      state.closed = true;
      state.upstream?.close();
    },
  });
}
