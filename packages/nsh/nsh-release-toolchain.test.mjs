import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../.github/actions/nsh-release-toolchain/artifact.sh', import.meta.url));
const identity = fileURLToPath(new URL('../../.github/actions/release-build/identity.mjs', import.meta.url));

it.skipIf(process.platform === 'win32')('restores only OTA dependencies, preserves workspace aliases and rolls back an incomplete graph', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'yuri-ota-deps-'));
  const runner = path.join(cwd, 'runner');
  const tool = '.github/actions/nsh-release-toolchain/ota-deps.mjs';
  const env = { ...process.env, RUNNER_TEMP: runner, NSH_OTA_TARGETS: 'both' };
  const write = (file, value) => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), value);
  };
  try {
    write(tool, readFileSync(path.join(path.dirname(script), 'ota-deps.mjs')));
    write('node_modules/typescript/index.js', 'compiler');
    write('packages/ui/package.json', '{}');
    write('packages/nsh/scripts/stage-native-application.mjs', `
      import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
      export async function stageNativeApplication({ root, entry }) {
        mkdirSync(root);
        writeFileSync(root + '/entry', entry);
        readFileSync('packages/ui/node_modules/@scope/shared/index.js');
        if (entry.includes('Desktop')) readFileSync('node_modules/desktop/index.js');
      }
    `);
    for (const target of ['mobile', 'desktop']) {
      const stage = `runner/ota-stage/${target}`;
      const dependencies = { '@scope/shared': { version: '1', locations: ['node_modules/@scope/shared', 'source/packages/ui/node_modules/@scope/shared'] } };
      if (target === 'desktop') dependencies.desktop = { version: '1', locations: ['node_modules/desktop'] };
      write(`${stage}/native-application.json`, JSON.stringify({ dependencies }));
      write(`${stage}/project/source/packages/ui/app.ts`, 'private application source');
      for (const name of Object.keys(dependencies)) write(`${stage}/project/node_modules/${name}/index.js`, name);
    }
    execFileSync(process.execPath, [tool, 'pack'], { cwd, env });
    expect(() => statSync(path.join(runner, 'ota-deps/packages/ui/app.ts'))).toThrow();
    rmSync(path.join(cwd, 'node_modules'), { recursive: true });
    rmSync(path.join(runner, 'ota-stage'), { recursive: true });
    mkdirSync(path.join(runner, 'ota-stage'));
    execFileSync(process.execPath, [tool, 'stage'], { cwd, env });
    expect(readFileSync(path.join(runner, 'ota-stage/desktop/entry'), 'utf8')).toBe('packages/nsh/DesktopApp.tsx');
    expect(statSync(path.join(cwd, 'packages/ui/node_modules/@scope/shared')).ino).toBe(statSync(path.join(cwd, 'node_modules/@scope/shared')).ino);
    rmSync(path.join(cwd, 'node_modules'), { recursive: true });
    rmSync(path.join(cwd, 'packages/ui/node_modules'), { recursive: true });
    rmSync(path.join(runner, 'ota-stage'), { recursive: true });
    mkdirSync(path.join(runner, 'ota-stage'));
    write('runner/ota-deps/node_modules/@scope/shared/index.js', 'shared');
    write('runner/ota-deps/packages/ui/node_modules/@scope/shared/index.js', 'shared');
    const failed = spawnSync(process.execPath, [tool, 'stage'], { cwd, env, encoding: 'utf8' });
    expect(failed.stderr).toContain('node_modules/desktop/index.js');
    for (const dir of ['node_modules', 'packages/ui/node_modules', 'runner/ota-stage/mobile']) {
      expect(() => statSync(path.join(cwd, dir))).toThrow();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32')('isolates native changes from version bumps and dependency-only reuse', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'yuri-native-key-'));
  try {
    const env = { ...process.env, PATH: `${cwd}:${process.env.PATH}`, GITHUB_OUTPUT: path.join(cwd, 'output'), TARGET: 'test-target' };
    const put = (file, text) => {
      mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      writeFileSync(path.join(cwd, file), text, { mode: 0o755 });
    };
    for (const tool of ['rustc', 'cargo', 'xcodebuild', 'xcrun', 'bun']) put(tool, '#!/bin/sh\necho "host: test-target"\n');
    const desktop = 'packages/nsh/desktop';
    for (const crate of [desktop, 'packages/gateway-native']) {
      for (const file of ['Cargo.toml', 'Cargo.lock', 'src/lib.rs']) put(`${crate}/${file}`, '1');
    }
    for (const file of [`${desktop}/native/app.m`, 'packages/nsh/nsh.json', 'packages/nsh/scripts/build-desktop.mjs',
      'bun.lock', 'patches/example.patch', 'scripts/install-release-dependencies.mjs']) put(file, '1');
    const keys = (kind, extra = {}) => {
      writeFileSync(env.GITHUB_OUTPUT, '');
      execFileSync(process.execPath, [identity], { cwd, env: { ...env, KIND: kind, ...extra } });
      return Object.fromEntries(readFileSync(env.GITHUB_OUTPUT, 'utf8').trim().split('\n').map(line => line.split('=')));
    };
    const first = keys('desktop'), gateway = keys('gateway'), bun = keys('bun');
    put('package.json', '{"version":"0.4.0-beta.99"}');
    put('packages/nsh/DesktopApp.tsx', 'new UI');
    expect(keys('desktop', { GITHUB_REF: 'refs/tags/v0.4.0-beta.99' })).toEqual(first);
    put(`${desktop}/src/lib.rs`, '2');
    const changed = keys('desktop');
    expect(changed.key).not.toBe(first.key);
    expect(changed.deps).toBe(first.deps);
    expect(keys('gateway')).toEqual(gateway);
    put(`${desktop}/Cargo.lock`, '2');
    expect(keys('desktop').deps).not.toBe(first.deps);
    expect(keys('gateway', { RUSTFLAGS: '-C opt-level=1' }).key).not.toBe(gateway.key);
    expect(keys('gateway', { TARGET: 'other-target' }).key).not.toBe(gateway.key);
    expect(keys('bun')).toEqual(bun);
    put('bun.lock', '2');
    expect(keys('bun').key).not.toBe(bun.key);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32' || spawnSync('zstd', ['--version']).status !== 0)('restores dependency outputs across tags without restoring the old host or a corrupt archive', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'yuri-release-cache-'));
  try {
    const key = 'yuri-build-v1-desktop-deps-test';
    const env = { ...process.env, RUNNER_TEMP: cwd, GITHUB_OUTPUT: path.join(cwd, 'output'), GITHUB_REPOSITORY: 'org/repo', PATH: `${cwd}:${process.env.PATH}` };
    const run = mode => execFileSync('bash', [script, mode, key, 'release', 'target'], { cwd, env, encoding: 'utf8' });
    mkdirSync(path.join(cwd, 'target/release/deps'), { recursive: true });
    writeFileSync(path.join(cwd, 'target/release/deps/libinput.rlib'), 'dependency');
    writeFileSync(path.join(cwd, 'target/release/yuri-nsh-desktop'), 'old');
    run('pack');
    rmSync(path.join(cwd, 'target'), { recursive: true });
    execFileSync('zip', ['-q', '-0', 'build.zip', `${key}.tar.zst`], { cwd });
    writeFileSync(path.join(cwd, 'gh'), `#!/bin/bash
case "$2" in
  *'artifacts?name='*) printf '1\\t1\\tsha256:%s\\t${key}\\t2099-01-01T00:00:00Z\\n' "$DIGEST" ;;
  */runs/1) echo '.github/workflows/release.yml:push:v0.4.0-beta.85' ;;
  */zip) cat build.zip ;;
esac\n`, { mode: 0o755 });
    env.DIGEST = '0'.repeat(64);
    env.YURI_WARM_BUILD = '1';
    expect(run('restore')).toContain('Already warm');
    expect(() => statSync(path.join(cwd, 'target'))).toThrow();
    env.YURI_WARM_BUILD = '0';
    rmSync(env.GITHUB_OUTPUT);
    expect(run('restore')).toContain('No reusable');
    expect(() => statSync(path.join(cwd, 'target/release'))).toThrow();
    env.DIGEST = createHash('sha256').update(readFileSync(path.join(cwd, 'build.zip'))).digest('hex');
    expect(run('restore')).toContain('Restored release');
    expect(readFileSync(path.join(cwd, 'target/release/deps/libinput.rlib'), 'utf8')).toBe('dependency');
    expect(() => statSync(path.join(cwd, 'target/release/yuri-nsh-desktop'))).toThrow();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32' || spawnSync('zstd', ['--version']).status !== 0)('keeps Bun package contents without runner-specific version aliases', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'yuri-bun-cache-'));
  try {
    for (const name of ['pkg', '@scope/pkg']) {
      const base = path.join(cwd, 'bun-cache', name);
      const directory = `${base}@1.0.0@@@1`;
      mkdirSync(directory, { recursive: true });
      mkdirSync(base, { recursive: true });
      writeFileSync(path.join(directory, 'index.js'), 'module.exports = 1');
      symlinkSync(directory, path.join(base, '1.0.0@@@1'));
    }
    execFileSync('bash', [script, 'pack', 'yuri-build-v1-bun-test', 'bun-cache', cwd], { cwd, env: { ...process.env, RUNNER_TEMP: cwd } });
    const input = execFileSync('zstd', ['-dc', 'yuri-build-v1-bun-test.tar.zst'], { cwd });
    const entries = execFileSync('tar', ['-tf', '-'], { input, encoding: 'utf8' });
    expect(entries).toContain('bun-cache/pkg@1.0.0@@@1/index.js');
    expect(entries).toContain('bun-cache/@scope/pkg@1.0.0@@@1/index.js');
    expect(entries).not.toContain('/1.0.0@@@1');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32')('restores an executable only from a trusted run with the exact archive digest', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'nsh-artifact-'));
  try {
    const tool = path.join(cwd, 'packages/nsh/.nsh/ci-toolchain/bin/nsh');
    mkdirSync(path.dirname(tool), { recursive: true });
    writeFileSync(tool, 'verified cli', { mode: 0o755 });
    const env = { ...process.env, RUNNER_TEMP: cwd, GITHUB_OUTPUT: path.join(cwd, 'output'), GITHUB_REPOSITORY: 'org/repo', PATH: `${cwd}:${process.env.PATH}` };
    const run = (mode, key = 'cli-key') => execFileSync('bash', [script, mode, key, 'bin/nsh'], { cwd, env, encoding: 'utf8' });
    run('pack');
    rmSync(tool);
    execFileSync('zip', ['-q', 'tool.zip', 'cli-key.tgz'], { cwd });
    env.DIGEST = createHash('sha256').update(readFileSync(path.join(cwd, 'tool.zip'))).digest('hex');
    const gh = path.join(cwd, 'gh');
    writeFileSync(gh, `#!/bin/bash
case "$2" in
  *'artifacts?name=cli-key&'*) printf '1\\t1\\tsha256:%s\\n2\\t2\\tsha256:%064d\\n3\\t3\\tsha256:%s\\n' "$DIGEST" 0 "$DIGEST" | awk -v expiry="$EXPIRY" '{print $0 "\\tcli-key\\t" expiry}' ;;
  *'artifacts?name='*) ;;
  *'artifacts?per_page='*) printf '3\\t3\\tsha256:%s\\t%s\\t%s\\n' "$DIGEST" "$OLD" "$EXPIRY" ;;
  */runs/1) echo '.github/workflows/release.yml:pull_request:v1.0.0' ;;
  */runs/2) echo '.github/workflows/release.yml:push:v1.0.0' ;;
  */runs/3) echo '.github/workflows/nsh-toolchain-cache.yml:push:feat/nsh-desktop' ;;
  */zip) cat tool.zip ;;
  *) exit 1 ;;
esac
`);
    chmodSync(gh, 0o755);
    env.EXPIRY = '2099-01-01T00:00:00Z';
    run('find');
    expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('refresh=false\n');
    env.EXPIRY = new Date(Date.now() + 86400000).toISOString();
    run('find');
    expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('refresh=false\nrefresh=true\n');
    rmSync(env.GITHUB_OUTPUT);
    expect(run('restore')).toContain('(run 3)');
    expect(statSync(tool).mode & 0o100).toBe(0o100);
    expect(readFileSync(tool, 'utf8')).toBe('verified cli');
    expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('refresh=true\nhit=true\n');
    const revision = 'a'.repeat(40);
    env.OLD = `nsh-cli-v1-ARM64-${revision}-${'b'.repeat(64)}`;
    env.EXPIRY = '2099-01-01T00:00:00Z';
    run('pack', env.OLD);
    rmSync(tool);
    execFileSync('zip', ['-q', 'tool.zip', `${env.OLD}.tgz`], { cwd });
    env.DIGEST = createHash('sha256').update(readFileSync(path.join(cwd, 'tool.zip'))).digest('hex');
    expect(run('restore', `nsh-cli-v2-win-x64-${revision}`)).toContain('No reusable');
    expect(run('restore', `nsh-cli-v2-macos-ARM64-${'c'.repeat(40)}`)).toContain('No reusable');
    expect(run('restore', `nsh-cli-v2-macos-ARM64-${revision}`)).toContain('(run 3)');
    expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('refresh=true\nhit=true\n'.repeat(2));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
