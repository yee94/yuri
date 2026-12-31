import { normalizeDirectoryKey as norm } from '../ui/src/lib/pathNormalization';
import { createRemoteProjectOwnerResolver, parseRemoteHostSummaries, type RemoteHostSummaries, type RemoteWorktreeTopology } from '../ui/src/lib/remote-projects/summaries';
import { parseHostCatalog, parseRemoteHost, type HostCatalog, type RemoteHost, type RemoteProject } from '../ui/src/lib/remote-projects/types';
import { readSessionWorkspaceId } from '../ui/src/lib/workspacePaths';
import { isVisibleGlobalSession } from '../ui/src/lib/session-retention-policy';
import { parseHubProjectLayout, type HubProjectLayout } from '../ui/src/queries/hubProjectLayout';
import type { ProjectSortOrder } from '../ui/src/lib/projectOrder';
import { nameOf, record, sessionArchiveTime, text, type RemoteProjectDraftTarget, type Row } from './model';
import { readArchivePage } from './settings-protocol';
import { createReadSWR } from './read-swr';
import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';
import { mergeSearchConversations, searchMessagesFrom, type SearchMessage, type SearchSession } from './projects-search-core';
import { parseSessionOrderSnapshot } from './session-order';
import { readSessionSourceDeviceFields } from './session-source-device';
import type { RemoteRuntimeTarget } from './runtime-scope';

type Target = RemoteRuntimeTarget & Readonly<{ scopeGeneration?: string }>;
export type { RemoteProjectDraftTarget };
export type RemoteProjectSessionTarget = Target & Readonly<{ projectId: string; remoteProjectId: string; projectDirectory: string; projectPaths: readonly string[]; sessionId: string; directory: string; title: string; updated?: number }>;
export type RemoteProjectEntry = { project: RemoteProject; host?: RemoteHost; target?: Target; online: boolean; key: string };
type RemoteSession = { id: string; title: string; directory: string; updated: number; activity: number; created: number; workspaceId: string | null; archived: boolean; archivedAt: number; hasChildren?: boolean; branch?: string; model?: { providerID: string; id: string; variant?: string }; metadata?: Row; sourceDeviceName?: string };
type DirectoryPage = { rows: RemoteSession[]; cursor: string | null };
type RemoteWorktree = { projectDirectory: string; directory: string; path: string; branch: string };
type Bucket = DirectoryPage & { pages: number; failed: boolean };
export type RemoteProjectCatalogSnapshot = Readonly<{
  version: 1;
  hubId: string;
  supportsLayout: boolean;
  entries: readonly RemoteProjectEntry[];
  layout: HubProjectLayout | null;
  sortOrder?: ProjectSortOrder;
  since: number;
  activityById: Record<string, number>;
  serverManaged?: boolean;
  summaries: readonly (readonly [string, RemoteHostSummaries])[];
  worktrees: readonly (readonly [string, { trees: RemoteWorktree[]; failed: boolean }])[];
  buckets?: readonly (readonly [string, Bucket])[];
}>;
export type RemoteProjectCatalogSeed = Readonly<{
  snapshot: RemoteProjectCatalogSnapshot;
  live: boolean;
  fresh?: boolean;
}>;
type CatalogLane = { cacheKey?: string; seed?: RemoteProjectCatalogSeed; current: () => boolean; readCatalog: () => Promise<unknown>; readPage: (t: Target, path: string) => Promise<unknown>; readSummary?: (t: Target, path: string) => Promise<unknown>; readTaskIndex?: (t: Target) => Promise<unknown>; readUnread?: (t: Target) => Promise<unknown>; connectHost?: (hostId: string) => Promise<unknown>; readLayout?: () => Promise<unknown>; promote?: (activity: Record<string, number>) => Promise<unknown>; archived?: boolean };

const dedupePaths = (paths: readonly string[]) => [...new Map(paths.map(p => [norm(p), p])).values()];
const roots = (e: RemoteProjectEntry) => dedupePaths(e.project.paths ?? [e.project.path]);
const canRead = (e: RemoteProjectEntry) => e.online || (!!e.target && e.host?.state === 'idle' && e.host.available !== false && e.project.remoteState === 'ok');
const isStaleHostError = (f: unknown) => {
  const r = record(f);
  const code = text(r.code);
  const msg = f instanceof Error ? f.message : text(r.message);
  return code === 'stale_host' || msg === 'stale_host' || (Number(r.status) === 409 && /\bstale_host\b/i.test(msg));
};
const denied = (f: unknown) => !isStaleHostError(f) && [401, 403, 409].includes(Number(record(f).status));
const retainKeys = <V>(m: Map<string, V>, allowed: Set<string>) => new Map([...m].filter(([k]) => allowed.has(k)));
const runBatched = async <T>(items: readonly T[], valid: () => boolean, work: (i: T) => Promise<unknown>) => { for (let i = 0; i < items.length && valid(); i += 4) await Promise.all(items.slice(i, i + 4).map(work)); };

export const remoteProjectDraft = (project: RemoteProject, remote: RemoteRuntimeTarget, hostLabel: string, directory = project.path): RemoteProjectDraftTarget => ({
  remote, directory, hostLabel, hubProjectId: project.id,
  project: { id: project.remoteProjectId, name: project.label || nameOf(project.path.replace(/\\/g, '/')), path: project.path, ...(project.paths ? { paths: [...project.paths] } : {}), ...(project.iconImage ? { iconImage: { updatedAt: project.iconImage.updatedAt } } : {}), ...(project.icon ? { icon: project.icon } : {}), ...(project.color ? { color: project.color } : {}) },
});

export function remoteProjectEntries(payload: unknown, expectedHubId?: string): { hubId: string; supported: boolean; entries: RemoteProjectEntry[] } {
  const catalog: HostCatalog = parseHostCatalog(payload);
  if (expectedHubId && catalog.hubId !== expectedHubId) throw new Error('Remote project catalog Hub mismatch');
  const hosts = new Map(catalog.hosts.map(h => [h.id, h])), ids = new Set<string>();
  const entries = (catalog.supported ? catalog.projects : []).map(project => {
    const host = hosts.get(project.hostId), instanceId = host?.instanceId;
    const target = host && instanceId && (!project.instanceId || project.instanceId === instanceId) ? { hubId: catalog.hubId, hostId: project.hostId, instanceId, scopeGeneration: host.scopeGeneration } : undefined;
    const key = JSON.stringify([catalog.hubId, project.hostId, project.id]);
    if (ids.has(key)) throw new Error('Duplicate remote project');
    ids.add(key);
    return { project, host, target, key, online: !!target && host?.state === 'connected' && host.available !== false && project.remoteState === 'ok' };
  });
  return { hubId: catalog.hubId, supported: catalog.supported, entries };
}

