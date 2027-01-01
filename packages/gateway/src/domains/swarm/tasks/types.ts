import type { Effect } from 'effect';
import type { CatalogFeature } from '../catalog/types.ts';
import type { Caller, Context, Feature } from '../contracts.ts';
import type { MemoryRun } from '../automation/contracts.ts';
import type { DevicePolicy } from '../permissions.ts';
import type { NodeUpdater } from '../nodes.ts';

export type TaskKind =
  | 'client-update'
  | 'host-update'
  | 'voice-download'
  | 'session-index'
  | 'memory'
  | 'memory-backfill'
  | 'swarm-sync';

export type TaskAction = 'retry' | 'pause' | 'resume' | 'cancel';

export type TaskState =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'paused'
  | 'failed'
  | 'completed'
  | 'cancelled'
  | 'unknown';

export type TaskProgressUnit = 'percent' | 'directories' | 'sessions';

export interface TaskProgress {
  readonly completed: number;
  readonly total?: number;
  readonly unit: TaskProgressUnit;
}

export interface TaskDetail {
  readonly modelID?: string;
  readonly sid?: string;
  readonly sessionTitle?: string;
  readonly retryCount?: number;
  readonly consumer?: 'summary' | 'memory' | 'matter';
  readonly days?: number | 'all';
  readonly syncedScopes?: number;
  readonly totalScopes?: number;
  readonly gaps?: number;
  readonly mirrorReady?: boolean;
  readonly missingSources?: readonly string[];
  readonly pendingDirectories?: number;
  readonly failedDirectories?: number;
}

export interface Task {
  readonly id: string;
  readonly sourceInstance: string;
  readonly deviceName?: string;
  readonly kind: TaskKind;
  readonly state: TaskState;
  readonly updatedAt: number;
  readonly revision: number;
  readonly actions: readonly TaskAction[];
  readonly progress?: TaskProgress;
  readonly phase?: string;
  readonly detail?: TaskDetail;
}

export interface TasksResponse {
  readonly tasks: readonly Task[];
  readonly partial: boolean;
  readonly selfInstanceId: string;
}

export interface TaskCommandRequest {
  readonly id: string;
  readonly sourceInstance: string;
  readonly revision: number;
  readonly action: TaskAction;
  readonly commandId: string;
}

export interface TaskCommandResponse {
  readonly accepted: boolean;
  readonly revision?: number;
  readonly reason?: string;
  readonly code?: string;
}

export interface AutomationBackfillBatch {
  readonly id: string;
  readonly revision: number;
  readonly days: number | 'all';
  readonly state: 'running' | 'waiting' | 'completed' | 'paused' | 'failed' | 'cancelled';
  readonly completed: number;
  readonly total?: number;
  readonly updatedAt: number;
  readonly modelID?: string;
}

export interface AutomationTaskSource {
  memoryRuns(caller: Caller, limit: number, offset: number): Promise<{ items: MemoryRun[]; total: number }>;
  listBackfills?(caller: Caller): Promise<readonly AutomationBackfillBatch[]>;
  commandBackfill?(caller: Caller, id: string, action: 'pause' | 'resume' | 'cancel'): Promise<boolean>;
}

export interface LocalTaskSource {
  readonly name: string;
  list(context: { readonly sourceInstance: string; readonly deviceName?: string; readonly signal: AbortSignal }): Promise<readonly Task[]> | readonly Task[];
  command?(input: {
    readonly id: string;
    readonly action: TaskAction;
    readonly commandId: string;
    readonly signal: AbortSignal;
  }): Promise<boolean> | boolean;
  subscribe?(listener: () => void): () => void;
}

export interface TasksEventBus {
  publishSync?(event: {
    readonly type: string;
    readonly properties: Record<string, unknown>;
    readonly persist?: boolean;
  }): unknown;
  publish?(event: {
    readonly type: string;
    readonly properties: Record<string, unknown>;
    readonly persist?: boolean;
  }): Effect.Effect<unknown, unknown> | Promise<unknown> | void;
  onEvent?(listener: (event: { readonly type: string; readonly properties?: Record<string, unknown> }) => void): () => void;
}

