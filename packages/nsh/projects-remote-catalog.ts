import { normalizeDirectoryKey } from '../ui/src/lib/pathNormalization';
import { parseRemoteHostSummaries, resolveRemoteProjectOwner, type RemoteHostSummaries, type RemoteWorktreeTopology } from '../ui/src/lib/remote-projects/summaries';
import { parseHostCatalog, type HostCatalog, type RemoteHost, type RemoteProject } from '../ui/src/lib/remote-projects/types';
import { readSessionWorkspaceId } from '../ui/src/lib/workspacePaths';
import { parseHubProjectLayout, type HubProjectLayout } from '../ui/src/queries/hubProjectLayout';
import type { DesktopSettings } from '../ui/src/lib/desktop';
import { nameOf, record, text, type Project } from './model';
import { createReadSWR } from './read-swr';
import type { RemoteRuntimeTarget } from './runtime-scope';

type RemoteProjectTarget = RemoteRuntimeTarget & Readonly<{ scopeGeneration?: string }>;
export type RemoteProjectDraftTarget = Readonly<{ remote: RemoteRuntimeTarget; project: Project; directory: string; hostLabel: string; folderId?: string }>;

export function remoteProjectDraft(project: RemoteProject, remote: RemoteRuntimeTarget, hostLabel: string, directory = project.path): RemoteProjectDraftTarget {
  return { remote, directory, hostLabel,
    project: { id: project.remoteProjectId, name: project.label || nameOf(project.path.replace(/\\/g, '/')), path: project.path,
      ...(project.paths ? { paths: [...project.paths] } : {}), ...(project.icon ? { icon: project.icon } : {}), ...(project.color ? { color: project.color } : {}) } };
}
export type RemoteProjectSessionTarget = RemoteProjectTarget & Readonly<{
  projectId: string; remoteProjectId: string; projectDirectory: string; projectPaths: readonly string[];
  sessionId: string; directory: string; title: string;
}>;

type RemoteSession = { id: string; title: string; directory: string; updated: number; activity: number; created: number; workspaceId: string | null; archived: boolean; archivedAt: number; hasChildren?: boolean };
type DirectoryPage = { rows: RemoteSession[]; cursor: string | null };
export type RemoteProjectEntry = { project: RemoteProject; host?: RemoteHost; target?: RemoteProjectTarget; online: boolean; key: string };

export function remoteProjectEntries(payload: unknown, expectedHubId?: string): { hubId: string; supported: boolean; entries: RemoteProjectEntry[] } {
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
  return { hubId: catalog.hubId, supported: catalog.supported, entries };
}

function roots(entry: RemoteProjectEntry) {
  const paths = entry.project.paths ?? [entry.project.path];
  return [...new Map(paths.map(path => [normalizeDirectoryKey(path), path])).values()];
}

const canRead = (entry: RemoteProjectEntry) => entry.online || (!!entry.target && entry.host?.state === 'idle'
  && entry.host.available !== false && entry.project.remoteState === 'ok');

type RemoteWorktree = { projectDirectory: string; directory: string; path: string; branch: string };

