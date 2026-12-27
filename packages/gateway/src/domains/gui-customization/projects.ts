import path from 'node:path';
import { RouteTier, type GatewayRouter, type RouteContext } from '../../core/router.ts';
import { readBytes, route } from '../assistants/support.ts';
import { localProjects } from '../config/settings-store.ts';
import {
  authorizeSkillRequest,
  isBoundSkillCaller,
  parseSkillCaller,
  type SkillAuthOptions,
  type SkillSessionClient,
} from './skill-caller.ts';
import {
  lifecycleOperations,
  pageTaskRows,
  validLifecycleInput,
  type LifecycleOperation,
  type ProjectSessionLifecycle,
  type TaskRow,
} from './projects-lifecycle.ts';
import {
  listRemoteTaskRows,
  remoteProjectOperations,
  runRemoteProjectOperation,
  validRemoteProjectInput,
  type RemoteHostGatewayLike,
  type RemoteProjectOperation,
} from './projects-remote.ts';
import { importSessionOperations, runImportSession, validImportSessionInput } from './projects-import.ts';

export const PROJECTS_SKILL_PATH = '/api/yuri/session-skills/projects';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const;
const MAX_IMPORT_BYTES = 16 * 1024 * 1024;
const MAX_STANDARD_BYTES = 16 * 1024;

const noStoreJson = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE_HEADERS });

export interface ProjectRecord {
  readonly id: string;
  readonly path: string;
  readonly paths?: ReadonlyArray<string>;
  readonly label?: string;
}

const projectResult = ({ id, path: projectPath, paths, label }: ProjectRecord) => ({
  id,
  path: projectPath,
  ...(Array.isArray(paths) ? { paths } : {}),
  ...(label ? { label } : {}),
});

const isSafeString = (value: unknown, max = 4096): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\x00-\x1f]/.test(value);

const isValidAbsolutePathsArray = (value: unknown): value is string[] =>
  Array.isArray(value)
  && value.length <= 24
  && value.every((entry) => isSafeString(entry, 4096) && path.isAbsolute(entry.trim()));

const ALL_OPERATIONS = new Set<string>([
  'describe',
  'list',
  'add',
  'update',
  'remove',
  'task-view',
  ...lifecycleOperations,
  ...remoteProjectOperations,
  ...importSessionOperations,
]);

