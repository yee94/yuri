import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { trimTrailingSlashes } from '../../core/values.ts';
import type { SessionIndexApi } from '../sessions/session-index.ts';
import { projectSessionWithMetadata, type SessionMetadataApi } from '../sessions/metadata-and-folders.ts';
import { errorStatus, isNotFound, isPlainObject, type Json } from '../sessions/shared.ts';
import type { SkillSessionClient } from './skill-caller.ts';

export const WORKSPACE_INSTRUCTION_KEY = 'yuri.workspace';

export const lifecycleOperations = [
  'task-sessions',
  'session-state',
  'settle-session',
  'unsettle-session',
  'archive-session',
  'unarchive-session',
  'move-session',
] as const;

export type LifecycleOperation = (typeof lifecycleOperations)[number];

export interface LifecycleProjectRecord {
  readonly id: string;
  readonly path: string;
  readonly paths?: ReadonlyArray<string>;
  readonly label?: string;
}

export interface TaskRow {
  readonly sessionID: string;
  readonly directory: string;
  readonly title: string;
  readonly settled: boolean;
  readonly pinned: boolean;
  readonly status: string;
  readonly workspaceId?: string;
  readonly activityUpdatedAt?: number;
  readonly remote?: {
    readonly host: string;
    readonly target: { readonly hubId: string; readonly hostId: string; readonly instanceId: string };
  };
}

export interface SessionArchiveServiceLike {
  readonly setArchive: (input: {
    readonly sessionID: string;
    readonly archivedAt: number;
    readonly directory?: string;
  }) => Promise<{ readonly archivedAt: number; readonly index?: { readonly ok: boolean; readonly retryable?: boolean } }>;
}

export interface SessionMetadataStoreLike {
  readonly get: (sessionID: string) => Promise<Json | undefined>;
  readonly getAll?: () => Promise<Record<string, Json>>;
}

export interface ProjectSessionLifecycleDeps {
  readonly sessionIndexService: Pick<
    SessionIndexApi,
    'snapshot' | 'findBySessionId' | 'setSettled' | 'clearSettled' | 'remove' | 'upsert'
  > & {
    readonly move?: SessionIndexApi['move'];
    readonly publishChange?: () => void;
  };
  /** Native Gateway metadata service (`sessions/metadata-and-folders.ts`). */
  readonly sessionMetadata?: Pick<SessionMetadataApi, 'get' | 'record' | 'set'>;
  /** Optional legacy-shaped metadata store (for compatibility or tests). */
  readonly sessionMetadataStore?: SessionMetadataStoreLike;
  /** Optional explicit archive service; defaults to Gateway `sessionMetadata` + `sessionIndexService`. */
  readonly sessionArchiveService?: SessionArchiveServiceLike;
  /** Authoritative local project list reader (required for `move-session`). */
  readonly readProjects?: () => Promise<ReadonlyArray<LifecycleProjectRecord>>;
  /** Upstream OpenCode client factory (required for `move-session`). */
  readonly createClient?: () => SkillSessionClient;
  readonly publishSessionIndexChange?: () => void;
  readonly publishEvent?: (type: string, properties: Json) => void;
}

export type ProjectSessionLifecycle = (
  operation: LifecycleOperation | 'task-rows',
  input: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export function validLifecycleInput(operation: string, input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const record = input as Record<string, unknown>;
  const allowed =
    operation === 'task-sessions'
      ? ['directory', 'cursor', 'settled']
      : operation === 'move-session'
        ? ['sessionID', 'projectId', 'directory']
        : operation === 'archive-session' || operation === 'unarchive-session'
          ? ['sessionID', 'directory']
          : ['sessionID'];
  if (
    Object.entries(record).some(
      ([key, value]) =>
        !allowed.includes(key)
        || (key === 'settled'
          ? typeof value !== 'boolean'
          : typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\x00-\x1f]/.test(value)),
    )
  ) {
    return false;
  }
  if (record.directory !== undefined && !path.isAbsolute(record.directory as string)) return false;
  if (operation === 'task-sessions') {
    return record.cursor === undefined || /^(0|[1-9]\d{0,8})$/.test(record.cursor as string);
  }
  if (operation === 'move-session') {
    if (typeof record.projectId !== 'string' || !record.projectId.trim() || record.projectId !== record.projectId.trim()) {
      return false;
    }
    if (record.sessionID === undefined) return true;
  }
  return (
    typeof record.sessionID === 'string'
    && /^ses[A-Za-z0-9_]+$/.test(record.sessionID)
    && record.sessionID.length <= 256
  );
}

