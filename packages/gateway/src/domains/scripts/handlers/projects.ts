import fs from 'node:fs';
import path from 'node:path';
import { isManagedAssistantWorkspace } from '../../assistants/assign.ts';
import { ScriptCallError, type JsonObject, type JsonValue, type ScriptHandlerMap } from '../contract.ts';
import {
  guarded,
  invalid,
  isPlainObject,
  optionalString,
  optionsArg,
  parseTarget,
  requireArgCount,
  requireString,
  requireToken,
  type ExecutionTarget,
} from './script-args.ts';

const MAX_PATHS = 24;
const MAX_LABEL = 80;

export interface RegisterProjectInput {
  readonly path?: string;
  readonly paths?: ReadonlyArray<string>;
  readonly primaryPath?: string;
  readonly label?: string;
}

export interface UpdateProjectInput {
  readonly projectId: string;
  /** `null` clears the label. */
  readonly label?: string | null;
  readonly paths?: ReadonlyArray<string>;
  readonly addPath?: string;
  readonly removePath?: string;
  readonly primaryPath?: string;
}

export interface ProjectsHandlerDeps {
  /** Local registered projects when `target` is absent, otherwise the remote Host's catalog. */
  readonly listProjects: (
    input: { readonly target?: ExecutionTarget },
    call: { readonly signal: AbortSignal },
  ) => Promise<{ readonly projects: ReadonlyArray<JsonObject>; readonly failed?: ReadonlyArray<JsonObject> }>;
  readonly registerProject: (
    input: RegisterProjectInput,
    call: { readonly signal: AbortSignal },
  ) => Promise<{ readonly project: JsonObject; readonly created: boolean }>;
  readonly registerRemoteProject: (
    input: { readonly target: ExecutionTarget; readonly path: string; readonly label?: string },
    call: { readonly signal: AbortSignal },
  ) => Promise<{ readonly project: JsonObject; readonly created: boolean }>;
  readonly updateProject: (
    input: UpdateProjectInput,
    call: { readonly signal: AbortSignal },
  ) => Promise<{ readonly project: JsonObject }>;
  readonly removeProject: (input: { readonly projectId: string }, call: { readonly signal: AbortSignal }) => Promise<unknown>;
  /** Root of managed assistant workspaces (`<dataDir>/assistant-workspaces`). */
  readonly managedWorkspaceRoot: () => string;
  /** Test seam: resolves an existing local directory to its real path. */
  readonly resolveLocalDirectory?: (candidate: string) => Promise<string>;
}

const defaultResolveLocalDirectory = async (candidate: string): Promise<string> => {
  const resolved = await fs.promises.realpath(candidate);
  const stat = await fs.promises.stat(resolved);
  if (!stat.isDirectory()) throw new Error('not a directory');
  return resolved;
};

const projectRow = (value: JsonObject): JsonObject => {
  const row: JsonObject = {};
  for (const key of ['id', 'path', 'paths', 'label', 'hostName', 'target'] as const) {
    if (value[key] !== undefined) row[key] = value[key];
  }
  return row;
};

const absolutePath = (value: unknown, field: string): string => {
  const text = requireToken(value, field, 4096);
  if (!path.isAbsolute(text)) throw invalid(`${field} must be an absolute path.`);
  return text;
};

const remoteAbsolutePath = (value: unknown, field: string): string => {
  const text = requireToken(value, field, 4096);
  if (!path.posix.isAbsolute(text) && !path.win32.isAbsolute(text)) throw invalid(`${field} must be an absolute path.`);
  return text;
};

const labelArg = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  const label = requireString(value, 'label', MAX_LABEL);
  if (/[\x00-\x1f]/.test(label)) throw invalid('label contains control characters.');
  return label;
};

const notFoundAsProject = (error: unknown): never => {
  const record = (error && typeof error === 'object' ? error : {}) as { code?: unknown };
  if (record.code === 'not_found' || record.code === 'project_not_found') {
    throw new ScriptCallError('project_not_found', 'Project is not registered on this Host.');
  }
  throw error;
};

