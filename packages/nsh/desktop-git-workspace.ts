import { createSessionOwnershipIndex } from '../ui/src/components/session/sidebar/sessionOwnership';
import { normalizeDirectoryKey } from '../ui/src/lib/pathNormalization';
import { getWorkspacePaths } from '../ui/src/lib/workspacePaths';
import type { ChatTarget, Project, RemoteProjectDraftTarget, Session } from './model';

function dedupeWorkspaceDirectories(directory: string, members?: readonly string[]): string[] {
  const directories = [...new Set(members?.map(normalizeDirectoryKey).filter(Boolean))];
  return directories.length > 1 ? directories : [directory];
}

export type DesktopGitWorkspaceInput = Readonly<{
  activeChat: ChatTarget | null;
  draftDirectory: string;
  draftProject: Project | null;
  draftRemoteProject: RemoteProjectDraftTarget | null;
  activeProjectId: string | null;
  serverActiveProjectId: string | null;
  projects: readonly Project[];
  sessions: readonly Session[];
  fallbackDirectory: string;
}>;

function resolveOwningProject(input: DesktopGitWorkspaceInput): Project | undefined {
  const { activeChat, projects, sessions } = input;
  if (activeChat) {
    if (activeChat.kind === 'assistant') return undefined;
    if (activeChat.remoteProject?.project) return activeChat.remoteProject.project;
    if (activeChat.remote) return undefined;
    const indexed = sessions.find(
      entry => entry.id === activeChat.id && entry.directory === activeChat.directory,
    );
    const registry = projects.map(project => ({
      id: project.id,
      normalizedPath: project.path,
      paths: project.paths,
    }));
    const item = indexed ?? activeChat;
    const owner = createSessionOwnershipIndex([item], registry, new Map(), false).bySessionId.get(item.id);
    if (owner?.projectId) {
      return projects.find(project => project.id === owner.projectId);
    }
    const candidateId = input.activeProjectId ?? input.serverActiveProjectId;
    if (candidateId) {
      const candidate = projects.find(project => project.id === candidateId);
      const activeDirKey = normalizeDirectoryKey(activeChat.directory);
      if (candidate && activeDirKey && getWorkspacePaths(candidate).some(p => normalizeDirectoryKey(p) === activeDirKey)) {
        return candidate;
      }
    }
    return undefined;
  }

  if (input.draftRemoteProject?.project) return input.draftRemoteProject.project;
  if (input.draftProject) return input.draftProject;
  if (!input.draftDirectory) {
    const activeId = input.activeProjectId ?? input.serverActiveProjectId;
    const byId = activeId ? projects.find(project => project.id === activeId) : undefined;
    return byId ?? projects[0];
  }
  return undefined;
}

/**
 * Resolves the normalized Git sidebar repository directories for the active desktop window.
 * Multi-path workspaces return all attached directories in order; single-path projects and
 * worktrees return the active directory unchanged.
 */
export function resolveDesktopGitWorkspaceDirectories(input: DesktopGitWorkspaceInput): string[] {
  const project = resolveOwningProject(input);
  const members = getWorkspacePaths(project);
  const primary = input.fallbackDirectory || members[0] || '';
  if (!primary) return [];
  return dedupeWorkspaceDirectories(primary, members);
}

/**
 * Expands any non-Git directory that discovered depth-1 child Git repositories into
 * those child repositories, preserving order and deduplicating normalized paths.
 * Directories that are themselves Git repositories (absent from `subReposByDir`) stay untouched.
 */
export function expandDiscoveredSubRepositories(
  directories: readonly string[],
  subReposByDir: ReadonlyMap<string, readonly string[]>,
): string[] {
  const expanded: string[] = [];
  const seen = new Set<string>();
  for (const dir of directories) {
    const subs = subReposByDir.get(dir) ?? subReposByDir.get(normalizeDirectoryKey(dir));
    const candidates = subs && subs.length > 0 ? subs : [dir];
    for (const candidate of candidates) {
      const key = normalizeDirectoryKey(candidate);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      expanded.push(key);
    }
  }
  return expanded;
}

export type MultiRepoAccordionState = Readonly<{
  expanded: ReadonlySet<string>;
  focusedRepo: string;
  userTouched: boolean;
}>;

export type MultiRepoStatusSummary = Readonly<{
  loaded: boolean;
  hasChanges: boolean;
  isGitRepository: boolean;
}>;

export type MultiRepoSectionLayout = Readonly<{
  expanded: boolean;
  fillsRemainingSpace: boolean;
  flexWeight: number;
  compactEmpty: boolean;
  commitCollapsed: boolean;
}>;

export function createInitialMultiRepoAccordionState(
  directories: readonly string[],
  primaryDirectory: string,
): MultiRepoAccordionState {
  const primaryKey = normalizeDirectoryKey(primaryDirectory);
  const initial =
    directories.find(dir => normalizeDirectoryKey(dir) === primaryKey) ??
    directories[0] ??
    '';
  return {
    expanded: initial ? new Set([initial]) : new Set(),
    focusedRepo: initial,
    userTouched: false,
  };
}

