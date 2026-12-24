import { getActiveRelayTunnel } from './relay/runtime-tunnel';
import { TUNNEL_PARSE_BASE } from './relay/tunnel-payloads';
import { getIncludeReasoningProjection } from './reasoning-projection-client';
import { buildRuntimeAuthHeaders, getRuntimeAuthGeneration } from './runtime-auth';
import { getRuntimeUrlResolver, type RuntimeUrlQuery } from './runtime-url';
import { getRuntimeKey } from './runtime-switch';

export interface RuntimeFetchOptions extends RequestInit {
  query?: RuntimeUrlQuery;
}

const notifyAuthRejection = (response: Response, raw: string, runtimeKey: string, generation: number, runtimeRequest: boolean): Response => {
  const path = runtimeRequestPathname(raw);
  if (typeof window !== 'undefined' && runtimeRequest && path?.startsWith('/api/')
    && (response.status === 401 || response.status === 403)
    && runtimeKey === getRuntimeKey() && generation === getRuntimeAuthGeneration()) {
    window.dispatchEvent(new Event('yuri:runtime-auth-rejected'));
  }
  return response;
};

const shouldResolveApiPath = (input: string): boolean => {
  return input.startsWith('/api/') || input === '/api' || input.startsWith('/auth/') || input === '/auth' || input === '/health';
};

const getCurrentOrigin = (): string => {
  if (typeof window === 'undefined') return '';
  return window.location.origin || '';
};

const isCurrentWindowUrl = (url: URL): boolean => {
  if (typeof window === 'undefined') return false;
  const currentOrigin = getCurrentOrigin();
  if (currentOrigin && url.origin === currentOrigin) return true;
  try {
    const current = new URL(window.location.href || currentOrigin);
    return url.protocol === current.protocol && url.host === current.host;
  } catch {
    return false;
  }
};

const isAbsoluteUrl = (value: string): boolean => /^[a-z][a-z\d+.-]*:\/\//i.test(value);

const appendRuntimeQuery = (url: URL, query?: RuntimeUrlQuery): void => {
  if (!query) return;
  const entries = query instanceof URLSearchParams ? Array.from(query.entries()) : Object.entries(query);
  for (const [key, value] of entries) {
    if (value === null || value === undefined) continue;
    url.searchParams.set(key, String(value));
  }
};

const isActiveRuntimeServiceUrl = (url: URL): boolean => {
  try {
    const apiBase = getRuntimeUrlResolver().api('/api');
    if (!/^[a-z][a-z\d+.-]*:\/\//i.test(apiBase)) return false;
    const base = new URL(apiBase);
    if (url.origin !== base.origin) return false;
    return shouldResolveApiPath(url.pathname);
  } catch {
    return false;
  }
};

const shouldResolveFetchInput = (input: string): boolean => {
  if (shouldResolveApiPath(input)) return true;
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(input)) return false;
  try {
    const url = new URL(input);
    return isCurrentWindowUrl(url) && shouldResolveApiPath(url.pathname);
  } catch {
    return false;
  }
};

const buildRuntimeFetchUrlFromAbsolute = (input: string, query?: RuntimeUrlQuery): string => {
  try {
    const url = new URL(input);
    if (!isCurrentWindowUrl(url)) {
      // Remote direct SDK uses absolute active-runtime URLs (cross-origin vs
      // window). Still apply query (e.g. includeReasoning=false) when this is
      // the configured runtime service — same active-runtime gate as auth.
      // External absolute URLs stay identity.
      if (query && isActiveRuntimeServiceUrl(url)) {
        appendRuntimeQuery(url, query);
        return url.toString();
      }
      return input;
    }
    const rewritten = buildRuntimeFetchUrl(`${url.pathname}${url.search}`, query);
    if (!isAbsoluteUrl(rewritten) && (url.protocol === 'http:' || url.protocol === 'https:')) {
      appendRuntimeQuery(url, query);
      return url.toString();
    }
    return url.hash ? `${rewritten}${url.hash}` : rewritten;
  } catch {
    return input;
  }
};

