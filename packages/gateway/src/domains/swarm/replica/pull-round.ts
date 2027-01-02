import type { Identity, Offer, TransferCost } from '../contracts.ts';
import { isSignedEnvelopeShape } from './auth.ts';
import { recoverCheckpoints } from './checkpoint-sync.ts';
import type { ReplicaDiagnostic, ReportDiagnostic } from './diagnostics.ts';
import { opsEquivalent } from './folio-loader.ts';
import type { FetchAction, FolioPlanner, OpenPlanner, PlannerSource } from './planner-contract.ts';
import type { SyncHostPort } from './sync-protocol.ts';
import type { FolioOp, FolioVector, ScopeCoverage, SignedEnvelope } from './types.ts';

export type PullReceipt = { scope: string; batchId: string; vector: FolioVector };

export interface PullPeer {
  offer: Offer;
  peerPrincipal: Identity;
  signal: AbortSignal;
  coverage: ScopeCoverage[];
  pulled: number;
  attachReceipt?: (receipt: PullReceipt) => false | (() => boolean);
}

export type Post = (peer: PullPeer, path: string, payload: unknown, signal: AbortSignal, onStream?: (id: string) => void) =>
  Promise<{ status: number; data: Record<string, unknown> }>;
type Outcomes = Map<string, string | undefined>;
type Lease = {
  action: FetchAction;
  peer: PullPeer;
  controller: AbortController;
  streamId?: string;
  received?: { batchId: string; envelopes: SignedEnvelope[]; bytes: number; duplicates: FolioOp[]; duplicateBytes: number };
};

function covered(required: FolioVector, vector: FolioVector): boolean {
  return Object.entries(required).every(([actor, n]) => !n || (Object.hasOwn(vector, actor) && vector[actor]! >= n));
}

function oneSharedEdit(peers: PullPeer[], host: SyncHostPort): boolean {
  const first = peers[0]?.coverage[0];
  if (!first || peers.length < 2 || peers.some(p => p.coverage.length !== 1)) return false;
  const have = host.getScopeVector(first.scope);
  const missing = Object.entries(first.applied).filter(([actor, n]) => !Object.hasOwn(have, actor) || n > have[actor]!);
  if (missing.length !== 1) return false;
  const [actor, next] = missing[0]!;
  if (!Object.hasOwn(have, actor) || have[actor]! + 1 !== next) return false;
  return peers.every(({ coverage: [c] }) => c?.scope === first.scope && c.applied[actor] === next &&
    c.available?.some(r => r.actor === actor && r.fromInclusive <= next && r.throughInclusive >= next) &&
    Object.entries(c.applied).every(([key, n]) => key === actor || (Object.hasOwn(have, key) && n <= have[key]!)));
}

function costOf(sample: TransferCost): PlannerSource['cost'] {
  const metric = (n?: number) => n !== undefined && n >= 0 && Number.isSafeInteger(Math.round(n)) ? Math.round(n) : undefined;
  return {
    setupMs: metric(sample.setupMs), rttMs: metric(sample.rttMs), receiveBps: metric(sample.goodputBps),
    queueMs: metric(sample.queueMs), sharedBudgetRef: sample.sharedBudgetRef,
  };
}

function classify(scope: string): ReplicaDiagnostic['scopeClass'] {
  if (scope.startsWith('catalog:') || scope === 'catalog') return scope.includes(':body') ? 'body' : 'catalog';
  if (scope.startsWith('config:')) return 'config';
  if (scope.startsWith('swarm.knowledge.')) return 'knowledge';
  return 'other';
}

/** Only newly owned peer runs join. A coalesced caller never reserves a second discovery slot. */
export class PullRound {
  private readonly controllers = new Set<AbortController>();
  private readonly peers: PullPeer[] = [];
  private readonly waiting: (() => void)[] = [];
  private available = 2;
  private discovering = 0;
  private discoveryWindow?: ReturnType<typeof setTimeout>;
  private early?: Promise<Outcomes>;
  private cut = 0;
  private finish!: (result: Outcomes | Promise<Outcomes>) => void;
  private readonly result = new Promise<Outcomes>(resolve => { this.finish = resolve; });
  private legacy = Promise.resolve();
  rolledBack = false;

  constructor(
    private readonly host: SyncHostPort,
    private readonly open: OpenPlanner,
    private readonly clock: () => number,
    private readonly post: Post,
    private readonly report?: ReportDiagnostic,
  ) {}

