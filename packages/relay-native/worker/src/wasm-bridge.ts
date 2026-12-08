export type Role = 'client' | 'host-control' | 'host-data';

export type Direction = 'toData' | 'toClient';

export interface ParsedRequest {
  role: Role;
  serverId: string;
  connectionId?: string;
  grant?: string;
  ts?: string;
  sig?: string;
  pk?: string;
}

export type TimerKind =
  | { kind: 'grace'; serverId: string; epoch: number }
  | { kind: 'pending'; serverId: string; connectionId: string };

export type Action =
  | { type: 'closeSocket'; socketId: number; code: number; reason: string }
  | { type: 'sendControl'; socketId: number; json: string }
  | { type: 'flushBufferedToData'; clientSocketId: number; dataSocketId: number; connectionId: string }
  | { type: 'setSourcePaused'; socketId: number; paused: boolean }
  | { type: 'scheduleTimer'; deadlineMs: number; timer: TimerKind }
  | { type: 'cancelTimer'; timer: TimerKind };

export type FrameDecision =
  | { decision: 'forward'; targetSocketId: number; direction: Direction; pauseSource: boolean | null }
  | { decision: 'bufferBeforeAttach'; direction: Direction; pauseSource: boolean | null }
  | { decision: 'reject'; actions: Action[] }
  | { decision: 'ignore' };

export interface SocketAttachment {
  socketId: number;
  role: Role;
  serverId: string;
  connectionId?: string;
  ip: string;
  epoch?: number;
  pendingDeadlineMs?: number;
  graceDeadlineMs?: number;
}

export interface EngineReasons {
  authRejected: number;
  policyRejected: number;
  limited: number;
  heartbeatReaped: number;
  replayRejected: number;
}

export interface EngineSnapshot {
  hosts: number;
  sockets: number;
  controls: number;
  clients: number;
  pairs: number;
  pending: number;
  queuedBytes: number;
  reasons: EngineReasons;
}

export interface WasmEngineConfig {
  path?: string;
  limits?: Record<string, unknown>;
}

export type AdmitResult =
  | { ok: true; parsed: ParsedRequest }
  | { ok: false; code: number };

export interface AcceptResult {
  actions: Action[];
  attachment: SocketAttachment | null;
  nextDeadlineMs: number | null;
}

export interface FrameMetaResult {
  decision: FrameDecision;
  actions: Action[];
  nextDeadlineMs: number | null;
}

export interface ActionsResult {
  actions: Action[];
}

export interface ActionsWithDeadlineResult {
  actions: Action[];
  nextDeadlineMs: number | null;
}

export interface NextDeadlineResult {
  nextDeadlineMs: number | null;
}

export interface ExportAttachmentResult {
  attachment: SocketAttachment | null;
}

export interface SnapshotResult {
  snapshot: EngineSnapshot;
}

export type ControlRequest =
  | { op: 'admit'; url: string; ip: string; nowMs: number }
  | { op: 'accept'; socketId: number; parsed: ParsedRequest; ip: string; nowMs: number; randomHex32?: string }
  | { op: 'frame_meta'; socketId: number; bytes: number; nowMs: number }
  | { op: 'frame_flushed'; socketId: number; direction: Direction; bytes: number }
  | { op: 'control_sent'; socketId: number; bytes: number }
  | { op: 'control_send_failure'; socketId: number; nowMs: number }
  | { op: 'send_failure'; socketId: number; nowMs: number }
  | { op: 'export_attachment'; socketId: number }
  | { op: 'close'; socketId: number; nowMs: number }
  | { op: 'poll_timers'; nowMs: number }
  | { op: 'next_deadline' }
  | { op: 'restore_attachments'; attachments: SocketAttachment[]; nowMs: number }
  | { op: 'export_replay'; nowMs: number }
  | { op: 'restore_replay'; entries: Array<[string, number]>; nowMs: number }
  | { op: 'snapshot' }
  | { op: 'dispose' };

interface RelayWasmExports {
  memory: WebAssembly.Memory;
  alloc: (len: number) => number;
  dealloc: (ptr: number, len: number) => void;
  relay_create: (cfgPtr: number, cfgLen: number) => number;
  relay_destroy: (handle: number) => void;
  relay_call: (handle: number, reqPtr: number, reqLen: number) => bigint | number;
  relay_last_error_ptr: () => number;
  relay_last_error_len: () => number;
}

