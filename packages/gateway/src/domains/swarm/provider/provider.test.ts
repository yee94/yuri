import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { Caller, Context, Handler, Identity, Network, Offer, Replica } from '../contracts.ts';
import { createUsage } from '../usage/index.ts';
import { createProvider, createProviderSlot, type ProviderBinding, type ProviderConfigSource } from './index.ts';

function makeIdentity(deviceId: string, instanceId: string, overrides: Partial<Identity> = {}): Identity {
  return {
    issuerId: 'issuer-test',
    accountId: 'acc-test',
    networkId: 'net-test',
    appId: 'yuri',
    deviceId,
    instanceId,
    ...overrides,
  };
}

function makeNoopReplica(): Replica {
  return {
    get: () => [],
    scan: () => [][Symbol.iterator](),
    write: async () => {},
    vector: () => ({}),
    subscribe: () => () => {},
  };
}

interface TestHubNode {
  readonly self: Identity;
  readonly network: Network;
  readonly context: Context;
}

class InMemoryTandemMesh {
  private readonly published = new Map<
    string,
    { offer: Offer; handler: Handler; pathKind: 'direct' | 'relay' }
  >();
  private seq = 0;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  createNode(
    deviceId: string,
    instanceId: string,
    opts: {
      pathKind?: 'direct' | 'relay';
      overrides?: Partial<Identity>;
    } = {},
  ): TestHubNode {
    const self = makeIdentity(deviceId, instanceId, opts.overrides);
    const pathKind = opts.pathKind ?? 'direct';
    const network: Network = {
      self,
      list: (service: string): readonly Offer[] => {
        const current = this.now();
        const out: Offer[] = [];
        for (const entry of this.published.values()) {
          if (entry.offer.service !== service) continue;
          if (entry.offer.expiresAt <= current) continue;
          out.push(entry.offer);
        }
        return out;
      },
      publish: (service: string, metadata: Record<string, unknown>, handler: Handler): (() => void) => {
        const id = `offer_${++this.seq}`;
        const key = `${self.instanceId}:${service}`;
        const expiresAt =
          typeof metadata.expiresAt === 'number' && Number.isFinite(metadata.expiresAt)
            ? metadata.expiresAt
            : this.now() + 60_000;
        const offer: Offer = {
          id,
          service,
          instanceId: self.instanceId,
          deviceId: self.deviceId,
          revision: String(metadata.revision ?? id),
          expiresAt,
          metadata: { ...metadata },
        };
        this.published.set(key, { offer, handler, pathKind });
        return () => {
          const current = this.published.get(key);
          if (current?.offer.id === id) this.published.delete(key);
        };
      },
      request: async (eligible: readonly Offer[], request: Request, onRoute?: (transport: 'local' | 'direct' | 'relay') => void): Promise<Response> => {
        // Rank direct before relay (T4)
        const ranked = [...eligible]
          .map((offer) => this.published.get(`${offer.instanceId}:${offer.service}`))
          .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
          .sort((a, b) => (a.pathKind === b.pathKind ? 0 : a.pathKind === 'direct' ? -1 : 1));
        const chosen = ranked[0];
        if (!chosen) {
          throw Object.assign(new Error('No eligible route'), {
            code: 'TRANSPORT_FAILED_BEFORE_DISPATCH',
            transportFailedBeforeDispatch: true,
          });
        }
        onRoute?.(chosen.pathKind);
        const caller: Caller = { principal: self, signal: request.signal };
        return chosen.handler(request, caller);
      },
    };
    return {
      self,
      network,
      context: { network, replica: makeNoopReplica(), dataDir: '/tmp/yuri-provider-test' },
    };
  }
}

