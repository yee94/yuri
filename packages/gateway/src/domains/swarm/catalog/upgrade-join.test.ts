import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import type { Handler, Identity, Mutation, Network, Offer, Replica } from '../contracts.ts';
import type { PeerSyncResult, SyncSummary } from '../replica/types.ts';
import { createCatalog } from './index.ts';
import type { CatalogReplicaSync, MirrorJoinProgress, RawUpstreamSession } from './types.ts';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix = 'yuri-b02-join-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeIdentity(overrides: Partial<Identity> = {}): Identity {
  return {
    issuerId: 'tandem.example',
    accountId: 'acc-b02',
    networkId: 'net-b02',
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

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000, stepMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(stepMs);
  }
  expect(await predicate()).toBe(true);
}

class MeshNetwork implements Network {
  private nextToken = 1;
  private readonly published = new Map<number, { service: string; offer: Offer; handler: Handler }>();
  online = true;

  constructor(
    readonly self: Identity,
    private readonly peers: MeshNetwork[],
  ) {
    this.peers.push(this);
  }

  list(service: string): readonly Offer[] {
    const out: Offer[] = [];
    for (const peer of this.peers) {
      if (!peer.online) continue;
      for (const entry of peer.published.values()) {
        if (entry.service === service) out.push(entry.offer);
      }
    }
    return out;
  }

  async syncService(service: string): Promise<readonly Offer[]> {
    return this.list(service);
  }

  publish(service: string, metadata: Record<string, unknown>, handler: Handler): () => void {
    const token = this.nextToken++;
    const offer: Offer = {
      id: `offer:${this.self.instanceId}:${service}:${token}`,
      service,
      instanceId: this.self.instanceId,
      deviceId: this.self.deviceId,
      revision: `rev_${token}`,
      expiresAt: Date.now() + 60_000,
      metadata: { ...metadata },
    };
    this.published.set(token, { service, offer, handler });
    return () => {
      this.published.delete(token);
    };
  }

  async request(eligible: readonly Offer[], request: Request): Promise<Response> {
    const target = eligible[0];
    if (!target) return Response.json({ error: 'no_offers' }, { status: 503 });
    const peer = this.peers.find((p) => p.online && p.self.instanceId === target.instanceId);
    if (!peer) return Response.json({ error: 'peer_offline' }, { status: 503 });
    const entry = [...peer.published.values()].find((e) => e.service === target.service && e.offer.id === target.id);
    if (!entry) return Response.json({ error: 'stale_offer' }, { status: 503 });
    return entry.handler(request, { principal: this.self, signal: request.signal });
  }
}

class MeshReplica implements Replica, CatalogReplicaSync {
  private readonly store = new Map<string, Map<string, (string | null)[]>>();
  private readonly vectors = new Map<string, Record<string, number>>();
  private readonly listeners = new Set<(scope: string, keys: readonly string[]) => void>();
  private readonly syncListeners = new Set<(summary: SyncSummary) => void>();
  paused = false;
  online = true;
  syncCalls = 0;

