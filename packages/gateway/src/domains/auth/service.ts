import { guard } from 'radashi';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { jwtVerify, SignJWT } from 'jose';
import { GatewayConfig, type GatewayConfigData } from '../../core/config.ts';
import { errorToHttpResponse } from '../../core/errors.ts';
import { isAllowedWsPath, isSsePath, RouteTier, type GatewayMiddleware, type GatewayRouter, type RouteContext } from '../../core/router.ts';
import { createPairingStore, createRemoteClientStore, isClientActive, type PublicClient } from './client-auth.ts';
import { httpError, optionalString, readBody, route } from './http.ts';
import { createPasskeys } from './passkeys.ts';
import { isNetworkExposedBindHost, isRequestOriginAllowed, isSecureRequest, requestOrigin, assertSafeBindHost } from './security.ts';
import { createSettingsFile } from './settings-file.ts';

export * from './security.ts';

export const SESSION_COOKIE_NAME = 'yuri_ui_session';
export const URL_TOKEN_QUERY_PARAM = 'yuri_url_token';
const URL_TOKEN_PREFIX = 'yuri_url_';
const URL_TOKEN_TTL_MS = 60_000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const TRUSTED_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 5 * 60 * 1000;
const RATE_LOCKOUT_MS = 15 * 60 * 1000;
const PREVIEW_PROXY_PATH = /^(?:\/api\/hosts\/[^/]+)?\/api\/preview\/proxy\//;
const RELAY_HEADER = 'x-yuri-relay-connection';

export type AuthInfo = NonNullable<RouteContext['auth']> & { readonly sessionToken?: string };

export interface AuthRelayHooks {
  readonly getPairingCandidate?: (input: { ensureEnabled: boolean; relayUrl?: string }) => Promise<Record<string, unknown> | null>;
  readonly getPairingCandidates?: () => Promise<Array<Record<string, unknown>>>;
  readonly getStatus?: () => Promise<Record<string, unknown>>;
  readonly reconcile?: () => Promise<void>;
  readonly getServerId?: () => Promise<string | null>;
}

export interface AuthSecurityOptions {
  /** Require a paired/bearer client even when no UI password is configured. */
  readonly requireClientAuth?: boolean;
  /** URL tokens are consumed by the first request that uses them. */
  readonly urlTokenSingleUse?: boolean;
  /** The socket peer address; a Web `Request` does not carry it. */
  readonly getClientIp?: (request: Request) => string | null;
  /** Read the client address from `X-Forwarded-For`. Only safe behind a reverse proxy that appends it. */
  readonly trustProxy?: boolean;
  readonly pairingTtlMs?: number;
  readonly version?: string;
  readonly getHealthSnapshot?: () => Record<string, unknown>;
  readonly getServerLabel?: () => string;
  readonly getDirectCandidateUrls?: (request: Request) => string[];
}

const readCookie = (request: Request, name: string): string | null => {
  for (const segment of (request.headers.get('cookie') ?? '').split(';')) {
    const [key, ...rest] = segment.split('=');
    if (key?.trim() !== name) continue;
    const value = rest.join('=').trim();
    try {
      return decodeURIComponent(value) || null;
    } catch {
      return value || null;
    }
  }
  return null;
};

const sessionCookie = (request: Request, token: string, ttlMs: number): string => {
  const maxAge = Math.floor(ttlMs / 1000);
  const expires = new Date(maxAge === 0 ? 0 : Date.now() + ttlMs).toUTCString();
  return [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAge}`,
    `Expires=${expires}`,
    ...(isSecureRequest(request) ? ['Secure'] : []),
  ].join('; ');
};

const bearerToken = (request: Request): string | null =>
  request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || null;

const isUpgrade = (request: Request) => request.headers.get('upgrade')?.toLowerCase() === 'websocket';

/**
 * URL tokens authenticate only preview proxy requests, allowlisted WebSocket upgrades and `GET`
 * event streams (`EventSource` cannot send headers).
 */
export function canUseUrlToken(request: Request): boolean {
  const { pathname } = new URL(request.url);
  if (PREVIEW_PROXY_PATH.test(pathname)) return true;
  if (isUpgrade(request)) return isAllowedWsPath(pathname);
  return request.method === 'GET' && isSsePath(pathname);
}

const normalizePassword = (value: string) => value.normalize().trim();

/** `scrypt$<saltHex>$<hashHex>` */
export function hashPassword(password: string, salt: Buffer = crypto.randomBytes(16)): string {
  return `scrypt$${salt.toString('hex')}$${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}

export function verifyPasswordHash(password: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'hex');
  if (expected.length !== 64) return false;
  return crypto.timingSafeEqual(crypto.scryptSync(password, Buffer.from(salt, 'hex'), 64), expected);
}