export interface LocalTasksBridge {
  getPrivateLocalTasks(): readonly Task[];
  getWorkspacePushedTasks(): readonly Task[];
  replaceWorkspacePushedTasks(
    tasks: readonly Task[],
    options: { readonly sourceInstance: string; readonly deviceName?: string },
  ): { readonly changed: boolean; readonly count: number };
  getLocalSources(): readonly LocalTaskSource[];
  subscribeSources(listener: () => void): () => void;
  subscribeChanged(listener: () => void): () => void;
  notifyChanged(reason?: string): void;
  getDeviceName(): string | undefined;
}

export interface SwarmTasksBindings {
  readonly eventBus?: TasksEventBus;
  readonly localSources?: readonly LocalTaskSource[];
  readonly localBridge?: LocalTasksBridge;
  readonly deviceName?: string;
}

export interface SwarmTasksFeature extends Feature {
  readonly scopePrefix: string;
  handlePeerRequest(request: Request, caller: Caller): Promise<Response>;
  subscribeChanged(listener: () => void): () => void;
  onPolicyChanged(deviceId: string, previous: DevicePolicy, next: DevicePolicy): void;
  notifySyncChanged(): void;
  notifyAutomationChanged(): void;
}

export interface SwarmTasksOptions {
  readonly context: Context;
  readonly policies: {
    read(deviceId: string): DevicePolicy;
    deviceProfile(deviceId: string): { name: string; description: string; revision: number } | undefined;
  };
  readonly isMirrorReady: () => boolean;
  readonly monitor?: Feature | null;
  readonly automation?: AutomationTaskSource | null;
  readonly catalog?: (Feature & Partial<Pick<CatalogFeature, 'getJoinProgress'>>) | null;
  readonly nodeUpdater?: NodeUpdater | null;
  readonly localBridge?: LocalTasksBridge;
  readonly localSources?: readonly LocalTaskSource[];
  readonly eventBus?: TasksEventBus;
  readonly deviceName?: string;
  readonly now?: () => number;
  readonly peerTimeoutMs?: number;
  readonly peerCacheTtlMs?: number;
  readonly monitorCacheTtlMs?: number;
}

export const TASK_KINDS: ReadonlySet<TaskKind> = new Set<TaskKind>([
  'client-update',
  'host-update',
  'voice-download',
  'session-index',
  'memory',
  'memory-backfill',
  'swarm-sync',
]);

/**
 * Only client-owned maintenance tasks may be pushed via POST /api/yuri/swarm/tasks/local.
 * `session-index` and `host-update` are exclusively Gateway-authoritative so NSH pushes
 * can never duplicate index state or forge host-update triggers.
 */
export const LOCAL_ALLOWED_KINDS: ReadonlySet<TaskKind> = new Set<TaskKind>([
  'client-update',
  'voice-download',
]);

export const TASK_ACTIONS: ReadonlySet<TaskAction> = new Set<TaskAction>([
  'retry',
  'pause',
  'resume',
  'cancel',
]);

export const TASK_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
  'queued',
  'running',
  'waiting',
  'paused',
  'failed',
  'completed',
  'cancelled',
  'unknown',
]);

export const TERMINAL_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
  'completed',
  'failed',
  'cancelled',
]);

export const KNOWN_PHASES: ReadonlySet<string> = new Set<string>([
  // Memory delivery stages
  'assigned',
  'input_fetched',
  'model_dispatched',
  'computed',
  'submitted',
  'accepted',
  'rejected',
  'cancelled',
  // Update / download / indexing / sync stages
  'checking',
  'downloading',
  'verifying',
  'installing',
  'restarting',
  'ready',
  'indexing',
  'preparing',
  'uploading',
  'receiving',
  'merging',
  'validating',
  'syncing',
  'waiting_mirror',
  'verifying_integrity',
  'mirror_ready',
  'paused',
  'offline',
  'unavailable',
  'queued',
  'running',
  'waiting',
  'completed',
  'failed',
]);