  constructor(
    readonly actorId: string,
    readonly identity: Identity,
    private readonly mesh: MeshReplica[],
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
    for (const l of [...this.listeners]) l(scope, keys);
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

  private copyFrom(source: MeshReplica, scope: string): number {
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
        if (!existing || JSON.stringify(existing) !== JSON.stringify(values)) {
          dstBucket.set(key, [...values]);
          changedKeys.push(key);
          ops += 1;
        }
      }
    }
    for (const [actor, seq] of Object.entries(srcVec)) {
      if (seq > (dstVec[actor] ?? 0)) dstVec[actor] = seq;
    }
    this.vectors.set(scope, dstVec);
    if (changedKeys.length > 0) {
      for (const l of [...this.listeners]) l(scope, changedKeys);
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
    const results: PeerSyncResult[] = [];
    let peersAttempted = 0;
    let peersSucceeded = 0;
    let totalPulled = 0;
    let totalPushed = 0;
    for (const peer of this.mesh) {
      if (peer === this || !peer.online || peer.paused) continue;
      peersAttempted += 1;
      const scopes = [...new Set(targetScope ? [targetScope] : [...this.store.keys(), ...peer.store.keys()])].sort();
      let pulledOps = 0;
      let pushedOps = 0;
      for (const sc of scopes) {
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
        scopesSynced: scopes,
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

describe('B02 & Spec Section 3: async mirror join integrity, concurrent chat, offline restart, and non-local isolation', () => {
  it('B02: keeps local node usable while joining, preserves concurrent chat & deletions across offline restart, blocks mobile until mirrorReady, and converges both sides with zero model calls', async () => {
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const idPhone = makeIdentity({ deviceId: 'dev-phone', instanceId: 'inst-phone' });

    const netPeers: MeshNetwork[] = [];
    const repMesh: MeshReplica[] = [];
    const netA = new MeshNetwork(idA, netPeers);
    const netB1 = new MeshNetwork(idB, netPeers);
    const netPhone = new MeshNetwork(idPhone, netPeers);
    const repA = new MeshReplica('actor-a', idA, repMesh);
    const repB = new MeshReplica('actor-b', idB, repMesh);

    const dirB = makeTempDir('b02-node-b-');

    // Node A (first device) holds 2 sessions, 1 of which gets deleted (tombstone) before B joins
    const catA = createCatalog(
      { network: netA, replica: repA, dataDir: makeTempDir('b02-node-a-') },
      {
        deviceName: 'Mac A',
        isFirstDevice: () => true,
        listLocalProjects: async () => [{ id: 'pa', path: '/repo/shared-name', label: 'app' }],
        sessionSource: {
          listSessionsPage: async () => ({
            items: [
              { id: 'a-keep', directory: '/repo/shared-name', title: 'A Keep Chat', time: { created: 1000, updated: 2000 } },
              { id: 'a-del', directory: '/repo/shared-name', title: 'A Deleted Chat', time: { created: 900, updated: 1500 } },
            ],
            nextCursor: null,
          }),
        },
      },
    );
    cleanups.push(() => catA.close());
    await catA.ready();
    await waitUntil(() => catA.isMirrorReady());
    await catA.ingestSourceEvent({ type: 'session.deleted', timestamp: 2500, sessionId: 'a-del' });

    // Start B OFFLINE from A while scanning multi-page local history (with child session on page 1, parent on page 2)
    netA.online = false;
    repA.online = false;

    const bSessions = new Map<string, RawUpstreamSession>([
      ['b-child', { id: 'b-child', directory: '/repo/shared-name', parentID: 'b-parent', title: 'B Child', time: { created: 100, updated: 500 } }],
      ['b-active', { id: 'b-active', directory: '/repo/shared-name', title: 'Old Title Before Chat', time: { created: 100, updated: 400 } }],
      ['b-parent', { id: 'b-parent', directory: '/repo/shared-name', title: 'B Parent', time: { created: 50, updated: 300 } }],
      ['b-arch', { id: 'b-arch', directory: '/repo/shared-name', title: 'B Archived', time: { created: 40, updated: 200, archived: 250 } }],
    ]);

    let releasePage2!: () => void;
    const page2Gate = new Promise<void>((r) => {
      releasePage2 = r;
    });
    let page1Seen = false;
    const observedPhases: string[] = [];

    const makeBSessionSource = (gatePage2: boolean) => ({
      listSessionsPage: async ({ cursor }: { readonly cursor?: string | null }) => {
        if (!cursor) {
          page1Seen = true;
          return {
            items: [bSessions.get('b-child')!, bSessions.get('b-active')!].filter(Boolean),
            nextCursor: 'page-2',
          };
        }
        if (gatePage2) await page2Gate;
        const page2Items = [...bSessions.values()].filter((s) => s.id !== 'b-child' && s.id !== 'b-active');
        return {
          items: page2Items,
          nextCursor: null,
        };
      },
      getSession: async (nativeId: string) => bSessions.get(nativeId) ?? null,
    });

    const catB1 = createCatalog(
      { network: netB1, replica: repB, dataDir: dirB },
      {
        deviceName: 'Mac B',
        isFirstDevice: () => false,
        mirrorRetryBaseMs: 20,
        mirrorRetryMaxMs: 60,
        listLocalProjects: async () => [{ id: 'pb', path: '/repo/shared-name', label: 'app' }],
        sessionSource: makeBSessionSource(true),
        onJoinProgress: (p: MirrorJoinProgress) => {
          observedPhases.push(p.phase);
        },
      },
    );
    await catB1.ready();
    await waitUntil(() => page1Seen);

    // While B's initial scan is paused between page 1 and page 2:
    // 1) User chats on B: updates title of b-active AND creates a brand-new session b-live-new!
    const liveUpdatedActive: RawUpstreamSession = {
      id: 'b-active',
      directory: '/repo/shared-name',
      title: 'Fresh Chat Title While Joining',
      contentRevision: 3,
      time: { created: 100, updated: 9000 },
    };
    const liveCreated: RawUpstreamSession = {
      id: 'b-live-new',
      directory: '/repo/shared-name',
      title: 'Created Mid Join',
      contentRevision: 1,
      time: { created: 9100, updated: 9100 },
    };
    bSessions.set('b-active', liveUpdatedActive);
    bSessions.set('b-live-new', liveCreated);
    await catB1.ingestSourceEvent({
      type: 'session.updated',
      timestamp: 9000,
      sessionId: 'b-active',
      properties: { info: liveUpdatedActive },
    });
    await catB1.ingestSourceEvent({
      type: 'session.created',
      timestamp: 9100,
      sessionId: 'b-live-new',
      properties: { info: liveCreated },
    });

    // 2) Local UI on B works immediately while mirrorReady is still false; phone CANNOT select B
    expect(catB1.isMirrorReady()).toBe(false);
    expect(netPhone.list('catalog').some((o) => o.instanceId === 'inst-b')).toBe(false);
    const localPage = await catB1.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
      { principal: idB, signal: new AbortController().signal },
    );
    expect(localPage.status).toBe(200);
    const phoneAttempt = await catB1.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
      { principal: idPhone, signal: new AbortController().signal },
    );
    expect(phoneAttempt.status).toBe(503);

    // 3) Simulate offline restart right in the middle of join (before page 2 finishes)!
    releasePage2();
    await catB1.close();
    netB1.online = false;

    // Restart B on same dataDir while still offline from A
    const netB2 = new MeshNetwork(idB, netPeers);
    const catB2 = createCatalog(
      { network: netB2, replica: repB, dataDir: dirB },
      {
        deviceName: 'Mac B',
        isFirstDevice: () => false,
        mirrorRetryBaseMs: 20,
        mirrorRetryMaxMs: 60,
        listLocalProjects: async () => [{ id: 'pb', path: '/repo/shared-name', label: 'app' }],
        sessionSource: makeBSessionSource(false),
        onJoinProgress: (p: MirrorJoinProgress) => {
          observedPhases.push(p.phase);
        },
      },
    );
    cleanups.push(() => catB2.close());
    await catB2.ready();

    // Still offline -> B completes local scan, enters waiting_peers, MUST NOT falsely become ready
    await waitUntil(() => catB2.getJoinProgress().phase === 'waiting_peers');
    expect(catB2.isMirrorReady()).toBe(false);
    expect(netPhone.list('catalog').some((o) => o.instanceId === 'inst-b')).toBe(false);

    // Bring A back online -> B completes bidirectional merge, verifies integrity, publishes mirrorReady!
    netA.online = true;
    repA.online = true;
    await waitUntil(() => catB2.isMirrorReady(), 5000);
    expect(catB2.getJoinProgress().phase).toBe('ready');
    expect(observedPhases).toContain('preparing_local');
    expect(observedPhases).toContain('verifying_integrity');
    expect(observedPhases).toContain('ready');

    // Phone can now query B and sees BOTH A and B cleanly (including tombstone for a-del, child link, archived, and fresh mid-join chat!)
    const bOffer = netPhone.list('catalog').find((o) => o.instanceId === 'inst-b');
    expect(bOffer?.metadata.mirrorReady).toBe(true);
    const phoneSessionsRes = await netPhone.request(
      [bOffer!],
      jsonPost('/page', { collection: 'sessions', filter: { includeChildren: true, includeArchived: true }, limit: 50 }),
    );
    expect(phoneSessionsRes.status).toBe(200);
    const phoneSessions = (await phoneSessionsRes.json()) as {
      complete: boolean;
      data: { items: Array<{ sid: string; title: string; parentSid?: string; archivedAt: number }> };
    };
    expect(phoneSessions.complete).toBe(true);
    const titles = phoneSessions.data.items.map((i) => i.title).sort();
    expect(titles).toEqual([
      'A Keep Chat',
      'B Archived',
      'B Child',
      'B Parent',
      'Created Mid Join',
      'Fresh Chat Title While Joining',
    ]);
    // Tombstone from A was respected (a-del NOT present)
    expect(titles).not.toContain('A Deleted Chat');
    // Child session resolved parentSid across restart!
    const bChild = phoneSessions.data.items.find((i) => i.title === 'B Child')!;
    const bParent = phoneSessions.data.items.find((i) => i.title === 'B Parent')!;
    expect(bChild.parentSid).toBe(bParent.sid);

    // A also has the exact same converged session list
    const aSessionsRes = await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions', filter: { includeChildren: true, includeArchived: true }, limit: 50 }),
      { principal: idA, signal: new AbortController().signal },
    );
    const aSessions = (await aSessionsRes.json()) as { data: { items: Array<{ title: string }> } };
    expect(aSessions.data.items.map((i) => i.title).sort()).toEqual(titles);
  });

  it('filters out non-local / legacy remote-cache projects, keeps pure mobile/control clients off uplink merge, and withdraws catalog immediately on close', async () => {
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const idMobile = makeIdentity({ deviceId: 'dev-mobile', instanceId: 'inst-mobile' });
    const netPeers: MeshNetwork[] = [];
    const repMesh: MeshReplica[] = [];

    const netA = new MeshNetwork(idA, netPeers);
    const netM = new MeshNetwork(idMobile, netPeers);
    const repA = new MeshReplica('actor-a', idA, repMesh);
    const repM = new MeshReplica('actor-m', idMobile, repMesh);

    const catA = createCatalog(
      { network: netA, replica: repA, dataDir: makeTempDir('filter-a-') },
      {
        deviceName: 'Mac A',
        isFirstDevice: () => true,
        listLocalProjects: async () => [
          { id: 'local-1', path: '/repo/real-local', label: 'Real Local' },
          // Sneaked legacy remote cache project with hostId OR remote locator MUST be rejected!
          { id: 'remote-1', path: '/srv/remote', label: 'Legacy Remote', hostId: 'old-host' } as unknown as {
            id: string;
            path: string;
            label: string;
          },
          { id: 'remote-2', path: 'yuri-remote-location:host1:/repo', label: 'Remote Locator' },
        ],
        sessionSource: {
          listSessionsPage: async ({ directory }) => ({
            items: [
              { id: 'ses-local', directory: directory ?? '/repo/real-local', title: 'Local Session', time: { created: 100, updated: 200 } },
              { id: 'ses-remote-loc', directory: 'yuri-remote-location:host1:/repo', title: 'Remote Leak', time: { created: 100, updated: 200 } },
            ],
            nextCursor: null,
          }),
        },
      },
    );
    await catA.ready();
    await waitUntil(() => catA.isMirrorReady());

    // Only the genuine local project and session were published
    const projectsRes = (await (await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'projects' }),
      { principal: idA, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ name: string }> } };
    expect(projectsRes.data.items.map((p) => p.name)).toEqual(['Real Local']);

    const sessionsRes = (await (await catA.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
      { principal: idA, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ title: string }> } };
    expect(sessionsRes.data.items.map((s) => s.title)).toEqual(['Local Session']);

    // Pure control / mobile client (publishServices: false, no local sources, not first device) MUST NOT run uplink replicaSync.sync()
    const catMobile = createCatalog(
      { network: netM, replica: repM, dataDir: makeTempDir('mobile-m-') },
      {
        deviceName: 'iPhone M',
        publishServices: false,
        isFirstDevice: () => false,
        mirrorRetryBaseMs: 15,
        mirrorRetryMaxMs: 40,
      },
    );
    cleanups.push(() => catMobile.close());
    await catMobile.ready();
    await delay(80);
    expect(repM.syncCalls).toBe(0);
    expect(catMobile.isMirrorReady()).toBe(false);
    expect(netA.list('catalog').some((o) => o.instanceId === 'inst-mobile')).toBe(false);

    // Closing / revoking A withdraws catalog service and flips isMirrorReady() to false immediately
    await catA.close();
    expect(catA.isMirrorReady()).toBe(false);
    expect(netM.list('catalog').some((o) => o.instanceId === 'inst-a')).toBe(false);
  });
});
