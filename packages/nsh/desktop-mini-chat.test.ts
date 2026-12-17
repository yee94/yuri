import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';
import { formatTimeForLocale } from '../ui/src/lib/time-format-core';
import { formatContextTokens } from '../ui/src/mobile/chat/mobileContextUsage';
import * as draftTarget from './desktop-draft-target';
import * as shortcutRegistry from './desktop-shortcut-registry';
import { createTestNshRuntime } from './kit/test-signals';
import * as model from './model';
import type { Project, Session } from './model';
import type * as MiniChat from './desktop-mini-chat';

// `desktop-shortcut-registry` is loaded for real; it only needs these at module scope.
vi.mock('nsh', () => ({
  signal: <T>(initial: T) => Object.assign(() => initial, { set: () => {} }),
  untracked: <T>(fn: () => T) => fn(),
  platform: { os: 'macos', desktop: true },
  keymap: { bind: () => () => {} },
  Storage: { getItem: async () => null, setItem: async () => {} },
}));
vi.mock('./state', () => ({ app: {}, captureHostRequest: () => async () => ({}) }));

type Element = { type: unknown; props: Record<string, unknown>; children: unknown[] };

/** NSH props are reactive, so object-literal JSX props become getters. */
const lazyProps: ts.TransformerFactory<ts.SourceFile> = context => source => {
  const visit: ts.Visitor = node => {
    const next = ts.visitEachChild(node, visit, context);
    if (!ts.isCallExpression(next) || !ts.isIdentifier(next.expression) || next.expression.text !== 'h') return next;
    const [type, props, ...children] = next.arguments;
    const getters = props && ts.isObjectLiteralExpression(props)
      ? ts.factory.updateObjectLiteralExpression(props, props.properties.map(property => ts.isPropertyAssignment(property)
        ? ts.factory.createGetAccessorDeclaration(undefined, property.name, [], undefined, ts.factory.createBlock([ts.factory.createReturnStatement(property.initializer)]))
        : property))
      : props;
    return ts.factory.updateCallExpression(next, next.expression, next.typeArguments, [type!, getters!, ...children]);
  };
  return ts.visitNode(source, visit) as ts.SourceFile;
};

const compiled = ts.transpileModule(
  readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'desktop-mini-chat.tsx'), 'utf8'),
  {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, jsxFactory: 'h' },
    transformers: { after: [lazyProps] },
  },
).outputText;

type KeyEntry = { keystroke: string; handler: () => void; options: Record<string, unknown> };

