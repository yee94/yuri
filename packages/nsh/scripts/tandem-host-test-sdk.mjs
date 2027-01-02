import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_SWARM_SDKS_LOCKFILE,
  assertSafeRelativeArchivePath,
  extractVerifiedTarGzCached,
  fetchVerifiedReleaseArtifact,
  readSwarmSdksLockfile,
  resolveSwarmSdksCacheDir,
  sha256File,
  validateReleaseArtifactEntry,
} from '../../web/scripts/swarm-sdks.mjs';
import { parseSha256ChecksumText } from './tandem-native-sdk.mjs';

async function isRegularFile(filePath) {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

// YR12 runs the bridge and publisher in separate processes. An explicit peer
// directory (or "locked") also selects the publisher's native library and link.
export async function resolveTandemBridgeSdks() {
  const client = await resolveTandemHostSdk();
  const peerDir = process.env.YURI_TANDEM_TEST_PEER_SDK_DIR?.trim();
  const peer = peerDir ? await resolveTandemHostSdk({
    env: { ...process.env, YURI_TANDEM_MOBILE_SDK_DIR: peerDir === 'locked' ? '' : peerDir },
  }) : client;
  console.log(`YR12 native SHA-256 client=${await sha256File(client.nativeLibPath)} peer=${await sha256File(peer.nativeLibPath)}`);
  return { client, peer };
}

/**
 * Resolves and SHA-256 verifies the official host Tandem SDK (e.g. Tandem-SDK-macos-arm64)
 * for native bridge test harnesses. Strictly NEVER searches sibling repositories or cwd:
 * 1. Explicit dev directory via `YURI_TANDEM_MOBILE_SDK_DIR` containing the host archive + `.sha256`.
 * 2. Official locked `packages/web/scripts/swarm-sdks.lock.json` (`sdks.tandem.native["darwin-arm64"]` etc.).
 */
export async function resolveTandemHostSdk({
  env = process.env,
  lockfilePath = String(env.YURI_SWARM_SDKS_LOCKFILE ?? '').trim() || DEFAULT_SWARM_SDKS_LOCKFILE,
  cacheDir = resolveSwarmSdksCacheDir(env),
} = {}) {
  const targetKey = `${process.platform}-${process.arch}`;
  const archiveByTarget = {
    'darwin-arm64': {
      archive: 'Tandem-SDK-macos-arm64.tar.gz',
      rootDir: 'Tandem-SDK-macos-arm64',
      libRel: 'build/libtandem_sdk.dylib',
    },
    'darwin-x64': {
      archive: 'Tandem-SDK-macos-x86_64.tar.gz',
      rootDir: 'Tandem-SDK-macos-x86_64',
      libRel: 'build/libtandem_sdk.dylib',
    },
    'linux-arm64': {
      archive: 'Tandem-SDK-linux-arm64.tar.gz',
      rootDir: 'Tandem-SDK-linux-arm64',
      libRel: 'build/libtandem_sdk.so',
    },
    'linux-x64': {
      archive: 'Tandem-SDK-linux-x86_64.tar.gz',
      rootDir: 'Tandem-SDK-linux-x86_64',
      libRel: 'build/libtandem_sdk.so',
    },
  };
  const spec = archiveByTarget[targetKey];
  if (!spec) {
    throw new Error(`[tandem-host-test-sdk] Unsupported host platform "${targetKey}"`);
  }

  let sdkRoot;
  const localDirRaw = String(env.YURI_TANDEM_MOBILE_SDK_DIR ?? '').trim();
  if (localDirRaw) {
    const distDir = path.resolve(localDirRaw);
    const archivePath = path.join(distDir, spec.archive);
    if (!(await isRegularFile(archivePath))) {
      throw new Error(`[tandem-host-test-sdk] Host SDK archive not found in YURI_TANDEM_MOBILE_SDK_DIR: ${archivePath}`);
    }
    const sidecarPath = path.join(distDir, `${spec.archive}.sha256`);
    const sumsPath = path.join(distDir, 'Tandem-SDK-SHA256SUMS.txt');
    let expectedSha256;
    if (await isRegularFile(sidecarPath)) {
      expectedSha256 = parseSha256ChecksumText(await fs.readFile(sidecarPath, 'utf8'), spec.archive, {
        allowBareHash: true,
        label: sidecarPath,
      });
    } else if (await isRegularFile(sumsPath)) {
      expectedSha256 = parseSha256ChecksumText(await fs.readFile(sumsPath, 'utf8'), spec.archive, {
        allowBareHash: false,
        label: sumsPath,
      });
    } else {
      throw new Error(`[tandem-host-test-sdk] Missing SHA-256 checksum for ${spec.archive} in ${distDir}`);
    }
    const actualSha256 = await sha256File(archivePath);
    if (actualSha256 !== expectedSha256) {
      throw new Error(`[tandem-host-test-sdk] SHA-256 mismatch for ${archivePath}: expected ${expectedSha256}, got ${actualSha256}`);
    }
    const safeEntry = assertSafeRelativeArchivePath(`${spec.rootDir}/${spec.libRel}`, 'tandem-host-local');
    const { extractDir } = await extractVerifiedTarGzCached({
      archivePath,
      sha256: expectedSha256,
      entry: safeEntry,
      cacheDir,
      label: `tandem-host-${targetKey}-local`,
    });
    sdkRoot = path.join(extractDir, spec.rootDir);
  } else {
    const lock = await readSwarmSdksLockfile(lockfilePath);
    const tandem = lock.sdks.tandem;
    const rawNative = tandem.native?.[targetKey];
    if (tandem.releaseStatus !== 'locked' || !rawNative) {
      throw new Error(
        `[tandem-host-test-sdk] Tandem host SDK for "${targetKey}" is not locked in ${path.basename(lockfilePath)}; lock it or set YURI_TANDEM_MOBILE_SDK_DIR`,
      );
    }
    const artifact = validateReleaseArtifactEntry(rawNative, `sdks.tandem.native.${targetKey}`);
    const archivePath = await fetchVerifiedReleaseArtifact({
      artifact,
      label: `tandem-host-${targetKey}-${tandem.version}`,
      cacheDir,
    });
    const safeEntry = assertSafeRelativeArchivePath(artifact.entry, `sdks.tandem.native.${targetKey}`);
    const { extractDir } = await extractVerifiedTarGzCached({
      archivePath,
      sha256: artifact.sha256,
      entry: safeEntry,
      entrySha256: artifact.entrySha256,
      cacheDir,
      label: `tandem-host-${targetKey}-${tandem.version}`,
    });
    sdkRoot = path.join(extractDir, spec.rootDir);
  }

  return {
    sdkRoot,
    nativeLibPath: path.join(sdkRoot, spec.libRel),
    nativeLibDir: path.join(sdkRoot, 'build'),
    cHeadersDir: path.join(sdkRoot, 'bindings/swift/Sources/CTandem/include'),
    serverModulePath: path.join(sdkRoot, 'sdk/server.ts'),
    networkModulePath: path.join(sdkRoot, 'sdk/network.ts'),
  };
}