export const buildRuntimeFetchUrl = (input: string, query?: RuntimeUrlQuery): string => {
  if (input === '/health') return getRuntimeUrlResolver().health(query);
  if (input.startsWith('/auth/') || input === '/auth') return getRuntimeUrlResolver().auth(input, query);
  if (shouldResolveApiPath(input)) return getRuntimeUrlResolver().api(input, query);
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(input)) return buildRuntimeFetchUrlFromAbsolute(input, query);
  return input;
};

const shouldAttachRuntimeAuth = (input: string | URL | Request): boolean => {
  const raw = input instanceof Request ? input.url : input.toString();
  if (!isAbsoluteUrl(raw)) {
    return shouldResolveApiPath(raw);
  }

  try {
    return isActiveRuntimeServiceUrl(new URL(raw));
  } catch {
    return false;
  }
};

const INTERACTIVE_SESSION_READ_PATH = /^\/api\/session\/(?!status$)([^/]+)(?:\/(?:message|children|todo|diff))?$/;
/** Yuri Host turn-page for selected-session prepend / loadMore. */
const INTERACTIVE_YURI_SESSION_MESSAGES_PATH =
  /^\/api\/yuri\/sessions\/([^/]+)\/messages\/?$/;
let interactiveSessionRequestId: string | null = null;

export const setRuntimeInteractiveSessionRequestId = (sessionId: string | null): void => {
  interactiveSessionRequestId = sessionId;
};

const decodePathSegment = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const isInteractiveSessionId = (pathSessionId: string): boolean => {
  if (!interactiveSessionRequestId) return false;
  if (pathSessionId === interactiveSessionRequestId) return true;
  return decodePathSegment(pathSessionId) === interactiveSessionRequestId;
};
const BACKGROUND_READ_EXACT_PATHS = new Set([
  '/health',
  '/api/opencode/health',
  '/api/opencode/upgrade-status',
  '/api/global/config',
  '/api/project',
  '/api/project/current',
  '/api/config',
  '/api/config/providers',
  '/api/config/settings',
  '/api/config/themes',
  '/api/experimental/session',
  '/api/session/status',
  '/api/form',
  '/api/session-folders',
  '/api/github/pr/status',
  '/api/yuri/session-index',
]);
const BACKGROUND_READ_PREFIXES = [
  '/api/agent',
  '/api/command',
  '/api/mcp',
  '/api/lsp',
  '/api/vcs',
  '/api/question',
  '/api/permission',
  '/api/git/check',
  '/api/git/primary-root',
  '/api/git/discover',
  '/api/git/repositories',
  '/api/git/status',
  '/api/git/worktrees',
  '/api/quota',
] as const;

const isBackgroundReadPath = (pathname: string): boolean => (
  BACKGROUND_READ_EXACT_PATHS.has(pathname)
  || BACKGROUND_READ_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
);

const isRuntimeRequestUrl = (rawUrl: string): boolean => {
  if (!isAbsoluteUrl(rawUrl)) return shouldResolveApiPath(rawUrl);
  try {
    return isActiveRuntimeServiceUrl(new URL(rawUrl));
  } catch {
    return false;
  }
};

const runtimeRequestPathname = (rawUrl: string): string | null => {
  try {
    return new URL(rawUrl, 'http://yuri.local').pathname;
  } catch {
    return null;
  }
};

/**
 * Message / event GETs that Host projects when `includeReasoning=false`.
 * Strict path match only — never POST/PATCH or unrelated GET surfaces.
 */
