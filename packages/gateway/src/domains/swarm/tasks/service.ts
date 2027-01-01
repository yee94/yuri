import os from 'node:os';
import path from 'node:path';
import { createPeerWatches } from './peer-watch.ts';
import { Effect } from 'effect';
import { openSqliteDb } from '../../../core/sqlite.ts';
import { readBody } from '../../auth/http.ts';
import { deriveSpaceId } from '../catalog/index.ts';
import type { Caller, Identity, Offer } from '../contracts.ts';
import type { SwarmSyncStatusResponse } from '../monitor/types.ts';
import { projectMemoryBackfills, projectMemoryRuns, projectSwarmSync } from './sources.ts';
import { createTasksStore } from './store.ts';
import {
  folioMilestoneFingerprint,
  isRecord,
  isTerminalState,
  parseFolioTaskSummary,
  partitionForKind,
  requiredControlServiceForKind,
  requiredReadServiceForKind,
  sanitizePeerLiveTask,
  toFolioTaskSummary,
  validateAndSanitizeLocalPush,
  validateCommandRequest,
  type FolioTaskSummary,
  type LocalTaskSource,
  type SwarmTasksFeature,
  type SwarmTasksOptions,
  type Task,
  type TaskAction,
  type TaskFolioPartition,
  type TaskKind,
} from './types.ts';

const PARTITIONS: readonly TaskFolioPartition[] = ['catalog', 'knowledge', 'node-update'];
const TASK_KEY_PREFIX = 'task/';
const MEMORY_RUNS_LIMIT = 50;
const DEFAULT_PEER_TIMEOUT_MS = 5_000;
const DEFAULT_PEER_CACHE_TTL_MS = 1_500;
const DEFAULT_MONITOR_CACHE_TTL_MS = 1_500;
const MAX_PEER_CONCURRENCY = 4;

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { 'cache-control': 'private, no-store' } });

function sameSpace(a: Identity, b: Identity): boolean {
  return (
    a.issuerId === b.issuerId &&
    a.accountId === b.accountId &&
    a.networkId === b.networkId &&
    a.appId === b.appId
  );
}

function folioKeyFor(sourceInstance: string, taskId: string): string {
  return `${TASK_KEY_PREFIX}${encodeURIComponent(sourceInstance)}/${encodeURIComponent(taskId)}`;
}

function parseFolioKey(key: string): { readonly sourceInstance: string; readonly taskId: string } | null {
  if (!key.startsWith(TASK_KEY_PREFIX)) return null;
  const rest = key.slice(TASK_KEY_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  if (rest.indexOf('/', slash + 1) !== -1) return null;
  try {
    const sourceInstance = decodeURIComponent(rest.slice(0, slash));
    const taskId = decodeURIComponent(rest.slice(slash + 1));
    if (!sourceInstance || !taskId) return null;
    return { sourceInstance, taskId };
  } catch {
    return null;
  }
}

function resolveConcurrentFolioSummary(
  values: readonly (string | null)[],
  partition: TaskFolioPartition,
  sourceInstance: string,
  taskId: string,
): FolioTaskSummary | null {
  let winner: { summary: FolioTaskSummary; raw: string } | null = null;
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const parsed = parseFolioTaskSummary(raw, partition, sourceInstance, taskId);
    if (!parsed) continue;
    if (!winner) {
      winner = { summary: parsed, raw };
      continue;
    }
    const cur = winner.summary;
    if (parsed.revision !== cur.revision) {
      if (parsed.revision > cur.revision) winner = { summary: parsed, raw };
      continue;
    }
    const parsedTerminal = isTerminalState(parsed.state);
    const curTerminal = isTerminalState(cur.state);
    if (parsedTerminal !== curTerminal) {
      if (parsedTerminal) winner = { summary: parsed, raw };
      continue;
    }
    if (parsed.updatedAt !== cur.updatedAt) {
      if (parsed.updatedAt > cur.updatedAt) winner = { summary: parsed, raw };
      continue;
    }
    if (raw > winner.raw) {
      winner = { summary: parsed, raw };
    }
  }
  return winner?.summary ?? null;
}

function inferKindFromTaskId(id: string): TaskKind | null {
  if (id.startsWith('memory-backfill:')) return 'memory-backfill';
  if (id.startsWith('memory:')) return 'memory';
  if (id === 'host-update' || id.startsWith('host-update:')) return 'host-update';
  if (id === 'swarm-sync') return 'swarm-sync';
  if (id === 'session-index' || id.startsWith('session-index:')) return 'session-index';
  if (id === 'client-update' || id.startsWith('client-update:')) return 'client-update';
  if (id === 'voice-download' || id.startsWith('voice-download:')) return 'voice-download';
  return null;
}

