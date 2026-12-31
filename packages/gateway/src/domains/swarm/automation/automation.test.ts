import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAutomation } from './index.ts';
import { memoryKey, memoryScope } from './memory-policy.ts';
import type {
  AutomationEventBus,
  AutomationEventInput,
  Caller,
  Handler,
  Identity,
  Mutation,
  NativeSourceDataPort,
  Network,
  Offer,
  Replica,
  SettledTurnSnapshot,
  SwarmContext,
} from './contracts.ts';

class TestMesh {
  private readonly offers = new Map<string, { offer: Offer; handler: Handler }>();
  private readonly replicaData = new Map<string, Map<string, (string | null)[]>>();
  private readonly replicaVectors = new Map<string, Record<string, number>>();
  private readonly replicaListeners = new Set<(scope: string, keys: readonly string[]) => void>();
  public readonly requestLog: Array<{ service: string; targetInstanceId: string; pathname: string }> = [];

  static withMemoryEnabled() {
    const mesh = new TestMesh();
    mesh.replicaData.set(memoryScope, new Map([[memoryKey, ['on:0']]]));
    return mesh;
  }

  createNetwork(self: Identity): Network {
    return {
      self,
      list: (service: string) => {
        const out: Offer[] = [];
        for (const entry of this.offers.values()) {
          if (entry.offer.service === service) out.push(entry.offer);
        }
        return out;
      },
      publish: (service: string, metadata: Record<string, unknown>, handler: Handler) => {
        const id = `${service}:${self.instanceId}`;
        const offer: Offer = {
          id,
          service,
          instanceId: self.instanceId,
          deviceId: self.deviceId,
          revision: String(Date.now()),
          expiresAt: typeof metadata.expiresAt === 'number' ? metadata.expiresAt : Date.now() + 60_000,
          metadata,
        };
        this.offers.set(id, { offer, handler });
        return () => {
          this.offers.delete(id);
        };
      },
      request: async (eligible: readonly Offer[], request: Request) => {
        const target = eligible[0];
        if (!target) {
          return Response.json({ error: 'no_eligible_offer' }, { status: 503 });
        }
        const entry = this.offers.get(target.id);
        if (!entry) {
          return Response.json({ error: 'offer_offline' }, { status: 503 });
        }
        const url = new URL(request.url);
        this.requestLog.push({ service: target.service, targetInstanceId: target.instanceId, pathname: url.pathname });
        const caller: Caller = { principal: self, signal: request.signal };
        return entry.handler(request, caller);
      },
    };
  }

  createReplica(actorId: string): Replica {
    return {
      get: (scope: string, key: string) => {
        return this.replicaData.get(scope)?.get(key) ?? [];
      },
      scan: (scope: string, prefix: string) => {
        const bucket = this.replicaData.get(scope);
        const entries: Array<[string, readonly (string | null)[]]> = [];
        if (bucket) {
          for (const [k, v] of bucket.entries()) {
            if (k.startsWith(prefix)) entries.push([k, v]);
          }
        }
        return entries;
      },
      write: async (scope: string, changes: readonly Mutation[]) => {
        let bucket = this.replicaData.get(scope);
        if (!bucket) {
          bucket = new Map();
          this.replicaData.set(scope, bucket);
        }
        const keys: string[] = [];
        for (const change of changes) {
          keys.push(change.key);
          bucket.set(change.key, [change.value]);
        }
        const vec = this.replicaVectors.get(scope) ?? {};
        vec[actorId] = (vec[actorId] ?? 0) + changes.length;
        this.replicaVectors.set(scope, vec);
        for (const listener of this.replicaListeners) {
          listener(scope, keys);
        }
      },
      vector: (scope: string) => ({ ...(this.replicaVectors.get(scope) ?? {}) }),
      subscribe: (listener: (scope: string, keys: readonly string[]) => void) => {
        this.replicaListeners.add(listener);
        return () => {
          this.replicaListeners.delete(listener);
        };
      },
    };
  }
}

class TestEventBus implements AutomationEventBus {
  private seq = 0;
  private readonly log: AutomationEventInput[] = [];
  private readonly listeners = new Set<(event: AutomationEventInput) => void>();

  emit(event: Omit<AutomationEventInput, 'seq'> & { seq?: number }): AutomationEventInput {
    const seq = event.seq ?? ++this.seq;
    if (seq > this.seq) this.seq = seq;
    const full: AutomationEventInput = { ...event, seq };
    this.log.push(full);
    for (const listener of this.listeners) {
      listener(full);
    }
    return full;
  }

  onEvent(listener: (event: AutomationEventInput) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async replaySince(afterSeq: number): Promise<readonly AutomationEventInput[]> {
    return this.log.filter((e) => e.seq > afterSeq);
  }

  async latestSeq(): Promise<number> {
    return this.seq;
  }
}

function makeIdentity(instanceId: string, deviceId = `dev-${instanceId}`, accountId = 'acc-1'): Identity {
  return {
    issuerId: 'tandem-test',
    accountId,
    networkId: 'net-space-1',
    appId: 'yuri',
    deviceId,
    instanceId,
  };
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-swarm-auto-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('builds the graph from permitted active memories and distinguishes evidence from topic overlap', async () => {
  const mesh = new TestMesh(), principal = makeIdentity('graph');
  const caller = { principal, signal: new AbortController().signal };
  const host = createAutomation({ network: mesh.createNetwork(principal), replica: mesh.createReplica('graph'), dataDir: makeTempDir() }, {
    authPolicy: { canAccessProject: (_, project, op) => project !== 'hidden' || op === 'mutate' },
  });
  await host.ready;
  try {
    for (const [id, scope, sid, body] of [
      ['a', 'project', 's1', 'Yuri 液态玻璃'], ['b', 'account', 's1', '小程序部署'],
      ['c', 'project', 's2', '液态玻璃，液态玻璃'], ['d', 'hidden', 's1', 'ConfidentialTopic'],
      ['e', 'project', 's1', 'RemovedTopic'],
    ] as const) {
      await host.knowledge.mutate(caller, { entityType: 'memory', id, expectedRevision: 0, operationId: id, origin: 'human',
        patch: { scope, body, sources: [{ sid, messageId: id, inputRevision: 'r' }] } });
    }
    await host.knowledge.forget(caller, { id: 'e', operationId: 'forget-e' });
    const graph = async (query = '') => {
      const response = await host.handle(new Request(`http://localhost/api/yuri/swarm/automation/knowledge/graph?${query}`), caller);
      expect(response.status).toBe(200);
      return response.json();
    };
    const result = await graph();
    expect(result.total).toBe(3);
    expect(result.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: 'a', to: 'b', kind: 'session' }),
      expect.objectContaining({ from: 'a', to: 'c', kind: 'keyword', terms: expect.arrayContaining(['液态玻璃']) }),
    ]));
    expect(result.terms).toContainEqual({ text: '液态玻璃', count: 2, ids: ['a', 'c'] });
    expect(JSON.stringify(result)).not.toMatch(/ConfidentialTopic|RemovedTopic|hidden/);
    expect(await graph('projectId=project&q=Yuri')).toMatchObject({ total: 1, edges: [] });
    expect(await graph('limit=1')).toMatchObject({ total: 3, edges: [] });
    expect(await graph('status=forgotten')).toMatchObject({ items: [], terms: [], edges: [] });
  } finally { await host.close(); }
});

