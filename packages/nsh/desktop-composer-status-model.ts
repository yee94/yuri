import { cleanup, computed, effect, Storage, untracked } from 'nsh';
import { extractGitChangedFiles, summarizeGitChangedFiles } from '../ui/src/components/chat/changedFiles';
import { buildWorkspaceRepoLabels, prefixWorkspaceFilePath } from '../ui/src/components/chat/lib/turns/workspaceTurnChanges';
import { changesWriteJournal } from './chat-changes-actions';
import { createWorkspaceChangesOwners } from './chat-changes-owner';
import type { RemoteRuntimeTarget } from './runtime';
import { app } from './state';

export type DesktopWorkspaceGitStatus = Readonly<{
  state: 'unknown' | 'not-repository' | 'ready';
  loading: boolean;
  failed: boolean;
  branch: string | null;
  changed: number;
  additions: number;
  deletions: number;
  retry: () => void;
}>;

type Options = {
  directory: string;
  workspaceDirectories: readonly string[];
  remote?: RemoteRuntimeTarget;
  current: () => boolean;
  /** File rows are only built while the popover is open. */
  expanded: () => boolean;
  busy: () => boolean;
  /** Bumped by desktop write actions that bypass the Changes write journal. */
  writeRevision: () => number;
  /** Bumped on window refocus / app resume / terminal blur for silent revalidation. */
  revalidateRevision?: () => number;
};

/** Pending workspace changes above the desktop composer. Git status stays owned by the Changes owners. */
export function createDesktopComposerChanges(options: Options) {
  const workspace = createWorkspaceChangesOwners(
    { kind: 'workspace', directory: options.directory, workspaceDirectories: options.workspaceDirectories, ...(options.remote ? { remote: options.remote } : {}) },
    options.current,
    { reuseFreshOnResume: true },
  );
  const { directories, owners } = workspace;
  const labels = directories.length > 1 ? buildWorkspaceRepoLabels(directories) : null;
  const refresh = () => { for (const owner of owners.values()) void owner.reader.refresh(); };
  const refreshSilently = () => { for (const owner of owners.values()) void owner.reader.refresh({ silent: true }); };

  // A settled turn or a desktop write may change the tree without any runtime Git event.
  let busy = untracked(options.busy), revision = untracked(options.writeRevision);
  let revalidateRev = options.revalidateRevision ? untracked(options.revalidateRevision) : 0;
  effect(() => {
    const next = options.busy(), settled = busy && !next;
    busy = next;
    if (settled) untracked(refresh);
  });
  effect(() => {
    const next = options.writeRevision();
    if (next === revision) return;
    revision = next;
    untracked(refresh);
  });
  if (options.revalidateRevision) {
    effect(() => {
      const next = options.revalidateRevision!();
      if (next === revalidateRev) return;
      revalidateRev = next;
      if (untracked(options.current)) untracked(refreshSilently);
    });
  }

  const hostID = untracked(() => app.runtimeScope()?.hostID ?? ''), remote = options.remote;
  const journalHost = remote ? JSON.stringify([hostID, remote.hubId, remote.hostId, remote.instanceId]) : hostID;
  for (const [directory, owner] of owners) {
    const journal = changesWriteJournal(journalHost, directory, Storage);
    let pending = journal.pending;
    const listener = () => {
      const settled = pending && !journal.pending;
      pending = journal.pending;
      if (settled) untracked(() => { void owner.reader.refresh(); });
    };
    (journal.listeners ??= new Set()).add(listener);
    cleanup(() => { journal.listeners?.delete(listener); });
  }

  const summaries = [...owners.values()].map(owner => computed(() => {
    const status = owner.snapshot();
    return status && !status.isClean ? summarizeGitChangedFiles(status.files, status.diffStats) : null;
  }));
  const summary = computed(() => summaries.reduce((total, read) => {
    const next = read();
    return next ? { count: total.count + next.count, insertions: total.insertions + next.insertions, deletions: total.deletions + next.deletions } : total;
  }, { count: 0, insertions: 0, deletions: 0 }));
  const groups = computed(() => !options.expanded() ? [] : [...owners].flatMap(([directory, owner]) => {
    const status = owner.snapshot();
    if (!status || status.isClean) return [];
    const repoFiles = extractGitChangedFiles(status.files, status.diffStats, directory).map(file => ({
      key: JSON.stringify([directory, file.relativePath]),
      directory,
      path: file.relativePath,
      displayPath: labels ? prefixWorkspaceFilePath(file.relativePath, directory, labels) : file.relativePath,
      staged: file.hasStagedChanges && !file.hasWorkingChanges,
      insertions: file.insertions,
      deletions: file.deletions,
    }));
    if (repoFiles.length === 0) return [];
    const repoSummary = summarizeGitChangedFiles(status.files, status.diffStats);
    return [{
      directory,
      label: labels?.get(directory) ?? directory,
      branch: status.current || '',
      count: repoSummary.count,
      insertions: repoSummary.insertions,
      deletions: repoSummary.deletions,
      files: repoFiles,
    }];
  }));
  const files = computed(() => groups().flatMap(group => group.files));
  const failed = computed(() => [...owners].filter(([, owner]) => !!owner.state().error).map(([directory]) => directory));
  const retry = () => { for (const directory of failed()) void owners.get(directory)!.reader.refresh(); };
  const primaryOwner = owners.get(workspace.requestedDirectory ?? workspace.initialDirectory);
  const workStatusGit = computed<DesktopWorkspaceGitStatus>(() => {
    let hasRepo = false;
    let notRepoCount = 0;
    let loading = false;
    for (const owner of owners.values()) {
      const st = owner.state();
      if (st.loading) loading = true;
      if (st.snapshot || st.gitRepository === true) hasRepo = true;
      else if (st.gitRepository === false) notRepoCount += 1;
    }
    const state: DesktopWorkspaceGitStatus['state'] = hasRepo
      ? 'ready'
      : owners.size > 0 && notRepoCount === owners.size
        ? 'not-repository'
        : 'unknown';
    const totals = summary();
    const branch = primaryOwner?.snapshot()?.current?.trim() || null;
    return {
      state,
      loading,
      failed: failed().length > 0,
      branch,
      changed: totals.count,
      additions: totals.insertions,
      deletions: totals.deletions,
      retry,
    };
  });

  return { workspace, directories, labels, summary, groups, files, failed, refresh, retry, workStatusGit };
}
