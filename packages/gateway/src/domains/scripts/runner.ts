import { randomUUID } from 'node:crypto';
import { runScriptEngine, type ScriptLimits } from './engine.ts';
import {
  ScriptRunnerError,
  type JsonObject,
  type ScriptCallContext,
  type ScriptHandlerMap,
  type ScriptRunBegin,
  type ScriptRunHandle,
  type ScriptRunOutcome,
  type ScriptRunRequest,
  type ScriptRunStore,
  type ScriptRunner,
  type ScriptTaskMemory,
} from './contract.ts';

export interface ScriptRunnerOptions {
  /** Lazy: the tasks handler depends on the scheduler, which depends on this runner. */
  readonly handlers: () => ScriptHandlerMap;
  readonly store: ScriptRunStore;
  readonly clock?: () => number;
  readonly newRunId?: () => string;
  /** Test hook; production uses `SCRIPT_LIMITS`. */
  readonly limits?: Partial<ScriptLimits>;
  /** Reports persistence failures. A task requires a durable start record before execution. */
  readonly onStoreError?: (phase: 'begin' | 'finish', error: unknown) => void;
}

function validate(request: ScriptRunRequest): void {
  if (typeof request.source !== 'string' || request.source.trim() === '') {
    throw new ScriptRunnerError('invalid_request', 'script source must be a non-empty string');
  }
  if (request.trigger === 'adhoc') {
    if (request.task !== null) throw new ScriptRunnerError('invalid_request', 'adhoc runs must not reference a task');
    if (request.assistantTrigger) throw new ScriptRunnerError('invalid_request', 'adhoc runs must not reference an assistant trigger');
    return;
  }
  if (request.trigger === 'event') {
    if (request.task !== null) throw new ScriptRunnerError('invalid_request', 'event runs must not reference a task');
    if (!request.assistantTrigger || !request.assistantTrigger.triggerId || !request.assistantTrigger.assistantId) {
      throw new ScriptRunnerError('invalid_request', 'event runs require an assistant trigger');
    }
    return;
  }
  if (request.trigger === 'scheduled') {
    if (!request.task || !request.task.taskId) {
      throw new ScriptRunnerError('invalid_request', 'scheduled runs require a task');
    }
    return;
  }
  if (request.trigger === 'manual') {
    const hasTask = Boolean(request.task && request.task.taskId);
    const hasTrigger = Boolean(request.assistantTrigger && request.assistantTrigger.triggerId && request.assistantTrigger.assistantId);
    if (hasTask === hasTrigger) {
      throw new ScriptRunnerError('invalid_request', 'manual runs require either a task or an assistant trigger');
    }
    return;
  }
  throw new ScriptRunnerError('invalid_request', `unknown trigger: ${String(request.trigger)}`);
}

