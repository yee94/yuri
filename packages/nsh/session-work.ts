import { createSessionStatusEventFence, eventBusy, eventSessionID, record, text, unwrap, type RuntimeEvent, type Session } from './model';

type Identity = Pick<Session, 'id' | 'title' | 'directory' | 'parentID'>;
type Shell = { id: string; sessionID: string; directory: string; startedAt?: number; command: string; detached?: boolean };
type Snapshot = { authoritative: boolean; executing: ReadonlySet<string>; running: ReadonlySet<string>; executionStartedAt: ReadonlyMap<string, number>; runStartedAt: ReadonlyMap<string, number>; identities: ReadonlyMap<string, Identity>; shells: readonly Shell[] };
export const emptySessionWork: Snapshot = { authoritative: false, executing: new Set(), running: new Set(), executionStartedAt: new Map(), runStartedAt: new Map(), identities: new Map(), shells: [] };

const workRecheckMs = 15_000, indexRecheckMs = 750, minRecheckGapMs = 3_000;
const workTimestamp = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
const sameSet = <T>(a: ReadonlySet<T>, b: ReadonlySet<T>) => a.size === b.size && [...a].every(v => b.has(v));
const sameMap = <K, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
const sameList = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const rows = (value: unknown): unknown[] => { const d = unwrap(value); if (!Array.isArray(d)) throw new Error('Invalid session work list'); return d; };
export const shellFrom = (value: unknown, directory: string): Shell | undefined => {
  const r = record(value), m = record(r.metadata), id = text(r.id), sessionID = text(m.sessionID);
  // OpenCode also sets background on agent tool calls. User shells have no callID.
  if (!id || !sessionID || r.status !== 'running' || !directory) return;
  if (m.background === true && !text(m.callID)) return;
  return { id, sessionID, directory, command: text(r.command), startedAt: workTimestamp(record(r.time).started), detached: m.background === true };
};

