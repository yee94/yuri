import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_SWARM_SDKS_LOCKFILE = path.join(__dirname, 'swarm-sdks.lock.json');
export const SWARM_SDKS_MANIFEST_REL_PATH = 'vendor/swarm-sdks.manifest.json';
export const TANDEM_BUILD_PROFILE_REL_PATH = 'vendor/tandem/profile.json';
export const GATEWAY_DIST_MARKER_FILENAME = '.yuri-gateway-dist';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_ARTIFACT_BYTES = 200 * 1024 * 1024;
const MAX_PACKAGED_PROFILE_BYTES = 64 * 1024;
const MAX_HTTP_REDIRECTS = 5;
const ALLOWED_TANDEM_PROFILE_KEYS = new Set(['directoryUrl', 'issuerId', 'relayUrl']);
const FORBIDDEN_NON_BUILD_ENTRIES = new Set(['.git', 'package.json', 'node_modules', 'src']);

export const SWARM_SDK_SPECS = Object.freeze({
  tandem: Object.freeze({
    id: 'tandem',
    contract: 'tandem.network/1',
    abiMajor: 1,
    bundleRelPath: 'vendor/tandem/network.mjs',
    defaultSourceEntryRelPaths: ['sdk/network.ts', 'network.mjs'],
    nativeFilename(platform) {
      if (platform === 'darwin') return 'libtandem_sdk.dylib';
      if (platform === 'linux') return 'libtandem_sdk.so';
      if (platform === 'win32') return 'tandem_sdk.dll';
      throw new Error(`[swarm-sdks] Unsupported target platform for Tandem native library: ${platform}`);
    },
  }),
  folio: Object.freeze({
    id: 'folio',
    contract: 'folio.replication/1',
    abiMajor: 1,
    bundleRelPath: 'vendor/folio/replication.mjs',
    defaultSourceEntryRelPaths: ['sdk/replication.ts', 'replication.mjs'],
    nativeFilename(platform) {
      if (platform === 'darwin') return 'libfolio.dylib';
      if (platform === 'linux') return 'libfolio.so';
      if (platform === 'win32') return 'folio.dll';
      throw new Error(`[swarm-sdks] Unsupported target platform for Folio native library: ${platform}`);
    },
  }),
});

export function isTruthyEnv(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function isLoopbackHostname(hostname) {
  const normalized = String(hostname ?? '').trim().toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1' || normalized === '[::1]';
}

export function parseSwarmTargetKey(rawKey) {
  const key = String(rawKey ?? '').trim();
  const parts = key.split('-');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`[swarm-sdks] Invalid target key "${key}"; expected "<platform>-<arch>"`);
  }
  return { platform: parts[0], arch: parts[1], key };
}

export function parseSwarmTarget(env = process.env) {
  const explicitTarget = String(env.YURI_SWARM_TARGET ?? '').trim();
  if (explicitTarget) {
    try {
      return parseSwarmTargetKey(explicitTarget);
    } catch {
      throw new Error(`[swarm-sdks] Invalid YURI_SWARM_TARGET "${explicitTarget}"; expected "<platform>-<arch>"`);
    }
  }
  const platform = String(env.YURI_SWARM_TARGET_PLATFORM ?? '').trim() || process.platform;
  const arch = String(env.YURI_SWARM_TARGET_ARCH ?? '').trim() || process.arch;
  return { platform, arch, key: `${platform}-${arch}` };
}

export async function sha256File(filePath) {
  const bytes = await fs.readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

export function assertValidSha256(value, label) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normalized)) {
    throw new Error(`[swarm-sdks] Invalid SHA-256 hex for ${label}: expected 64 lowercase hex characters`);
  }
  return normalized;
}

async function fileExists(filePath) {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

export function assertAllowedArtifactUrl(rawUrl, label) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`[swarm-sdks] Invalid URL for ${label}: ${rawUrl}`);
  }
  if (parsed.protocol === 'https:' || parsed.protocol === 'file:') {
    return parsed;
  }
  if (
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === '::1' || parsed.hostname === '[::1]')
  ) {
    return parsed;
  }
  throw new Error(`[swarm-sdks] Refusing insecure artifact URL protocol "${parsed.protocol}" for ${label}`);
}

export function assertSafeRelativeArchivePath(rawPath, label) {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`[swarm-sdks] Unsafe absolute path "${rawPath}" in ${label}`);
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`[swarm-sdks] Unsafe path traversal "${rawPath}" in ${label}`);
  }
  return normalized;
}

