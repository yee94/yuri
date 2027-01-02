import type { Handler, Identity, Network, Offer, Publication, Replica } from '../contracts.ts';
import type { PeerSyncResult, SyncSummary } from '../replica/types.ts';
import { compareVectors, coverageSatisfies, filterOffers, mergeVectors } from './policy.ts';
import type { CatalogStore } from './store.ts';
import type { ReplicaBridge } from './sync.ts';
import {
  SWARM_CATALOG_PROTOCOL_VERSION,
  type CatalogReplicaSync,
  type InstanceRef,
  type MirrorJoinPhase,
  type MirrorJoinProgress,
  type VectorClock,
} from './types.ts';

export const MIRROR_JOIN_META_KEY = 'mirror_join_state_v1';

const DEFAULT_RETRY_BASE_MS = 250;
const DEFAULT_RETRY_MAX_MS = 5000;

export interface PersistedMirrorJoinState {
  readonly version: 1;
  readonly status: 'pending' | 'ready';
  readonly legacyPreExisting: boolean;
  readonly mode?: 'first_device' | 'peer_merged' | 'legacy_upgraded' | 'provisioned';
  readonly lastPhase?: MirrorJoinPhase;
  readonly completedAt?: number;
  readonly peerDeviceId?: string;
  readonly peerInstanceId?: string;
  readonly coverage?: Record<string, VectorClock>;
  readonly joinTarget?: Record<string, VectorClock>;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface MirrorJoinCoordinatorOptions {
  readonly network: Network;
  readonly replica: Replica;
  readonly replicaSync?: CatalogReplicaSync;
  readonly selfIdentity: Identity;
  readonly selfInstance: InstanceRef;
  readonly spaceId: string;
  readonly gatewayId: string;
  readonly deviceName: string;
  readonly publishServices: boolean;
  readonly hasLocalSources: boolean;
  readonly autoSyncOnStart: boolean;
  readonly isFirstDevice?: () => boolean;
  readonly handoffPeers?: () => Promise<readonly string[] | null>;
  readonly now: () => number;
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
  readonly catalogHandler: Handler;
  readonly runLocalInitialScan: () => Promise<{ readonly complete: boolean }>;
  readonly flushLocalUnpublished?: () => Promise<void>;
  readonly onJoinProgress?: (progress: MirrorJoinProgress) => void;
}

export interface MirrorJoinCoordinator {
  initialize(store: CatalogStore, replicaBridge: ReplicaBridge): void;
  onEventSubscriptionReady(): void;
  notifyLocalScanStage(stage: 'preparing_local' | 'uploading_local'): void;
  notifyLocalInitialScanComplete(): void;
  refreshPublishedMetadata(): void;
  isMirrorReady(): boolean;
  getProgress(): MirrorJoinProgress;
  getInitialJoinProgress(): MirrorJoinProgress | null;
  retryInitialJoin(): boolean;
  close(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneVector(vec: VectorClock): VectorClock {
  const out: Record<string, number> = {};
  for (const [actor, seq] of Object.entries(vec)) {
    if (typeof seq === 'number' && Number.isFinite(seq) && seq > 0) {
      out[actor] = seq;
    }
  }
  return out;
}

function cloneCoverage(coverage: Record<string, VectorClock>): Record<string, VectorClock> {
  const out: Record<string, VectorClock> = {};
  for (const scope of Object.keys(coverage).sort()) {
    out[scope] = cloneVector(coverage[scope]!);
  }
  return out;
}

function hasNonEmptyVector(vec: VectorClock | undefined): boolean {
  if (!vec) return false;
  for (const seq of Object.values(vec)) {
    if (typeof seq === 'number' && Number.isFinite(seq) && seq > 0) return true;
  }
  return false;
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .filter((k) => record[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
    .join(',')}}`;
}

function listReplicaScopes(
  replica: Replica,
  replicaSync: CatalogReplicaSync | null,
): readonly string[] {
  if (typeof replicaSync?.scopes === 'function') {
    return replicaSync.scopes();
  }
  const candidate = replica as unknown as { scopes?: () => readonly string[] };
  if (typeof candidate.scopes === 'function') {
    return candidate.scopes();
  }
  return [];
}

function resolveReplicaActorId(
  replica: Replica,
  replicaSync: CatalogReplicaSync | null,
): string | undefined {
  if (typeof replicaSync?.actorId === 'string') return replicaSync.actorId;
  const candidate = replica as unknown as { actorId?: unknown };
  return typeof candidate.actorId === 'string' ? candidate.actorId : undefined;
}

function scopeHydrationPriority(scope: string): number {
  if (scope.endsWith(':projects')) return 0;
  if (scope.includes(':sessions:')) return 1;
  if (scope.endsWith(':org')) return 2;
  return 3;
}

export function resolveReplicaSync(
  replica: Replica,
  explicit?: CatalogReplicaSync,
): CatalogReplicaSync | null {
  if (explicit) return explicit;
  const candidate = replica as unknown as Partial<CatalogReplicaSync>;
  if (typeof candidate.sync !== 'function') return null;
  return {
    get actorId() {
      return typeof candidate.actorId === 'string' ? candidate.actorId : undefined;
    },
    get paused() {
      return typeof candidate.paused === 'boolean' ? candidate.paused : undefined;
    },
    scopes: typeof candidate.scopes === 'function' ? () => candidate.scopes!() : undefined,
    sync: (scope?: string) => candidate.sync!(scope),
    onSync:
      typeof candidate.onSync === 'function'
        ? (listener) => candidate.onSync!(listener)
        : undefined,
  };
}

function parsePersistedState(raw: string | undefined): PersistedMirrorJoinState | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    if (parsed.version !== 1) return null;
    if (parsed.status !== 'pending' && parsed.status !== 'ready') return null;
    if (typeof parsed.legacyPreExisting !== 'boolean') return null;
    return parsed as unknown as PersistedMirrorJoinState;
  } catch {
    return null;
  }
}

function hasRemoteCatalogEvidence(
  store: CatalogStore,
  selfInstance: InstanceRef,
  gatewayId: string,
  selfActorId?: string,
): boolean {
  for (const src of store.listKnownSources()) {
    if (src.deviceId !== selfInstance.deviceId || src.gatewayId !== gatewayId) {
      return true;
    }
  }
  try {
    const remoteLoc = store.db
      .prepare(
        `SELECT 1 FROM catalog_location
         WHERE space_id = ? AND deleted_at IS NULL AND (device_id != ? OR gateway_id != ?)
         LIMIT 1`,
      )
      .get(store.spaceId, selfInstance.deviceId, gatewayId);
    if (remoteLoc) return true;
  } catch {
    // ignore schema edge cases in custom mocks
  }
  const { coverage } = store.getPartitionCoverage();
  for (const vec of Object.values(coverage)) {
    const actors = Object.entries(vec)
      .filter(([, seq]) => typeof seq === 'number' && Number.isFinite(seq) && seq > 0)
      .map(([actor]) => actor);
    if (actors.length > 1) return true;
    if (selfActorId && actors.some((actor) => actor !== selfActorId)) return true;
  }
  return false;
}

function extractOfferCoverage(
  offer: Offer,
  catalogPrefix: string,
): Record<string, VectorClock> {
  const raw = offer.metadata.coverage;
  if (!isRecord(raw)) return {};
  const out: Record<string, VectorClock> = {};
  for (const [scope, vecRaw] of Object.entries(raw)) {
    if (!scope.startsWith(catalogPrefix) || scope === `${catalogPrefix}body` || !isRecord(vecRaw)) continue;
    const vec: Record<string, number> = {};
    for (const [actor, seq] of Object.entries(vecRaw)) {
      if (typeof seq === 'number' && Number.isFinite(seq) && seq > 0) {
        vec[actor] = seq;
      }
    }
    if (Object.keys(vec).length > 0) {
      out[scope] = vec;
    }
  }
  return out;
}

export function createMirrorJoinCoordinator(
  options: MirrorJoinCoordinatorOptions,
): MirrorJoinCoordinator {
  const {
    network,
    replica,
    selfIdentity,
    selfInstance,
    spaceId,
    gatewayId,
    deviceName,
    publishServices,
    hasLocalSources,
    autoSyncOnStart,
    now,
    catalogHandler,
    runLocalInitialScan,
  } = options;

  const catalogPrefix = `catalog:${spaceId}:`;
  const isDirectoryScope = (scope: string) => scope.startsWith(catalogPrefix) && scope !== `${catalogPrefix}body`;
  const retryBaseMs = Math.max(5, options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS);
  const retryMaxMs = Math.max(retryBaseMs, options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS);
  const replicaSync = resolveReplicaSync(replica, options.replicaSync);

  let store: CatalogStore | null = null;
  let replicaBridge: ReplicaBridge | null = null;
  let persistedState: PersistedMirrorJoinState | null = null;
  let mirrorReady = false;
  let localInitialScanComplete = !hasLocalSources;
  let currentPhase: MirrorJoinPhase = hasLocalSources ? 'preparing_local' : 'waiting_peers';
  let hasEmittedProgress = false;
  let phaseUpdatedAt = now();
  let lastError: string | undefined;
  let closed = false;
  let startedEventSub = false;
  const isPureControlClient = !publishServices && !hasLocalSources;

  let unpublishCatalog: Publication | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPublishedSignature: string | null = null;

  let scanInFlight: Promise<void> | null = null;
  let scanRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let scanRetryAttempt = 0;

  let mergeInFlight = false;
  let mergeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let mergeRetryAttempt = 0;

  const safeIsFirstDevice = (): boolean => {
    if (!options.isFirstDevice || isPureControlClient) return false;
    try {
      return options.isFirstDevice() === true;
    } catch {
      return false;
    }
  };

  const isInitialJoin = () => !closed && !isPureControlClient && persistedState?.status === 'pending' &&
    !persistedState.legacyPreExisting && !safeIsFirstDevice();

  const clearTimer = (timer: ReturnType<typeof setTimeout> | null): null => {
    if (timer !== null) clearTimeout(timer);
    return null;
  };

  const computeBackoffMs = (attempt: number): number => {
    const exp = Math.min(attempt, 10);
    return Math.min(retryMaxMs, retryBaseMs * 2 ** exp);
  };

  const saveState = (next: PersistedMirrorJoinState): void => {
    persistedState = next;
    store?.setMeta(MIRROR_JOIN_META_KEY, JSON.stringify(next));
  };

  const buildProgress = (): MirrorJoinProgress => {
    const cov = store?.getPartitionCoverage();
    const totalScopes = cov?.scopes.length ?? 0;
    const incompleteCount = cov?.incompleteScopes.length ?? 0;
    const syncedScopes = Math.max(0, totalScopes - incompleteCount);
    return {
      phase: currentPhase,
      mirrorReady,
      localScanComplete: localInitialScanComplete,
      partialDirectories: store ? store.listPartialDirectories() : [],
      syncedScopes,
      totalScopes,
      updatedAt: phaseUpdatedAt,
      ...(lastError ? { lastError } : {}),
    };
  };

  const setPhase = (nextPhase: MirrorJoinPhase, error?: string, persistPhase = false): void => {
    if (closed) return;
    const changed = !hasEmittedProgress || nextPhase !== currentPhase || error !== lastError;
    currentPhase = nextPhase;
    lastError = error;
    phaseUpdatedAt = now();
    if (persistPhase && persistedState && persistedState.status !== 'ready') {
      saveState({
        ...persistedState,
        lastPhase: nextPhase,
        updatedAt: phaseUpdatedAt,
      });
    }
    if (changed && options.onJoinProgress) {
      hasEmittedProgress = true;
      try {
        options.onJoinProgress(buildProgress());
      } catch {
        // isolate progress observer errors
      }
    }
  };

  const syncReplicaIntoStore = (hintScopes?: readonly string[]): void => {
    if (!store || !replicaBridge || closed) return;
    const scopeSet = new Set<string>();
    for (const sc of store.getPartitionCoverage().scopes) {
      if (isDirectoryScope(sc)) scopeSet.add(sc);
    }
    for (const sc of listReplicaScopes(replica, replicaSync)) {
      if (isDirectoryScope(sc)) scopeSet.add(sc);
    }
    if (hintScopes) {
      for (const sc of hintScopes) {
        if (isDirectoryScope(sc)) scopeSet.add(sc);
      }
    }

    const orderedScopes = [...scopeSet].sort(
      (a, b) => scopeHydrationPriority(a) - scopeHydrationPriority(b) || a.localeCompare(b),
    );
    const currentCov = store.getPartitionCoverage().coverage;
    for (const scope of orderedScopes) {
      const repVec = cloneVector(replica.vector(scope));
      if (!hasNonEmptyVector(repVec)) continue;
      const storeVec = currentCov[scope];
      if (!storeVec || compareVectors(storeVec, repVec) !== 'equal') {
        replicaBridge.hydrateScope(scope);
      }
    }
  };

  const readEffectiveLocalCoverage = (): {
    readonly coverage: Record<string, VectorClock>;
    readonly nonEmptyReplicaCatalogScopes: readonly string[];
  } => {
    if (!store) return { coverage: {}, nonEmptyReplicaCatalogScopes: [] };
    const { coverage: storeCov } = store.getPartitionCoverage();
    const merged: Record<string, VectorClock> = cloneCoverage(storeCov);
    const nonEmptyReplicaCatalogScopes: string[] = [];

    const allScopes = new Set<string>(Object.keys(merged));
    for (const sc of listReplicaScopes(replica, replicaSync)) {
      if (isDirectoryScope(sc)) allScopes.add(sc);
    }

    for (const scope of [...allScopes].sort()) {
      if (!isDirectoryScope(scope)) continue;
      const repVec = cloneVector(replica.vector(scope));
      if (hasNonEmptyVector(repVec)) {
        nonEmptyReplicaCatalogScopes.push(scope);
        const cur = merged[scope] ?? {};
        const next: Record<string, number> = { ...cur };
        for (const [actor, seq] of Object.entries(repVec)) {
          next[actor] = Math.max(next[actor] ?? 0, seq);
        }
        merged[scope] = next;
      }
    }

    return { coverage: merged, nonEmptyReplicaCatalogScopes };
  };

  const publishOrRefreshCatalog = (): void => {
    if (closed || !publishServices || !mirrorReady || !store) return;
    const cov = store.getPartitionCoverage();
    const snapshot: Record<string, unknown> = {
      spaceId,
      protocolVersion: SWARM_CATALOG_PROTOCOL_VERSION,
      gatewayId,
      deviceName,
      mirrorReady: true,
      scopes: [...cov.scopes],
      coverage: cloneCoverage(cov.coverage),
      revision: store.getCatalogRevision(),
    };
    const signature = canonicalJson(snapshot);
    if (signature === lastPublishedSignature && unpublishCatalog !== null) {
      return;
    }

    const lease = unpublishCatalog;
    if (lease?.update) {
      lastPublishedSignature = signature;
      void lease.update(snapshot).catch(() => {
        if (closed || unpublishCatalog !== lease) return;
        lease();
        unpublishCatalog = null;
        publishOrRefreshCatalog();
      });
      return;
    }
    const boundHandler: Handler = (req, caller) => catalogHandler(req, caller);
    const prevUnpublish = unpublishCatalog;
    unpublishCatalog = network.publish('catalog', snapshot, boundHandler);
    lastPublishedSignature = signature;
    if (prevUnpublish) {
      try {
        prevUnpublish();
      } catch {
        // ignore withdrawal errors on superseded publication
      }
    }
  };

  const markMirrorReady = (
    mode: NonNullable<PersistedMirrorJoinState['mode']>,
    peer?: { readonly peerDeviceId: string; readonly peerInstanceId: string },
  ): void => {
    if (closed || !store) return;
    const ts = now();
    const { coverage } = readEffectiveLocalCoverage();
    const prev = persistedState;
    saveState({
      version: 1,
      status: 'ready',
      legacyPreExisting: prev?.legacyPreExisting ?? false,
      mode,
      lastPhase: 'ready',
      completedAt: ts,
      ...(peer ? { peerDeviceId: peer.peerDeviceId, peerInstanceId: peer.peerInstanceId } : {}),
      coverage,
      createdAt: prev?.createdAt ?? ts,
      updatedAt: ts,
    });
    mirrorReady = true;
    scanRetryTimer = clearTimer(scanRetryTimer);
    mergeRetryTimer = clearTimer(mergeRetryTimer);
    publishOrRefreshCatalog();
    setPhase('ready', undefined, false);
  };

  const readyOffers = () => filterOffers({
    offers: network.list('catalog'), spaceId, now: now(), excludeDeviceIds: store?.getPolicyState().revokedDevices,
  }).filter(o => {
    const { scopes, coverage, mirrorReady: ready } = o.metadata;
    if (o.metadata.spaceId !== spaceId || ready !== true || !isRecord(coverage) || !Array.isArray(scopes)) return false;
    return scopes.every(scope => typeof scope === 'string' && scope.startsWith(catalogPrefix) && isRecord(coverage[scope])) &&
      Object.entries(coverage).every(([scope, vector]) => scope.startsWith(catalogPrefix) && isRecord(vector) &&
        Object.values(vector).every(seq => typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0));
  });

  const findReadyCatalogOfferForPeer = (device: string, instance: string) => readyOffers().find(o =>
    o.deviceId === device && (o.instanceId === instance || o.metadata.gatewayId === instance));

  // Retain all observed branches across retries, even if a source disconnects during the exchange.
  const captureJoinTarget = () => {
    if (!persistedState || persistedState.status === 'ready') return;
    const target = { ...persistedState.joinTarget };
    let advanced = false;
    for (const offer of readyOffers()) {
      for (const [scope, vector] of Object.entries(extractOfferCoverage(offer, catalogPrefix))) {
        const current = target[scope] ?? {};
        if (Object.entries(vector).some(([actor, seq]) => seq > (current[actor] ?? 0))) {
          target[scope] = mergeVectors(current, vector);
          advanced = true;
        }
      }
    }
    if (advanced) saveState({ ...persistedState, joinTarget: target, updatedAt: now() });
  };

  const isPeerResultQualifying = async (
    r: PeerSyncResult,
    refreshedCatalogOffers: { done: boolean },
  ): Promise<{ readonly ok: true; readonly mode: 'peer_merged' | 'legacy_upgraded' } | { readonly ok: false }> => {
    if (!store) return { ok: false };
    if (r.peerInstanceId === selfIdentity.instanceId || r.peerInstanceId === selfInstance.gatewayId) {
      return { ok: false };
    }
    if (!r.ok || r.skipped === true || r.aborted === true) {
      return { ok: false };
    }
    if (r.gaps.some(gap => isDirectoryScope(gap.scope))) {
      return { ok: false };
    }

    setPhase('merging_changes');
    syncReplicaIntoStore(r.scopesSynced);

    setPhase('verifying_integrity');
    // Local store must have zero partial directories or incomplete scopes before admission
    if (store.listPartialDirectories().length > 0 || store.getPartitionCoverage().incompleteScopes.length > 0) {
      return { ok: false };
    }

    const { nonEmptyReplicaCatalogScopes } = readEffectiveLocalCoverage();

    // Ensure every local non-empty catalog scope was actually part of this bidirectional sync (push verified).
    const syncedSet = new Set(r.scopesSynced);
    for (const localScope of nonEmptyReplicaCatalogScopes) {
      if (!syncedSet.has(localScope)) {
        return { ok: false };
      }
    }

    let peerOffer = findReadyCatalogOfferForPeer(r.peerDeviceId, r.peerInstanceId);
    if (!peerOffer && !refreshedCatalogOffers.done && typeof network.syncService === 'function') {
      refreshedCatalogOffers.done = true;
      await network.syncService('catalog');
      if (closed || replicaSync?.paused) return { ok: false };
      peerOffer = findReadyCatalogOfferForPeer(r.peerDeviceId, r.peerInstanceId);
    }

    if (peerOffer) {
      captureJoinTarget();
      const peerCoverage = extractOfferCoverage(peerOffer, catalogPrefix);
      const target = persistedState?.joinTarget;
      syncReplicaIntoStore(Object.keys(target ?? {}));
      // Verify directly against hydrated SQLite store coverage (not just replica vectors) so
      // every remote page, partition, and tombstone is proven applied to local query state.
      const hydrated = store.getPartitionCoverage();
      if (hydrated.incompleteScopes.length || !coverageSatisfies(hydrated.coverage, target).ok) return { ok: false };
      // A synced scope can be pull-only. Require the peer's durable vector for our own writes.
      const actor = resolveReplicaActorId(replica, replicaSync);
      for (const [scope, vector] of Object.entries(hydrated.coverage)) {
        if (actor ? (peerCoverage[scope]?.[actor] ?? 0) < (vector[actor] ?? 0)
          : !coverageSatisfies(peerCoverage, { [scope]: vector }).ok) return { ok: false };
      }
      return { ok: true, mode: 'peer_merged' };
    }

    // Legacy upgraded device tie-breaker: if this node already had pre-existing catalog data before
    // mirror_join_state_v1 existed, allow breaking symmetry with another upgraded peer once a real
    // catalog-scope bidirectional exchange brings remote catalog evidence (never from an empty new node).
    if (persistedState?.legacyPreExisting === true && !persistedState.joinTarget) {
      const syncedCatalogScope = r.scopesSynced.some(isDirectoryScope);
      if (!syncedCatalogScope) {
        return { ok: false };
      }
      const hasRemoteEvidence = hasRemoteCatalogEvidence(store, selfInstance, gatewayId, resolveReplicaActorId(replica, replicaSync));
      if (hasRemoteEvidence) {
        return { ok: true, mode: 'legacy_upgraded' };
      }
    }

    return { ok: false };
  };

  // Provisioning created no catalog. A designated successor still needs every other
  // member's bidirectional exchange, including scopes learned during this pass.
  const tryHandoff = async (summary: SyncSummary): Promise<boolean> => {
    if (!options.handoffPeers || !hasLocalSources || !publishServices || summary.peersSkippedUnauthorized) return false;
    const peers = await options.handoffPeers();
    if (!peers?.length || closed || mirrorReady || !store || replicaSync?.paused) return false;
    if (summary.peersAttempted !== peers.length || summary.peersSucceeded !== peers.length ||
        summary.results.length !== peers.length || summary.results.some(r => !r.ok || r.skipped || r.aborted ||
          r.gaps.some(gap => gap.scope !== `${catalogPrefix}body`))) return false;
    syncReplicaIntoStore(summary.results.flatMap(r => r.scopesSynced));
    const { coverage, nonEmptyReplicaCatalogScopes } = readEffectiveLocalCoverage();
    const local = store.getPartitionCoverage();
    if (store.listPartialDirectories().length || local.incompleteScopes.length || !coverageSatisfies(local.coverage, coverage).ok) return false;
    for (const id of peers) {
      const result = summary.results.find(r => r.peerDeviceId === id && r.peerInstanceId !== selfIdentity.instanceId);
      if (!result || !result.scopesSynced.some(isDirectoryScope) ||
          !nonEmptyReplicaCatalogScopes.every(sc => result.scopesSynced.includes(sc))) return false;
    }
    markMirrorReady('provisioned');
    return true;
  };

  const evaluateSyncSummary = async (summary: SyncSummary): Promise<boolean> => {
    if (closed || mirrorReady || !localInitialScanComplete || !store) return mirrorReady;

    if (summary.peersAttempted === 0) return tryHandoff(summary);
    if (summary.peersSucceeded <= 0 || summary.results.length === 0) return false;

    const refreshedCatalogOffers = { done: false };
    for (const r of summary.results) {
      if (closed || mirrorReady) return mirrorReady;
      const decision = await isPeerResultQualifying(r, refreshedCatalogOffers);
      if (decision.ok && !closed && !replicaSync?.paused) {
        markMirrorReady(decision.mode, {
          peerDeviceId: r.peerDeviceId,
          peerInstanceId: r.peerInstanceId,
        });
        return true;
      }
    }
    return tryHandoff(summary);
  };

  const scheduleMergeRetry = (): void => {
    if (closed || mirrorReady || !localInitialScanComplete || !replicaSync) return;
    if (mergeRetryTimer !== null) return;
    const waitMs = computeBackoffMs(mergeRetryAttempt);
    mergeRetryAttempt += 1;
    mergeRetryTimer = setTimeout(() => {
      mergeRetryTimer = null;
      void runMergeAttempt();
    }, waitMs);
    mergeRetryTimer.unref?.();
  };

  const runMergeAttempt = async (): Promise<void> => {
    if (closed || mirrorReady || !localInitialScanComplete || !store) return;

    if (safeIsFirstDevice()) {
      setPhase('verifying_integrity');
      if (store.listPartialDirectories().length > 0 || store.getPartitionCoverage().incompleteScopes.length > 0) {
        scheduleInitialScanRetry();
        return;
      }
      markMirrorReady('first_device');
      return;
    }

    // Mobile and pure control clients wait for ready remote mirrors and never undertake uplink merge.
    if (isPureControlClient) {
      setPhase('waiting_peers', undefined, true);
      return;
    }

    // Flush any locally created/edited entities that have not yet been written to Folio
    if (options.flushLocalUnpublished) {
      try {
        setPhase('uploading_local');
        await options.flushLocalUnpublished();
      } catch {
        if (!closed && !mirrorReady) {
          setPhase('uploading_local', 'flush_failed', true);
          scheduleMergeRetry();
        }
        return;
      }
      if (closed || mirrorReady) return;
    }

    if (!replicaSync) {
      // Cannot perform remote bidirectional merge without replica sync capability -> stay unready
      setPhase('waiting_peers', undefined, true);
      return;
    }
    if (mergeInFlight) return;
    mergeInFlight = true;
    mergeRetryTimer = clearTimer(mergeRetryTimer);

    try {
      if (replicaSync.paused === true) {
        setPhase('waiting_peers', 'sync_paused', true);
        scheduleMergeRetry();
        return;
      }
      setPhase('receiving_remote', undefined, true);
      if (typeof network.syncService === 'function') {
        const discovered = await Promise.allSettled([network.syncService('folio'), network.syncService('catalog')]);
        if (discovered.some(result => result.status === 'rejected')) {
          setPhase('waiting_peers', 'discovery_failed', true);
          scheduleMergeRetry();
          return;
        }
      }
      if (closed || mirrorReady) return;
      captureJoinTarget();
      const summary = await replicaSync.sync();
      if (closed || mirrorReady) return;
      if (replicaSync.paused) {
        setPhase('waiting_peers', 'sync_paused', true);
        scheduleMergeRetry();
        return;
      }
      // Only our full post-scan exchange can admit a new mirror. Background
      // notifications may describe a single scope or a pre-scan sync.
      const admitted = await evaluateSyncSummary(summary);

      if (!admitted && !closed && !mirrorReady) {
        const reason = summary.peersSkippedUnauthorized ? 'peer_denied'
          : !summary.peersAttempted ? 'no_peers'
          : !summary.peersSucceeded ? 'sync_failed'
          : summary.results.some(r => findReadyCatalogOfferForPeer(r.peerDeviceId, r.peerInstanceId))
            ? 'coverage_pending' : 'no_ready_mirror';
        setPhase(reason === 'coverage_pending' ? 'verifying_integrity' : 'waiting_peers', reason, true);
        scheduleMergeRetry();
      }
    } catch (error) {
      if (!closed && !mirrorReady) {
        setPhase('waiting_peers', error instanceof Error ? error.message : 'sync_error', true);
        scheduleMergeRetry();
      }
    } finally {
      mergeInFlight = false;
    }
  };

  const scheduleInitialScanRetry = (): void => {
    if (closed || localInitialScanComplete || !hasLocalSources || !autoSyncOnStart) return;
    if (scanRetryTimer !== null) return;
    const waitMs = computeBackoffMs(scanRetryAttempt);
    scanRetryAttempt += 1;
    scanRetryTimer = setTimeout(() => {
      scanRetryTimer = null;
      void runInitialScanAttempt();
    }, waitMs);
    scanRetryTimer.unref?.();
  };

  const runInitialScanAttempt = async (): Promise<void> => {
    if (closed || localInitialScanComplete || !hasLocalSources) return;
    if (scanInFlight) return;
    scanRetryTimer = clearTimer(scanRetryTimer);

    scanInFlight = (async () => {
      try {
        setPhase('preparing_local', undefined, true);
        const res = await runLocalInitialScan();
        if (closed) return;
        if (res.complete) {
          localInitialScanComplete = true;
          scanRetryAttempt = 0;
          void runMergeAttempt();
          return;
        }
        setPhase('preparing_local', 'local_scan_partial', true);
        scheduleInitialScanRetry();
      } catch (error) {
        if (!closed) {
          setPhase('preparing_local', error instanceof Error ? error.message : 'local_scan_failed', true);
          scheduleInitialScanRetry();
        }
      } finally {
        scanInFlight = null;
      }
    })();

    await scanInFlight;
  };

  return {
    initialize(nextStore: CatalogStore, nextReplicaBridge: ReplicaBridge): void {
      if (closed) return;
      store = nextStore;
      replicaBridge = nextReplicaBridge;

      // Classify legacy vs brand-new node BEFORE hydrating replica or running any local scan!
      const existing = parsePersistedState(nextStore.getMeta(MIRROR_JOIN_META_KEY));
      if (existing) {
        persistedState = existing;
      } else {
        const legacyPreExisting = nextStore.getCatalogRevision() > 0;
        const ts = now();
        saveState({
          version: 1,
          status: 'pending',
          legacyPreExisting,
          createdAt: ts,
          updatedAt: ts,
        });
      }

      // Align any pre-existing replica catalog scopes into store (e.g. if replica synced before catalog attached)
      nextReplicaBridge.reconcile();

      if (
        !isPureControlClient && persistedState?.status === 'ready' &&
        nextStore.listPartialDirectories().length === 0 &&
        nextStore.getPartitionCoverage().incompleteScopes.length === 0 &&
        coverageSatisfies(nextStore.getPartitionCoverage().coverage, persistedState.coverage).ok
      ) {
        mirrorReady = true;
        localInitialScanComplete = true;
        currentPhase = 'ready';
        phaseUpdatedAt = now();
        publishOrRefreshCatalog();
        return;
      }

      if (persistedState?.lastPhase && persistedState.lastPhase !== 'ready') {
        currentPhase = persistedState.lastPhase;
      }

      if (!hasLocalSources && safeIsFirstDevice()) markMirrorReady('first_device');
    },

    onEventSubscriptionReady(): void {
      if (closed || startedEventSub) return;
      startedEventSub = true;
      if (hasLocalSources && autoSyncOnStart) {
        if (mirrorReady) {
          // Persisted ready node: still run non-blocking startup refresh scan without blocking service
          void runLocalInitialScan().catch(() => {});
        } else {
          void runInitialScanAttempt();
        }
        return;
      }
      if (!mirrorReady && localInitialScanComplete) {
        void runMergeAttempt();
      }
    },

    notifyLocalScanStage(stage: 'preparing_local' | 'uploading_local'): void {
      if (closed || mirrorReady) return;
      setPhase(stage);
    },

    notifyLocalInitialScanComplete(): void {
      if (closed) return;
      if (!localInitialScanComplete) {
        localInitialScanComplete = true;
        scanRetryAttempt = 0;
        scanRetryTimer = clearTimer(scanRetryTimer);
        void runMergeAttempt();
      } else if (mirrorReady) {
        publishOrRefreshCatalog();
      }
    },

    refreshPublishedMetadata(): void {
      if (closed || !mirrorReady || !publishServices || refreshTimer) return;
      if (!unpublishCatalog?.update) return publishOrRefreshCatalog();
      // Folio and the local watch already carry individual mutations. Advertise
      // the latest coverage once per burst without withdrawing the live service.
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        publishOrRefreshCatalog();
      }, 250);
      refreshTimer.unref?.();
    },

    isMirrorReady(): boolean {
      return !closed && mirrorReady;
    },

    getProgress(): MirrorJoinProgress {
      return buildProgress();
    },

    getInitialJoinProgress() {
      return isInitialJoin() ? buildProgress() : null;
    },

    retryInitialJoin() {
      if (!isInitialJoin() || replicaSync?.paused || !lastError) return false;
      if (scanRetryTimer !== null) void runInitialScanAttempt();
      else if (mergeRetryTimer !== null && !mergeInFlight) {
        mergeRetryTimer = clearTimer(mergeRetryTimer);
        void runMergeAttempt();
      } else return false;
      return true;
    },

    close(): void {
      if (closed) return;
      closed = true;
      mirrorReady = false;
      refreshTimer = clearTimer(refreshTimer);
      scanRetryTimer = clearTimer(scanRetryTimer);
      mergeRetryTimer = clearTimer(mergeRetryTimer);
      if (unpublishCatalog) {
        try {
          unpublishCatalog();
        } catch {
          // ignore
        }
        unpublishCatalog = null;
      }
      lastPublishedSignature = null;
    },
  };
}
