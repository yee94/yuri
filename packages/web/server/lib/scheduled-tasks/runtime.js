import crypto from 'node:crypto';
import { DateTime } from 'luxon';
import parser from 'cron-parser';
import { makeOpenCodeV2Client } from '../opencode/v2-client.js';
import { getNativeSessionGoal } from '../opencode/native-goal.js';
import { readSessionFamilyActivity } from '../notifications/family-completion-gate.js';
import { buildScheduledTaskMetadata } from '../session-metadata/system-session.js';
import { SCHEDULED_SLOT_CLAIMED_CODE } from './run-history-store.js';
import {
  CREATE_PHASE_DEADLINE_MS,
  createRunDeliveryFetch,
  formatAssistantFailure,
} from './create-delivery.js';

const DEFAULT_GLOBAL_CONCURRENCY = 4;
const DEFAULT_PROJECT_CONCURRENCY = 2;
const DEFAULT_MAX_RUN_MS = 2 * 60 * 60 * 1000;
const JITTER_MAX_MS = 2_000;
const TASK_TITLE_MAX_LENGTH = 120;
const SCHEDULED_TITLE_PREFIX = '[Scheduled] ';
const TASK_DUE_SLACK_MS = 5_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const PROJECT_SYNC_RETRY_DELAY_MS = 1_000;
const MAX_PROJECT_SYNC_RETRIES = 3;
/** Poll interval while waiting for the OpenCode session turn (or goal) to settle. */
const SESSION_SETTLEMENT_POLL_MS = 1_000;
/**
 * Latest-side message page for settlement. order=desc + bounded limit — never
 * order=asc page-0 + at(-1), which reads an old page once the session exceeds
 * the limit.
 */
const SESSION_SETTLEMENT_MESSAGE_LIMIT = 50;
/** Goal terminal statuses — active/paused mean the run is still open. */
const GOAL_TERMINAL_STATUSES = new Set(['complete', 'paused']);
/** Assistant finish values that are real terminal success (not tool-calls mid-loop). */
const ASSISTANT_SUCCESS_FINISH = new Set(['stop']);
/** Assistant finish values that are terminal failure without an error object. */
const ASSISTANT_ERROR_FINISH = new Set(['error', 'length', 'content-filter']);

const buildTaskKey = (projectID, taskID) => `${projectID}:${taskID}`;

const parseTimeParts = (time) => {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(typeof time === 'string' ? time : '');
  if (!match) {
    return null;
  }
  return {
    hour: Number(match[1]),
    minute: Number(match[2]),
  };
};

const applyTimeToDate = (baseDateTime, time) => {
  const parsed = parseTimeParts(time);
  if (!parsed) {
    return null;
  }
  return baseDateTime.set({
    hour: parsed.hour,
    minute: parsed.minute,
    second: 0,
    millisecond: 0,
  });
};

const resolveScheduleTimes = (schedule) => {
  const times = [];
  if (Array.isArray(schedule?.times)) {
    for (const candidate of schedule.times) {
      if (typeof candidate === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(candidate)) {
        times.push(candidate);
      }
    }
  }
  if (times.length === 0 && typeof schedule?.time === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(schedule.time)) {
    times.push(schedule.time);
  }
  return Array.from(new Set(times)).sort((a, b) => a.localeCompare(b));
};

const weekdayAsZeroBased = (dateTime) => {
  if (!dateTime || typeof dateTime.weekday !== 'number') {
    return null;
  }
  return dateTime.weekday % 7;
};

const safeErrorMessage = (error, maxLength = 2_000) => {
  const raw = error instanceof Error
    ? (error.message || String(error))
    : String(error ?? 'Unknown error');
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'Unknown error';
  }
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
};

export const parseScheduledCommandPrompt = (prompt) => {
  if (typeof prompt !== 'string') {
    return null;
  }

  const trimmed = prompt.trim();
  if (!trimmed.startsWith('/')) {
    return null;
  }

  const firstLine = trimmed.split(/\r?\n/, 1)[0] || '';
  const [head, ...tail] = firstLine.split(/\s+/);
  const commandName = (head || '').slice(1).trim();
  if (!commandName) {
    return null;
  }

  return {
    command: commandName,
    arguments: tail.join(' ').trim(),
  };
};

export const computeNextRunAt = (task, nowMs = Date.now()) => {
  if (!task?.enabled) {
    return null;
  }

  const schedule = task.schedule;
  if (!schedule || typeof schedule !== 'object') {
    return null;
  }

  const zone = typeof schedule.timezone === 'string' && schedule.timezone.trim().length > 0
    ? schedule.timezone.trim()
    : DateTime.local().zoneName;

  const now = DateTime.fromMillis(nowMs, { zone });
  if (!now.isValid) {
    return null;
  }

  if (schedule.kind === 'daily') {
    const times = resolveScheduleTimes(schedule);
    if (times.length === 0) {
      return null;
    }
    const minAllowed = now.plus({ milliseconds: TASK_DUE_SLACK_MS });

    for (const time of times) {
      const candidateToday = applyTimeToDate(now, time);
      if (!candidateToday || !candidateToday.isValid) {
        continue;
      }
      if (candidateToday > minAllowed) {
        return candidateToday.toMillis();
      }
    }

    const tomorrow = now.plus({ days: 1 });
    const firstTomorrow = applyTimeToDate(tomorrow, times[0]);
    return firstTomorrow?.isValid ? firstTomorrow.toMillis() : null;
  }

  if (schedule.kind === 'weekly') {
    if (!Array.isArray(schedule.weekdays) || schedule.weekdays.length === 0) {
      return null;
    }
    const times = resolveScheduleTimes(schedule);
    if (times.length === 0) {
      return null;
    }
    const weekdaysSet = new Set(schedule.weekdays);
    const minAllowed = now.plus({ milliseconds: TASK_DUE_SLACK_MS });

    for (let dayOffset = 0; dayOffset <= 14; dayOffset += 1) {
      const dayCandidate = now.plus({ days: dayOffset });
      const zeroBasedWeekday = weekdayAsZeroBased(dayCandidate);
      if (zeroBasedWeekday === null || !weekdaysSet.has(zeroBasedWeekday)) {
        continue;
      }
      for (const time of times) {
        const withTime = applyTimeToDate(dayCandidate, time);
        if (!withTime || !withTime.isValid) {
          continue;
        }
        if (withTime > minAllowed) {
          return withTime.toMillis();
        }
      }
    }
    return null;
  }

  if (schedule.kind === 'once') {
    if (typeof schedule.date !== 'string' || typeof schedule.time !== 'string') {
      return null;
    }

    const parsed = DateTime.fromFormat(
      `${schedule.date} ${schedule.time}`,
      'yyyy-LL-dd HH:mm',
      { zone },
    );
    if (!parsed.isValid) {
      return null;
    }

    const minAllowed = now.plus({ milliseconds: TASK_DUE_SLACK_MS });
    if (parsed <= minAllowed) {
      return null;
    }

    return parsed.toMillis();
  }

  if (schedule.kind === 'cron') {
    try {
      const iterator = parser.parseExpression(schedule.cron, {
        tz: zone,
        currentDate: new Date(nowMs),
      });
      return iterator.next().getTime();
    } catch {
      return null;
    }
  }

  return null;
};

export const formatScheduledSessionTitle = (task, nowMs = Date.now()) => {
  const timezone = typeof task?.schedule?.timezone === 'string' && task.schedule.timezone.trim().length > 0
    ? task.schedule.timezone.trim()
    : DateTime.local().zoneName;
  const stamp = DateTime.fromMillis(nowMs, { zone: timezone }).toFormat('yyyy-LL-dd HH:mm');
  const taskName = typeof task?.name === 'string' && task.name.trim().length > 0
    ? task.name.trim()
    : 'Schedule';
  const suffix = ` ${stamp}`;
  const maxTaskNameLength = Math.max(
    1,
    TASK_TITLE_MAX_LENGTH - SCHEDULED_TITLE_PREFIX.length - suffix.length,
  );
  const trimmedName = taskName.length > maxTaskNameLength
    ? taskName.slice(0, maxTaskNameLength)
    : taskName;
  return `${SCHEDULED_TITLE_PREFIX}${trimmedName}${suffix}`;
};

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) {
    reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    return;
  }
  const timer = setTimeout(() => {
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    resolve();
  }, ms);
  const onAbort = () => {
    clearTimeout(timer);
    reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }
});