  rollback(): void {
    this.rolledBack = true;
    for (const controller of this.controllers) controller.abort();
  }

  private acquire(): Promise<void> {
    if (!this.available) return new Promise(resolve => this.waiting.push(resolve));
    this.available--;
    return Promise.resolve();
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.available++;
  }

  async limit<T>(run: () => Promise<T>): Promise<T> {
    await this.acquire();
    try { return await run(); } finally { this.release(); }
  }

  singleSource<T>(run: () => Promise<T>): Promise<T> {
    const result = this.legacy.then(run);
    this.legacy = result.then(() => {}, () => {});
    return result;
  }

  join(controller: AbortController) {
    this.controllers.add(controller);
    this.discovering++;
    const index = this.controllers.size - 1;
    let arrived = false;
    const arrive = (peer?: PullPeer) => {
      if (!arrived) {
        arrived = true;
        if (peer) this.peers[index] = peer;
        this.release();
        if (--this.discovering === 0) {
          clearTimeout(this.discoveryWindow);
          this.finish(this.finishDiscovery());
        } else if (!this.discoveryWindow && peer?.coverage.some(c => c.available?.length &&
            !covered(c.applied, this.host.getScopeVector(c.scope)))) {
          // Let already runnable coverage responses join, without a fixed delay for a small edit.
          this.discoveryWindow = setTimeout(() => {
            this.early = this.plan(this.peers.filter(p => !p.signal.aborted));
          }, 0);
        }
      }
      return this.result;
    };
    return {
      ready: this.acquire(),
      get arrived() { return arrived; },
      arrive,
      leave: () => { this.controllers.delete(controller); if (!arrived) void arrive(); },
    };
  }

  private async finishDiscovery(): Promise<Outcomes> {
    const previous = await this.early;
    const peers = this.peers.filter(p => !p.signal.aborted);
    // Warm one-edit reconciliation uses the existing serialized incremental exchange. The next
    // peer recomputes its diff after the first durable commit, so only one want goes on the wire.
    if (!previous && oneSharedEdit(peers, this.host)) return new Map();
    const outcomes = await this.plan(peers, previous);
    if (previous) for (const [scope, result] of previous) if (!outcomes.has(scope)) outcomes.set(scope, result);
    return outcomes;
  }

  private allowed(peer: PullPeer, scope: string): boolean {
    const { auth } = this.host;
    return !peer.signal.aborted && peer.offer.expiresAt > this.host.now() &&
      (auth.canPeerAccess(peer.peerPrincipal, scope, 'write', 'outbound') ||
       auth.canPeerAccess(peer.peerPrincipal, scope, 'forward', 'outbound'));
  }

