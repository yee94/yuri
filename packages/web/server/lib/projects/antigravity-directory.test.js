import { describe, expect, it, vi } from 'vitest';

import { createAntigravityDirectoryAuthorizer } from './antigravity-directory.js';

describe('Antigravity project admission', () => {
  it('allows canonical registered roots, workspace members and verified worktrees only', async () => {
    const listWorktrees = vi.fn(async (from) => from === '/repo' ? [{ path: '/worktrees/feature' }] : []);
    const authorize = createAntigravityDirectoryAuthorizer({
      readProjects: async () => [{ path: '/repo-alias' }, { path: '/member', paths: ['/member'] }, { path: '/blank', paths: [] }],
      resolveDirectory: async (directory) => ({ '/repo-alias': '/repo', '/repo/escape': '/unregistered' }[directory] ?? directory),
      listWorktrees,
    });

    await expect(authorize('repo')).resolves.toBeNull();
    await expect(authorize('/repo-alias')).resolves.toBe('/repo');
    await expect(authorize('/member')).resolves.toBe('/member');
    expect(listWorktrees).not.toHaveBeenCalled();
    await expect(authorize('/worktrees/feature')).resolves.toBe('/worktrees/feature');
    await expect(authorize('/repo/escape')).resolves.toBeNull();
    await expect(authorize('/repo/unregistered')).resolves.toBeNull();
    await expect(authorize('/blank')).resolves.toBeNull();
    expect(listWorktrees.mock.calls.every(([root]) => root === '/repo' || root === '/member')).toBe(true);
  });

  it('fails closed when authoritative project settings cannot be read', async () => {
    const authorize = createAntigravityDirectoryAuthorizer({
      readProjects: async () => { throw new Error('settings unavailable'); },
      resolveDirectory: async (directory) => directory,
    });
    await expect(authorize('/repo')).rejects.toThrow('settings unavailable');
  });
});
