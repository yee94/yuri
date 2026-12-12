import { ScriptCallError } from './contract.ts';
import type { SessionListRow, SessionListStatus } from './handlers/sessions.ts';

type Loose = any;

export interface SessionIndexSnapshotLike {
  readonly directories: ReadonlyArray<{ readonly directory: string; readonly sessions: ReadonlyArray<Record<string, unknown>> }>;
}

export interface SessionListFilter {
  readonly directory?: string;
  readonly query?: string;
  readonly status?: SessionListStatus;
  readonly settled?: boolean;
  readonly limit: number;
  readonly cursor?: string;
}

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

const encodeCursor = (updatedAt: number, sessionID: string) =>
  Buffer.from(JSON.stringify({ u: updatedAt, id: sessionID })).toString('base64url');

function decodeCursor(cursor: string): { u: number; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Number.isFinite(parsed?.u) && typeof parsed?.id === 'string' && parsed.id) return parsed;
  } catch {
    // reported below
  }
  throw new ScriptCallError('validation_error', 'cursor is not valid.');
}

const normalizeDirectory = (directory: string) => directory.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
const withinDirectory = (candidate: string, root: string) => {
  const directory = normalizeDirectory(candidate);
  const parent = normalizeDirectory(root);
  return directory === parent || directory.startsWith(parent === '/' ? parent : `${parent}/`);
};

/** Rows of root, visible sessions from the Host session index (visibility is applied by the index itself). */
export function indexedSessionRows(snapshot: SessionIndexSnapshotLike, directory?: string): SessionListRow[] {
  const rows = new Map<string, SessionListRow>();
  for (const entry of snapshot.directories) {
    if (directory && !withinDirectory(entry.directory, directory)) continue;
    for (const session of entry.sessions ?? []) {
      const s = session as Loose;
      const sessionID = String(s.id ?? '');
      if (!sessionID || s.parentID || rows.has(sessionID)) continue;
      const type = String(s.metadata?.yuri?.sessionStatus?.type ?? 'idle');
      const archivedAt = num(s.time?.archived ?? s.archivedAt);
      rows.set(sessionID, {
        sessionID,
        title: String(s.title ?? ''),
        directory: String(s.directory ?? entry.directory),
        updatedAt: num(s.time?.updated),
        status: type === 'busy' || type === 'retry' ? 'running' : 'idle',
        settled: num(s.time?.settled) > 0,
        pinned: num(s.time?.pinned) > 0,
        archivedAt: archivedAt > 0 ? archivedAt : null,
      });
    }
  }
  return [...rows.values()];
}

/**
 * Filters, orders (`updatedAt` desc, `sessionID` desc as the stable tiebreak) and pages the index rows.
 * The index tracks no failure state, so `status: 'failed'` is rejected instead of answered with an empty page.
 */
export function listIndexedSessions(
  snapshot: SessionIndexSnapshotLike,
  filter: SessionListFilter,
): { items: SessionListRow[]; nextCursor: string | null } {
  if (filter.status === 'failed') {
    throw new ScriptCallError('unsupported', 'The session index does not track failed sessions; filter by running or idle.');
  }
  if (filter.directory && !snapshot.directories.some((entry) => withinDirectory(entry.directory, filter.directory!))) {
    throw new ScriptCallError('upstream_error', 'The session index has not synced that directory yet. Retry shortly.');
  }
  const query = filter.query?.trim().toLowerCase();
  const after = filter.cursor ? decodeCursor(filter.cursor) : null;
  const sorted = indexedSessionRows(snapshot, filter.directory)
    .filter((row) => {
      if (filter.status && row.status !== filter.status) return false;
      if (filter.settled !== undefined && row.settled !== filter.settled) return false;
      return !query || `${row.sessionID} ${row.title} ${row.directory}`.toLowerCase().includes(query);
    })
    .sort((a, b) => b.updatedAt - a.updatedAt || (a.sessionID < b.sessionID ? 1 : a.sessionID > b.sessionID ? -1 : 0));
  const rest = after
    ? sorted.filter((row) => row.updatedAt < after.u || (row.updatedAt === after.u && row.sessionID < after.id))
    : sorted;
  const items = rest.slice(0, filter.limit);
  const last = items[items.length - 1];
  return { items, nextCursor: rest.length > items.length && last ? encodeCursor(last.updatedAt, last.sessionID) : null };
}