  private async plan(peers: PullPeer[], previous?: Outcomes): Promise<Outcomes> {
    const host = this.host;
    const outcomes: Outcomes = new Map();
    if (host.checkpointParts && !this.rolledBack && peers.some(p => p.coverage.some(c => c.checkpointId))) {
      await recoverCheckpoints(host, peers, this.post, this.report);
    }
    const goals = new Map<string, Map<string, number>>();
    for (const peer of peers) {
      for (const cov of peer.coverage) {
        // Vector-only coverage cannot prove the corresponding journal is still available.
        if (!cov.available || previous?.get(cov.scope) === 'storage') continue;
        const goal = goals.get(cov.scope) ?? new Map<string, number>();
        for (const [actor, seq] of Object.entries(cov.applied)) goal.set(actor, Math.max(seq, goal.get(actor) ?? 0));
        goals.set(cov.scope, goal);
      }
    }
    const targets = Array.from(goals, ([scope, goal]) => ({ scope, formatEpoch: 1, required: Object.fromEntries(goal) }))
      .filter(t => !covered(t.required, host.getScopeVector(t.scope)));
    if (!targets.length || this.rolledBack) return outcomes;
    const policyEpoch = host.auth.policyEpoch;
    const scopes = new Set(targets.map(t => t.scope));
    const sources: PlannerSource[] = [];
    const byRef = new Map<string, PullPeer>();
    for (const peer of peers) {
      const coverage = peer.coverage.filter(c => c.available && scopes.has(c.scope) && this.allowed(peer, c.scope));
      if (!coverage.length) continue;
      const ref = `s${this.peers.indexOf(peer)}`;
      byRef.set(ref, peer);
      sources.push({ ref, policyEpoch, coverage, expiresAt: this.clock() + Math.max(0, peer.offer.expiresAt - host.now()) });
    }
    try {
      const samples = host.network.estimate?.([...byRef.values()].map(p => p.offer), { goal: 'bulk', direction: 'receive' });
      if (samples) {
        const estimates = new Map(samples.map(sample => [sample.instanceId, sample]));
        for (const source of sources) {
          const sample = estimates.get(byRef.get(source.ref)!.offer.instanceId);
          if (sample) source.cost = costOf(sample);
        }
      }
    } catch { /* A missing local estimate never changes eligibility. */ }

    const { issuerId, accountId, networkId, appId } = host.network.self;
    const { maxBatchBytes, maxBatchOps } = host;
    let plan: FolioPlanner | undefined;
    try {
      plan = this.open({
        binding: JSON.stringify([issuerId, accountId, networkId, appId]), policyEpoch, targets,
        durableState: targets.map(({ scope }) => ({ scope, vector: host.getScopeVector(scope), revision: host.getMutationVersion([scope]) })),
        budget: { maxSources: 2, maxInFlightBytes: maxBatchBytes * 2, maxStagedBytes: maxBatchBytes * 3,
          maxBatchBytes, maxBatchOps, leaseMs: 30_000 },
      });
      plan.update(sources, this.clock());
      this.cut++;
      await this.drive(plan, byRef, policyEpoch, outcomes);
    } catch {
      for (const scope of scopes) outcomes.set(scope, 'planner_failed');
    } finally {
      plan?.close();
    }
    for (const { scope, required } of targets) {
      if (!outcomes.has(scope)) outcomes.set(scope, covered(required, host.getScopeVector(scope)) ? undefined : 'missing_source');
    }
    return outcomes;
  }

  private async fetch(lease: Lease, onStream: (id: string) => void): Promise<NonNullable<Lease['received']>> {
    const { peer, action, controller } = lease;
    const { scope, ranges, byteLimit } = action;
    if (!this.allowed(peer, scope)) throw new Error('permission');
    const { status, data } = await this.post(peer, '/v1/want', {
      scope, ranges, byteBudget: byteLimit, maxOps: this.host.maxBatchOps,
    }, AbortSignal.any([controller.signal, peer.signal]), onStream);
    if (status !== 200 || data.type !== 'ops' || data.scope !== scope || typeof data.batchId !== 'string' ||
        !Array.isArray(data.envelopes) || !data.envelopes.length || data.envelopes.length > this.host.maxBatchOps) {
      throw new Error('source_lost');
    }
    const envelopes: SignedEnvelope[] = [];
    const seen = new Map<string, FolioOp>();
    const duplicates: FolioOp[] = [];
    let duplicateBytes = 0;
    let bytes = 0;
    for (const env of data.envelopes) {
      if (!isSignedEnvelopeShape(env) || !ranges.some(r => r.actor === env.op.actor &&
          env.op.seq >= r.fromInclusive && env.op.seq <= r.throughInclusive) ||
          !this.host.auth.verifyIncomingEnvelope(env, peer.peerPrincipal, scope, 'outbound').valid) throw new Error('verification');
      const size = Buffer.byteLength(JSON.stringify(env));
      if (bytes + duplicateBytes + size > byteLimit) throw new Error('verification');
      const id = `${env.op.actor}:${env.op.seq}`;
      const previous = seen.get(id);
      if (previous) {
        if (!opsEquivalent(previous, env.op)) throw new Error('verification');
        duplicates.push(env.op);
        duplicateBytes += size;
        continue;
      }
      seen.set(id, env.op);
      bytes += size;
      envelopes.push(env);
    }
    return { batchId: data.batchId, envelopes, bytes, duplicates, duplicateBytes };
  }

