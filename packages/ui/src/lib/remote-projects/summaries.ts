import type { SessionIndexSession } from '@/types/session-index';
import { normalizeDirectoryKey } from '../pathNormalization';

export interface RemoteWorktreeTopology {
  projectDirectories: Record<string, string[]>;
  staleProjectDirectories: string[];
}

export interface RemoteHostSummaries {
  hubId: string;
  hostId: string;
  stale: boolean;
  revision: number;
  lastSyncedAt?: number;
  pinnedSessionIds: string[];
  directories: Array<{ directory: string; sessions: SessionIndexSession[]; hasMore: boolean; cursor: number | null; lastSyncedAt: number }>;
  unread?: { revision: number; sessions: Record<string, { directory: string; unreadCount: number; hasError: boolean; manual: boolean; revision: number }> };
  folders?: { version: number; updatedAt: number; collapsedFolderIds: string[]; foldersMap: Record<string, Array<{ id: string; name: string; sessionIds: string[]; createdAt: number; parentId: string | null }>> };
  order?: { revision: number; sessionOrderByScope: Record<string, string[]>; sessionOrderActivityByScope: Record<string, Record<string, number>> };
  worktrees?: RemoteWorktreeTopology;
}

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid remote summary snapshot');
  return value as Record<string, unknown>;
};
const text = (value: unknown): string => {
  if (typeof value !== 'string' || !value || value.length > 16_384) throw new Error('Invalid remote summary identity');
  return value;
};
const number = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0;
export const readRemoteTaskRunStartedAt = (session: { metadata?: unknown }): number | null => {
  const status = (session.metadata as { yuri?: { sessionStatus?: { type?: unknown; changedAt?: unknown } } } | undefined)?.yuri?.sessionStatus;
  if (status?.type !== 'busy' && status?.type !== 'retry') return null;
  const changedAt = number(status.changedAt);
  return changedAt > 0 ? changedAt : null;
};
const ids = (value: unknown): string[] => Array.isArray(value) ? value.map(text) : [];
const entries = <T>(value: unknown, parse: (value: unknown) => T): Record<string, T> => Object.fromEntries(
  Object.entries(object(value)).map(([key, row]) => [key, parse(row)]),
);