const readMessageInfo = (entry) => {
  if (!entry || typeof entry !== 'object') return null;
  // SessionMessageInfo is the entry itself; tolerate projected { info, parts }.
  if (entry.info && typeof entry.info === 'object') {
    return entry.info;
  }
  return entry;
};

const formatAssistantError = (error) => formatAssistantFailure(error);

const isAssistantMessage = (info) => (
  info
  && typeof info === 'object'
  && (info.type === 'assistant' || info.role === 'assistant')
);

const isUserMessage = (info) => (
  info
  && typeof info === 'object'
  && (info.type === 'user' || info.role === 'user')
);

/**
 * Classify the newest message on a latest-side page.
 * - finish tool-calls is mid-loop, never success
 * - incomplete (no time.completed) is never success
 * - model-switched / non-assistant tails are not success
 * - native idle outcomes settle the execution; older servers use assistant finish
 */
const classifyMessageTail = (messages, executionError = null) => {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { outcome: 'unknown' };
  }
  // order=desc contract: index 0 is the newest message on this page.
  // Do not re-rank by time.created — that reintroduces the old-page bug when
  // a bounded page mixes ages (and fixtures / clock skew can invert created).
  const latest = readMessageInfo(messages[0]);
  if (!latest) {
    return { outcome: 'unknown' };
  }
  if (latest.type === 'idle') {
    if (latest.outcome === 'succeeded') {
      return { outcome: 'success' };
    }
    if (latest.outcome === 'failed') {
      if (executionError) {
        return { outcome: 'error', error: executionError };
      }
      // Idle has no error payload. Only inspect this turn on the bounded page.
      for (let index = 1; index < messages.length; index += 1) {
        const info = readMessageInfo(messages[index]);
        if (info?.type === 'idle') break;
        if (isAssistantMessage(info) && info.error) {
          return { outcome: 'error', error: formatAssistantError(info.error) };
        }
      }
    }
    if (latest.outcome === 'failed' || latest.outcome === 'interrupted') {
      return { outcome: 'error', error: `session execution ${latest.outcome}` };
    }
    return { outcome: 'unknown' };
  }
  if (isAssistantMessage(latest)) {
    if (latest.error) {
      return {
        outcome: 'error',
        error: formatAssistantError(latest.error),
      };
    }
    const finish = typeof latest.finish === 'string' ? latest.finish.trim() : '';
    if (finish === 'tool-calls') {
      // Model paused for tools — not a successful run terminal.
      return { outcome: 'busy' };
    }
    if (ASSISTANT_ERROR_FINISH.has(finish)) {
      return {
        outcome: 'error',
        error: finish === 'error' ? 'assistant error' : `assistant finish ${finish}`,
      };
    }
    if (latest.time?.completed && (!finish || ASSISTANT_SUCCESS_FINISH.has(finish))) {
      return { outcome: 'success' };
    }
    // Incomplete assistant (no completed, or unknown finish) — not success.
    return { outcome: 'busy' };
  }
  if (isUserMessage(latest)) {
    return { outcome: 'awaiting_assistant', lastInfo: latest };
  }
  // model-switched, compaction, system, etc. — not a success terminal.
  return { outcome: 'busy' };
};

const listLatestMessages = async (client, sessionID, requestOptions) => {
  if (typeof client?.message?.list !== 'function') {
    return null;
  }
  const messagesResult = await client.message.list({
    sessionID,
    limit: SESSION_SETTLEMENT_MESSAGE_LIMIT,
    order: 'desc',
  }, requestOptions);
  return Array.isArray(messagesResult?.data) ? messagesResult.data : null;
};


/**
 * Single-shot session outcome for post-run continuation (no polling).
 * Native Goal: complete → success; paused → error; all other or failed reads
 * stay unknown. Never infer Goal completion from first-turn assistant history.
 * Non-goal: session.active failure stays unknown; latest-side assistant tail
 * must be a real terminal (finish tool-calls / incomplete / model-switch ≠
 * success). History rows are never rewritten here.
 */
const SESSION_NOT_FOUND_ERROR = 'session not found';

// Real `@opencode/client` throws declared errors by `_tag`; transport failures never match.
const isSessionNotFoundError = (error) => {
  if (!error || typeof error !== 'object') return false;
  if ((error._tag ?? error.name) === 'SessionNotFoundError') return true;
  return Number(error.status ?? error.statusCode ?? error.response?.status) === 404;
};

const isSessionFamilyBusy = async (client, sessionID, requestOptions) => {
  const activeMap = await client.session.active(requestOptions);
  if (!activeMap || typeof activeMap !== 'object' || Array.isArray(activeMap)) {
    throw new Error('Unknown session activity');
  }
  if (Object.prototype.hasOwnProperty.call(activeMap, sessionID)) return true;
  const { activeRoots } = await readSessionFamilyActivity({
    loadActiveSessionIds: () => Object.keys(activeMap),
    loadParent: async (id) => {
      if (id === sessionID) return null;
      const session = await client.session.get({ sessionID: id }, requestOptions);
      if (!session || session.id !== id || session.error) throw new Error('Unknown session ancestry');
      return session.parentID ?? null;
    },
  });
  return activeRoots.has(sessionID);
};

