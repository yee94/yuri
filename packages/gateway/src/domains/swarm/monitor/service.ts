import { Context as EffectContext, Effect, Layer, type Scope } from 'effect';
import type { Identity, Offer } from '../contracts.ts';
import type { IdentityChangeEvent, NetworkStatus, SwarmDeviceSummary } from '../network/index.ts';
import {
  FOLIO_STATUS,
  FolioError,
  coversVector,
  vectorsEqual,
  type FolioRange,
  type FolioVector,
  type SyncSummary,
} from '../replica/index.ts';
import { isSmallDataHostableScope } from './crypto.ts';
import {
  HostedFolioError,
  createFolioHostedClient,
  resolveHostedAdapterFromEnv,
} from './hosted.ts';
import {
  diagnosticExport,
  normalizeServiceHealth,
  sanitizeDeviceLabel,
  sanitizeReason,
} from './sanitize.ts';
import {
  MonitorStore,
  type PersistedHostedSyncState,
  type PersistedScopeSyncRecord,
} from './store.ts';
import { TrafficTracker } from './traffic.ts';
import type {
  CreateMonitorContext,
  HostedCheckpointListItem,
  HostedFolioConfig,
  HostedPushScopeResult,
  HostedPushSummary,
  HostedRestoreScopeResult,
  HostedRestoreSummary,
  HostedSpaceStatus,
  HostedSyncAdapter,
  HostedSyncScopeResult,
  HostedSyncSummary,
  MonitorOptions,
  SwarmMonitorFeature,
  SwarmServiceHealth,
  SwarmServiceOfferView,
  SwarmServiceTransport,
  SwarmServicesResponse,
  SwarmSyncOverallState,
  SwarmSyncPolicyPatch,
  SwarmSyncPolicySnapshot,
  SwarmSyncScopeState,
  SwarmSyncScopeView,
  SwarmSyncStatusResponse,
  SyncResultMeta,
} from './types.ts';

const DEFAULT_KNOWN_SERVICES: readonly string[] = [
  'catalog',
  'session',
  'workspace',
  'fleet',
  'config',
  'plugin',
  'provider',
  'usage',
  'worker',
  'swarm.automation.source',
  'swarm.automation.worker',
  'folio',
  'desktop',
];

const DEFAULT_HOSTED_SYNC_DEBOUNCE_MS = 150;

// The bus outlives a workspace. Its unscoped startup buffer can only be adopted once.
const adoptedObservationBuffers = new WeakSet<CreateMonitorContext['accounts']>();

interface OptionalReplicaControls {
  setPaused?: (paused: boolean) => void | Promise<void>;
  pause?: () => void | Promise<void>;
  resume?: () => void | Promise<void>;
}

interface OptionalAccountsControls {
  setRelayTransit?: (allowed: boolean) => void | Promise<void>;
  setAllowRelayTransit?: (allowed: boolean) => void | Promise<void>;
  updateTransportPolicy?: (patch: { allowRelay?: boolean }) => void | Promise<void>;
}

function noStoreJson(payload: unknown, status = 200): Response {
  return Response.json(payload, {
    status,
    headers: { 'cache-control': 'private, no-store' },
  });
}

function normalizePathname(urlStr: string): string {
  const pathname = new URL(urlStr, 'http://127.0.0.1').pathname;
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

function isHostedAdapter(value: HostedFolioConfig | HostedSyncAdapter): value is HostedSyncAdapter {
  return typeof (value as HostedSyncAdapter).getStatus === 'function';
}

function sameIdentityBinding(a: Identity, b: Identity): boolean {
  return (
    a.issuerId === b.issuerId &&
    a.accountId === b.accountId &&
    a.networkId === b.networkId &&
    a.appId === b.appId &&
    a.deviceId === b.deviceId &&
    a.instanceId === b.instanceId
  );
}

function sumVector(vector: Record<string, number>): number {
  let total = 0;
  for (const v of Object.values(vector)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      total += v;
    }
  }
  return total;
}

function countGapEntries(gaps: readonly FolioRange[]): number {
  let total = 0;
  for (const g of gaps) {
    if (g.throughInclusive >= g.fromInclusive) {
      total += g.throughInclusive - g.fromInclusive + 1;
    }
  }
  return total;
}

function mapFolioInstallErrorCode(err: unknown): string {
  if (err instanceof FolioError) {
    switch (err.code) {
      case FOLIO_STATUS.ERR_INCOMPARABLE:
        return 'incomparable_checkpoint';
      case FOLIO_STATUS.ERR_CORRUPT_CHECKPOINT:
        return 'corrupt_checkpoint';
      case FOLIO_STATUS.ERR_STALE_BASE:
        return 'stale_base';
      case FOLIO_STATUS.ERR_UNAUTHORIZED:
        return 'unauthorized';
      case FOLIO_STATUS.ERR_SCOPE_MISMATCH:
        return 'scope_mismatch';
      case FOLIO_STATUS.ERR_UNSUPPORTED:
        return 'unsupported';
      default:
        return 'checkpoint_install_failed';
    }
  }
  return 'checkpoint_install_failed';
}

function mapHostedFailureHttpStatus(code: string | undefined): number {
  switch (code) {
    case 'scope_not_hostable':
    case 'hosted_key_required':
    case 'hosted_key_invalid':
    case 'invalid_scope':
      return 400;
    case 'grant_revoked':
    case 'grant_expired':
    case 'unauthorized':
      return 401;
    case 'grant_scope_denied':
    case 'grant_operation_denied':
    case 'hosted_credentials_cleared':
    case 'binding_mismatch':
    case 'signed_out':
    case 'revoked':
    case 'expired':
    case 'identity_changed':
      return 403;
    case 'checkpoint_not_found':
      return 404;
    case 'missing_blocks':
    case 'incomparable_checkpoint':
    case 'stale_base':
    case 'hosted_not_enabled':
    case 'paused':
    case 'revision_conflict':
    case 'stale_policy_epoch':
      return 409;
    case 'corrupt_checkpoint':
    case 'corrupt_block':
      return 422;
    case 'hosted_unavailable':
    case 'hosted_unreachable':
    case 'monitor_closed':
      return 503;
    default:
      return 502;
  }
}

async function parseOptionalJsonObject(
  request: Request,
): Promise<{ readonly ok: true; readonly body: Record<string, unknown> } | { readonly ok: false; readonly response: Response }> {
  const contentType = (request.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
  if (contentType && contentType !== 'application/json') {
    return {
      ok: false,
      response: noStoreJson({ code: 'json_required', error: 'Content-Type must be application/json' }, 415),
    };
  }
  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return { ok: false, response: noStoreJson({ code: 'invalid_body', error: 'Unable to read request body' }, 400) };
  }
  if (!rawText.trim()) return { ok: true, body: {} };
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, response: noStoreJson({ code: 'invalid_body', error: 'Request body must be a JSON object' }, 400) };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, response: noStoreJson({ code: 'invalid_body', error: 'Invalid JSON request body' }, 400) };
  }
}

function parsePolicyPatch(raw: unknown): { ok: true; patch: SwarmSyncPolicyPatch } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Request body must be a JSON object' };
  }
  const obj = raw as Record<string, unknown>;
  const allowedKeys = new Set(['hostedEnabled', 'hostedConfirmed', 'allowRelayTransit', 'paused']);
  for (const [key, value] of Object.entries(obj)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, error: `Unknown policy field: ${key}` };
    }
    if (value !== undefined && typeof value !== 'boolean') {
      return { ok: false, error: `Policy field '${key}' must be a boolean` };
    }
  }
  return {
    ok: true,
    patch: {
      ...(obj.hostedEnabled !== undefined ? { hostedEnabled: obj.hostedEnabled as boolean } : {}),
      ...(obj.hostedConfirmed !== undefined ? { hostedConfirmed: obj.hostedConfirmed as boolean } : {}),
      ...(obj.allowRelayTransit !== undefined ? { allowRelayTransit: obj.allowRelayTransit as boolean } : {}),
      ...(obj.paused !== undefined ? { paused: obj.paused as boolean } : {}),
    },
  };
}