export const TASK_PROGRESS_UNITS: ReadonlySet<TaskProgressUnit> = new Set<TaskProgressUnit>([
  'percent',
  'directories',
  'sessions',
]);

export type TaskFolioPartition = 'catalog' | 'knowledge' | 'node-update';

export const PARTITION_ALLOWED_KINDS: Readonly<Record<TaskFolioPartition, ReadonlySet<TaskKind>>> = {
  catalog: new Set<TaskKind>(['client-update', 'voice-download', 'session-index']),
  knowledge: new Set<TaskKind>(['memory', 'memory-backfill']),
  'node-update': new Set<TaskKind>(['host-update']),
};

export function partitionForKind(kind: TaskKind): TaskFolioPartition | null {
  if (kind === 'swarm-sync') return null; // Never persisted to Folio (anti-loop invariant)
  if (kind === 'memory' || kind === 'memory-backfill') return 'knowledge';
  if (kind === 'host-update') return 'node-update';
  return 'catalog';
}

export function requiredReadServiceForKind(kind: TaskKind): 'catalog' | 'knowledge' | 'node-update' {
  if (kind === 'memory' || kind === 'memory-backfill') return 'knowledge';
  if (kind === 'host-update') return 'node-update';
  return 'catalog';
}

export function requiredControlServiceForKind(kind: TaskKind): 'knowledge' | 'node-update' | null {
  if (kind === 'memory-backfill') return 'knowledge';
  if (kind === 'host-update') return 'node-update';
  return null;
}

export function isTerminalState(state: TaskState): boolean {
  return TERMINAL_STATES.has(state);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isValidId(value: unknown, maxLength = 256): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    value === value.trim() &&
    !/[\p{Cc}\u2028\u2029]/u.test(value)
  );
}

export function sanitizePhase(value: unknown): string | undefined {
  return typeof value === 'string' && KNOWN_PHASES.has(value) ? value : undefined;
}

export function sanitizeActions(value: unknown): readonly TaskAction[] {
  if (!Array.isArray(value)) return [];
  const out: TaskAction[] = [];
  for (const item of value) {
    if (typeof item === 'string' && TASK_ACTIONS.has(item as TaskAction) && !out.includes(item as TaskAction)) {
      out.push(item as TaskAction);
    }
  }
  return out;
}

export function sanitizeProgress(value: unknown, expectedUnits?: ReadonlySet<TaskProgressUnit>): TaskProgress | undefined {
  if (!isRecord(value)) return undefined;
  const { completed, total, unit } = value;
  if (typeof unit !== 'string' || !TASK_PROGRESS_UNITS.has(unit as TaskProgressUnit)) return undefined;
  if (expectedUnits && !expectedUnits.has(unit as TaskProgressUnit)) return undefined;
  if (typeof completed !== 'number' || !Number.isFinite(completed) || completed < 0) return undefined;
  const safeCompleted = unit === 'percent' ? Math.min(100, Math.round(completed)) : Math.floor(completed);
  let safeTotal: number | undefined;
  if (total !== undefined) {
    if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) return undefined;
    safeTotal = unit === 'percent' ? Math.min(100, Math.round(total)) : Math.floor(total);
  }
  return {
    completed: safeCompleted,
    ...(safeTotal !== undefined ? { total: safeTotal } : {}),
    unit: unit as TaskProgressUnit,
  };
}

export function sanitizeSafeString(value: unknown, maxLength = 128): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\p{Cc}\u2028\u2029]/u.test(trimmed)) return undefined;
  return trimmed;
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

