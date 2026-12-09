/** Pure deferred-delete journal. The caller supplies the captured Host boundary. */
import { errMsg } from './model';

const PROJECTS_DELETE_UNDO_MS = 10_000;
export type DeleteSession = { id: string; parentID?: string; directory: string; title: string };
export type DeleteBatch<T> = { id: string; rows: T[]; phase: 'undo' | 'committing' | 'failed'; error: string };

export function createProjectsDeletes<T extends DeleteSession>(deps: { current: () => boolean; remove: (row: T) => Promise<void>; committed: (rows: T[]) => void }) {
  let sequence = 0, batches: DeleteBatch<T>[] = [];
  const deleted = new Set<string>(), listeners = new Set<() => void>(), timers = new Map<string, ReturnType<typeof setTimeout>>();
  const publish = () => listeners.forEach(fn => fn());
  const setBatches = (next: DeleteBatch<T>[]) => { batches = next; publish(); };
  const clearTimer = (id: string) => { clearTimeout(timers.get(id)); timers.delete(id); };
  const cancelStale = () => { timers.forEach(clearTimeout); timers.clear(); setBatches([]); };

  async function commit(id: string) {
    if (!deps.current()) return cancelStale();
    const batch = batches.find(i => i.id === id); if (!batch || batch.phase === 'committing') return;
    clearTimer(id); setBatches(batches.map(i => i.id === id ? { ...batch, phase: 'committing', error: '' } : i));
    const byID = new Map(batch.rows.map(r => [r.id, r])), failed = new Set<string>(), blocked = new Set<string>(), committed: T[] = [];
    const depth = (r: T) => { let n = 0, p = r.parentID; const seen = new Set([r.id]); while (p && byID.has(p) && !seen.has(p)) { seen.add(p); n++; p = byID.get(p)?.parentID; } return n; };
    let error = '';
    for (const row of [...batch.rows].sort((a, b) => depth(b) - depth(a))) {
      if (!deps.current()) return cancelStale();
      if (blocked.has(row.id)) { failed.add(row.id); continue; }
      try { await deps.remove(row); if (!deps.current()) return cancelStale(); deleted.add(row.id); committed.push(row); }
      catch (f) {
        failed.add(row.id); error ||= errMsg(f);
        for (let p = row.parentID; p && byID.has(p) && !blocked.has(p); p = byID.get(p)?.parentID) blocked.add(p);
      }
    }
    if (!deps.current()) return cancelStale();
    if (committed.length) deps.committed(committed);
    const remaining = batch.rows.filter(r => failed.has(r.id));
    setBatches(remaining.length ? batches.map(i => i.id === id ? { ...batch, rows: remaining, phase: 'failed', error } : i) : batches.filter(i => i.id !== id));
  }
  return {
    cancelStale, batches: () => batches,
    schedule(rows: T[]) {
      if (!deps.current() || !rows.length || rows.some(r => deleted.has(r.id) || batches.some(b => b.rows.some(i => i.id === r.id)))) return null;
      const batch: DeleteBatch<T> = { id: `projects-delete-${++sequence}`, rows: [...rows], phase: 'undo', error: '' };
      timers.set(batch.id, setTimeout(() => { timers.delete(batch.id); void commit(batch.id); }, PROJECTS_DELETE_UNDO_MS));
      setBatches([...batches, batch]); return batch.id;
    },
    undo(id: string) {
      if (!deps.current()) { cancelStale(); return false; }
      if (batches.find(b => b.id === id)?.phase !== 'undo') return false;
      clearTimer(id); setBatches(batches.filter(i => i.id !== id)); return true;
    },
    retry: (id: string) => batches.find(b => b.id === id)?.phase === 'failed' ? commit(id) : Promise.resolve(),
    hiddenIDs: () => new Set([...deleted, ...batches.filter(b => b.phase !== 'failed').flatMap(b => b.rows.map(r => r.id))]),
    observe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
  };
}