function isSameOrAncestorPath(candidateDir, protectedDir) {
  const rel = path.relative(candidateDir, protectedDir);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

async function canonicalizeIfExists(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

async function hasValidGatewayDistMarker(dirPath) {
  const markerPath = path.join(dirPath, GATEWAY_DIST_MARKER_FILENAME);
  try {
    const stat = await fs.lstat(markerPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const parsed = JSON.parse(await fs.readFile(markerPath, 'utf8'));
    return parsed?.marker === 'yuri-gateway-dist' && parsed?.schemaVersion === 1;
  } catch {
    return false;
  }
}

/**
 * Safely prepares a Gateway build output directory while preventing accidental recursive deletion
 * of arbitrary user directories, symlinks, system/home/temp roots, or repository directories.
 */
export async function prepareSafeGatewayOutDir(outDir, { defaultOutDir, protectedDirs = [] } = {}) {
  if (typeof outDir !== 'string' || !outDir.trim()) {
    throw new Error('[build-gateway] Output directory must be a non-empty path');
  }
  const resolved = path.resolve(outDir);
  if (path.dirname(resolved) === resolved) {
    throw new Error(`[build-gateway] Refusing to use filesystem root as --out directory: ${resolved}`);
  }

  const resolvedDefault = defaultOutDir ? path.resolve(defaultOutDir) : null;
  const isDefaultOutDir = resolvedDefault !== null && resolved === resolvedDefault;

  const resolvedReal = await canonicalizeIfExists(resolved);
  const tmpDirRaw = path.resolve(os.tmpdir());
  const tmpDirReal = await canonicalizeIfExists(tmpDirRaw);
  const homeDirRaw = path.resolve(os.homedir());
  const homeDirReal = await canonicalizeIfExists(homeDirRaw);

  if (!isDefaultOutDir) {
    if (
      path.dirname(resolvedReal) === resolvedReal ||
      resolved === tmpDirRaw ||
      resolved === tmpDirReal ||
      resolvedReal === tmpDirRaw ||
      resolvedReal === tmpDirReal
    ) {
      throw new Error(`[build-gateway] Refusing to use protected root as --out directory: ${resolved}`);
    }

    const guardDirs = new Set([homeDirRaw, homeDirReal]);
    for (const dir of protectedDirs) {
      if (dir) {
        guardDirs.add(path.resolve(dir));
        guardDirs.add(await canonicalizeIfExists(dir));
      }
    }
    for (const guarded of guardDirs) {
      if (isSameOrAncestorPath(resolved, guarded) || isSameOrAncestorPath(resolvedReal, guarded)) {
        throw new Error(
          `[build-gateway] Refusing to write/clean protected or ancestor directory via --out: ${resolved}`,
        );
      }
    }
  }

  let lstat = null;
  try {
    lstat = await fs.lstat(resolved);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  if (lstat) {
    if (lstat.isSymbolicLink()) {
      throw new Error(`[build-gateway] Refusing to clean symlink --out target: ${resolved}`);
    }
    if (!lstat.isDirectory()) {
      throw new Error(`[build-gateway] Refusing to overwrite non-directory --out target: ${resolved}`);
    }

    const entries = await fs.readdir(resolved);
    if (entries.length > 0 && !isDefaultOutDir) {
      for (const name of entries) {
        if (FORBIDDEN_NON_BUILD_ENTRIES.has(name)) {
          throw new Error(
            `[build-gateway] Refusing to clean non-build directory containing "${name}" via --out: ${resolved}`,
          );
        }
      }
      const marked = await hasValidGatewayDistMarker(resolved);
      if (!marked) {
        throw new Error(
          `[build-gateway] Refusing to recursively delete non-empty directory that is not an empty or previously generated Yuri gateway dist directory: ${resolved}`,
        );
      }
    }

    for (const name of entries) {
      await fs.rm(path.join(resolved, name), { recursive: true, force: true });
    }
  } else {
    await fs.mkdir(resolved, { recursive: true });
  }

  await fs.writeFile(
    path.join(resolved, GATEWAY_DIST_MARKER_FILENAME),
    `${JSON.stringify({ marker: 'yuri-gateway-dist', schemaVersion: 1 })}\n`,
    'utf8',
  );
  return resolved;
}

function validateTandemProfileUrl(
  rawUrl,
  fieldName,
  allowedSecureProtocols,
  allowedLoopbackProtocols,
  { stripTrailingSlashes = false } = {},
) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error(`[swarm-sdks] Tandem build profile "${fieldName}" must be a non-empty string`);
  }
  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`[swarm-sdks] Tandem build profile "${fieldName}" is not a valid URL`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`[swarm-sdks] Tandem build profile "${fieldName}" must not contain embedded userinfo credentials`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      `[swarm-sdks] Tandem build profile "${fieldName}" must not include query parameters or fragments (prevents embedded credentials)`,
    );
  }
  const isAllowedSecure = allowedSecureProtocols.includes(parsed.protocol);
  const isAllowedLoopback =
    allowedLoopbackProtocols.includes(parsed.protocol) && isLoopbackHostname(parsed.hostname);
  if (!isAllowedSecure && !isAllowedLoopback) {
    throw new Error(
      `[swarm-sdks] Tandem build profile "${fieldName}" must use ${allowedSecureProtocols.join('/')} or loopback ${allowedLoopbackProtocols.join('/')} (got "${parsed.protocol}" for host "${parsed.hostname}")`,
    );
  }
  return stripTrailingSlashes ? trimmed.replace(/\/+$/, '') : trimmed;
}

/**
 * Validates and normalizes the build-time Tandem profile JSON (`vendor/tandem/profile.json`).
 * Strictly allows ONLY `directoryUrl`, `issuerId`, and optional `relayUrl`; enforces HTTPS/WSS or loopback
 * (matching `packages/gateway/src/domains/swarm/network/profile.ts`) and forbids any credentials or unknown fields.
 */
export function validateTandemBuildProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('[swarm-sdks] Tandem build profile must be a JSON object');
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TANDEM_PROFILE_KEYS.has(key)) {
      throw new Error(
        `[swarm-sdks] Tandem build profile contains disallowed field "${key}"; only directoryUrl, issuerId, and relayUrl are allowed`,
      );
    }
  }

  const directoryUrl = validateTandemProfileUrl(raw.directoryUrl, 'directoryUrl', ['https:'], ['http:'], {
    stripTrailingSlashes: true,
  });
  if (typeof raw.issuerId !== 'string' || !SHA256_HEX_RE.test(raw.issuerId.trim())) {
    throw new Error(
      '[swarm-sdks] Tandem build profile "issuerId" must be a 64-character lowercase hex Ed25519 public key',
    );
  }
  const issuerId = raw.issuerId.trim();

  const normalized = { directoryUrl, issuerId };
  if (raw.relayUrl !== undefined) {
    normalized.relayUrl = validateTandemProfileUrl(
      raw.relayUrl,
      'relayUrl',
      ['wss:', 'https:'],
      ['ws:', 'http:'],
    );
  }
  return normalized;
}

/**
 * Reads and validates `YURI_TANDEM_BUILD_PROFILE` without writing any files.
 * Allows build entrypoints to fail closed BEFORE touching output directories.
 */
export async function readTandemBuildProfile(env = process.env) {
  const rawProfilePath = String(env.YURI_TANDEM_BUILD_PROFILE ?? '').trim();
  if (!rawProfilePath) {
    return {
      configured: false,
      sourcePath: null,
      profile: null,
      serialized: null,
      sha256: null,
    };
  }

  const sourcePath = path.resolve(rawProfilePath);
  let stat;
  try {
    stat = await fs.stat(sourcePath);
  } catch {
    throw new Error(`[swarm-sdks] YURI_TANDEM_BUILD_PROFILE file not found: ${sourcePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`[swarm-sdks] YURI_TANDEM_BUILD_PROFILE must reference a regular file: ${sourcePath}`);
  }
  if (stat.size > MAX_PACKAGED_PROFILE_BYTES) {
    throw new Error(
      `[swarm-sdks] YURI_TANDEM_BUILD_PROFILE exceeds 64 KiB size limit (${MAX_PACKAGED_PROFILE_BYTES} bytes): ${sourcePath}`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(sourcePath, 'utf8'));
  } catch (error) {
    throw new Error(
      `[swarm-sdks] Failed to parse YURI_TANDEM_BUILD_PROFILE JSON (${sourcePath}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const profile = validateTandemBuildProfile(parsed);
  const serialized = `${JSON.stringify(profile, null, 2)}\n`;
  const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');

  return {
    configured: true,
    sourcePath,
    profile,
    serialized,
    sha256,
  };
}

/**
 * Stages `vendor/tandem/profile.json` from the explicit file path in `YURI_TANDEM_BUILD_PROFILE`.
 * When unset, preserves dev build cleanly without creating a profile file.
 */
export async function stageTandemBuildProfile({ outDir, env = process.env, prevalidated = null } = {}) {
  const resolved = prevalidated ?? (await readTandemBuildProfile(env));
  if (!resolved.configured) {
    return {
      mode: 'skipped',
      reason: 'unconfigured',
      profile: null,
      relPath: null,
      path: null,
      sha256: null,
    };
  }
  if (!outDir) {
    throw new Error('[swarm-sdks] outDir is required to stage Tandem build profile');
  }

  const targetPath = path.join(path.resolve(outDir), TANDEM_BUILD_PROFILE_REL_PATH);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, resolved.serialized, 'utf8');

  return {
    mode: 'staged',
    profile: resolved.profile,
    relPath: TANDEM_BUILD_PROFILE_REL_PATH,
    path: targetPath,
    sha256: resolved.sha256,
  };
}

export function validateReleaseArtifactEntry(entry, label) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`[swarm-sdks] Missing artifact object for ${label}`);
  }
  assertAllowedArtifactUrl(entry.url, label);
  const sha256 = assertValidSha256(entry.sha256, label);
  const format = entry.format ?? 'file';
  if (format !== 'file' && format !== 'tar.gz' && format !== 'tgz') {
    throw new Error(`[swarm-sdks] Unsupported artifact format "${format}" for ${label}`);
  }
  if ((format === 'tar.gz' || format === 'tgz') && (typeof entry.entry !== 'string' || !entry.entry.trim())) {
    throw new Error(`[swarm-sdks] Archive artifact ${label} must declare a non-empty relative "entry" path`);
  }
  const safeEntry =
    typeof entry.entry === 'string' && entry.entry.trim()
      ? assertSafeRelativeArchivePath(entry.entry.trim(), label)
      : undefined;
  const entrySha256 =
    entry.entrySha256 !== undefined ? assertValidSha256(entry.entrySha256, `${label}.entrySha256`) : undefined;
  return {
    url: entry.url,
    sha256,
    format,
    ...(safeEntry ? { entry: safeEntry } : {}),
    ...(entrySha256 ? { entrySha256 } : {}),
    ...(typeof entry.filename === 'string' && entry.filename.trim() ? { filename: entry.filename.trim() } : {}),
  };
}

