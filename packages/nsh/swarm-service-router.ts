import {
  isSwarmError,
  SwarmError,
  type SwarmCatalogCollection,
  type SwarmCatalogPageRequest,
  type SwarmCatalogPageResponse,
  type SwarmCatalogSessionRow,
  type SwarmCommandReceipt,
  type SwarmCommandStatus,
  type SwarmIdentity,
  type SwarmNetworkEnvironment,
  type SwarmRoute,
  type SwarmScopeVectors,
} from './swarm-types';
import { executeWithFailover, filterEligibleOffers, rankSwarmRoutes } from './swarm-selector';
import {
  canAdoptCatalogSnapshot,
  mergeScopeVectors,
  type ScopeMissingRange,
} from './swarm-vector';

export type SwarmStorageAdapter = Readonly<{
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem?(key: string): Promise<void>;
  keys?(): readonly string[];
}>;

export type SwarmServiceRequest = Readonly<{
  service: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
  headers?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}>;

export type SwarmServiceResponse<T = unknown> = Readonly<{
  status: number;
  headers: Readonly<Record<string, string>>;
  body: T;
}>;

export type SwarmStreamCallbacks = Readonly<{
  onReady: (route: SwarmRoute) => void;
  onEvent: (frame: { type: string; data: Record<string, unknown> }) => void;
  onClosed?: (reason?: string) => void;
}>;

export type SwarmOpenStreamHandle = Readonly<{
  close(): void;
}>;

export type SwarmRouterTransport = Readonly<{
  now?: () => number;
  identity: () => SwarmIdentity | null;
  networkEnvironment: () => SwarmNetworkEnvironment;
  listRoutes: (service: string) => readonly SwarmRoute[];
  request: <T = unknown>(route: SwarmRoute, req: SwarmServiceRequest) => Promise<SwarmServiceResponse<T>>;
  openStream: (route: SwarmRoute, req: SwarmServiceRequest, callbacks: SwarmStreamCallbacks) => SwarmOpenStreamHandle;
  verifyAuthority: () => Promise<Readonly<{ valid: boolean; membershipEpoch?: number; reason?: string }>>;
}>;

export type SwarmSessionStreamTarget = Readonly<{
  sid: string;
  targetInstanceId: string;
  targetDeviceId: string;
  writerEpoch: number;
  afterEvent: number;
}>;

export type SwarmSessionStreamHandle = Readonly<{
  sid: string;
  targetInstanceId: string;
  state: () => 'connecting' | 'live' | 'suspended' | 'closed' | 'revoked';
  lastEventSeq: () => number;
  close(): void;
}>;

export type SwarmCatalogQueryResult<TItem = SwarmCatalogSessionRow> = Readonly<{
  collection: SwarmCatalogCollection;
  items: readonly TItem[];
  nextAnchor?: string;
  servedBy: string | null;
  coverage: SwarmScopeVectors;
  complete: boolean;
  missingScopes: readonly string[];
  fromCache: boolean;
  offline: boolean;
  preserved?: boolean;
  gaps?: readonly ScopeMissingRange[];
  updatedAt: number;
}>;

export type SwarmCatalogSwitchResult = Readonly<{
  switched: boolean;
  preserved: boolean;
  servingInstance: string | null;
  reason?: string;
  missingScopes: readonly string[];
  gaps: readonly ScopeMissingRange[];
}>;

export type SwarmCatalogState = Readonly<{
  connected: boolean;
  offline: boolean;
  activeCatalogInstances: Readonly<Record<string, string>>;
  seenCoverage: SwarmScopeVectors;
  missingScopes: readonly string[];
  lastUpdatedAt: number;
  lastError: string | null;
}>;

export type SubmitSessionCommandInput = Readonly<{
  sid?: string;
  projectId?: string;
  commandId: string;
  targetInstanceId: string;
  targetDeviceId: string;
  writerEpoch?: number;
  kind: string;
  inputId?: string;
  pendingId?: string;
  expectedRevision?: number;
  body: Record<string, unknown>;
}>;

export type SwarmCatalogCollectionRequest = Readonly<{
  collection: SwarmCatalogCollection;
  filter?: Readonly<Record<string, unknown>>;
  limit?: number;
  maxPages?: number;
  minimumCoverage?: SwarmScopeVectors;
}>;

export type SwarmServiceRouter = Readonly<{
  hydrate: () => Promise<void>;
  state: () => SwarmCatalogState;
  getCachedPage: (collection: SwarmCatalogCollection) => { items: readonly SwarmCatalogSessionRow[]; updatedAt: number; nextAnchor?: string };
  queryCatalogPage: (req: SwarmCatalogPageRequest) => Promise<SwarmCatalogQueryResult<SwarmCatalogSessionRow>>;
  queryCatalogCollection: (req: SwarmCatalogCollectionRequest) => Promise<SwarmCatalogQueryResult<SwarmCatalogSessionRow>>;
  switchCatalogNode: (options?: { collection?: SwarmCatalogCollection; scope?: string }) => Promise<SwarmCatalogSwitchResult>;
  openSessionStream: (
    target: SwarmSessionStreamTarget,
    callbacks: { onEvent: (frame: { type: string; data: Record<string, unknown> }) => void; onClosed?: (reason?: string) => void },
  ) => SwarmSessionStreamHandle;
  submitSessionCommand: (input: SubmitSessionCommandInput) => Promise<SwarmCommandReceipt>;
  pendingCommands: () => readonly SwarmCommandReceipt[];
  reconcilePendingCommands: () => Promise<ReadonlyArray<{ commandId: string; status: SwarmCommandStatus; targetInstanceId: string }>>;
  onBackground: () => void;
  onForeground: () => Promise<Readonly<{ authorized: boolean; reason?: string; resumedStreams: number }>>;
  onNetworkChange: (env: SwarmNetworkEnvironment) => void;
  retireIdentity: (identity: SwarmIdentity) => Promise<void>;
  close: () => void;
}>;

