import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Effect, Exit, Fiber, Layer, Scope, Stream } from 'effect';
import {
  buildGatewayConfig,
  GatewayConfig,
  GatewayConfigLive,
  type GatewayConfigData,
} from './core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive, type CanonicalEventBusService } from './core/event-bus.ts';
import { runLegacyMigration, type LegacyMigrationSources } from './core/legacy-migration.ts';
import { NativeEngine, NativeEngineLive, type NativeEngineService } from './core/native-engine.ts';
import {
  GatewayRouter,
  isAllowedWsPath,
  isSsePath,
  RouteTier,
  type GatewayWebSocket,
  type RouteContext,
} from './core/router.ts';
import { SqliteManagerLive } from './core/sqlite.ts';
import {
  AssistantsAndAutomationLive,
  assistantsAndAutomationServices,
  AssistantsPorts,
  AutomationPorts,
  registerAssistantsAndAutomationRoutes,
  type AssistantExecutorPort,
  type AssistantsAndAutomationServices,
} from './domains/assistants/index.ts';
import { httpError } from './domains/auth/http.ts';
import { isNetworkExposedBindHost } from './domains/auth/security.ts';
import {
  assertSafeBindHost,
  AuthSecurityService,
  AuthSecurityServiceLive,
  createAuthMiddleware,
  registerAuthRoutes,
  type AuthSecurity,
} from './domains/auth/service.ts';
import {
  NotificationsService,
  NotificationsServiceLive,
  registerNotificationRoutes,
  type Notifications,
} from './domains/notifications/service.ts';
import {
  RealtimeService,
  RealtimeServiceLive,
  registerRealtimeRoutes,
  type Realtime,
} from './domains/realtime/service.ts';
import {
  registerRelayRoutes,
  RelayHostService,
  RelayHostServiceLive,
  type RelayHost,
} from './domains/relay/service.ts';
import {
  registerSessionRoutes,
  sessionDomainServices,
  SessionsDomainLive,
  SessionUpstreamLive,
  type SessionDomainServices,
} from './domains/sessions/index.ts';
import {
  WorkspaceConfigOps,
  WorkspaceConfigOpsLive,
  type WorkspaceConfigOpsOptions,
  type WorkspaceConfigOpsRegistration,
} from './domains/workspace/index.ts';
import {
  makeYuriPluginHostLive,
  YuriPluginHost,
  type YuriPluginHostOptions,
  type YuriPluginHostService,
} from './plugins/plugin-host.ts';
import {
  makeRuntimeSupervisorLive,
  registerRuntimeRoutes,
  RuntimeSupervisor,
  type RuntimeSupervisorOptions,
  type RuntimeSupervisorService,
} from './runtime/supervisor.ts';

export interface StartGatewayServerOptions extends Partial<GatewayConfigData> {
  /** Set false to run portless in-process (ideal for tests and embedded use). Defaults to true. */
  readonly listen?: boolean;
  readonly attachSignals?: boolean;
  readonly exitOnShutdown?: boolean;
  /** Compatibility with existing shared UI that reuses URL tokens across SSE/WS. Defaults to false. */
  readonly urlTokenSingleUse?: boolean;
  /** Trust X-Forwarded-For only behind a known reverse proxy. Defaults to false. */
  readonly trustProxy?: boolean;
  /** Optional static dist directory for non-apiOnly SPA serving. */
  readonly staticDistDir?: string;
  /** Optional contact assistant executor override (otherwise bridges via built-in OpenCode turns). */
  readonly assistantExecutor?: AssistantExecutorPort;
  /** Host-injected desktop adapters (parity with StartWebUiServerOptions). */
  readonly remoteConnectionsAdapter?: {
    readonly list: () => Promise<unknown>;
    readonly setup: (input: { id?: string; sshCommand?: string; nickname?: string }) => Promise<unknown>;
    readonly pair: (input: { id?: string; relayUrl?: string; label?: string }) => Promise<unknown>;
  };
  readonly getHostUpdateVersion?: () => string;
  readonly getIsWindowFocused?: () => boolean;
  readonly runtimeOptions?: RuntimeSupervisorOptions;
  readonly pluginHostOptions?: YuriPluginHostOptions;
  readonly workspaceOptions?: WorkspaceConfigOpsOptions;
  /** Interval in ms for background MessageQueue dispatch loop; defaults to 1500ms (0 disables). */
  readonly messageQueueDispatchIntervalMs?: number;
  /** Optional explicit legacy source directories for automatic first-launch migration (tests). */
  readonly legacyMigrationSources?: LegacyMigrationSources;
}

export interface GatewayServerController {
  readonly config: GatewayConfigData;
  readonly router: GatewayRouter;
  readonly supervisor: RuntimeSupervisorService;
  readonly pluginHost: YuriPluginHostService;
  readonly eventBus: CanonicalEventBusService;
  readonly nativeEngine: NativeEngineService;
  readonly auth: AuthSecurity;
  readonly realtime: Realtime;
  readonly notifications: Notifications;
  readonly relay: RelayHost;
  readonly sessions: SessionDomainServices;
  readonly assistants: AssistantsAndAutomationServices;
  readonly getPort: () => number | null;
  readonly getOpenCodePort: () => number | null;
  readonly isReady: () => boolean;
  readonly isBuiltinOpenCode: () => boolean;
  readonly nativeEngineMode: () => 'rust-ffi' | 'ts-fallback';
  readonly fetch: (request: Request) => Promise<Response>;
  readonly mintOutsideFileGrant: (
    targetPath: string,
    scopes?: Array<'stat' | 'read' | 'raw'>,
  ) => Promise<{ path: string; outsideFileGrant: string; expiresAt: number }>;
  readonly ensureDesktopLocalClientToken: (existing?: string) => Promise<string>;
  readonly restartOpenCode: () => Promise<void>;
  readonly hostUpdates: {
    readonly get: (channel?: 'stable' | 'beta') => Promise<unknown>;
    readonly start: (request: {
      version: string;
      channel: 'stable' | 'beta';
      planId: string;
      allowDowngrade?: boolean;
    }) => Promise<unknown>;
    readonly isBusy: () => boolean;
    readonly progress: (percent: number) => void;
  };
  readonly stop: (options?: { exitProcess?: boolean; forceCloseConnections?: boolean }) => Promise<void>;
}

interface ActiveListener {
  readonly port: number;
  readonly close: () => Promise<void>;
}

const INTERNAL_PROXY_HEADER = 'x-yuri-internal-proxy';
const INTERNAL_PROXY_AUTH_HEADER = 'x-yuri-internal-proxy-auth';
const INTERNAL_PROXY_CLIENT_HEADER = 'x-yuri-internal-proxy-client';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_WS_CONTROL_PAYLOAD_BYTES = 125;
const MAX_WS_FRAME_OVERHEAD_BYTES = 14;
const MAX_WS_BUFFER_BYTES = MAX_WS_MESSAGE_BYTES + MAX_WS_FRAME_OVERHEAD_BYTES;
const ALLOWED_INTERNAL_AUTH_METHODS = new Set(['cookie', 'bearer', 'pairing', 'loopback', 'url-token']);

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function createSerializedLock(): <T>(work: () => Promise<T> | T) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T> | T): Promise<T> => {
    const next = chain.then(() => work(), () => work());
    chain = next.catch(() => {});
    return next;
  };
}

function normalizeLoopbackHost(host: string): string {
  const h = host.trim();
  if (!h || h === '0.0.0.0') return '127.0.0.1';
  if (h === '::' || h === '[::]') return '[::1]';
  if (h.includes(':') && !h.startsWith('[')) return `[${h}]`;
  return h;
}

function isPrivateLanIpv4(address: string): boolean {
  if (address.startsWith('192.168.') || address.startsWith('10.')) return true;
  const match = /^172\.(\d+)\./.exec(address);
  if (!match) return false;
  const second = Number(match[1]);
  return second >= 16 && second <= 31;
}