function load() {
  const runtime = createTestNshRuntime();
  const env = {
    runtime,
    keys: [] as KeyEntry[],
    desktopAvailable: true,
    openFailure: false,
    windows: new Map<string, { focus: ReturnType<typeof vi.fn> }>(),
    opened: [] as Array<{ render: () => unknown; options: Record<string, unknown> }>,
    owners: new Map<string, string>(),
    emitted: [] as Array<[string, string | undefined]>,
    state: {} as Record<string, unknown>,
    focusListener: undefined as undefined | ((e: { focused: boolean }) => void),
    win: {
      set: vi.fn(),
      close: vi.fn(),
      on: (_event: string, listener: (e: { focused: boolean }) => void) => {
        env.focusListener = listener;
        return () => {};
      },
    },
    sessions: runtime.signal<Session[]>([]),
    catalog: runtime.signal<'unknown' | 'complete'>('unknown'),
    mini: {} as typeof MiniChat,
  };
  const projects: Project[] = [{ id: 'p1', name: 'Yuri', path: '/work/yuri' }];
  const field = (name: string) => ({ set: (value: unknown) => { env.state[name] = value; } });
  const style = () => ({});
  const modules: Record<string, unknown> = {
    nsh: {
      ...runtime,
      lifecycle: () => 'active',
      locale: () => 'en-US',
      platform: { os: 'macos', desktop: true },
      Image: 'Image', Scroll: 'Scroll', Text: 'Text', View: 'View',
      keymap: {
        bind: (keys: string | Record<string, () => void>, second: unknown, third?: Record<string, unknown>) => {
          const added: KeyEntry[] = typeof keys === 'string'
            ? [{ keystroke: keys, handler: second as () => void, options: third ?? {} }]
            : Object.entries(keys).map(([keystroke, handler]) => ({ keystroke, handler, options: second as Record<string, unknown> }));
          env.keys.push(...added);
          return () => { env.keys = env.keys.filter(entry => !added.includes(entry)); };
        },
      },
    },
    'nsh/base': { Button: 'Button', Input: 'Input', Popover: 'Popover' },
    'nsh/desktop': {
      get isAvailable() { return env.desktopAvailable; },
      currentWindow: () => env.win,
      Window: {
        get: (id: string) => env.windows.get(id) ?? null,
        open: (render: () => unknown, options: Record<string, unknown>) => {
          if (env.openFailure) throw new Error('no window');
          env.opened.push({ render, options });
          env.windows.set(options.id as string, { focus: vi.fn() });
        },
      },
    },
    '../ui/src/lib/pathNormalization': { normalizePath },
    '../ui/src/lib/search/fuzzySearch': { scoreByFuzzyQuery },
    '../ui/src/lib/time-format-core': { formatTimeForLocale },
    '../ui/src/mobile/chat/mobileContextUsage': { formatContextTokens },
    './desktop-draft-target': draftTarget,
    './desktop-shortcut-registry': { ...shortcutRegistry, desktopShortcutOverrides: runtime.signal({}), safeBindDesktopKeymap: (keystroke: string, handler: () => void, options: Record<string, unknown>) => (modules.nsh as { keymap: { bind: (...args: unknown[]) => () => void } }).keymap.bind(keystroke, handler, options) },
    './model': model,
    './desktop-host-pool': {
      HostRuntimeProvider: 'HostRuntimeProvider',
      useHostRuntime: () => null,
      runWithHostRuntime: <T>(_host: unknown, fn: () => T) => fn(),
    },
    './desktop-state': {
      DesktopWindowStateProvider: 'DesktopWindowStateProvider',
      useDesktopWindowActions: () => modules['./desktop-state'],
      desktopState: {
        zoomFactor: () => 1,
        creatingBot: field('creatingBot'),
        editingBot: field('editingBot'),
        selectedAssistantId: field('selectedAssistantId'),
      },
      getDesktopWindowState: (id: string) => (id === 'main' || id === 'second' ? {} : undefined),
      runWithDesktopWindowState: (id: string, fn: () => void) => { env.state.ranIn = id; fn(); },
      desktopOpenSession: (value: Session) => { env.state.openedSession = value.id; },
      desktopOpenNewSession: (project: Project | null, directory?: string) => { env.state.openedDraft = [project?.id ?? null, directory]; },
      desktopOpenMainTab: (tab: string) => { env.state.tab = tab; },
      desktopShowToast: () => { env.state.toasted = true; },
    },
    './desktop-window-manager': {
      registerMiniChatWindowOwner: (id: string, owner: string) => env.owners.set(id, owner),
      unregisterMiniChatWindowOwner: (id: string) => env.owners.delete(id),
    },
    './desktop-shortcuts': {
      emitDesktopShortcutCommand: (command: string, windowId?: string) => env.emitted.push([command, windowId]),
    },
    './desktop-quit-shortcut-hint': {
      DesktopQuitShortcutHint: 'DesktopQuitShortcutHint',
    },
    './desktop-quit-shortcut': {
      cancelDesktopQuitShortcut: () => {},
    },
    './desktop-abort-escape': {
      DESKTOP_ABORT_ESCAPE_WINDOW_MS: 3000,
      bindDesktopEscapeBlocker: () => {},
    },
    './desktop-theme': {
      DESKTOP_GEOMETRY: { headerHeight: 48 },
      desktopPalette: () => ({ dark: true, background: '#000', foreground: '#fff', mutedForeground: '#999' }),
      desktopColorWithAlpha: (color: string) => color,
      desktopStageOpaqueColor: () => '#fff',
      desktopGlassHoverFill: () => '#111',
      desktopGlassInsetFill: () => '#111',
      desktopGlassPopoverStyle: style,
      desktopGlassSelectionStyle: style,
      desktopGlassToolbarCapsuleActiveStyle: style,
      desktopGlassToolbarCapsuleHoverStyle: style,
      desktopGlassToolbarCapsuleStyle: style,
    },
    './desktop-titlebar': { titleBarRightInset: () => 0 },
    './desktop-motion': { DESKTOP_BTN_TRANSITION: {}, DesktopHorizontalReveal: 'DesktopHorizontalReveal' },
    './Icon': { Icon: 'Icon' },
    './i18n': { t: (key: string) => key, language: () => 'en' },
    './kit': {
      createQuery: () => ({ data: () => undefined, refetch: async () => undefined }),
      createTimeout: () => {
        let handle: ReturnType<typeof setTimeout> | undefined;
        const clear = () => clearTimeout(handle);
        return { clear, schedule: (fn: () => void, ms: number) => { clear(); handle = setTimeout(fn, ms); } };
      },
    },
    './lazy-component': { createLazyComponent: () => 'Lazy' },
    './text-motion': { NativeShimmerText: 'NativeShimmerText' },
    './session-title-generation': { createSessionTitleGeneratingSignal: () => () => false },
    './transcript-time-core': { createNativeContactDateFormatter: () => () => 'today' },
    './state': {
      app: {
        connection: () => ({ id: 'conn' }),
        sessions: () => env.sessions(),
        projects: () => projects,
        bots: () => [],
        activeProjectId: () => null,
        notificationCatalog: () => ({ domains: { sessions: env.catalog(), bots: env.catalog() }, error: null }),
      },
      refresh: async () => {},
    },
  };
  const exports = {} as typeof MiniChat;
  new Function('exports', 'require', 'h', 'If', 'Each', compiled)(
    exports,
    (name: string) => {
      if (!(name in modules)) throw new Error(`Unexpected import: ${name}`);
      return modules[name];
    },
    (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props: props ?? {}, children }),
    'If',
    'Each',
  );
  env.mini = exports;
  return env;
}

