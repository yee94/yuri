import bundledWasmModule from '../wasm/yuri_relay_wasm.wasm';
import {
  createWasmEngine,
  type Action,
  type EngineSnapshot,
  type SocketAttachment,
  type WasmRelayEngine,
} from './wasm-bridge.ts';

export { createWasmEngine };
export type {
  AcceptResult,
  Action,
  ActionsResult,
  ActionsWithDeadlineResult,
  AdmitResult,
  ControlRequest,
  Direction,
  EngineReasons,
  EngineSnapshot,
  FrameDecision,
  FrameMetaResult,
  ParsedRequest,
  Role,
  SocketAttachment,
  TimerKind,
  WasmEngineConfig,
  WasmRelayEngine,
} from './wasm-bridge.ts';

export interface WorkerEnv {
  YURI_RELAY: DurableObjectNamespace;
  YURI_RELAY_PATH?: string;
  YURI_RELAY_LIMITS_JSON?: string;
  YURI_RELAY_HIBERNATION?: string;
  __WASM_MODULE?: WebAssembly.Module;
}

interface BufferedFrame {
  data: string | ArrayBuffer;
  bytes: number;
}

const MAX_TIMEOUT_MS = 2_147_483_647;
const HEX_TABLE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

let injectedWasmModule: WebAssembly.Module | null = null;

export function setWasmModule(module: WebAssembly.Module | null): void {
  injectedWasmModule = module;
}

function resolveWasmModule(
  env: Partial<WorkerEnv> | undefined,
  override?: WebAssembly.Module,
): WebAssembly.Module {
  if (override instanceof WebAssembly.Module) {
    return override;
  }
  if (env?.__WASM_MODULE instanceof WebAssembly.Module) {
    return env.__WASM_MODULE;
  }
  if (injectedWasmModule instanceof WebAssembly.Module) {
    return injectedWasmModule;
  }
  if (bundledWasmModule instanceof WebAssembly.Module) {
    return bundledWasmModule;
  }
  throw new Error('Compiled yuri_relay_wasm.wasm module is unavailable');
}

function response(status: number, body: string | null = null, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      'cache-control': 'no-store',
      ...headers,
    },
  });
}

function closeReasonForCode(code: number): string {
  switch (code) {
    case 1000:
      return '';
    case 1008:
      return 'malformed';
    case 1012:
      return 'away';
    case 4001:
      return 'control replaced';
    case 4002:
      return 'data attach';
    case 4003:
      return 'heartbeat';
    case 4008:
      return 'host unavailable';
    case 4010:
      return 'auth rejected';
    case 4029:
      return 'limit exceeded';
    default:
      return 'rejected';
  }
}

function generateRandomHex32(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += HEX_TABLE[bytes[i]!]!;
  }
  return out;
}

function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function payloadByteLength(data: string | ArrayBuffer | ArrayBufferView): number {
  if (typeof data === 'string') {
    return utf8ByteLength(data);
  }
  if (data instanceof ArrayBuffer) {
    return data.byteLength;
  }
  if (ArrayBuffer.isView(data)) {
    return data.byteLength;
  }
  return utf8ByteLength(String(data));
}

function parseWorkerConfig(env: Partial<WorkerEnv> | undefined): {
  path: string;
  limits: Record<string, unknown>;
  hibernation: boolean;
} {
  const rawPath = env?.YURI_RELAY_PATH;
  const path = rawPath === undefined ? '/ws' : rawPath;
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[?#]/.test(path)) {
    throw new Error('Invalid YURI_RELAY_PATH');
  }

  let limits: Record<string, unknown> = {};
  const rawLimits = env?.YURI_RELAY_LIMITS_JSON;
  if (rawLimits !== undefined && rawLimits !== '') {
    if (typeof rawLimits !== 'string') {
      throw new Error('Invalid YURI_RELAY_LIMITS_JSON');
    }
    const parsed: unknown = JSON.parse(rawLimits);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid YURI_RELAY_LIMITS_JSON');
    }
    limits = parsed as Record<string, unknown>;
  }

  const hibernation = env?.YURI_RELAY_HIBERNATION === 'true';
  return { path, limits, hibernation };
}