function resolveDirectCandidateUrls(bindHost: string, port: number): string[] {
  if (!isNetworkExposedBindHost(bindHost) || !Number.isFinite(port) || port <= 0) {
    return [];
  }
  const normalized = bindHost.trim().replace(/^\[|\]$/g, '');
  if (normalized !== '0.0.0.0' && normalized !== '::' && normalized !== '') {
    const hostPart = normalized.includes(':') ? `[${normalized}]` : normalized;
    return [`http://${hostPart}:${port}`];
  }
  const privateIps: string[] = [];
  const otherIps: string[] = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== 'IPv4' || !entry.address) continue;
      if (entry.address.startsWith('169.254.')) continue;
      if (isPrivateLanIpv4(entry.address)) privateIps.push(entry.address);
      else otherIps.push(entry.address);
    }
  }
  return [...new Set([...privateIps, ...otherIps])].map((ip) => `http://${ip}:${port}`);
}

function normalizeUpstreamApiPath(rawPath: string): string {
  const trimmed = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  if (trimmed === '/api' || trimmed.startsWith('/api/')) return trimmed;
  return `/api${trimmed}`;
}

function timingSafeTextEqual(expected: string, actual: string | null): boolean {
  if (!actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function resolveInternalProxyAuth(secret: string, headers: Headers): RouteContext['auth'] | null {
  if (!timingSafeTextEqual(secret, headers.get(INTERNAL_PROXY_HEADER))) return null;
  const rawMethod = headers.get(INTERNAL_PROXY_AUTH_HEADER)?.trim() ?? '';
  // Fail closed to least-privileged url-token scope if the carried auth method is missing or unrecognized.
  const method = (ALLOWED_INTERNAL_AUTH_METHODS.has(rawMethod) ? rawMethod : 'url-token') as NonNullable<
    RouteContext['auth']
  >['method'];
  const clientId = headers.get(INTERNAL_PROXY_CLIENT_HEADER)?.trim() || undefined;
  return {
    authenticated: true,
    method,
    ...(clientId ? { clientId } : {}),
  };
}

function truncateUtf8Bytes(text: string, maxBytes: number): Buffer {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end);
}

function isPreviewProxySelfAuthenticated(ctx: RouteContext): boolean {
  if (!ctx.url.pathname.startsWith('/api/preview/proxy/')) return false;
  if (ctx.query.has('yuri_preview_token')) return true;
  const cookie = ctx.headers.get('cookie') ?? '';
  if (/(?:^|;\s*)yuri_preview_token=[^;\s]+/.test(cookie)) return true;
  if (/^\/api\/preview\/proxy\/[^/]+\/_file\/[^/]+\/[^/]+\//.test(ctx.url.pathname)) return true;
  return false;
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function attachNodeWebSocket(
  socket: net.Socket,
  ctx: RouteContext,
  handler: NonNullable<ReturnType<GatewayRouter['matchWs']>>['handler'],
  wsKey: string,
  head?: Buffer,
): void {
  const accept = crypto.createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );

  let closed = false;
  let chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let pendingFrameLen: number | null = null;
  let fragOpcode: 0x1 | 0x2 | null = null;
  let fragChunks: Buffer[] = [];
  let fragBytes = 0;
  const bag: Record<string, unknown> = {};
  const wrapper: GatewayWebSocket = {
    id: `ws_${crypto.randomBytes(6).toString('hex')}`,
    path: ctx.url.pathname,
    data: bag,
    send(data) {
      if (closed || socket.destroyed) return;
      const isText = typeof data === 'string';
      const payload = isText ? Buffer.from(data, 'utf8') : Buffer.from(data);
      try {
        socket.write(encodeWsFrame(isText ? 0x1 : 0x2, payload));
      } catch {
        // ignore broken pipe
      }
    },
    close(code = 1000, reason = '') {
      if (closed) return;
      closed = true;
      chunks = [];
      bufferedBytes = 0;
      fragChunks = [];
      fragBytes = 0;
      if (!socket.destroyed) {
        const reasonBuf = truncateUtf8Bytes(reason, 123);
        const body = Buffer.alloc(2 + reasonBuf.length);
        body.writeUInt16BE(code, 0);
        reasonBuf.copy(body, 2);
        try {
          socket.write(encodeWsFrame(0x8, body));
          socket.end();
        } catch {
          socket.destroy();
        }
      }
      void handler.close?.(wrapper, code, reason);
    },
  };

  const failProtocol = (code: number, reason: string) => {
    wrapper.close(code, reason);
  };

  const onData = (chunk: Buffer) => {
    if (closed || chunk.length === 0) return;
    if (bufferedBytes + chunk.length > MAX_WS_BUFFER_BYTES) {
      failProtocol(1009, 'Message too big');
      return;
    }
    chunks.push(chunk);
    bufferedBytes += chunk.length;
    if (pendingFrameLen !== null && bufferedBytes < pendingFrameLen) {
      return;
    }

    let buffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bufferedBytes);
    chunks = [];
    bufferedBytes = 0;
    pendingFrameLen = null;

    let pos = 0;
    while (!closed && buffer.length - pos >= 2) {
      const b0 = buffer[pos]!;
      const b1 = buffer[pos + 1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;

      if (rsv !== 0) {
        failProtocol(1002, 'Reserved bits must be zero');
        return;
      }
      const isControl = opcode >= 0x8;
      const isValidOpcode =
        opcode === 0x0 || opcode === 0x1 || opcode === 0x2 || opcode === 0x8 || opcode === 0x9 || opcode === 0xa;
      if (!isValidOpcode) {
        failProtocol(1002, 'Unsupported opcode');
        return;
      }
      if (!masked) {
        failProtocol(1002, 'Client frames must be masked');
        return;
      }

      let payloadLen = b1 & 0x7f;
      let headerLen = 2;
      if (payloadLen === 126) {
        if (buffer.length - pos < 4) {
          pendingFrameLen = 4;
          break;
        }
        payloadLen = buffer.readUInt16BE(pos + 2);
        headerLen = 4;
      } else if (payloadLen === 127) {
        if (buffer.length - pos < 10) {
          pendingFrameLen = 10;
          break;
        }
        if ((buffer[pos + 2]! & 0x80) !== 0) {
          failProtocol(1002, 'Invalid 64-bit payload length');
          return;
        }
        const bigLen = buffer.readBigUInt64BE(pos + 2);
        if (bigLen > BigInt(MAX_WS_MESSAGE_BYTES)) {
          failProtocol(1009, 'Message too big');
          return;
        }
        payloadLen = Number(bigLen);
        headerLen = 10;
      }

      if (payloadLen > MAX_WS_MESSAGE_BYTES) {
        failProtocol(1009, 'Message too big');
        return;
      }
      if (isControl && (!fin || payloadLen > MAX_WS_CONTROL_PAYLOAD_BYTES)) {
        failProtocol(1002, 'Invalid control frame');
        return;
      }

      const frameLen = headerLen + 4 + payloadLen;
      if (buffer.length - pos < frameLen) {
        pendingFrameLen = frameLen;
        break;
      }

      const maskStart = pos + headerLen;
      const dataStart = maskStart + 4;
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i += 1) {
        payload[i] = buffer[dataStart + i]! ^ buffer[maskStart + (i & 3)]!;
      }
      pos += frameLen;

      if (opcode === 0x8) {
        if (payload.length === 1) {
          failProtocol(1002, 'Invalid close frame payload');
          return;
        }
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        wrapper.close(code, reason);
        return;
      }
      if (opcode === 0x9) {
        if (!socket.destroyed) {
          try {
            socket.write(encodeWsFrame(0xa, payload));
          } catch {
            // ignore broken pipe
          }
        }
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      if (opcode === 0x0) {
        if (fragOpcode === null) {
          failProtocol(1002, 'Unexpected continuation frame');
          return;
        }
        if (fragBytes + payload.length > MAX_WS_MESSAGE_BYTES) {
          failProtocol(1009, 'Fragmented message too big');
          return;
        }
        fragChunks.push(payload);
        fragBytes += payload.length;
        if (fin) {
          const full = fragChunks.length === 1 ? fragChunks[0]! : Buffer.concat(fragChunks, fragBytes);
          const kind = fragOpcode;
          fragOpcode = null;
          fragChunks = [];
          fragBytes = 0;
          if (kind === 0x1) {
            void handler.message?.(wrapper, full.toString('utf8'));
          } else {
            void handler.message?.(wrapper, new Uint8Array(full));
          }
        }
        continue;
      }

      // Data frame (0x1 text or 0x2 binary)
      if (fragOpcode !== null) {
        failProtocol(1002, 'Interleaved data frame during fragmentation');
        return;
      }
      if (fin) {
        if (opcode === 0x1) {
          void handler.message?.(wrapper, payload.toString('utf8'));
        } else {
          void handler.message?.(wrapper, new Uint8Array(payload));
        }
      } else {
        fragOpcode = opcode;
        fragChunks = [payload];
        fragBytes = payload.length;
      }
    }

    if (!closed && pos < buffer.length) {
      const remaining = pos === 0 ? buffer : buffer.subarray(pos);
      chunks = [remaining];
      bufferedBytes = remaining.length;
    }
  };

  socket.on('data', onData);

  socket.on('close', () => {
    if (!closed) {
      closed = true;
      void handler.close?.(wrapper, 1006, '');
    }
  });
  socket.on('error', () => {
    if (!closed) {
      closed = true;
      void handler.close?.(wrapper, 1006, 'socket_error');
    }
  });

  void handler.open?.(wrapper, ctx);
  if (head && head.length > 0 && !closed) {
    onData(head);
  }
}

function registerStaticAndSpaRoutes(router: GatewayRouter, distDir: string): void {
  const resolvedDist = path.resolve(distDir);
  if (!fs.existsSync(resolvedDist) || !fs.statSync(resolvedDist).isDirectory()) return;
  const indexHtmlPath = path.join(resolvedDist, 'index.html');

  router.get(
    '/*',
    (ctx) =>
      Effect.sync(() => {
        if (ctx.url.pathname.startsWith('/api/') || ctx.url.pathname === '/api') {
          return Response.json({ error: 'Not Found', path: ctx.url.pathname }, { status: 404 });
        }
        const rel = ctx.url.pathname.replace(/^\/+/, '');
        const candidate = rel ? path.resolve(resolvedDist, rel) : indexHtmlPath;
        if (
          candidate.startsWith(resolvedDist + path.sep) &&
          fs.existsSync(candidate) &&
          fs.statSync(candidate).isFile()
        ) {
          const ext = path.extname(candidate).toLowerCase();
          return new Response(fs.readFileSync(candidate), {
            status: 200,
            headers: {
              'Content-Type': MIME_BY_EXT[ext] ?? 'application/octet-stream',
              'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
            },
          });
        }
        if (fs.existsSync(indexHtmlPath)) {
          return new Response(fs.readFileSync(indexHtmlPath), {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-cache',
            },
          });
        }
        return Response.json({ error: 'Not Found' }, { status: 404 });
      }),
    RouteTier.SPA_FALLBACK,
  );
}

async function startBunListener(
  host: string,
  port: number,
  router: GatewayRouter,
  auth: AuthSecurity,
  peerIps: WeakMap<Request, string>,
  internalProxySecret: string,
): Promise<ActiveListener> {
  const BunGlobal = (globalThis as Record<string, unknown>).Bun as {
    serve: (opts: Record<string, unknown>) => {
      port: number;
      stop: (force?: boolean) => void;
      requestIP?: (req: Request) => { address?: string } | null;
    };
  };

  type WsData = {
    id: string;
    path: string;
    ctx: RouteContext;
    handler: NonNullable<ReturnType<GatewayRouter['matchWs']>>['handler'];
    bag: Record<string, unknown>;
  };

  const server = BunGlobal.serve({
    hostname: host,
    port,
    idleTimeout: 120,
    async fetch(
      request: Request,
      srv: {
        upgrade: (req: Request, opts: { data: WsData }) => boolean;
        requestIP?: (req: Request) => { address?: string } | null;
      },
    ) {
      const peerAddr = srv.requestIP?.(request)?.address;
      if (peerAddr) peerIps.set(request, peerAddr);

      const url = new URL(request.url);
      if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        if (!isAllowedWsPath(url.pathname)) {
          return Response.json({ error: 'WebSocket path not allowed' }, { status: 403 });
        }
        const matched = router.matchWs(url.pathname);
        if (!matched) {
          return Response.json({ error: 'WebSocket endpoint not found' }, { status: 404 });
        }
        const internalAuth = resolveInternalProxyAuth(internalProxySecret, request.headers);
        let authInfo: RouteContext['auth'];
        if (internalAuth) {
          authInfo = internalAuth;
        } else {
          const authResult = await auth.authorizeUpgrade(request);
          if (!authResult.ok) {
            return Response.json({ error: authResult.reason, code: 'WS_UNAUTHORIZED' }, { status: authResult.status });
          }
          authInfo = authResult.auth;
        }
        const ctx: RouteContext = {
          request,
          url,
          params: matched.params,
          query: url.searchParams,
          headers: request.headers,
          auth: authInfo,
        };
        const upgraded = srv.upgrade(request, {
          data: {
            id: `ws_${crypto.randomBytes(6).toString('hex')}`,
            path: url.pathname,
            ctx,
            handler: matched.handler,
            bag: {},
          },
        });
        if (upgraded) return undefined as unknown as Response;
        return Response.json({ error: 'WebSocket upgrade failed' }, { status: 400 });
      }
      return Effect.runPromise(router.handle(request));
    },
    websocket: {
      open(ws: { data: WsData; send: (d: string | Uint8Array) => void; close: (c?: number, r?: string) => void }) {
        const wrapper: GatewayWebSocket = {
          id: ws.data.id,
          path: ws.data.path,
          send: (data) => ws.send(data),
          close: (code, reason) => ws.close(code, reason),
          data: ws.data.bag,
        };
        void ws.data.handler.open?.(wrapper, ws.data.ctx);
      },
      message(
        ws: { data: WsData; send: (d: string | Uint8Array) => void; close: (c?: number, r?: string) => void },
        message: string | Uint8Array,
      ) {
        const wrapper: GatewayWebSocket = {
          id: ws.data.id,
          path: ws.data.path,
          send: (data) => ws.send(data),
          close: (code, reason) => ws.close(code, reason),
          data: ws.data.bag,
        };
        void ws.data.handler.message?.(wrapper, message);
      },
      close(
        ws: { data: WsData; send: (d: string | Uint8Array) => void; close: (c?: number, r?: string) => void },
        code: number,
        reason: string,
      ) {
        const wrapper: GatewayWebSocket = {
          id: ws.data.id,
          path: ws.data.path,
          send: (data) => ws.send(data),
          close: (c, r) => ws.close(c, r),
          data: ws.data.bag,
        };
        void ws.data.handler.close?.(wrapper, code, reason);
      },
    },
  });

  return {
    port: server.port,
    close: async () => {
      server.stop(true);
    },
  };
}

