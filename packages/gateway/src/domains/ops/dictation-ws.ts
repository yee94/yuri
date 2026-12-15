import { errorMessage } from '../../core/values.ts';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { GatewayWebSocket, WsHandler } from '../../core/router.ts';
import { dialUpstreamSocket, type DialUpstreamSocket, type UpstreamSocket } from '../realtime/upstream-ws.ts';

const VOLCENGINE_ASR_WS = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async';
const VOLCENGINE_ASR_RESOURCES = new Set([
  'volc.seedasr.sauc.duration',
  'volc.seedasr.sauc.concurrent',
  'volc.bigasr.sauc.duration',
  'volc.bigasr.sauc.concurrent',
]);

const DEFAULT_FINAL_TIMEOUT_MS = 10_000;
const DEFAULT_AUTO_COMMIT_SECONDS = 15;
const FINAL_TIMEOUT_MAX_MS = 5 * 60 * 1000;
const FINAL_TIMEOUT_PER_PENDING_SEGMENT_MS = 15_000;
const FINAL_TIMEOUT_PER_PENDING_AUDIO_SECOND_MS = 1_500;
const FINAL_TIMEOUT_PER_MISSING_SEQ_MS = 250;
const SILENCE_PEAK_THRESHOLD = 300;
const MAX_VOLCENGINE_BYTES = 16_000 * 2 * 300;
const MAX_VOLCENGINE_BUFFERED_BYTES = 1024 * 1024;
const MAX_VOLCENGINE_INBOUND_DECOMPRESSED = 1024 * 1024;

export interface DictationSpeechSettings {
  readonly sttProvider: string;
  readonly apiKey: string;
  readonly asrResourceId: string;
  readonly asrContext: string;
  readonly sttServerUrl: string;
  readonly sttApiKey: string;
  readonly sttModel: string;
  readonly sttLanguage: string;
}

export interface StreamingTranscriptionSession extends EventEmitter {
  readonly requiredSampleRate: number;
  readonly autoCommitSeconds?: number;
  connect(): Promise<void>;
  appendPcm16(chunk: Buffer): void;
  /** Optional zero-transcode path when client streams 16kHz mono length-prefixed 20ms Opus packets. */
  appendOpusFrames?(framedPackets: Buffer): void;
  commit(): void;
  clear(): void;
  close(): void;
}

export const DICTATION_BINARY_MAGIC_0 = 0x59; // 'Y'
export const DICTATION_BINARY_MAGIC_1 = 0x44; // 'D'
export const DICTATION_CODEC_PCM16 = 0;
export const DICTATION_CODEC_IMA_ADPCM = 1;
export const DICTATION_CODEC_OPUS = 2;

const IMA_STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73,
  80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494,
  544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499,
  2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487,
  12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];
const IMA_INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

export function encodeImaAdpcmBlock(pcm16le: Buffer): { data: Buffer; flags: number } {
  const sampleCount = pcm16le.length >> 1;
  if (sampleCount === 0) return { data: Buffer.alloc(0), flags: 0 };
  let predictor = pcm16le.readInt16LE(0);
  let stepIndex = 0;
  const remaining = sampleCount - 1;
  const out = Buffer.alloc(4 + Math.ceil(remaining / 2));
  out.writeInt16LE(predictor, 0);
  out[2] = stepIndex;
  out[3] = 0;
  let outPos = 4;
  let lowHalf = true;
  let packed = 0;
  for (let i = 1; i < sampleCount; i += 1) {
    const sample = pcm16le.readInt16LE(i * 2);
    let diff = sample - predictor;
    let code = 0;
    if (diff < 0) {
      code = 8;
      diff = -diff;
    }
    let step = IMA_STEP_TABLE[stepIndex]!;
    let vpdiff = step >> 3;
    if (diff >= step) {
      code |= 4;
      diff -= step;
      vpdiff += step;
    }
    step >>= 1;
    if (diff >= step) {
      code |= 2;
      diff -= step;
      vpdiff += step;
    }
    step >>= 1;
    if (diff >= step) {
      code |= 1;
      vpdiff += step;
    }
    predictor = (code & 8) ? Math.max(-32768, predictor - vpdiff) : Math.min(32767, predictor + vpdiff);
    stepIndex = Math.max(0, Math.min(88, stepIndex + IMA_INDEX_TABLE[code]!));
    if (lowHalf) {
      packed = code & 0x0f;
      lowHalf = false;
    } else {
      out[outPos++] = packed | ((code & 0x0f) << 4);
      lowHalf = true;
    }
  }
  const hasTrailingPadNibble = !lowHalf;
  if (hasTrailingPadNibble) {
    out[outPos++] = packed;
  }
  return { data: out, flags: hasTrailingPadNibble ? 1 : 0 };
}

