import { describe, expect, it } from 'vitest';
import type { RemoteHostStatusDisplay, RemoteSidebarSessionRow } from './desktop-sidebar-remote';
import {
  buildMixedProjectOrderSettingsPatch,
  buildUnifiedSidebarRows,
  compactRemoteHostName,
  estimateUnifiedRowHeight,
  formatWorktreeDirectorySubtitle,
  localSessionEntityKey,
  parseUnifiedDragScope,
  projectUnifiedActiveTasks,
  projectUnifiedPinned,
  projectUnifiedProjects,
  remoteSessionEntityKey,
  remoteSessionLocationIdentity,
  remoteSessionMatchKey,
  resolveUnifiedDragCommit,
  selectLocalDirectoriesToPaginate,
  stabilizeUnifiedSidebarRows,
  unifiedDragRowIdentity,
  unifiedOrderableItems,
  unifiedRowsForDragScope,
  toLocalSessionRecord,
  toRemoteSessionRecord,
  type RemoteProjectSourceInput,
  type RemoteTaskSourceInput,
  type UnifiedSidebarRow,
} from './desktop-sidebar-model';
import { sessionActivityAt, type Project, type Session } from './model';
import { readRemoteSessionPage, remoteProjectEntries, type RemoteProjectEntry } from './projects-remote-catalog';
import {
  buildSessionReorderMutation,
  parseSessionOrderSnapshot,
  resolveAdjacentSessionReorder,
  PINNED_SESSION_ORDER_SCOPE,
  TASK_SESSION_ORDER_SCOPE,
  type SessionOrderSnapshot,
} from './session-order';

const makeLocalProject = (id: string, name: string, pathValue: string, extra: Partial<Project> = {}): Project => ({
  id,
  name,
  label: name,
  path: pathValue,
  ...extra,
});

const makeLocalSession = (id: string, title: string, updated: number, created = updated): Session => ({
  id,
  title,
  directory: '/local/repo',
  updated,
  created,
});

const { entries: sampleRemoteEntries } = remoteProjectEntries({
  supported: true,
  hubId: 'hub-1',
  hosts: [
    {
      id: 'host-ssh',
      name: '构建机 C++ 模块',
      source: 'ssh',
      state: 'connected',
      instanceId: 'inst-ssh',
      scopeGeneration: 'gen-1',
    },
  ],
  projects: [
    {
      id: 'remote-mmbiz',
      hostId: 'host-ssh',
      path: '/data/workspace/mmbiz',
      label: 'mmbiz',
      remoteProjectId: 'p-mmbiz',
      remoteState: 'ok',
      addedAt: 200,
      lastOpenedAt: 500,
    },
    {
      id: 'remote-agent',
      hostId: 'host-ssh',
      path: '/data/workspace/agent',
      label: 'Agent 项目',
      remoteProjectId: 'p-agent',
      remoteState: 'ok',
      addedAt: 400,
      lastOpenedAt: 900,
    },
  ],
});
const [mmbizEntry, agentEntry] = sampleRemoteEntries as [RemoteProjectEntry, RemoteProjectEntry];

const ONLINE_STATUS: RemoteHostStatusDisplay = {
  state: 'connected',
  tone: 'online',
  labelKey: 'remoteProjects.retry',
  online: true,
  unauthorized: false,
  unavailable: false,
  canRetry: false,
};

const remoteRow = (id: string, activity: number, directory: string, extra: Partial<RemoteSidebarSessionRow> = {}): RemoteSidebarSessionRow => ({
  id,
  title: `title-${id}`,
  directory,
  updated: activity,
  activity,
  created: activity,
  workspaceId: null,
  archived: false,
  archivedAt: 0,
  ...extra,
});

const remoteSource = (
  entry: RemoteProjectEntry,
  rows: RemoteSidebarSessionRow[],
  extra: Partial<RemoteProjectSourceInput> = {},
): RemoteProjectSourceInput => ({
  entry,
  label: entry.project.label ?? entry.project.path,
  hostName: '构建机 C++ 模块',
  isSshHost: true,
  online: true,
  loading: false,
  hasMore: false,
  complete: true,
  status: ONLINE_STATUS,
  orderedRows: rows,
  runningSessionIds: new Set(),
  ...extra,
});

const makeRemoteTask = (
  entry: RemoteProjectEntry,
  id: string,
  activity: number,
  options: { pinned?: boolean; archived?: boolean; created?: number } = {},
): RemoteTaskSourceInput => ({
  identity: remoteSessionLocationIdentity(entry, entry.project.path, id),
  hostName: '构建机 C++ 模块',
  projectLabel: entry.project.label ?? entry.project.path,
  entry,
  pinned: options.pinned ?? false,
  session: remoteRow(id, activity, entry.project.path, { archived: options.archived ?? false, created: options.created ?? activity }),
});

const ids = (items: ReadonlyArray<{ origin: { kind: string }; sessionId: string }>) => items.map(item => `${item.origin.kind}:${item.sessionId}`);

