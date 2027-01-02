import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestNshRuntime } from './kit/test-signals';

type ElementNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function transpile(file: string): string {
  const full = path.join(path.dirname(fileURLToPath(import.meta.url)), file);
  return ts.transpileModule(readFileSync(full, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'h',
      jsxFragmentFactory: 'Fragment',
    },
  }).outputText;
}

function loadCollapsibleModule(reduced: () => boolean) {
  const rt = createTestNshRuntime();
  const h = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): ElementNode => ({
    type, props: props ?? {}, children,
  });
  const Fragment = 'Fragment';
  const nsh = {
    ...rt,
    View: 'View',
    reduceMotion: reduced,
  };
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const kitModules: Record<string, unknown> = {};
  const kitRequire = (id: string) => id in kitModules ? kitModules[id] : id === 'nsh' ? nsh : {};
  const primitivesOut = {};
  const primitivesSrc = readFileSync(path.join(baseDir, 'kit/primitives.ts'), 'utf8');
  vm.runInNewContext(
    ts.transpileModule(primitivesSrc, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText,
    { exports: primitivesOut, require: kitRequire, Date, setTimeout, clearTimeout, setInterval, clearInterval, console },
  );
  kitModules['./primitives'] = primitivesOut;

  const exports: Record<string, unknown> = {};
  vm.runInNewContext(transpile('projects-collapsible.tsx'), {
    exports,
    h,
    Fragment,
    If: 'If',
    require: (id: string) => {
      if (id === 'nsh') return nsh;
      if (id === './kit') return { createTimeout: (primitivesOut as { createTimeout: unknown }).createTimeout };
      throw new Error(`Unexpected require: ${id}`);
    },
    setTimeout,
    clearTimeout,
  });
  return {
    rt,
    mod: exports as {
      PROJECTS_COLLAPSE_SPRING: { type: 'spring'; stiffness: number; damping: number; mass: number };
      PROJECTS_COLLAPSE_SETTLE_MS: number;
      projectChevronStyle: (expanded: boolean, animate?: boolean) => Record<string, unknown>;
      ProjectsCollapsible: (props: {
        expanded: () => boolean;
        animateToken?: () => number;
        radius?: number;
        style?: () => Record<string, unknown> | undefined;
        children: () => unknown;
      }) => ElementNode;
    },
  };
}

describe('ProjectsCollapsible', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('animates user-initiated collapse/expand, defers unmount until settle, and cancels unmount on mid-flight interrupt', () => {
    vi.useFakeTimers();
    const { rt, mod } = loadCollapsibleModule(() => false);
    const expanded = rt.signal(true);
    const animateToken = rt.signal(0);
    const animateLayout = vi.fn();
    let childMounts = 0;

    const tree = mod.ProjectsCollapsible({
      expanded,
      animateToken,
      radius: 24,
      children: () => { childMounts++; return { type: 'Child', props: {}, children: [] }; },
    });

    (tree.props.ref as (node: { animateLayout: typeof animateLayout }) => void)({ animateLayout });
    const ifNode = tree.children[0] as ElementNode;
    expect(ifNode.props.when).toBe(true);
    expect(animateLayout).not.toHaveBeenCalled();

    // User collapses: animates layout immediately, keeps children mounted until settle.
    rt.batch(() => {
      animateToken.set(1);
      expanded.set(false);
    });
    expect(animateLayout).toHaveBeenCalledTimes(1);
    expect(animateLayout).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'bezier', duration: 160 }));

    vi.advanceTimersByTime(100);
    // Interrupt mid-flight: re-expand before settle timer fires.
    rt.batch(() => {
      animateToken.set(2);
      expanded.set(true);
    });
    expect(animateLayout).toHaveBeenCalledTimes(2);
    expect(animateLayout).toHaveBeenLastCalledWith(mod.PROJECTS_COLLAPSE_SPRING);

    // Advance past original settle time: cancelled timer must not unmount or trigger extra animations.
    vi.advanceTimersByTime(mod.PROJECTS_COLLAPSE_SETTLE_MS + 100);
    expect(animateLayout).toHaveBeenCalledTimes(2);
    expect(childMounts).toBe(1);

    // Collapse again and let settle timer finish.
    rt.batch(() => {
      animateToken.set(3);
      expanded.set(false);
    });
    expect(animateLayout).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(160);
    expect(vi.getTimerCount()).toBe(0);

    rt.disposeAll();
  });

  it('commits async restores and reduced-motion toggles without calling animateLayout', () => {
    vi.useFakeTimers();
    let reduced = false;
    const { rt, mod } = loadCollapsibleModule(() => reduced);
    const expanded = rt.signal(true);
    const animateToken = rt.signal(0);
    const animateLayout = vi.fn();

    const tree = mod.ProjectsCollapsible({
      expanded,
      animateToken,
      children: () => null,
    });
    (tree.props.ref as (node: { animateLayout: typeof animateLayout }) => void)({ animateLayout });

    // Async storage/Hub restore changes expanded without incrementing animateToken: no animation.
    expanded.set(false);
    expect(animateLayout).not.toHaveBeenCalled();

    // Reduced motion enabled: even user-triggered toggle must not animate.
    reduced = true;
    rt.batch(() => {
      animateToken.set(1);
      expanded.set(true);
    });
    expect(animateLayout).not.toHaveBeenCalled();
    expect(mod.projectChevronStyle(true, true)).toEqual({ transform: [{ rotate: '0deg' }] });

    reduced = false;
    expect(mod.projectChevronStyle(false, true)).toMatchObject({
      transform: [{ rotate: '-90deg' }],
      transitionProperty: 'transform',
    });
    expect(mod.projectChevronStyle(false, false)).toEqual({ transform: [{ rotate: '-90deg' }] });

    rt.disposeAll();
  });
});