export function decodeImaAdpcmBlock(block: Buffer, flags = 0): Buffer {
  if (block.length < 4) return Buffer.alloc(0);
  let predictor = block.readInt16LE(0);
  let stepIndex = Math.max(0, Math.min(88, block[2]!));
  const totalNibbles = (block.length - 4) * 2 - ((flags & 1) !== 0 ? 1 : 0);
  const sampleCount = 1 + Math.max(0, totalNibbles);
  const pcm = Buffer.alloc(sampleCount * 2);
  pcm.writeInt16LE(predictor, 0);
  let sampleIdx = 1;
  for (let i = 4; i < block.length && sampleIdx < sampleCount; i += 1) {
    const byte = block[i]!;
    for (let shift = 0; shift < 8 && sampleIdx < sampleCount; shift += 4) {
      const code = (byte >> shift) & 0x0f;
      const step = IMA_STEP_TABLE[stepIndex]!;
      let vpdiff = step >> 3;
      if (code & 4) vpdiff += step;
      if (code & 2) vpdiff += step >> 1;
      if (code & 1) vpdiff += step >> 2;
      predictor = (code & 8) ? Math.max(-32768, predictor - vpdiff) : Math.min(32767, predictor + vpdiff);
      stepIndex = Math.max(0, Math.min(88, stepIndex + IMA_INDEX_TABLE[code]!));
      pcm.writeInt16LE(predictor, sampleIdx * 2);
      sampleIdx += 1;
    }
  }
  return pcm;
}

function estimateOpusChunkPcmBytes(framedPackets: Buffer): number {
  let offset = 0;
  let frames = 0;
  while (offset + 2 <= framedPackets.length) {
    const pktLen = framedPackets.readUInt16LE(offset);
    offset += 2 + pktLen;
    if (offset <= framedPackets.length && pktLen > 0) frames += 1;
  }
  return frames * 640; // 20ms @ 16kHz 16-bit mono = 640 bytes
}

export function parsePcmRateFromFormat(format: string, fallback: number | null = null): number | null {
  const match = /(?:^|[;,\s])rate\s*=\s*(\d+)(?:$|[;,\s])/i.exec(String(format || ''));
  if (!match) return fallback;
  const rate = Number.parseInt(match[1]!, 10);
  return Number.isFinite(rate) && rate > 0 ? rate : fallback;
}

function toInt16Samples(pcm16le: Buffer): Int16Array {
  if (pcm16le.byteOffset % 2 !== 0) {
    const copy = Buffer.from(pcm16le);
    return new Int16Array(copy.buffer, copy.byteOffset, copy.byteLength / 2);
  }
  return new Int16Array(pcm16le.buffer, pcm16le.byteOffset, pcm16le.byteLength / 2);
}

export function pcm16lePeakAbs(pcm16le: Buffer): number {
  if (!pcm16le || pcm16le.length === 0) return 0;
  const samples = toInt16Samples(pcm16le);
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i]!;
    const abs = v < 0 ? -v : v;
    if (abs > peak) {
      peak = abs;
      if (peak >= 32767) break;
    }
  }
  return peak;
}

export function pcm16ToWav(pcmBuffer: Buffer, sampleRate: number): Buffer {
  const channels = 1;
  const bitsPerSample = 16;
  const wav = Buffer.alloc(44 + pcmBuffer.length);
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + pcmBuffer.length, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(byteRate, 28);
  wav.writeUInt16LE(blockAlign, 32);
  wav.writeUInt16LE(bitsPerSample, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcmBuffer.length, 40);
  pcmBuffer.copy(wav, 44);
  return wav;
}

class Pcm16MonoResampler {
  private readonly step: number;
  private pos = 0;
  private carrySample: number | null = null;

  constructor(inputRate: number, outputRate: number) {
    this.step = inputRate / outputRate;
  }

  processChunk(pcm16le: Buffer): Buffer {
    if (pcm16le.length === 0) return Buffer.alloc(0);
    const srcChunk = toInt16Samples(pcm16le);
    const hasCarry = this.carrySample !== null;
    const srcLen = srcChunk.length + (hasCarry ? 1 : 0);
    if (srcLen < 2) {
      this.carrySample = srcChunk.length ? srcChunk[srcChunk.length - 1]! : this.carrySample;
      return Buffer.alloc(0);
    }
    const src = new Float32Array(srcLen);
    let offset = 0;
    if (hasCarry) {
      src[0] = this.carrySample! / 32768;
      offset = 1;
    }
    for (let i = 0; i < srcChunk.length; i += 1) {
      src[offset + i] = srcChunk[i]! / 32768;
    }
    const out: number[] = [];
    const maxPos = src.length - 1;
    while (this.pos < maxPos) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      const sample = src[i]! + (src[i + 1]! - src[i]!) * frac;
      out.push(Math.round(Math.max(-1, Math.min(1, sample)) * 32767));
      this.pos += this.step;
    }
    this.carrySample = srcChunk[srcChunk.length - 1]!;
    this.pos = Math.max(0, this.pos - (src.length - 1));
    const arr = Int16Array.from(out);
    return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
  }
}

