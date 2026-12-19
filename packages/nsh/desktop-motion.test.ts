import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestNshRuntime } from './kit/test-signals';

function transpile(file: string): string {
  const full = path.join(path.dirname(fileURLToPath(import.meta.url)), file);
  return ts.transpileModule(readFileSync(full, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'h',
      jsxFragmentFactory: 'Fragment',
    },
  }).outputText;
}

type PanelMotion = {
  open: () => boolean;
  expanded: () => boolean;
  animating: () => boolean;
  settledClosed: () => boolean;
  size: () => number | undefined;
  minSize: () => number;
  maxSize: () => number | undefined;
  fixed: () => boolean;
  setSlotRef: (ref: { animateLayout: (transition?: unknown) => void } | null) => void;
  onSlotLayout: (event: { bounds: { size: { width: number; height: number } } }) => void;
  slotStyle: () => Record<string, unknown>;
  contentStyle: () => Record<string, unknown>;
};

function loadDesktopMotion(reduced: () => boolean) {
  const rt = createTestNshRuntime();
  const configureNext = vi.fn();
  const motions: Array<{
    initial?: Record<string, number>;
    opacity: { value: number; set: (v: number) => void };
    translateY: { value: number; set: (v: number) => void };
    play: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    reset: ReturnType<typeof vi.fn>;
  }> = [];
  const animatedValues: Array<{ value: number; set: (v: number) => void }> = [];
  const createAnimatedValue = (initial: number) => {
    const state = {
      value: initial,
      set(next: number) { state.value = next; },
      timing(to: number) { state.value = to; return Promise.resolve(); },
      stop() { return Promise.resolve(); },
      interpolate() { return `${state.value}deg`; },
    };
    animatedValues.push(state);
    return state;
  };
  const nsh = {
    ...rt,
    View: 'View',
    Text: 'Text',
    Image: 'Image',
    Overlay: 'Overlay',
    Scroll: 'Scroll',
    colorScheme: () => 'light',
    platform: { os: 'macos', version: '15.0', desktop: true },
    safeArea: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
    windowSize: () => ({ width: 1280, height: 800 }),
    token: (name: string) => `token:${name}`,
    createAnimatedValue,
    PanResponder: { create: (handlers: Record<string, unknown>) => ({ panHandlers: handlers }) },
    reduceMotion: reduced,
    lifecycle: rt.signal('active'),
    keymap: { bind: () => () => {} },
    createMotion: (opts?: { initial?: Record<string, number> }) => {
      const opacity = { value: opts?.initial?.opacity ?? 1, set(v: number) { this.value = v; } };
      const translateY = { value: opts?.initial?.translateY ?? 0, set(v: number) { this.value = v; } };
      const play = vi.fn(() => Promise.resolve({ finished: true }));
      const stop = vi.fn();
      const reset = vi.fn();
      const record = { initial: opts?.initial, opacity, translateY, play, stop, reset };
      motions.push(record);
      return { style: { opacity, translateY }, opacity, translateY, play, stop, reset };
    },
    LayoutAnimation: {
      configureNext,
      create: (duration: number, type?: string, property?: string) => ({ duration, type, property }),
    },
  };
  const errorNoticeExports: Record<string, unknown> = {};
  vm.runInNewContext(transpile('error-notice.tsx'), {
    exports: errorNoticeExports,
    h: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
      type,
      props: props ?? {},
      children,
    }),
    Fragment: 'Fragment',
    If: 'If',
    require: (id: string) => {
      if (id === 'nsh' || id === './appearance-colors') return nsh;
      if (id === 'nsh/base') return { Button: 'Button' };
      if (id === './error-feedback') return { feedbackGeometry: () => ({ top: 0, left: 0, right: 0, maxHeight: 400 }) };
      if (id === './glass-surface') return { androidMenuSurface: () => ({}) };
      if (id === './desktop-theme') return { desktopGlassPillStyle: () => ({}) };
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './i18n') return { t: (k: string) => k };
      if (id === './runtime') return { native: async () => ({ top: 0 }) };
      if (id === './theme.json') return { cssVars: { light: { 'toast-shadow': '' }, dark: { 'toast-shadow': '' } } };
      throw new Error(`Unexpected require in error-notice: ${id}`);
    },
    setTimeout,
    clearTimeout,
  });
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(transpile('desktop-motion.tsx'), {
    exports,
    h: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
      type,
      props: props ?? {},
      children,
    }),
    Fragment: 'Fragment',
    If: 'If',
    require: (id: string) => {
      if (id === './desktop-window-keyboard') return { desktopWindowAcceptsKeys: () => true };
      if (id === 'nsh' || id === './appearance-colors') return nsh;
      if (id === 'nsh/base') return { Button: 'Button' };
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './glass-surface') return { hasMacGlass: () => nsh.platform.os === 'macos' };
      if (id === './error-notice') return {
        UndoCountdown: 'UndoCountdown',
        createSwipeNotice: errorNoticeExports.createSwipeNotice,
      };
      if (id === './i18n') return { t: (k: string) => k };
      if (id === './desktop-theme') {
        return {
          desktopGlassHoverFill: () => 'transparent',
          desktopGlassPillStyle: () => ({}),
          desktopSmallGlassFill: () => 'transparent',
          desktopPalette: () => ({ dark: false, foreground: '#111', mutedForeground: '#666', primary: '#00f', primaryForeground: '#fff', error: '#f00', success: '#0f0', info: '#0af' }),
        };
      }
      throw new Error(`Unexpected require: ${id}`);
    },
    setTimeout,
    clearTimeout,
  });

  return {
    rt,
    exports,
    configureNext,
    motions,
    animatedValues,
    createDesktopPanelMotion: exports.createDesktopPanelMotion as (options: {
      axis: 'horizontal' | 'vertical';
      open: () => boolean;
      expanded?: () => boolean;
      size: () => number;
      minSize: number | (() => number);
      maxSize: number | (() => number);
      durationMs?: number;
      skipAnimation?: () => boolean;
      preserveLayoutWhenClosed?: boolean;
    }) => PanelMotion,
    resolveDesktopBoundedPanelExtent: exports.resolveDesktopBoundedPanelExtent as (input: {
      desired: number;
      minSize: number;
      maxSize: number;
      containerSize: number;
      siblingMinSize: number;
      handleSize?: number;
    }) => {
      size: number;
      minSize: number;
      maxSize: number;
      siblingMinSize: number;
    },
  };
}

