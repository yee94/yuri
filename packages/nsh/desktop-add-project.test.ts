import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';
import * as model from './model';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';
import * as workspacePaths from '../ui/src/lib/workspacePaths';
import * as sessionWorktreeMetadata from '../ui/src/lib/worktrees/sessionWorktreeMetadata';

type PaletteExports = Pick<
  typeof import('./desktop-command-palette'),
  | 'resolveDesktopCommandPaletteFocusDirectory'
  | 'createDesktopSearchContextResolver'
  | 'resolveDesktopCommandPaletteFocusContext'
  | 'resolveDesktopFileTabPath'
  | 'mergeDesktopSessionHits'
  | 'parseRecentRepositoriesResponse'
  | 'collectAddedProjectPaths'
  | 'filterVisibleRecentRepositories'
  | 'isDefaultDirectoryQuery'
  | 'parentDirectoryPath'
  | 'formatBrowseDirectoryDisplay'
  | 'formatRecentRepositoryDisplay'
  | 'buildAddProjectBrowseRows'
  | 'resolveAddProjectTargetPath'
  | 'nextHighlightIndex'
  | 'mapAddProjectError'
  | 'shouldShowAddProjectRemoteSettingsAction'
>;

let mod: PaletteExports;
let paletteSource = '';

beforeAll(() => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(path.join(dir, 'desktop-command-palette.tsx'), 'utf8');
  paletteSource = source;
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      target: ts.ScriptTarget.ES2023,
    },
  }).outputText;

  const projectDirectoryLocation = (input: string, home: string) => {
    const normalize = (p: string) => normalizePath(p) ?? '';
    const v = input.trim().replace(/\\/g, '/');
    const abs = v === '~' ? home : v.startsWith('~/') ? home + v.slice(1) : v;
    const sep = abs.lastIndexOf('/');
    return {
      target: abs ? normalize(abs) : '',
      parent: abs.endsWith('/')
        ? normalize(abs)
        : sep === 0
          ? '/'
          : sep > 0
            ? normalize(abs.slice(0, sep))
            : '',
      filter: abs.endsWith('/') ? '' : abs.slice(sep + 1),
    };
  };

  const exportsObj: Record<string, unknown> = {};
  const noop = () => {};
  const signal = <T,>(initial: T) => {
    let value = initial;
    return Object.assign(() => value, {
      set(next: T) {
        value = next;
      },
    });
  };
  const imports: Record<string, unknown> = {
    './desktop-window-keyboard': { desktopWindowAcceptsKeys: () => true },
    nsh: {
      cleanup: noop,
      computed: (fn: () => unknown) => fn,
      effect: noop,
      keymap: { bind: () => noop, label: (k: string) => k },
      platform: { os: 'macos', desktop: true },
      Scroll: noop,
      signal,
      Text: noop,
      untracked: (fn: () => unknown) => fn(),
      View: noop,
    },
    'nsh/base': { Button: noop, Input: noop },
    './Icon': { Icon: noop },
    './i18n': { t: (key: string) => key },
    './kit': {
      createActive: () => () => true,
      createScopeLane: () => ({ lane: () => null, run: async () => undefined }),
      createStore: <T extends Record<string, unknown>>(initial: T) => {
        const getters = Object.fromEntries(
          Object.entries(initial).map(([k, v]) => [k, signal(v)]),
        );
        return [getters, noop];
      },
    },
    './runtime': { native: async () => ({}), bindRemoteRequest: () => async () => ({}) },
    './settings': { SETTINGS_ENTRIES: [] },
    './state': {
      app: { projects: signal([]), sessions: signal([]), connection: signal(null), runtimeScope: () => null },
      loadConnections: async () => {},
      refresh: async () => {},
      switchConnection: async () => {},
      sessionIndexCheckouts: signal(new Map()),
    },
    './model': model,
    './desktop-ssh-panel': { DesktopSshPanel: noop },
    './desktop-window-manager': {
      openNewDesktopWindow: noop,
      switchDesktopWindowConnection: async () => {},
      syncHostPoolFromNative: async () => {},
    },
    './projects-directory': {
      createProjectDirectoryController: () => ({}),
      projectDirectoryLocation,
    },
    './projects-remote-list': {
      createRemoteProjectsList: () => ({ current: () => false, search: async () => [] }),
    },
    './projects-search-core': {
      mergeSearchConversations: () => [],
      searchFilesFrom: () => [],
      searchMessagesFrom: () => [],
      searchSessionsFrom: () => [],
    },
    './search-recents': { recentSearches: { items: () => [], refresh: async () => {}, record: async () => {}, remove: async () => {}, clear: async () => {} } },
    '../ui/src/lib/pathNormalization': { normalizePath },
    '../ui/src/lib/search/commandPaletteRank': { rankCommandPaletteResults: (items: unknown[]) => items },
    '../ui/src/lib/search/fuzzySearch': { scoreByFuzzyQuery },
    '../ui/src/lib/workspacePaths': workspacePaths,
    '../ui/src/lib/worktrees/sessionWorktreeMetadata': sessionWorktreeMetadata,
    './desktop-state': {
      useDesktopWindowActions: () => imports['./desktop-state'],
      desktopOpenContextTab: noop,
      desktopOpenMainTab: noop,
      desktopOpenNewSession: noop,
      desktopOpenRightSidebar: noop,
      desktopOpenSession: noop,
      desktopOpenSettings: noop,
      desktopOpenSetupTour: noop,
      desktopOpenShortcutsHelp: noop,
      desktopResetZoom: noop,
      desktopState: {},
      desktopToggleBottomTerminal: noop,
      desktopToggleContextPanel: noop,
      desktopToggleSidebar: noop,
      desktopZoomIn: noop,
      desktopZoomOut: noop,
    },
    './desktop-motion': {
      DESKTOP_BTN_TRANSITION: {},
      DESKTOP_CLOSE_ACTIVE_STYLE: {},
      DESKTOP_GLASS_PILL_ACTIVE_STYLE: {},
      DESKTOP_SOLID_ACTIVE_STYLE: {},
      DesktopModalOverlay: noop,
      DesktopSpinner: noop,
      desktopCloseButtonHoverStyle: () => ({}),
      desktopGlassPillHoverStyle: () => ({}),
      desktopSpringTransition: () => ({}),
    },
    './desktop-theme': {
      cycleDesktopTheme: noop,
      desktopColorWithAlpha: (c: string) => c,
      desktopGlassActiveFill: () => '',
      desktopGlassDividerColor: () => '',
      desktopGlassHoverFill: () => '',
      desktopGlassInsetFill: () => '',
      desktopGlassModalStyle: () => ({}),
      desktopGlassPopoverStyle: () => ({}),
      desktopPalette: () => ({}),
    },
    './desktop-shortcuts': {
      DesktopKbd: noop,
      DesktopShortcutComboList: noop,
      DesktopShortcutKbd: noop,
    },
    './desktop-shortcut-registry': {
      desktopShortcutDisplayCombos: () => [],
      desktopShortcutOverrides: () => ({}),
      formatDesktopShortcutDisplay: () => '',
      getEffectiveDesktopShortcutCombo: () => '',
    },
    './settings-entries': {
      SETTINGS_ENTRIES: [],
    },
    './settings-search-core': {
      settingsSearchItems: [],
    },
  };

  vm.runInNewContext(compiled, {
    exports: exportsObj,
    require: (id: string) => {
      if (!(id in imports)) throw new Error(`Unexpected import: ${id}`);
      return imports[id];
    },
    console,
  });

  mod = exportsObj as PaletteExports;
});

