import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dict as en } from '../ui/src/lib/i18n/messages/en';
import { dict as es } from '../ui/src/lib/i18n/messages/es';
import { dict as fr } from '../ui/src/lib/i18n/messages/fr';
import { dict as ja } from '../ui/src/lib/i18n/messages/ja';
import { dict as ko } from '../ui/src/lib/i18n/messages/ko';
import { dict as pl } from '../ui/src/lib/i18n/messages/pl';
import { dict as ptBR } from '../ui/src/lib/i18n/messages/pt-BR';
import { dict as uk } from '../ui/src/lib/i18n/messages/uk';
import { dict as zhCN } from '../ui/src/lib/i18n/messages/zh-CN';
import { dict as zhTW } from '../ui/src/lib/i18n/messages/zh-TW';

const root = path.dirname(fileURLToPath(import.meta.url));

function compileTs(file: string, jsx = false): string {
  return ts.transpileModule(readFileSync(path.join(root, file), 'utf8'), {
    fileName: path.join(root, file),
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      ...(jsx ? { jsx: ts.JsxEmit.React, jsxFactory: 'jsx', jsxFragmentFactory: 'Fragment' } : {}),
    },
  }).outputText;
}

const compiledAbortEscape = compileTs('desktop-abort-escape.ts');
const compiledQuitShortcut = compileTs('desktop-quit-shortcut.ts');
const compiledQuitHint = compileTs('desktop-quit-shortcut-hint.tsx', true);

type SignalBox<T> = (() => T) & {
  set: (next: T) => void;
};

type VNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
};

function makeSignal<T>(initial: T): SignalBox<T> {
  let value = initial;
  const fn = (() => value) as SignalBox<T>;
  fn.set = (next: T) => {
    value = next;
  };
  return fn;
}

function loadAbortEscape() {
  const cleanups: Array<() => void> = [];
  const exports: Record<string, unknown> = {};
  const nsh = {
    signal: makeSignal,
    untracked: <T,>(fn: () => T) => fn(),
    effect: (fn: () => void) => fn(),
    cleanup: (fn: () => void) => cleanups.push(fn),
  };
  vm.runInNewContext(compiledAbortEscape, {
    exports,
    module: { exports },
    setTimeout,
    clearTimeout,
    require: (id: string) => {
      if (id === 'nsh') return nsh;
      throw new Error(`Unexpected require in desktop-abort-escape: ${id}`);
    },
  });
  return {
    mod: exports as typeof import('./desktop-abort-escape'),
    dispose: () => {
      while (cleanups.length) cleanups.pop()?.();
    },
  };
}

function loadQuitShortcut(os: 'macos' | 'windows' = 'macos') {
  const hostListeners = new Map<string, Set<(payload: unknown) => void>>();
  const quitExports: Record<string, unknown> = {};
  const hintExports: Record<string, unknown> = {};
  const jsx = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
    type,
    props: props ?? {},
    children,
  });
  const If = (props: { when: boolean; children?: unknown }) => (props.when ? props.children ?? null : null);
  const nsh = {
    signal: makeSignal,
    platform: { os, desktop: true },
    Overlay: 'Overlay',
    Text: 'Text',
    View: 'View',
    host: {
      on(name: string, listener: (payload: unknown) => void) {
        let set = hostListeners.get(name);
        if (!set) {
          set = new Set();
          hostListeners.set(name, set);
        }
        set.add(listener);
        return () => set?.delete(listener);
      },
    },
  };

  vm.runInNewContext(compiledQuitShortcut, {
    exports: quitExports,
    module: { exports: quitExports },
    setTimeout,
    clearTimeout,
    require: (id: string) => {
      if (id === 'nsh') return nsh;
      throw new Error(`Unexpected require in desktop-quit-shortcut: ${id}`);
    },
  });

  vm.runInNewContext(compiledQuitHint, {
    exports: hintExports,
    module: { exports: hintExports },
    jsx,
    Fragment: 'Fragment',
    If,
    require: (id: string) => {
      if (id === 'nsh') return nsh;
      if (id === './desktop-quit-shortcut') return quitExports;
      if (id === './desktop-theme') {
        return {
          desktopPalette: () => ({ foreground: '#ECECEC', dark: true }),
          desktopGlassPopoverStyle: (radius: number) => ({ borderRadius: radius, backgroundColor: '#1E1E1E' }),
        };
      }
      if (id === './i18n') {
        return { t: (key: string) => (key === 'desktop.quitShortcutHint' ? '再按一次 ⌘Q 退出 Yuri' : key) };
      }
      throw new Error(`Unexpected require in desktop-quit-shortcut-hint: ${id}`);
    },
  });

  const collect = (node: unknown, out: VNode[] = []): VNode[] => {
    if (!node) return out;
    if (Array.isArray(node)) {
      for (const child of node) collect(child, out);
      return out;
    }
    if (typeof node === 'object' && 'type' in node) {
      const vnode = node as VNode;
      if (typeof vnode.type === 'function') {
        collect((vnode.type as (p: Record<string, unknown>) => unknown)({ ...vnode.props, children: vnode.children }), out);
        return out;
      }
      out.push(vnode);
      for (const child of vnode.children) collect(child, out);
    }
    return out;
  };

  return {
    mod: quitExports as typeof import('./desktop-quit-shortcut'),
    DesktopQuitShortcutHint: (hintExports as { DesktopQuitShortcutHint: (props: { windowId: string }) => VNode })
      .DesktopQuitShortcutHint,
    emitHost: (name: string, payload: unknown) => {
      for (const listener of hostListeners.get(name) ?? []) listener(payload);
    },
    collect,
  };
}