function encodeVolcengineFrame(type: number, payload: Buffer, last = false): Uint8Array {
  const compressed = gzipSync(payload);
  const head = Buffer.from([0x11, (type << 4) | (last ? 2 : 0), (type === 1 ? 0x10 : 0) | 1, 0]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(compressed.length);
  return Buffer.concat([head, size, compressed]);
}

function decodeVolcengineFrame(input: string | Uint8Array): { message: { code?: number; result?: unknown }; final: boolean } {
  const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  if (bytes.length < 8 || (bytes[0]! >> 4) !== 1) throw new Error('Invalid Volcengine ASR frame');
  const type = bytes[1]! >> 4;
  const flags = bytes[1]! & 15;
  let offset = (bytes[0]! & 15) * 4;
  if (offset < 4) throw new Error('Invalid Volcengine ASR header');
  if (type === 15) {
    if (bytes.length < offset + 8) throw new Error('Invalid Volcengine ASR error frame');
    throw new Error(`Volcengine streaming ASR failed (code ${bytes.readUInt32BE(offset)}); check streaming service permissions`);
  }
  if (type !== 9) throw new Error('Unexpected Volcengine ASR message type');
  if (flags & 1) offset += 4;
  if (flags & 4) offset += 4;
  if (bytes.length < offset + 4) throw new Error('Truncated Volcengine ASR frame');
  const size = bytes.readUInt32BE(offset);
  offset += 4;
  if (size !== bytes.length - offset) throw new Error('Invalid Volcengine ASR payload size');
  const compression = bytes[2]! & 15;
  if (compression !== 0 && compression !== 1) throw new Error('Unsupported Volcengine ASR compression');
  const payload = compression === 1
    ? gunzipSync(bytes.subarray(offset), { maxOutputLength: MAX_VOLCENGINE_INBOUND_DECOMPRESSED })
    : bytes.subarray(offset);
  let message: { code?: number; result?: unknown };
  try {
    message = JSON.parse(payload.toString('utf8')) as { code?: number; result?: unknown };
  } catch {
    throw new Error('Invalid Volcengine ASR response');
  }
  if (message.code !== undefined && ![0, 1000, 20000000].includes(message.code)) {
    throw new Error(`Volcengine streaming ASR failed (code ${Number(message.code) || 'unknown'})`);
  }
  return { message, final: Boolean(flags & 2) };
}

class VolcengineTranscriptionSession extends EventEmitter implements StreamingTranscriptionSession {
  readonly requiredSampleRate = 16_000;
  readonly autoCommitSeconds = 0;
  private apiKey: string | undefined;
  private readonly resourceId: string;
  private readonly asrContext: string;
  private readonly dial: DialUpstreamSocket;
  private readonly segmentId = randomUUID();
  private socket: UpstreamSocket | null = null;
  private connected = false;
  private closed = false;
  private committed = false;
  private completed = false;
  private lastTranscript: string | null = null;
  private bytes = 0;
  private rejectConnect: (() => void) | null = null;

  constructor(
    opts: { apiKey: string; resourceId: string; asrContext: string },
    dial: DialUpstreamSocket = dialUpstreamSocket,
  ) {
    super();
    this.apiKey = opts.apiKey;
    this.resourceId = opts.resourceId || 'volc.seedasr.sauc.duration';
    this.asrContext = opts.asrContext || '';
    this.dial = dial;
  }

  async connect(): Promise<void> {
    if (typeof this.apiKey !== 'string' || !this.apiKey.trim() || /[\r\n]/.test(this.apiKey)) {
      throw new Error('Volcengine speech API Key is required');
    }
    if (!VOLCENGINE_ASR_RESOURCES.has(this.resourceId)) {
      throw new Error('Invalid Volcengine streaming resource ID');
    }
    const apiKey = this.apiKey.trim();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error) => {
        if (this.closed) return;
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(error);
        } else if (!this.completed) {
          this.emit('error', error);
        }
        this.close();
      };
      const timeout = setTimeout(() => fail(new Error('Volcengine streaming ASR connection timed out')), 10_000);
      this.rejectConnect = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error('Dictation cancelled'));
        }
      };
      this.socket = this.dial(
        VOLCENGINE_ASR_WS,
        {
          headers: {
            'X-Api-Key': apiKey,
            'X-Api-Resource-Id': this.resourceId,
            'X-Api-Request-Id': randomUUID(),
          },
        },
        {
          open: () => {
            if (this.closed || !this.socket) return;
            try {
              this.socket.send(encodeVolcengineFrame(1, Buffer.from(JSON.stringify({
                user: { uid: 'yuri' },
                audio: { format: 'pcm', codec: 'raw', rate: 16000, bits: 16, channel: 1 },
                request: {
                  model_name: 'bigmodel',
                  result_type: 'full',
                  enable_itn: true,
                  enable_punc: true,
                  enable_nonstream: true,
                  show_utterances: true,
                  ...(this.asrContext.trim()
                    ? { corpus: { context: JSON.stringify({ context_type: 'dialog_ctx', context_data: [{ text: this.asrContext.trim() }] }) } }
                    : {}),
                },
              }))));
            } catch {
              fail(new Error('Volcengine ASR request could not be sent'));
            }
          },
          message: (data) => {
            if (this.closed || this.completed) return;
            try {
              const { message, final } = decodeVolcengineFrame(data);
              if (!settled) {
                settled = true;
                clearTimeout(timeout);
                this.connected = true;
                resolve();
              }
              const rawResult = Array.isArray(message.result) ? message.result[0] : message.result;
              const result = rawResult && typeof rawResult === 'object' ? (rawResult as { text?: unknown }) : null;
              if (final && !this.committed) throw new Error('Volcengine ASR ended before recording was confirmed');
              if (typeof result?.text === 'string') {
                this.lastTranscript = result.text;
                this.emit('transcript', { segmentId: this.segmentId, transcript: result.text, isFinal: final });
              } else if (final && result?.text === undefined && this.lastTranscript !== null) {
                this.emit('transcript', { segmentId: this.segmentId, transcript: this.lastTranscript, isFinal: true });
              } else if (final) {
                throw new Error('Volcengine ASR returned no final transcript');
              }
              if (final) {
                this.completed = true;
                this.socket?.close(1000, 'complete');
              }
            } catch (error) {
              fail(error instanceof Error ? error : new Error(String(error)));
            }
          },
          close: () => {
            if (!this.closed && !this.completed) {
              fail(new Error('Volcengine ASR disconnected before the final transcript'));
            }
          },
        },
      );
    });
  }

  appendPcm16(chunk: Buffer): void {
    if (!this.connected || this.closed || this.committed || !this.socket) return;
    this.bytes += chunk.length;
    if (this.bytes > MAX_VOLCENGINE_BYTES || (this.socket.bufferedAmount?.() ?? 0) > MAX_VOLCENGINE_BUFFERED_BYTES) {
      this.emit('error', new Error('Volcengine ASR recording or network buffer limit exceeded'));
      this.close();
      return;
    }
    this.socket.send(encodeVolcengineFrame(2, chunk));
  }

  commit(): void {
    if (!this.connected || this.closed || this.committed || !this.socket) return;
    this.committed = true;
    this.emit('committed', { segmentId: this.segmentId });
    this.socket.send(encodeVolcengineFrame(2, Buffer.alloc(0), true));
  }

  clear(): void {
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    this.rejectConnect?.();
    this.socket?.close(1000, 'closed');
    this.socket = null;
    this.apiKey = undefined;
  }
}

