import { Effect } from 'effect';
import { observeCanonicalEvents, type CanonicalEventBusService } from '../../core/event-bus.ts';
import type { CanonicalEvent } from '../../core/types.ts';
import { promoteProjects } from '../config/service.ts';
import { localProjects, type SettingsStore } from '../config/settings-store.ts';
import { isSyncReplica } from '../realtime/projection.ts';
import { isVisibleSession } from '../sessions/session-index.ts';
import { isRecord } from './http.ts';

type Bag = Record<string, unknown>;

export interface ProjectOwnerCandidate {
  readonly id: string;
  readonly path: string;
  readonly paths?: readonly string[];
  readonly remoteProjectId?: string;
}

export interface SessionMetaSummary {
  readonly id?: string;
  readonly parentID?: string | null;
  readonly title?: string;
  readonly directory?: string;
  readonly location?: { readonly directory?: string };
  readonly metadata?: Bag;
  readonly time?: { readonly archived?: number };
}

export interface ProjectOrderConsumerDeps {
  readonly hubId: string;
  readonly settings: SettingsStore;
  readonly defaultInstanceId?: () => string | undefined;
  readonly listRemoteProjects: (hostId: string) => readonly ProjectOwnerCandidate[];
  readonly findLocalSession?: (sessionID: string) => SessionMetaSummary | null;
  readonly isLocalChildSession?: (sessionID: string) => boolean;
  readonly readLocalSession?: (sessionID: string) => Promise<SessionMetaSummary | null>;
  readonly resolveLocalGitRoot?: (directory: string) => Promise<string | null>;
  readonly readRemoteSession?: (hostId: string, sessionID: string) => Promise<SessionMetaSummary | null>;
  readonly readRemoteWorktrees?: (hostId: string, projectRoot: string) => Promise<readonly string[] | null>;
  readonly now?: () => number;
}

const SESSION_META_CACHE_LIMIT = 2048;
const GIT_ROOT_CACHE_LIMIT = 512;
const REMOTE_WORKTREE_RETRY_MS = 10_000;

export const PROJECT_ORDER_EVENT_TYPES: ReadonlySet<string> = new Set([
  'session.created',
  'session.forked',
  'session.updated',
  'session.inbox.enqueued',
  'session.inbox.delivered',
  'message.updated',
  'session.execution.started',
  'session.execution.succeeded',
  'turn.completed',
  'yuri:worktree-topology-changed',
  'yuri:host-event',
  'yuri:host-status',
]);

const ACTIVITY_PROMOTE_TYPES = new Set([
  'session.created',
  'session.forked',
  'session.inbox.enqueued',
  'session.inbox.delivered',
  'message.updated',
  'session.execution.started',
  'session.execution.succeeded',
  'turn.completed',
]);

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

const normDir = (value: unknown): string | undefined => {
  const raw = nonEmpty(value);
  if (!raw || raw === 'global') return undefined;
  return raw.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
};

const within = (directory: string, root: string): boolean =>
  directory === root || directory.startsWith(root === '/' ? '/' : `${root}/`);

const readMetadataFields = (metadata: unknown): { workspaceId?: string; worktreeProjectDir?: string } => {
  if (!isRecord(metadata)) return {};
  const yuri = isRecord(metadata.yuri) ? metadata.yuri : undefined;
  if (!yuri) return {};
  const workspaceId = nonEmpty(yuri.workspaceId);
  const worktree = isRecord(yuri.worktree) ? yuri.worktree : undefined;
  const worktreeProjectDir = normDir(worktree?.projectDirectory);
  return {
    ...(workspaceId ? { workspaceId } : {}),
    ...(worktreeProjectDir ? { worktreeProjectDir } : {}),
  };
};

const projectRootsOf = (project: ProjectOwnerCandidate): string[] =>
  (project.paths?.length ? project.paths : [project.path])
    .map((entry) => normDir(entry))
    .filter((entry): entry is string => Boolean(entry));

const longestMatchingRoot = (roots: readonly string[], target: string): number =>
  roots.reduce((best, root) => (within(target, root) && root.length > best ? root.length : best), -1);

/**
 * Matches a session directory (and optional workspaceId / worktree topology) to a single Hub project ID.
 * Mirrors `createSessionOwnershipIndex` and `createRemoteProjectOwnerResolver` precedence:
 * 1. Explicit workspace tag when within that workspace's roots or worktrees.
 * 2. Exact root / longest prefix match (single-path projects beat overlapping workspaces when untagged).
 * 3. Worktree primary-repo / topology alias match (ambiguous collisions fail closed).
 */
