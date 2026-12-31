import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Identity, Network } from '../contracts.ts';
import { FOLIO_STATUS, FolioError, createReplica, defaultFolioLibraryFilename } from './index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RELEASE_PLATFORM_KEY = `${
  process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : process.platform
}-${process.arch}`;
const EVIDENCE_FOLIO_ROOT = path.resolve(HERE, '../../../../../../../evidence/folio-release/unpacked');

function resolveCheckpointTestLibPath(): string | null {
  if (process.env.YURI_FOLIO_LIB_PATH !== undefined) {
    return process.env.YURI_FOLIO_LIB_PATH && existsSync(process.env.YURI_FOLIO_LIB_PATH)
      ? path.resolve(process.env.YURI_FOLIO_LIB_PATH)
      : null;
  }
  const filename = defaultFolioLibraryFilename();
  const platformKey = `${process.platform}-${process.arch}`;
  const candidates = [
    process.env.FOLIO_LIB_PATH,
    path.resolve(HERE, '../../../../native', platformKey, filename),
    path.resolve(EVIDENCE_FOLIO_ROOT, RELEASE_PLATFORM_KEY, 'lib', filename),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return path.resolve(c);
  }
  return null;
}

function resolveCheckpointTestSdkPath(): string | null {
  if (process.env.YURI_FOLIO_SDK_PATH !== undefined) {
    return process.env.YURI_FOLIO_SDK_PATH && existsSync(process.env.YURI_FOLIO_SDK_PATH)
      ? path.resolve(process.env.YURI_FOLIO_SDK_PATH)
      : null;
  }
  const candidates = [
    process.env.FOLIO_SDK_PATH,
    path.resolve(HERE, '../../../../vendor/folio/replication.mjs'),
    path.resolve(EVIDENCE_FOLIO_ROOT, 'sdk/replication.ts'),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return path.resolve(c);
  }
  return null;
}

const TEST_FOLIO_LIB = resolveCheckpointTestLibPath();
const TEST_FOLIO_SDK = resolveCheckpointTestSdkPath();
const HAS_NATIVE_FOLIO = TEST_FOLIO_LIB !== null;
const FOLIO_OPTS = {
  ...(TEST_FOLIO_LIB ? { folioLibPath: TEST_FOLIO_LIB } : {}),
  ...(TEST_FOLIO_SDK ? { folioSdkPath: TEST_FOLIO_SDK } : {}),
};

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'swarm-replica-cp-'));
  tempDirs.push(dir);
  return dir;
}

function makeOfflineNetwork(id: string): Network {
  const self: Identity = {
    issuerId: 'issuer-cp',
    accountId: 'acct-cp',
    networkId: 'net-cp',
    appId: 'yuri',
    deviceId: `dev-${id}`,
    instanceId: `inst-${id}`,
  };
  return {
    self,
    list: () => [],
    publish: () => () => {},
    request: async () => new Response('offline', { status: 503 }),
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe.skipIf(!HAS_NATIVE_FOLIO)('swarm replica F5 checkpoint incremental interface', () => {
  it('exports signed native checkpoint and restores on an offline peer, persisting across restart', async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();

    const repA = await createReplica({
      network: makeOfflineNetwork('a'),
      dataDir: dirA,
      syncIntervalMs: 0,
      ...FOLIO_OPTS,
    });
    const repB = await createReplica({
      network: makeOfflineNetwork('b'),
      dataDir: dirB,
      syncIntervalMs: 0,
      ...FOLIO_OPTS,
    });

    try {
      await repA.write('catalog', [
        { key: 'project/1', value: JSON.stringify({ title: 'Billing' }) },
        { key: 'project/2', value: JSON.stringify({ title: 'Search' }) },
      ]);

      const bundle = await repA.exportCheckpoint('catalog', { chunkBytes: 128 });
      expect(bundle.manifest.scope).toBe('catalog');
      expect(bundle.manifest.parts.length).toBeGreaterThan(0);
      expect(bundle.manifest.cut).toEqual(repA.vector('catalog'));
      expect(bundle.parts.size).toBe(bundle.manifest.parts.length);

      const installed = await repB.installCheckpoint('catalog', bundle.manifest, bundle.parts);
      expect(installed.checkpointId).toBe(bundle.manifest.checkpointId);
      expect(installed.vector).toEqual(repA.vector('catalog'));
      expect(repB.get('catalog', 'project/1')).toEqual([JSON.stringify({ title: 'Billing' })]);
      expect(repB.get('catalog', 'project/2')).toEqual([JSON.stringify({ title: 'Search' })]);
    } finally {
      await repA.close();
      await repB.close();
    }

    // Reopen B from SQLite and verify installed checkpoint persisted cleanly
    const repBReopened = await createReplica({
      network: makeOfflineNetwork('b'),
      dataDir: dirB,
      syncIntervalMs: 0,
      ...FOLIO_OPTS,
    });
    try {
      expect(repBReopened.get('catalog', 'project/1')).toEqual([JSON.stringify({ title: 'Billing' })]);
      expect(repBReopened.get('catalog', 'project/2')).toEqual([JSON.stringify({ title: 'Search' })]);
      expect(Object.values(repBReopened.vector('catalog')).reduce((a, b) => a + b, 0)).toBe(2);
    } finally {
      await repBReopened.close();
    }
  });

  it('preserves prior view and vector when a checkpoint part is missing, tampered, or incomparable', async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();

    const repA = await createReplica({
      network: makeOfflineNetwork('a'),
      dataDir: dirA,
      syncIntervalMs: 0,
      ...FOLIO_OPTS,
    });
    const repB = await createReplica({
      network: makeOfflineNetwork('b'),
      dataDir: dirB,
      syncIntervalMs: 0,
      ...FOLIO_OPTS,
    });

    try {
      await repA.write('catalog', [{ key: 'k/1', value: 'v1' }]);
      const cp1 = await repA.exportCheckpoint('catalog', { chunkBytes: 64 });
      await repB.installCheckpoint('catalog', cp1.manifest, cp1.parts);
      const vectorAfterCp1 = repB.vector('catalog');

      // Advance A to v2
      await repA.write('catalog', [{ key: 'k/1', value: 'v2' }, { key: 'k/2', value: 'extra' }]);
      const cp2 = await repA.exportCheckpoint('catalog', { chunkBytes: 64 });

      // 1) Missing part -> fails without touching B's v1 view or vector
      const incompleteParts = new Map(cp2.parts);
      incompleteParts.delete(cp2.manifest.parts[0]!.partId);
      await expect(repB.installCheckpoint('catalog', cp2.manifest, incompleteParts)).rejects.toThrow(FolioError);
      expect(repB.get('catalog', 'k/1')).toEqual(['v1']);
      expect(repB.get('catalog', 'k/2')).toEqual([]);
      expect(repB.vector('catalog')).toEqual(vectorAfterCp1);

      // 2) Tampered part bytes -> fails without touching B's v1 view or vector
      const tamperedParts = new Map(cp2.parts);
      const firstId = cp2.manifest.parts[0]!.partId;
      const corrupted = new Uint8Array(tamperedParts.get(firstId)!);
      corrupted[0] = (corrupted[0]! ^ 0xff) & 0xff;
      tamperedParts.set(firstId, corrupted);
      await expect(repB.installCheckpoint('catalog', cp2.manifest, tamperedParts)).rejects.toThrow(FolioError);
      expect(repB.get('catalog', 'k/1')).toEqual(['v1']);
      expect(repB.vector('catalog')).toEqual(vectorAfterCp1);

      // 3) Local offline write on B makes cp2 incomparable -> must reject and preserve B's local write + vector
      await repB.write('catalog', [{ key: 'k/local', value: 'offline-edit' }]);
      const vectorWithLocal = repB.vector('catalog');
      let err: unknown;
      try {
        await repB.installCheckpoint('catalog', cp2.manifest, cp2.parts);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(FolioError);
      expect((err as FolioError).code).toBe(FOLIO_STATUS.ERR_INCOMPARABLE);
      expect(repB.get('catalog', 'k/local')).toEqual(['offline-edit']);
      expect(repB.get('catalog', 'k/1')).toEqual(['v1']);
      expect(repB.vector('catalog')).toEqual(vectorWithLocal);
    } finally {
      await repA.close();
      await repB.close();
    }
  });
});