class OpenAICompatibleTranscriptionSession extends EventEmitter implements StreamingTranscriptionSession {
  readonly requiredSampleRate = 16_000;
  private connected = false;
  private segmentId = randomUUID();
  private previousSegmentId: string | null = null;
  private pcm16: Buffer = Buffer.alloc(0);

  constructor(
    private readonly config: {
      readonly baseURL: string;
      readonly model: string;
      readonly apiKey?: string;
      readonly language?: string;
      readonly fetchImpl: typeof fetch;
    },
  ) {
    super();
  }

  async connect(): Promise<void> {
    if (!this.config.baseURL) throw new Error('Custom STT server URL is not configured');
    if (!this.config.model) throw new Error('STT model is not configured');
    this.connected = true;
  }

  appendPcm16(chunk: Buffer): void {
    if (!this.connected) {
      this.emit('error', new Error('STT session not connected'));
      return;
    }
    this.pcm16 = this.pcm16.length === 0 ? chunk : Buffer.concat([this.pcm16, chunk]);
  }

  commit(): void {
    if (!this.connected) {
      this.emit('error', new Error('STT session not connected'));
      return;
    }
    const committedId = this.segmentId;
    const previousSegmentId = this.previousSegmentId;
    const committedPcm16 = this.pcm16;
    this.previousSegmentId = committedId;
    this.segmentId = randomUUID();
    this.pcm16 = Buffer.alloc(0);
    this.emit('committed', { segmentId: committedId, previousSegmentId });

    void (async () => {
      try {
        const wav = pcm16ToWav(committedPcm16, this.requiredSampleRate);
        const form = new FormData();
        form.set('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'audio.wav');
        form.set('model', this.config.model);
        if (this.config.language) form.set('language', this.config.language);
        const response = await this.config.fetchImpl(`${this.config.baseURL}/audio/transcriptions`, {
          method: 'POST',
          headers: this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {},
          body: form,
          signal: AbortSignal.timeout(60_000),
        });
        if (!response.ok) throw new Error(`Transcription provider returned HTTP ${response.status}`);
        const data = (await response.json()) as { text?: string };
        if (!this.connected) return;
        this.emit('transcript', {
          segmentId: committedId,
          transcript: (data.text ?? '').trim(),
          isFinal: true,
        });
      } catch (error) {
        if (!this.connected) return;
        this.emit('error', error instanceof Error ? error : new Error(String(error)));
      }
    })();
  }

  clear(): void {
    this.pcm16 = Buffer.alloc(0);
    this.segmentId = randomUUID();
  }

  close(): void {
    this.connected = false;
    this.pcm16 = Buffer.alloc(0);
  }
}

interface QueuedChunk {
  readonly codec: number;
  readonly payload: Buffer;
}

interface StreamState {
  readonly dictationId: string;
  readonly stt: StreamingTranscriptionSession;
  readonly outputRate: number;
  readonly resampler: Pcm16MonoResampler | null;
  readonly receivedChunks: Map<number, QueuedChunk>;
  nextSeqToForward: number;
  ackSeq: number;
  readonly autoCommitBytes: number;
  bytesSinceCommit: number;
  peakSinceCommit: number;
  readonly committedSegmentIds: string[];
  readonly transcriptsBySegmentId: Map<string, string>;
  readonly finalTranscriptSegmentIds: Set<string>;
  awaitingFinalCommit: boolean;
  finishRequested: boolean;
  finishSealed: boolean;
  finalSeq: number | null;
  finalTimeout: ReturnType<typeof setTimeout> | null;
}

class DictationStreamManager {
  private readonly streams = new Map<string, StreamState>();
  private readonly pendingStarts = new Map<string, symbol>();
  private activeDictationId: string | null = null;