function readWorktrees(payload: unknown, directory: string): RemoteWorktree[] {
  if (!Array.isArray(payload)) throw new Error('Invalid remote worktree topology');
  const trees = payload.map(input => {
    const row = record(input), path = text(row.path);
    if (!path) throw new Error('Invalid remote worktree path');
    return { path, branch: text(row.branch) };
  });
  const root = normalizeDirectoryKey(directory);
  const checkout = trees.map(tree => normalizeDirectoryKey(tree.path))
    .filter(path => root === path || root.startsWith(path.endsWith('/') ? path : `${path}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (!checkout) return [];
  const suffix = root.slice(checkout.length).replace(/^\//, '');
  return trees.map(({ path, branch }) => {
    const separator = path.includes('\\') ? '\\' : '/';
    const member = suffix ? `${path.replace(/[\\/]+$/, '')}${separator}${suffix.replace(/\//g, separator)}` : path;
    return { projectDirectory: directory, directory: member, path, branch };
  });
}

export function readRemoteSessionPage(payload: unknown, directory: string, archived = false, parentId = ''): DirectoryPage {
  const value = record(payload);
  if (!Array.isArray(value.data)) throw new Error('Invalid remote session page');
  const rows = value.data.flatMap(input => {
    const row = record(input), time = record(row.time), yuri = record(record(row.metadata).yuri);
    const id = text(row.id), title = text(row.title);
    const path = text(record(row.location).directory) || text(row.directory) || directory;
    if (!id) throw new Error('Invalid remote session identity');
    if (!path || text(row.parentID).trim() !== parentId || (Number(time.archived) > 0) !== archived || title === 'smartfetch-secondary' || /^\[(Scheduled|Assistant|yuri-llm)\]/.test(title)
      || text(record(yuri.worker).parentSessionID).trim()
      || (record(yuri.assigned).from !== 'contact' && [record(yuri.assistant).assistantID, record(yuri.scheduledTask).taskID, record(yuri.smallModel).purpose, record(yuri.llm).purpose].some(field => text(field).trim()))) return [];
    const updated = Number(time.updated) || Number(time.created) || 0;
    return [{ id, title, directory: path, updated, activity: Number(record(yuri.titleRefresh).activityUpdatedAt) || updated,
      created: Number(time.created) || 0, workspaceId: readSessionWorkspaceId(row), archived, archivedAt: Number(time.archived) || 0,
      hasChildren: typeof row.hasChildren === 'boolean' ? row.hasChildren : undefined }];
  });
  return { rows, cursor: text(record(value.cursor).next) || null };
}

const remoteProjectAuthorityDenied = (failure: unknown) => [401, 403, 409].includes(Number(record(failure).status));

type Bucket = DirectoryPage & { pages: number; failed: boolean };
type CatalogLane = { cacheKey?: string; current: () => boolean; readCatalog: () => Promise<unknown>; readPage: (target: RemoteProjectTarget, path: string) => Promise<unknown>; readSummary?: (target: RemoteProjectTarget) => Promise<unknown>; readLayout?: () => Promise<unknown>; archived?: boolean };

/** Page-owned Hub catalog and bounded directory reads. All publications and actions recheck the captured lane. */
export function createRemoteProjectCatalog(changed: () => void) {
  let lane: CatalogLane | undefined, hubId: string | undefined;
  let observationHub: string | undefined;
  let lastScope: string | CatalogLane | undefined;
  const swr = createReadSWR(() => lane?.cacheKey === undefined ? lane : JSON.stringify([lane.cacheKey, !!lane.archived]));
  let entries: RemoteProjectEntry[] = [];
  let layout: HubProjectLayout | null = null, layoutRevision = 0;
  let sortOrder: DesktopSettings['projectSortOrder'];
  let supportsLayout = false;
  let admitted = false, refreshing = false, queuedRefresh = false, ready = false;
  let buckets = new Map<string, Bucket>();
  let summaries = new Map<string, RemoteHostSummaries>();
  let worktrees = new Map<string, { trees: RemoteWorktree[]; failed: boolean }>();
  const pending = new Set<string>();
  const blocked = new Set<string>();
  const probed = new Set<string>();
  const targetKey = (target: RemoteProjectTarget) => JSON.stringify([target.hubId, target.hostId, target.instanceId, target.scopeGeneration]);
  const directoryKey = (target: RemoteProjectTarget, directory: string) => JSON.stringify([targetKey(target), normalizeDirectoryKey(directory)]);
  const pageKey = (target: RemoteProjectTarget, directory: string, archived?: boolean) => archived
    ? JSON.stringify([targetKey(target), normalizeDirectoryKey(directory), 'archived']) : directoryKey(target, directory);
  const readable = (target: RemoteProjectTarget) => !blocked.has(targetKey(target)) && entries.some(entry => canRead(entry) && entry.target && targetKey(entry.target) === targetKey(target));

  function directories(entry: RemoteProjectEntry, target: RemoteProjectTarget) {
    const members = roots(entry);
    const paths = [...members, ...members.flatMap(root => worktrees.get(directoryKey(target, root))?.trees.map(tree => tree.directory) ?? [])];
    return [...new Map(paths.map(path => [normalizeDirectoryKey(path), path])).values()];
  }

  function revoke(target: RemoteProjectTarget) {
    const identity = targetKey(target);
    blocked.add(identity);
    summaries.delete(identity);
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
      if (worktree) topology.projectDirectories[root] = worktree.trees.map(tree => tree.directory);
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
    const key = pageKey(target, directory, captured.archived), previous = buckets.get(key);
    if (!valid() || pending.has(key) || (more && !previous?.cursor)) return;
    pending.add(key);
    changed();
    try {
      let cursor = more ? previous!.cursor : null;
      const rows = more ? [...previous!.rows] : [];
      const limit = more ? 1 : previous?.pages || 1;
      let pages = more ? previous!.pages : 0;
      for (let index = 0; index < limit && valid(); index++) {
        const result = await captured.readPage(target, `/api/session?directory=${encodeURIComponent(directory)}&parentID=null&limit=20&order=desc${captured.archived ? '&archived=true' : ''}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        if (!valid()) return;
        const page = readRemoteSessionPage(result, directory, captured.archived);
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
      if (valid()) worktrees.set(key, { trees: readWorktrees(value, root), failed: false });
    } catch (failure) {
      if (!valid()) return;
      if (remoteProjectAuthorityDenied(failure)) revoke(target);
      else worktrees.set(key, { trees: worktrees.get(key)?.trees ?? [], failed: true });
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
      const revision = layoutRevision;
      const [payload, settings] = await Promise.all([captured.readCatalog(), captured.readLayout?.().then(value => ({ value })).catch(() => null)]);
      if (!valid()) return false;
      const result = remoteProjectEntries(payload, hubId);
      hubId = result.hubId;
      entries = result.entries;
      supportsLayout = result.supported;
      observationHub = result.supported && entries.length ? hubId : undefined;
      const settingsValue = settings && settings.value && typeof settings.value === 'object' && !Array.isArray(settings.value)
        ? record(settings.value) : undefined;
      if (settingsValue) {
        const order = settingsValue.projectSortOrder;
        sortOrder = order === 'a-z' || order === 'z-a' || order === 'date-added' || order === 'recent' ? order : 'manual';
      }
      if (!supportsLayout) layout = null;
      else if (settingsValue && revision === layoutRevision) {
        try {
          const saved = settingsValue.hubProjectLayout;
          const next = saved === undefined ? null : parseHubProjectLayout(saved);
          if (!next || next.hubId === hubId) layout = next;
        } catch { /* Keep the last confirmed layout on malformed reads. */ }
      }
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
      const hostsToRead = [...new Map(rootsToRead.map(({ target }) => [targetKey(target), target])).values()];
      const retainedHosts = new Set(entries.filter(entry => entry.target && entry.host?.state !== 'unauthorized').map(entry => targetKey(entry.target!)));
      summaries = new Map([...summaries].filter(([key]) => retainedHosts.has(key)));
      const readSummary = captured.readSummary;
      if (readSummary) {
        for (let index = 0; index < hostsToRead.length && valid(); index += 4) {
          await Promise.all(hostsToRead.slice(index, index + 4).map(async target => {
            try {
              const snapshot = parseRemoteHostSummaries(await readSummary(target), target.hubId, target.hostId);
              if (valid() && readable(target)) summaries.set(targetKey(target), snapshot);
            } catch (failure) { if (valid() && remoteProjectAuthorityDenied(failure)) revoke(target); }
          }));
        }
      }
      for (let index = 0; index < rootsToRead.length && valid(); index += 4) {
        await Promise.all(rootsToRead.slice(index, index + 4).map(({ target, directory }) => fetchWorktrees(captured, target, directory)));
      }
      if (!valid()) return false;
      const planned = new Map<string, { target: RemoteProjectTarget; directory: string }>();
      const retained = new Set<string>();
      for (const entry of entries) {
        if (!entry.target || entry.host?.state === 'unauthorized' || entry.project.remoteState === 'remote-removed') continue;
        for (const directory of directories(entry, entry.target)) {
          const key = pageKey(entry.target, directory, captured.archived);
          retained.add(pageKey(entry.target, directory));
          retained.add(pageKey(entry.target, directory, true));
          if (canRead(entry)) planned.set(key, { target: entry.target, directory });
        }
      }
      buckets = new Map([...buckets].filter(([key]) => retained.has(key)));
      changed();
      const reads = [...planned.values()].filter(({ target, directory }) => captured.archived || buckets.has(directoryKey(target, directory))
        || !summaries.get(targetKey(target))?.directories.some(row => row.lastSyncedAt > 0 && normalizeDirectoryKey(row.directory) === normalizeDirectoryKey(directory)));
      for (let index = 0; index < reads.length && valid(); index += 4) {
        await Promise.all(reads.slice(index, index + 4).map(({ target, directory }) => fetchDirectory(captured, target, directory)));
      }
      if (idleProbes.size && valid()) {
        idleProbes.forEach(identity => probed.add(identity));
        queuedRefresh = true;
      }
      return valid() && (!captured.readLayout || !!settingsValue)
        && rootsToRead.every(({ target, directory }) => worktrees.get(directoryKey(target, directory))?.failed === false)
        && reads.every(({ target, directory }) => buckets.get(pageKey(target, directory, captured.archived))?.failed === false);
    } catch (failure) {
      if (valid()) {
        admitted = false;
        ready = true;
        if (remoteProjectAuthorityDenied(failure)) { entries = []; observationHub = undefined; layout = null; sortOrder = undefined; buckets.clear(); worktrees.clear(); summaries.clear(); }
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
      hubId = undefined;
      admitted = false;
      ready = false;
      observationHub = undefined;
      entries = [];
      layout = null;
      sortOrder = undefined;
      supportsLayout = false;
      buckets.clear();
      summaries.clear();
      worktrees.clear();
      blocked.clear();
      probed.clear();
    }
    changed();
    if (next) void refresh(false);
  }

  function projectState(key: string) {
    const entry = entries.find(item => item.key === key);
    const target = entry?.target;
    const paths = entry && target ? directories(entry, target) : [];
    const pages = target ? paths.map(directory => pageKey(target, directory, lane?.archived)) : [];
    const data = pages.map(page => buckets.get(page));
    const summary = target && summaries.get(targetKey(target));
    const covered = new Map(summary && !lane?.archived ? summary.directories.filter(row => row.lastSyncedAt > 0).map(row => [normalizeDirectoryKey(row.directory), row]) : []);
    const indexedRows = summary && !lane?.archived ? summary.directories.flatMap(({ directory, sessions }) => {
      const bucket = buckets.get(directoryKey(target!, directory));
      return bucket && !bucket.failed && !bucket.cursor ? [] : readRemoteSessionPage({ data: sessions }, directory).rows;
    }) : [];
    const rows = entry ? select(entry, [...data.flatMap(page => page?.rows ?? []), ...indexedRows]) : [];
    const topologyComplete = entry && target ? roots(entry).every(root => worktrees.get(directoryKey(target, root))?.failed === false) : false;
    const moreDirectories = new Set(paths.filter((directory, index) => {
      const page = data[index];
      return page ? !!page.cursor : covered.get(normalizeDirectoryKey(directory))?.hasMore === true;
    }));
    return { rows, summary, paths, online: admitted && !!target && !!entry?.online && !blocked.has(targetKey(target)),
      loading: (refreshing && data.some(page => !page)) || pages.some(key => pending.has(key)), complete: topologyComplete && data.every((page, index) => {
        const indexEntry = covered.get(JSON.parse(pages[index]!)[1]);
        return page ? !page.failed && !page.cursor : !!indexEntry && !indexEntry.hasMore;
      }),
      hasMore: moreDirectories.size > 0, moreDirectories };
  }

  function sessionTarget(entry: RemoteProjectEntry, row: RemoteSession): RemoteProjectSessionTarget {
    return { ...entry.target!, projectId: entry.project.id, remoteProjectId: entry.project.remoteProjectId,
      projectDirectory: entry.project.path, projectPaths: roots(entry), sessionId: row.id, directory: row.directory, title: row.title };
  }

  return {
    bind, refresh, invalidate: swr.invalidate, entries: () => entries, ready: () => ready,
    layout: () => layout, sortOrder: () => sortOrder,
    layoutHub: () => admitted && supportsLayout && lane?.current() ? hubId : undefined,
    observationHub: () => lane?.current() ? observationHub : undefined,
    acceptLayout(value: unknown, expectedHub: string) {
      const next = parseHubProjectLayout(value);
      if (next.hubId !== expectedHub || next.hubId !== hubId || !admitted || !lane?.current()) throw new Error('Remote project layout Hub mismatch');
      layoutRevision++;
      layout = next;
      changed();
    },
    projectState,
    worktree(key: string, directory: string) {
      const entry = entries.find(item => item.key === key), target = entry?.target;
      if (!entry?.online || !target || !admitted || !lane?.current() || !readable(target)) return;
      const member = normalizeDirectoryKey(directory), members = roots(entry);
      if (members.some(path => normalizeDirectoryKey(path) === member)) return;
      for (const root of members) {
        const inventory = worktrees.get(directoryKey(target, root));
        const tree = !inventory?.failed && inventory?.trees.find(item => normalizeDirectoryKey(item.directory) === member);
        if (tree) return tree;
      }
    },
    async search(value: string) {
      const captured = lane, term = value.trim();
      if (!captured?.current() || !term) return [];
      await refresh(false);
      const valid = () => captured === lane && captured.current() && admitted;
      if (!valid()) return [];
      const owners = entries.filter(entry => entry.online && entry.target && readable(entry.target));
      const targets = [...new Map(owners.map(entry => [targetKey(entry.target!), entry.target!])).values()];
      const results: Array<{ target: RemoteProjectSessionTarget; draft: RemoteProjectDraftTarget }> = [];
      for (let index = 0; index < targets.length && valid(); index += 4) {
        await Promise.all(targets.slice(index, index + 4).map(async target => {
          try {
            const result = await captured.readPage(target, `/api/session?parentID=null&limit=30&order=desc&search=${encodeURIComponent(term)}`);
            if (!valid() || !readable(target)) return;
            const { rows } = readRemoteSessionPage(result, '');
            for (const owner of entries) {
              if (!owner.online || !owner.target || targetKey(owner.target) !== targetKey(target)) continue;
              for (const row of select(owner, rows)) results.push({ target: sessionTarget(owner, row), draft: remoteProjectDraft(owner.project, target, owner.host?.name ?? target.hostId, row.directory) });
            }
          } catch (failure) { if (valid() && remoteProjectAuthorityDenied(failure)) { revoke(target); changed(); } }
        }));
      }
      return valid() ? results.filter(({ target }) => readable(target)) : [];
    },
    draft(key: string, directory?: string): RemoteProjectDraftTarget | undefined {
      const entry = entries.find(item => item.key === key), target = entry?.target;
      if (!admitted || !lane?.current() || !entry?.online || !target || !readable(target)) return;
      return remoteProjectDraft(entry.project, target, entry.host?.name ?? entry.project.hostId, directory);
    },
    async more(key: string, scope?: string) {
      const captured = lane, entry = entries.find(item => item.key === key);
      const target = entry?.target;
      if (!captured || !entry || !target || !entry.online || !admitted || refreshing) return;
      const scopeKey = scope === undefined ? undefined : normalizeDirectoryKey(scope);
      for (const directory of directories(entry, target)) {
        if (scopeKey !== undefined && normalizeDirectoryKey(directory) !== scopeKey) continue;
        const page = buckets.get(pageKey(target, directory, captured.archived));
        const indexed = !captured.archived && summaries.get(targetKey(target))?.directories.some(row => row.hasMore && normalizeDirectoryKey(row.directory) === normalizeDirectoryKey(directory));
        if (page?.cursor || (!page && indexed)) await fetchDirectory(captured, target, directory, !!page);
      }
    },
    open(key: string, row: RemoteSession, snapshot?: readonly RemoteSession[]): RemoteProjectSessionTarget | undefined {
      const entry = entries.find(item => item.key === key), target = entry?.target;
      if (!admitted || !lane?.current() || !entry?.online || !target || !readable(target)) return;
      const current = (snapshot ?? projectState(key).rows).find(candidate => candidate.id === row.id && candidate.directory === row.directory && candidate.archived === row.archived);
      if (!current) return;
      return sessionTarget(entry, current);
    },
  };
}
