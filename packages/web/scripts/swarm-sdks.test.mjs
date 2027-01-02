import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SWARM_SDKS_LOCKFILE,
  parseSwarmTarget,
  prepareSafeGatewayOutDir,
  readSwarmSdksLockfile,
  resolveBunBinary,
  resolveSwarmSdkSources,
  stageSwarmSdks,
  stageTandemBuildProfile,
  validateTandemBuildProfile,
  verifyStagedSwarmSdks,
} from './swarm-sdks.mjs';
import { stageWebFilesForPortable } from './portable/build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const BUILD_GATEWAY_SCRIPT = path.join(HERE, 'build-gateway.mjs');
const PORTABLE_VERIFY_SCRIPT = path.join(HERE, 'portable/verify.mjs');
const BUILD_DESKTOP_SCRIPT = path.join(REPO_ROOT, 'packages/nsh/scripts/build-desktop.mjs');

const tempDirs = [];

async function makeTempDir(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function writeUnreleasedLockfile(dir) {
  const lockPath = path.join(dir, 'unreleased.lock.json');
  await fs.writeFile(
    lockPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        targetPlatforms: ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64'],
        sdks: {
          tandem: {
            contract: 'tandem.network/1',
            abiMajor: 1,
            releaseStatus: 'unreleased',
            version: null,
            repository: 'yee94/tandem',
            bundle: null,
            native: {},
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
      },
      null,
      2,
    ),
  );
  return lockPath;
}

describe('swarm-sdks Slice 1: strict source policy & offline-safe lockfile contract', () => {
  it('validates the repository lockfile schema offline whether unreleased or locked', async () => {
    const lock = await readSwarmSdksLockfile(DEFAULT_SWARM_SDKS_LOCKFILE);
    expect(lock.schemaVersion).toBe(1);
    expect(lock.sdks.tandem.contract).toBe('tandem.network/1');
    expect(lock.sdks.tandem.abiMajor).toBe(1);
    expect(['unreleased', 'locked']).toContain(lock.sdks.tandem.releaseStatus);
    expect(lock.sdks.folio.contract).toBe('folio.replication/1');
    expect(lock.sdks.folio.abiMajor).toBe(1);
    expect(['unreleased', 'locked']).toContain(lock.sdks.folio.releaseStatus);
  });

  it('never auto-discovers tandem/Folio from cwd or sibling directories when no explicit source or release lock is set', async () => {
    const root = await makeTempDir('yuri-swarm-no-cwd-');
    const unreleasedLock = await writeUnreleasedLockfile(root);
    const fakeCwd = path.join(root, 'yuri');
    await fs.mkdir(path.join(fakeCwd, 'packages/web'), { recursive: true });
    // Create decoy sibling and cwd directories that MUST be ignored
    for (const base of [root, fakeCwd]) {
      await fs.mkdir(path.join(base, 'tandem/sdk'), { recursive: true });
      await fs.mkdir(path.join(base, 'tandem/build'), { recursive: true });
      await fs.writeFile(path.join(base, 'tandem/sdk/network.ts'), 'export const Tandem = { open() {} };');
      await fs.writeFile(path.join(base, 'tandem/build/libtandem_sdk.dylib'), 'decoy');
      await fs.mkdir(path.join(base, 'Folio/sdk'), { recursive: true });
      await fs.mkdir(path.join(base, 'Folio/build'), { recursive: true });
      await fs.writeFile(path.join(base, 'Folio/sdk/replication.ts'), 'export const openReplica = () => {};');
      await fs.writeFile(path.join(base, 'Folio/build/libfolio.dylib'), 'decoy');
    }

    const result = await resolveSwarmSdkSources({
      env: {},
      target: parseSwarmTarget({}),
      lockfilePath: unreleasedLock,
    });

    expect(result.mode).toBe('skipped');
    expect(result.reason).toBe('unreleased_and_unconfigured');
    expect(result.tandem).toBeNull();
    expect(result.folio).toBeNull();
  });

  it('fails closed when required is enabled but neither release lock nor explicit local dev artifacts are configured', async () => {
    const root = await makeTempDir('yuri-swarm-req-unreleased-');
    const unreleasedLock = await writeUnreleasedLockfile(root);
    await expect(
      resolveSwarmSdkSources({
        env: { YURI_SWARM_SDKS_REQUIRED: '1' },
        target: parseSwarmTarget({}),
        lockfilePath: unreleasedLock,
      }),
    ).rejects.toThrow(/required|unreleased/i);
  });

  it('stays runnable offline even when the lockfile is locked to remote HTTPS URLs via explicit local dev override or skip', async () => {
    const root = await makeTempDir('yuri-swarm-locked-offline-');
    const target = { platform: 'darwin', arch: 'arm64', key: 'darwin-arm64' };
    const lockedRemotePath = path.join(root, 'locked-remote.lock.json');
    await fs.writeFile(
      lockedRemotePath,
      JSON.stringify({
        schemaVersion: 1,
        targetPlatforms: ['darwin-arm64'],
        sdks: {
          tandem: {
            contract: 'tandem.network/1',
            abiMajor: 1,
            releaseStatus: 'locked',
            version: '1.0.0',
            repository: 'yee94/tandem',
            bundle: {
              url: 'https://releases.invalid/tandem-1.0.0.tar.gz',
              sha256: 'a'.repeat(64),
              format: 'tar.gz',
              entry: 'sdk/network.ts',
            },
            native: {
              'darwin-arm64': {
                url: 'https://releases.invalid/tandem-1.0.0.tar.gz',
                sha256: 'a'.repeat(64),
                format: 'tar.gz',
                entry: 'build/libtandem_sdk.dylib',
              },
            },
          },
          folio: {
            contract: 'folio.replication/1',
            abiMajor: 1,
            releaseStatus: 'locked',
            version: '1.0.0',
            repository: 'yee94/Folio',
            bundle: {
              url: 'https://releases.invalid/folio-1.0.0.tar.gz',
              sha256: 'b'.repeat(64),
              format: 'tar.gz',
              entry: 'sdk/replication.ts',
            },
            native: {
              'darwin-arm64': {
                url: 'https://releases.invalid/folio-1.0.0.tar.gz',
                sha256: 'b'.repeat(64),
                format: 'tar.gz',
                entry: 'build/libfolio.dylib',
              },
            },
          },
        },
      }),
    );

    const skipped = await resolveSwarmSdkSources({
      env: { YURI_SWARM_SDKS_SKIP: '1' },
      target,
      lockfilePath: lockedRemotePath,
    });
    expect(skipped.mode).toBe('skipped');
    expect(skipped.reason).toBe('explicitly_skipped');

    const tandemDir = path.join(root, 'local-tandem');
    const folioDir = path.join(root, 'local-folio');
    await fs.mkdir(path.join(tandemDir, 'sdk'), { recursive: true });
    await fs.mkdir(path.join(tandemDir, 'build'), { recursive: true });
    await fs.mkdir(path.join(folioDir, 'sdk'), { recursive: true });
    await fs.mkdir(path.join(folioDir, 'build'), { recursive: true });
    await fs.writeFile(path.join(tandemDir, 'sdk/network.ts'), 'export const Tandem = { open() {} };');
    await fs.writeFile(path.join(tandemDir, 'build/libtandem_sdk.dylib'), 'local-t');
    await fs.writeFile(path.join(folioDir, 'sdk/replication.ts'), 'export const openReplica = () => {};');
    await fs.writeFile(path.join(folioDir, 'build/libfolio.dylib'), 'local-f');

    const overridden = await resolveSwarmSdkSources({
      env: { YURI_SWARM_TANDEM_DIR: tandemDir, YURI_SWARM_FOLIO_DIR: folioDir },
      target,
      lockfilePath: lockedRemotePath,
    });
    expect(overridden.mode).toBe('staged');
    expect(overridden.tandem.source).toBe('local-dev');
    expect(overridden.folio.source).toBe('local-dev');
  });

  it('resolves explicit local dev directories and rejects missing files or sha256 mismatch', async () => {
    const root = await makeTempDir('yuri-swarm-local-dev-');
    const unreleasedLock = await writeUnreleasedLockfile(root);
    const target = { platform: 'darwin', arch: 'arm64', key: 'darwin-arm64' };
    const tandemDir = path.join(root, 'local-tandem');
    const folioDir = path.join(root, 'local-folio');
    await fs.mkdir(path.join(tandemDir, 'sdk'), { recursive: true });
    await fs.mkdir(path.join(tandemDir, 'build'), { recursive: true });
    await fs.mkdir(path.join(folioDir, 'sdk'), { recursive: true });
    await fs.mkdir(path.join(folioDir, 'build'), { recursive: true });
    await fs.writeFile(path.join(tandemDir, 'sdk/network.ts'), 'export const Tandem = { open() {} };');
    await fs.writeFile(path.join(tandemDir, 'build/libtandem_sdk.dylib'), 'tandem-bin');
    await fs.writeFile(path.join(folioDir, 'sdk/replication.ts'), 'export const openReplica = () => {};');
    await fs.writeFile(path.join(folioDir, 'build/libfolio.dylib'), 'folio-bin');

    const resolved = await resolveSwarmSdkSources({
      env: {
        YURI_SWARM_TANDEM_DIR: tandemDir,
        YURI_SWARM_FOLIO_DIR: folioDir,
      },
      target,
      lockfilePath: unreleasedLock,
    });

    expect(resolved.mode).toBe('staged');
    expect(resolved.tandem.source).toBe('local-dev');
    expect(resolved.tandem.entryPath).toBe(path.join(tandemDir, 'sdk/network.ts'));
    expect(resolved.tandem.nativeLibPath).toBe(path.join(tandemDir, 'build/libtandem_sdk.dylib'));
    expect(resolved.folio.source).toBe('local-dev');
    expect(resolved.folio.entryPath).toBe(path.join(folioDir, 'sdk/replication.ts'));
    expect(resolved.folio.nativeLibPath).toBe(path.join(folioDir, 'build/libfolio.dylib'));

    // Missing explicit path must fail closed
    await expect(
      resolveSwarmSdkSources({
        env: {
          YURI_SWARM_TANDEM_DIR: path.join(root, 'does-not-exist'),
          YURI_SWARM_FOLIO_DIR: folioDir,
        },
        target,
        lockfilePath: unreleasedLock,
      }),
    ).rejects.toThrow(/missing|not found/i);

    // Mismatched explicit native sha256 must fail closed
    await expect(
      resolveSwarmSdkSources({
        env: {
          YURI_SWARM_TANDEM_DIR: tandemDir,
          YURI_SWARM_TANDEM_NATIVE_SHA256: '0'.repeat(64),
          YURI_SWARM_FOLIO_DIR: folioDir,
        },
        target,
        lockfilePath: unreleasedLock,
      }),
    ).rejects.toThrow(/sha-?256|checksum|hash/i);

    // Configuring only one SDK without the other must fail closed
    await expect(
      resolveSwarmSdkSources({
        env: { YURI_SWARM_TANDEM_DIR: tandemDir },
        target,
        lockfilePath: unreleasedLock,
      }),
    ).rejects.toThrow(/Folio/i);
  });
});

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function createTarGz(srcDir, archivePath) {
  const res = spawnSync('tar', ['-czf', archivePath, '-C', srcDir, '.'], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`tar failed: ${res.stderr}`);
  }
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

describe('swarm-sdks Slice 2: hash-locked release fetch, Bun bundling, cache reuse & fail-closed verification', () => {
  it('downloads hash-locked tar.gz bundles & native libs, compiles with real Bun, reuses cache, and verifies integrity', async () => {
    const root = await makeTempDir('yuri-swarm-release-');
    const target = { platform: 'darwin', arch: 'arm64', key: 'darwin-arm64' };

    const tandemSrc = path.join(root, 'src-tandem');
    await fs.mkdir(path.join(tandemSrc, 'sdk'), { recursive: true });
    await fs.writeFile(path.join(tandemSrc, 'sdk/helper.ts'), 'export const VERSION: string = "0.1.0-test";\n');
    await fs.writeFile(
      path.join(tandemSrc, 'sdk/network.ts'),
      'import { VERSION } from "./helper.ts";\nexport const Tandem = { version: VERSION, async open() { return { close() {} }; } };\n',
    );
    const tandemArchive = path.join(root, 'tandem-sdk.tar.gz');
    createTarGz(tandemSrc, tandemArchive);

    const folioSrc = path.join(root, 'src-folio');
    await fs.mkdir(path.join(folioSrc, 'sdk'), { recursive: true });
    await fs.mkdir(path.join(folioSrc, 'core'), { recursive: true });
    await fs.writeFile(path.join(folioSrc, 'core/index.ts'), 'export const FOLIO_ABI_MAJOR: number = 1;\n');
    await fs.writeFile(
      path.join(folioSrc, 'sdk/replication.ts'),
      'import { FOLIO_ABI_MAJOR } from "../core/index.ts";\nexport const FOLIO_CONTRACT_ID = "folio.replication/1";\nexport function abiMajor() { return FOLIO_ABI_MAJOR; }\n',
    );
    const folioArchive = path.join(root, 'folio-sdk.tar.gz');
    createTarGz(folioSrc, folioArchive);

    const tandemArchiveBuf = await fs.readFile(tandemArchive);
    const folioArchiveBuf = await fs.readFile(folioArchive);
    const tandemNativeBuf = Buffer.from('TANDEM-NATIVE-RELEASE-BYTES');
    const folioNativeBuf = Buffer.from('FOLIO-NATIVE-RELEASE-BYTES');

    const server = await startStaticArtifactServer(
      new Map([
        ['/tandem-sdk.tar.gz', tandemArchiveBuf],
        ['/libtandem_sdk.dylib', tandemNativeBuf],
        ['/folio-sdk.tar.gz', folioArchiveBuf],
        ['/libfolio.dylib', folioNativeBuf],
      ]),
    );

    try {
      const lockfilePath = path.join(root, 'swarm-sdks.lock.json');
      await fs.writeFile(
        lockfilePath,
        JSON.stringify(
          {
            schemaVersion: 1,
            targetPlatforms: ['darwin-arm64'],
            sdks: {
              tandem: {
                contract: 'tandem.network/1',
                abiMajor: 1,
                releaseStatus: 'locked',
                version: '0.1.0',
                repository: 'yee94/tandem',
                bundle: {
                  url: `${server.baseUrl}/tandem-sdk.tar.gz`,
                  sha256: sha256Buffer(tandemArchiveBuf),
                  format: 'tar.gz',
                  entry: 'sdk/network.ts',
                },
                native: {
                  'darwin-arm64': {
                    url: `${server.baseUrl}/libtandem_sdk.dylib`,
                    sha256: sha256Buffer(tandemNativeBuf),
                    format: 'file',
                    filename: 'libtandem_sdk.dylib',
                  },
                },
              },
              folio: {
                contract: 'folio.replication/1',
                abiMajor: 1,
                releaseStatus: 'locked',
                version: '0.1.0',
                repository: 'yee94/Folio',
                bundle: {
                  url: `${server.baseUrl}/folio-sdk.tar.gz`,
                  sha256: sha256Buffer(folioArchiveBuf),
                  format: 'tar.gz',
                  entry: 'sdk/replication.ts',
                },
                native: {
                  'darwin-arm64': {
                    url: `${server.baseUrl}/libfolio.dylib`,
                    sha256: sha256Buffer(folioNativeBuf),
                    format: 'file',
                    filename: 'libfolio.dylib',
                  },
                },
              },
            },
          },
          null,
          2,
        ),
      );

      const cacheDir = path.join(root, 'cache');
      const outDir1 = path.join(root, 'dist-gateway-1');
      await fs.mkdir(outDir1, { recursive: true });

      const first = await stageSwarmSdks({
        outDir: outDir1,
        target,
        env: {
          YURI_SWARM_SDKS_LOCKFILE: lockfilePath,
          YURI_SWARM_SDKS_CACHE_DIR: cacheDir,
        },
      });
      expect(first.mode).toBe('staged');
      expect(first.manifest.sdks.tandem.source).toBe('release-locked');
      expect(first.manifest.sdks.tandem.version).toBe('0.1.0');
      expect(first.manifest.sdks.folio.source).toBe('release-locked');
      expect(first.manifest.sdks.folio.version).toBe('0.1.0');

      const verified = await verifyStagedSwarmSdks(outDir1, { target, required: true });
      expect(verified.present).toBe(true);
      expect(verified.manifest.sdks.tandem.bundle.path).toBe('vendor/tandem/network.mjs');
      expect(verified.manifest.sdks.folio.bundle.path).toBe('vendor/folio/replication.mjs');
      expect(verified.manifest.sdks.tandem.native.path).toBe('native/darwin-arm64/libtandem_sdk.dylib');
      expect(verified.manifest.sdks.folio.native.path).toBe('native/darwin-arm64/libfolio.dylib');
      const lock = await readSwarmSdksLockfile(lockfilePath);
      const verifyRelease = () => verifyStagedSwarmSdks(outDir1, { target, required: true, releaseLock: lock });
      await expect(verifyRelease()).resolves.toMatchObject({ present: true });
      lock.sdks.tandem.version = '0.2.0';
      await expect(verifyRelease()).rejects.toThrow('tandem release mismatch');
      lock.sdks.tandem.version = '0.1.0';
      lock.sdks.folio.native[target.key].sha256 = 'a'.repeat(64);
      await expect(verifyRelease()).rejects.toThrow('folio release mismatch');

      // Bundled ESM files must be self-contained (inlined helper.ts / core/index.ts, no sibling imports)
      const tandemBundled = await fs.readFile(path.join(outDir1, 'vendor/tandem/network.mjs'), 'utf8');
      expect(tandemBundled).toContain('0.1.0-test');
      expect(tandemBundled).not.toContain('./helper.ts');
      const folioBundled = await fs.readFile(path.join(outDir1, 'vendor/folio/replication.mjs'), 'utf8');
      expect(folioBundled).toContain('folio.replication/1');
      expect(folioBundled).not.toContain('../core/index.ts');

      expect(server.hits.get('/tandem-sdk.tar.gz')).toBe(1);
      expect(server.hits.get('/libtandem_sdk.dylib')).toBe(1);

      // Second run must reuse verified cache with ZERO extra HTTP fetches
      const outDir2 = path.join(root, 'dist-gateway-2');
      await fs.mkdir(outDir2, { recursive: true });
      await stageSwarmSdks({
        outDir: outDir2,
        target,
        env: {
          YURI_SWARM_SDKS_LOCKFILE: lockfilePath,
          YURI_SWARM_SDKS_CACHE_DIR: cacheDir,
        },
      });
      expect(server.hits.get('/tandem-sdk.tar.gz')).toBe(1);
      expect(server.hits.get('/libtandem_sdk.dylib')).toBe(1);
      await expect(verifyStagedSwarmSdks(outDir2, { target, required: true })).resolves.toMatchObject({ present: true });

      // Tampering any staged file MUST fail verification
      await fs.appendFile(path.join(outDir2, 'native/darwin-arm64/libfolio.dylib'), 'TAMPERED');
      await expect(verifyStagedSwarmSdks(outDir2, { target, required: true })).rejects.toThrow(/sha-?256|mismatch/i);
    } finally {
      await server.close();
    }
  });

  it('rejects hash mismatch, insecure non-HTTPS URLs, and cleans up partial outputs on failure', async () => {
    const root = await makeTempDir('yuri-swarm-reject-');
    const target = { platform: 'darwin', arch: 'arm64', key: 'darwin-arm64' };
    const goodBytes = Buffer.from('export const Tandem = { open() {} };');
    const server = await startStaticArtifactServer(
      new Map([
        ['/network.mjs', goodBytes],
        ['/libtandem_sdk.dylib', Buffer.from('corrupted-bytes')],
        ['/replication.mjs', Buffer.from('export const openReplica = () => {};')],
        ['/libfolio.dylib', Buffer.from('folio-bytes')],
      ]),
    );

    try {
      // 1. Insecure external HTTP URL must be rejected
      const insecureLock = path.join(root, 'insecure.lock.json');
      await fs.writeFile(
        insecureLock,
        JSON.stringify({
          schemaVersion: 1,
          targetPlatforms: ['darwin-arm64'],
          sdks: {
            tandem: {
              contract: 'tandem.network/1',
              abiMajor: 1,
              releaseStatus: 'locked',
              version: '0.1.0',
              repository: 'yee94/tandem',
              bundle: { url: 'http://example.com/network.mjs', sha256: sha256Buffer(goodBytes), format: 'file' },
              native: {
                'darwin-arm64': { url: 'https://example.com/lib.dylib', sha256: 'a'.repeat(64), format: 'file' },
              },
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
        }),
      );
      await expect(readSwarmSdksLockfile(insecureLock)).rejects.toThrow(/insecure|protocol/i);

      // 2. SHA-256 mismatch on release artifact must fail closed AND leave no partial vendor/native files
      const badHashLock = path.join(root, 'bad-hash.lock.json');
      await fs.writeFile(
        badHashLock,
        JSON.stringify({
          schemaVersion: 1,
          targetPlatforms: ['darwin-arm64'],
          sdks: {
            tandem: {
              contract: 'tandem.network/1',
              abiMajor: 1,
              releaseStatus: 'locked',
              version: '0.1.0',
              repository: 'yee94/tandem',
              bundle: { url: `${server.baseUrl}/network.mjs`, sha256: sha256Buffer(goodBytes), format: 'file' },
              native: {
                'darwin-arm64': {
                  url: `${server.baseUrl}/libtandem_sdk.dylib`,
                  sha256: 'f'.repeat(64),
                  format: 'file',
                },
              },
            },
            folio: {
              contract: 'folio.replication/1',
              abiMajor: 1,
              releaseStatus: 'locked',
              version: '0.1.0',
              repository: 'yee94/Folio',
              bundle: {
                url: `${server.baseUrl}/replication.mjs`,
                sha256: sha256Buffer(Buffer.from('export const openReplica = () => {};')),
                format: 'file',
              },
              native: {
                'darwin-arm64': {
                  url: `${server.baseUrl}/libfolio.dylib`,
                  sha256: sha256Buffer(Buffer.from('folio-bytes')),
                  format: 'file',
                },
              },
            },
          },
        }),
      );

      const outDir = path.join(root, 'dist-gateway-failed');
      await fs.mkdir(outDir, { recursive: true });
      await expect(
        stageSwarmSdks({
          outDir,
          target,
          env: {
            YURI_SWARM_SDKS_LOCKFILE: badHashLock,
            YURI_SWARM_SDKS_CACHE_DIR: path.join(root, 'cache'),
          },
        }),
      ).rejects.toThrow(/sha-?256|mismatch/i);

      await expect(fs.access(path.join(outDir, 'vendor'))).rejects.toThrow();
      await expect(fs.access(path.join(outDir, 'native'))).rejects.toThrow();
    } finally {
      await server.close();
    }
  });

  it('rejects tar.gz archive path traversal entries before extracting', async () => {
    const root = await makeTempDir('yuri-swarm-traversal-');
    const target = { platform: 'darwin', arch: 'arm64', key: 'darwin-arm64' };
    // Build a malicious tar.gz containing a ../escape.ts member using python3 tarfile
    const maliciousArchive = path.join(root, 'malicious.tar.gz');
    const py = spawnSync(
      'python3',
      [
        '-c',
        `import io, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tf:
    data = b"export const evil = true;\\n"
    info = tarfile.TarInfo(name="../escape.ts")
    info.size = len(data)
    tf.addfile(info, io.BytesIO(data))
`,
        maliciousArchive,
      ],
      { encoding: 'utf8' },
    );
    expect(py.status, py.stderr).toBe(0);

    const archiveBuf = await fs.readFile(maliciousArchive);
    const nativeBuf = Buffer.from('native-bytes');
    const server = await startStaticArtifactServer(
      new Map([
        ['/malicious.tar.gz', archiveBuf],
        ['/lib.dylib', nativeBuf],
      ]),
    );

    try {
      const lockPath = path.join(root, 'traversal.lock.json');
      await fs.writeFile(
        lockPath,
        JSON.stringify({
          schemaVersion: 1,
          targetPlatforms: ['darwin-arm64'],
          sdks: {
            tandem: {
              contract: 'tandem.network/1',
              abiMajor: 1,
              releaseStatus: 'locked',
              version: '0.1.0',
              repository: 'yee94/tandem',
              bundle: {
                url: `${server.baseUrl}/malicious.tar.gz`,
                sha256: sha256Buffer(archiveBuf),
                format: 'tar.gz',
                entry: 'sdk/network.ts',
              },
              native: {
                'darwin-arm64': {
                  url: `${server.baseUrl}/lib.dylib`,
                  sha256: sha256Buffer(nativeBuf),
                  format: 'file',
                },
              },
            },
            folio: {
              contract: 'folio.replication/1',
              abiMajor: 1,
              releaseStatus: 'locked',
              version: '0.1.0',
              repository: 'yee94/Folio',
              bundle: {
                url: `${server.baseUrl}/malicious.tar.gz`,
                sha256: sha256Buffer(archiveBuf),
                format: 'tar.gz',
                entry: 'sdk/replication.ts',
              },
              native: {
                'darwin-arm64': {
                  url: `${server.baseUrl}/lib.dylib`,
                  sha256: sha256Buffer(nativeBuf),
                  format: 'file',
                },
              },
            },
          },
        }),
      );

      const outDir = path.join(root, 'out');
      await fs.mkdir(outDir, { recursive: true });
      await expect(
        stageSwarmSdks({
          outDir,
          target,
          env: {
            YURI_SWARM_SDKS_LOCKFILE: lockPath,
            YURI_SWARM_SDKS_CACHE_DIR: path.join(root, 'cache'),
          },
        }),
      ).rejects.toThrow(/traversal|unsafe/i);
    } finally {
      await server.close();
    }
  });

  it('supports combined release tar.gz over HTTP 302 redirect (single download shared by bundle & native), entrySha256, file:// archives, and blocks insecure redirect downgrade', async () => {
    const root = await makeTempDir('yuri-swarm-combined-archive-');
    const target = { platform: 'darwin', arch: 'arm64', key: 'darwin-arm64' };

    // Build combined Tandem release archive matching Tandem-SDK-macos-arm64.tar.gz layout
    const tandemStage = path.join(root, 'stage-tandem');
    const tandemPkgDir = path.join(tandemStage, 'Tandem-SDK-macos-arm64');
    await fs.mkdir(path.join(tandemPkgDir, 'sdk'), { recursive: true });
    await fs.mkdir(path.join(tandemPkgDir, 'build'), { recursive: true });
    await fs.writeFile(path.join(tandemPkgDir, 'sdk/native.ts'), 'export const ABI = 1;\n');
    await fs.writeFile(
      path.join(tandemPkgDir, 'sdk/network.ts'),
      'import { ABI } from "./native.ts";\nexport const Tandem = { abiMajor: ABI, async open() { return { close() {} }; } };\n',
    );
    const tandemNativeBytes = Buffer.from('TANDEM-COMBINED-NATIVE-LIB');
    await fs.writeFile(path.join(tandemPkgDir, 'build/libtandem_sdk.dylib'), tandemNativeBytes);
    const tandemArchive = path.join(root, 'Tandem-SDK-macos-arm64.tar.gz');
    createTarGz(tandemStage, tandemArchive);
    const tandemArchiveBuf = await fs.readFile(tandemArchive);

    // Build combined Folio release archive consumed via file:// URL
    const folioStage = path.join(root, 'stage-folio');
    await fs.mkdir(path.join(folioStage, 'sdk'), { recursive: true });
    await fs.mkdir(path.join(folioStage, 'build'), { recursive: true });
    await fs.writeFile(path.join(folioStage, 'sdk/replication.ts'), 'export const FOLIO_CONTRACT_ID = "folio.replication/1";\n');
    const folioNativeBytes = Buffer.from('FOLIO-FILE-URL-NATIVE-LIB');
    await fs.writeFile(path.join(folioStage, 'build/libfolio.dylib'), folioNativeBytes);
    const folioArchive = path.join(root, 'Folio-SDK-macos-arm64.tar.gz');
    createTarGz(folioStage, folioArchive);
    const folioArchiveBuf = await fs.readFile(folioArchive);

    const server = await startStaticArtifactServer(
      new Map([['/objects/Tandem-SDK-macos-arm64.tar.gz', tandemArchiveBuf]]),
      new Map([
        ['/releases/download/v0.6.0/Tandem-SDK-macos-arm64.tar.gz', '/objects/Tandem-SDK-macos-arm64.tar.gz'],
        ['/releases/downgrade.tar.gz', 'http://example.com/evil.tar.gz'],
      ]),
    );

    try {
      const lockPath = path.join(root, 'combined.lock.json');
      const tandemUrl = `${server.baseUrl}/releases/download/v0.6.0/Tandem-SDK-macos-arm64.tar.gz`;
      const tandemArchiveSha = sha256Buffer(tandemArchiveBuf);
      const folioUrl = pathToFileURL(folioArchive).href;
      const folioArchiveSha = sha256Buffer(folioArchiveBuf);

      await fs.writeFile(
        lockPath,
        JSON.stringify({
          schemaVersion: 1,
          targetPlatforms: ['darwin-arm64'],
          sdks: {
            tandem: {
              contract: 'tandem.network/1',
              abiMajor: 1,
              releaseStatus: 'locked',
              version: '0.6.0',
              repository: 'yee94/tandem',
              bundle: {
                url: tandemUrl,
                sha256: tandemArchiveSha,
                format: 'tar.gz',
                entry: 'Tandem-SDK-macos-arm64/sdk/network.ts',
              },
              native: {
                'darwin-arm64': {
                  url: tandemUrl,
                  sha256: tandemArchiveSha,
                  format: 'tar.gz',
                  entry: 'Tandem-SDK-macos-arm64/build/libtandem_sdk.dylib',
                  entrySha256: sha256Buffer(tandemNativeBytes),
                  filename: 'libtandem_sdk.dylib',
                },
              },
            },
            folio: {
              contract: 'folio.replication/1',
              abiMajor: 1,
              releaseStatus: 'locked',
              version: '0.1.0',
              repository: 'yee94/Folio',
              bundle: {
                url: folioUrl,
                sha256: folioArchiveSha,
                format: 'tar.gz',
                entry: 'sdk/replication.ts',
              },
              native: {
                'darwin-arm64': {
                  url: folioUrl,
                  sha256: folioArchiveSha,
                  format: 'tar.gz',
                  entry: 'build/libfolio.dylib',
                  entrySha256: sha256Buffer(folioNativeBytes),
                  filename: 'libfolio.dylib',
                },
              },
            },
          },
        }),
      );

      const cacheDir = path.join(root, 'cache');
      const outDir = path.join(root, 'dist-combined');
      await fs.mkdir(outDir, { recursive: true });
      const staged = await stageSwarmSdks({
        outDir,
        target,
        env: { YURI_SWARM_SDKS_LOCKFILE: lockPath, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
      });
      expect(staged.mode).toBe('staged');
      // Same archive shared by bundle & native MUST only be downloaded ONCE across the 302 redirect
      expect(server.hits.get('/releases/download/v0.6.0/Tandem-SDK-macos-arm64.tar.gz')).toBe(1);
      expect(server.hits.get('/objects/Tandem-SDK-macos-arm64.tar.gz')).toBe(1);
      await expect(verifyStagedSwarmSdks(outDir, { target, required: true })).resolves.toMatchObject({ present: true });

      // Bad entrySha256 must fail closed
      const badEntryLock = path.join(root, 'bad-entry-sha.lock.json');
      const parsedLock = JSON.parse(await fs.readFile(lockPath, 'utf8'));
      parsedLock.sdks.tandem.native['darwin-arm64'].entrySha256 = '0'.repeat(64);
      await fs.writeFile(badEntryLock, JSON.stringify(parsedLock));
      const badOut = path.join(root, 'dist-bad-entry');
      await fs.mkdir(badOut, { recursive: true });
      await expect(
        stageSwarmSdks({
          outDir: badOut,
          target,
          env: { YURI_SWARM_SDKS_LOCKFILE: badEntryLock, YURI_SWARM_SDKS_CACHE_DIR: cacheDir },
        }),
      ).rejects.toThrow(/sha-?256|mismatch/i);

      // Redirect downgrade to external non-HTTPS URL must be refused
      const downgradeLock = path.join(root, 'downgrade.lock.json');
      const parsedLock2 = JSON.parse(await fs.readFile(lockPath, 'utf8'));
      parsedLock2.sdks.tandem.bundle.url = `${server.baseUrl}/releases/downgrade.tar.gz`;
      await fs.writeFile(downgradeLock, JSON.stringify(parsedLock2));
      const freshCache = path.join(root, 'fresh-cache');
      await expect(
        stageSwarmSdks({
          outDir: path.join(root, 'dist-downgrade'),
          target,
          env: { YURI_SWARM_SDKS_LOCKFILE: downgradeLock, YURI_SWARM_SDKS_CACHE_DIR: freshCache },
        }),
      ).rejects.toThrow(/insecure|protocol/i);
    } finally {
      await server.close();
    }
  });
});

function cleanSwarmEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('YURI_SWARM_') ||
      key.startsWith('YURI_TANDEM_') ||
      key.startsWith('TANDEM_') ||
      key.startsWith('YURI_FOLIO_') ||
      key.startsWith('FOLIO_')
    ) {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

describe('swarm-sdks Slice 3: build-gateway.mjs & build-desktop.mjs staging integration', () => {
  it('build-gateway.mjs builds cleanly without SDKs when unreleased/unconfigured, and fails closed with --require-swarm-sdks', async () => {
    const bunBin = await resolveBunBinary();
    const fixtureRoot = await makeTempDir('yuri-build-gw-fixtures-');
    const unreleasedLock = await writeUnreleasedLockfile(fixtureRoot);
    const outDir = await makeTempDir('yuri-build-gw-unreleased-');

    const okRun = spawnSync(bunBin, [BUILD_GATEWAY_SCRIPT, '--out', outDir], {
      cwd: WEB_DIR,
      env: cleanSwarmEnv({ YURI_SWARM_SDKS_LOCKFILE: unreleasedLock }),
      encoding: 'utf8',
    });
    expect(okRun.status, okRun.stderr).toBe(0);
    await expect(fs.stat(path.join(outDir, 'index.mjs'))).resolves.toBeDefined();
    await expect(fs.stat(path.join(outDir, 'cli-support.mjs'))).resolves.toBeDefined();
    await expect(fs.stat(path.join(outDir, 'bridge-plugin.bundle.js'))).resolves.toBeDefined();
    // MUST NOT auto-discover sibling tandem/Folio repos
    await expect(fs.access(path.join(outDir, 'vendor/tandem/network.mjs'))).rejects.toThrow();
    await expect(fs.access(path.join(outDir, 'vendor/swarm-sdks.manifest.json'))).rejects.toThrow();

    // Rebuilding into the SAME gateway dist directory must succeed (marked as safe gateway dist)
    const rebuildRun = spawnSync(bunBin, [BUILD_GATEWAY_SCRIPT, '--out', outDir], {
      cwd: WEB_DIR,
      env: cleanSwarmEnv({ YURI_SWARM_SDKS_LOCKFILE: unreleasedLock }),
      encoding: 'utf8',
    });
    expect(rebuildRun.status, rebuildRun.stderr).toBe(0);

    const failOutDir = await makeTempDir('yuri-build-gw-required-fail-');
    const failRun = spawnSync(bunBin, [BUILD_GATEWAY_SCRIPT, '--out', failOutDir, '--require-swarm-sdks'], {
      cwd: WEB_DIR,
      env: cleanSwarmEnv({ YURI_SWARM_SDKS_LOCKFILE: unreleasedLock }),
      encoding: 'utf8',
    });
    expect(failRun.status).not.toBe(0);
    expect(failRun.stderr + failRun.stdout).toMatch(/required|unreleased/i);
  }, 60_000);

  it('build-gateway.mjs + build-desktop.mjs stage & verify Swarm SDKs into desktop server layout and reject tampering', async () => {
    const bunBin = await resolveBunBinary();
    const root = await makeTempDir('yuri-desktop-stage-');
    const target = parseSwarmTarget({});
    const tandemLibName = process.platform === 'darwin' ? 'libtandem_sdk.dylib' : process.platform === 'win32' ? 'tandem_sdk.dll' : 'libtandem_sdk.so';
    const folioLibName = process.platform === 'darwin' ? 'libfolio.dylib' : process.platform === 'win32' ? 'folio.dll' : 'libfolio.so';

    const tandemDir = path.join(root, 'tandem-dev');
    const folioDir = path.join(root, 'folio-dev');
    await fs.mkdir(path.join(tandemDir, 'sdk'), { recursive: true });
    await fs.mkdir(path.join(tandemDir, 'build'), { recursive: true });
    await fs.mkdir(path.join(folioDir, 'sdk'), { recursive: true });
    await fs.mkdir(path.join(folioDir, 'build'), { recursive: true });
    await fs.writeFile(path.join(tandemDir, 'sdk/network.ts'), 'export const Tandem = { async open() { return { close() {} }; } };\n');
    await fs.writeFile(path.join(tandemDir, 'build', tandemLibName), 'TANDEM-DEV-LIB');
    await fs.writeFile(path.join(folioDir, 'sdk/replication.ts'), 'export const FOLIO_CONTRACT_ID = "folio.replication/1";\n');
    await fs.writeFile(path.join(folioDir, 'build', folioLibName), 'FOLIO-DEV-LIB');

    const gatewayOut = path.join(root, 'dist-gateway');
    const buildRun = spawnSync(bunBin, [BUILD_GATEWAY_SCRIPT, '--out', gatewayOut, '--require-swarm-sdks'], {
      cwd: WEB_DIR,
      env: cleanSwarmEnv({
        YURI_SWARM_TANDEM_DIR: tandemDir,
        YURI_SWARM_FOLIO_DIR: folioDir,
      }),
      encoding: 'utf8',
    });
    expect(buildRun.status, buildRun.stderr).toBe(0);
    await expect(verifyStagedSwarmSdks(gatewayOut, { target, required: true })).resolves.toMatchObject({ present: true });

    // Run real packages/nsh/scripts/build-desktop.mjs --stage-gateway-only
    const desktopServerOut = path.join(root, 'desktop-server');
    const stageRun = spawnSync(
      process.execPath,
      [
        BUILD_DESKTOP_SCRIPT,
        '--stage-gateway-only',
        desktopServerOut,
        '--gateway-dist',
        gatewayOut,
        '--require-swarm-sdks',
      ],
      {
        cwd: REPO_ROOT,
        env: cleanSwarmEnv(),
        encoding: 'utf8',
      },
    );
    expect(stageRun.status, stageRun.stderr).toBe(0);

    const stagedDist = path.join(desktopServerOut, 'dist-gateway');
    await expect(fs.stat(path.join(desktopServerOut, 'local-server.mjs'))).resolves.toBeDefined();
    await expect(fs.stat(path.join(stagedDist, 'vendor/tandem/network.mjs'))).resolves.toBeDefined();
    await expect(fs.stat(path.join(stagedDist, 'vendor/folio/replication.mjs'))).resolves.toBeDefined();
    await expect(fs.stat(path.join(stagedDist, 'native', target.key, tandemLibName))).resolves.toBeDefined();
    await expect(fs.stat(path.join(stagedDist, 'native', target.key, folioLibName))).resolves.toBeDefined();
    // Maps must still be stripped by desktop staging
    await expect(fs.access(path.join(stagedDist, 'index.mjs.map'))).rejects.toThrow();

    // Tamper source gatewayOut before desktop staging -> build-desktop.mjs MUST fail closed
    await fs.appendFile(path.join(gatewayOut, 'native', target.key, folioLibName), 'CORRUPT');
    const badStageOut = path.join(root, 'desktop-server-bad');
    const badStageRun = spawnSync(
      process.execPath,
      [
        BUILD_DESKTOP_SCRIPT,
        '--stage-gateway-only',
        badStageOut,
        '--gateway-dist',
        gatewayOut,
        '--require-swarm-sdks',
      ],
      {
        cwd: REPO_ROOT,
        env: cleanSwarmEnv(),
        encoding: 'utf8',
      },
    );
    expect(badStageRun.status).not.toBe(0);
    expect(badStageRun.stderr + badStageRun.stdout).toMatch(/sha-?256|mismatch/i);
  }, 60_000);

  it('portable/verify.mjs stays compatible without Swarm SDKs and enforces SHA-256 integrity when Swarm SDK manifest is present', async () => {
    const bunBin = await resolveBunBinary();
    const bunVerRun = spawnSync(bunBin, ['--version'], { encoding: 'utf8' });
    expect(bunVerRun.status).toBe(0);
    const bunVersion = bunVerRun.stdout.trim();
    const target = parseSwarmTarget({});

    const root = await makeTempDir('yuri-portable-verify-swarm-');
    await fs.mkdir(path.join(root, 'lib/dist-gateway'), { recursive: true });
    await fs.copyFile(PORTABLE_VERIFY_SCRIPT, path.join(root, 'verify.mjs'));
    await fs.writeFile(
      path.join(root, 'portable.json'),
      JSON.stringify({
        format: 1,
        runtime: 'bun',
        version: '0.4.9-test',
        platform: process.platform,
        arch: process.arch,
        bunVersion,
        opencodeVersion: null,
      }),
    );
    await fs.writeFile(path.join(root, 'lib/package.json'), JSON.stringify({ version: '0.4.9-test' }));
    await fs.writeFile(path.join(root, 'lib/dist-gateway/index.mjs'), 'export {};\n');
    await fs.writeFile(path.join(root, 'lib/dist-gateway/bridge-plugin.bundle.js'), 'export {};\n');
    await fs.writeFile(path.join(root, 'yuri'), '#!/bin/sh\necho "0.4.9-test"\n', { mode: 0o755 });

    // 1. Legacy portable archive without Swarm SDK manifest passes cleanly
    const legacyRun = spawnSync(bunBin, [path.join(root, 'verify.mjs'), '0.4.9-test'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(legacyRun.status, legacyRun.stderr).toBe(0);

    // 2. Stage Swarm SDKs into lib/dist-gateway and re-verify
    const tandemDir = path.join(root, 'src-t');
    const folioDir = path.join(root, 'src-f');
    const tandemLibName = process.platform === 'darwin' ? 'libtandem_sdk.dylib' : process.platform === 'win32' ? 'tandem_sdk.dll' : 'libtandem_sdk.so';
    const folioLibName = process.platform === 'darwin' ? 'libfolio.dylib' : process.platform === 'win32' ? 'folio.dll' : 'libfolio.so';
    await fs.mkdir(path.join(tandemDir, 'sdk'), { recursive: true });
    await fs.mkdir(path.join(tandemDir, 'build'), { recursive: true });
    await fs.mkdir(path.join(folioDir, 'sdk'), { recursive: true });
    await fs.mkdir(path.join(folioDir, 'build'), { recursive: true });
    await fs.writeFile(path.join(tandemDir, 'sdk/network.ts'), 'export const Tandem = { open() {} };\n');
    await fs.writeFile(path.join(tandemDir, 'build', tandemLibName), 'TANDEM-PORTABLE');
    await fs.writeFile(path.join(folioDir, 'sdk/replication.ts'), 'export const openReplica = () => {};\n');
    await fs.writeFile(path.join(folioDir, 'build', folioLibName), 'FOLIO-PORTABLE');

    await stageSwarmSdks({
      outDir: path.join(root, 'lib/dist-gateway'),
      target,
      env: cleanSwarmEnv({
        YURI_SWARM_TANDEM_DIR: tandemDir,
        YURI_SWARM_FOLIO_DIR: folioDir,
      }),
    });

    const withSdkRun = spawnSync(bunBin, [path.join(root, 'verify.mjs'), '0.4.9-test'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(withSdkRun.status, withSdkRun.stderr).toBe(0);

    // 3. Tamper native binary inside portable archive -> verify.mjs MUST fail
    await fs.appendFile(path.join(root, 'lib/dist-gateway/native', target.key, tandemLibName), 'BROKEN');
    const tamperedRun = spawnSync(bunBin, [path.join(root, 'verify.mjs'), '0.4.9-test'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(tamperedRun.status).not.toBe(0);
    expect(tamperedRun.stderr + tamperedRun.stdout).toMatch(/SHA-256 mismatch/i);
  }, 30_000);
});

const REAL_TANDEM_DIR = String(process.env.YURI_TEST_TANDEM_DIR ?? '').trim();
const REAL_FOLIO_DIR = String(process.env.YURI_TEST_FOLIO_DIR ?? '').trim();
const HAS_REAL_SWARM_SDKS = Boolean(REAL_TANDEM_DIR && REAL_FOLIO_DIR);

describe('swarm-sdks Slice 4: external-path real Gateway runtime (Node.js compat & real dual-SDK co-existence)', () => {
  it('starts the staged Gateway from an isolated external directory under Node.js without breaking legacy Web/Node runtime', async () => {
    const bunBin = await resolveBunBinary();
    const root = await makeTempDir('yuri-node-compat-');
    const unreleasedLock = await writeUnreleasedLockfile(root);
    const gatewayOut = path.join(root, 'dist-gateway');
    const externalDir = path.join(root, 'external-server');

    const buildRun = spawnSync(bunBin, [BUILD_GATEWAY_SCRIPT, '--out', gatewayOut], {
      cwd: WEB_DIR,
      env: cleanSwarmEnv({ YURI_SWARM_SDKS_LOCKFILE: unreleasedLock }),
      encoding: 'utf8',
    });
    expect(buildRun.status, buildRun.stderr).toBe(0);

    const stageRun = spawnSync(
      process.execPath,
      [BUILD_DESKTOP_SCRIPT, '--stage-gateway-only', externalDir, '--gateway-dist', gatewayOut],
      { cwd: REPO_ROOT, env: cleanSwarmEnv(), encoding: 'utf8' },
    );
    expect(stageRun.status, stageRun.stderr).toBe(0);

    // Delete intermediate build output so only the isolated external directory remains
    await fs.rm(gatewayOut, { recursive: true, force: true });

    const externalCwd = await makeTempDir('yuri-node-ext-cwd-');
    const probeScript = path.join(externalCwd, 'probe-node.mjs');
    await fs.writeFile(
      probeScript,
      `
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const entryUrl = pathToFileURL(path.join(process.env.EXTERNAL_SERVER_DIR, 'dist-gateway/index.mjs')).href;
const { startGatewayServer } = await import(entryUrl);
const dataDir = path.join(process.env.PROBE_HOME, 'data');
const gw = await startGatewayServer({
  host: '127.0.0.1',
  port: 0,
  runtime: 'web',
  apiOnly: true,
  dataDir,
  attachSignals: false,
  exitOnShutdown: false,
  opencodeMode: 'builtin',
  opencodeWorkspaceDir: process.env.PROBE_HOME,
  messageQueueDispatchIntervalMs: 0,
});
try {
  const health = await (await fetch(\`http://127.0.0.1:\${gw.getPort()}/health\`)).json();
  assert.equal(health.status, 'ok');
  assert.equal(health.jsRuntime, 'node');
  const token = await gw.ensureDesktopLocalClientToken();
  const statusRes = await fetch(\`http://127.0.0.1:\${gw.getPort()}/api/yuri/swarm/status\`, {
    headers: { authorization: \`Bearer \${token}\` },
  });
  assert.equal(statusRes.status, 200);
  const status = await statusRes.json();
  assert.equal(status.available, false);
  assert.equal(status.connected, false);
  console.log(JSON.stringify({ ok: true, jsRuntime: health.jsRuntime, swarmAvailable: status.available }));
} finally {
  await gw.stop({ exitProcess: false, forceCloseConnections: true });
}
`,
    );

    const nodeRun = spawnSync(process.execPath, [probeScript], {
      cwd: externalCwd,
      env: cleanSwarmEnv({
        HOME: externalCwd,
        XDG_CONFIG_HOME: path.join(externalCwd, 'config'),
        YURI_WEIXIN_ENABLED: '0',
        YURI_CHANNELS_ENABLED: '0',
        EXTERNAL_SERVER_DIR: externalDir,
        PROBE_HOME: externalCwd,
      }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(nodeRun.status, `stderr:\n${nodeRun.stderr}\nstdout:\n${nodeRun.stdout}`).toBe(0);
    const parsed = JSON.parse(nodeRun.stdout.trim().split('\n').at(-1));
    expect(parsed).toEqual({ ok: true, jsRuntime: 'node', swarmAvailable: false });
  }, 60_000);

  it.skipIf(!HAS_REAL_SWARM_SDKS)(
    'bundles real Tandem + Folio SDKs via build:gateway, runs from an isolated external directory with ZERO SDK env vars or sibling dirs, and passes multi-node dual-SDK replication + Node compat',
    async () => {
      const bunBin = await resolveBunBinary();
      const root = await makeTempDir('yuri-real-swarm-dist-');
      const gatewayOut = path.join(root, 'dist-gateway');
      const externalDir = path.join(root, 'isolated-server');
      const target = parseSwarmTarget({});

      // 1. Real build-gateway.mjs packaging real Tandem & Folio SDKs
      const buildRun = spawnSync(bunBin, [BUILD_GATEWAY_SCRIPT, '--out', gatewayOut, '--require-swarm-sdks'], {
        cwd: WEB_DIR,
        env: cleanSwarmEnv({
          YURI_SWARM_TANDEM_DIR: REAL_TANDEM_DIR,
          YURI_SWARM_FOLIO_DIR: REAL_FOLIO_DIR,
        }),
        encoding: 'utf8',
      });
      expect(buildRun.status, buildRun.stderr).toBe(0);
      await expect(verifyStagedSwarmSdks(gatewayOut, { target, required: true })).resolves.toMatchObject({ present: true });

      // 2. Real build-desktop.mjs staging into completely isolated external directory
      const stageRun = spawnSync(
        process.execPath,
        [
          BUILD_DESKTOP_SCRIPT,
          '--stage-gateway-only',
          externalDir,
          '--gateway-dist',
          gatewayOut,
          '--require-swarm-sdks',
        ],
        { cwd: REPO_ROOT, env: cleanSwarmEnv(), encoding: 'utf8' },
      );
      expect(stageRun.status, stageRun.stderr).toBe(0);

      // Remove intermediate build directory so externalDir is the sole runtime artifact
      await fs.rm(gatewayOut, { recursive: true, force: true });

      // 3. Verify Node.js legacy runtime still starts cleanly even when Bun SDKs are bundled inside dist-gateway
      const nodeCwd = await makeTempDir('yuri-real-node-compat-');
      const nodeProbe = path.join(nodeCwd, 'node-compat.mjs');
      await fs.writeFile(
        nodeProbe,
        `
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { startGatewayServer } = await import(pathToFileURL(path.join(process.env.EXTERNAL_SERVER_DIR, 'dist-gateway/index.mjs')).href);
const gw = await startGatewayServer({
  host: '127.0.0.1',
  port: 0,
  runtime: 'web',
  apiOnly: true,
  dataDir: path.join(process.env.PROBE_HOME, 'data'),
  attachSignals: false,
  exitOnShutdown: false,
  opencodeMode: 'builtin',
  opencodeWorkspaceDir: process.env.PROBE_HOME,
  messageQueueDispatchIntervalMs: 0,
});
try {
  const health = await (await fetch(\`http://127.0.0.1:\${gw.getPort()}/health\`)).json();
  assert.equal(health.status, 'ok');
  assert.equal(health.jsRuntime, 'node');
  const token = await gw.ensureDesktopLocalClientToken();
  const statusRes = await fetch(\`http://127.0.0.1:\${gw.getPort()}/api/yuri/swarm/status\`, {
    headers: { authorization: \`Bearer \${token}\` },
  });
  assert.equal(statusRes.status, 200);
  const status = await statusRes.json();
  assert.equal(status.available, false);
  console.log(JSON.stringify({ nodeOk: true }));
} finally {
  await gw.stop({ exitProcess: false, forceCloseConnections: true });
}
`,
      );
      const nodeCheck = spawnSync(process.execPath, [nodeProbe], {
        cwd: nodeCwd,
        env: cleanSwarmEnv({
          HOME: nodeCwd,
          XDG_CONFIG_HOME: path.join(nodeCwd, 'config'),
          YURI_WEIXIN_ENABLED: '0',
          YURI_CHANNELS_ENABLED: '0',
          EXTERNAL_SERVER_DIR: externalDir,
          PROBE_HOME: nodeCwd,
        }),
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(nodeCheck.status, `node stderr:\n${nodeCheck.stderr}\nstdout:\n${nodeCheck.stdout}`).toBe(0);

      // 4. Launch real Bun Gateway from externalDir with ZERO SDK/lib path env vars & ZERO sibling directories
      const bunCwd = await makeTempDir('yuri-real-bun-ext-');
      const acceptScript = path.join(bunCwd, 'external-accept.mjs');
      await fs.writeFile(
        acceptScript,
        `
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distDir = path.join(process.env.EXTERNAL_SERVER_DIR, 'dist-gateway');
const platformKey = \`\${process.platform}-\${process.arch}\`;
const tandemLibName = process.platform === 'darwin' ? 'libtandem_sdk.dylib' : process.platform === 'win32' ? 'tandem_sdk.dll' : 'libtandem_sdk.so';
const folioLibName = process.platform === 'darwin' ? 'libfolio.dylib' : process.platform === 'win32' ? 'folio.dll' : 'libfolio.so';

// Confirm ZERO SDK or native lib path env vars are set
for (const key of ['YURI_TANDEM_SDK_PATH', 'TANDEM_SDK_PATH', 'YURI_TANDEM_NATIVE_LIB', 'TANDEM_SDK_LIB_PATH', 'YURI_FOLIO_SDK_PATH', 'YURI_FOLIO_LIB_PATH', 'FOLIO_LIB_PATH']) {
  assert.equal(process.env[key], undefined, \`Expected \${key} to be unset\`);
}

// A. Verify bundled Folio binding (vendor/folio/replication.mjs) works standalone from externalDir
const folioMod = await import(pathToFileURL(path.join(distDir, 'vendor/folio/replication.mjs')).href);
assert.equal(folioMod.FOLIO_CONTRACT_ID, 'folio.replication/1');
const folioLib = folioMod.loadFolioLibrary(path.join(distDir, 'native', platformKey, folioLibName));
try {
  const issuer = folioMod.generateKeyPair(folioLib);
  const author = folioMod.generateKeyPair(folioLib);
  const grant = folioMod.issueGrant({
    issuer: 'iss-1',
    tenant: 'ten-1',
    app: 'yuri',
    space: 'net-1',
    scopes: ['usage'],
    actor: author.actor,
    publicKey: author.publicKey,
    operations: ['read', 'write'],
    policyEpoch: 1,
    expiresAt: Date.now() + 60_000,
  }, issuer.privateKey, folioLib);
  const op = { scope: 'usage', actor: author.actor, seq: 1, deps: {}, key: 'k', kind: 'put', value: 'v' };
  const env = folioMod.signEnvelope({ scope: 'usage', formatEpoch: 1, policyEpoch: 1, grant, op }, author.privateKey, folioLib);
  const verified = folioMod.verifyEnvelope(env, {
    issuer: 'iss-1',
    tenant: 'ten-1',
    app: 'yuri',
    space: 'net-1',
    scope: 'usage',
    policyEpoch: 1,
    nowMs: Date.now(),
    trustedIssuers: [issuer.publicKey],
    requiredOperation: 'write',
  }, folioLib);
  assert.equal(verified.valid, true);
  const rep = folioMod.openReplica({ scope: 'usage', lib: folioLib });
  const pending = rep.stage('b1', {}, [op]);
  pending.commit();
  assert.equal(rep.get('k')[0].value, 'v');
  rep.close();
} finally {
  folioLib.close();
}

// B. Start authoritative Tandem directory server from bundled vendor/tandem/network.mjs
const tandemMod = await import(pathToFileURL(path.join(distDir, 'vendor/tandem/network.mjs')).href);
const authority = await tandemMod.TandemDirectoryServer.start({
  allowSelfRegistration: true,
  host: '127.0.0.1',
  port: 0,
  dataDir: path.join(process.env.PROBE_HOME, 'authority'),
  nativeLibPath: path.join(distDir, 'native', platformKey, tandemLibName),
});

const teardown = [async () => { await (authority.stop ?? authority.close).call(authority); }];
try {
  // Only set directory/relay/issuer endpoints — ZERO SDK/lib path overrides!
  process.env.YURI_TANDEM_DIRECTORY_URL = authority.directoryUrl;
  process.env.YURI_TANDEM_RELAY_URL = authority.relayUrl;
  process.env.YURI_TANDEM_ISSUER_ID = authority.issuerId;

  const { startGatewayServer } = await import(pathToFileURL(path.join(distDir, 'index.mjs')).href);

  async function open(name) {
    const gateway = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      runtime: 'test',
      apiOnly: true,
      dataDir: path.join(process.env.PROBE_HOME, name),
      attachSignals: false,
      exitOnShutdown: false,
      opencodeMode: 'builtin',
      opencodeWorkspaceDir: process.env.PROBE_HOME,
      messageQueueDispatchIntervalMs: 0,
    });
    teardown.push(() => gateway.stop({ exitProcess: false, forceCloseConnections: true }));
    const token = await gateway.ensureDesktopLocalClientToken();
    async function call(routePath, input, expected = 200) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const response = await fetch(\`http://127.0.0.1:\${gateway.getPort()}/api/yuri/swarm/\${routePath}\`, {
          headers: { authorization: \`Bearer \${token}\`, 'content-type': 'application/json' },
          body: input === undefined ? undefined : JSON.stringify(input),
          method: input === undefined ? 'GET' : routePath === 'permissions' ? 'PATCH' : 'POST',
        });
        const result = await response.json();
        if (routePath === 'status' && response.status === 409 && result?.code === 'workspace_changed' && attempt < 4) {
          await Bun.sleep(50);
          continue;
        }
        assert.equal(response.status, expected, \`\${name} \${routePath} HTTP \${response.status}\`);
        return result;
      }
    }
    const status = await call('status');
    assert.equal(status.available, true, \`Tandem unavailable: \${status.reason}\`);
    return { call, stop: () => gateway.stop({ exitProcess: false, forceCloseConnections: true }) };
  }

  const a = await open('A');
  const b = await open('B');
  const c = await open('C');
  const x = await open('X');

  const accountId = \`dist-\${randomUUID()}\`;
  const registered = await a.call('account/register', { accountId, displayName: 'A' });
  assert.ok(registered.accountRecoveryKey);
  assert.equal((await a.call('status')).workspaceReady, true);

  await x.call('account/register', { accountId: \`other-\${randomUUID()}\`, displayName: 'X' });

  for (const [name, device] of [['B', b], ['C', c]]) {
    const join = await device.call('account/signIn', { accountId, networkId: registered.networkId, displayName: name });
    assert.equal(join.state, 'pending');
    await device.call('usage/checkpoint', undefined, 503);
    const joinRequestId = join.joinRequest.requestId;
    const pending = await a.call('account/pending');
    assert.ok(pending.requests.some((entry) => entry.requestId === joinRequestId));
    await a.call('account/approve', { joinRequestId, expectedEpoch: (await a.call('status')).membershipEpoch });
    await device.call('account/claimDecision', { joinRequestId });
    assert.equal((await device.call('status')).workspaceReady, true);
  }

  const devices = [a, b, c];
  const members = await Promise.all(devices.map((d) => d.call('status')));
  const other = await x.call('status');
  assert.equal(other.devices.some((d) => d.deviceId === registered.self.deviceId), false);

  for (const device of devices) {
    const retired = await device.call('permissions', { deviceId: other.self.deviceId, access: 'full' }, 410);
    assert.equal(retired.code, 'per_device_permissions_removed');
    const status = await device.call('status');
    assert.equal(status.devices.some(d => d.deviceId === other.self.deviceId), false);
  }

  await a.stop();

  const callId = { requestId: randomUUID(), attemptId: 'one' };
  await b.call('usage/calls/begin', { ...callId, provider: 'synthetic', model: 'test' });
  await b.call('usage/calls/settle', { ...callId, status: 'settled', costMicros: 100 });
  assert.equal((await b.call('usage/checkpoint')).ledgerSet.includes(members[1].self.instanceId), true);

  const deadline = Date.now() + 16_000;
  while (!(await c.call('usage/checkpoint')).ledgerSet.includes(members[1].self.instanceId)) {
    assert.ok(Date.now() < deadline, 'C has not received B ledger after A exited');
    await b.call('status');
    await c.call('status');
    await Bun.sleep(250);
  }
  assert.equal((await x.call('usage/checkpoint')).ledgerSet.length, 0);

  console.log(JSON.stringify({
    dualSdkExternalOk: true,
    bInstanceId: members[1].self.instanceId,
    cLedgerSet: (await c.call('usage/checkpoint')).ledgerSet,
  }));
} finally {
  for (const stop of teardown.reverse()) {
    await stop().catch(() => {});
  }
}
`,
      );

      const bunRun = spawnSync(bunBin, [acceptScript], {
        cwd: bunCwd,
        env: cleanSwarmEnv({
          HOME: bunCwd,
          XDG_CONFIG_HOME: path.join(bunCwd, 'config'),
          YURI_WEIXIN_ENABLED: '0',
          YURI_CHANNELS_ENABLED: '0',
          EXTERNAL_SERVER_DIR: externalDir,
          PROBE_HOME: bunCwd,
        }),
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(bunRun.status, `bun stderr:\n${bunRun.stderr}\nstdout:\n${bunRun.stdout}`).toBe(0);
      const summary = JSON.parse(bunRun.stdout.trim().split('\n').at(-1));
      expect(summary.dualSdkExternalOk).toBe(true);
      expect(summary.cLedgerSet).toContain(summary.bInstanceId);
    },
    120_000,
  );
});

describe('swarm-sdks Slice 5: --out directory deletion safety guard', () => {
  it('refuses to recursively delete arbitrary non-empty user directories, protected system/repo directories, or symlink targets', async () => {
    const bunBin = await resolveBunBinary();
    const root = await makeTempDir('yuri-out-safety-');
    const unreleasedLock = await writeUnreleasedLockfile(root);

    // 1. Arbitrary non-empty directory containing user files MUST NOT be deleted
    const userDir = path.join(root, 'user-important-dir');
    await fs.mkdir(userDir, { recursive: true });
    const preciousFile = path.join(userDir, 'important.txt');
    await fs.writeFile(preciousFile, 'DO-NOT-DELETE');

    const userDirRun = spawnSync(bunBin, [BUILD_GATEWAY_SCRIPT, '--out', userDir], {
      cwd: WEB_DIR,
      env: cleanSwarmEnv({ YURI_SWARM_SDKS_LOCKFILE: unreleasedLock }),
      encoding: 'utf8',
    });
    expect(userDirRun.status).not.toBe(0);
    expect(userDirRun.stderr + userDirRun.stdout).toMatch(/refus|unsafe|not an empty|gateway/i);
    expect(await fs.readFile(preciousFile, 'utf8')).toBe('DO-NOT-DELETE');

    // 1b. YURI_GATEWAY_OUT_DIR env var is guarded identically to --out
    const envDirRun = spawnSync(bunBin, [BUILD_GATEWAY_SCRIPT], {
      cwd: WEB_DIR,
      env: cleanSwarmEnv({
        YURI_SWARM_SDKS_LOCKFILE: unreleasedLock,
        YURI_GATEWAY_OUT_DIR: userDir,
      }),
      encoding: 'utf8',
    });
    expect(envDirRun.status).not.toBe(0);
    expect(envDirRun.stderr + envDirRun.stdout).toMatch(/refus|unsafe|not an empty|gateway/i);
    expect(await fs.readFile(preciousFile, 'utf8')).toBe('DO-NOT-DELETE');

    // 2. Symlink pointing to a directory MUST be refused without deleting target contents
    const symlinkTarget = path.join(root, 'real-target');
    await fs.mkdir(symlinkTarget, { recursive: true });
    await fs.writeFile(path.join(symlinkTarget, 'keep.txt'), 'KEEP');
    const symlinkOut = path.join(root, 'out-link');
    await fs.symlink(symlinkTarget, symlinkOut);
    await expect(
      prepareSafeGatewayOutDir(symlinkOut, { defaultOutDir: path.join(WEB_DIR, 'dist-gateway'), protectedDirs: [REPO_ROOT, WEB_DIR] }),
    ).rejects.toThrow(/symlink/i);
    expect(await fs.readFile(path.join(symlinkTarget, 'keep.txt'), 'utf8')).toBe('KEEP');

    // 3. Protected roots (filesystem root, homedir, tmpdir, repo root, packages/web, ancestor of repo) MUST be refused
    for (const dangerous of [path.parse(root).root, os.homedir(), os.tmpdir(), REPO_ROOT, WEB_DIR, path.dirname(REPO_ROOT)]) {
      await expect(
        prepareSafeGatewayOutDir(dangerous, { defaultOutDir: path.join(WEB_DIR, 'dist-gateway'), protectedDirs: [REPO_ROOT, WEB_DIR] }),
      ).rejects.toThrow(/refus|protected|unsafe|root|ancestor/i);
    }

    // 4. Non-empty directory with fake marker + .git or package.json MUST still be refused
    const fakeRepoDir = path.join(root, 'fake-repo');
    await fs.mkdir(path.join(fakeRepoDir, '.git'), { recursive: true });
    await fs.writeFile(path.join(fakeRepoDir, '.yuri-gateway-dist'), JSON.stringify({ marker: 'yuri-gateway-dist', schemaVersion: 1 }));
    await expect(
      prepareSafeGatewayOutDir(fakeRepoDir, { defaultOutDir: path.join(WEB_DIR, 'dist-gateway'), protectedDirs: [REPO_ROOT, WEB_DIR] }),
    ).rejects.toThrow(/refus|unsafe|non-build/i);
    await expect(fs.stat(path.join(fakeRepoDir, '.git'))).resolves.toBeDefined();
  }, 60_000);
});

describe('swarm-sdks Slice 6: YURI_TANDEM_BUILD_PROFILE -> vendor/tandem/profile.json', () => {
  const VALID_ISSUER = 'a'.repeat(64);

  it('validates allowed 3 fields (directoryUrl, issuerId, optional relayUrl), enforces HTTPS/WSS or loopback, and forbids credentials & extra fields', () => {
    expect(
      validateTandemBuildProfile({
        directoryUrl: 'https://auth.example.com///',
        issuerId: VALID_ISSUER,
        relayUrl: 'wss://relay.example.com/v1/relay/service-v1',
      }),
    ).toEqual({
      directoryUrl: 'https://auth.example.com',
      issuerId: VALID_ISSUER,
      relayUrl: 'wss://relay.example.com/v1/relay/service-v1',
    });

    // Aligns with YN profile.ts: relayUrl also accepts https:// and loopback http://
    expect(
      validateTandemBuildProfile({
        directoryUrl: 'https://auth.example.com',
        issuerId: VALID_ISSUER,
        relayUrl: 'https://relay.example.com/v1/relay/service-v1',
      }),
    ).toEqual({
      directoryUrl: 'https://auth.example.com',
      issuerId: VALID_ISSUER,
      relayUrl: 'https://relay.example.com/v1/relay/service-v1',
    });

    // Optional relayUrl omitted & loopback HTTP/WS allowed
    expect(
      validateTandemBuildProfile({
        directoryUrl: 'http://127.0.0.1:8780/',
        issuerId: VALID_ISSUER,
      }),
    ).toEqual({
      directoryUrl: 'http://127.0.0.1:8780',
      issuerId: VALID_ISSUER,
    });
    expect(
      validateTandemBuildProfile({
        directoryUrl: 'http://localhost:8780',
        issuerId: VALID_ISSUER,
        relayUrl: 'ws://[::1]:8780/v1/relay/service-v1',
      }),
    ).toEqual({
      directoryUrl: 'http://localhost:8780',
      issuerId: VALID_ISSUER,
      relayUrl: 'ws://[::1]:8780/v1/relay/service-v1',
    });
    expect(
      validateTandemBuildProfile({
        directoryUrl: 'http://127.0.0.1:8780',
        issuerId: VALID_ISSUER,
        relayUrl: 'http://127.0.0.1:8780/v1/relay/service-v1',
      }),
    ).toEqual({
      directoryUrl: 'http://127.0.0.1:8780',
      issuerId: VALID_ISSUER,
      relayUrl: 'http://127.0.0.1:8780/v1/relay/service-v1',
    });

    // Reject extra / unknown / credential fields
    expect(() =>
      validateTandemBuildProfile({
        directoryUrl: 'https://auth.example.com',
        issuerId: VALID_ISSUER,
        token: 'secret-token',
      }),
    ).toThrow(/unknown|allowed|unexpected|field/i);

    // Reject non-loopback plain HTTP / WS
    expect(() =>
      validateTandemBuildProfile({
        directoryUrl: 'http://auth.example.com',
        issuerId: VALID_ISSUER,
      }),
    ).toThrow(/https|loopback|insecure/i);
    expect(() =>
      validateTandemBuildProfile({
        directoryUrl: 'https://auth.example.com',
        issuerId: VALID_ISSUER,
        relayUrl: 'ws://relay.example.com/v1/relay/service-v1',
      }),
    ).toThrow(/wss|loopback|insecure/i);

    // Reject credentials embedded in URLs (userinfo, query, or hash)
    expect(() =>
      validateTandemBuildProfile({
        directoryUrl: 'https://user:pass@auth.example.com',
        issuerId: VALID_ISSUER,
      }),
    ).toThrow(/credential|userinfo/i);
    expect(() =>
      validateTandemBuildProfile({
        directoryUrl: 'https://auth.example.com?token=abc',
        issuerId: VALID_ISSUER,
      }),
    ).toThrow(/query|credential|search/i);
    expect(() =>
      validateTandemBuildProfile({
        directoryUrl: 'https://auth.example.com',
        issuerId: VALID_ISSUER,
        relayUrl: 'wss://secret@relay.example.com/v1/relay/service-v1',
      }),
    ).toThrow(/credential|userinfo/i);

    // Reject invalid issuerId (must be 64-char lowercase hex)
    expect(() =>
      validateTandemBuildProfile({
        directoryUrl: 'https://auth.example.com',
        issuerId: 'not-a-hex-key',
      }),
    ).toThrow(/issuerId/i);
  });

  it('preserves dev build when YURI_TANDEM_BUILD_PROFILE is unset, stages vendor/tandem/profile.json when set, and rejects invalid/missing profile file', async () => {
    const bunBin = await resolveBunBinary();
    const root = await makeTempDir('yuri-tandem-profile-');
    const unreleasedLock = await writeUnreleasedLockfile(root);
    const target = parseSwarmTarget({});

    // 1. Missing env var preserves dev build (no vendor/tandem/profile.json)
    const devOut = path.join(root, 'dev-out');
    const skippedProfile = await stageTandemBuildProfile({ outDir: devOut, env: {} });
    expect(skippedProfile.mode).toBe('skipped');
    await expect(fs.access(path.join(devOut, 'vendor/tandem/profile.json'))).rejects.toThrow();

    // 2. Missing or oversized (> 64 KiB) file referenced by YURI_TANDEM_BUILD_PROFILE fails closed
    await expect(
      stageTandemBuildProfile({
        outDir: devOut,
        env: { YURI_TANDEM_BUILD_PROFILE: path.join(root, 'missing.json') },
      }),
    ).rejects.toThrow(/not found|ENOENT|missing/i);

    const oversizedProfile = path.join(root, 'oversized-profile.json');
    await fs.writeFile(
      oversizedProfile,
      `${JSON.stringify({ directoryUrl: 'https://auth.example.com', issuerId: VALID_ISSUER })}${' '.repeat(70 * 1024)}`,
    );
    await expect(
      stageTandemBuildProfile({
        outDir: devOut,
        env: { YURI_TANDEM_BUILD_PROFILE: oversizedProfile },
      }),
    ).rejects.toThrow(/size|limit|64/i);

    // 3. Valid profile file packaged through build-gateway.mjs (both standalone dev & alongside SDKs + manifest verification)
    const profileFile = path.join(root, 'tandem-profile.json');
    await fs.writeFile(
      profileFile,
      JSON.stringify({
        directoryUrl: 'https://auth.example.com',
        issuerId: VALID_ISSUER,
        relayUrl: 'wss://relay.example.com/v1/relay/service-v1',
      }),
    );

    const devWithProfileOut = path.join(root, 'dist-dev-with-profile');
    const devRun = spawnSync(bunBin, [BUILD_GATEWAY_SCRIPT, '--out', devWithProfileOut], {
      cwd: WEB_DIR,
      env: cleanSwarmEnv({
        YURI_SWARM_SDKS_LOCKFILE: unreleasedLock,
        YURI_TANDEM_BUILD_PROFILE: profileFile,
      }),
      encoding: 'utf8',
    });
    expect(devRun.status, devRun.stderr).toBe(0);
    const writtenDevProfile = JSON.parse(await fs.readFile(path.join(devWithProfileOut, 'vendor/tandem/profile.json'), 'utf8'));
    expect(writtenDevProfile).toEqual({
      directoryUrl: 'https://auth.example.com',
      issuerId: VALID_ISSUER,
      relayUrl: 'wss://relay.example.com/v1/relay/service-v1',
    });

    // Alongside full SDK staging: recorded in swarm-sdks.manifest.json and verified by verifyStagedSwarmSdks
    const tandemLibName = process.platform === 'darwin' ? 'libtandem_sdk.dylib' : process.platform === 'win32' ? 'tandem_sdk.dll' : 'libtandem_sdk.so';
    const folioLibName = process.platform === 'darwin' ? 'libfolio.dylib' : process.platform === 'win32' ? 'folio.dll' : 'libfolio.so';
    const tandemDir = path.join(root, 'tandem-dev');
    const folioDir = path.join(root, 'folio-dev');
    await fs.mkdir(path.join(tandemDir, 'sdk'), { recursive: true });
    await fs.mkdir(path.join(tandemDir, 'build'), { recursive: true });
    await fs.mkdir(path.join(folioDir, 'sdk'), { recursive: true });
    await fs.mkdir(path.join(folioDir, 'build'), { recursive: true });
    await fs.writeFile(path.join(tandemDir, 'sdk/network.ts'), 'export const Tandem = { open() {} };\n');
    await fs.writeFile(path.join(tandemDir, 'build', tandemLibName), 'TANDEM-LIB');
    await fs.writeFile(path.join(folioDir, 'sdk/replication.ts'), 'export const openReplica = () => {};\n');
    await fs.writeFile(path.join(folioDir, 'build', folioLibName), 'FOLIO-LIB');

    const fullOut = path.join(root, 'dist-full-with-profile');
    const fullRun = spawnSync(bunBin, [BUILD_GATEWAY_SCRIPT, '--out', fullOut, '--require-swarm-sdks'], {
      cwd: WEB_DIR,
      env: cleanSwarmEnv({
        YURI_SWARM_SDKS_LOCKFILE: unreleasedLock,
        YURI_SWARM_TANDEM_DIR: tandemDir,
        YURI_SWARM_FOLIO_DIR: folioDir,
        YURI_TANDEM_BUILD_PROFILE: profileFile,
      }),
      encoding: 'utf8',
    });
    expect(fullRun.status, fullRun.stderr).toBe(0);
    const verified = await verifyStagedSwarmSdks(fullOut, { target, required: true });
    expect(verified.manifest.sdks.tandem.profile).toMatchObject({
      path: 'vendor/tandem/profile.json',
    });

    // End-to-end alignment with YN runtime profile loader (`packages/gateway/src/domains/swarm/network/profile.ts`)
    const ynProfileLoaderPath = path.join(REPO_ROOT, 'packages/gateway/src/domains/swarm/network/profile.ts');
    const ynProbe = spawnSync(
      bunBin,
      [
        '-e',
        `import { resolveDirectoryProfile } from ${JSON.stringify(ynProfileLoaderPath)};
const res = resolveDirectoryProfile({ env: {}, trustedVendorDir: ${JSON.stringify(path.join(fullOut, 'vendor/tandem'))} });
console.log(JSON.stringify(res));`,
      ],
      { cwd: REPO_ROOT, env: cleanSwarmEnv(), encoding: 'utf8' },
    );
    expect(ynProbe.status, ynProbe.stderr).toBe(0);
    expect(JSON.parse(ynProbe.stdout.trim())).toEqual({
      ok: true,
      profile: {
        directoryUrl: 'https://auth.example.com',
        issuerId: VALID_ISSUER,
        relayUrl: 'wss://relay.example.com/v1/relay/service-v1',
        source: 'packaged_vendor',
      },
    });

    // Tampering profile.json MUST fail verifyStagedSwarmSdks
    await fs.writeFile(
      path.join(fullOut, 'vendor/tandem/profile.json'),
      JSON.stringify({ directoryUrl: 'https://evil.example.com', issuerId: VALID_ISSUER }),
    );
    await expect(verifyStagedSwarmSdks(fullOut, { target, required: true })).rejects.toThrow(/sha-?256|mismatch/i);

    // Invalid profile file (extra secret field) fails build-gateway.mjs closed BEFORE touching outDir
    const badProfileFile = path.join(root, 'bad-profile.json');
    await fs.writeFile(
      badProfileFile,
      JSON.stringify({
        directoryUrl: 'https://auth.example.com',
        issuerId: VALID_ISSUER,
        apiKey: 'leaked',
      }),
    );
    const badOut = path.join(root, 'dist-bad-profile');
    const badRun = spawnSync(bunBin, [BUILD_GATEWAY_SCRIPT, '--out', badOut], {
      cwd: WEB_DIR,
      env: cleanSwarmEnv({
        YURI_SWARM_SDKS_LOCKFILE: unreleasedLock,
        YURI_TANDEM_BUILD_PROFILE: badProfileFile,
      }),
      encoding: 'utf8',
    });
    expect(badRun.status).not.toBe(0);
    await expect(fs.access(badOut)).rejects.toThrow();

    // If --require-swarm-sdks fails after profile validation, vendor/tandem/profile.json MUST be rolled back
    const rollbackOut = path.join(root, 'dist-profile-rollback');
    const rollbackRun = spawnSync(bunBin, [BUILD_GATEWAY_SCRIPT, '--out', rollbackOut, '--require-swarm-sdks'], {
      cwd: WEB_DIR,
      env: cleanSwarmEnv({
        YURI_SWARM_SDKS_LOCKFILE: unreleasedLock,
        YURI_TANDEM_BUILD_PROFILE: profileFile,
      }),
      encoding: 'utf8',
    });
    expect(rollbackRun.status).not.toBe(0);
    await expect(fs.access(path.join(rollbackOut, 'vendor/tandem/profile.json'))).rejects.toThrow();
  }, 60_000);
});

describe('swarm-sdks Slice 7: 5-platform universal npm prepack, single-platform size preservation, and portable staging verification', () => {
  const ALL_FIVE_TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64'];

  function nativeFilenameFor(sdkId, targetKey) {
    const platform = targetKey.split('-')[0];
    if (sdkId === 'tandem') {
      return platform === 'darwin' ? 'libtandem_sdk.dylib' : platform === 'win32' ? 'tandem_sdk.dll' : 'libtandem_sdk.so';
    }
    return platform === 'darwin' ? 'libfolio.dylib' : platform === 'win32' ? 'folio.dll' : 'libfolio.so';
  }

  async function buildFivePlatformFixtureServer(root) {
    const filesByRoute = new Map();
    const tandemNativeLock = {};
    const folioNativeLock = {};

    let tandemBundleLock = null;
    let folioBundleLock = null;

    for (const targetKey of ALL_FIVE_TARGETS) {
      // Tandem combined tar.gz per platform (matches Tandem-SDK-<platform>.tar.gz layout)
      const tandemStage = path.join(root, `stage-tandem-${targetKey}`);
      const tandemTop = `Tandem-SDK-${targetKey}`;
      const tandemLib = nativeFilenameFor('tandem', targetKey);
      await fs.mkdir(path.join(tandemStage, tandemTop, 'sdk'), { recursive: true });
      await fs.mkdir(path.join(tandemStage, tandemTop, 'build'), { recursive: true });
      await fs.writeFile(
        path.join(tandemStage, tandemTop, 'sdk/network.ts'),
        'export const Tandem = { abiMajor: 1, async open() { return { close() {} }; } };\n',
      );
      await fs.writeFile(
        path.join(tandemStage, tandemTop, 'build', tandemLib),
        `TANDEM-NATIVE-${targetKey}`,
      );
      const tandemArchive = path.join(root, `Tandem-SDK-${targetKey}.tar.gz`);
      createTarGz(tandemStage, tandemArchive);
      const tandemBuf = await fs.readFile(tandemArchive);
      const tandemSha = sha256Buffer(tandemBuf);
      const tandemRoute = `/releases/tandem/Tandem-SDK-${targetKey}.tar.gz`;
      filesByRoute.set(tandemRoute, tandemBuf);

      // Folio combined tar.gz per platform
      const folioStage = path.join(root, `stage-folio-${targetKey}`);
      const folioTop = `Folio-SDK-${targetKey}`;
      const folioLib = nativeFilenameFor('folio', targetKey);
      await fs.mkdir(path.join(folioStage, folioTop, 'sdk'), { recursive: true });
      await fs.mkdir(path.join(folioStage, folioTop, 'build'), { recursive: true });
      await fs.writeFile(
        path.join(folioStage, folioTop, 'sdk/replication.ts'),
        'export const FOLIO_CONTRACT_ID = "folio.replication/1";\n',
      );
      await fs.writeFile(
        path.join(folioStage, folioTop, 'build', folioLib),
        `FOLIO-NATIVE-${targetKey}`,
      );
      const folioArchive = path.join(root, `Folio-SDK-${targetKey}.tar.gz`);
      createTarGz(folioStage, folioArchive);
      const folioBuf = await fs.readFile(folioArchive);
      const folioSha = sha256Buffer(folioBuf);
      const folioRoute = `/releases/folio/Folio-SDK-${targetKey}.tar.gz`;
      filesByRoute.set(folioRoute, folioBuf);

      tandemNativeLock[targetKey] = {
        route: tandemRoute,
        sha256: tandemSha,
        format: 'tar.gz',
        entry: `${tandemTop}/build/${tandemLib}`,
        filename: tandemLib,
      };
      folioNativeLock[targetKey] = {
        route: folioRoute,
        sha256: folioSha,
        format: 'tar.gz',
        entry: `${folioTop}/build/${folioLib}`,
        filename: folioLib,
      };

      if (!tandemBundleLock) {
        tandemBundleLock = {
          route: tandemRoute,
          sha256: tandemSha,
          format: 'tar.gz',
          entry: `${tandemTop}/sdk/network.ts`,
        };
        folioBundleLock = {
          route: folioRoute,
          sha256: folioSha,
          format: 'tar.gz',
          entry: `${folioTop}/sdk/replication.ts`,
        };
      }
    }

    const server = await startStaticArtifactServer(filesByRoute);
    const lockPath = path.join(root, 'five-platforms.lock.json');
    const materialize = (entry) => ({
      url: `${server.baseUrl}${entry.route}`,
      sha256: entry.sha256,
      format: entry.format,
      entry: entry.entry,
      ...(entry.filename ? { filename: entry.filename } : {}),
    });

    await fs.writeFile(
      lockPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          targetPlatforms: ALL_FIVE_TARGETS,
          sdks: {
            tandem: {
              contract: 'tandem.network/1',
              abiMajor: 1,
              releaseStatus: 'locked',
              version: '0.6.0',
              repository: 'yee94/tandem',
              bundle: materialize(tandemBundleLock),
              native: Object.fromEntries(
                Object.entries(tandemNativeLock).map(([k, v]) => [k, materialize(v)]),
              ),
            },
            folio: {
              contract: 'folio.replication/1',
              abiMajor: 1,
              releaseStatus: 'locked',
              version: '0.1.0',
              repository: 'yee94/Folio',
              bundle: materialize(folioBundleLock),
              native: Object.fromEntries(
                Object.entries(folioNativeLock).map(([k, v]) => [k, materialize(v)]),
              ),
            },
          },
        },
        null,
        2,
      ),
    );

    return { server, lockPath };
  }

  it('configures packages/web/package.json prepack for universal --all-targets while keeping build:gateway single-target by default', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(WEB_DIR, 'package.json'), 'utf8'));
    expect(pkg.scripts.prepack).toContain('build:gateway');
    expect(pkg.scripts.prepack).toContain('--all-targets');
    expect(pkg.scripts['build:gateway']).not.toContain('--all-targets');
  });

  it('stages all 5 locked platforms with --all-targets for universal npm pack, keeps default single-platform build lean, and verifies portable staging keeps target SDK without extra platform bloat', async () => {
    const bunBin = await resolveBunBinary();
    const root = await makeTempDir('yuri-multi-platform-pack-');
    const cacheDir = path.join(root, 'cache');
    const { server, lockPath } = await buildFivePlatformFixtureServer(root);

    try {
      const profileFile = path.join(root, 'tandem-profile.json');
      await fs.writeFile(
        profileFile,
        JSON.stringify({
          directoryUrl: 'https://auth.example.com',
          issuerId: 'a'.repeat(64),
          relayUrl: 'wss://relay.example.com/v1/relay/service-v1',
        }),
      );

      // 1. Universal 5-platform build (--all-targets --out <tmp>, never touching default dist-gateway)
      const runAsync = (cmd, args, options = {}) =>
        new Promise((resolve, reject) => {
          const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (chunk) => {
            stdout += chunk.toString('utf8');
          });
          child.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8');
          });
          child.on('error', reject);
          child.on('close', (status) => resolve({ status, stdout, stderr }));
        });

      const multiOut = path.join(root, 'dist-gateway-multi');
      const multiRun = await runAsync(
        bunBin,
        [BUILD_GATEWAY_SCRIPT, '--out', multiOut, '--all-targets', '--require-swarm-sdks'],
        {
          cwd: WEB_DIR,
          env: cleanSwarmEnv({
            YURI_SWARM_SDKS_LOCKFILE: lockPath,
            YURI_SWARM_SDKS_CACHE_DIR: cacheDir,
            YURI_TANDEM_BUILD_PROFILE: profileFile,
          }),
        },
      );
      expect(multiRun.status, multiRun.stderr).toBe(0);

      const multiVerified = await verifyStagedSwarmSdks(multiOut, { allTargets: true, required: true });
      expect(multiVerified.present).toBe(true);
      expect(multiVerified.manifest.target).toBe('multi');
      expect(multiVerified.manifest.targets).toEqual(ALL_FIVE_TARGETS);
      for (const targetKey of ALL_FIVE_TARGETS) {
        await expect(fs.stat(path.join(multiOut, 'native', targetKey, nativeFilenameFor('tandem', targetKey)))).resolves.toBeDefined();
        await expect(fs.stat(path.join(multiOut, 'native', targetKey, nativeFilenameFor('folio', targetKey)))).resolves.toBeDefined();
      }
      await expect(fs.stat(path.join(multiOut, 'vendor/tandem/profile.json'))).resolves.toBeDefined();

      // 2. Single-platform default build (no --all-targets) MUST contain ONLY the current target (size preservation)
      const hostTarget = parseSwarmTarget({});
      const singleOut = path.join(root, 'dist-gateway-single');
      const singleRun = await runAsync(bunBin, [BUILD_GATEWAY_SCRIPT, '--out', singleOut, '--require-swarm-sdks'], {
        cwd: WEB_DIR,
        env: cleanSwarmEnv({
          YURI_SWARM_SDKS_LOCKFILE: lockPath,
          YURI_SWARM_SDKS_CACHE_DIR: cacheDir,
        }),
      });
      expect(singleRun.status, singleRun.stderr).toBe(0);
      const singleNativeDirs = await fs.readdir(path.join(singleOut, 'native'));
      expect(singleNativeDirs).toEqual([hostTarget.key]);

      // 3. Real npm pack --dry-run + npm pack tarball manifest verification in an isolated temp package dir
      // (runs real prepack -> build-gateway.mjs --all-targets --out <isolated>, never mutating packages/web/dist-gateway)
      const realPkg = JSON.parse(await fs.readFile(path.join(WEB_DIR, 'package.json'), 'utf8'));
      const npmPkgDir = path.join(root, 'npm-pkg');
      await fs.mkdir(npmPkgDir, { recursive: true });
      await fs.cp(path.join(WEB_DIR, 'bin'), path.join(npmPkgDir, 'bin'), { recursive: true });
      await fs.cp(path.join(WEB_DIR, 'shared'), path.join(npmPkgDir, 'shared'), { recursive: true });
      await fs.writeFile(path.join(npmPkgDir, 'README.md'), '# test\n');
      await fs.writeFile(
        path.join(npmPkgDir, 'package.json'),
        JSON.stringify(
          {
            name: realPkg.name,
            version: realPkg.version,
            files: realPkg.files,
            scripts: {
              prepack: `${JSON.stringify(bunBin)} ${JSON.stringify(BUILD_GATEWAY_SCRIPT)} --all-targets --out ${JSON.stringify(path.join(npmPkgDir, 'dist-gateway'))}`,
            },
          },
          null,
          2,
        ),
      );

      const packDryRun = await runAsync('npm', ['pack', '--dry-run', '--json'], {
        cwd: npmPkgDir,
        env: cleanSwarmEnv({
          YURI_SWARM_SDKS_LOCKFILE: lockPath,
          YURI_SWARM_SDKS_CACHE_DIR: cacheDir,
          YURI_TANDEM_BUILD_PROFILE: profileFile,
        }),
      });
      expect(packDryRun.status, packDryRun.stderr).toBe(0);
      const jsonMatch = /(?:^|\n)(\[\s*\{[\s\S]*\])\s*$/.exec(packDryRun.stdout);
      expect(jsonMatch, `unexpected npm pack --dry-run --json stdout:\n${packDryRun.stdout}`).toBeTruthy();
      const drySummary = JSON.parse(jsonMatch[1])[0];
      const packedPaths = new Set(drySummary.files.map((f) => f.path));
      expect(packedPaths.has('dist-gateway/vendor/tandem/network.mjs')).toBe(true);
      expect(packedPaths.has('dist-gateway/vendor/folio/replication.mjs')).toBe(true);
      expect(packedPaths.has('dist-gateway/vendor/tandem/profile.json')).toBe(true);
      expect(packedPaths.has('dist-gateway/vendor/swarm-sdks.manifest.json')).toBe(true);
      for (const targetKey of ALL_FIVE_TARGETS) {
        expect(packedPaths.has(`dist-gateway/native/${targetKey}/${nativeFilenameFor('tandem', targetKey)}`)).toBe(true);
        expect(packedPaths.has(`dist-gateway/native/${targetKey}/${nativeFilenameFor('folio', targetKey)}`)).toBe(true);
      }

      // Pack to a temporary tarball, extract it, and verify all 5 platforms' SHA-256 integrity
      const packOutDir = path.join(root, 'pack-out');
      await fs.mkdir(packOutDir, { recursive: true });
      const packReal = await runAsync('npm', ['pack', '--ignore-scripts', '--pack-destination', packOutDir], {
        cwd: npmPkgDir,
        env: cleanSwarmEnv(),
      });
      expect(packReal.status, packReal.stderr).toBe(0);
      const tgzName = packReal.stdout.trim().split('\n').at(-1).trim();
      const unpackDir = path.join(root, 'unpacked');
      await fs.mkdir(unpackDir, { recursive: true });
      const untar = spawnSync('tar', ['-xzf', path.join(packOutDir, tgzName), '-C', unpackDir], { encoding: 'utf8' });
      expect(untar.status, untar.stderr).toBe(0);
      await expect(
        verifyStagedSwarmSdks(path.join(unpackDir, 'package/dist-gateway'), { allTargets: true, required: true }),
      ).resolves.toMatchObject({ present: true });

      // 4. Portable staging from the 5-platform dist-gateway MUST keep target SDK & prune other 4 platforms
      for (const [targetPlatform, targetArch] of [
        ['linux', 'x64'],
        ['linux', 'arm64'],
        [process.platform, process.arch],
      ]) {
        const targetKey = `${targetPlatform}-${targetArch}`;
        const portableLibDir = path.join(root, `portable-lib-${targetKey}`);
        await fs.mkdir(portableLibDir, { recursive: true });
        await stageWebFilesForPortable({
          webRoot: npmPkgDir,
          destLibDir: portableLibDir,
          targetPlatform,
          targetArch,
        });

        const stagedDist = path.join(portableLibDir, 'dist-gateway');
        const stagedNativeDirs = await fs.readdir(path.join(stagedDist, 'native'));
        expect(stagedNativeDirs).toEqual([targetKey]);
        const portableVerified = await verifyStagedSwarmSdks(stagedDist, {
          target: { platform: targetPlatform, arch: targetArch, key: targetKey },
          required: true,
        });
        expect(portableVerified.manifest.target).toBe(targetKey);
        await expect(fs.stat(path.join(stagedDist, 'vendor/tandem/network.mjs'))).resolves.toBeDefined();
        await expect(fs.stat(path.join(stagedDist, 'vendor/folio/replication.mjs'))).resolves.toBeDefined();
        await expect(fs.stat(path.join(stagedDist, 'vendor/tandem/profile.json'))).resolves.toBeDefined();
      }

      // Requesting a platform missing from dist-gateway during portable staging MUST fail closed
      const missingTargetLib = path.join(root, 'portable-missing-target');
      await fs.mkdir(missingTargetLib, { recursive: true });
      await expect(
        stageWebFilesForPortable({
          webRoot: npmPkgDir,
          destLibDir: missingTargetLib,
          targetPlatform: 'freebsd',
          targetArch: 'x64',
        }),
      ).rejects.toThrow(/missing required Swarm SDK native/i);

      // Run real portable/verify.mjs on the host-platform staged portable tree
      const hostPortableRoot = path.join(root, 'portable-host-verify');
      const hostLibDir = path.join(hostPortableRoot, 'lib');
      await fs.mkdir(hostLibDir, { recursive: true });
      await stageWebFilesForPortable({
        webRoot: npmPkgDir,
        destLibDir: hostLibDir,
        targetPlatform: process.platform,
        targetArch: process.arch,
      });
      const bunVer = spawnSync(bunBin, ['--version'], { encoding: 'utf8' }).stdout.trim();
      await fs.copyFile(PORTABLE_VERIFY_SCRIPT, path.join(hostPortableRoot, 'verify.mjs'));
      await fs.writeFile(
        path.join(hostPortableRoot, 'portable.json'),
        JSON.stringify({
          format: 1,
          runtime: 'bun',
          version: realPkg.version,
          platform: process.platform,
          arch: process.arch,
          bunVersion: bunVer,
          opencodeVersion: null,
        }),
      );
      await fs.writeFile(path.join(hostPortableRoot, 'yuri'), `#!/bin/sh\necho "${realPkg.version}"\n`, { mode: 0o755 });
      const verifyPortableRun = spawnSync(bunBin, [path.join(hostPortableRoot, 'verify.mjs'), realPkg.version], {
        cwd: hostPortableRoot,
        encoding: 'utf8',
      });
      expect(verifyPortableRun.status, verifyPortableRun.stderr).toBe(0);

      // Tampering a non-host platform (linux-x64) inside the 5-platform dist-gateway MUST fail verifyStagedSwarmSdks
      await fs.appendFile(path.join(multiOut, 'native/linux-x64/libtandem_sdk.so'), 'TAMPERED');
      await expect(verifyStagedSwarmSdks(multiOut, { allTargets: true, required: true })).rejects.toThrow(
        /sha-?256|mismatch/i,
      );
    } finally {
      await server.close();
    }
  }, 90_000);
});
