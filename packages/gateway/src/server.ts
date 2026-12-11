import { shake } from 'radashi';
import { errorMessage } from './core/values.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { OpenCode } from '@opencode/client';
import { Effect, Exit, Layer, Scope } from 'effect';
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
  isSessionGenerateRequest,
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
import {
  ASSIGN_CODES,
  AssignError,
  executionTargetKey,
  parseExecutionTarget,
  remoteDirectoryContained,
} from './domains/assistants/assign.ts';
import {
  isAssistantMessageInfo,
  listSessionMessages,
  readActiveSessionSet,
} from './domains/assistants/contact-runner.ts';
import {
  formatScheduledSessionTitle,
  parseScheduledCommandPrompt,
} from './domains/automation/scheduled-tasks.ts';
import {
  createScheduledTaskSessionSkill,
  SCHEDULED_TASK_SKILL_PATH,
  SCHEDULED_TASKS_SKILL_PATH,
} from './domains/automation/scheduled-tasks-session-skill.ts';
import { localProjects } from './domains/config/settings-store.ts';
import {
  createProjectSessionLifecycle,
  PROJECTS_SKILL_PATH,
  registerGuiCustomizationRoutes,
  REMOTE_CONNECTIONS_SKILL_PATH,
  type CustomizationSkillInstaller,
  type SkillSessionClient,
} from './domains/gui-customization/index.ts';
import { installYuriOpenCodeSkill } from './domains/gui-customization/session-skill.ts';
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
  LlmGateway,
  makeLlmGatewayFromDelegate,
  makeLlmGatewayLive,
  type GatewayLlmDelegate,
  type LlmGatewayServiceShape,
} from './domains/llm/index.ts';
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
import { createGuiNetworkService } from './domains/realtime/gui-network.ts';
import {
  registerRelayRoutes,
  RelayHostService,
  RelayHostServiceLive,
  type RelayHost,
} from './domains/relay/service.ts';
import {
  registerSessionRoutes,
  sessionDomainServices,
  SessionIndexService,
  SessionMetadataService,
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
import { defaultConfigLocations } from './plugins/config-files.ts';
import { isLoopbackHostname } from './runtime/drivers/opencode-shared-service.ts';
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
  /** Optional contact assistant executor override (tests only; production runs the Contact Harness via Clean LLM Gateway). */
  readonly assistantExecutor?: AssistantExecutorPort;
  /** Optional Clean LLM Gateway delegate override (tests only; production bridges via OpenCode LlmBridge RPC). */
  readonly llmDelegate?: GatewayLlmDelegate;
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
  readonly llm: LlmGatewayServiceShape;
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

function encodeWsFrameHeader(opcode: number, len: number): Buffer {
  if (len < 126) {
    const header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
    return header;
  }
  if (len < 65536) {
    const header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return header;
  }
  const header = Buffer.allocUnsafe(10);
  header[0] = 0x80 | (opcode & 0x0f);
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return header;
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  return Buffer.concat([encodeWsFrameHeader(opcode, payload.length), payload]);
}

function attachNodeWebSocket(
  socket: net.Socket,
  ctx: RouteContext,
  handler: NonNullable<ReturnType<GatewayRouter['matchWs']>>['handler'],
  wsKey: string,
  head?: Buffer,
): void {
  socket.setNoDelay(true);
  const accept = crypto.createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
  const rawProto = ctx.headers.get('sec-websocket-protocol');
  const firstProto = rawProto
    ?.split(',')
    .map((entry) => entry.trim())
    .find((entry) => /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(entry));
  const protoLine = firstProto ? `Sec-WebSocket-Protocol: ${firstProto}\r\n` : '';
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${protoLine}\r\n`,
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
    getBufferedAmount: () => socket.writableLength,
    send(data) {
      if (closed || socket.destroyed) return false;
      if (socket.writableLength > 8 * 1024 * 1024) return false;
      const isText = typeof data === 'string';
      const payload = isText
        ? Buffer.from(data, 'utf8')
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      const opcode = isText ? 0x1 : 0x2;
      try {
        const header = encodeWsFrameHeader(opcode, payload.length);
        if (payload.length === 0) {
          socket.write(header);
          return true;
        }
        socket.cork();
        socket.write(header);
        socket.write(payload);
        socket.uncork();
        return true;
      } catch {
        return false;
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

  type BunWsSocket = {
    data: WsData;
    send: (d: string | Uint8Array) => number | void;
    close: (c?: number, r?: string) => void;
    getBufferedAmount?: () => number;
  };

  type WsData = {
    id: string;
    path: string;
    ctx: RouteContext;
    handler: NonNullable<ReturnType<GatewayRouter['matchWs']>>['handler'];
    bag: Record<string, unknown>;
    wrapper?: GatewayWebSocket;
  };

  const getWrapper = (ws: BunWsSocket): GatewayWebSocket => {
    if (ws.data.wrapper) return ws.data.wrapper;
    const wrapper: GatewayWebSocket = {
      id: ws.data.id,
      path: ws.data.path,
      send: (data) => {
        const res = ws.send(data);
        return res !== 0;
      },
      close: (code, reason) => ws.close(code, reason),
      getBufferedAmount: () => ws.getBufferedAmount?.() ?? 0,
      data: ws.data.bag,
    };
    ws.data.wrapper = wrapper;
    return wrapper;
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
        timeout: (req: Request, seconds: number) => void;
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
        const preCtx: RouteContext = {
          request,
          url,
          params: matched.params,
          query: url.searchParams,
          headers: request.headers,
        };
        let authInfo: RouteContext['auth'];
        if (internalAuth) {
          authInfo = internalAuth;
        } else {
          const authResult = await auth.authorizeUpgrade(request);
          if (!authResult.ok) {
            if (authResult.status === 401 && isPreviewProxySelfAuthenticated(preCtx)) {
              authInfo = { authenticated: true, method: 'url-token' };
            } else {
              return Response.json({ error: authResult.reason, code: 'WS_UNAUTHORIZED' }, { status: authResult.status });
            }
          } else {
            authInfo = authResult.auth;
          }
        }
        const ctx: RouteContext = {
          ...preCtx,
          auth: authInfo,
        };
        if (matched.handler.authorize) {
          const rejection = await matched.handler.authorize(ctx);
          if (rejection) {
            return Response.json({ error: rejection.reason, code: 'WS_UNAUTHORIZED' }, { status: rejection.status });
          }
        }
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
      if (isSessionGenerateRequest(request.method, url.pathname)) srv.timeout(request, 0);
      return Effect.runPromise(router.handle(request));
    },
    websocket: {
      perMessageDeflate: false,
      maxPayloadLength: MAX_WS_MESSAGE_BYTES,
      open(ws: BunWsSocket) {
        const wrapper = getWrapper(ws);
        void ws.data.handler.open?.(wrapper, ws.data.ctx);
      },
      message(ws: BunWsSocket, message: string | Uint8Array) {
        const wrapper = getWrapper(ws);
        void ws.data.handler.message?.(wrapper, message);
      },
      close(ws: BunWsSocket, code: number, reason: string) {
        const wrapper = getWrapper(ws);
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

  const HTTP_GZIP_MIN_BYTES = 1024;
  const acceptsGzip = (header: string | null): boolean => {
    if (!header) return false;
    for (const part of header.toLowerCase().split(',')) {
      const [rawEnc, ...params] = part.trim().split(';');
      if (rawEnc?.trim() !== 'gzip') continue;
      const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
      if (!qParam) return true;
      const q = Number.parseFloat(qParam.slice(2));
      return Number.isFinite(q) && q > 0;
    }
    return false;
  };
  const canGzipJsonResponse = (method: string, pathname: string, reqHeaders: Headers, response: Response): boolean => {
    if (method === 'HEAD' || reqHeaders.has('x-yuri-relay-connection') || isSsePath(pathname)) return false;
    if (!acceptsGzip(reqHeaders.get('accept-encoding'))) return false;
    if (response.status === 204 || response.status === 205 || response.status === 304) return false;
    if (response.headers.has('content-encoding')) return false;
    const ct = (response.headers.get('content-type') || '').split(';')[0]?.trim().toLowerCase() || '';
    return ct === 'application/json' || (ct.startsWith('application/') && ct.endsWith('+json'));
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
      if (response.body && canGzipJsonResponse(method, url.pathname, headers, response)) {
        const raw = Buffer.from(await response.arrayBuffer());
        res.statusCode = response.status;
        response.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (lower === 'content-length' || lower === 'content-encoding') return;
          res.setHeader(key, value);
        });
        if (raw.byteLength > HTTP_GZIP_MIN_BYTES) {
          const compressed = await new Promise<Buffer>((resolve, reject) => {
            zlib.gzip(raw, (err, out) => (err ? reject(err) : resolve(out)));
          });
          if (compressed.byteLength < raw.byteLength) {
            const existingVary = response.headers.get('vary');
            const varyValues = existingVary ? existingVary.split(',').map((v) => v.trim()).filter(Boolean) : [];
            if (!varyValues.some((v) => v.toLowerCase() === 'accept-encoding')) varyValues.push('Accept-Encoding');
            res.setHeader('Vary', varyValues.join(', '));
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Content-Length', String(compressed.byteLength));
            res.end(compressed);
            return;
          }
        }
        res.setHeader('Content-Length', String(raw.byteLength));
        res.end(raw);
        return;
      }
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
        res.end(JSON.stringify({ error: errorMessage(err) }));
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
      const preCtx: RouteContext = {
        request,
        url,
        params: matched.params,
        query: url.searchParams,
        headers,
      };
      let authInfo: RouteContext['auth'];
      if (internalAuth) {
        authInfo = internalAuth;
      } else {
        const authResult = await auth.authorizeUpgrade(request);
        if (netSocket.destroyed) return;
        if (!authResult.ok) {
          if (authResult.status === 401 && isPreviewProxySelfAuthenticated(preCtx)) {
            authInfo = { authenticated: true, method: 'url-token' };
          } else {
            rejectUpgrade(authResult.status, authResult.status === 403 ? 'Forbidden' : 'Unauthorized');
            return;
          }
        } else {
          authInfo = authResult.auth;
        }
      }
      if (netSocket.destroyed) return;
      const ctx: RouteContext = {
        ...preCtx,
        auth: authInfo,
      };
      if (matched.handler.authorize) {
        const rejection = await matched.handler.authorize(ctx);
        if (netSocket.destroyed) return;
        if (rejection) {
          rejectUpgrade(rejection.status, rejection.reason);
          return;
        }
      }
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
    console.warn('[gateway] legacy migration skipped due to error:', errorMessage(err));
  });

  const openCodeEndpoint = options.runtimeOptions?.sharedService?.endpointUrl ?? config.opencodeUrl;
  if (config.runtime !== 'test' && process.env.VITEST !== 'true' && !config.devMode &&
      (!openCodeEndpoint || URL.canParse(openCodeEndpoint) && isLoopbackHostname(new URL(openCodeEndpoint).hostname))) {
    await installYuriOpenCodeSkill(path.join(defaultConfigLocations().configDir, 'skills')).catch((error) => {
      console.warn('[gateway] could not install the Yuri skill for OpenCode:', errorMessage(error));
    });
  }

  // Hoisted mutable refs to avoid any TDZ or startup ordering hazards
  let activeListener: ActiveListener | null = null;
  let runtimeSupervisorRef: RuntimeSupervisorService | null = null;
  let assistantsServicesRef: AssistantsAndAutomationServices | null = null;
  let pluginHostRef: YuriPluginHostService | null = null;
  let workspaceRegRef: WorkspaceConfigOpsRegistration | null = null;
  let nativeEngineRef: NativeEngineService | null = null;
  let customizationInstallerRef: CustomizationSkillInstaller | null = null;
  let defaultOpenCodeReady = false;
  // Ephemeral in-memory proxy & session-skill secrets: never persisted to remote-clients.json and never survive restart
  const internalProxySecret = crypto.randomBytes(32).toString('base64url');
  const skillBridgeSecret = crypto.randomBytes(32).toString('base64url');
  const peerIps = new WeakMap<Request, string>();

  const getLocalHostOrigin = (): string | null =>
    activeListener ? `http://${normalizeLoopbackHost(config.host)}:${activeListener.port}` : null;
  const getSkillAuthHeaders = (): Record<string, string> => ({ 'X-Yuri-Skill-Token': skillBridgeSecret });
  const resolveSkillClientIp = (req: Request): string | null => {
    const peer = peerIps.get(req);
    if (peer) return peer;
    if (activeListener) return null;
    try {
      const host = new URL(req.url).hostname.toLowerCase();
      if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') {
        return '127.0.0.1';
      }
    } catch {
      // ignore invalid URL
    }
    return null;
  };
  const isSkillBridgePath = (pathname: string): boolean =>
    pathname === PROJECTS_SKILL_PATH ||
    pathname === REMOTE_CONNECTIONS_SKILL_PATH ||
    pathname === SCHEDULED_TASKS_SKILL_PATH ||
    pathname === SCHEDULED_TASK_SKILL_PATH;
  const isSkillBridgeSelfAuthenticated = (ctx: RouteContext): boolean => {
    if (!isSkillBridgePath(ctx.url.pathname)) return false;
    if (ctx.request.method.toUpperCase() !== 'POST') return false;
    if (ctx.headers.get('origin')) return false;
    if (ctx.headers.get('x-yuri-relay-connection')) return false;
    const ip = resolveSkillClientIp(ctx.request);
    if (!ip || (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1')) return false;
    const provided = ctx.headers.get('x-yuri-skill-token');
    if (typeof provided !== 'string') return false;
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(skillBridgeSecret, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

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
        metadata: sess.metadata && typeof sess.metadata === 'object' ? sess.metadata as Record<string, unknown> : undefined,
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

  const llmLayer = options.llmDelegate
    ? makeLlmGatewayFromDelegate(options.llmDelegate)
    : makeLlmGatewayLive({
        upstream: {
          apiBaseUrl: () => null,
          fetch: builtinFetch,
        },
      });

  const extractTextFromParts = (parts: ReadonlyArray<Record<string, unknown>>): string =>
    parts
      .map((p) => (typeof p.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();

  const openCodeClient = () => OpenCode.make({ baseUrl: 'http://opencode.internal', fetch: builtinFetch });

  const normalizeDirectoryKey = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '') || '/';

  const acquireRemoteExecution = async (
    rawTarget: unknown,
    execOpts: { readonly signal?: AbortSignal } = {},
  ) => {
    const target = parseExecutionTarget(rawTarget);
    const remoteHosts = workspaceRegRef?.remoteHosts;
    if (!target || !remoteHosts?.acquireTask) {
      throw new AssignError(ASSIGN_CODES.UPSTREAM, 'Remote execution is unavailable.');
    }
    if (target.hubId !== remoteHosts.hubId) {
      throw new AssignError(ASSIGN_CODES.WORKSPACE_FORBIDDEN, 'Remote target belongs to another Hub.');
    }
    execOpts.signal?.throwIfAborted();
    const lease = await remoteHosts.acquireTask(target.hostId, {
      instanceId: target.instanceId,
      signal: execOpts.signal,
    });
    try {
      execOpts.signal?.throwIfAborted();
      if (executionTargetKey(lease.target) !== executionTargetKey(target)) {
        throw new AssignError(ASSIGN_CODES.WORKSPACE_FORBIDDEN, 'Remote machine identity changed.');
      }
      const remoteFetch: typeof globalThis.fetch = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const url = new URL(req.url);
        const apiPath = `${url.pathname.startsWith('/api/') ? url.pathname : `/api${url.pathname.startsWith('/') ? '' : '/'}${url.pathname}`}${url.search}`;
        return lease.request(apiPath, {
          method: req.method,
          headers: req.headers,
          signal: init?.signal ?? req.signal,
          ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body: await req.arrayBuffer() }),
        });
      }) as typeof globalThis.fetch;
      const api = OpenCode.make({ baseUrl: 'http://remote.internal', fetch: remoteFetch });
      const projects = async () => {
        const response = await lease.json<unknown>('/api/projects');
        const rows = Array.isArray(response)
          ? response
          : (response as { projects?: unknown } | null)?.projects;
        if (!Array.isArray(rows) || rows.some((row) => typeof row?.path !== 'string' || typeof row?.id !== 'string')) {
          throw new AssignError(ASSIGN_CODES.UPSTREAM, 'Remote project catalog is unavailable.');
        }
        return rows.map((row: { id: string; path: string; label?: string }) => ({
          id: row.id,
          path: row.path,
          ...(row.label ? { label: row.label } : {}),
          target: lease.target,
        }));
      };
      const worktrees = async (directory: string) => {
        const rows = await lease.json<unknown>(`/api/git/worktrees?directory=${encodeURIComponent(directory)}`);
        if (!Array.isArray(rows)) {
          throw new AssignError(ASSIGN_CODES.UPSTREAM, 'Remote worktree catalog is unavailable.');
        }
        const source = rows
          .filter((tree) => typeof tree?.path === 'string' && remoteDirectoryContained(directory, tree.path))
          .sort((a, b) => b.path.length - a.path.length)[0];
        const suffix = source ? normalizeDirectoryKey(directory).slice(normalizeDirectoryKey(source.path).length) : '';
        return rows
          .filter((tree) => typeof tree?.path === 'string')
          .map((tree) => ({ ...tree, path: `${normalizeDirectoryKey(tree.path)}${suffix}` }));
      };
      const resolveDirectory = async ({
        projectPath,
        directory,
        branch,
        worktrees: trees = [],
      }: {
        projectPath?: string;
        directory?: string;
        branch?: string;
        worktrees?: Array<{ path?: string; branch?: string }>;
      }) => {
        const registered = await projects();
        let selected = directory || projectPath || (registered.length === 1 ? registered[0]!.path : null);
        if (!selected) throw new AssignError(ASSIGN_CODES.PROJECT_REQUIRED, 'Choose an exact remote project path from list_projects.');
        if (branch) {
          const tree = trees.find((item) => item.branch === branch || item.branch === `refs/heads/${branch}`);
          if (!tree?.path) throw new AssignError(ASSIGN_CODES.WORKTREE_NOT_FOUND, 'No matching remote worktree exists.');
          selected = tree.path;
        }
        if (registered.some((project) => remoteDirectoryContained(selected!, project.path))) return selected;
        for (const project of registered) {
          const linked = await worktrees(project.path);
          if (linked.some((tree) => remoteDirectoryContained(selected!, tree.path))) return selected;
        }
        throw new AssignError(ASSIGN_CODES.WORKSPACE_FORBIDDEN, 'The remote directory is not a registered project or worktree.');
      };
      return { ...lease, api, projects, worktrees, resolveDirectory };
    } catch (error) {
      lease.release();
      throw error;
    }
  };

  const remoteHostGatewayProxy = {
    get supported() {
      return Boolean(workspaceRegRef?.remoteHosts.supported);
    },
    get hubId() {
      return workspaceRegRef?.remoteHosts.hubId ?? '';
    },
    get store() {
      return { hubId: workspaceRegRef?.remoteHosts.hubId ?? '' };
    },
    list: async () => {
      if (!workspaceRegRef?.remoteHosts) return { supported: false, hubId: '', hosts: [], projects: [] };
      return workspaceRegRef.remoteHosts.list();
    },
    acquireTask: async (hostId: string, opts?: { instanceId?: string; signal?: AbortSignal }) => {
      if (!workspaceRegRef?.remoteHosts) throw new AssignError(ASSIGN_CODES.UPSTREAM, 'Remote execution is unavailable.');
      return workspaceRegRef.remoteHosts.acquireTask(hostId, opts);
    },
    registerProject: async (
      hostId: string,
      input: { path: string; label?: string },
      opts?: { instanceId?: string; signal?: AbortSignal },
    ) => {
      if (!workspaceRegRef?.remoteHosts) throw new AssignError(ASSIGN_CODES.UPSTREAM, 'Remote execution is unavailable.');
      return workspaceRegRef.remoteHosts.registerProject(hostId, input, opts);
    },
  };

  const assistantsPortsLayer = Layer.effect(
    AssistantsPorts,
    Effect.gen(function* () {
      const llm = yield* LlmGateway;
      const sessionMeta = yield* SessionMetadataService;
      const sessionIndex = yield* SessionIndexService;

      return {
        ...(options.assistantExecutor ? { executor: options.assistantExecutor } : {}),
        resolveCustomizationSkill: async (assistantID) => {
          if (!customizationInstallerRef) return {};
          const hostOrigin = getLocalHostOrigin();
          return customizationInstallerRef.resolveForAssistant(assistantID, {
            hostOrigin,
            authHeaders: hostOrigin ? getSkillAuthHeaders() : null,
            hasProjects: Boolean(hostOrigin),
            hasRemoteConnections: Boolean(hostOrigin && options.remoteConnectionsAdapter),
          });
        },
        readModelPreferences: async () => {
          const saved = (await workspaceRegRef?.settings.read().catch(() => null)) as
            | {
                defaultModel?: unknown;
                defaultVariant?: unknown;
                favoriteModels?: unknown[];
                recentModels?: unknown[];
              }
            | null;
          if (!saved || typeof saved !== 'object') return null;
          return {
            ...shake({ defaultModel: saved.defaultModel, defaultVariant: saved.defaultVariant }),
            ...(Array.isArray(saved.favoriteModels) ? { favoriteModels: saved.favoriteModels } : {}),
            ...(Array.isArray(saved.recentModels) ? { recentModels: saved.recentModels } : {}),
          };
        },
        createChatCompletion: (input) => llm.createChatCompletionFn(input),
        loadModels: async (input) => {
          if (input?.target) {
            const remote = await acquireRemoteExecution(input.target, { signal: input.signal });
            try {
              const qs = input.directory ? `?directory=${encodeURIComponent(input.directory)}` : '';
              const payload = await remote.json<Record<string, unknown>>(`/api/yuri/llm/models${qs}`, {
                ...(input.signal ? { signal: input.signal } : {}),
              });
              return {
                models: Array.isArray(payload.models) ? (payload.models as Array<Record<string, unknown>>) : [],
                connected: Array.isArray(payload.connected) ? (payload.connected as string[]) : [],
                providers: Array.isArray(payload.providers) ? (payload.providers as Array<Record<string, unknown>>) : [],
                catalogAvailable: true,
              };
            } finally {
              remote.release();
            }
          }
          const catalog = await llm.delegate.catalog(input?.signal, input?.directory);
          return {
            models: catalog.models as Array<Record<string, unknown>>,
            connected: catalog.connected,
            providers: catalog.providers as Array<Record<string, unknown>>,
            catalogAvailable: true,
          };
        },
        openCodeClient,
        remoteHostGateway: remoteHostGatewayProxy,
        acquireExecution: acquireRemoteExecution,
        archiveSessionHost: async ({ sessionID, archivedAt }) => {
          const result = await sessionMeta.metadata.set(
            sessionID,
            { yuri: { archive: { archivedAt: Math.trunc(archivedAt) } } },
            { allowArchive: true },
          );
          if (archivedAt > 0) sessionIndex.remove(sessionID);
          sessionIndex.publishChange();
          return result;
        },
        forgetSessionHost: async (sessionID) => {
          await sessionMeta.metadata.forget(sessionID);
          sessionIndex.remove(sessionID);
          sessionIndex.publishChange();
        },
        sessionIndexSnapshot: () =>
          sessionIndex.snapshot() as {
            directories: ReadonlyArray<{ directory: string; sessions: ReadonlyArray<Record<string, unknown>> }>;
          },
        serverId: () => workspaceRegRef?.remoteHosts.hubId ?? null,
        listProjects: async () => {
          const saved = await workspaceRegRef?.settings.read().catch(() => ({}));
          const rawLocal = (saved as { projects?: unknown } | undefined)?.projects;
          const local = Array.isArray(rawLocal)
            ? (rawLocal.filter((p) => p && typeof p === 'object') as Array<Record<string, unknown>>)
            : [];
          const remoteHosts = workspaceRegRef?.remoteHosts;
          if (!remoteHosts) return local;
          const remoteProjects = remoteHosts.projects().flatMap((project) => {
            if (!project.instanceId) return [];
            const label = (project as Record<string, unknown>).label;
            return [
              {
                id: project.remoteProjectId || project.id,
                path: project.path,
                ...(typeof label === 'string' ? { label } : {}),
                target: { hubId: remoteHosts.hubId, hostId: project.hostId, instanceId: project.instanceId },
              },
            ];
          });
          return [...local, ...remoteProjects];
        },
        registerProject: async (input) => {
          if (!workspaceRegRef) {
            throw Object.assign(new Error('Workspace settings unavailable'), { code: 'project_unavailable' });
          }
          const saved = (await workspaceRegRef.settings.read()) as { projects?: Array<Record<string, unknown>> };
          const current = Array.isArray(saved.projects) ? [...saved.projects] : [];
          const existing = current.find((p) => p && typeof p === 'object' && p.path === input.path);
          if (existing) {
            return {
              project: {
                id: String(existing.id ?? ''),
                path: String(existing.path ?? input.path),
                ...(typeof existing.label === 'string' ? { label: existing.label } : {}),
              },
              created: false,
            };
          }
          const project = {
            id: `prj_${crypto.randomBytes(6).toString('hex')}`,
            path: input.path,
            ...(input.label ? { label: input.label } : {}),
          };
          await workspaceRegRef.settings.persist({ projects: [...current, project] });
          return { project, created: true };
        },
        scheduledTasks: {
          create: async (projectId, task) => {
            if (!assistantsServicesRef) throw Object.assign(new Error('Scheduled tasks unavailable'), { code: 'unavailable' });
            return assistantsServicesRef.scheduledTasks.upsert(projectId, task) as unknown as Record<string, unknown>;
          },
          list: async (projectId) => {
            if (!assistantsServicesRef) return [];
            const res = assistantsServicesRef.scheduledTasks.list(projectId);
            const rawList = Array.isArray(res) ? res : (res as { tasks?: Array<Record<string, unknown>> })?.tasks ?? [];
            return rawList.map((entry) => {
              const rec = entry as Record<string, unknown>;
              return rec && typeof rec.task === 'object' && rec.task !== null
                ? (rec.task as Record<string, unknown>)
                : rec;
            });
          },
          update: async (projectId, taskId, patch) => {
            if (!assistantsServicesRef) throw Object.assign(new Error('Scheduled tasks unavailable'), { code: 'unavailable' });
            return assistantsServicesRef.scheduledTasks.patch(taskId, patch, projectId) as unknown as Record<string, unknown>;
          },
          listRuns: async (opts) => {
            if (!assistantsServicesRef) return [];
            const res = assistantsServicesRef.scheduledTasks.listRuns({
              ...(opts?.taskId ? { taskId: opts.taskId } : {}),
              ...(opts?.projectId ? { projectId: opts.projectId } : {}),
              ...(typeof opts?.limit === 'number' ? { limit: opts.limit } : {}),
            });
            return (res?.runs ?? []) as unknown as ReadonlyArray<Record<string, unknown>>;
          },
        },
        onContactTurnComplete: (payload) => {
          config.onDesktopNotification?.({
            type: 'assistant',
            kind: 'assistant',
            assistantID: payload.assistantID,
            name: payload.name,
            turnID: payload.turnID,
            status: payload.status,
            body: payload.body,
            publication: 'published',
          });
        },
        allowedRoots: () => {
          const roots = new Set<string>([config.opencodeWorkspaceDir]);
          try {
            if (fs.existsSync(config.settingsPath)) {
              const parsed = JSON.parse(fs.readFileSync(config.settingsPath, 'utf8')) as { projects?: unknown };
              if (Array.isArray(parsed?.projects)) {
                for (const item of parsed.projects) {
                  if (!item || typeof item !== 'object') continue;
                  const rec = item as Record<string, unknown>;
                  if (rec.hostId) continue;
                  if (typeof rec.path === 'string' && rec.path.trim()) roots.add(rec.path.trim());
                  if (Array.isArray(rec.paths)) {
                    for (const sub of rec.paths) {
                      if (typeof sub === 'string' && sub.trim()) roots.add(sub.trim());
                    }
                  }
                }
              }
            }
          } catch {
            // Keep default workspace root if settings.json is unreadable.
          }
          return [...roots];
        },
        defaultModel: async () => {
          try {
            const [catalog, saved] = await Promise.all([
              llm.delegate.catalog(),
              workspaceRegRef?.settings.read().catch(() => null) ?? Promise.resolve(null),
            ]);
            const connected = new Set(Array.isArray(catalog.connected) ? catalog.connected : []);
            const models = (catalog.models ?? []) as Array<{ providerID?: string; modelID?: string }>;
            const rawDefault = (saved as { defaultModel?: unknown } | null)?.defaultModel;
            let preferredProvider = '';
            let preferredModel = '';
            if (typeof rawDefault === 'string' && rawDefault.includes('/')) {
              const idx = rawDefault.indexOf('/');
              preferredProvider = rawDefault.slice(0, idx).trim();
              preferredModel = rawDefault.slice(idx + 1).trim();
            } else if (rawDefault && typeof rawDefault === 'object') {
              const rec = rawDefault as { providerID?: unknown; modelID?: unknown; id?: unknown };
              preferredProvider = typeof rec.providerID === 'string' ? rec.providerID.trim() : '';
              preferredModel = typeof rec.modelID === 'string' ? rec.modelID.trim() : typeof rec.id === 'string' ? rec.id.trim() : '';
            }
            if (preferredProvider && preferredModel) {
              const matched = models.find(
                (m) =>
                  m?.providerID === preferredProvider &&
                  m?.modelID === preferredModel &&
                  (connected.size === 0 || connected.has(m.providerID)),
              );
              if (matched?.providerID && matched?.modelID) {
                return { providerID: matched.providerID, modelID: matched.modelID };
              }
            }
            const first = models.find(
              (m) =>
                typeof m?.providerID === 'string' &&
                m.providerID &&
                typeof m?.modelID === 'string' &&
                m.modelID &&
                (connected.size === 0 || connected.has(m.providerID)),
            );
            return first?.providerID && first?.modelID
              ? { providerID: first.providerID, modelID: first.modelID }
              : null;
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
        try {
          const client = openCodeClient() as any;
          if (typeof client.session?.interrupt === 'function') {
            await client.session.interrupt({ sessionID: sessionId });
            return;
          }
        } catch {
          // Fall back to legacy builtin abort path if interrupt is unavailable.
        }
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
        try {
          const listed = await listSessionMessages(openCodeClient(), { sessionID: sessionId, limit: 100 });
          return { messages: listed.messages };
        } catch {
          const res = await builtinFetch(`http://opencode.internal/api/session/${encodeURIComponent(sessionId)}/message`);
          if (!res.ok) return { messages: [] };
          const data = await res.json();
          return Array.isArray(data) ? { messages: data } : (data as Record<string, unknown>);
        }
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
      };
    }),
  ).pipe(Layer.provide(Layer.mergeAll(llmLayer, sessionsLayer)));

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
    checkSessionState: async ({ sessionId, projectPath }) => {
      try {
        const client = openCodeClient();
        const active = await readActiveSessionSet(client);
        if (active.has(sessionId)) {
          return { settled: false };
        }
        // Check if any known child session under this project is still active.
        if (active.size > 0 && typeof (client as any).session?.list === 'function') {
          try {
            const listed = await (client as any).session.list(
              projectPath ? { directory: projectPath, limit: 100 } : { limit: 100 },
            );
            const rows: Array<Record<string, unknown>> = Array.isArray(listed)
              ? listed
              : Array.isArray(listed?.data)
                ? listed.data
                : [];
            const descendants = new Set<string>([sessionId]);
            let grew = true;
            while (grew) {
              grew = false;
              for (const row of rows) {
                const id = typeof row?.id === 'string' ? row.id : '';
                const parent = typeof row?.parentID === 'string' ? row.parentID : '';
                if (id && parent && descendants.has(parent) && !descendants.has(id)) {
                  descendants.add(id);
                  grew = true;
                }
              }
            }
            for (const id of descendants) {
              if (id !== sessionId && active.has(id)) {
                return { settled: false, hasActiveChildren: true };
              }
            }
          } catch {
            // Fall through to message inspection when session listing is unavailable.
          }
        }
        const { messages } = await listSessionMessages(client, { sessionID: sessionId, limit: 10, order: 'desc' });
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const msg = messages[i] as Record<string, unknown> | undefined;
          const info = (msg?.info && typeof msg.info === 'object' ? msg.info : msg) as Record<string, unknown> | undefined;
          if (!isAssistantMessageInfo(info)) continue;
          const err = info?.error as Record<string, unknown> | string | undefined;
          if (err) {
            const errMsg =
              typeof err === 'string'
                ? err
                : typeof err.message === 'string'
                  ? err.message
                  : typeof (err.data as Record<string, unknown> | undefined)?.message === 'string'
                    ? String((err.data as Record<string, unknown>).message)
                    : 'Scheduled task session failed';
            return { settled: true, status: 'failed', error: errMsg };
          }
          const parts = Array.isArray(msg?.parts)
            ? (msg.parts as Array<Record<string, unknown>>)
            : Array.isArray(msg?.content)
              ? (msg.content as Array<Record<string, unknown>>)
              : [];
          const summary = parts
            .filter((p) => p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string')
            .map((p) => String(p.text).trim())
            .filter(Boolean)
            .join('\n')
            .slice(0, 1200);
          return { settled: true, status: 'succeeded', ...(summary ? { outputSummary: summary } : {}) };
        }
        return { settled: true, status: 'succeeded' };
      } catch {
        return null;
      }
    },
    sessionExecutor: {
      start: async (input) => {
        const exec = input.task.execution;
        let sessionId = '';
        if (input.reuseSession && typeof input.lastSessionId === 'string' && input.lastSessionId.trim()) {
          const candidateId = input.lastSessionId.trim();
          try {
            const checkRes = await builtinFetch(
              `http://opencode.internal/api/session/${encodeURIComponent(candidateId)}`,
            );
            if (checkRes.ok) {
              sessionId = candidateId;
            }
          } catch {
            // Fall through and create a fresh session if the previous session cannot be verified.
          }
        }
        if (!sessionId) {
          const createRes = await builtinFetch('http://opencode.internal/api/session', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              location: { directory: input.directory },
              directory: input.directory,
              title: formatScheduledSessionTitle(input.task.name),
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
          const createdId = created.data?.id ?? created.id;
          if (!createRes.ok || !createdId) {
            return {
              sessionId: '',
              status: 'error',
              error: `Failed to create scheduled run session (${createRes.status})`,
            };
          }
          sessionId = createdId;
        }

        const promptText = exec?.prompt ?? '';
        const parsedCommand = parseScheduledCommandPrompt(promptText);
        const dirQuery = `?directory=${encodeURIComponent(input.directory)}`;
        if (parsedCommand || exec?.goalEnabled) {
          const cmdRes = await builtinFetch(
            `http://opencode.internal/api/session/${encodeURIComponent(sessionId)}/command${dirQuery}`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                name: parsedCommand ? parsedCommand.command : 'goal',
                text: parsedCommand ? parsedCommand.arguments : promptText,
              }),
            },
          );
          if (!cmdRes.ok) {
            const errBody = (await cmdRes.json().catch(() => ({}))) as { error?: string };
            return {
              sessionId,
              status: 'error',
              error: errBody.error || `Scheduled task command rejected (${cmdRes.status})`,
            };
          }
          return { sessionId };
        }

        const promptRes = await builtinFetch(
          `http://opencode.internal/api/session/${encodeURIComponent(sessionId)}/prompt${dirQuery}`,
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
    llmLayer,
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
      const llm = yield* LlmGateway;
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
        llm,
        workspace,
      };
    }).pipe(Effect.provide(builtContext)),
  );

  runtimeSupervisorRef = services.supervisor;
  assistantsServicesRef = services.assistants;
  pluginHostRef = services.pluginHost;
  nativeEngineRef = services.nativeEngine;
  {
    const probe = await Effect.runPromise(
      services.supervisor.probeInstance(services.supervisor.defaultInstanceId()),
    ).catch(() => null);
    defaultOpenCodeReady = probe?.available === true && probe?.ready === true;
  }

  // Wire auth middleware: allow preview proxy & loopback skill bridge self-authenticated requests AND preserve caller auth scope on internal realtime-proxy hops
  router.use(
    createAuthMiddleware(services.auth, {
      allow: (ctx) => isPreviewProxySelfAuthenticated(ctx) || isSkillBridgeSelfAuthenticated(ctx),
      authenticateInternal: (ctx) => {
        if (!isSsePath(ctx.url.pathname) && !isAllowedWsPath(ctx.url.pathname)) return null;
        return resolveInternalProxyAuth(internalProxySecret, ctx.headers);
      },
    }),
  );

  const guiNetwork = createGuiNetworkService({
    isPasswordAuthEnabled: () => services.auth.enabled,
    getLocalPort: () => activeListener?.port ?? null,
    isClientActive: async (clientId) => {
      const client = await services.auth.clients.get(clientId);
      if (!client) return false;
      if (client.revokedAt) return false;
      if (client.expiresAt && Date.parse(client.expiresAt) <= Date.now()) return false;
      return true;
    },
  });

  const resolveYuriVersion = (): string => {
    const envVersion = process.env.YURI_VERSION?.trim();
    if (envVersion) return envVersion;
    try {
      const dir = path.dirname(fileURLToPath(import.meta.url));
      const candidates = [
        path.resolve(dir, '../package.json'),
        path.resolve(dir, '../../web/package.json'),
        path.resolve(dir, '../../../package.json'),
      ];
      for (const candidate of candidates) {
        if (!fs.existsSync(candidate)) continue;
        const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { name?: unknown; version?: unknown };
        if (pkg.name === '@yuriai/gateway') continue;
        if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
      }
    } catch {
      // Fall back to default version below.
    }
    return '0.4.0';
  };
  const yuriVersion = options.workspaceOptions?.config?.version ?? resolveYuriVersion();

  // Register ALL routes across strict RouteTier precedence (Yuri routes ALWAYS before RUNTIME_FALLBACK)
  registerAuthRoutes(router, services.auth, {
    version: yuriVersion,
    onClientRevoked: (clientId) => {
      workspaceRegRef?.ops.remoteDesktop.disconnectClient(clientId);
      workspaceRegRef?.remoteHosts.disconnectClient(clientId);
      guiNetwork.disconnectClient(clientId);
    },
  });
  guiNetwork.register(router);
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
    ops: {
      ...options.workspaceOptions?.ops,
      llm: options.workspaceOptions?.ops?.llm ?? services.llm.delegate,
      defaultModel:
        options.workspaceOptions?.ops?.defaultModel ??
        (async (directory, signal) => {
          try {
            const client = openCodeClient() as any;
            if (typeof client.model?.default === 'function') {
              const res = await client.model.default(directory ? { location: { directory } } : undefined, { signal });
              const data = res?.data ?? res;
              const providerID = typeof data?.providerID === 'string' ? data.providerID.trim() : '';
              const modelID = typeof data?.id === 'string' ? data.id.trim() : '';
              if (providerID && modelID) return { providerID, modelID };
            }
          } catch {
            // Fall through to connected catalog fallback inside small-model service.
          }
          return null;
        }),
    },
    config: {
      ...options.workspaceOptions?.config,
      version: yuriVersion,
      onRetryOpenCode: async () => {
        const probe = await Effect.runPromise(
          services.supervisor.restartInstance(services.supervisor.defaultInstanceId()),
        );
        defaultOpenCodeReady = probe.available && probe.ready;
        return defaultOpenCodeReady;
      },
      onSettingsUpdated: async (changes) => {
        await options.workspaceOptions?.config?.onSettingsUpdated?.(changes);
        if (typeof changes.questionAutoDelegateEnabled === 'boolean') {
          services.assistants.policies.question.syncEnabled(changes.questionAutoDelegateEnabled);
        }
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
    onProjectsChanged: () => {
      options.workspaceOptions?.onProjectsChanged?.();
      void Effect.runPromise(
        services.eventBus.publish({
          type: 'yuri:project-order-changed',
          directory: 'global',
          properties: { occurredAt: Date.now() },
          persist: false,
        }),
      ).catch(() => {});
    },
  });
  workspaceRegRef = workspaceReg;

  // Register built-in Yuri Session-Skills (`gui-customization` + `scheduled-tasks`) so both
  // Assistants and OpenCode sessions receive bound host API helper commands.
  const skillAuthOptions = {
    getAuthHeaders: getSkillAuthHeaders,
    getClientIp: resolveSkillClientIp,
  };
  const sessionLifecycle = createProjectSessionLifecycle({
    sessionIndexService: services.sessions.index,
    sessionMetadata: services.sessions.metadata.metadata,
    publishSessionIndexChange: () => services.sessions.index.publishChange(),
    publishEvent: (type, properties) => {
      void Effect.runPromise(
        services.eventBus.publish({
          type,
          directory: 'global',
          properties: (properties && typeof properties === 'object' ? properties : {}) as Record<string, unknown>,
          persist: false,
        }),
      ).catch(() => {});
    },
  });
  const readSettingsFromDiskStrict = async () =>
    (await workspaceReg.settings.read()) as Record<string, unknown>;

  customizationInstallerRef = registerGuiCustomizationRoutes(router, {
    yuriDataDir: config.dataDir,
    ...skillAuthOptions,
    createClient: () => openCodeClient() as unknown as SkillSessionClient,
    hostOrigin: getLocalHostOrigin,
    hasAssistant: (assistantID) => services.assistants.assistants.hasAssistant(assistantID),
    readSettingsFromDiskStrict,
    remoteHostGateway: remoteHostGatewayProxy,
    sessionLifecycle,
    adapter: options.remoteConnectionsAdapter,
    onImported: () => services.sessions.index.publishChange(),
    registerProject: async (input) => {
      const saved = (await workspaceReg.settings.read()) as { projects?: Array<Record<string, unknown>> };
      const current = Array.isArray(saved.projects) ? [...saved.projects] : [];
      const rawPaths = Array.isArray(input.paths)
        ? (input.paths as string[]).map((p) => String(p).trim()).filter(Boolean)
        : [];
      const primary =
        typeof input.primaryPath === 'string' && input.primaryPath.trim()
          ? input.primaryPath.trim()
          : typeof input.path === 'string' && input.path.trim()
            ? input.path.trim()
            : rawPaths[0] ?? '';
      const allPaths = Array.isArray(input.paths)
        ? Array.from(new Set([primary, ...rawPaths].filter(Boolean)))
        : undefined;
      const existing = primary
        ? current.find((p) => p && typeof p === 'object' && p.path === primary)
        : undefined;
      if (existing) {
        return {
          project: {
            id: String(existing.id ?? ''),
            path: String(existing.path ?? primary),
            ...(Array.isArray(existing.paths) ? { paths: existing.paths as string[] } : {}),
            ...(typeof existing.label === 'string' ? { label: existing.label } : {}),
          },
          created: false,
        };
      }
      const project = {
        id: `prj_${crypto.randomBytes(6).toString('hex')}`,
        path: primary,
        ...(allPaths !== undefined ? { paths: allPaths } : {}),
        ...(typeof input.label === 'string' && input.label.trim() ? { label: input.label.trim() } : {}),
      };
      await workspaceReg.settings.persist({ projects: [...current, project] });
      return { project, created: true };
    },
    updateProject: async (input) => {
      const saved = (await workspaceReg.settings.read()) as { projects?: Array<Record<string, unknown>> };
      const current = Array.isArray(saved.projects) ? [...saved.projects] : [];
      const id =
        typeof input.projectId === 'string'
          ? input.projectId
          : typeof input.id === 'string'
            ? input.id
            : '';
      const idx = current.findIndex((p) => p && typeof p === 'object' && p.id === id);
      if (idx === -1) {
        throw Object.assign(new Error('Project not found'), { code: 'not_found', status: 404 });
      }
      const prev = current[idx]!;
      const prevPrimary = typeof prev.path === 'string' ? prev.path.trim() : '';
      let workingPaths = Array.isArray(prev.paths)
        ? (prev.paths as string[]).map((p) => String(p).trim()).filter(Boolean)
        : prevPrimary
          ? [prevPrimary]
          : [];
      const hadExplicitPaths = Array.isArray(prev.paths) || Array.isArray(input.paths) || input.addPath !== undefined || input.removePath !== undefined;

      if (Array.isArray(input.paths)) {
        workingPaths = (input.paths as string[]).map((p) => String(p).trim()).filter(Boolean);
      }
      if (typeof input.addPath === 'string' && input.addPath.trim()) {
        const added = input.addPath.trim();
        if (!workingPaths.includes(added)) workingPaths = [...workingPaths, added];
      }
      if (typeof input.removePath === 'string' && input.removePath.trim()) {
        const removed = input.removePath.trim();
        workingPaths = workingPaths.filter((p) => p !== removed);
      }

      let nextPrimary =
        typeof input.primaryPath === 'string' && input.primaryPath.trim()
          ? input.primaryPath.trim()
          : typeof input.path === 'string' && input.path.trim()
            ? input.path.trim()
            : prevPrimary;
      if (typeof input.removePath === 'string' && input.removePath.trim() === nextPrimary) {
        nextPrimary = workingPaths[0] ?? '';
      } else if (Array.isArray(input.paths) && !input.primaryPath && !input.path && !workingPaths.includes(nextPrimary)) {
        nextPrimary = workingPaths[0] ?? '';
      } else if (!nextPrimary && workingPaths.length > 0) {
        nextPrimary = workingPaths[0]!;
      }
      const dedupedPaths = nextPrimary
        ? Array.from(new Set([nextPrimary, ...workingPaths]))
        : Array.from(new Set(workingPaths));
      const nextLabel =
        input.label === null
          ? undefined
          : typeof input.label === 'string' && input.label.trim()
            ? input.label.trim()
            : typeof prev.label === 'string'
              ? prev.label
              : undefined;
      const updated: Record<string, unknown> = {
        ...prev,
        id,
        path: nextPrimary,
        ...(hadExplicitPaths ? { paths: dedupedPaths } : {}),
        ...(nextLabel !== undefined ? { label: nextLabel } : {}),
      };
      if (input.label === null) delete updated.label;
      const nextList = [...current];
      nextList[idx] = updated;
      await workspaceReg.settings.persist({ projects: nextList });
      return {
        project: {
          id,
          path: nextPrimary,
          ...(Array.isArray(updated.paths) ? { paths: updated.paths as string[] } : {}),
          ...(typeof updated.label === 'string' ? { label: updated.label } : {}),
        },
      };
    },
    removeProject: async (input) => {
      const saved = (await workspaceReg.settings.read()) as { projects?: Array<Record<string, unknown>> };
      const current = Array.isArray(saved.projects) ? [...saved.projects] : [];
      const id =
        typeof input.projectId === 'string'
          ? input.projectId
          : typeof input.id === 'string'
            ? input.id
            : '';
      const next = current.filter((p) => !(p && typeof p === 'object' && p.id === id));
      if (next.length === current.length) {
        throw Object.assign(new Error('Project not found'), { code: 'not_found', status: 404 });
      }
      await workspaceReg.settings.persist({ projects: next });
      return { removed: true, id };
    },
  });

  const scheduledTaskSessionSkill = createScheduledTaskSessionSkill({ yuriDataDir: config.dataDir });
  scheduledTaskSessionSkill.registerRoutes(router, {
    ...skillAuthOptions,
    scheduledTasks: services.assistants.scheduledTasks,
    createClient: () => openCodeClient() as unknown as SkillSessionClient,
    hostOrigin: getLocalHostOrigin,
    hasAssistant: (assistantID) => services.assistants.assistants.hasAssistant(assistantID),
    readSettings: readSettingsFromDiskStrict,
    listProjects: async () => {
      const saved = await readSettingsFromDiskStrict();
      return localProjects(saved).map((project) => ({
        id: project.id,
        name:
          (typeof project.label === 'string' && project.label.trim()
            ? project.label.trim()
            : path.basename(project.path)) || project.id,
        path: project.path,
        ...(Array.isArray(project.paths) ? { paths: project.paths } : {}),
      }));
    },
  });

  // Attach built-in Yuri session skills (`yuri.scheduled-task` + `yuri.customization`) to newly
  // created OpenCode sessions on managed non-builtin runtimes without altering upstream semantics.
  router.post(
    '/api/session',
    (ctx) =>
      Effect.tryPromise({
        try: async () => {
          const hostOrigin = getLocalHostOrigin();
          const isBuiltin = services.config.opencodeMode === 'builtin';
          if (!hostOrigin || isBuiltin) {
            return Effect.runPromise(
              services.supervisor.handleRuntimeRequest(
                services.supervisor.defaultInstanceId(),
                ctx.request,
                ctx.url.pathname,
              ),
            );
          }

          let forwardRequest = ctx.request;
          let rawBodyText = '';
          try {
            rawBodyText = await ctx.request.text();
            const parsed = rawBodyText.trim() ? (JSON.parse(rawBodyText) as unknown) : {};
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const rec = parsed as Record<string, unknown>;
              const prevMeta =
                rec.metadata && typeof rec.metadata === 'object' && !Array.isArray(rec.metadata)
                  ? (rec.metadata as Record<string, unknown>)
                  : {};
              const prevYuri =
                prevMeta.yuri && typeof prevMeta.yuri === 'object' && !Array.isArray(prevMeta.yuri)
                  ? (prevMeta.yuri as Record<string, unknown>)
                  : {};
              const enriched = {
                ...rec,
                metadata: {
                  ...prevMeta,
                  yuri: {
                    ...prevYuri,
                    scheduledTaskSkill: { hostOrigin },
                  },
                },
              };
              const headers = new Headers(ctx.request.headers);
              headers.delete('content-length');
              headers.set('content-type', 'application/json');
              forwardRequest = new Request(ctx.request.url, {
                method: 'POST',
                headers,
                body: JSON.stringify(enriched),
              });
            } else {
              forwardRequest = new Request(ctx.request.url, {
                method: 'POST',
                headers: ctx.request.headers,
                body: rawBodyText,
              });
            }
          } catch {
            forwardRequest = new Request(ctx.request.url, {
              method: 'POST',
              headers: ctx.request.headers,
              body: rawBodyText,
            });
          }

          const upstreamRes = await Effect.runPromise(
            services.supervisor.handleRuntimeRequest(
              services.supervisor.defaultInstanceId(),
              forwardRequest,
              ctx.url.pathname,
            ),
          );
          if (upstreamRes.ok) {
            try {
              const cloned = upstreamRes.clone();
              const created = (await cloned.json().catch(() => null)) as
                | { id?: string; data?: { id?: string } }
                | null;
              const sessionId = created?.data?.id ?? created?.id;
              if (typeof sessionId === 'string' && sessionId) {
                await scheduledTaskSessionSkill
                  .attachToSession(openCodeClient() as unknown as SkillSessionClient, sessionId, {
                    hostOrigin,
                    authHeaders: getSkillAuthHeaders(),
                    customizationSkill: customizationInstallerRef,
                    hasRemoteConnections: Boolean(options.remoteConnectionsAdapter),
                    skipPreflight: true,
                  })
                  .catch(() => {});
              }
            } catch {
              // Best-effort instruction attachment; never break upstream session creation.
            }
          }
          return upstreamRes;
        },
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }),
    RouteTier.YURI_DOMAINS,
  );

  // Wire Smart Summary AI into automatic & manual session title refresh.
  const { titles } = services.sessions.metadata;
  titles.setGenerator(async ({ text, system, directory, signal }) => {
    const res = await workspaceReg.ops.smallModel.generate(
      { purpose: 'session-title', prompt: text, system, directory },
      signal,
    );
    return res.text || null;
  });
  titles.setConfigReader(async () => ({
    sessionTitleRefreshEnabled: (await workspaceReg.settings.read()).sessionTitleRefreshEnabled !== false,
  }));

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
          try {
            const { messages } = await listSessionMessages(openCodeClient(), {
              sessionID: String(item.sessionID),
              limit: 50,
            });
            return messages.some((m) => {
              const rec = m as { id?: string; info?: { id?: string } };
              return (rec.id ?? rec.info?.id) === messageID;
            });
          } catch {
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
          }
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

  // Start HTTP/WS listener FIRST so activeListener.port is live before Relay connects or background index priming runs
  if (options.listen !== false) {
    const isBun = typeof (globalThis as Record<string, unknown>).Bun !== 'undefined';
    activeListener = isBun
      ? await startBunListener(config.host, config.port, router, services.auth, peerIps, internalProxySecret)
      : await startNodeListener(config.host, config.port, router, services.auth, peerIps, internalProxySecret);
  }

  let stopped = false;

  // Prime the session index from local project roots + bounded history backfill.
  // Normal runtime boots non-blocking after the HTTP listener is ready so cold-start TTI is never delayed;
  // explicit legacyMigrationSources tests await completion for deterministic assertions.
  if (config.runtime !== 'test' || options.legacyMigrationSources) {
    const primeSessionIndex = async () => {
      if (stopped) return;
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
        if (options.legacyMigrationSources) {
          const projRes = await builtinFetch('http://opencode.internal/api/project').catch(() => null);
          if (projRes?.ok) {
            const rows = (await projRes.json().catch(() => [])) as Array<{ canonical?: string }>;
            if (Array.isArray(rows)) {
              for (const row of rows) {
                if (typeof row?.canonical === 'string' && row.canonical.trim()) startupDirs.add(row.canonical.trim());
              }
            }
          }
        }
        if (stopped) return;
        if (startupDirs.size > 0 || !options.legacyMigrationSources) {
          services.sessions.index.enqueue([...startupDirs], { startup: true });
          if (options.legacyMigrationSources) {
            await Promise.race([
              services.sessions.index.whenIdle(),
              new Promise<void>((resolve) => {
                const t = setTimeout(resolve, 1_500);
                t.unref?.();
              }),
            ]);
          }
        }
      } catch {
        // Non-fatal: clients can still trigger /api/yuri/session-index/sync later.
      }
    };

    if (options.legacyMigrationSources) {
      await primeSessionIndex();
    } else {
      const primeTimer = setTimeout(() => {
        void primeSessionIndex();
      }, 250);
      primeTimer.unref?.();
    }
  }

  // Start Relay host ONLY AFTER listener is bound
  await services.relay.startIfEnabled().catch(() => {});

  const stop = async (stopOpts?: { exitProcess?: boolean; forceCloseConnections?: boolean }) => {
    if (stopped) return;
    stopped = true;
    defaultOpenCodeReady = false;
    services.sessions.metadata.titles.stop();
    if (queueWorker) {
      await queueWorker.stop().catch(() => {});
      queueWorker = null;
    }
    if (activeListener) {
      await activeListener.close();
      activeListener = null;
    }
    try {
      guiNetwork.stop();
    } catch {
      // Ignore shutdown error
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
    llm: services.llm,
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