describe('desktop-sidebar-model projections (Electron unified interleaving parity)', () => {
  const localA = makeLocalProject('local-yuri', 'yuri', '/Users/dev/yuri', { addedAt: 100, lastOpenedAt: 700 });
  const localB = makeLocalProject('local-alpha', 'alpha', '/Users/dev/alpha', { addedAt: 300, lastOpenedAt: 300 });
  const localGroups = [
    { project: localA, sessions: [], allSessions: [] },
    { project: localB, sessions: [], allSessions: [] },
  ];
  const remoteProjects = sampleRemoteEntries.map(entry => remoteSource(entry, []));

  it('interleaves local and remote projects in hubProjectLayout.order and unified sort modes', () => {
    const label = (list: ReturnType<typeof projectUnifiedProjects>) => list.map(item => `${item.origin.kind}:${item.id}`);

    expect(
      label(
        projectUnifiedProjects({
          localGroups,
          remoteProjects,
          layoutOrder: ['remote-agent', 'local-yuri', 'remote-mmbiz', 'local-alpha'],
          sortOrder: 'manual',
        }),
      ),
    ).toEqual(['remote:remote-agent', 'local:local-yuri', 'remote:remote-mmbiz', 'local:local-alpha']);

    expect(
      label(projectUnifiedProjects({ localGroups, remoteProjects, layoutOrder: ['local-alpha', 'local-yuri'], sortOrder: 'recent' })),
    ).toEqual(['remote:remote-agent', 'local:local-yuri', 'remote:remote-mmbiz', 'local:local-alpha']);

    expect(projectUnifiedProjects({ localGroups, remoteProjects, sortOrder: 'a-z' }).map(item => item.id)).toEqual([
      'remote-agent',
      'local-alpha',
      'remote-mmbiz',
      'local-yuri',
    ]);
  });

  it('keeps ranked layout positions and appends unranked remote projects after ranked ones (never reorders ranked)', () => {
    const result = projectUnifiedProjects({
      localGroups,
      remoteProjects,
      layoutOrder: ['local-alpha', 'remote-mmbiz', 'local-yuri'],
      sortOrder: 'manual',
    });
    expect(result.map(item => item.id)).toEqual(['local-alpha', 'remote-mmbiz', 'local-yuri', 'remote-agent']);
  });

  it('interleaves local and remote active tasks by attention + activity and honors __tasks__ manual order + bump', () => {
    const localNew = makeLocalSession('local-1', 'Local recent', 500);
    const localOld = makeLocalSession('local-2', 'Local older', 100);
    const localPending = makeLocalSession('local-pending', 'Needs approval', 50);
    const remoteMid = makeRemoteTask(agentEntry, 'rem-1', 400);
    const remoteNewest = makeRemoteTask(mmbizEntry, 'rem-2', 800);
    const remotePinned = makeRemoteTask(agentEntry, 'rem-pinned', 999, { pinned: true });
    const remoteArchived = makeRemoteTask(agentEntry, 'rem-archived', 1000, { archived: true });

    const natural = projectUnifiedActiveTasks({
      localActive: [localNew, localOld, localPending],
      remoteTasks: [remoteMid, remoteNewest, remotePinned, remoteArchived],
      pendingRequestSessionIds: new Set(['local-pending']),
      sessionOrder: null,
    });
    expect(ids(natural)).toEqual(['local:local-pending', 'remote:rem-2', 'local:local-1', 'remote:rem-1', 'local:local-2']);

    const snapshot: SessionOrderSnapshot = {
      revision: 3,
      sessionOrderByScope: {
        [TASK_SESSION_ORDER_SCOPE]: [remoteMid.identity, localOld.id, localNew.id, remoteNewest.identity],
      },
      sessionOrderActivityByScope: {
        [TASK_SESSION_ORDER_SCOPE]: {
          [remoteMid.identity]: 400,
          [localOld.id]: 100,
          [localNew.id]: 500,
          [remoteNewest.identity]: 700,
        },
      },
    };
    const ordered = projectUnifiedActiveTasks({
      localActive: [localNew, localOld],
      remoteTasks: [remoteMid, remoteNewest],
      pendingRequestSessionIds: new Set(),
      sessionOrder: snapshot,
    });
    expect(ids(ordered)).toEqual(['remote:rem-2', 'remote:rem-1', 'local:local-2', 'local:local-1']);
  });

  it('interleaves local and remote pinned sessions under __pinned__ manual order and activity fallback', () => {
    const localPin = makeLocalSession('local-pin', 'Local Pin', 300, 200);
    const remotePin = makeRemoteTask(agentEntry, 'rem-pin', 100, { pinned: true, created: 500 });
    const remoteUnpinned = makeRemoteTask(agentEntry, 'rem-idle', 900, { pinned: false });

    expect(
      projectUnifiedPinned({ localPinned: [localPin], remoteTasks: [remotePin, remoteUnpinned], sessionOrder: null }).map(i => i.origin.kind),
    ).toEqual(['local', 'remote']);

    expect(
      projectUnifiedPinned({
        localPinned: [localPin],
        remoteTasks: [remotePin, remoteUnpinned],
        sessionOrder: {
          revision: 1,
          sessionOrderByScope: { [PINNED_SESSION_ORDER_SCOPE]: [remotePin.identity, localPin.id] },
          sessionOrderActivityByScope: {},
        },
      }).map(i => i.origin.kind),
    ).toEqual(['remote', 'local']);
  });

  it('exposes entity keys, compact host names and Hub-scoped identities', () => {
    expect(localSessionEntityKey('s1')).toBe('local:s1');
    expect(remoteSessionEntityKey('id-1')).toBe('remote:id-1');
    expect(compactRemoteHostName('alice@buildbox.example.com', true)).toBe('buildbox.example.com');
    expect(compactRemoteHostName('构建机 C++ 模块', true)).toBe('构建机 C++ 模块');
    expect(compactRemoteHostName('alice@buildbox.example.com', false)).toBe('alice@buildbox.example.com');
    const identity = remoteSessionLocationIdentity(agentEntry, '/data/workspace/agent', 'abc');
    expect(identity).toContain('hub-1');
    expect(identity).toContain('abc');
  });
});

