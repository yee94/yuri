import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Session } from './model';

const root = path.dirname(fileURLToPath(import.meta.url));
const compiledRegistrySource = ts.transpileModule(
  readFileSync(path.join(root, 'desktop-shortcut-registry.ts'), 'utf8'),
  {
    fileName: path.join(root, 'desktop-shortcut-registry.ts'),
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
    },
  },
).outputText;

const compiledShortcutsSource = ts.transpileModule(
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

type SignalBox<T> = (() => T) & {
  set: (next: T) => void;
  update: (updater: (prev: T) => T) => void;
};

type DesktopShortcutCommand =
  | 'toggle-model-picker'
  | 'toggle-agent-picker'
  | 'cycle-thinking-variant'
  | 'compact-session'
  | 'open-draft-project-picker'
  | 'open-draft-branch-picker'
  | 'toggle-services-menu';

interface DesktopShortcutsModule {
  DESKTOP_MOD_HINT_DELAY_MS: number;
  DESKTOP_LEADER_TIMEOUT_MS: number;
  emitDesktopShortcutCommand: (cmd: DesktopShortcutCommand) => void;
  subscribeDesktopShortcutCommand: (listener: (cmd: DesktopShortcutCommand) => void) => () => void;
  desktopVisibleSessionSlots: SignalBox<readonly Session[]>;
  desktopSessionSlotNumber: (sessionId: string) => number | null;
  desktopModHintsVisible: SignalBox<boolean>;
  createDelayedModHintController: (options: {
    setVisible: (visible: boolean) => void;
    delayMs?: number;
    schedule?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
    cancel?: (id: ReturnType<typeof setTimeout>) => void;
  }) => {
    press(): void;
    release(): void;
    isHeld(): boolean;
  };
  createDesktopLeaderController: (options?: {
    timeoutMs?: number;
    schedule?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
    cancel?: (id: ReturnType<typeof setTimeout>) => void;
  }) => {
    pending: SignalBox<boolean>;
    arm(): void;
    clear(): void;
  };
  clearDesktopModHints: () => void;
  ensureDesktopModifierMonitor: () => void;
  parseDesktopShortcutTokens: (shortcut: string) => string[];
  desktopShortcutIconForToken: (token: string) => string | null;
}

interface DesktopShortcutRegistryModule {
  DESKTOP_UNASSIGNED_SHORTCUT: string;
  DESKTOP_SHORTCUT_ACTIONS: readonly Array<{
    id: string;
    defaultCombo: string;
    defaultAliases?: readonly string[];
    customizable?: boolean;
    context?: 'terminal';
  }>[number][];
  desktopShortcutOverrides: SignalBox<Record<string, string>>;
  normalizeDesktopCombo: (combo: string) => string;
  formatDesktopShortcutDisplay: (combo: string, mac?: boolean) => string;
  shortcutComboToNshKeystroke: (combo: string) => string | null;
  getEffectiveDesktopShortcutCombos: (
    actionId: string,
    overrides?: Record<string, string>,
  ) => readonly string[];
  findDesktopShortcutConflicts: (
    target: { id: string; context?: 'terminal' },
    combo: string,
    overrides?: Record<string, string>,
    mac?: boolean,
  ) => Array<{ id: string }>;
  nshKeyEventToShortcutCombo: (
    event: {
      key: string;
      code: string;
      modifiers: { control: boolean; alt: boolean; shift: boolean; platform: boolean; altGraph: boolean };
    },
    mac?: boolean,
  ) => string | null;
  applyDesktopShortcutBinding: (
    action: { id: string; defaultCombo: string; defaultAliases?: readonly string[]; label: string; context?: 'terminal' },
    combo: string,
    index?: number,
  ) => void;
  resetDesktopShortcutBinding: (actionId: string) => void;
  resetAllDesktopShortcutBindings: () => void;
}

function loadDesktopShortcuts(os: 'macos' | 'windows' | 'linux' = 'macos') {
  const makeSignal = <T,>(initial: T): SignalBox<T> => {
    let value = initial;
    const fn = (() => value) as SignalBox<T>;
    fn.set = (next: T) => {
      value = next;
    };
    fn.update = (updater: (prev: T) => T) => {
      value = updater(value);
    };
    return fn;
  };

  const hostListeners = new Map<string, Set<(payload: unknown) => void>>();
  const persistedPuts: Array<{ path: string; method?: string; body?: unknown }> = [];
  const storageMap = new Map<string, string>();
  const registryExports: Record<string, unknown> = {};
  const exports: Record<string, unknown> = {};
  const jsx = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
    type,
    props: props ?? {},
    children,
  });

  const nshMock = {
    signal: makeSignal,
    untracked: <T,>(fn: () => T) => fn(),
    lifecycle: makeSignal<'active' | 'inactive' | 'background'>('active'),
    platform: { os, desktop: true },
    keymap: {
      bind: () => () => {},
      label: (k: string) => k,
    },
    Storage: {
      getItem: async (key: string) => storageMap.get(key) ?? null,
      setItem: async (key: string, val: string) => {
        storageMap.set(key, val);
      },
    },
    host: {
      available: () => true,
      params: { desktop: true },
      on(name: string, listener: (payload: unknown) => void) {
        let set = hostListeners.get(name);
        if (!set) {
          set = new Set();
          hostListeners.set(name, set);
        }
        set.add(listener);
        return () => {
          set?.delete(listener);
        };
      },
    },
    Text: 'Text',
    View: 'View',
  };

  vm.runInNewContext(compiledRegistrySource, {
    exports: registryExports,
    require(id: string) {
      if (id === 'nsh') return nshMock;
      if (id === './state') {
        return {
          captureHostRequest: () => async (reqPath: string, method?: string, body?: unknown) => {
            persistedPuts.push({ path: reqPath, method, body });
            return {};
          },
        };
      }
      throw new Error(`Unexpected desktop-shortcut-registry dependency: ${id}`);
    },
  });

  vm.runInNewContext(compiledShortcutsSource, {
    exports,
    jsx,
    If: 'If',
    Each: 'Each',
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    require(id: string) {
      if (id === 'nsh') return nshMock;
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './i18n') {
        return { t: (key: string) => key };
      }
      if (id === './desktop-shortcut-registry') {
        return registryExports;
      }
      if (id === './desktop-theme') {
        return {
          desktopGlassKbdStyle: () => ({}),
          desktopGlassPillStyle: () => ({}),
          desktopPalette: () => ({
            dark: true,
            foreground: '#fff',
            mutedForeground: '#888',
            selection: '#333',
            selectionForeground: '#fff',
          }),
        };
      }
      throw new Error(`Unexpected desktop-shortcuts dependency: ${id}`);
    },
  });

  return {
    mod: exports as unknown as DesktopShortcutsModule,
    registry: registryExports as unknown as DesktopShortcutRegistryModule,
    hostListeners,
    persistedPuts,
  };
}

