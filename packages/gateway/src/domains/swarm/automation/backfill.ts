import crypto from 'node:crypto';
import type {
  AutomationOptions,
  Caller,
  ConsumerKind,
  Identity,
  InitializeKnowledgeInput,
  JobRecord,
  MemoryBackfillAction,
  MemoryBackfillBatch,
  SettledTurnSnapshot,
  SourceEventOrigin,
  SwarmContext,
  TurnRange,
} from './contracts.ts';
import {
  computeBackfillWindowStart,
  isValidBackfillDays,
  memoryKey,
  memoryModel,
  memoryPolicy,
  memoryScope,
  modelKey,
  recordsMemory,
} from './memory-policy.ts';
import {
  type AutomationStore,
  buildJobKey,
  canonicalJson,
  type PersistedBackfillBatch,
  toPublicBackfillBatch,
} from './store.ts';

const IGNORED_ORIGINS = new Set<SourceEventOrigin>([
  'catalog_sync',
  'history_import',
  'system_aux',
  'task_replay',
  'automation_job',
]);

const DEFAULT_INPUT_REF_TTL_MS = 15 * 60_000;
const INDEX_PAGE_SIZE = 100;
const TURN_PAGE_SIZE = 100;
const MAX_REQUEST_ID_LENGTH = 128;

export interface BackfillControllerDeps {
  readonly context: SwarmContext;
  readonly options: AutomationOptions;
  readonly spaceId: string;
  readonly consumers: readonly ConsumerKind[];
  readonly recipeVersionFor: (consumer: ConsumerKind) => string;
  readonly maxRetries: number;
  readonly workerMaxConcurrency: number;
  readonly clock: () => number;
  readonly getStore: () => AutomationStore;
  readonly getWriterEpoch: () => number;
  readonly isClosed: () => boolean;
  readonly ensureReady: () => Promise<void>;
  readonly runSerialized: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly dispatchPendingInternal: () => Promise<number>;
  readonly cancelJobsForBatch: (batchId: string) => Promise<void>;
  readonly emitTaskChange: () => void;
}

export interface BackfillController {
  initializeKnowledge(caller: Caller, input: InitializeKnowledgeInput): Promise<{ enabled: true; configured: true }>;
  listBackfills(caller: Caller): Promise<readonly MemoryBackfillBatch[]>;
  commandBackfill(caller: Caller, id: string, action: MemoryBackfillAction): Promise<boolean>;
  onBatchJobSettled(job: JobRecord): void;
  onMemoryPolicyDisabled(): Promise<void>;
  recoverOnStart(): Promise<void>;
  advanceForManualDispatch(): Promise<void>;
  isBatchRunnable(batchId: string): boolean;
  isBatchAuthorizedForCommit(batchId: string): boolean;
  schedulePump(delayMs?: number): void;
  close(): void;
}

function isSameSpacePrincipal(caller: Identity, self: Identity): boolean {
  return (
    caller.accountId === self.accountId &&
    caller.issuerId === self.issuerId &&
    caller.networkId === self.networkId &&
    caller.appId === self.appId
  );
}

function isTerminalState(state: PersistedBackfillBatch['state']): boolean {
  return state === 'completed' || state === 'cancelled' || state === 'failed';
}