/** Only summary fields cross this seam; never retain response bodies or credentials. */
export const parseRemoteHostSummaries = (input: unknown, hubId: string, hostId: string): RemoteHostSummaries => {
  const value = object(input);
  if (value.hostId !== hostId || (value.hubId !== undefined && value.hubId !== hubId) || !Array.isArray(value.directories) || typeof value.stale !== 'boolean') {
    throw new Error('Remote summary scope mismatch');
  }
  const result: RemoteHostSummaries = {
    hubId, hostId, stale: value.stale, revision: number(value.revision),
    pinnedSessionIds: ids(value.pinnedSessionIds),
    ...(typeof value.lastSyncedAt === 'number' ? { lastSyncedAt: number(value.lastSyncedAt) } : {}),
    directories: value.directories.map((input) => {
      const row = object(input);
      if (!Array.isArray(row.sessions)) throw new Error('Invalid remote summary directory');
      const directory = text(row.directory);
      return {
        directory, hasMore: row.hasMore === true, cursor: typeof row.cursor === 'number' ? row.cursor : null,
        lastSyncedAt: number(row.lastSyncedAt),
        sessions: row.sessions.map((input) => {
          const session = object(input);
          const time = object(session.time);
          const metadata = session.metadata ? object(session.metadata) : undefined;
          const yuri = metadata?.yuri ? object(metadata.yuri) : undefined;
           const status = yuri?.sessionStatus ? object(yuri.sessionStatus) : undefined;
           const workspaceId = typeof yuri?.workspaceId === 'string' && yuri.workspaceId.length <= 512 ? yuri.workspaceId : undefined;
           const activityUpdatedAt = number((yuri?.titleRefresh as { activityUpdatedAt?: unknown } | undefined)?.activityUpdatedAt);
           const sessionStatus = status && typeof status.type === 'string' ? {
             type: value.stale ? 'unknown' : status.type,
             ...(number(status.changedAt) > 0 && !value.stale ? { changedAt: number(status.changedAt) } : {}),
             ...(typeof status.lastKnown === 'string' ? { lastKnown: status.lastKnown } : value.stale ? { lastKnown: status.type } : {}),
           } : undefined;
          return {
            id: text(session.id), directory, title: typeof session.title === 'string' ? session.title : '',
            ...(typeof session.parentID === 'string' ? { parentID: session.parentID } : {}),
            ...(typeof session.projectID === 'string' ? { projectID: session.projectID } : {}),
            ...(typeof session.slug === 'string' ? { slug: session.slug } : {}),
            ...(typeof session.version === 'string' ? { version: session.version } : {}),
            hasChildren: session.hasChildren === true,
            time: { created: number(time.created), updated: number(time.updated),
              ...(number(time.settled) > 0 ? { settled: number(time.settled) } : {}),
              ...(typeof time.archived === 'number' ? { archived: time.archived } : {}),
              ...(typeof time.pinned === 'string' || typeof time.pinned === 'number' ? { pinned: time.pinned } : {}),
            },
             ...(sessionStatus || workspaceId || activityUpdatedAt > 0 ? { metadata: { yuri: {
               ...(sessionStatus ? { sessionStatus } : {}),
               ...(workspaceId ? { workspaceId } : {}),
               ...(activityUpdatedAt > 0 ? { titleRefresh: { activityUpdatedAt } } : {}),
             } } } : {}),
          } as SessionIndexSession;
        }),
      };
    }),
  };
  if (value.unread) {
    const unread = object(value.unread);
    result.unread = { revision: number(unread.revision), sessions: entries(unread.sessions ?? {}, (input) => {
      const row = object(input);
      return { directory: text(row.directory), unreadCount: number(row.unreadCount), hasError: row.hasError === true, manual: row.manual === true, revision: number(row.revision) };
    }) };
  }
  if (value.folders) {
    const folders = object(value.folders);
    result.folders = { version: number(folders.version), updatedAt: number(folders.updatedAt), collapsedFolderIds: ids(folders.collapsedFolderIds), foldersMap: entries(folders.foldersMap ?? {}, (input) => {
      if (!Array.isArray(input)) throw new Error('Invalid remote folders snapshot');
      return input.map((input) => {
        const row = object(input);
        return { id: text(row.id), name: text(row.name), sessionIds: ids(row.sessionIds), createdAt: number(row.createdAt), parentId: typeof row.parentId === 'string' ? row.parentId : null };
      });
    }) };
  }
  if (value.order) {
    const order = object(value.order);
    result.order = { revision: number(order.revision), sessionOrderByScope: entries(order.sessionOrderByScope ?? {}, ids), sessionOrderActivityByScope: entries(order.sessionOrderActivityByScope ?? {}, (input) => entries(input, number)) };
  }
  if (value.worktrees !== undefined) {
    const worktrees = object(value.worktrees);
    if (!Array.isArray(worktrees.staleProjectDirectories)) throw new Error('Invalid remote worktree topology');
    result.worktrees = {
      projectDirectories: entries(worktrees.projectDirectories, (paths) => {
        if (!Array.isArray(paths)) throw new Error('Invalid remote worktree directories');
        return paths.map(text);
      }),
      staleProjectDirectories: worktrees.staleProjectDirectories.map(text),
    };
  }
  return result;
};

const within = (directory: string, root: string): boolean => directory === root || directory.startsWith(root.endsWith('/') ? root : `${root}/`);

type RemoteOwnerCandidate = { path: string; paths?: string[]; hubId?: string; hostId?: string; remoteProjectId?: string };

/** Every remote directory a project owns: multi-path workspace members, else its single path. */
const ownedRoots = (project: RemoteOwnerCandidate): string[] => (project.paths?.length ? project.paths : [project.path])
  .map(normalizeDirectoryKey).filter(Boolean);
const longestRoot = (roots: readonly string[], target: string): number => roots
  .reduce((best, root) => (within(target, root) && root.length > best ? root.length : best), -1);

/**
 * Precomputed owner resolver for batch directory/session resolution across a single host snapshot.
 * Avoids rebuilding topology maps and re-normalizing worktree paths on every session row.
 */