let env: ReturnType<typeof load>;

const session = (id: string, extra: Partial<Session> = {}): Session => ({
  id,
  title: `Title ${id}`,
  directory: '/work/yuri',
  updated: 1,
  ...extra,
});
const sessionRequest = (id: string): MiniChat.DesktopMiniChatRequest => ({
  mode: 'session',
  session: session(id),
  ownerWindowId: 'main',
});

function find(node: unknown, match: (element: Element) => boolean): Element | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, match);
      if (found) return found;
    }
    return null;
  }
  if (!node || typeof node !== 'object') return null;
  const element = node as Element;
  return match(element) ? element : find(element.children, match);
}
const byTestID = (tree: Element, testID: string) => find(tree, element => element.props.testID === testID)!;

type SurfaceProps = Parameters<typeof MiniChat.DesktopMiniChatSurface>[0];

function mountSurface(deps: MiniChat.DesktopMiniChatDeps = {}, request = sessionRequest('s1'), ownerHost: unknown = null) {
  env.mini.openDesktopMiniChatWindow(request, deps);
  const root = env.opened.at(-1)!.render() as Element;
  const props = find(root, node => node.type === env.mini.DesktopMiniChatSurface)!.props as unknown as SurfaceProps;
  const tree = env.mini.DesktopMiniChatSurface({
    winId: props.winId,
    testID: props.testID,
    view: props.view,
    ownerWindowId: props.ownerWindowId,
    ownerHost: ownerHost as never,
    deps: props.deps,
  }) as unknown as Element;
  const content = () => {
    const each = find(tree, element => element.type === 'Each')!;
    return (each.children[0] as () => Element)();
  };
  return { tree, props, content };
}

const press = (keystroke: string) => {
  const entry = env.keys.find(item => item.keystroke === keystroke);
  expect(entry, keystroke).toBeDefined();
  entry!.handler();
};

beforeEach(() => {
  env = load();
});

afterEach(() => {
  env.runtime.disposeAll();
  vi.useRealTimers();
});

