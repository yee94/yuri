import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { openSqliteDb, type SqliteDb } from '../../../core/sqlite.ts';
import type { CanonicalEvent } from '../../../core/types.ts';
import type { AgentHostAccess } from '../../remote-hosts/fleet-types.ts';
import type { Caller, Context, Identity } from '../contracts.ts';
import {
  coverageSatisfies,
  deriveSpaceId,
  evaluatePolicy,
  filterOffers,
  runExternalPolicyCheck,
} from './policy.ts';
import { createMirrorJoinCoordinator, resolveReplicaSync } from './mirror-join.ts';
import { createBodyPages } from './body-pages.ts';
import {
  handleSessionAttachmentUpload,
  handleSessionCommand,
  handleSessionGenerate,
  handleSessionOpen,
  handleSessionReceipt,
  handleSessionTakeover,
  handleSessionWatch,
  reconcileAllPendingReceipts,
} from './session-ops.ts';
import { createCatalogStore, type CatalogStore } from './store.ts';
import {
  createReplicaBridge,
  flushUnpublishedLocalEntities,
  ingestLocalSourceEvent,
  syncLocalAuthority,
  syncProjectsOnly,
  type ReplicaBridge,
} from './sync.ts';
import {
  SWARM_CATALOG_PROTOCOL_VERSION,
  type CatalogChangeNotification,
  type CatalogEnvelope,
  type CatalogFeature,
  type CatalogOperation,
  type CatalogOptions,
  type CatalogSourceEvent,
  type DelegationHop,
  type InstanceRef,
  type VectorClock,
} from './types.ts';

export * from './types.ts';
export { deriveSpaceId, compareVectors, vectorSatisfies, coverageSatisfies, filterOffers } from './policy.ts';
export { createGatewaySessionSource, type GatewaySessionSourceDeps } from './gateway-adapter.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type ServiceNamespace = 'catalog' | 'session' | 'workspace' | undefined;

const REMOTE_CATALOG_MUTATE_ACTIONS = new Set([
  'renameProject',
  'renameSession',
  'setReadWatermark',
  'setManualUnread',
  'setTaskArchive',
  'setProjectArchive',
  'setPinned',
  'setSortPosition',
]);

const LOCAL_ONLY_MUTATE_ACTIONS = new Set([
  'registerSession',
  'setPartitionCoverage',
  'storeReplica',
]);

const SERVICE_ALLOWLIST: Record<
  'catalog' | 'session' | 'workspace',
  ReadonlyArray<{ readonly path: string; readonly canonical: string; readonly methods: readonly string[] }>
> = {
  catalog: [
    { path: '/lookup', canonical: '/lookup', methods: ['POST'] },
    { path: '/page', canonical: '/page', methods: ['POST'] },
    { path: '/watch', canonical: '/watch', methods: ['GET', 'POST'] },
    { path: '/mutate', canonical: '/mutate', methods: ['POST'] },
  ],
  session: [
    { path: '/open', canonical: '/session/open', methods: ['POST'] },
    { path: '/generate', canonical: '/session/generate', methods: ['POST'] },
    { path: '/watch', canonical: '/session/watch', methods: ['GET', 'POST'] },
    { path: '/command', canonical: '/session/command', methods: ['POST'] },
    { path: '/receipt', canonical: '/session/receipt', methods: ['POST'] },
  ],
  workspace: [
    { path: '/search', canonical: '/workspace/search', methods: ['POST'] },
  ],
};

const LOCAL_UI_ALLOWLIST: ReadonlyArray<{ readonly canonical: string; readonly methods: readonly string[] }> = [
  { canonical: '/lookup', methods: ['POST'] },
  { canonical: '/page', methods: ['GET', 'POST'] },
  { canonical: '/watch', methods: ['GET', 'POST'] },
  { canonical: '/mutate', methods: ['POST'] },
  { canonical: '/sync', methods: ['POST'] },
  { canonical: '/policy', methods: ['POST'] },
  { canonical: '/session/open', methods: ['POST'] },
  { canonical: '/session/generate', methods: ['POST'] },
  { canonical: '/session/watch', methods: ['GET', 'POST'] },
  { canonical: '/session/command', methods: ['POST'] },
  { canonical: '/session/receipt', methods: ['POST'] },
  { canonical: '/session/takeover', methods: ['POST'] },
  { canonical: '/workspace/search', methods: ['POST'] },
];

const ATTACHMENT_REMOTE_PATH_RE = /^\/attachment\/([a-z0-9][a-z0-9._-]{0,127})$/i;
const ATTACHMENT_LOCAL_PATH_RE = /^\/session\/attachment\/([a-z0-9][a-z0-9._-]{0,127})$/i;

function resolveAllowedRoute(
  method: string,
  pathname: string,
  serviceNamespace: ServiceNamespace,
):
  | { readonly ok: true; readonly routePath: string; readonly attachmentId?: string }
  | { readonly ok: false; readonly status: 403 | 404 | 405; readonly code: string; readonly message: string } {
  const upper = method.toUpperCase();
  if (serviceNamespace) {
    if (serviceNamespace === 'session') {
      const attachMatch = ATTACHMENT_REMOTE_PATH_RE.exec(pathname);
      if (attachMatch) {
        if (upper !== 'PUT') {
          return {
            ok: false,
            status: 405,
            code: 'method_not_allowed',
            message: `Method '${upper}' is not allowed for '${pathname}' on 'session' service`,
          };
        }
        return { ok: true, routePath: '/session/attachment', attachmentId: decodeURIComponent(attachMatch[1]!) };
      }
    }
    const entries = SERVICE_ALLOWLIST[serviceNamespace];
    const match = entries.find((e) => e.path === pathname);
    if (!match) {
      return {
        ok: false,
        status: 403,
        code: 'service_route_forbidden',
        message: `Route '${pathname}' is not permitted on published '${serviceNamespace}' service`,
      };
    }
    if (!match.methods.includes(upper)) {
      return {
        ok: false,
        status: 405,
        code: 'method_not_allowed',
        message: `Method '${upper}' is not allowed for '${pathname}' on '${serviceNamespace}' service`,
      };
    }
    return { ok: true, routePath: match.canonical };
  }

  // Local UI mount: strictly requires /api/yuri/swarm/catalog/...
  const prefix = '/api/yuri/swarm/catalog';
  if (!pathname.startsWith(`${prefix}/`)) {
    return {
      ok: false,
      status: 404,
      code: 'not_found',
      message: `Unknown catalog route: ${pathname}`,
    };
  }
  const canonical = pathname.slice(prefix.length);
  const localAttachMatch = ATTACHMENT_LOCAL_PATH_RE.exec(canonical);
  if (localAttachMatch) {
    if (upper !== 'PUT' && upper !== 'POST') {
      return {
        ok: false,
        status: 405,
        code: 'method_not_allowed',
        message: `Method '${upper}' is not allowed for '${canonical}'`,
      };
    }
    return { ok: true, routePath: '/session/attachment', attachmentId: decodeURIComponent(localAttachMatch[1]!) };
  }
  const match = LOCAL_UI_ALLOWLIST.find((e) => e.canonical === canonical);
  if (!match) {
    return {
      ok: false,
      status: 404,
      code: 'not_found',
      message: `Unknown catalog route: ${canonical}`,
    };
  }
  if (!match.methods.includes(upper)) {
    return {
      ok: false,
      status: 405,
      code: 'method_not_allowed',
      message: `Method '${upper}' is not allowed for '${canonical}'`,
    };
  }
  return { ok: true, routePath: match.canonical };
}

function detectIdentitySpoofing(
  container: Record<string, unknown>,
  caller: Identity,
  expectedSpaceId: string,
): string | null {
  if ('principal' in container || 'caller' in container) {
    return 'Request payload must not supply principal or caller identity';
  }
  if (typeof container.spaceId === 'string' && container.spaceId !== expectedSpaceId) {
    return 'Request payload spaceId does not match authenticated space';
  }
  if (typeof container.issuerId === 'string' && container.issuerId !== caller.issuerId) {
    return 'Request payload issuerId does not match authenticated principal';
  }
  if (typeof container.accountId === 'string' && container.accountId !== caller.accountId) {
    return 'Request payload accountId does not match authenticated principal';
  }
  if (typeof container.networkId === 'string' && container.networkId !== caller.networkId) {
    return 'Request payload networkId does not match authenticated principal';
  }
  if (typeof container.appId === 'string' && container.appId !== caller.appId) {
    return 'Request payload appId does not match authenticated principal';
  }
  return null;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  if (request.method === 'GET' || request.method === 'HEAD') return {};
  const text = await request.text();
  if (!text.trim()) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!isRecord(parsed)) {
    throw new Error('Request body must be a JSON object');
  }
  return parsed;
}

function envelope<T>(
  requestId: string,
  servingInstance: InstanceRef,
  extra: Partial<CatalogEnvelope<T>>,
  status = 200,
): Response {
  const body: CatalogEnvelope<T> = {
    requestId,
    servingInstance,
    ...extra,
  };
  return Response.json(body, { status });
}

