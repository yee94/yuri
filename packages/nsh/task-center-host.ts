import { cleanup, computed, effect, host, lifecycle, platform, signal, untracked } from 'nsh';
import { createScopeLane, type ScopeLane, type ScopeLaneController } from './kit/scope';
import { DESKTOP_SWARM_AUTH_CHANGED_EVENT, type DesktopSwarmCatalogController } from './desktop-swarm-controller';
import {
  ensureMobileSwarmServiceWatch,
  inspectMobileSwarmCatalogRoutes,
  type MobileSwarmRuntimeDeps,
  type MobileSwarmRuntimeOverrides,
} from './mobile-swarm-client';
import {
  formatMobileSwarmIdentityKey,
  isMobileSwarmConnected,
  isMobileSwarmRevokedOrSignedOut,
  mobileSwarmAuthorizedAccountKey,
  resolveMobileSwarmIdentity,
} from './mobile-swarm-home';
import { record, runtimeEventDataFrom, runtimeEventFrom, text, type Connection, type RuntimeEvent } from './model';
import { runtimeScopeFrom, sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import * as stateModule from './state';
import type { SwarmRoutesChangeEvent } from './swarm-bridge';
import { executeWithFailover } from './swarm-selector';
import type { SwarmOpenStreamHandle, SwarmRouterTransport } from './swarm-service-router';
import { isSwarmError, SwarmError, type SwarmRoute } from './swarm-types';
import {
  LOCAL_SOURCE_INSTANCE,
  buildTaskCommandPayload,
  canDispatchTaskAction,
  isUnfinishedTaskState,
  localTasksPayloadSignature,
  markRemoteTasksOffline,
  mergeTaskSnapshots,
  parseTaskCommandResponse,
  parseTasksResponse,
  reconcileTaskRevision,
  sanitizeLocalTasksForGateway,
  shouldRevealTask,
  sortTasks,
  taskKey,
  type Task,
  type TaskAction,
  type TaskCommandPayload,
  type TasksSnapshotResponse,
} from './task-center-core';
import { createLocalTasks } from './task-center-local';

export type LocalTasksSource = Readonly<{
  tasks: () => readonly Task[];
  command: (task: Task, action: TaskAction) => Promise<boolean>;
}>;

export type TaskCenterHostOptions = Readonly<{
  desktop?: boolean;
  hostLane?: ScopeLaneController;
  connection?: () => Connection | null;
  isLocalRuntime?: () => boolean;
  swarmCatalog?: Pick<DesktopSwarmCatalogController, 'status' | 'phase' | 'accountScopeKey' | 'verifiedDeviceNames'>;
  createLocalTasks?: () => LocalTasksSource;
  mobileRuntime?: MobileSwarmRuntimeOverrides;
  debounceMs?: number;
  localPushDebounceMs?: number;
  transientDelayMs?: number;
  mobilePeerConcurrency?: number;
  mobileOpenFallbackPollMs?: number;
  now?: () => number;
  createCommandId?: () => string;
}>;

export type TaskCenterHost = Readonly<{
  tasks: () => readonly Task[];
  refresh: () => void;
  command: (task: Task, action: TaskAction) => void;
  setOpen: (open: boolean) => void;
}>;

export type MobileTasksFetchResult =
  | Readonly<{
      ok: true;
      data: TasksSnapshotResponse;
      servedBy: string;
      liveInstances: readonly string[];
      revokedInstances: readonly string[];
    }>
  | Readonly<{ ok: false; reason: 'offline' | 'unavailable' | 'unsupported' | 'invalid' }>;

export type MobilePeerLocalResult =
  | Readonly<{ status: 'ok'; tasks: readonly Task[]; partial: boolean }>
  | Readonly<{ status: 'revoked' }>
  | Readonly<{ status: 'failed' }>;

const DESKTOP_TASKS_EVENTS = new Set([
  'yuri:tasks-changed',
  'reconnected',
  'event-stream-ready',
  'yuri:event-stream-ready',
]);

const DEFAULT_MOBILE_PEER_CONCURRENCY = 4;
const MAX_MOBILE_WATCH_INSTANCES = 4;
const DEFAULT_MOBILE_OPEN_FALLBACK_POLL_MS = 4_000;

let commandCounter = 0;

function defaultCommandId(now: () => number): string {
  return `task-cmd-${now()}-${++commandCounter}-${Math.random().toString(36).slice(2, 8)}`;
}

function isDesktopEnvironment(explicit?: boolean): boolean {
  if (typeof explicit === 'boolean') return explicit;
  try {
    if (platform?.desktop === true) return true;
  } catch {
    // ignore platform access failure in non-NSH unit tests
  }
  try {
    if (host?.params?.desktop === true) return true;
  } catch {
    // ignore
  }
  return false;
}

function isLifecycleForeground(): boolean {
  try {
    return typeof lifecycle === 'function' ? lifecycle() === 'active' : true;
  } catch {
    return true;
  }
}

function isLoopbackHostUrl(rawUrl: string | undefined | null): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const hostName = new URL(rawUrl).hostname.toLowerCase();
    return hostName === '127.0.0.1' || hostName === 'localhost' || hostName === '::1' || hostName === '[::1]';
  } catch {
    return false;
  }
}

/**
 * Determines whether the desktop window's active connection targets the local built-in Gateway.
 * SSH tunnels also bind a local `127.0.0.1` loopback port, so `transport === 'ssh'` / `sshHostId`
 * and `transport === 'relay'` are strictly excluded.
 */
export function isLocalDesktopConnection(
  conn: Pick<Connection, 'id' | 'url' | 'transport' | 'sshHostId'> | null | undefined,
  scope?: RuntimeScope | null,
): boolean {
  if (conn) {
    if (conn.transport === 'ssh' || conn.transport === 'relay' || Boolean(conn.sshHostId)) {
      return false;
    }
    return conn.id === 'local' || isLoopbackHostUrl(conn.url);
  }
  return scope?.hostID === 'local';
}

/**
 * Prevents non-local desktop windows (e.g., SSH or Relay windows) from pushing desktop-global
 * `client-update` / `host-update` tasks onto a remote Host's `/api/yuri/swarm/tasks/local`.
 */
export function filterDesktopLocalTasksForPush(
  rawLocalTasks: readonly Task[],
  isLocalRuntime: boolean,
): Task[] {
  const sanitized = sanitizeLocalTasksForGateway(rawLocalTasks);
  if (isLocalRuntime) return sanitized;
  return sanitized.filter(task => task.kind !== 'client-update' && task.kind !== 'host-update');
}

function extractHttpStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') {
    const msg = String(error ?? '');
    const match = /\bHTTP\s+(\d{3})\b/i.exec(msg);
    return match ? Number(match[1]) : null;
  }
  const rec = error as Record<string, unknown>;
  if (typeof rec.status === 'number' && Number.isFinite(rec.status)) return rec.status;
  if (typeof rec.statusCode === 'number' && Number.isFinite(rec.statusCode)) return rec.statusCode;
  const msg = error instanceof Error ? error.message : text(rec.message);
  const match = /\bHTTP\s+(\d{3})\b/i.exec(msg);
  return match ? Number(match[1]) : null;
}

function isAuthRevokedError(error: unknown): boolean {
  if (isSwarmError(error) && (error.code === 'revoked' || error.code === 'denied')) return true;
  const status = extractHttpStatus(error);
  if (status === 401 || status === 403) return true;
  const rec = record(error);
  const code = text(rec.code).toLowerCase();
  return code === 'revoked' || code === 'denied' || code === 'forbidden' || code === 'unauthorized';
}

