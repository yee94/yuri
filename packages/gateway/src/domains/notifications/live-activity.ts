/**
 * Host-driven iOS Live Activity updates. The device starts the activity and registers its push token
 * with the rows it is showing; while the app is suspended only this Host can move those rows, so it
 * pushes `update` / `end` through the Push Relay. Rows follow the client reducer
 * (packages/ui/src/lib/live-activity-state.ts, catalog mode): one card, at most four sessions,
 * working rows first, ended when nothing is working.
 */
import type { LiveActivityContentState, LiveActivityItemPayload, PushRelayClient, PushRelaySendResult } from './push-relay.ts';

const LIVE_ACTIVITY_ITEM_LIMIT = 4;
const LIVE_ACTIVITY_TITLE_MAX = 80;
const COMPLETE_DISMISSAL_SECONDS = 900;
const ERROR_DISMISSAL_SECONDS = 3600;
/** Matches the app's `staleInterval`. */
const STALE_SECONDS = 20 * 60;
const FLUSH_DELAY_MS = 750;
const RETRY_DELAY_MS = 5_000;
const MAX_RETRIES = 3;
const MAX_SESSIONS = 512;

type Status = 'working' | 'tool' | 'retry' | 'input' | 'permission' | 'stale' | 'complete' | 'error';
const STATUSES = new Set<string>(['working', 'tool', 'retry', 'input', 'permission', 'stale', 'complete', 'error']);
const isWorking = (status: string) => status !== 'complete' && status !== 'error';

interface Row {
  readonly sessionID: string;
  readonly title: string;
  readonly status: Status;
  /** Unix seconds. */
  readonly startedAt: number;
  readonly endedAt?: number;
}

interface LiveSession {
  status: 'busy' | 'retry' | 'idle';
  error: boolean;
  /** `undefined` until metadata resolves; rows are only added for visible root sessions. */
  visible: boolean | undefined;
  title: string;
  startedAt: number;
  endedAt: number | null;
  readonly pending: Map<string, 'permission' | 'question'>;
}

interface TokenState {
  rows: Row[];
  signature: string;
  eventVersion: number;
  retries: number;
}

export interface RegisteredLiveActivityToken {
  readonly token: string;
  readonly items?: unknown;
  readonly eventVersion?: number;
}

export interface HostLiveActivityDeps {
  /** `null` while no Push Relay is configured: nothing is sent and no state is consumed. */
  readonly relay: () => Promise<PushRelayClient | null>;
  readonly tokens: () => Promise<RegisteredLiveActivityToken[]>;
  /** The activity ended or APNs dropped the token. */
  readonly forget: (token: string) => Promise<void>;
  readonly now?: () => number;
  readonly flushDelayMs?: number;
}

/** UTF-16 bounded, never splitting a surrogate pair (the relay rejects lone surrogates). */
const truncateLiveActivityTitle = (title: string): string => {
  const trimmed = title.trim();
  if (trimmed.length <= LIVE_ACTIVITY_TITLE_MAX) return trimmed;
  let out = '';
  for (const char of trimmed) {
    if (out.length + char.length > LIVE_ACTIVITY_TITLE_MAX - 1) break;
    out += char;
  }
  return `${out}…`;
};

const seconds = (ms: number) => Math.floor(ms / 1000);
const finiteSeconds = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;

/** Rows the device registered with its token (plugin payload: `sessionId`, unix seconds). */
const parseRegisteredRows = (value: unknown): Row[] => {
  if (!Array.isArray(value)) return [];
  const rows: Row[] = [];
  for (const raw of value.slice(0, LIVE_ACTIVITY_ITEM_LIMIT)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const sessionID = typeof item.sessionId === 'string' ? item.sessionId : typeof item.sessionID === 'string' ? item.sessionID : '';
    const startedAt = finiteSeconds(item.startedAt);
    if (!sessionID || sessionID.length > 128 || startedAt === null || typeof item.status !== 'string' || !STATUSES.has(item.status)) continue;
    const endedAt = finiteSeconds(item.endedAt);
    rows.push({
      sessionID,
      title: truncateLiveActivityTitle(typeof item.title === 'string' ? item.title : ''),
      status: item.status as Status,
      startedAt,
      ...(endedAt !== null ? { endedAt } : {}),
    });
  }
  return rows;
};

const signatureOf = (rows: readonly Row[]) =>
  rows.map((row) => `${row.sessionID}\0${row.title}\0${row.status}\0${row.startedAt}\0${row.endedAt ?? ''}`).join('\n');

const aggregate = (rows: readonly Row[]): Status => {
  for (const status of ['permission', 'input', 'retry', 'tool', 'stale', 'working', 'error'] as const) {
    if (rows.some((row) => row.status === status)) return status;
  }
  return 'complete';
};

