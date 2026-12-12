import { ScriptCallError, type JsonObject, type JsonValue, type ScriptHandlerMap } from '../contract.ts';
import {
  invalid,
  isPlainObject,
  optionalBoolean,
  optionalInteger,
  optionalString,
  optionalToken,
  optionsArg,
  requireArgCount,
  requireString,
  requireToken,
} from './script-args.ts';
import { serviceCall, serviceError, toJson, type MaybePromise } from './service-result.ts';

export interface TaskEntry {
  readonly projectId: string;
  readonly task: Readonly<Record<string, unknown>>;
}

export interface TasksHandlerDeps {
  /** `scheduledTasks.list` (automation/scheduled-tasks.ts:524). */
  readonly list: (projectId?: string) => MaybePromise<ReadonlyArray<TaskEntry>>;
  /** `scheduledTasks.get` (automation/scheduled-tasks.ts:1195). */
  readonly get: (taskId: string, projectId?: string | null) => MaybePromise<TaskEntry>;
  /** `scheduledTasks.upsert` (automation/scheduled-tasks.ts:535); `projectId` is '' for global script tasks. */
  readonly upsert: (projectId: string, input: JsonObject) => MaybePromise<unknown>;
  /** `scheduledTasks.patch` (automation/scheduled-tasks.ts:569). */
  readonly patch: (taskId: string, input: JsonObject, projectId?: string | null) => MaybePromise<unknown>;
  /** `scheduledTasks.remove` (automation/scheduled-tasks.ts:575). */
  readonly remove: (taskId: string, projectId?: string | null) => MaybePromise<unknown>;
  /** `scheduledTasks.setEnabled` (automation/scheduled-tasks.ts:587). */
  readonly setEnabled: (taskId: string, enabled: boolean, projectId?: string | null) => MaybePromise<unknown>;
  /** `scheduledTasks.runNow` (automation/scheduled-tasks.ts:693). */
  readonly runNow: (taskId: string, projectId?: string | null) => MaybePromise<unknown>;
  /** `scheduledTasks.listRuns` (automation/scheduled-tasks.ts:1209); `before` is the opaque cursor. */
  readonly listRuns: (query: {
    readonly taskId?: string;
    readonly limit?: number;
    readonly before?: string;
  }) => MaybePromise<{ readonly runs: ReadonlyArray<unknown>; readonly nextCursor?: string | null }>;
}

const SCRIPT_MAX = 256 * 1024;

/** `script` becomes `execution: { kind: 'script', source }`; `execution` keeps the legacy session form. */
function executionFrom(input: JsonObject): JsonObject | undefined {
  const { script, execution } = input;
  if (script !== undefined && execution !== undefined) throw invalid('Pass either script or execution, not both.');
  if (script !== undefined) {
    if (typeof script !== 'string' || !script.trim()) throw invalid('script must be a non-empty string.');
    if (script.length > SCRIPT_MAX) throw invalid(`script exceeds ${SCRIPT_MAX} characters.`);
    return { kind: 'script', source: script };
  }
  if (execution !== undefined) {
    if (!isPlainObject(execution)) throw invalid('execution must be an object.');
    return execution;
  }
  return undefined;
}

const isConflict = (error: unknown): boolean => {
  const record = (error && typeof error === 'object' ? error : {}) as { code?: unknown; status?: unknown };
  return record.code === 'overlap' || record.code === 'already_running' || (record.status === 409 && record.code !== 'ambiguous_task');
};