export function createBackfillController(deps: BackfillControllerDeps): BackfillController {
  const {
    context,
    options,
    spaceId,
    consumers,
    recipeVersionFor,
    maxRetries,
    workerMaxConcurrency,
    clock,
    getStore,
    getWriterEpoch,
    isClosed,
    ensureReady,
    runSerialized,
    dispatchPendingInternal,
    cancelJobsForBatch,
    emitTaskChange,
  } = deps;

  const memoryConsumers = consumers.filter(recordsMemory);
  const selfInstance = context.network.self.instanceId;
  const sessionWindowSize = Math.max(1, Math.min(4, workerMaxConcurrency));

  let pumpTimer: ReturnType<typeof setTimeout> | null = null;
  let pumpRunning = false;
  let pumpRequestedAgain = false;
  const activeAborts = new Map<string, AbortController>();
  const seenIndexCursors = new Map<string, Set<string>>();
  const seenTurnCursors = new Map<string, Set<string>>();

  const clearCursorTracking = (batchId: string): void => {
    seenIndexCursors.delete(batchId);
    const prefix = `${batchId}:`;
    for (const key of seenTurnCursors.keys()) {
      if (key.startsWith(prefix)) seenTurnCursors.delete(key);
    }
  };

  const runTxWithChange = <T>(fn: (markChanged: () => void) => T): T => {
    let changed = false;
    const result = getStore().transaction(() =>
      fn(() => {
        changed = true;
      }),
    );
    if (changed && !isClosed()) {
      emitTaskChange();
    }
    return result;
  };

  const markBatchWaiting = (batchId: string): void => {
    runTxWithChange((markChanged) => {
      const store = getStore();
      const prev = store.getBackfillBatch(batchId);
      if (!prev || isTerminalState(prev.state)) return;
      const updated = store.updateBackfillBatch(batchId, { state: 'waiting', updatedAt: clock() });
      if (updated && updated.revision !== prev.revision) {
        markChanged();
      }
    });
  };

  const assertAuthorized = (caller: Caller, op: 'initialize' | 'list' | 'command'): void => {
    if (!isSameSpacePrincipal(caller.principal, context.network.self)) {
      throw new Error('forbidden_account');
    }
    if (options.authPolicy?.canManageBackfill && !options.authPolicy.canManageBackfill(caller.principal, op)) {
      throw new Error('forbidden_backfill');
    }
    caller.signal.throwIfAborted();
  };

  const canExtractAnyForSession = (principal: Identity, projectId: string): boolean => {
    if (memoryConsumers.length === 0) return false;
    if (options.authPolicy?.canAccessProject && !options.authPolicy.canAccessProject(principal, projectId, 'read')) {
      return false;
    }
    return memoryConsumers.some(
      (consumer) => !options.authPolicy?.canExtract || options.authPolicy.canExtract(projectId, consumer),
    );
  };

  const isBatchGenerationValid = (batch: PersistedBackfillBatch): boolean => {
    const policy = memoryPolicy(context);
    if (!policy.enabled) return false;
    const store = getStore();
    return batch.policySince === policy.since && batch.policyEpoch === store.getPolicyEpoch();
  };

  const isBatchRunnable = (batchId: string): boolean => {
    if (isClosed()) return false;
    const store = getStore();
    const batch = store.getBackfillBatch(batchId);
    if (!batch || batch.state !== 'running') return false;
    return isBatchGenerationValid(batch);
  };

  const isBatchAuthorizedForCommit = (batchId: string): boolean => {
    if (isClosed()) return false;
    const store = getStore();
    const batch = store.getBackfillBatch(batchId);
    if (!batch) return false;
    if (batch.state === 'cancelled' || batch.state === 'failed') return false;
    return isBatchGenerationValid(batch);
  };

  const abortBatchScan = (batchId: string): void => {
    const ctrl = activeAborts.get(batchId);
    if (ctrl) {
      ctrl.abort();
      activeAborts.delete(batchId);
    }
  };

  const reconcileBatchProgressInTx = (
    batchId: string,
    onlySid?: string,
    markChanged?: () => void,
  ): PersistedBackfillBatch | null => {
    const store = getStore();
    const batch = store.getBackfillBatch(batchId);
    if (!batch || isTerminalState(batch.state)) return batch;

    const now = clock();
    const sessionsToCheck = onlySid
      ? (() => {
          const s = store.getBackfillSession(batchId, onlySid);
          return s && s.status === 'processing' ? [s] : [];
        })()
      : store.listBackfillSessionsByStatus(batchId, ['processing'], 1000);

    for (const sess of sessionsToCheck) {
      const jobs = store.listJobs({ batchId, sid: sess.sid });
      const hasOpen = jobs.some((j) => j.state === 'pending' || j.state === 'leased' || j.state === 'retry_wait');
      if (hasOpen) continue;
      const hasFailed = jobs.some((j) => j.state === 'needs_review');
      store.updateBackfillSession(batchId, sess.sid, {
        status: hasFailed ? 'failed' : 'completed',
        updatedAt: now,
      });
      seenTurnCursors.delete(`${batchId}:${sess.sid}`);
    }

    const counts = store.countBackfillSessions(batchId);
    let nextState = batch.state;
    if (batch.manifestFinalized && counts.queued === 0 && counts.scanning === 0 && counts.processing === 0) {
      nextState = counts.failed > 0 ? 'failed' : 'completed';
    }

    const updated = store.updateBackfillBatch(batchId, {
      completed: counts.completed,
      ...(batch.manifestFinalized ? { total: counts.total } : {}),
      state: nextState,
      updatedAt: now,
    });
    if (updated && updated.revision !== batch.revision) {
      markChanged?.();
    }
    if (updated && isTerminalState(updated.state)) {
      clearCursorTracking(batchId);
    }
    return updated;
  };

  const isTurnInBatchWindow = (batch: PersistedBackfillBatch, turn: SettledTurnSnapshot): boolean => {
    if (!turn.persisted || turn.isAuxiliary || turn.deleted || turn.reverted) return false;
    if (turn.origin && IGNORED_ORIGINS.has(turn.origin)) return false;
    if (batch.windowStart !== null) {
      if (turn.observedAt === undefined || !Number.isFinite(turn.observedAt)) return false;
      return turn.observedAt >= batch.windowStart && turn.observedAt < batch.cutoffAt;
    }
    // days === 'all': strictly before cutoff (or undated settled historical turn)
    if (turn.observedAt !== undefined) {
      return Number.isFinite(turn.observedAt) && turn.observedAt < batch.cutoffAt;
    }
    return true;
  };

  const enqueueHistoricalTurnsForSession = (
    batch: PersistedBackfillBatch,
    turns: readonly SettledTurnSnapshot[],
  ): number => {
    const store = getStore();
    const now = clock();
    const writerEpoch = getWriterEpoch();
    let created = 0;

    runTxWithChange((markChanged) => {
      for (const turn of turns) {
        if (!isTurnInBatchWindow(batch, turn)) continue;
        if (
          options.authPolicy?.canAccessProject &&
          !options.authPolicy.canAccessProject(batch.callerPrincipal, turn.projectId, 'read')
        ) {
          continue;
        }
        const range: TurnRange = {
          from: turn.turnId,
          to: turn.turnId,
          fromOrder: turn.turnOrder,
          toOrder: turn.turnOrder,
        };
        for (const consumer of memoryConsumers) {
          if (options.authPolicy?.canExtract && !options.authPolicy.canExtract(turn.projectId, consumer)) {
            continue;
          }
          const recipeVersion = recipeVersionFor(consumer);
          if (
            store.isTurnCovered({
              spaceId,
              sourceInstance: selfInstance,
              sid: turn.sid,
              turnId: turn.turnId,
              turnOrder: turn.turnOrder,
              inputRevision: turn.inputRevision,
              consumer,
              recipeVersion,
            })
          ) {
            continue;
          }
          const key = buildJobKey({
            spaceId,
            sid: turn.sid,
            settledTurnRange: range,
            inputRevision: turn.inputRevision,
            consumer,
            recipeVersion,
          });
          if (store.getJobByKey(key)) continue;

          const job: JobRecord = {
            jobId: `job_${crypto.randomUUID()}`,
            key,
            spaceId,
            sid: turn.sid,
            projectId: turn.projectId,
            settledTurnRange: range,
            inputRevision: turn.inputRevision,
            consumer,
            recipeVersion,
            state: 'pending',
            writerEpoch,
            attempt: 0,
            inputRef: {
              refId: `iref_${crypto.randomUUID()}`,
              sid: turn.sid,
              projectId: turn.projectId,
              turnRange: range,
              inputRevision: turn.inputRevision,
              expiresAt: now + DEFAULT_INPUT_REF_TTL_MS,
            },
            expectedEntityVersions: {},
            retryCount: 0,
            maxRetries,
            dispatchMode: options.worker?.dispatchMode ?? 'source',
            purpose: `memory_backfill:${batch.id}`,
            batchId: batch.id,
            createdAt: now,
            updatedAt: now,
          };
          store.insertJob(job);
          created += 1;
          markChanged();
        }
      }
    });

    return created;
  };

  const scanOneIndexPage = async (batch: PersistedBackfillBatch, signal: AbortSignal): Promise<'more' | 'finalized' | 'waiting' | 'stopped'> => {
    const sourceData = options.sourceData;
    const store = getStore();
    if (!sourceData) {
      markBatchWaiting(batch.id);
      return 'waiting';
    }

    if (sourceData.listSourceSessionsPage) {
      let page;
      try {
        page = await sourceData.listSourceSessionsPage({
          cursor: batch.scanCursor,
          limit: INDEX_PAGE_SIZE,
          ...(batch.windowStart !== null ? { since: batch.windowStart } : {}),
          until: batch.cutoffAt,
        });
      } catch {
        if (signal.aborted || isClosed()) return 'stopped';
        markBatchWaiting(batch.id);
        return 'waiting';
      }

      if (signal.aborted || isClosed() || !isBatchRunnable(batch.id)) return 'stopped';

      // Never treat truncated pages or repeated cursor loops as end-of-history!
      if (page.truncated === true) {
        markBatchWaiting(batch.id);
        return 'waiting';
      }
      let seen = seenIndexCursors.get(batch.id);
      if (!seen) {
        seen = new Set();
        if (batch.scanCursor) seen.add(batch.scanCursor);
        seenIndexCursors.set(batch.id, seen);
      }
      if (page.nextCursor) {
        if (page.nextCursor === batch.scanCursor || seen.has(page.nextCursor)) {
          markBatchWaiting(batch.id);
          return 'waiting';
        }
        seen.add(page.nextCursor);
      }

      const now = clock();
      const nextCursor = page.nextCursor ?? null;
      const finalized = nextCursor === null;

      runTxWithChange((markChanged) => {
        let sortOrder = store.maxBackfillSessionSortOrder(batch.id) + 1;
        for (const item of page.sessions) {
          if (item.isAuxiliary) continue;
          if (item.origin && IGNORED_ORIGINS.has(item.origin)) continue;
          if (!canExtractAnyForSession(batch.callerPrincipal, item.projectId)) continue;
          if (item.createdAt !== undefined && item.createdAt >= batch.cutoffAt) continue;
          if (batch.windowStart !== null && item.updatedAt !== undefined && item.updatedAt < batch.windowStart) {
            continue;
          }
          const inserted = store.insertBackfillSessionIgnore({
            batchId: batch.id,
            sid: item.sid,
            projectId: item.projectId,
            sortOrder,
            turnCursor: null,
            turnsScanned: 0,
            status: 'queued',
            updatedAt: now,
          });
          if (inserted) sortOrder += 1;
        }

        if (finalized) {
          const counts = store.countBackfillSessions(batch.id);
          const updated = store.updateBackfillBatch(batch.id, {
            scanCursor: null,
            manifestFinalized: true,
            total: counts.total,
            completed: counts.completed,
            state: counts.total === 0 ? 'completed' : 'running',
            updatedAt: now,
          });
          if (updated) markChanged();
          seenIndexCursors.delete(batch.id);
        } else {
          store.updateBackfillBatch(batch.id, {
            scanCursor: nextCursor,
            updatedAt: now,
          });
        }
      });

      return finalized ? 'finalized' : 'more';
    }

    // Legacy NativeSourceDataPort fallback (no listSourceSessionsPage): collect sessions from listSettledTurns
    let allTurns: readonly SettledTurnSnapshot[];
    try {
      allTurns = await sourceData.listSettledTurns();
    } catch {
      if (signal.aborted || isClosed()) return 'stopped';
      markBatchWaiting(batch.id);
      return 'waiting';
    }

    if (signal.aborted || isClosed() || !isBatchRunnable(batch.id)) return 'stopped';

    const bySid = new Map<string, { projectId: string; latestAt: number }>();
    for (const turn of allTurns) {
      if (!isTurnInBatchWindow(batch, turn)) continue;
      if (!canExtractAnyForSession(batch.callerPrincipal, turn.projectId)) continue;
      const prev = bySid.get(turn.sid);
      const ts = turn.observedAt ?? 0;
      if (!prev || ts > prev.latestAt) {
        bySid.set(turn.sid, { projectId: turn.projectId, latestAt: ts });
      }
    }

    const ordered = [...bySid.entries()].sort((a, b) => b[1].latestAt - a[1].latestAt || a[0].localeCompare(b[0]));
    const now = clock();
    runTxWithChange((markChanged) => {
      let sortOrder = store.maxBackfillSessionSortOrder(batch.id) + 1;
      for (const [sid, meta] of ordered) {
        const inserted = store.insertBackfillSessionIgnore({
          batchId: batch.id,
          sid,
          projectId: meta.projectId,
          sortOrder,
          turnCursor: null,
          turnsScanned: 0,
          status: 'queued',
          updatedAt: now,
        });
        if (inserted) sortOrder += 1;
      }
      const counts = store.countBackfillSessions(batch.id);
      const updated = store.updateBackfillBatch(batch.id, {
        scanCursor: null,
        manifestFinalized: true,
        total: counts.total,
        completed: counts.completed,
        state: counts.total === 0 ? 'completed' : 'running',
        updatedAt: now,
      });
      if (updated) markChanged();
    });

    return 'finalized';
  };

  const scanNextSessionPage = async (
    batch: PersistedBackfillBatch,
    signal: AbortSignal,
  ): Promise<'enqueued' | 'idle' | 'waiting' | 'stopped'> => {
    const sourceData = options.sourceData;
    const store = getStore();
    if (!sourceData) {
      markBatchWaiting(batch.id);
      return 'waiting';
    }

    const counts = store.countBackfillSessions(batch.id);
    if (counts.processing >= sessionWindowSize) return 'idle';

    const nextSessions = store.listBackfillSessionsByStatus(batch.id, ['scanning', 'queued'], 1);
    const sess = nextSessions[0];
    if (!sess) {
      runTxWithChange((markChanged) => {
        reconcileBatchProgressInTx(batch.id, undefined, markChanged);
      });
      return 'idle';
    }

    if (!canExtractAnyForSession(batch.callerPrincipal, sess.projectId)) {
      runTxWithChange((markChanged) => {
        store.updateBackfillSession(batch.id, sess.sid, { status: 'completed', updatedAt: clock() });
        reconcileBatchProgressInTx(batch.id, undefined, markChanged);
      });
      return 'enqueued';
    }

    let turns: readonly SettledTurnSnapshot[];
    let nextTurnCursor: string | null = null;
    try {
      if (sourceData.listSessionTurnsPage) {
        const page = await sourceData.listSessionTurnsPage({
          sid: sess.sid,
          cursor: sess.turnCursor,
          limit: TURN_PAGE_SIZE,
          ...(batch.windowStart !== null ? { since: batch.windowStart } : {}),
          until: batch.cutoffAt,
        });
        if (page.truncated === true) {
          markBatchWaiting(batch.id);
          return 'waiting';
        }
        const turnKey = `${batch.id}:${sess.sid}`;
        let seen = seenTurnCursors.get(turnKey);
        if (!seen) {
          seen = new Set();
          if (sess.turnCursor) seen.add(sess.turnCursor);
          seenTurnCursors.set(turnKey, seen);
        }
        if (page.nextCursor) {
          if (page.nextCursor === sess.turnCursor || seen.has(page.nextCursor)) {
            markBatchWaiting(batch.id);
            return 'waiting';
          }
          seen.add(page.nextCursor);
        }
        turns = page.turns;
        nextTurnCursor = page.nextCursor ?? null;
      } else {
        turns = await sourceData.listSettledTurns(sess.sid);
        nextTurnCursor = null;
      }
    } catch {
      if (signal.aborted || isClosed()) return 'stopped';
      markBatchWaiting(batch.id);
      return 'waiting';
    }

    if (signal.aborted || isClosed() || !isBatchRunnable(batch.id)) return 'stopped';

    enqueueHistoricalTurnsForSession(batch, turns);

    const now = clock();
    runTxWithChange((markChanged) => {
      if (nextTurnCursor) {
        store.updateBackfillSession(batch.id, sess.sid, {
          status: 'scanning',
          turnCursor: nextTurnCursor,
          turnsScanned: sess.turnsScanned + turns.length,
          updatedAt: now,
        });
      } else {
        seenTurnCursors.delete(`${batch.id}:${sess.sid}`);
        const sessionJobs = store.listJobs({ batchId: batch.id, sid: sess.sid });
        const hasOpen = sessionJobs.some(
          (j) => j.state === 'pending' || j.state === 'leased' || j.state === 'retry_wait',
        );
        const hasFailed = sessionJobs.some((j) => j.state === 'needs_review');
        store.updateBackfillSession(batch.id, sess.sid, {
          status: hasOpen ? 'processing' : hasFailed ? 'failed' : 'completed',
          turnCursor: null,
          turnsScanned: sess.turnsScanned + turns.length,
          updatedAt: now,
        });
        reconcileBatchProgressInTx(batch.id, undefined, markChanged);
      }
    });

    return 'enqueued';
  };

  const pumpSingleStep = async (): Promise<{ shouldContinue: boolean; backoffMs?: number }> => {
    if (isClosed()) return { shouldContinue: false };
    const store = getStore();
    const policy = memoryPolicy(context);
    const activeBatches = store.listActiveBackfillBatches(spaceId, selfInstance);
    if (activeBatches.length === 0) return { shouldContinue: false };

    // Process one batch at a time (FIFO) to prevent concurrent multi-batch storms
    for (const batch of activeBatches) {
      if (!policy.enabled || !isBatchGenerationValid(batch)) {
        await cancelBatchInternal(batch.id);
        continue;
      }

      // If waiting, check if sourceData is now available or retry_wait jobs are due
      if (batch.state === 'waiting') {
        if (!options.sourceData) return { shouldContinue: false };
        const now = clock();
        runTxWithChange((markChanged) => {
          const retryJobs = store.listJobs({ batchId: batch.id, state: 'retry_wait' });
          for (const j of retryJobs) {
            if (j.nextRetry !== undefined && j.nextRetry <= now) {
              store.updateJobState(j.jobId, { state: 'pending', nextRetry: null, updatedAt: now });
              markChanged();
            }
          }
          const updated = store.updateBackfillBatch(batch.id, { state: 'running', updatedAt: now });
          if (updated && updated.revision !== batch.revision) {
            markChanged();
          }
        });
      }

      const fresh = store.getBackfillBatch(batch.id);
      if (!fresh || fresh.state !== 'running') continue;

      const abort = new AbortController();
      activeAborts.set(fresh.id, abort);
      try {
        // Phase 1: Scan one index page (yields between pages; total omitted until finalized)
        if (!fresh.manifestFinalized) {
          const res = await scanOneIndexPage(fresh, abort.signal);
          if (res === 'more' || res === 'finalized') return { shouldContinue: true };
          if (res === 'waiting') return { shouldContinue: true, backoffMs: 250 };
          return { shouldContinue: false };
        }

        // Phase 2: Bounded sliding-window session turn scanning & job enqueuing
        const scanRes = await scanNextSessionPage(fresh, abort.signal);
        if (scanRes === 'waiting') return { shouldContinue: true, backoffMs: 250 };
        if (scanRes === 'stopped') return { shouldContinue: false };

        // Phase 3: Dispatch pending jobs outside runSerialized so pause/cancel/live turns never block on in-flight inference
        const dispatched = await dispatchPendingInternal();
        const after = store.getBackfillBatch(fresh.id);
        if (!after || after.state !== 'running') {
          return { shouldContinue: store.listActiveBackfillBatches(spaceId, selfInstance).length > 0 };
        }

        const counts = store.countBackfillSessions(after.id);
        const activeSummary = store.summarizeActiveBatchJobs(after.id);
        const hasPending = activeSummary.pending > 0;
        const hasLeased = activeSummary.leased > 0;

        if (counts.queued > 0 || counts.scanning > 0) {
          if (counts.processing < sessionWindowSize || scanRes === 'enqueued') {
            return { shouldContinue: true };
          }
        }
        if (hasPending && dispatched > 0) {
          return { shouldContinue: true };
        }
        if (hasPending && !hasLeased && dispatched === 0) {
          // Worker slots full or temporarily unavailable -> back off gently
          return { shouldContinue: true, backoffMs: 100 };
        }
        if (!hasPending && !hasLeased && activeSummary.retryWait > 0) {
          const nextDue = activeSummary.minNextRetry ?? clock() + 500;
          const waitMs = Math.max(50, Math.min(2_000, nextDue - clock()));
          markBatchWaiting(after.id);
          return { shouldContinue: true, backoffMs: waitMs };
        }
        if (!hasPending && !hasLeased && activeSummary.retryWait === 0 && counts.processing > 0) {
          // Reconcile any orphaned processing sessions
          runTxWithChange((markChanged) => {
            reconcileBatchProgressInTx(after.id, undefined, markChanged);
          });
          return { shouldContinue: true };
        }

        return { shouldContinue: false };
      } finally {
        if (activeAborts.get(fresh.id) === abort) {
          activeAborts.delete(fresh.id);
        }
      }
    }

    return { shouldContinue: false };
  };

  const schedulePump = (delayMs = 0): void => {
    if (isClosed()) return;
    if (options.autoDispatch === false) return;
    if (pumpRunning) {
      pumpRequestedAgain = true;
      return;
    }
    if (pumpTimer !== null) {
      if (delayMs > 0) return;
      clearTimeout(pumpTimer);
      pumpTimer = null;
    }
    pumpTimer = setTimeout(() => {
      pumpTimer = null;
      if (isClosed()) return;
      void runPumpLoop();
    }, delayMs);
  };

  const runPumpLoop = async (): Promise<void> => {
    if (pumpRunning || isClosed()) return;
    pumpRunning = true;
    try {
      const outcome = await pumpSingleStep();
      if (isClosed()) return;
      if (outcome.shouldContinue) {
        pumpRunning = false;
        schedulePump(outcome.backoffMs ?? 0);
        return;
      }
      if (pumpRequestedAgain) {
        pumpRequestedAgain = false;
        pumpRunning = false;
        schedulePump(0);
        return;
      }
    } catch {
      // Never leak unhandled rejection from background backfill runner
    } finally {
      pumpRunning = false;
    }
  };

  const cancelBatchInternal = async (batchId: string): Promise<void> => {
    abortBatchScan(batchId);
    clearCursorTracking(batchId);
    const store = getStore();
    const now = clock();
    runTxWithChange((markChanged) => {
      const batch = store.getBackfillBatch(batchId);
      if (!batch || isTerminalState(batch.state)) return;
      store.cancelUnfinishedBackfillSessions(batchId, now);
      const updated = store.updateBackfillBatch(batchId, { state: 'cancelled', updatedAt: now });
      if (updated && updated.revision !== batch.revision) {
        markChanged();
      }
    });
    await cancelJobsForBatch(batchId);
  };

  return {
    initializeKnowledge: async (caller, input) => {
      await ensureReady();
      assertAuthorized(caller, 'initialize');

      if (!isValidBackfillDays(input.days)) {
        throw new Error('invalid_days');
      }
      const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : '';
      if (!requestId || requestId.length > MAX_REQUEST_ID_LENGTH) {
        throw new Error('invalid_request_id');
      }
      if (input.selected !== null && (typeof input.selected !== 'object' || !input.selected)) {
        throw new Error('invalid_model');
      }

      const normalizedModel = input.selected === null ? null : memoryModel(input.selected);
      if (input.selected !== null) {
        if (!normalizedModel) throw new Error('invalid_model');
        const models = (await options.memoryModels?.(caller.signal)) ?? [];
        const allowed = models.some(
          (m) => m.providerID === normalizedModel.providerID && m.modelID === normalizedModel.modelID,
        );
        if (!allowed) throw new Error('invalid_model');
      }
      caller.signal.throwIfAborted();

      const daysJson = JSON.stringify(input.days);
      const selectedJson = canonicalJson(normalizedModel);
      let createdBatchId: string | null = null;

      await runSerialized(async () => {
        const store = getStore();
        const existingReq = store.getMemoryInitRequest(requestId);
        if (existingReq) {
          if (existingReq.daysJson === daysJson && existingReq.selectedJson === selectedJson) {
            return;
          }
          throw new Error('request_id_conflict');
        }

        const now = clock();
        const previous = memoryPolicy(context);
        const replicaChanges: Array<{ key: string; value: string | null }> = [
          { key: modelKey, value: normalizedModel ? JSON.stringify(normalizedModel) : null },
        ];
        if (!previous.configured || !previous.enabled) {
          replicaChanges.push({ key: memoryKey, value: `on:${now}` });
        }
        await context.replica.write(memoryScope, replicaChanges);

        const effectivePolicy = memoryPolicy(context);
        const policyEpoch = store.getPolicyEpoch();

        runTxWithChange((markChanged) => {
          let batchId: string | null = null;
          if (input.days !== 0 && effectivePolicy.enabled) {
            batchId = `bf_${crypto.randomUUID()}`;
            const batch: PersistedBackfillBatch = {
              id: batchId,
              requestId,
              spaceId,
              sourceInstance: selfInstance,
              revision: 1,
              days: input.days,
              state: options.sourceData ? 'running' : 'waiting',
              cutoffAt: now,
              windowStart: computeBackfillWindowStart(now, input.days),
              policySince: effectivePolicy.since,
              policyEpoch,
              ...(normalizedModel ? { modelID: normalizedModel.modelID } : {}),
              callerPrincipal: caller.principal,
              scanCursor: null,
              manifestFinalized: false,
              completed: 0,
              total: null,
              createdAt: now,
              updatedAt: now,
            };
            store.insertBackfillBatch(batch);
            createdBatchId = batchId;
            markChanged();
          }
          store.insertMemoryInitRequest({
            requestId,
            daysJson,
            selectedJson,
            batchId,
            createdAt: now,
          });
        });
      });

      if (createdBatchId && options.autoDispatch !== false) {
        schedulePump(0);
      }
      return { enabled: true, configured: true };
    },

    listBackfills: async (caller) => {
      await ensureReady();
      assertAuthorized(caller, 'list');
      const store = getStore();
      return store.listBackfillBatches(spaceId, selfInstance).map(toPublicBackfillBatch);
    },

    commandBackfill: async (caller, id, action) => {
      await ensureReady();
      assertAuthorized(caller, 'command');
      if (action !== 'pause' && action !== 'resume' && action !== 'cancel') {
        return false;
      }

      let shouldPump = false;
      const accepted = await runSerialized(async () => {
        const store = getStore();
        const batch = store.getBackfillBatch(id);
        if (!batch || batch.spaceId !== spaceId || batch.sourceInstance !== selfInstance) {
          return false;
        }
        if (isTerminalState(batch.state)) {
          return false;
        }

        const now = clock();
        if (action === 'pause') {
          if (batch.state !== 'running' && batch.state !== 'waiting') return false;
          abortBatchScan(batch.id);
          runTxWithChange((markChanged) => {
            const updated = store.updateBackfillBatch(batch.id, { state: 'paused', updatedAt: now });
            if (updated && updated.revision !== batch.revision) markChanged();
          });
          return true;
        }

        if (action === 'resume') {
          if (batch.state !== 'paused' && batch.state !== 'waiting') return false;
          if (!isBatchGenerationValid(batch)) return false;
          runTxWithChange((markChanged) => {
            const updated = store.updateBackfillBatch(batch.id, { state: 'running', updatedAt: now });
            if (updated && updated.revision !== batch.revision) markChanged();
          });
          shouldPump = true;
          return true;
        }

        // action === 'cancel'
        await cancelBatchInternal(batch.id);
        return true;
      });

      if (accepted && shouldPump) {
        schedulePump(0);
      }
      return accepted;
    },

    onBatchJobSettled: (job) => {
      if (!job.batchId || isClosed()) return;
      const store = getStore();
      const updated = runTxWithChange((markChanged) => reconcileBatchProgressInTx(job.batchId!, job.sid, markChanged));
      if (updated && updated.state === 'running' && options.autoDispatch !== false) {
        schedulePump(0);
      } else if (updated && isTerminalState(updated.state) && options.autoDispatch !== false) {
        if (store.listActiveBackfillBatches(spaceId, selfInstance).length > 0) {
          schedulePump(0);
        }
      }
    },

    onMemoryPolicyDisabled: async () => {
      if (isClosed()) return;
      if (pumpTimer !== null) {
        clearTimeout(pumpTimer);
        pumpTimer = null;
      }
      for (const ctrl of activeAborts.values()) {
        ctrl.abort();
      }
      activeAborts.clear();
      seenIndexCursors.clear();
      seenTurnCursors.clear();

      const store = getStore();
      if (!store) return;
      const now = clock();
      const cancelledIds: string[] = [];
      runTxWithChange((markChanged) => {
        store.bumpPolicyEpoch();
        const nonTerminal = store.listNonTerminalBackfillBatches(spaceId, selfInstance);
        for (const batch of nonTerminal) {
          store.cancelUnfinishedBackfillSessions(batch.id, now);
          const updated = store.updateBackfillBatch(batch.id, { state: 'cancelled', updatedAt: now });
          if (updated && updated.revision !== batch.revision) markChanged();
          cancelledIds.push(batch.id);
        }
      });
      for (const batchId of cancelledIds) {
        await cancelJobsForBatch(batchId);
      }
    },

    recoverOnStart: async () => {
      if (isClosed()) return;
      const store = getStore();
      const policy = memoryPolicy(context);
      const nonTerminal = store.listNonTerminalBackfillBatches(spaceId, selfInstance);

      for (const batch of nonTerminal) {
        if (!policy.enabled || !isBatchGenerationValid(batch)) {
          await cancelBatchInternal(batch.id);
          continue;
        }
        // Reconcile any sessions whose jobs finished before crash
        runTxWithChange((markChanged) => {
          reconcileBatchProgressInTx(batch.id, undefined, markChanged);
        });
      }

      if (policy.enabled && options.autoDispatch !== false) {
        const active = store.listActiveBackfillBatches(spaceId, selfInstance);
        if (active.length > 0) {
          schedulePump(0);
        }
      }
    },

    advanceForManualDispatch: async () => {
      if (isClosed()) return;
      const store = getStore();
      const active = store.listActiveBackfillBatches(spaceId, selfInstance);
      const batch = active[0];
      if (!batch) return;
      if (!isBatchGenerationValid(batch)) {
        await cancelBatchInternal(batch.id);
        return;
      }
      const abort = new AbortController();
      activeAborts.set(batch.id, abort);
      try {
        // Finalize manifest if needed
        let current = store.getBackfillBatch(batch.id);
        while (current && current.state === 'running' && !current.manifestFinalized) {
          const res = await scanOneIndexPage(current, abort.signal);
          if (res !== 'more') break;
          current = store.getBackfillBatch(batch.id);
        }
        current = store.getBackfillBatch(batch.id);
        if (current && current.state === 'running' && current.manifestFinalized) {
          // Scan at most 1 session window for deterministic bounded manual stepping
          const counts = store.countBackfillSessions(current.id);
          if (counts.processing === 0) {
            await scanNextSessionPage(current, abort.signal);
          }
        }
      } finally {
        if (activeAborts.get(batch.id) === abort) {
          activeAborts.delete(batch.id);
        }
      }
    },

    isBatchRunnable,
    isBatchAuthorizedForCommit,
    schedulePump,

    close: () => {
      if (pumpTimer !== null) {
        clearTimeout(pumpTimer);
        pumpTimer = null;
      }
      for (const ctrl of activeAborts.values()) {
        ctrl.abort();
      }
      activeAborts.clear();
      seenIndexCursors.clear();
      seenTurnCursors.clear();
    },
  };
}
