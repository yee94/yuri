import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import type { Handler, Identity, Mutation, Network, Offer, Replica } from '../contracts.ts';
import type { PeerSyncResult, SyncSummary } from '../replica/types.ts';
import { compareVectors, createCatalog } from './index.ts';
import type { CatalogReplicaSync } from './types.ts';

const cleanups: Array<() => void | Promise<void>> = [];

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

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
  estimate?: Network['estimate'];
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
  hintReads = 0;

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
    if (scope.endsWith(':body')) this.hintReads++;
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
    if (compareVectors(dstVec, srcVec) === 'dominates') return 0;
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

function bodyMesh() {
  const peers: SnapshotBusNetwork[] = [], mesh: SyncableReplica[] = [];
  const drain = () => new Promise<void>(resolve => setImmediate(resolve));
  async function start(name: string, load?: NonNullable<import('./types.ts').LocalSessionSource['loadTranscriptPage']>, generate?: import('./types.ts').LocalSessionSource['generate'], now?: () => number) {
    const id = makeIdentity({ deviceId: name, instanceId: `gw-${name}` });
    const network = new SnapshotBusNetwork(id, peers), replica = new SyncableReplica(name, id, mesh);
    const dataDir = makeTempDir();
    const open = () => createCatalog({ network, replica, dataDir }, {
      isFirstDevice: () => true, sessionSource: { loadTranscriptPage: load, generate }, now,
    });
    let node = open();
    async function restart() { await node.close(); node = open(); await node.ready(); await drain(); }
    cleanups.push(() => node.close());
    await node.ready();
    const local = async (route: string, payload: object) => (await node.handle(jsonPost(`/api/yuri/swarm/catalog/${route}`, payload),
      { principal: id, signal: new AbortController().signal })).json();
    const publish = async (nativeSessionId: string, seal = nativeSessionId) => {
      const result = await local('mutate', { action: 'registerSession', workspaceRef: `/${name}`, nativeSessionId, lastSettledTurn: seal });
      return result.data.session.sid as string;
    };
    const requests: string[] = [];
    const send = network.request.bind(network);
    network.request = async (offers, request) => {
      const { seal, before } = await request.clone().json();
      requests.push(`${offers[0]!.deviceId}/${seal}/${before ?? 'head'}`);
      return send(offers, request);
    };
    async function sync() { await replica.sync(); await drain(); }
    const visit = (sid: string, before?: string) => local('session/open', { sid, before, allowReplica: true });
    return { network, replica, node, publish, requests, local, sync, restart, visit };
  }
  return { start, drain };
}

const answer = (id: string) => ({ id, role: 'assistant', text: id, finish: 'stop' });