  constructor(
    private readonly emit: (msg: Record<string, unknown>) => void,
    private readonly createSttSession: () => Promise<
      { session: StreamingTranscriptionSession } | { error: string; retryable: boolean; reasonCode?: string }
    >,
  ) {}

  cleanupAll(): void {
    for (const id of new Set([...this.streams.keys(), ...this.pendingStarts.keys()])) {
      this.cleanupStream(id);
    }
  }

  async handleStart(dictationId: string, format: string): Promise<void> {
    this.cleanupStream(dictationId);
    const generation = Symbol();
    this.pendingStarts.set(dictationId, generation);

    const inputRate = parsePcmRateFromFormat(format, 16_000) ?? 16_000;
    if (!Number.isFinite(inputRate) || inputRate <= 0) {
      this.pendingStarts.delete(dictationId);
      this.failStream(dictationId, `Invalid dictation input rate in format: ${format}`, false);
      return;
    }

    let resolved: { session: StreamingTranscriptionSession } | { error: string; retryable: boolean; reasonCode?: string };
    try {
      resolved = await this.createSttSession();
    } catch (error) {
      if (this.pendingStarts.get(dictationId) !== generation) return;
      this.pendingStarts.delete(dictationId);
      this.failStream(dictationId, errorMessage(error), true);
      return;
    }
    if (this.pendingStarts.get(dictationId) !== generation) {
      if ('session' in resolved) resolved.session.close();
      return;
    }
    this.pendingStarts.delete(dictationId);
    if ('error' in resolved) {
      this.failStream(dictationId, resolved.error, resolved.retryable, resolved.reasonCode);
      return;
    }

    const stt = resolved.session;
    stt.on('committed', ({ segmentId }: { segmentId: string }) => {
      const state = this.streams.get(dictationId);
      if (!state) return;
      state.committedSegmentIds.push(segmentId);
      state.bytesSinceCommit = 0;
      state.peakSinceCommit = 0;
      if (state.finishRequested && state.awaitingFinalCommit) state.awaitingFinalCommit = false;
      this.maybeFinalizeStream(dictationId);
    });
    stt.on('transcript', ({ segmentId, transcript, isFinal }: { segmentId: string; transcript: string; isFinal: boolean }) => {
      const state = this.streams.get(dictationId);
      if (!state) return;
      state.transcriptsBySegmentId.set(segmentId, transcript);
      if (isFinal) state.finalTranscriptSegmentIds.add(segmentId);
      if (state.finishRequested && state.awaitingFinalCommit && isFinal) state.awaitingFinalCommit = false;
      const orderedIds = state.committedSegmentIds.includes(segmentId)
        ? state.committedSegmentIds
        : [...state.committedSegmentIds, segmentId];
      const partialText = orderedIds.map((id) => state.transcriptsBySegmentId.get(id) ?? '').join(' ').trim();
      this.emit({ type: 'partial', dictationId, text: partialText });
      this.maybeSealStreamFinish(dictationId);
      this.maybeFinalizeStream(dictationId);
    });
    stt.on('error', (error: Error) => {
      this.failAndCleanupStream(dictationId, error?.message || String(error), true);
    });

    const autoCommitSeconds = stt.autoCommitSeconds ?? DEFAULT_AUTO_COMMIT_SECONDS;
    this.streams.set(dictationId, {
      dictationId,
      stt,
      outputRate: stt.requiredSampleRate,
      resampler: inputRate === stt.requiredSampleRate ? null : new Pcm16MonoResampler(inputRate, stt.requiredSampleRate),
      receivedChunks: new Map(),
      nextSeqToForward: 0,
      ackSeq: -1,
      autoCommitBytes: autoCommitSeconds > 0 ? Math.max(1, Math.round(autoCommitSeconds * stt.requiredSampleRate * 2)) : 0,
      bytesSinceCommit: 0,
      peakSinceCommit: 0,
      committedSegmentIds: [],
      transcriptsBySegmentId: new Map(),
      finalTranscriptSegmentIds: new Set(),
      awaitingFinalCommit: false,
      finishRequested: false,
      finishSealed: false,
      finalSeq: null,
      finalTimeout: null,
    });
    this.activeDictationId = dictationId;
    this.emit({ type: 'ack', dictationId, ackSeq: -1 });
  }