/** Filter by `settled`, order by activity (newest first) and cut one 50-row page. */
export function pageTaskRows(
  rows: ReadonlyArray<TaskRow>,
  input: { readonly settled?: boolean; readonly cursor?: string },
): { readonly rows: TaskRow[]; readonly nextCursor: string | null } {
  const sorted = rows
    .filter((row) => input.settled === undefined || row.settled === input.settled)
    .sort((a, b) => (b.activityUpdatedAt ?? 0) - (a.activityUpdatedAt ?? 0) || (a.sessionID < b.sessionID ? 1 : -1));
  const offset = Number(input.cursor ?? 0);
  return {
    rows: sorted.slice(offset, offset + 50),
    nextCursor: offset + 50 < sorted.length ? String(offset + 50) : null,
  };
}

const lifecycleError = (message: string, code: string, status: number) =>
  Object.assign(new Error(message), { code, status });

const unavailable = () => lifecycleError('Session lifecycle unavailable', 'unsupported', 501);
const notFound = () => lifecycleError('Session not found', 'session_not_found', 404);

const readHostArchivedAt = (stored: Json | undefined): number | undefined => {
  const stamp = stored?.yuri?.archive?.archivedAt;
  return typeof stamp === 'number' && Number.isFinite(stamp) ? stamp : undefined;
};

const isSessionArchived = (session: Json): boolean => Number(session?.time?.archived ?? 0) > 0;

const normalizeDir = (value: unknown): string =>
  typeof value === 'string' && value.trim() ? trimTrailingSlashes(value.trim()).replace(/^\/$/, '') : '';

const canonicalDir = async (dir: string): Promise<string> => {
  const norm = normalizeDir(dir);
  if (!norm) return '';
  try {
    return normalizeDir(await realpath(norm));
  } catch {
    return norm;
  }
};

const isWithinNormalizedDir = (dir: string, root: string): boolean => {
  if (!dir || !root) return false;
  return dir === root || dir.startsWith(`${root}/`);
};

const basenameOf = (dir: string): string => dir.split('/').filter(Boolean).at(-1) || dir;

function buildWorkspaceInstruction(
  project: LifecycleProjectRecord,
  attached: readonly string[],
  activeDirectory: string,
): string | null {
  const label = (typeof project.label === 'string' && project.label.trim())
    || (attached[0] ? basenameOf(attached[0]) : project.id);
  const isBlank = Array.isArray(project.paths) && project.paths.length === 0;
  if (isBlank && attached.length === 0) {
    return [
      `Yuri workspace context: "${label}" (workspaceId: ${project.id}).`,
      'This workspace has no attached project directories yet. Treat it as a general workspace without assuming a Git repository or codebase root unless the user attaches paths or specifies an explicit path.',
    ].join('\n');
  }
  if (attached.length <= 1) return null;
  const cwd = normalizeDir(activeDirectory) || attached[0]!;
  return [
    `This session works in the Yuri workspace "${label}" (workspaceId: ${project.id}), which consists of ${attached.length} directories together:`,
    ...attached.map((dir) => `- ${basenameOf(dir)}: ${dir}`),
    'Rules for the whole session, not only this message:',
    `- "This project", "the workspace", "your working directory", "pwd" and similar wording always mean all ${attached.length} directories above as one unit. Never describe the scope as a single directory.`,
    '- When the user asks about the scope, structure, or contents of the project, or to look at / review / search the project, cover every directory above, each by its absolute path.',
    `- Shell commands start in ${cwd} only as a technical default. For any other directory, pass its absolute path or change directory explicitly.`,
    '- Keep per-directory conventions (package manager, build scripts, Git branch/worktree state) scoped to their own directory; a directory may not be a Git repository.',
    '- Yuri shows branches read-only; run git checkout, commit or worktree changes directly in the target directory when the user asks.',
  ].join('\n');
}