async function startNodeListener(
  host: string,
  port: number,
  router: GatewayRouter,
  auth: AuthSecurity,
  peerIps: WeakMap<Request, string>,
  internalProxySecret: string,
): Promise<ActiveListener> {
  const activeSockets = new Set<net.Socket>();

  const buildRequestHeaders = (raw: http.IncomingHttpHeaders): Headers => {
    const headers = new Headers();
    for (const [k, v] of Object.entries(raw)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else {
        headers.set(k, v);
      }
    }
    return headers;
  };

  const srv = http.createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host || `${normalizeLoopbackHost(host)}:${port}`}`;
      const url = new URL(req.url || '/', origin);
      const headers = buildRequestHeaders(req.headers);
      const method = (req.method || 'GET').toUpperCase();
      let body: Uint8Array | undefined;
      if (method !== 'GET' && method !== 'HEAD') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        if (chunks.length > 0) body = Buffer.concat(chunks);
      }
      const request = new Request(url.toString(), {
        method,
        headers,
        body: body ? (body as unknown as BodyInit) : undefined,
      });
      if (req.socket?.remoteAddress) {
        peerIps.set(request, req.socket.remoteAddress);
      }
      const response = await Effect.runPromise(router.handle(request));
      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      if (!response.body) {
        res.end();
        return;
      }
      const reader = response.body.getReader();
      req.on('close', () => {
        void reader.cancel().catch(() => {});
      });
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) res.write(value);
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      } else {
        res.end();
      }
    }
  });

  // Full RFC 6455 WebSocket upgrade support on Node.js runtime (zero `ws` dependency)
  srv.on('upgrade', async (req, socket, head) => {
    const netSocket = socket as net.Socket;
    activeSockets.add(netSocket);
    netSocket.once('close', () => activeSockets.delete(netSocket));

    const rejectUpgrade = (status: number, reason: string) => {
      if (netSocket.destroyed) return;
      try {
        netSocket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
      } finally {
        netSocket.destroy();
      }
    };

    try {
      const origin = `http://${req.headers.host || `${normalizeLoopbackHost(host)}:${port}`}`;
      const url = new URL(req.url || '/', origin);
      if (!isAllowedWsPath(url.pathname)) {
        rejectUpgrade(403, 'Forbidden');
        return;
      }
      const matched = router.matchWs(url.pathname);
      if (!matched) {
        rejectUpgrade(404, 'Not Found');
        return;
      }
      const wsKey = req.headers['sec-websocket-key'];
      if (typeof wsKey !== 'string' || !wsKey) {
        rejectUpgrade(400, 'Bad Request');
        return;
      }
      const headers = buildRequestHeaders(req.headers);
      const request = new Request(url.toString(), { method: 'GET', headers });
      if (req.socket?.remoteAddress) {
        peerIps.set(request, req.socket.remoteAddress);
      }
      const internalAuth = resolveInternalProxyAuth(internalProxySecret, headers);
      let authInfo: RouteContext['auth'];
      if (internalAuth) {
        authInfo = internalAuth;
      } else {
        const authResult = await auth.authorizeUpgrade(request);
        if (netSocket.destroyed) return;
        if (!authResult.ok) {
          rejectUpgrade(authResult.status, authResult.status === 403 ? 'Forbidden' : 'Unauthorized');
          return;
        }
        authInfo = authResult.auth;
      }
      if (netSocket.destroyed) return;
      const ctx: RouteContext = {
        request,
        url,
        params: matched.params,
        query: url.searchParams,
        headers,
        auth: authInfo,
      };
      attachNodeWebSocket(netSocket, ctx, matched.handler, wsKey, head);
    } catch {
      rejectUpgrade(500, 'Internal Server Error');
    }
  });

  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, host, () => resolve());
  });
  const addr = srv.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    port: actualPort,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of activeSockets) {
          try {
            s.destroy();
          } catch {
            // ignore
          }
        }
        activeSockets.clear();
        srv.close(() => resolve());
      }),
  };
}

