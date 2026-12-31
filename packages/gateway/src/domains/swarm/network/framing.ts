import type { Handler } from '../contracts.ts';
import { extractErrorCode, isSwarmNetworkError, normalizeSdkError, SwarmNetworkError } from './errors.ts';
import type { TandemPrincipal, TandemStream } from './sdk-types.ts';

const FRAME_VERSION = 1;
const FRAME_HEADER_BYTES = 9;
const MAX_FRAME_PAYLOAD_BYTES = 4 * 1024 * 1024;
const MAX_CHUNK_BYTES = 64 * 1024;

const FRAME_TYPE = {
  REQ_HEAD: 1,
  REQ_BODY: 2,
  REQ_END: 3,
  RES_HEAD: 4,
  RES_BODY: 5,
  RES_END: 6,
  ERR: 7,
} as const;

type FrameType = (typeof FRAME_TYPE)[keyof typeof FRAME_TYPE];

const STRIPPED_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'x-tandem-principal',
  'x-yuri-caller-principal',
  'x-yuri-principal',
  'x-yuri-verified-principal',
  'x-yuri-identity',
]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface StreamByteMetrics {
  businessBytesSent: number;
  businessBytesReceived: number;
  wireBytesSent: number;
  wireBytesReceived: number;
}

export interface ClientHttpOverStreamOptions {
  readonly metrics?: StreamByteMetrics;
  readonly onComplete?: (metrics: StreamByteMetrics, error?: SwarmNetworkError) => void;
}

interface DecodedFrame {
  readonly type: FrameType;
  readonly seq: number;
  readonly payload: Uint8Array;
  readonly wireBytes: number;
}

interface RequestHeadPayload {
  readonly method: string;
  readonly path: string;
  readonly headers: Array<[string, string]>;
}

interface ResponseHeadPayload {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Array<[string, string]>;
}

interface ErrorFramePayload {
  readonly code: string;
  readonly message: string;
}

function sanitizeHeaders(headers: Headers): Array<[string, string]> {
  const result: Array<[string, string]> = [];
  headers.forEach((value, key) => {
    if (STRIPPED_HEADERS.has(key.toLowerCase())) return;
    result.push([key, value]);
  });
  return result;
}

function sanitizeHeaderTuples(tuples: Array<[string, string]>): Headers {
  const out = new Headers();
  for (const [key, value] of tuples) {
    if (STRIPPED_HEADERS.has(key.toLowerCase())) continue;
    out.append(key, value);
  }
  return out;
}

