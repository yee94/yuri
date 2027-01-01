import type { JobState, MemoryRun } from '../automation/contracts.ts';
import type { MirrorJoinProgress } from '../catalog/types.ts';
import type { SwarmSyncStatusResponse } from '../monitor/types.ts';
import {
  sanitizePhase,
  type AutomationBackfillBatch,
  type LocalTaskSource,
  type Task,
  type TaskAction,
  type TaskDetail,
  type TaskState,
  type TasksEventBus,
} from './types.ts';

function mapMemoryRunState(state: JobState): TaskState {
  switch (state) {
    case 'pending':
      return 'queued';
    case 'leased':
      return 'running';
    case 'retry_wait':
      return 'waiting';
    case 'needs_review':
      return 'failed';
    case 'committed':
      return 'completed';
    case 'cancelled':
    case 'superseded':
      return 'cancelled';
    default:
      return 'unknown';
  }
}

export function projectMemoryRuns(
  runs: readonly MemoryRun[],
  options: {
    readonly sourceInstance: string;
    readonly deviceName?: string;
    readonly sessionTitles?: ReadonlyMap<string, string>;
    readonly includeNativeSidFallback: boolean;
  },
): Task[] {
  return runs.map((run) => {
    const sid = run.catalogSid ?? (options.includeNativeSidFallback ? run.sid : undefined);
    const sessionTitle = run.catalogSid ? options.sessionTitles?.get(run.catalogSid) : undefined;
    const phase = sanitizePhase(run.stage);
    const detail: TaskDetail = {
      ...(run.consumer === 'summary' || run.consumer === 'memory' || run.consumer === 'matter' ? { consumer: run.consumer } : {}),
      ...(run.modelID ? { modelID: run.modelID } : {}),
      ...(sid ? { sid } : {}),
      ...(sessionTitle ? { sessionTitle } : {}),
      retryCount: Math.max(0, Math.floor(run.retryCount ?? 0)),
    };
    return {
      id: `memory:${run.jobId}`,
      sourceInstance: options.sourceInstance,
      ...(options.deviceName ? { deviceName: options.deviceName } : {}),
      kind: 'memory',
      state: mapMemoryRunState(run.state),
      updatedAt: run.updatedAt,
      revision: Math.max(1, run.attempt * 10 + Math.max(0, run.retryCount ?? 0)),
      actions: [],
      ...(phase ? { phase } : {}),
      detail,
    };
  });
}

export function projectMemoryBackfills(
  batches: readonly AutomationBackfillBatch[],
  options: {
    readonly sourceInstance: string;
    readonly deviceName?: string;
    readonly canControl: boolean;
  },
): Task[] {
  return batches.map((batch) => {
    let actions: readonly TaskAction[] = [];
    if (options.canControl) {
      if (batch.state === 'running' || batch.state === 'waiting') {
        actions = ['pause', 'cancel'];
      } else if (batch.state === 'paused') {
        actions = ['resume', 'cancel'];
      }
    }
    const progress = {
      completed: Math.max(0, Math.floor(batch.completed)),
      ...(typeof batch.total === 'number' && Number.isFinite(batch.total) && batch.total >= 0
        ? { total: Math.floor(batch.total) }
        : {}),
      unit: 'sessions' as const,
    };
    return {
      id: `memory-backfill:${batch.id}`,
      sourceInstance: options.sourceInstance,
      ...(options.deviceName ? { deviceName: options.deviceName } : {}),
      kind: 'memory-backfill',
      state: batch.state,
      updatedAt: batch.updatedAt,
      revision: Math.max(1, Math.floor(batch.revision)),
      actions,
      progress,
      detail: {
        days: batch.days,
        ...(batch.modelID ? { modelID: batch.modelID } : {}),
      },
    };
  });
}

