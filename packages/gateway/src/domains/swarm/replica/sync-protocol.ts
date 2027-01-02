import type { Caller, Handler, Identity, Network, Offer } from '../contracts.ts';
import {
  isSignedEnvelopeShape,
  type PolicyInvalidationEvent,
  type ReplicaAuthController,
} from './auth.ts';
import { normalizeVector, opsEquivalent, vectorsEqual } from './folio-loader.ts';
import type { ReplicaDiagnostics } from './diagnostics.ts';
import type { OpenPlanner } from './planner-contract.ts';
import { PullRound, type PullPeer, type PullReceipt } from './pull-round.ts';
import { PART_READ, type CheckpointParts } from './checkpoint-parts.ts';
import { recoverCheckpoints, serveCheckpoint } from './checkpoint-sync.ts';
import type { ReplicaStore } from './store.ts';
import {
  FOLIO_CONTRACT_ID,
  FOLIO_SERVICE_NAME,
  FOLIO_STATUS,
  FOLIO_SYNC_ORIGIN,
  FolioError,
  type CatchUpScopeStatus,
  type CatchUpSummary,
  type FolioDeltaCandidate,
  type FolioCheckpointManifest,
  type FolioOp,
  type FolioRange,
  type FolioVector,
  type PeerSyncResult,
  type ScopeCoverage,
  type SignedEnvelope,
  type SyncSummary,
} from './types.ts';

const DEFAULT_MAX_BATCH_OPS = 256;
const DEFAULT_MAX_BATCH_BYTES = 262_144;
const PROTOCOL_VERSION = 1;

export interface SyncHostPort {
  readonly checkpointParts?: CheckpointParts;
  readonly installRecovery?: (manifest: FolioCheckpointManifest, parts: ReadonlyMap<string, Uint8Array>, guard: () => void) => Promise<unknown>;
  readonly diagnostics?: ReplicaDiagnostics;
  readonly openPlanner?: OpenPlanner;
  readonly multiSource?: boolean;
  readonly monotonicNow?: () => number;
  readonly network: Network;
  readonly discoveryScope?: string;
  readonly store: ReplicaStore;
  readonly auth: ReplicaAuthController;
  readonly maxBatchOps: number;
  readonly maxBatchBytes: number;
  readonly now: () => number;
  readonly isPaused: () => boolean;
  readonly onSyncCompleted?: (summary: SyncSummary) => void;
  readonly listScopes: () => readonly string[];
  readonly getScopeVector: (scope: string) => FolioVector;
  readonly getMutationVersion: (scopes?: readonly string[]) => number;
  readonly applyRemoteEnvelopes: (
    scope: string,
    batchId: string,
    envelopes: readonly SignedEnvelope[],
    guard?: () => void,
  ) => Promise<FolioDeltaCandidate>;
}

interface InFlightSyncEntry {
  pendingReceipt?: PullReceipt;
  readonly controller: AbortController;
  readonly deviceId: string;
  readonly instanceId: string;
  readonly policyEpoch: number;
}

interface PeerHelloSession {
  readonly deviceId: string;
  readonly instanceId: string;
  readonly offerId: string;
  readonly offerRevision: string;
  readonly localPolicyEpoch: number;
  readonly remotePolicyEpoch: number | undefined;
  readonly localPinVersion: number;
}

interface ActivePeerSyncRun {
  readonly peerKey: string;
  readonly deviceId: string;
  readonly offerId: string;
  readonly offerRevision: string;
  readonly isAllScopes: boolean;
  readonly coveredScopes: ReadonlySet<string>;
  readonly capturedMutationVersion: number;
  readonly capturedPolicyVersion: number;
  readonly syncedVersionByScope: Map<string, number>;
  invalidated: boolean;
  promise: Promise<PeerSyncResult>;
}

interface PeerWaitingDemand {
  allScopes: boolean;
  scopes: Set<string>;
}

interface OutboundAuthPlan {
  readonly allowed: true;
  readonly peerPrincipal: Identity;
  readonly scopePlan: { readonly allowedScopes: readonly string[]; readonly hasWildcard: boolean };
  readonly allowedForRequest: readonly string[];
  readonly isDynamicDiscovery: boolean;
}

function mergeRanges(ranges: readonly FolioRange[]): FolioRange[] {
  const byActor = new Map<string, Array<{ from: number; through: number }>>();
  for (const r of ranges) {
    if (!r.actor || r.fromInclusive <= 0 || r.throughInclusive < r.fromInclusive) continue;
    let list = byActor.get(r.actor);
    if (!list) {
      list = [];
      byActor.set(r.actor, list);
    }
    list.push({ from: r.fromInclusive, through: r.throughInclusive });
  }

  const out: FolioRange[] = [];
  for (const actor of [...byActor.keys()].sort()) {
    const list = byActor.get(actor)!;
    list.sort((a, b) => a.from - b.from || a.through - b.through);
    let cur = list[0]!;
    for (let i = 1; i < list.length; i += 1) {
      const next = list[i]!;
      if (next.from <= cur.through + 1) {
        cur.through = Math.max(cur.through, next.through);
      } else {
        out.push({ actor, fromInclusive: cur.from, throughInclusive: cur.through });
        cur = next;
      }
    }
    out.push({ actor, fromInclusive: cur.from, throughInclusive: cur.through });
  }
  return out;
}

export function computeVectorDiff(have: FolioVector, baseline: FolioVector): FolioRange[] {
  const ranges: FolioRange[] = [];
  const normHave = normalizeVector(have);
  const normBase = normalizeVector(baseline);
  for (const actor of Object.keys(normHave).sort()) {
    const remoteSeq = normHave[actor]!;
    const localSeq = Object.prototype.hasOwnProperty.call(normBase, actor) ? normBase[actor]! : 0;
    if (remoteSeq > localSeq) {
      ranges.push({
        actor,
        fromInclusive: localSeq + 1,
        throughInclusive: remoteSeq,
      });
    }
  }
  return ranges;
}

export function computeMissingDeps(ops: readonly FolioOp[], localVector: FolioVector): FolioRange[] {
  const normLocal = normalizeVector(localVector);
  const raw: FolioRange[] = [];

  for (const op of ops) {
    const haveActor = Object.prototype.hasOwnProperty.call(normLocal, op.actor) ? normLocal[op.actor]! : 0;
    if (op.seq > haveActor + 1) {
      raw.push({ actor: op.actor, fromInclusive: haveActor + 1, throughInclusive: op.seq - 1 });
    }
    if (op.deps && typeof op.deps === 'object') {
      for (const [depActor, depSeq] of Object.entries(op.deps)) {
        if (!Number.isInteger(depSeq) || depSeq <= 0) continue;
        const haveDep = Object.prototype.hasOwnProperty.call(normLocal, depActor) ? normLocal[depActor]! : 0;
        if (depSeq > haveDep) {
          raw.push({ actor: depActor, fromInclusive: haveDep + 1, throughInclusive: depSeq });
        }
      }
    }
  }
  return mergeRanges(raw);
}

/**
 * Orders a batch of SignedEnvelopes into a valid causal delivery sequence relative to `localVector`.
 * Never merges, alters, re-signs, or drops any envelope — real causal reduction & signature checks
 * remain 100% owned by the native Folio Blood core.
 */
export function orderEnvelopesCausally(
  envelopes: readonly SignedEnvelope[],
  localVector: FolioVector,
): SignedEnvelope[] {
  if (envelopes.length <= 1) return [...envelopes];

  const working = new Map<string, number>();
  for (const [actor, seq] of Object.entries(normalizeVector(localVector))) {
    working.set(actor, seq);
  }

  const remaining = [...envelopes].sort((a, b) =>
    a.op.actor < b.op.actor ? -1 : a.op.actor > b.op.actor ? 1 : a.op.seq - b.op.seq,
  );
  const ordered: SignedEnvelope[] = [];

  let progressed = true;
  while (remaining.length > 0 && progressed) {
    progressed = false;
    for (let i = 0; i < remaining.length; ) {
      const env = remaining[i]!;
      const op = env.op;
      const curActorSeq = working.get(op.actor) ?? 0;

      let depsReady = op.seq <= curActorSeq + 1;
      if (depsReady && op.deps && typeof op.deps === 'object') {
        for (const [depActor, depSeq] of Object.entries(op.deps)) {
          if (depSeq > (working.get(depActor) ?? 0)) {
            depsReady = false;
            break;
          }
        }
      }

      if (depsReady) {
        ordered.push(env);
        if (op.seq > curActorSeq) {
          working.set(op.actor, op.seq);
        }
        remaining.splice(i, 1);
        progressed = true;
      } else {
        i += 1;
      }
    }
  }

  for (const env of remaining) {
    ordered.push(env);
  }
  return ordered;
}