/**
 * Strictly validates and sanitizes tasks pushed via POST /api/yuri/swarm/tasks/local.
 * Rejects forged cross-device sourceInstances, disallowed kinds, and strips all sensitive fields.
 */
export function validateAndSanitizeLocalPush(
  body: unknown,
  options: {
    readonly allowedSourceInstances: ReadonlySet<string>;
    readonly boundSourceInstance: string;
    readonly boundDeviceName?: string;
    readonly now: () => number;
  },
):
  | { readonly ok: true; readonly tasks: readonly Task[] }
  | { readonly ok: false; readonly status: 400 | 403; readonly code: string; readonly message: string } {
  if (!isRecord(body) || !Array.isArray(body.tasks)) {
    return { ok: false, status: 400, code: 'invalid_tasks', message: 'Request body must include tasks array' };
  }
  if (body.tasks.length > 64) {
    return { ok: false, status: 400, code: 'too_many_tasks', message: 'Too many local tasks' };
  }

  const seenIds = new Set<string>();
  const sanitized: Task[] = [];

  for (const raw of body.tasks) {
    if (!isRecord(raw)) {
      return { ok: false, status: 400, code: 'invalid_task', message: 'Each task must be an object' };
    }
    if (!isValidId(raw.id, 128)) {
      return { ok: false, status: 400, code: 'invalid_task_id', message: 'Invalid task id' };
    }
    if (seenIds.has(raw.id)) {
      return { ok: false, status: 400, code: 'duplicate_task_id', message: 'Duplicate task id' };
    }
    seenIds.add(raw.id);

    // Reject cross-device spoofing explicitly!
    if (raw.sourceInstance !== undefined) {
      if (typeof raw.sourceInstance !== 'string' || !options.allowedSourceInstances.has(raw.sourceInstance)) {
        return {
          ok: false,
          status: 403,
          code: 'invalid_source_instance',
          message: 'Local tasks endpoint cannot accept tasks claiming another sourceInstance',
        };
      }
    }

    if (typeof raw.kind !== 'string' || !LOCAL_ALLOWED_KINDS.has(raw.kind as TaskKind)) {
      return { ok: false, status: 400, code: 'invalid_task_kind', message: 'Disallowed local task kind' };
    }
    const kind = raw.kind as TaskKind;

    if (typeof raw.state !== 'string' || !TASK_STATES.has(raw.state as TaskState) || raw.state === 'unknown') {
      return { ok: false, status: 400, code: 'invalid_task_state', message: 'Invalid task state' };
    }
    const state = raw.state as TaskState;

    const updatedAt =
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt >= 0
        ? Math.floor(raw.updatedAt)
        : options.now();
    const revision =
      typeof raw.revision === 'number' && Number.isSafeInteger(raw.revision) && raw.revision >= 0
        ? raw.revision
        : 1;

    const progress = sanitizeProgress(raw.progress, new Set(['percent']));
    const phase = sanitizePhase(raw.phase);

    // Pushed client tasks are observation-only on Gateway: strip executable actions and all detail fields.
    sanitized.push({
      id: raw.id,
      sourceInstance: options.boundSourceInstance,
      ...(options.boundDeviceName ? { deviceName: options.boundDeviceName } : {}),
      kind,
      state,
      updatedAt,
      revision,
      actions: [],
      ...(progress ? { progress } : {}),
      ...(phase ? { phase } : {}),
    });
  }

  return { ok: true, tasks: sanitized };
}

