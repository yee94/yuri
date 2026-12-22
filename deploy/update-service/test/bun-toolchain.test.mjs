import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { auditBunToolchain } from '../../../scripts/check-bun-toolchain.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

test('repository satisfies Bun 1.5+ toolchain, pinning, and retired-tool contracts', () => {
  const result = auditBunToolchain(repoRoot);
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.match(result.expectedBunVersion ?? '', /^1\.5\./);
});

test('Bun toolchain guard rejects unpinned setup-bun, retired packages/configs, and uncapped bun lint', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bun-toolchain-guard-'));
  try {
    fs.mkdirSync(path.join(tmp, '.github/workflows'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'packages/demo'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        packageManager: 'bun@1.5.0',
        scripts: { lint: 'bun lint ./src' },
        devDependencies: { prettier: '^3.0.0' },
      }),
    );
    fs.writeFileSync(path.join(tmp, 'bunfig.toml'), '[lint]\n');
    fs.writeFileSync(path.join(tmp, 'eslint.config.js'), 'export default [];\n');
    fs.writeFileSync(
      path.join(tmp, '.github/workflows/ci.yml'),
      [
        'name: CI',
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: oven-sh/setup-bun@v2',
        '      - run: bun lint --no-script src',
      ].join('\n'),
    );

    const result = auditBunToolchain(tmp);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes('threads')));
    assert.ok(result.errors.some((e) => e.includes('eslint.config.js')));
    assert.ok(result.errors.some((e) => e.includes('prettier')));
    assert.ok(result.errors.some((e) => e.includes('setup-bun')));
    assert.ok(result.errors.some((e) => e.includes('--threads=')));
    assert.ok(result.errors.some((e) => e.includes('--no-script')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