export interface WasmRelayEngine {
  call<T>(request: ControlRequest): T;
  admit(url: string, ip: string, nowMs?: number): AdmitResult;
  admitConnection(url: string, ip: string, nowMs?: number): AdmitResult;
  accept(
    socketId: number,
    parsed: ParsedRequest,
    ip: string,
    nowMs: number,
    randomHex32?: string,
  ): AcceptResult;
  frameMeta(socketId: number, bytes: number, nowMs: number): FrameMetaResult;
  frameFlushed(socketId: number, direction: Direction, bytes: number): ActionsResult;
  controlSent(socketId: number, bytes: number): void;
  controlSendFailure(socketId: number, nowMs: number): ActionsWithDeadlineResult;
  sendFailure(socketId: number, nowMs: number): ActionsWithDeadlineResult;
  exportAttachment(socketId: number): SocketAttachment | null;
  close(socketId: number, nowMs: number): ActionsWithDeadlineResult;
  pollTimers(nowMs: number): ActionsWithDeadlineResult;
  nextDeadline(): number | null;
  restoreAttachments(attachments: SocketAttachment[], nowMs: number): ActionsWithDeadlineResult;
  exportReplay(nowMs: number): Array<[string, number]>;
  restoreReplay(entries: Array<[string, number]>, nowMs: number): void;
  snapshot(): EngineSnapshot;
  dispose(): ActionsResult;
  destroy(): void;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function asRelayWasmExports(raw: WebAssembly.Exports): RelayWasmExports {
  const memory = raw.memory;
  const alloc = raw.alloc;
  const dealloc = raw.dealloc;
  const relay_create = raw.relay_create;
  const relay_destroy = raw.relay_destroy;
  const relay_call = raw.relay_call;
  const relay_last_error_ptr = raw.relay_last_error_ptr;
  const relay_last_error_len = raw.relay_last_error_len;

  if (
    !(memory instanceof WebAssembly.Memory) ||
    typeof alloc !== 'function' ||
    typeof dealloc !== 'function' ||
    typeof relay_create !== 'function' ||
    typeof relay_destroy !== 'function' ||
    typeof relay_call !== 'function' ||
    typeof relay_last_error_ptr !== 'function' ||
    typeof relay_last_error_len !== 'function'
  ) {
    throw new Error('WASM module is missing required yuri-relay-wasm C-ABI exports');
  }

  return {
    memory,
    alloc: alloc as RelayWasmExports['alloc'],
    dealloc: dealloc as RelayWasmExports['dealloc'],
    relay_create: relay_create as RelayWasmExports['relay_create'],
    relay_destroy: relay_destroy as RelayWasmExports['relay_destroy'],
    relay_call: relay_call as RelayWasmExports['relay_call'],
    relay_last_error_ptr: relay_last_error_ptr as RelayWasmExports['relay_last_error_ptr'],
    relay_last_error_len: relay_last_error_len as RelayWasmExports['relay_last_error_len'],
  };
}

function toWasmModule(source: WebAssembly.Module | ArrayBuffer | ArrayBufferView): WebAssembly.Module {
  if (source instanceof WebAssembly.Module) {
    return source;
  }
  return new WebAssembly.Module(source);
}

export function createWasmEngine(
  wasmSource: WebAssembly.Module | ArrayBuffer | ArrayBufferView,
  config: WasmEngineConfig = {},
): WasmRelayEngine {
  const compiled = toWasmModule(wasmSource);
  const instance = new WebAssembly.Instance(compiled, {});
  const exports = asRelayWasmExports(instance.exports);

  const readLastError = (): string => {
    const len = exports.relay_last_error_len();
    if (!len) return '';
    const ptr = exports.relay_last_error_ptr();
    if (!ptr) return '';
    return textDecoder.decode(new Uint8Array(exports.memory.buffer, ptr, len));
  };

  const withUtf8Input = <R>(text: string, fn: (ptr: number, len: number) => R): R => {
    const encoded = textEncoder.encode(text);
    const len = encoded.byteLength;
    const ptr = exports.alloc(len);
    if (len > 0 && ptr === 0) {
      throw new Error('WASM linear memory allocation failed');
    }
    try {
      if (len > 0) {
        new Uint8Array(exports.memory.buffer, ptr, len).set(encoded);
      }
      return fn(ptr, len);
    } finally {
      if (len > 0) {
        exports.dealloc(ptr, len);
      }
    }
  };

  const configJson = JSON.stringify({
    ...(config.path !== undefined ? { path: config.path } : {}),
    ...(config.limits !== undefined ? { limits: config.limits } : {}),
  });

  const handle = withUtf8Input(configJson, (ptr, len) => exports.relay_create(ptr, len));
  if (handle === 0) {
    throw new Error(readLastError() || 'Failed to initialize yuri-relay-wasm engine');
  }

  let destroyed = false;

  const ensureActive = (): void => {
    if (destroyed) {
      throw new Error('WASM relay engine has been destroyed');
    }
  };

  const call = <T>(request: ControlRequest): T => {
    ensureActive();
    const rawPacked = withUtf8Input(JSON.stringify(request), (ptr, len) =>
      exports.relay_call(handle, ptr, len),
    );
    const packed = BigInt.asUintN(64, BigInt(rawPacked));
    if (packed === 0n) {
      throw new Error(readLastError() || `WASM relay_call failed for op "${request.op}"`);
    }
    const resPtr = Number(packed >> 32n);
    const resLen = Number(packed & 0xffffffffn);
    let responseText: string;
    try {
      responseText = textDecoder.decode(new Uint8Array(exports.memory.buffer, resPtr, resLen));
    } finally {
      exports.dealloc(resPtr, resLen);
    }
    return JSON.parse(responseText) as T;
  };

  const admit = (url: string, ip: string, nowMs: number = Date.now()): AdmitResult =>
    call<AdmitResult>({ op: 'admit', url, ip, nowMs });

  return {
    call,
    admit,
    admitConnection: admit,
    accept(socketId, parsed, ip, nowMs, randomHex32) {
      return call<AcceptResult>({
        op: 'accept',
        socketId,
        parsed,
        ip,
        nowMs,
        ...(randomHex32 !== undefined ? { randomHex32 } : {}),
      });
    },
    frameMeta(socketId, bytes, nowMs) {
      return call<FrameMetaResult>({ op: 'frame_meta', socketId, bytes, nowMs });
    },
    frameFlushed(socketId, direction, bytes) {
      return call<ActionsResult>({ op: 'frame_flushed', socketId, direction, bytes });
    },
    controlSent(socketId, bytes) {
      call<{ ok: boolean }>({ op: 'control_sent', socketId, bytes });
    },
    controlSendFailure(socketId, nowMs) {
      return call<ActionsWithDeadlineResult>({ op: 'control_send_failure', socketId, nowMs });
    },
    sendFailure(socketId, nowMs) {
      return call<ActionsWithDeadlineResult>({ op: 'send_failure', socketId, nowMs });
    },
    exportAttachment(socketId) {
      return call<ExportAttachmentResult>({ op: 'export_attachment', socketId }).attachment;
    },
    close(socketId, nowMs) {
      return call<ActionsWithDeadlineResult>({ op: 'close', socketId, nowMs });
    },
    pollTimers(nowMs) {
      return call<ActionsWithDeadlineResult>({ op: 'poll_timers', nowMs });
    },
    nextDeadline() {
      return call<NextDeadlineResult>({ op: 'next_deadline' }).nextDeadlineMs;
    },
    restoreAttachments(attachments, nowMs) {
      return call<ActionsWithDeadlineResult>({ op: 'restore_attachments', attachments, nowMs });
    },
    exportReplay(nowMs) {
      return call<{ entries: Array<[string, number]> }>({ op: 'export_replay', nowMs }).entries;
    },
    restoreReplay(entries, nowMs) {
      call<{ ok: boolean }>({ op: 'restore_replay', entries, nowMs });
    },
    snapshot() {
      return call<SnapshotResult>({ op: 'snapshot' }).snapshot;
    },
    dispose() {
      return call<ActionsResult>({ op: 'dispose' });
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      exports.relay_destroy(handle);
    },
  };
}
