import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Context, Effect, Layer } from 'effect';
import { GatewayConfig } from './config.ts';

export interface RelayKeyPair {
  readonly publicJwk: JsonWebKey;
  readonly privateJwk: JsonWebKey;
}

export interface RelayDerivedKeys {
  readonly clientToHost: Uint8Array;
  readonly hostToClient: Uint8Array;
}

export interface DecodedTunnelFrame {
  readonly frameType: number;
  readonly streamId: number;
  readonly hasMoreFragments: boolean;
  readonly payload: Uint8Array;
}

export interface FsFindEntry {
  readonly path: string;
  readonly name: string;
  readonly type: 'file' | 'directory';
  readonly size: number;
}

export interface FsSearchMatch {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly preview: string;
}

export interface FastStatResult {
  readonly exists: boolean;
  readonly isDirectory: boolean;
  readonly isFile: boolean;
  readonly size: number;
  readonly mtimeMs: number;
  readonly isBinary: boolean;
  readonly fingerprint?: string;
}

export interface FastGitStatus {
  readonly isGitRepository: boolean;
  readonly branch: string | null;
  readonly upstream: string | null;
  readonly ahead: number;
  readonly behind: number;
  readonly isClean: boolean;
  readonly staged: number;
  readonly unstaged: number;
  readonly untracked: number;
  readonly conflicted: number;
  readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>;
}

export interface FastGitDiffSummary {
  readonly files: ReadonlyArray<{
    readonly file: string;
    readonly status: string;
    readonly additions: number;
    readonly deletions: number;
  }>;
  readonly diffCount: number;
  readonly hasDiffs: boolean;
}

export interface FastGitWorktree {
  readonly path: string;
  readonly head: string;
  readonly branch: string | null;
  readonly bare: boolean;
  readonly detached: boolean;
}

export interface NativeEngineService {
  readonly mode: 'rust-ffi' | 'ts-fallback';
  readonly version: string;
  readonly generateRelayKeyPair: () => Effect.Effect<RelayKeyPair, Error>;
  readonly deriveRelayKeys: (
    ownPrivateJwk: JsonWebKey,
    peerPublicJwk: JsonWebKey,
    nonce: Uint8Array,
  ) => Effect.Effect<RelayDerivedKeys, Error>;
  readonly encryptRelayFrame: (
    key: Uint8Array,
    iv: Uint8Array,
    plaintext: Uint8Array,
  ) => Effect.Effect<Uint8Array, Error>;
  readonly decryptRelayFrame: (
    key: Uint8Array,
    frame: Uint8Array,
  ) => Effect.Effect<Uint8Array, Error>;
  readonly encodeTunnelFrame: (
    frameType: number,
    streamId: number,
    payload: Uint8Array,
    hasMoreFragments?: boolean,
  ) => Effect.Effect<Uint8Array, Error>;
  readonly decodeTunnelFrame: (frame: Uint8Array) => Effect.Effect<DecodedTunnelFrame, Error>;
  readonly fsFind: (input: {
    readonly root: string;
    readonly query?: string;
    readonly limit?: number;
    readonly type?: 'file' | 'directory' | 'all';
  }) => Effect.Effect<ReadonlyArray<FsFindEntry>, Error>;
  readonly fsSearchContent: (input: {
    readonly root: string;
    readonly query: string;
    readonly regex?: boolean;
    readonly caseSensitive?: boolean;
    readonly limit?: number;
  }) => Effect.Effect<ReadonlyArray<FsSearchMatch>, Error>;
  readonly fsStatFast: (targetPath: string, withFingerprint?: boolean) => Effect.Effect<FastStatResult, Error>;
  readonly gitStatusFast: (dir: string) => Effect.Effect<FastGitStatus, Error>;
  readonly gitDiffSummary: (dir: string, staged?: boolean) => Effect.Effect<FastGitDiffSummary, Error>;
  readonly gitWorktrees: (dir: string) => Effect.Effect<ReadonlyArray<FastGitWorktree>, Error>;
}

export class NativeEngine extends Context.Service<NativeEngine, NativeEngineService>()(
  '@yuriai/gateway/NativeEngine',
) {}

const ENCRYPTED_FRAME_VERSION = 1;
const ENCRYPTED_FRAME_IV_BYTES = 12;
const ENCRYPTED_FRAME_HEADER_BYTES = 13;
const MAX_PLAINTEXT_FRAME_BYTES = 64 * 1024;
const TUNNEL_FRAME_HEADER_BYTES = 5;
const TUNNEL_FRAGMENT_FLAG = 0x80;
const MAX_TUNNEL_PAYLOAD_BYTES = MAX_PLAINTEXT_FRAME_BYTES - TUNNEL_FRAME_HEADER_BYTES - 5;

