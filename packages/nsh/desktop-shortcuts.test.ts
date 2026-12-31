import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as radashi from 'radashi';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Session } from './model';
import * as chatLayout from './desktop-chat-layout';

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
  | 'open-new-terminal'
  | 'new-terminal-tab'
  | 'close-terminal-tab'
  | 'previous-terminal-tab'
  | 'next-terminal-tab';

interface DesktopShortcutsModule {
  DESKTOP_MOD_HINT_DELAY_MS: number;
  DESKTOP_LEADER_TIMEOUT_MS: number;
  emitDesktopShortcutCommand: (cmd: DesktopShortcutCommand, targetWindowId?: string) => void;
  subscribeDesktopShortcutCommand: (
    listener: (cmd: DesktopShortcutCommand, targetWindowId?: string) => void,
  ) => () => void;
  registerDesktopNavigableSessions: (windowId: string, read: () => readonly (Session | { kind: 'session'; id: string; title: string; directory: string; remote?: { hubId: string; hostId: string; instanceId: string; scopeGeneration?: string } })[]) => () => void;
  readDesktopNavigableSessions: (windowId?: string) => readonly (Session | { kind: 'session'; id: string; title: string; directory: string; remote?: { hubId: string; hostId: string; instanceId: string; scopeGeneration?: string } })[];
  desktopSessionSlotKey: (item: { id: string; directory?: string; remote?: { hubId: string; hostId: string; instanceId: string; scopeGeneration?: string } }) => string;
  desktopTerminalFocused: SignalBox<boolean>;
  setDesktopTerminalFocused: (focused: boolean, windowId?: string) => void;
  isDesktopTerminalFocused: (windowId?: string) => boolean;
  desktopSessionSlotNumber: typeof import('./desktop-shortcuts').desktopSessionSlotNumber;
  desktopModHintsVisible: SignalBox<boolean>;
  isDesktopPrimaryModifierHeld: () => boolean;
  subscribeDesktopPrimaryModifier: (listener: (held: boolean) => void) => () => void;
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
  desktopShortcutsForWindow: typeof import('./desktop-shortcuts').desktopShortcutsForWindow;
  DesktopLeaderKeyHint: (props: {
    leader: ReturnType<typeof import('./desktop-shortcuts').createDesktopLeaderController>;
    active: () => boolean;
    inputFocused: () => boolean;
    composing: () => boolean;
    restoreFocus: () => void;
    showProjectAction?: boolean;
    showBranchAction?: boolean;
  }) => {
    type: unknown;
    props: Record<string, unknown>;
    children: unknown[];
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
  desktopShortcutOverrides: typeof import('./desktop-shortcut-registry').desktopShortcutOverrides;
  syncDesktopShortcutOverridesFromHost: typeof import('./desktop-shortcut-registry').syncDesktopShortcutOverridesFromHost;
  normalizeDesktopCombo: (combo: string) => string;
  formatDesktopShortcutDisplay: (combo: string, mac?: boolean) => string;
  shortcutComboToNshKeystroke: (combo: string) => string | null;
  isDesktopReservedShortcutCombo: (combo: string, mac?: boolean) => boolean;
  safeBindDesktopKeymap: (keystroke: string | null, handler: () => void, options?: Record<string, unknown>) => () => void;
  getEffectiveDesktopShortcutCombos: (
    actionId: string | { id: string; defaultCombo: string; defaultAliases?: readonly string[]; label: string; context?: 'terminal' },
    overrides?: Record<string, string>,
  ) => readonly string[];
  guiPluginShortcutToDesktopAction: (shortcut: {
    id: string;
    pluginId: string;
    commandId: string;
    label: string;
    description?: string;
    defaultCombo: string;
    pageKey?: string;
    declarative?: boolean;
  }) => { id: string; defaultCombo: string; label: string; description?: string; pluginId?: string; customizable?: boolean };
  findDesktopShortcutConflicts: (
    target: { id: string; context?: 'terminal' },
    combo: string,
    overrides?: Record<string, string>,
    mac?: boolean,
    extraActions?: readonly { id: string; defaultCombo: string; label: string; context?: 'terminal' }[],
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
    extraActions?: readonly { id: string; defaultCombo: string; label: string; context?: 'terminal' }[],
  ) => Promise<boolean>;
  resetDesktopShortcutBinding: (actionId: string) => Promise<boolean>;
  resetAllDesktopShortcutBindings: () => Promise<boolean>;
}

function loadDesktopShortcuts(
  os: 'macos' | 'windows' | 'linux' = 'macos',
  options?: { bindImpl?: (keystroke: string, handler: () => void, opts?: Record<string, unknown>) => () => void },
) {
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
  const localOperation = {
    scope: { hostID: 'local', lease: 'local-lease' }, current: () => true,
    async request(reqPath: string, method?: string, body?: unknown) {
      if (method === 'PUT') persistedPuts.push({ path: reqPath, method, body });
      return {};
    },
  };
  const localRuntime = { connectionId: 'local', captureHostOperation: () => localOperation } as import('./state').ActiveHostRuntime;
  let activeRuntime = localRuntime;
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
      bind: options?.bindImpl ?? (() => () => {}),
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
    console,
    exports: registryExports,
    require(id: string) {
      if (id === 'nsh') return nshMock;
      if (id === './state') {
        return {
          resolveActiveHostRuntime: () => activeRuntime,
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
          desktopColorWithAlpha: (color: string, alpha: number) => `${color}@${alpha}`,
          desktopGlassDividerColor: () => 'rgba(255, 255, 255, 0.06)',
          desktopGlassKbdStyle: () => ({
            borderWidth: 0,
            borderRadius: 5,
            backgroundColor: 'rgba(255, 255, 255, 0.09)',
            alignItems: 'center',
            justifyContent: 'center',
          }),
          desktopGlassPillStyle: (radius = 999) => ({
            borderRadius: radius,
            borderWidth: os === 'macos' ? 0 : 1,
            backgroundColor: os === 'macos' ? 'transparent' : 'rgba(30, 30, 34, 0.88)',
            ...(os === 'macos' ? { glassEffect: 'regular' } : {}),
          }),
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

  const registry = registryExports as unknown as DesktopShortcutRegistryModule;
  return {
    mod: exports as unknown as DesktopShortcutsModule,
    registry,
    selectRuntime: (runtime: typeof activeRuntime) => { activeRuntime = runtime; },
    syncLocal: () => registry.syncDesktopShortcutOverridesFromHost(localRuntime, localOperation),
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

    for (let i = 1; i <= 9; i++) {
      expect(mod.desktopSessionSlotNumber(`ses-${i}`, sessions)).toBe(i);
    }
    expect(mod.desktopSessionSlotNumber('ses-10', sessions)).toBeNull();
    expect(mod.desktopSessionSlotNumber('ses-11', sessions)).toBeNull();
    expect(mod.desktopSessionSlotNumber('ses-12', sessions)).toBeNull();
    expect(mod.desktopSessionSlotNumber('non-existent', sessions)).toBeNull();
  });

  it('assigns 1..9 slots to mixed local and remote sessions without colliding on identical raw session IDs', () => {
    const { mod } = loadDesktopShortcuts();
    const local1 = makeSession(1);
    const remote1 = {
      kind: 'session' as const,
      id: 'ses-1',
      title: 'Remote Session 1',
      directory: '/data/workspace/mmbiz',
      remote: { hubId: 'hub-a', hostId: 'ssh-1', instanceId: 'inst-1' },
    };
    const remote2 = {
      kind: 'session' as const,
      id: 'ses-remote-2',
      title: 'Remote Session 2',
      directory: '/data/workspace/mmbiz',
      remote: { hubId: 'hub-a', hostId: 'ssh-1', instanceId: 'inst-1' },
    };
    const local2 = makeSession(2);

    const sessions = [local1, remote1, remote2, local2];

    expect(mod.desktopSessionSlotNumber(mod.desktopSessionSlotKey(local1), sessions)).toBe(1);
    expect(mod.desktopSessionSlotNumber(mod.desktopSessionSlotKey(remote1), sessions)).toBe(2);
    expect(mod.desktopSessionSlotNumber(mod.desktopSessionSlotKey(remote2), sessions)).toBe(3);
    expect(mod.desktopSessionSlotNumber(mod.desktopSessionSlotKey(local2), sessions)).toBe(4);
    // Raw id matches local slot 1 only, never the remote session sharing id 'ses-1'
    expect(mod.desktopSessionSlotNumber('ses-1', sessions)).toBe(1);
    expect(mod.desktopSessionSlotNumber('ses-remote-2', sessions)).toBeNull();
  });
});

describe('registerDesktopNavigableSessions & readDesktopNavigableSessions', () => {
  it('isolates full navigable lists per window past 9 items and falls back cleanly on unregister', () => {
    const { mod } = loadDesktopShortcuts();
    const winASessions = Array.from({ length: 15 }, (_, i) => makeSession(i + 101));
    const winBSessions = Array.from({ length: 12 }, (_, i) => makeSession(i + 201));

    const unregA1 = mod.registerDesktopNavigableSessions('win-a', () => winASessions);
    const unregB = mod.registerDesktopNavigableSessions('win-b', () => winBSessions);

    expect(mod.readDesktopNavigableSessions('win-a').map(s => s.id)).toEqual(winASessions.map(s => s.id));
    expect(mod.readDesktopNavigableSessions('win-b').map(s => s.id)).toEqual(winBSessions.map(s => s.id));
    expect(mod.readDesktopNavigableSessions('win-unregistered').map(s => s.id)).toEqual([]);

    // Re-registering win-a with a newer reader is not clobbered by stale cleanup
    const winAReplaced = Array.from({ length: 11 }, (_, i) => makeSession(i + 301));
    const unregA2 = mod.registerDesktopNavigableSessions('win-a', () => winAReplaced);
    unregA1();
    expect(mod.readDesktopNavigableSessions('win-a').map(s => s.id)).toEqual(winAReplaced.map(s => s.id));

    unregA2();
    unregB();
    expect(mod.readDesktopNavigableSessions('win-a').map(s => s.id)).toEqual([]);
    expect(mod.readDesktopNavigableSessions('win-b').map(s => s.id)).toEqual([]);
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

    mod.emitDesktopShortcutCommand('toggle-model-picker', 'main');
    mod.emitDesktopShortcutCommand('cycle-thinking-variant', 'main');
    expect(receivedA).toEqual(['toggle-model-picker', 'cycle-thinking-variant']);
    expect(receivedB).toEqual(['toggle-model-picker', 'cycle-thinking-variant']);

    unsubA();
    unsubThrow();
    mod.emitDesktopShortcutCommand('compact-session', 'main');
    expect(receivedA).toEqual(['toggle-model-picker', 'cycle-thinking-variant']);
    expect(receivedB).toEqual(['toggle-model-picker', 'cycle-thinking-variant', 'compact-session']);

    unsubB();
    mod.emitDesktopShortcutCommand('toggle-agent-picker', 'main');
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

  it('notifies subscribeDesktopPrimaryModifier on primary key press/release even with Shift held', () => {
    const { mod, hostListeners } = loadDesktopShortcuts('macos');
    mod.ensureDesktopModifierMonitor();
    const listeners = hostListeners.get('desktop.modifiers');
    const emitNative = (payload: Record<string, unknown>) => {
      for (const listener of listeners ?? []) listener(payload);
    };

    const transitions: boolean[] = [];
    const unsub = mod.subscribeDesktopPrimaryModifier(held => transitions.push(held));
    expect(mod.isDesktopPrimaryModifierHeld()).toBe(false);

    // Cmd+Shift held: primary becomes true
    emitNative({ primary: true, command: true, control: false, alt: false, shift: true });
    expect(mod.isDesktopPrimaryModifierHeld()).toBe(true);
    // Repeated event with same primary state does not re-emit
    emitNative({ primary: true, command: true, control: false, alt: false, shift: false });
    expect(transitions).toEqual([true]);

    // Releasing Cmd emits false immediately
    emitNative({ primary: false, command: false, control: false, alt: false, shift: true });
    expect(mod.isDesktopPrimaryModifierHeld()).toBe(false);
    expect(transitions).toEqual([true, false]);

    unsub();
    emitNative({ primary: true, command: true, control: false, alt: false, shift: false });
    expect(transitions).toEqual([true, false]);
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
  it('ignores saved instance menu shortcuts while keeping usage available', () => {
    const { registry } = loadDesktopShortcuts('macos');
    for (const id of ['toggle_services_menu', 'cycle_services_tab']) {
      expect(registry.getEffectiveDesktopShortcutCombos(id, { [id]: 'mod+alt+g' })).toEqual([]);
    }
    expect(registry.getEffectiveDesktopShortcutCombos('open_usage', {})).toEqual(['mod+shift+c']);
  });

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
    expect(registry.getEffectiveDesktopShortcutCombos('move_session_up', {})).toEqual([
      'mod+shift+arrowup',
    ]);
    expect(registry.getEffectiveDesktopShortcutCombos('move_session_down', {})).toEqual([
      'mod+shift+arrowdown',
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
    expect(registry.formatDesktopShortcutDisplay('mod+shift+arrowup', true)).toBe('⌘ + ⇧ + ↑');
    expect(registry.formatDesktopShortcutDisplay('mod+shift+arrowdown', true)).toBe('⌘ + ⇧ + ↓');
    expect(registry.formatDesktopShortcutDisplay('ctrl+backtick', true)).toBe('⌃ + `');
    expect(registry.shortcutComboToNshKeystroke('ctrl+backtick')).toBe('ctrl+`');
    expect(registry.shortcutComboToNshKeystroke('mod+arrowup')).toBe('mod+up');
    expect(registry.shortcutComboToNshKeystroke('mod+shift+arrowup')).toBe('mod+shift+up');
    expect(registry.shortcutComboToNshKeystroke('mod+shift+arrowdown')).toBe('mod+shift+down');
    expect(registry.shortcutComboToNshKeystroke('mod+comma')).toBe('mod+,');
    expect(registry.shortcutComboToNshKeystroke('mod+period')).toBe('mod+.');
    expect(registry.shortcutComboToNshKeystroke('mod+=')).toBe('mod+plus');
    expect(
      registry.findDesktopShortcutConflicts({ id: 'move_session_up' }, 'mod+shift+arrowup', {}, true),
    ).toEqual([]);
    expect(
      registry.findDesktopShortcutConflicts({ id: 'move_session_down' }, 'mod+shift+arrowdown', {}, true),
    ).toEqual([]);
  });

  it('scopes conflict detection by context and strips conflicting peer bindings on apply', async () => {
    const { registry, persistedPuts, syncLocal } = loadDesktopShortcuts('macos');
    await syncLocal();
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
    await registry.applyDesktopShortcutBinding(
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

    await registry.resetAllDesktopShortcutBindings();
    expect(registry.desktopShortcutOverrides()).toEqual({});
  });

  it('keeps remote shortcut reads and failed writes on their original Host across focus changes', async () => {
    const { registry, selectRuntime, syncLocal, persistedPuts } = loadDesktopShortcuts('macos');
    await syncLocal();
    let releaseRead!: (value: unknown) => void;
    const read = new Promise(resolve => { releaseRead = resolve; });
    const operation = {
      scope: { hostID: 'remote', lease: 'remote-lease' }, current: () => true,
      request: vi.fn(async (_path: string, method?: string) => {
        if (method === 'PUT') throw new Error('remote save failed');
        return read;
      }),
    };
    const remote = {
      connectionId: 'remote', connection: () => ({ url: 'https://remote.example.test' }), captureHostOperation: () => operation,
    } as import('./state').ActiveHostRuntime;
    const loading = registry.syncDesktopShortcutOverridesFromHost(remote, operation);
    releaseRead({ shortcutOverrides: { toggle_sidebar: 'mod+alt+b' } });
    await loading;
    expect(registry.desktopShortcutOverrides()).toEqual({});

    selectRuntime(remote);
    expect(registry.desktopShortcutOverrides()).toEqual({ toggle_sidebar: 'mod+alt+b' });
    expect(await registry.resetAllDesktopShortcutBindings()).toBe(false);
    expect(operation.request).toHaveBeenCalledWith('/api/config/settings', 'PUT', { shortcutOverrides: {} });
    expect(registry.desktopShortcutOverrides()).toEqual({ toggle_sidebar: 'mod+alt+b' });
    expect(persistedPuts).toEqual([]);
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
  it('isolates pending chords and shortcut recording across window owners', () => {
    const { mod } = loadDesktopShortcuts();
    const owner = {};
    const first = mod.desktopShortcutsForWindow(owner);
    const second = mod.desktopShortcutsForWindow({});
    first.desktopLeaderKey.arm();
    second.desktopShortcutCaptureActive.set(true);
    expect(mod.desktopShortcutsForWindow(owner).desktopLeaderKey.pending()).toBe(true);
    expect(second.desktopLeaderKey.pending()).toBe(false);
    expect(first.desktopShortcutCaptureActive()).toBe(false);
    first.desktopLeaderKey.clear();
  });

  it('renders an absolutely positioned Liquid Glass pill HUD without occupying layout height', () => {
    const { mod } = loadDesktopShortcuts('macos');
    const { desktopLeaderKey } = mod.desktopShortcutsForWindow({});
    desktopLeaderKey.arm();
    const tree = mod.DesktopLeaderKeyHint({ leader: desktopLeaderKey, active: () => true, inputFocused: () => false, composing: () => false, restoreFocus: vi.fn(), showProjectAction: true, showBranchAction: true });

    type VNode = { type?: unknown; props?: Record<string, unknown>; children?: unknown[] };
    const findNode = (node: unknown, predicate: (v: VNode) => boolean): VNode | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findNode(item, predicate);
          if (hit) return hit;
        }
        return null;
      }
      const v = node as VNode;
      if (predicate(v)) return v;
      for (const child of v.children ?? []) {
        const hit = findNode(child, predicate);
        if (hit) return hit;
      }
      return null;
    };

    const anchor = findNode(tree, v => v.props?.testID === 'desktop-leader-key-hint-anchor');
    const pill = findNode(tree, v => v.props?.testID === 'desktop-leader-key-hint');
    const divider = findNode(
      pill,
      v =>
        v.type === 'View' &&
        (v.props?.style as Record<string, unknown> | undefined)?.width === 0.5 &&
        (v.props?.style as Record<string, unknown> | undefined)?.backgroundColor === 'rgba(255, 255, 255, 0.06)',
    );
    const eachActions = findNode(pill, v => v.type === 'Each');

    expect(anchor?.props?.style).toMatchObject({
      position: 'absolute',
      top: -42,
      height: 36,
      pointerEvents: 'none',
    });
    expect(pill?.props?.style).toMatchObject({
      borderRadius: 999,
      borderWidth: 0,
      backgroundColor: 'transparent',
      glassEffect: 'regular',
      height: 30,
      pointerEvents: 'none',
    });
    expect(divider).not.toBeNull();
    expect(Array.isArray(eachActions?.props?.of)).toBe(true);
    const items = eachActions?.props?.of as Array<{ key: string }>;
    expect(items.map(i => i.key)).toEqual(['M', 'A', 'N', 'C', 'P', 'B']);

    const renderAction = eachActions?.children?.[0] as ((item: () => { key: string; labelKey: string }) => VNode) | undefined;
    const renderedItem = renderAction?.(() => items[0]!);
    const keycap = findNode(
      renderedItem,
      v => (v.props?.style as Record<string, unknown> | undefined)?.borderRadius === 999,
    );
    expect(keycap?.props?.style).toMatchObject({
      borderWidth: 0,
      borderRadius: 999,
      backgroundColor: 'rgba(255, 255, 255, 0.09)',
      height: 18,
    });

    desktopLeaderKey.clear();
  });

  it('keeps the Windows hint keyboard-targetable and its frosted pill click-through', () => {
    const { mod } = loadDesktopShortcuts('windows');
    const { desktopLeaderKey } = mod.desktopShortcutsForWindow({});
    desktopLeaderKey.arm();
    const restoreFocus = vi.fn();
    let composing = true;
    const tree = mod.DesktopLeaderKeyHint({ leader: desktopLeaderKey, active: () => true, inputFocused: () => true, composing: () => composing, restoreFocus });

    type VNode = { type?: unknown; props?: Record<string, unknown>; children?: unknown[] };
    const findNode = (node: unknown, predicate: (v: VNode) => boolean): VNode | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findNode(item, predicate);
          if (hit) return hit;
        }
        return null;
      }
      const v = node as VNode;
      if (predicate(v)) return v;
      for (const child of v.children ?? []) {
        const hit = findNode(child, predicate);
        if (hit) return hit;
      }
      return null;
    };

    const pill = findNode(tree, v => v.props?.testID === 'desktop-leader-key-hint');
    const anchor = findNode(tree, v => v.props?.testID === 'desktop-leader-key-hint-anchor');
    expect(anchor?.props?.focusable).toBe(true);
    expect(anchor?.props?.style).toMatchObject({ pointerEvents: 'box-none' });
    const mount = anchor?.props?.ref as (view: { focus(): void }) => void;
    const view = { focus: vi.fn() };
    mount(view);
    expect(view.focus).not.toHaveBeenCalled();
    composing = false;
    mount(view);
    expect(view.focus).toHaveBeenCalledTimes(1);
    desktopLeaderKey.cancel();
    expect(restoreFocus).toHaveBeenCalledTimes(1);
    const style = pill?.props?.style as Record<string, unknown> | undefined;
    expect(style).toMatchObject({
      pointerEvents: 'none',
      borderRadius: 999,
      borderWidth: 1,
      backgroundColor: 'rgba(30, 30, 34, 0.88)',
      height: 30,
    });
    expect(style?.glassEffect).toBeUndefined();

    const eachActions = findNode(pill, v => v.type === 'Each');
    const items = eachActions?.props?.of as Array<{ key: string }>;
    expect(items.map(i => i.key)).toEqual(['M', 'A', 'N', 'C']);

    desktopLeaderKey.clear();
  });
});

describe('desktop zoom shortcuts & state persistence', () => {
  it('registers zoom_in, zoom_out, and zoom_reset with Electron-aligned combos and NSH keystrokes', () => {
    const { registry } = loadDesktopShortcuts('macos');

    const zoomIn = registry.DESKTOP_SHORTCUT_ACTIONS.find(a => a.id === 'zoom_in');
    const zoomOut = registry.DESKTOP_SHORTCUT_ACTIONS.find(a => a.id === 'zoom_out');
    const zoomReset = registry.DESKTOP_SHORTCUT_ACTIONS.find(a => a.id === 'zoom_reset');
    const togglePromptNav = registry.DESKTOP_SHORTCUT_ACTIONS.find(a => a.id === 'toggle_prompt_navigator');
    const cycleThinking = registry.DESKTOP_SHORTCUT_ACTIONS.find(a => a.id === 'cycle_thinking_variant');

    expect(zoomIn).toMatchObject({ id: 'zoom_in', defaultCombo: 'mod+=', customizable: true });
    expect(zoomOut).toMatchObject({ id: 'zoom_out', defaultCombo: 'mod+-', customizable: true });
    expect(zoomReset).toMatchObject({ id: 'zoom_reset', defaultCombo: 'mod+0', customizable: true });
    expect(togglePromptNav).toMatchObject({ id: 'toggle_prompt_navigator', defaultCombo: 'mod+alt+p', customizable: true });
    expect(cycleThinking).toMatchObject({ id: 'cycle_thinking_variant', defaultCombo: 'mod+t', customizable: true });
    expect(registry.findDesktopShortcutConflicts(cycleThinking!, 'mod+t', {}, true)).toEqual([]);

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
      if (id === './desktop-chat-layout') return chatLayout;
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
      if (id === './settings-entries') return { normalizeSettingsPage: (page: string) => page };
      if (id === './desktop-code-navigation') return { pushCodeNavEntry: (stack: unknown[], entry: unknown) => ({ stack: [...stack, entry], index: stack.length }) };
      if (id === 'radashi') return radashi;
      if (id === '../ui/src/lib/gui-plugins/chrome-decorations') return { readGuiBranding: () => null, readGuiChromeDecorations: () => [] };
      if (id === '../ui/src/contexts/theme-validation') return { isValidTheme: () => false };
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

  it('tracks terminal focus per window and routes close-terminal-tab with targetWindowId', () => {
    const { mod } = loadDesktopShortcuts();
    const received: Array<[DesktopShortcutCommand, string | undefined]> = [];
    const unsub = mod.subscribeDesktopShortcutCommand((cmd, targetWindowId) => {
      received.push([cmd, targetWindowId]);
    });

    expect(mod.isDesktopTerminalFocused('main')).toBe(false);
    mod.setDesktopTerminalFocused(true, 'main');
    expect(mod.desktopTerminalFocused()).toBe(true);
    expect(mod.isDesktopTerminalFocused('main')).toBe(true);
    expect(mod.isDesktopTerminalFocused('main-2')).toBe(false);

    // Clearing another window must not clear the focused window's terminal focus.
    mod.setDesktopTerminalFocused(false, 'main-2');
    expect(mod.isDesktopTerminalFocused('main')).toBe(true);

    // Each window keeps its own first responder: focusing another window's terminal keeps this one's.
    mod.setDesktopTerminalFocused(true, 'main-2');
    expect(mod.isDesktopTerminalFocused('main')).toBe(true);
    expect(mod.isDesktopTerminalFocused('main-2')).toBe(true);
    mod.setDesktopTerminalFocused(false, 'main-2');
    expect(mod.isDesktopTerminalFocused('main-2')).toBe(false);
    expect(mod.isDesktopTerminalFocused('main')).toBe(true);

    mod.setDesktopTerminalFocused(false, 'main');
    expect(mod.desktopTerminalFocused()).toBe(false);
    expect(mod.isDesktopTerminalFocused('main')).toBe(false);

    mod.emitDesktopShortcutCommand('close-terminal-tab', 'main-2');
    expect(received).toEqual([['close-terminal-tab', 'main-2']]);
    unsub();
  });

  it('closes right sidebar tabs sequentially and hides the whole sidebar on last tab or empty rail', () => {
    vi.useFakeTimers();
    const storageMap = new Map<string, string>();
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
      if (id === './desktop-chat-layout') return chatLayout;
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
      if (id === './settings-entries') return { normalizeSettingsPage: (page: string) => page };
      if (id === './desktop-code-navigation') return { pushCodeNavEntry: (stack: unknown[], entry: unknown) => ({ stack: [...stack, entry], index: stack.length }) };
      if (id === 'radashi') return radashi;
      if (id === '../ui/src/lib/gui-plugins/chrome-decorations') return { readGuiBranding: () => null, readGuiChromeDecorations: () => [] };
      if (id === '../ui/src/contexts/theme-validation') return { isValidTheme: () => false };
      throw new Error(`Unexpected desktop-state require: ${id}`);
    };

    vm.runInNewContext(
      `(function(exports, require, module, setTimeout, clearTimeout) {\n${compiledState}\n})`,
      { console, Date, Math, Set, Map, JSON, Number, Array, Object, Promise },
    )(stateExports, requireFn, { exports: stateExports }, setTimeout, clearTimeout);

    const mod = stateExports as {
      desktopOpenRightSidebar: (tab: 'files' | 'git', options?: { toggle?: boolean }) => void;
      desktopOpenTurnDiff: (
        turnSource: {
          kind: 'turn';
          directory: string;
          sessionID: string;
          messageID: string;
          files: Array<{ path: string; patch?: string }>;
          path?: string;
        },
        title: string,
      ) => void;
      desktopUpdateDiffTabScope: (tabId: string, scope: 'working' | 'staged' | 'turn') => void;
      desktopOpenContextTab: (tab: {
        id: string;
        kind: 'file' | 'context' | 'browser' | 'btw' | 'diff';
        title: string;
        path?: string;
        directory?: string;
        sessionId?: string;
      }) => void;
      desktopCloseContextTab: (tabId: string) => void;
      desktopCloseActiveContextPanelTab: () => boolean;
      desktopState: {
        contextPanelOpen: SignalBox<boolean>;
        contextPanelExpanded: SignalBox<boolean>;
        rightSidebarOpen: SignalBox<boolean>;
        rightSidebarTab: SignalBox<'files' | 'git'>;
        latestTurnChanges: SignalBox<{
          kind: 'turn';
          directory: string;
          sessionID: string;
          messageID: string;
          files: Array<{ path: string; patch?: string }>;
        } | null>;
        contextTabs: SignalBox<
          Array<{
            id: string;
            scope?: 'working' | 'staged' | 'turn';
            path?: string;
            turnSource?: { files: Array<{ path: string; patch?: string }> };
          }>
        >;
        activeContextTabId: SignalBox<string | null>;
      };
    };

    // Default state keeps the right folder sidebar closed until explicitly requested.
    expect(mod.desktopState.rightSidebarOpen()).toBe(false);

    // Closed panel returns false and does nothing.
    expect(mod.desktopCloseActiveContextPanelTab()).toBe(false);

    // Opening Context Usage, Browser, or BTW never opens the right folder sidebar.
    mod.desktopOpenContextTab({
      id: 'context:ses_1',
      kind: 'context',
      title: 'Usage',
      directory: '/repo',
      sessionId: 'ses_1',
    });
    expect(mod.desktopState.contextPanelOpen()).toBe(true);
    expect(mod.desktopState.rightSidebarOpen()).toBe(false);
    expect(mod.desktopCloseActiveContextPanelTab()).toBe(true);
    expect(mod.desktopState.contextPanelOpen()).toBe(false);

    // Even when the Files rail was open, switching to Context Usage collapses the folder rail.
    mod.desktopOpenRightSidebar('files');
    expect(mod.desktopState.rightSidebarOpen()).toBe(true);
    mod.desktopOpenContextTab({
      id: 'context:ses_2',
      kind: 'context',
      title: 'Usage',
      directory: '/repo',
      sessionId: 'ses_2',
    });
    expect(mod.desktopState.contextPanelOpen()).toBe(true);
    expect(mod.desktopState.rightSidebarOpen()).toBe(false);
    expect(mod.desktopCloseActiveContextPanelTab()).toBe(true);

    // Open right sidebar with only the Files rail (0 document tabs): Cmd+W hides the entire sidebar.
    mod.desktopOpenRightSidebar('files');
    expect(mod.desktopState.contextPanelOpen()).toBe(true);
    expect(mod.desktopState.rightSidebarOpen()).toBe(true);
    expect(mod.desktopState.contextTabs()).toHaveLength(0);
    expect(mod.desktopCloseActiveContextPanelTab()).toBe(true);
    expect(mod.desktopState.contextPanelOpen()).toBe(false);
    expect(mod.desktopState.contextPanelExpanded()).toBe(false);
    expect(mod.desktopState.rightSidebarOpen()).toBe(true);

    // Open right sidebar with 2 tabs + rail visible: first Cmd+W closes active tab, second hides entire sidebar.
    mod.desktopOpenRightSidebar('files');
    mod.desktopOpenContextTab({ id: 'file:/repo/a.ts', kind: 'file', title: 'a.ts', path: '/repo/a.ts' });
    mod.desktopOpenContextTab({ id: 'file:/repo/b.ts', kind: 'file', title: 'b.ts', path: '/repo/b.ts' });
    mod.desktopState.contextPanelExpanded.set(true);

    expect(mod.desktopCloseActiveContextPanelTab()).toBe(true);
    expect(mod.desktopState.contextTabs().map(tab => tab.id)).toEqual(['file:/repo/a.ts']);
    expect(mod.desktopState.activeContextTabId()).toBe('file:/repo/a.ts');
    expect(mod.desktopState.contextPanelOpen()).toBe(true);

    // Unknown tab id leaves state intact.
    mod.desktopCloseContextTab('unknown');
    expect(mod.desktopState.contextPanelOpen()).toBe(true);
    expect(mod.desktopState.contextTabs()).toHaveLength(1);

    // Closing the last tab collapses the entire right sidebar (even when rightSidebarOpen is true).
    expect(mod.desktopCloseActiveContextPanelTab()).toBe(true);
    expect(mod.desktopState.contextTabs()).toEqual([]);
    expect(mod.desktopState.activeContextTabId()).toBeNull();
    expect(mod.desktopState.contextPanelOpen()).toBe(false);
    expect(mod.desktopState.contextPanelExpanded()).toBe(false);
    expect(mod.desktopState.rightSidebarOpen()).toBe(true);
    expect(mod.desktopCloseActiveContextPanelTab()).toBe(false);

    // Opening a tab when the workbench was closed does not drag open a previously-open folder rail.
    mod.desktopOpenContextTab({ id: 'file:/repo/c.ts', kind: 'file', title: 'c.ts', path: '/repo/c.ts' });
    expect(mod.desktopState.contextPanelOpen()).toBe(true);
    expect(mod.desktopState.rightSidebarOpen()).toBe(false);

    // Explicit non-toggling open ensures the target right sidebar stays open on repeat clicks.
    mod.desktopOpenRightSidebar('git', { toggle: false });
    expect(mod.desktopState.contextPanelOpen()).toBe(true);
    expect(mod.desktopState.rightSidebarOpen()).toBe(true);
    expect(mod.desktopState.rightSidebarTab()).toBe('git');
    mod.desktopOpenRightSidebar('git', { toggle: false });
    expect(mod.desktopState.contextPanelOpen()).toBe(true);
    expect(mod.desktopState.rightSidebarOpen()).toBe(true);
    expect(mod.desktopState.rightSidebarTab()).toBe('git');

    // Switching scope away from a pinned tool turn diff clears the single-tool pin when latestTurnChanges exists.
    mod.desktopState.latestTurnChanges.set({
      kind: 'turn',
      directory: '/repo',
      sessionID: 'ses_1',
      messageID: 'msg_1',
      files: [{ path: 'a.ts' }, { path: 'b.ts' }],
    });
    mod.desktopOpenTurnDiff(
      {
        kind: 'turn',
        directory: '/repo',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        path: 'a.ts',
        files: [{ path: 'a.ts', patch: '@@ -1 +1 @@\n-old\n+new' }],
      },
      'Changes',
    );
    expect(mod.desktopState.activeContextTabId()).toBe('diff:/repo');
    expect(mod.desktopState.contextTabs().find(tab => tab.id === 'diff:/repo')?.turnSource?.files).toHaveLength(1);
    mod.desktopUpdateDiffTabScope('diff:/repo', 'working');
    const updatedDiffTab = mod.desktopState.contextTabs().find(tab => tab.id === 'diff:/repo');
    expect(updatedDiffTab?.scope).toBe('working');
    expect(updatedDiffTab?.turnSource).toBeUndefined();
  });

  it('closes terminal tabs on close-terminal-tab and hides the entire dock on the last tab', async () => {
    vi.useFakeTimers();
    const { mod: shortcuts } = loadDesktopShortcuts();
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

    const bottomTerminalOpen = makeSignal(true);
    const bottomTerminalExpanded = makeSignal(true);
    const activeMainTab = makeSignal<'chat' | 'usage'>('chat');
    const activeChat = makeSignal<{ kind: 'session'; id: string; directory: string } | null>({
      kind: 'session',
      id: 'ses-a',
      directory: '/repo-a',
    });
    const draftDirectory = makeSignal('');
    const persistSpy = vi.fn();
    const hostCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
    const cleanups: Array<() => void> = [];
    const effects: Array<() => void> = [];
    const rerunEffects = () => {
      for (const fn of effects) fn();
    };

    const dockExports: Record<string, unknown> = {};
    const jsx = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
      type,
      props: props ?? {},
      children,
    });
    const requireFn = (id: string) => {
      if (id === 'nsh') {
        return {
          batch: (fn: () => void) => fn(),
          Clipboard: { writeText: async () => {} },
          platform: { os: 'macos' },
          cleanup: (fn: () => void) => cleanups.push(fn),
          computed: <T,>(fn: () => T) => fn,
          effect: (fn: () => void) => {
            effects.push(fn);
            fn();
          },
          host: {
            available: () => true,
            call: async (name: string, params: Record<string, unknown>) => {
              hostCalls.push({ name, params });
              if (name === 'terminal.create') return { sessionId: `pty-${hostCalls.length}` };
              return {};
            },
            on: () => () => {},
          },
          Scroll: 'Scroll',
          signal: <T,>(initial: T) => makeSignal(initial),
          Text: 'Text',
          untracked: <T,>(fn: () => T) => fn(),
          View: 'View',
        };
      }
      if (id === 'nsh/base') return { Button: 'Button', Popover: 'Popover', Terminal: 'Terminal' };
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './i18n') return { t: (k: string) => k };
      if (id === './kit') {
        return {
          createActive: () => () => true,
          createDebouncedCallback: (fn: () => void) => ({ run: fn, cancel: () => {} }),
          createInterval: () => {},
          createKeySet: <T,>() => {
            const s = new Set<T>();
            return { add: (v: T) => s.add(v), delete: (v: T) => s.delete(v), has: (v: T) => s.has(v), clear: () => s.clear() };
          },
          createStore: <T extends Record<string, unknown>>(initial: T) => {
            const signals: Record<string, SignalBox<unknown>> = {};
            for (const [k, v] of Object.entries(initial)) signals[k] = makeSignal(v);
            const setStore = ((keyOrPartial: string | Record<string, unknown> | ((prev: T) => Partial<T>), value?: unknown) => {
              if (typeof keyOrPartial === 'function') {
                const prev = Object.fromEntries(Object.entries(signals).map(([k, sig]) => [k, sig()])) as T;
                for (const [k, v] of Object.entries(keyOrPartial(prev))) signals[k]?.set(v);
              } else if (typeof keyOrPartial === 'string') {
                const sig = signals[keyOrPartial];
                if (sig) sig.set(typeof value === 'function' ? (value as (p: unknown) => unknown)(sig()) : value);
              } else {
                for (const [k, v] of Object.entries(keyOrPartial)) signals[k]?.set(v);
              }
            }) as unknown as {
              (k: unknown, v?: unknown): void;
              reset: () => void;
            };
            setStore.reset = () => {
              for (const [k, v] of Object.entries(initial)) signals[k]?.set(v);
            };
            return [signals, setStore];
          },
          createTimeout: () => {
            let handle: ReturnType<typeof setTimeout> | null = null;
            return {
              schedule: (fn: () => void, ms: number) => {
                if (handle) clearTimeout(handle);
                handle = setTimeout(() => {
                  handle = null;
                  fn();
                }, ms);
              },
              clear: () => {
                if (handle) {
                  clearTimeout(handle);
                  handle = null;
                }
              },
            };
          },
        };
      }
      if (id === './model') return { record: (v: unknown) => v, text: (v: unknown) => String(v ?? '') };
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
          schedulePersistDesktopLayout: persistSpy,
          subscribeDesktopShellLogRequests: () => () => {},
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
      if (id === './desktop-selection') return { desktopAddConversationQuote: () => {} };
      if (id === './desktop-terminal-file-link') return { extractTerminalPathCandidates: () => [] };
      throw new Error(`Unexpected desktop-terminal-dock require: ${id}`);
    };

    vm.runInNewContext(
      `(function(exports, require, module, jsx, setTimeout, clearTimeout) {\n${compiledDock}\n})`,
      { console, Date, Math, Set, Map, JSON, Number, Array, Object, Promise, If: 'If', Each: 'Each' },
    )(dockExports, requireFn, { exports: dockExports }, jsx, setTimeout, clearTimeout);

    const tree = (dockExports.DesktopTerminalDock as () => {
      props: { testID?: string; onFocusIn?: () => void; onFocusOut?: () => void };
    })();

    expect(tree.props.testID).toBe('desktop-terminal-dock');
    expect(typeof tree.props.onFocusIn).toBe('function');
    expect(typeof tree.props.onFocusOut).toBe('function');

    // Initial effect spawns tab 1; spawn a second tab via shortcut command.
    tree.props.onFocusIn?.();
    expect(shortcuts.isDesktopTerminalFocused('main')).toBe(true);
    shortcuts.emitDesktopShortcutCommand('new-terminal-tab', 'main');

    // Commands aimed at another window are ignored.
    shortcuts.emitDesktopShortcutCommand('close-terminal-tab', 'main-2');
    expect(bottomTerminalOpen()).toBe(true);

    // First close-terminal-tab closes tab 2; terminal stays open and preserves focus across unmount onFocusOut.
    shortcuts.emitDesktopShortcutCommand('close-terminal-tab', 'main');
    tree.props.onFocusOut?.();
    expect(bottomTerminalOpen()).toBe(true);
    expect(shortcuts.isDesktopTerminalFocused('main')).toBe(true);

    // The frame-delayed refocus attempt does not end the handoff: an onFocusOut arriving after it keeps focus.
    vi.advanceTimersByTime(32);
    tree.props.onFocusOut?.();
    expect(shortcuts.isDesktopTerminalFocused('main')).toBe(true);
    tree.props.onFocusIn?.();
    expect(shortcuts.isDesktopTerminalFocused('main')).toBe(true);

    // A handoff whose focus never comes back settles to the real (unfocused) state.
    shortcuts.emitDesktopShortcutCommand('new-terminal-tab', 'main');
    tree.props.onFocusOut?.();
    expect(shortcuts.isDesktopTerminalFocused('main')).toBe(true);
    vi.advanceTimersByTime(600);
    expect(shortcuts.isDesktopTerminalFocused('main')).toBe(false);
    tree.props.onFocusIn?.();
    shortcuts.emitDesktopShortcutCommand('close-terminal-tab', 'main');
    expect(bottomTerminalOpen()).toBe(true);
    tree.props.onFocusIn?.();

    // Second close-terminal-tab closes the last tab and collapses the entire terminal dock.
    shortcuts.emitDesktopShortcutCommand('close-terminal-tab', 'main');
    expect(bottomTerminalOpen()).toBe(false);
    expect(bottomTerminalExpanded()).toBe(false);
    expect(shortcuts.isDesktopTerminalFocused('main')).toBe(false);
    expect(persistSpy).toHaveBeenCalled();

    // Session isolation: open a terminal in ses-a, switch to ses-b, open & close ses-b's terminal,
    // then switch back to ses-a and verify ses-a's terminal tab is still intact and isolated.
    bottomTerminalOpen.set(true);
    rerunEffects();
    shortcuts.emitDesktopShortcutCommand('new-terminal-tab', 'main');

    // Switch to ses-b with its own terminal open -> spawns ses-b's own tab without showing ses-a's tabs.
    activeChat.set({ kind: 'session', id: 'ses-b', directory: '/repo-b' });
    bottomTerminalOpen.set(true);
    rerunEffects();
    tree.props.onFocusIn?.();

    // Closing the single tab in ses-b closes ses-b's dock, even though ses-a still has 2 tabs retained.
    shortcuts.emitDesktopShortcutCommand('close-terminal-tab', 'main');
    expect(bottomTerminalOpen()).toBe(false);

    // Switching back to ses-a restores ses-a's 2 retained tabs: first close keeps dock open, second closes it.
    activeChat.set({ kind: 'session', id: 'ses-a', directory: '/repo-a' });
    bottomTerminalOpen.set(true);
    rerunEffects();
    tree.props.onFocusIn?.();
    shortcuts.emitDesktopShortcutCommand('close-terminal-tab', 'main');
    expect(bottomTerminalOpen()).toBe(true);
    shortcuts.emitDesktopShortcutCommand('close-terminal-tab', 'main');
    expect(bottomTerminalOpen()).toBe(false);

    for (const fn of cleanups) fn();
  });

  it('isolates right sidebar and bottom terminal open state per session on session switches', () => {
    vi.useFakeTimers();
    const storageMap = new Map<string, string>();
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
        for (const [k, v] of Object.entries(initial)) signals[k] = makeSignal(v);
        const setStore = ((keyOrPartial: string | Record<string, unknown>, value?: unknown) => {
          if (typeof keyOrPartial === 'string') {
            const sig = signals[keyOrPartial];
            if (sig) sig.set(typeof value === 'function' ? (value as (prev: unknown) => unknown)(sig()) : value);
          } else {
            for (const [k, v] of Object.entries(keyOrPartial)) signals[k]?.set(v);
          }
        }) as unknown as {
          (k: string, v: unknown): void;
          peek: () => Record<string, unknown>;
          reset: (next?: Record<string, unknown>) => void;
        };
        setStore.peek = () => Object.fromEntries(Object.entries(signals).map(([k, sig]) => [k, sig()]));
        setStore.reset = (next?: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(initial)) signals[k]?.set(next && k in next ? next[k] : v);
        };
        return [signals, setStore];
      },
    };

    const requireFn = (id: string) => {
      if (id === 'nsh') return nshMock;
      if (id === './kit/store') return storeMock;
      if (id === './desktop-chat-layout') return chatLayout;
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
      if (id === './settings-entries') return { normalizeSettingsPage: (page: string) => page };
      if (id === './desktop-code-navigation') return { pushCodeNavEntry: (stack: unknown[], entry: unknown) => ({ stack: [...stack, entry], index: stack.length }) };
      if (id === 'radashi') return radashi;
      if (id === '../ui/src/lib/gui-plugins/chrome-decorations') return { readGuiBranding: () => null, readGuiChromeDecorations: () => [] };
      if (id === '../ui/src/contexts/theme-validation') return { isValidTheme: () => false };
      throw new Error(`Unexpected desktop-state require: ${id}`);
    };

    vm.runInNewContext(
      `(function(exports, require, module, setTimeout, clearTimeout) {\n${compiledState}\n})`,
      { console, Date, Math, Set, Map, JSON, Number, Array, Object, Promise },
    )(stateExports, requireFn, { exports: stateExports }, setTimeout, clearTimeout);

    const mod = stateExports as {
      desktopOpenSession: (session: {
        kind?: 'session';
        id: string;
        title: string;
        directory: string;
        remote?: { hubId?: string; hostId: string; directory: string };
      }) => void;
      desktopOpenNewSession: () => void;
      desktopOpenRightSidebar: (tab: 'files' | 'git') => void;
      desktopOpenContextTab: (tab: { id: string; kind: 'file'; title: string; path: string }) => void;
      desktopToggleBottomTerminal: () => void;
      desktopResetForHostSwitch: () => void;
      desktopState: {
        contextPanelOpen: SignalBox<boolean>;
        contextPanelExpanded: SignalBox<boolean>;
        rightSidebarOpen: SignalBox<boolean>;
        rightSidebarTab: SignalBox<'files' | 'git'>;
        contextTabs: SignalBox<Array<{ id: string }>>;
        activeContextTabId: SignalBox<string | null>;
        bottomTerminalOpen: SignalBox<boolean>;
        bottomTerminalExpanded: SignalBox<boolean>;
      };
    };

    // Cold-start first selection preserves persisted startup panel open state when no snapshot exists yet.
    mod.desktopState.contextPanelOpen.set(true);
    mod.desktopState.rightSidebarOpen.set(true);
    mod.desktopOpenSession({ id: 'ses-a', title: 'Session A', directory: '/repo' });
    expect(mod.desktopState.contextPanelOpen()).toBe(true);
    expect(mod.desktopState.rightSidebarOpen()).toBe(true);

    // Open tabs + terminal in Session A.
    mod.desktopOpenContextTab({ id: 'file:/repo/a.ts', kind: 'file', title: 'a.ts', path: '/repo/a.ts' });
    mod.desktopOpenContextTab({ id: 'file:/repo/b.ts', kind: 'file', title: 'b.ts', path: '/repo/b.ts' });
    mod.desktopToggleBottomTerminal();
    expect(mod.desktopState.bottomTerminalOpen()).toBe(true);
    expect(mod.desktopState.contextTabs().map(t => t.id)).toEqual(['file:/repo/a.ts', 'file:/repo/b.ts']);

    // Re-opening the same session leaves its sidebar and terminal untouched.
    mod.desktopOpenSession({ id: 'ses-a', title: 'Session A', directory: '/repo' });
    expect(mod.desktopState.contextPanelOpen()).toBe(true);
    expect(mod.desktopState.bottomTerminalOpen()).toBe(true);
    expect(mod.desktopState.contextTabs()).toHaveLength(2);

    // Switching to Session B (same directory) hides Session A's sidebar, tabs, and terminal.
    mod.desktopOpenSession({ id: 'ses-b', title: 'Session B', directory: '/repo' });
    expect(mod.desktopState.contextPanelOpen()).toBe(false);
    expect(mod.desktopState.rightSidebarOpen()).toBe(false);
    expect(mod.desktopState.contextTabs()).toEqual([]);
    expect(mod.desktopState.activeContextTabId()).toBeNull();
    expect(mod.desktopState.bottomTerminalOpen()).toBe(false);

    // Open Git sidebar + c.ts in Session B (terminal remains closed).
    mod.desktopOpenRightSidebar('git');
    mod.desktopOpenContextTab({ id: 'file:/repo/c.ts', kind: 'file', title: 'c.ts', path: '/repo/c.ts' });
    expect(mod.desktopState.contextPanelOpen()).toBe(true);
    expect(mod.desktopState.rightSidebarTab()).toBe('git');
    expect(mod.desktopState.bottomTerminalOpen()).toBe(false);

    // Switching back to Session A restores Session A's exact sidebar, tabs, and open terminal.
    mod.desktopOpenSession({ id: 'ses-a', title: 'Session A', directory: '/repo' });
    expect(mod.desktopState.contextPanelOpen()).toBe(true);
    expect(mod.desktopState.rightSidebarOpen()).toBe(true);
    expect(mod.desktopState.rightSidebarTab()).toBe('files');
    expect(mod.desktopState.contextTabs().map(t => t.id)).toEqual(['file:/repo/a.ts', 'file:/repo/b.ts']);
    expect(mod.desktopState.activeContextTabId()).toBe('file:/repo/b.ts');
    expect(mod.desktopState.bottomTerminalOpen()).toBe(true);

    // Leaving Session A for New Session Draft hides both sidebar and terminal.
    mod.desktopOpenNewSession();
    expect(mod.desktopState.contextPanelOpen()).toBe(false);
    expect(mod.desktopState.contextTabs()).toEqual([]);
    expect(mod.desktopState.bottomTerminalOpen()).toBe(false);

    // Remote session with the same ID as local ses-a does not inherit local ses-a's panels.
    mod.desktopOpenSession({
      id: 'ses-a',
      title: 'Remote Session A',
      directory: '/remote/repo',
      remote: { hubId: 'hub-1', hostId: 'host-2', directory: '/remote/repo' },
    });
    expect(mod.desktopState.contextPanelOpen()).toBe(false);
    expect(mod.desktopState.contextTabs()).toEqual([]);
    expect(mod.desktopState.bottomTerminalOpen()).toBe(false);

    // Switching back to Session B restores Session B's Git rail & c.ts tab with terminal still closed.
    mod.desktopOpenSession({ id: 'ses-b', title: 'Session B', directory: '/repo' });
    expect(mod.desktopState.contextPanelOpen()).toBe(true);
    expect(mod.desktopState.rightSidebarOpen()).toBe(true);
    expect(mod.desktopState.rightSidebarTab()).toBe('git');
    expect(mod.desktopState.contextTabs().map(t => t.id)).toEqual(['file:/repo/c.ts']);
    expect(mod.desktopState.bottomTerminalOpen()).toBe(false);

    // Host switch clears snapshots and panels cleanly.
    mod.desktopResetForHostSwitch();
    expect(mod.desktopState.contextPanelOpen()).toBe(false);
    expect(mod.desktopState.bottomTerminalOpen()).toBe(false);
    mod.desktopOpenSession({ id: 'ses-a', title: 'Session A', directory: '/repo' });
    expect(mod.desktopState.contextTabs()).toEqual([]);
    expect(mod.desktopState.bottomTerminalOpen()).toBe(false);
  });

  it('supports dynamic GUI plugin shortcut overrides, conflict stripping, and empty default combos', async () => {
    const { registry, syncLocal } = loadDesktopShortcuts('macos');
    await syncLocal();
    const pluginAction = registry.guiPluginShortcutToDesktopAction({
      id: 'gui-plugin:["zmultica","board"]',
      pluginId: 'zmultica',
      commandId: 'board',
      label: 'Multica',
      defaultCombo: 'mod+m',
      pageKey: JSON.stringify(['zmultica', 'board']),
    });
    const unboundPluginAction = registry.guiPluginShortcutToDesktopAction({
      id: 'gui-plugin:["zmultica","extra"]',
      pluginId: 'zmultica',
      commandId: 'extra',
      label: 'Extra',
      defaultCombo: '',
    });
    const extraActions = [pluginAction, unboundPluginAction];

    expect(registry.getEffectiveDesktopShortcutCombos(pluginAction, {})).toEqual(['mod+m']);
    expect(registry.getEffectiveDesktopShortcutCombos(unboundPluginAction, {})).toEqual([]);
    expect(registry.shortcutComboToNshKeystroke('mod+m')).toBe('mod+m');

    // Assigning a built-in combo to a plugin shortcut detects and strips conflict from the built-in action.
    const paletteAction = registry.DESKTOP_SHORTCUT_ACTIONS.find(a => a.id === 'open_command_palette')!;
    expect(registry.findDesktopShortcutConflicts(pluginAction, 'mod+p', {}, true, extraActions).map(a => a.id)).toEqual([
      'open_command_palette',
    ]);
    expect(registry.findDesktopShortcutConflicts(paletteAction, 'mod+m', {}, true, extraActions).map(a => a.id)).toEqual([
      pluginAction.id,
    ]);

    await registry.applyDesktopShortcutBinding(pluginAction, 'mod+p', 0, extraActions);
    expect(registry.getEffectiveDesktopShortcutCombos(pluginAction, registry.desktopShortcutOverrides())).toEqual(['mod+p']);
    expect(registry.getEffectiveDesktopShortcutCombos('open_command_palette', registry.desktopShortcutOverrides())).toEqual([]);

    // Unassigning and resetting restores default cleanly.
    await registry.applyDesktopShortcutBinding(pluginAction, registry.DESKTOP_UNASSIGNED_SHORTCUT, 0, extraActions);
    expect(registry.getEffectiveDesktopShortcutCombos(pluginAction, registry.desktopShortcutOverrides())).toEqual([]);
    await registry.resetDesktopShortcutBinding(pluginAction.id);
    expect(registry.getEffectiveDesktopShortcutCombos(pluginAction, registry.desktopShortcutOverrides())).toEqual(['mod+m']);
    await registry.resetAllDesktopShortcutBindings();
  });

  it('identifies OS-reserved shortcuts, blocks saving them, and warns once when keymap.bind rejects a combo', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { registry } = loadDesktopShortcuts('macos', {
      bindImpl: (keystroke) => {
        if (keystroke === 'mod+m') throw new TypeError('keymap.bind: "mod+m" cannot be bound: it minimizes the window');
        return () => {};
      },
    });

    // macOS reserved combos mirror nsh_core::keymap::Keystroke::reserved(Os::MacOs)
    expect(registry.isDesktopReservedShortcutCombo('mod+m', true)).toBe(true);
    expect(registry.isDesktopReservedShortcutCombo('mod+q', true)).toBe(true);
    expect(registry.isDesktopReservedShortcutCombo('mod+h', true)).toBe(true);
    expect(registry.isDesktopReservedShortcutCombo('mod+alt+h', true)).toBe(true);
    expect(registry.isDesktopReservedShortcutCombo('mod+ctrl+f', true)).toBe(true);
    expect(registry.isDesktopReservedShortcutCombo('mod+shift+m', true)).toBe(false);
    expect(registry.isDesktopReservedShortcutCombo('mod+k', true)).toBe(false);

    // Windows / Linux reserved combos mirror nsh_core::keymap::Keystroke::reserved(Os::Windows | Os::Linux)
    expect(registry.isDesktopReservedShortcutCombo('ctrl+q', false)).toBe(true);
    expect(registry.isDesktopReservedShortcutCombo('mod+q', false)).toBe(true);
    expect(registry.isDesktopReservedShortcutCombo('alt+f4', false)).toBe(true);
    expect(registry.isDesktopReservedShortcutCombo('f11', false)).toBe(true);
    expect(registry.isDesktopReservedShortcutCombo('mod+m', false)).toBe(false);

    // Applying a reserved combo is rejected without mutating overrides or stripping peers.
    const paletteAction = registry.DESKTOP_SHORTCUT_ACTIONS.find(a => a.id === 'open_command_palette')!;
    registry.applyDesktopShortcutBinding(paletteAction, 'mod+m', 0);
    expect(registry.desktopShortcutOverrides()).toEqual({});

    // safeBindDesktopKeymap logs a deduplicated warning on rejection instead of failing silently.
    const unbind1 = registry.safeBindDesktopKeymap('mod+m', () => {});
    const unbind2 = registry.safeBindDesktopKeymap('mod+m', () => {});
    expect(typeof unbind1).toBe('function');
    expect(typeof unbind2).toBe('function');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('mod+m');
    expect(warn.mock.calls[0]?.[0]).toContain('minimizes the window');
    warn.mockRestore();
  });

  it('declares desktop.pickDirectory in nsh.json host capability allowlist', () => {
    const manifest = JSON.parse(readFileSync(path.join(root, 'nsh.json'), 'utf8')) as {
      capabilities?: { host?: string[] };
    };
    expect(manifest.capabilities?.host).toContain('desktop.pickDirectory');
  });
});
