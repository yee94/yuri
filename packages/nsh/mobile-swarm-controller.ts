import { batch, cleanup, computed, effect, lifecycle, signal, untracked } from 'nsh';
import { locationSessionKey } from '../ui/src/lib/remote-projects/location';
import type { RemoteHostSummaries } from '../ui/src/lib/remote-projects/summaries';
import type { RemoteHost, RemoteProject } from '../ui/src/lib/remote-projects/types';
import type { ToastMessage } from './error-notice';
import { nameOf } from './model';
import {
  remoteProjectDraft,
  type RemoteProjectDraftTarget,
  type RemoteProjectEntry,
  type RemoteProjectSessionTarget,
} from './projects-remote-catalog';
import type { RemoteList } from './projects-remote-list';
import type { RemoteRuntimeTarget } from './runtime-scope';
import {
  hasMultipleSourceDevices,
  resolveVerifiedSourceDeviceName,
  type SessionSourceDisplayContext,
} from './session-source-device';
import { getNativeSwarmTransport, getSwarmServiceRouter, swarmStatus } from './state';
import {
  encodeSwarmScopeGeneration,
  SWARM_REMOTE_HUB_ID,
  type SwarmCatalogProjectRow,
} from './swarm-catalog-client';
import { isSwarmError, type SwarmCatalogSessionRow, type SwarmIdentity } from './swarm-types';
import {
  buildMobileVerifiedDeviceNames,
  EMPTY_MOBILE_SWARM_CATALOG_SNAPSHOT,
  ensureMobileSwarmServiceWatch,
  fetchMobileSwarmCatalogSnapshot,
  mutateMobileSwarmCatalog,
  readCachedMobileSwarmCatalogSnapshot,
  subscribeMobileSwarmCatalogWatch,
  type MobileSwarmCatalogSnapshot,
  type MobileSwarmRuntimeDeps,
  type MobileSwarmRuntimeOverrides,
} from './mobile-swarm-client';
import {
  formatMobileSwarmIdentityKey,
  isMobileSwarmConnected,
  isMobileSwarmRevokedOrSignedOut,
  isMobileSwarmSelected,
  mobileSwarmAuthorizedAccountKey,
  resolveMobileSwarmIdentity,
} from './mobile-swarm-home';

type RemoteProjectState = ReturnType<RemoteList['state']>;
type RemoteTaskRow = ReturnType<RemoteList['taskRows']>[number];
type RemoteSessionRow = RemoteProjectState['rows'][number];

export type MobileSwarmCatalogControllerOptions = {
  active: () => boolean;
  archived?: () => boolean;
  watchDebounceMs?: number;
  runtime?: MobileSwarmRuntimeOverrides;
};

type SwarmProjectedBucket = {
  entry: RemoteProjectEntry;
  state: RemoteProjectState;
  rowsById: ReadonlyMap<string, SwarmCatalogSessionRow>;
  taskRows: RemoteTaskRow[];
};

export type MobileSwarmCatalogController = Readonly<{
  selected: () => boolean;
  accountKey: () => string | null;
  active: () => boolean;
  current: () => boolean;
  ready: () => boolean;
  offline: () => boolean;
  missingScopes: () => readonly string[];
  snapshot: () => MobileSwarmCatalogSnapshot;
  verifiedDeviceNames: () => ReadonlyMap<string, string>;
  sourceDeviceContext: () => SessionSourceDisplayContext | undefined;
  entries: () => RemoteProjectEntry[];
  orderedEntries: () => RemoteProjectEntry[];
  taskRows: () => RemoteTaskRow[];
  state: (key: string) => RemoteProjectState;
  draft: (key: string, directory?: string) => RemoteProjectDraftTarget | undefined;
  open: (key: string, row: Parameters<RemoteList['open']>[1]) => RemoteProjectSessionTarget | undefined;
  collapsed: (projectId: string) => boolean | undefined;
  setCollapsed: (projectId: string, collapsed: boolean) => boolean;
  mutateSwarm: (payload: Record<string, unknown>) => Promise<boolean>;
  refresh: (force?: boolean) => Promise<void>;
  list: RemoteList;
  dispose: () => void;
}>;

const EMPTY_STATE: RemoteProjectState = Object.freeze({
  rows: [],
  taskRows: [],
  summary: undefined,
  paths: [],
  moreDirectories: new Set<string>(),
  hasMore: false,
  online: false,
  loading: false,
  complete: true,
});