describe('Catalog mirror initial join & admission coordinator', () => {
  it('keeps an active watch hot until five minutes after the last subscriber disconnects', async () => {
    const { start } = bodyMesh();
    const messages = [answer('one')];
    const writer = await start('a', async () => ({ messages, next: null }));
    const sid = await writer.publish('s', 'one');
    let clock = Date.now() - 1_200_000;
    const reader = await start('b', undefined, undefined, () => clock);
    await reader.sync();
    await reader.local('session/open', { sid, prefetch: true });
    const request = reader.network.request.bind(reader.network);
    reader.network.request = (offers, req) => new URL(req.url).pathname === '/watch' ? Promise.resolve(new Response()) : request(offers, req);
    const controller = new AbortController();
    const res = await reader.node.handle(new Request(`http://localhost/api/yuri/swarm/catalog/session/watch?sid=${sid}&writerEpoch=1`),
      { principal: reader.network.self, signal: controller.signal });
    expect(res.status).toBe(200);
    const probe = async () => (await reader.local('session/open', { sid, localOnly: true, allowReplica: true, limit: 20 })).data.page.length;
    expect(await probe()).toBe(1);
    async function update(id: string, elapsed: number) {
      clock += elapsed;
      messages.push(answer(id));
      await writer.publish('s', id);
      await reader.sync();
      return probe();
    }
    expect(await update('two', 310_000)).toBe(2);
    controller.abort();
    expect(await update('three', 250_000)).toBe(3);
    expect(await update('four', 60_000)).toBe(3);
  });
  it('keeps hover speculative until a real open and promotes its authorized page without refetching it', async () => {
    const { start } = bodyMesh();
    const writer = await start('a', async () => ({ messages: [answer('one')], next: null }));
    const sid = await writer.publish('s', 'one');
    const reader = await start('b');
    await reader.sync();
    const initial = (await reader.local('session/open', { sid, prefetch: true })).data;
    const seed = async () => (await reader.local('session/open', { sid, allowReplica: true, localOnly: true })).data;
    expect(await seed()).toBeUndefined();
    const result = (await reader.local('session/open', { sid, knownPageDigest: initial.pageDigest,
      knownWriterEpoch: initial.writerEpoch, knownContentRevision: initial.contentRevision })).data;
    expect(result.unchanged).toBe(true);
    expect((await seed()).page[0].id).toBe('one');
    expect(reader.requests).toHaveLength(2);
    const other = await writer.publish('unopened', 'one');
    await reader.sync();
    await reader.local('session/open', { sid: other, prefetch: true });
    await writer.publish('unopened', 'two');
    await reader.sync();
    expect(reader.requests).toHaveLength(3);
  });
  it('bounds recent demand without evicting stored text or extending interest on a cache probe', async () => {
    const { start } = bodyMesh();
    let version = 1;
    const writer = await start('a', async () => ({ messages: [answer(`v${version}`)], next: null }));
    const ids = [];
    for (let i = 0; i < 25; i++) ids.push(await writer.publish(`s${i}`, 'v1'));
    const reader = await start('b');
    await reader.sync();
    for (const sid of ids) await reader.visit(sid);
    const probe = async (sid: string) => (await reader.local('session/open', { sid, localOnly: true, allowReplica: true })).data;
    expect((await probe(ids[0]!)).page[0].id).toBe('v1');
    version++;
    await writer.publish('s0', 'v2');
    await writer.publish('s24', 'v2');
    await reader.sync();
    expect(reader.requests).toHaveLength(26);
    expect((await probe(ids[0]!)).bodyCoverage).toMatchObject({ coveredThroughTurn: 'v1', targetTurn: 'v2', complete: false });
    expect((await probe(ids[24]!)).page[0].id).toBe('v2');
  });
  it('persists an authoritative empty last page without scheduling another read after restart', async () => {
    const { start } = bodyMesh();
    const writer = await start('a', async ({ before }) => before ? { messages: [], next: null } : { messages: [answer('end')], next: 'last' });
    const sid = await writer.publish('session', 'end');
    const reader = await start('b');
    await reader.sync();
    await reader.local('session/open', { sid, limit: 1 });
    expect(reader.requests).toHaveLength(1);
    await reader.local('session/open', { sid, limit: 1, before: 'last' });
    writer.network.online = false;
    await reader.restart();
    const seed = await reader.local('session/open', { sid, localOnly: true, allowReplica: true });
    expect(seed.data).toMatchObject({ next: null, page: [{ id: 'end' }], bodyCoverage: { complete: true } });
    expect(reader.requests).toHaveLength(2);
  });
  it('lets cold sessions go stale without discarding their pages, then fetches just the missing turn on demand', async () => {
    const { start } = bodyMesh();
    const messages = [answer('one')];
    const writer = await start('a', async () => ({ messages, next: null }));
    const sid = await writer.publish('s', 'one');
    let clock = Date.now();
    const reader = await start('b', undefined, undefined, () => clock);
    await reader.sync();
    await reader.visit(sid);
    clock += 301_000;
    messages.push(answer('two'));
    await writer.publish('s', 'two');
    await reader.sync();
    const old = await reader.local('session/open', { sid, localOnly: true, allowReplica: true });
    expect(old.data.page).toEqual([{ id: 'one', role: 'assistant', text: 'one' }]);
    expect(old.data.bodyCoverage.complete).toBe(false);
    expect(reader.requests).toHaveLength(1);
    clock = Date.now();
    expect((await reader.visit(sid)).data.page).toEqual([{ id: 'two', role: 'assistant', text: 'two' }]);
    expect(reader.requests).toHaveLength(2);
  });
  it('does not retain a writer page without session.replicate permission', async () => {
    const { start } = bodyMesh();
    const writer = await start('a', async () => ({ messages: [answer('one')], next: null }));
    const sid = await writer.publish('s', 'one');
    const reader = await start('b');
    await writer.local('policy', { action: 'setGrant', deviceId: 'b', operations: ['catalog.read', 'session.read'] });
    await reader.sync();
    expect((await reader.local('session/open', { sid, limit: 20 })).data.page[0].id).toBe('one');
    expect((await reader.local('session/open', { sid, allowReplica: true, localOnly: true })).data).toBeUndefined();
  });
  it('joins and restarts with zero unsolicited body reads, retains only requested pages and follows recent tails', async () => {
    const { start } = bodyMesh();
    let tip = 'last';
    const writer = await start('a', async ({ before }) => ({ messages: [answer(before || tip)], next: before ? null : 'older' }));
    const sid = await writer.publish('s', tip);
    for (let i = 0; i < 100; i++) await writer.publish(`cold${i}`);
    const reader = await start('b');
    await reader.sync();
    expect(reader.requests).toEqual([]);
    const seed = async () => (await reader.local('session/open', { sid, localOnly: true, allowReplica: true })).data;
    expect(await seed()).toBeUndefined();
    expect((await reader.local('session/open', { sid, limit: 20 })).data.page[0].id).toBe(tip);
    expect((await seed()).page[0].id).toBe(tip);
    expect(reader.requests).toHaveLength(1);
    tip = 'new';
    await writer.publish('s', tip);
    await writer.publish('cold1', tip);
    await reader.sync();
    expect((await seed()).page.at(-1).id).toBe(tip);
    expect(reader.requests).toHaveLength(2);
    await reader.restart();
    expect(reader.requests).toHaveLength(2);
    expect((await seed()).next).toBe('older');
    await reader.local('session/open', { sid, before: 'older', limit: 20 });
    writer.network.online = false;
    await reader.restart();
    expect((await seed()).page.map((m: { id: string }) => m.id)).toEqual(['older', 'new']);
    expect(reader.requests).toHaveLength(3);
  });
  it('routes a side question only to the current session writer without admitting a main turn', async () => {
    const { start } = bodyMesh();
    const calls: string[] = [];
    const writer = await start('a', undefined, async (id, _runtime, prompt) => { calls.push(id, prompt); return 'answer'; });
    const sid = await writer.publish('ses_native', 'last');
    const reader = await start('b');
    await reader.sync();
    const self = reader.network.self;
    const accountScope = [self.issuerId, self.accountId, self.networkId].map(encodeURIComponent).join(':');
    const input = { sid, accountScope, writerEpoch: 1, deviceId: 'a', gatewayId: 'gw-a', prompt: 'question' };
    for (const change of [{ accountScope: 'other' }, { writerEpoch: 2 }, { gatewayId: 'wrong' }, { deviceId: 'b' }]) {
      expect((await reader.local('session/generate', { ...input, ...change })).data).toBeUndefined();
    }
    expect((await reader.local('session/generate', input)).data).toEqual({ text: 'answer' });
    writer.network.online = false;
    expect((await reader.local('session/generate', input)).data).toBeUndefined();
    expect(calls).toEqual(['ses_native', 'question']);
  });
  it('serves a local seed without a writer read or a network fill, including misses', async () => {
    const { start } = bodyMesh();
    let loads = 0;
    const writer = await start('a', async () => {
      loads++;
      return { messages: [answer('last')], next: 'missing' };
    });
    const sid = await writer.publish('session', 'last');
    const input = { sid, allowReplica: true, localOnly: true };
    expect((await writer.local('session/open', input)).data).toBeUndefined();
    expect(loads).toBe(0);
    const reader = await start('b');
    await reader.sync();
    await reader.visit(sid);
    const baseline = reader.requests.length;
    expect((await reader.local('session/open', input)).data).toMatchObject({ readOnly: true, eventCut: null, page: [{ id: 'last' }] });
    expect((await reader.local('session/open', { ...input, before: 'unavailable' })).data).toBeUndefined();
    expect((await reader.local('session/open', { sid, localOnly: true })).error.code).toBe('validation_error');
    expect((await reader.local('session/open', { ...input, commandsOnly: true })).error.code).toBe('validation_error');
    expect(reader.requests).toHaveLength(baseline);
  });
  it('revalidates the exact writer page across nodes even when only streaming content changed', async () => {
    const { start } = bodyMesh();
    let text = 'initial';
    const writer = await start('a', async () => ({ messages: [{ ...answer('last'), text }], next: null }));
    const sid = await writer.publish('session', 'last');
    const reader = await start('b');
    await reader.sync();
    const open = async (attrs = {}) => (await reader.local('session/open', { sid, ...attrs })).data;
    const first = await open();
    expect(first.pageDigest).toMatch(/^[a-f0-9]{64}$/);
    const known = { knownPageDigest: first.pageDigest, knownWriterEpoch: first.writerEpoch, knownContentRevision: first.contentRevision };
    expect(await open(known)).toMatchObject({ unchanged: true, page: [], liveState: { status: 'unknown' } });
    expect((await open({ ...known, knownWriterEpoch: first.writerEpoch + 1 })).unchanged).toBe(false);
    expect((await open({ ...known, knownPageDigest: undefined })).unchanged).toBe(false);
    expect((await open({ ...known, knownContentRevision: first.contentRevision + 1 })).unchanged).toBe(false);
    expect((await open({ ...known, before: 'older' })).unchanged).toBe(false);
    expect((await open({ knownContentRevision: first.contentRevision })).unchanged).toBe(true);
    text = 'finished';
    expect(await open(known)).toMatchObject({ unchanged: false, page: [{ text }] });
  });
  it('YR07 drains queued work once per session instead of repeatedly waking an entire busy writer queue', async () => {
    const { start, drain } = bodyMesh();
    const release = gate();
    const writer = await start('a', async ({ nativeSessionId }) => {
      await release.promise;
      await drain();
      return { messages: [answer(nativeSessionId)], next: null };
    });
    const count = 24;
    const ids = [];
    for (let i = 0; i < count; i++) ids.push(await writer.publish(`s${i}`));
    writer.network.online = false;
    const reader = await start('b');
    await reader.sync();
    for (const id of ids) await reader.visit(id);
    writer.network.online = true;
    await reader.sync();
    expect(reader.requests).toHaveLength(1);
    release.resolve();
    for (let step = 0; step <= count; step++) await drain();
    expect(reader.requests).toHaveLength(count);
    expect(reader.replica.hintReads).toBeLessThanOrEqual(count * 2);
  });
  it('YR07 a new unrelated device does no per-session work; returning writer wakes only its own gaps', async () => {
    const { start } = bodyMesh();
    const load = async ({ nativeSessionId }: { nativeSessionId: string }) => ({ messages: [answer(nativeSessionId)], next: null });
    const first = await start('a', load);
    const second = await start('c', load);
    for (let i = 0; i < 50; i++) await first.publish(`m${i}`);
    const other = await second.publish('other');
    first.network.online = second.network.online = false;
    const reader = await start('b');
    await reader.sync();
    expect(reader.requests).toHaveLength(0);
    await reader.visit(other);
    const baseline = reader.replica.hintReads;
    await start('unrelated');
    await reader.sync();
    expect(reader.replica.hintReads).toBe(baseline);
    expect(reader.requests).toHaveLength(0);
    second.network.online = true;
    await reader.sync();
    expect(reader.requests).toEqual(['c/other/head']);
    expect(reader.replica.hintReads - baseline).toBeLessThan(4);
  });
  it('YR07 resumes a partial base at the original gap when the previous seal falls exactly between pages', async () => {
    const { start } = bodyMesh();
    let newest = 4, lost = true;
    const writer = await start('a', async ({ before }) => {
      if (before === '2' && lost) throw new Error('disconnected');
      const end = before ? Number(before) : newest;
      return { messages: [answer(`m${end - 1}`), answer(`m${end}`)], next: end > 2 ? String(end - 2) : null };
    });
    const sid = await writer.publish('s', 'm4');
    const reader = await start('b');
    const transferred: string[] = [];
    const send = reader.network.request.bind(reader.network);
    reader.network.request = async (offers, request) => {
      const result = await send(offers, request);
      transferred.push(...(await result.clone().json()).data.page.map((m: { id: string }) => m.id));
      return result;
    };
    await reader.sync();
    await reader.visit(sid);
    expect(transferred).toEqual(['m3', 'm4']);
    newest = 6;
    await writer.publish('s', 'm6');
    await reader.sync();
    expect(transferred).toEqual(['m3', 'm4', 'm5', 'm6']);
    const first = (await reader.local('session/open', { sid, allowReplica: true, localOnly: true })).data;
    expect(first.next).toBe('4');
    expect(reader.requests).toHaveLength(2);
    await reader.visit(sid, first.next);
    const seed = (await reader.local('session/open', { sid, allowReplica: true, localOnly: true })).data;
    expect(seed.page.map((m: { id: string }) => m.id)).toEqual(['m3', 'm4', 'm5', 'm6']);
    expect(seed.next).toBe('2');
    expect(seed.bodyCoverage.complete).toBe(false);
    const read = async (before?: string) => (await reader.local('session/open', { sid, before, allowReplica: true })).data;
    expect((await read()).bodyCoverage).toMatchObject({ complete: false, missingBefore: '2' });
    lost = false;
    await reader.restart();
    expect(transferred).toEqual(['m3', 'm4', 'm5', 'm6']);
    await reader.visit(sid, '2');
    expect(transferred).toEqual(['m3', 'm4', 'm5', 'm6', 'm1', 'm2']);
    writer.network.online = false;
    const offline = (await reader.local('session/open', { sid, limit: 20 })).data;
    expect(offline.page.map((m: { id: string }) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
    expect(offline.next).toBeNull();
    const head = await read(), middle = await read(head.next), oldest = await read(middle.next);
    expect([head, middle, oldest].flatMap(p => p.page.map((m: { id: string }) => m.id))).toEqual(['m5', 'm6', 'm3', 'm4', 'm1', 'm2']);
    expect(head.bodyCoverage.complete).toBe(true);
  });
  it('YR07 transfers only the new turn across shifted page boundaries and serves the entire linked history after restart', async () => {
    const { start } = bodyMesh();
    let newest = 4;
    const writer = await start('a', async ({ before }) => {
      const end = before ? Number(before) : newest;
      return { messages: [end - 1, end].filter(n => n > 0).map(n => answer(`m${n}`)), next: end > 2 ? String(end - 2) : null };
    });
    const sid = await writer.publish('s', 'm4');
    const reader = await start('b');
    const sent: string[][] = [];
    const send = reader.network.request.bind(reader.network);
    reader.network.request = async (offers, request) => {
      const result = await send(offers, request);
      sent.push((await result.clone().json()).data.page.map((m: { id: string }) => m.id));
      return result;
    };
    await reader.sync();
    await reader.visit(sid);
    expect(sent).toEqual([['m3', 'm4']]);
    await reader.visit(sid, '2');
    expect(sent).toEqual([['m3', 'm4'], ['m1', 'm2']]);
    newest = 5;
    await writer.publish('s', 'm5');
    await reader.sync();
    expect(sent.slice(2)).toEqual([['m5']]);
    writer.network.online = false;
    await reader.restart();
    const readAll = async (node: typeof reader) => {
      const ids: string[] = [];
      let before;
      do {
        const { data } = await node.local('session/open', { sid, before, allowReplica: true });
        expect(data.bodyCoverage).toMatchObject({ complete: true, coveredThroughTurn: 'm5' });
        ids.unshift(...data.page.map((m: { id: string }) => m.id));
        before = data.next;
      } while (before && ids.length < 10);
      expect(ids).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    };
    await readAll(reader);
    expect(sent).toHaveLength(3);
    const joiner = await start('c');
    await joiner.sync();
    let cursor: string | undefined;
    do { cursor = (await joiner.visit(sid, cursor)).data.next; } while (cursor);
    reader.network.online = false;
    await readAll(joiner);
  });
  it('YR07 saturating one writer leaves a slot for unrelated sessions and limits background transfers to two', async () => {
    const { start, drain } = bodyMesh();
    const release = gate();
    const a = await start('a', async ({ nativeSessionId }) => {
      await release.promise;
      return { messages: [answer(nativeSessionId)], next: null };
    });
    const one = await a.publish('one');
    const two = await a.publish('two');
    const c = await start('c', async () => ({ messages: [answer('three')], next: null }));
    const sid = await c.publish('three');
    a.network.online = c.network.online = false;
    const reader = await start('b');
    let active = 0, peak = 0;
    const send = reader.network.request.bind(reader.network);
    reader.network.request = async (offers, req) => {
      peak = Math.max(peak, ++active);
      try { return await send(offers, req); } finally { active--; }
    };
    await reader.sync();
    for (const id of [one, two, sid]) await reader.visit(id);
    a.network.online = c.network.online = true;
    await reader.sync();
    const snapshot = async () => (await reader.local('page', { collection: 'sessions' })).data.items;
    try {
      expect(reader.requests).toEqual(['a/one/head', 'c/three/head']);
      expect(await snapshot()).toContainEqual(expect.objectContaining({ sid, hasReplica: true }));
      expect(active).toBe(1);
      expect(peak).toBe(2);
    } finally { release.resolve(); await drain(); }
    expect(active).toBe(0);
    expect(reader.requests).toEqual(['a/one/head', 'c/three/head', 'a/two/head']);
    expect((await snapshot()).filter((row: { hasReplica: boolean }) => row.hasReplica)).toHaveLength(3);
  });
  it('YR07 ranks evidence-backed sources by receive estimate and excludes a cheaper device without this seal', async () => {
    const { start } = bodyMesh();
    const writer = await start('a', async () => ({ messages: [answer('last')], next: null }));
    const sid = await writer.publish('s', 'last');
    const donor = await start('c');
    await donor.sync();
    await donor.visit(sid);
    await start('unrelated');
    const reader = await start('b');
    const estimated: string[][] = [];
    reader.network.estimate = (offers, intent) => {
      estimated.push([intent.direction, intent.goal, ...offers.map(o => o.deviceId).sort()]);
      return offers.map(o => ({ instanceId: o.instanceId, rttMs: o.deviceId === 'a' ? 100 : o.deviceId === 'c' ? 10 : 1 }));
    };
    await reader.sync();
    await reader.visit(sid);
    expect(reader.requests).toEqual(['c/last/head']);
    expect(estimated).toEqual([['receive', 'bulk', 'a', 'c']]);
  });
  it('YR07 ignores unrelated pulls, metadata changes and sources without the missing page; wakes for the exact replica', async () => {
    const { start } = bodyMesh();
    const writer = await start('a', async ({ before }) => ({ messages: [answer(before || 'seal')], next: before ? null : 'old' }));
    const sid = await writer.publish('session', 'seal');
    const reader = await start('b');
    const send = reader.network.request.bind(reader.network);
    reader.network.request = async (offers, req) => {
      const { before } = await req.clone().json();
      const result = await send(offers, req);
      if (offers[0]!.deviceId === 'a' && before) throw new Error('lost page');
      return result;
    };
    await reader.sync();
    await reader.visit(sid);
    await reader.visit(sid, 'old');
    expect(reader.requests).toEqual(['a/seal/head', 'a/seal/old']);
    const scans = reader.replica.scans;
    await writer.replica.write('usage', [{ key: 'unrelated', value: '1' }]);
    await reader.sync();
    expect(reader.requests).toHaveLength(2);
    const donor = await start('c');
    await writer.local('mutate', { action: 'renameSession', sid, title: 'new name' });
    await reader.sync();
    expect(reader.requests).toHaveLength(2);
    expect(reader.replica.scans).toBe(scans);
    await donor.sync();
    await donor.visit(sid);
    await donor.visit(sid, 'old');
    await reader.sync();
    expect(reader.requests).toEqual(['a/seal/head', 'a/seal/old', 'c/seal/old']);
    expect((await reader.local('session/open', { sid, allowReplica: true })).data.bodyCoverage.complete).toBe(true);
    await reader.sync();
    expect(reader.requests).toHaveLength(3);
  });
  it('YR07 skips legacy session offers and cannot request sealed pages with a read-only grant', async () => {
    const peers: SnapshotBusNetwork[] = [], mesh: SyncableReplica[] = [];
    const a = makeIdentity(), b = makeIdentity({ deviceId: 'b', instanceId: 'b' });
    const netA = new SnapshotBusNetwork(a, peers), netB = new SnapshotBusNetwork(b, peers);
    const writer = createCatalog({ network: netA, replica: new SyncableReplica('a', a, mesh), dataDir: makeTempDir() }, { isFirstDevice: () => true });
    cleanups.push(() => writer.close());
    const caller = { principal: a, signal: new AbortController().signal };
    const { data: { session: { sid } } } = await (await writer.handle(jsonPost('/api/yuri/swarm/catalog/mutate', {
      action: 'registerSession', workspaceRef: '/a', nativeSessionId: 's', lastSettledTurn: 'seal',
    }), caller)).json();
    await writer.handle(jsonPost('/api/yuri/swarm/catalog/policy', {
      action: 'setGrant', deviceId: b.deviceId, operations: ['session.read', 'catalog.read'],
    }), caller);
    const denied = await netB.request(netB.list('session'), jsonPost('/open', { sid, sealedOnly: true, writerEpoch: 1, seal: 'seal' }));
    expect(denied.status).toBe(403);
    const list = netB.list.bind(netB);
    netB.list = service => list(service).map(o => service === 'session' ? { ...o, metadata: { ...o.metadata, bodyReplica: undefined } } : o);
    let requests = 0;
    netB.request = async () => { requests++; throw new Error('old session service'); };
    const reader = createCatalog({ network: netB, replica: new SyncableReplica('b', b, mesh), dataDir: makeTempDir() });
    cleanups.push(() => reader.close());
    await waitUntil(() => reader.isMirrorReady());
    const result = await reader.handle(jsonPost('/api/yuri/swarm/catalog/session/open', { sid, allowReplica: true }), { ...caller, principal: b });
    expect(result.status).toBe(503);
    expect((await result.json()).error.details.bodyCoverage.waiting).toBe(true);
    expect(requests).toBe(0);
  });
  it('YR03 never treats a ready advertisement missing its declared partition vector as an empty baseline', async () => {
    const peers: SnapshotBusNetwork[] = [], mesh: SyncableReplica[] = [];
    const a = makeIdentity(), b = makeIdentity({ deviceId: 'b', instanceId: 'b' });
    const origin = new SnapshotBusNetwork(a, peers), network = new SnapshotBusNetwork(b, peers);
    new SyncableReplica('a', a, mesh);
    const started = gate(), release = gate();
    const node = createCatalog({ network, replica: new SyncableReplica('b', b, mesh), dataDir: makeTempDir() }, {
      listLocalProjects: async () => { started.resolve(); await release.promise; return []; },
    });
    cleanups.push(() => node.close());
    await started.promise;
    const metadata = { spaceId: node.spaceId, mirrorReady: true, scopes: [`catalog:${node.spaceId}:projects`], coverage: {} };
    const withdraw = origin.publish('catalog', metadata, async () => new Response());
    release.resolve();
    await waitUntil(() => node.isMirrorReady() || !!node.getJoinProgress().lastError);
    expect(node.isMirrorReady()).toBe(false);
    withdraw();
  });
  const seedCount = process.env.YURI_SWARM_NIGHTLY === '1' ? 1000 : 32;
  for (let seed = 0; seed < seedCount; seed++) {
    const collection = ['projects', 'sessions', 'tasks', 'archives'][seed & 3]!;
    const disconnectFirst = Boolean(seed & 4), sameTick = Boolean(seed & 8), ahead = Boolean(seed & 16);
    const position = seed === 0 ? 6 : 1 + (seed * 7919) % 65537;
    const lagging = seed === 0 ? 4 : Math.max(0, position - 1 - seed % 13);
    const caughtUp = ahead ? position + 1 : position;
    it(`YR08 seed ${seed} ${collection} ${disconnectFirst ? 'disconnect' : 'lag'} first, ${sameTick ? 'same' : 'next'} tick, ${position} → ${lagging} → ${caughtUp}`, async () => {
      const peers: SnapshotBusNetwork[] = [];
      const a = makeIdentity(), b = makeIdentity({ deviceId: 'b', instanceId: 'b' });
      const phone = new SnapshotBusNetwork(makeIdentity({ deviceId: 'phone', instanceId: 'phone' }), peers);
      let tick = 0, loads = 0;
      async function start(self: Identity, position: number) {
        const network = new SnapshotBusNetwork(self, peers);
        const node = createCatalog({ network, replica: new SyncableReplica(self.deviceId, self, []), dataDir: makeTempDir() }, {
          isFirstDevice: () => true, now: () => tick,
          sessionSource: { async loadTranscriptPage() { loads++; return { messages: [], next: null }; } },
        });
        cleanups.push(() => node.close());
        const scope = `catalog:${node.spaceId}:projects`;
        const advance = async (seq: number) => node.handle(jsonPost('/api/yuri/swarm/catalog/mutate', {
          action: 'setPartitionCoverage', scope, vector: { writer: seq },
        }), { principal: self, signal: new AbortController().signal });
        await advance(position);
        const read = async (minimumCoverage?: unknown) => {
          const offer = phone.list('catalog').find(o => o.deviceId === self.deviceId && o.metadata.mirrorReady === true)!;
          return (await phone.request([offer], jsonPost('/page', { collection, minimumCoverage }))).json();
        };
        return { network, advance, read, scope };
      }
      const original = await start(a, position), candidate = await start(b, lagging);
      const view = await original.read();
      expect(view.coverage[original.scope]).toEqual({ writer: position });
      tick = 1;
      if (disconnectFirst) original.network.online = false;
      const stale = await candidate.read(view.coverage);
      expect(stale.complete).toBe(false);
      expect(stale.data.preserved).toBe(true);
      expect(stale.missingScopes).toContain(original.scope);
      expect(stale.coverage[original.scope].writer).toBe(lagging);
      if (!sameTick) tick++;
      original.network.online = false;
      await candidate.advance(caughtUp);
      const next = await candidate.read(view.coverage);
      expect(next.complete).toBe(true);
      expect(next.servingInstance.deviceId).toBe('b');
      expect(next.coverage[original.scope].writer).toBe(caughtUp);
      expect(loads).toBe(0);
    });
  }
  it('YR07 discovers a historical seal after admission from completed messages when the engine omits lastSettledTurn', async () => {
    const self = makeIdentity(), network = new SnapshotBusNetwork(self, []);
    const loaded = gate();
    let reads = 0;
    const node = createCatalog({ network, replica: new SyncableReplica('a', self, []), dataDir: makeTempDir() }, {
      isFirstDevice: () => true, autoSyncOnStart: false,
      sessionSource: {
        async listSessionsPage() { return { items: [{ id: 's', directory: '/a', title: 'history' }], nextCursor: null }; },
        async loadTranscriptPage() {
          reads++;
          await loaded.promise;
          return { messages: [{ info: { id: 'answer', role: 'assistant', finish: 'stop' }, parts: [{ type: 'text', text: 'sealed' }] }], next: null };
        },
      },
    });
    cleanups.push(() => node.close());
    await node.syncFromLocal();
    expect(node.isMirrorReady()).toBe(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(reads).toBe(1);
    loaded.resolve();
    const page = async () => (await (await node.handle(jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
      { principal: self, signal: new AbortController().signal })).json()).data;
    await waitUntil(async () => (await page()).items[0]?.lastSettledTurn === 'answer');
    expect(JSON.stringify(await page())).not.toContain('sealed');
    expect(reads).toBe(1);
  });
  it('YR03 refuses a complete page with an unresolved parent and retries the same link on the next full scan', async () => {
    const self = makeIdentity(), network = new SnapshotBusNetwork(self, []);
    let parentReady = false;
    const node = createCatalog({ network, replica: new SyncableReplica('a', self, []), dataDir: makeTempDir() }, {
      isFirstDevice: () => true, autoSyncOnStart: false,
      sessionSource: { async listSessionsPage() {
        return { items: [{ id: 'child', directory: '/a', parentID: 'parent' }, ...(parentReady ? [{ id: 'parent', directory: '/a' }] : [])], nextCursor: null };
      } },
    });
    cleanups.push(() => node.close());
    expect((await node.syncFromLocal()).complete).toBe(false);
    expect(network.list('catalog')).toHaveLength(0);
    parentReady = true;
    expect((await node.syncFromLocal()).complete).toBe(true);
    expect(node.isMirrorReady()).toBe(true);
  });
  it('YR07 copies requested sealed text, restarts offline and fills only the missing page from another replica', async () => {
    const peers: SnapshotBusNetwork[] = [], mesh: SyncableReplica[] = [];
    const a = makeIdentity(), b = makeIdentity({ deviceId: 'b', instanceId: 'b' }), c = makeIdentity({ deviceId: 'c', instanceId: 'c' });
    const netA = new SnapshotBusNetwork(a, peers), netB = new SnapshotBusNetwork(b, peers), netC = new SnapshotBusNetwork(c, peers);
    const repA = new SyncableReplica('a', a, mesh), repB = new SyncableReplica('b', b, mesh), repC = new SyncableReplica('c', c, mesh);
    const writer = createCatalog({ network: netA, replica: repA, dataDir: makeTempDir() }, {
      isFirstDevice: () => true,
      sessionSource: { async loadTranscriptPage({ before }) {
        const id = before ? 'first' : 'last';
        return { messages: [{ info: { id, role: 'assistant', finish: 'stop' }, parts: [
          { type: 'text', text: id }, { type: 'tool', output: 'private-tool' }, { type: 'file', url: 'private-file' },
        ] }], next: before ? null : 'older' };
      } },
    });
    cleanups.push(() => writer.close());
    const caller = { principal: b, signal: new AbortController().signal };
    const { data: { session: { sid } } } = await (await writer.handle(jsonPost('/api/yuri/swarm/catalog/mutate', {
      action: 'registerSession', workspaceRef: '/a', nativeSessionId: 's', contentRevision: 6, lastSettledTurn: 'last',
    }), { ...caller, principal: a })).json();
    const dir = makeTempDir();
    const start = () => {
      const node = createCatalog({ network: netB, replica: repB, dataDir: dir });
      cleanups.push(() => node.close());
      return node;
    };
    const requests: string[] = [];
    const send = netB.request.bind(netB);
    let offline = false;
    netB.request = async (offers, request) => {
      const { before } = await request.clone().json();
      requests.push(`${offers[0]!.deviceId}/${before ?? 'head'}`);
      if (offline || before && offers[0]!.deviceId === a.deviceId) throw new Error('lost');
      return send(offers, request);
    };
    let node = start();
    await node.ready();
    await waitUntil(() => node.isMirrorReady());
    const open = async (before?: string) => node.handle(jsonPost('/api/yuri/swarm/catalog/session/open', { sid, before, allowReplica: true }), caller);
    expect(requests).toEqual([]);
    await open();
    await open('older');
    expect(requests).toEqual(['dev-a/head', 'dev-a/older']);
    offline = true;
    await node.close();
    const donor = createCatalog({ network: netC, replica: repC, dataDir: makeTempDir() });
    cleanups.push(() => donor.close());
    await donor.ready();
    await waitUntil(() => donor.isMirrorReady());
    for (const before of [undefined, 'older']) {
      await donor.handle(jsonPost('/api/yuri/swarm/catalog/session/open', { sid, before, allowReplica: true }), { ...caller, principal: c });
    }
    await writer.close();
    netA.online = netC.online = false;
    node = start();
    await node.ready();
    const head = await (await open()).json();
    expect(head.data).toMatchObject({ page: [{ id: 'last', text: 'last' }], next: 'older', readOnly: true,
      executionAvailable: false, bodyCoverage: { complete: false, missingBefore: 'older' } });
    expect(JSON.stringify(head)).not.toContain('private-');
    expect((await open('older')).status).toBe(503);
    expect(node.isMirrorReady()).toBe(true);
    offline = false;
    netC.online = true;
    const older = await (await open('older')).json();
    expect(older.data).toMatchObject({ page: [{ id: 'first' }], next: null, bodyCoverage: { complete: true } });
    expect(requests).toEqual(['dev-a/head', 'dev-a/older', 'c/older']);
    netC.online = false;
    expect((await (await open('older')).json()).data.page[0].id).toBe('first');
  });
  it('YR03 waits for the last page and peer receipt of the scan tail including unseen deletes and renames', async () => {
    const peers: SnapshotBusNetwork[] = [], mesh: SyncableReplica[] = [];
    const a = makeIdentity(), b = makeIdentity({ deviceId: 'b', instanceId: 'b' });
    const netA = new SnapshotBusNetwork(a, peers), netB = new SnapshotBusNetwork(b, peers);
    const repA = new SyncableReplica('a', a, mesh), repB = new SyncableReplica('b', b, mesh);
    const first = createCatalog({ network: netA, replica: repA, dataDir: makeTempDir() }, { isFirstDevice: () => true });
    cleanups.push(() => first.close());
    await first.ready();
    const last = gate(), scanned = gate();
    const sent = gate(), ack = gate();
    const raw = (id: string) => ({ id, title: id, directory: '/b', time: { created: 1, updated: 2 } });
    const second = createCatalog({ network: netB, replica: repB, dataDir: makeTempDir() }, {
      mirrorRetryBaseMs: 10,
      sessionSource: { async listSessionsPage({ cursor }) {
        if (!cursor) return { items: [{ ...raw('child'), parentID: 'parent' }], nextCursor: 'last' };
        scanned.resolve();
        await last.promise;
        return { items: [raw('parent'), raw('deleted')], nextCursor: null };
      } },
      replicaSync: { actorId: 'b', scopes: () => repB.scopes(), async sync() {
        const result = await repB.sync();
        sent.resolve();
        await ack.promise;
        return result;
      } },
    });
    cleanups.push(() => second.close());
    await scanned.promise;
    await second.ingestSourceEvent({ type: 'session.deleted', sessionId: 'deleted', timestamp: 3 });
    await second.ingestSourceEvent({ type: 'session.renamed', sessionId: 'parent', properties: { title: 'renamed' }, timestamp: 3 });
    await second.ingestSourceEvent({ type: 'session.created', properties: { info: raw('added') }, timestamp: 4 });
    expect(netA.list('catalog').map(o => o.deviceId)).toEqual([a.deviceId]);
    last.resolve();
    await sent.promise;
    expect(second.isMirrorReady()).toBe(false);
    const rows = async (node: typeof first) => {
      const result = await node.handle(jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions', filter: { includeChildren: true } }),
        { principal: node === first ? a : b, signal: new AbortController().signal });
      return (await result.json()).data.items as { title: string; sid: string; parentSid?: string }[];
    };
    const before = await rows(second);
    expect(before.map(row => row.title).sort()).toEqual(['added', 'child', 'renamed']);
    expect(before.find(row => row.title === 'child')?.parentSid).toBe(before.find(row => row.title === 'renamed')!.sid);
    await second.ingestSourceEvent({ type: 'session.renamed', sessionId: 'parent', properties: { title: 'tail' }, timestamp: 5 });
    ack.resolve();
    await waitUntil(() => second.isMirrorReady());
    expect((await rows(first)).map(row => row.title).sort()).toEqual(['added', 'child', 'tail']);
    expect((await rows(first)).map(row => row.sid).sort()).toEqual(before.map(row => row.sid).sort());
  });
  for (const scenario of ['discovery_failed', 'no_peers', 'no_ready_mirror', 'first_device'] as const) {
    it(`YR04 ${scenario} requires affirmative bootstrap evidence and preserves local history`, async () => {
      const id = makeIdentity();
      const net = new SnapshotBusNetwork(id, []);
      const mesh: SyncableReplica[] = [];
      const replica = new SyncableReplica('a', id, mesh);
      if (scenario === 'discovery_failed') net.syncService = async () => { throw new Error('timeout'); };
      if (scenario === 'no_ready_mirror') new SyncableReplica('b', makeIdentity({ deviceId: 'b', instanceId: 'b' }), mesh);
      const settled = gate();
      const catalog = createCatalog({ network: net, replica, dataDir: makeTempDir() }, {
        ...(scenario === 'no_peers' ? {} : { isFirstDevice: () => scenario === 'first_device' }),
        listLocalProjects: async () => [{ id: 'local', path: '/local', label: 'Local' }],
        onJoinProgress(progress) {
          if (progress.mirrorReady || progress.phase === 'waiting_peers' ||
              (progress.phase === 'verifying_integrity' && !progress.lastError)) settled.resolve();
        },
      });
      cleanups.push(() => catalog.close());
      await catalog.ready();
      await settled.promise;
      const page = await catalog.handle(jsonPost('/api/yuri/swarm/catalog/page', { collection: 'projects' }), { principal: id, signal: new AbortController().signal });
      expect((await page.json()).data.items.map((item: { name: string }) => item.name)).toEqual(['Local']);
      expect(catalog.isMirrorReady()).toBe(scenario === 'first_device');
      expect(net.list('catalog')).toHaveLength(scenario === 'first_device' ? 1 : 0);
      expect(catalog.getJoinProgress().lastError).toBe(scenario === 'first_device' ? undefined : scenario);
    });
  }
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
