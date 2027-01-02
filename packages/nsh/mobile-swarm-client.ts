import { nameOf, record, text, type Row } from './model';
import {
  buildVerifiedDeviceNameMap,
  normalizeSourceDeviceName,
  resolveVerifiedSourceDeviceName,
} from './session-source-device';
import {
  parseSwarmCatalogWatchFrame,
  parseSwarmScopeGeneration,
  encodeSwarmScopeGeneration,
  swarmAccountScopeKey,
  parseLiveState,
  parseSwarmTranscriptMessages,
  type SwarmCatalogLocationRow,
  type SwarmCatalogProjectRow,
  type SwarmCatalogSnapshot,
  type SwarmCatalogWatchFrame,
  type SwarmCreateSessionResult,
  type SwarmSessionCommandKind,
  type SwarmSessionCommandResult,
  type SwarmSessionOpenResult,
  type SwarmSessionReceiptStatus,
} from './swarm-catalog-client';
import { executeWithFailover, filterEligibleOffers, rankSwarmRoutes } from './swarm-selector';
import { mergeScopeVectors } from './swarm-vector';
import type {
  SwarmOpenStreamHandle,
  SwarmRouterTransport,
  SwarmServiceRouter,
} from './swarm-service-router';
import type { SwarmRoutesChangeEvent } from './swarm-bridge';
import {
  isSwarmError,
  SwarmError,
  type SwarmCatalogCollection,
  type SwarmCatalogSessionRow,
  type SwarmRoute,
  type SwarmScopeVectors,
  type SwarmServingInstance,
  type SwarmStatus,
} from './swarm-types';
import type { PageOperation } from './page-operations';
import type { RemoteRuntimeTarget } from './runtime-scope';
import { isMobileSwarmConnected, isMobileSwarmSelected, resolveMobileSwarmIdentity } from './mobile-swarm-home';

export type MobileSwarmRuntimeDeps = Readonly<{
  router: SwarmServiceRouter | null;
  transport: SwarmRouterTransport | null;
  startWatch?: (service: string, major?: number) => Promise<void>;
  hasWatched?: (service: string) => boolean;
  subscribeRoutes?: (listener: (event: SwarmRoutesChangeEvent) => void) => () => void;
  status: SwarmStatus;
}>;

export type MobileSwarmRuntimeOverrides = Partial<{
  router: SwarmServiceRouter | null;
  transport: SwarmRouterTransport | null;
  startWatch: (service: string, major?: number) => Promise<void>;
  hasWatched: (service: string) => boolean;
  subscribeRoutes: (listener: (event: SwarmRoutesChangeEvent) => void) => () => void;
  status: SwarmStatus;
}>;

export type MobileSwarmMirrorAvailability = Readonly<{
  readyRoutes: readonly SwarmRoute[];
  hasSyncingMirror: boolean;
  hasAnyCatalogOffer: boolean;
}>;

export type MobileSwarmWriterTarget = Readonly<{
  deviceId: string;
  instanceId: string;
}>;

export type MobileSwarmCatalogSnapshot = SwarmCatalogSnapshot & Readonly<{
  fromCache: boolean;
  offline: boolean;
  servedBy: string | null;
  archives: readonly SwarmCatalogSessionRow[];
  updatedAt: number;
}>;

export const EMPTY_MOBILE_SWARM_CATALOG_SNAPSHOT: MobileSwarmCatalogSnapshot = Object.freeze({
  active: false,
  revision: 0,
  complete: true,
  missingScopes: Object.freeze([]),
  coverage: Object.freeze({}),
  projects: Object.freeze([]),
  sessions: Object.freeze([]),
  tasks: Object.freeze([]),
  archives: Object.freeze([]),
  fromCache: false,
  offline: false,
  servedBy: null,
  updatedAt: 0,
});

const activeWatchFlights = new WeakMap<object, Map<string, Promise<void>>>();

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function optionalFinitePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function buildMobileVerifiedDeviceNames(status: SwarmStatus): ReadonlyMap<string, string> {
  return buildVerifiedDeviceNameMap(
    status.devices.map(d => ({
      deviceId: d.deviceId,
      name: d.name === d.deviceId ? '' : d.name,
      online: d.online,
    })),
  );
}

/**
 * Ensures Tandem discovery watch is active for the requested named service.
 * Deduplicates concurrent watch starts per transport instance.
 */
export async function ensureMobileSwarmServiceWatch(
  deps: MobileSwarmRuntimeDeps,
  service: 'catalog' | 'session' | 'workspace',
  force = false,
): Promise<void> {
  if (!deps.startWatch || !deps.transport) return;
  if (!force && (deps.transport.listRoutes(service).length > 0 || deps.hasWatched?.(service) === true)) return;
  let flights = activeWatchFlights.get(deps.transport);
  if (!flights) {
    flights = new Map();
    activeWatchFlights.set(deps.transport, flights);
  }
  const existing = flights.get(service);
  if (existing) return existing;
  const work = deps
    .startWatch(service, 1)
    .catch(() => {})
    .finally(() => {
      if (flights?.get(service) === work) flights.delete(service);
    });
  flights.set(service, work);
  await work;
}

function parseLocationRow(
  raw: unknown,
  verifiedDeviceNames?: ReadonlyMap<string, string>,
): SwarmCatalogLocationRow | null {
  const r = record(raw);
  const locationId = text(r.locationId).trim();
  const projectId = text(r.projectId).trim();
  const workspaceRef = text(r.workspaceRef).trim();
  const inst = record(r.instance);
  const deviceId = text(inst.deviceId).trim();
  const gatewayId = text(inst.gatewayId).trim();
  const runtimeId = text(inst.runtimeId).trim() || 'default';
  if (!locationId || !projectId || !deviceId || !gatewayId) return null;
  const explicit = text(r.sourceDeviceName).trim();
  const sanitizedExplicit = explicit && explicit !== deviceId ? explicit : undefined;
  const sourceDeviceName = resolveVerifiedSourceDeviceName({
    sourceDeviceName: sanitizedExplicit,
    sourceDeviceId: deviceId,
    verifiedDeviceNames,
  });
  return {
    locationId,
    spaceId: text(r.spaceId),
    projectId,
    instance: { deviceId, gatewayId, runtimeId },
    ...(sourceDeviceName ? { sourceDeviceName } : {}),
    workspaceRef: workspaceRef || projectId,
    ...(text(r.checkoutRef).trim() ? { checkoutRef: text(r.checkoutRef).trim() } : {}),
    ...(text(r.label).trim() ? { label: text(r.label).trim() } : {}),
    createdAt: finiteNumber(r.createdAt),
    updatedAt: finiteNumber(r.updatedAt),
  };
}

