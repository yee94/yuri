import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import theme from './theme.json';
import { feedbackGeometry } from './error-feedback';

const root = path.dirname(fileURLToPath(import.meta.url));
type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
const source = readFileSync(path.join(root, 'error-notice.tsx'), 'utf8');
const transpiled = ts.transpileModule(source, {
  fileName: 'error-notice.tsx',
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx', jsxFragmentFactory: 'Fragment' },
}).outputText;

function loadNotice(options: { os?: string; version?: string; scheme?: 'light' | 'dark'; reduced?: boolean; desktop?: boolean } = {}) {
  const platform = { os: options.os ?? 'ios', version: options.version ?? '26.0', desktop: options.desktop ?? options.os === 'macos' };
  const scheme = options.scheme ?? 'light';
  const reduced = options.reduced ?? false;
  const animations: Array<{ to: number; duration: number }> = [];
  const animatedValues: Array<{ current: () => number }> = [];
  const jsx = (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({ type, props: props ?? {}, children });
  const exports = {} as typeof import('./error-notice');
  const createAnimatedValue = (initial: number) => {
    let current = initial;
    animatedValues.push({ current: () => current });
    return {
      set(next: number) { current = next; },
      timing(to: number, cfg: { duration: number }) { animations.push({ to, duration: cfg.duration }); current = to; return Promise.resolve(); },
      stop() { return Promise.resolve(); },
      interpolate() { return `${current}deg`; },
    };
  };
  vm.runInNewContext(transpiled, {
    exports, jsx, Fragment: 'Fragment', If: 'If', setTimeout, clearTimeout,
    require(id: string) {
      if (id === 'nsh' || id === './appearance-colors') return {
        cleanup: () => {},
        colorScheme: () => scheme,
        createAnimatedValue,
        effect: (fn: () => void | (() => void)) => { fn(); },
        Image: 'Image',
        Overlay: 'Overlay',
        PanResponder: { create: (handlers: Record<string, unknown>) => ({ panHandlers: handlers }) },
        platform,
        reduceMotion: () => reduced,
        safeArea: () => ({ top: 59, bottom: 34, left: 0, right: 0 }),
        Scroll: 'Scroll',
        signal: <T>(value: T) => Object.assign(() => value, { set(next: T) { value = next; } }),
        Text: 'Text',
        token: (name: string) => `token:${name}`,
        View: 'View',
        windowSize: () => ({ width: 393, height: 852 }),
      };
      if (id === 'nsh/base') return { Button: 'Button' };
      if (id === './error-feedback') return { feedbackGeometry };
      if (id === './glass-surface') return {
        androidMenuSurface: () => platform.os === 'android'
          ? { backgroundColor: '#1e1e1e', borderWidth: 0.5, glassEffect: 'none', backdropFilter: 'none' }
          : {},
      };
      if (id === './desktop-theme') return { desktopGlassPillStyle: () => ({}) };
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './i18n') return { t: (key: string) => key };
      if (id === './runtime') return { native: async () => ({ top: 59 }) };
      if (id === './theme.json') return { default: theme, ...theme };
      throw new Error(`Unexpected import: ${id}`);
    },
  });
  return { ...exports, animations, animatedValues };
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
  if (node.type === 'Fragment') return node.children.flatMap(nodes);
  if (typeof node.type === 'function') return nodes((node.type as (p: Record<string, unknown>) => unknown)(node.props));
  return [node, ...node.children.flatMap(nodes)];
}

