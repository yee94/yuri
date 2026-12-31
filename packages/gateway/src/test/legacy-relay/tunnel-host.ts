/**
 * Layer 3: dispatches one relay connection's decrypted tunnel frames to the loopback origin.
 * It NEVER injects credentials; every stream is admitted by `authorizeRequest` first.
 */
import { guard, sleep } from 'radashi';
import { Effect } from 'effect';
import type { NativeEngineService } from '../../core/native-engine.ts';
import { isAllowedWsPath, isSessionGenerateRequest } from '../../core/router.ts';
import { hasCrlf } from '../../domains/auth/security.ts';
import { createVideoFlow, isDependentVideoStream } from '../../domains/ops/remote-desktop-video.ts';
import { dialUpstreamSocket, type DialUpstreamSocket, type UpstreamSocket } from '../../domains/realtime/upstream-ws.ts';

export const TunnelFrameType = {
  HttpRequest: 1,
  HttpBody: 2,
  HttpResponse: 3,
  StreamEnd: 4,
  StreamAbort: 5,
  WsOpen: 6,
  WsOpened: 7,
  WsText: 8,
  WsBinary: 9,
  WsClose: 10,
  Ping: 11,
  Pong: 12,
} as const;

const MAX_PAYLOAD_BYTES = 64 * 1024 - 10;
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const BACKPRESSURE_LIMIT_BYTES = 4 * 1024 * 1024;
const STREAM_BODY_THRESHOLD_BYTES = 256 * 1024;
const STRIPPED_REQUEST_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'host', 'content-length', 'forwarded']);
const STRIPPED_RESPONSE_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding']);
const REMOTE_WS = /^\/api\/hosts\/[^/]+\/api\/(?:gui-network\/ws$|terminal\/ws$|preview\/proxy\/)/;
const isImmediateWsPath = (pathname: string): boolean =>
  pathname === '/api/remote-desktop/ws'
  || pathname === '/api/gui-network/ws'
  || pathname === '/api/terminal/ws'
  || /^\/api\/hosts\/[^/]+\/api\/(?:gui-network|terminal)\/ws$/.test(pathname);

/** Resolves dot segments before matching, so an allowed prefix cannot be escaped. */
function tunnelPathname(path: unknown): string | null {
  if (typeof path !== 'string' || !path.startsWith('/') || /[?#\\\r\n\t]/.test(path)) return null;
  if (path.split('/').some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))) return null;
  return guard(() => new URL(`http://127.0.0.1${path}`).pathname) ?? null;
}

export function isTunnelHttpPathAllowed(path: unknown): boolean {
  const pathname = tunnelPathname(path);
  return pathname !== null && (pathname === '/health' || pathname.startsWith('/api/') || pathname.startsWith('/auth/'));
}

export function isTunnelWsPathAllowed(path: unknown): boolean {
  const pathname = tunnelPathname(path);
  if (pathname === null || pathname === '/api/yuri/realtime-proxy/ws') return false;
  return isAllowedWsPath(pathname) || pathname.startsWith('/api/preview/proxy/') || REMOTE_WS.test(pathname);
}

interface RequestPayload {
  method?: string;
  path: string;
  query: string;
  headers?: Record<string, unknown>;
  protocols?: string[];
  acceptEncoding?: string;
}

type PendingHttpBody = {
  request: RequestPayload;
  chunks: Uint8Array[];
  bytes: number;
};

type TunnelStream =
  | { kind: 'http'; abort: AbortController; body: ReadableStreamDefaultController<Uint8Array> | null; started: boolean; pending: PendingHttpBody | null }
  | { kind: 'ws'; socket: UpstreamSocket; opened: boolean; video?: ReturnType<typeof createVideoFlow> };

