import path from 'node:path';
import { OpenCode } from '@opencode/client';
import type { TaskRow } from './projects-lifecycle.ts';

export const remoteProjectOperations = [
  'remote-hosts',
  'remote-host-projects',
  'add-remote',
  'remote-projects',
  'sessions',
  'read-session',
  'create-session',
  'prompt-session',
  'archive-remote-session',
  'unarchive-remote-session',
] as const;

export type RemoteProjectOperation = (typeof remoteProjectOperations)[number];

export interface RemoteTarget {
  readonly hubId: string;
  readonly hostId: string;
  readonly instanceId: string;
}

export interface RemoteTaskLeaseLike {
  readonly target: RemoteTarget;
  readonly request: (path: string, init?: RequestInit, options?: { readonly longRunning?: boolean }) => Promise<Response>;
  readonly json: <T = Record<string, unknown>>(path: string, init?: RequestInit) => Promise<T>;
  readonly release: () => void;
}

export interface RemoteProjectEntry {
  readonly id: string;
  readonly hostId: string;
  readonly path: string;
  readonly paths?: ReadonlyArray<string>;
  readonly remoteProjectId?: string;
  readonly label?: string;
}

export interface RemoteHostEntry {
  readonly id: string;
  readonly name: string;
  readonly source?: string;
  readonly available?: boolean;
}

export interface RemoteHostCatalogProjectLike {
  readonly remoteProjectId: string;
  readonly path: string;
  readonly paths?: ReadonlyArray<string>;
  readonly label?: string;
  readonly alreadyAdded: boolean;
  readonly hubProjectId?: string;
}

export type RemoteRegisterProjectInput =
  | { readonly remoteProjectId: string }
  | { readonly path: string; readonly label?: string }
  | { readonly paths: ReadonlyArray<string>; readonly label: string; readonly primaryPath?: string };

export interface RemoteHostGatewayLike {
  readonly supported: boolean;
  readonly hubId?: string;
  readonly store?: { readonly hubId?: string; readonly instanceFor?: (hostId: string) => string | undefined };
  readonly instanceFor?: (hostId: string) => string | undefined;
  readonly list: () => Promise<{
    readonly supported: boolean;
    readonly hubId: string;
    readonly hosts: ReadonlyArray<RemoteHostEntry>;
    readonly projects: ReadonlyArray<RemoteProjectEntry>;
  }>;
  readonly acquireTask?: (
    hostId: string,
    options?: { readonly instanceId?: string; readonly signal?: AbortSignal },
  ) => Promise<RemoteTaskLeaseLike>;
  readonly listRemoteProjects?: (
    hostId: string,
    options?: { readonly instanceId?: string; readonly signal?: AbortSignal },
  ) => Promise<{ readonly projects: ReadonlyArray<RemoteHostCatalogProjectLike>; readonly target?: RemoteTarget }>;
  readonly registerProject?: (
    hostId: string,
    input: RemoteRegisterProjectInput,
    options?: { readonly instanceId?: string; readonly signal?: AbortSignal },
  ) => Promise<{ readonly project: unknown; readonly created: boolean }>;
  readonly projectDirectories?: (hostId: string, root: string) => ReadonlyArray<string>;
  readonly assertProjectDirectory?: (hostId: string, directory: string) => void;
  readonly summaries?: (hostId: string) => {
    readonly stale?: boolean;
    readonly pinnedSessionIds?: ReadonlyArray<string>;
    readonly directories?: ReadonlyArray<{
      readonly directory: string;
      readonly sessions?: ReadonlyArray<Record<string, unknown>>;
    }>;
  };
  readonly notifySessionIndexChanged?: (hostId: string) => void;
}

const isSafeText = (value: unknown, limit = 4096): value is string =>
  typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= limit && !/[\x00-\x1f]/.test(value);

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const targetValid = (value: unknown): value is RemoteTarget =>
  isObject(value)
  && Object.keys(value).length === 3
  && (['hubId', 'hostId', 'instanceId'] as const).every((key) => isSafeText(value[key], 512));

function fail(code: string): never {
  throw Object.assign(new Error(code), { code });
}

const sessionRecord = (value: unknown): Record<string, unknown> => {
  if (!isObject(value)) return {};
  if (isObject(value.data) && !value.id) return value.data;
  return value;
};

