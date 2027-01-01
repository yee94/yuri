import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';
import { summarizeGitChangedFiles } from '../ui/src/components/chat/changedFiles';
import { summarizeWorkStatusTasks, type NativeTask } from './chat-tasks-model';
import type { DesktopWorkspaceGitStatus } from './desktop-composer-status-model';

type Element = { type: unknown; props: Record<string, unknown>; children: unknown[] };

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

function renderWorkStatus(options: {
  sessionId?: string;
  directory?: string;
  project?: { id?: string; path: string; name?: string; paths?: string[] } | null;
  workspaceDirectories?: readonly string[];
  sharedGitStatus?: () => DesktopWorkspaceGitStatus | null;
  gitResponse: Record<string, unknown> | Error | ((directory: string) => Record<string, unknown> | Error);
  busy?: boolean;
  active?: boolean;
  fits?: boolean;
  overlayOpen?: boolean;
  bottomTerminalExpanded?: boolean;
  remote?: boolean;
  shells?: readonly { id: string; sessionID: string; directory: string; command: string }[];
  subagents?: readonly { key: string; sessionID?: string; label: string; seed: string; phase: 'working' | 'done' }[];
  todos?: readonly NativeTask[];
  sharedQueryCache?: Map<string, unknown>;
  deferRequests?: boolean;
}) {
  const cleanups: Array<() => void> = [];
  const allSubs: Array<Set<() => void>> = [];
  let activeEffect: (() => void) | null = null;
  const signal = <T>(initial: T) => {
    let value = initial;
    const subs = new Set<() => void>();
    allSubs.push(subs);
    return Object.assign(
      () => {
        if (activeEffect) subs.add(activeEffect);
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
  const h = (type: unknown, props: Element['props'] | null, ...children: unknown[]): Element => ({
    type,
    props: props ?? {},
    children,
  });

  const requests: string[] = [];
  const gitStatusRevision = signal(0);
  const busy = signal(options.busy ?? false);
  const active = signal(options.active ?? true);
  const workStatusOverlayOpen = signal(options.overlayOpen ?? false);
  const bottomTerminalExpanded = signal(options.bottomTerminalExpanded ?? false);
  const messages = signal<readonly unknown[]>([]);
  const shells = signal<readonly { id: string; sessionID: string; directory: string; command: string }[]>(options.shells ?? []);
  const subagents = signal<readonly { key: string; sessionID?: string; label: string; seed: string; phase: 'working' | 'done' }[]>(options.subagents ?? []);
  const todos = signal<readonly NativeTask[]>(options.todos ?? []);
  let queryData: unknown = null;

  let sharedStore: [Record<string, ReturnType<typeof signal>>, (keyOrPatch: string | Record<string, unknown>, value?: unknown) => void] | null = null;
  const createStore = <T extends Record<string, unknown>>(initial: T) => {
    if (sharedStore) return sharedStore;
    const entries = Object.fromEntries(
      Object.keys(initial).map(key => [key, signal(initial[key])]),
    ) as Record<string, ReturnType<typeof signal>>;
    const set = (keyOrPatch: string | Partial<T>, value?: unknown) => {
      if (typeof keyOrPatch === 'string') {
        const current = entries[keyOrPatch]?.();
        entries[keyOrPatch]?.set(typeof value === 'function' ? (value as (prev: unknown) => unknown)(current) : value);
      } else {
        for (const [k, v] of Object.entries(keyOrPatch)) entries[k]?.set(v);
      }
    };
    sharedStore = [entries, set];
    return sharedStore;
  };

  const request = async (requestPath: string) => {
    requests.push(requestPath);
    if (requestPath.startsWith('/api/git/status?')) {
      const dir = new URL(requestPath, 'http://localhost').searchParams.get('directory') ?? '';
      const resolved = typeof options.gitResponse === 'function' ? options.gitResponse(dir) : options.gitResponse;
      if (resolved instanceof Error) throw resolved;
      return resolved;
    }
    if (requestPath.startsWith('/api/git/worktrees?')) return [];
    if (requestPath.startsWith('/api/session?')) return [];
    return {};
  };

  const queryRefetches: string[] = [];
  const queryCache = options.sharedQueryCache ?? new Map<string, unknown>();
  const querySignals = new Map<string, ReturnType<typeof signal<unknown>>>();
  const mountedQueries = new Set<string>();
  const createQuery = <T>(config: {
    key: () => readonly unknown[] | null;
    initialData?: T;
    queryFn: (ctx: { request: typeof request; previous: T | undefined }) => Promise<T>;
  }) => {
    const rawKey = config.key();
    const slotKey = rawKey ? JSON.stringify(rawKey) : `null:${querySignals.size}`;
    let data = querySignals.get(slotKey) as ReturnType<typeof signal<T | undefined>> | undefined;
    if (!data) {
      const initial = rawKey && queryCache.has(slotKey) ? (queryCache.get(slotKey) as T) : config.initialData;
      data = signal<T | undefined>(initial);
      querySignals.set(slotKey, data as ReturnType<typeof signal<unknown>>);
    }
    const run = async () => {
      if (options.deferRequests) return;
      const next = await config.queryFn({ request, previous: data!() });
      queryData = next;
      if (rawKey) queryCache.set(slotKey, next);
      data!.set(next);
    };
    if (rawKey && !mountedQueries.has(slotKey)) {
      mountedQueries.add(slotKey);
      void run();
    }
    return {
      data,
      isFetching: () => false,
      refetch: async () => {
        queryRefetches.push(slotKey);
        await run();
      },
    };
  };

  const palette = {
    dark: true,
    background: '#151515',
    elevated: '#242424',
    foreground: '#f0f0f0',
    mutedForeground: '#888888',
    hover: '#222222',
    success: '#74b6a5',
    successForeground: '#000000',
    error: '#c66767',
    warning: '#d9a05b',
  };

  const avatarFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'agent-avatar.tsx');
  const avatarJs = ts.transpileModule(readFileSync(avatarFile, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'Fragment' },
  }).outputText;
  const avatarExports: { NativeAgentAvatarStack?: (props: Record<string, unknown>) => Element } = {};
  vm.runInNewContext(avatarJs, {
    exports: avatarExports,
    require: (name: string) => {
      if (name === 'nsh') return { computed: (read: () => unknown) => read, Image: 'Image', View: 'View' };
      if (name === './appearance') return { nativeAgentPaletteTokens: () => ({}) };
      if (name === './chat-identity-core') return { nativeAgentAvatarDataUri: (seed: string) => `data:image/svg+xml,${seed}` };
      throw new Error(`Unbound agent-avatar import: ${name}`);
    },
    h: (type: unknown, props: Element['props'] | null, ...children: unknown[]): Element => ({
      type: type === avatarExports.NativeAgentAvatar ? 'NativeAgentAvatar' : type,
      props: props ?? {},
      children,
    }),
    Fragment: 'Fragment',
    If: 'If',
    Each: 'Each',
  });

  const imports: Record<string, unknown> = {
    './desktop-window-keyboard': { desktopWindowAcceptsKeys: () => true },
    nsh: {
      cleanup: (work: () => void) => cleanups.push(work),
      Clipboard: { writeText: async () => {} },
      computed: (read: () => unknown) => read,
      effect: (fn: () => void) => {
        const run = () => {
          const prev = activeEffect;
          activeEffect = run;
          try { fn(); } finally { activeEffect = prev; }
        };
        run();
      },
      keymap: { bind: () => () => {} },
      Scroll: 'Scroll',
      Text: 'Text',
      untracked: (work: () => unknown) => {
        const prev = activeEffect;
        activeEffect = null;
        try { return work(); } finally { activeEffect = prev; }
      },
      View: 'View',
      windowSize: () => ({ width: 1440, height: 900 }),
    },
    'nsh/base': { Button: 'Button' },
    '../ui/src/components/chat/changedFiles': {
      summarizeGitChangedFiles,
    },
    '../ui/src/components/chat/work-status/workStatusSubagents': {
      mergeWorkStatusSubagents: () => subagents(),
    },
    '../ui/src/lib/pathNormalization': {
      normalizeDirectoryKey: (p: string) => p.replace(/\/+$/, ''),
    },
    './chat-background-work': { messageWork: () => ({ tasks: [], blockingShells: [] }) },
    './chat-changes-owner': {
      workspaceChangesDirectories: (directory: string, members?: readonly string[]) => {
        const dirs = [...new Set(members?.map(p => p.replace(/\/+$/, '')).filter(Boolean))];
        return dirs.length > 1 ? dirs : [directory];
      },
    },
    './chat-identity': {
      NativeAgentAvatar: 'NativeAgentAvatar',
      NativeAgentAvatarStack: avatarExports.NativeAgentAvatarStack,
    },
    './chat-tasks': {
      NativeTaskCompleteMark: 'NativeTaskCompleteMark',
      NativeTaskGlyph: 'NativeTaskGlyph',
      NativeTaskProgress: 'NativeTaskProgress',
    },
    './chat-tasks-model': {
      createTasksProjection: () => () => todos(),
      summarizeWorkStatusTasks,
    },
    './desktop-gui-plugins': { DesktopGuiWorkStatus: 'DesktopGuiWorkStatus' },
    './desktop-motion': { DESKTOP_BTN_TRANSITION: {} },
    './desktop-btw-core': { getDesktopBtwEntry: () => null },
    './desktop-state': {
      owner: { windowId: 'main' },
      useDesktopWindowActions: () => imports['./desktop-state'],
      desktopOpenRightSidebar: () => {},
      desktopOpenSession: () => {},
      desktopOpenShellLogTab: () => {},
      desktopOpenSubagentTab: () => {},
      desktopState: {
        workStatusPanelEnabled: () => true,
        workStatusOverlayOpen,
        bottomTerminalExpanded,
        gitStatusRevision,
      },
      desktopWorkStatusFits: () => options.fits ?? true,
    },
    './desktop-theme': {
      DESKTOP_GEOMETRY: { headerHeight: 48 },
      desktopColorWithAlpha: (c: string) => c,
      desktopGlassHoverFill: () => '#222222',
      desktopGlassPopoverStyle: () => ({}),
      desktopPalette: () => palette,
    },
    './Icon': { Icon: 'Icon' },
    './i18n': {
      t: (key: string, params?: Record<string, unknown>) =>
        params?.count !== undefined ? `${key}:${params.count}` : key,
    },
    './kit': {
      createActive: () => () => true,
      createQuery,
      createScopeLane: (opts?: { active?: () => boolean }) => ({
        lane: () => null,
        active: () => opts?.active?.() ?? true,
      }),
      createStore,
      createTimeout: () => ({ schedule: () => {} }),
    },
    './model': {
      nameOf: (p: string) => p.split('/').pop() ?? p,
      record: (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}),
      text: (v: unknown) => (typeof v === 'string' ? v : ''),
      unwrap: (v: unknown) => v,
    },
    './state': {
      app: { projects: () => [{ path: '/workspace/yuri', name: 'yuri' }] },
      sessionWork: () => ({ executing: new Set(), identities: new Map(), shells: shells() }),
    },
    './text-motion': {
      NativeShimmerText: 'NativeShimmerText',
    },
  };

  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'desktop-work-status.tsx');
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

  const exports: { DesktopWorkStatusPanel?: (props: Record<string, unknown>) => Element } = {};
  const expand = (value: unknown): Element[] => {
    if (Array.isArray(value)) return value.flatMap(expand);
    if (typeof value === 'function') return expand((value as () => unknown)());
    if (!value || typeof value !== 'object' || !('type' in value)) return [];
    const element = value as Element;
    if (element.type === 'If') {
      const when = typeof element.props.when === 'function' ? (element.props.when as () => unknown)() : element.props.when;
      return when ? element.children.flatMap(expand) : expand(element.props.else);
    }
    if (element.type === 'Each') {
      const list = Array.isArray(element.props.of) ? element.props.of : [];
      const render = element.children[0] as ((item: () => unknown, index: () => number) => unknown) | undefined;
      return render ? list.flatMap((item, idx) => expand(render(() => item, () => idx))) : [];
    }
    if (typeof element.type === 'function') {
      return expand((element.type as (props: Record<string, unknown>) => unknown)({ ...element.props, children: element.children }));
    }
    return [element, ...element.children.flatMap(expand)];
  };

  vm.runInNewContext(javascript, {
    exports,
    require: (name: string) => {
      if (!(name in imports)) throw new Error(`Unbound work-status import: ${name}`);
      return imports[name];
    },
    h,
    Fragment: 'Fragment',
    If: 'If',
    Each: 'Each',
  });

  const renderTree = () => {
    for (const s of allSubs) s.clear();
    return expand(
      exports.DesktopWorkStatusPanel!({
        sessionWork: () => ({ executing: new Set(), identities: new Map(), shells: shells() }),
        onOpenChat: () => {},
        target: {
          kind: 'session',
          id: options.sessionId ?? 'ses_1',
          directory: options.directory ?? '/workspace/yuri',
          title: 'Test',
          ...(options.remote ? { remote: { hostId: 'remote-1' } } : {}),
        },
        messages,
        busy,
        active,
        ...(options.project !== undefined ? { project: options.project } : {}),
        ...(options.workspaceDirectories !== undefined ? { workspaceDirectories: options.workspaceDirectories } : {}),
        ...(options.sharedGitStatus !== undefined ? { sharedGitStatus: options.sharedGitStatus } : {}),
      }),
    );
  };

  return {
    requests,
    renderTree,
    bumpGitRevision: () => gitStatusRevision.set(gitStatusRevision() + 1),
    setBusy: (next: boolean) => busy.set(next),
    setActive: (next: boolean) => active.set(next),
    setOverlayOpen: (next: boolean) => workStatusOverlayOpen.set(next),
    setBottomTerminalExpanded: (next: boolean) => bottomTerminalExpanded.set(next),
    setMessages: (next: readonly unknown[]) => messages.set(next),
    setShells: (next: readonly { id: string; sessionID: string; directory: string; command: string }[]) => shells.set(next),
    setSubagents: (next: readonly { key: string; sessionID?: string; label: string; seed: string; phase: 'working' | 'done' }[]) => subagents.set(next),
    setTodos: (next: readonly NativeTask[]) => todos.set(next),
    refetchCount: () => queryRefetches.length,
    refetchedKeys: () => [...queryRefetches],
    lastSnapshot: () => queryData,
    dispose: () => cleanups.splice(0).reverse().forEach(work => work()),
  };
}