function parseProjectRow(
  raw: unknown,
  verifiedDeviceNames?: ReadonlyMap<string, string>,
): SwarmCatalogProjectRow | null {
  const r = record(raw);
  const projectId = text(r.projectId).trim();
  const name = text(r.name).trim();
  if (!projectId) return null;
  const locations = Array.isArray(r.locations)
    ? r.locations
        .map(loc => parseLocationRow(loc, verifiedDeviceNames))
        .filter((loc): loc is SwarmCatalogLocationRow => loc !== null)
    : [];
  const locationIds = Array.isArray(r.locationIds)
    ? r.locationIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : locations.map(loc => loc.locationId);
  return {
    projectId,
    spaceId: text(r.spaceId),
    name: name || (locations[0]?.workspaceRef ? nameOf(locations[0].workspaceRef) : projectId),
    ...(text(r.iconRef).trim() ? { iconRef: text(r.iconRef).trim() } : {}),
    ...(text(r.color).trim() ? { color: text(r.color).trim() } : {}),
    locationIds,
    locations,
    createdAt: finiteNumber(r.createdAt),
    updatedAt: finiteNumber(r.updatedAt),
    archivedAt: finiteNumber(r.archivedAt),
    revision: finiteNumber(r.revision),
    anchor: text(r.anchor) || projectId,
  };
}

function parseSessionRow(
  raw: unknown,
  verifiedDeviceNames?: ReadonlyMap<string, string>,
): SwarmCatalogSessionRow | null {
  const r = record(raw);
  const sid = text(r.sid).trim();
  const projectId = text(r.projectId).trim();
  const writerRec = record(r.writer);
  const deviceId = text(writerRec.deviceId).trim();
  const gatewayId = text(writerRec.gatewayId).trim();
  const runtimeId = text(writerRec.runtimeId).trim() || 'default';
  const epoch = Math.max(1, Math.floor(finiteNumber(writerRec.epoch, 1)));
  if (!sid || !deviceId || !gatewayId) return null;
  const explicit = text(r.sourceDeviceName).trim();
  const sanitizedExplicit = explicit && explicit !== deviceId ? explicit : undefined;
  const sourceDeviceName = resolveVerifiedSourceDeviceName({
    sourceDeviceName: sanitizedExplicit,
    sourceDeviceId: deviceId,
    verifiedDeviceNames,
  });
  const pinnedAt = optionalFinitePositive(r.pinnedAt);
  const taskArchivedAt = optionalFinitePositive(r.taskArchivedAt);
  const projectArchivedAt = optionalFinitePositive(r.projectArchivedAt);
  return {
    sid,
    spaceId: text(r.spaceId),
    projectId: projectId || `swarm:${deviceId}`,
    locationId: text(r.locationId),
    ...(text(r.parentSid).trim() ? { parentSid: text(r.parentSid).trim() } : {}),
    ...(text(r.forkSourceSid).trim() ? { forkSourceSid: text(r.forkSourceSid).trim() } : {}),
    title: text(r.title),
    ...(sourceDeviceName ? { sourceDeviceName } : {}),
    writer: { deviceId, gatewayId, runtimeId, epoch },
    contentRevision: finiteNumber(r.contentRevision),
    ...(text(r.lastSettledTurn).trim() ? { lastSettledTurn: text(r.lastSettledTurn).trim() } : {}),
    activityUpdatedAt: finiteNumber(r.activityUpdatedAt) || finiteNumber(r.updatedAt) || finiteNumber(r.createdAt),
    createdAt: finiteNumber(r.createdAt),
    updatedAt: finiteNumber(r.updatedAt) || finiteNumber(r.activityUpdatedAt),
    archivedAt: finiteNumber(r.archivedAt),
    ...(pinnedAt !== undefined ? { pinnedAt } : {}),
    ...(taskArchivedAt !== undefined ? { taskArchivedAt } : {}),
    ...(projectArchivedAt !== undefined ? { projectArchivedAt } : {}),
    readWatermark: finiteNumber(r.readWatermark),
    manualUnread: r.manualUnread === true,
    hasReplica: r.hasReplica === true,
    replicaRefs: Array.isArray(r.replicaRefs)
      ? r.replicaRefs.filter((v): v is string => typeof v === 'string' && v.length > 0)
      : [],
    partitionScope: text(r.partitionScope),
    ...(r.readOnly === true ? { readOnly: true } : {}),
    anchor: text(r.anchor) || sid,
  };
}