export function validateCommandRequest(
  body: unknown,
):
  | { readonly ok: true; readonly command: TaskCommandRequest }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  if (!isRecord(body)) {
    return { ok: false, code: 'invalid_command', message: 'Command body must be a JSON object' };
  }
  const { id, sourceInstance, revision, action, commandId } = body;
  if (!isValidId(id, 256)) {
    return { ok: false, code: 'invalid_id', message: 'Invalid task id' };
  }
  if (!isValidId(sourceInstance, 512)) {
    return { ok: false, code: 'invalid_source_instance', message: 'Invalid sourceInstance' };
  }
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    return { ok: false, code: 'invalid_revision', message: 'Invalid revision' };
  }
  if (typeof action !== 'string' || !TASK_ACTIONS.has(action as TaskAction)) {
    return { ok: false, code: 'invalid_action', message: 'Invalid action' };
  }
  if (!isValidId(commandId, 256)) {
    return { ok: false, code: 'invalid_command_id', message: 'Invalid commandId' };
  }
  return {
    ok: true,
    command: {
      id,
      sourceInstance,
      revision,
      action: action as TaskAction,
      commandId,
    },
  };
}

/**
 * Sanitized summary record written to Folio.
 * Deliberately excludes `actions` (never trusted from external partitions), `sessionTitle`, and high-frequency progress ticks.
 */
export interface FolioTaskSummary {
  readonly id: string;
  readonly sourceInstance: string;
  readonly deviceId: string;
  readonly deviceName?: string;
  readonly kind: TaskKind;
  readonly state: TaskState;
  readonly phase?: string;
  readonly revision: number;
  readonly updatedAt: number;
  readonly progress?: TaskProgress;
  readonly detail?: Omit<TaskDetail, 'sessionTitle' | 'missingSources'>;
  readonly deleted?: boolean;
}

/**
 * Computes a milestone fingerprint for Folio publication so high-frequency progress ticks
 * never trigger redundant Folio writes.
 */
export function folioMilestoneFingerprint(summary: FolioTaskSummary): string {
  const terminalProgress = isTerminalState(summary.state) ? summary.progress : undefined;
  return JSON.stringify({
    id: summary.id,
    sourceInstance: summary.sourceInstance,
    deviceId: summary.deviceId,
    deviceName: summary.deviceName ?? null,
    kind: summary.kind,
    state: summary.state,
    phase: summary.phase ?? null,
    deleted: Boolean(summary.deleted),
    // Include progress total/unit only for terminal state or backfill total changes; never raw tick `completed`
    progress: terminalProgress ?? (summary.progress ? { total: summary.progress.total ?? null, unit: summary.progress.unit } : null),
    detail: summary.detail ?? null,
  });
}

export function toFolioTaskSummary(task: Task, deviceId: string): FolioTaskSummary | null {
  if (task.kind === 'swarm-sync') return null;
  let detail: Omit<TaskDetail, 'sessionTitle' | 'missingSources'> | undefined;
  if (task.detail) {
    const clean: Record<string, unknown> = {};
    if (task.kind === 'memory' || task.kind === 'memory-backfill') {
      const modelID = sanitizeSafeString(task.detail.modelID, 128);
      if (modelID) clean.modelID = modelID;
      if (task.kind === 'memory') {
        if (task.detail.consumer) clean.consumer = task.detail.consumer;
        const retryCount = nonNegativeInt(task.detail.retryCount);
        if (retryCount !== undefined) clean.retryCount = retryCount;
      } else if (task.detail.days === 'all' || (typeof task.detail.days === 'number' && Number.isSafeInteger(task.detail.days) && task.detail.days >= 0)) {
        clean.days = task.detail.days;
      }
    } else if (task.kind === 'session-index') {
      const pending = nonNegativeInt(task.detail.pendingDirectories);
      const failed = nonNegativeInt(task.detail.failedDirectories);
      if (pending !== undefined) clean.pendingDirectories = pending;
      if (failed !== undefined) clean.failedDirectories = failed;
    }
    if (Object.keys(clean).length > 0) {
      detail = clean as Omit<TaskDetail, 'sessionTitle' | 'missingSources'>;
    }
  }
  return {
    id: task.id,
    sourceInstance: task.sourceInstance,
    deviceId,
    ...(task.deviceName ? { deviceName: sanitizeSafeString(task.deviceName, 128) } : {}),
    kind: task.kind,
    state: task.state,
    ...(task.phase ? { phase: sanitizePhase(task.phase) } : {}),
    revision: task.revision,
    updatedAt: task.updatedAt,
    ...(task.progress && isTerminalState(task.state) ? { progress: task.progress } : {}),
    ...(detail ? { detail } : {}),
  };
}