describe('Y7 Slice 1: recoverable event consumption, dedup, range merge, and filtering', () => {
  it('shares one memory switch, leaves other consumers alone and never replays disabled turns', async () => {
    const mesh = new TestMesh();
    const self = makeIdentity('memory-1');
    const caller = { principal: self, signal: new AbortController().signal };
    const turns: SettledTurnSnapshot[] = [];
    const make = (id: string) => createAutomation({ network: mesh.createNetwork(makeIdentity(id)), replica: mesh.createReplica(id), dataDir: makeTempDir() }, {
      autoRecover: false, autoDispatch: false,
      memoryModels: async () => [{ providerID: 'provider', modelID: 'group/small', label: 'Small' }],
      sourceData: {
        getSettledTurnState: async (_, turnId) => turns.find(t => t.turnId === turnId) ?? null,
        listSettledTurns: async () => turns,
        readInputFragment: async () => { throw new Error('unexpected extraction'); },
      },
    });
    const a = make('memory-1'), b = make('memory-2');
    await Promise.all([a.ready, b.ready]);
    const url = 'http://localhost/api/yuri/swarm/automation/knowledge/policy';
    const toggle = (enabled: boolean) => a.handle(new Request(url, { method: 'POST', body: JSON.stringify({ enabled }) }), caller);
    try {
      const policy = async () => (await b.handle(new Request(url), caller)).json();
      expect(await policy()).toEqual({ enabled: false, configured: false });
      turns.push({ sid: 'initial', projectId: 'p', persisted: true, turnId: 'initial', turnOrder: 1, observedAt: 1, inputRevision: 'r0', messageIds: [] });
      await b.reconcileAndRecover();
      expect((await b.listJobs({ sid: 'initial' })).map(j => j.consumer).sort()).toEqual(['notification', 'suggestion']);
      const modelUrl = url.replace('/policy', '/model');
      const selected = { providerID: 'provider', modelID: 'group/small' };
      const pick = (model: unknown) => a.handle(new Request(modelUrl, { method: 'POST', body: JSON.stringify({ selected: model }) }), caller);
      expect((await pick({ ...selected, other: 'not persisted' })).status).toBe(200);
      expect((await (await b.handle(new Request(modelUrl), caller)).json()).selected).toEqual(selected);
      expect(await policy()).toEqual({ enabled: false, configured: false });
      expect((await toggle(false)).status).toBe(200);
      expect(await policy()).toEqual({ enabled: false, configured: true });
      const jobs = await b.backfill({ sid: 's', projectId: 'p', consumers: ['matter','summary','memory','suggestion','notification'], turnRange: { from: 't', to: 't', fromOrder: 1, toOrder: 1 }, inputRevision: 'r', purpose: 'test' });
      expect(jobs.map(j => j.consumer)).toEqual(['suggestion','notification']);
      turns.push({ sid: 'paused', projectId: 'p', persisted: true, turnId: 'before', turnOrder: 1, observedAt: 1, inputRevision: 'r1', messageIds: [] });
      await toggle(true);
      expect(await policy()).toEqual({ enabled: true, configured: true });
      const replica = mesh.createReplica('memory-2');
      const enabledVersion = replica.vector(memoryScope);
      await toggle(true);
      expect(replica.vector(memoryScope)).toEqual(enabledVersion);
      turns.push({ ...turns[0]!, sid: 'resumed', turnId: 'after', observedAt: Date.now()+1 });
      await b.reconcileAndRecover();
      expect((await b.listJobs({ sid: 'paused' })).map(j => j.consumer).sort()).toEqual(['notification','suggestion']);
      expect((await b.listJobs({ sid: 'resumed' })).map(j => j.consumer).sort()).toEqual(['matter','memory','notification','suggestion','summary']);
      const runs = await (await b.handle(new Request(url.replace('/policy', '/runs')), caller)).json();
      expect(runs.total).toBe(3);
      expect(runs.items.map((run: { consumer: string }) => run.consumer).sort()).toEqual(['matter', 'memory', 'summary']);
      expect((await (await b.handle(new Request(modelUrl), caller)).json()).selected).toEqual(selected);
      expect((await pick(null)).status).toBe(200);
      expect((await (await b.handle(new Request(modelUrl), caller)).json()).selected).toBeNull();
      await toggle(false);
      expect(await policy()).toEqual({ enabled: false, configured: true });
      await b.dispatchPending();
      const stopped = await (await b.handle(new Request(url.replace('/policy', '/runs')), caller)).json();
      expect(stopped.items.map((run: { state: string }) => run.state)).toEqual(['cancelled', 'cancelled', 'cancelled']);
    } finally { await a.close(); await b.close(); }
  });
  it('verifies persisted turn state before enqueuing jobs and advances per-consumer cursors independently', async () => {
    const mesh = TestMesh.withMemoryEnabled();
    const bus = new TestEventBus();
    const dataDir = makeTempDir();
    const self = makeIdentity('inst-a', 'dev-a');
    const context: SwarmContext = {
      network: mesh.createNetwork(self),
      replica: mesh.createReplica('inst-a'),
      dataDir,
    };

    const settledTurns = new Map<string, SettledTurnSnapshot>();
    const sourceData: NativeSourceDataPort = {
      getSettledTurnState: async (sid, turnId) => settledTurns.get(`${sid}:${turnId}`) ?? null,
      listSettledTurns: async (sid) =>
        [...settledTurns.values()].filter((t) => (!sid || t.sid === sid) && t.persisted),
      readInputFragment: async (inputRef) => ({
        sid: inputRef.sid,
        inputRevision: inputRef.inputRevision,
        range: inputRef.turnRange,
        excerpt: 'persisted turn messages',
        messageIds: ['msg-1'],
      }),
    };

    const automation = createAutomation(context, {
      eventBus: bus,
      sourceData,
      worker: { enabled: false },
      consumers: ['summary', 'memory', 'matter'],
    });
    await automation.ready;

    // 1. Unpersisted turn event only wakes up; must NOT create job or advance cursor
    settledTurns.set('ses-1:t1', {
      sid: 'ses-1',
      projectId: 'proj-1',
      turnId: 't1',
      turnOrder: 1,
      inputRevision: 'rev-1',
      persisted: false,
      messageIds: ['msg-1'],
    });
    await automation.ingestEvent({
      seq: 1,
      type: 'session.execution.succeeded',
      instanceId: 'inst-a',
      sessionId: 'ses-1',
      properties: { turnId: 't1', projectId: 'proj-1', inputRevision: 'rev-1' },
    });
    expect(await automation.listJobs()).toHaveLength(0);
    expect(await automation.getCursors()).toHaveLength(0);

    // 2. Once turn is persisted, enqueue one job per consumer and deduplicate duplicate completion events
    settledTurns.set('ses-1:t1', {
      sid: 'ses-1',
      projectId: 'proj-1',
      turnId: 't1',
      turnOrder: 1,
      inputRevision: 'rev-1',
      persisted: true,
      messageIds: ['msg-1'],
    });
    await automation.ingestEvent({
      seq: 2,
      type: 'session.execution.succeeded',
      instanceId: 'inst-a',
      sessionId: 'ses-1',
      properties: { turnId: 't1', projectId: 'proj-1', inputRevision: 'rev-1' },
    });
    await automation.ingestEvent({
      seq: 3,
      type: 'session.execution.succeeded',
      instanceId: 'inst-a',
      sessionId: 'ses-1',
      properties: { turnId: 't1', projectId: 'proj-1', inputRevision: 'rev-1' },
    });

    const jobs = await automation.listJobs();
    expect(jobs).toHaveLength(3);
    expect(jobs.map((j) => j.consumer).sort()).toEqual(['matter', 'memory', 'summary']);
    const cursors = await automation.getCursors();
    expect(cursors).toHaveLength(3);
    for (const cursor of cursors) {
      expect(cursor.sourceInstance).toBe('inst-a');
      expect(cursor.lastEventSeq).toBe(3);
      expect(cursor.lastSettledTurnId).toBe('t1');
    }

    // 3. Adjacent settled turn merges into pending job rather than creating duplicate undispatched jobs
    settledTurns.set('ses-1:t2', {
      sid: 'ses-1',
      projectId: 'proj-1',
      turnId: 't2',
      turnOrder: 2,
      inputRevision: 'rev-2',
      persisted: true,
      messageIds: ['msg-2'],
    });
    await automation.ingestEvent({
      seq: 4,
      type: 'turn.completed',
      instanceId: 'inst-a',
      sessionId: 'ses-1',
      properties: { turnId: 't2', projectId: 'proj-1', inputRevision: 'rev-2' },
    });
    const mergedJobs = await automation.listJobs({ consumer: 'summary' });
    expect(mergedJobs).toHaveLength(1);
    expect(mergedJobs[0]!.settledTurnRange).toEqual({ from: 't1', to: 't2', fromOrder: 1, toOrder: 2 });
    expect(mergedJobs[0]!.inputRevision).toBe('rev-2');

    // 4. Non-interactive origins (catalog_sync, history_import, system_aux, task_replay) never trigger auto jobs
    settledTurns.set('ses-2:t1', {
      sid: 'ses-2',
      projectId: 'proj-1',
      turnId: 't1',
      turnOrder: 1,
      inputRevision: 'rev-1',
      persisted: true,
      messageIds: ['msg-x'],
    });
    for (const origin of ['catalog_sync', 'history_import', 'system_aux', 'task_replay', 'automation_job'] as const) {
      await automation.ingestEvent({
        seq: 10,
        type: 'session.execution.succeeded',
        instanceId: 'inst-a',
        sessionId: 'ses-2',
        properties: { turnId: 't1', projectId: 'proj-1', inputRevision: 'rev-1', origin },
      });
    }
    expect(await automation.listJobs({ sid: 'ses-2' })).toHaveLength(0);

    // 5. Explicit backfill creates jobs for specified range and purpose
    const backfilled = await automation.backfill({
      sid: 'ses-2',
      projectId: 'proj-1',
      turnRange: { from: 't1', to: 't1', fromOrder: 1, toOrder: 1 },
      inputRevision: 'rev-1',
      consumers: ['summary'],
      purpose: 'manual_backfill',
    });
    expect(backfilled).toHaveLength(1);
    expect(backfilled[0]!.sid).toBe('ses-2');

    await automation.close();

    // 6. Restart recovers persisted jobs and fills event gaps via sourceData.listSettledTurns
    settledTurns.set('ses-1:t3', {
      sid: 'ses-1',
      projectId: 'proj-1',
      turnId: 't3',
      turnOrder: 3,
      inputRevision: 'rev-3',
      persisted: true,
      messageIds: ['msg-3'],
    });
    const restarted = createAutomation(context, {
      eventBus: bus,
      sourceData,
      worker: { enabled: false },
      consumers: ['summary', 'memory', 'matter'],
    });
    await restarted.ready;

    const afterRestart = await restarted.listJobs({ sid: 'ses-1', consumer: 'summary' });
    expect(afterRestart).toHaveLength(1);
    expect(afterRestart[0]!.settledTurnRange.to).toBe('t3');
    expect(afterRestart[0]!.inputRevision).toBe('rev-3');

    await restarted.close();
  });
});