export function createRemoteProjectOwnerResolver<T extends RemoteOwnerCandidate>(
  projects: readonly T[], hubId: string, hostId: string, topology?: RemoteWorktreeTopology,
): (directory: string, workspaceId?: string | null) => T | undefined {
  const scoped = projects.filter((project) => project.hostId === hostId && (!project.hubId || project.hubId === hubId));
  if (scoped.length === 0) return () => undefined;
  const catalogs = new Map<string, string[]>();
  if (topology?.projectDirectories) {
    for (const [path, paths] of Object.entries(topology.projectDirectories)) {
      const key = normalizeDirectoryKey(path);
      if (!key) continue;
      const normalized = paths.map(normalizeDirectoryKey).filter(Boolean);
      if (normalized.length > 0) catalogs.set(key, normalized);
    }
  }
  const entries = scoped.map((project) => {
    const roots = ownedRoots(project);
    const aliases = roots.flatMap((root) => catalogs.get(root) ?? []);
    return { project, roots, aliases, isWorkspace: Boolean(project.paths) };
  });
  const workspaceByRemoteId = new Map<string, typeof entries[number]>();
  const exactRootOwner = new Map<string, typeof entries[number]>();
  const exactAliasOwner = new Map<string, { project: T; ambiguous: boolean }>();
  for (const entry of entries) {
    if (entry.isWorkspace && entry.project.remoteProjectId && !workspaceByRemoteId.has(entry.project.remoteProjectId)) {
      workspaceByRemoteId.set(entry.project.remoteProjectId, entry);
    }
    for (const root of entry.roots) {
      const prev = exactRootOwner.get(root);
      if (!prev || (prev.isWorkspace && !entry.isWorkspace)) {
        exactRootOwner.set(root, entry);
      }
    }
    for (const alias of entry.aliases) {
      const prev = exactAliasOwner.get(alias);
      if (!prev) {
        exactAliasOwner.set(alias, { project: entry.project, ambiguous: false });
      } else if (prev.project !== entry.project) {
        prev.ambiguous = true;
      }
    }
  }
  const cache = new Map<string, T | undefined>();

  return (directory: string, workspaceId?: string | null): T | undefined => {
    const cacheKey = workspaceId ? `${directory}\0${workspaceId}` : directory;
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    const target = normalizeDirectoryKey(directory);
    if (!target) {
      cache.set(cacheKey, undefined);
      return undefined;
    }
    if (workspaceId) {
      const tagged = workspaceByRemoteId.get(workspaceId);
      if (tagged && (longestRoot(tagged.roots, target) >= 0 || longestRoot(tagged.aliases, target) >= 0)) {
        cache.set(cacheKey, tagged.project);
        return tagged.project;
      }
    }
    // O(1) exact root match fast path before scanning subdirectories.
    const exactRoot = exactRootOwner.get(target);
    if (exactRoot) {
      cache.set(cacheKey, exactRoot.project);
      return exactRoot.project;
    }
    // On equal roots a single-path project keeps its sessions; a workspace claims them via workspaceId.
    let explicit: typeof entries[number] | undefined;
    let explicitScore = -1;
    for (const entry of entries) {
      const score = longestRoot(entry.roots, target);
      if (score < 0) continue;
      if (score > explicitScore || (score === explicitScore && explicit && explicit.isWorkspace && !entry.isWorkspace)) {
        explicit = entry;
        explicitScore = score;
      }
    }
    if (explicit) {
      cache.set(cacheKey, explicit.project);
      return explicit.project;
    }
    const exactAlias = exactAliasOwner.get(target);
    if (exactAlias) {
      const resolved = exactAlias.ambiguous ? undefined : exactAlias.project;
      cache.set(cacheKey, resolved);
      return resolved;
    }
    let owner: T | undefined;
    let best = -1;
    let ambiguous = false;
    for (const entry of entries) {
      if (entry.aliases.length === 0) continue;
      const score = longestRoot(entry.aliases, target);
      if (score < 0) continue;
      if (score > best) { owner = entry.project; best = score; ambiguous = false; }
      else if (score === best && owner !== entry.project) ambiguous = true;
    }
    const resolved = ambiguous ? undefined : owner;
    cache.set(cacheKey, resolved);
    return resolved;
  };
}

/**
 * Topology is Host authority, not a common-parent heuristic or filesystem cwd rewrite.
 * `workspaceId` (the session's `metadata.yuri.workspaceId`, a remote project ID) wins over a
 * same-path single project, matching the local workspace ownership rule.
 */
export function resolveRemoteProjectOwner<T extends RemoteOwnerCandidate>(
  projects: readonly T[], hubId: string, hostId: string, directory: string, topology?: RemoteWorktreeTopology,
  workspaceId?: string | null,
): T | undefined {
  return createRemoteProjectOwnerResolver(projects, hubId, hostId, topology)(directory, workspaceId);
}

export const remoteHostSummariesKey = (transport: string, hubId: string, hostId: string) => [transport, 'remote-projects', 'summaries', hubId, hostId] as const;
