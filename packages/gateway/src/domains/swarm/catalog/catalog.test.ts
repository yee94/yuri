import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayConfigLive } from '../../../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive } from '../../../core/event-bus.ts';
import { SqliteManagerLive } from '../../../core/sqlite.ts';
import { createTurnPages } from '../../sessions/turn-pages-and-cache.ts';
import type { SessionUpstreamService } from '../../sessions/shared.ts';
import type { Context, Handler, Identity, Mutation, Network, Offer, Replica } from '../contracts.ts';
import { createCatalog, createGatewaySessionSource } from './index.ts';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-swarm-catalog-')));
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

class InMemoryReplica implements Replica {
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
    for (const listener of this.listeners) {
      listener(scope, keys);
    }
  }

  vector(scope: string): Record<string, number> {
    return { ...(this.vectors.get(scope) ?? {}) };
  }

  subscribe(listener: (scope: string, keys: readonly string[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

class InMemoryBusNetwork implements Network {
  private readonly published = new Map<string, { offer: Offer; handler: Handler }>();

  constructor(
    readonly self: Identity,
    private readonly peers: InMemoryBusNetwork[] = [],
  ) {
    this.peers.push(this);
  }

  list(service: string): readonly Offer[] {
    const results: Offer[] = [];
    for (const peer of this.peers) {
      const entry = peer.published.get(service);
      if (entry) results.push(entry.offer);
    }
    return results;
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
    if (!target) {
      return Response.json({ error: 'no_eligible_offers' }, { status: 503 });
    }
    const peer = this.peers.find((p) => p.self.instanceId === target.instanceId);
    const entry = peer?.published.get(target.service);
    if (!entry) {
      return Response.json({ error: 'offer_unavailable' }, { status: 503 });
    }
    return entry.handler(request, { principal: this.self, signal: request.signal });
  }
}

function jsonPost(pathname: string, body: unknown): Request {
  return new Request(`http://yuri.internal${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('Y1 identity, space isolation, authorization and revocation', () => {
  it('delivers payload-free task hints only to explicit task watches and releases the listener on abort', async () => {
    const self = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const listeners = new Set<() => void>();
    const catalog = createCatalog({ network: new InMemoryBusNetwork(self, []), replica: new InMemoryReplica('b'), dataDir: makeTempDir() }, {
      subscribeTaskChanges(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    cleanups.push(() => catalog.close());
    await catalog.ready();
    const abort = new AbortController();
    const watch = (suffix: string) => catalog.handle(new Request(`http://yuri.internal/api/yuri/swarm/catalog/watch${suffix}`),
      { principal: self, signal: abort.signal });
    await watch('');
    expect(listeners.size).toBe(0);
    const reader = (await watch('?scope=tasks')).body!.getReader();
    expect(listeners.size).toBe(1);
    await reader.read();
    for (const notify of listeners) notify();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('event: yuri:tasks-changed\ndata: {}\n\n');
    abort.abort();
    expect(listeners.size).toBe(0);
    expect((await reader.read()).done).toBe(true);
  });

  it('rejects cross-account or cross-app principal X and never trusts request body tenant claims (S01)', async () => {
    const self = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const peers: InMemoryBusNetwork[] = [];
    const network = new InMemoryBusNetwork(self, peers);
    const replica = new InMemoryReplica('b');
    const ctx: Context = { network, replica, dataDir: makeTempDir() };

    const catalog = createCatalog(ctx, { deviceName: 'Workstation B' });
    cleanups.push(() => catalog.close());
    await catalog.ready();

    // Seed a project and session under self space
    const regRes = await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerProject',
        name: 'Order Service',
        workspaceRef: '/repo/orders',
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(regRes.status).toBe(200);
    const regBody = (await regRes.json()) as { data: { project: { spaceId: string; projectId: string } } };

    // Another account X tries to enumerate catalog even if spoofing spaceId in body
    const outsiderAccount = makeIdentity({ accountId: 'acc-mallory', deviceId: 'dev-x', instanceId: 'inst-x' });
    const resX1 = await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', {
        collection: 'projects',
        spaceId: regBody.data.project.spaceId,
      }),
      { principal: outsiderAccount, signal: new AbortController().signal },
    );
    expect(resX1.status).toBe(403);

    // Same account, different appId X tries to access Yuri catalog
    const outsiderApp = makeIdentity({ appId: 'app.notes', deviceId: 'dev-x', instanceId: 'inst-x' });
    const resX2 = await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'projects' }),
      { principal: outsiderApp, signal: new AbortController().signal },
    );
    expect(resX2.status).toBe(403);
  });

  it('separates two runtimes on the same path without colliding sid (S01)', async () => {
    const self = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const ctx: Context = {
      network: new InMemoryBusNetwork(self),
      replica: new InMemoryReplica('b'),
      dataDir: makeTempDir(),
    };
    const catalog = createCatalog(ctx, { deviceName: 'DevBox B' });
    cleanups.push(() => catalog.close());
    await catalog.ready();

    const r1 = await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Orders',
        workspaceRef: '/repo/orders',
        runtimeId: 'opencode-1',
        nativeWorkspaceId: 'ws-1',
        nativeSessionId: 'sess-same-name',
        title: 'Debug Payment',
      }),
      { principal: self, signal: new AbortController().signal },
    );
    const r2 = await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Orders',
        workspaceRef: '/repo/orders',
        runtimeId: 'claude-2',
        nativeWorkspaceId: 'ws-1',
        nativeSessionId: 'sess-same-name',
        title: 'Debug Payment',
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const b1 = (await r1.json()) as { data: { session: { sid: string; sourceDeviceName: string } } };
    const b2 = (await r2.json()) as { data: { session: { sid: string; sourceDeviceName: string } } };
    expect(b1.data.session.sid).not.toBe(b2.data.session.sid);
    expect(b1.data.session.sourceDeviceName).toBe('DevBox B');

    // Re-registering the exact same runtime + nativeSessionId returns the exact same stable sid
    const r1Again = await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Orders',
        workspaceRef: '/repo/orders',
        runtimeId: 'opencode-1',
        nativeWorkspaceId: 'ws-1',
        nativeSessionId: 'sess-same-name',
        title: 'Debug Payment Updated',
      }),
      { principal: self, signal: new AbortController().signal },
    );
    const b1Again = (await r1Again.json()) as { data: { session: { sid: string } } };
    expect(b1Again.data.session.sid).toBe(b1.data.session.sid);
  });

  it('enforces Fleet access levels, split operation grants, delegation narrowing, and immediate revocation (S06)', async () => {
    const self = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const peerMobile = makeIdentity({ deviceId: 'dev-m', instanceId: 'inst-m' });
    let fleetAccess: 'off' | 'read-only' | 'delegate' | 'full' = 'read-only';

    const ctx: Context = {
      network: new InMemoryBusNetwork(self),
      replica: new InMemoryReplica('b'),
      dataDir: makeTempDir(),
    };
    const catalog = createCatalog(ctx, {
      deviceName: 'DevBox B',
      isFirstDevice: () => true,
      getFleetAccess: () => fleetAccess,
    });
    cleanups.push(() => catalog.close());
    await catalog.ready();

    // Grant mobile only catalog.read (NOT session.read or session.approve)
    const registered = await catalog.handle(jsonPost('/api/yuri/swarm/catalog/mutate', {
      action: 'registerProject', name: 'Orders', workspaceRef: '/repo/orders',
    }), { principal: self, signal: new AbortController().signal });
    const { data: { location: { locationId } } } = await registered.json() as { data: { location: { locationId: string } } };
    expect(await catalog.localPreviewRoot(locationId, peerMobile, false)).toBe('/repo/orders');
    expect(await catalog.localPreviewRoot(locationId, peerMobile, true)).toBeUndefined();
    fleetAccess = 'full';
    expect(await catalog.localPreviewRoot(locationId, peerMobile, true)).toBe('/repo/orders');
    await catalog.handle(jsonPost('/api/yuri/swarm/catalog/policy', {
      action: 'setGrant', deviceId: 'dev-m', operations: ['workspace.read', 'workspace.full'], projectIds: ['other'],
    }), { principal: self, signal: new AbortController().signal });
    expect(await catalog.localPreviewRoot(locationId, peerMobile, true)).toBeUndefined();
    expect(await catalog.localPreviewRoot(locationId, peerMobile, false)).toBeUndefined();
    const grantRes = await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/policy', {
        action: 'setGrant',
        deviceId: 'dev-m',
        operations: ['catalog.read'],
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(grantRes.status).toBe(200);
    expect(await catalog.localPreviewRoot(locationId, peerMobile, false)).toBeUndefined();

    // Mobile can read catalog page
    const pageRes = await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
      { principal: peerMobile, signal: new AbortController().signal },
    );
    expect(pageRes.status).toBe(200);

    // Mobile CANNOT open session transcript or send command without session.read / session.write
    const openDenied = await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/session/open', { sid: 'sid-any' }),
      { principal: peerMobile, signal: new AbortController().signal },
    );
    expect(openDenied.status).toBe(403);

    // Delegation chain narrows permissions: even if outer hop claims full, inner hop only has catalog.read
    const narrowedDenied = await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerProject',
        name: 'Sneaky',
        workspaceRef: '/tmp/x',
        delegationChain: [
          { deviceId: 'dev-m', operations: ['catalog.read'] },
          { deviceId: 'dev-b', operations: ['catalog.read', 'catalog.write'] },
        ],
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(narrowedDenied.status).toBe(403);

    // Fleet access = 'off' blocks remote workspace search
    fleetAccess = 'off';
    const searchOff = await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/workspace/search', { query: 'order' }),
      { principal: peerMobile, signal: new AbortController().signal },
    );
    expect(searchOff.status).toBe(403);

    // Revoking dev-m immediately blocks further catalog.read and bumps membershipEpoch
    const revokeRes = await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/policy', {
        action: 'revokeDevice',
        deviceId: 'dev-m',
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(revokeRes.status).toBe(200);
    fleetAccess = 'full';
    expect(await catalog.localPreviewRoot(locationId, peerMobile, true)).toBeUndefined();

    const afterRevoke = await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
      { principal: peerMobile, signal: new AbortController().signal },
    );
    expect(afterRevoke.status).toBe(403);
  });
});