type PersistedLightState = {
  version: 2;
  issuerId: string;
  accountId: string;
  networkId: string;
  appId: string;
  deviceId: string;
  instanceId: string;
  seenCoverage: Record<string, Record<string, number>>;
  pages: Partial<Record<SwarmCatalogCollection, { items: SwarmCatalogSessionRow[]; nextAnchor?: string; updatedAt: number }>>;
  pendingCommands: SwarmCommandReceipt[];
};

const STORAGE_PREFIX = 'yuri.swarm.light.v2:';
const MAX_CACHED_ITEMS_PER_COLLECTION = 10_000;
const DEFAULT_CATALOG_PAGE_LIMIT = 100;

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalStringify).join(',') + ']';
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalStringify(obj[k])).join(',') + '}';
}

function stableDigest(value: unknown): string {
  const input = canonicalStringify(value);
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ ((i & 0xff) + 1);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function accountStorageKey(identity: SwarmIdentity): string {
  return (
    STORAGE_PREFIX +
    [
      identity.issuerId,
      identity.accountId,
      identity.networkId,
      identity.appId,
      identity.deviceId,
      identity.instanceId,
    ]
      .map(part => encodeURIComponent(part))
      .join(':')
  );
}

function sameFullIdentity(a: SwarmIdentity, b: Partial<PersistedLightState>): boolean {
  return (
    b.version === 2 &&
    b.issuerId === a.issuerId &&
    b.accountId === a.accountId &&
    b.networkId === a.networkId &&
    b.appId === a.appId &&
    b.deviceId === a.deviceId &&
    b.instanceId === a.instanceId
  );
}

function normalizeServingInstance(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (typeof obj.gatewayId === 'string' && obj.gatewayId.length > 0) return obj.gatewayId;
    if (typeof obj.instanceId === 'string' && obj.instanceId.length > 0) return obj.instanceId;
  }
  return fallback;
}

function toMutableCoverage(coverage: SwarmScopeVectors): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const [scope, vec] of Object.entries(coverage)) {
    out[scope] = { ...vec };
  }
  return out;
}

