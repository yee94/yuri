import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayConfig, GatewayConfigLive, type GatewayConfigData } from '../../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive, type PublishEventInput } from '../../core/event-bus.ts';
import { NativeEngine, NativeEngineLive } from '../../core/native-engine.ts';
import { GatewayRouter } from '../../core/router.ts';
import { openSqliteDb, SqliteManagerLive } from '../../core/sqlite.ts';
import { createRemoteHostsService } from '../remote-hosts/service.ts';
import {
  NotificationsService,
  NotificationsServiceLive,
  registerNotificationRoutes,
  type NotificationsOptions,
} from '../notifications/service.ts';
import { createNativeNotificationStream } from '../notifications/native-stream.ts';
import { RealtimeService, RealtimeServiceLive, registerRealtimeRoutes, resolveRealtimeProxyTarget } from '../realtime/service.ts';
import { encodeFrameBatch } from '../relay/batch.ts';
import { createFrameDecryptor, createFrameEncryptor, createHostHandshake } from '../relay/e2ee.ts';
import { RelayHostService, RelayHostServiceLive, isRelayHostRuntime, registerRelayRoutes } from '../relay/service.ts';
import { createTunnelHost, isTunnelHttpPathAllowed, isTunnelWsPathAllowed, TunnelFrameType } from '../relay/tunnel-host.ts';
import type { DialUpstreamSocket, UpstreamSocketEvents } from '../realtime/upstream-ws.ts';
import {
  AuthSecurityService,
  AuthSecurityServiceLive,
  assertSafeBindHost,
  createAuthMiddleware,
  hashPassword,
  isRequestOriginAllowed,
  isSafePublicHttpsUrl,
  registerAuthRoutes,
  sanitizeForwardHeaders,
  verifyPasswordHash,
  type AuthSecurityOptions,
} from './service.ts';

const ORIGIN = 'http://127.0.0.1:3456';
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-gw-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

interface HarnessOptions {
  config?: Partial<GatewayConfigData>;
  auth?: AuthSecurityOptions;
  notifications?: Omit<NotificationsOptions, 'auth'>;
  proxy?: { apiBaseUrl: string; requestHeaders: Record<string, string> };
  fetch?: typeof fetch;
  dial?: DialUpstreamSocket;
}

async function harness(options: HarnessOptions = {}) {
  const dataDir = options.config?.dataDir ?? tempDir();
  const base = Layer.mergeAll(
    GatewayConfigLive({ runtime: 'test', devMode: false, uiPassword: null, host: '127.0.0.1', ...options.config, dataDir }),
    SqliteManagerLive,
  );
  const layer = Layer.mergeAll(
    RealtimeServiceLive,
    NotificationsServiceLive(options.notifications),
    RelayHostServiceLive({ dial: options.dial }),
  ).pipe(
    Layer.provideMerge(Layer.mergeAll(AuthSecurityServiceLive(options.auth), CanonicalEventBusLive, NativeEngineLive)),
    Layer.provideMerge(base),
  );
  const runtime = ManagedRuntime.make(layer);
  const services = await runtime.runPromise(
    Effect.gen(function* () {
      return {
        config: yield* GatewayConfig,
        bus: yield* CanonicalEventBus,
        engine: yield* NativeEngine,
        auth: yield* AuthSecurityService,
        realtime: yield* RealtimeService,
        notifications: yield* NotificationsService,
        relay: yield* RelayHostService,
      };
    }),
  );
  cleanups.push(() => runtime.dispose());

  const router = new GatewayRouter();
  router.use(createAuthMiddleware(services.auth));
  registerAuthRoutes(router, services.auth);
  registerRealtimeRoutes(router, services.realtime, {
    auth: services.auth,
    getRuntimeConfig: () => options.proxy,
    fetch: options.fetch,
  });
  registerNotificationRoutes(router, services.notifications);
  registerRelayRoutes(router, services.relay, services.auth);

  const call = (url: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    Effect.runPromise(
      router.handle(
        new Request(`${ORIGIN}${url}`, {
          method: init.method ?? 'GET',
          headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
          body: init.body ? JSON.stringify(init.body) : undefined,
        }),
      ),
    );
  const publish = (input: PublishEventInput) => Effect.runPromise(services.bus.publish(input));
  return { ...services, router, call, publish, dataDir, dispose: () => runtime.dispose() };
}

function sseReader(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  cleanups.push(() => reader.cancel().catch(() => {}));
  return async (): Promise<any> => {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = block.split('\n').find((line) => line.startsWith('data: '));
        if (data) return JSON.parse(data.slice(6));
        continue;
      }
      const { done, value } = await reader.read();
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
    }
  };
}