function createFakeScheduler() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { fireAt: number; cb: () => void }>();

  return {
    schedule: (cb: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { fireAt: now + ms, cb });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    cancel: (id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    },
    advanceBy(ms: number) {
      now += ms;
      while (true) {
        let nextEntry: [number, { fireAt: number; cb: () => void }] | null = null;
        for (const entry of timers.entries()) {
          if (entry[1].fireAt <= now && (!nextEntry || entry[1].fireAt < nextEntry[1].fireAt)) {
            nextEntry = entry;
          }
        }
        if (!nextEntry) break;
        timers.delete(nextEntry[0]);
        nextEntry[1].cb();
      }
    },
    pendingCount: () => timers.size,
  };
}

function makeSession(index: number): Session {
  return {
    id: `ses-${index}`,
    title: `Session ${index}`,
    directory: `/workspace/repo-${index}`,
    updated: 1_700_000_000_000 + index * 1000,
  };
}

describe('createDelayedModHintController', () => {
  it('stays hidden before 500ms and shows at 500ms', () => {
    const { mod } = loadDesktopShortcuts();
    const scheduler = createFakeScheduler();
    const states: boolean[] = [];
    const ctrl = mod.createDelayedModHintController({
      setVisible: v => states.push(v),
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
    });

    ctrl.press();
    expect(ctrl.isHeld()).toBe(true);
    expect(states).toEqual([]);

    scheduler.advanceBy(mod.DESKTOP_MOD_HINT_DELAY_MS - 1);
    expect(states).toEqual([]);

    scheduler.advanceBy(1);
    expect(states).toEqual([true]);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('cancels timer on release and hides immediately', () => {
    const { mod } = loadDesktopShortcuts();
    const scheduler = createFakeScheduler();
    let visible = false;
    const ctrl = mod.createDelayedModHintController({
      setVisible: v => {
        visible = v;
      },
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
    });

    ctrl.press();
    scheduler.advanceBy(250);
    expect(visible).toBe(false);

    ctrl.release();
    expect(ctrl.isHeld()).toBe(false);
    expect(visible).toBe(false);
    expect(scheduler.pendingCount()).toBe(0);

    scheduler.advanceBy(1000);
    expect(visible).toBe(false);

    // Hold full duration, then release hides immediately
    ctrl.press();
    scheduler.advanceBy(mod.DESKTOP_MOD_HINT_DELAY_MS);
    expect(visible).toBe(true);

    ctrl.release();
    expect(visible).toBe(false);
  });

  it('never leaks visibility across rapid press/release cycles or repeat press calls', () => {
    const { mod } = loadDesktopShortcuts();
    const scheduler = createFakeScheduler();
    const visibleHistory: boolean[] = [];
    const ctrl = mod.createDelayedModHintController({
      setVisible: v => visibleHistory.push(v),
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
    });

    for (let i = 0; i < 6; i++) {
      ctrl.press();
      ctrl.press(); // duplicate press while held must be a no-op
      scheduler.advanceBy(120);
      ctrl.release();
    }

    scheduler.advanceBy(2000);
    expect(visibleHistory.every(v => v === false)).toBe(true);
    expect(scheduler.pendingCount()).toBe(0);
  });
});

describe('createDesktopLeaderController', () => {
  it('arms pending and auto-expires after 2000ms', () => {
    const { mod } = loadDesktopShortcuts();
    const scheduler = createFakeScheduler();
    const leader = mod.createDesktopLeaderController({
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
    });

    expect(leader.pending()).toBe(false);
    leader.arm();
    expect(leader.pending()).toBe(true);

    scheduler.advanceBy(mod.DESKTOP_LEADER_TIMEOUT_MS - 1);
    expect(leader.pending()).toBe(true);

    scheduler.advanceBy(1);
    expect(leader.pending()).toBe(false);
  });

  it('re-arming resets the timeout without a stale timer clearing early', () => {
    const { mod } = loadDesktopShortcuts();
    const scheduler = createFakeScheduler();
    const staleCallbacks: Array<() => void> = [];
    const leader = mod.createDesktopLeaderController({
      schedule: (cb, ms) => {
        staleCallbacks.push(cb);
        return scheduler.schedule(cb, ms);
      },
      cancel: scheduler.cancel,
    });

    leader.arm();
    scheduler.advanceBy(1500);
    expect(leader.pending()).toBe(true);

    // Re-arm at t=1500 -> new expiry should be t=3500
    leader.arm();
    expect(leader.pending()).toBe(true);

    // Even if a stale timer callback fired late, token guard protects pending state
    staleCallbacks[0]?.();
    expect(leader.pending()).toBe(true);

    scheduler.advanceBy(1999);
    expect(leader.pending()).toBe(true);

    scheduler.advanceBy(1);
    expect(leader.pending()).toBe(false);
  });

  it('clear() disarms immediately and cancels pending timers', () => {
    const { mod } = loadDesktopShortcuts();
    const scheduler = createFakeScheduler();
    const leader = mod.createDesktopLeaderController({
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
    });

    leader.arm();
    expect(leader.pending()).toBe(true);
    expect(scheduler.pendingCount()).toBe(1);

    leader.clear();
    expect(leader.pending()).toBe(false);
    expect(scheduler.pendingCount()).toBe(0);

    // Calling clear when already disarmed is a safe no-op
    leader.clear();
    expect(leader.pending()).toBe(false);
  });
});

describe('desktopSessionSlotNumber', () => {
  it('maps top 9 visible sessions to 1..9 and returns null for 10th+ or missing IDs', () => {
    const { mod } = loadDesktopShortcuts();
    const sessions = Array.from({ length: 12 }, (_, i) => makeSession(i + 1));
    mod.desktopVisibleSessionSlots.set(sessions);

    for (let i = 1; i <= 9; i++) {
      expect(mod.desktopSessionSlotNumber(`ses-${i}`)).toBe(i);
    }
    expect(mod.desktopSessionSlotNumber('ses-10')).toBeNull();
    expect(mod.desktopSessionSlotNumber('ses-11')).toBeNull();
    expect(mod.desktopSessionSlotNumber('ses-12')).toBeNull();
    expect(mod.desktopSessionSlotNumber('non-existent')).toBeNull();
  });
});

describe('desktop shortcut command bus', () => {
  it('delivers commands, supports unsubscribe, and isolates listener errors', () => {
    const { mod } = loadDesktopShortcuts();
    const receivedA: DesktopShortcutCommand[] = [];
    const receivedB: DesktopShortcutCommand[] = [];

    const unsubA = mod.subscribeDesktopShortcutCommand(cmd => {
      receivedA.push(cmd);
    });
    const unsubThrow = mod.subscribeDesktopShortcutCommand(() => {
      throw new Error('boom');
    });
    const unsubB = mod.subscribeDesktopShortcutCommand(cmd => {
      receivedB.push(cmd);
    });

    mod.emitDesktopShortcutCommand('toggle-model-picker');
    mod.emitDesktopShortcutCommand('cycle-thinking-variant');
    expect(receivedA).toEqual(['toggle-model-picker', 'cycle-thinking-variant']);
    expect(receivedB).toEqual(['toggle-model-picker', 'cycle-thinking-variant']);

    unsubA();
    unsubThrow();
    mod.emitDesktopShortcutCommand('compact-session');
    expect(receivedA).toEqual(['toggle-model-picker', 'cycle-thinking-variant']);
    expect(receivedB).toEqual(['toggle-model-picker', 'cycle-thinking-variant', 'compact-session']);

    unsubB();
    mod.emitDesktopShortcutCommand('toggle-agent-picker');
    expect(receivedB).toEqual(['toggle-model-picker', 'cycle-thinking-variant', 'compact-session']);
  });
});

describe('ensureDesktopModifierMonitor', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reacts to native desktop.modifiers events and hides when other modifiers are pressed', () => {
    vi.useFakeTimers();
    const { mod, hostListeners } = loadDesktopShortcuts('macos');
    mod.ensureDesktopModifierMonitor();
    const listeners = hostListeners.get('desktop.modifiers');
    expect(listeners?.size).toBe(1);

    const emitNative = (payload: Record<string, unknown>) => {
      for (const listener of listeners ?? []) listener(payload);
    };

    emitNative({ primary: true, command: true, control: false, alt: false, shift: false });
    vi.advanceTimersByTime(mod.DESKTOP_MOD_HINT_DELAY_MS - 1);
    expect(mod.desktopModHintsVisible()).toBe(false);

    vi.advanceTimersByTime(1);
    expect(mod.desktopModHintsVisible()).toBe(true);

    // Adding Shift clears hints immediately
    emitNative({ primary: true, command: true, control: false, alt: false, shift: true });
    expect(mod.desktopModHintsVisible()).toBe(false);

    // Releasing primary keeps hints hidden
    emitNative({ primary: false, command: false, control: false, alt: false, shift: false });
    vi.advanceTimersByTime(1000);
    expect(mod.desktopModHintsVisible()).toBe(false);
  });
});

