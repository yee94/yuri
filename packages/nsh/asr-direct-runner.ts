import { isPluginSttProvider } from '../ui/src/lib/voice/speechSettings';
import type { RuntimeScope } from './runtime-scope';
import type { VoiceTestAsrSession } from './settings-voice-test-core';

export type DirectAsrAudioFormat = 'opus-20ms' | 'pcm16-16k';

export type DirectAsrCapabilities = {
  audioFormats: readonly DirectAsrAudioFormat[];
  websocket: boolean;
  maximumSeconds: number;
};

type DirectAsrSocketHandle = {
  send: (data: Uint8Array | string) => void;
  close: (code?: number, reason?: string) => void;
  isOpen: () => boolean;
};

type DirectAsrSocketEvents = {
  onMessage?: (data: Uint8Array | string) => void;
  onClose?: (code: number, reason: string) => void;
  onError?: (err: Error) => void;
};

type DirectAsrDriverRuntime = {
  wsConnect: (
    url: string,
    options: { headers?: Record<string, string>; protocols?: readonly string[] },
    events: DirectAsrSocketEvents,
  ) => Promise<DirectAsrSocketHandle>;
  crypto: {
    md5Hex: (data: Uint8Array | string) => string;
    sha256Hex: (data: Uint8Array | string) => string;
    randomBytes: (size: number) => Uint8Array;
    randomUUID: () => string;
    aes256EcbEncrypt: (key: string | Uint8Array, data: Uint8Array) => Uint8Array;
    aes256EcbDecrypt: (key: string | Uint8Array, data: Uint8Array) => Uint8Array;
  };
  utf8Encode: (text: string) => Uint8Array;
  utf8Decode: (bytes: Uint8Array) => string;
  now: () => number;
};

type CompiledDriverSession = {
  connect: () => Promise<void>;
  pushAudio: (chunk: Uint8Array) => void;
  commit: () => void;
  close: () => void;
  onPartial: (cb: (text: string) => void) => void;
  onFinal: (cb: (text: string) => void) => void;
  onError: (cb: (err: Error, meta?: { ticketExpired?: boolean }) => void) => void;
};

type CompiledDriverInstance = {
  createSession: (ticket: Record<string, unknown>) => CompiledDriverSession;
};

type CompiledDriverEntry = {
  hash: string;
  audioFormat: DirectAsrAudioFormat;
  driver: CompiledDriverInstance;
  bindTransport: (transport: DirectWsConnector | null) => void;
};

type DirectWsConnector = (
  url: string,
  options: { headers?: Record<string, string>; protocols?: readonly string[] },
  events: DirectAsrSocketEvents,
) => Promise<DirectAsrSocketHandle>;

type CachedDirectTicket = {
  providerId: string;
  driverHash: string;
  audioFormat: DirectAsrAudioFormat;
  expiresAt: number;
  allowedOrigins: readonly string[];
  ticket: Record<string, unknown>;
};

export type DirectAsrBridgeCall = (name: string, input: Record<string, unknown>) => Promise<unknown>;
export type DirectAsrBridgeOn = (name: string, callback: (value: unknown) => void) => () => void;

const MAX_COMPILED_DRIVERS = 16;
const MAX_CACHED_TICKETS = 16;
const MAX_DRIVER_CODE_BYTES = 256 * 1024;
const MAX_BUFFERED_AUDIO_BYTES = 1_920_000;
const TICKET_EXPIRY_SAFETY_MS = 30_000;
const FINAL_RESULT_TIMEOUT_MS = 15_000;

const compiledDrivers = new Map<string, CompiledDriverEntry>();
const ticketCache = new Map<string, CachedDirectTicket>();
const inFlightTickets = new Map<string, Promise<CachedDirectTicket | null>>();
const inFlightDrivers = new Map<string, Promise<CompiledDriverEntry | null>>();

let cachedCapabilities: DirectAsrCapabilities | null | undefined;
let capabilityProbe: Promise<DirectAsrCapabilities | null> | null = null;
let directSequence = 0;
let compileCount = 0;
let driverFetchCount = 0;
let ticketFetchCount = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isAudioFormat(value: unknown): value is DirectAsrAudioFormat {
  return value === 'opus-20ms' || value === 'pcm16-16k';
}