function encodeFrame(type: FrameType, seq: number, payload: Uint8Array): Uint8Array {
  if (payload.byteLength > MAX_FRAME_PAYLOAD_BYTES) {
    throw new SwarmNetworkError({
      code: 'protocol_error',
      message: `Frame payload exceeds maximum limit (${payload.byteLength} bytes)`,
    });
  }
  const frame = new Uint8Array(FRAME_HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  frame[0] = FRAME_VERSION;
  frame[1] = type;
  frame[2] = 0;
  view.setUint32(3, payload.byteLength, false);
  view.setUint16(7, seq & 0xffff, false);
  frame.set(payload, FRAME_HEADER_BYTES);
  return frame;
}

class FrameReader {
  private readonly stream: TandemStream;
  private readonly metrics?: StreamByteMetrics;
  private stash: Uint8Array = new Uint8Array(0);
  private eof = false;
  private expectedSeq = 0;

  constructor(stream: TandemStream, metrics?: StreamByteMetrics) {
    this.stream = stream;
    this.metrics = metrics;
  }

  private async readExact(count: number): Promise<Uint8Array | null> {
    while (this.stash.byteLength < count) {
      if (this.eof) {
        if (this.stash.byteLength === 0) return null;
        throw new SwarmNetworkError({
          code: 'protocol_error',
          message: 'Unexpected EOF inside frame',
          streamId: this.stream.streamId,
        });
      }
      const chunk = await this.stream.read(Math.max(count - this.stash.byteLength, 16 * 1024));
      if (chunk === null) {
        this.eof = true;
        if (this.stash.byteLength === 0) return null;
        throw new SwarmNetworkError({
          code: 'protocol_error',
          message: 'Unexpected EOF inside frame',
          streamId: this.stream.streamId,
        });
      }
      if (chunk.byteLength === 0) continue;
      if (this.metrics) {
        this.metrics.wireBytesReceived += chunk.byteLength;
      }
      if (this.stash.byteLength === 0) {
        this.stash = chunk;
      } else {
        const merged = new Uint8Array(this.stash.byteLength + chunk.byteLength);
        merged.set(this.stash, 0);
        merged.set(chunk, this.stash.byteLength);
        this.stash = merged;
      }
    }

    const out = this.stash.subarray(0, count);
    this.stash = this.stash.subarray(count);
    return out;
  }

  async nextFrame(): Promise<DecodedFrame | null> {
    const header = await this.readExact(FRAME_HEADER_BYTES);
    if (!header) return null;

    const version = header[0]!;
    if (version !== FRAME_VERSION) {
      throw new SwarmNetworkError({
        code: 'protocol_error',
        message: `Unsupported framing version: ${version}`,
        streamId: this.stream.streamId,
      });
    }
    const type = header[1]! as FrameType;
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const length = view.getUint32(3, false);
    const seq = view.getUint16(7, false);

    if (length > MAX_FRAME_PAYLOAD_BYTES) {
      throw new SwarmNetworkError({
        code: 'protocol_error',
        message: `Incoming frame exceeds maximum size (${length})`,
        streamId: this.stream.streamId,
      });
    }

    const expected = this.expectedSeq & 0xffff;
    if (seq !== expected) {
      throw new SwarmNetworkError({
        code: 'protocol_error',
        message: `Out-of-order frame sequence (expected ${expected}, got ${seq})`,
        streamId: this.stream.streamId,
      });
    }
    this.expectedSeq = (this.expectedSeq + 1) & 0xffff;

    const payload = length > 0 ? await this.readExact(length) : new Uint8Array(0);
    if (!payload) {
      throw new SwarmNetworkError({
        code: 'protocol_error',
        message: 'Unexpected EOF reading frame payload',
        streamId: this.stream.streamId,
      });
    }
    return {
      type,
      seq,
      payload,
      wireBytes: FRAME_HEADER_BYTES + length,
    };
  }
}

class SerializedFrameWriter {
  private readonly stream: TandemStream;
  private readonly metrics?: StreamByteMetrics;
  private seq = 0;
  private chain: Promise<void> = Promise.resolve();

  constructor(stream: TandemStream, metrics?: StreamByteMetrics) {
    this.stream = stream;
    this.metrics = metrics;
  }

  writeFrame(type: FrameType, payload: Uint8Array, lane: 'interactive' | 'bulk' | 'control' = 'interactive', countAsBusiness = true): Promise<void> {
    const seq = this.seq;
    this.seq = (this.seq + 1) & 0xffff;
    const encoded = encodeFrame(type, seq, payload);

    const run = async () => {
      await this.stream.write(encoded, lane);
      if (this.metrics) {
        this.metrics.wireBytesSent += encoded.byteLength;
        if (countAsBusiness && payload.byteLength > 0) {
          this.metrics.businessBytesSent += payload.byteLength;
        }
      }
    };

    const next = this.chain.then(run);
    this.chain = next.catch(() => {});
    return next;
  }

  shutdownWrite(): Promise<void> {
    const next = this.chain.then(() => this.stream.shutdownWrite());
    this.chain = next.catch(() => {});
    return next;
  }
}

function normalizeRequestPath(rawUrl: string): string {
  const parsed = new URL(rawUrl, 'http://swarm.local');
  return `${parsed.pathname}${parsed.search}`;
}

function parseErrorFrame(payload: Uint8Array, stream: TandemStream): SwarmNetworkError {
  try {
    const parsed = JSON.parse(textDecoder.decode(payload)) as Partial<ErrorFramePayload>;
    const normalized = normalizeSdkError(
      { code: parsed.code ?? 'protocol_error', message: parsed.message ?? 'Remote stream error' },
      'protocol_error',
    );
    return new SwarmNetworkError({
      code: normalized.code,
      message: normalized.message,
      streamId: stream.streamId,
      targetInstanceId: stream.peer.instanceId,
    });
  } catch {
    return new SwarmNetworkError({
      code: 'protocol_error',
      message: 'Malformed error frame from remote peer',
      streamId: stream.streamId,
      targetInstanceId: stream.peer.instanceId,
    });
  }
}

export async function executeClientHttpOverStream(
  stream: TandemStream,
  request: Request,
  options: ClientHttpOverStreamOptions = {},
): Promise<Response> {
  const metrics: StreamByteMetrics = options.metrics ?? {
    businessBytesSent: 0,
    businessBytesReceived: 0,
    wireBytesSent: 0,
    wireBytesReceived: 0,
  };
  const writer = new SerializedFrameWriter(stream, metrics);
  const reader = new FrameReader(stream, metrics);
  const signal = request.signal;

  let firstBusinessByteCommitted: boolean;
  let completed = false;
  let aborted = signal?.aborted ?? false;

  const finish = (err?: SwarmNetworkError) => {
    if (completed) return;
    completed = true;
    signal?.removeEventListener('abort', onAbort);
    options.onComplete?.(metrics, err);
  };

  const onAbort = () => {
    aborted = true;
    void stream.cancel('client_aborted').catch(() => {});
  };

  if (aborted) {
    const err = new SwarmNetworkError({
      code: 'cancelled',
      message: 'Request aborted before dispatch',
      streamId: stream.streamId,
      targetInstanceId: stream.peer.instanceId,
    });
    void stream.cancel('client_aborted').catch(() => {});
    finish(err);
    throw err;
  }
  signal?.addEventListener('abort', onAbort, { once: true });

  const reqHead: RequestHeadPayload = {
    method: request.method.toUpperCase(),
    path: normalizeRequestPath(request.url),
    headers: sanitizeHeaders(request.headers),
  };
  const headBytes = textEncoder.encode(JSON.stringify(reqHead));

  // Send REQ_HEAD first: failure before this write commits may be transportFailedBeforeDispatch
  try {
    await writer.writeFrame(FRAME_TYPE.REQ_HEAD, headBytes, 'interactive', true);
    firstBusinessByteCommitted = true;
  } catch (error) {
    if (aborted || signal?.aborted) {
      const cancelErr = new SwarmNetworkError({
        code: 'cancelled',
        message: 'Request cancelled while dispatching headers',
        streamId: stream.streamId,
        targetInstanceId: stream.peer.instanceId,
        cause: error,
      });
      finish(cancelErr);
      throw cancelErr;
    }
    const rawCode = extractErrorCode(error);
    if (rawCode === 'transportFailedBeforeDispatch' || rawCode === 'transport_failed_before_dispatch') {
      const preErr = new SwarmNetworkError({
        code: 'transportFailedBeforeDispatch',
        message: error instanceof Error ? error.message : 'Transport failed before dispatch',
        streamId: stream.streamId,
        targetInstanceId: stream.peer.instanceId,
        cause: error,
      });
      finish(preErr);
      throw preErr;
    }
    const normalized = normalizeSdkError(error, 'transportFailedBeforeDispatch');
    finish(normalized);
    throw normalized;
  }

  // Pump request body concurrently with reading response headers (supports full-duplex streaming)
  const sendBodyPromise = (async () => {
    if (request.body) {
      const bodyReader = request.body.getReader();
      try {
        while (true) {
          const { done, value } = await bodyReader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          let offset = 0;
          while (offset < value.byteLength) {
            const slice = value.subarray(offset, Math.min(offset + MAX_CHUNK_BYTES, value.byteLength));
            await writer.writeFrame(FRAME_TYPE.REQ_BODY, slice, 'bulk', true);
            offset += slice.byteLength;
          }
        }
      } finally {
        bodyReader.releaseLock();
      }
    }
    await writer.writeFrame(FRAME_TYPE.REQ_END, new Uint8Array(0), 'interactive', false);
    await writer.shutdownWrite();
  })();

  // Suppress unhandled rejection if response head fails first; we inspect sendError cleanly below
  let sendBodyError: unknown = null;
  const trackedSendBody = sendBodyPromise.catch((err) => {
    sendBodyError = err;
  });

  // Wait for RES_HEAD without any fixed global timeout (respects AbortSignal and stream close/errors)
  let resHead: ResponseHeadPayload;
  try {
    const firstFrame = await reader.nextFrame();
    if (aborted || signal?.aborted) {
      throw new SwarmNetworkError({
        code: 'cancelled',
        message: 'Request cancelled while awaiting response headers',
        streamId: stream.streamId,
        targetInstanceId: stream.peer.instanceId,
      });
    }
    if (!firstFrame) {
      throw new SwarmNetworkError({
        code: firstBusinessByteCommitted ? 'delivery_unknown' : 'transportFailedBeforeDispatch',
        message: 'Stream closed before response headers arrived',
        streamId: stream.streamId,
        targetInstanceId: stream.peer.instanceId,
        lastKnownOffset: metrics.businessBytesSent,
      });
    }
    if (firstFrame.type === FRAME_TYPE.ERR) {
      throw parseErrorFrame(firstFrame.payload, stream);
    }
    if (firstFrame.type !== FRAME_TYPE.RES_HEAD) {
      throw new SwarmNetworkError({
        code: 'protocol_error',
        message: `Expected RES_HEAD frame, received type ${firstFrame.type}`,
        streamId: stream.streamId,
        targetInstanceId: stream.peer.instanceId,
      });
    }
    metrics.businessBytesReceived += firstFrame.payload.byteLength;
    resHead = JSON.parse(textDecoder.decode(firstFrame.payload)) as ResponseHeadPayload;
  } catch (error) {
    await trackedSendBody;
    void stream.close().catch(() => {});
    if (aborted || signal?.aborted) {
      const cancelErr = new SwarmNetworkError({
        code: 'cancelled',
        message: 'Request cancelled',
        streamId: stream.streamId,
        targetInstanceId: stream.peer.instanceId,
        cause: error,
      });
      finish(cancelErr);
      throw cancelErr;
    }
    if (isSwarmNetworkError(error)) {
      if (
        firstBusinessByteCommitted &&
        (error.code === 'protocol_error' || error.code === 'transportFailedBeforeDispatch')
      ) {
        const unknownErr = new SwarmNetworkError({
          code: 'delivery_unknown',
          message: error.message,
          streamId: stream.streamId,
          targetInstanceId: stream.peer.instanceId,
          lastKnownOffset: metrics.businessBytesSent,
          cause: error,
        });
        finish(unknownErr);
        throw unknownErr;
      }
      finish(error);
      throw error;
    }
    const rawCode = extractErrorCode(error) ?? extractErrorCode(sendBodyError);
    if (rawCode === 'denied' || rawCode === 'revoked' || rawCode === 'cancelled' || rawCode === 'stale_offer' || rawCode === 'unsupported') {
      const mapped = normalizeSdkError(error);
      finish(mapped);
      throw mapped;
    }
    const unknownErr = new SwarmNetworkError({
      code: firstBusinessByteCommitted ? 'delivery_unknown' : 'transportFailedBeforeDispatch',
      message: error instanceof Error ? error.message : 'Stream failed while awaiting response',
      streamId: stream.streamId,
      targetInstanceId: stream.peer.instanceId,
      lastKnownOffset: metrics.businessBytesSent,
      cause: error,
    });
    finish(unknownErr);
    throw unknownErr;
  }

  const responseHeaders = sanitizeHeaderTuples(resHead.headers);
  const status = resHead.status;
  const noBodyStatus = status === 101 || status === 204 || status === 205 || status === 304;

  if (noBodyStatus) {
    // Drain RES_END if present and close
    void (async () => {
      try {
        await trackedSendBody;
        await reader.nextFrame().catch(() => null);
      } finally {
        await stream.close().catch(() => {});
        finish();
      }
    })();
    return new Response(null, { status, statusText: resHead.statusText, headers: responseHeaders });
  }

  // Pull-driven ReadableStream applies natural backpressure to TandemStream
  const responseBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const frame = await reader.nextFrame();
        if (!frame) {
          const eofErr = new SwarmNetworkError({
            code: 'delivery_unknown',
            message: 'Stream ended unexpectedly before response completion',
            streamId: stream.streamId,
            targetInstanceId: stream.peer.instanceId,
            lastKnownOffset: metrics.businessBytesReceived,
          });
          controller.error(eofErr);
          await trackedSendBody;
          await stream.close().catch(() => {});
          finish(eofErr);
          return;
        }
        if (frame.type === FRAME_TYPE.RES_BODY) {
          if (frame.payload.byteLength > 0) {
            metrics.businessBytesReceived += frame.payload.byteLength;
            controller.enqueue(frame.payload);
          }
          return;
        }
        if (frame.type === FRAME_TYPE.RES_END) {
          controller.close();
          await trackedSendBody;
          await stream.close().catch(() => {});
          finish();
          return;
        }
        if (frame.type === FRAME_TYPE.ERR) {
          const err = parseErrorFrame(frame.payload, stream);
          controller.error(err);
          await trackedSendBody;
          await stream.close().catch(() => {});
          finish(err);
          return;
        }
        const protoErr = new SwarmNetworkError({
          code: 'protocol_error',
          message: `Unexpected response frame type ${frame.type}`,
          streamId: stream.streamId,
        });
        controller.error(protoErr);
        await stream.close().catch(() => {});
        finish(protoErr);
      } catch (error) {
        const finalErr =
          aborted || signal?.aborted
            ? new SwarmNetworkError({
                code: 'cancelled',
                message: 'Response stream cancelled',
                streamId: stream.streamId,
                cause: error,
              })
            : isSwarmNetworkError(error)
              ? error
              : new SwarmNetworkError({
                  code: 'delivery_unknown',
                  message: error instanceof Error ? error.message : 'Response stream interrupted',
                  streamId: stream.streamId,
                  targetInstanceId: stream.peer.instanceId,
                  lastKnownOffset: metrics.businessBytesReceived,
                  cause: error,
                });
        controller.error(finalErr);
        await trackedSendBody;
        await stream.close().catch(() => {});
        finish(finalErr);
      }
    },
    async cancel() {
      aborted = true;
      await stream.cancel('response_consumer_cancelled').catch(() => {});
      await trackedSendBody;
      finish(
        new SwarmNetworkError({
          code: 'cancelled',
          message: 'Response body cancelled by consumer',
          streamId: stream.streamId,
        }),
      );
    },
  });

  return new Response(responseBody, {
    status,
    statusText: resHead.statusText,
    headers: responseHeaders,
  });
}