/** Apply committed Host archive authority onto a session-index snapshot. */
async function applyHostArchiveAuthority(
  rawSnapshot: Json,
  getStored: (sessionID: string) => Promise<Json | undefined>,
  getAllStored?: () => Promise<Record<string, Json>>,
): Promise<{ readonly directories: Json[]; readonly pinnedSessionIds: string[] }> {
  let storedMap: Record<string, Json> | null = null;
  if (getAllStored) {
    const all = await getAllStored();
    if (!isPlainObject(all)) throw new Error('Session metadata unavailable');
    storedMap = all;
  }

  const lookup = async (sessionID: string): Promise<Json | undefined> => {
    if (storedMap) return isPlainObject(storedMap[sessionID]) ? storedMap[sessionID] : undefined;
    const entry = await getStored(sessionID);
    return isPlainObject(entry) ? entry : undefined;
  };

  const rawDirs = Array.isArray(rawSnapshot?.directories) ? (rawSnapshot.directories as Json[]) : [];
  const directories = await Promise.all(
    rawDirs.map(async (dir) => {
      if (!isPlainObject(dir)) return dir;
      const rawSessions = Array.isArray(dir.sessions) ? (dir.sessions as Json[]) : [];
      const projected = await Promise.all(
        rawSessions.map(async (session) => {
          if (!isPlainObject(session) || typeof session.id !== 'string') return null;
          const stored = await lookup(session.id);
          const merged = projectSessionWithMetadata(session, stored);
          return isSessionArchived(merged) ? null : merged;
        }),
      );
      return { ...dir, sessions: projected.filter((item): item is Json => item !== null) };
    }),
  );

  const rawPins = Array.isArray(rawSnapshot?.pinnedSessionIds) ? (rawSnapshot.pinnedSessionIds as string[]) : [];
  const pinnedChecks = await Promise.all(
    rawPins.map(async (id) => {
      if (typeof id !== 'string' || !id) return null;
      const hostArchived = readHostArchivedAt(await lookup(id));
      return typeof hostArchived === 'number' && hostArchived > 0 ? null : id;
    }),
  );

  return {
    directories,
    pinnedSessionIds: pinnedChecks.filter((id): id is string => id !== null),
  };
}

