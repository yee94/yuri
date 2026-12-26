import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';

type Element = { type: unknown; props: Record<string, unknown>; children: unknown[] };
type RequestCall = { path: string; method: string; body?: unknown };

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

function createFilesTreeFixture(options: {
  entriesByDir?: Record<string, Array<{ name: string; path: string; isDirectory: boolean }>>;
  findResults?: Array<{ path: string; relativePath: string; type: 'file' | 'directory' }>;
  confirmAction?: string;
} = {}) {
  const entriesByDir: Record<string, Array<{ name: string; path: string; isDirectory: boolean }>> = {
    '/repo': [
      { name: 'src', path: '/repo/src', isDirectory: true },
      { name: 'node_modules', path: '/repo/node_modules', isDirectory: true },
      { name: 'README.md', path: '/repo/README.md', isDirectory: false },
    ],
    '/repo/src': [
      { name: 'index.ts', path: '/repo/src/index.ts', isDirectory: false },
    ],
    '/repo/node_modules': [
      { name: 'pkg', path: '/repo/node_modules/pkg', isDirectory: true },
    ],
    ...options.entriesByDir,
  };

  const requests: RequestCall[] = [];
  const openedTabs: Array<Record<string, unknown>> = [];
  const closedTabs: string[] = [];
  const toasts: Array<{ title: string; kind: string }> = [];
  const copied: string[] = [];
  let gitBumps = 0;
  let lastPopupItems: Array<Record<string, unknown>> = [];
  const scheduledTimers: Array<() => void> = [];

  let currentObserver: (() => void) | null = null;
  let trackingSuspended = false;
  const signal = <T>(initial: T) => {
    let value = initial;
    const subs = new Set<() => void>();
    return Object.assign(
      () => {
        if (currentObserver && !trackingSuspended) subs.add(currentObserver);
        return value;
      },
      {
        set: (next: T) => {
          if (Object.is(value, next)) return;
          value = next;
          for (const run of [...subs]) run();
        },
      },
    );
  };
  const runEffect = (fn: () => void) => {
    const runner = () => {
      const prev = currentObserver;
      currentObserver = runner;
      try { fn(); } finally { currentObserver = prev; }
    };
    runner();
  };
  const untracked = <T>(fn: () => T): T => {
    const prev = trackingSuspended;
    trackingSuspended = true;
    try { return fn(); } finally { trackingSuspended = prev; }
  };
  const h = (type: unknown, props: Element['props'] | null, ...children: unknown[]): Element => ({
    type,
    props: props ?? {},
    children,
  });

  const createStore = <T extends Record<string, unknown>>(initial: T) => {
    const entries = Object.fromEntries(
      Object.keys(initial).map(key => [key, signal(initial[key])]),
    ) as Record<string, ReturnType<typeof signal>>;
    const set = (keyOrPatch: string | Partial<T>, value?: unknown) => {
      if (typeof keyOrPatch === 'string') {
        const cur = entries[keyOrPatch]?.();
        entries[keyOrPatch]?.set(typeof value === 'function' ? (value as (prev: unknown) => unknown)(cur) : value);
      } else {
        for (const [k, v] of Object.entries(keyOrPatch)) entries[k]?.set(v);
      }
    };
    return [entries, set];
  };

  const createKeySet = <K extends string = string>(initial: K[] = []) => {
    const set = new Set<K>(initial);
    const version = signal(0);
    return {
      has: (k: K) => { version(); return set.has(k); },
      peekHas: (k: K) => set.has(k),
      size: () => { version(); return set.size; },
      values: () => { version(); return set.values(); },
      add: (k: K) => { set.add(k); version.set(version() + 1); },
      delete: (k: K) => { set.delete(k); version.set(version() + 1); },
      clear: () => { set.clear(); version.set(version() + 1); },
    };
  };

  const request = async (reqPath: string, method = 'GET', body?: unknown) => {
    requests.push({ path: reqPath, method, body });
    if (reqPath.startsWith('/api/fs/list?')) {
      const url = new URL(`http://local${reqPath}`);
      const dir = url.searchParams.get('path') ?? '';
      return { entries: entriesByDir[dir] ?? [] };
    }
    if (reqPath.startsWith('/api/fs/find?')) {
      return {
        files: options.findResults ?? [
          { path: '/repo/src/index.ts', relativePath: 'src/index.ts', type: 'file' },
        ],
      };
    }
    if (reqPath === '/api/fs/write' && method === 'POST') {
      const p = String((body as Record<string, unknown>).path);
      const parent = p.slice(0, p.lastIndexOf('/'));
      const name = p.slice(p.lastIndexOf('/') + 1);
      entriesByDir[parent] = [...(entriesByDir[parent] ?? []), { name, path: p, isDirectory: false }];
      return { success: true, path: p };
    }
    if (reqPath === '/api/fs/mkdir' && method === 'POST') {
      const p = String((body as Record<string, unknown>).path);
      const parent = p.slice(0, p.lastIndexOf('/'));
      const name = p.slice(p.lastIndexOf('/') + 1);
      entriesByDir[parent] = [...(entriesByDir[parent] ?? []), { name, path: p, isDirectory: true }];
      entriesByDir[p] = [];
      return { success: true, path: p };
    }
    if (reqPath === '/api/fs/rename' && method === 'POST') {
      const oldPath = String((body as Record<string, unknown>).oldPath);
      const newPath = String((body as Record<string, unknown>).newPath);
      const parent = oldPath.slice(0, oldPath.lastIndexOf('/'));
      const nextName = newPath.slice(newPath.lastIndexOf('/') + 1);
      entriesByDir[parent] = (entriesByDir[parent] ?? []).map(item =>
        item.path === oldPath ? { ...item, path: newPath, name: nextName } : item,
      );
      return { success: true, path: newPath };
    }
    if (reqPath === '/api/fs/delete' && method === 'POST') {
      const p = String((body as Record<string, unknown>).path);
      const parent = p.slice(0, p.lastIndexOf('/'));
      entriesByDir[parent] = (entriesByDir[parent] ?? []).filter(item => item.path !== p);
      return { success: true, path: p };
    }
    return { success: true };
  };

  let mountedRootData: ReturnType<typeof signal<unknown>> | null = null;
  let rootInitialized = false;
  let lastRootRefetch: (() => Promise<void>) | null = null;
  const createQuery = <T>(config: {
    initialData?: T;
    queryFn: (ctx: { request: typeof request }) => Promise<T>;
  }) => {
    if (!mountedRootData) mountedRootData = signal<unknown>(config.initialData);
    const data = mountedRootData as ReturnType<typeof signal<T>>;
    const refetch = async () => {
      const next = await config.queryFn({ request });
      data.set(next);
    };
    lastRootRefetch = refetch;
    if (!rootInitialized) {
      rootInitialized = true;
      void refetch();
    }
    return {
      data,
      isFetching: () => false,
      error: () => null,
      refetch,
    };
  };

  const contextTabs = signal<Array<{ id: string; kind: string; path: string }>>([
    { id: 'file:/repo/README.md', kind: 'file', path: '/repo/README.md' },
  ]);

  const palette = {
    dark: true,
    background: '#151515',
    foreground: '#f0f0f0',
    mutedForeground: '#888888',
    divider: '#333333',
    hover: '#222222',
    selection: '#2b2b2b',
    buttonSolid: '#333333',
    buttonSolidHover: '#444444',
    error: '#c66767',
  };

  const imports: Record<string, unknown> = {
    nsh: {
      batch: (fn: () => void) => fn(),
      Clipboard: { writeText: async (v: string) => { copied.push(v); } },
      computed: (fn: () => unknown) => fn,
      effect: runEffect,
      List: 'List',
      platform: { os: 'macos', desktop: true },
      Text: 'Text',
      untracked,
      View: 'View',
    },
    'nsh/base': { Button: 'Button', Input: 'Input' },
    'nsh/desktop': {
      isAvailable: true,
      Menu: {
        popup: async (items: Array<Record<string, unknown> | false | null | undefined>) => {
          lastPopupItems = items.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object');
        },
      },
    },
    '../ui/src/components/icon/sprite': {
      iconSpriteData: {
        edit: '<path d="M0 0"/>',
        'file-copy': '<path d="M0 0"/>',
        'file-copy-2': '<path d="M0 0"/>',
        'folder-received': '<path d="M0 0"/>',
        'file-add': '<path d="M0 0"/>',
        'folder-add': '<path d="M0 0"/>',
        'delete-bin': '<path d="M0 0"/>',
      },
    },
    './confirm-dialog': {
      showNativeConfirm: async () => ({ action: options.confirmAction ?? 'delete' }),
    },
    './desktop-motion': {
      DESKTOP_BTN_TRANSITION: {},
      DESKTOP_GLASS_PILL_ACTIVE_STYLE: {},
      DESKTOP_ICON_SPRING_ACTIVE_STYLE: {},
      DESKTOP_SOLID_ACTIVE_STYLE: {},
      DesktopModalOverlay: 'DesktopModalOverlay',
      DesktopSpinner: 'DesktopSpinner',
      desktopGlassPillHoverStyle: () => ({}),
      desktopIconSpringHoverStyle: () => ({}),
      desktopSpringTransition: () => ({}),
    },
    './desktop-state': {
      desktopScopedTabId: (id: string) => id,
      useDesktopWindowActions: () => imports['./desktop-state'],
      desktopBumpGitStatus: () => { gitBumps += 1; },
      desktopCloseContextTab: (id: string) => { closedTabs.push(id); },
      desktopOpenContextTab: (tab: Record<string, unknown>) => { openedTabs.push(tab); },
      desktopShowToast: (title: string, kind: string) => { toasts.push({ title, kind }); },
      desktopState: {
        activeChat: () => null,
        activeContextTabId: () => 'file:/repo/README.md',
        contextTabs,
      },
    },
    './desktop-file-preview': {
      isDesktopLocalMachineConnection: () => true,
    },
    './desktop-theme': {
      desktopGlassDividerColor: () => '#333333',
      desktopGlassInsetFill: () => '#1f1f1f',
      desktopGlassModalStyle: () => ({}),
      desktopPalette: () => palette,
    },
    './file-type-icon': { NativeFileTypeIcon: 'NativeFileTypeIcon' },
    './projects-collapsible': { projectChevronStyle: () => ({}) },
    './session-list-motion': {
      createSessionListMotion: <T,>(motion: { items: () => readonly T[]; keyOf: (item: T) => string }) => ({
        get entries() {
          return () => motion.items().map(item => ({ key: motion.keyOf(item), item, exiting: false }));
        },
      }),
      SessionListAnimatedRow: (props: { children: unknown }) => props.children,
    },
    './Icon': { Icon: 'Icon' },
    './i18n': { t: (key: string) => key },
    './kit': {
      createKeySet,
      createQuery,
      createScopeLane: () => ({
        identityKey: 'local',
        lane: () => ({ current: () => true, request }),
      }),
      createStore,
      createTimeout: () => ({
        schedule: (fn: () => void) => { scheduledTimers.push(fn); },
        clear: () => { scheduledTimers.length = 0; },
      }),
      queryClient: {
        invalidateQueries: () => {},
        fetch: async (_key: unknown, fn: () => Promise<unknown>) => fn(),
      },
    },
    './model': {
      list: (v: unknown) => (Array.isArray(v) ? v : []),
      record: (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}),
      text: (v: unknown) => (typeof v === 'string' ? v : ''),
    },
    './runtime': {
      native: async () => ({}),
    },
    './state': {
      app: { connection: () => ({ id: 'local', url: 'http://127.0.0.1:41234', transport: 'direct' }) },
    },
  };

  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'desktop-files-tree.tsx');
  const lazyIf: ts.TransformerFactory<ts.SourceFile> = context => sourceFile => {
    const visit = (node: ts.Node): ts.Node => {
      if (ts.isJsxElement(node) && ts.isIdentifier(node.openingElement.tagName) && node.openingElement.tagName.text === 'If') {
        const props = node.openingElement.attributes.properties.map(attr => {
          if (ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name) && attr.name.text === 'when' && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
            const body = ts.visitNode(attr.initializer.expression, visit) as ts.Expression;
            return context.factory.updateJsxAttribute(
              attr,
              attr.name,
              context.factory.createJsxExpression(undefined, context.factory.createArrowFunction(undefined, undefined, [], undefined, undefined, body)),
            );
          }
          return ts.visitNode(attr, visit) as ts.JsxAttributeLike;
        });
        const opening = context.factory.updateJsxOpeningElement(node.openingElement, node.openingElement.tagName, node.openingElement.typeArguments, context.factory.createJsxAttributes(props));
        const children = node.children.map(child => ts.visitNode(child, visit) as ts.JsxChild);
        return context.factory.updateJsxElement(node, opening, children, node.closingElement);
      }
      return ts.visitEachChild(node, visit, context);
    };
    return ts.visitNode(sourceFile, visit) as ts.SourceFile;
  };

  const javascript = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'Fragment' },
    transformers: { before: [lazyIf] },
  }).outputText;

  const exports: Record<string, unknown> = {};
  const expand = (value: unknown): Element[] => {
    if (Array.isArray(value)) return value.flatMap(expand);
    if (typeof value === 'function') return expand((value as () => unknown)());
    if (!value || typeof value !== 'object' || !('type' in value)) return [];
    const element = value as Element;
    if (element.type === 'If') {
      const when = typeof element.props.when === 'function' ? (element.props.when as () => unknown)() : element.props.when;
      return when ? element.children.flatMap(expand) : expand(element.props.else);
    }
    if (element.type === 'List') {
      const items = Array.isArray(element.props.each) ? element.props.each : [];
      const render = element.children[0] as ((item: () => unknown) => unknown) | undefined;
      return [element, ...(render ? items.flatMap(item => expand(render(() => item))) : [])];
    }
    if (element.type === 'DesktopModalOverlay') {
      const open = typeof element.props.open === 'function' ? (element.props.open as () => unknown)() : element.props.open;
      return open ? [element, ...element.children.flatMap(expand)] : [element];
    }
    if (typeof element.type === 'function') {
      return expand((element.type as (props: Record<string, unknown>) => unknown)({ ...element.props, children: element.children }));
    }
    return [element, ...element.children.flatMap(expand)];
  };

  vm.runInNewContext(javascript, {
    exports,
    require: (name: string) => {
      if (!(name in imports)) throw new Error(`Unbound files-tree import: ${name}`);
      return imports[name];
    },
    h,
    Fragment: 'Fragment',
    If: 'If',
  });

  // Mount once, then re-expand the component via reactive getter by keeping store instance alive.
  const Component = exports.DesktopFilesTreePane as (props: { directory: string }) => Element;
  let capturedStore: unknown = null;
  const origCreateStore = imports['./kit'] as Record<string, unknown>;
  const rawCreateStore = origCreateStore.createStore as typeof createStore;
  origCreateStore.createStore = <T extends Record<string, unknown>>(init: T) => {
    if (!capturedStore) capturedStore = rawCreateStore(init);
    return capturedStore;
  };
  let capturedExpanded: ReturnType<typeof createKeySet<string>> | null = null;
  const rawCreateKeySet = origCreateStore.createKeySet as typeof createKeySet;
  let keySetCall = 0;
  origCreateStore.createKeySet = <K extends string = string>(init?: K[]) => {
    const idx = keySetCall++ % 3;
    if (idx === 0) {
      if (!capturedExpanded) capturedExpanded = rawCreateKeySet(init) as ReturnType<typeof createKeySet<string>>;
      return capturedExpanded;
    }
    return rawCreateKeySet(init);
  };

  const renderNodes = () => {
    keySetCall = 0;
    return expand(Component({ directory: '/repo' }));
  };

  return {
    exports,
    renderNodes,
    requests,
    openedTabs,
    closedTabs,
    toasts,
    copied,
    gitBumps: () => gitBumps,
    lastPopupItems: () => lastPopupItems,
    flushSearchTimers: () => {
      const fns = scheduledTimers.splice(0);
      for (const fn of fns) fn();
    },
    refetchRoot: () => lastRootRefetch?.(),
  };
}