export function projectSwarmSync(
  sync: SwarmSyncStatusResponse,
  options: {
    readonly join?: MirrorJoinProgress;
    readonly sourceInstance: string;
    readonly deviceName?: string;
    readonly now: () => number;
  },
): Task {
  const scopes = sync.scopes ?? [];
  const totalScopes = scopes.length;
  const syncedScopes = scopes.filter((s) => s.state === 'synced').length;
  const gaps = scopes.reduce((sum, s) => {
    if (typeof s.totalEntries === 'number' && typeof s.appliedEntries === 'number') {
      return sum + Math.max(0, s.totalEntries - s.appliedEntries);
    }
    return sum;
  }, 0);
  const mirrorReady = Boolean(sync.mirrorReady);
  const hasSyncingScope = scopes.some((s) => s.state === 'syncing' || s.state === 'pending');
  const hasErrorScope = scopes.some((s) => s.state === 'error');
  const missingSources = sync.missingSources ?? [];

  let state: TaskState;
  let phase: string;
  if (sync.state === 'unavailable') {
    state = 'failed';
    phase = 'unavailable';
  } else if (sync.paused || sync.state === 'paused') {
    state = 'paused';
    phase = 'paused';
  } else if (!mirrorReady && options.join && options.join.phase !== 'ready') {
    const phases = {
      preparing_local: 'preparing', uploading_local: 'uploading', receiving_remote: 'receiving',
      merging_changes: 'merging', verifying_integrity: 'verifying_integrity', waiting_peers: 'waiting_mirror',
    };
    phase = phases[options.join.phase];
    state = phase === 'waiting_mirror' ? 'waiting' : 'running';
  } else if (sync.state === 'offline') {
    state = 'waiting';
    phase = 'offline';
  } else if (sync.state === 'syncing' || hasSyncingScope || gaps > 0 || !mirrorReady) {
    if (!hasSyncingScope && gaps === 0 && !mirrorReady && totalScopes > 0 && syncedScopes === totalScopes) {
      state = 'waiting';
      phase = 'waiting_mirror';
    } else if (!hasSyncingScope && missingSources.length > 0 && gaps === 0 && !mirrorReady) {
      state = 'waiting';
      phase = 'offline';
    } else {
      state = 'running';
      phase = 'syncing';
    }
  } else if (hasErrorScope) {
    state = 'failed';
    phase = 'failed';
  } else {
    state = 'completed';
    phase = 'mirror_ready';
  }

  let updatedAt = typeof sync.lastSyncedAt === 'number' && sync.lastSyncedAt > 0 ? sync.lastSyncedAt : 0;
  for (const s of scopes) {
    if (typeof s.lastSyncedAt === 'number' && s.lastSyncedAt > updatedAt) updatedAt = s.lastSyncedAt;
  }
  if (options.join) updatedAt = Math.max(updatedAt, options.join.updatedAt);
  if (updatedAt <= 0) updatedAt = options.now();

  return {
    id: 'swarm-sync',
    sourceInstance: options.sourceInstance,
    ...(options.deviceName ? { deviceName: options.deviceName } : {}),
    kind: 'swarm-sync',
    state,
    phase,
    updatedAt,
    revision: updatedAt,
    actions: [],
    // Spec §4: never fabricate total percentage, session counts, speed or ETA for swarm-sync.
    detail: {
      syncedScopes,
      totalScopes,
      gaps,
      mirrorReady,
      ...(missingSources.length > 0 ? { missingSources: [...missingSources] } : {}),
    },
  };
}

export interface SessionIndexSyncSnapshot {
  readonly active: boolean;
  readonly completed: number;
  readonly total: number;
  readonly pendingDirectories: readonly string[];
  readonly failedDirectories: readonly string[];
}

/**
 * Integration helper for wiring Gateway's local SessionIndexService into the Swarm tasks service.
 * Reads in-memory syncState() only (never triggers full snapshot()) and suppresses chat-time
 * `yuri:session-index-changed` tips when directory sync counters are unchanged.
 */