describe('MiniChat pure helpers', () => {
  it('keeps the established window id format per mode', () => {
    expect(env.mini.resolveMiniChatWindowId('conn', sessionRequest('ses_1'))).toBe('mini-chat:conn:ses_1');
    expect(env.mini.resolveMiniChatWindowId('conn', { mode: 'assistant', assistantId: 'a1', ownerWindowId: 'main' })).toBe(
      'mini-chat:conn:assistant:a1',
    );
    expect(env.mini.resolveMiniChatWindowId('conn', { mode: 'draft', ownerWindowId: 'main' }, 3)).toBe('mini-chat:conn:draft:3');
  });

  it('labels the subtitle from the registered project, falling back to the directory name', () => {
    const projects: Project[] = [{ id: 'p1', name: 'Yuri', path: '/work/yuri' }];
    expect(env.mini.resolveMiniChatHeaderSubtitle({ directory: '/work/yuri/pkg', projects, gitBranch: 'main' })).toEqual({
      project: 'Yuri',
      branch: 'main',
    });
    expect(env.mini.resolveMiniChatHeaderSubtitle({ directory: '/tmp/other', projects, gitBranch: 'HEAD' })).toEqual({
      project: 'other',
      branch: null,
    });
    expect(
      env.mini.resolveMiniChatHeaderSubtitle({
        directory: '/trees/feature',
        projects,
        projectId: 'p1',
        session: session('s', { metadata: { yuri: { worktree: { branch: 'feat/x' } } } }),
      }),
    ).toEqual({ project: 'Yuri', branch: 'feat/x' });
  });

  it('draws a clamped context ring and formats pending usage', () => {
    const arc = (percentage: number, pending = false) =>
      decodeURIComponent(env.mini.buildMiniChatContextRingSvg({ percentage, pending, dark: false, mutedForeground: '#777' }));
    expect(arc(100)).toContain('stroke-dashoffset="0.00"');
    expect(arc(400)).toBe(arc(100));
    expect(arc(80, true)).toBe(arc(0));
    const usage = { totalTokens: 1, contextLimit: 2, outputLimit: 0, percentage: 1234, pending: false };
    expect(env.mini.formatMiniChatContextPercent(usage, 'wait')).toBe('999.0%');
    expect(env.mini.formatMiniChatContextPercent({ ...usage, pending: true }, 'wait')).toBe('wait');
  });

  it('only declares a session missing on a complete catalog', () => {
    const base = { found: false, catalogComplete: true, seen: false, child: false };
    expect(env.mini.resolveMiniChatSessionPresence({ ...base, found: true })).toBe('present');
    expect(env.mini.resolveMiniChatSessionPresence({ ...base, catalogComplete: false })).toBe('pending');
    expect(env.mini.resolveMiniChatSessionPresence({ ...base, child: true })).toBe('present');
    expect(env.mini.resolveMiniChatSessionPresence({ ...base, child: true, seen: true })).toBe('missing');
    expect(env.mini.resolveMiniChatSessionPresence(base)).toBe('missing');
  });

  it('lists only openable sessions in the switcher', () => {
    const items = [session('a'), session('b', { directory: '' }), session('c')];
    expect(env.mini.filterMiniChatSessions(items, '').map(item => item.id)).toEqual(['a', 'c']);
    expect(env.mini.filterMiniChatSessions(items, 'Title c').map(item => item.id)).toContain('c');
  });

  it('limits assistant shortcuts and honors overrides', () => {
    const assistant = env.mini.resolveMiniChatShortcutBindings(true, {});
    expect(assistant.map(item => item.target.kind)).toEqual(['close', 'new-mini-chat', 'command', 'command']);
    const full = env.mini.resolveMiniChatShortcutBindings(false, {});
    const keyFor = (list: typeof full, command: string) =>
      list.find(item => item.target.kind === 'command' && item.target.command === command)?.keystroke;
    expect(keyFor(assistant, 'focus-input')).toBe('mod+i');
    expect(keyFor(assistant, 'find-in-conversation')).toBe('mod+f');
    expect(keyFor(full, 'find-in-conversation')).toBe('mod+f');
    expect(keyFor(full, 'cycle-favorite-model-forward')).toBe('ctrl+]');
    expect(keyFor(full, 'cycle-favorite-model-backward')).toBe('ctrl+[');
    expect(full.find(item => item.doublePress)?.keystroke).toBe('escape');
    expect(keyFor(env.mini.resolveMiniChatShortcutBindings(false, { focus_input: 'mod+l' }), 'focus-input')).toBe('mod+l');
  });
});