describe('buildMixedProjectOrderSettingsPatch', () => {
  const settings = {
    activeProjectId: 'local-1',
    projects: [
      { id: 'local-1', path: '/a' },
      { id: 'local-2', path: '/b' },
    ],
    hubProjectLayout: {
      hubId: 'hub-1',
      order: ['local-1', 'local-2', 'remote-1', 'hidden-remote'],
      collapsed: { 'remote-1': true },
    },
  };

  it('preserves mixed local + remote hubProjectLayout order, collapsed and hidden ids', () => {
    const patch = buildMixedProjectOrderSettingsPatch({
      settings,
      nextVisibleIds: ['local-1', 'remote-1', 'local-2'],
      activeProjectId: 'remote-1',
      overProjectId: 'local-2',
      hubId: 'hub-1',
    });
    expect((patch.projects as Array<{ id: string }>).map(p => p.id)).toEqual(['local-1', 'local-2']);
    expect(patch.hubProjectLayout).toEqual({
      hubId: 'hub-1',
      order: ['local-1', 'remote-1', 'local-2', 'hidden-remote'],
      collapsed: { 'remote-1': true },
    });
  });

  it('heals a stale persisted hubId to the live Hub id so the saved layout is accepted', () => {
    const patch = buildMixedProjectOrderSettingsPatch({
      settings: { ...settings, hubProjectLayout: { ...settings.hubProjectLayout, hubId: 'stale-electron-hub' } },
      nextVisibleIds: ['remote-1', 'local-1', 'local-2'],
      activeProjectId: 'remote-1',
      overProjectId: 'local-1',
      hubId: 'live-hub',
    });
    expect((patch.hubProjectLayout as { hubId: string }).hubId).toBe('live-hub');
  });

  it('falls back to the persisted hubId only when no live Hub id is known', () => {
    const patch = buildMixedProjectOrderSettingsPatch({
      settings,
      nextVisibleIds: ['local-2', 'local-1'],
      activeProjectId: 'local-2',
      overProjectId: 'local-1',
      hubId: null,
    });
    expect((patch.hubProjectLayout as { hubId: string }).hubId).toBe('hub-1');
  });
});

