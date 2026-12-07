import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  primaryWorktreeRootFrom,
  resolveDesktopDraftTarget,
  resolveProjectByDirectoryPath,
} from './desktop-draft-target';
import type { Project, Session } from './model';

const storageMap = vi.hoisted(() => new Map<string, string>());

const nshStub = vi.hoisted(() => {
  const makeSignal = <T>(initial: T) => {
    let value = initial;
    const fn = (() => value) as (() => T) & {
      set: (next: T) => void;
      update: (updater: (prev: T) => T) => void;
    };
    fn.set = (next: T) => {
      value = next;
    };
    fn.update = (updater: (prev: T) => T) => {
      value = updater(value);
    };
    return fn;
  };
  return {
    signal: makeSignal,
    computed: <T>(fn: () => T) => fn,
    effect: () => {},
    cleanup: () => {},
    untracked: <T>(fn: () => T) => fn(),
    batch: (fn: () => void) => fn(),
    colorScheme: () => 'dark' as const,
    locale: () => 'zh-CN',
    setColorScheme: () => {},
    token: () => '#1a1a1a',
    platform: { os: 'macos', desktop: true },
    host: { params: { desktop: true }, on: () => () => {} },
    Storage: {
      getItem: async (key: string) => storageMap.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        storageMap.set(key, value);
      },
    },
  };
});

vi.mock('nsh', () => nshStub);
vi.mock('./desktop-motion', () => ({
  desktopConfigureDisclosureLayout: () => {},
}));

import {
  desktopOpenNewSession,
  desktopOpenSession,
  desktopResetForHostSwitch,
  desktopSetLastDraftTarget,
  desktopState,
  hydrateDesktopLayout,
} from './desktop-state';

const projectA: Project = {
  id: 'proj-alpha',
  name: 'Alpha',
  path: '/projects/alpha',
};

const projectB: Project = {
  id: 'proj-beta',
  name: 'Beta',
  path: '/projects/beta',
};

const yuriProject: Project = {
  id: 'proj-yuri',
  name: 'yuri',
  path: '/Users/dev/Code/github/yuri',
};

