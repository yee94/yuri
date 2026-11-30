import { normalizeDirectoryKey } from '../ui/src/lib/pathNormalization';
import { resolveRemoteProjectOwner, type RemoteWorktreeTopology } from '../ui/src/lib/remote-projects/summaries';
import { parseHostCatalog, type HostCatalog, type RemoteHost, type RemoteProject } from '../ui/src/lib/remote-projects/types';
import { readSessionWorkspaceId } from '../ui/src/lib/workspacePaths';
import { record, text } from './model';
import { createReadSWR } from './read-swr';
import type { RemoteRuntimeTarget } from './runtime';

type RemoteProjectTarget = RemoteRuntimeTarget & Readonly<{ scopeGeneration?: string }>;
export type RemoteProjectSessionTarget = RemoteProjectTarget & Readonly<{
  projectId: string; remoteProjectId: string; projectDirectory: string; projectPaths: readonly string[];
  sessionId: string; directory: string; title: string;
}>;

type RemoteSession = { id: string; title: string; directory: string; updated: number; workspaceId: string | null };
type DirectoryPage = { rows: RemoteSession[]; cursor: string | null };
export type RemoteProjectEntry = { project: RemoteProject; host?: RemoteHost; target?: RemoteProjectTarget; online: boolean; key: string };

export function remoteProjectEntries(payload: unknown, expectedHubId?: string): { hubId: string; entries: RemoteProjectEntry[] } {
  const catalog: HostCatalog = parseHostCatalog(payload);
  if (expectedHubId && catalog.hubId !== expectedHubId) throw new Error('Remote project catalog Hub mismatch');
  const hosts = new Map(catalog.hosts.map(host => [host.id, host]));
  const ids = new Set<string>();
  const entries = (catalog.supported ? catalog.projects : []).map(project => {
    const host = hosts.get(project.hostId);
    const instanceId = host?.instanceId;
    const target = host && instanceId && (!project.instanceId || project.instanceId === instanceId)
      ? { hubId: catalog.hubId, hostId: project.hostId, instanceId, scopeGeneration: host.scopeGeneration } : undefined;
    const key = JSON.stringify([catalog.hubId, project.hostId, project.id]);
    if (ids.has(key)) throw new Error('Duplicate remote project');
    ids.add(key);
    return { project, host, target, key, online: !!target && host?.state === 'connected' && host.available !== false && project.remoteState === 'ok' };
  });
  return { hubId: catalog.hubId, entries };
}

function roots(entry: RemoteProjectEntry) {
  const paths = entry.project.paths ?? [entry.project.path];
  return [...new Map(paths.map(path => [normalizeDirectoryKey(path), path])).values()];
}

const canRead = (entry: RemoteProjectEntry) => entry.online || (!!entry.target && entry.host?.state === 'idle'
  && entry.host.available !== false && entry.project.remoteState === 'ok');