const REASONING_PROJECTION_GET_PATHS: readonly RegExp[] = [
  /^\/api\/session\/[^/]+\/context\/?$/,
  // Official SDK session.messages list
  /^\/api\/session\/(?!status$)[^/]+\/message\/?$/,
  // Exact session.message
  /^\/api\/session\/(?!status$)[^/]+\/message\/[^/]+\/?$/,
  // Host turn-page
  /^\/api\/yuri\/sessions\/[^/]+\/messages\/?$/,
  // Host turn-page reconcile
  /^\/api\/yuri\/sessions\/[^/]+\/messages\/reconcile\/?$/,
  // Durable transcript-cache reads (response projection only; writes untouched)
  /^\/api\/yuri\/transcript-cache\/session\/?$/,
  /^\/api\/yuri\/transcript-cache\/message\/?$/,
  // Global + directory event SSE
  /^\/api\/global\/event\/?$/,
  /^\/api\/event\/?$/,
];

const shouldInjectIncludeReasoningFalse = (method: string, pathname: string | null): boolean => {
  if (getIncludeReasoningProjection()) return false;
  if (!pathname) return false;
  if (method.toUpperCase() !== 'GET') return false;
  return REASONING_PROJECTION_GET_PATHS.some((pattern) => pattern.test(pathname));
};

const mergeRuntimeQuery = (
  base: RuntimeUrlQuery | undefined,
  extra: Record<string, string>,
): RuntimeUrlQuery => {
  if (!base) return extra;
  if (base instanceof URLSearchParams) {
    const next = new URLSearchParams(base);
    for (const [key, value] of Object.entries(extra)) {
      next.set(key, value);
    }
    return next;
  }
  return { ...base, ...extra };
};

const resolveFetchMethod = (input: string | URL | Request, requestInit: RequestInit): string =>
  String(requestInit.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();

const resolveInputPathname = (input: string | URL | Request): string | null => {
  const raw = input instanceof Request ? input.url : input.toString();
  return runtimeRequestPathname(raw);
};

/**
 * When closed, force `includeReasoning=false` onto message/event GET query.
 * Returns the effective query object for path builders.
 */
const reasoningProjectionQuery = (
  input: string | URL | Request,
  method: string,
  query?: RuntimeUrlQuery,
): RuntimeUrlQuery | undefined => {
  if (!shouldInjectIncludeReasoningFalse(method, resolveInputPathname(input))) {
    return query;
  }
  return mergeRuntimeQuery(query, { includeReasoning: 'false' });
};

/**
 * Keep the currently selected session's detail/body reads ahead of cold-start
 * discovery work in Chromium's per-origin request queue. This is only a
 * network scheduling hint: it never changes request ordering in relay mode.
 */
export const getRuntimeRequestPriority = (
  method: string,
  rawUrl: string,
): RequestPriority | undefined => {
  if (method.toUpperCase() !== 'GET' || !isRuntimeRequestUrl(rawUrl)) return undefined;
  const pathname = runtimeRequestPathname(rawUrl);
  if (!pathname) return undefined;
  if (pathname === '/api/session' || pathname === '/api/yuri/content-search') {
    const query = new URL(rawUrl, 'http://yuri.local').searchParams;
    if ((pathname === '/api/session' && query.has('search'))
      || (pathname === '/api/yuri/content-search' && query.get('q')?.trim())) return 'high';
  }
  const interactiveSessionMatch = pathname.match(INTERACTIVE_SESSION_READ_PATH);
  if (interactiveSessionMatch?.[1] && isInteractiveSessionId(interactiveSessionMatch[1])) {
    return 'high';
  }
  const turnPageMatch = pathname.match(INTERACTIVE_YURI_SESSION_MESSAGES_PATH);
  if (turnPageMatch?.[1] && isInteractiveSessionId(turnPageMatch[1])) {
    return 'high';
  }
  if (isBackgroundReadPath(pathname)) return 'low';
  return undefined;
};

// Headers API only accepts ISO-8859-1 (Latin-1) characters. Any value containing
// characters outside \u0000-\u00FF causes "Failed to construct/set 'Headers':
// String contains non ISO-8859-1 code point." Encode those values so they round-trip
// safely through the browser's Headers API. Directory hints get an explicit marker
// only when encoded, so plain ASCII paths remain compatible with routes that read
// the header directly.
export const isLatin1Safe = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0xFF) return false;
  }
  return true;
};

