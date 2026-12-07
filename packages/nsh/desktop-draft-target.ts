import { createSessionOwnershipIndex } from '../ui/src/components/session/sidebar/sessionOwnership';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import { isWorkspaceId } from '../ui/src/lib/workspacePaths';
import { readSessionWorktreeMetadata } from '../ui/src/lib/worktrees/sessionWorktreeMetadata';
import { nameOf, type Project, type Session } from './model';

export type DesktopLastDraftTarget = {
  projectId: string | null;
  directory: string | null;
};

export type DesktopDraftWorktreeEntry = {
  path: string;
  branch: string;
  name: string;
};

export type DesktopDraftTargetInput = {
  projects: readonly Project[];
  explicitProject: Project | null;
  draftDirectory: string;
  draftDirectoryExplicit: boolean;
  sourceSession?: Session | null;
  sessions?: readonly Session[];
  knownWorktreeRoot?: string | null;
  canonicalRoots?: ReadonlyMap<string, string>;
  activeProjectId: string | null;
  serverActiveProjectId: string | null;
  lastDraftTarget?: DesktopLastDraftTarget | null;
};

export type DesktopDraftTargetResolution = {
  project: Project | null;
  directory: string;
  projectRootDirectory: string;
  displayLabel: string;
  isUnregisteredDirectory: boolean;
};

function norm(value: string | null | undefined): string {
  return normalizePath(value ?? null) ?? '';
}

function isWithinDirectory(directory: string, root: string): boolean {
  if (!directory || !root) return false;
  if (directory === root) return true;
  return directory.startsWith(root === '/' || root.endsWith(':/') ? root : `${root}/`);
}

function isMultiOrBlankProject(project: Project): boolean {
  return isWorkspaceId(project.id) || (Array.isArray(project.paths) && project.paths.length !== 1);
}

/**
 * Longest-prefix project match for a directory, matching Electron's
 * `resolveProjectForDirectory` + `sessionOwnership.ts` tie-breaking.
 */
export function resolveProjectByDirectoryPath(
  projects: readonly Project[],
  directory: string | null | undefined,
): { project: Project; boundary: number } | null {
  const target = norm(directory);
  if (!target) return null;
  let best: { project: Project; boundary: number; multi: boolean } | null = null;
  for (const project of projects) {
    const multi = isMultiOrBlankProject(project);
    const candidates = [project.path, ...(project.paths ?? [])].map(norm).filter(Boolean);
    for (const candidate of candidates) {
      if (!isWithinDirectory(target, candidate)) continue;
      const boundary = candidate.length;
      if (
        !best ||
        boundary > best.boundary ||
        (boundary === best.boundary && !multi && best.multi) ||
        (boundary === best.boundary && multi === best.multi && project.id.localeCompare(best.project.id) < 0)
      ) {
        best = { project, boundary, multi };
      }
    }
  }
  return best ? { project: best.project, boundary: best.boundary } : null;
}

/**
 * Extracts the primary git repository root from `/api/git/worktrees` results.
 * `git worktree list --porcelain` always lists the main worktree first.
 */
export function primaryWorktreeRootFrom(
  worktrees: readonly DesktopDraftWorktreeEntry[],
  directory: string | null | undefined,
): string {
  if (!worktrees.length) return '';
  const target = norm(directory);
  const firstRoot = norm(worktrees[0]?.path);
  if (!firstRoot) return '';
  if (!target) return firstRoot;
  const coversTarget = worktrees.some(wt => {
    const wtPath = norm(wt.path);
    return wtPath ? isWithinDirectory(target, wtPath) : false;
  });
  return coversTarget ? firstRoot : '';
}

function buildWorktreeMapFromSessions(
  projects: readonly Project[],
  sessions: readonly Session[],
  targetDir: string,
  knownWorktreeRoot: string,
): Map<string, Array<{ path: string }>> {
  const byRootId = new Map(projects.map(p => [norm(p.path), p.id]));
  const known = new Map<string, Array<{ path: string }>>(projects.map(p => [p.id, []]));
  const seenByProject = new Map<string, Set<string>>(projects.map(p => [p.id, new Set()]));

  const addTree = (projectId: string | undefined, treePath: string) => {
    if (!projectId) return;
    const normTree = norm(treePath);
    if (!normTree) return;
    const seen = seenByProject.get(projectId);
    if (seen && !seen.has(normTree)) {
      seen.add(normTree);
      known.get(projectId)?.push({ path: normTree });
    }
  };

  for (const session of sessions) {
    const wt = readSessionWorktreeMetadata(session);
    if (!wt || norm(session.directory) !== norm(wt.path)) continue;
    const pid =
      (wt.projectId && known.has(wt.projectId) ? wt.projectId : undefined) ??
      byRootId.get(norm(wt.projectDirectory));
    addTree(pid, wt.path);
  }

  if (targetDir && knownWorktreeRoot) {
    const rootMatch = resolveProjectByDirectoryPath(projects, knownWorktreeRoot);
    if (rootMatch) {
      addTree(rootMatch.project.id, targetDir);
    }
  }

  const byRoot = new Map<string, Array<{ path: string }>>();
  for (const project of projects) {
    const root = norm(project.path);
    if (!root) continue;
    byRoot.set(root, [...(byRoot.get(root) ?? []), ...(known.get(project.id) ?? [])]);
  }
  return byRoot;
}