function isValidAttachment(value: unknown): value is SocketAttachment {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.socketId === 'number' &&
    Number.isSafeInteger(obj.socketId) &&
    obj.socketId > 0 &&
    (obj.role === 'client' || obj.role === 'host-control' || obj.role === 'host-data') &&
    typeof obj.serverId === 'string' &&
    typeof obj.ip === 'string'
  );
}

const REPLAY_STORAGE_KEY = 'relay:replay:v1';
const PRE_ATTACH_PREFIX = 'relay:preattach:v1:';

interface StoredBufferedFrame {
  binary: boolean;
  text?: string;
  bytes?: number[];
  byteLen: number;
}

export class YuriRelay {
  private readonly state: DurableObjectState;
  private readonly relayPath: string;
  private readonly hibernation: boolean;
  private readonly engine: WasmRelayEngine;
  private readonly sockets = new Map<number, CloudflareWebSocket>();
  private readonly socketIds = new Map<CloudflareWebSocket, number>();
  private readonly preAttachBuffers = new Map<number, BufferedFrame[]>();
  private nextSocketId = 1;
  private timerHandle: unknown = null;
  private scheduledDeadlineMs: number | null = null;
  private alarmChain: Promise<void> = Promise.resolve();
  private storageChain: Promise<void> = Promise.resolve();
  private hibernationReady: Promise<void> | null = null;
  private disposed = false;

  constructor(state: DurableObjectState, env: Partial<WorkerEnv> = {}, wasmModuleOverride?: WebAssembly.Module) {
    this.state = state;
    const config = parseWorkerConfig(env);
    this.relayPath = config.path;
    this.hibernation = config.hibernation;

    const wasmModule = resolveWasmModule(env, wasmModuleOverride);
    this.engine = createWasmEngine(wasmModule, {
      path: config.path,
      limits: config.limits,
    });

    if (this.hibernation) {
      this.restoreFromHibernation();
      const hydrate = async (): Promise<void> => {
        const nowMs = Date.now();
        try {
          const persistedReplay = await this.state.storage.get<Array<[string, number]>>(REPLAY_STORAGE_KEY);
          if (Array.isArray(persistedReplay) && persistedReplay.length > 0) {
            this.engine.restoreReplay(persistedReplay, nowMs);
          }
          for (const socketId of this.sockets.keys()) {
            const stored = await this.state.storage.get<StoredBufferedFrame[]>(
              `${PRE_ATTACH_PREFIX}${socketId}`,
            );
            if (Array.isArray(stored) && stored.length > 0) {
              const restoredFrames: BufferedFrame[] = [];
              for (const item of stored) {
                if (item.binary && Array.isArray(item.bytes)) {
                  const arr = new Uint8Array(item.bytes);
                  restoredFrames.push({ data: arr.buffer, bytes: item.byteLen });
                } else if (!item.binary && typeof item.text === 'string') {
                  restoredFrames.push({ data: item.text, bytes: item.byteLen });
                }
              }
              if (restoredFrames.length > 0) {
                this.preAttachBuffers.set(socketId, restoredFrames);
              }
            }
          }
        } catch {
          // Storage read failure degrades safely without crashing constructor.
        }
      };
      this.hibernationReady = this.state.blockConcurrencyWhile
        ? this.state.blockConcurrencyWhile(hydrate)
        : hydrate();
      this.state.waitUntil?.(this.hibernationReady);
    }
  }

  fetch(request: Request): Response | Promise<Response> {
    if (this.hibernationReady) {
      const ready = this.hibernationReady;
      return ready.then(() => {
        this.hibernationReady = null;
        return this.handleFetchSync(request);
      });
    }
    return this.handleFetchSync(request);
  }