describe('desktop double-Escape abort confirmation and blocker registry', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('arms a 3000ms confirmation window on first Esc and aborts on second Esc within window', () => {
    vi.useFakeTimers();
    const { mod } = loadAbortEscape();
    expect(mod.DESKTOP_ABORT_ESCAPE_WINDOW_MS).toBe(3000);

    let now = 1000;
    const onArm = vi.fn();
    const onClear = vi.fn();
    const onAbort = vi.fn();
    const ctrl = mod.createDesktopAbortEscapeController({
      now: () => now,
      onArm,
      onClear,
      onAbort,
    });

    expect(ctrl.isArmed()).toBe(false);
    expect(ctrl.press()).toBe('armed');
    expect(ctrl.isArmed()).toBe(true);
    expect(onArm).toHaveBeenCalledWith(4000);
    expect(onAbort).not.toHaveBeenCalled();

    now = 3500;
    expect(ctrl.press()).toBe('aborted');
    expect(ctrl.isArmed()).toBe(false);
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it('auto-clears after 3000ms so a later Esc re-arms instead of aborting', () => {
    vi.useFakeTimers();
    const { mod } = loadAbortEscape();

    let now = 0;
    const onArm = vi.fn();
    const onClear = vi.fn();
    const onAbort = vi.fn();
    const ctrl = mod.createDesktopAbortEscapeController({
      now: () => now,
      onArm,
      onClear,
      onAbort,
    });

    expect(ctrl.press()).toBe('armed');
    now = 3000;
    vi.advanceTimersByTime(3000);
    expect(ctrl.isArmed()).toBe(false);
    expect(onClear).toHaveBeenCalledTimes(1);

    expect(ctrl.press()).toBe('armed');
    expect(onAbort).not.toHaveBeenCalled();
  });

  it('clears armed state explicitly and isolates per-window Escape blockers with idempotent release', () => {
    vi.useFakeTimers();
    const { mod } = loadAbortEscape();

    const onClear = vi.fn();
    const onAbort = vi.fn();
    const ctrl = mod.createDesktopAbortEscapeController({ onClear, onAbort });
    ctrl.press();
    ctrl.clear();
    ctrl.clear();
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(ctrl.isArmed()).toBe(false);

    mod.resetDesktopEscapeBlockersForTest();
    expect(mod.hasDesktopEscapeBlocker('main')).toBe(false);
    const releaseA = mod.registerDesktopEscapeBlocker('main');
    const releaseB = mod.registerDesktopEscapeBlocker('main');
    expect(mod.hasDesktopEscapeBlocker('main')).toBe(true);
    expect(mod.hasDesktopEscapeBlocker('main-2')).toBe(false);

    releaseA();
    releaseA();
    expect(mod.hasDesktopEscapeBlocker('main')).toBe(true);
    releaseB();
    expect(mod.hasDesktopEscapeBlocker('main')).toBe(false);
  });
});

describe('desktop macOS double-press Cmd+Q confirmation', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('matches Electron quit-shortcut semantics: first press shows hint, second within 2000ms quits, expiry/cancel/window-switch resets', () => {
    vi.useFakeTimers();
    const { mod } = loadQuitShortcut('macos');
    expect(mod.DESKTOP_QUIT_SHORTCUT_INTERVAL_MS).toBe(2000);

    let now = 500;
    const quit = vi.fn();
    const showHint = vi.fn();
    const hideHint = vi.fn();
    const shortcut = mod.createDesktopQuitShortcut({
      quit,
      showHint,
      hideHint,
      now: () => now,
    });

    // First press on main arms the hint.
    shortcut.request('main');
    expect(showHint).toHaveBeenCalledWith('main');
    expect(quit).not.toHaveBeenCalled();

    // Switching windows resets main and arms main-2 instead of quitting.
    now = 1000;
    shortcut.request('main-2');
    expect(hideHint).toHaveBeenCalledWith('main');
    expect(showHint).toHaveBeenCalledWith('main-2');
    expect(quit).not.toHaveBeenCalled();

    // Cancelling another window does not cancel main-2.
    shortcut.cancel('main');
    expect(hideHint).toHaveBeenCalledTimes(1);

    // Expiry clears main-2.
    now = 3000;
    vi.advanceTimersByTime(2000);
    expect(hideHint).toHaveBeenLastCalledWith('main-2');

    // Fresh press + second press within 2000ms quits once.
    now = 4000;
    shortcut.request('main');
    now = 5500;
    shortcut.request('main');
    expect(quit).toHaveBeenCalledTimes(1);

    // Subsequent presses after quit started are ignored.
    now = 5600;
    shortcut.request('main');
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('wires native desktop.quitShortcut events to the centered hint overlay and quits immediately when no window is visible', () => {
    vi.useFakeTimers();
    const { mod, DesktopQuitShortcutHint, emitHost, collect } = loadQuitShortcut('macos');
    const onQuit = vi.fn();
    let owner: string | null = 'main';
    const dispose = mod.installDesktopQuitShortcutMonitor({
      onQuit,
      resolveOwner: () => owner,
    });

    emitHost('desktop.quitShortcut', { phase: 'press' });
    expect(mod.desktopQuitHintOwner()).toBe('main');
    expect(onQuit).not.toHaveBeenCalled();

    // Hint renders centered with pointerEvents: 'none' on the armed window only.
    const mainNodes = collect(DesktopQuitShortcutHint({ windowId: 'main' }));
    const otherNodes = collect(DesktopQuitShortcutHint({ windowId: 'main-2' }));
    const hintCard = mainNodes.find(n => n.props.testID === 'desktop-quit-shortcut-hint');
    const hintOverlay = mainNodes.find(n => n.props.testID === 'desktop-quit-shortcut-hint-overlay');
    expect(hintCard).toBeDefined();
    expect(hintCard?.props.accessibilityLabel).toBe('再按一次 ⌘Q 退出 Yuri');
    expect((hintOverlay?.props.style as Record<string, unknown>)?.pointerEvents).toBe('none');
    expect(otherNodes).toHaveLength(0);

    // Pressing any other key emits cancel and hides the hint.
    emitHost('desktop.quitShortcut', { phase: 'cancel' });
    expect(mod.desktopQuitHintOwner()).toBeNull();

    // Re-arm then press again within 2s -> quits.
    emitHost('desktop.quitShortcut', { phase: 'press' });
    expect(mod.desktopQuitHintOwner()).toBe('main');
    emitHost('desktop.quitShortcut', { phase: 'press' });
    expect(mod.desktopQuitHintOwner()).toBeNull();
    expect(onQuit).toHaveBeenCalledTimes(1);
    dispose();

    // When no window is visible (all closed in Dock), Cmd+Q quits directly without an invisible hint.
    const onQuitNoWindow = vi.fn();
    owner = null;
    const disposeNoWindow = mod.installDesktopQuitShortcutMonitor({
      onQuit: onQuitNoWindow,
      resolveOwner: () => owner,
    });
    emitHost('desktop.quitShortcut', { phase: 'press' });
    expect(onQuitNoWindow).toHaveBeenCalledTimes(1);
    disposeNoWindow();
  });
});

describe('i18n completeness for desktop.quitShortcutHint and chat.statusRow.abortPrompt', () => {
  it('provides real localized strings across all 10 supported locales', () => {
    const dicts = { en, 'zh-CN': zhCN, 'zh-TW': zhTW, ja, ko, fr, es, 'pt-BR': ptBR, pl, uk };
    for (const [locale, dictionary] of Object.entries(dicts)) {
      expect(dictionary['desktop.quitShortcutHint'], `${locale} quitShortcutHint`).toContain('⌘Q');
      expect(dictionary['chat.statusRow.abortPrompt'], `${locale} abortPrompt`).toBeTruthy();
      if (locale !== 'en') {
        expect(dictionary['desktop.quitShortcutHint']).not.toBe(en['desktop.quitShortcutHint']);
        expect(dictionary['chat.statusRow.abortPrompt']).not.toBe(en['chat.statusRow.abortPrompt']);
      }
    }
  });
});

describe('NSH desktop integration contracts', () => {
  it('binds consuming Escape (no passThrough) for chat & new-session composers and wires macOS Cmd+Q native guard', () => {
    const chatSource = readFileSync(path.join(root, 'desktop-chat.tsx'), 'utf8');
    const newSessionSource = readFileSync(path.join(root, 'desktop-new-session.tsx'), 'utf8');
    const appSource = readFileSync(path.join(root, 'desktop-application.tsx'), 'utf8');
    const modifiersRust = readFileSync(path.join(root, 'desktop/src/modifiers.rs'), 'utf8');

    expect(chatSource).toContain('createDesktopAbortEscapeController');
    expect(chatSource).toContain("t('chat.statusRow.abortPrompt')");
    expect(chatSource).toContain("keymap.bind(\n        'escape',");
    expect(newSessionSource).toContain("keymap.bind(\n        'escape',");
    expect(appSource).toContain('installDesktopQuitShortcutMonitor');
    expect(appSource).toContain('<DesktopQuitShortcutHint windowId={props.windowId} />');
    expect(appSource).not.toContain('lastAbortEscapeAt');
    expect(modifiersRust).toContain('"desktop.quitShortcut"');
    expect(modifiersRust).toContain('is_quit_shortcut_event');
    expect(modifiersRust).toContain('return ptr::null_mut();');
  });
});