const snapshotSessionOutcome = async ({
  client,
  sessionID,
  projectPath,
  goalEnabled,
  signal,
}) => {
  const requestOptions = signal ? { signal } : undefined;

  try {
    if (await isSessionFamilyBusy(client, sessionID, requestOptions)) return { outcome: 'busy' };
  } catch (error) {
    if (signal?.aborted) throw error;
    // Activity or ancestry failure stays unknown, never idle-success.
    return { outcome: 'busy' };
  }

  if (goalEnabled) {
    const classifyGoal = (goal) => {
      if (goal && GOAL_TERMINAL_STATUSES.has(goal.status)) {
        if (goal.status === 'complete') {
          return { outcome: 'success' };
        }
        return {
          outcome: 'error',
          error: goal.reason || `goal ${goal.status}`,
        };
      }
      return null;
    };

    try {
      const classified = classifyGoal(await getNativeSessionGoal(client, sessionID, projectPath, signal));
      if (classified) return classified;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (isSessionNotFoundError(error)) return { outcome: 'error', error: SESSION_NOT_FOUND_ERROR };
    }
    return { outcome: 'busy' };
  }

  try {
    const messages = await listLatestMessages(client, sessionID, requestOptions);
    if (!messages) {
      return { outcome: 'busy' };
    }
    const classified = classifyMessageTail(messages);
    if (classified.outcome === 'success' || classified.outcome === 'error') {
      return classified;
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    // Upstream confirmed the session is gone: terminal, or recovery polls it forever.
    if (isSessionNotFoundError(error)) {
      return { outcome: 'error', error: SESSION_NOT_FOUND_ERROR };
    }
  }

  return { outcome: 'busy' };
};

const parseSessionEventPhase = (event) => {
  const payload = event?.payload?.payload ?? event?.payload;
  // Accept bridge `{ properties }` and native v2 `{ data }` envelopes.
  const properties = (payload?.properties && typeof payload.properties === 'object')
    ? payload.properties
    : ((payload?.data && typeof payload.data === 'object') ? payload.data : null);
  const sessionID = typeof properties?.sessionID === 'string' ? properties.sessionID : '';
  if (!sessionID) {
    return { phase: '', sessionID: '' };
  }
  // Ticket 07: shutdown interrupt is not an idle terminal — keep run open.
  if (payload?.type === 'session.execution.interrupted' && properties?.reason === 'shutdown') {
    return { phase: 'busy', sessionID };
  }
  if (payload?.type === 'session.idle' || payload?.type === 'session.execution.succeeded') {
    return { phase: 'idle', sessionID };
  }
  if (payload?.type === 'session.execution.failed') {
    return { phase: 'error', sessionID, error: properties.error ? formatAssistantError(properties.error) : null };
  }
  if (payload?.type === 'session.execution.interrupted') {
    // user / superseded / inactivity — claim released; treat as idle for settlement.
    return { phase: 'idle', sessionID };
  }
  if (payload?.type === 'session.status') {
    const type = properties?.status?.type ?? properties?.info?.type;
    if (type === 'idle') {
      return { phase: 'idle', sessionID };
    }
    if (type === 'busy' || type === 'retry') {
      return { phase: 'busy', sessionID };
    }
  }
  return { phase: '', sessionID };
};

export const isScheduledTasksRuntimeEnabled = (env = process.env) => env.NODE_ENV !== 'development'
  && !['1', 'true'].includes(String(env.YURI_ELECTRON_DEV ?? '').trim().toLowerCase());

export const createScheduledTasksRuntime = (deps) => {
  const {
    projectConfigRuntime,
    listProjects,
    buildOpenCodeUrl,
    getOpenCodeAuthHeaders,
    waitForOpenCodeReady,
    emitTaskRunEvent,
    notifyTaskRun,
    runHistoryStore = null,
    env = process.env,
    logger = console,
    maxGlobalConcurrency = DEFAULT_GLOBAL_CONCURRENCY,
    maxProjectConcurrency = DEFAULT_PROJECT_CONCURRENCY,
    maxRunDurationMs = DEFAULT_MAX_RUN_MS,
    /** Create-phase cap. Clamped below 60s. Watchdog abort still wins. */
    createPhaseDeadlineMs = CREATE_PHASE_DEADLINE_MS,
    /** Host store write: (sessionId, patch) => Promise — required for sidebar isolation */
    persistSessionMetadata = null,
    /**
     * After Host isolation metadata is committed. Used to drop the session
     * from the sidebar index immediately (do not wait for the next list sync).
     * @type {null | ((event: { sessionID: string, directory?: string, metadata: object }) => void)}
     */
    onSystemSessionPersisted = null,
  } = deps;

  if (!isScheduledTasksRuntimeEnabled(env)) {
    const disabled = () => { throw new Error('Scheduled tasks are disabled in development.'); };
    return {
      start: async () => {},
      stop: () => {},
      syncAllProjects: async () => {},
      syncProject: async () => disabled(),
      runNow: async () => ({ ok: false, disabled: true, error: 'Scheduled tasks are disabled in development.' }),
      observeSessionEvent: async () => {},
      setTaskResultHandler: () => () => {},
      getStatus: () => ({
        disabled: true,
        hasEnabledScheduledTasks: false,
        hasRunningScheduledTasks: false,
        enabledScheduledTasksCount: 0,
        runningScheduledTasksCount: 0,
      }),
    };
  }

  let started = false;
  let historyRecoveryController = null;
  let historyRecoveryTimer = null;
  let taskRecoveryCursor = null;
  const tasksByProject = new Map();
  const projectPathByID = new Map();
  const timersByTaskKey = new Map();
  const projectSyncRetriesByProjectID = new Map();
  const queuedTaskKeys = new Set();
  const runningTaskKeys = new Set();
  const runningCountByProject = new Map();
  let runningGlobalCount = 0;
  const queue = [];
  /** sessionID → { projectID, taskID } for post-run continuation correction. */
  const lastSessionOwners = new Map();
  // Register before dispatch; retain only active runs and release in finally.
  const executionErrorsBySession = new Map();

  const rememberLastSession = (projectID, task) => {
    const sessionID = task?.state?.lastSessionId;
    if (typeof sessionID !== 'string' || !sessionID || !task?.id) {
      return;
    }
    lastSessionOwners.set(sessionID, { projectID, taskID: task.id });
  };

  const forgetLastSessionsForProject = (projectID) => {
    for (const [sessionID, owner] of [...lastSessionOwners.entries()]) {
      if (owner.projectID === projectID) {
        lastSessionOwners.delete(sessionID);
      }
    }
  };

  const forgetLastSessionIfOwned = (projectID, taskID, sessionID) => {
    if (typeof sessionID !== 'string' || !sessionID) {
      return;
    }
    const owner = lastSessionOwners.get(sessionID);
    if (owner?.projectID === projectID && owner?.taskID === taskID) {
      lastSessionOwners.delete(sessionID);
    }
  };

  const clearTimerForKey = (taskKey) => {
    const timer = timersByTaskKey.get(taskKey);
    if (timer) {
      clearTimeout(timer);
      timersByTaskKey.delete(taskKey);
    }
  };

  const clearProjectTimers = (projectID) => {
    const tasks = tasksByProject.get(projectID);
    if (!tasks) {
      return;
    }
    for (const task of tasks.values()) {
      clearTimerForKey(buildTaskKey(projectID, task.id));
      queuedTaskKeys.delete(buildTaskKey(projectID, task.id));
    }
  };

  const clearProjectSyncRetry = (projectID) => {
    const retry = projectSyncRetriesByProjectID.get(projectID);
    if (retry?.timer) {
      clearTimeout(retry.timer);
    }
    projectSyncRetriesByProjectID.delete(projectID);
  };

  const setProjectTasks = (projectID, tasks) => {
    clearProjectTimers(projectID);
    forgetLastSessionsForProject(projectID);
    const taskMap = new Map();
    for (const task of tasks) {
      taskMap.set(task.id, task);
      rememberLastSession(projectID, task);
    }
    tasksByProject.set(projectID, taskMap);
  };

  const scheduleTask = (projectID, taskID, nextRunAt) => {
    const taskKey = buildTaskKey(projectID, taskID);
    clearTimerForKey(taskKey);

    if (!started) {
      return;
    }

    if (!Number.isFinite(nextRunAt) || nextRunAt <= 0) {
      return;
    }

    const delayBase = Math.max(0, Math.round(nextRunAt - Date.now()));
    const jitter = Math.floor(Math.random() * (JITTER_MAX_MS + 1));
    const delay = delayBase + jitter;
    const boundedDelay = Math.min(delay, MAX_TIMER_DELAY_MS);

    const timer = setTimeout(async () => {
      if (delay > MAX_TIMER_DELAY_MS) {
        scheduleTask(projectID, taskID, nextRunAt);
        return;
      }

      clearTimerForKey(taskKey);
      const taskMap = tasksByProject.get(projectID);
      const task = taskMap?.get(taskID);
      if (!task || !task.enabled) {
        return;
      }
      queueTaskRun(projectID, taskID, 'scheduled', nextRunAt);
      pumpQueue();
    }, boundedDelay);

    timersByTaskKey.set(taskKey, timer);
  };

  const updateInMemoryTask = (projectID, nextTask) => {
    if (!nextTask) {
      return;
    }
    const taskMap = tasksByProject.get(projectID);
    if (!taskMap) {
      return;
    }
    const previous = taskMap.get(nextTask.id);
    const previousSessionID = previous?.state?.lastSessionId;
    const nextSessionID = nextTask.state?.lastSessionId;
    if (previousSessionID && previousSessionID !== nextSessionID) {
      forgetLastSessionIfOwned(projectID, nextTask.id, previousSessionID);
    }
    taskMap.set(nextTask.id, nextTask);
    rememberLastSession(projectID, nextTask);
  };

  const syncTaskSchedule = async (projectID, task) => {
    if (!task) {
      return;
    }
    const nextRunAt = computeNextRunAt(task, Date.now());
    const statePatch = {
      nextRunAt: Number.isFinite(nextRunAt) ? nextRunAt : undefined,
      updatedAt: Date.now(),
    };
    const result = await projectConfigRuntime.updateScheduledTaskState(projectID, task.id, statePatch);
    if (result.task) {
      updateInMemoryTask(projectID, result.task);
      if (result.task.enabled && Number.isFinite(result.task.state?.nextRunAt)) {
        scheduleTask(projectID, result.task.id, result.task.state.nextRunAt);
      }
    }
  };

  const ensureProjectPath = async (projectID) => {
    if (projectPathByID.has(projectID)) {
      return projectPathByID.get(projectID) || null;
    }

    try {
      const projects = await listProjects();
      const project = projects.find((item) => item?.id === projectID && item?.path);
      if (project?.path) {
        projectPathByID.set(projectID, project.path);
        return project.path;
      }
    } catch {
    }

    return null;
  };

  const syncProject = async (projectID) => {
    await ensureProjectPath(projectID);

    const tasks = await projectConfigRuntime.listScheduledTasks(projectID);
    setProjectTasks(projectID, tasks);

    for (const task of tasks) {
      await syncTaskSchedule(projectID, task);
    }

    return tasks;
  };

  const scheduleProjectSyncRetry = (projectID, previousAttempts = 0) => {
    if (!started || previousAttempts >= MAX_PROJECT_SYNC_RETRIES || projectSyncRetriesByProjectID.has(projectID)) {
      return;
    }

    const attempts = previousAttempts + 1;
    const timer = setTimeout(() => {
      projectSyncRetriesByProjectID.delete(projectID);
      if (!started) {
        return;
      }
      void syncProject(projectID).then(() => {
        clearProjectSyncRetry(projectID);
      }).catch((error) => {
        logger.warn?.('[ScheduledTasks] project sync retry failed', {
          projectID,
          attempt: attempts,
          error: safeErrorMessage(error),
        });
        scheduleProjectSyncRetry(projectID, attempts);
      });
    }, PROJECT_SYNC_RETRY_DELAY_MS);
    timer.unref?.();
    projectSyncRetriesByProjectID.set(projectID, { timer, attempts });
  };

  const syncAllProjects = async () => {
    const projects = await listProjects();
    const activeProjectIDs = new Set();
    projectPathByID.clear();
    for (const project of projects) {
      if (!project?.id || !project?.path) {
        continue;
      }
      activeProjectIDs.add(project.id);
      projectPathByID.set(project.id, project.path);
    }

    for (const existingProjectID of Array.from(tasksByProject.keys())) {
      if (!activeProjectIDs.has(existingProjectID)) {
        clearProjectTimers(existingProjectID);
        clearProjectSyncRetry(existingProjectID);
        tasksByProject.delete(existingProjectID);
      }
    }

    for (const projectID of activeProjectIDs) {
      try {
        await syncProject(projectID);
        clearProjectSyncRetry(projectID);
      } catch (error) {
        logger.warn?.('[ScheduledTasks] project sync failed', {
          projectID,
          error: safeErrorMessage(error),
        });
        scheduleProjectSyncRetry(projectID);
      }
    }
  };

  const queueTaskRun = (projectID, taskID, reason, slotAt) => {
    const taskKey = buildTaskKey(projectID, taskID);
    if (queuedTaskKeys.has(taskKey) || runningTaskKeys.has(taskKey)) {
      return;
    }
    queuedTaskKeys.add(taskKey);
    queue.push({ projectID, taskID, reason, slotAt });
  };

  const canRunTask = (projectID) => {
    if (runningGlobalCount >= maxGlobalConcurrency) {
      return false;
    }
    const projectRunning = runningCountByProject.get(projectID) || 0;
    return projectRunning < maxProjectConcurrency;
  };

  const buildSessionCreateInput = (task, projectPath, title, metadata) => ({
    title,
    location: { directory: projectPath },
    metadata,
    ...(task.execution.agent ? { agent: task.execution.agent } : {}),
    model: {
      id: task.execution.modelID,
      providerID: task.execution.providerID,
      ...(task.execution.variant ? { variant: task.execution.variant } : {}),
    },
  });

  const persistScheduledTaskIsolation = async (sessionID, directory, metadata) => {
    if (typeof persistSessionMetadata !== 'function') {
      throw new Error('scheduled-task session metadata persist is not configured');
    }
    await persistSessionMetadata(sessionID, metadata);
    try {
      onSystemSessionPersisted?.({ sessionID, directory, metadata });
    } catch {
      // Index/live hide is compensatory; Host persist is the authority.
    }
  };

  // Reuse falls back to a new session when the previous one is gone or still busy; goal runs always start fresh.
  const resolveReusableSession = async ({ client, task, signal }) => {
    const candidate = task.state?.lastSessionId;
    if (!task.execution.reuseSession || task.execution.goalEnabled || typeof candidate !== 'string' || !candidate) {
      return null;
    }
    const requestOptions = signal ? { signal } : undefined;
    try {
      const session = await client.session.get({ sessionID: candidate }, requestOptions);
      if (!session || session.id !== candidate || session.error) return null;
      return (await isSessionFamilyBusy(client, candidate, requestOptions)) === false ? candidate : null;
    } catch (error) {
      if (signal?.aborted) throw error;
      return null;
    }
  };

  const readTailMessageID = async (client, sessionID, requestOptions) => {
    try {
      const messages = await listLatestMessages(client, sessionID, requestOptions);
      return readMessageInfo(messages?.[0])?.id ?? null;
    } catch (error) {
      if (requestOptions?.signal?.aborted) throw error;
      return null;
    }
  };

  const runSessionPrompt = async ({ client, sessionID, projectPath, task, signal }) => {
    signal?.throwIfAborted?.();
    const requestOptions = signal ? { signal } : undefined;
    if (task.execution.goalEnabled) {
      await client.session.command({ sessionID, name: 'goal', text: task.execution.prompt }, requestOptions);
    } else {
      await client.session.prompt({ sessionID, text: task.execution.prompt }, requestOptions);
    }
  };

  /**
   * session.prompt / command return when the turn is *admitted*, not when the
   * agent finishes. History must reflect the real session outcome and
   * wall-clock duration — poll until idle+settled on a latest-side message
   * page (order=desc). finish tool-calls and incomplete assistants never
   * succeed; two incomplete idle probes must not invent success.
   * session.active / message.list failures stay unknown — never idle or empty
   * success. Goal-enabled runs that passed admission still settle on the
   * assistant tail here when Host goal state is unavailable.
   */
  const waitForRunOutcome = async ({
    client,
    sessionID,
    signal,
    projectPath,
    goalEnabled,
    baselineMessageID = null,
  }) => {
    const requestOptions = signal ? { signal } : undefined;
    let emptyIdleProbes = 0;

    for (;;) {
      signal?.throwIfAborted?.();

      let sessionBusy = null;
      try {
        sessionBusy = await isSessionFamilyBusy(client, sessionID, requestOptions);
      } catch (error) {
        if (signal?.aborted) throw error;
      }

      if (sessionBusy !== false) {
        if (sessionBusy === true) {
          emptyIdleProbes = 0;
        }
        await sleep(SESSION_SETTLEMENT_POLL_MS, signal);
        continue;
      }

      if (goalEnabled) {
        const outcome = await snapshotSessionOutcome({ client, sessionID, projectPath, goalEnabled: true, signal });
        if (outcome.outcome !== 'busy') return outcome;
        await sleep(SESSION_SETTLEMENT_POLL_MS, signal);
        continue;
      }

      try {
        const messages = await listLatestMessages(client, sessionID, requestOptions);
        if (messages) {
          // A reused session still ends with the previous run's turn until the new prompt lands.
          const staleTail = baselineMessageID !== null && readMessageInfo(messages[0])?.id === baselineMessageID;
          const classified = staleTail
            ? { outcome: 'awaiting_assistant' }
            : classifyMessageTail(messages, executionErrorsBySession.get(sessionID));
          if (classified.outcome === 'success' || classified.outcome === 'error') {
            return classified;
          }
          if (classified.outcome === 'awaiting_assistant') {
            emptyIdleProbes += 1;
            // Prompt admitted but no assistant yet, or aborted before reply.
            // Allow several idle probes so we don't race the first token.
            if (emptyIdleProbes >= 5) {
              return {
                outcome: 'error',
                error: 'session ended without assistant response',
              };
            }
          } else {
            // busy / unknown tails (tool-calls, incomplete, model-switch, …)
            // keep polling — never promote incomplete idle to success.
            emptyIdleProbes = 0;
          }
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        // message.list failure stays unknown — keep polling under the watchdog.
      }

      await sleep(SESSION_SETTLEMENT_POLL_MS, signal);
    }
  };

  const runScheduledCommandIfApplicable = async ({ client, projectPath, sessionID, task, signal }) => {
    signal?.throwIfAborted?.();
    const parsed = task.execution.goalEnabled ? null : parseScheduledCommandPrompt(task?.execution?.prompt);
    if (!parsed) {
      return false;
    }

    const requestOptions = signal ? { signal } : undefined;
    let commands = [];
    try {
      const response = await client.command.list({
        location: { directory: projectPath },
      }, requestOptions);
      commands = Array.isArray(response?.data) ? response.data : [];
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      return false;
    }

    signal?.throwIfAborted?.();
    const hasMatchingCommand = commands.some((command) => command?.name === parsed.command);
    if (!hasMatchingCommand) {
      return false;
    }

    await client.session.command({
      sessionID,
      command: parsed.command,
      arguments: parsed.arguments,
      ...(task.execution.agent ? { agent: task.execution.agent } : {}),
      model: {
        id: task.execution.modelID,
        providerID: task.execution.providerID,
        ...(task.execution.variant ? { variant: task.execution.variant } : {}),
      },
    }, requestOptions);

    return true;
  };

  const interruptCreatedSessionBestEffort = async ({ client, sessionID }) => {
    if (!sessionID || typeof client?.session?.interrupt !== 'function') {
      return;
    }
    try {
      await client.session.interrupt({
        sessionID,
        continue: false,
      });
    } catch {
      // Never let upstream interrupt failure replace the watchdog timeout error.
    }
  };

  const runTaskWithWatchdog = async (projectID, task, reason, runID, signal) => {
    const startedAt = Date.now();
    const title = formatScheduledSessionTitle(task, startedAt);
    const projectPath = projectPathByID.get(projectID);
    if (!projectPath) {
      throw new Error('project path is unavailable');
    }

    signal?.throwIfAborted?.();

    if (task.execution?.goalEnabled && (task.execution.prompt.length > 4000 || ['pause', 'resume', 'clear'].includes(task.execution.prompt.trim().toLowerCase()))) {
      throw new Error('Invalid native goal objective: use 1–4000 characters, not a goal control word');
    }

    if (typeof persistSessionMetadata !== 'function') {
      throw new Error('scheduled-task session metadata persist is not configured');
    }

    if (typeof waitForOpenCodeReady === 'function') {
      await waitForOpenCodeReady(10_000, 250);
      signal?.throwIfAborted?.();
    }

    const baseUrl = buildOpenCodeUrl('/', '').replace(/\/$/, '');
    const authHeaders = getOpenCodeAuthHeaders();
    const delivery = createRunDeliveryFetch(fetch);
    const client = makeOpenCodeV2Client({
      baseUrl,
      authHeaders,
      fetchImpl: delivery.fetchImpl,
    });

    let sessionID;
    // Watchdog abort must fire session.interrupt even while awaiting
    // non-cancellable work (small-model distill / writeObjective). Register
    // once after create; never on ordinary non-timeout failures or success.
    let sessionAbortStarted = false;
    let onWatchdogAbort = null;
    const triggerSessionAbortOnce = () => {
      if (sessionAbortStarted || !sessionID) {
        return;
      }
      sessionAbortStarted = true;
      executionErrorsBySession.delete(sessionID);
      void interruptCreatedSessionBestEffort({ client, sessionID });
    };
    const clearWatchdogAbortListener = () => {
      if (onWatchdogAbort && signal) {
        signal.removeEventListener('abort', onWatchdogAbort);
        onWatchdogAbort = null;
      }
    };

    try {
      const reusedSessionID = await resolveReusableSession({ client, task, signal });
      let baselineMessageID = null;
      if (reusedSessionID) {
        sessionID = reusedSessionID;
        baselineMessageID = await readTailMessageID(client, sessionID, signal ? { signal } : undefined);
      } else {
        const isolationMetadata = buildScheduledTaskMetadata({
          projectID,
          taskID: task.id,
          runID,
          name: task.name,
        });
        const session = await delivery.createSession({
          client,
          input: buildSessionCreateInput(task, projectPath, title, isolationMetadata),
          signal,
          deadlineMs: createPhaseDeadlineMs,
          sleep,
        });
        sessionID = session?.id;
        if (!sessionID) {
          throw new Error('failed to create session; creation outcome unknown');
        }
        await persistScheduledTaskIsolation(sessionID, projectPath, isolationMetadata);
      }

      if (signal) {
        if (signal.aborted) {
          // Timeout raced create: session exists — abort immediately.
          triggerSessionAbortOnce();
        } else {
          onWatchdogAbort = () => {
            triggerSessionAbortOnce();
          };
          signal.addEventListener('abort', onWatchdogAbort, { once: true });
        }
      }

      let attachFailed = null;
      if (runHistoryStore && typeof runHistoryStore.attachSession === 'function') {
        try {
          runHistoryStore.attachSession(runID, sessionID);
        } catch (error) {
          attachFailed = error;
        }
      }

      if (attachFailed) {
        throw new Error(`attachSession failed: ${safeErrorMessage(attachFailed)}`);
      }

      signal?.throwIfAborted?.();

      try {
        emitTaskRunEvent?.({
          projectID,
          taskID: task.id,
          ranAt: startedAt,
          status: 'running',
          sessionID,
        });
      } catch {
      }

      signal?.throwIfAborted?.();

      executionErrorsBySession.set(sessionID, null);
      const executedAsCommand = await runScheduledCommandIfApplicable({
        client,
        projectPath,
        sessionID,
        task,
        signal,
      });
      if (!executedAsCommand) {
        await runSessionPrompt({
          client,
          sessionID,
          projectPath,
          task,
          signal,
        });
      }

      // Do not finalize on admission alone — wait for the real agent turn so
      // history status/duration match what the user sees in chat.
      const settlement = await waitForRunOutcome({
        client,
        sessionID,
        signal,
        projectPath,
        goalEnabled: task.execution.goalEnabled || /^\/goal\b/i.test(task.execution.prompt.trim()),
        baselineMessageID,
      });

      const finishedAt = Date.now();
      return {
        sessionID,
        durationMs: Math.max(0, finishedAt - startedAt),
        outcome: settlement.outcome === 'error' ? 'error' : 'success',
        ...(settlement.error ? { error: settlement.error } : {}),
        reason,
        startedAt,
        finishedAt,
      };
    } finally {
      executionErrorsBySession.delete(sessionID);
      clearWatchdogAbortListener();
    }
  };

  const finalizeRunHistory = (runID, payload) => {
    if (!runID || !runHistoryStore || typeof runHistoryStore.finishRun !== 'function') {
      return null;
    }
    try {
      return runHistoryStore.finishRun(runID, payload);
    } catch (error) {
      logger.warn?.('[ScheduledTasks] failed to finalize run history', {
        runID,
        error: safeErrorMessage(error),
      });
      return { persistenceError: error };
    }
  };

  let taskResultHandler = null;
  let resultRecoveryCursor;
  let resultRecoveryFlight = false;
  const deliveringResults = new Set();
  const deliverTaskResult = async (run) => {
    if (deliveringResults.has(run.id) || deliveringResults.size >= 4) return;
    deliveringResults.add(run.id);
    const handler = taskResultHandler;
    try {
      const handled = handler ? await handler(run) : false;
      if (handler !== taskResultHandler) return;
      if (!handled) {
        await notifyTaskRun?.({
          projectID: run.projectId, taskID: run.taskId, taskName: run.taskName,
          runID: run.id, resultOwner: handled === false ? 'unowned' : undefined,
          status: run.status, reason: run.trigger,
          ...(run.sessionId ? { sessionId: run.sessionId } : {}),
          ...(run.error ? { errorMessage: run.error } : {}),
        });
      }
      runHistoryStore?.acknowledgeResult?.(run.id);
    } catch (error) {
      logger.warn?.('[ScheduledTasks] result delivery failed', { runID: run.id, error: safeErrorMessage(error) });
    } finally {
      deliveringResults.delete(run.id);
    }
  };
  const recoverTaskResults = async () => {
    if (resultRecoveryFlight || !taskResultHandler || typeof runHistoryStore?.listPendingResults !== 'function') return;
    resultRecoveryFlight = true;
    try {
      const page = runHistoryStore.listPendingResults({ before: resultRecoveryCursor, limit: 20 });
      resultRecoveryCursor = page.nextCursor || undefined;
      let index = 0;
      await Promise.all(Array.from({ length: Math.min(4, page.runs.length) }, async () => {
        while (index < page.runs.length && taskResultHandler) {
          const run = page.runs[index++];
          await deliverTaskResult(run);
        }
      }));
    } catch (error) {
      logger.warn?.('[ScheduledTasks] result recovery failed', { error: safeErrorMessage(error) });
    } finally {
      resultRecoveryFlight = false;
    }
  };

  const runTask = async (projectID, taskID, reason, slotAt) => {
    const taskMap = tasksByProject.get(projectID);
    const task = taskMap?.get(taskID);
    if (!task || !task.enabled) {
      return { ok: false, skipped: true };
    }

    const taskKey = buildTaskKey(projectID, taskID);
    if (runningTaskKeys.has(taskKey)) {
      return { ok: false, running: true };
    }

    runningTaskKeys.add(taskKey);
    runningGlobalCount += 1;
    runningCountByProject.set(projectID, (runningCountByProject.get(projectID) || 0) + 1);

    const runStartedAt = Date.now();
    let status = 'error';
    let sessionID;
    let durationMs = 0;
    let errorMessage;
    let stateResult = { task: null };
    let runID = null;

    try {
      const projectPath = projectPathByID.get(projectID) || null;
      const taskName = typeof task?.name === 'string' && task.name.trim().length > 0
        ? task.name.trim()
        : 'Schedule';

      if (runHistoryStore && typeof runHistoryStore.startRun === 'function') {
        try {
          runID = crypto.randomUUID();
          const resolvedSlotAt = reason === 'scheduled' && Number.isFinite(slotAt)
            ? Math.trunc(slotAt)
            : undefined;
          runHistoryStore.startRun({
            id: runID,
            projectId: projectID,
            taskId: taskID,
            taskName,
            trigger: reason === 'manual' ? 'manual' : 'scheduled',
            directory: projectPath,
            startedAt: runStartedAt,
            prompt: task.execution?.prompt,
            ...(resolvedSlotAt !== undefined ? { slotAt: resolvedSlotAt } : {}),
          });
        } catch (error) {
          if (error?.code === SCHEDULED_SLOT_CLAIMED_CODE) {
            const nextRunAt = computeNextRunAt(task, Date.now());
            if (task.enabled && Number.isFinite(nextRunAt)) {
              scheduleTask(projectID, taskID, nextRunAt);
            }
            logger.info?.('[ScheduledTasks] skipped duplicate scheduled slot', {
              projectID,
              taskID,
            });
            return { ok: false, skipped: true };
          }
          errorMessage = safeErrorMessage(error);
          runID = null;
          logger.warn?.('[ScheduledTasks] failed to start run history', {
            projectID,
            taskID,
            error: errorMessage,
          });
        }
      } else {
        runID = crypto.randomUUID();
      }

      if (!errorMessage) {
        try {
          const runningState = await projectConfigRuntime.updateScheduledTaskState(projectID, taskID, {
            lastRunAt: runStartedAt,
            lastStatus: 'running',
            lastError: undefined,
            updatedAt: runStartedAt,
          });
          if (runningState.task) {
            updateInMemoryTask(projectID, runningState.task);
          }
          try {
            emitTaskRunEvent?.({
              projectID,
              taskID,
              ranAt: runStartedAt,
              status: 'running',
            });
          } catch {
          }
        } catch (error) {
          errorMessage = safeErrorMessage(error);
          logger.warn?.('[ScheduledTasks] failed to persist running state', {
            projectID,
            taskID,
            error: errorMessage,
          });
        }
      }

      if (!errorMessage) {
        // Per-run abort: only the watchdog timeout aborts in-flight SDK/HTTP
        // work. Manual stop/service stop must not trigger this controller.
        const runAbort = new AbortController();
        const timeoutError = new Error('schedule run timed out');
        let timeoutID;
        try {
          const runPromise = runTaskWithWatchdog(
            projectID,
            task,
            reason,
            runID,
            runAbort.signal,
          );
          // Absorb both settle paths so a late rejection after timeout never
          // becomes an unhandledRejection (timeout must not await the run).
          const runSettled = runPromise.then(
            (result) => ({ ok: true, result }),
            (error) => ({ ok: false, error }),
          );
          const timeoutPromise = new Promise((resolve) => {
            timeoutID = setTimeout(() => {
              try {
                runAbort.abort(timeoutError);
              } catch {
              }
              resolve({ timedOut: true });
            }, maxRunDurationMs);
          });

          const raced = await Promise.race([
            runSettled.then((settled) => ({ timedOut: false, settled })),
            timeoutPromise,
          ]);

          if (raced.timedOut) {
            // Bound: do not await uncancellable steps after the deadline.
            // session.interrupt is started by the signal listener on create;
            // later throwIfAborted gates stop goal write / command / prompt.
            throw timeoutError;
          }

          if (!raced.settled.ok) {
            throw raced.settled.error;
          }

          const result = raced.settled.result;
          sessionID = result.sessionID;
          durationMs = result.durationMs;
          if (result.outcome === 'error') {
            status = 'error';
            errorMessage = typeof result.error === 'string' && result.error.trim()
              ? result.error.trim()
              : 'scheduled run failed';
            logger.warn?.(
              '[ScheduledTasks] run completed with error outcome',
              { projectID, taskID, status, reason, sessionID, durationMs, runID, error: errorMessage },
            );
          } else {
            status = 'success';
            logger.info?.(
              '[ScheduledTasks] run completed',
              { projectID, taskID, status, reason, sessionID, durationMs, runID },
            );
          }
        } catch (error) {
          errorMessage = safeErrorMessage(error);
          // Prefer the canonical timeout message when the watchdog fired,
          // even if a racing abort surfaces as AbortError first.
          if (runAbort.signal.aborted) {
            const abortReason = runAbort.signal.reason;
            if (abortReason instanceof Error && abortReason.message === 'schedule run timed out') {
              errorMessage = abortReason.message;
            } else if (errorMessage === 'Aborted' || /abort/i.test(errorMessage)) {
              errorMessage = 'schedule run timed out';
            }
          }
          logger.warn?.('[ScheduledTasks] run failed', {
            projectID,
            taskID,
            reason,
            status,
            error: errorMessage,
          });
        } finally {
          if (timeoutID) {
            clearTimeout(timeoutID);
          }
        }
      }

      const finishedAt = Date.now();
      if (!durationMs) {
        durationMs = Math.max(0, finishedAt - runStartedAt);
      }
      let latestTask = (tasksByProject.get(projectID)?.get(taskID)) || task;
      const shouldConsumeOneTimeTask = latestTask?.schedule?.kind === 'once' && reason === 'scheduled';
      if (shouldConsumeOneTimeTask && latestTask?.enabled) {
        try {
          const consumed = await projectConfigRuntime.upsertScheduledTask(projectID, {
            ...latestTask,
            enabled: false,
          });
          latestTask = consumed.task || latestTask;
          updateInMemoryTask(projectID, latestTask);
        } catch (consumeError) {
          logger.warn?.('[ScheduledTasks] failed to consume one-time task', {
            projectID,
            taskID,
            error: safeErrorMessage(consumeError),
          });
        }
      }

      const nextRunAt = computeNextRunAt(latestTask, finishedAt);
      try {
        const statePatch = {
          lastStatus: status,
          lastDurationMs: durationMs,
          lastError: status === 'error' ? errorMessage : undefined,
          nextRunAt: Number.isFinite(nextRunAt) ? nextRunAt : undefined,
          updatedAt: finishedAt,
        };
        if (sessionID) {
          statePatch.lastSessionId = sessionID;
        }
        stateResult = await projectConfigRuntime.updateScheduledTaskState(projectID, taskID, statePatch);
        if (stateResult.task) {
          updateInMemoryTask(projectID, stateResult.task);
          if (stateResult.task.enabled && Number.isFinite(stateResult.task.state?.nextRunAt)) {
            scheduleTask(projectID, taskID, stateResult.task.state.nextRunAt);
          }
        }
      } catch (error) {
        status = 'error';
        errorMessage = safeErrorMessage(error);
        logger.warn?.('[ScheduledTasks] failed to persist final state', {
          projectID,
          taskID,
          error: errorMessage,
        });
      }
      if (sessionID) {
        lastSessionOwners.set(sessionID, { projectID, taskID });
      }

      // History final status reflects the ultimate run outcome, including
      // state-persistence failures. A failed finalize leaves the row running
      // so recovery can reconcile it against the session's actual outcome.
      const historyFinalize = finalizeRunHistory(runID, {
        status,
        finishedAt,
        durationMs,
        ...(sessionID ? { sessionId: sessionID } : {}),
        ...(status === 'error' ? { error: errorMessage || 'Unknown error' } : {}),
      });
      if (historyFinalize?.persistenceError) {
        status = 'error';
        errorMessage = errorMessage || safeErrorMessage(historyFinalize.persistenceError);
      }

      try {
        emitTaskRunEvent?.({
          projectID,
          taskID,
          ranAt: finishedAt,
          status,
          ...(sessionID ? { sessionID } : {}),
        });
      } catch {
      }

      // Notification fanout for scheduled (non-manual) runs; the notification
      // runtime owns every delivery gate (settings toggle, channels).
      try {
        if (taskResultHandler && historyFinalize && !historyFinalize.persistenceError) {
          // Reviewing a result is independent of the scheduler's execution slot.
          void deliverTaskResult({ ...historyFinalize, prompt: task.execution?.prompt });
        } else {
          await notifyTaskRun?.({
            projectID,
            taskID,
            taskName,
            status,
            reason,
            runID,
            resultOwner: taskResultHandler ? undefined : 'unowned',
            ...(sessionID ? { sessionId: sessionID } : {}),
            ...(status === 'error' ? { errorMessage } : {}),
          });
          if (!historyFinalize?.persistenceError && runID) runHistoryStore?.acknowledgeResult?.(runID);
        }
      } catch (error) {
        logger.warn?.('[ScheduledTasks] task-run notification failed', {
          projectID,
          taskID,
          error: safeErrorMessage(error),
        });
      }

      return {
        ok: status === 'success',
        status,
        sessionID,
        task: stateResult.task || null,
        error: errorMessage,
        runID,
      };
    } finally {
      runningTaskKeys.delete(taskKey);
      runningGlobalCount = Math.max(0, runningGlobalCount - 1);
      const nextProjectCount = Math.max(0, (runningCountByProject.get(projectID) || 1) - 1);
      if (nextProjectCount === 0) {
        runningCountByProject.delete(projectID);
      } else {
        runningCountByProject.set(projectID, nextProjectCount);
      }
    }
  };

  const pumpQueue = () => {
    if (!started) {
      return;
    }

    let consumed = false;
    for (let index = 0; index < queue.length; index += 1) {
      const item = queue[index];
      if (!canRunTask(item.projectID)) {
        continue;
      }

      queue.splice(index, 1);
      index -= 1;

      const taskKey = buildTaskKey(item.projectID, item.taskID);
      queuedTaskKeys.delete(taskKey);
      consumed = true;

      void runTask(item.projectID, item.taskID, item.reason, item.slotAt).finally(() => {
        pumpQueue();
      });
    }

    if (!consumed && queue.length > 0) {
      return;
    }
  };

  const runNow = async (projectID, taskID) => {
    const taskKey = buildTaskKey(projectID, taskID);
    if (runningTaskKeys.has(taskKey)) {
      return {
        ok: false,
        running: true,
        error: 'task is already running',
      };
    }
    if (queuedTaskKeys.has(taskKey)) {
      return {
        ok: false,
        queued: true,
        error: 'task is already queued',
      };
    }

    return runTask(projectID, taskID, 'manual');
  };

  const taskStateFence = (task) => ({
    lastRunAt: task.state?.lastRunAt,
    lastSessionId: task.state?.lastSessionId,
    lastStatus: task.state?.lastStatus,
    updatedAt: task.state?.updatedAt,
  });

  function* recoveryTasks() {
    for (const [projectID, tasks] of tasksByProject) {
      for (const task of tasks.values()) yield { projectID, taskID: task.id };
    }
  }

  const recoverTaskStates = async (controller) => {
    taskRecoveryCursor ??= recoveryTasks();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    let client;
    for (let count = 0; count < 20 && !signal.aborted; count += 1) {
      const entry = taskRecoveryCursor.next();
      if (entry.done) {
        taskRecoveryCursor = null;
        break;
      }
      const { projectID, taskID } = entry.value;
      const task = tasksByProject.get(projectID)?.get(taskID);
      const taskKey = buildTaskKey(projectID, taskID);
      if (task?.state?.lastStatus !== 'running' || runningTaskKeys.has(taskKey)) continue;
      const expectedState = taskStateFence(task);
      try {
        // History and task configuration are separate durable stores. Even a
        // completed history row may leave a running task snapshot after restart.
        const run = runHistoryStore?.listRuns?.({ projectID, taskID, limit: 1 }).runs[0];
        if (run && run.startedAt !== task.state.lastRunAt) continue;
        const sessionID = run ? run.sessionId : task.state.lastSessionId;
        if (!sessionID) continue;
        client ??= makeOpenCodeV2Client({
          baseUrl: buildOpenCodeUrl('/', '').replace(/\/$/, ''),
          authHeaders: getOpenCodeAuthHeaders(),
        });
        if (typeof client?.session?.active !== 'function') continue;
        const snapshot = await snapshotSessionOutcome({
          client,
          sessionID,
          projectPath: projectPathByID.get(projectID),
          goalEnabled: Boolean(task.execution?.goalEnabled),
          signal,
        });
        if (signal.aborted || runningTaskKeys.has(taskKey) || tasksByProject.get(projectID)?.get(taskID) !== task) continue;
        if (snapshot.outcome !== 'success' && snapshot.outcome !== 'error') continue;
        const result = await projectConfigRuntime.updateScheduledTaskState(projectID, taskID, {
          lastStatus: snapshot.outcome,
          lastError: snapshot.outcome === 'error' ? snapshot.error : undefined,
          lastSessionId: sessionID,
        }, { expectedState });
        if (signal.aborted) continue;
        if (!result.task) {
          const current = result.tasks?.find((item) => item.id === taskID);
          if (current) updateInMemoryTask(projectID, current);
          continue;
        }
        updateInMemoryTask(projectID, result.task);
        emitContinuationStatus(projectID, taskID, sessionID, snapshot.outcome);
      } catch (error) {
        if (!signal.aborted) logger.warn?.('[ScheduledTasks] task state recovery failed', { projectID, taskID, error: safeErrorMessage(error) });
      }
    }
  };

  const recoverRunHistory = async (controller, before = undefined) => {
    if (controller.signal.aborted) return;
    let nextCursor;
    try {
      const page = runHistoryStore?.listRunningRuns?.({ before, limit: 20 }) ?? { runs: [], nextCursor: null };
      nextCursor = page.nextCursor;
      if (page.runs.length > 0) {
        const client = makeOpenCodeV2Client({
          baseUrl: buildOpenCodeUrl('/', '').replace(/\/$/, ''),
          authHeaders: getOpenCodeAuthHeaders(),
        });
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
        for (const run of page.runs) {
          if (signal.aborted) break;
          // A local execution owns its watchdog and finalization. Other Hosts
          // may still own these rows too: only upstream terminal evidence wins.
          if (!run.sessionId || runningTaskKeys.has(buildTaskKey(run.projectId, run.taskId))) continue;
          try {
            if (typeof client?.session?.active !== 'function') continue;
            const goal = await getNativeSessionGoal(client, run.sessionId, run.directory, signal);
            const snapshot = await snapshotSessionOutcome({
              client,
              sessionID: run.sessionId,
              projectPath: run.directory,
              goalEnabled: Boolean(goal),
              signal,
            });
            if (signal.aborted || runningTaskKeys.has(buildTaskKey(run.projectId, run.taskId))) continue;
            if (snapshot.outcome !== 'success' && snapshot.outcome !== 'error') continue;
            const updated = runHistoryStore.finishRun(run.id, {
              status: snapshot.outcome,
              error: snapshot.error,
              onlyIfRunning: true,
            });
            if (updated) emitContinuationStatus(run.projectId, run.taskId, run.sessionId, updated.status);
          } catch (error) {
            if (signal.aborted) break;
            logger.warn?.('[ScheduledTasks] history recovery failed', { runID: run.id, error: safeErrorMessage(error) });
          }
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        logger.warn?.('[ScheduledTasks] history recovery failed', { error: safeErrorMessage(error) });
      }
    }
    if (controller.signal.aborted) return;
    await recoverTaskStates(controller);
    if (controller.signal.aborted) return;
    void recoverTaskResults();
    historyRecoveryTimer = setTimeout(() => {
      void recoverRunHistory(controller, nextCursor || undefined);
    }, 5_000);
    historyRecoveryTimer.unref?.();
  };

  const start = async () => {
    if (started) {
      return;
    }
    started = true;
    const controller = new AbortController();
    historyRecoveryController = controller;
    await syncAllProjects();
    if (!controller.signal.aborted) {
      void recoverRunHistory(controller);
    }
  };

  const stop = () => {
    if (!started) {
      return;
    }
    started = false;
    historyRecoveryController?.abort();
    historyRecoveryController = null;
    clearTimeout(historyRecoveryTimer);
    historyRecoveryTimer = null;
    taskRecoveryCursor = null;
    for (const timer of timersByTaskKey.values()) {
      clearTimeout(timer);
    }
    timersByTaskKey.clear();
    for (const retry of projectSyncRetriesByProjectID.values()) {
      clearTimeout(retry.timer);
    }
    projectSyncRetriesByProjectID.clear();
    queuedTaskKeys.clear();
    queue.length = 0;
  };

  const getStatus = () => {
    let enabledCount = 0;
    for (const taskMap of tasksByProject.values()) {
      for (const task of taskMap.values()) {
        if (task?.enabled) {
          enabledCount += 1;
        }
      }
    }

    const runningCount = runningTaskKeys.size;
    return {
      hasEnabledScheduledTasks: enabledCount > 0,
      hasRunningScheduledTasks: runningCount > 0,
      enabledScheduledTasksCount: enabledCount,
      runningScheduledTasksCount: runningCount,
    };
  };

  const emitContinuationStatus = (projectID, taskID, sessionID, status) => {
    try {
      emitTaskRunEvent?.({
        projectID,
        taskID,
        ranAt: Date.now(),
        status,
        sessionID,
      });
    } catch {
    }
  };

  const handleSessionContinuation = async (event) => {
    const { phase, sessionID, error } = parseSessionEventPhase(event);
    if (!phase || !sessionID) {
      return;
    }
    if (phase === 'error' && error && executionErrorsBySession.has(sessionID)) {
      executionErrorsBySession.set(sessionID, error);
    }

    const owner = lastSessionOwners.get(sessionID);
    if (!owner) {
      return;
    }

    const { projectID, taskID } = owner;
    const taskKey = buildTaskKey(projectID, taskID);
    if (runningTaskKeys.has(taskKey)) {
      return;
    }

    const task = tasksByProject.get(projectID)?.get(taskID);
    const lastStatus = task?.state?.lastStatus;

    if (phase === 'busy') {
      if (lastStatus !== 'error' && lastStatus !== 'success') {
        return;
      }
      const stateResult = await projectConfigRuntime.updateScheduledTaskState(projectID, taskID, {
        lastStatus: 'running',
        lastError: undefined,
        lastSessionId: sessionID,
        updatedAt: Date.now(),
      });
      if (stateResult.task) {
        updateInMemoryTask(projectID, stateResult.task);
      }
      emitContinuationStatus(projectID, taskID, sessionID, 'running');
      return;
    }

    if (lastStatus === 'success') {
      return;
    }
    if (lastStatus !== 'error' && lastStatus !== 'running') {
      return;
    }

    const projectPath = projectPathByID.get(projectID) || await ensureProjectPath(projectID);
    if (!projectPath) {
      return;
    }

    const baseUrl = buildOpenCodeUrl('/', '').replace(/\/$/, '');
    const authHeaders = getOpenCodeAuthHeaders();
    const client = makeOpenCodeV2Client({
      baseUrl,
      authHeaders,
    });
    const snapshot = await snapshotSessionOutcome({
      client,
      sessionID,
      projectPath,
      goalEnabled: Boolean(task.execution?.goalEnabled),
    });
    if (snapshot.outcome !== 'success' && snapshot.outcome !== 'error') {
      return;
    }

    if (runningTaskKeys.has(taskKey)) {
      return;
    }
    const latest = tasksByProject.get(projectID)?.get(taskID);
    if (latest !== task) return;
    const latestStatus = latest?.state?.lastStatus;
    if (latestStatus !== 'error' && latestStatus !== 'running') {
      return;
    }

    const stateResult = await projectConfigRuntime.updateScheduledTaskState(projectID, taskID, {
      lastStatus: snapshot.outcome,
      lastError: snapshot.outcome === 'error' ? snapshot.error : undefined,
      lastSessionId: sessionID,
      updatedAt: Date.now(),
    }, { expectedState: taskStateFence(task) });
    if (stateResult.task) {
      updateInMemoryTask(projectID, stateResult.task);
    }

    if (stateResult.task) {
      try {
        runHistoryStore?.syncSessionOutcome?.(sessionID, { status: snapshot.outcome, error: snapshot.error });
      } catch (error) {
        logger.warn?.('[ScheduledTasks] failed to sync continuation history', {
          projectID,
          taskID,
          error: safeErrorMessage(error),
        });
      }
      emitContinuationStatus(projectID, taskID, sessionID, snapshot.outcome);
    }
  };

  const observeSessionEvent = (event) => {
    return handleSessionContinuation(event).catch((error) => {
      logger.warn?.('[ScheduledTasks] observeSessionEvent failed', {
        error: safeErrorMessage(error),
      });
    });
  };

  return {
    start,
    stop,
    syncAllProjects,
    syncProject,
    runNow,
    getStatus,
    observeSessionEvent,
    setTaskResultHandler: (handler) => {
      taskResultHandler = handler;
      return () => { if (taskResultHandler === handler) taskResultHandler = null; };
    },
  };
};
