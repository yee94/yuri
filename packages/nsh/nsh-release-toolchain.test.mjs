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
    const run = mode => execFileSync('bash', [script, mode, 'cli-key', 'bin/nsh'], { cwd, env, encoding: 'utf8' });
    run('pack');
    rmSync(tool);
    execFileSync('zip', ['-q', 'tool.zip', 'cli-key.tgz'], { cwd });
    env.DIGEST = createHash('sha256').update(readFileSync(path.join(cwd, 'tool.zip'))).digest('hex');
    const gh = path.join(cwd, 'gh');
    writeFileSync(gh, `#!/bin/bash
case "$2" in
  *'artifacts?name=cli-key&'*) printf '1\\t1\\tsha256:%s\\n2\\t2\\tsha256:%064d\\n3\\t3\\tsha256:%s\\n' "$DIGEST" 0 "$DIGEST" ;;
  */runs/1) echo '.github/workflows/release.yml:pull_request:v1.0.0' ;;
  */runs/2) echo '.github/workflows/release.yml:push:v1.0.0' ;;
  */runs/3) echo '.github/workflows/nsh-toolchain-cache.yml:push:feat/nsh-desktop' ;;
  */zip) cat tool.zip ;;
  *) exit 1 ;;
esac
`);
    chmodSync(gh, 0o755);
    expect(run('restore')).toContain('(run 3)');
    expect(statSync(tool).mode & 0o100).toBe(0o100);
    expect(readFileSync(tool, 'utf8')).toBe('verified cli');
    expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('hit=true\n');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