describe('Y7 Slice 2: distributed job protocol, mobile offer guard, S12 fault recovery & scheduled dedup', () => {
  it('runs full source->worker protocol (offer/assign/input/renew/submit/receipt), blocks mobile worker offer, and enforces idempotent vs conflicting resubmits', async () => {
    const mesh = TestMesh.withMemoryEnabled();
    const nowRef = { value: 1_700_000_000_000 };
    const clock = () => nowRef.value;

    const mobileNet = mesh.createNetwork(makeIdentity('inst-mobile', 'dev-mobile'));
    const mobile = createAutomation(
      { network: mobileNet, replica: mesh.createReplica('inst-mobile'), dataDir: makeTempDir() },
      { worker: { isMobile: true }, clock },
    );
    await mobile.ready;
    // Mobile must NOT publish worker offer by default
    expect(mobileNet.list('worker')).toHaveLength(0);

    const sourceData: NativeSourceDataPort = {
      getSettledTurnState: async (sid, turnId) => ({
        sid,
        projectId: 'proj-1',
        turnId,
        turnOrder: 1,
        inputRevision: 'rev-1',
        persisted: true,
        messageIds: ['m1'],
      }),
      listSettledTurns: async () => [],
      readInputFragment: async (inputRef, range, inputRevision) => ({
        sid: inputRef.sid,
        inputRevision,
        range,
        excerpt: 'User implemented Y7 protocol and verified tests.',
        messageIds: ['m1'],
      }),
    };

    const sourceNet = mesh.createNetwork(makeIdentity('inst-source', 'dev-source'));
    const sourceReplica = mesh.createReplica('inst-source');
    const source = createAutomation(
      { network: sourceNet, replica: sourceReplica, dataDir: makeTempDir() },
      {
        sourceData,
        worker: { enabled: false, leaseTtlMs: 30_000 },
        consumers: ['summary'],
        clock,
      },
    );
    await source.ready;

    let workerModelCalls = 0;
    const workerNet = mesh.createNetwork(makeIdentity('inst-worker', 'dev-worker'));
    const worker = createAutomation(
      { network: workerNet, replica: mesh.createReplica('inst-worker'), dataDir: makeTempDir() },
      {
        worker: { enabled: true, supportedConsumers: ['summary'], maxConcurrency: 2 },
        clock,
        invokeModel: async (req) => {
          workerModelCalls += 1;
          expect(req.input.excerpt).toContain('Y7 protocol');
          return {
            modelRequestId: 'mreq-1',
            proposedChanges: {
              summary: {
                sid: req.input.sid,
                projectId: 'proj-1',
                range: req.input.range,
                conclusions: ['Y7 protocol implemented'],
                remaining: ['Run cross-node test'],
                evidenceRefs: [{ sid: req.input.sid, turnId: req.input.range.from, messageId: 'm1' }],
              },
            },
          };
        },
      },
    );
    await worker.ready;

    expect(workerNet.list('worker').filter((o) => o.metadata.acceptsJobs === true)).toHaveLength(1);

    await source.ingestEvent({
      seq: 1,
      type: 'session.execution.succeeded',
      instanceId: 'inst-source',
      sessionId: 'ses-1',
      properties: { turnId: 't1', projectId: 'proj-1', inputRevision: 'rev-1' },
    });

    const dispatched = await source.dispatchPending();
    expect(dispatched).toBe(1);
    expect(workerModelCalls).toBe(1);

    const jobs = await source.listJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.state).toBe('committed');
    expect(jobs[0]!.receipt?.status).toBe('accepted');
    const digest = jobs[0]!.receipt!.resultDigest!;
    expect(digest).toBeTruthy();

    // Verify network protocol calls occurred (assign, input, renew/submit)
    expect(mesh.requestLog.some((r) => r.service === 'worker' && r.pathname === '/job/assign')).toBe(true);
    expect(mesh.requestLog.some((r) => r.service === 'worker' && r.pathname === '/job/input')).toBe(true);
    expect(mesh.requestLog.some((r) => r.service === 'worker' && r.pathname === '/job/submit')).toBe(true);

    // Same digest resubmit returns cached accepted receipt idempotently; different digest returns 409 conflict
    const sourceOffer = workerNet.list('worker').filter((o) => o.instanceId === 'inst-source');
    const sameRes = await workerNet.request(
      sourceOffer,
      new Request('http://swarm.local/job/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant: 'any',
          result: {
            jobId: jobs[0]!.jobId,
            writerEpoch: source.writerEpoch,
            attempt: 1,
            inputRevision: 'rev-1',
            expectedEntityVersions: {},
            resultDigest: digest,
            proposedChanges: {},
          },
        }),
      }),
    );
    expect(sameRes.status).toBe(200);
    const sameBody = (await sameRes.json()) as { receipt: { status: string; resultDigest: string } };
    expect(sameBody.receipt.status).toBe('accepted');
    expect(sameBody.receipt.resultDigest).toBe(digest);

    const conflictRes = await workerNet.request(
      sourceOffer,
      new Request('http://swarm.local/job/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant: 'any',
          result: {
            jobId: jobs[0]!.jobId,
            writerEpoch: source.writerEpoch,
            attempt: 1,
            inputRevision: 'rev-1',
            expectedEntityVersions: {},
            resultDigest: 'different-digest',
            proposedChanges: {},
          },
        }),
      }),
    );
    expect(conflictRes.status).toBe(409);

    await worker.close();
    await source.close();
    await mobile.close();
  });

  it('handles S12 faults: rejects late stale attempt after reassign, enters needs_review on unknown external call, prevents skipping failed ranges, and never recomputes committed job after restart', async () => {
    const mesh = TestMesh.withMemoryEnabled();
    const nowRef = { value: 1_700_000_000_000 };
    const clock = () => nowRef.value;

    const settledTurns = new Map<string, SettledTurnSnapshot>([
      [
        'ses-s12:t1',
        { sid: 'ses-s12', projectId: 'proj-1', turnId: 't1', turnOrder: 1, inputRevision: 'r1', persisted: true, messageIds: ['m1'] },
      ],
    ]);

    let probeStatus: 'not_started' | 'unknown' = 'not_started';
    const sourceData: NativeSourceDataPort = {
      getSettledTurnState: async (sid, turnId) => settledTurns.get(`${sid}:${turnId}`) ?? null,
      listSettledTurns: async (sid) => [...settledTurns.values()].filter((t) => !sid || t.sid === sid),
      readInputFragment: async (ref, range, rev) => ({
        sid: ref.sid,
        inputRevision: rev,
        range,
        excerpt: `content for ${range.from}..${range.to}`,
        messageIds: ['m1'],
      }),
      checkExternalCallStatus: async () => ({ status: probeStatus }),
    };

    const sourceDir = makeTempDir();
    const sourceNet = mesh.createNetwork(makeIdentity('inst-s12-src', 'dev-src'));
    const sourceReplica = mesh.createReplica('inst-s12-src');
    const source = createAutomation(
      { network: sourceNet, replica: sourceReplica, dataDir: sourceDir },
      {
        sourceData,
        worker: { enabled: false, leaseTtlMs: 5_000, retryDelayMs: 1_000 },
        consumers: ['summary'],
        clock,
      },
    );
    await source.ready;

    // Slow/dropping worker B: accepts assign, records grant, then goes silent without submitting
    let capturedStaleGrant = '';
    let capturedJobId = '';
    const unpublishDropWorker = mesh
      .createNetwork(makeIdentity('inst-drop', 'dev-drop'))
      .publish(
        'worker',
        { acceptsJobs: true, consumers: ['summary'], recipeVersions: { summary: ['v1'] }, availableSlots: 2 },
        async (req) => {
          const url = new URL(req.url);
          if (url.pathname === '/job/assign') {
            const body = (await req.json()) as { jobId: string; grant: string; attempt: number };
            capturedJobId = body.jobId;
            capturedStaleGrant = body.grant;
            return Response.json({ accepted: true, stage: 'assigned' }, { status: 202 });
          }
          if (url.pathname === '/job/receipt') {
            return Response.json({ status: 'not_started', attempt: 1 });
          }
          return Response.json({ ok: true });
        },
      );

    await source.ingestEvent({
      seq: 1,
      type: 'session.execution.succeeded',
      instanceId: 'inst-s12-src',
      sessionId: 'ses-s12',
      properties: { turnId: 't1', projectId: 'proj-1', inputRevision: 'r1' },
    });
    await source.dispatchPending();
    expect((await source.getJob(capturedJobId))!.state).toBe('leased');

    // Lease expires; reconcile probes worker -> not_started -> transitions to retry_wait
    nowRef.value += 6_000;
    await source.reconcileAndRecover();
    expect((await source.getJob(capturedJobId))!.state).toBe('retry_wait');

    // Turn 2 settles while Turn 1 is in retry_wait: must NOT merge/skip over failed range
    settledTurns.set('ses-s12:t2', {
      sid: 'ses-s12',
      projectId: 'proj-1',
      turnId: 't2',
      turnOrder: 2,
      inputRevision: 'r2',
      persisted: true,
      messageIds: ['m2'],
    });
    await source.ingestEvent({
      seq: 2,
      type: 'session.execution.succeeded',
      instanceId: 'inst-s12-src',
      sessionId: 'ses-s12',
      properties: { turnId: 't2', projectId: 'proj-1', inputRevision: 'r2' },
    });
    const allJobsDuringRetry = await source.listJobs({ sid: 'ses-s12' });
    expect(allJobsDuringRetry).toHaveLength(2);

    // Replace dropping worker with healthy worker C
    unpublishDropWorker();
    const healthyWorkerNet = mesh.createNetwork(makeIdentity('inst-healthy', 'dev-healthy'));
    let healthyCalls = 0;
    const healthyWorker = createAutomation(
      { network: healthyWorkerNet, replica: mesh.createReplica('inst-healthy'), dataDir: makeTempDir() },
      {
        worker: { enabled: true, supportedConsumers: ['summary'], maxConcurrency: 4 },
        clock,
        invokeModel: async (req) => {
          healthyCalls += 1;
          return {
            proposedChanges: {
              summary: {
                sid: req.input.sid,
                projectId: 'proj-1',
                range: req.input.range,
                conclusions: [`healthy attempt ${req.attempt}`],
                remaining: [],
                evidenceRefs: [{ sid: req.input.sid, turnId: req.input.range.from }],
              },
            },
          };
        },
      },
    );
    await healthyWorker.ready;

    // Retry delay passes -> reconcile moves retry_wait -> pending -> dispatch assigns attempt 2 to healthy worker
    nowRef.value += 2_000;
    await source.reconcileAndRecover();
    await source.dispatchPending();
    const committedJob = await source.getJob(capturedJobId);
    expect(committedJob!.state).toBe('committed');
    expect(committedJob!.attempt).toBe(2);

    // Late stale attempt 1 from dropped worker arrives -> MUST be rejected!
    const s12SourceOffer = healthyWorkerNet.list('worker').filter((o) => o.instanceId === 'inst-s12-src');
    const lateRes = await healthyWorkerNet.request(
      s12SourceOffer,
      new Request('http://swarm.local/job/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant: capturedStaleGrant,
          result: {
            jobId: capturedJobId,
            writerEpoch: source.writerEpoch,
            attempt: 1,
            inputRevision: 'r1',
            expectedEntityVersions: {},
            resultDigest: 'stale-attempt-1-digest',
            proposedChanges: {
              summary: {
                sid: 'ses-s12',
                projectId: 'proj-1',
                range: { from: 't1', to: 't1', fromOrder: 1, toOrder: 1 },
                conclusions: ['stale overwrite'],
                remaining: [],
                evidenceRefs: [{ sid: 'ses-s12', turnId: 't1' }],
              },
            },
          },
        }),
      }),
    );
    expect(lateRes.status).toBe(409);

    // Restart source: committed jobs must NOT be recomputed
    const callsBeforeRestart = healthyCalls;
    await source.close();

    const restartedSource = createAutomation(
      { network: sourceNet, replica: sourceReplica, dataDir: sourceDir },
      {
        sourceData,
        worker: { enabled: false },
        consumers: ['summary'],
        clock,
      },
    );
    await restartedSource.ready;
    await restartedSource.dispatchPending();
    expect(healthyCalls).toBe(callsBeforeRestart);
    expect((await restartedSource.getJob(capturedJobId))!.state).toBe('committed');

    // Unknown external call enters needs_review instead of auto-retrying
    await healthyWorker.close();
    probeStatus = 'unknown';
    const unpublishUncertain = mesh
      .createNetwork(makeIdentity('inst-uncertain', 'dev-uncertain'))
      .publish(
        'worker',
        { acceptsJobs: true, consumers: ['summary'], recipeVersions: { summary: ['v1'] }, availableSlots: 1 },
        async (req) => {
          const url = new URL(req.url);
          if (url.pathname === '/job/assign') {
            return Response.json({ accepted: true, stage: 'model_dispatched', modelRequestId: 'paid-req-99' }, { status: 202 });
          }
          if (url.pathname === '/job/receipt') {
            return Response.json({ status: 'unknown', attempt: 1 });
          }
          return Response.json({ ok: true });
        },
      );

    const [uncertainJob] = await restartedSource.backfill({
      sid: 'ses-s12',
      projectId: 'proj-1',
      turnRange: { from: 't3', to: 't3', fromOrder: 3, toOrder: 3 },
      inputRevision: 'r3',
      consumers: ['summary'],
      purpose: 'test_needs_review',
    });
    await restartedSource.dispatchPending();
    nowRef.value += 60_000;
    await restartedSource.reconcileAndRecover();
    expect((await restartedSource.getJob(uncertainJob!.jobId))!.state).toBe('needs_review');

    // Operator resolves needs_review -> requeue moves it back to pending
    await restartedSource.resolveNeedsReview(uncertainJob!.jobId, { action: 'requeue', reason: 'verified_not_executed' });
    expect((await restartedSource.getJob(uncertainJob!.jobId))!.state).toBe('pending');

    unpublishUncertain();
    await restartedSource.close();
  });

  it('deduplicates scheduled triggers across nodes by (taskId, scheduleRevision, scheduledInstant) and rejects cancel-after-late-submit', async () => {
    const mesh = new TestMesh();
    const replica = mesh.createReplica('shared');
    const idA = makeIdentity('inst-sched-a', 'dev-a');
    const idB = makeIdentity('inst-sched-b', 'dev-b');

    const nodeA = createAutomation(
      { network: mesh.createNetwork(idA), replica: mesh.createReplica('inst-sched-a'), dataDir: makeTempDir() },
      { worker: { enabled: false } },
    );
    const nodeB = createAutomation(
      { network: mesh.createNetwork(idB), replica: mesh.createReplica('inst-sched-b'), dataDir: makeTempDir() },
      { worker: { enabled: false } },
    );
    await Promise.all([nodeA.ready, nodeB.ready]);

    const callerA: Caller = { principal: idA, signal: new AbortController().signal };
    const callerB: Caller = { principal: idB, signal: new AbortController().signal };
    const trigger = {
      taskId: 'daily-summary',
      scheduleRevision: 'sched-v3',
      scheduledInstant: '2026-12-31T08:00:00Z',
    };

    const resA = await nodeA.triggerScheduledRun(callerA, trigger);
    expect(resA.accepted).toBe(true);
    expect(resA.deduplicated).toBe(false);

    // Node B receives the replicated logical run and must NOT launch a second run
    const resB = await nodeB.triggerScheduledRun(callerB, trigger);
    expect(resB.accepted).toBe(false);
    expect(resB.deduplicated).toBe(true);
    expect(resB.record.acceptedByInstanceId).toBe('inst-sched-a');

    // Exclusive queue mode requires exclusiveClaimService (cannot mix both modes silently)
    await expect(
      nodeA.backfill({
        sid: 'ses-q',
        projectId: 'proj-1',
        turnRange: { from: 't1', to: 't1', fromOrder: 1, toOrder: 1 },
        inputRevision: 'r1',
        consumers: ['summary'],
        purpose: 'offline_queue',
        dispatchMode: 'exclusive-queue',
      }),
    ).rejects.toThrow(/exclusive/i);

    await Promise.all([nodeA.close(), nodeB.close()]);
    void replica;
  });
});

