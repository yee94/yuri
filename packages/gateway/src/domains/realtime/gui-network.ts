import net from 'node:net';
import type { GatewayRouter, GatewayWebSocket, RouteContext, WsUpgradeRejection } from '../../core/router.ts';

export const GUI_NETWORK_WS_PATH = '/api/gui-network/ws';
export const GUI_NETWORK_CHUNK_BYTES = 16 * 1024;
export const GUI_NETWORK_WINDOW_BYTES = 128 * 1024;
export const GUI_NETWORK_MAX_STREAMS = 32;
export const GUI_NETWORK_MAX_CONNECTIONS = 8;

const MAX_BUFFERED_BYTES = GUI_NETWORK_MAX_STREAMS * GUI_NETWORK_WINDOW_BYTES;
const CONNECT_TIMEOUT_MS = 15_000;
const TCP_IDLE_TIMEOUT_MS = 120_000;
const CLIENT_SILENCE_MS = 60_000;
const SWEEP_INTERVAL_MS = 20_000;
const PONG_FRAME = '{"type":"pong"}';

export interface GuiNetworkServiceDeps {
  /** Whether UI password authentication is enabled (allows cookie / owner-session URL tokens). */
  readonly isPasswordAuthEnabled: () => boolean;
  /** Returns the gateway's active loopback HTTP port for `ready.httpOrigin`, or null when portless. */
  readonly getLocalPort: () => number | null;
  /** Periodic revocation check for paired/bearer clients. Defaults to active. */
  readonly isClientActive?: (clientId: string) => boolean | Promise<boolean>;
  readonly maxConnections?: number;
  readonly sweepIntervalMs?: number;
  readonly clientSilenceMs?: number;
}

interface TcpStream {
  readonly id: number;
  readonly socket: net.Socket;
  connected: boolean;
  fin: boolean;
  pending: number;
  credit: number;
  connectTimer: ReturnType<typeof setTimeout> | null;
}

interface ActiveGuiNetworkConnection {
  readonly ws: GatewayWebSocket;
  readonly clientId: string | undefined;
  readonly streams: Map<number, TcpStream>;
  lastSeen: number;
  closed: boolean;
  readonly closeStream: (id: number, notify?: boolean) => void;
  readonly cleanup: () => void;
  readonly invalid: () => void;
  readonly pump: (stream: TcpStream) => void;
  readonly sendJson: (value: Record<string, unknown>) => void;
  readonly sendRaw: (value: string | Uint8Array) => void;
}

function isAuthorizedGuiNetworkAuth(auth: RouteContext['auth'], passwordAuthEnabled: boolean): boolean {
  if (!auth?.authenticated) return false;
  if (auth.clientId) return true;
  if (!passwordAuthEnabled) return false;
  return auth.method === 'cookie' || auth.method === 'url-token';
}