function inferUnregisteredRepoRoot(
  targetDir: string,
  sourceSession: Session | null | undefined,
  sessions: readonly Session[],
  knownWorktreeRoot: string,
  canonicalRoots?: ReadonlyMap<string, string>,
): string {
  if (knownWorktreeRoot) return knownWorktreeRoot;
  const candidateSessions: Session[] = [];
  if (sourceSession && norm(sourceSession.directory) === targetDir) {
    candidateSessions.push(sourceSession);
  }
  for (const session of sessions) {
    if (norm(session.directory) === targetDir && session !== sourceSession) {
      candidateSessions.push(session);
    }
  }
  for (const session of candidateSessions) {
    const wt = readSessionWorktreeMetadata(session);
    const wtProjectDir = norm(wt?.projectDirectory);
    if (wtProjectDir) return wtProjectDir;
    if (session.projectID && canonicalRoots) {
      const canonical = norm(canonicalRoots.get(session.projectID));
      if (canonical) return canonical;
    }
  }
  return '';
}

function resolveProjectForDraftDirectory(
  projects: readonly Project[],
  directory: string,
  options: {
    sourceSession?: Session | null;
    sessions?: readonly Session[];
    knownWorktreeRoot?: string;
    canonicalRoots?: ReadonlyMap<string, string>;
  },
): Project | null {
  const targetDir = norm(directory);
  if (!targetDir || projects.length === 0) return null;

  const sessions = options.sessions ?? [];
  const knownWorktreeRoot = norm(options.knownWorktreeRoot);
  const byId = new Map(projects.map(p => [p.id, p]));
  const registry = projects.map(p => ({
    id: p.id,
    normalizedPath: p.path,
    paths: p.paths,
  }));
  const worktreesByRoot = buildWorktreeMapFromSessions(
    projects,
    sessions,
    targetDir,
    knownWorktreeRoot,
  );

  // 1. Authoritative ownership via session metadata (workspaceId, worktree, canonical projectID)
  const matchingSessions: Session[] = [];
  if (options.sourceSession && norm(options.sourceSession.directory) === targetDir) {
    matchingSessions.push(options.sourceSession);
  }
  for (const session of sessions) {
    if (norm(session.directory) === targetDir && session !== options.sourceSession) {
      matchingSessions.push(session);
    }
  }

  if (matchingSessions.length > 0) {
    const ownership = createSessionOwnershipIndex(
      matchingSessions,
      registry,
      worktreesByRoot,
      false,
      [],
      options.canonicalRoots,
    );
    for (const session of matchingSessions) {
      const owner = ownership.bySessionId.get(session.id);
      if (owner) {
        const owned = byId.get(owner.projectId);
        if (owned) return owned;
      }
    }
  }

  // 2. Direct path match vs discovered git primary worktree root match (most specific wins)
  const directMatch = resolveProjectByDirectoryPath(projects, targetDir);
  const rootMatch = knownWorktreeRoot
    ? resolveProjectByDirectoryPath(projects, knownWorktreeRoot)
    : null;

  if (directMatch && (!rootMatch || directMatch.boundary >= rootMatch.boundary)) {
    return directMatch.project;
  }
  if (rootMatch) {
    return rootMatch.project;
  }

  // 3. Fallback: direct check against session worktree metadata for targetDir
  for (const session of sessions) {
    const wt = readSessionWorktreeMetadata(session);
    if (!wt) continue;
    const wtPath = norm(wt.path);
    if (!wtPath || !isWithinDirectory(targetDir, wtPath)) continue;
    if (wt.projectId && byId.has(wt.projectId)) {
      return byId.get(wt.projectId)!;
    }
    const wtProjectMatch = resolveProjectByDirectoryPath(projects, wt.projectDirectory);
    if (wtProjectMatch) return wtProjectMatch.project;
  }

  return null;
}