function resolveMobileDeps(overrides?: MobileSwarmRuntimeOverrides): MobileSwarmRuntimeDeps {
  const nativeTransport = typeof stateModule.getNativeSwarmTransport === 'function'
    ? stateModule.getNativeSwarmTransport()
    : null;
  const router = overrides?.router !== undefined
    ? overrides.router
    : typeof stateModule.getSwarmServiceRouter === 'function'
      ? stateModule.getSwarmServiceRouter()
      : null;
  const transport = overrides?.transport !== undefined ? overrides.transport : (nativeTransport?.transport ?? null);
  const startWatch = overrides?.startWatch ?? nativeTransport?.startWatch;
  const hasWatched = overrides?.hasWatched ?? nativeTransport?.hasWatched;
  const subscribeRoutes = overrides?.subscribeRoutes ?? nativeTransport?.subscribeRoutes;
  const status = overrides?.status ?? (
    typeof stateModule.swarmStatus === 'function'
      ? stateModule.swarmStatus()
      : { available: false, connected: false, devices: [], reason: 'unavailable', vpnFree: true }
  );
  return { router, transport, startWatch, hasWatched, subscribeRoutes, status };
}

type ReadyInstanceGroup = Readonly<{
  instanceId: string;
  deviceId: string;
  routes: readonly SwarmRoute[];
}>;

function groupReadyRoutesByInstance(readyRoutes: readonly SwarmRoute[]): ReadyInstanceGroup[] {
  const byInstance = new Map<string, { deviceId: string; routes: SwarmRoute[] }>();
  for (const route of readyRoutes) {
    const instanceId = route.offer.instanceId;
    let group = byInstance.get(instanceId);
    if (!group) {
      group = { deviceId: route.offer.deviceId, routes: [] };
      byInstance.set(instanceId, group);
    }
    group.routes.push(route);
  }
  return [...byInstance.entries()].map(([instanceId, group]) => ({
    instanceId,
    deviceId: group.deviceId,
    routes: group.routes,
  }));
}

function readyInstanceSetSignature(readyRoutes: readonly SwarmRoute[]): string {
  if (readyRoutes.length === 0) return '';
  const ids = [...new Set(readyRoutes.map(r => r.offer.instanceId))].sort();
  return ids.join('\0');
}

async function fetchSingleInstanceLocalTasks(
  transport: SwarmRouterTransport,
  instanceId: string,
  routes: readonly SwarmRoute[],
  current: () => boolean,
): Promise<MobilePeerLocalResult> {
  for (const route of routes) {
    if (!current()) return { status: 'failed' };
    try {
      const res = await transport.request<unknown>(route, {
        service: 'catalog',
        method: 'GET',
        path: '/tasks?local=1',
      });
      if (res.status === 401 || res.status === 403) {
        return { status: 'revoked' };
      }
      if (res.status < 200 || res.status >= 300) {
        continue;
      }
      const parsed = parseTasksResponse(res.body);
      if (!parsed) continue;
      // Strictly bind peer response to its own verified offer.instanceId (prevent cross-source spoofing).
      const verified = parsed.tasks.filter(task => task.sourceInstance === instanceId);
      return { status: 'ok', tasks: verified, partial: parsed.partial };
    } catch (error) {
      if (isSwarmError(error) && (error.code === 'denied' || error.code === 'revoked')) {
        return { status: 'revoked' };
      }
    }
  }
  return { status: 'failed' };
}

async function runBoundedConcurrency<T>(
  items: readonly T[],
  limit: number,
  workerFn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      const item = items[cursor++]!;
      await workerFn(item);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, run));
}

/**
 * Fetches background tasks over the authenticated Tandem `catalog` namespace:
 * 1. Requests `GET /tasks` from the first reachable `mirrorReady` catalog mirror (its live tasks +
 *    Folio offline summaries for other sources).
 * 2. Fans out `GET /tasks?local=1` with bounded concurrency to all OTHER reachable `mirrorReady`
 *    mirrors (never re-querying the primary) using the phone's own authorization to overlay live
 *    progress & actionable states. Individual peer failures never block other peers; 401/403 from a
 *    peer purges that peer's Folio summaries cleanly.
 */
export async function fetchMobileSwarmTasks(
  deps: MobileSwarmRuntimeDeps,
  current: () => boolean,
  options?: { concurrency?: number },
): Promise<MobileTasksFetchResult> {
  const transport = deps.transport;
  if (!transport || !isMobileSwarmConnected(deps.status) || !current()) {
    return { ok: false, reason: 'offline' };
  }
  let readyRoutes = inspectMobileSwarmCatalogRoutes(deps).readyRoutes;
  if (readyRoutes.length === 0) {
    await ensureMobileSwarmServiceWatch(deps, 'catalog', true);
    if (!current()) return { ok: false, reason: 'offline' };
    readyRoutes = inspectMobileSwarmCatalogRoutes(deps).readyRoutes;
  }
  if (readyRoutes.length === 0) {
    return { ok: false, reason: 'unavailable' };
  }

  const groups = groupReadyRoutesByInstance(readyRoutes);
  const revokedInstances = new Set<string>();
  let primaryGroup: ReadyInstanceGroup | null = null;
  let primaryData: TasksSnapshotResponse | null = null;
  let sawUnsupported = false;
  let sawInvalid = false;
  let sawNonAuthFailure = false;

  for (const group of groups) {
    if (!current()) return { ok: false, reason: 'offline' };
    for (const route of group.routes) {
      if (!current()) return { ok: false, reason: 'offline' };
      try {
        const res = await transport.request<unknown>(route, {
          service: 'catalog',
          method: 'GET',
          path: '/tasks',
        });
        if (res.status === 401 || res.status === 403) {
          revokedInstances.add(group.instanceId);
          break;
        }
        if (res.status === 404) {
          sawUnsupported = true;
          sawNonAuthFailure = true;
          continue;
        }
        if (res.status < 200 || res.status >= 300) {
          sawNonAuthFailure = true;
          continue;
        }
        const parsed = parseTasksResponse(res.body);
        if (!parsed) {
          sawInvalid = true;
          sawNonAuthFailure = true;
          continue;
        }
        primaryGroup = group;
        primaryData = parsed;
        break;
      } catch (error) {
        if (isSwarmError(error) && (error.code === 'denied' || error.code === 'revoked')) {
          revokedInstances.add(group.instanceId);
          break;
        }
        sawNonAuthFailure = true;
      }
    }
    if (primaryGroup && primaryData) break;
  }

  if (!primaryGroup || !primaryData) {
    if (revokedInstances.size > 0 && !sawNonAuthFailure) {
      throw new SwarmError('denied', 'Tasks denied');
    }
    if (sawInvalid) return { ok: false, reason: 'invalid' };
    if (sawUnsupported) return { ok: false, reason: 'unsupported' };
    return { ok: false, reason: 'unavailable' };
  }

  // Fan out GET /tasks?local=1 to remaining reachable ready mirrors (skip primary & already-revoked).
  const peerGroups = groups.filter(
    g => g.instanceId !== primaryGroup!.instanceId && !revokedInstances.has(g.instanceId),
  );
  const peerResults = new Map<string, MobilePeerLocalResult>();
  const concurrency = Math.max(1, Math.floor(options?.concurrency ?? DEFAULT_MOBILE_PEER_CONCURRENCY));

  await runBoundedConcurrency(peerGroups, concurrency, async peer => {
    if (!current()) return;
    const outcome = await fetchSingleInstanceLocalTasks(transport, peer.instanceId, peer.routes, current);
    peerResults.set(peer.instanceId, outcome);
  });

  if (!current()) return { ok: false, reason: 'offline' };

  const liveInstances: string[] = [primaryGroup.instanceId];
  const livePeerSet = new Set<string>();
  let partial = false;

  for (const [instanceId, outcome] of peerResults) {
    if (outcome.status === 'ok') {
      liveInstances.push(instanceId);
      livePeerSet.add(instanceId);
      if (outcome.partial) partial = true;
    } else if (outcome.status === 'revoked') {
      revokedInstances.add(instanceId);
    } else {
      partial = true;
    }
  }

  const merged = new Map<string, Task>();
  let hasUncoveredUnknown = false;

  for (const task of primaryData.tasks) {
    if (task.sourceInstance === LOCAL_SOURCE_INSTANCE) continue;
    if (revokedInstances.has(task.sourceInstance)) continue;
    if (livePeerSet.has(task.sourceInstance)) continue;
    const trusted = task.sourceInstance === primaryGroup.instanceId ? task : markRemoteTasksOffline([task])[0]!;
    if (trusted.state === 'unknown') hasUncoveredUnknown = true;
    merged.set(taskKey(trusted), trusted);
  }

  for (const [instanceId, outcome] of peerResults) {
    if (outcome.status !== 'ok') continue;
    for (const task of outcome.tasks) {
      if (task.sourceInstance !== instanceId) continue;
      merged.set(taskKey(task), task);
    }
  }

  if (hasUncoveredUnknown || primaryData.partial) {
    partial = true;
  }

  return {
    ok: true,
    data: { tasks: [...merged.values()], partial },
    servedBy: primaryGroup.instanceId,
    liveInstances,
    revokedInstances: [...revokedInstances],
  };
}