export async function readSwarmSdksLockfile(lockfilePath = DEFAULT_SWARM_SDKS_LOCKFILE) {
  const raw = await fs.readFile(lockfilePath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1) {
    throw new Error(`[swarm-sdks] Unsupported lockfile schemaVersion in ${lockfilePath}`);
  }
  if (!parsed.sdks || typeof parsed.sdks !== 'object') {
    throw new Error(`[swarm-sdks] Lockfile ${lockfilePath} missing "sdks" object`);
  }
  for (const sdkId of ['tandem', 'folio']) {
    const spec = SWARM_SDK_SPECS[sdkId];
    const entry = parsed.sdks[sdkId];
    if (!entry || typeof entry !== 'object') {
      throw new Error(`[swarm-sdks] Lockfile ${lockfilePath} missing sdks.${sdkId}`);
    }
    if (entry.contract !== spec.contract || entry.abiMajor !== spec.abiMajor) {
      throw new Error(
        `[swarm-sdks] Lockfile sdks.${sdkId} contract/ABI mismatch: expected ${spec.contract} (ABI ${spec.abiMajor})`,
      );
    }
    if (entry.releaseStatus !== 'unreleased' && entry.releaseStatus !== 'locked') {
      throw new Error(`[swarm-sdks] Lockfile sdks.${sdkId} has invalid releaseStatus "${entry.releaseStatus}"`);
    }
    if (entry.releaseStatus === 'locked') {
      if (typeof entry.version !== 'string' || !entry.version.trim()) {
        throw new Error(`[swarm-sdks] Locked sdks.${sdkId} must specify a non-empty version`);
      }
      validateReleaseArtifactEntry(entry.bundle, `sdks.${sdkId}.bundle`);
      if (!entry.native || typeof entry.native !== 'object') {
        throw new Error(`[swarm-sdks] Locked sdks.${sdkId} must specify a native platform map`);
      }
      for (const [platformKey, nativeEntry] of Object.entries(entry.native)) {
        validateReleaseArtifactEntry(nativeEntry, `sdks.${sdkId}.native.${platformKey}`);
      }
    }
    if (entry.mobile !== undefined && entry.mobile !== null) {
      if (typeof entry.mobile !== 'object' || Array.isArray(entry.mobile)) {
        throw new Error(`[swarm-sdks] Lockfile sdks.${sdkId}.mobile must be an object map`);
      }
      for (const [mobilePlatform, mobileEntry] of Object.entries(entry.mobile)) {
        if (mobileEntry !== null && mobileEntry !== undefined) {
          validateReleaseArtifactEntry(mobileEntry, `sdks.${sdkId}.mobile.${mobilePlatform}`);
        }
      }
    }
  }
  return parsed;
}

async function resolveLocalDevSdk(sdkId, env, target) {
  const spec = SWARM_SDK_SPECS[sdkId];
  const prefix = `YURI_SWARM_${sdkId.toUpperCase()}`;
  const rawDir = String(env[`${prefix}_DIR`] ?? '').trim();
  const rawEntry = String(env[`${prefix}_SDK_ENTRY`] ?? '').trim();
  const rawNative = String(env[`${prefix}_NATIVE_LIB`] ?? '').trim();
  const rawSha256 = String(env[`${prefix}_NATIVE_SHA256`] ?? '').trim();

  if (!rawDir && !rawEntry && !rawNative) {
    return null;
  }

  const nativeFilename = spec.nativeFilename(target.platform);
  let entryPath = rawEntry ? path.resolve(rawEntry) : '';
  let nativeLibPath = rawNative ? path.resolve(rawNative) : '';

  if (rawDir) {
    const resolvedDir = path.resolve(rawDir);
    if (!entryPath) {
      for (const rel of spec.defaultSourceEntryRelPaths) {
        const candidate = path.join(resolvedDir, rel);
        if (await fileExists(candidate)) {
          entryPath = candidate;
          break;
        }
      }
      if (!entryPath) {
        entryPath = path.join(resolvedDir, spec.defaultSourceEntryRelPaths[0]);
      }
    }
    if (!nativeLibPath) {
      nativeLibPath = path.join(resolvedDir, 'build', nativeFilename);
    }
  }

  if (!entryPath || !(await fileExists(entryPath))) {
    throw new Error(
      `[swarm-sdks] Local dev ${sdkId} SDK entry not found: ${entryPath || `(set ${prefix}_DIR or ${prefix}_SDK_ENTRY)`}`,
    );
  }
  if (!nativeLibPath || !(await fileExists(nativeLibPath))) {
    throw new Error(
      `[swarm-sdks] Local dev ${sdkId} native library not found: ${nativeLibPath || `(set ${prefix}_DIR or ${prefix}_NATIVE_LIB)`}`,
    );
  }

  const actualNativeSha256 = await sha256File(nativeLibPath);

  if (rawSha256) {
    const expected = assertValidSha256(rawSha256, `${prefix}_NATIVE_SHA256`);
    if (actualNativeSha256 !== expected) {
      throw new Error(
        `[swarm-sdks] Local dev ${sdkId} native library SHA-256 mismatch: expected ${expected}, got ${actualNativeSha256}`,
      );
    }
  }

  if (sdkId === 'tandem' && rawDir && isTruthyEnv(env.YURI_SWARM_VERIFY_LOCAL_MANIFEST)) {
    const manifestPath = path.join(path.resolve(rawDir), 'build', 'tandem-sdk-manifest.json');
    if (await fileExists(manifestPath)) {
      const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      if (manifest.artifact === path.basename(nativeLibPath) && typeof manifest.sha256 === 'string') {
        const expected = assertValidSha256(manifest.sha256, 'tandem-sdk-manifest.json sha256');
        if (actualNativeSha256 !== expected) {
          throw new Error(
            `[swarm-sdks] Local dev tandem native library does not match tandem-sdk-manifest.json SHA-256: expected ${expected}, got ${actualNativeSha256}`,
          );
        }
      }
    }
  }

  return {
    id: sdkId,
    source: 'local-dev',
    version: 'local-dev',
    contract: spec.contract,
    abiMajor: spec.abiMajor,
    entryPath,
    nativeLibPath,
    nativeSha256: actualNativeSha256,
  };
}

