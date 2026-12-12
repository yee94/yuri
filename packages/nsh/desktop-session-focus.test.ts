import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as radashi from 'radashi';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  type ContextImpl<T> = {
    (): T;
    Provider: (props: { value: T; children?: unknown }) => unknown;
  };

  const storageMap = new Map<string, string>();
  function signal<T>(initial: T) {
    let value = initial;
    const read = (() => value) as { (): T; set: (next: T) => void; update: (fn: (prev: T) => T) => void };
    read.set = (next: T) => {
      value = next;
    };
    read.update = (fn: (prev: T) => T) => {
      value = fn(value);
    };
    return read;
  }

  function makeContext<T>(defaultValue: T): ContextImpl<T> {
    const stack: T[] = [];
    const read = (() => (stack.length > 0 ? stack[stack.length - 1]! : defaultValue)) as ContextImpl<T>;
    read.Provider = (props: { value: T; children?: unknown }) => {
      stack.push(props.value);
      try {
        return typeof props.children === 'function' ? (props.children as () => unknown)() : props.children;
      } finally {
        stack.pop();
      }
    };
    return read;
  }

  return {
    signal,
    makeContext,
    storageMap,
  };
});

vi.mock('nsh', () => ({
  signal: (...args: unknown[]) => (hoisted.signal as (...a: unknown[]) => unknown)(...args),
  computed: <T>(fn: () => T) => fn,
  effect: () => {},
  batch: <T>(fn: () => T) => fn(),
  untracked: <T>(fn: () => T) => fn(),
  cleanup: () => {},
  context: hoisted.makeContext,
  colorScheme: () => 'dark' as const,
  locale: () => 'zh-CN',
  setColorScheme: () => {},
  token: () => '#1a1a1a',
  platform: { os: 'macos', desktop: true },
  host: { params: { desktop: true }, on: () => () => {} },
  Storage: {
    getItem: async (key: string) => hoisted.storageMap.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      hoisted.storageMap.set(key, value);
    },
    removeItem: async (key: string) => {
      hoisted.storageMap.delete(key);
    },
  },
}));

vi.mock('./desktop-motion', () => ({
  desktopConfigureDisclosureLayout: () => {},
}));

vi.mock('./i18n', () => ({
  t: (key: string) => key,
}));

vi.mock('./desktop-theme', () => ({
  DESKTOP_GEOMETRY: {
    sidebarDefaultWidth: 264,
    contextPanelDefaultWidth: 420,
    rightSidebarDefaultWidth: 264,
    bottomTerminalDefaultHeight: 240,
  },
}));

import {
  createDesktopWindowState,
  desktopClearPendingComposerFocus,
  desktopComposerFocusTargetKey,
  desktopOpenNewSession,
  desktopOpenSession,
  desktopRequestComposerFocus,
  desktopResetForHostSwitch,
  desktopState,
  disposeDesktopWindowState,
  listDesktopWindowIds,
  runWithDesktopWindowState,
} from './desktop-state';

const root = path.dirname(fileURLToPath(import.meta.url));