export function makeScriptRunner(options: ScriptRunnerOptions): ScriptRunner {
  const clock = options.clock ?? Date.now;
  const newRunId = options.newRunId ?? (() => `run_${randomUUID()}`);
  const reportStoreError =
    options.onStoreError ??
    ((phase, error) => {
      console.error(`[scripts] store ${phase} failed:`, error instanceof Error ? error.message : error);
    });

  const active = new Map<string, AbortController>();
  const runningTasks = new Set<string>();
  const runningTriggers = new Set<string>();
  const taskKey = (task: NonNullable<ScriptRunRequest['task']>) => JSON.stringify([task.projectId, task.taskId]);

  async function start(request: ScriptRunRequest): Promise<ScriptRunHandle> {
    validate(request);
    const task = request.task;
    const assistantTrigger = request.assistantTrigger ?? null;
    // Reserve synchronously so concurrent starts for one task or trigger cannot both pass.
    if (task) {
      if (runningTasks.has(taskKey(task))) {
        throw new ScriptRunnerError('overlap', `task ${task.taskId} already has a running run`);
      }
      runningTasks.add(taskKey(task));
    }
    if (assistantTrigger) {
      if (runningTriggers.has(assistantTrigger.triggerId)) {
        throw new ScriptRunnerError('overlap', `trigger ${assistantTrigger.triggerId} already has a running run`);
      }
      runningTriggers.add(assistantTrigger.triggerId);
    }

    let memory: ScriptTaskMemory = { state: {}, lastRun: null };
    try {
      if (request.memory) memory = request.memory;
      else if (task) memory = await options.store.loadTaskMemory(task);
    } catch (error) {
      if (task) runningTasks.delete(taskKey(task));
      if (assistantTrigger) runningTriggers.delete(assistantTrigger.triggerId);
      throw error;
    }

    const runId = newRunId();
    const startedAt = clock();
    const controller = new AbortController();
    active.set(runId, controller);

    const begin: ScriptRunBegin = {
      runId,
      trigger: request.trigger,
      caller: request.caller,
      task,
      ...(assistantTrigger ? { assistantTrigger } : {}),
      ...(request.event !== undefined ? { event: request.event } : {}),
      ...(request.assistantId !== undefined
        ? { assistantId: request.assistantId }
        : assistantTrigger
          ? { assistantId: assistantTrigger.assistantId }
          : {}),
      name: request.name ?? task?.name ?? assistantTrigger?.name ?? 'Script',
      source: request.source,
      startedAt,
      scheduledAt: request.scheduledAt,
    };
    try {
      await options.store.begin(begin);
    } catch (error) {
      reportStoreError('begin', error);
      if (task || assistantTrigger) {
        if (task) runningTasks.delete(taskKey(task));
        if (assistantTrigger) runningTriggers.delete(assistantTrigger.triggerId);
        active.delete(runId);
        throw error;
      }
    }

    const done = execute(request, begin, memory, controller);
    return { runId, done };
  }

  async function execute(
    request: ScriptRunRequest,
    begin: ScriptRunBegin,
    memory: ScriptTaskMemory,
    controller: AbortController,
  ): Promise<ScriptRunOutcome> {
    const { runId, startedAt, task } = begin;
    const assistantTrigger = begin.assistantTrigger ?? null;
    const assistantId = begin.assistantId ?? assistantTrigger?.assistantId ?? null;
    const event = begin.event ?? null;
    const callContext: Omit<ScriptCallContext, 'signal'> = {
      runId,
      trigger: request.trigger,
      caller: request.caller,
      task,
      ...(assistantTrigger ? { assistantTrigger } : {}),
      ...(assistantId ? { assistantId } : {}),
      ...(event ? { event } : {}),
    };
    const linkSession = options.store.linkSession;
    let outcome: ScriptRunOutcome;
    let state: JsonObject | undefined;
    let timedOut = false;
    const timeout = request.timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, request.timeoutMs);
    try {
      const result = await runScriptEngine({
        source: request.source,
        handlers: options.handlers(),
        callContext: { ...callContext, ...(task && linkSession ? { linkSession: (sessionID, directory) => linkSession(runId, sessionID, directory) } : {}) },
        run: {
          scheduledAt: request.scheduledAt ?? startedAt,
          lastRun: memory.lastRun,
          state: memory.state,
          event,
          assistantId,
        },
        signal: controller.signal,
        limits: options.limits,
        now: clock,
      });
      const shouldPersistState = (Boolean(task) || Boolean(assistantTrigger)) && (result.status === 'success' || result.status === 'skipped');
      if (shouldPersistState) state = result.state;
      outcome = {
        runId,
        status: result.status,
        ...(result.result !== undefined ? { result: result.result } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(result.skipReason !== undefined ? { skipReason: result.skipReason } : {}),
        trace: result.trace,
        logs: result.logs,
        startedAt,
        finishedAt: clock(),
        ...(state !== undefined ? { state } : {}),
      };
    } catch (error) {
      outcome = {
        runId,
        status: 'error',
        error: { code: 'internal_error', message: error instanceof Error ? error.message : String(error) },
        trace: [],
        logs: '',
        startedAt,
        finishedAt: clock(),
      };
    }
    if (timeout !== undefined) clearTimeout(timeout);
    if (timedOut) {
      outcome = { ...outcome, status: 'error', error: { code: 'timeout', message: 'schedule run timed out' } };
      state = undefined;
    }

    try {
      await options.store.finish({ outcome, ...(task && state ? { state } : {}) });
    } catch (error) {
      reportStoreError('finish', error);
    } finally {
      active.delete(runId);
      if (task) runningTasks.delete(taskKey(task));
      if (assistantTrigger) runningTriggers.delete(assistantTrigger.triggerId);
    }
    return outcome;
  }

  return {
    start,
    cancel(runId) {
      const controller = active.get(runId);
      if (!controller || controller.signal.aborted) return false;
      controller.abort();
      return true;
    },
    isTaskRunning: (taskId) => [...runningTasks].some((key) => JSON.parse(key)[1] === taskId),
  };
}