describe('resolveDesktopDraftTarget', () => {
  it('binds live conversation directory to its owning project even when activeProjectId differs', () => {
    const result = resolveDesktopDraftTarget({
      projects: [projectA, projectB],
      explicitProject: null,
      draftDirectory: '/projects/beta/packages/ui',
      draftDirectoryExplicit: true,
      activeProjectId: projectA.id,
      serverActiveProjectId: projectA.id,
      lastDraftTarget: { projectId: projectA.id, directory: projectA.path },
    });

    expect(result).toEqual({
      project: projectB,
      directory: '/projects/beta/packages/ui',
      projectRootDirectory: '/projects/beta',
      displayLabel: 'Beta',
      isUnregisteredDirectory: false,
    });
  });

  it('prefers the most specific nested project when projects overlap', () => {
    const nested: Project = { id: 'proj-nested', name: 'Src', path: '/projects/alpha/src' };
    expect(resolveProjectByDirectoryPath([projectA, nested], '/projects/alpha/src/app')?.project.id).toBe('proj-nested');

    const result = resolveDesktopDraftTarget({
      projects: [projectA, nested],
      explicitProject: null,
      draftDirectory: '/projects/alpha/src',
      draftDirectoryExplicit: true,
      activeProjectId: projectA.id,
      serverActiveProjectId: projectA.id,
    });

    expect(result.project?.id).toBe('proj-nested');
    expect(result.directory).toBe('/projects/alpha/src');
  });

  it('resolves a linked worktree session to its registered project via metadata while keeping the worktree directory', () => {
    const worktreePath = '/Users/dev/.yuri/worktrees/yuri-feat';
    const session: Session = {
      id: 'ses_wt_meta',
      title: 'Worktree task',
      directory: worktreePath,
      updated: 100,
      metadata: {
        yuri: {
          worktree: {
            path: worktreePath,
            projectDirectory: yuriProject.path,
            branch: 'feat/nsh-desktop',
          },
        },
      },
    };

    const result = resolveDesktopDraftTarget({
      projects: [projectA, yuriProject],
      explicitProject: null,
      draftDirectory: worktreePath,
      draftDirectoryExplicit: true,
      sourceSession: session,
      sessions: [session],
      activeProjectId: projectA.id,
      serverActiveProjectId: projectA.id,
    });

    expect(result).toEqual({
      project: yuriProject,
      directory: worktreePath,
      projectRootDirectory: yuriProject.path,
      displayLabel: 'yuri',
      isUnregisteredDirectory: false,
    });
  });

  it('resolves a linked worktree session via canonical OpenCode project root or discovered git primary root', () => {
    const worktreePath = '/Users/dev/Hermesh/worktrees/s_rpmi64k3_demo';
    const session: Session = {
      id: 'ses_wt_canon',
      title: 'Canonical worktree task',
      directory: worktreePath,
      projectID: 'oc_proj_yuri',
      updated: 200,
    };

    const viaCanonical = resolveDesktopDraftTarget({
      projects: [projectA, yuriProject],
      explicitProject: null,
      draftDirectory: worktreePath,
      draftDirectoryExplicit: true,
      sourceSession: session,
      sessions: [session],
      canonicalRoots: new Map([['oc_proj_yuri', yuriProject.path]]),
      activeProjectId: projectA.id,
      serverActiveProjectId: projectA.id,
    });

    expect(viaCanonical).toEqual({
      project: yuriProject,
      directory: worktreePath,
      projectRootDirectory: yuriProject.path,
      displayLabel: 'yuri',
      isUnregisteredDirectory: false,
    });

    const viaGitWorktreeRoot = resolveDesktopDraftTarget({
      projects: [projectA, yuriProject],
      explicitProject: null,
      draftDirectory: worktreePath,
      draftDirectoryExplicit: true,
      knownWorktreeRoot: yuriProject.path,
      activeProjectId: projectA.id,
      serverActiveProjectId: projectA.id,
    });

    expect(viaGitWorktreeRoot).toEqual({
      project: yuriProject,
      directory: worktreePath,
      projectRootDirectory: yuriProject.path,
      displayLabel: 'yuri',
      isUnregisteredDirectory: false,
    });
  });

  it('preserves orphan/unregistered worktree directory without falling back to an unrelated project', () => {
    const worktreePath = '/Users/dev/Hermesh/worktrees/s_rpmi64k3_demo';
    const session: Session = {
      id: 'ses_unregistered',
      title: 'Unregistered worktree task',
      directory: worktreePath,
      projectID: 'oc_proj_yuri',
      updated: 300,
    };

    const result = resolveDesktopDraftTarget({
      projects: [projectA],
      explicitProject: null,
      draftDirectory: worktreePath,
      draftDirectoryExplicit: true,
      sourceSession: session,
      sessions: [session],
      canonicalRoots: new Map([['oc_proj_yuri', '/Users/dev/Code/github/yuri']]),
      activeProjectId: projectA.id,
      serverActiveProjectId: projectA.id,
    });

    expect(result).toEqual({
      project: null,
      directory: worktreePath,
      projectRootDirectory: '/Users/dev/Code/github/yuri',
      displayLabel: 'yuri',
      isUnregisteredDirectory: true,
    });
  });

  it('works cleanly when registered projects list is empty and resolves label from discovered git root', () => {
    const worktreePath = '/Users/dev/Hermesh/worktrees/s_rpmi64k3_demo';
    const result = resolveDesktopDraftTarget({
      projects: [],
      explicitProject: null,
      draftDirectory: worktreePath,
      draftDirectoryExplicit: true,
      knownWorktreeRoot: '/Users/dev/Code/github/yuri',
      activeProjectId: null,
      serverActiveProjectId: null,
    });

    expect(result).toEqual({
      project: null,
      directory: worktreePath,
      projectRootDirectory: '/Users/dev/Code/github/yuri',
      displayLabel: 'yuri',
      isUnregisteredDirectory: true,
    });
  });

  it('follows persisted lastDraftTarget and fallback project order on implicit startup', () => {
    const fromLast = resolveDesktopDraftTarget({
      projects: [projectA, projectB],
      explicitProject: null,
      draftDirectory: '',
      draftDirectoryExplicit: false,
      activeProjectId: projectA.id,
      serverActiveProjectId: projectA.id,
      lastDraftTarget: { projectId: projectB.id, directory: '/projects/beta/sub' },
    });

    expect(fromLast.project).toEqual(projectB);
    expect(fromLast.directory).toBe('/projects/beta/sub');

    const fromServerActive = resolveDesktopDraftTarget({
      projects: [projectA, projectB],
      explicitProject: null,
      draftDirectory: '',
      draftDirectoryExplicit: false,
      activeProjectId: null,
      serverActiveProjectId: projectB.id,
      lastDraftTarget: null,
    });

    expect(fromServerActive.project).toEqual(projectB);
    expect(fromServerActive.directory).toBe(projectB.path);
  });

  it('extracts primary worktree root only when worktrees cover the target directory', () => {
    const trees = [
      { path: '/Users/dev/Code/github/yuri', branch: 'main', name: 'yuri' },
      { path: '/Users/dev/Hermesh/worktrees/s_1', branch: 'feat/nsh-desktop', name: 's_1' },
    ];
    expect(primaryWorktreeRootFrom(trees, '/Users/dev/Hermesh/worktrees/s_1/packages/nsh')).toBe(
      '/Users/dev/Code/github/yuri',
    );
    expect(primaryWorktreeRootFrom(trees, '/unrelated/path')).toBe('');
  });
});

