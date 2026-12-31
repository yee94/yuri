import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_SWARM_SDKS_LOCKFILE,
  assertSafeRelativeArchivePath,
  assertValidSha256,
  extractVerifiedTarGzCached,
  fetchVerifiedReleaseArtifact,
  readSwarmSdksLockfile,
  resolveSwarmSdksCacheDir,
  sha256File,
  validateReleaseArtifactEntry,
} from '../../web/scripts/swarm-sdks.mjs';

export const TANDEM_MOBILE_SDK_SPECS = Object.freeze({
  ios: Object.freeze({
    platform: 'ios',
    archiveFilename: 'Tandem-SDK-ios-arm64.tar.gz',
    rootDirName: 'Tandem-SDK-ios-arm64',
    defaultEntry: 'Tandem-SDK-ios-arm64/include/tandem.h',
  }),
  android: Object.freeze({
    platform: 'android',
    archiveFilename: 'Tandem-SDK-android-arm64.tar.gz',
    rootDirName: 'Tandem-SDK-android-arm64',
    defaultEntry: 'Tandem-SDK-android-arm64/include/tandem.h',
  }),
});

const RESERVED_SDK_INTERNAL_DIRS = new Set([
  'include',
  'jniLibs',
  'bindings',
  'ios-arm64',
  'ios-sim-arm64',
  'libtandem_sdk.xcframework',
]);

async function isRegularFile(filePath) {
  try {
    const st = await fs.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * Parses a standard SHA-256 checksum file (`<hex>  <filename>` or single-file `<hex>`)
 * and returns the verified 64-char lowercase hex digest for `expectedFilename`.
 */
export function parseSha256ChecksumText(text, expectedFilename, { allowBareHash = false, label = 'checksum' } = {}) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));

  for (const line of lines) {
    const match = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/.exec(line);
    if (!match) continue;
    const digest = assertValidSha256(match[1], label);
    const rawName = match[2]?.trim();
    if (!rawName) {
      if (allowBareHash && lines.length === 1) {
        return digest;
      }
      continue;
    }
    const normalizedName = path.posix.basename(rawName.replace(/\\/g, '/'));
    if (normalizedName === expectedFilename) {
      return digest;
    }
  }

  throw new Error(
    `[tandem-native-sdk] No valid SHA-256 checksum entry for "${expectedFilename}" found in ${label}`,
  );
}

async function resolveExpectedLocalChecksum(distDir, archiveFilename) {
  const sidecarPath = path.join(distDir, `${archiveFilename}.sha256`);
  if (await isRegularFile(sidecarPath)) {
    const raw = await fs.readFile(sidecarPath, 'utf8');
    return parseSha256ChecksumText(raw, archiveFilename, {
      allowBareHash: true,
      label: sidecarPath,
    });
  }

  const sumsPath = path.join(distDir, 'Tandem-SDK-SHA256SUMS.txt');
  if (await isRegularFile(sumsPath)) {
    const raw = await fs.readFile(sumsPath, 'utf8');
    return parseSha256ChecksumText(raw, archiveFilename, {
      allowBareHash: false,
      label: sumsPath,
    });
  }

  throw new Error(
    `[tandem-native-sdk] Missing SHA-256 checksum file for ${archiveFilename} in ${distDir} (expected ${archiveFilename}.sha256 or Tandem-SDK-SHA256SUMS.txt)`,
  );
}

async function resolveExtractedSdkRoot(extractDir, safeEntry, spec, label) {
  const segments = safeEntry.split('/').filter(Boolean);
  let candidateRoot = extractDir;
  if (segments.length >= 2 && segments[0] === spec.rootDirName) {
    candidateRoot = path.join(extractDir, spec.rootDirName);
  } else if (segments.length >= 2 && !RESERVED_SDK_INTERNAL_DIRS.has(segments[0])) {
    candidateRoot = path.join(extractDir, segments[0]);
  }

  const resolvedRoot = path.resolve(candidateRoot);
  const relFromExtract = path.relative(extractDir, resolvedRoot);
  if (relFromExtract.startsWith(`..${path.sep}`) || relFromExtract === '..' || path.isAbsolute(relFromExtract)) {
    throw new Error(`[tandem-native-sdk] Resolved SDK root escapes extraction directory for ${label}`);
  }

  const stat = await fs.lstat(resolvedRoot);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`[tandem-native-sdk] Resolved SDK root is not a regular directory for ${label}: ${resolvedRoot}`);
  }
  return resolvedRoot;
}

