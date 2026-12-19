import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import theme from './theme.json';

const root = path.dirname(fileURLToPath(import.meta.url));
type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function transpile(filename: string) {
  return ts.transpileModule(readFileSync(path.join(root, filename), 'utf8'), {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'jsx',
      jsxFragmentFactory: 'Fragment',
    },
  }).outputText;
}

const errorNoticeCode = transpile('error-notice.tsx');
const confirmDialogCode = transpile('confirm-dialog.tsx');

function loadConfirm(options: { os?: string; version?: string; desktop?: boolean; scheme?: 'light' | 'dark'; reduced?: boolean } = {}) {
  const platform = { os: options.os ?? 'ios', version: options.version ?? '26.0', desktop: options.desktop ?? false };
  const scheme = options.scheme ?? 'light';
  const reduced = options.reduced ?? false;
  const animations: Array<{ to: number; duration: number }> = [];
  const springs: Array<{ to: number; stiffness?: number; damping?: number }> = [];
  const keyBindings = new Map<string, () => void>();
  const cleanups: Array<() => void> = [];
  const windowStack: string[] = [];
  const runInWindow = <T,>(id: string, fn: () => T): T => {
    windowStack.push(id);
    try {
      return fn();
    } finally {
      windowStack.pop();
    }
  };
  const desktopState = { currentDesktopWindowId: () => windowStack.at(-1) ?? 'main' };
  const jsx = (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({ type, props: props ?? {}, children });

  const createAnimatedValue = (initial: number) => {
    let current = initial;
    return {
      set(next: number) { current = next; },
      timing(to: number, cfg: { duration: number }) {
        animations.push({ to, duration: cfg.duration });
        current = to;
        return Promise.resolve();
      },
      spring(to: number, cfg?: { stiffness?: number; damping?: number }) {
        springs.push({ to, stiffness: cfg?.stiffness, damping: cfg?.damping });
        current = to;
        return Promise.resolve();
      },
      stop() { return Promise.resolve(); },
      interpolate() { return `${current}deg`; },
    };
  };

  const nsh = {
    cleanup: (fn: () => void) => { cleanups.push(fn); },
    colorScheme: () => scheme,
    createAnimatedValue,
    effect: (fn: () => void | (() => void)) => {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
    },
    Image: 'Image',
    keymap: {
      bind: (key: string, fn: () => void) => {
        keyBindings.set(key, fn);
        return () => { if (keyBindings.get(key) === fn) keyBindings.delete(key); };
      },
    },
    Overlay: 'Overlay',
    platform,
    reduceMotion: () => reduced,
    safeArea: () => ({ top: 59, bottom: 34, left: 0, right: 0 }),
    Scroll: 'Scroll',
    signal: <T>(value: T) => Object.assign(() => value, { set(next: T) { value = next; } }),
    Text: 'Text',
    token: (name: string) => `token:${name}`,
    untracked: <T>(fn: () => T) => fn(),
    View: 'View',
    windowSize: () => ({ width: 393, height: 852 }),
  };

  const baseRequire = (id: string): unknown => {
    if (id === 'nsh' || id === './appearance-colors') return nsh;
    if (id === 'nsh/base') return { Button: 'Button' };
    if (id === './desktop-state') return desktopState;
    if (id === './desktop-window-keyboard') return { desktopWindowAcceptsKeys: () => desktopState.currentDesktopWindowId() === 'main' };
    if (id === './error-feedback') return { feedbackGeometry: () => ({ top: 75, left: 16, right: 16, maxHeight: 400 }) };
    if (id === './glass-surface') {
      return {
        androidMenuSurface: () => platform.os === 'android'
          ? { backgroundColor: '#1e1e1e', borderWidth: 0.5, glassEffect: 'none', backdropFilter: 'none' }
          : {},
      };
    }
    if (id === './desktop-theme') return { desktopGlassPillStyle: (radius = 12) => ({ borderRadius: radius, glassEffect: 'regular' }) };
    if (id === './Icon') return { Icon: 'Icon' };
    if (id === './i18n') return { t: (key: string) => key };
    if (id === './runtime') return { native: async () => ({ top: 59 }) };
    if (id === './theme.json') return { default: theme, ...theme };
    throw new Error(`Unexpected import: ${id}`);
  };

  const errorNoticeExports = {} as typeof import('./error-notice');
  vm.runInNewContext(errorNoticeCode, {
    exports: errorNoticeExports,
    jsx,
    Fragment: 'Fragment',
    If: 'If',
    Each: 'Each',
    setTimeout,
    clearTimeout,
    require: baseRequire,
  });

  const confirmExports = {} as typeof import('./confirm-dialog');
  vm.runInNewContext(confirmDialogCode, {
    exports: confirmExports,
    jsx,
    Fragment: 'Fragment',
    If: 'If',
    Each: 'Each',
    Symbol,
    Promise,
    require: (id: string) => (id === './error-notice' ? errorNoticeExports : baseRequire(id)),
  });

  return { ...confirmExports, animations, springs, keyBindings, cleanups, runInWindow };
}

function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!value || typeof value !== 'object' || !('props' in value)) return [];
  const node = value as Node;
  if (node.type === 'If') {
    if (!node.props.when) return [];
    const whenValue = node.props.when;
    return node.children.flatMap(child => nodes(typeof child === 'function' ? child(() => whenValue) : child));
  }
  if (node.type === 'Each') {
    const items = Array.isArray(node.props.of) ? node.props.of : [];
    const render = node.children[0] as ((item: () => unknown) => unknown) | undefined;
    return render ? items.flatMap(item => nodes(render(() => item))) : [];
  }
  if (node.type === 'Fragment') return node.children.flatMap(nodes);
  if (typeof node.type === 'function') return nodes((node.type as (p: Record<string, unknown>) => unknown)(node.props));
  return [node, ...node.children.flatMap(nodes)];
}

