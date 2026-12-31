import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SwarmNetworkError, type SwarmNetworkErrorCode } from './errors.ts';
import {
  TANDEM_CAP_BITS,
  TANDEM_EXPECTED_ABI_MAJOR,
  TANDEM_REQUIRED_CAPABILITIES,
  type TandemCapability,
  type TandemSdkDriver,
  type TandemSdkInfo,
} from './sdk-types.ts';

export interface TandemSdkLoadSuccess {
  readonly ok: true;
  readonly driver: TandemSdkDriver;
  readonly source: string;
  readonly nativeLibPath?: string;
}

export interface TandemSdkLoadFailure {
  readonly ok: false;
  readonly reason: SwarmNetworkErrorCode;
  readonly message: string;
}

export type TandemSdkLoadResult = TandemSdkLoadSuccess | TandemSdkLoadFailure;

export type TandemSdkLoader = (options: {
  readonly sdkModulePath?: string;
  readonly nativeLibraryPath?: string;
}) => Promise<TandemSdkLoadResult>;

export function parseCapabilities(raw: readonly TandemCapability[] | bigint | undefined): readonly TandemCapability[] {
  if (!raw) return [];
  if (typeof raw === 'bigint') {
    const out: TandemCapability[] = [];
    for (const [name, bit] of Object.entries(TANDEM_CAP_BITS) as Array<[TandemCapability, bigint]>) {
      if ((raw & bit) === bit) out.push(name);
    }
    return out;
  }
  return [...raw];
}

export function validateSdkDriver(
  driver: TandemSdkDriver,
  options: { readonly useSystemVpn?: boolean } = {},
):
  | {
      readonly ok: true;
      readonly abiVersion?: { readonly major: number; readonly minor: number };
      readonly capabilities: readonly TandemCapability[];
    }
  | {
      readonly ok: false;
      readonly reason: SwarmNetworkErrorCode;
      readonly message: string;
    } {
  if (options.useSystemVpn === true) {
    return {
      ok: false,
      reason: 'vpn_prohibited',
      message: 'Yuri embedded networking strictly prohibits system VPN or TUN integration',
    };
  }

  const info: TandemSdkInfo | undefined = driver.info;
  if (!info) {
    return {
      ok: true,
      capabilities: TANDEM_REQUIRED_CAPABILITIES,
    };
  }

  if (info.vpnRequired || info.usesTun) {
    return {
      ok: false,
      reason: 'vpn_prohibited',
      message: 'Tandem SDK reports VPN or TUN dependency which is prohibited in embedded mode',
    };
  }

  if (info.abiMajor !== TANDEM_EXPECTED_ABI_MAJOR) {
    return {
      ok: false,
      reason: 'abi_incompatible',
      message: `Incompatible Tandem SDK ABI major version: expected ${TANDEM_EXPECTED_ABI_MAJOR}, got ${info.abiMajor}`,
    };
  }

  const caps = parseCapabilities(info.capabilities);
  const missing = TANDEM_REQUIRED_CAPABILITIES.filter((cap) => !caps.includes(cap));
  if (missing.length > 0) {
    return {
      ok: false,
      reason: 'unsupported',
      message: `Tandem SDK missing required capabilities: ${missing.join(', ')}`,
    };
  }

  return {
    ok: true,
    abiVersion: { major: info.abiMajor, minor: info.abiMinor },
    capabilities: caps,
  };
}

/**
 * Resolves Tandem Bun SDK binding ONLY from:
 * 1. Explicit configuration (`sdkModulePath` option or explicit env `YURI_TANDEM_SDK_PATH` / `TANDEM_SDK_PATH`), or
 * 2. Fixed trusted packaged locations inside this gateway distribution (`vendor/tandem/network.*` or installed `@tandem/sdk/network`).
 *
 * Strictly NEVER searches `process.cwd()`, arbitrary ancestor directories, or sibling repositories.
 */
function resolveCandidateSdkModulePaths(explicitPath?: string): string[] {
  if (explicitPath) {
    return [path.resolve(explicitPath)];
  }

  const candidates: string[] = [];
  if (process.env.YURI_TANDEM_SDK_PATH) {
    candidates.push(path.resolve(process.env.YURI_TANDEM_SDK_PATH));
  }
  if (process.env.TANDEM_SDK_PATH) {
    candidates.push(path.resolve(process.env.TANDEM_SDK_PATH));
  }

  let here: string | null;
  try {
    here = path.dirname(fileURLToPath(import.meta.url));
  } catch {
    here = null;
  }

  if (here) {
    // Fixed trusted packaged vendor path inside gateway bundle only (never leaving the gateway package)
    candidates.push(
      path.resolve(here, 'vendor/tandem/network.mjs'),
      path.resolve(here, 'vendor/tandem/network.js'),
    );
  }

  try {
    const req = createRequire(import.meta.url);
    for (const specifier of ['@tandem/sdk/network', '@yuriai/tandem-sdk/network']) {
      try {
        candidates.push(req.resolve(specifier));
      } catch {
        // Optional packaged dependency not installed
      }
    }
  } catch {
    // Ignore in non-file bundle contexts
  }

  return candidates;
}

/**
 * Resolves Tandem native shared library ONLY from:
 * 1. Explicit configuration (`nativeLibraryPath` or explicit env `YURI_TANDEM_NATIVE_LIB` / `TANDEM_SDK_LIB_PATH`), or
 * 2. Fixed trusted packaged native directory inside the gateway bundle (`native/<platform>-<arch>/libtandem_sdk.*`)
 *    or installed platform package (`@tandem/sdk-<platform>-<arch>`).
 *
 * Strictly NEVER searches `process.cwd()`, arbitrary ancestor directories, or sibling repositories.
 */