function resolvePackagedNativeCandidates(filename: string): string[] {
  let here: string | null = null;
  try {
    here = path.dirname(fileURLToPath(import.meta.url));
  } catch {
    here = null;
  }
  const platformKey = `${process.platform}-${process.arch}`;
  const candidates: string[] = [];

  if (here) {
    // 1. Explicitly staged native/<platform>-<arch>/ (desktop/portable builds with YURI_STAGE_LOCAL_NATIVE=1)
    candidates.push(
      path.resolve(here, 'native', platformKey, filename),
      path.resolve(here, '../native', platformKey, filename),
      path.resolve(here, '../../native', platformKey, filename),
    );

    // 2. Monorepo workspace cargo target outputs
    candidates.push(
      path.resolve(here, '../../../gateway-native/target/release', filename),
      path.resolve(here, '../../../gateway-native/target/debug', filename),
    );
  }

  // 3. Platform-specific npm optionalDependency (@yuriai/gateway-native-<platform>-<arch>)
  try {
    const req = createRequire(import.meta.url);
    const pkgNames =
      process.platform === 'linux'
        ? [`@yuriai/gateway-native-${platformKey}-gnu`, `@yuriai/gateway-native-${platformKey}`]
        : [`@yuriai/gateway-native-${platformKey}`];
    for (const pkgName of pkgNames) {
      try {
        const pkgJson = req.resolve(`${pkgName}/package.json`);
        candidates.push(path.join(path.dirname(pkgJson), filename));
      } catch {
        // optional platform package not installed
      }
    }
  } catch {
    // ignore in non-file bundle contexts
  }
  return candidates;
}

function resolveCandidateLibraryPaths(explicitPath?: string): string[] {
  const ext = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  const prefix = process.platform === 'win32' ? '' : 'lib';
  const filename = `${prefix}yuri_gateway_native.${ext}`;
  const candidates: string[] = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env.YURI_GATEWAY_NATIVE_LIB) candidates.push(process.env.YURI_GATEWAY_NATIVE_LIB);
  candidates.push(...resolvePackagedNativeCandidates(filename));
  return candidates;
}

interface BunFfiBindings {
  version: string;
  symbols: Record<string, (...args: unknown[]) => unknown>;
  CString: new (ptr: unknown) => { toString(): string };
  toArrayBuffer: (ptr: unknown, offset: number, len: number) => ArrayBuffer;
  ptr: (buf: Uint8Array) => unknown;
}

async function tryLoadRustFfi(explicitPath?: string): Promise<BunFfiBindings | null> {
  if (typeof (globalThis as Record<string, unknown>).Bun === 'undefined') return null;
  const libPath = resolveCandidateLibraryPaths(explicitPath).find((p) => fs.existsSync(p));
  if (!libPath) return null;

  try {
    const ffiModName = 'bun:ffi';
    const ffi = (await import(/* @vite-ignore */ ffiModName)) as {
      dlopen: (p: string, def: Record<string, unknown>) => { symbols: Record<string, (...a: unknown[]) => unknown> };
      CString: new (ptr: unknown) => { toString(): string };
      toArrayBuffer: (ptr: unknown, offset: number, len: number) => ArrayBuffer;
      ptr: (buf: Uint8Array) => unknown;
    };

    const lib = ffi.dlopen(libPath, {
      yuri_native_version: { args: [], returns: 'ptr' },
      yuri_native_free_string: { args: ['ptr'], returns: 'void' },
      yuri_native_free_bytes: { args: ['ptr', 'usize'], returns: 'void' },
      yuri_relay_generate_keypair: { args: [], returns: 'ptr' },
      yuri_relay_derive_keys: { args: ['cstring', 'cstring', 'cstring'], returns: 'ptr' },
      yuri_relay_encrypt_frame: { args: ['ptr', 'usize', 'ptr', 'usize', 'ptr', 'usize', 'ptr'], returns: 'ptr' },
      yuri_relay_decrypt_frame: { args: ['ptr', 'usize', 'ptr', 'usize', 'ptr'], returns: 'ptr' },
      yuri_tunnel_encode_frame: { args: ['u8', 'u32', 'u8', 'ptr', 'usize', 'ptr'], returns: 'ptr' },
      yuri_tunnel_decode_frame: { args: ['ptr', 'usize'], returns: 'ptr' },
      yuri_fs_find: { args: ['cstring'], returns: 'ptr' },
      yuri_fs_search_content: { args: ['cstring'], returns: 'ptr' },
      yuri_fs_stat_fast: { args: ['cstring'], returns: 'ptr' },
      yuri_git_status_fast: { args: ['cstring'], returns: 'ptr' },
      yuri_git_diff_summary: { args: ['cstring', 'u8'], returns: 'ptr' },
      yuri_git_worktrees: { args: ['cstring'], returns: 'ptr' },
    });

    const vPtr = lib.symbols.yuri_native_version();
    if (!vPtr) return null;
    const version = new ffi.CString(vPtr).toString();
    lib.symbols.yuri_native_free_string(vPtr);
    return {
      version,
      symbols: lib.symbols,
      CString: ffi.CString,
      toArrayBuffer: ffi.toArrayBuffer,
      ptr: ffi.ptr,
    };
  } catch {
    return null;
  }
}

function readCStringAndFree(ffi: BunFfiBindings, p: unknown): string {
  if (!p) throw new Error('Rust FFI returned null pointer');
  try {
    return new ffi.CString(p).toString();
  } finally {
    ffi.symbols.yuri_native_free_string(p);
  }
}

function toCStringBuf(str: string): Uint8Array {
  return Buffer.from(`${str}\0`, 'utf8');
}

function readBytesAndFree(ffi: BunFfiBindings, p: unknown, len: number): Uint8Array {
  if (!p) throw new Error('Rust FFI returned null byte pointer');
  try {
    if (len === 0) return new Uint8Array(0);
    const ab = ffi.toArrayBuffer(p, 0, len);
    return new Uint8Array(ab.slice(0));
  } finally {
    ffi.symbols.yuri_native_free_bytes(p, len);
  }
}