  private forwardQueuedChunks(state: StreamState): boolean {
    while (state.receivedChunks.has(state.nextSeqToForward)) {
      const nextSeq = state.nextSeqToForward;
      const item = state.receivedChunks.get(nextSeq)!;
      state.receivedChunks.delete(nextSeq);
      if (item.codec === DICTATION_CODEC_OPUS) {
        if (!state.stt.appendOpusFrames) {
          this.failAndCleanupStream(state.dictationId, 'Active ASR provider does not accept Opus frames', false);
          return false;
        }
        if (item.payload.length > 0) {
          state.stt.appendOpusFrames(item.payload);
          const estBytes = estimateOpusChunkPcmBytes(item.payload);
          state.bytesSinceCommit += Math.max(640, estBytes);
          state.peakSinceCommit = Math.max(state.peakSinceCommit, 1000);
          try {
            this.maybeAutoCommitSegment(state);
          } catch (error) {
            this.failAndCleanupStream(state.dictationId, errorMessage(error), true);
            return false;
          }
        }
      } else {
        const resampled = state.resampler ? state.resampler.processChunk(item.payload) : item.payload;
        if (resampled.length > 0) {
          state.stt.appendPcm16(resampled);
          state.bytesSinceCommit += resampled.length;
          state.peakSinceCommit = Math.max(state.peakSinceCommit, pcm16lePeakAbs(resampled));
          try {
            this.maybeAutoCommitSegment(state);
          } catch (error) {
            this.failAndCleanupStream(state.dictationId, errorMessage(error), true);
            return false;
          }
        }
      }
      state.nextSeqToForward += 1;
      state.ackSeq = state.nextSeqToForward - 1;
    }
    return true;
  }

  handleChunk(dictationId: string, seq: number, audioBase64: string): void {
    const state = this.streams.get(dictationId);
    if (!state) {
      this.failStream(dictationId, 'Dictation stream not started', true);
      return;
    }
    if (!Number.isInteger(seq) || seq < 0) return;
    if (seq < state.nextSeqToForward) {
      this.emit({ type: 'ack', dictationId, ackSeq: state.ackSeq });
      return;
    }
    if (!state.receivedChunks.has(seq)) {
      let chunk = Buffer.from(audioBase64, 'base64');
      if (chunk.length % 2 !== 0) chunk = chunk.subarray(0, chunk.length - 1);
      state.receivedChunks.set(seq, { codec: DICTATION_CODEC_PCM16, payload: chunk });
    }
    if (!this.forwardQueuedChunks(state)) return;
    this.emit({ type: 'ack', dictationId, ackSeq: state.ackSeq });
    this.maybeSealStreamFinish(dictationId);
    this.maybeFinalizeStream(dictationId);
  }

  handleBinaryFrame(raw: Uint8Array): void {
    if (raw.length < 8 || raw[0] !== DICTATION_BINARY_MAGIC_0 || raw[1] !== DICTATION_BINARY_MAGIC_1) return;
    const dictationId = this.activeDictationId;
    if (!dictationId) return;
    const state = this.streams.get(dictationId);
    if (!state) return;
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    const codec = buf[2]!;
    const flags = buf[3]!;
    const seq = buf.readUInt32BE(4);
    if (seq < state.nextSeqToForward) {
      this.emit({ type: 'ack', dictationId, ackSeq: state.ackSeq });
      return;
    }
    if (!state.receivedChunks.has(seq)) {
      const body = buf.subarray(8);
      if (codec === DICTATION_CODEC_PCM16) {
        const pcm = body.length % 2 !== 0 ? body.subarray(0, body.length - 1) : body;
        state.receivedChunks.set(seq, { codec: DICTATION_CODEC_PCM16, payload: pcm });
      } else if (codec === DICTATION_CODEC_IMA_ADPCM) {
        state.receivedChunks.set(seq, { codec: DICTATION_CODEC_PCM16, payload: decodeImaAdpcmBlock(body, flags) });
      } else if (codec === DICTATION_CODEC_OPUS) {
        state.receivedChunks.set(seq, { codec: DICTATION_CODEC_OPUS, payload: Buffer.from(body) });
      } else {
        this.failAndCleanupStream(dictationId, `Unsupported binary dictation codec: ${codec}`, false);
        return;
      }
    }
    if (!this.forwardQueuedChunks(state)) return;
    this.emit({ type: 'ack', dictationId, ackSeq: state.ackSeq });
    this.maybeSealStreamFinish(dictationId);
    this.maybeFinalizeStream(dictationId);
  }