function resolveDeps(overrides?: MobileSwarmRuntimeOverrides): MobileSwarmRuntimeDeps {
  const nativeTransport = typeof getNativeSwarmTransport === 'function' ? getNativeSwarmTransport() : null;
  const router =
    overrides?.router !== undefined
      ? overrides.router
      : typeof getSwarmServiceRouter === 'function'
        ? getSwarmServiceRouter()
        : null;
  const transport = overrides?.transport !== undefined ? overrides.transport : (nativeTransport?.transport ?? null);
  const startWatch = overrides?.startWatch ?? nativeTransport?.startWatch;
  const status =
    overrides?.status ??
    (typeof swarmStatus === 'function'
      ? swarmStatus()
      : { available: false, connected: false, devices: [], reason: 'unavailable', vpnFree: true });
  return { router, transport, startWatch, status };
}

function projectSwarmBuckets(
  snap: MobileSwarmCatalogSnapshot,
  deps: MobileSwarmRuntimeDeps,
  verifiedDeviceNames: ReadonlyMap<string, string>,
  includeArchived: boolean,
  loading: boolean,
): {
  entries: RemoteProjectEntry[];
  byKey: ReadonlyMap<string, SwarmProjectedBucket>;
  taskRows: RemoteTaskRow[];
  hasMultipleDevices: boolean;
} {
  // Never project any Swarm data once revoked, signed out, or outside Swarm mode.
  if (!snap.active || !isMobileSwarmSelected(deps.status)) {
    return { entries: [], byKey: new Map(), taskRows: [], hasMultipleDevices: false };
  }

  const swarmOnline = isMobileSwarmConnected(deps.status) && !snap.offline;
  const deviceOnlineById = new Map<string, boolean>(deps.status.devices.map(d => [d.deviceId, swarmOnline && d.online]));
  const projectById = new Map<string, SwarmCatalogProjectRow>(snap.projects.map(p => [p.projectId, p]));

  type Group = {
    project: SwarmCatalogProjectRow | undefined;
    projectId: string;
    locationId?: string;
    deviceId: string;
    gatewayId: string;
    runtimeId: string;
    hostName: string;
    online: boolean;
    workspaceRef: string;
    sessions: SwarmCatalogSessionRow[];
  };
  const groups = new Map<string, Group>();

  // 1. Seed groups from non-archived Swarm projects so projects with 0 sessions are discoverable.
  for (const project of snap.projects) {
    if (project.archivedAt > 0) continue;
    for (const loc of project.locations) {
      const bucketKey = `${project.projectId}\0${loc.instance.deviceId}\0${loc.instance.gatewayId}`;
      if (groups.has(bucketKey)) continue;
      const hostName = loc.sourceDeviceName ?? verifiedDeviceNames.get(loc.instance.deviceId) ?? '';
      groups.set(bucketKey, {
        project,
        projectId: project.projectId,
        locationId: loc.locationId,
        deviceId: loc.instance.deviceId,
        gatewayId: loc.instance.gatewayId,
        runtimeId: loc.instance.runtimeId,
        hostName,
        online: deviceOnlineById.get(loc.instance.deviceId) === true,
        workspaceRef: loc.workspaceRef || `swarm://${project.projectId}`,
        sessions: [],
      });
    }
  }

  // 2. Merge sessions, tasks, and archives by sid.
  const allBySid = new Map<string, SwarmCatalogSessionRow>();
  for (const row of snap.sessions) allBySid.set(row.sid, row);
  for (const row of snap.tasks) {
    if (!allBySid.has(row.sid)) allBySid.set(row.sid, row);
  }
  if (includeArchived) {
    for (const row of snap.archives) {
      if (!allBySid.has(row.sid)) allBySid.set(row.sid, row);
    }
  }

  for (const row of allBySid.values()) {
    if (row.parentSid) continue;
    const isArchivedRow = row.archivedAt > 0 || (typeof row.taskArchivedAt === 'number' && row.taskArchivedAt > 0);
    if (!includeArchived && row.archivedAt > 0) continue;

    const project = projectById.get(row.projectId);
    const matchedLoc =
      project?.locations.find(l => l.locationId === row.locationId) ??
      project?.locations.find(
        l => l.instance.deviceId === row.writer.deviceId && l.instance.gatewayId === row.writer.gatewayId,
      );
    const resolvedName = resolveVerifiedSourceDeviceName({
      sourceDeviceName: row.sourceDeviceName,
      sourceDeviceId: row.writer.deviceId,
      verifiedDeviceNames,
    });
    const hostName = resolvedName ?? matchedLoc?.sourceDeviceName ?? verifiedDeviceNames.get(row.writer.deviceId) ?? '';
    const bucketKey = `${row.projectId}\0${row.writer.deviceId}\0${row.writer.gatewayId}`;
    let group = groups.get(bucketKey);
    if (!group) {
      if (isArchivedRow && !includeArchived) continue;
      group = {
        project,
        projectId: row.projectId,
        locationId: matchedLoc?.locationId || row.locationId || undefined,
        deviceId: row.writer.deviceId,
        gatewayId: row.writer.gatewayId,
        runtimeId: row.writer.runtimeId,
        hostName,
        online: deviceOnlineById.get(row.writer.deviceId) === true,
        workspaceRef: matchedLoc?.workspaceRef || `swarm://${row.projectId}`,
        sessions: [],
      };
      groups.set(bucketKey, group);
    }
    group.sessions.push(row);
  }

  const entries: RemoteProjectEntry[] = [];
  const byKey = new Map<string, SwarmProjectedBucket>();
  const allTaskRows: RemoteTaskRow[] = [];

  for (const group of groups.values()) {
    const sorted = [...group.sessions].sort((a, b) => b.activityUpdatedAt - a.activityUpdatedAt);
    const projectLabel = group.project?.name?.trim() || nameOf(group.workspaceRef) || group.projectId;
    const remoteProjectId = `swarm:${group.deviceId}:${group.projectId}`;
    const hasAnyReplica = sorted.some(r => r.hasReplica);
    const canInteract = group.online || hasAnyReplica;

    const hostRecord: RemoteHost = {
      id: group.deviceId,
      name: group.hostName || group.deviceId,
      state: group.online ? 'connected' : 'offline',
      available: canInteract,
      source: 'relay',
      instanceId: group.gatewayId,
      scopeGeneration: encodeSwarmScopeGeneration(group.runtimeId, undefined, group.locationId),
    };
    const remoteProject: RemoteProject = {
      id: remoteProjectId,
      hostId: group.deviceId,
      remoteProjectId: group.projectId,
      path: group.workspaceRef,
      paths: [group.workspaceRef],
      label: projectLabel,
      ...(group.project?.iconRef ? { icon: group.project.iconRef } : {}),
      ...(group.project?.color ? { color: group.project.color } : {}),
      remoteState: canInteract ? 'ok' : 'host-unavailable',
    };
    const runtimeTarget: RemoteRuntimeTarget = {
      hubId: SWARM_REMOTE_HUB_ID,
      hostId: group.deviceId,
      instanceId: group.gatewayId,
      scopeGeneration: encodeSwarmScopeGeneration(group.runtimeId, undefined, group.locationId),
    };
    const entryKey = `${SWARM_REMOTE_HUB_ID}:${group.deviceId}:${group.projectId}`;
    const entry: RemoteProjectEntry = {
      key: entryKey,
      project: remoteProject,
      host: hostRecord,
      target: runtimeTarget,
      online: canInteract,
    };

    const pinnedSessionIds: string[] = [];
    const unreadSessions: NonNullable<RemoteHostSummaries['unread']>['sessions'] = {};
    const rowsById = new Map<string, SwarmCatalogSessionRow>();
    const projectRows: RemoteSessionRow[] = [];
    const taskSessionRows: RemoteSessionRow[] = [];
    const bucketTaskRows: RemoteTaskRow[] = [];

    for (const row of sorted) {
      rowsById.set(row.sid, row);
      const isPinned = typeof row.pinnedAt === 'number' && row.pinnedAt > 0;
      const isTaskArchived = row.archivedAt > 0 || (typeof row.taskArchivedAt === 'number' && row.taskArchivedAt > 0);
      const isUnread = row.manualUnread || (row.readWatermark > 0 && row.activityUpdatedAt > row.readWatermark);
      if (isPinned && !isTaskArchived) pinnedSessionIds.push(row.sid);
      if (isUnread) {
        unreadSessions[row.sid] = {
          directory: group.workspaceRef,
          unreadCount: 1,
          hasError: false,
          manual: row.manualUnread,
          revision: row.contentRevision,
        };
      }
      const mappedRow: RemoteSessionRow = {
        id: row.sid,
        title: row.title,
        directory: group.workspaceRef,
        updated: row.updatedAt,
        activity: row.activityUpdatedAt,
        created: row.createdAt,
        workspaceId: null,
        archived: isTaskArchived,
        archivedAt: row.archivedAt || row.taskArchivedAt || 0,
        hasChildren: false,
        ...(row.sourceDeviceName ? { sourceDeviceName: row.sourceDeviceName } : {}),
      };
      if (row.archivedAt === 0) {
        projectRows.push(mappedRow);
      }
      if (!isTaskArchived || includeArchived) {
        taskSessionRows.push(mappedRow);
        bucketTaskRows.push({
          entry,
          row: mappedRow,
          pinned: isPinned && !isTaskArchived,
          running: false,
          unread: isUnread,
          key: locationSessionKey({ ...runtimeTarget, directory: group.workspaceRef }, row.sid),
        });
      }
    }

    const summary: RemoteHostSummaries = {
      hubId: SWARM_REMOTE_HUB_ID,
      hostId: group.deviceId,
      stale: !swarmOnline || snap.offline,
      revision: snap.revision,
      pinnedSessionIds,
      directories: [],
      unread: { revision: snap.revision, sessions: unreadSessions },
    };

    const state: RemoteProjectState = {
      rows: projectRows,
      taskRows: taskSessionRows,
      summary,
      paths: [group.workspaceRef],
      moreDirectories: new Set<string>(),
      hasMore: false,
      online: canInteract,
      loading,
      complete: snap.complete,
    };

    entries.push(entry);
    byKey.set(entryKey, { entry, state, rowsById, taskRows: bucketTaskRows });
    allTaskRows.push(...bucketTaskRows);
  }

  // Sort projects by latest session activity descending, then name.
  entries.sort((a, b) => {
    const sa = byKey.get(a.key)?.state.rows[0]?.activity ?? 0;
    const sb = byKey.get(b.key)?.state.rows[0]?.activity ?? 0;
    return sb - sa || (a.project.label ?? '').localeCompare(b.project.label ?? '');
  });
  allTaskRows.sort((a, b) => b.row.activity - a.row.activity);

  const localDeviceName = deps.status.self?.deviceId
    ? verifiedDeviceNames.get(deps.status.self.deviceId)
    : undefined;
  const multiple = hasMultipleSourceDevices(
    allTaskRows.map(item => ({
      sourceDeviceName: item.row.sourceDeviceName ?? (item.entry.host?.name || undefined),
      isRemote: true,
    })),
    localDeviceName,
  );

  return { entries, byKey, taskRows: allTaskRows, hasMultipleDevices: multiple };
}

