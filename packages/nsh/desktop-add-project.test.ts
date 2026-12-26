import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as model from './model';
import { createTestNshRuntime } from './kit/test-signals';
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
  | 'defaultBrowseHighlightIndex'
  | 'mapAddProjectError'
  | 'shouldShowAddProjectRemoteSettingsAction'
  | 'DesktopAddProjectDialog'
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
    './projects-icon': { NativeProjectIcon: noop },
    './projects-presentation': { configuredProjectIcon: noop },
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

  it('defaults browse highlight to the first directory row when available', () => {
    expect(
      mod.defaultBrowseHighlightIndex([
        { type: 'up', key: 'browse:up', name: '..', path: '/Users' },
        { type: 'directory', key: 'dir:/Users/alice/workspace', name: 'workspace', path: '/Users/alice/workspace', alreadyAdded: false },
        { type: 'directory', key: 'dir:/Users/alice/yuri', name: 'yuri', path: '/Users/alice/yuri', alreadyAdded: false },
      ]),
    ).toBe(1);
    expect(
      mod.defaultBrowseHighlightIndex([
        { type: 'up', key: 'browse:up', name: '..', path: '/Users' },
      ]),
    ).toBe(0);
    expect(
      mod.defaultBrowseHighlightIndex([
        { type: 'directory', key: 'dir:/workspace', name: 'workspace', path: '/workspace', alreadyAdded: false },
      ]),
    ).toBe(0);
    expect(mod.defaultBrowseHighlightIndex([])).toBe(0);
  });

  it('wires keymap.bind overFocused navigation instead of dead Input captureKeys in DesktopAddProjectDialog', () => {
    expect(paletteSource).not.toContain('ADD_PROJECT_CAPTURE_KEYS');
    expect(paletteSource).not.toContain('ADD_PROJECT_AUX_CAPTURE_KEYS');
    expect(paletteSource).toMatch(/testID="desktop-add-project-path-input"[\s\S]*?onCompositionChange=/);
    expect(paletteSource).not.toMatch(/testID="desktop-add-project-path-input"[\s\S]*?onKeyDown=/);
  });

  it('selects the first matched directory on path input and handles up/down/enter/mod+enter/escape via keymap.bind', async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(path.join(dir, 'desktop-command-palette.tsx'), 'utf8');
    const compiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.React,
        target: ts.ScriptTarget.ES2023,
      },
    }).outputText;

    const rt = createTestNshRuntime();
    type Binding = {
      key: string;
      handler: () => void;
      options?: Record<string, unknown>;
    };
    const bindings: Binding[] = [];
    const bindKeymap = (
      spec: string | Record<string, () => void>,
      handlerOrOpts?: (() => void) | Record<string, unknown>,
      maybeOpts?: Record<string, unknown>,
    ) => {
      const added: Binding[] = [];
      if (typeof spec === 'string') {
        const b: Binding = {
          key: spec,
          handler: handlerOrOpts as () => void,
          options: maybeOpts,
        };
        bindings.push(b);
        added.push(b);
      } else {
        const opts = handlerOrOpts as Record<string, unknown> | undefined;
        for (const [k, fn] of Object.entries(spec)) {
          const b: Binding = { key: k, handler: fn, options: opts };
          bindings.push(b);
          added.push(b);
        }
      }
      return () => {
        for (const b of added) {
          const idx = bindings.indexOf(b);
          if (idx >= 0) bindings.splice(idx, 1);
        }
      };
    };
    const pressKey = (key: string) => {
      const active = [...bindings].reverse().find(b => b.key === key);
      if (!active) return false;
      active.handler();
      return true;
    };

    const normalize = (p: string) => normalizePath(p) ?? '';
    const projectDirectoryLocation = (input: string, home: string) => {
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

    const inputSig = rt.signal('~/');
    const entriesSig = rt.signal([
      { name: 'alpha', path: '/Users/alice/alpha' },
      { name: 'workspace', path: '/Users/alice/workspace' },
      { name: 'zebra', path: '/Users/alice/zebra' },
    ]);
    const homeSig = rt.signal('/Users/alice');
    const listedPathSig = rt.signal('/Users/alice');
    const workspaceSig = rt.signal(false);
    const cloneSig = rt.signal(false);
    const remoteSig = rt.signal('');
    const workspaceNameSig = rt.signal('');
    const workspacePathsSig = rt.signal<string[]>([]);
    const showHiddenSig = rt.signal(false);
    const pendingSig = rt.signal(false);
    const errorSig = rt.signal('');
    const browseErrorSig = rt.signal('');
    const missingPathSig = rt.signal('');
    const loadingSig = rt.signal(false);
    const navigateSpy = vi.fn((p: string) => {
      inputSig.set(`${normalize(p)}/`);
    });
    const parentSpy = vi.fn(() => {
      inputSig.set('/Users/');
    });
    const addSpy = vi.fn(async (p: string) => ({ id: 'proj_1', path: p }));

    const controller = {
      input: inputSig,
      entries: entriesSig,
      home: homeSig,
      listedPath: listedPathSig,
      loading: loadingSig,
      pending: pendingSig,
      error: errorSig,
      browseError: browseErrorSig,
      missingPath: missingPathSig,
      clone: cloneSig,
      remote: remoteSig,
      identity: rt.signal<string | null>(null),
      identities: () => [],
      workspace: workspaceSig,
      workspaceName: workspaceNameSig,
      workspacePaths: workspacePathsSig,
      showHidden: showHiddenSig,
      machines: () => [],
      machineStep: () => false,
      selectedMachine: () => '',
      remoteTarget: () => null,
      current: () => true,
      location: () => projectDirectoryLocation(inputSig(), homeSig()),
      visibleEntries: () => {
        const loc = projectDirectoryLocation(inputSig(), homeSig());
        if (listedPathSig() !== loc.parent) return [];
        return entriesSig().filter(e => e.name.toLowerCase().startsWith(loc.filter.toLowerCase()));
      },
      edit: (v: string) => {
        inputSig.set(v);
      },
      navigate: navigateSpy,
      parent: parentSpy,
      add: addSpy,
      addWorkspace: async () => undefined,
      canAddWorkspace: () => false,
      discoverMachines: async () => {},
      enterMachine: async () => {},
      chooseMachine: () => {},
      openMachinePicker: () => {},
      toggleWorkspace: () => workspaceSig.set(!workspaceSig()),
      toggleWorkspacePath: () => {},
      loadIdentities: async () => {},
      dispose: () => {},
    };

    const addProjectDialogOpen = rt.signal(true);
    const createElement = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
      type,
      props: props ?? {},
      children,
    });
    type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
    const evalNode = (node: unknown): unknown => {
      if (typeof node === 'function') return evalNode((node as () => unknown)());
      if (Array.isArray(node)) return node.map(evalNode);
      if (node && typeof node === 'object' && 'type' in node) {
        const el = node as Node;
        if (typeof el.type === 'function') {
          return evalNode((el.type as (p: Record<string, unknown>) => unknown)({ ...el.props, children: el.children }));
        }
        return {
          ...el,
          children: el.children.map(evalNode),
        };
      }
      return node;
    };
    const findByTestID = (tree: unknown, testID: string): Node | undefined => {
      if (!tree) return undefined;
      if (Array.isArray(tree)) {
        for (const item of tree) {
          const hit = findByTestID(item, testID);
          if (hit) return hit;
        }
        return undefined;
      }
      if (typeof tree === 'object' && 'props' in tree) {
        const el = tree as Node;
        if (el.props?.testID === testID) return el;
        return findByTestID(el.children, testID);
      }
      return undefined;
    };

    const If = (p: { when: unknown; else?: () => unknown; children?: unknown }) => {
      const ok = typeof p.when === 'function' ? (p.when as () => unknown)() : p.when;
      return ok ? p.children : p.else?.();
    };
    const Each = (p: { of: unknown; children: unknown }) => {
      const items = (typeof p.of === 'function' ? (p.of as () => unknown[])() : p.of) as unknown[];
      const render = (Array.isArray(p.children) ? p.children[0] : p.children) as (
        item: () => unknown,
        idx: () => number,
      ) => unknown;
      return items.map((item, idx) => render(() => item, () => idx));
    };

    const exportsObj: Record<string, unknown> = {};
    const noop = () => {};
    const imports: Record<string, unknown> = {
      './desktop-window-keyboard': { desktopWindowAcceptsKeys: () => true },
      nsh: {
        cleanup: rt.cleanup,
        computed: rt.computed,
        effect: rt.effect,
        keymap: { bind: bindKeymap, label: (k: string) => k },
        platform: { os: 'macos', desktop: true },
        Scroll: 'Scroll',
        signal: rt.signal,
        Text: 'Text',
        untracked: rt.untracked,
        View: 'View',
      },
      'nsh/base': { Button: 'Button', Input: 'Input' },
      './Icon': { Icon: 'Icon' },
      './projects-icon': { NativeProjectIcon: 'NativeProjectIcon' },
      './projects-presentation': { configuredProjectIcon: () => undefined },
      './i18n': { t: (key: string) => key },
      './kit': {
        createActive: () => () => true,
        createScopeLane: () => ({
          lane: () => ({
            current: () => true,
            request: async () => ({ repositories: [{ path: '/recent', branch: 'main' }] }),
          }),
          run: async () => undefined,
        }),
        createStore: <T extends Record<string, unknown>>(initial: T) => {
          const getters = Object.fromEntries(
            Object.entries(initial).map(([k, v]) => [k, rt.signal(v)]),
          ) as { [K in keyof T]: ReturnType<typeof rt.signal<T[K]>> };
          const set = (keyOrPatch: keyof T | Partial<T>, value?: unknown) => {
            if (typeof keyOrPatch === 'object' && keyOrPatch !== null) {
              rt.batch(() => {
                for (const [k, v] of Object.entries(keyOrPatch)) {
                  getters[k as keyof T]?.set(v as T[keyof T]);
                }
              });
            } else {
              getters[keyOrPatch]?.set(value as T[keyof T]);
            }
          };
          return [getters, set];
        },
      },
      './runtime': { native: async () => ({}), bindRemoteRequest: () => async () => ({}) },
      './settings': { SETTINGS_ENTRIES: [] },
      './state': {
        app: { projects: rt.signal([]), sessions: rt.signal([]), connection: rt.signal(null), runtimeScope: () => null },
        loadConnections: async () => {},
        refresh: async () => {},
        switchConnection: async () => {},
        sessionIndexCheckouts: rt.signal(new Map()),
      },
      './model': model,
      './desktop-ssh-panel': { DesktopSshPanel: noop },
      './desktop-window-manager': {
        openNewDesktopWindow: noop,
        switchDesktopWindowConnection: async () => {},
        syncHostPoolFromNative: async () => {},
      },
      './projects-directory': {
        createProjectDirectoryController: () => controller,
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
        useDesktopWindowActions: () => ({
          desktopOpenNewSession: noop,
          desktopOpenSettings: noop,
          desktopState: { addProjectDialogOpen },
        }),
        desktopState: { addProjectDialogOpen },
      },
      './desktop-motion': {
        DESKTOP_BTN_TRANSITION: {},
        DESKTOP_CLOSE_ACTIVE_STYLE: {},
        DESKTOP_GLASS_PILL_ACTIVE_STYLE: {},
        DESKTOP_SOLID_ACTIVE_STYLE: {},
        DesktopModalOverlay: (p: { children: unknown }) => p.children,
        DesktopSpinner: 'DesktopSpinner',
        desktopCloseButtonHoverStyle: () => ({}),
        desktopGlassPillHoverStyle: () => ({}),
        desktopSpringTransition: () => ({}),
      },
      './desktop-theme': {
        cycleDesktopTheme: noop,
        desktopColorWithAlpha: (c: string) => c,
        desktopGlassActiveFill: () => 'ACTIVE_BG',
        desktopGlassDividerColor: () => '',
        desktopGlassHoverFill: () => '',
        desktopGlassInsetFill: () => '',
        desktopGlassModalStyle: () => ({}),
        desktopGlassPopoverStyle: () => ({}),
        desktopPalette: () => ({}),
      },
      './desktop-shortcuts': {
        DesktopKbd: 'DesktopKbd',
        DesktopShortcutComboList: 'DesktopShortcutComboList',
        DesktopShortcutKbd: 'DesktopShortcutKbd',
      },
      './desktop-shortcut-registry': {
        desktopShortcutDisplayCombos: () => [],
        desktopShortcutOverrides: () => ({}),
        formatDesktopShortcutDisplay: () => '',
        getEffectiveDesktopShortcutCombo: () => '',
      },
      './settings-entries': { SETTINGS_ENTRIES: [] },
      './settings-search-core': { settingsSearchItems: [] },
    };

    vm.runInNewContext(compiled, {
      exports: exportsObj,
      React: { createElement },
      If,
      Each,
      require: (id: string) => {
        if (!(id in imports)) throw new Error(`Unexpected import: ${id}`);
        return imports[id];
      },
      console,
    });

    const Dialog = exportsObj.DesktopAddProjectDialog as () => unknown;
    const rawTree = Dialog();

    const rowBg = (key: string) => {
      const tree = evalNode(rawTree);
      const row = findByTestID(tree, `desktop-add-project-row:${key}`);
      expect(row).toBeDefined();
      return row?.props;
    };
    const rowParent = (key: string) => {
      const tree = evalNode(rawTree);
      const findParentOfRow = (node: unknown): Node | undefined => {
        if (!node || typeof node !== 'object') return undefined;
        if (Array.isArray(node)) {
          for (const c of node) {
            const hit = findParentOfRow(c);
            if (hit) return hit;
          }
          return undefined;
        }
        const el = node as Node;
        if (Array.isArray(el.children) && el.children.some(c => (c as Node)?.props?.testID === `desktop-add-project-row:${key}`)) {
          return el;
        }
        return findParentOfRow(el.children);
      };
      return findParentOfRow(tree);
    };
    const isRowHighlighted = (key: string) => {
      const parent = rowParent(key);
      return (parent?.props?.style as { backgroundColor?: string } | undefined)?.backgroundColor === 'ACTIVE_BG';
    };

    // Initial load: first directory (`alpha`) is highlighted, NOT `..`
    expect(rowBg('browse:up')).toBeDefined();
    expect(isRowHighlighted('browse:up')).toBe(false);
    expect(isRowHighlighted('dir:/Users/alice/alpha')).toBe(true);

    // Keymap bindings must use overFocused: true so native Input firstResponder does not swallow them
    expect(bindings.find(b => b.key === 'down')?.options).toMatchObject({ when: 'always', repeat: true, overFocused: true });
    expect(bindings.find(b => b.key === 'up')?.options).toMatchObject({ when: 'always', repeat: true, overFocused: true });
    expect(bindings.find(b => b.key === 'enter')?.options).toMatchObject({ when: 'always', overFocused: true });

    // Typing `~/works` selects the first matched directory (`workspace`), not `..`
    const pathInput = findByTestID(evalNode(rawTree), 'desktop-add-project-path-input')!;
    (pathInput.props.onChange as (e: { value: string }) => void)({ value: '~/works' });
    expect(isRowHighlighted('browse:up')).toBe(false);
    expect(isRowHighlighted('dir:/Users/alice/workspace')).toBe(true);

    // Reset back to `~/` and test Up/Down + reveal + Enter
    (pathInput.props.onChange as (e: { value: string }) => void)({ value: '~/' });
    expect(isRowHighlighted('dir:/Users/alice/alpha')).toBe(true);

    const workspaceParent = rowParent('dir:/Users/alice/workspace')!;
    const revealSpy = vi.fn();
    (workspaceParent.props.ref as (n: unknown) => void)({ reveal: revealSpy });

    (pathInput.props.onChange as (e: { value: string }) => void)({ value: '~/works' });
    expect(revealSpy).toHaveBeenCalledWith({ vertical: 'nearest', animated: false });
    (pathInput.props.onChange as (e: { value: string }) => void)({ value: '~/' });
    revealSpy.mockClear();

    expect(pressKey('down')).toBe(true);
    expect(isRowHighlighted('dir:/Users/alice/workspace')).toBe(true);
    expect(revealSpy).toHaveBeenCalledWith({ vertical: 'nearest', animated: false });

    // Enter navigates into highlighted `workspace`
    expect(pressKey('enter')).toBe(true);
    expect(navigateSpy).toHaveBeenCalledWith('/Users/alice/workspace');

    // Up reaches `..`, Enter invokes parent()
    (pathInput.props.onChange as (e: { value: string }) => void)({ value: '~/' });
    expect(pressKey('up')).toBe(true);
    expect(isRowHighlighted('browse:up')).toBe(true);
    expect(pressKey('enter')).toBe(true);
    expect(parentSpy).toHaveBeenCalledTimes(1);

    // Recent repositories arrive asynchronously. Expanding folders transfers the active selection.
    (pathInput.props.onChange as (e: { value: string }) => void)({ value: '~/' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(pressKey('down')).toBe(true);
    expect(isRowHighlighted('dir:/Users/alice/alpha')).toBe(false);
    expect(isRowHighlighted('dir:/Users/alice/workspace')).toBe(false);
    const toggle = findByTestID(rawTree, 'desktop-add-project-toggle-folders')!;
    (toggle.props.onPress as () => void)();
    expect(isRowHighlighted('dir:/Users/alice/alpha')).toBe(true);
    navigateSpy.mockClear();
    expect(pressKey('down')).toBe(true);
    expect(isRowHighlighted('dir:/Users/alice/workspace')).toBe(true);
    expect(pressKey('enter')).toBe(true);
    expect(navigateSpy).toHaveBeenCalledWith('/Users/alice/workspace');
    expect(addSpy).not.toHaveBeenCalled();

    // Unmatched filter falls back to `..` (index 0)
    (pathInput.props.onChange as (e: { value: string }) => void)({ value: '~/nope' });
    expect(isRowHighlighted('browse:up')).toBe(true);

    // IME composition suspends keymap interception, and blur/end restores it
    (pathInput.props.onCompositionChange as (e: { composing: boolean }) => void)({ composing: true });
    expect(pressKey('down')).toBe(false);
    expect(pressKey('enter')).toBe(false);
    (pathInput.props.onCompositionChange as (e: { composing: boolean }) => void)({ composing: false });
    expect(pressKey('mod+enter')).toBe(true);
    expect(addSpy).toHaveBeenCalledWith('/Users/alice/nope', { clone: false, quick: false });

    // Escape closes dialog
    expect(pressKey('escape')).toBe(true);
    expect(addProjectDialogOpen()).toBe(false);

    // Auxiliary input focus keeps mod+enter/escape while yielding up/down/enter
    rt.disposeAll();
    bindings.length = 0;
    workspaceSig.set(true);
    addProjectDialogOpen.set(true);
    const wsTree = evalNode(Dialog());
    const wsNameInput = findByTestID(wsTree, 'desktop-add-project-workspace-name')!;
    expect(wsNameInput).toBeDefined();
    (wsNameInput.props.onFocus as () => void)();
    expect(pressKey('down')).toBe(false);
    expect(pressKey('enter')).toBe(false);
    expect(bindings.some(b => b.key === 'mod+enter')).toBe(true);
    expect(bindings.some(b => b.key === 'escape')).toBe(true);
    (wsNameInput.props.onBlur as () => void)();
    expect(pressKey('down')).toBe(true);

    rt.disposeAll();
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