describe('DesktopWorkStatusPanel git diff stats parity', () => {
  test('keeps the last branch on failure and retries from the overlay', async () => {
    const options: Parameters<typeof renderWorkStatus>[0] = {
      fits: false,
      overlayOpen: true,
      gitResponse: { isGitRepository: true, current: 'main', files: [] },
    };
    const f = renderWorkStatus(options);
    const retry = () => f.renderTree().find(node => node.props.testID === 'desktop-work-status-git-retry');
    try {
      f.renderTree();
      await settle();
      options.gitResponse = new Error('Git unavailable');
      f.bumpGitRevision();
      await settle();
      expect(f.renderTree().some(node => node.children.join('') === 'main')).toBe(true);
      options.gitResponse = { isGitRepository: false };
      (retry()!.props.onPress as () => void)();
      await settle();
      expect(retry()).toBeUndefined();
      expect(f.renderTree().some(node => node.children.join('') === 'main')).toBe(false);
    } finally {
      f.dispose();
    }
  });

  test('fetches full git status (not mode=light) and renders +additions and −deletions with tabular alignment', async () => {
    const f = renderWorkStatus({
      gitResponse: {
        isGitRepository: true,
        current: 'feat/nsh-desktop',
        files: [
          { path: 'a.ts', index: ' ', working_dir: 'M' },
          { path: 'b.ts', index: 'M', working_dir: ' ' },
        ],
        diffStats: {
          'a.ts': { insertions: 10000, deletions: 800 },
          'b.ts': { insertions: 117, deletions: 77 },
        },
      },
    });
    try {
      f.renderTree();
      await settle();

      const statusCalls = f.requests.filter(r => r.startsWith('/api/git/status?'));
      expect(statusCalls).toEqual(['/api/git/status?directory=%2Fworkspace%2Fyuri']);
      expect(statusCalls.some(r => r.includes('mode=light'))).toBe(false);

      const nodes = f.renderTree();
      const texts = nodes.filter(node => node.type === 'Text');
      const addNode = texts.find(node => node.children.join('') === '+10117');
      const delNode = texts.find(node => node.children.join('') === '−877');
      expect(addNode).toBeDefined();
      expect(delNode).toBeDefined();
      expect(addNode?.props.style).toMatchObject({ fontVariant: ['tabular-nums'], numberOfLines: 1 });
      expect(delNode?.props.style).toMatchObject({ fontVariant: ['tabular-nums'], numberOfLines: 1 });

      // Bumping gitStatusRevision triggers a fresh status refetch.
      f.bumpGitRevision();
      await settle();
      expect(f.refetchCount()).toBe(1);
    } finally {
      f.dispose();
    }
  });

  test('falls back to changed file count when diffStats are empty and refreshes when busy transitions to idle', async () => {
    const f = renderWorkStatus({
      busy: true,
      gitResponse: {
        isGitRepository: true,
        current: 'feat/nsh-desktop',
        files: [{ path: 'untracked.txt', index: '?', working_dir: '?' }],
      },
    });
    try {
      f.renderTree();
      await settle();

      const nodes = f.renderTree();
      const texts = nodes.filter(node => node.type === 'Text').map(node => node.children.join(''));
      expect(texts).toContain('1');
      expect(texts.some(v => v.startsWith('+'))).toBe(false);

      f.setBusy(false);
      await settle();
      expect(f.refetchedKeys()).toEqual([
        JSON.stringify(['desktop-work-status-dir', '/workspace/yuri']),
        JSON.stringify(['desktop-work-status-children', '/workspace/yuri', 'ses_1']),
      ]);
    } finally {
      f.dispose();
    }
  });

  test('gates DesktopGuiWorkStatus on active, local target, and non-expanded terminal while keeping input invariant to message streaming', async () => {
    const f = renderWorkStatus({
      gitResponse: { isGitRepository: true, current: 'main', files: [] },
    });
    try {
      f.renderTree();
      await settle();

      const activeNodes = f.renderTree();
      const guiNode = activeNodes.find(node => node.type === 'DesktopGuiWorkStatus');
      expect(guiNode).toBeDefined();
      const readInput = guiNode!.props.input as () => unknown;
      const beforeStream = JSON.stringify(readInput());

      // Streaming 50 message bursts must not alter the work-status GUI wire payload.
      for (let i = 1; i <= 50; i += 1) {
        f.setMessages([{ id: `m_${i}`, role: 'assistant', parts: [{ type: 'text', text: `chunk ${i}` }] }]);
      }
      expect(JSON.stringify(readInput())).toBe(beforeStream);

      // Expanding the bottom terminal unmounts DesktopGuiWorkStatus.
      f.setBottomTerminalExpanded(true);
      expect(f.renderTree().some(node => node.type === 'DesktopGuiWorkStatus')).toBe(false);
      f.setBottomTerminalExpanded(false);
      expect(f.renderTree().some(node => node.type === 'DesktopGuiWorkStatus')).toBe(true);

      // Backgrounding the chat in the warm 3-session LRU pool hides the warmed panel with display:none
      // and pauses DesktopGuiWorkStatus (visible=false) instead of tearing down and reloading its WebView.
      f.setActive(false);
      const bgNodes = f.renderTree();
      const bgPanel = bgNodes.find(node => node.props.testID === 'desktop-work-status-panel');
      const bgGui = bgNodes.find(node => node.type === 'DesktopGuiWorkStatus');
      expect(bgPanel?.props.style).toMatchObject({ display: 'none', pointerEvents: 'none' });
      expect(bgGui).toBeDefined();
      expect((bgGui?.props.visible as () => boolean)()).toBe(false);
    } finally {
      f.dispose();
    }

    // Cross-machine Hub sessions must not mount local DesktopGuiWorkStatus.
    const remoteFixture = renderWorkStatus({
      remote: true,
      gitResponse: { isGitRepository: true, current: 'main', files: [] },
    });
    try {
      remoteFixture.renderTree();
      await settle();
      expect(remoteFixture.renderTree().some(node => node.type === 'DesktopGuiWorkStatus')).toBe(false);
    } finally {
      remoteFixture.dispose();
    }
  });

  test('warms overlay panel on first open, hides with display:none on close without unmounting DesktopGuiWorkStatus, and tears down on backgrounding', async () => {
    const f = renderWorkStatus({
      fits: false,
      overlayOpen: false,
      gitResponse: { isGitRepository: true, current: 'main', files: [] },
    });
    try {
      // Never opened -> 0 panel & 0 DesktopGuiWorkStatus mounted.
      expect(f.renderTree()).toEqual([]);

      // First open mounts panel + backdrop + visible DesktopGuiWorkStatus.
      f.setOverlayOpen(true);
      await settle();
      let nodes = f.renderTree();
      let panel = nodes.find(node => node.props.testID === 'desktop-work-status-panel');
      let gui = nodes.find(node => node.type === 'DesktopGuiWorkStatus');
      expect(nodes.some(node => node.props.testID === 'desktop-work-status-backdrop')).toBe(true);
      expect(panel?.props.style).toMatchObject({ display: 'flex', pointerEvents: 'auto' });
      expect((gui?.props.visible as () => boolean)()).toBe(true);

      // Closing overlay hides panel with display:none, removes backdrop, and keeps DesktopGuiWorkStatus warm (visible=false).
      f.setOverlayOpen(false);
      await settle();
      nodes = f.renderTree();
      panel = nodes.find(node => node.props.testID === 'desktop-work-status-panel');
      gui = nodes.find(node => node.type === 'DesktopGuiWorkStatus');
      expect(nodes.some(node => node.props.testID === 'desktop-work-status-backdrop')).toBe(false);
      expect(panel?.props.style).toMatchObject({ display: 'none', pointerEvents: 'none' });
      expect(gui).toBeDefined();
      expect((gui?.props.visible as () => boolean)()).toBe(false);

      // Backgrounding the chat in the warm LRU pool keeps panel hidden (display:none, visible=false)
      // so returning to this session shows the GUI plugin immediately without full WebView reload.
      f.setActive(false);
      nodes = f.renderTree();
      panel = nodes.find(node => node.props.testID === 'desktop-work-status-panel');
      gui = nodes.find(node => node.type === 'DesktopGuiWorkStatus');
      expect(panel?.props.style).toMatchObject({ display: 'none', pointerEvents: 'none' });
      expect(gui).toBeDefined();
      expect((gui?.props.visible as () => boolean)()).toBe(false);

      // Re-opening after returning restores display:flex immediately without remounting.
      f.setActive(true);
      f.setOverlayOpen(true);
      nodes = f.renderTree();
      panel = nodes.find(node => node.props.testID === 'desktop-work-status-panel');
      gui = nodes.find(node => node.type === 'DesktopGuiWorkStatus');
      expect(panel?.props.style).toMatchObject({ display: 'flex', pointerEvents: 'auto' });
      expect((gui?.props.visible as () => boolean)()).toBe(true);
    } finally {
      f.dispose();
    }
  });

  test('shows only live running background shells and hides completed background shells', async () => {
    const f = renderWorkStatus({
      gitResponse: { isGitRepository: true, current: 'main', files: [] },
      shells: [
        { id: 'sh_running', sessionID: 'ses_1', directory: '/workspace/yuri', command: 'bun run dev' },
      ],
    });
    try {
      f.setMessages([
        {
          id: 'm1',
          role: 'assistant',
          text: '',
          tools: [
            {
              id: 'p1',
              type: 'tool',
              tool: 'shell',
              state: {
                status: 'completed',
                input: { command: 'bun run test' },
                output: 'Command moved to the background (shell ID: sh_done).',
                metadata: { shellID: 'sh_done', background: true, exitCode: 0 },
              },
            },
          ],
        },
        {
          id: 'm2',
          role: 'user',
          text: '<background-result kind="shell" id="sh_done" state="completed" command="bun run test" exit="0">ok</background-result>',
        },
      ]);
      f.renderTree();
      await settle();

      // Only the live running shell is counted, not the completed shell from transcript history.
      let nodes = f.renderTree();
      let toggle = nodes.find(node => node.props.testID === 'desktop-work-status-background-toggle');
      expect(toggle).toBeDefined();
      expect(nodes.filter(node => node.type === 'Text').map(node => node.children.join(''))).toContain(
        'chat.workStatus.subagent.workingCount:1',
      );

      // Expanding renders the running shell row and never renders completed shell history rows.
      (toggle!.props.onPress as () => void)();
      nodes = f.renderTree();
      expect(nodes.some(node => node.props.testID === 'desktop-work-status-shell-sh_running')).toBe(true);
      expect(nodes.some(node => node.props.testID === 'desktop-work-status-shell-history-sh_done')).toBe(false);

      // Once the running shell exits, the background section disappears completely.
      f.setShells([]);
      nodes = f.renderTree();
      expect(nodes.some(node => node.props.testID === 'desktop-work-status-background-toggle')).toBe(false);
      expect(nodes.some(node => node.props.testID === 'desktop-work-status-shell-sh_running')).toBe(false);

      // Completed subagents still show with their own exact done count (excluding completed shells).
      f.setSubagents([
        { key: 'sub_1', sessionID: 'ses_child_1', label: 'Reviewer', seed: 'Reviewer', phase: 'done' },
      ]);
      nodes = f.renderTree();
      expect(nodes.some(node => node.props.testID === 'desktop-work-status-background-toggle')).toBe(true);
      expect(nodes.filter(node => node.type === 'Text').map(node => node.children.join(''))).toContain(
        'chat.workStatus.subagent.doneCount:1',
      );
      expect(nodes.some(node => node.props.testID === 'desktop-work-status-shell-history-sh_done')).toBe(false);
    } finally {
      f.dispose();
    }
  });

  test('renders stacked subagent avatars with concentric cutout rings, front-to-back zIndex, and surface-matched ring color', async () => {
    const subagents = [
      { key: 'sub_1', sessionID: 'ses_child_1', label: 'Alpha', seed: 'sub_1', phase: 'done' as const },
      { key: 'sub_2', sessionID: 'ses_child_2', label: 'Beta', seed: 'sub_2', phase: 'done' as const },
      { key: 'sub_3', sessionID: 'ses_child_3', label: 'Gamma', seed: 'sub_3', phase: 'done' as const },
      { key: 'sub_4', sessionID: 'ses_child_4', label: 'Delta', seed: 'sub_4', phase: 'done' as const },
    ];

    const inlineFixture = renderWorkStatus({
      fits: true,
      gitResponse: { isGitRepository: true, current: 'main', files: [] },
      subagents,
    });
    try {
      const nodes = inlineFixture.renderTree();
      await settle();
      const stack = nodes.find(node => node.props.testID === 'desktop-work-status-subagent-stack');
      expect(stack?.props.style).toMatchObject({
        flexDirection: 'row',
        alignItems: 'center',
        marginLeft: -2,
        marginRight: -2,
      });

      const faces = [0, 1, 2].map(idx => nodes.find(node => node.props.testID === `desktop-work-status-subagent-face-${idx}`));
      expect(nodes.find(node => node.props.testID === 'desktop-work-status-subagent-face-3')).toBeUndefined();
      expect(faces[0]?.props.style).toMatchObject({
        position: 'relative',
        zIndex: 3,
        width: 19,
        height: 19,
        borderRadius: 6,
        backgroundColor: '#151515',
        marginLeft: 0,
      });
      expect(faces[1]?.props.style).toMatchObject({
        zIndex: 2,
        marginLeft: -7,
        backgroundColor: '#151515',
      });
      expect(faces[2]?.props.style).toMatchObject({
        zIndex: 1,
        marginLeft: -7,
        backgroundColor: '#151515',
      });

      const avatars = nodes.filter(node => node.type === 'NativeAgentAvatar');
      expect(avatars).toHaveLength(3);
      for (const avatar of avatars) {
        expect(avatar.props).toMatchObject({ size: 15, radius: 4 });
      }
    } finally {
      inlineFixture.dispose();
    }

    const overlayFixture = renderWorkStatus({
      fits: false,
      overlayOpen: true,
      gitResponse: { isGitRepository: true, current: 'main', files: [] },
      subagents,
    });
    try {
      const nodes = overlayFixture.renderTree();
      await settle();
      const firstFace = nodes.find(node => node.props.testID === 'desktop-work-status-subagent-face-0');
      expect(firstFace?.props.style).toMatchObject({ backgroundColor: '#242424' });
    } finally {
      overlayFixture.dispose();
    }
  });

  test('constrains scroll container and rows to panel width with ellipsis truncation and full-text tooltips', async () => {
    const longBranch = 'feat/very-long-branch-name-that-must-truncate-inside-work-status-panel';
    const longShell = 'bun run --cwd packages/nsh test -- --reporter=verbose very-long-command';
    const longSubagent = 'Fix Stream A: Attachments, Deduplication, and Long Title';
    const f = renderWorkStatus({
      fits: true,
      gitResponse: { isGitRepository: true, current: longBranch, files: [] },
      shells: [{ id: 'sh_long', sessionID: 'ses_1', directory: '/workspace/yuri', command: longShell }],
      subagents: [{ key: 'sub_long', sessionID: 'ses_child_long', label: longSubagent, seed: 'sub_long', phase: 'done' }],
    });
    try {
      f.renderTree();
      await settle();

      let nodes = f.renderTree();
      const panel = nodes.find(node => node.props.testID === 'desktop-work-status-panel');
      const scroll = nodes.find(node => node.props.testID === 'desktop-work-status-scroll');
      expect(panel?.props.style).toMatchObject({ width: 196, overflow: 'hidden' });
      expect(scroll?.props.style).toMatchObject({ width: '100%', minWidth: 0 });

      const projectRow = nodes.find(node => node.type === 'View' && node.props.tooltip === 'chat.workStatus.section.project: /workspace/yuri');
      expect(projectRow?.props.style).toMatchObject({ width: '100%', minWidth: 0, overflow: 'hidden' });
      const branchRow = nodes.find(node => node.type === 'View' && node.props.tooltip === `gitView.branch.currentBranchTooltip: ${longBranch}`);
      expect(branchRow?.props.style).toMatchObject({ width: '100%', minWidth: 0, overflow: 'hidden' });

      const toggle = nodes.find(node => node.props.testID === 'desktop-work-status-background-toggle');
      (toggle!.props.onPress as () => void)();
      nodes = f.renderTree();

      const shellRow = nodes.find(node => node.props.testID === 'desktop-work-status-shell-sh_long');
      expect(shellRow?.props.tooltip).toBe(longShell);
      expect(shellRow?.props.style).toMatchObject({ width: '100%', minWidth: 0, overflow: 'hidden' });

      const subagentRow = nodes.find(node => node.type === 'Button' && node.props.tooltip === longSubagent);
      expect(subagentRow?.props.style).toMatchObject({ width: '100%', minWidth: 0, overflow: 'hidden' });

      const texts = nodes.filter(node => node.type === 'Text');
      for (const expectedText of ['yuri', longBranch, longShell, longSubagent]) {
        const textNode = texts.find(node => node.children.join('') === expectedText);
        expect(textNode?.props.style).toMatchObject({
          flex: 1,
          minWidth: 0,
          numberOfLines: 1,
          textOverflow: 'ellipsis',
        });
      }
    } finally {
      f.dispose();
    }
  });

  test('shares directory-scoped git and worktree cache across sessions so branch and changes stay stable above subagents on frame 0', async () => {
    const sharedQueryCache = new Map<string, unknown>();
    const first = renderWorkStatus({
      sessionId: 'ses_first',
      sharedQueryCache,
      gitResponse: {
        isGitRepository: true,
        current: 'main',
        files: [{ path: 'a.ts', index: 'M', working_dir: ' ' }],
        diffStats: { 'a.ts': { insertions: 20, deletions: 7 } },
      },
    });
    try {
      first.renderTree();
      await settle();
      expect(sharedQueryCache.has(JSON.stringify(['desktop-work-status-dir', '/workspace/yuri']))).toBe(true);
    } finally {
      first.dispose();
    }

    // Cold-mounting a second session in the same directory renders branch and +20 / −7 on frame 0
    // before any new network request completes, keeping subagents in their final position below.
    const second = renderWorkStatus({
      sessionId: 'ses_second',
      sharedQueryCache,
      deferRequests: true,
      gitResponse: { isGitRepository: true, current: 'main', files: [] },
      subagents: [{ key: 'sub_1', sessionID: 'ses_child_1', label: 'Worker', seed: 'sub_1', phase: 'working' }],
    });
    try {
      const frame0 = second.renderTree();
      const texts = frame0.filter(node => node.type === 'Text').map(node => node.children.join(''));
      expect(texts).toContain('main');
      expect(texts).toContain('+20');
      expect(texts).toContain('−7');
      expect(texts).toContain('chat.workStatus.subagent.workingCount:1');
      expect(texts.indexOf('main')).toBeLessThan(texts.indexOf('chat.workStatus.subagent.workingCount:1'));
      expect(texts.indexOf('+20')).toBeLessThan(texts.indexOf('chat.workStatus.subagent.workingCount:1'));
    } finally {
      second.dispose();
    }
  });

  test('renders todos matching Electron WorkStatusTodos header, shared glyphs, alignment, strikethrough, and all-complete mark', async () => {
    const f = renderWorkStatus({
      busy: true,
      gitResponse: { isGitRepository: true, current: 'main', files: [] },
      todos: [
        { id: 't1', content: 'Confirm tool mounted', status: 'completed', priority: 'medium' },
        { id: 't2', content: 'Test session todo list', status: 'in_progress', priority: 'medium' },
        { id: 't3', content: 'Wait for user task', status: 'pending', priority: 'medium' },
        { id: 't4', content: 'Dropped step', status: 'cancelled', priority: 'medium' },
      ],
    });
    try {
      let nodes = f.renderTree();
      await settle();

      const header = nodes.find(node => node.props.testID === 'desktop-work-status-todos-toggle');
      expect(header).toBeDefined();
      expect(header?.props.style).toMatchObject({ paddingHorizontal: 8, gap: 8 });
      expect(header?.props.accessibilityState).toEqual({ expanded: true });

      // Header uses shared NativeTaskProgress + Tasks title + tabular done/total (no chevron arrow).
      const progress = nodes.find(node => node.type === 'NativeTaskProgress');
      expect(progress?.props).toMatchObject({ completed: 1, total: 4, spinning: true, active: true, size: 14, color: '#f0f0f0' });
      expect(nodes.some(node => node.type === 'NativeTaskCompleteMark')).toBe(false);
      const texts = nodes.filter(node => node.type === 'Text');
      expect(texts.some(node => node.children.join('') === 'chat.workStatus.todos.title' && (node.props.style as Record<string, unknown>)?.color === '#f0f0f0')).toBe(true);
      expect(texts.some(node => node.children.join('') === '1/4' && Array.isArray((node.props.style as Record<string, unknown>)?.fontVariant))).toBe(true);
      expect(header?.children.some(child => typeof child === 'object' && child !== null && (child as Element).type === 'Icon')).toBe(false);

      // List rows share the exact 8px horizontal inset and 8px gap with the header for vertical glyph alignment.
      const list = nodes.find(node => node.props.testID === 'desktop-work-status-todos-list');
      expect(list?.props.style).not.toHaveProperty('paddingLeft');
      const rows = ['t1:0', 't2:1', 't3:2', 't4:3'].map(key => nodes.find(node => node.props.testID === `desktop-work-status-todo-${key}`));
      for (const row of rows) {
        expect(row?.props.style).toMatchObject({ paddingHorizontal: 8, gap: 8, alignItems: 'flex-start' });
      }

      // Shared NativeTaskGlyph statuses and colors match Electron TodoList.
      const glyphs = nodes.filter(node => node.type === 'NativeTaskGlyph');
      expect(glyphs.map(g => [g.props.status, g.props.size, g.props.color])).toEqual([
        ['completed', 14, '#888888'],
        ['in_progress', 14, '#f0f0f0'],
        ['pending', 14, '#888888'],
        ['cancelled', 14, '#888888'],
      ]);

      // In-progress item uses NativeShimmerText; completed and cancelled items have strikethrough + 0.6 opacity; no 2-line clamp.
      const shimmer = nodes.find(node => node.type === 'NativeShimmerText');
      expect(shimmer?.props).toMatchObject({
        active: true,
        text: 'Test session todo list',
        shimmerBaseColor: '#888888',
        highlightColor: '#f0f0f0',
      });
      const completedText = texts.find(node => node.children.join('') === 'Confirm tool mounted');
      const pendingText = texts.find(node => node.children.join('') === 'Wait for user task');
      const cancelledText = texts.find(node => node.children.join('') === 'Dropped step');
      expect(completedText?.props.style).toMatchObject({ textDecorationLine: 'line-through', opacity: 0.6, color: '#888888' });
      expect(completedText?.props.style).not.toHaveProperty('numberOfLines');
      expect(pendingText?.props.style).toMatchObject({ textDecorationLine: 'none', opacity: 1, color: '#888888' });
      expect(cancelledText?.props.style).toMatchObject({ textDecorationLine: 'line-through', opacity: 0.6, color: '#888888' });

      // Clicking header toggles collapse/expand.
      (header!.props.onPress as () => void)();
      nodes = f.renderTree();
      expect(nodes.some(node => node.props.testID === 'desktop-work-status-todos-list')).toBe(false);
      (nodes.find(node => node.props.testID === 'desktop-work-status-todos-toggle')!.props.onPress as () => void)();

      // Once all items are completed or cancelled, header switches to green NativeTaskCompleteMark.
      f.setTodos([
        { id: 't1', content: 'Confirm tool mounted', status: 'completed', priority: 'medium' },
        { id: 't4', content: 'Dropped step', status: 'cancelled', priority: 'medium' },
      ]);
      nodes = f.renderTree();
      const completeMark = nodes.find(node => node.type === 'NativeTaskCompleteMark');
      expect(completeMark?.props).toMatchObject({ size: 14, color: '#74b6a5', foregroundColor: '#000000' });
      expect(nodes.some(node => node.type === 'NativeTaskProgress')).toBe(false);
    } finally {
      f.dispose();
    }
  });

  test('aggregates multi-repo workspace git changes with summarizeGitChangedFiles parity and preserves partial failure isolation', async () => {
    const responses: Record<string, Record<string, unknown> | Error> = {
      '/workspace/repo-a': {
        isGitRepository: true,
        current: 'feat/standalone-app',
        isClean: false,
        files: [
          { path: 'src/a.ts', index: ' ', working_dir: 'M' },
          { path: 'src/b.ts', index: 'M', working_dir: ' ' },
          { path: 'ignored.log', index: '!', working_dir: '!' },
        ],
        diffStats: {
          'src/a.ts': { insertions: 5000, deletions: 400 },
          'src/b.ts': { insertions: 994, deletions: 43 },
          'ignored.log': { insertions: 9999, deletions: 9999 },
        },
      },
      '/workspace/repo-b': {
        isGitRepository: true,
        current: 'main',
        isClean: false,
        files: [
          { path: 'pkg/x.ts', index: ' ', working_dir: 'M' },
          { path: 'pkg/y.ts', index: 'A', working_dir: ' ' },
        ],
        diffStats: {
          'pkg/x.ts': { insertions: 10000, deletions: 500 },
          'pkg/y.ts': { insertions: 4320, deletions: 68 },
        },
      },
      '/workspace/notes': {
        isGitRepository: false,
      },
    };
    const f = renderWorkStatus({
      directory: '/workspace/repo-a',
      project: { id: 'ws_1', path: '/workspace/repo-a', name: '微信哇', paths: ['/workspace/repo-a', '/workspace/repo-b', '/workspace/notes'] },
      workspaceDirectories: ['/workspace/repo-a', '/workspace/repo-b', '/workspace/notes'],
      gitResponse: dir => responses[dir] ?? { isGitRepository: false },
    });
    try {
      f.renderTree();
      await settle();

      const statusCalls = f.requests.filter(r => r.startsWith('/api/git/status?'));
      expect(statusCalls).toEqual([
        '/api/git/status?directory=%2Fworkspace%2Frepo-a',
        '/api/git/status?directory=%2Fworkspace%2Frepo-b',
        '/api/git/status?directory=%2Fworkspace%2Fnotes',
      ]);

      let nodes = f.renderTree();
      let texts = nodes.filter(node => node.type === 'Text').map(node => node.children.join(''));
      expect(texts).toContain('微信哇');
      expect(texts).toContain('feat/standalone-app');
      expect(texts).toContain('+20314');
      expect(texts).toContain('−1011');
      expect(nodes.some(node => node.props.testID === 'desktop-work-status-git-retry')).toBe(false);

      const guiNode = nodes.find(node => node.type === 'DesktopGuiWorkStatus');
      const guiInput = (guiNode!.props.input as () => { git: Record<string, unknown> })();
      expect(guiInput.git).toMatchObject({
        state: 'ready',
        branch: 'feat/standalone-app',
        changedFiles: 4,
        additions: 20314,
        deletions: 1011,
      });

      // Single-repo failure keeps its previous snapshot while reflecting sibling updates and exposing retry.
      responses['/workspace/repo-a'] = {
        isGitRepository: true,
        current: 'feat/standalone-app',
        isClean: false,
        files: [{ path: 'src/a.ts', index: ' ', working_dir: 'M' }],
        diffStats: { 'src/a.ts': { insertions: 100, deletions: 10 } },
      };
      responses['/workspace/repo-b'] = new Error('repo-b temporarily unavailable');
      f.bumpGitRevision();
      await settle();

      nodes = f.renderTree();
      texts = nodes.filter(node => node.type === 'Text').map(node => node.children.join(''));
      expect(texts).toContain('+14420');
      expect(texts).toContain('−578');
      expect(nodes.some(node => node.props.testID === 'desktop-work-status-git-retry')).toBe(true);
    } finally {
      f.dispose();
    }
  });

  test('reuses sharedGitStatus from DesktopComposerStatus with zero duplicate /api/git/status requests', async () => {
    let retried = 0;
    let currentShared: DesktopWorkspaceGitStatus = {
      state: 'ready',
      loading: false,
      failed: false,
      branch: 'feat/standalone-app',
      changed: 110,
      additions: 20314,
      deletions: 1011,
      retry: () => { retried += 1; },
    };
    const f = renderWorkStatus({
      directory: '/workspace/repo-a',
      workspaceDirectories: ['/workspace/repo-a', '/workspace/repo-b'],
      sharedGitStatus: () => currentShared,
      gitResponse: () => {
        throw new Error('Unexpected duplicate /api/git/status request');
      },
    });
    try {
      f.renderTree();
      await settle();

      expect(f.requests.filter(r => r.startsWith('/api/git/status?'))).toEqual([]);
      expect(f.requests.filter(r => r.startsWith('/api/git/worktrees?'))).toEqual([
        '/api/git/worktrees?directory=%2Fworkspace%2Frepo-a',
      ]);

      let nodes = f.renderTree();
      let texts = nodes.filter(node => node.type === 'Text').map(node => node.children.join(''));
      expect(texts).toContain('feat/standalone-app');
      expect(texts).toContain('+20314');
      expect(texts).toContain('−1011');
      expect(nodes.some(node => node.props.testID === 'desktop-work-status-git-retry')).toBe(false);

      // Bumping gitStatusRevision does not trigger duplicate /api/git/status requests.
      f.bumpGitRevision();
      await settle();
      expect(f.requests.filter(r => r.startsWith('/api/git/status?'))).toEqual([]);

      // Failure surfaces the shared retry affordance and delegates directly to shared retry.
      currentShared = { ...currentShared, failed: true, additions: 20400, deletions: 1020 };
      nodes = f.renderTree();
      texts = nodes.filter(node => node.type === 'Text').map(node => node.children.join(''));
      expect(texts).toContain('+20400');
      expect(texts).toContain('−1020');
      const retryBtn = nodes.find(node => node.props.testID === 'desktop-work-status-git-retry');
      expect(retryBtn).toBeDefined();
      (retryBtn!.props.onPress as () => void)();
      expect(retried).toBe(1);
    } finally {
      f.dispose();
    }
  });
});