describe('Y2 projects, locations, 20+ full catalog sync, visibility, partial failure and source-instance dedup (S02)', () => {
  it('preserves stable projectId on rename, keeps same-path projects on different devices separate, and supports explicit multi-location', async () => {
    const self = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const ctx: Context = {
      network: new InMemoryBusNetwork(self),
      replica: new InMemoryReplica('a'),
      dataDir: makeTempDir(),
    };
    const catalog = createCatalog(ctx, { deviceName: 'MacBook A' });
    cleanups.push(() => catalog.close());
    await catalog.ready();

    const p1 = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerProject',
        name: 'Orders',
        workspaceRef: '/work/orders',
      }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { project: { projectId: string; locationIds: string[] }; location: { locationId: string } } };

    // Rename project -> same projectId and locationId
    const renamed = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'renameProject',
        projectId: p1.data.project.projectId,
        name: 'Orders V2',
      }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { project: { projectId: string; name: string; locationIds: string[] } } };
    expect(renamed.data.project.projectId).toBe(p1.data.project.projectId);
    expect(renamed.data.project.name).toBe('Orders V2');
    expect(renamed.data.project.locationIds).toEqual(p1.data.project.locationIds);

    // Explicitly attach a second location to the same project
    const attached = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerProject',
        projectId: p1.data.project.projectId,
        name: 'Orders V2',
        workspaceRef: '/work/orders-wt2',
      }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { project: { projectId: string; locationIds: string[] } } };
    expect(attached.data.project.locationIds.length).toBe(2);

    // Same path on a different device/instance must NOT auto-merge
    const peerB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const p2 = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerProject',
        name: 'Orders',
        workspaceRef: '/work/orders',
        instance: { deviceId: 'dev-b', gatewayId: 'inst-b', runtimeId: 'default' },
        sourceDeviceName: 'Linux B',
      }),
      { principal: peerB, signal: new AbortController().signal },
    )).json()) as { data: { project: { projectId: string } } };
    expect(p2.data.project.projectId).not.toBe(p1.data.project.projectId);
  });

  it('syncs >20 root sessions, visible children and archives, filters hidden sessions, and never deletes on partial/cursor failure', async () => {
    const self = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const allSessions = Array.from({ length: 25 }, (_, i) => ({
      id: `native-root-${String(i + 1).padStart(2, '0')}`,
      directory: '/repo/orders',
      title: `Root Session #${i + 1}`,
      time: { created: 1000 + i, updated: 2000 + i * 10 },
    }));
    allSessions.push(
      {
        id: 'native-child-1',
        directory: '/repo/orders',
        title: 'Child Session',
        parentID: 'native-root-25',
        time: { created: 1500, updated: 2500 },
      } as never,
      {
        id: 'native-archived-1',
        directory: '/repo/orders',
        title: 'Archived Session',
        time: { created: 900, updated: 950, archived: 960 },
      } as never,
      {
        id: 'native-hidden-sched',
        directory: '/repo/orders',
        title: '[Scheduled] Nightly Audit',
        time: { created: 1200, updated: 3000 },
        metadata: { yuri: { scheduledTask: { taskID: 't1', visible: false } } },
      } as never,
    );

    let failSecondPage = false;
    let repeatCursor = false;
    const ctx: Context = {
      network: new InMemoryBusNetwork(self),
      replica: new InMemoryReplica('b'),
      dataDir: makeTempDir(),
    };
    const catalog = createCatalog(ctx, {
      deviceName: 'DevBox B',
      listLocalProjects: async () => [{ id: 'local-orders', path: '/repo/orders', label: 'Orders' }],
      sessionSource: {
        async listSessionsPage({ cursor }) {
          if (!cursor) {
            return { items: allSessions.slice(0, 15), nextCursor: 'cur-2' };
          }
          if (failSecondPage) {
            throw new Error('upstream page 2 timeout');
          }
          if (repeatCursor) {
            return { items: [], nextCursor: 'cur-2' };
          }
          return { items: allSessions.slice(15), nextCursor: null };
        },
      },
    });
    cleanups.push(() => catalog.close());
    await catalog.ready();

    const sync1 = await catalog.syncFromLocal();
    expect(sync1.complete).toBe(true);
    expect(sync1.syncedSessions).toBe(27); // 25 root + 1 child + 1 archived; hidden scheduled filtered out

    // Page 1 (limit 20) + Page 2 via afterAnchor reaches item #21..25
    const page1 = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions', limit: 20 }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ title: string; anchor: string; sourceDeviceName?: string }>; nextAnchor?: string } };
    expect(page1.data.items.length).toBe(20);
    expect(page1.data.nextAnchor).toBeDefined();
    expect(page1.data.items[0]!.sourceDeviceName).toBe('DevBox B');

    const page2 = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', {
        collection: 'sessions',
        limit: 20,
        afterAnchor: page1.data.nextAnchor,
      }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ title: string }> } };
    expect(page2.data.items.length).toBe(5);
    expect(page2.data.items.some((s) => s.title === 'Root Session #1')).toBe(true);

    // Archives collection returns archived session
    const archPage = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'archives', limit: 10 }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ title: string }> } };
    expect(archPage.data.items.map((i) => i.title)).toEqual(['Archived Session']);

    // Children are queryable via includeChildren
    const withChildren = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', {
        collection: 'sessions',
        filter: { includeChildren: true },
        limit: 50,
      }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ title: string }> } };
    expect(withChildren.data.items.some((i) => i.title === 'Child Session')).toBe(true);
    expect(withChildren.data.items.some((i) => i.title.includes('[Scheduled]'))).toBe(false);

    // Subsequent sync fails on page 2 -> marks partial, NEVER deletes existing 25 root sessions
    failSecondPage = true;
    const syncFail = await catalog.syncFromLocal();
    expect(syncFail.complete).toBe(false);
    expect(syncFail.partialDirectories).toContain('/repo/orders');

    const afterFail = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions', limit: 50 }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { complete: boolean; data: { items: Array<{ title: string }> } };
    expect(afterFail.data.items.length).toBe(25);
    expect(afterFail.complete).toBe(false);

    // Repeated cursor also marks incomplete without deleting
    failSecondPage = false;
    repeatCursor = true;
    const syncLoop = await catalog.syncFromLocal();
    expect(syncLoop.complete).toBe(false);
  });

  it('removes /migrate protocol and legacy table, deduplicates by real source instance, isolates distinct instances, handles conflicts/pagination, and distinguishes hide vs delete', async () => {
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const idC = makeIdentity({ deviceId: 'dev-c', instanceId: 'inst-c' });
    const dataDirB = makeTempDir();
    const sharedReplica = new InMemoryReplica('shared');

    const catB = createCatalog(
      { network: new InMemoryBusNetwork(idB), replica: sharedReplica, dataDir: dataDirB },
      {
        deviceName: 'Server B',
        autoSyncOnStart: false,
        listLocalProjects: async () => [{ id: 'p-orders-b', path: '/srv/orders', label: 'Orders' }],
        sessionSource: {
          listSessionsPage: async () => ({
            items: [
              {
                id: 'ns-42',
                projectID: 'ws-orders',
                directory: '/srv/orders',
                title: 'Checkout bug',
                time: { created: 4900, updated: 5000 },
              },
            ],
            nextCursor: null,
          }),
        },
      },
    );
    const catC = createCatalog(
      { network: new InMemoryBusNetwork(idC), replica: sharedReplica, dataDir: makeTempDir() },
      {
        deviceName: 'Server C',
        autoSyncOnStart: false,
        listLocalProjects: async () => [{ id: 'p-orders-c', path: '/srv/orders', label: 'Orders' }],
        sessionSource: {
          listSessionsPage: async () => ({
            items: [
              {
                id: 'ns-42',
                projectID: 'ws-orders',
                directory: '/srv/orders',
                title: 'Checkout bug on C',
                time: { created: 5000, updated: 5100 },
              },
            ],
            nextCursor: null,
          }),
        },
      },
    );
    cleanups.push(() => catB.close(), () => catC.close());
    await Promise.all([catB.ready(), catC.ready()]);

    // 1. Legacy /migrate protocol MUST be gone (404) and legacy table MUST NOT be created
    const migrateRes = await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/migrate', { entries: [] }),
      { principal: idB, signal: new AbortController().signal },
    );
    expect(migrateRes.status).toBe(404);

    const { openSqliteDb } = await import('../../../core/sqlite.ts');
    const inspectDb = await openSqliteDb(path.join(dataDirB, 'swarm-catalog.sqlite'));
    try {
      const legacyTable = inspectDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'catalog_legacy_migration'")
        .get<{ name: string }>();
      expect(legacyTable).toBeUndefined();
    } finally {
      inspectDb.close();
    }

    // 2. Repeated sync from the same real source instance B deduplicates to exact same projectId/locationId/sid
    await catB.syncFromLocal();
    const firstPageB = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions', limit: 20 }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ sid: string; projectId: string; locationId: string; title: string; sourceDeviceName?: string }> } };
    const sidBFirst = firstPageB.data.items.find((s) => s.title === 'Checkout bug')!;
    expect(sidBFirst).toBeTruthy();

    await catB.syncFromLocal();
    const secondPageB = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions', limit: 20 }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ sid: string; projectId: string; locationId: string; title: string }> } };
    expect(secondPageB.data.items.filter((s) => s.title === 'Checkout bug').length).toBe(1);
    expect(secondPageB.data.items.find((s) => s.title === 'Checkout bug')?.sid).toBe(sidBFirst.sid);

    // 3. Same directory path & nativeSessionId on distinct real instance Server C -> MUST NOT merge
    await catC.syncFromLocal();
    const allProjects = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'projects', limit: 20 }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ projectId: string; name: string }> } };
    expect(allProjects.data.items.length).toBe(2);

    // Conflicting non-writer Replica write for C's session at same epoch MUST be ignored (no hijack!)
    const allSessions = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions', limit: 20 }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ sid: string; projectId: string; locationId: string; title: string; partitionScope: string }> } };
    const itemC = allSessions.data.items.find((s) => s.title === 'Checkout bug on C')!;
    expect(itemC).toBeTruthy();
    expect(itemC.sid).not.toBe(sidBFirst.sid);

    await sharedReplica.write(itemC.partitionScope, [
      {
        key: `session/${itemC.sid}`,
        value: JSON.stringify({
          kind: 'session',
          sid: itemC.sid,
          projectId: itemC.projectId,
          locationId: itemC.locationId,
          title: 'Hijacked by wrong writer',
          sourceDeviceName: 'Server B',
          writer: { deviceId: 'dev-b', gatewayId: 'inst-b', runtimeId: 'default', epoch: 1 },
          contentRevision: 99,
          activityUpdatedAt: 9999,
          createdAt: 5000,
          updatedAt: 9999,
          archivedAt: 0,
          partitionScope: itemC.partitionScope,
        }),
      },
    ]);

    // 4. Paginate sessions with limit=1 across both distinct real source instances; C's title stays intact!
    const page1 = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions', limit: 1 }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as {
      data: {
        items: Array<{ sid: string; title: string; sourceDeviceName?: string }>;
        nextAnchor?: string;
      };
    };
    expect(page1.data.items.length).toBe(1);
    expect(page1.data.items[0]!.title).toBe('Checkout bug on C');
    expect(page1.data.items[0]!.sourceDeviceName).toBe('Server C');
    expect(page1.data.nextAnchor).toBeTruthy();

    const page2 = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/page', {
        collection: 'sessions',
        limit: 1,
        afterAnchor: page1.data.nextAnchor,
      }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as {
      data: { items: Array<{ sid: string; title: string; sourceDeviceName?: string }> };
    };
    expect(page2.data.items.length).toBe(1);
    expect(page2.data.items[0]!.title).toBe('Checkout bug');
    expect(page2.data.items[0]!.sourceDeviceName).toBe('Server B');

    // 5. Closing an entry (hideSession) only hides it, does not delete source
    const hideRes = await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', { action: 'hideSession', sid: sidBFirst.sid }),
      { principal: idB, signal: new AbortController().signal },
    );
    expect(hideRes.status).toBe(200);
    const afterHide = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions', limit: 20 }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ sid: string }> } };
    expect(afterHide.data.items.some((s) => s.sid === sidBFirst.sid)).toBe(false);

    // Explicit delete propagates tombstone and rejects resurrection
    const delRes = await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', { action: 'deleteSession', sid: itemC.sid }),
      { principal: idB, signal: new AbortController().signal },
    );
    expect(delRes.status).toBe(200);

    // Attempting to update deleted session is rejected
    const resurrect = await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', { action: 'renameSession', sid: itemC.sid, title: 'Zombie' }),
      { principal: idB, signal: new AbortController().signal },
    );
    expect(resurrect.status).toBe(409);
  });
});

