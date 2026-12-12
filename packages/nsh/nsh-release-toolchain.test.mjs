import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../.github/actions/nsh-release-toolchain/artifact.sh', import.meta.url));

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
