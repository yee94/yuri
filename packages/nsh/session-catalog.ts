import { normalizePath } from '../ui/src/lib/pathNormalization';
import { record, sessionActivityAt, sessionsFrom, text, type Row, type RuntimeEvent, type Session } from './model';

export type SessionCatalogIssues = Readonly<{ failedDirectories: readonly string[]; pendingDirectories: readonly string[] }>;

export type SessionIndexDirectoryPagination = Readonly<{
  hasMore: boolean;
  nextCursor: string | null;
}>;

/**
 * Extracts per-directory pagination metadata (`hasMore`, `nextCursor`) from `/api/yuri/session-index`
 * with structural sharing so unchanged maps keep the exact previous reference.
 */
export function indexSessionDirectoryPagination(
  entries: readonly { directory: string; hasMore?: unknown; nextCursor?: unknown }[],
  previous?: ReadonlyMap<string, SessionIndexDirectoryPagination>,
): ReadonlyMap<string, SessionIndexDirectoryPagination> {
  const next = new Map<string, SessionIndexDirectoryPagination>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry) continue;
    const key = normalizePath(entry.directory);
    if (!key) continue;
    const hasMore = entry.hasMore === true;
    const rawCursor = typeof entry.nextCursor === 'string' ? entry.nextCursor.trim() : '';
    const nextCursor = hasMore && rawCursor ? rawCursor : null;
    const prev = previous?.get(key);
    next.set(
      key,
      prev && prev.hasMore === hasMore && prev.nextCursor === nextCursor
        ? prev
        : { hasMore, nextCursor },
    );
  }
  if (previous && previous.size === next.size) {
    let same = true;
    for (const [k, v] of next) {
      if (previous.get(k) !== v) {
        same = false;
        break;
      }
    }
    if (same) return previous;
  }
  return next;
}

/**
 * Merges on-demand paginated directory sessions into the existing catalog while preserving
 * object references for untouched rows and keeping newest activity first.
 */
export function mergeDirectoryPagedSessions(
  existing: readonly Session[],
  incoming: readonly Session[],
): readonly Session[] {
  if (!incoming.length) return existing;
  const byId = new Map<string, Session>();
  for (let i = 0; i < existing.length; i += 1) {
    const item = existing[i]!;
    byId.set(item.id, item);
  }
  let changed = false;
  for (let i = 0; i < incoming.length; i += 1) {
    const candidate = incoming[i]!;
    if (!candidate.id) continue;
    const prev = byId.get(candidate.id);
    if (!prev) {
      byId.set(candidate.id, candidate);
      changed = true;
    } else if (!sameSessionSummary(prev, candidate) && sessionActivityAt(candidate) >= sessionActivityAt(prev)) {
      byId.set(candidate.id, candidate);
      changed = true;
    }
  }
  if (!changed) return existing;
  return [...byId.values()].sort((a, b) => sessionActivityAt(b) - sessionActivityAt(a) || b.updated - a.updated);
}

const isPlainObject = (value: unknown): value is Row =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Zero-allocation structural equality matching JSON-serialized metadata equivalence. */
export function sameJsonValue(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;
  if (depth > 12) return JSON.stringify(a) === JSON.stringify(b);
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameJsonValue(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  let definedA = 0;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]!;
    const va = objA[k];
    if (va === undefined) continue;
    definedA += 1;
    if (!sameJsonValue(va, objB[k], depth + 1)) return false;
  }
  const keysB = Object.keys(objB);
  let definedB = 0;
  for (let i = 0; i < keysB.length; i += 1) {
    if (objB[keysB[i]!] !== undefined) definedB += 1;
  }
  return definedA === definedB;
}

function sameSessionSummary(a: Session, b: Session): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.title !== b.title ||
    a.directory !== b.directory ||
    a.updated !== b.updated ||
    a.created !== b.created ||
    a.archivedAt !== b.archivedAt ||
    a.settledAt !== b.settledAt ||
    a.parentID !== b.parentID ||
    a.fork?.sessionID !== b.fork?.sessionID ||
    a.projectID !== b.projectID ||
    a.model?.providerID !== b.model?.providerID ||
    a.model?.id !== b.model?.id ||
    a.model?.variant !== b.model?.variant
  ) {
    return false;
  }
  return sameJsonValue(a.metadata ?? null, b.metadata ?? null);
}

/**
 * Reuses prior `Session` object references for unchanged rows across `/api/yuri/session-index`
 * refreshes and returns `previous` itself when the entire ordered catalog is unchanged.
 */