describe('openDesktopMiniChatWindow', () => {
  it('opens a normal-level window once per session and registers its owner', () => {
    env.mini.openDesktopMiniChatWindow(sessionRequest('s1'));
    env.mini.openDesktopMiniChatWindow(sessionRequest('s1'));
    expect(env.opened).toHaveLength(1);
    expect(env.opened[0]!.options).toMatchObject({ id: 'mini-chat:conn:s1', level: 'normal' });
    expect(env.windows.get('mini-chat:conn:s1')!.focus).toHaveBeenCalledOnce();
    expect(env.owners.get('mini-chat:conn:s1')).toBe('conn');
  });

  it('never deduplicates drafts', () => {
    env.mini.openDesktopMiniChatWindow({ mode: 'draft', ownerWindowId: 'main' });
    env.mini.openDesktopMiniChatWindow({ mode: 'draft', ownerWindowId: 'main' });
    expect(env.opened.map(item => item.options.id)).toEqual(['mini-chat:conn:draft:1', 'mini-chat:conn:draft:2']);
  });

  it('deduplicates by what a window currently shows after an in-place switch', () => {
    const { props } = mountSurface();
    props.view.set({ mode: 'session', session: session('s2') });
    env.mini.openDesktopMiniChatWindow(sessionRequest('s2'));
    expect(env.opened).toHaveLength(1);
    expect(env.windows.get('mini-chat:conn:s1')!.focus).toHaveBeenCalledOnce();
    env.mini.openDesktopMiniChatWindow(sessionRequest('s1'));
    expect(env.opened).toHaveLength(2);
    expect(String(env.opened[1]!.options.id)).toMatch(/^mini-chat:conn:s1:alt:\d+$/);
  });

  it('ignores sessions without a directory', () => {
    env.mini.openDesktopMiniChatWindow({ mode: 'session', session: session('s', { directory: '' }), ownerWindowId: 'main' });
    expect(env.opened).toHaveLength(0);
  });

  it('falls back to the main window when windows are unavailable or fail to open', () => {
    const onOpenInMain = vi.fn();
    env.desktopAvailable = false;
    env.mini.openDesktopMiniChatWindow(sessionRequest('s1'), { onOpenInMain });
    env.desktopAvailable = true;
    env.openFailure = true;
    env.mini.openDesktopMiniChatWindow(sessionRequest('s2'), { onOpenInMain });
    expect(onOpenInMain).toHaveBeenCalledTimes(2);
    expect(env.owners.size).toBe(0);
    expect(env.state.toasted).toBe(true);
  });
});

describe('openDesktopMiniChatTargetInMain', () => {
  it('navigates the owner window per mode and never targets a closed one', () => {
    env.mini.openDesktopMiniChatTargetInMain({ ...sessionRequest('s1'), ownerWindowId: 'second' }, null);
    expect(env.state).toMatchObject({ ranIn: 'second', openedSession: 's1' });
    env.mini.openDesktopMiniChatTargetInMain({ mode: 'draft', directory: '/work/yuri', ownerWindowId: 'gone' }, null);
    expect(env.state).toMatchObject({ ranIn: 'main', openedDraft: ['p1', '/work/yuri'] });
    env.mini.openDesktopMiniChatTargetInMain({ mode: 'assistant', assistantId: 'a1', ownerWindowId: 'main' }, null);
    expect(env.state).toMatchObject({ selectedAssistantId: 'a1', tab: 'assistant' });
  });
});

