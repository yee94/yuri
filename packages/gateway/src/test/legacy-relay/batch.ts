/** Batch envelope, used only when both peers negotiated `batch`. Mirrors relay/tunnel-codec.js. */

const MAX_PLAINTEXT_BYTES = 64 * 1024;
const MAX_BATCH_BYTES = 24 * 1024;
const MAX_BATCH_FRAMES = 32;
// HttpBody, WsText, WsBinary: setup, teardown and keepalive frames flush immediately.
const BUFFERED_TYPES = new Set([2, 8, 9]);

export function encodeFrameBatch(frames: Uint8Array[]): Uint8Array {
  if (frames.length === 0) throw new Error('cannot encode an empty frame batch');
  const single = frames.length === 1;
  const total = 1 + frames.reduce((sum, frame) => sum + frame.length + (single ? 0 : 4), 0);
  if (total > MAX_PLAINTEXT_BYTES) throw new Error('frame batch exceeds maximum plaintext size');
  const out = Buffer.alloc(total);
  out[0] = single ? 0 : 1;
  let offset = 1;
  for (const frame of frames) {
    if (!single) offset = out.writeUInt32BE(frame.length, offset);
    out.set(frame, offset);
    offset += frame.length;
  }
  return out;
}

export function decodeFrameBatch(plaintext: Uint8Array): Uint8Array[] {
  if (plaintext[0] === 0) return [plaintext.subarray(1)];
  if (plaintext[0] !== 1) throw new Error('unknown batch container tag');
  const view = new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength);
  const frames: Uint8Array[] = [];
  let offset = 1;
  while (offset < plaintext.length) {
    if (offset + 4 > plaintext.length) throw new Error('truncated batch frame length');
    const length = view.getUint32(offset);
    offset += 4;
    if (offset + length > plaintext.length) throw new Error('truncated batch frame body');
    frames.push(plaintext.subarray(offset, offset + length));
    offset += length;
  }
  if (frames.length === 0) throw new Error('empty frame batch');
  return frames;
}

export function createOutboundFrameBatcher(sendBatch: (plaintext: Uint8Array) => void, windowMs = 150) {
  let buffer: Uint8Array[] = [];
  let bytes = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastFlushAt = 0;
  let disposed = false;

  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!buffer.length) return;
    const frames = buffer;
    buffer = [];
    bytes = 0;
    lastFlushAt = Date.now();
    sendBatch(encodeFrameBatch(frames));
  };

  return {
    flush,
    enqueue(frame: Uint8Array, immediate = false) {
      if (disposed) return;
      const buffered = !immediate && BUFFERED_TYPES.has(frame[0]! & 0x7f);
      if (buffer.length && 1 + bytes + 4 + frame.length > MAX_PLAINTEXT_BYTES) flush();
      const idle = !buffer.length && Date.now() - lastFlushAt >= windowMs;
      buffer.push(frame);
      bytes += 4 + frame.length;
      if (!buffered || idle || bytes >= MAX_BATCH_BYTES || buffer.length >= MAX_BATCH_FRAMES) return flush();
      timer ??= setTimeout(flush, windowMs);
    },
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      buffer = [];
    },
  };
}
