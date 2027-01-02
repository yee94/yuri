import { Context, Effect, Layer, type Scope } from 'effect';
import type { Mutation, Offer } from '../contracts.ts';
import { ReplicaAuthController } from './auth.ts';
import { ReplicaDiagnostics } from './diagnostics.ts';
import { loadFolioEngine, normalizeVector } from './folio-loader.ts';
import { ReplicaStore } from './store.ts';
import {
  computeVectorDiff,
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_BATCH_OPS,
  FolioSyncTransport,
} from './sync-protocol.ts';
import {
  FOLIO_ABI_MAJOR,
  FOLIO_ABI_MINOR,
  FOLIO_CONTRACT_ID,
  FOLIO_STATUS,
  FolioAbiError,
  FolioError,
  type AuthPolicyPatch,
  type CatchUpSummary,
  type CreateReplicaOptions,
  type FolioCheckpointBundle,
  type FolioCheckpointInstallOptions,
  type FolioCheckpointInstallResult,
  type FolioCheckpointManifest,
  type FolioDeltaCandidate,
  type FolioEngineAdapter,
  type FolioOp,
  type FolioScopeHandle,
  type FolioState,
  type FolioVector,
  type PeerAccessRule,
  type PeerSyncResult,
  type ReplicaInstance,
  type RevokePeerTarget,
  type SignedEnvelope,
  type SignedGrant,
  type SyncSummary,
} from './types.ts';

function headsToValues(heads: readonly FolioOp[]): readonly (string | null)[] {
  return heads.map((op) => (op.kind === 'delete' ? null : op.value));
}