describe('DesktopShortcutKbd token parsing and icon mapping', () => {
  it('splits multi-key combos cleanly and preserves literal plus key', () => {
    const { mod } = loadDesktopShortcuts('macos');
    expect(mod.parseDesktopShortcutTokens('⌘ + P')).toEqual(['⌘', 'P']);
    expect(mod.parseDesktopShortcutTokens('⌘ + ⇧ + [')).toEqual(['⌘', '⇧', '[']);
    expect(mod.parseDesktopShortcutTokens('⌘ + +')).toEqual(['⌘', '+']);
    expect(mod.parseDesktopShortcutTokens('Ctrl+Shift+M')).toEqual(['Ctrl', 'Shift', 'M']);
    expect(mod.parseDesktopShortcutTokens('↑↓')).toEqual(['↑↓']);
    expect(mod.parseDesktopShortcutTokens('←→')).toEqual(['←→']);
  });

  it('maps command, shift, enter, and directional arrows to sprite icons', () => {
    const { mod } = loadDesktopShortcuts('macos');
    expect(mod.desktopShortcutIconForToken('⌘')).toBe('command');
    expect(mod.desktopShortcutIconForToken('⇧')).toBe('arrow-up');
    expect(mod.desktopShortcutIconForToken('Shift')).toBe('arrow-up');
    expect(mod.desktopShortcutIconForToken('↵')).toBe('corner-down-left');
    expect(mod.desktopShortcutIconForToken('↑')).toBe('arrow-up');
    expect(mod.desktopShortcutIconForToken('↓')).toBe('arrow-down');
    expect(mod.desktopShortcutIconForToken('←')).toBe('arrow-left');
    expect(mod.desktopShortcutIconForToken('→')).toBe('arrow-right');
    expect(mod.desktopShortcutIconForToken('↑↓')).toBeNull();
    expect(mod.desktopShortcutIconForToken('Tab')).toBeNull();
    expect(mod.desktopShortcutIconForToken('⌥')).toBeNull();
  });
});

