import { record } from './model';

const endpoint = '/api/yuri/session-unread';
const bridgeMs = 15_000;
const revision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
type UnreadRow = { unreadCount: number; manual: boolean; revision: number };
type UnreadSnapshot = { revision: number; sessions: ReadonlyMap<string, UnreadRow> };

function snapshotFrom(value: unknown): UnreadSnapshot {
  const { revision: watermark, sessions } = record(value);
  if (!revision(watermark) || !sessions || typeof sessions !== 'object' || Array.isArray(sessions)) throw new Error('Invalid session unread snapshot');
  const rows = new Map<string, UnreadRow>();
  for (const [id, entry] of Object.entries(sessions)) {
    const { directory, unreadCount, manual, hasError, revision: version } = record(entry);
    if (typeof directory !== 'string' || typeof manual !== 'boolean' || typeof hasError !== 'boolean' || !revision(unreadCount) || !revision(version) || version > watermark) throw new Error('Invalid session unread row');
    rows.set(id, { unreadCount, manual, revision: version });
  }
  return { revision: watermark, sessions: rows };
}

/** One foreground Host lease, using the same revisioned unread resource as WebView. */
export function createProjectsUnread(input: {
  request: (path: string, method?: string, body?: unknown) => Promise<unknown>; current: () => boolean; viewed: () => string | null;
  publish: (counts: Readonly<Record<string, number>>) => void; onWriteFailure?: (error: unknown) => void;
}) {
  let snapshot: UnreadSnapshot | undefined, legacy = false, disposed = false;
  let counts: Readonly<Record<string, number>> = {}, pendingOpen: string | null = null;
  let flight: Promise<void> | undefined, refreshAgain = false, expiry: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const bridge = new Map<string, { count: number; revision: number; expiresAt: number }>();
  const clearing = new Map<string, number>();
  const writes = new Map<string, Promise<void>>();
  const current = () => !disposed && input.current();
  const count = (id: string) => {
    const row = snapshot?.sessions.get(id);
    const committed = row && clearing.get(id) !== row.revision ? row.unreadCount : 0;
    return Math.max(committed, bridge.get(id)?.count ?? 0);
  };
  function publish(next: Readonly<Record<string, number>>) {
    if (Object.keys(next).length === Object.keys(counts).length && Object.entries(next).every(([id, value]) => counts[id] === value)) return;
    counts = next;
    input.publish(counts);
  }
  function project() {
    const ids = new Set([...(snapshot?.sessions.keys() ?? []), ...bridge.keys()]);
    publish(Object.fromEntries([...ids].map(id => [id, count(id)] as const).filter(([, value]) => value > 0)));
  }
  function projectSession(id: string) {
    const next = count(id);
    if ((counts[id] ?? 0) === next) return;
    const projected = { ...counts, [id]: next };
    if (!next) delete projected[id];
    input.publish(counts = projected);
  }
  function updateBridge() {
    clearTimeout(expiry); expiry = undefined;
    if (legacy || disposed) return;
    const now = Date.now();
    let nextExpiry = Infinity;
    for (const [id, entry] of bridge) {
      if (entry.expiresAt <= now || (snapshot?.sessions.get(id)?.revision ?? 0) > entry.revision) bridge.delete(id);
      else nextExpiry = Math.min(nextExpiry, entry.expiresAt);
    }
    if (Number.isFinite(nextExpiry)) expiry = setTimeout(() => {
      expiry = undefined;
      if (current()) { updateBridge(); project(); }
    }, nextExpiry - now);
  }
  function adopt(next: UnreadSnapshot) {
    if (!current() || (snapshot && next.revision < snapshot.revision)) return;
    snapshot = next; legacy = false;
    updateBridge();
    for (const [id, version] of clearing) if (next.sessions.get(id)?.revision !== version) clearing.delete(id);
    const viewed = input.viewed();
    const viewedRow = viewed ? next.sessions.get(viewed) : undefined;
    const opened = viewed !== null && pendingOpen === viewed;
    if (!opened || viewedRow) pendingOpen = null;
    if (viewed && viewedRow?.unreadCount && (opened || !viewedRow.manual)) void write(viewed, false, viewedRow.revision);
    project();
  }
  function refresh(attempt = 0): Promise<void> {
    if (!current()) return Promise.resolve();
    clearTimeout(retry); retry = undefined;
    if (flight) { refreshAgain = true; return flight; }
    flight = (async () => {
      do {
        refreshAgain = false;
        try { adopt(snapshotFrom(await input.request(endpoint))); }
        catch (error) {
          if (!current()) return;
          const status = record(error).status;
          if (!snapshot && (status === 404 || status === 405 || status === 501)) { legacy = true; updateBridge(); }
          else if (!refreshAgain && attempt < 2 && (typeof status !== 'number' || status === 408 || status === 429 || status >= 500 && status !== 501)) {
            retry = setTimeout(() => { retry = undefined; void refresh(attempt + 1); }, 1000 * 2 ** attempt);
          }
        }
        if (refreshAgain) attempt = 0;
      } while (current() && refreshAgain);
    })().finally(() => { flight = undefined; });
    return flight;
  }
  function write(id: string, unread: boolean, expectedRevision?: number): Promise<void> {
    const key = JSON.stringify([id, unread, expectedRevision]);
    const existing = writes.get(key);
    if (existing) return existing;
    if (expectedRevision !== undefined) clearing.set(id, expectedRevision);
    const pending = Promise.resolve().then(async () => {
      try {
        if (!current()) return;
        const body = unread ? { unread } : { unread, expectedRevision };
        adopt(snapshotFrom(await input.request(`${endpoint}/${encodeURIComponent(id)}`, 'PUT', body)));
      } catch (error) {
        if (!current()) return;
        if (expectedRevision !== undefined && clearing.get(id) === expectedRevision) clearing.delete(id);
        project();
        if (unread || input.viewed() !== id) input.onWriteFailure?.(error);
      } finally { writes.delete(key); }
    });
    writes.set(key, pending);
    return pending;
  }
  function complete(id: string) {
    const prior = bridge.get(id);
    bridge.set(id, { count: (prior?.count ?? 0) + 1, revision: snapshot?.sessions.get(id)?.revision ?? 0, expiresAt: Date.now() + bridgeMs });
    if (expiry === undefined) updateBridge();
    projectSession(id);
  }
  return {
    refresh, complete,
    read(id: string) {
      if (!current()) return;
      bridge.delete(id);
      const row = snapshot?.sessions.get(id);
      if (!row && !legacy && input.viewed() === id) pendingOpen = id;
      if (row?.unreadCount) void write(id, false, row.revision);
      projectSession(id);
    },
    async markUnread(id: string) {
      if (!current()) return;
      if (!snapshot && !legacy) await (flight ?? refresh());
      if (!current()) return;
      if (legacy) { if (!count(id)) complete(id); return; }
      if (snapshot) { pendingOpen = null; await write(id, true); }
      else input.onWriteFailure?.(new Error('Session unread state unavailable'));
    },
    dispose() { disposed = true; clearTimeout(expiry); clearTimeout(retry); },
  };
}