  private handleFetchSync(request: Request): Response {
    const url = new URL(request.url);
    const isUpgrade = request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
    if (!isUpgrade) {
      if (
        (url.pathname === '/healthz' || url.pathname === '/readyz') &&
        (request.method === 'GET' || request.method === 'HEAD')
      ) {
        return response(200, request.method === 'HEAD' ? null : '{"status":"ok"}', {
          'content-type': 'application/json',
        });
      }
      return response(url.pathname === this.relayPath ? 426 : 404);
    }

    if (request.method !== 'GET') {
      return response(405);
    }

    // Cloudflare replaces CF-Connecting-IP at public ingress. Never trust X-Forwarded-For.
    const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    const nowMs = Date.now();
    const admission = this.engine.admit(url.pathname + url.search, ip, nowMs);

    const pair = new WebSocketPair();
    const clientWs = pair[0];
    const serverWs = pair[1];

    if (!admission.ok) {
      if (this.hibernation) {
        this.state.acceptWebSocket(serverWs);
      } else {
        serverWs.accept();
      }
      try {
        serverWs.close(admission.code, closeReasonForCode(admission.code));
      } catch {
        // ignore close failure on already closed socket
      }
      return new Response(null, { status: 101, webSocket: clientWs });
    }

    const socketId = this.nextSocketId;
    this.nextSocketId += 1;
    this.sockets.set(socketId, serverWs);
    this.socketIds.set(serverWs, socketId);

    if (this.hibernation) {
      this.state.acceptWebSocket(serverWs);
    } else {
      serverWs.accept();
      this.bindStandardListeners(socketId, serverWs);
    }

    const randomHex32 = admission.parsed.role === 'client' ? generateRandomHex32() : undefined;
    const accepted = this.engine.accept(socketId, admission.parsed, ip, nowMs, randomHex32);

    if (this.hibernation && admission.parsed.role !== 'client') {
      this.persistReplayEntries(nowMs);
    }

    if (this.hibernation && accepted.attachment !== null) {
      serverWs.serializeAttachment?.(accepted.attachment);
    }

    const refreshedHosts = new Set<string>();
    if (this.hibernation && accepted.attachment !== null) {
      if (admission.parsed.role === 'host-data' || admission.parsed.role === 'host-control') {
        refreshedHosts.add(admission.parsed.serverId);
      }
    }

    const latestDeadline = this.applyActions(accepted.actions, nowMs, accepted.nextDeadlineMs, refreshedHosts);
    if (this.hibernation && refreshedHosts.size > 0) {
      this.refreshAttachmentsForHosts(refreshedHosts);
    }
    this.syncTimer(latestDeadline);

    return new Response(null, { status: 101, webSocket: clientWs });
  }

  webSocketMessage(ws: CloudflareWebSocket, message: string | ArrayBuffer): void {
    if (this.disposed) return;
    const socketId = this.socketIds.get(ws);
    if (socketId === undefined) return;
    this.handleMessage(socketId, message);
  }

  webSocketClose(ws: CloudflareWebSocket, _code: number, _reason: string, _wasClean: boolean): void {
    if (this.disposed) return;
    const socketId = this.socketIds.get(ws);
    if (socketId === undefined) return;
    this.handleClose(socketId);
  }

  webSocketError(ws: CloudflareWebSocket, _error: unknown): void {
    if (this.disposed) return;
    const socketId = this.socketIds.get(ws);
    if (socketId === undefined) return;
    this.handleClose(socketId);
  }

  async alarm(): Promise<void> {
    if (this.disposed) return;
    // Current alarm has fired and been consumed by the runtime.
    this.scheduledDeadlineMs = null;
    const nowMs = Date.now();
    const res = this.engine.pollTimers(nowMs);
    const refreshedHosts = new Set<string>();
    const latestDeadline = this.applyActions(res.actions, nowMs, res.nextDeadlineMs, refreshedHosts);
    if (this.hibernation && refreshedHosts.size > 0) {
      this.refreshAttachmentsForHosts(refreshedHosts);
    }
    await this.syncTimerAsync(latestDeadline);
  }

  snapshot(): EngineSnapshot {
    return this.engine.snapshot();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearStandardTimer();
    this.preAttachBuffers.clear();

    let actions: Action[] = [];
    try {
      actions = this.engine.dispose().actions;
    } catch {
      // ignore dispose errors on teardown
    }

    for (const action of actions) {
      if (action.type === 'closeSocket') {
        const ws = this.sockets.get(action.socketId);
        if (ws) {
          this.sockets.delete(action.socketId);
          this.socketIds.delete(ws);
          try {
            ws.close(action.code, action.reason);
          } catch {
            // ignore
          }
        }
      }
    }

    for (const [socketId, ws] of this.sockets) {
      this.sockets.delete(socketId);
      this.socketIds.delete(ws);
      try {
        ws.close(1012, 'server stopping');
      } catch {
        // ignore
      }
    }

    this.engine.destroy();
  }