export function inspectMobileSwarmCatalogRoutes(
  deps: MobileSwarmRuntimeDeps,
  options?: { affinityInstanceId?: string; checkCoverage?: boolean },
): MobileSwarmMirrorAvailability {
  const statusSyncing =
    deps.status.mirrorReady === false ||
    deps.status.devices.some(device => device.online && device.mirrorReady === false);
  const transport = deps.transport;
  if (!transport) {
    return {
      readyRoutes: [],
      hasSyncingMirror: isMobileSwarmConnected(deps.status) && statusSyncing,
      hasAnyCatalogOffer: false,
    };
  }
  const now = transport.now ? transport.now() : Date.now();
  const routes = transport.listRoutes('catalog');
  const seenCoverage = options?.checkCoverage ? deps.router?.state().seenCoverage : undefined;
  const filtered = filterEligibleOffers(
    routes.map(r => r.offer),
    {
      service: 'catalog',
      now,
      requiredMajor: 1,
      requireMirrorReady: true,
      ...(seenCoverage && Object.keys(seenCoverage).length > 0 ? { minimumCoverage: seenCoverage } : {}),
    },
  );
  const readyOffers = new Set(filtered.ready);
  const activeInstances = deps.router?.state().activeCatalogInstances;
  const affinityInstanceId =
    options?.affinityInstanceId ??
    activeInstances?.sessions ??
    activeInstances?.projects ??
    (activeInstances ? Object.values(activeInstances)[0] : undefined);
  const env = transport.networkEnvironment();
  const readyRoutes = rankSwarmRoutes(
    routes.filter(r => readyOffers.has(r.offer)),
    {
      now,
      env,
      ...(affinityInstanceId ? { affinityInstanceId } : {}),
    },
  );
  const liveCatalogRoutes = routes.filter(
    r => r.offer.service === 'catalog' && r.offer.expiresAt > now && r.expiresAt > now && (r.offer.major ?? 1) === 1,
  );
  const hasExplicitUnreadyOffer = liveCatalogRoutes.some(r => r.offer.metadata.mirrorReady === false);
  const catchingUpOffers = new Set(filtered.catchingUp.map(entry => entry.offer));
  const hasCatchingUpRoute =
    catchingUpOffers.size > 0 &&
    rankSwarmRoutes(
      routes.filter(r => catchingUpOffers.has(r.offer)),
      { now, env },
    ).length > 0;
  return {
    readyRoutes,
    hasSyncingMirror:
      readyRoutes.length === 0 &&
      isMobileSwarmConnected(deps.status) &&
      (hasExplicitUnreadyOffer || hasCatchingUpRoute || statusSyncing),
    hasAnyCatalogOffer: liveCatalogRoutes.length > 0,
  };
}

function selectRankedCatalogRoutes(
  deps: MobileSwarmRuntimeDeps,
  options?: { affinityInstanceId?: string },
) {
  return inspectMobileSwarmCatalogRoutes(deps, options).readyRoutes;
}

export async function lookupMobileSession(deps: MobileSwarmRuntimeDeps, sid: string | string[], current: () => boolean) {
  const transport = deps.transport;
  if (!transport || !isMobileSwarmConnected(deps.status) || !current()) return;
  if (!selectRankedCatalogRoutes(deps).length) await ensureMobileSwarmServiceWatch(deps, 'catalog', true);
  for (const route of selectRankedCatalogRoutes(deps)) {
    if (!current()) return;
    try {
      const response = await transport.request(route, { service: 'catalog', method: 'POST', path: '/lookup', body: Array.isArray(sid) ? { sids: sid } : { sid } });
      if (response.status === 401 || response.status === 403) return;
      if (response.status === 200 && current()) return response.body;
    } catch { /* A read-only lookup can retry another eligible catalog replica. */ }
  }
}

/** A user-picked computer may fail over between paths, never to a different device. */
export async function connectMobileCatalogDevice(deps: MobileSwarmRuntimeDeps, deviceId: string, current: () => boolean) {
  const transport = deps.transport;
  if (!transport || !isMobileSwarmConnected(deps.status) || !current() || deviceId === deps.status.self?.deviceId ||
      !deps.status.devices.some(device => device.deviceId === deviceId)) return false;
  const routes = () => selectRankedCatalogRoutes(deps).filter(route => route.offer.deviceId === deviceId);
  if (!routes().length) await ensureMobileSwarmServiceWatch(deps, 'catalog', true);
  for (const route of routes()) {
    if (!current()) return false;
    try {
      const result = await transport.request(route, {
        service: 'catalog', method: 'POST', path: '/page', body: { collection: 'projects', limit: 1 },
      });
      if (result.status === 401 || result.status === 403) return false;
      if (result.status >= 200 && result.status < 300) {
        const body = record(result.body);
        if (body.complete === false || record(body.data).preserved === true) continue;
        const serving = record(body.servingInstance);
        return current() && serving.deviceId === deviceId && serving.gatewayId === route.offer.instanceId;
      }
    } catch { /* Try the next eligible path to this same computer. */ }
  }
  return false;
}

function selectMobileRoutes(
  deps: MobileSwarmRuntimeDeps,
  target?: MobileSwarmWriterTarget,
  allowReadOnlyReplica = false,
  service: 'session' | 'workspace' = 'session',
) {
  const transport = deps.transport;
  if (!transport) return [];
  const now = transport.now ? transport.now() : Date.now();
  const routes = transport.listRoutes(service);
  const filtered = filterEligibleOffers(
    routes.map(r => r.offer),
    {
      service,
      now,
      ...(target ? { targetDeviceId: target.deviceId, targetInstanceId: target.instanceId } : {}),
      allowReadOnlyReplica,
    },
  );
  const readyOffers = new Set(filtered.ready);
  return rankSwarmRoutes(
    routes.filter(r => readyOffers.has(r.offer)),
    {
      now,
      env: transport.networkEnvironment(),
      ...(target ? { affinityInstanceId: target.instanceId } : {}),
    },
  );
}