  handleFinish(dictationId: string, finalSeq: number): void {
    const state = this.streams.get(dictationId);
    if (!state) {
      this.failStream(dictationId, 'Dictation stream not started', true);
      return;
    }
    state.finishRequested = true;
    state.finalSeq = finalSeq;
    if (finalSeq >= 0 && state.ackSeq < 0 && state.nextSeqToForward === 0 && state.receivedChunks.size === 0) {
      this.failAndCleanupStream(dictationId, 'Dictation finished but no audio chunks were received', true);
      return;
    }
    this.maybeSealStreamFinish(dictationId);
    this.maybeFinalizeStream(dictationId);
    const updated = this.streams.get(dictationId);
    if (!updated) return;
    const timeoutMs = this.estimateFinalizationTimeout(updated);
    if (updated.finalTimeout) clearTimeout(updated.finalTimeout);
    updated.finalTimeout = setTimeout(() => {
      this.failAndCleanupStream(dictationId, 'Timed out waiting for final transcription', true);
    }, timeoutMs);
    this.emit({ type: 'finish_accepted', dictationId, timeoutMs });
  }

  handleCancel(dictationId: string): void {
    this.cleanupStream(dictationId);
  }

  private failStream(dictationId: string, error: string, retryable: boolean, reasonCode?: string): void {
    this.emit({ type: 'error', dictationId, error, retryable, ...(reasonCode ? { reasonCode } : {}) });
  }

  private failAndCleanupStream(dictationId: string, error: string, retryable: boolean): void {
    this.failStream(dictationId, error, retryable);
    this.cleanupStream(dictationId);
  }

  private cleanupStream(dictationId: string): void {
    this.pendingStarts.delete(dictationId);
    if (this.activeDictationId === dictationId) this.activeDictationId = null;
    const state = this.streams.get(dictationId);
    if (!state) return;
    if (state.finalTimeout) clearTimeout(state.finalTimeout);
    try {
      state.stt.close();
    } catch {
      // already closed
    }
    this.streams.delete(dictationId);
  }

  private estimateFinalizationTimeout(state: StreamState): number {
    const bytesPerSecond = Math.max(1, state.outputRate * 2);
    const committedSet = new Set(state.committedSegmentIds);
    const pendingCommitted = state.committedSegmentIds.filter((id) => !state.finalTranscriptSegmentIds.has(id)).length;
    const pendingUncommitted = [...state.transcriptsBySegmentId.keys()].filter(
      (id) => !committedSet.has(id) && !state.finalTranscriptSegmentIds.has(id),
    ).length;
    const pendingSegments = pendingCommitted + pendingUncommitted + (state.awaitingFinalCommit ? 1 : 0);
    const pendingAudioSeconds = Math.ceil(Math.max(0, state.bytesSinceCommit) / bytesPerSecond);
    const missingSeqCount = state.finalSeq === null ? 0 : Math.max(0, state.finalSeq - state.ackSeq);
    const extraMs = pendingSegments * FINAL_TIMEOUT_PER_PENDING_SEGMENT_MS
      + pendingAudioSeconds * FINAL_TIMEOUT_PER_PENDING_AUDIO_SECOND_MS
      + missingSeqCount * FINAL_TIMEOUT_PER_MISSING_SEQ_MS;
    return Math.max(DEFAULT_FINAL_TIMEOUT_MS, Math.min(FINAL_TIMEOUT_MAX_MS, DEFAULT_FINAL_TIMEOUT_MS + extraMs));
  }

  private maybeAutoCommitSegment(state: StreamState): void {
    if (state.finishRequested || state.autoCommitBytes <= 0 || state.bytesSinceCommit < state.autoCommitBytes) return;
    if (state.peakSinceCommit < SILENCE_PEAK_THRESHOLD) {
      state.stt.clear();
      state.bytesSinceCommit = 0;
      state.peakSinceCommit = 0;
      return;
    }
    state.bytesSinceCommit = 0;
    state.peakSinceCommit = 0;
    state.stt.commit();
  }

  private maybeSealStreamFinish(dictationId: string): void {
    const state = this.streams.get(dictationId);
    if (!state || !state.finishRequested || state.finalSeq === null || state.ackSeq < state.finalSeq || state.finishSealed) return;
    if (state.bytesSinceCommit > 0) {
      if (state.peakSinceCommit < SILENCE_PEAK_THRESHOLD) {
        state.stt.clear();
        state.bytesSinceCommit = 0;
        state.peakSinceCommit = 0;
        state.awaitingFinalCommit = false;
        const committedSet = new Set(state.committedSegmentIds);
        for (const segmentId of [...state.transcriptsBySegmentId.keys()]) {
          if (!committedSet.has(segmentId) && !state.finalTranscriptSegmentIds.has(segmentId)) {
            state.transcriptsBySegmentId.delete(segmentId);
          }
        }
      } else {
        state.awaitingFinalCommit = true;
        try {
          state.stt.commit();
        } catch (error) {
          this.failAndCleanupStream(dictationId, errorMessage(error), true);
          return;
        }
      }
    } else {
      state.awaitingFinalCommit = false;
    }
    state.finishSealed = true;
  }

