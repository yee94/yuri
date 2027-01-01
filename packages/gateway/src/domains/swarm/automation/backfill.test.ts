import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionUpstreamService } from '../../sessions/shared.ts';
import type { GatewayLlmDelegate } from '../../llm/index.ts';
import { createSmallModelService } from '../../ops/small-model.ts';
import type {
  Caller,
  Handler,
  Identity,
  InputFragment,
  MemoryBackfillBatch,
  ModelInvokeRequest,
  Mutation,
  NativeSourceDataPort,
  Network,
  Offer,
  Replica,
  SettledTurnSnapshot,
  SourceSessionPageItem,
} from './contracts.ts';
import { createAutomation, createGatewayAutomation } from './index.ts';
import { DAY_MS } from './memory-policy.ts';

class TestMesh {
  private readonly offers = new Map<string, { offer: Offer; handler: Handler }>();
  private readonly replicaData = new Map<string, Map<string, (string | null)[]>>();
  private readonly replicaVectors = new Map<string, Record<string, number>>();
  private readonly replicaListeners = new Set<(scope: string, keys: readonly string[]) => void>();

  createNetwork(self: Identity): Network {
    return {
      self,
      list: (service) => {
        const out: Offer[] = [];
        for (const e of this.offers.values()) {
          if (e.offer.service === service) out.push(e.offer);
        }
        return out;
      },
      publish: (service, metadata, handler) => {
        const id = `${service}:${self.instanceId}`;
        const offer: Offer = {
          id,
          service,
          instanceId: self.instanceId,
          deviceId: self.deviceId,
          revision: String(Date.now()),
          expiresAt: typeof metadata.expiresAt === 'number' ? metadata.expiresAt : Date.now() + 3_600_000,
          metadata,
        };
        this.offers.set(id, { offer, handler });
        return () => {
          this.offers.delete(id);
        };
      },
      request: async (eligible, request) => {
        const target = eligible[0];
        if (!target) return Response.json({ error: 'no_eligible_offer' }, { status: 503 });
        const entry = this.offers.get(target.id);
        if (!entry) return Response.json({ error: 'offer_offline' }, { status: 503 });
        return entry.handler(request, { principal: self, signal: request.signal });
      },
    };
  }

  createReplica(actorId: string): Replica {
    return {
      get: (scope, key) => this.replicaData.get(scope)?.get(key) ?? [],
      scan: (scope, prefix) => {
        const bucket = this.replicaData.get(scope);
        const out: Array<[string, readonly (string | null)[]]> = [];
        if (bucket) {
          for (const [k, v] of bucket.entries()) {
            if (k.startsWith(prefix)) out.push([k, v]);
          }
        }
        return out;
      },
      write: async (scope, changes: readonly Mutation[]) => {
        let bucket = this.replicaData.get(scope);
        if (!bucket) {
          bucket = new Map();
          this.replicaData.set(scope, bucket);
        }
        const keys: string[] = [];
        for (const c of changes) {
          keys.push(c.key);
          bucket.set(c.key, [c.value]);
        }
        const vec = this.replicaVectors.get(scope) ?? {};
        vec[actorId] = (vec[actorId] ?? 0) + changes.length;
        this.replicaVectors.set(scope, vec);
        for (const l of this.replicaListeners) l(scope, keys);
      },
      vector: (scope) => ({ ...(this.replicaVectors.get(scope) ?? {}) }),
      subscribe: (listener) => {
        this.replicaListeners.add(listener);
        return () => {
          this.replicaListeners.delete(listener);
        };
      },
    };
  }
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-swarm-backfill-'));
  tempDirs.push(dir);
  return dir;
}

function makeIdentity(instanceId: string, deviceId = `dev-${instanceId}`, accountId = 'acc-1'): Identity {
  return {
    issuerId: 'tandem-test',
    accountId,
    networkId: 'net-1',
    appId: 'yuri',
    deviceId,
    instanceId,
  };
}