export function matchProjectOwner(
  projects: readonly ProjectOwnerCandidate[],
  directory: string | undefined,
  options: {
    readonly workspaceId?: string;
    readonly worktreeProjectDir?: string;
    readonly worktreeAliasesByRoot?: ReadonlyMap<string, readonly string[]>;
  } = {},
): string | undefined {
  const target = normDir(directory);
  const worktreeRoot = normDir(options.worktreeProjectDir);
  if ((!target && !worktreeRoot) || projects.length === 0) return undefined;

  const entries = projects.map((project) => {
    const roots = projectRootsOf(project);
    const aliases = options.worktreeAliasesByRoot
      ? roots.flatMap((root) => options.worktreeAliasesByRoot!.get(root) ?? [])
      : [];
    const isWorkspace = Boolean(project.paths?.length) || project.id.startsWith('ws_');
    return { project, roots, aliases, isWorkspace };
  });

  const matchByRoots = (candidateDir: string): string | undefined => {
    if (options.workspaceId) {
      const tagged = entries.find(
        (entry) =>
          entry.isWorkspace &&
          (entry.project.id === options.workspaceId || entry.project.remoteProjectId === options.workspaceId),
      );
      if (tagged && (longestMatchingRoot(tagged.roots, candidateDir) >= 0 || longestMatchingRoot(tagged.aliases, candidateDir) >= 0)) {
        return tagged.project.id;
      }
    }

    let explicit: (typeof entries)[number] | undefined;
    let explicitScore = -1;
    for (const entry of entries) {
      const score = longestMatchingRoot(entry.roots, candidateDir);
      if (score < 0) continue;
      if (score > explicitScore || (score === explicitScore && explicit && explicit.isWorkspace && !entry.isWorkspace)) {
        explicit = entry;
        explicitScore = score;
      }
    }
    if (explicit) return explicit.project.id;

    let aliasOwner: (typeof entries)[number] | undefined;
    let aliasScore = -1;
    let ambiguous = false;
    for (const entry of entries) {
      if (entry.aliases.length === 0) continue;
      const score = longestMatchingRoot(entry.aliases, candidateDir);
      if (score < 0) continue;
      if (score > aliasScore) {
        aliasOwner = entry;
        aliasScore = score;
        ambiguous = false;
      } else if (score === aliasScore && aliasOwner !== entry) {
        ambiguous = true;
      }
    }
    return ambiguous ? undefined : aliasOwner?.project.id;
  };

  if (target) {
    const direct = matchByRoots(target);
    if (direct) return direct;
  }
  if (worktreeRoot && worktreeRoot !== target) {
    return matchByRoots(worktreeRoot);
  }
  return undefined;
}

interface CachedSessionMeta {
  visible?: boolean;
  directory?: string;
  workspaceId?: string;
  worktreeProjectDir?: string;
}

interface ExtractedSignal {
  readonly promote: boolean;
  readonly sessionID: string;
  readonly directory?: string;
  readonly workspaceId?: string;
  readonly worktreeProjectDir?: string;
  readonly visible?: boolean;
}

