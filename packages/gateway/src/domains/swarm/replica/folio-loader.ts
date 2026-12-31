import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FOLIO_ABI_MAJOR,
  FOLIO_CAPS,
  FOLIO_CONTRACT_ID,
  FOLIO_LEGACY_CONTRACT_ID,
  FOLIO_STATUS,
  FolioAbiError,
  FolioError,
  FolioTrapError,
  type AuthVerifyResult,
  type EnvelopeInput,
  type FolioChangedKey,
  type FolioCheckpointBundle,
  type FolioCheckpointExportOptions,
  type FolioCheckpointInstallOptions,
  type FolioCheckpointManifest,
  type FolioCoversInput,
  type FolioCoversResult,
  type FolioDeltaCandidate,
  type FolioEngineAdapter,
  type FolioEngineInfo,
  type FolioKeyPair,
  type FolioMissingDep,
  type FolioNativeAuth,
  type FolioOp,
  type FolioPendingBatch,
  type FolioProgress,
  type FolioScopeHandle,
  type FolioState,
  type FolioVector,
  type GrantInput,
  type NativeAuthPolicy,
  type SignedEnvelope,
  type SignedGrant,
} from './types.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export interface LoadFolioEngineOptions {
  readonly folioLibPath?: string;
  readonly folioSdkPath?: string;
  /**
   * Require full `folio.replication/1` capabilities (`DELTA_TX` + `REPLICATION` + native auth signing).
   * Defaults to `true`. Legacy ABI v1.0 libraries are rejected unless explicitly opted out for inspection,
   * and even then never spoof `folio.replication/1`.
   */
  readonly requireReplication?: boolean;
}

interface BunFfiModule {
  readonly FFIType: {
    readonly i32: unknown;
    readonly u32: unknown;
    readonly u64: unknown;
    readonly ptr: unknown;
    readonly void: unknown;
  };
  dlopen<T extends Record<string, unknown>>(
    path: string,
    symbols: T,
  ): {
    readonly symbols: Record<string, (...args: unknown[]) => unknown>;
    close(): void;
  };
  ptr(buf: ArrayBufferView): unknown;
  CString: new (p: unknown) => { toString(): string };
}

interface RawNativeLib {
  readonly path: string;
  readonly abiMajor: number;
  readonly abiMinor: number;
  readonly capabilities: bigint;
  readonly hasDeltaTx: boolean;
  readonly hasCheckpointStream: boolean;
  readonly hasReplication: boolean;
  readonly ffi: BunFfiModule;
  readonly symbols: Record<string, (...args: unknown[]) => unknown>;
}

const nativeLibCache = new Map<string, RawNativeLib>();

export function defaultFolioLibraryFilename(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case 'darwin':
      return 'libfolio.dylib';
    case 'linux':
      return 'libfolio.so';
    case 'win32':
      return 'folio.dll';
    default:
      throw new FolioAbiError(`Unsupported platform for native Folio library: ${platform}`);
  }
}

/**
 * Resolves ONLY fixed packaged native asset locations inside the gateway package/dist bundle.
 * Never inspects process.cwd(), arbitrary ancestors, build/, or sibling repositories.
 */
function resolvePackagedNativePaths(filename: string): string[] {
  let here: string;
  try {
    here = path.dirname(fileURLToPath(import.meta.url));
  } catch {
    return [];
  }
  const platformKey = `${process.platform}-${process.arch}`;
  return [
    // Bundled dist-gateway/native/<platform>-<arch>/<filename>
    path.resolve(here, 'native', platformKey, filename),
    path.resolve(here, '../native', platformKey, filename),
    // Source layout packages/gateway/native/<platform>-<arch>/<filename>
    path.resolve(here, '../../../../native', platformKey, filename),
  ];
}

function resolveAllowedSdkPath(options: LoadFolioEngineOptions): string | null {
  if (options.folioSdkPath && options.folioSdkPath.length > 0) {
    return path.resolve(options.folioSdkPath);
  }
  // When caller explicitly passed options.folioLibPath without options.folioSdkPath,
  // honor the explicit library path rather than letting env YURI_FOLIO_SDK_PATH hijack it.
  if (options.folioLibPath && options.folioLibPath.length > 0) {
    return null;
  }
  const envSdk = process.env.YURI_FOLIO_SDK_PATH;
  if (envSdk && envSdk.length > 0) {
    return path.resolve(envSdk);
  }
  return null;
}

function resolveAllowedLibraryPaths(options: LoadFolioEngineOptions): string[] {
  // 1. Explicit option path takes sole precedence when provided
  if (options.folioLibPath && options.folioLibPath.length > 0) {
    return [path.resolve(options.folioLibPath)];
  }
  // 2. Explicit dev/test environment override
  const envLib = process.env.YURI_FOLIO_LIB_PATH;
  if (envLib && envLib.length > 0) {
    return [path.resolve(envLib)];
  }
  // 3. Fixed packaged native asset locations only (never cwd / arbitrary ancestors / sibling repos)
  return resolvePackagedNativePaths(defaultFolioLibraryFilename());
}

function u64ToSafeNumber(v: bigint, label: string): number {
  if (v < 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new FolioError(FOLIO_STATUS.ERR_INTERNAL, `native ${label} out of JS safe integer range: ${v.toString()}`);
  }
  return Number(v);
}

function statusMessage(code: number, fallback: string): string {
  switch (code) {
    case FOLIO_STATUS.ERR_INVALID_ARG:
      return `${fallback}: invalid argument`;
    case FOLIO_STATUS.ERR_BUFFER_TOO_SMALL:
      return `${fallback}: output buffer too small`;
    case FOLIO_STATUS.ERR_INVALID_HANDLE:
      return `${fallback}: invalid or closed handle`;
    case FOLIO_STATUS.ERR_BUSY:
      return `${fallback}: instance handle is busy`;
    case FOLIO_STATUS.ERR_MALFORMED_JSON:
      return `${fallback}: malformed JSON`;
    case FOLIO_STATUS.ERR_SCOPE_MISMATCH:
      return `${fallback}: scope mismatch`;
    case FOLIO_STATUS.ERR_MISSING_DEPS:
      return `${fallback}: missing causal dependencies`;
    case FOLIO_STATUS.ERR_INVALID_STATE:
      return `${fallback}: invalid state or operation`;
    case FOLIO_STATUS.ERR_NO_PENDING:
      return `${fallback}: no pending batch`;
    case FOLIO_STATUS.ERR_PENDING_EXISTS:
      return `${fallback}: pending batch already exists`;
    case FOLIO_STATUS.ERR_CONFLICT_DUP:
      return `${fallback}: conflicting duplicate operation`;
    case FOLIO_STATUS.ERR_UNSUPPORTED:
      return `${fallback}: unsupported capability`;
    case FOLIO_STATUS.ERR_STALE_BASE:
      return `${fallback}: stale base vector`;
    case FOLIO_STATUS.ERR_PRUNED_HISTORY:
      return `${fallback}: pruned history`;
    case FOLIO_STATUS.ERR_UNAUTHORIZED:
      return `${fallback}: unauthorized`;
    case FOLIO_STATUS.ERR_CORRUPT_CHECKPOINT:
      return `${fallback}: corrupt checkpoint`;
    case FOLIO_STATUS.ERR_INCOMPARABLE:
      return `${fallback}: incomparable vectors`;
    case FOLIO_STATUS.ERR_CANCELLED:
      return `${fallback}: cancelled`;
    case FOLIO_STATUS.ERR_FRAME_TOO_LARGE:
      return `${fallback}: frame too large`;
    default:
      return `${fallback}: error code ${code}`;
  }
}