describe('Y2 org state, partition stability, Folio replica delta sync, catalog.watch, and anti-regression failover (S03/S04)', () => {
  it('merges org fields monotonically (readWatermark, independent manualUnread, split task/project archives, conflict retention)', async () => {
    const self = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const ctx: Context = {
      network: new InMemoryBusNetwork(self),
      replica: new InMemoryReplica('a'),
      dataDir: makeTempDir(),
    };
    const catalog = createCatalog(ctx, { deviceName: 'Mac A' });
    cleanups.push(() => catalog.close());
    await catalog.ready();

    const reg = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Billing',
        workspaceRef: '/work/billing',
        nativeSessionId: 'ns-bill-1',
        title: 'Invoice Fix',
      }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { session: { sid: string }; project: { projectId: string } } };
    const sid = reg.data.session.sid;

    // Advance readWatermark to 10, then try regressing to 6 -> must stay 10
    await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', { action: 'setReadWatermark', sid, watermark: 10 }),
      { principal: self, signal: new AbortController().signal },
    );
    await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', { action: 'setReadWatermark', sid, watermark: 6 }),
      { principal: self, signal: new AbortController().signal },
    );
    // Explicit manualUnread stays independent of readWatermark
    await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', { action: 'setManualUnread', sid, unread: true }),
      { principal: self, signal: new AbortController().signal },
    );
    // Task archive is independent of project archive
    await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', { action: 'setTaskArchive', sid, archivedAt: 9000 }),
      { principal: self, signal: new AbortController().signal },
    );

    const sessions = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions', limit: 10 }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as {
      data: {
        items: Array<{
          sid: string;
          readWatermark: number;
          manualUnread: boolean;
          taskArchivedAt?: number;
          projectArchivedAt?: number;
          archivedAt: number;
        }>;
      };
    };
    const row = sessions.data.items.find((s) => s.sid === sid)!;
    expect(row.readWatermark).toBe(10);
    expect(row.manualUnread).toBe(true);
    expect(row.taskArchivedAt).toBe(9000);
    expect(row.projectArchivedAt).toBeUndefined();
    expect(row.archivedAt).toBe(0);

    // tasks collection lists task-archived item while archives collection stays empty
    const tasks = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'tasks', limit: 10 }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ sid: string }> } };
    expect(tasks.data.items.map((i) => i.sid)).toEqual([sid]);

    const archives = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'archives', limit: 10 }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ sid: string }> } };
    expect(archives.data.items.length).toBe(0);
  });

  it('allocates partitions by capacity, never migrates partition on title edit, emits delta-only 0-body Replica writes, and streams catalog.watch (S03)', async () => {
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const sharedReplica = new InMemoryReplica('shared');
    const peers: InMemoryBusNetwork[] = [];

    const catA = createCatalog(
      { network: new InMemoryBusNetwork(idA, peers), replica: sharedReplica, dataDir: makeTempDir() },
      { deviceName: 'Node A', partitionCapacity: 2 },
    );
    const catB = createCatalog(
      { network: new InMemoryBusNetwork(idB, peers), replica: sharedReplica, dataDir: makeTempDir() },
      { deviceName: 'Node B', partitionCapacity: 2 },
    );
    cleanups.push(() => catA.close(), () => catB.close());
    await Promise.all([catA.ready(), catB.ready()]);

    const createdSids: Array<{ sid: string; partitionScope: string }> = [];
    for (let i = 1; i <= 3; i += 1) {
      const res = (await (await catA.handle(
        jsonPost('/api/yuri/swarm/catalog/mutate', {
          action: 'registerSession',
          projectName: 'Orders',
          workspaceRef: '/secret/local/path/orders',
          localDirectory: '/secret/local/path/orders',
          nativeSessionId: `ns-${i}`,
          title: `Title ${i}`,
          // Attempt to smuggle transcript body/attachments into mutate payload
          transcript: 'HUGE_RAW_TRANSCRIPT_BODY_SHOULD_NEVER_ENTER_REPLICA',
          attachments: ['data:image/png;base64,AAAA'],
        }),
        { principal: idA, signal: new AbortController().signal },
      )).json()) as { data: { session: { sid: string; partitionScope: string } } };
      createdSids.push(res.data.session);
    }

    // Partition capacity = 2 -> first two share :sessions:0, third allocates :sessions:1
    expect(createdSids[0]!.partitionScope).toBe(createdSids[1]!.partitionScope);
    expect(createdSids[2]!.partitionScope).not.toBe(createdSids[0]!.partitionScope);

    // Start catalog.watch on Node B before renaming on Node A
    const watchAbort = new AbortController();
    const watchRes = await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/watch', {
        scopes: [createdSids[0]!.partitionScope],
        since: {},
      }),
      { principal: idB, signal: watchAbort.signal },
    );
    expect(watchRes.status).toBe(200);
    expect(watchRes.headers.get('content-type')).toContain('text/event-stream');
    const reader = watchRes.body!.getReader();

    const batchesBefore = sharedReplica.writtenBatches.length;
    const renameRes = await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'renameSession',
        sid: createdSids[0]!.sid,
        title: 'Title 1 Renamed',
      }),
      { principal: idA, signal: new AbortController().signal },
    );
    expect(renameRes.status).toBe(200);
    const renamedSession = ((await renameRes.json()) as { data: { session: { partitionScope: string } } }).data.session;
    // Partition must NOT change on title edit
    expect(renamedSession.partitionScope).toBe(createdSids[0]!.partitionScope);

    // Exactly 1 delta batch with 1 changed key, and 0 bytes of transcript/attachments/local path
    const newBatches = sharedReplica.writtenBatches.slice(batchesBefore);
    expect(newBatches.length).toBe(1);
    expect(newBatches[0]!.changes.length).toBe(1);
    const serialized = JSON.stringify(sharedReplica.writtenBatches);
    expect(serialized).not.toContain('HUGE_RAW_TRANSCRIPT_BODY');
    expect(serialized).not.toContain('data:image/png');
    expect(serialized).not.toContain('/secret/local/path/orders');

    // Read watch events from Node B (ready frame followed by changed frame)
    const decoder = new TextDecoder();
    const frame1 = decoder.decode((await reader.read()).value);
    expect(frame1).toContain('event: ready');
    const frame2 = decoder.decode((await reader.read()).value);
    expect(frame2).toContain('event: changed');
    expect(frame2).toContain(createdSids[0]!.partitionScope);
    expect(frame2).not.toContain('HUGE_RAW_TRANSCRIPT_BODY');
    watchAbort.abort();

    // Node B projected the synced rename and preserves sourceDeviceName = 'Node A'
    const pageOnB = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions', limit: 10 }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ sid: string; title: string; sourceDeviceName?: string }> } };
    const synced = pageOnB.data.items.find((s) => s.sid === createdSids[0]!.sid);
    expect(synced?.title).toBe('Title 1 Renamed');
    expect(synced?.sourceDeviceName).toBe('Node A');
  });

  it('prevents vector regression when failing over from Node A to lagging Node C, then switches once C catches up (S04)', async () => {
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const idC = makeIdentity({ deviceId: 'dev-c', instanceId: 'inst-c' });
    const idM = makeIdentity({ deviceId: 'dev-m', instanceId: 'inst-m' });
    const peers: InMemoryBusNetwork[] = [];

    const replicaC = new InMemoryReplica('c');
    const replicaM = new InMemoryReplica('m');
    const netC = new InMemoryBusNetwork(idC, peers);
    const netM = new InMemoryBusNetwork(idM, peers);

    const catC = createCatalog({ network: netC, replica: replicaC, dataDir: makeTempDir() }, { deviceName: 'Node C', isFirstDevice: () => true });
    const catM = createCatalog({ network: netM, replica: replicaM, dataDir: makeTempDir() }, { deviceName: 'Mobile M', publishServices: false });
    cleanups.push(() => catC.close(), () => catM.close());
    await Promise.all([catC.ready(), catM.ready()]);

    const scope = `catalog:${catC.spaceId}:sessions:0`;
    // Seed a session on C so C has data, and set C's vector to { a: 7, b: 6 } (incomparable with M's seen { a: 8, b: 4 })
    await catC.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Orders',
        workspaceRef: '/repo/orders',
        nativeSessionId: 'ns-c-1',
        title: 'Session From C',
      }),
      { principal: idC, signal: new AbortController().signal },
    );
    await catC.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'setPartitionCoverage',
        scope,
        vector: { a: 7, b: 6 },
      }),
      { principal: idC, signal: new AbortController().signal },
    );

    // Mobile M requires minimumCoverage { a: 8, b: 4 } -> C has { a: 7, b: 6 } (missing a:8), must NOT overwrite/regress!
    const blockedRes = await catM.handle(
      jsonPost('/api/yuri/swarm/catalog/page', {
        collection: 'sessions',
        preferRemote: true,
        minimumCoverage: { [scope]: { a: 8, b: 4 } },
      }),
      { principal: idM, signal: new AbortController().signal },
    );
    expect(blockedRes.status).toBe(200);
    const blockedBody = (await blockedRes.json()) as {
      complete: boolean;
      missingScopes: string[];
      data: { preserved: boolean; items: unknown[] };
    };
    expect(blockedBody.complete).toBe(false);
    expect(blockedBody.data.preserved).toBe(true);
    expect(blockedBody.missingScopes).toContain(scope);

    // Now C catches up to { a: 8, b: 6 } -> M seamlessly switches to C
    await catC.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'setPartitionCoverage',
        scope,
        vector: { a: 8, b: 6 },
      }),
      { principal: idC, signal: new AbortController().signal },
    );

    const switchedRes = await catM.handle(
      jsonPost('/api/yuri/swarm/catalog/page', {
        collection: 'sessions',
        preferRemote: true,
        minimumCoverage: { [scope]: { a: 8, b: 4 } },
      }),
      { principal: idM, signal: new AbortController().signal },
    );
    expect(switchedRes.status).toBe(200);
    const switchedBody = (await switchedRes.json()) as {
      servingInstance: { deviceId: string };
      complete: boolean;
      data: { items: Array<{ title: string }> };
    };
    expect(switchedBody.complete).toBe(true);
    expect(switchedBody.servingInstance.deviceId).toBe('dev-c');
    expect(switchedBody.data.items.some((i) => i.title === 'Session From C')).toBe(true);

    // Ensure unused idA variable satisfies strictness
    expect(idA.deviceId).toBe('dev-a');
  });
});