/**
 * Strictly validates a Folio summary record against its partition's allowed kinds and key ownership.
 * Never reads `actions` or `sessionTitle` from external partitions.
 */
export function parseFolioTaskSummary(
  raw: string | null,
  expectedPartition: TaskFolioPartition,
  expectedSourceInstance: string,
  expectedTaskId: string,
): FolioTaskSummary | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.id !== expectedTaskId || parsed.sourceInstance !== expectedSourceInstance) return null;
  if (!isValidId(parsed.deviceId, 512)) return null;
  if (typeof parsed.kind !== 'string' || !PARTITION_ALLOWED_KINDS[expectedPartition].has(parsed.kind as TaskKind)) {
    return null;
  }
  const kind = parsed.kind as TaskKind;
  if (typeof parsed.state !== 'string' || !TASK_STATES.has(parsed.state as TaskState)) return null;
  if (typeof parsed.revision !== 'number' || !Number.isSafeInteger(parsed.revision) || parsed.revision < 0) return null;
  if (typeof parsed.updatedAt !== 'number' || !Number.isFinite(parsed.updatedAt) || parsed.updatedAt < 0) return null;

  const phase = sanitizePhase(parsed.phase);
  const progress = sanitizeProgress(parsed.progress);
  const deviceName = sanitizeSafeString(parsed.deviceName, 128);
  let detail: Omit<TaskDetail, 'sessionTitle' | 'missingSources'> | undefined;
  if (isRecord(parsed.detail)) {
    const clean: Record<string, unknown> = {};
    if (kind === 'memory' || kind === 'memory-backfill') {
      const modelID = sanitizeSafeString(parsed.detail.modelID, 128);
      if (modelID) clean.modelID = modelID;
      if (kind === 'memory') {
        const consumer = parsed.detail.consumer;
        if (consumer === 'memory' || consumer === 'matter' || consumer === 'summary') clean.consumer = consumer;
        const retryCount = nonNegativeInt(parsed.detail.retryCount);
        if (retryCount !== undefined) clean.retryCount = retryCount;
      } else if (
        parsed.detail.days === 'all' ||
        (typeof parsed.detail.days === 'number' && Number.isSafeInteger(parsed.detail.days) && parsed.detail.days >= 0)
      ) {
        clean.days = parsed.detail.days;
      }
    } else if (kind === 'session-index') {
      const pending = nonNegativeInt(parsed.detail.pendingDirectories);
      const failed = nonNegativeInt(parsed.detail.failedDirectories);
      if (pending !== undefined) clean.pendingDirectories = pending;
      if (failed !== undefined) clean.failedDirectories = failed;
    }
    if (Object.keys(clean).length > 0) {
      detail = clean as Omit<TaskDetail, 'sessionTitle' | 'missingSources'>;
    }
  }

  return {
    id: parsed.id,
    sourceInstance: parsed.sourceInstance,
    deviceId: parsed.deviceId,
    ...(deviceName ? { deviceName } : {}),
    kind,
    state: parsed.state as TaskState,
    ...(phase ? { phase } : {}),
    revision: parsed.revision,
    updatedAt: Math.floor(parsed.updatedAt),
    ...(progress ? { progress } : {}),
    ...(detail ? { detail } : {}),
    ...(parsed.deleted === true ? { deleted: true } : {}),
  };
}

/**
 * Validates and sanitizes a live task returned by an online peer over Tandem `GET /tasks?local=1`.
 * Ensures the peer can only report tasks belonging to its own verified `instanceId`.
 */