export function normalizeVector(vec: FolioVector): FolioVector {
  const out: Record<string, number> = {};
  const actors = Object.keys(vec).sort();
  for (const actor of actors) {
    const seq = vec[actor];
    if (typeof seq === 'number' && Number.isInteger(seq) && seq > 0) {
      Object.defineProperty(out, actor, {
        value: seq,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

export function vectorsEqual(a: FolioVector, b: FolioVector): boolean {
  const na = normalizeVector(a);
  const nb = normalizeVector(b);
  const ka = Object.keys(na);
  const kb = Object.keys(nb);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (na[k] !== nb[k]) return false;
  }
  return true;
}

export function opsEquivalent(a: FolioOp, b: FolioOp): boolean {
  if (
    a.scope !== b.scope ||
    a.actor !== b.actor ||
    a.seq !== b.seq ||
    a.key !== b.key ||
    a.kind !== b.kind ||
    a.value !== b.value
  ) {
    return false;
  }
  return vectorsEqual(a.deps, b.deps);
}

function headListsEqual(a: readonly FolioOp[] | undefined, b: readonly FolioOp[] | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!opsEquivalent(a[i]!, b[i]!)) return false;
  }
  return true;
}

function checkTrap(lib: RawNativeLib, context: string): void {
  const trapCode = Number(lib.symbols.blood_last_trap_code!());
  if (trapCode !== 0) {
    const msgPtr = lib.symbols.blood_last_trap_msg!();
    let msg = `trap during ${context}`;
    if (msgPtr !== null && msgPtr !== 0) {
      try {
        msg = new lib.ffi.CString(msgPtr).toString();
      } catch {
        // keep fallback
      }
    }
    throw new FolioTrapError(trapCode, msg);
  }
}

function bufPtr(ffi: BunFfiModule, buf: Uint8Array): unknown {
  return buf.byteLength === 0 ? null : ffi.ptr(buf);
}

function callOneshotJson(
  lib: RawNativeLib,
  symbolName: string,
  payload: unknown,
): { status: number; json: Record<string, unknown> } {
  const fn = lib.symbols[symbolName];
  if (typeof fn !== 'function') {
    throw new FolioAbiError(`Folio native symbol '${symbolName}' is unavailable`, FOLIO_STATUS.ERR_UNSUPPORTED);
  }

  const reqBytes = encoder.encode(JSON.stringify(payload));
  const outNeeded = new BigUint64Array(1);
  const outNeededPtr = lib.ffi.ptr(outNeeded);
  const inPtr = bufPtr(lib.ffi, reqBytes);

  let outBuf = new Uint8Array(Math.max(4096, reqBytes.byteLength * 2));
  let status = Number(fn(inPtr, reqBytes.byteLength, bufPtr(lib.ffi, outBuf), outBuf.byteLength, outNeededPtr));
  checkTrap(lib, symbolName);

  if (status === FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
    const needed = u64ToSafeNumber(outNeeded[0]!, 'out_needed');
    outBuf = new Uint8Array(needed);
    status = Number(fn(inPtr, reqBytes.byteLength, bufPtr(lib.ffi, outBuf), outBuf.byteLength, outNeededPtr));
    checkTrap(lib, symbolName);
  }

  const finalLen = u64ToSafeNumber(outNeeded[0]!, 'out_needed');
  const bytes = outBuf.subarray(0, finalLen);
  const json = finalLen > 0 ? (JSON.parse(decoder.decode(bytes)) as Record<string, unknown>) : {};
  return { status, json };
}

async function openRawNativeLib(libPath: string): Promise<RawNativeLib> {
  const resolved = path.resolve(libPath);
  const cached = nativeLibCache.get(resolved);
  if (cached) return cached;

  if (!fs.existsSync(resolved)) {
    throw new FolioAbiError(`Folio native library not found at '${resolved}'`, FOLIO_STATUS.ERR_UNSUPPORTED);
  }

  if (typeof (globalThis as Record<string, unknown>).Bun === 'undefined') {
    throw new FolioAbiError(
      'Real native Folio library requires Bun FFI runtime (bun:ffi unavailable)',
      FOLIO_STATUS.ERR_UNSUPPORTED,
    );
  }

  const ffiModName = 'bun:ffi';
  const ffi = (await import(/* @vite-ignore */ ffiModName)) as unknown as BunFfiModule;
  const { FFIType } = ffi;

  const baseSymbolDefs = {
    folio_abi_major: { args: [], returns: FFIType.u32 },
    folio_abi_minor: { args: [], returns: FFIType.u32 },
    folio_capabilities: { args: [], returns: FFIType.u64 },
    folio_reduce_json: {
      args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
      returns: FFIType.i32,
    },
    folio_open: {
      args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
      returns: FFIType.i32,
    },
    folio_open_with_state: {
      args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
      returns: FFIType.i32,
    },
    folio_submit_batch: {
      args: [FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
      returns: FFIType.i32,
    },
    folio_read_result: {
      args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    folio_commit: {
      args: [FFIType.u64],
      returns: FFIType.i32,
    },
    folio_abort: {
      args: [FFIType.u64],
      returns: FFIType.i32,
    },
    folio_read_state: {
      args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    folio_read_progress: {
      args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    folio_close: {
      args: [FFIType.u64],
      returns: FFIType.i32,
    },
    blood_thread_enter: { args: [], returns: FFIType.i32 },
    blood_thread_leave: { args: [], returns: FFIType.void },
    blood_last_trap_code: { args: [], returns: FFIType.i32 },
    blood_last_trap_msg: { args: [], returns: FFIType.ptr },
  };

  let openedBase: { readonly symbols: Record<string, (...args: unknown[]) => unknown>; close(): void };
  try {
    openedBase = ffi.dlopen(resolved, baseSymbolDefs);
  } catch (err) {
    throw new FolioAbiError(
      `Failed to load Folio native library at '${resolved}': ${err instanceof Error ? err.message : String(err)}`,
      FOLIO_STATUS.ERR_UNSUPPORTED,
    );
  }

  const probe: RawNativeLib = {
    path: resolved,
    abiMajor: 0,
    abiMinor: 0,
    capabilities: 0n,
    hasDeltaTx: false,
    hasCheckpointStream: false,
    hasReplication: false,
    ffi,
    symbols: openedBase.symbols,
  };

  try {
    openedBase.symbols.blood_thread_enter!();
    checkTrap(probe, 'blood_thread_enter');

    const major = Number(openedBase.symbols.folio_abi_major!());
    checkTrap(probe, 'folio_abi_major');

    const minor = Number(openedBase.symbols.folio_abi_minor!());
    checkTrap(probe, 'folio_abi_minor');

    const caps = BigInt(openedBase.symbols.folio_capabilities!() as number | bigint);
    checkTrap(probe, 'folio_capabilities');

    if (major !== FOLIO_ABI_MAJOR) {
      throw new FolioAbiError(
        `Incompatible Folio ABI major version: expected ${FOLIO_ABI_MAJOR}, got ${major}.${minor}`,
        FOLIO_STATUS.ERR_UNSUPPORTED,
      );
    }
    const missing = FOLIO_CAPS.REQUIRED_V1 & ~caps;
    if (missing !== 0n) {
      throw new FolioAbiError(
        `Folio library missing required base capabilities 0x${missing.toString(16)} (has 0x${caps.toString(16)})`,
        FOLIO_STATUS.ERR_UNSUPPORTED,
      );
    }

    const hasDeltaTx = (caps & FOLIO_CAPS.DELTA_TX) !== 0n;
    const hasCheckpointStream = (caps & FOLIO_CAPS.CHECKPOINT_STREAM) !== 0n;
    const hasReplication = (caps & FOLIO_CAPS.REPLICATION) !== 0n;

    // Only resolve optional v1.1 symbols AFTER capability bits confirm they exist (Spec 006 §F1)
    const mergedSymbols: Record<string, (...args: unknown[]) => unknown> = { ...openedBase.symbols };
    if (hasDeltaTx) {
      try {
        const deltaLib = ffi.dlopen(resolved, {
          folio_restore_delta: {
            args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
            returns: FFIType.i32,
          },
          folio_submit_delta: {
            args: [FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
            returns: FFIType.i32,
          },
          folio_read_key: {
            args: [FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
            returns: FFIType.i32,
          },
        });
        Object.assign(mergedSymbols, deltaLib.symbols);
      } catch (err) {
        throw new FolioAbiError(
          `Folio library advertises DELTA_TX but failed to bind delta symbols: ${err instanceof Error ? err.message : String(err)}`,
          FOLIO_STATUS.ERR_UNSUPPORTED,
        );
      }
    }

    if (hasReplication) {
      try {
        const repLib = ffi.dlopen(resolved, {
          folio_covers: {
            args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
            returns: FFIType.i32,
          },
          folio_auth_sign: {
            args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
            returns: FFIType.i32,
          },
          folio_auth_verify: {
            args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
            returns: FFIType.i32,
          },
        });
        Object.assign(mergedSymbols, repLib.symbols);
      } catch (err) {
        throw new FolioAbiError(
          `Folio library advertises REPLICATION but failed to bind auth/covers symbols: ${err instanceof Error ? err.message : String(err)}`,
          FOLIO_STATUS.ERR_UNSUPPORTED,
        );
      }
    }

    if (hasCheckpointStream) {
      try {
        const cpLib = ffi.dlopen(resolved, {
          folio_checkpoint_export_begin: {
            args: [FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
            returns: FFIType.i32,
          },
          folio_checkpoint_export_manifest: {
            args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
            returns: FFIType.i32,
          },
          folio_checkpoint_export_part: {
            args: [FFIType.u64, FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
            returns: FFIType.i32,
          },
          folio_checkpoint_import_begin: {
            args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
            returns: FFIType.i32,
          },
          folio_checkpoint_import_part: {
            args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64],
            returns: FFIType.i32,
          },
          folio_checkpoint_import_finish: {
            args: [FFIType.u64, FFIType.ptr],
            returns: FFIType.i32,
          },
          folio_checkpoint_close: {
            args: [FFIType.u64],
            returns: FFIType.i32,
          },
        });
        Object.assign(mergedSymbols, cpLib.symbols);
      } catch (err) {
        throw new FolioAbiError(
          `Folio library advertises CHECKPOINT_STREAM but failed to bind checkpoint symbols: ${err instanceof Error ? err.message : String(err)}`,
          FOLIO_STATUS.ERR_UNSUPPORTED,
        );
      }
    }

    const ready: RawNativeLib = {
      path: resolved,
      abiMajor: major,
      abiMinor: minor,
      capabilities: caps,
      hasDeltaTx,
      hasCheckpointStream,
      hasReplication,
      ffi,
      symbols: mergedSymbols,
    };
    nativeLibCache.set(resolved, ready);
    return ready;
  } catch (err) {
    try {
      openedBase.close();
    } catch {
      // ignore close error on failed handshake
    }
    throw err;
  }
}

function createNativeAuth(lib: RawNativeLib): FolioNativeAuth {
  return {
    generateKeyPair(): FolioKeyPair {
      const { status, json } = callOneshotJson(lib, 'folio_auth_sign', { kind: 'keygen' });
      if (status !== FOLIO_STATUS.OK) {
        throw new FolioError(status, String(json.error ?? statusMessage(status, 'folio_auth_sign(keygen)')));
      }
      return {
        privateKey: String(json.privateKey),
        publicKey: String(json.publicKey),
        actor: String(json.actor),
      };
    },

    issueGrant(grant: GrantInput, issuerPrivateKey: string): SignedGrant {
      const { status, json } = callOneshotJson(lib, 'folio_auth_sign', {
        kind: 'grant',
        privateKey: issuerPrivateKey,
        grant,
      });
      if (status !== FOLIO_STATUS.OK) {
        throw new FolioError(status, String(json.error ?? statusMessage(status, 'folio_auth_sign(grant)')));
      }
      return json as unknown as SignedGrant;
    },

    signEnvelope(envelope: EnvelopeInput, actorPrivateKey: string): SignedEnvelope {
      const { status, json } = callOneshotJson(lib, 'folio_auth_sign', {
        kind: 'envelope',
        privateKey: actorPrivateKey,
        envelope: {
          scope: envelope.scope,
          formatEpoch: envelope.formatEpoch ?? 1,
          policyEpoch: envelope.policyEpoch,
          grant: envelope.grant,
          op: envelope.op,
        },
      });
      if (status !== FOLIO_STATUS.OK) {
        throw new FolioError(status, String(json.error ?? statusMessage(status, 'folio_auth_sign(envelope)')));
      }
      return json as unknown as SignedEnvelope;
    },

    verifyGrant(grant: SignedGrant, policy: NativeAuthPolicy): AuthVerifyResult {
      const { status, json } = callOneshotJson(lib, 'folio_auth_verify', {
        kind: 'grant',
        grant,
        policy,
      });
      if (status !== FOLIO_STATUS.OK && status !== FOLIO_STATUS.ERR_UNAUTHORIZED) {
        return {
          valid: false,
          code: 'verify_error',
          reason: String(json.error ?? statusMessage(status, 'folio_auth_verify(grant)')),
        };
      }
      return {
        valid: Boolean(json.valid) && status === FOLIO_STATUS.OK,
        ...(typeof json.code === 'string' ? { code: json.code } : {}),
        ...(typeof json.reason === 'string' ? { reason: json.reason } : {}),
      };
    },

    verifyEnvelope(envelope: SignedEnvelope, policy: NativeAuthPolicy): AuthVerifyResult {
      const { status, json } = callOneshotJson(lib, 'folio_auth_verify', {
        kind: 'envelope',
        envelope,
        policy,
      });
      if (status !== FOLIO_STATUS.OK && status !== FOLIO_STATUS.ERR_UNAUTHORIZED) {
        return {
          valid: false,
          code: 'verify_error',
          reason: String(json.error ?? statusMessage(status, 'folio_auth_verify(envelope)')),
        };
      }
      return {
        valid: Boolean(json.valid) && status === FOLIO_STATUS.OK,
        ...(typeof json.code === 'string' ? { code: json.code } : {}),
        ...(typeof json.reason === 'string' ? { reason: json.reason } : {}),
      };
    },
  };
}

class NativeFolioScopeHandle implements FolioScopeHandle {
  readonly scope: string;
  private readonly lib: RawNativeLib;
  private readonly handle: bigint;
  private closed = false;
  private pending = false;
  private committedState: FolioState;

  constructor(lib: RawNativeLib, scope: string, handle: bigint, initialState: FolioState) {
    this.lib = lib;
    this.scope = scope;
    this.handle = handle;
    this.committedState = initialState;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new FolioError(FOLIO_STATUS.ERR_INVALID_HANDLE, `Folio handle for scope '${this.scope}' is closed`);
    }
  }

  private readChunked(kind: 'result' | 'state' | 'progress'): Uint8Array {
    this.ensureOpen();
    const fn =
      kind === 'result'
        ? this.lib.symbols.folio_read_result!
        : kind === 'state'
          ? this.lib.symbols.folio_read_state!
          : this.lib.symbols.folio_read_progress!;

    const outWritten = new BigUint64Array(1);
    const outTotal = new BigUint64Array(1);
    let buf = new Uint8Array(4096);

    let status = Number(
      fn(
        this.handle,
        0n,
        bufPtr(this.lib.ffi, buf),
        buf.byteLength,
        this.lib.ffi.ptr(outWritten),
        this.lib.ffi.ptr(outTotal),
      ),
    );
    checkTrap(this.lib, `folio_read_${kind}`);

    if (status === FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
      const total = u64ToSafeNumber(outTotal[0]!, 'out_total_len');
      buf = new Uint8Array(total);
      status = Number(
        fn(
          this.handle,
          0n,
          bufPtr(this.lib.ffi, buf),
          buf.byteLength,
          this.lib.ffi.ptr(outWritten),
          this.lib.ffi.ptr(outTotal),
        ),
      );
      checkTrap(this.lib, `folio_read_${kind}`);
    }

    if (status !== FOLIO_STATUS.OK) {
      throw new FolioError(status, statusMessage(status, `folio_read_${kind}`));
    }
    const written = u64ToSafeNumber(outWritten[0]!, 'out_written');
    return buf.subarray(0, written);
  }

  stage(batchId: string, expectedVector: FolioVector, ops: readonly FolioOp[]): FolioPendingBatch {
    this.ensureOpen();
    if (this.pending) {
      throw new FolioError(FOLIO_STATUS.ERR_PENDING_EXISTS, 'pending batch already exists');
    }

    if (this.lib.hasDeltaTx && typeof this.lib.symbols.folio_submit_delta === 'function') {
      return this.stageNativeDelta(batchId, expectedVector, ops);
    }
    return this.stageLegacyBatch(batchId, expectedVector, ops);
  }

  private stageNativeDelta(
    batchId: string,
    expectedVector: FolioVector,
    ops: readonly FolioOp[],
  ): FolioPendingBatch {
    const reqBytes = encoder.encode(
      JSON.stringify({
        batchId,
        expectedVector: normalizeVector(expectedVector),
        ops,
      }),
    );
    const outTotal = new BigUint64Array(1);
    const status = Number(
      this.lib.symbols.folio_submit_delta!(
        this.handle,
        bufPtr(this.lib.ffi, reqBytes),
        reqBytes.byteLength,
        this.lib.ffi.ptr(outTotal),
      ),
    );
    checkTrap(this.lib, 'folio_submit_delta');

    if (status !== FOLIO_STATUS.OK) {
      let detail = statusMessage(status, 'folio_submit_delta');
      let errDetails: Record<string, unknown> | undefined;
      const total = u64ToSafeNumber(outTotal[0]!, 'out_total_len');
      if (total > 0) {
        try {
          const errBytes = this.readChunked('result');
          const parsed = JSON.parse(decoder.decode(errBytes)) as Record<string, unknown>;
          if (typeof parsed.error === 'string' && parsed.error.length > 0) {
            detail = parsed.error;
          }
          errDetails = parsed;
        } catch {
          // keep fallback detail
        }
      }
      throw new FolioError(status, detail, errDetails);
    }

    const resultBytes = this.readChunked('result');
    const parsed = JSON.parse(decoder.decode(resultBytes)) as {
      txId?: string;
      batchId?: string;
      scope: string;
      baseVector: FolioVector;
      nextVector: FolioVector;
      changed: readonly FolioChangedKey[];
      accepted: readonly { readonly actor: string; readonly seq: number }[];
      duplicates: readonly { readonly actor: string; readonly seq: number }[];
    };

    const candidate: FolioDeltaCandidate = {
      txId: parsed.txId,
      batchId: parsed.batchId ?? batchId,
      scope: parsed.scope,
      baseVector: normalizeVector(parsed.baseVector),
      nextVector: normalizeVector(parsed.nextVector),
      changed: parsed.changed,
      accepted: parsed.accepted,
      duplicates: parsed.duplicates,
    };

    this.pending = true;
    let settled = false;

    return {
      candidate,
      commit: () => {
        if (settled) {
          throw new FolioError(FOLIO_STATUS.ERR_NO_PENDING, 'pending batch already settled');
        }
        settled = true;
        this.pending = false;
        const commitStatus = Number(this.lib.symbols.folio_commit!(this.handle));
        checkTrap(this.lib, 'folio_commit');
        if (commitStatus !== FOLIO_STATUS.OK) {
          throw new FolioError(commitStatus, statusMessage(commitStatus, 'folio_commit'));
        }
        // Apply O(|changed|) update to cached state without calling full readState
        const nextHeads: Record<string, readonly FolioOp[]> = { ...this.committedState.heads };
        for (const item of candidate.changed) {
          if (item.heads.length === 0) {
            delete nextHeads[item.key];
          } else {
            Object.defineProperty(nextHeads, item.key, {
              value: item.heads,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        }
        this.committedState = {
          scope: this.scope,
          vector: candidate.nextVector,
          heads: nextHeads,
        };
      },
      abort: () => {
        if (settled) return;
        settled = true;
        this.pending = false;
        const abortStatus = Number(this.lib.symbols.folio_abort!(this.handle));
        checkTrap(this.lib, 'folio_abort');
        if (abortStatus !== FOLIO_STATUS.OK && abortStatus !== FOLIO_STATUS.ERR_INVALID_HANDLE) {
          throw new FolioError(abortStatus, statusMessage(abortStatus, 'folio_abort'));
        }
      },
    };
  }

  private stageLegacyBatch(
    batchId: string,
    expectedVector: FolioVector,
    ops: readonly FolioOp[],
  ): FolioPendingBatch {
    const baseVector = normalizeVector(this.committedState.vector);
    if (!vectorsEqual(baseVector, expectedVector)) {
      throw new FolioError(
        FOLIO_STATUS.ERR_STALE_BASE,
        `stale_base: expected vector does not match committed vector for scope '${this.scope}'`,
        { expectedVector: normalizeVector(expectedVector), actualVector: baseVector },
      );
    }

    const opsBytes = encoder.encode(JSON.stringify(ops));
    const outTotal = new BigUint64Array(1);
    const status = Number(
      this.lib.symbols.folio_submit_batch!(
        this.handle,
        bufPtr(this.lib.ffi, opsBytes),
        opsBytes.byteLength,
        this.lib.ffi.ptr(outTotal),
      ),
    );
    checkTrap(this.lib, 'folio_submit_batch');

    if (status !== FOLIO_STATUS.OK) {
      let detail = statusMessage(status, 'folio_submit_batch');
      const total = u64ToSafeNumber(outTotal[0]!, 'out_total_len');
      if (total > 0) {
        try {
          const errBytes = this.readChunked('result');
          const parsed = JSON.parse(decoder.decode(errBytes)) as { error?: string };
          if (typeof parsed.error === 'string' && parsed.error.length > 0) {
            detail = parsed.error;
          }
        } catch {
          // keep fallback detail
        }
      }
      throw new FolioError(status, detail);
    }

    const resultBytes = this.readChunked('result');
    const parsed = JSON.parse(decoder.decode(resultBytes)) as { state?: FolioState; error?: string };
    if (parsed.error || !parsed.state) {
      try {
        this.lib.symbols.folio_abort!(this.handle);
      } catch {
        // ignore abort error
      }
      throw new FolioError(FOLIO_STATUS.ERR_INTERNAL, parsed.error || 'Malformed state returned from Folio core');
    }

    const nextState = parsed.state;
    const touchedKeys = new Set<string>();
    const accepted: Array<{ readonly actor: string; readonly seq: number }> = [];
    const duplicates: Array<{ readonly actor: string; readonly seq: number }> = [];
    const seenInBatch = new Set<string>();

    for (const op of ops) {
      touchedKeys.add(op.key);
      const idKey = `${op.actor.length}:${op.actor}:${op.seq}`;
      const baseSeq = Object.prototype.hasOwnProperty.call(baseVector, op.actor) ? baseVector[op.actor]! : 0;
      if (op.seq <= baseSeq || seenInBatch.has(idKey)) {
        duplicates.push({ actor: op.actor, seq: op.seq });
      } else {
        seenInBatch.add(idKey);
        accepted.push({ actor: op.actor, seq: op.seq });
      }
    }

    const changed: FolioChangedKey[] = [];
    for (const key of [...touchedKeys].sort()) {
      const prevHeads = Object.prototype.hasOwnProperty.call(this.committedState.heads, key)
        ? this.committedState.heads[key]
        : undefined;
      const nextHeads = Object.prototype.hasOwnProperty.call(nextState.heads, key)
        ? nextState.heads[key]
        : undefined;
      if (!headListsEqual(prevHeads, nextHeads)) {
        changed.push({ key, heads: nextHeads ?? [] });
      }
    }

    const candidate: FolioDeltaCandidate = {
      batchId,
      scope: this.scope,
      baseVector,
      nextVector: normalizeVector(nextState.vector),
      changed,
      accepted,
      duplicates,
    };

    this.pending = true;
    let settled = false;

    return {
      candidate,
      commit: () => {
        if (settled) {
          throw new FolioError(FOLIO_STATUS.ERR_NO_PENDING, 'pending batch already settled');
        }
        settled = true;
        this.pending = false;
        const commitStatus = Number(this.lib.symbols.folio_commit!(this.handle));
        checkTrap(this.lib, 'folio_commit');
        if (commitStatus !== FOLIO_STATUS.OK) {
          throw new FolioError(commitStatus, statusMessage(commitStatus, 'folio_commit'));
        }
        this.committedState = nextState;
      },
      abort: () => {
        if (settled) return;
        settled = true;
        this.pending = false;
        const abortStatus = Number(this.lib.symbols.folio_abort!(this.handle));
        checkTrap(this.lib, 'folio_abort');
        if (abortStatus !== FOLIO_STATUS.OK && abortStatus !== FOLIO_STATUS.ERR_INVALID_HANDLE) {
          throw new FolioError(abortStatus, statusMessage(abortStatus, 'folio_abort'));
        }
      },
    };
  }

  readState(): FolioState {
    const bytes = this.readChunked('state');
    const state = JSON.parse(decoder.decode(bytes)) as FolioState;
    this.committedState = state;
    return state;
  }

  readProgress(): FolioProgress {
    const bytes = this.readChunked('progress');
    return JSON.parse(decoder.decode(bytes)) as FolioProgress;
  }

  exportCheckpoint(options?: FolioCheckpointExportOptions): FolioCheckpointBundle {
    this.ensureOpen();
    if (
      !this.lib.hasCheckpointStream ||
      typeof this.lib.symbols.folio_checkpoint_export_begin !== 'function'
    ) {
      throw new FolioAbiError(
        'Folio library lacks FOLIO_CAP_CHECKPOINT_STREAM capability',
        FOLIO_STATUS.ERR_UNSUPPORTED,
      );
    }

    const optsBytes = encoder.encode(
      JSON.stringify({
        formatEpoch: options?.formatEpoch ?? 1,
        policyEpoch: options?.policyEpoch ?? 1,
        chunkBytes: options?.chunkBytes ?? 65536,
        requiredBlocks: options?.requiredBlocks ?? [],
        signer: options?.signer ?? '',
        privateKey: options?.privateKey ?? '',
      }),
    );
    const outStream = new BigUint64Array(1);
    const outManifestLen = new BigUint64Array(1);
    const beginStatus = Number(
      this.lib.symbols.folio_checkpoint_export_begin!(
        this.handle,
        bufPtr(this.lib.ffi, optsBytes),
        optsBytes.byteLength,
        this.lib.ffi.ptr(outStream),
        this.lib.ffi.ptr(outManifestLen),
      ),
    );
    checkTrap(this.lib, 'folio_checkpoint_export_begin');
    if (beginStatus !== FOLIO_STATUS.OK) {
      throw new FolioError(beginStatus, statusMessage(beginStatus, 'folio_checkpoint_export_begin'));
    }

    const streamHandle = outStream[0]!;
    try {
      const manifestLen = Math.max(4096, u64ToSafeNumber(outManifestLen[0]!, 'manifest_len'));
      const outWritten = new BigUint64Array(1);
      const outTotal = new BigUint64Array(1);

      let manBuf = new Uint8Array(manifestLen);
      let manStatus = Number(
        this.lib.symbols.folio_checkpoint_export_manifest!(
          streamHandle,
          0n,
          bufPtr(this.lib.ffi, manBuf),
          manBuf.byteLength,
          this.lib.ffi.ptr(outWritten),
          this.lib.ffi.ptr(outTotal),
        ),
      );
      checkTrap(this.lib, 'folio_checkpoint_export_manifest');
      if (manStatus === FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
        manBuf = new Uint8Array(u64ToSafeNumber(outTotal[0]!, 'manifest_total'));
        manStatus = Number(
          this.lib.symbols.folio_checkpoint_export_manifest!(
            streamHandle,
            0n,
            bufPtr(this.lib.ffi, manBuf),
            manBuf.byteLength,
            this.lib.ffi.ptr(outWritten),
            this.lib.ffi.ptr(outTotal),
          ),
        );
        checkTrap(this.lib, 'folio_checkpoint_export_manifest');
      }
      if (manStatus !== FOLIO_STATUS.OK) {
        throw new FolioError(manStatus, statusMessage(manStatus, 'folio_checkpoint_export_manifest'));
      }
      const manifest = JSON.parse(
        decoder.decode(manBuf.subarray(0, u64ToSafeNumber(outWritten[0]!, 'manifest_written'))),
      ) as FolioCheckpointManifest;

      const parts = new Map<string, Uint8Array>();
      for (let i = 0; i < manifest.parts.length; i += 1) {
        const meta = manifest.parts[i]!;
        let partBuf = new Uint8Array(Math.max(256, meta.byteLength));
        let partStatus = Number(
          this.lib.symbols.folio_checkpoint_export_part!(
            streamHandle,
            BigInt(i),
            0n,
            bufPtr(this.lib.ffi, partBuf),
            partBuf.byteLength,
            this.lib.ffi.ptr(outWritten),
            this.lib.ffi.ptr(outTotal),
          ),
        );
        checkTrap(this.lib, 'folio_checkpoint_export_part');
        if (partStatus === FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
          partBuf = new Uint8Array(u64ToSafeNumber(outTotal[0]!, 'part_total'));
          partStatus = Number(
            this.lib.symbols.folio_checkpoint_export_part!(
              streamHandle,
              BigInt(i),
              0n,
              bufPtr(this.lib.ffi, partBuf),
              partBuf.byteLength,
              this.lib.ffi.ptr(outWritten),
              this.lib.ffi.ptr(outTotal),
            ),
          );
          checkTrap(this.lib, 'folio_checkpoint_export_part');
        }
        if (partStatus !== FOLIO_STATUS.OK) {
          throw new FolioError(partStatus, statusMessage(partStatus, 'folio_checkpoint_export_part'));
        }
        const written = u64ToSafeNumber(outWritten[0]!, 'part_written');
        parts.set(meta.partId, partBuf.subarray(0, written).slice());
      }

      return { manifest, parts };
    } finally {
      this.lib.symbols.folio_checkpoint_close!(streamHandle);
      checkTrap(this.lib, 'folio_checkpoint_close');
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pending = false;
    const status = Number(this.lib.symbols.folio_close!(this.handle));
    checkTrap(this.lib, 'folio_close');
    if (status !== FOLIO_STATUS.OK && status !== FOLIO_STATUS.ERR_INVALID_HANDLE) {
      throw new FolioError(status, statusMessage(status, 'folio_close'));
    }
  }
}

interface UpstreamFolioLibHandle {
  readonly path: string;
  readonly abiMajor: number;
  readonly abiMinor: number;
  readonly capabilities: bigint;
  close(): void;
}

interface UpstreamSdkModule {
  loadFolioLibrary?(libPath?: string): UpstreamFolioLibHandle;
  getDefaultLibrary?(): UpstreamFolioLibHandle;
  openReplica?(input: {
    scope: string;
    formatEpoch?: number;
    checkpoint?: FolioState;
    lib?: UpstreamFolioLibHandle;
    libPath?: string;
  }): {
    stage(
      batchId: string,
      expectedVector: FolioVector,
      ops: readonly FolioOp[],
    ): {
      readonly candidate: FolioDeltaCandidate;
      commit(): void;
      abort(): void;
    };
    progress(): FolioProgress;
    readState?(): FolioState;
    exportCheckpoint?(options?: FolioCheckpointExportOptions): {
      readonly manifest: FolioCheckpointManifest;
      readAllParts(): Map<string, Uint8Array>;
      close(): void;
    };
    close(): void;
  };
  importCheckpoint?(
    manifest: FolioCheckpointManifest,
    options: FolioCheckpointInstallOptions & {
      readonly scope: string;
      readonly currentVector?: FolioVector;
      readonly lib?: UpstreamFolioLibHandle;
      readonly libPath?: string;
    },
  ): {
    addPart(partIndex: number, partId: string, bytes: Uint8Array): void;
    finish(): ReturnType<NonNullable<UpstreamSdkModule['openReplica']>>;
    close(): void;
  };
  covers?(have: FolioCoversInput, need: FolioCoversInput, lib?: UpstreamFolioLibHandle): FolioCoversResult;
  generateKeyPair?(lib?: UpstreamFolioLibHandle): FolioKeyPair;
  issueGrant?(grant: GrantInput, issuerPrivateKey: string, lib?: UpstreamFolioLibHandle): SignedGrant;
  signEnvelope?(envelope: EnvelopeInput, actorPrivateKey: string, lib?: UpstreamFolioLibHandle): SignedEnvelope;
  verifyGrant?(grant: SignedGrant, policy: NativeAuthPolicy, lib?: UpstreamFolioLibHandle): AuthVerifyResult;
  verifyEnvelope?(envelope: SignedEnvelope, policy: NativeAuthPolicy, lib?: UpstreamFolioLibHandle): AuthVerifyResult;
}

const upstreamSdkLibCache = new Map<string, UpstreamFolioLibHandle>();

function wrapUpstreamError(err: unknown): never {
  if (err instanceof FolioError) throw err;
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'number') {
    const e = err as { code: number; message?: string; details?: Record<string, unknown> };
    throw new FolioError(e.code, e.message ?? `Folio SDK error (${e.code})`, e.details);
  }
  throw err;
}

async function loadExplicitUpstreamSdk(
  sdkPath: string,
  libPath: string | undefined,
  requireReplication: boolean,
): Promise<FolioEngineAdapter> {
  if (!fs.existsSync(sdkPath)) {
    throw new FolioAbiError(`Configured Folio SDK module not found at '${sdkPath}'`, FOLIO_STATUS.ERR_UNSUPPORTED);
  }
  const mod = (await import(/* @vite-ignore */ sdkPath)) as UpstreamSdkModule;
  if (
    typeof mod.openReplica !== 'function' ||
    typeof mod.generateKeyPair !== 'function' ||
    typeof mod.issueGrant !== 'function' ||
    typeof mod.signEnvelope !== 'function' ||
    typeof mod.verifyGrant !== 'function' ||
    typeof mod.verifyEnvelope !== 'function'
  ) {
    throw new FolioAbiError(
      `Configured Folio SDK at '${sdkPath}' is missing required folio.replication/1 signing or delta bindings`,
      FOLIO_STATUS.ERR_UNSUPPORTED,
    );
  }

  let sdkLib: UpstreamFolioLibHandle | undefined;
  const resolvedLib = libPath ? path.resolve(libPath) : undefined;
  const cacheKey = `${sdkPath}::${resolvedLib ?? '<default>'}`;
  sdkLib = upstreamSdkLibCache.get(cacheKey);
  if (!sdkLib) {
    if (resolvedLib && typeof mod.loadFolioLibrary === 'function') {
      try {
        sdkLib = mod.loadFolioLibrary(resolvedLib);
      } catch (err) {
        throw new FolioAbiError(
          `Failed to load native library '${resolvedLib}' via Folio SDK: ${err instanceof Error ? err.message : String(err)}`,
          FOLIO_STATUS.ERR_UNSUPPORTED,
        );
      }
    } else if (typeof mod.getDefaultLibrary === 'function') {
      sdkLib = mod.getDefaultLibrary();
    }
    if (sdkLib) {
      upstreamSdkLibCache.set(cacheKey, sdkLib);
    }
  }

  const abiMajor = sdkLib?.abiMajor ?? FOLIO_ABI_MAJOR;
  const abiMinor = sdkLib?.abiMinor ?? 1;
  const caps = sdkLib?.capabilities ?? FOLIO_CAPS.REQUIRED_REPLICATION;
  const hasDeltaTx = (caps & FOLIO_CAPS.DELTA_TX) !== 0n;
  const hasCheckpointStream = (caps & FOLIO_CAPS.CHECKPOINT_STREAM) !== 0n;
  const hasReplication = (caps & FOLIO_CAPS.REPLICATION) !== 0n;
  const supportsFullReplication = abiMajor === FOLIO_ABI_MAJOR && hasDeltaTx && hasReplication;

  if (requireReplication && !supportsFullReplication) {
    throw new FolioAbiError(
      `Folio SDK underlying library (ABI ${abiMajor}.${abiMinor}, caps=0x${caps.toString(16)}) lacks required folio.replication/1 capabilities`,
      FOLIO_STATUS.ERR_UNSUPPORTED,
    );
  }

  if (!supportsFullReplication) {
    // Legacy ABI v1.0 underlying library: never invoke v1.1 delta probe or spoof folio.replication/1
    return await loadDirectNativeLib(sdkLib?.path ?? resolvedLib ?? sdkPath, false);
  }

  // Probe handshake (only valid when full DELTA_TX + REPLICATION capabilities are present)
  const probe = mod.openReplica({ scope: '__folio_probe__', formatEpoch: 1, lib: sdkLib, libPath: resolvedLib });
  probe.close();

  const auth: FolioNativeAuth | undefined = supportsFullReplication
    ? {
        generateKeyPair: () => {
          try {
            return mod.generateKeyPair!(sdkLib);
          } catch (err) {
            wrapUpstreamError(err);
          }
        },
        issueGrant: (grant, privKey) => {
          try {
            return mod.issueGrant!(grant, privKey, sdkLib);
          } catch (err) {
            wrapUpstreamError(err);
          }
        },
        signEnvelope: (env, privKey) => {
          try {
            return mod.signEnvelope!(env, privKey, sdkLib);
          } catch (err) {
            wrapUpstreamError(err);
          }
        },
        verifyGrant: (grant, policy) => {
          try {
            return mod.verifyGrant!(grant, policy, sdkLib);
          } catch (err) {
            wrapUpstreamError(err);
          }
        },
        verifyEnvelope: (env, policy) => {
          try {
            return mod.verifyEnvelope!(env, policy, sdkLib);
          } catch (err) {
            wrapUpstreamError(err);
          }
        },
      }
    : undefined;

  const info: FolioEngineInfo = {
    contract: supportsFullReplication ? FOLIO_CONTRACT_ID : FOLIO_LEGACY_CONTRACT_ID,
    mode: supportsFullReplication ? 'folio-sdk-replication' : 'native-ffi-v1-legacy',
    abiMajor,
    abiMinor,
    capabilities: caps,
    hasDeltaTx,
    hasCheckpointStream,
    hasReplication,
    hasNativeAuth: Boolean(auth),
    libraryPath: sdkLib?.path ?? resolvedLib ?? sdkPath,
  };

  return {
    info,
    auth,
    openScope(scope: string, initialState?: FolioState): FolioScopeHandle {
      let inner: ReturnType<NonNullable<UpstreamSdkModule['openReplica']>>;
      try {
        inner = mod.openReplica!({
          scope,
          formatEpoch: 1,
          checkpoint: initialState,
          lib: sdkLib,
          libPath: resolvedLib,
        });
      } catch (err) {
        wrapUpstreamError(err);
      }
      let closed = false;
      let cachedState: FolioState = initialState ?? { scope, vector: {}, heads: {} };
      return {
        scope,
        get isClosed() {
          return closed;
        },
        stage(batchId: string, expectedVector: FolioVector, ops: readonly FolioOp[]): FolioPendingBatch {
          let p: ReturnType<typeof inner.stage>;
          try {
            p = inner.stage(batchId, expectedVector, ops);
          } catch (err) {
            wrapUpstreamError(err);
          }
          const candidate: FolioDeltaCandidate = {
            txId: p.candidate.txId,
            batchId: p.candidate.batchId ?? batchId,
            scope: p.candidate.scope,
            baseVector: normalizeVector(p.candidate.baseVector),
            nextVector: normalizeVector(p.candidate.nextVector),
            changed: p.candidate.changed,
            accepted: p.candidate.accepted ?? [],
            duplicates: p.candidate.duplicates ?? [],
          };
          return {
            candidate,
            commit: () => {
              try {
                p.commit();
              } catch (err) {
                wrapUpstreamError(err);
              }
              const nextHeads: Record<string, readonly FolioOp[]> = { ...cachedState.heads };
              for (const item of candidate.changed) {
                if (item.heads.length === 0) delete nextHeads[item.key];
                else {
                  Object.defineProperty(nextHeads, item.key, {
                    value: item.heads,
                    enumerable: true,
                    writable: true,
                    configurable: true,
                  });
                }
              }
              cachedState = { scope, vector: candidate.nextVector, heads: nextHeads };
            },
            abort: () => {
              try {
                p.abort();
              } catch (err) {
                wrapUpstreamError(err);
              }
            },
          };
        },
        readState(): FolioState {
          if (typeof inner.readState === 'function') cachedState = inner.readState();
          return cachedState;
        },
        readProgress(): FolioProgress {
          return inner.progress();
        },
        exportCheckpoint(opts?: FolioCheckpointExportOptions): FolioCheckpointBundle {
          if (typeof inner.exportCheckpoint !== 'function') {
            throw new FolioAbiError('Folio SDK does not support exportCheckpoint', FOLIO_STATUS.ERR_UNSUPPORTED);
          }
          try {
            const stream = inner.exportCheckpoint(opts);
            try {
              const parts = stream.readAllParts();
              return { manifest: stream.manifest, parts };
            } finally {
              stream.close();
            }
          } catch (err) {
            wrapUpstreamError(err);
          }
        },
        close(): void {
          if (closed) return;
          closed = true;
          inner.close();
        },
      };
    },
    importCheckpoint(
      manifest: FolioCheckpointManifest,
      parts: ReadonlyMap<string, Uint8Array>,
      opts?: FolioCheckpointInstallOptions & { readonly currentVector?: FolioVector },
    ): FolioScopeHandle {
      if (typeof mod.importCheckpoint !== 'function') {
        throw new FolioAbiError('Folio SDK does not support importCheckpoint', FOLIO_STATUS.ERR_UNSUPPORTED);
      }
      let imp: ReturnType<NonNullable<UpstreamSdkModule['importCheckpoint']>>;
      try {
        imp = mod.importCheckpoint(manifest, {
          scope: manifest.scope,
          formatEpoch: opts?.formatEpoch ?? 1,
          policyEpoch: opts?.policyEpoch,
          maxBytes: opts?.maxBytes,
          trustedSigners: opts?.trustedSigners,
          currentVector: opts?.currentVector,
          allowIncomparable: opts?.allowIncomparable ?? false,
          lib: sdkLib,
          libPath: resolvedLib,
        });
      } catch (err) {
        wrapUpstreamError(err);
      }
      let inner: ReturnType<NonNullable<UpstreamSdkModule['openReplica']>>;
      try {
        for (let i = 0; i < manifest.parts.length; i += 1) {
          const meta = manifest.parts[i]!;
          const bytes = parts.get(meta.partId);
          if (!bytes) {
            throw new FolioError(FOLIO_STATUS.ERR_CORRUPT_CHECKPOINT, `missing checkpoint part '${meta.partId}'`);
          }
          imp.addPart(i, meta.partId, bytes);
        }
        inner = imp.finish();
      } catch (err) {
        try {
          imp.close();
        } catch {
          // ignore close error
        }
        wrapUpstreamError(err);
      }
      const scope = manifest.scope;
      let closed = false;
      let cachedState: FolioState =
        typeof inner.readState === 'function' ? inner.readState() : { scope, vector: manifest.cut, heads: {} };
      return {
        scope,
        get isClosed() {
          return closed;
        },
        stage(batchId: string, expectedVector: FolioVector, ops: readonly FolioOp[]): FolioPendingBatch {
          let p: ReturnType<typeof inner.stage>;
          try {
            p = inner.stage(batchId, expectedVector, ops);
          } catch (err) {
            wrapUpstreamError(err);
          }
          const candidate: FolioDeltaCandidate = {
            txId: p.candidate.txId,
            batchId: p.candidate.batchId ?? batchId,
            scope: p.candidate.scope,
            baseVector: normalizeVector(p.candidate.baseVector),
            nextVector: normalizeVector(p.candidate.nextVector),
            changed: p.candidate.changed,
            accepted: p.candidate.accepted ?? [],
            duplicates: p.candidate.duplicates ?? [],
          };
          return {
            candidate,
            commit: () => {
              try {
                p.commit();
              } catch (err) {
                wrapUpstreamError(err);
              }
              const nextHeads: Record<string, readonly FolioOp[]> = { ...cachedState.heads };
              for (const item of candidate.changed) {
                if (item.heads.length === 0) delete nextHeads[item.key];
                else {
                  Object.defineProperty(nextHeads, item.key, {
                    value: item.heads,
                    enumerable: true,
                    writable: true,
                    configurable: true,
                  });
                }
              }
              cachedState = { scope, vector: candidate.nextVector, heads: nextHeads };
            },
            abort: () => {
              try {
                p.abort();
              } catch (err) {
                wrapUpstreamError(err);
              }
            },
          };
        },
        readState(): FolioState {
          if (typeof inner.readState === 'function') cachedState = inner.readState();
          return cachedState;
        },
        readProgress(): FolioProgress {
          return inner.progress();
        },
        exportCheckpoint(exportOpts?: FolioCheckpointExportOptions): FolioCheckpointBundle {
          if (typeof inner.exportCheckpoint !== 'function') {
            throw new FolioAbiError('Folio SDK does not support exportCheckpoint', FOLIO_STATUS.ERR_UNSUPPORTED);
          }
          try {
            const stream = inner.exportCheckpoint(exportOpts);
            try {
              const exportedParts = stream.readAllParts();
              return { manifest: stream.manifest, parts: exportedParts };
            } finally {
              stream.close();
            }
          } catch (err) {
            wrapUpstreamError(err);
          }
        },
        close(): void {
          if (closed) return;
          closed = true;
          inner.close();
        },
      };
    },
    covers(have: FolioCoversInput, need: FolioCoversInput): FolioCoversResult {
      if (typeof mod.covers === 'function') {
        try {
          return mod.covers(have, need, sdkLib);
        } catch (err) {
          wrapUpstreamError(err);
        }
      }
      return fallbackPureCovers(have, need);
    },
  };
}

function fallbackPureCovers(have: FolioCoversInput, need: FolioCoversInput): FolioCoversResult {
  const haveEpoch = have.formatEpoch ?? 1;
  const needEpoch = need.formatEpoch ?? 1;
  if (have.scope !== need.scope || haveEpoch !== needEpoch) {
    return { covers: false, comparable: false, missing: [], reason: 'binding_mismatch' };
  }
  const missing: FolioMissingDep[] = [];
  const normHave = normalizeVector(have.vector);
  const normNeed = normalizeVector(need.vector);
  for (const actor of Object.keys(normNeed).sort()) {
    const n = normNeed[actor]!;
    const h = Object.prototype.hasOwnProperty.call(normHave, actor) ? normHave[actor]! : 0;
    if (n > h) {
      missing.push({ actor, from: h + 1, through: n });
    }
  }
  return { covers: missing.length === 0, comparable: true, missing };
}

export async function loadFolioEngine(options: LoadFolioEngineOptions = {}): Promise<FolioEngineAdapter> {
  const requireReplication = options.requireReplication ?? true;

  // 1. Explicit SDK module path (option or YURI_FOLIO_SDK_PATH only)
  const sdkPath = resolveAllowedSdkPath(options);
  if (sdkPath) {
    return await loadExplicitUpstreamSdk(
      sdkPath,
      options.folioLibPath ?? process.env.YURI_FOLIO_LIB_PATH,
      requireReplication,
    );
  }

  // 2. Explicit library path (option or YURI_FOLIO_LIB_PATH) or fixed packaged native resource
  const libCandidates = resolveAllowedLibraryPaths(options);
  const existingLib = libCandidates.find((p) => fs.existsSync(p));
  if (!existingLib) {
    throw new FolioAbiError(
      `Unable to locate native Folio library at configured path or packaged native resource. Configure options.folioLibPath / YURI_FOLIO_LIB_PATH or bundle native/<platform>-<arch>/${defaultFolioLibraryFilename()}.`,
      FOLIO_STATUS.ERR_UNSUPPORTED,
    );
  }

  return await loadDirectNativeLib(existingLib, requireReplication);
}

async function loadDirectNativeLib(
  existingLib: string,
  requireReplication: boolean,
): Promise<FolioEngineAdapter> {
  const rawLib = await openRawNativeLib(existingLib);
  const supportsFullReplication = rawLib.hasDeltaTx && rawLib.hasReplication;

  if (requireReplication && !supportsFullReplication) {
    throw new FolioAbiError(
      `Folio library at '${rawLib.path}' is ABI ${rawLib.abiMajor}.${rawLib.abiMinor} (caps=0x${rawLib.capabilities.toString(16)}) and lacks required folio.replication/1 capabilities (DELTA_TX + REPLICATION); refusing to spoof or downgrade`,
      FOLIO_STATUS.ERR_UNSUPPORTED,
    );
  }

  const info: FolioEngineInfo = {
    contract: supportsFullReplication ? FOLIO_CONTRACT_ID : FOLIO_LEGACY_CONTRACT_ID,
    mode: supportsFullReplication ? 'native-ffi-v1.1-replication' : 'native-ffi-v1-legacy',
    abiMajor: rawLib.abiMajor,
    abiMinor: rawLib.abiMinor,
    capabilities: rawLib.capabilities,
    hasDeltaTx: rawLib.hasDeltaTx,
    hasCheckpointStream: rawLib.hasCheckpointStream,
    hasReplication: rawLib.hasReplication,
    hasNativeAuth: rawLib.hasReplication,
    libraryPath: rawLib.path,
  };

  const auth = rawLib.hasReplication ? createNativeAuth(rawLib) : undefined;

  return {
    info,
    auth,
    openScope(scope: string, initialState?: FolioState): FolioScopeHandle {
      if (!scope || scope.length === 0) {
        throw new FolioError(FOLIO_STATUS.ERR_INVALID_ARG, 'scope must be a nonempty string');
      }
      const outHandle = new BigUint64Array(1);
      if (initialState && rawLib.hasDeltaTx && typeof rawLib.symbols.folio_restore_delta === 'function') {
        const reqBytes = encoder.encode(
          JSON.stringify({
            scope,
            formatEpoch: 1,
            state: initialState,
          }),
        );
        const status = Number(
          rawLib.symbols.folio_restore_delta!(
            bufPtr(rawLib.ffi, reqBytes),
            reqBytes.byteLength,
            rawLib.ffi.ptr(outHandle),
          ),
        );
        checkTrap(rawLib, 'folio_restore_delta');
        if (status !== FOLIO_STATUS.OK) {
          throw new FolioError(status, statusMessage(status, 'folio_restore_delta'));
        }
        const handle = new NativeFolioScopeHandle(rawLib, scope, outHandle[0]!, initialState);
        handle.readState();
        return handle;
      }

      if (initialState) {
        const stateBytes = encoder.encode(JSON.stringify(initialState));
        const status = Number(
          rawLib.symbols.folio_open_with_state!(
            bufPtr(rawLib.ffi, stateBytes),
            stateBytes.byteLength,
            rawLib.ffi.ptr(outHandle),
          ),
        );
        checkTrap(rawLib, 'folio_open_with_state');
        if (status !== FOLIO_STATUS.OK) {
          throw new FolioError(status, statusMessage(status, 'folio_open_with_state'));
        }
        const handle = new NativeFolioScopeHandle(rawLib, scope, outHandle[0]!, initialState);
        handle.readState();
        return handle;
      }

      const scopeBytes = encoder.encode(scope);
      const status = Number(
        rawLib.symbols.folio_open!(
          bufPtr(rawLib.ffi, scopeBytes),
          scopeBytes.byteLength,
          rawLib.ffi.ptr(outHandle),
        ),
      );
      checkTrap(rawLib, 'folio_open');
      if (status !== FOLIO_STATUS.OK) {
        throw new FolioError(status, statusMessage(status, 'folio_open'));
      }
      return new NativeFolioScopeHandle(rawLib, scope, outHandle[0]!, {
        scope,
        vector: {},
        heads: {},
      });
    },

    covers(have: FolioCoversInput, need: FolioCoversInput): FolioCoversResult {
      if (rawLib.hasReplication && typeof rawLib.symbols.folio_covers === 'function') {
        const { status, json } = callOneshotJson(rawLib, 'folio_covers', {
          have: {
            scope: have.scope,
            formatEpoch: have.formatEpoch ?? 1,
            vector: normalizeVector(have.vector),
          },
          need: {
            scope: need.scope,
            formatEpoch: need.formatEpoch ?? 1,
            vector: normalizeVector(need.vector),
          },
        });
        if (status !== FOLIO_STATUS.OK) {
          throw new FolioError(status, String(json.error ?? statusMessage(status, 'folio_covers')));
        }
        return {
          covers: Boolean(json.covers),
          comparable: Boolean(json.comparable),
          missing: Array.isArray(json.missing) ? (json.missing as FolioMissingDep[]) : [],
          ...(typeof json.reason === 'string' ? { reason: json.reason } : {}),
        };
      }
      return fallbackPureCovers(have, need);
    },

    importCheckpoint(
      manifest: FolioCheckpointManifest,
      parts: ReadonlyMap<string, Uint8Array>,
      opts?: FolioCheckpointInstallOptions & { readonly currentVector?: FolioVector },
    ): FolioScopeHandle {
      if (
        !rawLib.hasCheckpointStream ||
        typeof rawLib.symbols.folio_checkpoint_import_begin !== 'function'
      ) {
        throw new FolioAbiError(
          'Folio library lacks FOLIO_CAP_CHECKPOINT_STREAM capability',
          FOLIO_STATUS.ERR_UNSUPPORTED,
        );
      }

      const manBytes = encoder.encode(JSON.stringify(manifest));
      const optsObj: Record<string, unknown> = {
        scope: manifest.scope,
        formatEpoch: opts?.formatEpoch ?? 1,
        allowIncomparable: opts?.allowIncomparable ?? false,
      };
      if (opts?.policyEpoch !== undefined) optsObj.policyEpoch = opts.policyEpoch;
      if (opts?.maxBytes !== undefined) optsObj.maxBytes = opts.maxBytes;
      if (opts?.trustedSigners !== undefined) optsObj.trustedSigners = opts.trustedSigners;
      if (opts?.currentVector !== undefined) optsObj.currentVector = normalizeVector(opts.currentVector);
      const optsBytes = encoder.encode(JSON.stringify(optsObj));

      const outStream = new BigUint64Array(1);
      const beginStatus = Number(
        rawLib.symbols.folio_checkpoint_import_begin!(
          bufPtr(rawLib.ffi, manBytes),
          manBytes.byteLength,
          bufPtr(rawLib.ffi, optsBytes),
          optsBytes.byteLength,
          rawLib.ffi.ptr(outStream),
        ),
      );
      checkTrap(rawLib, 'folio_checkpoint_import_begin');
      if (beginStatus !== FOLIO_STATUS.OK) {
        throw new FolioError(beginStatus, statusMessage(beginStatus, 'folio_checkpoint_import_begin'));
      }

      const streamHandle = outStream[0]!;
      let finished = false;
      try {
        for (let i = 0; i < manifest.parts.length; i += 1) {
          const meta = manifest.parts[i]!;
          const bytes = parts.get(meta.partId);
          if (!bytes) {
            throw new FolioError(
              FOLIO_STATUS.ERR_CORRUPT_CHECKPOINT,
              `missing checkpoint part '${meta.partId}'`,
            );
          }
          const partIdBytes = encoder.encode(meta.partId);
          const partStatus = Number(
            rawLib.symbols.folio_checkpoint_import_part!(
              streamHandle,
              BigInt(i),
              bufPtr(rawLib.ffi, partIdBytes),
              partIdBytes.byteLength,
              bufPtr(rawLib.ffi, bytes),
              bytes.byteLength,
            ),
          );
          checkTrap(rawLib, 'folio_checkpoint_import_part');
          if (partStatus !== FOLIO_STATUS.OK) {
            throw new FolioError(partStatus, statusMessage(partStatus, 'folio_checkpoint_import_part'));
          }
        }

        const outReplicaHandle = new BigUint64Array(1);
        const finishStatus = Number(
          rawLib.symbols.folio_checkpoint_import_finish!(streamHandle, rawLib.ffi.ptr(outReplicaHandle)),
        );
        checkTrap(rawLib, 'folio_checkpoint_import_finish');
        if (finishStatus !== FOLIO_STATUS.OK) {
          throw new FolioError(finishStatus, statusMessage(finishStatus, 'folio_checkpoint_import_finish'));
        }
        finished = true;

        const handle = new NativeFolioScopeHandle(rawLib, manifest.scope, outReplicaHandle[0]!, {
          scope: manifest.scope,
          vector: {},
          heads: {},
        });
        handle.readState();
        return handle;
      } finally {
        if (!finished) {
          rawLib.symbols.folio_checkpoint_close!(streamHandle);
          checkTrap(rawLib, 'folio_checkpoint_close');
        }
      }
    },
  };
}

export {
  FOLIO_ABI_MAJOR,
  FOLIO_CAPS,
  FOLIO_CONTRACT_ID,
  FOLIO_LEGACY_CONTRACT_ID,
  FOLIO_STATUS,
  FolioAbiError,
  FolioError,
  FolioTrapError,
};
