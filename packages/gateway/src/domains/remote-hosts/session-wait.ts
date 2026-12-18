import type { GatewayRouter, RouteContext, RouteTier } from '../../core/router.ts';
import { fail, json, route } from '../workspace/http.ts';

export const SESSION_WAIT_LIMITS = {
  timeoutMin: 1000,
  timeoutMax: 45_000,
  timeoutDefault: 25_000,
  pollIntervalMs: 1500,
} as const;

export type SessionWaitStatus = 'running' | 'completed' | 'failed' | 'waiting_input' | 'idle';

export interface SessionWaitPendingRequest {
  readonly kind: 'permission' | 'question';
  readonly id: string;
  readonly summary: string;
}

export interface SessionWaitSnapshot {
  readonly status: SessionWaitStatus;
  readonly settled: boolean;
  readonly messageID?: string;
  readonly lastReply?: string;
  readonly error?: string;
  readonly pendingRequest?: SessionWaitPendingRequest;
  readonly updatedAt?: number;
}

export interface SessionWaitResult extends SessionWaitSnapshot {
  readonly sessionID: string;
  readonly updatedAt: number;
}

export interface SessionWaitEvent {
  readonly type: string;
  readonly properties?: Record<string, unknown>;
}

export interface SessionWaitDeps {
  /** Defaults to requiring an authenticated, non-anonymous caller. */
  readonly authorize?: (ctx: RouteContext) => boolean;
  readonly checkSession: (sessionID: string, sinceMessageID?: string, signal?: AbortSignal) => Promise<SessionWaitSnapshot>;
  readonly subscribeEvents?: (listener: (event: SessionWaitEvent) => void) => () => void;
}

const WAKE_EVENTS = new Set([
  'session.idle',
  'session.error',
  'session.execution.succeeded',
  'session.execution.failed',
  'permission.asked',
  'question.asked',
]);

const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/;

export function normalizeWaitTimeout(value: string | null | undefined): number {
  if (value === null || value === undefined || value.trim() === '') return SESSION_WAIT_LIMITS.timeoutDefault;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return SESSION_WAIT_LIMITS.timeoutDefault;
  return Math.min(SESSION_WAIT_LIMITS.timeoutMax, Math.max(SESSION_WAIT_LIMITS.timeoutMin, Math.round(parsed)));
}

function eventSessionID(event: SessionWaitEvent): string | undefined {
  const props = event.properties;
  if (!props) return undefined;
  for (const key of ['sessionID', 'sessionId', 'session_id']) {
    const value = props[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

const isSettled = (snapshot: SessionWaitSnapshot) => snapshot.settled || snapshot.status === 'waiting_input';

/** Resolves as soon as the session settles or needs input, or with the latest snapshot at timeout/abort. */
export async function waitForSession(
  sessionID: string,
  options: { sinceMessageID?: string; timeoutMs?: number; signal?: AbortSignal },
  deps: Pick<SessionWaitDeps, 'checkSession' | 'subscribeEvents'>,
): Promise<SessionWaitResult> {
  const timeoutMs = options.timeoutMs ?? SESSION_WAIT_LIMITS.timeoutDefault;
  const { signal } = options;
  const deadline = Date.now() + timeoutMs;
  const check = async (): Promise<SessionWaitResult> => {
    const snapshot = await deps.checkSession(sessionID, options.sinceMessageID, signal);
    return { ...snapshot, sessionID, updatedAt: snapshot.updatedAt ?? Date.now() };
  };

  let dirty = false;
  let wake: (() => void) | null = null;
  // Subscribing before the first check means an event landing in between is never lost.
  const unsubscribe = deps.subscribeEvents?.((event) => {
    if (!WAKE_EVENTS.has(event.type) || eventSessionID(event) !== sessionID) return;
    dirty = true;
    wake?.();
  });

  try {
    let last = await check();
    if (isSettled(last)) return last;
    while (!signal?.aborted) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', finish);
          wake = null;
          resolve();
        };
        const timer = setTimeout(finish, Math.min(SESSION_WAIT_LIMITS.pollIntervalMs, remaining));
        signal?.addEventListener('abort', finish, { once: true });
        wake = finish;
        if (dirty) finish();
      });
      dirty = false;
      if (signal?.aborted) break;
      last = await check();
      if (isSettled(last)) return last;
    }
    return last;
  } finally {
    unsubscribe?.();
  }
}

const defaultAuthorize = (ctx: RouteContext): boolean =>
  Boolean(ctx.auth?.authenticated) && ctx.auth?.method !== 'none' && ctx.auth?.method !== 'url-token';

export function registerSessionWaitRoute(router: GatewayRouter, deps: SessionWaitDeps, tier?: RouteTier): void {
  const authorize = deps.authorize ?? defaultAuthorize;
  router.get(
    '/api/yuri/sessions/:sessionID/wait',
    route(async (ctx) => {
      if (!authorize(ctx)) throw fail(401, 'unauthorized', 'Unauthorized');
      const sessionID = ctx.params.sessionID ?? '';
      if (!SESSION_ID_RE.test(sessionID)) throw fail(400, 'validation_error', 'Invalid session id');
      const sinceRaw = ctx.query.get('sinceMessageID')?.trim();
      if (sinceRaw && !SESSION_ID_RE.test(sinceRaw)) throw fail(400, 'validation_error', 'Invalid sinceMessageID');
      const result = await waitForSession(
        sessionID,
        { sinceMessageID: sinceRaw || undefined, timeoutMs: normalizeWaitTimeout(ctx.query.get('timeoutMs')), signal: ctx.request.signal },
        deps,
      );
      return json(result);
    }),
    tier,
  );
}