/**
 * Before the user manually toggles any repo section, if the initially expanded repo
 * settles with zero changes (or is not a Git repo) while another repo has changes,
 * focus and expand the first dirty repo so changes are immediately visible.
 */
export function reconcileInitialMultiRepoExpansion(
  state: MultiRepoAccordionState,
  directories: readonly string[],
  statusByDir: ReadonlyMap<string, MultiRepoStatusSummary>,
): MultiRepoAccordionState {
  if (state.userTouched || directories.length <= 1) return state;
  const current = state.focusedRepo;
  const currentStatus = statusByDir.get(current);
  if (!currentStatus || !currentStatus.loaded || currentStatus.hasChanges) return state;
  const firstDirty = directories.find(dir => statusByDir.get(dir)?.hasChanges === true);
  if (!firstDirty || firstDirty === current) return state;
  return {
    expanded: new Set([firstDirty]),
    focusedRepo: firstDirty,
    userTouched: false,
  };
}

export function toggleMultiRepoSection(
  state: MultiRepoAccordionState,
  directories: readonly string[],
  directory: string,
  statusByDir?: ReadonlyMap<string, MultiRepoStatusSummary>,
): MultiRepoAccordionState {
  const nextExpanded = new Set(state.expanded);
  if (nextExpanded.has(directory)) {
    nextExpanded.delete(directory);
    let nextFocused = state.focusedRepo;
    if (nextFocused === directory) {
      nextFocused =
        directories.find(dir => nextExpanded.has(dir) && statusByDir?.get(dir)?.hasChanges) ??
        directories.find(dir => nextExpanded.has(dir)) ??
        directory;
    }
    return {
      expanded: nextExpanded,
      focusedRepo: nextFocused,
      userTouched: true,
    };
  }
  nextExpanded.add(directory);
  return {
    expanded: nextExpanded,
    focusedRepo: directory,
    userTouched: true,
  };
}

export function focusMultiRepoSection(
  state: MultiRepoAccordionState,
  directory: string,
): MultiRepoAccordionState {
  if (state.expanded.has(directory) && state.focusedRepo === directory && state.userTouched) {
    return state;
  }
  const nextExpanded = new Set(state.expanded);
  nextExpanded.add(directory);
  return {
    expanded: nextExpanded,
    focusedRepo: directory,
    userTouched: true,
  };
}

/**
 * Computes VS Code PaneView-style fixed-header / flex-body layout for each repo section:
 * - Collapsed repos stay fixed at header height (never scrolled away).
 * - Expanded dirty (or loading) repos share remaining vertical space equally.
 * - Expanded clean/non-git repos shrink to a compact inline row when a sibling expanded
 *   repo has changes, and take full space only when no sibling expanded repo has changes.
 * - When 2+ expanded repos have changes, only the focused dirty repo shows the full
 *   Commit card; sibling dirty repos collapse their Commit card into a compact docked bar.
 */
export function computeMultiRepoSectionLayouts(
  directories: readonly string[],
  state: MultiRepoAccordionState,
  statusByDir: ReadonlyMap<string, MultiRepoStatusSummary>,
): Map<string, MultiRepoSectionLayout> {
  const expandedDirty = directories.filter(
    dir => state.expanded.has(dir) && statusByDir.get(dir)?.hasChanges === true,
  );
  const anyExpandedDirty = expandedDirty.length > 0;
  const activeDirtyCommitRepo =
    expandedDirty.includes(state.focusedRepo) ? state.focusedRepo : expandedDirty[0] ?? '';

  const layouts = new Map<string, MultiRepoSectionLayout>();
  for (const dir of directories) {
    const isExpanded = state.expanded.has(dir);
    if (!isExpanded) {
      layouts.set(dir, {
        expanded: false,
        fillsRemainingSpace: false,
        flexWeight: 0,
        compactEmpty: false,
        commitCollapsed: false,
      });
      continue;
    }
    const status = statusByDir.get(dir);
    const hasChanges = status?.hasChanges === true;
    const isLoadedEmpty = status?.loaded === true && !hasChanges;
    const compactEmpty = isLoadedEmpty && anyExpandedDirty;
    const fillsRemainingSpace = !compactEmpty;
    const commitCollapsed =
      hasChanges && expandedDirty.length > 1 && dir !== activeDirtyCommitRepo;
    const flexWeight = !fillsRemainingSpace
      ? 0
      : hasChanges && expandedDirty.length > 1 && !commitCollapsed
        ? 1.5
        : 1;
    layouts.set(dir, {
      expanded: true,
      fillsRemainingSpace,
      flexWeight,
      compactEmpty,
      commitCollapsed,
    });
  }
  return layouts;
}
