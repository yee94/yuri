import { expect, test } from 'vitest';
import { worktreeBranchResults } from './projects-worktree-branches';

const t = (key: string) => key;
test('remote exact relevance leads with canonical value, retaining all other branches', () => {
  const branches = ['noise', 'main', 'feature/main', 'remotes/origin/main', 'remotes/origin/unrelated'];
  const result = worktreeBranchResults(branches, 'origin/main', t);
  expect(result.items[0]).toEqual({ value: 'remotes/origin/main', title: 'origin/main', group: 'session.newWorktree.matchingBranches' });
  expect(result.items.map(item => item.value).sort()).toEqual([...branches].sort());
  expect(result.noMatches).toBe(false);
});
test('remote subsequence matches Web scoring instead of substring-only filtering', () => {
  const result = worktreeBranchResults(['main', 'remotes/origin/release'], 'origin/rls', t);
  expect(result.items[0].value).toBe('remotes/origin/release');
  expect(result.items[0].group).toBe('session.newWorktree.matchingBranches');
});
test('no match retains other groups; a successful empty catalog is not a search miss', () => {
  const result = worktreeBranchResults(['main', 'remotes/origin/main'], 'zzzzzzzzzzzz', t);
  expect(result.noMatches).toBe(true);
  expect(result.items.map(item => item.group)).toEqual(['session.newWorktree.otherLocalBranches', 'session.newWorktree.otherRemoteBranches']);
  expect(worktreeBranchResults([], 'zzzzzzzzzzzz', t)).toEqual({ noMatches: false, items: [] });
});
test('unsearched groups sort without mutating the authoritative catalog', () => {
  const branches = ['z', 'a', 'remotes/z/main', 'remotes/a/main'];
  expect(worktreeBranchResults(branches, ' ', t).items.map(item => item.value)).toEqual(['a', 'z', 'remotes/a/main', 'remotes/z/main']);
  expect(branches[0]).toBe('z');
});
test('supports multi-token queries, subsequence abbreviations, currentBranch and branchRecency', () => {
  const now = Date.now();
  const branches = ['main', 'feat/flat-sidebar-worktree', 'feat/sidebar-flat-picker', 'remotes/origin/feat/sidebar-flat-picker'];
  const recency = new Map<string, number>([
    ['feat/sidebar-flat-picker', now - 60_000],
    ['feat/flat-sidebar-worktree', now - 20 * 24 * 60 * 60 * 1000],
  ]);
  const unsearched = worktreeBranchResults(branches, '', t, { currentBranch: 'feat/flat-sidebar-worktree', branchRecency: recency });
  expect(unsearched.items.slice(0, 3).map(item => item.value)).toEqual(['feat/flat-sidebar-worktree', 'feat/sidebar-flat-picker', 'main']);
  const multiToken = worktreeBranchResults(branches, 'feat sidebar', t, { branchRecency: recency });
  expect(multiToken.items[0].value).toBe('feat/sidebar-flat-picker');
  expect(multiToken.items.some(item => item.value === 'feat/flat-sidebar-worktree')).toBe(true);
  const subseq = worktreeBranchResults(branches, 'fsw', t, { branchRecency: recency });
  expect(subseq.items[0].value).toBe('feat/flat-sidebar-worktree');
});