describe('DesktopAddProjectDialog path resolution and display helpers', () => {
  it('resolves target path prioritizing selected recent repository over input', () => {
    expect(
      mod.resolveAddProjectTargetPath({
        selectedRecentPath: '/Users/alice/dev/yuri/',
        input: '~/',
        home: '/Users/alice',
      }),
    ).toBe('/Users/alice/dev/yuri');

    expect(
      mod.resolveAddProjectTargetPath({
        selectedRecentPath: '',
        input: '~/dev/yuri/',
        home: '/Users/alice',
      }),
    ).toBe('/Users/alice/dev/yuri');

    expect(
      mod.resolveAddProjectTargetPath({
        selectedRecentPath: '',
        input: '~/',
        home: '/Users/alice',
      }),
    ).toBe('/Users/alice');
  });

  it('detects default directory queries accurately', () => {
    expect(mod.isDefaultDirectoryQuery('')).toBe(true);
    expect(mod.isDefaultDirectoryQuery('   ')).toBe(true);
    expect(mod.isDefaultDirectoryQuery('~')).toBe(true);
    expect(mod.isDefaultDirectoryQuery('~/')).toBe(true);
    expect(mod.isDefaultDirectoryQuery('~/projects')).toBe(false);
    expect(mod.isDefaultDirectoryQuery('/tmp')).toBe(false);
  });

  it('formats browse paths, recent repo metadata, and parent directories', () => {
    expect(mod.formatBrowseDirectoryDisplay('/Users/alice', '/Users/alice')).toBe('~/');
    expect(mod.formatBrowseDirectoryDisplay('/Users/alice/dev/app/', '/Users/alice')).toBe(
      '~/dev/app',
    );
    expect(mod.formatBrowseDirectoryDisplay('/opt/work', '/Users/alice')).toBe('/opt/work');

    expect(mod.formatRecentRepositoryDisplay('/Users/alice/dev/yuri', '/Users/alice')).toEqual({
      name: 'yuri',
      parentDisplay: '~/dev',
    });
    expect(mod.formatRecentRepositoryDisplay('/Users/alice/yuri', '/Users/alice')).toEqual({
      name: 'yuri',
      parentDisplay: '~',
    });
    expect(mod.formatRecentRepositoryDisplay('/repo', '/Users/alice')).toEqual({
      name: 'repo',
      parentDisplay: '/',
    });

    expect(mod.parentDirectoryPath('/Users/alice/dev')).toBe('/Users/alice');
    expect(mod.parentDirectoryPath('/Users')).toBe('/');
    expect(mod.parentDirectoryPath('/')).toBe('/');
  });
});