export function resolveCandidateNativeLibPath(explicitPath?: string): string | undefined {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    return fs.existsSync(resolved) ? resolved : undefined;
  }

  const ext = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  const prefix = process.platform === 'win32' ? '' : 'lib';
  const filename = `${prefix}tandem_sdk.${ext}`;
  const platformKey = `${process.platform}-${process.arch}`;

  const candidates: string[] = [];
  if (process.env.YURI_TANDEM_NATIVE_LIB) candidates.push(path.resolve(process.env.YURI_TANDEM_NATIVE_LIB));
  if (process.env.TANDEM_SDK_LIB_PATH) candidates.push(path.resolve(process.env.TANDEM_SDK_LIB_PATH));

  let here: string | null;
  try {
    here = path.dirname(fileURLToPath(import.meta.url));
  } catch {
    here = null;
  }
  if (here) {
    // Fixed packaged native directories inside the compiled gateway distribution (matches native-engine.ts)
    candidates.push(
      path.resolve(here, 'native', platformKey, filename),
      path.resolve(here, '../native', platformKey, filename),
      path.resolve(here, '../../native', platformKey, filename),
    );
  }

  try {
    const req = createRequire(import.meta.url);
    const pkgNames =
      process.platform === 'linux'
        ? [`@tandem/sdk-${platformKey}-gnu`, `@tandem/sdk-${platformKey}`]
        : [`@tandem/sdk-${platformKey}`];
    for (const pkgName of pkgNames) {
      try {
        const pkgJson = req.resolve(`${pkgName}/package.json`);
        candidates.push(path.join(path.dirname(pkgJson), filename));
      } catch {
        // Optional platform package not installed
      }
    }
  } catch {
    // Ignore in non-file bundle contexts
  }

  return candidates.find((candidate) => fs.existsSync(candidate));
}

function adaptLoadedModule(mod: Record<string, unknown>, source: string): TandemSdkDriver {
  const tandemExport = mod.Tandem as
    | {
        open?: TandemSdkDriver['open'];
        abiMajor?: number;
        abiMinor?: number;
        capabilities?: readonly TandemCapability[] | bigint;
        info?: TandemSdkInfo;
        vpnRequired?: boolean;
        usesTun?: boolean;
      }
    | undefined;

  const openFn =
    typeof tandemExport?.open === 'function'
      ? tandemExport.open.bind(tandemExport)
      : typeof mod.open === 'function'
        ? (mod.open as TandemSdkDriver['open'])
        : null;

  if (!openFn) {
    throw new SwarmNetworkError({
      code: 'unsupported',
      message: `Loaded Tandem SDK module (${path.basename(source)}) does not export Tandem.open()`,
    });
  }

  const rawAbiMajor =
    tandemExport?.info?.abiMajor ??
    tandemExport?.abiMajor ??
    (typeof mod.TANDEM_ABI_MAJOR === 'number' ? mod.TANDEM_ABI_MAJOR : undefined);
  const rawAbiMinor =
    tandemExport?.info?.abiMinor ??
    tandemExport?.abiMinor ??
    (typeof mod.TANDEM_ABI_MINOR === 'number' ? mod.TANDEM_ABI_MINOR : 0);
  const rawCaps =
    tandemExport?.info?.capabilities ??
    tandemExport?.capabilities ??
    (typeof mod.TANDEM_CAPABILITIES === 'bigint' || Array.isArray(mod.TANDEM_CAPABILITIES)
      ? (mod.TANDEM_CAPABILITIES as bigint | readonly TandemCapability[])
      : undefined);

  const info: TandemSdkInfo | undefined =
    rawAbiMajor !== undefined && rawCaps !== undefined
      ? {
          abiMajor: rawAbiMajor,
          abiMinor: rawAbiMinor,
          capabilities: rawCaps,
          vpnRequired: tandemExport?.info?.vpnRequired ?? tandemExport?.vpnRequired,
          usesTun: tandemExport?.info?.usesTun ?? tandemExport?.usesTun,
        }
      : undefined;

  return {
    ...(info ? { info } : {}),
    open: openFn,
  };
}

/**
 * Loads the real Tandem Bun SDK binding strictly from explicit config or fixed trusted packaged paths.
 * Never searches process.cwd(), ancestor directories, or sibling repos; never spawns external processes,
 * never falls back to VPN, and never synthesizes a fake connection.
 */
export const loadTandemSdk: TandemSdkLoader = async ({ sdkModulePath, nativeLibraryPath }) => {
  const candidates = resolveCandidateSdkModulePaths(sdkModulePath);
  const foundPath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!foundPath) {
    return {
      ok: false,
      reason: 'sdk_unavailable',
      message: 'Tandem embedded network SDK binding not found',
    };
  }

  try {
    const imported = (await import(/* @vite-ignore */ pathToFileURL(foundPath).href)) as Record<string, unknown>;
    const driver = adaptLoadedModule(imported, foundPath);
    const nativeLibPath = resolveCandidateNativeLibPath(nativeLibraryPath);
    return {
      ok: true,
      driver,
      source: foundPath,
      ...(nativeLibPath ? { nativeLibPath } : {}),
    };
  } catch (error) {
    if (error instanceof SwarmNetworkError) {
      return { ok: false, reason: error.code, message: error.message };
    }
    return {
      ok: false,
      reason: 'sdk_unavailable',
      message: error instanceof Error ? error.message : 'Failed to load Tandem SDK binding',
    };
  }
};
