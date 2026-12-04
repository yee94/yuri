import { OpenCode } from '@opencode/client';
import { isConnectedModel, loadConnectedCatalog } from '../llm/catalog.js';
import { SCHEDULE_CONFLICT_CODE, scheduledTaskWriteGuard } from '../projects/project-config.js';

const asNonEmptyString = (value) => {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const parseProjectID = (req) => asNonEmptyString(req?.params?.projectId);
const parseTaskID = (req) => asNonEmptyString(req?.params?.taskId);

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export const SCHEDULED_TASK_BODY_EXPECTED = {
  task: {
    name: 'string',
    enabled: 'boolean',
    schedule: { kind: 'daily | weekly | once | cron' },
    execution: {
      prompt: 'string',
      providerID: 'string',
      modelID: 'string',
    },
  },
};

const taskEnvelopeError = (body) => {
  if (!isPlainObject(body) || !isPlainObject(body.task)) {
    return {
      error: 'task payload is required',
      expected: SCHEDULED_TASK_BODY_EXPECTED,
    };
  }
  return null;
};

const catalogUnavailable = () => ({
  status: 503,
  body: { error: 'Connected catalog is unavailable' },
});

const parsePositiveLimit = (value) => {
  if (value == null || value === '') {
    return undefined;
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return null;
  }
  return parsed;
};

const isAuthoritativeRunHistoryPage = (page) => (
  page != null
  && typeof page === 'object'
  && Array.isArray(page.runs)
  && (page.nextCursor === null || typeof page.nextCursor === 'string')
  && typeof page.complete === 'boolean'
  && page.complete === (page.nextCursor === null)
  && (page.nextCursor === null || page.nextCursor.length > 0)
);

export const registerScheduledTaskRoutes = (app, dependencies) => {
  const {
    readSettingsFromDiskMigrated,
    sanitizeProjects,
    projectConfigRuntime,
    scheduledTasksRuntime,
    runHistoryStore = null,
    getYuriEventClients,
    writeSseEvent,
    buildOpenCodeUrl,
    getOpenCodeAuthHeaders,
    loadCatalog = loadConnectedCatalog,
    scheduleSyncRetry = (retry) => {
      const timer = setTimeout(retry, 1_000);
      timer.unref?.();
      return timer;
    },
  } = dependencies;

  const syncAfterMutation = async (projectID) => {
    try {
      await scheduledTasksRuntime.syncProject(projectID);
      return true;
    } catch (error) {
      console.error('[ScheduledTasks] scheduler sync failed:', error);
      try {
        scheduleSyncRetry(() => {
          Promise.resolve(scheduledTasksRuntime.syncProject(projectID)).catch((retryError) => {
            console.error('[ScheduledTasks] scheduler sync retry failed:', retryError);
          });
        });
      } catch (scheduleError) {
        console.error('[ScheduledTasks] failed to schedule scheduler sync retry:', scheduleError);
      }
      return false;
    }
  };

  const findProjectByID = async (projectID) => {
    const settings = await readSettingsFromDiskMigrated();
    const projects = sanitizeProjects(settings?.projects || []);
    return projects.find((project) => project.id === projectID) || null;
  };

  const readExistingTask = async (projectID, taskID) => {
    const tasks = await projectConfigRuntime.listScheduledTasks(projectID);
    if (!Array.isArray(tasks)) {
      const error = new Error('Failed to read schedule');
      error.statusCode = 500;
      throw error;
    }
    return tasks.find((task) => task?.id === taskID) || null;
  };

  const verifyConnectedModel = async (project, guard) => {
    const directory = typeof project?.path === 'string' ? project.path.trim() : '';
    if (!directory) {
      return catalogUnavailable();
    }
    try {
      const client = OpenCode.make({
        baseUrl: String(buildOpenCodeUrl('/', '') || '').replace(/\/$/, ''),
        headers: getOpenCodeAuthHeaders(),
      });
      const catalog = await loadCatalog(client, { directory });
      if (!isConnectedModel(catalog, guard.providerID, guard.modelID)) {
        return {
          status: 400,
          body: { error: `execution model ${guard.providerID}/${guard.modelID} is not connected` },
        };
      }
      return null;
    } catch {
      return catalogUnavailable();
    }
  };

  app.get('/api/yuri/scheduled-tasks', async (_req, res) => {
    let projects;

    try {
      const settings = await readSettingsFromDiskMigrated();
      projects = sanitizeProjects(settings?.projects || []);
    } catch {
      console.error('[ScheduledTasks] failed to read projects for scheduled task list');
      return res.status(500).json({ error: 'Failed to load schedules' });
    }

    const results = await Promise.all(projects.map(async (project) => {
      try {
        const tasks = await projectConfigRuntime.listScheduledTasks(project.id);
        return { tasks: tasks.map((task) => ({ projectId: project.id, task })) };
      } catch {
        console.error(`[ScheduledTasks] failed to load scheduled tasks for project ${project.id}`);
        return { failedProjectId: project.id };
      }
    }));

    const tasks = [];
    const failedProjectIds = [];

    for (const result of results) {
      if (result.failedProjectId) {
        failedProjectIds.push(result.failedProjectId);
      } else {
        tasks.push(...result.tasks);
      }
    }

    return res.json({ tasks, failedProjectIds });
  });

  app.get('/api/yuri/scheduled-task-runs', async (req, res) => {
    if (!runHistoryStore || typeof runHistoryStore.listRuns !== 'function') {
      return res.status(500).json({ error: 'Run history store is unavailable' });
    }

    const before = typeof req?.query?.before === 'string' ? req.query.before : undefined;
    const limit = parsePositiveLimit(req?.query?.limit);
    if (req?.query?.limit != null && req.query.limit !== '' && limit === null) {
      return res.status(400).json({ error: 'Invalid limit' });
    }
    const projectId = asNonEmptyString(req?.query?.projectId);
    const taskId = asNonEmptyString(req?.query?.taskId);

    try {
      const page = runHistoryStore.listRuns({
        ...(before !== undefined ? { before } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(projectId ? { projectID: projectId } : {}),
        ...(taskId ? { taskID: taskId } : {}),
      });
      if (!isAuthoritativeRunHistoryPage(page)) {
        console.error('[ScheduledTasks] run history store returned a malformed page');
        return res.status(500).json({ error: 'Failed to load run history' });
      }
      return res.json({
        runs: page.runs,
        nextCursor: page.nextCursor,
        complete: page.complete,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to load run history';
      if (/cursor/i.test(message) || /limit/i.test(message)) {
        return res.status(400).json({ error: message });
      }
      console.error('[ScheduledTasks] failed to load run history:', error);
      return res.status(500).json({ error: 'Failed to load run history' });
    }
  });

  app.get('/api/projects/:projectId/scheduled-tasks', async (req, res) => {
    const projectID = parseProjectID(req);
    if (!projectID) {
      return res.status(400).json({ error: 'projectId is required' });
    }

    try {
      const project = await findProjectByID(projectID);
      if (!project) {
        return res.status(404).json({ error: 'Project not found' });
      }

      const tasks = await projectConfigRuntime.listScheduledTasks(projectID);
      return res.json({ tasks });
    } catch (error) {
      console.error('[ScheduledTasks] failed to load tasks:', error);
      return res.status(500).json({ error: 'Failed to load schedules' });
    }
  });

  const saveTask = async (req, res) => {
    const projectID = parseProjectID(req);
    if (!projectID) {
      return res.status(400).json({ error: 'projectId is required' });
    }

    const envelopeError = taskEnvelopeError(req.body);
    if (envelopeError) {
      return res.status(400).json(envelopeError);
    }
    const taskInput = req.body.task;
    if (req.method === 'PATCH' && (
      Object.keys(taskInput).some((key) => !['id', 'name', 'enabled', 'schedule', 'execution'].includes(key))
      || (taskInput.enabled !== undefined && typeof taskInput.enabled !== 'boolean')
      || ['schedule', 'execution'].some((key) => taskInput[key] !== undefined && !isPlainObject(taskInput[key]))
    )) {
      return res.status(400).json({ error: 'Invalid task patch' });
    }

    try {
      const project = await findProjectByID(projectID);
      if (!project) {
        return res.status(404).json({ error: 'Project not found' });
      }

      const taskID = asNonEmptyString(taskInput.id);
      const existingTask = taskID ? await readExistingTask(projectID, taskID) : null;
      const partial = req.method === 'PATCH';
      if (partial && !existingTask) {
        return res.status(404).json({ error: 'Schedule not found' });
      }
      if (req.scheduledTaskCreateOnly === true && existingTask) {
        return res.status(409).json({ error: 'Task already exists', code: SCHEDULE_CONFLICT_CODE });
      }
      const guard = scheduledTaskWriteGuard(existingTask, partial ? {
        ...existingTask, ...taskInput,
        execution: { ...existingTask.execution, ...taskInput.execution },
      } : taskInput);
      if (guard.needsCatalog) {
        const refusal = await verifyConnectedModel(project, guard);
        if (refusal) {
          return res.status(refusal.status).json(refusal.body);
        }
      }

      const upserted = partial ? await projectConfigRuntime.patchScheduledTask(
        projectID, taskID, taskInput, { expected: guard.expected },
      ) : await projectConfigRuntime.upsertScheduledTask(
        projectID,
        taskInput,
        guard.expected ? { expected: guard.expected } : undefined,
      );
      const schedulerSynced = await syncAfterMutation(projectID);

      return res.json({
        tasks: upserted.tasks,
        task: upserted.task,
        created: upserted.created,
        schedulerSynced,
      });
    } catch (error) {
      if (error?.statusCode === 409 || error?.code === SCHEDULE_CONFLICT_CODE) {
        return res.status(409).json({
          error: error instanceof Error ? error.message : 'scheduled task changed before save',
          code: SCHEDULE_CONFLICT_CODE,
        });
      }
      if (error?.statusCode === 503) {
        return res.status(503).json({
          error: error instanceof Error ? error.message : 'Connected catalog is unavailable',
        });
      }
      const message = error instanceof Error ? error.message : 'Failed to save schedule';
      const statusCode = error?.statusCode === 500
        ? 500
        : message.toLowerCase().includes('required') || message.toLowerCase().includes('invalid')
          ? 400
          : 500;
      if (statusCode === 500) {
        console.error('[ScheduledTasks] failed to save task:', error);
      }
      return res.status(statusCode).json({ error: message });
    }
  };
  app.put('/api/projects/:projectId/scheduled-tasks', saveTask);
  app.patch('/api/projects/:projectId/scheduled-tasks', saveTask);

  app.delete('/api/projects/:projectId/scheduled-tasks/:taskId', async (req, res) => {
    const projectID = parseProjectID(req);
    const taskID = parseTaskID(req);
    if (!projectID) {
      return res.status(400).json({ error: 'projectId is required' });
    }
    if (!taskID) {
      return res.status(400).json({ error: 'taskId is required' });
    }

    try {
      const project = await findProjectByID(projectID);
      if (!project) {
        return res.status(404).json({ error: 'Project not found' });
      }

      const result = await projectConfigRuntime.deleteScheduledTask(projectID, taskID);
      if (!result.deleted) {
        return res.status(404).json({ error: 'Schedule not found' });
      }
      const schedulerSynced = await syncAfterMutation(projectID);
      return res.json({ tasks: result.tasks, schedulerSynced });
    } catch (error) {
      console.error('[ScheduledTasks] failed to delete task:', error);
      return res.status(500).json({ error: 'Failed to delete schedule' });
    }
  });

  app.post('/api/projects/:projectId/scheduled-tasks/:taskId/run', async (req, res) => {
    const projectID = parseProjectID(req);
    const taskID = parseTaskID(req);
    if (!projectID) {
      return res.status(400).json({ error: 'projectId is required' });
    }
    if (!taskID) {
      return res.status(400).json({ error: 'taskId is required' });
    }

    try {
      const project = await findProjectByID(projectID);
      if (!project) {
        return res.status(404).json({ error: 'Project not found' });
      }

      const result = await scheduledTasksRuntime.runNow(projectID, taskID);
      if (result.running || result.queued) {
        return res.status(409).json({ error: result.error || 'Schedule already running' });
      }
      if (result.skipped) {
        return res.status(404).json({ error: 'Schedule not found or disabled' });
      }
      if (!result.ok) {
        return res.status(500).json({
          error: result.error || 'Schedule run failed',
          task: result.task,
        });
      }

      return res.json({
        ok: true,
        task: result.task,
        sessionId: result.sessionID,
      });
    } catch (error) {
      console.error('[ScheduledTasks] failed to run task:', error);
      return res.status(500).json({ error: 'Failed to run schedule' });
    }
  });

  app.get('/api/yuri/scheduled-tasks/status', async (_req, res) => {
    try {
      if (typeof scheduledTasksRuntime.getStatus === 'function') {
        return res.json(scheduledTasksRuntime.getStatus());
      }

      const settings = await readSettingsFromDiskMigrated();
      const projects = sanitizeProjects(settings?.projects || []);

      let enabledCount = 0;
      let runningCount = 0;

      for (const project of projects) {
        try {
          const tasks = await projectConfigRuntime.listScheduledTasks(project.id);
          for (const task of tasks) {
            if (task?.enabled) {
              enabledCount += 1;
            }
            if (task?.state?.lastStatus === 'running') {
              runningCount += 1;
            }
          }
        } catch {
        }
      }

      return res.json({
        hasEnabledScheduledTasks: enabledCount > 0,
        hasRunningScheduledTasks: runningCount > 0,
        enabledScheduledTasksCount: enabledCount,
        runningScheduledTasksCount: runningCount,
      });
    } catch (error) {
      console.error('[ScheduledTasks] failed to resolve scheduled task status:', error);
      return res.status(500).json({ error: 'Failed to resolve schedule status' });
    }
  });

  app.get('/api/yuri/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const clients = getYuriEventClients();
    clients.add(res);

    let closed = false;
    let heartbeatTimer = null;
    // Half-open / stalled-drain eviction: destroy after this many consecutive
    // heartbeat cycles while the socket remains paused (no drain). Interval
    // itself is unchanged — only failure cleanup was added.
    // SSE is best-effort; authoritative data is fetched over HTTP.
    const maxPausedHeartbeatCycles = 2;

    const cleanup = () => {
      if (closed) {
        return;
      }
      closed = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      clients.delete(res);
      try {
        if (!res.destroyed && !res.writableEnded) {
          res.destroy();
        }
      } catch {
        // ignore — destroy + delete must stay idempotent
      }
    };

    try {
      writeSseEvent(res, {
        type: 'yuri:event-stream-ready',
        properties: {
          connectedAt: Date.now(),
          sessionWork: true,
        },
      });
    } catch {
      cleanup();
      return;
    }

    heartbeatTimer = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }

      try {
        const ok = writeSseEvent(res, {
          type: 'yuri:heartbeat',
          properties: {
            timestamp: Date.now(),
          },
        });
        if (ok === false || res.__ssePaused) {
          const cycles = (res.__ssePausedHeartbeatCycles || 0) + 1;
          res.__ssePausedHeartbeatCycles = cycles;
          if (cycles >= maxPausedHeartbeatCycles) {
            // Intentional half-open cleanup: TCP may still look open while the
            // relay tunnel is dead and drain never fires. SSE is best-effort;
            // authoritative data is fetched over HTTP.
            cleanup();
          }
          return;
        }
        res.__ssePausedHeartbeatCycles = 0;
      } catch {
        cleanup();
      }
    }, 25_000);

    req.on('close', cleanup);
    res.on('error', cleanup);
  });
};
