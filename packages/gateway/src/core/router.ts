import { Effect } from 'effect';
import { errorToHttpResponse, type GatewayError } from './errors.ts';

/**
 * Strict route precedence tiers matching Yuri's hard architectural invariant:
 * ALL Yuri-owned routes MUST execute BEFORE generic runtime pass-through and SPA fallback.
 */
export enum RouteTier {
  YURI_STATUS_AND_AUTH = 10,
  YURI_CORE_AND_REALTIME = 20,
  YURI_REMOTE_HOSTS = 30,
  YURI_DOMAINS = 40,
  YURI_PLUGINS = 50,
  RUNTIME_EXTENSION = 70,
  RUNTIME_FALLBACK = 80,
  SPA_FALLBACK = 90,
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS' | '*';

export interface RouteContext {
  readonly request: Request;
  readonly url: URL;
  readonly params: Record<string, string>;
  readonly query: URLSearchParams;
  readonly headers: Headers;
  readonly auth?: {
    readonly authenticated: boolean;
    readonly method: 'none' | 'loopback' | 'cookie' | 'bearer' | 'pairing' | 'url-token';
    readonly clientId?: string;
    readonly usesRelay?: boolean;
    readonly sessionToken?: string;
  };
}

export type RouteHandler = (ctx: RouteContext) => Effect.Effect<Response, GatewayError | Error, never>;

export type GatewayMiddleware = (
  ctx: RouteContext,
  next: (ctx: RouteContext) => Effect.Effect<Response, GatewayError | Error, never>,
) => Effect.Effect<Response, GatewayError | Error, never>;

export interface RegisteredRoute {
  readonly method: HttpMethod;
  readonly pattern: string;
  readonly tier: RouteTier;
  readonly regex: RegExp;
  readonly paramNames: string[];
  readonly handler: RouteHandler;
  readonly order: number;
}

export interface WsUpgradeRejection {
  readonly status: number;
  readonly reason: string;
}

export interface WsHandler {
  /** Optional route-specific pre-upgrade gate (e.g. strict auth or capacity cap). */
  readonly authorize?: (ctx: RouteContext) => WsUpgradeRejection | null | Promise<WsUpgradeRejection | null>;
  readonly open?: (ws: GatewayWebSocket, ctx: RouteContext) => void | Promise<void>;
  readonly message?: (ws: GatewayWebSocket, data: string | Uint8Array) => void | Promise<void>;
  readonly close?: (ws: GatewayWebSocket, code: number, reason: string) => void | Promise<void>;
}

export interface GatewayWebSocket {
  readonly id: string;
  readonly path: string;
  readonly send: (data: string | Uint8Array) => boolean | number | void;
  readonly close: (code?: number, reason?: string) => void;
  readonly getBufferedAmount?: () => number;
  readonly data: Record<string, unknown>;
}

/**
 * Shared SSE & WS path classification — single source of truth across compression bypass,
 * realtime-proxy allowlist, relay tunnel allowlist, and URL-token WebSocket auth allowlist.
 */
export const SSE_PATH_PREFIXES = [
  '/api/event',
  '/api/global/event',
  '/api/notifications/stream',
  '/api/notifications/native-stream',
  '/api/yuri/events',
  '/api/yuri/realtime-proxy/sse',
  '/api/hosts/status-stream',
] as const;

export const ALLOWED_WS_PATHS = [
  '/api/event/ws',
  '/api/global/event/ws',
  '/api/terminal/ws',
  '/api/dictation/ws',
  '/api/gui-network/ws',
  '/api/remote-desktop/ws',
  '/api/yuri/realtime-proxy/ws',
] as const;

export function isSsePath(pathname: string): boolean {
  if (SSE_PATH_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
    return true;
  }
  return /^\/api\/terminal\/[^/]+\/stream$/.test(pathname);
}

export function isSessionGenerateRequest(method: string, pathname: string): boolean {
  return method === 'POST' && /^(?:\/api\/hosts\/[^/]+)?\/api\/session\/[^/]+\/generate$/.test(pathname);
}

const PREVIEW_PROXY_WS_PATH = /^\/api\/preview\/proxy\/[^/]+(?:\/.*)?$/;
const REMOTE_HOST_WS_PATH = /^\/api\/hosts\/[^/]+\/api\/(?:gui-network\/ws|terminal\/ws|preview\/proxy\/[^/]+(?:\/.*)?)$/;

export function isAllowedWsPath(pathname: string): boolean {
  if ((ALLOWED_WS_PATHS as readonly string[]).includes(pathname)) return true;
  if (pathname.includes('/_file/')) return false;
  return PREVIEW_PROXY_WS_PATH.test(pathname) || REMOTE_HOST_WS_PATH.test(pathname);
}

function compilePattern(pattern: string): { regex: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];
  let escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Support `:param(*)` wildcard captures
  escaped = escaped.replace(/:([a-zA-Z0-9_]+)\\\(\\\*\\\)/g, (_m, name) => {
    paramNames.push(name);
    return '(.*)';
  });
  // Support `:param` segment captures
  escaped = escaped.replace(/:([a-zA-Z0-9_]+)/g, (_m, name) => {
    paramNames.push(name);
    return '([^/]+)';
  });
  // Support remaining `*` wildcards (e.g. `/api/*`)
  escaped = escaped.replace(/\\\*/g, '(.*)');
  return {
    regex: new RegExp(`^${escaped}$`),
    paramNames,
  };
}

