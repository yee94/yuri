import crypto from 'node:crypto';
import path from 'node:path';
import { Effect } from 'effect';
import { memoryModel, memoryPolicy, memoryScope, recordsMemory, selectedModel } from './memory-policy.ts';
import type {
  AttemptRecord,
  AutomationEventInput,
  AutomationFeature,
  AutomationOptions,
  BackfillInput,
  Caller,
  ConsumerCursorRecord,
  ConsumerKind,
  DeliveryStage,
  InputFragment,
  InputRef,
  JobListFilter,
  JobReceipt,
  JobRecord,
  JobResultPayload,
  KnowledgeServiceApi,
  NeedsReviewResolution,
  Offer,
  ProposedChanges,
  ReceiptStatus,
  ScheduleDefinitionRecord,
  ScheduledRunReceipt,
  ScheduledTriggerInput,
  ScheduledTriggerOutcome,
  ScheduledTriggerRecord,
  SettledTurnSnapshot,
  SourceEventOrigin,
  SwarmContext,
  TurnRange,
} from './contracts.ts';
import {
  DEFAULT_CONSUMERS,
  DEFAULT_RECIPE_VERSION,
  SERVICE_SOURCE,
  SERVICE_WORKER,
} from './contracts.ts';
import { createBackfillController } from './backfill.ts';
import { AutomationStore, buildJobKey, stableHash } from './store.ts';

const IGNORED_ORIGINS = new Set<SourceEventOrigin>([
  'catalog_sync',
  'history_import',
  'system_aux',
  'task_replay',
  'automation_job',
]);

const COMPLETION_EVENT_TYPES = new Set([
  'turn.completed',
  'session.execution.succeeded',
]);

const DEFAULT_INPUT_REF_TTL_MS = 15 * 60_000;
const DEFAULT_LEASE_TTL_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 5_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_OFFER_TTL_MS = 60_000;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isEffectLike<T>(value: unknown): value is Effect.Effect<T, never> {
  return value !== null && typeof value === 'object' && '_id' in value;
}

async function resolveMaybeEffect<T, U = T>(value: Promise<T> | Effect.Effect<U, never>): Promise<T | U> {
  if (isEffectLike<U>(value)) {
    return Effect.runPromise(value);
  }
  return value;
}

function hashGrant(grant: string): string {
  return crypto.createHash('sha256').update(grant).digest('hex');
}

function parseJsonSafe<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export interface EngineHooks {
  readonly applyProposedChangesInTx?: (
    store: AutomationStore,
    job: JobRecord,
    result: JobResultPayload,
    now: number,
  ) => void;
  readonly onSessionInvalidated?: (input: {
    sid: string;
    revertedAfterTurnOrder?: number;
    deleted?: boolean;
    tightenedScope?: boolean;
  }) => Promise<void>;
  readonly onReplicaUpdated?: (scope: string, keys: readonly string[]) => void;
  readonly createKnowledgeApi?: (deps: {
    getStore: () => AutomationStore;
    ensureReady: () => Promise<void>;
    flushOutbox: () => Promise<number>;
    cancelJobsForSessionSources: (sid: string, messageIds?: readonly string[]) => Promise<readonly string[]>;
    scheduleScope: string;
  }) => KnowledgeServiceApi;
  readonly createHttpHandler?: (feature: AutomationFeature) => (request: Request, caller: Caller) => Promise<Response>;
}

