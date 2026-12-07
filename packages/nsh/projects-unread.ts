import { record } from './model';

const endpoint = '/api/yuri/session-unread', bridgeMs = 15_000, isRev = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
type UnreadSnapshot = { revision: number; sessions: ReadonlyMap<string, { unreadCount: number; manual: boolean; revision: number }> };

function snapshotFrom(value: unknown): UnreadSnapshot {
  const { revision: watermark, sessions } = record(value);
  if (!isRev(watermark) || !sessions || typeof sessions !== 'object' || Array.isArray(sessions)) throw new Error('Invalid session unread snapshot');
  const rows = new Map<string, { unreadCount: number; manual: boolean; revision: number }>();
  for (const [id, entry] of Object.entries(sessions)) {
    const { directory, unreadCount, manual, hasError, revision } = record(entry);
    if (typeof directory !== 'string' || typeof manual !== 'boolean' || typeof hasError !== 'boolean' || !isRev(unreadCount) || !isRev(revision) || revision > watermark) throw new Error('Invalid session unread row');
    rows.set(id, { unreadCount, manual, revision });
  }
  return { revision: watermark, sessions: rows };
}

/** One foreground Host lease, using the same revisioned unread resource as WebView. */
export function createProjectsUnread(input: { request: (path: string, method?: string, body?: unknown) => Promise<unknown>; current: () => boolean; viewed: () => string | null; publish: (counts: Readonly<Record<string, number>>) => void; onWriteFailure?: (error: unknown) => void }) {
  let snapshot: UnreadSnapshot | undefined, legacy = false, disposed = false, pendingOpen: string | null = null, counts: Readonly<Record<string, number>> = {}, flight: Promise<void> | undefined, refreshAgain = false;
  let expiry: ReturnType<typeof setTimeout> | undefined, retry: ReturnType<typeof setTimeout> | undefined;
  const bridge = new Map<string, { count: number; revision: number; expiresAt: number }>(), clearing = new Map<string, number>(), writes = new Map<string, Promise<void>>();
  const current = () => !disposed && input.current(), count = (id: string) => { const r = snapshot?.sessions.get(id); return Math.max(r && clearing.get(id) !== r.revision ? r.unreadCount : 0, bridge.get(id)?.count ?? 0); };
  const project = () => { const next = Object.fromEntries([...new Set([...(snapshot?.sessions.keys() ?? []), ...bridge.keys()])].map(id => [id, count(id)] as const).filter(([, v]) => v > 0)); if (Object.keys(next).length !== Object.keys(counts).length || Object.entries(next).some(([id, v]) => counts[id] !== v)) input.publish(counts = next); };
  const projectSession = (id: string) => { const next = count(id); if ((counts[id] ?? 0) === next) return; const p = { ...counts, [id]: next }; if (!next) delete p[id]; input.publish(counts = p); };
  function updateBridge() {
    clearTimeout(expiry); expiry = undefined; if (legacy || disposed) return;
    const now = Date.now(); let nextExpiry = Infinity;
    for (const [id, e] of bridge) if (e.expiresAt <= now || (snapshot?.sessions.get(id)?.revision ?? 0) > e.revision) bridge.delete(id); else nextExpiry = Math.min(nextExpiry, e.expiresAt);
    if (Number.isFinite(nextExpiry)) expiry = setTimeout(() => { expiry = undefined; if (current()) { updateBridge(); project(); } }, nextExpiry - now);
  }
  function adopt(next: UnreadSnapshot) {
    if (!current() || (snapshot && next.revision < snapshot.revision)) return;
    snapshot = next; legacy = false; updateBridge();
    for (const [id, ver] of clearing) if (next.sessions.get(id)?.revision !== ver) clearing.delete(id);
    const viewed = input.viewed(), viewedRow = viewed ? next.sessions.get(viewed) : undefined, opened = viewed !== null && pendingOpen === viewed;
    if (!opened || viewedRow) pendingOpen = null;
    if (viewed && viewedRow?.unreadCount && (opened || !viewedRow.manual)) void write(viewed, false, viewedRow.revision);
    project();
  }
  function refresh(attempt = 0): Promise<void> {
    if (!current()) return Promise.resolve();
    clearTimeout(retry); retry = undefined; if (flight) { refreshAgain = true; return flight; }
    return flight = (async () => {
      do {
        refreshAgain = false;
        try { adopt(snapshotFrom(await input.request(endpoint))); }
        catch (error) {
          if (!current()) return; const s = record(error).status;
          if (!snapshot && (s === 404 || s === 405 || s === 501)) { legacy = true; updateBridge(); }
          else if (!refreshAgain && attempt < 2 && (typeof s !== 'number' || s === 408 || s === 429 || (s >= 500 && s !== 501))) retry = setTimeout(() => { retry = undefined; void refresh(attempt + 1); }, 1000 * 2 ** attempt);
        }
        if (refreshAgain) attempt = 0;
      } while (current() && refreshAgain);
    })().finally(() => { flight = undefined; });
  }
  function write(id: string, unread: boolean, expectedRevision?: number): Promise<void> {
    const key = JSON.stringify([id, unread, expectedRevision]), existing = writes.get(key); if (existing) return existing;
    if (expectedRevision !== undefined) clearing.set(id, expectedRevision);
    const pending = Promise.resolve().then(async () => {
      try { if (current()) adopt(snapshotFrom(await input.request(`${endpoint}/${encodeURIComponent(id)}`, 'PUT', unread ? { unread } : { unread, expectedRevision }))); }
      catch (error) { if (!current()) return; if (expectedRevision !== undefined && clearing.get(id) === expectedRevision) clearing.delete(id); project(); if (unread || input.viewed() !== id) input.onWriteFailure?.(error); }
      finally { writes.delete(key); }
    });
    writes.set(key, pending); return pending;
  }
  const complete = (id: string) => { bridge.set(id, { count: (bridge.get(id)?.count ?? 0) + 1, revision: snapshot?.sessions.get(id)?.revision ?? 0, expiresAt: Date.now() + bridgeMs }); if (expiry === undefined) updateBridge(); projectSession(id); };
  return {
    refresh, complete, dispose() { disposed = true; clearTimeout(expiry); clearTimeout(retry); },
    read(id: string) { if (!current()) return; bridge.delete(id); const r = snapshot?.sessions.get(id); if (!r && !legacy && input.viewed() === id) pendingOpen = id; if (r?.unreadCount) void write(id, false, r.revision); projectSession(id); },
    async markUnread(id: string) { if (!current()) return; if (!snapshot && !legacy) await (flight ?? refresh()); if (!current()) return; if (legacy) { if (!count(id)) complete(id); return; } if (snapshot) { pendingOpen = null; await write(id, true); } else input.onWriteFailure?.(new Error('Session unread state unavailable')); },
  };
}