describe('DesktopFilesTreePane Electron feature parity', () => {
  test('validates relative file/folder path joins and relative display paths safely', () => {
    const f = createFilesTreeFixture();
    const join = f.exports.joinRelativeFsPath as (base: string, raw: string) => string | null;
    const rel = f.exports.relativeFsDisplayPath as (root: string, target: string) => string;

    expect(join('/repo', 'notes.md')).toBe('/repo/notes.md');
    expect(join('/repo/', 'src/utils/helper.ts')).toBe('/repo/src/utils/helper.ts');
    expect(join('/repo', '../escape.ts')).toBeNull();
    expect(join('/repo', '   ')).toBeNull();
    expect(rel('/repo', '/repo/src/index.ts')).toBe('src/index.ts');
    expect(rel('/repo/', '/repo')).toBe('');
  });

  test('renders search + 4 header action buttons (new file, new folder, refresh, expand/collapse) with tooltips', async () => {
    const f = createFilesTreeFixture();
    f.renderNodes();
    await settle();
    const nodes = f.renderNodes();

    const byId = (id: string) => nodes.find(node => node.props.testID === id);
    expect(byId('desktop-files-search')).toBeDefined();
    expect(byId('desktop-files-new-file')?.props.tooltip).toBe('filesView.tree.actions.newFileTitle');
    expect(byId('desktop-files-new-folder')?.props.tooltip).toBe('filesView.tree.actions.newFolderTitle');
    expect(byId('desktop-files-refresh')?.props.tooltip).toBe('filesView.tree.actions.refreshTitle');
    expect(byId('desktop-files-toggle-expand')?.props.tooltip).toBe('sidebarFilesTree.actions.expandAllTitle');
  });

  test('creates a new file and a new folder via modal dialog, opens created file, and bumps git status', async () => {
    const f = createFilesTreeFixture();
    f.renderNodes();
    await settle();

    // Open New File dialog from header button
    let nodes = f.renderNodes();
    const newFileBtn = nodes.find(node => node.props.testID === 'desktop-files-new-file')!;
    (newFileBtn.props.onPress as () => void)();

    nodes = f.renderNodes();
    const input = nodes.find(node => node.props.testID === 'desktop-files-dialog-input')!;
    (input.props.onChange as (e: { value: string }) => void)({ value: 'hello.ts' });

    nodes = f.renderNodes();
    const confirm = nodes.find(node => node.props.testID === 'desktop-files-dialog-confirm')!;
    (confirm.props.onPress as () => void)();
    await settle();

    expect(f.requests.some(r => r.path === '/api/fs/write' && r.method === 'POST' && (r.body as Record<string, unknown>).path === '/repo/hello.ts')).toBe(true);
    expect(f.openedTabs.some(tab => tab.path === '/repo/hello.ts')).toBe(true);
    expect(f.gitBumps()).toBe(1);

    // Open New Folder dialog from header button
    nodes = f.renderNodes();
    const newFolderBtn = nodes.find(node => node.props.testID === 'desktop-files-new-folder')!;
    (newFolderBtn.props.onPress as () => void)();

    nodes = f.renderNodes();
    const folderInput = nodes.find(node => node.props.testID === 'desktop-files-dialog-input')!;
    (folderInput.props.onChange as (e: { value: string }) => void)({ value: 'docs' });

    nodes = f.renderNodes();
    const folderConfirm = nodes.find(node => node.props.testID === 'desktop-files-dialog-confirm')!;
    (folderConfirm.props.onPress as () => void)();
    await settle();

    expect(f.requests.some(r => r.path === '/api/fs/mkdir' && r.method === 'POST' && (r.body as Record<string, unknown>).path === '/repo/docs')).toBe(true);
  });

  test('expands all non-ignored directories and collapses them back', async () => {
    const f = createFilesTreeFixture();
    f.renderNodes();
    await settle();

    let nodes = f.renderNodes();
    const toggleBtn = nodes.find(node => node.props.testID === 'desktop-files-toggle-expand')!;
    (toggleBtn.props.onPress as () => void)();
    await settle();

    // Expanded /repo/src (showing index.ts), skipped node_modules.
    nodes = f.renderNodes();
    const texts = nodes.filter(node => node.type === 'Text').map(node => node.children.join(''));
    expect(texts).toContain('index.ts');
    expect(f.requests.some(r => r.path.includes('node_modules'))).toBe(false);
    expect(nodes.find(node => node.props.testID === 'desktop-files-toggle-expand')?.props.tooltip).toBe('sidebarFilesTree.actions.collapseAllTitle');

    // Collapse all
    const collapseBtn = nodes.find(node => node.props.testID === 'desktop-files-toggle-expand')!;
    (collapseBtn.props.onPress as () => void)();
    nodes = f.renderNodes();
    const collapsedTexts = nodes.filter(node => node.type === 'Text').map(node => node.children.join(''));
    expect(collapsedTexts).not.toContain('index.ts');
  });

  test('searches workspace files via /api/fs/find and supports context menu copy/delete', async () => {
    const f = createFilesTreeFixture();
    f.renderNodes();
    await settle();

    // Trigger workspace search
    let nodes = f.renderNodes();
    const searchInput = nodes.find(node => node.props.testID === 'desktop-files-search')!;
    (searchInput.props.onChange as (e: { value: string }) => void)({ value: 'index' });
    f.flushSearchTimers();
    await settle();

    nodes = f.renderNodes();
    expect(f.requests.some(r => r.path.startsWith('/api/fs/find?') && r.path.includes('query=index'))).toBe(true);
    expect(nodes.find(node => node.props.testID === 'desktop-files-search-results')).toBeDefined();

    // Clear search
    const clearBtn = nodes.find(node => node.props.testID === 'desktop-files-search-clear')!;
    (clearBtn.props.onPress as () => void)();
    nodes = f.renderNodes();
    expect(nodes.find(node => node.props.testID === 'desktop-files-list')).toBeDefined();

    // Right-click README.md row -> test copy relative path & delete
    const readmeBtn = nodes.find(node => node.type === 'Button' && node.children.some(c => typeof c === 'object' && c !== null && 'children' in c && (c as Element).children.join('') === 'README.md'))!;
    (readmeBtn.props.onContextMenu as (e: { pagePosition: { x: number; y: number } }) => void)({ pagePosition: { x: 10, y: 10 } });

    const menuItems = f.lastPopupItems();
    const copyRel = menuItems.find(item => item.label === 'filesView.tree.menu.copyRelativePath');
    expect(copyRel).toBeDefined();
    (copyRel!.onSelect as () => void)();
    await settle();
    expect(f.copied).toEqual(['README.md']);

    const delItem = menuItems.find(item => item.label === 'sidebarFilesTree.menu.delete');
    expect(delItem).toBeDefined();
    (delItem!.onSelect as () => void)();
    await settle();
    expect(f.requests.some(r => r.path === '/api/fs/delete' && (r.body as Record<string, unknown>).path === '/repo/README.md')).toBe(true);
    expect(f.closedTabs).toContain('file:/repo/README.md');
  });
});