/** Reuse the same index, Host archive authority and revision publisher as the UI. */
export function createProjectSessionLifecycle(deps: ProjectSessionLifecycleDeps): ProjectSessionLifecycle | null {
  const { sessionIndexService, sessionMetadata, sessionMetadataStore, sessionArchiveService } = deps;
  if (!sessionIndexService) return null;
  if (!sessionMetadata && !sessionMetadataStore) return null;
  if (!sessionArchiveService && !sessionMetadata) return null;

  const getStored = (sessionID: string) =>
    sessionMetadataStore ? sessionMetadataStore.get(sessionID) : sessionMetadata!.get(sessionID);
  const getAllStored = sessionMetadataStore?.getAll;
  const publishChange = () => {
    deps.publishSessionIndexChange?.();
    if (!deps.publishSessionIndexChange) sessionIndexService.publishChange?.();
  };

  const snapshot = () => applyHostArchiveAuthority(sessionIndexService.snapshot(), getStored, getAllStored);

  const setArchiveNative = async (input: { sessionID: string; archivedAt: number; directory?: string }) => {
    if (!sessionMetadata) throw unavailable();
    let result: Awaited<ReturnType<SessionMetadataApi['set']>>;
    try {
      const upstream = await sessionMetadata.record(input.sessionID);
      const directory = normalizeDir(upstream.location?.directory ?? upstream.directory);
      const hint = normalizeDir(input.directory);
      if (hint && directory && hint !== directory) {
        throw lifecycleError('directory does not match the upstream session', 'directory_mismatch', 403);
      }
      result = await sessionMetadata.set(
        input.sessionID,
        { yuri: { archive: { archivedAt: Math.trunc(input.archivedAt) } } },
        { allowArchive: true },
      );
    } catch (error) {
      if ((error as { code?: string })?.code === 'directory_mismatch') throw error;
      if (isNotFound(error)) throw lifecycleError('Session not found', 'not_found', 404);
      throw error;
    }
    const session = projectSessionWithMetadata(result.record, result.metadata);
    let indexOk = true;
    try {
      if (input.archivedAt > 0) sessionIndexService.remove(input.sessionID);
      else sessionIndexService.upsert(session);
      publishChange();
    } catch {
      indexOk = false;
    }
    deps.publishEvent?.('session.updated', { sessionID: input.sessionID, info: session });
    return {
      archivedAt: Math.trunc(input.archivedAt),
      index: indexOk ? { ok: true } : { ok: false, retryable: true },
    };
  };

  return async (operation, input) => {
    if (operation === 'task-sessions' || operation === 'task-rows') {
      const { directories, pinnedSessionIds = [] } = await snapshot();
      const directoryFilter = typeof input.directory === 'string' ? input.directory : undefined;
      const scoped = directories.filter((item) => !directoryFilter || item.directory === directoryFilter);
      const pins = new Set(pinnedSessionIds);
      const rows: TaskRow[] = scoped
        .flatMap((item) => (Array.isArray(item.sessions) ? (item.sessions as Json[]) : []))
        .filter((session) => !session.parentID)
        .map((session) => {
          const workspaceId =
            typeof session.metadata?.yuri?.workspaceId === 'string' && session.metadata.yuri.workspaceId.trim()
              ? session.metadata.yuri.workspaceId.trim()
              : undefined;
          return {
            sessionID: String(session.id),
            directory: String(session.directory ?? ''),
            title: typeof session.title === 'string' ? session.title : '',
            settled: Number(session.time?.settled ?? 0) > 0,
            pinned: pins.has(String(session.id)),
            status: String(session.metadata?.yuri?.sessionStatus?.type ?? 'idle'),
            ...(workspaceId ? { workspaceId } : {}),
            activityUpdatedAt:
              typeof session.metadata?.yuri?.titleRefresh?.activityUpdatedAt === 'number'
                ? session.metadata.yuri.titleRefresh.activityUpdatedAt
                : undefined,
          };
        });
      const historyComplete =
        scoped.length > 0 && scoped.every((item) => Number(item.lastFullSyncedAt ?? 0) > 0 && !item.hasMore);
      if (operation === 'task-rows') return { rows, historyComplete };
      const page = pageTaskRows(rows, {
        settled: typeof input.settled === 'boolean' ? input.settled : undefined,
        cursor: typeof input.cursor === 'string' ? input.cursor : undefined,
      });
      return { sessions: page.rows, nextCursor: page.nextCursor, indexedOnly: true, historyComplete };
    }

    const sessionID = String(input.sessionID);
    if (operation === 'session-state') {
      const hit = sessionIndexService.findBySessionId(sessionID);
      const stored = await getStored(sessionID);
      const stamp = readHostArchivedAt(stored);
      if (!hit && !Number.isFinite(stamp)) throw notFound();
      const view = await snapshot();
      const row = view.directories
        .flatMap((item) => (Array.isArray(item.sessions) ? (item.sessions as Json[]) : []))
        .find((item) => item.id === sessionID);
      const workspaceId =
        (typeof stored?.yuri?.workspaceId === 'string' && stored.yuri.workspaceId.trim())
        || (typeof row?.metadata?.yuri?.workspaceId === 'string' && row.metadata.yuri.workspaceId.trim())
        || (typeof hit?.metadata?.yuri?.workspaceId === 'string' && hit.metadata.yuri.workspaceId.trim())
        || undefined;
      return {
        sessionID,
        indexed: Boolean(row),
        archivedAt: Number.isFinite(stamp) ? stamp! : Number(hit?.archivedAt ?? 0),
        settled: row ? Number(row.time?.settled ?? 0) > 0 : null,
        pinned: row ? view.pinnedSessionIds.includes(sessionID) : null,
        ...(workspaceId ? { workspaceId } : {}),
      };
    }

    if (operation === 'move-session') {
      if (!sessionMetadata || !deps.readProjects) throw unavailable();
      const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
      if (!projectId) throw lifecycleError('projectId is required', 'validation_error', 400);
      const projects = await deps.readProjects();
      const project = projects.find((entry) => entry.id === projectId);
      if (!project) throw lifecycleError('Project is not registered on this Host', 'not_found', 404);

      const isBlank = Array.isArray(project.paths) && project.paths.length === 0;
      const attached = Array.isArray(project.paths)
        ? project.paths.map(normalizeDir).filter(Boolean)
        : [normalizeDir(project.path)].filter(Boolean);
      const primary = attached[0] || normalizeDir(project.path);
      if (!primary) throw lifecycleError('Target project has no valid directory', 'validation_error', 400);

      let upstream: Json;
      try {
        upstream = await sessionMetadata.record(sessionID);
      } catch (error) {
        if (isNotFound(error)) throw notFound();
        throw error;
      }
      const currentDir = normalizeDir(upstream.location?.directory ?? upstream.directory);
      const currentCanon = await canonicalDir(currentDir);
      const primaryCanon = await canonicalDir(primary);
      const attachedEntries = await Promise.all(
        attached.map(async (dir) => ({ dir, canon: await canonicalDir(dir) })),
      );

      let targetDirectory: string;
      if (typeof input.directory === 'string') {
        const requested = normalizeDir(input.directory);
        const requestedCanon = await canonicalDir(requested);
        const allowed = isBlank
          ? requestedCanon === primaryCanon
          : attachedEntries.some(({ canon }) => isWithinNormalizedDir(requestedCanon, canon));
        if (!allowed) {
          throw lifecycleError('directory does not belong to target project', 'validation_error', 400);
        }
        targetDirectory = requested;
      } else {
        const currentMember = !isBlank && currentCanon
          ? attachedEntries.find(({ canon }) => canon === currentCanon)
          : undefined;
        targetDirectory = currentMember ? currentMember.dir : primary;
      }

      const targetCanon = await canonicalDir(targetDirectory);
      if (isBlank && targetCanon === primaryCanon) {
        await mkdir(primary, { recursive: true });
      }
      const directoryChanged = !currentCanon || currentCanon !== targetCanon;

      const client = deps.createClient?.();
      if (directoryChanged) {
        if (typeof client?.session?.move !== 'function') throw unavailable();
        try {
          await client.session.move(
            { sessionID, directory: targetDirectory, delivery: 'steer' },
            { signal: AbortSignal.timeout(15_000) },
          );
        } catch (error) {
          if (isNotFound(error)) throw notFound();
          const status = errorStatus(error);
          if (status === 400) throw lifecycleError('Invalid move target directory', 'validation_error', 400);
          throw error;
        }
      }

      let metaResult: Awaited<ReturnType<SessionMetadataApi['set']>>;
      try {
        metaResult = await sessionMetadata.set(sessionID, {
          yuri: {
            workspaceId: project.id,
            ...(directoryChanged ? { worktree: null } : {}),
          },
        });
      } catch (error) {
        if (isNotFound(error)) throw notFound();
        throw error;
      }

      const workspaceInstruction = buildWorkspaceInstruction(project, attached, targetDirectory);
      if (workspaceInstruction) {
        await client?.session?.instructions?.entry?.put?.({
          sessionID,
          key: WORKSPACE_INSTRUCTION_KEY,
          value: workspaceInstruction,
        }).catch(() => {});
      } else {
        await client?.session?.instructions?.entry?.remove?.({
          sessionID,
          key: WORKSPACE_INSTRUCTION_KEY,
        }).catch(() => {});
      }

      const recordWithTargetDir: Json = {
        ...metaResult.record,
        location: {
          ...(isPlainObject(metaResult.record.location) ? metaResult.record.location : {}),
          directory: targetDirectory,
        },
        directory: targetDirectory,
      };
      const projected = projectSessionWithMetadata(recordWithTargetDir, metaResult.metadata);
      try {
        if (sessionIndexService.findBySessionId(sessionID) && typeof sessionIndexService.move === 'function') {
          sessionIndexService.move(sessionID, targetDirectory, Date.now(), {
            projectID: metaResult.record.projectID,
            workspaceId: project.id,
          });
        } else {
          sessionIndexService.upsert(projected);
        }
        publishChange();
      } catch {
        // Metadata and upstream move are already committed; index refreshes on the next event.
      }
      deps.publishEvent?.('yuri:session-metadata', { sessionID, metadata: metaResult.metadata });
      deps.publishEvent?.('session.updated', { sessionID, info: projected });

      return {
        sessionID,
        project: {
          id: project.id,
          path: project.path,
          ...(Array.isArray(project.paths) ? { paths: project.paths } : {}),
          ...(project.label ? { label: project.label } : {}),
        },
        directory: targetDirectory,
        workspaceId: project.id,
        directoryChanged,
      };
    }

    if (operation === 'settle-session' || operation === 'unsettle-session') {
      const action = operation === 'settle-session' ? 'setSettled' : 'clearSettled';
      if (typeof sessionIndexService[action] !== 'function') throw unavailable();
      // The index writer accepts unknown IDs for pending state; this API confirms only existing sessions.
      const hit = sessionIndexService.findBySessionId(sessionID);
      if (!hit) throw notFound();
      const stored = await getStored(sessionID);
      if (Number(stored?.yuri?.archive?.archivedAt ?? hit.archivedAt ?? 0) > 0) {
        throw lifecycleError('Restore session archive first', 'session_archived', 409);
      }
      if (!sessionIndexService[action](sessionID)) throw notFound();
      publishChange();
      return { sessionID, settled: operation === 'settle-session' };
    }

    const archived = operation === 'archive-session';
    const archiveInput = {
      sessionID,
      archivedAt: archived ? Date.now() : 0,
      ...(typeof input.directory === 'string' ? { directory: input.directory } : {}),
    };
    const result = sessionArchiveService
      ? await sessionArchiveService.setArchive(archiveInput)
      : await setArchiveNative(archiveInput);
    if (
      !Number.isFinite(result?.archivedAt)
      || (result.archivedAt > 0) !== archived
      || typeof result.index?.ok !== 'boolean'
    ) {
      throw new Error('Session archive unconfirmed');
    }
    return {
      sessionID,
      archived,
      archivedAt: result.archivedAt,
      index: result.index.ok ? { ok: true } : { ok: false, retryable: true },
    };
  };
}