export function mobileWorkspaceRequest(remote: RemoteRuntimeTarget | undefined, deps: () => MobileSwarmRuntimeDeps, current: () => boolean): PageOperation['request'] {
  const owner = swarmAccountScopeKey(resolveMobileSwarmIdentity(deps().status));
  return async (path, method = 'GET', body) => {
    const route = path.split('?')[0] ?? '';
    const read = method === 'GET' && /^\/api\/(fs\/(stat|list|find)|git\/(status|diff|file-diff)|shell(\/[\w-]+(\/output)?)?|voice\/settings)$/.test(route);
    const stop = method === 'DELETE' && /^\/api\/shell\/[\w-]+$/.test(route);
    if (!remote || (!read && !stop) || body != null) throw new Error('swarm_legacy_http_unsupported');
    const runtime = deps();
    const scope = parseSwarmScopeGeneration(remote.scopeGeneration);
    const account = swarmAccountScopeKey(resolveMobileSwarmIdentity(runtime.status));
    const valid = () => {
      const latest = deps();
      return current() && runtime.transport === latest.transport && isMobileSwarmConnected(latest.status) &&
        runtime.status.membershipEpoch === latest.status.membershipEpoch && account === swarmAccountScopeKey(resolveMobileSwarmIdentity(latest.status));
    };
    if (!runtime.transport || !account || owner !== account || !scope.locationId || !remote.hostId || !remote.instanceId ||
        (scope.accountScope && account !== scope.accountScope) || !valid()) throw new Error('stale_host');
    const writer = { deviceId: remote.hostId, instanceId: remote.instanceId };
    const select = () => selectMobileRoutes(runtime, writer, false, 'workspace')[0];
    let selected = select();
    if (!selected) {
      await ensureMobileSwarmServiceWatch(runtime, 'workspace', true);
      selected = select();
    }
    if (!selected || !valid()) throw new Error('host_unavailable');
    const result = await runtime.transport.request(selected, { service: 'workspace', path, method: stop ? 'DELETE' : 'GET', headers: {
      'x-yuri-target-instance': writer.instanceId,
      'x-yuri-target-scope-generation': encodeSwarmScopeGeneration(scope.runtimeId, scope.writerEpoch, scope.locationId, account),
    } });
    if (!valid()) throw new Error('stale_host');
    if (result.status < 200 || result.status >= 300) throw Object.assign(new Error(`http_${result.status}`), { status: result.status });
    return result.body;
  };
}

/**
 * Synchronously reads cached catalog pages already hydrated inside `SwarmServiceRouter`
 * so mobile ProjectsHome can render immediately on reopen/offline for the SAME authorized account
 * without blank loading flashes or falling back to legacy pairing.
 * Returns `null` immediately if Swarm is revoked, signed out, or unselected.
 */
export function readCachedMobileSwarmCatalogSnapshot(
  deps: MobileSwarmRuntimeDeps,
): MobileSwarmCatalogSnapshot | null {
  if (!deps.router || !isMobileSwarmSelected(deps.status)) return null;
  const verified = buildMobileVerifiedDeviceNames(deps.status);
  const cachedProjects = deps.router.getCachedPage('projects');
  const cachedSessions = deps.router.getCachedPage('sessions');
  const cachedTasks = deps.router.getCachedPage('tasks');
  const cachedArchives = deps.router.getCachedPage('archives');
  const hasAny =
    cachedProjects.items.length > 0 ||
    cachedSessions.items.length > 0 ||
    cachedTasks.items.length > 0 ||
    cachedArchives.items.length > 0;
  if (!hasAny) return null;

  const projects = cachedProjects.items
    .map(item => parseProjectRow(item, verified))
    .filter((p): p is SwarmCatalogProjectRow => p !== null);
  const sessions = cachedSessions.items
    .map(item => parseSessionRow(item, verified))
    .filter((s): s is SwarmCatalogSessionRow => s !== null);
  const tasks = cachedTasks.items
    .map(item => parseSessionRow(item, verified))
    .filter((s): s is SwarmCatalogSessionRow => s !== null);
  const archives = cachedArchives.items
    .map(item => parseSessionRow(item, verified))
    .filter((s): s is SwarmCatalogSessionRow => s !== null);
  const state = deps.router.state();
  const updatedAt = Math.max(
    cachedProjects.updatedAt,
    cachedSessions.updatedAt,
    cachedTasks.updatedAt,
    cachedArchives.updatedAt,
    state.lastUpdatedAt,
  );
  const online = isMobileSwarmConnected(deps.status);
  return {
    active: true,
    revision: updatedAt,
    // Persisted pages are bounded and cannot prove current mirror coverage.
    complete: false,
    missingScopes: state.missingScopes,
    coverage: state.seenCoverage,
    projects,
    sessions,
    tasks,
    archives,
    fromCache: true,
    offline: !online || state.offline,
    servedBy: Object.values(state.activeCatalogInstances)[0] ?? null,
    updatedAt,
  };
}

async function fetchCollectionViaRouter(
  router: SwarmServiceRouter,
  collection: SwarmCatalogCollection,
  limit: number,
  maxPages?: number,
) {
  const res = await router.queryCatalogCollection({
    collection,
    limit,
    ...(maxPages !== undefined ? { maxPages } : {}),
  });
  return {
    items: res.items as readonly unknown[],
    fromCache: res.fromCache,
    offline: res.offline,
    complete: res.complete,
    servedBy: res.servedBy,
    updatedAt: res.updatedAt,
    missingScopes: [...res.missingScopes],
    coverage: res.coverage,
  };
}