describe('DesktopMiniChatSurface', () => {
  it('toggles window level from the pin button', () => {
    const { tree } = mountSurface();
    expect(env.win.set).toHaveBeenCalledWith({ level: 'normal' });
    (byTestID(tree, 'desktop-mini-chat-pin-button').props.onPress as () => void)();
    expect(env.win.set).toHaveBeenLastCalledWith({ level: 'floating' });
  });

  it('opens what is currently shown in the main window and closes itself', () => {
    const onOpenInMain = vi.fn();
    const { tree, props } = mountSurface({ onOpenInMain });
    props.view.set({ mode: 'session', session: session('s2') });
    const button = byTestID(tree, 'desktop-mini-chat-open-main-button');
    expect(button.props.accessibilityLabel).toBe('miniChat.actions.openMainAria');
    (button.props.onPress as () => void)();
    expect(onOpenInMain).toHaveBeenCalledWith({ mode: 'session', session: session('s2'), ownerWindowId: 'main' });
    expect(env.win.close).toHaveBeenCalledOnce();
  });

  it('binds shortcuts only while focused and targets its own window', () => {
    const onOpenDraftMiniChat = vi.fn();
    const { props } = mountSurface({ onOpenDraftMiniChat });
    press('mod+i');
    expect(env.emitted).toEqual([['focus-input', 'mini-chat:conn:s1']]);
    press('mod+w');
    expect(env.win.close).toHaveBeenCalledOnce();

    press('escape');
    expect(env.emitted).toHaveLength(1);
    press('escape');
    expect(env.emitted.at(-1)).toEqual(['abort-active-run', 'mini-chat:conn:s1']);

    press(env.mini.resolveMiniChatShortcutBindings(false, {}).find(item => item.target.kind === 'new-draft')!.keystroke);
    expect(props.view()).toMatchObject({ mode: 'draft', directory: '/work/yuri', projectId: 'p1' });

    env.focusListener!({ focused: false });
    expect(env.keys).toEqual([]);
    env.focusListener!({ focused: true });
    expect(env.keys.length).toBeGreaterThan(0);
  });

  it('reports the viewed session to the owner host and clears it on blur', () => {
    const setViewedSession = vi.fn();
    const host = {
      connectionId: 'conn',
      connection: () => ({ id: 'conn' }),
      runtimeScope: () => null,
      epoch: () => 7,
      sessions: () => [],
      projects: () => [],
      bots: () => [],
      activeProjectId: () => null,
      notificationCatalog: () => ({ domains: { sessions: 'unknown', bots: 'unknown' }, error: null }),
      attention: { setViewedSession },
    };
    const scope = JSON.stringify([7, 'conn']);
    const { props } = mountSurface({}, sessionRequest('s1'), host);
    expect(setViewedSession).toHaveBeenLastCalledWith(scope, 's1', 'mini-chat:conn:s1');
    props.view.set({ mode: 'session', session: session('s2') });
    expect(setViewedSession).toHaveBeenLastCalledWith(scope, 's2', 'mini-chat:conn:s1');
    env.focusListener!({ focused: false });
    expect(setViewedSession).toHaveBeenLastCalledWith(scope, null, 'mini-chat:conn:s1');
  });

  it('releases the window owner when the window is disposed', () => {
    mountSurface();
    expect(env.owners.has('mini-chat:conn:s1')).toBe(true);
    env.runtime.disposeAll();
    expect(env.owners.has('mini-chat:conn:s1')).toBe(false);
  });

  it('swaps a draft for the created session in the same window', () => {
    const { props, content } = mountSurface({}, { mode: 'draft', directory: '/work/yuri', projectId: 'p1', ownerWindowId: 'main' });
    const draft = content();
    expect(draft.props).toMatchObject({
      miniChat: true,
      windowId: 'mini-chat:conn:draft:1',
      initialDirectory: '/work/yuri',
      initialProjectId: 'p1',
    });
    (draft.props.onSessionCreated as (value: Session) => void)(session('created'));
    expect(props.view()).toEqual({ mode: 'session', session: session('created') });
    expect(env.opened).toHaveLength(1);
  });

  it('shows unavailable only after a removed session stays missing from a complete catalog', () => {
    vi.useFakeTimers();
    env.sessions.set([session('s1')]);
    env.catalog.set('complete');
    const { content } = mountSurface();
    const gate = content();
    expect(gate.props.when).toBe(true);
    env.sessions.set([]);
    vi.advanceTimersByTime(1499);
    expect(gate.props.when).toBe(true);
    vi.advanceTimersByTime(1);
    expect(gate.props.when).toBe(false);
    env.sessions.set([session('s1')]);
    expect(gate.props.when).toBe(true);
  });

  it('follows a session moved to another directory', () => {
    const { props } = mountSurface();
    env.sessions.set([session('s1', { directory: '/work/yuri-tree' })]);
    expect(props.view()).toMatchObject({ mode: 'session', session: { directory: '/work/yuri-tree' } });
  });
});