export function stabilizeSessions(
  previous: readonly Session[],
  incoming: readonly Session[],
  reconcile?: (row: Session) => Session,
): readonly Session[] {
  if (!previous.length && !reconcile) return incoming;
  const byId = new Map<string, Session>();
  for (let i = 0; i < previous.length; i += 1) {
    const item = previous[i]!;
    byId.set(item.id, item);
  }
  let allSameRef = previous.length === incoming.length;
  const next = new Array<Session>(incoming.length);
  for (let i = 0; i < incoming.length; i += 1) {
    const candidate = reconcile ? reconcile(incoming[i]!) : incoming[i]!;
    const existing = byId.get(candidate.id);
    const chosen = existing && sameSessionSummary(existing, candidate) ? existing : candidate;
    next[i] = chosen;
    if (allSameRef && previous[i] !== chosen) allSameRef = false;
  }
  return allSameRef ? previous : next;
}

function mergeLiveSessionMetadata(previous: Row | undefined, incoming: Row): Row {
  const prevYuri = record(previous?.yuri);
  const nextYuri = record(incoming.yuri);
  const mergedYuri: Row = { ...nextYuri };
  // Title/status updates can omit the indexed workspace. An explicit clear still wins.
  if (!Object.hasOwn(nextYuri, 'workspaceId') && typeof prevYuri.workspaceId === 'string') {
    mergedYuri.workspaceId = prevYuri.workspaceId;
  }
  if (!isPlainObject(nextYuri.sessionStatus) && isPlainObject(prevYuri.sessionStatus)) {
    mergedYuri.sessionStatus = prevYuri.sessionStatus;
  }
  if (!isPlainObject(nextYuri.worktree) && isPlainObject(prevYuri.worktree)) {
    mergedYuri.worktree = prevYuri.worktree;
  }
  const prevActivity = record(prevYuri.titleRefresh).activityUpdatedAt;
  const nextTitleRefresh = isPlainObject(nextYuri.titleRefresh) ? nextYuri.titleRefresh : undefined;
  const nextActivity = nextTitleRefresh?.activityUpdatedAt;
  if (
    typeof prevActivity === 'number' &&
    Number.isFinite(prevActivity) &&
    prevActivity > 0 &&
    !(typeof nextActivity === 'number' && Number.isFinite(nextActivity) && nextActivity >= prevActivity)
  ) {
    mergedYuri.titleRefresh = { ...(nextTitleRefresh ?? {}), activityUpdatedAt: prevActivity };
  }
  return Object.keys(mergedYuri).length > 0 ? { ...incoming, yuri: mergedYuri } : { ...incoming };
}

export function isSessionLiveUpdateEvent(event: RuntimeEvent): boolean {
  return (
    event.type === 'yuri:session-metadata' ||
    event.type === 'session.updated' ||
    event.type === 'session.renamed'
  );
}

/**
 * Applies live Host session metadata / title events (`yuri:session-metadata`,
 * `session.updated`, `session.renamed`) directly onto an existing session list
 * so title generation shimmer (`metadata.yuri.titleRefresh`) and final titles
 * update immediately without waiting for `/api/yuri/session-index`.
 * Returns the same array reference when nothing changed.
 */