  private bindStandardListeners(socketId: number, ws: CloudflareWebSocket): void {
    ws.addEventListener('message', (event) => {
      if (this.disposed) return;
      this.handleMessage(socketId, event.data);
    });
    ws.addEventListener('close', () => {
      if (this.disposed) return;
      this.handleClose(socketId);
    });
    ws.addEventListener('error', () => {
      if (this.disposed) return;
      this.handleClose(socketId);
    });
  }

  private restoreFromHibernation(): void {
    const existingSockets = this.state.getWebSockets();
    const attachments: SocketAttachment[] = [];

    for (const ws of existingSockets) {
      const raw = ws.deserializeAttachment?.();
      if (!isValidAttachment(raw)) {
        try {
          ws.close(1012, 'stale socket');
        } catch {
          // ignore
        }
        continue;
      }
      this.sockets.set(raw.socketId, ws);
      this.socketIds.set(ws, raw.socketId);
      if (raw.socketId >= this.nextSocketId) {
        this.nextSocketId = raw.socketId + 1;
      }
      attachments.push(raw);
    }

    if (attachments.length === 0) {
      return;
    }

    const nowMs = Date.now();
    const restored = this.engine.restoreAttachments(attachments, nowMs);
    const refreshedHosts = new Set<string>();
    const latestDeadline = this.applyActions(restored.actions, nowMs, restored.nextDeadlineMs, refreshedHosts);
    if (refreshedHosts.size > 0) {
      this.refreshAttachmentsForHosts(refreshedHosts);
    }
    this.syncTimer(latestDeadline, true);
  }

  private handleMessage(socketId: number, data: string | ArrayBuffer): void {
    const nowMs = Date.now();
    const bytes = payloadByteLength(data);
    const result = this.engine.frameMeta(socketId, bytes, nowMs);
    const decision = result.decision;

    if (decision.decision === 'forward') {
      const targetWs = this.sockets.get(decision.targetSocketId);
      if (!targetWs) {
        const fail = this.engine.sendFailure(socketId, nowMs);
        const refreshedHosts = new Set<string>();
        const latestDeadline = this.applyActions(fail.actions, nowMs, fail.nextDeadlineMs, refreshedHosts);
        if (this.hibernation && refreshedHosts.size > 0) {
          this.refreshAttachmentsForHosts(refreshedHosts);
        }
        this.syncTimer(latestDeadline);
        return;
      }
      try {
        targetWs.send(data);
      } catch {
        const fail = this.engine.sendFailure(socketId, nowMs);
        const refreshedHosts = new Set<string>();
        const latestDeadline = this.applyActions(fail.actions, nowMs, fail.nextDeadlineMs, refreshedHosts);
        if (this.hibernation && refreshedHosts.size > 0) {
          this.refreshAttachmentsForHosts(refreshedHosts);
        }
        this.syncTimer(latestDeadline);
        return;
      }
      const flushed = this.engine.frameFlushed(socketId, decision.direction, bytes);
      if (flushed.actions.length > 0) {
        const refreshedHosts = new Set<string>();
        this.applyActions(flushed.actions, nowMs, result.nextDeadlineMs, refreshedHosts);
        if (this.hibernation && refreshedHosts.size > 0) {
          this.refreshAttachmentsForHosts(refreshedHosts);
        }
      }
      return;
    }

    if (decision.decision === 'bufferBeforeAttach') {
      let queue = this.preAttachBuffers.get(socketId);
      if (!queue) {
        queue = [];
        this.preAttachBuffers.set(socketId, queue);
      }
      queue.push({ data, bytes });
      if (this.hibernation) {
        this.persistPreAttachBuffer(socketId, queue);
      }
      return;
    }

    if (decision.decision === 'reject') {
      this.preAttachBuffers.delete(socketId);
      if (this.hibernation) {
        this.deletePreAttachBuffer(socketId);
      }
      const refreshedHosts = new Set<string>();
      const latestDeadline = this.applyActions(result.actions, nowMs, result.nextDeadlineMs, refreshedHosts);
      if (this.hibernation && refreshedHosts.size > 0) {
        this.refreshAttachmentsForHosts(refreshedHosts);
      }
      this.syncTimer(latestDeadline);
    }
  }