export function createAutomationEngine(
  context: SwarmContext,
  options: AutomationOptions = {},
  hooks: EngineHooks = {},
): AutomationFeature {
  const clock = options.clock ?? (() => Date.now());
  const spaceId = options.spaceId ?? context.network.self.networkId;
  const dbPath = options.dbPath ?? path.join(context.dataDir, 'swarm-automation.sqlite');
  const consumers: readonly ConsumerKind[] = options.consumers ?? DEFAULT_CONSUMERS;
  const recipeVersionFor = (consumer: ConsumerKind): string =>
    options.recipeVersions?.[consumer] ?? DEFAULT_RECIPE_VERSION;
  const leaseTtlMs = options.worker?.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const retryDelayMs = options.worker?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const maxRetries = options.worker?.maxRetries ?? DEFAULT_MAX_RETRIES;
  const scheduleScope = `swarm.automation.schedule.${spaceId}`;

  const workerEnabled =
    options.worker?.isMobile === true
      ? options.worker?.enabled === true
      : options.worker?.enabled !== false;
  const workerSupportedConsumers: readonly ConsumerKind[] =
    options.worker?.supportedConsumers ?? consumers;
  const workerSupportedRecipes: Record<string, readonly string[]> = (() => {
    if (options.worker?.supportedRecipeVersions) {
      return { ...options.worker.supportedRecipeVersions };
    }
    const map: Record<string, readonly string[]> = {};
    for (const c of workerSupportedConsumers) {
      map[c] = [recipeVersionFor(c)];
    }
    return map;
  })();
  const workerMaxConcurrency = options.worker?.maxConcurrency ?? 2;

  let store!: AutomationStore;
  let writerEpoch = options.writerEpoch ?? 1;
  let closed = false;
  let unsubscribeBus: (() => void) | undefined;
  let unsubscribeReplica: (() => void) | undefined;
  let unpublishService: (() => void) | undefined;
  let activeWorkerSlots = 0;
  let slotDrainTimer: ReturnType<typeof setTimeout> | null = null;
  let taskChangeTimer: ReturnType<typeof setTimeout> | null = null;
  const taskChangeListeners = new Set<() => void>();
  const activeWorkerAborts = new Map<string, AbortController>();
  const memoryWorkers = new Set<AbortController>();
  const emitTaskChange = () => {
    if (closed || taskChangeListeners.size === 0 || taskChangeTimer !== null) return;
    taskChangeTimer = setTimeout(() => {
      taskChangeTimer = null;
      if (closed || taskChangeListeners.size === 0) return;
      for (const listener of [...taskChangeListeners]) {
        try {
          listener();
        } catch {
          // Isolate listener errors so one faulty subscriber never blocks others
        }
      }
    }, 0);
  };
  const runTxWithTaskChange = <T>(fn: (markTaskChanged: () => void) => T): T => {
    let changed = false;
    const result = store.transaction(() =>
      fn(() => {
        changed = true;
      }),
    );
    if (changed && !closed) {
      emitTaskChange();
    }
    return result;
  };
  const scheduleSlotDrain = () => {
    if (closed || slotDrainTimer !== null) return;
    slotDrainTimer = setTimeout(() => {
      slotDrainTimer = null;
      if (closed || !store) return;
      void dispatchPendingInternal().catch(() => undefined);
    }, 0);
  };
  const permitted = (consumer: ConsumerKind, time?: number) => {
    if (!recordsMemory(consumer)) return true;
    const policy = memoryPolicy(context);
    return policy.enabled && (time === undefined || time >= policy.since);
  };
  const permittedForJob = (job: JobRecord): boolean => {
    if (!recordsMemory(job.consumer)) return true;
    if (job.batchId) return backfill.isBatchAuthorizedForCommit(job.batchId);
    return permitted(job.consumer, job.createdAt);
  };
  const workerDisconnectedSources = new Set<string>();
  let serializeChain: Promise<void> = Promise.resolve();

  const isLocalEventInstance = (instanceId: string): boolean => {
    if (instanceId === context.network.self.instanceId) return true;
    if (options.localInstanceIds) {
      return options.localInstanceIds().includes(instanceId);
    }
    return false;
  };

  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = serializeChain.then(fn, fn);
    serializeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  // -------------------------------------------------------------------------
  // Replica outbox flushing
  // -------------------------------------------------------------------------

  const flushOutbox = async (): Promise<number> => {
    if (closed || !store) return 0;
    const rows = store.listOutbox(200);
    if (rows.length === 0) return 0;

    const byScope = new Map<string, { ids: number[]; changes: Array<{ key: string; value: string | null }> }>();
    for (const row of rows) {
      let bucket = byScope.get(row.scope);
      if (!bucket) {
        bucket = { ids: [], changes: [] };
        byScope.set(row.scope, bucket);
      }
      bucket.ids.push(row.id);
      bucket.changes.push({ key: row.key, value: row.value });
    }

    let flushed = 0;
    for (const [scope, batch] of byScope.entries()) {
      try {
        await context.replica.write(scope, batch.changes);
        store.deleteOutboxIds(batch.ids);
        flushed += batch.ids.length;
      } catch {
        // Retain outbox entries for retry on next reconcile/restart
      }
    }
    return flushed;
  };

  // -------------------------------------------------------------------------
  // Job enqueuing & event ingestion
  // -------------------------------------------------------------------------

  const validateDispatchMode = (mode: 'source' | 'exclusive-queue', encryptedEnvelope?: string): void => {
    const configuredMode = options.worker?.dispatchMode;
    if (configuredMode && configuredMode !== mode) {
      throw new Error(
        `Dispatch mode conflict: cannot mix '${configuredMode}' and '${mode}' on the same automation host.`,
      );
    }
    if (mode === 'exclusive-queue') {
      if (!options.worker?.exclusiveClaimService) {
        throw new Error(
          'Exclusive queue dispatch requires an explicit exclusiveClaimService; Folio merge cannot be used for locking.',
        );
      }
      if (!encryptedEnvelope) {
        throw new Error('Exclusive queue dispatch requires a bounded encrypted input envelope.');
      }
    }
  };

  const enqueueSettledTurn = (
    turn: SettledTurnSnapshot,
    sourceInstance: string,
    eventSeq: number,
    targetConsumers: readonly ConsumerKind[],
    purpose?: string,
  ): JobRecord[] => {
    const now = clock();
    const createdOrMerged: JobRecord[] = [];
    const range: TurnRange = {
      from: turn.turnId,
      to: turn.turnId,
      fromOrder: turn.turnOrder,
      toOrder: turn.turnOrder,
    };

    runTxWithTaskChange((markTaskChanged) => {
      for (const consumer of targetConsumers) {
        if (!permitted(consumer, turn.observedAt ?? 0)) continue;
        if (options.authPolicy?.canExtract && !options.authPolicy.canExtract(turn.projectId, consumer)) {
          continue;
        }
        const recipeVersion = recipeVersionFor(consumer);

        const existingCovering = store.findCoveringJob(
          spaceId,
          turn.sid,
          consumer,
          recipeVersion,
          turn.turnOrder,
        );
        if (existingCovering) {
          store.upsertCursor({
            sourceInstance,
            writerEpoch,
            consumer,
            lastEventSeq: eventSeq,
            lastSettledTurnId: turn.turnId,
            lastSettledTurnOrder: turn.turnOrder,
            updatedAt: now,
          });
          continue;
        }

        const blockingFailure = store.findBlockingFailedJobBefore(
          spaceId,
          turn.sid,
          consumer,
          recipeVersion,
          turn.turnOrder,
        );

        const mergeTarget = !blockingFailure
          ? store.findMergeablePendingJob(spaceId, turn.sid, consumer, recipeVersion, turn.turnOrder)
          : null;

        if (mergeTarget) {
          const mergedRange: TurnRange = {
            from: mergeTarget.settledTurnRange.from,
            to: turn.turnId,
            fromOrder: mergeTarget.settledTurnRange.fromOrder,
            toOrder: turn.turnOrder,
          };
          const mergedKey = buildJobKey({
            spaceId,
            sid: turn.sid,
            settledTurnRange: mergedRange,
            inputRevision: turn.inputRevision,
            consumer,
            recipeVersion,
          });
          const mergedInputRef: InputRef = {
            ...mergeTarget.inputRef,
            turnRange: mergedRange,
            inputRevision: turn.inputRevision,
            expiresAt: now + DEFAULT_INPUT_REF_TTL_MS,
          };
          store.updatePendingJobRange(
            mergeTarget.jobId,
            mergedRange,
            turn.inputRevision,
            mergedKey,
            mergedInputRef,
            now,
          );
          const updated = store.getJobById(mergeTarget.jobId);
          if (updated) {
            createdOrMerged.push(updated);
            if (recordsMemory(consumer)) markTaskChanged();
          }
        } else {
          const key = buildJobKey({
            spaceId,
            sid: turn.sid,
            settledTurnRange: range,
            inputRevision: turn.inputRevision,
            consumer,
            recipeVersion,
          });
          const byKey = store.getJobByKey(key);
          if (byKey) {
            createdOrMerged.push(byKey);
          } else {
            const jobId = `job_${crypto.randomUUID()}`;
            const inputRef: InputRef = {
              refId: `iref_${crypto.randomUUID()}`,
              sid: turn.sid,
              projectId: turn.projectId,
              turnRange: range,
              inputRevision: turn.inputRevision,
              expiresAt: now + DEFAULT_INPUT_REF_TTL_MS,
            };
            const job: JobRecord = {
              jobId,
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
              inputRef,
              expectedEntityVersions: {},
              retryCount: 0,
              maxRetries,
              dispatchMode: options.worker?.dispatchMode ?? 'source',
              ...(purpose ? { purpose } : {}),
              createdAt: now,
              updatedAt: now,
            };
            store.insertJob(job);
            createdOrMerged.push(job);
            if (recordsMemory(consumer)) markTaskChanged();
          }
        }

        store.upsertCursor({
          sourceInstance,
          writerEpoch,
          consumer,
          lastEventSeq: eventSeq,
          lastSettledTurnId: turn.turnId,
          lastSettledTurnOrder: turn.turnOrder,
          updatedAt: now,
        });
      }
    });

    return createdOrMerged;
  };

  const supersedeOrCancelSessionJobs = async (
    sid: string,
    mode: 'superseded' | 'cancelled',
    revertedAfterTurnOrder?: number,
  ): Promise<string[]> => {
    const now = clock();
    const affected: Array<{ jobId: string; attempt: number; worker?: string }> = [];

    runTxWithTaskChange((markTaskChanged) => {
      const jobs = store.listJobs({ sid });
      for (const job of jobs) {
        if (job.state === 'committed' || job.state === 'cancelled' || job.state === 'superseded') {
          continue;
        }
        if (
          revertedAfterTurnOrder !== undefined &&
          job.settledTurnRange.toOrder <= revertedAfterTurnOrder
        ) {
          continue;
        }
        if (job.attempt > 0) {
          store.updateAttempt(job.jobId, job.attempt, {
            cancelled: true,
            deliveryStage: 'cancelled',
            updatedAt: now,
          });
        }
        store.updateJobState(job.jobId, {
          state: mode,
          expiresAt: null,
          nextRetry: null,
          updatedAt: now,
        });
        affected.push({ jobId: job.jobId, attempt: job.attempt, worker: job.worker });
        if (recordsMemory(job.consumer)) markTaskChanged();
      }
    });

    for (const item of affected) {
      if (item.worker && item.attempt > 0) {
        await notifyWorkerCancel(item.worker, item.jobId, item.attempt);
      }
    }
    if (mode === 'cancelled' || revertedAfterTurnOrder === undefined) {
      store.deleteTurnCoverageForSession(spaceId, sid);
    }
    return affected.map((a) => a.jobId);
  };

  const cancelJobsForBatch = async (batchId: string): Promise<void> => {
    const now = clock();
    const affected: Array<{ jobId: string; attempt: number; worker?: string }> = [];
    runTxWithTaskChange((markTaskChanged) => {
      const jobs = store.listActiveJobsByBatch(batchId);
      for (const job of jobs) {
        if (job.attempt > 0) {
          store.updateAttempt(job.jobId, job.attempt, {
            cancelled: true,
            deliveryStage: 'cancelled',
            updatedAt: now,
          });
        }
        store.updateJobState(job.jobId, {
          state: 'cancelled',
          expiresAt: null,
          nextRetry: null,
          updatedAt: now,
        });
        affected.push({ jobId: job.jobId, attempt: job.attempt, worker: job.worker });
        if (recordsMemory(job.consumer)) markTaskChanged();
      }
    });
    for (const item of affected) {
      if (item.worker && item.attempt > 0) {
        await notifyWorkerCancel(item.worker, item.jobId, item.attempt);
      }
    }
  };

  const handleIngestEventInternal = async (event: AutomationEventInput): Promise<void> => {
    if (closed) return;
    if (event.targetHostId) return;
    if (!isLocalEventInstance(event.instanceId)) return;

    const props = isRecord(event.properties) ? event.properties : {};
    if (props.syncReplica === true || props.isSyncReplica === true) return;

    const sid = event.sessionId ?? asString(props.sessionID) ?? asString(props.sid);

    if (event.type === 'session.reverted' && sid) {
      const afterOrder = asNumber(props.revertedAfterTurnOrder);
      await supersedeOrCancelSessionJobs(sid, 'superseded', afterOrder);
      if (hooks.onSessionInvalidated) {
        await hooks.onSessionInvalidated({ sid, revertedAfterTurnOrder: afterOrder });
      }
      return;
    }

    if (event.type === 'session.deleted' && sid) {
      await supersedeOrCancelSessionJobs(sid, 'cancelled');
      if (hooks.onSessionInvalidated) {
        await hooks.onSessionInvalidated({ sid, deleted: true });
      }
      return;
    }

    if (!COMPLETION_EVENT_TYPES.has(event.type)) return;

    const origin = asString(props.origin) ?? 'interactive';
    if (IGNORED_ORIGINS.has(origin)) return;

    if (!sid) return;
    if (options.existingTaskDedup?.isInternalTaskSession) {
      const isInternal = await options.existingTaskDedup.isInternalTaskSession(sid);
      if (isInternal) return;
    }

    const turnId = asString(props.turnId) ?? asString(props.turnID) ?? asString(props.messageID) ?? 'latest';

    if (!options.sourceData) return;
    const settled = await options.sourceData.getSettledTurnState(sid, turnId);
    if (!settled || !settled.persisted) return;
    if (settled.isAuxiliary || settled.deleted || settled.reverted) return;
    if (settled.origin && IGNORED_ORIGINS.has(settled.origin)) return;

    enqueueSettledTurn(settled, event.instanceId, event.seq, consumers);
    if (options.autoDispatch) {
      await dispatchPendingInternal();
    }
  };

  // -------------------------------------------------------------------------
  // Result validation & transactional commit (source side)
  // -------------------------------------------------------------------------

  const validateProposedChangesSchema = (consumer: ConsumerKind, changes: ProposedChanges): string | null => {
    if (!isRecord(changes)) return 'proposedChanges must be an object';
    if (consumer === 'summary' && changes.summary !== undefined) {
      const s = changes.summary;
      if (!isRecord(s) || !asString(s.sid) || !asString(s.projectId) || !Array.isArray(s.conclusions)) {
        return 'invalid summary schema';
      }
    }
    if (changes.memories !== undefined && !Array.isArray(changes.memories)) {
      return 'memories must be an array';
    }
    if (changes.matters !== undefined && !Array.isArray(changes.matters)) {
      return 'matters must be an array';
    }
    return null;
  };

  const commitJobResultOnSource = async (
    result: JobResultPayload,
    callerInstanceId: string,
    grant: string | null,
    bypassLeaseCheck = false,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const now = clock();
    const job = store.getJobById(result.jobId);
    if (!job) {
      return { status: 404, body: { error: 'job_not_found' } };
    }

    // Idempotent check against already accepted result
    const existingResult = store.getResult(result.jobId);
    if (existingResult) {
      if (existingResult.resultDigest === result.resultDigest) {
        const receipt: JobReceipt = job.receipt ?? {
          jobId: job.jobId,
          status: 'accepted',
          attempt: existingResult.attempt,
          writerEpoch: existingResult.writerEpoch,
          resultDigest: existingResult.resultDigest,
          acceptedAt: existingResult.acceptedAt,
        };
        return { status: 200, body: { ok: true, idempotent: true, receipt } };
      }
      return {
        status: 409,
        body: {
          error: 'digest_conflict',
          expectedDigest: existingResult.resultDigest,
          receivedDigest: result.resultDigest,
        },
      };
    }

    if (!bypassLeaseCheck) {
      if (job.state !== 'leased') {
        return { status: 409, body: { error: 'job_not_leased', state: job.state } };
      }
      if (result.writerEpoch !== job.writerEpoch) {
        return { status: 409, body: { error: 'writer_epoch_mismatch' } };
      }
      if (result.attempt !== job.attempt) {
        return { status: 409, body: { error: 'attempt_stale', currentAttempt: job.attempt } };
      }
      if (result.inputRevision !== job.inputRevision) {
        return { status: 409, body: { error: 'input_revision_mismatch' } };
      }
      const attemptRec = store.getAttempt(job.jobId, result.attempt);
      if (!attemptRec || attemptRec.cancelled) {
        return { status: 409, body: { error: 'attempt_cancelled' } };
      }
      if (attemptRec.workerInstanceId !== callerInstanceId) {
        return { status: 403, body: { error: 'worker_mismatch' } };
      }
      if (!grant || hashGrant(grant) !== attemptRec.grantTokenHash) {
        return { status: 403, body: { error: 'invalid_grant' } };
      }
      if (now > attemptRec.leaseExpiresAt) {
        return { status: 409, body: { error: 'lease_expired' } };
      }
    }

    if (!permittedForJob(job) || (options.authPolicy?.canExtract && !options.authPolicy.canExtract(job.projectId, job.consumer))) {
      return { status: 403, body: { error: 'project_policy_denied' } };
    }

    const schemaErr = validateProposedChangesSchema(job.consumer, result.proposedChanges);
    if (schemaErr) {
      return { status: 400, body: { error: 'invalid_result_schema', detail: schemaErr } };
    }

    const receipt: JobReceipt = {
      model: memoryModel(result.model) ?? undefined,
      jobId: job.jobId,
      status: 'accepted',
      attempt: result.attempt,
      writerEpoch: job.writerEpoch,
      resultDigest: result.resultDigest,
      acceptedAt: now,
    };

    runTxWithTaskChange((markTaskChanged) => {
      store.insertResult(result, now);
      if (result.attempt > 0) {
        store.updateAttempt(job.jobId, result.attempt, {
          deliveryStage: 'accepted',
          resultDigest: result.resultDigest,
          ...(result.modelRequestId ? { modelRequestId: result.modelRequestId } : {}),
          updatedAt: now,
        });
      }
      if (hooks.applyProposedChangesInTx && (recordsMemory(job.consumer) ? permittedForJob(job) : permitted('memory', job.createdAt))) {
        hooks.applyProposedChangesInTx(store, job, result, now);
      }
      if (recordsMemory(job.consumer)) {
        store.recordTurnCoverage({
          spaceId: job.spaceId,
          sourceInstance: context.network.self.instanceId,
          sid: job.sid,
          turnId: job.settledTurnRange.from,
          inputRevision: job.inputRevision,
          consumer: job.consumer,
          recipeVersion: job.recipeVersion,
          jobId: job.jobId,
          coveredAt: now,
        });
        if (job.settledTurnRange.to !== job.settledTurnRange.from) {
          store.recordTurnCoverage({
            spaceId: job.spaceId,
            sourceInstance: context.network.self.instanceId,
            sid: job.sid,
            turnId: job.settledTurnRange.to,
            inputRevision: job.inputRevision,
            consumer: job.consumer,
            recipeVersion: job.recipeVersion,
            jobId: job.jobId,
            coveredAt: now,
          });
        }
        markTaskChanged();
      }
      store.updateJobState(job.jobId, {
        state: 'committed',
        expiresAt: null,
        nextRetry: null,
        receipt,
        updatedAt: now,
      });
    });

    if (job.batchId) {
      backfill.onBatchJobSettled(job);
    }

    await flushOutbox();
    return { status: 200, body: { ok: true, receipt } };
  };

  // -------------------------------------------------------------------------
  // Source Network Service (swarm.automation.source)
  // -------------------------------------------------------------------------

  const handleSourceProtocolRequest = async (request: Request, caller: Caller): Promise<Response> => {
    await ready;
    if (closed) return Response.json({ error: 'service_closed' }, { status: 503 });
    if (caller.principal.accountId !== context.network.self.accountId) {
      return Response.json({ error: 'forbidden_account' }, { status: 403 });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;
    const body = isRecord(await request.clone().json().catch(() => null))
      ? ((await request.json()) as Record<string, unknown>)
      : {};

    if (pathname === '/job/input') {
      const jobId = asString(body.jobId);
      const attempt = asNumber(body.attempt);
      const grant = asString(body.grant);
      const inputRevision = asString(body.inputRevision);
      if (!jobId || attempt === undefined || !grant || !inputRevision) {
        return Response.json({ error: 'validation_error' }, { status: 400 });
      }
      const now = clock();
      const job = store.getJobById(jobId);
      if (!job || job.state !== 'leased' || !permittedForJob(job)) {
        return Response.json({ error: 'job_unavailable' }, { status: 409 });
      }
      if (job.inputRevision !== inputRevision) {
        return Response.json({ error: 'input_revision_mismatch' }, { status: 409 });
      }
      if (now > job.inputRef.expiresAt) {
        return Response.json({ error: 'input_ref_expired' }, { status: 403 });
      }
      const attemptRec = store.getAttempt(jobId, attempt);
      if (!attemptRec || attemptRec.cancelled || attemptRec.workerInstanceId !== caller.principal.instanceId) {
        return Response.json({ error: 'attempt_revoked' }, { status: 403 });
      }
      if (hashGrant(grant) !== attemptRec.grantTokenHash || now > attemptRec.leaseExpiresAt) {
        return Response.json({ error: 'grant_expired_or_invalid' }, { status: 403 });
      }
      const isRemoteWorker = caller.principal.instanceId !== context.network.self.instanceId;
      if (isRemoteWorker && options.authPolicy?.canLeaveDevice && !options.authPolicy.canLeaveDevice(job.projectId)) {
        return Response.json({ error: 'project_cannot_leave_device' }, { status: 403 });
      }
      if (!options.sourceData) {
        return Response.json({ error: 'source_data_unavailable' }, { status: 503 });
      }
      const fragment = await options.sourceData.readInputFragment(job.inputRef, job.settledTurnRange, inputRevision);
      if (!permittedForJob(job)) return Response.json({ error: 'memory_disabled' }, { status: 403 });
      if (!fragment) {
        return Response.json({ error: 'input_not_found' }, { status: 404 });
      }
      store.updateAttempt(jobId, attempt, { deliveryStage: 'input_fetched', updatedAt: now });
      if (recordsMemory(job.consumer)) emitTaskChange();
      const model = recordsMemory(job.consumer) ? selectedModel(context) : null;
      return Response.json({ fragment, ...(model ? { model } : {}) });
    }

    if (pathname === '/job/renew') {
      const jobId = asString(body.jobId);
      const attempt = asNumber(body.attempt);
      const reqEpoch = asNumber(body.writerEpoch);
      const grant = asString(body.grant);
      const modelRequestId = asString(body.modelRequestId);
      if (!jobId || attempt === undefined || reqEpoch === undefined || !grant) {
        return Response.json({ error: 'validation_error' }, { status: 400 });
      }
      const now = clock();
      const job = store.getJobById(jobId);
      if (!job || job.state !== 'leased' || job.writerEpoch !== reqEpoch || job.attempt !== attempt || !permittedForJob(job)) {
        return Response.json({ error: 'attempt_not_active', cancelled: true }, { status: 409 });
      }
      const attemptRec = store.getAttempt(jobId, attempt);
      if (!attemptRec || attemptRec.cancelled || attemptRec.workerInstanceId !== caller.principal.instanceId) {
        return Response.json({ error: 'attempt_cancelled', cancelled: true }, { status: 409 });
      }
      if (hashGrant(grant) !== attemptRec.grantTokenHash || now > attemptRec.leaseExpiresAt) {
        return Response.json({ error: 'lease_expired', cancelled: true }, { status: 409 });
      }
      // Source clock strictly determines the new expiry
      const newExpiresAt = now + leaseTtlMs;
      runTxWithTaskChange((markTaskChanged) => {
        store.updateAttempt(jobId, attempt, {
          leaseExpiresAt: newExpiresAt,
          ...(modelRequestId ? { modelRequestId, deliveryStage: 'model_dispatched' as DeliveryStage } : {}),
          updatedAt: now,
        });
        store.updateJobState(jobId, { state: 'leased', expiresAt: newExpiresAt, updatedAt: now });
        if (modelRequestId && recordsMemory(job.consumer)) markTaskChanged();
      });
      return Response.json({ ok: true, expiresAt: newExpiresAt, cancelled: false });
    }

    if (pathname === '/job/submit') {
      const grant = asString(body.grant) ?? null;
      const result = body.result as JobResultPayload | undefined;
      if (!result || !asString(result.jobId) || !asString(result.resultDigest)) {
        return Response.json({ error: 'validation_error' }, { status: 400 });
      }
      const outcome = await commitJobResultOnSource(result, caller.principal.instanceId, grant, false);
      return Response.json(outcome.body, { status: outcome.status });
    }

    if (pathname === '/job/receipt' || pathname === '/source/receipt') {
      const jobId = asString(body.jobId);
      if (!jobId) return Response.json({ error: 'validation_error' }, { status: 400 });
      const receipt = buildSourceReceipt(jobId);
      return Response.json(receipt);
    }

    return Response.json({ error: 'unknown_operation' }, { status: 404 });
  };

  const buildSourceReceipt = (jobId: string): JobReceipt => {
    const job = store.getJobById(jobId);
    if (!job) {
      return { jobId, status: 'not_started', attempt: 0, writerEpoch };
    }
    const existingResult = store.getResult(jobId);
    if (existingResult) {
      return {
        jobId,
        status: 'accepted',
        attempt: existingResult.attempt,
        writerEpoch: existingResult.writerEpoch,
        resultDigest: existingResult.resultDigest,
        acceptedAt: existingResult.acceptedAt,
      };
    }
    if (job.state === 'leased') {
      return { jobId, status: 'running', attempt: job.attempt, writerEpoch: job.writerEpoch };
    }
    if (job.state === 'cancelled' || job.state === 'superseded') {
      return { jobId, status: 'rejected', attempt: job.attempt, writerEpoch: job.writerEpoch, reason: job.state };
    }
    if (job.state === 'needs_review') {
      return { jobId, status: 'unknown', attempt: job.attempt, writerEpoch: job.writerEpoch, reason: 'needs_review' };
    }
    return { jobId, status: 'not_started', attempt: job.attempt, writerEpoch: job.writerEpoch };
  };

  // -------------------------------------------------------------------------
  // Worker Network Service (swarm.automation.worker)
  // -------------------------------------------------------------------------

  const findSourceOffer = (sourceInstanceId: string): Offer | null => {
    const offers = context.network.list(SERVICE_SOURCE);
    return offers.find((o) => o.instanceId === sourceInstanceId) ?? null;
  };

  const submitWorkerResultToSource = async (
    sourceInstanceId: string,
    grant: string,
    result: JobResultPayload,
  ): Promise<'accepted' | 'rejected' | 'disconnected'> => {
    const sourceOffer = findSourceOffer(sourceInstanceId);
    if (!sourceOffer) {
      workerDisconnectedSources.add(sourceInstanceId);
      return 'disconnected';
    }
    try {
      const res = await context.network.request(
        [sourceOffer],
        new Request('http://swarm.local/job/submit', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ grant, result }),
        }),
      );
      if (res.status >= 200 && res.status < 300) {
        workerDisconnectedSources.delete(sourceInstanceId);
        store.upsertWorkerAttempt({
          jobId: result.jobId,
          attempt: result.attempt,
          sourceInstanceId,
          writerEpoch: result.writerEpoch,
          grantToken: grant,
          state: 'accepted',
          resultJson: JSON.stringify(result),
          resultDigest: result.resultDigest,
          updatedAt: clock(),
        });
        return 'accepted';
      }
      if (res.status >= 500) {
        workerDisconnectedSources.add(sourceInstanceId);
        return 'disconnected';
      }
      store.upsertWorkerAttempt({
        jobId: result.jobId,
        attempt: result.attempt,
        sourceInstanceId,
        writerEpoch: result.writerEpoch,
        grantToken: grant,
        state: 'rejected',
        resultJson: JSON.stringify(result),
        resultDigest: result.resultDigest,
        updatedAt: clock(),
      });
      return 'rejected';
    } catch {
      workerDisconnectedSources.add(sourceInstanceId);
      return 'disconnected';
    }
  };

  const executeAssignedJobOnWorker = async (params: {
    jobId: string;
    writerEpoch: number;
    attempt: number;
    consumer: ConsumerKind;
    recipeVersion: string;
    grant: string;
    inputRef: InputRef;
    expectedEntityVersions: Record<string, number>;
    sourceInstanceId: string;
  }): Promise<Response> => {
    const { jobId, writerEpoch: reqEpoch, attempt, consumer, recipeVersion, grant, inputRef, expectedEntityVersions, sourceInstanceId } =
      params;
    const dedupKey = `${jobId}:${attempt}`;
    const existing = store.getWorkerAttempt(jobId, attempt);
    if (!permitted(consumer)) return Response.json({ error: 'memory_disabled' }, { status: 403 });
    if (existing) {
      if (existing.state === 'computed' && existing.resultJson) {
        const parsed = parseJsonSafe<JobResultPayload>(existing.resultJson);
        if (parsed) {
          await submitWorkerResultToSource(sourceInstanceId, grant, parsed);
        }
      }
      return Response.json({
        accepted: true,
        deduplicated: true,
        stage: existing.state,
        resultDigest: existing.resultDigest,
        modelRequestId: existing.modelRequestId,
      });
    }

    if (workerDisconnectedSources.has(sourceInstanceId) && !findSourceOffer(sourceInstanceId)) {
      return Response.json({ error: 'source_disconnected_no_new_calls' }, { status: 503 });
    }

    if (activeWorkerSlots >= workerMaxConcurrency) {
      return Response.json({ error: 'worker_busy' }, { status: 503 });
    }

    if (!options.invokeModel) {
      return Response.json({ error: 'model_invoker_not_configured' }, { status: 501 });
    }

    const sourceOffer = findSourceOffer(sourceInstanceId);
    if (!sourceOffer) {
      return Response.json({ error: 'source_unreachable' }, { status: 503 });
    }

    const abortController = new AbortController();
    activeWorkerSlots += 1;
    activeWorkerAborts.set(dedupKey, abortController);
    if (recordsMemory(consumer)) memoryWorkers.add(abortController);

    store.upsertWorkerAttempt({
      jobId,
      attempt,
      sourceInstanceId,
      writerEpoch: reqEpoch,
      grantToken: grant,
      state: 'running',
      updatedAt: clock(),
    });

    try {
      // 1. Fetch restricted input fragment from source
      const inputRes = await context.network.request(
        [sourceOffer],
        new Request('http://swarm.local/job/input', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jobId,
            attempt,
            grant,
            inputRevision: inputRef.inputRevision,
          }),
          signal: abortController.signal,
        }),
      );
      if (!inputRes.ok) {
        store.upsertWorkerAttempt({
          jobId,
          attempt,
          sourceInstanceId,
          writerEpoch: reqEpoch,
          grantToken: grant,
          state: 'rejected',
          updatedAt: clock(),
        });
        return Response.json({ error: 'input_fetch_failed', status: inputRes.status }, { status: inputRes.status });
      }
      const { fragment, model } = (await inputRes.json()) as { fragment: InputFragment; model?: unknown };
      const requestedModel = model === undefined ? null : memoryModel(model);
      if (model !== undefined && !requestedModel) return Response.json({ error: 'invalid_model' }, { status: 400 });

      // 2. Renew lease before invoking model (source clock controls expiry)
      const renewRes = await context.network.request(
        [sourceOffer],
        new Request('http://swarm.local/job/renew', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jobId,
            writerEpoch: reqEpoch,
            attempt,
            grant,
          }),
          signal: abortController.signal,
        }),
      );
      if (!renewRes.ok) {
        store.upsertWorkerAttempt({
          jobId,
          attempt,
          sourceInstanceId,
          writerEpoch: reqEpoch,
          grantToken: grant,
          state: 'cancelled',
          updatedAt: clock(),
        });
        return Response.json({ error: 'lease_renew_denied' }, { status: 409 });
      }

      if (abortController.signal.aborted) {
        return Response.json({ error: 'cancelled' }, { status: 409 });
      }

      // 3. Invoke model (no fixed generation deadline; respects abort signal only)
      const modelOutput = await options.invokeModel({
        ...(requestedModel ? { model: requestedModel } : {}),
        jobId,
        attempt,
        consumer,
        recipeVersion,
        input: fragment,
        expectedEntityVersions,
        signal: abortController.signal,
      });

      const resultDigest = modelOutput.resultDigest ?? stableHash(modelOutput.proposedChanges);
      const result: JobResultPayload = {
        jobId,
        writerEpoch: reqEpoch,
        attempt,
        inputRevision: inputRef.inputRevision,
        expectedEntityVersions,
        resultDigest,
        proposedChanges: modelOutput.proposedChanges,
        model: modelOutput.model,
        ...(modelOutput.modelRequestId ? { modelRequestId: modelOutput.modelRequestId } : {}),
        ...(modelOutput.externalEffect ? { externalEffect: modelOutput.externalEffect } : {}),
      };

      // Stage computed result durably before submitting so source disconnect does not lose work
      store.upsertWorkerAttempt({
        jobId,
        attempt,
        sourceInstanceId,
        writerEpoch: reqEpoch,
        grantToken: grant,
        state: 'computed',
        modelRequestId: modelOutput.modelRequestId,
        resultJson: JSON.stringify(result),
        resultDigest,
        updatedAt: clock(),
      });

      if (abortController.signal.aborted) {
        return Response.json({ accepted: true, stage: 'cancelled' }, { status: 409 });
      }

      // 4. Submit Result to source
      const submitOutcome = await submitWorkerResultToSource(sourceInstanceId, grant, result);
      return Response.json({
        accepted: true,
        stage: submitOutcome === 'accepted' ? 'accepted' : submitOutcome === 'disconnected' ? 'computed' : 'rejected',
        resultDigest,
        modelRequestId: modelOutput.modelRequestId,
      });
    } finally {
      activeWorkerSlots = Math.max(0, activeWorkerSlots - 1);
      activeWorkerAborts.delete(dedupKey);
      memoryWorkers.delete(abortController);
      if (!closed && options.autoDispatch && activeWorkerSlots < workerMaxConcurrency) {
        scheduleSlotDrain();
      }
    }
  };

  const handleWorkerProtocolRequest = async (request: Request, caller: Caller): Promise<Response> => {
    await ready;
    if (closed) return Response.json({ error: 'service_closed' }, { status: 503 });
    if (caller.principal.accountId !== context.network.self.accountId) {
      return Response.json({ error: 'forbidden_account' }, { status: 403 });
    }

    const url = new URL(request.url);
    const body = isRecord(await request.clone().json().catch(() => null))
      ? ((await request.json()) as Record<string, unknown>)
      : {};

    if (url.pathname === '/job/assign') {
      const jobId = asString(body.jobId);
      const reqEpoch = asNumber(body.writerEpoch);
      const attempt = asNumber(body.attempt);
      const grant = asString(body.grant);
      const consumer = asString(body.consumer) as ConsumerKind | undefined;
      const recipeVersion = asString(body.recipeVersion) ?? DEFAULT_RECIPE_VERSION;
      const inputRef = body.inputRef as InputRef | undefined;
      const expectedEntityVersions = isRecord(body.expectedEntityVersions)
        ? (body.expectedEntityVersions as Record<string, number>)
        : {};
      if (!jobId || reqEpoch === undefined || attempt === undefined || !grant || !consumer || !inputRef) {
        return Response.json({ error: 'validation_error' }, { status: 400 });
      }
      return executeAssignedJobOnWorker({
        jobId,
        writerEpoch: reqEpoch,
        attempt,
        consumer,
        recipeVersion,
        grant,
        inputRef,
        expectedEntityVersions,
        sourceInstanceId: caller.principal.instanceId,
      });
    }

    if (url.pathname === '/job/cancel') {
      const jobId = asString(body.jobId);
      const attempt = asNumber(body.attempt);
      if (!jobId || attempt === undefined) {
        return Response.json({ error: 'validation_error' }, { status: 400 });
      }
      const dedupKey = `${jobId}:${attempt}`;
      activeWorkerAborts.get(dedupKey)?.abort();
      const existing = store.getWorkerAttempt(jobId, attempt);
      if (existing) {
        store.upsertWorkerAttempt({
          ...existing,
          state: 'cancelled',
          updatedAt: clock(),
        });
      }
      return Response.json({ ok: true, cancelled: true });
    }

    if (url.pathname === '/job/receipt' || url.pathname === '/worker/receipt') {
      const jobId = asString(body.jobId);
      const attempt = asNumber(body.attempt);
      if (!jobId || attempt === undefined) {
        return Response.json({ error: 'validation_error' }, { status: 400 });
      }
      const existing = store.getWorkerAttempt(jobId, attempt);
      if (!existing) {
        return Response.json({ jobId, status: 'not_started', attempt });
      }
      const statusMap: Record<typeof existing.state, ReceiptStatus> = {
        running: 'running',
        computed: 'running',
        submitted: 'running',
        accepted: 'accepted',
        rejected: 'rejected',
        cancelled: 'rejected',
        needs_review: 'unknown',
      };
      return Response.json({
        jobId,
        status: statusMap[existing.state],
        attempt,
        resultDigest: existing.resultDigest,
        modelRequestId: existing.modelRequestId,
      });
    }

    return Response.json({ error: 'unknown_operation' }, { status: 404 });
  };

  /** Unified handler published under the single YN/permissions.ts allowed service name `'worker'`. */
  const handleUnifiedServiceRequest = async (request: Request, caller: Caller): Promise<Response> => {
    const pathname = new URL(request.url).pathname;
    if (pathname === '/schedule/trigger' || pathname === '/schedule/receipt') {
      return handleScheduleProtocolRequest(request, caller);
    }
    if (
      pathname === '/job/input' ||
      pathname === '/job/renew' ||
      pathname === '/job/submit' ||
      pathname === '/source/receipt'
    ) {
      return handleSourceProtocolRequest(request, caller);
    }
    if (pathname === '/job/assign' || pathname === '/job/cancel' || pathname === '/worker/receipt') {
      if (!workerEnabled) {
        return Response.json({ error: 'worker_disabled' }, { status: 403 });
      }
      return handleWorkerProtocolRequest(request, caller);
    }
    if (pathname === '/job/receipt') {
      const parsed = isRecord(await request.clone().json().catch(() => null))
        ? ((await request.clone().json()) as Record<string, unknown>)
        : {};
      if (asNumber(parsed.attempt) !== undefined && workerEnabled) {
        return handleWorkerProtocolRequest(request, caller);
      }
      return handleSourceProtocolRequest(request, caller);
    }
    return Response.json({ error: 'unknown_operation' }, { status: 404 });
  };

  // -------------------------------------------------------------------------
  // Dispatching, cancelling, and fault recovery
  // -------------------------------------------------------------------------

  const selectEligibleWorker = (job: JobRecord): Offer | null => {
    const now = clock();
    const canLeave =
      options.authPolicy?.canLeaveDevice ? options.authPolicy.canLeaveDevice(job.projectId) : true;
    const offers = context.network.list(SERVICE_WORKER).filter((offer) => {
      if (offer.expiresAt <= now) return false;
      if (!canLeave && offer.instanceId !== context.network.self.instanceId) return false;
      const meta = offer.metadata;
      if (meta.acceptsJobs === false) return false;
      const supported = Array.isArray(meta.consumers) ? (meta.consumers as string[]) : [];
      if (supported.length > 0 && !supported.includes(job.consumer)) return false;
      const recipes = isRecord(meta.recipeVersions) ? meta.recipeVersions : {};
      const supportedVersions = recipes[job.consumer];
      if (Array.isArray(supportedVersions) && !supportedVersions.includes(job.recipeVersion)) {
        return false;
      }
      const slots = asNumber(meta.availableSlots);
      if (slots !== undefined && slots <= 0) return false;
      if (offer.instanceId === context.network.self.instanceId && activeWorkerSlots >= workerMaxConcurrency) {
        return false;
      }
      return true;
    });

    if (offers.length === 0) return null;
    // Prefer local instance first to avoid unnecessary transcript transport
    const localOffer = offers.find((o) => o.instanceId === context.network.self.instanceId);
    return localOffer ?? offers[0]!;
  };

  const notifyWorkerCancel = async (workerInstanceId: string, jobId: string, attempt: number): Promise<void> => {
    const offer = context.network.list(SERVICE_WORKER).find((o) => o.instanceId === workerInstanceId);
    if (!offer) return;
    try {
      await context.network.request(
        [offer],
        new Request('http://swarm.local/job/cancel', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jobId, attempt }),
        }),
      );
    } catch {
      // Source already invalidated attempt in SQLite; late submit will be rejected
    }
  };

  const dispatchSingleJob = async (job: JobRecord): Promise<boolean> => {
    if (job.batchId) {
      if (!permittedForJob(job)) {
        runTxWithTaskChange((markTaskChanged) => {
          store.updateJobState(job.jobId, { state: 'cancelled', updatedAt: clock() });
          if (recordsMemory(job.consumer)) markTaskChanged();
        });
        backfill.onBatchJobSettled(job);
        return false;
      }
      if (!backfill.isBatchRunnable(job.batchId)) {
        // Paused or waiting batch: keep pending job intact for checkpoint resume
        return false;
      }
    } else if (!permitted(job.consumer, job.createdAt)) {
      runTxWithTaskChange((markTaskChanged) => {
        store.updateJobState(job.jobId, { state: 'cancelled', updatedAt: clock() });
        if (recordsMemory(job.consumer)) markTaskChanged();
      });
      return false;
    }
    const target = selectEligibleWorker(job);
    if (!target) return false;

    const now = clock();
    const nextAttempt = job.attempt + 1;
    if (options.existingTaskDedup?.hasDelegationLaunchKey) {
      const launchKey = `swarm_auto:${job.jobId}:attempt:${nextAttempt}`;
      if (await options.existingTaskDedup.hasDelegationLaunchKey(launchKey)) {
        return false;
      }
    }

    let claimToken: string | undefined;
    if (job.dispatchMode === 'exclusive-queue') {
      const claimSvc = options.worker?.exclusiveClaimService;
      if (!claimSvc) return false;
      const claim = await claimSvc.claim(job.jobId, target.instanceId, leaseTtlMs);
      if (!claim.granted) return false;
      claimToken = claim.token;
    }

    const grant = `gr_${crypto.randomUUID()}`;
    const grantHash = hashGrant(grant);
    const leaseExpiresAt = now + leaseTtlMs;

    // Atomically select unique active attempt before sending job.assign
    const leased = runTxWithTaskChange((markTaskChanged) => {
      const fresh = store.getJobById(job.jobId);
      if (!fresh || fresh.state !== 'pending') return false;
      store.insertAttempt({
        jobId: fresh.jobId,
        attempt: nextAttempt,
        workerInstanceId: target.instanceId,
        workerDeviceId: target.deviceId,
        grantTokenHash: grantHash,
        leaseExpiresAt,
        cancelled: false,
        deliveryStage: 'assigned',
        createdAt: now,
        updatedAt: now,
      });
      store.updateJobState(fresh.jobId, {
        state: 'leased',
        attempt: nextAttempt,
        worker: target.instanceId,
        expiresAt: leaseExpiresAt,
        nextRetry: null,
        updatedAt: now,
      });
      if (recordsMemory(fresh.consumer)) markTaskChanged();
      return true;
    });

    if (!leased) {
      if (claimToken && options.worker?.exclusiveClaimService) {
        await options.worker.exclusiveClaimService.release(job.jobId, claimToken).catch(() => undefined);
      }
      return false;
    }

    try {
      const res = await context.network.request(
        [target],
        new Request('http://swarm.local/job/assign', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jobId: job.jobId,
            writerEpoch: job.writerEpoch,
            attempt: nextAttempt,
            consumer: job.consumer,
            recipeVersion: job.recipeVersion,
            grant,
            inputRef: job.inputRef,
            expectedEntityVersions: job.expectedEntityVersions,
            expiresAt: leaseExpiresAt,
          }),
        }),
      );
      if (res.ok) {
        if (closed) return true;
        const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (closed) return true;
        const modelRequestId = asString(payload.modelRequestId);
        const stage = asString(payload.stage) as DeliveryStage | undefined;
        if (modelRequestId || stage) {
          const curAttempt = store.getAttempt(job.jobId, nextAttempt);
          if (curAttempt && curAttempt.deliveryStage !== 'accepted') {
            store.updateAttempt(job.jobId, nextAttempt, {
              ...(modelRequestId ? { modelRequestId } : {}),
              ...(stage && stage !== 'accepted' ? { deliveryStage: stage } : {}),
              updatedAt: clock(),
            });
            if (stage && stage !== 'accepted' && stage !== curAttempt.deliveryStage && recordsMemory(job.consumer)) {
              emitTaskChange();
            }
          }
        }
        return true;
      }
      if (closed) return true;
      // Dispatch explicitly refused before execution -> safe retry_wait
      const afterNow = clock();
      runTxWithTaskChange((markTaskChanged) => {
        const fresh = store.getJobById(job.jobId);
        if (!fresh || fresh.state !== 'leased' || fresh.attempt !== nextAttempt) return;
        store.updateAttempt(job.jobId, nextAttempt, {
          cancelled: true,
          deliveryStage: 'rejected',
          updatedAt: afterNow,
        });
        const nextRetryCount = fresh.retryCount + 1;
        store.updateJobState(job.jobId, {
          state: nextRetryCount <= fresh.maxRetries ? 'retry_wait' : 'needs_review',
          expiresAt: null,
          nextRetry: nextRetryCount <= fresh.maxRetries ? afterNow + retryDelayMs : null,
          retryCount: nextRetryCount,
          updatedAt: afterNow,
        });
        if (recordsMemory(fresh.consumer)) markTaskChanged();
      });
      if (job.batchId) {
        backfill.onBatchJobSettled(job);
      }
      return true;
    } catch {
      // Transport failure during assign: leave leased until lease expiry & receipt probe
      return true;
    }
  };

  const dispatchPendingInternal = async (): Promise<number> => {
    if (closed) return 0;
    const pendingJobs = store.listPendingJobsPrioritized();
    const maxBatchPerPass = Math.max(1, workerMaxConcurrency);
    let count = 0;
    let batchCount = 0;
    for (const job of pendingJobs) {
      if (closed) break;
      if (job.batchId) {
        if (batchCount >= maxBatchPerPass) continue;
        if (!backfill.isBatchRunnable(job.batchId)) {
          if (!permittedForJob(job)) {
            runTxWithTaskChange((markTaskChanged) => {
              store.updateJobState(job.jobId, { state: 'cancelled', updatedAt: clock() });
              if (recordsMemory(job.consumer)) markTaskChanged();
            });
            backfill.onBatchJobSettled(job);
          }
          continue;
        }
      }
      if (await dispatchSingleJob(job)) {
        count += 1;
        if (job.batchId) batchCount += 1;
      }
    }
    return count;
  };

  const probeWorkerReceipt = async (
    workerInstanceId: string,
    jobId: string,
    attempt: number,
  ): Promise<{ status: ReceiptStatus; modelRequestId?: string }> => {
    const offer = context.network.list(SERVICE_WORKER).find((o) => o.instanceId === workerInstanceId);
    if (!offer) return { status: 'unknown' };
    try {
      const res = await context.network.request(
        [offer],
        new Request('http://swarm.local/job/receipt', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jobId, attempt }),
        }),
      );
      if (!res.ok) return { status: 'unknown' };
      const data = (await res.json()) as Record<string, unknown>;
      const st = asString(data.status) as ReceiptStatus | undefined;
      return {
        status: st ?? 'unknown',
        ...(asString(data.modelRequestId) ? { modelRequestId: asString(data.modelRequestId) } : {}),
      };
    } catch {
      return { status: 'unknown' };
    }
  };

  const reconcileAndRecoverInternal = async () => {
    const now = clock();
    let recoveredJobs = 0;
    let resubmittedWorkerResults = 0;
    let backfilledTurns = 0;

    // 1. Flush any pending replica outbox persisted before a crash
    const flushedOutbox = await flushOutbox();

    // 2. Worker-side: resubmit locally staged computed results whose source had disconnected
    const staged = store.listWorkerStagedResults();
    for (const entry of staged) {
      const parsed = parseJsonSafe<JobResultPayload>(entry.resultJson);
      if (!parsed) continue;
      const outcome = await submitWorkerResultToSource(entry.sourceInstanceId, entry.grantToken, parsed);
      if (outcome !== 'disconnected') {
        resubmittedWorkerResults += 1;
      }
    }

    // 3. Move due retry_wait jobs back to pending
    const retryWaitJobs = store.listJobs({ state: 'retry_wait' });
    runTxWithTaskChange((markTaskChanged) => {
      for (const job of retryWaitJobs) {
        if (job.nextRetry !== undefined && job.nextRetry <= now) {
          store.updateJobState(job.jobId, {
            state: 'pending',
            nextRetry: null,
            updatedAt: now,
          });
          if (recordsMemory(job.consumer)) markTaskChanged();
          recoveredJobs += 1;
        }
      }
    });

    // 4. Inspect expired leased jobs -> verify external/worker state before retry or needs_review
    const leasedJobs = store.listJobs({ state: 'leased' });
    for (const job of leasedJobs) {
      if (job.expiresAt === undefined || job.expiresAt > now) continue;
      const attemptRec = store.getAttempt(job.jobId, job.attempt);
      if (!attemptRec) continue;

      const workerProbe = await probeWorkerReceipt(attemptRec.workerInstanceId, job.jobId, job.attempt);
      const effectiveModelReqId = workerProbe.modelRequestId ?? attemptRec.modelRequestId;

      let externalStatus: 'not_started' | 'running' | 'completed' | 'failed' | 'unknown' =
        workerProbe.status === 'not_started'
          ? 'not_started'
          : workerProbe.status === 'rejected'
            ? 'failed'
            : 'unknown';

      let recoveredExternalResult: JobResultPayload | undefined;
      if (effectiveModelReqId && options.sourceData?.checkExternalCallStatus) {
        const ext = await options.sourceData.checkExternalCallStatus(effectiveModelReqId);
        externalStatus = ext.status;
        recoveredExternalResult = ext.result;
      }

      if (externalStatus === 'completed' && recoveredExternalResult) {
        await commitJobResultOnSource(recoveredExternalResult, attemptRec.workerInstanceId, null, true);
        recoveredJobs += 1;
        continue;
      }

      const safeToRetry =
        (externalStatus === 'not_started' || externalStatus === 'failed') &&
        attemptRec.deliveryStage !== 'model_dispatched' &&
        job.retryCount < job.maxRetries;

      runTxWithTaskChange((markTaskChanged) => {
        store.updateAttempt(job.jobId, job.attempt, {
          cancelled: true,
          deliveryStage: 'cancelled',
          updatedAt: now,
        });
        if (safeToRetry) {
          store.updateJobState(job.jobId, {
            state: 'retry_wait',
            expiresAt: null,
            nextRetry: now + retryDelayMs,
            retryCount: job.retryCount + 1,
            updatedAt: now,
          });
        } else {
          store.updateJobState(job.jobId, {
            state: 'needs_review',
            expiresAt: null,
            nextRetry: null,
            updatedAt: now,
          });
        }
        if (recordsMemory(job.consumer)) markTaskChanged();
      });
      if (job.batchId) {
        backfill.onBatchJobSettled(job);
      }
      recoveredJobs += 1;
    }

    // 5. Backfill settled turn gaps from sourceData
    if (options.sourceData) {
      const allTurns = await options.sourceData.listSettledTurns();
      const sorted = [...allTurns]
        .filter(
          (t) =>
            t.persisted &&
            !t.isAuxiliary &&
            !t.deleted &&
            !t.reverted &&
            (!t.origin || !IGNORED_ORIGINS.has(t.origin)),
        )
        .sort((a, b) => a.turnOrder - b.turnOrder);

      for (const turn of sorted) {
        const missingConsumers = consumers.filter((consumer) => {
          const existing = store.findCoveringJob(
            spaceId,
            turn.sid,
            consumer,
            recipeVersionFor(consumer),
            turn.turnOrder,
          );
          return !existing;
        });
        if (missingConsumers.length > 0) {
          const cursor = store.getCursor(context.network.self.instanceId, writerEpoch, missingConsumers[0]!);
          const created = enqueueSettledTurn(
            turn,
            context.network.self.instanceId,
            cursor?.lastEventSeq ?? 0,
            missingConsumers,
          );
          if (created.length > 0) backfilledTurns += 1;
        }
      }
    }

    // 6. Replay missed canonical events
    if (options.eventBus?.replaySince) {
      const cursors = store
        .listCursors()
        .filter((c) => c.sourceInstance === context.network.self.instanceId && c.writerEpoch === writerEpoch);
      const minSeq = cursors.length > 0 ? Math.min(...cursors.map((c) => c.lastEventSeq)) : 0;
      const replayed = await resolveMaybeEffect(options.eventBus.replaySince(minSeq, { limit: 500 }));
      for (const event of replayed) {
        await handleIngestEventInternal({
          seq: event.seq,
          id: event.id,
          type: event.type,
          timestamp: event.timestamp,
          instanceId: event.instanceId,
          directory: event.directory,
          sessionId: event.sessionId,
          targetHostId: event.targetHostId,
          properties: event.properties,
        });
      }
    }

    // 7. Recover persisted local historical backfill batches from checkpoints
    await backfill.recoverOnStart();

    return {
      recoveredJobs,
      flushedOutbox,
      resubmittedWorkerResults,
      backfilledTurns,
    };
  };

  // -------------------------------------------------------------------------
  // Scheduled trigger sole-authority coordination & read-only Folio sync
  // -------------------------------------------------------------------------

  const makeScheduleRunKey = (input: Pick<ScheduledTriggerInput, 'taskId' | 'scheduleRevision' | 'scheduledInstant'>) =>
    `${input.taskId}::${input.scheduleRevision}::${input.scheduledInstant}`;

  const resolveScheduleAuthority = (input: Pick<ScheduledTriggerInput, 'projectId' | 'taskId' | 'authorityInstanceId'>): string => {
    if (input.authorityInstanceId) return input.authorityInstanceId;
    const projectId = input.projectId ?? '';
    const def = store.getScheduleDefinition(projectId, input.taskId);
    if (def?.ownerInstanceId) return def.ownerInstanceId;
    // Also scan Replica for replicated definition before defaulting to self
    const rawDef = context.replica.get(scheduleScope, `def/${projectId}/${input.taskId}`);
    for (const raw of rawDef) {
      const env = parseJsonSafe<{ kind?: string; definition?: ScheduleDefinitionRecord }>(raw);
      if (env?.kind === 'definition' && env.definition?.ownerInstanceId) {
        store.upsertScheduleDefinition(env.definition);
        return env.definition.ownerInstanceId;
      }
    }
    return context.network.self.instanceId;
  };

  const ingestReplicatedSchedule = (keys: readonly string[]) => {
    for (const key of keys) {
      const vals = context.replica.get(scheduleScope, key);
      for (const raw of vals) {
        const parsed = parseJsonSafe<Record<string, unknown>>(raw);
        if (!parsed) continue;
        if (parsed.kind === 'definition' && isRecord(parsed.definition)) {
          const def = parsed.definition as unknown as ScheduleDefinitionRecord;
          if (def.taskId && def.ownerInstanceId) {
            store.upsertScheduleDefinition(def);
          }
          continue;
        }
        const rec = (parsed.kind === 'run' && isRecord(parsed.record)
          ? parsed.record
          : parsed) as unknown as ScheduledTriggerRecord;
        if (rec && rec.runKey && rec.status && rec.status !== 'unknown') {
          const local = store.getScheduledTrigger(rec.runKey);
          // Replicated authoritative runs overwrite local unknown or advance accepted -> completed/failed
          if (!local || local.status === 'unknown' || rec.updatedAt >= local.updatedAt) {
            store.upsertScheduledTrigger(rec);
          }
        }
      }
    }
  };

  const acceptScheduledOnAuthority = async (
    caller: Caller,
    input: ScheduledTriggerInput,
  ): Promise<ScheduledTriggerOutcome> => {
    if (
      options.authPolicy?.canAcceptScheduledTrigger &&
      !options.authPolicy.canAcceptScheduledTrigger(caller.principal, input.taskId)
    ) {
      throw new Error('forbidden_scheduled_trigger');
    }
    const runKey = makeScheduleRunKey(input);
    const existing = store.getScheduledTrigger(runKey);
    if (existing && existing.status !== 'unknown') {
      return { accepted: false, deduplicated: true, record: existing };
    }

    if (options.existingTaskDedup?.hasExistingScheduledRun) {
      const legacyHit = await options.existingTaskDedup.hasExistingScheduledRun(input);
      if (legacyHit.exists) {
        const now = clock();
        const record: ScheduledTriggerRecord = {
          runKey,
          taskId: input.taskId,
          scheduleRevision: input.scheduleRevision,
          scheduledInstant: input.scheduledInstant,
          acceptedByInstanceId: legacyHit.acceptedByInstanceId ?? context.network.self.instanceId,
          authorityInstanceId: context.network.self.instanceId,
          status: legacyHit.status ?? 'accepted',
          acceptedAt: now,
          updatedAt: now,
        };
        store.transaction(() => {
          store.upsertScheduledTrigger(record);
          store.enqueueOutbox(scheduleScope, `run/${runKey}`, JSON.stringify({ kind: 'run', record }), now);
        });
        await flushOutbox();
        return { accepted: false, deduplicated: true, record };
      }
    }

    const now = clock();
    const record: ScheduledTriggerRecord = {
      runKey,
      taskId: input.taskId,
      scheduleRevision: input.scheduleRevision,
      scheduledInstant: input.scheduledInstant,
      acceptedByInstanceId: context.network.self.instanceId,
      authorityInstanceId: context.network.self.instanceId,
      status: 'accepted',
      acceptedAt: now,
      updatedAt: now,
    };

    // Atomic SQLite PRIMARY KEY claim on the sole authority (never Folio locking)
    const inserted = store.transaction(() => {
      const ok = store.insertScheduledTrigger(record);
      if (ok) {
        store.enqueueOutbox(scheduleScope, `run/${runKey}`, JSON.stringify({ kind: 'run', record }), now);
      }
      return ok;
    });

    if (!inserted) {
      const winner = store.getScheduledTrigger(runKey) ?? record;
      return { accepted: false, deduplicated: true, record: winner };
    }

    await flushOutbox();
    return { accepted: true, deduplicated: false, record };
  };

  const buildLocalAuthorityReceipt = async (input: ScheduledTriggerInput): Promise<ScheduledRunReceipt> => {
    const runKey = makeScheduleRunKey(input);
    const local = store.getScheduledTrigger(runKey);
    if (local && local.status !== 'unknown') {
      return {
        runKey,
        status: local.status,
        acceptedByInstanceId: local.acceptedByInstanceId,
        authorityInstanceId: context.network.self.instanceId,
        record: local,
      };
    }
    if (options.existingTaskDedup?.hasExistingScheduledRun) {
      const legacy = await options.existingTaskDedup.hasExistingScheduledRun(input);
      if (legacy.exists) {
        return {
          runKey,
          status: legacy.status ?? 'accepted',
          acceptedByInstanceId: legacy.acceptedByInstanceId ?? context.network.self.instanceId,
          authorityInstanceId: context.network.self.instanceId,
        };
      }
    }
    return {
      runKey,
      status: 'not_started',
      authorityInstanceId: context.network.self.instanceId,
    };
  };

  const handleScheduleProtocolRequest = async (request: Request, caller: Caller): Promise<Response> => {
    await ready;
    if (closed) return Response.json({ error: 'service_closed' }, { status: 503 });
    if (caller.principal.accountId !== context.network.self.accountId) {
      return Response.json({ error: 'forbidden_account' }, { status: 403 });
    }
    const url = new URL(request.url);
    const body = isRecord(await request.clone().json().catch(() => null))
      ? ((await request.json()) as Record<string, unknown>)
      : {};
    const taskId = asString(body.taskId);
    const scheduleRevision = asString(body.scheduleRevision);
    const scheduledInstant = asString(body.scheduledInstant);
    const projectId = typeof body.projectId === 'string' ? body.projectId : undefined;
    const authorityInstanceId = asString(body.authorityInstanceId);
    if (!taskId || !scheduleRevision || !scheduledInstant) {
      return Response.json({ error: 'validation_error' }, { status: 400 });
    }
    const input: ScheduledTriggerInput = {
      taskId,
      scheduleRevision,
      scheduledInstant,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(authorityInstanceId ? { authorityInstanceId } : {}),
    };

    const expectedAuthority = resolveScheduleAuthority(input);
    if (expectedAuthority !== context.network.self.instanceId) {
      return Response.json(
        { error: 'wrong_authority', expectedAuthority },
        { status: 409 },
      );
    }

    if (url.pathname === '/schedule/trigger') {
      try {
        const outcome = await runSerialized(() => acceptScheduledOnAuthority(caller, input));
        // Execute authority callback OUTSIDE runSerialized so reportScheduledRunOutcome never deadlocks
        if (outcome.accepted && options.onAuthorityScheduledAccepted) {
          await Promise.resolve(options.onAuthorityScheduledAccepted(input)).catch(() => undefined);
        }
        return Response.json(outcome);
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'trigger_failed';
        return Response.json({ error: msg }, { status: msg.startsWith('forbidden') ? 403 : 400 });
      }
    }

    if (url.pathname === '/schedule/receipt') {
      const receipt = await buildLocalAuthorityReceipt(input);
      return Response.json(receipt);
    }

    return Response.json({ error: 'unknown_operation' }, { status: 404 });
  };

  // -------------------------------------------------------------------------
  // Initialization & subscriptions
  // -------------------------------------------------------------------------

  const ready = (async () => {
    store = await AutomationStore.open(dbPath);
    writerEpoch = store.ensureWriterEpoch(options.writerEpoch);

    // Sync any existing replicated scheduled trigger records
    for (const [key] of context.replica.scan(scheduleScope, '')) {
      ingestReplicatedSchedule([key]);
    }

    // Publish the single YN/permissions.ts allowed service `'worker'`.
    // Mobile nodes do NOT publish `'worker'` unless explicitly enabled.
    const shouldPublishService =
      options.worker?.isMobile === true ? options.worker?.enabled === true : true;
    if (shouldPublishService) {
      unpublishService = context.network.publish(
        SERVICE_WORKER,
        {
          spaceId,
          writerEpoch,
          role: workerEnabled ? 'both' : 'source',
          acceptsJobs: workerEnabled,
          consumers: workerEnabled ? [...workerSupportedConsumers] : [],
          recipeVersions: workerEnabled ? workerSupportedRecipes : {},
          resources: workerEnabled ? (options.worker?.resources ?? {}) : {},
          availableSlots: workerEnabled ? workerMaxConcurrency : 0,
          expiresAt: clock() + DEFAULT_OFFER_TTL_MS,
        },
        handleUnifiedServiceRequest,
      );
    }

    unsubscribeReplica = context.replica.subscribe((scope, keys) => {
      if (closed) return;
      if (scope === scheduleScope) {
        ingestReplicatedSchedule(keys);
      }
      if (scope === memoryScope) {
        if (!memoryPolicy(context).enabled) {
          for (const controller of memoryWorkers) controller.abort();
          void backfill.onMemoryPolicyDisabled();
        }
        return;
      }
      hooks.onReplicaUpdated?.(scope, keys);
    });

    if (options.eventBus?.onEvent) {
      unsubscribeBus = options.eventBus.onEvent((event) => {
        void runSerialized(() => handleIngestEventInternal(event));
      });
    }

    if (options.autoRecover !== false) {
      await runSerialized(() => reconcileAndRecoverInternal());
    }
  })();

  const ensureReady = async () => {
    await ready;
  };

  const backfill = createBackfillController({
    context,
    options,
    spaceId,
    consumers,
    recipeVersionFor,
    maxRetries,
    workerMaxConcurrency,
    clock,
    getStore: () => store,
    getWriterEpoch: () => writerEpoch,
    isClosed: () => closed,
    ensureReady,
    runSerialized,
    dispatchPendingInternal,
    cancelJobsForBatch,
    emitTaskChange,
  });

  const defaultKnowledge: KnowledgeServiceApi = {
    list: async () => ({ items: [], partial: false, missingPartitions: [] }),
    read: async () => ({ ok: false, status: 404, code: 'not_found', message: 'Not implemented yet' }),
    search: async () => ({ hits: [], count: 0, partial: false, missingPartitions: [] }),
    mutate: async () => ({ applied: false, revision: 0, rejectedReason: 'not_implemented' }),
    forget: async () => {
      throw new Error('not_implemented');
    },
    restore: async () => ({ ok: false, status: 501, code: 'not_implemented', message: 'Not implemented yet' }),
    invalidateSession: async () => ({
      invalidatedSummaries: 0,
      updatedMemories: 0,
      updatedMatters: 0,
      cancelledJobs: 0,
    }),
  };

  const knowledgeApi: KnowledgeServiceApi = hooks.createKnowledgeApi
    ? hooks.createKnowledgeApi({
        getStore: () => store,
        ensureReady,
        flushOutbox,
        cancelJobsForSessionSources: async (sid) => supersedeOrCancelSessionJobs(sid, 'cancelled'),
        scheduleScope,
      })
    : defaultKnowledge;

  const feature: AutomationFeature = {
    ready,
    spaceId,
    get writerEpoch() {
      return writerEpoch;
    },
    handle: async (request: Request, caller: Caller): Promise<Response> => {
      await ensureReady();
      if (hooks.createHttpHandler) {
        return hooks.createHttpHandler(feature)(request, caller);
      }
      return Response.json({ ok: true });
    },
    close: async () => {
      if (closed) return;
      closed = true;
      if (slotDrainTimer !== null) {
        clearTimeout(slotDrainTimer);
        slotDrainTimer = null;
      }
      if (taskChangeTimer !== null) {
        clearTimeout(taskChangeTimer);
        taskChangeTimer = null;
      }
      taskChangeListeners.clear();
      backfill.close();
      for (const controller of activeWorkerAborts.values()) {
        controller.abort();
      }
      activeWorkerAborts.clear();
      unsubscribeBus?.();
      unsubscribeReplica?.();
      unpublishService?.();
      await ready.catch(() => undefined);
      store?.close();
    },
    ingestEvent: async (event: AutomationEventInput) => {
      await ensureReady();
      await runSerialized(() => handleIngestEventInternal(event));
    },
    backfill: async (input: BackfillInput): Promise<readonly JobRecord[]> => {
      await ensureReady();
      return runSerialized(async () => {
        const mode = input.dispatchMode ?? options.worker?.dispatchMode ?? 'source';
        validateDispatchMode(mode, input.encryptedEnvelope);
        const now = clock();
        const created: JobRecord[] = [];
        runTxWithTaskChange((markTaskChanged) => {
          for (const consumer of input.consumers) {
            if (!permitted(consumer)) continue;
            const recipeVersion = recipeVersionFor(consumer);
            const key = buildJobKey({
              spaceId,
              sid: input.sid,
              settledTurnRange: input.turnRange,
              inputRevision: input.inputRevision,
              consumer,
              recipeVersion,
            });
            const existing = store.getJobByKey(key);
            if (existing) {
              created.push(existing);
              continue;
            }
            const job: JobRecord = {
              jobId: `job_${crypto.randomUUID()}`,
              key,
              spaceId,
              sid: input.sid,
              projectId: input.projectId,
              settledTurnRange: input.turnRange,
              inputRevision: input.inputRevision,
              consumer,
              recipeVersion,
              state: 'pending',
              writerEpoch,
              attempt: 0,
              inputRef: {
                refId: `iref_${crypto.randomUUID()}`,
                sid: input.sid,
                projectId: input.projectId,
                turnRange: input.turnRange,
                inputRevision: input.inputRevision,
                expiresAt: now + DEFAULT_INPUT_REF_TTL_MS,
                ...(input.encryptedEnvelope ? { encryptedEnvelope: input.encryptedEnvelope } : {}),
              },
              expectedEntityVersions: {},
              retryCount: 0,
              maxRetries,
              dispatchMode: mode,
              purpose: input.purpose,
              createdAt: now,
              updatedAt: now,
            };
            store.insertJob(job);
            created.push(job);
            if (recordsMemory(consumer)) markTaskChanged();
          }
        });
        return created;
      });
    },
    dispatchPending: async () => {
      await ensureReady();
      if (options.autoDispatch === false) {
        await backfill.advanceForManualDispatch();
      }
      return runSerialized(() => dispatchPendingInternal());
    },
    cancelJob: async (jobId: string, _reason?: string): Promise<JobRecord | null> => {
      await ensureReady();
      return runSerialized(async () => {
        const now = clock();
        const job = store.getJobById(jobId);
        if (!job) return null;
        if (job.state === 'committed' || job.state === 'cancelled') return job;

        const targetWorker = job.worker;
        const targetAttempt = job.attempt;
        // Source invalidates attempt in SQLite BEFORE notifying worker
        runTxWithTaskChange((markTaskChanged) => {
          if (targetAttempt > 0) {
            store.updateAttempt(jobId, targetAttempt, {
              cancelled: true,
              deliveryStage: 'cancelled',
              updatedAt: now,
            });
          }
          store.updateJobState(jobId, {
            state: 'cancelled',
            expiresAt: null,
            nextRetry: null,
            updatedAt: now,
          });
          if (recordsMemory(job.consumer)) markTaskChanged();
        });
        if (job.batchId) {
          backfill.onBatchJobSettled(job);
        }

        if (targetWorker && targetAttempt > 0) {
          await notifyWorkerCancel(targetWorker, jobId, targetAttempt);
        }
        return store.getJobById(jobId);
      });
    },
    resolveNeedsReview: async (jobId: string, resolution: NeedsReviewResolution): Promise<JobRecord | null> => {
      await ensureReady();
      return runSerialized(async () => {
        const job = store.getJobById(jobId);
        if (!job || job.state !== 'needs_review') return job;
        const now = clock();
        if (resolution.action === 'requeue') {
          runTxWithTaskChange((markTaskChanged) => {
            store.updateJobState(jobId, {
              state: 'pending',
              nextRetry: null,
              expiresAt: null,
              retryCount: 0,
              updatedAt: now,
            });
            if (recordsMemory(job.consumer)) markTaskChanged();
          });
          return store.getJobById(jobId);
        }
        if (resolution.action === 'commit' && resolution.result) {
          await commitJobResultOnSource(resolution.result, context.network.self.instanceId, null, true);
          return store.getJobById(jobId);
        }
        return job;
      });
    },
    reconcileAndRecover: async () => {
      await ensureReady();
      return runSerialized(() => reconcileAndRecoverInternal());
    },
    triggerScheduledRun: async (
      caller: Caller,
      input: ScheduledTriggerInput,
    ): Promise<ScheduledTriggerOutcome> => {
      await ensureReady();
      return runSerialized(async () => {
        const runKey = makeScheduleRunKey(input);
        const authority = resolveScheduleAuthority(input);

        // Read replicated status first (read-only cache; NEVER used for locking)
        ingestReplicatedSchedule([`run/${runKey}`, runKey]);
        const existing = store.getScheduledTrigger(runKey);
        if (existing) {
          if (existing.status === 'unknown') {
            // Delivery was previously unknown: NEVER resend automatically; caller must query receipt
            return {
              accepted: false,
              deduplicated: false,
              unknown: true,
              reason: 'pending_receipt_verification',
              record: existing,
            };
          }
          return { accepted: false, deduplicated: true, record: existing };
        }

        // Sole authority claims atomically in local SQLite
        if (authority === context.network.self.instanceId) {
          return acceptScheduledOnAuthority(caller, input);
        }

        // Non-authority peer MUST delegate exclusively to the sole authority; NEVER accept locally
        const authorityOffer = context.network
          .list(SERVICE_WORKER)
          .find((o) => o.instanceId === authority);
        const now = clock();
        const unknownPlaceholder: ScheduledTriggerRecord = {
          runKey,
          taskId: input.taskId,
          scheduleRevision: input.scheduleRevision,
          scheduledInstant: input.scheduledInstant,
          acceptedByInstanceId: '',
          authorityInstanceId: authority,
          status: 'unknown',
          acceptedAt: now,
          updatedAt: now,
        };

        if (!authorityOffer) {
          return {
            accepted: false,
            deduplicated: false,
            unknown: true,
            reason: 'authority_unreachable',
            record: unknownPlaceholder,
          };
        }

        try {
          const res = await context.network.request(
            [authorityOffer],
            new Request('http://swarm.local/schedule/trigger', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                taskId: input.taskId,
                scheduleRevision: input.scheduleRevision,
                scheduledInstant: input.scheduledInstant,
                ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
                authorityInstanceId: authority,
              }),
              signal: caller.signal,
            }),
          );
          if (res.ok) {
            const payload = (await res.json()) as ScheduledTriggerOutcome;
            if (payload.record?.runKey) {
              store.upsertScheduledTrigger(payload.record);
            }
            return payload;
          }
          if (res.status >= 500) {
            // Server error after dispatch: delivery outcome is unknown -> persist unknown guard, never resend
            store.upsertScheduledTrigger({ ...unknownPlaceholder, error: `http_${res.status}` });
            return {
              accepted: false,
              deduplicated: false,
              unknown: true,
              reason: 'delivery_unknown',
              record: { ...unknownPlaceholder, error: `http_${res.status}` },
            };
          }
          const errBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          return {
            accepted: false,
            deduplicated: false,
            unknown: false,
            reason: asString(errBody.error) ?? `http_${res.status}`,
            record: { ...unknownPlaceholder, status: 'failed', error: asString(errBody.error) ?? `http_${res.status}` },
          };
        } catch (error) {
          // Transport failed after/during request -> outcome is unknown; persist unknown barrier so retries never double-send
          const errMsg = error instanceof Error ? error.message : 'transport_error';
          const persistedUnknown: ScheduledTriggerRecord = { ...unknownPlaceholder, error: errMsg };
          store.upsertScheduledTrigger(persistedUnknown);
          return {
            accepted: false,
            deduplicated: false,
            unknown: true,
            reason: 'delivery_unknown',
            record: persistedUnknown,
          };
        }
      });
    },
    queryScheduledRunReceipt: async (input: ScheduledTriggerInput): Promise<ScheduledRunReceipt> => {
      await ensureReady();
      const runKey = makeScheduleRunKey(input);
      const authority = resolveScheduleAuthority(input);
      if (authority === context.network.self.instanceId) {
        return buildLocalAuthorityReceipt(input);
      }
      const authorityOffer = context.network
        .list(SERVICE_WORKER)
        .find((o) => o.instanceId === authority);
      if (!authorityOffer) {
        return {
          runKey,
          status: 'unknown',
          authorityInstanceId: authority,
          reason: 'authority_unreachable',
        };
      }
      try {
        const res = await context.network.request(
          [authorityOffer],
          new Request('http://swarm.local/schedule/receipt', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              taskId: input.taskId,
              scheduleRevision: input.scheduleRevision,
              scheduledInstant: input.scheduledInstant,
              ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
              authorityInstanceId: authority,
            }),
          }),
        );
        if (!res.ok) {
          return {
            runKey,
            status: 'unknown',
            authorityInstanceId: authority,
            reason: `http_${res.status}`,
          };
        }
        const receipt = (await res.json()) as ScheduledRunReceipt;
        if (receipt.record && receipt.status !== 'unknown' && receipt.status !== 'not_started') {
          store.upsertScheduledTrigger(receipt.record);
        } else if (receipt.status === 'not_started') {
          const local = store.getScheduledTrigger(runKey);
          if (local?.status === 'unknown') {
            store.deleteScheduledTrigger(runKey);
          }
        }
        return receipt;
      } catch {
        return {
          runKey,
          status: 'unknown',
          authorityInstanceId: authority,
          reason: 'authority_unreachable',
        };
      }
    },
    reportScheduledRunOutcome: async (input): Promise<ScheduledTriggerRecord | null> => {
      await ensureReady();
      return runSerialized(async () => {
        const runKey = makeScheduleRunKey(input);
        const existing = store.getScheduledTrigger(runKey);
        if (!existing) return null;
        const now = clock();
        const updated: ScheduledTriggerRecord = {
          ...existing,
          status: input.status,
          ...(input.result ? { result: input.result } : {}),
          ...(input.error ? { error: input.error } : {}),
          updatedAt: now,
        };
        store.transaction(() => {
          store.upsertScheduledTrigger(updated);
          store.enqueueOutbox(scheduleScope, `run/${runKey}`, JSON.stringify({ kind: 'run', record: updated }), now);
        });
        await flushOutbox();
        return updated;
      });
    },
    publishScheduleDefinition: async (def: ScheduleDefinitionRecord): Promise<void> => {
      await ensureReady();
      await runSerialized(async () => {
        const now = clock();
        store.transaction(() => {
          store.upsertScheduleDefinition(def);
          store.enqueueOutbox(
            scheduleScope,
            `def/${def.projectId}/${def.taskId}`,
            JSON.stringify({ kind: 'definition', definition: def }),
            now,
          );
        });
        await flushOutbox();
      });
    },
    getScheduleDefinition: async (projectId: string, taskId: string): Promise<ScheduleDefinitionRecord | null> => {
      await ensureReady();
      ingestReplicatedSchedule([`def/${projectId}/${taskId}`]);
      return store.getScheduleDefinition(projectId, taskId);
    },
    getJob: async (jobId: string) => {
      await ensureReady();
      return store.getJobById(jobId);
    },
    memoryRuns: async (caller, limit, offset) => {
      await ensureReady();
      const policy = options.authPolicy?.canAccessProject;
      const page = store.memoryRuns(limit, offset, policy ? id => policy(caller.principal, id, 'read') : undefined);
      const refs = new Map<string, string | undefined>();
      for (const run of page.items) {
        if (!refs.has(run.sid)) refs.set(run.sid, options.resolveKnowledgeSource?.(run.sid)?.catalogSid);
        run.catalogSid = refs.get(run.sid);
      }
      return page;
    },
    initializeKnowledge: (caller, input) => backfill.initializeKnowledge(caller, input),
    listBackfills: (caller) => backfill.listBackfills(caller),
    commandBackfill: (caller, id, action) => backfill.commandBackfill(caller, id, action),
    subscribeTaskChanges: (listener) => {
      if (closed) return () => {};
      taskChangeListeners.add(listener);
      return () => {
        taskChangeListeners.delete(listener);
      };
    },
    listJobs: async (filter?: JobListFilter) => {
      await ensureReady();
      return store.listJobs(filter);
    },
    getAttempts: async (jobId: string): Promise<readonly AttemptRecord[]> => {
      await ensureReady();
      return store.listAttempts(jobId);
    },
    getJobReceipt: async (jobId: string): Promise<JobReceipt> => {
      await ensureReady();
      return buildSourceReceipt(jobId);
    },
    getCursors: async (): Promise<readonly ConsumerCursorRecord[]> => {
      await ensureReady();
      return store.listCursors();
    },
    knowledge: knowledgeApi,
  };

  return feature;
}
