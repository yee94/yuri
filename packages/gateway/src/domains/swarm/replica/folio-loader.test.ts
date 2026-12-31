import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FOLIO_ABI_MAJOR,
  FOLIO_CAPS,
  FOLIO_CONTRACT_ID,
  FOLIO_LEGACY_CONTRACT_ID,
  FOLIO_STATUS,
  FolioAbiError,
  FolioError,
  defaultFolioLibraryFilename,
  loadFolioEngine,
  normalizeVector,
  opsEquivalent,
  vectorsEqual,
} from './folio-loader.ts';
import { computeMissingDeps, computeVectorDiff, orderOpsCausally } from './sync-protocol.ts';
import { coversVector } from './service.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB_FILENAME = defaultFolioLibraryFilename();
const PLATFORM_KEY = `${process.platform}-${process.arch}`;

export function resolveTestFolioLibPath(): string | null {
  if (process.env.YURI_FOLIO_LIB_PATH !== undefined) {
    return process.env.YURI_FOLIO_LIB_PATH && existsSync(process.env.YURI_FOLIO_LIB_PATH)
      ? path.resolve(process.env.YURI_FOLIO_LIB_PATH)
      : null;
  }
  const candidates = [
    process.env.FOLIO_LIB_PATH,
    path.resolve(HERE, '../../../../native', PLATFORM_KEY, LIB_FILENAME),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return path.resolve(candidate);
  }
  return null;
}

export function resolveTestFolioSdkPath(): string | null {
  if (process.env.YURI_FOLIO_SDK_PATH !== undefined) {
    return process.env.YURI_FOLIO_SDK_PATH && existsSync(process.env.YURI_FOLIO_SDK_PATH)
      ? path.resolve(process.env.YURI_FOLIO_SDK_PATH)
      : null;
  }
  const candidates = [
    process.env.FOLIO_SDK_PATH,
    path.resolve(HERE, '../../../../vendor/folio/replication.mjs'),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return path.resolve(candidate);
  }
  return null;
}

const TEST_FOLIO_LIB = resolveTestFolioLibPath();
const TEST_FOLIO_SDK = resolveTestFolioSdkPath();
const HAS_NATIVE_FOLIO = TEST_FOLIO_LIB !== null;
const HAS_SDK_AND_LIB = TEST_FOLIO_LIB !== null && TEST_FOLIO_SDK !== null;

function hasCCompiler(): boolean {
  const res = spawnSync(process.platform === 'win32' ? 'clang' : 'cc', ['--version']);
  return res.status === 0;
}

const HAS_CC = hasCCompiler();

const tempDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('folio-loader (artifact-independent invariants & strict path policy)', () => {
  it('validates vector normalization, coversVector, diff/gap computation, and causal ordering without native artifacts', () => {
    expect(normalizeVector({ b: 2, a: 0, c: 1 })).toEqual({ b: 2, c: 1 });
    expect(vectorsEqual({ a: 1, b: 0 }, { a: 1 })).toBe(true);
    expect(coversVector({ a: 8, b: 4 }, { a: 7, b: 4 })).toBe(true);
    expect(coversVector({ a: 7, b: 6 }, { a: 8, b: 4 })).toBe(false);

    expect(computeVectorDiff({ a: 3, b: 2 }, { a: 1 })).toEqual([
      { actor: 'a', fromInclusive: 2, throughInclusive: 3 },
      { actor: 'b', fromInclusive: 1, throughInclusive: 2 },
    ]);

    const op1 = {
      scope: 's',
      actor: 'a',
      seq: 1,
      deps: {},
      key: 'k1',
      kind: 'put' as const,
      value: 'v1',
    };
    const op2 = {
      scope: 's',
      actor: 'b',
      seq: 1,
      deps: { a: 1 },
      key: 'k2',
      kind: 'put' as const,
      value: 'v2',
    };
    expect(opsEquivalent(op1, { ...op1 })).toBe(true);
    expect(opsEquivalent(op1, { ...op1, value: 'tampered' })).toBe(false);
    expect(orderOpsCausally([op2, op1], {}).map((o) => `${o.actor}:${o.seq}`)).toEqual(['a:1', 'b:1']);
    expect(computeMissingDeps([op2], {})).toEqual([{ actor: 'a', fromInclusive: 1, throughInclusive: 1 }]);
  });

  it('forbids auto-discovery via process.cwd(), arbitrary ancestors, build/, or sibling repos', async () => {
    const prevLib = process.env.YURI_FOLIO_LIB_PATH;
    const prevSdk = process.env.YURI_FOLIO_SDK_PATH;
    const prevLegacyLib = process.env.FOLIO_LIB_PATH;
    const prevLegacySdk = process.env.FOLIO_SDK_PATH;
    delete process.env.YURI_FOLIO_LIB_PATH;
    delete process.env.YURI_FOLIO_SDK_PATH;
    delete process.env.FOLIO_LIB_PATH;
    delete process.env.FOLIO_SDK_PATH;

    try {
      const packagedExists = existsSync(path.resolve(HERE, '../../../../native', PLATFORM_KEY, LIB_FILENAME));
      if (!packagedExists) {
        await expect(loadFolioEngine()).rejects.toThrow(FolioAbiError);
      }
      // Explicit non-existent path MUST always fail closed regardless of packaged or sibling files
      await expect(loadFolioEngine({ folioLibPath: '/nonexistent/folio/libfolio.invalid' })).rejects.toThrow(
        FolioAbiError,
      );
    } finally {
      if (prevLib !== undefined) process.env.YURI_FOLIO_LIB_PATH = prevLib;
      if (prevSdk !== undefined) process.env.YURI_FOLIO_SDK_PATH = prevSdk;
      if (prevLegacyLib !== undefined) process.env.FOLIO_LIB_PATH = prevLegacyLib;
      if (prevLegacySdk !== undefined) process.env.FOLIO_SDK_PATH = prevLegacySdk;
    }
  });

  it.skipIf(!HAS_CC)(
    'refuses to spoof folio.replication/1 for legacy ABI v1.0 even when YURI_FOLIO_SDK_PATH and YURI_FOLIO_LIB_PATH are both set',
    async () => {
      const dir = makeTmpDir('yuri-yr-legacy-abi-');
      const ext = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
      const src = path.join(dir, 'legacy_v10.c');
      const lib = path.join(dir, `libfolio_legacy.${ext}`);

      writeFileSync(
        src,
        `
        #include <stdint.h>
        #include <stddef.h>
        uint32_t folio_abi_major(void) { return 1; }
        uint32_t folio_abi_minor(void) { return 0; }
        uint64_t folio_capabilities(void) { return 7; } /* JSON_REDUCE | INSTANCE_TX | CHUNKED_READ only */
        int32_t folio_reduce_json(const uint8_t *a, size_t b, uint8_t *c, size_t d, uint64_t *e) { (void)a;(void)b;(void)c;(void)d;(void)e; return 0; }
        int32_t folio_open(const uint8_t *a, size_t b, uint64_t *c) { (void)a;(void)b;*c=1; return 0; }
        int32_t folio_open_with_state(const uint8_t *a, size_t b, uint64_t *c) { (void)a;(void)b;*c=1; return 0; }
        int32_t folio_submit_batch(uint64_t a, const uint8_t *b, size_t c, uint64_t *d) { (void)a;(void)b;(void)c;*d=0; return 0; }
        int32_t folio_read_result(uint64_t a, uint64_t b, uint8_t *c, size_t d, uint64_t *e, uint64_t *f) { (void)a;(void)b;(void)c;(void)d;*e=0;*f=0; return 0; }
        int32_t folio_commit(uint64_t a) { (void)a; return 0; }
        int32_t folio_abort(uint64_t a) { (void)a; return 0; }
        int32_t folio_read_state(uint64_t a, uint64_t b, uint8_t *c, size_t d, uint64_t *e, uint64_t *f) { (void)a;(void)b;(void)c;(void)d;*e=0;*f=0; return 0; }
        int32_t folio_read_progress(uint64_t a, uint64_t b, uint8_t *c, size_t d, uint64_t *e, uint64_t *f) { (void)a;(void)b;(void)c;(void)d;*e=0;*f=0; return 0; }
        int32_t folio_close(uint64_t a) { (void)a; return 0; }
        int32_t blood_thread_enter(void) { return 0; }
        void blood_thread_leave(void) {}
        int32_t blood_last_trap_code(void) { return 0; }
        const char *blood_last_trap_msg(void) { return ""; }
        int32_t blood_cdylib_last_trap(void) { return 0; }
        `,
      );

      const compiler = process.platform === 'win32' ? 'clang' : 'cc';
      const flags = process.platform === 'win32' ? [] : ['-fPIC'];
      const built = spawnSync(compiler, ['-shared', ...flags, src, '-o', lib]);
      expect(built.status).toBe(0);

      // Explicitly test with BOTH YURI_FOLIO_SDK_PATH and YURI_FOLIO_LIB_PATH set in env!
      const prevSdk = process.env.YURI_FOLIO_SDK_PATH;
      const prevLib = process.env.YURI_FOLIO_LIB_PATH;
      if (TEST_FOLIO_SDK) process.env.YURI_FOLIO_SDK_PATH = TEST_FOLIO_SDK;
      if (TEST_FOLIO_LIB) process.env.YURI_FOLIO_LIB_PATH = TEST_FOLIO_LIB;

      try {
        // 1. Strict replication load MUST reject legacy ABI v1.0 with FOLIO_ERR_UNSUPPORTED
        try {
          await loadFolioEngine({ folioLibPath: lib });
          expect.unreachable('legacy ABI v1.0 must be rejected when replication protocol is required');
        } catch (err) {
          expect(err).toBeInstanceOf(FolioAbiError);
          expect((err as FolioAbiError).code).toBe(FOLIO_STATUS.ERR_UNSUPPORTED);
        }

        // 2. Inspection with requireReplication=false MUST report 'folio.core/1' and MUST NOT spoof 'folio.replication/1'
        const legacyEngine = await loadFolioEngine({ folioLibPath: lib, requireReplication: false });
        expect(legacyEngine.info.contract).toBe(FOLIO_LEGACY_CONTRACT_ID);
        expect(legacyEngine.info.contract).not.toBe(FOLIO_CONTRACT_ID);
        expect(legacyEngine.info.hasDeltaTx).toBe(false);
        expect(legacyEngine.info.hasReplication).toBe(false);
        expect(legacyEngine.info.hasNativeAuth).toBe(false);
        expect(legacyEngine.auth).toBeUndefined();

        // 3. Even when folioSdkPath is explicitly combined with a legacy library, it MUST NOT spoof or trap
        if (TEST_FOLIO_SDK) {
          await expect(
            loadFolioEngine({ folioSdkPath: TEST_FOLIO_SDK, folioLibPath: lib, requireReplication: true }),
          ).rejects.toThrow(FolioAbiError);

          const legacyViaSdk = await loadFolioEngine({
            folioSdkPath: TEST_FOLIO_SDK,
            folioLibPath: lib,
            requireReplication: false,
          });
          expect(legacyViaSdk.info.contract).toBe(FOLIO_LEGACY_CONTRACT_ID);
          expect(legacyViaSdk.info.hasNativeAuth).toBe(false);
          expect(legacyViaSdk.auth).toBeUndefined();
        }
      } finally {
        if (prevSdk === undefined) delete process.env.YURI_FOLIO_SDK_PATH;
        else process.env.YURI_FOLIO_SDK_PATH = prevSdk;
        if (prevLib === undefined) delete process.env.YURI_FOLIO_LIB_PATH;
        else process.env.YURI_FOLIO_LIB_PATH = prevLib;
      }
    },
  );
});

