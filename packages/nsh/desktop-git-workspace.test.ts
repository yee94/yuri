import { describe, expect, test } from 'vitest';
import {
  computeMultiRepoSectionLayouts,
  createInitialMultiRepoAccordionState,
  expandDiscoveredSubRepositories,
  focusMultiRepoSection,
  reconcileInitialMultiRepoExpansion,
  resolveDesktopGitWorkspaceDirectories,
  toggleMultiRepoSection,
  type MultiRepoStatusSummary,
} from './desktop-git-workspace';
import type { ChatTarget, Project, RemoteProjectDraftTarget, Session } from './model';

const multiProject: Project = {
  id: 'ws_demo',
  name: 'Multi Demo',
  path: '/workspace/app-node',
  paths: ['/workspace/app-node', '/workspace/mmbizwxaaiagent', '/workspace/shared-sdk'],
};

const singleProject: Project = {
  id: 'proj_single',
  name: 'Single',
  path: '/workspace/single',
};

const blankProject: Project = {
  id: 'ws_blank',
  name: 'Blank',
  path: '',
  paths: [],
};

const remoteTarget = {
  hubId: 'hub-1',
  hostId: 'host-1',
  instanceId: 'inst-1',
};

describe('resolveDesktopGitWorkspaceDirectories', () => {
  test('resolves all attached directories for a multi-path active chat via session workspaceId metadata', () => {
    const activeChat: ChatTarget = {
      kind: 'session',
      id: 'ses_1',
      title: 'Work',
      directory: '/workspace/mmbizwxaaiagent',
    };
    const sessions: Session[] = [
      {
        id: 'ses_1',
        title: 'Work',
        directory: '/workspace/mmbizwxaaiagent',
        updated: 1,
        metadata: { yuri: { workspaceId: 'ws_demo' } },
      },
    ];
    expect(
      resolveDesktopGitWorkspaceDirectories({
        activeChat,
        draftDirectory: '',
        draftProject: null,
        draftRemoteProject: null,
        activeProjectId: 'proj_single',
        serverActiveProjectId: 'proj_single',
        projects: [singleProject, multiProject],
        sessions,
        fallbackDirectory: activeChat.directory,
      }),
    ).toEqual(['/workspace/app-node', '/workspace/mmbizwxaaiagent', '/workspace/shared-sdk']);
  });

  test('resolves remote multi-path project from activeChat.remoteProject', () => {
    const remoteProject: RemoteProjectDraftTarget = {
      remote: remoteTarget,
      project: multiProject,
      directory: '/workspace/app-node',
      hostLabel: 'Remote',
    };
    const activeChat: ChatTarget = {
      kind: 'session',
      id: 'ses_remote',
      title: 'Remote Work',
      directory: '/workspace/app-node',
      remote: remoteTarget,
      remoteProject,
    };
    expect(
      resolveDesktopGitWorkspaceDirectories({
        activeChat,
        draftDirectory: '',
        draftProject: null,
        draftRemoteProject: null,
        activeProjectId: null,
        serverActiveProjectId: null,
        projects: [],
        sessions: [],
        fallbackDirectory: activeChat.directory,
      }),
    ).toEqual(['/workspace/app-node', '/workspace/mmbizwxaaiagent', '/workspace/shared-sdk']);
  });

  test('resolves multi-path draft project and remote draft project when no chat is active', () => {
    expect(
      resolveDesktopGitWorkspaceDirectories({
        activeChat: null,
        draftDirectory: '/workspace/app-node',
        draftProject: multiProject,
        draftRemoteProject: null,
        activeProjectId: null,
        serverActiveProjectId: null,
        projects: [singleProject, multiProject],
        sessions: [],
        fallbackDirectory: '/workspace/app-node',
      }),
    ).toEqual(['/workspace/app-node', '/workspace/mmbizwxaaiagent', '/workspace/shared-sdk']);

    expect(
      resolveDesktopGitWorkspaceDirectories({
        activeChat: null,
        draftDirectory: '/workspace/app-node',
        draftProject: null,
        draftRemoteProject: {
          remote: remoteTarget,
          project: multiProject,
          directory: '/workspace/app-node',
          hostLabel: 'Remote',
        },
        activeProjectId: null,
        serverActiveProjectId: null,
        projects: [],
        sessions: [],
        fallbackDirectory: '/workspace/app-node',
      }),
    ).toEqual(['/workspace/app-node', '/workspace/mmbizwxaaiagent', '/workspace/shared-sdk']);
  });

  test('preserves worktree directory for a single-path project', () => {
    const activeChat: ChatTarget = {
      kind: 'session',
      id: 'ses_wt',
      title: 'Worktree',
      directory: '/workspace/single-wt-feature',
    };
    expect(
      resolveDesktopGitWorkspaceDirectories({
        activeChat,
        draftDirectory: '',
        draftProject: null,
        draftRemoteProject: null,
        activeProjectId: 'proj_single',
        serverActiveProjectId: 'proj_single',
        projects: [singleProject],
        sessions: [],
        fallbackDirectory: activeChat.directory,
      }),
    ).toEqual(['/workspace/single-wt-feature']);
  });

  test('keeps assistant chat and explicit directory-only draft scoped to a single directory', () => {
    expect(
      resolveDesktopGitWorkspaceDirectories({
        activeChat: { kind: 'assistant', id: 'bot_1', title: 'Bot', directory: '/assistant/dir' },
        draftDirectory: '',
        draftProject: multiProject,
        draftRemoteProject: null,
        activeProjectId: multiProject.id,
        serverActiveProjectId: multiProject.id,
        projects: [multiProject],
        sessions: [],
        fallbackDirectory: '/assistant/dir',
      }),
    ).toEqual(['/assistant/dir']);

    expect(
      resolveDesktopGitWorkspaceDirectories({
        activeChat: null,
        draftDirectory: '/custom/dir',
        draftProject: null,
        draftRemoteProject: null,
        activeProjectId: multiProject.id,
        serverActiveProjectId: multiProject.id,
        projects: [multiProject],
        sessions: [],
        fallbackDirectory: '/custom/dir',
      }),
    ).toEqual(['/custom/dir']);
  });

  test('returns empty list for a blank 0-path workspace with no directory', () => {
    expect(
      resolveDesktopGitWorkspaceDirectories({
        activeChat: null,
        draftDirectory: '',
        draftProject: blankProject,
        draftRemoteProject: null,
        activeProjectId: blankProject.id,
        serverActiveProjectId: null,
        projects: [blankProject],
        sessions: [],
        fallbackDirectory: '',
      }),
    ).toEqual([]);
  });
});