export class GatewayRouter {
  private routes: RegisteredRoute[] = [];
  private middlewares: GatewayMiddleware[] = [];
  private wsRoutes: Array<{ pattern: string; regex: RegExp; paramNames: string[]; handler: WsHandler }> = [];
  private seq = 0;
  private sorted = false;

  use(middleware: GatewayMiddleware): this {
    this.middlewares.push(middleware);
    return this;
  }

  add(method: HttpMethod, pattern: string, handler: RouteHandler, tier: RouteTier = RouteTier.YURI_DOMAINS): this {
    const { regex, paramNames } = compilePattern(pattern);
    this.routes.push({
      method,
      pattern,
      tier,
      regex,
      paramNames,
      handler,
      order: ++this.seq,
    });
    this.sorted = false;
    return this;
  }

  get(pattern: string, handler: RouteHandler, tier?: RouteTier) {
    return this.add('GET', pattern, handler, tier);
  }
  post(pattern: string, handler: RouteHandler, tier?: RouteTier) {
    return this.add('POST', pattern, handler, tier);
  }
  put(pattern: string, handler: RouteHandler, tier?: RouteTier) {
    return this.add('PUT', pattern, handler, tier);
  }
  patch(pattern: string, handler: RouteHandler, tier?: RouteTier) {
    return this.add('PATCH', pattern, handler, tier);
  }
  delete(pattern: string, handler: RouteHandler, tier?: RouteTier) {
    return this.add('DELETE', pattern, handler, tier);
  }
  all(pattern: string, handler: RouteHandler, tier?: RouteTier) {
    return this.add('*', pattern, handler, tier);
  }

  ws(pattern: string, handler: WsHandler): this {
    const { regex, paramNames } = compilePattern(pattern);
    this.wsRoutes.push({ pattern, regex, paramNames, handler });
    return this;
  }

  matchWs(pathname: string): { handler: WsHandler; params: Record<string, string> } | null {
    for (const route of this.wsRoutes) {
      const m = route.regex.exec(pathname);
      if (!m) continue;
      const params: Record<string, string> = {};
      route.paramNames.forEach((name, idx) => {
        params[name] = decodeURIComponent(m[idx + 1] ?? '');
      });
      return { handler: route.handler, params };
    }
    return null;
  }

  listRoutes(): ReadonlyArray<{ method: HttpMethod; pattern: string; tier: RouteTier }> {
    this.ensureSorted();
    return this.routes.map((r) => ({ method: r.method, pattern: r.pattern, tier: r.tier }));
  }

  private ensureSorted() {
    if (this.sorted) return;
    this.routes.sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.order - b.order));
    this.sorted = true;
  }

  handle(request: Request): Effect.Effect<Response, never> {
    this.ensureSorted();
    const url = new URL(request.url);
    const method = request.method.toUpperCase() as HttpMethod;
    const baseCtx: RouteContext = {
      request,
      url,
      params: {},
      query: url.searchParams,
      headers: request.headers,
    };

    const dispatch = (ctx: RouteContext): Effect.Effect<Response, GatewayError | Error> => {
      for (const route of this.routes) {
        if (route.method !== '*' && route.method !== method) continue;
        const m = route.regex.exec(ctx.url.pathname);
        if (!m) continue;
        const params: Record<string, string> = {};
        route.paramNames.forEach((name, idx) => {
          try {
            params[name] = decodeURIComponent(m[idx + 1] ?? '');
          } catch {
            params[name] = m[idx + 1] ?? '';
          }
        });
        return route.handler({ ...ctx, params });
      }
      return Effect.succeed(Response.json({ error: 'Not Found', path: ctx.url.pathname }, { status: 404 }));
    };

    const chain = this.middlewares.reduceRight<
      (ctx: RouteContext) => Effect.Effect<Response, GatewayError | Error>
    >(
      (next, mw) => (ctx) => mw(ctx, next),
      dispatch,
    );

    return chain(baseCtx).pipe(
      Effect.catch((err) => Effect.succeed(errorToHttpResponse(err))),
      Effect.catchDefect((defect) => Effect.succeed(errorToHttpResponse(defect))),
    );
  }
}

export async function readJsonBody<T = Record<string, unknown>>(
  request: Request,
  maxBytes = 10 * 1024 * 1024,
): Promise<T> {
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > maxBytes) {
    throw new Error(`Payload exceeds ${maxBytes} byte limit`);
  }
  const text = await request.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`Payload exceeds ${maxBytes} byte limit`);
  }
  if (!text.trim()) return {} as T;
  return JSON.parse(text) as T;
}
