import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Session } from './model';

const root = path.dirname(fileURLToPath(import.meta.url));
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
  const exports: Record<string, unknown> = {};
  const jsx = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
    type,
    props: props ?? {},
    children,
  });

  vm.runInNewContext(compiledShortcutsSource, {
    exports,
    jsx,
    If: 'If',
    Each: 'Each',
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    require(id: string) {
      if (id === 'nsh') {
        return {
          signal: makeSignal,
          untracked: <T,>(fn: () => T) => fn(),
          lifecycle: makeSignal<'active' | 'inactive' | 'background'>('active'),
          platform: { os, desktop: true },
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
      }
      if (id === './i18n') {
        return { t: (key: string) => key };
      }
      if (id === './desktop-theme') {
        return {
          desktopGlassKbdStyle: () => ({}),
          desktopGlassPillStyle: () => ({}),
          desktopPalette: () => ({ foreground: '#fff', mutedForeground: '#888' }),
        };
      }
      throw new Error(`Unexpected desktop-shortcuts dependency: ${id}`);
    },
  });

  return {
    mod: exports as unknown as DesktopShortcutsModule,
    hostListeners,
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