function ticketCacheKey(scope: RuntimeScope, providerId: string): string {
  return `${scope.hostID}\0${scope.lease}\0${providerId}`;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

// ============================================================================
// Base64 & UTF-8 helpers (QuickJS + Vitest compatible, zero node:* imports)
// ============================================================================

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const textDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

export function utf8Encode(text: string): Uint8Array {
  if (textEncoder) return textEncoder.encode(text);
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(text, 'utf8'));
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if ((code & 0xfc00) === 0xd800 && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      code = 0x10000 + (((code & 0x3ff) << 10) | (text.charCodeAt(++i) & 0x3ff));
      out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(out);
}

export function utf8Decode(bytes: Uint8Array): string {
  if (textDecoder) return textDecoder.decode(bytes);
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i++] ?? 0;
    if (b0 < 0x80) out += String.fromCharCode(b0);
    else if ((b0 & 0xe0) === 0xc0) out += String.fromCharCode(((b0 & 0x1f) << 6) | ((bytes[i++] ?? 0) & 0x3f));
    else if ((b0 & 0xf0) === 0xe0) {
      out += String.fromCharCode(((b0 & 0x0f) << 12) | (((bytes[i++] ?? 0) & 0x3f) << 6) | ((bytes[i++] ?? 0) & 0x3f));
    } else {
      const cp = (((b0 & 0x07) << 18) | (((bytes[i++] ?? 0) & 0x3f) << 12) | (((bytes[i++] ?? 0) & 0x3f) << 6) | ((bytes[i++] ?? 0) & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i] ?? 0);
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

// ============================================================================
// Pure-JS FIPS-197 AES-256-ECB (with PKCS#7 padding) + MD5/SHA-256 fallback
// ============================================================================

const AES_SBOX = new Uint8Array([
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
]);

const AES_INV_SBOX = new Uint8Array(256);
for (let i = 0; i < 256; i += 1) AES_INV_SBOX[AES_SBOX[i]!] = i;

const AES_RCON = new Uint8Array([0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36]);

function xtime(a: number): number {
  return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff;
}

function gfMul(a: number, b: number): number {
  let p = 0;
  let x = a;
  let y = b;
  for (let i = 0; i < 8; i += 1) {
    if (y & 1) p ^= x;
    x = xtime(x);
    y >>= 1;
  }
  return p & 0xff;
}

function normalizeAes256Key(key: string | Uint8Array): Uint8Array {
  const raw = typeof key === 'string' ? utf8Encode(key) : key;
  if (raw.length === 32) return raw;
  const padded = new Uint8Array(32);
  padded.set(raw.subarray(0, 32));
  return padded;
}

function expandAes256Key(key: Uint8Array): Uint8Array {
  const rk = new Uint8Array(240); // 15 round keys * 16 bytes
  rk.set(key, 0);
  let rconIdx = 1;
  for (let i = 32; i < 240; i += 4) {
    let t0 = rk[i - 4]!;
    let t1 = rk[i - 3]!;
    let t2 = rk[i - 2]!;
    let t3 = rk[i - 1]!;
    if (i % 32 === 0) {
      const rot = t0;
      t0 = AES_SBOX[t1]! ^ AES_RCON[rconIdx++]!;
      t1 = AES_SBOX[t2]!;
      t2 = AES_SBOX[t3]!;
      t3 = AES_SBOX[rot]!;
    } else if (i % 32 === 16) {
      t0 = AES_SBOX[t0]!;
      t1 = AES_SBOX[t1]!;
      t2 = AES_SBOX[t2]!;
      t3 = AES_SBOX[t3]!;
    }
    rk[i] = rk[i - 32]! ^ t0;
    rk[i + 1] = rk[i - 31]! ^ t1;
    rk[i + 2] = rk[i - 30]! ^ t2;
    rk[i + 3] = rk[i - 29]! ^ t3;
  }
  return rk;
}

function aes256EncryptBlock(rk: Uint8Array, input: Uint8Array, inOff: number, output: Uint8Array, outOff: number): void {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) s[i] = input[inOff + i]! ^ rk[i]!;
  for (let round = 1; round <= 14; round += 1) {
    for (let i = 0; i < 16; i += 1) s[i] = AES_SBOX[s[i]!]!;
    // ShiftRows
    let t = s[1]!; s[1] = s[5]!; s[5] = s[9]!; s[9] = s[13]!; s[13] = t;
    t = s[2]!; s[2] = s[10]!; s[10] = t; t = s[6]!; s[6] = s[14]!; s[14] = t;
    t = s[15]!; s[15] = s[11]!; s[11] = s[7]!; s[7] = s[3]!; s[3] = t;
    if (round < 14) {
      // MixColumns
      for (let c = 0; c < 16; c += 4) {
        const a0 = s[c]!, a1 = s[c + 1]!, a2 = s[c + 2]!, a3 = s[c + 3]!;
        const x = a0 ^ a1 ^ a2 ^ a3;
        s[c] = a0 ^ x ^ xtime(a0 ^ a1);
        s[c + 1] = a1 ^ x ^ xtime(a1 ^ a2);
        s[c + 2] = a2 ^ x ^ xtime(a2 ^ a3);
        s[c + 3] = a3 ^ x ^ xtime(a3 ^ a0);
      }
    }
    const base = round * 16;
    for (let i = 0; i < 16; i += 1) s[i] ^= rk[base + i]!;
  }
  output.set(s, outOff);
}

function aes256DecryptBlock(rk: Uint8Array, input: Uint8Array, inOff: number, output: Uint8Array, outOff: number): void {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) s[i] = input[inOff + i]! ^ rk[224 + i]!;
  for (let round = 13; round >= 0; round -= 1) {
    // InvShiftRows
    let t = s[13]!; s[13] = s[9]!; s[9] = s[5]!; s[5] = s[1]!; s[1] = t;
    t = s[2]!; s[2] = s[10]!; s[10] = t; t = s[6]!; s[6] = s[14]!; s[14] = t;
    t = s[3]!; s[3] = s[7]!; s[7] = s[11]!; s[11] = s[15]!; s[15] = t;
    // InvSubBytes
    for (let i = 0; i < 16; i += 1) s[i] = AES_INV_SBOX[s[i]!]!;
    // AddRoundKey
    const base = round * 16;
    for (let i = 0; i < 16; i += 1) s[i] ^= rk[base + i]!;
    if (round > 0) {
      // InvMixColumns
      for (let c = 0; c < 16; c += 4) {
        const a0 = s[c]!, a1 = s[c + 1]!, a2 = s[c + 2]!, a3 = s[c + 3]!;
        s[c] = gfMul(a0, 14) ^ gfMul(a1, 11) ^ gfMul(a2, 13) ^ gfMul(a3, 9);
        s[c + 1] = gfMul(a0, 9) ^ gfMul(a1, 14) ^ gfMul(a2, 11) ^ gfMul(a3, 13);
        s[c + 2] = gfMul(a0, 13) ^ gfMul(a1, 9) ^ gfMul(a2, 14) ^ gfMul(a3, 11);
        s[c + 3] = gfMul(a0, 11) ^ gfMul(a1, 13) ^ gfMul(a2, 9) ^ gfMul(a3, 14);
      }
    }
  }
  output.set(s, outOff);
}

