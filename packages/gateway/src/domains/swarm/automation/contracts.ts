import type { Effect } from 'effect';
import type { CanonicalEventBusService } from '../../../core/event-bus.ts';
import type { CanonicalEvent } from '../../../core/types.ts';

// ---------------------------------------------------------------------------
// Swarm shared contracts (structurally compatible with swarm/contracts.ts)
// ---------------------------------------------------------------------------

export type Identity = {
  issuerId: string;
  accountId: string;
  networkId: string;
  appId: string;
  deviceId: string;
  instanceId: string;
};

export type Offer = {
  id: string;
  service: string;
  instanceId: string;
  deviceId: string;
  revision: string;
  expiresAt: number;
  metadata: Record<string, unknown>;
};

export type Caller = {
  principal: Identity;
  signal: AbortSignal;
};

export type Handler = (request: Request, caller: Caller) => Promise<Response>;

export interface Network {
  self: Identity;
  list(service: string): readonly Offer[];
  publish(service: string, metadata: Record<string, unknown>, handler: Handler): () => void;
  request(eligible: readonly Offer[], request: Request): Promise<Response>;
}

export type Mutation = {
  key: string;
  value: string | null;
};

export interface Replica {
  get(scope: string, key: string): readonly (string | null)[];
  scan(scope: string, prefix: string): Iterable<[string, readonly (string | null)[]]>;
  write(scope: string, changes: readonly Mutation[]): Promise<void>;
  vector(scope: string): Record<string, number>;
  subscribe(listener: (scope: string, keys: readonly string[]) => void): () => void;
}

export type SwarmContext = {
  network: Network;
  replica: Replica;
  dataDir: string;
};

export type Feature = {
  handle: Handler;
  close(): void | Promise<void>;
};

// ---------------------------------------------------------------------------
// Y7 · Event Consumption, Job Dispatch, Worker Protocol & Recovery
// ---------------------------------------------------------------------------

export type ConsumerKind = 'summary' | 'matter' | 'memory' | 'suggestion' | 'notification';

export type SourceEventOrigin =
  | 'interactive'
  | 'catalog_sync'
  | 'history_import'
  | 'system_aux'
  | 'task_replay'
  | 'automation_job'
  | 'manual_backfill'
  | string;

export interface SourceEvent {
  readonly instance: string;
  readonly runtimeId: string;
  readonly sid: string;
  readonly projectId: string;
  readonly writerEpoch: number;
  readonly eventSeq: number;
  readonly turnId: string;
  readonly turnOrder?: number;
  readonly inputRevision: string;
  readonly cause: string;
  readonly origin: SourceEventOrigin;
}

export interface TurnRange {
  readonly from: string;
  readonly to: string;
  readonly fromOrder: number;
  readonly toOrder: number;
}

export interface JobKeyParts {
  readonly spaceId: string;
  readonly sid: string;
  readonly settledTurnRange: TurnRange;
  readonly inputRevision: string;
  readonly consumer: ConsumerKind;
  readonly recipeVersion: string;
}

export type JobState =
  | 'pending'
  | 'leased'
  | 'committed'
  | 'retry_wait'
  | 'needs_review'
  | 'cancelled'
  | 'superseded';

export type DispatchMode = 'source' | 'exclusive-queue';

export interface InputRef {
  readonly refId: string;
  readonly sid: string;
  readonly projectId: string;
  readonly turnRange: TurnRange;
  readonly inputRevision: string;
  readonly expiresAt: number;
  readonly encryptedEnvelope?: string;
}

export type ReceiptStatus = 'not_started' | 'running' | 'accepted' | 'rejected' | 'unknown';

export interface JobReceipt {
  readonly model?: MemoryModel;
  readonly jobId: string;
  readonly status: ReceiptStatus;
  readonly attempt: number;
  readonly writerEpoch: number;
  readonly resultDigest?: string;
  readonly acceptedAt?: number;
  readonly reason?: string;
}