export function createRateLimiter(maxAttempts: number) {
  const records = new Map<string, { count: number; last: number; lockedUntil?: number }>();
  return {
    /** Returns the retry delay in seconds when locked, otherwise 0. */
    check(key: string): number {
      const now = Date.now();
      const record = records.get(key);
      if (!record) return 0;
      if (record.lockedUntil) {
        if (now < record.lockedUntil) return Math.ceil((record.lockedUntil - now) / 1000);
        records.delete(key);
        return 0;
      }
      if (now - record.last > RATE_WINDOW_MS) {
        records.delete(key);
        return 0;
      }
      if (record.count < maxAttempts) return 0;
      record.lockedUntil = now + RATE_LOCKOUT_MS;
      return Math.ceil(RATE_LOCKOUT_MS / 1000);
    },
    fail(key: string) {
      const now = Date.now();
      if (records.size > 10_000) records.clear();
      const record = records.get(key);
      records.set(key, { count: record && now - record.last <= RATE_WINDOW_MS ? record.count + 1 : 1, last: now });
    },
    clear: (key: string) => void records.delete(key),
  };
}

export function createAuthSecurity(config: GatewayConfigData, options: AuthSecurityOptions = {}) {
  const password = normalizePassword(config.uiPassword ?? '');
  const enabled = password.length > 0;
  const requireClientAuth = options.requireClientAuth === true;
  const singleUse = options.urlTokenSingleUse !== false;
  const settings = createSettingsFile(config);
  const clients = createRemoteClientStore(path.join(config.dataDir, 'remote-clients.json'));
  const pairing = createPairingStore(path.join(config.dataDir, 'client-pairing-sessions.json'), clients, options.pairingTtlMs);
  const urlTokens = new Map<string, { sessionToken: string; clientId?: string; expiresAt: number }>();
  const loginLimiter = createRateLimiter(Number(process.env.YURI_RATE_LIMIT_MAX_ATTEMPTS) || 10);
  const noIpLimiter = createRateLimiter(Number(process.env.YURI_RATE_LIMIT_NO_IP_MAX_ATTEMPTS) || 3);
  const redeemLimiter = createRateLimiter(10);
  const presence = new Map<string, number>();
  let relayHooks: AuthRelayHooks = {};

  // Salted per boot: the plain password comes from the environment and is never persisted.
  const passwordHash = enabled ? hashPassword(password) : '';
  const verifyPassword = (candidate: unknown) =>
    enabled && typeof candidate === 'string' && verifyPasswordHash(normalizePassword(candidate), passwordHash);

  const secretFile = path.join(config.dataDir, 'jwt-secret');
  const writeSecret = () => {
    const secret = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(secretFile, secret, { mode: 0o600 });
    return secret;
  };
  const readSecret = () => {
    if (process.env.OPENCODE_JWT_SECRET) return process.env.OPENCODE_JWT_SECRET;
    try {
      const existing = fs.readFileSync(secretFile, 'utf8').trim();
      if (existing) return existing;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return writeSecret();
  };

  let jwtSecret = new Uint8Array();
  let passkeys: ReturnType<typeof createPasskeys> | null = null;
  const applySecret = (secret: string) => {
    jwtSecret = new TextEncoder().encode(secret);
    passkeys?.dispose();
    passkeys = createPasskeys({
      storeFile: path.join(config.dataDir, 'ui-passkeys.json'),
      passwordBinding: crypto.createHmac('sha256', jwtSecret).update(password).digest('hex'),
      getPublicOrigin: async () => (await settings.read()).publicOrigin,
    });
  };
  if (enabled) applySecret(readSecret());

  const isSessionValid = async (token: string | null): Promise<boolean> => {
    if (!enabled || !token) return false;
    return (await guard(async () => {
      await jwtVerify(token, jwtSecret);
      return true;
    })) ?? false;
  };

  const issueSession = async (request: Request, trustDevice: boolean) => {
    const ttlMs = trustDevice ? TRUSTED_SESSION_TTL_MS : SESSION_TTL_MS;
    const token = await new SignJWT({ type: 'ui-session' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setJti(crypto.randomUUID())
      .setExpirationTime(`${ttlMs / 1000}s`)
      .sign(jwtSecret);
    return { token, ttlMs, cookie: sessionCookie(request, token, ttlMs) };
  };

  const issueUrlToken = (sessionToken: string, clientId?: string) => {
    const now = Date.now();
    for (const [token, entry] of urlTokens) if (entry.expiresAt <= now) urlTokens.delete(token);
    const token = `${URL_TOKEN_PREFIX}${crypto.randomBytes(24).toString('base64url')}`;
    const expiresAt = now + URL_TOKEN_TTL_MS;
    urlTokens.set(token, { sessionToken, clientId, expiresAt });
    return { token, expiresAt };
  };

  const useUrlToken = async (request: Request, consume: boolean) => {
    if (!canUseUrlToken(request)) return null;
    const token = new URL(request.url).searchParams.get(URL_TOKEN_QUERY_PARAM);
    if (!token?.startsWith(URL_TOKEN_PREFIX)) return null;
    const entry = urlTokens.get(token);
    if (!entry || entry.expiresAt <= Date.now()) {
      urlTokens.delete(token);
      return null;
    }
    // Delete before awaiting so two concurrent requests cannot both spend it.
    if (consume && singleUse) urlTokens.delete(token);
    if (!entry.clientId) return { entry, client: null };
    const client = await clients.get(entry.clientId);
    return client && isClientActive(client) ? { entry, client } : null;
  };

  const authenticateBearer = async (request: Request): Promise<PublicClient | null> => {
    const token = bearerToken(request);
    if (!token) return null;
    return (await guard(() => clients.authenticateBearerToken(token, request.headers.has(RELAY_HEADER) ? 'relay' : 'direct'))) ?? null;
  };

  const clientInfo = (client: PublicClient, method: AuthInfo['method']): AuthInfo => ({
    authenticated: true,
    method,
    clientId: client.id,
    usesRelay: client.usesRelay,
    sessionToken: `client:${client.id}`,
  });

  const authenticate = async (request: Request, input: { allowUrlToken?: boolean } = {}): Promise<AuthInfo | null> => {
    const cookie = readCookie(request, SESSION_COOKIE_NAME);
    if (await isSessionValid(cookie)) return { authenticated: true, method: 'cookie', sessionToken: cookie! };
    if (input.allowUrlToken !== false) {
      const url = await useUrlToken(request, true);
      if (url) {
        return {
          authenticated: true,
          method: 'url-token',
          clientId: url.client?.id,
          usesRelay: url.client?.usesRelay,
          sessionToken: url.entry.sessionToken,
        };
      }
    }
    const client = await authenticateBearer(request);
    if (client) return clientInfo(client, client.authMethod === 'pairing' ? 'pairing' : 'bearer');
    if (!enabled && !requireClientAuth) {
      return {
        authenticated: true,
        method: isNetworkExposedBindHost(config.host) ? 'none' : 'loopback',
        sessionToken: cookie ?? undefined,
      };
    }
    return null;
  };

  /** Relay traffic is admitted only for a live pairing credential that was issued for relay use. */
  const authorizeRelayRequest = async (request: Request): Promise<boolean> => {
    const { pathname } = new URL(request.url);
    if (request.method === 'GET' && pathname === '/health' && !request.headers.has('upgrade')) return true;
    // Pairing redeems its one-time secret before a client credential exists.
    if (request.method === 'POST' && pathname === '/api/client-auth/pairing/redeem') return true;
    try {
      // Peek only: the loopback request that follows is the one that spends the token.
      const url = await useUrlToken(request, false);
      const client = url ? url.client : await authenticateBearer(request);
      return Boolean(
        client && client.usesRelay === true && client.authMethod === 'pairing' && client.pairingId && isClientActive(client),
      );
    } catch {
      return false;
    }
  };

  const authorizeUpgrade = async (
    request: Request,
  ): Promise<{ ok: true; auth: AuthInfo } | { ok: false; status: 401 | 403; reason: string }> => {
    // Reject a foreign origin before spending a single-use token.
    const locked = enabled || requireClientAuth;
    if (locked || request.headers.has('origin')) {
      if (!isRequestOriginAllowed(request, (await settings.read()).publicOrigin)) {
        return { ok: false, status: 403, reason: 'Invalid origin' };
      }
    }
    const auth = await authenticate(request);
    return auth ? { ok: true, auth } : { ok: false, status: 401, reason: 'UI authentication required' };
  };

  /** Stable identity for per-browser state (push subscriptions, visibility). */
  const ensureSessionToken = async (request: Request): Promise<{ token: string; setCookie?: string } | null> => {
    const auth = await authenticate(request, { allowUrlToken: false });
    if (!auth) return null;
    if (auth.sessionToken) return { token: auth.sessionToken };
    const token = crypto.randomBytes(32).toString('base64url');
    return { token, setCookie: sessionCookie(request, token, SESSION_TTL_MS) };
  };

  const trackPresence = (clientId: string | undefined): (() => void) => {
    if (!clientId) return () => {};
    presence.set(clientId, (presence.get(clientId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (presence.get(clientId) ?? 1) - 1;
      if (next <= 0) presence.delete(clientId);
      else presence.set(clientId, next);
    };
  };

  return {
    enabled,
    requireClientAuth,
    config,
    options,
    settings,
    clients,
    pairing,
    passkeys: () => passkeys,
    assertSafeBindHost: () => assertSafeBindHost(config),
    verifyPassword,
    isSessionValid,
    hasSession: (request: Request) => isSessionValid(readCookie(request, SESSION_COOKIE_NAME)),
    issueSession,
    clearSessionCookie: (request: Request) => sessionCookie(request, '', 0),
    issueUrlToken,
    authenticate,
    authorizeRelayRequest,
    authorizeUpgrade,
    ensureSessionToken,
    loginLimiter,
    noIpLimiter,
    redeemLimiter,
    trackPresence,
    connectedClientIds: () => new Set(presence.keys()),
    setRelayHooks: (hooks: AuthRelayHooks) => void (relayHooks = hooks),
    relayHooks: () => relayHooks,
    /** Global sign-out: drops passkeys, rotates the session secret and revokes outstanding URL tokens. */
    reset(): number {
      if (!enabled) throw httpError(400, 'UI password not configured');
      if (process.env.OPENCODE_JWT_SECRET) throw httpError(400, 'Global sign-out is unavailable while OPENCODE_JWT_SECRET is set');
      const cleared = passkeys!.clearAll();
      urlTokens.clear();
      applySecret(writeSecret());
      return cleared;
    },
    dispose() {
      urlTokens.clear();
      presence.clear();
      passkeys?.dispose();
    },
  };
}

export type AuthSecurity = ReturnType<typeof createAuthSecurity>;

/** A UI session, local desktop shell, or password-authenticated SSH desktop operator; never a paired remote client or relayed request. */
export async function isGatewayOwner(ctx: RouteContext, auth: AuthSecurity): Promise<boolean> {
  if (ctx.headers.has(RELAY_HEADER)) return false;
  const identity = ctx.auth ?? await auth.authenticate(ctx.request, { allowUrlToken: false });
  if (!identity?.authenticated || identity.usesRelay || identity.method === 'url-token' || identity.method === 'pairing') return false;
  if (!identity.clientId) return identity.method === 'cookie' ||
    (identity.method === 'loopback' && !ctx.headers.has('authorization') && !ctx.query.has(URL_TOKEN_QUERY_PARAM));
  if (identity.method !== 'bearer') return false;
  const client = await auth.clients.get(identity.clientId);
  if (client?.usesRelay) return false;
  return client?.clientKind === 'desktop-local'
    || (client?.clientKind === 'desktop' && client.authMethod === 'password');
}

export class AuthSecurityService extends Context.Service<AuthSecurityService, AuthSecurity>()(
  '@yuriai/gateway/AuthSecurityService',
) {}

export const AuthSecurityServiceLive = (options: AuthSecurityOptions = {}) =>
  Layer.effect(
    AuthSecurityService,
    Effect.gen(function* () {
      const config = yield* GatewayConfig;
      return yield* Effect.acquireRelease(
        Effect.sync(() => createAuthSecurity(config, options)),
        (service) => Effect.sync(() => service.dispose()),
      );
    }),
  );

const isPublicPath = (method: string, pathname: string) =>
  method === 'POST' && pathname === '/api/client-auth/pairing/redeem';

/**
 * Gates `/api/*`. `/auth/*` and `/health` enforce their own rules, and static assets are public.
 * `allow` lets a domain with a stricter capability check (preview proxy) admit a request itself.
 */
export function createAuthMiddleware(
  service: AuthSecurity,
  options: {
    allow?: (ctx: RouteContext) => boolean;
    authenticateInternal?: (ctx: RouteContext) => RouteContext['auth'] | null;
  } = {},
): GatewayMiddleware {
  return (ctx, next) => {
    const pathname = ctx.url.pathname.toLowerCase();
    const guarded = pathname === '/api' || pathname.startsWith('/api/');
    const method = ctx.request.method.toUpperCase();
    if (!guarded || method === 'OPTIONS' || isPublicPath(method, ctx.url.pathname)) return next(ctx);
    const internalAuth = options.authenticateInternal?.(ctx);
    if (internalAuth) return next({ ...ctx, auth: internalAuth });
    if (options.allow?.(ctx)) return next(ctx);
    return Effect.promise(() => service.authenticate(ctx.request)).pipe(
      Effect.flatMap((auth) =>
        auth
          ? next({ ...ctx, auth })
          : Effect.succeed(
              Response.json(
                { error: 'UI authentication required', locked: true },
                {
                  status: 401,
                  headers: {
                    ...(service.enabled ? { 'Set-Cookie': service.clearSessionCookie(ctx.request) } : {}),
                    // GUI plugin responses are never cacheable, including this rejection.
                    ...(pathname === '/api/plugin/gui' ? { 'Cache-Control': 'private, no-store' } : {}),
                  },
                },
              ),
            ),
      ),
    );
  };
}

const NO_STORE = { 'Cache-Control': 'no-store' };

export interface RegisterAuthRouteHooks {
  readonly version?: string;
  readonly onClientRevoked?: (clientId: string) => void;
}

export function registerAuthRoutes(
  router: GatewayRouter,
  service: AuthSecurity,
  hooks?: RegisterAuthRouteHooks,
): void {
  const tier = RouteTier.YURI_STATUS_AND_AUTH;
  const { options } = service;
  const serverId = async () => (await service.relayHooks().getServerId?.().catch(() => null)) ?? null;
  const reconcileRelay = () => void service.relayHooks().reconcile?.().catch(() => {});
  const serverLabel = () => options.getServerLabel?.() ?? os.hostname();
  const UNKNOWN_PEER = 'unknown-peer';
  // The last `X-Forwarded-For` hop is the one the trusted proxy wrote; earlier ones are caller-controlled.
  const clientIp = (request: Request) =>
    (options.trustProxy === true ? request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() : undefined)
    || options.getClientIp?.(request)
    || UNKNOWN_PEER;

  router.get('/health', route(async () => {
    const id = await serverId();
    return Response.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      yuriVersion: hooks?.version ?? options.version,
      runtime: service.config.runtime,
      ...(id ? { serverId: id } : {}),
      ...options.getHealthSnapshot?.(),
    });
  }), tier);

  router.get('/auth/session', route(async ({ request }) => {
    if (await service.hasSession(request)) return Response.json({ authenticated: true });
    if (!service.enabled && !service.requireClientAuth) return Response.json({ authenticated: true, disabled: true });
    const auth = await service.authenticate(request);
    if (auth) return Response.json({ authenticated: true, ...(service.enabled ? {} : { disabled: true }), scope: 'client' });
    return Response.json(
      { authenticated: false, locked: true },
      { status: 401, headers: { 'Set-Cookie': service.clearSessionCookie(request) } },
    );
  }), tier);

  const issueClientToken = async (request: Request, body: Record<string, unknown>, authMethod: string, ttlMs: number) => {
    if (body.issueClientToken !== true) return {};
    // managedSsh requests device persistence. Authority comes from password sign-in
    // on the loopback-only SSH host, never from the client label or flag alone.
    const managedDesktop = service.config.runtime === 'ssh-remote'
      && !isNetworkExposedBindHost(service.config.host)
      && !request.headers.has(RELAY_HEADER)
      && authMethod === 'password'
      && body.clientKind === 'desktop'
      && body.trustDevice === true
      && body.managedSsh === true;
    const result = await service.clients.createClient({
      label: body.clientLabel,
      expiresAt: managedDesktop ? null : new Date(Date.now() + ttlMs).toISOString(),
      clientKind: body.clientKind,
      dedupeKey: body.dedupeKey,
      authMethod,
      deviceName: body.deviceName,
      devicePlatform: body.devicePlatform,
      deviceModel: body.deviceModel,
      appVersion: body.appVersion,
    });
    return { clientToken: result.token, client: result.client };
  };

  const signIn = async (request: Request, body: Record<string, unknown>, authMethod: string) => {
    const session = await service.issueSession(request, body.trustDevice === true);
    return Response.json(
      { authenticated: true, ...(await issueClientToken(request, body, authMethod, session.ttlMs)) },
      { headers: { ...NO_STORE, 'Set-Cookie': session.cookie } },
    );
  };

  router.post('/auth/session', route(async ({ request }) => {
    if (!service.enabled) throw httpError(400, 'UI password not configured');
    const key = clientIp(request);
    const limiter = key === UNKNOWN_PEER ? service.noIpLimiter : service.loginLimiter;
    const retryAfter = limiter.check(key);
    if (retryAfter) {
      return Response.json(
        { error: 'Too many login attempts, please try again later', retryAfter },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } },
      );
    }
    const body = await readBody(request);
    if (!service.verifyPassword(body.password)) {
      limiter.fail(key);
      return Response.json(
        { error: 'Invalid credentials' },
        { status: 401, headers: { 'Set-Cookie': service.clearSessionCookie(request) } },
      );
    }
    limiter.clear(key);
    return signIn(request, body, 'password');
  }), tier);

  router.delete('/auth/session', route(({ request }) =>
    Response.json({ authenticated: false }, { headers: { 'Set-Cookie': service.clearSessionCookie(request) } })), tier);

  router.post('/auth/url-token', route(async ({ request }) => {
    const auth = await service.authenticate(request, { allowUrlToken: false });
    if (!auth) return Response.json({ error: 'UI authentication required', locked: true }, { status: 401 });
    const receipt = service.issueUrlToken(auth.sessionToken ?? 'local', auth.clientId);
    // Relay invokes the router in-process, where the HTTP listener cannot supply Date.
    const date = new Date(receipt.expiresAt - URL_TOKEN_TTL_MS).toUTCString();
    return Response.json(receipt, { headers: { ...NO_STORE, Date: date } });
  }), tier);

  const passkeys = () => {
    const controller = service.passkeys();
    if (!controller) throw httpError(400, 'UI password not configured');
    return controller;
  };
  const sessionOnly = (handler: (ctx: RouteContext) => Promise<Response> | Response) =>
    route(async (ctx) => {
      if (service.enabled ? !(await service.hasSession(ctx.request)) : service.requireClientAuth) {
        return errorToHttpResponse(httpError(401, 'UI session authentication required', 'SESSION_REQUIRED'));
      }
      return handler(ctx);
    });

  router.get('/auth/passkey/status', route(({ request }) =>
    Response.json(service.passkeys()?.status(request) ?? { enabled: false, hasPasskeys: false, passkeyCount: 0, rpID: null })), tier);
  router.post('/auth/passkey/authenticate/options', route(async ({ request }) =>
    Response.json(await passkeys().beginAuthentication(request))), tier);
  router.post('/auth/passkey/authenticate/verify', route(async ({ request }) => {
    const body = await readBody(request);
    await passkeys().finishAuthentication(body);
    return signIn(request, body, 'passkey');
  }), tier);
  router.post('/auth/passkey/register/options', sessionOnly(async ({ request }) =>
    Response.json(await passkeys().beginRegistration(request, (await readBody(request)).label))), tier);
  router.post('/auth/passkey/register/verify', sessionOnly(async ({ request }) =>
    Response.json(await passkeys().finishRegistration(await readBody(request)))), tier);
  router.get('/api/passkeys', sessionOnly(({ request }) =>
    Response.json({ passkeys: service.passkeys()?.list(request) ?? [] })), tier);
  router.delete('/api/passkeys/:id', sessionOnly(({ request, params }) =>
    Response.json(passkeys().revoke(request, params.id!))), tier);
  router.post('/api/auth/reset', sessionOnly(({ request }) => {
    const clearedPasskeys = service.reset();
    return Response.json(
      { cleared: true, clearedPasskeys, signedOutEverywhere: true },
      { headers: { 'Set-Cookie': service.clearSessionCookie(request) } },
    );
  }), tier);

  // Client management. URL tokens never authorize these routes.
  const operator = (client: PublicClient | null) => client?.clientKind === 'desktop-local' || client?.clientKind === 'desktop';
  const managed = (
    handler: (ctx: RouteContext, actor: PublicClient | null) => Promise<Response>,
    input: { operatorOnly?: boolean } = {},
  ) =>
    route(async (ctx) => {
      const auth = await service.authenticate(ctx.request, { allowUrlToken: false });
      if (!auth) throw httpError(401, 'UI authentication required');
      const actor = auth.clientId ? await service.clients.get(auth.clientId) : null;
      if (input.operatorOnly && auth.clientId && !operator(actor)) throw httpError(403, 'Operator access required');
      return handler(ctx, actor);
    });
  const assertSelfOrOperator = (actor: PublicClient | null, id: string, message: string) => {
    if (actor && !operator(actor) && actor.id !== id) throw httpError(403, message);
  };

  router.get('/api/client-auth/clients', managed(async (_ctx, actor) => {
    const connected = service.connectedClientIds();
    const list = actor && !operator(actor) ? [actor] : await service.clients.list();
    return Response.json({
      clients: list.map((client) => ({ ...client, connected: isClientActive(client) && connected.has(client.id) })),
      currentClientId: actor?.id ?? null,
    });
  }), tier);
  router.post('/api/client-auth/clients', managed(async ({ request }) => {
    const body = await readBody(request);
    const result = await service.clients.createClient({ label: body.label, clientKind: body.clientKind, dedupeKey: body.dedupeKey });
    return Response.json(result, { status: 201, headers: NO_STORE });
  }, { operatorOnly: true }), tier);
  router.patch('/api/client-auth/clients/:id', managed(async ({ request, params }, actor) => {
    assertSelfOrOperator(actor, params.id!, 'Client tokens can only rename themselves');
    const client = await service.clients.rename(params.id!, (await readBody(request)).label);
    if (!client) throw httpError(404, 'Client not found');
    return Response.json({ client });
  }), tier);
  router.delete('/api/client-auth/clients/:id', managed(async ({ params }, actor) => {
    assertSelfOrOperator(actor, params.id!, 'Client tokens can only revoke themselves');
    const result = await service.clients.revoke(params.id!);
    if (!result.revoked) throw httpError(404, 'Client not found');
    hooks?.onClientRevoked?.(params.id!);
    reconcileRelay();
    return Response.json(result);
  }), tier);
  router.delete('/api/client-auth/clients', managed(async () => {
    const result = await service.clients.purgeRevoked();
    reconcileRelay();
    return Response.json(result);
  }, { operatorOnly: true }), tier);

  router.get('/api/client-auth/pairing/transports', managed(async ({ request }) => {
    const directUrls = options.getDirectCandidateUrls?.(request) ?? [];
    const relayStatus = await service.relayHooks().getStatus?.().catch(() => null);
    const relayAvailable = relayStatus?.hostAllowed === true;
    const payload: Record<string, unknown> = {
      local: requestOrigin(request),
      lan: directUrls[0] ?? null,
      relayAvailable,
      serverName: os.hostname(),
    };
    if (relayAvailable && relayStatus) {
      if (typeof relayStatus.relayUrl === 'string') payload.relayUrl = relayStatus.relayUrl;
      if (Array.isArray(relayStatus.relayUrls)) payload.relayUrls = relayStatus.relayUrls;
      if (Array.isArray(relayStatus.endpoints)) payload.relayEndpoints = relayStatus.endpoints;
      if (typeof relayStatus.relayUrlLocked === 'boolean') payload.relayUrlLocked = relayStatus.relayUrlLocked;
    }
    return Response.json(payload, { headers: NO_STORE });
  }, { operatorOnly: true }), tier);
  router.post('/api/client-auth/pairing/sessions', managed(async ({ request }, actor) => {
    const body = await readBody(request);
    let relayUrl: string | undefined;
    if (body.relayUrl !== undefined) {
      const value = optionalString(body.relayUrl);
      if (!value || !/^wss?:\/\//i.test(value)) throw httpError(400, 'Relay URL must use ws:// or wss://');
      relayUrl = value;
    }
    const candidates: Array<Record<string, unknown>> = [];
    if (body.includeDirect !== false) {
      const direct = optionalString(body.serverUrl) ?? requestOrigin(request);
      candidates.push({ type: direct.startsWith('https:') ? 'tunnel' : 'lan', url: direct, priority: 10 });
    }
    if (body.includeRelay !== false) {
      try {
        const candidate = await service.relayHooks().getPairingCandidate?.({ ensureEnabled: body.includeRelay === true, relayUrl });
        if (candidate) candidates.push(candidate);
      } catch (error) {
        // A relay failure must not break direct pairing.
        if (relayUrl || body.includeDirect === false) throw error;
      }
    }
    const relay = candidates.find((candidate) => candidate.type === 'relay');
    const result = await service.pairing.create({
      label: body.label,
      allowedClientKinds: body.allowedClientKinds,
      createdByClientId: actor?.id,
      usesRelay: Boolean(relay),
      relayUrl: relay?.relayUrl,
    });
    reconcileRelay();
    return Response.json({ ...result, server: { label: serverLabel(), candidates } }, { status: 201, headers: NO_STORE });
  }, { operatorOnly: true }), tier);
  router.get('/api/client-auth/pairing/sessions', managed(async () =>
    Response.json({ pending: await service.pairing.listPending() }, { headers: NO_STORE }), { operatorOnly: true }), tier);
  router.delete('/api/client-auth/pairing/sessions/:id', managed(async ({ params }) => {
    const result = await service.pairing.cancel(params.id!);
    if (!result.cancelled) throw httpError(404, 'Pairing session not found');
    reconcileRelay();
    return Response.json(result);
  }, { operatorOnly: true }), tier);
  router.get('/api/client-auth/connection/candidates', managed(async ({ request }) => {
    const candidates: Array<Record<string, unknown>> = (options.getDirectCandidateUrls?.(request) ?? [])
      .map((url) => ({ type: 'lan', url, priority: 10 }));
    candidates.push(...((await service.relayHooks().getPairingCandidates?.().catch(() => [])) ?? []));
    const id = await serverId();
    return Response.json({ label: serverLabel(), ...(id ? { serverId: id } : {}), candidates }, { headers: NO_STORE });
  }), tier);

  router.post('/api/client-auth/pairing/redeem', route(async ({ request }) => {
    const key = clientIp(request);
    const retryAfter = service.redeemLimiter.check(key);
    if (retryAfter) {
      return Response.json(
        { error: 'Invalid or expired pairing session' },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } },
      );
    }
    const body = await readBody(request);
    service.redeemLimiter.fail(key);
    const result = await service.pairing.redeem({ ...body, viaRelay: request.headers.has(RELAY_HEADER) });
    service.redeemLimiter.clear(key);
    reconcileRelay();
    return Response.json(
      {
        ok: true,
        server: { label: serverLabel(), url: requestOrigin(request), fingerprint: result.pairing.fingerprint },
        client: result.client,
        clientToken: result.token,
      },
      { headers: NO_STORE },
    );
  }), tier);
}
