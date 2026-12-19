import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { GatewayHttpError, GatewayNotFoundError, GatewayValidationError } from '../../core/errors.ts';
import { RouteTier, type GatewayRouter, type RouteContext } from '../../core/router.ts';
import { readBytes, route } from '../assistants/support.ts';
import { localProjects, projectRoots, type LocalProject } from '../config/settings-store.ts';
import {
  authorizeSkillRequest,
  formatSessionSkillCommand,
  isBoundSkillCaller,
  normalizeLoopbackOrigin,
  parseSkillCaller,
  resolveHostOrigin,
  type SkillAuthOptions,
  type SkillSessionClient,
} from '../gui-customization/skill-caller.ts';
import { readScheduledTaskSkillReference, YURI_SKILL_ID, type CustomizationSkillInstaller, type SkillBinding } from '../gui-customization/session-skill.ts';
import { summarizeScriptRun } from '../assistants/contact-tools.ts';
import { ScriptRunnerError, type ScriptRunner } from '../scripts/contract.ts';
import type { RunQuery, ScheduledTasksServiceShape } from './scheduled-tasks.ts';

const execFileAsync = promisify(execFile);

export const SCHEDULED_TASK_SKILL_PATH = '/api/yuri/session-skills/scheduled-task';
export const SCHEDULED_TASKS_SKILL_PATH = '/api/yuri/session-skills/scheduled-tasks';
export const SCHEDULED_TASK_SKILL_KEY = 'yuri.scheduled-task';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const;
const MAX_BODY_BYTES = 256 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const OPERATIONS = new Set([
  'check',
  'describe',
  'list',
  'get',
  'create',
  'update',
  'pause',
  'resume',
  'delete',
  'run-now',
  'list-runs',
  'run-script',
]);

const noStoreJson = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE_HEADERS });

export interface ScheduledTaskProjectInfo {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly paths?: ReadonlyArray<string>;
}

export interface ScheduledTaskSessionSkillOptions {
  readonly yuriDataDir: string;
  /** Optional explicit directory containing `scheduled-task-client.mjs`. */
  readonly sourceDir?: string;
  /** Override node/bun executable path used when formatting helper commands. */
  readonly executable?: string;
  /** Script runner getter for the `run-script` operation; absent or null answers 503. */
  readonly scriptRunner?: () => ScriptRunner | null;
}

export interface AttachScheduledTaskSessionOptions {
  readonly hostOrigin: string;
  readonly upstreamOrigin?: string;
  readonly registrationFile?: string;
  readonly tokenFile?: string;
  /** Auth headers for local-gateway token mode; written to a `0600` file, never embedded in commands. */
  readonly authHeaders?: Record<string, string>;
  /** Override bridge endpoint path embedded in binding; defaults to `/api/yuri/session-skills/scheduled-tasks`. */
  readonly endpointPath?: string;
  /** Skip preflight execution of `check` (e.g., when attaching before listener accepts traffic in unit tests). */
  readonly skipPreflight?: boolean;
  readonly runClient?: (
    file: string,
    args: ReadonlyArray<string>,
    options: Record<string, unknown>,
  ) => Promise<{ stdout: string; stderr?: string }>;
  /** Optional customization installer to also attach `yuri.customization` in the same admission step. */
  readonly customizationSkill?: CustomizationSkillInstaller | null;
  readonly hasRemoteConnections?: boolean;
  readonly hasFleet?: boolean;
  readonly fleetContextXml?: string | null;
}