describe('Y2 session.open, verified read-only replicas, and session.watch replay/dedup/revocation', () => {
  it('YR07 seals the completed assistant message and excludes an in-flight next turn and a revoked reader', async () => {
    const peers: InMemoryBusNetwork[] = [], a = makeIdentity(), b = makeIdentity({ deviceId: 'b', instanceId: 'b' });
    const network = new InMemoryBusNetwork(a, peers), client = new InMemoryBusNetwork(b, peers);
    let unblock!: () => void, notify!: () => void;
    const hold = new Promise<void>(resolve => { unblock = resolve; });
    const received = new Promise<void>(resolve => { notify = resolve; });
    let slow = false;
    const writer = createCatalog({ network, replica: new InMemoryReplica('a'), dataDir: makeTempDir() }, {
      isFirstDevice: () => true,
      sessionSource: { async loadTranscriptPage() {
        if (slow) { notify(); await hold; }
        return { messages: [{ id: 'done', role: 'assistant', finish: 'stop', text: 'settled' },
          { id: 'later', role: 'user', text: 'private draft' }, { id: 'working', role: 'assistant', text: 'partial' }], next: null };
      } },
    });
    cleanups.push(() => writer.close());
    const caller = { principal: a, signal: new AbortController().signal };
    const { data: { session: { sid } } } = await (await writer.handle(jsonPost('/api/yuri/swarm/catalog/mutate', {
      action: 'registerSession', workspaceRef: '/a', nativeSessionId: 's',
    }), caller)).json();
    await writer.ingestSourceEvent({ type: 'turn.completed', sessionId: 's', timestamp: 100, properties: { messageID: 'done' } });
    const copy = () => client.request(client.list('session'), jsonPost('/open', { sid, sealedOnly: true, writerEpoch: 1, seal: 'done' }));
    const safe = await copy();
    expect(safe.status).toBe(200);
    expect((await safe.json()).data.page).toEqual([{ id: 'done', role: 'assistant', text: 'settled' }]);
    slow = true;
    const inFlight = copy();
    await received;
    await writer.handle(jsonPost('/api/yuri/swarm/catalog/policy', { action: 'revokeDevice', deviceId: b.deviceId }), caller);
    unblock();
    expect((await inFlight).status).toBe(403);
    expect((await copy()).status).toBe(403);
  });
  it('YR07 keeps a verified prefix through restart, rejects stale epochs and waits for the missing seal', async () => {
    const peers: InMemoryBusNetwork[] = [];
    const replica = new InMemoryReplica('a');
    const a = makeIdentity(), b = makeIdentity({ deviceId: 'b', instanceId: 'b' });
    const dir = makeTempDir();
    const start = () => {
      const node = createCatalog({ network: new InMemoryBusNetwork(b, peers), replica, dataDir: dir }, { isFirstDevice: () => true });
      cleanups.push(() => node.close());
      return node;
    };
    const writer = createCatalog({ network: new InMemoryBusNetwork(a, peers), replica, dataDir: makeTempDir() });
    cleanups.push(() => writer.close());
    let mirror = start();
    await mirror.ready();
    const caller = { principal: b, signal: new AbortController().signal };
    const { data: { session: { sid } } } = await (await writer.handle(jsonPost('/api/yuri/swarm/catalog/mutate', {
      action: 'registerSession', workspaceRef: '/a', nativeSessionId: 's', contentRevision: 6, lastSettledTurn: 'turn6',
    }), { ...caller, principal: a })).json();
    const store = (writerEpoch: number, coveredRevision: number) => mirror.handle(jsonPost('/api/yuri/swarm/catalog/mutate', {
      action: 'storeReplica', sid, writerEpoch, coveredRevision, coveredThroughTurn: `turn${coveredRevision}`,
      chunks: [{ id: `m${coveredRevision}`, role: 'assistant', text: 'settled' }],
    }), caller);
    expect(mirror.isMirrorReady()).toBe(true);
    expect((await store(1, 4)).status).toBe(200);
    await writer.close();
    await mirror.close();
    mirror = start();
    await mirror.ready();
    expect((await store(1, 3)).status).toBe(400);
    expect((await store(2, 6)).status).toBe(400);
    const open = async () => (await mirror.handle(jsonPost('/api/yuri/swarm/catalog/session/open', { sid, allowReplica: true }), caller)).json();
    const result = await open();
    expect(result.data).toMatchObject({ readOnly: true, executionAvailable: false, page: [{ id: 'm4' }],
      bodyCoverage: { writerEpoch: 1, coveredThroughTurn: 'turn4', targetTurn: 'turn6', complete: false, waiting: true } });
    expect(result.data.liveState).toBeUndefined();
    expect((await store(1, 6)).status).toBe(200);
    expect((await open()).data.bodyCoverage.complete).toBe(true);
    await mirror.handle(jsonPost('/api/yuri/swarm/catalog/policy', { action: 'revokeDevice', deviceId: a.deviceId }), caller);
    expect((await open()).data).toBeUndefined();
  });
  it('opens session with page, writerEpoch, eventCut and liveState, and enforces verified read-only replica semantics', async () => {
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const idC = makeIdentity({ deviceId: 'dev-c', instanceId: 'inst-c' });
    const sharedReplica = new InMemoryReplica('bc');
    const peers: InMemoryBusNetwork[] = [];

    const catB = createCatalog(
      { network: new InMemoryBusNetwork(idB, peers), replica: sharedReplica, dataDir: makeTempDir() },
      {
        deviceName: 'DevBox B',
        sessionSource: {
          async loadTranscriptPage({ nativeSessionId, before }) {
            expect(nativeSessionId).toBe('ns-live-1');
            return {
              messages: before ? [{ id: 'm1', role: 'user', text: 'older' }] : [{ id: 'm2', role: 'assistant', text: 'latest' }],
              next: before ? null : 'cur-older',
              contentRevision: 5,
              eventCut: 42,
            };
          },
          async getLiveState() {
            return { status: 'running', queueDepth: 1, updatedAt: 10_000 };
          },
        },
      },
    );
    const catC = createCatalog(
      { network: new InMemoryBusNetwork(idC, peers), replica: sharedReplica, dataDir: makeTempDir() },
      { deviceName: 'Archive Node C' },
    );
    cleanups.push(() => catB.close(), () => catC.close());
    await Promise.all([catB.ready(), catC.ready()]);

    const reg = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Orders',
        workspaceRef: '/repo/orders',
        nativeSessionId: 'ns-live-1',
        title: 'Live Order Debug',
        contentRevision: 5,
      }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { session: { sid: string } } };
    const sid = reg.data.session.sid;

    // Live open on writer B returns page, eventCut, writerEpoch, liveState
    const openLiveRes = await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/open', { sid }),
      { principal: idB, signal: new AbortController().signal },
    );
    expect(openLiveRes.status).toBe(200);
    const openLive = (await openLiveRes.json()) as {
      data: {
        sid: string;
        page: Array<{ id: string }>;
        next: string | null;
        writerEpoch: number;
        contentRevision: number;
        eventCut: number;
        liveState?: { status: string };
        readOnly: boolean;
        sourceDeviceName?: string;
      };
    };
    expect(openLive.data.page.map((m) => m.id)).toEqual(['m2']);
    expect(openLive.data.next).toBe('cur-older');
    expect(openLive.data.writerEpoch).toBe(1);
    expect(openLive.data.contentRevision).toBe(5);
    expect(openLive.data.eventCut).toBe(42);
    expect(openLive.data.liveState?.status).toBe('running');
    expect(openLive.data.readOnly).toBe(false);
    expect(openLive.data.sourceDeviceName).toBe('DevBox B');

    // Attempt to save a tampered replica on C -> rejected!
    const badReplica = await catC.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'storeReplica',
        sid,
        writerEpoch: 1,
        coveredRevision: 5,
        coveredThroughTurn: 'turn-5',
        manifestDigest: 'deadbeef-wrong',
        chunks: [{ id: 'm1', role: 'user', text: 'older' }],
      }),
      { principal: idC, signal: new AbortController().signal },
    );
    expect(badReplica.status).toBe(400);

    // Save a verified replica on C
    const chunks = [
      { id: 'm1', role: 'user', text: 'older' },
      { id: 'm2', role: 'assistant', text: 'latest' },
    ];
    const goodReplica = await catC.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'storeReplica',
        sid,
        writerEpoch: 1,
        coveredRevision: 5,
        coveredThroughTurn: 'turn-5',
        chunks,
      }),
      { principal: idC, signal: new AbortController().signal },
    );
    expect(goodReplica.status).toBe(200);

    // Writer B goes offline; C still serves verified read-only replica and rejects live writes!
    await catB.close();

    // Open read-only replica on C -> returns readOnly: true, coverage, and NEVER liveState
    const openRepRes = await catC.handle(
      jsonPost('/api/yuri/swarm/catalog/session/open', { sid, allowReplica: true }),
      { principal: idC, signal: new AbortController().signal },
    );
    expect(openRepRes.status).toBe(200);
    const openRep = (await openRepRes.json()) as {
      data: {
        readOnly: boolean;
        liveState?: unknown;
        replicaCoverage?: { coveredRevision: number; coveredThroughTurn?: string };
        page: Array<{ id: string }>;
      };
    };
    expect(openRep.data.readOnly).toBe(true);
    expect(openRep.data.liveState).toBeUndefined();
    expect(openRep.data.replicaCoverage?.coveredRevision).toBe(5);
    expect(openRep.data.page.length).toBe(2);

    // Read-only replica node C rejects live session.command when writer B is offline
    const writeOnReplica = await catC.handle(
      jsonPost('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'cmd-on-replica',
        writerEpoch: 1,
        kind: 'prompt',
        body: { text: 'should fail on replica' },
      }),
      { principal: idC, signal: new AbortController().signal },
    );
    expect(writeOnReplica.status).toBe(409);
  });

  it('replays from eventCut, deduplicates events by (source, epoch, seq), signals tail_resync on expired cursor, and aborts stream on revocation', async () => {
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const idM = makeIdentity({ deviceId: 'dev-m', instanceId: 'inst-m' });
    const sourceEmitter: {
      emit: ((ev: { seq: number; type: string; timestamp: number; properties?: Record<string, unknown> }) => void) | null;
    } = { emit: null };
    let earliestSeq = 1;

    const catB = createCatalog(
      { network: new InMemoryBusNetwork(idB), replica: new InMemoryReplica('b'), dataDir: makeTempDir() },
      {
        deviceName: 'DevBox B',
        sessionSource: {
          subscribeSessionEvents({ afterSeq, onEvent }) {
            sourceEmitter.emit = onEvent;
            // Simulate replaying seq 11 and 12 if cursor >= earliestSeq
            if (afterSeq !== undefined && afterSeq >= earliestSeq) {
              queueMicrotask(() => {
                onEvent({ seq: 11, type: 'message.updated', timestamp: 100 });
                onEvent({ seq: 11, type: 'message.updated', timestamp: 100 }); // duplicate seq must be deduplicated
                onEvent({ seq: 12, type: 'session.status', timestamp: 101, properties: { status: 'running' } });
              });
            }
            return { eventCut: 12, earliestSeq, unsubscribe: () => { sourceEmitter.emit = null; } };
          },
        },
      },
    );
    cleanups.push(() => catB.close());
    await catB.ready();

    const reg = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Orders',
        workspaceRef: '/repo/orders',
        nativeSessionId: 'ns-watch-1',
        title: 'Watch Me',
      }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { session: { sid: string } } };
    const sid = reg.data.session.sid;

    // Watch from afterEvent = 10 -> gets deduplicated seq 11 and 12, then live seq 13
    const watchAbort = new AbortController();
    const watchRes = await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/watch', { sid, writerEpoch: 1, afterEvent: 10 }),
      { principal: idM, signal: watchAbort.signal },
    );
    expect(watchRes.status).toBe(200);
    const reader = watchRes.body!.getReader();
    const decoder = new TextDecoder();

    let collected = '';
    for (let i = 0; i < 3; i += 1) {
      const part = await reader.read();
      if (part.value) collected += decoder.decode(part.value);
      if (collected.includes('"seq":12')) break;
    }
    // Seq 11 must appear exactly once (deduplicated)
    expect(collected.match(/"seq":11/g)?.length).toBe(1);
    expect(collected).toContain('"seq":12');

    // Emit live event 13
    sourceEmitter.emit?.({ seq: 13, type: 'turn.completed', timestamp: 102 });
    const liveChunk = await reader.read();
    expect(decoder.decode(liveChunk.value)).toContain('"seq":13');

    // Revoke dev-m -> active watch stream closes immediately
    await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/policy', { action: 'revokeDevice', deviceId: 'dev-m' }),
      { principal: idB, signal: new AbortController().signal },
    );
    const afterRevokeChunk = await reader.read();
    expect(afterRevokeChunk.done).toBe(true);
    watchAbort.abort();

    // Expired cursor triggers tail_resync
    earliestSeq = 50;
    const expiredRes = await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/watch', { sid, writerEpoch: 1, afterEvent: 10 }),
      { principal: idB, signal: new AbortController().signal },
    );
    expect(expiredRes.status).toBe(200);
    const expReader = expiredRes.body!.getReader();
    const expText = decoder.decode((await expReader.read()).value);
    expect(expText).toContain('event: tail_resync');
    await expReader.cancel();
  });
});