export async function sendStreamErrorAndClose(
  stream: TandemStream,
  code: string,
  message: string,
): Promise<void> {
  try {
    const writer = new SerializedFrameWriter(stream);
    const payload = textEncoder.encode(JSON.stringify({ code, message }));
    await writer.writeFrame(FRAME_TYPE.ERR, payload, 'control', false);
    await writer.shutdownWrite();
  } catch {
    // Best-effort error frame delivery
  } finally {
    await stream.close().catch(() => {});
  }
}

export interface ServerHttpOverStreamOptions {
  readonly signal?: AbortSignal;
  readonly metrics?: StreamByteMetrics;
  readonly onComplete?: (metrics: StreamByteMetrics, error?: SwarmNetworkError) => void;
}

export async function handleServerHttpOverStream(
  stream: TandemStream,
  verifiedPrincipal: TandemPrincipal,
  handler: Handler,
  options: ServerHttpOverStreamOptions = {},
): Promise<void> {
  const metrics: StreamByteMetrics = options.metrics ?? {
    businessBytesSent: 0,
    businessBytesReceived: 0,
    wireBytesSent: 0,
    wireBytesReceived: 0,
  };
  const reader = new FrameReader(stream, metrics);
  const writer = new SerializedFrameWriter(stream, metrics);
  const abortController = new AbortController();

  const onExternalAbort = () => {
    abortController.abort();
    void stream.cancel('server_aborted').catch(() => {});
  };
  if (options.signal?.aborted) {
    onExternalAbort();
  } else {
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  }

  let finishedError: SwarmNetworkError | undefined;
  let resHeadSent = false;
  try {
    const headFrame = await reader.nextFrame();
    if (!headFrame) return;
    if (headFrame.type !== FRAME_TYPE.REQ_HEAD) {
      throw new SwarmNetworkError({
        code: 'protocol_error',
        message: `Expected REQ_HEAD frame, got ${headFrame.type}`,
        streamId: stream.streamId,
      });
    }
    metrics.businessBytesReceived += headFrame.payload.byteLength;
    const reqHead = JSON.parse(textDecoder.decode(headFrame.payload)) as RequestHeadPayload;
    const safePath = normalizeRequestPath(reqHead.path);
    const reqHeaders = sanitizeHeaderTuples(reqHead.headers);
    const method = (reqHead.method || 'GET').toUpperCase();
    const allowsBody = method !== 'GET' && method !== 'HEAD';

    let reqBody: ReadableStream<Uint8Array> | undefined;
    if (allowsBody) {
      reqBody = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const frame = await reader.nextFrame();
            if (!frame || frame.type === FRAME_TYPE.REQ_END) {
              controller.close();
              return;
            }
            if (frame.type === FRAME_TYPE.REQ_BODY) {
              if (frame.payload.byteLength > 0) {
                metrics.businessBytesReceived += frame.payload.byteLength;
                controller.enqueue(frame.payload);
              }
              return;
            }
            controller.error(new Error(`Unexpected request frame type ${frame.type}`));
          } catch (err) {
            abortController.abort();
            controller.error(err);
          }
        },
      });
    } else {
      // Drain REQ_END asynchronously so reader doesn't block handler
      void reader.nextFrame().catch(() => {
        abortController.abort();
      });
    }

    const requestInit: RequestInit & { duplex?: 'half' } = {
      method,
      headers: reqHeaders,
      signal: abortController.signal,
    };
    if (reqBody) {
      requestInit.body = reqBody;
      requestInit.duplex = 'half';
    }

    // Standard full URL with safe logical origin; caller cannot inject raw target host/port
    const incomingRequest = new Request(`http://swarm.local${safePath}`, requestInit);
    const response = await handler(incomingRequest, {
      principal: verifiedPrincipal,
      signal: abortController.signal,
    });

    if (abortController.signal.aborted) {
      return;
    }

    const resHeadPayload: ResponseHeadPayload = {
      status: response.status,
      statusText: response.statusText,
      headers: sanitizeHeaders(response.headers),
    };
    await writer.writeFrame(
      FRAME_TYPE.RES_HEAD,
      textEncoder.encode(JSON.stringify(resHeadPayload)),
      'interactive',
      true,
    );
    resHeadSent = true;

    if (response.body) {
      const resReader = response.body.getReader();
      try {
        while (true) {
          if (abortController.signal.aborted) break;
          const { done, value } = await resReader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          let offset = 0;
          while (offset < value.byteLength) {
            const slice = value.subarray(offset, Math.min(offset + MAX_CHUNK_BYTES, value.byteLength));
            await writer.writeFrame(FRAME_TYPE.RES_BODY, slice, 'bulk', true);
            offset += slice.byteLength;
          }
        }
      } finally {
        resReader.releaseLock();
      }
    }

    if (!abortController.signal.aborted) {
      await writer.writeFrame(FRAME_TYPE.RES_END, new Uint8Array(0), 'interactive', false);
      await writer.shutdownWrite();
    }
  } catch (error) {
    finishedError = normalizeSdkError(error, resHeadSent ? 'delivery_unknown' : 'protocol_error');
    if (!abortController.signal.aborted) {
      try {
        const payload = textEncoder.encode(
          JSON.stringify({ code: finishedError.code, message: finishedError.message }),
        );
        await writer.writeFrame(FRAME_TYPE.ERR, payload, 'control', false);
        await writer.shutdownWrite();
      } catch {
        // Best-effort error frame delivery using existing sequence writer
      }
    }
  } finally {
    options.signal?.removeEventListener('abort', onExternalAbort);
    await stream.close().catch(() => {});
    options.onComplete?.(metrics, finishedError);
  }
}