const upgrade = (url: string, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${url}`, { headers: { upgrade: 'websocket', origin: ORIGIN, ...headers } });

it.each(['global', '/workspace/repo'])('forwards content once when two gateways subscribe to each other on %s', async directory => {
  const a = await harness(), b = await harness();
  const link = async (local: typeof a, peer: typeof a) => {
    const db = await openSqliteDb(':memory:');
    const received: string[] = [];
    const service = createRemoteHostsService({
      config: { ...local.config, runtime: 'desktop', remoteHostsAdapter: { listHosts: () => [{ id: 'peer', baseUrl: ORIGIN }] } },
      db, authorize: () => 'fixture',
      fetchImpl: (async (url: string, init: RequestInit) => {
        const target = new URL(url);
        if (target.pathname === '/api/event') return peer.realtime.createSseResponse({
          scope: 'directory', directory: target.searchParams.get('directory')!, includeReasoning: true, targetFilter: () => true,
        }, init.signal ?? undefined);
        return peer.call(target.pathname);
      }) as typeof fetch,
      publishEvent(event) {
        if (event.type !== 'yuri:host-event') return;
        received.push(String((event.properties.payload as Record<string, unknown>).type));
        // Bound a regression before the nested envelopes exhaust the test process.
        if (received.length < 12) local.bus.publishSync!(event);
      },
    });
    cleanups.push(() => { service.close(); db.close(); });
    service.register(local.router);
    return received;
  };
  const atA = await link(a, b), atB = await link(b, a);
  for (const side of [a, b]) {
    const response = await side.call('/api/hosts/peer/subscriptions', { method: 'POST', body: { directory } });
    expect(response.status).toBe(200);
  }
  await a.publish({ type: 'yuri:host-status', targetHostId: 'peer', directory, properties: { hostId: 'peer' } });
  await b.publish({ type: 'yuri:session-work', directory, properties: { type: 'yuri:host-event', properties: {} } });
  await a.publish({ type: 'message.part.delta', directory, properties: { delta: 'hello' } });
  await b.publish({ type: 'session.idle', directory, properties: { sessionID: 's' } });
  await vi.waitFor(() => {
    expect(atB).toContain('message.part.delta');
    expect(atA).toContain('session.idle');
  });
  expect(atA.filter(type => type !== 'yuri:session-status')).toEqual(['yuri:content-ready', 'session.idle']);
  expect(atB).toEqual(['yuri:content-ready', 'message.part.delta']);
});

describe('ui auth', () => {
  it('does not grant a permanent token for retired managed SSH requests', async () => {
    const h = await harness({ config: { runtime: 'ssh-remote', uiPassword: 'pw' } });
    const login = await h.call('/auth/session', {
      method: 'POST',
      body: { password: 'pw', issueClientToken: true, trustDevice: true, clientKind: 'desktop', managedSsh: true },
    });
    expect(login.headers.get('set-cookie')).toContain('Max-Age=604800');
    const { clientToken, client } = await login.json() as { clientToken: string; client: { id: string } };
    const status = async () => (await h.call('/api/sessions/status', {
      headers: { authorization: `Bearer ${clientToken}` },
    })).status;
    expect(await status()).toBe(200);
    const later = Date.now() + 8 * 86_400_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      expect(await status()).toBe(401);
      await h.auth.clients.revoke(client.id);
      expect(await status()).toBe(401);
    } finally {
      clock.mockRestore();
    }
  });

  it('signs in with a password and gates /api with a HttpOnly SameSite cookie', async () => {
    const h = await harness({ config: { uiPassword: 'correct horse' } });
    expect((await h.call('/api/sessions/status')).status).toBe(401);
    expect((await h.call('/health')).status).toBe(200);
    expect((await h.call('/api/plugin/gui?id=x')).headers.get('cache-control')).toBe('private, no-store');
    expect((await h.call('/auth/session', { method: 'POST', body: { password: 'nope' } })).status).toBe(401);

    const login = await h.call('/auth/session', { method: 'POST', body: { password: 'correct horse' } });
    expect(login.status).toBe(200);
    const setCookie = login.headers.get('set-cookie')!;
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    const cookie = setCookie.split(';')[0]!;
    expect((await h.call('/api/sessions/status', { headers: { cookie } })).status).toBe(200);

    expect((await h.call('/api/auth/reset', { method: 'POST', headers: { cookie } })).status).toBe(200);
    expect((await h.call('/api/sessions/status', { headers: { cookie } })).status).toBe(401);
  });

  it.each([
    ['ordinary desktop', 'ssh-remote', '127.0.0.1', false, 'desktop', true, false],
    ['web host', 'web', '127.0.0.1', true, 'desktop', true, false],
    ['LAN listener', 'ssh-remote', '0.0.0.0', true, 'desktop', true, false],
    ['mobile', 'ssh-remote', '127.0.0.1', true, 'mobile', true, false],
    ['untrusted', 'ssh-remote', '127.0.0.1', true, 'desktop', false, false],
    ['relay', 'ssh-remote', '127.0.0.1', true, 'desktop', true, true],
  ] as const)('keeps the session deadline for %s', async (_, runtime, host, managedSsh, clientKind, trustDevice, relay) => {
    const h = await harness({ config: { runtime, host, uiPassword: 'pw' } });
    const login = await h.call('/auth/session', {
      method: 'POST',
      headers: relay ? { 'x-yuri-relay-connection': 'test' } : {},
      body: { password: 'pw', issueClientToken: true, trustDevice, clientKind, managedSsh },
    });
    expect(login.status).toBe(200);
    const { client } = await login.json() as { client: { expiresAt: string; createdAt: string } };
    expect((Date.parse(client.expiresAt) - Date.parse(client.createdAt)) / 3_600_000).toBeCloseTo(trustDevice ? 168 : 12);
  });

  it('does not parse a non-JSON login body', async () => {
    const h = await harness({ config: { uiPassword: 'pw' } });
    const response = await h.call('/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: { password: 'pw' },
    });
    expect(response.status).toBe(401);
  });

  it('hashes passwords with a salted scrypt record', () => {
    const [first, second] = [hashPassword('pw'), hashPassword('pw')];
    expect(first).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expect(first).not.toBe(second);
    expect(verifyPasswordHash('pw', first)).toBe(true);
    expect(verifyPasswordHash('pW', first)).toBe(false);
    for (const bad of ['', 'scrypt$00$00', 'sha256$00$00']) expect(verifyPasswordHash('pw', bad)).toBe(false);
  });

  it('does not let a spoofed X-Forwarded-For bypass the login limit unless the proxy is trusted', async () => {
    const attempt = async (h: Awaited<ReturnType<typeof harness>>, forwarded: string) =>
      (await h.call('/auth/session', {
        method: 'POST',
        body: { password: 'nope' },
        headers: { 'x-forwarded-for': forwarded },
      })).status;

    const direct = await harness({ config: { uiPassword: 'pw' } });
    const statuses = [];
    for (let i = 0; i < 4; i += 1) statuses.push(await attempt(direct, `10.0.0.${i}`));
    expect(statuses).toEqual([401, 401, 401, 429]);

    const proxied = await harness({ config: { uiPassword: 'pw' }, auth: { trustProxy: true } });
    for (let i = 0; i < 4; i += 1) expect(await attempt(proxied, `10.0.0.${i}`)).toBe(401);
    const appended = [];
    for (let i = 0; i < 11; i += 1) appended.push(await attempt(proxied, `spoof-${i}, 192.0.2.1`));
    expect(appended.at(-1)).toBe(429);
  });

  it('includes the mint time when an authenticated client requests a URL token through the in-process router', async () => {
    const h = await harness({ config: { uiPassword: 'pw' } });
    const client = await h.auth.clients.createClient({ authMethod: 'password' });
    const response = await h.call('/auth/url-token', {
      method: 'POST',
      headers: { authorization: `Bearer ${client.token}` },
    });
    expect(response.status).toBe(200);
    const { expiresAt } = await response.json() as { expiresAt: number };
    const date = response.headers.get('date');
    expect(date).toBe(new Date(expiresAt - 60_000).toUTCString());
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('limits URL tokens to allowlisted upgrades, event streams and preview paths, once', async () => {
    const h = await harness({ config: { uiPassword: 'pw' } });
    const issue = () => h.auth.issueUrlToken('session').token;

    for (const url of ['/api/sessions/status', '/api/session', '/api/fs/raw', '/api/eventful']) {
      expect(await h.auth.authenticate(new Request(`${ORIGIN}${url}?yuri_url_token=${issue()}`))).toBeNull();
    }
    for (const url of ['/api/event', '/api/global/event', '/api/yuri/events', '/api/terminal/t1/stream']) {
      expect(await h.auth.authenticate(new Request(`${ORIGIN}${url}?yuri_url_token=${issue()}`)))
        .toMatchObject({ method: 'url-token' });
      for (const method of ['POST', 'DELETE']) {
        expect(await h.auth.authenticate(new Request(`${ORIGIN}${url}?yuri_url_token=${issue()}`, { method }))).toBeNull();
      }
    }
    expect(await h.auth.authenticate(upgrade(`/api/unknown/ws?yuri_url_token=${issue()}`))).toBeNull();
    expect(await h.auth.authenticate(new Request(`${ORIGIN}/api/preview/proxy/abc/?yuri_url_token=${issue()}`)))
      .toMatchObject({ method: 'url-token' });

    const url = `/api/global/event/ws?yuri_url_token=${issue()}`;
    expect(await h.auth.authorizeUpgrade(upgrade(url, { origin: 'https://evil.example' }))).toMatchObject({ status: 403 });
    expect(await h.auth.authorizeUpgrade(upgrade(url))).toMatchObject({ ok: true });
    expect(await h.auth.authorizeUpgrade(upgrade(url))).toMatchObject({ status: 401 });
  });
});

describe('client auth and removed legacy pairing', () => {
  it('removes legacy device pairing store/routes without exposing unauthenticated or relay bypasses', async () => {
    const h = await harness({ config: { uiPassword: 'pw' } });
    expect('pairing' in h.auth).toBe(false);
    expect('redeemLimiter' in h.auth).toBe(false);

    // Unauthenticated requests to removed pairing redeem MUST fail with 401 (no longer public)
    expect((await h.call('/api/client-auth/pairing/redeem', { method: 'POST', body: { pairingId: 'pair_1', secret: 's' } })).status).toBe(401);
    expect(
      await h.auth.authorizeRelayRequest(new Request(`${ORIGIN}/api/client-auth/pairing/redeem`, { method: 'POST' })),
    ).toBe(false);

    // Authenticated owner requests to all legacy pairing/candidate/client-mint endpoints return 404 no-store
    const login = await h.call('/auth/session', { method: 'POST', body: { password: 'pw' } });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const ownerHeaders = { cookie };

    const removedEndpoints: Array<[string, string, unknown?]> = [
      ['GET', '/api/client-auth/pairing/transports'],
      ['GET', '/api/client-auth/pairing/sessions'],
      ['POST', '/api/client-auth/pairing/sessions', { label: 'Phone' }],
      ['DELETE', '/api/client-auth/pairing/sessions/pair_deadbeef'],
      ['POST', '/api/client-auth/pairing/redeem', { pairingId: 'pair_1', secret: 's' }],
      ['GET', '/api/client-auth/connection/candidates'],
      ['POST', '/api/client-auth/clients', { label: 'Direct Mint', clientKind: 'desktop-local' }],
    ];
    for (const [method, url, body] of removedEndpoints) {
      const res = await h.call(url, { method, body, headers: ownerHeaders });
      expect(res.status, `${method} ${url}`).toBe(404);
      expect(res.headers.get('cache-control')).toContain('no-store');
    }
  });

  it('stores only hashed client tokens, tracks use and revokes without widening legacy pairing privileges', async () => {
    const h = await harness({ config: { runtime: 'ssh-remote', uiPassword: 'pw' } });
    const login = await h.call('/auth/session', {
      method: 'POST',
      body: { password: 'pw', issueClientToken: true, trustDevice: true, clientKind: 'desktop', managedSsh: true },
    });
    expect(login.status).toBe(200);
    const { clientToken, client } = (await login.json()) as { clientToken: string; client: { id: string } };

    const stored = fs.readFileSync(path.join(h.dataDir, 'remote-clients.json'), 'utf8');
    expect(stored).not.toContain(clientToken);
    const ownerHeaders = { authorization: `Bearer ${clientToken}` };
    expect((await h.call('/api/sessions/status', { headers: ownerHeaders })).status).toBe(200);
    expect((await h.auth.clients.get(client.id))!.lastUsedAt).not.toBeNull();
    // Password SSH desktop token is NOT a relay pairing token
    expect(await h.auth.authorizeRelayRequest(new Request(`${ORIGIN}/api/x`, { headers: ownerHeaders }))).toBe(false);

    // A leftover on-disk legacy pairing client (even desktop) MUST NOT be promoted to operator/owner
    const legacyPairedDesktop = await h.auth.clients.createClient({
      label: 'Legacy Paired Desktop',
      clientKind: 'desktop',
      authMethod: 'pairing',
      pairingId: 'pair_legacy',
      usesRelay: false,
    });
    const legacyHeaders = { authorization: `Bearer ${legacyPairedDesktop.token}` };
    expect(await h.auth.authenticate(new Request(`${ORIGIN}/api/x`, { headers: legacyHeaders }))).toBeNull();
    expect((await h.call('/api/client-auth/clients', { headers: legacyHeaders })).status).toBe(401);
    // Operator (SSH password desktop) can list all and revoke clients
    const ownerList = (await (await h.call('/api/client-auth/clients', { headers: ownerHeaders })).json()) as {
      clients: Array<{ id: string }>;
    };
    expect(ownerList.clients.map((c) => c.id)).toContain(legacyPairedDesktop.client.id);
    expect((await h.call(`/api/client-auth/clients/${legacyPairedDesktop.client.id}`, { method: 'DELETE', headers: ownerHeaders })).status).toBe(200);
    expect((await h.call('/api/sessions/status', { headers: legacyHeaders })).status).toBe(401);

    await h.auth.clients.revoke(client.id);
    expect((await h.call('/api/sessions/status', { headers: ownerHeaders })).status).toBe(401);
  });

  it('dedupes by dedupeKey + usesRelay + relayUrl and refuses non-pairing relay access', async () => {
    const h = await harness();
    const direct = await h.auth.clients.createClient({ dedupeKey: 'phone' });
    await h.auth.clients.createClient({ dedupeKey: 'phone', usesRelay: true, relayUrl: 'wss://a.example/ws' });
    await h.auth.clients.createClient({ dedupeKey: 'phone', usesRelay: true, relayUrl: 'wss://b.example/ws' });
    expect(await h.auth.clients.list()).toHaveLength(3);
    await h.auth.clients.createClient({ dedupeKey: 'phone' });
    expect(await h.auth.clients.list()).toHaveLength(3);
    expect(await h.auth.clients.authenticateBearerToken(direct.token)).toBeNull();

    const relayBearer = await h.auth.clients.createClient({ usesRelay: true });
    const request = new Request(`${ORIGIN}/api/x`, { headers: { authorization: `Bearer ${relayBearer.token}` } });
    expect(await h.auth.authorizeRelayRequest(request)).toBe(false);
  });
});

describe('security', () => {
  it('guards unauthenticated LAN binds', () => {
    const unsafe = { uiPassword: null, allowUnauthenticatedLan: false };
    expect(() => assertSafeBindHost({ ...unsafe, host: '0.0.0.0' })).toThrow(/without UI authentication/);
    expect(() => assertSafeBindHost({ ...unsafe, host: '192.168.1.2' })).toThrow();
    for (const host of ['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1']) {
      expect(() => assertSafeBindHost({ ...unsafe, host })).not.toThrow();
    }
    expect(() => assertSafeBindHost({ ...unsafe, host: '0.0.0.0', allowUnauthenticatedLan: true })).not.toThrow();
    expect(() => assertSafeBindHost({ ...unsafe, host: '0.0.0.0', uiPassword: 'pw' })).not.toThrow();
  });

  it('rejects CRLF header injection, private SSRF targets and foreign origins', () => {
    expect(
      sanitizeForwardHeaders({ 'X-Ok': 'yes', 'X-Bad': 'a\r\nSet-Cookie: x', 'X\nName': 'v', Authorization: 'Bearer s' }),
    ).toEqual({ 'X-Ok': 'yes' });
    expect(isSafePublicHttpsUrl('https://push.example.com/send/abc')).toBe(true);
    for (const url of ['http://push.example.com', 'https://127.0.0.1/x', 'https://[::ffff:127.0.0.1]/', 'https://10.0.0.1', 'https://169.254.169.254', 'https://localhost']) {
      expect(isSafePublicHttpsUrl(url)).toBe(false);
    }
    const from = (origin: string) => new Request(`${ORIGIN}/api/event/ws`, { headers: { origin } });
    for (const origin of ['yuri-ui://app', 'capacitor://localhost', 'https://localhost', 'http://localhost:3456', ORIGIN]) {
      expect(isRequestOriginAllowed(from(origin))).toBe(true);
    }
    expect(isRequestOriginAllowed(from('https://evil.example'))).toBe(false);
  });
});

describe('realtime event streams', () => {
  const part = { id: 'p1', messageID: 'm1', type: 'reasoning', text: 'secret thought' };

  it('replays after Last-Event-ID, then ready, then live events', async () => {
    const h = await harness();
    const first = await h.publish({ type: 'session.updated', properties: { n: 1 } });
    await h.publish({ type: 'session.updated', properties: { n: 2 } });
    const next = sseReader(await h.call('/api/global/event', { headers: { 'last-event-id': String(first.seq) } }));
    expect((await next()).payload.properties.n).toBe(2);
    expect(await next()).toEqual({ type: 'ready', scope: 'global' });
    await h.publish({ type: 'session.updated', properties: { n: 3 } });
    expect((await next()).payload.properties.n).toBe(3);
  });

  it('keeps delivering when the client cursor is ahead of the server', async () => {
    const h = await harness();
    const next = sseReader(await h.call('/api/global/event', { headers: { 'last-event-id': '999999' } }));
    expect((await next()).type).toBe('ready');
    await h.publish({ type: 'session.updated', properties: { n: 1 } });
    expect((await next()).payload.properties.n).toBe(1);
  });

  it('strips reasoning outbound only', async () => {
    const h = await harness();
    const stored = await h.publish({ type: 'message.updated', properties: { parts: [part, { id: 'p2', type: 'text' }] } });
    await h.publish({ type: 'message.part.updated', properties: { part } });
    await h.publish({ type: 'message.part.delta', properties: { messageID: 'm1', partID: 'p1', delta: 'x' } });

    const next = sseReader(await h.call('/api/global/event?includeReasoning=false&lastEventId=0'));
    expect((await next()).payload.properties.parts).toEqual([{ id: 'p2', type: 'text' }]);
    expect((await next()).type).toBe('ready');
    expect(stored.properties.parts).toHaveLength(2);
    const replay = await Effect.runPromise(h.bus.replaySince(0));
    expect((replay[0]!.properties.parts as unknown[]).length).toBe(2);
  });

  it('keeps text deltas for a live-only stream that connects mid-part', async () => {
    const h = await harness();
    await h.publish({ type: 'message.part.updated', properties: { part } });
    await h.publish({ type: 'message.part.updated', properties: { part: { id: 'p2', messageID: 'm1', type: 'text', text: '' } } });

    const next = sseReader(await h.call('/api/global/event?includeReasoning=false'));
    expect((await next()).type).toBe('ready');
    await h.publish({ type: 'message.part.delta', properties: { messageID: 'm1', partID: 'p1', field: 'text', delta: 'hidden' } });
    await h.publish({ type: 'message.part.delta', properties: { messageID: 'm1', partID: 'p2', field: 'text', delta: 'visible' } });
    await h.publish({ type: 'message.part.delta', properties: { messageID: 'm1', partID: 'p9', field: 'text', delta: 'unknown' } });
    await h.publish({ type: 'session.updated', properties: { n: 1 } });
    const delivered = [await next(), await next()];
    expect(delivered.map((frame) => frame.payload.properties.delta ?? frame.payload.type)).toEqual(['visible', 'session.updated']);
  });

  it('ships L1 diff summaries without patch bodies', async () => {
    const h = await harness();
    const diffs = [{ file: 'a.ts', additions: 1, deletions: 0, patch: 'PATCH-BODY', before: 'OLD' }];
    await h.publish({ type: 'session.diff', properties: { diff: diffs } });
    await h.publish({ type: 'message.updated', properties: { info: { summary: { diffs } } } });
    const next = sseReader(await h.call('/api/global/event?lastEventId=0'));
    const events = [await next(), await next()];
    expect(JSON.stringify(events)).not.toMatch(/PATCH-BODY|OLD/);
    expect(events[1].payload.properties.info.summary).toMatchObject({ diffCount: 1, hasDiffs: true });
    expect(diffs[0]!.patch).toBe('PATCH-BODY');
  });

  it('projects session work without bodies or commands and scopes by directory', async () => {
    const h = await harness();
    const next = sseReader(await h.call('/api/yuri/events'));
    expect((await next()).type).toBe('ready');
    await h.publish({
      type: 'shell.created',
      directory: '/repo',
      properties: { info: { id: 'sh1', command: 'cat SECRET', metadata: { sessionID: 's1' } } },
    });
    const work = await next();
    expect(work.type).toBe('yuri:session-work');
    expect(JSON.stringify(work)).not.toContain('SECRET');

    const scoped = sseReader(await h.call('/api/event?directory=/a'));
    expect((await scoped()).type).toBe('ready');
    await h.publish({ type: 'session.updated', directory: '/b', properties: { n: 'b' } });
    await h.publish({ type: 'session.updated', directory: '/a', properties: { n: 'a' } });
    expect((await scoped()).properties.n).toBe('a');
  });

  it('hides yuri:host-* events unless a target filter grants the host', async () => {
    const h = await harness();
    await h.publish({ type: 'yuri:host-status', properties: { hostId: 'h1' } });
    await h.publish({ type: 'yuri:host-status', properties: { hostId: 'h2' } });
    await h.publish({ type: 'session.updated', properties: { n: 1 } });
    const closed = sseReader(await h.call('/api/global/event?lastEventId=0'));
    expect((await closed()).payload.type).toBe('session.updated');

    const granted: string[] = [];
    h.realtime.attach(
      { scope: 'global', afterSeq: 0, includeReasoning: true, targetFilter: (id) => id === 'h2' },
      { event: (frame) => granted.push(String((frame.payload.properties as any).hostId ?? 'other')), ready: () => {} },
    )();
    expect(granted).toEqual(['h2', 'other']);
  });

  it('serves the event WebSocket as replay then ready and refuses unauthenticated sockets', async () => {
    const h = await harness({ config: { uiPassword: 'pw' } });
    await h.publish({ type: 'session.updated', properties: { n: 1 } });
    const url = new URL(`${ORIGIN}/api/global/event/ws?lastEventId=0`);
    const open = async (authenticated: boolean) => {
      const frames: any[] = [];
      const close = vi.fn();
      const ws = { id: crypto.randomUUID(), path: url.pathname, data: {}, send: (d: any) => frames.push(JSON.parse(d)), close };
      const handler = h.router.matchWs(url.pathname)!.handler;
      const request = upgrade(`${url.pathname}${url.search}`);
      await handler.open!(ws, {
        request,
        url,
        params: {},
        query: url.searchParams,
        headers: request.headers,
        ...(authenticated ? { auth: { authenticated: true, method: 'cookie' as const } } : {}),
      });
      await handler.close!(ws, 1000, '');
      return { frames, close };
    };
    expect((await open(true)).frames.map((f) => f.type)).toEqual(['event', 'ready']);
    const refused = await open(false);
    expect(refused.frames).toEqual([]);
    expect(refused.close).toHaveBeenCalledWith(1008, expect.any(String));
  });
});

describe('realtime proxy', () => {
  const config = { apiBaseUrl: 'https://runtime.example', requestHeaders: { 'X-Runtime': '1', Authorization: 'Bearer s' } };
  const resolve = (target: string, kind: 'sse' | 'ws' = 'sse') =>
    resolveRealtimeProxyTarget(new URL(`${ORIGIN}/api/yuri/realtime-proxy/${kind}?url=${encodeURIComponent(target)}`), config, kind);

  it('allows only the runtime origin and allowlisted paths', () => {
    expect(resolve('https://runtime.example/api/global/event')?.headers).toEqual({ 'X-Runtime': '1' });
    expect(resolve('wss://runtime.example/api/terminal/ws', 'ws')).not.toBeNull();
    expect(resolve('https://evil.example/api/global/event')).toBeNull();
    expect(resolve('https://runtime.example:8443/api/global/event')).toBeNull();
    expect(resolve('https://runtime.example/api/config')).toBeNull();
    expect(resolve('https://runtime.example/api/event/../config')).toBeNull();
    expect(resolve('wss://runtime.example/api/other/ws', 'ws')).toBeNull();
    expect(resolve('https://runtime.example/api/yuri/realtime-proxy/sse')).toBeNull();
    expect(resolve('https://runtime.example/api/event\r\nX: 1')).toBeNull();
  });

  it('requires auth and an allowed origin, and never forwards Authorization', async () => {
    const upstream = vi.fn(async () => new Response('data: 1\n\n', { headers: { 'content-type': 'text/event-stream' } }));
    const h = await harness({ proxy: config, fetch: upstream as unknown as typeof fetch });
    const url = `/api/yuri/realtime-proxy/sse?url=${encodeURIComponent('https://runtime.example/api/global/event')}`;
    expect((await h.call(url, { headers: { origin: 'https://evil.example' } })).status).toBe(403);
    const ok = await h.call(url, { headers: { origin: 'yuri-ui://app', authorization: 'Bearer local' } });
    expect(await ok.text()).toBe('data: 1\n\n');
    expect(upstream).toHaveBeenCalledTimes(1);
    const init = (upstream.mock.calls[0] as unknown[])[1] as RequestInit;
    expect(init.headers).toEqual({ 'X-Runtime': '1' });
    expect(init.redirect).toBe('manual');

    const locked = await harness({ config: { uiPassword: 'pw' }, proxy: config });
    expect((await locked.call(url, { headers: { origin: 'yuri-ui://app' } })).status).toBe(401);
  });
});

describe('notifications', () => {
  const sessions: Record<string, { parentID?: string; title: string; directory: string }> = {
    root: { title: 'Root', directory: '/repo' },
    child: { parentID: 'root', title: 'Child', directory: '/repo' },
  };
  const loadSession = async (id: string) => sessions[id] ?? null;
  const settings = (dir: string) =>
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ nativeNotificationsEnabled: true }));

  it('persists unread state across reopen and clears only the observed revision', async () => {
    const dataDir = tempDir();
    const first = await harness({ config: { dataDir }, notifications: { loadSession } });
    await first.publish({ type: 'session.execution.succeeded', properties: { sessionID: 'root' } });
    await vi.waitFor(() => expect(first.notifications.unread.snapshot().sessions.root?.unreadCount).toBe(1));
    await first.dispose();

    const second = await harness({ config: { dataDir }, notifications: { loadSession } });
    const snapshot = (await (await second.call('/api/yuri/session-unread')).json()) as any;
    expect(snapshot.sessions.root).toMatchObject({ unreadCount: 1, directory: '/repo' });
    const mark = async (expectedRevision: number) =>
      (await (await second.call('/api/yuri/session-unread/root', { method: 'PUT', body: { unread: false, expectedRevision } })).json()) as any;
    expect((await mark(snapshot.sessions.root.revision - 1)).sessions.root.unreadCount).toBe(1);
    expect((await mark(snapshot.sessions.root.revision)).sessions.root.unreadCount).toBe(0);
  });

  it('self-heals unread_meta watermark when existing rows have higher revisions', async () => {
    const dataDir = tempDir();
    const dbPath = path.join(dataDir, 'session-unread.sqlite');
    const first = await harness({ config: { dataDir }, notifications: { loadSession } });
    await first.dispose();

    const { openSqliteDb } = await import('../../core/sqlite.ts');
    const rawDb = await openSqliteDb(dbPath);
    try {
      rawDb.prepare('UPDATE unread_meta SET revision = 4 WHERE id = 1').run();
      rawDb
        .prepare(
          `INSERT OR REPLACE INTO session_unread
           (id, directory, unreadCount, hasError, manual, revision, terminal, eventAt, sequence)
           VALUES ('root', '/repo', 1, 0, 0, 11369, 1, 1000, 10)`,
        )
        .run();
    } finally {
      rawDb.close();
    }

    const healed = await harness({ config: { dataDir }, notifications: { loadSession } });
    healed.notifications.unread.backfillScheduledTasks(() => new Map([['root', '["p1","t1"]']]));
    healed.notifications.unread.backfillScheduledTasks(() => { throw new Error('already migrated'); });
    const snapshot = (await (await healed.call('/api/yuri/session-unread')).json()) as any;
    expect(snapshot.revision).toBe(11369);
    expect(snapshot.sessions.root).toMatchObject({ unreadCount: 1, revision: 11369, directory: '/repo', scheduledTaskKey: '["p1","t1"]' });

    const next = (await (
      await healed.call('/api/yuri/session-unread/root', {
        method: 'PUT',
        body: { unread: false, expectedRevision: 11369 },
      })
    ).json()) as any;
    expect(next.revision).toBe(11370);
    expect(next.sessions.root).toMatchObject({ unreadCount: 0, revision: 11370 });
  });

  it('publishes yuri:session-unread-changed with revision and occurredAt over /api/yuri/events', async () => {
    const h = await harness({ notifications: { loadSession } });
    const next = sseReader(await h.call('/api/yuri/events'));
    expect((await next()).type).toBe('ready');

    const nextUnreadChanged = async () => {
      for (let i = 0; i < 8; i += 1) {
        const frame = await next();
        if (frame.type === 'yuri:session-unread-changed') return frame;
      }
      throw new Error('Expected yuri:session-unread-changed frame');
    };

    await h.publish({ type: 'session.execution.succeeded', properties: { sessionID: 'root' } });
    const onComplete = await nextUnreadChanged();
    expect(onComplete.type).toBe('yuri:session-unread-changed');
    expect(onComplete.properties).toEqual({
      revision: expect.any(Number),
      occurredAt: expect.any(Number),
    });
    const rev1 = onComplete.properties.revision as number;

    const readRes = await h.call('/api/yuri/session-unread/root', {
      method: 'PUT',
      body: { unread: false, expectedRevision: rev1 },
    });
    expect(readRes.status).toBe(200);
    const onRead = await nextUnreadChanged();
    expect(onRead.type).toBe('yuri:session-unread-changed');
    expect(onRead.properties.revision).toBeGreaterThan(rev1);
    expect(typeof onRead.properties.occurredAt).toBe('number');

    const unreadRes = await h.call('/api/yuri/session-unread/root', {
      method: 'PUT',
      body: { unread: true },
    });
    expect(unreadRes.status).toBe(200);
    const onUnread = await nextUnreadChanged();
    expect(onUnread.type).toBe('yuri:session-unread-changed');
    expect(onUnread.properties.revision).toBeGreaterThan(onRead.properties.revision);
  });

  it('projects plugin.updated and config.updated into yuri:plugins-changed on /api/yuri/events without leaking raw properties', async () => {
    const h = await harness();
    const yuriNext = sseReader(await h.call('/api/yuri/events'));
    const globalNext = sseReader(await h.call('/api/global/event'));
    expect((await yuriNext()).type).toBe('ready');
    expect((await globalNext()).type).toBe('ready');

    await h.publish({ type: 'plugin.updated', properties: { secret: 'do-not-leak', id: 'demo' } });
    const yuriPlugin = await yuriNext();
    expect(yuriPlugin.type).toBe('yuri:plugins-changed');
    expect(yuriPlugin.properties).toEqual({
      source: 'plugin.updated',
      occurredAt: expect.any(Number),
    });
    const globalPlugin = await globalNext();
    expect(globalPlugin.payload.type).toBe('plugin.updated');

    await h.publish({ type: 'config.updated', properties: { token: 'do-not-leak' } });
    const yuriConfig = await yuriNext();
    expect(yuriConfig.type).toBe('yuri:plugins-changed');
    expect(yuriConfig.properties).toEqual({
      source: 'config.updated',
      occurredAt: expect.any(Number),
    });
    const globalConfig = await globalNext();
    expect(globalConfig.payload.type).toBe('config.updated');
  });

  it.each([true, false])('routes task completions independently of notifyOnCompletion=%s', async (notifyOnCompletion) => {
    const dataDir = tempDir();
    fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
      nativeNotificationsEnabled: true, notifyOnCompletion, notifyOnScheduledTasks: !notifyOnCompletion,
    }));
    const delivered: unknown[] = [];
    const h = await harness({
      config: { dataDir, onDesktopNotification: (payload) => delivered.push(payload.sessionId) },
      notifications: { loadSession: async (id) => id === 'task'
        ? { title: 'Nightly', metadata: { yuri: { scheduledTask: { taskID: 't1', runId: 'r1', projectId: '' } } } }
        : loadSession(id) },
    });
    for (const sessionID of notifyOnCompletion ? ['task', 'root'] : ['root', 'task']) {
      await h.publish({ type: 'session.execution.succeeded', properties: { sessionID } });
    }
    await vi.waitFor(() => expect(delivered).toEqual([notifyOnCompletion ? 'root' : 'task']));
    await vi.waitFor(() => expect(h.notifications.unread.snapshot().sessions.task).toMatchObject({ unreadCount: 1, scheduledTaskKey: '["","t1"]' }));
  });

  it('delivers fork completion as ordinary chat even with scheduled notifications disabled', async () => {
    const delivered: unknown[] = [];
    const h = await harness({
      config: { onDesktopNotification: (payload) => delivered.push(payload.sessionId) },
      notifications: { loadSession: async () => ({ title: '[Scheduled] Review (fork #1)', fork: { sessionID: 'source' },
        metadata: { yuri: { scheduledTask: { taskID: 'job', runId: 'r' } } } }) },
    });
    await h.auth.settings.update(current => ({ ...current, notifyOnScheduledTasks: false, notifyOnCompletion: true }));
    await h.publish({ type: 'session.execution.succeeded', properties: { sessionID: 'fork' } });
    await vi.waitFor(() => expect(delivered).toEqual(['fork']));
    expect(h.notifications.unread.snapshot().sessions.fork?.unreadCount).toBe(1);
    expect(h.notifications.unread.snapshot().sessions.fork?.scheduledTaskKey).toBeUndefined();
  });

  it('filters legacy scheduled failures but still asks for permission', async () => {
    const delivered: unknown[] = [];
    const h = await harness({
      config: { onDesktopNotification: (payload) => delivered.push(payload.kind) },
      notifications: { loadSession: async () => ({ title: '[Scheduled] Daily report 2026-03-15 00:05' }) },
    });
    await h.auth.settings.update((current) => ({ ...current, notifyOnScheduledTasks: false, notifyOnError: true }));
    for (const type of ['session.execution.failed', 'permission.asked']) {
      await h.publish({ type, properties: { sessionID: 'legacy', id: 'request' } });
    }
    await vi.waitFor(() => expect(delivered).toEqual(['permission']));
    expect(h.notifications.unread.snapshot().sessions.legacy?.scheduledTaskKey).toBe('legacy');
  });

  it('applies the scheduled switch to assistant task results and the master switch to both', async () => {
    const delivered: unknown[] = [];
    const h = await harness({ config: { onDesktopNotification: (payload) => delivered.push(payload.turnID) } });
    const send = async () => {
      for (const turnID of ['scheduled_bot_run_1', 'ordinary']) {
        await h.notifications.notifyContactTurn({ assistantID: 'bot', name: 'Bot', turnID, status: 'complete', body: 'done' });
      }
    };
    await h.auth.settings.update((current) => ({ ...current, notifyOnScheduledTasks: false, notifyOnAssistants: true }));
    await send();
    expect(delivered).toEqual(['ordinary']);
    await h.auth.settings.update((current) => ({ ...current, notifyOnScheduledTasks: true, notifyOnAssistants: false }));
    await send();
    expect(delivered).toEqual(['ordinary', 'scheduled_bot_run_1']);
    await h.auth.settings.update((current) => ({ ...current, nativeNotificationsEnabled: false, notifyOnAssistants: true }));
    await send();
    expect(delivered).toHaveLength(2);
  });

  it('suppresses child completion and holds the root until its family is idle', async () => {
    const dataDir = tempDir();
    const delivered: any[] = [];
    const h = await harness({
      config: { dataDir, onDesktopNotification: (payload) => delivered.push(payload) },
      notifications: { loadSession, retryMs: 10 },
    });
    const emit = (type: string, sessionID: string) => h.publish({ type, properties: { sessionID } });
    await emit('session.execution.started', 'root');
    await emit('session.execution.started', 'child');
    await emit('session.execution.succeeded', 'root');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(delivered).toEqual([]);
    await emit('session.execution.succeeded', 'child');
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered[0]).toMatchObject({ sessionId: 'root', kind: 'ready' });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(delivered).toHaveLength(1);
    expect(h.notifications.unread.snapshot().sessions.child).toBeUndefined();
  });

  it('does not treat unknown ancestry as a root completion', async () => {
    const dataDir = tempDir();
    settings(dataDir);
    const delivered: unknown[] = [];
    const h = await harness({
      config: { dataDir, onDesktopNotification: (payload) => delivered.push(payload) },
      notifications: { retryMs: 5 },
    });
    await h.publish({ type: 'session.execution.succeeded', properties: { sessionID: 'never-observed' } });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(delivered).toEqual([]);
    expect(h.notifications.unread.snapshot().sessions).toEqual({});
  });

  it('signals a native-stream gap for unknown, overflowed and expired cursors', async () => {
    let now = 0;
    const stream = createNativeNotificationStream({ now: () => now });
    const ready = async (lastEventId: string | null) => {
      const next = sseReader(stream.connect({ lastEventId }));
      let replayed = 0;
      for (;;) {
        const event = await next();
        if (event.type === 'ready') return { gap: event.gap, replayed };
        replayed += 1;
      }
    };
    stream.publish({ title: 'one' });
    const response = stream.connect({ lastEventId: null });
    const reader = response.body!.getReader();
    const id = new TextDecoder().decode((await reader.read()).value).match(/id: (\S+)/)![1]!;
    await reader.cancel();
    const epoch = id.split(':')[0];

    stream.publish({ title: 'two' });
    expect(await ready(id)).toEqual({ gap: false, replayed: 1 });
    expect(await ready('other-epoch:1')).toEqual({ gap: true, replayed: 0 });
    for (let i = 0; i < 200; i += 1) stream.publish({ title: `n${i}` });
    expect(await ready(`${epoch}:1`)).toEqual({ gap: true, replayed: 128 });
    now = 16 * 60_000;
    expect(await ready(`${epoch}:1`)).toEqual({ gap: true, replayed: 0 });
  });

  it('stores push registrations per session and rejects private endpoints', async () => {
    const h = await harness();
    const keys = (await (await h.call('/api/push/vapid-public-key')).json()) as { publicKey: string };
    expect(keys.publicKey.length).toBeGreaterThan(40);
    const subscribe = (endpoint: string) =>
      h.call('/api/push/subscribe', { method: 'POST', body: { endpoint, keys: { p256dh: 'p', auth: 'a' } } });
    expect((await subscribe('https://127.0.0.1/push')).status).toBe(400);
    const ok = await subscribe('https://push.example.com/abc');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('set-cookie')).toContain('yuri_ui_session=');
    expect(fs.readFileSync(path.join(h.dataDir, 'push-subscriptions.json'), 'utf8')).toContain('push.example.com');
    expect((await h.call('/api/push/apns-token', { method: 'POST', body: { token: 'abc' } })).status).toBe(200);
  });

  it('sends signed APNs alerts and updates and ends a registered Live Activity from Host events alone', async () => {
    const requests: Array<{ path: string; body: Record<string, any> }> = [];
    const activityToken = 'a'.repeat(64);
    const deviceToken = 'b'.repeat(64);
    const routeBinding = 'c'.repeat(64);
    let failEnd = true;
    const relay = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push({ path: req.url!, body });
      const failed = body.event === 'end' && failEnd;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body.tokens ? { results: body.tokens.map((token: string) => ({ token, ok: !failed })) } : { ok: true }));
    });
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => relay.close(() => resolve())));
    const address = relay.address();
    if (typeof address !== 'object' || !address) throw new Error('Missing test relay listener');
    vi.stubEnv('YURI_PUSH_RELAY_URL', `http://127.0.0.1:${address.port}`);
    vi.stubEnv('YURI_PUSH_APNS_ENV', 'production');
    cleanups.push(() => vi.unstubAllEnvs());

    const h = await harness({ notifications: { loadSession } });
    const bundleId = 'com.example.native';
    const register = (path: string, body: Record<string, unknown>) => h.call(`/api/push/${path}`, {
      method: 'POST', body: { ...body, bundleId },
    }).then((response) => response.json());
    expect(await register('apns-token', { token: deviceToken, routeBinding })).toEqual({ ok: true, routeBinding, deliveryConfigured: true });

    const startedAt = Math.floor(Date.now() / 1000) - 65;
    const eventVersion = Date.now() + 10;
    expect(await register('live-activity-token', {
      token: activityToken, activityId: 'card', sessionId: 'live', eventVersion,
      items: [{ sessionId: 'root', title: 'Root', status: 'working', startedAt }],
    })).toEqual({ ok: true, deliveryConfigured: true });

    await h.publish({ type: 'permission.asked', properties: { sessionID: 'root', id: 'p1' } });
    const updatePath = '/v1/push/live-activity';
    const cards = () => requests.filter((entry) => entry.path === updatePath).map((entry) => entry.body);
    await vi.waitFor(() => expect(cards()[0]?.contentState).toMatchObject({ status: 'permission', workingCount: 1 }), { timeout: 2_000 });
    expect(cards()[0]?.contentState.eventVersion).toBeGreaterThan(eventVersion);
    await vi.waitFor(() => expect(requests.find((entry) => entry.path === '/v1/push/send')?.body).toMatchObject({
      tokens: [deviceToken], env: 'production', title: 'Needs permission', data: { sessionId: 'root', routeBinding },
    }));

    await h.publish({ type: 'permission.replied', properties: { sessionID: 'root', requestID: 'p1' } });
    await h.publish({ type: 'session.execution.succeeded', properties: { sessionID: 'root' } });
    await h.notifications.liveActivity.flush();
    expect(cards().at(-1)).toMatchObject({
      event: 'end', env: 'production',
      contentState: { status: 'complete', workingCount: 0, items: [{ sessionID: 'root', status: 'complete', startedAt }] },
    });
    expect(await h.notifications.push.liveActivityTokens()).toHaveLength(1);
    failEnd = false;
    await h.notifications.liveActivity.flush();
    expect(await h.notifications.push.liveActivityTokens()).toEqual([]);
    await vi.waitFor(() => expect(requests.some(({ body }) => body.title === 'Task completed')).toBe(true));

    for (const { path, body } of requests) {
      const { ts, sig, publicKeyJwk, token, tokens, contentState: state } = body;
      let message = `${ts}.${token}.ios${body.kind ? `.${body.kind}` : ''}.${bundleId}`;
      if (path === '/v1/push/send') message = `${ts}.${tokens.join(',')}.${body.title}`;
      if (path === updatePath) {
        const items = state.items.map(({ sessionID, title, status, startedAt, endedAt }: Record<string, unknown>) =>
          ({ sessionID, title, status, startedAt, endedAt }));
        message = [ts, activityToken, body.event, state.status, state.eventVersion, state.updatedAt,
          state.endedAt, body.dismissalDate, body.staleDate, state.title, state.workingCount, JSON.stringify(items)].join('.');
      }
      expect(Object.keys(publicKeyJwk).sort()).toEqual(['crv', 'kty', 'x', 'y']);
      const key = crypto.createPublicKey({ key: publicKeyJwk, format: 'jwk' });
      expect(crypto.verify('sha256', Buffer.from(message), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'))).toBe(true);
    }
  });

  it('derives the Push Relay from paired privateRelay settings and refreshes card titles on session.updated', async () => {
    const requests: Array<{ path: string; body: Record<string, any> }> = [];
    const activityToken = 'd'.repeat(64);
    const relay = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push({ path: req.url!, body });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body.tokens ? { results: body.tokens.map((token: string) => ({ token, ok: true })) } : { ok: true }));
    });
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => relay.close(() => resolve())));
    const address = relay.address();
    if (typeof address !== 'object' || !address) throw new Error('Missing test relay listener');
    vi.stubEnv('YURI_PUSH_RELAY_URL', '');
    cleanups.push(() => vi.unstubAllEnvs());

    const h = await harness({ notifications: { loadSession } });
    await h.auth.settings.update((current) => ({
      ...current,
      privateRelay: { enabled: true, relayUrl: `ws://127.0.0.1:${address.port}/ws` },
    }));

    const startedAt = Math.floor(Date.now() / 1000) - 10;
    const reg = await h.call('/api/push/live-activity-token', {
      method: 'POST',
      body: {
        token: activityToken, activityId: 'card2', sessionId: 'live', eventVersion: Date.now(),
        bundleId: 'com.example.native',
        items: [{ sessionId: 'root', title: '', status: 'working', startedAt }],
      },
    });
    expect(await reg.json()).toEqual({ ok: true, deliveryConfigured: true });

    await h.publish({ type: 'session.updated', properties: { info: { id: 'root', title: 'Auto generated title' } } });
    await h.notifications.liveActivity.flush();
    const update = requests.find((entry) => entry.path === '/v1/push/live-activity')?.body;
    expect(update).toMatchObject({
      event: 'update',
      contentState: {
        status: 'working',
        title: 'Auto generated title',
        items: [{ sessionID: 'root', title: 'Auto generated title', status: 'working', startedAt }],
      },
    });
  });

  it('serves /api/sessions/:id/delivery with upstream inbox items and tracked compactionRunning phase', async () => {
    const inboxCalls: Array<{ id: string; directory?: string }> = [];
    let inboxItems: Array<Record<string, unknown>> = [
      { id: 'inb_1', sessionID: 'root', type: 'user', delivery: 'queue', text: 'later' },
    ];
    let inboxFailure: Error | null = null;
    const h = await harness({
      notifications: {
        loadSession,
        loadSessionInbox: async (id, directory) => {
          inboxCalls.push({ id, directory });
          if (inboxFailure) throw inboxFailure;
          return inboxItems;
        },
      },
    });

    const readDelivery = () => h.call('/api/sessions/root/delivery?directory=%2Frepo%2Fwt');
    const first = await readDelivery();
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ compactionRunning: false, data: inboxItems });
    expect(inboxCalls).toEqual([{ id: 'root', directory: '/repo/wt' }]);

    await h.publish({ type: 'session.compaction.started', properties: { sessionID: 'root' } });
    await vi.waitFor(async () => {
      const res = await readDelivery();
      expect(await res.json()).toEqual({ compactionRunning: true, data: inboxItems });
    });

    await h.publish({ type: 'session.compaction.ended', properties: { sessionID: 'root' } });
    await vi.waitFor(async () => {
      const res = await readDelivery();
      expect(await res.json()).toEqual({ compactionRunning: false, data: inboxItems });
    });

    await h.publish({ type: 'session.compaction.delta', properties: { sessionID: 'root', text: 'chunk' } });
    await vi.waitFor(async () => {
      const res = await readDelivery();
      expect(await res.json()).toEqual({ compactionRunning: true, data: inboxItems });
    });

    await h.publish({ type: 'session.compaction.failed', properties: { sessionID: 'root' } });
    await vi.waitFor(async () => {
      const res = await readDelivery();
      expect(await res.json()).toEqual({ compactionRunning: false, data: inboxItems });
    });

    await h.publish({ type: 'session.compaction.started', properties: { sessionID: 'root' } });
    await vi.waitFor(async () => {
      const res = await readDelivery();
      expect(await res.json()).toEqual({ compactionRunning: true, data: inboxItems });
    });
    await h.publish({ type: 'session.idle', properties: { sessionID: 'root' } });
    await vi.waitFor(async () => {
      const res = await readDelivery();
      expect(await res.json()).toEqual({ compactionRunning: false, data: inboxItems });
    });

    inboxItems = [];
    inboxFailure = Object.assign(new Error('upstream down'), { status: 503 });
    const failed = await readDelivery();
    expect(failed.status).toBeGreaterThanOrEqual(500);
  });
});