describe('desktop-shortcut-registry parity with Web shortcuts', () => {
  it('matches Web default aliases, legacy IDs, display formatting, and NSH keystrokes', () => {
    const { registry } = loadDesktopShortcuts('macos');
    expect(registry.getEffectiveDesktopShortcutCombos('toggle_terminal', {})).toEqual([
      'ctrl+backtick',
      'mod+j',
    ]);
    expect(registry.getEffectiveDesktopShortcutCombos('previous_session', {})).toEqual([
      'mod+shift+[',
      'mod+arrowup',
    ]);
    expect(registry.getEffectiveDesktopShortcutCombos('toggle_right_sidebar', {})).toEqual([
      'mod+alt+b',
      'mod+\\',
    ]);
    expect(
      registry.getEffectiveDesktopShortcutCombos('toggle_terminal', {
        toggle_bottom_panel: 'mod+k',
      }),
    ).toEqual(['mod+k']);

    expect(registry.formatDesktopShortcutDisplay('mod+shift+m', true)).toBe('⌘ + ⇧ + M');
    expect(registry.formatDesktopShortcutDisplay('mod+shift+m', false)).toBe('Ctrl + ⇧ + M');
    expect(registry.formatDesktopShortcutDisplay('ctrl+backtick', true)).toBe('⌃ + `');
    expect(registry.shortcutComboToNshKeystroke('ctrl+backtick')).toBe('ctrl+`');
    expect(registry.shortcutComboToNshKeystroke('mod+arrowup')).toBe('mod+up');
    expect(registry.shortcutComboToNshKeystroke('mod+comma')).toBe('mod+,');
    expect(registry.shortcutComboToNshKeystroke('mod+period')).toBe('mod+.');
    expect(registry.shortcutComboToNshKeystroke('mod+=')).toBe('mod+plus');
  });

  it('scopes conflict detection by context and strips conflicting peer bindings on apply', () => {
    const { registry, persistedPuts } = loadDesktopShortcuts('macos');
    // Terminal-scoped mod+shift+[ does not conflict with global previous_session
    expect(
      registry.findDesktopShortcutConflicts(
        { id: 'previous_terminal_tab', context: 'terminal' },
        'mod+shift+[',
        {},
        true,
      ),
    ).toEqual([]);

    // Rebinding open_command_palette to mod+b strips toggle_sidebar
    const paletteAction = registry.DESKTOP_SHORTCUT_ACTIONS.find(a => a.id === 'open_command_palette')!;
    registry.applyDesktopShortcutBinding(
      { ...paletteAction, label: 'Open command palette' },
      'mod+b',
      0,
    );
    expect(registry.desktopShortcutOverrides()).toEqual({
      open_command_palette: 'mod+b',
      toggle_sidebar: registry.DESKTOP_UNASSIGNED_SHORTCUT,
    });
    expect(persistedPuts.at(-1)).toMatchObject({
      path: '/api/config/settings',
      method: 'PUT',
    });

    registry.resetAllDesktopShortcutBindings();
    expect(registry.desktopShortcutOverrides()).toEqual({});
  });

  it('captures NSH key events into canonical Yuri shortcut combos', () => {
    const { registry } = loadDesktopShortcuts('macos');
    expect(
      registry.nshKeyEventToShortcutCombo(
        {
          key: '∫',
          code: 'KeyB',
          modifiers: { control: false, alt: true, shift: false, platform: true, altGraph: false },
        },
        true,
      ),
    ).toBe('mod+alt+b');
    expect(
      registry.nshKeyEventToShortcutCombo(
        {
          key: 'Dead',
          code: 'Backquote',
          modifiers: { control: true, alt: false, shift: false, platform: false, altGraph: false },
        },
        true,
      ),
    ).toBe('ctrl+backtick');
  });
});