export async function fetchMobileSwarmCatalogSnapshot(
  deps: MobileSwarmRuntimeDeps,
  options: { maxPages?: number; limit?: number; includeArchives?: boolean; forceWatch?: boolean } = {},
): Promise<MobileSwarmCatalogSnapshot> {
  if (!deps.router || !isMobileSwarmConnected(deps.status)) {
    return EMPTY_MOBILE_SWARM_CATALOG_SNAPSHOT;
  }
  await ensureMobileSwarmServiceWatch(deps, 'catalog', options.forceWatch === true);

  const maxPages = options.maxPages;
  const limit = options.limit ?? 100;
  const verified = buildMobileVerifiedDeviceNames(deps.status);

  try {
    const [projectsPage, sessionsPage, tasksPage, archivesPage] = await Promise.all([
      fetchCollectionViaRouter(deps.router, 'projects', limit, maxPages),
      fetchCollectionViaRouter(deps.router, 'sessions', limit, maxPages),
      fetchCollectionViaRouter(deps.router, 'tasks', limit, maxPages).catch(error => {
        if (isSwarmError(error) && (error.code === 'revoked' || error.code === 'denied')) throw error;
        const cachedTasks = deps.router!.getCachedPage('tasks');
        return {
          items: cachedTasks.items as readonly unknown[],
          fromCache: true,
          offline: false,
          complete: false,
          servedBy: null,
          updatedAt: cachedTasks.updatedAt,
          missingScopes: ['tasks'],
          coverage: {} as SwarmScopeVectors,
        };
      }),
      options.includeArchives
        ? fetchCollectionViaRouter(deps.router, 'archives', limit, maxPages).catch(error => {
            if (isSwarmError(error) && (error.code === 'revoked' || error.code === 'denied')) throw error;
            const cachedArchives = deps.router!.getCachedPage('archives');
            return {
              items: cachedArchives.items as readonly unknown[],
              fromCache: true,
              offline: false,
              complete: false,
              servedBy: null,
              updatedAt: cachedArchives.updatedAt,
              missingScopes: ['archives'],
              coverage: {} as SwarmScopeVectors,
            };
          })
        : Promise.resolve({
            items: [] as readonly unknown[],
            fromCache: false,
            offline: false,
            complete: true,
            servedBy: null,
            updatedAt: 0,
            missingScopes: [] as string[],
            coverage: {} as SwarmScopeVectors,
          }),
    ]);

    const seenProjects = new Map<string, SwarmCatalogProjectRow>();
    for (const item of projectsPage.items) {
      const parsed = parseProjectRow(item, verified);
      if (parsed && !seenProjects.has(parsed.projectId)) {
        seenProjects.set(parsed.projectId, parsed);
      }
    }

    const seenSessions = new Map<string, SwarmCatalogSessionRow>();
    for (const item of sessionsPage.items) {
      const parsed = parseSessionRow(item, verified);
      if (parsed && !seenSessions.has(parsed.sid)) {
        seenSessions.set(parsed.sid, parsed);
      }
    }

    const seenTasks = new Map<string, SwarmCatalogSessionRow>();
    for (const item of tasksPage.items) {
      const parsed = parseSessionRow(item, verified);
      if (parsed && !seenTasks.has(parsed.sid)) {
        seenTasks.set(parsed.sid, parsed);
      }
    }

    const seenArchives = new Map<string, SwarmCatalogSessionRow>();
    for (const item of archivesPage.items) {
      const parsed = parseSessionRow(item, verified);
      if (parsed && !seenArchives.has(parsed.sid)) {
        seenArchives.set(parsed.sid, parsed);
      }
    }

    const missingScopes = [
      ...new Set([
        ...projectsPage.missingScopes,
        ...sessionsPage.missingScopes,
        ...tasksPage.missingScopes,
        ...archivesPage.missingScopes,
      ]),
    ];

    const updatedAt = Math.max(
      projectsPage.updatedAt,
      sessionsPage.updatedAt,
      tasksPage.updatedAt,
      archivesPage.updatedAt,
    );

    const mergedCoverage = mergeScopeVectors(
      mergeScopeVectors(projectsPage.coverage, sessionsPage.coverage),
      mergeScopeVectors(tasksPage.coverage, archivesPage.coverage),
    );

    return {
      active: true,
      revision: updatedAt,
      complete: projectsPage.complete && sessionsPage.complete && tasksPage.complete && archivesPage.complete,
      missingScopes,
      coverage: mergedCoverage,
      projects: [...seenProjects.values()],
      sessions: [...seenSessions.values()],
      tasks: [...seenTasks.values()],
      archives: [...seenArchives.values()],
      fromCache: projectsPage.fromCache && sessionsPage.fromCache && tasksPage.fromCache,
      offline: projectsPage.offline && sessionsPage.offline,
      servedBy: sessionsPage.servedBy ?? projectsPage.servedBy ?? tasksPage.servedBy ?? null,
      updatedAt,
    };
  } catch (error) {
    if (isSwarmError(error) && (error.code === 'revoked' || error.code === 'denied')) {
      throw error;
    }
    const cached = readCachedMobileSwarmCatalogSnapshot(deps);
    if (cached) {
      return {
        ...cached,
        offline: true,
        error: error instanceof Error ? error.message : String(error ?? 'catalog_read_failed'),
      };
    }
    return {
      ...EMPTY_MOBILE_SWARM_CATALOG_SNAPSHOT,
      active: false,
      complete: false,
      offline: true,
      error: error instanceof Error ? error.message : String(error ?? 'catalog_read_failed'),
    };
  }
}

export function subscribeMobileSwarmCatalogWatch(
  deps: MobileSwarmRuntimeDeps,
  callbacks: {
    onSelected?: (route: SwarmRoute) => void;
    onReady?: () => void;
    onFrame: (frame: SwarmCatalogWatchFrame) => void;
    onClosed?: (reason?: string) => void;
  },
): () => void {
  if (!deps.transport || !isMobileSwarmConnected(deps.status)) {
    return () => {};
  }
  const ranked = selectRankedCatalogRoutes(deps);
  const chosen = ranked[0];
  if (!chosen) return () => {};
  callbacks.onSelected?.(chosen);
  let active = true;
  const handle: SwarmOpenStreamHandle = deps.transport.openStream(
    chosen,
    { service: 'catalog', method: 'GET', path: '/watch' },
    {
      onReady() {
        if (!active) {
          handle.close();
          return;
        }
        callbacks.onReady?.();
      },
      onEvent(frame) {
        if (!active) return;
        const parsed = parseSwarmCatalogWatchFrame(JSON.stringify(frame.data ?? {}), frame.type);
        if (parsed) callbacks.onFrame(parsed);
      },
      onClosed(reason) {
        if (!active) return;
        active = false;
        callbacks.onClosed?.(reason);
      },
    },
  );
  return () => {
    if (!active) return;
    active = false;
    handle.close();
  };
}

export async function mutateMobileSwarmCatalog(
  deps: MobileSwarmRuntimeDeps,
  payload: Record<string, unknown>,
): Promise<boolean> {
  if (!deps.transport || !isMobileSwarmConnected(deps.status)) return false;
  await ensureMobileSwarmServiceWatch(deps, 'catalog');
  const ranked = selectRankedCatalogRoutes(deps);
  if (ranked.length === 0) return false;
  try {
    await executeWithFailover(ranked, async route => {
      const res = await deps.transport!.request(route, {
        service: 'catalog',
        method: 'POST',
        path: '/mutate',
        body: payload,
      });
      if (res.status === 401 || res.status === 403) {
        throw new SwarmError('denied', `Catalog mutate denied (${res.status})`);
      }
      if (res.status < 200 || res.status >= 300) {
        throw new SwarmError('unavailable', `Catalog mutate HTTP ${res.status}`);
      }
      return res;
    });
    return true;
  } catch {
    return false;
  }
}

