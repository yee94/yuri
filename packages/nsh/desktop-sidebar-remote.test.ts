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
import { formatWorktreeDirectorySubtitle } from './desktop-sidebar-model';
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
  reconcileActiveRemoteChatScope: (
    activeChat: ChatTarget | null,
    meta: RemoteCatalogMeta | null | undefined,
  ) => ChatTarget | null;
  isRemoteSessionActive: (
    activeChat: ChatTarget | null,
    target: RemoteRuntimeTarget | undefined,
    sessionId: string,
    directory: string,
  ) => boolean;
} {
  const start = remoteSource.indexOf('export function parseRemoteCatalogSnapshot');
  const end = remoteSource.indexOf('\nexport function remoteProjectIconColor', start);
  if (start < 0 || end < 0) throw new Error('Pure remote sidebar helpers not found');
  const snippet = remoteSource.slice(start, end);
  const compiled = ts.transpileModule(snippet, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  vm.runInNewContext(compiled, {
    exports: mod.exports,
    module: mod,
    formatWorktreeDirectorySubtitle,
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
  reconcileActiveRemoteChatScope,
  isRemoteSessionActive,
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

  it('retains tasks, pins and unread state without timing a stale remote run', () => {
    const tasks = projectRemoteTaskItems({
      supported: true, entries, searchQuery: '',
      stateFor: entry => ({ ...stateFor(entry), summary: { ...summaryA, stale: true } }),
    });
    const task = tasks.find(t => t.session.id === 's-busy');
    expect(task?.running).toBe(false);
    expect(task?.runStartedAt).toBeUndefined();
    expect(tasks.find(t => t.session.id === 's-unread')?.unread).toBe(true);
    expect(tasks.find(t => t.session.id === 's-pinned')?.pinned).toBe(true);
  });

  it('projects remote active sessions for Tasks view sorted by activity with host badge and search filter', () => {
    const tasks = projectRemoteTaskItems({
      supported: true,
      entries,
      stateFor,
      worktreeFor: (_key, dir) => (dir === '/srv/web' ? { branch: 'feat/sidebar' } : { branch: 'HEAD' }),
      searchQuery: '',
    });

    expect(tasks.map(t => [t.session.id, t.hostName, t.branch ?? null, t.worktreeLabel ?? null, t.running, t.unread])).toEqual([
      ['s-web', 'Build Box', 'feat/sidebar', null, false, false],
      ['s-unread', 'Build Box', null, 'api', false, true],
      ['s-busy', 'Build Box', null, 'api', true, false],
      ['s-ml', 'GPU Rig', null, 'ml', false, false],
      ['s-pinned', 'Build Box', null, 'api', false, false],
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
        hubProjectId: 'proj-api',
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

  it('advances active remote chat scopeGeneration when the same remote host reconnects online, and refuses mismatches or offline hosts', () => {
    const activeChat: ChatTarget = {
      kind: 'session',
      id: 'ses-42',
      title: 'Investigate latency',
      directory: '/srv/api',
      remote: { hubId: 'hub-main', hostId: 'host-a', instanceId: 'inst-host-a', scopeGeneration: 'gen-1' },
      remoteProject: {
        remote: { hubId: 'hub-main', hostId: 'host-a', instanceId: 'inst-host-a', scopeGeneration: 'gen-1' },
        directory: '/srv/api',
        hostLabel: 'Build Box',
        hubProjectId: 'proj-api',
        project: { id: 'remote-proj-api', name: 'API Service', path: '/srv/api' },
      },
    };

    const reconnected = reconcileActiveRemoteChatScope(activeChat, {
      supported: true,
      hubId: 'hub-main',
      hosts: [makeHost('host-a', 'connected', { scopeGeneration: 'gen-2' })],
    });
    expect(reconnected).not.toBeNull();
    expect(reconnected?.remote?.scopeGeneration).toBe('gen-2');
    expect(reconnected?.remoteProject?.remote.scopeGeneration).toBe('gen-2');

    // No-op when scopeGeneration has not changed.
    expect(
      reconcileActiveRemoteChatScope(reconnected, {
        supported: true,
        hubId: 'hub-main',
        hosts: [makeHost('host-a', 'connected', { scopeGeneration: 'gen-2' })],
      }),
    ).toBeNull();

    // Must not advance when host is offline, instanceId mismatches, or hubId mismatches.
    expect(
      reconcileActiveRemoteChatScope(activeChat, {
        supported: true,
        hubId: 'hub-main',
        hosts: [makeHost('host-a', 'offline', { scopeGeneration: 'gen-2' })],
      }),
    ).toBeNull();
    expect(
      reconcileActiveRemoteChatScope(activeChat, {
        supported: true,
        hubId: 'hub-main',
        hosts: [makeHost('host-a', 'connected', { instanceId: 'inst-different', scopeGeneration: 'gen-2' })],
      }),
    ).toBeNull();
    expect(
      reconcileActiveRemoteChatScope(activeChat, {
        supported: true,
        hubId: 'hub-other',
        hosts: [makeHost('host-a', 'connected', { scopeGeneration: 'gen-2' })],
      }),
    ).toBeNull();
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

  it('interleaves remote projects and tasks directly inside desktop-sidebar.tsx unified List without a split container', () => {
    const sidebarSource = readFileSync(path.join(root, 'desktop-sidebar.tsx'), 'utf8');
    expect(sidebarSource).toContain("from './desktop-sidebar-remote'");
    expect(sidebarSource).toContain("from './desktop-sidebar-model'");
    expect(sidebarSource).toContain("from './desktop-sidebar-rows'");
    expect(sidebarSource).toContain('createDesktopRemoteSidebarController(');
    expect(sidebarSource).toContain('buildUnifiedSidebarRows(');
    expect(sidebarSource).toContain('<DesktopUnifiedProjectHeaderRow');
    expect(sidebarSource).toContain('<DesktopUnifiedSessionRow');
    expect(sidebarSource).toContain('<DesktopUnifiedTaskCardRow');
    expect(sidebarSource).not.toContain('<DesktopSidebarRemoteSection');
    expect(sidebarSource).toContain('buildRemoteSessionChatTarget(target, entry)');
    expect(sidebarSource).toContain('desktopOpenSession(buildRemoteSessionChatTarget(target, entry))');
    expect(sidebarSource).toContain('onOpenFiles?: (directory: string) => void;');
    expect(sidebarSource).toContain('onOpenChanges?: (directory: string) => void;');
    expect(sidebarSource).toContain('onOpenMiniChat?: (session: Session) => void;');
  });

  it('delegates remote project Show-more fold boundary to unified model slice', () => {
    const modelSource = readFileSync(path.join(root, 'desktop-sidebar-model.ts'), 'utf8');
    expect(modelSource).toContain('input.remoteVisibleLimitFor(project.id)');
  });
});

function extractDesktopHeaderRemoteHostLabelHelper(): {
  resolveDesktopHeaderRemoteHostLabel: (
    chat: Pick<ChatTarget, 'kind' | 'remote' | 'remoteProject'> | null | undefined,
    connections?: readonly { id: string; label: string; sshHostId?: string }[],
  ) => string;
} {
  const titlebarSource = readFileSync(path.join(root, 'desktop-titlebar.tsx'), 'utf8');
  const start = titlebarSource.indexOf('export function resolveDesktopHeaderRemoteHostLabel(');
  const end = titlebarSource.indexOf('\nexport function DesktopHeader(', start);
  if (start < 0 || end < 0) throw new Error('resolveDesktopHeaderRemoteHostLabel not found');
  const compiled = ts.transpileModule(titlebarSource.slice(start, end), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  vm.runInNewContext(compiled, { exports: mod.exports, module: mod });
  return mod.exports as ReturnType<typeof extractDesktopHeaderRemoteHostLabelHelper>;
}

describe('DesktopHeader remote host badge inside title capsule', () => {
  const { resolveDesktopHeaderRemoteHostLabel } = extractDesktopHeaderRemoteHostLabelHelper();
  const titlebarSource = readFileSync(path.join(root, 'desktop-titlebar.tsx'), 'utf8');

  it('resolves display name from live connections or remoteProject.hostLabel before falling back to hostId', () => {
    const remote = { hubId: 'hub-1', hostId: 'ssh-1792655683769-7678454724bae', instanceId: 'inst-1' };
    const project = { id: 'p1', name: 'mmbiz', path: '/data/workspace/mmbiz' };

    // Non-remote chats produce no remote label.
    expect(resolveDesktopHeaderRemoteHostLabel(null)).toBe('');
    expect(resolveDesktopHeaderRemoteHostLabel({ kind: 'session' })).toBe('');
    expect(resolveDesktopHeaderRemoteHostLabel({ kind: 'assistant' })).toBe('');

    // Uses remoteProject.hostLabel for Hub-managed remote hosts not in local connections.
    expect(
      resolveDesktopHeaderRemoteHostLabel({
        kind: 'session',
        remote,
        remoteProject: { remote, project, directory: project.path, hostLabel: 'Build Box' },
      }),
    ).toBe('Build Box');

    // Prefers live SSH connection display name (covers live renames and restored sessions without remoteProject).
    const sshConn = {
      id: `ssh:${remote.hostId}`,
      sshHostId: remote.hostId,
      label: '构建机 C++ 模块',
    };
    expect(
      resolveDesktopHeaderRemoteHostLabel(
        {
          kind: 'session',
          remote,
          remoteProject: { remote, project, directory: project.path, hostLabel: 'Old Name' },
        },
        [{ id: 'local', label: 'This Computer' }, sshConn],
      ),
    ).toBe('构建机 C++ 模块');
    expect(
      resolveDesktopHeaderRemoteHostLabel(
        { kind: 'session', remote },
        [{ id: 'local', label: 'This Computer' }, sshConn],
      ),
    ).toBe('构建机 C++ 模块');

    // Matches direct/relay connections by id, while never colliding with 'local'.
    expect(
      resolveDesktopHeaderRemoteHostLabel(
        { kind: 'session', remote: { hubId: 'hub-1', hostId: 'conn-mac', instanceId: 'inst-2' } },
        [{ id: 'conn-mac', label: 'Mac Studio' }],
      ),
    ).toBe('Mac Studio');
    expect(
      resolveDesktopHeaderRemoteHostLabel(
        { kind: 'session', remote: { hubId: 'hub-1', hostId: 'local', instanceId: 'inst-2' } },
        [{ id: 'local', label: 'This Computer' }],
      ),
    ).toBe('local');

    // Skips raw-hostId connection label when remoteProject carries a friendlier display name.
    expect(
      resolveDesktopHeaderRemoteHostLabel(
        {
          kind: 'session',
          remote,
          remoteProject: { remote, project, directory: project.path, hostLabel: '构建机 C++ 模块' },
        },
        [{ id: `ssh:${remote.hostId}`, sshHostId: remote.hostId, label: remote.hostId }],
      ),
    ).toBe('构建机 C++ 模块');

    // Falls back to hostId only when no display name is available.
    expect(resolveDesktopHeaderRemoteHostLabel({ kind: 'session', remote })).toBe(remote.hostId);
  });

  it('renders the remote host display name inside desktop-session-title-button rather than outside the capsule', () => {
    const capsuleStart = titlebarSource.indexOf('testID="desktop-session-title-button"');
    const popoverContentStart = titlebarSource.indexOf('testID="desktop-session-switcher-popover"');
    expect(capsuleStart).toBeGreaterThan(-1);
    expect(popoverContentStart).toBeGreaterThan(capsuleStart);

    const capsuleBlock = titlebarSource.slice(capsuleStart, popoverContentStart);
    expect(capsuleBlock).toContain('testID="desktop-header-remote-host"');
    expect(capsuleBlock).toContain('{remoteHostLabel()}');
    expect(capsuleBlock).toContain('desktopGlassDividerColor()');
    expect(titlebarSource).not.toContain("{activeChat()?.remote?.hostId ?? ''}");
  });
});
