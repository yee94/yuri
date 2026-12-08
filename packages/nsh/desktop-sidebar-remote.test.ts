import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import type { RemoteHostSummaries } from '../ui/src/lib/remote-projects/summaries';
import { parseHostCatalog, type RemoteHost, type RemoteProject } from '../ui/src/lib/remote-projects/types';
import { nameOf, record, text, type ChatTarget } from './model';
import {
  createRemoteProjectCatalog,
  remoteProjectDraft,
  remoteProjectEntries,
  type RemoteProjectEntry,
  type RemoteProjectSessionTarget,
} from './projects-remote-catalog';
import type { RemoteRuntimeTarget } from './runtime-scope';
import type {
  RemoteCatalogMeta,
  RemoteHostGroup,
  RemoteHostStatusDisplay,
  RemoteProjectStateLike,
  RemoteSidebarSessionRow,
  RemoteTaskItem,
} from './desktop-sidebar-remote';

const root = path.dirname(fileURLToPath(import.meta.url));
const remoteSource = readFileSync(path.join(root, 'desktop-sidebar-remote.tsx'), 'utf8');

function extractRemoteHelpers(): {
  parseRemoteCatalogSnapshot: (payload: unknown) => RemoteCatalogMeta | null;
  shouldShowRemoteSection: (input: {
    supported: boolean;
    hosts: readonly RemoteHost[];
    entries: readonly RemoteProjectEntry[];
  }) => boolean;
  resolveRemoteHostStatus: (
    host?: RemoteHost,
    project?: RemoteProject,
    entryOnline?: boolean,
  ) => RemoteHostStatusDisplay;
  groupRemoteProjectsByHost: (input: {
    supported: boolean;
    hosts: readonly RemoteHost[];
    entries: readonly RemoteProjectEntry[];
    stateFor: (entry: RemoteProjectEntry) => RemoteProjectStateLike;
    searchQuery: string;
  }) => RemoteHostGroup[];
  projectRemoteTaskItems: (input: {
    supported: boolean;
    entries: readonly RemoteProjectEntry[];
    stateFor: (entry: RemoteProjectEntry) => RemoteProjectStateLike;
    worktreeFor?: (key: string, dir: string) => { branch?: string } | undefined;
    searchQuery: string;
  }) => RemoteTaskItem[];
  buildRemoteSessionChatTarget: (
    target: RemoteProjectSessionTarget,
    entry: RemoteProjectEntry,
  ) => ChatTarget;
  isRemoteSessionActive: (
    activeChat: ChatTarget | null,
    target: RemoteRuntimeTarget | undefined,
    sessionId: string,
    directory: string,
  ) => boolean;
  selectVisibleRemoteProjectRows: (
    rows: readonly RemoteSidebarSessionRow[],
    visibleLimit: number,
    runningSessionIds: ReadonlySet<string>,
    isActive: (row: RemoteSidebarSessionRow) => boolean,
  ) => RemoteSidebarSessionRow[];
} {
  const start = remoteSource.indexOf('export function parseRemoteCatalogSnapshot');
  const end = remoteSource.indexOf('\nfunction remoteProjectIconColor', start);
  if (start < 0 || end < 0) throw new Error('Pure remote sidebar helpers not found');
  const snippet = remoteSource.slice(start, end);
  const compiled = ts.transpileModule(snippet, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  vm.runInNewContext(compiled, {
    exports: mod.exports,
    module: mod,
    parseHostCatalog,
    remoteProjectDraft,
    nameOf,
    record,
    text,
  });
  return mod.exports as ReturnType<typeof extractRemoteHelpers>;
}

const {
  parseRemoteCatalogSnapshot,
  shouldShowRemoteSection,
  resolveRemoteHostStatus,
  groupRemoteProjectsByHost,
  projectRemoteTaskItems,
  buildRemoteSessionChatTarget,
  isRemoteSessionActive,
  selectVisibleRemoteProjectRows,
} = extractRemoteHelpers();

const makeHost = (
  id: string,
  state: RemoteHost['state'] = 'connected',
  overrides: Partial<RemoteHost> = {},
): RemoteHost => ({
  id,
  name: overrides.name ?? `Host ${id}`,
  source: overrides.source ?? 'relay',
  state,
  instanceId: overrides.instanceId === undefined ? `inst-${id}` : overrides.instanceId,
  scopeGeneration: overrides.scopeGeneration === undefined ? `gen-${id}` : overrides.scopeGeneration,
  ...(overrides.available !== undefined ? { available: overrides.available } : {}),
});

const makeProject = (
  hostId: string,
  id: string,
  pathValue = `/repos/${id}`,
  overrides: Record<string, unknown> = {},
) => ({
  id,
  hostId,
  path: pathValue,
  remoteProjectId: `remote-${id}`,
  remoteState: 'ok' as const,
  ...overrides,
});

const makeRow = (
  id: string,
  title: string,
  directory: string,
  updated: number,
  overrides: Partial<RemoteSidebarSessionRow> = {},
): RemoteSidebarSessionRow => ({
  id,
  title,
  directory,
  updated,
  activity: overrides.activity ?? updated,
  created: overrides.created ?? updated,
  workspaceId: overrides.workspaceId ?? null,
  archived: overrides.archived ?? false,
  archivedAt: overrides.archivedAt ?? 0,
  ...(overrides.hasChildren !== undefined ? { hasChildren: overrides.hasChildren } : {}),
});

const makeState = (
  rows: RemoteSidebarSessionRow[],
  overrides: Partial<RemoteProjectStateLike> = {},
): RemoteProjectStateLike => ({
  rows,
  hasMore: overrides.hasMore ?? false,
  online: overrides.online ?? true,
  loading: overrides.loading ?? false,
  complete: overrides.complete ?? true,
  summary: overrides.summary,
});

describe('desktop-sidebar-remote Hub capability detection and status resolution', () => {
  it('parses valid Hub catalogs and safely degrades to null for malformed payloads', () => {
    const valid = parseRemoteCatalogSnapshot({
      supported: true,
      hubId: 'hub-1',
      hosts: [makeHost('mac-studio', 'connected')],
      projects: [makeProject('mac-studio', 'p1')],
    });
    expect(valid).toEqual({
      supported: true,
      hubId: 'hub-1',
      hosts: [
        expect.objectContaining({ id: 'mac-studio', name: 'Host mac-studio', state: 'connected' }),
      ],
    });

    expect(parseRemoteCatalogSnapshot(null)).toBeNull();
    expect(parseRemoteCatalogSnapshot({ supported: 'yes' })).toBeNull();
    expect(parseRemoteCatalogSnapshot({ supported: true, hosts: 'bad', projects: [] })).toBeNull();
  });

  it('determines remote section visibility strictly from supported flag and non-empty remote projects', () => {
    const hostA = makeHost('a', 'connected');
    const { entries } = remoteProjectEntries({
      supported: true,
      hubId: 'hub-1',
      hosts: [hostA],
      projects: [makeProject('a', 'proj-1')],
    });

    expect(shouldShowRemoteSection({ supported: false, hosts: [hostA], entries })).toBe(false);
    expect(shouldShowRemoteSection({ supported: true, hosts: [], entries: [] })).toBe(false);
    expect(shouldShowRemoteSection({ supported: true, hosts: [hostA], entries: [] })).toBe(false);
    expect(shouldShowRemoteSection({ supported: true, hosts: [], entries })).toBe(true);
  });

  it('maps host and project states to semantic tones and existing remoteProjects i18n keys', () => {
    expect(resolveRemoteHostStatus(makeHost('a', 'connected'))).toMatchObject({
      tone: 'online',
      labelKey: 'remoteProjects.state.connected',
      online: true,
      canRetry: false,
    });
    expect(resolveRemoteHostStatus(makeHost('b', 'offline'))).toMatchObject({
      tone: 'offline',
      labelKey: 'remoteProjects.state.offline',
      online: false,
      unavailable: true,
      canRetry: true,
    });
    expect(resolveRemoteHostStatus(makeHost('c', 'unauthorized'))).toMatchObject({
      tone: 'warning',
      labelKey: 'remoteProjects.state.unauthorized',
      online: false,
      unauthorized: true,
      canRetry: true,
    });
    expect(resolveRemoteHostStatus(makeHost('d', 'connecting'))).toMatchObject({
      tone: 'connecting',
      labelKey: 'remoteProjects.state.connecting',
      online: false,
      canRetry: false,
    });
    expect(resolveRemoteHostStatus(makeHost('e', 'degraded'))).toMatchObject({
      tone: 'warning',
      labelKey: 'remoteProjects.state.degraded',
      online: false,
      canRetry: true,
    });
    expect(resolveRemoteHostStatus(makeHost('f', 'connected', { available: false }))).toMatchObject({
      tone: 'offline',
      labelKey: 'remoteProjects.host-unavailable',
      online: false,
      unavailable: true,
      canRetry: false,
    });
    expect(
      resolveRemoteHostStatus(makeHost('g', 'connected'), {
        ...makeProject('g', 'removed'),
        remoteState: 'remote-removed',
      }),
    ).toMatchObject({
      tone: 'offline',
      labelKey: 'remoteProjects.remote-removed',
      online: false,
      unavailable: true,
      canRetry: false,
    });
  });
});

describe('desktop-sidebar-remote grouping, task projection, and search filtering', () => {
  const hostA = makeHost('host-a', 'connected', { name: 'Build Box' });
  const hostB = makeHost('host-b', 'offline', { name: 'GPU Rig' });
  const hostC = makeHost('host-c', 'unauthorized', { name: 'Lab Mini' });

  const catalogPayload = {
    supported: true,
    hubId: 'hub-main',
    hosts: [hostA, hostB, hostC],
    projects: [
      makeProject('host-a', 'proj-api', '/srv/api', { label: 'API Service' }),
      makeProject('host-a', 'proj-web', '/srv/web', { label: 'Web Portal' }),
      makeProject('host-b', 'proj-ml', '/srv/ml', { label: 'ML Trainer' }),
    ],
  };

  const { entries } = remoteProjectEntries(catalogPayload);
  const summaryA: RemoteHostSummaries = {
    hubId: 'hub-main',
    hostId: 'host-a',
    stale: false,
    revision: 3,
    pinnedSessionIds: ['s-pinned'],
    unread: {
      revision: 1,
      sessions: {
        's-unread': { directory: '/srv/api', unreadCount: 2, hasError: false, manual: false, revision: 1 },
      },
    },
    directories: [
      {
        directory: '/srv/api',
        hasMore: false,
        cursor: null,
        lastSyncedAt: 1000,
        sessions: [
          {
            id: 's-busy',
            directory: '/srv/api',
            title: 'Deploy pipeline',
            time: { created: 100, updated: 400 },
            metadata: { yuri: { sessionStatus: { type: 'busy', changedAt: 350 } } },
          },
        ],
      },
    ],
  };

  const stateByProject = new Map<string, RemoteProjectStateLike>([
    [
      'proj-api',
      makeState(
        [
          makeRow('s-busy', 'Deploy pipeline', '/srv/api', 400),
          makeRow('s-unread', 'Fix auth race', '/srv/api', 500),
          makeRow('s-pinned', 'Release checklist', '/srv/api', 200),
          makeRow('s-archived', 'Old archived', '/srv/api', 900, { archived: true, archivedAt: 850 }),
        ],
        { summary: summaryA, hasMore: true, online: true },
      ),
    ],
    [
      'proj-web',
      makeState([makeRow('s-web', 'Refine layout', '/srv/web', 600)], { online: true }),
    ],
    [
      'proj-ml',
      makeState([makeRow('s-ml', 'Train epoch 4', '/srv/ml', 300)], { online: false }),
    ],
  ]);

  const stateFor = (entry: RemoteProjectEntry) =>
    stateByProject.get(entry.project.id) ?? makeState([], { online: entry.online });

  it('groups remote projects by host, orders pinned and recent sessions, and omits hosts with no remote projects', () => {
    const groups = groupRemoteProjectsByHost({
      supported: true,
      hosts: [hostA, hostB, hostC],
      entries,
      stateFor,
      searchQuery: '',
    });

    expect(groups.map(g => [g.hostId, g.hostName, g.status.state, g.projects.length])).toEqual([
      ['host-a', 'Build Box', 'connected', 2],
      ['host-b', 'GPU Rig', 'offline', 1],
    ]);

    const apiProj = groups[0]!.projects[0]!;
    expect(apiProj.label).toBe('API Service');
    expect(apiProj.rows.map(r => r.id)).toEqual(['s-pinned', 's-unread', 's-busy']);
    expect(apiProj.runningSessionIds.has('s-busy')).toBe(true);
    expect(apiProj.unreadSessionIds.has('s-unread')).toBe(true);
    expect(apiProj.pinnedSessionIds.has('s-pinned')).toBe(true);
    expect(apiProj.hasMore).toBe(true);
  });

  it('filters host groups by host name, project name, or session title and returns empty when unsupported', () => {
    expect(
      groupRemoteProjectsByHost({
        supported: false,
        hosts: [hostA],
        entries,
        stateFor,
        searchQuery: '',
      }),
    ).toEqual([]);

    const bySession = groupRemoteProjectsByHost({
      supported: true,
      hosts: [hostA, hostB, hostC],
      entries,
      stateFor,
      searchQuery: 'auth race',
    });
    expect(bySession.map(g => g.hostId)).toEqual(['host-a']);
    expect(bySession[0]!.projects.map(p => p.entry.project.id)).toEqual(['proj-api']);
    expect(bySession[0]!.projects[0]!.rows.map(r => r.id)).toEqual(['s-unread']);

    const byHost = groupRemoteProjectsByHost({
      supported: true,
      hosts: [hostA, hostB, hostC],
      entries,
      stateFor,
      searchQuery: 'gpu rig',
    });
    expect(byHost.map(g => g.hostId)).toEqual(['host-b']);
    expect(byHost[0]!.projects.map(p => p.entry.project.id)).toEqual(['proj-ml']);
  });

  it('projects remote active sessions for Tasks view sorted by activity with host badge and search filter', () => {
    const tasks = projectRemoteTaskItems({
      supported: true,
      entries,
      stateFor,
      worktreeFor: (_key, dir) => (dir === '/srv/web' ? { branch: 'feat/sidebar' } : { branch: 'HEAD' }),
      searchQuery: '',
    });

    expect(tasks.map(t => [t.session.id, t.hostName, t.branch ?? null, t.running, t.unread])).toEqual([
      ['s-web', 'Build Box', 'feat/sidebar', false, false],
      ['s-unread', 'Build Box', null, false, true],
      ['s-busy', 'Build Box', null, true, false],
      ['s-ml', 'GPU Rig', null, false, false],
      ['s-pinned', 'Build Box', null, false, false],
    ]);

    const filteredByHost = projectRemoteTaskItems({
      supported: true,
      entries,
      stateFor,
      searchQuery: 'gpu',
    });
    expect(filteredByHost.map(t => t.session.id)).toEqual(['s-ml']);

    expect(
      projectRemoteTaskItems({
        supported: false,
        entries,
        stateFor,
        searchQuery: '',
      }),
    ).toEqual([]);
  });
});

describe('desktop-sidebar-remote ChatTarget construction and active matching', () => {
  it('constructs a desktop-chat compatible ChatTarget with clean remote and remoteProject fields', () => {
    const hostA = makeHost('host-a', 'connected', { name: 'Build Box' });
    const { entries } = remoteProjectEntries({
      supported: true,
      hubId: 'hub-main',
      hosts: [hostA],
      projects: [makeProject('host-a', 'proj-api', '/srv/api', { label: 'API Service', paths: ['/srv/api', '/srv/shared'] })],
    });
    const entry = entries[0]!;
    const chatTarget = buildRemoteSessionChatTarget(
      {
        hubId: 'hub-main',
        hostId: 'host-a',
        instanceId: 'inst-host-a',
        scopeGeneration: 'gen-host-a',
        projectId: 'proj-api',
        remoteProjectId: 'remote-proj-api',
        projectDirectory: '/srv/api',
        projectPaths: ['/srv/api', '/srv/shared'],
        sessionId: 'ses-42',
        directory: '/srv/api/wt-feature',
        title: 'Investigate latency',
      },
      entry,
    );

    expect(chatTarget).toEqual({
      kind: 'session',
      id: 'ses-42',
      title: 'Investigate latency',
      directory: '/srv/api/wt-feature',
      remote: {
        hubId: 'hub-main',
        hostId: 'host-a',
        instanceId: 'inst-host-a',
        scopeGeneration: 'gen-host-a',
      },
      remoteProject: {
        remote: {
          hubId: 'hub-main',
          hostId: 'host-a',
          instanceId: 'inst-host-a',
          scopeGeneration: 'gen-host-a',
        },
        directory: '/srv/api/wt-feature',
        hostLabel: 'Build Box',
        project: {
          id: 'remote-proj-api',
          name: 'API Service',
          path: '/srv/api',
          paths: ['/srv/api', '/srv/shared'],
        },
      },
    });

    expect(isRemoteSessionActive(chatTarget, entry.target, 'ses-42', '/srv/api/wt-feature')).toBe(true);
    expect(
      isRemoteSessionActive(
        { kind: 'session', id: 'ses-42', title: 'Local same id', directory: '/srv/api/wt-feature' },
        entry.target,
        'ses-42',
        '/srv/api/wt-feature',
      ),
    ).toBe(false);
    expect(
      isRemoteSessionActive(
        chatTarget,
        { hubId: 'hub-main', hostId: 'host-a', instanceId: 'inst-host-a', scopeGeneration: 'gen-other' },
        'ses-42',
        '/srv/api/wt-feature',
      ),
    ).toBe(false);
  });
});

describe('desktop-sidebar-remote catalog fault isolation and sidebar wiring', () => {
  it('degrades silently when /api/hosts fails or a remote host revokes authorization without breaking other hosts', async () => {
    const catalog = createRemoteProjectCatalog(() => {});
    const hostA = makeHost('host-a', 'connected', { name: 'Alpha' });
    const hostB = makeHost('host-b', 'connected', { name: 'Beta' });
    let shouldFailCatalog = false;

    catalog.bind({
      cacheKey: 'hub-lease-1',
      current: () => true,
      readCatalog: async () => {
        if (shouldFailCatalog) throw new Error('network down');
        return {
          supported: true,
          hubId: 'hub-1',
          hosts: [hostA, hostB],
          projects: [makeProject('host-a', 'p-alpha', '/alpha'), makeProject('host-b', 'p-beta', '/beta')],
        };
      },
      readPage: async (target, reqPath) => {
        if (target.hostId === 'host-b') {
          const err = Object.assign(new Error('forbidden'), { status: 403 });
          throw err;
        }
        if (reqPath.startsWith('/api/git/worktrees')) return [];
        return {
          data: [{ id: 'ses-alpha', title: 'Alpha task', directory: '/alpha', time: { updated: 1000 } }],
          cursor: {},
        };
      },
    });

    await catalog.refresh(false);
    const alphaEntry = catalog.entries().find(e => e.project.id === 'p-alpha')!;
    const betaEntry = catalog.entries().find(e => e.project.id === 'p-beta')!;
    expect(catalog.projectState(alphaEntry.key).online).toBe(true);
    expect(catalog.projectState(alphaEntry.key).rows.map(r => r.id)).toEqual(['ses-alpha']);
    expect(catalog.projectState(betaEntry.key).online).toBe(false);
    expect(catalog.projectState(betaEntry.key).rows).toEqual([]);

    const target = catalog.open(alphaEntry.key, catalog.projectState(alphaEntry.key).rows[0]!);
    expect(target).toBeDefined();
    const chat = buildRemoteSessionChatTarget(target!, alphaEntry);
    expect(chat.kind === 'session' && chat.remote?.hostId).toBe('host-a');

    shouldFailCatalog = true;
    await expect(catalog.refresh(true)).resolves.toBeUndefined();
    expect(catalog.ready()).toBe(true);
  });

  it('mounts DesktopSidebarRemoteSection inside desktop-sidebar.tsx with backward-compatible wiring', () => {
    const sidebarSource = readFileSync(path.join(root, 'desktop-sidebar.tsx'), 'utf8');
    expect(sidebarSource).toContain("from './desktop-sidebar-remote'");
    expect(sidebarSource).toContain('<DesktopSidebarRemoteSection');
    expect(sidebarSource).toContain('buildRemoteSessionChatTarget(target, entry)');
    expect(sidebarSource).toContain('desktopOpenSession(buildRemoteSessionChatTarget(target, entry))');
    expect(sidebarSource).toContain('onOpenFiles?: (directory: string) => void;');
    expect(sidebarSource).toContain('onOpenChanges?: (directory: string) => void;');
    expect(sidebarSource).toContain('onOpenMiniChat?: (session: Session) => void;');
  });

  it('keeps running and active remote project rows visible past the Show-more fold boundary', () => {
    const rows = Array.from({ length: 7 }, (_, idx) =>
      makeRow(`r${idx + 1}`, `Remote ${idx + 1}`, '/srv/api', 700 - idx * 10),
    );
    const visible = selectVisibleRemoteProjectRows(
      rows,
      5,
      new Set(['r2', 'r6']),
      row => row.id === 'r7',
    );
    expect(visible.map(r => r.id)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7']);

    const withFoldedIdle = selectVisibleRemoteProjectRows(
      rows,
      5,
      new Set(['r7']),
      () => false,
    );
    expect(withFoldedIdle.map(r => r.id)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r7']);
    expect(remoteSource).toContain('selectVisibleRemoteProjectRows(rows, visibleLimit(), runningIds');
  });
});
