import { describe, expect, it } from 'vitest';
import {
  redactDesktopHostLabel,
  resolveDesktopHostLabel,
  resolveDesktopSessionHoverModel,
} from './desktop-session-hover-core';
import type { DesktopCatalogModel } from './desktop-model-catalog';
import type { Project } from './model';

const catalog: DesktopCatalogModel[] = [
  { providerID: 'magpie-agy-tui', id: 'gemini-4-neon', name: 'Gemini 4 Neon', variants: ['high'] },
  { providerID: 'provider', id: 'model', name: 'Model display name', variants: [] },
];

describe('desktop-session-hover-core', () => {
  it('resolves full local session hover details including worktree branch, path, host, and directory-scoped model', () => {
    const projects: Project[] = [
      { id: 'proj_yuri', name: 'Yuri Workspace', path: '/repo/yuri' },
      { id: 'proj_other', name: 'other', path: '/repo/other', label: 'other' },
    ];

    const model = resolveDesktopSessionHoverModel({
      sessionId: 'ses_1',
      title: 'Session 自动滚动',
      time: '18 分钟前',
      directory: '/repo/yuri',
      projectId: 'proj_yuri',
      liveWorkspaceId: 'proj_other',
      projects,
      worktree: {
        branch: 'feat/old',
        name: 's_rpmi64k3',
        path: '/Users/dev/worktrees/s_rpmi64k3',
      },
      branch: 'main',
      currentBranch: 'feat/nsh-desktop',
      model: { providerID: 'magpie-agy-tui', id: 'gemini-4-neon' },
      directoryCatalog: catalog,
      connection: { id: 'local', label: 'This Computer', url: 'http://127.0.0.1:3456', transport: 'direct' },
      localHostLabel: 'Local',
      detachedHeadLabel: 'Detached HEAD',
    });

    expect(model.title).toBe('Session 自动滚动');
    expect(model.time).toBe('18 分钟前');
    expect(model.project?.id).toBe('proj_yuri');
    expect(model.projectLabel).toBe('Yuri Workspace');
    expect(model.isMultiPathWorkspace).toBe(false);
    expect(model.branchDisplay).toBe('feat/nsh-desktop');
    expect(model.pathLines).toEqual(['/Users/dev/worktrees/s_rpmi64k3']);
    expect(model.hostLabel).toBe('Local');
    expect(model.model).toEqual({
      providerID: 'magpie-agy-tui',
      id: 'gemini-4-neon',
      label: 'Gemini 4 Neon',
    });
  });

  it('never borrows another directory model catalog when directoryCatalog is absent', () => {
    const withoutCatalog = resolveDesktopSessionHoverModel({
      sessionId: 'ses_2',
      title: 'Other project',
      time: '1h',
      directory: '/other',
      model: { providerID: 'provider', id: 'model' },
      directoryCatalog: undefined,
      localHostLabel: 'Local',
      detachedHeadLabel: 'Detached HEAD',
    });

    expect(withoutCatalog.model?.label).not.toBe('Model display name');
    expect(withoutCatalog.model?.id).toBe('model');
  });

  it('handles detached HEAD from cached git branch or indexed checkout without falling back to repo branch', () => {
    const detachedFromGit = resolveDesktopSessionHoverModel({
      sessionId: 'ses_head',
      title: 'Detached worktree',
      time: '2h',
      directory: '/repo',
      branch: 'main',
      worktree: { branch: 'feat/saved', name: 'wt', path: '/repo/.wt/wt' },
      currentBranch: 'HEAD',
      localHostLabel: 'Local',
      detachedHeadLabel: 'Detached HEAD',
    });
    expect(detachedFromGit.branchDisplay).toBe('Detached HEAD');

    const detachedFromCheckout = resolveDesktopSessionHoverModel({
      sessionId: 'ses_checkout',
      title: 'Detached checkout',
      time: '2h',
      directory: '/repo/.wt/wt',
      checkout: { branch: null, worktreeName: 'wt', isLinkedWorktree: true },
      currentBranch: 'ignored-branch',
      localHostLabel: 'Local',
      detachedHeadLabel: 'Detached HEAD',
    });
    expect(detachedFromCheckout.branchDisplay).toBe('Detached HEAD');
    expect(detachedFromCheckout.pathLines).toEqual(['/repo/.wt/wt']);
  });

  it('resolves multi-path workspace with all attached paths plus distinct checkout path', () => {
    const projects: Project[] = [
      {
        id: 'ws_multi',
        name: 'Multi project',
        label: 'Multi project',
        path: '/repo',
        paths: ['/repo', '/repo/packages/web', '/unregistered'],
      },
      { id: 'web', name: 'web', path: '/repo/packages/web' },
    ];

    const insideWorkspace = resolveDesktopSessionHoverModel({
      sessionId: 'ses_ws_1',
      title: 'Workspace session',
      time: '5m',
      directory: '/repo/packages/web',
      projectId: 'web',
      liveWorkspaceId: 'ws_multi',
      projects,
      localHostLabel: 'Local',
      detachedHeadLabel: 'Detached HEAD',
    });

    expect(insideWorkspace.project?.id).toBe('ws_multi');
    expect(insideWorkspace.projectLabel).toBe('Multi project');
    expect(insideWorkspace.isMultiPathWorkspace).toBe(true);
    expect(insideWorkspace.pathLines).toEqual(['/repo', '/repo/packages/web', '/unregistered']);

    const distinctCheckout = resolveDesktopSessionHoverModel({
      sessionId: 'ses_ws_2',
      title: 'Nested checkout',
      time: '5m',
      directory: '/repo/packages/web/src',
      projectId: 'ws_multi',
      projects,
      localHostLabel: 'Local',
      detachedHeadLabel: 'Detached HEAD',
    });
    expect(distinctCheckout.pathLines).toEqual([
      '/repo',
      '/repo/packages/web',
      '/unregistered',
      '/repo/packages/web/src',
    ]);
  });

  it('omits missing host and model metadata and redacts sensitive URLs in host labels', () => {
    const empty = resolveDesktopSessionHoverModel({
      sessionId: 'ses_empty',
      title: 'Minimal',
      time: '',
      projectLabel: 'Project',
      directory: '/repo',
      branch: 'HEAD',
      localHostLabel: 'Local',
      detachedHeadLabel: 'Detached HEAD',
    });

    expect(empty.hostLabel).toBeNull();
    expect(empty.model).toBeNull();
    expect(empty.branchDisplay).toBeNull();

    expect(
      redactDesktopHostLabel('https://user:secret@host.example.com:8443/api?token=abc123&mode=fast'),
    ).toBe('https://host.example.com:8443/api?token=%5BREDACTED%5D&mode=fast');

    expect(
      resolveDesktopHostLabel(
        { id: 'ssh_1', label: 'Build Box', url: 'http://127.0.0.1:4567', transport: 'ssh' },
        'Local',
      ),
    ).toBe('Build Box');
  });

  it('uses remote host label and remote workspace paths without touching local projects', () => {
    const remote = resolveDesktopSessionHoverModel({
      sessionId: 'ses_remote',
      title: 'Remote build',
      time: '3m',
      directory: '/srv/app',
      projectLabel: 'app',
      branch: 'release/1.0',
      model: { providerID: 'openai', id: 'gpt-5.4' },
      remoteHostLabel: 'Mac Studio',
      remoteWorkspacePaths: ['/srv/app', '/srv/shared'],
      localHostLabel: 'Local',
      detachedHeadLabel: 'Detached HEAD',
    });

    expect(remote.hostLabel).toBe('Mac Studio');
    expect(remote.project).toBeUndefined();
    expect(remote.isMultiPathWorkspace).toBe(true);
    expect(remote.pathLines).toEqual(['/srv/app', '/srv/shared']);
    expect(remote.branchDisplay).toBe('release/1.0');
    expect(remote.model).toEqual({ providerID: 'openai', id: 'gpt-5.4', label: 'GPT-5.4' });
  });
});