describe('unified rows, structural sharing and drag scopes', () => {
  const projectA = makeLocalProject('proj-a', 'A', '/a');
  const sessionsA = [makeLocalSession('a1', 'A one', 300), makeLocalSession('a2', 'A two', 200), makeLocalSession('a3', 'A three', 100)];
  const remoteRows = [remoteRow('r1', 500, '/data/workspace/agent/wt'), remoteRow('r2', 400, '/data/workspace/agent')];
  const agentSource = remoteSource(agentEntry, remoteRows);
  const pinnedRemoteTask = makeRemoteTask(agentEntry, 'pin-r', 50, { pinned: true });

  const build = (overrides: Partial<Parameters<typeof buildUnifiedSidebarRows>[0]> = {}) => {
    const projects = projectUnifiedProjects({
      localGroups: [{ project: projectA, sessions: sessionsA, allSessions: sessionsA }],
      remoteProjects: [agentSource],
      layoutOrder: ['remote-agent', 'proj-a'],
    });
    const pinned = projectUnifiedPinned({
      localPinned: [sessionsA[0]!],
      remoteTasks: [pinnedRemoteTask],
      sessionOrder: null,
    });
    return buildUnifiedSidebarRows({
      view: 'projects',
      pinnedLabel: 'Pinned',
      searchQuery: '',
      pinned,
      activeTasks: [],
      projects,
      localSessionsByProjectId: new Map([['proj-a', sessionsA]]),
      remoteSourceByProjectId: new Map([['remote-agent', agentSource]]),
      collapsedProjects: new Set(),
      localVisibleLimits: {},
      remoteVisibleLimitFor: () => 5,
      alwaysVisibleLocalIds: null,
      activeRemoteSessionMatchKey: null,
      worktreeBranchForRemote: () => '',
      ...overrides,
    });
  };

  it('builds the flat 6-kind row list with distinct drag scopes and remote keys carrying directory', () => {
    const rows = build();
    expect(rows.map(r => r.kind)).toEqual([
      'section-header',
      'session-row', // pinned local
      'session-row', // pinned remote
      'project-header',
      'session-row',
      'session-row',
      'project-header',
      'session-row',
      'session-row',
      'session-row',
    ]);
    const remoteKey = rows.find(r => r.kind === 'session-row' && r.key.startsWith('remote-ses:'))!.key;
    expect(remoteKey).toBe(`remote-ses:remote-agent:/data/workspace/agent/wt\0r1`);
  });

  it('shows more footer and keeps running / active remote rows visible past the fold', () => {
    const many = Array.from({ length: 8 }, (_, i) => remoteRow(`m${i}`, 1000 - i, '/data/workspace/agent'));
    const source = remoteSource(agentEntry, many, { runningSessionIds: new Set(['m7']), hasMore: false });
    const projects = projectUnifiedProjects({ localGroups: [], remoteProjects: [source] });
    const rows = buildUnifiedSidebarRows({
      view: 'projects',
      pinnedLabel: 'Pinned',
      searchQuery: '',
      pinned: [],
      activeTasks: [],
      projects,
      localSessionsByProjectId: new Map(),
      remoteSourceByProjectId: new Map([['remote-agent', source]]),
      collapsedProjects: new Set(),
      localVisibleLimits: {},
      remoteVisibleLimitFor: () => 5,
      alwaysVisibleLocalIds: null,
      activeRemoteSessionMatchKey: remoteSessionMatchKey(agentEntry.target!, '/data/workspace/agent', 'm6'),
      worktreeBranchForRemote: () => '',
    });
    const sessionIds = rows.filter(r => r.kind === 'session-row').map(r => (r.kind === 'session-row' ? r.item.sessionId : ''));
    expect(sessionIds).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm6', 'm7']);
    const footer = rows.find(r => r.kind === 'project-footer');
    expect(footer).toMatchObject({ mode: 'show-more', remaining: 1 });
  });

  it('collapsed projects emit only the header and offline empty remote projects emit a notice footer', () => {
    const offline = remoteSource(agentEntry, [], { online: false, status: { ...ONLINE_STATUS, online: false, tone: 'offline', canRetry: true } });
    const projects = projectUnifiedProjects({ localGroups: [], remoteProjects: [offline] });
    const base = {
      view: 'projects' as const,
      pinnedLabel: 'Pinned',
      searchQuery: '',
      pinned: [],
      activeTasks: [],
      projects,
      localSessionsByProjectId: new Map(),
      remoteSourceByProjectId: new Map([['remote-agent', offline]]),
      localVisibleLimits: {},
      remoteVisibleLimitFor: () => 5,
      alwaysVisibleLocalIds: null,
      activeRemoteSessionMatchKey: null,
      worktreeBranchForRemote: () => '',
    };
    expect(buildUnifiedSidebarRows({ ...base, collapsedProjects: new Set(['remote-agent']) }).map(r => r.kind)).toEqual(['project-header']);
    expect(buildUnifiedSidebarRows({ ...base, collapsedProjects: new Set() }).map(r => r.kind)).toEqual(['project-header', 'project-footer']);
  });

  it('emits task cards (pinned first) and empty states per view', () => {
    const pinned = projectUnifiedPinned({ localPinned: [sessionsA[0]!], remoteTasks: [], sessionOrder: null });
    const active = projectUnifiedActiveTasks({
      localActive: [sessionsA[1]!],
      remoteTasks: [makeRemoteTask(agentEntry, 'rt', 900)],
      pendingRequestSessionIds: new Set(),
      sessionOrder: null,
    });
    const rows = build({ view: 'tasks', pinned, activeTasks: active });
    expect(rows.map(r => r.key)).toEqual([
      'pin:a1',
      `task:${remoteSessionLocationIdentity(agentEntry, agentEntry.project.path, 'rt')}`,
      'task:a2',
    ]);
    expect(build({ view: 'tasks', pinned: [], activeTasks: [] })).toEqual([{ kind: 'empty-state', key: 'empty-tasks', view: 'tasks' }]);
    expect(build({ projects: [] }).at(-1)).toEqual({ kind: 'empty-state', key: 'empty-projects', view: 'projects' });
  });

  it('structural sharing keeps identical row references across equal rebuilds and swaps only changed rows', () => {
    const first = build();
    const s1 = stabilizeUnifiedSidebarRows([], new Map(), first);
    const s2 = stabilizeUnifiedSidebarRows(s1.rows, s1.byKey, build());
    expect(s2.unchanged).toBe(true);
    expect(s2.rows).toBe(s1.rows);

    const renamed = [sessionsA[0]!, { ...sessionsA[1]!, title: 'renamed' }, sessionsA[2]!];
    const s3 = stabilizeUnifiedSidebarRows(
      s2.rows,
      s2.byKey,
      build({ localSessionsByProjectId: new Map([['proj-a', renamed]]) }),
    );
    expect(s3.unchanged).toBe(false);
    const prevByKey = s2.byKey;
    for (const row of s3.rows) {
      if (row.key === 'ses:a2') expect(row).not.toBe(prevByKey.get(row.key));
      else expect(row).toBe(prevByKey.get(row.key));
    }
  });

  it('estimates row heights for each kind', () => {
    const rows = build();
    const heights = new Set(rows.map(r => estimateUnifiedRowHeight(r)));
    expect(heights.has(22)).toBe(true);
    expect(heights.has(32)).toBe(true);
    expect(estimateUnifiedRowHeight({ kind: 'empty-state', key: 'empty-tasks', view: 'tasks' })).toBe(96);
    const pinnedRows = rows.filter(r => r.kind === 'session-row' && r.dragScope === PINNED_SESSION_ORDER_SCOPE);
    expect(pinnedRows.map(row => estimateUnifiedRowHeight(row))).toEqual([49, 49]);
    const local = rows.find(r => r.kind === 'session-row' && r.dragScope !== PINNED_SESSION_ORDER_SCOPE && r.item.origin.kind === 'local')!;
    expect(estimateUnifiedRowHeight(local)).toBe(35);
    expect(estimateUnifiedRowHeight(local, () => true)).toBe(49);

    const rowsWithRemoteWorktree = build({
      worktreeLabelForRemote: () => 'kf-reports',
    });
    const remoteRow = rowsWithRemoteWorktree.find(
      r => r.kind === 'session-row' && r.depth === 1 && r.item.origin.kind === 'remote',
    )!;
    expect(remoteRow.kind === 'session-row' && remoteRow.item.worktreeLabel).toBe('kf-reports');
    expect(estimateUnifiedRowHeight(remoteRow)).toBe(49);

    const s1 = stabilizeUnifiedSidebarRows([], new Map(), rows);
    const s2 = stabilizeUnifiedSidebarRows(s1.rows, s1.byKey, rowsWithRemoteWorktree);
    expect(s2.unchanged).toBe(false);
  });

  it('shows local show-more footer when server hasMore is true even after all loaded rows are visible', () => {
    const rows = build({
      localVisibleLimits: { 'proj-a': 20 },
      localHasMoreByProjectId: new Map([['proj-a', true]]),
    });
    expect(rows.some(r => r.kind === 'project-footer' && r.key === 'more:proj-a' && r.mode === 'show-more')).toBe(true);
    const exhausted = build({
      localVisibleLimits: { 'proj-a': 20 },
      localHasMoreByProjectId: new Map([['proj-a', false]]),
    });
    expect(exhausted.some(r => r.kind === 'project-footer' && r.key === 'more:proj-a')).toBe(false);
  });

  it('emits show-fewer alongside or instead of show-more for expanded local and remote projects', () => {
    const manyLocal = Array.from({ length: 12 }, (_, i) => makeLocalSession(`l${i}`, `Local ${i}`, 2000 - i));
    const manyRemote = Array.from({ length: 12 }, (_, i) => remoteRow(`r${i}`, 2000 - i, '/data/workspace/agent'));
    const remote = remoteSource(agentEntry, manyRemote);
    const projects = projectUnifiedProjects({
      localGroups: [{ project: projectA, sessions: manyLocal, allSessions: manyLocal }],
      remoteProjects: [remote],
    });
    const baseInput = {
      view: 'projects' as const,
      pinnedLabel: 'Pinned',
      searchQuery: '',
      pinned: [],
      activeTasks: [],
      projects,
      localSessionsByProjectId: new Map([['proj-a', manyLocal]]),
      remoteSourceByProjectId: new Map([['remote-agent', remote]]),
      collapsedProjects: new Set<string>(),
      alwaysVisibleLocalIds: null,
      activeRemoteSessionMatchKey: null,
      worktreeBranchForRemote: () => '',
    };
    const footers = (rows: UnifiedSidebarRow[], projectId: string) =>
      rows.filter(row => row.kind === 'project-footer' && row.projectId === projectId);

    // Default limit (5): only show-more, never show-fewer.
    const initial = buildUnifiedSidebarRows({
      ...baseInput,
      localVisibleLimits: {},
      remoteVisibleLimitFor: () => 5,
    });
    for (const id of ['proj-a', 'remote-agent']) {
      expect(footers(initial, id)).toMatchObject([{ mode: 'show-more', remaining: 7 }]);
    }

    // Partially expanded (limit 8 < 12): both show-more and show-fewer.
    const partial = buildUnifiedSidebarRows({
      ...baseInput,
      localVisibleLimits: { 'proj-a': 8 },
      remoteVisibleLimitFor: () => 8,
    });
    for (const id of ['proj-a', 'remote-agent']) {
      expect(footers(partial, id)).toMatchObject([{ mode: 'show-fewer' }, { mode: 'show-more', remaining: 4 }]);
    }

    // Fully expanded (limit 15 >= 12, no hasMore): only show-fewer.
    const full = buildUnifiedSidebarRows({
      ...baseInput,
      localVisibleLimits: { 'proj-a': 15 },
      remoteVisibleLimitFor: () => 15,
    });
    const localFooters = footers(full, 'proj-a');
    expect(localFooters).toMatchObject([{ key: 'fewer:proj-a', mode: 'show-fewer' }]);
    const localFullFooter = localFooters[0]!;
    expect(estimateUnifiedRowHeight(localFullFooter)).toBe(28);
    expect(footers(full, 'remote-agent')).toMatchObject([{ key: 'remote-fewer:remote-agent', mode: 'show-fewer' }]);

    // Structural sharing swaps the More row reference when its remaining count changes.
    const s1 = stabilizeUnifiedSidebarRows([], new Map(), initial);
    const s2 = stabilizeUnifiedSidebarRows(s1.rows, s1.byKey, partial);
    expect(s2.unchanged).toBe(false);
    expect(s2.byKey.get('more:proj-a')).not.toBe(s1.byKey.get('more:proj-a'));
    expect(s2.byKey.get('remote-more:remote-agent')).not.toBe(s1.byKey.get('remote-more:remote-agent'));

    // Search query hides both show-more and show-fewer.
    const searched = buildUnifiedSidebarRows({
      ...baseInput,
      searchQuery: 'Local',
      localVisibleLimits: { 'proj-a': 15 },
      remoteVisibleLimitFor: () => 15,
    });
    expect(searched.some(r => r.kind === 'project-footer')).toBe(false);
  });

  it('selects local directories to paginate in K-way merge boundary order and skips unnecessary fetches', () => {
    const loaded = [
      makeLocalSession('s1', 'New', 1000),
      makeLocalSession('s2', 'Mid', 800),
      makeLocalSession('s3', 'Old', 400),
    ];
    // Enough loaded sessions and every hasMore directory is already below the 2nd item boundary (800): no fetch needed.
    expect(
      selectLocalDirectoriesToPaginate({
        candidates: [
          { directory: '/wt-a', hasMore: true, loading: false, oldestLoadedAt: 500 },
          { directory: '/wt-b', hasMore: true, loading: false, oldestLoadedAt: 300 },
        ],
        loadedSessions: loaded,
        nextVisibleLimit: 2,
      }),
    ).toEqual([]);

    // Directory /wt-hot still has unpaged sessions newer than the 3rd visible item (400): pick freshest tail first, capped at 2.
    expect(
      selectLocalDirectoriesToPaginate({
        candidates: [
          { directory: '/wt-old', hasMore: true, loading: false, oldestLoadedAt: 450 },
          { directory: '/wt-hot', hasMore: true, loading: false, oldestLoadedAt: 900 },
          { directory: '/wt-mid', hasMore: true, loading: false, oldestLoadedAt: 700 },
          { directory: '/wt-busy', hasMore: true, loading: true, oldestLoadedAt: 950 },
          { directory: '/wt-done', hasMore: false, loading: false, oldestLoadedAt: 990 },
        ],
        loadedSessions: loaded,
        nextVisibleLimit: 3,
        maxDirectories: 2,
      }),
    ).toEqual(['/wt-hot', '/wt-mid']);
  });

  it('formats branchless worktree directory subtitles cleanly', () => {
    expect(
      formatWorktreeDirectorySubtitle('/Users/dev/.local/share/opencode/worktree/f0a194/kf-reports'),
    ).toBe('kf-reports');
    expect(
      formatWorktreeDirectorySubtitle(
        '/Users/dev/.local/share/opencode/worktree/f0a194/kf-reports',
        '/Users/dev/.local/share/opencode/worktree/f0a194/kf-reports/packages/web',
      ),
    ).toBe('kf-reports/packages/web');
    expect(
      formatWorktreeDirectorySubtitle('C:\\worktrees\\exp-1', 'C:\\worktrees\\exp-1\\apps\\api'),
    ).toBe('exp-1/apps/api');
    expect(formatWorktreeDirectorySubtitle('/worktrees/wt', '/worktrees/wt', 'custom-name')).toBe('custom-name');
  });

  describe('drag scopes', () => {
    const tasksView = () => {
      const pinned = projectUnifiedPinned({
        localPinned: [sessionsA[0]!],
        remoteTasks: [makeRemoteTask(agentEntry, 'pin-r', 50, { pinned: true })],
        sessionOrder: null,
      });
      const active = projectUnifiedActiveTasks({
        localActive: [sessionsA[1]!, sessionsA[2]!],
        remoteTasks: [makeRemoteTask(agentEntry, 'rt', 900)],
        pendingRequestSessionIds: new Set(),
        sessionOrder: null,
      });
      return { rows: build({ view: 'tasks', pinned, activeTasks: active }), pinned, active };
    };

    it('parses the five scopes', () => {
      expect(parseUnifiedDragScope('__projects__')).toEqual({ kind: 'projects' });
      expect(parseUnifiedDragScope(PINNED_SESSION_ORDER_SCOPE)).toEqual({ kind: 'pinned' });
      expect(parseUnifiedDragScope(TASK_SESSION_ORDER_SCOPE)).toEqual({ kind: 'tasks' });
      expect(parseUnifiedDragScope('project:proj-a')).toEqual({ kind: 'project', projectId: 'proj-a' });
      expect(parseUnifiedDragScope('remote-project:remote-agent')).toEqual({ kind: 'remote-project', projectId: 'remote-agent' });
      expect(parseUnifiedDragScope('unknown')).toBeNull();
    });

    it('__projects__ resolves project ids across local and remote headers', () => {
      const rows = build();
      const keys = unifiedRowsForDragScope(rows, '__projects__').map(r => r.key);
      expect(keys).toEqual(['proj:remote-agent', 'proj:proj-a']);
      expect(resolveUnifiedDragCommit(rows, '__projects__', 'proj:remote-agent', 'proj:proj-a', keys)).toEqual({
        activeId: 'remote-agent',
        overId: 'proj-a',
        visibleIds: ['remote-agent', 'proj-a'],
      });
    });

    it('project:<id> resolves bare local session ids', () => {
      const rows = build();
      const keys = unifiedRowsForDragScope(rows, 'project:proj-a').map(r => r.key);
      expect(keys).toEqual(['ses:a1', 'ses:a2', 'ses:a3']);
      expect(resolveUnifiedDragCommit(rows, 'project:proj-a', 'ses:a1', 'ses:a3', keys)).toEqual({
        activeId: 'a1',
        overId: 'a3',
        visibleIds: ['a1', 'a2', 'a3'],
      });
    });

    it('remote-project:<id> extracts the bare session id from remote-ses:<project>:<dir>\\0<id> keys', () => {
      const rows = build();
      const keys = unifiedRowsForDragScope(rows, 'remote-project:remote-agent').map(r => r.key);
      expect(keys).toEqual([
        'remote-ses:remote-agent:/data/workspace/agent/wt\0r1',
        'remote-ses:remote-agent:/data/workspace/agent\0r2',
      ]);
      expect(resolveUnifiedDragCommit(rows, 'remote-project:remote-agent', keys[0]!, keys[1]!, keys)).toEqual({
        activeId: 'r1',
        overId: 'r2',
        visibleIds: ['r1', 'r2'],
      });
    });

    it('__pinned__ uses canonical orderId for local and Hub-scoped remote sessions (projects and tasks views)', () => {
      const pinnedRemoteIdentity = remoteSessionLocationIdentity(agentEntry, agentEntry.project.path, 'pin-r');
      for (const rows of [build(), tasksView().rows]) {
        const keys = unifiedRowsForDragScope(rows, PINNED_SESSION_ORDER_SCOPE).map(r => r.key);
        expect(keys.length).toBe(2);
        const resolved = resolveUnifiedDragCommit(rows, PINNED_SESSION_ORDER_SCOPE, keys[0]!, keys[1]!, keys);
        expect(resolved?.visibleIds).toEqual(expect.arrayContaining(['a1', pinnedRemoteIdentity]));
      }
    });

    it('__tasks__ interleaves local and remote orderIds and exposes orderable items', () => {
      const { rows, active } = tasksView();
      const keys = unifiedRowsForDragScope(rows, TASK_SESSION_ORDER_SCOPE).map(r => r.key);
      const resolved = resolveUnifiedDragCommit(rows, TASK_SESSION_ORDER_SCOPE, keys[0]!, keys[2]!, keys);
      const remoteIdentity = remoteSessionLocationIdentity(agentEntry, agentEntry.project.path, 'rt');
      expect(resolved?.visibleIds).toEqual([remoteIdentity, 'a2', 'a3']);
      expect(unifiedOrderableItems(active)).toEqual([
        { id: remoteIdentity, updated: 900 },
        { id: 'a2', updated: 200 },
        { id: 'a3', updated: 100 },
      ]);
    });

    it('moves a task across hosts without promoting remote rows whose metadata was updated', () => {
      const local = makeLocalSession('same-id', 'Local', 600);
      const remote = makeRemoteTask(agentEntry, local.id, 500);
      const history = Array.from({ length: 40 }, (_, index) => makeRemoteTask(agentEntry, `history-${index}`, 400 - index));
      const remoteTasks = [remote, ...history].map(task => ({
        ...task,
        session: readRemoteSessionPage({ data: [{
          id: task.session.id,
          time: { created: task.session.created, updated: 550 },
          metadata: { yuri: { titleRefresh: { activityUpdatedAt: task.session.activity } } },
        }] }, task.session.directory).rows[0]!,
      }));
      const projectTasks = (sessionOrder: SessionOrderSnapshot | null) => projectUnifiedActiveTasks({
        localActive: [local], remoteTasks, pendingRequestSessionIds: new Set(), sessionOrder,
      });
      const visibleOrderIds = (tasks: ReturnType<typeof projectTasks>) => unifiedRowsForDragScope(
        build({ view: 'tasks', pinned: [], activeTasks: tasks }), TASK_SESSION_ORDER_SCOPE,
      ).map(row => unifiedDragRowIdentity(row, TASK_SESSION_ORDER_SCOPE)!);

      let snapshot: SessionOrderSnapshot | null = null;
      for (const [activeId, delta, expectedFirst] of [
        [local.id, 1, remote.identity],
        [remote.identity, 1, local.id],
        [remote.identity, -1, remote.identity],
        [local.id, -1, local.id],
      ] as const) {
        const tasks = projectTasks(snapshot);
        const step = resolveAdjacentSessionReorder(visibleOrderIds(tasks), activeId, delta)!;
        const orderable = unifiedOrderableItems(tasks);
        const mutation = buildSessionReorderMutation({
          ...step,
          snapshot,
          scopeKey: TASK_SESSION_ORDER_SCOPE,
          allScopeIds: orderable.map(item => item.id),
          activityById: Object.fromEntries(orderable.map(item => [item.id, sessionActivityAt(item)])),
        })!;
        snapshot = parseSessionOrderSnapshot(JSON.parse(JSON.stringify(mutation.optimistic)));
        expect(visibleOrderIds(projectTasks(snapshot))).toEqual([
          expectedFirst, expectedFirst === local.id ? remote.identity : local.id, ...history.map(task => task.identity),
        ]);
      }
    });

    it('returns null for unknown keys or scopes and never maps a non-participating row', () => {
      const rows = build();
      expect(resolveUnifiedDragCommit(rows, 'project:proj-a', 'nope', 'ses:a1', ['ses:a1'])).toBeNull();
      expect(resolveUnifiedDragCommit(rows, 'bogus', 'ses:a1', 'ses:a2', [])).toBeNull();
      const header = rows.find(r => r.kind === 'project-header') as UnifiedSidebarRow;
      expect(unifiedDragRowIdentity(header, 'project:proj-a')).toBeNull();
      const local = toLocalSessionRecord(sessionsA[0]!);
      expect(unifiedOrderableItems([local])).toEqual([{ id: 'a1', updated: 300 }]);
    });
  });

  describe('sourceDeviceName projection and single-machine noise suppression', () => {
    it('keeps local single-machine rows unpolluted while preserving explicit or verified remote source names without altering identity', () => {
      const plain = toLocalSessionRecord(makeLocalSession('loc-1', 'Local chat', 1000));
      expect(plain.sourceDeviceName).toBeUndefined();
      expect(plain.entityKey).toBe('local:loc-1');
      expect(plain.orderId).toBe('loc-1');

      const withExplicit = toLocalSessionRecord(
        Object.assign(makeLocalSession('loc-2', 'Swarm chat', 1000), { sourceDeviceName: '  Mac Studio  ' }),
      );
      expect(withExplicit.sourceDeviceName).toBe('Mac Studio');
      expect(withExplicit.entityKey).toBe('local:loc-2');
      expect(withExplicit.orderId).toBe('loc-2');
      expect(withExplicit.origin.kind).toBe('local');

      const remoteRec = toRemoteSessionRecord({
        entry: agentEntry,
        row: remoteRow('r1', 900, '/data/workspace/agent'),
        hostName: 'dev@build-01',
        projectLabel: 'Agent 项目',
        online: true,
      });
      expect(remoteRec.sourceDeviceName).toBe('build-01');
      expect(remoteRec.entityKey).toBe(
        remoteSessionEntityKey(remoteSessionLocationIdentity(agentEntry, '/data/workspace/agent', 'r1')),
      );

      const remoteExplicit = toRemoteSessionRecord({
        entry: agentEntry,
        row: remoteRow('r2', 900, '/data/workspace/agent', { sourceDeviceName: 'GPU Box' }),
        hostName: 'dev@build-01',
        projectLabel: 'Agent 项目',
        online: true,
      });
      expect(remoteExplicit.sourceDeviceName).toBe('GPU Box');
    });

    it('suppresses local device name on single-machine task/pinned lists and shows names when multiple devices are present', () => {
      const localA = Object.assign(makeLocalSession('l1', 'Local 1', 1000), { sourceDeviceName: 'MacBook Pro' });
      const localB = Object.assign(makeLocalSession('l2', 'Local 2', 900), { sourceDeviceName: 'MacBook Pro' });
      const otherDev = Object.assign(makeLocalSession('l3', 'Studio chat', 800), { sourceDeviceName: 'Mac Studio' });

      // Single-machine list -> local device name suppressed (no noise).
      const singleTasks = projectUnifiedActiveTasks({
        localActive: [localA, localB],
        remoteTasks: [],
        pendingRequestSessionIds: new Set(),
        sessionOrder: null,
        sourceDisplayContext: { localDeviceName: 'MacBook Pro' },
      });
      expect(singleTasks.map(item => item.sourceDeviceName)).toEqual([undefined, undefined]);

      // Multi-device Swarm list -> both computers labeled cleanly.
      const multiTasks = projectUnifiedActiveTasks({
        localActive: [localA, otherDev],
        remoteTasks: [],
        pendingRequestSessionIds: new Set(),
        sessionOrder: null,
        sourceDisplayContext: { localDeviceName: 'MacBook Pro' },
      });
      expect(multiTasks.map(item => item.sourceDeviceName)).toEqual(['MacBook Pro', 'Mac Studio']);

      // Mixed local + remote pinned list -> plain local stays clean, remote shows verified host name.
      const mixedPinned = projectUnifiedPinned({
        localPinned: [makeLocalSession('plain-pin', 'Plain local', 1000)],
        remoteTasks: [makeRemoteTask(agentEntry, 'rem-pin', 900, { pinned: true })],
        sessionOrder: null,
      });
      expect(mixedPinned.map(item => item.sourceDeviceName)).toEqual([undefined, '构建机 C++ 模块']);
    });

    it('suppresses redundant container host names under remote project headers while showing distinct device names and invalidating structural sharing on change', () => {
      const localSwarm = Object.assign(makeLocalSession('ls1', 'Cross-device under local project', 1000), {
        sourceDeviceName: 'Mac Studio',
      });
      const localPlain = makeLocalSession('ls2', 'Plain local', 900);
      const remoteSameHost = remoteRow('rs1', 800, '/data/workspace/agent');
      const remoteDistinctHost = remoteRow('rs2', 700, '/data/workspace/agent', { sourceDeviceName: 'GPU Box' });
      const remote = remoteSource(agentEntry, [remoteSameHost, remoteDistinctHost], { hostName: 'dev@build-01' });
      const projects = projectUnifiedProjects({
        localGroups: [{ project: projectA, sessions: [localSwarm, localPlain], allSessions: [localSwarm, localPlain] }],
        remoteProjects: [remote],
      });

      const buildRows = (overrideLocalSource?: string) =>
        buildUnifiedSidebarRows({
          view: 'projects',
          pinnedLabel: 'Pinned',
          searchQuery: '',
          pinned: [],
          activeTasks: [],
          projects,
          localSessionsByProjectId: new Map([
            [
              'proj-a',
              [
                overrideLocalSource
                  ? Object.assign(makeLocalSession('ls1', 'Cross-device under local project', 1000), {
                      sourceDeviceName: overrideLocalSource,
                    })
                  : localSwarm,
                localPlain,
              ],
            ],
          ]),
          remoteSourceByProjectId: new Map([['remote-agent', remote]]),
          collapsedProjects: new Set(),
          localVisibleLimits: {},
          remoteVisibleLimitFor: () => 5,
          alwaysVisibleLocalIds: null,
          activeRemoteSessionMatchKey: null,
          worktreeBranchForRemote: () => '',
        });

      const rows = buildRows();
      const rowById = (id: string) =>
        rows.find(r => r.kind === 'session-row' && r.item.sessionId === id);

      // Local project tree: cross-device row shows its source, plain local row has no noise.
      const ls1 = rowById('ls1');
      const ls2 = rowById('ls2');
      expect(ls1?.kind === 'session-row' ? ls1.item.sourceDeviceName : 'missing').toBe('Mac Studio');
      expect(ls2?.kind === 'session-row' ? ls2.item.sourceDeviceName : 'missing').toBeUndefined();

      // Remote project tree: row matching project header host suppresses redundant label; distinct device stays visible.
      const rs1 = rowById('rs1');
      const rs2 = rowById('rs2');
      expect(rs1?.kind === 'session-row' ? rs1.item.sourceDeviceName : 'missing').toBeUndefined();
      expect(rs2?.kind === 'session-row' ? rs2.item.sourceDeviceName : 'missing').toBe('GPU Box');

      // Structural sharing swaps the row reference when sourceDeviceName changes.
      const s1 = stabilizeUnifiedSidebarRows([], new Map(), rows);
      const s2 = stabilizeUnifiedSidebarRows(s1.rows, s1.byKey, buildRows('Linux Dev'));
      expect(s2.unchanged).toBe(false);
      expect(s2.byKey.get('ses:ls1')).not.toBe(s1.byKey.get('ses:ls1'));
      expect(s2.byKey.get('ses:ls2')).toBe(s1.byKey.get('ses:ls2'));
    });

    it('preserves optional top-level sourceDeviceName in readRemoteSessionPage without altering plain payloads', () => {
      const page = readRemoteSessionPage(
        {
          data: [
            { id: 'r-with', title: 'With device', time: { updated: 100 }, sourceDeviceName: '  Mac Mini  ' },
            { id: 'r-plain', title: 'Plain', time: { updated: 90 } },
          ],
        },
        '/srv/app',
      );
      expect(page.rows[0]?.sourceDeviceName).toBe('Mac Mini');
      expect(page.rows[1]?.sourceDeviceName).toBeUndefined();
      expect('sourceDeviceName' in (page.rows[1] ?? {})).toBe(false);
    });
  });
});