describe('Y2 session.command idempotency, conflict, single-winner approval, crash recovery, and single-writer takeover (S05)', () => {
  it('YR09 pins the writer across lost delivery, restart and relay replacement; only queries the original receipt', async () => {
    const a = makeIdentity(), b = makeIdentity({ deviceId: 'b', instanceId: 'b' });
    const peers: InMemoryBusNetwork[] = [];
    const replica = new InMemoryReplica('a'), net = new InMemoryBusNetwork(b, peers), dataDir = makeTempDir();
    const executed: string[] = [], transfers: string[] = [];
    const writer = createCatalog({ network: new InMemoryBusNetwork(a, peers), replica, dataDir: makeTempDir() }, {
      sessionSource: { async dispatchCommand({ commandId }) { executed.push(commandId); return { status: 'completed' }; } },
    });
    cleanups.push(() => writer.close());
    const start = () => {
      const node = createCatalog({ network: net, replica, dataDir });
      cleanups.push(() => node.close());
      return node;
    };
    let client = start();
    await client.ready();
    const caller = { principal: b, signal: new AbortController().signal };
    const { data: { session: { sid } } } = await (await writer.handle(jsonPost('/api/yuri/swarm/catalog/mutate', {
      action: 'registerSession', workspaceRef: '/a', nativeSessionId: 's',
    }), { ...caller, principal: a })).json();
    const send = net.request.bind(net);
    let route = 'relay1';
    net.request = async (offers, request) => {
      transfers.push(`${route}/${offers[0]!.deviceId}${new URL(request.url).pathname}`);
      const result = await send(offers, request);
      if (route === 'relay1') throw new Error('delivery_unknown');
      return result;
    };
    const key = { sid, commandId: 'once' };
    const command = async () => (await client.handle(jsonPost('/api/yuri/swarm/catalog/session/command', {
      ...key, writerEpoch: 1, kind: 'prompt', body: { text: 'one' },
    }), caller)).json();
    expect((await command()).data.status).toBe('pending');
    expect(executed).toEqual(['once']);
    await client.close();
    route = 'relay2';
    client = start();
    await client.ready();
    expect((await command()).data.status).toBe('pending');
    const receipt = await client.handle(jsonPost('/api/yuri/swarm/catalog/session/receipt', key), caller);
    expect((await receipt.json()).data).toMatchObject({ status: 'completed', receipt: { commandId: 'once', resourceId: sid } });
    expect(transfers).toEqual(['relay1/dev-a/command', 'relay2/dev-a/receipt']);
    expect(executed).toEqual(['once']);
  });
  it('serializes commands per sid, deduplicates retries, rejects digest conflicts, and enforces single-winner approval', async () => {
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const idM1 = makeIdentity({ deviceId: 'dev-m1', instanceId: 'inst-m1' });
    const idM2 = makeIdentity({ deviceId: 'dev-m2', instanceId: 'inst-m2' });

    let inFlight = 0;
    let maxConcurrent = 0;
    const dispatched: Array<{ commandId: string; nativeInputId: string; kind: string; pendingId?: string }> = [];

    const catB = createCatalog(
      { network: new InMemoryBusNetwork(idB), replica: new InMemoryReplica('b'), dataDir: makeTempDir() },
      {
        deviceName: 'DevBox B',
        sessionSource: {
          async dispatchCommand(input) {
            inFlight += 1;
            maxConcurrent = Math.max(maxConcurrent, inFlight);
            await new Promise((r) => setTimeout(r, 15));
            dispatched.push({
              commandId: input.commandId,
              nativeInputId: input.nativeInputId,
              kind: input.kind,
              pendingId: input.pendingId,
            });
            inFlight -= 1;
            return { status: 'completed', contentRevision: 2, result: { ok: true, inputId: input.nativeInputId } };
          },
        },
      },
    );
    cleanups.push(() => catB.close());
    await catB.ready();

    const reg = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Orders',
        workspaceRef: '/repo/orders',
        nativeSessionId: 'ns-cmd-1',
        title: 'Command Session',
      }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { session: { sid: string } } };
    const sid = reg.data.session.sid;

    // 1. First prompt admission
    const first = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'cmd-1',
        writerEpoch: 1,
        kind: 'prompt',
        body: { text: 'fix checkout' },
      }),
      { principal: idM1, signal: new AbortController().signal },
    )).json()) as { data: { status: string; nativeInputId: string } };
    expect(first.data.status).toBe('admitted');
    expect(dispatched.length).toBe(1);

    // 2. Retry same commandId + same body -> duplicate, NO second dispatch
    const retry = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'cmd-1',
        writerEpoch: 1,
        kind: 'prompt',
        body: { text: 'fix checkout' },
      }),
      { principal: idM1, signal: new AbortController().signal },
    )).json()) as { data: { status: string; nativeInputId: string } };
    expect(retry.data.status).toBe('duplicate');
    expect(retry.data.nativeInputId).toBe(first.data.nativeInputId);
    expect(dispatched.length).toBe(1);

    // 3. Same commandId + DIFFERENT body -> conflict (409), original command untouched
    const conflictRes = await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'cmd-1',
        writerEpoch: 1,
        kind: 'prompt',
        body: { text: 'tampered different body' },
      }),
      { principal: idM1, signal: new AbortController().signal },
    );
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { data: { status: string } };
    expect(conflictBody.data.status).toBe('conflict');
    expect(dispatched.length).toBe(1);

    // 4. Two concurrent commands on same sid -> strictly serialized (maxConcurrent === 1)
    await Promise.all([
      catB.handle(
        jsonPost('/api/yuri/swarm/catalog/session/command', {
          sid,
          commandId: 'cmd-serial-a',
          writerEpoch: 1,
          kind: 'queue',
          body: { text: 'step A' },
        }),
        { principal: idM1, signal: new AbortController().signal },
      ),
      catB.handle(
        jsonPost('/api/yuri/swarm/catalog/session/command', {
          sid,
          commandId: 'cmd-serial-b',
          writerEpoch: 1,
          kind: 'queue',
          body: { text: 'step B' },
        }),
        { principal: idM2, signal: new AbortController().signal },
      ),
    ]);
    expect(maxConcurrent).toBe(1);

    // 5. Two devices concurrently reply to the SAME approval pendingId -> only ONE succeeds
    const [app1Res, app2Res] = await Promise.all([
      catB.handle(
        jsonPost('/api/yuri/swarm/catalog/session/command', {
          sid,
          commandId: 'cmd-approve-m1',
          writerEpoch: 1,
          kind: 'approval',
          pendingId: 'perm-99',
          body: { decision: 'allow' },
        }),
        { principal: idM1, signal: new AbortController().signal },
      ),
      catB.handle(
        jsonPost('/api/yuri/swarm/catalog/session/command', {
          sid,
          commandId: 'cmd-approve-m2',
          writerEpoch: 1,
          kind: 'approval',
          pendingId: 'perm-99',
          body: { decision: 'deny' },
        }),
        { principal: idM2, signal: new AbortController().signal },
      ),
    ]);
    const statuses = [app1Res.status, app2Res.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    expect(dispatched.filter((d) => d.pendingId === 'perm-99').length).toBe(1);

    // 6. Unknown receipt lookup returns status: 'unknown'
    const unknownRes = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/receipt', { sid, commandId: 'never-sent' }),
      { principal: idM1, signal: new AbortController().signal },
    )).json()) as { data: { status: string } };
    expect(unknownRes.data.status).toBe('unknown');
  });

  it('YR09 recovers pending receipts across restart via native input reconciliation without blind retry (S05)', async () => {
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const dataDir = makeTempDir();
    let dispatchCalls = 0;

    // First process crashes / drops mid-dispatch leaving pending receipts
    const cat1 = createCatalog(
      { network: new InMemoryBusNetwork(idB), replica: new InMemoryReplica('b'), dataDir },
      {
        deviceName: 'DevBox B',
        sessionSource: {
          async dispatchCommand() {
            dispatchCalls += 1;
            throw new Error('stream dropped after upstream send');
          },
        },
      },
    );
    await cat1.ready();
    const reg = (await (await cat1.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Orders',
        workspaceRef: '/repo/orders',
        nativeSessionId: 'ns-crash-1',
        title: 'Crash Test',
      }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { session: { sid: string } } };
    const sid = reg.data.session.sid;

    // Send two commands whose streams drop mid-flight -> both persisted as pending
    const c1Res = await cat1.handle(
      jsonPost('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'cmd-drop-confirmed',
        writerEpoch: 1,
        kind: 'prompt',
        body: { text: 'will reconcile completed' },
      }),
      { principal: idB, signal: new AbortController().signal },
    );
    expect(c1Res.status).toBe(202);
    const c1Body = (await c1Res.json()) as { data: { status: string; nativeInputId: string } };
    expect(c1Body.data.status).toBe('pending');
    const uncertain = await cat1.handle(jsonPost('/api/yuri/swarm/catalog/session/command', {
      sid, commandId: 'cmd-drop-confirmed', writerEpoch: 1, kind: 'prompt', body: { text: 'will reconcile completed' },
    }), { principal: idB, signal: new AbortController().signal });
    expect((await uncertain.json()).data.status).toBe('pending');
    expect(dispatchCalls).toBe(1);

    const c2Res = await cat1.handle(
      jsonPost('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'cmd-drop-uncertain',
        writerEpoch: 1,
        kind: 'prompt',
        body: { text: 'cannot confirm upstream' },
      }),
      { principal: idB, signal: new AbortController().signal },
    );
    const c2Body = (await c2Res.json()) as { data: { status: string; nativeInputId: string } };
    expect(c2Body.data.status).toBe('pending');
    await cat1.close();

    // Restart with the same dataDir and reconcile pending receipts by nativeInputId
    const cat2 = createCatalog(
      { network: new InMemoryBusNetwork(idB), replica: new InMemoryReplica('b'), dataDir },
      {
        deviceName: 'DevBox B',
        sessionSource: {
          async dispatchCommand() {
            dispatchCalls += 1;
            return { status: 'completed' };
          },
          async reconcileNativeInput({ nativeInputId }) {
            if (nativeInputId === c1Body.data.nativeInputId) return 'completed';
            return 'unknown';
          },
        },
      },
    );
    cleanups.push(() => cat2.close());
    await cat2.ready();

    const recSummary = await cat2.reconcilePendingReceipts();
    expect(recSummary.completed).toBe(1);
    expect(recSummary.unknown).toBe(1);
    // MUST NOT blindly retry dispatchCommand during reconciliation!
    expect(dispatchCalls).toBe(2);

    const r1 = (await (await cat2.handle(
      jsonPost('/api/yuri/swarm/catalog/session/receipt', { sid, commandId: 'cmd-drop-confirmed' }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { status: string } };
    expect(r1.data.status).toBe('completed');

    const r2 = (await (await cat2.handle(
      jsonPost('/api/yuri/swarm/catalog/session/receipt', { sid, commandId: 'cmd-drop-uncertain' }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { status: string } };
    expect(r2.data.status).toBe('unknown');
  });

  it('enforces freeze -> drain -> irreversible retire with idempotent handoverToken -> activate epoch+1 and rejects old epoch (S05)', async () => {
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const idC = makeIdentity({ deviceId: 'dev-c', instanceId: 'inst-c' });
    const sharedReplica = new InMemoryReplica('takeover');
    const peers: InMemoryBusNetwork[] = [];

    let pendingTools = 1;
    const catB = createCatalog(
      { network: new InMemoryBusNetwork(idB, peers), replica: sharedReplica, dataDir: makeTempDir() },
      {
        deviceName: 'DevBox B',
        sessionSource: {
          async dispatchCommand() {
            return { status: 'completed', contentRevision: 2 };
          },
          async getPendingSideEffects() {
            return pendingTools;
          },
          async exportEngineState() {
            return { exportable: true, stateDigest: 'sha256:eng-state', worktreeRef: 'git:abc123' };
          },
        },
      },
    );
    const catC = createCatalog(
      { network: new InMemoryBusNetwork(idC, peers), replica: sharedReplica, dataDir: makeTempDir() },
      {
        deviceName: 'Desktop C',
        sessionSource: {
          async dispatchCommand() {
            return { status: 'completed', contentRevision: 3 };
          },
        },
      },
    );
    cleanups.push(() => catB.close(), () => catC.close());
    await Promise.all([catB.ready(), catC.ready()]);

    const reg = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Orders',
        workspaceRef: '/repo/orders',
        nativeSessionId: 'ns-handover-1',
        title: 'Takeover Session',
      }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { session: { sid: string } } };
    const sid = reg.data.session.sid;

    // 1. Freeze on B -> new commands on B are rejected while frozen
    const freezeRes = await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/takeover', { action: 'freeze', sid }),
      { principal: idB, signal: new AbortController().signal },
    );
    expect(freezeRes.status).toBe(200);

    const cmdWhileFrozen = await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'cmd-frozen',
        writerEpoch: 1,
        kind: 'prompt',
        body: { text: 'blocked' },
      }),
      { principal: idB, signal: new AbortController().signal },
    );
    expect(cmdWhileFrozen.status).toBe(409);

    // 2. Retire fails while pending tool side-effects > 0
    const retireBlocked = await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/takeover', {
        action: 'retire',
        sid,
        target: { deviceId: 'dev-c', gatewayId: 'inst-c', runtimeId: 'default' },
      }),
      { principal: idB, signal: new AbortController().signal },
    );
    expect(retireBlocked.status).toBe(409);

    // 3. Drain tools and retire -> irreversible record + idempotent handoverToken
    pendingTools = 0;
    const retire1 = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/takeover', {
        action: 'retire',
        sid,
        target: { deviceId: 'dev-c', gatewayId: 'inst-c', runtimeId: 'default' },
      }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { handoverToken: string; nextWriterEpoch: number; retired: boolean } };
    expect(retire1.data.retired).toBe(true);
    expect(retire1.data.nextWriterEpoch).toBe(2);
    expect(retire1.data.handoverToken).toBeTruthy();

    // Re-fetching retire after lost ack returns the EXACT SAME handoverToken
    const retire2 = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/takeover', {
        action: 'retire',
        sid,
        target: { deviceId: 'dev-c', gatewayId: 'inst-c', runtimeId: 'default' },
      }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { handoverToken: string } };
    expect(retire2.data.handoverToken).toBe(retire1.data.handoverToken);

    // 4. Activate on C with handoverToken -> epoch advances to 2 and C becomes sole writer
    const activateRes = await catC.handle(
      jsonPost('/api/yuri/swarm/catalog/session/takeover', {
        action: 'activate',
        sid,
        handoverToken: retire1.data.handoverToken,
        newWriterEpoch: 2,
        nativeWorkspaceId: 'ws-c',
        nativeSessionId: 'ns-c-imported',
        localDirectory: '/work/c/orders',
      }),
      { principal: idC, signal: new AbortController().signal },
    );
    expect(activateRes.status).toBe(200);

    // Old epoch=1 command on B is rejected
    const staleCmdOnB = await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'cmd-old-epoch',
        writerEpoch: 1,
        kind: 'prompt',
        body: { text: 'stale epoch' },
      }),
      { principal: idB, signal: new AbortController().signal },
    );
    expect(staleCmdOnB.status).toBe(409);

    // New epoch=2 command on C succeeds
    const liveCmdOnC = await catC.handle(
      jsonPost('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'cmd-new-epoch',
        writerEpoch: 2,
        kind: 'prompt',
        body: { text: 'continue on C' },
      }),
      { principal: idC, signal: new AbortController().signal },
    );
    expect(liveCmdOnC.status).toBe(200);

    // Explicit fork creates a new branch preserving forkSourceSid
    const forkRes = (await (await catC.handle(
      jsonPost('/api/yuri/swarm/catalog/session/takeover', {
        action: 'fork',
        sid,
        title: 'Forked Branch',
        workspaceRef: '/work/c/orders',
        nativeSessionId: 'ns-c-fork-1',
      }),
      { principal: idC, signal: new AbortController().signal },
    )).json()) as { data: { session: { sid: string; forkSourceSid?: string } } };
    expect(forkRes.data.session.sid).not.toBe(sid);
    expect(forkRes.data.session.forkSourceSid).toBe(sid);
  });
});