export function createSessionIndexTaskSource(options: {
  readonly readSyncState: () => SessionIndexSyncSnapshot | null | undefined;
  readonly eventBus?: TasksEventBus;
  readonly now?: () => number;
}): LocalTaskSource {
  const now = options.now ?? Date.now;
  let lastRevision = 0;
  let lastFingerprint = '';
  let lastObservedSyncFingerprint = '';
  let lastUpdatedAt = 0;

  const syncKey = (sync: SessionIndexSyncSnapshot | null | undefined): string => {
    if (!sync) return '';
    return `${sync.active ? 1 : 0}:${Math.max(0, Math.floor(sync.completed))}:${Math.max(0, Math.floor(sync.total))}:${sync.pendingDirectories.length}:${sync.failedDirectories.length}`;
  };

  return {
    name: 'session-index',
    list({ sourceInstance, deviceName }) {
      const sync = options.readSyncState();
      lastObservedSyncFingerprint = syncKey(sync);
      if (!sync) return [];
      const pending = Math.max(0, sync.pendingDirectories.length);
      const failed = Math.max(0, sync.failedDirectories.length);
      const completed = Math.max(0, Math.floor(sync.completed));
      const total = Math.max(0, Math.floor(sync.total));
      if (!sync.active && total === 0 && pending === 0 && failed === 0) return [];

      const state: TaskState = sync.active
        ? 'running'
        : failed > 0 && completed < total
          ? 'failed'
          : 'completed';
      const phase = sync.active ? 'indexing' : state === 'failed' ? 'failed' : 'completed';
      const fp = `${state}:${phase}:${completed}:${total}:${pending}:${failed}`;
      if (fp !== lastFingerprint) {
        lastFingerprint = fp;
        lastRevision += 1;
        lastUpdatedAt = now();
      }
      return [
        {
          id: 'session-index',
          sourceInstance,
          ...(deviceName ? { deviceName } : {}),
          kind: 'session-index',
          state,
          phase,
          updatedAt: lastUpdatedAt || now(),
          revision: Math.max(1, lastRevision),
          actions: [],
          progress: {
            completed,
            ...(total > 0 ? { total } : {}),
            unit: 'directories',
          },
          detail: {
            pendingDirectories: pending,
            failedDirectories: failed,
          },
        },
      ];
    },
    subscribe(listener) {
      if (!options.eventBus?.onEvent) return () => {};
      lastObservedSyncFingerprint = syncKey(options.readSyncState());
      return options.eventBus.onEvent((event) => {
        if (event.type !== 'yuri:session-index-changed') return;
        const nextKey = syncKey(options.readSyncState());
        if (nextKey === lastObservedSyncFingerprint) return;
        lastObservedSyncFingerprint = nextKey;
        listener();
      });
    },
  };
}

export interface HostUpdateOperationSnapshot {
  readonly id?: unknown;
  readonly status?: unknown;
  readonly progress?: unknown;
  readonly version?: unknown;
  readonly channel?: unknown;
  readonly updatedAt?: unknown;
}

export interface HostUpdateCachedStateSnapshot {
  readonly channel: string;
  readonly operation: HostUpdateOperationSnapshot | null;
}

export interface HostUpdateControlPort {
  get(channel?: string | null): Promise<{
    supported: boolean;
    currentVersion: string;
    channel: string;
    checkError?: string | null;
    update: Record<string, unknown> | null;
    operation: Record<string, unknown> | null;
  }>;
  start(plan: Record<string, unknown>): Promise<Record<string, unknown>>;
}

const VALID_UPDATE_CHANNELS = new Set(['stable', 'beta']);

/**
 * Integration helper for wiring Gateway's HostUpdateService into the Swarm tasks service.
 * - Uses zero-network `readCachedState()` on list (never calls `get()` / `adapter.inspect()`).
 * - Uses unified task id `host-update:<version>`.
 * - Retry verifies the exact same failed operation id, exact same version, and exact same channel
 *   both before and after refreshing the plan; never switches versions or falls back unconditionally.
 */