export function sanitizePeerLiveTask(raw: unknown, peerInstanceId: string, fallbackDeviceName?: string): Task | null {
  if (!isRecord(raw)) return null;
  if (!isValidId(raw.id, 256)) return null;
  if (raw.sourceInstance !== peerInstanceId) return null;
  if (typeof raw.kind !== 'string' || !TASK_KINDS.has(raw.kind as TaskKind)) return null;
  if (typeof raw.state !== 'string' || !TASK_STATES.has(raw.state as TaskState)) return null;
  if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 0) return null;
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt) || raw.updatedAt < 0) return null;

  const kind = raw.kind as TaskKind;
  const state = raw.state as TaskState;
  const phase = sanitizePhase(raw.phase);
  const progress = kind === 'swarm-sync' ? undefined : sanitizeProgress(raw.progress);
  const actions = isTerminalState(state)
    ? state === 'failed'
      ? sanitizeActions(raw.actions).filter((a) => a === 'retry')
      : []
    : sanitizeActions(raw.actions);
  const deviceName = sanitizeSafeString(raw.deviceName, 128) ?? fallbackDeviceName;

  let detail: TaskDetail | undefined;
  if (isRecord(raw.detail)) {
    const clean: Record<string, unknown> = {};
    if (kind === 'memory' || kind === 'memory-backfill') {
      const modelID = sanitizeSafeString(raw.detail.modelID, 128);
      if (modelID) clean.modelID = modelID;
      if (kind === 'memory') {
        const consumer = raw.detail.consumer;
        if (consumer === 'memory' || consumer === 'matter' || consumer === 'summary') clean.consumer = consumer;
        const sid = sanitizeSafeString(raw.detail.sid, 256);
        if (sid) clean.sid = sid;
        const sessionTitle = sanitizeSafeString(raw.detail.sessionTitle, 256);
        if (sessionTitle) clean.sessionTitle = sessionTitle;
        const retryCount = nonNegativeInt(raw.detail.retryCount);
        if (retryCount !== undefined) clean.retryCount = retryCount;
      } else if (
        raw.detail.days === 'all' ||
        (typeof raw.detail.days === 'number' && Number.isSafeInteger(raw.detail.days) && raw.detail.days >= 0)
      ) {
        clean.days = raw.detail.days;
      }
    } else if (kind === 'swarm-sync') {
      const syncedScopes = nonNegativeInt(raw.detail.syncedScopes);
      const totalScopes = nonNegativeInt(raw.detail.totalScopes);
      const gaps = nonNegativeInt(raw.detail.gaps);
      if (syncedScopes !== undefined) clean.syncedScopes = syncedScopes;
      if (totalScopes !== undefined) clean.totalScopes = totalScopes;
      if (gaps !== undefined) clean.gaps = gaps;
      if (typeof raw.detail.mirrorReady === 'boolean') clean.mirrorReady = raw.detail.mirrorReady;
      if (Array.isArray(raw.detail.missingSources)) {
        const sources = raw.detail.missingSources
          .map((s) => sanitizeSafeString(s, 128))
          .filter((s): s is string => Boolean(s))
          .slice(0, 32);
        if (sources.length > 0) clean.missingSources = sources;
      }
    } else if (kind === 'session-index') {
      const pendingDirectories = nonNegativeInt(raw.detail.pendingDirectories);
      const failedDirectories = nonNegativeInt(raw.detail.failedDirectories);
      if (pendingDirectories !== undefined) clean.pendingDirectories = pendingDirectories;
      if (failedDirectories !== undefined) clean.failedDirectories = failedDirectories;
    }
    if (Object.keys(clean).length > 0) detail = clean as TaskDetail;
  }

  return {
    id: raw.id,
    sourceInstance: peerInstanceId,
    ...(deviceName ? { deviceName } : {}),
    kind,
    state,
    updatedAt: Math.floor(raw.updatedAt),
    revision: raw.revision,
    actions,
    ...(progress ? { progress } : {}),
    ...(phase ? { phase } : {}),
    ...(detail ? { detail } : {}),
  };
}