describe('error-notice Liquid Glass redesign', () => {
  it('renders single-line feedback as a centered compact Liquid Glass pill on iOS 26 with accurate semantic icons', () => {
    const mod = loadNotice({ os: 'ios', version: '26.0', scheme: 'light' });
    const cases = [
      { kind: 'success' as const, icon: 'check', role: 'summary' },
      { kind: 'error' as const, icon: 'close', role: 'alert' },
      { kind: 'warning' as const, icon: 'error-warning', role: 'summary' },
      { kind: 'info' as const, icon: 'information', role: 'summary' },
    ];
    for (const entry of cases) {
      const tree = nodes(mod.NativeToast({ testID: `toast-${entry.kind}`, message: { kind: entry.kind, title: 'Saved' } }));
      const card = tree.find(n => n.props.testID === `toast-${entry.kind}`)!;
      const icon = tree.find(n => n.type === 'Icon')!;
      expect(card.props.role).toBe(entry.role);
      expect(card.props.style).toMatchObject({ borderRadius: 999, glassEffect: 'regular' });
      expect((card.props.style as Record<string, unknown>).borderCurve).toBeUndefined();
      expect(icon.props.name).toBe(entry.icon);
    }
    expect(mod.animations.length).toBeGreaterThan(0);
  });

  it('supports custom icon override and stacked pill actions for persistent update notices', () => {
    const mod = loadNotice({ os: 'ios', version: '26.0', scheme: 'dark' });
    const onDismiss = vi.fn(), onAction = vi.fn();
    const tree = nodes(mod.NativeToast({
      testID: 'client-update-notice',
      message: {
        kind: 'info', icon: 'download', title: 'Update ready', description: 'v1.19.0',
        dismiss: { label: 'Dismiss', onPress: onDismiss },
        action: { label: 'Update', onPress: onAction },
      },
    }));
    const card = tree.find(n => n.props.testID === 'client-update-notice')!;
    const icon = tree.find(n => n.type === 'Icon')!;
    const dismissBtn = tree.find(n => n.props.testID === 'client-update-notice-dismiss')!;
    const actionBtn = tree.find(n => n.props.testID === 'client-update-notice-action')!;
    expect(card.props.style).toMatchObject({ borderRadius: 24, glassEffect: 'regular', borderCurve: 'continuous' });
    expect(icon.props.name).toBe('download');
    expect(String(dismissBtn.props.class)).toContain('rounded-full');
    expect(String(actionBtn.props.class)).toContain('rounded-full');
    expect(String(actionBtn.props.class)).toContain('bg-primary');
    (dismissBtn.props.onPress as () => void)();
    (actionBtn.props.onPress as () => void)();
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('renders archive undo as a full-width pill with primary undo CTA and secondary button', () => {
    const mod = loadNotice({ os: 'ios', version: '26.0', reduced: true });
    const onUndo = vi.fn(), onView = vi.fn();
    const tree = nodes(mod.NativeToast({
      testID: 'projects-archive-toast',
      message: {
        title: 'Archived', deadline: Date.now() + 5000, duration: 5000,
        undo: { label: 'Undo', onPress: onUndo },
        secondary: { label: 'View', onPress: onView },
      },
    }));
    const card = tree.find(n => n.props.testID === 'projects-archive-toast')!;
    const undoBtn = tree.find(n => n.props.testID === 'projects-archive-toast-undo')!;
    const secondaryBtn = tree.find(n => n.props.testID === 'projects-archive-toast-secondary')!;
    expect(card.props.style).toMatchObject({ borderRadius: 999, glassEffect: 'regular' });
    expect(String(undoBtn.props.class)).toContain('rounded-full');
    expect(String(undoBtn.props.class)).toContain('bg-primary');
    expect(String(secondaryBtn.props.class)).toContain('rounded-full');
    expect(mod.animations).toHaveLength(0);
    (undoBtn.props.onPress as () => void)();
    (secondaryBtn.props.onPress as () => void)();
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(onView).toHaveBeenCalledTimes(1);
  });

  it('unifies NativeErrorNotice onto the shared glass/Android surface while preserving accessibility contracts', () => {
    const ios = loadNotice({ os: 'ios', version: '26.0', scheme: 'light' });
    const onClose = vi.fn(), onRetry = vi.fn();
    const iosTree = nodes(ios.NativeErrorNotice({
      testID: 'root-error-feedback', message: 'Connection failed', severity: 'error', busy: true, onClose, onRetry,
    }));
    const iosCard = iosTree.find(n => n.props.testID === 'root-error-feedback')!;
    const iosMsg = iosTree.find(n => n.props.testID === 'root-error-feedback-message')!;
    const iosClose = iosTree.find(n => n.props.testID === 'root-error-feedback-close')!;
    const iosRetry = iosTree.find(n => n.props.testID === 'root-error-feedback-retry')!;
    expect(iosCard.props.style).toMatchObject({ borderRadius: 24, glassEffect: 'regular', borderCurve: 'continuous' });
    expect(iosMsg.props.role).toBe('alert');
    expect(iosMsg.props.allowFontScaling).toBe(true);
    expect(iosMsg.props.maxFontSizeMultiplier).toBe(0);
    expect(String(iosClose.props.class)).toContain('rounded-full');
    expect(String(iosRetry.props.class)).toContain('rounded-full');
    expect(String(iosRetry.props.class)).toContain('bg-primary');
    expect(iosRetry.props.disabled).toBe(true);

    const android = loadNotice({ os: 'android', version: '15', scheme: 'dark' });
    const androidTree = nodes(android.NativeErrorNotice({
      testID: 'appearance-feedback', message: 'Font unsupported', severity: 'warning', onClose,
    }));
    const androidCard = androidTree.find(n => n.props.testID === 'appearance-feedback')!;
    const androidMsg = androidTree.find(n => n.props.testID === 'appearance-feedback-message')!;
    const androidIcon = androidTree.find(n => n.type === 'Icon')!;
    expect(androidCard.props.style).toMatchObject({ borderRadius: 24, glassEffect: 'none', backdropFilter: 'none' });
    expect((androidCard.props.style as Record<string, unknown>).borderCurve).toBeUndefined();
    expect(androidMsg.props.role).toBe('summary');
    expect(androidIcon.props.name).toBe('error-warning');
    expect(androidTree.find(n => n.props.testID === 'appearance-feedback-retry')).toBeUndefined();
  });

  it('supports swipe-up to dismiss on compact, persistent, and error notices while snapping back below threshold', async () => {
    type Pan = {
      onMoveShouldSetPanResponderCapture: (e: null, g: { dx: number; dy: number; numberActiveTouches: number }) => boolean;
      onPanResponderGrant: () => void;
      onPanResponderMove: (e: null, g: { dx: number; dy: number; vy: number }) => void;
      onPanResponderRelease: (e: null, g: { dx: number; dy: number; vy: number }) => void;
    };

    const mod = loadNotice({ os: 'ios', version: '26.0', scheme: 'dark' });
    const toastRoot = mod.NativeToast({ testID: 'compact-swipe', message: { kind: 'info', title: 'Copied' } });
    const tree = nodes(toastRoot);
    const overlay = tree.find(n => n.type === 'Overlay')!;
    expect(overlay.props.style).toMatchObject({ pointerEvents: 'box-none' });
    const gestureView = tree.find(n => typeof n.props.onMoveShouldSetPanResponderCapture === 'function')!;
    const pan = gestureView.props as unknown as Pan;

    // Downward drags do not claim; upward vertical drag does.
    expect(pan.onMoveShouldSetPanResponderCapture(null, { dx: 0, dy: 16, numberActiveTouches: 1 })).toBe(false);
    expect(pan.onMoveShouldSetPanResponderCapture(null, { dx: 2, dy: -12, numberActiveTouches: 1 })).toBe(true);

    // Small drag snaps back instead of dismissing.
    pan.onPanResponderGrant();
    pan.onPanResponderMove(null, { dx: 0, dy: -14, vy: -50 });
    expect(mod.animatedValues[1].current()).toBe(-14);
    pan.onPanResponderRelease(null, { dx: 0, dy: -14, vy: -50 });
    expect(mod.animatedValues[1].current()).toBe(0);
    expect(mod.animatedValues[0].current()).toBe(1);

    // Past threshold animates out cleanly.
    pan.onPanResponderGrant();
    pan.onPanResponderMove(null, { dx: 0, dy: -42, vy: -200 });
    pan.onPanResponderRelease(null, { dx: 0, dy: -42, vy: -200 });
    await Promise.resolve();
    expect(mod.animatedValues[0].current()).toBe(0);
    expect(mod.animatedValues[1].current()).toBeLessThanOrEqual(-106);

    // NativeErrorNotice invokes onClose on swipe-up (including fast upward flick with reduced motion).
    const reduced = loadNotice({ os: 'ios', version: '26.0', reduced: true });
    const onClose = vi.fn();
    const errorTree = nodes(reduced.NativeErrorNotice({ testID: 'error-swipe', message: 'Failed', onClose }));
    const errorPan = errorTree.find(n => typeof n.props.onMoveShouldSetPanResponderCapture === 'function')!.props as unknown as Pan;
    errorPan.onPanResponderGrant();
    errorPan.onPanResponderRelease(null, { dx: 0, dy: -12, vy: -600 });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('supports swipe-left, swipe-right, grant-reset flicks, and trackpad horizontal scroll to dismiss notices', async () => {
    type Pan = {
      onMoveShouldSetPanResponderCapture: (e: null, g: { dx: number; dy: number; x0?: number; y0?: number; vx?: number; vy?: number; numberActiveTouches: number }) => boolean;
      onPanResponderGrant: (e?: null, g?: { dx: number; dy: number; x0?: number; y0?: number }) => void;
      onPanResponderMove: (e: null, g: { dx: number; dy: number; vx: number; vy: number }) => void;
      onPanResponderRelease: (e: null, g: { dx: number; dy: number; vx: number; vy: number }) => void;
      onWheel?: (e: { delta: { x: number; y: number }; deltaMode: 'points' | 'lines' }) => void;
    };

    const mod = loadNotice({ os: 'ios', version: '26.0', scheme: 'dark' });
    const onDismiss = vi.fn();
    const toastTree = nodes(mod.NativeToast({
      testID: 'persistent-left-swipe',
      message: {
        kind: 'info',
        title: 'Update available',
        dismiss: { label: 'Dismiss', onPress: onDismiss },
      },
    }));
    const gestureView = toastTree.find(n => typeof n.props.onMoveShouldSetPanResponderCapture === 'function')!;
    const pan = gestureView.props as unknown as Pan;

    // Both rightward and leftward horizontal drags claim; downward does not.
    expect(pan.onMoveShouldSetPanResponderCapture(null, { dx: 0, dy: 20, numberActiveTouches: 1 })).toBe(false);
    expect(pan.onMoveShouldSetPanResponderCapture(null, { dx: 20, dy: 0, numberActiveTouches: 1 })).toBe(true);
    expect(pan.onMoveShouldSetPanResponderCapture(null, { dx: -14, dy: 2, numberActiveTouches: 1 })).toBe(true);

    // Below threshold snaps translateX back to 0 without calling dismiss.
    pan.onPanResponderGrant();
    pan.onPanResponderMove(null, { dx: -24, dy: 0, vx: -50, vy: 0 });
    expect(mod.animatedValues[2].current()).toBe(-24);
    pan.onPanResponderRelease(null, { dx: -24, dy: 0, vx: -50, vy: 0 });
    expect(mod.animatedValues[2].current()).toBe(0);
    expect(mod.animatedValues[0].current()).toBe(1);
    expect(onDismiss).not.toHaveBeenCalled();

    // Past threshold animates out to the left and invokes the persistent dismiss callback.
    expect(pan.onMoveShouldSetPanResponderCapture(null, { dx: -12, dy: 0, numberActiveTouches: 1 })).toBe(true);
    pan.onPanResponderGrant();
    pan.onPanResponderMove(null, { dx: -64, dy: 0, vx: -200, vy: 0 });
    pan.onPanResponderRelease(null, { dx: -64, dy: 0, vx: -200, vy: 0 });
    await Promise.resolve();
    expect(mod.animatedValues[0].current()).toBe(0);
    expect(mod.animatedValues[2].current()).toBeLessThanOrEqual(-184);
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // Rightward drag past threshold animates out to the right and dismisses, including when NSH resets x0/dx at grant.
    const rightMod = loadNotice({ os: 'macos', version: '15.0', scheme: 'dark' });
    const onRightDismiss = vi.fn();
    const rightTree = nodes(rightMod.NativeErrorNotice({ testID: 'error-right-swipe', message: 'Failed', onClose: onRightDismiss }));
    const rightPan = rightTree.find(n => typeof n.props.onMoveShouldSetPanResponderCapture === 'function')!.props as unknown as Pan;
    expect(rightPan.onMoveShouldSetPanResponderCapture(null, { dx: 20, dy: 0, x0: 100, y0: 40, vx: 600, vy: 0, numberActiveTouches: 1 })).toBe(true);
    // Simulate NSH PanResponder resetting x0 to grant point (120) and dx/vx to 0.
    rightPan.onPanResponderGrant(null, { dx: 0, dy: 0, x0: 120, y0: 40 });
    expect(rightMod.animatedValues[2].current()).toBe(20);
    rightPan.onPanResponderRelease(null, { dx: 0, dy: 0, vx: 0, vy: 0 });
    await Promise.resolve();
    expect(rightMod.animatedValues[0].current()).toBe(0);
    expect(rightMod.animatedValues[2].current()).toBeGreaterThanOrEqual(220);
    expect(onRightDismiss).toHaveBeenCalledTimes(1);

    // NativeErrorNotice dismisses on fast left flick and on precise trackpad horizontal swipe (both left and right).
    const reduced = loadNotice({ os: 'macos', version: '15.0', reduced: true });
    const onClose = vi.fn();
    const errorTree = nodes(reduced.NativeErrorNotice({ testID: 'error-left-swipe', message: 'Failed', onClose }));
    const errorPan = errorTree.find(n => typeof n.props.onMoveShouldSetPanResponderCapture === 'function')!.props as unknown as Pan;
    expect(errorPan.onMoveShouldSetPanResponderCapture(null, { dx: -12, dy: 0, numberActiveTouches: 1 })).toBe(true);
    errorPan.onPanResponderGrant();
    errorPan.onPanResponderRelease(null, { dx: -12, dy: 0, vx: -600, vy: 0 });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Trackpad wheel swipe left (positive delta.x) and right (negative delta.x) in points both dismiss; mouse lines are ignored.
    const onWheelClose = vi.fn();
    const wheelTree = nodes(reduced.NativeErrorNotice({ testID: 'error-wheel-swipe', message: 'Failed', onClose: onWheelClose }));
    const wheelPan = wheelTree.find(n => typeof n.props.onWheel === 'function')!.props as unknown as Pan;
    wheelPan.onWheel?.({ delta: { x: 80, y: 0 }, deltaMode: 'lines' });
    expect(onWheelClose).not.toHaveBeenCalled();
    wheelPan.onWheel?.({ delta: { x: 24, y: 0 }, deltaMode: 'points' });
    expect(onWheelClose).not.toHaveBeenCalled();
    wheelPan.onWheel?.({ delta: { x: 30, y: 0 }, deltaMode: 'points' });
    expect(onWheelClose).toHaveBeenCalledTimes(1);

    const onWheelRightClose = vi.fn();
    const wheelRightTree = nodes(reduced.NativeErrorNotice({ testID: 'error-wheel-right-swipe', message: 'Failed', onClose: onWheelRightClose }));
    const wheelRightPan = wheelRightTree.find(n => typeof n.props.onWheel === 'function')!.props as unknown as Pan;
    wheelRightPan.onWheel?.({ delta: { x: -24, y: 0 }, deltaMode: 'points' });
    expect(onWheelRightClose).not.toHaveBeenCalled();
    wheelRightPan.onWheel?.({ delta: { x: -30, y: 0 }, deltaMode: 'points' });
    expect(onWheelRightClose).toHaveBeenCalledTimes(1);
  });
});
