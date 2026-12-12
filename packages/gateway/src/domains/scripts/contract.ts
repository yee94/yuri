/** Shared contract for the Yuri script runtime. See docs/specs/yuri-script-runtime.md. */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type ScriptTrigger = 'manual' | 'scheduled' | 'event' | 'adhoc';

export interface ScriptRunEvent {
  readonly source: string;
  readonly name: string;
  readonly id: string;
  readonly at: number;
  readonly data: JsonObject;
  readonly truncated?: true;
}

export interface ScriptAssistantTriggerRef {
  readonly triggerId: string;
  readonly assistantId: string;
  readonly name: string;
  readonly causalDepth?: number;
}

export type ScriptCaller =
  | { readonly kind: 'user' }
  | { readonly kind: 'assistant'; readonly assistantID: string }
  | { readonly kind: 'session'; readonly sessionID: string };

export type ScriptRunStatus = 'running' | 'success' | 'error' | 'skipped' | 'cancelled';

/** Persisted task that owns a run. `projectId` is '' for global tasks. */
export interface ScriptTaskRef {
  readonly taskId: string;
  readonly projectId: string;
  readonly name: string;
}

export interface ScriptCallContext {
  readonly runId: string;
  readonly trigger: ScriptTrigger;
  readonly caller: ScriptCaller;
  readonly task: ScriptTaskRef | null;
  readonly assistantTrigger?: ScriptAssistantTriggerRef | null;
  readonly assistantId?: string | null;
  readonly event?: ScriptRunEvent | null;
  readonly linkSession?: (sessionID: string, directory: string) => Promise<void>;
  /** Aborted when the run is cancelled; long host calls must honor it. */
  readonly signal: AbortSignal;
}

/** Thrown by handlers; surfaces in the guest as `YuriError { code, message }`. */
export class ScriptCallError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ScriptCallError';
    this.code = code;
  }
}

/**
 * One `yuri.*` method. `args` are the positional guest arguments after a JSON round trip,
 * so `yuri.sessions.read(id, { limit })` arrives as `[id, { limit }]`.
 */
export type ScriptHandler = (args: ReadonlyArray<JsonValue>, ctx: ScriptCallContext) => Promise<JsonValue>;

/** Keys are dotted paths without the `yuri.` prefix, e.g. `'sessions.create'`. */
export type ScriptHandlerMap = Readonly<Record<string, ScriptHandler>>;

export const SCRIPT_LIMITS = {
  memoryBytes: 64 * 1024 * 1024,
  stackBytes: 1024 * 1024,
  guestCpuMs: 10_000,
  /** One synchronous guest slice blocks the gateway event loop; keep it short. */
  guestSliceMs: 200,
  maxCalls: 500,
  maxResultBytes: 256 * 1024,
  maxLogLines: 1000,
  maxLogBytes: 256 * 1024,
  maxTraceFieldBytes: 2 * 1024,
  maxStateBytes: 64 * 1024,
} as const;

export interface ScriptTraceEntry {
  readonly seq: number;
  /** 1-based line in the user source; 0 when unknown. */
  readonly line: number;
  readonly name: string;
  /** JSON summary, truncated to `maxTraceFieldBytes`. */
  readonly args: string;
  readonly ok: boolean;
  readonly result?: string;
  readonly error?: { readonly code: string; readonly message: string };
  readonly startedAt: number;
  readonly durationMs: number;
}

export interface ScriptRunError {
  readonly code: string;
  readonly message: string;
  readonly line?: number;
}

export interface ScriptRunRequest {
  readonly source: string;
  /** Display name; defaults to the task/trigger name, or 'Script' for adhoc runs. */
  readonly name?: string;
  readonly trigger: ScriptTrigger;
  readonly caller: ScriptCaller;
  /** Required for `scheduled`; required for `manual` unless `assistantTrigger` is set; null for `adhoc` / `event`. */
  readonly task: ScriptTaskRef | null;
  /** Present for assistant trigger runs (`event`, or `manual` test runs of a saved trigger). */
  readonly assistantTrigger?: ScriptAssistantTriggerRef | null;
  /** Event payload exposed as `run.event` inside the script (for `event` runs or adhoc dry-runs). */
  readonly event?: ScriptRunEvent | null;
  /** Assistant ID exposed as `run.assistantId` inside the script (defaults to `assistantTrigger.assistantId`). */
  readonly assistantId?: string | null;
  /** Preloaded persistent state & lastRun (used by assistant triggers whose state lives in `assistants.sqlite`). */
  readonly memory?: ScriptTaskMemory;
  /** Planned slot for scheduled runs; defaults to start time. */
  readonly scheduledAt?: number;
  readonly timeoutMs?: number;
}

export interface ScriptRunOutcome {
  readonly runId: string;
  readonly status: Exclude<ScriptRunStatus, 'running'>;
  readonly result?: JsonValue;
  readonly error?: ScriptRunError;
  readonly skipReason?: string;
  readonly trace: ReadonlyArray<ScriptTraceEntry>;
  /** Newline-joined `[level] message` lines, bounded by the log limits. */
  readonly logs: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  /** Updated guest `run.state` when the run ended in `success` or `skipped` for a stateful owner (task or trigger). */
  readonly state?: JsonObject;
}

export interface ScriptRunHandle {
  readonly runId: string;
  readonly done: Promise<ScriptRunOutcome>;
}

/** `overlap`: the same task already has a running run. */
export class ScriptRunnerError extends Error {
  readonly code: 'overlap' | 'invalid_request';
  constructor(code: 'overlap' | 'invalid_request', message: string) {
    super(message);
    this.name = 'ScriptRunnerError';
    this.code = code;
  }
}

export interface ScriptRunner {
  /** Records the run as `running` before resolving; throws `ScriptRunnerError('overlap')` instead of starting. */
  start(request: ScriptRunRequest): Promise<ScriptRunHandle>;
  /** Returns false when the run is unknown or already finished. */
  cancel(runId: string): boolean;
  isTaskRunning(taskId: string): boolean;
}

export interface ScriptRunBegin {
  readonly runId: string;
  readonly trigger: ScriptTrigger;
  readonly caller: ScriptCaller;
  readonly task: ScriptTaskRef | null;
  readonly assistantTrigger?: ScriptAssistantTriggerRef | null;
  readonly event?: ScriptRunEvent | null;
  readonly assistantId?: string | null;
  readonly name: string;
  readonly source: string;
  readonly startedAt: number;
  readonly scheduledAt?: number;
}

export interface ScriptRunFinish {
  readonly outcome: ScriptRunOutcome;
  /** Present only when state must be written back (task run ended in success or skip). */
  readonly state?: JsonObject;
}

export interface ScriptTaskMemory {
  readonly state: JsonObject;
  readonly lastRun: { readonly at: number; readonly status: string } | null;
}

/** Persistence port implemented by the scheduled-task store and consumed by the runner. */
export interface ScriptRunStore {
  begin(run: ScriptRunBegin): Promise<void>;
  linkSession?(runId: string, sessionID: string, directory: string): Promise<void>;
  finish(run: ScriptRunFinish): Promise<void>;
  loadTaskMemory(task: ScriptTaskRef): Promise<ScriptTaskMemory>;
}
