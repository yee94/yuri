import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGatewayConfig } from '../../../core/config.ts';
import { openSqliteDb } from '../../../core/sqlite.ts';
import type { CanonicalEventBusService } from '../../../core/event-bus.ts';
import { makeScheduledTasksService } from '../../automation/scheduled-tasks.ts';
import type { ScriptRunHandle, ScriptRunRequest, ScriptRunner } from '../../scripts/contract.ts';
import { openDevicePolicies } from '../permissions.ts';
import type { Caller, Handler, Identity, Mutation, Network, Offer, Replica } from './contracts.ts';
import { createGatewayAutomation } from './index.ts';

class DualInstanceMesh {
  private readonly offers = new Map<string, { offer: Offer; handler: Handler }>();
  private readonly sharedReplicaData = new Map<string, Map<string, (string | null)[]>>();
  private readonly sharedReplicaVectors = new Map<string, Record<string, number>>();
  private readonly sharedListeners = new Set<(scope: string, keys: readonly string[]) => void>();
  public dropResponseAfterCallForInstance: string | null = null;
  public offlineInstances = new Set<string>();
  public networkRequestCount = 0;

  createNetwork(self: Identity): Network {
    return {
      self,
      list: (service) => {
        const out: Offer[] = [];
        for (const e of this.offers.values()) {
          if (e.offer.service === service && !this.offlineInstances.has(e.offer.instanceId)) {
            out.push(e.offer);
          }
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
          expiresAt: typeof metadata.expiresAt === 'number' ? metadata.expiresAt : Date.now() + 60_000,
          metadata,
        };
        this.offers.set(id, { offer, handler });
        return () => {
          this.offers.delete(id);
        };
      },
      request: async (eligible, request) => {
        this.networkRequestCount += 1;
        const target = eligible[0];
        if (!target || this.offlineInstances.has(target.instanceId)) {
          throw new Error('network_unreachable');
        }
        const entry = this.offers.get(target.id);
        if (!entry) throw new Error('offer_offline');
        // Yield a microtask so concurrent callers truly interleave
        await Promise.resolve();
        const res = await entry.handler(request, { principal: self, signal: request.signal });
        if (this.dropResponseAfterCallForInstance === target.instanceId) {
          throw new Error('connection_reset_after_dispatch');
        }
        return res;
      },
    };
  }

  createSharedReplica(actorId: string): Replica {
    return {
      get: (scope, key) => this.sharedReplicaData.get(scope)?.get(key) ?? [],
      scan: (scope, prefix) => {
        const bucket = this.sharedReplicaData.get(scope);
        const out: Array<[string, readonly (string | null)[]]> = [];
        if (bucket) {
          for (const [k, v] of bucket.entries()) {
            if (k.startsWith(prefix)) out.push([k, v]);
          }
        }
        return out;
      },
      write: async (scope, changes: readonly Mutation[]) => {
        let bucket = this.sharedReplicaData.get(scope);
        if (!bucket) {
          bucket = new Map();
          this.sharedReplicaData.set(scope, bucket);
        }
        const keys: string[] = [];
        for (const c of changes) {
          keys.push(c.key);
          bucket.set(c.key, [c.value]);
        }
        const vec = this.sharedReplicaVectors.get(scope) ?? {};
        vec[actorId] = (vec[actorId] ?? 0) + changes.length;
        this.sharedReplicaVectors.set(scope, vec);
        for (const l of this.sharedListeners) l(scope, keys);
      },
      vector: (scope) => ({ ...(this.sharedReplicaVectors.get(scope) ?? {}) }),
      subscribe: (listener) => {
        this.sharedListeners.add(listener);
        return () => {
          this.sharedListeners.delete(listener);
        };
      },
    };
  }

