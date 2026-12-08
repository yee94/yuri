import type { GatewayConfigData, RemoteDesktopAdapter, RemoteDesktopSession } from '../../core/config.ts';
import type { GatewayRouter, GatewayWebSocket, RouteContext } from '../../core/router.ts';
import { json, route } from '../workspace/http.ts';

export const REMOTE_DESKTOP_HTTP_PATH = '/api/remote-desktop';
export const REMOTE_DESKTOP_WS_PATH = '/api/remote-desktop/ws';

export const MAX_REMOTE_DESKTOP_SIGNAL_BYTES = 96 * 1024;
export const MAX_REMOTE_DESKTOP_FRAME_BYTES = 512 * 1024;
export const MAX_REMOTE_DESKTOP_TEXT_UTF16 = 1024;
export const MAX_REMOTE_DESKTOP_SDP_BYTES = 65_536;
export const MAX_REMOTE_DESKTOP_ICE_CANDIDATES = 128;
export const REMOTE_DESKTOP_IDLE_TIMEOUT_MS = 30_000;
export const REMOTE_DESKTOP_INPUT_WINDOW_MS = 1_000;
export const REMOTE_DESKTOP_MAX_INPUTS_PER_WINDOW = 256;

const POINTER_ACTIONS = new Set(['move', 'down', 'up', 'click', 'right']);
const NAVIGATION_KEYS = new Set([
  'Enter',
  'Backspace',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Delete',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

export type RemoteDesktopClientMessage =
  | { type: 'ping' }
  | { type: 'fallback' }
  | { type: 'ack' }
  | { type: 'view'; zoomed: boolean }
  | { type: 'answer'; sdp: string }
  | { type: 'ice'; candidate: Record<string, unknown> }
  | { type: 'pointer'; action: 'move' | 'down' | 'up' | 'click' | 'right'; x: number; y: number }
  | { type: 'scroll'; dx: number; dy: number }
  | { type: 'text'; text: string }
  | { type: 'key'; key: string }
  | { type: 'release' };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Validates and projects an incoming client JSON signal into a canonical command.
 * Returns null if the message violates size, type, range, or key-allowlist bounds.
 */
export function parseRemoteDesktopClientMessage(raw: string): RemoteDesktopClientMessage | null {
  if (Buffer.byteLength(raw, 'utf8') > MAX_REMOTE_DESKTOP_SIGNAL_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed) || typeof parsed.type !== 'string') return null;

  switch (parsed.type) {
    case 'ping':
      return { type: 'ping' };
    case 'fallback':
      return { type: 'fallback' };
    case 'ack':
      return { type: 'ack' };
    case 'release':
      return { type: 'release' };
    case 'view': {
      if (typeof parsed.zoomed !== 'boolean') return null;
      return { type: 'view', zoomed: parsed.zoomed };
    }
    case 'answer': {
      if (typeof parsed.sdp !== 'string' || !parsed.sdp || parsed.sdp.length > MAX_REMOTE_DESKTOP_SDP_BYTES) {
        return null;
      }
      return { type: 'answer', sdp: parsed.sdp };
    }
    case 'ice': {
      if (!isPlainRecord(parsed.candidate)) return null;
      return { type: 'ice', candidate: parsed.candidate };
    }
    case 'pointer': {
      const action = parsed.action;
      const x = finiteNumber(parsed.x);
      const y = finiteNumber(parsed.y);
      if (typeof action !== 'string' || !POINTER_ACTIONS.has(action)) return null;
      if (x === null || y === null || x < 0 || x > 1 || y < 0 || y > 1) return null;
      return {
        type: 'pointer',
        action: action as 'move' | 'down' | 'up' | 'click' | 'right',
        x,
        y,
      };
    }
    case 'scroll': {
      const dx = finiteNumber(parsed.dx);
      const dy = finiteNumber(parsed.dy);
      if (dx === null || dy === null) return null;
      return {
        type: 'scroll',
        dx: clamp(dx, -1000, 1000),
        dy: clamp(dy, -1000, 1000),
      };
    }
    case 'text': {
      if (typeof parsed.text !== 'string' || parsed.text.length === 0 || parsed.text.length > MAX_REMOTE_DESKTOP_TEXT_UTF16) {
        return null;
      }
      return { type: 'text', text: parsed.text };
    }
    case 'key': {
      if (typeof parsed.key !== 'string' || !NAVIGATION_KEYS.has(parsed.key)) return null;
      return { type: 'key', key: parsed.key };
    }
    default:
      return null;
  }
}

/**
 * Remote desktop never grants a loopback or unauthenticated trust bypass.
 * Only a paired/bearer client or a password-authenticated owner session may connect.
 */
export function isAuthorizedRemoteDesktopAuth(auth: RouteContext['auth'] | undefined): boolean {
  if (!auth?.authenticated) return false;
  if (auth.method === 'pairing' || auth.method === 'bearer' || auth.method === 'cookie') {
    return true;
  }
  if (auth.method === 'url-token') {
    if (typeof auth.clientId === 'string' && auth.clientId.length > 0) return true;
    // Password-authenticated owner sessions mint a non-'local' JWT sessionToken.
    const sessionToken = (auth as { sessionToken?: unknown }).sessionToken;
    return typeof sessionToken === 'string' && sessionToken.length > 0 && sessionToken !== 'local';
  }
  return false;
}

function isInputMessage(msg: RemoteDesktopClientMessage): boolean {
  return (
    msg.type === 'pointer' ||
    msg.type === 'scroll' ||
    msg.type === 'text' ||
    msg.type === 'key' ||
    msg.type === 'release'
  );
}

interface ActiveRemoteDesktopConnection {
  readonly ws: GatewayWebSocket;
  readonly clientId?: string;
  readonly abort: AbortController;
  session: RemoteDesktopSession | null;
  pending: RemoteDesktopClientMessage[];
  queue: Promise<void>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  iceCount: number;
  inputWindowStart: number;
  inputWindowCount: number;
  closed: boolean;
  closeWith: (code?: string, wsCode?: number) => void;
}

export interface RemoteDesktopServiceDeps {
  readonly config: Pick<GatewayConfigData, 'remoteDesktopAdapter'>;
  readonly idleTimeoutMs?: number;
}

export function createRemoteDesktopService(deps: RemoteDesktopServiceDeps) {
  const idleTimeoutMs = deps.idleTimeoutMs ?? REMOTE_DESKTOP_IDLE_TIMEOUT_MS;
  let active: ActiveRemoteDesktopConnection | null = null;

  const getAdapter = (): RemoteDesktopAdapter | undefined => deps.config.remoteDesktopAdapter;

  const sendErrorAndClose = (ws: GatewayWebSocket, code: string, wsCode = 1008) => {
    try {
      ws.send(JSON.stringify({ type: 'error', code }));
    } catch {
      // Ignore broken socket
    }
    try {
      ws.close(wsCode, code);
    } catch {
      // Ignore already closed socket
    }
  };

  const cleanupConnection = (conn: ActiveRemoteDesktopConnection, errorCode?: string, wsCode = 1000) => {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.idleTimer) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = null;
    }
    conn.pending = [];
    if (active === conn) {
      active = null;
    }
    try {
      conn.abort.abort();
    } catch {
      // Ignore abort errors
    }
    const session = conn.session;
    conn.session = null;
    if (session) {
      try {
        session.close();
      } catch {
        // Ignore teardown errors
      }
    }
    if (errorCode) {
      sendErrorAndClose(conn.ws, errorCode, wsCode);
    } else {
      try {
        conn.ws.close(wsCode);
      } catch {
        // Ignore already closed socket
      }
    }
  };

  const rearmIdleTimer = (conn: ActiveRemoteDesktopConnection) => {
    if (conn.closed || idleTimeoutMs <= 0) return;
    if (conn.idleTimer) clearTimeout(conn.idleTimer);
    conn.idleTimer = setTimeout(() => {
      cleanupConnection(conn, 'connection_failed', 1001);
    }, idleTimeoutMs);
    conn.idleTimer.unref?.();
  };

  const forwardMessage = (conn: ActiveRemoteDesktopConnection, msg: RemoteDesktopClientMessage) => {
    conn.queue = conn.queue.then(async () => {
      if (conn.closed || !conn.session) return;
      try {
        await conn.session.handle(msg);
      } catch (err) {
        const code = typeof (err as { code?: unknown })?.code === 'string'
          ? String((err as { code: string }).code)
          : 'desktop_failed';
        cleanupConnection(conn, code, 1011);
      }
    });
  };

  function register(router: GatewayRouter) {
    router.get(
      REMOTE_DESKTOP_HTTP_PATH,
      route(() => {
        const adapter = getAdapter();
        const supported = Boolean(adapter?.supported);
        const enabled = Boolean(supported && adapter?.enabled);
        return json({ supported, enabled }, 200, { 'Cache-Control': 'no-store' });
      }),
    );

    router.ws(REMOTE_DESKTOP_WS_PATH, {
      open(ws, ctx) {
        if (!isAuthorizedRemoteDesktopAuth(ctx.auth)) {
          sendErrorAndClose(ws, 'authentication_required', 4001);
          return;
        }
        const adapter = getAdapter();
        if (!adapter?.supported) {
          sendErrorAndClose(ws, 'unsupported', 1008);
          return;
        }
        if (!adapter.enabled) {
          sendErrorAndClose(ws, 'disabled', 1008);
          return;
        }
        if (active && !active.closed) {
          sendErrorAndClose(ws, 'occupied', 1008);
          return;
        }

        const abort = new AbortController();
        const conn: ActiveRemoteDesktopConnection = {
          ws,
          clientId: ctx.auth?.clientId,
          abort,
          session: null,
          pending: [],
          queue: Promise.resolve(),
          idleTimer: null,
          iceCount: 0,
          inputWindowStart: Date.now(),
          inputWindowCount: 0,
          closed: false,
          closeWith: (code, wsCode) => cleanupConnection(conn, code, wsCode),
        };
        active = conn;
        ws.data.remoteDesktopConn = conn;
        rearmIdleTimer(conn);

        const sendToClient = (payload: Record<string, unknown> | Uint8Array | ArrayBuffer): boolean => {
          if (conn.closed) return false;
          if (payload instanceof Uint8Array || payload instanceof ArrayBuffer) {
            const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
            if (bytes.byteLength === 0 || bytes.byteLength > MAX_REMOTE_DESKTOP_FRAME_BYTES) {
              return false;
            }
            try {
              const result = ws.send(bytes);
              return result !== false;
            } catch {
              return false;
            }
          }
          if (!isPlainRecord(payload)) return false;
          try {
            const serialized = JSON.stringify(payload);
            if (Buffer.byteLength(serialized, 'utf8') > MAX_REMOTE_DESKTOP_SIGNAL_BYTES) return false;
            const result = ws.send(serialized);
            return result !== false;
          } catch {
            return false;
          }
        };

        const onEnded = (code?: string) => {
          cleanupConnection(conn, typeof code === 'string' && code ? code : 'desktop_ended', 1011);
        };

        void Promise.resolve()
          .then(() =>
            adapter.start({
              send: sendToClient,
              onEnded,
              signal: abort.signal,
              zoomQuality: true,
            }),
          )
          .then((session) => {
            if (conn.closed || active !== conn) {
              try {
                session.close();
              } catch {
                // Ignore late close error
              }
              return;
            }
            conn.session = session;
            const queued = conn.pending;
            conn.pending = [];
            for (const msg of queued) {
              forwardMessage(conn, msg);
            }
          })
          .catch((err: unknown) => {
            const code = typeof (err as { code?: unknown })?.code === 'string'
              ? String((err as { code: string }).code)
              : 'desktop_failed';
            cleanupConnection(conn, code, 1011);
          });
      },

      message(ws, data) {
        const conn = ws.data.remoteDesktopConn as ActiveRemoteDesktopConnection | undefined;
        if (!conn || conn.closed) return;
        rearmIdleTimer(conn);

        if (typeof data !== 'string') {
          cleanupConnection(conn, 'invalid_message', 1008);
          return;
        }

        const msg = parseRemoteDesktopClientMessage(data);
        if (!msg) {
          cleanupConnection(conn, 'invalid_message', 1008);
          return;
        }

        if (msg.type === 'ping') {
          try {
            ws.send(JSON.stringify({ type: 'pong' }));
          } catch {
            cleanupConnection(conn, 'connection_failed', 1011);
          }
          return;
        }

        if (msg.type === 'ice') {
          conn.iceCount += 1;
          if (conn.iceCount > MAX_REMOTE_DESKTOP_ICE_CANDIDATES) {
            cleanupConnection(conn, 'invalid_message', 1008);
            return;
          }
        }

        if (isInputMessage(msg)) {
          const now = Date.now();
          if (now - conn.inputWindowStart >= REMOTE_DESKTOP_INPUT_WINDOW_MS) {
            conn.inputWindowStart = now;
            conn.inputWindowCount = 0;
          }
          conn.inputWindowCount += 1;
          if (conn.inputWindowCount > REMOTE_DESKTOP_MAX_INPUTS_PER_WINDOW) {
            // Drop excess input bursts instead of disconnecting a fast gesture stream.
            return;
          }
        }

        if (!conn.session) {
          if (conn.pending.length >= 32) {
            cleanupConnection(conn, 'invalid_message', 1008);
            return;
          }
          conn.pending.push(msg);
          return;
        }

        forwardMessage(conn, msg);
      },

      close(ws) {
        const conn = ws.data.remoteDesktopConn as ActiveRemoteDesktopConnection | undefined;
        if (conn) {
          cleanupConnection(conn);
        }
      },
    });
  }

  function disconnectClient(clientId: string) {
    if (!clientId || !active || active.closed) return;
    if (active.clientId === clientId) {
      cleanupConnection(active, 'authentication_required', 4001);
    }
  }

  function stopAll() {
    if (active && !active.closed) {
      cleanupConnection(active, 'desktop_ended', 1001);
    }
    try {
      getAdapter()?.stop?.();
    } catch {
      // Ignore adapter stop errors
    }
  }

  return {
    register,
    disconnectClient,
    stopAll,
    hasActiveSession: () => Boolean(active && !active.closed),
  };
}

export type RemoteDesktopService = ReturnType<typeof createRemoteDesktopService>;