function readWorktrees(payload: unknown, directory: string): RemoteWorktree[] {
  if (!Array.isArray(payload)) throw new Error('Invalid remote worktree topology');
  const trees = payload.map(i => { const r = record(i), path = text(r.path); if (!path) throw new Error('Invalid remote worktree path'); return { path, branch: text(r.branch) }; });
  const root = norm(directory), checkout = trees.map(t => norm(t.path)).filter(p => root === p || root.startsWith(p.endsWith('/') ? p : `${p}/`)).sort((a, b) => b.length - a.length)[0];
  if (!checkout) return [];
  const suffix = root.slice(checkout.length).replace(/^\//, '');
  return trees.map(({ path, branch }) => { const sep = path.includes('\\') ? '\\' : '/'; return { projectDirectory: directory, directory: suffix ? `${path.replace(/[\\/]+$/, '')}${sep}${suffix.replace(/\//g, sep)}` : path, path, branch }; });
}

export function readRemoteSessionPage(payload: unknown, directory: string, archived = false, parentId = ''): DirectoryPage {
  const value = record(payload); if (!Array.isArray(value.data)) throw new Error('Invalid remote session page');
  const rows = value.data.flatMap(input => {
    const r = record(input), time = record(r.time), yuri = record(record(r.metadata).yuri), id = text(r.id), title = text(r.title), path = text(record(r.location).directory) || text(r.directory) || directory;
    if (!id) throw new Error('Invalid remote session identity');
    const rawMetadata = r.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata) ? (r.metadata as Row) : undefined;
    const archivedAt = sessionArchiveTime(r);
    if (!path || text(r.parentID).trim() !== parentId || (archivedAt > 0) !== archived
      || !isVisibleGlobalSession({ title, metadata: rawMetadata, fork: r.fork }, { includeChildren: true })) return [];
    const updated = Number(time.updated) || Number(time.created) || 0;
    const rawModel = record(r.model);
    const modelProviderID = text(rawModel.providerID).trim();
    const modelID = (text(rawModel.id) || text(rawModel.modelID)).trim();
    const modelVariant = text(rawModel.variant).trim();
    const model = modelProviderID && modelID
      ? { providerID: modelProviderID, id: modelID, ...(modelVariant ? { variant: modelVariant } : {}) }
      : undefined;
    const rawBranch = (text(record(yuri.worktree).branch) || text(yuri.branch) || text(record(r.metadata).branch)).trim();
    const branch = rawBranch && rawBranch !== 'HEAD' ? rawBranch : undefined;
    const { sourceDeviceName } = readSessionSourceDeviceFields(r);
    return [{ id, title, directory: path, updated, activity: Number(record(yuri.titleRefresh).activityUpdatedAt) || updated, created: Number(time.created) || 0, workspaceId: readSessionWorkspaceId(r), archived, archivedAt, hasChildren: typeof r.hasChildren === 'boolean' ? r.hasChildren : undefined, ...(branch ? { branch } : {}), ...(model ? { model } : {}), ...(rawMetadata ? { metadata: rawMetadata } : {}), ...(sourceDeviceName ? { sourceDeviceName } : {}) }];
  });
  return { rows, cursor: text(record(value.cursor).next) || null };
}

export function createRemoteProjectActivityTracker() {
  let activeScope = '';
  const baselines = new Map<string, number>();
  return {
    /**
     * Collects only genuinely new remote project activity observed *after* each remote
     * project's initial snapshot baseline, so remote connection completion timing never
     * disturbs local/PC project ordering.
     */
    collect(scopeKey: string, items: Iterable<readonly [projectId: string, latestActivity: number]>): Map<string, number> {
      if (scopeKey !== activeScope) {
        activeScope = scopeKey;
        baselines.clear();
      }
      const fresh = new Map<string, number>();
      for (const [id, at] of items) {
        if (!id || typeof at !== 'number' || !Number.isFinite(at) || at <= 0) continue;
        const baseline = baselines.get(id);
        if (baseline === undefined) {
          baselines.set(id, at);
          continue;
        }
        if (at > baseline) fresh.set(id, at);
      }
      return fresh;
    },
    reset() {
      activeScope = '';
      baselines.clear();
    },
  };
}