describe('createDesktopPanelMotion', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('closes with node-scoped animateLayout, locks inner width during exit, then hides after settle', () => {
    vi.useFakeTimers();
    const { rt, configureNext, createDesktopPanelMotion } = loadDesktopMotion(() => false);
    const sidebarOpen = rt.signal(true);
    const sidebarWidth = rt.signal(260);
    const animateLayout = vi.fn();

    const panel = createDesktopPanelMotion({
      axis: 'horizontal',
      open: sidebarOpen,
      size: sidebarWidth,
      minSize: 220,
      maxSize: 380,
      durationMs: 200,
    });
    panel.setSlotRef({ animateLayout });
    panel.onSlotLayout({ bounds: { size: { width: 260, height: 800 } } });

    expect(panel.open()).toBe(true);
    expect(panel.size()).toBe(260);
    expect(panel.contentStyle()).toEqual({ flex: 1, width: '100%', height: '100%' });

    // Close sidebar: panel shrinks to 0 under scoped animateLayout without global LayoutAnimation.
    sidebarOpen.set(false);
    expect(configureNext).not.toHaveBeenCalled();
    expect(animateLayout).toHaveBeenCalledTimes(1);
    expect(animateLayout).toHaveBeenLastCalledWith({
      type: 'bezier',
      bezier: [0.22, 1, 0.36, 1],
      duration: 200,
    });
    expect(panel.open()).toBe(false);
    expect(panel.animating()).toBe(true);
    expect(panel.settledClosed()).toBe(false);
    expect(panel.size()).toBe(0);
    expect(panel.minSize()).toBe(0);
    expect(panel.maxSize()).toBe(0);
    expect(panel.fixed()).toBe(true);
    expect(panel.slotStyle().overflow).toBe('hidden');
    expect(panel.slotStyle().pointerEvents).toBe('none');
    // Inner content stays painted at its exact pre-close width so it slides cleanly with zero hole.
    expect(panel.contentStyle()).toEqual({
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: 0,
      width: 260,
    });

    // After settle, inner content drops to display: 'none' while panel stays at 0px for smooth re-open.
    vi.advanceTimersByTime(230);
    expect(panel.animating()).toBe(false);
    expect(panel.settledClosed()).toBe(true);
    expect(panel.contentStyle()).toEqual({ display: 'none' });

    // Re-open sidebar: reveals from 0 -> 260 with locked width, then restores flexible fill after settle.
    sidebarOpen.set(true);
    expect(animateLayout).toHaveBeenCalledTimes(2);
    expect(panel.open()).toBe(true);
    expect(panel.animating()).toBe(true);
    expect(panel.size()).toBe(260);
    expect(panel.minSize()).toBe(220);
    expect(panel.maxSize()).toBe(380);
    expect(panel.contentStyle()).toEqual({
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: 0,
      width: 260,
    });

    vi.advanceTimersByTime(230);
    expect(panel.animating()).toBe(false);
    expect(panel.contentStyle()).toEqual({ flex: 1, width: '100%', height: '100%' });
  });

  it('cancels pending settle when interrupted mid-close and supports concurrent sidebar + terminal exits without conflict', () => {
    vi.useFakeTimers();
    const { rt, configureNext, createDesktopPanelMotion } = loadDesktopMotion(() => false);
    const sidebarOpen = rt.signal(true);
    const terminalOpen = rt.signal(true);
    const terminalExpanded = rt.signal(false);
    const sidebarAnimate = vi.fn();
    const terminalAnimate = vi.fn();

    const sidebar = createDesktopPanelMotion({
      axis: 'horizontal',
      open: sidebarOpen,
      size: () => 260,
      minSize: 220,
      maxSize: 380,
      durationMs: 200,
    });
    const terminal = createDesktopPanelMotion({
      axis: 'vertical',
      open: terminalOpen,
      expanded: terminalExpanded,
      size: () => 260,
      minSize: 80,
      maxSize: 560,
      durationMs: 220,
    });
    sidebar.setSlotRef({ animateLayout: sidebarAnimate });
    terminal.setSlotRef({ animateLayout: terminalAnimate });
    // Simulate closing an expanded terminal whose rendered height is larger than saved default.
    terminal.onSlotLayout({ bounds: { size: { width: 1000, height: 640 } } });

    // Close sidebar, then close terminal 60ms later: each scopes only its own ref.
    sidebarOpen.set(false);
    vi.advanceTimersByTime(60);
    terminalOpen.set(false);

    expect(configureNext).not.toHaveBeenCalled();
    expect(sidebarAnimate).toHaveBeenCalledTimes(1);
    expect(terminalAnimate).toHaveBeenCalledTimes(1);
    // Terminal locks to actual rendered height (640) rather than jumping to 260 on frame 0.
    expect(terminal.contentStyle()).toEqual({
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      height: 640,
    });

    // Interrupt sidebar close at t=100ms (before 224ms settle).
    vi.advanceTimersByTime(40);
    sidebarOpen.set(true);
    expect(sidebarAnimate).toHaveBeenCalledTimes(2);
    expect(sidebar.settledClosed()).toBe(false);

    // Advance past sidebar's original 224ms close deadline (t=230ms): cancelled close timer must not hide it.
    vi.advanceTimersByTime(130);
    expect(sidebar.open()).toBe(true);
    expect(sidebar.settledClosed()).toBe(false);
    expect(sidebar.animating()).toBe(true);
    expect(sidebar.contentStyle()).toEqual({
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: 0,
      width: 260,
    });

    // Advance past both panels' settle deadlines (t=330ms): sidebar restores flex fill, terminal hides cleanly.
    vi.advanceTimersByTime(100);
    expect(sidebar.open()).toBe(true);
    expect(sidebar.animating()).toBe(false);
    expect(sidebar.settledClosed()).toBe(false);
    expect(sidebar.contentStyle()).toEqual({ flex: 1, width: '100%', height: '100%' });
    expect(terminal.open()).toBe(false);
    expect(terminal.settledClosed()).toBe(true);
    expect(terminal.contentStyle()).toEqual({ display: 'none' });
  });

  it('commits immediately without animateLayout during hydration or reduced motion', () => {
    const reduced = { value: false };
    const { rt, createDesktopPanelMotion } = loadDesktopMotion(() => reduced.value);
    const open = rt.signal(true);
    let hydrating = true;
    const animateLayout = vi.fn();

    const panel = createDesktopPanelMotion({
      axis: 'vertical',
      open,
      size: () => 260,
      minSize: 80,
      maxSize: 560,
      skipAnimation: () => hydrating,
    });
    panel.setSlotRef({ animateLayout });

    open.set(false);
    expect(animateLayout).not.toHaveBeenCalled();
    expect(panel.settledClosed()).toBe(true);
    expect(panel.contentStyle()).toEqual({ display: 'none' });

    hydrating = false;
    reduced.value = true;
    open.set(true);
    expect(animateLayout).not.toHaveBeenCalled();
    expect(panel.open()).toBe(true);
    expect(panel.animating()).toBe(false);
    expect(panel.contentStyle()).toEqual({ flex: 1, width: '100%', height: '100%' });
  });

  it('emits critically-damped spring transitions and snap-free hover/active presets without cliff shrink', () => {
    const reduced = { value: false };
    const { exports } = loadDesktopMotion(() => reduced.value);
    const springTransition = exports.desktopSpringTransition as (stiffness?: number, damping?: number) => Record<string, unknown>;
    const pillHover = exports.desktopGlassPillHoverStyle as (opts?: { prominent?: boolean }) => Record<string, unknown>;
    const iconHover = exports.desktopIconSpringHoverStyle as (bg?: string, lift?: number) => Record<string, unknown>;
    const closeHover = exports.desktopCloseButtonHoverStyle as (glass?: boolean) => Record<string, unknown>;
    const sendHover = exports.desktopSendButtonHoverStyle as () => Record<string, unknown>;
    const floatingHover = exports.desktopFloatingPillHoverStyle as () => Record<string, unknown>;
    const starterHover = exports.desktopStarterHoverStyle as () => Record<string, unknown>;

    const springStyle = springTransition();
    expect(springStyle).toMatchObject({ transitionTimingFunction: 'spring(560, 44)' });
    // Near-critically damped (zeta >= 0.9) so button press never wobbles or overshoots.
    const [, kStr, cStr] = /^spring\((\d+),\s*(\d+)\)$/.exec(String(springStyle.transitionTimingFunction)) ?? [];
    const zeta = Number(cStr) / (2 * Math.sqrt(Number(kStr)));
    expect(zeta).toBeGreaterThanOrEqual(0.9);

    // None of the default hover presets inject transform zoom or multi-op [translateY, scale]
    // lists that would break NSH lerp_transform against single-op [scale] active styles,
    // nor inset shadows that fail lerp_box_shadows against outer pill shadows.
    for (const hover of [
      pillHover({ prominent: false }),
      pillHover({ prominent: true }),
      iconHover(),
      closeHover(true),
      sendHover(),
      floatingHover(),
      starterHover(),
    ]) {
      expect(hover.transform).toBeUndefined();
      if (typeof hover.boxShadow === 'string') {
        expect(hover.boxShadow).not.toContain('inset');
      }
    }

    // Active press scales stay subtle (0.95..0.98) rather than cliff-shrinking.
    const activeScales = [
      exports.DESKTOP_SOLID_ACTIVE_STYLE,
      exports.DESKTOP_GLASS_PILL_ACTIVE_STYLE,
      exports.DESKTOP_ICON_SPRING_ACTIVE_STYLE,
      exports.DESKTOP_CLOSE_ACTIVE_STYLE,
      exports.DESKTOP_SEND_ACTIVE_STYLE,
    ].map(s => ((s as { transform: Array<{ scale: number }> }).transform[0]).scale);
    for (const scale of activeScales) {
      expect(scale).toBeGreaterThanOrEqual(0.95);
      expect(scale).toBeLessThanOrEqual(0.98);
    }

    reduced.value = true;
    expect(springTransition()).toMatchObject({ transitionTimingFunction: 'ease-out', transitionDuration: '100ms' });
    expect(iconHover(undefined, 1.02).transform).toBeUndefined();
  });

  it('DesktopFadeSlide skips enter and exit animations when skipAnimation returns true', () => {
    const reduced = { value: false };
    const { rt, exports, motions } = loadDesktopMotion(() => reduced.value);
    const DesktopFadeSlide = exports.DesktopFadeSlide as (props: {
      open: () => boolean;
      skipAnimation?: () => boolean;
      children: unknown;
    }) => unknown;

    const open = rt.signal(true);
    let skip = true;
    DesktopFadeSlide({ open, skipAnimation: () => skip, children: 'pill' });

    const motion = motions.at(-1)!;
    expect(motion.initial).toEqual({ opacity: 1, translateY: 0 });
    expect(motion.play).not.toHaveBeenCalled();
    expect(motion.reset).toHaveBeenCalledTimes(1);

    // Skipping exit unmounts immediately without playing exit keyframes.
    open.set(false);
    expect(motion.play).not.toHaveBeenCalled();

    // Once skipAnimation becomes false, entering plays the fade-slide keyframes.
    skip = false;
    open.set(true);
    expect(motion.play).toHaveBeenCalledTimes(1);
  });

  it('stages session entrance until list reveal settles, plays once on switch, and skips when reduced or disabled', () => {
    const reduced = { value: false };
    const { rt, exports, motions } = loadDesktopMotion(() => reduced.value);
    const createEntrance = exports.createDesktopSessionEntranceMotion as (options: {
      animate: boolean;
      revealed?: () => boolean;
    }) => unknown;

    const revealed = rt.signal(false);
    createEntrance({ animate: true, revealed });
    const animated = motions.at(-1)!;
    expect(animated.initial).toEqual({ opacity: 0, translateY: 10 });
    expect(animated.play).not.toHaveBeenCalled();

    revealed.set(true);
    expect(animated.play).toHaveBeenCalledTimes(1);
    expect(animated.play).toHaveBeenLastCalledWith(
      { keyframes: [{ opacity: 0, translateY: 10 }, { opacity: 1, translateY: 0 }] },
      { duration: 180, easing: [0.22, 1, 0.36, 1] },
    );

    // Non-animated mount still holds opacity 0 until revealed, then snaps to 1 without play().
    const staticRevealed = rt.signal(false);
    createEntrance({ animate: false, revealed: staticRevealed });
    const nonAnimated = motions.at(-1)!;
    expect(nonAnimated.initial).toEqual({ opacity: 0, translateY: 0 });
    expect(nonAnimated.play).not.toHaveBeenCalled();
    staticRevealed.set(true);
    expect(nonAnimated.play).not.toHaveBeenCalled();
    expect(nonAnimated.opacity.value).toBe(1);

    // Reduced motion skips animation even when animate=true.
    reduced.value = true;
    createEntrance({ animate: true });
    const reducedMotionRecord = motions.at(-1)!;
    expect(reducedMotionRecord.play).not.toHaveBeenCalled();
    expect(reducedMotionRecord.opacity.value).toBe(1);
  });

  it('plays header title micro-transition only when session identity changes', () => {
    const { rt, exports, motions } = loadDesktopMotion(() => false);
    const createTitleMotion = exports.createDesktopSessionTitleMotion as (identityKey: () => string) => unknown;
    const identity = rt.signal('session:s1:/repo');

    createTitleMotion(identity);
    const titleMotion = motions.at(-1)!;
    expect(titleMotion.play).not.toHaveBeenCalled();

    identity.set('session:s2:/repo');
    expect(titleMotion.play).toHaveBeenCalledTimes(1);
    expect(titleMotion.play).toHaveBeenLastCalledWith(
      { keyframes: [{ opacity: 0, translateY: 5 }, { opacity: 1, translateY: 0 }] },
      { duration: 160, easing: [0.22, 1, 0.36, 1] },
    );
  });

  it('replays entrance cleanly on warm-retained session reactivation and skips when returning with same token', () => {
    const { rt, exports, motions } = loadDesktopMotion(() => false);
    const createEntrance = exports.createDesktopSessionEntranceMotion as (options: {
      animate: boolean;
      revealed?: () => boolean;
      active?: () => boolean;
      transitionToken?: () => number;
    }) => unknown;

    const revealed = rt.signal(false);
    const active = rt.signal(true);
    const token = rt.signal(0);

    // Initial boot mount (animate: false, token: 0) snaps visible on reveal without animating.
    createEntrance({ animate: false, revealed, active, transitionToken: token });
    const record = motions.at(-1)!;
    revealed.set(true);
    expect(record.play).not.toHaveBeenCalled();
    expect(record.opacity.value).toBe(1);

    // Switching away to another session stops motion and keeps steady values while hidden.
    active.set(false);
    expect(record.stop).toHaveBeenCalledTimes(1);
    expect(record.opacity.value).toBe(1);
    expect(record.translateY.value).toBe(0);

    // Returning to this warm session with a new transition token replays the 180ms entrance.
    token.set(2);
    active.set(true);
    expect(record.play).toHaveBeenCalledTimes(1);
    expect(record.play).toHaveBeenLastCalledWith(
      { keyframes: [{ opacity: 0, translateY: 10 }, { opacity: 1, translateY: 0 }] },
      { duration: 180, easing: [0.22, 1, 0.36, 1] },
    );

    // Switching main tab away and back to the SAME session (unchanged token) does not replay.
    active.set(false);
    active.set(true);
    expect(record.play).toHaveBeenCalledTimes(1);

    // Explicit animate:false (e.g. new-session first-send handoff) skips initial mount animation
    // even when transitionToken is already > 0, while still consuming that token for later switches.
    const handoffRevealed = rt.signal(false);
    const handoffActive = rt.signal(true);
    const handoffToken = rt.signal(3);
    createEntrance({ animate: false, revealed: handoffRevealed, active: handoffActive, transitionToken: handoffToken });
    const handoffRecord = motions.at(-1)!;
    expect(handoffRecord.initial).toEqual({ opacity: 0, translateY: 0 });
    handoffRevealed.set(true);
    expect(handoffRecord.play).not.toHaveBeenCalled();
    expect(handoffRecord.opacity.value).toBe(1);
    expect(handoffRecord.translateY.value).toBe(0);

    // Subsequent switch away and back with a newer token still replays normally.
    handoffActive.set(false);
    handoffToken.set(4);
    handoffActive.set(true);
    expect(handoffRecord.play).toHaveBeenCalledTimes(1);
  });

  it('does not replay DesktopFadeSlide entrance when upstream signals update while open stays true', async () => {
    const { rt, exports, motions } = loadDesktopMotion(() => false);
    const DesktopFadeSlide = exports.DesktopFadeSlide as (props: {
      open: () => boolean;
      offsetY?: number;
      children: unknown;
    }) => unknown;

    const streamingCount = rt.signal(1);
    DesktopFadeSlide({ open: () => streamingCount() > 0, offsetY: 6, children: 'pill' });
    const slideMotion = motions.at(-1)!;
    expect(slideMotion.play).toHaveBeenCalledTimes(1);

    // Repeated upstream updates while open() remains true must never replay the enter animation.
    streamingCount.set(2);
    streamingCount.set(3);
    streamingCount.set(1);
    expect(slideMotion.play).toHaveBeenCalledTimes(1);

    // Closing plays exit, and reopening replays entrance once.
    streamingCount.set(0);
    await Promise.resolve();
    expect(slideMotion.play).toHaveBeenCalledTimes(2);

    streamingCount.set(1);
    expect(slideMotion.play).toHaveBeenCalledTimes(3);
  });

  it('omits the close icon on DesktopToastHost and dismisses on right or left swipe without replaying downward exit', async () => {
    type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
    const collect = (value: unknown): Node[] => {
      if (Array.isArray(value)) return value.flatMap(collect);
      if (!value || typeof value !== 'object' || !('props' in value)) return [];
      const node = value as Node;
      if (node.type === 'If') {
        if (!node.props.when) return [];
        const whenValue = node.props.when;
        return node.children.flatMap(child => collect(typeof child === 'function' ? child(() => whenValue) : child));
      }
      if (node.type === 'Fragment') return node.children.flatMap(collect);
      return [node, ...node.children.flatMap(collect)];
    };

    const { rt, exports, motions, animatedValues } = loadDesktopMotion(() => false);
    const DesktopToastHost = exports.DesktopToastHost as (props: {
      testID?: string;
      message: { title: string; kind?: 'info' | 'success' | 'error' } | null;
      onDismiss?: () => void;
    }) => unknown;

    const msg = rt.signal<{ title: string; kind?: 'info' | 'success' | 'error' } | null>({
      title: 'Session archived',
      kind: 'success',
    });
    const onDismiss = vi.fn(() => msg.set(null));
    const toastProps = {
      testID: 'desktop-error-toast',
      get message() { return msg(); },
      onDismiss,
    };

    const tree = collect(DesktopToastHost(toastProps));
    const toastMotion = motions.at(-1)!;
    expect(toastMotion.play).toHaveBeenCalledTimes(1);

    // No close icon button is rendered on the toast.
    const closeIcons = tree.filter(n => n.type === 'Icon' && n.props.name === 'close');
    expect(closeIcons).toHaveLength(0);

    type Pan = {
      onMoveShouldSetPanResponderCapture: (e: null, g: { dx: number; dy: number; numberActiveTouches: number }) => boolean;
      onPanResponderGrant: () => void;
      onPanResponderMove: (e: null, g: { dx: number; dy: number; vx: number; vy: number }) => void;
      onPanResponderRelease: (e: null, g: { dx: number; dy: number; vx: number; vy: number }) => void;
      onWheel?: (e: { delta: { x: number; y: number }; deltaMode: 'points' | 'lines' }) => void;
    };
    const swipeNode = tree.find(n => typeof n.props.onMoveShouldSetPanResponderCapture === 'function')!;
    const pan = swipeNode.props as unknown as Pan;

    // Horizontal rightward or leftward drags claim; vertical drags do not.
    expect(pan.onMoveShouldSetPanResponderCapture(null, { dx: 0, dy: -20, numberActiveTouches: 1 })).toBe(false);
    expect(pan.onMoveShouldSetPanResponderCapture(null, { dx: 20, dy: 0, numberActiveTouches: 1 })).toBe(true);
    expect(pan.onMoveShouldSetPanResponderCapture(null, { dx: -16, dy: 2, numberActiveTouches: 1 })).toBe(true);

    // Small leftward drag snaps back to 0 without dismissing.
    pan.onPanResponderGrant();
    pan.onPanResponderMove(null, { dx: -20, dy: 0, vx: -40, vy: 0 });
    expect(animatedValues[2].value).toBe(-20);
    pan.onPanResponderRelease(null, { dx: -20, dy: 0, vx: -40, vy: 0 });
    expect(animatedValues[2].value).toBe(0);
    expect(animatedValues[0].value).toBe(1);
    expect(onDismiss).not.toHaveBeenCalled();

    // Past threshold slides out to the right, calls onDismiss, and skips redundant downward exit motion.
    expect(pan.onMoveShouldSetPanResponderCapture(null, { dx: 14, dy: 0, numberActiveTouches: 1 })).toBe(true);
    pan.onPanResponderGrant();
    pan.onPanResponderMove(null, { dx: 64, dy: 0, vx: 200, vy: 0 });
    pan.onPanResponderRelease(null, { dx: 64, dy: 0, vx: 200, vy: 0 });
    await Promise.resolve();
    expect(animatedValues[2].value).toBeGreaterThanOrEqual(220);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(toastMotion.play).toHaveBeenCalledTimes(1);

    // Next toast resets translateX/opacity and can be dismissed with trackpad right-scroll (negative delta.x) or left-scroll.
    msg.set({ title: 'Copied', kind: 'info' });
    expect(animatedValues[0].value).toBe(1);
    expect(animatedValues[2].value).toBe(0);
    expect(toastMotion.play).toHaveBeenCalledTimes(2);
    pan.onWheel?.({ delta: { x: -56, y: 0 }, deltaMode: 'points' });
    await Promise.resolve();
    expect(animatedValues[2].value).toBeGreaterThanOrEqual(220);
    expect(onDismiss).toHaveBeenCalledTimes(2);
    expect(toastMotion.play).toHaveBeenCalledTimes(2);

    msg.set({ title: 'Saved', kind: 'success' });
    pan.onWheel?.({ delta: { x: 56, y: 0 }, deltaMode: 'points' });
    await Promise.resolve();
    expect(animatedValues[2].value).toBeLessThanOrEqual(-220);
    expect(onDismiss).toHaveBeenCalledTimes(3);
    expect(toastMotion.play).toHaveBeenCalledTimes(3);
  });

  it('preserves measured layout under visibility:hidden when preserveLayoutWhenClosed is enabled', () => {
    vi.useFakeTimers();
    const { rt, createDesktopPanelMotion } = loadDesktopMotion(() => false);
    const open = rt.signal(true);
    const animateLayout = vi.fn();

    const panel = createDesktopPanelMotion({
      axis: 'horizontal',
      open,
      size: () => 480,
      minSize: 320,
      maxSize: 960,
      durationMs: 200,
      preserveLayoutWhenClosed: true,
    });
    panel.setSlotRef({ animateLayout });
    panel.onSlotLayout({ bounds: { size: { width: 640, height: 800 } } });

    open.set(false);
    vi.advanceTimersByTime(230);
    expect(panel.settledClosed()).toBe(true);
    expect(panel.contentStyle()).toEqual({
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: 0,
      width: 640,
      visibility: 'hidden',
      pointerEvents: 'none',
    });

    open.set(true);
    expect(panel.contentStyle()).toEqual({
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: 0,
      width: 640,
    });
    vi.advanceTimersByTime(230);
    expect(panel.contentStyle()).toEqual({ flex: 1, width: '100%', height: '100%' });
  });

  it('bounds persisted wide panel sizes to current container extent without overflowing narrow viewports', () => {
    const { resolveDesktopBoundedPanelExtent } = loadDesktopMotion(() => false);

    // Unmeasured container keeps declared preference and range.
    expect(
      resolveDesktopBoundedPanelExtent({
        desired: 1251,
        minSize: 300,
        maxSize: 1400,
        containerSize: 0,
        siblingMinSize: 350,
      }),
    ).toEqual({ size: 1251, minSize: 300, maxSize: 1400, siblingMinSize: 350 });

    // Large desktop display preserves the wide persisted workbench width.
    expect(
      resolveDesktopBoundedPanelExtent({
        desired: 1251,
        minSize: 300,
        maxSize: 1400,
        containerSize: 1660,
        siblingMinSize: 350,
      }),
    ).toEqual({ size: 1251, minSize: 300, maxSize: 1309, siblingMinSize: 350 });

    // Medium/narrow window clamps effective workbench width so primary chat keeps its 350px minimum.
    const medium = resolveDesktopBoundedPanelExtent({
      desired: 1251,
      minSize: 300,
      maxSize: 1400,
      containerSize: 739,
      siblingMinSize: 350,
    });
    expect(medium).toEqual({ size: 388, minSize: 300, maxSize: 388, siblingMinSize: 350 });
    expect(medium.size + medium.siblingMinSize + 1).toBeLessThanOrEqual(739);

    // Ultra-narrow/zoomed window shares space proportionally without exceeding container width.
    const narrow = resolveDesktopBoundedPanelExtent({
      desired: 1251,
      minSize: 300,
      maxSize: 1400,
      containerSize: 580,
      siblingMinSize: 350,
    });
    expect(narrow.size).toBe(narrow.maxSize);
    expect(narrow.minSize).toBeLessThanOrEqual(narrow.maxSize);
    expect(narrow.size + narrow.siblingMinSize + 1).toBeLessThanOrEqual(580);
  });

  it('clamps preserved closed panel width when reopening in a narrower viewport', () => {
    vi.useFakeTimers();
    const { rt, createDesktopPanelMotion } = loadDesktopMotion(() => false);
    const open = rt.signal(true);
    const maxW = rt.signal(1309);
    const desiredW = rt.signal(1251);
    const animateLayout = vi.fn();

    const panel = createDesktopPanelMotion({
      axis: 'horizontal',
      open,
      size: () => Math.min(desiredW(), maxW()),
      minSize: () => Math.min(300, maxW()),
      maxSize: maxW,
      durationMs: 200,
      preserveLayoutWhenClosed: true,
    });
    panel.setSlotRef({ animateLayout });
    panel.onSlotLayout({ bounds: { size: { width: 1251, height: 800 } } });

    // Close on a wide display, then shrink the window before reopening.
    open.set(false);
    vi.advanceTimersByTime(230);
    maxW.set(388);
    expect(panel.contentStyle()).toEqual({
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: 0,
      width: 388,
      visibility: 'hidden',
      pointerEvents: 'none',
    });

    open.set(true);
    expect(panel.size()).toBe(388);
    expect(panel.maxSize()).toBe(388);
    expect(panel.contentStyle()).toEqual({
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: 0,
      width: 388,
    });
  });

  it('lazily allocates createMotion on closed desktop overlays, trays, toasts, and confirm pops', () => {
    const { rt, exports, motions, animatedValues } = loadDesktopMotion(() => false);
    const DesktopModalOverlay = exports.DesktopModalOverlay as (props: {
      open: () => boolean;
      onClose: () => void;
      children: unknown;
    }) => unknown;
    const DesktopFadeSlide = exports.DesktopFadeSlide as (props: {
      open: () => boolean;
      children: unknown;
    }) => unknown;
    const DesktopTraySlide = exports.DesktopTraySlide as (props: {
      open: () => boolean;
      children: unknown;
    }) => unknown;
    const DesktopToastHost = exports.DesktopToastHost as (props: {
      message: { title: string } | null;
    }) => unknown;
    const DesktopConfirmPop = exports.DesktopConfirmPop as (props: {
      active: () => boolean;
      children: unknown;
    }) => unknown;

    const modalOpen = rt.signal(false);
    const fadeOpen = rt.signal(false);
    const trayOpen = rt.signal(false);
    const toastMsg = rt.signal<{ title: string } | null>(null);
    const confirmActive = rt.signal(false);

    DesktopModalOverlay({ open: modalOpen, onClose: () => {}, children: 'modal' });
    DesktopFadeSlide({ open: fadeOpen, children: 'fade' });
    DesktopTraySlide({ open: trayOpen, children: 'tray' });
    DesktopToastHost({ get message() { return toastMsg(); } });
    DesktopConfirmPop({ active: confirmActive, children: 'icon' });

    // Zero native motion/animated allocations while all overlays/controls start closed or idle.
    expect(motions).toHaveLength(0);
    expect(animatedValues).toHaveLength(0);

    // Opening allocates on demand and plays animations.
    fadeOpen.set(true);
    expect(motions).toHaveLength(1);
    expect(motions[0].play).toHaveBeenCalledTimes(1);

    trayOpen.set(true);
    expect(motions).toHaveLength(2);
    expect(motions[1].play).toHaveBeenCalledTimes(1);

    modalOpen.set(true);
    expect(motions).toHaveLength(4);
    expect(motions[2].play).toHaveBeenCalledTimes(1);
    expect(motions[3].play).toHaveBeenCalledTimes(1);
  });

  it('DesktopHorizontalReveal triggers interruptible scoped animateLayout and opacity/translateX transitions', () => {
    const reduced = { value: false };
    const { rt, exports, configureNext } = loadDesktopMotion(() => reduced.value);
    const DesktopHorizontalReveal = exports.DesktopHorizontalReveal as (props: {
      open: () => boolean;
      testID?: string;
      gap?: number;
      children: unknown;
    }) => {
      props: {
        ref?: (node: { animateLayout: (transition?: unknown) => void } | null) => void;
        accessibilityElementsHidden?: boolean;
        style?: Record<string, unknown>;
      };
      children: Array<{ props: { style?: Record<string, unknown> } }>;
    };

    const hovered = rt.signal(false);
    const unrelatedTick = rt.signal(0);
    const animateLayout = vi.fn();

    const tree = DesktopHorizontalReveal({
      open: () => {
        unrelatedTick();
        return hovered();
      },
      testID: 'reveal-slot',
      gap: 5,
      children: '24.0%',
    });

    tree.props.ref?.({ animateLayout });

    // Initial closed render: zero width, hidden from accessibility, no initial layout animation.
    expect(animateLayout).not.toHaveBeenCalled();
    expect(configureNext).not.toHaveBeenCalled();
    expect(tree.props.accessibilityElementsHidden).toBe(true);
    expect(tree.props.style).toMatchObject({ width: 0, overflow: 'hidden', pointerEvents: 'none' });
    expect(tree.children[0].props.style).toMatchObject({
      flexShrink: 0,
      paddingLeft: 5,
      opacity: 0,
      transform: [{ translateX: -4 }],
      transitionProperty: 'opacity, transform',
      transitionDuration: 120,
      transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
    });

    // Unrelated upstream signal invalidations while open stays false must not fire animateLayout.
    unrelatedTick.set(1);
    expect(animateLayout).not.toHaveBeenCalled();

    // Hover enter -> expand with bezier curve.
    hovered.set(true);
    expect(animateLayout).toHaveBeenCalledTimes(1);
    expect(animateLayout).toHaveBeenLastCalledWith({
      type: 'bezier',
      bezier: [0.22, 1, 0.36, 1],
      duration: 220,
    });

    // Mid-flight interruption: hover leave immediately triggers reverse collapse animation.
    hovered.set(false);
    expect(animateLayout).toHaveBeenCalledTimes(2);
    expect(animateLayout).toHaveBeenLastCalledWith({
      type: 'bezier',
      bezier: [0.22, 1, 0.36, 1],
      duration: 160,
    });

    // Mid-flight re-interruption: hover enter again immediately reverses back to expand.
    hovered.set(true);
    expect(animateLayout).toHaveBeenCalledTimes(3);
    expect(animateLayout).toHaveBeenLastCalledWith({
      type: 'bezier',
      bezier: [0.22, 1, 0.36, 1],
      duration: 220,
    });

    // Reduced motion commits immediately without scheduling layout animations.
    reduced.value = true;
    hovered.set(false);
    expect(animateLayout).toHaveBeenCalledTimes(3);
    expect(configureNext).not.toHaveBeenCalled();

    rt.disposeAll();
  });

  it('spins restart icon counter-clockwise (-360) and other spinner icons clockwise (360)', () => {
    const { rt, exports, motions } = loadDesktopMotion(() => false);
    const DesktopSpinner = exports.DesktopSpinner as (props: {
      name?: string;
      durationMs?: number;
    }) => unknown;

    DesktopSpinner({ name: 'restart', durationMs: 1000 });
    expect(motions.at(-1)?.play).toHaveBeenLastCalledWith(
      { keyframes: [{ rotate: 0 }, { rotate: -360 }] },
      { duration: 1000, easing: 'linear', iterations: 'infinite' },
    );

    DesktopSpinner({ name: 'refresh' });
    expect(motions.at(-1)?.play).toHaveBeenLastCalledWith(
      { keyframes: [{ rotate: 0 }, { rotate: 360 }] },
      { duration: 900, easing: 'linear', iterations: 'infinite' },
    );

    DesktopSpinner({});
    expect(motions.at(-1)?.play).toHaveBeenLastCalledWith(
      { keyframes: [{ rotate: 0 }, { rotate: 360 }] },
      { duration: 900, easing: 'linear', iterations: 'infinite' },
    );

    rt.disposeAll();
  });
});