export interface RegisterScheduledTaskSkillRoutesOptions extends SkillAuthOptions {
  readonly scheduledTasks: Pick<
    ScheduledTasksServiceShape,
    'list' | 'listForProject' | 'get' | 'upsert' | 'patch' | 'remove' | 'setEnabled' | 'runNow' | 'listRuns'
  >;
  readonly createClient: () => SkillSessionClient;
  readonly hostOrigin?: string | ((req: Request) => string | null | undefined);
  readonly hasAssistant?: (assistantID: string) => boolean | Promise<boolean>;
  readonly listProjects?: () => Promise<ReadonlyArray<ScheduledTaskProjectInfo>>;
  readonly readSettings?: () => Promise<Record<string, unknown>>;
  readonly validateDirectoryPath?: (directory: unknown) => Promise<{ readonly ok: boolean; readonly directory?: string }>;
  readonly isBlockedProviderId?: (providerID: string) => boolean;
}

function resolveAutomationAsset(filename: string, customSourceDir?: string): string {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates: string[] = [];
  if (customSourceDir) {
    candidates.push(path.join(customSourceDir, filename));
  }
  candidates.push(
    path.resolve(baseDir, filename),
    path.resolve(baseDir, 'session-skills', filename),
    path.resolve(baseDir, '../session-skills', filename),
    path.resolve(baseDir, 'automation', filename),
    path.resolve(baseDir, '../automation', filename),
    path.resolve(baseDir, '../domains/automation', filename),
    path.resolve(baseDir, '..', filename),
  );
  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) return candidate;
  }
  throw new Error(`Shipped scheduled-task session skill asset not found: ${filename}`);
}