describe('desktopOpenNewSession state alignment with Electron', () => {
  beforeEach(() => {
    storageMap.clear();
    desktopResetForHostSwitch();
  });

  it('inherits the active session directory & source id on Cmd+N even after a prior explicit project draft', () => {
    const worktreeDir = '/Users/dev/Hermesh/worktrees/s_rpmi64k3_demo';
    desktopOpenNewSession(projectA, projectA.path);
    expect(desktopState.draftProject()).toEqual(projectA);

    desktopOpenSession({
      id: 'ses_live_wt',
      title: 'Live worktree session',
      directory: worktreeDir,
      updated: 100,
    });
    expect(desktopState.lastSessionDirectory()).toBe(worktreeDir);

    desktopOpenNewSession();
    expect(desktopState.activeChat()).toBeNull();
    expect(desktopState.newSessionDraftOpen()).toBe(true);
    expect(desktopState.draftProject()).toBeNull();
    expect(desktopState.draftDirectory()).toBe(worktreeDir);
    expect(desktopState.draftDirectoryExplicit()).toBe(true);
    expect(desktopState.draftSourceSessionId()).toBe('ses_live_wt');

    // Repeated Cmd+N while already on Welcome preserves the captured directory/session.
    desktopOpenNewSession();
    expect(desktopState.draftDirectory()).toBe(worktreeDir);
    expect(desktopState.draftDirectoryExplicit()).toBe(true);
    expect(desktopState.draftSourceSessionId()).toBe('ses_live_wt');
  });

  it('does not leak remote session filesystem paths into local draft directory', () => {
    desktopOpenSession({
      kind: 'session',
      id: 'ses_remote_1',
      title: 'Remote session',
      directory: '/remote/only/repo',
      remote: { hubId: 'hub1', hostId: 'host1' },
    });

    desktopOpenNewSession();
    expect(desktopState.draftDirectory()).toBe('');
    expect(desktopState.draftDirectoryExplicit()).toBe(false);
    expect(desktopState.draftSourceSessionId()).toBeNull();
  });

  it('persists and hydrates lastDraftTarget across restarts', async () => {
    desktopSetLastDraftTarget({ projectId: projectB.id, directory: '/projects/beta/wt' });
    desktopResetForHostSwitch();
    expect(desktopState.lastDraftTarget()).toBeNull();

    await hydrateDesktopLayout();
    expect(desktopState.lastDraftTarget()).toEqual({
      projectId: projectB.id,
      directory: '/projects/beta/wt',
    });
  });
});