export interface JobRecord {
  readonly jobId: string;
  readonly key: string;
  readonly spaceId: string;
  readonly sid: string;
  readonly projectId: string;
  readonly settledTurnRange: TurnRange;
  readonly inputRevision: string;
  readonly consumer: ConsumerKind;
  readonly recipeVersion: string;
  readonly state: JobState;
  readonly writerEpoch: number;
  readonly attempt: number;
  readonly worker?: string;
  readonly expiresAt?: number;
  readonly inputRef: InputRef;
  readonly expectedEntityVersions: Record<string, number>;
  readonly nextRetry?: number;
  readonly retryCount: number;
  readonly maxRetries: number;
  readonly dispatchMode: DispatchMode;
  readonly purpose?: string;
  readonly batchId?: string;
  readonly receipt?: JobReceipt;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type DeliveryStage =
  | 'assigned'
  | 'input_fetched'
  | 'model_dispatched'
  | 'computed'
  | 'submitted'
  | 'accepted'
  | 'rejected'
  | 'cancelled';

export interface AttemptRecord {
  readonly jobId: string;
  readonly attempt: number;
  readonly workerInstanceId: string;
  readonly workerDeviceId: string;
  readonly leaseExpiresAt: number;
  readonly cancelled: boolean;
  readonly modelRequestId?: string;
  readonly deliveryStage: DeliveryStage;
  readonly resultDigest?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ProposedMemoryChange {
  readonly id: string;
  readonly scope: 'account' | string;
  readonly agentKey?: string;
  readonly kind: string;
  readonly body: string;
  readonly sources: ReadonlyArray<MemorySourceRef>;
  readonly shared?: boolean;
  readonly expectedRevision?: number;
}

export interface ProposedMatterChange {
  readonly id: string;
  readonly projectId: string;
  readonly title?: string;
  readonly progress?: string;
  readonly status?: MatterStatus;
  readonly links?: ReadonlyArray<MatterLinkRef>;
  readonly expectedRevision?: number;
}

export interface ProposedSummaryChange {
  readonly id?: string;
  readonly sid: string;
  readonly projectId: string;
  readonly range: TurnRange;
  readonly conclusions: readonly string[];
  readonly remaining: readonly string[];
  readonly evidenceRefs: ReadonlyArray<SummaryEvidenceRef>;
}

export interface ProposedChanges {
  readonly memories?: ReadonlyArray<ProposedMemoryChange>;
  readonly matters?: ReadonlyArray<ProposedMatterChange>;
  readonly summary?: ProposedSummaryChange;
  readonly suggestion?: { readonly sid: string; readonly text: string };
  readonly notification?: { readonly title: string; readonly body: string; readonly sid?: string };
}

export interface JobResultPayload {
  readonly model?: MemoryModel;
  readonly jobId: string;
  readonly writerEpoch: number;
  readonly attempt: number;
  readonly inputRevision: string;
  readonly expectedEntityVersions: Record<string, number>;
  readonly resultDigest: string;
  readonly proposedChanges: ProposedChanges;
  readonly modelRequestId?: string;
  readonly externalEffect?: 'none' | 'paid_inference' | 'external_send' | 'file_write';
}

export interface ConsumerCursorRecord {
  readonly sourceInstance: string;
  readonly writerEpoch: number;
  readonly consumer: ConsumerKind;
  readonly lastEventSeq: number;
  readonly lastSettledTurnId?: string;
  readonly lastSettledTurnOrder: number;
  readonly updatedAt: number;
}

export interface ScheduledTriggerInput {
  readonly taskId: string;
  readonly scheduleRevision: string;
  readonly scheduledInstant: string;
  readonly projectId?: string;
  readonly authorityInstanceId?: string;
  readonly payload?: Record<string, unknown>;
}

export interface ScheduledTriggerRecord {
  readonly runKey: string;
  readonly taskId: string;
  readonly scheduleRevision: string;
  readonly scheduledInstant: string;
  readonly acceptedByInstanceId: string;
  readonly authorityInstanceId?: string;
  readonly status: 'accepted' | 'completed' | 'failed' | 'unknown';
  readonly result?: Record<string, unknown>;
  readonly error?: string;
  readonly acceptedAt: number;
  readonly updatedAt: number;
}

export interface ScheduledTriggerOutcome {
  readonly accepted: boolean;
  readonly deduplicated: boolean;
  readonly unknown?: boolean;
  readonly reason?: string;
  readonly record: ScheduledTriggerRecord;
}

export interface ScheduledRunReceipt {
  readonly runKey: string;
  readonly status: 'not_started' | 'accepted' | 'completed' | 'failed' | 'unknown';
  readonly acceptedByInstanceId?: string;
  readonly authorityInstanceId?: string;
  readonly record?: ScheduledTriggerRecord;
  readonly reason?: string;
}

export interface ScheduleDefinitionRecord {
  readonly projectId: string;
  readonly taskId: string;
  readonly ownerInstanceId: string;
  readonly scheduleRevision: string;
  readonly enabled: boolean;
  readonly name: string;
  readonly schedule: Record<string, unknown>;
  readonly updatedAt: number;
}

// ---------------------------------------------------------------------------
// Y8 · Shared Memory, Matter, Summary & Forgetting
// ---------------------------------------------------------------------------

export type KnowledgeEntityType = 'memory' | 'matter' | 'summary';
export type MutationOrigin = 'human' | 'auto';

export interface CatalogSourceRef { readonly catalogSid?: string; readonly catalogProjectId?: string }

export interface MemorySourceRef extends CatalogSourceRef {
  readonly sid: string;
  readonly messageId: string;
  readonly inputRevision: string;
}

export interface ConflictBranch {
  readonly branchId: string;
  readonly field: string;
  readonly value: string;
  readonly baseRevision: number;
  readonly origin: MutationOrigin;
  readonly operationId: string;
  readonly actor: string;
  readonly createdAt: number;
}

export interface MemoryRecord {
  readonly id: string;
  readonly scope: 'account' | string;
  readonly agentKey?: string;
  readonly kind: string;
  readonly body: string;
  readonly revision: number;
  readonly sources: ReadonlyArray<MemorySourceRef>;
  readonly forgottenRevision?: number;
  readonly forgottenAt?: number;
  readonly conflictBranches: ReadonlyArray<ConflictBranch>;
  readonly status: 'active' | 'forgotten' | 'invalidated';
  readonly updatedAt: number;
  readonly updatedBy: string;
  readonly lastOrigin: MutationOrigin;
}

export type MatterStatus = 'open' | 'in_progress' | 'blocked' | 'done' | 'archived';

export interface MatterLinkRef extends CatalogSourceRef {
  readonly sid: string;
  readonly turnId: string;
  readonly inputRevision?: string;
  readonly invalidated?: boolean;
}

export interface MatterHistoryEvent {
  readonly eventId: string;
  readonly revision: number;
  readonly at: number;
  readonly actor: string;
  readonly origin: MutationOrigin;
  readonly operationId: string;
  readonly changedFields: readonly string[];
  readonly status?: MatterStatus;
  readonly note?: string;
}

export interface MatterRecord {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly progress: string;
  readonly status: MatterStatus;
  readonly lockedFields: readonly string[];
  readonly links: ReadonlyArray<MatterLinkRef>;
  readonly revision: number;
  readonly historyRefs: ReadonlyArray<MatterHistoryEvent>;
  readonly conflictBranches: ReadonlyArray<ConflictBranch>;
  readonly updatedAt: number;
  readonly updatedBy: string;
  readonly lastOrigin: MutationOrigin;
}

export interface SummaryEvidenceRef extends CatalogSourceRef {
  readonly sid: string;
  readonly turnId: string;
  readonly messageId?: string;
}

export interface SummaryRecord {
  readonly id: string;
  readonly sid: string;
  readonly projectId: string;
  readonly range: TurnRange;
  readonly inputRevision: string;
  readonly recipeVersion: string;
  readonly conclusions: readonly string[];
  readonly remaining: readonly string[];
  readonly evidenceRefs: ReadonlyArray<SummaryEvidenceRef>;
  readonly status: 'active' | 'invalidated' | 'superseded';
  readonly jobId?: string;
  readonly revision: number;
  readonly updatedAt: number;
}

export interface KnowledgeIndexItem {
  readonly preview?: string;
  readonly remaining?: readonly string[];
  readonly entityType: KnowledgeEntityType;
  readonly id: string;
  readonly scope?: 'account' | string;
  readonly projectId?: string;
  readonly agentKey?: string;
  readonly kind?: string;
  readonly title?: string;
  readonly sid?: string;
  readonly range?: TurnRange;
  readonly status: string;
  readonly revision: number;
  readonly hasConflicts?: boolean;
  readonly lockedFields?: readonly string[];
  readonly sources?: ReadonlyArray<MemorySourceRef>;
  readonly links?: ReadonlyArray<MatterLinkRef>;
  readonly evidenceRefs?: ReadonlyArray<SummaryEvidenceRef>;
  readonly updatedAt: number;
}

export interface KnowledgeListFilter {
  readonly timeline?: { query: string; status: string; start: number; end: number; offset: number; limit: number; graph?: boolean };
  readonly entityTypes?: ReadonlyArray<KnowledgeEntityType>;
  readonly scope?: string;
  readonly projectId?: string;
  readonly agentKey?: string;
  readonly sid?: string;
  readonly jobId?: string;
  readonly includeInvalidated?: boolean;
}

export interface KnowledgeListResult {
  readonly total?: number;
  readonly projects?: readonly string[];
  readonly agents?: readonly string[];
  readonly items: ReadonlyArray<KnowledgeIndexItem>;
  readonly partial: boolean;
  readonly missingPartitions: readonly string[];
}

export interface KnowledgeSearchQuery extends KnowledgeListFilter {
  readonly query: string;
  readonly limit?: number;
}

export interface KnowledgeSearchHit {
  readonly entityType: KnowledgeEntityType;
  readonly id: string;
  readonly projectId?: string;
  readonly scope?: string;
  readonly agentKey?: string;
  readonly title?: string;
  readonly snippet: string;
  readonly revision: number;
  readonly evidenceRefs: ReadonlyArray<{ sid: string; turnId?: string; messageId?: string }>;
}

export interface KnowledgeSearchResult {
  readonly hits: ReadonlyArray<KnowledgeSearchHit>;
  readonly count: number;
  readonly partial: boolean;
  readonly missingPartitions: readonly string[];
}

export interface KnowledgeMutateInput {
  readonly entityType: KnowledgeEntityType;
  readonly id: string;
  readonly operationId: string;
  readonly expectedRevision: number;
  readonly origin: MutationOrigin;
  readonly patch: Record<string, unknown>;
}

export interface KnowledgeMutateOutcome {
  readonly applied: boolean;
  readonly deduplicated?: boolean;
  readonly conflicted?: boolean;
  readonly rejectedReason?: string;
  readonly revision: number;
  readonly conflictBranches?: ReadonlyArray<ConflictBranch>;
  readonly record?: MemoryRecord | MatterRecord | SummaryRecord;
}

export interface ForgetMemoryInput {
  readonly expectedRevision?: number;
  readonly id: string;
  readonly operationId: string;
  readonly reason?: string;
}

export interface ForgetMemoryReport {
  readonly id: string;
  readonly forgottenRevision: number;
  readonly localPurged: boolean;
  readonly conflictBranchesPurged: number;
  readonly searchCachePurged: boolean;
  readonly cancelledJobIds: readonly string[];
  readonly snapshotAndOfflineCleanup: {
    readonly status: 'scheduled_policy_sweep';
    readonly localIndexCleared: boolean;
    readonly offlineDevicesPending: number;
    readonly backupSnapshotsPending: boolean;
  };
}

export interface RestoreMemoryInput {
  readonly id: string;
  readonly operationId: string;
  readonly expectedForgottenRevision: number;
  readonly body: string;
  readonly kind?: string;
  readonly scope?: 'account' | string;
  readonly agentKey?: string;
  readonly sources?: ReadonlyArray<MemorySourceRef>;
}

export interface SessionInvalidationInput {
  readonly sid: string;
  readonly revertedAfterTurnOrder?: number;
  readonly deleted?: boolean;
  readonly tightenedScope?: boolean;
}

// ---------------------------------------------------------------------------
// Second-parameter Injected Dependencies (AutomationOptions)
// ---------------------------------------------------------------------------

export interface AutomationEventInput {
  readonly seq: number;
  readonly id?: string;
  readonly type: string;
  readonly timestamp?: number;
  readonly instanceId: string;
  readonly runtimeId?: string;
  readonly directory?: string;
  readonly sessionId?: string;
  readonly targetHostId?: string;
  readonly properties?: Record<string, unknown>;
}

export interface AutomationEventBus {
  readonly onEvent?: (listener: (event: AutomationEventInput) => void) => () => void;
  readonly replaySince?: (
    afterSeq: number,
    options?: { readonly limit?: number; readonly directory?: string; readonly sessionId?: string },
  ) => Promise<readonly AutomationEventInput[]> | Effect.Effect<ReadonlyArray<CanonicalEvent>, never>;
  readonly latestSeq?: () => Promise<number> | Effect.Effect<number, never>;
  readonly publish?: CanonicalEventBusService['publish'];
}

export interface SettledTurnSnapshot {
  readonly observedAt?: number;
  readonly sid: string;
  readonly projectId: string;
  readonly turnId: string;
  readonly turnOrder: number;
  readonly inputRevision: string;
  readonly persisted: boolean;
  readonly messageIds: readonly string[];
  readonly isAuxiliary?: boolean;
  readonly deleted?: boolean;
  readonly reverted?: boolean;
  readonly origin?: SourceEventOrigin;
}

export interface InputFragment {
  readonly sid: string;
  readonly inputRevision: string;
  readonly range: TurnRange;
  readonly excerpt: string;
  readonly messageIds: readonly string[];
  readonly metadata?: Record<string, unknown>;
}

export interface ExternalCallProbeResult {
  readonly status: 'not_started' | 'running' | 'completed' | 'failed' | 'unknown';
  readonly result?: JobResultPayload;
  readonly reason?: string;
}

export interface SourceSessionPageItem {
  readonly sid: string;
  readonly projectId: string;
  readonly updatedAt?: number;
  readonly createdAt?: number;
  readonly isAuxiliary?: boolean;
  readonly origin?: SourceEventOrigin;
}

export interface SourceSessionPage {
  readonly sessions: readonly SourceSessionPageItem[];
  readonly nextCursor: string | null;
  readonly truncated?: boolean;
}

export interface SourceTurnPage {
  readonly turns: readonly SettledTurnSnapshot[];
  readonly nextCursor: string | null;
  readonly truncated?: boolean;
}

export interface NativeSourceDataPort {
  getSettledTurnState(sid: string, turnId: string): Promise<SettledTurnSnapshot | null>;
  listSettledTurns(sid?: string): Promise<readonly SettledTurnSnapshot[]>;
  listSourceSessionsPage?(input: {
    readonly cursor?: string | null;
    readonly limit: number;
    readonly since?: number;
    readonly until?: number;
  }): Promise<SourceSessionPage>;
  listSessionTurnsPage?(input: {
    readonly sid: string;
    readonly cursor?: string | null;
    readonly limit: number;
    readonly since?: number;
    readonly until?: number;
  }): Promise<SourceTurnPage>;
  readInputFragment(
    inputRef: InputRef,
    range: TurnRange,
    inputRevision: string,
  ): Promise<InputFragment | null>;
  checkExternalCallStatus?(modelRequestId: string): Promise<ExternalCallProbeResult>;
  verifyProjectExists?(projectId: string): Promise<boolean>;
}

export type MemoryModel = { providerID: string; modelID: string };
export type MemoryBackfillDays = 0 | 7 | 30 | 90 | 180 | 'all';
export type MemoryBackfillAction = 'pause' | 'resume' | 'cancel';
export type MemoryBackfillState = 'running' | 'waiting' | 'completed' | 'paused' | 'failed' | 'cancelled';

export interface InitializeKnowledgeInput {
  readonly days: MemoryBackfillDays;
  readonly selected: MemoryModel | null;
  readonly requestId: string;
}

export interface MemoryBackfillBatch {
  readonly id: string;
  readonly revision: number;
  readonly days: number | 'all';
  readonly state: MemoryBackfillState;
  readonly completed: number;
  readonly total?: number;
  readonly updatedAt: number;
  readonly modelID?: string;
}

export type MemoryRun = Pick<JobRecord, 'jobId' | 'consumer' | 'state' | 'createdAt' | 'updatedAt' | 'attempt' | 'retryCount' | 'projectId' | 'sid'> & {
  stage?: DeliveryStage; catalogSid?: string; providerID?: string; modelID?: string;
};

export interface ModelInvokeRequest {
  readonly model?: MemoryModel;
  readonly jobId: string;
  readonly attempt: number;
  readonly consumer: ConsumerKind;
  readonly recipeVersion: string;
  readonly input: InputFragment;
  readonly expectedEntityVersions: Record<string, number>;
  readonly signal: AbortSignal;
}

export interface ModelInvokeResponse {
  readonly model?: MemoryModel;
  readonly modelRequestId?: string;
  readonly proposedChanges: ProposedChanges;
  readonly resultDigest?: string;
  readonly externalEffect?: 'none' | 'paid_inference' | 'external_send' | 'file_write';
}

export type ModelInvoker = (request: ModelInvokeRequest) => Promise<ModelInvokeResponse>;

export interface AutomationAuthPolicy {
  canAccessProject?(principal: Identity, projectId: string, op: 'list' | 'read' | 'mutate' | 'search'): boolean;
  canAccessAgent?(principal: Identity, scope: string, agentKey: string | undefined, op: 'list' | 'read' | 'mutate' | 'search'): boolean;
  canExtract?(projectId: string, consumer: ConsumerKind): boolean;
  canLeaveDevice?(projectId: string): boolean;
  canHost?(projectId: string): boolean;
  isLockedFieldAuthorized?(principal: Identity, matterId: string, field: string): boolean;
  canRestoreForgotten?(principal: Identity, memoryId: string): boolean;
  canAcceptScheduledTrigger?(principal: Identity, taskId: string): boolean;
  canManageBackfill?(principal: Identity, op: 'initialize' | 'list' | 'command'): boolean;
}

export interface ExclusiveClaimPort {
  claim(jobId: string, workerInstanceId: string, ttlMs: number): Promise<{ granted: boolean; token?: string; expiresAt?: number }>;
  release(jobId: string, token: string): Promise<void>;
}

export interface WorkerOptions {
  readonly enabled?: boolean;
  readonly isMobile?: boolean;
  readonly supportedConsumers?: ReadonlyArray<ConsumerKind>;
  readonly supportedRecipeVersions?: Readonly<Record<string, readonly string[]>>;
  readonly maxConcurrency?: number;
  readonly resources?: Record<string, unknown>;
  readonly leaseTtlMs?: number;
  readonly retryDelayMs?: number;
  readonly maxRetries?: number;
  readonly dispatchMode?: DispatchMode;
  readonly exclusiveClaimService?: ExclusiveClaimPort;
}

export interface ExistingTaskDedupPort {
  /** Returns true if an existing scheduled task run already covers this logical run. */
  hasExistingScheduledRun?(input: ScheduledTriggerInput): Promise<{
    exists: boolean;
    acceptedByInstanceId?: string;
    status?: 'accepted' | 'completed' | 'failed';
  }>;
  /** Returns true if the session belongs to an existing scheduled/internal task that should not recursively trigger extraction. */
  isInternalTaskSession?(sid: string): Promise<boolean> | boolean;
  /** Checks whether a launchKey already exists in Fleet remote delegation ledger. */
  hasDelegationLaunchKey?(launchKey: string): Promise<boolean> | boolean;
}

export interface AutomationOptions {
  readonly memoryModels?: (signal: AbortSignal) => Promise<Array<MemoryModel & { label: string }>>;
  readonly resolveKnowledgeSource?: (nativeId: string) => CatalogSourceRef | undefined;
  readonly eventBus?: AutomationEventBus;
  readonly invokeModel?: ModelInvoker;
  readonly sourceData?: NativeSourceDataPort;
  readonly authPolicy?: AutomationAuthPolicy;
  readonly existingTaskDedup?: ExistingTaskDedupPort;
  readonly localInstanceIds?: () => readonly string[];
  /** Optional callback invoked on the sole authority when a remote peer's trigger is newly accepted. */
  readonly onAuthorityScheduledAccepted?: (input: ScheduledTriggerInput) => Promise<void> | void;
  readonly worker?: WorkerOptions;
  readonly consumers?: ReadonlyArray<ConsumerKind>;
  readonly recipeVersions?: Readonly<Partial<Record<ConsumerKind, string>>>;
  readonly spaceId?: string;
  readonly runtimeId?: string;
  readonly writerEpoch?: number;
  readonly dbPath?: string;
  readonly clock?: () => number;
  readonly autoRecover?: boolean;
  readonly autoDispatch?: boolean;
  readonly offlineDevicesCount?: () => number;
}

export interface BackfillInput {
  readonly sid: string;
  readonly projectId: string;
  readonly turnRange: TurnRange;
  readonly inputRevision: string;
  readonly consumers: ReadonlyArray<ConsumerKind>;
  readonly purpose: string;
  readonly dispatchMode?: DispatchMode;
  readonly encryptedEnvelope?: string;
}

export interface JobListFilter {
  readonly state?: JobState;
  readonly sid?: string;
  readonly consumer?: ConsumerKind;
  readonly batchId?: string;
}

export interface NeedsReviewResolution {
  readonly action: 'commit' | 'requeue';
  readonly result?: JobResultPayload;
  readonly reason?: string;
}

export interface KnowledgeServiceApi {
  list(caller: Caller, filter?: KnowledgeListFilter): Promise<KnowledgeListResult>;
  read(caller: Caller, target: { entityType: KnowledgeEntityType; id: string }): Promise<
    | { ok: true; record: MemoryRecord | MatterRecord | SummaryRecord }
    | { ok: false; status: number; code: string; message: string }
  >;
  search(caller: Caller, query: KnowledgeSearchQuery): Promise<KnowledgeSearchResult>;
  mutate(caller: Caller, input: KnowledgeMutateInput): Promise<KnowledgeMutateOutcome>;
  forget(caller: Caller, input: ForgetMemoryInput): Promise<ForgetMemoryReport>;
  restore(caller: Caller, input: RestoreMemoryInput): Promise<
    | { ok: true; record: MemoryRecord }
    | { ok: false; status: number; code: string; message: string }
  >;
  invalidateSession(input: SessionInvalidationInput): Promise<{
    invalidatedSummaries: number;
    updatedMemories: number;
    updatedMatters: number;
    cancelledJobs: number;
  }>;
}

export interface AutomationFeature extends Feature {
  memoryRuns(caller: Caller, limit: number, offset: number): Promise<{ items: MemoryRun[]; total: number }>;
  initializeKnowledge(caller: Caller, input: InitializeKnowledgeInput): Promise<{ enabled: true; configured: true }>;
  listBackfills(caller: Caller): Promise<readonly MemoryBackfillBatch[]>;
  commandBackfill(caller: Caller, id: string, action: MemoryBackfillAction): Promise<boolean>;
  subscribeTaskChanges(listener: () => void): () => void;
  readonly ready: Promise<void>;
  readonly spaceId: string;
  readonly writerEpoch: number;
  ingestEvent(event: AutomationEventInput): Promise<void>;
  backfill(input: BackfillInput): Promise<readonly JobRecord[]>;
  dispatchPending(): Promise<number>;
  cancelJob(jobId: string, reason?: string): Promise<JobRecord | null>;
  resolveNeedsReview(jobId: string, resolution: NeedsReviewResolution): Promise<JobRecord | null>;
  reconcileAndRecover(): Promise<{
    recoveredJobs: number;
    flushedOutbox: number;
    resubmittedWorkerResults: number;
    backfilledTurns: number;
  }>;
  triggerScheduledRun(caller: Caller, input: ScheduledTriggerInput): Promise<ScheduledTriggerOutcome>;
  queryScheduledRunReceipt(input: ScheduledTriggerInput): Promise<ScheduledRunReceipt>;
  reportScheduledRunOutcome(input: {
    readonly taskId: string;
    readonly scheduleRevision: string;
    readonly scheduledInstant: string;
    readonly status: 'completed' | 'failed';
    readonly result?: Record<string, unknown>;
    readonly error?: string;
  }): Promise<ScheduledTriggerRecord | null>;
  publishScheduleDefinition(def: ScheduleDefinitionRecord): Promise<void>;
  getScheduleDefinition(projectId: string, taskId: string): Promise<ScheduleDefinitionRecord | null>;
  getJob(jobId: string): Promise<JobRecord | null>;
  listJobs(filter?: JobListFilter): Promise<readonly JobRecord[]>;
  getAttempts(jobId: string): Promise<readonly AttemptRecord[]>;
  getJobReceipt(jobId: string): Promise<JobReceipt>;
  getCursors(): Promise<readonly ConsumerCursorRecord[]>;
  readonly knowledge: KnowledgeServiceApi;
}

/**
 * Canonical YN/permissions.ts allowed named service for Y7 automation protocol.
 * Source callbacks (/job/input, /job/renew, /job/submit, /source/receipt) and
 * worker execution (/job/assign, /job/cancel, /worker/receipt) share the single
 * authorized 'worker' service; mobile nodes do not publish it by default.
 */
export const SWARM_AUTOMATION_SERVICE = 'worker';
export const SERVICE_SOURCE = SWARM_AUTOMATION_SERVICE;
export const SERVICE_WORKER = SWARM_AUTOMATION_SERVICE;
export const DEFAULT_CONSUMERS: readonly ConsumerKind[] = [
  'summary',
  'matter',
  'memory',
  'suggestion',
  'notification',
];
export const DEFAULT_RECIPE_VERSION = 'v1';