export function orderOpsCausally(ops: readonly FolioOp[], localVector: FolioVector): FolioOp[] {
  if (ops.length <= 1) return [...ops];

  const working = new Map<string, number>();
  for (const [actor, seq] of Object.entries(normalizeVector(localVector))) {
    working.set(actor, seq);
  }

  const remaining = [...ops].sort((a, b) =>
    a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : a.seq - b.seq,
  );
  const ordered: FolioOp[] = [];

  let progressed = true;
  while (remaining.length > 0 && progressed) {
    progressed = false;
    for (let i = 0; i < remaining.length; ) {
      const op = remaining[i]!;
      const curActorSeq = working.get(op.actor) ?? 0;
      let depsReady = op.seq <= curActorSeq + 1;
      if (depsReady && op.deps && typeof op.deps === 'object') {
        for (const [depActor, depSeq] of Object.entries(op.deps)) {
          if (depSeq > (working.get(depActor) ?? 0)) {
            depsReady = false;
            break;
          }
        }
      }
      if (depsReady) {
        ordered.push(op);
        if (op.seq > curActorSeq) working.set(op.actor, op.seq);
        remaining.splice(i, 1);
        progressed = true;
      } else {
        i += 1;
      }
    }
  }

  for (const op of remaining) ordered.push(op);
  return ordered;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isVector(v: unknown): v is FolioVector {
  return isRecord(v) && Object.entries(v).every(([actor, n]) =>
    actor.length > 0 && typeof n === 'number' && Number.isSafeInteger(n) && n >= 0);
}

function isValidRange(v: unknown): v is FolioRange {
  if (!isRecord(v)) return false;
  return (
    typeof v.actor === 'string' &&
    v.actor.length > 0 &&
    typeof v.fromInclusive === 'number' &&
    Number.isInteger(v.fromInclusive) &&
    v.fromInclusive > 0 &&
    typeof v.throughInclusive === 'number' &&
    Number.isInteger(v.throughInclusive) &&
    v.throughInclusive >= v.fromInclusive
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });
}

function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof FolioError && err.code === FOLIO_STATUS.ERR_CANCELLED) return true;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error && (err.name === 'AbortError' || err.message.includes('aborted') || err.message.includes('peer_revoked'))) {
    return true;
  }
  return false;
}

export class FolioSyncTransport {
  private readonly host: SyncHostPort;
  private readonly inFlight = new Set<InFlightSyncEntry>();
  private readonly helloSessions = new Map<string, PeerHelloSession>();
  private readonly activePeerRuns = new Map<string, ActivePeerSyncRun>();
  private readonly peerWaitingDemands = new Map<string, PeerWaitingDemand>();
  private readonly unsubscribeInvalidation: () => void;
  private unpublish: (() => void) | null = null;
  private closed = false;
  private batchCounter = 0;
  private multiSource: boolean;
  private readonly rounds = new Set<PullRound>();
  private readonly clock: () => number;

  constructor(host: SyncHostPort) {
    this.host = host;
    this.multiSource = host.multiSource ?? true;
    this.clock = host.monotonicNow ?? (() => Math.floor(performance.now()));
    this.unsubscribeInvalidation = this.host.auth.onInvalidation((ev) => {
      this.abortInFlight(ev);
    });
  }

  hasActiveSync(): boolean {
    return this.activePeerRuns.size > 0;
  }

  setMultiSourceEnabled(enabled: boolean): void {
    this.multiSource = enabled;
    if (!enabled) for (const round of this.rounds) round.rollback();
  }

  publish(): void {
    if (this.unpublish || this.closed) return;
    const handler: Handler = (request, caller) => this.handleIncoming(request, caller);
    this.unpublish = this.host.network.publish(
      FOLIO_SERVICE_NAME,
      {
        contract: FOLIO_CONTRACT_ID,
        protocolVersion: PROTOCOL_VERSION,
        authRequired: true,
        policyEpoch: this.host.auth.policyEpoch,
        issuerId: this.host.network.self.issuerId,
        accountId: this.host.network.self.accountId,
        networkId: this.host.network.self.networkId,
        appId: this.host.network.self.appId,
        instanceId: this.host.network.self.instanceId,
        deviceId: this.host.network.self.deviceId,
        maxBatchOps: this.host.maxBatchOps,
        maxBatchBytes: this.host.maxBatchBytes,
        pullAck: 1,
        inlineSync: 1,
        ...(this.host.checkpointParts ? { partRead: PART_READ } : {}),
      },
      handler,
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeInvalidation();
    for (const entry of [...this.inFlight]) {
      entry.controller.abort(new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'replica_closed'));
    }
    this.inFlight.clear();
    this.helloSessions.clear();
    this.peerWaitingDemands.clear();
    for (const run of this.activePeerRuns.values()) {
      run.invalidated = true;
    }
    if (this.unpublish) {
      try {
        this.unpublish();
      } catch {
        // ignore unpublish errors during shutdown
      }
      this.unpublish = null;
    }
  }