describe('createRemoteProjectsList optimistic fine-grained collapse', () => {
  it('updates only the toggled project synchronously before PUT resolves, avoids global catalog churn, handles rapid toggles, and rolls back on failure', async () => {
    const rt = createTestNshRuntime();
    const baseDir = path.dirname(fileURLToPath(import.meta.url));
    const catalogMod = await import('./projects-remote-catalog');
    const pathNorm = await import('../ui/src/lib/pathNormalization');
    const projectOrder = await import('../ui/src/lib/projectOrder');

    const pendingPuts: Array<{ body: unknown; resolve: (value: unknown) => void; reject: (err: unknown) => void }> = [];
    let hubLayout = { hubId: 'hub-1', order: ['p1', 'p2', 'r1'], collapsed: { p1: false, p2: false, r1: false } };

    const request = vi.fn((reqPath: string, method = 'GET', body?: unknown) => {
      if (reqPath === '/api/hosts') {
        return Promise.resolve({
          supported: true,
          hubId: 'hub-1',
          hosts: [{ id: 'h1', name: 'Remote', source: 'relay', state: 'connected', instanceId: 'i1', scopeGeneration: 'g1' }],
          projects: [{ id: 'r1', hostId: 'h1', path: '/remote', remoteProjectId: 'rr1', remoteState: 'ok' }],
        });
      }
      if (reqPath === '/api/config/settings' && method === 'GET') {
        return Promise.resolve({ hubProjectLayout: hubLayout, projectSortOrder: 'manual' });
      }
      if (reqPath === '/api/config/settings' && method === 'PUT') {
        return new Promise((resolve, reject) => { pendingPuts.push({ body, resolve, reject }); });
      }
      return Promise.resolve({ data: [], cursor: {} });
    });

    const nsh = {
      ...rt,
      colorScheme: () => 'dark',
      host: { ...rt.host, call: vi.fn() },
      keyboardFrame: () => ({ height: 0 }),
      Overlay: 'Overlay',
      Picker: {},
      platform: { os: 'ios', version: '26' },
      safeArea: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
      Scroll: 'Scroll',
      Text: 'Text',
      token: () => '#ffffff',
      View: 'View',
    };

    const scopeLane = {
      lane: () => ({ scope: { hostID: 'host-1', lease: 'lease-1' }, generation: 1, current: () => true, request }),
      displayCurrent: () => true,
      current: () => true,
      capture: () => ({ scope: { hostID: 'host-1', lease: 'lease-1' }, current: () => true, request }),
    };

    const imports: Record<string, unknown> = {
      nsh,
      'nsh/base': { AlertDialog: {}, Button: 'Button', Input: 'Input' },
      'nsh/mobile': { Haptics: { impact: () => {} } },
      './confirm-dialog': { showNativeConfirm: vi.fn() },
      './native-action-menu': { showNativeActionSheet: vi.fn(async () => ({ action: null })) },
      './Icon': { Icon: 'Icon' },
      './appearance': { nativeAppearance: { current: () => null }, nativeDensity: () => ({ scale: 1 }) },
      './glass-surface': { androidFlatSurface: () => ({}) },
      './i18n': { t: (k: string) => k },
      './model': {
        id: () => 'id',
        nameOf: (p: string) => p,
        record: (v: unknown) => (v && typeof v === 'object' ? v as Record<string, unknown> : {}),
        text: (v: unknown) => (typeof v === 'string' ? v : ''),
      },
      './projects-presentation': {
        configuredProjectIcon: () => undefined,
        projectHomeControl: () => ({}),
        projectHomeDensityGeometry: () => ({}),
        projectHomeDivider: () => '#000',
        projectHomeGeometry: { radius: 24 },
        projectHomeSurface: () => ({}),
      },
      './projects-collapsible': { ProjectsCollapsible: () => null, projectChevronStyle: () => ({}) },
      './mobile-press-motion': { mobilePressTransition: () => ({}), mobilePressActiveStyle: () => ({}) },
      './projects-remote-catalog': catalogMod,
      './wide-layout': { wideLayout: () => false },
      './wide-selection': { rowSelected: () => false },
      './wide-shell': { sessionSelectionKey: () => '' },
      './session-order': await import('./session-order'),
      './runtime': {
        bindRemoteRequest: () => async () => ({ data: [], cursor: {} }),
        observeRemoteCatalog: () => () => {},
        query: (d: string) => `directory=${encodeURIComponent(d)}`,
      },
      '../ui/src/lib/time-format-core': { formatRelativeShort: () => '' },
      './native-sheet': { NativeSheet: 'NativeSheet' },
      './error-notice': { NativeToast: 'NativeToast' },
      './projects-task-card': { ProjectsTaskCard: 'ProjectsTaskCard', taskProjectIconColor: () => '#fff' },
      './projects-task-presentation': { ProjectsPagination: 'ProjectsPagination' },
      './projects-icon': { NativeProjectIcon: 'NativeProjectIcon' },
      '../ui/src/mobile/projects/mobileSessionIndicator': { resolveMobileSessionIndicator: () => 'idle' },
      '../ui/src/lib/remote-projects/summaries': { readRemoteTaskRunStartedAt: () => undefined },
      '../ui/src/lib/remote-projects/location': { locationSessionKey: (t: unknown, id: string) => `${JSON.stringify(t)}:${id}` },
      '../ui/src/lib/remote-projects/types': { parseRemoteProject: (v: unknown) => v },
      '../ui/src/lib/pathNormalization': pathNorm,
      '../ui/src/lib/projectOrder': projectOrder,
      '../ui/src/lib/worktrees/sessionWorktreeMetadata': { formatWorktreeFooterLabel: () => '' },
      './projects-attention-indicator': { ProjectsSessionIndicator: 'ProjectsSessionIndicator' },
      './projects-worktree-form': { archiveWorktreeSessions: vi.fn(), createWorktreeForm: vi.fn(), requestWorktree: vi.fn() },
      './projects-worktree-fields': { NativeWorktreeFields: 'NativeWorktreeFields' },
      './settings-controls': { SettingsGroup: 'G', SettingsRow: 'R', SettingsSelect: 'S', SettingsTextInput: 'I', SettingsToggleRow: 'T', settingsAction: '' },
      './settings-projects-core': { settingsProjectColors: [], settingsProjectIcons: {} },
      './settings-projects-workspace': { ProjectWorkspaceFields: 'F' },
      './settings-projects-workspace-core': { listWorkspaceDirectory: vi.fn(), sameWorkspacePaths: () => true },
      './state': { app: {}, epoch: () => 1 },
      './projects-order-touch': { createProjectsSessionDrag: vi.fn(), sessionDragHandlers: () => ({}) },
      './session-list-motion': { createSessionListMotion: () => ({ entries: () => [], recordHeight: () => {}, bindRow: () => () => {}, suppressNext: () => {}, reset: () => {}, exitMode: 'layout' }), SessionListAnimatedRow: 'SessionListAnimatedRow' },
      './session-source-device': { resolveSessionListSourceDeviceLabel: () => undefined, resolveVerifiedSourceDeviceName: () => undefined },
      './swarm-catalog-client': { isSwarmRemoteTarget: (t: { hubId?: string } | null | undefined) => t?.hubId === '__yuri_swarm__' },
      './mobile-swarm-controller': { combineMobileRemoteLists: (legacy: unknown) => legacy, createMobileSwarmCatalogController: () => ({}) },
      './mobile-swarm-home': { isMobileSwarmSelected: () => false },
      './session-title-generation': { createSessionTitleGeneratingSignal: () => () => false },
      './session-title-actions': {},
      './text-motion': { NativeShimmerText: 'NativeShimmerText' },
      './kit': {
        createDebouncedCallback: (fn: () => void) => ({ run: fn, cancel: () => {} }),
        createRuntimeEvent: () => {},
        createScopeLane: () => scopeLane,
        createStore: () => [{}, () => {}],
        createTimeout: () => ({ schedule: () => {}, clear: () => {} }),
      },
    };

    const exports: Record<string, unknown> = {};
    const src = readFileSync(path.join(baseDir, 'projects-remote-list.tsx'), 'utf8');
    vm.runInNewContext(
      ts.transpileModule(src, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'Fragment' },
      }).outputText,
      { exports, h: () => null, Fragment: 'Fragment', If: 'If', Each: 'Each', require: (id: string) => { if (!(id in imports)) throw new Error(id); return imports[id]; }, Promise, Map, Set, Object, Array, JSON, Date, setTimeout, clearTimeout, console },
    );

    const createRemoteProjectsList = exports.createRemoteProjectsList as (active: () => boolean) => {
      collapsed: (id: string) => boolean | undefined;
      setCollapsed: (id: string, value: boolean) => boolean;
      entries: () => unknown[];
      layout: () => { collapsed: Record<string, boolean> } | null;
      layoutError: () => unknown;
    };

    const list = createRemoteProjectsList(() => true);
    let p1Reads = 0, p2Reads = 0, r1Reads = 0, entriesReads = 0;

    rt.effect(() => { list.collapsed('p1'); p1Reads++; });
    rt.effect(() => { list.collapsed('p2'); p2Reads++; });
    rt.effect(() => { list.collapsed('r1'); r1Reads++; });
    rt.effect(() => { list.entries(); entriesReads++; });

    // Wait for initial catalog + layout load.
    await vi.waitFor(() => expect(list.layout()).toEqual(hubLayout));
    p1Reads = p2Reads = r1Reads = entriesReads = 0;

    // 1. Toggle p1 -> synchronous optimistic update BEFORE network PUT resolves!
    expect(list.setCollapsed('p1', true)).toBe(true);
    expect(list.collapsed('p1')).toBe(true);
    expect(p1Reads).toBe(1);
    expect(p2Reads).toBe(0);
    expect(r1Reads).toBe(0);
    expect(entriesReads).toBe(0);

    // 2. Rapid interrupt: user immediately expands p1 before first PUT finishes.
    expect(list.setCollapsed('p1', false)).toBe(true);
    expect(list.collapsed('p1')).toBe(false);
    expect(p1Reads).toBe(2);
    expect(p2Reads).toBe(0);
    expect(entriesReads).toBe(0);

    // First PUT settles with collapsed=true: must NOT revert newer optimistic collapsed=false!
    await vi.waitFor(() => expect(pendingPuts).toHaveLength(1));
    hubLayout = { ...hubLayout, collapsed: { ...hubLayout.collapsed, p1: true } };
    pendingPuts[0]!.resolve({ hubProjectLayout: hubLayout });
    await vi.waitFor(() => expect(pendingPuts).toHaveLength(2));
    expect(list.collapsed('p1')).toBe(false);
    expect(entriesReads).toBe(0);

    // Second PUT settles with collapsed=false: confirms cleanly without triggering global catalog rebuild.
    hubLayout = { ...hubLayout, collapsed: { ...hubLayout.collapsed, p1: false } };
    pendingPuts[1]!.resolve({ hubProjectLayout: hubLayout });
    await Promise.resolve();
    await Promise.resolve();
    expect(list.collapsed('p1')).toBe(false);
    expect(p2Reads).toBe(0);
    expect(r1Reads).toBe(0);
    expect(entriesReads).toBe(0);

    // 3. Failure rollback: toggle r1 -> fails -> rolls back to false and sets layoutError.
    expect(list.setCollapsed('r1', true)).toBe(true);
    expect(list.collapsed('r1')).toBe(true);
    expect(r1Reads).toBe(1);
    await vi.waitFor(() => expect(pendingPuts).toHaveLength(3));
    pendingPuts[2]!.reject(new Error('network down'));
    await vi.waitFor(() => expect(list.collapsed('r1')).toBe(false));
    expect(list.layoutError()).not.toBeNull();
    expect(p1Reads).toBe(2);
    expect(p2Reads).toBe(0);

    rt.disposeAll();
  });
});