  private handleClose(socketId: number): void {
    const ws = this.sockets.get(socketId);
    if (!ws) return;
    this.sockets.delete(socketId);
    this.socketIds.delete(ws);
    this.preAttachBuffers.delete(socketId);
    if (this.hibernation) {
      this.deletePreAttachBuffer(socketId);
    }

    const nowMs = Date.now();
    const res = this.engine.close(socketId, nowMs);
    const refreshedHosts = new Set<string>();
    const latestDeadline = this.applyActions(res.actions, nowMs, res.nextDeadlineMs, refreshedHosts);
    if (this.hibernation && refreshedHosts.size > 0) {
      this.refreshAttachmentsForHosts(refreshedHosts);
    }
    this.syncTimer(latestDeadline);
  }

  private applyActions(
    initialActions: Action[],
    nowMs: number,
    initialDeadlineMs: number | null,
    refreshedHosts?: Set<string>,
  ): number | null {
    if (initialActions.length === 0) {
      return initialDeadlineMs;
    }

    const queue: Action[] = [...initialActions];
    let latestDeadline = initialDeadlineMs;

    for (let i = 0; i < queue.length; i += 1) {
      const action = queue[i]!;

      switch (action.type) {
        case 'sendControl': {
          const ws = this.sockets.get(action.socketId);
          if (!ws) {
            const fail = this.engine.controlSendFailure(action.socketId, nowMs);
            latestDeadline = fail.nextDeadlineMs;
            queue.push(...fail.actions);
            break;
          }
          try {
            ws.send(action.json);
            this.engine.controlSent(action.socketId, utf8ByteLength(action.json));
          } catch {
            const fail = this.engine.controlSendFailure(action.socketId, nowMs);
            latestDeadline = fail.nextDeadlineMs;
            queue.push(...fail.actions);
          }
          break;
        }

        case 'flushBufferedToData': {
          const buffered = this.preAttachBuffers.get(action.clientSocketId);
          this.preAttachBuffers.delete(action.clientSocketId);
          if (this.hibernation) {
            this.deletePreAttachBuffer(action.clientSocketId);
          }
          if (!buffered || buffered.length === 0) {
            break;
          }
          const targetWs = this.sockets.get(action.dataSocketId);
          if (!targetWs) {
            const fail = this.engine.sendFailure(action.dataSocketId, nowMs);
            latestDeadline = fail.nextDeadlineMs;
            queue.push(...fail.actions);
            break;
          }
          for (const frame of buffered) {
            try {
              targetWs.send(frame.data);
            } catch {
              const fail = this.engine.sendFailure(action.dataSocketId, nowMs);
              latestDeadline = fail.nextDeadlineMs;
              queue.push(...fail.actions);
              break;
            }
            const flushed = this.engine.frameFlushed(action.clientSocketId, 'toData', frame.bytes);
            if (flushed.actions.length > 0) {
              queue.push(...flushed.actions);
            }
          }
          break;
        }

        case 'closeSocket': {
          this.preAttachBuffers.delete(action.socketId);
          const ws = this.sockets.get(action.socketId);
          if (ws) {
            this.sockets.delete(action.socketId);
            this.socketIds.delete(ws);
            try {
              ws.close(action.code, action.reason);
            } catch {
              // ignore close failure
            }
          }
          const closed = this.engine.close(action.socketId, nowMs);
          latestDeadline = closed.nextDeadlineMs;
          if (closed.actions.length > 0) {
            queue.push(...closed.actions);
          }
          break;
        }

        case 'scheduleTimer': {
          if (refreshedHosts && action.timer.kind === 'grace') {
            refreshedHosts.add(action.timer.serverId);
          }
          break;
        }

        case 'cancelTimer': {
          if (refreshedHosts) {
            refreshedHosts.add(action.timer.serverId);
          }
          break;
        }

        case 'setSourcePaused': {
          // Cloudflare Workers WebSockets do not expose TCP read pause/resume.
          break;
        }
      }
    }

    return latestDeadline;
  }