describe('Y2 workspace.search cross-node merge & real Gateway adapter integration', () => {
  it('merges hits across online sources by (sid, position) and explicitly reports offline missingSources instead of empty success', async () => {
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const idC = makeIdentity({ deviceId: 'dev-c', instanceId: 'inst-c' });
    const sharedReplica = new InMemoryReplica('abc');
    const peers: InMemoryBusNetwork[] = [];

    const catA = createCatalog(
      { network: new InMemoryBusNetwork(idA, peers), replica: sharedReplica, dataDir: makeTempDir() },
      {
        deviceName: 'Mac A',
        sessionSource: {
          async searchLocal({ query }) {
            return {
              complete: true,
              hits: [
                {
                  nativeSessionId: 'ns-a-1',
                  messageId: 'm-a-1',
                  position: 10,
                  snippet: `Matched ${query} on Mac A`,
                  score: 0.9,
                },
              ],
            };
          },
        },
      },
    );
    const catB = createCatalog(
      { network: new InMemoryBusNetwork(idB, peers), replica: sharedReplica, dataDir: makeTempDir() },
      {
        deviceName: 'Linux B',
        sessionSource: {
          async searchLocal({ query }) {
            return {
              complete: true,
              hits: [
                {
                  nativeSessionId: 'ns-b-1',
                  messageId: 'm-b-1',
                  position: 20,
                  snippet: `Matched ${query} on Linux B`,
                  score: 0.85,
                },
              ],
            };
          },
        },
      },
    );
    const catC = createCatalog(
      { network: new InMemoryBusNetwork(idC, peers), replica: sharedReplica, dataDir: makeTempDir() },
      { deviceName: 'Offline Box C' },
    );
    cleanups.push(() => catA.close(), () => catB.close());
    await Promise.all([catA.ready(), catB.ready(), catC.ready()]);

    // Register sessions on A, B, and C so catalog knows all three sources exist
    await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Orders',
        workspaceRef: '/a/orders',
        nativeSessionId: 'ns-a-1',
        title: 'A Order',
      }),
      { principal: idA, signal: new AbortController().signal },
    );
    await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Orders',
        workspaceRef: '/b/orders',
        nativeSessionId: 'ns-b-1',
        title: 'B Order',
      }),
      { principal: idB, signal: new AbortController().signal },
    );
    await catC.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Orders',
        workspaceRef: '/c/orders',
        nativeSessionId: 'ns-c-1',
        title: 'C Order',
      }),
      { principal: idC, signal: new AbortController().signal },
    );

    // Take C offline (unpublishes its workspace service offer)
    await catC.close();

    const searchRes = await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/workspace/search', { query: 'payment', limit: 20 }),
      { principal: idA, signal: new AbortController().signal },
    );
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as {
      data: {
        hits: Array<{ sid: string; snippet: string; sourceDeviceName?: string }>;
        complete: boolean;
        missingSources: Array<{ gatewayId: string; deviceId: string; reason: string }>;
      };
    };
    expect(searchBody.data.hits.length).toBe(2);
    expect(searchBody.data.hits.some((h) => h.snippet.includes('Mac A') && h.sourceDeviceName === 'Mac A')).toBe(true);
    expect(searchBody.data.hits.some((h) => h.snippet.includes('Linux B') && h.sourceDeviceName === 'Linux B')).toBe(true);
    // Offline C MUST be reported in missingSources — never disguised as zero hits
    expect(searchBody.data.complete).toBe(false);
    expect(searchBody.data.missingSources.some((m) => m.gatewayId === 'inst-c' && m.reason === 'offline')).toBe(true);
  });

  it('integrates end-to-end with real Gateway TurnPages, SessionUpstream, and CanonicalEventBus via createGatewaySessionSource', async () => {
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

    // Real SessionUpstreamService feeding real createTurnPages + session.list
    const upstream: SessionUpstreamService = {
      apiBaseUrl: () => null,
      fetch: (async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname === '/api/session') {
          return Response.json({
            data: [
              {
                id: 'ses_real_1',
                directory: '/repo/real-app',
                title: 'Real Gateway Session',
                time: { created: 1000, updated: 2000 },
              },
            ],
            cursor: { next: null },
          });
        }
        if (url.pathname === '/api/session/ses_real_1/message') {
          return Response.json({
            data: [
              {
                id: 'msg_2',
                sessionID: 'ses_real_1',
                role: 'assistant',
                time: { created: 2000, completed: 2010 },
                parts: [{ id: 'p2', type: 'text', text: 'Real assistant reply' }],
              },
              {
                id: 'msg_1',
                sessionID: 'ses_real_1',
                role: 'user',
                time: { created: 1900 },
                parts: [{ id: 'p1', type: 'text', text: 'Real user question' }],
              },
            ],
            cursor: { next: null },
          });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      }) as typeof globalThis.fetch,
    };

    const turnPages = createTurnPages({ upstream });
    const dispatchedNative: string[] = [];
    const sessionSource = createGatewaySessionSource({
      upstream,
      turnPages,
      eventBus: bus,
      dispatchNative: async (cmd) => {
        dispatchedNative.push(cmd.nativeInputId);
        await runtime.runPromise(
          bus.publish({
            type: 'turn.completed',
            sessionId: cmd.nativeSessionId,
            directory: cmd.localDirectory,
            properties: { inputId: cmd.nativeInputId },
          }),
        );
        return { status: 'completed', result: { inputId: cmd.nativeInputId } };
      },
    });

    const self = makeIdentity({ deviceId: 'dev-gw', instanceId: 'inst-gw' });
    const catalog = createCatalog(
      { network: new InMemoryBusNetwork(self), replica: new InMemoryReplica('gw'), dataDir: dir },
      {
        deviceName: 'Real Gateway Mac',
        listLocalProjects: async () => [{ id: 'p-real', path: '/repo/real-app', label: 'Real App' }],
        sessionSource,
      },
    );
    cleanups.push(() => catalog.close());
    await catalog.ready();

    // 1. Sync from real upstream
    const sync = await catalog.syncFromLocal();
    expect(sync.complete).toBe(true);
    expect(sync.syncedSessions).toBe(1);

    // 2. Read catalog page and pick sid
    const page = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ sid: string; title: string; sourceDeviceName?: string }> } };
    expect(page.data.items.length).toBe(1);
    const sid = page.data.items[0]!.sid;
    expect(page.data.items[0]!.sourceDeviceName).toBe('Real Gateway Mac');

    // 3. Open session via real createTurnPages
    const open = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/session/open', { sid }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { page: Array<{ info: { id: string } }>; eventCut: number } };
    expect(open.data.page.map((m) => m.info.id)).toEqual(['msg_1', 'msg_2']);

    // 4. Watch session via real CanonicalEventBus, then dispatch command and receive live turn.completed
    const watchAbort = new AbortController();
    const watchRes = await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/session/watch', { sid, writerEpoch: 1, afterEvent: open.data.eventCut }),
      { principal: self, signal: watchAbort.signal },
    );
    expect(watchRes.status).toBe(200);
    const reader = watchRes.body!.getReader();
    const decoder = new TextDecoder();
    const readyFrame = decoder.decode((await reader.read()).value);
    expect(readyFrame).toContain('event: ready');

    const cmdRes = await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'cmd-real-1',
        writerEpoch: 1,
        kind: 'prompt',
        body: { text: 'run tests' },
      }),
      { principal: self, signal: new AbortController().signal },
    );
    expect(cmdRes.status).toBe(200);
    expect(dispatchedNative.length).toBe(1);

    const liveEventFrame = decoder.decode((await reader.read()).value);
    expect(liveEventFrame).toContain('turn.completed');
    watchAbort.abort();
  });

  it('covers critical edge invariants: stop on 403 without hopping, non-atomic eventCut buffer/snapshot, project createId receipt, and replica monotonic revision guard', async () => {
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const idM = makeIdentity({ deviceId: 'dev-m', instanceId: 'inst-m' });
    const peers: InMemoryBusNetwork[] = [];
    const sharedReplica = new InMemoryReplica('edge');

    let bCatalogCalls = 0;
    const netA = new InMemoryBusNetwork(idA, peers);
    const netB = new InMemoryBusNetwork(idB, peers);
    const netM = new InMemoryBusNetwork(idM, peers);

    const catA = createCatalog({ network: netA, replica: new InMemoryReplica('a'), dataDir: makeTempDir() }, { deviceName: 'A', isFirstDevice: () => true });
    const catB = createCatalog(
      { network: netB, replica: sharedReplica, dataDir: makeTempDir() },
      {
        deviceName: 'B',
        isFirstDevice: () => true,
        authorize(check) {
          if (check.operation === 'catalog.read' && check.caller.deviceId === 'dev-m') {
            bCatalogCalls += 1;
          }
          return { allowed: true };
        },
        sessionSource: {
          async loadTranscriptPage() {
            return { messages: [{ id: 'snap-1', text: 'snapshot' }], next: null, contentRevision: 3 };
          },
          subscribeSessionEvents({ onEvent }) {
            // Emit event synchronously during snapshot gap while eventCut is null
            queueMicrotask(() => onEvent({ seq: 5, type: 'message.updated', timestamp: 500 }));
            return { eventCut: null, unsubscribe: () => {} };
          },
          async dispatchCommand(input) {
            return { status: 'completed', result: { createdSid: `sid_for_${input.commandId}` } };
          },
        },
      },
    );
    const catM = createCatalog({ network: netM, replica: new InMemoryReplica('m'), dataDir: makeTempDir() }, { deviceName: 'M', publishServices: false });
    cleanups.push(() => catA.close(), () => catB.close(), () => catM.close());
    await Promise.all([catA.ready(), catB.ready(), catM.ready()]);

    // 1. Revoke M on A -> M requests catalog.page with preferRemote -> hits A (403) and MUST NOT hop to B
    await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/policy', { action: 'revokeDevice', deviceId: 'dev-m' }),
      { principal: idA, signal: new AbortController().signal },
    );
    const deniedNoHop = await catM.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions', preferRemote: true }),
      { principal: idM, signal: new AbortController().signal },
    );
    expect(deniedNoHop.status).toBe(403);
    expect(bCatalogCalls).toBe(0);

    // 2. Non-atomic eventCut (null) on B emits snapshot frame followed by buffered event
    const reg = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Edge',
        workspaceRef: '/repo/edge',
        nativeSessionId: 'ns-edge-1',
        title: 'Edge Session',
        contentRevision: 5,
      }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { session: { sid: string; projectId: string; partitionScope: string } } };
    const { sid, projectId, partitionScope } = reg.data.session;

    const watchAbort = new AbortController();
    const watchRes = await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/watch', { sid, writerEpoch: 1 }),
      { principal: idB, signal: watchAbort.signal },
    );
    expect(watchRes.status).toBe(200);
    const reader = watchRes.body!.getReader();
    const decoder = new TextDecoder();
    let streamText = '';
    for (let i = 0; i < 3; i += 1) {
      const part = await reader.read();
      if (part.value) streamText += decoder.decode(part.value);
      if (streamText.includes('"seq":5')) break;
    }
    expect(streamText).toContain('event: snapshot');
    expect(streamText).toContain('"seq":5');
    watchAbort.abort();

    // 3. Project-level create command & receipt lookup via (projectId, createId)
    const createCmd = await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/command', {
        projectId,
        commandId: 'create-101',
        kind: 'create',
        body: { title: 'New Chat' },
      }),
      { principal: idB, signal: new AbortController().signal },
    );
    expect(createCmd.status).toBe(200);
    const createRec = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/session/receipt', { projectId, createId: 'create-101' }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { status: string; receipt?: { commandId: string } } };
    expect(createRec.data.status).toBe('completed');
    expect(createRec.data.receipt?.commandId).toBe('create-101');

    // 4. Stale contentRevision arriving through Replica cannot overwrite newer session title
    await sharedReplica.write(partitionScope, [
      {
        key: `session/${sid}`,
        value: JSON.stringify({
          kind: 'session',
          sid,
          projectId,
          locationId: 'loc-old',
          title: 'Stale Overwrite Attempt',
          writer: { deviceId: 'dev-b', gatewayId: 'inst-b', runtimeId: 'default', epoch: 1 },
          contentRevision: 2, // lower than current 5!
          activityUpdatedAt: 1,
          createdAt: 1,
          updatedAt: 1,
          archivedAt: 0,
          partitionScope,
          replicaRefs: [],
        }),
      },
    ]);
    const pageAfterStale = (await (await catB.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ sid: string; title: string }> } };
    expect(pageAfterStale.data.items.find((i) => i.sid === sid)?.title).toBe('Edge Session');
  });
});
