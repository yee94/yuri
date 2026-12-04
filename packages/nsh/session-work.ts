import { createSessionStatusEventFence, eventBusy, eventSessionID, record, text, unwrap, type RuntimeEvent, type Session } from './model';

type Identity = Pick<Session, 'id' | 'title' | 'directory' | 'parentID'>;
type Shell = { id: string; sessionID: string; directory: string; startedAt?: number; command: string };
type Snapshot = { authoritative: boolean; executing: ReadonlySet<string>; running: ReadonlySet<string>; executionStartedAt: ReadonlyMap<string, number>; runStartedAt: ReadonlyMap<string, number>; identities: ReadonlyMap<string, Identity>; shells: readonly Shell[] };
export const emptySessionWork: Snapshot = { authoritative: false, executing: new Set(), running: new Set(), executionStartedAt: new Map(), runStartedAt: new Map(), identities: new Map(), shells: [] };

const workRecheckMs = 15_000;
const indexRecheckMs = 750;
const minRecheckGapMs = 3_000;
const workTimestamp = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

function rows(value: unknown): unknown[] {
  const data = unwrap(value);
  if (!Array.isArray(data)) throw new Error('Invalid session work list');
  return data;
}

function shellFrom(value: unknown, directory: string): Shell | undefined {
  const row = record(value), metadata = record(row.metadata), startedAt = record(row.time).started;
  const id = text(row.id), sessionID = text(metadata.sessionID);
  if (!id || !sessionID || row.status !== 'running' || metadata.background === true || !directory) return;
  return { id, sessionID, directory, command: text(row.command), startedAt: workTimestamp(startedAt) };
}