const cap = (rows: Row[]): Row[] => {
  if (rows.length <= LIVE_ACTIVITY_ITEM_LIMIT) return rows;
  const working = rows.filter((row) => isWorking(row.status));
  const ended = rows.filter((row) => !isWorking(row.status)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  return [...working, ...ended].slice(0, LIVE_ACTIVITY_ITEM_LIMIT);
};

const phaseOf = (session: LiveSession): Status => {
  const kinds = new Set(session.pending.values());
  if (kinds.has('permission')) return 'permission';
  if (kinds.has('question')) return 'input';
  return session.status === 'retry' ? 'retry' : 'working';
};

const payloadItems = (rows: readonly Row[]): LiveActivityItemPayload[] =>
  rows.map((row) => ({
    sessionID: row.sessionID,
    title: row.title,
    status: row.status,
    startedAt: row.startedAt,
    ...(row.endedAt !== undefined ? { endedAt: row.endedAt } : {}),
  }));

export function createHostLiveActivity(deps: HostLiveActivityDeps) {
  const now = deps.now ?? Date.now;
  const sessions = new Map<string, LiveSession>();
  const tokens = new Map<string, TokenState>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let scheduledAt = 0;
  let flushing: Promise<void> | null = null;
  let again = false;
  let disposed = false;
  let knownEmpty = false;

  const sessionOf = (id: string): LiveSession => {
    let session = sessions.get(id);
    if (!session) {
      session = { status: 'idle', error: false, visible: undefined, title: '', startedAt: now(), endedAt: null, pending: new Map() };
      sessions.set(id, session);
      if (sessions.size > MAX_SESSIONS) {
        for (const [key, value] of sessions) {
          if (sessions.size <= MAX_SESSIONS) break;
          if (value.status === 'idle') sessions.delete(key);
        }
      }
    }
    return session;
  };

  const schedule = (delay = deps.flushDelayMs ?? FLUSH_DELAY_MS) => {
    if (disposed || (knownEmpty && !tokens.size)) return;
    const deadline = now() + delay;
    if (timer && scheduledAt <= deadline) return;
    if (timer) clearTimeout(timer);
    scheduledAt = deadline;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, delay);
    timer.unref?.();
  };

  /** Merges registered rows with what this Host has positively observed; unknown sessions keep their row. */
  const nextRows = (previous: readonly Row[], at: number): Row[] => {
    const next: Row[] = [];
    const seen = new Set<string>();
    for (const row of previous) {
      seen.add(row.sessionID);
      const live = sessions.get(row.sessionID);
      if (!live || live.visible === false) {
        if (live?.visible !== false) next.push(row);
        continue;
      }
      const title = live.title ? truncateLiveActivityTitle(live.title) : row.title;
      if (live.status !== 'idle' || (live.endedAt === null && live.pending.size)) {
        const startedAt = isWorking(row.status) ? row.startedAt : seconds(live.startedAt);
        next.push({ sessionID: row.sessionID, title, status: phaseOf(live), startedAt });
      } else if (live.endedAt === null) {
        next.push(title === row.title ? row : { ...row, title });
      } else if (isWorking(row.status)) {
        next.push({ ...row, title, status: live.error ? 'error' : 'complete', endedAt: seconds(live.endedAt ?? at) });
      } else {
        next.push(title === row.title ? row : { ...row, title });
      }
    }
    for (const [id, live] of sessions) {
      if (seen.has(id) || live.visible !== true || (live.status === 'idle' && !live.pending.size)) continue;
      next.push({ sessionID: id, title: truncateLiveActivityTitle(live.title), status: phaseOf(live), startedAt: seconds(live.startedAt) });
    }
    return cap(next);
  };

  const contentState = (rows: readonly Row[], status: Status, eventVersion: number, at: number, endedAt?: number): LiveActivityContentState => {
    const working = rows.filter((row) => isWorking(row.status));
    const primary = working[0] ?? rows[0];
    return {
      status,
      eventVersion,
      updatedAt: seconds(at),
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(primary ? { title: primary.title } : {}),
      workingCount: working.length,
      items: payloadItems(rows),
    };
  };

  const delivered = (results: PushRelaySendResult[] | null, token: string) => {
    if (!results) return 'retry' as const;
    const result = results.find((entry) => entry.token === token);
    if (result?.drop) return 'drop' as const;
    return result?.ok ? ('ok' as const) : ('retry' as const);
  };

  const flushToken = async (relay: PushRelayClient, token: string, state: TokenState, at: number): Promise<boolean> => {
    const rows = nextRows(state.rows, at);
    const working = rows.filter((row) => isWorking(row.status));
    const hadWorking = state.rows.some((row) => isWorking(row.status));
    if (!working.length && !hadWorking) {
      state.rows = rows;
      return false;
    }
    if (working.length) {
      const status = aggregate(rows);
      const signature = `${status}\n${signatureOf(rows)}`;
      if (signature === state.signature) {
        state.rows = rows;
        return false;
      }
      state.eventVersion = Math.max(at, state.eventVersion + 1);
      const outcome = delivered(
        await relay.liveActivity({
          tokens: [token],
          event: 'update',
          contentState: contentState(rows, status, state.eventVersion, at),
          staleDate: seconds(at) + STALE_SECONDS,
        }),
        token,
      );
      if (tokens.get(token) !== state) return false;
      if (outcome === 'drop') return forget(token);
      if (outcome === 'retry') return true;
      Object.assign(state, { rows, signature, retries: 0 });
      return false;
    }
    const status: Status = rows.some((row) => row.status === 'error') ? 'error' : 'complete';
    state.eventVersion = Math.max(at, state.eventVersion + 1);
    const outcome = delivered(
      await relay.liveActivity({
        tokens: [token],
        event: 'end',
        contentState: contentState(rows, status, state.eventVersion, at, seconds(at)),
        dismissalDate: seconds(at) + (status === 'error' ? ERROR_DISMISSAL_SECONDS : COMPLETE_DISMISSAL_SECONDS),
      }),
      token,
    );
    if (tokens.get(token) !== state) return false;
    if (outcome === 'retry') return true;
    // The relay deletes its binding after a successful end or a permanent APNs rejection.
    return forget(token);
  };

  const forget = async (token: string): Promise<false> => {
    tokens.delete(token);
    await deps.forget(token).catch(() => console.warn('[live-activity] token cleanup failed'));
    return false;
  };

  const flushOnce = async () => {
    const relay = await deps.relay().catch(() => null);
    if (!relay || disposed) return;
    const registered = await deps.tokens().catch(() => null);
    if (!registered) return;
    knownEmpty = registered.length === 0;
    const current = new Set(registered.map((entry) => entry.token));
    for (const token of tokens.keys()) if (!current.has(token)) tokens.delete(token);
    for (const entry of registered) {
      if (tokens.has(entry.token)) continue;
      const rows = parseRegisteredRows(entry.items);
      tokens.set(entry.token, { rows, signature: `${aggregate(rows)}\n${signatureOf(rows)}`, eventVersion: entry.eventVersion ?? 0, retries: 0 });
    }
    const at = now();
    const outcomes = await Promise.all([...tokens].map(async ([token, state]) => {
      if (disposed) return;
      const failed = await flushToken(relay, token, state, at).catch(() => true);
      if (failed && tokens.get(token) === state) return ++state.retries <= MAX_RETRIES;
    }));
    if (outcomes.some(Boolean)) schedule(RETRY_DELAY_MS);
  };

  const flush = async (): Promise<void> => {
    if (flushing) {
      again = true;
      return flushing;
    }
    flushing = (async () => {
      do {
        again = false;
        await flushOnce();
      } while (again && !disposed);
    })().finally(() => {
      flushing = null;
    });
    return flushing;
  };

  return {
    /** `visible` is the sidebar contract: a root, non-system session. */
    describe(id: string, meta: { title?: string; visible: boolean }) {
      const session = sessionOf(id);
      const changed = session.visible !== meta.visible || (meta.title !== undefined && meta.title !== session.title);
      session.visible = meta.visible;
      if (meta.title !== undefined) session.title = meta.title;
      if (changed) schedule();
    },
    status(id: string, status: 'busy' | 'retry' | 'idle') {
      const session = sessionOf(id);
      if (session.status === status && (status !== 'idle' || session.endedAt !== null)) return;
      if (session.status === 'idle' && status !== 'idle') {
        session.startedAt = now();
        session.endedAt = null;
        session.error = false;
      }
      if (status === 'idle') {
        session.endedAt = now();
        session.pending.clear();
      }
      session.status = status;
      schedule();
    },
    error(id: string) {
      sessionOf(id).error = true;
      schedule();
    },
    requestPending(id: string, requestId: string, kind: 'permission' | 'question') {
      const session = sessionOf(id);
      if (session.pending.get(requestId) === kind) return;
      session.pending.set(requestId, kind);
      schedule();
    },
    requestResolved(id: string, requestId: string) {
      if (sessions.get(id)?.pending.delete(requestId)) schedule();
    },
    removed(id: string) {
      const session = sessionOf(id);
      session.visible = false;
      session.status = 'idle';
      session.pending.clear();
      schedule();
    },
    /** The device just reported what it shows; that is the baseline, not something to resend. */
    registered(token: string, items: unknown, eventVersion?: number) {
      knownEmpty = false;
      const rows = parseRegisteredRows(items);
      const previous = tokens.get(token);
      if (previous && eventVersion !== undefined && eventVersion <= previous.eventVersion) return;
      tokens.set(token, {
        rows,
        signature: `${aggregate(rows)}\n${signatureOf(rows)}`,
        eventVersion: Math.max(previous?.eventVersion ?? 0, eventVersion ?? 0),
        retries: 0,
      });
      schedule();
    },
    hasTokens: () => tokens.size > 0,
    tracks(id: string): boolean {
      if (sessions.has(id)) return true;
      for (const state of tokens.values()) {
        if (state.rows.some((row) => row.sessionID === id)) return true;
      }
      return false;
    },
    unregistered(token: string) {
      tokens.delete(token);
    },
    flush,
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
    },
  };
}

