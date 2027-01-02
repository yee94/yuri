import { describe, expect, test } from 'bun:test';
import type { Session } from '@/lib/opencode/v2-types';

import { createSessionOwnershipIndex } from './sessionOwnership';

describe('createSessionOwnershipIndex', () => {
  test('resolves same-checkout forks from their source without overriding moves or explicit ownership', () => {
    const fork = (id: string, sessionID: string, directory = '/wt') => ({ id, directory, fork: { sessionID } });
    const sessions = [
      fork('nested', 'child'), fork('child', 'source'), fork('moved', 'source', '/other'),
      { ...fork('assigned', 'source'), metadata: { yuri: { workspaceId: 'b' } } },
      fork('cycle', 'cycle'), fork('unknown', 'missing'), fork('elsewhere', 'source', '/wt2'),
      { ...fork('unrelated', 'source'), projectID: 'different' },
      { id: 'source', directory: '/wt', projectID: 'repo', metadata: { yuri: { workspaceId: 'a' } } },
    ];
    const result = createSessionOwnershipIndex(sessions, [
      { id: 'a', normalizedPath: '/repo' }, { id: 'b', normalizedPath: '/other' },
    ], new Map(), false);
    expect(result.sessionsByProject.get('a')?.map(s => s.id)).toEqual(['nested', 'child', 'source']);
    expect(result.sessionsByProject.get('b')?.map(s => s.id)).toEqual(['moved', 'assigned']);
    expect(result.bySessionId.get('nested')).toMatchObject({ scopeDirectory: '/wt', kind: 'worktree' });
    expect(result.bySessionId.size).toBe(5);
  });

  test('assigns sessions to the deepest project and registered worktree', () => {
    const sessions = [
      { id: 'nested', directory: '/projects/app/packages/admin/src' },
      { id: 'external-worktree', directory: '/worktrees/app-feature/src' },
      { id: 'worktree-fallback', project: { worktree: '/worktrees/app-feature/src' } },
      { id: 'directory-wins', directory: '/projects/app/packages/admin', project: { worktree: '/projects/app' } },
      { id: 'windows', directory: 'c:\\Projects\\App\\src' },
      { id: 'unassigned', directory: '/elsewhere' },
    ] as unknown as Session[];
    const projects = [
      { id: 'app', normalizedPath: '/projects/app' },
      { id: 'admin', normalizedPath: '/projects/app/packages/admin' },
      { id: 'windows-app', normalizedPath: 'C:/Projects/App' },
    ];
    const worktrees = new Map([
      ['/projects/app', [{ path: '/worktrees/app-feature' }]],
    ]);

    const ownership = createSessionOwnershipIndex(sessions, projects, worktrees, false);

    expect(ownership.bySessionId.get('nested')?.projectId).toBe('admin');
    expect(ownership.bySessionId.get('external-worktree')).toEqual({
      projectId: 'app',
      projectRoot: '/projects/app',
      scopeDirectory: '/worktrees/app-feature',
      kind: 'worktree',
    });
    expect(ownership.bySessionId.get('worktree-fallback')?.scopeDirectory).toBe('/worktrees/app-feature');
    expect(ownership.bySessionId.get('directory-wins')?.projectId).toBe('admin');
    expect(ownership.bySessionId.get('windows')?.projectId).toBe('windows-app');
    expect(ownership.bySessionId.has('unassigned')).toBe(false);
    expect(ownership.sessionsByProject.get('admin')?.map((session) => session.id)).toEqual([
      'nested',
      'directory-wins',
    ]);
    expect(ownership.sessionsByScope.get('/worktrees/app-feature')).toEqual(new Set([
      'external-worktree',
      'worktree-fallback',
    ]));
  });

  test('gives an exact project precedence over a colliding worktree', () => {
    const ownership = createSessionOwnershipIndex(
      [{ id: 'nested', directory: '/projects/app/packages/admin/src' } as Session],
      [
        { id: 'app', normalizedPath: '/projects/app' },
        { id: 'admin', normalizedPath: '/projects/app/packages/admin' },
      ],
      new Map([['/projects/app', [{ path: '/projects/app/packages/admin' }]]]),
      false,
    );

    expect(ownership.bySessionId.get('nested')?.projectId).toBe('admin');
    expect(ownership.bySessionId.get('nested')?.kind).toBe('project');
  });

  test('indexes archived sessions separately', () => {
    const ownership = createSessionOwnershipIndex(
      [],
      [{ id: 'app', normalizedPath: '/projects/app' }],
      new Map([['/projects/app', [{ path: '/worktrees/app-feature' }]]]),
      false,
      [
        { id: 'archived-child', directory: '/worktrees/app-feature/src', time: { archived: 1 } },
        { id: 'archived-fallback', project: { worktree: '/worktrees/app-feature' }, time: { archived: 1 } },
      ] as unknown as Session[],
    );

    expect(ownership.archivedSessionsByProject.get('app')?.map((session) => session.id)).toEqual([
      'archived-child',
      'archived-fallback',
    ]);
  });

  test('requires exact workspace directories in VS Code', () => {
    const ownership = createSessionOwnershipIndex(
      [
        { id: 'workspace', directory: '/projects/app' },
        { id: 'nested', directory: '/projects/app/packages/ui' },
      ] as Session[],
      [{ id: 'app', normalizedPath: '/projects/app' }],
      new Map(),
      true,
    );

    expect(ownership.bySessionId.get('workspace')?.projectId).toBe('app');
    expect(ownership.bySessionId.has('nested')).toBe(false);
  });

  test('supports a Windows drive root project', () => {
    const ownership = createSessionOwnershipIndex(
      [{ id: 'windows-root', directory: 'c:\\Users\\name\\project' } as Session],
      [{ id: 'drive', normalizedPath: 'C:/' }],
      new Map(),
      false,
    );

    expect(ownership.bySessionId.get('windows-root')?.projectId).toBe('drive');
  });

  test('resolves report-sized data once instead of once per project consumer', () => {
    const projects = Array.from({ length: 15 }, (_, index) => ({
      id: `project-${index}`,
      normalizedPath: `/projects/${index}`,
    }));
    const worktrees = new Map(projects.map((project, projectIndex) => [
      project.normalizedPath,
      Array.from({ length: projectIndex < 7 ? 5 : 4 }, (_, index) => ({
        path: `/worktrees/${projectIndex}/${index}`,
      })),
    ]));
    const sessions = Array.from({ length: 14_561 }, (_, index) => ({
      id: `session-${index}`,
      directory: `/worktrees/${index % 15}/${index % 4}/session/${index}`,
    })) as unknown as Session[];

    const ownership = createSessionOwnershipIndex(sessions, projects, worktrees, false);

    expect(ownership.bySessionId.size).toBe(14_561);
    expect(ownership.directoryResolutions).toBeLessThan(14_561 * 2);
    expect([...ownership.sessionsByProject.values()].reduce((total, bucket) => total + bucket.length, 0)).toBe(14_561);
  });

  test('binds monorepo subdirectory worktree sessions via durable metadata without auto-discovered worktrees', () => {
    const sessions = [
      {
        id: 'sub-wt-session',
        directory: '/worktrees/feat-a/packages/web',
        metadata: {
          yuri: {
            worktree: {
              projectId: 'web-sub',
              projectDirectory: '/monorepo/packages/web',
              worktreeRoot: '/worktrees/feat-a',
              path: '/worktrees/feat-a/packages/web',
              branch: 'feat/a',
              name: 'feat-a',
              relativePath: 'packages/web',
            },
          },
        },
      },
      {
        id: 'api-wt-session',
        directory: '/worktrees/feat-b/packages/api',
        metadata: {
          yuri: {
            worktree: {
              projectDirectory: '/monorepo/packages/api',
              worktreeRoot: '/worktrees/feat-b',
              path: '/worktrees/feat-b/packages/api',
              branch: 'feat/b',
              name: 'feat-b',
            },
          },
        },
      },
    ] as unknown as Session[];

    const projects = [
      { id: 'web-sub', normalizedPath: '/monorepo/packages/web' },
      { id: 'api-sub', normalizedPath: '/monorepo/packages/api' },
    ];

    const ownership = createSessionOwnershipIndex(sessions, projects, new Map(), false);

    expect(ownership.bySessionId.get('sub-wt-session')).toEqual({
      projectId: 'web-sub',
      projectRoot: '/monorepo/packages/web',
      scopeDirectory: '/worktrees/feat-a/packages/web',
      kind: 'worktree',
    });
    expect(ownership.bySessionId.get('api-wt-session')).toEqual({
      projectId: 'api-sub',
      projectRoot: '/monorepo/packages/api',
      scopeDirectory: '/worktrees/feat-b/packages/api',
      kind: 'worktree',
    });
    expect(ownership.sessionsByProject.get('web-sub')?.map((s) => s.id)).toEqual(['sub-wt-session']);
    expect(ownership.sessionsByProject.get('api-sub')?.map((s) => s.id)).toEqual(['api-wt-session']);
  });

  test('binds a single-path session moved into an OpenCode worktree via its OpenCode project', () => {
    const sessions = [
      { id: 'root', projectID: 'oc_tap', directory: '/code/taptable' },
      { id: 'moved', projectID: 'oc_tap', directory: '/data/opencode/worktree/c70cef/solid2-ui-sdk' },
      { id: 'unknown-project', projectID: 'oc_other', directory: '/scratch/x' },
      { id: 'no-project', directory: '/scratch/y' },
    ] as unknown as Session[];
    const archived = [
      { id: 'archived-moved', projectID: 'oc_tap', directory: '/data/opencode/worktree/c70cef/solid2-ui-sdk', time: { archived: 1 } },
    ] as unknown as Session[];
    const projects = [{ id: 'taptable', normalizedPath: '/code/taptable' }];

    const unresolved = createSessionOwnershipIndex(sessions, projects, new Map(), false, archived);
    expect(unresolved.bySessionId.has('moved')).toBe(false);
    expect(unresolved.unresolvedOpenCodeProjectIds).toEqual(['oc_other', 'oc_tap']);

    const roots = new Map([['oc_tap', '/code/taptable'], ['oc_other', '/code/elsewhere']]);
    const ownership = createSessionOwnershipIndex(sessions, projects, new Map(), false, archived, roots);

    expect(ownership.bySessionId.get('moved')).toEqual({
      projectId: 'taptable',
      projectRoot: '/code/taptable',
      scopeDirectory: '/data/opencode/worktree/c70cef/solid2-ui-sdk',
      kind: 'worktree',
    });
    expect(ownership.sessionsByProject.get('taptable')?.map((s) => s.id)).toEqual(['root', 'moved']);
    expect(ownership.archivedSessionsByProject.get('taptable')?.map((s) => s.id)).toEqual(['archived-moved']);
    expect(ownership.bySessionId.has('unknown-project')).toBe(false);
    expect(ownership.bySessionId.has('no-project')).toBe(false);
    expect(ownership.unresolvedOpenCodeProjectIds).toEqual(unresolved.unresolvedOpenCodeProjectIds);
    expect(createSessionOwnershipIndex(sessions, projects, new Map(), true, archived, roots).bySessionId.has('moved')).toBe(false);
  });

  test('binds OpenCode-project sessions to multi-path members and monorepo subdirectory projects', () => {
    const sessions = [
      { id: 'member', projectID: 'oc_api', directory: '/wt/api-feature' },
      { id: 'sub-web', projectID: 'oc_mono', directory: '/wt/mono-feature/packages/web/src' },
      { id: 'sub-root', projectID: 'oc_mono', directory: '/wt/mono-feature' },
    ] as unknown as Session[];
    const projects = [
      { id: 'ws_combo', normalizedPath: '/code/app', paths: ['/code/app', '/code/api'] },
      { id: 'web', normalizedPath: '/code/mono/packages/web' },
      { id: 'mono', normalizedPath: '/code/mono' },
    ];
    const roots = new Map([['oc_api', '/code/api'], ['oc_mono', '/code/mono']]);
    const ownership = createSessionOwnershipIndex(sessions, projects, new Map(), false, [], roots);

    expect(ownership.bySessionId.get('member')).toMatchObject({ projectId: 'ws_combo', scopeDirectory: '/wt/api-feature', kind: 'worktree' });
    expect(ownership.bySessionId.get('sub-web')).toMatchObject({ projectId: 'web', scopeDirectory: '/wt/mono-feature/packages/web/src' });
    expect(ownership.bySessionId.get('sub-root')?.projectId).toBe('mono');
  });

  test('records the owning project for single-path sessions via metadata.yuri.workspaceId', () => {
    const sessions = [
      { id: 'moved', directory: '/anywhere/else', metadata: { yuri: { workspaceId: 'path_tap' } } },
    ] as unknown as Session[];
    const ownership = createSessionOwnershipIndex(sessions, [{ id: 'path_tap', normalizedPath: '/code/taptable' }], new Map(), false);
    expect(ownership.bySessionId.get('moved')).toMatchObject({ projectId: 'path_tap', kind: 'worktree' });
    expect(ownership.unresolvedOpenCodeProjectIds).toEqual([]);
  });

  test('re-homes a tagged session moved into another registered project directory', () => {
    const sessions = [
      { id: 'moved', directory: '/code/flclash', metadata: { yuri: { workspaceId: 'path_yuri' } } },
      { id: 'moved-sub', directory: '/code/flclash/src', metadata: { yuri: { workspaceId: 'ws_combo' } } },
      { id: 'sandbox', directory: '/tmp/sandbox', metadata: { yuri: { workspaceId: 'path_yuri' } } },
      { id: 'nested', directory: '/code/yuri/packages/ui', metadata: { yuri: { workspaceId: 'path_yuri' } } },
      {
        id: 'worktree-moved',
        directory: '/code/flclash',
        metadata: { yuri: { worktree: { projectId: 'path_yuri', projectDirectory: '/code/yuri', path: '/wt/yuri-a' } } },
      },
    ] as unknown as Session[];
    const projects = [
      { id: 'path_yuri', normalizedPath: '/code/yuri' },
      { id: 'path_ui', normalizedPath: '/code/yuri/packages/ui' },
      { id: 'path_flclash', normalizedPath: '/code/flclash' },
      { id: 'ws_combo', normalizedPath: '/code/yuri', paths: ['/code/yuri', '/code/agent-tracker'] },
    ];
    const ownership = createSessionOwnershipIndex(sessions, projects, new Map(), false);

    expect(ownership.bySessionId.get('moved')).toMatchObject({ projectId: 'path_flclash', kind: 'project' });
    expect(ownership.bySessionId.get('moved-sub')?.projectId).toBe('path_flclash');
    expect(ownership.bySessionId.get('worktree-moved')?.projectId).toBe('path_flclash');
    expect(ownership.bySessionId.get('sandbox')).toMatchObject({ projectId: 'path_yuri', kind: 'worktree' });
    expect(ownership.bySessionId.get('nested')?.projectId).toBe('path_yuri');
  });

  test('binds explicit metadata.yuri.workspaceId sessions to multi-path workspaces without stealing legacy single-path sessions', () => {
    const sessions = [
      {
        id: 'multi-ws-session',
        directory: '/code/yuri',
        metadata: { yuri: { workspaceId: 'ws_combo' } },
      },
      {
        id: 'legacy-yuri-session',
        directory: '/code/yuri',
      },
      {
        id: 'fallback-extra-session',
        directory: '/code/agent-tracker',
      },
    ] as unknown as Session[];

    const projects = [
      { id: 'path_yuri', normalizedPath: '/code/yuri' },
      { id: 'ws_combo', normalizedPath: '/code/yuri', paths: ['/code/yuri', '/code/agent-tracker'] },
    ];

    const ownership = createSessionOwnershipIndex(sessions, projects, new Map(), false);

    expect(ownership.bySessionId.get('multi-ws-session')?.projectId).toBe('ws_combo');
    expect(ownership.bySessionId.get('legacy-yuri-session')?.projectId).toBe('path_yuri');
    expect(ownership.bySessionId.get('fallback-extra-session')?.projectId).toBe('ws_combo');
    expect(ownership.sessionsByProject.get('ws_combo')?.map((s) => s.id)).toEqual([
      'multi-ws-session',
      'fallback-extra-session',
    ]);
    expect(ownership.sessionsByProject.get('path_yuri')?.map((s) => s.id)).toEqual(['legacy-yuri-session']);
  });
});