/** One owner per foreground Host lease. Its projection serves navigation, never send or queue admission. */
export function createSessionWork(input: {
  current: () => boolean;
  request: (path: string) => Promise<unknown>;
  invalidateActiveRead?: () => void;
  onMissedCompletion?: () => void;
  publish: (snapshot: Snapshot) => void;
  previous?: Snapshot;
  chatOwnsStatusReads?: boolean;
}) {
  let last = input.previous ?? emptySessionWork, catalog = new Map<string, Identity>();
  const executing = new Set(last.executing), executionStartedAt = new Map(last.executionStartedAt), identities = new Map(last.identities);
  const inventory = new Map(last.shells.map(s => [s.id, s])), boundaries = new Map<string, number | null>();
  const boundaryFlights = new Map<string, { dirty: boolean }>(), identityFlights = new Set<string>(), retryIdentityAt = new Map<string, number>(), ended = new Set<string>();
  const activeReads = new Set<Map<string, boolean>>();
  let activeSequence = 0, refreshingActive = false;
  let shellRead: Set<string> | undefined, clearedLocations: Set<string> | undefined;
  let activeRefreshPending = false, queued = false, liveEvents = false, loadedActive = false, identitiesDirty = false;
  let recheckTimer: ReturnType<typeof setTimeout> | undefined, recheckDue = 0, lastRecheckAt = -Infinity, activeCheckPending = false;
  let activeRetries = 0;
  const acceptStatus = createSessionStatusEventFence();
  const identity = (id: string) => identities.get(id) ?? catalog.get(id);
  const hasShellOwner = (id: string) => [...inventory.values()].some(s => s.sessionID === id);
  const cancelRecheck = () => { clearTimeout(recheckTimer); recheckTimer = undefined; };
  const pruneShells = (match: (id: string, shell: Shell) => boolean, markTouched = false) => { for (const [id, s] of inventory) if (match(id, s)) { inventory.delete(id); if (markTouched) shellRead?.add(id); } };

  function refreshBoundary(id: string, directory: string) {
    const pending = boundaryFlights.get(id);
    if (pending) { pending.dirty = true; return; }
    const ticket = { dirty: false }; boundaryFlights.set(id, ticket);
    void input.request(`/api/session/${encodeURIComponent(id)}/message?directory=${encodeURIComponent(directory)}&limit=1&order=desc&type=user`).then(value => {
      if (!input.current() || ticket.dirty || !hasShellOwner(id)) return;
      const [message] = rows(value), row = record(message), created = record(row.time).created;
      if (message && (row.type !== 'user' || typeof created !== 'number' || !Number.isFinite(created))) throw new Error('Invalid shell round boundary');
      boundaries.set(id, message ? created as number : null); schedule();
    }).catch(() => {}).finally(() => { boundaryFlights.delete(id); if (input.current() && ticket.dirty && hasShellOwner(id)) refreshBoundary(id, directory); });
  }

  function scheduleRecheck(delay: number) {
    // Remote chats already repair status from their foreground snapshot loop.
    if (input.chatOwnsStatusReads) return;
    if (!input.current() || (!activeCheckPending && !last.running.size && !last.shells.length)) { cancelRecheck(); return; }
    const now = Date.now(), due = Math.max(now + delay, lastRecheckAt + minRecheckGapMs);
    if (recheckTimer !== undefined && recheckDue <= due) return;
    cancelRecheck(); recheckDue = due;
    recheckTimer = setTimeout(() => {
      recheckTimer = undefined;
      if (!input.current()) return;
      lastRecheckAt = Date.now();
      // Product events apply immediately. These reads repair gaps without
      // reloading the project catalog or each session's transcript.
      if (!refreshingActive && (activeCheckPending || executing.size)) {
        activeCheckPending = false;
        void refreshActive('verify');
      }
      if (last.shells.length && !shellRead) void refreshShells(new Set(last.shells.map(s => s.directory)));
      // A slow read may predate the hint. Keep one follow-up without invalidating that read.
      scheduleRecheck(activeCheckPending ? indexRecheckMs : workRecheckMs);
    }, due - now);
  }

  function requestActiveCheck() {
    input.invalidateActiveRead?.();
    activeRetries = 0;
    activeCheckPending = true;
    scheduleRecheck(indexRecheckMs);
  }

  function schedule() {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!input.current()) return;
      const owners = new Set<string>(), shells: Shell[] = [];
      for (const s of inventory.values()) {
        owners.add(s.sessionID);
        const b = boundaries.get(s.sessionID);
        if (s.detached || b == null || (s.startedAt !== undefined && s.startedAt >= b)) shells.push(s);
      }
      shells.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
      for (const id of boundaries.keys()) if (!owners.has(id)) boundaries.delete(id);
      const running = new Set<string>(), missing = new Set<string>(), starts = new Map<string, number>();
      const addRunning = (id: string, startedAt: number | undefined) => {
        for (let cur: string | undefined = id; cur; ) {
          const prev = starts.get(cur), earlier = startedAt !== undefined && (prev === undefined || startedAt < prev);
          if (running.has(cur) && !earlier) break;
          running.add(cur); if (earlier) starts.set(cur, startedAt);
          const row = identity(cur);
          if (!row) missing.add(cur);
          else if (!identities.has(cur) && row.parentID) { identities.set(cur, row); identitiesDirty = true; }
          cur = row?.parentID;
        }
      };
      for (const id of executing) addRunning(id, executionStartedAt.get(id));
      // A detached command can outlive many turns without keeping the agent busy.
      for (const s of shells) if (!s.detached) addRunning(s.sessionID, s.startedAt);
      for (const id of retryIdentityAt.keys()) if (!missing.has(id)) retryIdentityAt.delete(id);
      const next: Snapshot = {
        authoritative: liveEvents && loadedActive,
        executing: sameSet(executing, last.executing) ? last.executing : new Set(executing),
        running: sameSet(running, last.running) ? last.running : running,
        executionStartedAt: sameMap(executionStartedAt, last.executionStartedAt) ? last.executionStartedAt : new Map(executionStartedAt),
        runStartedAt: sameMap(starts, last.runStartedAt) ? last.runStartedAt : starts,
        identities: identitiesDirty ? (identitiesDirty = false, new Map(identities)) : last.identities,
        shells: sameList(shells, last.shells) ? last.shells : shells,
      };
      if ((Object.keys(next) as Array<keyof Snapshot>).some(k => next[k] !== last[k])) { last = next; input.publish(last); }
      scheduleRecheck(workRecheckMs);
      for (const id of missing) {
        if (identityFlights.size >= 2) break;
        if (identityFlights.has(id) || (retryIdentityAt.get(id) ?? 0) > Date.now()) continue;
        identityFlights.add(id);
        void input.request(`/api/session/${encodeURIComponent(id)}`).then(value => {
          const row = record(unwrap(value)), dir = text(row.directory) || text(record(row.location).directory) || catalog.get(id)?.directory || '';
          if (row.id !== id || !dir) throw new Error('Invalid work session identity');
          if (input.current() && !identities.has(id)) remember(row, dir);
        }).catch(() => { if (input.current()) retryIdentityAt.set(id, Date.now() + 30_000); })
          .finally(() => { identityFlights.delete(id); if (input.current()) schedule(); });
      }
    });
  }

  function remember(row: Record<string, unknown>, directory = '') {
    const id = text(row.id), prev = identities.get(id) ?? catalog.get(id), path = text(row.directory) || directory || prev?.directory || '';
    if (!id || !path) return;
    const next = { id, directory: path, parentID: text(row.parentID) || prev?.parentID || undefined, title: text(row.title) || prev?.title || '' }, stored = identities.get(id);
    if (stored?.parentID === next.parentID && stored?.title === next.title && stored?.directory === next.directory) return;
    identities.delete(id); identities.set(id, next);
    if (identities.size > 2048) { const oldest = [...identities.keys()].find(k => !executing.has(k) && !last.running.has(k)); if (oldest) identities.delete(oldest); }
    identitiesDirty = true; schedule();
  }

  async function readActive(request = input.request, reason: 'sync' | 'verify' = 'verify') {
    const sequence = ++activeSequence, touched = new Map<string, boolean>();
    activeReads.add(touched);
    try {
      const data = unwrap(await request('/api/session/active'));
      if (!data || typeof data !== 'object' || Array.isArray(data) || Object.values(data).some(r => record(r).type !== 'running')) throw new Error('Invalid active membership');
      const next = new Set(Object.keys(data));
      for (const [id, busy] of touched) busy ? next.add(id) : next.delete(id);
      if (input.current() && sequence === activeSequence && !activeRefreshPending) {
        const changed = !sameSet(executing, next);
        if (changed) {
          // Bootstrap and reconnect already synchronize unread alongside the active snapshot.
          const missedCompletion = reason === 'verify' && input.onMissedCompletion &&
            [...executing].some(id => !next.has(id) && !identity(id)?.parentID);
          executing.clear(); next.forEach(id => executing.add(id));
          for (const id of executionStartedAt.keys()) if (!next.has(id)) executionStartedAt.delete(id);
          if (missedCompletion) input.onMissedCompletion?.();
        }
        if (changed || !loadedActive) { loadedActive = true; schedule(); }
      }
      return next;
    } finally { activeReads.delete(touched); }
  }

  async function refreshActive(reason: 'sync' | 'verify') {
    if (refreshingActive) { activeRefreshPending = true; return; }
    while (input.current()) {
      refreshingActive = true;
      activeRefreshPending = false;
      try { await readActive(input.request, reason); } catch (error) {
        // A missed first start has no running member to drive the regular safety check.
        const status = record(error).status;
        const transient = typeof status !== 'number' || status === 408 || status === 429 || (status >= 500 && status !== 501);
        if (transient && !activeRefreshPending && !activeCheckPending && !executing.size && activeRetries < 2 && input.current()) {
          activeCheckPending = true;
          scheduleRecheck(minRecheckGapMs * 2 ** activeRetries++);
        }
      } finally { refreshingActive = false; }
      if (!activeRefreshPending) return;
      reason = 'sync';
    }
  }

  async function refreshShells(knownDirectories?: ReadonlySet<string>) {
    if (shellRead) return;
    const touched = shellRead = new Set<string>(), cleared = clearedLocations = new Set<string>();
    try {
      const directories = knownDirectories ?? new Set(rows(await input.request('/api/debug/location')).map(r => text(record(r).directory)));
      if (directories.has('') || !input.current()) return;
      if (!knownDirectories) { pruneShells((id, s) => !directories.has(s.directory) && !touched.has(id)); schedule(); }
      const pending = [...directories];
      const worker = async () => {
        for (let dir = pending.shift(); dir && input.current(); dir = pending.shift()) {
          try {
            const data = rows(await input.request(`/api/shell?location%5Bdirectory%5D=${encodeURIComponent(dir)}`));
            if (!input.current() || cleared.has(dir)) continue;
            pruneShells((id, s) => s.directory === dir && !touched.has(id));
            const owners = new Set<string>();
            for (const row of data) { const s = shellFrom(row, dir); if (s && !touched.has(s.id) && !ended.has(s.id)) { inventory.set(s.id, s); owners.add(s.sessionID); } }
            schedule(); owners.forEach(id => refreshBoundary(id, dir));
          } catch { /* A failed Location remains unknown. */ }
        }
      };
      await Promise.all(Array.from({ length: Math.min(2, pending.length) }, worker));
    } catch { /* Keep the last live shell inventory. */ }
    finally { shellRead = undefined; clearedLocations = undefined; }
  }

  return {
    setCatalog(sessions: readonly Identity[]) { catalog = new Map(sessions.map(r => [r.id, r])); for (const r of sessions) if (r.parentID) remember(r, r.directory); schedule(); },
    enableLiveEvents() { if (!liveEvents) { liveEvents = true; schedule(); } },
    readActive,
    refresh() {
      input.invalidateActiveRead?.();
      activeRetries = 0;
      activeCheckPending = false;
      return Promise.all([refreshActive('sync'), refreshShells()]);
    },
    dispose: cancelRecheck,
    verifyChatStatus(event: RuntimeEvent) {
      // Chat and product streams have independent clocks. A mismatch is a hint, not a write.
      const busy = eventBusy(event), id = eventSessionID(event);
      if (id && busy !== undefined && executing.has(id) !== busy) requestActiveCheck();
    },
    event(event: RuntimeEvent) {
      if (event.type === 'yuri:session-index-changed') {
        // The first start may have been missed while the known running set was empty.
        requestActiveCheck();
        return;
      }
      const busy = eventBusy(event), id = eventSessionID(event);
      if (id && busy !== undefined && (event.type.startsWith('session.') || event.type === 'yuri:session-status')) {
        if (!acceptStatus(id, event)) return;
        input.invalidateActiveRead?.();
        const created = workTimestamp(event.created), prev = executionStartedAt.get(id);
        for (const touched of activeReads) touched.set(id, busy);
        if (event.type === 'session.execution.started' && created !== undefined && created !== prev) { executionStartedAt.set(id, created); schedule(); }
        else if (!busy && prev !== undefined) { executionStartedAt.delete(id); schedule(); }
        if (executing.has(id) !== busy) { busy ? executing.add(id) : executing.delete(id); schedule(); }
      } else if (event.type === 'session.created' || event.type === 'session.updated') {
        const row = record(event.body.info ?? event.body.session ?? event.body), rowID = text(row.id) || text(row.sessionID), prev = identity(rowID);
        if (event.type === 'session.created' || text(row.parentID) || prev || executing.has(rowID)) remember({ ...row, id: rowID }, event.directory || text(record(row.location).directory));
      } else if (event.type === 'session.moved') {
        const movedID = id || text(event.body.sessionID) || text(event.body.sessionId) || text(event.body.id);
        const targetDir = text(record(event.body.location).directory) || text(event.body.directory) || event.directory;
        if (movedID && targetDir) {
          const prev = identity(movedID);
          remember({ ...prev, id: movedID, directory: targetDir }, targetDir);
        }
      } else if (event.type === 'shell.created') {
        const info = record(event.body.info), dir = event.directory || text(info.directory);
        const meta = record(info.metadata);
        // Older Gateways omit callID in lifecycle events. Resolve the full
        // record through the same Host instead of guessing the shell owner.
        if (dir && meta.background === true && !text(meta.callID) && text(info.id) && text(meta.sessionID)) {
          void input.request(`/api/shell/${encodeURIComponent(text(info.id))}?location%5Bdirectory%5D=${encodeURIComponent(dir)}`).then(value => {
            const shell = shellFrom(unwrap(value), dir);
            if (!input.current() || !shell?.detached || shell.id !== info.id || shell.sessionID !== meta.sessionID || ended.has(shell.id)) return;
            shellRead?.add(shell.id);
            inventory.set(shell.id, shell);
            schedule();
          }).catch(() => {});
          return;
        }
        const s = shellFrom(info, dir);
        if (!s || ended.has(s.id)) return;
        shellRead?.add(s.id); const prev = inventory.get(s.id);
        if (prev?.sessionID === s.sessionID && prev.directory === s.directory && prev.startedAt === s.startedAt && (!s.command || prev.command === s.command)) return;
        inventory.set(s.id, s); if (!boundaries.has(s.sessionID) && !boundaryFlights.has(s.sessionID)) refreshBoundary(s.sessionID, s.directory); schedule();
      } else if (event.type === 'shell.exited' || event.type === 'shell.deleted') {
        const shellID = text(event.body.id); if (!shellID) return;
        shellRead?.add(shellID); ended.add(shellID); if (ended.size > 2048) ended.delete(ended.values().next().value!);
        if (inventory.delete(shellID)) schedule();
      } else if (event.type === 'location.shutdown' || event.type === 'server.instance.disposed') {
        const dir = text(event.body.directory) || event.directory; clearedLocations?.add(dir); pruneShells((_id, s) => s.directory === dir, true); schedule();
      } else if (event.type === 'session.inbox.delivered' && id) {
        const s = [...inventory.values()].find(i => i.sessionID === id); if (s) refreshBoundary(id, s.directory);
      }
    },
  };
}