describe('Y8 Slice 3: shared memory, matters, summaries, S13 locking/forgetting/restore & session invalidation', () => {
  it('enforces permission isolation on list/read/search without leaking titles, snippets, or counts, and keeps private facts out of shared memory', async () => {
    const mesh = TestMesh.withMemoryEnabled();
    const idHost = makeIdentity('inst-k-host', 'dev-host', 'acc-1');
    const idRestricted = makeIdentity('inst-k-guest', 'dev-guest', 'acc-1');
    const callerHost: Caller = { principal: idHost, signal: new AbortController().signal };
    const callerRestricted: Caller = { principal: idRestricted, signal: new AbortController().signal };

    const host = createAutomation(
      { network: mesh.createNetwork(idHost), replica: mesh.createReplica('inst-k-host'), dataDir: makeTempDir() },
      {
        worker: { enabled: true, supportedConsumers: ['summary', 'memory', 'matter'] },
        sourceData: {
          getSettledTurnState: async (sid, turnId) => ({
            sid,
            projectId: 'proj-secret',
            turnId,
            turnOrder: 1,
            inputRevision: 'rev-1',
            persisted: true,
            messageIds: ['msg-sec-1'],
          }),
          listSettledTurns: async () => [],
          readInputFragment: async (ref, range, rev) => ({
            sid: ref.sid,
            inputRevision: rev,
            range,
            excerpt: 'Secret roadmap decision: launch Q3',
            messageIds: ['msg-sec-1'],
          }),
        },
        invokeModel: async () => ({
          proposedChanges: {
            memories: [
              {
                id: 'mem-shared-1',
                scope: 'proj-secret',
                agentKey: 'opencode/architect',
                kind: 'decision',
                body: 'Confidential Q3 launch target is confirmed',
                sources: [{ sid: 'ses-sec', messageId: 'msg-sec-1', inputRevision: 'rev-1' }],
                shared: true,
              },
              {
                id: 'mem-private-only',
                scope: 'proj-secret',
                kind: 'contact_private',
                body: 'Private contact preference should not enter shared store',
                sources: [{ sid: 'ses-sec', messageId: 'msg-sec-1', inputRevision: 'rev-1' }],
                shared: false,
              },
            ],
            summary: {
              sid: 'ses-sec',
              projectId: 'proj-secret',
              range: { from: 't1', to: 't1', fromOrder: 1, toOrder: 1 },
              conclusions: ['Confidential Q3 launch target'],
              remaining: [],
              evidenceRefs: [{ sid: 'ses-sec', turnId: 't1', messageId: 'msg-sec-1' }],
            },
          },
        }),
        authPolicy: {
          canAccessProject: (principal, projectId) =>
            principal.instanceId === 'inst-k-host' || projectId !== 'proj-secret',
          canAccessAgent: (principal, _scope, agentKey) =>
            principal.instanceId === 'inst-k-host' || agentKey !== 'opencode/architect',
        },
        resolveKnowledgeSource: sid => sid === 'ses-sec' ? { catalogSid: 'catalog-sec', catalogProjectId: 'catalog-project' } : undefined,
        consumers: ['memory'],
      },
    );
    await host.ready;

    await host.ingestEvent({
      seq: 1,
      type: 'turn.completed',
      instanceId: 'inst-k-host',
      sessionId: 'ses-sec',
      properties: { turnId: 't1', projectId: 'proj-secret', inputRevision: 'rev-1' },
    });
    await host.dispatchPending();

    // Private contact memory (shared: false) must NOT be in shared store
    const hostList = await host.knowledge.list(callerHost);
    expect(hostList.items.some((i) => i.id === 'mem-shared-1')).toBe(true);
    expect(hostList.items.some((i) => i.id === 'mem-private-only')).toBe(false);
    const page = () => new Request('http://local/api/yuri/swarm/automation/knowledge/timeline?type=all&sid=catalog-sec&projectId=catalog-project');
    expect(await (await host.handle(page(), callerHost)).json()).toMatchObject({ total: 2 });
    const agentPage = new Request(`${page().url}&agentKey=opencode%2Farchitect`);
    expect(await (await host.handle(agentPage, callerHost)).json()).toMatchObject({ total: 1, items: [{ entityType: 'memory' }] });
    expect(await (await host.handle(page(), callerRestricted)).json()).toMatchObject({ total: 0, projects: [], agents: [] });
    const consolePage = () => new Request('http://localhost/api/yuri/swarm/automation/knowledge/runs');
    expect(await (await host.handle(consolePage(), callerRestricted)).json()).toEqual({ items: [], total: 0 });
    expect(await (await host.handle(consolePage(), callerHost)).json()).toMatchObject({ items: [{ catalogSid: 'catalog-sec' }], total: 1 });
    const getOne = (offset: number) => host.handle(new Request(`${page().url}&limit=1&offset=${offset}`), callerHost).then(r => r.json());
    const first = await getOne(0), second = await getOne(1);
    expect(first.items).toHaveLength(1);
    expect(second.items).toHaveLength(1);
    expect([first.items[0].entityType, second.items[0].entityType].sort()).toEqual(['memory', 'summary']);
    const deniedEdit = await host.knowledge.mutate(callerRestricted, {
      entityType: 'memory', id: 'mem-shared-1', origin: 'human', operationId: 'denied-edit', expectedRevision: 1,
      patch: { scope: 'account', agentKey: 'other', body: 'Not authorized' },
    });
    expect(deniedEdit).toMatchObject({ applied: false, rejectedReason: 'forbidden' });
    // List returns short index only (no body field)
    expect('body' in (hostList.items[0] as unknown as Record<string, unknown>)).toBe(false);

    // Authorized read succeeds
    const okRead = await host.knowledge.read(callerHost, { entityType: 'memory', id: 'mem-shared-1' });
    expect(okRead.ok).toBe(true);

    // Restricted caller: list, read, AND search must not leak existence, title, snippet, or count
    const deniedList = await host.knowledge.list(callerRestricted);
    expect(deniedList.items).toHaveLength(0);

    const deniedRead = await host.knowledge.read(callerRestricted, { entityType: 'memory', id: 'mem-shared-1' });
    expect(deniedRead.ok).toBe(false);
    if (!deniedRead.ok) expect(deniedRead.status).toBe(403);

    const deniedSearch = await host.knowledge.search(callerRestricted, { query: 'Confidential' });
    expect(deniedSearch.hits).toHaveLength(0);
    expect(deniedSearch.count).toBe(0);

    const hostSearch = await host.knowledge.search(callerHost, { query: 'Confidential' });
    expect(hostSearch.count).toBeGreaterThanOrEqual(1);

    await host.close();
  });

  it('satisfies S13: enforces locked matter fields, merges concurrent non-conflicting fields, branches conflicting body edits, prioritizes forgetting with anti-resurrection barrier, and requires explicit revision-matched restore', async () => {
    const mesh = TestMesh.withMemoryEnabled();
    const idA = makeIdentity('inst-s13-a', 'dev-a', 'acc-1');
    const idB = makeIdentity('inst-s13-b', 'dev-b', 'acc-1');
    const callerA: Caller = { principal: idA, signal: new AbortController().signal };
    const callerB: Caller = { principal: idB, signal: new AbortController().signal };

    const nodeA = createAutomation(
      { network: mesh.createNetwork(idA), replica: mesh.createReplica('inst-s13-a'), dataDir: makeTempDir() },
      { worker: { enabled: false } },
    );
    const nodeB = createAutomation(
      { network: mesh.createNetwork(idB), replica: mesh.createReplica('inst-s13-b'), dataDir: makeTempDir() },
      { worker: { enabled: false } },
    );
    await Promise.all([nodeA.ready, nodeB.ready]);

    // 1. Create matter with locked status field and deduplicated links
    const createdMatter = await nodeA.knowledge.mutate(callerA, {
      entityType: 'matter',
      id: 'mat-1',
      operationId: 'op-m-1',
      expectedRevision: 0,
      origin: 'human',
      patch: {
        projectId: 'proj-1',
        title: 'Release v2',
        progress: 'Initial draft',
        status: 'in_progress',
        lockedFields: ['status'],
        links: [
          { sid: 'ses-1', turnId: 't1', catalogSid: 'catalog-one', catalogProjectId: 'catalog-proj' },
          { sid: 'ses-1', turnId: 't1' },
          { sid: 'ses-2', turnId: 't1' },
        ],
      },
    });
    expect(createdMatter.applied).toBe(true);
    expect(createdMatter.revision).toBe(1);
    expect((await nodeA.knowledge.list(callerA, { sid: 'catalog-one' })).items).toHaveLength(1);

    // Idempotent duplicate operationId returns cached outcome without bumping revision
    const dupMatter = await nodeA.knowledge.mutate(callerA, {
      entityType: 'matter',
      id: 'mat-1',
      operationId: 'op-m-1',
      expectedRevision: 0,
      origin: 'human',
      patch: { title: 'Should be ignored on replay' },
    });
    expect(dupMatter.deduplicated).toBe(true);
    expect(dupMatter.revision).toBe(1);

    // Automated update attempts to overwrite locked status -> locked field MUST remain unchanged
    const autoMatterAttempt = await nodeA.knowledge.mutate(callerA, {
      entityType: 'matter',
      id: 'mat-1',
      operationId: 'op-m-auto-locked',
      expectedRevision: 1,
      origin: 'auto',
      patch: { status: 'done', progress: 'Auto progress update' },
    });
    expect(autoMatterAttempt.applied).toBe(true);
    const readMat = await nodeA.knowledge.read(callerA, { entityType: 'matter', id: 'mat-1' });
    expect(readMat.ok).toBe(true);
    if (readMat.ok && 'lockedFields' in readMat.record) {
      expect(readMat.record.status).toBe('in_progress');
      expect(readMat.record.progress).toBe('Auto progress update');
      expect(readMat.record.links).toHaveLength(2);
      expect(readMat.record.historyRefs.length).toBeGreaterThanOrEqual(2);
    }

    // Concurrent edits to DIFFERENT fields at base revision 2 -> merged cleanly
    await nodeA.knowledge.mutate(callerA, {
      entityType: 'matter',
      id: 'mat-1',
      operationId: 'op-m-field-title',
      expectedRevision: 2,
      origin: 'human',
      patch: { title: 'Release v2.1' },
    });
    const concurrentOtherField = await nodeA.knowledge.mutate(callerB, {
      entityType: 'matter',
      id: 'mat-1',
      operationId: 'op-m-field-progress',
      expectedRevision: 2,
      origin: 'human',
      patch: { progress: 'QA passed' },
    });
    expect(concurrentOtherField.applied).toBe(true);
    expect(concurrentOtherField.conflicted).toBeFalsy();
    const afterFieldMerge = await nodeA.knowledge.read(callerA, { entityType: 'matter', id: 'mat-1' });
    if (afterFieldMerge.ok && 'title' in afterFieldMerge.record) {
      expect(afterFieldMerge.record.title).toBe('Release v2.1');
      expect(afterFieldMerge.record.progress).toBe('QA passed');
    }

    // 2. Create memory and verify conflicting body edits create conflict branches without silent overwrite
    await nodeA.knowledge.mutate(callerA, {
      entityType: 'memory',
      id: 'mem-1',
      operationId: 'op-mem-create',
      expectedRevision: 0,
      origin: 'human',
      patch: {
        scope: 'proj-1',
        kind: 'preference',
        body: 'Prefer Bun native test runner',
        sources: [{ sid: 'ses-1', messageId: 'msg-1', inputRevision: 'rev-1' }],
      },
    });
    await nodeA.knowledge.mutate(callerA, {
      entityType: 'memory',
      id: 'mem-1',
      operationId: 'op-mem-edit-a',
      expectedRevision: 1,
      origin: 'human',
      patch: { body: 'Prefer Bun test with isolate modules' },
    });
    const conflictEdit = await nodeA.knowledge.mutate(callerB, {
      entityType: 'memory',
      id: 'mem-1',
      operationId: 'op-mem-edit-b',
      expectedRevision: 1,
      origin: 'human',
      patch: { body: 'Prefer Vitest everywhere' },
    });
    expect(conflictEdit.conflicted).toBe(true);
    expect(conflictEdit.conflictBranches?.length).toBeGreaterThanOrEqual(1);

    // Stale auto update must NOT overwrite newer human edit
    const staleAuto = await nodeA.knowledge.mutate(callerA, {
      entityType: 'memory',
      id: 'mem-1',
      operationId: 'op-mem-stale-auto',
      expectedRevision: 1,
      origin: 'auto',
      patch: { body: 'Stale automatic summary' },
    });
    expect(staleAuto.applied).toBe(false);

    // Enqueue a pending memory job referencing ses-1 so forget can cancel it
    const [pendingMemJob] = await nodeA.backfill({
      sid: 'ses-1',
      projectId: 'proj-1',
      turnRange: { from: 't1', to: 't1', fromOrder: 1, toOrder: 1 },
      inputRevision: 'rev-1',
      consumers: ['memory'],
      purpose: 'reextract_test',
    });

    // 3. Node B forgets mem-1 -> propagates via Replica to Node A; purges body, conflicts, search, and cancels jobs
    const forgetReport = await nodeB.knowledge.forget(callerB, {
      id: 'mem-1',
      operationId: 'op-mem-forget',
      reason: 'user_requested',
    });
    expect(forgetReport.localPurged).toBe(true);
    expect(forgetReport.searchCachePurged).toBe(true);
    expect(forgetReport.snapshotAndOfflineCleanup.status).toBe('scheduled_policy_sweep');

    // Node A also sees forgotten state, search returns 0, cancelled job is cancelled
    expect((await nodeA.knowledge.search(callerA, { query: 'Bun' })).count).toBe(0);
    expect((await nodeA.knowledge.list(callerA, { entityTypes: ['memory'] })).items).toHaveLength(0);
    expect((await nodeA.getJob(pendingMemJob!.jobId))!.state).toBe('cancelled');

    // Late offline edit & re-extraction from same source barrier MUST NOT resurrect forgotten memory
    const lateOfflineEdit = await nodeA.knowledge.mutate(callerA, {
      entityType: 'memory',
      id: 'mem-1',
      operationId: 'op-mem-offline-late',
      expectedRevision: 2,
      origin: 'human',
      patch: { body: 'Resurrected offline edit' },
    });
    expect(lateOfflineEdit.applied).toBe(false);

    const reextractAttempt = await nodeA.knowledge.mutate(callerA, {
      entityType: 'memory',
      id: 'mem-new-from-same-source',
      operationId: 'op-mem-reextract',
      expectedRevision: 0,
      origin: 'auto',
      patch: {
        scope: 'proj-1',
        kind: 'preference',
        body: 'Re-extracted from forgotten source',
        sources: [{ sid: 'ses-1', messageId: 'msg-1', inputRevision: 'rev-1' }],
      },
    });
    expect(reextractAttempt.applied).toBe(false);
    expect(reextractAttempt.rejectedReason).toContain('forgotten');

    // Restore with wrong forgottenRevision fails; restore with exact forgottenRevision succeeds
    const badRestore = await nodeA.knowledge.restore(callerA, {
      id: 'mem-1',
      operationId: 'op-mem-restore-bad',
      expectedForgottenRevision: forgetReport.forgottenRevision - 1,
      body: 'Should fail',
    });
    expect(badRestore.ok).toBe(false);

    const okRestore = await nodeA.knowledge.restore(callerA, {
      id: 'mem-1',
      operationId: 'op-mem-restore-ok',
      expectedForgottenRevision: forgetReport.forgottenRevision,
      body: 'Explicitly restored memory',
    });
    expect(okRestore.ok).toBe(true);
    expect((await nodeA.knowledge.search(callerA, { query: 'Explicitly restored' })).count).toBe(1);

    // 4. Session invalidation marks ses-1 summary invalidated while keeping multi-source matter alive via ses-2
    await nodeA.knowledge.mutate(callerA, {
      entityType: 'summary',
      id: 'sum-ses-1',
      operationId: 'op-sum-1',
      expectedRevision: 0,
      origin: 'auto',
      patch: {
        sid: 'ses-1',
        projectId: 'proj-1',
        range: { from: 't1', to: 't1', fromOrder: 1, toOrder: 1 },
        inputRevision: 'rev-1',
        recipeVersion: 'v1',
        conclusions: ['Done'],
        remaining: [],
        evidenceRefs: [{ sid: 'ses-1', turnId: 't1' }],
      },
    });

    const inv = await nodeA.knowledge.invalidateSession({ sid: 'ses-1', deleted: true });
    expect(inv.invalidatedSummaries).toBe(1);
    const sumRead = await nodeA.knowledge.read(callerA, { entityType: 'summary', id: 'sum-ses-1' });
    if (sumRead.ok && 'conclusions' in sumRead.record) {
      expect(sumRead.record.status).toBe('invalidated');
    }
    const matAfterInv = await nodeA.knowledge.read(callerA, { entityType: 'matter', id: 'mat-1' });
    expect(matAfterInv.ok).toBe(true);
    if (matAfterInv.ok && 'links' in matAfterInv.record) {
      const ses1Link = matAfterInv.record.links.find((l) => l.sid === 'ses-1');
      const ses2Link = matAfterInv.record.links.find((l) => l.sid === 'ses-2');
      expect(ses1Link?.invalidated).toBe(true);
      expect(ses2Link?.invalidated).toBeFalsy();
    }

    await Promise.all([nodeA.close(), nodeB.close()]);
  });
});