export interface TunnelHostDeps {
  readonly engine: NativeEngineService;
  readonly connectionId: string;
  readonly getLocalPort: () => number;
  readonly sendFrame: (frame: Uint8Array, immediate?: boolean) => void | Promise<void>;
  readonly getBufferedAmount?: () => number;
  readonly authorizeRequest: (request: Request) => Promise<boolean>;
  readonly fetch?: typeof fetch;
  readonly dial?: DialUpstreamSocket;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const json = (value: unknown) => encoder.encode(JSON.stringify(value));

export function createTunnelHost(deps: TunnelHostDeps) {
  const { engine, connectionId } = deps;
  const streams = new Map<number, TunnelStream>();
  const fragments = new Map<number, { chunks: Uint8Array[]; bytes: number }>();
  let closed = false;
  // One logical WebSocket message finishes queueing all its fragments before the next starts.
  let wsOutbound: Promise<void> = Promise.resolve();

  const send = async (
    type: number,
    streamId: number,
    payload: Uint8Array = new Uint8Array(0),
    more = false,
    immediate = false,
  ) => {
    if (closed) return;
    await deps.sendFrame(Effect.runSync(engine.encodeTunnelFrame(type, streamId, payload, more)), immediate);
  };
  const abort = (streamId: number, reason: string) => send(TunnelFrameType.StreamAbort, streamId, json({ reason }));
  const drop = (streamId: number) => {
    const stream = streams.get(streamId);
    if (stream?.kind === 'ws') stream.video?.cancel();
    streams.delete(streamId);
    fragments.delete(streamId);
  };
  const abortLocal = (streamId: number) => {
    const stream = streams.get(streamId);
    if (!stream) return;
    drop(streamId);
    if (stream.kind === 'ws') return stream.socket.close(1000);
    try {
      stream.body?.error(new Error('aborted'));
    } catch {
      // body already closed
    }
    stream.abort.abort();
  };

  const sendBody = async (
    type: number,
    streamId: number,
    bytes: Uint8Array,
    isAlive: () => boolean,
    message = false,
    immediate = false,
  ) => {
    let offset = 0;
    do {
      while (!closed && (deps.getBufferedAmount?.() ?? 0) > BACKPRESSURE_LIMIT_BYTES && isAlive()) {
        await sleep(20);
      }
      if (closed || !isAlive()) return;
      const end = Math.min(offset + MAX_PAYLOAD_BYTES, bytes.length);
      await send(type, streamId, bytes.subarray(offset, end), message && end < bytes.length, immediate);
      offset = end;
    } while (offset < bytes.length);
  };

  const requestHeaders = (raw: Record<string, unknown> | undefined) => {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(raw ?? {})) {
      const lower = name.toLowerCase();
      if (typeof value !== 'string' || STRIPPED_REQUEST_HEADERS.has(lower) || lower.startsWith('x-forwarded-')) continue;
      if (hasCrlf(name) || hasCrlf(value) || !/^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(lower)) continue;
      headers[lower] = value;
    }
    headers['x-yuri-relay-connection'] = connectionId;
    return headers;
  };

  const localUrl = (scheme: 'http' | 'ws', request: RequestPayload) =>
    `${scheme}://127.0.0.1:${deps.getLocalPort()}${request.path}${request.query ? `?${request.query}` : ''}`;

  // Synthetic responses name their source so they are not mistaken for upstream ones.
  const synthetic = async (streamId: number, status: number, message: string) => {
    await send(TunnelFrameType.HttpResponse, streamId, json({ status, headers: { 'content-type': 'application/json' } }));
    await send(TunnelFrameType.HttpBody, streamId, json({ error: message, reason: message, source: 'relay-tunnel-host' }));
    await send(TunnelFrameType.StreamEnd, streamId);
  };

