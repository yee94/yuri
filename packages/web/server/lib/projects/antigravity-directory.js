import path from 'node:path';

import { getWorktrees } from '../git/service.js';
import { getWorkspacePaths } from './workspace.js';

// Verify membership on the execution Host. A lexical ancestor match cannot
// authorize an unregistered repository or a symlink out of an allowed root.
export const createAntigravityDirectoryAuthorizer = ({ readProjects, resolveDirectory, listWorktrees = getWorktrees }) => async (directory) => {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.includes('\0')) return null;
  const canonical = await resolveDirectory(directory);
  if (!canonical) return null;

  const projects = await readProjects();
  const roots = new Set(projects.flatMap(getWorkspacePaths));
  if (roots.has(canonical)) return canonical;

  const registered = new Set((await Promise.all([...roots].map(resolveDirectory))).filter(Boolean));
  if (registered.has(canonical)) return canonical;

  for (const root of registered) {
    // Only Git metadata reached from a registered root can grant membership.
    const worktrees = await listWorktrees(root).catch(() => []);
    if (worktrees.some((worktree) => path.normalize(worktree.path) === canonical)) return canonical;
  }
  return null;
};
