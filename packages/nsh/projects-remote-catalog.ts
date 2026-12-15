import { normalizeDirectoryKey as norm } from '../ui/src/lib/pathNormalization';
import { parseRemoteHostSummaries, resolveRemoteProjectOwner, type RemoteHostSummaries, type RemoteWorktreeTopology } from '../ui/src/lib/remote-projects/summaries';
import { parseHostCatalog, parseRemoteHost, type HostCatalog, type RemoteHost, type RemoteProject } from '../ui/src/lib/remote-projects/types';
import { readSessionWorkspaceId } from '../ui/src/lib/workspacePaths';
import { parseHubProjectLayout, type HubProjectLayout } from '../ui/src/queries/hubProjectLayout';
import type { ProjectSortOrder } from '../ui/src/lib/projectOrder';
import { nameOf, record, text, type RemoteProjectDraftTarget, type Row } from './model';
import { createReadSWR } from './read-swr';
import { parseSessionOrderSnapshot } from './session-order';
import type { RemoteRuntimeTarget } from './runtime-scope';

type Target = RemoteRuntimeTarget & Readonly<{ scopeGeneration?: string }>;
export type { RemoteProjectDraftTarget };
export type RemoteProjectSessionTarget = Target & Readonly<{ projectId: string; remoteProjectId: string; projectDirectory: string; projectPaths: readonly string[]; sessionId: string; directory: string; title: string; updated?: number }>;
export type RemoteProjectEntry = { project: RemoteProject; host?: RemoteHost; target?: Target; online: boolean; key: string };
type RemoteSession = { id: string; title: string; directory: string; updated: number; activity: number; created: number; workspaceId: string | null; archived: boolean; archivedAt: number; hasChildren?: boolean; branch?: string; model?: { providerID: string; id: string; variant?: string }; metadata?: Row };
type DirectoryPage = { rows: RemoteSession[]; cursor: string | null };
type RemoteWorktree = { projectDirectory: string; directory: string; path: string; branch: string };
type Bucket = DirectoryPage & { pages: number; failed: boolean };
type CatalogLane = { cacheKey?: string; current: () => boolean; readCatalog: () => Promise<unknown>; readPage: (t: Target, path: string) => Promise<unknown>; readSummary?: (t: Target) => Promise<unknown>; readTaskIndex?: (t: Target) => Promise<unknown>; readUnread?: (t: Target) => Promise<unknown>; connectHost?: (hostId: string) => Promise<unknown>; readLayout?: () => Promise<unknown>; promote?: (activity: Record<string, number>) => Promise<unknown>; archived?: boolean };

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
  project: { id: project.remoteProjectId, name: project.label || nameOf(project.path.replace(/\\/g, '/')), path: project.path, ...(project.paths ? { paths: [...project.paths] } : {}), ...(project.icon ? { icon: project.icon } : {}), ...(project.color ? { color: project.color } : {}) },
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
    if (!path || text(r.parentID).trim() !== parentId || (Number(time.archived) > 0) !== archived || title === 'smartfetch-secondary' || /^\[(Scheduled|Assistant|yuri-llm)\]/.test(title) || text(record(yuri.worker).parentSessionID).trim()
      || (record(yuri.assigned).from !== 'contact' && [record(yuri.assistant).assistantID, record(yuri.scheduledTask).taskID, record(yuri.smallModel).purpose, record(yuri.llm).purpose].some(f => text(f).trim()))) return [];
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
    const rawMetadata = r.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata) ? (r.metadata as Row) : undefined;
    return [{ id, title, directory: path, updated, activity: Number(record(yuri.titleRefresh).activityUpdatedAt) || updated, created: Number(time.created) || 0, workspaceId: readSessionWorkspaceId(r), archived, archivedAt: Number(time.archived) || 0, hasChildren: typeof r.hasChildren === 'boolean' ? r.hasChildren : undefined, ...(branch ? { branch } : {}), ...(model ? { model } : {}), ...(rawMetadata ? { metadata: rawMetadata } : {}) }];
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
  let supportsLayout = false, admitted = false, refreshing = false, queuedRefresh = false, ready = false;
  let since = Infinity, activityById: Row = {};
  const pendingActivity = new Map<string, number>();
  function acceptActivity(value: unknown) {
    const activity = record(value);
    since = typeof activity.since === 'number' ? activity.since : Infinity;
    activityById = record(activity.byId);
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
  let staleRetries = 0;
  const organizationOnly = new WeakSet<RemoteHostSummaries>();
  const swr = createReadSWR(() => lane?.cacheKey === undefined ? lane : JSON.stringify([lane.cacheKey, !!lane.archived]));

  const tKey = (t: Target) => JSON.stringify([t.hubId, t.hostId, t.instanceId, t.scopeGeneration]);
  const iKey = (t: Target) => JSON.stringify([t.hubId, t.hostId, t.instanceId]);
  const dKey = (t: Target, dir: string) => JSON.stringify([iKey(t), norm(dir)]);
  const pKey = (t: Target, dir: string, arch?: boolean) => arch ? JSON.stringify([iKey(t), norm(dir), 'archived']) : dKey(t, dir);
  const readable = (t: Target) => !blocked.has(tKey(t)) && entries.some(e => canRead(e) && e.target && tKey(e.target) === tKey(t));
  const dirsOf = (e: RemoteProjectEntry, t: Target) => dedupePaths([...roots(e), ...roots(e).flatMap(r => worktrees.get(dKey(t, r))?.trees.map(w => w.directory) ?? [])]);
  const activeEntry = (key: string) => { const e = entries.find(i => i.key === key), t = e?.target; return admitted && lane?.current() && e?.online && t && readable(t) ? { entry: e, target: t } : undefined; };
  const clearCatalog = () => { entries = []; observationHub = undefined; layout = null; sortOrder = undefined; acceptActivity(null); buckets.clear(); worktrees.clear(); summaries.clear(); };
  const sessionTarget = (e: RemoteProjectEntry, r: RemoteSession): RemoteProjectSessionTarget => ({ ...e.target!, projectId: e.project.id, remoteProjectId: e.project.remoteProjectId, projectDirectory: e.project.path, projectPaths: roots(e), sessionId: r.id, directory: r.directory, title: r.title, updated: r.updated });
  const revoke = (t: Target) => { const id = iKey(t); blocked.add(tKey(t)); summaries.delete(id); for (const m of [buckets, worktrees]) for (const k of m.keys()) if (JSON.parse(k)[0] === id) m.delete(k); };
  const usableEntries = () => entries.filter((e): e is RemoteProjectEntry & { target: Target } => !!e.target && e.host?.state !== 'unauthorized' && e.project.remoteState !== 'remote-removed');

  function select(owner: RemoteProjectEntry, rows: RemoteSession[]) {
    const t = owner.target; if (!t) return [];
    const scoped = entries.filter(e => e.target && iKey(e.target) === iKey(t)), projects = scoped.map(e => e.project);
    const topology: RemoteWorktreeTopology = { projectDirectories: {}, staleProjectDirectories: [] }, bySession = new Map<string, RemoteSession>();
    for (const r of new Set(scoped.flatMap(roots))) { const w = worktrees.get(dKey(t, r)); if (w) topology.projectDirectories[r] = w.trees.map(i => i.directory); if (w?.failed) topology.staleProjectDirectories.push(r); }
    const rowRank = (r: RemoteSession) => r.activity || r.updated;
    for (const row of rows) {
      if (resolveRemoteProjectOwner(projects, t.hubId, t.hostId, row.directory, topology, row.workspaceId) !== owner.project) continue;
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
        const res = await cap.readPage(t, `/api/session?directory=${encodeURIComponent(dir)}&parentID=null&limit=20&order=desc${cap.archived ? '&archived=true' : ''}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        if (!valid()) return;
        const page = readRemoteSessionPage(res, dir, cap.archived);
        rows.push(...page.rows); pages++; cursor = cursor === page.cursor ? null : page.cursor; if (!cursor) break;
      }
      if (valid()) buckets.set(key, { rows, cursor, pages, failed: false });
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
  const refresh = (force = true) => lane?.current() ? swr.load(ticket => read(lane!, ticket), force) : Promise.resolve();
  async function read(cap: CatalogLane, ticket: () => boolean) {
    const valid = () => ticket() && cap === lane && cap.current(); if (!valid()) return false;
    const hadEntries = entries.length > 0;
    refreshing = true;
    try {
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
      if (cap.readSummary) await runBatched(hostsToRead, valid, async t => {
        try {
          const raw = record(await cap.readSummary!(t));
          if (!valid() || !readable(t) || raw.hostId !== t.hostId || (raw.hubId !== undefined && raw.hubId !== t.hubId)) return;
          const organization = raw.directories === undefined;
          const previous = summaries.get(iKey(t));
          // Organization-only Hubs may hold a migrated order or stale snapshot. Read the target's
          // live index, unread, and order once per Host, shared by all of its project cards.
          const [index, order, unread] = await Promise.all([
            cap.readTaskIndex && !cap.archived
              ? cap.readTaskIndex(t).then(record).catch(f => {
                  if (denied(f) || isStaleHostError(f)) throw f;
                  if (organization) throw f;
                  return undefined;
                })
              : undefined,
            organization && !cap.archived ? cap.readPage(t, '/api/session-folders/order').then(parseSessionOrderSnapshot).catch(f => {
              if (denied(f) || isStaleHostError(f)) throw f;
              return undefined;
            }) : undefined,
            !cap.archived && cap.readUnread && raw.unread === undefined ? cap.readUnread(t).then(record).catch(f => {
              if (denied(f) || isStaleHostError(f)) throw f;
              return undefined;
            }) : undefined,
          ]);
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
          if (order) s.order = order;
          if (previous?.order && (!s.order || previous.order.revision > s.order.revision)) s.order = previous.order;
          if (organization) organizationOnly.add(s);
          if (valid() && readable(t)) summaries.set(iKey(t), s);
        }
        catch (f) {
          if (valid()) {
            if (isStaleHostError(f)) {
              if (staleRetries < 2) { staleRetries++; queuedRefresh = true; }
            } else if (denied(f)) revoke(t);
          }
        }
      });
      await runBatched(rootsToRead, valid, ({ target, directory }) => fetchWorktrees(cap, target, directory));
      if (!valid()) return false;
      const planned = new Map<string, { target: Target; directory: string }>(), retained = new Set<string>();
      for (const e of usableEntries()) for (const directory of dirsOf(e, e.target)) {
        retained.add(pKey(e.target, directory)); retained.add(pKey(e.target, directory, true));
        if (canRead(e)) planned.set(pKey(e.target, directory, cap.archived), { target: e.target, directory });
      }
      buckets = retainKeys(buckets, retained);
      const reads = [...planned.values()].filter(({ target, directory }) => {
        const summary = summaries.get(iKey(target));
        return cap.archived || buckets.has(dKey(target, directory)) || !summary || organizationOnly.has(summary)
          || !summary.directories.some(r => r.lastSyncedAt > 0 && norm(r.directory) === norm(directory));
      });
      await runBatched(reads, valid, ({ target, directory }) => fetchDirectory(cap, target, directory, false, true));
      if (idleProbes.size && valid()) { idleProbes.forEach(id => probed.add(id)); queuedRefresh = true; }
      const complete = valid() && (!cap.readLayout || !!sv) && rootsToRead.every(({ target, directory }) => worktrees.get(dKey(target, directory))?.failed === false) && reads.every(({ target, directory }) => buckets.get(pKey(target, directory, cap.archived))?.failed === false);
      if (complete && !queuedRefresh) staleRetries = 0;
      return complete;
    } catch (f) { if (valid()) { admitted = false; ready = true; if (denied(f)) clearCatalog(); } return false; }
    finally { if (valid()) { refreshing = false; changed(); if (queuedRefresh) { queuedRefresh = false; swr.invalidate(); void refresh(false); } } }
  }
  function bind(next: CatalogLane | undefined) {
    swr.suspend(); lane = next; refreshing = queuedRefresh = false; staleRetries = 0; pending.clear(); pendingActivity.clear();
    if (next && lastScope !== (next.cacheKey ?? next)) { lastScope = next.cacheKey ?? next; hubId = undefined; admitted = ready = supportsLayout = false; clearCatalog(); blocked.clear(); probed.clear(); }
    changed(); if (next) void refresh(false);
  }
  function projectState(key: string) {
    const entry = entries.find(i => i.key === key), target = entry?.target, paths = entry && target ? dirsOf(entry, target) : [];
    const pages = target ? paths.map(d => pKey(target, d, lane?.archived)) : [], data = pages.map(p => buckets.get(p)), summary = target && summaries.get(iKey(target));
    const covered = new Map(summary && !lane?.archived ? summary.directories.filter(r => r.lastSyncedAt > 0).map(r => [norm(r.directory), r]) : []);
    const indexedRows = summary && !lane?.archived ? summary.directories.flatMap(({ directory, sessions }) => { const b = buckets.get(dKey(target!, directory)); return b && !b.failed && !b.cursor ? [] : readRemoteSessionPage({ data: sessions }, directory).rows; }) : [];
    const moreDirectories = new Set(paths.filter((d, i) => data[i] ? !!data[i]!.cursor : covered.get(norm(d))?.hasMore === true));
    let taskRows: RemoteSession[] = [];
    if (entry && lane?.readTaskIndex && summary) {
      const pinned = new Set(summary.pinnedSessionIds);
      const activeRows = summary.directories.flatMap(({ directory, sessions }) => {
        const active = sessions.filter(s => {
          if (!s.time.settled || pinned.has(s.id)) return true;
          const status = record(record(record(s.metadata).yuri).sessionStatus).type;
          return !summary.stale && (status === 'busy' || status === 'retry');
        });
        return readRemoteSessionPage({ data: active }, directory).rows;
      });
      const pinnedFromBuckets = pinned.size > 0
        ? data.flatMap(p => p?.rows ?? []).filter(r => !r.archived && pinned.has(r.id))
        : [];
      taskRows = select(entry, [...activeRows, ...pinnedFromBuckets]);
    }
    return {
      rows: entry ? select(entry, [...data.flatMap(p => p?.rows ?? []), ...indexedRows]) : [], taskRows, summary, paths, moreDirectories, hasMore: moreDirectories.size > 0,
      online: admitted && !!target && !!entry?.online && !blocked.has(tKey(target)), loading: (refreshing && data.some(p => !p)) || pages.some(k => pending.has(k)),
      complete: !!entry && !!target && roots(entry).every(r => worktrees.get(dKey(target, r))?.failed === false) && data.every((p, i) => p ? !p.failed && !p.cursor : !!covered.get(JSON.parse(pages[i]!)[1]) && !covered.get(JSON.parse(pages[i]!)[1])!.hasMore),
    };
  }
  return {
    bind, refresh, invalidate: () => { swr.invalidate(); if (refreshing) queuedRefresh = true; }, entries: () => entries, ready: () => ready, layout: () => layout, sortOrder: () => sortOrder, projectState,
    layoutHub: () => admitted && (supportsLayout || Number.isFinite(since)) && lane?.current() ? hubId : undefined, observationHub: () => lane?.current() ? observationHub : undefined,
    promote, activityAt,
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
    async search(value: string) {
      const cap = lane, term = value.trim(); if (!cap?.current() || !term) return [];
      await refresh(false); const valid = () => cap === lane && cap.current() && admitted; if (!valid()) return [];
      const targets = [...new Map(entries.filter(e => e.online && e.target && readable(e.target)).map(e => [tKey(e.target!), e.target!])).values()], results: Array<{ target: RemoteProjectSessionTarget; draft: RemoteProjectDraftTarget }> = [];
      await runBatched(targets, valid, async t => {
        try {
          const res = await cap.readPage(t, `/api/session?parentID=null&limit=30&order=desc&search=${encodeURIComponent(term)}`); if (!valid() || !readable(t)) return;
          const { rows } = readRemoteSessionPage(res, '');
          for (const owner of entries) if (owner.online && owner.target && tKey(owner.target) === tKey(t))
            for (const row of select(owner, rows)) results.push({ target: sessionTarget(owner, row), draft: remoteProjectDraft(owner.project, t, owner.host?.name ?? t.hostId, row.directory) });
        } catch (f) { if (valid() && denied(f)) { revoke(t); changed(); } }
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
  };
}