export function createHostUpdateTaskSource(options: {
  readonly readCachedState: () => Promise<HostUpdateCachedStateSnapshot | null | undefined> | HostUpdateCachedStateSnapshot | null | undefined;
  readonly subscribe?: (listener: () => void) => () => void;
  readonly hostUpdate?: HostUpdateControlPort;
  readonly now?: () => number;
}): LocalTaskSource {
  const now = options.now ?? Date.now;
  let lastRevision = 0;
  let lastFingerprint = '';
  const observedFailedByVersion = new Map<string, { readonly id: string; readonly version: string; readonly channel: string }>();

  return {
    name: 'host-update',
    async list({ sourceInstance, deviceName }) {
      const cached = await options.readCachedState();
      const op = cached?.operation;
      if (!op || typeof op.status !== 'string' || typeof op.version !== 'string') return [];
      const version = op.version.trim();
      if (!version) return [];

      let state: TaskState;
      let phase: string | undefined;
      switch (op.status) {
        case 'checking':
        case 'downloading':
        case 'installing':
        case 'restarting':
          state = 'running';
          phase = op.status;
          break;
        case 'succeeded':
        case 'completed':
          state = 'completed';
          phase = 'completed';
          break;
        case 'failed':
          state = 'failed';
          phase = 'failed';
          break;
        case 'cancelled':
          state = 'cancelled';
          phase = 'cancelled';
          break;
        default:
          return [];
      }

      const opId = typeof op.id === 'string' && op.id.trim() ? op.id.trim() : '';
      const opChannel = typeof op.channel === 'string' && VALID_UPDATE_CHANNELS.has(op.channel) ? op.channel : '';
      const pct =
        typeof op.progress === 'number' && Number.isFinite(op.progress)
          ? Math.min(100, Math.max(0, Math.round(op.progress)))
          : undefined;
      const canRetry = state === 'failed' && Boolean(opId && opChannel && options.hostUpdate);

      if (canRetry) {
        observedFailedByVersion.set(version, { id: opId, version, channel: opChannel });
      } else {
        observedFailedByVersion.delete(version);
      }

      const id = `host-update:${version}`;
      const fp = `${opId}:${version}:${opChannel}:${state}:${phase ?? ''}:${pct ?? ''}`;
      if (fp !== lastFingerprint) {
        lastFingerprint = fp;
        lastRevision += 1;
      }

      return [
        {
          id,
          sourceInstance,
          ...(deviceName ? { deviceName } : {}),
          kind: 'host-update',
          state,
          ...(phase ? { phase } : {}),
          updatedAt: typeof op.updatedAt === 'number' && op.updatedAt > 0 ? Math.floor(op.updatedAt) : now(),
          revision: Math.max(1, lastRevision),
          actions: canRetry ? ['retry'] : [],
          ...(pct !== undefined ? { progress: { completed: pct, total: 100, unit: 'percent' as const } } : {}),
        },
      ];
    },
    async command({ id, action, signal }) {
      if (action !== 'retry' || !id.startsWith('host-update:') || !options.hostUpdate) return false;
      const targetVersion = id.slice('host-update:'.length).trim();
      if (!targetVersion) return false;

      // 1. Verify current local cached operation is the exact failed operation with matching version & channel
      const cached = await options.readCachedState();
      const op = cached?.operation;
      if (!op || op.status !== 'failed') return false;
      const failedOpId = typeof op.id === 'string' ? op.id.trim() : '';
      const failedVersion = typeof op.version === 'string' ? op.version.trim() : '';
      const failedChannel = typeof op.channel === 'string' ? op.channel : '';
      if (!failedOpId || failedVersion !== targetVersion || !VALID_UPDATE_CHANNELS.has(failedChannel)) {
        return false;
      }
      const observed = observedFailedByVersion.get(targetVersion);
      if (observed && (observed.id !== failedOpId || observed.channel !== failedChannel)) {
        return false;
      }

      // 2. Refresh release plan on the exact same channel only
      signal.throwIfAborted();
      const info = await options.hostUpdate.get(failedChannel);
      if (!info.supported || info.checkError || !info.update) return false;

      // 3. Re-verify same failed operation, same channel, and EXACT same version (never silently switch versions!)
      const currentOp = info.operation;
      if (!currentOp || currentOp.id !== failedOpId || currentOp.status !== 'failed') return false;
      if (info.channel !== failedChannel) return false;
      if (info.update.version !== targetVersion) return false;
      const planId = info.update.planId;
      if (typeof planId !== 'string' || !planId) return false;

      signal.throwIfAborted();
      await options.hostUpdate.start({ version: targetVersion, channel: failedChannel, planId });
      observedFailedByVersion.delete(targetVersion);
      return true;
    },
    subscribe(listener) {
      return options.subscribe ? options.subscribe(listener) : () => {};
    },
  };
}