const shouldEncodeHeaderValue = (_key: string, value: string): boolean => !isLatin1Safe(value);

export const sanitizeHeadersForBrowser = (init?: HeadersInit): [string, string][] | undefined => {
  if (!init) return undefined;
  // Normalize any HeadersInit shape into a plain array of entries so we can
  // safely inspect and re-encode non-Latin-1 values.
  const sourceEntries: [string, string][] = init instanceof Headers
    ? Array.from(init.entries())
    : Array.isArray(init)
      ? init
      : Object.entries(init);
  if (sourceEntries.length === 0) return undefined;
  const entries: [string, string][] = [];
  let dirty = false;
  let encodedDirectoryHint = false;
  for (const [key, value] of sourceEntries) {
    if (shouldEncodeHeaderValue(key, value)) {
      entries.push([key, encodeURIComponent(value)]);
      dirty = true;
      if (key.toLowerCase() === 'x-opencode-directory') encodedDirectoryHint = true;
    } else {
      entries.push([key, value]);
    }
  }
  if (encodedDirectoryHint) {
    entries.push(['x-opencode-directory-encoding', 'uri']);
  }
  return dirty ? entries : undefined;
};

const mergeHeaders = async (inputHeaders?: HeadersInit, initHeaders?: HeadersInit, attachAuth = true): Promise<Headers> => {
  const headers = new Headers(sanitizeHeadersForBrowser(inputHeaders) ?? inputHeaders);
  if (initHeaders) {
    new Headers(sanitizeHeadersForBrowser(initHeaders) ?? initHeaders).forEach((value, key) => headers.set(key, value));
  }
  if (!attachAuth) {
    return headers;
  }
  return buildRuntimeAuthHeaders(headers);
};

// ── Relay-mode routing ─────────────────────────────────────────────────────
// When the active runtime is a private relay, runtime HTTP does not go to the
// network: it rides the E2EE tunnel. We route exactly the same paths we would
// resolve for a network runtime (/api, /auth, /health) and attach identical
// auth headers; the bearer/url-token semantics are unchanged, only the
// transport differs. Non-runtime requests (external URLs) fall through to the
// real network fetch.
const appendPathQuery = (path: string, query?: RuntimeUrlQuery): string => {
  if (!query) return path;
  const url = new URL(path, TUNNEL_PARSE_BASE);
  appendRuntimeQuery(url, query);
  return `${url.pathname}${url.search}`;
};

const readInjectedOrigin = (key: '__YURI_LOCAL_ORIGIN__' | '__YURI_API_BASE_URL__'): string => {
  if (typeof window === 'undefined') return '';
  const value = (window as typeof window & Partial<Record<typeof key, string>>)[key];
  return typeof value === 'string' ? value.trim() : '';
};

const sameParsedOrigin = (url: URL, base: string): boolean => {
  if (!base) return false;
  try {
    return url.origin === new URL(base).origin;
  } catch {
    return false;
  }
};

// Packaged desktop UI is `yuri-ui://` (`location.origin` is `"null"`),
// while the SDK still addresses the injected loopback shell. Those absolute
// calls are this runtime, not an external host. Tunnel them; leaving them on
// the network hits local OpenCode and 404s remote sessions.
const isRelayRuntimeAbsoluteUrl = (url: URL): boolean => {
  if (!shouldResolveApiPath(url.pathname)) return false;
  if (isCurrentWindowUrl(url) || isActiveRuntimeServiceUrl(url)) return true;
  return sameParsedOrigin(url, readInjectedOrigin('__YURI_LOCAL_ORIGIN__'))
    || sameParsedOrigin(url, readInjectedOrigin('__YURI_API_BASE_URL__'));
};