describe('DesktopAddProjectDialog recent repositories & already-added detection', () => {
  it('parses and deduplicates recent repositories defensively', () => {
    expect(
      mod.parseRecentRepositoriesResponse({
        repositories: [
          { path: '/Users/alice/dev/a/', branch: 'main' },
          { path: '/Users/alice/dev/a', branch: 'feat' },
          { path: '  ', branch: 'ignored' },
          { path: '/Users/alice/dev/b', branch: '' },
          null,
          42,
        ],
      }),
    ).toEqual([
      { path: '/Users/alice/dev/a', branch: 'main' },
      { path: '/Users/alice/dev/b', branch: '' },
    ]);

    expect(
      mod.parseRecentRepositoriesResponse({
        data: { repositories: [{ path: '/work/c', branch: 'dev' }] },
      }),
    ).toEqual([{ path: '/work/c', branch: 'dev' }]);

    expect(mod.parseRecentRepositoriesResponse({ invalid: true })).toEqual([]);
  });

  it('filters already-added projects and caps recent repositories to 5', () => {
    const projects = [
      { id: 'proj_1', path: '/Users/alice/dev/one/' },
      { id: 'ws_1', path: '/Users/alice/dev/two', paths: ['/Users/alice/dev/two', '/Users/alice/dev/three'] },
    ];
    const repos = [
      { path: '/Users/alice/dev/one', branch: 'main' },
      { path: '/Users/alice/dev/two', branch: 'main' },
      { path: '/Users/alice/dev/four', branch: 'main' },
      { path: '/Users/alice/dev/five', branch: 'main' },
      { path: '/Users/alice/dev/six', branch: 'main' },
      { path: '/Users/alice/dev/seven', branch: 'main' },
      { path: '/Users/alice/dev/eight', branch: 'main' },
      { path: '/Users/alice/dev/nine', branch: 'main' },
    ];

    const visible = mod.filterVisibleRecentRepositories(repos, projects);
    expect(visible.map(r => r.path)).toEqual([
      '/Users/alice/dev/four',
      '/Users/alice/dev/five',
      '/Users/alice/dev/six',
      '/Users/alice/dev/seven',
      '/Users/alice/dev/eight',
    ]);

    const singleOnly = mod.collectAddedProjectPaths(projects, { includeWorkspaceMembers: false });
    const allMembers = mod.collectAddedProjectPaths(projects, { includeWorkspaceMembers: true });
    expect(singleOnly.has('/Users/alice/dev/one')).toBe(true);
    expect(singleOnly.has('/Users/alice/dev/two')).toBe(false);
    expect(allMembers.has('/Users/alice/dev/two')).toBe(true);
    expect(allMembers.has('/Users/alice/dev/three')).toBe(true);
  });
});