describe('multi-repo collapsible accordion state and layout', () => {
  const dirs = ['/repo/a', '/repo/b', '/repo/c'];

  test('starts with primary repo expanded and shifts to first dirty repo before user interaction', () => {
    const initial = createInitialMultiRepoAccordionState(dirs, '/repo/a');
    expect([...initial.expanded]).toEqual(['/repo/a']);
    expect(initial.focusedRepo).toBe('/repo/a');

    const statuses = new Map<string, MultiRepoStatusSummary>([
      ['/repo/a', { loaded: true, hasChanges: false, isGitRepository: true }],
      ['/repo/b', { loaded: true, hasChanges: true, isGitRepository: true }],
      ['/repo/c', { loaded: true, hasChanges: true, isGitRepository: true }],
    ]);
    const reconciled = reconcileInitialMultiRepoExpansion(initial, dirs, statuses);
    expect([...reconciled.expanded]).toEqual(['/repo/b']);
    expect(reconciled.focusedRepo).toBe('/repo/b');
    expect(reconciled.userTouched).toBe(false);

    // Once user manually toggles, reconciliation never overrides their selection.
    const manual = toggleMultiRepoSection(reconciled, dirs, '/repo/a', statuses);
    expect(manual.userTouched).toBe(true);
    expect([...manual.expanded]).toEqual(['/repo/b', '/repo/a']);
    const afterManual = reconcileInitialMultiRepoExpansion(manual, dirs, statuses);
    expect(afterManual).toBe(manual);
  });

  test('supports independent folding of multiple repos with fixed collapsed headers and focused commit dock', () => {
    const statuses = new Map<string, MultiRepoStatusSummary>([
      ['/repo/a', { loaded: true, hasChanges: true, isGitRepository: true }],
      ['/repo/b', { loaded: true, hasChanges: true, isGitRepository: true }],
      ['/repo/c', { loaded: true, hasChanges: false, isGitRepository: true }],
    ]);

    // Initially only A is expanded -> full commit card, B & C fixed collapsed headers.
    let state = createInitialMultiRepoAccordionState(dirs, '/repo/a');
    let layouts = computeMultiRepoSectionLayouts(dirs, state, statuses);
    expect(layouts.get('/repo/a')).toEqual({
      expanded: true,
      fillsRemainingSpace: true,
      flexWeight: 1,
      compactEmpty: false,
      commitCollapsed: false,
    });
    expect(layouts.get('/repo/b')?.expanded).toBe(false);
    expect(layouts.get('/repo/b')?.fillsRemainingSpace).toBe(false);
    expect(layouts.get('/repo/b')?.flexWeight).toBe(0);
    expect(layouts.get('/repo/c')?.expanded).toBe(false);

    // Expand B independently -> A and B both stay expanded; B is focused so A collapses its commit dock.
    state = toggleMultiRepoSection(state, dirs, '/repo/b', statuses);
    expect([...state.expanded]).toEqual(['/repo/a', '/repo/b']);
    layouts = computeMultiRepoSectionLayouts(dirs, state, statuses);
    expect(layouts.get('/repo/a')).toEqual({
      expanded: true,
      fillsRemainingSpace: true,
      flexWeight: 1,
      compactEmpty: false,
      commitCollapsed: true,
    });
    expect(layouts.get('/repo/b')).toEqual({
      expanded: true,
      fillsRemainingSpace: true,
      flexWeight: 1.5,
      compactEmpty: false,
      commitCollapsed: false,
    });

    // Clicking A's collapsed commit bar focuses A and collapses B's commit dock.
    state = focusMultiRepoSection(state, '/repo/a');
    layouts = computeMultiRepoSectionLayouts(dirs, state, statuses);
    expect(layouts.get('/repo/a')?.commitCollapsed).toBe(false);
    expect(layouts.get('/repo/b')?.commitCollapsed).toBe(true);

    // Expanding clean repo C alongside dirty A & B renders C as compact empty so it does not steal half the sidebar.
    state = toggleMultiRepoSection(state, dirs, '/repo/c', statuses);
    layouts = computeMultiRepoSectionLayouts(dirs, state, statuses);
    expect(layouts.get('/repo/c')).toEqual({
      expanded: true,
      fillsRemainingSpace: false,
      flexWeight: 0,
      compactEmpty: true,
      commitCollapsed: false,
    });

    // Collapsing A & B leaves clean repo C as the sole expanded repo, so C fills space with its clean illustration.
    state = toggleMultiRepoSection(state, dirs, '/repo/a', statuses);
    state = toggleMultiRepoSection(state, dirs, '/repo/b', statuses);
    layouts = computeMultiRepoSectionLayouts(dirs, state, statuses);
    expect(layouts.get('/repo/c')).toEqual({
      expanded: true,
      fillsRemainingSpace: true,
      flexWeight: 1,
      compactEmpty: false,
      commitCollapsed: false,
    });

    // Collapsing C leaves all three repos fixed at header height.
    state = toggleMultiRepoSection(state, dirs, '/repo/c', statuses);
    layouts = computeMultiRepoSectionLayouts(dirs, state, statuses);
    for (const dir of dirs) {
      expect(layouts.get(dir)?.expanded).toBe(false);
      expect(layouts.get(dir)?.fillsRemainingSpace).toBe(false);
    }
  });

  test('expandDiscoveredSubRepositories replaces non-Git parents with depth-1 child repos while preserving Git roots and order', () => {
    expect(
      expandDiscoveredSubRepositories(
        ['/workspace/feature'],
        new Map([['/workspace/feature', ['/workspace/feature/repo-a', '/workspace/feature/repo-b']]]),
      ),
    ).toEqual(['/workspace/feature/repo-a', '/workspace/feature/repo-b']);

    // Multi-path workspace mixes a non-Git parent and a direct Git repo; deduplicates overlaps.
    expect(
      expandDiscoveredSubRepositories(
        ['/workspace/feature/', '/workspace/standalone', '/workspace/feature/repo-a'],
        new Map([['/workspace/feature', ['/workspace/feature/repo-a/', '/workspace/feature/repo-b']]]),
      ),
    ).toEqual(['/workspace/feature/repo-a', '/workspace/feature/repo-b', '/workspace/standalone']);

    // Plain Git directory with no sub-repos stays unchanged.
    expect(expandDiscoveredSubRepositories(['/workspace/standalone'], new Map())).toEqual(['/workspace/standalone']);
  });
});