function worktreePaths(payload: unknown, directory: string) {
  if (!Array.isArray(payload)) throw new Error('Invalid remote worktree topology');
  const paths = payload.map(row => {
    const path = text(record(row).path);
    if (!path) throw new Error('Invalid remote worktree path');
    return path;
  });
  const root = normalizeDirectoryKey(directory);
  const checkout = paths.map(normalizeDirectoryKey)
    .filter(path => root === path || root.startsWith(path.endsWith('/') ? path : `${path}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (!checkout) return [];
  const suffix = root.slice(checkout.length).replace(/^\//, '');
  return paths.map(path => {
    const separator = path.includes('\\') ? '\\' : '/';
    return suffix ? `${path.replace(/[\\/]+$/, '')}${separator}${suffix.replace(/\//g, separator)}` : path;
  });
}

function readPage(payload: unknown, directory: string): DirectoryPage {
  const value = record(payload);
  if (!Array.isArray(value.data)) throw new Error('Invalid remote session page');
  const rows = value.data.flatMap(input => {
    const row = record(input), time = record(row.time), yuri = record(record(row.metadata).yuri);
    const id = text(row.id), title = text(row.title);
    const path = text(record(row.location).directory) || text(row.directory) || directory;
    if (!id) throw new Error('Invalid remote session identity');
    if (text(row.parentID).trim() || Number(time.archived) > 0 || title === 'smartfetch-secondary' || /^\[(Scheduled|Assistant|yuri-llm)\]/.test(title)
      || text(record(yuri.worker).parentSessionID).trim()
      || (record(yuri.assigned).from !== 'contact' && [record(yuri.assistant).assistantID, record(yuri.scheduledTask).taskID, record(yuri.smallModel).purpose, record(yuri.llm).purpose].some(field => text(field).trim()))) return [];
    const updated = Number(time.updated) || Number(time.created) || 0;
    return [{ id, title, directory: path, updated, workspaceId: readSessionWorkspaceId(row) }];
  });
  return { rows, cursor: text(record(value.cursor).next) || null };
}

const remoteProjectAuthorityDenied = (failure: unknown) => [401, 403, 409].includes(Number(record(failure).status));

type Bucket = DirectoryPage & { pages: number; failed: boolean };
type CatalogLane = { cacheKey?: string; current: () => boolean; readCatalog: () => Promise<unknown>; readPage: (target: RemoteProjectTarget, path: string) => Promise<unknown> };

/** Page-owned Hub catalog and bounded directory reads. All publications and actions recheck the captured lane. */
export function createRemoteProjectCatalog(changed: () => void) {
  let lane: CatalogLane | undefined, hubId: string | undefined;
  let lastScope: string | CatalogLane | undefined;
  const swr = createReadSWR(() => lane?.cacheKey ?? lane);
  let entries: RemoteProjectEntry[] = [];
  let admitted = false, refreshing = false, queuedRefresh = false, ready = false;
  let buckets = new Map<string, Bucket>();
  let worktrees = new Map<string, { paths: string[]; failed: boolean }>();
  const pending = new Set<string>();
  const blocked = new Set<string>();
  const probed = new Set<string>();
  const targetKey = (target: RemoteProjectTarget) => JSON.stringify([target.hubId, target.hostId, target.instanceId, target.scopeGeneration]);
  const directoryKey = (target: RemoteProjectTarget, directory: string) => JSON.stringify([targetKey(target), normalizeDirectoryKey(directory)]);
  const readable = (target: RemoteProjectTarget) => !blocked.has(targetKey(target)) && entries.some(entry => canRead(entry) && entry.target && targetKey(entry.target) === targetKey(target));

  function directories(entry: RemoteProjectEntry, target: RemoteProjectTarget) {
    const members = roots(entry);
    const paths = [...members, ...members.flatMap(root => worktrees.get(directoryKey(target, root))?.paths ?? [])];
    return [...new Map(paths.map(path => [normalizeDirectoryKey(path), path])).values()];
  }

  function revoke(target: RemoteProjectTarget) {
    const identity = targetKey(target);
    blocked.add(identity);
    for (const key of buckets.keys()) if (JSON.parse(key)[0] === identity) buckets.delete(key);
    for (const key of worktrees.keys()) if (JSON.parse(key)[0] === identity) worktrees.delete(key);
  }

  function select(owner: RemoteProjectEntry, rows: RemoteSession[]) {
    const target = owner.target;
    if (!target) return [];
    const scoped = entries.filter(entry => entry.target && targetKey(entry.target) === targetKey(target));
    const projects = scoped.map(entry => entry.project);
    const rootsForHost = new Set(scoped.flatMap(roots));
    const topology: RemoteWorktreeTopology = { projectDirectories: {}, staleProjectDirectories: [] };
    for (const root of rootsForHost) {
      const worktree = worktrees.get(directoryKey(target, root));
      if (worktree) topology.projectDirectories[root] = worktree.paths;
      if (worktree?.failed) topology.staleProjectDirectories.push(root);
    }
    const bySession = new Map<string, RemoteSession>();
    for (const row of rows) {
      if (resolveRemoteProjectOwner(projects, target.hubId, target.hostId, row.directory, topology, row.workspaceId) !== owner.project) continue;
      const previous = bySession.get(row.id);
      if (!previous || row.updated > previous.updated) bySession.set(row.id, row);
    }
    return [...bySession.values()].sort((a, b) => b.updated - a.updated);
  }

  async function fetchDirectory(captured: CatalogLane, target: RemoteProjectTarget, directory: string, more = false) {
    const valid = () => captured === lane && captured.current() && readable(target);
    const key = directoryKey(target, directory), previous = buckets.get(key);
    if (!valid() || pending.has(key) || (more && !previous?.cursor)) return;
    pending.add(key);
    changed();
    try {
      let cursor = more ? previous!.cursor : null;
      const rows = more ? [...previous!.rows] : [];
      const limit = more ? 1 : previous?.pages || 1;
      let pages = more ? previous!.pages : 0;
      for (let index = 0; index < limit && valid(); index++) {
        const result = await captured.readPage(target, `/api/session?directory=${encodeURIComponent(directory)}&parentID=null&limit=20&order=desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        if (!valid()) return;
        const page = readPage(result, directory);
        rows.push(...page.rows);
        pages++;
        const next = cursor === page.cursor ? null : page.cursor;
        cursor = next;
        if (!cursor) break;
      }
      if (valid()) buckets.set(key, { rows, cursor, pages, failed: false });
    } catch (failure) {
      if (!valid()) return;
      if (remoteProjectAuthorityDenied(failure)) revoke(target);
      else {
        buckets.set(key, { ...(previous ?? { rows: [], cursor: null, pages: 0 }), failed: true });
      }
    } finally {
      if (captured === lane) { pending.delete(key); changed(); }
    }
  }

  async function fetchWorktrees(captured: CatalogLane, target: RemoteProjectTarget, root: string) {
    const valid = () => captured === lane && captured.current() && readable(target);
    if (!valid()) return;
    const key = directoryKey(target, root);
    try {
      const value = await captured.readPage(target, `/api/git/worktrees?directory=${encodeURIComponent(root)}`);
      if (valid()) worktrees.set(key, { paths: worktreePaths(value, root), failed: false });
    } catch (failure) {
      if (!valid()) return;
      if (remoteProjectAuthorityDenied(failure)) revoke(target);
      else worktrees.set(key, { paths: worktrees.get(key)?.paths ?? [], failed: true });
    }
  }

  function refresh(force = true) {
    const captured = lane;
    if (!captured?.current()) return Promise.resolve();
    return swr.load(ticket => read(captured, ticket), force);
  }

  async function read(captured: CatalogLane, ticket: () => boolean) {
    const valid = () => ticket() && captured === lane && captured.current();
    if (!valid()) return false;
    refreshing = true;
    try {
      const payload = await captured.readCatalog();
      if (!valid()) return false;
      const result = remoteProjectEntries(payload, hubId);
      hubId = result.hubId;
      entries = result.entries;
      admitted = ready = true;
      blocked.clear();
      const plannedRoots = new Map<string, { target: RemoteProjectTarget; directory: string }>();
      const retainedRoots = new Set<string>();
      const idleProbes = new Set<string>();
      for (const entry of entries) {
        if (!entry.target || entry.host?.state === 'unauthorized' || entry.project.remoteState === 'remote-removed') continue;
        for (const directory of roots(entry)) {
          const key = directoryKey(entry.target, directory);
          retainedRoots.add(key);
          if (canRead(entry)) plannedRoots.set(key, { target: entry.target, directory });
          if (canRead(entry) && !entry.online && !probed.has(targetKey(entry.target))) idleProbes.add(targetKey(entry.target));
        }
      }
      worktrees = new Map([...worktrees].filter(([key]) => retainedRoots.has(key)));
      const rootsToRead = [...plannedRoots.values()];
      changed();
      for (let index = 0; index < rootsToRead.length && valid(); index += 4) {
        await Promise.all(rootsToRead.slice(index, index + 4).map(({ target, directory }) => fetchWorktrees(captured, target, directory)));
      }
      if (!valid()) return false;
      const planned = new Map<string, { target: RemoteProjectTarget; directory: string }>();
      const retained = new Set<string>();
      for (const entry of entries) {
        if (!entry.target || entry.host?.state === 'unauthorized' || entry.project.remoteState === 'remote-removed') continue;
        for (const directory of directories(entry, entry.target)) {
          const key = directoryKey(entry.target, directory);
          retained.add(key);
          if (canRead(entry)) planned.set(key, { target: entry.target, directory });
        }
      }
      buckets = new Map([...buckets].filter(([key]) => retained.has(key)));
      changed();
      const reads = [...planned.values()];
      for (let index = 0; index < reads.length && valid(); index += 4) {
        await Promise.all(reads.slice(index, index + 4).map(({ target, directory }) => fetchDirectory(captured, target, directory)));
      }
      if (idleProbes.size && valid()) {
        idleProbes.forEach(identity => probed.add(identity));
        queuedRefresh = true;
      }
      return valid() && rootsToRead.every(({ target, directory }) => worktrees.get(directoryKey(target, directory))?.failed === false)
        && reads.every(({ target, directory }) => buckets.get(directoryKey(target, directory))?.failed === false);
    } catch (failure) {
      if (valid()) {
        admitted = false;
        ready = true;
        if (remoteProjectAuthorityDenied(failure)) { entries = []; buckets.clear(); worktrees.clear(); }
      }
      return false;
    } finally {
      if (valid()) {
        refreshing = false;
        changed();
        if (queuedRefresh) { queuedRefresh = false; swr.invalidate(); void refresh(false); }
      }
    }
  }

  function bind(next: CatalogLane | undefined) {
    swr.suspend();
    lane = next;
    refreshing = queuedRefresh = false;
    pending.clear();
    if (next && lastScope !== (next.cacheKey ?? next)) {
      lastScope = next.cacheKey ?? next;
      admitted = false;
      probed.clear();
    }
    changed();
    if (next) void refresh(false);
  }

  function projectState(key: string) {
    const entry = entries.find(item => item.key === key);
    const target = entry?.target;
    const pages = entry && target ? directories(entry, target).map(directory => directoryKey(target, directory)) : [];
    const data = pages.map(page => buckets.get(page));
    const rows = entry ? select(entry, data.flatMap(page => page?.rows ?? [])) : [];
    const topologyComplete = entry && target ? roots(entry).every(root => worktrees.get(directoryKey(target, root))?.failed === false) : false;
    return { rows, online: admitted && !!target && !!entry?.online && !blocked.has(targetKey(target)),
      loading: (refreshing && data.some(page => !page)) || pages.some(key => pending.has(key)), complete: topologyComplete && data.every(page => !!page && !page.failed && !page.cursor),
      hasMore: data.some(page => !!page?.cursor) };
  }

  return {
    bind, refresh, invalidate: swr.invalidate, entries: () => entries, ready: () => ready,
    projectState,
    async more(key: string) {
      const captured = lane, entry = entries.find(item => item.key === key);
      const target = entry?.target;
      if (!captured || !entry || !target || !entry.online || !admitted || refreshing) return;
      for (const directory of directories(entry, target)) await fetchDirectory(captured, target, directory, true);
    },
    open(key: string, row: RemoteSession): RemoteProjectSessionTarget | undefined {
      const entry = entries.find(item => item.key === key), target = entry?.target;
      if (!admitted || !lane?.current() || !entry?.online || !target || !readable(target)) return;
      if (!projectState(key).rows.includes(row)) return;
      return { ...target, projectId: entry.project.id, remoteProjectId: entry.project.remoteProjectId,
        projectDirectory: entry.project.path, projectPaths: roots(entry), sessionId: row.id, directory: row.directory, title: row.title };
    },
  };
}