// Independent WebCrypto Relay E2EE v1 reference client (matches @yuriai/ui handshake wire format).
async function referenceRelayClient(hostPublicJwk: JsonWebKey) {
  const subtle = crypto.webcrypto.subtle;
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const nonce = new Uint8Array(crypto.randomBytes(16));
  const clientPubJwk = (await subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  const privateJwk = (await subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey;
  const hello = JSON.stringify({
    t: 'hello',
    v: 1,
    clientPubJwk,
    nonce: Buffer.from(nonce).toString('base64url'),
  });
  const peerKey = await subtle.importKey('jwk', hostPublicJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: peerKey }, pair.privateKey, 256);
  const hkdf = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
  const derived = new Uint8Array(
    await subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: nonce, info: new TextEncoder().encode('yuri-relay-v1') },
      hkdf,
      512,
    ),
  );
  const c2hKey = await subtle.importKey('raw', derived.subarray(0, 32), { name: 'AES-GCM' }, false, ['encrypt']);
  const h2cKey = await subtle.importKey('raw', derived.subarray(32, 64), { name: 'AES-GCM' }, false, ['decrypt']);
  let outCounter = 1n;
  let lastInCounter = 0n;
  return {
    hello,
    nonce,
    privateJwk,
    encryptor: {
      async encrypt(plaintext: Uint8Array): Promise<Uint8Array> {
        const iv = new Uint8Array(12);
        new DataView(iv.buffer).setBigUint64(4, outCounter, false);
        outCounter += 1n;
        const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, c2hKey, plaintext));
        const frame = new Uint8Array(1 + 12 + ct.length);
        frame[0] = 0x01;
        frame.set(iv, 1);
        frame.set(ct, 13);
        return frame;
      },
    },
    decryptor: {
      async decrypt(frame: Uint8Array): Promise<Uint8Array> {
        if (frame[0] !== 0x01 || frame.length < 1 + 12 + 16) throw new Error('Malformed relay frame');
        const iv = frame.subarray(1, 13);
        const counter = new DataView(iv.buffer, iv.byteOffset + 4, 8).getBigUint64(0, false);
        if (counter <= lastInCounter) throw new Error('Replay counter');
        lastInCounter = counter;
        return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv }, h2cKey, frame.subarray(13)));
      },
    },
  };
}