/**
 * Resolves Tandem & Folio SDK sources strictly from:
 * 1. Explicit local-dev configuration (`YURI_SWARM_<SDK>_{DIR,SDK_ENTRY,NATIVE_LIB}`), or
 * 2. Hash-locked release artifacts in `swarm-sdks.lock.json`.
 *
 * Strictly NEVER searches `process.cwd()`, ancestor directories, or sibling repositories.
 */
export async function resolveSwarmSdkSources({
  env = process.env,
  target = parseSwarmTarget(env),
  allTargets = isTruthyEnv(env.YURI_SWARM_ALL_TARGETS),
  lockfilePath = String(env.YURI_SWARM_SDKS_LOCKFILE ?? '').trim() || DEFAULT_SWARM_SDKS_LOCKFILE,
  required = isTruthyEnv(env.YURI_SWARM_SDKS_REQUIRED),
} = {}) {
  if (isTruthyEnv(env.YURI_SWARM_SDKS_SKIP)) {
    if (required) {
      throw new Error('[swarm-sdks] Cannot combine YURI_SWARM_SDKS_SKIP=1 with required Swarm SDK packaging');
    }
    return { mode: 'skipped', reason: 'explicitly_skipped', target, targets: [], allTargets: false, tandem: null, folio: null };
  }

  const lock = await readSwarmSdksLockfile(lockfilePath);

  const tandemLocal = await resolveLocalDevSdk('tandem', env, target);
  const folioLocal = await resolveLocalDevSdk('folio', env, target);

  const tandemLocked = lock.sdks.tandem.releaseStatus === 'locked' ? lock.sdks.tandem : null;
  const folioLocked = lock.sdks.folio.releaseStatus === 'locked' ? lock.sdks.folio : null;

  if (!tandemLocal && !folioLocal && !tandemLocked && !folioLocked) {
    if (required) {
      throw new Error(
        `[swarm-sdks] Swarm SDK packaging is required for ${target.key}, but releases are still unreleased in ${path.basename(lockfilePath)} and no explicit local dev artifacts (YURI_SWARM_TANDEM_DIR / YURI_SWARM_FOLIO_DIR) were configured`,
      );
    }
    return { mode: 'skipped', reason: 'unreleased_and_unconfigured', target, targets: [], allTargets: false, tandem: null, folio: null };
  }

  if (!tandemLocal && !tandemLocked) {
    throw new Error(
      `[swarm-sdks] Folio SDK was configured without Tandem SDK for ${target.key}; configure both YURI_SWARM_TANDEM_* and YURI_SWARM_FOLIO_* or lock official releases`,
    );
  }
  if (!folioLocal && !folioLocked) {
    throw new Error(
      `[swarm-sdks] Tandem SDK was configured without Folio SDK for ${target.key}; configure both YURI_SWARM_TANDEM_* and YURI_SWARM_FOLIO_* or lock official releases`,
    );
  }

  if (allTargets && !tandemLocal && !folioLocal && tandemLocked && folioLocked) {
    const candidateKeys = [];
    const seen = new Set();
    const pushKey = (k) => {
      if (typeof k === 'string' && k.trim() && !seen.has(k.trim())) {
        seen.add(k.trim());
        candidateKeys.push(k.trim());
      }
    };
    for (const k of Array.isArray(lock.targetPlatforms) ? lock.targetPlatforms : []) pushKey(k);
    for (const k of Object.keys(tandemLocked.native ?? {})) pushKey(k);
    for (const k of Object.keys(folioLocked.native ?? {})) pushKey(k);

    const selectedTargets = [];
    const tandemNatives = {};
    const folioNatives = {};
    for (const key of candidateKeys) {
      const hasTandem = tandemLocked.native?.[key] !== undefined && tandemLocked.native?.[key] !== null;
      const hasFolio = folioLocked.native?.[key] !== undefined && folioLocked.native?.[key] !== null;
      if (!hasTandem && !hasFolio) continue;
      if (hasTandem !== hasFolio) {
        throw new Error(
          `[swarm-sdks] Asymmetric locked native artifacts for target "${key}": both tandem and folio must be locked together`,
        );
      }
      const parsedTarget = parseSwarmTargetKey(key);
      tandemNatives[key] = validateReleaseArtifactEntry(tandemLocked.native[key], `sdks.tandem.native.${key}`);
      folioNatives[key] = validateReleaseArtifactEntry(folioLocked.native[key], `sdks.folio.native.${key}`);
      selectedTargets.push(parsedTarget);
    }

    if (selectedTargets.length === 0) {
      throw new Error(
        `[swarm-sdks] No locked target platforms found in ${path.basename(lockfilePath)} for --all-targets packaging`,
      );
    }

    const primaryTarget = selectedTargets.find((t) => t.key === target.key) ?? selectedTargets[0];
    return {
      mode: 'staged',
      allTargets: true,
      target: primaryTarget,
      targets: selectedTargets,
      tandem: {
        id: 'tandem',
        source: 'release-locked',
        version: tandemLocked.version,
        contract: tandemLocked.contract,
        abiMajor: tandemLocked.abiMajor,
        bundle: validateReleaseArtifactEntry(tandemLocked.bundle, 'sdks.tandem.bundle'),
        native: tandemNatives[primaryTarget.key],
        natives: tandemNatives,
      },
      folio: {
        id: 'folio',
        source: 'release-locked',
        version: folioLocked.version,
        contract: folioLocked.contract,
        abiMajor: folioLocked.abiMajor,
        bundle: validateReleaseArtifactEntry(folioLocked.bundle, 'sdks.folio.bundle'),
        native: folioNatives[primaryTarget.key],
        natives: folioNatives,
      },
    };
  }

  return {
    mode: 'staged',
    allTargets: false,
    target,
    targets: [target],
    tandem: tandemLocal ?? {
      id: 'tandem',
      source: 'release-locked',
      version: tandemLocked.version,
      contract: tandemLocked.contract,
      abiMajor: tandemLocked.abiMajor,
      bundle: validateReleaseArtifactEntry(tandemLocked.bundle, 'sdks.tandem.bundle'),
      native: validateReleaseArtifactEntry(
        tandemLocked.native[target.key],
        `sdks.tandem.native.${target.key}`,
      ),
    },
    folio: folioLocal ?? {
      id: 'folio',
      source: 'release-locked',
      version: folioLocked.version,
      contract: folioLocked.contract,
      abiMajor: folioLocked.abiMajor,
      bundle: validateReleaseArtifactEntry(folioLocked.bundle, 'sdks.folio.bundle'),
      native: validateReleaseArtifactEntry(
        folioLocked.native[target.key],
        `sdks.folio.native.${target.key}`,
      ),
    },
  };
}