export function createSwarmServiceRouter(options: {
  transport: SwarmRouterTransport;
  storage?: SwarmStorageAdapter;
  onStateChange?: (state: SwarmCatalogState) => void;
}): SwarmServiceRouter {
  const { transport, storage, onStateChange } = options;
  const now = () => (transport.now ? transport.now() : Date.now());

  let loadedAccountKey: string | null = null;
  let seenCoverage: SwarmScopeVectors = {};
  const cachedPages = new Map<SwarmCatalogCollection, { items: SwarmCatalogSessionRow[]; nextAnchor?: string; updatedAt: number }>();
  const activeCatalogInstances = new Map<string, string>();
  const pendingCommandMap = new Map<string, SwarmCommandReceipt>();

  let connected = false;
  let offline = false;
  let missingScopes: readonly string[] = [];
  let lastUpdatedAt = 0;
  let lastError: string | null = null;
  let latestEnv: SwarmNetworkEnvironment | null = null;

  type LiveSessionEntry = {
    generation: number;
    target: SwarmSessionStreamTarget;
    callbacks: { onEvent: (frame: { type: string; data: Record<string, unknown> }) => void; onClosed?: (reason?: string) => void };
    state: 'connecting' | 'live' | 'suspended' | 'closed' | 'revoked';
    lastEventSeq: number;
    handle: SwarmOpenStreamHandle | null;
  };
  const activeSessions = new Set<LiveSessionEntry>();

  const currentEnv = (): SwarmNetworkEnvironment => latestEnv ?? transport.networkEnvironment();

  const snapshotState = (): SwarmCatalogState => ({
    connected,
    offline,
    activeCatalogInstances: Object.fromEntries(activeCatalogInstances.entries()),
    seenCoverage,
    missingScopes,
    lastUpdatedAt,
    lastError,
  });

  const emitState = () => {
    onStateChange?.(snapshotState());
  };

  function resetInMemoryState() {
    seenCoverage = {};
    cachedPages.clear();
    activeCatalogInstances.clear();
    pendingCommandMap.clear();
    connected = false;
    offline = false;
    missingScopes = [];
    lastUpdatedAt = 0;
    lastError = null;
  }

  async function persist(): Promise<void> {
    if (!storage) return;
    const identity = transport.identity();
    if (!identity) return;
    const key = accountStorageKey(identity);
    const pages: PersistedLightState['pages'] = {};
    for (const [collection, entry] of cachedPages.entries()) {
      pages[collection] = {
        items: entry.items.slice(0, MAX_CACHED_ITEMS_PER_COLLECTION),
        ...(entry.nextAnchor ? { nextAnchor: entry.nextAnchor } : {}),
        updatedAt: entry.updatedAt,
      };
    }
    const payload: PersistedLightState = {
      version: 2,
      issuerId: identity.issuerId,
      accountId: identity.accountId,
      networkId: identity.networkId,
      appId: identity.appId,
      deviceId: identity.deviceId,
      instanceId: identity.instanceId,
      seenCoverage: toMutableCoverage(seenCoverage),
      pages,
      pendingCommands: [...pendingCommandMap.values()],
    };
    await storage.setItem(key, JSON.stringify(payload));
  }

  async function ensureAccountContext(): Promise<SwarmIdentity | null> {
    const identity = transport.identity();
    if (!identity) {
      if (loadedAccountKey !== null) {
        closeAllSessions('signed_out', 'closed');
        loadedAccountKey = null;
        resetInMemoryState();
        emitState();
      }
      return null;
    }
    const key = accountStorageKey(identity);
    if (loadedAccountKey !== key) {
      if (loadedAccountKey !== null) {
        closeAllSessions('identity_changed', 'closed');
      }
      loadedAccountKey = key;
      resetInMemoryState();
      if (storage) {
        const raw = await storage.getItem(key);
        // Guard against identity change or retirement while storage read was in flight.
        const latest = transport.identity();
        if (loadedAccountKey !== key || !latest || accountStorageKey(latest) !== key) {
          return latest;
        }
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as Partial<PersistedLightState>;
            if (sameFullIdentity(identity, parsed)) {
              if (parsed.seenCoverage && typeof parsed.seenCoverage === 'object') {
                seenCoverage = parsed.seenCoverage;
              }
              if (parsed.pages && typeof parsed.pages === 'object') {
                for (const [col, page] of Object.entries(parsed.pages)) {
                  if (page && Array.isArray(page.items)) {
                    cachedPages.set(col as SwarmCatalogCollection, {
                      items: page.items,
                      nextAnchor: page.nextAnchor,
                      updatedAt: typeof page.updatedAt === 'number' ? page.updatedAt : 0,
                    });
                    if (typeof page.updatedAt === 'number' && page.updatedAt > lastUpdatedAt) {
                      lastUpdatedAt = page.updatedAt;
                    }
                  }
                }
              }
              if (Array.isArray(parsed.pendingCommands)) {
                for (const receipt of parsed.pendingCommands) {
                  if (receipt && typeof receipt.commandId === 'string') {
                    pendingCommandMap.set(receipt.commandId, receipt);
                  }
                }
              }
            }
          } catch {
            // Corrupt cache is ignored; never fabricate data.
          }
        }
      }
      emitState();
    }
    return identity;
  }

  function closeAllSessions(reason: string, nextState: 'suspended' | 'closed' | 'revoked') {
    for (const entry of activeSessions) {
      entry.generation++;
      entry.handle?.close();
      entry.handle = null;
      entry.state = nextState;
      if (nextState !== 'suspended') {
        entry.callbacks.onClosed?.(reason);
      }
    }
    if (nextState !== 'suspended') {
      activeSessions.clear();
    }
  }

  function connectSessionEntry(entry: LiveSessionEntry) {
    const routes = transport.listRoutes('session');
    const filtered = filterEligibleOffers(
      routes.map(r => r.offer),
      {
        service: 'session',
        now: now(),
        targetInstanceId: entry.target.targetInstanceId,
        targetDeviceId: entry.target.targetDeviceId,
      },
    );
    const readyOffers = new Set(filtered.ready);
    const candidateRoutes = routes.filter(r => readyOffers.has(r.offer));
    const ranked = rankSwarmRoutes(candidateRoutes, {
      now: now(),
      env: currentEnv(),
      affinityInstanceId: entry.target.targetInstanceId,
    });
    const chosen = ranked[0];
    if (!chosen) {
      entry.state = 'suspended';
      return false;
    }
    entry.state = 'connecting';
    const generation = ++entry.generation;
    const handle = transport.openStream(
      chosen,
      {
        service: 'session',
        method: 'GET',
        path: `/watch?sid=${encodeURIComponent(entry.target.sid)}&writerEpoch=${entry.target.writerEpoch}&afterEvent=${entry.lastEventSeq}`,
      },
      {
        onReady() {
          if (entry.generation !== generation) return;
          entry.state = 'live';
        },
        onEvent(frame) {
          if (entry.generation !== generation || (frame.data.sid && frame.data.sid !== entry.target.sid)) return;
          if (frame.type !== 'epoch_changed' && typeof frame.data.writerEpoch === 'number' && frame.data.writerEpoch !== entry.target.writerEpoch) return;
          const seq = frame.data.seq;
          if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq > entry.lastEventSeq) {
            entry.lastEventSeq = seq;
          }
          entry.callbacks.onEvent(frame);
        },
        onClosed(reason) {
          if (entry.generation !== generation) return;
          entry.generation++;
          if (reason === 'revoked' || reason === 'denied') {
            entry.state = 'revoked';
            entry.handle = null;
            activeSessions.delete(entry);
          } else {
            entry.state = 'suspended';
            entry.handle = null;
          }
          entry.callbacks.onClosed?.(reason);
        },
      },
    );
    if (entry.generation !== generation) { handle.close(); return false; }
    entry.handle = handle;
    return true;
  }

  function selectCatalogRoutes(
    collection: SwarmCatalogCollection,
    requiredCoverage?: SwarmScopeVectors,
    affinityOverride?: string,
  ) {
    const routes = transport.listRoutes('catalog');
    const minCoverage = requiredCoverage ?? seenCoverage;
    const filtered = filterEligibleOffers(
      routes.map(r => r.offer),
      {
        service: 'catalog',
        now: now(),
        requiredMajor: 1,
        requireMirrorReady: true,
        minimumCoverage: Object.keys(minCoverage).length > 0 ? minCoverage : undefined,
      },
    );
    const readyOffers = new Set(filtered.ready);
    const readyRoutes = rankSwarmRoutes(
      routes.filter(r => readyOffers.has(r.offer)),
      {
        now: now(),
        env: currentEnv(),
        affinityInstanceId: affinityOverride ?? activeCatalogInstances.get(collection),
      },
    );
    return { readyRoutes, catchingUp: filtered.catchingUp };
  }

  function catalogRowKey(collection: SwarmCatalogCollection, row: unknown, index: number): string {
    if (row && typeof row === 'object') {
      const rec = row as Record<string, unknown>;
      if (collection === 'projects') {
        if (typeof rec.projectId === 'string' && rec.projectId.length > 0) return `p:${rec.projectId}`;
        if (typeof rec.anchor === 'string' && rec.anchor.length > 0) return `a:${rec.anchor}`;
      } else {
        if (typeof rec.sid === 'string' && rec.sid.length > 0) return `s:${rec.sid}`;
        if (typeof rec.anchor === 'string' && rec.anchor.length > 0) return `a:${rec.anchor}`;
      }
    }
    return `idx:${index}`;
  }

  function mergePageItems(
    collection: SwarmCatalogCollection,
    existing: readonly SwarmCatalogSessionRow[],
    incoming: readonly SwarmCatalogSessionRow[],
    append: boolean,
  ): SwarmCatalogSessionRow[] {
    if (!append) return [...incoming];
    const byKey = new Map<string, SwarmCatalogSessionRow>();
    for (let i = 0; i < existing.length; i++) {
      const row = existing[i]!;
      byKey.set(catalogRowKey(collection, row, i), row);
    }
    for (let i = 0; i < incoming.length; i++) {
      const row = incoming[i]!;
      byKey.set(catalogRowKey(collection, row, existing.length + i), row);
    }
    return [...byKey.values()];
  }

  type CatalogPageAttemptResult =
    | Readonly<{
        ok: true;
        route: SwarmRoute;
        payload: SwarmCatalogPageResponse<SwarmCatalogSessionRow>;
        decision: ReturnType<typeof canAdoptCatalogSnapshot>;
      }>
    | Readonly<{
        ok: false;
        offline: boolean;
        reason: string;
        missingScopes: readonly string[];
        gaps?: readonly ScopeMissingRange[];
      }>;

  async function requestCatalogPageFromRoutes(
    readyRoutes: readonly SwarmRoute[],
    reqBody: Record<string, unknown>,
    minCoverage: SwarmScopeVectors,
  ): Promise<CatalogPageAttemptResult> {
    let lastRejected: {
      reason: string;
      missingScopes: readonly string[];
      gaps?: readonly ScopeMissingRange[];
    } | null = null;
    let lastTransportError: string | null = null;

    for (const route of readyRoutes) {
      let response: SwarmServiceResponse<SwarmCatalogPageResponse<SwarmCatalogSessionRow>>;
      try {
        response = await transport.request<SwarmCatalogPageResponse<SwarmCatalogSessionRow>>(route, {
          service: 'catalog',
          method: 'POST',
          path: '/page',
          body: reqBody,
        });
      } catch (error) {
        if (isSwarmError(error)) {
          if (error.code === 'transportFailedBeforeDispatch') {
            lastTransportError = error.code;
            continue;
          }
          throw error;
        }
        throw error;
      }

      if (response.status === 401 || response.status === 403) {
        throw new SwarmError('denied', `Catalog denied (${response.status})`);
      }
      if (response.status === 503) {
        lastTransportError = 'unavailable';
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        throw new SwarmError('unavailable', `Catalog HTTP ${response.status}`);
      }

      const payload = response.body;
      const decision = canAdoptCatalogSnapshot({
        candidateCoverage: payload?.coverage,
        seenCoverage: minCoverage,
        revoked: false,
      });
      if (!decision.adopt) {
        lastRejected = {
          reason: decision.reason,
          missingScopes: decision.missingScopes,
          gaps: decision.gaps,
        };
        continue;
      }

      const respMissing = Array.isArray(payload?.missingScopes)
        ? payload.missingScopes.filter((s): s is string => typeof s === 'string' && s.length > 0)
        : [];
      const isPreserved = payload?.data?.preserved === true;
      const isIncomplete = payload?.complete !== true || respMissing.length > 0 || isPreserved || !Array.isArray(payload?.data?.items);
      if (isIncomplete) {
        lastRejected = {
          reason: isPreserved ? 'preserved_incomplete' : 'incomplete_snapshot',
          missingScopes: respMissing,
        };
        continue;
      }

      return { ok: true, route, payload, decision };
    }

    if (lastRejected) {
      return {
        ok: false,
        offline: false,
        reason: lastRejected.reason,
        missingScopes: lastRejected.missingScopes,
        gaps: lastRejected.gaps,
      };
    }

    return {
      ok: false,
      offline: true,
      reason: lastTransportError ?? 'unavailable',
      missingScopes: Object.keys(minCoverage),
    };
  }

  function buildPreservedCacheResult(
    collection: SwarmCatalogCollection,
    cached: { items: SwarmCatalogSessionRow[]; nextAnchor?: string; updatedAt: number },
    input: {
      offline: boolean;
      reason: string;
      missingScopes: readonly string[];
      gaps?: readonly ScopeMissingRange[];
    },
  ): SwarmCatalogQueryResult<SwarmCatalogSessionRow> {
    if (input.offline) {
      connected = false;
      offline = true;
    } else {
      offline = false;
    }
    missingScopes = input.missingScopes;
    lastError = input.reason;
    emitState();
    return {
      collection,
      items: cached.items,
      nextAnchor: cached.nextAnchor,
      servedBy: input.offline ? null : (activeCatalogInstances.get(collection) ?? null),
      coverage: seenCoverage,
      complete: false,
      missingScopes: input.missingScopes,
      fromCache: true,
      offline: input.offline,
      preserved: true,
      ...(input.gaps ? { gaps: input.gaps } : {}),
      updatedAt: cached.updatedAt,
    };
  }

  async function queryCatalogPage(req: SwarmCatalogPageRequest, switchFrom?: string): Promise<SwarmCatalogQueryResult<SwarmCatalogSessionRow>> {
    const startIdentity = await ensureAccountContext();
    const startKey = startIdentity ? accountStorageKey(startIdentity) : null;
    const collection = req.collection;
    const cached = cachedPages.get(collection) ?? { items: [], updatedAt: 0 };
    const requiredCoverage = req.minimumCoverage ? mergeScopeVectors(seenCoverage, req.minimumCoverage) : seenCoverage;
    const { readyRoutes, catchingUp } = selectCatalogRoutes(collection, requiredCoverage);
    const retainCurrent = !!switchFrom && connected && readyRoutes.some(route => route.offer.instanceId === switchFrom);

    if (readyRoutes.length === 0) {
      const seenScopeKeys = Object.keys(requiredCoverage);
      if (catchingUp.length > 0) {
        const bestGap = catchingUp[0]!;
        connected = false;
        return buildPreservedCacheResult(collection, cached, {
          offline: false,
          reason: bestGap.comparable ? 'behind_coverage' : 'incomparable_coverage',
          missingScopes: bestGap.missingScopes,
          gaps: bestGap.gaps,
        });
      }
      return buildPreservedCacheResult(collection, cached, {
        offline: true,
        reason: 'unavailable',
        missingScopes: seenScopeKeys,
      });
    }

    try {
      const reqBody: Record<string, unknown> = {
        collection,
        ...(req.filter ? { filter: req.filter } : {}),
        ...(req.afterAnchor ? { afterAnchor: req.afterAnchor } : {}),
        ...(req.limit !== undefined ? { limit: req.limit } : {}),
        ...(Object.keys(requiredCoverage).length > 0 ? { minimumCoverage: requiredCoverage } : {}),
      };
      const candidates = switchFrom ? readyRoutes.filter(route => route.offer.instanceId !== switchFrom) : readyRoutes;
      const attempt = await requestCatalogPageFromRoutes(candidates, reqBody, requiredCoverage);
      if (!attempt.ok) {
        return buildPreservedCacheResult(collection, cached, retainCurrent && attempt.offline
          ? { ...attempt, offline: false, missingScopes: [] } : attempt);
      }

      // Guard against identity change / retirement while request was in flight.
      const latestIdentity = transport.identity();
      const latestKey = latestIdentity ? accountStorageKey(latestIdentity) : null;
      if (startKey !== null && (loadedAccountKey !== startKey || latestKey !== startKey)) {
        return {
          collection,
          items: [],
          servedBy: null,
          coverage: {},
          complete: false,
          missingScopes: [],
          fromCache: true,
          offline: false,
          preserved: true,
          updatedAt: 0,
        };
      }

      const incoming = attempt.payload.data.items ?? [];
      const nextAnchor =
        typeof attempt.payload.data.nextAnchor === 'string' && attempt.payload.data.nextAnchor.trim().length > 0
          ? attempt.payload.data.nextAnchor.trim()
          : undefined;
      // Preserve cached tail pages if this is only the first page of a multi-page response.
      const appendOrPreserve = Boolean(req.afterAnchor) || Boolean(nextAnchor);
      const mergedItems = mergePageItems(collection, cached.items, incoming, appendOrPreserve);
      const updatedAt = now();

      const servedBy = normalizeServingInstance(attempt.payload.servingInstance, attempt.route.offer.instanceId);
      if (switchFrom && servedBy === switchFrom) {
        return buildPreservedCacheResult(collection, cached, { offline: !retainCurrent, reason: 'no_alternative', missingScopes: [] });
      }
      seenCoverage = mergeScopeVectors(seenCoverage, attempt.payload.coverage);
      activeCatalogInstances.set(collection, servedBy);
      cachedPages.set(collection, {
        items: mergedItems,
        nextAnchor,
        updatedAt,
      });
      connected = true;
      offline = false;
      missingScopes = [];
      lastUpdatedAt = updatedAt;
      lastError = null;
      await persist();
      emitState();

      return {
        collection,
        items: req.afterAnchor ? incoming : mergedItems,
        ...(nextAnchor ? { nextAnchor } : {}),
        servedBy,
        coverage: seenCoverage,
        complete: true,
        missingScopes: [],
        fromCache: false,
        offline: false,
        updatedAt,
      };
    } catch (error) {
      if (isSwarmError(error) && (error.code === 'revoked' || error.code === 'denied')) {
        const identity = transport.identity();
        if (error.code === 'revoked' && identity) {
          await retireIdentity(identity);
        }
        throw error;
      }
      return buildPreservedCacheResult(collection, cached, {
        offline: !retainCurrent,
        reason: isSwarmError(error) ? error.code : (error instanceof Error ? error.message : 'unavailable'),
        missingScopes: retainCurrent ? [] : Object.keys(requiredCoverage),
      });
    }
  }

  async function queryCatalogCollection(
    req: SwarmCatalogCollectionRequest,
  ): Promise<SwarmCatalogQueryResult<SwarmCatalogSessionRow>> {
    const startIdentity = await ensureAccountContext();
    const startKey = startIdentity ? accountStorageKey(startIdentity) : null;
    const collection = req.collection;
    const cached = cachedPages.get(collection) ?? { items: [], updatedAt: 0 };
    const baseRequiredCoverage = req.minimumCoverage ? mergeScopeVectors(seenCoverage, req.minimumCoverage) : seenCoverage;
    const limit = Math.max(1, Math.floor(req.limit ?? DEFAULT_CATALOG_PAGE_LIMIT));
    const maxPages = Math.max(1, Math.floor(req.maxPages ?? Infinity));

    const stagedByKey = new Map<string, SwarmCatalogSessionRow>();
    const seenAnchors = new Set<string>();
    let afterAnchor: string | undefined;
    let stagedCoverage: SwarmScopeVectors = baseRequiredCoverage;
    let preferredInstance = activeCatalogInstances.get(collection);
    let servedBy: string | null = null;
    let paginationComplete = false;
    let abortReason: string | null = null;
    let rowCounter = 0;

    try {
      for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
        const { readyRoutes, catchingUp } = selectCatalogRoutes(collection, stagedCoverage, preferredInstance);
        if (readyRoutes.length === 0) {
          if (catchingUp.length > 0) {
            const bestGap = catchingUp[0]!;
            connected = false;
            return buildPreservedCacheResult(collection, cached, {
              offline: false,
              reason: bestGap.comparable ? 'behind_coverage' : 'incomparable_coverage',
              missingScopes: bestGap.missingScopes,
              gaps: bestGap.gaps,
            });
          }
          return buildPreservedCacheResult(collection, cached, {
            offline: true,
            reason: 'unavailable',
            missingScopes: Object.keys(stagedCoverage),
          });
        }

        const reqBody: Record<string, unknown> = {
          collection,
          limit,
          ...(req.filter ? { filter: req.filter } : {}),
          ...(afterAnchor ? { afterAnchor } : {}),
          ...(Object.keys(stagedCoverage).length > 0 ? { minimumCoverage: stagedCoverage } : {}),
        };
        const attempt = await requestCatalogPageFromRoutes(readyRoutes, reqBody, stagedCoverage);
        if (!attempt.ok) {
          return buildPreservedCacheResult(collection, cached, attempt);
        }

        const incoming = attempt.payload.data.items ?? [];
        for (const row of incoming) {
          stagedByKey.set(catalogRowKey(collection, row, rowCounter++), row);
        }
        stagedCoverage = attempt.decision.mergedCoverage ?? mergeScopeVectors(stagedCoverage, attempt.payload.coverage);
        servedBy = normalizeServingInstance(attempt.payload.servingInstance, attempt.route.offer.instanceId);
        preferredInstance = servedBy;

        const nextAnchor =
          typeof attempt.payload.data.nextAnchor === 'string' && attempt.payload.data.nextAnchor.trim().length > 0
            ? attempt.payload.data.nextAnchor.trim()
            : '';

        if (!nextAnchor) {
          paginationComplete = true;
          break;
        }
        if (seenAnchors.has(nextAnchor) || nextAnchor === afterAnchor) {
          abortReason = 'cursor_loop';
          break;
        }
        if (incoming.length === 0) {
          abortReason = 'cursor_stalled';
          break;
        }
        seenAnchors.add(nextAnchor);
        afterAnchor = nextAnchor;
      }

      if (!paginationComplete) {
        const reason = abortReason ?? 'truncated';
        return buildPreservedCacheResult(collection, cached, {
          offline: false,
          reason,
          missingScopes: [`${collection}:${reason}`],
        });
      }

      // Guard against identity change / retirement while multi-page fetch was in flight.
      const latestIdentity = transport.identity();
      const latestKey = latestIdentity ? accountStorageKey(latestIdentity) : null;
      if (startKey !== null && (loadedAccountKey !== startKey || latestKey !== startKey)) {
        return {
          collection,
          items: [],
          servedBy: null,
          coverage: {},
          complete: false,
          missingScopes: [],
          fromCache: true,
          offline: false,
          preserved: true,
          updatedAt: 0,
        };
      }

      const finalItems = [...stagedByKey.values()];
      const updatedAt = now();
      // Concurrent collections may have advanced other scopes while this one was paging.
      seenCoverage = mergeScopeVectors(seenCoverage, stagedCoverage);
      if (servedBy) {
        activeCatalogInstances.set(collection, servedBy);
      }
      cachedPages.set(collection, {
        items: finalItems,
        updatedAt,
      });
      connected = true;
      offline = false;
      missingScopes = [];
      lastUpdatedAt = updatedAt;
      lastError = null;
      await persist();
      emitState();

      return {
        collection,
        items: finalItems,
        servedBy,
        coverage: seenCoverage,
        complete: true,
        missingScopes: [],
        fromCache: false,
        offline: false,
        updatedAt,
      };
    } catch (error) {
      if (isSwarmError(error) && (error.code === 'revoked' || error.code === 'denied')) {
        const identity = transport.identity();
        if (error.code === 'revoked' && identity) {
          await retireIdentity(identity);
        }
        throw error;
      }
      return buildPreservedCacheResult(collection, cached, {
        offline: true,
        reason: isSwarmError(error) ? error.code : (error instanceof Error ? error.message : 'unavailable'),
        missingScopes: Object.keys(baseRequiredCoverage),
      });
    }
  }

  async function switchCatalogNode(options?: { collection?: SwarmCatalogCollection; scope?: string }): Promise<SwarmCatalogSwitchResult> {
    await ensureAccountContext();
    const collection = options?.collection ?? 'sessions';
    const previous = activeCatalogInstances.get(collection);
    const eligible = selectCatalogRoutes(collection, seenCoverage);
    const readyRoutes = eligible.readyRoutes.filter(route => route.offer.instanceId !== previous);
    const catchingUp = eligible.catchingUp.filter(item => item.offer.instanceId !== previous);

    if (readyRoutes.length === 0) {
      if (catchingUp.length > 0) {
        const best = catchingUp[0]!;
        const reason = !best.comparable
          ? 'incomparable_coverage'
          : best.missingScopes.length > 0
            ? 'missing_scopes'
            : 'behind_coverage';
        lastError = reason;
        missingScopes = best.missingScopes;
        emitState();
        return {
          switched: false,
          preserved: true,
          servingInstance: activeCatalogInstances.get(collection) ?? null,
          reason,
          missingScopes: best.missingScopes,
          gaps: best.gaps,
        };
      }
      if (eligible.readyRoutes.length) return { switched: false, preserved: true, servingInstance: previous ?? null,
        reason: 'no_alternative', missingScopes: [], gaps: [] };
      connected = false;
      offline = true;
      lastError = 'unavailable';
      missingScopes = Object.keys(seenCoverage);
      emitState();
      return {
        switched: false,
        preserved: true,
        servingInstance: null,
        reason: 'unavailable',
        missingScopes,
        gaps: [],
      };
    }

    const page = await queryCatalogPage({ collection, minimumCoverage: seenCoverage }, previous);
    if (page.fromCache || !page.servedBy) {
      return {
        switched: false,
        preserved: true,
        servingInstance: activeCatalogInstances.get(collection) ?? null,
        reason: lastError ?? 'unavailable',
        missingScopes: page.missingScopes,
        gaps: page.gaps ?? [],
      };
    }

    return {
      switched: true,
      preserved: false,
      servingInstance: page.servedBy,
      missingScopes: page.missingScopes,
      gaps: [],
    };
  }

  function openSessionStream(
    target: SwarmSessionStreamTarget,
    callbacks: { onEvent: (frame: { type: string; data: Record<string, unknown> }) => void; onClosed?: (reason?: string) => void },
  ): SwarmSessionStreamHandle {
    const entry: LiveSessionEntry = {
      generation: 0,
      target: Object.freeze({ ...target }),
      callbacks,
      state: 'connecting',
      lastEventSeq: target.afterEvent,
      handle: null,
    };
    activeSessions.add(entry);
    connectSessionEntry(entry);

    return {
      sid: target.sid,
      targetInstanceId: target.targetInstanceId,
      state: () => entry.state,
      lastEventSeq: () => entry.lastEventSeq,
      close() {
        if (entry.state === 'closed') return;
        entry.state = 'closed';
        entry.generation++;
        entry.handle?.close();
        entry.handle = null;
        activeSessions.delete(entry);
      },
    };
  }

  async function submitSessionCommand(input: SubmitSessionCommandInput): Promise<SwarmCommandReceipt> {
    await ensureAccountContext();
    const digest = stableDigest({
      sid: input.sid,
      projectId: input.projectId,
      kind: input.kind,
      writerEpoch: input.writerEpoch,
      body: input.body,
    });
    const timestamp = now();
    const existing = pendingCommandMap.get(input.commandId);
    if (existing) {
      if (existing.digest !== digest) {
        throw new SwarmError('denied', 'Command digest conflict for existing commandId');
      }
      if (existing.status === 'unknown') {
        return existing;
      }
    }

    // Persist target & commandId BEFORE dispatching to network (Y2/Y3/S05).
    const persisted: SwarmCommandReceipt = {
      id: `${input.sid ?? input.projectId ?? 'op'}:${input.commandId}`,
      kind: input.kind,
      sid: input.sid,
      projectId: input.projectId,
      commandId: input.commandId,
      targetInstanceId: input.targetInstanceId,
      targetDeviceId: input.targetDeviceId,
      writerEpoch: input.writerEpoch,
      digest,
      status: 'persisted',
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    pendingCommandMap.set(input.commandId, persisted);
    await persist();

    const routes = transport.listRoutes('session');
    const filtered = filterEligibleOffers(routes.map(r => r.offer), {
      service: 'session',
      now: now(),
      targetInstanceId: input.targetInstanceId,
      targetDeviceId: input.targetDeviceId,
      allowReadOnlyReplica: false,
    });
    const readyOffers = new Set(filtered.ready);
    const ranked = rankSwarmRoutes(routes.filter(r => readyOffers.has(r.offer)), {
      now: now(),
      env: currentEnv(),
      affinityInstanceId: input.targetInstanceId,
    });

    if (ranked.length === 0) {
      const pendingReceipt: SwarmCommandReceipt = { ...persisted, status: 'pending', updatedAt: now() };
      pendingCommandMap.set(input.commandId, pendingReceipt);
      await persist();
      return pendingReceipt;
    }

    try {
      const response = await executeWithFailover(ranked, async route => {
        const res = await transport.request<{ data?: { status?: SwarmCommandStatus; nativeInputId?: string } }>(route, {
          service: 'session',
          method: 'POST',
          path: '/command',
          body: {
            ...(input.sid ? { sid: input.sid } : {}),
            ...(input.projectId ? { projectId: input.projectId } : {}),
            commandId: input.commandId,
            ...(input.writerEpoch !== undefined ? { writerEpoch: input.writerEpoch } : {}),
            kind: input.kind,
            ...(input.inputId ? { inputId: input.inputId } : {}),
            ...(input.pendingId ? { pendingId: input.pendingId } : {}),
            ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
            body: input.body,
          },
        });
        if (res.status === 401 || res.status === 403) throw new SwarmError('denied', 'Command denied');
        return res;
      });

      const status = response.body?.data?.status ?? 'admitted';
      const settled: SwarmCommandReceipt = {
        ...persisted,
        status,
        nativeInputId: response.body?.data?.nativeInputId,
        updatedAt: now(),
      };
      if (status === 'admitted' || status === 'duplicate' || status === 'completed' || status === 'rejected' || status === 'conflict') {
        pendingCommandMap.delete(input.commandId);
      } else {
        pendingCommandMap.set(input.commandId, settled);
      }
      await persist();
      return settled;
    } catch (error) {
      if (isSwarmError(error) && error.code === 'delivery_unknown') {
        const unknownReceipt: SwarmCommandReceipt = { ...persisted, status: 'unknown', updatedAt: now() };
        pendingCommandMap.set(input.commandId, unknownReceipt);
        await persist();
        return unknownReceipt;
      }
      if (isSwarmError(error) && (error.code === 'denied' || error.code === 'revoked')) {
        const rejectedReceipt: SwarmCommandReceipt = { ...persisted, status: 'rejected', updatedAt: now() };
        pendingCommandMap.delete(input.commandId);
        await persist();
        throw error;
      }
      const pendingReceipt: SwarmCommandReceipt = { ...persisted, status: 'pending', updatedAt: now() };
      pendingCommandMap.set(input.commandId, pendingReceipt);
      await persist();
      return pendingReceipt;
    }
  }

  async function reconcilePendingCommands(): Promise<ReadonlyArray<{ commandId: string; status: SwarmCommandStatus; targetInstanceId: string }>> {
    await ensureAccountContext();
    const outcomes: Array<{ commandId: string; status: SwarmCommandStatus; targetInstanceId: string }> = [];
    const routes = transport.listRoutes('session');

    for (const receipt of [...pendingCommandMap.values()]) {
      const filtered = filterEligibleOffers(routes.map(r => r.offer), {
        service: 'session',
        now: now(),
        targetInstanceId: receipt.targetInstanceId,
        targetDeviceId: receipt.targetDeviceId,
      });
      const readyOffers = new Set(filtered.ready);
      const ranked = rankSwarmRoutes(routes.filter(r => readyOffers.has(r.offer)), {
        now: now(),
        env: currentEnv(),
        affinityInstanceId: receipt.targetInstanceId,
      });
      if (ranked.length === 0) {
        outcomes.push({ commandId: receipt.commandId, status: receipt.status, targetInstanceId: receipt.targetInstanceId });
        continue;
      }
      try {
        const res = await executeWithFailover(ranked, route =>
          transport.request<{ data?: { status?: SwarmCommandStatus; receipt?: { nativeInputId?: string } } }>(route, {
            service: 'session',
            method: 'POST',
            path: '/receipt',
            body: receipt.sid
              ? { sid: receipt.sid, commandId: receipt.commandId }
              : { projectId: receipt.projectId, createId: receipt.commandId },
          }),
        );
        const nextStatus = res.body?.data?.status ?? 'unknown';
        outcomes.push({ commandId: receipt.commandId, status: nextStatus, targetInstanceId: receipt.targetInstanceId });
        if (nextStatus === 'completed' || nextStatus === 'rejected') {
          pendingCommandMap.delete(receipt.commandId);
        } else {
          pendingCommandMap.set(receipt.commandId, {
            ...receipt,
            status: nextStatus,
            nativeInputId: res.body?.data?.receipt?.nativeInputId ?? receipt.nativeInputId,
            updatedAt: now(),
          });
        }
      } catch {
        outcomes.push({ commandId: receipt.commandId, status: receipt.status, targetInstanceId: receipt.targetInstanceId });
      }
    }

    await persist();
    return outcomes;
  }

  function onBackground() {
    // Release active network streams on suspend while preserving cache, seen coverage, drafts, and pending receipts.
    closeAllSessions('background', 'suspended');
  }

  async function onForeground(): Promise<Readonly<{ authorized: boolean; reason?: string; resumedStreams: number }>> {
    const identity = await ensureAccountContext();
    if (!identity) {
      return { authorized: false, reason: 'signed_out', resumedStreams: 0 };
    }
    const auth = await transport.verifyAuthority();
    if (!auth.valid) {
      await retireIdentity(identity);
      return { authorized: false, reason: auth.reason ?? 'revoked', resumedStreams: 0 };
    }
    let resumedStreams = 0;
    for (const entry of activeSessions) {
      if (entry.state === 'suspended' && connectSessionEntry(entry)) {
        resumedStreams += 1;
      }
    }
    return { authorized: true, resumedStreams };
  }

  function onNetworkChange(env: SwarmNetworkEnvironment) {
    latestEnv = env;
    if (!env.online && !env.offlineDirectAllowed) {
      connected = false;
      offline = true;
      emitState();
    }
  }

  async function retireIdentity(identity: SwarmIdentity): Promise<void> {
    const targetKey = accountStorageKey(identity);
    const clearIfStillLoaded = () => {
      const current = transport.identity();
      const matchesLoaded = loadedAccountKey === targetKey;
      const matchesCurrent = current !== null && accountStorageKey(current) === targetKey;
      if (!matchesLoaded && !matchesCurrent) return;
      if (matchesLoaded) {
        closeAllSessions('revoked', 'revoked');
        loadedAccountKey = null;
        resetInMemoryState();
        emitState();
      }
    };

    // Synchronously close and clear only if this exact identity is currently loaded.
    clearIfStillLoaded();

    if (storage) {
      if (storage.removeItem) await storage.removeItem(targetKey);
      else await storage.setItem(targetKey, '');
    }

    // Re-check AFTER await: if a new identity activated while removal was in flight,
    // NEVER touch the newly active identity's memory state or live streams.
    clearIfStillLoaded();
  }

  function isLoadedIdentitySynchronouslyCurrent(): boolean {
    if (loadedAccountKey === null) return false;
    const current = transport.identity();
    return current !== null && accountStorageKey(current) === loadedAccountKey;
  }

  return {
    hydrate: async () => { await ensureAccountContext(); },
    state: snapshotState,
    getCachedPage(collection) {
      if (!isLoadedIdentitySynchronouslyCurrent()) {
        return { items: [], updatedAt: 0 };
      }
      const entry = cachedPages.get(collection);
      return entry
        ? { items: entry.items, updatedAt: entry.updatedAt, nextAnchor: entry.nextAnchor }
        : { items: [], updatedAt: 0 };
    },
    queryCatalogPage,
    queryCatalogCollection,
    switchCatalogNode,
    openSessionStream,
    submitSessionCommand,
    pendingCommands: () => (isLoadedIdentitySynchronouslyCurrent() ? [...pendingCommandMap.values()] : []),
    reconcilePendingCommands,
    onBackground,
    onForeground,
    onNetworkChange,
    retireIdentity,
    close() {
      closeAllSessions('closed', 'closed');
    },
  };
}
