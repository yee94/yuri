import { formatScheduledSessionTitle } from '../../automation/scheduled-tasks.ts';
import { validImportSessionInput } from '../../gui-customization/projects-import.ts';
import {
  ScriptCallError,
  type JsonObject,
  type JsonValue,
  type ScriptCallContext,
  type ScriptHandlerMap,
} from '../contract.ts';
import {
  asScriptError,
  guarded,
  invalid,
  isPlainObject,
  optionalBoolean,
  optionalInteger,
  optionalString,
  optionalToken,
  optionsArg,
  parseTarget,
  requireArgCount,
  requireString,
  requireToken,
  resolveScopeDirectory,
  withTarget,
  type ExecutionTarget,
  type ResolveDirectory,
} from './script-args.ts';

export type SessionListStatus = 'running' | 'idle' | 'failed';

/** Union of the fields exposed by the assistant, Skill helper and task-view listings (spec §5.4). */
export interface SessionListRow {
  readonly sessionID: string;
  readonly title: string;
  readonly directory: string;
  readonly updatedAt: number;
  readonly status: SessionListStatus;
  readonly settled: boolean;
  readonly pinned: boolean;
  readonly archivedAt: number | null;
  readonly target?: ExecutionTarget;
}

/** Same shape as `ScheduledTaskSessionState` in `automation/scheduled-tasks.ts`. */
export interface SessionSettleState {
  readonly settled: boolean;
  readonly status?: 'succeeded' | 'failed';
  readonly error?: string;
  readonly outputSummary?: string;
  readonly hasActiveChildren?: boolean;
}

export type SessionModelSelection =
  | string
  | { readonly providerID: string; readonly modelID: string; readonly variant?: string };

export interface CreateSessionInput {
  /** Resolved authoritative directory. Absent only when `reuse` continues an existing session. */
  readonly directory?: string;
  /** Registered project/workspace ID when explicitly passed by the script. */
  readonly project?: string;
  /** Existing session to continue; metadata and title are never rewritten. */
  readonly reuse?: string;
  readonly reuseFallback?: boolean;
  readonly prompt?: string;
  readonly title?: string;
  readonly model?: SessionModelSelection;
  readonly agent?: string;
  readonly variant?: string;
  readonly branch?: string;
  /** Provenance written to the new session only (spec §5.5). Absent for `reuse` and plain user sessions. */
  readonly metadata?: JsonObject;
  readonly target?: ExecutionTarget;
  readonly signal: AbortSignal;
}

export interface CreatedSession {
  readonly sessionID: string;
  readonly directory: string;
  readonly title?: string;
  /** Admitted prompt message, when a prompt was sent. */
  readonly messageID?: string;
  readonly reused?: boolean;
}

interface SessionCall {
  readonly target?: ExecutionTarget;
  readonly signal: AbortSignal;
}