function extractSessionSignal(
  rawType: string,
  props: Bag,
  fallbackDirectory?: string,
): ExtractedSignal | null {
  const type = rawType.replace(/\.\d+$/, '');
  if (!ACTIVITY_PROMOTE_TYPES.has(type) && type !== 'session.updated') return null;
  if (isSyncReplica(props)) return null;

  const info = isRecord(props.info)
    ? props.info
    : isRecord(props.session)
      ? props.session
      : undefined;
  const sessionID =
    nonEmpty(props.sessionID) ??
    nonEmpty(props.sessionId) ??
    nonEmpty(info?.sessionID) ??
    nonEmpty(info?.id) ??
    (type.startsWith('session.') ? nonEmpty(props.id) : undefined);
  if (!sessionID) return null;

  const location = isRecord(props.location) ? props.location : undefined;
  const infoLocation = info && isRecord(info.location) ? info.location : undefined;
  const directory =
    normDir(location?.directory) ??
    normDir(props.directory) ??
    normDir(infoLocation?.directory) ??
    normDir(info?.directory) ??
    normDir(fallbackDirectory);

  if (type === 'session.created' || type === 'session.forked' || type === 'session.updated') {
    const session = info ?? props;
    const parentID = nonEmpty(session.parentID);
    const archived = isRecord(session.time) && typeof session.time.archived === 'number' && session.time.archived > 0;
    const hasVisibilityFields =
      parentID !== undefined ||
      typeof session.title === 'string' ||
      isRecord(session.metadata) ||
      archived;
    const visible = hasVisibilityFields
      ? !parentID && !archived && isVisibleSession(session)
      : undefined;
    const meta = readMetadataFields(session.metadata);
    return {
      promote: type !== 'session.updated',
      sessionID,
      directory,
      ...meta,
      ...(visible !== undefined ? { visible } : {}),
    };
  }

  if (type === 'session.inbox.enqueued') {
    const item = isRecord(props.item) ? props.item : undefined;
    if (item && item.type !== undefined && item.type !== 'user' && item.role !== 'user') {
      return null;
    }
    return { promote: true, sessionID, directory };
  }

  if (type === 'message.updated') {
    const message = isRecord(props.info)
      ? props.info
      : isRecord(props.message)
        ? props.message
        : undefined;
    const role = message?.role ?? message?.type;
    if (!message || role !== 'user' || message.clientRole === 'system') {
      return null;
    }
    return { promote: true, sessionID, directory };
  }

  return { promote: true, sessionID, directory };
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

/**
 * Independent server-side event consumer that keeps `hubProjectLayout.order` in sync with real
 * user-send and turn-completion session events across both local and remote projects.
 */
export function createProjectOrderConsumer(deps: ProjectOrderConsumerDeps) {
  const now = deps.now ?? Date.now;
  const sessionMeta = new Map<string, CachedSessionMeta>();
  const sessionLookups = new Map<string, Promise<CachedSessionMeta | null>>();
  const localGitRoots = new Map<string, string | null>();
  const remoteWorktrees = new Map<string, { fetchedAt: number; aliases: Map<string, string[]> }>();
  const remoteWorktreeFlights = new Map<string, Promise<Map<string, string[]>>>();
  let disposed = false;

  const mergeMeta = (key: string, patch: CachedSessionMeta): CachedSessionMeta => {
    const prev = sessionMeta.get(key) ?? {};
    const next: CachedSessionMeta = {
      ...(prev.visible !== undefined ? { visible: prev.visible } : {}),
      ...(prev.directory !== undefined ? { directory: prev.directory } : {}),
      ...(prev.workspaceId !== undefined ? { workspaceId: prev.workspaceId } : {}),
      ...(prev.worktreeProjectDir !== undefined ? { worktreeProjectDir: prev.worktreeProjectDir } : {}),
      ...(patch.visible !== undefined ? { visible: patch.visible } : {}),
      ...(patch.directory !== undefined ? { directory: patch.directory } : {}),
      ...(patch.workspaceId !== undefined ? { workspaceId: patch.workspaceId } : {}),
      ...(patch.worktreeProjectDir !== undefined ? { worktreeProjectDir: patch.worktreeProjectDir } : {}),
    };
    lruSet(sessionMeta, key, next, SESSION_META_CACHE_LIMIT);
    return next;
  };

  const inspectSessionSummary = (summary: SessionMetaSummary): CachedSessionMeta => {
    const parentID = nonEmpty(summary.parentID);
    const archived = typeof summary.time?.archived === 'number' && summary.time.archived > 0;
    const visible = !parentID && !archived && isVisibleSession(summary);
    const directory = normDir(summary.location?.directory) ?? normDir(summary.directory);
    const meta = readMetadataFields(summary.metadata);
    return {
      visible,
      ...(directory ? { directory } : {}),
      ...meta,
    };
  };

  const lookupSession = (
    key: string,
    loader: () => Promise<SessionMetaSummary | null>,
  ): Promise<CachedSessionMeta | null> => {
    const existing = sessionLookups.get(key);
    if (existing) return existing;
    const flight = loader()
      .then((summary) => {
        if (disposed || !summary) return null;
        return mergeMeta(key, inspectSessionSummary(summary));
      })
      .catch(() => null)
      .finally(() => {
        if (sessionLookups.get(key) === flight) sessionLookups.delete(key);
      });
    sessionLookups.set(key, flight);
    return flight;
  };

  const resolveLocalRoot = async (directory: string): Promise<string | undefined> => {
    if (!deps.resolveLocalGitRoot) return undefined;
    const key = normDir(directory);
    if (!key) return undefined;
    if (localGitRoots.has(key)) return localGitRoots.get(key) ?? undefined;
    const resolved = normDir(await deps.resolveLocalGitRoot(key).catch(() => null)) ?? null;
    if (!disposed) lruSet(localGitRoots, key, resolved, GIT_ROOT_CACHE_LIMIT);
    return resolved ?? undefined;
  };

  const loadRemoteWorktreeAliases = async (
    hostId: string,
    projects: readonly ProjectOwnerCandidate[],
    forceRefresh: boolean,
  ): Promise<Map<string, string[]>> => {
    const cached = remoteWorktrees.get(hostId);
    if (cached && (!forceRefresh || now() - cached.fetchedAt < REMOTE_WORKTREE_RETRY_MS)) {
      return cached.aliases;
    }
    const existing = remoteWorktreeFlights.get(hostId);
    if (existing) return existing;
    const flight = (async () => {
      const aliases = new Map<string, string[]>();
      if (deps.readRemoteWorktrees) {
        const roots = [...new Set(projects.flatMap(projectRootsOf))];
        await Promise.all(
          roots.map(async (root) => {
            const dirs = await deps.readRemoteWorktrees!(hostId, root).catch(() => null);
            if (!dirs || dirs.length === 0) return;
            const normalized = dirs.map((entry) => normDir(entry)).filter((entry): entry is string => Boolean(entry));
            if (normalized.length > 0) aliases.set(root, normalized);
          }),
        );
      }
      if (!disposed) {
        remoteWorktrees.set(hostId, { fetchedAt: now(), aliases });
      }
      return aliases;
    })().finally(() => {
      if (remoteWorktreeFlights.get(hostId) === flight) remoteWorktreeFlights.delete(hostId);
    });
    remoteWorktreeFlights.set(hostId, flight);
    return flight;
  };

  const promote = async (projectId: string) => {
    if (disposed || !projectId) return;
    const at = now();
    try {
      await deps.settings.persist((current) => {
        try {
          return promoteProjects(current, { activity: { [projectId]: at } }, deps.hubId);
        } catch {
          return {};
        }
      });
    } catch {
      // Settings persistence failures never break event delivery.
    }
  };

  const processLocal = async (signal: ExtractedSignal) => {
    const key = `local:${signal.sessionID}`;
    let meta = mergeMeta(key, {
      ...(signal.visible !== undefined ? { visible: signal.visible } : {}),
      ...(signal.directory ? { directory: signal.directory } : {}),
      ...(signal.workspaceId ? { workspaceId: signal.workspaceId } : {}),
      ...(signal.worktreeProjectDir ? { worktreeProjectDir: signal.worktreeProjectDir } : {}),
    });
    if (!signal.promote || meta.visible === false) return;

    if (deps.isLocalChildSession?.(signal.sessionID)) {
      mergeMeta(key, { visible: false });
      return;
    }

    const indexed = deps.findLocalSession?.(signal.sessionID);
    if (indexed) {
      meta = mergeMeta(key, inspectSessionSummary(indexed));
      if (meta.visible === false) return;
    } else if ((meta.visible === undefined || !meta.directory) && deps.readLocalSession) {
      const lookedUp = await lookupSession(key, () => deps.readLocalSession!(signal.sessionID));
      if (disposed) return;
      if (lookedUp) {
        meta = lookedUp;
        if (meta.visible === false) return;
      }
    }

    const directory = meta.directory ?? signal.directory;
    const worktreeProjectDir = meta.worktreeProjectDir ?? signal.worktreeProjectDir;
    if (!directory && !worktreeProjectDir) return;

    const currentSettings = await deps.settings.read().catch(() => null);
    if (disposed || !currentSettings) return;
    const projects = localProjects(currentSettings);
    if (projects.length === 0) return;

    let projectId = matchProjectOwner(projects, directory, {
      workspaceId: meta.workspaceId,
      worktreeProjectDir,
    });
    if (!projectId && directory) {
      const gitRoot = await resolveLocalRoot(directory);
      if (disposed) return;
      if (gitRoot && gitRoot !== directory) {
        projectId = matchProjectOwner(projects, directory, {
          workspaceId: meta.workspaceId,
          worktreeProjectDir: gitRoot,
        });
      }
    }
    if (projectId) await promote(projectId);
  };

  const processRemote = async (hostId: string, signal: ExtractedSignal) => {
    const key = `remote:${hostId}:${signal.sessionID}`;
    let meta = mergeMeta(key, {
      ...(signal.visible !== undefined ? { visible: signal.visible } : {}),
      ...(signal.directory ? { directory: signal.directory } : {}),
      ...(signal.workspaceId ? { workspaceId: signal.workspaceId } : {}),
      ...(signal.worktreeProjectDir ? { worktreeProjectDir: signal.worktreeProjectDir } : {}),
    });
    if (!signal.promote || meta.visible === false) return;

    const hostProjects = deps.listRemoteProjects(hostId);
    if (hostProjects.length === 0) return;

    if ((meta.visible === undefined || !meta.directory) && deps.readRemoteSession) {
      const lookedUp = await lookupSession(key, () => deps.readRemoteSession!(hostId, signal.sessionID));
      if (disposed) return;
      if (lookedUp) {
        meta = lookedUp;
        if (meta.visible === false) return;
      }
    }

    const directory = meta.directory ?? signal.directory;
    const worktreeProjectDir = meta.worktreeProjectDir ?? signal.worktreeProjectDir;
    if (!directory && !worktreeProjectDir) return;

    let projectId = matchProjectOwner(hostProjects, directory, {
      workspaceId: meta.workspaceId,
      worktreeProjectDir,
    });
    if (!projectId && directory && deps.readRemoteWorktrees) {
      const cached = remoteWorktrees.get(hostId);
      if (cached) {
        projectId = matchProjectOwner(hostProjects, directory, {
          workspaceId: meta.workspaceId,
          worktreeProjectDir,
          worktreeAliasesByRoot: cached.aliases,
        });
      }
      if (!projectId) {
        const aliases = await loadRemoteWorktreeAliases(hostId, hostProjects, Boolean(cached));
        if (disposed) return;
        projectId = matchProjectOwner(hostProjects, directory, {
          workspaceId: meta.workspaceId,
          worktreeProjectDir,
          worktreeAliasesByRoot: aliases,
        });
      }
    }
    if (projectId) await promote(projectId);
  };

  const handleEvent = (event: CanonicalEvent): void | Promise<void> => {
    if (disposed) return;

    if (event.type === 'yuri:worktree-topology-changed') {
      localGitRoots.clear();
      return;
    }

    if (event.type === 'yuri:host-status') {
      const hostId = nonEmpty(event.properties.hostId) ?? nonEmpty(event.targetHostId);
      if (hostId) remoteWorktrees.delete(hostId);
      return;
    }

    if (event.type === 'yuri:host-event') {
      const props = event.properties;
      if (props.hubId !== deps.hubId) return;
      const hostId = nonEmpty(props.hostId) ?? nonEmpty(event.targetHostId);
      if (!hostId || !isRecord(props.payload)) return;
      let inner = props.payload;
      let fallbackDir = nonEmpty(props.directory);
      if (inner.type === 'yuri:session-work' && isRecord(inner.properties)) {
        const work = inner.properties;
        fallbackDir = nonEmpty(work.directory) ?? fallbackDir;
        inner = {
          type: work.type,
          properties: isRecord(work.properties) ? work.properties : {},
        };
      }
      const innerType = nonEmpty(inner.type);
      if (!innerType) return;
      if (innerType === 'yuri:worktree-topology-changed') {
        remoteWorktrees.delete(hostId);
        return;
      }
      const innerProps = isRecord(inner.properties) ? inner.properties : inner;
      const signal = extractSessionSignal(innerType, innerProps, fallbackDir);
      if (!signal) return;
      return processRemote(hostId, signal);
    }

    if (event.targetHostId) return;
    if (deps.defaultInstanceId) {
      const defaultId = deps.defaultInstanceId();
      if (defaultId && event.instanceId && event.instanceId !== defaultId) return;
    }

    const localProps: Bag = event.sessionId && event.properties.sessionID === undefined
      ? { ...event.properties, sessionID: event.sessionId }
      : event.properties;
    const signal = extractSessionSignal(event.type, localProps, event.directory);
    if (!signal) return;
    return processLocal(signal);
  };

  const dispose = () => {
    disposed = true;
    sessionMeta.clear();
    sessionLookups.clear();
    localGitRoots.clear();
    remoteWorktrees.clear();
    remoteWorktreeFlights.clear();
  };

  return { handleEvent, dispose };
}

export function registerProjectOrderConsumer(
  bus: CanonicalEventBusService,
  deps: ProjectOrderConsumerDeps,
) {
  return Effect.gen(function* () {
    const consumer = createProjectOrderConsumer(deps);
    yield* Effect.addFinalizer(() => Effect.sync(consumer.dispose));
    yield* observeCanonicalEvents(bus, {
      name: 'project-order',
      types: PROJECT_ORDER_EVENT_TYPES,
      handle: consumer.handleEvent,
    });
    return consumer;
  });
}