export function aes256EcbEncrypt(key: string | Uint8Array, plaintext: Uint8Array): Uint8Array {
  const rk = expandAes256Key(normalizeAes256Key(key));
  const pad = 16 - (plaintext.length % 16);
  const padded = new Uint8Array(plaintext.length + pad);
  padded.set(plaintext, 0);
  padded.fill(pad, plaintext.length);
  const out = new Uint8Array(padded.length);
  for (let i = 0; i < padded.length; i += 16) aes256EncryptBlock(rk, padded, i, out, i);
  return out;
}

export function aes256EcbDecrypt(key: string | Uint8Array, ciphertext: Uint8Array): Uint8Array {
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new Error('aes256_ecb_invalid_length');
  }
  const rk = expandAes256Key(normalizeAes256Key(key));
  const out = new Uint8Array(ciphertext.length);
  for (let i = 0; i < ciphertext.length; i += 16) aes256DecryptBlock(rk, ciphertext, i, out, i);
  const pad = out[out.length - 1] ?? 0;
  if (pad < 1 || pad > 16 || pad > out.length) throw new Error('aes256_ecb_invalid_padding');
  for (let i = out.length - pad; i < out.length; i += 1) {
    if (out[i] !== pad) throw new Error('aes256_ecb_invalid_padding');
  }
  return out.subarray(0, out.length - pad);
}

function toHexUpper(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  return out.toUpperCase();
}

// Pure-JS RFC 1321 MD5 fallback (only used when QuickJS native crypto.createHash is absent)
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = new Uint32Array(64);
for (let i = 0; i < 64; i += 1) MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;