describe('relay E2EE', () => {
  it('interoperates byte-for-byte with the Relay v1 WebCrypto wire specification', async () => {
    const h = await harness();
    const host = await Effect.runPromise(h.engine.generateRelayKeyPair());
    const client = await referenceRelayClient(host.publicJwk);
    const action = await createHostHandshake(h.engine, host.privateJwk).handleText(client.hello);
    if (action.type !== 'established') throw new Error(`handshake ${action.type}`);
    expect(JSON.parse(action.replyText)).toEqual({ t: 'ready', v: 1 });

    const plaintext = new TextEncoder().encode('hello from client');
    const fromClient: Uint8Array = await client.encryptor.encrypt(plaintext);
    expect(await action.decryptor.decrypt(fromClient)).toEqual(plaintext);
    const fromHost = await action.encryptor.encrypt(plaintext);
    expect(await client.decryptor.decrypt(fromHost)).toEqual(plaintext);

    const raw = await Effect.runPromise(h.engine.deriveRelayKeys(client.privateJwk, host.publicJwk, client.nonce));
    const same = await Effect.runPromise(h.engine.encryptRelayFrame(raw.clientToHost, fromClient.subarray(1, 13), plaintext));
    expect(Buffer.from(same).equals(Buffer.from(fromClient))).toBe(true);

    // Verify exact 5-byte big-endian tunnel header wire layout (bit7=moreFragments, bits0..6=type, bytes1..4=streamId)
    const frame = Effect.runSync(h.engine.encodeTunnelFrame(8, 0x01020304, plaintext, true));
    const expectedFrame = Buffer.concat([Buffer.from([0x80 | 8, 0x01, 0x02, 0x03, 0x04]), Buffer.from(plaintext)]);
    expect(Buffer.from(frame)).toEqual(expectedFrame);
    // Single frame batch uses tag 0x00 + frame; multi-frame batch uses tag 0x01 + [4B len, frame]...
    expect(Buffer.from(encodeFrameBatch([frame]))).toEqual(Buffer.concat([Buffer.from([0x00]), expectedFrame]));
    const multiBatch = encodeFrameBatch([frame, frame]);
    expect(multiBatch[0]).toBe(0x01);
    expect(Buffer.from(multiBatch).readUInt32BE(1)).toBe(frame.length);
  });

  it('fails closed on replayed counters and rekey attempts', async () => {
    const h = await harness();
    const key = crypto.randomBytes(32);
    const encryptor = createFrameEncryptor(h.engine, key);
    const decryptor = createFrameDecryptor(h.engine, key);
    const first = await encryptor.encrypt(new Uint8Array([1]));
    const second = await encryptor.encrypt(new Uint8Array([2]));
    await decryptor.decrypt(first);
    await expect(decryptor.decrypt(first)).rejects.toThrow(/regression/);
    await expect(decryptor.decrypt(second)).rejects.toThrow(/already failed/);

    const host = await Effect.runPromise(h.engine.generateRelayKeyPair());
    const handshake = createHostHandshake(h.engine, host.privateJwk);
    const a = await referenceRelayClient(host.publicJwk);
    const b = await referenceRelayClient(host.publicJwk);
    expect((await handshake.handleText(a.hello)).type).toBe('established');
    expect((await handshake.handleText(a.hello)).type).toBe('send-text');
    expect(await handshake.handleText(b.hello)).toMatchObject({ type: 'fail', closeCode: 1008 });
    expect(await handshake.handleText('plain')).toMatchObject({ type: 'fail', closeCode: 1011 });
  });

  it('rejects a re-hello that keeps the key but changes the nonce', async () => {
    const h = await harness();
    const host = await Effect.runPromise(h.engine.generateRelayKeyPair());
    const handshake = createHostHandshake(h.engine, host.privateJwk);
    const client = await referenceRelayClient(host.publicJwk);
    expect((await handshake.handleText(client.hello)).type).toBe('established');
    const changed = { ...JSON.parse(client.hello), nonce: crypto.randomBytes(client.nonce.length).toString('base64url') };
    expect(await handshake.handleText(JSON.stringify(changed))).toMatchObject({ type: 'fail', closeCode: 1008 });
  });
});