async function fetchUrlFollowingSafeRedirects(initialUrl, label, fetchImpl) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_HTTP_REDIRECTS; hop += 1) {
    assertAllowedArtifactUrl(currentUrl, label);
    const response = await fetchImpl(currentUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(120_000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel?.().catch(() => {});
      if (!location) {
        throw new Error(`[swarm-sdks] Redirect response missing Location header for ${label}`);
      }
      if (hop === MAX_HTTP_REDIRECTS) {
        throw new Error(`[swarm-sdks] Too many HTTP redirects while downloading ${label}`);
      }
      currentUrl = new URL(location, currentUrl).href;
      continue;
    }
    return response;
  }
  throw new Error(`[swarm-sdks] Too many HTTP redirects while downloading ${label}`);
}

export function resolveSwarmSdksCacheDir(env = process.env) {
  return String(env.YURI_SWARM_SDKS_CACHE_DIR ?? '').trim() || path.join(os.tmpdir(), 'yuri-swarm-sdks-cache');
}

export async function fetchVerifiedReleaseArtifact({
  artifact,
  label,
  cacheDir,
  fetchImpl = fetch,
}) {
  const parsedUrl = assertAllowedArtifactUrl(artifact.url, label);
  const ext = artifact.format === 'file' ? path.extname(parsedUrl.pathname) || '.bin' : '.tar.gz';
  // Key cache by content digest so bundle & native pointing at the same release archive download once.
  const cacheName = `sha256-${artifact.sha256}${ext}`;
  const cachedPath = path.join(cacheDir, cacheName);

  await fs.mkdir(cacheDir, { recursive: true });
  if (await fileExists(cachedPath)) {
    const existingSha = await sha256File(cachedPath);
    if (existingSha === artifact.sha256) {
      return cachedPath;
    }
    await fs.rm(cachedPath, { force: true });
  }

  const tmpPath = `${cachedPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    let bytes;
    if (parsedUrl.protocol === 'file:') {
      bytes = await fs.readFile(fileURLToPath(parsedUrl));
    } else {
      const response = await fetchUrlFollowingSafeRedirects(artifact.url, label, fetchImpl);
      if (!response.ok) {
        throw new Error(`[swarm-sdks] Download failed for ${label}: HTTP ${response.status} ${response.statusText}`);
      }
      bytes = Buffer.from(await response.arrayBuffer());
    }

    if (bytes.byteLength > MAX_ARTIFACT_BYTES) {
      throw new Error(`[swarm-sdks] Artifact ${label} exceeds maximum size limit (${MAX_ARTIFACT_BYTES} bytes)`);
    }

    const actualSha = createHash('sha256').update(bytes).digest('hex');
    if (actualSha !== artifact.sha256) {
      throw new Error(
        `[swarm-sdks] Release artifact SHA-256 mismatch for ${label}: expected ${artifact.sha256}, got ${actualSha}`,
      );
    }

    await fs.writeFile(tmpPath, bytes);
    await fs.rename(tmpPath, cachedPath);
    return cachedPath;
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function assertNoEscapingSymlinks(rootDir) {
  const realRoot = await fs.realpath(rootDir);
  async function walk(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const link = await fs.readlink(fullPath);
        const resolved = await fs.realpath(fullPath);
        const rel = path.relative(realRoot, resolved);
        if (path.isAbsolute(link) || rel.startsWith(`..${path.sep}`) || rel === '..') {
          throw new Error(`[swarm-sdks] Refusing escaping symlink in archive: ${path.relative(realRoot, fullPath)}`);
        }
      } else if (entry.isDirectory()) {
        await walk(fullPath);
      }
    }
  }
  await walk(realRoot);
}

export async function extractSafeTarGz(archivePath, destDir, label) {
  const listed = spawnSync('tar', ['-tzf', archivePath], { encoding: 'utf8' });
  if (listed.status !== 0) {
    throw new Error(`[swarm-sdks] Failed to inspect archive ${label}: ${(listed.stderr || listed.stdout || '').trim()}`);
  }
  const entries = (listed.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const item of entries) {
    if (item === '.' || item === './') continue;
    assertSafeRelativeArchivePath(item, label);
  }
  await fs.mkdir(destDir, { recursive: true });
  const extracted = spawnSync('tar', ['-xzf', archivePath, '-C', destDir], { encoding: 'utf8' });
  if (extracted.status !== 0) {
    throw new Error(
      `[swarm-sdks] Failed to extract archive ${label}: ${(extracted.stderr || extracted.stdout || '').trim()}`,
    );
  }
  await assertNoEscapingSymlinks(destDir);
}

const ARCHIVE_COMPLETE_MARKER = '.yuri-archive-complete.json';

async function verifyExtractedEntry(extractDir, entry, entrySha256, label) {
  const safeEntry = assertSafeRelativeArchivePath(entry, label);
  const resolved = path.resolve(extractDir, safeEntry);
  const rel = path.relative(extractDir, resolved);
  if (rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) {
    throw new Error(`[swarm-sdks] Archive entry "${entry}" escapes extraction root for ${label}`);
  }
  let stat;
  try {
    stat = await fs.lstat(resolved);
  } catch {
    throw new Error(`[swarm-sdks] Expected archive entry "${entry}" not found in ${label}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`[swarm-sdks] Expected regular file archive entry "${entry}" in ${label}`);
  }
  if (entrySha256) {
    const expected = assertValidSha256(entrySha256, `${label}.entrySha256`);
    const actualEntrySha = await sha256File(resolved);
    if (actualEntrySha !== expected) {
      throw new Error(
        `[swarm-sdks] Extracted archive entry SHA-256 mismatch for ${label} (${entry}): expected ${expected}, got ${actualEntrySha}`,
      );
    }
  }
  return resolved;
}

