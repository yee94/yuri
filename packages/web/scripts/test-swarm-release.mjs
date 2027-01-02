import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { missingGatewayTests } from '../../../scripts/swarm-temporal/gate.ts';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractSafeTarGz, fetchVerifiedReleaseArtifact, parseSwarmTargetKey, readSwarmSdksLockfile,
  resolveSwarmSdksCacheDir, verifyStagedSwarmSdks,
} from './swarm-sdks.mjs';

// Always run against the actual gateway staging directory, never a sibling checkout.
const web = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = resolve(process.argv[2] ?? join(web, 'dist-gateway'));
const target = parseSwarmTargetKey(`${process.platform}-${process.arch}`);
const releaseLock = await readSwarmSdksLockfile();
const { manifest } = await verifyStagedSwarmSdks(dist, { target, releaseLock });
const { tandem, folio } = manifest.sdks;
const native = sdk => join(dist, (sdk.natives?.[target.key] ?? sdk.native).path);
const root = await mkdtemp(join(tmpdir(), 'swarm-release-'));
try {
  const env = { ...process.env, NO_COLOR: '1' };
  for (const key of Object.keys(env)) {
    if (/^(YURI_)?(TANDEM|FOLIO)_/.test(key)) delete env[key];
  }
  // Only the test directory operator needs the service binary. It stays outside Yuri's distribution.
  const artifact = releaseLock.sdks.tandem.native[target.key];
  const label = 'Tandem directory operator';
  const archive = await fetchVerifiedReleaseArtifact({ artifact, label, cacheDir: resolveSwarmSdksCacheDir() });
  await extractSafeTarGz(archive, root, label);
  Object.assign(env, {
    YURI_TANDEM_SDK_PATH: join(dist, tandem.bundle.path),
    YURI_TANDEM_NATIVE_LIB: native(tandem), TANDEM_SDK_LIB_PATH: native(tandem),
    TANDEM_LINK_BIN: join(root, dirname(artifact.entry), process.platform === 'win32' ? 'tandem-link.exe' : 'tandem-link'),
    YURI_FOLIO_SDK_PATH: join(dist, folio.bundle.path), YURI_FOLIO_LIB_PATH: native(folio),
  });
  console.log(`Testing packaged Tandem ${tandem.version} and Folio ${folio.version} on ${target.key}`);
  const tests = [
    'network/real-tandem-sdk.integration', 'network/network', 'network/directory', 'network/observability',
    'replica/sync-coalescing', 'replica/replica', 'monitor/traffic', 'monitor/multi-source.integration',
    'catalog/mirror-join', 'catalog/catalog', 'catalog/cross-node-session', 'mirror-join.integration', 'features',
  ].map(name => `./src/domains/swarm/${name}.test.ts`);
  const junit = join(root, 'gateway.xml');
  const result = spawnSync(process.execPath, ['run', 'test', '--', ...tests, '--reporter=junit', `--reporter-outfile=${junit}`], {
    cwd: resolve(web, '../gateway'), env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  const report = result.stdout + result.stderr;
  process.stdout.write(report);
  assert.equal(result.status, 0, 'Packaged SDK test failed');
  assert.doesNotMatch(report, /^\s*[1-9]\d* (skip|todo)\b/m, 'Packaged SDK tests must not be skipped');
  assert.match(report, new RegExp(`Ran [1-9]\\d* tests across ${tests.length} files`));
  assert.deepEqual(missingGatewayTests(await readFile(junit, 'utf8')), [], 'Missing gateway acceptance cases');
} finally {
  await rm(root, { recursive: true, force: true });
}