  private refreshAttachmentsForHosts(serverIds: Set<string>): void {
    for (const [socketId, ws] of this.sockets) {
      const existing = ws.deserializeAttachment?.();
      if (isValidAttachment(existing) && !serverIds.has(existing.serverId)) {
        continue;
      }
      const latest = this.engine.exportAttachment(socketId);
      if (latest !== null) {
        ws.serializeAttachment?.(latest);
      }
    }
  }

  private clearStandardTimer(): void {
    if (this.timerHandle !== null) {
      clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }
    this.scheduledDeadlineMs = null;
  }

  private syncTimer(deadlineMs: number | null, forceClearAlarm = false): void {
    if (this.disposed) return;
    if (this.hibernation) {
      const task = this.syncTimerAsync(deadlineMs, forceClearAlarm);
      this.state.waitUntil?.(task);
      return;
    }

    if (deadlineMs === null) {
      this.clearStandardTimer();
      return;
    }

    if (this.scheduledDeadlineMs === deadlineMs && this.timerHandle !== null) {
      return;
    }

    this.clearStandardTimer();
    this.scheduledDeadlineMs = deadlineMs;
    const delayMs = Math.min(MAX_TIMEOUT_MS, Math.max(0, deadlineMs - Date.now()));
    this.timerHandle = setTimeout(() => {
      this.timerHandle = null;
      this.scheduledDeadlineMs = null;
      if (this.disposed) return;
      const nowMs = Date.now();
      const res = this.engine.pollTimers(nowMs);
      const latestDeadline = this.applyActions(res.actions, nowMs, res.nextDeadlineMs);
      this.syncTimer(latestDeadline);
    }, delayMs);
  }

  private persistReplayEntries(nowMs: number): void {
    const entries = this.engine.exportReplay(nowMs);
    this.storageChain = this.storageChain
      .then(async () => {
        if (this.disposed) return;
        if (entries.length === 0) {
          await this.state.storage.delete(REPLAY_STORAGE_KEY);
        } else {
          await this.state.storage.put(REPLAY_STORAGE_KEY, entries);
        }
      })
      .catch(() => {});
    this.state.waitUntil?.(this.storageChain);
  }

  private persistPreAttachBuffer(socketId: number, queue: BufferedFrame[]): void {
    const serialized: StoredBufferedFrame[] = queue.map((item) =>
      typeof item.data === 'string'
        ? { binary: false, text: item.data, byteLen: item.bytes }
        : { binary: true, bytes: Array.from(new Uint8Array(item.data)), byteLen: item.bytes },
    );
    this.storageChain = this.storageChain
      .then(async () => {
        if (this.disposed) return;
        await this.state.storage.put(`${PRE_ATTACH_PREFIX}${socketId}`, serialized);
      })
      .catch(() => {});
    this.state.waitUntil?.(this.storageChain);
  }

  private deletePreAttachBuffer(socketId: number): void {
    this.storageChain = this.storageChain
      .then(async () => {
        await this.state.storage.delete(`${PRE_ATTACH_PREFIX}${socketId}`);
      })
      .catch(() => {});
    this.state.waitUntil?.(this.storageChain);
  }

  private syncTimerAsync(deadlineMs: number | null, forceClearAlarm = false): Promise<void> {
    this.alarmChain = this.alarmChain
      .then(async () => {
        if (this.disposed) return;
        if (deadlineMs === null) {
          if (this.scheduledDeadlineMs !== null || forceClearAlarm) {
            this.scheduledDeadlineMs = null;
            await this.state.storage.deleteAlarm();
          }
          return;
        }
        if (this.scheduledDeadlineMs === deadlineMs) {
          return;
        }
        this.scheduledDeadlineMs = deadlineMs;
        await this.state.storage.setAlarm(deadlineMs);
      })
      .catch(() => {});
    return this.alarmChain;
  }
}

export default {
  fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const id = env.YURI_RELAY.idFromName('relay-v1');
    return env.YURI_RELAY.get(id).fetch(request);
  },
};