function parseOpenResult(
  rawBody: unknown,
  fallbackSid: string,
  forceReadOnly = false,
  hasBefore = false,
): SwarmSessionOpenResult {
  const envelope = record(rawBody);
  const data = record(envelope.data);
  const sid = text(data.sid).trim() || fallbackSid;
  const messages = parseSwarmTranscriptMessages(data.page);
  const nextRaw = text(data.next).trim();
  const sourceDeviceName = normalizeSourceDeviceName(text(data.sourceDeviceName) || undefined);
  if (sid !== fallbackSid || envelope.error) throw new SwarmError('unavailable', 'Session open mismatch');
  const readOnly = forceReadOnly || data.readOnly === true || data.executionAvailable === false;
  const pageDigest = !readOnly && !hasBefore && typeof data.pageDigest === 'string' ? data.pageDigest.trim() : '';
  return {
    sid,
    messages,
    ...(pageDigest ? { pageDigest } : {}),
    ...(!readOnly && typeof data.replicaSeal === 'string' && data.replicaSeal && { replicaSeal: data.replicaSeal }),
    unchanged: data.unchanged === true,
    next: nextRaw || null,
    writerEpoch: Math.max(1, Math.floor(finiteNumber(data.writerEpoch, 1))),
    contentRevision: finiteNumber(data.contentRevision),
    eventCut: typeof data.eventCut === 'number' && Number.isFinite(data.eventCut) ? data.eventCut : null,
    liveState: readOnly ? undefined : parseLiveState(data.liveState),
    ...(!readOnly && Array.isArray(data.commands) && { commands: data.commands.map(record) }),
    readOnly,
    ...(sourceDeviceName ? { sourceDeviceName } : {}),
    ...(envelope.servingInstance ? { servingInstance: envelope.servingInstance as SwarmServingInstance } : {}),
  };
}

/**
 * Single-hop `POST /open` directly against the authoritative writer's `'session'` named service.
 * Only when the writer is unreachable/offline and `allowReplica !== false` does it fall back
 * to a verified read-only replica (`readOnly: true`, never fabricating `liveState`).
 */
export async function openMobileSwarmSessionPage(
  deps: MobileSwarmRuntimeDeps,
  target: MobileSwarmWriterTarget,
  input: {
    commandsOnly?: boolean;
    sid: string;
    before?: string;
    limit?: number;
    knownContentRevision?: number;
    knownWriterEpoch?: number;
    knownPageDigest?: string;
    allowReplica?: boolean;
  },
): Promise<SwarmSessionOpenResult> {
  if (!deps.transport || !isMobileSwarmConnected(deps.status)) {
    throw new SwarmError('unavailable', 'Swarm transport unavailable');
  }

  let writerRoutes = selectMobileRoutes(deps, target, false);
  if (writerRoutes.length === 0) {
    await ensureMobileSwarmServiceWatch(deps, 'session', true);
    writerRoutes = selectMobileRoutes(deps, target, false);
  }

  const basePayload: Record<string, unknown> = {
    sid: input.sid,
    ...(input.commandsOnly && { commandsOnly: true }),
    ...(input.before ? { before: input.before } : {}),
    ...(typeof input.limit === 'number' ? { limit: input.limit } : {}),
  };
  const writerPayload: Record<string, unknown> = {
    ...basePayload,
    ...(!input.commandsOnly && { cachePage: true }),
    ...(typeof input.knownContentRevision === 'number' ? { knownContentRevision: input.knownContentRevision } : {}),
    ...(typeof input.knownWriterEpoch === 'number' ? { knownWriterEpoch: input.knownWriterEpoch } : {}),
    ...(typeof input.knownPageDigest === 'string' && input.knownPageDigest ? { knownPageDigest: input.knownPageDigest } : {}),
    allowReplica: false,
  };

  let lastWriterError: unknown = null;
  if (writerRoutes.length > 0 && input.allowReplica !== true) {
    try {
      const response = await executeWithFailover(writerRoutes, async route => {
        const res = await deps.transport!.request<Record<string, unknown>>(route, {
          service: 'session',
          method: 'POST',
          path: '/open',
          body: writerPayload,
        });
        if (res.status === 401 || res.status === 403) {
          throw new SwarmError('denied', `Session open denied (${res.status})`);
        }
        if (res.status === 404) {
          throw Object.assign(new Error('Session not found'), { status: 404, code: 'not_found' });
        }
        if (res.status < 200 || res.status >= 300) {
          const err = record(record(res.body).error);
          throw Object.assign(
            new SwarmError('unavailable', text(err.message) || `Session open HTTP ${res.status}`),
            { status: res.status, code: text(err.code) || 'unavailable' },
          );
        }
        return res;
      });
      return parseOpenResult(response.body, input.sid, false, Boolean(input.before));
    } catch (error) {
      if (
        (isSwarmError(error) && (error.code === 'denied' || error.code === 'revoked' || error.code === 'cancelled')) ||
        record(error).status === 404
      ) {
        throw error;
      }
      lastWriterError = error;
    }
  }

  // Verified read-only replica fallback when authoritative writer is offline/unreachable.
  if (input.allowReplica !== false) {
    const replicaRoutes = selectMobileRoutes(deps, undefined, true).filter(
      r => !(r.offer.deviceId === target.deviceId && r.offer.instanceId === target.instanceId),
    );
    if (replicaRoutes.length > 0) {
      try {
        const response = await executeWithFailover(replicaRoutes, async route => {
          const res = await deps.transport!.request<Record<string, unknown>>(route, {
            service: 'session',
            method: 'POST',
            path: '/open',
            body: { ...basePayload, allowReplica: true },
          });
          if (res.status === 401 || res.status === 403) {
            throw new SwarmError('denied', `Replica open denied (${res.status})`);
          }
          if (res.status < 200 || res.status >= 300) {
            throw new SwarmError('unavailable', `Replica open HTTP ${res.status}`);
          }
          return res;
        });
        return parseOpenResult(response.body, input.sid, true, Boolean(input.before));
      } catch (replicaErr) {
        if (isSwarmError(replicaErr) && (replicaErr.code === 'denied' || replicaErr.code === 'revoked')) {
          throw replicaErr;
        }
      }
    }
  }

  throw lastWriterError ?? new SwarmError('unavailable', 'Session writer is offline and no read-only replica is available');
}