/** One owner per foreground Host lease. Its projection serves navigation, never send or queue admission. */
export function createSessionWork(input: { current: () => boolean; request: (path: string) => Promise<unknown>; publish: (snapshot: Snapshot) => void; previous?: Snapshot }) {
  let last = input.previous ?? emptySessionWork;
  let executing = last.executing, executionStartedAt = last.executionStartedAt, identities = last.identities;
  let catalog = new Map<string, Identity>();
  const inventory = new Map(last.shells.map(shell => [shell.id, shell])), boundaries = new Map<string, number | null>();
  const boundaryFlights = new Map<string, { dirty: boolean }>(), identityFlights = new Set<string>(), retryIdentityAt = new Map<string, number>();
  const ended = new Set<string>();
  let activeRead: Map<string, boolean> | undefined, shellRead: Set<string> | undefined, clearedLocations: Set<string> | undefined;
  let activeRefreshPending = false;
  let queued = false, liveEvents = false, loadedActive = false;
  let recheckTimer: ReturnType<typeof setTimeout> | undefined, recheckDue = 0, lastRecheckAt = -Infinity;
  const acceptStatus = createSessionStatusEventFence();
  const identity = (id: string) => identities.get(id) ?? catalog.get(id);
  const hasShellOwner = (id: string) => [...inventory.values()].some(shell => shell.sessionID === id);

  function refreshBoundary(id: string, directory: string) {
    const pending = boundaryFlights.get(id);
    if (pending) { pending.dirty = true; return; }
    const ticket = { dirty: false };
    boundaryFlights.set(id, ticket);
    void input.request(`/api/session/${encodeURIComponent(id)}/message?directory=${encodeURIComponent(directory)}&limit=1&order=desc&type=user`).then(value => {
      if (!input.current() || ticket.dirty || !hasShellOwner(id)) return;
      const [message] = rows(value);
      const row = record(message), created = record(row.time).created;
      if (message && (row.type !== 'user' || typeof created !== 'number' || !Number.isFinite(created))) throw new Error('Invalid shell round boundary');
      boundaries.set(id, message ? created as number : null);
      schedule();
    }).catch(() => {}).finally(() => {
      boundaryFlights.delete(id);
      if (input.current() && ticket.dirty && hasShellOwner(id)) refreshBoundary(id, directory);
    });
  }

  function schedule() {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!input.current()) return;
      const shells = [...inventory.values()].filter(shell => {
        const boundary = boundaries.get(shell.sessionID);
        return boundary == null || (shell.startedAt !== undefined && shell.startedAt >= boundary);
      }).sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0));
      const owners = new Set([...inventory.values()].map(shell => shell.sessionID));
      for (const id of boundaries.keys()) if (!owners.has(id)) boundaries.delete(id);
      const running = new Set<string>(), missing = new Set<string>(), starts = new Map<string, number>();
      const addRunning = (id: string, startedAt: number | undefined) => {
        let ancestor: string | undefined = id;
        while (ancestor) {
          const previous = starts.get(ancestor);
          const earlier = startedAt !== undefined && (previous === undefined || startedAt < previous);
          if (running.has(ancestor) && !earlier) break;
          running.add(ancestor);
          if (earlier) starts.set(ancestor, startedAt);
          const row = identity(ancestor);
          if (!row) missing.add(ancestor);
          ancestor = row?.parentID;
        }
      };
      for (const id of executing) addRunning(id, executionStartedAt.get(id));
      for (const shell of shells) addRunning(shell.sessionID, shell.startedAt);
      for (const id of retryIdentityAt.keys()) if (!missing.has(id)) retryIdentityAt.delete(id);
      const nextRunning = running.size === last.running.size && [...running].every(id => last.running.has(id)) ? last.running : running;
      const nextShells = shells.length === last.shells.length && shells.every((shell, index) => shell === last.shells[index]) ? last.shells : shells;
      const runStartedAt = starts.size === last.runStartedAt.size && [...starts].every(([id, at]) => last.runStartedAt.get(id) === at) ? last.runStartedAt : starts;
      const authoritative = liveEvents && loadedActive;
      if (last.authoritative !== authoritative || last.executing !== executing || last.running !== nextRunning || last.executionStartedAt !== executionStartedAt || last.runStartedAt !== runStartedAt || last.identities !== identities || last.shells !== nextShells) {
        last = { authoritative, executing, running: nextRunning, executionStartedAt, runStartedAt, identities, shells: nextShells };
        input.publish(last);
      }
      scheduleRecheck(workRecheckMs);
      for (const id of missing) {
        if (identityFlights.size >= 2) break;
        if (identityFlights.has(id) || (retryIdentityAt.get(id) ?? 0) > Date.now()) continue;
        identityFlights.add(id);
        void input.request(`/api/session/${encodeURIComponent(id)}`).then(value => {
          const row = record(unwrap(value));
          const directory = text(row.directory) || text(record(row.location).directory);
          if (row.id !== id || !directory) throw new Error('Invalid work session identity');
          if (input.current() && !identity(id)) remember(row, directory);
        }).catch(() => { if (input.current()) retryIdentityAt.set(id, Date.now() + 30_000); }).finally(() => {
          identityFlights.delete(id);
          if (input.current()) schedule();
        });
      }
    });
  }

  function remember(row: Record<string, unknown>, directory = '') {
    const id = text(row.id), path = text(row.directory) || directory;
    if (!id || !path) return;
    const next = { id, directory: path, parentID: text(row.parentID) || undefined, title: text(row.title) };
    const previous = identities.get(id);
    if (previous?.parentID === next.parentID && previous?.title === next.title && previous?.directory === next.directory) return;
    const updated = new Map(identities);
    updated.delete(id);
    updated.set(id, next);
    if (updated.size > 2048) {
      const oldestIdle = [...updated.keys()].find(key => !executing.has(key) && !last.running.has(key));
      if (oldestIdle) updated.delete(oldestIdle);
    }
    identities = updated;
    schedule();
  }

  async function refreshActive() {
    if (activeRead) { activeRefreshPending = true; return; }
    while (input.current()) {
      activeRefreshPending = false;
      const touched = activeRead = new Map<string, boolean>();
      try {
        const data = unwrap(await input.request('/api/session/active'));
        if (!data || typeof data !== 'object' || Array.isArray(data) || Object.values(data).some(row => record(row).type !== 'running')) throw new Error('Invalid active membership');
        if (!input.current()) return;
        // A readiness or reconnect signal can cover events the earlier read missed.
        if (activeRefreshPending) continue;
        const next = new Set(Object.keys(data));
        for (const [id, busy] of touched) { if (busy) next.add(id); else next.delete(id); }
        if (next.size !== executing.size || [...next].some(id => !executing.has(id))) executing = next;
        if ([...executionStartedAt.keys()].some(id => !next.has(id))) {
          executionStartedAt = new Map([...executionStartedAt].filter(([id]) => next.has(id)));
        }
        loadedActive = true;
        schedule();
      } catch { /* Keep the last live membership until the Host can confirm a replacement. */ }
      finally { activeRead = undefined; }
      if (!activeRefreshPending) return;
    }
  }

  async function refreshShells(knownDirectories?: ReadonlySet<string>) {
    if (shellRead) return;
    const touched = shellRead = new Set<string>(), cleared = clearedLocations = new Set<string>();
    try {
      const directories = knownDirectories ?? new Set(rows(await input.request('/api/debug/location')).map(row => text(record(row).directory)));
      if (directories.has('') || !input.current()) return;
      if (!knownDirectories) {
        for (const [id, shell] of inventory) if (!directories.has(shell.directory) && !touched.has(id)) inventory.delete(id);
        schedule();
      }
      const pending = [...directories];
      async function load() {
        for (let directory = pending.shift(); directory && input.current(); directory = pending.shift()) {
          try {
            const data = rows(await input.request(`/api/shell?location%5Bdirectory%5D=${encodeURIComponent(directory)}`));
            if (!input.current() || cleared.has(directory)) continue;
            for (const [id, shell] of inventory) if (shell.directory === directory && !touched.has(id)) inventory.delete(id);
            const owners = new Set<string>();
            for (const row of data) {
              const shell = shellFrom(row, directory);
              if (!shell || touched.has(shell.id) || ended.has(shell.id)) continue;
              inventory.set(shell.id, shell);
              owners.add(shell.sessionID);
            }
            schedule();
            for (const id of owners) refreshBoundary(id, directory);
          } catch { /* A failed Location remains unknown. */ }
        }
      }
      await Promise.all(Array.from({ length: Math.min(2, pending.length) }, load));
    } catch { /* Keep the last live shell inventory. */ }
    finally { shellRead = undefined; clearedLocations = undefined; }
  }

  function cancelRecheck() {
    clearTimeout(recheckTimer);
    recheckTimer = undefined;
  }

  function scheduleRecheck(delay: number) {
    if (!input.current() || !last.running.size) { cancelRecheck(); return; }
    const now = Date.now(), due = Math.max(now + delay, lastRecheckAt + minRecheckGapMs);
    if (recheckTimer !== undefined && recheckDue <= due) return;
    cancelRecheck();
    recheckDue = due;
    recheckTimer = setTimeout(() => {
      recheckTimer = undefined;
      if (!input.current() || !last.running.size) return;
      lastRecheckAt = Date.now();
      // Product events apply immediately. These reads repair gaps without
      // reloading the project catalog or each session's transcript.
      if (executing.size && !activeRead) void refreshActive();
      if (last.shells.length && !shellRead) void refreshShells(new Set(last.shells.map(shell => shell.directory)));
      scheduleRecheck(workRecheckMs);
    }, due - now);
  }

  return {
    setCatalog(sessions: readonly Identity[]) { catalog = new Map(sessions.map(row => [row.id, row])); schedule(); },
    enableLiveEvents() { if (!liveEvents) { liveEvents = true; schedule(); } },
    refresh() { return Promise.all([refreshActive(), refreshShells()]); },
    dispose: cancelRecheck,
    event(event: RuntimeEvent) {
      if (event.type === 'yuri:session-index-changed') { scheduleRecheck(indexRecheckMs); return; }
      const busy = eventBusy(event), id = eventSessionID(event);
      if (id && busy !== undefined && (event.type.startsWith('session.') || event.type === 'yuri:session-status')) {
        if (!acceptStatus(id, event)) return;
        const created = workTimestamp(event.created);
        const previous = executionStartedAt.get(id);
        activeRead?.set(id, busy);
        if (event.type === 'session.execution.started' && created !== undefined && created !== previous) {
          executionStartedAt = new Map(executionStartedAt).set(id, created);
          schedule();
        } else if (!busy && previous !== undefined) {
          const next = new Map(executionStartedAt);
          next.delete(id);
          executionStartedAt = next;
          schedule();
        }
        if (executing.has(id) !== busy) {
          const next = new Set(executing);
          if (busy) next.add(id); else next.delete(id);
          executing = next;
          schedule();
        }
      } else if (event.type === 'session.created' || event.type === 'session.updated') {
        const row = record(event.body.info ?? event.body.session ?? event.body);
        const id = text(row.id) || text(row.sessionID);
        const previous = identity(id);
        if (event.type === 'session.created' || text(row.parentID) || previous || executing.has(id)) remember({ ...previous, ...row, id }, event.directory || text(record(row.location).directory));
      } else if (event.type === 'shell.created') {
        const shell = shellFrom(event.body.info, event.directory || text(record(event.body.info).directory));
        if (!shell || ended.has(shell.id)) return;
        shellRead?.add(shell.id);
        const previous = inventory.get(shell.id);
        if (previous?.sessionID === shell.sessionID && previous.directory === shell.directory && previous.startedAt === shell.startedAt && (!shell.command || previous.command === shell.command)) return;
        inventory.set(shell.id, shell);
        if (!boundaries.has(shell.sessionID) && !boundaryFlights.has(shell.sessionID)) refreshBoundary(shell.sessionID, shell.directory);
        schedule();
      } else if (event.type === 'shell.exited' || event.type === 'shell.deleted') {
        const id = text(event.body.id);
        if (!id) return;
        shellRead?.add(id);
        ended.add(id);
        if (ended.size > 2048) ended.delete(ended.values().next().value!);
        if (inventory.delete(id)) schedule();
      } else if (event.type === 'location.shutdown' || event.type === 'server.instance.disposed') {
        const directory = text(event.body.directory) || event.directory;
        clearedLocations?.add(directory);
        for (const [id, shell] of inventory) if (shell.directory === directory) { inventory.delete(id); shellRead?.add(id); }
        schedule();
      } else if (event.type === 'session.inbox.delivered' && id) {
        const shell = [...inventory.values()].find(shell => shell.sessionID === id);
        if (shell) refreshBoundary(id, shell.directory);
      }
    },
  };
}