export interface SessionsHandlerDeps {
  readonly resolveDirectory: ResolveDirectory;
  /** Filters (`directory`, `query`, `status`, `settled`), ordering and cursor paging are owned by the wired source. */
  readonly listSessions: (
    input: SessionCall & {
      readonly directory?: string;
      readonly query?: string;
      readonly status?: SessionListStatus;
      readonly settled?: boolean;
      readonly limit: number;
      readonly cursor?: string;
    },
  ) => Promise<{ readonly items: ReadonlyArray<SessionListRow>; readonly nextCursor: string | null }>;
  readonly listActiveSessions: (input: SessionCall & { readonly directory?: string }) => Promise<ReadonlyArray<JsonObject>>;
  readonly readSession: (input: SessionCall & { readonly sessionID: string; readonly limit: number; readonly before?: string }) => Promise<JsonObject>;
  readonly sessionChanges: (input: SessionCall & { readonly sessionID: string }) => Promise<JsonObject>;
  readonly createSession: (input: CreateSessionInput) => Promise<CreatedSession>;
  readonly promptSession: (input: SessionCall & { readonly sessionID: string; readonly text: string; readonly model?: SessionModelSelection; readonly agent?: string }) => Promise<{ readonly sessionID: string; readonly messageID: string; readonly directory?: string }>;
  readonly commandSession?: (input: SessionCall & { readonly sessionID: string; readonly name: string; readonly text: string; readonly wait: boolean }) => Promise<{ readonly directory: string; readonly sinceMessageID?: string }>;
  /**
   * Settle probe. `null` means unknown (keep waiting). Must throw `not_found` for a missing session.
   * `sinceMessageID` is the prompt just admitted: the wired probe must not report the session as
   * settled before that turn has started or finished.
   */
  readonly getSessionState: (input: SessionCall & { readonly sessionID: string; readonly directory?: string; readonly sinceMessageID?: string }) => Promise<SessionSettleState | null>;
  readonly stopSession: (input: SessionCall & { readonly sessionID: string }) => Promise<JsonObject>;
  readonly forkSession: (input: SessionCall & { readonly sessionID: string; readonly messageID?: string }) => Promise<JsonObject>;
  readonly updateSession: (input: SessionCall & { readonly sessionID: string; readonly title?: string; readonly pinned?: boolean }) => Promise<JsonObject>;
  readonly archiveSession: (input: SessionCall & { readonly sessionID: string; readonly archived: boolean }) => Promise<JsonObject>;
  readonly setSettled: (input: SessionCall & { readonly sessionID: string; readonly settled: boolean }) => Promise<JsonObject>;
  readonly removeSession: (input: SessionCall & { readonly sessionID: string }) => Promise<JsonObject>;
  readonly importSession: (input: SessionCall & { readonly session: JsonObject }) => Promise<JsonObject>;
  /** Resolves an assistant ID or exact display name; throws `not_found` / `validation_error` (ambiguous). */
  readonly resolveAssistant: (input: { readonly ref: string; readonly signal: AbortSignal }) => Promise<{ readonly assistantID: string; readonly name?: string }>;
  readonly watchSession: (input: SessionCall & { readonly sessionID: string; readonly assistantID: string; readonly directory?: string }) => Promise<JsonObject>;
  readonly configureProjectWatch: (input: {
    readonly projectId: string;
    readonly assistantID: string;
    readonly enabled: boolean;
    readonly instructions?: string;
    readonly qaModel?: SessionModelSelection;
    readonly fixerModel?: SessionModelSelection;
    readonly signal: AbortSignal;
  }) => Promise<JsonObject>;
  /** Poll interval of `wait`; defaults to the scheduled-task settlement interval. */
  readonly waitPollMs?: number;
  /** Test seam; must reject when `signal` aborts. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const DEFAULT_WAIT_POLL_MS = 2_000;
const MAX_CONSECUTIVE_PROBE_FAILURES = 5;
const MAX_PROMPT = 200_000;
const SESSION_STATUSES: ReadonlyArray<string> = ['running', 'idle', 'failed'];

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

/**
 * Provenance of a new session comes from the run context only (spec §5.5); script arguments
 * can neither set nor override ownership markers, and may only opt into/out of outer session
 * list / task-view visibility via `visible`.
 */
export function sessionProvenance(
  ctx: ScriptCallContext,
  visible?: boolean,
): { metadata?: JsonObject; defaultTitle?: string } {
  const isVisible = visible === true;
  if ((ctx.trigger === 'scheduled' || ctx.trigger === 'manual') && ctx.task) {
    const taskName = ctx.task.name.trim();
    return {
      metadata: {
        yuri: {
          scheduledTask: {
            taskID: ctx.task.taskId,
            projectId: ctx.task.projectId,
            runId: ctx.runId,
            ...(isVisible ? { visible: true } : {}),
          },
        },
      },
      ...(isVisible
        ? (taskName ? { defaultTitle: taskName } : {})
        : { defaultTitle: formatScheduledSessionTitle(ctx.task.name) }),
    };
  }
  if (ctx.assistantTrigger) {
    const triggerName = ctx.assistantTrigger.name.trim();
    const causalDepth = (ctx.assistantTrigger.causalDepth ?? 0) + 1;
    return {
      metadata: {
        yuri: {
          assistantTrigger: {
            triggerId: ctx.assistantTrigger.triggerId,
            assistantId: ctx.assistantTrigger.assistantId,
            runId: ctx.runId,
            causalDepth,
            ...(isVisible ? { visible: true } : {}),
          },
          assistant: { assistantID: ctx.assistantTrigger.assistantId },
        },
      },
      ...(isVisible
        ? (triggerName ? { defaultTitle: triggerName } : {})
        : { defaultTitle: formatScheduledSessionTitle(ctx.assistantTrigger.name) }),
    };
  }
  if (ctx.trigger === 'adhoc' && ctx.caller.kind === 'assistant') {
    const assistantID = ctx.caller.assistantID;
    return {
      metadata: {
        yuri: isVisible
          ? { assistant: { assistantID }, assigned: { from: 'contact', assistantID } }
          : { assistant: { assistantID } },
      },
    };
  }
  if (!isVisible) {
    return {
      metadata: { yuri: { script: { runId: ctx.runId, visible: false } } },
    };
  }
  return {};
}

const sessionIdArg = (value: unknown): string => requireToken(value, 'sessionID', 512);

const modelArg = (value: unknown, field: string): SessionModelSelection | undefined => {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return requireToken(value, field, 512);
  if (isPlainObject(value)) {
    optionsArg(value, ['providerID', 'modelID', 'variant', 'name', 'providerName'], field);
    const variant = optionalToken(value.variant, `${field}.variant`, 256);
    return {
      providerID: requireToken(value.providerID, `${field}.providerID`, 256),
      modelID: requireToken(value.modelID, `${field}.modelID`, 256),
      ...(variant ? { variant } : {}),
    };
  }
  throw invalid(`${field} must be "provider/model" or { providerID, modelID, variant? }.`);
};

const sanitizeRow = (row: SessionListRow): JsonObject => ({
  sessionID: row.sessionID,
  title: row.title ?? '',
  directory: row.directory,
  updatedAt: row.updatedAt ?? 0,
  status: row.status,
  settled: row.settled === true,
  pinned: row.pinned === true,
  archivedAt: typeof row.archivedAt === 'number' ? row.archivedAt : null,
  ...(row.target ? { target: row.target as unknown as JsonValue } : {}),
});

export function makeSessionsHandlers(deps: SessionsHandlerDeps): ScriptHandlerMap {
  const sleep = deps.sleep ?? defaultSleep;
  const pollMs = deps.waitPollMs ?? DEFAULT_WAIT_POLL_MS;

  const optionsAt = (args: ReadonlyArray<JsonValue>, index: number, allowed: ReadonlyArray<string>, label: string) =>
    optionsArg(args[index], allowed, label);

  /** No deadline: model generation may take arbitrarily long. Only the run signal ends the wait. */
  const waitForSettle = async (
    input: { sessionID: string; directory?: string; sinceMessageID?: string; target?: ExecutionTarget },
    signal: AbortSignal,
  ): Promise<JsonObject> => {
    let failures = 0;
    for (;;) {
      signal.throwIfAborted();
      let state: SessionSettleState | null = null;
      try {
        state = await deps.getSessionState({
          sessionID: input.sessionID,
          ...(input.directory ? { directory: input.directory } : {}),
          ...(input.sinceMessageID ? { sinceMessageID: input.sinceMessageID } : {}),
          ...withTarget(input.target),
          signal,
        });
        failures = 0;
      } catch (error) {
        signal.throwIfAborted();
        if ((error as { code?: unknown } | null)?.code === 'not_found') {
          throw new ScriptCallError('not_found', `No coding session ${input.sessionID} was found.`);
        }
        failures += 1;
        if (failures >= MAX_CONSECUTIVE_PROBE_FAILURES) throw asScriptError(error);
      }
      if (state && state.settled === true && state.hasActiveChildren !== true) {
        return {
          sessionID: input.sessionID,
          status: state.status === 'failed' ? 'failed' : 'idle',
          ...(state.status === 'failed' ? { error: state.error ?? 'session failed' } : {}),
          ...(state.outputSummary ? { outputSummary: state.outputSummary } : {}),
        };
      }
      await sleep(pollMs, signal);
    }
  };

  const sessionAndTarget = (args: ReadonlyArray<JsonValue>, usage: string, extraKeys: ReadonlyArray<string> = []) => {
    requireArgCount(args, 1, 2, usage);
    const sessionID = sessionIdArg(args[0]);
    const options = optionsAt(args, 1, ['target', ...extraKeys], usage);
    return { sessionID, options, target: parseTarget(options.target) };
  };

  const simpleSessionOp = (
    name: string,
    run: (input: SessionCall & { sessionID: string }) => Promise<JsonObject>,
  ) => async (args: ReadonlyArray<JsonValue>, ctx: ScriptCallContext): Promise<JsonValue> => {
    const { sessionID, target } = sessionAndTarget(args, `${name}(sessionID, { target? })`);
    return guarded(() => run({ sessionID, ...withTarget(target), signal: ctx.signal }));
  };

  const failIfUnsuccessful = (result: JsonObject) => {
    if (result.status === 'failed') throw new ScriptCallError('session_failed', String(result.error ?? 'session failed'));
    return result;
  };

  return {
    'sessions.list': async (args, ctx) => {
      requireArgCount(args, 0, 1, 'sessions.list({ project?, directory?, query?, status?, settled?, limit?, cursor?, target? })');
      const options = optionsAt(args, 0, ['project', 'directory', 'query', 'status', 'settled', 'limit', 'cursor', 'target'], 'sessions.list');
      const target = parseTarget(options.target);
      const directory = await resolveScopeDirectory(deps.resolveDirectory, options, target, ctx.signal, false);
      const query = optionalString(options.query, 'query', 256);
      if (options.status !== undefined && (typeof options.status !== 'string' || !SESSION_STATUSES.includes(options.status))) {
        throw invalid('status must be one of running, idle, failed.');
      }
      const settled = optionalBoolean(options.settled, 'settled');
      const limit = optionalInteger(options.limit, 'limit', 1, 100) ?? 20;
      const cursor = optionalToken(options.cursor, 'cursor', 4096);
      const listed = await guarded(() =>
        deps.listSessions({
          ...(directory ? { directory } : {}),
          ...(query ? { query } : {}),
          ...(options.status ? { status: options.status as SessionListStatus } : {}),
          ...(settled !== undefined ? { settled } : {}),
          limit,
          ...(cursor ? { cursor } : {}),
          ...withTarget(target),
          signal: ctx.signal,
        }),
      );
      return { items: listed.items.map(sanitizeRow), nextCursor: listed.nextCursor ?? null };
    },

    'sessions.active': async (args, ctx) => {
      requireArgCount(args, 0, 1, 'sessions.active({ directory?, target? })');
      const options = optionsAt(args, 0, ['directory', 'target'], 'sessions.active');
      const target = parseTarget(options.target);
      const directory = optionalToken(options.directory, 'directory');
      const items = await guarded(() =>
        deps.listActiveSessions({ ...(directory ? { directory } : {}), ...withTarget(target), signal: ctx.signal }),
      );
      return { items: [...items] };
    },

    'sessions.read': async (args, ctx) => {
      const { sessionID, options, target } = sessionAndTarget(args, 'sessions.read(sessionID, { limit?, before?, target? })', ['limit', 'before']);
      const limit = optionalInteger(options.limit, 'limit', 1, 50) ?? 20;
      const before = optionalToken(options.before, 'before', 2048);
      return guarded(() =>
        deps.readSession({ sessionID, limit, ...(before ? { before } : {}), ...withTarget(target), signal: ctx.signal }),
      );
    },

    'sessions.changes': simpleSessionOp('sessions.changes', (input) => deps.sessionChanges(input)),
    'sessions.stop': simpleSessionOp('sessions.stop', (input) => deps.stopSession(input)),
    'sessions.remove': simpleSessionOp('sessions.remove', (input) => deps.removeSession(input)),
    'sessions.archive': simpleSessionOp('sessions.archive', (input) => deps.archiveSession({ ...input, archived: true })),
    'sessions.unarchive': simpleSessionOp('sessions.unarchive', (input) => deps.archiveSession({ ...input, archived: false })),

    'sessions.fork': async (args, ctx) => {
      const { sessionID, options, target } = sessionAndTarget(args, 'sessions.fork(sessionID, { messageID?, target? })', ['messageID']);
      const messageID = optionalToken(options.messageID, 'messageID', 512);
      return guarded(() =>
        deps.forkSession({ sessionID, ...(messageID ? { messageID } : {}), ...withTarget(target), signal: ctx.signal }),
      );
    },

    'sessions.update': async (args, ctx) => {
      const { sessionID, options, target } = sessionAndTarget(args, 'sessions.update(sessionID, { title?, pinned?, target? })', ['title', 'pinned']);
      const title = optionalString(options.title, 'title', 500);
      const pinned = optionalBoolean(options.pinned, 'pinned');
      if (title === undefined && pinned === undefined) throw invalid('Pass title and/or pinned.');
      return guarded(() =>
        deps.updateSession({ sessionID, ...(title !== undefined ? { title } : {}), ...(pinned !== undefined ? { pinned } : {}), ...withTarget(target), signal: ctx.signal }),
      );
    },

    'sessions.settle': simpleSessionOp('sessions.settle', (input) => deps.setSettled({ ...input, settled: true })),
    'sessions.unsettle': simpleSessionOp('sessions.unsettle', (input) => deps.setSettled({ ...input, settled: false })),

    'sessions.import': async (args, ctx) => {
      requireArgCount(args, 1, 2, 'sessions.import(session, { target? })');
      const session = args[0];
      const target = parseTarget(optionsAt(args, 1, ['target'], 'sessions.import').target);
      if (!isPlainObject(session) || !validImportSessionInput(session, !!target)) throw invalid('Invalid session import input.');
      return guarded(() => deps.importSession({ session, ...withTarget(target), signal: ctx.signal }));
    },

    'sessions.wait': async (args, ctx) => {
      const { sessionID, options, target } = sessionAndTarget(args, 'sessions.wait(sessionID, { failOnError?, target? })', ['failOnError']);
      const failOnError = optionalBoolean(options.failOnError, 'failOnError') ?? true;
      return guarded(async () => {
        const settled = await waitForSettle({ sessionID, ...withTarget(target) }, ctx.signal);
        return failOnError ? failIfUnsuccessful(settled) : settled;
      });
    },

    'sessions.command': async (args, ctx) => {
      requireArgCount(args, 2, 3, 'sessions.command(sessionID, { name, arguments? }, { wait?, failOnError?, target? })');
      const sessionID = sessionIdArg(args[0]);
      const command = optionsAt(args, 1, ['name', 'arguments'], 'command');
      const options = optionsAt(args, 2, ['wait', 'failOnError', 'target'], 'sessions.command');
      const name = requireToken(command.name, 'command.name', 256);
      const text = command.arguments ?? '';
      if (typeof text !== 'string' || text.length > MAX_PROMPT) throw invalid('command.arguments must be a string within the prompt limit.');
      const wait = optionalBoolean(options.wait, 'wait') ?? false;
      const failOnError = optionalBoolean(options.failOnError, 'failOnError') ?? true;
      const target = parseTarget(options.target);
      const input = { sessionID, ...withTarget(target) };
      return guarded(async () => {
        if (!deps.commandSession) throw new ScriptCallError('unsupported', 'Session commands are unavailable.');
        const admitted = await deps.commandSession({ ...input, name, text, wait, signal: ctx.signal });
        const result = { sessionID, directory: admitted.directory, ...(target ? { target: target as unknown as JsonValue } : {}) };
        if (!wait) return result;
        const settled = await waitForSettle({ ...input, ...admitted }, ctx.signal);
        return { ...result, ...(failOnError ? failIfUnsuccessful(settled) : settled) };
      });
    },

    'sessions.prompt': async (args, ctx) => {
      requireArgCount(args, 2, 3, 'sessions.prompt(sessionID, text, { wait?, failOnError?, target?, model?, agent? })');
      const sessionID = sessionIdArg(args[0]);
      const text = requireString(args[1], 'text', MAX_PROMPT);
      const options = optionsAt(args, 2, ['wait', 'target', 'model', 'agent', 'failOnError'], 'sessions.prompt');
      const wait = optionalBoolean(options.wait, 'wait') ?? false;
      const failOnError = optionalBoolean(options.failOnError, 'failOnError') ?? true;
      const model = modelArg(options.model, 'model');
      const agent = optionalToken(options.agent, 'agent', 256);
      const target = parseTarget(options.target);
      return guarded(async () => {
        ctx.signal.throwIfAborted();
        const admitted = await deps.promptSession({ sessionID, text, ...(model ? { model } : {}), ...(agent ? { agent } : {}), ...withTarget(target), signal: ctx.signal });
        const base: JsonObject = {
          sessionID: admitted.sessionID,
          messageID: admitted.messageID,
          ...(admitted.directory ? { directory: admitted.directory } : {}),
          ...(target ? { target: target as unknown as JsonValue } : {}),
        };
        if (!wait) return base;
        const settled = await waitForSettle(
          { sessionID: admitted.sessionID, ...(admitted.directory ? { directory: admitted.directory } : {}), sinceMessageID: admitted.messageID, ...withTarget(target) },
          ctx.signal,
        );
        return { ...base, ...(failOnError ? failIfUnsuccessful(settled) : settled) };
      });
    },

    'sessions.create': async (args, ctx) => {
      requireArgCount(args, 1, 1, 'sessions.create({ project | directory, prompt?, title?, model?, agent?, variant?, branch?, reuse?, reportTo?, wait?, failOnError?, visible?, target? })');
      const options = optionsAt(
        args,
        0,
          ['project', 'directory', 'prompt', 'title', 'model', 'agent', 'variant', 'branch', 'reuse', 'reuseFallback', 'reportTo', 'wait', 'failOnError', 'visible', 'target'],
        'sessions.create',
      );
      const target = parseTarget(options.target);
      const project = optionalToken(options.project, 'project', 256);
      const reuse = optionalToken(options.reuse, 'reuse', 512);
      const reuseFallback = optionalBoolean(options.reuseFallback, 'reuseFallback') ?? false;
      const prompt = optionalString(options.prompt, 'prompt', MAX_PROMPT);
      const title = optionalString(options.title, 'title', 256);
      const model = modelArg(options.model, 'model');
      const agent = optionalToken(options.agent, 'agent', 256);
      // An explicit top-level variant wins over the one carried by a `models.pick` result.
      const variant =
        optionalToken(options.variant, 'variant', 256) ??
        (model && typeof model === 'object' ? model.variant : undefined);
      const branch = optionalToken(options.branch, 'branch', 256);
      const reportTo = optionalString(options.reportTo, 'reportTo', 256);
      const wait = optionalBoolean(options.wait, 'wait') ?? false;
      const failOnError = optionalBoolean(options.failOnError, 'failOnError') ?? true;
      const visible = optionalBoolean(options.visible, 'visible');
      if (reuse && !prompt && !reuseFallback) throw invalid('prompt is required when reuse continues an existing session.');
      if (wait && !prompt) throw invalid('wait requires a prompt: a session without a prompt never runs.');
      if (reuse && branch) throw invalid('branch cannot be combined with reuse.');

      const hasScope = options.project !== undefined || options.directory !== undefined;
      if ((!reuse || reuseFallback) && !hasScope) throw invalid('project or directory is required.');
      const directory = hasScope ? await resolveScopeDirectory(deps.resolveDirectory, options, target, ctx.signal, true) : undefined;

      ctx.signal.throwIfAborted();
      const assistant = reportTo ? await guarded(() => deps.resolveAssistant({ ref: reportTo, signal: ctx.signal })) : null;

      // Provenance is bound to the run context; a continued session keeps its own metadata and title.
      const provenance = !reuse || reuseFallback ? sessionProvenance(ctx, visible) : {};
      const effectiveTitle = title ?? provenance.defaultTitle;

      const created = await guarded(() =>
        deps.createSession({
          ...(directory ? { directory } : {}),
          ...(project ? { project } : {}),
          ...(reuse ? { reuse } : {}),
          ...(reuseFallback ? { reuseFallback } : {}),
          ...(prompt ? { prompt } : {}),
          ...(effectiveTitle ? { title: effectiveTitle } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(agent ? { agent } : {}),
          ...(variant ? { variant } : {}),
          ...(branch ? { branch } : {}),
          ...(provenance.metadata ? { metadata: provenance.metadata } : {}),
          ...withTarget(target),
          signal: ctx.signal,
        }),
      );

      if (ctx.task && !target) await ctx.linkSession?.(created.sessionID, created.directory);

      const result: JsonObject = {
        sessionID: created.sessionID,
        directory: created.directory,
        ...(created.title ? { title: created.title } : {}),
        ...(created.messageID ? { messageID: created.messageID } : {}),
        reused: created.reused ?? Boolean(reuse && !reuseFallback),
        status: prompt ? 'running' : 'idle',
        ...(target ? { target: target as unknown as JsonValue } : {}),
      };

      if (assistant) {
        try {
          await deps.watchSession({
            sessionID: created.sessionID,
            assistantID: assistant.assistantID,
            directory: created.directory,
            ...withTarget(target),
            signal: ctx.signal,
          });
          result.reportTo = { assistantID: assistant.assistantID, ...(assistant.name ? { name: assistant.name } : {}) };
        } catch (error) {
          ctx.signal.throwIfAborted();
          // The session exists and already runs; surface the follow-up failure instead of hiding it.
          const code = (error as { code?: unknown } | null)?.code;
          result.watchError = { code: typeof code === 'string' ? code : 'upstream_error', message: 'Automatic follow-up was not registered.' };
        }
      }

      if (wait) {
        const settled = await guarded(() =>
          waitForSettle(
            { sessionID: created.sessionID, directory: created.directory, ...(created.messageID ? { sinceMessageID: created.messageID } : {}), ...withTarget(target) },
            ctx.signal,
          ),
        );
        return { ...result, ...(failOnError ? failIfUnsuccessful(settled) : settled) };
      }
      return result;
    },

    'sessions.watch': async (args, ctx) => {
      requireArgCount(args, 2, 3, 'sessions.watch(sessionID, assistant, { target? })');
      const sessionID = sessionIdArg(args[0]);
      const ref = requireString(args[1], 'assistant', 256);
      const options = optionsAt(args, 2, ['target'], 'sessions.watch');
      const target = parseTarget(options.target);
      return guarded(async () => {
        const assistant = await deps.resolveAssistant({ ref, signal: ctx.signal });
        return deps.watchSession({ sessionID, assistantID: assistant.assistantID, ...withTarget(target), signal: ctx.signal });
      });
    },

    'sessions.watchProject': async (args, ctx) => {
      requireArgCount(args, 3, 3, 'sessions.watchProject(projectId, assistant, { enabled, instructions?, qaModel?, fixerModel? })');
      const projectId = requireToken(args[0], 'projectId', 256);
      const ref = requireString(args[1], 'assistant', 256);
      const options = optionsAt(args, 2, ['enabled', 'instructions', 'qaModel', 'fixerModel'], 'sessions.watchProject');
      const enabled = optionalBoolean(options.enabled, 'enabled');
      if (enabled === undefined) throw invalid('enabled is required.');
      const instructions = optionalString(options.instructions, 'instructions', MAX_PROMPT);
      if (enabled && !instructions) throw invalid('instructions is required when enabling a project watch.');
      const qaModel = modelArg(options.qaModel, 'qaModel');
      const fixerModel = modelArg(options.fixerModel, 'fixerModel');
      return guarded(async () => {
        const assistant = await deps.resolveAssistant({ ref, signal: ctx.signal });
        return deps.configureProjectWatch({
          projectId,
          assistantID: assistant.assistantID,
          enabled,
          ...(instructions ? { instructions } : {}),
          ...(qaModel !== undefined ? { qaModel } : {}),
          ...(fixerModel !== undefined ? { fixerModel } : {}),
          signal: ctx.signal,
        });
      });
    },
  };
}