export function createCatalog(context: Context, options: CatalogOptions = {}): CatalogFeature {
  const self = context.network.self;
  const spaceId = deriveSpaceId(self);
  const now = options.now ?? Date.now;
  const gatewayId = options.gatewayId ?? self.instanceId;
  const defaultRuntimeId = options.runtimeId ?? 'default';
  const deviceName = options.deviceName ?? (os.hostname() || self.deviceId);
  const partitionCapacity = Math.max(1, options.partitionCapacity ?? 500);
  const selfInstance: InstanceRef = {
    deviceId: self.deviceId,
    gatewayId,
    runtimeId: defaultRuntimeId,
  };

  let ownedDb: SqliteDb | null = null;
  let store: CatalogStore | null = null;
  let replicaBridge: ReplicaBridge | null = null;
  let bodyPages: ReturnType<typeof createBodyPages> | undefined;
  let unsubscribeSourceEvents: (() => void) | null = null;
  let inBatchSync = 0;
  const scanChanges = new Map<string, string | null>();
  let eventQueue: Promise<void> = Promise.resolve();
  let closed = false;
  const activeWatchControllers = new Map<string, Set<AbortController>>();
  const catalogWatchListeners = new Set<(event: CatalogChangeNotification) => void>();
  const hasLocalSources = Boolean(options.listLocalProjects || options.sessionSource?.listSessionsPage);

  const mirrorJoin = createMirrorJoinCoordinator({
    network: context.network,
    replica: context.replica,
    replicaSync: options.replicaSync,
    selfIdentity: self,
    selfInstance,
    spaceId,
    gatewayId,
    deviceName,
    publishServices: options.publishServices !== false,
    hasLocalSources,
    autoSyncOnStart: options.autoSyncOnStart !== false,
    isFirstDevice: options.isFirstDevice,
    handoffPeers: options.handoffPeers,
    now,
    retryBaseMs: options.mirrorRetryBaseMs,
    retryMaxMs: options.mirrorRetryMaxMs,
    catalogHandler: (req, caller) => handleRequest(req, caller, 'catalog'),
    runLocalInitialScan: async () => {
      const s = await ensureStore();
      return runSyncWithReplica(s, undefined, false);
    },
    flushLocalUnpublished: async () => {
      if (closed) return;
      const s = await ensureStore();
      await flushUnpublishedLocalEntities({
        isClosed: () => closed,
        store: s,
        selfInstance,
        onProjectChanged: async (project) => {
          if (closed) return;
          await replicaBridge?.publishProject(project);
        },
        onSessionChanged: async (session) => {
          if (closed) return;
          await replicaBridge?.publishSession(session);
        },
      });
    },
    onJoinProgress(progress) {
      if (progress.mirrorReady) bodyPages?.resume();
      options.onJoinProgress?.(progress);
    },
  });

  const refreshPublishedMetadata = (_s: CatalogStore): void => {
    if (inBatchSync > 0 || closed) return;
    mirrorJoin.refreshPublishedMetadata();
  };

  const emitCatalogChange = (notification: CatalogChangeNotification, fromBody = false, remote = false): void => {
    if (store) refreshPublishedMetadata(store);
    if (!fromBody && bodyPages && mirrorJoin.isMirrorReady()) {
      for (const key of notification.keys) if (key.startsWith('session/')) bodyPages.enqueue(key.slice(8), remote);
    }
    options.onCatalogChanged?.(notification);
    for (const listener of catalogWatchListeners) {
      try {
        listener(notification);
      } catch {
        // isolate individual watcher failure
      }
    }
  };

  const runSyncWithReplica = async (
    s: CatalogStore,
    input?: {
      readonly directories?: readonly string[];
      readonly runtimeId?: string;
      readonly includeArchived?: boolean;
      readonly includeChildren?: boolean;
    },
    notifyCoordinator = true,
  ) => {
    inBatchSync += 1;
    try {
      const res = await syncLocalAuthority({
        scanChanges,
        store: s,
        isClosed: () => closed,
        selfInstance,
        deviceName,
        listLocalProjects: options.listLocalProjects,
        sessionSource: options.sessionSource,
        now,
        directories: input?.directories,
        runtimeId: input?.runtimeId,
        includeArchived: input?.includeArchived,
        includeChildren: input?.includeChildren,
        onStage: (stage) => {
          if (!closed) mirrorJoin.notifyLocalScanStage(stage);
        },
        onProjectChanged: async (project) => {
          if (closed) return;
          await replicaBridge?.publishProject(project);
        },
        onSessionChanged: async (session, deletedAt) => {
          if (closed) return;
          await replicaBridge?.publishSession(session, deletedAt);
        },
        onSealDirty: (sid) => {
          if (!closed && bodyPages && mirrorJoin.isMirrorReady()) bodyPages.enqueue(sid);
        },
      });
      await eventQueue;
      const fullScan = !input?.directories?.length && input?.includeChildren !== false && input?.includeArchived !== false &&
        (!input?.runtimeId || input.runtimeId === selfInstance.runtimeId);
      if (!closed && res.complete && fullScan) {
        await flushUnpublishedLocalEntities({
          isClosed: () => closed,
          store: s,
          selfInstance,
          onProjectChanged: async (project) => {
            if (closed) return;
            await replicaBridge?.publishProject(project);
          },
          onSessionChanged: async (session) => {
            if (closed) return;
            await replicaBridge?.publishSession(session);
          },
        });
      }
      if (!closed && notifyCoordinator && res.complete && fullScan) {
        mirrorJoin.notifyLocalInitialScanComplete();
      }
      return res;
    } finally {
      inBatchSync = Math.max(0, inBatchSync - 1);
      if (!inBatchSync) scanChanges.clear();
      if (!closed) refreshPublishedMetadata(s);
    }
  };

  const renameLocks = new Map<string, Promise<unknown>>();
  const activeRenameEvents = new Map<string, { readonly targetTitle: string; deferredEvents: CatalogSourceEvent[] }>();

  const withRenameLock = async <T>(sid: string, fn: () => Promise<T>): Promise<T> => {
    const prev = renameLocks.get(sid) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    renameLocks.set(sid, next);
    try {
      return await next;
    } finally {
      if (renameLocks.get(sid) === next) {
        renameLocks.delete(sid);
      }
    }
  };

  const resolveSourceEventSid = (s: CatalogStore, event: CatalogSourceEvent): string | null => {
    const props = isRecord(event.properties) ? event.properties : undefined;
    const info =
      (props && isRecord(props.info) ? props.info : undefined) ??
      (props && isRecord(props.session) ? props.session : undefined);
    const nativeSessionId =
      event.sessionId ??
      (props && typeof props.sessionID === 'string' ? props.sessionID : undefined) ??
      (props && typeof props.sessionId === 'string' ? props.sessionId : undefined) ??
      (info && typeof info.sessionID === 'string' ? info.sessionID : undefined) ??
      (info && typeof info.id === 'string' ? info.id : undefined);
    if (!nativeSessionId) return null;
    return s.findSidByNativeSessionId(nativeSessionId);
  };

  const isRenameEchoEvent = (event: CatalogSourceEvent, targetTitle: string): boolean => {
    if (event.type !== 'session.updated' && event.type !== 'session.renamed') return false;
    const props = isRecord(event.properties) ? event.properties : undefined;
    if (event.type === 'session.renamed') {
      return typeof props?.title === 'string' && props.title === targetTitle;
    }
    const info =
      (props && isRecord(props.info) ? props.info : undefined) ??
      (props && isRecord(props.session) ? props.session : undefined);
    return typeof info?.title === 'string' && info.title === targetTitle;
  };

  const enqueueSourceEvent = (s: CatalogStore, event: CatalogSourceEvent): Promise<void> => {
    const eventSid = resolveSourceEventSid(s, event);
    const activeRename = eventSid ? activeRenameEvents.get(eventSid) : undefined;
    if (activeRename) {
      activeRename.deferredEvents.push(event);
      return Promise.resolve();
    }
    eventQueue = eventQueue
      .then(async () => {
        if (closed) return;
        await ingestLocalSourceEvent({
          event,
          scanChanges: inBatchSync ? scanChanges : undefined,
          store: s,
          selfInstance,
          deviceName,
          listLocalProjects: options.listLocalProjects,
          sessionSource: options.sessionSource,
          now,
          onProjectChanged: async (project) => {
            if (closed) return;
            await replicaBridge?.publishProject(project);
            refreshPublishedMetadata(s);
          },
          onSessionChanged: async (session, deletedAt) => {
            if (closed) return;
            await replicaBridge?.publishSession(session, deletedAt);
            refreshPublishedMetadata(s);
          },
          onSealDirty: (sid) => {
            if (!closed && bodyPages && mirrorJoin.isMirrorReady()) bodyPages.enqueue(sid);
          },
        });
      })
      .catch(() => {});
    return eventQueue;
  };

  const startIncrementalEventSubscription = async (s: CatalogStore): Promise<void> => {
    if (closed) return;
    const onEvent = (ev: CatalogSourceEvent) => enqueueSourceEvent(s, ev);
    if (options.sessionSource?.subscribeCatalogEvents) {
      try {
        const sub = await options.sessionSource.subscribeCatalogEvents({ onEvent });
        if (closed) sub.unsubscribe();
        else unsubscribeSourceEvents = sub.unsubscribe;
      } catch {
        // Event bus unavailable; explicit sync still works
      }
      return;
    }
    if (options.eventBus?.onEvent) {
      try {
        await Effect.runPromise(options.eventBus.latestSeq());
        const unsub = options.eventBus.onEvent((ev: CanonicalEvent) => {
          void onEvent({
            seq: ev.seq,
            type: ev.type,
            timestamp: ev.timestamp,
            sessionId: ev.sessionId,
            directory: ev.directory,
            properties: ev.properties,
          });
        });
        if (closed) unsub();
        else unsubscribeSourceEvents = unsub;
      } catch {
        // ignore
      }
    }
  };

  const initPromise: Promise<CatalogStore> = (async () => {
    const db = options.db ?? (await openSqliteDb(path.join(context.dataDir, 'swarm-catalog.sqlite')));
    if (!options.db) ownedDb = db;
    const s = createCatalogStore({
      db,
      spaceId,
      partitionCapacity,
      now,
      resolveDeviceName: (devId, instId) => {
        if (devId === self.deviceId && (!instId || instId === gatewayId || instId === self.instanceId)) {
          return deviceName;
        }
        return options.resolveDeviceName?.(devId, instId);
      },
    });
    store = s;
    replicaBridge = createReplicaBridge({
      replica: context.replica,
      store: s,
      spaceId,
      onChange: (notification, remote) => emitCatalogChange(notification, false, remote),
    });
    mirrorJoin.initialize(s, replicaBridge);
    if (options.publishServices !== false && !closed) {
      bodyPages = createBodyPages(s, context.network, selfInstance, now, context.replica, resolveReplicaSync(context.replica, options.replicaSync), async session => {
        const resource = { sid: session.sid, projectId: session.projectId, locationId: session.locationId };
        return (await authorizeCaller(s, self, 'session.read', {}, resource)).allowed &&
          (await authorizeCaller(s, self, 'session.replicate', {}, resource)).allowed;
      }, options.sessionSource, session => replicaBridge!.publishSession(session), session => {
        const scope = session.partitionScope;
        emitCatalogChange({ scope, revision: s.getCatalogRevision(), keys: [`session/${session.sid}`], vector: context.replica.vector(scope) }, true);
      });
      if (mirrorJoin.isMirrorReady()) queueMicrotask(() => bodyPages?.resume());
    }
    // Start incremental event ingestion and non-blocking initial project/session sync WITHOUT blocking ready()!
    void startIncrementalEventSubscription(s).then(() => {
      mirrorJoin.onEventSubscriptionReady();
    });
    return s;
  })();

  const ensureStore = async (): Promise<CatalogStore> => {
    if (store) return store;
    return initPromise;
  };

  const registerWatchController = (deviceId: string, controller: AbortController): (() => void) => {
    let set = activeWatchControllers.get(deviceId);
    if (!set) {
      set = new Set();
      activeWatchControllers.set(deviceId, set);
    }
    set.add(controller);
    return () => {
      set?.delete(controller);
      if (set && set.size === 0) activeWatchControllers.delete(deviceId);
    };
  };

  const abortDeviceWatches = (deviceId?: string): void => {
    if (deviceId) {
      const set = activeWatchControllers.get(deviceId);
      if (set) {
        for (const ctrl of set) ctrl.abort('policy_revoked');
        activeWatchControllers.delete(deviceId);
      }
      return;
    }
    for (const set of activeWatchControllers.values()) {
      for (const ctrl of set) ctrl.abort('policy_changed');
    }
    activeWatchControllers.clear();
  };

  const authorizeCaller = async (
    s: CatalogStore,
    caller: Identity,
    operation: CatalogOperation,
    body: Record<string, unknown>,
    resource?: { readonly projectId?: string; readonly locationId?: string; readonly sid?: string },
  ) => {
    const fleetAccess: AgentHostAccess = options.getFleetAccess ? await options.getFleetAccess() : 'read-only';
    const delegationChain = Array.isArray(body.delegationChain)
      ? (body.delegationChain as DelegationHop[])
      : undefined;
    const grantMeta = isRecord(body.grant)
      ? {
          membershipEpoch: typeof body.grant.membershipEpoch === 'number' ? body.grant.membershipEpoch : undefined,
          policyRevision: typeof body.grant.policyRevision === 'number' ? body.grant.policyRevision : undefined,
          expiresAt: typeof body.grant.expiresAt === 'number' ? body.grant.expiresAt : undefined,
        }
      : undefined;

    const builtin = evaluatePolicy({
      self,
      caller,
      operation,
      resource,
      delegationChain,
      grantMeta,
      fleetAccess,
      state: s.getPolicyState(),
      now: now(),
    });
    if (!builtin.allowed) return builtin;

    return runExternalPolicyCheck(options.authorize, {
      caller,
      spaceId,
      operation,
      resource,
      fleetAccess,
      delegationChain,
    });
  };

  const handleRequest = async (request: Request, caller: Caller, serviceNamespace?: 'catalog' | 'session' | 'workspace'): Promise<Response> => {
    if (closed) {
      return envelope(crypto.randomUUID(), selfInstance, { error: { code: 'closed', message: 'Catalog feature is closed' } }, 503);
    }
    const s = await ensureStore();
    const url = new URL(request.url);
    const pathname = url.pathname;
    const routeCheck = resolveAllowedRoute(request.method, pathname, serviceNamespace);
    if (!routeCheck.ok) {
      return envelope(
        crypto.randomUUID(),
        selfInstance,
        { error: { code: routeCheck.code, message: routeCheck.message } },
        routeCheck.status,
      );
    }
    const routePath = routeCheck.routePath;
    const isSelfCaller =
      caller.principal.deviceId === self.deviceId &&
      caller.principal.instanceId === self.instanceId;

    // Binary attachment upload bypasses JSON body parsing while enforcing identical space/policy checks
    if (routePath === '/session/attachment') {
      const requestId = request.headers.get('x-yuri-request-id') || crypto.randomUUID();
      const qSpaceId = url.searchParams.get('spaceId');
      if (qSpaceId && qSpaceId !== spaceId) {
        return envelope(
          requestId,
          selfInstance,
          { error: { code: 'identity_spoofing_rejected', message: 'Query spaceId does not match authenticated space' } },
          403,
        );
      }
      const sid = url.searchParams.get('sid') ?? undefined;
      const projectId = url.searchParams.get('projectId') ?? undefined;
      const locationId = url.searchParams.get('locationId') ?? undefined;
      const decision = await authorizeCaller(s, caller.principal, 'session.write', {}, { sid, projectId, locationId });
      if (!decision.allowed) {
        return envelope(
          requestId,
          selfInstance,
          { error: { code: decision.code ?? 'forbidden', message: decision.reason ?? 'Forbidden' } },
          403,
        );
      }
      return handleSessionAttachmentUpload(
        {
          store: s,
          network: context.network,
          selfInstance,
          deviceName,
          spaceId,
          dataDir: context.dataDir,
          now,
          sessionSource: options.sessionSource,
          replicaBridge,
          registerWatchController,
        },
        {
          requestId,
          attachmentId: routeCheck.attachmentId ?? '',
          sid,
          projectId,
          locationId,
          temporary: url.searchParams.get('storage') === 'temporary',
          request,
          isRemoteForward: serviceNamespace !== undefined || !isSelfCaller,
          caller,
        },
      );
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      return envelope(
        crypto.randomUUID(),
        selfInstance,
        { error: { code: 'invalid_json', message: error instanceof Error ? error.message : 'Invalid JSON' } },
        400,
      );
    }

    const requestId = typeof body.requestId === 'string' && body.requestId ? body.requestId : crypto.randomUUID();
    const payload = isRecord(body.payload) ? body.payload : body;

    // Reject forged identity / tenant claims in either envelope or payload before any handler logic!
    const spoofErr =
      detectIdentitySpoofing(body, caller.principal, spaceId) ??
      (payload !== body ? detectIdentitySpoofing(payload, caller.principal, spaceId) : null);
    if (spoofErr) {
      return envelope(
        requestId,
        selfInstance,
        { error: { code: 'identity_spoofing_rejected', message: spoofErr } },
        403,
      );
    }

    const requireLocalOwner = (): Response | null => {
      if (serviceNamespace !== undefined || !isSelfCaller) {
        return envelope(
          requestId,
          selfInstance,
          { error: { code: 'local_owner_required', message: 'This administrative route is restricted to the local owner' } },
          403,
        );
      }
      return null;
    };

    const checkAuth = async (
      operation: CatalogOperation,
      resource?: { readonly projectId?: string; readonly locationId?: string; readonly sid?: string },
    ): Promise<Response | null> => {
      const decision = await authorizeCaller(s, caller.principal, operation, payload, resource);
      if (!decision.allowed) {
        return envelope(
          requestId,
          selfInstance,
          { error: { code: decision.code ?? 'forbidden', message: decision.reason ?? 'Forbidden' } },
          403,
        );
      }
      return null;
    };

    // ---- Policy management (local owner only) ----
    if (routePath === '/policy') {
      const ownerDenied = requireLocalOwner();
      if (ownerDenied) return ownerDenied;
      const denied = await checkAuth('policy.admin');
      if (denied) return denied;
      const action = String(payload.action ?? '');
      if (action === 'setGrant') {
        const targetDeviceId = String(payload.deviceId ?? '');
        const operations = Array.isArray(payload.operations) ? (payload.operations as CatalogOperation[]) : [];
        if (!targetDeviceId) {
          return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'deviceId required' } }, 400);
        }
        const res = s.setDeviceGrant({
          deviceId: targetDeviceId,
          operations,
          projectIds: Array.isArray(payload.projectIds) ? (payload.projectIds as string[]) : undefined,
          expiresAt: typeof payload.expiresAt === 'number' ? payload.expiresAt : undefined,
        });
        abortDeviceWatches(targetDeviceId);
        return envelope(requestId, selfInstance, { revision: s.getCatalogRevision(), data: res });
      }
      if (action === 'revokeDevice') {
        const targetDeviceId = String(payload.deviceId ?? '');
        if (!targetDeviceId) {
          return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'deviceId required' } }, 400);
        }
        const res = s.revokeDevice(targetDeviceId);
        abortDeviceWatches(targetDeviceId);
        return envelope(requestId, selfInstance, { revision: s.getCatalogRevision(), data: res });
      }
      if (action === 'setFleetAccess') {
        const access = payload.access as AgentHostAccess | null;
        const res = s.setFleetAccessOverride(access);
        abortDeviceWatches();
        return envelope(requestId, selfInstance, { revision: s.getCatalogRevision(), data: res });
      }
      if (action === 'bumpPolicy') {
        const res = s.bumpPolicyRevision();
        abortDeviceWatches();
        return envelope(requestId, selfInstance, { revision: s.getCatalogRevision(), data: res });
      }
      return envelope(requestId, selfInstance, { error: { code: 'unknown_action', message: `Unsupported policy action: ${action}` } }, 400);
    }

    const requireRemoteMirrorReady = (): Response | null => {
      if ((serviceNamespace === 'catalog' || !isSelfCaller) && !mirrorJoin.isMirrorReady()) {
        return envelope(
          requestId,
          selfInstance,
          { error: { code: 'mirror_not_ready', message: 'Catalog mirror initial merge has not completed yet' } },
          503,
        );
      }
      return null;
    };

    // ---- Catalog watch (SSE delta stream, 0 body bytes) ----
    if (routePath === '/watch') {
      const denied = await checkAuth('catalog.read');
      if (denied) return denied;
      const notReady = requireRemoteMirrorReady();
      if (notReady) return notReady;
      const requestedScopes = Array.isArray(payload.scopes)
        ? (payload.scopes as string[]).filter((sc) => typeof sc === 'string' && sc.length > 0)
        : url.searchParams.getAll('scope').filter(Boolean);
      const scopeFilter = requestedScopes.length > 0 ? new Set(requestedScopes) : null;
      const sinceRev = typeof payload.sinceRevision === 'number' ? payload.sinceRevision : undefined;

      const watchCtrl = new AbortController();
      const unregisterCtrl = registerWatchController(caller.principal.deviceId, watchCtrl);
      const onCallerAbort = () => watchCtrl.abort('caller_aborted');
      caller.signal.addEventListener('abort', onCallerAbort, { once: true });

      const encoder = new TextEncoder();
      let cleanup = () => {};
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const sendEvent = (eventName: string, data: unknown) => {
            if (watchCtrl.signal.aborted) return;
            controller.enqueue(encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`));
          };

          const listener = (notification: CatalogChangeNotification) => {
            if (scopeFilter && !scopeFilter.has(notification.scope)) return;
            // Strict lightweight hint only (never carries transcript/attachments)
            sendEvent('changed', {
              scope: notification.scope,
              revision: notification.revision,
              keys: notification.keys,
              vector: notification.vector,
            });
          };
          catalogWatchListeners.add(listener);
          const stopTasks = scopeFilter?.has('tasks')
            ? options.subscribeTaskChanges?.(() => sendEvent('yuri:tasks-changed', {}))
            : undefined;

          cleanup = () => {
            cleanup = () => {};
            catalogWatchListeners.delete(listener);
            stopTasks?.();
            unregisterCtrl();
            caller.signal.removeEventListener('abort', onCallerAbort);
            try {
              controller.close();
            } catch {
              // already closed
            }
          };

          watchCtrl.signal.addEventListener('abort', cleanup, { once: true });

          const currentRev = s.getCatalogRevision();
          if (sinceRev !== undefined && sinceRev < currentRev) {
            sendEvent('resync_required', {
              reason: 'revision_gap',
              sinceRevision: sinceRev,
              currentRevision: currentRev,
            });
          } else {
            const cov = s.getPartitionCoverage();
            sendEvent('ready', {
              revision: currentRev,
              coverage: cov.coverage,
            });
          }
        },
        cancel() {
          cleanup();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
        },
      });
    }

    // ---- Catalog page ----
    if (routePath === '/lookup') {
      if (Array.isArray(payload.sids)) {
        if (payload.sids.length > 50 || !payload.sids.every(id => typeof id === 'string' && id.length > 0)) {
          return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'Invalid session list' } }, 400);
        }
        const baseDenied = await checkAuth('catalog.read');
        if (baseDenied) return baseDenied;
        const notReady = requireRemoteMirrorReady();
        if (notReady) return notReady;
        const items: { sid: string; title: string }[] = [];
        for (const sid of new Set(payload.sids)) {
          caller.signal.throwIfAborted();
          const session = s.getSession(sid);
          if (!session || await checkAuth('catalog.read', { sid, projectId: session.projectId, locationId: session.locationId })) continue;
          items.push({ sid, title: session.title });
        }
        return envelope(requestId, selfInstance, { data: { items } });
      }
      const sid = typeof payload.sid === 'string' ? payload.sid.trim() : '';
      const session = sid && s.getSession(sid);
      const denied = await checkAuth('catalog.read', session ? { sid, projectId: session.projectId, locationId: session.locationId } : { sid });
      if (denied) return denied;
      const notReady = requireRemoteMirrorReady();
      if (notReady) return notReady;
      if (!session) return envelope(requestId, selfInstance, { error: { code: 'session_not_found', message: 'Session unavailable' } }, 404);
      const local = !serviceNamespace && isSelfCaller && session.writer.deviceId === self.deviceId && session.writer.gatewayId === gatewayId
        ? s.getSourceMapBySid(sid) : null;
      return envelope(requestId, selfInstance, { data: {
        session, project: s.getProject(session.projectId),
        ...(local ? { local: { id: local.nativeSessionId, directory: local.localDirectory } } : {}),
      } });
    }

    if (routePath === '/page') {
      const collection = String(payload.collection ?? url.searchParams.get('collection') ?? 'sessions') as
        | 'projects'
        | 'sessions'
        | 'archives'
        | 'tasks';
      const projectId = typeof payload.projectId === 'string'
        ? payload.projectId
        : isRecord(payload.filter) && typeof payload.filter.projectId === 'string'
          ? payload.filter.projectId
          : undefined;
      const denied = await checkAuth('catalog.read', projectId ? { projectId } : undefined);
      if (denied) return denied;
      const notReady = requireRemoteMirrorReady();
      if (notReady) return notReady;

      const limit = typeof payload.limit === 'number' ? payload.limit : undefined;
      const afterAnchor = typeof payload.afterAnchor === 'string' ? payload.afterAnchor : undefined;
      const minimumCoverage = isRecord(payload.minimumCoverage)
        ? (payload.minimumCoverage as Record<string, VectorClock>)
        : undefined;
      const preferRemote = payload.preferRemote === true;
      const { coverage, incompleteScopes } = s.getPartitionCoverage();
      const partialDirs = s.listPartialDirectories();
      const allMissing = [...incompleteScopes, ...partialDirs.map((d) => `dir:${d}`)];

      // Check if local coverage satisfies minimumCoverage; otherwise route across eligible catalog offers
      // Only the local owner UI may fan out / route to remote peers (strict single-hop isolation).
      const localCheck = coverageSatisfies(coverage, minimumCoverage);
      const allowRemoteRouting = serviceNamespace === undefined && isSelfCaller;
      if (allowRemoteRouting && (preferRemote || !localCheck.ok)) {
        const policyState = s.getPolicyState();
        const offers = filterOffers({
          offers: context.network
            .list('catalog')
            .filter((o) => o.instanceId !== self.instanceId && o.metadata.mirrorReady === true),
          spaceId,
          now: now(),
          minimumCoverage,
          excludeDeviceIds: policyState.revokedDevices,
        });

        for (const candidate of offers) {
          const remoteReq = new Request('http://yuri.internal/page', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              ...payload,
              preferRemote: false,
            }),
            signal: caller.signal,
          });
          let remoteRes: Response;
          try {
            remoteRes = await context.network.request([candidate], remoteReq);
          } catch {
            // Transport failed before dispatch -> eligible to try next offer
            continue;
          }
          // Authorization denial or revocation MUST stop immediately (never hop to bypass)
          if (remoteRes.status === 401 || remoteRes.status === 403) {
            return remoteRes;
          }
          if (remoteRes.ok) {
            const remoteBody = (await remoteRes.json()) as CatalogEnvelope<Record<string, unknown>>;
            const remoteCovCheck = coverageSatisfies(remoteBody.coverage, minimumCoverage);
            if (remoteCovCheck.ok && remoteBody.complete === true && !remoteBody.missingScopes?.length &&
                remoteBody.data?.preserved !== true) {
              return Response.json(remoteBody, { status: 200 });
            }
          }
        }
      }

      if (!localCheck.ok) {
        // Candidate lagging or incomparable -> preserve local cached page, NEVER regress!
        const cached = !allowRemoteRouting ? { items: [] } : collection === 'projects'
          ? s.queryProjectsPage({ afterAnchor, limit })
          : s.querySessionsPage({ collection, projectId, afterAnchor, limit });
        return envelope(requestId, selfInstance, {
          revision: s.getCatalogRevision(), coverage, complete: false,
          missingScopes: [...new Set([...allMissing, ...localCheck.missingScopes])],
          data: { ...cached, preserved: true, requiredCoverage: minimumCoverage },
        });
      }

      if (collection === 'projects') {
        const page = s.queryProjectsPage({ afterAnchor, limit });
        return envelope(requestId, selfInstance, {
          revision: s.getCatalogRevision(),
          coverage,
          complete: allMissing.length === 0,
          missingScopes: allMissing,
          data: page,
        });
      }

      const filter = isRecord(payload.filter) ? payload.filter : {};
      const page = s.querySessionsPage({
        collection,
        projectId,
        parentSid: filter.parentSid === null ? null : typeof filter.parentSid === 'string' ? filter.parentSid : undefined,
        includeChildren: filter.includeChildren === true,
        includeArchived: filter.includeArchived === true,
        afterAnchor,
        limit,
      });
      return envelope(requestId, selfInstance, {
        revision: s.getCatalogRevision(),
        coverage,
        complete: allMissing.length === 0,
        missingScopes: allMissing,
        data: page,
      });
    }

    // ---- Catalog sync (local owner only) ----
    if (routePath === '/sync') {
      const ownerDenied = requireLocalOwner();
      if (ownerDenied) return ownerDenied;
      const denied = await checkAuth('catalog.write');
      if (denied) return denied;
      const result = await runSyncWithReplica(s, {
        directories: Array.isArray(payload.directories) ? (payload.directories as string[]) : undefined,
        runtimeId: typeof payload.runtimeId === 'string' ? payload.runtimeId : undefined,
        includeArchived: typeof payload.includeArchived === 'boolean' ? payload.includeArchived : undefined,
        includeChildren: typeof payload.includeChildren === 'boolean' ? payload.includeChildren : undefined,
      });
      return envelope(requestId, selfInstance, { revision: s.getCatalogRevision(), data: result });
    }

    // ---- Catalog mutate ----
    if (routePath === '/mutate') {
      const projectId = typeof payload.projectId === 'string' ? payload.projectId : undefined;
      const sid = typeof payload.sid === 'string' ? payload.sid : undefined;
      const action = String(payload.action ?? '');

      if (serviceNamespace === 'catalog' && !REMOTE_CATALOG_MUTATE_ACTIONS.has(action)) {
        return envelope(
          requestId,
          selfInstance,
          { error: { code: 'service_action_forbidden', message: `Action '${action}' is not allowed via remote catalog service` } },
          403,
        );
      }
      if (LOCAL_ONLY_MUTATE_ACTIONS.has(action)) {
        const ownerDenied = requireLocalOwner();
        if (ownerDenied) return ownerDenied;
      }

      const denied = await checkAuth('catalog.write', { projectId, sid });
      if (denied) return denied;

      if (action === 'registerProject') {
        const name = String(payload.name ?? '').trim();
        const workspaceRef = String(payload.workspaceRef ?? '').trim();
        if (!name || !workspaceRef) {
          return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'name and workspaceRef required' } }, 400);
        }
        const runtimeId = typeof payload.runtimeId === 'string' && payload.runtimeId ? payload.runtimeId : defaultRuntimeId;
        const explicitInst = isRecord(payload.instance) ? payload.instance : null;
        if (explicitInst && !isSelfCaller) {
          if (
            (typeof explicitInst.deviceId === 'string' && explicitInst.deviceId !== caller.principal.deviceId) ||
            (typeof explicitInst.gatewayId === 'string' && explicitInst.gatewayId !== caller.principal.instanceId)
          ) {
            return envelope(
              requestId,
              selfInstance,
              {
                error: {
                  code: 'identity_spoofing_rejected',
                  message: 'Peer cannot register a project claiming another device or gateway identity',
                },
              },
              403,
            );
          }
        }
        const targetInstance: InstanceRef = explicitInst
          ? {
              deviceId: typeof explicitInst.deviceId === 'string' && explicitInst.deviceId ? explicitInst.deviceId : caller.principal.deviceId,
              gatewayId: typeof explicitInst.gatewayId === 'string' && explicitInst.gatewayId ? explicitInst.gatewayId : caller.principal.instanceId,
              runtimeId: typeof explicitInst.runtimeId === 'string' && explicitInst.runtimeId ? explicitInst.runtimeId : runtimeId,
            }
          : {
              deviceId: caller.principal.deviceId,
              gatewayId: caller.principal.deviceId === self.deviceId ? gatewayId : caller.principal.instanceId,
              runtimeId,
            };
        const targetDeviceName =
          typeof payload.sourceDeviceName === 'string' && payload.sourceDeviceName
            ? payload.sourceDeviceName
            : targetInstance.deviceId === self.deviceId
              ? deviceName
              : options.resolveDeviceName?.(targetInstance.deviceId, targetInstance.gatewayId);
        const result = s.registerProjectAndLocation({
          projectId,
          name,
          iconRef: typeof payload.iconRef === 'string' ? payload.iconRef : undefined,
          color: typeof payload.color === 'string' ? payload.color : undefined,
          instance: targetInstance,
          sourceDeviceName: targetDeviceName,
          workspaceRef,
          checkoutRef: typeof payload.checkoutRef === 'string' ? payload.checkoutRef : undefined,
          label: typeof payload.label === 'string' ? payload.label : undefined,
        });
        if (result.changed) {
          await replicaBridge?.publishProject(result.project);
          refreshPublishedMetadata(s);
        }
        return envelope(requestId, selfInstance, { revision: s.getCatalogRevision(), data: result });
      }

      if (action === 'renameProject') {
        const name = String(payload.name ?? '').trim();
        if (!projectId || !name) {
          return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'projectId and name required' } }, 400);
        }
        const project = s.renameProject(projectId, name);
        if (!project) {
          return envelope(requestId, selfInstance, { error: { code: 'not_found', message: 'Project not found' } }, 404);
        }
        await replicaBridge?.publishProject(project);
        refreshPublishedMetadata(s);
        return envelope(requestId, selfInstance, { revision: s.getCatalogRevision(), data: { project } });
      }

      if (action === 'renameSession') {
        const title = String(payload.title ?? '');
        if (!sid) {
          return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'sid required' } }, 400);
        }
        return await withRenameLock(sid, async () => {
          if (caller.signal.aborted) {
            return envelope(requestId, selfInstance, { error: { code: 'aborted', message: 'Request aborted' } }, 499);
          }

          // 1. Inspect target and enforce resource-scoped write permission BEFORE touching upstream or DB
          const inspect = s.inspectSessionForRename(sid);
          if (inspect.status === 'ok' || inspect.status === 'read_only') {
            const scopedDenied = await checkAuth('catalog.write', {
              projectId: inspect.session.projectId,
              locationId: inspect.session.locationId,
              sid,
            });
            if (scopedDenied) return scopedDenied;
          }
          if (inspect.status === 'not_found') {
            return envelope(requestId, selfInstance, { error: { code: 'not_found', message: 'Session not found' } }, 404);
          }
          if (inspect.status === 'deleted') {
            return envelope(requestId, selfInstance, { error: { code: 'session_deleted', message: 'Cannot rename deleted session' } }, 409);
          }
          if (inspect.status === 'read_only') {
            return envelope(requestId, selfInstance, { error: { code: 'read_only_session', message: 'Cannot rename read-only session' } }, 409);
          }

          const targetSession = inspect.session;
          const isLocalWriter =
            targetSession.writer.deviceId === selfInstance.deviceId &&
            (targetSession.writer.gatewayId === selfInstance.gatewayId ||
              targetSession.writer.gatewayId === self.instanceId);

          // 2. Enforce authoritative writer ownership (no non-writer local mutation, no 3rd hop!)
          if (!isLocalWriter) {
            if (serviceNamespace !== undefined || !isSelfCaller) {
              return envelope(
                requestId,
                selfInstance,
                {
                  error: {
                    code: 'read_only_instance',
                    message: 'Target session is owned by another writer instance; third-hop forwarding is forbidden',
                  },
                },
                409,
              );
            }
            let writerOffers = filterOffers({
              offers: context.network.list('catalog').filter((o) => o.metadata.mirrorReady === true),
              spaceId,
              targetDeviceId: targetSession.writer.deviceId,
              targetInstanceId: targetSession.writer.gatewayId,
              now: now(),
            });
            if (writerOffers.length === 0 && typeof context.network.syncService === 'function') {
              try {
                await context.network.syncService('catalog');
              } catch {
                // ignore discovery failure; handled below as read_only_instance
              }
              writerOffers = filterOffers({
                offers: context.network.list('catalog').filter((o) => o.metadata.mirrorReady === true),
                spaceId,
                targetDeviceId: targetSession.writer.deviceId,
                targetInstanceId: targetSession.writer.gatewayId,
                now: now(),
              });
            }
            if (writerOffers.length === 0) {
              return envelope(
                requestId,
                selfInstance,
                {
                  error: {
                    code: 'read_only_instance',
                    message: 'Authoritative writer instance is offline; cannot rename session on non-writer replica',
                  },
                },
                409,
              );
            }
            try {
              const fwdReq = new Request('http://yuri.internal/mutate', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ requestId, action: 'renameSession', sid, title }),
                signal: caller.signal,
              });
              return await context.network.request(writerOffers, fwdReq);
            } catch (error) {
              return envelope(
                requestId,
                selfInstance,
                {
                  error: {
                    code: 'writer_unreachable',
                    message: error instanceof Error ? error.message : 'Authoritative writer unreachable',
                  },
                },
                503,
              );
            }
          }

          // 3. Authoritative local writer execution:
          //    - If options.sessionSource is attached (engine-backed): upstream PATCH MUST succeed BEFORE catalog commit & Replica publish!
          //    - If options.sessionSource is undefined (explicit standalone catalog-only mode): catalog-only commit & single Replica publish.
          if (options.sessionSource !== undefined) {
            if (typeof options.sessionSource.renameSession !== 'function') {
              return envelope(
                requestId,
                selfInstance,
                {
                  error: {
                    code: 'rename_not_supported',
                    message: 'Attached session source does not implement upstream renameSession',
                  },
                },
                501,
              );
            }
            const sourceMap = s.getSourceMapBySid(sid);
            if (!sourceMap) {
              return envelope(
                requestId,
                selfInstance,
                {
                  error: {
                    code: 'source_map_missing',
                    message: 'Local native session source map not found for rename',
                  },
                },
                409,
              );
            }

            const deferBucket = { targetTitle: title, deferredEvents: [] as CatalogSourceEvent[] };
            activeRenameEvents.set(sid, deferBucket);
            let upstreamSucceeded = false;
            try {
              let upstreamRes: import('./types.ts').RenameNativeSessionResult;
              try {
                upstreamRes = await options.sessionSource.renameSession({
                  nativeSessionId: sourceMap.nativeSessionId,
                  title,
                  runtimeId: sourceMap.runtimeId,
                  directory: sourceMap.localDirectory || undefined,
                  signal: caller.signal,
                });
              } catch (error) {
                upstreamRes = {
                  ok: false,
                  status: caller.signal.aborted ? 499 : 503,
                  code: caller.signal.aborted ? 'aborted' : 'upstream_unreachable',
                  message: error instanceof Error ? error.message : 'Upstream rename failed',
                };
              }

              if (!upstreamRes.ok) {
                return envelope(
                  requestId,
                  selfInstance,
                  { error: { code: upstreamRes.code, message: upstreamRes.message } },
                  upstreamRes.status,
                );
              }

              upstreamSucceeded = true;
              const res = s.renameSession(sid, title);
              if (!res.ok) {
                const status = res.code === 'not_found' ? 404 : 409;
                return envelope(requestId, selfInstance, { error: { code: res.code ?? 'conflict', message: 'Cannot rename session' } }, status);
              }
              if (res.changed && res.session) {
                await replicaBridge?.publishSession(res.session);
                refreshPublishedMetadata(s);
              }
              return envelope(requestId, selfInstance, { revision: s.getCatalogRevision(), data: { session: res.session } });
            } finally {
              activeRenameEvents.delete(sid);
              for (const deferred of deferBucket.deferredEvents) {
                if (!upstreamSucceeded && isRenameEchoEvent(deferred, title)) {
                  continue;
                }
                void enqueueSourceEvent(s, deferred);
              }
            }
          }

          // Standalone catalog-only mode (no options.sessionSource attached)
          const res = s.renameSession(sid, title);
          if (!res.ok) {
            const status = res.code === 'not_found' ? 404 : 409;
            return envelope(requestId, selfInstance, { error: { code: res.code ?? 'conflict', message: 'Cannot rename session' } }, status);
          }
          if (res.changed && res.session) {
            await replicaBridge?.publishSession(res.session);
            refreshPublishedMetadata(s);
          }
          return envelope(requestId, selfInstance, { revision: s.getCatalogRevision(), data: { session: res.session } });
        });
      }

      if (action === 'hideSession') {
        if (!sid) {
          return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'sid required' } }, 400);
        }
        const hidden = s.hideSession(sid);
        if (!hidden) {
          return envelope(requestId, selfInstance, { error: { code: 'not_found', message: 'Session not found' } }, 404);
        }
        return envelope(requestId, selfInstance, { revision: s.getCatalogRevision(), data: { sid, hidden: true } });
      }

      if (action === 'deleteSession') {
        if (!sid) {
          return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'sid required' } }, 400);
        }
        const existing = s.getSession(sid, true);
        const res = s.deleteSession(sid);
        if (!res.deleted) {
          return envelope(requestId, selfInstance, { error: { code: 'not_found', message: 'Session not found' } }, 404);
        }
        if (existing) await replicaBridge?.publishSession(existing, now());
        refreshPublishedMetadata(s);
        return envelope(requestId, selfInstance, { revision: s.getCatalogRevision(), data: { sid, deleted: true } });
      }

      if (
        action === 'setReadWatermark' ||
        action === 'setManualUnread' ||
        action === 'setTaskArchive' ||
        action === 'setProjectArchive' ||
        action === 'setPinned' ||
        action === 'setSortPosition'
      ) {
        const resourceId = sid ?? projectId;
        if (!resourceId) {
          return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'sid or projectId required' } }, 400);
        }
        const fieldMap: Record<string, { collectionId: string; field: string; value: unknown }> = {
          setReadWatermark: { collectionId: 'sessions', field: 'read_watermark', value: Number(payload.watermark ?? 0) },
          setManualUnread: { collectionId: 'sessions', field: 'manual_unread', value: Boolean(payload.unread) },
          setTaskArchive: { collectionId: 'sessions', field: 'task_archived_at', value: Number(payload.archivedAt ?? now()) },
          setProjectArchive: { collectionId: 'sessions', field: 'project_archived_at', value: Number(payload.archivedAt ?? now()) },
          setPinned: { collectionId: 'sessions', field: 'pinned_at', value: payload.pinned === false ? 0 : Number(payload.pinnedAt ?? now()) },
          setSortPosition: { collectionId: sid ? 'sessions' : 'projects', field: 'sort_position', value: Number(payload.position ?? 0) },
        };
        const spec = fieldMap[action]!;
        const merged = s.mergeOrgField({
          collectionId: spec.collectionId,
          resourceId,
          field: spec.field,
          value: spec.value,
          revision: typeof payload.revision === 'number' ? payload.revision : undefined,
          opId: typeof payload.opId === 'string' ? payload.opId : undefined,
        });
        if (merged.changed) {
          await replicaBridge?.publishOrgField({
            kind: 'org',
            collectionId: merged.collectionId,
            resourceId: merged.resourceId,
            field: merged.field,
            value: merged.value,
            revision: merged.revision,
            opId: merged.opId,
            updatedAt: merged.updatedAt,
          });
          refreshPublishedMetadata(s);
        }
        return envelope(requestId, selfInstance, { revision: s.getCatalogRevision(), data: merged });
      }

      if (action === 'setPartitionCoverage') {
        const scope = String(payload.scope ?? '');
        const vector = isRecord(payload.vector) ? (payload.vector as VectorClock) : null;
        if (!scope || !vector) {
          return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'scope and vector required' } }, 400);
        }
        s.updatePartitionVector(scope, vector, typeof payload.complete === 'boolean' ? payload.complete : undefined);
        refreshPublishedMetadata(s);
        return envelope(requestId, selfInstance, { revision: s.getCatalogRevision(), data: { scope, vector } });
      }

      if (action === 'storeReplica') {
        if (!sid || !Array.isArray(payload.chunks)) {
          return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'sid and chunks required' } }, 400);
        }
        const repRes = s.storeVerifiedReplica({
          sid,
          writerEpoch: typeof payload.writerEpoch === 'number' ? payload.writerEpoch : 1,
          coveredRevision: typeof payload.coveredRevision === 'number' ? payload.coveredRevision : 0,
          coveredThroughTurn: typeof payload.coveredThroughTurn === 'string' ? payload.coveredThroughTurn : undefined,
          manifestDigest: typeof payload.manifestDigest === 'string' ? payload.manifestDigest : undefined,
          chunks: payload.chunks,
          replicaRefId: `replica:${self.deviceId}:${gatewayId}`,
        });
        if (!repRes.ok) {
          const status = repRes.code === 'not_found' ? 404 : 400;
          return envelope(requestId, selfInstance, { error: { code: repRes.code ?? 'invalid_replica', message: 'Replica verification failed' } }, status);
        }
        const updatedSession = s.getSession(sid, true);
        if (updatedSession) await replicaBridge?.publishSession(updatedSession);
        refreshPublishedMetadata(s);
        return envelope(requestId, selfInstance, {
          revision: s.getCatalogRevision(),
          data: { sid, verified: true, manifestDigest: repRes.manifestDigest },
        });
      }

      if (action === 'registerSession') {
        const workspaceRef = String(payload.workspaceRef ?? '').trim();
        const nativeWorkspaceId = String(payload.nativeWorkspaceId ?? workspaceRef).trim();
        const nativeSessionId = String(payload.nativeSessionId ?? '').trim();
        if (!workspaceRef || !nativeSessionId) {
          return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'workspaceRef and nativeSessionId required' } }, 400);
        }
        const runtimeId = typeof payload.runtimeId === 'string' && payload.runtimeId ? payload.runtimeId : defaultRuntimeId;
        const projectName = String(payload.projectName ?? (path.basename(workspaceRef) || workspaceRef));
        const { project, location } = s.registerProjectAndLocation({
          projectId,
          name: projectName,
          instance: { deviceId: self.deviceId, gatewayId, runtimeId },
          sourceDeviceName: deviceName,
          workspaceRef,
        });
        const { map } = s.resolveOrCreateSourceMap({
          gatewayId,
          runtimeId,
          nativeWorkspaceId,
          nativeSessionId,
          localDirectory: typeof payload.localDirectory === 'string' ? payload.localDirectory : workspaceRef,
        });
        const ts = now();
        const existing = s.getSession(map.sid, true);
        const upserted = s.upsertSessionLink({
          sid: map.sid,
          projectId: project.projectId,
          locationId: location.locationId,
          parentSid: typeof payload.parentSid === 'string' ? payload.parentSid : undefined,
          forkSourceSid: typeof payload.forkSourceSid === 'string' ? payload.forkSourceSid : undefined,
          title: typeof payload.title === 'string' ? payload.title : existing?.title ?? '',
          sourceDeviceName: deviceName,
          writer: {
            deviceId: self.deviceId,
            gatewayId,
            runtimeId,
            epoch: existing?.writer.epoch ?? 1,
          },
          contentRevision:
            typeof payload.contentRevision === 'number'
              ? payload.contentRevision
              : (existing?.contentRevision ?? 0) + 1,
          lastSettledTurn: typeof payload.lastSettledTurn === 'string' ? payload.lastSettledTurn : undefined,
          activityUpdatedAt: typeof payload.activityUpdatedAt === 'number' ? payload.activityUpdatedAt : ts,
          createdAt: typeof payload.createdAt === 'number' ? payload.createdAt : existing?.createdAt ?? ts,
          updatedAt: typeof payload.updatedAt === 'number' ? payload.updatedAt : ts,
          archivedAt: typeof payload.archivedAt === 'number' ? payload.archivedAt : existing?.archivedAt ?? 0,
        });
        if (typeof payload.lastSettledTurn === 'string' && payload.lastSettledTurn) {
          s.markSealChecked(upserted.session);
        }
        await replicaBridge?.publishProject(project);
        await replicaBridge?.publishSession(upserted.session);
        refreshPublishedMetadata(s);
        return envelope(requestId, selfInstance, {
          revision: s.getCatalogRevision(),
          data: { project, location, session: upserted.session },
        });
      }

      return envelope(requestId, selfInstance, { error: { code: 'unknown_action', message: `Unsupported mutate action: ${action}` } }, 400);
    }

    const sessionOpsDeps = {
      store: s,
      network: context.network,
      selfInstance,
      deviceName,
      spaceId,
      dataDir: context.dataDir,
      now,
      sessionSource: options.sessionSource,
      replicaBridge,
      registerWatchController,
      onSessionMutated: async (session: import('./types.ts').CatalogSessionRow) => {
        await replicaBridge?.publishSession(session);
        refreshPublishedMetadata(s);
      },
    };

    const isRemoteSessionForward = serviceNamespace !== undefined || !isSelfCaller;

    if (routePath === '/session/generate') {
      const sid = String(payload.sid ?? '');
      const session = s.getSession(sid);
      const resource = { sid, projectId: session?.projectId, locationId: session?.locationId };
      const denied = await checkAuth('session.write', resource) ?? await checkAuth('session.read', resource);
      if (denied) return denied;
      const accountScope = [self.issuerId, self.accountId, self.networkId].map(encodeURIComponent).join(':');
      if (!session || payload.accountScope !== accountScope || payload.deviceId !== session.writer.deviceId ||
          payload.gatewayId !== session.writer.gatewayId || (payload.writerEpoch !== undefined && payload.writerEpoch !== session.writer.epoch)) {
        return Response.json({ code: 'stale_session' }, { status: 409 });
      }
      if (typeof payload.prompt !== 'string' || !payload.prompt.trim()) return Response.json({ code: 'invalid_prompt' }, { status: 400 });
      const ctrl = new AbortController();
      const unregister = registerWatchController(caller.principal.deviceId, ctrl);
      const signal = AbortSignal.any([caller.signal, ctrl.signal]);
      try {
        const result = await handleSessionGenerate(sessionOpsDeps, session, payload.prompt, accountScope, isRemoteSessionForward, signal);
        if (closed || signal.aborted || s.getSession(sid)?.writer.epoch !== session.writer.epoch ||
            s.getPolicyState().revokedDevices.has(session.writer.deviceId)) return new Response(null, { status: 403 });
        return result;
      } finally { unregister(); }
    }

    // ---- Session open ----
    if (routePath === '/session/open') {
      const sid = String(payload.sid ?? '');
      const session = s.getSession(sid);
      const resource = { sid, projectId: session?.projectId, locationId: session?.locationId };
      const denied = await checkAuth('session.read', resource);
      if (denied) return denied;
      if (payload.localOnly === true && (payload.allowReplica !== true || payload.sealedOnly || payload.commandsOnly)) {
        return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'Expected a local replica read' } }, 400);
      }
      if (payload.sealedOnly === true) {
        const blocked = await checkAuth('session.replicate', resource);
        if (blocked) return blocked;
        if (!session?.lastSettledTurn || payload.seal !== session.lastSettledTurn || payload.writerEpoch !== session.writer.epoch) {
          return envelope(requestId, selfInstance, { error: { code: 'seal_unavailable', message: 'Seal unavailable' } }, 409);
        }
      }
      if (!sid) {
        return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'sid required' } }, 400);
      }
      const read = new AbortController();
      const unregister = registerWatchController(caller.principal.deviceId, read);
      const signal = AbortSignal.any([caller.signal, read.signal]);
      const res = await handleSessionOpen(sessionOpsDeps, {
        commandsOnly: payload.commandsOnly === true && payload.sealedOnly !== true,
        bodyPages,
        sealedOnly: payload.sealedOnly === true,
        after: typeof payload.after === 'string' ? payload.after : undefined,
        requestId,
        sid,
        before: typeof payload.before === 'string' ? payload.before : undefined,
        limit: typeof payload.limit === 'number' ? payload.limit : undefined,
        knownContentRevision: typeof payload.knownContentRevision === 'number' ? payload.knownContentRevision : undefined,
        knownWriterEpoch: typeof payload.knownWriterEpoch === 'number' ? payload.knownWriterEpoch : undefined,
        knownPageDigest: typeof payload.knownPageDigest === 'string' ? payload.knownPageDigest : undefined,
        localOnly: payload.localOnly === true,
        prefetch: payload.prefetch === true,
        allowReplica: typeof payload.allowReplica === 'boolean' ? payload.allowReplica : undefined,
        isRemoteForward: isRemoteSessionForward,
        caller: { ...caller, signal },
      }).finally(unregister);
      if (closed || signal.aborted) return new Response(null, { status: 403 });
      if (res.status === 200 && session && (s.getSession(sid)?.writer.epoch !== session.writer.epoch ||
          s.getPolicyState().revokedDevices.has(session.writer.deviceId))) {
        return new Response(null, { status: 403 });
      }
      if (res.status === 200 && !isSelfCaller) {
        const revoked = await checkAuth('session.read', resource) ??
          (payload.sealedOnly === true ? await checkAuth('session.replicate', resource) : null);
        if (revoked) return revoked;
        if (payload.cachePage === true && !payload.sealedOnly && session?.lastSettledTurn && res.body.data?.readOnly === false &&
            !await checkAuth('session.replicate', resource)) {
          return Response.json({ ...res.body, data: { ...res.body.data, replicaSeal: session.lastSettledTurn } });
        }
      }
      return Response.json(res.body, { status: res.status });
    }

    // ---- Session watch ----
    if (routePath === '/session/watch') {
      const sid = String(payload.sid ?? url.searchParams.get('sid') ?? '');
      const denied = await checkAuth('session.read', sid ? { sid } : undefined);
      if (denied) return denied;
      if (!sid) {
        return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'sid required' } }, 400);
      }
      const writerEpochRaw = payload.writerEpoch ?? (url.searchParams.get('writerEpoch') ? Number(url.searchParams.get('writerEpoch')) : undefined);
      const afterEventRaw = payload.afterEvent ?? (url.searchParams.get('afterEvent') ? Number(url.searchParams.get('afterEvent')) : undefined);
      const response = await handleSessionWatch(sessionOpsDeps, {
        requestId,
        sid,
        writerEpoch: typeof writerEpochRaw === 'number' && Number.isFinite(writerEpochRaw) ? writerEpochRaw : undefined,
        afterEvent: typeof afterEventRaw === 'number' && Number.isFinite(afterEventRaw) ? afterEventRaw : undefined,
        isRemoteForward: isRemoteSessionForward,
        caller,
      });
      if (response.ok && bodyPages && !isRemoteSessionForward && !caller.signal.aborted) {
        const session = s.getSession(sid);
        if (session && session.writer.deviceId !== self.deviceId && (writerEpochRaw === undefined || session.writer.epoch === writerEpochRaw)) {
          bodyPages.watch(session, caller.signal);
        }
      }
      return response;
    }

    // ---- Session command ----
    if (routePath === '/session/command') {
      const sid = typeof payload.sid === 'string' ? payload.sid : undefined;
      const projectId = typeof payload.projectId === 'string' ? payload.projectId : undefined;
      const locationId = typeof payload.locationId === 'string' ? payload.locationId : undefined;
      const kind = String(payload.kind ?? 'prompt') as import('./types.ts').CommandKind;
      if (isRecord(payload.body) && payload.body.inputMode === 'shell' && !isSelfCaller) {
        const session = sid ? s.getSession(sid) : undefined;
        const access = await options.getFleetAccess?.();
        if (!session || access !== 'full' || session.writer.gatewayId !== selfInstance.gatewayId || session.writer.deviceId !== self.deviceId) {
          return envelope(requestId, selfInstance, { error: { code: 'forbidden', message: 'Shell requires full access to the writer' } }, 403);
        }
      }
      const requiredOp: CatalogOperation = kind === 'approval' || kind === 'question' ? 'session.approve' : 'session.write';
      const denied = await checkAuth(requiredOp, { sid, projectId, locationId });
      if (denied) return denied;

      const res = await handleSessionCommand(sessionOpsDeps, {
        requestId,
        sid,
        projectId,
        locationId,
        commandId: String(payload.commandId ?? ''),
        writerEpoch: typeof payload.writerEpoch === 'number' ? payload.writerEpoch : undefined,
        kind,
        inputId: typeof payload.inputId === 'string' ? payload.inputId : undefined,
        pendingId: typeof payload.pendingId === 'string' ? payload.pendingId : undefined,
        expectedRevision: typeof payload.expectedRevision === 'number' ? payload.expectedRevision : undefined,
        body: isRecord(payload.body) ? payload.body : {},
        isRemoteForward: isRemoteSessionForward,
        caller,
      });
      return Response.json(res.body, { status: res.status });
    }

    // ---- Session receipt ----
    if (routePath === '/session/receipt') {
      const sid = typeof payload.sid === 'string' ? payload.sid : undefined;
      const projectId = typeof payload.projectId === 'string' ? payload.projectId : undefined;
      const locationId = typeof payload.locationId === 'string' ? payload.locationId : undefined;
      const denied = await checkAuth('session.read', { sid, projectId, locationId });
      if (denied) return denied;
      const res = await handleSessionReceipt(sessionOpsDeps, {
        requestId,
        sid,
        commandId: typeof payload.commandId === 'string' ? payload.commandId : undefined,
        projectId,
        locationId,
        createId: typeof payload.createId === 'string' ? payload.createId : undefined,
        isRemoteForward: isRemoteSessionForward,
        caller,
      });
      return Response.json(res.body, { status: res.status });
    }

    // ---- Session takeover ----
    if (routePath === '/session/takeover') {
      const sid = String(payload.sid ?? '');
      const action = String(payload.action ?? '') as 'freeze' | 'export' | 'retire' | 'activate' | 'fork';
      const requiredOp: CatalogOperation = action === 'fork' ? 'session.write' : 'session.takeover';
      const denied = await checkAuth(requiredOp, sid ? { sid } : undefined);
      if (denied) return denied;
      const res = await handleSessionTakeover(sessionOpsDeps, {
        requestId,
        action,
        sid,
        payload,
      });
      return Response.json(res.body, { status: res.status });
    }

    // ---- Workspace search (cross-node merge with explicit missingSources) ----
    if (routePath === '/workspace/search') {
      const denied = await checkAuth('workspace.search');
      if (denied) return denied;
      const query = String(payload.query ?? url.searchParams.get('query') ?? '').trim();
      if (!query) {
        return envelope(requestId, selfInstance, { error: { code: 'validation_error', message: 'query required' } }, 400);
      }
      const limit = typeof payload.limit === 'number' ? Math.min(Math.max(payload.limit, 1), 200) : 50;
      const cursor = typeof payload.cursor === 'string' ? payload.cursor : undefined;
      const directories = Array.isArray(payload.directories) ? (payload.directories as string[]) : undefined;

      type MergedHit = {
        readonly sid: string;
        readonly messageId?: string;
        readonly position?: number;
        readonly snippet: string;
        readonly title?: string;
        readonly score: number;
        readonly updatedAt?: number;
        readonly sourceDeviceName?: string;
        readonly gatewayId: string;
      };
      type MissingSource = {
        readonly gatewayId: string;
        readonly deviceId: string;
        readonly sourceDeviceName?: string;
        readonly reason: 'offline' | 'denied' | 'failed' | 'unconfigured';
      };

      const hitsByKey = new Map<string, MergedHit>();
      const missingSources: MissingSource[] = [];
      let allComplete = true;

      const addHit = (hit: MergedHit) => {
        const dedupKey = `${hit.sid}\0${hit.messageId ?? ''}\0${hit.position ?? -1}`;
        const existing = hitsByKey.get(dedupKey);
        if (!existing || hit.score > existing.score) {
          hitsByKey.set(dedupKey, hit);
        }
      };

      // 1. Local search
      if (options.sessionSource?.searchLocal) {
        try {
          const localRes = await options.sessionSource.searchLocal({
            query,
            directories,
            limit,
            cursor,
            signal: caller.signal,
          });
          if (!localRes.complete) allComplete = false;
          for (const h of localRes.hits) {
            const resolvedSid = h.sid ?? (h.nativeSessionId ? s.findSidByNativeSessionId(h.nativeSessionId) : null);
            if (!resolvedSid) continue;
            const sess = s.getSession(resolvedSid, true);
            addHit({
              sid: resolvedSid,
              ...(h.messageId ? { messageId: h.messageId } : {}),
              ...(typeof h.position === 'number' ? { position: h.position } : {}),
              snippet: h.snippet,
              ...(h.title ?? sess?.title ? { title: h.title ?? sess?.title } : {}),
              score: typeof h.score === 'number' ? h.score : 0.5,
              ...(typeof h.updatedAt === 'number' ? { updatedAt: h.updatedAt } : sess ? { updatedAt: sess.updatedAt } : {}),
              sourceDeviceName: sess?.sourceDeviceName ?? deviceName,
              gatewayId,
            });
          }
        } catch {
          allComplete = false;
          missingSources.push({
            gatewayId,
            deviceId: self.deviceId,
            sourceDeviceName: deviceName,
            reason: 'failed',
          });
        }
      }

      // 2. Fan out to authorized online remote workspace sources only for local owner top-level search
      if (serviceNamespace === undefined && isSelfCaller) {
        const policyState = s.getPolicyState();
        const remoteOffers = filterOffers({
          offers: context.network.list('workspace').filter((o) => o.instanceId !== self.instanceId),
          spaceId,
          now: now(),
          excludeDeviceIds: policyState.revokedDevices,
        });
        const onlineByGateway = new Map<string, (typeof remoteOffers)[number]>();
        for (const offer of remoteOffers) {
          const offerGw = typeof offer.metadata.gatewayId === 'string' ? offer.metadata.gatewayId : offer.instanceId;
          onlineByGateway.set(offerGw, offer);
        }

        const knownSources = s.listKnownSources().filter((src) => src.gatewayId !== gatewayId);
        const remoteTargets: Array<{ gatewayId: string; deviceId: string; sourceDeviceName?: string; offer: (typeof remoteOffers)[number] }> = [];
        const coveredGateways = new Set<string>([gatewayId]);

        for (const src of knownSources) {
          coveredGateways.add(src.gatewayId);
          const offer = onlineByGateway.get(src.gatewayId);
          if (!offer) {
            // Known source is offline -> MUST report in missingSources, never treat as zero hits!
            allComplete = false;
            missingSources.push({
              gatewayId: src.gatewayId,
              deviceId: src.deviceId,
              ...(src.sourceDeviceName ? { sourceDeviceName: src.sourceDeviceName } : {}),
              reason: 'offline',
            });
          } else {
            remoteTargets.push({ ...src, offer });
          }
        }

        // Also query any additional online workspace offers not yet in knownSources
        for (const [gw, offer] of onlineByGateway.entries()) {
          if (coveredGateways.has(gw)) continue;
          remoteTargets.push({
            gatewayId: gw,
            deviceId: offer.deviceId,
            sourceDeviceName: typeof offer.metadata.deviceName === 'string' ? offer.metadata.deviceName : undefined,
            offer,
          });
        }

        await Promise.all(
          remoteTargets.map(async (target) => {
            try {
              const req = new Request('http://yuri.internal/search', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ requestId, query, limit, cursor }),
                signal: caller.signal,
              });
              const res = await context.network.request([target.offer], req);
              if (res.status === 401 || res.status === 403) {
                allComplete = false;
                missingSources.push({
                  gatewayId: target.gatewayId,
                  deviceId: target.deviceId,
                  ...(target.sourceDeviceName ? { sourceDeviceName: target.sourceDeviceName } : {}),
                  reason: 'denied',
                });
                return;
              }
              if (!res.ok) {
                allComplete = false;
                missingSources.push({
                  gatewayId: target.gatewayId,
                  deviceId: target.deviceId,
                  ...(target.sourceDeviceName ? { sourceDeviceName: target.sourceDeviceName } : {}),
                  reason: 'failed',
                });
                return;
              }
              const parsed = (await res.json()) as CatalogEnvelope<{
                hits?: MergedHit[];
                complete?: boolean;
              }>;
              if (parsed.data?.complete === false) allComplete = false;
              for (const h of parsed.data?.hits ?? []) {
                addHit({
                  ...h,
                  sourceDeviceName: h.sourceDeviceName ?? target.sourceDeviceName,
                  gatewayId: h.gatewayId ?? target.gatewayId,
                });
              }
            } catch {
              allComplete = false;
              missingSources.push({
                gatewayId: target.gatewayId,
                deviceId: target.deviceId,
                ...(target.sourceDeviceName ? { sourceDeviceName: target.sourceDeviceName } : {}),
                reason: 'failed',
              });
            }
          }),
        );
      }

      const sortedHits = [...hitsByKey.values()]
        .sort((a, b) => b.score - a.score || (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.sid.localeCompare(b.sid))
        .slice(0, limit);
      const { coverage } = s.getPartitionCoverage();

      return envelope(requestId, selfInstance, {
        revision: s.getCatalogRevision(),
        coverage,
        complete: allComplete && missingSources.length === 0,
        data: {
          hits: sortedHits,
          complete: allComplete && missingSources.length === 0,
          missingSources,
        },
      });
    }

    return envelope(requestId, selfInstance, { error: { code: 'not_found', message: `Unknown catalog route: ${routePath}` } }, 404);
  };

  const unpublishFns: Array<() => void> = [];
  if (options.publishServices !== false) {
    const sessionMeta = {
      spaceId,
      protocolVersion: SWARM_CATALOG_PROTOCOL_VERSION,
      gatewayId,
      deviceName,
    };
    unpublishFns.push(
      context.network.publish('session', { ...sessionMeta, bodyReplica: 1, bodyHints: 1 }, (req, caller) => handleRequest(req, caller, 'session')),
      context.network.publish('workspace', { ...sessionMeta }, (req, caller) => handleRequest(req, caller, 'workspace')),
    );
  }

  return {
    spaceId,
    selfInstance,
    isMirrorReady() {
      return mirrorJoin.isMirrorReady();
    },
    getJoinProgress() {
      return mirrorJoin.getProgress();
    },
    getInitialJoinProgress: mirrorJoin.getInitialJoinProgress,
    async localPreviewRoot(locationId, principal, full) {
      const s = store;
      const row = s?.localPreviewRoot(locationId, self.deviceId, selfInstance.gatewayId);
      if (closed || !s || !row) return;
      const operation = full ? 'workspace.full' : 'workspace.read';
      const decision = await authorizeCaller(s, principal, operation, {}, { projectId: row.project_id, locationId });
      if (decision.allowed && !closed) return row.workspace_ref;
    },
    retryInitialJoin: mirrorJoin.retryInitialJoin,
    resolveKnowledgeSource(nativeId) {
      const sid = store?.findSidByNativeSessionId(nativeId);
      const session = sid && store?.getSession(sid);
      return session ? { catalogSid: session.sid, catalogProjectId: session.projectId } : undefined;
    },
    async ready() {
      await ensureStore();
    },
    handle: (request, caller) => handleRequest(request, caller),
    async reconcilePendingReceipts() {
      const s = await ensureStore();
      return reconcileAllPendingReceipts({
        store: s,
        network: context.network,
        selfInstance,
        deviceName,
        spaceId,
        dataDir: context.dataDir,
        now,
        sessionSource: options.sessionSource,
        replicaBridge,
        registerWatchController,
      });
    },
    async syncFromLocal(input) {
      const s = await ensureStore();
      return runSyncWithReplica(s, input);
    },
    async syncProjectsIncremental() {
      const s = await ensureStore();
      const res = await syncProjectsOnly({
        store: s,
        selfInstance,
        deviceName,
        listLocalProjects: options.listLocalProjects,
        onProjectChanged: async (project) => {
          if (closed) return;
          await replicaBridge?.publishProject(project);
          refreshPublishedMetadata(s);
        },
      });
      return { syncedProjects: res.syncedProjects, changedProjects: res.changedProjects };
    },
    async ingestSourceEvent(event) {
      const s = await ensureStore();
      await enqueueSourceEvent(s, event);
    },
    async close() {
      if (closed) return;
      closed = true;
      mirrorJoin.close();
      bodyPages?.close();
      unsubscribeSourceEvents?.();
      unsubscribeSourceEvents = null;
      abortDeviceWatches();
      replicaBridge?.close();
      replicaBridge = null;
      for (const unpub of unpublishFns.splice(0)) unpub();
      await initPromise.catch(() => undefined);
      await eventQueue.catch(() => undefined);
      if (ownedDb) {
        ownedDb.close();
        ownedDb = null;
      }
    },
  };
}
