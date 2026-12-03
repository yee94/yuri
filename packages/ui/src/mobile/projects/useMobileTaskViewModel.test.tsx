import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import type { Session } from '@/lib/opencode/v2-types';
import type { SessionCheckout } from '@/lib/worktrees/sessionWorktreeMetadata';
import { createSessionOwnershipIndex } from '@/components/session/sidebar/sessionOwnership';
import { useMobileTaskViewModel, type MobileTaskViewModel } from './useMobileTaskViewModel';
import type { MobileProjectsHomeModel } from './useMobileProjectsHomeModel';

const fixtures = vi.hoisted(() => ({
  gitStatus: new Map<string, { isGitRepo: boolean | null; branch: string | null }>(),
  indexedCheckouts: new Map<string, SessionCheckout>(),
  ids: new Set<string>(),
  counts: {},
  projects: [],
  runStarts: new Map<string, number>(),
  ensureStatus: vi.fn(),
}));
vi.mock('@/hooks/useRuntimeAPIs', () => ({ useRuntimeAPIs: () => ({ git: undefined }) }));
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/useGlobalSessionsStore', () => ({
  useGlobalSessionsStore: (selector: (state: typeof fixtures) => unknown) => selector(fixtures),
}));
vi.mock('@/stores/useGitStore', () => ({
  useGitRepoStatusMap: () => fixtures.gitStatus,
  useGitStore: (selector: (state: { ensureStatus: typeof fixtures.ensureStatus }) => unknown) => selector(fixtures),
}));
vi.mock('@/stores/useDirectoryStore', () => ({
  useDirectoryStore: (selector: (state: { homeDirectory: string }) => unknown) => selector({ homeDirectory: '/home/user' }),
}));
vi.mock('@/stores/useProjectsStore', () => ({
  useProjectsStore: (selector: (state: { projects: never[] }) => unknown) => selector(fixtures),
}));
vi.mock('@/stores/useSessionFoldersStore', () => ({
  useSessionFoldersStore: (selector: (state: { sessionOrderByScope: object }) => unknown) => selector({ sessionOrderByScope: {} }),
}));
vi.mock('@/sync/session-ui-store', () => ({
  useSessionUIStore: (selector: (state: { currentSessionId: null }) => unknown) => selector({ currentSessionId: null }),
}));
vi.mock('@/sync/notification-store', () => ({
  useNotificationStore: (selector: (state: { index: { session: { unseenCount: object } } }) => unknown) =>
    selector({ index: { session: { unseenCount: fixtures.counts } } }),
}));
vi.mock('@/queries/sessionIndexPinQueries', () => ({ usePinnedSessionIds: () => fixtures.ids }));
vi.mock('@/queries/sessionIndexSettleQueries', () => ({ useSettledSessionIds: () => fixtures.ids, useTaskIndexMembership: () => null }));
vi.mock('@/components/session/sidebar/hooks/useAlwaysVisibleSessionIds', () => ({ useRunningSessionIds: () => fixtures.ids }));
vi.mock('@/components/session/sidebar/taskRunElapsed', () => ({ useRunStartTimes: () => fixtures.runStarts }));
vi.mock('@/sync/sync-context', () => ({ useSessionIdsWithPendingRequests: () => fixtures.ids }));
vi.mock('./useMobileProjectsHomeModel', () => ({
  findExactWorktreeMatch: () => null,
  formatRelativeShort: () => '',
  getSessionDirectory: (session: { directory?: string }) => session.directory ?? '',
  getSessionTimestamp: (session: Session) => session.time?.updated ?? session.time?.created ?? 0,
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

test('task model distinguishes unknown Git, ready branch and confirmed non-repository without extra requests', () => {
  fixtures.gitStatus = new Map();
  fixtures.ensureStatus.mockClear();
  const session = { id: 'task', title: 'Task', directory: '/home/user/project', time: { created: 1, updated: 1 } } as Session;
  const model: Pick<MobileProjectsHomeModel, 'allSessions' | 'ownership' | 'projectMetaById'> = {
    allSessions: [session],
    ownership: createSessionOwnershipIndex([session], [{ id: 'project', normalizedPath: '/home/user/project' }], new Map(), false),
    projectMetaById: new Map([['project', { id: 'project', path: '/home/user/project', label: 'Project', worktrees: [] }]]),
  };
  const root = createRoot(document.createElement('div'));
  let latest: MobileTaskViewModel | null = null;
  function Harness() {
    latest = useMobileTaskViewModel(model, { enabled: true, status: 'active', settledLimit: 30 });
    return null;
  }
  const read = () => (latest as MobileTaskViewModel | null)?.items[0];
  try {
    act(() => root.render(<Harness />));
    expect(read()).toMatchObject({ branchState: 'loading', branch: undefined, pathLabel: undefined });
    fixtures.gitStatus = new Map([['/home/user/project', { isGitRepo: true, branch: 'main' }]]);
    act(() => root.render(<Harness />));
    expect(read()).toMatchObject({ branch: 'main', branchState: null, pathLabel: undefined });
    fixtures.gitStatus = new Map([['/home/user/project', { isGitRepo: false, branch: null }]]);
    act(() => root.render(<Harness />));
    expect(read()).toMatchObject({ branchState: 'no-git', branch: undefined, pathLabel: '~/project' });
    expect(fixtures.ensureStatus).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});

test('unread only changes task badges and filter membership, preserving activity order', () => {
  fixtures.gitStatus = new Map();
  fixtures.counts = { b: 2 };
  const sessions = ['a', 'b'].map((id) => ({ id, title: id, directory: '/home/user/project', time: { created: 1, updated: 1 } }) as Session);
  const model: Pick<MobileProjectsHomeModel, 'allSessions' | 'ownership' | 'projectMetaById'> = {
    allSessions: sessions,
    ownership: createSessionOwnershipIndex(sessions, [{ id: 'project', normalizedPath: '/home/user/project' }], new Map(), false),
    projectMetaById: new Map([['project', { id: 'project', path: '/home/user/project', label: 'Project', worktrees: [] }]]),
  };
  const root = createRoot(document.createElement('div'));
  let latest: MobileTaskViewModel | null = null;
  function Harness({ status }: { status: 'active' | 'unread' }) {
    const remoteTasks = [
      { id: 'host-a:b', unread: 0, pinned: true },
      { id: 'host-b:b', unread: 1, pinned: false },
      { id: 'host-c:b', unread: 0, pinned: false },
    ].map(({ id, unread, pinned }) => ({
      node: { session: { ...sessions[1], id, time: { created: 2, updated: 2 } }, children: [], worktree: null },
      projectId: id, groupDirectory: '/remote', secondaryMeta: {}, pinned, remoteStatus: { unread, running: false }, content: <span>{id}</span>,
    }));
    latest = useMobileTaskViewModel(model, { enabled: true, status, settledLimit: 30, remoteTasks });
    return null;
  }
  try {
    act(() => root.render(<Harness status="active" />));
    const order = ['host-a:b', 'host-b:b', 'host-c:b', 'a', 'b'];
    const items = () => (latest as MobileTaskViewModel | null)?.items;
    expect(items()?.map((node) => node.id)).toEqual(order);
    act(() => root.render(<Harness status="unread" />));
    expect(items()?.map((node) => node.id)).toEqual(['host-b:b', 'b']);
    expect((latest as MobileTaskViewModel | null)?.total).toBe(2);
    fixtures.counts = {};
    act(() => root.render(<Harness status="unread" />));
    expect(items()?.map((node) => node.id)).toEqual(['host-b:b']);
    act(() => root.render(<Harness status="active" />));
    expect(items()?.map((node) => node.id)).toEqual(order);
  } finally {
    act(() => root.unmount());
    fixtures.counts = {};
  }
});

test('a legacy worktree task uses the indexed checkout and never borrows the root branch', () => {
  const directory = '/external/tree/packages';
  const session = { id: 'external', directory, time: { created: 1, updated: 1 }, metadata: { yuri: { workspaceId: 'project' } } } as Session;
  const model = {
    allSessions: [session],
    ownership: createSessionOwnershipIndex([session], [{ id: 'project', normalizedPath: '/repo' }], new Map(), false),
    projectMetaById: new Map([['project', { id: 'project', path: '/repo', label: 'Project', worktrees: [] }]]),
  };
  fixtures.gitStatus = new Map([['/repo', { branch: 'main', isGitRepo: true }]]);
  const root = createRoot(document.createElement('div'));
  let branch: string | undefined;
  function Harness() {
    branch = useMobileTaskViewModel(model, { enabled: true, status: 'active', settledLimit: 30 })?.items[0]?.branch;
    return null;
  }
  try {
    act(() => root.render(<Harness />));
    expect(branch).toBeUndefined();
    fixtures.indexedCheckouts = new Map([[directory, { path: '/external/tree', linked: true, branch: 'feature/external' }]]);
    act(() => root.render(<Harness />));
    expect(branch).toBe('feature/external');
    fixtures.indexedCheckouts = new Map([[directory, { path: '/external/tree', linked: true, branch: null }]]);
    act(() => root.render(<Harness />));
    expect(branch).toBeUndefined();
  } finally {
    fixtures.indexedCheckouts = new Map();
    act(() => root.unmount());
  }
});