  abortInFlight(event: PolicyInvalidationEvent): void {
    const devSet = event.deviceIds ? new Set(event.deviceIds) : null;
    const instSet = event.instanceIds ? new Set(event.instanceIds) : null;
    const hasActorRevocations = event.actorIds !== undefined && event.actorIds.length > 0;
    const matchesPeer = (deviceId: string, instanceId: string): boolean =>
      event.all === true ||
      (devSet !== null && devSet.has(deviceId)) ||
      (instSet !== null && instSet.has(instanceId)) ||
      hasActorRevocations;

    for (const [peerInstanceId, session] of [...this.helloSessions.entries()]) {
      if (matchesPeer(session.deviceId, peerInstanceId)) {
        this.helloSessions.delete(peerInstanceId);
      }
    }

    for (const run of this.activePeerRuns.values()) {
      if (matchesPeer(run.deviceId, run.peerKey)) {
        run.invalidated = true;
      }
    }

    for (const entry of [...this.inFlight]) {
      if (matchesPeer(entry.deviceId, entry.instanceId)) {
        entry.controller.abort(new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'peer_revoked'));
      }
    }
  }

  private trackInFlight(
    principal: Pick<Identity, 'deviceId' | 'instanceId'>,
    externalSignal?: AbortSignal,
  ): { entry: InFlightSyncEntry; release: () => void } {
    const controller = new AbortController();
    const entry: InFlightSyncEntry = {
      controller,
      deviceId: principal.deviceId,
      instanceId: principal.instanceId,
      policyEpoch: this.host.auth.policyEpoch,
    };
    const onExternalAbort = () => {
      controller.abort(externalSignal?.reason ?? new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'caller_aborted'));
    };
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    this.inFlight.add(entry);
    return {
      entry,
      release: () => {
        this.inFlight.delete(entry);
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      },
    };
  }

  private async handleIncoming(request: Request, caller: Caller): Promise<Response> {
    if (this.closed) {
      return jsonResponse({ type: 'error', code: 'closed', retryable: true, error: 'Replica is closed' }, 503);
    }
    if (this.host.isPaused()) {
      return jsonResponse({ type: 'error', code: 'sync_paused', retryable: true, error: 'Replica sync is paused' }, 503);
    }
    if (caller.signal.aborted) {
      return jsonResponse({ type: 'error', code: 'cancelled', retryable: false, error: 'Request aborted' }, 499);
    }

    const principal = caller.principal;
    if (!this.host.auth.passesBasePeerGate(principal)) {
      return jsonResponse(
        {
          type: 'error',
          code: 'unauthorized',
          retryable: false,
          error: 'Caller is not authorized in this replica space',
        },
        403,
      );
    }

    if (request.method !== 'POST') {
      return jsonResponse(
        { type: 'error', code: 'method_not_allowed', retryable: false, error: 'POST required' },
        405,
      );
    }

    const { entry, release } = this.trackInFlight(principal, caller.signal);
    try {
      const url = new URL(request.url);
      const pathname = url.pathname;

      const rawText = await request.text();
      if (entry.controller.signal.aborted) {
        return jsonResponse({ type: 'error', code: 'revoked', retryable: false, error: 'Sync aborted' }, 403);
      }

      const maxIncomingBytes = Math.max(this.host.maxBatchBytes * 2, 512 * 1024);
      if (Buffer.byteLength(rawText, 'utf8') > maxIncomingBytes) {
        return jsonResponse(
          { type: 'error', code: 'payload_too_large', retryable: false, error: 'Request exceeds maxBatchBytes' },
          413,
        );
      }

      let body: unknown;
      try {
        body = rawText.length > 0 ? JSON.parse(rawText) : {};
      } catch {
        return jsonResponse(
          { type: 'error', code: 'malformed_json', retryable: false, error: 'Invalid JSON request body' },
          400,
        );
      }

      if (!isRecord(body)) {
        return jsonResponse(
          { type: 'error', code: 'invalid_request', retryable: false, error: 'JSON object required' },
          400,
        );
      }

      switch (pathname) {
        case '/v1/manifest':
        case '/v1/wantPart':
          return serveCheckpoint(this.host, principal, pathname, body);
        case '/v1/applied':
          return this.recordPullReceipt(principal, body) ?? jsonResponse({ type: 'ok' });
        case '/v1/hello':
          return this.handleHello(body, principal);
        case '/v1/coverage':
          return this.handleCoverage(body, principal);
        case '/v1/want':
          return this.handleWant(body, principal);
        case '/v1/ops':
          if (body.pullReceipt !== undefined) {
            const error = this.recordPullReceipt(principal, body.pullReceipt);
            if (error) return error;
          }
          return await this.handleOps(body, principal, entry);
        default:
          return jsonResponse(
            { type: 'error', code: 'not_found', retryable: false, error: `Unknown folio endpoint: ${pathname}` },
            404,
          );
      }
    } finally {
      release();
    }
  }

  private recordPullReceipt(principal: Identity, body: unknown): Response | undefined {
    if (!isRecord(body)) return jsonResponse({ type: 'error', code: 'invalid_applied' }, 400);
    const { scope, vector, batchId } = body;
    if (typeof scope !== 'string' || typeof batchId !== 'string' || !isVector(vector) ||
        !this.host.auth.canPeerAccess(principal, scope, 'read', 'inbound')) {
      return jsonResponse({ type: 'error', code: 'invalid_applied' }, 403);
    }
    if (body.checkpointId !== undefined) {
      const manifest = typeof body.checkpointId === 'string' && typeof body.manifestDigest === 'string' &&
        this.host.auth.canPeerAccess(principal, scope, 'checkpoint', 'inbound') &&
        this.host.store.checkpointManifest(scope, body.checkpointId, body.manifestDigest);
      if (!manifest || manifest.policyEpoch !== this.host.auth.policyEpoch || !vectorsEqual(manifest.cut, vector)) {
        return jsonResponse({ type: 'error', code: 'invalid_applied' }, 403);
      }
    }
    if (computeVectorDiff(vector, this.host.getScopeVector(scope)).length) {
      return jsonResponse({ type: 'error', code: 'invalid_applied' }, 400);
    }
    this.host.store.recordPeerAck(principal.instanceId, scope, vector, this.host.now());
  }

  private handleHello(body: Record<string, unknown>, principal: Identity): Response {
    if (this.host.auth.mode === 'tandem-peer-pinning') {
      const check = this.host.auth.verifyAndPinHelloIdentity(principal, body.identity);
      if (!check.valid) {
        return jsonResponse(
          {
            type: 'error',
            code: check.code ?? 'unauthorized',
            retryable: false,
            error: check.reason ?? 'Peer identity key verification failed',
          },
          403,
        );
      }
    }

    const visibleScopes = this.host
      .listScopes()
      .filter((s) => this.host.auth.canPeerAccess(principal, s, 'read', 'inbound'));
    return jsonResponse({
      type: 'hello',
      version: PROTOCOL_VERSION,
      contract: FOLIO_CONTRACT_ID,
      policyEpoch: this.host.auth.policyEpoch,
      instanceId: this.host.network.self.instanceId,
      deviceId: this.host.network.self.deviceId,
      scopes: visibleScopes,
      maxBatchOps: this.host.maxBatchOps,
      maxBatchBytes: this.host.maxBatchBytes,
      ...(this.host.auth.mode === 'tandem-peer-pinning'
        ? { identity: this.host.auth.buildHelloIdentity() }
        : {}),
    });
  }

  private handleCoverage(body: Record<string, unknown>, principal: Identity): Response {
    const inline = body.identity !== undefined && this.host.auth.mode === 'tandem-peer-pinning';
    if (inline) {
      const check = this.host.auth.verifyAndPinHelloIdentity(principal, body.identity);
      if (!check.valid) return jsonResponse({ type: 'error', code: check.code ?? 'unauthorized' }, 403);
    }
    const coverage = (scope: string): ScopeCoverage => {
      const applied = this.host.getScopeVector(scope);
      const available = this.host.store.availableRanges(scope);
      const needsBaseline = body.partRead === PART_READ && this.host.checkpointParts &&
        Object.keys(applied).some(actor => !available.some(r => r.actor === actor && r.fromInclusive === 1 && r.throughInclusive >= applied[actor]!));
      const ref = needsBaseline && this.host.auth.canPeerAccess(principal, scope, 'checkpoint', 'inbound')
        ? this.host.store.checkpointRef(scope) : undefined;
      return { scope, formatEpoch: 1, applied, available, ...ref };
    };
    const explicitScopes = Array.isArray(body.scopes)
      ? body.scopes.filter((s): s is string => typeof s === 'string' && s.length > 0)
      : null;

    const readableScopes = (explicitScopes?.length ? explicitScopes : this.host.listScopes())
      .filter((s) => this.host.auth.canPeerAccess(principal, s, 'read', 'inbound'));
    if (explicitScopes?.length && !readableScopes.length) {
      return jsonResponse({ type: 'error', code: 'unauthorized', retryable: false, error: 'No requested scopes authorized for read' }, 403);
    }
    const coverages = readableScopes.map(coverage);
    return jsonResponse({
      type: 'coverage',
      version: PROTOCOL_VERSION,
      scopes: coverages,
      ...(inline ? { identity: this.host.auth.buildHelloIdentity(principal.deviceId) } : {}),
    });
  }

  private handleWant(body: Record<string, unknown>, principal: Identity): Response {
    const scope = typeof body.scope === 'string' ? body.scope : '';
    if (scope.length === 0) {
      return jsonResponse({ type: 'error', code: 'invalid_arg', retryable: false, error: 'scope required' }, 400);
    }
    if (!this.host.auth.canPeerAccess(principal, scope, 'read', 'inbound')) {
      return jsonResponse(
        { type: 'error', code: 'unauthorized', retryable: false, error: `Not authorized to read scope '${scope}'` },
        403,
      );
    }

    if (!Array.isArray(body.ranges)) {
      return jsonResponse({ type: 'error', code: 'invalid_arg', retryable: false, error: 'ranges[] required' }, 400);
    }
    const ranges = body.ranges.filter(isValidRange);
    const reqMaxOps =
      typeof body.maxOps === 'number' && Number.isInteger(body.maxOps) && body.maxOps > 0
        ? Math.min(body.maxOps, this.host.maxBatchOps)
        : this.host.maxBatchOps;
    const reqByteBudget =
      typeof body.byteBudget === 'number' && Number.isInteger(body.byteBudget) && body.byteBudget > 0
        ? Math.min(body.byteBudget, this.host.maxBatchBytes)
        : this.host.maxBatchBytes;

    const read = this.host.store.readJournalRanges(scope, ranges, reqMaxOps, reqByteBudget);
    this.batchCounter += 1;
    const batchId = `want:${this.host.network.self.instanceId}:${this.batchCounter}`;
    const applied = this.host.getScopeVector(scope);

    if (read.missing.length > 0 && read.envelopes.length === 0) {
      return jsonResponse({
        type: 'gap',
        scope,
        batchId,
        envelopes: [],
        ranges: [],
        missing: read.missing,
        more: false,
        reason: 'missing_range',
        applied,
      });
    }

    return jsonResponse({
      type: 'ops',
      scope,
      batchId,
      envelopes: read.envelopes,
      ranges: read.ranges,
      missing: read.missing,
      more: read.more,
      applied,
    });
  }

  private async handleOps(
    body: Record<string, unknown>,
    principal: Identity,
    entry: InFlightSyncEntry,
  ): Promise<Response> {
    const scope = typeof body.scope === 'string' ? body.scope : '';
    const batchId = typeof body.batchId === 'string' && body.batchId.length > 0 ? body.batchId : `push:${Date.now()}`;
    if (scope.length === 0) {
      return jsonResponse({ type: 'error', code: 'invalid_arg', retryable: false, error: 'scope required' }, 400);
    }

    // Strict fail-closed: NEVER accept bare unsigned `ops[]` without cryptographic `envelopes[]`
    if (!Array.isArray(body.envelopes) || body.envelopes.length === 0) {
      return jsonResponse(
        {
          type: 'error',
          code: 'missing_signature',
          retryable: false,
          error: 'Signed envelopes are required; unsigned bare ops are rejected',
        },
        403,
      );
    }

    if (body.envelopes.length > this.host.maxBatchOps) {
      return jsonResponse(
        { type: 'error', code: 'batch_too_large', retryable: false, error: 'envelopes exceed maxBatchOps' },
        413,
      );
    }

    // Verify EVERY envelope's original author grant + Ed25519 signature + transport write/forward right BEFORE reduction
    const verifiedEnvelopes: SignedEnvelope[] = [];
    for (const rawEnv of body.envelopes) {
      if (!isSignedEnvelopeShape(rawEnv)) {
        return jsonResponse(
          {
            type: 'error',
            code: 'missing_signature',
            retryable: false,
            error: 'Envelope missing required signed grant or Ed25519 proof',
          },
          403,
        );
      }
      const check = this.host.auth.verifyIncomingEnvelope(rawEnv, principal, scope, 'inbound');
      if (!check.valid) {
        return jsonResponse(
          {
            type: 'error',
            code: check.code ?? 'unauthorized',
            retryable: false,
            error: check.reason ?? 'Envelope authorization or signature verification failed',
          },
          403,
        );
      }
      verifiedEnvelopes.push(rawEnv);
    }

    const currentVector = this.host.getScopeVector(scope);
    const orderedEnvelopes = orderEnvelopesCausally(verifiedEnvelopes, currentVector);

    try {
      const candidate = await this.host.applyRemoteEnvelopes(scope, batchId, orderedEnvelopes, () => {
        if (entry.controller.signal.aborted || this.host.auth.policyEpoch !== entry.policyEpoch) {
          throw new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'inbound sync aborted due to revocation or policy change');
        }
        // Re-check every envelope authorization right before durable commit
        for (const env of orderedEnvelopes) {
          const recheck = this.host.auth.verifyIncomingEnvelope(env, principal, scope, 'inbound');
          if (!recheck.valid) {
            throw new FolioError(
              FOLIO_STATUS.ERR_UNAUTHORIZED,
              recheck.reason ?? 'authorization revoked before commit',
              { code: recheck.code ?? 'unauthorized' },
            );
          }
        }
      });

      return jsonResponse({
        type: 'applied',
        scope,
        batchId,
        vector: candidate.nextVector,
        acceptedCount: candidate.accepted.length,
        duplicateCount: candidate.duplicates.length,
      });
    } catch (err) {
      if (err instanceof FolioError) {
        if (err.code === FOLIO_STATUS.ERR_CANCELLED) {
          return jsonResponse(
            { type: 'error', code: 'revoked', retryable: false, error: err.message },
            403,
          );
        }
        if (err.code === FOLIO_STATUS.ERR_UNAUTHORIZED) {
          return jsonResponse(
            {
              type: 'error',
              code: typeof err.details?.code === 'string' ? err.details.code : 'unauthorized',
              retryable: false,
              error: err.message,
            },
            403,
          );
        }
        if (err.code === FOLIO_STATUS.ERR_MISSING_DEPS) {
          const latestVector = this.host.getScopeVector(scope);
          const missing = computeMissingDeps(
            orderedEnvelopes.map((e) => e.op),
            latestVector,
          );
          return jsonResponse(
            {
              type: 'gap',
              code: 'missing_deps',
              scope,
              batchId,
              missing,
              reason: 'missing_deps',
              vector: latestVector,
              error: err.message,
            },
            409,
          );
        }
        if (err.code === FOLIO_STATUS.ERR_CONFLICT_DUP) {
          return jsonResponse(
            {
              type: 'error',
              code: 'conflicting_duplicate',
              retryable: false,
              error: err.message,
            },
            409,
          );
        }
        if (
          err.code === FOLIO_STATUS.ERR_SCOPE_MISMATCH ||
          err.code === FOLIO_STATUS.ERR_MALFORMED_JSON ||
          err.code === FOLIO_STATUS.ERR_INVALID_STATE ||
          err.code === FOLIO_STATUS.ERR_INVALID_ARG
        ) {
          return jsonResponse(
            {
              type: 'error',
              code: 'invalid_batch',
              retryable: false,
              error: err.message,
            },
            400,
          );
        }
      }
      return jsonResponse(
        {
          type: 'error',
          code: 'internal_error',
          retryable: true,
          error: err instanceof Error ? err.message : String(err),
        },
        500,
      );
    }
  }

  private listCandidatePeerOffers(filter?: { readonly deviceId?: string; readonly instanceId?: string }): Offer[] {
    const nowMs = this.host.now();
    const selfId = this.host.network.self.instanceId;
    return this.host.network.list(FOLIO_SERVICE_NAME).filter((offer) => {
      if (offer.instanceId === selfId) return false;
      if (offer.expiresAt <= nowMs) return false;
      // Refuse legacy or incompatible offers (never downgrade to non-replication/1 protocol)
      if (offer.metadata.contract !== FOLIO_CONTRACT_ID) return false;
      if (filter?.deviceId && offer.deviceId !== filter.deviceId) return false;
      if (filter?.instanceId && offer.instanceId !== filter.instanceId) return false;
      return true;
    });
  }

  private async postJson<T>(
    offer: Offer,
    pathname: string,
    payload: unknown,
    signal: AbortSignal,
    onStream?: (id: string) => void,
  ): Promise<{ status: number; data: T }> {
    if (signal.aborted) {
      throw new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'sync aborted before request dispatch');
    }
    const req = new Request(`${FOLIO_SYNC_ORIGIN}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
    // A transport may complete after cancellation. Never hold the peer slot until a late response arrives.
    let abort!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'sync aborted while awaiting peer response'));
      signal.addEventListener('abort', abort, { once: true });
    });
    const read = this.host.network.request([offer], req, onStream ? (_transport, streamId?: string) => {
      if (streamId && !signal.aborted) onStream(streamId);
    } : undefined).then(async res => {
      if (signal.aborted) {
        await res.body?.cancel();
        throw new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'late response');
      }
      return { res, text: await res.text() };
    });
    const { res, text } = await Promise.race([read, stopped]).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) {
      throw new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'sync aborted while reading peer response');
    }
    let data: T;
    try {
      data = (text.length > 0 ? JSON.parse(text) : {}) as T;
    } catch {
      throw new Error(`Invalid JSON response from peer ${offer.instanceId} on ${pathname} (HTTP ${res.status})`);
    }
    return { status: res.status, data };
  }

  private hasValidHelloSession(offer: Offer): boolean {
    if (this.host.auth.mode !== 'tandem-peer-pinning') return true;
    const session = this.helloSessions.get(offer.instanceId);
    if (!session) return false;
    if (!this.host.auth.hasPinnedDeviceKey(offer.deviceId)) {
      this.helloSessions.delete(offer.instanceId);
      return false;
    }
    const remotePolicyEpoch =
      typeof offer.metadata.policyEpoch === 'number' ? offer.metadata.policyEpoch : undefined;
    if (
      session.deviceId !== offer.deviceId ||
      session.offerId !== offer.id ||
      session.offerRevision !== offer.revision ||
      session.localPolicyEpoch !== this.host.auth.policyEpoch ||
      session.remotePolicyEpoch !== remotePolicyEpoch ||
      session.localPinVersion !== this.host.auth.pinnedKeysVersion
    ) {
      this.helloSessions.delete(offer.instanceId);
      return false;
    }
    return true;
  }

  private evaluateOutboundAuth(
    offer: Offer,
    targetScopes?: readonly string[],
  ): OutboundAuthPlan | { readonly allowed: false } {
    // Outbound authorization check BEFORE making ANY network request (zero-leak guarantee!)
    const peerPrincipal = this.host.auth.resolveOfferPrincipal(offer);
    if (!peerPrincipal) {
      return { allowed: false };
    }

    const candidateScopes =
      targetScopes && targetScopes.length > 0 ? targetScopes : this.host.listScopes();
    const scopePlan = this.host.auth.getPeerAuthorizedScopePlan(
      peerPrincipal,
      candidateScopes,
      ['read', 'write', 'forward'],
      'outbound',
    );

    const allowedForRequest =
      targetScopes && targetScopes.length > 0
        ? targetScopes.filter(
            (s) =>
              this.host.auth.canPeerAccess(peerPrincipal, s, 'read', 'outbound') ||
              this.host.auth.canPeerAccess(peerPrincipal, s, 'write', 'outbound') ||
              this.host.auth.canPeerAccess(peerPrincipal, s, 'forward', 'outbound'),
          )
        : scopePlan.allowedScopes;

    // Full reconciliation must also discover partitions only the remote has. The
    // peer filters its coverage, and every transfer still checks local policy.
    const isDynamicDiscovery =
      this.host.auth.isDynamicAuthorizePeerOnly &&
      (!targetScopes || targetScopes.length === 0) &&
      (allowedForRequest.length > 0 || (this.host.discoveryScope
        ? this.host.auth.canPeerAccess(peerPrincipal, this.host.discoveryScope, 'write', 'outbound')
        : candidateScopes.length === 0));

    if (!scopePlan.hasWildcard && !isDynamicDiscovery && allowedForRequest.length === 0) {
      return { allowed: false };
    }

    return {
      allowed: true,
      peerPrincipal,
      scopePlan,
      allowedForRequest,
      isDynamicDiscovery,
    };
  }

  private hasUncoveredMutation(
    run: ActivePeerSyncRun,
    requestedScopes: readonly string[] | undefined,
    peerPrincipal: Identity,
  ): boolean {
    if (requestedScopes && requestedScopes.length > 0) {
      for (const scope of requestedScopes) {
        if (!this.host.auth.canPeerAccess(peerPrincipal, scope, 'read', 'outbound')) continue;
        const coveredVersion = run.syncedVersionByScope.get(scope) ?? run.capturedMutationVersion;
        if (this.host.getMutationVersion([scope]) > coveredVersion) {
          return true;
        }
      }
      return false;
    }

    for (const scope of this.host.listScopes()) {
      if (!this.host.auth.canPeerAccess(peerPrincipal, scope, 'read', 'outbound')) continue;
      const coveredVersion = run.syncedVersionByScope.get(scope) ?? run.capturedMutationVersion;
      if (this.host.getMutationVersion([scope]) > coveredVersion) {
        return true;
      }
    }
    return false;
  }

  private recordWaitingDemand(peerKey: string, requestedScopes: readonly string[] | undefined): void {
    let demand = this.peerWaitingDemands.get(peerKey);
    if (!demand) {
      demand = { allScopes: false, scopes: new Set() };
      this.peerWaitingDemands.set(peerKey, demand);
    }
    if (!requestedScopes || requestedScopes.length === 0) {
      demand.allScopes = true;
    } else if (!demand.allScopes) {
      for (const s of requestedScopes) demand.scopes.add(s);
    }
  }

  async syncWithOffer(offer: Offer, targetScopes?: readonly string[], round?: PullRound): Promise<PeerSyncResult> {
    const peerKey = offer.instanceId;
    const maxAttempts = 6;
    let lastResult: PeerSyncResult | null = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (this.closed) {
        return {
          peerInstanceId: offer.instanceId,
          peerDeviceId: offer.deviceId,
          ok: false,
          pulledOps: 0,
          pushedOps: 0,
          scopesSynced: [],
          gaps: [],
          error: 'Replica is closed',
        };
      }
      if (this.host.isPaused()) {
        return {
          peerInstanceId: offer.instanceId,
          peerDeviceId: offer.deviceId,
          ok: false,
          skipped: true,
          pulledOps: 0,
          pushedOps: 0,
          scopesSynced: [],
          gaps: [],
          error: 'sync_paused',
        };
      }

      // 1. Always enforce full outbound authorization check under current policy (never bypass auth when coalescing!)
      const authPlan = this.evaluateOutboundAuth(offer, targetScopes);
      if (!authPlan.allowed) {
        return {
          peerInstanceId: offer.instanceId,
          peerDeviceId: offer.deviceId,
          ok: false,
          skipped: true,
          pulledOps: 0,
          pushedOps: 0,
          scopesSynced: [],
          gaps: [],
          error: 'peer_unauthorized',
        };
      }

      const requestedScopes =
        targetScopes && targetScopes.length > 0 ? authPlan.allowedForRequest : undefined;
      const currentPolicyVersion = this.host.auth.policyVersion;

      // 2. Coalesce concurrent syncs to the same peer for the same mutation round without skipping auth or losing writes
      const existing = this.activePeerRuns.get(peerKey);
      if (existing) {
        const offerMatches =
          existing.offerId === offer.id && existing.offerRevision === offer.revision;
        const scopeCovered =
          existing.isAllScopes ||
          (requestedScopes !== undefined &&
            requestedScopes.every((s) => existing.coveredScopes.has(s)));
        const authFresh =
          !existing.invalidated && existing.capturedPolicyVersion === currentPolicyVersion;
        const noNewMutation = !this.hasUncoveredMutation(
          existing,
          requestedScopes,
          authPlan.peerPrincipal,
        );

        if (offerMatches && scopeCovered && authFresh && noNewMutation) {
          const reused = await existing.promise;
          lastResult = reused;
          if (this.closed || this.host.isPaused()) {
            return reused;
          }
          const becameInvalidated =
            existing.invalidated ||
            reused.aborted === true ||
            this.host.auth.policyVersion !== currentPolicyVersion;
          const mutationAdvanced = this.hasUncoveredMutation(
            existing,
            requestedScopes,
            authPlan.peerPrincipal,
          );
          if (becameInvalidated || mutationAdvanced) {
            // Re-evaluate latest policy and run a follow-up sync instead of returning stale/aborted state
            continue;
          }
          return reused;
        }

        // Cannot reuse directly (new mutations, broader scopes, updated offer, or invalidated run):
        // serialize behind the active run and coalesce any queued demands into a single follow-up pass.
        this.recordWaitingDemand(peerKey, requestedScopes);
        const awaited = await existing.promise;
        lastResult = awaited;
        if (this.closed || this.host.isPaused()) {
          return awaited;
        }
        // If the finished run already caught up and pushed the newer mutations (syncedVersionByScope updated)
        // under the same valid policy and offer, reuse it directly after re-verifying authorization.
        if (
          offerMatches &&
          scopeCovered &&
          awaited.ok &&
          !awaited.aborted &&
          !existing.invalidated &&
          this.host.auth.policyVersion === currentPolicyVersion &&
          !this.hasUncoveredMutation(existing, requestedScopes, authPlan.peerPrincipal)
        ) {
          const postCheck = this.evaluateOutboundAuth(offer, targetScopes);
          if (postCheck.allowed) {
            return awaited;
          }
        }
        continue;
      }

      // 3. No active run for this peer: consume any queued demands and start a single authoritative run
      const demand = this.peerWaitingDemands.get(peerKey);
      if (demand) {
        this.peerWaitingDemands.delete(peerKey);
      }

      let effectiveTargetScopes: readonly string[] | undefined = targetScopes;
      let effectivePlan = authPlan;
      if (demand) {
        if (!targetScopes || targetScopes.length === 0 || demand.allScopes) {
          effectiveTargetScopes = undefined;
        } else {
          effectiveTargetScopes = [...new Set([...targetScopes, ...demand.scopes])];
        }
        const mergedPlan = this.evaluateOutboundAuth(offer, effectiveTargetScopes);
        if (mergedPlan.allowed) {
          effectivePlan = mergedPlan;
        } else {
          effectiveTargetScopes = targetScopes;
        }
      }

      const isAllScopes = !effectiveTargetScopes || effectiveTargetScopes.length === 0;
      const effectiveRequestedScopes = isAllScopes ? undefined : effectivePlan.allowedForRequest;
      const capturedMutationVersion = this.host.getMutationVersion(effectiveRequestedScopes);
      const syncedVersionByScope = new Map<string, number>();

      const run: ActivePeerSyncRun = {
        peerKey,
        deviceId: offer.deviceId,
        offerId: offer.id,
        offerRevision: offer.revision,
        isAllScopes,
        coveredScopes: new Set(effectivePlan.allowedForRequest),
        capturedMutationVersion,
        capturedPolicyVersion: currentPolicyVersion,
        syncedVersionByScope,
        invalidated: false,
        promise: Promise.resolve({
          peerInstanceId: offer.instanceId,
          peerDeviceId: offer.deviceId,
          ok: false,
          pulledOps: 0,
          pushedOps: 0,
          scopesSynced: [],
          gaps: [],
        }),
      };

      const runPromise = this.executePeerSyncRun(
        offer,
        effectiveTargetScopes,
        effectivePlan,
        run,
        attempt === 0 ? round : undefined,
      ).finally(() => {
        if (this.activePeerRuns.get(peerKey) === run) {
          this.activePeerRuns.delete(peerKey);
        }
      });
      run.promise = runPromise;
      this.activePeerRuns.set(peerKey, run);

      return await runPromise;
    }

    return (
      lastResult ?? {
        peerInstanceId: offer.instanceId,
        peerDeviceId: offer.deviceId,
        ok: false,
        pulledOps: 0,
        pushedOps: 0,
        scopesSynced: [],
        gaps: [],
        error: 'sync_retry_exhausted',
      }
    );
  }

  private async executePeerSyncRun(
    offer: Offer,
    targetScopes: readonly string[] | undefined,
    initialPlan: OutboundAuthPlan,
    run: ActivePeerSyncRun,
    round?: PullRound,
  ): Promise<PeerSyncResult> {
    let pulledOps = 0;
    let pushedOps = 0;
    const scopesSyncedSet = new Set<string>();
    let gaps: Array<{ readonly scope: string; readonly missing: readonly FolioRange[] }> = [];

    const { entry, release } = this.trackInFlight(initialPlan.peerPrincipal);
    const signal = entry.controller.signal;
    const participant = round?.join(entry.controller);
    let pinnedCoverage: ScopeCoverage[] | undefined;
    let planned: ReadonlyMap<string, string | undefined> | undefined;

    try {
      if (participant) await participant.ready;
      for (let helloPass = 0; helloPass < 2; helloPass += 1) {
        const forceHello = helloPass > 0;
        let authPlan = initialPlan;
        if (forceHello) {
          if (this.closed || this.host.isPaused() || signal.aborted) {
            throw new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'sync aborted before hello retry');
          }
          const rechecked = this.evaluateOutboundAuth(offer, targetScopes);
          if (!rechecked.allowed) {
            return {
              peerInstanceId: offer.instanceId,
              peerDeviceId: offer.deviceId,
              ok: false,
              skipped: true,
              pulledOps,
              pushedOps,
              scopesSynced: [...scopesSyncedSet],
              gaps,
              error: 'peer_unauthorized',
            };
          }
          authPlan = rechecked;
        }

        const { peerPrincipal, scopePlan, allowedForRequest, isDynamicDiscovery } = authPlan;
        let skippedHello = false;

        // Only mention scopes that this peer is explicitly authorized for — NEVER leak unauthorized scope names!
        const coveragePayload = {
          ...(targetScopes?.length || (!scopePlan.hasWildcard && !isDynamicDiscovery) ? { scopes: allowedForRequest } : {}),
          ...(this.host.checkpointParts && offer.metadata.partRead === PART_READ ? { partRead: PART_READ } : {}),
        };
        // Discovery with no named scopes can share the handshake. Never disclose an
        // explicit scope list until the peer identity has been verified.
        const inline = participant && !coveragePayload.scopes && offer.metadata.inlineSync === 1;

        // Exchange and pin Ed25519 peer public keys & attestations over mutually authenticated Tandem channel.
        // Skip redundant /v1/hello when this exact (instanceId, offer, policyEpoch, pinnedKeysVersion) is already pinned.
        if (this.host.auth.mode === 'tandem-peer-pinning') {
          if (!forceHello && this.hasValidHelloSession(offer)) {
            skippedHello = true;
          } else {
            const withCoverage = inline && !pinnedCoverage;
            // A concurrent hello may pin other authors after we build the outgoing identity.
            // Only the peer's own new pin can be counted as already known to it.
            const sentPinVersion = this.host.auth.pinnedKeysVersion + (this.host.auth.hasPinnedDeviceKey(offer.deviceId) ? 0 : 1);
            const helloRes = await this.postJson<{
              type?: string;
              identity?: unknown;
              scopes?: ScopeCoverage[];
              code?: string;
              error?: string;
            }>(
              offer,
              withCoverage ? '/v1/coverage' : '/v1/hello',
              {
                ...(withCoverage ? coveragePayload : {}),
                version: PROTOCOL_VERSION,
                contract: FOLIO_CONTRACT_ID,
                identity: this.host.auth.buildHelloIdentity(inline ? offer.deviceId : undefined),
              },
              signal,
            );
            if (helloRes.status !== 200) {
              this.helloSessions.delete(offer.instanceId);
              return {
                peerInstanceId: offer.instanceId,
                peerDeviceId: offer.deviceId,
                ok: false,
                pulledOps,
                pushedOps,
                scopesSynced: [...scopesSyncedSet],
                gaps,
                error: helloRes.data.code || helloRes.data.error || `hello failed with HTTP ${helloRes.status}`,
              };
            }
            const pinCheck = this.host.auth.verifyAndPinHelloIdentity(peerPrincipal, helloRes.data.identity);
            if (!pinCheck.valid) {
              this.helloSessions.delete(offer.instanceId);
              return {
                peerInstanceId: offer.instanceId,
                peerDeviceId: offer.deviceId,
                ok: false,
                pulledOps,
                pushedOps,
                scopesSynced: [...scopesSyncedSet],
                gaps,
                error: pinCheck.code || pinCheck.reason || 'peer_key_verification_failed',
              };
            }
            this.helloSessions.set(offer.instanceId, {
              deviceId: offer.deviceId,
              instanceId: offer.instanceId,
              offerId: offer.id,
              offerRevision: offer.revision,
              localPolicyEpoch: this.host.auth.policyEpoch,
              remotePolicyEpoch:
                typeof offer.metadata.policyEpoch === 'number' ? offer.metadata.policyEpoch : undefined,
              localPinVersion: inline ? sentPinVersion : this.host.auth.pinnedKeysVersion,
            });
            if (withCoverage) {
              if (helloRes.data.type !== 'coverage' || !Array.isArray(helloRes.data.scopes)) throw new Error('invalid_coverage');
              pinnedCoverage = helloRes.data.scopes;
            }
          }
        }

        const covRes = pinnedCoverage ? { status: 200, data: { scopes: pinnedCoverage } } : await this.postJson<{
          type?: string;
          scopes?: ScopeCoverage[];
          code?: string;
          error?: string;
        }>(offer, '/v1/coverage', coveragePayload, signal);

        if (covRes.status !== 200 || !Array.isArray(covRes.data.scopes)) {
          this.helloSessions.delete(offer.instanceId);
          if (skippedHello && covRes.data.code === 'untrusted_issuer' && helloPass === 0) {
            continue;
          }
          return {
            peerInstanceId: offer.instanceId,
            peerDeviceId: offer.deviceId,
            ok: false,
            pulledOps,
            pushedOps,
            scopesSynced: [...scopesSyncedSet],
            gaps,
            error: covRes.data.code || covRes.data.error || `coverage failed with HTTP ${covRes.status}`,
          };
        }

        const remoteCoverageMap = new Map<string, ScopeCoverage>();
        for (const cov of covRes.data.scopes) {
          if (!cov || typeof cov.scope !== 'string' || !cov.scope || cov.formatEpoch !== 1 || !isVector(cov.applied) ||
              (cov.available !== undefined && (!Array.isArray(cov.available) || !cov.available.every(isValidRange)))) {
            throw new Error('invalid_coverage');
          }
          remoteCoverageMap.set(cov.scope, cov);
        }

        const scopeSet = new Set<string>();
        for (const s of allowedForRequest) scopeSet.add(s);
        if ((scopePlan.hasWildcard || isDynamicDiscovery) && (!targetScopes || targetScopes.length === 0)) {
          for (const s of remoteCoverageMap.keys()) scopeSet.add(s);
        }

        const scopeErrors: string[] = [];
        gaps = [];
        let needsHelloRetry = false;
        if ((participant && !participant.arrived) || (!participant && coveragePayload.partRead && [...remoteCoverageMap.values()].some(c => c.checkpointId))) {
          const peer: PullPeer = { offer, peerPrincipal, signal, coverage: [...remoteCoverageMap.values()].filter(cov =>
            scopeSet.has(cov.scope) && (this.host.auth.canPeerAccess(peerPrincipal, cov.scope, 'write', 'outbound') ||
              this.host.auth.canPeerAccess(peerPrincipal, cov.scope, 'forward', 'outbound'))), pulled: 0 };
          if (inline) peer.attachReceipt = receipt => {
            if (entry.pendingReceipt || peer.coverage.some(c => computeVectorDiff(c.applied, this.host.getScopeVector(c.scope)).length)) return false;
            for (const scope of scopeSet) {
              if (!this.host.auth.canPeerAccess(peerPrincipal, scope, 'read', 'outbound')) continue;
              if (computeVectorDiff(this.host.getScopeVector(scope), remoteCoverageMap.get(scope)?.applied ?? {}).length) {
                entry.pendingReceipt = receipt;
                return () => this.takeReceipt(entry, peerPrincipal) === receipt;
              }
            }
            return false;
          };
          if (participant) planned = await participant.arrive(peer);
          else await recoverCheckpoints(this.host, [peer], (p, path, body, s) => this.postJson(p.offer, path, body, s));
          pulledOps += peer.pulled;
        }
        if (signal.aborted) throw new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'sync aborted');

        for (const scope of [...scopeSet].sort()) {
          if (pinnedCoverage && scopesSyncedSet.has(scope)) continue;
          if (this.closed || signal.aborted) {
            throw new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'sync aborted');
          }

          const canPull =
            this.host.auth.canPeerAccess(peerPrincipal, scope, 'write', 'outbound') ||
            this.host.auth.canPeerAccess(peerPrincipal, scope, 'forward', 'outbound');
          const canPush = this.host.auth.canPeerAccess(peerPrincipal, scope, 'read', 'outbound');

          if (!canPull && !canPush) {
            continue;
          }

          const remoteCov = remoteCoverageMap.get(scope);
          const remoteApplied: FolioVector = remoteCov?.applied ?? {};

          let pullOk = true;
          if (canPull && remoteCov) {
            const pull = () => this.pullScopeFromOffer(offer, peerPrincipal, scope, remoteApplied, entry);
            const missing = remoteCov.available && planned?.has(scope)
              ? computeVectorDiff(remoteApplied, this.host.getScopeVector(scope)) : undefined;
            const pullOutcome = missing
              ? { ok: !missing.length, pulled: 0, missing, error: missing.length ? planned?.get(scope) : undefined }
              : round ? await round.singleSource(pull) : await pull();
            pulledOps += pullOutcome.pulled;
            pullOk = pullOutcome.ok;
            if (pullOutcome.missing.length > 0) {
              gaps.push({ scope, missing: pullOutcome.missing });
            }
            if (pullOutcome.error) {
              if (skippedHello && pullOutcome.error === 'untrusted_issuer' && helloPass === 0) {
                needsHelloRetry = true;
                break;
              }
              scopeErrors.push(`${scope}: ${pullOutcome.error}`);
            }
          }

          let pushOk = true;
          let pushSyncedVersion: number | undefined;
          if (canPush) {
            const push = () => this.pushScopeToOffer(offer, peerPrincipal, scope, remoteApplied, entry);
            const pushOutcome = round ? await round.limit(push) : await push();
            pushedOps += pushOutcome.pushed;
            pushOk = pushOutcome.ok;
            pushSyncedVersion = pushOutcome.syncedVersion;
            if (pushOutcome.missing.length > 0) {
              gaps.push({ scope, missing: pushOutcome.missing });
            }
            if (pushOutcome.error) {
              if ((skippedHello || participant) && pushOutcome.error === 'untrusted_issuer' && helloPass === 0) {
                // Concurrent hellos can precede a new author's pin. Refresh only the attestation;
                // this peer explicitly rejected the batch, and its verified cut is still usable.
                pinnedCoverage = covRes.data.scopes;
                needsHelloRetry = true;
                break;
              }
              scopeErrors.push(`${scope}: ${pushOutcome.error}`);
            }
          }

          if (pullOk && pushOk) {
            scopesSyncedSet.add(scope);
            if (pushSyncedVersion !== undefined) {
              run.syncedVersionByScope.set(scope, pushSyncedVersion);
            }
          }
        }

        if (needsHelloRetry) {
          this.helloSessions.delete(offer.instanceId);
          continue;
        }

        const ok = scopeErrors.length === 0 && gaps.length === 0;
        if (!ok) {
          this.helloSessions.delete(offer.instanceId);
        }
        return {
          peerInstanceId: offer.instanceId,
          peerDeviceId: offer.deviceId,
          ok,
          pulledOps,
          pushedOps,
          scopesSynced: [...scopesSyncedSet],
          gaps,
          ...(scopeErrors.length > 0 ? { error: scopeErrors.join('; ') } : {}),
        };
      }

      return {
        peerInstanceId: offer.instanceId,
        peerDeviceId: offer.deviceId,
        ok: false,
        pulledOps,
        pushedOps,
        scopesSynced: [...scopesSyncedSet],
        gaps,
        error: 'hello_retry_exhausted',
      };
    } catch (err) {
      this.helloSessions.delete(offer.instanceId);
      const aborted = signal.aborted || isAbortError(err);
      return {
        peerInstanceId: offer.instanceId,
        peerDeviceId: offer.deviceId,
        ok: false,
        ...(aborted ? { aborted: true } : {}),
        pulledOps,
        pushedOps,
        scopesSynced: [...scopesSyncedSet],
        gaps,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      const pending = this.takeReceipt(entry, initialPlan.peerPrincipal);
      if (pending) {
        // An intervening policy or journal change can eliminate the expected push.
        await this.postJson(offer, '/v1/applied', pending, signal).catch(() => {});
      }
      participant?.leave();
      release();
    }
  }

  private async pullScopeFromOffer(
    offer: Offer,
    peerPrincipal: Identity,
    scope: string,
    remoteApplied: FolioVector,
    entry: InFlightSyncEntry,
  ): Promise<{ ok: boolean; pulled: number; missing: FolioRange[]; error?: string }> {
    const signal = entry.controller.signal;
    let pulled = 0;
    const collectedEnvelopes: SignedEnvelope[] = [];
    const seenOpKeys = new Map<string, FolioOp>();
    const unfulfilledMissing: FolioRange[] = [];

    let pendingRanges = computeVectorDiff(remoteApplied, this.host.getScopeVector(scope));
    if (pendingRanges.length === 0) {
      return { ok: true, pulled: 0, missing: [] };
    }

    for (let page = 0; page < 64 && pendingRanges.length > 0; page += 1) {
      if (signal.aborted) {
        throw new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'pull aborted');
      }
      if (offer.expiresAt <= this.host.now() ||
          (!this.host.auth.canPeerAccess(peerPrincipal, scope, 'write', 'outbound') &&
           !this.host.auth.canPeerAccess(peerPrincipal, scope, 'forward', 'outbound'))) {
        return { ok: false, pulled, missing: [], error: 'peer_unauthorized' };
      }

      const wantRes = await this.postJson<{
        type?: string;
        batchId?: string;
        envelopes?: unknown[];
        ranges?: FolioRange[];
        missing?: FolioRange[];
        more?: boolean;
        code?: string;
        error?: string;
      }>(
        offer,
        '/v1/want',
        {
          scope,
          ranges: pendingRanges,
          maxOps: this.host.maxBatchOps,
          byteBudget: this.host.maxBatchBytes,
        },
        signal,
      );

      if (signal.aborted) {
        throw new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'pull aborted after response');
      }

      if (wantRes.status !== 200) {
        return {
          ok: false,
          pulled,
          missing: wantRes.status === 403 ? [] : pendingRanges,
          error: wantRes.data.code || wantRes.data.error || `want failed with HTTP ${wantRes.status}`,
        };
      }

      const rawEnvelopes = Array.isArray(wantRes.data.envelopes) ? wantRes.data.envelopes : [];
      if (rawEnvelopes.length === 0 && wantRes.data.type === 'ops') {
        // Peer returned ops payload without signed envelopes -> reject, do not accept unsigned data
        if (Array.isArray((wantRes.data as Record<string, unknown>).ops)) {
          return {
            ok: false,
            pulled,
            missing: [],
            error: 'missing_signature',
          };
        }
      }

      for (const rawEnv of rawEnvelopes) {
        if (!isSignedEnvelopeShape(rawEnv)) {
          return { ok: false, pulled, missing: [], error: 'missing_signature' };
        }
        const check = this.host.auth.verifyIncomingEnvelope(rawEnv, peerPrincipal, scope, 'outbound');
        if (!check.valid) {
          return {
            ok: false,
            pulled,
            missing: [],
            error: check.code ?? 'unauthorized',
          };
        }
        const k = `${rawEnv.op.actor.length}:${rawEnv.op.actor}:${rawEnv.op.seq}`;
        const prior = seenOpKeys.get(k);
        if (prior && !opsEquivalent(prior, rawEnv.op)) {
          return { ok: false, pulled, missing: [], error: 'conflicting_duplicate' };
        }
        if (!prior) {
          if (!pendingRanges.some(r => r.actor === rawEnv.op.actor && r.fromInclusive <= rawEnv.op.seq && rawEnv.op.seq <= r.throughInclusive)) {
            return { ok: false, pulled, missing: pendingRanges, error: 'out_of_range' };
          }
          seenOpKeys.set(k, rawEnv.op);
          collectedEnvelopes.push(rawEnv);
        }
      }

      if (Array.isArray(wantRes.data.missing) && wantRes.data.missing.length > 0) {
        unfulfilledMissing.push(...wantRes.data.missing);
      }

      if (wantRes.data.more && rawEnvelopes.length > 0) {
        const deliveredMax = new Map<string, number>();
        for (const rawEnv of rawEnvelopes) {
          const env = rawEnv as SignedEnvelope;
          deliveredMax.set(env.op.actor, Math.max(deliveredMax.get(env.op.actor) ?? 0, env.op.seq));
        }
        const nextPending: FolioRange[] = [];
        for (const r of pendingRanges) {
          const got = deliveredMax.get(r.actor);
          if (got === undefined) {
            nextPending.push(r);
          } else if (got < r.throughInclusive) {
            nextPending.push({ actor: r.actor, fromInclusive: got + 1, throughInclusive: r.throughInclusive });
          }
        }
        pendingRanges = nextPending;
      } else {
        break;
      }
    }

    if (collectedEnvelopes.length === 0) {
      const missing = computeVectorDiff(remoteApplied, this.host.getScopeVector(scope));
      return { ok: missing.length === 0, pulled: 0, missing };
    }

    const ordered = orderEnvelopesCausally(collectedEnvelopes, this.host.getScopeVector(scope));
    for (let i = 0; i < ordered.length; i += this.host.maxBatchOps) {
      if (signal.aborted) {
        throw new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'pull aborted before commit');
      }
      const slice = ordered.slice(i, i + this.host.maxBatchOps);
      this.batchCounter += 1;
      const batchId = `pull:${offer.instanceId}:${this.batchCounter}`;
      try {
        const cand = await this.host.applyRemoteEnvelopes(scope, batchId, slice, () => {
          if (signal.aborted || this.host.auth.policyEpoch !== entry.policyEpoch) {
            throw new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'pull aborted before durable commit');
          }
          for (const env of slice) {
            const recheck = this.host.auth.verifyIncomingEnvelope(env, peerPrincipal, scope, 'outbound');
            if (!recheck.valid) {
              throw new FolioError(
                FOLIO_STATUS.ERR_UNAUTHORIZED,
                recheck.reason ?? 'peer or author revoked before commit',
                { code: recheck.code ?? 'unauthorized' },
              );
            }
          }
        });
        pulled += cand.accepted.length;
      } catch (err) {
        if (err instanceof FolioError && err.code === FOLIO_STATUS.ERR_MISSING_DEPS) {
          const missing = computeMissingDeps(
            ordered.slice(i).map((e) => e.op),
            this.host.getScopeVector(scope),
          );
          unfulfilledMissing.push(...missing);
          return { ok: false, pulled, missing: mergeRanges(unfulfilledMissing) };
        }
        throw err;
      }
    }

    const missing = computeVectorDiff(remoteApplied, this.host.getScopeVector(scope));
    return { ok: missing.length === 0, pulled, missing };
  }

  private takeReceipt(entry: InFlightSyncEntry, peer: Identity): PullReceipt | undefined {
    const receipt = entry.pendingReceipt;
    if (!receipt) return;
    entry.pendingReceipt = undefined;
    if (entry.controller.signal.aborted || this.host.auth.policyEpoch !== entry.policyEpoch || this.host.isPaused()) return;
    if (this.host.auth.canPeerAccess(peer, receipt.scope, 'write', 'outbound') ||
        this.host.auth.canPeerAccess(peer, receipt.scope, 'forward', 'outbound')) return receipt;
  }

  private async pushScopeToOffer(
    offer: Offer,
    peerPrincipal: Identity,
    scope: string,
    remoteApplied: FolioVector,
    entry: InFlightSyncEntry,
  ): Promise<{ ok: boolean; pushed: number; missing: FolioRange[]; error?: string; syncedVersion?: number }> {
    const signal = entry.controller.signal;
    let pushed = 0;
    let currentRemote = normalizeVector(remoteApplied);
    let overrideRanges: FolioRange[] | null = null;

    for (let round = 0; round < 64; round += 1) {
      if (signal.aborted) {
        throw new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'push aborted');
      }
      // Re-verify outbound read permission before every outbound batch (zero-leak on mid-sync revocation)
      if (!this.host.auth.canPeerAccess(peerPrincipal, scope, 'read', 'outbound')) {
        return { ok: false, pushed, missing: [], error: 'peer_unauthorized' };
      }

      const versionBeforeDiff = this.host.getMutationVersion([scope]);
      const localVector = this.host.getScopeVector(scope);
      const diffRanges = overrideRanges ?? computeVectorDiff(localVector, currentRemote);
      overrideRanges = null;
      if (diffRanges.length === 0) {
        return { ok: true, pushed, missing: [], syncedVersion: versionBeforeDiff };
      }

      const read = this.host.store.readJournalRanges(
        scope,
        diffRanges,
        this.host.maxBatchOps,
        this.host.maxBatchBytes,
      );
      if (read.envelopes.length === 0) {
        return { ok: read.missing.length === 0, pushed, missing: [...read.missing] };
      }

      const ordered = orderEnvelopesCausally(read.envelopes, currentRemote);
      this.batchCounter += 1;
      const batchId = `push:${this.host.network.self.instanceId}:${this.batchCounter}`;
      const pullReceipt = this.takeReceipt(entry, peerPrincipal);

      const res = await this.postJson<{
        type?: string;
        batchId?: string;
        scope?: string;
        code?: string;
        vector?: FolioVector;
        acceptedCount?: number;
        missing?: FolioRange[];
        error?: string;
      }>(
        offer,
        '/v1/ops',
        {
          type: 'ops',
          scope,
          batchId,
          envelopes: ordered,
          senderVector: localVector,
          ...(pullReceipt ? { pullReceipt } : {}),
        },
        signal,
      );

      if (res.status === 200 && res.data.type === 'applied') {
        const ack = res.data.vector;
        if (res.data.batchId !== batchId || res.data.scope !== scope || !isVector(ack) ||
            ordered.some(({ op }) => !Object.hasOwn(ack, op.actor) || ack[op.actor]! < op.seq)) {
          return { ok: false, pushed, missing: [], error: 'invalid_applied' };
        }
        currentRemote = normalizeVector(ack);
        this.host.store.recordPeerAck(offer.instanceId, scope, currentRemote, this.host.now());
        pushed += res.data.acceptedCount === undefined ? ordered.length : res.data.acceptedCount;
        if (!read.more) {
          const versionBeforeRemaining = this.host.getMutationVersion([scope]);
          const remaining = computeVectorDiff(this.host.getScopeVector(scope), currentRemote);
          if (remaining.length === 0) {
            return { ok: true, pushed, missing: [], syncedVersion: versionBeforeRemaining };
          }
        }
      } else if (res.status === 409 && res.data.type === 'gap' && Array.isArray(res.data.missing)) {
        if (res.data.vector) {
          currentRemote = normalizeVector(res.data.vector);
        }
        if (res.data.missing.length === 0) {
          return { ok: false, pushed, missing: [], error: res.data.error || 'unresolved gap' };
        }
        overrideRanges = res.data.missing;
      } else {
        return {
          ok: false,
          pushed,
          missing: [],
          error: res.data.code || res.data.error || `ops push failed with HTTP ${res.status}`,
        };
      }
    }

    const missing = computeVectorDiff(this.host.getScopeVector(scope), currentRemote);
    return { ok: missing.length === 0, pushed, missing };
  }

  async syncAllPeers(options?: {
    readonly scopes?: readonly string[];
    readonly deviceId?: string;
    readonly instanceId?: string;
  }): Promise<SyncSummary> {
    if (this.closed || this.host.isPaused()) {
      return {
        peersAttempted: 0,
        peersSucceeded: 0,
        peersSkippedUnauthorized: 0,
        pulledOps: 0,
        pushedOps: 0,
        results: [],
      };
    }

    const offers = this.listCandidatePeerOffers({
      deviceId: options?.deviceId,
      instanceId: options?.instanceId,
    });
    const resultsByPeer = new Map<string, PeerSyncResult>();
    const open = this.multiSource && offers.length > 1 ? this.host.openPlanner : undefined;
    const report = this.host.diagnostics?.start(open ? 'planner' : 'legacy', this.clock);
    report?.({ phase: 'planning' });

    for (let pass = 0; pass < 2; pass += 1) {
      let anyProgress = false;
      let anyGaps = false;

      const round = open && this.multiSource && pass === 0 ? new PullRound(this.host, open, this.clock,
        (peer, path, payload, signal, onStream) => this.postJson(peer.offer, path, payload, signal, onStream), report) : undefined;
      let parallel: PeerSyncResult[] | undefined;
      if (round) {
        this.rounds.add(round);
        try {
          parallel = await Promise.all(offers.map(offer => this.syncWithOffer(offer, options?.scopes, round)));
        } finally {
          this.rounds.delete(round);
        }
      }
      for (const [index, offer] of offers.entries()) {
        if (this.closed) break;
        const prev = resultsByPeer.get(offer.instanceId);
        if (pass > 0 && prev && (prev.skipped || prev.aborted || (prev.gaps.length === 0 && !anyProgress))) {
          continue;
        }
        let res = parallel?.[index] ?? await this.syncWithOffer(offer, options?.scopes);
        if (round?.rolledBack && res.aborted && !this.host.isPaused() && !this.closed) {
          const retry = await this.syncWithOffer(offer, options?.scopes);
          res = { ...retry, pulledOps: res.pulledOps + retry.pulledOps, pushedOps: res.pushedOps + retry.pushedOps };
        }
        if (res.pulledOps > 0 || res.pushedOps > 0) anyProgress = true;
        if (res.gaps.length > 0) anyGaps = true;

        if (prev) {
          resultsByPeer.set(offer.instanceId, {
            ...res,
            pulledOps: prev.pulledOps + res.pulledOps,
            pushedOps: prev.pushedOps + res.pushedOps,
            scopesSynced: [...new Set([...prev.scopesSynced, ...res.scopesSynced])],
          });
        } else {
          resultsByPeer.set(offer.instanceId, res);
        }
      }

      if (round || !anyGaps || !anyProgress) break;
    }

    const results = [...resultsByPeer.values()];
    const peersSkippedUnauthorized = results.filter((r) => r.skipped === true).length;
    const peersAttempted = results.length - peersSkippedUnauthorized;
    const summary: SyncSummary = {
      peersAttempted,
      peersSucceeded: results.filter((r) => r.ok).length,
      peersSkippedUnauthorized,
      pulledOps: results.reduce((acc, r) => acc + r.pulledOps, 0),
      pushedOps: results.reduce((acc, r) => acc + r.pushedOps, 0),
      results,
    };
    const cancelled = this.closed || this.host.isPaused() || results.some(r => r.aborted);
    report?.({ phase: cancelled ? 'cancelled' : summary.peersSucceeded > 0 && summary.peersSucceeded === peersAttempted ? 'complete' : 'failed',
      ...(!peersAttempted ? { waitReason: 'no_source' as const } : {}) });
    this.host.onSyncCompleted?.(summary);
    return summary;
  }

  async catchUp(options?: {
    readonly scopes?: readonly string[];
    readonly deviceId?: string;
    readonly instanceId?: string;
    readonly offer?: Offer;
  }): Promise<CatchUpSummary> {
    let summary: SyncSummary;
    if (options?.offer) {
      const single = await this.syncWithOffer(options.offer, options.scopes);
      summary = {
        peersAttempted: single.skipped ? 0 : 1,
        peersSucceeded: single.ok ? 1 : 0,
        peersSkippedUnauthorized: single.skipped ? 1 : 0,
        pulledOps: single.pulledOps,
        pushedOps: single.pushedOps,
        results: [single],
      };
      if (!this.host.isPaused()) {
        this.host.onSyncCompleted?.(summary);
      }
    } else {
      summary = await this.syncAllPeers({
        scopes: options?.scopes,
        deviceId: options?.deviceId,
        instanceId: options?.instanceId,
      });
    }

    const gapsByScope = new Map<string, FolioRange[]>();
    const trackedScopes = new Set<string>(options?.scopes ?? this.host.listScopes());
    for (const r of summary.results) {
      for (const s of r.scopesSynced) trackedScopes.add(s);
      for (const g of r.gaps) {
        trackedScopes.add(g.scope);
        let list = gapsByScope.get(g.scope);
        if (!list) {
          list = [];
          gapsByScope.set(g.scope, list);
        }
        list.push(...g.missing);
      }
    }

    const scopes: CatchUpScopeStatus[] = [...trackedScopes].sort().map((scope) => {
      const gaps = mergeRanges(gapsByScope.get(scope) ?? []);
      return {
        scope,
        vector: this.host.getScopeVector(scope),
        complete: gaps.length === 0,
        gaps,
      };
    });

    const allAttemptedOk = summary.results.every((r) => r.skipped || r.ok);
    const noGaps = scopes.every((s) => s.complete);

    return {
      peersAttempted: summary.peersAttempted,
      peersSucceeded: summary.peersSucceeded,
      peersSkippedUnauthorized: summary.peersSkippedUnauthorized,
      pulledOps: summary.pulledOps,
      pushedOps: summary.pushedOps,
      complete: allAttemptedOk && noGaps,
      scopes,
      results: summary.results,
    };
  }
}

export { DEFAULT_MAX_BATCH_BYTES, DEFAULT_MAX_BATCH_OPS };