export function applySessionLiveEvent<T extends Session>(
  sessions: readonly T[],
  event: RuntimeEvent,
): readonly T[] {
  if (!sessions.length) return sessions;
  if (event.type === 'yuri:session-metadata') {
    const sessionID = text(event.body.sessionID) || text(event.body.sessionId);
    const incoming = event.body.metadata;
    if (!sessionID || !isPlainObject(incoming)) return sessions;
    let next: T[] | null = null;
    for (let i = 0; i < sessions.length; i += 1) {
      const session = sessions[i]!;
      if (session.id !== sessionID) continue;
      const merged = mergeLiveSessionMetadata(session.metadata, incoming);
      if (sameJsonValue(session.metadata ?? null, merged)) continue;
      if (!next) next = sessions.slice();
      next[i] = { ...session, metadata: merged };
    }
    return next ?? sessions;
  }
  if (event.type === 'session.renamed') {
    const sessionID = text(event.body.sessionID) || text(event.body.sessionId);
    const title = event.body.title;
    if (!sessionID || typeof title !== 'string') return sessions;
    let next: T[] | null = null;
    for (let i = 0; i < sessions.length; i += 1) {
      const session = sessions[i]!;
      if (session.id !== sessionID || session.title === title) continue;
      if (!next) next = sessions.slice();
      next[i] = { ...session, title };
    }
    return next ?? sessions;
  }
  if (event.type === 'session.updated') {
    const info = record(event.body.info);
    const sessionID = text(info.id);
    if (!sessionID) return sessions;
    const hasTitle = typeof info.title === 'string';
    const incomingMetadata = isPlainObject(info.metadata) ? info.metadata : undefined;
    const rawUpdated = record(info.time).updated;
    const updated =
      typeof rawUpdated === 'number' && Number.isFinite(rawUpdated) && rawUpdated > 0 ? rawUpdated : 0;
    let next: T[] | null = null;
    for (let i = 0; i < sessions.length; i += 1) {
      const session = sessions[i]!;
      if (session.id !== sessionID) continue;
      const nextTitle = hasTitle ? (info.title as string) : session.title;
      const nextUpdated = updated > session.updated ? updated : session.updated;
      const nextMetadata = incomingMetadata
        ? mergeLiveSessionMetadata(session.metadata, incomingMetadata)
        : session.metadata;
      const metadataChanged =
        incomingMetadata !== undefined &&
        !sameJsonValue(session.metadata ?? null, nextMetadata ?? null);
      if (nextTitle === session.title && nextUpdated === session.updated && !metadataChanged) {
        continue;
      }
      if (!next) next = sessions.slice();
      next[i] = {
        ...session,
        title: nextTitle,
        updated: nextUpdated,
        ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
      };
    }
    return next ?? sessions;
  }
  return sessions;
}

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
  const unexplainedDeficit = typeof sync.completed === 'number' && typeof sync.total === 'number' && sync.completed + failed.size < sync.total;
  const syncIncomplete = raw.complete === false || sync.active === true || unexplainedDeficit;
  const incomplete = raw.partial === true || syncIncomplete;
  const sessionRank = (row: Session) => sessionActivityAt(row);
  const seen = new Set<string>();
  const parsedEntries = new Map<string, { known: boolean; hasMore: boolean; rows: Session[] }>();
  let needsPrior = false;
  // Track the freshest directory claiming each session ID in this payload so moved sessions
  // are evicted from stale `prior` buckets in other directories (partial/hasMore/omitted).
  const authoritativeDirById = new Map<string, Session>();
  for (const item of raw.directories) {
    const entry = record(item), path = normalizePath(text(entry.directory));
    if (!path || seen.has(path)) throw new Error('Invalid session index directory');
    seen.add(path);
    if (!Array.isArray(entry.sessions) || entry.sessions.some(row => !text(record(row).id))) { failed.add(path); continue; }
    const rows = sessionsFrom({ available: true, directories: [{ ...entry, directory: path }] });
    const known = !failed.has(path) && !pending.has(path) && entry.partial !== true && (!incomplete || completed.has(path) || (!syncIncomplete && entry.partial === false));
    const hasMore = entry.hasMore === true;
    if (!known || hasMore) needsPrior = true;
    parsedEntries.set(path, { known, hasMore, rows });
    for (const r of rows) {
      const prevOwner = authoritativeDirById.get(r.id);
      if (!prevOwner || sessionRank(r) > sessionRank(prevOwner) || (sessionRank(r) === sessionRank(prevOwner) && r.updated >= prevOwner.updated)) {
        authoritativeDirById.set(r.id, r);
      }
    }
  }
  const ownedElsewhere = (id: string, path: string) => {
    const owner = authoritativeDirById.get(id);
    return Boolean(owner && owner.directory !== path);
  };
  const complete = !incomplete && !failed.size && !pending.size;
  const grouped = new Map<string, Session[]>();
  if (!complete || needsPrior) {
    for (const row of previous) {
      const path = normalizePath(row.directory);
      if (!path) continue;
      const entry = parsedEntries.get(path);
      if (entry ? entry.known && !entry.hasMore : complete) continue;
      let prior = grouped.get(path);
      if (!prior) grouped.set(path, prior = []);
      if (!ownedElsewhere(row.id, path)) prior.push(row);
    }
  }
  const sessions: Session[] = [];
  for (const [path, { known, hasMore, rows }] of parsedEntries) {
    const prior = grouped.get(path);
    if (!known) {
      // Failed/pending index entries may seed a cold display, never erase a prior successful read.
      const retained = new Map<string, Session>();
      if (prior) for (const r of prior) retained.set(r.id, r);
      for (const r of rows) {
        if (ownedElsewhere(r.id, path)) continue;
        const old = retained.get(r.id);
        if (!old || sessionRank(r) > sessionRank(old) || (sessionRank(r) === sessionRank(old) && r.updated >= old.updated)) {
          retained.set(r.id, r);
        }
      }
      for (const r of retained.values()) sessions.push(r);
    } else {
      let boundary = Infinity;
      for (const r of rows) {
        if (ownedElsewhere(r.id, path)) continue;
        sessions.push(r);
        if (hasMore && prior) boundary = Math.min(boundary, sessionRank(r));
      }
      if (hasMore && prior) for (const r of prior) {
        if (!authoritativeDirById.has(r.id) && sessionRank(r) <= boundary) sessions.push(r);
      }
    }
  }
  for (const [path, rows] of grouped) {
    if (!parsedEntries.has(path)) for (const row of rows) sessions.push(row);
  }
  sessions.sort((a, b) => sessionRank(b) - sessionRank(a) || b.updated - a.updated);
  return { sessions, complete, issues: complete ? undefined : { failedDirectories: [...failed], pendingDirectories: [...pending] } as SessionCatalogIssues };
}