  const runHttp = async (
    streamId: number,
    request: RequestPayload,
    stream: Extract<TunnelStream, { kind: 'http' }>,
    body: Uint8Array | ReadableStream<Uint8Array> | undefined,
  ) => {
    const method = request.method!.toUpperCase();
    const isStreamBody = body instanceof ReadableStream;
    const headers = requestHeaders(request.headers);
    if (!headers.origin && /^\/api\/preview\/targets(?:\/[^/]+)?\/?$/.test(request.path)) {
      headers.origin = `http://127.0.0.1:${deps.getLocalPort()}`;
    }
    const alive = () => streams.get(streamId) === stream;
    try {
      const response = await (deps.fetch ?? fetch)(localUrl('http', request), {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        ...(isStreamBody ? { duplex: 'half' } : {}),
        ...(isSessionGenerateRequest(method, request.path) ? { timeout: false } : {}),
        signal: stream.abort.signal,
        redirect: 'manual',
      } as RequestInit);
      const responseHeaders: Record<string, string> = {};
      for (const [name, value] of response.headers) if (!STRIPPED_RESPONSE_HEADERS.has(name)) responseHeaders[name] = value;
      const contentType = (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
      const length = response.headers.has('content-encoding') ? null : response.headers.get('content-length');
      // Only finite JSON is compressed; SSE must flush per event.
      const gzip = request.acceptEncoding === 'gzip' && method !== 'HEAD' && response.body !== null
        && /^application\/(?:[^/]+\+)?json$/.test(contentType) && (length === null || Number(length) > 1024);
      const source = gzip
        ? response.body!.pipeThrough(new CompressionStream('gzip') as ReadableWritablePair<Uint8Array, Uint8Array>)
        : response.body;
      await send(
        TunnelFrameType.HttpResponse,
        streamId,
        json({ status: response.status, headers: responseHeaders, ...(gzip ? { encoding: 'gzip' } : {}) }),
      );
      if (source) {
        const reader = source.getReader();
        while (alive()) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value.length) await sendBody(TunnelFrameType.HttpBody, streamId, value, alive);
        }
        if (!alive()) void reader.cancel().catch(() => {});
      }
      if (!alive()) return;
      drop(streamId);
      await send(TunnelFrameType.StreamEnd, streamId);
    } catch {
      if (!alive()) return;
      drop(streamId);
      await abort(streamId, 'loopback request failed');
    }
  };

  const openSocket = (streamId: number, request: RequestPayload) => {
    // The loopback origin we dial is the only one that is reliably allowed for every client platform.
    const headers: Record<string, string> = {
      'x-yuri-relay-connection': connectionId,
      origin: `http://127.0.0.1:${deps.getLocalPort()}`,
    };
    if (/^\/api\/hosts\/[^/]+\/api\/.+/.test(request.path)) {
      for (const name of ['x-yuri-target-instance', 'x-yuri-target-scope-generation']) {
        const value = request.headers?.[name];
        if (value === undefined) continue;
        if (typeof value !== 'string' || !/^[\x20-\x7e]{1,512}$/.test(value)) return void abort(streamId, 'Invalid remote target scope');
        headers[name] = value;
      }
    }
    let stream: Extract<TunnelStream, { kind: 'ws' }> | null = null;
    const alive = () => stream !== null && streams.get(streamId) === stream;
    const immediate = isImmediateWsPath(request.path);
    let queuedVideo = 0;
    const video = request.path === '/api/remote-desktop/ws' ? createVideoFlow(
      () => queuedVideo >= 3 ? Infinity : (deps.getBufferedAmount?.() ?? 0),
      () => {
        if (alive() && stream?.socket.isOpen()) guard(() => stream?.socket.send('{"type":"keyframe","congested":true}'));
      },
    ) : undefined;
    try {
      const socket = (deps.dial ?? dialUpstreamSocket)(
        localUrl('ws', request),
        { headers, protocols: request.protocols },
        {
          open: (protocol) => {
            if (!alive()) return;
            stream!.opened = true;
            void send(TunnelFrameType.WsOpened, streamId, json(protocol ? { protocol } : {}));
          },
          message: (data) => {
            if (!alive()) return;
            const text = typeof data === 'string';
            const bytes = text ? encoder.encode(data) : data;
            if (video && !text && isDependentVideoStream(bytes)) {
              const ticket = video.admit(bytes);
              if (ticket === undefined) return;
              queuedVideo++;
              wsOutbound = wsOutbound.then(async () => {
                try {
                  if (!alive() || !video.current(ticket)) return;
                  await sendBody(TunnelFrameType.WsBinary, streamId, bytes, alive, true, true);
                } catch {
                  if (alive()) video.recover();
                } finally {
                  queuedVideo--;
                }
              });
              return;
            }
            wsOutbound = wsOutbound
              .then(() => sendBody(text ? TunnelFrameType.WsText : TunnelFrameType.WsBinary, streamId, bytes, alive, true, immediate))
              .catch(() => {});
          },
          close: (code, reason) => {
            if (!alive()) return;
            const opened = stream!.opened;
            // Queued messages go out before the close frame.
            wsOutbound = wsOutbound
              .then(async () => {
                if (!alive()) return;
                drop(streamId);
                if (opened) await send(TunnelFrameType.WsClose, streamId, json({ code: code || 1000, reason }));
                else await abort(streamId, reason || 'upstream ws closed');
              })
              .catch(() => {});
          },
        },
      );
      stream = { kind: 'ws', socket, opened: false, video };
      streams.set(streamId, stream);
    } catch {
      void abort(streamId, 'ws dial failed');
    }
  };

  const open = async (type: number, streamId: number, payload: Uint8Array) => {
    const websocket = type === TunnelFrameType.WsOpen;
    if (streams.has(streamId)) {
      abortLocal(streamId);
      return abort(streamId, 'duplicate stream id');
    }
    let request: RequestPayload;
    try {
      request = JSON.parse(decoder.decode(payload)) as RequestPayload;
      if (typeof request.path !== 'string' || typeof request.query !== 'string') throw new Error('shape');
      if (!websocket && (typeof request.method !== 'string' || !request.headers)) throw new Error('shape');
    } catch {
      return abort(streamId, 'malformed request');
    }
    const refuse = (message: string) => (websocket ? abort(streamId, message) : synthetic(streamId, 403, message));
    if (!(websocket ? isTunnelWsPathAllowed : isTunnelHttpPathAllowed)(request.path) || hasCrlf(request.query)) {
      return refuse('Path is not allowed through the relay');
    }
    let authorized = false;
    try {
      authorized = (await deps.authorizeRequest(
        new Request(localUrl('http', request), {
          method: websocket ? 'GET' : request.method!.toUpperCase(),
          headers: websocket
            ? { upgrade: 'websocket', 'x-yuri-relay-connection': connectionId }
            : requestHeaders(request.headers),
        }),
      )) === true;
    } catch {
      authorized = false;
    }
    if (closed) return;
    if (!authorized) return refuse('Relay pairing authorization required');
    if (websocket) return openSocket(streamId, request);
    const method = request.method!.toUpperCase();
    const mayHaveBody = method !== 'GET' && method !== 'HEAD';
    const stream: Extract<TunnelStream, { kind: 'http' }> = {
      kind: 'http',
      abort: new AbortController(),
      body: null,
      started: !mayHaveBody,
      pending: mayHaveBody ? { request, chunks: [], bytes: 0 } : null,
    };
    streams.set(streamId, stream);
    if (!mayHaveBody) void runHttp(streamId, request, stream, undefined).catch(() => {});
  };

  return {
    async handleFrame(plaintext: Uint8Array): Promise<void> {
      if (closed) return;
      const frame = Effect.runSync(engine.decodeTunnelFrame(plaintext));
      const { streamId, frameType, payload } = frame;
      switch (frameType) {
        case TunnelFrameType.HttpRequest:
        case TunnelFrameType.WsOpen:
          return open(frameType, streamId, payload);
        case TunnelFrameType.HttpBody: {
          const stream = streams.get(streamId);
          if (stream?.kind !== 'http') return;
          if (!stream.started && stream.pending) {
            if (payload.length) {
              stream.pending.chunks.push(payload.slice());
              stream.pending.bytes += payload.length;
            }
            if (stream.pending.bytes >= STREAM_BODY_THRESHOLD_BYTES) {
              const pending = stream.pending;
              stream.pending = null;
              stream.started = true;
              const body = new ReadableStream<Uint8Array>({
                start: (controller) => {
                  stream.body = controller;
                  for (const chunk of pending.chunks) controller.enqueue(chunk);
                },
              });
              void runHttp(streamId, pending.request, stream, body).catch(() => {});
            }
            return;
          }
          try {
            stream.body?.enqueue(payload.slice());
          } catch {
            // stream already closed
          }
          return;
        }
        case TunnelFrameType.StreamEnd: {
          const stream = streams.get(streamId);
          if (stream?.kind !== 'http') return;
          if (!stream.started && stream.pending) {
            const pending = stream.pending;
            stream.pending = null;
            stream.started = true;
            const body = pending.bytes === 0
              ? undefined
              : pending.chunks.length === 1
                ? pending.chunks[0]!
                : new Uint8Array(Buffer.concat(pending.chunks));
            void runHttp(streamId, pending.request, stream, body).catch(() => {});
            return;
          }
          try {
            stream.body?.close();
          } catch {
            // stream already closed
          }
          return;
        }
        case TunnelFrameType.StreamAbort:
          return abortLocal(streamId);
        case TunnelFrameType.WsText:
        case TunnelFrameType.WsBinary: {
          const stream = streams.get(streamId);
          if (stream?.kind !== 'ws') return;
          const entry = fragments.get(streamId) ?? { chunks: [], bytes: 0 };
          entry.chunks.push(payload.slice());
          entry.bytes += payload.length;
          if (entry.bytes > MAX_MESSAGE_BYTES) {
            abortLocal(streamId);
            return abort(streamId, 'fragmented message exceeds maximum size');
          }
          if (frame.hasMoreFragments) return void fragments.set(streamId, entry);
          fragments.delete(streamId);
          if (!stream.socket.isOpen()) return;
          const message = Buffer.concat(entry.chunks);
          stream.socket.send(frameType === TunnelFrameType.WsText ? message.toString('utf8') : message);
          return;
        }
        case TunnelFrameType.WsClose: {
          const stream = streams.get(streamId);
          if (stream?.kind !== 'ws') return;
          drop(streamId);
          let close: { code?: number; reason?: string } = {};
          try {
            close = JSON.parse(decoder.decode(payload));
          } catch {
            // defaults apply
          }
          stream.socket.close(close.code ?? 1000, typeof close.reason === 'string' ? close.reason : '');
          return;
        }
        case TunnelFrameType.Ping:
          return send(TunnelFrameType.Pong, streamId);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      for (const streamId of [...streams.keys()]) abortLocal(streamId);
    },
    streamCount: () => streams.size,
  };
}