export async function createSwarmTasks(options: SwarmTasksOptions): Promise<SwarmTasksFeature> {
  const { context, policies, isMirrorReady, monitor, automation, catalog, localBridge } = options;
  const { network, replica, dataDir } = context;
  const self = network.self;
  const now = options.now ?? Date.now;
  const peerTimeoutMs = options.peerTimeoutMs ?? DEFAULT_PEER_TIMEOUT_MS;
  const peerCacheTtlMs = Math.max(0, options.peerCacheTtlMs ?? DEFAULT_PEER_CACHE_TTL_MS);
  const monitorCacheTtlMs = Math.max(0, options.monitorCacheTtlMs ?? DEFAULT_MONITOR_CACHE_TTL_MS);
  const spaceId = deriveSpaceId(self);
  const scopePrefix = `tasks:${spaceId}:`;
  const scopeFor = (partition: TaskFolioPartition) => `${scopePrefix}${partition}`;
  const partitionByScope = new Map<string, TaskFolioPartition>(PARTITIONS.map((p) => [scopeFor(p), p]));

  const db = await openSqliteDb(path.join(dataDir, 'swarm-tasks.sqlite'));
  const store = createTasksStore(db);

  let closed = false;
  let notifyRevision = 0;
  let publishChain = Promise.resolve();
  // A failed Folio write must remain retryable even when SQLite already recorded the milestone.
  db.exec('CREATE TABLE IF NOT EXISTS task_pending (scope TEXT, key TEXT, value TEXT NOT NULL, PRIMARY KEY(scope, key))');
  const savePending = db.prepare('INSERT OR REPLACE INTO task_pending(scope, key, value) VALUES (?, ?, ?)');
  const clearPending = db.prepare('DELETE FROM task_pending WHERE scope = ? AND key = ? AND value = ?');
  const pending = new Map<string, Map<string, string>>();
  for (const row of db.prepare('SELECT scope, key, value FROM task_pending').all<{scope: string; key: string; value: string}>()) {
    if (parseFolioKey(row.key)?.sourceInstance !== self.instanceId || !partitionByScope.has(row.scope)) continue;
    const batch = pending.get(row.scope) ?? new Map<string, string>();
    batch.set(row.key, row.value);
    pending.set(row.scope, batch);
  }
  const extraSources: readonly LocalTaskSource[] = options.localSources ?? [];
  const cleanups: Array<() => void> = [];
  const changeListeners = new Set<() => void>();

  // Zero-write fast path for steady-state GET /tasks: skip SQLite + Folio when milestone fingerprint is unchanged
  const lastSyncedLocal = new Map<string, { readonly fingerprint: string; readonly summary: FolioTaskSummary }>();

  // Singleflight + short TTL caches to prevent GET /tasks from triggering burst network fanouts or monitor probes
  type PeerFetchResult =
    | { readonly status: 'ok'; readonly tasks: readonly Task[]; readonly partial: boolean }
    | { readonly status: 'revoked' }
    | { readonly status: 'failed' };
  const peerLiveCache = new Map<string, { readonly at: number; readonly result: PeerFetchResult }>();
  const peerLiveInFlight = new Map<string, Promise<PeerFetchResult>>();
  let monitorCache: { readonly at: number; readonly status: SwarmSyncStatusResponse } | null = null;
  let monitorInFlight: Promise<SwarmSyncStatusResponse | null> | null = null;

  const fireChangeListeners = () => {
    if (closed) return;
    for (const listener of changeListeners) {
      try {
        listener();
      } catch {
        // isolate individual listener failure
      }
    }
  };

  const emitChanged = (reason: string, localOnly = false) => {
    if (closed) return;
    if (localBridge && !localOnly) {
      // localBridge publishes yuri:tasks-changed on eventBus and fans out to bridge subscribeChanged (wired below).
      localBridge.notifyChanged(reason);
      return;
    }
    if (options.eventBus) {
      notifyRevision += 1;
      const event = {
        type: 'yuri:tasks-changed',
        properties: { revision: notifyRevision, occurredAt: now(), reason },
        persist: false,
      };
      try {
        if (typeof options.eventBus.publishSync === 'function') {
          options.eventBus.publishSync(event);
        } else if (typeof options.eventBus.publish === 'function') {
          const result = options.eventBus.publish(event);
          if (result && typeof result === 'object' && Effect.isEffect(result)) {
            void Effect.runPromise(result).catch(() => {});
          } else if (result && typeof (result as Promise<unknown>).catch === 'function') {
            void (result as Promise<unknown>).catch(() => {});
          }
        }
      } catch {
        // Best-effort event notification
      }
    }
    if (!localOnly) fireChangeListeners();
  };

  const watches = options.eventBus && createPeerWatches(network, instance => {
    peerLiveCache.delete(instance);
    // Invalidate this desktop only. Reflecting peer hints to /watch would create a cycle.
    emitChanged('peer', true);
  });

  const resolveSelfDeviceName = (): string | undefined => {
    const profileName = policies.deviceProfile(self.deviceId)?.name;
    if (profileName) return profileName;
    return options.deviceName ?? localBridge?.getDeviceName() ?? (os.hostname() || undefined);
  };

  const resolvePeerDeviceName = (deviceId: string, fallback?: string): string | undefined => {
    const profileName = policies.deviceProfile(deviceId)?.name;
    if (profileName) return profileName;
    return fallback;
  };

  const allLocalSources = (): readonly LocalTaskSource[] => {
    const bridgeSources = localBridge?.getLocalSources() ?? [];
    if (!extraSources.length) return bridgeSources;
    if (!bridgeSources.length) return extraSources;
    const seen = new Set<LocalTaskSource>(bridgeSources);
    return [...bridgeSources, ...extraSources.filter((s) => !seen.has(s))];
  };

  // Subscribe to extra sources (localBridge already subscribes to its own sources)
  for (const source of extraSources) {
    if (source.subscribe) {
      try {
        cleanups.push(source.subscribe(() => emitChanged('source')));
      } catch {
        // ignore
      }
    }
  }
  if (localBridge) {
    cleanups.push(localBridge.subscribeChanged(fireChangeListeners));
  }

  /**
   * Read-only ingestion of remote Folio task summaries.
   * NEVER writes back to Folio, NEVER executes commands, NEVER triggers sync/automation!
   */
  const ingestFolioKey = (partition: TaskFolioPartition, scope: string, key: string): boolean => {
    const parsedKey = parseFolioKey(key);
    if (!parsedKey) return false;
    // Never let replicated entries overwrite self's own live authority or trigger write-back!
    if (parsedKey.sourceInstance === self.instanceId) return false;
    const values = replica.get(scope, key);
    const summary = resolveConcurrentFolioSummary(values, partition, parsedKey.sourceInstance, parsedKey.taskId);
    if (!summary) return false;
    return store.upsertRemoteSummary(summary);
  };

  const hydrateAllRemoteFolio = (): void => {
    for (const partition of PARTITIONS) {
      const scope = scopeFor(partition);
      try {
        for (const [key] of replica.scan(scope, TASK_KEY_PREFIX)) {
          ingestFolioKey(partition, scope, key);
        }
      } catch {
        // Scope may not exist yet
      }
    }
  };

  hydrateAllRemoteFolio();

  cleanups.push(
    replica.subscribe((changedScope, keys) => {
      if (closed) return;
      const partition = partitionByScope.get(changedScope);
      if (partition) {
        let changed = false;
        for (const key of keys) {
          const parsedKey = parseFolioKey(key);
          if (parsedKey && parsedKey.sourceInstance !== self.instanceId) {
            peerLiveCache.delete(parsedKey.sourceInstance);
          }
          if (ingestFolioKey(partition, changedScope, key)) changed = true;
        }
        if (changed) emitChanged('replica');
        return;
      }
      if (changedScope.startsWith('swarm.knowledge.')) {
        emitChanged('knowledge');
      }
    }),
  );

  const syncLocalSummariesToFolio = async (
    tasks: readonly Task[],
    explicitRevisionIds: ReadonlySet<string>,
    extraTombstones: readonly FolioTaskSummary[] = [],
  ): Promise<ReadonlyMap<string, FolioTaskSummary>> => {
    const resolved = new Map<string, FolioTaskSummary>();
    if (closed) return resolved;
    const mutationsByScope = new Map<string, Array<{ key: string; value: string }>>();

    const enqueue = (partition: TaskFolioPartition, summary: FolioTaskSummary) => {
      const scope = scopeFor(partition);
      const list = mutationsByScope.get(scope) ?? [];
      list.push({
        key: folioKeyFor(self.instanceId, summary.id),
        value: JSON.stringify(summary),
      });
      mutationsByScope.set(scope, list);
    };

    for (const task of tasks) {
      if (task.sourceInstance !== self.instanceId) continue;
      const partition = partitionForKind(task.kind);
      if (!partition) continue; // swarm-sync is NEVER written to Folio!
      const summary = toFolioTaskSummary(task, self.deviceId);
      if (!summary) continue;
      const explicit = explicitRevisionIds.has(task.id) || task.kind === 'memory-backfill';
      const fp = folioMilestoneFingerprint(summary);
      const cached = lastSyncedLocal.get(task.id);
      if (cached && cached.fingerprint === fp && (!explicit || cached.summary.revision >= summary.revision)) {
        resolved.set(task.id, cached.summary);
        continue;
      }
      const res = store.upsertLocalSummary(summary, {
        preserveExplicitRevision: explicit,
      });
      if (lastSyncedLocal.size >= 512) lastSyncedLocal.delete(lastSyncedLocal.keys().next().value!);
      lastSyncedLocal.set(task.id, { fingerprint: folioMilestoneFingerprint(res.summary), summary: res.summary });
      resolved.set(task.id, res.summary);
      if (res.shouldPublish) {
        enqueue(partition, res.summary);
      }
    }

    for (const tombstone of extraTombstones) {
      if (tombstone.sourceInstance !== self.instanceId) continue;
      const partition = partitionForKind(tombstone.kind);
      if (!partition) continue;
      const res = store.upsertLocalSummary(tombstone, { preserveExplicitRevision: true });
      lastSyncedLocal.set(tombstone.id, { fingerprint: folioMilestoneFingerprint(res.summary), summary: res.summary });
      if (res.shouldPublish) {
        enqueue(partition, res.summary);
      }
    }

    if (mutationsByScope.size > 0 || pending.size > 0) {
      publishChain = publishChain
        .catch(() => {})
        .then(async () => {
          if (closed) return;
          for (const scope of new Set([...pending.keys(), ...mutationsByScope.keys()])) {
            if (closed) return;
            const retry = pending.get(scope);
            const batch = new Map(retry);
            for (const { key, value } of mutationsByScope.get(scope) ?? []) batch.set(key, value);
            try {
              await replica.write(scope, [...batch].map(([key, value]) => ({ key, value })));
            } catch {
              pending.set(scope, batch);
              for (const [key, value] of batch) if (retry?.get(key) !== value) savePending.run(scope, key, value);
              continue;
            }
            if (retry) {
              pending.delete(scope);
              for (const [key, value] of retry) clearPending.run(scope, key, value);
            }
          }
        });
      await publishChain;
    }

    return resolved;
  };

  async function lookupSessionTitles(sids: readonly string[], caller: Caller): Promise<Map<string, string>> {
    const titles = new Map<string, string>();
    if (!catalog || sids.length === 0) return titles;
    const unique = [...new Set(sids)].slice(0, 50);
    try {
      const response = await catalog.handle(
        new Request('http://local/api/yuri/swarm/catalog/lookup', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sids: unique }),
          signal: caller.signal,
        }),
        caller,
      );
      if (!response.ok) return titles;
      const parsed = (await response.json()) as { data?: { items?: Array<{ sid?: unknown; title?: unknown }> } };
      for (const item of parsed.data?.items ?? []) {
        if (typeof item.sid === 'string' && typeof item.title === 'string' && item.title.trim()) {
          titles.set(item.sid, item.title);
        }
      }
    } catch {
      // Catalog lookup unavailable -> gracefully omit session titles
    }
    return titles;
  }

  function callerPermissions(caller: Caller, isSelfCaller: boolean) {
    if (isSelfCaller) {
      return {
        canReadCatalog: true,
        canReadKnowledge: true,
        canReadNodeUpdate: true,
        canControlKnowledge: true,
        canControlNodeUpdate: true,
        isDefaultOnly: false,
      };
    }
    const grant = policies.read(caller.principal.deviceId);
    const has = (service: string) => grant.allowedServices.includes(service);
    const explicit = grant.policyRevision > 0;
    return {
      canReadCatalog: has('catalog'),
      canReadKnowledge: has('knowledge'),
      canReadNodeUpdate: has('node-update'),
      canControlKnowledge: explicit && has('knowledge'),
      canControlNodeUpdate: explicit && has('node-update'),
      isDefaultOnly: !explicit,
    };
  }

  function canReadKind(kind: TaskKind, perms: ReturnType<typeof callerPermissions>): boolean {
    const required = requiredReadServiceForKind(kind);
    if (required === 'knowledge') return perms.canReadKnowledge;
    if (required === 'node-update') return perms.canReadNodeUpdate;
    return perms.canReadCatalog;
  }

  function canControlKind(kind: TaskKind, perms: ReturnType<typeof callerPermissions>, isSelfCaller: boolean): boolean {
    if (isSelfCaller) return true;
    const required = requiredControlServiceForKind(kind);
    if (required === 'knowledge') return perms.canControlKnowledge;
    if (required === 'node-update') return perms.canControlNodeUpdate;
    return false;
  }

  async function collectSelfTasks(
    caller: Caller,
    isSelfCaller: boolean,
  ): Promise<{ readonly tasks: Task[]; readonly partial: boolean }> {
    const perms = callerPermissions(caller, isSelfCaller);
    const deviceName = resolveSelfDeviceName();
    let partial = false;
    const rawTasks: Array<{ readonly task: Task; readonly publishToFolio: boolean; readonly explicitRevision: boolean }> = [];
    const publishable: Task[] = [];
    const explicitRevisionIds = new Set<string>();

    const addTask = (task: Task, opts?: { readonly publishToFolio?: boolean; readonly explicitRevision?: boolean }) => {
      const shouldPublish = opts?.publishToFolio !== false && task.kind !== 'swarm-sync' && task.sourceInstance === self.instanceId;
      const explicitRevision = Boolean(opts?.explicitRevision);
      rawTasks.push({ task, publishToFolio: shouldPublish, explicitRevision });
      if (shouldPublish) {
        if (explicitRevision) explicitRevisionIds.add(task.id);
        publishable.push(task);
      }
    };

    // 1. Swarm sync status (live from monitor with singleflight + short TTL; NEVER persisted to Folio!)
    if (monitor && perms.canReadCatalog) {
      const readMonitorStatus = async (): Promise<SwarmSyncStatusResponse | null> => {
        const ts = now();
        if (monitorCache && monitorCacheTtlMs > 0 && ts - monitorCache.at < monitorCacheTtlMs) {
          return monitorCache.status;
        }
        if (monitorInFlight) return monitorInFlight;
        const flight = (async (): Promise<SwarmSyncStatusResponse | null> => {
          try {
            const res = await monitor.handle(
              new Request('http://local/api/yuri/swarm/sync/status', { signal: caller.signal }),
              { principal: self, signal: caller.signal },
            );
            if (!res.ok) return null;
            const status = (await res.json()) as SwarmSyncStatusResponse;
            if (monitorCacheTtlMs > 0) {
              monitorCache = { at: now(), status };
            }
            return status;
          } catch {
            return null;
          }
        })();
        monitorInFlight = flight;
        void flight.finally(() => {
          if (monitorInFlight === flight) monitorInFlight = null;
        });
        return flight;
      };

      const syncStatus = await readMonitorStatus();
      if (syncStatus) {
        const syncTask = projectSwarmSync(syncStatus, {
          join: syncStatus.mirrorReady ? undefined : catalog?.getJoinProgress?.(),
          sourceInstance: self.instanceId,
          deviceName,
          now,
        });
        addTask(syncTask, { publishToFolio: false });
      } else {
        partial = true;
      }
    }

    // 2. Automation memory runs & historical backfill batches (strictly gated by `knowledge`)
    if (automation && perms.canReadKnowledge) {
      try {
        const runsPage = await automation.memoryRuns(caller, MEMORY_RUNS_LIMIT, 0);
        const sids = runsPage.items
          .map((r) => r.catalogSid)
          .filter((sid): sid is string => typeof sid === 'string' && sid.length > 0);
        const sessionTitles = perms.canReadCatalog ? await lookupSessionTitles(sids, caller) : new Map<string, string>();
        const projectedRuns = projectMemoryRuns(runsPage.items, {
          sourceInstance: self.instanceId,
          deviceName,
          sessionTitles,
          includeNativeSidFallback: isSelfCaller,
        });
        for (const task of projectedRuns) {
          addTask(task, { publishToFolio: true });
        }
      } catch {
        partial = true;
      }

      if (typeof automation.listBackfills === 'function') {
        try {
          const batches = await automation.listBackfills(caller);
          const projectedBatches = projectMemoryBackfills(batches, {
            sourceInstance: self.instanceId,
            deviceName,
            canControl: typeof automation.commandBackfill === 'function' && perms.canControlKnowledge,
          });
          for (const task of projectedBatches) {
            addTask(task, { publishToFolio: true, explicitRevision: true });
          }
        } catch {
          partial = true;
        }
      }
    }

    // 3. Registered Gateway local task sources (session-index, host-update, etc.)
    for (const source of allLocalSources()) {
      try {
        const list = await source.list({ sourceInstance: self.instanceId, deviceName, signal: caller.signal });
        for (const rawTask of list) {
          const bound: Task = {
            ...rawTask,
            sourceInstance: self.instanceId,
            ...(deviceName ? { deviceName } : {}),
          };
          addTask(bound, { publishToFolio: true });
        }
      } catch {
        partial = true;
      }
    }

    // 4. Workspace-active pushed local tasks from POST /api/yuri/swarm/tasks/local (bound to self.instanceId)
    for (const pushed of localBridge?.getWorkspacePushedTasks() ?? []) {
      const bound: Task = {
        ...pushed,
        sourceInstance: self.instanceId,
        ...(deviceName ? { deviceName } : {}),
      };
      addTask(bound, { publishToFolio: true, explicitRevision: true });
    }

    // 5. Persist & publish changed local milestone summaries to Folio in a single pass
    const resolvedSummaries = await syncLocalSummariesToFolio(publishable, explicitRevisionIds);

    const resultById = new Map<string, Task>();
    for (const { task, publishToFolio, explicitRevision } of rawTasks) {
      let finalTask = task;
      if (publishToFolio) {
        const stored = resolvedSummaries.get(task.id);
        if (stored) {
          if (
            explicitRevision &&
            (task.revision < stored.revision ||
              (isTerminalState(stored.state) && !isTerminalState(task.state) && task.revision <= stored.revision))
          ) {
            finalTask = {
              ...task,
              state: stored.state,
              phase: stored.phase,
              revision: stored.revision,
              updatedAt: stored.updatedAt,
              actions: [],
            };
          } else {
            finalTask = { ...task, revision: stored.revision };
          }
        }
      }
      if (!canReadKind(finalTask.kind, perms)) continue;
      const filteredActions = canControlKind(finalTask.kind, perms, isSelfCaller) ? finalTask.actions : [];
      resultById.set(finalTask.id, { ...finalTask, actions: filteredActions });
    }

    // 6. Include retained local terminal summaries from SQLite store (for tasks no longer active in memory)
    for (const stored of store.listSummaries({ sourceInstance: self.instanceId })) {
      if (resultById.has(stored.id)) continue;
      if (!isTerminalState(stored.state)) continue;
      if (!canReadKind(stored.kind, perms)) continue;
      resultById.set(stored.id, {
        id: stored.id,
        sourceInstance: stored.sourceInstance,
        ...(deviceName ? { deviceName } : stored.deviceName ? { deviceName: stored.deviceName } : {}),
        kind: stored.kind,
        state: stored.state,
        ...(stored.phase ? { phase: stored.phase } : {}),
        updatedAt: stored.updatedAt,
        revision: stored.revision,
        actions: [],
        ...(stored.progress ? { progress: stored.progress } : {}),
        ...(stored.detail ? { detail: stored.detail } : {}),
      });
    }

    // 7. Pre-join local-only private tasks: visible ONLY to local owner, NEVER published to Folio or remote peers!
    if (isSelfCaller && localBridge) {
      for (const priv of localBridge.getPrivateLocalTasks()) {
        if (!resultById.has(priv.id)) {
          resultById.set(priv.id, priv);
        }
      }
    }

    const tasks = [...resultById.values()].sort(
      (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    );
    return { tasks, partial };
  }

  function folioSummariesToOfflineTasks(
    summaries: readonly FolioTaskSummary[],
    perms: ReturnType<typeof callerPermissions>,
  ): { readonly tasks: Task[]; readonly hasUnknown: boolean } {
    const tasks: Task[] = [];
    let hasUnknown = false;
    for (const s of summaries) {
      if (!canReadKind(s.kind, perms)) continue;
      const terminal = isTerminalState(s.state);
      if (!terminal) hasUnknown = true;
      const deviceName = resolvePeerDeviceName(s.deviceId, s.deviceName);
      tasks.push({
        id: s.id,
        sourceInstance: s.sourceInstance,
        ...(deviceName ? { deviceName } : {}),
        kind: s.kind,
        state: terminal ? s.state : 'unknown',
        ...(terminal && s.phase ? { phase: s.phase } : {}),
        updatedAt: s.updatedAt,
        revision: s.revision,
        actions: [], // Offline or Folio-only summary MUST NEVER advertise remote commands!
        ...(terminal && s.progress ? { progress: s.progress } : {}),
        ...(s.detail ? { detail: s.detail } : {}),
      });
    }
    return { tasks, hasUnknown };
  }

  async function fetchOnlinePeerTasks(
    offer: Offer,
    signal: AbortSignal,
  ): Promise<PeerFetchResult> {
    const ts = now();
    const cached = peerLiveCache.get(offer.instanceId);
    if (cached && peerCacheTtlMs > 0 && ts - cached.at < peerCacheTtlMs) {
      return cached.result;
    }
    const existingFlight = peerLiveInFlight.get(offer.instanceId);
    if (existingFlight) return existingFlight;

    const flight = (async (): Promise<PeerFetchResult> => {
      try {
        const req = new Request('http://yuri.internal/tasks?local=1', {
          method: 'GET',
          signal: AbortSignal.any([signal, AbortSignal.timeout(peerTimeoutMs)]),
        });
        const res = await network.request([offer], req);
        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel().catch(() => {});
          peerLiveCache.delete(offer.instanceId);
          return { status: 'revoked' };
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return { status: 'failed' };
        }
        const parsed = (await res.json()) as unknown;
        if (!isRecord(parsed) || !Array.isArray(parsed.tasks)) return { status: 'failed' };
        const fallbackName = resolvePeerDeviceName(
          offer.deviceId,
          typeof offer.metadata.deviceName === 'string' ? offer.metadata.deviceName : undefined,
        );
        const tasks: Task[] = [];
        for (const raw of parsed.tasks) {
          const clean = sanitizePeerLiveTask(raw, offer.instanceId, fallbackName);
          if (clean) tasks.push(clean);
        }
        const result: PeerFetchResult = { status: 'ok', tasks, partial: parsed.partial === true };
        if (peerCacheTtlMs > 0) {
          peerLiveCache.set(offer.instanceId, { at: now(), result });
        }
        return result;
      } catch {
        return { status: 'failed' };
      }
    })();

    peerLiveInFlight.set(offer.instanceId, flight);
    void flight.finally(() => {
      if (peerLiveInFlight.get(offer.instanceId) === flight) {
        peerLiveInFlight.delete(offer.instanceId);
      }
    });
    return flight;
  }

  async function aggregateForOwner(caller: Caller): Promise<{ readonly tasks: Task[]; readonly partial: boolean }> {
    const perms = callerPermissions(caller, true);
    const localRes = await collectSelfTasks(caller, true);
    let partial = localRes.partial;

    const merged = new Map<string, Task>();
    for (const t of localRes.tasks) {
      merged.set(`${t.sourceInstance}\0${t.id}`, t);
    }

    // Group remote Folio summaries by sourceInstance
    const remoteFolioByInstance = new Map<string, FolioTaskSummary[]>();
    for (const summary of store.listSummaries({ excludeSourceInstance: self.instanceId })) {
      const list = remoteFolioByInstance.get(summary.sourceInstance) ?? [];
      list.push(summary);
      remoteFolioByInstance.set(summary.sourceInstance, list);
    }

    // Discover online peer catalog offers
    const currentNow = now();
    const onlineOffersByInstance = new Map<string, Offer>();
    for (const offer of network.list('catalog')) {
      if (offer.instanceId === self.instanceId) continue;
      if (offer.expiresAt > 0 && offer.expiresAt <= currentNow) continue;
      if (!onlineOffersByInstance.has(offer.instanceId)) {
        onlineOffersByInstance.set(offer.instanceId, offer);
      }
    }

    // Fetch live tasks from online peers (1 hop, bounded concurrency)
    const onlineTargets = [...onlineOffersByInstance.values()];
    const liveResults = new Map<
      string,
      | { readonly status: 'ok'; readonly tasks: readonly Task[]; readonly partial: boolean }
      | { readonly status: 'revoked' }
      | { readonly status: 'failed' }
    >();

    let cursor = 0;
    const worker = async () => {
      while (cursor < onlineTargets.length) {
        caller.signal.throwIfAborted();
        const offer = onlineTargets[cursor++]!;
        liveResults.set(offer.instanceId, await fetchOnlinePeerTasks(offer, caller.signal));
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_PEER_CONCURRENCY, onlineTargets.length) }, worker));
    if (!closed && watches && !caller.signal.aborted) {
      const active = new Map<string, Offer>();
      for (const offer of onlineTargets) {
        const result = liveResults.get(offer.instanceId);
        if (result?.status === 'ok' && result.tasks.some(task => task.state === 'running' || task.state === 'queued')) {
          active.set(offer.instanceId, offer);
        }
      }
      watches.reconcile(active);
    }

    // Apply online peer results
    for (const [instanceId, res] of liveResults) {
      if (res.status === 'ok') {
        if (res.partial) partial = true;
        // Peer's authoritative live list replaces any stale Folio entries for this instance!
        for (const t of res.tasks) {
          merged.set(`${t.sourceInstance}\0${t.id}`, t);
        }
      } else if (res.status === 'revoked') {
        // Access revoked on peer -> hide peer tasks cleanly without breaking other peers!
        const offer = onlineOffersByInstance.get(instanceId);
        if (offer) store.deleteRemoteByDevice(offer.deviceId);
      } else {
        // Transport error -> partial: true, degrade to Folio summaries (unknown for non-terminal)
        partial = true;
        const fallback = folioSummariesToOfflineTasks(remoteFolioByInstance.get(instanceId) ?? [], perms);
        for (const t of fallback.tasks) {
          merged.set(`${t.sourceInstance}\0${t.id}`, t);
        }
      }
    }

    // Apply offline peer Folio summaries (known in Folio but no online offer)
    for (const [instanceId, summaries] of remoteFolioByInstance) {
      if (liveResults.has(instanceId)) continue;
      partial = true;
      const offline = folioSummariesToOfflineTasks(summaries, perms);
      for (const t of offline.tasks) {
        merged.set(`${t.sourceInstance}\0${t.id}`, t);
      }
    }

    const tasks = [...merged.values()].sort(
      (a, b) => b.updatedAt - a.updatedAt || a.sourceInstance.localeCompare(b.sourceInstance) || a.id.localeCompare(b.id),
    );
    return { tasks, partial };
  }

  async function executeLocalCommand(
    caller: Caller,
    isSelfCaller: boolean,
    command: { readonly id: string; readonly sourceInstance: string; readonly revision: number; readonly action: TaskAction; readonly commandId: string },
  ): Promise<Response> {
    const perms = callerPermissions(caller, isSelfCaller);
    const { id, revision, action, commandId } = command;

    // 1. Pre-check caller authorization BEFORE revealing task state or replaying receipts!
    if (!isSelfCaller) {
      if (perms.isDefaultOnly || (!perms.canControlKnowledge && !perms.canControlNodeUpdate)) {
        return json({ accepted: false, code: 'forbidden' }, 403);
      }
      const inferredKind = inferKindFromTaskId(id);
      if (inferredKind && !canControlKind(inferredKind, perms, false)) {
        return json({ accepted: false, code: 'forbidden' }, 403);
      }
    }

    // 2. Collect authoritative live tasks for self to verify kind, permission, revision & allowed action
    const selfState = await collectSelfTasks(caller, isSelfCaller);
    const target = selfState.tasks.find((t) => t.id === id);

    if (!target) {
      if (!isSelfCaller) {
        // Double-check if the task exists under a kind the caller lacks permission to read -> 403
        const ownerState = await collectSelfTasks({ principal: self, signal: caller.signal }, true);
        const hidden = ownerState.tasks.find((t) => t.id === id);
        if (hidden && !canControlKind(hidden.kind, perms, false)) {
          return json({ accepted: false, code: 'forbidden' }, 403);
        }
      }
      return json({ accepted: false, reason: 'not_found' });
    }

    if (!canControlKind(target.kind, perms, isSelfCaller)) {
      return json({ accepted: false, code: 'forbidden' }, 403);
    }

    // 3. Command ID deduplication (only after authorization succeeds!)
    const existingReceipt = store.getCommandReceipt(commandId);
    if (existingReceipt) {
      if (
        existingReceipt.callerDeviceId !== caller.principal.deviceId ||
        existingReceipt.taskId !== id ||
        existingReceipt.action !== action
      ) {
        return json({ accepted: false, code: 'command_id_conflict' }, 409);
      }
      return json({
        accepted: existingReceipt.accepted,
        revision: existingReceipt.revision,
        ...(existingReceipt.reason ? { reason: existingReceipt.reason } : {}),
      });
    }

    // 4. Revision and capability fencing
    if (target.revision !== revision) {
      return json({ accepted: false, revision: target.revision, reason: 'stale_revision' });
    }
    if (!target.actions.includes(action)) {
      return json({ accepted: false, revision: target.revision, reason: 'action_not_allowed' });
    }

    // 5. Dispatch to owning business module
    let accepted = false;
    let reason: string | undefined;

    try {
      if (target.kind === 'memory-backfill') {
        if (
          typeof automation?.commandBackfill === 'function' &&
          (action === 'pause' || action === 'resume' || action === 'cancel')
        ) {
          const rawBatchId = id.startsWith('memory-backfill:') ? id.slice('memory-backfill:'.length) : id;
          accepted = await automation.commandBackfill(caller, rawBatchId, action);
        } else {
          reason = 'unsupported_action';
        }
      } else {
        // Only registered Gateway-authoritative local sources may execute local commands.
        // Never unconditionally fall back to nodeUpdater.get/start!
        for (const source of allLocalSources()) {
          if (!source.command) continue;
          const ok = await source.command({ id, action, commandId, signal: caller.signal });
          if (ok) {
            accepted = true;
            break;
          }
        }
      }
    } catch {
      accepted = false;
      reason = 'execution_failed';
    }

    let nextRevision = target.revision;
    if (accepted) {
      const refreshed = await collectSelfTasks(caller, isSelfCaller);
      const updated = refreshed.tasks.find((t) => t.id === id);
      if (updated) nextRevision = updated.revision;
      emitChanged('command');
    }

    store.saveCommandReceipt({
      commandId,
      callerDeviceId: caller.principal.deviceId,
      sourceInstance: self.instanceId,
      taskId: id,
      action,
      accepted,
      revision: nextRevision,
      ...(reason ? { reason } : {}),
      createdAt: now(),
    });

    return json({ accepted, revision: nextRevision, ...(reason ? { reason } : {}) });
  }

  async function forwardCommandToPeer(
    caller: Caller,
    command: { readonly id: string; readonly sourceInstance: string; readonly revision: number; readonly action: TaskAction; readonly commandId: string },
  ): Promise<Response> {
    const findOffer = (): Offer | undefined => {
      const currentNow = now();
      return network
        .list('catalog')
        .find((o) => o.instanceId === command.sourceInstance && (o.expiresAt <= 0 || o.expiresAt > currentNow));
    };

    let offer = findOffer();
    if (!offer && typeof network.syncService === 'function') {
      try {
        await network.syncService('catalog');
        offer = findOffer();
      } catch {
        // ignore discovery error; handled as source_offline below
      }
    }
    if (!offer) {
      return json({ accepted: false, reason: 'source_offline' });
    }

    try {
      const req = new Request('http://yuri.internal/tasks/command', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(command),
        signal: AbortSignal.any([caller.signal, AbortSignal.timeout(peerTimeoutMs)]),
      });
      const res = await network.request([offer], req);
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel().catch(() => {});
        return json({ accepted: false, code: 'forbidden' }, 403);
      }
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        return json(
          {
            accepted: false,
            ...(isRecord(errBody) && typeof errBody.reason === 'string' ? { reason: errBody.reason } : { reason: 'forward_failed' }),
          },
          res.status === 409 ? 409 : 200,
        );
      }
      const data = (await res.json()) as unknown;
      const accepted = isRecord(data) && data.accepted === true;
      const revision = isRecord(data) && typeof data.revision === 'number' ? data.revision : undefined;
      peerLiveCache.delete(command.sourceInstance);
      if (accepted) emitChanged('remote_command');
      return json({ accepted, ...(revision !== undefined ? { revision } : {}) });
    } catch {
      return json({ accepted: false, reason: 'forward_failed' });
    }
  }

  /**
   * Local owner HTTP routes under `/api/yuri/swarm/tasks*`.
   */
  async function handle(request: Request, caller: Caller): Promise<Response> {
    if (closed) return json({ code: 'closed' }, 503);
    const isSelfCaller =
      sameSpace(caller.principal, self) &&
      caller.principal.deviceId === self.deviceId &&
      caller.principal.instanceId === self.instanceId;
    if (!isSelfCaller) return json({ code: 'local_owner_required' }, 403);

    const pathname = new URL(request.url).pathname;

    if (pathname === '/api/yuri/swarm/tasks' && request.method === 'GET') {
      const result = await aggregateForOwner(caller);
      return json({ ...result, selfInstanceId: self.instanceId });
    }

    if (pathname === '/api/yuri/swarm/tasks/local' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = await readBody(request);
      } catch {
        return json({ code: 'invalid_json', accepted: false }, 400);
      }
      const deviceName = resolveSelfDeviceName();
      const parsed = validateAndSanitizeLocalPush(body, {
        allowedSourceInstances: new Set(['local', self.instanceId]),
        boundSourceInstance: self.instanceId,
        boundDeviceName: deviceName,
        now,
      });
      if (!parsed.ok) {
        return json({ code: parsed.code, error: parsed.message, accepted: false }, parsed.status);
      }
      const prevPushed = localBridge ? localBridge.getWorkspacePushedTasks() : [];
      const updated = localBridge
        ? localBridge.replaceWorkspacePushedTasks(parsed.tasks, {
            sourceInstance: self.instanceId,
            deviceName,
          })
        : { changed: true, count: parsed.tasks.length };
      // Publish any new/milestone changes to Folio immediately (skips progress ticks!)
      const pushed = localBridge ? localBridge.getWorkspacePushedTasks() : parsed.tasks;
      const nextIds = new Set(pushed.map((t) => t.id));
      const tombstones: FolioTaskSummary[] = [];
      for (const prev of prevPushed) {
        if (nextIds.has(prev.id)) continue;
        const stored = store.getSummary(self.instanceId, prev.id);
        if (stored && !stored.deleted && !isTerminalState(stored.state)) {
          tombstones.push({
            ...stored,
            deleted: true,
            revision: stored.revision + 1,
            updatedAt: now(),
          });
        }
      }
      await syncLocalSummariesToFolio(
        pushed,
        new Set(pushed.map((t) => t.id)),
        tombstones,
      );
      if (!localBridge && updated.changed) emitChanged('local_push');
      return json({ accepted: true, count: updated.count, sourceInstance: self.instanceId });
    }

    if (pathname === '/api/yuri/swarm/tasks/command' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = await readBody(request);
      } catch {
        return json({ code: 'invalid_json', accepted: false }, 400);
      }
      const parsed = validateCommandRequest(body);
      if (!parsed.ok) {
        return json({ code: parsed.code, error: parsed.message, accepted: false }, 400);
      }
      const cmd = parsed.command;
      if (cmd.sourceInstance === self.instanceId || cmd.sourceInstance === 'local') {
        return executeLocalCommand(caller, true, { ...cmd, sourceInstance: self.instanceId });
      }
      // Single-hop forwarding from local owner to target peer's catalog /tasks/command
      return forwardCommandToPeer(caller, cmd);
    }

    return json({ code: 'not_found' }, 404);
  }

  /**
   * Tandem peer routes exposed under the `catalog` service namespace:
   * - `GET /tasks` (or `GET /tasks?local=1`)
   * - `POST /tasks/command`
   * Strictly enforces caller tenant & per-kind permissions; never escalates through default `catalog`.
   */
  async function handlePeerRequest(request: Request, caller: Caller): Promise<Response> {
    if (closed) return json({ code: 'closed' }, 503);
    if (!sameSpace(caller.principal, self)) {
      return json({ code: 'forbidden' }, 403);
    }
    const isSelfCaller =
      caller.principal.deviceId === self.deviceId && caller.principal.instanceId === self.instanceId;
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname === '/tasks' && request.method === 'GET') {
      const perms = callerPermissions(caller, isSelfCaller);
      if (!perms.canReadCatalog) {
        return json({ code: 'forbidden' }, 403);
      }
      if (!isSelfCaller && !isMirrorReady()) {
        return json({ code: 'mirror_not_ready', message: 'Catalog mirror is not ready yet' }, 503);
      }
      const localRes = await collectSelfTasks(caller, isSelfCaller);
      if (url.searchParams.get('local') === '1') {
        return json({ ...localRes, selfInstanceId: self.instanceId });
      }
      // Mirror view for remote client (e.g., mobile phone): combine self live tasks + authorized Folio peer summaries.
      // Never performs 3rd-hop peer fanout using this node's credentials (prevents confused-deputy leaks).
      const merged = new Map<string, Task>();
      for (const t of localRes.tasks) {
        merged.set(`${t.sourceInstance}\0${t.id}`, t);
      }
      const peerSummaries = store.listSummaries({ excludeSourceInstance: self.instanceId });
      const peerFallback = folioSummariesToOfflineTasks(peerSummaries, perms);
      for (const t of peerFallback.tasks) {
        merged.set(`${t.sourceInstance}\0${t.id}`, t);
      }
      const tasks = [...merged.values()].sort(
        (a, b) => b.updatedAt - a.updatedAt || a.sourceInstance.localeCompare(b.sourceInstance) || a.id.localeCompare(b.id),
      );
      return json({ tasks, partial: localRes.partial || peerFallback.hasUnknown, selfInstanceId: self.instanceId });
    }

    if (pathname === '/tasks/command' && request.method === 'POST') {
      const perms = callerPermissions(caller, isSelfCaller);
      if (!isSelfCaller && (perms.isDefaultOnly || !perms.canReadCatalog || (!perms.canControlKnowledge && !perms.canControlNodeUpdate))) {
        return json({ accepted: false, code: 'forbidden' }, 403);
      }
      let body: Record<string, unknown>;
      try {
        body = await readBody(request);
      } catch {
        return json({ code: 'invalid_json', accepted: false }, 400);
      }
      const parsed = validateCommandRequest(body);
      if (!parsed.ok) {
        return json({ code: parsed.code, error: parsed.message, accepted: false }, 400);
      }
      // Strictly forbid 3rd-hop confused deputy forwarding on Tandem peer calls!
      if (parsed.command.sourceInstance !== self.instanceId) {
        return json({ accepted: false, code: 'not_task_source', reason: 'not_task_source' }, 409);
      }
      return executeLocalCommand(caller, isSelfCaller, parsed.command);
    }

    return json({ code: 'forbidden' }, 403);
  }

  return {
    scopePrefix,
    handle,
    handlePeerRequest,
    subscribeChanged(listener) {
      if (closed) return () => {};
      changeListeners.add(listener);
      return () => {
        changeListeners.delete(listener);
      };
    },
    onPolicyChanged(_deviceId, _previous, _next) {
      watches?.close();
      peerLiveCache.clear();
      emitChanged('policy');
    },
    notifySyncChanged() {
      monitorCache = null;
      emitChanged('sync');
    },
    notifyAutomationChanged() {
      emitChanged('automation');
    },
    async close() {
      if (closed) return;
      closed = true;
      watches?.close();
      changeListeners.clear();
      peerLiveCache.clear();
      peerLiveInFlight.clear();
      lastSyncedLocal.clear();
      monitorCache = null;
      monitorInFlight = null;
      for (const fn of cleanups.splice(0)) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
      await publishChain.catch(() => {});
      db.close();
    },
  };
}
