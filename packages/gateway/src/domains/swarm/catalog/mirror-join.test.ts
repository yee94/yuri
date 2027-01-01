import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import type { Handler, Identity, Mutation, Network, Offer, Replica } from '../contracts.ts';
import type { PeerSyncResult, SyncSummary } from '../replica/types.ts';
import { createCatalog } from './index.ts';
import type { CatalogReplicaSync } from './types.ts';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix = 'yuri-mirror-join-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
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

function jsonPost(pathname: string, body: unknown): Request {
  return new Request(`http://yuri.internal${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000, stepMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(stepMs);
  }
  expect(await predicate()).toBe(true);
}

/**
 * Network bus matching Tandem's real snapshot publish semantics:
 * metadata passed to `publish()` is copied at publish time and cannot be mutated in place.
 */
class SnapshotBusNetwork implements Network {
  private nextToken = 1;
  private readonly published = new Map<number, { service: string; offer: Offer; handler: Handler }>();
  online = true;
  readonly publishCounts = new Map<string, number>();

  constructor(
    readonly self: Identity,
    private readonly peers: SnapshotBusNetwork[],
  ) {
    this.peers.push(this);
  }

  list(service: string): readonly Offer[] {
    const out: Offer[] = [];
    for (const peer of this.peers) {
      if (!peer.online) continue;
      for (const entry of peer.published.values()) {
        if (entry.service === service) {
          out.push(entry.offer);
        }
      }
    }
    return out;
  }

  async syncService(service: string): Promise<readonly Offer[]> {
    return this.list(service);
  }

  publish(service: string, metadata: Record<string, unknown>, handler: Handler): () => void {
    const token = this.nextToken++;
    // Match Tandem adapter: snapshot shallow copy so in-place mutations never propagate!
    const snapshotMetadata = { ...metadata };
    const offer: Offer = {
      id: `offer:${this.self.instanceId}:${service}:${token}`,
      service,
      instanceId: this.self.instanceId,
      deviceId: this.self.deviceId,
      revision: `rev_${token}`,
      expiresAt: Date.now() + 60_000,
      metadata: snapshotMetadata,
    };
    this.published.set(token, { service, offer, handler });
    this.publishCounts.set(service, (this.publishCounts.get(service) ?? 0) + 1);
    return () => {
      this.published.delete(token);
    };
  }

  async request(eligible: readonly Offer[], request: Request): Promise<Response> {
    const target = eligible[0];
    if (!target) return Response.json({ error: 'no_offers' }, { status: 503 });
    const peer = this.peers.find((p) => p.online && p.self.instanceId === target.instanceId);
    if (!peer) return Response.json({ error: 'peer_offline' }, { status: 503 });
    const entry = [...peer.published.values()].find(
      (e) => e.service === target.service && e.offer.id === target.id,
    );
    if (!entry) return Response.json({ error: 'stale_offer' }, { status: 503 });
    return entry.handler(request, { principal: this.self, signal: request.signal });
  }
}

/**
 * In-memory bidirectional Replica + CatalogReplicaSync test double.
 * Replicates real Folio causal vector merge, scope allowlists, gaps, and sync listeners.
 */
class SyncableReplica implements Replica, CatalogReplicaSync {
  private readonly store = new Map<string, Map<string, (string | null)[]>>();
  private readonly vectors = new Map<string, Record<string, number>>();
  private readonly listeners = new Set<(scope: string, keys: readonly string[]) => void>();
  private readonly syncListeners = new Set<(summary: SyncSummary) => void>();
  paused = false;
  online = true;
  failNextSyncs = 0;
  forceGaps = false;
  allowedScopePredicate: (scope: string) => boolean = () => true;
  syncCalls = 0;
  scans = 0;

  constructor(
    readonly actorId: string,
    readonly identity: Identity,
    private readonly mesh: SyncableReplica[],
  ) {
    this.mesh.push(this);
  }

  scopes(): readonly string[] {
    return [...this.store.keys()].sort();
  }

  get(scope: string, key: string): readonly (string | null)[] {
    return this.store.get(scope)?.get(key) ?? [];
  }

  *scan(scope: string, prefix: string): Iterable<[string, readonly (string | null)[]]> {
    this.scans++;
    const bucket = this.store.get(scope);
    if (!bucket) return;
    for (const [key, values] of bucket.entries()) {
      if (key.startsWith(prefix)) yield [key, values];
    }
  }

  async write(scope: string, changes: readonly Mutation[]): Promise<void> {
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
    this.emitKeys(scope, keys);
  }

  vector(scope: string): Record<string, number> {
    return { ...(this.vectors.get(scope) ?? {}) };
  }

  subscribe(listener: (scope: string, keys: readonly string[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onSync(listener: (summary: SyncSummary) => void): () => void {
    this.syncListeners.add(listener);
    return () => this.syncListeners.delete(listener);
  }

  private emitKeys(scope: string, keys: readonly string[]): void {
    if (keys.length === 0) return;
    for (const listener of [...this.listeners]) {
      listener(scope, keys);
    }
  }

  private copyFrom(source: SyncableReplica, scope: string): number {
    const srcBucket = source.store.get(scope);
    const srcVec = source.vectors.get(scope) ?? {};
    let dstBucket = this.store.get(scope);
    if (!dstBucket) {
      dstBucket = new Map();
      this.store.set(scope, dstBucket);
    }
    const dstVec = this.vectors.get(scope) ?? {};
    let ops = 0;
    const changedKeys: string[] = [];

    if (srcBucket) {
      for (const [key, values] of srcBucket.entries()) {
        const existing = dstBucket.get(key);
        const same = existing && JSON.stringify(existing) === JSON.stringify(values);
        if (!same) {
          dstBucket.set(key, [...values]);
          changedKeys.push(key);
          ops += 1;
        }
      }
    }
    let vecChanged = false;
    for (const [actor, seq] of Object.entries(srcVec)) {
      if (seq > (dstVec[actor] ?? 0)) {
        dstVec[actor] = seq;
        vecChanged = true;
      }
    }
    this.vectors.set(scope, dstVec);
    if (changedKeys.length > 0) {
      this.emitKeys(scope, changedKeys);
    } else if (vecChanged) {
      // keep vector aligned even when values already matched
    }
    return ops;
  }

  async sync(targetScope?: string): Promise<SyncSummary> {
    this.syncCalls += 1;
    if (this.paused || !this.online) {
      const empty: SyncSummary = {
        peersAttempted: 0,
        peersSucceeded: 0,
        peersSkippedUnauthorized: 0,
        pulledOps: 0,
        pushedOps: 0,
        results: [],
      };
      for (const l of [...this.syncListeners]) l(empty);
      return empty;
    }

    if (this.failNextSyncs > 0) {
      this.failNextSyncs -= 1;
      throw new Error('simulated_replica_sync_failure');
    }

    const results: PeerSyncResult[] = [];
    let peersAttempted = 0;
    let peersSucceeded = 0;
    let totalPulled = 0;
    let totalPushed = 0;

    for (const peer of this.mesh) {
      if (peer === this || !peer.online || peer.paused) continue;
      peersAttempted += 1;

      const candidateScopes = new Set<string>([
        ...(targetScope ? [targetScope] : [...this.store.keys(), ...peer.store.keys()]),
      ]);
      const authorizedScopes = [...candidateScopes]
        .filter((s) => this.allowedScopePredicate(s) && peer.allowedScopePredicate(s))
        .sort();

      if (this.forceGaps || peer.forceGaps) {
        const gapScope = authorizedScopes[0] ?? 'catalog:gap';
        results.push({
          peerInstanceId: peer.identity.instanceId,
          peerDeviceId: peer.identity.deviceId,
          ok: true,
          pulledOps: 0,
          pushedOps: 0,
          scopesSynced: [],
          gaps: [{ scope: gapScope, missing: [{ actor: peer.actorId, fromInclusive: 1, throughInclusive: 1 }] }],
        });
        continue;
      }

      let pulledOps = 0;
      let pushedOps = 0;
      for (const sc of authorizedScopes) {
        pulledOps += this.copyFrom(peer, sc);
        pushedOps += peer.copyFrom(this, sc);
      }

      peersSucceeded += 1;
      totalPulled += pulledOps;
      totalPushed += pushedOps;
      results.push({
        peerInstanceId: peer.identity.instanceId,
        peerDeviceId: peer.identity.deviceId,
        ok: true,
        pulledOps,
        pushedOps,
        scopesSynced: authorizedScopes,
        gaps: [],
      });
    }

    const summary: SyncSummary = {
      peersAttempted,
      peersSucceeded,
      peersSkippedUnauthorized: 0,
      pulledOps: totalPulled,
      pushedOps: totalPushed,
      results,
    };
    for (const l of [...this.syncListeners]) l(summary);
    return summary;
  }
}

describe('Catalog mirror initial join & admission coordinator', () => {
  it('blocks catalog publication and returns 503 to remote reads until real initial scan completes (with failure retry), while keeping local UI and session/workspace unblocked', async () => {
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const idPeer = makeIdentity({ deviceId: 'dev-peer', instanceId: 'inst-peer' });
    const idOutsider = makeIdentity({ accountId: 'acc-mallory', deviceId: 'dev-x', instanceId: 'inst-x' });
    const netPeers: SnapshotBusNetwork[] = [];
    const replicaMesh: SyncableReplica[] = [];

    const netA = new SnapshotBusNetwork(idA, netPeers);
    const netPeer = new SnapshotBusNetwork(idPeer, netPeers);
    const repA = new SyncableReplica('actor-a', idA, replicaMesh);

    let scanAttempt = 0;
    let releaseSecondAttempt!: () => void;
    const secondAttemptGate = new Promise<void>((r) => {
      releaseSecondAttempt = r;
    });

    const catA = createCatalog(
      { network: netA, replica: repA, dataDir: makeTempDir('first-') },
      {
        deviceName: 'First Mac',
        isFirstDevice: () => true,
        mirrorRetryBaseMs: 15,
        mirrorRetryMaxMs: 50,
        listLocalProjects: async () => [{ id: 'p-1', path: '/repo/alpha', label: 'Alpha' }],
        sessionSource: {
          async listSessionsPage() {
            scanAttempt += 1;
            if (scanAttempt === 1) {
              // First attempt fails with partial truncation -> must NOT mark ready!
              return {
                items: [{ id: 'ses-1', directory: '/repo/alpha', title: 'Alpha Chat', time: { created: 100, updated: 200 } }],
                nextCursor: null,
                truncated: true,
              };
            }
            await secondAttemptGate;
            return {
              items: [{ id: 'ses-1', directory: '/repo/alpha', title: 'Alpha Chat', time: { created: 100, updated: 200 } }],
              nextCursor: null,
            };
          },
        },
      },
    );
    cleanups.push(() => catA.close());

    // ready() must not block on the gated initial scan
    await catA.ready();
    expect(catA.getInitialJoinProgress()).toBeNull();
    await waitUntil(() => scanAttempt >= 2);

    // Before initial scan succeeds: catalog is NOT published, session & workspace ARE published
    expect(netPeer.list('catalog')).toHaveLength(0);
    expect(netPeer.list('session')).toHaveLength(1);
    expect(netPeer.list('workspace')).toHaveLength(1);
    expect(catA.isMirrorReady()).toBe(false);

    // Local UI stays fully functional
    const localPage = await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'projects' }),
      { principal: idA, signal: new AbortController().signal },
    );
    expect(localPage.status).toBe(200);

    // Authorized remote reads (/page, /lookup, /lookup batch, /watch) are guarded with 503
    const remoteReadBefore = await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
      { principal: idPeer, signal: new AbortController().signal },
    );
    expect(remoteReadBefore.status).toBe(503);

    const remoteLookupBefore = await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/lookup', { sid: 'sid-missing' }),
      { principal: idPeer, signal: new AbortController().signal },
    );
    expect(remoteLookupBefore.status).toBe(503);

    const remoteBatchLookupBefore = await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/lookup', { sids: ['sid-1'] }),
      { principal: idPeer, signal: new AbortController().signal },
    );
    expect(remoteBatchLookupBefore.status).toBe(503);

    const remoteWatchBefore = await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/watch', {}),
      { principal: idPeer, signal: new AbortController().signal },
    );
    expect(remoteWatchBefore.status).toBe(503);

    // Unauthorized cross-account request still fails closed with 403 (not 503)
    const outsiderRead = await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
      { principal: idOutsider, signal: new AbortController().signal },
    );
    expect(outsiderRead.status).toBe(403);

    const outsiderBatchLookup = await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/lookup', { sids: ['sid-1'] }),
      { principal: idOutsider, signal: new AbortController().signal },
    );
    expect(outsiderBatchLookup.status).toBe(403);

    // Release retry attempt -> initial scan completes cleanly -> catalog publishes with mirrorReady: true & coverage
    releaseSecondAttempt();
    await waitUntil(() => netPeer.list('catalog').length === 1);

    const offers = netPeer.list('catalog');
    expect(offers[0]!.metadata.mirrorReady).toBe(true);
    const cov = offers[0]!.metadata.coverage as Record<string, Record<string, number>>;
    expect(cov[`catalog:${catA.spaceId}:projects`]?.['actor-a']).toBeGreaterThan(0);
    expect(cov[`catalog:${catA.spaceId}:sessions:0`]?.['actor-a']).toBeGreaterThan(0);
    expect(catA.isMirrorReady()).toBe(true);

    // Remote read now succeeds with 200 and full scanned history
    const remoteReadAfter = await netPeer.request(offers, jsonPost('/page', { collection: 'sessions' }));
    expect(remoteReadAfter.status).toBe(200);
    const body = (await remoteReadAfter.json()) as { complete: boolean; data: { items: Array<{ title: string }> } };
    expect(body.complete).toBe(true);
    expect(body.data.items.map((i) => i.title)).toEqual(['Alpha Chat']);
  });

  it('requires subsequent new device to complete a real bidirectional merge with a ready mirror peer, rejects empty peers/gaps/non-catalog-only syncs, and refuses ready from another incomplete new node', async () => {
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const idC = makeIdentity({ deviceId: 'dev-c', instanceId: 'inst-c' });
    const idPhone = makeIdentity({ deviceId: 'dev-phone', instanceId: 'inst-phone' });

    const netPeers: SnapshotBusNetwork[] = [];
    const replicaMesh: SyncableReplica[] = [];

    const netA = new SnapshotBusNetwork(idA, netPeers);
    const netB = new SnapshotBusNetwork(idB, netPeers);
    const netC = new SnapshotBusNetwork(idC, netPeers);
    const netPhone = new SnapshotBusNetwork(idPhone, netPeers);

    const repA = new SyncableReplica('actor-a', idA, replicaMesh);
    const repB = new SyncableReplica('actor-b', idB, replicaMesh);
    const repC = new SyncableReplica('actor-c', idC, replicaMesh);

    // Start first device A offline initially so B starts with empty peers
    netA.online = false;
    repA.online = false;
    netC.online = false;
    repC.online = false;

    const catB = createCatalog(
      { network: netB, replica: repB, dataDir: makeTempDir('node-b-') },
      {
        deviceName: 'Node B',
        isFirstDevice: () => false,
        mirrorRetryBaseMs: 20,
        mirrorRetryMaxMs: 60,
        listLocalProjects: async () => [{ id: 'p-b', path: '/repo/b', label: 'Proj B' }],
        sessionSource: {
          async listSessionsPage() {
            return {
              items: [{ id: 'ses-shared', directory: '/repo/b', title: 'Session B', time: { created: 10, updated: 20 } }],
              nextCursor: null,
            };
          },
        },
      },
    );
    cleanups.push(() => catB.close());
    await catB.ready();

    // 1. Empty peers must NEVER allow B to become ready
    await waitUntil(() => repB.syncCalls >= 2);
    expect(catB.getInitialJoinProgress()?.mirrorReady).toBe(false);
    expect(catB.isMirrorReady()).toBe(false);
    expect(netPhone.list('catalog')).toHaveLength(0);

    // 2. Bring up another incomplete new node C -> B and C sync via Folio, but NEITHER is mirrorReady!
    netC.online = true;
    repC.online = true;
    const catC = createCatalog(
      { network: netC, replica: repC, dataDir: makeTempDir('node-c-') },
      {
        deviceName: 'Node C',
        isFirstDevice: () => false,
        mirrorRetryBaseMs: 20,
        mirrorRetryMaxMs: 60,
        listLocalProjects: async () => [{ id: 'p-c', path: '/repo/c', label: 'Proj C' }],
        sessionSource: {
          async listSessionsPage() {
            return {
              items: [{ id: 'ses-shared', directory: '/repo/c', title: 'Session C', time: { created: 10, updated: 20 } }],
              nextCursor: null,
            };
          },
        },
      },
    );
    cleanups.push(() => catC.close());
    await catC.ready();

    const syncsBeforePeerC = repB.syncCalls;
    await waitUntil(() => repB.syncCalls >= syncsBeforePeerC + 2 && repC.syncCalls >= 2);
    expect(catB.isMirrorReady()).toBe(false);
    expect(catC.isMirrorReady()).toBe(false);
    expect(netPhone.list('catalog')).toHaveLength(0);

    // 3. Bring up first device A with gaps forced first, then non-catalog scope only -> B still must NOT become ready
    netA.online = true;
    repA.online = true;
    repA.forceGaps = true;
    const catA = createCatalog(
      { network: netA, replica: repA, dataDir: makeTempDir('node-a-') },
      {
        deviceName: 'Node A',
        isFirstDevice: () => true,
        mirrorRetryBaseMs: 20,
        mirrorRetryMaxMs: 60,
        listLocalProjects: async () => [{ id: 'p-a', path: '/repo/a', label: 'Proj A' }],
        sessionSource: {
          async listSessionsPage() {
            return {
              items: [{ id: 'ses-shared', directory: '/repo/a', title: 'Session A', time: { created: 10, updated: 20 } }],
              nextCursor: null,
            };
          },
        },
      },
    );
    cleanups.push(() => catA.close());
    await catA.ready();
    await waitUntil(() => catA.isMirrorReady());

    const bSyncBeforeGapCheck = repB.syncCalls;
    await waitUntil(() => repB.syncCalls >= bSyncBeforeGapCheck + 2);
    expect(catB.isMirrorReady()).toBe(false);

    // Only allow non-catalog scope ('usage') on A -> still must NOT mark B ready
    repA.forceGaps = false;
    repA.allowedScopePredicate = (scope) => scope === 'usage';
    await repA.write('usage', [{ key: 'u1', value: '{"tokens":1}' }]);
    const bSyncBeforeUsageOnly = repB.syncCalls;
    await waitUntil(() => repB.syncCalls >= bSyncBeforeUsageOnly + 2);
    expect(catB.isMirrorReady()).toBe(false);

    // 4. Now allow catalog scopes -> B and C complete bidirectional merge with A and become ready!
    repA.allowedScopePredicate = () => true;
    await waitUntil(() => catB.isMirrorReady() && catC.isMirrorReady(), 5000);
    expect(catB.getInitialJoinProgress()).toBeNull();
    expect(catC.getInitialJoinProgress()).toBeNull();

    const bOffer = netPhone.list('catalog').find((o) => o.instanceId === 'inst-b');
    expect(bOffer).toBeDefined();
    expect(bOffer!.metadata.mirrorReady).toBe(true);
    const bPageRes = await netPhone.request([bOffer!], jsonPost('/page', { collection: 'sessions' }));
    expect(bPageRes.status).toBe(200);
    const bPage = (await bPageRes.json()) as { data: { items: Array<{ title: string }> } };
    expect(bPage.data.items.map((i) => i.title).sort()).toEqual(['Session A', 'Session B', 'Session C']);
  });

  it('restores persisted mirrorReady immediately across restarts without requiring online peers', async () => {
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const idPhone = makeIdentity({ deviceId: 'dev-phone', instanceId: 'inst-phone' });
    const netPeers: SnapshotBusNetwork[] = [];
    const replicaMesh: SyncableReplica[] = [];

    const netA = new SnapshotBusNetwork(idA, netPeers);
    const netB = new SnapshotBusNetwork(idB, netPeers);
    const netPhone = new SnapshotBusNetwork(idPhone, netPeers);
    const repA = new SyncableReplica('actor-a', idA, replicaMesh);
    const repB = new SyncableReplica('actor-b', idB, replicaMesh);
    const dirB = makeTempDir('persist-b-');

    const catA = createCatalog(
      { network: netA, replica: repA, dataDir: makeTempDir('persist-a-') },
      {
        deviceName: 'Node A',
        isFirstDevice: () => true,
        listLocalProjects: async () => [{ id: 'p-a', path: '/repo/a', label: 'Proj A' }],
      },
    );
    const catB1 = createCatalog(
      { network: netB, replica: repB, dataDir: dirB },
      {
        deviceName: 'Node B',
        isFirstDevice: () => false,
        mirrorRetryBaseMs: 20,
        mirrorRetryMaxMs: 50,
        listLocalProjects: async () => [{ id: 'p-b', path: '/repo/b', label: 'Proj B' }],
      },
    );
    cleanups.push(() => catA.close());
    await Promise.all([catA.ready(), catB1.ready()]);
    await waitUntil(() => catB1.isMirrorReady());

    // Close B and take A offline
    await catB1.close();
    netA.online = false;
    repA.online = false;

    // Restart B on same dataDir with NO peers online -> must immediately restore mirrorReady!
    const netB2 = new SnapshotBusNetwork(idB, netPeers);
    const repB2 = repB;
    repB2.scans = 0;
    const catB2 = createCatalog(
      { network: netB2, replica: repB2, dataDir: dirB },
      {
        deviceName: 'Node B',
        isFirstDevice: () => false,
        mirrorRetryBaseMs: 20,
        mirrorRetryMaxMs: 50,
        listLocalProjects: async () => [{ id: 'p-b', path: '/repo/b', label: 'Proj B' }],
      },
    );
    cleanups.push(() => catB2.close());
    await catB2.ready();

    expect(catB2.isMirrorReady()).toBe(true);
    expect(catB2.getInitialJoinProgress()).toBeNull();
    expect(repB2.scans).toBe(0);
    const bOffer = netPhone.list('catalog').find((o) => o.instanceId === 'inst-b');
    expect(bOffer?.metadata.mirrorReady).toBe(true);
  });

  it('prevents deadlock when two upgraded legacy devices lack persisted join markers, while never misclassifying a crashed new device as legacy', async () => {
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const idC = makeIdentity({ deviceId: 'dev-c', instanceId: 'inst-c' });
    const idNew = makeIdentity({ deviceId: 'dev-new', instanceId: 'inst-new' });
    const dirB = makeTempDir('legacy-b-');
    const dirC = makeTempDir('legacy-c-');
    const dirNew = makeTempDir('crash-new-');

    // Simulate two legacy SQLite DBs created BEFORE mirror_join_state_v1 existed
    const { openSqliteDb } = await import('../../../core/sqlite.ts');
    const { createCatalogStore } = await import('./store.ts');
    const { deriveSpaceId } = await import('./policy.ts');
    const spaceId = deriveSpaceId(idB);

    const seedLegacyDb = async (dir: string, id: Identity, projName: string, actor: string) => {
      const db = await openSqliteDb(path.join(dir, 'swarm-catalog.sqlite'));
      const store = createCatalogStore({ db, spaceId, partitionCapacity: 500, now: Date.now });
      store.registerProjectAndLocation({
        name: projName,
        instance: { deviceId: id.deviceId, gatewayId: id.instanceId, runtimeId: 'default' },
        workspaceRef: `/repo/${projName}`,
      });
      store.updatePartitionVector(`catalog:${spaceId}:projects`, { [actor]: 1 });
      db.close();
    };
    await seedLegacyDb(dirB, idB, 'LegacyB', 'actor-b');
    await seedLegacyDb(dirB, idC, 'CachedRemote', 'actor-c');
    await seedLegacyDb(dirC, idC, 'LegacyC', 'actor-c');

    const netPeers: SnapshotBusNetwork[] = [];
    const replicaMesh: SyncableReplica[] = [];
    const netB = new SnapshotBusNetwork(idB, netPeers);
    const netC = new SnapshotBusNetwork(idC, netPeers);
    const repB = new SyncableReplica('actor-b', idB, replicaMesh);
    const repC = new SyncableReplica('actor-c', idC, replicaMesh);

    const catB = createCatalog(
      { network: netB, replica: repB, dataDir: dirB },
      {
        deviceName: 'Legacy B',
        isFirstDevice: () => false,
        mirrorRetryBaseMs: 20,
        mirrorRetryMaxMs: 50,
        listLocalProjects: async () => [{ id: 'lb', path: '/repo/LegacyB', label: 'LegacyB' }],
      },
    );
    repC.online = false;
    await catB.ready();
    await waitUntil(() => catB.isMirrorReady() || repB.syncCalls > 0);
    expect(catB.isMirrorReady()).toBe(false);
    repC.online = true;
    const catC = createCatalog(
      { network: netC, replica: repC, dataDir: dirC },
      {
        deviceName: 'Legacy C',
        isFirstDevice: () => false,
        mirrorRetryBaseMs: 20,
        mirrorRetryMaxMs: 50,
        listLocalProjects: async () => [{ id: 'lc', path: '/repo/LegacyC', label: 'LegacyC' }],
      },
    );
    cleanups.push(() => catB.close(), () => catC.close());
    await Promise.all([catB.ready(), catC.ready()]);

    // Both upgraded legacy nodes break symmetry via real bidirectional merge without deadlocking!
    await waitUntil(() => catB.isMirrorReady() && catC.isMirrorReady(), 4000);

    // Contrast: a brand-new device that scans local projects and crashes before merging must NOT become legacy on restart
    const isolatedNet1 = new SnapshotBusNetwork(idNew, []);
    const isolatedRep1 = new SyncableReplica('actor-new', idNew, []);
    const catNew1 = createCatalog(
      { network: isolatedNet1, replica: isolatedRep1, dataDir: dirNew },
      {
        deviceName: 'New Node',
        isFirstDevice: () => false,
        mirrorRetryBaseMs: 20,
        mirrorRetryMaxMs: 50,
        listLocalProjects: async () => [{ id: 'pn', path: '/repo/new', label: 'NewProj' }],
      },
    );
    await catNew1.ready();
    await waitUntil(() => isolatedRep1.syncCalls >= 1);
    expect(catNew1.isMirrorReady()).toBe(false);
    await catNew1.close();

    // Restart crashed new node alongside another incomplete new node -> STILL must NOT become ready!
    const crashMeshNets: SnapshotBusNetwork[] = [];
    const crashMeshReps: SyncableReplica[] = [];
    const netNew2 = new SnapshotBusNetwork(idNew, crashMeshNets);
    const repNew2 = new SyncableReplica('actor-new', idNew, crashMeshReps);
    const idNewPeer = makeIdentity({ deviceId: 'dev-new2', instanceId: 'inst-new2' });
    const netNewPeer = new SnapshotBusNetwork(idNewPeer, crashMeshNets);
    const repNewPeer = new SyncableReplica('actor-new2', idNewPeer, crashMeshReps);

    const catNew2 = createCatalog(
      { network: netNew2, replica: repNew2, dataDir: dirNew },
      {
        deviceName: 'New Node',
        isFirstDevice: () => false,
        mirrorRetryBaseMs: 20,
        mirrorRetryMaxMs: 50,
        listLocalProjects: async () => [{ id: 'pn', path: '/repo/new', label: 'NewProj' }],
      },
    );
    const catNewPeer = createCatalog(
      { network: netNewPeer, replica: repNewPeer, dataDir: makeTempDir('crash-new2-') },
      {
        deviceName: 'New Node 2',
        isFirstDevice: () => false,
        mirrorRetryBaseMs: 20,
        mirrorRetryMaxMs: 50,
        listLocalProjects: async () => [{ id: 'pn2', path: '/repo/new2', label: 'NewProj2' }],
      },
    );
    cleanups.push(() => catNew2.close(), () => catNewPeer.close());
    await Promise.all([catNew2.ready(), catNewPeer.ready()]);
    await waitUntil(() => repNew2.syncCalls >= 2 && repNewPeer.syncCalls >= 2);
    expect(catNew2.isMirrorReady()).toBe(false);
    expect(catNewPeer.isMirrorReady()).toBe(false);
  });

  it('republishes immutable Tandem snapshot metadata when coverage advances and enforces mirrorReady === true on client catalog routing', async () => {
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const idUnready = makeIdentity({ deviceId: 'dev-u', instanceId: 'inst-u' });
    const idClient = makeIdentity({ deviceId: 'dev-client', instanceId: 'inst-client' });

    const netPeers: SnapshotBusNetwork[] = [];
    const netA = new SnapshotBusNetwork(idA, netPeers);
    const netUnready = new SnapshotBusNetwork(idUnready, netPeers);
    const netClient = new SnapshotBusNetwork(idClient, netPeers);
    const repA = new SyncableReplica('actor-a', idA, []);
    const repClient = new SyncableReplica('actor-client', idClient, []);

    const catA = createCatalog(
      { network: netA, replica: repA, dataDir: makeTempDir('snap-a-') },
      { deviceName: 'Node A', isFirstDevice: () => true },
    );
    const catClient = createCatalog(
      { network: netClient, replica: repClient, dataDir: makeTempDir('snap-client-') },
      { deviceName: 'Client', publishServices: false, isFirstDevice: () => true },
    );
    cleanups.push(() => catA.close(), () => catClient.close());
    await Promise.all([catA.ready(), catClient.ready()]);
    expect(catClient.getInitialJoinProgress()).toBeNull();

    const scope = `catalog:${catA.spaceId}:sessions:0`;

    // Publish a bogus/legacy catalog offer without mirrorReady: true that claims huge coverage
    let unreadyHitCount = 0;
    netUnready.publish(
      'catalog',
      {
        spaceId: catA.spaceId,
        protocolVersion: 1,
        gatewayId: 'inst-u',
        coverage: { [scope]: { 'actor-a': 999 } },
      },
      async () => {
        unreadyHitCount += 1;
        return Response.json({
          requestId: 'r',
          servingInstance: { deviceId: 'dev-u', gatewayId: 'inst-u', runtimeId: 'default' },
          coverage: { [scope]: { 'actor-a': 999 } },
          data: { items: [] },
        });
      },
    );

    // Client requires { 'actor-a': 10 } -> Node A does not satisfy yet, Unready lacks mirrorReady: true -> MUST preserve cache!
    const preservedRes = await catClient.handle(
      jsonPost('/api/yuri/swarm/catalog/page', {
        collection: 'sessions',
        preferRemote: true,
        minimumCoverage: { [scope]: { 'actor-a': 10 } },
      }),
      { principal: idClient, signal: new AbortController().signal },
    );
    expect(preservedRes.status).toBe(200);
    const preservedBody = (await preservedRes.json()) as { complete: boolean; data: { preserved?: boolean } };
    expect(preservedBody.complete).toBe(false);
    expect(preservedBody.data.preserved).toBe(true);
    expect(unreadyHitCount).toBe(0);

    // Now advance coverage on Node A -> MUST republish fresh snapshot metadata (never relying on in-place mutation)
    const pubBefore = netA.publishCounts.get('catalog') ?? 0;
    await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'registerSession',
        projectName: 'Orders',
        workspaceRef: '/repo/orders',
        nativeSessionId: 'ns-snap-1',
        title: 'Fresh Snapshot Session',
      }),
      { principal: idA, signal: new AbortController().signal },
    );
    await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/mutate', {
        action: 'setPartitionCoverage',
        scope,
        vector: { 'actor-a': 12 },
      }),
      { principal: idA, signal: new AbortController().signal },
    );
    expect((netA.publishCounts.get('catalog') ?? 0)).toBeGreaterThan(pubBefore);

    const aOffer = netClient.list('catalog').find((o) => o.instanceId === 'inst-a');
    expect(aOffer?.metadata.mirrorReady).toBe(true);
    expect((aOffer?.metadata.coverage as Record<string, Record<string, number>>)[scope]?.['actor-a']).toBe(12);

    // Client now routes directly to Node A (and still never hits Unready)
    const switchedRes = await catClient.handle(
      jsonPost('/api/yuri/swarm/catalog/page', {
        collection: 'sessions',
        preferRemote: true,
        minimumCoverage: { [scope]: { 'actor-a': 10 } },
      }),
      { principal: idClient, signal: new AbortController().signal },
    );
    expect(switchedRes.status).toBe(200);
    const switchedBody = (await switchedRes.json()) as {
      servingInstance: { deviceId: string };
      data: { items: Array<{ title: string }> };
    };
    expect(switchedBody.servingInstance.deviceId).toBe('dev-a');
    expect(switchedBody.data.items.some((i) => i.title === 'Fresh Snapshot Session')).toBe(true);
    expect(unreadyHitCount).toBe(0);
  });

  it('supports explicit options.replicaSync, respects paused state, and retries after sync exceptions until merge succeeds', async () => {
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const netPeers: SnapshotBusNetwork[] = [];
    const replicaMesh: SyncableReplica[] = [];

    const netA = new SnapshotBusNetwork(idA, netPeers);
    const netB = new SnapshotBusNetwork(idB, netPeers);
    const repA = new SyncableReplica('actor-a', idA, replicaMesh);
    const repB = new SyncableReplica('actor-b', idB, replicaMesh);

    const catA = createCatalog(
      { network: netA, replica: repA, dataDir: makeTempDir('exp-a-') },
      {
        deviceName: 'Node A',
        isFirstDevice: () => true,
        listLocalProjects: async () => [{ id: 'p-a', path: '/repo/a', label: 'Proj A' }],
      },
    );
    cleanups.push(() => catA.close());
    await catA.ready();
    await waitUntil(() => catA.isMirrorReady());

    // Pass minimal Replica in context + explicit replicaSync in CatalogOptions; start paused & inject transient sync error
    repB.paused = true;
    repB.failNextSyncs = 1;
    const minimalReplica: Replica = {
      get: (s, k) => repB.get(s, k),
      scan: (s, p) => repB.scan(s, p),
      write: (s, c) => repB.write(s, c),
      vector: (s) => repB.vector(s),
      subscribe: (l) => repB.subscribe(l),
    };
    const explicitReplicaSync: CatalogReplicaSync = {
      get actorId() {
        return repB.actorId;
      },
      get paused() {
        return repB.paused;
      },
      scopes: () => repB.scopes(),
      sync: (scope) => repB.sync(scope),
      onSync: (l) => repB.onSync(l),
    };

    const catB = createCatalog(
      { network: netB, replica: minimalReplica, dataDir: makeTempDir('exp-b-') },
      {
        deviceName: 'Node B',
        isFirstDevice: () => false,
        replicaSync: explicitReplicaSync,
        mirrorRetryBaseMs: 15,
        mirrorRetryMaxMs: 40,
        listLocalProjects: async () => [{ id: 'p-b', path: '/repo/b', label: 'Proj B' }],
      },
    );
    cleanups.push(() => catB.close());
    await catB.ready();
    await delay(60);
    expect(catB.isMirrorReady()).toBe(false);
    expect(repB.syncCalls).toBe(0);

    // Unpause -> first sync throws, automatic retry succeeds and publishes mirrorReady catalog!
    repB.paused = false;
    await waitUntil(() => catB.isMirrorReady(), 4000);
    expect(repB.syncCalls).toBeGreaterThanOrEqual(2);
    const bOffer = netA.list('catalog').find((o) => o.instanceId === 'inst-b');
    expect(bOffer?.metadata.mirrorReady).toBe(true);
  });
});