const extractRelayPath = (input: string | URL | Request, query?: RuntimeUrlQuery): string | null => {
  const raw = input instanceof Request ? input.url : input.toString();
  if (!isAbsoluteUrl(raw)) {
    if (!shouldResolveApiPath(raw)) return null;
    return appendPathQuery(raw, query);
  }
  try {
    const url = new URL(raw);
    if (!isRelayRuntimeAbsoluteUrl(url)) return null;
    appendRuntimeQuery(url, query);
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
};

const tryRelayFetch = async (
  input: string | URL | Request,
  requestInit: RequestInit,
  query?: RuntimeUrlQuery,
): Promise<Response | null> => {
  const relay = getActiveRelayTunnel();
  if (!relay) return null;
  const method = resolveFetchMethod(input, requestInit);
  const effectiveQuery = reasoningProjectionQuery(input, method, query);
  const path = extractRelayPath(input, effectiveQuery);
  if (path === null) return null;
  const inputHeaders = input instanceof Request ? input.headers : undefined;
  const headers = await mergeHeaders(inputHeaders, requestInit.headers, true);
  if (input instanceof Request) {
    // Message GET may need a rebuilt path so includeReasoning query is not
    // dropped (relay.fetch(Request) keeps the original URL). GET has no stream
    // body, so path-string fetch preserves headers/signal safely. Other Request
    // shapes (incl. stream bodies) still forward the Request natively —
    // re-wrapping as `new Request(path, input)` throws without duplex:'half'.
    if (
      method === 'GET'
      && shouldInjectIncludeReasoningFalse(method, resolveInputPathname(input))
    ) {
      return relay.fetch(path, {
        ...requestInit,
        method: 'GET',
        headers,
        signal: requestInit.signal ?? input.signal,
      });
    }
    return relay.fetch(input, { ...requestInit, headers });
  }
  return relay.fetch(path, { ...requestInit, headers });
};

const resolveRuntimeFetchInput = (input: string | URL | Request, query?: RuntimeUrlQuery): string | URL | Request => {
  if (typeof input === 'string') {
    return buildRuntimeFetchUrl(input, query);
  }

  if (input instanceof URL) {
    return buildRuntimeFetchUrl(input.toString(), query);
  }

  const target = buildRuntimeFetchUrl(input.url, query);
  return target === input.url ? input : new Request(target, input);
};

// ---------------------------------------------------------------------------
// In-flight read coalescing
//
// On cold start two independent data layers (the sync bootstrap and the config
// store) fire the SAME idempotent reads — providers, config, path, agents,
// project — concurrently, with no shared dedup. That saturates the single
// OpenCode process and delays everything queued behind it (e.g. createSession).
// Coalesce genuinely-concurrent identical GETs to those read endpoints so
// OpenCode does the work once; every caller gets an independent `clone()`.
//
// Scope is deliberately tight: GET only, an allowlist of read paths, never an
// event stream, and never a request carrying an AbortSignal (so one caller
// aborting can't cancel the shared fetch for the others). The entry is removed
// as soon as the request settles, so this only ever shares overlapping in-flight
// requests — it never serves a stale/cached response.
// ---------------------------------------------------------------------------
const COALESCE_READ_PATH = /\/api\/(config|path|app\/agents|agent|project|command|opencode\/upgrade-status)(\b|\/|\?|$)/;
const READ_COALESCE = new Map<string, Promise<Response>>();
const RELAY_COALESCE_IDS = new WeakMap<object, number>();
let nextRelayCoalesceId = 1;

const relayCoalesceId = (relay: object): number => {
  const existing = RELAY_COALESCE_IDS.get(relay);
  if (existing) return existing;
  const id = nextRelayCoalesceId;
  nextRelayCoalesceId += 1;
  RELAY_COALESCE_IDS.set(relay, id);
  return id;
};

const coalesceReadKey = (
  method: string,
  url: string,
  hasSignal: boolean,
  authGeneration: number,
  authGenerationStable: boolean,
  relay: object | null,
): string | null => {
  if (hasSignal) return null;
  if (!authGenerationStable) return null;
  if (method !== 'GET') return null;
  if (url.includes('/event')) return null;
  if (!COALESCE_READ_PATH.test(url)) return null;
  const transport = relay ? `relay:${relayCoalesceId(relay)}` : `url:${url}`;
  return `GET ${transport} ${url} auth:${authGeneration}`;
};

export const runtimeFetch = async (input: string | URL | Request, init: RuntimeFetchOptions = {}): Promise<Response> => {
  const { query, ...requestInit } = init;
  const methodEarly = resolveFetchMethod(input, requestInit);
  const effectiveQuery = reasoningProjectionQuery(input, methodEarly, query);

  // Resolve the transport once — relay tunnel or network — then apply the SAME
  // read-coalescing to both. On a relay the tunnel is bandwidth/latency-bound, so
  // deduping concurrent identical GETs matters there most.
  const relay = getActiveRelayTunnel();
  const relayPath = relay ? extractRelayPath(input, effectiveQuery) : null;
  const authGeneration = getRuntimeAuthGeneration();
  const runtimeKey = getRuntimeKey();

  let doFetch: () => Promise<Response>;
  let url: string;
  let method: string;
  if (relay && relayPath !== null) {
    const inputHeaders = input instanceof Request ? input.headers : undefined;
    const headers = await mergeHeaders(inputHeaders, requestInit.headers, true);
    method = methodEarly;
    // Message GET + includeReasoning rewrite: use path string so query is not
    // dropped by relay.fetch(original Request). Other Requests keep native body.
    const rebuildMessageGet =
      input instanceof Request
      && method === 'GET'
      && shouldInjectIncludeReasoningFalse(method, resolveInputPathname(input));
    doFetch = rebuildMessageGet
      ? () => relay.fetch(relayPath, {
        ...requestInit,
        method: 'GET',
        headers,
        signal: requestInit.signal ?? input.signal,
      })
      : input instanceof Request
        ? () => relay.fetch(input, { ...requestInit, headers })
        : () => relay.fetch(relayPath, { ...requestInit, headers });
    url = relayPath;
  } else {
    const resolvedInput = resolveRuntimeFetchInput(input, effectiveQuery);
    const inputHeaders = resolvedInput instanceof Request ? resolvedInput.headers : undefined;
    const headers = await mergeHeaders(inputHeaders, requestInit.headers, shouldAttachRuntimeAuth(resolvedInput));
    url =
      resolvedInput instanceof Request ? resolvedInput.url
      : resolvedInput instanceof URL ? resolvedInput.toString()
      : String(resolvedInput);
    method = String(
      requestInit.method ?? (resolvedInput instanceof Request ? resolvedInput.method : 'GET'),
    ).toUpperCase();
    const inferredPriority = requestInit.priority ?? getRuntimeRequestPriority(method, url);
    const networkRequestInit = inferredPriority
      ? { ...requestInit, priority: inferredPriority }
      : requestInit;
    doFetch = resolvedInput instanceof Request
      ? () => fetch(new Request(resolvedInput, { ...networkRequestInit, headers }))
      : () => fetch(resolvedInput, { ...networkRequestInit, headers });
  }

  const request = doFetch;
  const rawInput = input instanceof Request ? input.url : input.toString();
  const runtimeRequest = Boolean(relay && relayPath !== null) || isRuntimeRequestUrl(url) || shouldResolveFetchInput(rawInput);
  doFetch = async () => notifyAuthRejection(await request(), url, runtimeKey, authGeneration, runtimeRequest);

  // A Request always carries a (possibly default) signal; treat any Request, or
  // an explicit init.signal, as "has signal" and skip coalescing for safety.
  const hasSignal = requestInit.signal != null || input instanceof Request;

  const key = coalesceReadKey(
    method,
    url,
    hasSignal,
    authGeneration,
    authGeneration === getRuntimeAuthGeneration(),
    relay && relayPath !== null ? relay : null,
  );
  if (!key) return doFetch();

  const existing = READ_COALESCE.get(key);
  if (existing) return existing.then((res) => res.clone());

  const pending = doFetch();
  READ_COALESCE.set(key, pending);
  pending.then(
    () => READ_COALESCE.delete(key),
    () => READ_COALESCE.delete(key),
  );
  return pending.then((res) => res.clone());
};

let runtimeFetchBridgeInstalled = false;

export const installRuntimeFetchBridge = (): void => {
  if (runtimeFetchBridgeInstalled || typeof window === 'undefined') return;
  runtimeFetchBridgeInstalled = true;

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const relayResponse = await tryRelayFetch(input, init ?? {});
    if (relayResponse) return relayResponse;
    if (typeof input === 'string') {
      if (!shouldResolveFetchInput(input)) {
        try {
          const url = new URL(input);
          if (isActiveRuntimeServiceUrl(url)) {
            const headers = await mergeHeaders(undefined, init?.headers);
            return nativeFetch(input, { ...init, headers });
          }
        } catch {
          // Non-URL fetch inputs should fall through unchanged.
        }
        return nativeFetch(input, init);
      }
      const headers = await mergeHeaders(undefined, init?.headers);
      return nativeFetch(buildRuntimeFetchUrl(input), { ...init, headers });
    }

    if (input instanceof URL) {
      const raw = input.toString();
      if (!shouldResolveFetchInput(raw)) {
        if (isActiveRuntimeServiceUrl(input)) {
          const headers = await mergeHeaders(undefined, init?.headers);
          return nativeFetch(input, { ...init, headers });
        }
        return nativeFetch(input, init);
      }
      const headers = await mergeHeaders(undefined, init?.headers);
      return nativeFetch(buildRuntimeFetchUrl(raw), { ...init, headers });
    }

    if (input instanceof Request) {
      if (!shouldResolveFetchInput(input.url)) {
        try {
          const url = new URL(input.url);
          if (isActiveRuntimeServiceUrl(url)) {
            const headers = await mergeHeaders(input.headers, init?.headers);
            return nativeFetch(new Request(input, { ...init, headers }));
          }
        } catch {
          // Non-URL request inputs should fall through unchanged.
        }
        return nativeFetch(input, init);
      }
      const headers = await mergeHeaders(input.headers, init?.headers);
      const target = buildRuntimeFetchUrl(input.url);
      const request = target === input.url ? input : new Request(target, input);
      const response = await nativeFetch(new Request(request, { ...init, headers }));
      if (response.status >= 500) {
        let path = target;
        try {
          path = new URL(target).pathname;
        } catch {
          // Keep the relative route when URL parsing is unavailable.
        }
        console.error(
          '[runtime-fetch] server request failed',
          { method: request.method, path, status: response.status, statusText: response.statusText },
          new Error(`runtime fetch received HTTP ${response.status}`),
        );
      }
      return response;
    }

    return nativeFetch(input, init);
  };
  const runtimeBridgeFetch = window.fetch;
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = input instanceof Request ? input.url : input.toString();
    const runtimeKey = getRuntimeKey();
    const generation = getRuntimeAuthGeneration();
    const runtimeRequest = shouldResolveFetchInput(raw) || isRuntimeRequestUrl(raw)
      || Boolean(getActiveRelayTunnel() && extractRelayPath(input) !== null);
    return notifyAuthRejection(await runtimeBridgeFetch(input, init), raw, runtimeKey, generation, runtimeRequest);
  };
};
