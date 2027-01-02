import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveTandemNativeSdk } from './scripts/tandem-native-sdk.mjs';

const tempDirs = [];

async function makeTempDir(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function createTarGz(srcDir, archivePath) {
  const res = spawnSync('tar', ['-czf', archivePath, '-C', srcDir, '.'], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`tar create failed: ${res.stderr || res.stdout}`);
  }
}

async function createMockMobileArchive(root, platform) {
  const stageDir = path.join(root, `stage-${platform}`);
  const rootDirName = platform === 'ios' ? 'Tandem-SDK-ios-arm64' : 'Tandem-SDK-android-arm64';
  const sdkRoot = path.join(stageDir, rootDirName);
  const headerBytes = Buffer.from(`/* tandem ${platform} header */\n#define TANDEM_ABI_MAJOR 1\n`);

  await fs.mkdir(path.join(sdkRoot, 'include'), { recursive: true });
  await fs.writeFile(path.join(sdkRoot, 'include/tandem.h'), headerBytes);

  if (platform === 'ios') {
    await fs.mkdir(path.join(sdkRoot, 'libtandem_sdk.xcframework/ios-arm64'), { recursive: true });
    await fs.mkdir(path.join(sdkRoot, 'ios-arm64'), { recursive: true });
    await fs.mkdir(path.join(sdkRoot, 'ios-sim-arm64'), { recursive: true });
    await fs.writeFile(path.join(sdkRoot, 'libtandem_sdk.xcframework/Info.plist'), '<plist/>');
    await fs.writeFile(path.join(sdkRoot, 'ios-arm64/libtandem_sdk.a'), 'IOS-DEVICE-A');
    await fs.writeFile(path.join(sdkRoot, 'ios-sim-arm64/libtandem_sdk.a'), 'IOS-SIM-A');
  } else {
    await fs.mkdir(path.join(sdkRoot, 'jniLibs/arm64-v8a'), { recursive: true });
    await fs.writeFile(path.join(sdkRoot, 'jniLibs/arm64-v8a/libtandem_sdk.so'), 'ANDROID-CORE-SO');
    await fs.writeFile(path.join(sdkRoot, 'jniLibs/arm64-v8a/libtandem_jni.so'), 'ANDROID-JNI-SO');
  }

  const archiveFilename = `${rootDirName}.tar.gz`;
  const archivePath = path.join(root, archiveFilename);
  createTarGz(stageDir, archivePath);
  const bytes = await fs.readFile(archivePath);
  const sha256 = sha256Buffer(bytes);
  return {
    rootDirName,
    archiveFilename,
    archivePath,
    bytes,
    sha256,
    headerSha256: sha256Buffer(headerBytes),
  };
}