/**
 * Incrementally fetches `GET /tasks?local=1` for specific ready `sourceInstance` targets only,
 * avoiding full-fleet refetches when a single peer emits `yuri:tasks-changed`.
 */
export async function fetchMobileSwarmInstancesLocalTasks(
  deps: MobileSwarmRuntimeDeps,
  targetInstanceIds: readonly string[],
  current: () => boolean,
  options?: { concurrency?: number },
): Promise<ReadonlyMap<string, MobilePeerLocalResult>> {
  const results = new Map<string, MobilePeerLocalResult>();
  const transport = deps.transport;
  if (!transport || !isMobileSwarmConnected(deps.status) || !current() || targetInstanceIds.length === 0) {
    return results;
  }
  const wanted = new Set(targetInstanceIds);
  const groups = groupReadyRoutesByInstance(inspectMobileSwarmCatalogRoutes(deps).readyRoutes).filter(g =>
    wanted.has(g.instanceId),
  );
  const concurrency = Math.max(1, Math.floor(options?.concurrency ?? DEFAULT_MOBILE_PEER_CONCURRENCY));
  await runBoundedConcurrency(groups, concurrency, async group => {
    if (!current()) return;
    results.set(
      group.instanceId,
      await fetchSingleInstanceLocalTasks(transport, group.instanceId, group.routes, current),
    );
  });
  return results;
}

/**
 * Sends a single-task command strictly to ready routes whose `offer.instanceId === payload.sourceInstance`.
 * Fails over ONLY across paths of that SAME source instance on pre-dispatch transport failures;
 * never forwards or fails over to a different source instance, and never retries after HTTP 4xx/5xx/503.
 */
export async function sendMobileSwarmTaskCommand(
  deps: MobileSwarmRuntimeDeps,
  payload: TaskCommandPayload,
  current: () => boolean,
): Promise<boolean> {
  const transport = deps.transport;
  if (!transport || !isMobileSwarmConnected(deps.status) || !current()) return false;

  const matchingRoutes = () =>
    inspectMobileSwarmCatalogRoutes(deps).readyRoutes.filter(
      route => route.offer.instanceId === payload.sourceInstance,
    );

  let targetRoutes = matchingRoutes();
  if (targetRoutes.length === 0) {
    await ensureMobileSwarmServiceWatch(deps, 'catalog', true);
    if (!current()) return false;
    targetRoutes = matchingRoutes();
  }
  if (targetRoutes.length === 0) return false;

  const res = await executeWithFailover(targetRoutes, async route => {
    if (!current()) throw new SwarmError('cancelled', 'Task command cancelled');
    const resp = await transport.request<unknown>(route, {
      service: 'catalog',
      method: 'POST',
      path: '/tasks/command',
      body: payload,
    });
    if (resp.status === 401 || resp.status === 403) {
      throw new SwarmError('denied', `Task command denied (${resp.status})`);
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw new SwarmError('unavailable', `Task command HTTP ${resp.status}`);
    }
    return resp;
  });

  const parsed = parseTaskCommandResponse(res.body);
  return parsed?.accepted === true;
}

/**
 * Subscribes to `catalog` `/watch?scope=tasks` for `yuri:tasks-changed` (and `resync_required`).
 * Ignores ordinary catalog `projects`/`sessions` `changed` frames to prevent refresh storms.
 */