describe('DesktopAddProjectDialog browse rows, keyboard navigation, and error mapping', () => {
  it('builds browse rows with parent row and local already-added badges', () => {
    const added = new Set(['/Users/alice/dev/existing']);
    const localRows = mod.buildAddProjectBrowseRows({
      parentPath: '/Users/alice/dev',
      entries: [
        { name: 'existing', path: '/Users/alice/dev/existing' },
        { name: 'fresh', path: '/Users/alice/dev/fresh' },
      ],
      addedPaths: added,
      isRemote: false,
    });
    expect(localRows).toEqual([
      { type: 'up', key: 'browse:up', name: '..', path: '/Users/alice' },
      { type: 'directory', key: 'dir:/Users/alice/dev/existing', name: 'existing', path: '/Users/alice/dev/existing', alreadyAdded: true },
      { type: 'directory', key: 'dir:/Users/alice/dev/fresh', name: 'fresh', path: '/Users/alice/dev/fresh', alreadyAdded: false },
    ]);

    const rootRemoteRows = mod.buildAddProjectBrowseRows({
      parentPath: '/',
      entries: [{ name: 'existing', path: '/Users/alice/dev/existing' }],
      addedPaths: added,
      isRemote: true,
    });
    expect(rootRemoteRows).toEqual([
      { type: 'directory', key: 'dir:/Users/alice/dev/existing', name: 'existing', path: '/Users/alice/dev/existing', alreadyAdded: false },
    ]);
  });

  it('clamps keyboard highlight index cleanly', () => {
    expect(mod.nextHighlightIndex(0, -1, 3)).toBe(0);
    expect(mod.nextHighlightIndex(0, 1, 3)).toBe(1);
    expect(mod.nextHighlightIndex(2, 1, 3)).toBe(2);
    expect(mod.nextHighlightIndex(5, -1, 3)).toBe(1);
    expect(mod.nextHighlightIndex(1, 1, 0)).toBe(0);
  });

  it('maps raw exception strings to localized keys while preserving known localized messages', () => {
    expect(mod.mapAddProjectError('workspace.create.nameRequired', 'workspace')).toBe(
      'workspace.create.nameRequired',
    );
    expect(mod.mapAddProjectError('directoryExplorerDialog.toast.cloneUrlRequired', 'clone')).toBe(
      'directoryExplorerDialog.toast.cloneUrlRequired',
    );
    expect(mod.mapAddProjectError('Error: EACCES permission denied /root', 'browse')).toBe(
      'directoryExplorerDialog.toast.unableToAccessDirectory',
    );
    expect(mod.mapAddProjectError('picker_failed: osascript exited 1', 'picker')).toBe(
      'directoryExplorerDialog.toast.failedToSelectDirectory',
    );
    expect(mod.mapAddProjectError('TypeError: fetch failed', 'machine')).toBe(
      'remoteProjects.host-unavailable',
    );
    expect(mod.mapAddProjectError('Invalid project catalog', 'add')).toBe(
      'directoryExplorerDialog.toast.failedToAddProject',
    );
  });

  it('shows the remote settings action only for machine/remote connection errors', () => {
    expect(
      mod.shouldShowAddProjectRemoteSettingsAction({
        visibleError: '',
        dialogErrorContext: 'machine',
        hasRemoteTarget: true,
      }),
    ).toBe(false);

    // Failed SSH/remote machine switch that fell back to local
    expect(
      mod.shouldShowAddProjectRemoteSettingsAction({
        visibleError: 'remoteProjects.host-unavailable',
        dialogErrorContext: 'machine',
        hasRemoteTarget: false,
      }),
    ).toBe(true);

    // Host-unavailable surfaced without explicit machine context
    expect(
      mod.shouldShowAddProjectRemoteSettingsAction({
        visibleError: 'remoteProjects.host-unavailable',
        dialogErrorContext: null,
        hasRemoteTarget: false,
      }),
    ).toBe(true);

    // Remote browse/add failure while on an active remote target
    expect(
      mod.shouldShowAddProjectRemoteSettingsAction({
        visibleError: 'directoryExplorerDialog.toast.unableToAccessDirectory',
        dialogErrorContext: null,
        hasRemoteTarget: true,
      }),
    ).toBe(true);

    // Local errors must not show remote settings button
    expect(
      mod.shouldShowAddProjectRemoteSettingsAction({
        visibleError: 'directoryExplorerDialog.toast.unableToAccessDirectory',
        dialogErrorContext: null,
        hasRemoteTarget: false,
      }),
    ).toBe(false);
    expect(
      mod.shouldShowAddProjectRemoteSettingsAction({
        visibleError: 'directoryExplorerDialog.toast.failedToSelectDirectory',
        dialogErrorContext: 'picker',
        hasRemoteTarget: false,
      }),
    ).toBe(false);

    // Form validation errors on a remote target are not connection failures
    expect(
      mod.shouldShowAddProjectRemoteSettingsAction({
        visibleError: 'workspace.create.nameRequired',
        dialogErrorContext: null,
        hasRemoteTarget: true,
      }),
    ).toBe(false);
    expect(
      mod.shouldShowAddProjectRemoteSettingsAction({
        visibleError: 'directoryExplorerDialog.toast.selectValidDirectoryPath',
        dialogErrorContext: null,
        hasRemoteTarget: true,
      }),
    ).toBe(false);
  });

  it('wires the error banner settings button to the remote instances settings page', () => {
    expect(paletteSource).toMatch(
      /testID="desktop-add-project-error"[\s\S]*?when=\{showRemoteSettingsAction\(\)\}[\s\S]*?testID="desktop-add-project-open-settings"[\s\S]*?onPress=\{openRemoteInstanceSettings\}[\s\S]*?desktopHostSwitcher\.sshError\.openRemoteSettings/,
    );
    expect(paletteSource).toMatch(
      /function openRemoteInstanceSettings\(\)[\s\S]*?desktopState\.addProjectDialogOpen\.set\(false\)[\s\S]*?desktopOpenSettings\(\{\s*page:\s*'instances'\s*\}\)/,
    );
  });
});