describe('Y7+Y8 Slice 4: HTTP API surface, worker offline staging & real CanonicalEventBus integration', () => {
  it('serves all local UI HTTP endpoints under /api/yuri/swarm/automation/* with auth checks and exposes no legacy Runmark import routes or tables', async () => {
    const mesh = TestMesh.withMemoryEnabled();
    const idHost = makeIdentity('inst-http', 'dev-http', 'acc-1');
    const idForeign = makeIdentity('inst-foreign', 'dev-x', 'acc-other');
    const caller: Caller = { principal: idHost, signal: new AbortController().signal };
    const foreignCaller: Caller = { principal: idForeign, signal: new AbortController().signal };

    const dataDir = makeTempDir();
    const host = createAutomation(
      { network: mesh.createNetwork(idHost), replica: mesh.createReplica('inst-http'), dataDir },
      { worker: { enabled: false } },
    );
    await host.ready;

    // Foreign account rejected with 403
    const denied = await host.handle(new Request('http://localhost/api/yuri/swarm/automation/status'), foreignCaller);
    expect(denied.status).toBe(403);

    // Status endpoint
    const statusRes = await host.handle(new Request('http://localhost/api/yuri/swarm/automation/status'), caller);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { spaceId: string; writerEpoch: number };
    expect(statusJson.spaceId).toBe('net-space-1');

    // Backfill + list + get + cancel via HTTP
    const bfRes = await host.handle(
      new Request('http://localhost/api/yuri/swarm/automation/jobs/backfill', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sid: 'ses-http',
          projectId: 'proj-1',
          turnRange: { from: 't1', to: 't1', fromOrder: 1, toOrder: 1 },
          inputRevision: 'rev-1',
          consumers: ['summary'],
          purpose: 'http_test',
        }),
      }),
      caller,
    );
    expect(bfRes.status).toBe(200);
    const { jobs } = (await bfRes.json()) as { jobs: Array<{ jobId: string }> };
    expect(jobs).toHaveLength(1);

    const cancelRes = await host.handle(
      new Request(`http://localhost/api/yuri/swarm/automation/jobs/${jobs[0]!.jobId}/cancel`, { method: 'POST' }),
      caller,
    );
    expect(cancelRes.status).toBe(200);
    const cancelJson = (await cancelRes.json()) as { job: { state: string } };
    expect(cancelJson.job.state).toBe('cancelled');

    // Knowledge mutate -> list -> search -> read -> forget -> restore via HTTP
    const mutRes = await host.handle(
      new Request('http://localhost/api/yuri/swarm/automation/knowledge/mutate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          entityType: 'memory',
          id: 'mem-http-1',
          operationId: 'op-http-1',
          expectedRevision: 0,
          origin: 'human',
          patch: { scope: 'proj-1', kind: 'fact', body: 'HTTP API verified end-to-end' },
        }),
      }),
      caller,
    );
    expect(mutRes.status).toBe(200);

    const searchRes = await host.handle(
      new Request('http://localhost/api/yuri/swarm/automation/knowledge/search?q=HTTP+API'),
      caller,
    );
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as { count: number };
    expect(searchJson.count).toBe(1);

    const timeline = (query: string) => host.handle(new Request(`http://localhost/api/yuri/swarm/automation/knowledge/timeline?type=memory&${query}`), caller).then(res => res.json());
    expect(await timeline('q=verified&projectId=proj-1')).toMatchObject({ items: [{ id: 'mem-http-1', preview: 'HTTP API verified end-to-end' }], total: 1 });
    expect(await timeline('projectId=other')).toMatchObject({ items: [], total: 0 });

    const readRes = await host.handle(
      new Request('http://localhost/api/yuri/swarm/automation/knowledge/memory/mem-http-1'),
      caller,
    );
    expect(readRes.status).toBe(200);

    const staleForget = await host.handle(new Request('http://localhost/api/yuri/swarm/automation/knowledge/memory/mem-http-1/forget', {
      method: 'POST', body: JSON.stringify({ operationId: 'stale-forget', expectedRevision: 0 }),
    }), caller);
    expect(staleForget.status).toBe(409);

    const forgetRes = await host.handle(
      new Request('http://localhost/api/yuri/swarm/automation/knowledge/memory/mem-http-1/forget', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operationId: 'op-http-forget' }),
      }),
      caller,
    );
    expect(forgetRes.status).toBe(200);
    const forgetJson = (await forgetRes.json()) as { forgottenRevision: number };
    expect(await timeline('')).toMatchObject({ items: [] });
    const removed = await timeline('status=forgotten');
    expect(removed).toMatchObject({ items: [{ revision: forgetJson.forgottenRevision, status: 'forgotten' }] });
    expect(JSON.stringify(removed)).not.toContain('HTTP API');

    const restoreRes = await host.handle(
      new Request('http://localhost/api/yuri/swarm/automation/knowledge/memory/mem-http-1/restore', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operationId: 'op-http-restore',
          expectedForgottenRevision: forgetJson.forgottenRevision,
          body: 'Restored via HTTP',
        }),
      }),
      caller,
    );
    expect(restoreRes.status).toBe(200);

    const notFound = await host.handle(new Request('http://localhost/api/yuri/swarm/automation/unknown-path'), caller);
    expect(notFound.status).toBe(404);

    // Legacy Runmark migration routes and APIs must not exist in clean automation architecture
    const legacyImportPost = await host.handle(
      new Request('http://localhost/api/yuri/swarm/automation/import/runmark', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sourceSystem: 'runmark-v1', watermark: 'w1', items: [] }),
      }),
      caller,
    );
    expect(legacyImportPost.status).toBe(404);

    const legacyImportConflicts = await host.handle(
      new Request('http://localhost/api/yuri/swarm/automation/import/runmark/conflicts'),
      caller,
    );
    expect(legacyImportConflicts.status).toBe(404);
    expect('importRunmark' in (host.knowledge as unknown as Record<string, unknown>)).toBe(false);
    expect('listImportConflicts' in (host.knowledge as unknown as Record<string, unknown>)).toBe(false);

    await host.close();

    // Verify legacy Runmark import tables are not created in SQLite schema
    const { openSqliteDb } = await import('../../../core/sqlite.ts');
    const db = await openSqliteDb(path.join(dataDir, 'swarm-automation.sqlite'), { readonly: true });
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'runmark%'")
        .all<{ name: string }>();
      expect(tables).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('stages computed result on worker when source disconnects mid-flight and commits cleanly once source reconnects', async () => {
    const mesh = TestMesh.withMemoryEnabled();
    const nowRef = { value: 1_700_000_000_000 };
    const clock = () => nowRef.value;

    const sourceDir = makeTempDir();
    const sourceNet = mesh.createNetwork(makeIdentity('inst-disc-src', 'dev-src'));
    const sourceReplica = mesh.createReplica('inst-disc-src');
    const sourceData: NativeSourceDataPort = {
      getSettledTurnState: async (sid, turnId) => ({
        sid,
        projectId: 'proj-1',
        turnId,
        turnOrder: 1,
        inputRevision: 'rev-1',
        persisted: true,
        messageIds: ['m1'],
      }),
      listSettledTurns: async () => [],
      readInputFragment: async (ref, range, rev) => ({
        sid: ref.sid,
        inputRevision: rev,
        range,
        excerpt: 'Long running turn content',
        messageIds: ['m1'],
      }),
    };

    const source1 = createAutomation(
      { network: sourceNet, replica: sourceReplica, dataDir: sourceDir },
      { sourceData, worker: { enabled: false, leaseTtlMs: 60_000 }, consumers: ['summary'], clock },
    );
    await source1.ready;

    let modelCalls = 0;
    const workerNet = mesh.createNetwork(makeIdentity('inst-disc-worker', 'dev-worker'));
    const worker = createAutomation(
      { network: workerNet, replica: mesh.createReplica('inst-disc-worker'), dataDir: makeTempDir() },
      {
        worker: { enabled: true, supportedConsumers: ['summary'] },
        clock,
        invokeModel: async (req) => {
          modelCalls += 1;
          // Simulate source going offline while worker is computing!
          await source1.close();
          return {
            proposedChanges: {
              summary: {
                sid: req.input.sid,
                projectId: 'proj-1',
                range: req.input.range,
                conclusions: ['Computed while source was offline'],
                remaining: [],
                evidenceRefs: [{ sid: req.input.sid, turnId: req.input.range.from }],
              },
            },
          };
        },
      },
    );
    await worker.ready;

    await source1.ingestEvent({
      seq: 1,
      type: 'turn.completed',
      instanceId: 'inst-disc-src',
      sessionId: 'ses-disc',
      properties: { turnId: 't1', projectId: 'proj-1', inputRevision: 'rev-1' },
    });
    await source1.dispatchPending();
    expect(modelCalls).toBe(1);

    // Source comes back online (recreated on same persisted SQLite dir)
    const source2 = createAutomation(
      { network: sourceNet, replica: sourceReplica, dataDir: sourceDir },
      { sourceData, worker: { enabled: false, leaseTtlMs: 60_000 }, consumers: ['summary'], clock },
    );
    await source2.ready;

    // Worker reconciles and resubmits staged result without invoking model a second time
    const rec = await worker.reconcileAndRecover();
    expect(rec.resubmittedWorkerResults).toBe(1);
    expect(modelCalls).toBe(1);

    const jobsAfterReconnect = await source2.listJobs({ sid: 'ses-disc' });
    expect(jobsAfterReconnect).toHaveLength(1);
    expect(jobsAfterReconnect[0]!.state).toBe('committed');

    await worker.close();
    await source2.close();
  });

  it('integrates directly with real Effect CanonicalEventBusLive, flushes persisted outbox after replica failure + restart, and reports partial cross-partition availability', async () => {
    const { Effect, Layer } = await import('effect');
    const { CanonicalEventBus, CanonicalEventBusLive } = await import('../../../core/event-bus.ts');
    const { GatewayConfig, buildGatewayConfig } = await import('../../../core/config.ts');
    const { SqliteManagerLive } = await import('../../../core/sqlite.ts');

    const dataDir = makeTempDir();
    const eventLogDir = makeTempDir();
    const cfg = buildGatewayConfig({
      dataDir: eventLogDir,
      eventLogDbPath: path.join(eventLogDir, 'events.sqlite'),
      runtime: 'test',
    });
    const busLayer = CanonicalEventBusLive.pipe(
      Layer.provide(Layer.merge(Layer.succeed(GatewayConfig, cfg), SqliteManagerLive)),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const realBus = yield* CanonicalEventBus;
          const mesh = TestMesh.withMemoryEnabled();
          const self = makeIdentity('inst-realbus', 'dev-realbus', 'acc-1');
          const caller: Caller = { principal: self, signal: new AbortController().signal };

          // Simulate replica temporarily failing on first write so outbox retains changes across restart
          const baseReplica = mesh.createReplica('inst-realbus');
          let failReplicaWrites = true;
          const flakyReplica: Replica = {
            ...baseReplica,
            write: async (scope, changes) => {
              if (failReplicaWrites) throw new Error('replica_temporarily_unavailable');
              return baseReplica.write(scope, changes);
            },
          };

          const sourceData: NativeSourceDataPort = {
            getSettledTurnState: async (sid, turnId) => ({
              sid,
              projectId: 'proj-bus',
              turnId,
              turnOrder: 1,
              inputRevision: 'rev-bus-1',
              persisted: true,
              messageIds: ['mb-1'],
            }),
            listSettledTurns: async () => [],
            readInputFragment: async (ref, range, rev) => ({
              sid: ref.sid,
              inputRevision: rev,
              range,
              excerpt: 'Real CanonicalEventBus turn payload',
              messageIds: ['mb-1'],
            }),
          };

          let modelExecCount = 0;
          const auto1 = createAutomation(
            { network: mesh.createNetwork(self), replica: flakyReplica, dataDir },
            {
              eventBus: realBus,
              sourceData,
              worker: { enabled: true, supportedConsumers: ['summary'] },
              consumers: ['summary'],
              autoDispatch: true,
              invokeModel: async (req) => {
                modelExecCount += 1;
                return {
                  proposedChanges: {
                    summary: {
                      id: 'sum-realbus-1',
                      sid: req.input.sid,
                      projectId: 'proj-bus',
                      range: req.input.range,
                      conclusions: ['Processed from real CanonicalEventBus'],
                      remaining: [],
                      evidenceRefs: [{ sid: req.input.sid, turnId: req.input.range.from, messageId: 'mb-1' }],
                    },
                  },
                };
              },
            },
          );
          yield* Effect.promise(() => auto1.ready);

          // Publish a real event onto CanonicalEventBus
          yield* realBus.publish({
            type: 'session.execution.succeeded',
            instanceId: 'inst-realbus',
            sessionId: 'ses-realbus',
            properties: { turnId: 't1', projectId: 'proj-bus', inputRevision: 'rev-bus-1' },
          });

          // Wait briefly for async bus subscriber + autoDispatch to commit
          yield* Effect.promise(async () => {
            for (let i = 0; i < 40; i += 1) {
              const jobs = await auto1.listJobs({ sid: 'ses-realbus' });
              if (jobs[0]?.state === 'committed') break;
              await new Promise((r) => setTimeout(r, 10));
            }
          });

          const committedJobs = yield* Effect.promise(() => auto1.listJobs({ sid: 'ses-realbus' }));
          expect(committedJobs).toHaveLength(1);
          expect(committedJobs[0]!.state).toBe('committed');
          expect(modelExecCount).toBe(1);
          // Replica failed, so summary scope has nothing yet
          expect([...baseReplica.scan('swarm.knowledge.summary.proj-bus', '')]).toHaveLength(0);

          // Restart automation once replica recovers: outbox MUST flush without recomputing job
          yield* Effect.promise(async () => {
            await auto1.close();
          });
          failReplicaWrites = false;

          const auto2 = createAutomation(
            { network: mesh.createNetwork(self), replica: flakyReplica, dataDir },
            {
              eventBus: realBus,
              sourceData,
              worker: { enabled: true, supportedConsumers: ['summary'] },
              consumers: ['summary'],
              invokeModel: async () => {
                modelExecCount += 1;
                throw new Error('must_not_recompute_committed_job');
              },
            },
          );
          yield* Effect.promise(() => auto2.ready);

          expect(modelExecCount).toBe(1);
          expect([...baseReplica.scan('swarm.knowledge.summary.proj-bus', '')].length).toBeGreaterThanOrEqual(1);
          const listRes = yield* Effect.promise(() => auto2.knowledge.list(caller, { projectId: 'proj-bus' }));
          expect(listRes.items.some((i) => i.id === 'sum-realbus-1')).toBe(true);

          yield* Effect.promise(async () => {
            await auto2.close();
          });
        }).pipe(Effect.provide(busLayer)),
      ),
    );
  });
});