/**
 * Resolves the desktop New Session Welcome target (project, exact working
 * directory/worktree, repository root for branch listing, and display label)
 * aligned 1:1 with Electron `session-ui-store.ts#openNewSessionDraft`.
 */
export function resolveDesktopDraftTarget(
  input: DesktopDraftTargetInput,
): DesktopDraftTargetResolution {
  const { projects, explicitProject, draftDirectoryExplicit } = input;
  const sessions = input.sessions ?? [];
  const knownWorktreeRoot = norm(input.knownWorktreeRoot);
  const draftDir = norm(input.draftDirectory);
  const lastDir = norm(input.lastDraftTarget?.directory);

  // 1. Explicit project selection (e.g. sidebar `+` on project, project picker choice)
  if (explicitProject) {
    const freshProject = projects.find(p => p.id === explicitProject.id) ?? explicitProject;
    const directory = draftDir || norm(freshProject.path);
    const projectRootDirectory = norm(freshProject.path) || knownWorktreeRoot || directory;
    return {
      project: freshProject,
      directory,
      projectRootDirectory,
      displayLabel: freshProject.name || (directory ? nameOf(projectRootDirectory || directory) : ''),
      isUnregisteredDirectory: false,
    };
  }

  // 2. Explicit or live-conversation directory (e.g. Cmd+N from an active session / worktree)
  if (draftDirectoryExplicit && draftDir) {
    const matchedProject = resolveProjectForDraftDirectory(projects, draftDir, {
      sourceSession: input.sourceSession,
      sessions,
      knownWorktreeRoot,
      canonicalRoots: input.canonicalRoots,
    });
    if (matchedProject) {
      const projectRootDirectory = norm(matchedProject.path) || knownWorktreeRoot || draftDir;
      return {
        project: matchedProject,
        directory: draftDir,
        projectRootDirectory,
        displayLabel: matchedProject.name || nameOf(projectRootDirectory),
        isUnregisteredDirectory: false,
      };
    }
    // Preserve Electron's orphan-directory invariant: a known conversation/explicit
    // directory that matches no registered project must NOT silently inherit an
    // unrelated active project or projects[0].
    const inferredRoot = inferUnregisteredRepoRoot(
      draftDir,
      input.sourceSession,
      sessions,
      knownWorktreeRoot,
      input.canonicalRoots,
    );
    const projectRootDirectory = inferredRoot || draftDir;
    return {
      project: null,
      directory: draftDir,
      projectRootDirectory,
      displayLabel: nameOf(projectRootDirectory),
      isUnregisteredDirectory: true,
    };
  }

  // 3. Implicit startup / non-session New Session fallback chain (matches Electron)
  const activeFallback = input.activeProjectId
    ? projects.find(p => p.id === input.activeProjectId)
    : undefined;
  const serverFallback = input.serverActiveProjectId
    ? projects.find(p => p.id === input.serverActiveProjectId)
    : undefined;
  const fallbackProject = activeFallback ?? serverFallback ?? projects[0] ?? null;

  const draftDirProject = draftDir
    ? resolveProjectForDraftDirectory(projects, draftDir, {
        sourceSession: input.sourceSession,
        sessions,
        knownWorktreeRoot,
        canonicalRoots: input.canonicalRoots,
      })
    : null;
  const persistedProjectByDir = lastDir
    ? resolveProjectForDraftDirectory(projects, lastDir, {
        sessions,
        knownWorktreeRoot,
        canonicalRoots: input.canonicalRoots,
      })
    : null;
  const persistedProjectById = input.lastDraftTarget?.projectId
    ? projects.find(p => p.id === input.lastDraftTarget?.projectId) ?? null
    : null;

  const project = draftDirProject ?? persistedProjectByDir ?? persistedProjectById ?? fallbackProject;
  const directory = draftDir || lastDir || norm(project?.path);
  const inferredRoot =
    !project && directory
      ? inferUnregisteredRepoRoot(
          directory,
          input.sourceSession,
          sessions,
          knownWorktreeRoot,
          input.canonicalRoots,
        )
      : '';
  const projectRootDirectory = norm(project?.path) || knownWorktreeRoot || inferredRoot || directory;
  const displayLabel = project?.name || (directory ? nameOf(projectRootDirectory || directory) : '');

  return {
    project,
    directory,
    projectRootDirectory,
    displayLabel,
    isUnregisteredDirectory: !project && Boolean(directory),
  };
}