/** Page-owned Hub catalog and bounded directory reads. All publications and actions recheck the captured lane. */
export function createRemoteProjectCatalog(changed: (kind?: 'catalog' | 'collapse') => void) {
  let lane: CatalogLane | undefined, hubId: string | undefined, observationHub: string | undefined, lastScope: string | CatalogLane | undefined;
  let entries: RemoteProjectEntry[] = [], layout: HubProjectLayout | null = null, layoutRev = 0, sortOrder: ProjectSortOrder | undefined;
  let supportsLayout = false, admitted = false, refreshing = false, queuedRefresh = false, ready = false, hasTaskIndex = false;
  let since = Infinity, activityById: Row = {}, serverManaged = false;
  const pendingActivity = new Map<string, number>();
  function acceptActivity(value: unknown) {
    const activity = record(value);
    since = typeof activity.since === 'number' ? activity.since : Infinity;
    activityById = record(activity.byId);
    serverManaged = activity.serverManaged === true;
  }
  function activityAt(id: string) {
    const value = activityById[id];
    return typeof value === 'number' ? value : 0;
  }
  async function promote(activity: ReadonlyMap<string, number>) {
    const cap = lane, hub = hubId, rev = layoutRev;
    if (!cap?.promote || !cap.current() || !hub || !admitted || cap.archived || !Number.isFinite(since)
      || (sortOrder && sortOrder !== 'manual' && sortOrder !== 'recent')) return;
    const updates = new Map<string, number>();
    for (const [id, at] of activity) {
      if (!pendingActivity.has(id) && at > Math.max(since, activityAt(id))) updates.set(id, at);
    }
    const first = layout?.order[0];
    if (!updates.size || (updates.size === 1 && first && updates.has(first) && activityAt(first) > 0)) return;
    for (const [id, at] of updates) pendingActivity.set(id, at);
    try {
      const settings = record(await cap.promote(Object.fromEntries(updates)));
      if (cap !== lane || !cap.current() || rev !== layoutRev || !settings.hubProjectLayout) return;
      const next = parseHubProjectLayout(settings.hubProjectLayout);
      if (next.hubId !== hub) return;
      const sameOrder = layout && next.order.length === layout.order.length && next.order.every((id, i) => id === layout?.order[i]);
      const previous = activityById;
      acceptActivity(settings.projectOrderActivity);
      if (sameOrder && (sortOrder !== 'recent' || !next.order.some(id => previous[id] !== activityById[id]))) return;
      layout = next;
      layoutRev++;
      changed();
    } catch {
      // Keep the confirmed order. The next catalog snapshot retries unconfirmed activity.
    } finally {
      if (lane === cap) for (const [id, at] of updates) if (pendingActivity.get(id) === at) pendingActivity.delete(id);
    }
  }
  let buckets = new Map<string, Bucket>(), summaries = new Map<string, RemoteHostSummaries>(), worktrees = new Map<string, { trees: RemoteWorktree[]; failed: boolean }>();
  const pending = new Set<string>(), blocked = new Set<string>(), probed = new Set<string>();
  const confirmedEmptyDirs = new Set<string>();
  let staleRetries = 0;
  let forceProbeEmptyDirs = false;
  const organizationOnly = new WeakSet<RemoteHostSummaries>();
  // Compacted disk snapshots must never validate as a complete live projection.
  const summaryTags = new WeakMap<RemoteHostSummaries, { scope: string; tag: string }>();
  const swr = createReadSWR(() => lane?.cacheKey === undefined ? lane : JSON.stringify([lane.cacheKey, !!lane.archived]));
  const retryDelays = [500, 2_000];
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const cancelRetry = () => {
    if (retryTimer === undefined) return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  const tKey = (t: Target) => JSON.stringify([t.hubId, t.hostId, t.instanceId, t.scopeGeneration]);
  const iKey = (t: Target) => JSON.stringify([t.hubId, t.hostId, t.instanceId]);
  const dKey = (t: Target, dir: string) => JSON.stringify([iKey(t), norm(dir)]);
  const pKey = (t: Target, dir: string, arch?: boolean) => arch ? JSON.stringify([iKey(t), norm(dir), 'archived']) : dKey(t, dir);
  const emptyDirKey = (t: Target, dir: string, arch?: boolean) => JSON.stringify([tKey(t), norm(dir), arch ? 'archived' : 'active']);
  const readable = (t: Target) => !blocked.has(tKey(t)) && entries.some(e => canRead(e) && e.target && tKey(e.target) === tKey(t));
  const dirsOf = (e: RemoteProjectEntry, t: Target) => dedupePaths([...roots(e), ...roots(e).flatMap(r => worktrees.get(dKey(t, r))?.trees.map(w => w.directory) ?? [])]);
  const activeEntry = (key: string) => { const e = entries.find(i => i.key === key), t = e?.target; return admitted && lane?.current() && e?.online && t && readable(t) ? { entry: e, target: t } : undefined; };
  const clearCatalog = () => { entries = []; observationHub = undefined; layout = null; sortOrder = undefined; acceptActivity(null); buckets.clear(); worktrees.clear(); summaries.clear(); confirmedEmptyDirs.clear(); };
  const sessionTarget = (e: RemoteProjectEntry, r: SearchSession): RemoteProjectSessionTarget => ({ ...e.target!, projectId: e.project.id, remoteProjectId: e.project.remoteProjectId, projectDirectory: e.project.path, projectPaths: roots(e), sessionId: r.id, directory: r.directory, title: r.title, updated: r.updated });
  const revoke = (t: Target) => { const id = iKey(t); blocked.add(tKey(t)); summaries.delete(id); confirmedEmptyDirs.clear(); for (const m of [buckets, worktrees]) for (const k of m.keys()) if (JSON.parse(k)[0] === id) m.delete(k); };
  const usableEntries = () => entries.filter((e): e is RemoteProjectEntry & { target: Target } => !!e.target && e.host?.state !== 'unauthorized' && e.project.remoteState !== 'remote-removed');

  function buildOwnerResolver(t: Target) {
    const scoped = entries.filter(e => e.target && iKey(e.target) === iKey(t)), projects = scoped.map(e => e.project);
    const topology: RemoteWorktreeTopology = { projectDirectories: {}, staleProjectDirectories: [] };
    for (const r of new Set(scoped.flatMap(roots))) {
      const w = worktrees.get(dKey(t, r));
      if (w) topology.projectDirectories[r] = w.trees.map(i => i.directory);
      if (w?.failed) topology.staleProjectDirectories.push(r);
    }
    const resolve = createRemoteProjectOwnerResolver(projects, t.hubId, t.hostId, topology);
    const hasWorkspace = projects.some(p => Boolean(p.paths));
    return { resolve, hasWorkspace };
  }

  function select(owner: RemoteProjectEntry, rows: RemoteSession[], prebuiltResolver?: (directory: string, workspaceId?: string | null) => RemoteProject | undefined) {
    const t = owner.target; if (!t) return [];
    const resolve = prebuiltResolver ?? buildOwnerResolver(t).resolve;
    const bySession = new Map<string, RemoteSession>();
    const rowRank = (r: RemoteSession) => r.activity || r.updated;
    for (const row of rows) {
      if (resolve(row.directory, row.workspaceId) !== owner.project) continue;
      const existing = bySession.get(row.id);
      if (!existing || rowRank(row) > rowRank(existing) || (rowRank(row) === rowRank(existing) && row.updated > existing.updated)) bySession.set(row.id, row);
    }
    return [...bySession.values()].sort((a, b) => rowRank(b) - rowRank(a) || b.updated - a.updated);
  }
  async function fetchDirectory(cap: CatalogLane, t: Target, dir: string, more = false, silent = false) {
    const valid = () => cap === lane && cap.current() && readable(t), key = pKey(t, dir, cap.archived), prev = buckets.get(key);
    if (!valid() || pending.has(key) || (more && !prev?.cursor)) return;
    pending.add(key); if (!silent) changed();
    try {
      let cursor = more ? prev!.cursor : null, pages = more ? prev!.pages : 0;
      const rows = more ? [...prev!.rows] : [], limit = more ? 1 : prev?.pages || 1;
      for (let i = 0; i < limit && valid(); i++) {
        const res = cap.archived ? await readArchivePage(path => cap.readPage(t, path), cursor, false, dir)
          : await cap.readPage(t, `/api/session?directory=${encodeURIComponent(dir)}&parentID=null&limit=20&order=desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        if (!valid()) return;
        const page = readRemoteSessionPage(res, dir, cap.archived);
        rows.push(...page.rows); pages++; cursor = cursor === page.cursor ? null : page.cursor; if (!cursor) break;
      }
      if (valid()) {
        buckets.set(key, { rows, cursor, pages, failed: false });
        const emptyKey = emptyDirKey(t, dir, cap.archived);
        if (rows.length === 0 && !cursor) confirmedEmptyDirs.add(emptyKey);
        else confirmedEmptyDirs.delete(emptyKey);
      }
    } catch (f) {
      if (valid()) {
        if (isStaleHostError(f)) {
          if (staleRetries < 2) { staleRetries++; queuedRefresh = true; }
        } else if (denied(f)) revoke(t);
        else buckets.set(key, { ...(prev ?? { rows: [], cursor: null, pages: 0 }), failed: true });
      }
    }
    finally { if (cap === lane) { pending.delete(key); if (!silent) changed(); } }
  }
  async function fetchWorktrees(cap: CatalogLane, t: Target, root: string) {
    const valid = () => cap === lane && cap.current() && readable(t), key = dKey(t, root); if (!valid()) return;
    try { const v = await cap.readPage(t, `/api/git/worktrees?directory=${encodeURIComponent(root)}`); if (valid()) worktrees.set(key, { trees: readWorktrees(v, root), failed: false }); }
    catch (f) {
      if (valid()) {
        if (isStaleHostError(f)) {
          if (staleRetries < 2) { staleRetries++; queuedRefresh = true; }
        } else if (denied(f)) revoke(t);
        else worktrees.set(key, { trees: worktrees.get(key)?.trees ?? [], failed: true });
      }
    }
  }
  const refresh = (force = true) => {
    if (force) forceProbeEmptyDirs = true;
    return lane?.current() ? swr.load(ticket => read(lane!, ticket), force) : Promise.resolve();
  };
  type SummaryRetry = { targets: Target[]; catalogComplete: boolean };
  function scheduleRetry(cap: CatalogLane, attempt: number, summariesOnly?: SummaryRetry) {
    const delay = retryDelays[attempt];
    if (queuedRefresh || delay === undefined) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (cap === lane && cap.current()) void swr.load(ticket => read(cap, ticket, attempt + 1, summariesOnly));
    }, delay);
  }

  async function read(cap: CatalogLane, ticket: () => boolean, attempt = 0, retry?: SummaryRetry) {
    const valid = () => ticket() && cap === lane && cap.current(); if (!valid()) return false;
    cancelRetry();
    refreshing = true;
    const failed: Target[] = [];
    let scopeChanged = false;
    const readSummaries = (targets: Target[]) => runBatched(targets, valid, async t => {
      if (retry && !readable(t)) return;
      try {
        await fetchSummary(cap, t, valid);
      } catch (f) {
        if (!valid() || !readable(t)) return;
        if (denied(f)) { revoke(t); return; }
        const previous = summaries.get(iKey(t));
        if (previous && !previous.stale) summaries.set(iKey(t), { ...previous, stale: true });
        if (isStaleHostError(f)) scopeChanged = true;
        else failed.push(t);
      }
    });
    try {
      // An isolated retry still uses the catalog flight, so incoming events queue a full follow-up.
      let complete: boolean;
      if (retry) {
        await readSummaries(retry.targets);
        complete = retry.catalogComplete;
      } else {
        complete = await readCatalog();
      }
      if (!valid()) return false;
      if (scopeChanged) {
        if (staleRetries < 2) { staleRetries++; queuedRefresh = true; }
        return false;
      }
      if (failed.length) {
        scheduleRetry(cap, attempt, { targets: failed, catalogComplete: complete });
        return false;
      }
      if (complete && !queuedRefresh) staleRetries = 0;
      return complete;
    } catch (f) {
      if (valid()) {
        admitted = false; ready = true;
        if (denied(f)) clearCatalog();
        else if (entries.length) scheduleRetry(cap, attempt);
      }
      return false;
    } finally {
      if (valid()) {
        refreshing = false;
        changed();
        if (queuedRefresh) { queuedRefresh = false; swr.invalidate(); void refresh(false); }
      }
    }

    async function readCatalog() {
      const hadEntries = entries.length > 0;
      const rev = layoutRev, [payload, settings] = await Promise.all([cap.readCatalog(), cap.readLayout?.().then(value => ({ value })).catch(() => null)]);
      if (!valid()) return false;
      const res = remoteProjectEntries(payload, hubId);
      hubId = res.hubId; entries = res.entries; supportsLayout = res.supported; observationHub = res.supported && entries.length ? hubId : undefined;
      const sv = settings?.value && typeof settings.value === 'object' && !Array.isArray(settings.value) ? record(settings.value) : undefined;
      if (sv) sortOrder = ['a-z', 'z-a', 'date-added', 'recent'].includes(sv.projectSortOrder as string) ? sv.projectSortOrder as ProjectSortOrder : 'manual';
      if (sv && rev === layoutRev) {
        try {
          const next = sv.hubProjectLayout === undefined ? null : parseHubProjectLayout(sv.hubProjectLayout);
          if (!next || next.hubId === hubId) { layout = next; acceptActivity(sv.projectOrderActivity); }
        } catch { /* Keep the last confirmed layout and its baseline together. */ }
      }
      admitted = ready = true; blocked.clear();
      if (cap.connectHost) {
        const idleHostIds = [...new Set(usableEntries().filter(e => canRead(e) && !e.online).map(e => e.project.hostId))];
        if (idleHostIds.length > 0) {
          await runBatched(idleHostIds, valid, async hostId => {
            try {
              const rawRes = record(await cap.connectHost!(hostId));
              if (!valid() || !rawRes.host) return;
              const connectedHost = parseRemoteHost(rawRes.host);
              if (connectedHost.id !== hostId) return;
              entries = entries.map(e => {
                if (e.project.hostId !== hostId) return e;
                const instanceId = connectedHost.instanceId;
                const target = instanceId && (!e.project.instanceId || e.project.instanceId === instanceId)
                  ? { hubId: hubId!, hostId, instanceId, scopeGeneration: connectedHost.scopeGeneration }
                  : undefined;
                return {
                  ...e,
                  host: connectedHost,
                  target,
                  online: !!target && connectedHost.state === 'connected' && connectedHost.available !== false && e.project.remoteState === 'ok',
                };
              });
            } catch {
              // Keep existing idle/offline entry state when pre-connect fails.
            }
          });
          if (!valid()) return false;
        }
      }
      const plannedRoots = new Map<string, { target: Target; directory: string }>(), retainedRoots = new Set<string>(), idleProbes = new Set<string>();
      for (const e of usableEntries()) for (const directory of roots(e)) {
        const k = dKey(e.target, directory); retainedRoots.add(k);
        if (canRead(e)) { plannedRoots.set(k, { target: e.target, directory }); if (!e.online && !probed.has(iKey(e.target))) idleProbes.add(iKey(e.target)); }
      }
      worktrees = retainKeys(worktrees, retainedRoots);
      const rootsToRead = [...plannedRoots.values()], hostsToRead = [...new Map(rootsToRead.map(({ target }) => [iKey(target), target])).values()];
      if (!hadEntries && entries.length > 0) changed();
      summaries = retainKeys(summaries, new Set(entries.filter(e => e.target && e.host?.state !== 'unauthorized').map(e => iKey(e.target!))));
      await Promise.all([
        cap.readSummary ? readSummaries(hostsToRead) : Promise.resolve(),
        runBatched(rootsToRead, valid, ({ target, directory }) => fetchWorktrees(cap, target, directory)),
      ]);
      if (!valid()) return false;
      const planned = new Map<string, { target: Target; directory: string }>(), retained = new Set<string>();
      for (const e of usableEntries()) for (const directory of dirsOf(e, e.target)) {
        retained.add(pKey(e.target, directory)); retained.add(pKey(e.target, directory, true));
        if (canRead(e)) planned.set(pKey(e.target, directory, cap.archived), { target: e.target, directory });
      }
      buckets = retainKeys(buckets, retained);
      const shouldProbeEmpty = forceProbeEmptyDirs;
      forceProbeEmptyDirs = false;
      const syncedDirsByHost = new Map<string, Set<string>>();
      for (const [hostKey, summary] of summaries) {
        if (organizationOnly.has(summary)) continue;
        const dirs = new Set<string>();
        for (const r of summary.directories) {
          if (r.lastSyncedAt > 0) dirs.add(norm(r.directory));
        }
        syncedDirsByHost.set(hostKey, dirs);
      }
      const reads = [...planned.values()].filter(({ target, directory }) => {
        const hostKey = iKey(target);
        const summary = summaries.get(hostKey);
        const bucket = buckets.get(pKey(target, directory, cap.archived));
        const emptyKey = emptyDirKey(target, directory, cap.archived);
        if (cap.archived) {
          return shouldProbeEmpty || !confirmedEmptyDirs.has(emptyKey) || !bucket || bucket.failed || bucket.rows.length > 0;
        }
        const coveredBySummary = Boolean(summary && !organizationOnly.has(summary) && syncedDirsByHost.get(hostKey)?.has(norm(directory)));
        if (coveredBySummary) {
          return Boolean(bucket && (bucket.failed || bucket.pages > 1 || bucket.rows.length > 0));
        }
        if (!shouldProbeEmpty && confirmedEmptyDirs.has(emptyKey) && bucket && !bucket.failed && bucket.rows.length === 0 && !bucket.cursor) {
          return false;
        }
        return true;
      });
      if (!hadEntries && reads.length > 0 && summaries.size > 0) changed();
      await runBatched(reads, valid, ({ target, directory }) => fetchDirectory(cap, target, directory, false, true));
      if (idleProbes.size && valid()) { idleProbes.forEach(id => probed.add(id)); queuedRefresh = true; }
      return valid() && (!cap.readLayout || !!sv) && rootsToRead.every(({ target, directory }) => worktrees.get(dKey(target, directory))?.failed === false) && reads.every(({ target, directory }) => buckets.get(pKey(target, directory, cap.archived))?.failed === false);
    }
  }

  async function fetchSummary(cap: CatalogLane, t: Target, valid: () => boolean) {
    const previous = summaries.get(iKey(t));
    const receipt = previous && summaryTags.get(previous);
    const tag = receipt?.scope === tKey(t) ? receipt.tag : undefined;
    const raw = record(await cap.readSummary!(t, tag ? `/summaries?summaryTag=${tag}` : '/summaries'));
    if (!valid() || !readable(t)) return;
    if (raw.hostId !== t.hostId || (raw.hubId !== undefined && raw.hubId !== t.hubId)) throw new Error('Remote summary scope mismatch');
    if (raw.stale === true && !cap.archived && entries.some(e => e.online && e.project.hostId === t.hostId)) {
      throw new Error('Remote summary unavailable');
    }
    if (raw.unchanged === true) {
      if (previous && tag && raw.summaryTag === tag && raw.stale === false) return;
      throw new Error('Remote summary receipt mismatch');
    }
    const organization = raw.directories === undefined;
    const needIndex = Boolean(cap.readTaskIndex && !cap.archived && (organization || !Array.isArray(raw.pinnedSessionIds)));
    const needOrder = Boolean(organization && !cap.archived && raw.order === undefined);
    const needUnread = Boolean(!cap.archived && cap.readUnread && raw.unread === undefined);
    // Organization-only Hubs (or legacy Hubs missing live fields) need one per-Host
    // follow-up for live index/order/unread; aggregated Hubs answer in a single read.
    const [index, order, unread] = needIndex || needOrder || needUnread
      ? await Promise.all([
          needIndex ? cap.readTaskIndex!(t).then(record).catch(f => {
            if (denied(f) || isStaleHostError(f) || organization) throw f;
            return undefined;
          }) : undefined,
          needOrder ? cap.readPage(t, '/api/session-folders/order').then(parseSessionOrderSnapshot).catch(f => {
            if (denied(f) || isStaleHostError(f)) throw f;
            return undefined;
          }) : undefined,
          needUnread ? cap.readUnread!(t).then(record).catch(f => {
            if (denied(f) || isStaleHostError(f)) throw f;
            return undefined;
          }) : undefined,
        ])
      : [undefined, undefined, undefined];
    let payload = raw;
    if (index) {
      if (index.available !== true || !Array.isArray(index.directories)) throw new Error('Remote session index unavailable');
      payload = {
        ...raw,
        directories: index.directories,
        pinnedSessionIds: Array.isArray(index.pinnedSessionIds) ? index.pinnedSessionIds : raw.pinnedSessionIds,
      };
    } else if (organization) {
      payload = { ...raw, directories: [] };
    }
    if (unread && typeof unread.sessions === 'object' && unread.sessions && !Array.isArray(unread.sessions)) {
      payload = { ...payload, unread };
    }
    const s = parseRemoteHostSummaries(payload, t.hubId, t.hostId);
    if (!s.stale && !organization && !needIndex && !needUnread && typeof raw.summaryTag === 'string' && /^[a-f0-9]{32}$/.test(raw.summaryTag)) {
      summaryTags.set(s, { scope: tKey(t), tag: raw.summaryTag });
    }
    if (order) s.order = order;
    if (previous?.order && (!s.order || previous.order.revision > s.order.revision)) s.order = previous.order;
    if (organization && !index) organizationOnly.add(s);
    if (valid() && readable(t)) summaries.set(iKey(t), s);
  }
  function hasLiveSummaries() {
    return !lane?.readSummary || entries.every(e => !e.online || !e.target || summaries.get(iKey(e.target))?.stale === false);
  }
  function applyHydration(snapshot: RemoteProjectCatalogSnapshot, live: boolean) {
    if (snapshot.version !== 1 || !snapshot.hubId) return false;
    if (admitted || (!live && entries.length > 0)) return false;
    hubId = snapshot.hubId;
    supportsLayout = snapshot.supportsLayout === true;
    entries = [...snapshot.entries];
    layout = snapshot.layout ?? null;
    sortOrder = snapshot.sortOrder;
    since = typeof snapshot.since === 'number' && Number.isFinite(snapshot.since) && snapshot.since > 0 ? snapshot.since : Infinity;
    activityById = { ...snapshot.activityById };
    serverManaged = snapshot.serverManaged === true;
    summaries = new Map(snapshot.summaries);
    worktrees = new Map(snapshot.worktrees);
    if (snapshot.buckets?.length) buckets = new Map(snapshot.buckets);
    admitted = live;
    ready = true;
    observationHub = live && supportsLayout && entries.length ? hubId : undefined;
    return true;
  }
  function suspend() {
    cancelRetry();
    swr.suspend();
    lane = undefined;
    refreshing = queuedRefresh = false;
    staleRetries = 0;
    pending.clear();
    pendingActivity.clear();
  }
  function bind(next: CatalogLane | undefined) {
    cancelRetry();
    const previousScope = lastScope;
    swr.suspend(); lane = next; refreshing = queuedRefresh = false; staleRetries = 0; pending.clear(); pendingActivity.clear();
    if (next?.readTaskIndex) hasTaskIndex = true;
    let skipRefresh = false;
    const sameScope = Boolean(next && previousScope === (next.cacheKey ?? next));
    if (next && !sameScope) {
      lastScope = next.cacheKey ?? next; hubId = undefined; admitted = ready = supportsLayout = false; hasTaskIndex = Boolean(next.readTaskIndex); clearCatalog(); blocked.clear(); probed.clear();
      if (next.seed) applyHydration(next.seed.snapshot, next.seed.live);
    }
    if (next?.seed?.live && next.seed.fresh && admitted && hasLiveSummaries()) {
      swr.markFresh();
      skipRefresh = true;
    }
    if (!sameScope || !next) changed();
    if (next && !skipRefresh) void refresh(false);
  }
  function projectState(key: string) {
    const entry = entries.find(i => i.key === key), target = entry?.target, paths = entry && target ? dirsOf(entry, target) : [];
    const pages = target ? paths.map(d => pKey(target, d, lane?.archived)) : [], data = pages.map(p => buckets.get(p)), summary = target && summaries.get(iKey(target));
    const ownerCheck = target ? buildOwnerResolver(target) : null;
    const ownerMatchesDirectory = (dir: string, sessions: readonly { metadata?: unknown }[]) => {
      if (!entry || !ownerCheck) return false;
      if (ownerCheck.resolve(dir) === entry.project) return true;
      if (!ownerCheck.hasWorkspace || !entry.project.paths) return false;
      const wanted = entry.project.remoteProjectId;
      return sessions.some(s => readSessionWorkspaceId(s) === wanted);
    };
    const covered = new Map<string, RemoteHostSummaries['directories'][number]>();
    const indexedRows: RemoteSession[] = [];
    const activeRows: RemoteSession[] = [];
    const wantTasks = Boolean(entry && (lane?.readTaskIndex || hasTaskIndex) && summary);
    const pinned = wantTasks ? new Set(summary!.pinnedSessionIds) : undefined;
    if (summary && !lane?.archived) {
      for (const dirEntry of summary.directories) {
        if (dirEntry.lastSyncedAt > 0) covered.set(norm(dirEntry.directory), dirEntry);
        if (!dirEntry.sessions.length || !ownerMatchesDirectory(dirEntry.directory, dirEntry.sessions)) continue;
        const b = buckets.get(dKey(target!, dirEntry.directory));
        if (!(b && !b.failed && !b.cursor)) {
          indexedRows.push(...readRemoteSessionPage({ data: dirEntry.sessions }, dirEntry.directory).rows);
        }
        if (wantTasks) {
          const active = dirEntry.sessions.filter(s => {
            if (!s.time.settled || pinned!.has(s.id)) return true;
            const status = record(record(record(s.metadata).yuri).sessionStatus).type;
            return !summary.stale && (status === 'busy' || status === 'retry');
          });
          if (active.length) activeRows.push(...readRemoteSessionPage({ data: active }, dirEntry.directory).rows);
        }
      }
    } else if (wantTasks && summary) {
      for (const dirEntry of summary.directories) {
        if (!dirEntry.sessions.length || !ownerMatchesDirectory(dirEntry.directory, dirEntry.sessions)) continue;
        const active = dirEntry.sessions.filter(s => {
          if (!s.time.settled || pinned!.has(s.id)) return true;
          const status = record(record(record(s.metadata).yuri).sessionStatus).type;
          return !summary.stale && (status === 'busy' || status === 'retry');
        });
        if (active.length) activeRows.push(...readRemoteSessionPage({ data: active }, dirEntry.directory).rows);
      }
    }
    const moreDirectories = new Set(paths.filter((d, i) => data[i] ? !!data[i]!.cursor : covered.get(norm(d))?.hasMore === true));
    let taskRows: RemoteSession[] = [];
    if (wantTasks && entry && ownerCheck) {
      const pinnedFromBuckets = pinned!.size > 0
        ? data.flatMap(p => p?.rows ?? []).filter(r => !r.archived && pinned!.has(r.id))
        : [];
      taskRows = select(entry, [...activeRows, ...pinnedFromBuckets], ownerCheck.resolve);
    }
    return {
      rows: entry ? select(entry, [...data.flatMap(p => p?.rows ?? []), ...indexedRows], ownerCheck?.resolve) : [], taskRows, summary, paths, moreDirectories, hasMore: moreDirectories.size > 0,
      online: admitted && !!target && !!entry?.online && !blocked.has(tKey(target)), loading: (refreshing && data.some(p => !p)) || pages.some(k => pending.has(k)),
      complete: !!entry && !!target && roots(entry).every(r => worktrees.get(dKey(target, r))?.failed === false) && data.every((p, i) => p ? !p.failed && !p.cursor : !!covered.get(JSON.parse(pages[i]!)[1]) && !covered.get(JSON.parse(pages[i]!)[1])!.hasMore),
    };
  }
  return {
    bind, suspend, refresh, invalidate: () => { cancelRetry(); swr.invalidate(); if (refreshing) queuedRefresh = true; }, entries: () => entries, ready: () => ready, layout: () => layout, sortOrder: () => sortOrder, projectState,
    layoutHub: () => admitted && (supportsLayout || Number.isFinite(since)) && lane?.current() ? hubId : undefined, observationHub: () => lane?.current() ? observationHub : undefined,
    promote, activityAt, serverManagedOrder: () => serverManaged,
    acceptLayout(value: unknown, expectedHub: string, activity?: unknown) {
      const next = parseHubProjectLayout(value);
      if (next.hubId !== expectedHub || next.hubId !== hubId || !admitted || !lane?.current()) throw new Error('Remote project layout Hub mismatch');
      const prev = layout;
      if (activity !== undefined) acceptActivity(activity);
      const sameOrder = prev?.hubId === next.hubId && prev.order.length === next.order.length && prev.order.every((id, i) => id === next.order[i]);
      layoutRev++;
      layout = next;
      changed(sameOrder ? 'collapse' : 'catalog');
    },
    worktree(key: string, dir: string) {
      const r = activeEntry(key); if (!r) return;
      const member = norm(dir), members = roots(r.entry); if (members.some(p => norm(p) === member)) return;
      for (const root of members) { const inv = worktrees.get(dKey(r.target, root)), tree = !inv?.failed && inv?.trees.find(i => norm(i.directory) === member); if (tree) return tree; }
    },
    checkout(key: string, dir: string) {
      const entry = entries.find(i => i.key === key), target = entry?.target; if (!entry || !target) return;
      const member = norm(dir), members = roots(entry), linked = !members.some(p => norm(p) === member);
      for (const root of members) {
        const inv = worktrees.get(dKey(target, root));
        const tree = !inv?.failed && inv?.trees.find(i => norm(i.directory) === member);
        if (tree) return { ...tree, linked };
      }
    },
    searchProjects(value: string) {
      const term = value.trim();
      if (!term || !admitted || !lane?.current()) return [];
      const candidates = entries.flatMap(({ online, target, project, host, key }) => online && target && !blocked.has(tKey(target))
        ? [{ key, draft: remoteProjectDraft(project, target, host?.name ?? target.hostId) }] : []);
      return scoreByFuzzyQuery(candidates, term, ({ draft: d }) => [d.project.name, d.directory, ...(d.project.paths ?? []), d.hostLabel].join(' '),
        { limit: 7, threshold: 0.4 }).map(row => row.item);
    },
    async search(value: string, current = () => true) {
      const cap = lane, term = value.trim(); if (!cap?.current() || !term) return [];
      await refresh(false); const valid = () => cap === lane && cap.current() && admitted && current(); if (!valid()) return [];
      const targets = [...new Map(entries.filter(e => e.online && e.target && readable(e.target)).map(e => [tKey(e.target!), e.target!])).values()], results: Array<{ key: string; target: RemoteProjectSessionTarget; draft: RemoteProjectDraftTarget; hit?: SearchMessage }> = [];
      await runBatched(targets, valid, async t => {
        const owners = () => entries.filter(e => e.online && e.target && tKey(e.target) === tKey(t));
        const live = () => valid() && readable(t);
        const query = encodeURIComponent(term), titles = new Map<string, RemoteSession>(), messages: SearchMessage[] = [];
        const readDomain = async (body: boolean, directory?: string) => {
          const path = body ? `/api/yuri/content-search?q=${query}&limit=30` : `/api/session?parentID=null&limit=30&order=desc&search=${query}`;
          try {
            const raw = await cap.readPage(t, path + (directory ? `&directory=${encodeURIComponent(directory)}` : ''));
            if (!live()) return;
            if (body) {
              const hits = searchMessagesFrom(raw);
              messages.push(...hits);
              return hits.length >= 30;
            }
            const page = readRemoteSessionPage(raw, '');
            for (const row of page.rows) titles.set(row.id, row);
            return !!page.cursor || page.rows.length >= 30;
          } catch (f) { if (valid() && denied(f)) { revoke(t); changed(); } }
        };
        // Only a full host page can hide linked directories behind unrelated results.
        const [moreTitles, moreMessages] = await Promise.all([readDomain(false), readDomain(true)]);
        if (!live()) return;
        if (moreTitles || moreMessages) {
          const dirs = dedupePaths(owners().flatMap(e => dirsOf(e, t)));
          await runBatched(dirs, live, dir => Promise.all([moreTitles && readDomain(false, dir), moreMessages && readDomain(true, dir)]));
        }
        if (!live()) return;
        const resolve = buildOwnerResolver(t).resolve, byProject = new Map(owners().map(e => [e.project, e]));
        for (const { session, hit } of mergeSearchConversations([...titles.values()], messages)) {
          const project = resolve(session.directory, titles.get(session.id)?.workspaceId);
          const owner = project && byProject.get(project);
          if (!owner) continue;
          results.push({ key: owner.key, target: sessionTarget(owner, session), draft: remoteProjectDraft(owner.project, t, owner.host?.name ?? t.hostId, session.directory),
            hit: hit && norm(hit.directory) === norm(session.directory) ? hit : undefined });
        }
      });
      return valid() ? results.filter(({ target }) => readable(target)) : [];
    },
    draft: (key: string, dir?: string): RemoteProjectDraftTarget | undefined => { const r = activeEntry(key); return r && remoteProjectDraft(r.entry.project, r.target, r.entry.host?.name ?? r.entry.project.hostId, dir); },
    async more(key: string, scope?: string) {
      const cap = lane, entry = entries.find(i => i.key === key), target = entry?.target;
      if (!cap || !entry || !target || !entry.online || !admitted || refreshing) return;
      const scopeKey = scope === undefined ? undefined : norm(scope);
      for (const dir of dirsOf(entry, target)) {
        if (scopeKey !== undefined && norm(dir) !== scopeKey) continue;
        const page = buckets.get(pKey(target, dir, cap.archived)), indexed = !cap.archived && summaries.get(iKey(target))?.directories.some(r => r.hasMore && norm(r.directory) === norm(dir));
        if (page?.cursor || (!page && indexed)) await fetchDirectory(cap, target, dir, !!page);
      }
    },
    open: (key: string, row: RemoteSession, snap?: readonly RemoteSession[]): RemoteProjectSessionTarget | undefined => {
      const r = activeEntry(key), cur = r && (snap ?? projectState(key).rows).find(c => c.id === row.id && c.directory === row.directory && c.archived === row.archived);
      return cur ? sessionTarget(r.entry, cur) : undefined;
    },
    exportSnapshot(): RemoteProjectCatalogSnapshot | null {
      if (!admitted || !ready || !hubId) return null;
      return {
        version: 1,
        hubId,
        supportsLayout,
        entries: entries.slice(),
        layout,
        ...(sortOrder ? { sortOrder } : {}),
        since: Number.isFinite(since) ? since : 0,
        activityById: Object.fromEntries(
          Object.entries(activityById).filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1])),
        ),
        ...(serverManaged ? { serverManaged: true } : {}),
        summaries: [...summaries.entries()],
        worktrees: [...worktrees.entries()],
        buckets: [...buckets.entries()],
      };
    },
    hydrateSnapshot(snapshot: RemoteProjectCatalogSnapshot, options?: { live?: boolean; fresh?: boolean }): boolean {
      const live = options?.live === true;
      if (!applyHydration(snapshot, live)) return false;
      if (live && options?.fresh && hasLiveSummaries()) swr.markFresh();
      changed('catalog');
      return true;
    },
  };
}

type CatalogStorage = {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
};

export type CachedRemoteCatalogEntry = Readonly<{
  snapshot: RemoteProjectCatalogSnapshot;
  lease: string | null;
  updatedAt: number;
}>;

const REMOTE_CATALOG_STORAGE_PREFIX = 'nsh:remote-catalog:v1:';
const REMOTE_CATALOG_MAX_PERSIST_BYTES = 256 * 1024;
const REMOTE_CATALOG_FLUSH_DELAY_MS = 200;
export const REMOTE_CATALOG_PREWARM_FRESH_MS = 8_000;

export const remoteCatalogCacheScope = (
  connection: Readonly<{ id?: string; authorizationID?: string | null }> | null | undefined,
  archived = false,
): string | null =>
  !connection?.id ? null : JSON.stringify([connection.id, connection.authorizationID ?? null, archived ? 'archived' : 'active']);

function parseRemoteCatalogSnapshot(raw: string | null): RemoteProjectCatalogSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = record(JSON.parse(raw));
    if (parsed.version !== 1 || typeof parsed.hubId !== 'string' || !parsed.hubId || !Array.isArray(parsed.entries)) return null;
    const summaries = Array.isArray(parsed.summaries)
      ? (parsed.summaries as unknown[]).filter(
          (item): item is readonly [string, RemoteHostSummaries] =>
            Array.isArray(item) && item.length === 2 && typeof item[0] === 'string' && !!item[1] && typeof item[1] === 'object',
        )
      : [];
    const worktrees = Array.isArray(parsed.worktrees)
      ? (parsed.worktrees as unknown[]).filter(
          (item): item is readonly [string, { trees: RemoteWorktree[]; failed: boolean }] =>
            Array.isArray(item) && item.length === 2 && typeof item[0] === 'string' && !!item[1] && typeof item[1] === 'object',
        )
      : [];
    const rawActivity = record(parsed.activityById);
    const activityById: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawActivity)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) activityById[k] = v;
    }
    const sortOrder = ['manual', 'a-z', 'z-a', 'date-added', 'recent'].includes(String(parsed.sortOrder))
      ? (parsed.sortOrder as ProjectSortOrder)
      : undefined;
    return {
      version: 1,
      hubId: parsed.hubId,
      supportsLayout: parsed.supportsLayout === true,
      entries: parsed.entries as RemoteProjectEntry[],
      layout: parsed.layout && typeof parsed.layout === 'object' ? parseHubProjectLayout(parsed.layout) : null,
      ...(sortOrder ? { sortOrder } : {}),
      since: typeof parsed.since === 'number' && Number.isFinite(parsed.since) ? parsed.since : 0,
      activityById,
      ...(parsed.serverManaged === true ? { serverManaged: true } : {}),
      summaries,
      worktrees,
    };
  } catch {
    return null;
  }
}

function compactSnapshotForStorage(latest: RemoteProjectCatalogSnapshot): RemoteProjectCatalogSnapshot {
  const worktreeMap = new Map(latest.worktrees);
  const compactSummaries: Array<readonly [string, RemoteHostSummaries]> = [];
  for (const [hostKey, summary] of latest.summaries) {
    const hostEntries = latest.entries.filter(
      e => e.target && JSON.stringify([e.target.hubId, e.target.hostId, e.target.instanceId]) === hostKey,
    );
    const projects = hostEntries.map(e => e.project);
    const topology: RemoteWorktreeTopology = { projectDirectories: {}, staleProjectDirectories: [] };
    for (const e of hostEntries) {
      for (const r of roots(e)) {
        const w = worktreeMap.get(JSON.stringify([hostKey, norm(r)]));
        if (w) topology.projectDirectories[r] = w.trees.map(i => i.directory);
        if (w?.failed) topology.staleProjectDirectories.push(r);
      }
    }
    const resolve = createRemoteProjectOwnerResolver(projects, summary.hubId, summary.hostId, topology);
    const workspaceIds = new Set(projects.filter(p => Boolean(p.paths)).map(p => p.remoteProjectId));
    const directories = summary.directories.filter(dir => {
      if (resolve(dir.directory)) return true;
      if (workspaceIds.size === 0 || !dir.sessions.length) return false;
      return dir.sessions.some(s => {
        const ws = readSessionWorkspaceId(s);
        return Boolean(ws && workspaceIds.has(ws));
      });
    });
    const keptSessionIds = new Set<string>();
    for (const dir of directories) {
      for (const s of dir.sessions) keptSessionIds.add(s.id);
    }
    let unread = summary.unread;
    if (unread) {
      const filteredSessions: NonNullable<RemoteHostSummaries['unread']>['sessions'] = {};
      for (const [sid, info] of Object.entries(unread.sessions)) {
        if ((info.unreadCount > 0 || info.hasError) && (keptSessionIds.size === 0 || keptSessionIds.has(sid))) {
          filteredSessions[sid] = info;
        }
      }
      unread = { revision: unread.revision, sessions: filteredSessions };
    }
    compactSummaries.push([
      hostKey,
      {
        ...summary,
        directories,
        ...(unread ? { unread } : {}),
      },
    ]);
  }
  return {
    version: 1,
    hubId: latest.hubId,
    supportsLayout: latest.supportsLayout,
    entries: latest.entries,
    layout: latest.layout,
    ...(latest.sortOrder ? { sortOrder: latest.sortOrder } : {}),
    since: latest.since,
    activityById: latest.activityById,
    ...(latest.serverManaged ? { serverManaged: true } : {}),
    summaries: compactSummaries,
    worktrees: latest.worktrees,
  };
}

export function createRemoteProjectCatalogCache() {
  const memory = new Map<string, CachedRemoteCatalogEntry>();
  const flushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const hydrateFlights = new Map<string, Promise<CachedRemoteCatalogEntry | null>>();
  const listeners = new Map<string, Set<(entry: CachedRemoteCatalogEntry) => void>>();
  const persistedKeys = new Set<string>();
  const storageKey = (scopeKey: string) => `${REMOTE_CATALOG_STORAGE_PREFIX}${encodeURIComponent(scopeKey)}`;

  const cancelFlush = (scopeKey: string) => {
    const timer = flushTimers.get(scopeKey);
    if (timer) {
      clearTimeout(timer);
      flushTimers.delete(scopeKey);
    }
  };

  const notify = (scopeKey: string, entry: CachedRemoteCatalogEntry) => {
    const set = listeners.get(scopeKey);
    if (!set?.size) return;
    for (const fn of [...set]) {
      try { fn(entry); } catch { /* Isolate cache observers. */ }
    }
  };

  return {
    peek(scopeKey: string): CachedRemoteCatalogEntry | undefined {
      return memory.get(scopeKey);
    },
    subscribe(scopeKey: string, listener: (entry: CachedRemoteCatalogEntry) => void): () => void {
      let set = listeners.get(scopeKey);
      if (!set) {
        set = new Set();
        listeners.set(scopeKey, set);
      }
      set.add(listener);
      return () => {
        const cur = listeners.get(scopeKey);
        cur?.delete(listener);
        if (cur && cur.size === 0) listeners.delete(scopeKey);
      };
    },
    hydrateFromStorage(scopeKey: string, storage?: CatalogStorage): Promise<CachedRemoteCatalogEntry | null> {
      const mem = memory.get(scopeKey);
      if (mem) return Promise.resolve(mem);
      if (!storage || typeof storage.getItem !== 'function') return Promise.resolve(null);
      const existing = hydrateFlights.get(scopeKey);
      if (existing) return existing;
      let flight!: Promise<CachedRemoteCatalogEntry | null>;
      flight = (async () => {
        try {
          const raw = await storage.getItem(storageKey(scopeKey));
          const parsed = parseRemoteCatalogSnapshot(raw);
          if (!parsed) return null;
          persistedKeys.add(scopeKey);
          const cur = memory.get(scopeKey);
          if (cur) return cur;
          const entry: CachedRemoteCatalogEntry = { snapshot: parsed, lease: null, updatedAt: 0 };
          memory.set(scopeKey, entry);
          notify(scopeKey, entry);
          return entry;
        } catch {
          return null;
        } finally {
          if (hydrateFlights.get(scopeKey) === flight) hydrateFlights.delete(scopeKey);
        }
      })();
      hydrateFlights.set(scopeKey, flight);
      return flight;
    },
    write(
      scopeKey: string,
      snapshot: RemoteProjectCatalogSnapshot,
      options?: { lease?: string | null; storage?: CatalogStorage },
    ) {
      const entry: CachedRemoteCatalogEntry = {
        snapshot,
        lease: options?.lease ?? null,
        updatedAt: Date.now(),
      };
      memory.set(scopeKey, entry);
      if (memory.size > 8) {
        const oldest = memory.keys().next().value;
        if (oldest && oldest !== scopeKey) memory.delete(oldest);
      }
      notify(scopeKey, entry);
      const storage = options?.storage;
      if (!storage || typeof storage.setItem !== 'function') return;
      cancelFlush(scopeKey);
      const timer = setTimeout(() => {
        flushTimers.delete(scopeKey);
        const latest = memory.get(scopeKey)?.snapshot;
        if (!latest) return;
        // Persist compact summary view (without deep paginated buckets, unrelated dirs or zero-unread rows)
        // to stay fast on the main thread and well within Storage quota.
        const compact = compactSnapshotForStorage(latest);
        try {
          const encoded = JSON.stringify(compact);
          if (encoded.length * 2 > REMOTE_CATALOG_MAX_PERSIST_BYTES) return;
          persistedKeys.add(scopeKey);
          void storage.setItem(storageKey(scopeKey), encoded).catch(() => {});
        } catch {
          // Ignore unserializable or quota-exceeded snapshots.
        }
      }, REMOTE_CATALOG_FLUSH_DELAY_MS);
      flushTimers.set(scopeKey, timer);
    },
    clearMemory() {
      memory.clear();
      hydrateFlights.clear();
    },
    async retireAuthorization(connectionID: string, authorizationID: string, storage?: CatalogStorage) {
      const targets = new Set([
        JSON.stringify([connectionID, authorizationID, 'active']),
        JSON.stringify([connectionID, authorizationID, 'archived']),
        JSON.stringify([connectionID, null, 'active']),
        JSON.stringify([connectionID, null, 'archived']),
        JSON.stringify([connectionID, authorizationID]),
        JSON.stringify([connectionID, null]),
      ]);
      for (const k of [...memory.keys(), ...persistedKeys]) {
        try {
          const parsed = JSON.parse(k);
          if (Array.isArray(parsed) && parsed[0] === connectionID && (parsed[1] === authorizationID || parsed[1] === null)) {
            targets.add(k);
          }
        } catch {
          // Ignore non-tuple keys.
        }
      }
      for (const k of targets) {
        cancelFlush(k);
        memory.delete(k);
        hydrateFlights.delete(k);
        persistedKeys.delete(k);
        if (storage && typeof storage.removeItem === 'function') {
          await storage.removeItem(storageKey(k)).catch(() => {});
        }
      }
    },
    async clear(storage?: CatalogStorage) {
      for (const k of [...flushTimers.keys()]) cancelFlush(k);
      const keys = new Set([...memory.keys(), ...persistedKeys]);
      memory.clear();
      hydrateFlights.clear();
      persistedKeys.clear();
      if (storage && typeof storage.removeItem === 'function') {
        await Promise.all([...keys].map(k => storage.removeItem(storageKey(k)).catch(() => {})));
      }
    },
  };
}

export const remoteProjectCatalogCache = createRemoteProjectCatalogCache();

const prewarmFlights = new Map<string, Promise<void>>();

/**
 * Opportunistically pre-warms remote projects & summaries in parallel with local startup refresh,
 * writing the confirmed snapshot into `remoteProjectCatalogCache` (and compact Storage) so
 * ProjectsHome and SessionSwitcher present remote projects immediately without waiting for mount.
 */
export function prewarmRemoteProjectsCatalog(options: {
  scopeKey: string;
  lease: string;
  current: () => boolean;
  request: (path: string, method?: string, body?: unknown) => Promise<unknown>;
  remoteRequest: (target: Target, path: string, method?: string, body?: unknown) => Promise<unknown>;
  storage?: CatalogStorage;
  cache?: ReturnType<typeof createRemoteProjectCatalogCache>;
}): Promise<void> {
  const cache = options.cache ?? remoteProjectCatalogCache;
  const existing = cache.peek(options.scopeKey);
  if (existing && existing.lease === options.lease && Date.now() - existing.updatedAt < REMOTE_CATALOG_PREWARM_FRESH_MS) {
    return Promise.resolve();
  }
  const flightKey = `${options.scopeKey}\0${options.lease}`;
  const inFlight = prewarmFlights.get(flightKey);
  if (inFlight) return inFlight;

  let flight!: Promise<void>;
  flight = (async () => {
    const catalog = createRemoteProjectCatalog(() => {});
    try {
      catalog.bind({
        cacheKey: flightKey,
        archived: false,
        current: options.current,
        readCatalog: () => options.request('/api/hosts'),
        connectHost: hostId => options.request(`/api/hosts/${encodeURIComponent(hostId)}/connect`, 'POST'),
        readLayout: () => options.request('/api/config/settings'),
        readPage: (t, p) => options.remoteRequest(t, p),
        readSummary: t => options.remoteRequest(t, '/summaries'),
        readTaskIndex: t => options.remoteRequest(t, '/api/yuri/session-index'),
        readUnread: t => options.remoteRequest(t, '/api/yuri/session-unread'),
      });
      await catalog.refresh(false);
      if (!options.current()) return;
      const snap = catalog.exportSnapshot();
      if (snap) {
        cache.write(options.scopeKey, snap, { lease: options.lease, storage: options.storage });
      }
    } catch {
      // Prewarm is purely opportunistic; active views handle authoritative error states.
    } finally {
      catalog.bind(undefined);
      if (prewarmFlights.get(flightKey) === flight) prewarmFlights.delete(flightKey);
    }
  })();
  prewarmFlights.set(flightKey, flight);
  return flight;
}