function toBufferView(data: Uint8Array): Buffer {
  return Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * Authenticated, origin-checked TCP multiplexer for mobile WebView & Electron Browser
 * HTML/GUI network egress (`/api/gui-network/ws`). Website bytes stay opaque: the Host
 * dials TCP and enforces strict per-stream credit flow control while TLS and cookies stay
 * browser-owned.
 */
export function createGuiNetworkService(deps: GuiNetworkServiceDeps) {
  const maxConnections = deps.maxConnections ?? GUI_NETWORK_MAX_CONNECTIONS;
  const sweepIntervalMs = deps.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
  const clientSilenceMs = deps.clientSilenceMs ?? CLIENT_SILENCE_MS;
  const isClientActive = deps.isClientActive ?? (() => true);

  const connections = new Set<ActiveGuiNetworkConnection>();
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  const stopSweepIfIdle = () => {
    if (connections.size === 0 && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  };

  const ensureSweepTimer = () => {
    if (sweepTimer || sweepIntervalMs <= 0) return;
    sweepTimer = setInterval(() => {
      const now = Date.now();
      for (const conn of [...connections]) {
        if (conn.closed) continue;
        if (now - conn.lastSeen > clientSilenceMs) {
          try {
            conn.ws.close(1001, 'idle_timeout');
          } catch {
            // ignore already closed socket
          }
          conn.cleanup();
          continue;
        }
        if (conn.clientId) {
          const clientId = conn.clientId;
          void Promise.resolve(isClientActive(clientId))
            .then((active) => {
              if (!active && !conn.closed) {
                try {
                  conn.ws.close(4001, 'authentication_required');
                } catch {
                  // ignore already closed socket
                }
                conn.cleanup();
              }
            })
            .catch(() => {
              if (!conn.closed) {
                try {
                  conn.ws.close(1011, 'auth_check_failed');
                } catch {
                  // ignore already closed socket
                }
                conn.cleanup();
              }
            });
        }
      }
      stopSweepIfIdle();
    }, sweepIntervalMs);
    sweepTimer.unref?.();
  };

  const authorize = (ctx: RouteContext): WsUpgradeRejection | null => {
    if (!isAuthorizedGuiNetworkAuth(ctx.auth, deps.isPasswordAuthEnabled())) {
      return { status: 401, reason: 'Unauthorized' };
    }
    if (stopped || connections.size >= maxConnections) {
      return { status: 503, reason: 'Service Unavailable' };
    }
    return null;
  };

  const channel = {
      open(ws: GatewayWebSocket, clientId?: string) {
        if (stopped || connections.size >= maxConnections) {
          ws.close(1013, 'capacity_exceeded');
          return;
        }

        const streams = new Map<number, TcpStream>();
        const conn: ActiveGuiNetworkConnection = {
          ws,
          clientId,
          streams,
          lastSeen: Date.now(),
          closed: false,
          sendRaw(value) {
            if (conn.closed) return;
            if ((ws.getBufferedAmount?.() ?? 0) > MAX_BUFFERED_BYTES) {
              try {
                ws.close(1009, 'backpressure');
              } catch {
                // ignore
              }
              conn.cleanup();
              return;
            }
            const ok = ws.send(value);
            if (ok === false && !conn.closed) {
              try {
                ws.close(1009, 'backpressure');
              } catch {
                // ignore
              }
              conn.cleanup();
            }
          },
          sendJson(value) {
            conn.sendRaw(JSON.stringify(value));
          },
          closeStream(id, notify = true) {
            const stream = streams.get(id);
            if (!stream) return;
            streams.delete(id);
            if (stream.connectTimer) {
              clearTimeout(stream.connectTimer);
              stream.connectTimer = null;
            }
            stream.socket.destroy();
            if (notify && !conn.closed) {
              conn.sendJson({ type: 'close', id });
            }
          },
          cleanup() {
            if (conn.closed) return;
            conn.closed = true;
            connections.delete(conn);
            for (const id of [...streams.keys()]) {
              conn.closeStream(id, false);
            }
            stopSweepIfIdle();
          },
          invalid() {
            if (conn.closed) return;
            try {
              ws.close(1008, 'invalid_message');
            } catch {
              // ignore
            }
            conn.cleanup();
          },
          pump(stream) {
            if (conn.closed || !stream.connected || streams.get(stream.id) !== stream) return;
            while (stream.credit > 0 && !conn.closed) {
              const available = Math.min(stream.socket.readableLength, GUI_NETWORK_CHUNK_BYTES, stream.credit);
              if (!available) {
                // Trigger EOF/'end' propagation after draining buffered bytes on Node/Bun streams.
                stream.socket.read(0);
                break;
              }
              const bytes = stream.socket.read(available) as Buffer | null;
              if (!bytes || bytes.length === 0) break;
              stream.credit -= bytes.length;
              const frame = Buffer.allocUnsafe(bytes.length + 4);
              frame.writeUInt32BE(stream.id, 0);
              bytes.copy(frame, 4);
              conn.sendRaw(frame);
            }
          },
        };

        ws.data.guiNetworkConn = conn;
        connections.add(conn);
        ensureSweepTimer();

        const port = deps.getLocalPort();
        const ready: Record<string, unknown> = {
          type: 'ready',
          version: 1,
          chunk: GUI_NETWORK_CHUNK_BYTES,
          window: GUI_NETWORK_WINDOW_BYTES,
          streams: GUI_NETWORK_MAX_STREAMS,
          ...(typeof port === 'number' && Number.isInteger(port) && port > 0
            ? { httpOrigin: `http://localhost:${port}` }
            : {}),
        };
        conn.sendJson(ready);
      },

      message(ws: GatewayWebSocket, data: string | Uint8Array) {
        const conn = ws.data.guiNetworkConn as ActiveGuiNetworkConnection | undefined;
        if (!conn || conn.closed) return;
        conn.lastSeen = Date.now();

        if (typeof data !== 'string') {
          const bytes = toBufferView(data);
          if (bytes.length <= 4 || bytes.length > GUI_NETWORK_CHUNK_BYTES + 4) {
            conn.invalid();
            return;
          }
          const id = bytes.readUInt32BE(0);
          const stream = conn.streams.get(id);
          if (!stream) return;
          const length = bytes.length - 4;
          if (!stream.connected || stream.fin || stream.pending + length > GUI_NETWORK_WINDOW_BYTES) {
            conn.invalid();
            return;
          }
          stream.pending += length;
          stream.socket.write(bytes.subarray(4), () => {
            stream.pending -= length;
            if (!conn.closed && conn.streams.get(id) === stream) {
              conn.sendJson({ type: 'credit', id, bytes: length });
            }
          });
          return;
        }

        if (Buffer.byteLength(data, 'utf8') > GUI_NETWORK_CHUNK_BYTES + 4) {
          conn.invalid();
          return;
        }

        let message: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(data);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            conn.invalid();
            return;
          }
          message = parsed as Record<string, unknown>;
        } catch {
          conn.invalid();
          return;
        }

        if (message.type === 'ping') {
          conn.sendRaw(PONG_FRAME);
          return;
        }

        const id = message.id;
        if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0 || id > 0xffffffff) {
          conn.invalid();
          return;
        }

        if (message.type === 'open') {
          const { hostname, port } = message;
          if (
            conn.streams.has(id) ||
            conn.streams.size >= GUI_NETWORK_MAX_STREAMS ||
            typeof hostname !== 'string' ||
            (ws.data.swarmPreview === true && (!['localhost', '127.0.0.1', '::1'].includes(hostname) || port === deps.getLocalPort())) ||
            hostname.length === 0 ||
            hostname.length > 253 ||
            /[\s/\\@\0]/.test(hostname) ||
            typeof port !== 'number' ||
            !Number.isInteger(port) ||
            port < 1 ||
            port > 65535
          ) {
            conn.invalid();
            return;
          }

          const socket = new net.Socket({ allowHalfOpen: true });
          const stream: TcpStream = {
            id,
            socket,
            connected: false,
            fin: false,
            pending: 0,
            credit: GUI_NETWORK_WINDOW_BYTES,
            connectTimer: setTimeout(() => conn.closeStream(id, true), CONNECT_TIMEOUT_MS),
          };
          stream.connectTimer?.unref?.();
          conn.streams.set(id, stream);

          socket.setNoDelay(true);
          socket.setTimeout(TCP_IDLE_TIMEOUT_MS, () => conn.closeStream(id, true));
          socket.on('error', () => conn.closeStream(id, true));
          socket.on('close', () => conn.closeStream(id, true));
          socket.on('readable', () => conn.pump(stream));
          socket.on('end', () => {
            if (!conn.closed && conn.streams.get(id) === stream) {
              conn.sendJson({ type: 'fin', id });
            }
          });
          socket.connect({ host: hostname, port }, () => {
            if (conn.closed || conn.streams.get(id) !== stream) {
              socket.destroy();
              return;
            }
            if (stream.connectTimer) {
              clearTimeout(stream.connectTimer);
              stream.connectTimer = null;
            }
            stream.connected = true;
            conn.sendJson({ type: 'opened', id, credit: GUI_NETWORK_WINDOW_BYTES });
            conn.pump(stream);
          });
          return;
        }

        const stream = conn.streams.get(id);
        if (!stream) return;

        if (message.type === 'close') {
          conn.closeStream(id, false);
          return;
        }
        if (message.type === 'fin' && !stream.fin) {
          stream.fin = true;
          stream.socket.end();
          return;
        }
        if (
          message.type === 'credit' &&
          typeof message.bytes === 'number' &&
          Number.isInteger(message.bytes) &&
          message.bytes > 0 &&
          stream.credit + message.bytes <= GUI_NETWORK_WINDOW_BYTES
        ) {
          stream.credit += message.bytes;
          conn.pump(stream);
          return;
        }

        conn.invalid();
      },

      close(ws: GatewayWebSocket) {
        const conn = ws.data.guiNetworkConn as ActiveGuiNetworkConnection | undefined;
        conn?.cleanup();
      },
  };
  const register = (router: GatewayRouter) => {
    router.ws(GUI_NETWORK_WS_PATH, {
      ...channel, authorize,
      open(ws, ctx) {
        if (!isAuthorizedGuiNetworkAuth(ctx.auth, deps.isPasswordAuthEnabled())) return ws.close(4001, 'authentication_required');
        channel.open(ws, ctx.auth?.clientId);
      },
    });
  };

  const disconnectClient = (clientId: string) => {
    for (const conn of [...connections]) {
      if (conn.clientId === clientId && !conn.closed) {
        try {
          conn.ws.close(4001, 'authentication_required');
        } catch {
          // ignore
        }
        conn.cleanup();
      }
    }
  };

  const stop = () => {
    stopped = true;
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    for (const conn of [...connections]) {
      try {
        conn.ws.close(1001, 'server_stopping');
      } catch {
        // ignore
      }
      conn.cleanup();
    }
  };

  return {
    channel,
    register,
    disconnectClient,
    stop,
    connectionCount: () => connections.size,
  };
}

export type GuiNetworkService = ReturnType<typeof createGuiNetworkService>;