export async function createMonitor(
  context: CreateMonitorContext,
  options: MonitorOptions = {},
): Promise<SwarmMonitorFeature> {
  const { network, replica, dataDir, accounts } = context;
  if (!dataDir || !dataDir.trim()) {
    throw new Error('createMonitor requires a non-empty dataDir');
  }

  const now = options.now ?? Date.now;
  const hostedSyncDebounceMs = Math.max(0, options.hostedSyncDebounceMs ?? DEFAULT_HOSTED_SYNC_DEBOUNCE_MS);
  const store = options.store ?? await MonitorStore.open(dataDir);
  let policy: SwarmSyncPolicySnapshot = store.loadPolicy(now());
  let lastSyncedAt: number | undefined = store.loadLastSyncedAt();
  const scopeRecords = store.loadScopeRecords();
  const hostedSyncStates = store.loadHostedSyncStates();

  const hostedAdapter: HostedSyncAdapter | null =
    options.hosted === null
      ? null
      : options.hosted === undefined
        ? resolveHostedAdapterFromEnv()
        : isHostedAdapter(options.hosted)
          ? options.hosted
          : createFolioHostedClient(options.hosted);

  const tracker = new TrafficTracker({
    selfDeviceId: network.self.deviceId,
    maxEntries: options.maxTrafficEntries,
    now,
  });

  const policyListeners = new Set<(next: SwarmSyncPolicySnapshot) => void>();
  const activeSyncTokens = new Map<number, string | null>(); // token -> scope | null (all scopes)
  let nextSyncToken = 1;
  let syncCallCounter = 0;

  // Track local writes per scope since last successful sync so remainingBytes is derived from real values
  const dirtyKeysByScope = new Map<string, Set<string>>();
  // Track last sync peer failures (deviceId -> reason)
  const failedSyncPeers = new Map<string, string>();
  let policyMutationQueue: Promise<void> = Promise.resolve();
  let hostedOpQueue: Promise<void> = Promise.resolve();
  let closed = false;
  let fencedReason: string | null = null;
  const fenceAbort = new AbortController();
  let backgroundAbort = new AbortController();

  // Coalesced background hosted-sync scheduling state (strictly idle/zero timers when hosted disabled or paused)
  const suppressHostedScheduleScopes = new Set<string>();
  const pendingHostedScopes = new Set<string>();
  const pausedDirtyHostedScopes = new Set<string>();
  let pendingHostedAll = false;
  let hostedDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  function canRunAutoHostedSync(): boolean {
    return Boolean(
      !closed &&
        !fencedReason &&
        !policy.paused &&
        policy.hostedEnabled &&
        policy.hostedConfirmed &&
        hostedAdapter &&
        hostedAdapter.hasEncryptionKey !== false &&
        typeof hostedAdapter.listCheckpoints === 'function' &&
        typeof hostedAdapter.uploadCheckpoint === 'function' &&
        typeof hostedAdapter.downloadCheckpoint === 'function',
    );
  }

  function clearHostedDebounceTimer(clearPending = true): void {
    if (hostedDebounceTimer !== null) {
      clearTimeout(hostedDebounceTimer);
      hostedDebounceTimer = null;
    }
    if (clearPending) {
      pendingHostedScopes.clear();
      pendingHostedAll = false;
    }
  }

  function abortBackgroundHostedSync(reason: string): void {
    clearHostedDebounceTimer(true);
    backgroundAbort.abort(reason);
    backgroundAbort = new AbortController();
  }

  function fenceMonitor(reason: string): void {
    if (fencedReason) return;
    fencedReason = reason;
    tracker.clear();
    clearHostedDebounceTimer(true);
    pausedDirtyHostedScopes.clear();
    fenceAbort.abort(reason);
    backgroundAbort.abort(reason);
    hostedAdapter?.zeroize?.();
  }

  function handleIdentityChange(ev: IdentityChangeEvent): void {
    if (closed || fencedReason) return;
    const terminalReason =
      ev.reason === 'signed_out' ||
      ev.reason === 'revoked' ||
      ev.reason === 'expired' ||
      ev.reason === 'closed';
    if (terminalReason || !ev.identity || !sameIdentityBinding(ev.identity, network.self)) {
      fenceMonitor(terminalReason ? ev.reason : 'identity_changed');
    }
  }

  function recordHostedSyncProgress(scope: string, checkpointId: string, revision: number, vector: FolioVector): void {
    if (closed) return;
    const state: PersistedHostedSyncState = {
      scope,
      checkpointId,
      revision,
      vector: { ...vector },
      updatedAt: now(),
    };
    hostedSyncStates.set(scope, state);
    store.saveHostedSyncState(state);
  }

  function enqueueHostedOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = hostedOpQueue.then(fn, fn);
    hostedOpQueue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  function scheduleHostedSync(scope?: string, immediate = false): void {
    if (!canRunAutoHostedSync()) return;
    if (scope !== undefined && !isSmallDataHostableScope(scope)) return;

    if (scope === undefined) {
      pendingHostedAll = true;
    } else {
      pendingHostedScopes.add(scope);
    }

    if (hostedDebounceTimer !== null) {
      clearTimeout(hostedDebounceTimer);
      hostedDebounceTimer = null;
    }

    const delay = immediate ? 0 : hostedSyncDebounceMs;
    const runAbortSignal = backgroundAbort.signal;

    hostedDebounceTimer = setTimeout(() => {
      hostedDebounceTimer = null;
      if (!canRunAutoHostedSync() || runAbortSignal.aborted) {
        pendingHostedScopes.clear();
        pendingHostedAll = false;
        return;
      }
      const runAll = pendingHostedAll;
      const scopesBatch = [...pendingHostedScopes];
      pendingHostedScopes.clear();
      pendingHostedAll = false;

      if (runAll) {
        void syncHostedInternal(undefined, runAbortSignal).catch(() => {});
      } else if (scopesBatch.length > 0) {
        void syncHostedInternal(scopesBatch, runAbortSignal).catch(() => {});
      }
    }, delay);
    hostedDebounceTimer.unref?.();
  }

  const unsubIdentity = accounts.onIdentityChange(handleIdentityChange);

  if (!adoptedObservationBuffers.has(accounts)) {
    adoptedObservationBuffers.add(accounts);
    for (const ev of accounts.getObservations()) tracker.ingestObservation(ev);
  }
  const unsubObserve = accounts.observe((ev) => {
    if (closed || fencedReason) return;
    tracker.ingestObservation(ev);
  });

  const unsubReplica = replica.subscribe((scope, keys) => {
    if (closed || fencedReason) return;
    // Suppress self-echo when installCheckpoint updates local replica from cloud (prevents recursive re-upload)
    if (suppressHostedScheduleScopes.has(scope)) return;

    let dirty = dirtyKeysByScope.get(scope);
    if (!dirty) {
      dirty = new Set<string>();
      dirtyKeysByScope.set(scope, dirty);
    }
    for (const key of keys) {
      dirty.add(key);
    }

    if (
      policy.hostedEnabled &&
      policy.hostedConfirmed &&
      hostedAdapter &&
      isSmallDataHostableScope(scope)
    ) {
      if (policy.paused) {
        pausedDirtyHostedScopes.add(scope);
      } else {
        scheduleHostedSync(scope, false);
      }
    }
  });

  function assertNotFencedOrClosed(): void {
    if (closed) {
      throw new HostedFolioError(503, 'monitor_closed', 'Swarm monitor is closed');
    }
    if (fencedReason) {
      throw new HostedFolioError(
        403,
        fencedReason,
        `Swarm monitor fenced after account ${fencedReason}; old account calls are blocked`,
      );
    }
  }

  function combineSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([fenceAbort.signal, signal]) : fenceAbort.signal;
  }

  async function safeAccountStatus(): Promise<NetworkStatus | null> {
    try {
      return await accounts.status();
    } catch {
      return null;
    }
  }

  function buildDeviceMaps(status: NetworkStatus | null): {
    names: Map<string, string>;
    online: Map<string, boolean>;
    pending: Set<string>;
    services: Set<string>;
  } {
    const names = new Map<string, string>();
    const online = new Map<string, boolean>();
    const pending = new Set<string>();
    const services = new Set<string>();
    if (!status) return { names, online, pending, services };

    for (const dev of status.devices as readonly SwarmDeviceSummary[]) {
      if (!dev.deviceId) continue;
      if (dev.pending) pending.add(dev.deviceId);
      const cleanName = sanitizeDeviceLabel(dev.name);
      if (cleanName) names.set(dev.deviceId, cleanName);
      online.set(dev.deviceId, dev.online);
      for (const svc of dev.services) {
        if (svc) services.add(svc);
      }
    }
    return { names, online, pending, services };
  }

  function computeHostableScopesAndBytes(): { hostedScopes: string[]; estimatedBytes: number } {
    const actualScopes = [...replica.scopes()];
    const explicit = options.hostedScopes ?? hostedAdapter?.scopes;
    const candidateScopes = explicit
      ? [...new Set(explicit)].filter((s) => Boolean(s) && isSmallDataHostableScope(s)).sort()
      : actualScopes.filter(isSmallDataHostableScope).sort();

    let estimatedBytes = 0;
    for (const scope of candidateScopes) {
      try {
        for (const [key, values] of replica.scan(scope, '')) {
          estimatedBytes += Buffer.byteLength(key, 'utf8');
          for (const val of values) {
            if (val !== null) {
              estimatedBytes += Buffer.byteLength(val, 'utf8');
            }
          }
        }
      } catch {
        // Ignore unavailable/closed scope during estimation
      }
    }
    return { hostedScopes: candidateScopes, estimatedBytes };
  }

  function computeDirtyBytes(scope: string): number | undefined {
    const dirty = dirtyKeysByScope.get(scope);
    if (!dirty || dirty.size === 0) return undefined;
    let bytes = 0;
    for (const key of dirty) {
      bytes += Buffer.byteLength(key, 'utf8');
      try {
        const values = replica.get(scope, key);
        for (const val of values) {
          if (val !== null) bytes += Buffer.byteLength(val, 'utf8');
        }
      } catch {
        // Skip unreadable key
      }
    }
    return bytes;
  }

  function isScopeCurrentlySyncing(scope: string): boolean {
    for (const target of activeSyncTokens.values()) {
      if (target === null || target === scope) return true;
    }
    return false;
  }

  function emitPolicyChange(next: SwarmSyncPolicySnapshot): void {
    const snapshot = { ...next };
    for (const listener of [...policyListeners]) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  async function applyRelayHook(allowed: boolean): Promise<void> {
    const ext = accounts as unknown as OptionalAccountsControls;
    if (typeof ext.setRelayTransit === 'function') {
      await ext.setRelayTransit(allowed);
    } else if (typeof ext.setAllowRelayTransit === 'function') {
      await ext.setAllowRelayTransit(allowed);
    } else if (typeof ext.updateTransportPolicy === 'function') {
      await ext.updateTransportPolicy({ allowRelay: allowed });
    }
    if (options.onRelayTransitChange) {
      await options.onRelayTransitChange(allowed);
    }
  }

  async function applyPauseHook(paused: boolean): Promise<void> {
    const ext = replica as unknown as OptionalReplicaControls;
    if (typeof ext.setPaused === 'function') {
      await ext.setPaused(paused);
    } else if (paused && typeof ext.pause === 'function') {
      await ext.pause();
    } else if (!paused && typeof ext.resume === 'function') {
      await ext.resume();
    }
    if (options.onPauseChange) {
      await options.onPauseChange(paused);
    }
  }

  async function handleServices(): Promise<Response> {
    const currentNow = now();
    const status = await safeAccountStatus();
    const { names: deviceNames, online: deviceOnline, services: deviceServices } = buildDeviceMaps(status);

    const serviceNames = new Set<string>(DEFAULT_KNOWN_SERVICES);
    for (const svc of options.services ?? []) serviceNames.add(svc);
    for (const svc of deviceServices) serviceNames.add(svc);
    for (const svc of tracker.getObservedServices()) serviceNames.add(svc);

    const dedup = new Map<string, Offer>();
    for (const serviceName of serviceNames) {
      let offers: readonly Offer[];
      try {
        offers = network.list(serviceName);
      } catch {
        continue;
      }
      for (const offer of offers) {
        const key = `${offer.service}|${offer.instanceId}|${offer.deviceId}`;
        const prev = dedup.get(key);
        if (!prev || offer.expiresAt >= prev.expiresAt) {
          dedup.set(key, offer);
        }
      }
    }

    const services: SwarmServiceOfferView[] = [];
    for (const offer of dedup.values()) {
      const isLocal = offer.instanceId === network.self.instanceId && offer.deviceId === network.self.deviceId;
      const expired = offer.expiresAt > 0 && offer.expiresAt <= currentNow;
      const hint = tracker.getServiceHint(offer.service, offer.deviceId);
      const devOnline = deviceOnline.get(offer.deviceId);
      const metaHealth = normalizeServiceHealth(offer.metadata?.health);
      const metaLatency =
        typeof offer.metadata?.latencyMs === 'number' &&
        Number.isFinite(offer.metadata.latencyMs) &&
        offer.metadata.latencyMs >= 0
          ? offer.metadata.latencyMs
          : undefined;

      const transport: SwarmServiceTransport = isLocal
        ? 'local'
        : (hint?.transport ?? 'unknown');

      let health: SwarmServiceHealth;
      if (expired) {
        health = 'unavailable';
      } else if (!isLocal && devOnline === false) {
        health = 'unavailable';
      } else if (hint && (hint.health === 'unavailable' || hint.health === 'degraded')) {
        health = hint.health;
      } else if (metaHealth) {
        health = metaHealth;
      } else if (hint) {
        health = hint.health;
      } else if (isLocal) {
        health = 'healthy';
      } else {
        health = 'unknown';
      }

      const latencyMs = hint?.latencyMs ?? metaLatency;
      const deviceName = deviceNames.get(offer.deviceId);

      services.push({
        service: offer.service,
        instanceId: offer.instanceId,
        deviceId: offer.deviceId,
        ...(deviceName ? { deviceName } : {}),
        revision: offer.revision,
        health,
        transport,
        ...(latencyMs !== undefined ? { latencyMs } : {}),
        ...(offer.expiresAt > 0 ? { expiresAt: offer.expiresAt } : {}),
      });
    }

    services.sort((a, b) => {
      const svcCmp = a.service.localeCompare(b.service);
      if (svcCmp !== 0) return svcCmp;
      const aLocal = a.instanceId === network.self.instanceId ? 0 : 1;
      const bLocal = b.instanceId === network.self.instanceId ? 0 : 1;
      if (aLocal !== bLocal) return aLocal - bLocal;
      const devCmp = a.deviceId.localeCompare(b.deviceId);
      if (devCmp !== 0) return devCmp;
      return a.instanceId.localeCompare(b.instanceId);
    });

    const response: SwarmServicesResponse = { services };
    return noStoreJson(response);
  }

  async function handleTraffic(request: Request): Promise<Response> {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.searchParams.get('sample') === '1') {
      return network.trafficSample ? noStoreJson(network.trafficSample()) : noStoreJson({ code: 'unavailable' }, 501);
    }
    const rawLimit = url.searchParams.get('limit');
    let limit = 100;
    if (rawLimit !== null) {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 500) {
        return noStoreJson({ code: 'invalid_limit', error: 'limit must be an integer between 1 and 500' }, 400);
      }
      limit = parsed;
    }
    const exporting = url.searchParams.get('export') === '1';
    const local = exporting || url.searchParams.get('local') === '1';
    const status = local ? null : await safeAccountStatus();
    if (fencedReason || closed) return noStoreJson({ code: fencedReason ?? 'monitor_closed' }, 403);
    const { names: deviceNames } = buildDeviceMaps(status);
    const access = accounts.getAccessPolicy();
    const snapshot = tracker.snapshot(deviceNames, exporting ? 500 : limit, (device, service) =>
      !access.blockedDevices?.includes(device) && (!access.allowedServices || access.allowedServices.includes(service)), local);
    return noStoreJson(exporting ? diagnosticExport(snapshot) : snapshot);
  }

  async function handleSyncStatus(signal?: AbortSignal): Promise<Response> {
    const currentNow = now();
    const effSignal = combineSignal(signal);
    const accountStatus = await safeAccountStatus();
    const { names: deviceNames, online: deviceOnline, pending: pendingDevices } = buildDeviceMaps(accountStatus);

    const { hostedScopes, estimatedBytes: localEstimatedBytes } = computeHostableScopesAndBytes();

    let hostedStatus: HostedSpaceStatus | null = null;
    if (hostedAdapter && policy.hostedEnabled) {
      try {
        hostedStatus = await hostedAdapter.getStatus(effSignal);
      } catch (err) {
        hostedStatus = {
          reachable: false,
          reason: sanitizeReason(err instanceof Error ? err.message : 'hosted_unreachable') ?? 'hosted_unreachable',
        };
      }
    }

    const remoteFolioOffers = (() => {
      try {
        return network
          .list('folio')
          .filter(
            (o) =>
              o.instanceId !== network.self.instanceId &&
              (o.expiresAt <= 0 || o.expiresAt > currentNow),
          );
      } catch {
        return [];
      }
    })();

    const missingSourceSet = new Set<string>();
    const peerIds = new Set(remoteFolioOffers.map(offer => offer.deviceId));
    let hasOtherJoinedDevices = false;
    if (accountStatus) {
      for (const dev of accountStatus.devices) {
        if (!dev.deviceId || dev.deviceId === network.self.deviceId || dev.pending || pendingDevices.has(dev.deviceId)) {
          continue;
        }
        hasOtherJoinedDevices = true;
        peerIds.add(dev.deviceId);
        if (!dev.online) {
          missingSourceSet.add(deviceNames.get(dev.deviceId) ?? dev.deviceId);
        }
      }
    }
    for (const [peerDeviceId] of failedSyncPeers) {
      if (peerDeviceId !== network.self.deviceId) {
        missingSourceSet.add(deviceNames.get(peerDeviceId) ?? peerDeviceId);
      }
    }
    if (policy.hostedEnabled && (!hostedAdapter || !hostedStatus?.reachable)) {
      missingSourceSet.add('folio-hosted');
    }

    const hostedHealthy = Boolean(
      policy.hostedEnabled &&
        hostedStatus?.reachable &&
        hostedStatus.mode === 'hosted' &&
        hostedStatus.v2Enabled !== false,
    );

    let overallState: SwarmSyncOverallState;
    if (replica.closed || (accountStatus !== null && !accountStatus.available)) {
      overallState = 'unavailable';
    } else if (policy.paused) {
      overallState = 'paused';
    } else if (activeSyncTokens.size > 0) {
      overallState = 'syncing';
    } else if (accountStatus === null && remoteFolioOffers.length === 0 && !hostedHealthy) {
      overallState = 'offline';
    } else if (accountStatus !== null && !accountStatus.connected) {
      overallState = 'offline';
    } else if (remoteFolioOffers.length === 0 && !hostedHealthy && hasOtherJoinedDevices) {
      overallState = 'offline';
    } else {
      overallState = 'idle';
    }

    const allScopeNames = new Set<string>(replica.scopes());
    for (const name of scopeRecords.keys()) allScopeNames.add(name);
    for (const target of activeSyncTokens.values()) {
      if (target) allScopeNames.add(target);
    }

    const hasPeerSyncTarget =
      accountStatus === null || hasOtherJoinedDevices || remoteFolioOffers.length > 0;

    const peers = [...peerIds];
    const hostedTargets = new Set(policy.hostedEnabled ? hostedScopes : []);
    const scopes: SwarmSyncScopeView[] = [];
    for (const scope of [...allScopeNames].sort()) {
      // Local writes stay in the replica for a future grant. Unknown membership is not a denial.
      if (context.canSyncScope && accountStatus?.available && peers.length && !hostedTargets.has(scope) &&
          !peers.some(id => context.canSyncScope!(id, scope))) continue;
      const vec = replica.vector(scope);
      const appliedEntries = sumVector(vec);
      const persisted = scopeRecords.get(scope);
      const dirtyBytes = computeDirtyBytes(scope);
      const gapCount = persisted ? countGapEntries(persisted.gaps) : 0;
      const syncingNow = isScopeCurrentlySyncing(scope);
      const hasScopeSyncTarget =
        hasPeerSyncTarget || hostedTargets.has(scope);

      let scopeState: SwarmSyncScopeState;
      let reason = persisted?.reason;
      if (syncingNow) {
        scopeState = 'syncing';
      } else if (persisted?.state === 'error') {
        scopeState = 'error';
      } else if (gapCount > 0 || persisted?.state === 'stale') {
        scopeState = 'stale';
        if (!reason && gapCount > 0) {
          reason = `missing ${gapCount} entries`;
        }
      } else if (hasScopeSyncTarget && dirtyBytes !== undefined && dirtyBytes > 0) {
        scopeState = 'pending';
        reason = undefined;
      } else if (persisted?.state === 'synced') {
        scopeState = 'synced';
        reason = undefined;
      } else if (hasOtherJoinedDevices && !persisted?.lastSyncedAt && appliedEntries > 0) {
        scopeState = 'pending';
      } else {
        scopeState = 'synced';
      }

      const totalEntries =
        appliedEntries > 0 || gapCount > 0 ? appliedEntries + gapCount : undefined;

      scopes.push({
        scope,
        state: scopeState,
        ...(totalEntries !== undefined ? { appliedEntries, totalEntries } : {}),
        ...(hasScopeSyncTarget && dirtyBytes !== undefined && dirtyBytes > 0
          ? { remainingBytes: dirtyBytes }
          : {}),
        ...(Object.keys(vec).length > 0 ? { vector: vec } : {}),
        ...(persisted?.lastSyncedAt !== undefined ? { lastSyncedAt: persisted.lastSyncedAt } : {}),
        ...(reason ? { reason } : {}),
      });
    }

    const estimatedBytes =
      hostedHealthy && typeof hostedStatus?.usedBytes === 'number' && hostedStatus.usedBytes > 0
        ? Math.max(localEstimatedBytes, hostedStatus.usedBytes)
        : localEstimatedBytes;

    const mirrorReady = context.isMirrorReady?.();
    const response: SwarmSyncStatusResponse = {
      state: overallState === 'idle' && mirrorReady === false ? 'syncing' : overallState,
      ...(mirrorReady !== undefined ? { mirrorReady } : {}),
      paused: policy.paused,
      hosted: {
        enabled: policy.hostedEnabled,
        confirmed: policy.hostedConfirmed,
        estimatedBytes,
        hostedScopes,
      },
      allowRelayTransit: policy.allowRelayTransit,
      ...(lastSyncedAt !== undefined ? { lastSyncedAt } : {}),
      missingSources: [...missingSourceSet].sort(),
      scopes,
    };

    void deviceOnline;
    return noStoreJson(response);
  }

  async function applyPolicyPatch(request: Request, signal?: AbortSignal): Promise<Response> {
    if (fencedReason) {
      return noStoreJson(
        { code: fencedReason, error: `Swarm monitor fenced after account ${fencedReason}` },
        403,
      );
    }
    const contentType = (request.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
    if (contentType && contentType !== 'application/json') {
      return noStoreJson({ code: 'json_required', error: 'Content-Type must be application/json' }, 415);
    }

    let rawText: string;
    try {
      rawText = await request.text();
    } catch {
      return noStoreJson({ code: 'invalid_policy', error: 'Unable to read request body' }, 400);
    }

    let rawJson: unknown;
    try {
      rawJson = rawText.trim().length > 0 ? JSON.parse(rawText) : {};
    } catch {
      return noStoreJson({ code: 'invalid_policy', error: 'Invalid JSON request body' }, 400);
    }

    const parsed = parsePolicyPatch(rawJson);
    if (!parsed.ok) {
      return noStoreJson({ code: 'invalid_policy', error: parsed.error }, 400);
    }
    const patch = parsed.patch;

    const prev = { ...policy };
    const nextHostedEnabled = patch.hostedEnabled ?? prev.hostedEnabled;
    const nextHostedConfirmed =
      patch.hostedConfirmed !== undefined ? patch.hostedConfirmed : prev.hostedConfirmed;
    const nextAllowRelayTransit = patch.allowRelayTransit ?? prev.allowRelayTransit;
    const nextPaused = patch.paused ?? prev.paused;

    // Security & product invariant: enabling hosted for the first time MUST have explicit user confirmation
    if (nextHostedEnabled && !prev.hostedConfirmed && patch.hostedConfirmed !== true) {
      const { hostedScopes, estimatedBytes } = computeHostableScopesAndBytes();
      return noStoreJson(
        {
          code: 'hosted_confirmation_required',
          error: 'Explicit user confirmation with scope and size disclosure is required before enabling hosted storage',
          hostedScopes,
          estimatedBytes,
        },
        409,
      );
    }

    const enablingHosted = nextHostedEnabled && !prev.hostedEnabled;
    const disablingHosted = !nextHostedEnabled && prev.hostedEnabled;

    if (enablingHosted && !hostedAdapter) {
      return noStoreJson(
        {
          code: 'hosted_unavailable',
          error: 'Hosted Folio storage (F6) is not configured for this workspace',
        },
        503,
      );
    }

    if (disablingHosted || (nextPaused && !prev.paused)) {
      abortBackgroundHostedSync(disablingHosted ? 'hosted_disabled' : 'paused');
    }

    const effSignal = combineSignal(signal);
    const rollbacks: Array<() => Promise<void>> = [];

    try {
      if (enablingHosted && hostedAdapter) {
        const res = await hostedAdapter.enableHosted(effSignal);
        if (!res.reachable || res.mode !== 'hosted' || res.v2Enabled === false) {
          return noStoreJson(
            {
              code: res.reason ?? 'hosted_enable_failed',
              error: 'Hosted Folio server did not confirm hosted v2 mode',
            },
            502,
          );
        }
        rollbacks.push(async () => {
          await hostedAdapter
            .disableHosted(
              {
                sourceId: network.self.instanceId,
                deviceId: network.self.deviceId,
                kind: 'device',
                verified: true,
              },
              effSignal,
            )
            .catch(() => {});
        });
      } else if (disablingHosted && hostedAdapter) {
        await hostedAdapter.disableHosted(
          {
            sourceId: network.self.instanceId,
            deviceId: network.self.deviceId,
            kind: 'device',
            verified: true,
          },
          effSignal,
        );
        rollbacks.push(async () => {
          await hostedAdapter.enableHosted(effSignal).catch(() => {});
        });
      }

      if (nextAllowRelayTransit !== prev.allowRelayTransit) {
        if (closed || fencedReason) throw new HostedFolioError(403, fencedReason ?? 'monitor_closed', 'Workspace closed');
        rollbacks.push(async () => {
          if (!closed && !fencedReason) await applyRelayHook(prev.allowRelayTransit).catch(() => {});
        });
        await applyRelayHook(nextAllowRelayTransit);
      }

      if (nextPaused !== prev.paused) {
        await applyPauseHook(nextPaused);
        rollbacks.push(async () => {
          await applyPauseHook(prev.paused).catch(() => {});
        });
      }

      if (fencedReason) {
        throw new HostedFolioError(403, fencedReason, `Swarm monitor fenced after account ${fencedReason}`);
      }

      const nextPolicy: SwarmSyncPolicySnapshot = {
        hostedEnabled: nextHostedEnabled,
        hostedConfirmed: nextHostedEnabled ? true : nextHostedConfirmed,
        allowRelayTransit: nextAllowRelayTransit,
        paused: nextPaused,
        updatedAt: now(),
      };

      store.savePolicy(nextPolicy);
      policy = nextPolicy;
      emitPolicyChange(nextPolicy);

      // Schedule initial or resumed background hosted sync only when explicitly enabled & unpaused
      if (nextPolicy.hostedEnabled && nextPolicy.hostedConfirmed && !nextPolicy.paused) {
        if (enablingHosted) {
          pausedDirtyHostedScopes.clear();
          scheduleHostedSync(undefined, true);
        } else if (prev.paused && !nextPolicy.paused) {
          const queued = [...pausedDirtyHostedScopes];
          pausedDirtyHostedScopes.clear();
          if (queued.length > 0) {
            for (const sc of queued) {
              scheduleHostedSync(sc, true);
            }
          } else {
            scheduleHostedSync(undefined, true);
          }
        }
      }

      return noStoreJson({ ok: true, policy: { ...nextPolicy } }, 200);
    } catch (error) {
      while (rollbacks.length > 0) {
        await rollbacks.pop()!();
      }
      const status =
        typeof (error as { status?: unknown })?.status === 'number'
          ? (error as { status: number }).status
          : 503;
      const code =
        typeof (error as { code?: unknown })?.code === 'string'
          ? (error as { code: string }).code
          : 'policy_update_failed';
      return noStoreJson(
        {
          code,
          error: sanitizeReason(error instanceof Error ? error.message : 'Policy update failed') ?? 'Policy update failed',
        },
        status >= 400 && status < 600 ? status : 503,
      );
    }
  }

  function handleSyncPolicy(request: Request, signal?: AbortSignal): Promise<Response> {
    const run = policyMutationQueue.then(() => applyPolicyPatch(request, signal));
    policyMutationQueue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async function installCheckpointWithSuppression(
    scope: string,
    manifest: Parameters<typeof replica.installCheckpoint>[1],
    parts: Parameters<typeof replica.installCheckpoint>[2],
  ) {
    suppressHostedScheduleScopes.add(scope);
    try {
      return await replica.installCheckpoint(scope, manifest, parts);
    } finally {
      suppressHostedScheduleScopes.delete(scope);
    }
  }

  async function uploadSingleScope(
    sc: string,
    effSignal: AbortSignal,
  ): Promise<{
    readonly ok: true;
    readonly checkpointId: string;
    readonly revision: number;
    readonly blockCount: number;
    readonly bytesUploaded: number;
    readonly vector: FolioVector;
  } | {
    readonly ok: false;
    readonly code: string;
    readonly reason: string;
  }> {
    const startedAt = now();
    const endSync = beginSync(sc);
    try {
      const bundle = await replica.exportCheckpoint(sc, { chunkBytes: hostedAdapter!.chunkBytes });
      assertNotFencedOrClosed();
      if (effSignal.aborted) {
        return { ok: false, code: 'aborted', reason: 'Hosted upload aborted' };
      }
      const published = await hostedAdapter!.uploadCheckpoint!({
        scope: sc,
        identity: network.self,
        bundle,
        signal: effSignal,
      });
      assertNotFencedOrClosed();

      const finishedAt = now();
      dirtyKeysByScope.delete(sc);
      pausedDirtyHostedScopes.delete(sc);
      recordHostedSyncProgress(sc, published.checkpointId, published.revision, bundle.manifest.cut);

      const rec: PersistedScopeSyncRecord = {
        scope: sc,
        state: 'synced',
        lastSyncedAt: finishedAt,
        gaps: [],
        updatedAt: finishedAt,
      };
      scopeRecords.set(sc, rec);
      store.saveScopeRecord(rec);

      syncCallCounter += 1;
      tracker.recordTraffic({
        callId: `folio-hosted-push-${syncCallCounter}`,
        operation: 'folio.hosted.push',
        sourceDevice: network.self.deviceId,
        targetDevice: 'folio-hosted',
        transport: 'direct',
        status: 'completed',
        reason: 'checkpoint_published',
        bytesSent: published.bytesUploaded,
        durationMs: Math.max(0, finishedAt - startedAt),
        startedAt,
        detail: {
          scope: sc,
          revision: published.revision,
          blockCount: published.blockCount,
        },
      });

      return {
        ok: true,
        checkpointId: published.checkpointId,
        revision: published.revision,
        blockCount: published.blockCount,
        bytesUploaded: published.bytesUploaded,
        vector: bundle.manifest.cut,
      };
    } catch (err) {
      if (fencedReason || closed) throw err;
      const finishedAt = now();
      const code =
        err instanceof HostedFolioError
          ? err.code
          : err instanceof FolioError
            ? mapFolioInstallErrorCode(err)
            : 'hosted_push_failed';
      const reason = sanitizeReason(err instanceof Error ? err.message : code) ?? code;

      const prev = scopeRecords.get(sc);
      const rec: PersistedScopeSyncRecord = {
        scope: sc,
        state: 'error',
        ...(prev?.lastSyncedAt !== undefined ? { lastSyncedAt: prev.lastSyncedAt } : {}),
        reason,
        gaps: prev?.gaps ?? [],
        updatedAt: finishedAt,
      };
      scopeRecords.set(sc, rec);
      store.saveScopeRecord(rec);

      syncCallCounter += 1;
      tracker.recordTraffic({
        callId: `folio-hosted-push-${syncCallCounter}`,
        operation: 'folio.hosted.push',
        sourceDevice: network.self.deviceId,
        targetDevice: 'folio-hosted',
        transport: 'direct',
        status: 'failed',
        reason: code,
        durationMs: Math.max(0, finishedAt - startedAt),
        startedAt,
        detail: { scope: sc },
      });

      return { ok: false, code, reason };
    } finally {
      endSync();
    }
  }

  async function pushHosted(scope?: string, signal?: AbortSignal): Promise<HostedPushSummary> {
    assertNotFencedOrClosed();
    if (!hostedAdapter || typeof hostedAdapter.uploadCheckpoint !== 'function') {
      throw new HostedFolioError(503, 'hosted_unavailable', 'Hosted Folio storage (F6) is not configured');
    }
    if (!policy.hostedEnabled || !policy.hostedConfirmed) {
      throw new HostedFolioError(409, 'hosted_not_enabled', 'Hosted Folio storage is not enabled and confirmed');
    }
    if (scope !== undefined && !isSmallDataHostableScope(scope)) {
      return {
        ok: false,
        scopes: [
          {
            scope,
            ok: false,
            code: 'scope_not_hostable',
            reason: `Scope '${scope}' is excluded from small-data hosting`,
          },
        ],
      };
    }

    return await enqueueHostedOp(async () => {
      assertNotFencedOrClosed();
      const effSignal = combineSignal(signal);
      const targetScopes = scope !== undefined
        ? [scope]
        : computeHostableScopesAndBytes().hostedScopes.filter((s) => replica.scopes().includes(s));

      const results: HostedPushScopeResult[] = [];
      let anySucceeded = false;

      for (const sc of targetScopes) {
        assertNotFencedOrClosed();
        const uploaded = await uploadSingleScope(sc, effSignal);
        if (uploaded.ok) {
          anySucceeded = true;
          results.push({
            scope: sc,
            ok: true,
            checkpointId: uploaded.checkpointId,
            revision: uploaded.revision,
            blockCount: uploaded.blockCount,
            bytesUploaded: uploaded.bytesUploaded,
          });
        } else {
          results.push({
            scope: sc,
            ok: false,
            code: uploaded.code,
            reason: uploaded.reason,
          });
        }
      }

      if (anySucceeded) {
        const ts = now();
        lastSyncedAt = ts;
        store.saveLastSyncedAt(ts);
      }

      return {
        ok: results.every((r) => r.ok),
        scopes: results,
      };
    });
  }

  async function restoreFromHosted(
    scope?: string,
    opts?: { readonly checkpointId?: string; readonly signal?: AbortSignal },
  ): Promise<HostedRestoreSummary> {
    assertNotFencedOrClosed();
    if (!hostedAdapter || typeof hostedAdapter.downloadCheckpoint !== 'function') {
      throw new HostedFolioError(503, 'hosted_unavailable', 'Hosted Folio storage (F6) is not configured');
    }
    if (scope !== undefined && !isSmallDataHostableScope(scope)) {
      return {
        ok: false,
        scopes: [
          {
            scope,
            ok: false,
            restored: false,
            code: 'scope_not_hostable',
            preservedVector: replica.vector(scope),
            reason: `Scope '${scope}' is excluded from small-data hosting`,
          },
        ],
      };
    }

    return await enqueueHostedOp(async () => {
      assertNotFencedOrClosed();
      const effSignal = combineSignal(opts?.signal);
      const targets: Array<{ readonly scope: string; readonly checkpointId?: string }> = [];

      if (scope !== undefined) {
        targets.push({ scope, checkpointId: opts?.checkpointId });
      } else {
        if (typeof hostedAdapter.listCheckpoints !== 'function') {
          throw new HostedFolioError(503, 'hosted_unavailable', 'Hosted Folio adapter does not support checkpoint listing');
        }
        try {
          const listed = await hostedAdapter.listCheckpoints(effSignal);
          assertNotFencedOrClosed();
          const latestByScope = new Map<string, string>();
          for (const item of listed) {
            if (!isSmallDataHostableScope(item.scope)) continue;
            if (!latestByScope.has(item.scope)) {
              latestByScope.set(item.scope, item.checkpointId);
            }
          }
          for (const sc of [...latestByScope.keys()].sort()) {
            targets.push({ scope: sc, checkpointId: latestByScope.get(sc) });
          }
        } catch (err) {
          if (fencedReason || closed) throw err;
          const code = err instanceof HostedFolioError ? err.code : 'hosted_unreachable';
          const reason = sanitizeReason(err instanceof Error ? err.message : code) ?? code;
          return {
            ok: false,
            scopes: [
              {
                scope: '*',
                ok: false,
                restored: false,
                code,
                reason,
              },
            ],
          };
        }
      }

      const results: HostedRestoreScopeResult[] = [];
      let anyRestored = false;

      for (const target of targets) {
        assertNotFencedOrClosed();
        const sc = target.scope;
        const startedAt = now();
        const endSync = beginSync(sc);
        try {
          const dl = await hostedAdapter.downloadCheckpoint!({
            scope: sc,
            identity: network.self,
            checkpointId: target.checkpointId,
            signal: effSignal,
          });
          assertNotFencedOrClosed();

          if (!dl.ok) {
            const finishedAt = now();
            const preservedVector = replica.vector(sc);
            const cleanReason = sanitizeReason(dl.reason) ?? dl.code;
            const prev = scopeRecords.get(sc);
            const rec: PersistedScopeSyncRecord = {
              scope: sc,
              state: dl.code === 'missing_blocks' ? 'stale' : 'error',
              ...(prev?.lastSyncedAt !== undefined ? { lastSyncedAt: prev.lastSyncedAt } : {}),
              reason: cleanReason,
              gaps: prev?.gaps ?? [],
              updatedAt: finishedAt,
            };
            scopeRecords.set(sc, rec);
            store.saveScopeRecord(rec);

            syncCallCounter += 1;
            tracker.recordTraffic({
              callId: `folio-hosted-restore-${syncCallCounter}`,
              operation: 'folio.hosted.restore',
              sourceDevice: 'folio-hosted',
              targetDevice: network.self.deviceId,
              transport: 'direct',
              status: 'failed',
              reason: dl.code,
              durationMs: Math.max(0, finishedAt - startedAt),
              startedAt,
              detail: { scope: sc },
            });

            results.push({
              scope: sc,
              ok: false,
              restored: false,
              ...(dl.checkpointId ? { checkpointId: dl.checkpointId } : {}),
              ...(dl.missingBlocks ? { missingBlocks: dl.missingBlocks } : {}),
              preservedVector,
              code: dl.code,
              reason: cleanReason,
            });
            continue;
          }

          try {
            const installed = await installCheckpointWithSuppression(sc, dl.manifest, dl.parts);
            const finishedAt = now();
            dirtyKeysByScope.delete(sc);
            pausedDirtyHostedScopes.delete(sc);
            recordHostedSyncProgress(sc, dl.checkpointId, dl.revision, installed.vector);

            const rec: PersistedScopeSyncRecord = {
              scope: sc,
              state: 'synced',
              lastSyncedAt: finishedAt,
              gaps: [],
              updatedAt: finishedAt,
            };
            scopeRecords.set(sc, rec);
            store.saveScopeRecord(rec);
            anyRestored = true;

            syncCallCounter += 1;
            tracker.recordTraffic({
              callId: `folio-hosted-restore-${syncCallCounter}`,
              operation: 'folio.hosted.restore',
              sourceDevice: 'folio-hosted',
              targetDevice: network.self.deviceId,
              transport: 'direct',
              status: 'completed',
              reason: 'checkpoint_restored',
              bytesReceived: dl.bytesDownloaded,
              durationMs: Math.max(0, finishedAt - startedAt),
              startedAt,
              detail: {
                scope: sc,
                revision: dl.revision,
              },
            });

            results.push({
              scope: sc,
              ok: true,
              restored: true,
              checkpointId: dl.checkpointId,
              revision: dl.revision,
              vector: installed.vector,
              bytesDownloaded: dl.bytesDownloaded,
            });
          } catch (installErr) {
            const finishedAt = now();
            const code = mapFolioInstallErrorCode(installErr);
            const reason = sanitizeReason(installErr instanceof Error ? installErr.message : code) ?? code;
            const preservedVector = replica.vector(sc);

            const prev = scopeRecords.get(sc);
            const rec: PersistedScopeSyncRecord = {
              scope: sc,
              state: 'stale',
              ...(prev?.lastSyncedAt !== undefined ? { lastSyncedAt: prev.lastSyncedAt } : {}),
              reason,
              gaps: prev?.gaps ?? [],
              updatedAt: finishedAt,
            };
            scopeRecords.set(sc, rec);
            store.saveScopeRecord(rec);

            syncCallCounter += 1;
            tracker.recordTraffic({
              callId: `folio-hosted-restore-${syncCallCounter}`,
              operation: 'folio.hosted.restore',
              sourceDevice: 'folio-hosted',
              targetDevice: network.self.deviceId,
              transport: 'direct',
              status: 'failed',
              reason: code,
              bytesReceived: dl.bytesDownloaded,
              durationMs: Math.max(0, finishedAt - startedAt),
              startedAt,
              detail: { scope: sc, revision: dl.revision },
            });

            results.push({
              scope: sc,
              ok: false,
              restored: false,
              checkpointId: dl.checkpointId,
              revision: dl.revision,
              preservedVector,
              code,
              reason,
            });
          }
        } finally {
          endSync();
        }
      }

      if (anyRestored) {
        const ts = now();
        lastSyncedAt = ts;
        store.saveLastSyncedAt(ts);
      }

      return {
        ok: results.every((r) => r.ok),
        scopes: results,
      };
    });
  }

  async function syncHostedInternal(
    scopesFilter: readonly string[] | undefined,
    signal?: AbortSignal,
  ): Promise<HostedSyncSummary> {
    assertNotFencedOrClosed();
    if (
      !hostedAdapter ||
      typeof hostedAdapter.listCheckpoints !== 'function' ||
      typeof hostedAdapter.uploadCheckpoint !== 'function' ||
      typeof hostedAdapter.downloadCheckpoint !== 'function'
    ) {
      return {
        ok: false,
        skipped: true,
        code: 'hosted_unavailable',
        reason: 'Hosted Folio storage (F6) is not configured',
        scopes: [],
      };
    }
    if (!policy.hostedEnabled || !policy.hostedConfirmed) {
      return {
        ok: false,
        skipped: true,
        code: 'hosted_not_enabled',
        reason: 'Hosted Folio storage is not enabled',
        scopes: [],
      };
    }
    if (policy.paused) {
      return {
        ok: false,
        skipped: true,
        code: 'paused',
        reason: 'Hosted sync is paused',
        scopes: [],
      };
    }

    if (scopesFilter !== undefined) {
      const invalidScope = scopesFilter.find((sc) => !isSmallDataHostableScope(sc));
      if (invalidScope) {
        return {
          ok: false,
          skipped: true,
          code: 'scope_not_hostable',
          reason: `Scope '${invalidScope}' is excluded from small-data hosting`,
          scopes: [
            {
              scope: invalidScope,
              action: 'skipped',
              ok: false,
              code: 'scope_not_hostable',
              preservedVector: replica.vector(invalidScope),
              reason: `Scope '${invalidScope}' is excluded from small-data hosting`,
            },
          ],
        };
      }
    }

    return await enqueueHostedOp(async () => {
      assertNotFencedOrClosed();
      if (!policy.hostedEnabled || !policy.hostedConfirmed) {
        return {
          ok: false,
          skipped: true,
          code: 'hosted_not_enabled',
          reason: 'Hosted Folio storage is not enabled',
          scopes: [],
        };
      }
      if (policy.paused) {
        return {
          ok: false,
          skipped: true,
          code: 'paused',
          reason: 'Hosted sync is paused',
          scopes: [],
        };
      }

      const effSignal = combineSignal(signal);
      if (effSignal.aborted) {
        return {
          ok: false,
          skipped: true,
          code: 'aborted',
          reason: 'Hosted sync aborted',
          scopes: [],
        };
      }

      let listed: readonly HostedCheckpointListItem[];
      try {
        listed = await hostedAdapter.listCheckpoints!(effSignal);
      } catch (err) {
        if (fencedReason || closed) throw err;
        const code = err instanceof HostedFolioError ? err.code : 'hosted_unreachable';
        const reason = sanitizeReason(err instanceof Error ? err.message : code) ?? code;
        return {
          ok: false,
          code,
          reason,
          scopes: [],
        };
      }

      assertNotFencedOrClosed();
      if (policy.paused || !policy.hostedEnabled || effSignal.aborted) {
        return {
          ok: false,
          skipped: true,
          code: policy.paused ? 'paused' : 'aborted',
          reason: policy.paused ? 'Hosted sync paused during listCheckpoints' : 'Hosted sync cancelled',
          scopes: [],
        };
      }

      const remoteLatestByScope = new Map<string, HostedCheckpointListItem>();
      for (const item of listed) {
        if (!isSmallDataHostableScope(item.scope)) continue;
        const prev = remoteLatestByScope.get(item.scope);
        if (!prev || item.revision > prev.revision) {
          remoteLatestByScope.set(item.scope, item);
        }
      }

      const targetScopeSet = new Set<string>();
      if (scopesFilter !== undefined) {
        for (const sc of scopesFilter) targetScopeSet.add(sc);
      } else {
        for (const sc of computeHostableScopesAndBytes().hostedScopes) {
          if (replica.scopes().includes(sc)) targetScopeSet.add(sc);
        }
        for (const sc of remoteLatestByScope.keys()) {
          targetScopeSet.add(sc);
        }
      }

      const results: HostedSyncScopeResult[] = [];
      let anyProgress = false;

      for (const sc of [...targetScopeSet].sort()) {
        assertNotFencedOrClosed();
        if (policy.paused || !policy.hostedEnabled || effSignal.aborted) {
          return {
            ok: false,
            skipped: true,
            code: policy.paused ? 'paused' : 'aborted',
            reason: policy.paused ? 'Hosted sync paused' : 'Hosted sync cancelled',
            scopes: results,
          };
        }

        const localVector = replica.vector(sc);
        const localEmpty = sumVector(localVector) === 0;
        const remoteLatest = remoteLatestByScope.get(sc);
        const syncedState = hostedSyncStates.get(sc);

        // Case 1: Cloud has no checkpoint for this scope yet
        if (!remoteLatest) {
          if (localEmpty) {
            results.push({
              scope: sc,
              action: 'noop',
              ok: true,
              vector: localVector,
            });
            continue;
          }
          const uploaded = await uploadSingleScope(sc, effSignal);
          if (uploaded.ok) {
            anyProgress = true;
            results.push({
              scope: sc,
              action: 'pushed',
              ok: true,
              checkpointId: uploaded.checkpointId,
              revision: uploaded.revision,
              vector: uploaded.vector,
              blockCount: uploaded.blockCount,
              bytesUploaded: uploaded.bytesUploaded,
            });
          } else {
            results.push({
              scope: sc,
              action: 'failed',
              ok: false,
              preservedVector: localVector,
              code: uploaded.code,
              reason: uploaded.reason,
            });
          }
          continue;
        }

        // Case 2: Latest cloud checkpoint is incomplete (missing blocks) -> never overwrite local or cloud
        if (!remoteLatest.complete || remoteLatest.missingBlocks.length > 0) {
          const finishedAt = now();
          const reason = `Hosted checkpoint is incomplete (${remoteLatest.missingBlocks.length} missing blocks)`;
          const prev = scopeRecords.get(sc);
          const rec: PersistedScopeSyncRecord = {
            scope: sc,
            state: 'stale',
            ...(prev?.lastSyncedAt !== undefined ? { lastSyncedAt: prev.lastSyncedAt } : {}),
            reason,
            gaps: prev?.gaps ?? [],
            updatedAt: finishedAt,
          };
          scopeRecords.set(sc, rec);
          store.saveScopeRecord(rec);

          results.push({
            scope: sc,
            action: 'failed',
            ok: false,
            checkpointId: remoteLatest.checkpointId,
            revision: remoteLatest.revision,
            missingBlocks: remoteLatest.missingBlocks,
            preservedVector: localVector,
            code: 'missing_blocks',
            reason,
          });
          continue;
        }

        // Case 3: Cloud head matches our last persisted synced checkpoint -> avoid redundant download/upload
        if (syncedState && syncedState.checkpointId === remoteLatest.checkpointId) {
          if (vectorsEqual(localVector, syncedState.vector)) {
            dirtyKeysByScope.delete(sc);
            results.push({
              scope: sc,
              action: 'noop',
              ok: true,
              checkpointId: remoteLatest.checkpointId,
              revision: remoteLatest.revision,
              vector: localVector,
            });
            continue;
          }
          if (!localEmpty && coversVector(localVector, syncedState.vector)) {
            const uploaded = await uploadSingleScope(sc, effSignal);
            if (uploaded.ok) {
              anyProgress = true;
              results.push({
                scope: sc,
                action: 'pushed',
                ok: true,
                checkpointId: uploaded.checkpointId,
                revision: uploaded.revision,
                vector: uploaded.vector,
                blockCount: uploaded.blockCount,
                bytesUploaded: uploaded.bytesUploaded,
              });
            } else {
              results.push({
                scope: sc,
                action: 'failed',
                ok: false,
                preservedVector: localVector,
                code: uploaded.code,
                reason: uploaded.reason,
              });
            }
            continue;
          }
        }

        // Case 4: Cloud has an unseen complete checkpoint -> download & compare causal vectors before deciding
        const startedAt = now();
        const endSync = beginSync(sc);
        let dlResult: Awaited<ReturnType<NonNullable<HostedSyncAdapter['downloadCheckpoint']>>>;
        try {
          dlResult = await hostedAdapter.downloadCheckpoint!({
            scope: sc,
            identity: network.self,
            checkpointId: remoteLatest.checkpointId,
            signal: effSignal,
          });
        } finally {
          endSync();
        }

        assertNotFencedOrClosed();
        if (policy.paused || !policy.hostedEnabled || effSignal.aborted) {
          return {
            ok: false,
            skipped: true,
            code: policy.paused ? 'paused' : 'aborted',
            reason: policy.paused ? 'Hosted sync paused' : 'Hosted sync cancelled',
            scopes: results,
          };
        }

        if (!dlResult.ok) {
          const finishedAt = now();
          const cleanReason = sanitizeReason(dlResult.reason) ?? dlResult.code;
          const prev = scopeRecords.get(sc);
          const rec: PersistedScopeSyncRecord = {
            scope: sc,
            state: dlResult.code === 'missing_blocks' ? 'stale' : 'error',
            ...(prev?.lastSyncedAt !== undefined ? { lastSyncedAt: prev.lastSyncedAt } : {}),
            reason: cleanReason,
            gaps: prev?.gaps ?? [],
            updatedAt: finishedAt,
          };
          scopeRecords.set(sc, rec);
          store.saveScopeRecord(rec);

          results.push({
            scope: sc,
            action: 'failed',
            ok: false,
            checkpointId: dlResult.checkpointId ?? remoteLatest.checkpointId,
            revision: remoteLatest.revision,
            ...(dlResult.missingBlocks ? { missingBlocks: dlResult.missingBlocks } : {}),
            preservedVector: localVector,
            code: dlResult.code,
            reason: cleanReason,
          });
          continue;
        }

        const remoteVector = dlResult.manifest.cut;

        // 4a: Vectors already identical -> record sync state, zero upload, zero reinstall
        if (vectorsEqual(localVector, remoteVector)) {
          dirtyKeysByScope.delete(sc);
          recordHostedSyncProgress(sc, dlResult.checkpointId, dlResult.revision, localVector);
          results.push({
            scope: sc,
            action: 'noop',
            ok: true,
            checkpointId: dlResult.checkpointId,
            revision: dlResult.revision,
            vector: localVector,
          });
          continue;
        }

        // 4b: Local is empty or cloud strictly covers local -> restore from cloud (never overwrite cloud with empty local!)
        if (localEmpty || coversVector(remoteVector, localVector)) {
          const endInstall = beginSync(sc);
          try {
            const installed = await installCheckpointWithSuppression(sc, dlResult.manifest, dlResult.parts);
            const finishedAt = now();
            dirtyKeysByScope.delete(sc);
            pausedDirtyHostedScopes.delete(sc);
            recordHostedSyncProgress(sc, dlResult.checkpointId, dlResult.revision, installed.vector);

            const rec: PersistedScopeSyncRecord = {
              scope: sc,
              state: 'synced',
              lastSyncedAt: finishedAt,
              gaps: [],
              updatedAt: finishedAt,
            };
            scopeRecords.set(sc, rec);
            store.saveScopeRecord(rec);
            anyProgress = true;

            syncCallCounter += 1;
            tracker.recordTraffic({
              callId: `folio-hosted-restore-${syncCallCounter}`,
              operation: 'folio.hosted.restore',
              sourceDevice: 'folio-hosted',
              targetDevice: network.self.deviceId,
              transport: 'direct',
              status: 'completed',
              reason: 'checkpoint_restored',
              bytesReceived: dlResult.bytesDownloaded,
              durationMs: Math.max(0, finishedAt - startedAt),
              startedAt,
              detail: {
                scope: sc,
                revision: dlResult.revision,
              },
            });

            results.push({
              scope: sc,
              action: 'restored',
              ok: true,
              checkpointId: dlResult.checkpointId,
              revision: dlResult.revision,
              vector: installed.vector,
              bytesDownloaded: dlResult.bytesDownloaded,
            });
          } catch (installErr) {
            const finishedAt = now();
            const code = mapFolioInstallErrorCode(installErr);
            const reason = sanitizeReason(installErr instanceof Error ? installErr.message : code) ?? code;
            const preservedVector = replica.vector(sc);
            const prev = scopeRecords.get(sc);
            const rec: PersistedScopeSyncRecord = {
              scope: sc,
              state: 'stale',
              ...(prev?.lastSyncedAt !== undefined ? { lastSyncedAt: prev.lastSyncedAt } : {}),
              reason,
              gaps: prev?.gaps ?? [],
              updatedAt: finishedAt,
            };
            scopeRecords.set(sc, rec);
            store.saveScopeRecord(rec);

            results.push({
              scope: sc,
              action: code === 'incomparable_checkpoint' ? 'conflict' : 'failed',
              ok: false,
              checkpointId: dlResult.checkpointId,
              revision: dlResult.revision,
              preservedVector,
              remoteVector,
              code,
              reason,
            });
          } finally {
            endInstall();
          }
          continue;
        }

        // 4c: Local strictly covers cloud -> safely upload newer local checkpoint
        if (coversVector(localVector, remoteVector)) {
          const uploaded = await uploadSingleScope(sc, effSignal);
          if (uploaded.ok) {
            anyProgress = true;
            results.push({
              scope: sc,
              action: 'pushed',
              ok: true,
              checkpointId: uploaded.checkpointId,
              revision: uploaded.revision,
              vector: uploaded.vector,
              blockCount: uploaded.blockCount,
              bytesUploaded: uploaded.bytesUploaded,
            });
          } else {
            results.push({
              scope: sc,
              action: 'failed',
              ok: false,
              preservedVector: localVector,
              code: uploaded.code,
              reason: uploaded.reason,
            });
          }
          continue;
        }

        // 4d: Incomparable vectors -> refuse force-push and refuse overwriting local offline branch!
        const finishedAt = now();
        const reason = 'Local and hosted checkpoints have diverged (incomparable vectors)';
        const prev = scopeRecords.get(sc);
        const rec: PersistedScopeSyncRecord = {
          scope: sc,
          state: 'stale',
          ...(prev?.lastSyncedAt !== undefined ? { lastSyncedAt: prev.lastSyncedAt } : {}),
          reason,
          gaps: prev?.gaps ?? [],
          updatedAt: finishedAt,
        };
        scopeRecords.set(sc, rec);
        store.saveScopeRecord(rec);

        results.push({
          scope: sc,
          action: 'conflict',
          ok: false,
          checkpointId: dlResult.checkpointId,
          revision: dlResult.revision,
          preservedVector: localVector,
          remoteVector,
          code: 'incomparable_checkpoint',
          reason,
        });
      }

      if (anyProgress) {
        const ts = now();
        lastSyncedAt = ts;
        store.saveLastSyncedAt(ts);
      }

      return {
        ok: results.every((r) => r.ok),
        scopes: results,
      };
    });
  }

  function syncHosted(scope?: string, signal?: AbortSignal): Promise<HostedSyncSummary> {
    return syncHostedInternal(scope !== undefined ? [scope] : undefined, signal);
  }

  async function handle(request: Request, caller: { principal?: Identity; signal?: AbortSignal }): Promise<Response> {
    if (closed) {
      return noStoreJson({ code: 'monitor_closed', error: 'Swarm monitor is closed' }, 503);
    }
    if (fencedReason) {
      return noStoreJson(
        { code: fencedReason, error: `Swarm monitor fenced after account ${fencedReason}` },
        403,
      );
    }
    if (caller?.principal && !sameIdentityBinding(caller.principal, network.self)) {
      return noStoreJson(
        { code: 'account_mismatch', error: 'Caller identity does not match active workspace account' },
        403,
      );
    }

    const pathname = normalizePathname(request.url);
    const method = request.method.toUpperCase();

    if (pathname === '/api/yuri/swarm/services') {
      if (method !== 'GET') return noStoreJson({ code: 'method_not_allowed' }, 405);
      return await handleServices();
    }

    if (pathname === '/api/yuri/swarm/traffic') {
      if (method !== 'GET') return noStoreJson({ code: 'method_not_allowed' }, 405);
      return await handleTraffic(request);
    }

    if (pathname === '/api/yuri/swarm/sync/status') {
      if (method !== 'GET') return noStoreJson({ code: 'method_not_allowed' }, 405);
      return await handleSyncStatus(caller?.signal);
    }

    if (pathname === '/api/yuri/swarm/sync/policy') {
      if (method !== 'PUT') return noStoreJson({ code: 'method_not_allowed' }, 405);
      return await handleSyncPolicy(request, caller?.signal);
    }

    if (pathname === '/api/yuri/swarm/sync/hosted/push') {
      if (method !== 'POST') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const parsedBody = await parseOptionalJsonObject(request);
      if (!parsedBody.ok) return parsedBody.response;
      const scope = parsedBody.body.scope;
      if (scope !== undefined && (typeof scope !== 'string' || !scope.trim() || scope.length > 512)) {
        return noStoreJson({ code: 'invalid_scope', error: 'scope must be a non-empty string' }, 400);
      }
      try {
        const summary = await pushHosted(scope ? scope.trim() : undefined, caller?.signal);
        if (summary.ok) return noStoreJson(summary, 200);
        const firstErr = summary.scopes.find((s) => !s.ok);
        return noStoreJson(summary, mapHostedFailureHttpStatus(firstErr?.code));
      } catch (err) {
        const status = err instanceof HostedFolioError ? err.status : 503;
        const code = err instanceof HostedFolioError ? err.code : 'hosted_push_failed';
        return noStoreJson(
          { ok: false, code, error: sanitizeReason(err instanceof Error ? err.message : code) ?? code },
          status >= 400 && status < 600 ? status : 503,
        );
      }
    }

    if (pathname === '/api/yuri/swarm/sync/hosted/restore') {
      if (method !== 'POST') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const parsedBody = await parseOptionalJsonObject(request);
      if (!parsedBody.ok) return parsedBody.response;
      const scope = parsedBody.body.scope;
      const checkpointId = parsedBody.body.checkpointId;
      if (scope !== undefined && (typeof scope !== 'string' || !scope.trim() || scope.length > 512)) {
        return noStoreJson({ code: 'invalid_scope', error: 'scope must be a non-empty string' }, 400);
      }
      if (checkpointId !== undefined && (typeof checkpointId !== 'string' || !checkpointId.trim() || checkpointId.length > 128)) {
        return noStoreJson({ code: 'invalid_checkpoint_id', error: 'checkpointId must be a non-empty string' }, 400);
      }
      try {
        const summary = await restoreFromHosted(scope ? scope.trim() : undefined, {
          ...(checkpointId ? { checkpointId: checkpointId.trim() } : {}),
          signal: caller?.signal,
        });
        if (summary.ok) return noStoreJson(summary, 200);
        const firstErr = summary.scopes.find((s) => !s.ok);
        return noStoreJson(summary, mapHostedFailureHttpStatus(firstErr?.code));
      } catch (err) {
        const status = err instanceof HostedFolioError ? err.status : 503;
        const code = err instanceof HostedFolioError ? err.code : 'hosted_restore_failed';
        return noStoreJson(
          { ok: false, code, error: sanitizeReason(err instanceof Error ? err.message : code) ?? code },
          status >= 400 && status < 600 ? status : 503,
        );
      }
    }

    if (pathname === '/api/yuri/swarm/sync/hosted/sync') {
      if (method !== 'POST') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const parsedBody = await parseOptionalJsonObject(request);
      if (!parsedBody.ok) return parsedBody.response;
      const scope = parsedBody.body.scope;
      if (scope !== undefined && (typeof scope !== 'string' || !scope.trim() || scope.length > 512)) {
        return noStoreJson({ code: 'invalid_scope', error: 'scope must be a non-empty string' }, 400);
      }
      try {
        const summary = await syncHosted(scope ? scope.trim() : undefined, caller?.signal);
        if (summary.ok) return noStoreJson(summary, 200);
        const firstErr = summary.scopes.find((s) => !s.ok);
        return noStoreJson(summary, mapHostedFailureHttpStatus(firstErr?.code ?? summary.code));
      } catch (err) {
        const status = err instanceof HostedFolioError ? err.status : 503;
        const code = err instanceof HostedFolioError ? err.code : 'hosted_sync_failed';
        return noStoreJson(
          { ok: false, code, error: sanitizeReason(err instanceof Error ? err.message : code) ?? code },
          status >= 400 && status < 600 ? status : 503,
        );
      }
    }

    return noStoreJson({ code: 'not_found' }, 404);
  }

  function beginSync(scope?: string): () => void {
    const token = nextSyncToken++;
    activeSyncTokens.set(token, scope ?? null);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeSyncTokens.delete(token);
    };
  }

  function recordSyncResult(summary: SyncSummary, meta: SyncResultMeta = {}): void {
    if (closed || fencedReason) return;
    const finishedAt = meta.finishedAt ?? now();
    const startedAt = meta.startedAt ?? finishedAt;
    const durationMs = Math.max(0, finishedAt - startedAt);

    const gapsByScope = new Map<string, FolioRange[]>();
    const syncedScopes = new Set<string>();
    const errorByScope = new Map<string, string>();

    for (const res of summary.results) {
      if (res.ok) {
        failedSyncPeers.delete(res.peerDeviceId);
        for (const sc of res.scopesSynced) syncedScopes.add(sc);
      } else if (!res.skipped) {
        failedSyncPeers.set(res.peerDeviceId, sanitizeReason(res.error) ?? 'sync_failed');
      }

      for (const gapEntry of res.gaps) {
        const list = gapsByScope.get(gapEntry.scope) ?? [];
        list.push(...gapEntry.missing);
        gapsByScope.set(gapEntry.scope, list);
      }

      if (!res.ok && !res.skipped && res.error) {
        const cleanErr = sanitizeReason(res.error) ?? 'sync_failed';
        for (const sc of meta.scope ? [meta.scope] : replica.scopes()) {
          if (context.canSyncScope && !context.canSyncScope(res.peerDeviceId, sc)) continue;
          errorByScope.set(sc, cleanErr);
        }
      }

      if (!res.skipped) {
        syncCallCounter += 1;
        const hint = tracker.getServiceHint('folio', res.peerDeviceId);
        tracker.recordTraffic({
          callId: `folio-sync-${syncCallCounter}`,
          operation: 'folio.sync',
          sourceDevice: network.self.deviceId,
          targetDevice: res.peerDeviceId,
          transport: hint?.transport ?? 'unknown',
          status: res.ok ? 'completed' : 'failed',
          reason: res.ok
            ? res.gaps.length > 0
              ? 'partial_gaps'
              : (meta.trigger ?? 'synced')
            : sanitizeReason(res.error) ?? 'sync_failed',
          durationMs,
          startedAt,
          detail: {
            pulledOps: res.pulledOps,
            pushedOps: res.pushedOps,
            gaps: res.gaps.length,
            ...(meta.scope ? { scope: meta.scope } : {}),
            ...(meta.trigger ? { trigger: meta.trigger } : {}),
          },
        });
      }
    }

    const touchedScopes = new Set<string>([
      ...syncedScopes,
      ...gapsByScope.keys(),
      ...errorByScope.keys(),
    ]);
    if (meta.scope) touchedScopes.add(meta.scope);

    let anySucceeded = false;
    for (const scope of touchedScopes) {
      const prev = scopeRecords.get(scope);
      const gaps = gapsByScope.get(scope) ?? [];
      const synced = syncedScopes.has(scope);
      const err = synced ? undefined : errorByScope.get(scope);

      let nextState: SwarmSyncScopeState;
      let nextReason: string | undefined;
      let nextLastSyncedAt = prev?.lastSyncedAt;

      if (err) {
        nextState = 'error';
        nextReason = err;
      } else if (gaps.length > 0) {
        nextState = 'stale';
        nextReason = `missing ${countGapEntries(gaps)} entries`;
      } else if (synced) {
        nextState = 'synced';
        nextLastSyncedAt = finishedAt;
        dirtyKeysByScope.delete(scope);
        anySucceeded = true;
      } else {
        nextState = prev?.state ?? 'pending';
        nextReason = prev?.reason;
      }

      const record: PersistedScopeSyncRecord = {
        scope,
        state: nextState,
        ...(nextLastSyncedAt !== undefined ? { lastSyncedAt: nextLastSyncedAt } : {}),
        ...(nextReason ? { reason: nextReason } : {}),
        gaps,
        updatedAt: finishedAt,
      };
      scopeRecords.set(scope, record);
      store.saveScopeRecord(record);
    }

    if (anySucceeded || (summary.peersAttempted > 0 && summary.peersSucceeded > 0)) {
      lastSyncedAt = finishedAt;
      store.saveLastSyncedAt(finishedAt);
    }
  }

  async function getHostedStatus(signal?: AbortSignal): Promise<HostedSpaceStatus | null> {
    assertNotFencedOrClosed();
    if (!hostedAdapter) return null;
    return await hostedAdapter.getStatus(combineSignal(signal));
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    clearHostedDebounceTimer(true);
    pausedDirtyHostedScopes.clear();
    fenceAbort.abort('closed');
    backgroundAbort.abort('closed');
    hostedAdapter?.zeroize?.();
    unsubIdentity();
    unsubObserve();
    tracker.clear();
    unsubReplica();
    policyListeners.clear();
    activeSyncTokens.clear();
    await policyMutationQueue.catch(() => {});
    await hostedOpQueue.catch(() => {});
    if (!options.store) store.close();
  }

  // If hosted was already explicitly enabled & confirmed before restart (and not paused), schedule initial sync.
  // When disabled or paused, zero requests and zero timers are created.
  if (canRunAutoHostedSync()) {
    scheduleHostedSync(undefined, true);
  }

  return {
    handle,
    getPolicy: () => ({ ...policy }),
    onPolicyChange(listener) {
      if (closed || fencedReason) return () => {};
      policyListeners.add(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        policyListeners.delete(listener);
      };
    },
    beginSync,
    recordReplicaProgress(event) {
      if (!closed && !fencedReason) tracker.recordReplicaProgress(event);
    },
    recordSyncResult,
    recordTraffic: (entry) => {
      if (!closed && !fencedReason) tracker.recordTraffic(entry);
    },
    getHostedStatus,
    pushHosted,
    restoreFromHosted,
    syncHosted,
    close,
  };
}

export class SwarmMonitor extends EffectContext.Service<SwarmMonitor, SwarmMonitorFeature>()(
  '@yuriai/gateway/SwarmMonitor',
) {}

export function createMonitorScoped(
  context: CreateMonitorContext,
  options?: MonitorOptions,
): Effect.Effect<SwarmMonitorFeature, Error, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: () => createMonitor(context, options),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
    (feature) => Effect.promise(() => Promise.resolve(feature.close())),
  );
}

export function SwarmMonitorLayer(
  context: CreateMonitorContext,
  options?: MonitorOptions,
): Layer.Layer<SwarmMonitor, Error> {
  return Layer.effect(SwarmMonitor, createMonitorScoped(context, options));
}