function validInput(operation: string, input: unknown): boolean {
  if ((remoteProjectOperations as ReadonlyArray<string>).includes(operation)) {
    return validRemoteProjectInput(operation, input);
  }
  if ((lifecycleOperations as ReadonlyArray<string>).includes(operation)) {
    return validLifecycleInput(operation, input);
  }
  if ((importSessionOperations as ReadonlyArray<string>).includes(operation)) {
    return validImportSessionInput(input);
  }
  if (operation === 'task-view') {
    return (
      validLifecycleInput('task-sessions', input)
      && (input as Record<string, unknown>).directory === undefined
    );
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const record = input as Record<string, unknown>;

  if (operation === 'add') {
    const allowed = ['path', 'paths', 'primaryPath', 'label'];
    if (Object.keys(record).some((key) => !allowed.includes(key))) return false;
    if (record.label !== undefined && !isSafeString(record.label, 80)) return false;
    if (record.primaryPath !== undefined && (!isSafeString(record.primaryPath, 4096) || !path.isAbsolute(record.primaryPath.trim()))) {
      return false;
    }
    if (record.paths !== undefined) {
      if (record.path !== undefined) return false;
      if (!isValidAbsolutePathsArray(record.paths)) return false;
      if (record.paths.length === 0 && !isSafeString(record.label, 80)) return false;
      return true;
    }
    return isSafeString(record.path, 4096) && path.isAbsolute(record.path.trim());
  }

  if (operation === 'update') {
    const allowed = ['projectId', 'label', 'paths', 'addPath', 'removePath', 'primaryPath'];
    if (Object.keys(record).some((key) => !allowed.includes(key))) return false;
    if (!isSafeString(record.projectId, 4096) || record.projectId !== record.projectId.trim()) return false;
    if (record.label !== undefined && record.label !== null && record.label !== '' && !isSafeString(record.label, 80)) {
      return false;
    }
    if (record.paths !== undefined && !isValidAbsolutePathsArray(record.paths)) return false;
    if (record.addPath !== undefined && (!isSafeString(record.addPath, 4096) || !path.isAbsolute(record.addPath.trim()))) {
      return false;
    }
    if (record.removePath !== undefined && (!isSafeString(record.removePath, 4096) || !path.isAbsolute(record.removePath.trim()))) {
      return false;
    }
    if (record.primaryPath !== undefined && (!isSafeString(record.primaryPath, 4096) || !path.isAbsolute(record.primaryPath.trim()))) {
      return false;
    }
    return [record.label, record.paths, record.addPath, record.removePath, record.primaryPath].some(
      (value) => value !== undefined,
    );
  }

  const allowed = operation === 'remove' ? ['projectId'] : [];
  if (Object.keys(record).some((key) => !allowed.includes(key))) return false;
  if (operation === 'remove') return isSafeString(record.projectId, 4096) && record.projectId === record.projectId.trim();
  return true;
}

export interface RegisterProjectsSkillOptions extends SkillAuthOptions {
  readonly createClient: () => SkillSessionClient;
  readonly hostOrigin?: string | ((req: Request) => string | null | undefined);
  readonly hasAssistant?: (assistantID: string) => boolean | Promise<boolean>;
  readonly registerProject: (input: Record<string, unknown>) => Promise<{ readonly project: ProjectRecord; readonly created: boolean }>;
  readonly updateProject?: ((input: Record<string, unknown>) => Promise<{ readonly project: ProjectRecord }>) | null;
  readonly removeProject?: ((input: Record<string, unknown>) => Promise<unknown>) | null;
  readonly readSettingsFromDiskStrict: () => Promise<Record<string, unknown>>;
  readonly sanitizeProjects?: (projects: unknown) => ReadonlyArray<ProjectRecord>;
  readonly remoteHostGateway?: RemoteHostGatewayLike | null;
  readonly sessionLifecycle?: ProjectSessionLifecycle | null;
  readonly onImported?: ((session: Record<string, unknown>) => unknown | Promise<unknown>) | null;
}

function defaultSanitizeProjects(raw: unknown): ProjectRecord[] {
  return localProjects({ projects: raw }).map((project) => ({
    id: project.id,
    path: project.path,
    ...(Array.isArray(project.paths) ? { paths: project.paths } : {}),
    ...(typeof project.label === 'string' && project.label.trim() ? { label: project.label.trim() } : {}),
  }));
}

/** Session-bound Host registration; the shared project registry owns persistence. */
export function registerProjectsSkill(router: GatewayRouter, options: RegisterProjectsSkillOptions): GatewayRouter {
  const {
    createClient,
    hostOrigin,
    hasAssistant,
    registerProject,
    updateProject = null,
    removeProject = null,
    readSettingsFromDiskStrict,
    sanitizeProjects = defaultSanitizeProjects,
    remoteHostGateway = null,
    sessionLifecycle = null,
    onImported = null,
  } = options;

  router.post(
    PROJECTS_SKILL_PATH,
    route(async (ctx: RouteContext) => {
      if (!(await authorizeSkillRequest(ctx, options))) {
        return noStoreJson({ error: 'Forbidden' }, 403);
      }

      let rawBytes: Uint8Array;
      try {
        rawBytes = await readBytes(ctx.request, MAX_IMPORT_BYTES);
      } catch {
        return noStoreJson({ code: 'payload_too_large', error: 'Request payload too large' }, 413);
      }

      let body: Record<string, unknown>;
      try {
        const text = Buffer.from(rawBytes).toString('utf8');
        const parsed: unknown = text.trim() ? JSON.parse(text) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return noStoreJson({ code: 'invalid_input', error: 'Invalid project input' }, 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return noStoreJson({ code: 'invalid_input', error: 'Invalid project input' }, 400);
      }

      const operation = typeof body.operation === 'string' ? body.operation : '';
      const input = (body.input === undefined ? {} : body.input) as Record<string, unknown>;

      if (operation !== 'import-session' && rawBytes.byteLength > MAX_STANDARD_BYTES) {
        return noStoreJson({ code: 'payload_too_large', error: 'Request payload too large' }, 413);
      }

      const caller = parseSkillCaller(body);
      if (!caller || !ALL_OPERATIONS.has(operation) || !validInput(operation, input)) {
        return noStoreJson({ code: 'invalid_input', error: 'Invalid project input' }, 400);
      }

      try {
        if (!(await isBoundSkillCaller(ctx.request, caller, { createClient, hasAssistant, hostOrigin, privateBinding: options.privateBinding }))) {
          return noStoreJson({ error: 'Caller is not bound to this Host' }, 403);
        }

        const importSupported = typeof createClient?.()?.session?.import === 'function';
        if (operation === 'describe') {
          return noStoreJson({
            supported: true,
            remoteSupported: Boolean(remoteHostGateway?.supported && remoteHostGateway?.acquireTask),
            lifecycleSupported: Boolean(sessionLifecycle),
            importSupported,
            inputs: {
              add: '{path?: existing absolute Host directory, paths?: 0..N absolute Host directories (pass [] + label for a blank workspace, or 2+ paths for a multi-path workspace), primaryPath?: absolute directory from paths, label?: display name (required when paths is [])}',
              ...(updateProject
                ? {
                    update:
                      '{projectId: exact ID from list, label?: display name or null, paths?: replace attached directories (0..N), addPath?: append one existing absolute directory, removePath?: detach one directory, primaryPath?: switch primary directory among attached paths} preserves projectId and existing sessions',
                  }
                : {}),
              list: '{}',
              ...(removeProject
                ? {
                    remove:
                      '{projectId: exact ID from list} removes only the bound Host registration; preserves files, sessions and remote projects',
                  }
                : {}),
              ...(importSupported
                ? {
                    'import-session':
                      '{directory: existing absolute Host directory, title?: string, source?: string, sourceId?: string, parentID?: string, registerProject?: boolean (default true), messages: [{role:"user"|"assistant"|"system", text?, time?, thinking?, tools?:[{name,input?,output?,incomplete?,isError?}]}] | events: [{kind:"user"|"assistant-text"|"thinking"|"tool"|"marker", text?, time?, name?, input?, output?, incomplete?, isError?}]} imports one normalized historical conversation into this Host via official session.import and indexes it; supply source+sourceId for idempotent retries',
                  }
                : {}),
              'task-view':
                '{settled?: boolean (false = what the task view still lists as active), cursor?} THE task-view list: local sessions plus every Remote Project session (all project and worktree directories), newest activity first. Remote rows carry remote:{host,target} and settled=true means archived on that Host; archive them with archive-remote-session using the row directory and target',
              'task-sessions':
                '{directory?: absolute bound-Host directory, settled?: boolean filter (false = still active in the task view), cursor?: returned nextCursor} bounded Host index metadata ordered by activity, newest first; rows carry status, not full upstream history',
              'session-state':
                '{sessionID} read Host archive authority and nullable task projection; not upstream existence or live UI state',
              'settle-session':
                '{sessionID} task-view 「归档」: moves the session to the archived shelf; reversible, returns to active on new activity',
              'unsettle-session': '{sessionID} restores a task-view-archived session to active',
              'archive-session':
                '{sessionID, directory?} session-level archive (archivedAt metadata); not the task-view 「归档」',
              'unarchive-session': '{sessionID, directory?}',
              'move-session':
                '{projectId: exact local project/workspace ID from list, sessionID?: defaults to current bound session, directory?: optional absolute directory inside the target project} moves the session to the target Yuri project or multi-directory workspace (updates OpenCode directory when needed, binds metadata.yuri.workspaceId and refreshes the session index)',
              'remote-hosts': '{}',
              'remote-host-projects':
                '{target: {hubId,hostId,instanceId} from remote-hosts} lists existing projects and multi-path workspaces already registered on that remote Host (returns remoteProjectId, path, paths?, label?, alreadyAdded, hubProjectId?)',
              'add-remote':
                '{target: {hubId,hostId,instanceId} from remote-hosts, remoteProjectId?: existing remote project/workspace ID from remote-host-projects (preferred when attaching an existing remote project or multi-path workspace), path?: existing absolute remote directory, paths?: 1..24 absolute remote directories (requires label), primaryPath?: absolute directory from paths, label?}',
              'remote-projects': '{}',
              sessions: '{target, directory, cursor?}',
              'read-session': '{target, directory, sessionID, cursor?}',
              'create-session': '{target, directory, sessionID: new caller-generated ID, title?}',
              'prompt-session': '{target, directory, sessionID, messageID: stable caller-generated ID, text}',
              'archive-remote-session':
                '{target, directory, sessionID} 「归档」 of a Remote Project session: writes the real archive on that remote Host, as the task/project view does; not a local settle',
              'unarchive-remote-session': '{target, directory, sessionID} restores it',
            },
            completion:
              'add and add-remote return the persisted project and created=true/false. add-remote with remoteProjectId attaches an existing project or multi-path workspace from remote-host-projects without creating anything on the remote Host; with path or paths+label it registers on the target Host, then saves the Hub reference. Registration does not clone/create files, open a session or change an existing active selection. Retry safely after an interrupted response.',
          });
        }

        if (operation === 'import-session') {
          if (!importSupported) {
            return noStoreJson({ code: 'unsupported', error: 'Session import is unavailable on this Host' }, 501);
          }
          const signal = AbortSignal.any([ctx.request.signal, AbortSignal.timeout(60_000)]);
          const result = await runImportSession(input, {
            createClient,
            registerProject: async (regInput) => {
              const res = await registerProject(regInput);
              return { project: res.project as unknown as Record<string, unknown> };
            },
            onImported: onImported ?? undefined,
            signal,
          });
          return noStoreJson(result);
        }

        if (operation === 'task-view') {
          const local = sessionLifecycle
            ? ((await sessionLifecycle('task-rows', {})) as { rows: TaskRow[]; historyComplete: boolean })
            : { rows: [] as TaskRow[], historyComplete: false };
          const remote = await listRemoteTaskRows(remoteHostGateway);
          const page = pageTaskRows([...local.rows, ...remote.rows], {
            settled: typeof input.settled === 'boolean' ? input.settled : undefined,
            cursor: typeof input.cursor === 'string' ? input.cursor : undefined,
          });
          return noStoreJson({
            sessions: page.rows,
            nextCursor: page.nextCursor,
            indexedOnly: true,
            historyComplete: local.historyComplete,
            remoteComplete: remote.complete,
            remoteFailed: remote.failed,
          });
        }

        if ((lifecycleOperations as ReadonlyArray<string>).includes(operation)) {
          if (!sessionLifecycle) {
            return noStoreJson({ code: 'unsupported', error: 'Session lifecycle is unavailable on this Host' }, 501);
          }
          const lifecycleInput =
            operation === 'move-session' && input.sessionID === undefined && caller.kind === 'session'
              ? { ...input, sessionID: caller.id }
              : input;
          if (operation === 'move-session' && typeof lifecycleInput.sessionID !== 'string') {
            return noStoreJson({ code: 'invalid_input', error: 'Invalid project input' }, 400);
          }
          const result = await sessionLifecycle(operation as LifecycleOperation, lifecycleInput);
          return noStoreJson(result);
        }

        if ((remoteProjectOperations as ReadonlyArray<string>).includes(operation)) {
          const timeout = ['create-session', 'prompt-session'].includes(operation) ? 300_000 : 25_000;
          const signal = AbortSignal.any([ctx.request.signal, AbortSignal.timeout(timeout)]);
          const result = await runRemoteProjectOperation(
            remoteHostGateway,
            operation as RemoteProjectOperation,
            input,
            signal,
          );
          return noStoreJson(result);
        }

        if (operation === 'list') {
          const settings = await readSettingsFromDiskStrict();
          if (
            !settings
            || typeof settings !== 'object'
            || Array.isArray(settings)
            || (settings.projects !== undefined && !Array.isArray(settings.projects))
          ) {
            throw new Error('Invalid project settings');
          }
          return noStoreJson({ projects: (sanitizeProjects(settings.projects) || []).map(projectResult) });
        }

        if (operation === 'update') {
          if (!updateProject) {
            return noStoreJson({ code: 'unsupported', error: 'Workspace update is unavailable on this Host' }, 501);
          }
          const { project } = await updateProject(input);
          return noStoreJson({ project: projectResult(project), updated: true });
        }

        if (operation === 'remove') {
          if (!removeProject) {
            return noStoreJson({ code: 'unsupported', error: 'Project removal is unavailable on this Host' }, 501);
          }
          await removeProject(input);
          return noStoreJson({ projectId: input.projectId, removed: true });
        }

        const { project, created } = await registerProject(input);
        return noStoreJson({ project: projectResult(project), created });
      } catch (error) {
        const err = error as { status?: number; code?: string } | null;
        if ((lifecycleOperations as ReadonlyArray<string>).includes(operation)) {
          const status = [400, 403, 404, 409, 501, 503].includes(err?.status ?? 0) ? err!.status! : 503;
          const code = [
            'unsupported',
            'session_not_found',
            'session_archived',
            'not_found',
            'directory_mismatch',
            'validation_error',
          ].includes(err?.code ?? '')
            ? err!.code!
            : 'session_operation_failed';
          return noStoreJson(
            {
              code,
              error: 'Session operation not confirmed; inspect the same session on the bound Host before retrying.',
            },
            status,
          );
        }
        if (operation === 'remove' || operation === 'update') {
          if (err?.code === 'not_found' || err?.code === 'project_not_found') {
            return noStoreJson({ code: 'not_found', error: 'Project is not registered on this Host' }, 404);
          }
          if (err?.code === 'validation_error') {
            return noStoreJson({ code: 'validation_error', error: 'Invalid project input' }, 400);
          }
          return noStoreJson(
            {
              code: 'project_operation_failed',
              error: 'Project update was not confirmed; inspect the same project on the bound Host before retrying.',
            },
            503,
          );
        }
        if (operation === 'import-session') {
          const code = ['validation_error', 'session_conflict', 'unsupported', 'import_failed'].includes(err?.code ?? '')
            ? err!.code!
            : 'import_failed';
          const status =
            code === 'validation_error' ? 400 : code === 'session_conflict' ? 409 : code === 'unsupported' ? 501 : 503;
          return noStoreJson(
            { code, error: 'Session import was not confirmed; inspect the bound Host before retrying.' },
            status,
          );
        }
        const code = [
          'validation_error',
          'project_not_found',
          'project_unavailable',
          'remote_unavailable',
          'remote_target_mismatch',
          'remote_response_invalid',
        ].includes(err?.code ?? '')
          ? err!.code!
          : 'project_operation_failed';
        return noStoreJson(
          {
            code,
            error: 'Project operation was not confirmed; inspect the same target before retrying. Never retry against the local Host.',
          },
          code === 'validation_error' ? 400 : code === 'project_not_found' ? 404 : 503,
        );
      }
    }),
    RouteTier.YURI_DOMAINS,
  );

  return router;
}