async function writeAtomicFile(target: string, content: string, mode = 0o600): Promise<void> {
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function defaultValidateDirectory(directory: unknown): Promise<{ readonly ok: boolean; readonly directory?: string }> {
  if (typeof directory !== 'string' || !directory.trim() || !path.isAbsolute(directory.trim())) {
    return { ok: false };
  }
  try {
    const trimmed = directory.trim();
    const info = await stat(trimmed);
    if (!info.isDirectory()) return { ok: false };
    return { ok: true, directory: await realpath(trimmed) };
  } catch {
    return { ok: false };
  }
}

function projectDisplayName(project: LocalProject): string {
  if (typeof project.label === 'string' && project.label.trim()) return project.label.trim();
  if (typeof project.name === 'string' && project.name.trim()) return project.name.trim();
  return path.basename(project.path) || project.path;
}

async function selectCurrentProject(
  projects: ReadonlyArray<ScheduledTaskProjectInfo>,
  directory: string,
  validateDirectoryPath: (dir: unknown) => Promise<{ readonly ok: boolean; readonly directory?: string }>,
): Promise<ScheduledTaskProjectInfo | null> {
  const target = path.resolve(directory);
  const candidates: Array<{ project: ScheduledTaskProjectInfo; root: string }> = [];
  for (const project of projects) {
    const rawRoots = Array.isArray(project.paths) && project.paths.length > 0 ? project.paths : [project.path];
    for (const rawRoot of rawRoots) {
      if (typeof rawRoot !== 'string' || !rawRoot) continue;
      const validated = await validateDirectoryPath(rawRoot);
      const resolvedRoot = path.resolve(validated.ok && validated.directory ? validated.directory : rawRoot);
      if (target === resolvedRoot || target.startsWith(`${resolvedRoot}${path.sep}`)) {
        candidates.push({ project, root: resolvedRoot });
      }
    }
  }
  candidates.sort((a, b) => b.root.length - a.root.length);
  return candidates[0]?.project ?? null;
}

function mapServiceErrorStatus(error: unknown): { status: number; message: string } | null {
  if (error instanceof ScriptRunnerError) {
    return { status: error.code === 'overlap' ? 409 : 400, message: error.message };
  }
  if (error instanceof GatewayValidationError) return { status: 400, message: error.message };
  if (error instanceof GatewayNotFoundError) return { status: 404, message: error.message };
  if (error instanceof GatewayHttpError) return { status: error.status, message: error.message };
  const err = error as { status?: number; message?: string } | null;
  if (typeof err?.status === 'number' && err.status >= 400 && err.status < 600) {
    return { status: err.status, message: err.message || 'Scheduled task request failed' };
  }
  return null;
}

/**
 * Stages `scheduled-task-client.mjs` into `yuriDataDir/session-skills/<hash>/`,
 * provides `attachToSession(...)` for `POST /api/session` admission, and registers the
 * authenticated bridge routes on `GatewayRouter`.
 */
export function createScheduledTaskSessionSkill(options: ScheduledTaskSessionSkillOptions) {
  const { yuriDataDir, sourceDir, executable = process.execPath, scriptRunner } = options;
  let resourcesPromise: Promise<{ readonly script: string; readonly skill: string }> | undefined;
  /** Tracks session-created task ownership in-process so `list` surfaces `own: true`. */
  const sourceSessionByTask = new Map<string, string>();
  const taskKey = (projectId: string, taskId: string) => JSON.stringify([projectId, taskId]);

  const prepareResources = (): Promise<{ readonly script: string; readonly skill: string }> => {
    resourcesPromise ??= (async () => {
      const [client, skill] = await Promise.all([
        readFile(resolveAutomationAsset('scheduled-task-client.mjs', sourceDir), 'utf8'),
        readScheduledTaskSkillReference(),
      ]);
      const hash = createHash('sha256').update(client).update(skill).digest('hex').slice(0, 16);
      const directory = path.join(yuriDataDir, 'session-skills', hash);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const script = path.join(directory, 'scheduled-task.mjs');
      await writeAtomicFile(script, client, 0o600);
      return { script, skill };
    })().catch((error) => {
      resourcesPromise = undefined;
      throw error;
    });
    return resourcesPromise;
  };

  /** Write a `0600` credential file so auth headers never enter command args or instructions. */
  const ensureTokenFile = async (hostOrigin: string, authHeaders: Record<string, string>): Promise<string> => {
    const normalized = normalizeLoopbackOrigin(hostOrigin);
    if (!normalized) throw new Error('Invalid loopback hostOrigin for scheduled-task skill token file');
    const entries = Object.entries(authHeaders).filter(
      ([k, v]) => typeof k === 'string' && typeof v === 'string' && v.trim().length > 0,
    );
    if (entries.length === 0) throw new Error('Auth headers are empty');
    const payload = JSON.stringify({ hostOrigin: normalized, headers: Object.fromEntries(entries) });
    const hash = createHash('sha256').update(payload).digest('hex').slice(0, 16);
    const dir = path.join(yuriDataDir, 'session-skills');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tokenFile = path.join(dir, `.scheduled-task-skill-auth-${hash}.json`);
    await writeAtomicFile(tokenFile, payload, 0o600);
    return tokenFile;
  };

  const attachToSession = async (
    client: SkillSessionClient,
    sessionID: string,
    attachOptions: AttachScheduledTaskSessionOptions,
  ) => {
    const hostOrigin = normalizeLoopbackOrigin(attachOptions.hostOrigin);
    if (!hostOrigin) throw new Error('Valid loopback hostOrigin is required');

    let binding: SkillBinding;
    if (attachOptions.registrationFile && attachOptions.upstreamOrigin) {
      binding = {
        hostOrigin,
        upstreamOrigin: attachOptions.upstreamOrigin,
        registrationFile: attachOptions.registrationFile,
      };
    } else if (attachOptions.tokenFile) {
      binding = { hostOrigin, tokenFile: attachOptions.tokenFile };
    } else if (attachOptions.authHeaders && Object.keys(attachOptions.authHeaders).length > 0) {
      const tokenFile = await ensureTokenFile(hostOrigin, attachOptions.authHeaders);
      binding = { hostOrigin, tokenFile };
    } else {
      throw new Error('Scheduled-task skill binding requires registrationFile, tokenFile, or authHeaders');
    }

    const { script } = await prepareResources();
    const encoded = Buffer.from(
      JSON.stringify({
        ...binding,
        sessionID,
        ...(attachOptions.endpointPath ? { endpointPath: attachOptions.endpointPath } : {}),
      }),
    ).toString('base64url');

    if (!attachOptions.skipPreflight) {
      const runner = attachOptions.runClient ?? execFileAsync;
      const checked = await runner(executable, [script, encoded, 'check'], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        windowsHide: true,
        timeout: 35_000,
        maxBuffer: 64 * 1024,
      });
      const parsed = JSON.parse(checked.stdout) as { ready?: boolean };
      if (parsed?.ready !== true) throw new Error('Skill preflight was not confirmed');
    }

    const put = client?.session?.instructions?.entry?.put;
    if (typeof put !== 'function') {
      throw new Error('OpenCode client does not support session.instructions.entry.put');
    }

    const describeCommand = formatSessionSkillCommand(executable, script, encoded, 'describe');
    await put({
      sessionID,
      key: SCHEDULED_TASK_SKILL_KEY,
      value: `For scheduled tasks, load skill({"id":"${YURI_SKILL_ID}"}) and read its scheduled-task reference.\nBound scheduled-task helper: ${describeCommand}`,
    });

    if (attachOptions.customizationSkill) {
      await attachOptions.customizationSkill.injectSessionInstructions(client, sessionID, {
        projectBinding: binding,
        ...(attachOptions.hasRemoteConnections ? { remoteBinding: binding } : {}),
        ...(attachOptions.hasFleet ? { fleetBinding: binding, fleetContextXml: attachOptions.fleetContextXml ?? null } : {}),
      });
    }

    return { script, describeCommand, key: SCHEDULED_TASK_SKILL_KEY, binding };
  };

  const registerRoutes = (router: GatewayRouter, routeOptions: RegisterScheduledTaskSkillRoutesOptions): GatewayRouter => {
    const {
      scheduledTasks,
      createClient,
      hostOrigin,
      hasAssistant,
      validateDirectoryPath = defaultValidateDirectory,
      isBlockedProviderId = () => false,
    } = routeOptions;

    const loadProjects = async (): Promise<ReadonlyArray<ScheduledTaskProjectInfo>> => {
      if (routeOptions.listProjects) return routeOptions.listProjects();
      if (routeOptions.readSettings) {
        const settings = await routeOptions.readSettings();
        return localProjects(settings).map((project) => ({
          id: project.id,
          name: projectDisplayName(project),
          path: project.path,
          paths: projectRoots(project),
        }));
      }
      return [];
    };

    const handler = route(async (ctx: RouteContext) => {
      if (!(await authorizeSkillRequest(ctx, routeOptions))) {
        return noStoreJson({ error: 'Forbidden' }, 403);
      }

      let rawBytes: Uint8Array;
      try {
        rawBytes = await readBytes(ctx.request, MAX_BODY_BYTES);
      } catch {
        return noStoreJson({ error: 'Payload too large' }, 413);
      }

      let body: Record<string, unknown>;
      try {
        const text = Buffer.from(rawBytes).toString('utf8');
        const parsed: unknown = text.trim() ? JSON.parse(text) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return noStoreJson({ error: 'Invalid skill request' }, 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return noStoreJson({ error: 'Invalid skill request' }, 400);
      }

      const operation = typeof body.operation === 'string' ? body.operation : '';
      const caller = parseSkillCaller(body);
      if (!caller || !OPERATIONS.has(operation)) {
        return noStoreJson({ error: 'Invalid skill request' }, 400);
      }

      try {
        const client = createClient();
        let session: Record<string, unknown> | null = null;
        if (caller.kind === 'session') {
          const expectedOrigin = resolveHostOrigin(ctx.request, hostOrigin);
          if (!expectedOrigin) return noStoreJson({ error: 'Session is not bound to this Host' }, 403);
          session = (await client.session.get({ sessionID: caller.id })) ?? null;
          const yuri = (session?.metadata as Record<string, unknown> | undefined)?.yuri as Record<string, unknown> | undefined;
          const boundOrigin = (yuri?.scheduledTaskSkill as Record<string, unknown> | undefined)?.hostOrigin;
          if (typeof boundOrigin !== 'string' || normalizeLoopbackOrigin(boundOrigin) !== expectedOrigin) {
            return noStoreJson({ error: 'Session is not bound to this Host' }, 403);
          }
        } else if (!(await isBoundSkillCaller(ctx.request, caller, { createClient, hasAssistant, hostOrigin }))) {
          return noStoreJson({ error: 'Caller is not bound to this Host' }, 403);
        }

        if (operation === 'check') {
          return noStoreJson({ ready: true });
        }

        const sessionLocation = session?.location as Record<string, unknown> | undefined;
        const directoryResult = await validateDirectoryPath(sessionLocation?.directory ?? session?.directory);
        const directory = directoryResult.ok ? directoryResult.directory ?? null : null;
        const projects = await loadProjects();
        const currentProject = directory ? await selectCurrentProject(projects, directory, validateDirectoryPath) : null;

        if (operation === 'describe') {
          const { skill } = await prepareResources();
          return noStoreJson({
            skill,
            project: currentProject ? { id: currentProject.id, name: currentProject.name } : null,
            projects: projects.map(({ id, name }) => ({ id, name })),
            globalScriptTasks: { projectId: '' },
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          });
        }

        const rawInput = body.input;
        const payload = (rawInput === undefined ? {} : rawInput) as Record<string, unknown>;

        if (operation === 'run-script') {
          if (
            !payload
            || typeof payload !== 'object'
            || Array.isArray(payload)
            || Object.keys(payload).some((key) => !['source', 'name', 'wait'].includes(key))
            || typeof payload.source !== 'string'
            || !payload.source.trim()
            || (payload.name !== undefined && (typeof payload.name !== 'string' || !payload.name.trim()))
            || (payload.wait !== undefined && typeof payload.wait !== 'boolean')
          ) {
            return noStoreJson({ error: 'Invalid script input' }, 400);
          }
          const runner = scriptRunner?.() ?? null;
          if (!runner) return noStoreJson({ error: 'Script runtime is unavailable' }, 503);
          const wait = payload.wait !== false;
          const handle = await runner.start({
            source: payload.source,
            ...(typeof payload.name === 'string' ? { name: payload.name.trim() } : {}),
            trigger: 'adhoc',
            caller: caller.kind === 'session'
              ? { kind: 'session', sessionID: caller.id }
              : { kind: 'assistant', assistantID: caller.id },
            task: null,
          });
          if (!wait) return noStoreJson(summarizeScriptRun({ runId: handle.runId }));
          const onAbort = () => { runner.cancel(handle.runId); };
          ctx.request.signal.addEventListener('abort', onAbort, { once: true });
          try {
            const outcome = await handle.done;
            return noStoreJson(summarizeScriptRun({ runId: handle.runId, outcome }));
          } finally {
            ctx.request.signal.removeEventListener('abort', onAbort);
          }
        }

        const allowed =
          operation === 'create'
            ? ['projectId', 'name', 'enabled', 'schedule', 'execution', 'script']
            : operation === 'update'
              ? ['projectId', 'taskId', 'name', 'enabled', 'schedule', 'execution', 'script']
              : operation === 'list'
                ? ['projectId']
                : operation === 'list-runs'
                  ? ['projectId', 'taskId', 'limit', 'before']
                  : ['projectId', 'taskId'];

        if (
          !payload
          || typeof payload !== 'object'
          || Array.isArray(payload)
          || Object.keys(payload).some((key) => !allowed.includes(key))
          || (payload.projectId !== undefined && payload.projectId !== '' && (typeof payload.projectId !== 'string' || !payload.projectId.trim()))
          || (payload.taskId !== undefined && (typeof payload.taskId !== 'string' || !payload.taskId.trim()))
          || (payload.enabled !== undefined && typeof payload.enabled !== 'boolean')
          || (payload.script !== undefined && (typeof payload.script !== 'string' || !payload.script.trim() || (payload.execution !== undefined)))
          || (payload.limit !== undefined && (!Number.isInteger(payload.limit) || (payload.limit as number) < 1 || (payload.limit as number) > 100))
          || (payload.before !== undefined && (typeof payload.before !== 'string' || !payload.before.trim()))
          || (['schedule', 'execution'] as const).some(
            (key) =>
              payload[key] !== undefined
              && (!payload[key] || typeof payload[key] !== 'object' || Array.isArray(payload[key])),
          )
        ) {
          return noStoreJson({ error: 'Invalid task input' }, 400);
        }

        if (operation === 'list-runs') {
          if (payload.projectId !== undefined && payload.projectId !== '' && !projects.some(({ id }) => id === payload.projectId)) {
            return noStoreJson({ error: 'Configured project not found; choose a project from describe' }, 404);
          }
          const query: RunQuery = {
            ...(typeof payload.projectId === 'string' ? { projectId: payload.projectId } : {}),
            ...(typeof payload.taskId === 'string' ? { taskId: payload.taskId } : {}),
            ...(typeof payload.limit === 'number' ? { limit: payload.limit } : {}),
            ...(typeof payload.before === 'string' ? { before: payload.before } : {}),
          };
          const runs = scheduledTasks.listRuns(query);
          return noStoreJson(runs);
        }

        const project =
          payload.projectId === undefined
            ? currentProject
            : payload.projectId === '' ? { id: '', path: '' } : projects.find(({ id }) => id === payload.projectId) ?? null;
        const globalList = operation === 'list' && payload.projectId === undefined;
        if (!globalList && !project) {
          return noStoreJson({ error: 'Configured project not found; choose a project from describe' }, 404);
        }

        const targetID = payload.taskId;
        if (!['create', 'list'].includes(operation) && (typeof targetID !== 'string' || !targetID.trim())) {
          return noStoreJson({ error: 'taskId is required' }, 400);
        }

        if (operation === 'list') {
          const rows = globalList
            ? scheduledTasks.list()
            : (await scheduledTasks.listForProject(project!.id)).map((task) => ({ projectId: project!.id, task }));
          const tasks = rows
            .map(({ projectId, task }) => {
              const sourceSession =
                (task as unknown as { sourceSessionID?: string }).sourceSessionID ?? sourceSessionByTask.get(taskKey(projectId, task.id));
              return {
                ...task,
                projectId,
                own: caller.kind === 'session' && sourceSession === caller.id,
                currentProject: projectId === currentProject?.id,
              };
            })
            .sort((a, b) => Number(b.own) - Number(a.own) || Number(b.currentProject) - Number(a.currentProject));
          return noStoreJson({ tasks, failedProjectIds: [] });
        }

        if (operation === 'get') {
          const found = scheduledTasks.get(targetID as string, project!.id);
          return noStoreJson({ projectId: found.projectId, task: found.task });
        }

        if (operation === 'create') {
          const taskID = body.taskID;
          if (typeof taskID !== 'string' || !UUID_RE.test(taskID)) {
            return noStoreJson({ error: 'Expected a new task' }, 400);
          }
          // Enforce create-only semantics: duplicate taskID returns 409.
          let alreadyExists = false;
          try {
            scheduledTasks.get(taskID, project!.id);
            alreadyExists = true;
          } catch {
            alreadyExists = false;
          }
          if (alreadyExists) {
            return noStoreJson({ error: 'Scheduled task already exists' }, 409);
          }

          const { projectId: _projectId, script, ...taskInput } = payload;
          const scriptExecution = typeof script === 'string' ? { kind: 'script', source: script } : taskInput.execution;
          if (scriptExecution && typeof scriptExecution === 'object' && 'kind' in scriptExecution && scriptExecution.kind === 'script') {
            const result = await scheduledTasks.upsert(project!.id, {
              ...taskInput,
              id: taskID,
              execution: scriptExecution,
            } as Parameters<typeof scheduledTasks.upsert>[1]);
            if (caller.kind === 'session') {
              sourceSessionByTask.set(taskKey(project!.id, result.task.id), caller.id);
            }
            return noStoreJson({
              projectId: project!.id,
              task: result.task,
              created: result.created,
              schedulerSynced: true,
            });
          }
          const execution = taskInput.execution as Record<string, unknown> | undefined;
          if (!execution || typeof execution !== 'object' || Array.isArray(execution)) {
            return noStoreJson({ error: 'Execution is required' }, 400);
          }

          let rawModel = session?.model as { providerID?: string; id?: string; modelID?: string; variant?: string } | undefined;
          if (!rawModel && typeof client.model?.default === 'function') {
            const defaultResp = await client.model.default({ location: { directory: project!.path } }).catch(() => null);
            const data = (defaultResp as { data?: Record<string, unknown> } | null)?.data ?? defaultResp;
            if (data && typeof data === 'object') {
              rawModel = data as { providerID?: string; id?: string; modelID?: string; variant?: string };
            }
          }
          const model =
            rawModel && typeof rawModel.providerID === 'string' && !isBlockedProviderId(rawModel.providerID)
              ? rawModel
              : undefined;

          const result = await scheduledTasks.upsert(project!.id, {
            ...taskInput,
            id: taskID,
            execution: {
              ...(model?.providerID ? { providerID: model.providerID } : {}),
              ...(model?.id || model?.modelID ? { modelID: model.id ?? model.modelID } : {}),
              ...(typeof session?.agent === 'string' ? { agent: session.agent } : {}),
              ...(model?.variant ? { variant: model.variant } : {}),
              ...execution,
            },
          });
          if (caller.kind === 'session') {
            sourceSessionByTask.set(taskKey(project!.id, result.task.id), caller.id);
          }
          return noStoreJson({
            projectId: project!.id,
            task: result.task,
            created: result.created,
            schedulerSynced: true,
          });
        }

        if (operation === 'update') {
          const { projectId: _projectId, taskId: _taskId, script, ...rest } = payload;
          const changes = typeof script === 'string' ? { ...rest, execution: { kind: 'script', source: script } } : rest;
          const result = await scheduledTasks.patch(targetID as string, changes, project!.id);
          return noStoreJson({ projectId: project!.id, task: result.task, schedulerSynced: true });
        }

        if (operation === 'pause' || operation === 'resume') {
          const result = await scheduledTasks.setEnabled(targetID as string, operation === 'resume', project!.id);
          return noStoreJson({ projectId: project!.id, task: result.task, schedulerSynced: true });
        }

        if (operation === 'delete') {
          await scheduledTasks.remove(targetID as string, project!.id);
          sourceSessionByTask.delete(taskKey(project!.id, targetID as string));
          return noStoreJson({ projectId: project!.id, taskId: targetID, deleted: true, schedulerSynced: true });
        }

        // operation === 'run-now'
        const runResult = await scheduledTasks.runNow(targetID as string, project!.id);
        return noStoreJson(runResult);
      } catch (error) {
        const mapped = mapServiceErrorStatus(error);
        if (mapped) {
          return noStoreJson({ error: mapped.message }, mapped.status);
        }
        return noStoreJson({ error: 'Scheduled task capability is temporarily unavailable' }, 503);
      }
    });

    router.post(SCHEDULED_TASKS_SKILL_PATH, handler, RouteTier.YURI_DOMAINS);
    router.post(SCHEDULED_TASK_SKILL_PATH, handler, RouteTier.YURI_DOMAINS);
    return router;
  };

  return {
    prepareResources,
    ensureTokenFile,
    attachToSession,
    registerRoutes,
  };
}

export type ScheduledTaskSessionSkill = ReturnType<typeof createScheduledTaskSessionSkill>;