async function startStaticArtifactServer(filesByRoute, redirectsByRoute = new Map()) {
  const hits = new Map();
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    hits.set(pathname, (hits.get(pathname) ?? 0) + 1);
    const location = redirectsByRoute.get(pathname);
    if (location) {
      res.writeHead(302, { location });
      res.end();
      return;
    }
    const body = filesByRoute.get(pathname);
    if (!body) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    hits,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function makeLockfileJson({ releaseStatus = 'locked', mobile = {} } = {}) {
  const dummyArtifact = {
    url: 'https://releases.invalid/dummy.tar.gz',
    sha256: 'a'.repeat(64),
    format: 'tar.gz',
    entry: 'sdk/network.ts',
  };
  return {
    schemaVersion: 1,
    targetPlatforms: ['darwin-arm64'],
    sdks: {
      tandem: {
        contract: 'tandem.network/1',
        abiMajor: 1,
        releaseStatus,
        version: releaseStatus === 'locked' ? '0.6.0' : null,
        repository: 'yee94/tandem',
        bundle: releaseStatus === 'locked' ? dummyArtifact : null,
        native:
          releaseStatus === 'locked'
            ? { 'darwin-arm64': { ...dummyArtifact, entry: 'build/libtandem_sdk.dylib' } }
            : {},
        mobile,
      },
      folio: {
        contract: 'folio.replication/1',
        abiMajor: 1,
        releaseStatus: 'unreleased',
        version: null,
        repository: 'yee94/Folio',
        bundle: null,
        native: {},
      },
    },
  };
}

describe('tandem-native-sdk: resolveTandemNativeSdk', () => {
  it('rejects unsupported platforms fail-closed', async () => {
    await expect(resolveTandemNativeSdk('macos', { env: {} })).rejects.toThrow(/ios|android|unsupported/i);
    await expect(resolveTandemNativeSdk('', { env: {} })).rejects.toThrow(/ios|android|unsupported/i);
  });

  it('resolves iOS and Android SDKs from YURI_TANDEM_MOBILE_SDK_DIR with .sha256 or SHA256SUMS verification, reuses cache, and rejects tampering or missing checksums', async () => {
    const root = await makeTempDir('yuri-tandem-mobile-dev-');
    const distDir = path.join(root, 'dist');
    const cacheDir = path.join(root, 'cache');
    await fs.mkdir(distDir, { recursive: true });

    const ios = await createMockMobileArchive(distDir, 'ios');
    const android = await createMockMobileArchive(distDir, 'android');

    // iOS uses per-archive .sha256 sidecar; Android uses aggregated Tandem-SDK-SHA256SUMS.txt fallback
    await fs.writeFile(
      path.join(distDir, `${ios.archiveFilename}.sha256`),
      `${ios.sha256}  ${ios.archiveFilename}\n`,
    );
    await fs.writeFile(
      path.join(distDir, 'Tandem-SDK-SHA256SUMS.txt'),
      `${android.sha256}  ${android.archiveFilename}\n`,
    );

    const iosRoot = await resolveTandemNativeSdk('ios', {
      env: { YURI_TANDEM_MOBILE_SDK_DIR: distDir, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
    });
    expect(path.basename(iosRoot)).toBe('Tandem-SDK-ios-arm64');
    await expect(fs.stat(path.join(iosRoot, 'include/tandem.h'))).resolves.toBeDefined();
    await expect(fs.stat(path.join(iosRoot, 'libtandem_sdk.xcframework/Info.plist'))).resolves.toBeDefined();
    await expect(fs.stat(path.join(iosRoot, 'ios-arm64/libtandem_sdk.a'))).resolves.toBeDefined();

    // Second call reuses the exact cached extraction root
    const iosRootCached = await resolveTandemNativeSdk('ios', {
      env: { YURI_TANDEM_MOBILE_SDK_DIR: distDir, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
    });
    expect(iosRootCached).toBe(iosRoot);

    const androidRoot = await resolveTandemNativeSdk('android', {
      env: { YURI_TANDEM_MOBILE_SDK_DIR: distDir, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
    });
    expect(path.basename(androidRoot)).toBe('Tandem-SDK-android-arm64');
    await expect(fs.stat(path.join(androidRoot, 'include/tandem.h'))).resolves.toBeDefined();
    await expect(fs.stat(path.join(androidRoot, 'jniLibs/arm64-v8a/libtandem_sdk.so'))).resolves.toBeDefined();
    await expect(fs.stat(path.join(androidRoot, 'jniLibs/arm64-v8a/libtandem_jni.so'))).resolves.toBeDefined();

    // Tampering local .tar.gz MUST fail closed even though old sha256 is already cached
    await fs.appendFile(ios.archivePath, 'TAMPERED');
    await expect(
      resolveTandemNativeSdk('ios', {
        env: { YURI_TANDEM_MOBILE_SDK_DIR: distDir, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
      }),
    ).rejects.toThrow(/sha-?256|mismatch/i);

    // Missing checksum files MUST fail closed
    const noSumDir = path.join(root, 'no-sum');
    await fs.mkdir(noSumDir, { recursive: true });
    await fs.copyFile(android.archivePath, path.join(noSumDir, android.archiveFilename));
    await expect(
      resolveTandemNativeSdk('android', {
        env: { YURI_TANDEM_MOBILE_SDK_DIR: noSumDir, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
      }),
    ).rejects.toThrow(/sha-?256|checksum/i);
  });

  it('resolves production mobile SDKs from lockfile sdks.tandem.mobile.{ios,android} over HTTP 302 with single download, cache reuse, entrySha256, and fail-closed security guards', async () => {
    const root = await makeTempDir('yuri-tandem-mobile-prod-');
    const buildDir = path.join(root, 'archives');
    const cacheDir = path.join(root, 'cache');
    await fs.mkdir(buildDir, { recursive: true });

    const ios = await createMockMobileArchive(buildDir, 'ios');
    const android = await createMockMobileArchive(buildDir, 'android');

    const server = await startStaticArtifactServer(
      new Map([
        ['/objects/Tandem-SDK-ios-arm64.tar.gz', ios.bytes],
        ['/objects/Tandem-SDK-android-arm64.tar.gz', android.bytes],
      ]),
      new Map([
        ['/releases/download/sdk/v0.6.0/Tandem-SDK-ios-arm64.tar.gz', '/objects/Tandem-SDK-ios-arm64.tar.gz'],
        ['/releases/download/sdk/v0.6.0/Tandem-SDK-android-arm64.tar.gz', '/objects/Tandem-SDK-android-arm64.tar.gz'],
        ['/releases/downgrade.tar.gz', 'http://example.com/evil.tar.gz'],
      ]),
    );

    try {
      const lockPath = path.join(root, 'swarm-sdks.lock.json');
      const lockData = makeLockfileJson({
        releaseStatus: 'locked',
        mobile: {
          ios: {
            url: `${server.baseUrl}/releases/download/sdk/v0.6.0/Tandem-SDK-ios-arm64.tar.gz`,
            format: 'tar.gz',
            sha256: ios.sha256,
            entry: 'Tandem-SDK-ios-arm64/include/tandem.h',
            entrySha256: ios.headerSha256,
          },
          android: {
            url: `${server.baseUrl}/releases/download/sdk/v0.6.0/Tandem-SDK-android-arm64.tar.gz`,
            format: 'tar.gz',
            sha256: android.sha256,
            entry: 'Tandem-SDK-android-arm64/include/tandem.h',
          },
        },
      });
      await fs.writeFile(lockPath, JSON.stringify(lockData, null, 2));

      const iosRoot1 = await resolveTandemNativeSdk('ios', {
        env: { YURI_SWARM_SDKS_LOCKFILE: lockPath, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
      });
      expect(path.basename(iosRoot1)).toBe('Tandem-SDK-ios-arm64');
      await expect(fs.stat(path.join(iosRoot1, 'include/tandem.h'))).resolves.toBeDefined();

      // Second resolve MUST hit cache without hitting HTTP server again
      const iosRoot2 = await resolveTandemNativeSdk('ios', {
        env: { YURI_SWARM_SDKS_LOCKFILE: lockPath, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
      });
      expect(iosRoot2).toBe(iosRoot1);
      expect(server.hits.get('/releases/download/sdk/v0.6.0/Tandem-SDK-ios-arm64.tar.gz')).toBe(1);
      expect(server.hits.get('/objects/Tandem-SDK-ios-arm64.tar.gz')).toBe(1);

      const androidRoot = await resolveTandemNativeSdk('android', {
        env: { YURI_SWARM_SDKS_LOCKFILE: lockPath, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
      });
      expect(path.basename(androidRoot)).toBe('Tandem-SDK-android-arm64');
      await expect(fs.stat(path.join(androidRoot, 'jniLibs/arm64-v8a/libtandem_sdk.so'))).resolves.toBeDefined();

      // Bad archive sha256 MUST fail closed
      const badShaLock = path.join(root, 'bad-sha.lock.json');
      const badShaData = structuredClone(lockData);
      badShaData.sdks.tandem.mobile.ios.sha256 = '0'.repeat(64);
      await fs.writeFile(badShaLock, JSON.stringify(badShaData));
      await expect(
        resolveTandemNativeSdk('ios', {
          env: { YURI_SWARM_SDKS_LOCKFILE: badShaLock, YURI_SWARM_SDKS_CACHE_DIR: path.join(root, 'cache-bad-sha') },
        }),
      ).rejects.toThrow(/sha-?256|mismatch/i);

      // Bad entrySha256 MUST fail closed
      const badEntryLock = path.join(root, 'bad-entry.lock.json');
      const badEntryData = structuredClone(lockData);
      badEntryData.sdks.tandem.mobile.ios.entrySha256 = 'f'.repeat(64);
      await fs.writeFile(badEntryLock, JSON.stringify(badEntryData));
      await expect(
        resolveTandemNativeSdk('ios', {
          env: { YURI_SWARM_SDKS_LOCKFILE: badEntryLock, YURI_SWARM_SDKS_CACHE_DIR: path.join(root, 'cache-bad-entry') },
        }),
      ).rejects.toThrow(/sha-?256|mismatch/i);

      // Redirect downgrade to external plain HTTP MUST be refused
      const downgradeLock = path.join(root, 'downgrade.lock.json');
      const downgradeData = structuredClone(lockData);
      downgradeData.sdks.tandem.mobile.ios.url = `${server.baseUrl}/releases/downgrade.tar.gz`;
      await fs.writeFile(downgradeLock, JSON.stringify(downgradeData));
      await expect(
        resolveTandemNativeSdk('ios', {
          env: { YURI_SWARM_SDKS_LOCKFILE: downgradeLock, YURI_SWARM_SDKS_CACHE_DIR: path.join(root, 'cache-downgrade') },
        }),
      ).rejects.toThrow(/insecure|protocol/i);

      // Unreleased lockfile without YURI_TANDEM_MOBILE_SDK_DIR MUST fail closed (never auto-scan siblings)
      const unreleasedLock = path.join(root, 'unreleased.lock.json');
      await fs.writeFile(unreleasedLock, JSON.stringify(makeLockfileJson({ releaseStatus: 'unreleased', mobile: {} })));
      await expect(
        resolveTandemNativeSdk('ios', {
          env: { YURI_SWARM_SDKS_LOCKFILE: unreleasedLock, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
        }),
      ).rejects.toThrow(/unreleased|locked|YURI_TANDEM_MOBILE_SDK_DIR/i);
    } finally {
      await server.close();
    }
  });

  it('rejects tar.gz archive path traversal and escaping symlinks before returning', async () => {
    const root = await makeTempDir('yuri-tandem-mobile-traversal-');
    const distDir = path.join(root, 'dist');
    const cacheDir = path.join(root, 'cache');
    await fs.mkdir(distDir, { recursive: true });

    const archivePath = path.join(distDir, 'Tandem-SDK-ios-arm64.tar.gz');
    const pyScript = `
import io, tarfile, sys
with tarfile.open(sys.argv[1], 'w:gz') as tf:
    data = b'pwned'
    info = tarfile.TarInfo('../escape.h')
    info.size = len(data)
    tf.addfile(info, io.BytesIO(data))
`;
    const py = spawnSync('python3', ['-c', pyScript, archivePath], { encoding: 'utf8' });
    expect(py.status, py.stderr).toBe(0);
    const bytes = await fs.readFile(archivePath);
    await fs.writeFile(`${archivePath}.sha256`, `${sha256Buffer(bytes)}  Tandem-SDK-ios-arm64.tar.gz\n`);

    await expect(
      resolveTandemNativeSdk('ios', {
        env: { YURI_TANDEM_MOBILE_SDK_DIR: distDir, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
      }),
    ).rejects.toThrow(/traversal|unsafe/i);

    // Escaping symlink inside tar.gz MUST also be rejected
    const symDistDir = path.join(root, 'sym-dist');
    await fs.mkdir(symDistDir, { recursive: true });
    const symArchivePath = path.join(symDistDir, 'Tandem-SDK-android-arm64.tar.gz');
    const pySymScript = `
import io, tarfile, sys
with tarfile.open(sys.argv[1], 'w:gz') as tf:
    data = b'/* ok */'
    h = tarfile.TarInfo('Tandem-SDK-android-arm64/include/tandem.h')
    h.size = len(data)
    tf.addfile(h, io.BytesIO(data))
    link = tarfile.TarInfo('Tandem-SDK-android-arm64/evil_link')
    link.type = tarfile.SYMTYPE
    link.linkname = '/etc/hosts'
    tf.addfile(link)
`;
    const pySym = spawnSync('python3', ['-c', pySymScript, symArchivePath], { encoding: 'utf8' });
    expect(pySym.status, pySym.stderr).toBe(0);
    const symBytes = await fs.readFile(symArchivePath);
    await fs.writeFile(`${symArchivePath}.sha256`, `${sha256Buffer(symBytes)}  Tandem-SDK-android-arm64.tar.gz\n`);

    await expect(
      resolveTandemNativeSdk('android', {
        env: { YURI_TANDEM_MOBILE_SDK_DIR: symDistDir, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
      }),
    ).rejects.toThrow(/symlink|escaping/i);

    // Checksum file naming a different archive MUST fail closed
    const mismatchNameDir = path.join(root, 'mismatch-name');
    await fs.mkdir(mismatchNameDir, { recursive: true });
    const validIos = await createMockMobileArchive(mismatchNameDir, 'ios');
    await fs.writeFile(
      path.join(mismatchNameDir, `${validIos.archiveFilename}.sha256`),
      `${validIos.sha256}  Tandem-SDK-android-arm64.tar.gz\n`,
    );
    await expect(
      resolveTandemNativeSdk('ios', {
        env: { YURI_TANDEM_MOBILE_SDK_DIR: mismatchNameDir, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
      }),
    ).rejects.toThrow(/checksum/i);
  });

  const REAL_MOBILE_DIST_DIR = String(process.env.YURI_TEST_TANDEM_MOBILE_SDK_DIR ?? '').trim();
  it.skipIf(!REAL_MOBILE_DIST_DIR)(
    'resolves real Tandem iOS and Android release tar.gz archives from YURI_TEST_TANDEM_MOBILE_SDK_DIR',
    async () => {
      const cacheDir = await makeTempDir('yuri-tandem-mobile-real-cache-');

      const iosRoot = await resolveTandemNativeSdk('ios', {
        env: { YURI_TANDEM_MOBILE_SDK_DIR: REAL_MOBILE_DIST_DIR, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
      });
      expect(path.basename(iosRoot)).toBe('Tandem-SDK-ios-arm64');
      await expect(fs.stat(path.join(iosRoot, 'include/tandem.h'))).resolves.toBeDefined();
      await expect(fs.stat(path.join(iosRoot, 'libtandem_sdk.xcframework/Info.plist'))).resolves.toBeDefined();
      await expect(fs.stat(path.join(iosRoot, 'ios-arm64/libtandem_sdk.a'))).resolves.toBeDefined();
      await expect(fs.stat(path.join(iosRoot, 'ios-sim-arm64/libtandem_sdk.a'))).resolves.toBeDefined();
      await expect(fs.stat(path.join(iosRoot, 'bindings/swift/Package.swift'))).resolves.toBeDefined();
      await expect(fs.readFile(path.join(iosRoot, 'bindings/swift/Sources/Tandem/TandemTransit.swift'), 'utf8')).resolves.toContain('class TandemTransit');

      const androidRoot = await resolveTandemNativeSdk('android', {
        env: { YURI_TANDEM_MOBILE_SDK_DIR: REAL_MOBILE_DIST_DIR, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
      });
      expect(path.basename(androidRoot)).toBe('Tandem-SDK-android-arm64');
      await expect(fs.readFile(path.join(androidRoot, 'bindings/android/java/dev/yee94/tandem/TandemTransit.java'), 'utf8')).resolves.toContain('class TandemTransit');
      await expect(fs.stat(path.join(androidRoot, 'include/tandem.h'))).resolves.toBeDefined();
      await expect(fs.stat(path.join(androidRoot, 'jniLibs/arm64-v8a/libtandem_sdk.so'))).resolves.toBeDefined();
      await expect(fs.stat(path.join(androidRoot, 'jniLibs/arm64-v8a/libtandem_jni.so'))).resolves.toBeDefined();
      await expect(
        fs.stat(path.join(androidRoot, 'bindings/android/kotlin/dev/yee94/tandem/Tandem.kt')),
      ).resolves.toBeDefined();
    },
  );
});
