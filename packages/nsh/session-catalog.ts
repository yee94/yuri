import { normalizePath } from '../ui/src/lib/pathNormalization';
import { record, sessionsFrom, text, type Session } from './model';

export type SessionCatalogIssues = Readonly<{ failedDirectories: readonly string[]; pendingDirectories: readonly string[] }>;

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
  const next = new Map<string, Session[]>(), seen = new Set<string>();
  for (const item of raw.directories) {
    const entry = record(item), path = normalizePath(text(entry.directory));
    if (!path || seen.has(path)) throw new Error('Invalid session index directory');
    seen.add(path);
    if (!Array.isArray(entry.sessions) || entry.sessions.some(row => !text(record(row).id))) { failed.add(path); continue; }
    const rows = sessionsFrom({ available: true, directories: [{ ...entry, directory: path }] }), prior = grouped.get(path) ?? [];
    const known = !failed.has(path) && !pending.has(path) && (!incomplete || completed.has(path));
    if (!known) {
      // Failed/pending index entries may seed a cold display, never erase a prior successful read.
      const retained = new Map(prior.map(r => [r.id, r]));
      for (const r of rows) { const old = retained.get(r.id); if (!old || r.updated >= old.updated) retained.set(r.id, r); }
      next.set(path, [...retained.values()]);
    } else {
      const boundary = rows.length ? Math.min(...rows.map(r => r.updated)) : 0, ids = new Set(rows.map(r => r.id));
      next.set(path, [...rows, ...(entry.hasMore === true ? prior.filter(r => !ids.has(r.id) && (!rows.length || r.updated < boundary)) : [])]);
    }
  }
  const complete = !incomplete && !failed.size && !pending.size;
  for (const [p, rows] of grouped) if (!next.has(p) && (!complete || failed.has(p) || pending.has(p))) next.set(p, rows);
  return { sessions: [...next.values()].flat().sort((a, b) => b.updated - a.updated), complete, issues: complete ? undefined : { failedDirectories: [...failed], pendingDirectories: [...pending] } as SessionCatalogIssues };
}