describe('DesktopLeaderKeyHint zero-height floating overlay', () => {
  it('renders an absolutely positioned floating HUD without occupying layout height', () => {
    const source = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'desktop-shortcuts.tsx'),
      'utf8',
    );
    expect(source).toContain('testID="desktop-leader-key-hint-anchor"');
    expect(source).toContain("position: 'absolute'");
    expect(source).toContain('top: -42');
    expect(source).toContain('borderRadius: 8');
    expect(source).toContain('borderWidth: 1');
    expect(source).toContain('backgroundColor: p().elevated');
    expect(source).toContain('opacity: 0.35');
  });
});

describe('desktop zoom shortcuts & state persistence', () => {
  it('registers zoom_in, zoom_out, and zoom_reset with Electron-aligned combos and NSH keystrokes', () => {
    const { registry } = loadDesktopShortcuts('macos');

    const zoomIn = registry.DESKTOP_SHORTCUT_ACTIONS.find(a => a.id === 'zoom_in');
    const zoomOut = registry.DESKTOP_SHORTCUT_ACTIONS.find(a => a.id === 'zoom_out');
    const zoomReset = registry.DESKTOP_SHORTCUT_ACTIONS.find(a => a.id === 'zoom_reset');

    expect(zoomIn).toMatchObject({ id: 'zoom_in', defaultCombo: 'mod+=', customizable: true });
    expect(zoomOut).toMatchObject({ id: 'zoom_out', defaultCombo: 'mod+-', customizable: true });
    expect(zoomReset).toMatchObject({ id: 'zoom_reset', defaultCombo: 'mod+0', customizable: true });

    expect(registry.shortcutComboToNshKeystroke('mod+=')).toBe('mod+plus');
    expect(registry.shortcutComboToNshKeystroke('mod+-')).toBe('mod+minus');
    expect(registry.shortcutComboToNshKeystroke('mod+0')).toBe('mod+0');
    expect(registry.shortcutComboToNshKeystroke('mod+shift+=')).toBe('mod+shift+plus');

    expect(registry.formatDesktopShortcutDisplay('mod+=', true)).toBe('⌘ + =');
    expect(registry.formatDesktopShortcutDisplay('mod+-', true)).toBe('⌘ + -');
    expect(registry.formatDesktopShortcutDisplay('mod+0', true)).toBe('⌘ + 0');
    expect(registry.formatDesktopShortcutDisplay('mod+=', false)).toBe('Ctrl + =');
  });

  it('clamps, steps without float drift, resets, and persists zoomFactor in desktop-state', async () => {
    vi.useFakeTimers();
    const compiledState = ts.transpileModule(
      readFileSync(path.join(root, 'desktop-state.ts'), 'utf8'),
      {
        fileName: path.join(root, 'desktop-state.ts'),
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2023,
        },
      },
    ).outputText;

    const storageMap = new Map<string, string>();
    const makeSignal = <T,>(initial: T): SignalBox<T> => {
      let value = initial;
      const fn = (() => value) as SignalBox<T>;
      fn.set = (next: T) => {
        value = next;
      };
      fn.update = (updater: (prev: T) => T) => {
        value = updater(value);
      };
      return fn;
    };

    const stateExports: Record<string, unknown> = {};
    const nshMock = {
      batch: (fn: () => void) => fn(),
      untracked: <T,>(fn: () => T) => fn(),
      Storage: {
        getItem: async (key: string) => storageMap.get(key) ?? null,
        setItem: async (key: string, value: string) => {
          storageMap.set(key, value);
        },
      },
    };
    const storeMock = {
      createKeySet: <T,>() => {
        const set = new Set<T>();
        return {
          values: () => [...set],
          add: (v: T) => set.add(v),
          delete: (v: T) => set.delete(v),
          has: (v: T) => set.has(v),
          toggle: (v: T) => {
            if (set.has(v)) {
              set.delete(v);
              return false;
            }
            set.add(v);
            return true;
          },
          clear: () => set.clear(),
        };
      },
      createStore: <T extends Record<string, unknown>>(initial: T) => {
        const signals: Record<string, SignalBox<unknown>> = {};
        for (const [k, v] of Object.entries(initial)) {
          signals[k] = makeSignal(v);
        }
        const setStore = ((keyOrPartial: string | Record<string, unknown>, value?: unknown) => {
          if (typeof keyOrPartial === 'string') {
            const sig = signals[keyOrPartial];
            if (sig) {
              sig.set(typeof value === 'function' ? (value as (prev: unknown) => unknown)(sig()) : value);
            }
          } else {
            for (const [k, v] of Object.entries(keyOrPartial)) {
              signals[k]?.set(v);
            }
          }
        }) as unknown as {
          (k: string, v: unknown): void;
          peek: () => Record<string, unknown>;
          reset: (next?: Record<string, unknown>) => void;
        };
        setStore.peek = () =>
          Object.fromEntries(Object.entries(signals).map(([k, sig]) => [k, sig()]));
        setStore.reset = (next?: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(initial)) {
            signals[k]?.set(next && k in next ? next[k] : v);
          }
        };
        return [signals, setStore];
      },
    };

    const requireFn = (id: string) => {
      if (id === 'nsh') return nshMock;
      if (id === './kit/store') return storeMock;
      if (id === './desktop-theme') {
        return {
          DESKTOP_GEOMETRY: {
            sidebarDefaultWidth: 260,
            sidebarMinWidth: 200,
            sidebarMaxWidth: 420,
            contextPanelDefaultWidth: 420,
            contextPanelMinWidth: 320,
            contextPanelMaxWidth: 800,
            rightSidebarDefaultWidth: 260,
            rightSidebarMinWidth: 200,
            rightSidebarMaxWidth: 420,
            bottomTerminalDefaultHeight: 220,
            bottomTerminalMinHeight: 140,
            bottomTerminalMaxHeight: 520,
          },
        };
      }
      if (id === './desktop-motion') return { desktopConfigureDisclosureLayout: () => {} };
      if (id === './runtime-scope') return { runtimeScopeFrom: () => null, sameRuntimeScope: () => false };
      if (id === './model') return { record: (v: unknown) => v };
      if (id === '../ui/src/components/icon/sprite') return { iconSpriteData: {} };
      if (id === '../ui/src/lib/gui-plugins/preferences') return { guiPreferencesKey: () => '' };
      if (id === './gui-plugin-native-context') return { nativeGuiRuntimeKey: () => '' };
      if (id === './gui-plugin-preview') return { readGuiAppCatalog: () => [] };
      if (id === './gui-plugin-transport') return { validateGuiPluginWireRequest: () => null };
      throw new Error(`Unexpected desktop-state require: ${id}`);
    };

    vm.runInNewContext(
      `(function(exports, require, module, setTimeout, clearTimeout) {\n${compiledState}\n})`,
      { console, Date, Math, Set, Map, JSON, Number, Array, Object, Promise },
    )(stateExports, requireFn, { exports: stateExports }, setTimeout, clearTimeout);

    const mod = stateExports as {
      DESKTOP_ZOOM_MIN: number;
      DESKTOP_ZOOM_MAX: number;
      DESKTOP_ZOOM_DEFAULT: number;
      clampDesktopZoomFactor: (n: number) => number;
      desktopZoomIn: () => number;
      desktopZoomOut: () => number;
      desktopResetZoom: () => number;
      desktopSetZoomFactor: (n: number) => number;
      hydrateDesktopLayout: () => Promise<void>;
      desktopState: { zoomFactor: SignalBox<number> };
    };

    expect(mod.desktopState.zoomFactor()).toBe(1);
    expect(mod.clampDesktopZoomFactor(Number.NaN)).toBe(1);
    expect(mod.clampDesktopZoomFactor(0.1)).toBe(mod.DESKTOP_ZOOM_MIN);
    expect(mod.clampDesktopZoomFactor(9.9)).toBe(mod.DESKTOP_ZOOM_MAX);

    expect(mod.desktopZoomIn()).toBe(1.1);
    expect(mod.desktopZoomIn()).toBe(1.2);
    expect(mod.desktopZoomIn()).toBe(1.3);
    expect(mod.desktopZoomOut()).toBe(1.2);
    expect(mod.desktopState.zoomFactor()).toBe(1.2);

    vi.advanceTimersByTime(250);
    const saved = JSON.parse(storageMap.get('yuri.nsh.desktop.layout.v1') ?? '{}') as { zoomFactor?: number };
    expect(saved.zoomFactor).toBe(1.2);

    expect(mod.desktopResetZoom()).toBe(mod.DESKTOP_ZOOM_DEFAULT);
    expect(mod.desktopState.zoomFactor()).toBe(1);

    storageMap.set('yuri.nsh.desktop.layout.v1', JSON.stringify({ zoomFactor: 1.4 }));
    await mod.hydrateDesktopLayout();
    expect(mod.desktopState.zoomFactor()).toBe(1.4);

    storageMap.set('yuri.nsh.desktop.layout.v1', JSON.stringify({ zoomFactor: 10 }));
    await mod.hydrateDesktopLayout();
    expect(mod.desktopState.zoomFactor()).toBe(mod.DESKTOP_ZOOM_MAX);
  });

  it('declares desktop.pickDirectory in nsh.json host capability allowlist', () => {
    const manifest = JSON.parse(readFileSync(path.join(root, 'nsh.json'), 'utf8')) as {
      capabilities?: { host?: string[] };
    };
    expect(manifest.capabilities?.host).toContain('desktop.pickDirectory');
  });
});