describe('DesktopCommandPalette global search helpers', () => {
  it('resolves focus directory preferring active local session, then draft, active project, and last session', () => {
    const projects = [{ id: 'p1', name: 'Yuri', path: '/workspace/yuri/' }];
    expect(
      mod.resolveDesktopCommandPaletteFocusDirectory({
        activeChat: { kind: 'session', directory: '/workspace/yuri-wt/' },
        draftDirectory: '/workspace/draft',
        activeProjectId: 'p1',
        lastSessionDirectory: '/workspace/last',
        projects,
      }),
    ).toBe('/workspace/yuri-wt');

    // Remote sessions do not leak remote directories into local /api/fs/find
    expect(
      mod.resolveDesktopCommandPaletteFocusDirectory({
        activeChat: { kind: 'session', directory: '/remote/repo', remote: { hostId: 'h1' } },
        draftDirectory: '',
        activeProjectId: 'p1',
        lastSessionDirectory: '/workspace/last',
        projects,
      }),
    ).toBe('/workspace/yuri');

    expect(
      mod.resolveDesktopCommandPaletteFocusDirectory({
        activeChat: null,
        draftDirectory: '',
        activeProjectId: null,
        lastSessionDirectory: '/workspace/last/',
        projects,
      }),
    ).toBe('/workspace/last');
  });

  it('joins relative file search paths against their root directory while preserving absolute paths', () => {
    expect(mod.resolveDesktopFileTabPath('/workspace/yuri/', 'src/app.ts')).toBe('/workspace/yuri/src/app.ts');
    expect(mod.resolveDesktopFileTabPath('/workspace/yuri', '/abs/path/file.ts')).toBe('/abs/path/file.ts');
  });

  it('merges authoritative server session title hits with locally cached matches without duplicating IDs', () => {
    const merged = mod.mergeDesktopSessionHits(
      [{ id: 's1', title: 'VPS Tunnel Setup', directory: '/w', updated: 200 }],
      [
        { id: 's1', title: 'VPS Tunnel Setup', directory: '/w', updated: 200 },
        { id: 's2', title: 'Local vps note', directory: '/w', updated: 100 },
        { id: 's3', title: 'Unrelated', directory: '/w', updated: 300 },
      ],
      'vps',
    );
    expect(merged.map(s => s.id)).toEqual(['s1', 's2']);

    const multi = mod.mergeDesktopSessionHits(
      [],
      [
        { id: 's4', title: 'nsh 双端大搜字号与信息密度', directory: '/w', updated: 400 },
        { id: 's5', title: 'CommandPalette refactor', directory: '/w', updated: 300 },
        { id: 's6', title: 'unrelated thread', directory: '/w', updated: 500 },
      ],
      'nsh 大搜',
    );
    expect(multi.map(s => s.id)).toEqual(['s4']);

    const fuzzy = mod.mergeDesktopSessionHits(
      [],
      [
        { id: 's5', title: 'CommandPalette refactor', directory: '/w', updated: 300 },
        { id: 's6', title: 'unrelated thread', directory: '/w', updated: 500 },
      ],
      'ComandPalete',
    );
    expect(fuzzy.map(s => s.id)).toEqual(['s5']);
  });

  it('resolves worktree focus context and project/branch ownership across linked worktrees and content hits', () => {
    const wtDir = '/Library/Hermesh/worktrees/s_rpmi64k3';
    const yuriProject = { id: 'proj-yuri', name: 'yuri', path: '/Code/github/yuri' };
    const resolver = mod.createDesktopSearchContextResolver({
      projects: [yuriProject],
      localSessions: [
        {
          id: 'ses-active',
          title: '终端实现方案',
          directory: wtDir,
          updated: 500,
          projectID: 'oc-yuri-hash',
        },
      ],
      checkouts: new Map([[wtDir, { path: wtDir, linked: true, branch: 'feat/nsh-desktop' }]]),
      canonicalRoots: new Map([['oc-yuri-hash', '/Code/github/yuri']]),
    });

    const focus = mod.resolveDesktopCommandPaletteFocusContext({
      focusDirectory: wtDir,
      activeChat: { kind: 'session', id: 'ses-active', directory: wtDir },
      activeProjectId: null,
      resolver,
    });
    expect(focus).toEqual({
      directory: wtDir,
      projectId: 'proj-yuri',
      projectPath: '/Code/github/yuri',
      branch: 'feat/nsh-desktop',
    });

    // Content-search hit lacking projectID/metadata still inherits project & branch via directory hint + checkout
    const contentResolved = resolver.resolve({ directory: wtDir, sessionId: 'ses-content-hit' });
    expect(contentResolved).toMatchObject({
      project: yuriProject,
      projectId: 'proj-yuri',
      branch: 'feat/nsh-desktop',
      label: 'yuri',
    });

    // Sibling worktree sharing the same OpenCode projectID resolves to the same Yuri project
    const siblingResolved = resolver.resolve({ directory: '/Code/github/yuri-nsh', projectID: 'oc-yuri-hash' });
    expect(siblingResolved).toMatchObject({
      project: yuriProject,
      projectId: 'proj-yuri',
      label: 'yuri',
    });
  });
});