describe('Desktop NSH session switch composer focus', () => {
  beforeEach(() => {
    hoisted.storageMap.clear();
    desktopClearPendingComposerFocus();
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const id of listDesktopWindowIds()) {
      if (id !== 'main') disposeDesktopWindowState(id);
    }
    desktopClearPendingComposerFocus();
  });

  it('requests composer focus on desktopOpenSession, increments nonce on same-session re-click, and supports opt-out', () => {
    const sesA = { id: 'ses-a', title: 'Session A', directory: '/repo-a', updated: 1 };
    const sesB = { id: 'ses-b', title: 'Session B', directory: '/repo-b', updated: 2 };

    desktopOpenSession(sesA);
    const first = desktopState.pendingComposerFocus();
    expect(first).not.toBeNull();
    expect(first?.targetKey).toBe('session:ses-a:/repo-a');

    // Re-opening the same session (e.g., clicking it in sidebar while focus is elsewhere) bumps nonce
    desktopOpenSession(sesA);
    const repeat = desktopState.pendingComposerFocus();
    expect(repeat?.targetKey).toBe('session:ses-a:/repo-a');
    expect(repeat!.nonce).toBeGreaterThan(first!.nonce);

    // Clearing with stale nonce does not clear the newer request
    desktopClearPendingComposerFocus(first!.nonce);
    expect(desktopState.pendingComposerFocus()?.nonce).toBe(repeat!.nonce);

    // Clearing with matching nonce clears it
    desktopClearPendingComposerFocus(repeat!.nonce);
    expect(desktopState.pendingComposerFocus()).toBeNull();

    // Opting out preserves null pendingComposerFocus
    desktopOpenSession(sesB, { focusComposer: false });
    expect(desktopState.activeChat()?.id).toBe('ses-b');
    expect(desktopState.pendingComposerFocus()).toBeNull();
  });

  it('requests draft composer focus on desktopOpenNewSession and clears it on host switch', () => {
    desktopOpenNewSession(null, '/repo-a');
    expect(desktopState.pendingComposerFocus()?.targetKey).toBe('draft');

    desktopResetForHostSwitch();
    expect(desktopState.pendingComposerFocus()).toBeNull();
  });

  it('formats assistant and session target keys distinctly and isolates requests per window', () => {
    expect(desktopComposerFocusTargetKey({ kind: 'session', id: 'ses-1', directory: '/repo' })).toBe(
      'session:ses-1:/repo',
    );
    expect(desktopComposerFocusTargetKey({ kind: 'assistant', id: 'bot-1', directory: '/repo' })).toBe(
      'assistant:bot-1',
    );

    const winMain = createDesktopWindowState('main');
    const winSecondary = createDesktopWindowState('main-2');

    runWithDesktopWindowState(winMain, () => {
      desktopOpenSession({ id: 'ses-main', title: 'Main', directory: '/main', updated: 1 });
    });

    expect(winMain.state.pendingComposerFocus()?.targetKey).toBe('session:ses-main:/main');
    expect(winSecondary.state.pendingComposerFocus()).toBeNull();

    runWithDesktopWindowState(winSecondary, () => {
      desktopRequestComposerFocus('assistant:bot-2');
    });
    expect(winSecondary.state.pendingComposerFocus()?.targetKey).toBe('assistant:bot-2');
    expect(winMain.state.pendingComposerFocus()?.targetKey).toBe('session:ses-main:/main');
  });

  it('does not let restored bottom terminal steal focus when switching sessions, but focuses on explicit open or expanded terminal', () => {
    vi.useFakeTimers();

    const compiledShortcuts = ts.transpileModule(
      readFileSync(path.join(root, 'desktop-shortcuts.tsx'), 'utf8'),
      {
        fileName: path.join(root, 'desktop-shortcuts.tsx'),
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2023,
          jsx: ts.JsxEmit.React,
          jsxFactory: 'jsx',
        },
      },
    ).outputText;

    const compiledDock = ts.transpileModule(
      readFileSync(path.join(root, 'desktop-terminal-dock.tsx'), 'utf8'),
      {
        fileName: path.join(root, 'desktop-terminal-dock.tsx'),
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2023,
          jsx: ts.JsxEmit.React,
          jsxFactory: 'jsx',
        },
      },
    ).outputText;

    type SignalBox<T> = { (): T; set: (v: T) => void; update: (fn: (prev: T) => T) => void };
    const makeSignal = <T,>(initial: T): SignalBox<T> => {
      let value = initial;
      const fn = (() => value) as SignalBox<T>;
      fn.set = next => { value = next; };
      fn.update = updater => { value = updater(value); };
      return fn;
    };

    const effects: Array<() => void> = [];
    const cleanups: Array<() => void> = [];
    const jsx = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
      type,
      props: { ...(props ?? {}), children },
    });

    const nshStub = {
      Button: 'Button',
      Each: 'Each',
      If: 'If',
      Popover: 'Popover',
      Scroll: 'Scroll',
      Terminal: 'Terminal',
      Text: 'Text',
      View: 'View',
      batch: (fn: () => void) => fn(),
      cleanup: (fn: () => void) => { cleanups.push(fn); },
      clipboard: { write: () => {} },
      computed: <T,>(fn: () => T) => fn,
      effect: (fn: () => void) => { effects.push(fn); fn(); },
      host: { available: () => false, on: () => () => {}, call: async () => ({}) },
      lifecycle: { on: () => () => {} },
      platform: { os: 'macos' },
      signal: makeSignal,
      untracked: <T,>(fn: () => T) => fn(),
    };

    const shortcutsExports: Record<string, unknown> = {};
    vm.runInNewContext(
      `(function(exports, require, module, jsx) {\n${compiledShortcuts}\n})`,
      { console, Date, Math, Set, Map, JSON, Number, Array, Object, Promise },
    )(
      shortcutsExports,
      (id: string) => {
        if (id === 'nsh') return nshStub;
        if (id === './Icon') return { Icon: 'Icon' };
        if (id === './i18n') return { t: (k: string) => k };
        if (id === './desktop-shortcut-registry') {
          return { formatDesktopShortcutDisplay: () => '', getEffectiveDesktopShortcutCombo: () => '' };
        }
        if (id === './desktop-theme') {
          return { desktopPalette: () => ({ dark: true, foreground: '#fff', mutedForeground: '#888' }) };
        }
        throw new Error(`Unexpected shortcuts require: ${id}`);
      },
      { exports: shortcutsExports },
      jsx,
    );

    const shortcuts = shortcutsExports as {
      emitDesktopShortcutCommand: (cmd: string, targetWindowId?: string) => void;
      isDesktopTerminalFocused: (windowId?: string) => boolean;
      setDesktopTerminalFocused: (focused: boolean, windowId?: string) => void;
      subscribeDesktopShortcutCommand: (listener: (cmd: string, targetWindowId?: string) => void) => () => void;
    };

    const bottomTerminalOpen = makeSignal(false);
    const bottomTerminalExpanded = makeSignal(false);
    const activeMainTab = makeSignal<'chat' | 'assistant'>('chat');
    const activeChat = makeSignal<{ kind: 'session'; id: string; directory: string } | null>({
      kind: 'session',
      id: 'ses-a',
      directory: '/repo-a',
    });
    const draftDirectory = makeSignal('/repo-a');
    const terminalFocusCalls: string[] = [];
    let dockTabsSignal: SignalBox<unknown[]> | null = null;

    const createStoreMock = <T extends Record<string, unknown>>(initial: T) => {
      const store: Record<string, SignalBox<unknown>> = {};
      for (const [k, v] of Object.entries(initial)) store[k] = makeSignal(v);
      if ('tabs' in store && Array.isArray(initial.tabs)) {
        dockTabsSignal = store.tabs as SignalBox<unknown[]>;
      }
      const setStore = ((keyOrPatch: string | Partial<T> | ((prev: T) => Partial<T>), val?: unknown) => {
        if (typeof keyOrPatch === 'string') {
          store[keyOrPatch]!.set(typeof val === 'function' ? (val as (p: unknown) => unknown)(store[keyOrPatch]!()) : val);
        } else if (typeof keyOrPatch === 'function') {
          const snapshot = Object.fromEntries(Object.entries(store).map(([k, s]) => [k, s()])) as T;
          const next = keyOrPatch(snapshot);
          for (const [k, v] of Object.entries(next)) store[k]?.set(v);
        } else {
          for (const [k, v] of Object.entries(keyOrPatch)) store[k]?.set(v);
        }
      }) as ((k: string | Partial<T> | ((prev: T) => Partial<T>), v?: unknown) => void) & { reset: () => void };
      setStore.reset = () => {
        for (const [k, v] of Object.entries(initial)) store[k]!.set(v);
      };
      return [store, setStore] as const;
    };

    let shellLogListener: ((req: { id: string; directory: string; command?: string }) => void) | null = null;
    const dockExports: Record<string, unknown> = {};
    vm.runInNewContext(
      `(function(exports, require, module, jsx, setTimeout, clearTimeout) {\n${compiledDock}\n})`,
      { console, Date, Math, Set, Map, JSON, Number, Array, Object, Promise, If: 'If', Each: 'Each' },
    )(
      dockExports,
      (id: string) => {
        if (id === 'nsh') return nshStub;
        if (id === 'nsh/base') return { Button: 'Button', Popover: 'Popover', Terminal: 'Terminal' };
        if (id === './Icon') return { Icon: 'Icon' };
        if (id === './i18n') return { t: (k: string) => k };
        if (id === './model') {
          return {
            record: (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {}),
            text: (v: unknown) => (typeof v === 'string' ? v : ''),
          };
        }
        if (id === './kit') {
          return {
            createActive: () => () => true,
            createDebouncedCallback: (fn: () => void) => ({ run: fn, cancel: () => {} }),
            createInterval: () => {},
            createKeySet: () => ({ add: () => {}, delete: () => {}, has: () => false, clear: () => {} }),
            createStore: createStoreMock,
            createTimeout: () => {
              let timer: ReturnType<typeof setTimeout> | null = null;
              return {
                schedule: (fn: () => void, ms: number) => {
                  if (timer) clearTimeout(timer);
                  timer = setTimeout(fn, ms);
                },
                clear: () => {
                  if (timer) {
                    clearTimeout(timer);
                    timer = null;
                  }
                },
              };
            },
          };
        }
        if (id === './state') {
          return {
            app: {
              projects: () => [],
              connection: () => ({ id: 'local', authorizationID: '' }),
              runtimeScope: () => 'local',
            },
            sessionWork: () => ({ executing: new Set(), identities: new Map(), shells: [] }),
          };
        }
        if (id === './appearance') return { nativeAppearance: { current: () => ({ terminalFontSize: 12 }) } };
        if (id === './desktop-motion') {
          return {
            DESKTOP_BTN_TRANSITION: {},
            DESKTOP_CLOSE_ACTIVE_STYLE: {},
            DESKTOP_ICON_SPRING_ACTIVE_STYLE: {},
            DESKTOP_SOLID_ACTIVE_STYLE: {},
            DesktopSpinner: 'DesktopSpinner',
            desktopCloseButtonHoverStyle: () => ({}),
            desktopIconSpringHoverStyle: () => ({}),
            desktopSpringTransition: () => ({}),
          };
        }
        if (id === './desktop-state') {
          const actions = {
            desktopCurrentDirectory: () => activeChat()?.directory || draftDirectory() || '/repo',
            desktopTerminalScopeKey: (chat: { id?: string } | null, dir: string) =>
              chat?.id ? `session:${chat.id}` : `draft:${dir || '.'}`,
            desktopState: {
              bottomTerminalOpen,
              bottomTerminalExpanded,
              activeMainTab,
              activeChat,
              draftDirectory,
            },
            desktopToggleBottomTerminal: () => bottomTerminalOpen.set(!bottomTerminalOpen()),
            hasPendingDesktopShellLogRequest: () => false,
            schedulePersistDesktopLayout: () => {},
            subscribeDesktopShellLogRequests: (_winId: string, listener: (req: { id: string; directory: string; command?: string }) => void) => {
              shellLogListener = listener;
              return () => {
                shellLogListener = null;
              };
            },
            useDesktopWindowState: () => ({ windowId: 'main' }),
          };
          return { ...actions, useDesktopWindowActions: () => actions };
        }
        if (id === './desktop-theme') {
          return {
            desktopColorWithAlpha: (c: string) => c,
            desktopElevatedPaneStyle: () => ({}),
            desktopGlassDividerColor: () => '#222',
            desktopGlassHoverFill: () => '#222',
            desktopGlassPopoverStyle: () => ({}),
            desktopPalette: () => ({
              background: '#000',
              border: '#222',
              foreground: '#fff',
              mutedForeground: '#888',
              selection: '#333',
              hover: '#222',
              card: '#111',
              buttonSolid: '#333',
              buttonSolidHover: '#444',
              error: '#f00',
              success: '#0f0',
              warning: '#fa0',
            }),
          };
        }
        if (id === './desktop-shell-log') {
          return {
            createDesktopShellLogStream: () => ({ reload: () => {}, stop: async () => true, dispose: () => {} }),
            fetchWorkspaceShells: async () => [],
            formatShellBytes: () => '0 B',
            formatShellDuration: () => '',
            summarizeShellCommand: (c: string, f = 'Agent Shell') => c || f,
          };
        }
        if (id === './desktop-shortcuts') return shortcuts;
        if (id === 'radashi') return radashi;
        throw new Error(`Unexpected desktop-terminal-dock require: ${id}`);
      },
      { exports: dockExports },
      jsx,
      setTimeout,
      clearTimeout,
    );

    type TreeNode = {
      type?: unknown;
      props?: Record<string, unknown> & { children?: unknown[] };
    };

    const collectTerminalRefs = (node: unknown, out: Array<{ testID?: string; ref?: (r: unknown) => void }>) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) collectTerminalRefs(item, out);
        return;
      }
      const el = node as TreeNode;
      if (el.type === 'Terminal' && typeof el.props?.ref === 'function') {
        out.push({ testID: el.props.testID as string | undefined, ref: el.props.ref as (r: unknown) => void });
      }
      const children = el.props?.children;
      if (Array.isArray(children)) {
        for (const child of children) {
          if (typeof child === 'function') {
            try {
              collectTerminalRefs((child as () => unknown)(), out);
            } catch {
              // Ignore render-prop branches requiring item accessors.
            }
          } else {
            collectTerminalRefs(child, out);
          }
        }
      }
    };

    const findTerminalEachRender = (node: unknown): ((item: () => unknown) => unknown) | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findTerminalEachRender(item);
          if (hit) return hit;
        }
        return null;
      }
      const el = node as TreeNode;
      if (el.type === 'Each' && typeof el.props?.children?.[0] === 'function') {
        const fn = el.props.children[0] as (item: () => unknown) => unknown;
        if (fn.toString().includes('desktop-terminal-surface-')) return fn;
      }
      if (Array.isArray(el.props?.children)) {
        for (const child of el.props.children) {
          const hit = findTerminalEachRender(child);
          if (hit) return hit;
        }
      }
      return null;
    };

    const tree = (dockExports.DesktopTerminalDock as () => TreeNode)();
    const renderTerminalTab = findTerminalEachRender(tree);
    expect(renderTerminalTab).not.toBeNull();
    const attachedTabIds = new Set<string>();
    const rerunEffects = () => {
      for (const fn of effects) fn();
    };
    const attachRenderedTerminals = () => {
      const liveTabs = (dockTabsSignal?.() ?? []) as Array<{ id: string }>;
      for (const entry of liveTabs) {
        if (attachedTabIds.has(entry.id)) continue;
        attachedTabIds.add(entry.id);
        const terminals: Array<{ testID?: string; ref?: (r: unknown) => void }> = [];
        collectTerminalRefs(renderTerminalTab!(() => entry), terminals);
        for (const item of terminals) {
          const id = item.testID ?? entry.id;
          item.ref?.({
            focus: () => terminalFocusCalls.push(id),
            write: () => {},
            node: { blur: () => {} },
          });
        }
      }
    };

    // 1. User opens terminal inside ses-a -> focuses terminal
    bottomTerminalOpen.set(true);
    rerunEffects();
    attachRenderedTerminals();
    vi.advanceTimersByTime(32);
    expect(terminalFocusCalls.length).toBeGreaterThan(0);

    // Mark terminal focused while in ses-a
    tree.props?.onFocusIn && (tree.props.onFocusIn as () => void)();
    expect(shortcuts.isDesktopTerminalFocused('main')).toBe(true);

    // 2. Switch to ses-b which also has bottomTerminalOpen=true (not expanded)
    terminalFocusCalls.length = 0;
    activeChat.set({ kind: 'session', id: 'ses-b', directory: '/repo-b' });
    bottomTerminalOpen.set(true);
    bottomTerminalExpanded.set(false);
    rerunEffects();
    attachRenderedTerminals();
    vi.advanceTimersByTime(32);
    expect(terminalFocusCalls).toEqual([]);
    expect(shortcuts.isDesktopTerminalFocused('main')).toBe(false);

    // 3. Switch back to ses-a (retained terminal tab, not expanded) -> still yields focus to composer
    terminalFocusCalls.length = 0;
    activeChat.set({ kind: 'session', id: 'ses-a', directory: '/repo-a' });
    bottomTerminalOpen.set(true);
    bottomTerminalExpanded.set(false);
    rerunEffects();
    vi.advanceTimersByTime(32);
    expect(terminalFocusCalls).toEqual([]);

    // 4. Explicit new-terminal-tab inside current session focuses terminal again
    shortcuts.emitDesktopShortcutCommand('new-terminal-tab', 'main');
    rerunEffects();
    attachRenderedTerminals();
    vi.advanceTimersByTime(32);
    expect(terminalFocusCalls.length).toBeGreaterThan(0);

    // 5. Switch to ses-b with expanded terminal (chat pane hidden) -> terminal takes focus
    terminalFocusCalls.length = 0;
    activeChat.set({ kind: 'session', id: 'ses-b', directory: '/repo-b' });
    bottomTerminalOpen.set(true);
    bottomTerminalExpanded.set(true);
    rerunEffects();
    vi.advanceTimersByTime(32);
    expect(terminalFocusCalls.length).toBeGreaterThan(0);

    // 6. Opening a running read-only shellLog tab takes terminal focus and supports Cmd+T (new-terminal-tab)
    terminalFocusCalls.length = 0;
    shortcuts.setDesktopTerminalFocused(false, 'main');
    bottomTerminalExpanded.set(false);
    shellLogListener?.({ id: 'sh_live_1', directory: '/repo-b', command: 'bun run test' });
    rerunEffects();
    attachRenderedTerminals();
    expect(shortcuts.isDesktopTerminalFocused('main')).toBe(true);
    vi.advanceTimersByTime(40);
    expect(terminalFocusCalls.some(id => id.includes('shell-log-'))).toBe(true);

    // Pressing Cmd+T while the running shellLog tab is active spawns a new PTY tab and preserves focus across blur
    const tabsBeforeCmdT = ((dockTabsSignal?.() ?? []) as Array<{ id: string; kind: string }>).length;
    terminalFocusCalls.length = 0;
    shortcuts.emitDesktopShortcutCommand('new-terminal-tab', 'main');
    tree.props?.onFocusOut && (tree.props.onFocusOut as () => void)();
    expect(shortcuts.isDesktopTerminalFocused('main')).toBe(true);
    rerunEffects();
    attachRenderedTerminals();
    vi.advanceTimersByTime(32);
    const tabsAfterCmdT = (dockTabsSignal?.() ?? []) as Array<{ id: string; kind: string }>;
    expect(tabsAfterCmdT.length).toBe(tabsBeforeCmdT + 1);
    expect(tabsAfterCmdT.at(-1)?.kind).toBe('pty');
    expect(terminalFocusCalls.some(id => id.includes(tabsAfterCmdT.at(-1)!.id))).toBe(true);

    for (const fn of cleanups) fn();
  });

  it('wires session-switch focus consumption in desktop chat, new session, and titlebar switcher', () => {
    const chatSrc = readFileSync(path.join(root, 'desktop-chat.tsx'), 'utf8');
    const newSessionSrc = readFileSync(path.join(root, 'desktop-new-session.tsx'), 'utf8');
    const titlebarSrc = readFileSync(path.join(root, 'desktop-titlebar.tsx'), 'utf8');
    const appSrc = readFileSync(path.join(root, 'desktop-application.tsx'), 'utf8');
    const miniChatSrc = readFileSync(path.join(root, 'desktop-mini-chat.tsx'), 'utf8');

    expect(chatSrc).toContain('desktopState.pendingComposerFocus()');
    expect(chatSrc).toContain('desktopClearPendingComposerFocus(pending.nonce)');
    expect(chatSrc).toContain('composerInputReady.set(Boolean(r))');
    expect(newSessionSrc).toContain('desktopState.pendingComposerFocus()');
    expect(newSessionSrc).toContain('draftInputReady.set(Boolean(r))');
    expect(titlebarSrc).toContain('focusComposerAfterSwitcherClose');
    expect(titlebarSrc).toContain('desktopRequestComposerFocus()');
    expect(appSrc).toContain('openDesktopMiniChatWindow(');
    expect(miniChatSrc).toContain('<LazyDesktopChat');
    expect(miniChatSrc).toContain('miniChat');
  });
});