describe('Liquid Glass confirm dialog', () => {
  it('always places Cancel on the left and Confirm on the right regardless of caller input order', () => {
    const mod = loadConfirm();
    const reversed = mod.orderConfirmActions([
      { id: 'revert', label: 'Revert', role: 'destructive' },
      { id: 'cancel', label: 'Cancel', role: 'cancel' },
    ]);
    expect(reversed.layout).toBe('row');
    expect(reversed.ordered.map(a => a.id)).toEqual(['cancel', 'revert']);

    const forward = mod.orderConfirmActions([
      { id: 'cancel', label: 'Cancel', role: 'cancel' },
      { id: 'confirm', label: 'Confirm', role: 'default' },
    ]);
    expect(forward.layout).toBe('row');
    expect(forward.ordered.map(a => a.id)).toEqual(['cancel', 'confirm']);

    const multi = mod.orderConfirmActions([
      { id: 'cancel', label: 'Cancel', role: 'cancel' },
      { id: 'discard', label: 'Discard', role: 'destructive' },
      { id: 'save', label: 'Save' },
    ]);
    expect(multi.layout).toBe('stack');
    expect(multi.ordered.map(a => a.id)).toEqual(['discard', 'save', 'cancel']);
  });

  it('renders Liquid Glass surface matching Notification on iOS 26 with right-aligned destructive Confirm button', async () => {
    const mod = loadConfirm({ os: 'ios', version: '26.0', scheme: 'dark' });
    const pending = mod.showNativeConfirm({
      title: 'Revert from here',
      description: 'Modified files will be restored.',
      actions: [
        { id: 'revert', label: 'Revert', role: 'destructive' },
        { id: 'cancel', label: 'Cancel', role: 'cancel' },
      ],
    });
    const tree = nodes(mod.NativeConfirmDialogHost());
    const dialog = tree.find(n => n.props.testID === 'native-confirm-dialog')!;
    const icon = tree.find(n => n.type === 'Icon')!;
    const actionButtons = tree.filter(n => n.type === 'Button');

    expect(dialog.props.role).toBe('alertdialog');
    expect(dialog.props.style).toMatchObject({ borderRadius: 26, glassEffect: 'regular', borderCurve: 'continuous' });
    expect(icon.props.name).toBe('error-warning');
    expect(actionButtons.map(b => b.props.testID)).toEqual([
      'native-confirm-action-cancel',
      'native-confirm-action-revert',
    ]);
    expect(String(actionButtons[0].props.class)).toContain('rounded-full');
    expect(String(actionButtons[0].props.class)).toContain('bg-secondary');
    expect(String(actionButtons[1].props.class)).toContain('rounded-full');
    expect(String(actionButtons[1].props.class)).toContain('bg-destructive');

    (actionButtons[1].props.onPress as () => void)();
    expect(await pending).toEqual({ action: 'revert' });
  });

  it('uses frosted blur fallback on older iOS and androidMenuSurface on Android with primary Confirm on right', async () => {
    const legacy = loadConfirm({ os: 'ios', version: '18.5', scheme: 'light' });
    const p1 = legacy.showNativeConfirm({
      title: 'Switch channel',
      actions: [
        { id: 'confirm', label: 'Confirm' },
        { id: 'cancel', label: 'Cancel', role: 'cancel' },
      ],
    });
    const legacyTree = nodes(legacy.NativeConfirmDialogHost());
    const legacyDialog = legacyTree.find(n => n.props.testID === 'native-confirm-dialog')!;
    const legacyButtons = legacyTree.filter(n => n.type === 'Button');
    expect(legacyDialog.props.style).toMatchObject({
      borderRadius: 26,
      backgroundColor: 'token:toast-fill',
      backdropFilter: 'blur(26px) saturate(190%)',
      borderCurve: 'continuous',
    });
    expect(legacyButtons.map(b => b.props.testID)).toEqual([
      'native-confirm-action-cancel',
      'native-confirm-action-confirm',
    ]);
    expect(String(legacyButtons[1].props.class)).toContain('bg-primary');
    (legacyButtons[0].props.onPress as () => void)();
    expect(await p1).toEqual({ action: 'cancel' });

    const android = loadConfirm({ os: 'android', version: '15', scheme: 'dark', reduced: true });
    const p2 = android.showNativeConfirm({
      title: 'Delete',
      actions: [
        { id: 'delete', label: 'Delete', role: 'destructive' },
        { id: 'cancel', label: 'Cancel', role: 'cancel' },
      ],
    });
    const androidTree = nodes(android.NativeConfirmDialogHost());
    const androidDialog = androidTree.find(n => n.props.testID === 'native-confirm-dialog')!;
    expect(androidDialog.props.style).toMatchObject({
      borderRadius: 26,
      glassEffect: 'none',
      backdropFilter: 'none',
    });
    expect(android.animations).toHaveLength(0);
    const backdrop = androidTree.find(n => n.props.testID === 'native-confirm-backdrop')!;
    (backdrop.props.onPress as () => void)();
    expect(await p2).toEqual({ action: null });
  });

  it('renders only in the topmost mounted host (sheet over root) and supports FIFO queueing', async () => {
    const mod = loadConfirm({ os: 'ios', version: '26.0' });
    const first = mod.showNativeConfirm({
      title: 'First',
      actions: [{ id: 'cancel', label: 'Cancel', role: 'cancel' }, { id: 'ok', label: 'OK' }],
    });
    const second = mod.showNativeConfirm({
      title: 'Second',
      actions: [{ id: 'cancel', label: 'Cancel', role: 'cancel' }, { id: 'ok', label: 'OK' }],
    });

    // Mount root host first, then sheet host on top; re-evaluate active host visibility.
    mod.NativeConfirmDialogHost();
    const sheetHost = mod.NativeConfirmDialogHost();

    // Only the topmost host renders the active dialog.
    const sheetTree = nodes(sheetHost);
    expect(sheetTree.find(n => n.props.testID === 'native-confirm-title')?.children).toContain('First');

    const okBtn = sheetTree.find(n => n.props.testID === 'native-confirm-action-ok')!;
    (okBtn.props.onPress as () => void)();
    expect(await first).toEqual({ action: 'ok' });

    // Re-mounting/re-evaluating shows the next queued confirm immediately.
    const nextTree = nodes(mod.NativeConfirmDialogHost());
    expect(nextTree.find(n => n.props.testID === 'native-confirm-title')?.children).toContain('Second');
    (nextTree.find(n => n.props.testID === 'native-confirm-action-cancel')!.props.onPress as () => void)();
    expect(await second).toEqual({ action: 'cancel' });
  });

  it('leaves Escape with the focused window and cancels pending confirmations on window teardown', async () => {
    const mod = loadConfirm({ os: 'macos', desktop: true });
    const options = { actions: [{ id: 'cancel', label: 'Cancel', role: 'cancel' as const }] };
    const local = mod.showNativeConfirm(options);
    mod.NativeConfirmDialogHost();
    const escape = mod.keyBindings.get('escape');
    expect(escape).toBeDefined();
    const start = mod.cleanups.length;
    const pending = mod.runInWindow('main-2', () => [mod.showNativeConfirm(options), mod.showNativeConfirm(options)]);
    mod.runInWindow('main-2', () => mod.NativeConfirmDialogHost());
    expect(mod.keyBindings.get('escape')).toBe(escape);
    for (const dispose of mod.cleanups.slice(start)) dispose();
    expect(await Promise.all(pending)).toEqual([{ action: null }, { action: null }]);
    expect(mod.hasNativeConfirmation('main')).toBe(true);
    escape!();
    await expect(local).resolves.toEqual({ action: null });
  });

  it('routes confirm requests to the originating window host with same-window FIFO and scoped status', async () => {
    const mod = loadConfirm({ os: 'macos', version: '26.0', desktop: true });
    const local = mod.runInWindow('main', () => mod.showNativeConfirm({
      title: 'Local close',
      actions: [{ id: 'cancel', label: 'Cancel', role: 'cancel' }, { id: 'ok', label: 'OK' }],
    }));
    const relayFirst = mod.runInWindow('main-2', () => mod.showNativeConfirm({
      title: 'Relay first',
      actions: [{ id: 'cancel', label: 'Cancel', role: 'cancel' }, { id: 'ok', label: 'OK' }],
    }));
    const relaySecond = mod.runInWindow('main-2', () => mod.showNativeConfirm({
      title: 'Relay second',
      actions: [{ id: 'cancel', label: 'Cancel', role: 'cancel' }, { id: 'ok', label: 'OK' }],
    }));

    expect(mod.runInWindow('main', () => mod.hasNativeConfirmation())).toBe(true);
    expect(mod.runInWindow('main-2', () => mod.hasNativeConfirmation())).toBe(true);
    expect(mod.runInWindow('main-3', () => mod.hasNativeConfirmation())).toBe(false);
    expect(mod.hasNativeConfirmation('main-2')).toBe(true);
    expect(mod.hasNativeConfirmation('main-3')).toBe(false);

    const localTree = nodes(mod.runInWindow('main', () => mod.NativeConfirmDialogHost()));
    const relayTree = nodes(mod.runInWindow('main-2', () => mod.NativeConfirmDialogHost()));
    expect(localTree.find(n => n.props.testID === 'native-confirm-title')?.children).toContain('Local close');
    expect(relayTree.find(n => n.props.testID === 'native-confirm-title')?.children).toContain('Relay first');
    expect(localTree.some(n => n.children.includes('Relay first'))).toBe(false);
    expect(relayTree.some(n => n.children.includes('Local close'))).toBe(false);

    let localResolved = false;
    void local.then(() => { localResolved = true; });
    (relayTree.find(n => n.props.testID === 'native-confirm-action-ok')!.props.onPress as () => void)();
    await expect(relayFirst).resolves.toEqual({ action: 'ok' });
    await Promise.resolve();
    expect(localResolved).toBe(false);
    expect(mod.hasNativeConfirmation('main-2')).toBe(true);
    expect(mod.hasNativeConfirmation('main')).toBe(true);

    const relayNext = nodes(mod.runInWindow('main-2', () => mod.NativeConfirmDialogHost()));
    expect(relayNext.find(n => n.props.testID === 'native-confirm-title')?.children).toContain('Relay second');
    (relayNext.find(n => n.props.testID === 'native-confirm-action-cancel')!.props.onPress as () => void)();
    await expect(relaySecond).resolves.toEqual({ action: 'cancel' });
    expect(mod.hasNativeConfirmation('main-2')).toBe(false);
    expect(mod.hasNativeConfirmation('main')).toBe(true);
    expect(localResolved).toBe(false);

    const localNext = nodes(mod.runInWindow('main', () => mod.NativeConfirmDialogHost()));
    expect(localNext.find(n => n.props.testID === 'native-confirm-title')?.children).toContain('Local close');
    (localNext.find(n => n.props.testID === 'native-confirm-action-ok')!.props.onPress as () => void)();
    await expect(local).resolves.toEqual({ action: 'ok' });
    expect(mod.hasNativeConfirmation('main')).toBe(false);
  });

  it('keeps modal host override scoped to its own window while another window renders independently', async () => {
    const mod = loadConfirm({ os: 'macos', version: '26.0', desktop: true });
    const relay = mod.runInWindow('main-2', () => mod.showNativeConfirm({
      title: 'Relay modal',
      actions: [{ id: 'cancel', label: 'Cancel', role: 'cancel' }, { id: 'ok', label: 'OK' }],
    }));
    const local = mod.runInWindow('main', () => mod.showNativeConfirm({
      title: 'Local root',
      actions: [{ id: 'cancel', label: 'Cancel', role: 'cancel' }, { id: 'ok', label: 'OK' }],
    }));

    mod.runInWindow('main-2', () => mod.NativeConfirmDialogHost());
    const relayModal = nodes(mod.runInWindow('main-2', () => mod.NativeConfirmDialogHost()));
    const localRoot = nodes(mod.runInWindow('main', () => mod.NativeConfirmDialogHost()));
    expect(relayModal.find(n => n.props.testID === 'native-confirm-title')?.children).toContain('Relay modal');
    expect(relayModal.some(n => n.children.includes('Local root'))).toBe(false);
    expect(localRoot.find(n => n.props.testID === 'native-confirm-title')?.children).toContain('Local root');
    expect(localRoot.some(n => n.children.includes('Relay modal'))).toBe(false);

    let relayResolved = false;
    void relay.then(() => { relayResolved = true; });
    (localRoot.find(n => n.props.testID === 'native-confirm-action-ok')!.props.onPress as () => void)();
    await expect(local).resolves.toEqual({ action: 'ok' });
    await Promise.resolve();
    expect(relayResolved).toBe(false);
    expect(mod.hasNativeConfirmation('main-2')).toBe(true);
    expect(mod.hasNativeConfirmation('main')).toBe(false);

    (relayModal.find(n => n.props.testID === 'native-confirm-action-ok')!.props.onPress as () => void)();
    await expect(relay).resolves.toEqual({ action: 'ok' });
  });

  it('uses spring physics enter and tactile spring action buttons on desktop', async () => {
    const mod = loadConfirm({ os: 'macos', version: '26.0', desktop: true, scheme: 'dark' });
    const pending = mod.showNativeConfirm({
      title: 'Delete session',
      actions: [
        { id: 'delete', label: 'Delete', role: 'destructive' },
        { id: 'cancel', label: 'Cancel', role: 'cancel' },
      ],
    });
    const tree = nodes(mod.NativeConfirmDialogHost());
    expect(mod.springs).toEqual([
      { to: 1, stiffness: 380, damping: 28 },
      { to: 0, stiffness: 380, damping: 28 },
    ]);
    const actionButtons = tree.filter(n => n.type === 'Button');
    expect(actionButtons[0].props.style).toMatchObject({ transitionTimingFunction: 'spring(560, 44)' });
    expect(actionButtons[0].props.hoverStyle).toEqual({ opacity: 0.92 });
    expect(actionButtons[0].props.activeStyle).toMatchObject({ transform: [{ scale: 0.97 }] });
    (actionButtons[0].props.onPress as () => void)();
    expect(await pending).toEqual({ action: 'cancel' });
  });
});