describe('folio-loader (real native Folio ABI v1.1 & SDK artifacts)', () => {
  it.skipIf(!HAS_NATIVE_FOLIO)(
    'loads real FR ABI v1.1 libfolio via explicit path, runs native delta tx, covers(), and Ed25519 sign/verify',
    async () => {
      const engine = await loadFolioEngine({ folioLibPath: TEST_FOLIO_LIB! });

      expect(engine.info.contract).toBe(FOLIO_CONTRACT_ID);
      expect(engine.info.abiMajor).toBe(FOLIO_ABI_MAJOR);
      expect(engine.info.abiMinor).toBeGreaterThanOrEqual(1);
      expect(engine.info.hasDeltaTx).toBe(true);
      expect(engine.info.hasReplication).toBe(true);
      expect(engine.info.hasNativeAuth).toBe(true);
      expect((engine.info.capabilities & FOLIO_CAPS.REQUIRED_REPLICATION) === FOLIO_CAPS.REQUIRED_REPLICATION).toBe(
        true,
      );
      expect(engine.auth).toBeDefined();

      const issuer = engine.auth!.generateKeyPair();
      const author = engine.auth!.generateKeyPair();
      const nowMs = Date.now();
      const grant = engine.auth!.issueGrant(
        {
          issuer: 'issuer-1',
          tenant: 'acct-1',
          app: 'yuri',
          space: 'net-1',
          scopes: ['catalog:space-1'],
          actor: author.actor,
          publicKey: author.publicKey,
          deviceId: 'dev-a',
          operations: ['read', 'write', 'forward'],
          policyEpoch: 1,
          expiresAt: nowMs + 600_000,
        },
        issuer.privateKey,
      );

      const op1 = {
        scope: 'catalog:space-1',
        actor: author.actor,
        seq: 1,
        deps: {},
        key: 'k1',
        kind: 'put' as const,
        value: 'v1',
      };

      const envelope = engine.auth!.signEnvelope(
        { scope: 'catalog:space-1', formatEpoch: 1, policyEpoch: 1, grant, op: op1 },
        author.privateKey,
      );

      const basePolicy = {
        issuer: 'issuer-1',
        tenant: 'acct-1',
        app: 'yuri',
        space: 'net-1',
        scope: 'catalog:space-1',
        policyEpoch: 1,
        nowMs,
        trustedIssuers: [issuer.publicKey],
        revokedActors: [] as string[],
        revokedGrantIds: [] as string[],
        requiredOperation: 'write' as const,
      };

      expect(engine.auth!.verifyEnvelope(envelope, basePolicy).valid).toBe(true);

      const tampered = { ...envelope, op: { ...op1, value: 'evil' } };
      const tamperedCheck = engine.auth!.verifyEnvelope(tampered, basePolicy);
      expect(tamperedCheck.valid).toBe(false);
      expect(tamperedCheck.code).toBe('invalid_signature');

      const revokedCheck = engine.auth!.verifyEnvelope(envelope, {
        ...basePolicy,
        revokedActors: [author.actor],
      });
      expect(revokedCheck.valid).toBe(false);
      expect(revokedCheck.code).toBe('revoked');

      const handle = engine.openScope('catalog:space-1');
      try {
        try {
          handle.stage('b-stale', { [author.actor]: 5 }, [op1]);
          expect.unreachable('should reject stale_base');
        } catch (err) {
          expect(err).toBeInstanceOf(FolioError);
          expect((err as FolioError).code).toBe(FOLIO_STATUS.ERR_STALE_BASE);
        }

        const pending1 = handle.stage('b-1', {}, [op1]);
        expect(pending1.candidate.changed.map((c) => c.key)).toEqual(['k1']);
        pending1.commit();

        const op2 = {
          scope: 'catalog:space-1',
          actor: author.actor,
          seq: 2,
          deps: { [author.actor]: 1 },
          key: 'k2',
          kind: 'put' as const,
          value: 'v2',
        };
        const pending2 = handle.stage('b-2', { [author.actor]: 1 }, [op2]);
        expect(pending2.candidate.changed.map((c) => c.key)).toEqual(['k2']);
        pending2.commit();

        const covOk = engine.covers(
          { scope: 'catalog:space-1', formatEpoch: 1, vector: { [author.actor]: 2 } },
          { scope: 'catalog:space-1', formatEpoch: 1, vector: { [author.actor]: 1 } },
        );
        expect(covOk.covers).toBe(true);
        expect(covOk.comparable).toBe(true);

        const covMiss = engine.covers(
          { scope: 'catalog:space-1', formatEpoch: 1, vector: { [author.actor]: 1 } },
          { scope: 'catalog:space-1', formatEpoch: 1, vector: { [author.actor]: 2 } },
        );
        expect(covMiss.covers).toBe(false);
        expect(covMiss.missing).toEqual([{ actor: author.actor, from: 2, through: 2 }]);
      } finally {
        handle.close();
      }
    },
  );

  it.skipIf(!HAS_SDK_AND_LIB)(
    'loads real upstream FR Folio/sdk/replication.ts via explicit folioSdkPath and executes native delta + Ed25519 auth',
    async () => {
      const engine = await loadFolioEngine({
        folioSdkPath: TEST_FOLIO_SDK!,
        folioLibPath: TEST_FOLIO_LIB!,
      });
      expect(engine.info.mode).toBe('folio-sdk-replication');
      expect(engine.info.contract).toBe(FOLIO_CONTRACT_ID);
      expect(engine.info.hasDeltaTx).toBe(true);
      expect(engine.info.hasReplication).toBe(true);
      expect(engine.info.hasNativeAuth).toBe(true);
      expect(engine.auth).toBeDefined();

      const kp = engine.auth!.generateKeyPair();
      const grant = engine.auth!.issueGrant(
        {
          issuer: 'issuer-1',
          tenant: 'acct-1',
          app: 'yuri',
          space: 'net-1',
          scopes: ['usage'],
          actor: kp.actor,
          publicKey: kp.publicKey,
          deviceId: 'dev-sdk',
          operations: ['read', 'write'],
          policyEpoch: 1,
          expiresAt: Date.now() + 600_000,
        },
        kp.privateKey,
      );
      const op = {
        scope: 'usage',
        actor: kp.actor,
        seq: 1,
        deps: {},
        key: 'bucket/1',
        kind: 'put' as const,
        value: '100',
      };
      const env = engine.auth!.signEnvelope(
        { scope: 'usage', formatEpoch: 1, policyEpoch: 1, grant, op },
        kp.privateKey,
      );
      const verified = engine.auth!.verifyEnvelope(env, {
        issuer: 'issuer-1',
        tenant: 'acct-1',
        app: 'yuri',
        space: 'net-1',
        scope: 'usage',
        policyEpoch: 1,
        nowMs: Date.now(),
        trustedIssuers: [kp.publicKey],
        requiredOperation: 'write',
      });
      expect(verified.valid).toBe(true);

      const scopeHandle = engine.openScope('usage');
      try {
        const pending = scopeHandle.stage('sdk-b1', {}, [op]);
        expect(pending.candidate.changed.map((c) => c.key)).toEqual(['bucket/1']);
        pending.commit();
        expect(scopeHandle.readProgress().vector).toEqual({ [kp.actor]: 1 });
      } finally {
        scopeHandle.close();
      }
    },
  );
});
