import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayConfigLive } from '../../../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive } from '../../../core/event-bus.ts';
import { SqliteManagerLive } from '../../../core/sqlite.ts';
import type { SessionUpstreamService } from '../../sessions/shared.ts';
import type { Handler, Identity, Mutation, Network, Offer, Replica } from '../contracts.ts';
import { createCatalog, createGatewaySessionSource } from './index.ts';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-swarm-cat-int-')));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeIdentity(overrides: Partial<Identity> = {}): Identity {
  return {
    issuerId: 'tandem.example',
    accountId: 'acc-alice',
    networkId: 'net-main',
    appId: 'app.yuri',
    deviceId: 'dev-a',
    instanceId: 'inst-a',
    ...overrides,
  };
}

class TrackingReplica implements Replica {
  private readonly store = new Map<string, Map<string, (string | null)[]>>();
  private readonly vectors = new Map<string, Record<string, number>>();
  private readonly listeners = new Set<(scope: string, keys: readonly string[]) => void>();
  readonly writtenBatches: Array<{ scope: string; changes: readonly Mutation[] }> = [];

  constructor(private readonly actorId: string) {}

  get(scope: string, key: string): readonly (string | null)[] {
    return this.store.get(scope)?.get(key) ?? [];
  }

  *scan(scope: string, prefix: string): Iterable<[string, readonly (string | null)[]]> {
    const bucket = this.store.get(scope);
    if (!bucket) return;
    for (const [key, values] of bucket.entries()) {
      if (key.startsWith(prefix)) yield [key, values];
    }
  }

  async write(scope: string, changes: readonly Mutation[]): Promise<void> {
    this.writtenBatches.push({ scope, changes: [...changes] });
    let bucket = this.store.get(scope);
    if (!bucket) {
      bucket = new Map();
      this.store.set(scope, bucket);
    }
    const vec = this.vectors.get(scope) ?? {};
    const keys: string[] = [];
    for (const change of changes) {
      bucket.set(change.key, [change.value]);
      keys.push(change.key);
      vec[this.actorId] = (vec[this.actorId] ?? 0) + 1;
    }
    this.vectors.set(scope, vec);
    for (const listener of this.listeners) listener(scope, keys);
  }

  vector(scope: string): Record<string, number> {
    return { ...(this.vectors.get(scope) ?? {}) };
  }