export function makeProjectsHandlers(deps: ProjectsHandlerDeps): ScriptHandlerMap {
  const resolveLocal = deps.resolveLocalDirectory ?? defaultResolveLocalDirectory;

  /** realpath + existing directory + not an assistant workspace. */
  const registrablePath = async (candidate: string, field: string): Promise<string> => {
    let resolved: string;
    try {
      resolved = await resolveLocal(candidate);
    } catch {
      throw invalid(`${field} must be an existing directory on this Host.`);
    }
    if (isManagedAssistantWorkspace(resolved, deps.managedWorkspaceRoot())) {
      throw new ScriptCallError('workspace_forbidden', 'Projects cannot use assistant-workspaces. Choose a real project directory.');
    }
    return resolved;
  };

  const pathList = async (value: unknown, field: string): Promise<string[]> => {
    if (!Array.isArray(value) || value.length > MAX_PATHS) throw invalid(`${field} must be an array of at most ${MAX_PATHS} paths.`);
    const resolved: string[] = [];
    for (const entry of value) {
      const real = await registrablePath(absolutePath(entry, `${field}[]`), `${field}[]`);
      if (!resolved.includes(real)) resolved.push(real);
    }
    return resolved;
  };

  return {
    'projects.list': async (args, ctx) => {
      requireArgCount(args, 0, 1, 'projects.list({ target?, query? })');
      const options = optionsArg(args[0], ['target', 'query'], 'projects.list');
      const target = parseTarget(options.target);
      const query = optionalString(options.query, 'query', 256)?.toLowerCase();
      const listed = await guarded(() => deps.listProjects(target ? { target } : {}, { signal: ctx.signal }));
      const projects = listed.projects
        .map(projectRow)
        .filter((row) => {
          if (!query) return true;
          const haystack = [row.id, row.path, row.label, ...(Array.isArray(row.paths) ? row.paths : [])]
            .filter((part): part is string => typeof part === 'string')
            .join('\n')
            .toLowerCase();
          return haystack.includes(query);
        });
      const failed = (listed.failed ?? []) as JsonValue[];
      return { projects, failed, complete: failed.length === 0 };
    },

    'projects.add': async (args, ctx) => {
      requireArgCount(args, 1, 1, 'projects.add({ path | paths, primaryPath?, label?, target? })');
      const options = optionsArg(args[0], ['path', 'paths', 'primaryPath', 'label', 'target'], 'projects.add');
      const label = labelArg(options.label);
      const target = parseTarget(options.target);

      if (target) {
        if (options.paths !== undefined || options.primaryPath !== undefined) {
          throw invalid('Remote projects take a single path; paths and primaryPath are local-only.');
        }
        const remotePath = remoteAbsolutePath(options.path, 'path');
        const added = await guarded(() =>
          deps.registerRemoteProject({ target, path: remotePath, ...(label ? { label } : {}) }, { signal: ctx.signal }),
        );
        return { project: projectRow(added.project), created: added.created, target } as unknown as JsonValue;
      }

      if (options.path !== undefined && options.paths !== undefined) throw invalid('Pass either path or paths, not both.');
      let input: RegisterProjectInput;
      if (options.paths !== undefined) {
        const paths = await pathList(options.paths, 'paths');
        if (paths.length === 0 && !label) throw invalid('label is required when paths is empty.');
        let primaryPath: string | undefined;
        if (options.primaryPath !== undefined) {
          primaryPath = await registrablePath(absolutePath(options.primaryPath, 'primaryPath'), 'primaryPath');
          if (!paths.includes(primaryPath)) throw invalid('primaryPath must be one of paths.');
        }
        input = { paths, ...(primaryPath ? { primaryPath } : {}), ...(label ? { label } : {}) };
      } else {
        if (options.primaryPath !== undefined) throw invalid('primaryPath requires paths.');
        const single = await registrablePath(absolutePath(options.path, 'path'), 'path');
        input = { path: single, ...(label ? { label } : {}) };
      }
      const added = await guarded(() => deps.registerProject(input, { signal: ctx.signal }));
      return { project: projectRow(added.project), created: added.created };
    },

    'projects.update': async (args, ctx) => {
      requireArgCount(args, 2, 2, 'projects.update(projectId, { label?, paths?, addPath?, removePath?, primaryPath? })');
      const projectId = requireToken(args[0], 'projectId', 256);
      const patch = args[1];
      if (!isPlainObject(patch)) throw invalid('patch must be an object.');
      const options = optionsArg(patch, ['label', 'paths', 'addPath', 'removePath', 'primaryPath'], 'projects.update');
      if (Object.keys(options).length === 0) throw invalid('patch must change at least one field.');
      const input: { -readonly [K in keyof UpdateProjectInput]: UpdateProjectInput[K] } = { projectId };
      if (options.label !== undefined) input.label = options.label === null ? null : labelArg(options.label)!;
      if (options.paths !== undefined) input.paths = await pathList(options.paths, 'paths');
      if (options.addPath !== undefined) input.addPath = await registrablePath(absolutePath(options.addPath, 'addPath'), 'addPath');
      if (options.removePath !== undefined) input.removePath = absolutePath(options.removePath, 'removePath');
      if (options.primaryPath !== undefined) input.primaryPath = absolutePath(options.primaryPath, 'primaryPath');
      try {
        const updated = await deps.updateProject(input, { signal: ctx.signal });
        return { project: projectRow(updated.project), updated: true };
      } catch (error) {
        return guarded(async () => notFoundAsProject(error));
      }
    },

    'projects.remove': async (args, ctx) => {
      requireArgCount(args, 1, 1, 'projects.remove(projectId)');
      const projectId = requireToken(args[0], 'projectId', 256);
      try {
        await deps.removeProject({ projectId }, { signal: ctx.signal });
      } catch (error) {
        return guarded(async () => notFoundAsProject(error));
      }
      return { projectId, removed: true };
    },
  };
}