/**
 * Reconciles a session or create command receipt directly against the authoritative writer
 * via `SwarmServiceRouter.reconcilePendingCommands()` and/or direct single-hop `POST /receipt`.
 */
export async function reconcileMobileSwarmSessionReceipt(
  deps: MobileSwarmRuntimeDeps,
  target: MobileSwarmWriterTarget,
  input:
    | { sid: string; commandId: string }
    | { projectId: string; locationId?: string; createId: string },
): Promise<{ status: SwarmSessionReceiptStatus; receipt?: Row; nativeInputId?: string }> {
  const commandId = 'sid' in input ? input.commandId : input.createId;

  // 1. If SwarmServiceRouter is tracking this command, reconcile through the router once
  // so persisted pendingCommands stay authoritative without issuing duplicate /receipt calls.
  if (deps.router && 'sid' in input && deps.router.pendingCommands().some(c => c.commandId === commandId)) {
    try {
      const outcomes = await deps.router.reconcilePendingCommands();
      const match = outcomes.find(o => o.commandId === commandId);
      if (match) {
        const remaining = deps.router.pendingCommands().find(c => c.commandId === commandId);
        const mapped: SwarmSessionReceiptStatus =
          match.status === 'completed'
            ? 'completed'
            : match.status === 'admitted' || match.status === 'duplicate'
              ? 'accepted'
              : match.status === 'rejected' || match.status === 'conflict'
                ? 'rejected'
                : match.status === 'pending'
                  ? 'pending'
                  : 'unknown';
        return {
          status: mapped,
          ...(remaining?.nativeInputId ? { nativeInputId: remaining.nativeInputId } : {}),
        };
      }
    } catch {
      // Fall through to direct single-hop /receipt check.
    }
  }

  // 2. Direct single-hop POST /receipt to the authoritative writer (used for create receipts
  // or commands not tracked in router.pendingCommands()).
  if (deps.transport && isMobileSwarmConnected(deps.status)) {
    let routes = selectMobileRoutes(deps, target, false);
    if (routes.length === 0) {
      await ensureMobileSwarmServiceWatch(deps, 'session', true);
      routes = selectMobileRoutes(deps, target, false);
    }
    if (routes.length > 0) {
      try {
        const res = await executeWithFailover(routes, async route => {
          const resp = await deps.transport!.request<Record<string, unknown>>(route, {
            service: 'session',
            method: 'POST',
            path: '/receipt',
            body: input,
          });
          if (resp.status === 401 || resp.status === 403) {
            throw new SwarmError('denied', `Receipt denied (${resp.status})`);
          }
          if (resp.status < 200 || resp.status >= 300) {
            throw new SwarmError('unavailable', `Receipt HTTP ${resp.status}`);
          }
          return resp;
        });
        const data = record(record(res.body).data);
        const rawStatus = text(data.status);
        const receipt = data.receipt && typeof data.receipt === 'object' ? record(data.receipt) : undefined;
        const nativeInputId = text(receipt?.nativeInputId) || text(data.nativeInputId) || undefined;
        const status: SwarmSessionReceiptStatus =
          rawStatus === 'accepted' ||
          rawStatus === 'completed' ||
          rawStatus === 'rejected' ||
          rawStatus === 'pending' ||
          rawStatus === 'unknown'
            ? rawStatus
            : rawStatus === 'admitted' || rawStatus === 'duplicate'
              ? 'accepted'
              : 'unknown';
        return {
          status,
          ...(receipt ? { receipt } : {}),
          ...(nativeInputId ? { nativeInputId } : {}),
        };
      } catch {
        // ignore
      }
    }
  }

  return { status: 'unknown' };
}

/**
 * Single-hop command submission to the authoritative writer via `SwarmServiceRouter.submitSessionCommand`.
 * Persists `commandId` before dispatch and reconciles `/receipt` on uncertain delivery without blind resend.
 */
export async function sendMobileSwarmSessionCommand(
  deps: MobileSwarmRuntimeDeps,
  target: MobileSwarmWriterTarget,
  input: {
    sid: string;
    commandId: string;
    writerEpoch?: number;
    kind: SwarmSessionCommandKind;
    inputId?: string;
    pendingId?: string;
    expectedRevision?: number;
    body: Record<string, unknown>;
  },
): Promise<SwarmSessionCommandResult> {
  if (!deps.router || !isMobileSwarmConnected(deps.status)) {
    return { status: 'rejected', errorCode: 'unavailable', errorMessage: 'Swarm router unavailable' };
  }

  if (deps.transport && selectMobileRoutes(deps, target, false).length === 0) {
    await ensureMobileSwarmServiceWatch(deps, 'session', true);
  }

  try {
    const receipt = await deps.router.submitSessionCommand({
      sid: input.sid,
      commandId: input.commandId,
      targetInstanceId: target.instanceId,
      targetDeviceId: target.deviceId,
      ...(typeof input.writerEpoch === 'number' ? { writerEpoch: input.writerEpoch } : {}),
      kind: input.kind,
      ...(input.inputId ? { inputId: input.inputId } : {}),
      ...(input.pendingId ? { pendingId: input.pendingId } : {}),
      ...(typeof input.expectedRevision === 'number' ? { expectedRevision: input.expectedRevision } : {}),
      body: input.body,
    });

    if (receipt.status === 'admitted' || receipt.status === 'duplicate' || receipt.status === 'completed') {
      return {
        status: receipt.status === 'duplicate' ? 'duplicate' : 'admitted',
        nativeInputId: receipt.nativeInputId,
      };
    }

    if (receipt.status === 'conflict') {
      return { status: 'conflict', errorCode: 'revision_conflict' };
    }

    if (receipt.status === 'rejected') {
      return { status: 'rejected', errorCode: 'rejected' };
    }

    // Delivery uncertain (`unknown`) or queued (`pending`) -> reconcile `/receipt`, NEVER blindly resend.
    const checked = await reconcileMobileSwarmSessionReceipt(deps, target, {
      sid: input.sid,
      commandId: input.commandId,
    });
    if (checked.status === 'accepted' || checked.status === 'completed') {
      return {
        status: 'admitted',
        nativeInputId: checked.nativeInputId ?? receipt.nativeInputId,
        receipt: checked.receipt,
        reconciled: true,
      };
    }
    if (checked.status === 'rejected') {
      return { status: 'rejected', receipt: checked.receipt, reconciled: true };
    }
    return {
      status: checked.status === 'pending' ? 'pending' : 'unknown',
      nativeInputId: checked.nativeInputId ?? receipt.nativeInputId,
      receipt: checked.receipt,
      reconciled: true,
    };
  } catch (error) {
    const errRec = record(error);
    const errorCode = isSwarmError(error) ? error.code : text(errRec.code) || undefined;
    const errorMessage = error instanceof Error ? error.message : String(error ?? '');
    return {
      status: 'rejected',
      errorCode,
      errorMessage,
    };
  }
}

