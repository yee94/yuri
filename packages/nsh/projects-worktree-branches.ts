import { rankBranchesForQuery, type BranchRecencySource } from '../ui/src/lib/worktrees/branchSearch';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';

export function worktreeBranchResults(
  branches: readonly string[], query: string, translate: (key: I18nKey) => string,
  options?: { currentBranch?: string | null; branchRecency?: ReadonlyMap<string, number> | Record<string, BranchRecencySource> | null },
) {
  const localBranches = branches.filter(v => !v.startsWith('remotes/')).sort();
  const remoteBranches = branches.filter(v => v.startsWith('remotes/')).map(v => v.replace(/^remotes\//, '')).sort();
  const ranked = rankBranchesForQuery({ localBranches, remoteBranches, query, currentBranch: options?.currentBranch, branchRecency: options?.branchRecency });
  const searched = !!query.trim();
  return {
    noMatches: searched && ranked.matching.length === 0 && branches.length > 0,
    items: [
      ...ranked.matching.map(i => ({ value: i.value, title: i.label, group: translate('session.newWorktree.matchingBranches') })),
      ...ranked.otherLocal.map(v => ({ value: v, title: v, group: translate(searched ? 'session.newWorktree.otherLocalBranches' : 'session.newWorktree.localBranches') })),
      ...ranked.otherRemote.map(v => ({ value: `remotes/${v}`, title: v, group: translate(searched ? 'session.newWorktree.otherRemoteBranches' : 'session.newWorktree.remoteBranches') })),
    ],
  };
}
