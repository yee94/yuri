import { normalizePath } from '../ui/src/lib/pathNormalization';
import { record, sessionsFrom, text, type Session } from './model';

export type SessionCatalogIssues = Readonly<{ failedDirectories: readonly string[]; pendingDirectories: readonly string[] }>;

/**
 * Optimistically moves a session to `targetDirectory` in the client catalog and strips
 * stale worktree metadata that still points at the old path. Returns the same array
 * reference when no change is needed.
 */
export function applySessionMove(
  sessions: readonly Session[],
  sessionID: string,
  targetDirectory: string,
  options?: { projectID?: string },
): readonly Session[] {
  const nextDir = normalizePath(targetDirectory);
  if (!sessionID || !nextDir) return sessions;
  let changed = false;
  const next = sessions.map(session => {
    if (session.id !== sessionID) return session;
    const prevDir = normalizePath(session.directory);
    const nextProjectID = options?.projectID?.trim() || session.projectID;
    const meta = record(session.metadata);
    const yuri = record(meta.yuri);
    const wt = record(yuri.worktree);
    const wtPath = normalizePath(text(wt.path));
    const dropStaleWorktree = Boolean(wtPath && wtPath !== nextDir);
    if (prevDir === nextDir && nextProjectID === session.projectID && !dropStaleWorktree) return session;
    changed = true;
    let nextMetadata = session.metadata;
    if (dropStaleWorktree && session.metadata) {
      const nextYuri = { ...yuri };
      delete nextYuri.worktree;
      nextMetadata = { ...meta, yuri: nextYuri };
    }
    return {
      ...session,
      directory: nextDir,
      ...(nextProjectID ? { projectID: nextProjectID } : {}),
      ...(nextMetadata !== session.metadata ? { metadata: nextMetadata } : {}),
    };
  });
  return changed ? next : sessions;
}

/** Display adoption is per directory. A partial display never grants whole-catalog authority. */
export function sessionCatalogFrom(payload: unknown, previous: readonly Session[]) {
  const raw = record(payload), sync = record(raw.sync);
  if (raw.available !== true || !Array.isArray(raw.directories)) throw new Error('Session index unavailable');
  const paths = (key: string) => {
    const v = sync[key];
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some(p => typeof p !== 'string' || !normalizePath(p))) throw new Error('Invalid session index sync state');
    return v.map(p => normalizePath(p)!);
  };
  const failed = new Set(paths('failedDirectories')), pending = new Set(paths('pendingDirectories')), completed = new Set(paths('completedDirectories'));
  const incomplete = raw.partial === true || raw.complete === false || sync.active === true || (typeof sync.completed === 'number' && typeof sync.total === 'number' && sync.completed < sync.total);
  const grouped = new Map<string, Session[]>();
  for (const row of previous) { const p = normalizePath(row.directory); if (p) (grouped.get(p) ?? grouped.set(p, []).get(p)!).push(row); }
  const seen = new Set<string>();
  const parsedEntries: Array<{ path: string; entry: ReturnType<typeof record>; rows: Session[] }> = [];
  // Track the freshest directory claiming each session ID in this payload so moved sessions
  // are evicted from stale `prior` buckets in other directories (partial/hasMore/omitted).
  const authoritativeDirById = new Map<string, { path: string; updated: number }>();
  for (const item of raw.directories) {
    const entry = record(item), path = normalizePath(text(entry.directory));
    if (!path || seen.has(path)) throw new Error('Invalid session index directory');
    seen.add(path);
    if (!Array.isArray(entry.sessions) || entry.sessions.some(row => !text(record(row).id))) { failed.add(path); continue; }
    const rows = sessionsFrom({ available: true, directories: [{ ...entry, directory: path }] });
    parsedEntries.push({ path, entry, rows });
    for (const r of rows) {
      const prevOwner = authoritativeDirById.get(r.id);
      if (!prevOwner || r.updated >= prevOwner.updated) authoritativeDirById.set(r.id, { path, updated: r.updated });
    }
  }
  const ownedElsewhere = (id: string, path: string) => {
    const owner = authoritativeDirById.get(id);
    return Boolean(owner && owner.path !== path);
  };
  const next = new Map<string, Session[]>();
  for (const { path, entry, rows } of parsedEntries) {
    const prior = (grouped.get(path) ?? []).filter(r => !ownedElsewhere(r.id, path));
    const filteredRows = rows.filter(r => !ownedElsewhere(r.id, path));
    const known = !failed.has(path) && !pending.has(path) && (!incomplete || completed.has(path));
    if (!known) {
      // Failed/pending index entries may seed a cold display, never erase a prior successful read.
      const retained = new Map(prior.map(r => [r.id, r]));
      for (const r of filteredRows) { const old = retained.get(r.id); if (!old || r.updated >= old.updated) retained.set(r.id, r); }
      next.set(path, [...retained.values()]);
    } else {
      const boundary = filteredRows.length ? Math.min(...filteredRows.map(r => r.updated)) : 0, ids = new Set(filteredRows.map(r => r.id));
      next.set(path, [...filteredRows, ...(entry.hasMore === true ? prior.filter(r => !ids.has(r.id) && (!filteredRows.length || r.updated < boundary)) : [])]);
    }
  }
  const complete = !incomplete && !failed.size && !pending.size;
  for (const [p, rows] of grouped) {
    if (!next.has(p) && (!complete || failed.has(p) || pending.has(p))) {
      next.set(p, rows.filter(r => !ownedElsewhere(r.id, p)));
    }
  }
  return { sessions: [...next.values()].flat().sort((a, b) => b.updated - a.updated), complete, issues: complete ? undefined : { failedDirectories: [...failed], pendingDirectories: [...pending] } as SessionCatalogIssues };
}