/**
 * Safely extracts a SHA-256 verified `.tar.gz` archive into a content-addressed cache directory
 * with atomic rename and completion marker, reusing existing verified extractions across builds.
 */
export async function extractVerifiedTarGzCached({
  archivePath,
  sha256,
  entry,
  entrySha256,
  cacheDir,
  label,
}) {
  const verifiedSha = assertValidSha256(sha256, label);
  const safeEntry = assertSafeRelativeArchivePath(entry, label);
  const extractedRoot = path.join(path.resolve(cacheDir), 'extracted');
  const targetDir = path.join(extractedRoot, `sha256-${verifiedSha}`);
  const markerPath = path.join(targetDir, ARCHIVE_COMPLETE_MARKER);

  await fs.mkdir(extractedRoot, { recursive: true });

  // Fast path: reuse existing completed extraction after verifying marker & entry.
  if (await fileExists(markerPath)) {
    try {
      const marker = JSON.parse(await fs.readFile(markerPath, 'utf8'));
      if (marker?.schemaVersion === 1 && marker?.sha256 === verifiedSha) {
        const entryPath = await verifyExtractedEntry(targetDir, safeEntry, entrySha256, label);
        return { extractDir: targetDir, entryPath, cached: true };
      }
    } catch (error) {
      // If entrySha256 explicitly mismatched on an already-verified archive, fail closed immediately.
      if (entrySha256 && error instanceof Error && /SHA-256 mismatch/i.test(error.message)) {
        throw error;
      }
      // Otherwise discard corrupted cache entry and re-extract cleanly.
      await fs.rm(targetDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  const tmpDir = path.join(
    extractedRoot,
    `.tmp-${verifiedSha.slice(0, 16)}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  try {
    await extractSafeTarGz(archivePath, tmpDir, label);
    await verifyExtractedEntry(tmpDir, safeEntry, entrySha256, label);
    await fs.writeFile(
      path.join(tmpDir, ARCHIVE_COMPLETE_MARKER),
      `${JSON.stringify({ schemaVersion: 1, sha256: verifiedSha })}\n`,
      'utf8',
    );
    try {
      await fs.rename(tmpDir, targetDir);
    } catch (renameErr) {
      // Another concurrent process may have completed extraction for the exact same digest.
      if (await fileExists(markerPath)) {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      } else {
        await fs.rm(targetDir, { recursive: true, force: true }).catch(() => {});
        await fs.rename(tmpDir, targetDir).catch(() => {
          throw renameErr;
        });
      }
    }
    const entryPath = await verifyExtractedEntry(targetDir, safeEntry, entrySha256, label);
    return { extractDir: targetDir, entryPath, cached: false };
  } catch (error) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function materializeReleaseArtifact({ artifact, label, cacheDir, workDir, fetchImpl, extractedBySha }) {
  const downloadedPath = await fetchVerifiedReleaseArtifact({ artifact, label, cacheDir, fetchImpl });
  if (artifact.format === 'file') {
    return downloadedPath;
  }
  let extractDir = extractedBySha?.get(artifact.sha256);
  if (!extractDir) {
    extractDir = path.join(workDir, `extract-${artifact.sha256.slice(0, 16)}`);
    await extractSafeTarGz(downloadedPath, extractDir, label);
    extractedBySha?.set(artifact.sha256, extractDir);
  }
  const safeEntry = assertSafeRelativeArchivePath(artifact.entry, label);
  const resolved = path.resolve(extractDir, safeEntry);
  const rel = path.relative(extractDir, resolved);
  if (rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) {
    throw new Error(`[swarm-sdks] Archive entry "${artifact.entry}" escapes extraction root for ${label}`);
  }
  if (!(await fileExists(resolved))) {
    throw new Error(`[swarm-sdks] Expected archive entry "${artifact.entry}" not found in ${label}`);
  }
  if (artifact.entrySha256) {
    const actualEntrySha = await sha256File(resolved);
    if (actualEntrySha !== artifact.entrySha256) {
      throw new Error(
        `[swarm-sdks] Extracted archive entry SHA-256 mismatch for ${label} (${artifact.entry}): expected ${artifact.entrySha256}, got ${actualEntrySha}`,
      );
    }
  }
  return resolved;
}

export async function resolveBunBinary(env = process.env) {
  if (typeof globalThis.Bun !== 'undefined' && process.execPath) {
    return process.execPath;
  }
  const explicit = String(env.YURI_BUN_BIN ?? '').trim();
  if (explicit && (await fileExists(explicit))) {
    return explicit;
  }
  const exe = process.platform === 'win32' ? 'bun.exe' : 'bun';
  const lookup = process.platform === 'win32' ? 'where' : 'which';
  const found = spawnSync(lookup, [exe], { encoding: 'utf8', env });
  if (found.status === 0) {
    const first = (found.stdout || '').trim().split(/\r?\n/)[0]?.trim();
    if (first && (await fileExists(first))) {
      return first;
    }
  }
  const homeCandidate = path.join(os.homedir(), '.bun', 'bin', exe);
  if (await fileExists(homeCandidate)) {
    return homeCandidate;
  }
  throw new Error(`[swarm-sdks] Unable to locate ${exe} for bundling Swarm SDKs; set YURI_BUN_BIN`);
}

export async function bundleSdkEntryWithBun({ entryPath, outputPath, name, env = process.env }) {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  if (typeof globalThis.Bun?.build === 'function') {
    const result = await globalThis.Bun.build({
      entrypoints: [entryPath],
      target: 'bun',
      format: 'esm',
      splitting: false,
      sourcemap: 'none',
      external: ['bun', 'bun:*'],
    });
    if (!result.success || result.outputs.length !== 1) {
      const details = (result.logs ?? []).map((log) => String(log?.message ?? log)).join('; ');
      throw new Error(`[swarm-sdks] Bun.build failed for ${name} (${entryPath}): ${details || 'unexpected output count'}`);
    }
    const code = await result.outputs[0].text();
    await fs.writeFile(outputPath, code, 'utf8');
    return outputPath;
  }

  const bunBin = await resolveBunBinary(env);
  const res = spawnSync(
    bunBin,
    [
      'build',
      entryPath,
      '--target=bun',
      '--format=esm',
      '--external=bun',
      '--external=bun:*',
      '--outfile',
      outputPath,
    ],
    { encoding: 'utf8', env },
  );
  if (res.status !== 0 || !(await fileExists(outputPath))) {
    throw new Error(
      `[swarm-sdks] bun build failed for ${name} (${entryPath}): ${(res.stderr || res.stdout || `exit ${res.status}`).trim()}`,
    );
  }
  return outputPath;
}

/**
 * Resolves, verifies, bundles with real Bun, and stages Tandem & Folio bindings + native libraries
 * into `outDir` following `network/loader.ts` and `replica/folio-loader.ts` fixed trusted paths:
 * - `<outDir>/vendor/tandem/network.mjs`
 * - `<outDir>/vendor/tandem/profile.json` (optional, when `YURI_TANDEM_BUILD_PROFILE` is set)
 * - `<outDir>/vendor/folio/replication.mjs`
 * - `<outDir>/native/<platform>-<arch>/<tandem-lib>`
 * - `<outDir>/native/<platform>-<arch>/<folio-lib>`
 * - `<outDir>/vendor/swarm-sdks.manifest.json`
 */
export async function stageSwarmSdks({
  outDir,
  env = process.env,
  target = parseSwarmTarget(env),
  allTargets = isTruthyEnv(env.YURI_SWARM_ALL_TARGETS),
  lockfilePath = String(env.YURI_SWARM_SDKS_LOCKFILE ?? '').trim() || DEFAULT_SWARM_SDKS_LOCKFILE,
  cacheDir = resolveSwarmSdksCacheDir(env),
  required = isTruthyEnv(env.YURI_SWARM_SDKS_REQUIRED),
  tandemProfile = null,
  fetchImpl = fetch,
} = {}) {
  if (!outDir) {
    throw new Error('[swarm-sdks] outDir is required');
  }
  const resolvedOutDir = path.resolve(outDir);
  const resolved = await resolveSwarmSdkSources({ env, target, allTargets, lockfilePath, required });
  if (resolved.mode === 'skipped') {
    return {
      mode: 'skipped',
      reason: resolved.reason,
      target: resolved.target,
      targets: [],
      manifest: null,
    };
  }

  const targetsToStage = resolved.targets?.length ? resolved.targets : [resolved.target];
  const isMultiTarget = targetsToStage.length > 1;

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yuri-swarm-sdks-stage-'));
  const extractedBySha = new Map();
  const writtenPaths = [];
  try {
    const stagedSdks = {};
    const commitRelPaths = [];

    for (const sdkId of ['tandem', 'folio']) {
      const spec = SWARM_SDK_SPECS[sdkId];
      const item = resolved[sdkId];
      let entryPath;
      let releaseHashes = {};

      if (item.source === 'local-dev') {
        entryPath = item.entryPath;
      } else {
        entryPath = await materializeReleaseArtifact({
          artifact: item.bundle,
          label: `${sdkId}-bundle-${item.version}`,
          cacheDir,
          workDir,
          fetchImpl,
          extractedBySha,
        });
        releaseHashes = {
          bundleArchiveSha256: item.bundle.sha256,
        };
      }

      const stageBundlePath = path.join(workDir, 'out', spec.bundleRelPath);
      await bundleSdkEntryWithBun({
        entryPath,
        outputPath: stageBundlePath,
        name: sdkId,
        env,
      });
      const bundleSha256 = await sha256File(stageBundlePath);
      commitRelPaths.push(spec.bundleRelPath);

      const stagedNativesByTarget = {};
      const nativeArchiveShaByTarget = {};

      for (const curTarget of targetsToStage) {
        let nativeSourcePath;
        if (item.source === 'local-dev') {
          nativeSourcePath = item.nativeLibPath;
        } else {
          const nativeArtifact = item.natives?.[curTarget.key] ?? item.native;
          nativeSourcePath = await materializeReleaseArtifact({
            artifact: nativeArtifact,
            label: `${sdkId}-native-${curTarget.key}-${item.version}`,
            cacheDir,
            workDir,
            fetchImpl,
            extractedBySha,
          });
          nativeArchiveShaByTarget[curTarget.key] = nativeArtifact.sha256;
        }

        const nativeFilename = spec.nativeFilename(curTarget.platform);
        const nativeRelPath = path.posix.join('native', curTarget.key, nativeFilename);
        const stageNativePath = path.join(workDir, 'out', nativeRelPath);
        await fs.mkdir(path.dirname(stageNativePath), { recursive: true });
        await fs.copyFile(nativeSourcePath, stageNativePath);
        if (curTarget.platform !== 'win32') {
          await fs.chmod(stageNativePath, 0o755);
        }
        const nativeSha256 = await sha256File(stageNativePath);
        stagedNativesByTarget[curTarget.key] = {
          path: nativeRelPath,
          sha256: nativeSha256,
        };
        commitRelPaths.push(nativeRelPath);
      }

      if (item.source !== 'local-dev') {
        if (isMultiTarget) {
          releaseHashes.nativeArchiveSha256ByTarget = nativeArchiveShaByTarget;
        } else {
          releaseHashes.nativeArchiveSha256 = nativeArchiveShaByTarget[targetsToStage[0].key];
        }
      }

      const primaryNative = stagedNativesByTarget[resolved.target.key] ?? stagedNativesByTarget[targetsToStage[0].key];
      stagedSdks[sdkId] = {
        source: item.source,
        version: item.version,
        contract: spec.contract,
        abiMajor: spec.abiMajor,
        bundle: {
          path: spec.bundleRelPath,
          sha256: bundleSha256,
        },
        native: primaryNative,
        ...(isMultiTarget ? { natives: stagedNativesByTarget } : {}),
        ...(sdkId === 'tandem' && tandemProfile?.mode === 'staged'
          ? {
              profile: {
                path: tandemProfile.relPath,
                sha256: tandemProfile.sha256,
              },
            }
          : {}),
        ...(Object.keys(releaseHashes).length > 0 ? { releaseHashes } : {}),
      };
    }

    const manifest = isMultiTarget
      ? {
          schemaVersion: 1,
          target: 'multi',
          targets: targetsToStage.map((t) => t.key),
          sdks: stagedSdks,
        }
      : {
          schemaVersion: 1,
          target: targetsToStage[0].key,
          sdks: stagedSdks,
        };

    const stageManifestPath = path.join(workDir, 'out', SWARM_SDKS_MANIFEST_REL_PATH);
    await fs.mkdir(path.dirname(stageManifestPath), { recursive: true });
    await fs.writeFile(stageManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    commitRelPaths.push(SWARM_SDKS_MANIFEST_REL_PATH);

    // Commit staged files into outDir only after every download, hash check, and Bun build succeeded.
    for (const relPath of commitRelPaths) {
      const src = path.join(workDir, 'out', relPath);
      const dst = path.join(resolvedOutDir, relPath);
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.copyFile(src, dst);
      if (relPath.startsWith('native/') && !relPath.startsWith('native/win32-')) {
        await fs.chmod(dst, 0o755);
      }
      writtenPaths.push(dst);
    }

    return {
      mode: 'staged',
      target: resolved.target,
      targets: targetsToStage,
      allTargets: isMultiTarget,
      manifest,
    };
  } catch (error) {
    // Roll back any partially committed files on failure
    for (const written of writtenPaths) {
      await fs.rm(written, { force: true }).catch(() => {});
    }
    throw error;
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Verifies staged Swarm SDK bindings & native libraries inside a gateway distribution directory
 * (`dist-gateway/`), checking fixed trusted layout, non-symlink containment, target platform match,
 * and SHA-256 digests against `vendor/swarm-sdks.manifest.json`.
 */
export async function verifyStagedSwarmSdks(
  gatewayDistDir,
  { target = parseSwarmTarget(process.env), allTargets = false, required = false, releaseLock } = {},
) {
  const root = path.resolve(gatewayDistDir);
  const manifestPath = path.join(root, SWARM_SDKS_MANIFEST_REL_PATH);
  if (!(await fileExists(manifestPath))) {
    if (required || releaseLock) {
      throw new Error(`[swarm-sdks] Missing required staged manifest at ${manifestPath}`);
    }
    return { present: false, manifest: null };
  }

  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (!manifest || typeof manifest !== 'object' || manifest.schemaVersion !== 1) {
    throw new Error(`[swarm-sdks] Invalid staged manifest schemaVersion in ${manifestPath}`);
  }

  const isMultiManifest = manifest.target === 'multi';
  let expectedTargets;
  if (isMultiManifest) {
    if (!Array.isArray(manifest.targets) || manifest.targets.length === 0) {
      throw new Error(`[swarm-sdks] Multi-target manifest in ${manifestPath} missing non-empty "targets" list`);
    }
    expectedTargets = manifest.targets.map((key) => parseSwarmTargetKey(key));
    if (!allTargets && !expectedTargets.some((t) => t.key === target.key)) {
      throw new Error(
        `[swarm-sdks] Multi-target staged Swarm SDK manifest does not include required target ${target.key} (has: ${manifest.targets.join(', ')})`,
      );
    }
  } else {
    if (!allTargets && manifest.target !== target.key) {
      throw new Error(`[swarm-sdks] Staged Swarm SDK target mismatch: expected ${target.key}, got ${manifest.target}`);
    }
    expectedTargets = [parseSwarmTargetKey(manifest.target)];
  }

  for (const sdkId of ['tandem', 'folio']) {
    const spec = SWARM_SDK_SPECS[sdkId];
    const entry = manifest.sdks?.[sdkId];
    if (!entry || typeof entry !== 'object') {
      throw new Error(`[swarm-sdks] Staged manifest missing sdks.${sdkId}`);
    }
    if (entry.contract !== spec.contract || entry.abiMajor !== spec.abiMajor) {
      throw new Error(`[swarm-sdks] Staged manifest sdks.${sdkId} contract/ABI mismatch`);
    }

    if (releaseLock) {
      const locked = releaseLock.sdks[sdkId];
      const hashes = entry.releaseHashes;
      if (entry.source !== 'release-locked' || locked.releaseStatus !== 'locked' || entry.version !== locked.version ||
          hashes?.bundleArchiveSha256 !== locked.bundle.sha256 || expectedTargets.length === 0 ||
          expectedTargets.some(({ key }) => !locked.native[key] || locked.native[key].sha256 !==
            (isMultiManifest ? hashes.nativeArchiveSha256ByTarget?.[key] : hashes.nativeArchiveSha256))) {
        throw new Error(`[swarm-sdks] ${sdkId} release mismatch against SDK lock`);
      }
    }

    const expectedBundleRel = spec.bundleRelPath;
    if (entry.bundle?.path !== expectedBundleRel) {
      throw new Error(
        `[swarm-sdks] Unexpected bundle path for ${sdkId}: expected ${expectedBundleRel}, got ${entry.bundle?.path}`,
      );
    }

    const filesToCheck = [['bundle', entry.bundle]];
    if (isMultiManifest) {
      if (!entry.natives || typeof entry.natives !== 'object') {
        throw new Error(`[swarm-sdks] Multi-target manifest missing sdks.${sdkId}.natives map`);
      }
      for (const curTarget of expectedTargets) {
        const nativeInfo = entry.natives[curTarget.key];
        const expectedNativeRel = path.posix.join('native', curTarget.key, spec.nativeFilename(curTarget.platform));
        if (nativeInfo?.path !== expectedNativeRel) {
          throw new Error(
            `[swarm-sdks] Unexpected native path for ${sdkId} (${curTarget.key}): expected ${expectedNativeRel}, got ${nativeInfo?.path}`,
          );
        }
        filesToCheck.push([`native.${curTarget.key}`, nativeInfo]);
      }
    } else {
      const onlyTarget = expectedTargets[0];
      const expectedNativeRel = path.posix.join('native', onlyTarget.key, spec.nativeFilename(onlyTarget.platform));
      if (entry.native?.path !== expectedNativeRel) {
        throw new Error(
          `[swarm-sdks] Unexpected native path for ${sdkId}: expected ${expectedNativeRel}, got ${entry.native?.path}`,
        );
      }
      filesToCheck.push(['native', entry.native]);
    }

    if (sdkId === 'tandem' && entry.profile !== undefined) {
      if (entry.profile?.path !== TANDEM_BUILD_PROFILE_REL_PATH) {
        throw new Error(
          `[swarm-sdks] Unexpected profile path for tandem: expected ${TANDEM_BUILD_PROFILE_REL_PATH}, got ${entry.profile?.path}`,
        );
      }
      filesToCheck.push(['profile', entry.profile]);
    }

    for (const [kind, fileInfo] of filesToCheck) {
      const safeRel = assertSafeRelativeArchivePath(fileInfo.path, `${sdkId}.${kind}`);
      const fullPath = path.resolve(root, safeRel);
      const rel = path.relative(root, fullPath);
      if (rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) {
        throw new Error(`[swarm-sdks] Staged ${sdkId}.${kind} escapes gateway dist root: ${fileInfo.path}`);
      }
      let lstat;
      try {
        lstat = await fs.lstat(fullPath);
      } catch {
        throw new Error(`[swarm-sdks] Missing staged ${sdkId}.${kind} file: ${fullPath}`);
      }
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        throw new Error(`[swarm-sdks] Staged ${sdkId}.${kind} must be a regular file (no symlinks): ${fullPath}`);
      }
      const expectedSha = assertValidSha256(fileInfo.sha256, `${sdkId}.${kind}.sha256`);
      const actualSha = await sha256File(fullPath);
      if (actualSha !== expectedSha) {
        throw new Error(
          `[swarm-sdks] Staged ${sdkId}.${kind} SHA-256 mismatch for ${fileInfo.path}: expected ${expectedSha}, got ${actualSha}`,
        );
      }
      if (kind === 'profile') {
        validateTandemBuildProfile(JSON.parse(await fs.readFile(fullPath, 'utf8')));
      }
    }
  }

  return { present: true, manifest };
}