  private async drive(plan: FolioPlanner, peers: Map<string, PullPeer>, epoch: number, outcomes: Outcomes): Promise<void> {
    const { host, clock } = this;
    const leases = new Map<string, Lease>();
    const receipts = new Map<PullPeer, Promise<void>>();
    const flushes = new Set<ReturnType<typeof setTimeout>>();
    const events: (() => void)[] = [];
    const works = new Map<string, string>();
    const reusedBytes = new Map<string, number>();
    // Rebase invalidates leases but may immediately issue the exact same read. Retain only
    // those verified buffers until the next action list, under the same staging budget.
    const rebased: Lease[] = [];
    let wake: (() => void) | undefined;
    let done = false;
    const enqueue = (fn: () => void) => { if (!done) { events.push(fn); wake?.(); } };
    const notify = (lease: Lease, phase: ReplicaDiagnostic['phase'], waitReason?: ReplicaDiagnostic['waitReason']) => {
      if (!this.report) return;
      const { scope, sourceRef, lease: attemptRef } = lease.action;
      if (!works.has(scope)) works.set(scope, `${this.cut}/w${works.size}`);
      const metrics = phase === 'route' ? undefined : plan.progress().find(p => p.scope === scope);
      this.report({ phase, workRef: works.get(scope), attemptRef: `${this.cut}/${attemptRef}`, sourceRef, scopeClass: classify(scope), waitReason,
        streamId: lease.streamId,
        sourceDeviceId: lease.peer.offer.deviceId, missingRanges: metrics?.missingRanges, inFlightBytes: metrics?.inFlightBytes,
        stagedBytes: metrics?.stagedBytes, receivedBytes: metrics && metrics.receivedBytes - (reusedBytes.get(scope) ?? 0),
        duplicateBytes: metrics?.duplicateBytes,
        reassignedBytes: metrics?.reassignedBytes, uniqueAppliedOps: metrics?.uniqueAppliedOps });
    };
    const release = (lease: Lease) => {
      leases.delete(lease.action.lease);
      lease.controller.abort();
    };
    const fail = (lease: Lease, reason: ReplicaDiagnostic['waitReason']) => {
      if (!leases.has(lease.action.lease)) return;
      if (lease.received && reason === 'permission') outcomes.set(lease.action.scope, 'peer_unauthorized');
      release(lease);
      plan.report({ type: 'failed', lease: lease.action.lease, reason: reason ?? 'source_lost' }, clock());
      notify(lease, 'release', reason);
    };
    const onAbort = () => enqueue(() => {
      for (const lease of leases.values()) if (lease.peer.signal.aborted) fail(lease, 'permission');
    });
    for (const peer of peers.values()) peer.signal.addEventListener('abort', onAbort, { once: true });
    try {
      while (!this.rolledBack && !host.isPaused() && host.auth.policyEpoch === epoch) {
        for (const event of events.splice(0)) event();
        let nextWake: number | undefined;
        let advanced = false;
        const actions = plan.next(clock());
        for (const action of actions) {
          if (action.type === 'complete') return;
          if (action.type === 'wait') { nextWake = action.nextWake; continue; }
          if (action.type === 'release') {
            const lease = leases.get(action.lease);
            if (lease) {
              if (action.reason === 'rebase' && lease.received) rebased.push(lease);
              release(lease);
              notify(lease, 'release', action.reason === 'rebase' ? undefined : 'source_lost');
            }
            advanced = true;
            continue;
          }
          if (action.type === 'fetch') {
            if (outcomes.has(action.scope)) {
              plan.report({ type: 'failed', lease: action.lease, reason: 'storage' }, clock());
              advanced = true;
              continue;
            }
            const peer = peers.get(action.sourceRef);
            if (!peer) throw new Error('unknown_source');
            const lease: Lease = { peer, action, controller: new AbortController() };
            leases.set(action.lease, lease);
            notify(lease, 'fetch');
            const reusable = rebased.find(old => old.peer === peer && old.action.scope === action.scope &&
              old.action.ranges.length === action.ranges.length && old.action.ranges.every((r, i) =>
                action.ranges[i]?.actor === r.actor && action.ranges[i]?.fromInclusive === r.fromInclusive &&
                action.ranges[i]?.throughInclusive === r.throughInclusive));
            const fetch = () => this.fetch(lease, id => {
              if (done || peer.signal.aborted || leases.get(action.lease) !== lease || lease.streamId === id) return;
              lease.streamId = id;
              notify(lease, 'route');
            });
            const previous = receipts.get(peer);
            const read = reusable?.received ? Promise.resolve(reusable.received) : previous ? previous.then(fetch) : fetch();
            void read.then(received => enqueue(() => {
              if (leases.get(action.lease) !== lease || clock() >= action.expiresAt) return;
              if (!this.allowed(peer, action.scope)) return fail(lease, 'permission');
              lease.received = received;
              try {
                plan.report({ type: 'received', lease: action.lease, ops: received.envelopes.map(e => e.op), bytes: received.bytes }, clock());
                if (reusable) reusedBytes.set(action.scope, (reusedBytes.get(action.scope) ?? 0) + received.bytes);
                else if (received.duplicates.length) {
                  plan.report({ type: 'received', lease: action.lease, ops: received.duplicates, bytes: received.duplicateBytes }, clock());
                }
              } catch { return fail(lease, 'verification'); }
              notify(lease, 'received');
            }), err => enqueue(() => fail(lease, err?.message === 'verification' ? 'verification' : 'source_lost')));
            advanced = true;
            continue;
          }
          const lease = leases.get(action.batchRef);
          const { scope, expectedRevision } = action;
          // A failed durable transaction may be offered for retry. Keep it unconfirmed until the next reconciliation.
          if (outcomes.has(scope)) continue;
          if (!lease?.received || lease.action.scope !== scope) throw new Error('unverified_batch');
          const { envelopes, batchId } = lease.received;
          const { peer } = lease;
          if (action.ops.length !== envelopes.length || !action.ops.every((op, i) => opsEquivalent(op, envelopes[i]!.op))) {
            fail(lease, 'verification');
            continue;
          }
          const revision = () => host.getMutationVersion([scope]);
          const guard = () => {
            if (revision() !== expectedRevision || this.rolledBack || host.isPaused() || host.auth.policyEpoch !== epoch ||
                !this.allowed(peer, scope) || envelopes.some(env => !host.auth.verifyIncomingEnvelope(env, peer.peerPrincipal, scope, 'outbound').valid)) {
              throw new Error('stale_commit');
            }
          };
          advanced = true;
          notify(lease, 'commit');
          let candidate;
          try {
            candidate = await host.applyRemoteEnvelopes(scope, batchId, envelopes, guard);
          } catch (error) {
            if (error instanceof Error && error.message === 'stale_commit' && revision() !== expectedRevision) {
              plan.report({ type: 'rebase', scope, revision: revision(), vector: host.getScopeVector(scope) }, clock());
              continue;
            }
            const denied = peer.signal.aborted || !this.allowed(peer, scope);
            if (!denied) outcomes.set(scope, 'storage');
            fail(lease, denied ? 'permission' : 'storage');
            continue;
          }
          peer.pulled += candidate.accepted.length;
          plan.report({ type: 'committed', batchRef: action.batchRef, durableRevision: revision(), applied: candidate.nextVector }, clock());
          notify(lease, 'applied');
          release(lease);
          if (peer.offer.metadata.pullAck === 1 && this.allowed(peer, scope) && epoch === host.auth.policyEpoch) {
            // Keep a single receipt in flight per source. Other partitions can still commit.
            const previous = receipts.get(peer);
            if (previous) await previous;
            if (!this.allowed(peer, scope) || epoch !== host.auth.policyEpoch) continue;
            const vector = Object.fromEntries(envelopes.map(({ op }) => [op.actor, op.seq]));
            const send = () => {
              const receipt = this.post(peer, '/v1/applied', { scope, batchId, vector }, peer.signal)
                .then(({ status }) => { if (status !== 200) notify(lease, 'wait', 'upstream_ack'); },
                  () => { if (!peer.signal.aborted) notify(lease, 'wait', 'upstream_ack'); })
                .finally(() => { receipts.delete(peer); });
              receipts.set(peer, receipt);
            };
            const detach = !this.discovering && peer.attachReceipt?.({ scope, batchId, vector });
            if (!detach) send();
            else if (leases.size) {
              // No wait on the fast path. If another source stalls, flush the receipt independently
              // at the next turn instead of holding it until the other lease expires.
              const timer = setTimeout(() => {
                flushes.delete(timer);
                if (detach() && this.allowed(peer, scope) && epoch === host.auth.policyEpoch) send();
              }, 0);
              flushes.add(timer);
            }
          }
        }
        rebased.length = 0;
        if (advanced || events.length) continue;
        if (!leases.size || ![...leases.values()].some(l => !l.received)) break;
        const deadline = nextWake ?? Math.min(...[...leases.values()].filter(l => !l.received).map(l => l.action.expiresAt));
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, Math.max(0, deadline - clock()));
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = undefined;
      }
    } finally {
      done = true;
      for (const timer of flushes) clearTimeout(timer);
      for (const peer of peers.values()) peer.signal.removeEventListener('abort', onAbort);
      for (const lease of leases.values()) release(lease);
      await Promise.all(receipts.values());
      plan.cancel();
    }
  }
}