function md5FallbackHex(bytes: Uint8Array): string {
  const bitLen = bytes.length * 8;
  const padLen = (((bytes.length + 8) >> 6) + 1) << 6;
  const msg = new Uint8Array(padLen);
  msg.set(bytes, 0);
  msg[bytes.length] = 0x80;
  const view = new DataView(msg.buffer);
  view.setUint32(padLen - 8, bitLen >>> 0, true);
  view.setUint32(padLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const m = new Uint32Array(16);

  for (let off = 0; off < padLen; off += 64) {
    for (let j = 0; j < 16; j += 1) m[j] = view.getUint32(off + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i += 1) {
      let F = 0, g = 0;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; }
      else { F = C ^ (B | ~D); g = (7 * i) & 15; }
      const sum = (A + F + MD5_K[i]! + m[g]!) >>> 0;
      const shift = MD5_S[i]!;
      A = D; D = C; C = B;
      B = (B + ((sum << shift) | (sum >>> (32 - shift)))) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const digest = new Uint8Array(16);
  const dv = new DataView(digest.buffer);
  dv.setUint32(0, a0, true); dv.setUint32(4, b0, true); dv.setUint32(8, c0, true); dv.setUint32(12, d0, true);
  return toHexUpper(digest);
}

// Pure-JS FIPS 180-4 SHA-256 fallback (only used when QuickJS native crypto.createHash is absent)
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256FallbackHex(bytes: Uint8Array): string {
  const bitLen = bytes.length * 8;
  const padLen = (((bytes.length + 8) >> 6) + 1) << 6;
  const msg = new Uint8Array(padLen);
  msg.set(bytes, 0);
  msg[bytes.length] = 0x80;
  const view = new DataView(msg.buffer);
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000) >>> 0, false);
  view.setUint32(padLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (v: number, n: number) => (v >>> n) | (v << (32 - n));

  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const digest = new Uint8Array(32);
  const dv = new DataView(digest.buffer);
  dv.setUint32(0, h0, false); dv.setUint32(4, h1, false); dv.setUint32(8, h2, false); dv.setUint32(12, h3, false);
  dv.setUint32(16, h4, false); dv.setUint32(20, h5, false); dv.setUint32(24, h6, false); dv.setUint32(28, h7, false);
  return toHexUpper(digest);
}

type MaybeNativeCrypto = {
  createHash?: (alg: string) => { update: (data: Uint8Array | string) => { digest: (enc: 'hex') => string } };
  randomBytes?: (size: number) => Uint8Array;
  randomUUID?: () => string;
  getRandomValues?: (arr: Uint8Array) => Uint8Array;
};

function nativeCrypto(): MaybeNativeCrypto | undefined {
  return (globalThis as { crypto?: MaybeNativeCrypto }).crypto;
}

export function hashHexUpper(alg: 'md5' | 'sha256', data: Uint8Array | string): string {
  const c = nativeCrypto();
  if (typeof c?.createHash === 'function') {
    return c.createHash(alg).update(data).digest('hex').toUpperCase();
  }
  const bytes = typeof data === 'string' ? utf8Encode(data) : data;
  return alg === 'md5' ? md5FallbackHex(bytes) : sha256FallbackHex(bytes);
}

function secureRandomBytes(size: number): Uint8Array {
  const n = Math.max(0, Math.min(4096, Math.floor(size)));
  const c = nativeCrypto();
  if (typeof c?.randomBytes === 'function') return new Uint8Array(c.randomBytes(n));
  const out = new Uint8Array(n);
  if (typeof c?.getRandomValues === 'function') {
    c.getRandomValues(out);
    return out;
  }
  for (let i = 0; i < n; i += 1) out[i] = Math.floor(Math.random() * 256);
  return out;
}

function secureRandomUUID(): string {
  const c = nativeCrypto();
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const b = secureRandomBytes(16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = toHexUpper(b).toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// ============================================================================
// Origin & Capabilities validation
// ============================================================================

function parseWssOrigin(url: string): string | null {
  const match = /^wss:\/\/([^/?#\s]+)/i.exec(url.trim());
  if (!match) return null;
  const authority = match[1]!;
  if (authority.includes('@')) return null;
  const normalized = authority.toLowerCase().replace(/:443$/, '');
  if (!normalized) return null;
  return `wss://${normalized}`;
}

function normalizeAllowedOrigin(origin: string): string | null {
  return parseWssOrigin(origin);
}

function parseCapabilities(raw: unknown): DirectAsrCapabilities | null {
  if (!isRecord(raw)) return null;
  if (raw.websocket !== true) return null;
  const formatsRaw = raw.audioFormats;
  if (!Array.isArray(formatsRaw)) return null;
  const audioFormats = formatsRaw.filter(isAudioFormat);
  if (audioFormats.length === 0) return null;
  const maxSec = typeof raw.maximumSeconds === 'number' && Number.isFinite(raw.maximumSeconds) && raw.maximumSeconds > 0
    ? raw.maximumSeconds
    : 60;
  return { audioFormats, websocket: true, maximumSeconds: maxSec };
}

async function probeDirectCapabilities(call: DirectAsrBridgeCall): Promise<DirectAsrCapabilities | null> {
  if (cachedCapabilities !== undefined) return cachedCapabilities;
  if (!capabilityProbe) {
    capabilityProbe = call('asrDirect.capabilities', {})
      .then(parseCapabilities)
      .catch(() => null)
      .then((res) => {
        cachedCapabilities = res;
        return res;
      })
      .finally(() => {
        capabilityProbe = null;
      });
  }
  return capabilityProbe;
}

// ============================================================================
// Host RPC helpers (via runtime.request)
// ============================================================================

async function runtimeJsonRequest(
  call: DirectAsrBridgeCall,
  expectedHost: RuntimeScope,
  path: string,
  method: 'GET' | 'POST',
  body?: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  const res = await call('runtime.request', {
    path,
    method,
    expectedHost,
    ...(body === undefined ? {} : { body }),
  });
  if (!isRecord(res) || typeof res.status !== 'number') {
    throw new Error('asr_direct_invalid_host_response');
  }
  return { status: res.status, body: res.body };
}

function parseDirectTicketResponse(providerId: string, raw: unknown): CachedDirectTicket | null {
  if (!isRecord(raw) || raw.transport !== 'plugin-direct') return null;
  if (raw.providerId !== providerId) return null;
  if (typeof raw.driverHash !== 'string' || !raw.driverHash.trim()) return null;
  if (!isAudioFormat(raw.audioFormat)) return null;
  if (typeof raw.expiresAt !== 'number' || !Number.isFinite(raw.expiresAt)) return null;
  if (!Array.isArray(raw.allowedOrigins) || raw.allowedOrigins.length === 0) return null;
  const allowedOrigins: string[] = [];
  for (const item of raw.allowedOrigins) {
    if (typeof item !== 'string') return null;
    const norm = normalizeAllowedOrigin(item);
    if (!norm) return null;
    allowedOrigins.push(norm);
  }
  if (!isRecord(raw.ticket)) return null;
  return {
    providerId,
    driverHash: raw.driverHash.trim(),
    audioFormat: raw.audioFormat,
    expiresAt: raw.expiresAt,
    allowedOrigins,
    ticket: raw.ticket,
  };
}

async function fetchDirectTicket(
  call: DirectAsrBridgeCall,
  expectedHost: RuntimeScope,
  providerId: string,
  forceRefresh: boolean,
): Promise<CachedDirectTicket | null> {
  const key = ticketCacheKey(expectedHost, providerId);
  if (!forceRefresh) {
    const existing = ticketCache.get(key);
    if (existing && Date.now() < existing.expiresAt - TICKET_EXPIRY_SAFETY_MS) {
      return existing;
    }
    const inflight = inFlightTickets.get(key);
    if (inflight) return inflight;
  } else {
    ticketCache.delete(key);
  }

  const work = (async (): Promise<CachedDirectTicket | null> => {
    ticketFetchCount += 1;
    const res = await runtimeJsonRequest(call, expectedHost, '/api/voice/session', 'POST', {
      kind: 'asr',
      provider: providerId,
      ...(forceRefresh ? { forceRefresh: true } : {}),
    });
    if (res.status < 200 || res.status >= 300) return null;
    const parsed = parseDirectTicketResponse(providerId, res.body);
    if (!parsed) return null;
    setBounded(ticketCache, key, parsed, MAX_CACHED_TICKETS);
    return parsed;
  })();

  if (!forceRefresh) {
    inFlightTickets.set(key, work);
    void work.finally(() => {
      if (inFlightTickets.get(key) === work) inFlightTickets.delete(key);
    }).catch(() => {});
  }
  return work;
}

function compileDriverOnce(hash: string, audioFormat: DirectAsrAudioFormat, code: string): CompiledDriverEntry {
  const existing = compiledDrivers.get(hash);
  if (existing) return existing;

  let activeConnector: DirectWsConnector | null = null;
  const runtime: DirectAsrDriverRuntime = {
    wsConnect(url, options, events) {
      if (!activeConnector) return Promise.reject(new Error('asr_direct_no_active_session'));
      return activeConnector(url, options, events);
    },
    crypto: {
      md5Hex: (d) => hashHexUpper('md5', d),
      sha256Hex: (d) => hashHexUpper('sha256', d),
      randomBytes: secureRandomBytes,
      randomUUID: secureRandomUUID,
      aes256EcbEncrypt,
      aes256EcbDecrypt,
    },
    utf8Encode,
    utf8Decode,
    now: () => Date.now(),
  };

  compileCount += 1;
  const factory = new Function('runtime', code) as (rt: DirectAsrDriverRuntime) => unknown;
  const instance = factory(runtime);
  if (!isRecord(instance) || typeof instance.createSession !== 'function') {
    throw new Error('asr_direct_invalid_driver_export');
  }
  const entry: CompiledDriverEntry = {
    hash,
    audioFormat,
    driver: instance as CompiledDriverInstance,
    bindTransport(transport) {
      activeConnector = transport;
    },
  };
  setBounded(compiledDrivers, hash, entry, MAX_COMPILED_DRIVERS);
  return entry;
}

async function ensureCompiledDriver(
  call: DirectAsrBridgeCall,
  expectedHost: RuntimeScope,
  providerId: string,
  expectedHash: string,
  expectedAudioFormat: DirectAsrAudioFormat,
): Promise<CompiledDriverEntry | null> {
  const cached = compiledDrivers.get(expectedHash);
  if (cached) return cached;

  const inflight = inFlightDrivers.get(expectedHash);
  if (inflight) return inflight;

  const work = (async (): Promise<CompiledDriverEntry | null> => {
    driverFetchCount += 1;
    const res = await runtimeJsonRequest(
      call,
      expectedHost,
      `/api/voice/asr-plugins/${encodeURIComponent(providerId)}/driver`,
      'GET',
    );
    if (res.status < 200 || res.status >= 300 || !isRecord(res.body)) return null;
    const code = res.body.code;
    const hash = res.body.hash;
    const format = res.body.audioFormat;
    if (typeof code !== 'string' || !code.trim() || utf8Encode(code).length > MAX_DRIVER_CODE_BYTES) return null;
    if (typeof hash !== 'string' || hash !== expectedHash) return null;
    if (!isAudioFormat(format) || format !== expectedAudioFormat) return null;
    return compileDriverOnce(hash, format, code);
  })();

  inFlightDrivers.set(expectedHash, work);
  void work.finally(() => {
    if (inFlightDrivers.get(expectedHash) === work) inFlightDrivers.delete(expectedHash);
  }).catch(() => {});
  return work;
}

// ============================================================================
// Public Cache Controls & Background Prewarm
// ============================================================================

export function invalidateDirectAsrTickets(hostID?: string): void {
  if (!hostID) {
    ticketCache.clear();
    return;
  }
  const prefix = `${hostID}\0`;
  for (const key of Array.from(ticketCache.keys())) {
    if (key.startsWith(prefix)) ticketCache.delete(key);
  }
}

export function resetDirectAsrCachesForTest(): void {
  compiledDrivers.clear();
  ticketCache.clear();
  inFlightTickets.clear();
  inFlightDrivers.clear();
  cachedCapabilities = undefined;
  capabilityProbe = null;
  compileCount = 0;
  driverFetchCount = 0;
  ticketFetchCount = 0;
}

export function getDirectAsrStatsForTest() {
  return {
    compileCount,
    driverFetchCount,
    ticketFetchCount,
    compiledDriverCount: compiledDrivers.size,
    cachedTicketCount: ticketCache.size,
  };
}

/**
 * Silent background prewarm: fetches the ticket and compiles the client driver
 * ONCE per driverHash while the user is idle on Chat/NewSession, so pressing
 * the mic button starts with 0ms Host RTT and 0ms JS compilation.
 */
export async function prewarmDirectAsr(input: {
  expectedHost: RuntimeScope | null | undefined;
  provider: string | null | undefined;
  call: DirectAsrBridgeCall;
}): Promise<void> {
  const { expectedHost, provider, call } = input;
  if (!expectedHost || !provider || !isPluginSttProvider(provider)) return;
  try {
    const caps = await probeDirectCapabilities(call);
    if (!caps) return;
    const ticket = await fetchDirectTicket(call, expectedHost, provider, false);
    if (!ticket || !caps.audioFormats.includes(ticket.audioFormat)) return;
    await ensureCompiledDriver(call, expectedHost, provider, ticket.driverHash, ticket.audioFormat);
  } catch {
    // Prewarm is strictly best-effort; dictation will gracefully retry or fall back.
  }
}

// ============================================================================
// Live Direct ASR Session Runner
// ============================================================================

export type TryStartDirectAsrInput = {
  owner: string;
  revision: number;
  provider: VoiceTestAsrSession['provider'];
  expectedHost: RuntimeScope;
  call: DirectAsrBridgeCall;
  on: DirectAsrBridgeOn;
  current: () => boolean;
  partial: (text: string) => void;
  level?: (value: number) => void;
  invalidated?: () => void;
};

/**
 * Attempts to start a direct client-to-upstream ASR session using a Host-issued
 * ticket and a cached compiled plugin driver.
 *
 * Returns `null` when native direct primitives are unavailable, the Host does
 * not offer `plugin-direct` for this provider, or the required audio format is
 * unsupported — allowing the caller to fall back cleanly to Host WS dictation.
 */
export async function tryStartDirectAsrSession(
  input: TryStartDirectAsrInput,
): Promise<VoiceTestAsrSession | null> {
  const { provider, expectedHost, call, on, current } = input;
  if (!isPluginSttProvider(provider)) return null;

  const caps = await probeDirectCapabilities(call);
  if (!caps || !current()) return null;

  let activeTicket: CachedDirectTicket | null;
  try {
    activeTicket = await fetchDirectTicket(call, expectedHost, provider, false);
  } catch {
    return null;
  }
  if (!activeTicket || !caps.audioFormats.includes(activeTicket.audioFormat) || !current()) {
    return null;
  }

  let initialCompiled: CompiledDriverEntry | null;
  try {
    initialCompiled = await ensureCompiledDriver(
      call,
      expectedHost,
      provider,
      activeTicket.driverHash,
      activeTicket.audioFormat,
    );
  } catch {
    return null;
  }
  if (!initialCompiled || !current()) return null;
  let compiled: CompiledDriverEntry = initialCompiled;

  const captureId = `asr-cap-${++directSequence}`;
  const openSockets = new Map<string, { open: boolean; events: DirectAsrSocketEvents }>();
  const recordedChunks: Uint8Array[] = [];
  let recordedBytes = 0;
  let pendingChunks: Uint8Array[] = [];
  let connected = false;
  let capturing = false;
  let cancelled = false;
  let invalidated = false;
  let retriedTicket = false;
  let recoveringTicket = false;
  let finished = false;
  let lastPartial = '';
  let finalText: string | null = null;
  let terminalError: Error | null = null;
  let resolveFinal: ((text: string) => void) | null = null;
  let rejectFinal: ((err: Error) => void) | null = null;
  let finishPromise: Promise<{ text: string }> | null = null;
  let driverSession: CompiledDriverSession | null = null;
  let committed = false;

  const closeAllSockets = () => {
    for (const [socketId, state] of openSockets.entries()) {
      state.open = false;
      openSockets.delete(socketId);
      void call('asrDirect.wsClose', { socketId, code: 1000, reason: '' }).catch(() => {});
    }
  };

  const cleanupTransport = () => {
    compiled?.bindTransport(null);
    try {
      driverSession?.close();
    } catch {
      // ignore close errors
    }
    driverSession = null;
    closeAllSockets();
  };

  const unsubscribers: Array<() => void> = [];
  const cleanupAll = () => {
    while (unsubscribers.length > 0) {
      try {
        unsubscribers.pop()?.();
      } catch {
        // ignore
      }
    }
    cleanupTransport();
  };

  const failSession = (err: Error) => {
    if (terminalError || finished) return;
    terminalError = err;
    rejectFinal?.(err);
    resolveFinal = null;
    rejectFinal = null;
  };

  const settleFinal = (text: string) => {
    if (finished) return;
    finished = true;
    finalText = text;
    if (text && current() && !cancelled && !invalidated) {
      lastPartial = text;
    }
    resolveFinal?.(text);
    resolveFinal = null;
    rejectFinal = null;
  };

  const createConnector = (allowedOrigins: readonly string[]): DirectWsConnector => {
    const allowSet = new Set(allowedOrigins);
    return async (url, options, events) => {
      const origin = parseWssOrigin(url);
      if (!origin || !allowSet.has(origin)) {
        throw new Error('asr_direct_origin_not_allowed');
      }
      const socketId = `asr-ws-${++directSequence}`;
      const state = { open: true, events };
      openSockets.set(socketId, state);
      try {
        await call('asrDirect.wsOpen', {
          socketId,
          url,
          headers: options.headers ?? {},
          protocols: options.protocols ?? [],
          allowedOrigins: [...allowedOrigins],
        });
      } catch (err) {
        openSockets.delete(socketId);
        throw err;
      }
      return {
        send(data: Uint8Array | string) {
          if (!state.open || cancelled || invalidated) return;
          if (typeof data === 'string') {
            void call('asrDirect.wsSend', { socketId, kind: 'text', data }).catch(() => {});
          } else {
            void call('asrDirect.wsSend', { socketId, kind: 'binary', data: bytesToBase64(data) }).catch(() => {});
          }
        },
        close(code = 1000, reason = '') {
          if (!state.open) return;
          state.open = false;
          openSockets.delete(socketId);
          void call('asrDirect.wsClose', { socketId, code, reason }).catch(() => {});
        },
        isOpen: () => state.open && !cancelled && !invalidated,
      };
    };
  };

  const attachAndConnect = async (ticket: CachedDirectTicket, replayAll: boolean): Promise<void> => {
    connected = false;
    cleanupTransport();
    compiled.bindTransport(createConnector(ticket.allowedOrigins));
    const session = compiled.driver.createSession(ticket.ticket);
    driverSession = session;

    session.onPartial((text) => {
      if (cancelled || invalidated || !current()) return;
      if (typeof text === 'string' && text.length <= 65536) {
        lastPartial = text;
        input.partial(text);
      }
    });
    session.onFinal((text) => {
      if (cancelled || invalidated) return;
      settleFinal(typeof text === 'string' ? text.slice(0, 65536) : '');
    });
    session.onError((err, meta) => {
      if (cancelled || invalidated || finished) return;
      if (meta?.ticketExpired && !retriedTicket && !recoveringTicket) {
        retriedTicket = true;
        recoveringTicket = true;
        void (async () => {
          try {
            const refreshed = await fetchDirectTicket(call, expectedHost, provider, true);
            if (!refreshed || cancelled || invalidated || !current()) {
              failSession(err);
              return;
            }
            activeTicket = refreshed;
            if (refreshed.driverHash !== compiled.hash) {
              const nextCompiled = await ensureCompiledDriver(
                call,
                expectedHost,
                provider,
                refreshed.driverHash,
                refreshed.audioFormat,
              );
              if (!nextCompiled) {
                failSession(err);
                return;
              }
              compiled = nextCompiled;
            }
            await attachAndConnect(refreshed, true);
            if (committed && !cancelled && !invalidated) {
              driverSession?.commit();
            }
          } catch (retryErr) {
            failSession(retryErr instanceof Error ? retryErr : new Error(String(retryErr)));
          } finally {
            recoveringTicket = false;
          }
        })();
        return;
      }
      failSession(err instanceof Error ? err : new Error(String(err)));
    });

    await session.connect();
    if (cancelled || invalidated || driverSession !== session) return;
    connected = true;
    const toFlush = replayAll ? recordedChunks.slice() : pendingChunks.splice(0, pendingChunks.length);
    pendingChunks = [];
    for (const chunk of toFlush) {
      if (cancelled || invalidated || driverSession !== session) break;
      session.pushAudio(chunk);
    }
  };

  const pushChunk = (bytes: Uint8Array) => {
    if (bytes.length === 0 || cancelled || invalidated) return;
    if (recordedBytes + bytes.length <= MAX_BUFFERED_AUDIO_BYTES) {
      recordedChunks.push(bytes);
      recordedBytes += bytes.length;
    }
    if (connected && driverSession && !recoveringTicket) {
      driverSession.pushAudio(bytes);
    } else {
      pendingChunks.push(bytes);
    }
  };

  unsubscribers.push(
    on('asrDirect.wsMessage', (raw) => {
      if (!isRecord(raw) || typeof raw.socketId !== 'string') return;
      const state = openSockets.get(raw.socketId);
      if (!state || !state.open) return;
      if (raw.kind === 'binary' && typeof raw.data === 'string') {
        state.events.onMessage?.(base64ToBytes(raw.data));
      } else if (typeof raw.data === 'string') {
        state.events.onMessage?.(raw.data);
      }
    }),
    on('asrDirect.wsClose', (raw) => {
      if (!isRecord(raw) || typeof raw.socketId !== 'string') return;
      const state = openSockets.get(raw.socketId);
      if (!state) return;
      state.open = false;
      openSockets.delete(raw.socketId);
      state.events.onClose?.(
        typeof raw.code === 'number' ? raw.code : 1000,
        typeof raw.reason === 'string' ? raw.reason : '',
      );
    }),
    on('asrDirect.wsError', (raw) => {
      if (!isRecord(raw) || typeof raw.socketId !== 'string') return;
      const state = openSockets.get(raw.socketId);
      if (!state) return;
      state.open = false;
      openSockets.delete(raw.socketId);
      state.events.onError?.(new Error(typeof raw.message === 'string' ? raw.message : 'asr_direct_ws_error'));
    }),
    on('asrDirect.audio', (raw) => {
      if (!isRecord(raw) || raw.captureId !== captureId) return;
      if (cancelled || invalidated || !current()) return;
      if (typeof raw.level === 'number' && raw.level >= 0 && raw.level <= 1) {
        input.level?.(raw.level);
      }
      if (typeof raw.data === 'string' && raw.data.length > 0) {
        pushChunk(base64ToBytes(raw.data));
      }
    }),
    on('asrDirect.invalidated', (raw) => {
      if (isRecord(raw) && typeof raw.captureId === 'string' && raw.captureId !== captureId) return;
      if (cancelled || invalidated) return;
      invalidated = true;
      capturing = false;
      cleanupAll();
      failSession(new Error('asr_direct_invalidated'));
      input.invalidated?.();
    }),
  );

  // Start microphone capture AND upstream WebSocket connection in parallel!
  const captureStartPromise = call('asrDirect.captureStart', {
    captureId,
    format: activeTicket.audioFormat,
    maximumSeconds: caps.maximumSeconds,
  }).then(() => {
    capturing = true;
  });
  const connectPromise = attachAndConnect(activeTicket, false);

  try {
    await Promise.all([captureStartPromise, connectPromise]);
    if (cancelled || invalidated || !current()) throw new Error('voice-recognition-stale-start');
  } catch (err) {
    cancelled = true;
    if (capturing) {
      capturing = false;
      await call('asrDirect.captureCancel', { captureId }).catch(() => {});
    } else {
      void call('asrDirect.captureCancel', { captureId }).catch(() => {});
    }
    cleanupAll();
    throw err;
  }

  return {
    provider,
    async cancel() {
      if (cancelled) return;
      cancelled = true;
      const wasCapturing = capturing;
      capturing = false;
      cleanupAll();
      if (wasCapturing) {
        await call('asrDirect.captureCancel', { captureId }).catch(() => {});
      }
    },
    finish() {
      if (finishPromise) return finishPromise;
      finishPromise = (async () => {
        if (cancelled || invalidated || !current()) throw new Error('voice-recognition-stale-session');
        if (capturing) {
          capturing = false;
          const stopRes = await call('asrDirect.captureStop', { captureId }).catch(() => null);
          if (isRecord(stopRes) && typeof stopRes.tail === 'string' && stopRes.tail.length > 0) {
            pushChunk(base64ToBytes(stopRes.tail));
          }
        }
        if (cancelled || invalidated || !current()) throw new Error('voice-recognition-stale-result');

        committed = true;
        if (finalText !== null) {
          cleanupAll();
          return { text: finalText };
        }
        if (terminalError && !recoveringTicket) {
          cleanupAll();
          throw terminalError;
        }

        const waitFinal = new Promise<string>((resolve, reject) => {
          resolveFinal = resolve;
          rejectFinal = reject;
        });
        if (!recoveringTicket) {
          driverSession?.commit();
        }

        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const text = await Promise.race([
            waitFinal,
            new Promise<string>((resolve, reject) => {
              timer = setTimeout(() => {
                if (lastPartial.trim()) resolve(lastPartial);
                else reject(new Error('asr_direct_final_timeout'));
              }, FINAL_RESULT_TIMEOUT_MS);
            }),
          ]);
          if (cancelled || invalidated || !current()) throw new Error('voice-recognition-stale-result');
          return { text };
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          cleanupAll();
        }
      })();
      return finishPromise;
    },
  };
}