  /** Isolated per-node replica with NO cross-node sync — proves dedup NEVER relies on Folio locking. */
  createIsolatedReplica(actorId: string): Replica {
    const data = new Map<string, Map<string, (string | null)[]>>();
    const vectors = new Map<string, Record<string, number>>();
    const listeners = new Set<(scope: string, keys: readonly string[]) => void>();
    return {
      get: (scope, key) => data.get(scope)?.get(key) ?? [],
      scan: (scope, prefix) => {
        const bucket = data.get(scope);
        const out: Array<[string, readonly (string | null)[]]> = [];
        if (bucket) {
          for (const [k, v] of bucket.entries()) {
            if (k.startsWith(prefix)) out.push([k, v]);
          }
        }
        return out;
      },
      write: async (scope, changes: readonly Mutation[]) => {
        let bucket = data.get(scope);
        if (!bucket) {
          bucket = new Map();
          data.set(scope, bucket);
        }
        const keys: string[] = [];
        for (const c of changes) {
          keys.push(c.key);
          bucket.set(c.key, [c.value]);
        }
        const vec = vectors.get(scope) ?? {};
        vec[actorId] = (vec[actorId] ?? 0) + changes.length;
        vectors.set(scope, vec);
        for (const l of listeners) l(scope, keys);
      },
      vector: (scope) => ({ ...(vectors.get(scope) ?? {}) }),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  }
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-sched-coord-'));
  tempDirs.push(dir);
  return dir;
}

function makeIdentity(instanceId: string, deviceId: string, accountId = 'acc-1'): Identity {
  return {
    issuerId: 'tandem-test',
    accountId,
    networkId: 'net-sched-1',
    appId: 'yuri',
    deviceId,
    instanceId,
  };
}

function makeDummyBus(): CanonicalEventBusService {
  let seq = 0;
  return {
    publish: (input) =>
      Effect.sync(() => ({
        seq: ++seq,
        id: `ev_${seq}`,
        type: input.type,
        timestamp: Date.now(),
        instanceId: input.instanceId ?? 'local',
        directory: input.directory,
        sessionId: input.sessionId,
        targetHostId: input.targetHostId,
        properties: input.properties ?? {},
      })),
    replaySince: () => Effect.succeed([]),
    latestSeq: () => Effect.succeed(seq),
    subscribe: () => {
      throw new Error('not_used');
    },
    createSseResponse: () => {
      throw new Error('not_used');
    },
  };
}

function makeCountingScriptRunner(counter: { calls: Array<{ node: string; taskId: string; scheduledAt?: number }> }, nodeLabel: string): ScriptRunner {
  let seq = 0;
  return {
    start: async (request: ScriptRunRequest): Promise<ScriptRunHandle> => {
      const runId = `run_${nodeLabel}_${++seq}`;
      counter.calls.push({
        node: nodeLabel,
        taskId: request.task?.taskId ?? 'unknown',
        scheduledAt: request.scheduledAt,
      });
      const startedAt = Date.now();
      return {
        runId,
        done: Promise.resolve({
          runId,
          status: 'success',
          startedAt,
          finishedAt: startedAt + 5,
          durationMs: 5,
          result: { outputSummary: `ran on ${nodeLabel}` },
          trace: [],
          logs: '',
        }),
      };
    },
    cancel: () => false,
    isTaskRunning: () => false,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Scheduled tasks swarm authority coordination & dual-instance concurrency', () => {
  it('guarantees single acceptance under concurrent dual-instance triggers via sole authority without relying on Folio locking', async () => {
    const mesh = new DualInstanceMesh();
    const idA = makeIdentity('inst-auth-a', 'dev-a');
    const idB = makeIdentity('inst-peer-b', 'dev-b');
    const callerA: Caller = { principal: idA, signal: new AbortController().signal };
    const callerB: Caller = { principal: idB, signal: new AbortController().signal };

    // Deliberately use ISOLATED replicas (zero Folio sync between A and B)
    // to prove concurrency dedup is enforced by sole authority over 'worker', NEVER by Folio merge.
    const nodeA = createGatewayAutomation(
      { network: mesh.createNetwork(idA), replica: mesh.createIsolatedReplica('a'), dataDir: makeTempDir() },
      { worker: { enabled: true }, autoRecover: false },
    );
    const nodeB = createGatewayAutomation(
      { network: mesh.createNetwork(idB), replica: mesh.createIsolatedReplica('b'), dataDir: makeTempDir() },
      { worker: { enabled: true }, autoRecover: false },
    );
    await Promise.all([nodeA.ready, nodeB.ready]);

    const input = {
      taskId: 'daily-summary',
      scheduleRevision: 'rev-1',
      scheduledInstant: '2026-12-31T08:00:00.000Z',
      authorityInstanceId: 'inst-auth-a',
    };

    // Fire 6 concurrent triggers across BOTH instances at the exact same instant
    const outcomes = await Promise.all([
      nodeA.triggerScheduledRun(callerA, input),
      nodeB.triggerScheduledRun(callerB, input),
      nodeB.triggerScheduledRun(callerB, input),
      nodeA.triggerScheduledRun(callerA, input),
      nodeB.triggerScheduledRun(callerB, input),
      nodeA.triggerScheduledRun(callerA, input),
    ]);

    const accepted = outcomes.filter((o) => o.accepted);
    const deduplicated = outcomes.filter((o) => o.deduplicated);
    expect(accepted).toHaveLength(1);
    expect(deduplicated).toHaveLength(5);
    expect(outcomes.every((o) => o.record?.acceptedByInstanceId === 'inst-auth-a')).toBe(true);

    await Promise.all([nodeA.close(), nodeB.close()]);
  });

  it('wires two real makeScheduledTasksService instances concurrently via permissions.ts worker grant so only sole authority runs the script once', async () => {
    const mesh = new DualInstanceMesh();
    const idA = makeIdentity('inst-sched-a', 'dev-a');
    const idB = makeIdentity('inst-sched-b', 'dev-b');
    const dirA = makeTempDir();
    const dirB = makeTempDir();

    const polA = await openDevicePolicies(dirA, mesh.createNetwork(idA));
    const polB = await openDevicePolicies(dirB, mesh.createNetwork(idB));
    polA.update({ deviceId: 'dev-b', access: 'delegate', allowedServices: ['worker', 'folio'], expectedRevision: 0 });
    polB.update({ deviceId: 'dev-a', access: 'delegate', allowedServices: ['worker', 'folio'], expectedRevision: 0 });

    const nowRef = { value: Date.parse('2026-12-31T07:59:00.000Z') };
    const clock = () => nowRef.value;
    const execCounter = { calls: [] as Array<{ node: string; taskId: string; scheduledAt?: number }> };

    const dbA = await openSqliteDb(path.join(dirA, 'scheduled.sqlite'));
    const dbB = await openSqliteDb(path.join(dirB, 'scheduled.sqlite'));
    const schedA = makeScheduledTasksService({
      config: buildGatewayConfig({ dataDir: dirA, devMode: false, runtime: 'test' }),
      db: dbA,
      bus: makeDummyBus(),
      clock,
      scriptRunner: () => makeCountingScriptRunner(execCounter, 'nodeA'),
    });
    const schedB = makeScheduledTasksService({
      config: buildGatewayConfig({ dataDir: dirB, devMode: false, runtime: 'test' }),
      db: dbB,
      bus: makeDummyBus(),
      clock,
      scriptRunner: () => makeCountingScriptRunner(execCounter, 'nodeB'),
    });

    const replicaA = mesh.createSharedReplica('a');
    const replicaB = mesh.createSharedReplica('b');
    const autoA = createGatewayAutomation(
      { network: polA.network, replica: replicaA, dataDir: dirA },
      { scheduledTasks: schedA, worker: { enabled: true }, clock, autoRecover: false },
    );
    const autoB = createGatewayAutomation(
      { network: polB.network, replica: replicaB, dataDir: dirB },
      { scheduledTasks: schedB, worker: { enabled: true }, clock, autoRecover: false },
    );
    await Promise.all([autoA.ready, autoB.ready]);

    // Both nodes hold the same task definition owned by authority 'inst-sched-a'
    const taskSpec = {
      id: 'task-morning',
      name: 'Morning Digest',
      schedule: { kind: 'daily' as const, times: ['08:00'], timezone: 'UTC' },
      execution: { kind: 'script' as const, source: 'return { outputSummary: "ok" };' },
      ownerInstanceId: 'inst-sched-a',
    };
    await schedA.upsert('', taskSpec);
    await schedB.upsert('', taskSpec);

    // Advance clock to exact slot and tick BOTH real schedulers concurrently
    nowRef.value = Date.parse('2026-12-31T08:00:00.000Z');
    await Promise.all([schedA.tick(), schedB.tick()]);

    // Script MUST execute strictly ONCE on sole authority nodeA, NEVER on nodeB
    expect(execCounter.calls).toHaveLength(1);
    expect(execCounter.calls[0]!.node).toBe('nodeA');
    expect(execCounter.calls[0]!.taskId).toBe('task-morning');

    // Replicated schedule scope reflects the accepted/completed logical run
    const schedScope = 'swarm.automation.schedule.net-sched-1';
    const replicatedEntries = [...replicaB.scan(schedScope, '')];
    expect(replicatedEntries.length).toBeGreaterThanOrEqual(1);

    // Next day slot: non-authority B ticks FIRST (clock skew), then authority A ticks later -> still executes ONCE on A!
    nowRef.value = Date.parse('2027-01-01T08:00:00.000Z');
    await schedB.tick();
    await schedA.tick();
    expect(execCounter.calls).toHaveLength(2);
    expect(execCounter.calls[1]!.node).toBe('nodeA');

    await Promise.all([autoA.close(), autoB.close()]);
    dbA.close();
    dbB.close();
    polA.close();
    polB.close();
  });

  it('never executes locally or resends when authority is offline or delivery is unknown, and queries receipt after reconnect', async () => {
    const mesh = new DualInstanceMesh();
    const idA = makeIdentity('inst-off-a', 'dev-a');
    const idB = makeIdentity('inst-off-b', 'dev-b');
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    const callerB: Caller = { principal: idB, signal: new AbortController().signal };

    const nowRef = { value: Date.parse('2026-12-31T07:59:00.000Z') };
    const clock = () => nowRef.value;
    const execCounter = { calls: [] as Array<{ node: string; taskId: string; scheduledAt?: number }> };

    const dbB = await openSqliteDb(path.join(dirB, 'scheduled.sqlite'));
    const schedB = makeScheduledTasksService({
      config: buildGatewayConfig({ dataDir: dirB, devMode: false, runtime: 'test' }),
      db: dbB,
      bus: makeDummyBus(),
      clock,
      scriptRunner: () => makeCountingScriptRunner(execCounter, 'nodeB'),
    });

    const autoA = createGatewayAutomation(
      { network: mesh.createNetwork(idA), replica: mesh.createIsolatedReplica('a'), dataDir: dirA },
      { worker: { enabled: true }, clock, autoRecover: false },
    );
    const autoB = createGatewayAutomation(
      { network: mesh.createNetwork(idB), replica: mesh.createIsolatedReplica('b'), dataDir: dirB },
      { scheduledTasks: schedB, worker: { enabled: true }, clock, autoRecover: false },
    );
    await Promise.all([autoA.ready, autoB.ready]);

    await schedB.upsert('', {
      id: 'task-off',
      name: 'Offline Guard',
      schedule: { kind: 'daily' as const, times: ['08:00'], timezone: 'UTC' },
      execution: { kind: 'script' as const, source: 'return {};' },
      ownerInstanceId: 'inst-off-a',
    });

    // 1. Authority A goes offline -> B ticks -> MUST NOT run locally
    mesh.offlineInstances.add('inst-off-a');
    nowRef.value = Date.parse('2026-12-31T08:00:00.000Z');
    await schedB.tick();
    expect(execCounter.calls).toHaveLength(0);

    // 2. Authority A is online, accepts trigger, but response drops mid-flight (delivery unknown)
    mesh.offlineInstances.delete('inst-off-a');
    mesh.dropResponseAfterCallForInstance = 'inst-off-a';
    const unknownTrigger = {
      taskId: 'task-off',
      scheduleRevision: 'rev-1',
      scheduledInstant: '2026-12-31T09:00:00.000Z',
      authorityInstanceId: 'inst-off-a',
    };
    const unknownRes = await autoB.triggerScheduledRun(callerB, unknownTrigger);
    expect(unknownRes.accepted).toBe(false);
    expect(unknownRes.unknown).toBe(true);
    expect(execCounter.calls).toHaveLength(0);

    // Re-calling trigger while in unknown state MUST NOT resend a second trigger request!
    const countBeforeRetry = mesh.networkRequestCount;
    const secondCallWhileUnknown = await autoB.triggerScheduledRun(callerB, unknownTrigger);
    expect(secondCallWhileUnknown.accepted).toBe(false);
    expect(secondCallWhileUnknown.unknown).toBe(true);
    expect(mesh.networkRequestCount).toBe(countBeforeRetry);

    // 3. Network recovers -> queryScheduledRunReceipt verifies authority actually accepted it
    mesh.dropResponseAfterCallForInstance = null;
    const receipt = await autoB.queryScheduledRunReceipt(unknownTrigger);
    expect(receipt.status).toBe('accepted');
    expect(receipt.acceptedByInstanceId).toBe('inst-off-a');

    await Promise.all([autoA.close(), autoB.close()]);
    dbB.close();
  });

  it('preserves standalone scheduled-tasks behavior before binding and cleanly falls back to standalone after swarm closes', async () => {
    const dir = makeTempDir();
    const nowRef = { value: Date.parse('2026-12-31T07:59:00.000Z') };
    const clock = () => nowRef.value;
    const execCounter = { calls: [] as Array<{ node: string; taskId: string; scheduledAt?: number }> };

    const db = await openSqliteDb(path.join(dir, 'scheduled.sqlite'));
    const sched = makeScheduledTasksService({
      config: buildGatewayConfig({ dataDir: dir, devMode: false, runtime: 'test' }),
      db,
      bus: makeDummyBus(),
      clock,
      scriptRunner: () => makeCountingScriptRunner(execCounter, 'standalone'),
    });

    await sched.upsert('', {
      id: 'task-local',
      name: 'Local Only',
      schedule: { kind: 'daily' as const, times: ['08:00', '09:00', '10:00'], timezone: 'UTC' },
      execution: { kind: 'script' as const, source: 'return {};' },
    });

    // 1. Standalone before swarm binding works identically to original behavior
    nowRef.value = Date.parse('2026-12-31T08:00:00.000Z');
    await sched.tick();
    expect(execCounter.calls).toHaveLength(1);

    // 2. Bind swarm automation -> runs under authority coordination at 09:00
    const mesh = new DualInstanceMesh();
    const id = makeIdentity('inst-solo', 'dev-solo');
    const auto = createGatewayAutomation(
      { network: mesh.createNetwork(id), replica: mesh.createSharedReplica('solo'), dataDir: dir },
      { scheduledTasks: sched, worker: { enabled: true }, clock, autoRecover: false },
    );
    await auto.ready;
    expect(sched.getSwarmCoordinator()).not.toBeNull();

    nowRef.value = Date.parse('2026-12-31T09:00:00.000Z');
    await sched.tick();
    expect(execCounter.calls).toHaveLength(2);

    // 3. Close swarm automation -> automatically unbinds coordinator -> standalone fallback at 10:00 works
    await auto.close();
    expect(sched.getSwarmCoordinator()).toBeNull();

    nowRef.value = Date.parse('2026-12-31T10:00:00.000Z');
    await sched.tick();
    expect(execCounter.calls).toHaveLength(3);

    db.close();
  });
});
