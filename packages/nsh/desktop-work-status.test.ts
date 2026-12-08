import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';

type Element = { type: unknown; props: Record<string, unknown>; children: unknown[] };

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

function renderWorkStatus(options: {
  gitResponse: Record<string, unknown>;
  busy?: boolean;
  active?: boolean;
  bottomTerminalExpanded?: boolean;
  remote?: boolean;
}) {
  const cleanups: Array<() => void> = [];
  const effects: Array<() => void> = [];
  const signal = <T>(initial: T) => {
    let value = initial;
    return Object.assign(() => value, {
      set: (next: T) => {
        value = next;
        for (const run of effects) run();
      },
    });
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
  const bottomTerminalExpanded = signal(options.bottomTerminalExpanded ?? false);
  const messages = signal<readonly unknown[]>([]);
  let queryRefetches = 0;
  let queryData: unknown = null;

  const createStore = <T extends Record<string, unknown>>(initial: T) => {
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
    return [entries, set];
  };

  const request = async (requestPath: string) => {
    requests.push(requestPath);
    if (requestPath.startsWith('/api/git/status?')) return options.gitResponse;
    if (requestPath.startsWith('/api/git/worktrees?')) return [];
    if (requestPath.startsWith('/api/session?')) return [];
    return {};
  };

  let mounted = false;
  let sharedData: ReturnType<typeof signal<unknown>> | null = null;
  const createQuery = <T>(config: {
    initialData?: T;
    queryFn: (ctx: { request: typeof request; previous: T | undefined }) => Promise<T>;
  }) => {
    if (!sharedData) {
      sharedData = signal<unknown>(config.initialData);
    }
    const data = sharedData as ReturnType<typeof signal<T | undefined>>;
    const run = async () => {
      const next = await config.queryFn({ request, previous: data() });
      queryData = next;
      data.set(next);
    };
    if (!mounted) {
      mounted = true;
      void run();
    }
    return {
      data,
      isFetching: () => false,
      refetch: async () => {
        queryRefetches += 1;
        await run();
      },
    };
  };

  const palette = {
    dark: true,
    background: '#151515',
    foreground: '#f0f0f0',
    mutedForeground: '#888888',
    hover: '#222222',
    success: '#74b6a5',
    error: '#c66767',
    warning: '#d9a05b',
  };

  const imports: Record<string, unknown> = {
    nsh: {
      cleanup: (work: () => void) => cleanups.push(work),
      Clipboard: { writeText: async () => {} },
      computed: (read: () => unknown) => read,
      effect: (fn: () => void) => {
        effects.push(fn);
        fn();
      },
      keymap: { bind: () => () => {} },
      Scroll: 'Scroll',
      Text: 'Text',
      untracked: (work: () => unknown) => work(),
      View: 'View',
      windowSize: () => ({ width: 1440, height: 900 }),
    },
    'nsh/base': { Button: 'Button' },
    '../ui/src/components/chat/work-status/workStatusSubagents': {
      mergeWorkStatusSubagents: () => [],
    },
    '../ui/src/lib/pathNormalization': {
      normalizeDirectoryKey: (p: string) => p.replace(/\/+$/, ''),
    },
    './chat-background-work': { messageWork: () => ({ tasks: [], blockingShells: [] }) },
    './chat-identity': { NativeAgentAvatar: 'NativeAgentAvatar' },
    './chat-tasks-model': {
      createTasksProjection: () => () => [],
      summarizeTasks: () => ({ completed: 0, total: 0, left: 0 }),
    },
    './desktop-gui-plugins': { DesktopGuiWorkStatus: 'DesktopGuiWorkStatus' },
    './desktop-motion': { DESKTOP_BTN_TRANSITION: {} },
    './desktop-state': {
      desktopOpenRightSidebar: () => {},
      desktopOpenSession: () => {},
      desktopOpenShellLogTab: () => {},
      desktopState: {
        workStatusPanelEnabled: () => true,
        workStatusOverlayOpen: signal(false),
        bottomTerminalExpanded,
        gitStatusRevision,
      },
      desktopWorkStatusFits: () => true,
    },
    './desktop-theme': {
      DESKTOP_GEOMETRY: { headerHeight: 48 },
      desktopColorWithAlpha: (c: string) => c,
      desktopGlassHoverFill: () => '#222222',
      desktopGlassPopoverStyle: () => ({}),
      desktopPalette: () => palette,
    },
    './desktop-shell-log': { extractSessionBackgroundShells: () => [] },
    './Icon': { Icon: 'Icon' },
    './i18n': { t: (key: string) => key },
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
      sessionWork: () => undefined,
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
    effects.length = 0;
    return expand(
      exports.DesktopWorkStatusPanel!({
        target: {
          kind: 'session',
          id: 'ses_1',
          directory: '/workspace/yuri',
          title: 'Test',
          ...(options.remote ? { remote: { hostId: 'remote-1' } } : {}),
        },
        messages,
        busy,
        active,
      }),
    );
  };

  return {
    requests,
    renderTree,
    bumpGitRevision: () => gitStatusRevision.set(gitStatusRevision() + 1),
    setBusy: (next: boolean) => busy.set(next),
    setActive: (next: boolean) => active.set(next),
    setBottomTerminalExpanded: (next: boolean) => bottomTerminalExpanded.set(next),
    setMessages: (next: readonly unknown[]) => messages.set(next),
    refetchCount: () => queryRefetches,
    lastSnapshot: () => queryData,
    dispose: () => cleanups.splice(0).reverse().forEach(work => work()),
  };
}

describe('DesktopWorkStatusPanel git diff stats parity', () => {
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
      expect(f.refetchCount()).toBe(1);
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

      // Backgrounding the chat in the warm LRU pool unmounts the panel and DesktopGuiWorkStatus.
      f.setActive(false);
      expect(f.renderTree()).toEqual([]);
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
});