/**
 * Clean Swarm-only authenticated catalog controller for mobile.
 * - Uses ONLY authenticated Swarm catalog (`'catalog'` named service + router cache).
 * - Never merges with or falls back to legacy `/api/hosts`.
 * - On transient disconnect of the same authorized account, preserves same-account cache and
 *   reports explicit `offline: true`.
 * - On revocation, sign-out, expiration, rejection, or account switch, immediately stops all
 *   streams and purges in-memory and router-cached state.
 */
export function createMobileSwarmCatalogController(
  options: MobileSwarmCatalogControllerOptions,
): MobileSwarmCatalogController {
  const watchDebounceMs = Math.max(0, options.watchDebounceMs ?? 120);
  const snapshotSig = signal<MobileSwarmCatalogSnapshot>(EMPTY_MOBILE_SWARM_CATALOG_SNAPSHOT);
  const loadingSig = signal(false);
  const readySig = signal(false);
  const layoutError = signal<ToastMessage | null>(null);
  const collapsedMap = signal<ReadonlyMap<string, boolean>>(new Map());

  let disposed = false;
  let refreshEpoch = 0;
  let activeFlight: Promise<void> | null = null;
  let stopWatch: (() => void) | null = null;
  let watchAccountKey = '';
  let watchTimer: ReturnType<typeof setTimeout> | undefined;
  let authorizedAccountKey = '';
  let authorizedIdentity: SwarmIdentity | null = null;

  const clearWatchTimer = () => {
    if (watchTimer !== undefined) {
      clearTimeout(watchTimer);
      watchTimer = undefined;
    }
  };

  const stopWatchStream = () => {
    clearWatchTimer();
    watchAccountKey = '';
    if (stopWatch) {
      const stop = stopWatch;
      stopWatch = null;
      stop();
    }
  };

  const purgeAuthorizedState = (purgeRouterCache = false, identityToRetire: SwarmIdentity | null = authorizedIdentity) => {
    refreshEpoch++;
    stopWatchStream();
    authorizedAccountKey = '';
    authorizedIdentity = null;
    if (purgeRouterCache) {
      const router = currentDeps().router;
      if (identityToRetire && typeof router?.retireIdentity === 'function') {
        void router.retireIdentity(identityToRetire).catch(() => {});
      }
    }
    batch(() => {
      snapshotSig.set(EMPTY_MOBILE_SWARM_CATALOG_SNAPSHOT);
      collapsedMap.set(new Map());
      loadingSig.set(false);
      readySig.set(true);
    });
  };

  const preserveSameAccountOffline = (deps: MobileSwarmRuntimeDeps) => {
    stopWatchStream();
    const prev = untracked(snapshotSig);
    if (prev.active && (prev.projects.length > 0 || prev.sessions.length > 0 || prev.tasks.length > 0)) {
      batch(() => {
        snapshotSig.set({ ...prev, fromCache: true, offline: true, complete: false });
        loadingSig.set(false);
        readySig.set(true);
      });
      return;
    }
    const cached = readCachedMobileSwarmCatalogSnapshot(deps);
    batch(() => {
      snapshotSig.set(
        cached
          ? { ...cached, fromCache: true, offline: true, complete: false }
          : { ...EMPTY_MOBILE_SWARM_CATALOG_SNAPSHOT, active: true, fromCache: true, offline: true, complete: false },
      );
      loadingSig.set(false);
      readySig.set(true);
    });
  };

  const currentDeps = () => resolveDeps(options.runtime);
  const accountKey = () => mobileSwarmAuthorizedAccountKey(currentDeps().status);
  const selected = () => !disposed && accountKey() !== null;
  const connected = () => !disposed && isMobileSwarmConnected(currentDeps().status);
  const isActive = () => !disposed && options.active() && selected();
  const isCurrent = () =>
    isActive() && (typeof lifecycle !== 'function' || lifecycle() === 'active');

  const scheduleWatchRefresh = () => {
    if (disposed || !untracked(isActive) || !untracked(connected)) return;
    clearWatchTimer();
    watchTimer = setTimeout(() => {
      watchTimer = undefined;
      void refresh(false);
    }, watchDebounceMs);
  };

  const ensureWatchStream = (deps: MobileSwarmRuntimeDeps) => {
    if (disposed || !untracked(isActive) || !isMobileSwarmConnected(deps.status) || !deps.transport || !deps.status.self) {
      stopWatchStream();
      return;
    }
    const key = `${formatMobileSwarmIdentityKey(deps.status.self)}\0${deps.status.membershipEpoch ?? 0}`;
    if (stopWatch && watchAccountKey === key) return;
    stopWatchStream();
    watchAccountKey = key;
    stopWatch = subscribeMobileSwarmCatalogWatch(deps, {
      onFrame: frame => {
        if (disposed) return;
        if (frame.event === 'changed' || frame.event === 'resync_required') {
          scheduleWatchRefresh();
        }
      },
      onClosed: reason => {
        watchAccountKey = '';
        stopWatch = null;
        if (reason === 'revoked' || reason === 'denied' || reason === 'sign_out') {
          purgeAuthorizedState(true);
        }
      },
    });
  };

  async function refresh(_force = false): Promise<void> {
    if (disposed) return;
    const deps = currentDeps();
    const identity = resolveMobileSwarmIdentity(deps.status);
    const acct = identity ? formatMobileSwarmIdentityKey(identity) : null;
    if (!acct || !identity || isMobileSwarmRevokedOrSignedOut(deps.status)) {
      purgeAuthorizedState(isMobileSwarmRevokedOrSignedOut(deps.status), authorizedIdentity);
      return;
    }
    if (authorizedAccountKey && authorizedAccountKey !== acct) {
      purgeAuthorizedState(false, authorizedIdentity);
    }
    authorizedAccountKey = acct;
    authorizedIdentity = identity;

    // Same authorized account but currently disconnected -> preserve cache or explicit offline state.
    if (!isMobileSwarmConnected(deps.status) || !deps.router) {
      preserveSameAccountOffline(deps);
      return;
    }
    if (activeFlight) return activeFlight;

    // SWR: immediately hydrate same-account cached pages already in router before network RTT completes.
    if (!untracked(snapshotSig).active) {
      const cached = readCachedMobileSwarmCatalogSnapshot(deps);
      if (cached) {
        snapshotSig.set(cached);
      }
    }

    const myEpoch = ++refreshEpoch;
    const includeArchives = Boolean(options.archived && untracked(options.archived));
    const work = (async () => {
      loadingSig.set(true);
      try {
        await Promise.allSettled([
          ensureMobileSwarmServiceWatch(deps, 'catalog'),
          ensureMobileSwarmServiceWatch(deps, 'session'),
        ]);
        const nextSnap = await fetchMobileSwarmCatalogSnapshot(deps, { includeArchives });
        if (disposed || myEpoch !== refreshEpoch) return;
        batch(() => {
          snapshotSig.set(nextSnap);
          loadingSig.set(false);
          readySig.set(true);
        });
        ensureWatchStream(deps);
      } catch (error) {
        if (disposed || myEpoch !== refreshEpoch) return;
        if (isSwarmError(error) && (error.code === 'revoked' || error.code === 'denied')) {
          purgeAuthorizedState(true);
          return;
        }
        preserveSameAccountOffline(deps);
      }
    })();

    activeFlight = work;
    try {
      await work;
    } finally {
      if (activeFlight === work) activeFlight = null;
    }
  }

  let lastScopeKey = '';
  let lastArchived = false;
  effect(() => {
    const activeNow = options.active();
    const life = typeof lifecycle === 'function' ? lifecycle() : 'active';
    const st = options.runtime?.status ?? (typeof swarmStatus === 'function' ? swarmStatus() : null);
    const archivedNow = options.archived ? options.archived() : false;
    const identity = resolveMobileSwarmIdentity(st);
    const acct = identity ? formatMobileSwarmIdentityKey(identity) : null;
    const isConn = isMobileSwarmConnected(st);
    const revoked = isMobileSwarmRevokedOrSignedOut(st);
    const scopeKey = acct ? `${acct}\0${st?.membershipEpoch ?? 0}\0${isConn ? 'online' : 'offline'}` : '';

    untracked(() => {
      if (disposed) return;
      if (!acct || !identity || revoked) {
        lastScopeKey = '';
        purgeAuthorizedState(revoked, authorizedIdentity);
        return;
      }
      if (authorizedAccountKey && authorizedAccountKey !== acct) {
        lastScopeKey = '';
        purgeAuthorizedState(false, authorizedIdentity);
      }
      authorizedAccountKey = acct;
      authorizedIdentity = identity;

      if (!activeNow || life !== 'active') {
        stopWatchStream();
        return;
      }
      if (!isConn) {
        lastScopeKey = scopeKey;
        lastArchived = archivedNow;
        preserveSameAccountOffline(currentDeps());
        return;
      }
      const changedScope = scopeKey !== lastScopeKey;
      const changedArchived = archivedNow !== lastArchived;
      lastScopeKey = scopeKey;
      lastArchived = archivedNow;
      if (changedScope || changedArchived || !untracked(snapshotSig).active || untracked(snapshotSig).offline) {
        void refresh(false);
      } else {
        ensureWatchStream(currentDeps());
      }
    });
  });

  const verifiedDeviceNames = computed(() => buildMobileVerifiedDeviceNames(currentDeps().status));

  const projected = computed(() =>
    projectSwarmBuckets(
      snapshotSig(),
      currentDeps(),
      verifiedDeviceNames(),
      Boolean(options.archived && options.archived()),
      loadingSig(),
    ),
  );

  const sourceDeviceContext = computed<SessionSourceDisplayContext | undefined>(() => {
    const deps = currentDeps();
    if (!isMobileSwarmSelected(deps.status)) return undefined;
    const localDeviceId = deps.status.self?.deviceId ?? deps.status.deviceId;
    const localDeviceName = localDeviceId ? verifiedDeviceNames().get(localDeviceId) : undefined;
    return {
      ...(localDeviceId ? { localDeviceId } : {}),
      ...(localDeviceName ? { localDeviceName } : {}),
      hasMultipleDevices: projected().hasMultipleDevices,
    };
  });

  const entries = computed(() => projected().entries);
  const orderedEntries = entries;
  const taskRows = computed(() => projected().taskRows);
  const state = (key: string): RemoteProjectState => projected().byKey.get(key)?.state ?? EMPTY_STATE;

  const draft = (key: string, directory?: string): RemoteProjectDraftTarget | undefined => {
    const bucket = projected().byKey.get(key);
    if (!bucket || !bucket.entry.target) return undefined;
    const hostLabel = bucket.entry.host?.name ?? bucket.entry.project.hostId;
    return remoteProjectDraft(bucket.entry.project, bucket.entry.target, hostLabel, directory ?? bucket.entry.project.path);
  };

  const open = (key: string, row: Parameters<RemoteList['open']>[1]): RemoteProjectSessionTarget | undefined => {
    const bucket = projected().byKey.get(key);
    if (!bucket || !bucket.entry.target) return undefined;
    const raw = bucket.rowsById.get(row.id);
    const scopeGeneration = raw
      ? encodeSwarmScopeGeneration(raw.writer.runtimeId, raw.writer.epoch, raw.locationId)
      : bucket.entry.target.scopeGeneration;
    return {
      hubId: SWARM_REMOTE_HUB_ID,
      hostId: raw?.writer.deviceId ?? bucket.entry.target.hostId,
      instanceId: raw?.writer.gatewayId ?? bucket.entry.target.instanceId,
      ...(scopeGeneration ? { scopeGeneration } : {}),
      projectId: bucket.entry.project.id,
      remoteProjectId: bucket.entry.project.remoteProjectId,
      projectDirectory: bucket.entry.project.path,
      projectPaths: bucket.entry.project.paths ?? [bucket.entry.project.path],
      sessionId: row.id,
      directory: row.directory || bucket.entry.project.path,
      title: row.title,
      updated: row.updated,
    };
  };

  const collapsed = (projectId: string): boolean | undefined => collapsedMap().get(projectId);
  const setCollapsed = (projectId: string, next: boolean): boolean => {
    const prev = untracked(collapsedMap);
    const updated = new Map(prev);
    updated.set(projectId, next);
    collapsedMap.set(updated);
    return true;
  };

  async function mutateSwarm(payload: Record<string, unknown>): Promise<boolean> {
    if (disposed || !connected()) return false;
    const ok = await mutateMobileSwarmCatalog(currentDeps(), payload);
    if (ok && !disposed) {
      void refresh(true);
    }
    return ok;
  }

  const offline = () => selected() && (!connected() || snapshotSig().offline);

  const list: RemoteList = {
    entries,
    orderedEntries,
    orderProjects: ps => ps,
    layout: () => null,
    layoutError,
    taskRows,
    state,
    capture: (target: RemoteRuntimeTarget) => ({
      scope: { hostID: SWARM_REMOTE_HUB_ID, lease: 'swarm' },
      generation: 0,
      remote: target,
      signal: typeof AbortController !== 'undefined' ? new AbortController().signal : ({ aborted: false } as AbortSignal),
      current: isCurrent,
      request: async () => {
        throw new Error('swarm_legacy_http_unsupported');
      },
      transaction: async () => {
        throw new Error('swarm_legacy_http_unsupported');
      },
    }),
    current: isCurrent,
    promote: async () => {},
    serverManagedOrder: () => false,
    collapsed,
    canOrder: () => false,
    saveOrder: () => false,
    setCollapsed,
    refresh,
    more: async () => {},
    worktree: () => undefined,
    checkout: () => undefined,
    draft,
    search: async () => [],
    searchProjects: () => [],
    searchCurrent: () => false,
    ready: () => !selected() || readySig() || snapshotSig().active,
    open,
    reconnect: async () => {
      await refresh(true);
    },
    captureProjectClose: () => async () => {},
    mutateSwarm,
    swarmOnly: selected,
    swarmOffline: offline,
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    refreshEpoch++;
    stopWatchStream();
  };

  cleanup(dispose);

  return {
    selected,
    accountKey,
    active: isActive,
    current: isCurrent,
    ready: () => list.ready(),
    offline,
    missingScopes: () => snapshotSig().missingScopes,
    snapshot: snapshotSig,
    verifiedDeviceNames,
    sourceDeviceContext,
    entries,
    orderedEntries,
    taskRows,
    state,
    draft,
    open,
    collapsed,
    setCollapsed,
    mutateSwarm,
    refresh,
    list,
    dispose,
  };
}