export function makeTasksHandlers(deps: TasksHandlerDeps): ScriptHandlerMap {
  return {
    'tasks.list': async (args) => {
      requireArgCount(args, 0, 1, 'tasks.list({ project?, query? })');
      const options = optionsArg(args[0], ['project', 'query'], 'tasks.list');
      const project = optionalToken(options.project, 'project', 256);
      const query = optionalString(options.query, 'query', 256)?.toLowerCase();
      const entries = await serviceCall(() => deps.list(project));
      const items = entries.filter((entry) => !query || String(entry.task.name ?? '').toLowerCase().includes(query));
      return toJson({ items, nextCursor: null });
    },

    'tasks.get': async (args) => {
      requireArgCount(args, 1, 1, 'tasks.get(taskId)');
      return toJson(await serviceCall(() => deps.get(requireToken(args[0], 'taskId', 256))));
    },

    'tasks.create': async (args) => {
      requireArgCount(args, 1, 1, 'tasks.create({ name, schedule, script | execution, project?, enabled? })');
      const input = optionsArg(args[0], ['name', 'schedule', 'script', 'execution', 'project', 'enabled'], 'tasks.create');
      const name = requireString(input.name, 'name', 200);
      if (!isPlainObject(input.schedule)) throw invalid('schedule must be an object.');
      const execution = executionFrom(input);
      if (!execution) throw invalid('Pass script or execution.');
      const project = optionalToken(input.project, 'project', 256);
      if (execution.kind !== 'script' && !project) throw invalid('project is required for session tasks.');
      const enabled = optionalBoolean(input.enabled, 'enabled') ?? true;
      return toJson(
        await serviceCall(() =>
          deps.upsert(project ?? '', { name, schedule: input.schedule as JsonValue, execution, enabled }),
        ),
      );
    },

    'tasks.update': async (args) => {
      requireArgCount(args, 2, 2, 'tasks.update(taskId, patch)');
      const taskId = requireToken(args[0], 'taskId', 256);
      const patch = optionsArg(args[1], ['name', 'schedule', 'script', 'execution', 'enabled'], 'tasks.update');
      const next: JsonObject = {};
      if (patch.name !== undefined) next.name = requireString(patch.name, 'name', 200);
      if (patch.schedule !== undefined) {
        if (!isPlainObject(patch.schedule)) throw invalid('schedule must be an object.');
        next.schedule = patch.schedule;
      }
      const execution = executionFrom(patch);
      if (execution) next.execution = execution;
      const enabled = optionalBoolean(patch.enabled, 'enabled');
      if (enabled !== undefined) next.enabled = enabled;
      if (Object.keys(next).length === 0) throw invalid('tasks.update needs at least one field to change.');
      return toJson(await serviceCall(() => deps.patch(taskId, next)));
    },

    'tasks.pause': async (args) => {
      requireArgCount(args, 1, 1, 'tasks.pause(taskId)');
      return toJson(await serviceCall(() => deps.setEnabled(requireToken(args[0], 'taskId', 256), false)));
    },

    'tasks.resume': async (args) => {
      requireArgCount(args, 1, 1, 'tasks.resume(taskId)');
      return toJson(await serviceCall(() => deps.setEnabled(requireToken(args[0], 'taskId', 256), true)));
    },

    'tasks.remove': async (args) => {
      requireArgCount(args, 1, 1, 'tasks.remove(taskId)');
      return toJson(await serviceCall(() => deps.remove(requireToken(args[0], 'taskId', 256))));
    },

    'tasks.runNow': async (args) => {
      requireArgCount(args, 1, 1, 'tasks.runNow(taskId)');
      const taskId = requireToken(args[0], 'taskId', 256);
      try {
        return toJson(await deps.runNow(taskId));
      } catch (error) {
        if (isConflict(error)) throw new ScriptCallError('conflict', 'This task is already running.');
        throw serviceError(error);
      }
    },

    'tasks.runs': async (args) => {
      requireArgCount(args, 0, 1, 'tasks.runs({ taskId?, limit?, cursor? })');
      const options = optionsArg(args[0], ['taskId', 'limit', 'cursor'], 'tasks.runs');
      const taskId = optionalToken(options.taskId, 'taskId', 256);
      const limit = optionalInteger(options.limit, 'limit', 1, 200);
      const cursor = optionalToken(options.cursor, 'cursor', 2048);
      const page = await serviceCall(() =>
        deps.listRuns({
          ...(taskId ? { taskId } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(cursor ? { before: cursor } : {}),
        }),
      );
      return toJson({ items: page.runs, nextCursor: page.nextCursor ?? null });
    },
  };
}