export function subscribeMobileSwarmTaskEvents(
  deps: MobileSwarmRuntimeDeps,
  callbacks: {
    targetInstanceId?: string;
    onSelected?: (route: SwarmRoute) => void;
    onReady?: (route: SwarmRoute) => void;
    onTasksChanged: (resyncRequired?: boolean) => void;
    onClosed?: (reason?: string) => void;
  },
): () => void {
  const transport = deps.transport;
  if (!transport || !isMobileSwarmConnected(deps.status)) return () => {};
  const readyRoutes = inspectMobileSwarmCatalogRoutes(deps).readyRoutes;
  const chosen = callbacks.targetInstanceId
    ? readyRoutes.find(r => r.offer.instanceId === callbacks.targetInstanceId)
    : readyRoutes[0];
  if (!chosen) return () => {};
  callbacks.onSelected?.(chosen);

  let active = true;
  const handle: SwarmOpenStreamHandle = transport.openStream(
    chosen,
    { service: 'catalog', method: 'GET', path: '/watch?scope=tasks' },
    {
      onReady(route) {
        if (!active) {
          handle.close();
          return;
        }
        callbacks.onReady?.(route);
      },
      onEvent(frame) {
        if (!active) return;
        const type = frame.type?.trim() ?? '';
        const innerType = text(frame.data?.type).trim();
        if (type === 'yuri:tasks-changed' || innerType === 'yuri:tasks-changed') {
          callbacks.onTasksChanged(false);
          return;
        }
        if (type === 'resync_required') {
          callbacks.onTasksChanged(true);
          return;
        }
        if (type === 'changed') {
          const scope = text(frame.data?.scope).trim();
          if (scope.startsWith('tasks:')) {
            callbacks.onTasksChanged(false);
          }
        }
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

function matchesDesktopTaskEvent(event: RuntimeEvent): boolean {
  if (DESKTOP_TASKS_EVENTS.has(event.type)) return true;
  if (event.type === 'yuri:host-event') {
    const innerType = text(record(event.body.payload).type);
    return DESKTOP_TASKS_EVENTS.has(innerType);
  }
  return false;
}

function scopeKeyOf(scope: RuntimeScope | null | undefined): string {
  return scope ? `${scope.hostID}\0${scope.lease}` : '';
}

function tryResolveActiveHostRuntime() {
  try {
    const fn = (stateModule as { resolveActiveHostRuntime?: () => { connection: () => Connection | null } | null })
      .resolveActiveHostRuntime;
    return typeof fn === 'function' ? fn() : null;
  } catch {
    return null;
  }
}

export function createTaskCenterHost(options: TaskCenterHostOptions = {}): TaskCenterHost {
  const desktop = isDesktopEnvironment(options.desktop);
  const debounceMs = Math.max(0, options.debounceMs ?? 120);
  const localPushDebounceMs = Math.max(0, options.localPushDebounceMs ?? 150);
  const transientDelayMs = Math.max(0, options.transientDelayMs ?? 600);
  const mobilePeerConcurrency = Math.max(1, Math.floor(options.mobilePeerConcurrency ?? DEFAULT_MOBILE_PEER_CONCURRENCY));
  const mobileOpenFallbackPollMs = Math.max(250, Math.floor(options.mobileOpenFallbackPollMs ?? DEFAULT_MOBILE_OPEN_FALLBACK_POLL_MS));
  const now = options.now ?? Date.now;
  const nextCommandId = options.createCommandId ?? (() => defaultCommandId(now));

  const localSource = (options.createLocalTasks ?? createLocalTasks)();
  const openSig = signal(false);
  const remoteTasksSig = signal<readonly Task[]>([]);
  const revealTickSig = signal(0);

  let disposed = false;
  let refreshEpoch = 0;
  let activeRefresh: Promise<void> | null = null;
  let pendingTrailingFullRefresh = false;
  const dirtyMobileInstances = new Set<string>();
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let revealTimer: ReturnType<typeof setTimeout> | undefined;
  let revealDeadline: number | null = null;

  const lastKnownByKey = new Map<string, Task>();
  const stableOrder = new Map<string, number>();
  const firstSeenAt = new Map<string, number>();
  const inFlightCommands = new Set<string>();
  let nextStableSeq = 0;

  const clearRefreshTimer = () => {
    if (refreshTimer !== undefined) {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
    }
  };

  const clearRevealTimer = () => {
    if (revealTimer !== undefined) {
      clearTimeout(revealTimer);
      revealTimer = undefined;
      revealDeadline = null;
    }
  };

  const clearRemoteState = () => {
    refreshEpoch++;
    pendingTrailingFullRefresh = false;
    dirtyMobileInstances.clear();
    clearRefreshTimer();
    for (const [key, task] of [...lastKnownByKey.entries()]) {
      if (task.sourceInstance !== LOCAL_SOURCE_INSTANCE) {
        lastKnownByKey.delete(key);
      }
    }
    if (untracked(remoteTasksSig).length > 0) {
      remoteTasksSig.set([]);
    }
  };

  const purgeRemoteInstanceState = (instanceId: string) => {
    for (const [key, task] of [...lastKnownByKey.entries()]) {
      if (task.sourceInstance === instanceId) {
        lastKnownByKey.delete(key);
      }
    }
    const prev = untracked(remoteTasksSig);
    const next = prev.filter(task => task.sourceInstance !== instanceId);
    if (next.length !== prev.length) {
      remoteTasksSig.set(next);
    }
  };

  const degradeRemoteStateOffline = () => {
    const prev = untracked(remoteTasksSig);
    if (prev.length === 0) return;
    const degraded = markRemoteTasksOffline(prev);
    for (const task of degraded) {
      lastKnownByKey.set(taskKey(task), task);
    }
    remoteTasksSig.set(degraded);
  };

  const adoptRemoteTasks = (incoming: readonly Task[], revokedInstances?: readonly string[]) => {
    if (revokedInstances && revokedInstances.length > 0) {
      const revokedSet = new Set(revokedInstances);
      for (const [key, task] of [...lastKnownByKey.entries()]) {
        if (revokedSet.has(task.sourceInstance)) {
          lastKnownByKey.delete(key);
        }
      }
    }
    const nextRemote: Task[] = [];
    const seen = new Set<string>();
    for (const task of incoming) {
      const key = taskKey(task);
      seen.add(key);
      const current = task.state === 'unknown' ? task : reconcileTaskRevision(lastKnownByKey.get(key), task);
      nextRemote.push(current);
      lastKnownByKey.set(key, current);
    }
    for (const [key, task] of [...lastKnownByKey.entries()]) {
      if (task.sourceInstance !== LOCAL_SOURCE_INSTANCE && !seen.has(key)) {
        lastKnownByKey.delete(key);
      }
    }
    remoteTasksSig.set(nextRemote);
  };

  const applyMobileInstanceUpdates = (updates: ReadonlyMap<string, MobilePeerLocalResult>) => {
    if (updates.size === 0) return;
    const prev = untracked(remoteTasksSig);
    const nextByKey = new Map<string, Task>();

    for (const task of prev) {
      const outcome = updates.get(task.sourceInstance);
      if (!outcome) {
        nextByKey.set(taskKey(task), task);
        continue;
      }
      if (outcome.status === 'ok' || outcome.status === 'revoked') {
        // Replaced wholesale by peer live tasks or purged on revocation.
        continue;
      }
      // Failed refresh for this single peer -> degrade only this peer's entries.
      const degraded = markRemoteTasksOffline([task])[0]!;
      nextByKey.set(taskKey(degraded), degraded);
      lastKnownByKey.set(taskKey(degraded), degraded);
    }

    for (const [instanceId, outcome] of updates) {
      if (outcome.status === 'revoked') {
        for (const [key, task] of [...lastKnownByKey.entries()]) {
          if (task.sourceInstance === instanceId) lastKnownByKey.delete(key);
        }
        continue;
      }
      if (outcome.status === 'ok') {
        const freshKeys = new Set<string>();
        for (const task of outcome.tasks) {
          if (task.sourceInstance !== instanceId) continue;
          const key = taskKey(task);
          freshKeys.add(key);
          const current = reconcileTaskRevision(lastKnownByKey.get(key), task);
          nextByKey.set(key, current);
          lastKnownByKey.set(key, current);
        }
        for (const [key, task] of [...lastKnownByKey.entries()]) {
          if (task.sourceInstance === instanceId && !freshKeys.has(key)) {
            lastKnownByKey.delete(key);
          }
        }
      }
    }

    remoteTasksSig.set([...nextByKey.values()]);
  };

  // --- Desktop runtime state & sync ---
  const boundDesktopRuntime = desktop ? tryResolveActiveHostRuntime() : null;
  const readDesktopConnection = (): Connection | null => {
    if (options.connection) return options.connection();
    if (boundDesktopRuntime) return boundDesktopRuntime.connection();
    return typeof stateModule.app?.connection === 'function' ? stateModule.app.connection() : null;
  };
  const isCurrentDesktopRuntimeLocal = (scope?: RuntimeScope | null): boolean => {
    if (options.isLocalRuntime) return options.isLocalRuntime();
    return isLocalDesktopConnection(readDesktopConnection(), scope);
  };

  const ownsHostLane = desktop && !options.hostLane;
  const hostLane: ScopeLaneController | null = desktop
    ? (options.hostLane ?? createScopeLane({ requireLifecycleActive: false }))
    : null;

  let localPushTimer: ReturnType<typeof setTimeout> | undefined;
  let localPushEpoch = 0;
  let lastPushedLocalSignature: string | null = null;
  let hasPushedNonEmptyForScope = false;
  let localPushUnsupportedScope: string | null = null;
  let desktopLastAccountKey = options.swarmCatalog ? untracked(options.swarmCatalog.accountScopeKey) : '';
  const detectedSelfInstanceSig = signal<string | null>(null);

  const clearLocalPushTimer = () => {
    if (localPushTimer !== undefined) {
      clearTimeout(localPushTimer);
      localPushTimer = undefined;
    }
  };

  const resetLocalPushState = () => {
    localPushEpoch++;
    clearLocalPushTimer();
    lastPushedLocalSignature = null;
    hasPushedNonEmptyForScope = false;
    localPushUnsupportedScope = null;
    detectedSelfInstanceSig.set(null);
  };

  async function pushLocalTasksToGateway(lane: ScopeLane, rawLocalTasks: readonly Task[]): Promise<void> {
    if (disposed || !desktop || !lane.current()) return;
    const scopeKey = scopeKeyOf(lane.scope);
    if (scopeKey && scopeKey === localPushUnsupportedScope) return;

    const isLocal = isCurrentDesktopRuntimeLocal(lane.scope);
    const filtered = filterDesktopLocalTasksForPush(rawLocalTasks, isLocal);
    if (filtered.length === 0 && !hasPushedNonEmptyForScope) return;

    const sig = localTasksPayloadSignature(filtered);
    if (sig === lastPushedLocalSignature) return;

    const myPushEpoch = ++localPushEpoch;
    try {
      const reply = record(await lane.request('/api/yuri/swarm/tasks/local', 'POST', { tasks: filtered }));
      if (disposed || myPushEpoch !== localPushEpoch || !lane.current()) return;
      const reportedSelf = text(reply.sourceInstance).trim() || text(reply.instanceId).trim();
      if (reportedSelf && reportedSelf !== LOCAL_SOURCE_INSTANCE) {
        detectedSelfInstanceSig.set(reportedSelf);
      }
      lastPushedLocalSignature = sig;
      hasPushedNonEmptyForScope = filtered.length > 0;
    } catch (error) {
      if (disposed || myPushEpoch !== localPushEpoch) return;
      const status = extractHttpStatus(error);
      if (status === 403 || status === 404 || status === 405) {
        localPushUnsupportedScope = scopeKey;
      }
    }
  }

  const scheduleLocalPush = (lane: ScopeLane | null, rawLocalTasks: readonly Task[]) => {
    if (disposed || !desktop || !lane?.current()) return;
    const scopeKey = scopeKeyOf(lane.scope);
    if (scopeKey && scopeKey === localPushUnsupportedScope) return;
    const isLocal = isCurrentDesktopRuntimeLocal(lane.scope);
    const filtered = filterDesktopLocalTasksForPush(rawLocalTasks, isLocal);
    if (filtered.length === 0 && !hasPushedNonEmptyForScope) return;
    const sig = localTasksPayloadSignature(filtered);
    if (sig === lastPushedLocalSignature) return;

    clearLocalPushTimer();
    localPushTimer = setTimeout(() => {
      localPushTimer = undefined;
      const currentLane = hostLane ? untracked(hostLane.lane) : null;
      if (disposed || !currentLane?.current()) return;
      void pushLocalTasksToGateway(currentLane, untracked(localSource.tasks));
    }, localPushDebounceMs);
  };

  async function fetchDesktopTasks(): Promise<void> {
    if (disposed || !desktop || !hostLane) return;
    if (activeRefresh) {
      pendingTrailingFullRefresh = true;
      return activeRefresh;
    }
    clearRefreshTimer();
    pendingTrailingFullRefresh = false;
    const lane = untracked(hostLane.lane);
    if (!lane?.current()) {
      clearRemoteState();
      return;
    }
    const myEpoch = ++refreshEpoch;
    const work = (async () => {
      try {
        const raw = await lane.request('/api/yuri/swarm/tasks', 'GET');
        if (disposed || myEpoch !== refreshEpoch || !lane.current()) return;
        const parsed = parseTasksResponse(raw);
        if (!parsed) {
          degradeRemoteStateOffline();
          return;
        }
        if (parsed.selfInstanceId) {
          detectedSelfInstanceSig.set(parsed.selfInstanceId);
        }
        adoptRemoteTasks(parsed.tasks);
      } catch (error) {
        if (disposed || myEpoch !== refreshEpoch || !lane.current()) return;
        if (isAuthRevokedError(error)) {
          clearRemoteState();
          return;
        }
        const status = extractHttpStatus(error);
        if (status === 404) {
          clearRemoteState();
          return;
        }
        degradeRemoteStateOffline();
      }
    })();

    activeRefresh = work;
    try {
      await work;
    } finally {
      if (activeRefresh === work) activeRefresh = null;
      if (pendingTrailingFullRefresh && !disposed) {
        pendingTrailingFullRefresh = false;
        void fetchDesktopTasks();
      }
    }
  }

  // --- Mobile runtime state & multi-source sync ---
  type MobileWatchEntry = { routeId: string; ready: boolean; stop: () => void };
  let mobileAuthorizedKey = '';
  let mobileWatchAccountKey = '';
  let lastMobileReadyInstanceSig = '';
  let hasCompletedMobileSnapshot = false;
  const mobileWatches = new Map<string, MobileWatchEntry>();
  let mobileFallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeMobileRoutes: (() => void) | null = null;
  let boundSubscribeMobileRoutes: MobileSwarmRuntimeDeps['subscribeRoutes'] | undefined;

  const clearMobileFallbackTimer = () => {
    if (mobileFallbackTimer !== undefined) {
      clearTimeout(mobileFallbackTimer);
      mobileFallbackTimer = undefined;
    }
  };

  const stopAllMobileWatches = () => {
    clearMobileFallbackTimer();
    mobileWatchAccountKey = '';
    for (const entry of mobileWatches.values()) {
      entry.stop();
    }
    mobileWatches.clear();
  };

  const detachMobileRouteSubscription = () => {
    if (unsubscribeMobileRoutes) {
      const off = unsubscribeMobileRoutes;
      unsubscribeMobileRoutes = null;
      off();
    }
    boundSubscribeMobileRoutes = undefined;
  };

  const flushScheduledRefresh = () => {
    refreshTimer = undefined;
    if (disposed) return;
    if (desktop) {
      pendingTrailingFullRefresh = false;
      void fetchDesktopTasks();
      return;
    }
    if (pendingTrailingFullRefresh || !hasCompletedMobileSnapshot) {
      pendingTrailingFullRefresh = false;
      dirtyMobileInstances.clear();
      void fetchMobileTasks();
      return;
    }
    if (dirtyMobileInstances.size > 0) {
      const targets = [...dirtyMobileInstances];
      dirtyMobileInstances.clear();
      void fetchMobileInstancesOnly(targets);
    }
  };

  const scheduleRefresh = (full = true) => {
    if (disposed) return;
    if (full) pendingTrailingFullRefresh = true;
    if (activeRefresh) return;
    clearRefreshTimer();
    refreshTimer = setTimeout(flushScheduledRefresh, debounceMs);
  };

  const scheduleMobileInstanceRefresh = (instanceId: string) => {
    if (disposed || desktop) return;
    if (!hasCompletedMobileSnapshot) {
      scheduleRefresh(true);
      return;
    }
    dirtyMobileInstances.add(instanceId);
    if (activeRefresh) return;
    clearRefreshTimer();
    refreshTimer = setTimeout(flushScheduledRefresh, debounceMs);
  };

  const syncMobileOpenFallbackPoll = (deps: MobileSwarmRuntimeDeps) => {
    clearMobileFallbackTimer();
    if (disposed || desktop || !untracked(openSig) || !isLifecycleForeground() || !isMobileSwarmConnected(deps.status)) {
      return;
    }
    const groups = groupReadyRoutesByInstance(inspectMobileSwarmCatalogRoutes(deps).readyRoutes);
    const uncovered = groups
      .map(g => g.instanceId)
      .filter(id => !mobileWatches.get(id)?.ready);
    const hasUnfinished = untracked(remoteTasksSig).some(t => isUnfinishedTaskState(t.state));
    if (uncovered.length === 0 || !hasUnfinished) return;

    mobileFallbackTimer = setTimeout(() => {
      mobileFallbackTimer = undefined;
      if (disposed || !untracked(openSig) || !isLifecycleForeground()) return;
      const latestDeps = resolveMobileDeps(options.mobileRuntime);
      if (!isMobileSwarmConnected(latestDeps.status)) return;
      const latestGroups = groupReadyRoutesByInstance(inspectMobileSwarmCatalogRoutes(latestDeps).readyRoutes);
      const stillUncovered = latestGroups
        .map(g => g.instanceId)
        .filter(id => !mobileWatches.get(id)?.ready);
      if (stillUncovered.length > 0) {
        void fetchMobileInstancesOnly(stillUncovered);
      }
      syncMobileOpenFallbackPoll(latestDeps);
    }, mobileOpenFallbackPollMs);
  };

  const ensureMobileWatches = (deps: MobileSwarmRuntimeDeps) => {
    if (disposed || desktop || !isLifecycleForeground() || !isMobileSwarmConnected(deps.status) || !deps.status.self) {
      stopAllMobileWatches();
      return;
    }
    const isOpen = untracked(openSig);
    const hasUnfinished = untracked(remoteTasksSig).some(t => isUnfinishedTaskState(t.state));
    if (!isOpen && !hasUnfinished) {
      stopAllMobileWatches();
      return;
    }

    const accountKey = `${formatMobileSwarmIdentityKey(deps.status.self)}\0${deps.status.membershipEpoch ?? 0}`;
    if (mobileWatchAccountKey && mobileWatchAccountKey !== accountKey) {
      stopAllMobileWatches();
    }
    mobileWatchAccountKey = accountKey;

    const groups = groupReadyRoutesByInstance(inspectMobileSwarmCatalogRoutes(deps).readyRoutes);
    const maxWatches = isOpen ? MAX_MOBILE_WATCH_INSTANCES : 1;
    const desired = groups.slice(0, maxWatches);
    const desiredIds = new Set(desired.map(g => g.instanceId));

    // Drop watches that are no longer desired or whose primary route changed.
    for (const [instanceId, entry] of [...mobileWatches.entries()]) {
      const target = desired.find(g => g.instanceId === instanceId);
      if (!desiredIds.has(instanceId) || !target || target.routes[0]?.offer.id !== entry.routeId) {
        entry.stop();
        mobileWatches.delete(instanceId);
      }
    }

    // Open `/watch?scope=tasks` per desired ready source instance.
    for (const group of desired) {
      if (mobileWatches.has(group.instanceId)) continue;
      let selectedRouteId = '';
      const entry: MobileWatchEntry = { routeId: '', ready: false, stop: () => {} };
      const stop = subscribeMobileSwarmTaskEvents(deps, {
        targetInstanceId: group.instanceId,
        onSelected: route => {
          selectedRouteId = route.offer.id;
          entry.routeId = selectedRouteId;
        },
        onReady: () => {
          entry.ready = true;
          syncMobileOpenFallbackPoll(resolveMobileDeps(options.mobileRuntime));
        },
        onTasksChanged: resyncRequired => {
          if (disposed) return;
          if (resyncRequired) {
            scheduleRefresh(true);
          } else {
            scheduleMobileInstanceRefresh(group.instanceId);
          }
        },
        onClosed: reason => {
          if (mobileWatches.get(group.instanceId) === entry) {
            mobileWatches.delete(group.instanceId);
          }
          if (reason === 'revoked' || reason === 'denied' || reason === 'sign_out') {
            purgeRemoteInstanceState(group.instanceId);
          }
          syncMobileOpenFallbackPoll(resolveMobileDeps(options.mobileRuntime));
        },
      });
      if (!selectedRouteId) {
        stop();
        continue;
      }
      entry.stop = stop;
      mobileWatches.set(group.instanceId, entry);
    }

    syncMobileOpenFallbackPoll(deps);
  };

  const syncMobileRouteSubscription = (deps: MobileSwarmRuntimeDeps) => {
    if (desktop) return;
    if (deps.subscribeRoutes === boundSubscribeMobileRoutes) return;
    detachMobileRouteSubscription();
    if (typeof deps.subscribeRoutes === 'function') {
      boundSubscribeMobileRoutes = deps.subscribeRoutes;
      unsubscribeMobileRoutes = deps.subscribeRoutes((event: SwarmRoutesChangeEvent) => {
        if (disposed || event.service !== 'catalog') return;
        if (event.type === 'stale' && event.reason === 'revoked') {
          lastMobileReadyInstanceSig = '';
          hasCompletedMobileSnapshot = false;
          stopAllMobileWatches();
          clearRemoteState();
          return;
        }
        const latestDeps = resolveMobileDeps(options.mobileRuntime);
        if (!isMobileSwarmConnected(latestDeps.status)) {
          stopAllMobileWatches();
          return;
        }
        const avail = inspectMobileSwarmCatalogRoutes(latestDeps);
        const nextSig = readyInstanceSetSignature(avail.readyRoutes);
        if (!nextSig) {
          lastMobileReadyInstanceSig = '';
          stopAllMobileWatches();
          degradeRemoteStateOffline();
          return;
        }
        const instancesChanged = nextSig !== lastMobileReadyInstanceSig;
        lastMobileReadyInstanceSig = nextSig;
        if (isLifecycleForeground()) {
          if (instancesChanged || event.type === 'stale' || event.type === 'network') {
            scheduleRefresh(true);
          } else {
            // Same ready mirror set (e.g. routine catalog coverage/metadata heartbeat): skip redundant GET!
            ensureMobileWatches(latestDeps);
          }
        }
      });
    }
  };

  const drainPendingMobileRefresh = () => {
    if (disposed || !isLifecycleForeground()) return;
    if (pendingTrailingFullRefresh) {
      pendingTrailingFullRefresh = false;
      dirtyMobileInstances.clear();
      void fetchMobileTasks();
    } else if (dirtyMobileInstances.size > 0) {
      const targets = [...dirtyMobileInstances];
      dirtyMobileInstances.clear();
      void fetchMobileInstancesOnly(targets);
    }
  };

  async function fetchMobileInstancesOnly(targetInstanceIds: readonly string[]): Promise<void> {
    if (disposed || desktop || targetInstanceIds.length === 0) return;
    if (activeRefresh) {
      for (const id of targetInstanceIds) dirtyMobileInstances.add(id);
      return activeRefresh;
    }
    const deps = resolveMobileDeps(options.mobileRuntime);
    const identity = resolveMobileSwarmIdentity(deps.status);
    const acct = identity ? formatMobileSwarmIdentityKey(identity) : null;
    if (!acct || isMobileSwarmRevokedOrSignedOut(deps.status) || !isMobileSwarmConnected(deps.status)) {
      return;
    }

    const myEpoch = refreshEpoch;
    const isStillCurrent = () =>
      !disposed &&
      myEpoch === refreshEpoch &&
      mobileSwarmAuthorizedAccountKey(resolveMobileDeps(options.mobileRuntime).status) === acct;

    const work = (async () => {
      const updates = await fetchMobileSwarmInstancesLocalTasks(deps, targetInstanceIds, isStillCurrent, {
        concurrency: mobilePeerConcurrency,
      });
      if (!isStillCurrent()) return;
      applyMobileInstanceUpdates(updates);
      ensureMobileWatches(resolveMobileDeps(options.mobileRuntime));
    })();

    activeRefresh = work;
    try {
      await work;
    } finally {
      if (activeRefresh === work) activeRefresh = null;
      drainPendingMobileRefresh();
    }
  }

  async function fetchMobileTasks(): Promise<void> {
    if (disposed || desktop) return;
    if (activeRefresh) {
      pendingTrailingFullRefresh = true;
      return activeRefresh;
    }
    clearRefreshTimer();
    pendingTrailingFullRefresh = false;
    dirtyMobileInstances.clear();
    const deps = resolveMobileDeps(options.mobileRuntime);
    syncMobileRouteSubscription(deps);
    const identity = resolveMobileSwarmIdentity(deps.status);
    const acct = identity ? formatMobileSwarmIdentityKey(identity) : null;
    if (!acct || isMobileSwarmRevokedOrSignedOut(deps.status)) {
      mobileAuthorizedKey = '';
      lastMobileReadyInstanceSig = '';
      hasCompletedMobileSnapshot = false;
      stopAllMobileWatches();
      clearRemoteState();
      return;
    }
    if (mobileAuthorizedKey && mobileAuthorizedKey !== acct) {
      lastMobileReadyInstanceSig = '';
      hasCompletedMobileSnapshot = false;
      stopAllMobileWatches();
      clearRemoteState();
      inFlightCommands.clear();
    }
    mobileAuthorizedKey = acct;

    if (!isMobileSwarmConnected(deps.status)) {
      stopAllMobileWatches();
      degradeRemoteStateOffline();
      return;
    }

    const myEpoch = ++refreshEpoch;
    const isStillCurrent = () =>
      !disposed &&
      myEpoch === refreshEpoch &&
      mobileSwarmAuthorizedAccountKey(resolveMobileDeps(options.mobileRuntime).status) === acct;

    const work = (async () => {
      try {
        const result = await fetchMobileSwarmTasks(deps, isStillCurrent, { concurrency: mobilePeerConcurrency });
        if (!isStillCurrent()) return;
        const latestDeps = resolveMobileDeps(options.mobileRuntime);
        lastMobileReadyInstanceSig = readyInstanceSetSignature(inspectMobileSwarmCatalogRoutes(latestDeps).readyRoutes);
        if (result.ok) {
          hasCompletedMobileSnapshot = true;
          adoptRemoteTasks(result.data.tasks, result.revokedInstances);
          ensureMobileWatches(latestDeps);
          return;
        }
        if (result.reason === 'unsupported') {
          clearRemoteState();
          return;
        }
        degradeRemoteStateOffline();
      } catch (error) {
        if (!isStillCurrent()) return;
        if (isAuthRevokedError(error)) {
          hasCompletedMobileSnapshot = false;
          stopAllMobileWatches();
          clearRemoteState();
          return;
        }
        degradeRemoteStateOffline();
      }
    })();

    activeRefresh = work;
    try {
      await work;
    } finally {
      if (activeRefresh === work) activeRefresh = null;
      drainPendingMobileRefresh();
    }
  }

  // --- Wire desktop subscriptions & effects ---
  const disposers: Array<() => void> = [];

  if (desktop && hostLane) {
    disposers.push(
      hostLane.onRetire(() => {
        clearRemoteState();
        resetLocalPushState();
        inFlightCommands.clear();
      }),
    );

    disposers.push(
      hostLane.onLane(next => {
        if (!next) {
          clearRemoteState();
          resetLocalPushState();
          inFlightCommands.clear();
          return;
        }
        if (!disposed) {
          resetLocalPushState();
          void fetchDesktopTasks();
          scheduleLocalPush(next, untracked(localSource.tasks));
        }
      }),
    );

    // Runtime SSE events (scope-fenced, zero extra polling)
    const hasSubscribe =
      Object.prototype.hasOwnProperty.call(stateModule, 'subscribeRuntimeEvents') &&
      typeof stateModule.subscribeRuntimeEvents === 'function';
    const isPooledFn =
      Object.prototype.hasOwnProperty.call(stateModule, 'hasActiveHostRuntime') &&
      typeof stateModule.hasActiveHostRuntime === 'function'
        ? stateModule.hasActiveHostRuntime
        : null;

    if (hasSubscribe) {
      const pooled = isPooledFn ? isPooledFn() : false;
      disposers.push(
        stateModule.subscribeRuntimeEvents((event, envelope) => {
          if (disposed || !matchesDesktopTaskEvent(event)) return;
          const lane = untracked(hostLane.lane);
          if (!lane?.current()) return;
          if (!pooled && lane.scope) {
            try {
              const received = runtimeScopeFrom(envelope.expectedHost);
              if (!received || !sameRuntimeScope(received, lane.scope)) return;
            } catch {
              return;
            }
          }
          if (event.type === 'reconnected' || event.type === 'event-stream-ready' || event.type === 'yuri:event-stream-ready') {
            scheduleLocalPush(lane, untracked(localSource.tasks));
          }
          scheduleRefresh(true);
        }),
      );
    } else if (typeof host?.on === 'function') {
      const accepts = (payload: unknown): ScopeLane | null => {
        const lane = untracked(hostLane.lane);
        if (!lane?.current() || !lane.scope) return null;
        try {
          const received = runtimeScopeFrom(record(payload).expectedHost);
          return received && sameRuntimeScope(received, lane.scope) ? lane : null;
        } catch {
          return null;
        }
      };
      disposers.push(
        host.on('runtime.events', payload => {
          if (disposed) return;
          const lane = accepts(payload);
          if (!lane) return;
          const env = record(payload);
          const key = env.key;
          if ((key !== 'global' && key !== 'chat') || !Array.isArray(env.items)) return;
          for (const item of env.items) {
            if (typeof item !== 'string') continue;
            const event = runtimeEventDataFrom(key, item);
            if (event && matchesDesktopTaskEvent(event)) {
              scheduleRefresh(true);
              break;
            }
          }
        }),
      );
      disposers.push(
        host.on('runtime.event', payload => {
          if (disposed) return;
          const lane = accepts(payload);
          if (!lane) return;
          const event = runtimeEventFrom(payload);
          if (event && matchesDesktopTaskEvent(event)) scheduleRefresh(true);
        }),
      );
    }

    if (typeof host?.on === 'function') {
      disposers.push(
        host.on(DESKTOP_SWARM_AUTH_CHANGED_EVENT, payload => {
          if (disposed) return;
          const lane = untracked(hostLane.lane);
          if (!lane?.current()) return;
          const eventHostId =
            payload && typeof payload === 'object' && typeof (payload as { hostID?: unknown }).hostID === 'string'
              ? ((payload as { hostID: string }).hostID).trim()
              : '';
          if (eventHostId && lane.scope?.hostID && eventHostId !== lane.scope.hostID) return;
          clearRemoteState();
          resetLocalPushState();
          void fetchDesktopTasks();
        }),
      );
      disposers.push(
        host.on('desktop.system.resume', () => {
          if (disposed) return;
          const lane = untracked(hostLane.lane);
          if (!lane?.current()) return;
          scheduleRefresh(true);
        }),
      );
    }

    // Track local task changes and active connection; push only permitted local tasks to GW /local.
    effect(() => {
      const lane = hostLane.lane();
      const localList = localSource.tasks();
      readDesktopConnection();
      options.isLocalRuntime?.();
      untracked(() => {
        if (disposed || !lane?.current()) return;
        scheduleLocalPush(lane, localList);
      });
    });

    // React to optional desktop swarmCatalog auth transitions
    if (options.swarmCatalog) {
      const catalog = options.swarmCatalog;
      effect(() => {
        const phase = catalog.phase();
        const acct = catalog.accountScopeKey();
        untracked(() => {
          if (disposed) return;
          if (phase === 'revoked') {
            desktopLastAccountKey = '';
            clearRemoteState();
            inFlightCommands.clear();
            return;
          }
          if (desktopLastAccountKey && acct && desktopLastAccountKey !== acct) {
            clearRemoteState();
            inFlightCommands.clear();
          }
          if (acct) desktopLastAccountKey = acct;
          if (phase === 'authorized_offline') {
            degradeRemoteStateOffline();
          } else if (phase === 'connected') {
            scheduleRefresh(true);
          }
        });
      });
    }

    // Initial leading GET if a lane is already active at mount
    const initialLane = untracked(hostLane.lane);
    if (initialLane?.current()) {
      void fetchDesktopTasks();
      scheduleLocalPush(initialLane, untracked(localSource.tasks));
    }
  } else if (!desktop) {
    let lastMobileScope = '';
    let wasForeground = isLifecycleForeground();
    effect(() => {
      const deps = resolveMobileDeps(options.mobileRuntime);
      const fg = isLifecycleForeground();
      const isOpen = openSig();
      const identity = resolveMobileSwarmIdentity(deps.status);
      const acct = identity ? formatMobileSwarmIdentityKey(identity) : null;
      const connected = isMobileSwarmConnected(deps.status);
      const revoked = isMobileSwarmRevokedOrSignedOut(deps.status);
      const scope = acct ? `${acct}\0${deps.status.membershipEpoch ?? 0}\0${connected ? 'on' : 'off'}` : '';

      untracked(() => {
        const resumedToForeground = !wasForeground && fg;
        wasForeground = fg;
        if (disposed) return;
        syncMobileRouteSubscription(deps);
        if (!acct || revoked) {
          lastMobileScope = '';
          mobileAuthorizedKey = '';
          lastMobileReadyInstanceSig = '';
          hasCompletedMobileSnapshot = false;
          stopAllMobileWatches();
          clearRemoteState();
          inFlightCommands.clear();
          return;
        }
        if (mobileAuthorizedKey && mobileAuthorizedKey !== acct) {
          lastMobileScope = '';
          lastMobileReadyInstanceSig = '';
          hasCompletedMobileSnapshot = false;
          stopAllMobileWatches();
          clearRemoteState();
          inFlightCommands.clear();
        }
        mobileAuthorizedKey = acct;

        if (!fg) {
          stopAllMobileWatches();
          return;
        }
        if (!connected) {
          lastMobileScope = scope;
          stopAllMobileWatches();
          degradeRemoteStateOffline();
          return;
        }
        if (scope !== lastMobileScope || resumedToForeground) {
          lastMobileScope = scope;
          void fetchMobileTasks();
        } else {
          void isOpen;
          ensureMobileWatches(deps);
        }
      });
    });
  }

  // --- Merged, stably-ordered, transient-gated task list ---
  const tasks = computed<readonly Task[]>(() => {
    const localList = localSource.tasks();
    const remoteList = remoteTasksSig();
    const isOpen = openSig();
    revealTickSig();

    let selfInstanceId: string | null = detectedSelfInstanceSig();
    let localDeviceName: string | undefined;
    if (desktop && options.swarmCatalog) {
      const st = options.swarmCatalog.status();
      selfInstanceId = st.self?.instanceId ?? selfInstanceId;
      if (st.self?.deviceId) {
        localDeviceName = options.swarmCatalog.verifiedDeviceNames().get(st.self.deviceId);
      }
    }

    const merged = mergeTaskSnapshots({
      localTasks: localList,
      remoteTasks: remoteList,
      selfInstanceId,
      localDeviceName,
      previousByKey: lastKnownByKey,
    });

    const currentNow = now();
    const activeKeys = new Set<string>();
    let earliestPendingDeadline: number | null = null;

    for (const task of merged) {
      const key = taskKey(task);
      activeKeys.add(key);
      if (!stableOrder.has(key)) stableOrder.set(key, ++nextStableSeq);
      if (!firstSeenAt.has(key)) firstSeenAt.set(key, currentNow);
      const seenAt = firstSeenAt.get(key)!;
      if (!shouldRevealTask(task, seenAt, currentNow, isOpen, transientDelayMs)) {
        const deadline = seenAt + transientDelayMs;
        if (earliestPendingDeadline === null || deadline < earliestPendingDeadline) {
          earliestPendingDeadline = deadline;
        }
      }
    }

    for (const key of [...stableOrder.keys()]) {
      if (!activeKeys.has(key)) {
        stableOrder.delete(key);
        firstSeenAt.delete(key);
      }
    }

    if (!disposed) {
      if (earliestPendingDeadline !== null) {
        if (revealDeadline === null || earliestPendingDeadline < revealDeadline) {
          clearRevealTimer();
          revealDeadline = earliestPendingDeadline;
          const wait = Math.max(0, earliestPendingDeadline - currentNow);
          revealTimer = setTimeout(() => {
            revealTimer = undefined;
            revealDeadline = null;
            if (!disposed) revealTickSig.update(v => v + 1);
          }, wait);
        }
      } else if (revealTimer !== undefined) {
        clearRevealTimer();
      }
    }

    const visible = isOpen
      ? merged
      : merged.filter(task => shouldRevealTask(task, firstSeenAt.get(taskKey(task)) ?? currentNow, currentNow, false, transientDelayMs));

    return sortTasks(visible, stableOrder);
  });

  function refresh() {
    if (disposed) return;
    if (desktop) {
      const lane = hostLane ? untracked(hostLane.lane) : null;
      if (lane?.current()) {
        void pushLocalTasksToGateway(lane, untracked(localSource.tasks));
      }
      void fetchDesktopTasks();
    } else {
      void fetchMobileTasks();
    }
  }

  function command(task: Task, action: TaskAction) {
    if (disposed || !canDispatchTaskAction(task, action)) return;
    const dedupeKey = `${task.sourceInstance}\0${task.id}\0${task.revision}\0${action}`;
    if (inFlightCommands.has(dedupeKey)) return;
    inFlightCommands.add(dedupeKey);

    if (task.sourceInstance === LOCAL_SOURCE_INSTANCE && task.kind !== 'host-update') {
      void Promise.resolve()
        .then(() => localSource.command(task, action))
        .then(accepted => {
          if (disposed || !accepted) return;
          if (desktop && hostLane) {
            const lane = untracked(hostLane.lane);
            if (lane?.current()) scheduleLocalPush(lane, untracked(localSource.tasks));
          }
        })
        .catch(() => {})
        .finally(() => {
          inFlightCommands.delete(dedupeKey);
        });
      return;
    }

    const payload = buildTaskCommandPayload(task, action, nextCommandId());

    if (desktop) {
      const lane = hostLane ? untracked(hostLane.lane) : null;
      if (!lane?.current()) {
        inFlightCommands.delete(dedupeKey);
        return;
      }
      void lane
        .request('/api/yuri/swarm/tasks/command', 'POST', payload)
        .then(raw => {
          if (disposed || !lane.current()) return;
          const parsed = parseTaskCommandResponse(raw);
          if (parsed?.accepted) {
            scheduleRefresh(true);
          }
        })
        .catch(error => {
          if (!disposed && lane.current() && isAuthRevokedError(error)) {
            clearRemoteState();
          }
        })
        .finally(() => {
          inFlightCommands.delete(dedupeKey);
        });
      return;
    }

    const deps = resolveMobileDeps(options.mobileRuntime);
    const expectedAcct = mobileSwarmAuthorizedAccountKey(deps.status);
    if (!expectedAcct || !isMobileSwarmConnected(deps.status)) {
      inFlightCommands.delete(dedupeKey);
      return;
    }
    const stillCurrent = () =>
      !disposed && mobileSwarmAuthorizedAccountKey(resolveMobileDeps(options.mobileRuntime).status) === expectedAcct;

    void sendMobileSwarmTaskCommand(deps, payload, stillCurrent)
      .then(accepted => {
        if (accepted && stillCurrent()) {
          scheduleMobileInstanceRefresh(task.sourceInstance);
        }
      })
      .catch(error => {
        if (stillCurrent() && isAuthRevokedError(error)) {
          // Control 403 on one source may reflect missing control grant (e.g. knowledge) rather than
          // whole-swarm revocation; re-verify only that source instance via GET /tasks?local=1.
          scheduleMobileInstanceRefresh(task.sourceInstance);
        }
      })
      .finally(() => {
        inFlightCommands.delete(dedupeKey);
      });
  }

  function setOpen(open: boolean) {
    if (disposed) return;
    const prev = untracked(openSig);
    if (prev === open) return;
    openSig.set(open);
    if (open) {
      clearRevealTimer();
      if (!desktop) {
        ensureMobileWatches(resolveMobileDeps(options.mobileRuntime));
      }
      refresh();
    } else if (!desktop) {
      ensureMobileWatches(resolveMobileDeps(options.mobileRuntime));
    }
  }

  cleanup(() => {
    if (disposed) return;
    disposed = true;
    refreshEpoch++;
    localPushEpoch++;
    pendingTrailingFullRefresh = false;
    dirtyMobileInstances.clear();
    clearRefreshTimer();
    clearLocalPushTimer();
    clearRevealTimer();
    stopAllMobileWatches();
    detachMobileRouteSubscription();
    inFlightCommands.clear();
    while (disposers.length) {
      disposers.pop()?.();
    }
    void ownsHostLane; // ScopeLaneController cleans itself up via its own NSH cleanup registration.
  });

  return {
    tasks,
    refresh,
    command,
    setOpen,
  };
}