/**
 * Single-hop cross-device session creation directly against the target project location's writer.
 */
export async function createMobileSwarmSession(
  deps: MobileSwarmRuntimeDeps,
  target: MobileSwarmWriterTarget,
  input: {
    projectId: string;
    commandId: string;
    locationId?: string;
    directory?: string;
    title?: string;
    agent?: string;
    model?: { providerID: string; id: string; variant?: string };
  },
): Promise<SwarmCreateSessionResult> {
  if (!deps.transport || !isMobileSwarmConnected(deps.status)) {
    throw new SwarmError('unavailable', 'Swarm transport unavailable');
  }
  let routes = selectMobileRoutes(deps, target, false);
  if (routes.length === 0) {
    await ensureMobileSwarmServiceWatch(deps, 'session', true);
    routes = selectMobileRoutes(deps, target, false);
  }
  if (routes.length === 0) {
    throw new SwarmError('unavailable', 'Target project host is currently offline');
  }
  const body: Record<string, unknown> = {
    ...(input.directory ? { directory: input.directory } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(input.agent ? { agent: input.agent } : {}),
    ...(input.model ? { model: input.model } : {}),
  };
  const payload = {
    projectId: input.projectId,
    ...(input.locationId ? { locationId: input.locationId } : {}),
    commandId: input.commandId,
    kind: 'create' as const,
    body,
  };
  const extract = (rawData: Row, receipt?: Row, servingInstance?: SwarmServingInstance): SwarmCreateSessionResult | null => {
    const sessionObj = record(rawData.session);
    const receiptRes = record(receipt?.result);
    const sid =
      text(rawData.sid).trim() ||
      text(sessionObj.sid).trim() ||
      text(receiptRes.sid).trim() ||
      text(receiptRes.id).trim();
    if (!sid) return null;
    const writerRec = record(sessionObj.writer);
    return {
      sid,
      title: text(rawData.title).trim() || text(sessionObj.title).trim() || text(receiptRes.title).trim() || input.title || '',
      writerEpoch: Math.max(1, Math.floor(finiteNumber(rawData.writerEpoch ?? writerRec.epoch, 1))),
      directory: text(rawData.directory).trim() || text(receiptRes.directory).trim() || input.directory || '',
      ...(normalizeSourceDeviceName(text(rawData.sourceDeviceName) || text(sessionObj.sourceDeviceName) || undefined)
        ? { sourceDeviceName: normalizeSourceDeviceName(text(rawData.sourceDeviceName) || text(sessionObj.sourceDeviceName) || undefined) }
        : {}),
      ...(servingInstance ? { servingInstance } : {}),
    };
  };

  try {
    const response = await executeWithFailover(routes, async route => {
      const res = await deps.transport!.request<Record<string, unknown>>(route, {
        service: 'session',
        method: 'POST',
        path: '/command',
        body: payload,
      });
      if (res.status === 401 || res.status === 403) {
        throw new SwarmError('denied', `Session create denied (${res.status})`);
      }
      return res;
    });
    const envelope = record(response.body);
    const data = record(envelope.data);
    const receipt = data.receipt && typeof data.receipt === 'object' ? record(data.receipt) : undefined;
    const status = text(data.status);
    if (status === 'admitted' || status === 'duplicate') {
      const parsed = extract(data, receipt, envelope.servingInstance as SwarmServingInstance | undefined);
      if (parsed) return parsed;
    }
    if (status === 'pending') {
      const checked = await reconcileMobileSwarmSessionReceipt(deps, target, {
        projectId: input.projectId,
        ...(input.locationId ? { locationId: input.locationId } : {}),
        createId: input.commandId,
      });
      if (checked.status === 'accepted' || checked.status === 'completed') {
        const parsed = extract({}, checked.receipt ?? receipt, envelope.servingInstance as SwarmServingInstance | undefined);
        if (parsed) return { ...parsed, reconciled: true };
      }
    }
    const err = record(envelope.error);
    throw new Error(text(err.message) || text(err.code) || 'Swarm session creation rejected');
  } catch (error) {
    if (isSwarmError(error) && (error.code === 'denied' || error.code === 'revoked')) {
      throw error;
    }
    const checked = await reconcileMobileSwarmSessionReceipt(deps, target, {
      projectId: input.projectId,
      ...(input.locationId ? { locationId: input.locationId } : {}),
      createId: input.commandId,
    });
    if (checked.status === 'accepted' || checked.status === 'completed') {
      const parsed = extract({}, checked.receipt);
      if (parsed) return { ...parsed, reconciled: true };
    }
    throw error;
  }
}