  private maybeFinalizeStream(dictationId: string): void {
    const state = this.streams.get(dictationId);
    if (!state || !state.finishRequested || state.finalSeq === null || state.ackSeq < state.finalSeq || state.awaitingFinalCommit) return;
    const committedSet = new Set(state.committedSegmentIds);
    const orderedIds = [...state.committedSegmentIds];
    for (const id of state.transcriptsBySegmentId.keys()) {
      if (!committedSet.has(id)) orderedIds.push(id);
    }
    if (orderedIds.length === 0) {
      this.emit({ type: 'final', dictationId, text: '' });
      this.cleanupStream(dictationId);
      return;
    }
    if (!orderedIds.every((id) => state.finalTranscriptSegmentIds.has(id))) return;
    const text = orderedIds.map((id) => state.transcriptsBySegmentId.get(id) ?? '').join(' ').trim();
    this.emit({ type: 'final', dictationId, text });
    this.cleanupStream(dictationId);
  }
}

export interface DictationWsDeps {
  readonly readSettings: () => DictationSpeechSettings;
  readonly normalizeBaseUrl: (url: string) => { value?: string; error?: string };
  readonly fetchImpl: typeof fetch;
  readonly dial?: DialUpstreamSocket;
  readonly createPluginSession?: (
    providerId: string,
    options: { readonly language?: string },
  ) => Promise<
    { session: StreamingTranscriptionSession } | { error: string; retryable: boolean; reasonCode?: string }
  >;
  readonly supportsOpusPassthrough?: (providerId: string) => boolean | Promise<boolean>;
}

export function createDictationWsHandler(deps: DictationWsDeps): WsHandler {
  const managers = new WeakMap<GatewayWebSocket, DictationStreamManager>();

  const send = (ws: GatewayWebSocket, message: Record<string, unknown>) => {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // socket closing
    }
  };

  const createSttSession = async (): Promise<
    { session: StreamingTranscriptionSession } | { error: string; retryable: boolean; reasonCode?: string }
  > => {
    const saved = deps.readSettings();
    if (saved.sttProvider.startsWith('plugin:') && deps.createPluginSession) {
      return deps.createPluginSession(saved.sttProvider, {
        ...(saved.sttLanguage ? { language: saved.sttLanguage } : {}),
      });
    }
    if (saved.sttProvider === 'volcengine') {
      const session = new VolcengineTranscriptionSession(
        { apiKey: saved.apiKey, resourceId: saved.asrResourceId, asrContext: saved.asrContext },
        deps.dial ?? dialUpstreamSocket,
      );
      try {
        await session.connect();
        return { session };
      } catch (error) {
        session.close();
        return { error: errorMessage(error), retryable: false, reasonCode: 'stt_not_configured' };
      }
    }
    if (saved.sttProvider === 'openai-compatible') {
      const base = deps.normalizeBaseUrl(saved.sttServerUrl);
      if (!base.value) {
        return { error: base.error ?? 'Custom STT server URL is not configured', retryable: false, reasonCode: 'stt_not_configured' };
      }
      const session = new OpenAICompatibleTranscriptionSession({
        baseURL: base.value,
        model: saved.sttModel,
        apiKey: saved.sttApiKey || undefined,
        language: saved.sttLanguage || undefined,
        fetchImpl: deps.fetchImpl,
      });
      try {
        await session.connect();
        return { session };
      } catch (error) {
        session.close();
        return { error: errorMessage(error), retryable: false, reasonCode: 'stt_not_configured' };
      }
    }
    return {
      error: 'Local speech models are provided by the native client',
      retryable: false,
      reasonCode: 'local_unsupported',
    };
  };

  return {
    async open(ws) {
      const manager = new DictationStreamManager((msg) => send(ws, msg), createSttSession);
      managers.set(ws, manager);
      const saved = deps.readSettings();
      let opus = false;
      if (saved.sttProvider.startsWith('plugin:') && deps.supportsOpusPassthrough) {
        try {
          opus = await deps.supportsOpusPassthrough(saved.sttProvider);
        } catch {
          opus = false;
        }
      }
      send(ws, {
        type: 'ready',
        binaryChunks: true,
        codecs: opus ? ['opus', 'ima-adpcm', 'pcm'] : ['ima-adpcm', 'pcm'],
      });
    },
    message(ws, data) {
      const manager = managers.get(ws);
      if (!manager) return;
      if (typeof data !== 'string') {
        manager.handleBinaryFrame(data);
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'start':
          if (typeof msg.dictationId === 'string' && typeof msg.format === 'string') {
            void manager.handleStart(msg.dictationId, msg.format);
          }
          break;
        case 'chunk':
          if (typeof msg.dictationId === 'string' && typeof msg.seq === 'number' && typeof msg.audio === 'string') {
            manager.handleChunk(msg.dictationId, msg.seq, msg.audio);
          }
          break;
        case 'finish':
          if (typeof msg.dictationId === 'string' && typeof msg.finalSeq === 'number') {
            manager.handleFinish(msg.dictationId, msg.finalSeq);
          }
          break;
        case 'cancel':
          if (typeof msg.dictationId === 'string') {
            manager.handleCancel(msg.dictationId);
          }
          break;
        case 'ping':
          send(ws, { type: 'pong' });
          break;
      }
    },
    close(ws) {
      const manager = managers.get(ws);
      manager?.cleanupAll();
      managers.delete(ws);
    },
  };
}