function makeCaller(principal: Identity): Caller {
  return { principal, signal: new AbortController().signal };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Swarm Automation Knowledge Initialize & Historical Backfill', () => {
  it('validates input, enforces caller authorization, preserves idempotency, and leaves policy endpoint untouched', async () => {
    const mesh = new TestMesh();
    const idA = makeIdentity('inst-val-a', 'dev-a');
    const idForeign = makeIdentity('inst-val-x', 'dev-x', 'acc-other');
    const callerA = makeCaller(idA);
    const callerForeign = makeCaller(idForeign);
    let modelCalls = 0;

    const node = createAutomation(
      { network: mesh.createNetwork(idA), replica: mesh.createReplica('inst-val-a'), dataDir: makeTempDir() },
      {
        autoRecover: false,
        autoDispatch: true,
        consumers: ['memory'],
        memoryModels: async () => [{ providerID: 'openai', modelID: 'gpt-4.1-mini', label: 'GPT-4.1 Mini' }],
        invokeModel: async () => {
          modelCalls += 1;
          return { proposedChanges: {} };
        },
        sourceData: {
          getSettledTurnState: async () => null,
          listSettledTurns: async () => [],
          listSourceSessionsPage: async () => ({ sessions: [], nextCursor: null }),
          listSessionTurnsPage: async () => ({ turns: [], nextCursor: null }),
          readInputFragment: async () => null,
        },
      },
    );
    await node.ready;

    const req = (sub: string, init?: RequestInit, caller = callerA) =>
      node.handle(new Request(`http://localhost/api/yuri/swarm/automation/knowledge/${sub}`, init), caller);

    try {
      // Invalid days / model / requestId must fail with 400 and NEVER write policy
      expect((await req('initialize', { method: 'POST', body: JSON.stringify({ days: 15, selected: null, requestId: 'r1' }) })).status).toBe(400);
      expect((await req('initialize', { method: 'POST', body: JSON.stringify({ days: 30, selected: { providerID: 'openai', modelID: 'unknown' }, requestId: 'r2' }) })).status).toBe(400);
      expect((await req('initialize', { method: 'POST', body: JSON.stringify({ days: 30, selected: null, requestId: '   ' }) })).status).toBe(400);
      expect(await (await req('policy')).json()).toEqual({ enabled: false, configured: false });
      expect(await (await req('backfills')).json()).toEqual({ batches: [] });

      // Cross-account caller rejected across HTTP and AutomationFeature methods
      expect((await req('initialize', { method: 'POST', body: JSON.stringify({ days: 0, selected: null, requestId: 'r-for' }) }, callerForeign)).status).toBe(403);
      expect((await req('backfills', undefined, callerForeign)).status).toBe(403);
      expect((await req('backfills/bf-1/pause', { method: 'POST' }, callerForeign)).status).toBe(403);
      await expect(node.listBackfills(callerForeign)).rejects.toThrow(/forbidden/);
      await expect(node.commandBackfill(callerForeign, 'bf-1', 'pause')).rejects.toThrow(/forbidden/);

      // days: 0 enables policy and saves selected model, creates NO historical batch
      const okInit = await req('initialize', {
        method: 'POST',
        body: JSON.stringify({ days: 0, selected: { providerID: 'openai', modelID: 'gpt-4.1-mini' }, requestId: 'init-zero' }),
      });
      expect(okInit.status).toBe(200);
      expect(await okInit.json()).toEqual({ enabled: true, configured: true });
      expect(await (await req('policy')).json()).toEqual({ enabled: true, configured: true });
      expect((await (await req('model')).json()).selected).toEqual({ providerID: 'openai', modelID: 'gpt-4.1-mini' });
      expect(await (await req('backfills')).json()).toEqual({ batches: [] });
      expect(modelCalls).toBe(0);

      // Idempotent retry with same requestId and payload
      const replay = await req('initialize', {
        method: 'POST',
        body: JSON.stringify({ days: 0, selected: { providerID: 'openai', modelID: 'gpt-4.1-mini' }, requestId: 'init-zero' }),
      });
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({ enabled: true, configured: true });

      // Conflicting payload with same requestId -> 409
      const conflict = await req('initialize', {
        method: 'POST',
        body: JSON.stringify({ days: 30, selected: null, requestId: 'init-zero' }),
      });
      expect(conflict.status).toBe(409);

      // Existing simple toggle endpoint still works identically
      const off = await req('policy', { method: 'POST', body: JSON.stringify({ enabled: false }) });
      expect(off.status).toBe(200);
      expect(await off.json()).toEqual({ enabled: false, configured: true });
    } finally {
      await node.close();
    }
  });

  it('keeps backfill local to the initialized host and never auto-spawns batches on peers synced via Folio', async () => {
    const mesh = new TestMesh();
    const now = 1_750_000_000_000;
    const idA = makeIdentity('inst-local-a', 'dev-a');
    const idB = makeIdentity('inst-peer-b', 'dev-b');
    const callerA = makeCaller(idA);
    const callerB = makeCaller(idB);
    let peerBModelCalls = 0;

    const makeSource = (sid: string): NativeSourceDataPort => {
      const turn: SettledTurnSnapshot = {
        sid,
        projectId: 'proj-1',
        turnId: `t-${sid}`,
        turnOrder: 1,
        observedAt: now - 2 * DAY_MS,
        inputRevision: `rev-${sid}`,
        persisted: true,
        messageIds: [`m-${sid}`],
      };
      return {
        getSettledTurnState: async (s, t) => (s === sid && t === turn.turnId ? turn : null),
        listSettledTurns: async () => [turn],
        listSourceSessionsPage: async () => ({
          sessions: [{ sid, projectId: 'proj-1', updatedAt: turn.observedAt, createdAt: turn.observedAt }],
          nextCursor: null,
        }),
        listSessionTurnsPage: async ({ sid: s }) => ({ turns: s === sid ? [turn] : [], nextCursor: null }),
        readInputFragment: async (ref, range, rev): Promise<InputFragment> => ({
          sid: ref.sid,
          inputRevision: rev,
          range,
          excerpt: `excerpt ${ref.sid}`,
          messageIds: [`m-${ref.sid}`],
          metadata: { projectId: ref.projectId },
        }),
      };
    };

    const nodeA = createAutomation(
      { network: mesh.createNetwork(idA), replica: mesh.createReplica('inst-local-a'), dataDir: makeTempDir() },
      {
        clock: () => now,
        autoRecover: false,
        autoDispatch: true,
        consumers: ['memory'],
        sourceData: makeSource('ses-a'),
        invokeModel: async () => ({ proposedChanges: {} }),
      },
    );
    const nodeB = createAutomation(
      { network: mesh.createNetwork(idB), replica: mesh.createReplica('inst-peer-b'), dataDir: makeTempDir() },
      {
        clock: () => now,
        autoRecover: false,
        autoDispatch: true,
        consumers: ['memory'],
        sourceData: makeSource('ses-b'),
        invokeModel: async () => {
          peerBModelCalls += 1;
          return { proposedChanges: {} };
        },
      },
    );
    await Promise.all([nodeA.ready, nodeB.ready]);

    try {
      await nodeA.initializeKnowledge(callerA, { days: 30, selected: null, requestId: 'init-local-only' });
      await waitFor(async () => {
        const list = await nodeA.listBackfills(callerA);
        return list.length === 1 && list[0]!.state === 'completed';
      });
      const listA = await nodeA.listBackfills(callerA);
      expect(listA[0]).toMatchObject({ days: 30, state: 'completed', completed: 1, total: 1 });

      // Peer B sees enabled policy via Folio sync, but MUST NOT auto-spawn a backfill batch
      const peerPolicy = await (
        await nodeB.handle(new Request('http://localhost/api/yuri/swarm/automation/knowledge/policy'), callerB)
      ).json();
      expect(peerPolicy).toEqual({ enabled: true, configured: true });
      expect(await nodeB.listBackfills(callerB)).toEqual([]);
      expect(peerBModelCalls).toBe(0);
    } finally {
      await nodeA.close();
      await nodeB.close();
    }
  });

  it('satisfies B03: paginates >50 sessions, omits total until manifest is finalized, honors [cutoff-days, cutoff) boundaries, filters unauthorized/aux/sync origins, and makes zero calls on empty range', async () => {
    const mesh = new TestMesh();
    const cutoff = 1_760_000_000_000;
    const id = makeIdentity('inst-b03', 'dev-b03');
    const caller = makeCaller(id);

    // 55 valid sessions in [cutoff - 30d, cutoff) + boundary & excluded cases
    const allSessions: SourceSessionPageItem[] = [];
    const turnsBySid = new Map<string, SettledTurnSnapshot[]>();

    for (let i = 0; i < 55; i += 1) {
      const sid = `ses-valid-${String(i).padStart(2, '0')}`;
      // Exact left boundary for i=54: cutoff - 30d; recent for i=0: cutoff - 1000
      const observedAt = i === 54 ? cutoff - 30 * DAY_MS : cutoff - (i + 1) * 60_000;
      allSessions.push({ sid, projectId: 'proj-allowed', updatedAt: observedAt, createdAt: observedAt - 1000 });
      turnsBySid.set(sid, [{
        sid,
        projectId: 'proj-allowed',
        turnId: `turn-${sid}`,
        turnOrder: 1,
        observedAt,
        inputRevision: `rev-${sid}`,
        persisted: true,
        messageIds: [`msg-${sid}`],
      }]);
    }
    // Right boundary: observedAt === cutoff -> excluded from historical backfill
    allSessions.push({ sid: 'ses-at-cutoff', projectId: 'proj-allowed', updatedAt: cutoff, createdAt: cutoff - 5000 });
    turnsBySid.set('ses-at-cutoff', [{
      sid: 'ses-at-cutoff',
      projectId: 'proj-allowed',
      turnId: 'turn-cutoff',
      turnOrder: 1,
      observedAt: cutoff,
      inputRevision: 'rev-cutoff',
      persisted: true,
      messageIds: ['msg-cutoff'],
    }]);
    // Too old: cutoff - 30d - 1ms -> excluded
    allSessions.push({ sid: 'ses-too-old', projectId: 'proj-allowed', updatedAt: cutoff - 30 * DAY_MS - 1, createdAt: cutoff - 31 * DAY_MS });
    turnsBySid.set('ses-too-old', [{
      sid: 'ses-too-old',
      projectId: 'proj-allowed',
      turnId: 'turn-old',
      turnOrder: 1,
      observedAt: cutoff - 30 * DAY_MS - 1,
      inputRevision: 'rev-old',
      persisted: true,
      messageIds: ['msg-old'],
    }]);
    // Auxiliary, sync origin, unauthorized project
    allSessions.push({ sid: 'ses-aux', projectId: 'proj-allowed', updatedAt: cutoff - DAY_MS, isAuxiliary: true });
    allSessions.push({ sid: 'ses-sync', projectId: 'proj-allowed', updatedAt: cutoff - DAY_MS, origin: 'catalog_sync' });
    allSessions.push({ sid: 'ses-denied', projectId: 'proj-secret', updatedAt: cutoff - DAY_MS });
    turnsBySid.set('ses-denied', [{
      sid: 'ses-denied',
      projectId: 'proj-secret',
      turnId: 'turn-denied',
      turnOrder: 1,
      observedAt: cutoff - DAY_MS,
      inputRevision: 'rev-denied',
      persisted: true,
      messageIds: ['msg-denied'],
    }]);

    const secondPageGate = deferred<void>();
    const invokedSids: string[] = [];

    const sourceData: NativeSourceDataPort = {
      getSettledTurnState: async (sid, turnId) => turnsBySid.get(sid)?.find((t) => t.turnId === turnId) ?? null,
      listSettledTurns: async (sid) => (sid ? (turnsBySid.get(sid) ?? []) : []),
      listSourceSessionsPage: async ({ cursor, limit }) => {
        const offset = cursor ? Number(cursor) : 0;
        if (offset > 0) await secondPageGate.promise;
        const pageSize = Math.min(limit, 20);
        const slice = allSessions.slice(offset, offset + pageSize);
        const next = offset + pageSize < allSessions.length ? String(offset + pageSize) : null;
        return { sessions: slice, nextCursor: next };
      },
      listSessionTurnsPage: async ({ sid }) => ({ turns: turnsBySid.get(sid) ?? [], nextCursor: null }),
      readInputFragment: async (ref, range, rev) => ({
        sid: ref.sid,
        inputRevision: rev,
        range,
        excerpt: `text:${ref.sid}`,
        messageIds: [`msg-${ref.sid}`],
        metadata: { projectId: ref.projectId },
      }),
    };

    const node = createAutomation(
      { network: mesh.createNetwork(id), replica: mesh.createReplica('inst-b03'), dataDir: makeTempDir() },
      {
        clock: () => cutoff,
        autoRecover: false,
        autoDispatch: true,
        consumers: ['memory'],
        worker: { enabled: true, maxConcurrency: 4 },
        authPolicy: {
          canAccessProject: (_p, projectId) => projectId === 'proj-allowed',
          canExtract: (projectId) => projectId === 'proj-allowed',
        },
        memoryModels: async () => [{ providerID: 'openai', modelID: 'gpt-4.1-mini', label: 'Mini' }],
        sourceData,
        invokeModel: async (req) => {
          invokedSids.push(req.input.sid);
          return {
            model: { providerID: 'openai', modelID: 'gpt-4.1-mini' },
            proposedChanges: {},
          };
        },
      },
    );
    await node.ready;

    try {
      const initRes = await node.handle(
        new Request('http://localhost/api/yuri/swarm/automation/knowledge/initialize', {
          method: 'POST',
          body: JSON.stringify({
            days: 30,
            selected: { providerID: 'openai', modelID: 'gpt-4.1-mini' },
            requestId: 'req-b03-30d',
          }),
        }),
        caller,
      );
      expect(initRes.status).toBe(200);
      expect(await initRes.json()).toEqual({ enabled: true, configured: true });

      // While scanning page 2 is blocked, total MUST NOT be fabricated
      const beforeFinalize = (await (
        await node.handle(new Request('http://localhost/api/yuri/swarm/automation/knowledge/backfills'), caller)
      ).json()) as { batches: MemoryBackfillBatch[] };
      expect(beforeFinalize.batches).toHaveLength(1);
      expect(beforeFinalize.batches[0]!.state).toBe('running');
      expect('total' in beforeFinalize.batches[0]!).toBe(false);
      expect(beforeFinalize.batches[0]!.modelID).toBe('gpt-4.1-mini');

      // Release remaining pages
      secondPageGate.resolve();
      await waitFor(async () => {
        const list = await node.listBackfills(caller);
        return list[0]?.state === 'completed';
      });

      const finalList = await node.listBackfills(caller);
      // 55 in-window sessions + 1 created-before-cutoff session inspected with 0 in-window turns (0 model calls)
      expect(finalList[0]).toMatchObject({
        days: 30,
        state: 'completed',
        completed: 56,
        total: 56,
        modelID: 'gpt-4.1-mini',
      });
      expect(invokedSids).toHaveLength(55);
      expect(invokedSids).toContain('ses-valid-54'); // exact left boundary included
      expect(invokedSids).not.toContain('ses-at-cutoff'); // exact right boundary excluded
      expect(invokedSids).not.toContain('ses-too-old');
      expect(invokedSids).not.toContain('ses-aux');
      expect(invokedSids).not.toContain('ses-sync');
      expect(invokedSids).not.toContain('ses-denied');

      // Empty range (7d when all already covered, or brand new empty node): zero model calls
      const callsBefore = invokedSids.length;
      await node.initializeKnowledge(caller, { days: 7, selected: null, requestId: 'req-b03-7d-covered' });
      await waitFor(async () => {
        const list = await node.listBackfills(caller);
        return list.length === 2 && list.every((b) => b.state === 'completed');
      });
      expect(invokedSids.length).toBe(callsBefore);
    } finally {
      await node.close();
    }
  });

  it('satisfies B04: prioritizes live turns, supports pause/resume/cancel, deduplicates delta on range expansion & model switch, and never overwrites human edits or revives done matters', async () => {
    const mesh = new TestMesh();
    const cutoff = 1_765_000_000_000;
    const id = makeIdentity('inst-b04', 'dev-b04');
    const caller = makeCaller(id);

    const sessions: SourceSessionPageItem[] = [
      { sid: 'ses-10d', projectId: 'proj-1', updatedAt: cutoff - 10 * DAY_MS, createdAt: cutoff - 10 * DAY_MS },
      { sid: 'ses-20d', projectId: 'proj-1', updatedAt: cutoff - 20 * DAY_MS, createdAt: cutoff - 20 * DAY_MS },
      { sid: 'ses-60d', projectId: 'proj-1', updatedAt: cutoff - 60 * DAY_MS, createdAt: cutoff - 60 * DAY_MS },
    ];
    const turnsBySid = new Map<string, SettledTurnSnapshot[]>([
      ['ses-10d', [{ sid: 'ses-10d', projectId: 'proj-1', turnId: 't-10d', turnOrder: 1, observedAt: cutoff - 10 * DAY_MS, inputRevision: 'r-10d', persisted: true, messageIds: ['m-10d'] }]],
      ['ses-20d', [{ sid: 'ses-20d', projectId: 'proj-1', turnId: 't-20d', turnOrder: 1, observedAt: cutoff - 20 * DAY_MS, inputRevision: 'r-20d', persisted: true, messageIds: ['m-20d'] }]],
      ['ses-60d', [{ sid: 'ses-60d', projectId: 'proj-1', turnId: 't-60d', turnOrder: 1, observedAt: cutoff - 60 * DAY_MS, inputRevision: 'r-60d', persisted: true, messageIds: ['m-60d'] }]],
      ['ses-live', [{ sid: 'ses-live', projectId: 'proj-1', turnId: 't-live', turnOrder: 1, observedAt: cutoff + 5_000, inputRevision: 'r-live', persisted: true, messageIds: ['m-live'] }]],
    ]);

    const invokedOrder: Array<{ sid: string; model?: string }> = [];
    const firstTurnGate = deferred<void>();
    const firstTurnStarted = deferred<void>();

    const node = createAutomation(
      { network: mesh.createNetwork(id), replica: mesh.createReplica('inst-b04'), dataDir: makeTempDir() },
      {
        clock: () => cutoff,
        autoRecover: false,
        autoDispatch: true,
        consumers: ['memory', 'matter'],
        worker: { enabled: true, maxConcurrency: 1 },
        memoryModels: async () => [
          { providerID: 'openai', modelID: 'model-a', label: 'Model A' },
          { providerID: 'openai', modelID: 'model-b', label: 'Model B' },
        ],
        sourceData: {
          getSettledTurnState: async (sid, turnId) => turnsBySid.get(sid)?.find((t) => t.turnId === turnId || turnId === 'latest') ?? null,
          listSettledTurns: async (sid) => (sid ? (turnsBySid.get(sid) ?? []) : []),
          listSourceSessionsPage: async () => ({ sessions, nextCursor: null }),
          listSessionTurnsPage: async ({ sid }) => ({ turns: turnsBySid.get(sid) ?? [], nextCursor: null }),
          readInputFragment: async (ref, range, rev) => ({
            sid: ref.sid,
            inputRevision: rev,
            range,
            excerpt: `excerpt ${ref.sid}`,
            messageIds: [`m-${ref.sid}`],
            metadata: { projectId: ref.projectId },
          }),
        },
        invokeModel: async (req: ModelInvokeRequest) => {
          invokedOrder.push({ sid: req.input.sid, model: req.model?.modelID });
          if (req.input.sid === 'ses-10d' && req.consumer === 'memory') {
            firstTurnStarted.resolve();
            await firstTurnGate.promise;
          }
          if (req.input.sid === 'ses-60d' && req.consumer === 'memory') {
            return {
              model: req.model,
              proposedChanges: {
                memories: [{
                  id: 'mem-human',
                  scope: 'proj-1',
                  kind: 'decision',
                  body: 'old decision from 60d ago',
                  shared: true,
                  sources: [{ sid: 'ses-60d', messageId: 'm-60d', inputRevision: 'r-60d' }],
                }],
              },
            };
          }
          if (req.input.sid === 'ses-60d' && req.consumer === 'matter') {
            return {
              model: req.model,
              proposedChanges: {
                matters: [{
                  id: 'mat-done',
                  projectId: 'proj-1',
                  title: 'Old title',
                  progress: 'Still open 60d ago',
                  status: 'in_progress',
                  links: [{ sid: 'ses-60d', turnId: 't-60d', inputRevision: 'r-60d' }],
                }],
              },
            };
          }
          return { model: req.model, proposedChanges: {} };
        },
      },
    );
    await node.ready;

    try {
      // Seed human-edited memory and already-done matter before historical backfill
      await node.knowledge.mutate(caller, {
        entityType: 'memory',
        id: 'mem-human',
        operationId: 'op-human-mem',
        expectedRevision: 0,
        origin: 'human',
        patch: { scope: 'proj-1', kind: 'decision', body: 'Latest human decision' },
      });
      await node.knowledge.mutate(caller, {
        entityType: 'matter',
        id: 'mat-done',
        operationId: 'op-human-mat',
        expectedRevision: 0,
        origin: 'human',
        patch: { projectId: 'proj-1', title: 'Shipped feature', progress: 'Done', status: 'done' },
      });

      // Start 30d backfill with model-a
      await node.initializeKnowledge(caller, {
        days: 30,
        selected: { providerID: 'openai', modelID: 'model-a' },
        requestId: 'req-b04-30d',
      });
      await firstTurnStarted.promise;

      // Pause while first job is in-flight
      const batches1 = await node.listBackfills(caller);
      const batch30 = batches1[0]!;
      expect(await node.commandBackfill(caller, batch30.id, 'pause')).toBe(true);
      expect(await node.commandBackfill(caller, batch30.id, 'pause')).toBe(false);
      expect((await node.listBackfills(caller))[0]!.state).toBe('paused');

      // Live turn arrives while historical backfill is paused -> live turn still runs immediately!
      firstTurnGate.resolve();
      await node.ingestEvent({
        seq: 1,
        type: 'session.execution.succeeded',
        instanceId: id.instanceId,
        sessionId: 'ses-live',
        properties: { sessionID: 'ses-live', turnId: 't-live' },
      });
      await waitFor(async () => {
        const liveJobs = await node.listJobs({ sid: 'ses-live' });
        return liveJobs.length === 2 && liveJobs.every((j) => j.state === 'committed');
      });

      // Historical batch stayed paused and did NOT process ses-20d yet
      expect((await node.listBackfills(caller))[0]!.state).toBe('paused');
      expect(invokedOrder.some((c) => c.sid === 'ses-20d')).toBe(false);

      // Resume -> finishes ses-10d (remaining consumer) & ses-20d without redoing ses-10d memory
      expect(await node.commandBackfill(caller, batch30.id, 'resume')).toBe(true);
      await waitFor(async () => (await node.listBackfills(caller))[0]!.state === 'completed');
      expect((await node.listBackfills(caller))[0]).toMatchObject({ completed: 2, total: 2, state: 'completed' });
      expect(invokedOrder.filter((c) => c.sid === 'ses-10d')).toHaveLength(2); // memory + matter once each

      // Switch model to model-b and expand range to 90d -> ONLY ses-60d runs, zero redo for ses-10d / ses-20d
      const callsBefore90 = invokedOrder.length;
      await node.initializeKnowledge(caller, {
        days: 90,
        selected: { providerID: 'openai', modelID: 'model-b' },
        requestId: 'req-b04-90d',
      });
      await waitFor(async () => {
        const list = await node.listBackfills(caller);
        return list.length === 2 && list.every((b) => b.state === 'completed');
      });
      const deltaCalls = invokedOrder.slice(callsBefore90);
      expect(deltaCalls.map((c) => c.sid)).toEqual(['ses-60d', 'ses-60d']);
      expect(deltaCalls.every((c) => c.model === 'model-b')).toBe(true);

      // Verify human decision & done matter were NOT overwritten/revived by 60d-old historical extraction
      const memRead = await node.knowledge.read(caller, { entityType: 'memory', id: 'mem-human' });
      expect(memRead.ok && 'body' in memRead.record && memRead.record.body).toBe('Latest human decision');
      const matRead = await node.knowledge.read(caller, { entityType: 'matter', id: 'mat-done' });
      expect(matRead.ok && 'status' in matRead.record && matRead.record.status).toBe('done');

      // Terminal batch rejects all commands
      const batch90 = (await node.listBackfills(caller)).find((b) => b.days === 90)!;
      expect(await node.commandBackfill(caller, batch90.id, 'pause')).toBe(false);
      expect(await node.commandBackfill(caller, batch90.id, 'resume')).toBe(false);
      expect(await node.commandBackfill(caller, batch90.id, 'cancel')).toBe(false);
    } finally {
      await node.close();
    }
  });

  it('isolates shutdown: cancelling history keeps live turns working; disabling memory aborts in-flight work, cancels batches, drops stale commits, and re-enabling starts from now', async () => {
    const mesh = new TestMesh();
    let clockNow = 1_770_000_000_000;
    const id = makeIdentity('inst-iso', 'dev-iso');
    const caller = makeCaller(id);

    const sessions: SourceSessionPageItem[] = [
      { sid: 'ses-h1', projectId: 'proj-1', updatedAt: clockNow - DAY_MS, createdAt: clockNow - DAY_MS },
      { sid: 'ses-h2', projectId: 'proj-1', updatedAt: clockNow - 2 * DAY_MS, createdAt: clockNow - 2 * DAY_MS },
    ];
    const turnsBySid = new Map<string, SettledTurnSnapshot[]>([
      ['ses-h1', [{ sid: 'ses-h1', projectId: 'proj-1', turnId: 't-h1', turnOrder: 1, observedAt: clockNow - DAY_MS, inputRevision: 'r-h1', persisted: true, messageIds: ['m-h1'] }]],
      ['ses-h2', [{ sid: 'ses-h2', projectId: 'proj-1', turnId: 't-h2', turnOrder: 1, observedAt: clockNow - 2 * DAY_MS, inputRevision: 'r-h2', persisted: true, messageIds: ['m-h2'] }]],
    ]);

    let abortedCount = 0;
    const startedH1 = deferred<void>();
    const releaseH1 = deferred<void>();

    const node = createAutomation(
      { network: mesh.createNetwork(id), replica: mesh.createReplica('inst-iso'), dataDir: makeTempDir() },
      {
        clock: () => clockNow,
        autoRecover: false,
        autoDispatch: true,
        consumers: ['memory'],
        worker: { enabled: true, maxConcurrency: 1 },
        sourceData: {
          getSettledTurnState: async (sid, turnId) => turnsBySid.get(sid)?.find((t) => t.turnId === turnId || turnId === 'latest') ?? null,
          listSettledTurns: async () => [],
          listSourceSessionsPage: async () => ({ sessions, nextCursor: null }),
          listSessionTurnsPage: async ({ sid }) => ({ turns: turnsBySid.get(sid) ?? [], nextCursor: null }),
          readInputFragment: async (ref, range, rev) => ({
            sid: ref.sid,
            inputRevision: rev,
            range,
            excerpt: `text ${ref.sid}`,
            messageIds: [`m-${ref.sid}`],
            metadata: { projectId: ref.projectId },
          }),
        },
        invokeModel: async (req) => {
          req.signal.addEventListener('abort', () => {
            abortedCount += 1;
          });
          if (req.input.sid === 'ses-h1') {
            startedH1.resolve();
            await releaseH1.promise;
          }
          return {
            proposedChanges: {
              memories: [{
                id: `mem-${req.input.sid}`,
                scope: 'proj-1',
                kind: 'fact',
                body: `body ${req.input.sid}`,
                shared: true,
                sources: [{ sid: req.input.sid, messageId: `m-${req.input.sid}`, inputRevision: req.input.inputRevision }],
              }],
            },
          };
        },
      },
    );
    await node.ready;

    try {
      await node.initializeKnowledge(caller, { days: 30, selected: null, requestId: 'req-iso-1' });
      await startedH1.promise;

      // Disable memory policy via existing policy endpoint
      const offRes = await node.handle(
        new Request('http://localhost/api/yuri/swarm/automation/knowledge/policy', {
          method: 'POST',
          body: JSON.stringify({ enabled: false }),
        }),
        caller,
      );
      expect(offRes.status).toBe(200);
      expect(abortedCount).toBeGreaterThanOrEqual(1);

      // Re-enable immediately via simple toggle before releasing late worker response
      clockNow += 100;
      const onRes = await node.handle(
        new Request('http://localhost/api/yuri/swarm/automation/knowledge/policy', {
          method: 'POST',
          body: JSON.stringify({ enabled: true }),
        }),
        caller,
      );
      expect(onRes.status).toBe(200);

      // Release stale in-flight worker -> stale commit MUST be dropped and batch MUST stay cancelled
      releaseH1.resolve();
      await new Promise((r) => setTimeout(r, 80));

      const batches = await node.listBackfills(caller);
      expect(batches).toHaveLength(1);
      expect(batches[0]!.state).toBe('cancelled');
      const memList = await node.knowledge.list(caller, { entityTypes: ['memory'] });
      expect(memList.items).toHaveLength(0);
    } finally {
      await node.close();
    }
  });

  it('recovers unfinished running batches from persisted SQLite checkpoints on restart while preserving paused batches', async () => {
    const mesh = new TestMesh();
    const cutoff = 1_775_000_000_000;
    const dataDir = makeTempDir();
    const id = makeIdentity('inst-rec', 'dev-rec');
    const caller = makeCaller(id);
    const replica = mesh.createReplica('inst-rec');

    const sessions: SourceSessionPageItem[] = [
      { sid: 'ses-r1', projectId: 'proj-1', updatedAt: cutoff - DAY_MS, createdAt: cutoff - DAY_MS },
      { sid: 'ses-r2', projectId: 'proj-1', updatedAt: cutoff - 2 * DAY_MS, createdAt: cutoff - 2 * DAY_MS },
      { sid: 'ses-r3', projectId: 'proj-1', updatedAt: cutoff - 3 * DAY_MS, createdAt: cutoff - 3 * DAY_MS },
    ];
    const turnsBySid = new Map<string, SettledTurnSnapshot[]>(
      sessions.map((s) => [
        s.sid,
        [{ sid: s.sid, projectId: s.projectId, turnId: `t-${s.sid}`, turnOrder: 1, observedAt: s.updatedAt, inputRevision: `rev-${s.sid}`, persisted: true, messageIds: [`m-${s.sid}`] }],
      ]),
    );
    const makeSource = (): NativeSourceDataPort => ({
      getSettledTurnState: async (sid, turnId) => turnsBySid.get(sid)?.find((t) => t.turnId === turnId) ?? null,
      listSettledTurns: async () => [],
      listSourceSessionsPage: async () => ({ sessions, nextCursor: null }),
      listSessionTurnsPage: async ({ sid }) => ({ turns: turnsBySid.get(sid) ?? [], nextCursor: null }),
      readInputFragment: async (ref, range, rev) => ({
        sid: ref.sid,
        inputRevision: rev,
        range,
        excerpt: `text ${ref.sid}`,
        messageIds: [`m-${ref.sid}`],
        metadata: { projectId: ref.projectId },
      }),
    });

    const invoked: string[] = [];
    // Run 1: autoDispatch=false so we deterministically complete ses-r1 only, leave ses-r2 & ses-r3 pending/queued, then crash/close
    const run1 = createAutomation(
      { network: mesh.createNetwork(id), replica, dataDir },
      {
        clock: () => cutoff,
        autoRecover: false,
        autoDispatch: false,
        consumers: ['memory'],
        sourceData: makeSource(),
        invokeModel: async (req) => {
          invoked.push(req.input.sid);
          return { proposedChanges: {} };
        },
      },
    );
    await run1.ready;
    await run1.initializeKnowledge(caller, { days: 30, selected: null, requestId: 'req-rec-running' });
    // Dispatch once to process only the first window, then close before finishing
    await run1.dispatchPending();
    const mid = await run1.listBackfills(caller);
    expect(mid[0]!.state).toBe('running');
    expect(mid[0]!.completed).toBeGreaterThanOrEqual(1);
    expect(mid[0]!.completed).toBeLessThan(3);
    // Also create a second batch and pause it before restart
    await run1.initializeKnowledge(caller, { days: 90, selected: null, requestId: 'req-rec-paused' });
    const pausedBatch = (await run1.listBackfills(caller)).find((b) => b.days === 90)!;
    expect(await run1.commandBackfill(caller, pausedBatch.id, 'pause')).toBe(true);
    await run1.close();

    // Run 2: restart with autoRecover=true & autoDispatch=true
    const run2 = createAutomation(
      { network: mesh.createNetwork(id), replica, dataDir },
      {
        clock: () => cutoff + 5_000,
        autoRecover: true,
        autoDispatch: true,
        consumers: ['memory'],
        sourceData: makeSource(),
        invokeModel: async (req) => {
          invoked.push(req.input.sid);
          return { proposedChanges: {} };
        },
      },
    );
    await run2.ready;
    try {
      await waitFor(async () => {
        const list = await run2.listBackfills(caller);
        return list.find((b) => b.days === 30)?.state === 'completed';
      });
      const after = await run2.listBackfills(caller);
      expect(after.find((b) => b.days === 30)).toMatchObject({ state: 'completed', completed: 3, total: 3 });
      expect(after.find((b) => b.days === 90)?.state).toBe('paused');
      // Every session invoked exactly ONCE across crash + restart!
      expect(invoked.sort()).toEqual(['ses-r1', 'ses-r2', 'ses-r3']);
    } finally {
      await run2.close();
    }
  });

  it('integrates end-to-end via createGatewayAutomation with paginated upstream /api/session (>50) and multi-page /api/session/:id/message', async () => {
    const mesh = new TestMesh();
    const cutoff = 1_780_000_000_000;
    const id = makeIdentity('inst-gw-bf', 'dev-gw-bf');
    const caller = makeCaller(id);

    // Build 52 sessions + 1 long session whose historical turn lives on message page 2
    const upstreamSessions: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 52; i += 1) {
      const sid = `ses-pg-${String(i).padStart(2, '0')}`;
      const ts = cutoff - (i + 1) * 60_000;
      upstreamSessions.push({
        id: sid,
        projectID: 'proj-gw',
        directory: '/workspace/gw',
        title: `Session ${i}`,
        time: { created: ts - 10_000, updated: ts },
      });
    }
    // Long session with 3 turns split across 2 message pages (desc: page 1 has turns 2-3 after cutoff, page 2 has turn 1 in window)
    upstreamSessions.unshift({
      id: 'ses-long',
      projectID: 'proj-gw',
      directory: '/workspace/gw',
      title: 'Long Session',
      time: { created: cutoff - 10 * DAY_MS, updated: cutoff + 10_000 },
    });

    const upstream: SessionUpstreamService = {
      apiBaseUrl: () => 'http://opencode.internal',
      fetch: (async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === '/api/session') {
          const cursor = url.searchParams.get('cursor');
          const offset = cursor ? Number(cursor) : 0;
          const pageSize = 20;
          const slice = upstreamSessions.slice(offset, offset + pageSize);
          const next = offset + pageSize < upstreamSessions.length ? String(offset + pageSize) : null;
          return Response.json({ data: slice, cursor: next ? { next } : {} });
        }
        const sessMatch = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
        if (sessMatch) {
          const sid = decodeURIComponent(sessMatch[1]!);
          const found = upstreamSessions.find((s) => s.id === sid);
          return found ? Response.json({ data: found }) : Response.json({ error: 'not_found' }, { status: 404 });
        }
        const msgMatch = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname);
        if (msgMatch) {
          const sid = decodeURIComponent(msgMatch[1]!);
          if (sid === 'ses-long') {
            const cursor = url.searchParams.get('cursor');
            // Page 1 (desc, newest): a turn AFTER cutoff; must not be extracted by backfill
            if (!cursor) {
              return Response.json({
                data: [
                  {
                    id: 'msg-long-a2',
                    sessionID: sid,
                    type: 'assistant',
                    parentID: 'msg-long-u2',
                    time: { created: cutoff + 5_000, completed: cutoff + 6_000 },
                    content: [{ type: 'text', text: 'Reply after cutoff' }],
                  },
                  {
                    id: 'msg-long-u2',
                    sessionID: sid,
                    type: 'user',
                    time: { created: cutoff + 4_000 },
                    content: [{ type: 'text', text: 'Question after cutoff' }],
                  },
                ],
                cursor: { next: 'page-2' },
              });
            }
            // Page 2 (desc, older): historical turn BEFORE cutoff inside 30d window
            return Response.json({
              data: [
                {
                  id: 'msg-long-a1',
                  sessionID: sid,
                  type: 'assistant',
                  parentID: 'msg-long-u1',
                  time: { created: cutoff - 5 * DAY_MS + 1000, completed: cutoff - 5 * DAY_MS + 2000 },
                  content: [{ type: 'text', text: 'Historical decision from page 2' }],
                },
                {
                  id: 'msg-long-u1',
                  sessionID: sid,
                  type: 'user',
                  time: { created: cutoff - 5 * DAY_MS },
                  content: [{ type: 'text', text: 'Historical question on page 2' }],
                },
              ],
              cursor: {},
            });
          }
          const sess = upstreamSessions.find((s) => s.id === sid) as { time?: { updated: number } } | undefined;
          if (!sess) return Response.json({ error: 'not_found' }, { status: 404 });
          const ts = sess.time!.updated;
          return Response.json({
            data: [
              {
                id: `msg-a-${sid}`,
                sessionID: sid,
                type: 'assistant',
                parentID: `msg-u-${sid}`,
                time: { created: ts - 500, completed: ts },
                content: [{ type: 'text', text: `Answer for ${sid}` }],
              },
              {
                id: `msg-u-${sid}`,
                sessionID: sid,
                type: 'user',
                time: { created: ts - 1000 },
                content: [{ type: 'text', text: `Question for ${sid}` }],
              },
            ],
            cursor: {},
          });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      }) as typeof globalThis.fetch,
    };

    const excerptsSeen: string[] = [];
    const llmDelegate: GatewayLlmDelegate = {
      catalog: async () => ({
        connected: ['openai'],
        providers: [{ id: 'openai', name: 'OpenAI' }],
        models: [{ providerID: 'openai', modelID: 'gpt-4.1-mini', name: 'GPT-4.1 Mini' }],
      }),
      complete: async (body) => {
        const msgs = body.messages as Array<{ role: string; content: string }>;
        excerptsSeen.push(msgs[1]?.content ?? '');
        return {
          id: `req-${excerptsSeen.length}`,
          providerID: 'openai',
          modelID: 'gpt-4.1-mini',
          choices: [{ message: { content: JSON.stringify({ memories: [] }) } }],
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      },
      createChatCompletion: async () => {
        throw new Error('not_used');
      },
      stop: async () => {},
    };

    const automation = createGatewayAutomation(
      { network: mesh.createNetwork(id), replica: mesh.createReplica('inst-gw-bf'), dataDir: makeTempDir() },
      {
        clock: () => cutoff,
        upstream,
        llm: { delegate: llmDelegate } as never,
        smallModel: createSmallModelService({
          settings: { read: async () => ({ summaryModelMode: 'custom' }), persist: async () => ({}) },
          llm: llmDelegate,
        }),
        consumers: ['memory'],
        worker: { enabled: true, maxConcurrency: 4 },
        autoDispatch: true,
        autoRecover: false,
      },
    );
    await automation.ready;

    try {
      const res = await automation.handle(
        new Request('http://localhost/api/yuri/swarm/automation/knowledge/initialize', {
          method: 'POST',
          body: JSON.stringify({
            days: 30,
            selected: { providerID: 'openai', modelID: 'gpt-4.1-mini' },
            requestId: 'req-gw-e2e',
          }),
        }),
        caller,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ enabled: true, configured: true });

      await waitFor(async () => {
        const list = await automation.listBackfills(caller);
        return list.length === 1 && list[0]!.state === 'completed';
      }, 6_000);

      const list = await automation.listBackfills(caller);
      expect(list[0]).toMatchObject({ days: 30, state: 'completed', completed: 53, total: 53, modelID: 'gpt-4.1-mini' });
      expect(excerptsSeen).toHaveLength(53);
      // Long session extracted ONLY the page-2 historical turn, NOT the post-cutoff turn
      expect(excerptsSeen.some((e) => e.includes('Historical decision from page 2'))).toBe(true);
      expect(excerptsSeen.some((e) => e.includes('Reply after cutoff'))).toBe(false);
    } finally {
      await automation.close();
    }
  });

  it('supports cancelling a running batch while keeping completed work and live turns active, prioritizes live turns without pausing, supports days="all", and enforces bounded turn scanning', async () => {
    const mesh = new TestMesh();
    const cutoff = 1_785_000_000_000;
    const id = makeIdentity('inst-cancel', 'dev-cancel');
    const caller = makeCaller(id);
    const idDenied = makeIdentity('inst-cancel-denied', 'dev-denied');
    const callerDenied = makeCaller(idDenied);

    const sessions: SourceSessionPageItem[] = [
      { sid: 'ses-c1', projectId: 'proj-1', updatedAt: cutoff - DAY_MS, createdAt: cutoff - DAY_MS },
      { sid: 'ses-c2', projectId: 'proj-1', updatedAt: cutoff - 2 * DAY_MS, createdAt: cutoff - 2 * DAY_MS },
      { sid: 'ses-c3', projectId: 'proj-1', updatedAt: cutoff - 400 * DAY_MS, createdAt: cutoff - 400 * DAY_MS },
      { sid: 'ses-c4', projectId: 'proj-1', updatedAt: cutoff - 500 * DAY_MS, createdAt: cutoff - 500 * DAY_MS },
      { sid: 'ses-c5', projectId: 'proj-1', updatedAt: cutoff - 600 * DAY_MS, createdAt: cutoff - 600 * DAY_MS },
    ];
    const turnsBySid = new Map<string, SettledTurnSnapshot[]>(
      sessions.map((s) => [
        s.sid,
        [{
          sid: s.sid,
          projectId: s.projectId,
          turnId: `t-${s.sid}`,
          turnOrder: 1,
          observedAt: s.updatedAt,
          inputRevision: `rev-${s.sid}`,
          persisted: true,
          messageIds: [`m-${s.sid}`],
        }],
      ]),
    );
    turnsBySid.set('ses-live-cut', [{
      sid: 'ses-live-cut',
      projectId: 'proj-1',
      turnId: 't-live-cut',
      turnOrder: 1,
      observedAt: cutoff + 1_000,
      inputRevision: 'rev-live-cut',
      persisted: true,
      messageIds: ['m-live-cut'],
    }]);

    let turnPageReads = 0;
    const executedSids: string[] = [];
    const c1Started = deferred<void>();
    const c1Release = deferred<void>();
    const c2Started = deferred<void>();
    const c2Release = deferred<void>();

    const node = createAutomation(
      { network: mesh.createNetwork(id), replica: mesh.createReplica('inst-cancel'), dataDir: makeTempDir() },
      {
        clock: () => cutoff,
        autoRecover: false,
        autoDispatch: true,
        consumers: ['memory'],
        worker: { enabled: true, maxConcurrency: 1 },
        authPolicy: {
          canManageBackfill: (p) => p.instanceId === id.instanceId,
        },
        sourceData: {
          getSettledTurnState: async (sid, turnId) =>
            turnsBySid.get(sid)?.find((t) => t.turnId === turnId || turnId === 'latest') ?? null,
          listSettledTurns: async () => [],
          listSourceSessionsPage: async () => ({ sessions, nextCursor: null }),
          listSessionTurnsPage: async ({ sid }) => {
            turnPageReads += 1;
            return { turns: turnsBySid.get(sid) ?? [], nextCursor: null };
          },
          readInputFragment: async (ref, range, rev) => ({
            sid: ref.sid,
            inputRevision: rev,
            range,
            excerpt: `excerpt ${ref.sid}`,
            messageIds: [`m-${ref.sid}`],
            metadata: { projectId: ref.projectId },
          }),
        },
        invokeModel: async (req) => {
          executedSids.push(req.input.sid);
          if (req.input.sid === 'ses-c1') {
            c1Started.resolve();
            await c1Release.promise;
          }
          if (req.input.sid === 'ses-c2') {
            c2Started.resolve();
            await c2Release.promise;
          }
          return {
            proposedChanges: {
              memories: [{
                id: `mem-${req.input.sid}`,
                scope: 'proj-1',
                kind: 'fact',
                body: `fact ${req.input.sid}`,
                shared: true,
                sources: [{ sid: req.input.sid, messageId: `m-${req.input.sid}`, inputRevision: req.input.inputRevision }],
              }],
            },
          };
        },
      },
    );
    await node.ready;

    try {
      // canManageBackfill denies unauthorized same-account caller
      const deniedRes = await node.handle(
        new Request('http://localhost/api/yuri/swarm/automation/knowledge/backfills'),
        callerDenied,
      );
      expect(deniedRes.status).toBe(403);

      // Start days='all' backfill covering 400d..600d old sessions
      await node.initializeKnowledge(caller, { days: 'all', selected: null, requestId: 'req-all-cancel' });
      await c1Started.promise;

      // Bounded scanning: while ses-c1 is running, we did NOT read turns for all 5 sessions upfront (no full-history storm)
      expect(turnPageReads).toBeLessThan(sessions.length);

      // Live turn arrives WITHOUT pausing backfill -> must preempt ses-c2 as soon as ses-c1 finishes
      await node.ingestEvent({
        seq: 1,
        type: 'session.execution.succeeded',
        instanceId: id.instanceId,
        sessionId: 'ses-live-cut',
        properties: { sessionID: 'ses-live-cut', turnId: 't-live-cut' },
      });
      c1Release.resolve();
      await c2Started.promise;

      // Verify live turn ran immediately after ses-c1 and BEFORE ses-c2
      expect(executedSids.slice(0, 3)).toEqual(['ses-c1', 'ses-live-cut', 'ses-c2']);

      // Cancel the historical batch via HTTP while ses-c2 is in flight
      const batch = (await node.listBackfills(caller))[0]!;
      const cancelRes = await node.handle(
        new Request(`http://localhost/api/yuri/swarm/automation/knowledge/backfills/${batch.id}/cancel`, {
          method: 'POST',
        }),
        caller,
      );
      expect(cancelRes.status).toBe(200);
      expect(await cancelRes.json()).toEqual({ accepted: true });
      c2Release.resolve();
      await new Promise((r) => setTimeout(r, 60));

      const afterCancel = (await node.listBackfills(caller))[0]!;
      expect(afterCancel.state).toBe('cancelled');
      expect(afterCancel.completed).toBe(1);
      // Remaining old sessions c3/c4/c5 were never invoked
      expect(executedSids).not.toContain('ses-c3');
      expect(executedSids).not.toContain('ses-c4');
      expect(executedSids).not.toContain('ses-c5');
      // Completed ses-c1 memory is preserved; cancelled ses-c2 late result is dropped
      const mems = await node.knowledge.list(caller, { entityTypes: ['memory'] });
      expect(mems.items.map((i) => i.id)).toContain('mem-ses-c1');
      expect(mems.items.map((i) => i.id)).toContain('mem-ses-live-cut');
      expect(mems.items.map((i) => i.id)).not.toContain('mem-ses-c2');

      // Unknown action returns 404; unknown batch id returns { accepted: false }
      const badAction = await node.handle(
        new Request(`http://localhost/api/yuri/swarm/automation/knowledge/backfills/${batch.id}/delete`, { method: 'POST' }),
        caller,
      );
      expect(badAction.status).toBe(404);
      const missingBatch = await node.handle(
        new Request('http://localhost/api/yuri/swarm/automation/knowledge/backfills/bf-nonexistent/pause', { method: 'POST' }),
        caller,
      );
      expect(missingBatch.status).toBe(200);
      expect(await missingBatch.json()).toEqual({ accepted: false });

      // Live turns continue to work after cancelling historical backfill!
      turnsBySid.set('ses-live-after', [{
        sid: 'ses-live-after',
        projectId: 'proj-1',
        turnId: 't-live-after',
        turnOrder: 1,
        observedAt: cutoff + 2_000,
        inputRevision: 'rev-live-after',
        persisted: true,
        messageIds: ['m-live-after'],
      }]);
      await node.ingestEvent({
        seq: 2,
        type: 'session.execution.succeeded',
        instanceId: id.instanceId,
        sessionId: 'ses-live-after',
        properties: { sessionID: 'ses-live-after', turnId: 't-live-after' },
      });
      await waitFor(async () => (await node.listJobs({ sid: 'ses-live-after' }))[0]?.state === 'committed');
      expect(executedSids).toContain('ses-live-after');
    } finally {
      await node.close();
    }
  });

  it('stays waiting without fabricating total when sourceData is unavailable and resumes once available', async () => {
    const mesh = new TestMesh();
    const cutoff = 1_790_000_000_000;
    const id = makeIdentity('inst-wait', 'dev-wait');
    const caller = makeCaller(id);

    const node = createAutomation(
      { network: mesh.createNetwork(id), replica: mesh.createReplica('inst-wait'), dataDir: makeTempDir() },
      {
        clock: () => cutoff,
        autoRecover: false,
        autoDispatch: true,
        consumers: ['memory'],
        // No sourceData supplied
      },
    );
    await node.ready;
    try {
      await node.initializeKnowledge(caller, { days: 30, selected: null, requestId: 'req-wait-nodata' });
      const list = await node.listBackfills(caller);
      expect(list).toHaveLength(1);
      expect(list[0]!.state).toBe('waiting');
      expect('total' in list[0]!).toBe(false);
      expect(list[0]!.completed).toBe(0);
    } finally {
      await node.close();
    }
  });

  it('coaleasces subscribeTaskChanges notifications for backfill & memoryRuns, ignores reads/rollbacks/no-ops, and isolates listener errors', async () => {
    const mesh = new TestMesh();
    const cutoff = 1_792_000_000_000;
    const id = makeIdentity('inst-sub', 'dev-sub');
    const caller = makeCaller(id);

    const sessions: SourceSessionPageItem[] = [
      { sid: 'ses-sub-1', projectId: 'proj-1', updatedAt: cutoff - DAY_MS, createdAt: cutoff - DAY_MS },
      { sid: 'ses-sub-2', projectId: 'proj-1', updatedAt: cutoff - 2 * DAY_MS, createdAt: cutoff - 2 * DAY_MS },
    ];
    const turnsBySid = new Map<string, SettledTurnSnapshot[]>([
      ['ses-sub-1', [{ sid: 'ses-sub-1', projectId: 'proj-1', turnId: 't-sub-1', turnOrder: 1, observedAt: cutoff - DAY_MS, inputRevision: 'r-sub-1', persisted: true, messageIds: ['m-sub-1'] }]],
      ['ses-sub-2', [{ sid: 'ses-sub-2', projectId: 'proj-1', turnId: 't-sub-2', turnOrder: 1, observedAt: cutoff - 2 * DAY_MS, inputRevision: 'r-sub-2', persisted: true, messageIds: ['m-sub-2'] }]],
      ['ses-sub-live', [{ sid: 'ses-sub-live', projectId: 'proj-1', turnId: 't-sub-live', turnOrder: 1, observedAt: cutoff + 1_000, inputRevision: 'r-sub-live', persisted: true, messageIds: ['m-sub-live'] }]],
    ]);

    const node = createAutomation(
      { network: mesh.createNetwork(id), replica: mesh.createReplica('inst-sub'), dataDir: makeTempDir() },
      {
        clock: () => cutoff,
        autoRecover: false,
        autoDispatch: false,
        consumers: ['memory', 'matter', 'summary'],
        sourceData: {
          getSettledTurnState: async (sid, turnId) => turnsBySid.get(sid)?.find((t) => t.turnId === turnId || turnId === 'latest') ?? null,
          listSettledTurns: async () => [],
          listSourceSessionsPage: async () => ({ sessions, nextCursor: null }),
          listSessionTurnsPage: async ({ sid }) => ({ turns: turnsBySid.get(sid) ?? [], nextCursor: null }),
          readInputFragment: async (ref, range, rev) => ({
            sid: ref.sid,
            inputRevision: rev,
            range,
            excerpt: `text ${ref.sid}`,
            messageIds: [`m-${ref.sid}`],
            metadata: { projectId: ref.projectId },
          }),
        },
        invokeModel: async () => ({ proposedChanges: {} }),
      },
    );
    await node.ready;

    let count = 0;
    const unsubThrowing = node.subscribeTaskChanges(() => {
      throw new Error('listener boom');
    });
    const unsub = node.subscribeTaskChanges(() => {
      count += 1;
    });

    const flush = () => new Promise((r) => setTimeout(r, 25));

    try {
      // Pure reads MUST NOT trigger notifications
      await node.listBackfills(caller);
      await node.memoryRuns(caller, 50, 0);
      await node.listJobs();
      await node.handle(new Request('http://localhost/api/yuri/swarm/automation/knowledge/backfills'), caller);
      await node.handle(new Request('http://localhost/api/yuri/swarm/automation/knowledge/runs'), caller);
      await flush();
      expect(count).toBe(0);

      // Failed / rolled-back writes & no-op commands MUST NOT trigger notifications
      await expect(node.initializeKnowledge(caller, { days: 15 as never, selected: null, requestId: 'bad' })).rejects.toThrow();
      expect(await node.commandBackfill(caller, 'bf-missing', 'pause')).toBe(false);
      await flush();
      expect(count).toBe(0);

      // Genuine SQLite transaction rollback mid-enqueue MUST NOT trigger notifications
      const idRollback = makeIdentity('inst-rb', 'dev-rb');
      const callerRb = makeCaller(idRollback);
      let throwOnSecondConsumer = true;
      const nodeRb = createAutomation(
        { network: mesh.createNetwork(idRollback), replica: mesh.createReplica('inst-rb'), dataDir: makeTempDir() },
        {
          clock: () => cutoff,
          autoRecover: false,
          autoDispatch: false,
          consumers: ['memory', 'matter'],
          authPolicy: {
            canExtract: (_projectId, consumer) => {
              if (throwOnSecondConsumer && consumer === 'matter') {
                throw new Error('simulated_tx_failure');
              }
              return true;
            },
          },
          sourceData: {
            getSettledTurnState: async () => turnsBySid.get('ses-sub-live')![0]!,
            listSettledTurns: async () => [],
            readInputFragment: async () => null,
          },
        },
      );
      await nodeRb.ready;
      let rbCount = 0;
      const unsubRb = nodeRb.subscribeTaskChanges(() => {
        rbCount += 1;
      });
      try {
        await nodeRb.initializeKnowledge(callerRb, { days: 0, selected: null, requestId: 'req-rb-0' });
        await flush();
        rbCount = 0;
        // First consumer ('memory') inserts job inside SQLite tx, then second consumer ('matter') throws -> full tx rollback!
        await expect(
          nodeRb.ingestEvent({
            seq: 1,
            type: 'session.execution.succeeded',
            instanceId: idRollback.instanceId,
            sessionId: 'ses-sub-live',
            properties: { sessionID: 'ses-sub-live', turnId: 't-sub-live' },
          }),
        ).rejects.toThrow('simulated_tx_failure');
        await flush();
        expect(await nodeRb.listJobs({ sid: 'ses-sub-live' })).toHaveLength(0);
        expect(rbCount).toBe(0);
        // Once error clears, commit succeeds and notifies once
        throwOnSecondConsumer = false;
        await nodeRb.ingestEvent({
          seq: 2,
          type: 'session.execution.succeeded',
          instanceId: idRollback.instanceId,
          sessionId: 'ses-sub-live',
          properties: { sessionID: 'ses-sub-live', turnId: 't-sub-live' },
        });
        await flush();
        expect(await nodeRb.listJobs({ sid: 'ses-sub-live' })).toHaveLength(2);
        expect(rbCount).toBe(1);
      } finally {
        unsubRb();
        await nodeRb.close();
      }

      // Live memory turn creates 3 memoryRuns jobs in one transaction -> coalesced to 1 notification
      await node.initializeKnowledge(caller, { days: 0, selected: null, requestId: 'req-sub-zero' });
      await flush();
      count = 0;

      await node.ingestEvent({
        seq: 1,
        type: 'session.execution.succeeded',
        instanceId: id.instanceId,
        sessionId: 'ses-sub-live',
        properties: { sessionID: 'ses-sub-live', turnId: 't-sub-live' },
      });
      await flush();
      expect(count).toBe(1);

      // Historical backfill creation + pause + resume trigger notifications; no-op duplicate pause does not
      count = 0;
      await node.initializeKnowledge(caller, { days: 30, selected: null, requestId: 'req-sub-30d' });
      await flush();
      expect(count).toBe(1);

      // Idempotent duplicate requestId MUST NOT trigger notification
      count = 0;
      await node.initializeKnowledge(caller, { days: 30, selected: null, requestId: 'req-sub-30d' });
      await flush();
      expect(count).toBe(0);

      const batch = (await node.listBackfills(caller))[0]!;
      count = 0;
      expect(await node.commandBackfill(caller, batch.id, 'pause')).toBe(true);
      await flush();
      expect(count).toBe(1);

      count = 0;
      expect(await node.commandBackfill(caller, batch.id, 'pause')).toBe(false);
      await flush();
      expect(count).toBe(0);

      // Multiple transitions in quick succession coalesce
      count = 0;
      expect(await node.commandBackfill(caller, batch.id, 'resume')).toBe(true);
      await node.dispatchPending();
      await flush();
      expect(count).toBeGreaterThanOrEqual(1);
      expect(count).toBeLessThanOrEqual(3);

      // Unsubscribe stops further notifications
      unsub();
      unsubThrowing();
      count = 0;
      await node.commandBackfill(caller, batch.id, 'cancel');
      await flush();
      expect(count).toBe(0);
    } finally {
      await node.close();
    }
  });

  it('enforces directory-scoped /api/session pagination, cross-page turn stitching, and refuses silent truncation on missing/repeated cursors or upstream failure', async () => {
    const mesh = new TestMesh();
    const cutoff = 1_795_000_000_000;
    const id = makeIdentity('inst-pag', 'dev-pag');
    const caller = makeCaller(id);

    // Case 1: Multi-directory local settings + non-ASCII directory header + split turn across message pages
    const seenSessionHeaders: Array<{ dir: string | null; headerDir: string | null; encoding: string | null }> = [];
    const upstreamMultiDir: SessionUpstreamService = {
      apiBaseUrl: () => 'http://opencode.internal',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const headers = new Headers(init?.headers);
        if (url.pathname === '/api/session') {
          const dir = url.searchParams.get('directory');
          seenSessionHeaders.push({
            dir,
            headerDir: headers.get('x-opencode-directory'),
            encoding: headers.get('x-opencode-directory-encoding'),
          });
          if (dir === '/repo/alpha') {
            return Response.json({
              data: [{ id: 'ses-alpha-1', projectID: 'p-alpha', directory: '/repo/alpha', time: { created: cutoff - 2 * DAY_MS, updated: cutoff - DAY_MS } }],
              cursor: { next: null },
            });
          }
          if (dir === '/repo/中文项目') {
            return Response.json({
              data: [{ id: 'ses-zh-1', projectID: 'p-zh', directory: '/repo/中文项目', time: { created: cutoff - 2 * DAY_MS, updated: cutoff - DAY_MS } }],
              cursor: { next: null },
            });
          }
          return Response.json({ data: [], cursor: { next: null } });
        }
        const sessMatch = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
        if (sessMatch) {
          const sid = decodeURIComponent(sessMatch[1]!);
          return Response.json({
            data: {
              id: sid,
              projectID: sid.includes('alpha') ? 'p-alpha' : 'p-zh',
              directory: sid.includes('alpha') ? '/repo/alpha' : '/repo/中文项目',
              time: { created: cutoff - 2 * DAY_MS, updated: cutoff - DAY_MS },
            },
          });
        }
        const msgMatch = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname);
        if (msgMatch) {
          const sid = decodeURIComponent(msgMatch[1]!);
          const cursor = url.searchParams.get('cursor');
          if (sid === 'ses-zh-1') {
            // Split a single turn across two message pages: page 1 has assistant only, page 2 has user message!
            if (!cursor) {
              return Response.json({
                data: [{
                  id: 'm-zh-a1',
                  sessionID: sid,
                  type: 'assistant',
                  parentID: 'm-zh-u1',
                  time: { created: cutoff - DAY_MS + 500, completed: cutoff - DAY_MS + 1000 },
                  content: [{ type: 'text', text: 'Split assistant reply' }],
                }],
                cursor: { next: 'zh-msg-p2' },
              });
            }
            return Response.json({
              data: [{
                id: 'm-zh-u1',
                sessionID: sid,
                type: 'user',
                time: { created: cutoff - DAY_MS },
                content: [{ type: 'text', text: 'Split user prompt' }],
              }],
              cursor: { next: null },
            });
          }
          return Response.json({
            data: [
              { id: 'm-a1', sessionID: sid, type: 'assistant', parentID: 'm-u1', time: { created: cutoff - DAY_MS + 500, completed: cutoff - DAY_MS + 1000 }, content: [{ type: 'text', text: 'Alpha reply' }] },
              { id: 'm-u1', sessionID: sid, type: 'user', time: { created: cutoff - DAY_MS }, content: [{ type: 'text', text: 'Alpha prompt' }] },
            ],
            cursor: { next: null },
          });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      }) as typeof globalThis.fetch,
    };

    const extractedExcerpts: string[] = [];
    const gw1 = createGatewayAutomation(
      { network: mesh.createNetwork(id), replica: mesh.createReplica('inst-pag'), dataDir: makeTempDir() },
      {
        clock: () => cutoff,
        upstream: upstreamMultiDir,
        settings: {
          read: async () => ({
            projects: [
              { id: 'p-alpha', path: '/repo/alpha' },
              { id: 'p-zh', path: '/repo/中文项目' },
              { id: 'p-remote', path: '/remote/skip', hostId: 'remote-host-1' },
            ],
          }),
        },
        consumers: ['memory'],
        autoDispatch: true,
        autoRecover: false,
        invokeModel: async (req) => {
          extractedExcerpts.push(req.input.excerpt);
          return { proposedChanges: {} };
        },
      },
    );
    await gw1.ready;
    try {
      await gw1.initializeKnowledge(caller, { days: 30, selected: null, requestId: 'req-multidir' });
      await waitFor(async () => (await gw1.listBackfills(caller))[0]?.state === 'completed');
      expect((await gw1.listBackfills(caller))[0]).toMatchObject({ completed: 2, total: 2, state: 'completed' });
      expect(seenSessionHeaders).toEqual([
        { dir: '/repo/alpha', headerDir: '/repo/alpha', encoding: null },
        { dir: '/repo/中文项目', headerDir: encodeURIComponent('/repo/中文项目'), encoding: 'uri' },
      ]);
      expect(extractedExcerpts.some((e) => e.includes('Split user prompt') && e.includes('Split assistant reply'))).toBe(true);
      expect(extractedExcerpts.some((e) => e.includes('Alpha prompt'))).toBe(true);
    } finally {
      await gw1.close();
    }

    // Case 2: Full page returned WITHOUT cursor object -> suspected truncation MUST NOT silently complete!
    const idTrunc = makeIdentity('inst-trunc', 'dev-trunc');
    const callerTrunc = makeCaller(idTrunc);
    const fullPageWithoutCursor: SessionUpstreamService = {
      apiBaseUrl: () => 'http://opencode.internal',
      fetch: (async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === '/api/session') {
          const limit = Number(url.searchParams.get('limit') ?? '100');
          // Return exact `limit` rows with NO cursor field (suspected silent truncation)
          const rows = Array.from({ length: limit }, (_, i) => ({
            id: `ses-tr-${i}`,
            projectID: 'p-1',
            directory: '/repo/p1',
            time: { created: cutoff - 2 * DAY_MS, updated: cutoff - DAY_MS },
          }));
          return Response.json({ data: rows });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      }) as typeof globalThis.fetch,
    };

    const gwTrunc = createGatewayAutomation(
      { network: mesh.createNetwork(idTrunc), replica: mesh.createReplica('inst-trunc'), dataDir: makeTempDir() },
      {
        clock: () => cutoff,
        upstream: fullPageWithoutCursor,
        consumers: ['memory'],
        autoDispatch: true,
        autoRecover: false,
        invokeModel: async () => ({ proposedChanges: {} }),
      },
    );
    await gwTrunc.ready;
    try {
      await gwTrunc.initializeKnowledge(callerTrunc, { days: 30, selected: null, requestId: 'req-trunc' });
      await waitFor(async () => (await gwTrunc.listBackfills(callerTrunc))[0]?.state === 'waiting');
      const b = (await gwTrunc.listBackfills(callerTrunc))[0]!;
      expect(b.state).toBe('waiting');
      expect('total' in b).toBe(false);
    } finally {
      await gwTrunc.close();
    }

    // Case 3: Repeated cursor MUST NOT silently finalize as empty/complete!
    const idLoop = makeIdentity('inst-loop', 'dev-loop');
    const callerLoop = makeCaller(idLoop);
    const gwLoop = createAutomation(
      { network: mesh.createNetwork(idLoop), replica: mesh.createReplica('inst-loop'), dataDir: makeTempDir() },
      {
        clock: () => cutoff,
        autoRecover: false,
        autoDispatch: true,
        consumers: ['memory'],
        sourceData: {
          getSettledTurnState: async () => null,
          listSettledTurns: async () => [],
          listSourceSessionsPage: async () => ({
            sessions: [{ sid: 'ses-loop-1', projectId: 'p-1', updatedAt: cutoff - DAY_MS, createdAt: cutoff - DAY_MS }],
            nextCursor: 'same-cursor-forever',
          }),
          readInputFragment: async () => null,
        },
        invokeModel: async () => ({ proposedChanges: {} }),
      },
    );
    await gwLoop.ready;
    try {
      await gwLoop.initializeKnowledge(callerLoop, { days: 30, selected: null, requestId: 'req-loop' });
      await waitFor(async () => (await gwLoop.listBackfills(callerLoop))[0]?.state === 'waiting');
      const b = (await gwLoop.listBackfills(callerLoop))[0]!;
      expect(b.state).toBe('waiting');
      expect('total' in b).toBe(false);
    } finally {
      await gwLoop.close();
    }

    // Case 4: Full /api/session/:id/message page WITHOUT cursor metadata MUST NOT silently truncate turns!
    const idMsgTrunc = makeIdentity('inst-msg-trunc', 'dev-msg-trunc');
    const callerMsgTrunc = makeCaller(idMsgTrunc);
    const upstreamMsgTrunc: SessionUpstreamService = {
      apiBaseUrl: () => 'http://opencode.internal',
      fetch: (async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === '/api/session') {
          return Response.json({
            data: [{ id: 'ses-mt-1', projectID: 'p-1', directory: '/repo/p1', time: { created: cutoff - 2 * DAY_MS, updated: cutoff - DAY_MS } }],
            cursor: { next: null },
          });
        }
        if (url.pathname === '/api/session/ses-mt-1') {
          return Response.json({
            data: { id: 'ses-mt-1', projectID: 'p-1', directory: '/repo/p1', time: { created: cutoff - 2 * DAY_MS, updated: cutoff - DAY_MS } },
          });
        }
        if (url.pathname === '/api/session/ses-mt-1/message') {
          const limit = Number(url.searchParams.get('limit') ?? '100');
          // Return exact `limit` messages with NO cursor object -> suspected silent truncation
          const msgs = Array.from({ length: limit }, (_, i) => ({
            id: `m-mt-${i}`,
            sessionID: 'ses-mt-1',
            type: i % 2 === 0 ? 'assistant' : 'user',
            time: { created: cutoff - DAY_MS + i * 10, completed: cutoff - DAY_MS + i * 10 + 5 },
            content: [{ type: 'text', text: `msg ${i}` }],
          }));
          return Response.json({ data: msgs });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      }) as typeof globalThis.fetch,
    };
    const gwMsgTrunc = createGatewayAutomation(
      { network: mesh.createNetwork(idMsgTrunc), replica: mesh.createReplica('inst-msg-trunc'), dataDir: makeTempDir() },
      {
        clock: () => cutoff,
        upstream: upstreamMsgTrunc,
        consumers: ['memory'],
        autoDispatch: true,
        autoRecover: false,
        invokeModel: async () => ({ proposedChanges: {} }),
      },
    );
    await gwMsgTrunc.ready;
    try {
      await gwMsgTrunc.initializeKnowledge(callerMsgTrunc, { days: 30, selected: null, requestId: 'req-msg-trunc' });
      await waitFor(async () => (await gwMsgTrunc.listBackfills(callerMsgTrunc))[0]?.state === 'waiting');
      const b = (await gwMsgTrunc.listBackfills(callerMsgTrunc))[0]!;
      expect(b.state).toBe('waiting');
      expect(b.completed).toBe(0);
    } finally {
      await gwMsgTrunc.close();
    }

    // Case 5: settings.read() failure MUST NOT masquerade as empty directory scan success!
    const idSettingsFail = makeIdentity('inst-set-fail', 'dev-set-fail');
    const callerSettingsFail = makeCaller(idSettingsFail);
    const gwSettingsFail = createGatewayAutomation(
      { network: mesh.createNetwork(idSettingsFail), replica: mesh.createReplica('inst-set-fail'), dataDir: makeTempDir() },
      {
        clock: () => cutoff,
        upstream: upstreamMultiDir,
        settings: {
          read: async () => {
            throw new Error('settings_io_error');
          },
        },
        consumers: ['memory'],
        autoDispatch: true,
        autoRecover: false,
        invokeModel: async () => ({ proposedChanges: {} }),
      },
    );
    await gwSettingsFail.ready;
    try {
      await gwSettingsFail.initializeKnowledge(callerSettingsFail, { days: 30, selected: null, requestId: 'req-set-fail' });
      await waitFor(async () => (await gwSettingsFail.listBackfills(callerSettingsFail))[0]?.state === 'waiting');
      const b = (await gwSettingsFail.listBackfills(callerSettingsFail))[0]!;
      expect(b.state).toBe('waiting');
      expect('total' in b).toBe(false);
    } finally {
      await gwSettingsFail.close();
    }
  });

  it('stress-tests 10,000 sessions: bounded per-page index scan, strict active job cap, zero burst storm, zero duplicate extraction, and coalesced task notifications', async () => {
    const mesh = new TestMesh();
    const cutoff = 1_799_000_000_000;
    const id = makeIdentity('inst-10k', 'dev-10k');
    const caller = makeCaller(id);
    const TOTAL_SESSIONS = 10_000;

    let indexPageCalls = 0;
    let turnPageCalls = 0;
    let modelCalls = 0;
    let maxObservedOpenJobs = 0;
    let maxObservedTurnReadsBeforeManifest = 0;
    const seenModelSids = new Set<string>();
    let duplicateModelSids = 0;
    let taskNotifications = 0;

    const sourceData: NativeSourceDataPort = {
      getSettledTurnState: async () => null,
      listSettledTurns: async () => [],
      listSourceSessionsPage: async ({ cursor, limit }) => {
        indexPageCalls += 1;
        if (turnPageCalls > maxObservedTurnReadsBeforeManifest) {
          maxObservedTurnReadsBeforeManifest = turnPageCalls;
        }
        const offset = cursor ? Number(cursor) : 0;
        const pageSize = Math.min(limit, 100);
        const end = Math.min(TOTAL_SESSIONS, offset + pageSize);
        const sessions: SourceSessionPageItem[] = [];
        for (let i = offset; i < end; i += 1) {
          const ts = cutoff - (i + 1) * 1_000;
          sessions.push({ sid: `ses-10k-${i}`, projectId: 'proj-10k', updatedAt: ts, createdAt: ts - 500 });
        }
        return { sessions, nextCursor: end < TOTAL_SESSIONS ? String(end) : null };
      },
      listSessionTurnsPage: async ({ sid }) => {
        turnPageCalls += 1;
        const idx = Number(sid.slice('ses-10k-'.length));
        const ts = cutoff - (idx + 1) * 1_000;
        return {
          turns: [{
            sid,
            projectId: 'proj-10k',
            turnId: `t-10k-${idx}`,
            turnOrder: 1,
            observedAt: ts,
            inputRevision: `rev-10k-${idx}`,
            persisted: true,
            messageIds: [`m-10k-${idx}`],
          }],
          nextCursor: null,
        };
      },
      readInputFragment: async (ref, range, rev) => ({
        sid: ref.sid,
        inputRevision: rev,
        range,
        excerpt: `text ${ref.sid}`,
        messageIds: [`m-${ref.sid}`],
        metadata: { projectId: ref.projectId },
      }),
    };

    const node = createAutomation(
      { network: mesh.createNetwork(id), replica: mesh.createReplica('inst-10k'), dataDir: makeTempDir() },
      {
        clock: () => cutoff,
        autoRecover: false,
        autoDispatch: true,
        consumers: ['memory'],
        worker: { enabled: true, maxConcurrency: 2 },
        sourceData,
        invokeModel: async (req) => {
          modelCalls += 1;
          if (seenModelSids.has(req.input.sid)) duplicateModelSids += 1;
          seenModelSids.add(req.input.sid);
          const openJobs = (await node.listJobs({ state: 'pending' })).length + (await node.listJobs({ state: 'leased' })).length;
          if (openJobs > maxObservedOpenJobs) maxObservedOpenJobs = openJobs;
          return { proposedChanges: {} };
        },
      },
    );
    await node.ready;
    const unsub = node.subscribeTaskChanges(() => {
      taskNotifications += 1;
    });

    try {
      await node.initializeKnowledge(caller, { days: 30, selected: null, requestId: 'req-10k-stress' });

      // Wait until all 100 index pages finalize (total === 10,000) and at least 12 sessions have been processed
      await waitFor(async () => {
        const b = (await node.listBackfills(caller))[0];
        return Boolean(b && b.total === TOTAL_SESSIONS && b.completed >= 12);
      }, 8_000);

      // Pause cleanly mid-flight to inspect invariants under 10k load
      const batch = (await node.listBackfills(caller))[0]!;
      expect(await node.commandBackfill(caller, batch.id, 'pause')).toBe(true);
      await new Promise((r) => setTimeout(r, 40));

      const paused = (await node.listBackfills(caller))[0]!;
      expect(paused.state).toBe('paused');
      expect(paused.total).toBe(TOTAL_SESSIONS);
      expect(indexPageCalls).toBe(100); // 10,000 / 100 exact pages, zero re-scans
      expect(maxObservedTurnReadsBeforeManifest).toBe(0); // Zero transcript reads before index manifest completes
      expect(turnPageCalls).toBeLessThan(100); // Bounded sliding window, NOT 10,000 transcript reads!
      expect(maxObservedOpenJobs).toBeLessThanOrEqual(4); // Strict per-batch concurrency/window cap (zero job burst storm)
      expect(duplicateModelSids).toBe(0); // Zero duplicate extraction
      expect(modelCalls).toBeGreaterThanOrEqual(12);
      expect(taskNotifications).toBeGreaterThan(0);

      // Resume briefly and verify zero duplicate extractions for already-completed sessions
      const completedBeforeResume = paused.completed;
      expect(await node.commandBackfill(caller, batch.id, 'resume')).toBe(true);
      await waitFor(async () => (await node.listBackfills(caller))[0]!.completed >= completedBeforeResume + 5, 4_000);
      expect(await node.commandBackfill(caller, batch.id, 'cancel')).toBe(true);
      await new Promise((r) => setTimeout(r, 40));
      expect((await node.listBackfills(caller))[0]!.state).toBe('cancelled');
      expect(duplicateModelSids).toBe(0);
    } finally {
      unsub();
      await node.close();
    }
  });
});