const directoryOf = (value: Record<string, unknown>): unknown => {
  const location = isObject(value.location) ? value.location : null;
  return location?.directory ?? value.directory;
};

const sessionSummary = (value: unknown, target: RemoteTarget) => {
  const session = sessionRecord(value);
  const dir = directoryOf(session);
  if (!isSafeText(session.id, 512) || !isSafeText(dir)) fail('remote_response_invalid');
  return {
    sessionID: session.id,
    directory: dir,
    title: typeof session.title === 'string' ? session.title : '',
    time: session.time,
    target,
  };
};

const projectRoots = (project: RemoteProjectEntry): string[] => {
  if (Array.isArray(project.paths) && project.paths.length > 0) {
    return project.paths.filter((entry) => typeof entry === 'string' && entry.length > 0);
  }
  return typeof project.path === 'string' && project.path ? [project.path] : [];
};

const normalizeRemoteDir = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '') || '/';

function defaultAssertProjectDirectory(
  gateway: RemoteHostGatewayLike,
  projects: ReadonlyArray<RemoteProjectEntry>,
  hostId: string,
  directory: string,
): void {
  const normalizedTarget = normalizeRemoteDir(directory);
  const hostProjects = projects.filter((project) => project.hostId === hostId);
  for (const project of hostProjects) {
    const roots = projectRoots(project).flatMap((root) => gateway.projectDirectories?.(hostId, root) ?? [root]);
    for (const root of roots) {
      const normalizedRoot = normalizeRemoteDir(root);
      if (normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}/`)) {
        return;
      }
    }
  }
  fail('project_unavailable');
}

/** Official SDK forwarding over one authenticated, authority-fenced task lease. */
export function makeRemoteTaskOpenCodeClient(lease: RemoteTaskLeaseLike) {
  if (!lease || typeof lease.request !== 'function' || !lease.target?.hubId || !lease.target?.hostId || !lease.target?.instanceId) {
    throw new Error('A complete authenticated remote task lease is required');
  }
  return OpenCode.make({
    baseUrl: 'http://remote-task.invalid',
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin !== 'http://remote-task.invalid' || !url.pathname.startsWith('/api/')) {
        throw new Error('Remote SDK route escaped its target proxy');
      }
      const mutation = !['GET', 'HEAD'].includes(request.method.toUpperCase());
      return lease.request(
        `${url.pathname}${url.search}`,
        {
          method: request.method,
          headers: request.headers,
          signal: request.signal,
          ...(mutation ? { body: await request.arrayBuffer() } : {}),
        },
        { longRunning: mutation },
      );
    }) as typeof fetch,
  });
}

export function validRemoteProjectInput(operation: string, input: unknown): boolean {
  if (!isObject(input)) return false;
  if (operation === 'remote-projects' || operation === 'remote-hosts') return Object.keys(input).length === 0;
  if (operation === 'remote-host-projects') {
    return Object.keys(input).every((key) => key === 'target') && targetValid(input.target);
  }
  if (operation === 'add-remote') {
    if (!targetValid(input.target)) return false;
    const keys = Object.keys(input);
    if (input.remoteProjectId !== undefined) {
      return keys.every((key) => ['target', 'remoteProjectId'].includes(key))
        && isSafeText(input.remoteProjectId, 512);
    }
    if (input.paths !== undefined) {
      if (!keys.every((key) => ['target', 'paths', 'primaryPath', 'label'].includes(key))) return false;
      if (!Array.isArray(input.paths) || input.paths.length === 0 || input.paths.length > 24) return false;
      if (!input.paths.every((entry) => isSafeText(entry) && (path.posix.isAbsolute(entry) || path.win32.isAbsolute(entry)))) return false;
      if (!isSafeText(input.label, 80)) return false;
      if (input.primaryPath !== undefined && (!isSafeText(input.primaryPath) || !input.paths.includes(input.primaryPath))) return false;
      return true;
    }
    return (
      keys.every((key) => ['target', 'path', 'label'].includes(key))
      && isSafeText(input.path)
      && (path.posix.isAbsolute(input.path) || path.win32.isAbsolute(input.path))
      && (input.label === undefined || isSafeText(input.label, 80))
    );
  }
  const extrasByOp: Record<string, ReadonlyArray<string>> = {
    sessions: ['cursor'],
    'read-session': ['sessionID', 'cursor'],
    'create-session': ['sessionID', 'title'],
    'prompt-session': ['sessionID', 'messageID', 'text'],
    'archive-remote-session': ['sessionID'],
    'unarchive-remote-session': ['sessionID'],
  };
  const extras = extrasByOp[operation];
  if (!extras || Object.keys(input).some((key) => !['target', 'directory', ...extras].includes(key))) return false;
  if (!targetValid(input.target) || !isSafeText(input.directory)) return false;
  if (operation !== 'sessions' && !isSafeText(input.sessionID, 512)) return false;
  if (input.cursor !== undefined && !isSafeText(input.cursor, 4096)) return false;
  if (input.title !== undefined && !isSafeText(input.title, 256)) return false;
  return (
    operation !== 'prompt-session'
    || (isSafeText(input.messageID, 512)
      && typeof input.text === 'string'
      && input.text.trim().length > 0
      && input.text.length <= 12_000)
  );
}

/** Remote rows of the task view, read from the Hub's synced per-Host index. */
export async function listRemoteTaskRows(
  gateway: RemoteHostGatewayLike | null | undefined,
): Promise<{ readonly rows: TaskRow[]; readonly failed: Array<{ hostId: string; code: string }>; readonly complete: boolean }> {
  const empty = { rows: [] as TaskRow[], failed: [] as Array<{ hostId: string; code: string }>, complete: true };
  if (!gateway?.supported || typeof gateway.summaries !== 'function') return empty;
  const catalog = await gateway.list();
  if (!catalog.supported) return empty;
  const hostNames = new Map(catalog.hosts.map((host) => [host.id, host.name]));
  const rows: TaskRow[] = [];
  const failed: Array<{ hostId: string; code: string }> = [];
  for (const hostId of new Set(catalog.projects.map((project) => project.hostId))) {
    try {
      const summary = gateway.summaries(hostId);
      const instanceId = gateway.instanceFor?.(hostId) ?? gateway.store?.instanceFor?.(hostId);
      if (!instanceId) throw new Error('remote instance unknown');
      const target: RemoteTarget = { hubId: catalog.hubId, hostId, instanceId };
      const pins = new Set(summary.pinnedSessionIds ?? []);
      for (const directory of summary.directories ?? []) {
        for (const session of directory.sessions ?? []) {
          if (session.parentID) continue;
          const time = isObject(session.time) ? session.time : undefined;
          const metadata = isObject(session.metadata) ? session.metadata : undefined;
          const yuri = isObject(metadata?.yuri) ? metadata.yuri : undefined;
          const sessionStatus = isObject(yuri?.sessionStatus) ? yuri.sessionStatus : undefined;
          const titleRefresh = isObject(yuri?.titleRefresh) ? yuri.titleRefresh : undefined;
          const archived = Number(time?.archived ?? 0) > 0;
          const sessionID = String(session.id ?? '');
          rows.push({
            sessionID,
            directory: directory.directory,
            title: typeof session.title === 'string' ? session.title : '',
            settled: archived,
            pinned: pins.has(sessionID),
            status: summary.stale ? 'unknown' : String(sessionStatus?.type ?? 'idle'),
            activityUpdatedAt:
              typeof titleRefresh?.activityUpdatedAt === 'number' ? titleRefresh.activityUpdatedAt : undefined,
            remote: { host: hostNames.get(hostId) ?? hostId, target },
          });
        }
      }
      if (summary.stale) failed.push({ hostId, code: 'remote_stale' });
    } catch {
      failed.push({ hostId, code: 'remote_unavailable' });
    }
  }
  return { rows, failed, complete: failed.length === 0 };
}

/** Only the admitted Hub's existing connections; no desktop configuration capability. */
export async function runRemoteProjectOperation(
  gateway: RemoteHostGatewayLike | null | undefined,
  operation: RemoteProjectOperation,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  if (!gateway?.acquireTask) fail('remote_unavailable');
  const catalog = await gateway!.list();
  signal?.throwIfAborted();
  if (!catalog.supported) fail('remote_unavailable');

  if (operation === 'remote-hosts') {
    const probe = async (host: RemoteHostEntry) => {
      let lease: RemoteTaskLeaseLike | undefined;
      try {
        if (host.available === false) fail('remote_unavailable');
        lease = await gateway!.acquireTask!(host.id, { signal });
        return { name: host.name, ...(host.source !== undefined ? { source: host.source } : {}), target: lease.target };
      } catch (error) {
        signal?.throwIfAborted();
        const reason = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        const code = typeof reason === 'string' && ['remote_authorization_required', 'remote_incompatible', 'remote_instance_mismatch', 'relay_unavailable', 'stale_host'].includes(reason) ? reason : 'remote_unavailable';
        return { hostId: host.id, code, ...(host.source === 'relay' ? { name: host.name, source: host.source } : {}) };
      } finally {
        lease?.release();
      }
    };
    // Bound simultaneous tunnel setup and retain catalog order regardless of latency.
    let next = 0;
    const rows: Awaited<ReturnType<typeof probe>>[] = [];
    await Promise.all(Array.from({ length: Math.min(4, catalog.hosts.length) }, async () => {
      while (next < catalog.hosts.length) {
        signal?.throwIfAborted();
        const index = next++;
        rows[index] = await probe(catalog.hosts[index]!);
      }
    }));
    signal?.throwIfAborted();
    const hosts = rows.filter(row => 'target' in row);
    const failed = rows.filter(row => !('target' in row));
    return { hosts, failed, complete: failed.length === 0 };
  }

  if (operation === 'remote-projects') {
    const projects: Array<Record<string, unknown>> = [];
    const failed: Array<{ hostId: string; code: string }> = [];
    for (const hostId of new Set(catalog.projects.map((project) => project.hostId))) {
      let lease: RemoteTaskLeaseLike | undefined;
      try {
        lease = await gateway!.acquireTask!(hostId, { signal });
        for (const project of catalog.projects.filter((entry) => entry.hostId === hostId)) {
          const roots = projectRoots(project);
          projects.push({
            id: project.id,
            path: project.path,
            ...(project.paths ? { paths: project.paths } : {}),
            directories: [...new Set(roots.flatMap((root) => gateway!.projectDirectories?.(hostId, root) ?? [root]))],
            ...(project.label ? { label: project.label } : {}),
            target: lease.target,
          });
        }
      } catch {
        signal?.throwIfAborted();
        failed.push({ hostId, code: 'remote_unavailable' });
      } finally {
        lease?.release();
      }
    }
    return { projects, failed, complete: failed.length === 0 };
  }

  const target = input.target as RemoteTarget;
  if (target.hubId !== catalog.hubId) fail('remote_target_mismatch');

  if (operation === 'remote-host-projects') {
    if (typeof gateway!.listRemoteProjects === 'function') {
      const listed = await gateway!.listRemoteProjects(target.hostId, { instanceId: target.instanceId, signal });
      return { projects: listed.projects, target };
    }
    const lease = await gateway!.acquireTask!(target.hostId, { instanceId: target.instanceId, signal });
    try {
      if ((['hubId', 'hostId', 'instanceId'] as const).some((key) => lease.target[key] !== target[key])) {
        fail('remote_target_mismatch');
      }
      const response = await lease.json<{ projects?: unknown }>('/api/projects', { signal });
      if (!Array.isArray(response?.projects)) fail('remote_response_invalid');
      const hostProjects = catalog.projects.filter((entry) => entry.hostId === target.hostId);
      const remoteProjects = response.projects
        .filter((entry): entry is Record<string, unknown> => isObject(entry) && isSafeText(entry.id, 512) && isSafeText(entry.path))
        .map((entry) => {
          const hasPaths = Array.isArray(entry.paths);
          const paths = hasPaths
            ? (entry.paths as unknown[]).filter((item): item is string => isSafeText(item))
            : undefined;
          const existing = hostProjects.find((saved) =>
            hasPaths ? saved.remoteProjectId === entry.id : !saved.paths && saved.path === entry.path,
          );
          return {
            remoteProjectId: entry.id as string,
            path: entry.path as string,
            ...(paths !== undefined ? { paths } : {}),
            ...(typeof entry.label === 'string' && entry.label ? { label: entry.label } : {}),
            alreadyAdded: Boolean(existing),
            ...(existing ? { hubProjectId: existing.id } : {}),
          };
        });
      return { projects: remoteProjects, target };
    } finally {
      lease.release();
    }
  }

  if (operation === 'add-remote') {
    if (!gateway!.registerProject) fail('remote_unavailable');
    const payload: RemoteRegisterProjectInput = typeof input.remoteProjectId === 'string'
      ? { remoteProjectId: input.remoteProjectId }
      : Array.isArray(input.paths)
        ? {
            paths: input.paths as string[],
            label: input.label as string,
            ...(typeof input.primaryPath === 'string' ? { primaryPath: input.primaryPath } : {}),
          }
        : {
            path: input.path as string,
            ...(typeof input.label === 'string' ? { label: input.label } : {}),
          };
    const result = await gateway!.registerProject!(
      target.hostId,
      payload,
      { instanceId: target.instanceId, signal },
    );
    return { ...result, target };
  }

  const lease = await gateway!.acquireTask!(target.hostId, { instanceId: target.instanceId, signal });
  try {
    if ((['hubId', 'hostId', 'instanceId'] as const).some((key) => lease.target[key] !== target[key])) {
      fail('remote_target_mismatch');
    }
    const directory = input.directory as string;
    if (typeof gateway!.assertProjectDirectory === 'function') {
      gateway!.assertProjectDirectory(target.hostId, directory);
    } else {
      defaultAssertProjectDirectory(gateway!, catalog.projects, target.hostId, directory);
    }

    const client = makeRemoteTaskOpenCodeClient(lease);

    if (operation === 'sessions') {
      const result = (await client.session.list(
        {
          directory,
          limit: 20,
          ...(typeof input.cursor === 'string' ? { cursor: input.cursor } : { order: 'desc' }),
        } as never,
        { signal },
      )) as unknown as { data?: unknown[]; cursor?: { next?: string | null } };
      const rows = result?.data;
      if (!Array.isArray(rows)) fail('remote_response_invalid');
      return {
        sessions: rows.map((row) => sessionSummary(row, lease.target)).filter((row) => row.directory === directory),
        nextCursor: result.cursor?.next ?? null,
      };
    }

    const sessionID = input.sessionID as string;
    if (operation === 'create-session') {
      const created = await client.session.create(
        {
          id: sessionID,
          location: { directory },
          ...(typeof input.title === 'string' ? { title: input.title } : {}),
        } as never,
        { signal },
      );
      const session = sessionSummary(created, lease.target);
      if (session.sessionID !== sessionID || session.directory !== directory) fail('remote_target_mismatch');
      return { session, created: true };
    }

    const session = sessionRecord(await client.session.get({ sessionID }, { signal }));
    if (session.id !== sessionID || directoryOf(session) !== directory) fail('remote_target_mismatch');

    if (operation === 'archive-remote-session' || operation === 'unarchive-remote-session') {
      const archived = operation === 'archive-remote-session';
      const archivedAt = archived ? Date.now() : 0;
      const result = await lease.json<{ session?: { id?: string }; index?: { ok?: boolean } }>(
        `/api/yuri/sessions/${encodeURIComponent(sessionID)}/archive`,
        {
          method: 'PUT',
          signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ directory, archivedAt }),
        },
      );
      if (result?.session?.id !== sessionID) fail('remote_response_invalid');
      gateway!.notifySessionIndexChanged?.(target.hostId);
      return {
        session: sessionSummary(session, lease.target),
        archived,
        archivedAt,
        index: result.index?.ok === false ? { ok: false, retryable: true } : { ok: true },
      };
    }

    if (operation === 'read-session') {
      const query = new URLSearchParams({
        directory,
        turns: '3',
        ...(typeof input.cursor === 'string' ? { cursor: input.cursor } : {}),
      });
      const messages = await lease.json(`/api/yuri/sessions/${encodeURIComponent(sessionID)}/messages?${query}`, { signal });
      return { session: sessionSummary(session, lease.target), messages };
    }

    await client.session.prompt(
      {
        sessionID,
        id: input.messageID as string,
        text: input.text as string,
        delivery: 'steer',
      } as never,
      { signal },
    );
    return { session: sessionSummary(session, lease.target), messageID: input.messageID, admitted: true };
  } finally {
    lease.release();
  }
}
