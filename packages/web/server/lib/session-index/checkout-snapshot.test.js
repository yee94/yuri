import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { createSessionCheckoutSnapshot } from './checkout-snapshot.js';

test('projects main, external and detached checkouts from the indexed directories only', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'yuri-checkouts-'));
  try {
    const repo = path.join(root, 'repo');
    const linked = path.join(root, 'linked');
    const subdirectory = path.join(linked, 'packages', 'src');
    const linkedGit = path.join(repo, '.git', 'worktrees', 'linked');
    await mkdir(linkedGit, { recursive: true });
    await mkdir(subdirectory, { recursive: true });
    await writeFile(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(path.join(linked, '.git'), `gitdir: ${path.relative(linked, linkedGit)}\n`);
    await writeFile(path.join(linkedGit, 'commondir'), '../..\n');
    await writeFile(path.join(linkedGit, 'HEAD'), 'ref: refs/heads/feature/new\n');
    let key = 'host-a';
    let now = 0;
    const project = createSessionCheckoutSnapshot({ isLocal: () => key === 'host-a', runtimeKey: () => key, now: () => now });
    const snapshot = { directories: [repo, subdirectory, path.join(root, 'missing')].map(directory => ({ directory, sessions: [{ id: directory }] })) };
    expect((await project(snapshot)).directories.map(entry => entry.checkout)).toEqual([
      { path: repo, linked: false, branch: 'main' },
      { path: linked, linked: true, branch: 'feature/new' },
      undefined,
    ]);
    await writeFile(path.join(linkedGit, 'HEAD'), `${'a'.repeat(40)}\n`);
    now += 5_001;
    expect((await project(snapshot)).directories[1].checkout).toEqual({ path: linked, linked: true, branch: null });
    key = 'host-b';
    expect(await project(snapshot)).toBe(snapshot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