  subscribe(listener: (scope: string, keys: readonly string[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

class ServiceBusNetwork implements Network {
  readonly published = new Map<string, { offer: Offer; handler: Handler }>();

  constructor(
    readonly self: Identity,
    private readonly peers: ServiceBusNetwork[] = [],
  ) {
    this.peers.push(this);
  }

  list(service: string): readonly Offer[] {
    const out: Offer[] = [];
    for (const peer of this.peers) {
      const entry = peer.published.get(service);
      if (entry) out.push(entry.offer);
    }
    return out;
  }

  publish(service: string, metadata: Record<string, unknown>, handler: Handler): () => void {
    const offer: Offer = {
      id: `offer:${this.self.instanceId}:${service}`,
      service,
      instanceId: this.self.instanceId,
      deviceId: this.self.deviceId,
      revision: '1',
      expiresAt: Date.now() + 60_000,
      metadata,
    };
    this.published.set(service, { offer, handler });
    return () => {
      if (this.published.get(service)?.handler === handler) {
        this.published.delete(service);
      }
    };
  }

  async request(eligible: readonly Offer[], request: Request): Promise<Response> {
    const target = eligible[0];
    if (!target) return Response.json({ error: 'no_offers' }, { status: 503 });
    const peer = this.peers.find((p) => p.self.instanceId === target.instanceId);
    const entry = peer?.published.get(target.service);
    if (!entry) return Response.json({ error: 'unavailable' }, { status: 503 });
    return entry.handler(request, { principal: this.self, signal: request.signal });
  }
}

function jsonReq(pathname: string, body?: unknown, method = 'POST'): Request {
  return new Request(`http://yuri.internal${pathname}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('Risk 1: strict per-service method/path allowlists, anti-spoofing, and no unauthorized forwarding', () => {
  it('strictly isolates catalog, session, and workspace published services by method and path', async () => {
    const idHost = makeIdentity({ deviceId: 'dev-host', instanceId: 'inst-host' });
    const idPeer = makeIdentity({ deviceId: 'dev-peer', instanceId: 'inst-peer' });
    const peers: ServiceBusNetwork[] = [];
    const hostNet = new ServiceBusNetwork(idHost, peers);
    const peerNet = new ServiceBusNetwork(idPeer, peers);

    const catalog = createCatalog(
      { network: hostNet, replica: new TrackingReplica('host'), dataDir: makeTempDir() },
      {
        deviceName: 'Host',
        sessionSource: {
          async loadTranscriptPage() {
            return { messages: [{ id: 'm1', text: 'secret transcript' }], next: null, contentRevision: 1, eventCut: 1 };
          },
          async searchLocal() {
            return { hits: [{ nativeSessionId: 'ns1', snippet: 'secret hit' }], complete: true };
          },
        },
      },
    );
    cleanups.push(() => catalog.close());
    await catalog.ready();

    // Seed a session locally
    const reg = (await (await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'SecretProj',
        workspaceRef: '/repo/secret',
        nativeSessionId: 'ns1',
        title: 'Secret Chat',
      }),
      { principal: idHost, signal: new AbortController().signal },
    )).json()) as { data: { session: { sid: string } } };
    const sid = reg.data.session.sid;

    const catalogOffer = peerNet.list('catalog');
    const sessionOffer = peerNet.list('session');
    const workspaceOffer = peerNet.list('workspace');

    // 1. From published 'catalog' service: MUST block session, workspace, sync, migrate, policy, takeover, arbitrary mutate
    const forbiddenViaCatalog: Array<[string, string, unknown]> = [
      ['POST', '/session/open', { sid }],
      ['POST', '/api/yuri/swarm/catalog/session/open', { sid }],
      ['POST', '/session/command', { sid, commandId: 'c1', kind: 'prompt', body: { text: 'pwn' } }],
      ['POST', '/session/takeover', { action: 'freeze', sid }],
      ['POST', '/workspace/search', { query: 'secret' }],
      ['POST', '/sync', { directories: ['/etc'] }],
      ['POST', '/migrate', { entries: [] }],
      ['POST', '/policy', { action: 'revokeDevice', deviceId: 'dev-host' }],
      ['POST', '/mutate', { action: 'setPartitionCoverage', scope: 's', vector: { a: 999 } }],
      ['POST', '/mutate', { action: 'registerProject', name: 'Injected', workspaceRef: '/etc' }],
      ['POST', '/mutate', { action: 'storeReplica', sid, chunks: [] }],
      ['DELETE', '/page', undefined],
      ['GET', '/mutate', undefined],
    ];
    for (const [method, pathname, body] of forbiddenViaCatalog) {
      const res = await peerNet.request(catalogOffer, jsonReq(pathname, body, method));
      expect([403, 405], `catalog ${method} ${pathname} should be blocked`).toContain(res.status);
    }

    // Allowed on 'catalog' service: POST /page and org mutate
    expect((await peerNet.request(catalogOffer, jsonReq('/page', { collection: 'sessions' }))).status).toBe(200);
    expect(
      (await peerNet.request(catalogOffer, jsonReq('/mutate', { action: 'setReadWatermark', sid, watermark: 3 }))).status,
    ).toBe(200);

    // 2. From published 'session' service: MUST block catalog, workspace, policy, sync, migrate, takeover
    const forbiddenViaSession: Array<[string, string, unknown]> = [
      ['POST', '/page', { collection: 'sessions' }],
      ['POST', '/api/yuri/swarm/catalog/page', { collection: 'sessions' }],
      ['POST', '/workspace/search', { query: 'secret' }],
      ['POST', '/policy', { action: 'bumpPolicy' }],
      ['POST', '/sync', {}],
      ['POST', '/migrate', { entries: [] }],
      ['POST', '/takeover', { action: 'freeze', sid }],
      ['GET', '/open', undefined],
    ];
    for (const [method, pathname, body] of forbiddenViaSession) {
      const res = await peerNet.request(sessionOffer, jsonReq(pathname, body, method));
      expect([403, 405], `session ${method} ${pathname} should be blocked`).toContain(res.status);
    }
    // Allowed on 'session' service: POST /open
    expect((await peerNet.request(sessionOffer, jsonReq('/open', { sid }))).status).toBe(200);

    // 3. From published 'workspace' service: ONLY POST /search is allowed
    const forbiddenViaWorkspace: Array<[string, string, unknown]> = [
      ['POST', '/page', { collection: 'sessions' }],
      ['POST', '/session/open', { sid }],
      ['POST', '/api/yuri/swarm/catalog/policy', { action: 'bumpPolicy' }],
      ['GET', '/search', undefined],
    ];
    for (const [method, pathname, body] of forbiddenViaWorkspace) {
      const res = await peerNet.request(workspaceOffer, jsonReq(pathname, body, method));
      expect([403, 405], `workspace ${method} ${pathname} should be blocked`).toContain(res.status);
    }
    expect((await peerNet.request(workspaceOffer, jsonReq('/search', { query: 'secret' }))).status).toBe(200);
  });

  it('rejects spoofed identity fields, non-owner local admin calls, and unauthorized peer forwarding', async () => {
    const idHost = makeIdentity({ deviceId: 'dev-host', instanceId: 'inst-host' });
    const idPeer = makeIdentity({ deviceId: 'dev-peer', instanceId: 'inst-peer' });
    const idThird = makeIdentity({ deviceId: 'dev-c', instanceId: 'inst-c' });
    const peers: ServiceBusNetwork[] = [];
    const hostNet = new ServiceBusNetwork(idHost, peers);
    const peerNet = new ServiceBusNetwork(idPeer, peers);
    const thirdNet = new ServiceBusNetwork(idThird, peers);

    let thirdCatalogHits = 0;
    const catHost = createCatalog(
      { network: hostNet, replica: new TrackingReplica('host'), dataDir: makeTempDir() },
      { deviceName: 'Host' },
    );
    const catThird = createCatalog(
      { network: thirdNet, replica: new TrackingReplica('c'), dataDir: makeTempDir() },
      {
        deviceName: 'Third C',
        authorize() {
          thirdCatalogHits += 1;
          return { allowed: true };
        },
      },
    );
    cleanups.push(() => catHost.close(), () => catThird.close());
    await Promise.all([catHost.ready(), catThird.ready()]);

    // Spoofed spaceId or principal in payload must be rejected even for same-space peer
    const spoofSpace = await catHost.handle(
      jsonReq('/api/yuri/swarm/catalog/page', {
        collection: 'sessions',
        spaceId: 'space_spoofed_other_tenant',
      }),
      { principal: idPeer, signal: new AbortController().signal },
    );
    expect(spoofSpace.status).toBe(403);

    const spoofPrincipal = await catHost.handle(
      jsonReq('/api/yuri/swarm/catalog/page', {
        collection: 'sessions',
        principal: { deviceId: 'dev-host', instanceId: 'inst-host' },
      }),
      { principal: idPeer, signal: new AbortController().signal },
    );
    expect(spoofPrincipal.status).toBe(403);

    // Non-owner peer cannot impersonate host instance in registerProject
    const spoofInstance = await catHost.handle(
      jsonReq('/api/yuri/swarm/catalog/mutate', {
        action: 'registerProject',
        name: 'Impersonated',
        workspaceRef: '/repo/fake',
        instance: { deviceId: 'dev-host', gatewayId: 'inst-host', runtimeId: 'default' },
      }),
      { principal: idPeer, signal: new AbortController().signal },
    );
    expect(spoofInstance.status).toBe(403);

    // Non-owner peer cannot call local-only /sync or /migrate directly
    expect(
      (await catHost.handle(jsonReq('/api/yuri/swarm/catalog/sync', {}), { principal: idPeer, signal: new AbortController().signal })).status,
    ).toBe(403);
    expect(
      (await catHost.handle(jsonReq('/api/yuri/swarm/catalog/migrate', { entries: [] }), { principal: idPeer, signal: new AbortController().signal })).status,
    ).toBe(403);

    // Remote peer asking Host via 'catalog' service with preferRemote: true MUST NOT cause Host to forward to Third C!
    const noHopRes = await peerNet.request(
      peerNet.list('catalog'),
      jsonReq('/page', { collection: 'sessions', preferRemote: true }),
    );
    expect(noHopRes.status).toBe(200);
    expect(thirdCatalogHits).toBe(0);
  });
});

describe('Risk 2: gateway-adapter real OpenCode routes, directory/runtime headers, inbox/approval/question, and 5xx non-rejection', () => {
  it('routes prompt/queue/inbox/approval/question/cancel/create to real OpenCode paths with directory & runtime and treats 5xx as uncertain pending', async () => {
    const captured: Array<{
      runtime: string;
      method: string;
      pathname: string;
      directoryParam: string | null;
      directoryHeader: string | null;
      body: Record<string, unknown> | null;
    }> = [];

    let promptStatus = 200;
    const interruptStatus = 404; // force fallback to /abort on legacy runtime
    const messageLookupStatus: number = 404;
    const approvalStatus = 204;
    let inboxStatus = 200;
    let inboxItems: Array<{ id: string; delivery: string }> = [];

    const makeUpstream = (runtimeLabel: string): SessionUpstreamService => ({
      apiBaseUrl: () => null,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        const text = req.method === 'GET' || req.method === 'HEAD' ? '' : await req.text();
        const body = text ? (JSON.parse(text) as Record<string, unknown>) : null;
        captured.push({
          runtime: runtimeLabel,
          method: req.method,
          pathname: url.pathname,
          directoryParam: url.searchParams.get('directory'),
          directoryHeader: req.headers.get('x-opencode-directory'),
          body,
        });

        if (req.method === 'POST' && url.pathname === '/api/session') {
          return Response.json({ data: { id: 'ses_created_1', directory: body?.directory } });
        }
        if (req.method === 'POST' && url.pathname === '/api/session/ses_rt2/prompt') {
          if (promptStatus >= 500) {
            return Response.json({ error: 'gateway_timeout' }, { status: promptStatus });
          }
          if (promptStatus >= 400) {
            return Response.json({ error: 'bad_request' }, { status: promptStatus });
          }
          return Response.json({ data: { id: body?.id ?? body?.messageID, delivery: body?.delivery } });
        }
        if (req.method === 'PATCH' && url.pathname === '/api/session/ses_rt2/inbox/msg_q1') {
          return new Response(null, { status: 204 });
        }
        if (req.method === 'DELETE' && url.pathname === '/api/session/ses_rt2/inbox/msg_q1') {
          return new Response(null, { status: 204 });
        }
        if (req.method === 'POST' && url.pathname === '/api/session/ses_rt2/permission/per_1/reply') {
          return approvalStatus === 204
            ? new Response(null, { status: 204 })
            : Response.json({ error: 'upstream_err' }, { status: approvalStatus });
        }
        if (req.method === 'POST' && url.pathname === '/api/session/ses_rt2/permission/per_503/reply') {
          return Response.json({ error: 'gateway_err' }, { status: 503 });
        }
        if (req.method === 'POST' && url.pathname === '/api/session/ses_rt2/form/frm_1/reply') {
          return new Response(null, { status: 204 });
        }
        if (req.method === 'POST' && url.pathname === '/api/session/ses_rt2/form/frm_2/cancel') {
          return new Response(null, { status: 204 });
        }
        if (req.method === 'POST' && url.pathname === '/api/session/ses_rt2/interrupt') {
          return Response.json({ interrupted: interruptStatus < 400 }, { status: interruptStatus });
        }
        if (req.method === 'POST' && url.pathname === '/api/session/ses_rt2/abort') {
          return Response.json({ interrupted: true }, { status: 200 });
        }
        if (req.method === 'GET' && url.pathname.startsWith('/api/session/ses_rt2/message/')) {
          return messageLookupStatus === 200
            ? Response.json({ data: { id: 'found' } })
            : Response.json({ error: 'not_found' }, { status: messageLookupStatus });
        }
        if (req.method === 'GET' && url.pathname === '/api/session/ses_rt2/inbox') {
          if (inboxStatus >= 500) return Response.json({ error: 'inbox_down' }, { status: inboxStatus });
          return Response.json({ data: inboxItems });
        }
        if (req.method === 'GET' && url.pathname === '/api/session/active') {
          return Response.json({ data: { ses_rt2: { type: 'running' } } });
        }
        if (req.method === 'GET' && url.pathname === '/api/session/ses_rt2/permission') {
          return Response.json({ data: [{ id: 'per_1', sessionID: 'ses_rt2' }] });
        }
        if (req.method === 'GET' && url.pathname === '/api/session/ses_rt2/form') {
          return Response.json({ data: [] });
        }
        return Response.json({ error: 'unexpected_route', path: url.pathname }, { status: 404 });
      }) as typeof globalThis.fetch,
    });

    const source = createGatewaySessionSource({
      upstream: makeUpstream('default'),
      resolveUpstream: (rt) => (rt === 'rt-2' ? makeUpstream('rt-2') : makeUpstream('default')),
    });

    const self = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const catalog = createCatalog(
      { network: new ServiceBusNetwork(self), replica: new TrackingReplica('b'), dataDir: makeTempDir() },
      { deviceName: 'DevBox', sessionSource: source, autoSyncOnStart: false },
    );
    cleanups.push(() => catalog.close());
    await catalog.ready();

    const reg = (await (await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Orders',
        workspaceRef: '/repo/orders',
        localDirectory: '/repo/orders',
        runtimeId: 'rt-2',
        nativeSessionId: 'ses_rt2',
        title: 'RT2 Chat',
      }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { session: { sid: string }; project: { projectId: string } } };
    const { sid, projectId } = reg.data.session ? { sid: reg.data.session.sid, projectId: reg.data.project.projectId } : { sid: '', projectId: '' };

    // 1. Prompt goes to POST /api/session/ses_rt2/prompt on rt-2 with directory header/query
    const pRes = await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'c-prompt',
        writerEpoch: 1,
        kind: 'prompt',
        body: { text: 'hello opencode' },
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(pRes.status).toBe(200);
    expect(captured.at(-1)).toMatchObject({
      runtime: 'rt-2',
      method: 'POST',
      pathname: '/api/session/ses_rt2/prompt',
      directoryParam: '/repo/orders',
      directoryHeader: '/repo/orders',
    });
    expect(captured.at(-1)?.body?.delivery).toBe('steer');

    // 2. Queue with inboxAction update/delete hits PATCH / DELETE /api/session/:id/inbox/:inboxID
    const inboxPatch = await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'c-inbox-patch',
        writerEpoch: 1,
        kind: 'queue',
        body: { inboxAction: 'update', inboxId: 'msg_q1', delivery: 'steer' },
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(inboxPatch.status).toBe(200);
    expect(captured.at(-1)).toMatchObject({ method: 'PATCH', pathname: '/api/session/ses_rt2/inbox/msg_q1' });

    const inboxDel = await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'c-inbox-del',
        writerEpoch: 1,
        kind: 'queue',
        body: { inboxAction: 'delete', inboxId: 'msg_q1' },
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(inboxDel.status).toBe(200);
    expect(captured.at(-1)).toMatchObject({ method: 'DELETE', pathname: '/api/session/ses_rt2/inbox/msg_q1' });

    // 3. Approval hits POST /api/session/:id/permission/:pendingId/reply
    const appRes = await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'c-approve',
        writerEpoch: 1,
        kind: 'approval',
        pendingId: 'per_1',
        body: { decision: 'once' },
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(appRes.status).toBe(200);
    expect(captured.at(-1)).toMatchObject({ method: 'POST', pathname: '/api/session/ses_rt2/permission/per_1/reply' });

    // 4. Question reply & cancel hit POST /api/session/:id/form/:pendingId/(reply|cancel)
    const qReply = await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'c-q-reply',
        writerEpoch: 1,
        kind: 'question',
        pendingId: 'frm_1',
        body: { values: { f1: 'yes' } },
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(qReply.status).toBe(200);
    expect(captured.at(-1)).toMatchObject({ method: 'POST', pathname: '/api/session/ses_rt2/form/frm_1/reply' });

    const qCancel = await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'c-q-cancel',
        writerEpoch: 1,
        kind: 'question',
        pendingId: 'frm_2',
        body: { cancelled: true },
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(qCancel.status).toBe(200);
    expect(captured.at(-1)).toMatchObject({ method: 'POST', pathname: '/api/session/ses_rt2/form/frm_2/cancel' });

    // 5. Cancel tries /interrupt first and falls back to /abort on 404
    const cancelRes = await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'c-cancel',
        writerEpoch: 1,
        kind: 'cancel',
        body: {},
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(cancelRes.status).toBe(200);
    expect(captured.slice(-2).map((c) => c.pathname)).toEqual([
      '/api/session/ses_rt2/interrupt',
      '/api/session/ses_rt2/abort',
    ]);

    // 6. Create hits POST /api/session
    const createRes = await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/session/command', {
        projectId,
        commandId: 'c-create',
        kind: 'create',
        body: { directory: '/repo/orders', title: 'Created via Swarm' },
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(createRes.status).toBe(200);
    expect(captured.at(-1)).toMatchObject({ method: 'POST', pathname: '/api/session' });

    // 7. 503 on prompt MUST return 202 pending (uncertain), NEVER 409 rejected!
    promptStatus = 503;
    const fiveXxRes = await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'c-503',
        writerEpoch: 1,
        kind: 'prompt',
        body: { text: 'uncertain 503' },
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(fiveXxRes.status).toBe(202);
    const fiveXxBody = (await fiveXxRes.json()) as { data: { status: string; nativeInputId: string } };
    expect(fiveXxBody.data.status).toBe('pending');

    // Reconcile finds the message waiting in GET /api/session/ses_rt2/inbox!
    inboxItems = [{ id: fiveXxBody.data.nativeInputId, delivery: 'queue' }];
    const rec = await catalog.reconcilePendingReceipts();
    expect(rec.accepted).toBe(1);

    // 8. 400 on prompt IS a definite rejection (409 rejected)
    promptStatus = 400;
    const fourXxRes = await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'c-400',
        writerEpoch: 1,
        kind: 'prompt',
        body: { text: '' },
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(fourXxRes.status).toBe(409);

    // 9. 503 on approval also stays pending (202), NEVER rejected; inbox 503 during reconcile yields 'unknown'
    const app503 = await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'c-approve-503',
        writerEpoch: 1,
        kind: 'approval',
        pendingId: 'per_503',
        body: { decision: 'once' },
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(app503.status).toBe(202);
    inboxStatus = 503;
    const recDown = await catalog.reconcilePendingReceipts();
    expect(recDown.unknown).toBe(1);
    inboxStatus = 200;

    // 10. getLiveState uses real /active, /permission, /form, /inbox
    const live = await source.getLiveState?.('ses_rt2', 'rt-2');
    expect(live?.status).toBe('waiting_approval');
    expect(live?.queueDepth).toBe(1);
    expect(approvalStatus).toBe(204);
  });
});

describe('Risk 3: non-blocking initial sync, incremental session/project event ingestion, and no redundant full rewrites', () => {
  it('starts ready() without blocking on slow initial sync, skips redundant replica writes, and ingests session & project changes incrementally', async () => {
    const dir = makeTempDir();
    const configLayer = GatewayConfigLive({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      opencodeMode: 'builtin',
    });
    const appLayer = CanonicalEventBusLive.pipe(
      Layer.provideMerge(SqliteManagerLive),
      Layer.provideMerge(configLayer),
    );
    const runtime = ManagedRuntime.make(appLayer);
    cleanups.push(() => runtime.dispose());
    const bus = await runtime.runPromise(CanonicalEventBus);

    let releaseInitialList!: () => void;
    const initialListGate = new Promise<void>((resolve) => {
      releaseInitialList = resolve;
    });
    let listCalls = 0;

    let projectsList = [{ id: 'p1', path: '/repo/alpha', label: 'Alpha' }];
    const upstreamSessions = new Map<string, Record<string, unknown>>([
      [
        'ses_init_1',
        {
          id: 'ses_init_1',
          directory: '/repo/alpha',
          title: 'Initial Session',
          time: { created: 1000, updated: 2000 },
        },
      ],
    ]);

    const upstream: SessionUpstreamService = {
      apiBaseUrl: () => null,
      fetch: (async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname === '/api/session') {
          listCalls += 1;
          if (listCalls === 1) await initialListGate;
          const requestedDir = url.searchParams.get('directory');
          const items = [...upstreamSessions.values()].filter((s) => !requestedDir || s.directory === requestedDir);
          return Response.json({ data: items, cursor: { next: null } });
        }
        const getMatch = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
        if (getMatch) {
          const hit = upstreamSessions.get(decodeURIComponent(getMatch[1]!));
          return hit ? Response.json({ data: hit }) : Response.json({ error: 'not_found' }, { status: 404 });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      }) as typeof globalThis.fetch,
    };

    const replica = new TrackingReplica('gw');
    const self = makeIdentity({ deviceId: 'dev-gw', instanceId: 'inst-gw' });
    const catalog = createCatalog(
      { network: new ServiceBusNetwork(self), replica, dataDir: dir },
      {
        deviceName: 'Mac Studio',
        listLocalProjects: async () => projectsList,
        sessionSource: createGatewaySessionSource({ upstream, eventBus: bus }),
      },
    );
    cleanups.push(() => catalog.close());

    // 1. ready() MUST NOT block on the slow initial upstream list!
    const readyWinner = await Promise.race([
      catalog.ready().then(() => 'ready'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 150)),
    ]);
    expect(readyWinner).toBe('ready');

    // Unblock initial background sync and wait for it to finish
    releaseInitialList();
    await new Promise((r) => setTimeout(r, 60));

    const afterInit = (await (await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ title: string }> } };
    expect(afterInit.data.items.map((i) => i.title)).toEqual(['Initial Session']);

    const writesAfterInit = replica.writtenBatches.length;
    expect(writesAfterInit).toBeGreaterThan(0);

    // 2. Re-running syncFromLocal with NO upstream changes MUST NOT rewrite Replica!
    await catalog.syncFromLocal();
    expect(replica.writtenBatches.length).toBe(writesAfterInit);

    // 3. Session creation & rename events enter incrementally via CanonicalEventBus (no full rescan!)
    const listCallsBeforeEvents = listCalls;
    upstreamSessions.set('ses_live_2', {
      id: 'ses_live_2',
      directory: '/repo/alpha',
      title: 'Live Incremental',
      time: { created: 3000, updated: 3000 },
    });
    await runtime.runPromise(
      bus.publish({
        type: 'session.created',
        sessionId: 'ses_live_2',
        directory: '/repo/alpha',
        properties: { info: upstreamSessions.get('ses_live_2') },
      }),
    );
    await runtime.runPromise(
      bus.publish({
        type: 'session.renamed',
        sessionId: 'ses_live_2',
        directory: '/repo/alpha',
        properties: { sessionID: 'ses_live_2', title: 'Live Incremental Renamed' },
      }),
    );
    await new Promise((r) => setTimeout(r, 50));

    // Must NOT have triggered a full /api/session list scan
    expect(listCalls).toBe(listCallsBeforeEvents);

    const afterSessionEvent = (await (await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ title: string }> } };
    expect(afterSessionEvent.data.items.map((i) => i.title)).toContain('Live Incremental Renamed');

    // 4. Project change event (yuri:project-order-changed) incrementally adds new project without full session rescan!
    projectsList = [
      ...projectsList,
      { id: 'p2', path: '/repo/beta', label: 'Beta Project' },
    ];
    await runtime.runPromise(
      bus.publish({
        type: 'yuri:project-order-changed',
        directory: 'global',
        properties: { occurredAt: Date.now() },
      }),
    );
    await new Promise((r) => setTimeout(r, 80));

    const projectsPage = (await (await catalog.handle(
      jsonReq('/api/yuri/swarm/catalog/page', { collection: 'projects' }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ name: string }> } };
    expect(projectsPage.data.items.map((p) => p.name)).toContain('Beta Project');
    // Still did not rescan old '/repo/alpha' sessions
    expect(listCalls).toBe(listCallsBeforeEvents);
  });
});