/**
 * Resolves, SHA-256 verifies, safely extracts (with cache reuse), and returns the extracted root
 * directory path (e.g. `.../Tandem-SDK-ios-arm64` or `.../Tandem-SDK-android-arm64`) for Tandem's
 * mobile native SDK.
 *
 * Resolution order (strictly NEVER searches `process.cwd()` or sibling repositories):
 * 1. Explicit dev directory via `YURI_TANDEM_MOBILE_SDK_DIR` containing `<archive>.tar.gz` + `.sha256`
 *    (or `Tandem-SDK-SHA256SUMS.txt`).
 * 2. Production lockfile `packages/web/scripts/swarm-sdks.lock.json` (`sdks.tandem.mobile.<platform>`).
 */
export async function resolveTandemNativeSdk(
  platform,
  {
    env = process.env,
    lockfilePath = String(env.YURI_SWARM_SDKS_LOCKFILE ?? '').trim() || DEFAULT_SWARM_SDKS_LOCKFILE,
    cacheDir = resolveSwarmSdksCacheDir(env),
    fetchImpl = fetch,
  } = {},
) {
  const spec = typeof platform === 'string' ? TANDEM_MOBILE_SDK_SPECS[platform] : undefined;
  if (!spec) {
    throw new Error(
      `[tandem-native-sdk] Unsupported mobile SDK platform "${String(platform)}"; expected "ios" or "android"`,
    );
  }

  const localDistDirRaw = String(env.YURI_TANDEM_MOBILE_SDK_DIR ?? '').trim();
  if (localDistDirRaw) {
    const distDir = path.resolve(localDistDirRaw);
    const archivePath = path.join(distDir, spec.archiveFilename);
    if (!(await isRegularFile(archivePath))) {
      throw new Error(`[tandem-native-sdk] Local mobile SDK archive not found: ${archivePath}`);
    }

    const expectedSha256 = await resolveExpectedLocalChecksum(distDir, spec.archiveFilename);
    const actualSha256 = await sha256File(archivePath);
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `[tandem-native-sdk] Local mobile SDK archive SHA-256 mismatch for ${archivePath}: expected ${expectedSha256}, got ${actualSha256}`,
      );
    }

    const label = `tandem-mobile-${platform}-local`;
    const safeEntry = assertSafeRelativeArchivePath(spec.defaultEntry, label);
    const { extractDir } = await extractVerifiedTarGzCached({
      archivePath,
      sha256: expectedSha256,
      entry: safeEntry,
      cacheDir,
      label,
    });
    return resolveExtractedSdkRoot(extractDir, safeEntry, spec, label);
  }

  const lock = await readSwarmSdksLockfile(lockfilePath);
  const tandem = lock.sdks.tandem;
  const rawMobileEntry = tandem.mobile?.[platform];

  if (tandem.releaseStatus !== 'locked' || !rawMobileEntry) {
    throw new Error(
      `[tandem-native-sdk] Tandem mobile SDK for "${platform}" is not locked in ${path.basename(lockfilePath)} (releaseStatus="${tandem.releaseStatus}"); lock sdks.tandem.mobile.${platform} or set YURI_TANDEM_MOBILE_SDK_DIR`,
    );
  }

  const label = `sdks.tandem.mobile.${platform}`;
  const artifact = validateReleaseArtifactEntry(rawMobileEntry, label);
  if (artifact.format !== 'tar.gz' && artifact.format !== 'tgz') {
    throw new Error(`[tandem-native-sdk] Unsupported archive format "${artifact.format}" for ${label}; expected tar.gz`);
  }

  const archivePath = await fetchVerifiedReleaseArtifact({
    artifact,
    label: `tandem-mobile-${platform}-${tandem.version}`,
    cacheDir,
    fetchImpl,
  });

  const safeEntry = assertSafeRelativeArchivePath(artifact.entry, label);
  const { extractDir } = await extractVerifiedTarGzCached({
    archivePath,
    sha256: artifact.sha256,
    entry: safeEntry,
    entrySha256: artifact.entrySha256,
    cacheDir,
    label,
  });
  return resolveExtractedSdkRoot(extractDir, safeEntry, spec, label);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const platform = process.argv[2];
  const rootDir = await resolveTandemNativeSdk(platform);
  console.log(rootDir);
}