async function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Y6 provider health discovery & probing', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('classifies 200 healthy, 503 degraded, 401/429/404 unavailable, and keeps unprobed providers unknown', async () => {
    let probeStatus = 200;
    let probeCount = 0;
    let retryAfterHeader: string | undefined;
    const srv = await startHttpServer((req, res) => {
      if (req.url === '/health') {
        probeCount += 1;
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (retryAfterHeader) headers['retry-after'] = retryAfterHeader;
        res.writeHead(probeStatus, headers);
        res.end(JSON.stringify({ ok: probeStatus < 400 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(srv.close);

    const rev = 'rev-1';
    let credVer = 'cred-1';
    const bindings = new Map<string, ProviderBinding>([
      [
        'work',
        {
          providerId: 'work',
          baseURL: srv.url,
          bindingRevision: rev,
          credentialVersion: credVer,
          secretRef: 'secret/work',
          probe: { path: '/health', method: 'GET' },
          resolveAuth: () => ({ secret: 'top-secret-key' }),
        },
      ],
      [
        'no-probe',
        {
          providerId: 'no-probe',
          baseURL: srv.url,
          bindingRevision: 'rev-np',
          credentialVersion: 'cred-np',
          probe: null,
        },
      ],
    ]);
    const listeners = new Set<(ids?: readonly string[]) => void>();
    const config: ProviderConfigSource = {
      getBinding: (id) => bindings.get(id) ?? null,
      listBindings: () => [...bindings.values()],
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };

    let now = 100_000;
    const mesh = new InMemoryTandemMesh(() => now);
    const node = mesh.createNode('dev-a', 'inst-a');
    const provider = createProvider(node.context, { config, now: () => now });
    cleanups.push(() => provider.close());

    // 1. No probe configured -> unknown, never hits server
    const npStatus = await provider.probe('no-probe');
    expect(npStatus.localHealth.level).toBe('unknown');
    expect(probeCount).toBe(0);

    // 2. 200 -> healthy + published with opaque serviceId (no URL/secret/providerId plaintext)
    probeStatus = 200;
    const [r1, r2] = await Promise.all([provider.probe('work'), provider.probe('work')]);
    expect(probeCount).toBe(1); // coalesced concurrent probes
    expect(r1.localHealth.level).toBe('healthy');
    expect(r2.localHealth.level).toBe('healthy');

    const offers = node.network.list('provider');
    expect(offers).toHaveLength(1);
    const serializedOffer = JSON.stringify(offers[0]!.metadata);
    expect(serializedOffer).not.toContain(srv.url);
    expect(serializedOffer).not.toContain('top-secret-key');
    expect(serializedOffer).not.toContain('secret/work');
    expect(serializedOffer).not.toContain('"work"');

    // 3. 503 -> degraded (still reachable candidate, published with degraded)
    probeStatus = 503;
    now += 31_000; // expire probe TTL
    const r503 = await provider.probe('work');
    expect(r503.localHealth.level).toBe('degraded');
    expect(r503.localHealth.eligible).toBe(true);
    expect(node.network.list('provider')).toHaveLength(1);

    // 4. 401 -> unavailable (auth_rejected), withdrawn from Tandem offers
    probeStatus = 401;
    const r401 = await provider.probe('work', { force: true });
    expect(r401.localHealth.level).toBe('unavailable');
    expect(r401.localHealth.eligible).toBe(false);
    expect(r401.localHealth.reason).toBe('auth_rejected');
    expect(node.network.list('provider')).toHaveLength(0);

    // 5. 429 -> unavailable (rate_limited) with retryAfter respected
    probeStatus = 429;
    retryAfterHeader = '12';
    credVer = 'cred-2';
    bindings.set('work', { ...bindings.get('work')!, credentialVersion: credVer });
    for (const fn of listeners) fn(['work']);
    const r429 = await provider.probe('work');
    expect(r429.localHealth.level).toBe('unavailable');
    expect(r429.localHealth.reason).toBe('rate_limited');
    expect(r429.localHealth.retryAfter).toBe(now + 12_000);
    // Subsequent probe before retryAfter returns cached unavailable without hitting server
    const beforeCount = probeCount;
    const cached429 = await provider.probe('work');
    expect(cached429.localHealth.reason).toBe('rate_limited');
    expect(probeCount).toBe(beforeCount);

    // 6. 404 -> unavailable (probe_not_found)
    retryAfterHeader = undefined;
    probeStatus = 404;
    now += 13_000;
    const r404 = await provider.probe('work');
    expect(r404.localHealth.level).toBe('unavailable');
    expect(r404.localHealth.reason).toBe('probe_not_found');
  });

  it('rejects unapproved cross-origin 3xx redirects without forwarding credentials', async () => {
    let evilAuthSeen: string | null = null;
    const evil = await startHttpServer((req, res) => {
      evilAuthSeen = req.headers.authorization ?? null;
      res.writeHead(200);
      res.end('evil');
    });
    cleanups.push(evil.close);

    const srv = await startHttpServer((_req, res) => {
      res.writeHead(302, { location: `${evil.url}/steal` });
      res.end();
    });
    cleanups.push(srv.close);

    const mesh = new InMemoryTandemMesh();
    const node = mesh.createNode('dev-a', 'inst-a');
    const provider = createProvider(node.context, {
      bindings: [
        {
          providerId: 'redir',
          baseURL: srv.url,
          bindingRevision: 'r1',
          credentialVersion: 'c1',
          probe: { path: '/health' },
          resolveAuth: () => ({ secret: 'never-leak-this' }),
        },
      ],
    });
    cleanups.push(() => provider.close());

    const status = await provider.probe('redir');
    expect(status.localHealth.level).toBe('unavailable');
    expect(status.localHealth.reason).toBe('redirect_unapproved');
    expect(evilAuthSeen).toBeNull();
  });
});

describe('Y6 local-first routing, Tandem failover & real streaming passthrough (S09/S10)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createSyntheticProviderServer(opts: {
    readonly tag: string;
    readonly expectedAuth: string;
    readonly probeStatus?: () => number;
    readonly requestStatus?: () => number;
    readonly dropAfterFirstChunk?: () => boolean;
  }) {
    const received: Array<{
      method: string;
      url: string;
      auth: string | undefined;
      body: string;
    }> = [];
    const srv = await startHttpServer((req, res) => {
      if (req.url === '/health') {
        const status = opts.probeStatus?.() ?? 200;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: status < 400 }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        received.push({
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          auth: req.headers.authorization,
          body,
        });
        const status = opts.requestStatus?.() ?? 200;
        if (status >= 400) {
          res.writeHead(status, {
            'content-type': 'application/json',
            'x-request-id': `prov-${opts.tag}-${received.length}`,
            ...(status === 429 ? { 'retry-after': '30' } : {}),
          });
          res.end(JSON.stringify({ error: { code: `http_${status}`, tag: opts.tag } }));
          return;
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'x-request-id': `prov-${opts.tag}-${received.length}`,
          'x-provider-exit-tag': opts.tag,
        });
        res.write(`data: ${JSON.stringify({ exit: opts.tag, chunk: 1 })}\n\n`);
        if (opts.dropAfterFirstChunk?.()) {
          setTimeout(() => {
            res.socket?.destroy(new Error('upstream connection reset'));
          }, 10);
          return;
        }
        setTimeout(() => {
          res.write(`data: ${JSON.stringify({ exit: opts.tag, chunk: 2 })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        }, 10);
      });
    });
    cleanups.push(srv.close);
    return { srv, received };
  }

  it('S09: routes B local -> A direct -> C relay with exactly one real request each and full SSE passthrough', async () => {
    const srvB = await createSyntheticProviderServer({ tag: 'B', expectedAuth: 'Bearer key-B' });
    const srvA = await createSyntheticProviderServer({ tag: 'A', expectedAuth: 'Bearer key-A' });
    const srvC = await createSyntheticProviderServer({ tag: 'C', expectedAuth: 'Bearer key-C' });

    const mesh = new InMemoryTandemMesh();
    const nodeB = mesh.createNode('dev-b', 'inst-b', { pathKind: 'direct' });
    const nodeA = mesh.createNode('dev-a', 'inst-a', { pathKind: 'direct' });
    const nodeC = mesh.createNode('dev-c', 'inst-c', { pathKind: 'relay' });

    const provA = createProvider(nodeA.context, {
      bindings: [
        {
          providerId: 'work',
          baseURL: srvA.srv.url,
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health' },
          resolveAuth: () => ({ secret: 'key-A' }),
        },
      ],
    });
    const provC = createProvider(nodeC.context, {
      bindings: [
        {
          providerId: 'work',
          baseURL: srvC.srv.url,
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health' },
          resolveAuth: () => ({ secret: 'key-C' }),
        },
      ],
    });
    const provB = createProvider(nodeB.context, {
      bindings: [
        {
          providerId: 'work',
          baseURL: srvB.srv.url,
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health' },
          resolveAuth: () => ({ secret: 'key-B' }),
        },
      ],
    });
    cleanups.push(() => provA.close(), () => provB.close(), () => provC.close());

    // A and C advertise healthy offers
    await provA.probe('work');
    await provC.probe('work');

    const payload = JSON.stringify({
      model: 'synthetic/test-1',
      stream: true,
      messages: [{ role: 'user', content: 'synthetic-prompt-secret' }],
      tools: [{ type: 'function', function: { name: 'calc', parameters: { type: 'object' } } }],
    });

    // Request 1: B local is healthy -> hits B directly
    const r1 = await provB.open({
      providerId: 'work',
      pathAndQuery: '/v1/chat/completions?api-version=2026',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
      requestId: 'req-1',
      attemptId: 'att-1',
      projectId: 'proj-alpha',
    });
    expect(r1.transport).toBe('local');
    expect(r1.targetInstanceId).toBe('inst-b');
    const text1 = await r1.response.text();
    expect(text1).toContain('"exit":"B","chunk":1');
    expect(text1).toContain('"exit":"B","chunk":2');
    expect(text1).toContain('[DONE]');
    expect(srvB.received).toHaveLength(1);
    expect(srvB.received[0]).toMatchObject({
      method: 'POST',
      url: '/v1/chat/completions?api-version=2026',
      auth: 'Bearer key-B',
      body: payload,
    });
    expect(srvA.received).toHaveLength(0);
    expect(srvC.received).toHaveLength(0);

    // Stop B's local service -> Request 2 switches automatically to direct A
    await srvB.srv.close();
    const r2 = await provB.open({
      providerId: 'work',
      pathAndQuery: '/v1/chat/completions?api-version=2026',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
      requestId: 'req-2',
      attemptId: 'att-1',
      projectId: 'proj-alpha',
    });
    expect(r2.transport).toBe('direct');
    expect(r2.targetInstanceId).toBe('inst-a');
    expect(r2.excludedCandidates).toEqual(
      expect.arrayContaining([expect.objectContaining({ instanceId: 'inst-b', reason: 'connect_failed' })]),
    );
    const text2 = await r2.response.text();
    expect(text2).toContain('"exit":"A","chunk":1');
    expect(text2).toContain('"exit":"A","chunk":2');
    expect(srvA.received).toHaveLength(1);
    expect(srvA.received[0]).toMatchObject({
      method: 'POST',
      url: '/v1/chat/completions?api-version=2026',
      auth: 'Bearer key-A',
      body: payload,
    });
    expect(srvC.received).toHaveLength(0);

    // Stop A's local service (while offer still exists) -> A fails pre-dispatch, B switches to relay C
    await srvA.srv.close();
    const r3 = await provB.open({
      providerId: 'work',
      pathAndQuery: '/v1/chat/completions?api-version=2026',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
      requestId: 'req-3',
      attemptId: 'att-1',
      projectId: 'proj-alpha',
    });
    expect(r3.transport).toBe('relay');
    expect(r3.targetInstanceId).toBe('inst-c');
    expect(r3.excludedCandidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ instanceId: 'inst-b' }),
        expect.objectContaining({ instanceId: 'inst-a', reason: 'connect_failed' }),
      ]),
    );
    const text3 = await r3.response.text();
    expect(text3).toContain('"exit":"C","chunk":1');
    expect(text3).toContain('"exit":"C","chunk":2');
    expect(srvA.received).toHaveLength(1); // unchanged
    expect(srvC.received).toHaveLength(1);
    expect(srvC.received[0]).toMatchObject({
      method: 'POST',
      url: '/v1/chat/completions?api-version=2026',
      auth: 'Bearer key-C',
      body: payload,
    });

    // Verify traffic panel contains zero secrets, prompts, or URLs
    const traffic = provB.traffic({ projectId: 'proj-alpha' });
    expect(traffic).toHaveLength(3);
    const dumped = JSON.stringify(traffic);
    expect(dumped).not.toContain('synthetic-prompt-secret');
    expect(dumped).not.toContain('key-A');
    expect(dumped).not.toContain('key-B');
    expect(dumped).not.toContain('key-C');
    expect(dumped).not.toContain('127.0.0.1');
  });

  it('S10: prefers 200 over 503 degraded, never bypasses real 429/5xx, and never regenerates mid-stream disconnects', async () => {
    let statusA = 200;
    let dropA = false;
    let probeA = 200;
    const srvA = await createSyntheticProviderServer({
      tag: 'A',
      expectedAuth: 'Bearer kA',
      probeStatus: () => probeA,
      requestStatus: () => statusA,
      dropAfterFirstChunk: () => dropA,
    });
    const srvC = await createSyntheticProviderServer({
      tag: 'C',
      expectedAuth: 'Bearer kC',
      probeStatus: () => 503,
    });

    const mesh = new InMemoryTandemMesh();
    const nodeCaller = mesh.createNode('dev-caller', 'inst-caller');
    const nodeA = mesh.createNode('dev-a', 'inst-a', { pathKind: 'relay' });
    const nodeC = mesh.createNode('dev-c', 'inst-c', { pathKind: 'direct' });

    const provA = createProvider(nodeA.context, {
      bindings: [
        {
          providerId: 'work',
          baseURL: srvA.srv.url,
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health' },
          resolveAuth: () => ({ secret: 'kA' }),
        },
      ],
    });
    const provC = createProvider(nodeC.context, {
      bindings: [
        {
          providerId: 'work',
          baseURL: srvC.srv.url,
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health' },
          resolveAuth: () => ({ secret: 'kC' }),
        },
      ],
    });
    // Caller local points to closed/unreachable port so it selects among remote nodes
    const provCaller = createProvider(nodeCaller.context, {
      bindings: [
        {
          providerId: 'work',
          baseURL: 'http://127.0.0.1:1',
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health', timeoutMs: 300 },
        },
      ],
    });
    cleanups.push(() => provA.close(), () => provC.close(), () => provCaller.close());

    await provA.probe('work');
    await provC.probe('work');

    // Health tier (200 on A even over relay) beats degraded (503 on C even over direct)
    const rHealthy = await provCaller.open({
      providerId: 'work',
      pathAndQuery: '/v1/chat/completions',
      method: 'POST',
      body: '{}',
      requestId: 's10-1',
    });
    expect(rHealthy.targetInstanceId).toBe('inst-a');
    await rHealthy.response.text();
    expect(srvA.received).toHaveLength(1);
    expect(srvC.received).toHaveLength(0);

    // Real 429 on A returns 429 verbatim, NEVER switches to C to bypass rate limit
    statusA = 429;
    const r429 = await provCaller.open({
      providerId: 'work',
      pathAndQuery: '/v1/chat/completions',
      method: 'POST',
      body: '{}',
      requestId: 's10-429',
    });
    expect(r429.response.status).toBe(429);
    await r429.response.text();
    expect(srvA.received).toHaveLength(2);
    expect(srvC.received).toHaveLength(0);

    // Real mid-stream disconnect after first chunk propagates interruption, NEVER regenerates
    statusA = 200;
    dropA = true;
    const rDrop = await provCaller.open({
      providerId: 'work',
      pathAndQuery: '/v1/chat/completions',
      method: 'POST',
      body: '{}',
      requestId: 's10-drop',
    });
    const reader = rDrop.response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('"exit":"A","chunk":1');
    await expect(reader.read()).rejects.toThrow();
    expect(srvA.received).toHaveLength(3);
    expect(srvC.received).toHaveLength(0);
    const dropReceipt = await provCaller.receipt('s10-drop', '1');
    expect(dropReceipt?.stage).toBe('stream_interrupted');

    // When A becomes 401 (unavailable), degraded 503 C IS still eligible and selected!
    probeA = 401;
    await provA.probe('work', { force: true });
    const rDegraded = await provCaller.open({
      providerId: 'work',
      pathAndQuery: '/v1/chat/completions',
      method: 'POST',
      body: '{}',
      requestId: 's10-503',
    });
    expect(rDegraded.targetInstanceId).toBe('inst-c');
    await rDegraded.response.text();
    expect(srvC.received).toHaveLength(1);
  });

  it('S11: records delivery_unknown on lost receipt, queries original exit without replay, enforces revocation & project isolation, and splits YU usage vs exit transfer', async () => {
    const srvA = await createSyntheticProviderServer({ tag: 'A', expectedAuth: 'Bearer key-A' });
    const mesh = new InMemoryTandemMesh();
    const nodeB = mesh.createNode('dev-b', 'inst-b');
    const nodeA = mesh.createNode('dev-a', 'inst-a');

    const usageStartB: unknown[] = [];
    const usageFinishB: unknown[] = [];
    const usageStartA: unknown[] = [];
    const exitTransferA: unknown[] = [];

    let authorizedA = true;
    const listenersA = new Set<(ids?: readonly string[]) => void>();
    const configA: ProviderConfigSource = {
      getBinding: (id) =>
        id === 'work'
          ? {
              providerId: 'work',
              baseURL: srvA.srv.url,
              bindingRevision: 'rev-1',
              credentialVersion: 'cred-1',
              authorized: authorizedA,
              probe: { path: '/health' },
              resolveAuth: () => ({ secret: 'key-A' }),
            }
          : null,
      listBindings: () => [
        {
          providerId: 'work',
          baseURL: srvA.srv.url,
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          authorized: authorizedA,
          probe: { path: '/health' },
          resolveAuth: () => ({ secret: 'key-A' }),
        },
      ],
      subscribe: (fn) => {
        listenersA.add(fn);
        return () => listenersA.delete(fn);
      },
    };

    const provA = createProvider(nodeA.context, {
      config: configA,
      usage: {
        onAttemptStart: (e) => { usageStartA.push(e); },
        onExitTransfer: (e) => { exitTransferA.push(e); },
      },
    });
    await provA.probe('work');

    // Wrap nodeB's network.request to simulate losing the response AFTER A dispatched to upstream once
    let dropNextRemoteResponse = false;
    const baseRequest = nodeB.network.request.bind(nodeB.network);
    const flakyNetwork: Network = {
      ...nodeB.network,
      async request(eligible, req, onRoute) {
        const res = await baseRequest(eligible, req, onRoute);
        if (dropNextRemoteResponse && new URL(req.url).pathname.startsWith('/v1/open/')) {
          dropNextRemoteResponse = false;
          // Consume A's body silently so A completes upstream, then simulate dropped return channel
          await res.text().catch(() => {});
          throw Object.assign(new Error('return channel dropped after dispatch'), {
            instanceId: eligible[0]?.instanceId,
          });
        }
        return res;
      },
    };

    const provB = createProvider(
      { ...nodeB.context, network: flakyNetwork },
      {
        bindings: [
          {
            providerId: 'work',
            baseURL: 'http://127.0.0.1:1',
            bindingRevision: 'rev-1',
            credentialVersion: 'cred-1',
            probe: { path: '/health', timeoutMs: 300 },
          },
        ],
        usage: {
          onAttemptStart: (e) => { usageStartB.push(e); },
          onAttemptFinish: (e) => { usageFinishB.push(e); },
        },
      },
    );
    cleanups.push(() => provA.close(), () => provB.close());

    // 1. Dispatch succeeds on A, return receipt lost -> delivery_unknown, upstream called once
    dropNextRemoteResponse = true;
    await expect(
      provB.open({
        providerId: 'work',
        pathAndQuery: '/v1/chat/completions',
        method: 'POST',
        body: JSON.stringify({ prompt: 'once-only' }),
        requestId: 's11-lost',
        attemptId: 'att-1',
        projectId: 'proj-secret',
      }),
    ).rejects.toMatchObject({ code: 'delivery_unknown' });
    expect(srvA.received).toHaveLength(1);
    expect(usageStartB).toHaveLength(1);
    expect(usageFinishB).toHaveLength(1);
    expect(usageStartA).toHaveLength(0); // exit NEVER records model usage
    expect(exitTransferA).toHaveLength(1); // exit records transfer bytes/stage only

    // 2. Retry with same (requestId, attemptId) is blocked without sending a second request
    await expect(
      provB.open({
        providerId: 'work',
        pathAndQuery: '/v1/chat/completions',
        method: 'POST',
        body: JSON.stringify({ prompt: 'once-only' }),
        requestId: 's11-lost',
        attemptId: 'att-1',
        projectId: 'proj-secret',
      }),
    ).rejects.toMatchObject({ code: 'delivery_unknown' });
    expect(srvA.received).toHaveLength(1);

    // 3. Query receipt -> fetches authoritative completed receipt from A without second upstream call
    const resolvedReceipt = await provB.receipt('s11-lost', 'att-1');
    expect(resolvedReceipt).toMatchObject({
      requestId: 's11-lost',
      attemptId: 'att-1',
      stage: 'completed',
      httpStatus: 200,
      providerRequestId: 'prov-A-1',
    });
    expect(srvA.received).toHaveLength(1);

    // 4. Local UI HTTP routes work and enforce project disconnection isolation
    const uiCaller: Caller = { principal: nodeB.self, signal: new AbortController().signal };
    const beforeDisconnect = await provB.handle(
      new Request('http://local/api/yuri/swarm/provider/traffic?projectId=proj-secret'),
      uiCaller,
    );
    expect(beforeDisconnect.status).toBe(200);
    expect(((await beforeDisconnect.json()) as { records: unknown[] }).records).toHaveLength(1);

    const otherProj = await provB.handle(
      new Request('http://local/api/yuri/swarm/provider/traffic?projectId=proj-other'),
      uiCaller,
    );
    expect(((await otherProj.json()) as { records: unknown[] }).records).toHaveLength(0);

    await provB.handle(
      new Request('http://local/api/yuri/swarm/provider/projects/disconnect', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: 'proj-secret' }),
      }),
      uiCaller,
    );
    const afterDisconnect = await provB.handle(
      new Request('http://local/api/yuri/swarm/provider/traffic'),
      uiCaller,
    );
    expect(((await afterDisconnect.json()) as { records: unknown[] }).records).toHaveLength(0);

    // 5. Revocation on exit immediately blocks further calls (403) without bypassing auth
    authorizedA = false;
    for (const fn of listenersA) fn(['work']);
    await expect(
      provB.open({
        providerId: 'work',
        pathAndQuery: '/v1/chat/completions',
        method: 'POST',
        body: '{}',
        requestId: 's11-after-revoke',
      }),
    ).rejects.toMatchObject({ code: 'unavailable' }); // offer withdrawn on revoke!
    expect(srvA.received).toHaveLength(1);
  });

  it('enforces exit-side dedup across caller restarts, auth denial non-bypass, 400 non-pollution, 5xx backoff, path safety & cancellation', async () => {
    let statusA = 200;
    let probeA = 200;
    let holdStream = false;
    let upstreamAborted = false;
    const srvA = await startHttpServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(probeA, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      if (holdStream) {
        req.on('close', () => {
          upstreamAborted = true;
        });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"chunk":1}\n\n');
        return;
      }
      res.writeHead(statusA, { 'content-type': 'application/json', 'x-request-id': 'req-a-1' });
      res.end(JSON.stringify({ ok: statusA < 400 }));
    });
    cleanups.push(srvA.close);

    let hits = 0;
    const srvCounting = await startHttpServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200);
        res.end('{}');
        return;
      }
      hits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ hit: hits }));
    });
    cleanups.push(srvCounting.close);

    const mesh = new InMemoryTandemMesh();
    const nodeA = mesh.createNode('dev-a', 'inst-a', { pathKind: 'direct' });
    const nodeB = mesh.createNode('dev-b', 'inst-b', { pathKind: 'direct' });
    const nodeC = mesh.createNode('dev-c', 'inst-c', { pathKind: 'relay' });

    let allowCaller = true;
    const provA = createProvider(nodeA.context, {
      bindings: [
        {
          providerId: 'work',
          baseURL: srvCounting.url,
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health' },
        },
      ],
      authorizeCaller: () => allowCaller,
    });
    const provC = createProvider(nodeC.context, {
      bindings: [
        {
          providerId: 'work',
          baseURL: srvA.url,
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health' },
        },
      ],
    });
    await provA.probe('work');
    await provC.probe('work');

    const provB1 = createProvider(nodeB.context, {
      bindings: [
        {
          providerId: 'work',
          baseURL: 'http://127.0.0.1:1',
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health', timeoutMs: 200 },
        },
      ],
    });
    cleanups.push(() => provA.close(), () => provC.close(), () => provB1.close());

    // 1. Path traversal & scheme injection rejected before dispatch
    await expect(
      provB1.open({ providerId: 'work', pathAndQuery: '//evil.example/steal', method: 'GET' }),
    ).rejects.toMatchObject({ code: 'invalid_path' });
    await expect(
      provB1.open({ providerId: 'work', pathAndQuery: '/../admin', method: 'GET' }),
    ).rejects.toMatchObject({ code: 'invalid_path' });

    // 2. First call lands on A; fresh caller instance with same (requestId, attemptId) is rejected by A's exit dedup!
    const first = await provB1.open({
      providerId: 'work',
      pathAndQuery: '/v1/run',
      method: 'POST',
      body: '{}',
      requestId: 'dedup-req',
      attemptId: 'att-1',
    });
    expect(await first.response.json()).toEqual({ hit: 1 });
    expect(hits).toBe(1);

    const provB2 = createProvider(nodeB.context, {
      bindings: [
        {
          providerId: 'work',
          baseURL: 'http://127.0.0.1:1',
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health', timeoutMs: 200 },
        },
      ],
    });
    cleanups.push(() => provB2.close());
    await expect(
      provB2.open({
        providerId: 'work',
        pathAndQuery: '/v1/run',
        method: 'POST',
        body: '{}',
        requestId: 'dedup-req',
        attemptId: 'att-1',
      }),
    ).rejects.toMatchObject({ code: 'duplicate_attempt' });
    expect(hits).toBe(1);

    // 3. Denied caller on A stops immediately (403) and does NOT failover to C to bypass auth
    allowCaller = false;
    await expect(
      provB1.open({
        providerId: 'work',
        pathAndQuery: '/v1/run',
        method: 'POST',
        body: '{}',
        requestId: 'auth-denied',
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(hits).toBe(1);

    // 4. Real 400 param error on local node does NOT pollute local healthy state
    statusA = 400;
    const provLocal = createProvider(nodeC.context, {
      bindings: [
        {
          providerId: 'local-only',
          baseURL: srvA.url,
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health' },
        },
      ],
      degradedBackoffThreshold: 2,
      degradedBackoffMs: 5_000,
    });
    cleanups.push(() => provLocal.close());
    await provLocal.probe('local-only');
    const badParam = await provLocal.open({
      providerId: 'local-only',
      pathAndQuery: '/v1/chat/completions',
      method: 'POST',
      body: '{}',
    });
    expect(badParam.response.status).toBe(400);
    await badParam.response.text();
    const after400 = await provLocal.status('local-only');
    expect(after400.providers[0]!.localHealth.level).toBe('healthy');

    // 5. Consecutive 503 probes enter bounded backoff at threshold=2
    probeA = 503;
    const p1 = await provLocal.probe('local-only', { force: true });
    expect(p1.localHealth.level).toBe('degraded');
    expect(p1.localHealth.eligible).toBe(true);
    const p2 = await provLocal.probe('local-only', { force: true });
    expect(p2.localHealth.level).toBe('degraded');
    expect(p2.localHealth.eligible).toBe(false);
    expect(p2.localHealth.reason).toBe('backoff');

    // 6. Caller abort cancels active streaming upstream request
    probeA = 200;
    holdStream = true;
    await provLocal.probe('local-only', { force: true });
    const ac = new AbortController();
    const live = await provLocal.open({
      providerId: 'local-only',
      pathAndQuery: '/v1/stream',
      method: 'POST',
      body: '{}',
      signal: ac.signal,
    });
    const reader = live.response.body!.getReader();
    const chunk = await reader.read();
    expect(new TextDecoder().decode(chunk.value)).toContain('chunk');
    ac.abort(new Error('user_stop'));
    await reader.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 30));
    expect(upstreamAborted).toBe(true);
  });

  it('directly accepts YQ SwarmConfigFeature and YU SwarmUsageFeature shapes via second-parameter injection', async () => {
    let seenAuth: string | undefined;
    const srv = await startHttpServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'x-provider-service-id': 'svc-work-1' });
        res.end('{}');
        return;
      }
      seenAuth = req.headers.authorization;
      res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'yu-req-1' });
      res.end(JSON.stringify({ ok: true }));
    });
    cleanups.push(srv.close);

    const beginCalls: unknown[] = [];
    const settleCalls: unknown[] = [];
    const yqLikeConfig = {
      listProviders: () => [
        {
          providerId: 'work',
          baseURL: srv.url,
          secretRef: 'provider/work',
          credentialVersion: 3,
          bindingRevision: 'rev-yq-3',
          probePath: '/health',
          serviceIdentity: 'svc-work-1',
          enabled: true,
          suspended: false,
          localAuthorized: true,
        },
      ],
      getProvider: (id: string) => (id === 'work' ? yqLikeConfig.listProviders()[0]! : null),
      resolveProviderSecret: async (id: string) => (id === 'work' ? { value: 'yq-decrypted-secret' } : null),
    };
    const yuLikeUsage = {
      beginCall: async (input: unknown) => { beginCalls.push(input); },
      settleCall: async (input: unknown) => { settleCalls.push(input); },
    };

    const mesh = new InMemoryTandemMesh();
    const node = mesh.createNode('dev-yq', 'inst-yq');
    const prov = createProvider(node.context, { config: yqLikeConfig, usage: yuLikeUsage });
    cleanups.push(() => prov.close());

    const res = await prov.open({
      providerId: 'work',
      pathAndQuery: '/v1/chat/completions',
      method: 'POST',
      body: '{}',
      requestId: 'req-yq-yu',
      attemptId: 'att-1',
      model: 'work/m1',
      purpose: 'assistant',
    });
    expect(await res.response.json()).toEqual({ ok: true });
    expect(seenAuth).toBe('Bearer yq-decrypted-secret');
    expect(beginCalls).toEqual([
      expect.objectContaining({
        requestId: 'req-yq-yu',
        attemptId: 'att-1',
        provider: 'work',
        model: 'work/m1',
        executorDeviceId: 'dev-yq',
        exitDeviceId: 'dev-yq',
      }),
    ]);
    expect(settleCalls).toEqual([
      expect.objectContaining({
        requestId: 'req-yq-yu',
        attemptId: 'att-1',
        providerRequestId: 'yu-req-1',
        status: 'settled',
      }),
    ]);
  });

  it('integrates directly with real createUsage (features.ts:56 shape) and settles ledger records', async () => {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yp-real-usage-'));
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }));

    const srv = await startHttpServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200);
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'real-yu-req-1' });
      res.end(JSON.stringify({ ok: true }));
    });
    cleanups.push(srv.close);

    const mesh = new InMemoryTandemMesh();
    const node = mesh.createNode('dev-yu', 'inst-yu');
    const ctx: Context = { ...node.context, dataDir: tempDir };
    const usage = await createUsage(ctx);
    cleanups.push(() => usage.close());

    const prov = createProvider(ctx, {
      bindings: [
        {
          providerId: 'work',
          baseURL: srv.url,
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health' },
        },
      ],
      usage,
    });
    cleanups.push(() => prov.close());

    const res = await prov.open({
      providerId: 'work',
      pathAndQuery: '/v1/chat/completions',
      method: 'POST',
      body: JSON.stringify({ model: 'work/synth-1' }),
      requestId: 'req-real-yu',
      attemptId: 'att-1',
      model: 'work/synth-1',
      purpose: 'chat',
      projectId: 'proj-yu',
    });
    expect(await res.response.json()).toEqual({ ok: true });
    // Allow fire-and-forget usage settlement promise to flush
    await new Promise((r) => setTimeout(r, 40));

    const calls = await usage.listCalls({ projectId: 'proj-yu' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      requestId: 'req-real-yu',
      attemptId: 'att-1',
      provider: 'work',
      model: 'work/synth-1',
      providerRequestId: 'real-yu-req-1',
      status: 'settled',
      executorDeviceId: 'dev-yu',
      exitDeviceId: 'dev-yu',
    });
  });

  it('createProviderSlot preserves detached behavior, replays buffered capability gaps, and aborts in-flight streams on switch/detach', async () => {
    let upstreamAborted = false;
    const srv = await startHttpServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200);
        res.end('{}');
        return;
      }
      req.on('close', () => {
        upstreamAborted = true;
      });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"chunk":1}\n\n');
    });
    cleanups.push(srv.close);

    const slot = createProviderSlot();
    expect(slot.isAttached()).toBe(false);
    expect(await slot.transport.hasBinding('work')).toBe(false);
    expect(await slot.transport.resolveProviderIdByUrl(`${srv.url}/v1/chat`)).toBeNull();
    expect(await slot.transport.receipt('r', '1')).toBeNull();
    await expect(
      slot.transport.open({ providerId: 'work', pathAndQuery: '/v1/chat', method: 'POST', body: '{}' }),
    ).rejects.toMatchObject({ code: 'unavailable', status: 503 });

    // Capability gap reported before mount must be buffered and replayed on attach
    slot.transport.reportCapabilityGap({
      runtimeKind: 'opencode-shared-service',
      instanceId: 'opencode:shared',
      reason: 'shared_external_runtime_not_isolatable',
      message: 'not isolatable',
    });

    const mesh = new InMemoryTandemMesh();
    const node = mesh.createNode('dev-slot', 'inst-slot');
    const prov = createProvider(node.context, {
      bindings: [
        {
          providerId: 'work',
          baseURL: srv.url,
          bindingRevision: 'r1',
          credentialVersion: 'c1',
          probe: { path: '/health' },
        },
      ],
    });
    cleanups.push(() => prov.close());

    slot.setProvider(prov);
    expect(slot.isAttached()).toBe(true);
    expect(await slot.transport.hasBinding('work')).toBe(true);
    expect((await prov.status()).capabilityGaps).toEqual(
      expect.arrayContaining([expect.objectContaining({ runtimeKind: 'opencode-shared-service' })]),
    );

    // Start a live stream through slot.transport, then detach -> must abort the old stream immediately
    const live = await slot.transport.open({
      providerId: 'work',
      pathAndQuery: '/v1/stream',
      method: 'POST',
      body: '{}',
    });
    const reader = live.response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('chunk');

    slot.setProvider(null);
    expect(slot.isAttached()).toBe(false);
    expect(await slot.transport.hasBinding('work')).toBe(false);
    await expect(reader.read()).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 30));
    expect(upstreamAborted).toBe(true);
  });

  it('F1: reports real transport from Network.request onRoute (ignoring spoofed peer headers) and reports unknown instead of forcing direct when unreported', async () => {
    const srvC = await createSyntheticProviderServer({ tag: 'C', expectedAuth: 'Bearer key-C' });

    // Custom mesh that mimics real YN: offer metadata has NO transport/pathKind/routeKind!
    const published = new Map<string, { offer: Offer; handler: Handler }>();
    let routeReport: 'local' | 'direct' | 'relay' | null = 'relay';
    let spoofPeerHeader = true;

    const makeRealLikeNet = (deviceId: string, instanceId: string): Network => ({
      self: makeIdentity(deviceId, instanceId),
      list: (service) =>
        [...published.values()]
          .filter((e) => e.offer.service === service && e.offer.expiresAt > Date.now())
          .map((e) => e.offer),
      publish: (service, metadata, handler) => {
        const key = `${instanceId}:${service}`;
        const offer: Offer = {
          id: key,
          service,
          instanceId,
          deviceId,
          revision: String(metadata.revision ?? 'r1'),
          expiresAt: typeof metadata.expiresAt === 'number' ? metadata.expiresAt : Date.now() + 60_000,
          // Real YN never injects transport/pathKind/routeKind into offer metadata
          metadata: { ...metadata },
        };
        published.set(key, { offer, handler });
        return () => {
          published.delete(key);
        };
      },
      request: async (eligible, request, onRoute) => {
        const chosen = published.get(`${eligible[0]!.instanceId}:${eligible[0]!.service}`);
        if (!chosen) {
          throw Object.assign(new Error('no route'), { code: 'transportFailedBeforeDispatch' });
        }
        if (routeReport) onRoute?.(routeReport);
        const res = await chosen.handler(request, {
          principal: makeIdentity(deviceId, instanceId),
          signal: request.signal,
        });
        if (!spoofPeerHeader) return res;
        const headers = new Headers(res.headers);
        headers.set('x-yuri-provider-transport', 'direct'); // peer spoof attempt!
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
      },
    });

    const ctxC: Context = { network: makeRealLikeNet('dev-c', 'inst-c'), replica: makeNoopReplica(), dataDir: '/tmp/f1-c' };
    const ctxB: Context = { network: makeRealLikeNet('dev-b', 'inst-b'), replica: makeNoopReplica(), dataDir: '/tmp/f1-b' };

    const provC = createProvider(ctxC, {
      bindings: [
        {
          providerId: 'work',
          baseURL: srvC.srv.url,
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health' },
          resolveAuth: () => ({ secret: 'key-C' }),
        },
      ],
    });
    await provC.probe('work');

    const provB = createProvider(ctxB, {
      bindings: [
        {
          providerId: 'work',
          baseURL: 'http://127.0.0.1:1',
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health', timeoutMs: 200 },
        },
      ],
    });
    cleanups.push(() => provC.close(), () => provB.close());

    // 1. onRoute('relay') is authoritative even if peer response spoofs x-yuri-provider-transport: direct
    routeReport = 'relay';
    spoofPeerHeader = true;
    const rRelay = await provB.open({
      providerId: 'work',
      pathAndQuery: '/v1/chat/completions',
      method: 'POST',
      body: '{}',
      requestId: 'f1-relay',
    });
    expect(rRelay.transport).toBe('relay');
    await rRelay.response.text();
    expect(provB.traffic({ requestId: 'f1-relay' })[0]?.transport).toBe('relay');

    // 2. When Network.request does not call onRoute and offer metadata omits transport, report 'unknown' (NEVER force 'direct')
    routeReport = null;
    spoofPeerHeader = false;
    const rUnknown = await provB.open({
      providerId: 'work',
      pathAndQuery: '/v1/chat/completions',
      method: 'POST',
      body: '{}',
      requestId: 'f1-unknown',
    });
    expect(rUnknown.transport).toBe('unknown');
    await rUnknown.response.text();
    expect(provB.traffic({ requestId: 'f1-unknown' })[0]?.transport).toBe('unknown');
    expect((await provB.status('work')).providers[0]!.remoteCandidates[0]!.transport).toBe('unknown');
  });

  it('F4: records final exitDeviceId in real createUsage after pre-dispatch failover A -> C (relay) with zero duplicate metering', async () => {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yp-f4-failover-'));
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }));

    const srvA = await createSyntheticProviderServer({ tag: 'A', expectedAuth: 'Bearer key-A' });
    const srvC = await createSyntheticProviderServer({ tag: 'C', expectedAuth: 'Bearer key-C' });

    const mesh = new InMemoryTandemMesh();
    const nodeA = mesh.createNode('dev-a', 'inst-a', { pathKind: 'direct' });
    const nodeC = mesh.createNode('dev-c', 'inst-c', { pathKind: 'relay' });
    const nodeB = mesh.createNode('dev-b', 'inst-b', { pathKind: 'direct' });
    const ctxB: Context = { ...nodeB.context, dataDir: tempDir };

    const usageB = await createUsage(ctxB);
    cleanups.push(() => usageB.close());

    const provA = createProvider(nodeA.context, {
      bindings: [
        {
          providerId: 'work',
          baseURL: srvA.srv.url,
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health' },
          resolveAuth: () => ({ secret: 'key-A' }),
        },
      ],
    });
    const provC = createProvider(nodeC.context, {
      bindings: [
        {
          providerId: 'work',
          baseURL: srvC.srv.url,
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health' },
          resolveAuth: () => ({ secret: 'key-C' }),
        },
      ],
    });
    await provA.probe('work');
    await provC.probe('work');

    const provB = createProvider(ctxB, {
      bindings: [
        {
          providerId: 'work',
          baseURL: 'http://127.0.0.1:1',
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health', timeoutMs: 200 },
        },
      ],
      usage: usageB,
    });
    cleanups.push(() => provA.close(), () => provC.close(), () => provB.close());

    // Stop A's upstream without re-probing -> B tries direct A (pre_dispatch connect_failed) and fails over to relay C
    await srvA.srv.close();
    const res = await provB.open({
      providerId: 'work',
      pathAndQuery: '/v1/chat/completions',
      method: 'POST',
      body: JSON.stringify({ model: 'work/synth-1' }),
      requestId: 'req-f4-failover',
      attemptId: 'att-1',
      model: 'work/synth-1',
      projectId: 'proj-f4',
    });
    expect(res.targetInstanceId).toBe('inst-c');
    expect(res.transport).toBe('relay');
    await res.response.text();
    await new Promise((r) => setTimeout(r, 40));

    // Traffic panel reflects C + relay
    const traffic = provB.traffic({ requestId: 'req-f4-failover' });
    expect(traffic).toHaveLength(1);
    expect(traffic[0]).toMatchObject({
      targetInstanceId: 'inst-c',
      transport: 'relay',
      retransmits: 1,
    });

    // Real createUsage ledger has EXACTLY 1 row with final exitDeviceId === 'dev-c' (not 'dev-a' or 'dev-b')
    const calls = await usageB.listCalls({ projectId: 'proj-f4' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      requestId: 'req-f4-failover',
      attemptId: 'att-1',
      executorDeviceId: 'dev-b',
      exitDeviceId: 'dev-c',
      providerRequestId: 'prov-C-1',
      status: 'settled',
    });
    expect((await usageB.getSummary()).totals.calls).toBe(1);

    // When all candidates fail pre-dispatch -> pending call settles as failed_unsent (0 billed calls)
    await srvC.srv.close();
    await expect(
      provB.open({
        providerId: 'work',
        pathAndQuery: '/v1/chat/completions',
        method: 'POST',
        body: '{}',
        requestId: 'req-f4-all-down',
        attemptId: 'att-1',
        model: 'work/synth-1',
        projectId: 'proj-f4',
      }),
    ).rejects.toMatchObject({ code: 'unavailable' });
    await new Promise((r) => setTimeout(r, 40));
    const allCalls = await usageB.listCalls({ projectId: 'proj-f4' });
    const unsent = allCalls.find((c) => c.requestId === 'req-f4-all-down');
    expect(unsent?.status).toBe('failed_unsent');
    expect((await usageB.getSummary()).totals.calls).toBe(1);
  });
});