function isBinaryBuffer(buf: Uint8Array): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  let nonPrintable = 0;
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i]!;
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32)) nonPrintable++;
  }
  return sample.length > 0 && nonPrintable / sample.length > 0.1;
}

function isUnreadableGlobalGitConfigStderr(stderr: string): boolean {
  return (
    /unable to access ['"].+['"]:\s*(?:Operation not permitted|Permission denied)/i.test(stderr) &&
    /(?:unknown error occurred while reading the configuration files|unable to read config file)/i.test(stderr)
  );
}

function runGitSync(dir: string, args: string[]): string {
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  const exec = (env: NodeJS.ProcessEnv) =>
    spawnSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env });
  let res = exec(baseEnv);
  if (res.status !== 0 && baseEnv.GIT_CONFIG_GLOBAL !== os.devNull && isUnreadableGlobalGitConfigStderr(res.stderr ?? '')) {
    res = exec({ ...baseEnv, GIT_CONFIG_GLOBAL: os.devNull });
  }
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error((res.stderr ?? '').trim() || `git ${args[0] ?? ''} failed`);
  return res.stdout ?? '';
}

export function createTsFallbackEngine(): NativeEngineService {
  const subtle = globalThis.crypto.subtle;
  const SKIP_DIRS = new Set(['.git', 'node_modules', 'target', 'dist', '.DS_Store']);

  return {
    mode: 'ts-fallback',
    version: 'ts-fallback-0.5.0',
    generateRelayKeyPair: () =>
      Effect.tryPromise({
        try: async () => {
          const kp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
          const pub = await subtle.exportKey('jwk', kp.publicKey);
          const priv = await subtle.exportKey('jwk', kp.privateKey);
          return {
            publicJwk: { kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y },
            privateJwk: { kty: priv.kty, crv: priv.crv, x: priv.x, y: priv.y, d: priv.d },
          };
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    deriveRelayKeys: (ownPrivateJwk, peerPublicJwk, nonce) =>
      Effect.tryPromise({
        try: async () => {
          if (nonce.length !== 16) throw new Error('invalid handshake nonce length');
          const priv = await subtle.importKey('jwk', ownPrivateJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, [
            'deriveBits',
          ]);
          const pub = await subtle.importKey(
            'jwk',
            { kty: peerPublicJwk.kty, crv: peerPublicJwk.crv, x: peerPublicJwk.x, y: peerPublicJwk.y, ext: true },
            { name: 'ECDH', namedCurve: 'P-256' },
            true,
            [],
          );
          const shared = await subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256);
          const hkdfKey = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
          const material = new Uint8Array(
            await subtle.deriveBits(
              {
                name: 'HKDF',
                hash: 'SHA-256',
                salt: new Uint8Array(nonce),
                info: new TextEncoder().encode('yuri-relay-v1'),
              },
              hkdfKey,
              64 * 8,
            ),
          );
          return {
            clientToHost: material.slice(0, 32),
            hostToClient: material.slice(32, 64),
          };
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    encryptRelayFrame: (key, iv, plaintext) =>
      Effect.tryPromise({
        try: async () => {
          if (plaintext.length > MAX_PLAINTEXT_FRAME_BYTES) throw new Error('plaintext frame exceeds maximum size');
          if (iv.length !== ENCRYPTED_FRAME_IV_BYTES) throw new Error('invalid IV length');
          const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
          const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
          const tag = cipher.getAuthTag();
          const out = new Uint8Array(ENCRYPTED_FRAME_HEADER_BYTES + enc.length + tag.length);
          out[0] = ENCRYPTED_FRAME_VERSION;
          out.set(iv, 1);
          out.set(enc, ENCRYPTED_FRAME_HEADER_BYTES);
          out.set(tag, ENCRYPTED_FRAME_HEADER_BYTES + enc.length);
          return out;
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    decryptRelayFrame: (key, frame) =>
      Effect.tryPromise({
        try: async () => {
          if (frame.length < ENCRYPTED_FRAME_HEADER_BYTES + 16) throw new Error('encrypted frame too short');
          if (frame[0] !== ENCRYPTED_FRAME_VERSION) throw new Error('unsupported encrypted frame version');
          const iv = frame.subarray(1, ENCRYPTED_FRAME_HEADER_BYTES);
          const body = frame.subarray(ENCRYPTED_FRAME_HEADER_BYTES, frame.length - 16);
          const tag = frame.subarray(frame.length - 16);
          const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
          decipher.setAuthTag(tag);
          return new Uint8Array(Buffer.concat([decipher.update(body), decipher.final()]));
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    encodeTunnelFrame: (frameType, streamId, payload, hasMoreFragments = false) =>
      Effect.try({
        try: () => {
          if (payload.length > MAX_TUNNEL_PAYLOAD_BYTES) throw new Error('tunnel payload exceeds maximum size');
          const out = new Uint8Array(TUNNEL_FRAME_HEADER_BYTES + payload.length);
          out[0] = hasMoreFragments ? frameType | TUNNEL_FRAGMENT_FLAG : frameType;
          out[1] = (streamId >>> 24) & 0xff;
          out[2] = (streamId >>> 16) & 0xff;
          out[3] = (streamId >>> 8) & 0xff;
          out[4] = streamId & 0xff;
          out.set(payload, TUNNEL_FRAME_HEADER_BYTES);
          return out;
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    decodeTunnelFrame: (frame) =>
      Effect.try({
        try: () => {
          if (frame.length < TUNNEL_FRAME_HEADER_BYTES) throw new Error('tunnel frame too short');
          const rawType = frame[0]!;
          const hasMoreFragments = (rawType & TUNNEL_FRAGMENT_FLAG) !== 0;
          const frameType = rawType & ~TUNNEL_FRAGMENT_FLAG;
          if (frameType < 1 || frameType > 12) throw new Error(`unknown tunnel frame type ${frameType}`);
          const streamId = ((frame[1]! << 24) | (frame[2]! << 16) | (frame[3]! << 8) | frame[4]!) >>> 0;
          return {
            frameType,
            streamId,
            hasMoreFragments,
            payload: frame.subarray(TUNNEL_FRAME_HEADER_BYTES),
          };
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    fsFind: ({ root, query = '', limit = 100, type = 'all' }) =>
      Effect.try({
        try: () => {
          const candidates: Array<{ score: number; entry: FsFindEntry }> = [];
          const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
          const matchAll = terms.length === 0;
          const maxScan = 50_000;
          let scanned = 0;
          const stack = [root];
          while (stack.length > 0) {
            if (matchAll ? candidates.length >= limit : scanned >= maxScan) break;
            const current = stack.pop()!;
            let entries: fs.Dirent[];
            try {
              entries = fs.readdirSync(current, { withFileTypes: true });
            } catch {
              continue;
            }
            for (const ent of entries) {
              if (SKIP_DIRS.has(ent.name)) continue;
              const full = path.join(current, ent.name);
              const rel = path.relative(root, full).replace(/\\/g, '/');
              const kind = ent.isDirectory() ? 'directory' : 'file';
              if (ent.isDirectory()) stack.push(full);
              if (type !== 'all' && kind !== type) continue;
              if (matchAll) {
                if (candidates.length >= limit) break;
              } else {
                scanned += 1;
                if (scanned > maxScan) break;
              }
              const nameLower = ent.name.toLowerCase();
              const relLower = rel.toLowerCase();
              let score = 0;
              if (!matchAll) {
                let matched = true;
                for (const term of terms) {
                  if (nameLower === term) score += 260;
                  else if (nameLower.startsWith(term)) score += 220;
                  else if (nameLower.includes(term)) score += 180;
                  else if (relLower.includes(term)) score += 80;
                  else {
                    matched = false;
                    break;
                  }
                }
                if (!matched) continue;
              }
              let size = 0;
              if (kind === 'file') {
                try {
                  size = fs.statSync(full).size;
                } catch {
                  size = 0;
                }
              }
              candidates.push({ score, entry: { path: rel, name: ent.name, type: kind, size } });
            }
          }
          if (!matchAll) {
            candidates.sort((a, b) => b.score - a.score || a.entry.path.length - b.entry.path.length || a.entry.path.localeCompare(b.entry.path));
          }
          return candidates.slice(0, limit).map((item) => item.entry);
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    fsSearchContent: ({ root, query, regex = false, caseSensitive = false, limit = 100 }) =>
      Effect.try({
        try: () => {
          const matches: FsSearchMatch[] = [];
          if (!query) return matches;
          const re = regex ? new RegExp(query, caseSensitive ? '' : 'i') : null;
          const needle = caseSensitive ? query : query.toLowerCase();
          const stack = [root];
          while (stack.length > 0 && matches.length < limit) {
            const current = stack.pop()!;
            let entries: fs.Dirent[];
            try {
              entries = fs.readdirSync(current, { withFileTypes: true });
            } catch {
              continue;
            }
            for (const ent of entries) {
              if (SKIP_DIRS.has(ent.name)) continue;
              const full = path.join(current, ent.name);
              if (ent.isDirectory()) {
                stack.push(full);
                continue;
              }
              let buf: Buffer;
              try {
                const st = fs.statSync(full);
                if (st.size > 2 * 1024 * 1024) continue;
                buf = fs.readFileSync(full);
              } catch {
                continue;
              }
              if (isBinaryBuffer(buf)) continue;
              const lines = buf.toString('utf8').split('\n');
              for (let i = 0; i < lines.length && matches.length < limit; i++) {
                const line = lines[i]!;
                let col = -1;
                if (re) {
                  const m = re.exec(line);
                  if (m) col = m.index;
                } else {
                  col = (caseSensitive ? line : line.toLowerCase()).indexOf(needle);
                }
                if (col >= 0) {
                  matches.push({
                    path: path.relative(root, full),
                    line: i + 1,
                    column: col + 1,
                    preview: line.slice(0, 240),
                  });
                }
              }
            }
          }
          return matches;
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    fsStatFast: (targetPath, withFingerprint = false) =>
      Effect.try({
        try: () => {
          if (!fs.existsSync(targetPath)) {
            return { exists: false, isDirectory: false, isFile: false, size: 0, mtimeMs: 0, isBinary: false };
          }
          const st = fs.statSync(targetPath);
          if (st.isDirectory()) {
            return { exists: true, isDirectory: true, isFile: false, size: 0, mtimeMs: st.mtimeMs, isBinary: false };
          }
          const fd = fs.openSync(targetPath, 'r');
          try {
            const head = Buffer.alloc(Math.min(8192, st.size));
            if (head.length > 0) fs.readSync(fd, head, 0, head.length, 0);
            const binary = isBinaryBuffer(head);
            let fingerprint: string | undefined;
            if (withFingerprint) {
              const hash = crypto.createHash('sha256');
              const chunk = Buffer.alloc(Math.min(256 * 1024, Math.max(1, st.size)));
              let offset = 0;
              while (offset < st.size) {
                const read = fs.readSync(fd, chunk, 0, chunk.length, offset);
                if (read <= 0) break;
                hash.update(chunk.subarray(0, read));
                offset += read;
              }
              fingerprint = hash.digest('hex');
            }
            return {
              exists: true,
              isDirectory: false,
              isFile: true,
              size: st.size,
              mtimeMs: st.mtimeMs,
              isBinary: binary,
              fingerprint,
            };
          } finally {
            fs.closeSync(fd);
          }
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    gitStatusFast: (dir) =>
      Effect.try({
        try: () => {
          const out = runGitSync(dir, ['status', '--porcelain=v2', '--branch']);
          let branch: string | null = null;
          let upstream: string | null = null;
          let ahead = 0;
          let behind = 0;
          let staged = 0;
          let unstaged = 0;
          let untracked = 0;
          let conflicted = 0;
          const files: Array<{ path: string; status: string }> = [];
          for (const line of out.split('\n')) {
            if (!line) continue;
            if (line.startsWith('# branch.head ')) branch = line.slice(14).trim();
            else if (line.startsWith('# branch.upstream ')) upstream = line.slice(18).trim();
            else if (line.startsWith('# branch.ab ')) {
              const m = line.match(/\+(\d+)\s+-(\d+)/);
              if (m) {
                ahead = Number(m[1]);
                behind = Number(m[2]);
              }
            } else if (line.startsWith('? ')) {
              untracked++;
              files.push({ path: line.slice(2), status: '??' });
            } else if (line.startsWith('u ')) {
              conflicted++;
              files.push({ path: line.split(' ').slice(10).join(' '), status: 'UU' });
            } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
              const parts = line.split(' ');
              const xy = parts[1] || '..';
              if (xy[0] && xy[0] !== '.') staged++;
              if (xy[1] && xy[1] !== '.') unstaged++;
              const filePath = line.startsWith('2 ')
                ? parts.slice(9).join(' ').split('\t')[0] || ''
                : parts.slice(8).join(' ');
              files.push({ path: filePath, status: xy });
            }
          }
          return {
            isGitRepository: true,
            branch,
            upstream,
            ahead,
            behind,
            isClean: files.length === 0,
            staged,
            unstaged,
            untracked,
            conflicted,
            files,
          };
        },
        catch: () => new Error('not_a_git_repository'),
      }).pipe(
        Effect.catch(() =>
          Effect.succeed({
            isGitRepository: false,
            branch: null,
            upstream: null,
            ahead: 0,
            behind: 0,
            isClean: true,
            staged: 0,
            unstaged: 0,
            untracked: 0,
            conflicted: 0,
            files: [],
          }),
        ),
      ),
    gitDiffSummary: (dir, staged = false) =>
      Effect.try({
        try: () => {
          const args = staged ? ['diff', '--cached', '--numstat'] : ['diff', '--numstat'];
          const out = runGitSync(dir, args);
          const files: Array<{ file: string; status: string; additions: number; deletions: number }> = [];
          for (const line of out.split('\n')) {
            if (!line.trim()) continue;
            const [add, del, ...rest] = line.split('\t');
            const file = rest.join('\t');
            if (!file) continue;
            files.push({
              file,
              status: 'modified',
              additions: add === '-' ? 0 : Number(add || 0),
              deletions: del === '-' ? 0 : Number(del || 0),
            });
          }
          return { files, diffCount: files.length, hasDiffs: files.length > 0 };
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    gitWorktrees: (dir) =>
      Effect.try({
        try: () => {
          const out = runGitSync(dir, ['worktree', 'list', '--porcelain']);
          const result: FastGitWorktree[] = [];
          let current: { path: string; head: string; branch: string | null; bare: boolean; detached: boolean } | null = null;
          for (const line of out.split('\n')) {
            if (line.startsWith('worktree ')) {
              if (current) result.push(current);
              current = { path: line.slice(9).trim(), head: '', branch: null, bare: false, detached: false };
            } else if (current) {
              if (line.startsWith('HEAD ')) current.head = line.slice(5).trim();
              else if (line.startsWith('branch ')) current.branch = line.slice(7).replace(/^refs\/heads\//, '').trim();
              else if (line === 'bare') current.bare = true;
              else if (line === 'detached') current.detached = true;
            }
          }
          if (current) result.push(current);
          return result;
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
  };
}

function resolveCandidateSidecarPaths(): string[] {
  const binName = process.platform === 'win32' ? 'yuri-gateway-native.exe' : 'yuri-gateway-native';
  const candidates: string[] = [];
  if (process.env.YURI_GATEWAY_NATIVE_BIN) candidates.push(process.env.YURI_GATEWAY_NATIVE_BIN);
  candidates.push(...resolvePackagedNativeCandidates(binName));
  return candidates;
}

class RustNdjsonSidecar {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private closed = false;
  private readonly binPath: string;

  constructor(binPath: string) {
    this.binPath = binPath;
  }

  private ensureRunning(): ChildProcess {
    if (this.closed) throw new Error('Rust sidecar closed');
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    const child = spawn(this.binPath, ['--ndjson'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    child.unref?.();
    const rl = readline.createInterface({ input: child.stdout! });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
        const id = typeof msg.id === 'number' ? msg.id : -1;
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'Rust sidecar error'));
        else entry.resolve(msg.result);
      } catch {
        // Ignore malformed line
      }
    });
    const failAll = (reason: string) => {
      for (const [, p] of this.pending) p.reject(new Error(reason));
      this.pending.clear();
      if (this.child === child) this.child = null;
    };
    child.stdin?.on('error', (err) => failAll(`Rust sidecar stdin error: ${err.message}`));
    child.on('exit', () => failAll('Rust sidecar exited'));
    child.on('error', (err) => failAll(err.message));
    this.child = child;
    return child;
  }

  call<T>(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = this.ensureRunning();
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`Rust sidecar timeout for ${method}`));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        child.stdin!.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (err) {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          entry.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  close() {
    this.closed = true;
    if (this.child) {
      try {
        this.child.stdin?.end();
        this.child.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.child = null;
    }
    for (const [, p] of this.pending) p.reject(new Error('Rust sidecar closed'));
    this.pending.clear();
  }
}

const ZERO_LEN_SENTINEL = new Uint8Array(1);

function safePtr(ffi: BunFfiBindings, buf: Uint8Array): unknown {
  return ffi.ptr(buf.length > 0 ? buf : ZERO_LEN_SENTINEL);
}

function encodeTunnelFrameZeroCopy(
  frameType: number,
  streamId: number,
  payload: Uint8Array,
  hasMoreFragments = false,
): Uint8Array {
  if (!Number.isInteger(streamId) || streamId < 0 || streamId > 0xffffffff) {
    throw new Error('invalid stream id');
  }
  if (payload.length > MAX_TUNNEL_PAYLOAD_BYTES) {
    throw new Error('tunnel payload exceeds maximum size');
  }
  const out = new Uint8Array(TUNNEL_FRAME_HEADER_BYTES + payload.length);
  out[0] = hasMoreFragments ? frameType | TUNNEL_FRAGMENT_FLAG : frameType;
  out[1] = (streamId >>> 24) & 0xff;
  out[2] = (streamId >>> 16) & 0xff;
  out[3] = (streamId >>> 8) & 0xff;
  out[4] = streamId & 0xff;
  out.set(payload, TUNNEL_FRAME_HEADER_BYTES);
  return out;
}

function decodeTunnelFrameZeroCopy(frame: Uint8Array): DecodedTunnelFrame {
  if (frame.length < TUNNEL_FRAME_HEADER_BYTES) {
    throw new Error('tunnel frame too short');
  }
  const rawType = frame[0]!;
  const hasMoreFragments = (rawType & TUNNEL_FRAGMENT_FLAG) !== 0;
  const frameType = rawType & ~TUNNEL_FRAGMENT_FLAG;
  if (frameType < 1 || frameType > 12) {
    throw new Error(`unknown tunnel frame type ${frameType}`);
  }
  const streamId = ((frame[1]! << 24) | (frame[2]! << 16) | (frame[3]! << 8) | frame[4]!) >>> 0;
  return {
    frameType,
    streamId,
    hasMoreFragments,
    payload: frame.subarray(TUNNEL_FRAME_HEADER_BYTES),
  };
}

function createRustFfiEngine(ffi: BunFfiBindings, sidecar: RustNdjsonSidecar | null): NativeEngineService {
  const mapFsFind = (parsed: {
    files?: Array<{ name: string; path: string; relativePath: string; type: 'file' | 'directory' }>;
    entries?: FsFindEntry[];
    error?: string;
  }): FsFindEntry[] => {
    if (parsed.error) throw new Error(parsed.error);
    if (parsed.entries) return parsed.entries;
    return (parsed.files ?? []).map((f) => ({
      path: f.relativePath || f.path,
      name: f.name,
      type: f.type,
      size: 0,
    }));
  };

  const mapFsSearch = (parsed: {
    matches?: Array<{
      path: string;
      relativePath?: string;
      line: number;
      column: number;
      text?: string;
      preview?: string;
    }>;
    error?: string;
  }): FsSearchMatch[] => {
    if (parsed.error) throw new Error(parsed.error);
    return (parsed.matches ?? []).map((m) => ({
      path: m.relativePath ?? m.path,
      line: m.line,
      column: m.column,
      preview: m.preview ?? m.text ?? '',
    }));
  };

  const mapStat = (parsed: {
    type?: string;
    size?: number;
    mtimeMs?: number;
    isBinary?: boolean;
    fingerprint?: { sha256?: string } | string | null;
    error?: string;
  }): FastStatResult => {
    if (parsed.error) {
      if (parsed.error.includes('No such file') || parsed.error.includes('os error 2')) {
        return { exists: false, isDirectory: false, isFile: false, size: 0, mtimeMs: 0, isBinary: false };
      }
      throw new Error(parsed.error);
    }
    const fp =
      typeof parsed.fingerprint === 'string'
        ? parsed.fingerprint
        : parsed.fingerprint && typeof parsed.fingerprint === 'object'
          ? parsed.fingerprint.sha256
          : undefined;
    return {
      exists: true,
      isDirectory: parsed.type === 'directory',
      isFile: parsed.type === 'file',
      size: Number(parsed.size ?? 0),
      mtimeMs: Number(parsed.mtimeMs ?? 0),
      isBinary: Boolean(parsed.isBinary),
      fingerprint: fp,
    };
  };

  const isNonGitDirectoryError = (message: string) =>
    message.includes('not a git repository') ||
    (message.includes('cannot change to') &&
      (message.includes('No such file or directory') || message.includes('cannot find the path') || message.includes('Not a directory')));

  const mapGitStatus = (parsed: {
    branch?: string | null;
    upstream?: string | null;
    ahead?: number;
    behind?: number;
    isClean?: boolean;
    staged?: Array<{ path: string; status: string }>;
    unstaged?: Array<{ path: string; status: string }>;
    untracked?: string[];
    conflicted?: Array<{ path: string; status: string }>;
    error?: string;
  }): FastGitStatus => {
    if (parsed.error) {
      if (isNonGitDirectoryError(parsed.error)) {
        return {
          isGitRepository: false,
          branch: null,
          upstream: null,
          ahead: 0,
          behind: 0,
          isClean: true,
          staged: 0,
          unstaged: 0,
          untracked: 0,
          conflicted: 0,
          files: [],
        };
      }
      throw new Error(parsed.error);
    }
    const stagedArr = parsed.staged ?? [];
    const unstagedArr = parsed.unstaged ?? [];
    const untrackedArr = parsed.untracked ?? [];
    const conflictedArr = parsed.conflicted ?? [];
    const fileMap = new Map<string, string>();
    for (const e of stagedArr) fileMap.set(e.path, e.status);
    for (const e of unstagedArr) fileMap.set(e.path, (fileMap.get(e.path) ?? '.') + e.status);
    for (const f of untrackedArr) fileMap.set(f, '??');
    for (const e of conflictedArr) fileMap.set(e.path, e.status);
    return {
      isGitRepository: true,
      branch: parsed.branch ?? null,
      upstream: parsed.upstream ?? null,
      ahead: Number(parsed.ahead ?? 0),
      behind: Number(parsed.behind ?? 0),
      isClean: Boolean(parsed.isClean),
      staged: stagedArr.length,
      unstaged: unstagedArr.length,
      untracked: untrackedArr.length,
      conflicted: conflictedArr.length,
      files: [...fileMap.entries()].map(([filePath, status]) => ({ path: filePath, status })),
    };
  };

  return {
    mode: 'rust-ffi',
    version: ffi.version,
    generateRelayKeyPair: () =>
      Effect.try({
        try: () => {
          const jsonStr = readCStringAndFree(ffi, ffi.symbols.yuri_relay_generate_keypair());
          const parsed = JSON.parse(jsonStr) as { publicJwk: JsonWebKey; privateJwk: JsonWebKey; error?: string };
          if (parsed.error) throw new Error(parsed.error);
          return { publicJwk: parsed.publicJwk, privateJwk: parsed.privateJwk };
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    deriveRelayKeys: (ownPrivateJwk, peerPublicJwk, nonce) =>
      Effect.try({
        try: () => {
          const nonceB64 = Buffer.from(nonce).toString('base64');
          const p = ffi.symbols.yuri_relay_derive_keys(
            toCStringBuf(JSON.stringify(ownPrivateJwk)),
            toCStringBuf(JSON.stringify(peerPublicJwk)),
            toCStringBuf(nonceB64),
          );
          const parsed = JSON.parse(readCStringAndFree(ffi, p)) as {
            clientToHostB64?: string;
            hostToClientB64?: string;
            error?: string;
          };
          if (parsed.error || !parsed.clientToHostB64 || !parsed.hostToClientB64) {
            throw new Error(parsed.error || 'Rust derive_keys failed');
          }
          return {
            clientToHost: new Uint8Array(Buffer.from(parsed.clientToHostB64, 'base64')),
            hostToClient: new Uint8Array(Buffer.from(parsed.hostToClientB64, 'base64')),
          };
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    encryptRelayFrame: (key, iv, plaintext) =>
      Effect.try({
        try: () => {
          const outLenBuf = new BigUint64Array(1);
          const outPtr = ffi.symbols.yuri_relay_encrypt_frame(
            safePtr(ffi, key),
            key.length,
            safePtr(ffi, iv),
            iv.length,
            safePtr(ffi, plaintext),
            plaintext.length,
            ffi.ptr(new Uint8Array(outLenBuf.buffer)),
          );
          if (!outPtr) throw new Error('Rust encrypt_frame failed');
          return readBytesAndFree(ffi, outPtr, Number(outLenBuf[0]));
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    decryptRelayFrame: (key, frame) =>
      Effect.try({
        try: () => {
          const outLenBuf = new BigUint64Array(1);
          const outPtr = ffi.symbols.yuri_relay_decrypt_frame(
            safePtr(ffi, key),
            key.length,
            safePtr(ffi, frame),
            frame.length,
            ffi.ptr(new Uint8Array(outLenBuf.buffer)),
          );
          if (!outPtr) throw new Error('Rust decrypt_frame failed');
          return readBytesAndFree(ffi, outPtr, Number(outLenBuf[0]));
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    // Zero-copy 5-byte binary header framing avoids FFI JSON+base64 roundtrip overhead (3.4M+ ops/s)
    encodeTunnelFrame: (frameType, streamId, payload, hasMoreFragments = false) =>
      Effect.try({
        try: () => encodeTunnelFrameZeroCopy(frameType, streamId, payload, hasMoreFragments),
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    decodeTunnelFrame: (frame) =>
      Effect.try({
        try: () => decodeTunnelFrameZeroCopy(frame),
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    // FS and Git operations run asynchronously off the main JS event loop via persistent Rust NDJSON sidecar
    fsFind: (input) =>
      Effect.tryPromise({
        try: async () => {
          const payload = {
            root: input.root,
            query: input.query ?? '',
            limit: input.limit ?? 100,
            type: input.type ?? 'all',
          };
          if (sidecar) {
            return mapFsFind(await sidecar.call('fs-find', payload));
          }
          const p = ffi.symbols.yuri_fs_find(toCStringBuf(JSON.stringify(payload)));
          return mapFsFind(JSON.parse(readCStringAndFree(ffi, p)));
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    fsSearchContent: (input) =>
      Effect.tryPromise({
        try: async () => {
          const payload = {
            root: input.root,
            query: input.query,
            regex: input.regex ?? false,
            caseSensitive: input.caseSensitive ?? false,
            maxMatches: input.limit ?? 100,
          };
          if (sidecar) {
            return mapFsSearch(await sidecar.call('fs-search', payload));
          }
          const p = ffi.symbols.yuri_fs_search_content(toCStringBuf(JSON.stringify(payload)));
          return mapFsSearch(JSON.parse(readCStringAndFree(ffi, p)));
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    fsStatFast: (targetPath) =>
      Effect.tryPromise({
        try: async () => {
          if (sidecar) {
            try {
              return mapStat(await sidecar.call('fs-stat', { path: targetPath }));
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (msg.includes('No such file') || msg.includes('os error 2')) {
                return { exists: false, isDirectory: false, isFile: false, size: 0, mtimeMs: 0, isBinary: false };
              }
              throw err;
            }
          }
          const p = ffi.symbols.yuri_fs_stat_fast(toCStringBuf(targetPath));
          return mapStat(JSON.parse(readCStringAndFree(ffi, p)));
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    gitStatusFast: (dir) =>
      Effect.tryPromise({
        try: async () => {
          if (sidecar) {
            try {
              return mapGitStatus(await sidecar.call('git-status', { dir }));
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (isNonGitDirectoryError(msg)) {
                return mapGitStatus({ error: msg });
              }
              throw err;
            }
          }
          const p = ffi.symbols.yuri_git_status_fast(toCStringBuf(dir));
          return mapGitStatus(JSON.parse(readCStringAndFree(ffi, p)));
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    gitDiffSummary: (dir, staged = false) =>
      Effect.tryPromise({
        try: async () => {
          const parsed = sidecar
            ? ((await sidecar.call('git-diff-summary', { dir, staged })) as {
                diffs?: Array<{ file: string; status: string; additions: number; deletions: number }>;
                files?: Array<{ file: string; status: string; additions: number; deletions: number }>;
                diffCount?: number;
                hasDiffs?: boolean;
                error?: string;
              })
            : (JSON.parse(readCStringAndFree(ffi, ffi.symbols.yuri_git_diff_summary(toCStringBuf(dir), staged ? 1 : 0))) as {
                diffs?: Array<{ file: string; status: string; additions: number; deletions: number }>;
                files?: Array<{ file: string; status: string; additions: number; deletions: number }>;
                diffCount?: number;
                hasDiffs?: boolean;
                error?: string;
              });
          if (parsed.error) throw new Error(parsed.error);
          const files = parsed.diffs ?? parsed.files ?? [];
          return {
            files,
            diffCount: Number(parsed.diffCount ?? files.length),
            hasDiffs: Boolean(parsed.hasDiffs ?? files.length > 0),
          };
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    gitWorktrees: (dir) =>
      Effect.tryPromise({
        try: async () => {
          const parsed = sidecar
            ? ((await sidecar.call('git-worktrees', { dir })) as {
                worktrees?: Array<{
                  path: string;
                  head?: string | null;
                  branch?: string | null;
                  isBare?: boolean;
                  bare?: boolean;
                  isDetached?: boolean;
                  detached?: boolean;
                }>;
                error?: string;
              })
            : (JSON.parse(readCStringAndFree(ffi, ffi.symbols.yuri_git_worktrees(toCStringBuf(dir)))) as {
                worktrees?: Array<{
                  path: string;
                  head?: string | null;
                  branch?: string | null;
                  isBare?: boolean;
                  bare?: boolean;
                  isDetached?: boolean;
                  detached?: boolean;
                }>;
                error?: string;
              });
          if (parsed.error) throw new Error(parsed.error);
          return (parsed.worktrees ?? []).map((w) => ({
            path: w.path,
            head: w.head ?? '',
            branch: w.branch ?? null,
            bare: Boolean(w.isBare ?? w.bare),
            detached: Boolean(w.isDetached ?? w.detached),
          }));
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
  };
}

export const NativeEngineLive = Layer.effect(
  NativeEngine,
  Effect.acquireRelease(
    Effect.gen(function* () {
      const config = yield* GatewayConfig;
      const ffi = yield* Effect.promise(() => tryLoadRustFfi(config.nativeLibraryPath));
      if (!ffi) return { service: createTsFallbackEngine(), sidecar: null as RustNdjsonSidecar | null };
      const binPath = resolveCandidateSidecarPaths().find((p) => fs.existsSync(p));
      const sidecar = binPath ? new RustNdjsonSidecar(binPath) : null;
      return { service: createRustFfiEngine(ffi, sidecar), sidecar };
    }),
    ({ sidecar }) => Effect.sync(() => sidecar?.close()),
  ).pipe(Effect.map(({ service }) => service)),
);
