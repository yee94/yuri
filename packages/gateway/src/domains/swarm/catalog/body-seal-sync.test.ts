import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayConfigLive } from '../../../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive } from '../../../core/event-bus.ts';
import { openSqliteDb, SqliteManagerLive } from '../../../core/sqlite.ts';
import type { Handler, Identity, Network, Offer, Replica } from '../contracts.ts';
import type { PeerSyncResult, SyncSummary } from '../replica/types.ts';
import { createCatalog, createGatewaySessionSource } from './index.ts';
import type { LocalSessionSource } from './types.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = 'yuri-body-seal-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeIdentity(overrides: Partial<Identity> = {}): Identity {
  return {
    issuerId: 'issuer-test',
    accountId: 'acc-test',
    appId: 'yuri',
    networkId: 'net-body-seal',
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

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitUntil timed out');
}

class TestBusNetwork implements Network {
  readonly self: Identity;
  private readonly peers: TestBusNetwork[];
  private readonly services = new Map<string, { offer: Offer; handler: Handler }>();
  online = true;

  constructor(self: Identity, peers: TestBusNetwork[]) {
    this.self = self;
    this.peers = peers;
    peers.push(this);
  }

  publish(service: string, metadata: Record<string, unknown>, handler: Handler): () => void {
    const offer: Offer = {
      id: `${this.self.instanceId}:${service}:${Math.random().toString(36).slice(2, 8)}`,
      revision: '1',
      service,
      deviceId: this.self.deviceId,
      instanceId: this.self.instanceId,
      metadata: { ...metadata },
      expiresAt: Date.now() + 300_000,
    };
    this.services.set(service, { offer, handler });
    return () => {
      if (this.services.get(service)?.offer.id === offer.id) {
        this.services.delete(service);
      }
    };
  }

  list(service: string): Offer[] {
    const out: Offer[] = [];
    for (const peer of this.peers) {
      if (!peer.online && peer !== this) continue;
      const entry = peer.services.get(service);
      if (entry) out.push(entry.offer);
    }
    return out;
  }

  async request(offers: readonly Offer[], request: Request): Promise<Response> {
    for (const offer of offers) {
      const target = this.peers.find((p) => p.self.instanceId === offer.instanceId);
      if (!target || (!target.online && target !== this)) continue;
      const entry = target.services.get(offer.service);
      if (!entry) continue;
      return entry.handler(request.clone(), { principal: this.self, signal: request.signal });
    }
    throw Object.assign(new Error('No reachable offer'), { code: 'unavailable' });
  }
}

class TestSyncReplica implements Replica {
  readonly actorId: string;
  readonly identity: Identity;
  private readonly mesh: TestSyncReplica[];
  private readonly scopesMap = new Map<string, Map<string, Array<string | null>>>();
  private readonly vectors = new Map<string, Record<string, number>>();
  private readonly listeners = new Set<(scope: string, keys: readonly string[]) => void>();
  private readonly syncListeners = new Set<(summary: SyncSummary) => void>();

  constructor(actorId: string, identity: Identity, mesh: TestSyncReplica[]) {
    this.actorId = actorId;
    this.identity = identity;
    this.mesh = mesh;
    mesh.push(this);
  }

  scopes(): readonly string[] {
    return [...new Set([...this.scopesMap.keys(), ...this.vectors.keys()])];
  }

  onSync(listener: (summary: SyncSummary) => void): () => void {
    this.syncListeners.add(listener);
    return () => this.syncListeners.delete(listener);
  }

  async write(scope: string, ops: ReadonlyArray<{ key: string; value: string | null }>): Promise<void> {
    let bucket = this.scopesMap.get(scope);
    if (!bucket) this.scopesMap.set(scope, bucket = new Map());
    const vec = { ...(this.vectors.get(scope) ?? {}) };
    const keys: string[] = [];
    for (const op of ops) {
      bucket.set(op.key, [op.value]);
      vec[this.actorId] = (vec[this.actorId] ?? 0) + 1;
      keys.push(op.key);
    }
    this.vectors.set(scope, vec);
    for (const l of [...this.listeners]) l(scope, keys);
  }

  get(scope: string, key: string): ReadonlyArray<string | null> {
    return this.scopesMap.get(scope)?.get(key) ?? [];
  }

  scan(scope: string, prefix: string): Iterable<[string, ReadonlyArray<string | null>]> {
    const bucket = this.scopesMap.get(scope);
    if (!bucket) return [];
    const out: Array<[string, ReadonlyArray<string | null>]> = [];
    for (const [k, v] of bucket.entries()) {
      if (k.startsWith(prefix)) out.push([k, v]);
    }
    return out;
  }

  vector(scope: string): Record<string, number> {
    return { ...(this.vectors.get(scope) ?? {}) };
  }

  subscribe(listener: (scope: string, keys: readonly string[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private copyFrom(source: TestSyncReplica, scope: string): number {
    const srcBucket = source.scopesMap.get(scope);
    const srcVec = source.vectors.get(scope);
    if (!srcBucket && !srcVec) return 0;
    let dstBucket = this.scopesMap.get(scope);
    if (!dstBucket) this.scopesMap.set(scope, dstBucket = new Map());
    const dstVec = { ...(this.vectors.get(scope) ?? {}) };
    let ops = 0;
    const changedKeys: string[] = [];
    if (srcBucket) {
      for (const [key, srcHeads] of srcBucket.entries()) {
        const curHeads = dstBucket.get(key);
        if (JSON.stringify(curHeads) !== JSON.stringify(srcHeads)) {
          dstBucket.set(key, [...srcHeads]);
          changedKeys.push(key);
          ops += 1;
        }
      }
    }
    let vecChanged = false;
    if (srcVec) {
      for (const [actor, seq] of Object.entries(srcVec)) {
        if (seq > (dstVec[actor] ?? 0)) {
          dstVec[actor] = seq;
          vecChanged = true;
        }
      }
    }
    if (vecChanged) this.vectors.set(scope, dstVec);
    if (changedKeys.length > 0 || vecChanged) {
      for (const l of [...this.listeners]) l(scope, changedKeys);
    }
    return ops;
  }

  async sync(scope?: string): Promise<SyncSummary> {
    const results: PeerSyncResult[] = [];
    let pulled = 0;
    let pushed = 0;
    for (const peer of this.mesh) {
      if (peer === this) continue;
      const allScopes = scope ? [scope] : [...new Set([...this.scopes(), ...peer.scopes()])];
      let pIn = 0;
      let pOut = 0;
      for (const sc of allScopes) {
        pIn += this.copyFrom(peer, sc);
        pOut += peer.copyFrom(this, sc);
      }
      pulled += pIn;
      pushed += pOut;
      results.push({
        peerInstanceId: peer.identity.instanceId,
        peerDeviceId: peer.identity.deviceId,
        ok: true,
        pulledOps: pIn,
        pushedOps: pOut,
        scopesSynced: allScopes,
        gaps: [],
      });
    }
    const summary: SyncSummary = {
      peersAttempted: results.length,
      peersSucceeded: results.length,
      peersSkippedUnauthorized: 0,
      pulledOps: pulled,
      pushedOps: pushed,
      results,
    };
    for (const l of [...this.syncListeners]) l(summary);
    return summary;
  }
}

type Msg = {
  info: {
    id: string;
    role: 'user' | 'assistant';
    finish?: string;
    time: { created: number; completed?: number };
    error?: unknown;
  };
  parts: Array<Record<string, unknown>>;
};

const userMsg = (id: string, text: string, created: number): Msg => ({
  info: { id, role: 'user', time: { created } },
  parts: [{ type: 'text', text }],
});

const toolStepMsg = (id: string, status: 'completed' | 'running', created: number, completed?: number): Msg => ({
  info: { id, role: 'assistant', finish: 'tool-calls', time: { created, ...(completed ? { completed } : {}) } },
  parts: [{ type: 'tool', tool: 'task', state: { status, output: status === 'completed' ? 'subagent-done' : '' } }],
});

const finalAssistantMsg = (id: string, text: string, created: number, completed: number): Msg => ({
  info: { id, role: 'assistant', finish: 'stop', time: { created, completed } },
  parts: [{ type: 'text', text }],
});

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Swarm catalog incremental body seal progression and repair', () => {
  it('advances lastSettledTurn on OpenCode session.execution.succeeded without messageID across multi-turn subagent sessions and replicates incrementally', async () => {
    const peers: TestBusNetwork[] = [];
    const mesh: TestSyncReplica[] = [];
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'gw-a' });
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'gw-b' });
    const netA = new TestBusNetwork(idA, peers);
    const netB = new TestBusNetwork(idB, peers);
    const repA = new TestSyncReplica('actor-a', idA, mesh);
    const repB = new TestSyncReplica('actor-b', idB, mesh);

    // Turn 1: 3 messages (user + subagent tool-calls step + final assistant response)
    const transcript: Msg[] = [
      userMsg('m1', 'turn 1 prompt', 100),
      toolStepMsg('m2', 'completed', 110, 120),
      finalAssistantMsg('m3', 'turn 1 answer', 130, 140),
    ];
    let updatedAt = 140;
    let writerTailLoads = 0;

    const sourceA: LocalSessionSource = {
      async listSessionsPage() {
        return {
          items: [{ id: 'ses_subagent', directory: '/repo/app', title: 'Multi-turn Subagent', time: { created: 100, updated: updatedAt } }],
          nextCursor: null,
        };
      },
      async loadTranscriptPage({ limit }) {
        writerTailLoads += 1;
        // Simulate turnPages.loadPage returning last `limit` user turns
        const userIndices: number[] = [];
        for (let i = 0; i < transcript.length; i++) {
          if (transcript[i]!.info.role === 'user') userIndices.push(i);
        }
        const turns = limit ?? 20;
        const startIdx = userIndices.length > turns ? userIndices[userIndices.length - turns]! : 0;
        return { messages: transcript.slice(startIdx), next: null };
      },
    };

    const writer = createCatalog(
      { network: netA, replica: repA, dataDir: makeTempDir('writer-') },
      { isFirstDevice: () => true, autoSyncOnStart: false, sessionSource: sourceA },
    );
    const reader = createCatalog(
      { network: netB, replica: repB, dataDir: makeTempDir('reader-') },
      { autoSyncOnStart: false },
    );
    cleanups.push(() => writer.close(), () => reader.close());

    await writer.ready();
    await writer.syncFromLocal();
    await waitUntil(() => writer.isMirrorReady());

    const writerSessions = async () =>
      (await (await writer.handle(jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
        { principal: idA, signal: new AbortController().signal })).json()).data.items as Array<{
          sid: string; lastSettledTurn?: string; contentRevision: number;
        }>;

    // Initial seal discovered at m3 (first assistant response)
    await waitUntil(async () => (await writerSessions())[0]?.lastSettledTurn === 'm3');
    const sid = (await writerSessions())[0]!.sid;
    expect(writerTailLoads).toBe(1);

    // Reader joins and replicates turn 1 (3 messages)
    await reader.ready();
    await repB.sync();
    await waitUntil(() => reader.isMirrorReady());

    const readerTransferred: string[][] = [];
    const origReq = netB.request.bind(netB);
    netB.request = async (offers, req) => {
      const res = await origReq(offers, req);
      const clone = await res.clone().json().catch(() => null);
      if (clone?.data?.page) {
        readerTransferred.push(clone.data.page.map((m: { id: string }) => m.id));
      }
      return res;
    };

    const openAllReplicaPages = async () => {
      const ids: string[] = [];
      let before: string | undefined;
      let headCoverage: Record<string, unknown> | undefined;
      do {
        const res = await reader.handle(
          jsonPost('/api/yuri/swarm/catalog/session/open', { sid, before, allowReplica: true }),
          { principal: idB, signal: new AbortController().signal },
        );
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.readOnly).toBe(true);
        expect(body.data.executionAvailable).toBe(false);
        expect(body.data.eventCut).toBeNull();
        if (!before) headCoverage = body.data.bodyCoverage;
        ids.unshift(...body.data.page.map((m: { id: string }) => m.id));
        before = body.data.next ?? undefined;
      } while (before && ids.length < 30);
      return { ids, headCoverage };
    };

    await waitUntil(async () => {
      const res = await reader.handle(
        jsonPost('/api/yuri/swarm/catalog/session/open', { sid, allowReplica: true }),
        { principal: idB, signal: new AbortController().signal },
      );
      return res.status === 200 && (await res.json()).data?.bodyCoverage?.complete === true;
    });
    const afterTurn1 = await openAllReplicaPages();
    expect(afterTurn1.ids).toEqual(['m1', 'm2', 'm3']);
    expect(afterTurn1.headCoverage).toMatchObject({ complete: true, coveredThroughTurn: 'm3', targetTurn: 'm3' });

    // Turn 2 starts: user message + execution.started + in-flight subagent tool-call
    const loadsBeforeTurn2 = writerTailLoads;
    transcript.push(
      userMsg('m4', 'turn 2 prompt', 200),
      toolStepMsg('m5', 'running', 210),
    );
    await writer.ingestSourceEvent({
      type: 'message.updated',
      sessionId: 'ses_subagent',
      timestamp: 200,
      properties: { info: { id: 'm4', role: 'user', time: { created: 200 } } },
    });
    await writer.ingestSourceEvent({
      type: 'session.execution.started',
      sessionId: 'ses_subagent',
      timestamp: 210,
      properties: { sessionID: 'ses_subagent' },
    });
    await new Promise((r) => setTimeout(r, 30));
    // Non-completion events MUST NOT scan transcript!
    expect(writerTailLoads).toBe(loadsBeforeTurn2);
    expect((await writerSessions())[0]?.lastSettledTurn).toBe('m3');

    // Turn 2 completes (total 7 messages): OpenCode v2 emits session.execution.succeeded WITHOUT messageID!
    transcript[4] = toolStepMsg('m5', 'completed', 210, 220);
    transcript.push(
      toolStepMsg('m6', 'completed', 230, 240),
      finalAssistantMsg('m7', 'turn 2 answer', 250, 260),
    );
    updatedAt = 260;
    await writer.ingestSourceEvent({
      type: 'session.execution.succeeded',
      sessionId: 'ses_subagent',
      timestamp: 260,
      properties: { sessionID: 'ses_subagent' },
    });

    await waitUntil(async () => (await writerSessions())[0]?.lastSettledTurn === 'm7');
    expect(writerTailLoads).toBe(loadsBeforeTurn2 + 1);

    // Sync to reader: MUST incrementally fetch only m4..m7 (never re-fetching m1..m3)
    const transferredBeforeTurn2 = readerTransferred.length;
    await repB.sync();
    await waitUntil(async () => {
      const res = await reader.handle(
        jsonPost('/api/yuri/swarm/catalog/session/open', { sid, allowReplica: true }),
        { principal: idB, signal: new AbortController().signal },
      );
      if (res.status !== 200) return false;
      const body = await res.json();
      return body.data?.bodyCoverage?.complete === true && body.data?.bodyCoverage?.coveredThroughTurn === 'm7';
    });
    expect(readerTransferred.slice(transferredBeforeTurn2)).toEqual([['m4', 'm5', 'm6', 'm7']]);

    // Turns 3..5 complete (total 15 messages)
    transcript.push(
      userMsg('m8', 'turn 3 prompt', 300),
      toolStepMsg('m9', 'completed', 310, 320),
      finalAssistantMsg('m10', 'turn 3 answer', 330, 340),
      userMsg('m11', 'turn 4 prompt', 400),
      finalAssistantMsg('m12', 'turn 4 answer', 410, 420),
      userMsg('m13', 'turn 5 prompt', 500),
      toolStepMsg('m14', 'completed', 510, 520),
      finalAssistantMsg('m15', 'turn 5 answer', 530, 540),
    );
    updatedAt = 540;
    await writer.ingestSourceEvent({
      type: 'session.execution.succeeded',
      sessionId: 'ses_subagent',
      timestamp: 540,
      properties: { sessionID: 'ses_subagent' },
    });

    await waitUntil(async () => (await writerSessions())[0]?.lastSettledTurn === 'm15');
    const transferredBeforeTurn5 = readerTransferred.length;
    await repB.sync();
    await waitUntil(async () => {
      const res = await reader.handle(
        jsonPost('/api/yuri/swarm/catalog/session/open', { sid, allowReplica: true }),
        { principal: idB, signal: new AbortController().signal },
      );
      if (res.status !== 200) return false;
      const body = await res.json();
      return body.data?.bodyCoverage?.complete === true && body.data?.bodyCoverage?.coveredThroughTurn === 'm15';
    });
    expect(readerTransferred.slice(transferredBeforeTurn5)).toEqual([['m8', 'm9', 'm10', 'm11', 'm12', 'm13', 'm14', 'm15']]);

    // Take writer offline: reader must serve all 15 messages completely from read-only replica
    netA.online = false;
    const afterTurn5 = await openAllReplicaPages();
    expect(afterTurn5.ids).toEqual([
      'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7',
      'm8', 'm9', 'm10', 'm11', 'm12', 'm13', 'm14', 'm15',
    ]);
    expect(afterTurn5.headCoverage).toMatchObject({ complete: true, coveredThroughTurn: 'm15', targetTurn: 'm15' });
  });

  it('auto-repairs legacy stale seals (rev 14/6 stuck at m3) boundedly on restart without rescanning on subsequent restarts, and recovers daemon updates on syncFromLocal', async () => {
    const peers: TestBusNetwork[] = [];
    const mesh: TestSyncReplica[] = [];
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'gw-a' });
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'gw-b' });
    const netA = new TestBusNetwork(idA, peers);
    const netB = new TestBusNetwork(idB, peers);
    const repA = new TestSyncReplica('actor-a', idA, mesh);
    const repB = new TestSyncReplica('actor-b', idB, mesh);
    const writerDir = makeTempDir('writer-legacy-');
    const readerDir = makeTempDir('reader-legacy-');

    const transcript15: Msg[] = [
      userMsg('m1', 'u1', 100), toolStepMsg('m2', 'completed', 110, 120), finalAssistantMsg('m3', 'a1', 130, 140),
      userMsg('m4', 'u2', 200), toolStepMsg('m5', 'completed', 210, 220), finalAssistantMsg('m6', 'a2', 230, 240),
      userMsg('m7', 'u3', 300), toolStepMsg('m8', 'completed', 310, 320), finalAssistantMsg('m9', 'a3', 330, 340),
      userMsg('m10', 'u4', 400), toolStepMsg('m11', 'completed', 410, 420), finalAssistantMsg('m12', 'a4', 430, 440),
      userMsg('m13', 'u5', 500), toolStepMsg('m14', 'completed', 510, 520), finalAssistantMsg('m15', 'a5', 530, 540),
    ];
    const transcript7: Msg[] = [
      userMsg('s1', 'u1', 100), toolStepMsg('s2', 'completed', 110, 120), finalAssistantMsg('s3', 'a1', 130, 140),
      userMsg('s4', 'u2', 200), toolStepMsg('s5', 'completed', 210, 220), toolStepMsg('s6', 'completed', 230, 240),
      finalAssistantMsg('s7', 'a2', 250, 260),
    ];
    const transcripts = new Map<string, Msg[]>([
      ['ses_15', transcript15],
      ['ses_7', transcript7],
    ]);
    const updatedTimes = new Map<string, number>([
      ['ses_15', 540],
      ['ses_7', 260],
    ]);
    const loadedBySession: string[] = [];

    const makeSource = (): LocalSessionSource => ({
      async listSessionsPage() {
        return {
          items: [
            { id: 'ses_15', directory: '/repo/app', title: 'Long Session', time: { created: 100, updated: updatedTimes.get('ses_15')! } },
            { id: 'ses_7', directory: '/repo/app', title: 'Medium Session', time: { created: 100, updated: updatedTimes.get('ses_7')! } },
          ],
          nextCursor: null,
        };
      },
      async loadTranscriptPage({ nativeSessionId, limit }) {
        loadedBySession.push(`${nativeSessionId}:${limit ?? 'default'}`);
        const list = transcripts.get(nativeSessionId) ?? [];
        const userIndices: number[] = [];
        for (let i = 0; i < list.length; i++) {
          if (list[i]!.info.role === 'user') userIndices.push(i);
        }
        const turns = limit ?? 20;
        const startIdx = userIndices.length > turns ? userIndices[userIndices.length - turns]! : 0;
        return { messages: list.slice(startIdx), next: null };
      },
    });

    // Step 1: Seed pre-fix production state (writer has stale m3/s3 seals at rev 14 and rev 6, reader already replicated m1..m3 / s1..s3)
    const initialWriter = createCatalog(
      { network: netA, replica: repA, dataDir: writerDir },
      { isFirstDevice: () => true, autoSyncOnStart: false, sessionSource: { loadTranscriptPage: makeSource().loadTranscriptPage } },
    );
    cleanups.push(() => initialWriter.close());
    await initialWriter.ready();
    const { data: { session: { sid: sid15 } } } = await (await initialWriter.handle(jsonPost('/api/yuri/swarm/catalog/mutate', {
      action: 'registerSession', workspaceRef: '/repo/app', nativeSessionId: 'ses_15',
      title: 'Long Session', contentRevision: 14, lastSettledTurn: 'm3', updatedAt: 540, activityUpdatedAt: 540,
    }), { principal: idA, signal: new AbortController().signal })).json();
    const { data: { session: { sid: sid7 } } } = await (await initialWriter.handle(jsonPost('/api/yuri/swarm/catalog/mutate', {
      action: 'registerSession', workspaceRef: '/repo/app', nativeSessionId: 'ses_7',
      title: 'Medium Session', contentRevision: 6, lastSettledTurn: 's3', updatedAt: 260, activityUpdatedAt: 260,
    }), { principal: idA, signal: new AbortController().signal })).json();

    const reader = createCatalog(
      { network: netB, replica: repB, dataDir: readerDir },
      { autoSyncOnStart: false },
    );
    cleanups.push(() => reader.close());
    await reader.ready();
    await repB.sync();
    await waitUntil(() => reader.isMirrorReady());
    // Wait until reader has the stale 3-message replicas
    await waitUntil(async () => {
      const r15 = await (await reader.handle(jsonPost('/api/yuri/swarm/catalog/session/open', { sid: sid15, allowReplica: true }),
        { principal: idB, signal: new AbortController().signal })).json();
      const r7 = await (await reader.handle(jsonPost('/api/yuri/swarm/catalog/session/open', { sid: sid7, allowReplica: true }),
        { principal: idB, signal: new AbortController().signal })).json();
      return r15.data?.bodyCoverage?.coveredThroughTurn === 'm3' && r7.data?.bodyCoverage?.coveredThroughTurn === 's3';
    });
    await initialWriter.close();

    // Delete catalog_seal_state rows to simulate upgrading a pre-fix SQLite DB!
    const rawDb = await openSqliteDb(path.join(writerDir, 'swarm-catalog.sqlite'));
    rawDb.prepare('DELETE FROM catalog_seal_state').run();
    rawDb.close();

    // Step 2: Restart writer -> must boundedly auto-repair BOTH stale seals (limit: 2) and bump contentRevision (14->15, 6->7)
    loadedBySession.length = 0;
    let restartedWriter = createCatalog(
      { network: netA, replica: repA, dataDir: writerDir },
      { isFirstDevice: () => true, autoSyncOnStart: false, sessionSource: makeSource() },
    );
    cleanups.push(() => restartedWriter.close());
    await restartedWriter.ready();

    const writerPage = async () =>
      (await (await restartedWriter.handle(jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
        { principal: idA, signal: new AbortController().signal })).json()).data.items as Array<{
          sid: string; lastSettledTurn?: string; contentRevision: number;
        }>;

    await waitUntil(async () => {
      const items = await writerPage();
      return items.find((i) => i.sid === sid15)?.lastSettledTurn === 'm15' &&
        items.find((i) => i.sid === sid7)?.lastSettledTurn === 's7';
    });
    const repaired = await writerPage();
    expect(repaired.find((i) => i.sid === sid15)?.contentRevision).toBe(15);
    expect(repaired.find((i) => i.sid === sid7)?.contentRevision).toBe(7);
    // Bounded tail reads only (limit=2), once per session!
    expect(loadedBySession.sort()).toEqual(['ses_15:2', 'ses_7:2']);

    // Sync to reader -> incrementally copies remaining messages for BOTH sessions
    await repB.sync();
    await waitUntil(async () => {
      const r15 = await (await reader.handle(jsonPost('/api/yuri/swarm/catalog/session/open', { sid: sid15, allowReplica: true }),
        { principal: idB, signal: new AbortController().signal })).json();
      const r7 = await (await reader.handle(jsonPost('/api/yuri/swarm/catalog/session/open', { sid: sid7, allowReplica: true }),
        { principal: idB, signal: new AbortController().signal })).json();
      return r15.data?.bodyCoverage?.complete === true && r15.data?.bodyCoverage?.coveredThroughTurn === 'm15' &&
        r7.data?.bodyCoverage?.complete === true && r7.data?.bodyCoverage?.coveredThroughTurn === 's7';
    });

    // Verify full 15 and 7 messages readable offline on reader
    netA.online = false;
    const collectAll = async (sid: string) => {
      const ids: string[] = [];
      let before: string | undefined;
      do {
        const body = await (await reader.handle(jsonPost('/api/yuri/swarm/catalog/session/open', { sid, before, allowReplica: true }),
          { principal: idB, signal: new AbortController().signal })).json();
        expect(body.data.bodyCoverage.complete).toBe(true);
        ids.unshift(...body.data.page.map((m: { id: string }) => m.id));
        before = body.data.next ?? undefined;
      } while (before && ids.length < 30);
      return ids;
    };
    expect(await collectAll(sid15)).toEqual([
      'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10', 'm11', 'm12', 'm13', 'm14', 'm15',
    ]);
    expect(await collectAll(sid7)).toEqual(['s1', 's2', 's3', 's4', 's5', 's6', 's7']);
    netA.online = true;

    // Step 3: Restart writer a SECOND time -> ZERO transcript scans (already repaired & persisted)!
    await restartedWriter.close();
    loadedBySession.length = 0;
    restartedWriter = createCatalog(
      { network: netA, replica: repA, dataDir: writerDir },
      { isFirstDevice: () => true, autoSyncOnStart: false, sessionSource: makeSource() },
    );
    cleanups.push(() => restartedWriter.close());
    await restartedWriter.ready();
    await new Promise((r) => setTimeout(r, 40));
    expect(loadedBySession).toEqual([]);

    // Step 4: Simulate OpenCode daemon completing a new turn on ONLY ses_7 while Gateway was disconnected -> syncFromLocal checks ONLY ses_7!
    transcript7.push(userMsg('s8', 'u3', 600), finalAssistantMsg('s9', 'a3', 610, 620));
    updatedTimes.set('ses_7', 620);
    await restartedWriter.syncFromLocal();
    await waitUntil(async () => (await writerPage()).find((i) => i.sid === sid7)?.lastSettledTurn === 's9');
    expect(loadedBySession).toEqual(['ses_7:2']);
  });

  it('never seals in-flight tool-calls, streaming, or errored turns; handles real CanonicalEventBus events without per-event full scans; and preserves older-page user tail, authz, and revocation', async () => {
    const peers: TestBusNetwork[] = [];
    const mesh: TestSyncReplica[] = [];
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'gw-a' });
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'gw-b' });
    const netA = new TestBusNetwork(idA, peers);
    const netB = new TestBusNetwork(idB, peers);
    const repA = new TestSyncReplica('actor-a', idA, mesh);
    const repB = new TestSyncReplica('actor-b', idB, mesh);

    const busDir = makeTempDir('bus-');
    const appLayer = CanonicalEventBusLive.pipe(
      Layer.provideMerge(SqliteManagerLive),
      Layer.provideMerge(GatewayConfigLive({ dataDir: busDir, opencodeMode: 'builtin' })),
    );
    const runtime = ManagedRuntime.make(appLayer);
    cleanups.push(() => runtime.dispose());
    const bus = await runtime.runPromise(CanonicalEventBus);
    const sessionTranscripts = new Map<string, Msg[]>([
      ['ses_main', [
        userMsg('u1', 'first', 100),
        finalAssistantMsg('a1', 'reply 1', 110, 120),
        // Interrupted user turn without assistant reply (will sit at end of older page!)
        userMsg('u2', 'interrupted', 130),
        userMsg('u3', 'third', 200),
        toolStepMsg('a3_tool', 'running', 210),
      ]],
      ['ses_child', [
        userMsg('cu1', 'subagent task', 300),
        finalAssistantMsg('ca1', 'subagent result', 310, 320),
      ]],
    ]);
    let turnPageCalls = 0;

    // Mock SessionUpstream + TurnPages bridged via real createGatewaySessionSource + CanonicalEventBus
    const sessionSource = createGatewaySessionSource({
      eventBus: bus,
      upstream: {
        apiBaseUrl: () => 'http://opencode.internal',
        fetch: async (input) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          if (url.pathname === '/api/session') {
            return Response.json({
              data: [
                { id: 'ses_main', location: { directory: '/repo/x' }, title: 'Main', time: { created: 100, updated: 210 } },
              ],
            });
          }
          if (url.pathname === '/api/session/ses_child') {
            return Response.json({
              data: { id: 'ses_child', parentID: 'ses_main', location: { directory: '/repo/x' }, title: 'Child', time: { created: 300, updated: 320 } },
            });
          }
          return new Response(null, { status: 404 });
        },
      },
      turnPages: {
        async loadPage({ sessionID, before, turns }) {
          turnPageCalls += 1;
          const all = sessionTranscripts.get(sessionID) ?? [];
          if (sessionID === 'ses_main' && (turns ?? 3) >= 20) {
            // Split into 2 pages so older page ends with interrupted user message `u2`!
            if (!before) {
              return { records: all.slice(3), cursor: 'cur_older', turnCount: 1, complete: false };
            }
            return { records: all.slice(0, 3), cursor: null, turnCount: 2, complete: true };
          }
          return { records: all, cursor: null, turnCount: 2, complete: true };
        },
      },
    });

    const writer = createCatalog(
      { network: netA, replica: repA, dataDir: makeTempDir('writer-bus-') },
      { isFirstDevice: () => true, autoSyncOnStart: false, sessionSource },
    );
    const reader = createCatalog(
      { network: netB, replica: repB, dataDir: makeTempDir('reader-bus-') },
      { autoSyncOnStart: false },
    );
    cleanups.push(() => writer.close(), () => reader.close());
    await writer.ready();
    await writer.syncFromLocal();
    await waitUntil(() => writer.isMirrorReady());

    const writerSessions = async () =>
      (await (await writer.handle(jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions', filter: { includeChildren: true } }),
        { principal: idA, signal: new AbortController().signal })).json()).data.items as Array<{
          sid: string; title: string; lastSettledTurn?: string; contentRevision: number;
        }>;

    // Initial scan: ses_main has in-flight toolStepMsg('a3_tool', 'running') -> MUST seal at 'a1', NOT 'a3_tool'!
    await waitUntil(async () => (await writerSessions()).find((s) => s.title === 'Main')?.lastSettledTurn === 'a1');
    const mainSid = (await writerSessions()).find((s) => s.title === 'Main')!.sid;
    const callsAfterInit = turnPageCalls;

    // Publish noisy non-completion events on real CanonicalEventBus -> ZERO transcript scans!
    await Effect.runPromise(bus.publish({
      type: 'message.updated', sessionId: 'ses_main', directory: '/repo/x',
      properties: { info: { id: 'a3_stream', role: 'assistant', time: { created: 215 } } },
    }));
    await Effect.runPromise(bus.publish({
      type: 'session.execution.started', sessionId: 'ses_main', directory: '/repo/x',
      properties: { sessionID: 'ses_main' },
    }));
    await Effect.runPromise(bus.publish({
      type: 'session.renamed', sessionId: 'ses_main', directory: '/repo/x',
      properties: { sessionID: 'ses_main', title: 'Main Renamed' },
    }));
    await Effect.runPromise(bus.publish({
      type: 'session.updated', sessionId: 'ses_main', directory: '/repo/x',
      properties: { info: { id: 'ses_main', directory: '/repo/x', title: 'Main Renamed', time: { created: 100, updated: 218 } } },
    }));
    await new Promise((r) => setTimeout(r, 40));
    expect(turnPageCalls).toBe(callsAfterInit);

    // Explicit turn.completed WITH messageID seals directly with ZERO transcript scans!
    sessionTranscripts.get('ses_main')![4] = toolStepMsg('a3_tool', 'completed', 210, 220);
    sessionTranscripts.get('ses_main')!.push(finalAssistantMsg('a3_done', 'reply 3', 225, 230));
    await Effect.runPromise(bus.publish({
      type: 'turn.completed', sessionId: 'ses_main', directory: '/repo/x',
      properties: { sessionID: 'ses_main', messageID: 'a3_done' },
    }));
    await waitUntil(async () => (await writerSessions()).find((s) => s.sid === mainSid)?.lastSettledTurn === 'a3_done');
    expect(turnPageCalls).toBe(callsAfterInit);

    // Turn 4 fails with assistant error, followed by Turn 5 succeeding via versioned OpenCode v2 event `session.execution.succeeded.1` (no messageID)
    sessionTranscripts.get('ses_main')!.push(
      userMsg('u4', 'fourth', 240),
      { info: { id: 'a4_err', role: 'assistant', finish: 'error', error: { message: 'boom' }, time: { created: 245, completed: 246 } }, parts: [] },
    );
    await Effect.runPromise(bus.publish({
      type: 'session.execution.succeeded.1', sessionId: 'ses_main', directory: '/repo/x',
      properties: { sessionID: 'ses_main' },
    }));
    await waitUntil(() => turnPageCalls === callsAfterInit + 1);
    await new Promise((r) => setTimeout(r, 30));
    // Errored turn MUST NOT become lastSettledTurn (stays at a3_done)!
    expect((await writerSessions()).find((s) => s.sid === mainSid)?.lastSettledTurn).toBe('a3_done');

    // Now a genuine completed turn arrives on ses_main AND a brand-new subagent child session completes via session.execution.succeeded!
    sessionTranscripts.get('ses_main')!.push(
      userMsg('u5', 'fifth', 260),
      finalAssistantMsg('a5_done', 'reply 5', 270, 280),
    );
    await Effect.runPromise(bus.publish({
      type: 'session.execution.succeeded.1', sessionId: 'ses_main', directory: '/repo/x',
      properties: { sessionID: 'ses_main' },
    }));
    await Effect.runPromise(bus.publish({
      type: 'session.execution.succeeded.1', sessionId: 'ses_child', directory: '/repo/x',
      properties: { sessionID: 'ses_child' },
    }));
    await waitUntil(async () => {
      const items = await writerSessions();
      return items.find((s) => s.sid === mainSid)?.lastSettledTurn === 'a5_done' &&
        items.find((s) => s.title === 'Child')?.lastSettledTurn === 'ca1';
    });

    // Reader joins, replicates multi-page ses_main (including older page ending with interrupted user message `u2`!)
    await reader.ready();
    await repB.sync();
    await waitUntil(() => reader.isMirrorReady());
    await waitUntil(async () => {
      const res = await reader.handle(
        jsonPost('/api/yuri/swarm/catalog/session/open', { sid: mainSid, allowReplica: true }),
        { principal: idB, signal: new AbortController().signal },
      );
      if (res.status !== 200) return false;
      const body = await res.json();
      if (body.data?.bodyCoverage?.coveredThroughTurn !== 'a5_done') return false;
      expect(body.data.bodyCoverage.complete).toBe(false);
      const older = await reader.handle(jsonPost('/api/yuri/swarm/catalog/session/open', { sid: mainSid, before: 'cur_older', allowReplica: true }),
        { principal: idB, signal: new AbortController().signal });
      return older.ok;
    });

    netA.online = false;
    const headRes = await (await reader.handle(
      jsonPost('/api/yuri/swarm/catalog/session/open', { sid: mainSid, allowReplica: true }),
      { principal: idB, signal: new AbortController().signal },
    )).json();
    expect(headRes.data.next).toBe('cur_older');
    const olderRes = await (await reader.handle(
      jsonPost('/api/yuri/swarm/catalog/session/open', { sid: mainSid, before: 'cur_older', allowReplica: true }),
      { principal: idB, signal: new AbortController().signal },
    )).json();
    expect(olderRes.data.page.map((m: { id: string }) => m.id)).toEqual(['u1', 'a1', 'u2']);
    expect(olderRes.data.bodyCoverage.complete).toBe(true);

    // Authorization & revocation still fail-closed!
    netA.online = true;
    await writer.handle(jsonPost('/api/yuri/swarm/catalog/policy', {
      action: 'setGrant', deviceId: idB.deviceId, operations: ['catalog.read', 'session.read'],
    }), { principal: idA, signal: new AbortController().signal });
    const deniedReplicate = await netB.request(
      netB.list('session'),
      jsonPost('/open', { sid: mainSid, sealedOnly: true, writerEpoch: 1, seal: 'a5_done' }),
    );
    expect(deniedReplicate.status).toBe(403);

    await reader.handle(jsonPost('/api/yuri/swarm/catalog/policy', {
      action: 'revokeDevice', deviceId: idA.deviceId,
    }), { principal: idB, signal: new AbortController().signal });
    const revokedRead = await reader.handle(
      jsonPost('/api/yuri/swarm/catalog/session/open', { sid: mainSid, allowReplica: true }),
      { principal: idB, signal: new AbortController().signal },
    );
    expect(revokedRead.status).toBe(503);
  });

  it('converges across overlapping back-to-back completions via dirty_seq and recovers persisted seal_dirty after transient load failure and restart', async () => {
    const peers: TestBusNetwork[] = [];
    const mesh: TestSyncReplica[] = [];
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'gw-a' });
    const netA = new TestBusNetwork(idA, peers);
    const repA = new TestSyncReplica('actor-a', idA, mesh);
    const writerDir = makeTempDir('writer-overlap-');

    const transcript: Msg[] = [
      userMsg('m1', 'u1', 100),
      finalAssistantMsg('m2', 'a1', 110, 120),
    ];
    let holdFirstLoad = false;
    let firstLoadEntered!: () => void;
    const firstLoadStarted = new Promise<void>((r) => { firstLoadEntered = r; });
    let releaseFirstLoad!: () => void;
    const firstLoadGate = new Promise<void>((r) => { releaseFirstLoad = r; });
    let shouldFailLoad = false;
    let loadCount = 0;

    const makeSource = (): LocalSessionSource => ({
      async listSessionsPage() {
        return {
          items: [{ id: 'ses_race', directory: '/repo/race', title: 'Race', time: { created: 100, updated: 300 } }],
          nextCursor: null,
        };
      },
      async loadTranscriptPage() {
        loadCount += 1;
        if (shouldFailLoad) throw new Error('opencode temporarily unavailable');
        if (holdFirstLoad) {
          holdFirstLoad = false;
          const snapshot = [...transcript];
          firstLoadEntered();
          await firstLoadGate;
          return { messages: snapshot, next: null };
        }
        return { messages: [...transcript], next: null };
      },
    });

    let writer = createCatalog(
      { network: netA, replica: repA, dataDir: writerDir },
      { isFirstDevice: () => true, autoSyncOnStart: false, sessionSource: makeSource() },
    );
    cleanups.push(() => writer.close());
    await writer.ready();
    await writer.syncFromLocal();
    await waitUntil(() => writer.isMirrorReady());

    const sessions = async () =>
      (await (await writer.handle(jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
        { principal: idA, signal: new AbortController().signal })).json()).data.items as Array<{
          sid: string; lastSettledTurn?: string; contentRevision: number;
        }>;

    await waitUntil(async () => (await sessions())[0]?.lastSettledTurn === 'm2');

    // Back-to-back completions: Turn 2 starts loading m4, while Turn 3 (m6) completes BEFORE Turn 2 load resolves!
    transcript.push(userMsg('m3', 'u2', 200), finalAssistantMsg('m4', 'a2', 210, 220));
    holdFirstLoad = true;
    await writer.ingestSourceEvent({
      type: 'session.execution.succeeded',
      sessionId: 'ses_race',
      timestamp: 220,
      properties: { sessionID: 'ses_race' },
    });
    await firstLoadStarted;

    // Turn 3 finishes while Turn 2's loadTranscriptPage is still in flight
    transcript.push(userMsg('m5', 'u3', 250), finalAssistantMsg('m6', 'a3', 260, 270));
    await writer.ingestSourceEvent({
      type: 'session.execution.succeeded',
      sessionId: 'ses_race',
      timestamp: 270,
      properties: { sessionID: 'ses_race' },
    });
    releaseFirstLoad();

    // Must converge all the way to m6 (not stop at m4!)
    await waitUntil(async () => (await sessions())[0]?.lastSettledTurn === 'm6');

    // Transient failure on Turn 4: seal_dirty stays persisted across restart and heals on reboot!
    transcript.push(userMsg('m7', 'u4', 300), finalAssistantMsg('m8', 'a4', 310, 320));
    shouldFailLoad = true;
    const loadsBeforeFail = loadCount;
    await writer.ingestSourceEvent({
      type: 'session.execution.succeeded',
      sessionId: 'ses_race',
      timestamp: 320,
      properties: { sessionID: 'ses_race' },
    });
    await waitUntil(() => loadCount > loadsBeforeFail);
    await new Promise((r) => setTimeout(r, 30));
    expect((await sessions())[0]?.lastSettledTurn).toBe('m6');

    await writer.close();
    shouldFailLoad = false;
    writer = createCatalog(
      { network: netA, replica: repA, dataDir: writerDir },
      { isFirstDevice: () => true, autoSyncOnStart: false, sessionSource: makeSource() },
    );
    cleanups.push(() => writer.close());
    await writer.ready();
    await waitUntil(async () => (await sessions())[0]?.lastSettledTurn === 'm8');
  });
});