function cloneVector(vec: FolioVector): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(vec)) {
    if (v > 0) {
      Object.defineProperty(out, k, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

export function coversVector(have: FolioVector, need: FolioVector): boolean {
  for (const [actor, neededSeq] of Object.entries(need)) {
    if (!Number.isInteger(neededSeq) || neededSeq <= 0) continue;
    const haveSeq = Object.prototype.hasOwnProperty.call(have, actor) ? have[actor]! : 0;
    if (haveSeq < neededSeq) return false;
  }
  return true;
}

interface ScopeRuntime {
  handle: FolioScopeHandle | null;
  vector: Map<string, number>;
  heads: Map<string, readonly FolioOp[]>;
  queue: Promise<void>;
}

export async function createReplica(options: CreateReplicaOptions): Promise<ReplicaInstance> {
  const { network, dataDir } = options;
  if (!dataDir || dataDir.length === 0) {
    throw new Error('createReplica requires a non-empty dataDir');
  }

  const now = options.now ?? Date.now;

  // 1. Load real Folio replication engine and verify full folio.replication/1 + FR signing binding (no silent downgrade)
  const engine: FolioEngineAdapter =
    options.folioAdapter ??
    (await loadFolioEngine({
      folioLibPath: options.folioLibPath,
      folioSdkPath: options.folioSdkPath,
    }));

  if (
    engine.info.contract !== FOLIO_CONTRACT_ID ||
    engine.info.abiMajor !== FOLIO_ABI_MAJOR ||
    engine.info.abiMinor < FOLIO_ABI_MINOR ||
    !engine.info.hasDeltaTx ||
    !engine.info.hasCheckpointStream ||
    !engine.info.hasReplication ||
    !engine.info.hasNativeAuth ||
    !engine.auth
  ) {
    throw new FolioAbiError(
      `Folio engine '${engine.info.mode}' (${engine.info.contract}, ABI ${engine.info.abiMajor}.${engine.info.abiMinor}) lacks required folio.replication/1 ABI 1.1 incremental, checkpoint, or Ed25519 signing bindings; refusing silent downgrade`,
      FOLIO_STATUS.ERR_UNSUPPORTED,
    );
  }

  // 2. Open Gateway SQLite durable store
  const store = await ReplicaStore.open(dataDir);

  // 3. Initialize cryptographic authorization & FR signing controller (external issuer OR Tandem peer key pinning)
  let authController: ReplicaAuthController;
  try {
    authController = new ReplicaAuthController({
      self: network.self,
      nativeAuth: engine.auth,
      store,
      config: options.auth,
      topLevelAuthorizePeer: options.authorizePeer,
      topLevelPeerGrants: options.peerGrants,
      explicitActorId: options.actorId,
      now,
    });
  } catch (err) {
    store.close();
    throw err;
  }

  const actorId = authController.actorId;
  const scopes = new Map<string, ScopeRuntime>();
  const listeners = new Set<(scope: string, keys: readonly string[]) => void>();
  const syncListeners = new Set<(summary: SyncSummary) => void>();
  let closed = false;
  let paused = Boolean(options.paused);
  let batchSeq = 0;
  let globalMutationVersion = 0;
  const scopeMutationVersions = new Map<string, number>();

  function bumpMutationVersion(scope: string): void {
    globalMutationVersion += 1;
    scopeMutationVersions.set(scope, globalMutationVersion);
  }

  function getMutationVersion(targetScopes?: readonly string[]): number {
    if (!targetScopes || targetScopes.length === 0) {
      return globalMutationVersion;
    }
    let maxVersion = 0;
    for (const s of targetScopes) {
      const v = scopeMutationVersions.get(s) ?? 0;
      if (v > maxVersion) maxVersion = v;
    }
    return maxVersion;
  }

  function hydrateScopeFromState(state: FolioState, openNativeHandle: boolean): ScopeRuntime {
    const vector = new Map<string, number>();
    for (const [actor, seq] of Object.entries(state.vector)) {
      if (seq > 0) vector.set(actor, seq);
    }
    const heads = new Map<string, readonly FolioOp[]>();
    for (const key of Object.keys(state.heads)) {
      const list = state.heads[key];
      if (list && list.length > 0) {
        heads.set(key, list);
      }
    }
    const hasState = vector.size > 0 || heads.size > 0;
    const handle = openNativeHandle ? engine.openScope(state.scope, hasState ? state : undefined) : null;
    return {
      handle,
      vector,
      heads,
      queue: Promise.resolve(),
    };
  }

  // 4. Restore all persisted scopes synchronously into memory + real Folio native handles
  try {
    const persisted = store.loadAllScopes();
    for (const snap of persisted) {
      scopes.set(snap.scope, hydrateScopeFromState(snap.state, true));
    }
  } catch (err) {
    for (const rt of scopes.values()) {
      try {
        rt.handle?.close();
      } catch {
        // ignore cleanup errors
      }
    }
    scopes.clear();
    store.close();
    throw err;
  }

  function ensureOpen(): void {
    if (closed) {
      throw new Error('Replica instance is closed');
    }
  }

  function validateScopeName(scope: string): void {
    if (typeof scope !== 'string' || scope.length === 0) {
      throw new FolioError(FOLIO_STATUS.ERR_INVALID_ARG, 'scope must be a non-empty string');
    }
  }

  function getOrCreateScopeRuntime(scope: string): ScopeRuntime {
    let rt = scopes.get(scope);
    if (!rt) {
      const state = store.loadScopeState(scope);
      rt = hydrateScopeFromState(state, true);
      scopes.set(scope, rt);
    } else if (!rt.handle || rt.handle.isClosed) {
      // Rebuild native Folio handle cleanly from authoritative SQLite state (F2 recovery)
      const state = store.loadScopeState(scope);
      rt.vector.clear();
      for (const [actor, seq] of Object.entries(state.vector)) {
        if (seq > 0) rt.vector.set(actor, seq);
      }
      rt.heads.clear();
      for (const key of Object.keys(state.heads)) {
        const list = state.heads[key];
        if (list && list.length > 0) rt.heads.set(key, list);
      }
      const hasState = rt.vector.size > 0 || rt.heads.size > 0;
      rt.handle = engine.openScope(scope, hasState ? state : undefined);
    }
    return rt;
  }

  function mapToVector(map: Map<string, number>): FolioVector {
    const out: Record<string, number> = {};
    for (const [k, v] of map.entries()) {
      if (v > 0) {
        Object.defineProperty(out, k, {
          value: v,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return out;
  }

  function refreshMemoryFromPersisted(scope: string, rt: ScopeRuntime): void {
    const state = store.loadScopeState(scope);
    rt.vector.clear();
    for (const [actor, seq] of Object.entries(state.vector)) {
      if (seq > 0) rt.vector.set(actor, seq);
    }
    rt.heads.clear();
    for (const key of Object.keys(state.heads)) {
      const list = state.heads[key];
      if (list && list.length > 0) rt.heads.set(key, list);
    }
  }

  function invalidateHandle(rt: ScopeRuntime): void {
    if (rt.handle) {
      try {
        rt.handle.close();
      } catch {
        // ignore close error on mismatched handle
      }
      rt.handle = null;
    }
  }

  function enqueueScope<T>(scope: string, fn: () => Promise<T>): Promise<T> {
    let rt = scopes.get(scope);
    if (!rt) {
      rt = {
        handle: null,
        vector: new Map(),
        heads: new Map(),
        queue: Promise.resolve(),
      };
      scopes.set(scope, rt);
    }
    const prev = rt.queue;
    let release!: () => void;
    rt.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(async () => {
      try {
        return await fn();
      } finally {
        release();
      }
    });
  }

  function notifyListeners(scope: string, changedKeys: readonly string[]): void {
    if (changedKeys.length === 0 || closed) return;
    const frozenKeys = Object.freeze([...changedKeys]);
    for (const listener of [...listeners]) {
      try {
        listener(scope, frozenKeys);
      } catch {
        // Isolate subscriber exceptions from replication pipeline
      }
    }
  }

  /**
   * Core F2 durable commit pipeline:
   *   1. Optional pre-commit guard (revocation/abort fence)
   *   2. Stage ops in real Folio Core handle (validates causality, O(|changed|) delta reduction)
   *   3. Persist delta + signed envelopes + vector + outbox in single SQLite BEGIN IMMEDIATE tx
   *   4. Commit staged candidate in Folio Core memory
   *   5. Update synchronous read view & notify subscribers
   */
  function applyStagedBatch(
    scope: string,
    rt: ScopeRuntime,
    batchId: string,
    envelopes: readonly SignedEnvelope[],
    recordOutbox: boolean,
    guard?: () => void,
  ): FolioDeltaCandidate {
    guard?.();

    const handle = rt.handle!;
    const expectedVector = mapToVector(rt.vector);
    const ops = envelopes.map((e) => e.op);
    const pending = handle.stage(batchId, expectedVector, ops);
    const { candidate } = pending;

    try {
      options.faultHooks?.beforePersist?.(candidate);
      guard?.();

      if (envelopes.length > 0) {
        store.commitDelta({
          scope,
          actorId,
          candidate,
          envelopes,
          nowMs: now(),
          recordOutbox,
        });
      }
    } catch (err) {
      try {
        pending.abort();
      } catch {
        invalidateHandle(rt);
      }
      throw err;
    }

    try {
      options.faultHooks?.afterPersistBeforeCommit?.(candidate);
      pending.commit();
    } catch (err) {
      // SQLite already committed durable state, but Folio in-memory handle is out of sync.
      // Close mismatched handle and rehydrate read view from authoritative SQLite.
      invalidateHandle(rt);
      refreshMemoryFromPersisted(scope, rt);
      throw err;
    }

    for (const [actor, seq] of Object.entries(normalizeVector(candidate.nextVector))) {
      rt.vector.set(actor, seq);
    }
    for (const item of candidate.changed) {
      if (item.heads.length === 0) {
        rt.heads.delete(item.key);
      } else {
        rt.heads.set(item.key, item.heads);
      }
    }

    if (candidate.accepted.length > 0 || candidate.changed.length > 0) {
      bumpMutationVersion(scope);
    }

    const changedKeys = candidate.changed.map((c) => c.key);
    notifyListeners(scope, changedKeys);
    return candidate;
  }

  async function applyRemoteEnvelopes(
    scope: string,
    batchId: string,
    envelopes: readonly SignedEnvelope[],
    guard?: () => void,
  ): Promise<FolioDeltaCandidate> {
    ensureOpen();
    validateScopeName(scope);
    return await enqueueScope(scope, async () => {
      ensureOpen();
      const rt = getOrCreateScopeRuntime(scope);
      return applyStagedBatch(scope, rt, batchId, envelopes, false, guard);
    });
  }

  const scheduledScopes = new Set<string>();
  let scheduledFullAntiEntropy = false;
  let scheduledTimer: ReturnType<typeof setTimeout> | null = null;
  let periodicTimer: ReturnType<typeof setInterval> | null = null;
  const activeBackgroundSyncs = new Set<Promise<unknown>>();

  function notifySyncListeners(summary: SyncSummary): void {
    if (closed) return;
    for (const listener of [...syncListeners]) {
      try {
        listener(summary);
      } catch {
        // Isolate monitor/observer exceptions from sync pipeline
      }
    }
  }

  const diagnostics = new ReplicaDiagnostics();
  const transport = new FolioSyncTransport({
    diagnostics,
    openPlanner: engine.openPlanner,
    checkpointParts: engine.checkpointParts,
    installRecovery: (manifest, parts, guard) => installCheckpoint(manifest.scope, manifest, parts, {
      trustedSigners: [manifest.signer], policyEpoch: manifest.policyEpoch, allowIncomparable: true,
    }, guard),
    multiSource: options.multiSource,
    monotonicNow: options.monotonicNow,
    network,
    discoveryScope: options.discoveryScope,
    store,
    auth: authController,
    maxBatchOps: options.maxBatchOps ?? DEFAULT_MAX_BATCH_OPS,
    maxBatchBytes: options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES,
    now,
    isPaused: () => paused,
    onSyncCompleted: notifySyncListeners,
    listScopes,
    getScopeVector: vector,
    getMutationVersion,
    applyRemoteEnvelopes,
  });
  transport.publish();

  function trackBackgroundSync(run: Promise<unknown>): void {
    activeBackgroundSyncs.add(run);
    run.finally(() => {
      activeBackgroundSyncs.delete(run);
    });
  }

  function triggerScheduledSync(fullAntiEntropy = false, retryCount = 0): void {
    if (closed || paused) return;
    if (fullAntiEntropy) {
      scheduledFullAntiEntropy = true;
    }
    if (scheduledTimer !== null) return;
    scheduledTimer = setTimeout(() => {
      scheduledTimer = null;
      if (closed || paused) return;
      const runFull = scheduledFullAntiEntropy;
      scheduledFullAntiEntropy = false;
      const toPush = [...scheduledScopes];
      scheduledScopes.clear();
      const run = (async () => {
        try {
          const summary =
            runFull || toPush.length === 0
              ? await transport.syncAllPeers()
              : await transport.syncAllPeers({ scopes: toPush });
          // If an in-flight background push was interrupted by policy invalidation, schedule a follow-up pass
          // under the latest policy (unauthorized peers skip cleanly with zero packets; still-authorized scopes converge).
          if (!closed && !paused && retryCount < 2 && summary.results.some((r) => r.aborted === true)) {
            if (!runFull) {
              for (const s of toPush) scheduledScopes.add(s);
            }
            triggerScheduledSync(runFull, retryCount + 1);
          }
        } catch {
          // Background sync is best-effort; durable outbox retains pending envelopes
        }
      })();
      trackBackgroundSync(run);
    }, 0);
    scheduledTimer.unref?.();
  }

  function scheduleAsyncPush(scope: string): void {
    if (closed) return;
    scheduledScopes.add(scope);
    if (paused) return;
    triggerScheduledSync(false);
  }

  const syncIntervalMs = options.syncIntervalMs ?? 5000;
  if (syncIntervalMs > 0) {
    periodicTimer = setInterval(() => {
      if (closed || paused || activeBackgroundSyncs.size > 0 || transport.hasActiveSync()) return;
      const run = transport.syncAllPeers().catch(() => {
        // Periodic anti-entropy ignores transient peer failures
      });
      trackBackgroundSync(run);
    }, syncIntervalMs);
    periodicTimer.unref?.();
  }

  async function write(scope: string, changes: readonly Mutation[]): Promise<void> {
    ensureOpen();
    validateScopeName(scope);
    if (changes.length === 0) return;

    await enqueueScope(scope, async () => {
      ensureOpen();
      const rt = getOrCreateScopeRuntime(scope);
      const currentVector = mapToVector(rt.vector);
      const workingVector: Record<string, number> = cloneVector(currentVector);
      const envelopes: SignedEnvelope[] = [];
      let nextSeq = Object.prototype.hasOwnProperty.call(workingVector, actorId) ? workingVector[actorId]! : 0;

      for (const change of changes) {
        if (typeof change.key !== 'string') {
          throw new FolioError(FOLIO_STATUS.ERR_INVALID_ARG, 'mutation key must be a string');
        }
        const deps = cloneVector(workingVector);
        nextSeq += 1;
        workingVector[actorId] = nextSeq;

        const existingHeads = rt.heads.get(change.key);
        const kind =
          change.value === null ? 'delete' : existingHeads && existingHeads.length > 1 ? 'resolve' : 'put';
        const op: FolioOp = {
          scope,
          actor: actorId,
          seq: nextSeq,
          deps,
          key: change.key,
          kind,
          value: change.value === null ? '' : change.value,
        };
        // Cryptographically sign every local op via FR native folio_auth_sign
        envelopes.push(authController.signLocalOp(scope, op));
      }

      batchSeq += 1;
      const batchId = `local:${actorId}:${batchSeq}`;
      applyStagedBatch(scope, rt, batchId, envelopes, true);
    });

    scheduleAsyncPush(scope);
  }

  function get(scope: string, key: string): readonly (string | null)[] {
    const rt = scopes.get(scope);
    if (!rt) return [];
    const heads = rt.heads.get(key);
    if (!heads || heads.length === 0) return [];
    return headsToValues(heads);
  }

  function scan(scope: string, prefix: string): Iterable<[string, readonly (string | null)[]]> {
    const rt = scopes.get(scope);
    if (!rt) return [];
    const entries: Array<[string, readonly (string | null)[]]> = [];
    for (const [key, heads] of rt.heads.entries()) {
      if (heads.length > 0 && key.startsWith(prefix)) {
        entries.push([key, headsToValues(heads)]);
      }
    }
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return entries;
  }

  function vector(scope: string): Record<string, number> {
    const rt = scopes.get(scope);
    if (!rt) return {};
    return cloneVector(mapToVector(rt.vector));
  }

  function subscribe(listener: (scope: string, keys: readonly string[]) => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function listScopes(): readonly string[] {
    return [...scopes.keys()].sort();
  }

  function covers(scope: string, need: FolioVector): boolean {
    const res = engine.covers(
      { scope, formatEpoch: 1, vector: vector(scope) },
      { scope, formatEpoch: 1, vector: need },
    );
    return res.covers;
  }

  async function sync(scope?: string): Promise<SyncSummary> {
    ensureOpen();
    return await transport.syncAllPeers(scope ? { scopes: [scope] } : undefined);
  }

  async function syncWithOffer(offer: Offer, scope?: string): Promise<PeerSyncResult> {
    ensureOpen();
    return await transport.syncWithOffer(offer, scope ? [scope] : undefined);
  }

  async function onPeerOnline(
    target?: Offer | { readonly deviceId?: string; readonly instanceId?: string },
    opts?: { readonly scopes?: readonly string[] },
  ): Promise<CatchUpSummary> {
    ensureOpen();
    if (target && 'id' in target && 'service' in target && 'metadata' in target) {
      return await transport.catchUp({ offer: target, scopes: opts?.scopes });
    }
    return await transport.catchUp({
      deviceId: target?.deviceId,
      instanceId: target?.instanceId,
      scopes: opts?.scopes,
    });
  }

  async function grantPeerAccess(
    rule: PeerAccessRule,
    opts?: {
      readonly policyEpoch?: number;
      readonly localGrant?: SignedGrant;
      readonly catchUp?: boolean;
      readonly scopes?: readonly string[];
    },
  ): Promise<CatchUpSummary | null> {
    ensureOpen();
    authController.grantPeerAccess(rule, {
      policyEpoch: opts?.policyEpoch,
      localGrant: opts?.localGrant,
    });
    if (opts?.catchUp === false) {
      return null;
    }
    const scopesToSync =
      opts?.scopes ??
      (rule.scopes.includes('*') ? undefined : rule.scopes);
    return await transport.catchUp({
      deviceId: rule.deviceId,
      instanceId: rule.instanceId,
      scopes: scopesToSync,
    });
  }

  async function catchUp(opts?: {
    readonly scopes?: readonly string[];
    readonly deviceId?: string;
    readonly instanceId?: string;
  }): Promise<CatchUpSummary> {
    ensureOpen();
    return await transport.catchUp(opts);
  }

  function setPaused(nextPaused: boolean): void {
    if (closed) return;
    const normalized = Boolean(nextPaused);
    if (paused === normalized) return;
    paused = normalized;
    if (paused) {
      if (scheduledTimer !== null) {
        clearTimeout(scheduledTimer);
        scheduledTimer = null;
      }
      transport.abortInFlight({ all: true });
    } else {
      // Resume: trigger background anti-entropy sync to catch up anything missed while paused
      triggerScheduledSync(true);
    }
  }

  function onSync(listener: (summary: SyncSummary) => void): () => void {
    syncListeners.add(listener);
    return () => {
      syncListeners.delete(listener);
    };
  }

  async function exportCheckpoint(
    scope: string,
    opts?: { readonly chunkBytes?: number; readonly requiredBlocks?: readonly string[] },
  ): Promise<FolioCheckpointBundle> {
    ensureOpen();
    validateScopeName(scope);
    return await enqueueScope(scope, async () => {
      ensureOpen();
      const rt = getOrCreateScopeRuntime(scope);
      const handle = rt.handle!;
      if (typeof handle.exportCheckpoint !== 'function') {
        throw new FolioAbiError(
          'Folio engine does not support F5 checkpoint export',
          FOLIO_STATUS.ERR_UNSUPPORTED,
        );
      }
      const signing = authController.getCheckpointSigningMaterial();
      return handle.exportCheckpoint({
        formatEpoch: 1,
        policyEpoch: authController.policyEpoch,
        chunkBytes: opts?.chunkBytes ?? 65536,
        requiredBlocks: opts?.requiredBlocks,
        signer: signing.signer,
        privateKey: signing.privateKey,
      });
    });
  }

  async function installCheckpoint(
    scope: string,
    manifest: FolioCheckpointManifest,
    parts: ReadonlyMap<string, Uint8Array> | ReadonlyArray<{ readonly partId: string; readonly bytes: Uint8Array }>,
    opts?: FolioCheckpointInstallOptions,
    recoveryGuard?: () => void,
  ): Promise<FolioCheckpointInstallResult> {
    ensureOpen();
    validateScopeName(scope);
    if (!manifest || manifest.scope !== scope) {
      throw new FolioError(
        FOLIO_STATUS.ERR_SCOPE_MISMATCH,
        `checkpoint manifest scope '${manifest?.scope ?? ''}' does not match target scope '${scope}'`,
      );
    }
    if (typeof engine.importCheckpoint !== 'function') {
      throw new FolioAbiError(
        'Folio engine does not support F5 checkpoint import',
        FOLIO_STATUS.ERR_UNSUPPORTED,
      );
    }

    const partMap =
      parts instanceof Map
        ? (parts as ReadonlyMap<string, Uint8Array>)
        : new Map(
            (parts as ReadonlyArray<{ readonly partId: string; readonly bytes: Uint8Array }>).map((p) => [
              p.partId,
              p.bytes,
            ]),
          );

    return await enqueueScope(scope, async () => {
      ensureOpen();
      const rt = getOrCreateScopeRuntime(scope);
      const currentVector = mapToVector(rt.vector);

      recoveryGuard?.();
      // 1. Run full native F5 verification (parts, digests, signature, policyEpoch, vector coverage)
      //    BEFORE touching SQLite or existing in-memory state.
      const newHandle = engine.importCheckpoint!(manifest, partMap, {
        formatEpoch: opts?.formatEpoch ?? 1,
        policyEpoch: opts?.policyEpoch ?? authController.policyEpoch,
        maxBytes: opts?.maxBytes,
        trustedSigners: opts?.trustedSigners,
        allowIncomparable: opts?.allowIncomparable ?? false,
        currentVector,
      });

      let newState: FolioState;
      try {
        if (recoveryGuard) {
          // Rebuild unseen local branches on the isolated F5 handle before the atomic swap.
          let progress = manifest.cut;
          while (!coversVector(progress, currentVector)) {
            const tail = store.readJournalRanges(scope, computeVectorDiff(currentVector, progress),
              options.maxBatchOps ?? DEFAULT_MAX_BATCH_OPS, options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES);
            if (tail.missing.length || !tail.ops.length) throw new FolioError(FOLIO_STATUS.ERR_INCOMPARABLE, 'incomplete local checkpoint tail');
            const pending = newHandle.stage(`checkpoint-tail:${++batchSeq}`, progress, tail.ops);
            pending.commit();
            progress = pending.candidate.nextVector;
          }
          recoveryGuard();
        }
        newState = newHandle.readState();
        // 2. Atomically replace durable SQLite state inside one BEGIN IMMEDIATE transaction
        store.installCheckpointState({
          scope,
          actorId,
          expectedBaseVector: currentVector,
          state: newState,
          checkpointId: manifest.checkpointId,
          manifestJson: JSON.stringify(manifest),
          manifestDigest: engine.checkpointParts?.checkpointDigest(manifest),
          parts: partMap,
          nowMs: now(),
        });
      } catch (err) {
        try {
          newHandle.close();
        } catch {
          // ignore close failure
        }
        throw err;
      }

      // 3. Switch live handle & synchronous read view only after durable SQLite commit succeeds
      const oldKeys = new Set(rt.heads.keys());
      invalidateHandle(rt);
      rt.handle = newHandle;
      rt.vector.clear();
      for (const [actor, seq] of Object.entries(normalizeVector(newState.vector))) {
        if (seq > 0) rt.vector.set(actor, seq);
      }
      rt.heads.clear();
      const changedKeySet = new Set<string>(oldKeys);
      for (const [key, list] of Object.entries(newState.heads)) {
        if (list.length > 0) {
          rt.heads.set(key, list);
          changedKeySet.add(key);
        }
      }

      const changedKeys = [...changedKeySet].sort();
      bumpMutationVersion(scope);
      notifyListeners(scope, changedKeys);

      return {
        scope,
        checkpointId: manifest.checkpointId,
        vector: cloneVector(newState.vector),
        changedKeys,
      };
    });
  }

  function invalidatePeerAccess(deviceId: string): void {
    if (closed) return;
    authController.invalidatePeerAccess(deviceId);
  }

  function revokePeer(target: RevokePeerTarget, opts?: { readonly policyEpoch?: number }): void {
    ensureOpen();
    authController.revokePeer(target, opts);
  }

  function updateAuthPolicy(patch: AuthPolicyPatch): void {
    ensureOpen();
    authController.updateAuthPolicy(patch);
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    listeners.clear();
    syncListeners.clear();
    scheduledScopes.clear();
    scheduledFullAntiEntropy = false;
    if (scheduledTimer !== null) {
      clearTimeout(scheduledTimer);
      scheduledTimer = null;
    }
    if (periodicTimer !== null) {
      clearInterval(periodicTimer);
      periodicTimer = null;
    }
    transport.close();
    diagnostics.close();

    if (activeBackgroundSyncs.size > 0) {
      await Promise.allSettled([...activeBackgroundSyncs]);
      activeBackgroundSyncs.clear();
    }

    const pendingQueues = [...scopes.values()].map((rt) => rt.queue.catch(() => {}));
    await Promise.all(pendingQueues);

    for (const rt of scopes.values()) {
      invalidateHandle(rt);
    }
    scopes.clear();
    store.close();
  }

  return {
    actorId,
    engineInfo: engine.info,
    get closed() {
      return closed;
    },
    get paused() {
      return paused;
    },
    get policyEpoch() {
      return authController.policyEpoch;
    },
    get,
    scan,
    write,
    vector,
    subscribe,
    scopes: listScopes,
    covers,
    sync,
    syncWithOffer,
    setPaused,
    onSync,
    onDiagnostic: listener => diagnostics.subscribe(listener),
    setMultiSourceEnabled: enabled => transport.setMultiSourceEnabled(enabled),
    onPeerOnline,
    grantPeerAccess,
    catchUp,
    exportCheckpoint,
    installCheckpoint,
    invalidatePeerAccess,
    revokePeer,
    updateAuthPolicy,
    close,
  };
}

export class SwarmReplica extends Context.Service<SwarmReplica, ReplicaInstance>()(
  '@yuriai/gateway/SwarmReplica',
) {}

export function createReplicaScoped(
  options: CreateReplicaOptions,
): Effect.Effect<ReplicaInstance, Error, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: () => createReplica(options),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
    (instance) => Effect.promise(() => instance.close()),
  );
}

export function SwarmReplicaLayer(options: CreateReplicaOptions): Layer.Layer<SwarmReplica, Error> {
  return Layer.effect(SwarmReplica, createReplicaScoped(options));
}