export async function startGatewayServer(
  options: StartGatewayServerOptions = {},
): Promise<GatewayServerController> {
  // Unified exclusive settings lock shared across auth/relay AND config/projects/ops (prevents lost updates)
  const sharedSettingsLock = options.settingsPersistLock ?? createSerializedLock();
  const impliedBuiltin =
    options.opencodeMode === undefined &&
    options.opencodeBuiltinEnabled === undefined &&
    Boolean(
      options.runtimeOptions?.bootstrap ||
        options.runtimeOptions?.bundleModule ||
        options.runtimeOptions?.turnExecutor,
    );
  const config = buildGatewayConfig({
    ...options,
    ...(impliedBuiltin ? { opencodeMode: 'builtin' as const } : {}),
    settingsPersistLock: sharedSettingsLock,
  });

  // Enforce network bind safety BEFORE opening sockets or databases.
  assertSafeBindHost({
    host: config.host,
    uiPassword: config.uiPassword,
    allowUnauthenticatedLan: config.allowUnauthenticatedLan,
  });

  // Automatically migrate existing Electron Yuri + OpenCode state on first launch (idempotent, read-only on sources).
  await runLegacyMigration(config, options.legacyMigrationSources).catch((err) => {
    console.warn('[gateway] legacy migration skipped due to error:', err instanceof Error ? err.message : String(err));
  });

  // Hoisted mutable refs to avoid any TDZ or startup ordering hazards
  let activeListener: ActiveListener | null = null;
  let runtimeSupervisorRef: RuntimeSupervisorService | null = null;
  let eventBusRef: CanonicalEventBusService | null = null;
  let pluginHostRef: YuriPluginHostService | null = null;
  let workspaceRegRef: WorkspaceConfigOpsRegistration | null = null;
  let nativeEngineRef: NativeEngineService | null = null;
  let defaultOpenCodeReady = false;
  // Ephemeral in-memory proxy secret: never persisted to remote-clients.json and never survives restart
  const internalProxySecret = crypto.randomBytes(32).toString('base64url');
  const peerIps = new WeakMap<Request, string>();

  const router = new GatewayRouter();
  const scope = Effect.runSync(Scope.make());

  const builtinFetch: typeof globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    if (!runtimeSupervisorRef) {
      return Response.json({ error: 'Runtime supervisor not initialized' }, { status: 503 });
    }
    return Effect.runPromise(
      runtimeSupervisorRef.handleRuntimeRequest(runtimeSupervisorRef.defaultInstanceId(), req, url.pathname),
    );
  }) as typeof globalThis.fetch;

  const localGatewayFetch: typeof globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return Effect.runPromise(router.handle(req));
  }) as typeof globalThis.fetch;

  const baseLayer = Layer.mergeAll(
    GatewayConfigLive(config),
    SqliteManagerLive,
    NativeEngineLive.pipe(Layer.provide(GatewayConfigLive(config))),
  );

  const eventBusLayer = CanonicalEventBusLive.pipe(Layer.provide(baseLayer));
  const coreLayer = Layer.mergeAll(baseLayer, eventBusLayer);

  const supervisorLayer = makeRuntimeSupervisorLive(options.runtimeOptions).pipe(Layer.provide(coreLayer));
  const pluginHostLayer = makeYuriPluginHostLive(options.pluginHostOptions).pipe(
    Layer.provide(Layer.mergeAll(coreLayer, supervisorLayer)),
  );

  const authLayer = AuthSecurityServiceLive({
    urlTokenSingleUse: options.urlTokenSingleUse ?? false,
    trustProxy: options.trustProxy ?? false,
    // Return null when socket peer IP is unknown so noIpLimiter applies instead of polluting 127.0.0.1
    getClientIp: (req) => peerIps.get(req) ?? null,
    getDirectCandidateUrls: () => resolveDirectCandidateUrls(config.host, activeListener?.port ?? config.port),
    getHealthSnapshot: () => {
      const ready =
        config.opencodeMode === 'shared-service'
          ? (runtimeSupervisorRef?.isDefaultConnected() ?? defaultOpenCodeReady)
          : defaultOpenCodeReady;
      return {
        openCodeRunning: ready,
        isOpenCodeReady: ready,
        openCodeStarting: false,
        openCodeMode: config.opencodeMode,
        openCodePort: runtimeSupervisorRef?.getDefaultEndpoint()?.port ?? null,
        nativeEngineMode: nativeEngineRef?.mode ?? 'ts-fallback',
      };
    },
  }).pipe(Layer.provide(coreLayer));

  const realtimeLayer = RealtimeServiceLive.pipe(Layer.provide(coreLayer));

  const notificationsLayer = NotificationsServiceLive({
    loadSession: async (sessionId) => {
      const res = await builtinFetch(`http://opencode.internal/api/session/${encodeURIComponent(sessionId)}`);
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Error(`Failed to load session (${res.status})`);
      }
      const body = (await res.json()) as { data?: Record<string, unknown> } & Record<string, unknown>;
      const sess = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>;
      const location =
        sess.location && typeof sess.location === 'object' ? (sess.location as Record<string, unknown>) : undefined;
      return {
        id: sessionId,
        parentID: typeof sess.parentID === 'string' ? sess.parentID : null,
        title: typeof sess.title === 'string' ? sess.title : undefined,
        directory:
          typeof sess.directory === 'string'
            ? sess.directory
            : typeof location?.directory === 'string'
              ? location.directory
              : undefined,
      };
    },
    loadSessionInbox: async (sessionId, directory) => {
      const qs = directory ? `?directory=${encodeURIComponent(directory)}` : '';
      const res = await builtinFetch(
        `http://opencode.internal/api/session/${encodeURIComponent(sessionId)}/inbox${qs}`,
      ).catch(() => {
        throw httpError(503, 'Session delivery state unavailable');
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw httpError(res.status, detail || `Failed to read session inbox (${res.status})`);
      }
      const body = (await res.json().catch(() => null)) as { data?: unknown } | unknown[] | null;
      const items = Array.isArray(body)
        ? body
        : body && typeof body === 'object' && Array.isArray(body.data)
          ? body.data
          : null;
      if (!items) {
        throw httpError(502, 'Invalid session inbox payload');
      }
      return items;
    },
  }).pipe(Layer.provide(Layer.mergeAll(coreLayer, authLayer)));

  const relayLayer = RelayHostServiceLive({
    fetch: localGatewayFetch,
    getLocalPort: () => activeListener?.port ?? config.port,
  }).pipe(Layer.provide(Layer.mergeAll(coreLayer, authLayer)));

  const sessionUpstreamLayer = SessionUpstreamLive({
    apiBaseUrl: () => null,
    fetch: builtinFetch,
  });

  const sessionsLayer = SessionsDomainLive.pipe(
    Layer.provide(Layer.mergeAll(coreLayer, sessionUpstreamLayer)),
  );

  const extractTextFromParts = (parts: ReadonlyArray<Record<string, unknown>>): string =>
    parts
      .map((p) => (typeof p.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();

  const defaultContactExecutor: AssistantExecutorPort = {
    reply: async (input) => {
      if (options.assistantExecutor) {
        return options.assistantExecutor.reply(input);
      }
      if (input.signal.aborted) {
        throw Object.assign(new Error('Contact turn aborted'), { name: 'AbortError' });
      }
      const promptText = extractTextFromParts(input.parts);
      const assistantCfg = input.assistant as Record<string, unknown>;
      const directory =
        typeof assistantCfg.effectiveWorkspacePath === 'string' && assistantCfg.effectiveWorkspacePath.trim()
          ? assistantCfg.effectiveWorkspacePath.trim()
          : config.opencodeWorkspaceDir;
      const providerID = typeof assistantCfg.providerID === 'string' ? assistantCfg.providerID : undefined;
      const modelID = typeof assistantCfg.modelID === 'string' ? assistantCfg.modelID : undefined;
      const agent = typeof assistantCfg.agent === 'string' ? assistantCfg.agent : undefined;
      const variant = typeof assistantCfg.variant === 'string' ? assistantCfg.variant : undefined;

      const createRes = await builtinFetch('http://opencode.internal/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          location: { directory },
          directory,
          title: `Contact ${String(assistantCfg.name ?? assistantCfg.id ?? 'assistant')}`,
          metadata: { yuri: { assistant: { assistantID: String(assistantCfg.id ?? 'assistant') } } },
          ...(agent ? { agent } : {}),
          ...(providerID && modelID ? { model: { providerID, id: modelID, ...(variant ? { variant } : {}) } } : {}),
        }),
      });
      const created = (await createRes.json().catch(() => ({}))) as { id?: string; data?: { id?: string } };
      const sessionId = created.data?.id ?? created.id;
      if (!createRes.ok || !sessionId) {
        throw new Error(`Failed to initialize contact turn session (${createRes.status})`);
      }

      // Subscribe BEFORE POST /prompt so fast or synchronous turns never race past terminal events.
      type TurnResult = { outcome: 'completed' | 'failed' | 'interrupted'; errorMessage?: string };
      let terminalResult: TurnResult | null = null;
      let resolveTurn!: (outcome: TurnResult['outcome'], errorMessage?: string) => void;
      const turnDone = new Promise<TurnResult>((resolve) => {
        resolveTurn = (outcome, errorMessage) => {
          if (terminalResult) return;
          terminalResult = { outcome, errorMessage };
          resolve(terminalResult);
        };
      });

      let subFiber: Fiber.Fiber<void, never> | null = null;
      if (eventBusRef) {
        subFiber = Effect.runFork(
          eventBusRef.subscribe().pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                const eventSessionId =
                  event.sessionId ??
                  (typeof event.properties?.sessionID === 'string' ? event.properties.sessionID : undefined);
                if (eventSessionId !== sessionId) return;
                if (event.type === 'turn.completed' || event.type === 'session.execution.succeeded') {
                  resolveTurn('completed');
                } else if (event.type === 'turn.failed' || event.type === 'session.execution.failed') {
                  const err = event.properties?.error as { message?: string } | undefined;
                  resolveTurn('failed', err?.message ?? 'Contact turn failed');
                } else if (
                  event.type === 'turn.interrupted' ||
                  (event.type === 'session.execution.interrupted' && event.properties?.reason !== 'shutdown')
                ) {
                  resolveTurn('interrupted', 'Contact turn interrupted');
                }
              }),
            ),
          ),
        );
      }

      const onAbort = () => {
        void builtinFetch(`http://opencode.internal/api/session/${encodeURIComponent(sessionId)}/abort`, {
          method: 'POST',
        }).catch(() => {});
        resolveTurn('interrupted', 'Contact turn aborted');
      };
      input.signal.addEventListener('abort', onAbort, { once: true });

      const timeout = setTimeout(() => {
        void builtinFetch(`http://opencode.internal/api/session/${encodeURIComponent(sessionId)}/abort`, {
          method: 'POST',
        }).catch(() => {});
        resolveTurn('failed', 'Contact turn timed out');
      }, 120_000);
      timeout.unref?.();

      try {
        if (input.signal.aborted) {
          onAbort();
          throw Object.assign(new Error('Contact turn aborted'), { name: 'AbortError' });
        }
        const promptRes = await builtinFetch(
          `http://opencode.internal/api/session/${encodeURIComponent(sessionId)}/prompt`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              directory,
              text: promptText || ' ',
              parts: input.parts,
              ...(agent ? { agent } : {}),
              ...(providerID ? { providerID } : {}),
              ...(modelID ? { modelID } : {}),
              ...(variant ? { variant } : {}),
            }),
          },
        );
        if (!promptRes.ok) {
          throw new Error(`Contact prompt execution failed (${promptRes.status})`);
        }

        // Wait for async turn completion unless the runtime completed synchronously and session is already idle.
        if (!terminalResult && subFiber) {
          const activeRes = await builtinFetch('http://opencode.internal/api/session/active').catch(() => null);
          let isActive = true;
          if (activeRes?.ok) {
            const payload = (await activeRes.json().catch(() => null)) as {
              data?: Record<string, unknown> | string[];
            } | null;
            const active = payload?.data;
            if (Array.isArray(active)) isActive = active.includes(sessionId);
            else if (active && typeof active === 'object') isActive = Object.prototype.hasOwnProperty.call(active, sessionId);
          }
          if (isActive && !terminalResult) {
            await turnDone;
          }
        }
        const resolvedTurn = terminalResult as TurnResult | null;
        if (resolvedTurn?.outcome === 'interrupted') {
          throw Object.assign(new Error(resolvedTurn.errorMessage ?? 'Contact turn interrupted'), { name: 'AbortError' });
        }
        if (resolvedTurn?.outcome === 'failed') {
          throw new Error(resolvedTurn.errorMessage ?? 'Built-in contact turn failed');
        }
      } finally {
        clearTimeout(timeout);
        input.signal.removeEventListener('abort', onAbort);
        if (subFiber) {
          await Effect.runPromise(Fiber.interrupt(subFiber)).catch(() => {});
        }
      }

      if (input.signal.aborted) {
        throw Object.assign(new Error('Contact turn aborted'), { name: 'AbortError' });
      }
      const msgRes = await builtinFetch(
        `http://opencode.internal/api/session/${encodeURIComponent(sessionId)}/message`,
      );
      const msgPayload = (await msgRes.json().catch(() => ({}))) as {
        data?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
      };
      const assistantMsgs = (msgPayload.data ?? []).filter((m) => m.type === 'assistant');
      const bubbles = assistantMsgs
        .flatMap((m) => (m.content ?? []).map((c) => (typeof c.text === 'string' ? c.text : '')))
        .filter((t) => t.trim().length > 0);
      if (bubbles.length === 0) {
        throw new Error('Built-in runtime did not produce an assistant reply (no model executor configured)');
      }
      return { bubbles };
    },
  };

  const assistantsPortsLayer = Layer.succeed(AssistantsPorts, {
    executor: defaultContactExecutor,
    allowedRoots: () => [config.opencodeWorkspaceDir],
    defaultModel: async () => {
      try {
        const res = await builtinFetch('http://opencode.internal/api/model');
        if (!res.ok) return null;
        const payload = (await res.json()) as { data?: Array<{ providerID?: string; id?: string }> };
        const first = payload.data?.[0];
        return first?.providerID && first?.id ? { providerID: first.providerID, modelID: first.id } : null;
      } catch {
        return null;
      }
    },
    tools: () =>
      (pluginHostRef?.tools() ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema ?? {},
        execute: (args: Record<string, unknown>) => Effect.runPromise(tool.execute(args)),
      })),
    sessions: {
      create: async (input) => {
        const res = await builtinFetch('http://opencode.internal/api/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            location: { directory: input.directory },
            directory: input.directory,
            title: `Assistant ${input.assistantId}`,
            metadata: {
              yuri: {
                assistant: {
                  assistantID: input.assistantId,
                },
              },
            },
            ...(input.agent ? { agent: input.agent } : {}),
            model: {
              providerID: input.providerID,
              id: input.modelID,
              ...(input.variant ? { variant: input.variant } : {}),
            },
          }),
        });
        const data = (await res.json()) as { id?: string; data?: { id?: string } };
        const sessionId = data.data?.id ?? data.id;
        if (!res.ok || !sessionId) throw new Error(`Failed to create assistant session (${res.status})`);
        return { sessionId };
      },
      exists: async (sessionId) => {
        const res = await builtinFetch(`http://opencode.internal/api/session/${encodeURIComponent(sessionId)}`);
        return res.ok;
      },
      compact: async (sessionId) => {
        const res = await builtinFetch(
          `http://opencode.internal/api/session/${encodeURIComponent(sessionId)}/compact`,
          { method: 'POST' },
        );
        if (!res.ok && res.status !== 503) {
          throw new Error(`Assistant compact failed (${res.status})`);
        }
      },
      abort: async (sessionId) => {
        await builtinFetch(`http://opencode.internal/api/session/${encodeURIComponent(sessionId)}/abort`, {
          method: 'POST',
        });
      },
      prompt: async (input) => {
        const text = extractTextFromParts(input.parts);
        const res = await builtinFetch(
          `http://opencode.internal/api/session/${encodeURIComponent(input.sessionId)}/prompt`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              directory: input.directory,
              messageID: input.messageId,
              text: text || ' ',
              parts: input.parts,
            }),
          },
        );
        if (!res.ok) throw new Error(`Assistant prompt failed (${res.status})`);
      },
      history: async (sessionId) => {
        const res = await builtinFetch(`http://opencode.internal/api/session/${encodeURIComponent(sessionId)}/message`);
        if (!res.ok) return { messages: [] };
        const data = await res.json();
        return Array.isArray(data) ? { messages: data } : (data as Record<string, unknown>);
      },
    },
    remote: {
      get hubId() {
        return workspaceRegRef?.remoteHosts.hubId ?? '';
      },
      send: async (target, input) => {
        if (!workspaceRegRef) {
          throw new Error('remote_unavailable');
        }
        const lease = await workspaceRegRef.remoteHosts.acquireTask(target.hostId, {
          instanceId: target.instanceId,
        });
        try {
          const res = await lease.request(
            `/api/yuri/assistants/${encodeURIComponent(input.assistantId)}/messages`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                messageID: input.messageId,
                parts: input.parts,
              }),
            },
          );
          const body = (await res.json().catch(() => ({}))) as {
            sessionId?: string;
            directory?: string;
            binding?: { sessionID?: string; directory?: string };
          };
          if (!res.ok) throw new Error(`Remote assistant send failed (${res.status})`);
          return {
            sessionId: body.binding?.sessionID ?? body.sessionId ?? input.messageId,
            directory: body.binding?.directory ?? body.directory,
          };
        } finally {
          lease.release();
        }
      },
    },
  });

  const automationPortsLayer = Layer.succeed(AutomationPorts, {
    upstream: async (upstreamPath, reqOpts = {}) => {
      const normalized = normalizeUpstreamApiPath(upstreamPath);
      const qs = reqOpts.directory ? `?directory=${encodeURIComponent(reqOpts.directory)}` : '';
      const res = await builtinFetch(`http://opencode.internal${normalized}${qs}`, {
        method: reqOpts.method ?? 'GET',
        headers: reqOpts.body !== undefined ? { 'content-type': 'application/json' } : undefined,
        body: reqOpts.body !== undefined ? JSON.stringify(reqOpts.body) : undefined,
      });
      const body = await res.json().catch(() => null);
      return { ok: res.ok, status: res.status, body };
    },
    executor: {
      start: async (input) => {
        const exec = input.task.execution;
        const createRes = await builtinFetch('http://opencode.internal/api/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            location: { directory: input.directory },
            directory: input.directory,
            title: input.task.name,
            metadata: {
              yuri: {
                scheduledTask: {
                  taskID: input.task.id,
                  projectId: input.projectId,
                  runId: input.runId,
                },
              },
            },
            ...(exec?.agent ? { agent: exec.agent } : {}),
            ...(exec?.providerID && exec?.modelID
              ? {
                  model: {
                    providerID: exec.providerID,
                    id: exec.modelID,
                    ...(exec.variant ? { variant: exec.variant } : {}),
                  },
                }
              : {}),
          }),
        });
        const created = (await createRes.json().catch(() => ({}))) as { id?: string; data?: { id?: string } };
        const sessionId = created.data?.id ?? created.id;
        if (!createRes.ok || !sessionId) {
          return {
            sessionId: '',
            status: 'error',
            error: `Failed to create scheduled run session (${createRes.status})`,
          };
        }

        const promptText = exec?.prompt ?? '';
        const promptRes = await builtinFetch(
          `http://opencode.internal/api/session/${encodeURIComponent(sessionId)}/prompt`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              directory: input.directory,
              text: promptText,
              parts: [{ type: 'text', text: promptText }],
              providerID: exec?.providerID,
              modelID: exec?.modelID,
              agent: exec?.agent,
              variant: exec?.variant,
            }),
          },
        );
        if (!promptRes.ok) {
          const errBody = (await promptRes.json().catch(() => ({}))) as { error?: string };
          return {
            sessionId,
            status: 'error',
            error: errBody.error || `Scheduled task prompt rejected (${promptRes.status})`,
          };
        }
        return { sessionId };
      },
    },
  });

  const assistantsLayer = AssistantsAndAutomationLive.pipe(
    Layer.provide(Layer.mergeAll(coreLayer, assistantsPortsLayer, automationPortsLayer)),
  );

  const workspaceLayer = WorkspaceConfigOpsLive.pipe(Layer.provide(coreLayer));

  const appLayer = Layer.mergeAll(
    coreLayer,
    sessionUpstreamLayer,
    supervisorLayer,
    pluginHostLayer,
    authLayer,
    realtimeLayer,
    notificationsLayer,
    relayLayer,
    sessionsLayer,
    assistantsLayer,
    workspaceLayer,
  );

  const builtContext = await Effect.runPromise(Layer.buildWithScope(appLayer, scope)).catch(async (err) => {
    await Effect.runPromise(Scope.close(scope, Exit.fail(err)));
    throw err;
  });

  const services = await Effect.runPromise(
    Effect.gen(function* () {
      const resolvedConfig = yield* GatewayConfig;
      const eventBus = yield* CanonicalEventBus;
      const nativeEngine = yield* NativeEngine;
      const supervisor = yield* RuntimeSupervisor;
      const pluginHost = yield* YuriPluginHost;
      const auth = yield* AuthSecurityService;
      const realtime = yield* RealtimeService;
      const notifications = yield* NotificationsService;
      const relay = yield* RelayHostService;
      const sessions = yield* sessionDomainServices;
      const assistants = yield* assistantsAndAutomationServices;
      const workspace = yield* WorkspaceConfigOps;
      return {
        config: resolvedConfig,
        eventBus,
        nativeEngine,
        supervisor,
        pluginHost,
        auth,
        realtime,
        notifications,
        relay,
        sessions,
        assistants,
        workspace,
      };
    }).pipe(Effect.provide(builtContext)),
  );

  runtimeSupervisorRef = services.supervisor;
  eventBusRef = services.eventBus;
  pluginHostRef = services.pluginHost;
  nativeEngineRef = services.nativeEngine;
  {
    const probe = await Effect.runPromise(
      services.supervisor.probeInstance(services.supervisor.defaultInstanceId()),
    ).catch(() => null);
    defaultOpenCodeReady = probe?.available === true && probe?.ready === true;
  }

  // Wire auth middleware: allow preview proxy self-authenticated requests AND preserve caller auth scope on internal realtime-proxy hops
  router.use(
    createAuthMiddleware(services.auth, {
      allow: (ctx) => isPreviewProxySelfAuthenticated(ctx),
      authenticateInternal: (ctx) => {
        if (!isSsePath(ctx.url.pathname) && !isAllowedWsPath(ctx.url.pathname)) return null;
        return resolveInternalProxyAuth(internalProxySecret, ctx.headers);
      },
    }),
  );

  // Register ALL routes across strict RouteTier precedence (Yuri routes ALWAYS before RUNTIME_FALLBACK)
  registerAuthRoutes(router, services.auth);
  registerRealtimeRoutes(router, services.realtime, {
    auth: services.auth,
    createTargetFilter: (ctx) => {
      if (!ctx.auth?.authenticated || ctx.auth.method === 'url-token' || ctx.auth.method === 'none') {
        return undefined;
      }
      return (hostId: string) => Boolean(hostId);
    },
    getRuntimeConfig: (ctx) => ({
      apiBaseUrl: `http://${normalizeLoopbackHost(config.host)}:${activeListener?.port ?? config.port}`,
      // Non-Authorization header passes sanitizeForwardHeaders, never touches remote-clients.json, and carries original caller auth scope
      requestHeaders: {
        [INTERNAL_PROXY_HEADER]: internalProxySecret,
        [INTERNAL_PROXY_AUTH_HEADER]: ctx?.auth?.method ?? 'url-token',
        ...(ctx?.auth?.clientId ? { [INTERNAL_PROXY_CLIENT_HEADER]: ctx.auth.clientId } : {}),
      },
    }),
  });
  registerNotificationRoutes(router, services.notifications);
  registerRelayRoutes(router, services.relay, services.auth);
  registerSessionRoutes(router, services.sessions);
  registerAssistantsAndAutomationRoutes(router, services.assistants);

  const workspaceReg = services.workspace.register(router, {
    ...options.workspaceOptions,
    config: {
      ...options.workspaceOptions?.config,
      onRetryOpenCode: async () => {
        const probe = await Effect.runPromise(
          services.supervisor.restartInstance(services.supervisor.defaultInstanceId()),
        );
        defaultOpenCodeReady = probe.available && probe.ready;
        return defaultOpenCodeReady;
      },
    },
    runtimeRequest: async (runtimePath, init) => {
      const normalized = normalizeUpstreamApiPath(runtimePath);
      const req = new Request(`http://opencode.internal${normalized}`, init);
      return Effect.runPromise(
        services.supervisor.handleRuntimeRequest(
          services.supervisor.defaultInstanceId(),
          req,
          normalized.split('?')[0]!,
        ),
      );
    },
    // Contract: return non-empty owner ID when authenticated (non url-token/none), null to reject (401)
    authorizeRemoteHosts: (ctx) => {
      if (!ctx.auth?.authenticated) return null;
      if (ctx.auth.method === 'url-token' || ctx.auth.method === 'none') return null;
      if (ctx.auth.clientId) return ctx.auth.clientId;
      if (ctx.auth.method === 'cookie') return 'ui-owner';
      if (ctx.auth.method === 'loopback') return 'local-owner';
      return null;
    },
    publishRemoteHostEvent: (event) => {
      void Effect.runPromise(
        services.eventBus.publish({
          type: event.type,
          targetHostId: event.targetHostId,
          directory: event.directory ?? 'global',
          properties: event.properties,
          persist: event.persist ?? false,
        }),
      ).catch(() => {});
    },
  });
  workspaceRegRef = workspaceReg;

  // Wire assistant delivery into MessageQueue so `deliveryTarget.kind === 'assistant'` dispatches cleanly
  const deliverAssistant = async (input: {
    deliveryTarget: Record<string, unknown>;
    messageID: string;
    parts: Array<Record<string, unknown>>;
  }) => {
    const assistantId = String(input.deliveryTarget.assistantID ?? input.deliveryTarget.assistantId ?? '');
    if (!assistantId || !services.assistants.assistants.hasAssistant(assistantId)) {
      throw Object.assign(new Error('Assistant target no longer exists'), { code: 'stale_target' });
    }
    const res = await services.assistants.assistants.send(assistantId, {
      messageID: input.messageID,
      parts: input.parts,
    });
    return { ok: true, status: 202, result: res };
  };
  services.sessions.messageQueue.queue.setAssistantDelivery({
    captureQueueDeliveryTarget: ({ assistantID, scope }) => {
      if (!services.assistants.assistants.hasAssistant(assistantID)) {
        throw Object.assign(new Error('Assistant target not found'), { code: 'stale_target' });
      }
      return { kind: 'assistant', assistantID, scope };
    },
    sendWithCapturedConfig: deliverAssistant,
  });

  // Register plugins & GUI plugin routes (RouteTier.YURI_PLUGINS)
  services.pluginHost.attach(router);

  // Register RuntimeSupervisor routes + extension pass-through + RUNTIME_FALLBACK (/api/*)
  registerRuntimeRoutes(router, services.supervisor);

  // Non-apiOnly SPA static fallback (strictly lowest RouteTier.SPA_FALLBACK)
  if (!config.apiOnly && options.staticDistDir) {
    registerStaticAndSpaRoutes(router, options.staticDistDir);
  }

  // Start real background MessageQueue auto-dispatch & reconciliation worker
  const dispatchInterval = options.messageQueueDispatchIntervalMs ?? 1_500;
  let queueWorker: { wake: () => Promise<void>; stop: () => Promise<void> } | null = null;
  if (dispatchInterval > 0) {
    queueWorker = services.sessions.messageQueue.queue.startWorker(
      {
        deliverPrompt: async ({ item, messageID }) => {
          const sendConfig = (item.sendConfig ?? {}) as Record<string, unknown>;
          const parts = Array.isArray(item.parts) ? (item.parts as Array<Record<string, unknown>>) : [];
          const text = typeof item.content === 'string' ? item.content : extractTextFromParts(parts);
          const res = await builtinFetch(
            `http://opencode.internal/api/session/${encodeURIComponent(String(item.sessionID))}/prompt`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                directory: item.directory,
                messageID,
                text,
                parts,
                agent: sendConfig.agent,
                providerID: sendConfig.providerID,
                modelID: sendConfig.modelID,
                variant: sendConfig.variant,
              }),
            },
          );
          return { ok: res.ok, status: res.status };
        },
        deliverAssistant,
        findMessage: async ({ item, messageID }) => {
          const target = (item.deliveryTarget ?? {}) as Record<string, unknown>;
          const deliveryCfg = (item.deliveryConfig ?? {}) as Record<string, unknown>;
          if (target.kind === 'assistant' || deliveryCfg.kind === 'assistant') {
            const assistantId = String(
              deliveryCfg.assistantID ?? deliveryCfg.assistantId ?? target.assistantID ?? '',
            );
            return Boolean(assistantId && services.assistants.assistants.hasContactMessage(assistantId, messageID));
          }
          const res = await builtinFetch(
            `http://opencode.internal/api/session/${encodeURIComponent(String(item.sessionID))}/message`,
          );
          if (!res.ok) return false;
          const payload = (await res.json().catch(() => null)) as
            | { data?: Array<{ id?: string; info?: { id?: string } }> }
            | Array<{ id?: string; info?: { id?: string } }>
            | null;
          const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
          return rows.some((m) => (m.id ?? m.info?.id) === messageID);
        },
        isSessionBusy: async (sessionID) => {
          const res = await builtinFetch('http://opencode.internal/api/session/active');
          if (!res.ok) return false;
          const payload = (await res.json().catch(() => null)) as {
            data?: Record<string, unknown> | string[];
            active?: Record<string, unknown> | string[];
          } | null;
          const active = payload?.data ?? payload?.active;
          if (Array.isArray(active)) return active.includes(sessionID);
          if (active && typeof active === 'object') return Object.prototype.hasOwnProperty.call(active, sessionID);
          return false;
        },
      },
      { intervalMs: dispatchInterval },
    );
  }

  // Prime the session index from local project roots + built-in runtime directories before listening
  // so the desktop client receives populated Tasks & Projects on its very first render.
  if (config.runtime !== 'test' || options.legacyMigrationSources) {
    try {
      const startupDirs = new Set<string>();
      if (fs.existsSync(config.settingsPath)) {
        const parsed = JSON.parse(fs.readFileSync(config.settingsPath, 'utf8')) as {
          projects?: Array<{ path?: string; paths?: string[]; hostId?: string }>;
        };
        for (const project of Array.isArray(parsed.projects) ? parsed.projects : []) {
          if (project?.hostId) continue;
          if (typeof project?.path === 'string' && project.path.trim()) startupDirs.add(project.path.trim());
          if (Array.isArray(project?.paths)) {
            for (const p of project.paths) {
              if (typeof p === 'string' && p.trim()) startupDirs.add(p.trim());
            }
          }
        }
      }
      const projRes = await builtinFetch('http://opencode.internal/api/project').catch(() => null);
      if (projRes?.ok) {
        const rows = (await projRes.json().catch(() => [])) as Array<{ canonical?: string }>;
        if (Array.isArray(rows)) {
          for (const row of rows) {
            if (typeof row?.canonical === 'string' && row.canonical.trim()) startupDirs.add(row.canonical.trim());
          }
        }
      }
      if (startupDirs.size > 0) {
        services.sessions.index.enqueue([...startupDirs], { startup: true });
        await Promise.race([
          services.sessions.index.whenIdle(),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 1_500);
            t.unref?.();
          }),
        ]);
      }
    } catch {
      // Non-fatal: clients can still trigger /api/yuri/session-index/sync later.
    }
  }

  // Start HTTP/WS listener FIRST so activeListener.port is live before Relay connects
  if (options.listen !== false) {
    const isBun = typeof (globalThis as Record<string, unknown>).Bun !== 'undefined';
    activeListener = isBun
      ? await startBunListener(config.host, config.port, router, services.auth, peerIps, internalProxySecret)
      : await startNodeListener(config.host, config.port, router, services.auth, peerIps, internalProxySecret);
  }

  // Start Relay host ONLY AFTER listener is bound
  await services.relay.startIfEnabled().catch(() => {});

  let stopped = false;

  const stop = async (stopOpts?: { exitProcess?: boolean; forceCloseConnections?: boolean }) => {
    if (stopped) return;
    stopped = true;
    defaultOpenCodeReady = false;
    if (queueWorker) {
      await queueWorker.stop().catch(() => {});
      queueWorker = null;
    }
    if (activeListener) {
      await activeListener.close();
      activeListener = null;
    }
    try {
      services.relay.stop();
    } catch {
      // Ignore shutdown error
    }
    await workspaceReg.close().catch(() => {});
    await Effect.runPromise(Scope.close(scope, Exit.void));
    if (stopOpts?.exitProcess) {
      process.exit(0);
    }
  };

  if (options.attachSignals) {
    const onSig = () => {
      void stop({ exitProcess: options.exitOnShutdown ?? true });
    };
    process.once('SIGINT', onSig);
    process.once('SIGTERM', onSig);
  }

  return {
    config: services.config,
    router,
    supervisor: services.supervisor,
    pluginHost: services.pluginHost,
    eventBus: services.eventBus,
    nativeEngine: services.nativeEngine,
    auth: services.auth,
    realtime: services.realtime,
    notifications: services.notifications,
    relay: services.relay,
    sessions: services.sessions,
    assistants: services.assistants,
    getPort: () => activeListener?.port ?? null,
    getOpenCodePort: () => services.supervisor.getDefaultEndpoint()?.port ?? null,
    isReady: () => !stopped,
    isBuiltinOpenCode: () => services.config.opencodeMode === 'builtin',
    nativeEngineMode: () => services.nativeEngine.mode,
    fetch: (request: Request) => Effect.runPromise(router.handle(request)),
    mintOutsideFileGrant: workspaceReg.fs.mintOutsideFileGrant,
    ensureDesktopLocalClientToken: async (existing?: string) => {
      const trimmed = (existing ?? '').trim();
      if (trimmed) {
        const verified = await services.auth.clients.authenticateBearerToken(trimmed, 'direct');
        if (verified && verified.clientKind === 'desktop-local') return trimmed;
      }
      const created = await services.auth.clients.createClient({
        label: 'Desktop Local Client',
        clientKind: 'desktop-local',
        dedupeKey: 'desktop-local',
      });
      return created.token;
    },
    restartOpenCode: async () => {
      const probe = await Effect.runPromise(
        services.supervisor.restartInstance(services.supervisor.defaultInstanceId()),
      );
      defaultOpenCodeReady = probe.available && probe.ready;
    },
    hostUpdates: workspaceReg.ops.hostUpdate,
    stop,
  };
}