describe('relay tunnel', () => {
  it('allowlists paths', () => {
    for (const ok of ['/api/config', '/health', '/auth/url-token', '/api/preview/proxy/abc/x']) {
      expect(isTunnelHttpPathAllowed(ok)).toBe(true);
    }
    for (const bad of ['/', '/etc/passwd', '/api/../admin', '/api/%2e%2e/admin', '//evil.example/api/x', '/api/x?y=1', 'http://evil.example/api/']) {
      expect(isTunnelHttpPathAllowed(bad)).toBe(false);
    }
    expect(isTunnelWsPathAllowed('/api/terminal/ws')).toBe(true);
    expect(isTunnelWsPathAllowed('/api/gui-network/ws')).toBe(true);
    expect(isTunnelWsPathAllowed('/api/hosts/remote-1/api/gui-network/ws')).toBe(true);
    expect(isTunnelWsPathAllowed('/api/preview/proxy/abc/hmr')).toBe(true);
    expect(isTunnelWsPathAllowed('/api/yuri/realtime-proxy/ws')).toBe(false);
    expect(isTunnelWsPathAllowed('/api/other/ws')).toBe(false);
  });

  it('discards queued desktop deltas under pressure and resumes at a complete keyframe', async () => {
    const h = await harness();
    let peer!: UpstreamSocketEvents;
    const upstream: (string | Uint8Array)[] = [];
    const frames: number[] = [];
    let buffered = 0;
    const tunnel = createTunnelHost({
      engine: h.engine,
      connectionId: 'desktop',
      getLocalPort: () => 4321,
      getBufferedAmount: () => buffered,
      authorizeRequest: async () => true,
      dial: (_url, _options, events) => {
        peer = events;
        return { send: data => upstream.push(data), close: () => {}, isOpen: () => true };
      },
      sendFrame: frame => { frames.push(Effect.runSync(h.engine.decodeTunnelFrame(frame)).frameType); },
    });
    const open = new TextEncoder().encode(JSON.stringify({ path: '/api/remote-desktop/ws', query: '' }));
    await tunnel.handleFrame(Effect.runSync(h.engine.encodeTunnelFrame(TunnelFrameType.WsOpen, 1, open)));
    peer.open('');
    const delta = new Uint8Array(32);
    delta.set([89, 82, 1, 1, 0]);
    for (let i = 0; i < 60; i++) peer.message(delta);
    buffered = 512 * 1024;
    peer.message('{"type":"stats"}');
    await vi.waitFor(() => expect(frames).toEqual([TunnelFrameType.WsOpened, TunnelFrameType.WsText]));
    expect(upstream).toHaveLength(0);
    buffered = 0;
    await vi.waitFor(() => expect(upstream).toEqual(['{"type":"keyframe","congested":true}']));
    peer.message(delta);
    const key = new Uint8Array(80_000);
    key.set([89, 82, 1, 1, 3]);
    peer.message(key);
    peer.message(delta);
    await vi.waitFor(() => expect(frames.slice(2)).toEqual([9, 9, 9]));
    tunnel.close();
  });

  it('forwards without injecting credentials and compresses only large JSON', async () => {
    const h = await harness();
    const large = JSON.stringify({ value: 'x'.repeat(4000) });
    const upstream = vi.fn(async (url: string, _init: RequestInit) =>
      new Response(large, { headers: { 'content-type': url.includes('event') ? 'text/event-stream' : 'application/json' } }));
    const frames: Array<{ frameType: number; streamId: number; payload: Uint8Array }> = [];
    let authorized = true;
    const tunnel = createTunnelHost({
      engine: h.engine,
      connectionId: 'conn-1',
      getLocalPort: () => 4321,
      authorizeRequest: async () => authorized,
      fetch: upstream as unknown as typeof fetch,
      sendFrame: (frame) => void frames.push(Effect.runSync(h.engine.decodeTunnelFrame(frame))),
    });
    const request = async (streamId: number, requestPath: string) => {
      const payload = new TextEncoder().encode(JSON.stringify({
        method: 'GET', path: requestPath, query: '', headers: { 'x-forwarded-for': '1.2.3.4', host: 'evil' }, acceptEncoding: 'gzip',
      }));
      await tunnel.handleFrame(Effect.runSync(h.engine.encodeTunnelFrame(TunnelFrameType.HttpRequest, streamId, payload)));
      await vi.waitFor(() =>
        expect(frames.some((f) => f.streamId === streamId && f.frameType === TunnelFrameType.StreamEnd)).toBe(true));
      const own = frames.filter((f) => f.streamId === streamId);
      const head = JSON.parse(new TextDecoder().decode(own.find((f) => f.frameType === TunnelFrameType.HttpResponse)!.payload));
      const body = Buffer.concat(own.filter((f) => f.frameType === TunnelFrameType.HttpBody).map((f) => f.payload));
      return { head, body };
    };

    const compressed = await request(1, '/api/config');
    expect(compressed.head).toMatchObject({ status: 200, encoding: 'gzip' });
    expect(zlib.gunzipSync(compressed.body).toString()).toBe(large);
    expect(upstream.mock.calls[0]![0]).toBe('http://127.0.0.1:4321/api/config');
    expect(upstream.mock.calls[0]![1].redirect).toBe('manual');
    expect(upstream.mock.calls[0]![1].headers).toEqual({ 'x-yuri-relay-connection': 'conn-1' });

    expect((await request(3, '/api/global/event')).head.encoding).toBeUndefined();
    expect((await request(5, '/admin')).head.status).toBe(403);
    authorized = false;
    expect((await request(7, '/api/config')).head.status).toBe(403);
    expect(upstream).toHaveBeenCalledTimes(2);
    tunnel.close();
  });

  it('buffers empty DELETE and small POST bodies before dispatch and streams large bodies without poisoning keep-alive', async () => {
    const h = await harness();
    const seen: Array<{ method: string; te: string | undefined; bodyType: string; bytes: number }> = [];
    const server = http.createServer((req, res) => {
      if (req.method === 'DELETE') {
        seen.push({ method: 'DELETE', te: req.headers['transfer-encoding'], bodyType: 'none', bytes: 0 });
        res.statusCode = 204;
        res.end();
        return;
      }
      if (req.method === 'GET') {
        seen.push({ method: 'GET', te: req.headers['transfer-encoding'], bodyType: 'none', bytes: 0 });
        res.statusCode = 404;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: 'not found', code: 'not_found' }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const total = Buffer.concat(chunks).length;
        seen.push({ method: req.method ?? 'POST', te: req.headers['transfer-encoding'], bodyType: 'read', bytes: total });
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ bytes: total }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const dispatchInits: Array<{ method?: string; body: unknown; duplex?: unknown }> = [];
      const frames: Array<{ frameType: number; streamId: number; payload: Uint8Array }> = [];
      const tunnel = createTunnelHost({
        engine: h.engine,
        connectionId: 'conn-delete-ka',
        getLocalPort: () => port,
        authorizeRequest: async () => true,
        fetch: (input, init) => {
          dispatchInits.push({ method: init?.method, body: init?.body, duplex: (init as { duplex?: unknown } | undefined)?.duplex });
          return fetch(input, init);
        },
        sendFrame: (frame) => void frames.push(Effect.runSync(h.engine.decodeTunnelFrame(frame))),
      });
      const enc = (type: number, id: number, payload: Uint8Array = new Uint8Array(0)) =>
        Effect.runSync(h.engine.encodeTunnelFrame(type, id, payload));
      const te = new TextEncoder();

      // 1. Empty DELETE with delayed StreamEnd must not send a streaming body or chunked TE
      await tunnel.handleFrame(enc(TunnelFrameType.HttpRequest, 1, te.encode(JSON.stringify({
        method: 'DELETE', path: '/api/session/s1/inbox/m1', query: 'directory=%2Ftmp', headers: { accept: 'application/json' },
      }))));
      expect(dispatchInits).toHaveLength(0);
      await new Promise((r) => setTimeout(r, 20));
      await tunnel.handleFrame(enc(TunnelFrameType.StreamEnd, 1));
      await vi.waitFor(() =>
        expect(frames.some((f) => f.streamId === 1 && f.frameType === TunnelFrameType.StreamEnd)).toBe(true));
      expect(dispatchInits[0]).toMatchObject({ method: 'DELETE', body: undefined, duplex: undefined });
      expect(seen[0]).toMatchObject({ method: 'DELETE', te: undefined });

      // 2. Immediate follow-up GET on the same keep-alive pool must return 404 (never 400/502)
      await tunnel.handleFrame(enc(TunnelFrameType.HttpRequest, 3, te.encode(JSON.stringify({
        method: 'GET', path: '/api/session/s1/message/m1', query: 'directory=%2Ftmp', headers: { accept: 'application/json' },
      }))));
      await tunnel.handleFrame(enc(TunnelFrameType.StreamEnd, 3));
      await vi.waitFor(() =>
        expect(frames.some((f) => f.streamId === 3 && f.frameType === TunnelFrameType.StreamEnd)).toBe(true));
      const getHead = JSON.parse(new TextDecoder().decode(
        frames.find((f) => f.streamId === 3 && f.frameType === TunnelFrameType.HttpResponse)!.payload,
      ));
      expect(getHead.status).toBe(404);

      // 3. Small JSON POST is dispatched as a finite Uint8Array (no duplex streaming)
      const small = te.encode(JSON.stringify({ delivery: 'steer' }));
      await tunnel.handleFrame(enc(TunnelFrameType.HttpRequest, 5, te.encode(JSON.stringify({
        method: 'POST', path: '/api/session/s1/prompt', query: '', headers: { 'content-type': 'application/json' },
      }))));
      await tunnel.handleFrame(enc(TunnelFrameType.HttpBody, 5, small));
      await tunnel.handleFrame(enc(TunnelFrameType.StreamEnd, 5));
      await vi.waitFor(() =>
        expect(frames.some((f) => f.streamId === 5 && f.frameType === TunnelFrameType.StreamEnd)).toBe(true));
      expect(dispatchInits[2]?.body).toBeInstanceOf(Uint8Array);
      expect(dispatchInits[2]?.duplex).toBeUndefined();
      expect(seen[2]).toMatchObject({ method: 'POST', bytes: small.length });

      // 4. Large POST (> 256 KiB) transitions to streaming ReadableStream before StreamEnd
      await tunnel.handleFrame(enc(TunnelFrameType.HttpRequest, 7, te.encode(JSON.stringify({
        method: 'POST', path: '/api/fs/upload', query: '', headers: { 'content-type': 'application/octet-stream' },
      }))));
      const chunk = new Uint8Array(60 * 1024).fill(65);
      for (let i = 0; i < 5; i++) await tunnel.handleFrame(enc(TunnelFrameType.HttpBody, 7, chunk));
      expect(dispatchInits).toHaveLength(4);
      expect(dispatchInits[3]?.body).toBeInstanceOf(ReadableStream);
      expect(dispatchInits[3]?.duplex).toBe('half');
      await tunnel.handleFrame(enc(TunnelFrameType.StreamEnd, 7));
      await vi.waitFor(() =>
        expect(frames.some((f) => f.streamId === 7 && f.frameType === TunnelFrameType.StreamEnd)).toBe(true));
      expect(seen[3]).toMatchObject({ method: 'POST', bytes: 5 * chunk.length });
      tunnel.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('stops reciprocal control replacement across relay aliases and recovers when the active alias goes away', async () => {
    const sockets: UpstreamSocketEvents[] = [];
    const dial: DialUpstreamSocket = (_url, _options, events) => {
      sockets.push(events);
      return { send: () => {}, close: () => {}, isOpen: () => true };
    };
    const h = await harness({ config: { runtime: 'ssh-remote' }, dial });
    const primary = 'ws://relay.example/relay/ws', extra = 'wss://relay.example/other/ws';
    const accept = (i: number) => {
      sockets[i]!.open('');
      sockets[i]!.message(JSON.stringify({ type: 'sync', connectionIds: [] }));
    };
    await h.relay.enable(primary);
    accept(0);
    await h.relay.setExtraEndpoints([extra]);
    vi.useFakeTimers();
    try {
      sockets[0]!.close(4001, 'control replaced');
      accept(1);
      vi.advanceTimersByTime(3000);
      accept(2);
      sockets[1]!.close(4001, 'control replaced');
      vi.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(3);
      expect(await h.relay.getStatus()).toMatchObject({ endpoints: [
        { relayUrl: primary, state: 'connected' }, { relayUrl: extra, state: 'standby' },
      ] });
      sockets[2]!.close(1011, 'offline');
      vi.advanceTimersByTime(3000);
      expect(sockets).toHaveLength(4);
      accept(3);
      vi.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(4);
      sockets[3]!.close(1011, 'unreachable');
      vi.advanceTimersByTime(6000);
      expect(sockets).toHaveLength(6);
      accept(5);
      sockets[4]!.close(1011, 'still unreachable');
      vi.advanceTimersByTime(60_000);
      expect(await h.relay.getStatus()).toMatchObject({ endpoints: [
        { relayUrl: primary, state: 'standby' }, { relayUrl: extra, state: 'connected' },
      ] });
      await h.relay.setExtraEndpoints([]);
      vi.advanceTimersByTime(3000);
      expect(sockets).toHaveLength(7);
      accept(6);
      h.relay.stop();
      vi.advanceTimersByTime(120_000);
      expect(sockets).toHaveLength(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps independent routes on the same host active and backs off failed dials until a stable sync', async () => {
    const sockets: UpstreamSocketEvents[] = [];
    const h = await harness({ config: { runtime: 'ssh-remote' }, dial: (_url, _options, events) => {
      sockets.push(events);
      return { send: () => {}, close: () => {}, isOpen: () => true };
    } });
    await h.relay.enable('wss://relay.example/a');
    await h.relay.setExtraEndpoints(['wss://relay.example/b']);
    vi.useFakeTimers();
    try {
      for (const socket of sockets) {
        socket.open('');
        socket.message('{"type":"sync","connectionIds":[]}');
      }
      sockets[0]!.close(4001, 'control replaced');
      vi.advanceTimersByTime(3000);
      expect(sockets).toHaveLength(3);
      sockets[2]!.open('');
      sockets[2]!.close(4029, 'limited');
      vi.advanceTimersByTime(5999);
      expect(sockets).toHaveLength(3);
      vi.advanceTimersByTime(1);
      sockets[3]!.open('');
      sockets[3]!.message('{"type":"sync","connectionIds":[]}');
      vi.advanceTimersByTime(30_000);
      sockets[3]!.close(1011, 'offline');
      vi.advanceTimersByTime(3000);
      expect(sockets).toHaveLength(5);
    } finally {
      h.relay.stop();
      vi.useRealTimers();
    }
  });

  it('runs control sync and E2EE handshake end to end, refusing an unpaired request', async () => {
    const sockets: Array<{ url: URL; events: UpstreamSocketEvents; sent: Array<string | Uint8Array> }> = [];
    const dial: DialUpstreamSocket = (url, _options, events) => {
      const socket = { url: new URL(url), events, sent: [] as Array<string | Uint8Array> };
      sockets.push(socket);
      return { send: (data) => void socket.sent.push(data), close: () => {}, isOpen: () => true };
    };
    const h = await harness({ config: { runtime: 'ssh-remote' }, dial });
    const status = (await (await h.call('/api/yuri/relay/enable', { method: 'POST', body: { relayUrl: 'wss://relay.example/ws' } })).json()) as any;
    expect(status).toMatchObject({ enabled: true, hostAllowed: true, relayUrl: 'wss://relay.example/ws' });
    expect(status.serverId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fs.existsSync(path.join(h.dataDir, 'relay-host.lock'))).toBe(true);

    const control = sockets[0]!;
    expect(control.url.searchParams.get('role')).toBe('host-control');
    control.events.open('');
    control.events.message(JSON.stringify({ type: 'sync', connectionIds: ['c1'] }));
    const data = sockets[1]!;
    expect(data.url.searchParams.get('connectionId')).toBe('c1');
    data.events.open('');

    const client = await referenceRelayClient(status.hostEncPubJwk);
    data.events.message(client.hello);
    await vi.waitFor(() => expect(data.sent).toHaveLength(1));
    const request = new TextEncoder().encode(JSON.stringify({ method: 'GET', path: '/api/config', query: '', headers: {} }));
    data.events.message(await client.encryptor.encrypt(Effect.runSync(h.engine.encodeTunnelFrame(1, 1, request))));
    await vi.waitFor(() => expect(data.sent.length).toBeGreaterThanOrEqual(2));
    const reply = Effect.runSync(
      h.engine.decodeTunnelFrame(await client.decryptor.decrypt(data.sent[1] as Uint8Array)),
    );
    // No paired credential was presented, so the host refuses before any loopback request.
    expect(JSON.parse(new TextDecoder().decode(reply.payload)).status).toBe(403);

    const disabled = (await (await h.call('/api/yuri/relay/disable', { method: 'POST' })).json()) as any;
    expect(disabled).toMatchObject({ enabled: false, state: 'disabled', serverId: status.serverId });
    expect(fs.existsSync(path.join(h.dataDir, 'relay-host.lock'))).toBe(false);
  });

  it('hosts on desktop, web, and ssh-remote outside dev/test mode, and gates endpoint management to the owner', async () => {
    expect(isRelayHostRuntime({ runtime: 'desktop', devMode: false })).toBe(true);
    expect(isRelayHostRuntime({ runtime: 'web', devMode: false })).toBe(true);
    expect(isRelayHostRuntime({ runtime: 'ssh-remote', devMode: false })).toBe(true);
    expect(isRelayHostRuntime({ runtime: 'desktop', devMode: true })).toBe(false);
    expect(isRelayHostRuntime({ runtime: 'web', devMode: true })).toBe(false);
    expect(isRelayHostRuntime({ runtime: 'test', devMode: false })).toBe(false);

    const webDev = await harness({ config: { runtime: 'web', devMode: true } });
    expect((await webDev.call('/api/yuri/relay/enable', { method: 'POST' })).status).toBe(403);

    const webProd = await harness({ config: { runtime: 'web', devMode: false } });
    const webStatus = (await (await webProd.call('/api/yuri/relay/status')).json()) as any;
    expect(webStatus.hostAllowed).toBe(true);
    expect((await webProd.call('/api/client-auth/pairing/transports')).status).toBe(404);

    const h = await harness({ config: { runtime: 'ssh-remote' } });
    const paired = await h.auth.clients.createClient({ clientKind: 'mobile' });
    const response = await h.call('/api/yuri/relay/endpoints', {
      method: 'POST',
      body: { relayUrls: [] },
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(response.status).toBe(403);

    const pairedDesktop = await h.auth.clients.createClient({ clientKind: 'desktop', authMethod: 'pairing' });
    const pairedDesktopRes = await h.call('/api/yuri/relay/endpoints', {
      method: 'POST',
      body: { relayUrls: [] },
      headers: { authorization: `Bearer ${pairedDesktop.token}` },
    });
    expect(pairedDesktopRes.status).toBe(403);

    const sshDesktopOwner = await h.auth.clients.createClient({ clientKind: 'desktop', authMethod: 'password' });
    const sshDesktopRes = await h.call('/api/yuri/relay/endpoints', {
      method: 'POST',
      body: { relayUrls: [] },
      headers: { authorization: `Bearer ${sshDesktopOwner.token}` },
    });
    expect(sshDesktopRes.status).toBe(200);
  });
});
