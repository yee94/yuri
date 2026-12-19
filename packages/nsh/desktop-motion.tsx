import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import {
  batch,
  cleanup,
  createMotion,
  effect,
  keymap,
  LayoutAnimation,
  lifecycle,
  platform,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
  type JSX,
  type LayoutAnimationAnimation,
  type ViewRef,
  type ViewStyle,
} from 'nsh';
import { hasMacGlass } from './glass-surface';
import { Button } from 'nsh/base';
import { createSwipeNotice, UndoCountdown } from './error-notice';
import { Icon } from './Icon';
import { t } from './i18n';
import {
  desktopGlassHoverFill,
  desktopGlassPillStyle,
  desktopSmallGlassFill,
  desktopModalBackdropStyle,
  desktopPalette,
} from './desktop-theme';

type DesktopIconName = Parameters<typeof Icon>[0]['name'];

/** Electron button/row micro-transition (`150ms ease-out`). */
export const DESKTOP_BTN_TRANSITION = Object.freeze({
  transitionProperty: 'background-color, border-color, color, opacity, transform',
  transitionDuration: '150ms' as const,
  transitionTimingFunction: 'ease-out',
});

/** Electron panel resize/toggle easing (`200ms cubic-bezier(0.22, 1, 0.36, 1)`). */
export const DESKTOP_PANEL_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

/** Crisp exponential deceleration shared by desktop session switch transitions. */
export const DESKTOP_SESSION_SWITCH_EASING: [number, number, number, number] = [0.22, 1, 0.36, 1];
export const DESKTOP_SESSION_SWITCH_DURATION_MS = 180;
export const DESKTOP_SESSION_SWITCH_OFFSET_Y = 10;
export const DESKTOP_SESSION_TITLE_DURATION_MS = 160;
export const DESKTOP_SESSION_TITLE_OFFSET_Y = 5;

/**
 * Crisp entrance motion for desktop session switching (`opacity: 0 -> 1`,
 * `translateY: 10 -> 0` over 180ms with strong deceleration).
 *
 * When `revealed` is supplied (e.g. `DesktopChat` waiting for bottom pin), the
 * surface stays hidden at `opacity: 0` until `revealed()` flips to `true`, then
 * plays once — preserving Frame-0 anti-flash while animating the reveal.
 */
export function createDesktopSessionEntranceMotion(options: {
  animate: boolean;
  revealed?: () => boolean;
  active?: () => boolean;
  transitionToken?: () => number;
  offsetY?: number;
  durationMs?: number;
}) {
  const offsetY = options.offsetY ?? DESKTOP_SESSION_SWITCH_OFFSET_Y;
  const durationMs = options.durationMs ?? DESKTOP_SESSION_SWITCH_DURATION_MS;
  const shouldAnimateInitial = options.animate && !untracked(reduceMotion);
  const initiallyRevealed = options.revealed ? untracked(options.revealed) : true;
  const motion = createMotion({
    initial: {
      opacity: !initiallyRevealed || shouldAnimateInitial ? 0 : 1,
      translateY: shouldAnimateInitial ? offsetY : 0,
    },
  });

  let initialPlayed = false;
  let lastConsumedToken = 0;

  effect(() => {
    const active = options.active ? options.active() : true;
    const ready = options.revealed ? options.revealed() : true;
    const token = options.transitionToken ? options.transitionToken() : 0;

    if (!active) {
      untracked(() => {
        motion.stop();
        if (ready) {
          motion.opacity.set(1);
          motion.translateY.set(0);
        }
      });
      return;
    }

    if (!ready) return;

    untracked(() => {
      if (!initialPlayed) {
        initialPlayed = true;
        lastConsumedToken = token;
        if (!options.animate || reduceMotion()) {
          motion.opacity.set(1);
          motion.translateY.set(0);
          return;
        }
        void motion.play(
          {
            keyframes: [
              { opacity: 0, translateY: offsetY },
              { opacity: 1, translateY: 0 },
            ],
          },
          { duration: durationMs, easing: DESKTOP_SESSION_SWITCH_EASING },
        );
        return;
      }

      if (token > 0 && token !== lastConsumedToken) {
        lastConsumedToken = token;
        if (reduceMotion()) {
          motion.opacity.set(1);
          motion.translateY.set(0);
          return;
        }
        void motion.play(
          {
            keyframes: [
              { opacity: 0, translateY: offsetY },
              { opacity: 1, translateY: 0 },
            ],
          },
          { duration: durationMs, easing: DESKTOP_SESSION_SWITCH_EASING },
        );
      }
    });
  });

  cleanup(() => motion.stop());
  return motion;
}

/**
 * Crisp title micro-transition for desktop header session switches.
 * Plays only when the selected session identity changes (not on initial mount
 * and not on in-place title renames).
 */
export function createDesktopSessionTitleMotion(identityKey: () => string) {
  const motion = createMotion();
  let previousKey = untracked(identityKey);

  effect(() => {
    const nextKey = identityKey();
    if (nextKey === previousKey) return;
    previousKey = nextKey;
    if (reduceMotion()) return;
    void motion.play(
      {
        keyframes: [
          { opacity: 0, translateY: DESKTOP_SESSION_TITLE_OFFSET_Y },
          { opacity: 1, translateY: 0 },
        ],
      },
      { duration: DESKTOP_SESSION_TITLE_DURATION_MS, easing: DESKTOP_SESSION_SWITCH_EASING },
    );
  });

  cleanup(() => motion.stop());
  return motion;
}

/** Subtle press feedback for desktop solid buttons. */
export const DESKTOP_SOLID_ACTIVE_STYLE: ViewStyle = Object.freeze({
  transform: [{ scale: 0.98 }],
});

/** Native critically-damped spring transition for tactile desktop pills, icon buttons, and close controls. */
export function desktopSpringTransition(stiffness = 560, damping = 44): ViewStyle {
  if (reduceMotion()) {
    return { transitionProperty: 'background-color, border-color, color, opacity', transitionDuration: '100ms', transitionTimingFunction: 'ease-out' };
  }
  return {
    transitionProperty: 'background-color, border-color, color, opacity, transform, box-shadow',
    transitionTimingFunction: `spring(${stiffness}, ${damping})`,
  };
}

/** Tactile Liquid Glass pill hover: luminous surface & rim without hover zoom or inset-shadow snap. */
export function desktopGlassPillHoverStyle(options?: { backgroundColor?: string; prominent?: boolean }): ViewStyle {
  const dark = desktopPalette().dark;
  const bg = options?.backgroundColor ?? (options?.prominent
    ? (dark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(0, 0, 0, 0.085)')
    : desktopGlassHoverFill());
  return {
    backgroundColor: bg,
    ...(options?.prominent
      ? {
          borderColor: dark ? 'rgba(255, 255, 255, 0.20)' : 'rgba(15, 23, 42, 0.12)',
          boxShadow: dark
            ? '0 2px 10px rgba(0, 0, 0, 0.22)'
            : '0 2px 8px rgba(15, 23, 42, 0.07)',
        }
      : {}),
  };
}

/** Restrained press compression for Liquid Glass capsule buttons. */
export const DESKTOP_GLASS_PILL_ACTIVE_STYLE: ViewStyle = Object.freeze({
  transform: [{ scale: 0.97 }],
});

/** Clean hover surface for desktop icon buttons (titlebar, workbench, terminal, composer). */
export function desktopIconSpringHoverStyle(backgroundColor?: string, lift = 1): ViewStyle {
  const p = desktopPalette();
  return {
    backgroundColor: backgroundColor ?? p.hover,
    opacity: 1,
    ...(lift !== 1 && !reduceMotion() ? { transform: [{ scale: lift }] } : {}),
  };
}

/** Restrained tactile press for desktop icon buttons. */
export const DESKTOP_ICON_SPRING_ACTIVE_STYLE: ViewStyle = Object.freeze({
  transform: [{ scale: 0.96 }],
});

/** Clean hover surface for modal / panel / sheet close buttons. */
export function desktopCloseButtonHoverStyle(glass = true): ViewStyle {
  const p = desktopPalette();
  return {
    backgroundColor: glass ? desktopGlassHoverFill() : p.hover,
  };
}

/** Restrained tactile press compression for close buttons. */
export const DESKTOP_CLOSE_ACTIVE_STYLE: ViewStyle = Object.freeze({
  transform: [{ scale: 0.95 }],
});

/** Soft elevation shadow and tonal shift for primary composer send / stop circular buttons. */
export function desktopSendButtonHoverStyle(): ViewStyle {
  const dark = desktopPalette().dark;
  return {
    opacity: 0.92,
    boxShadow: dark
      ? '0 2px 10px rgba(0, 0, 0, 0.30)'
      : '0 2px 10px rgba(15, 23, 42, 0.14)',
  };
}

/** Restrained tactile press compression for primary composer send / stop circular buttons. */
export const DESKTOP_SEND_ACTIVE_STYLE: ViewStyle = Object.freeze({
  transform: [{ scale: 0.96 }],
});

/**
 * Subtle glass highlight for floating Liquid Glass pills (e.g. jump-to-bottom, composer
 * changes pill); avoids transform op-list snap on press. Modulates native `glassTintColor`
 * on macOS instead of painting a flat `backgroundColor`, which would replace the
 * `NSGlassEffectView` material with an opaque layer and flatten the pill on hover.
 */
export function desktopFloatingPillHoverStyle(): ViewStyle {
  if (hasMacGlass()) return { backgroundColor: desktopSmallGlassFill('hover') };
  return {
    backgroundColor: desktopGlassHoverFill(),
  };
}

/** Subtle hover fill for new-session starter prompt pills; avoids transform op-list snap on press. */
export function desktopStarterHoverStyle(): ViewStyle {
  const p = desktopPalette();
  return {
    backgroundColor: p.hover,
  };
}

/** Shared handle classes for Electron-style ResizablePanelGroup dividers. */
export const DESKTOP_SPLIT_HANDLE_CLASS =
  'bg-transparent group-hover:bg-border/80 group-active:bg-primary/60 transition-colors duration-150';
export const DESKTOP_SPLIT_THUMB_CLASS =
  'h-12 w-[3px] rounded-full bg-muted-foreground opacity-0 group-hover:opacity-40 group-active:opacity-70 transition-opacity duration-150';
export const DESKTOP_SPLIT_THUMB_HORIZONTAL_CLASS =
  'w-12 h-[3px] rounded-full bg-muted-foreground opacity-0 group-hover:opacity-40 group-active:opacity-70 transition-opacity duration-150';

/** Configures NSH LayoutAnimation for Electron-matched sidebar / workbench / drawer transitions. */
export function desktopConfigurePanelLayout(durationMs = 200) {
  if (reduceMotion()) return;
  LayoutAnimation.configureNext({
    duration: durationMs,
    update:
      durationMs >= 280
        ? { type: 'easeInEaseOut', duration: durationMs }
        : { type: 'bezier', bezier: [0.22, 1, 0.36, 1], duration: durationMs },
    create: { type: 'easeOut', property: 'opacity', duration: Math.min(180, durationMs) },
    delete: { type: 'easeIn', property: 'opacity', duration: Math.min(140, durationMs) },
  });
}

/** Configures a snappy disclosure/accordion LayoutAnimation (200ms ease-out). */
export function desktopConfigureDisclosureLayout(durationMs = 200) {
  if (reduceMotion()) return;
  LayoutAnimation.configureNext(LayoutAnimation.create(durationMs, 'easeOut', 'opacity'));
}

function createAutoTimeout() {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (handle !== undefined) {
      clearTimeout(handle);
      handle = undefined;
    }
  };
  const schedule = (fn: () => void, delayMs: number) => {
    clear();
    handle = setTimeout(() => {
      handle = undefined;
      fn();
    }, Math.max(0, delayMs));
  };
  cleanup(clear);
  return { schedule, clear };
}

function createPresenceMotion(options: {
  open: () => boolean;
  trigger?: () => unknown;
  initialOpen?: boolean;
  skipAnimation?: () => boolean;
  exitFallbackMs: number;
  onBeforeEnter?: () => void;
  onReset: () => void;
  onEnter: () => void;
  onExit: () => Promise<unknown>;
  onCleanup: () => void;
}) {
  const mounted = signal(options.initialOpen ?? options.open());
  const fallbackTimer = createAutoTimeout();
  let seq = 0;
  let hasInitialized = false;
  let wasOpen = false;
  let prevTrigger = options.trigger ? untracked(options.trigger) : undefined;

  effect(() => {
    const nextTrigger = options.trigger?.();
    const isOpen = options.open();
    const triggerChanged = options.trigger !== undefined && hasInitialized && !Object.is(nextTrigger, prevTrigger);
    const openChanged = !hasInitialized || isOpen !== wasOpen;
    hasInitialized = true;
    wasOpen = isOpen;
    prevTrigger = nextTrigger;
    if (!openChanged && !triggerChanged) return;
    const mySeq = ++seq;
    fallbackTimer.clear();
    const skip = reduceMotion() || Boolean(options.skipAnimation?.());
    if (isOpen) {
      options.onBeforeEnter?.();
      mounted.set(true);
      if (skip) {
        options.onReset();
        return;
      }
      options.onEnter();
    } else if (untracked(mounted)) {
      if (skip) {
        mounted.set(false);
        return;
      }
      const finishExit = () => {
        if (seq === mySeq && !untracked(options.open)) {
          mounted.set(false);
        }
      };
      fallbackTimer.schedule(finishExit, options.exitFallbackMs);
      void options.onExit().then(() => {
        fallbackTimer.clear();
        finishExit();
      });
    }
  });

  cleanup(() => {
    fallbackTimer.clear();
    options.onCleanup();
  });

  return mounted;
}

export type DesktopBoundedPanelExtent = Readonly<{
  size: number;
  minSize: number;
  maxSize: number;
  siblingMinSize: number;
}>;

/**
 * Bounds a fixed desktop `ResizablePanel` against the container's current logical extent so
 * persisted wide sizes (e.g. a 1250px workbench dragged on a large display) shrink to fit
 * narrower or zoomed windows without overflowing the root viewport or overwriting the saved
 * user preference.
 */
export function resolveDesktopBoundedPanelExtent(input: {
  desired: number;
  minSize: number;
  maxSize: number;
  containerSize: number;
  siblingMinSize: number;
  handleSize?: number;
}): DesktopBoundedPanelExtent {
  const min = Math.max(0, Number.isFinite(input.minSize) ? input.minSize : 0);
  const max = Math.max(min, Number.isFinite(input.maxSize) ? input.maxSize : min);
  const siblingMin = Math.max(0, Number.isFinite(input.siblingMinSize) ? input.siblingMinSize : 0);
  const desired = Number.isFinite(input.desired) ? input.desired : min;
  const clamp = (value: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, value));

  if (!Number.isFinite(input.containerSize) || input.containerSize <= 0) {
    return {
      size: clamp(desired, min, max),
      minSize: min,
      maxSize: max,
      siblingMinSize: siblingMin,
    };
  }

  const handle = Math.max(0, Number.isFinite(input.handleSize) ? (input.handleSize as number) : 1);
  const usable = Math.max(0, Math.floor(input.containerSize - handle));
  const available = usable - siblingMin;

  if (available >= min) {
    const effectiveMax = Math.min(max, available);
    const effectiveMin = Math.min(min, effectiveMax);
    return {
      size: clamp(desired, effectiveMin, effectiveMax),
      minSize: effectiveMin,
      maxSize: effectiveMax,
      siblingMinSize: siblingMin,
    };
  }

  const totalMin = min + siblingMin;
  const proportionalMax =
    totalMin > 0 ? Math.floor((usable * min) / totalMin) : Math.floor(usable / 2);
  const effectiveMax = Math.min(max, Math.max(0, proportionalMax));
  const effectiveMin = Math.min(min, effectiveMax);
  const effectiveSiblingMin = Math.min(siblingMin, Math.max(0, usable - effectiveMax));
  return {
    size: clamp(desired, effectiveMin, effectiveMax),
    minSize: effectiveMin,
    maxSize: effectiveMax,
    siblingMinSize: effectiveSiblingMin,
  };
}

export type DesktopPanelMotionOptions = {
  axis: 'horizontal' | 'vertical';
  open: () => boolean;
  expanded?: () => boolean;
  size: () => number;
  minSize: number | (() => number);
  maxSize: number | (() => number);
  durationMs?: number;
  skipAnimation?: () => boolean;
  /**
   * When true, keeps the inner content laid out at its last open size under
   * `visibility: 'hidden'` once settled closed instead of dropping to `display: 'none'`.
   * Avoids full native re-layout of heavy retained subtrees (e.g. DiffView) on reopen.
   */
  preserveLayoutWhenClosed?: boolean;
};

export type DesktopPanelMotion = {
  /** Committed open flag driven after `slotRef.animateLayout` so panel props commit inside the scoped animation. */
  open: () => boolean;
  expanded: () => boolean;
  animating: () => boolean;
  /** True once a close transition has finished at 0px so inner content can safely drop to `display: 'none'`. */
  settledClosed: () => boolean;
  size: () => number | undefined;
  minSize: () => number;
  maxSize: () => number | undefined;
  fixed: () => boolean;
  setSlotRef: (ref: ViewRef | null) => void;
  onSlotLayout: (event: { bounds: { size: { width: number; height: number } } }) => void;
  slotStyle: () => ViewStyle;
  contentStyle: () => ViewStyle;
};

/**
 * Node-scoped smooth open/close/expand controller for desktop `ResizablePanel`s.
 *
 * Instead of hiding a `ResizablePanel` via `visible={false}` (`display: none`, which vanishes
 * on frame 0 and flashes an empty/transparent hole behind the animating sibling) or calling
 * window-global `LayoutAnimation.configureNext` (which conflicts across panels and disturbs
 * unrelated lists), this collapses the panel's axis size to `0` while keeping `visible={true}`
 * and clips fixed-size inner content under `slotRef.animateLayout(...)`. Once settled closed,
 * the inner wrapper drops to `display: 'none'` at 0px for zero hidden compositing cost while
 * keeping the panel frame non-zero on its cross-axis so re-opening also animates smoothly.
 */
export function createDesktopPanelMotion(options: DesktopPanelMotionOptions): DesktopPanelMotion {
  const durationMs = options.durationMs ?? 200;
  const settleMs = durationMs + 24;
  const initialOpen = untracked(options.open);
  const initialExpanded = untracked(() => options.expanded?.() ?? false);

  const panelOpen = signal(initialOpen);
  const panelExpanded = signal(initialExpanded);
  const animating = signal(false);
  const frozenSize = signal<number | null>(null);

  let measuredSize = 0;
  let slotRef: ViewRef | null = null;
  const settleTimer = createAutoTimeout();
  let lastOpen = initialOpen;
  let lastExpanded = initialExpanded;

  const resolveMinSize = () => (typeof options.minSize === 'function' ? options.minSize() : options.minSize);
  const resolveMaxSize = () => (typeof options.maxSize === 'function' ? options.maxSize() : options.maxSize);
  const clampMeasured = (raw: number) => {
    const max = resolveMaxSize();
    return Number.isFinite(max) && max > 0 ? Math.min(raw, max) : raw;
  };

  effect(() => {
    const nextOpen = options.open();
    const nextExpanded = options.expanded?.() ?? false;
    if (nextOpen === lastOpen && nextExpanded === lastExpanded) return;

    const prevOpen = lastOpen;
    const prevExpanded = lastExpanded;
    lastOpen = nextOpen;
    lastExpanded = nextExpanded;

    untracked(() => {
      settleTimer.clear();
      const openChanged = nextOpen !== prevOpen;
      const expandedChanged = nextExpanded !== prevExpanded;
      const skip = reduceMotion() || Boolean(options.skipAnimation?.());

      if (skip) {
        batch(() => {
          frozenSize.set(null);
          panelOpen.set(nextOpen);
          panelExpanded.set(nextExpanded);
          animating.set(false);
        });
        return;
      }

      let lockSize: number | null = null;
      if (openChanged) {
        if (!nextOpen) {
          lockSize = measuredSize > 0 ? measuredSize : options.size();
        } else if (!nextExpanded) {
          lockSize = options.preserveLayoutWhenClosed && measuredSize > 0
            ? clampMeasured(measuredSize)
            : options.size();
        }
      }

      const transition: LayoutAnimationAnimation = {
        type: 'bezier',
        bezier: [0.22, 1, 0.36, 1],
        duration: durationMs,
      };
      slotRef?.animateLayout(transition);

      batch(() => {
        frozenSize.set(lockSize);
        panelOpen.set(nextOpen);
        panelExpanded.set(nextExpanded);
        animating.set(openChanged || expandedChanged);
      });

      settleTimer.schedule(() => {
        batch(() => {
          frozenSize.set(null);
          animating.set(false);
        });
      }, settleMs);
    });
  });

  cleanup(() => {
    slotRef = null;
  });

  const open = () => panelOpen();
  const expanded = () => panelExpanded();
  const settledClosed = () => !panelOpen() && !animating();

  return {
    open,
    expanded,
    animating,
    settledClosed,
    size: () => {
      if (!panelOpen()) return 0;
      return panelExpanded() ? undefined : options.size();
    },
    minSize: () => (panelOpen() ? resolveMinSize() : 0),
    maxSize: () => {
      if (!panelOpen()) return 0;
      return panelExpanded() ? undefined : resolveMaxSize();
    },
    fixed: () => (!panelOpen() ? true : !panelExpanded()),
    setSlotRef: ref => {
      slotRef = ref;
    },
    onSlotLayout: event => {
      const dim =
        options.axis === 'horizontal' ? event.bounds.size.width : event.bounds.size.height;
      if (untracked(panelOpen) && dim > 0) {
        measuredSize = dim;
      }
    },
    slotStyle: () => ({
      flex: 1,
      width: '100%',
      height: '100%',
      overflow: 'hidden',
      position: 'relative',
      pointerEvents: panelOpen() ? 'auto' : 'none',
    }),
    contentStyle: () => {
      if (settledClosed()) {
        if (options.preserveLayoutWhenClosed) {
          const preserved = measuredSize > 0 ? clampMeasured(measuredSize) : options.size();
          return options.axis === 'horizontal'
            ? {
                position: 'absolute',
                top: 0,
                bottom: 0,
                left: 0,
                width: preserved,
                visibility: 'hidden',
                pointerEvents: 'none',
              }
            : {
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                height: preserved,
                visibility: 'hidden',
                pointerEvents: 'none',
              };
        }
        return { display: 'none' };
      }
      const locked = frozenSize();
      if (locked !== null && locked > 0) {
        return options.axis === 'horizontal'
          ? {
              position: 'absolute',
              top: 0,
              bottom: 0,
              left: 0,
              width: locked,
            }
          : {
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              height: locked,
            };
      }
      return {
        flex: 1,
        width: '100%',
        height: '100%',
      };
    },
  };
}

/** Native spinning icon (`loader-4` / `refresh`) using `createMotion`, respecting `reduceMotion` and app lifecycle. */
export function DesktopSpinner(props: {
  name?: DesktopIconName;
  size?: number;
  color?: string;
  spinning?: boolean;
  durationMs?: number;
}) {
  const motion = createMotion();
  const active = () => props.spinning !== false && !reduceMotion() && lifecycle() !== 'background';
  effect(() => {
    if (active()) {
      void motion.play(
        { keyframes: [{ rotate: 0 }, { rotate: props.name === 'restart' ? -360 : 360 }] },
        { duration: props.durationMs ?? 900, easing: 'linear', iterations: 'infinite' },
      );
      return () => motion.stop();
    }
    motion.stop();
    motion.reset();
  });
  cleanup(() => motion.stop());
  return (
    <View style={{ ...(active() ? motion.style : {}), alignItems: 'center', justifyContent: 'center' }}>
      <Icon
        name={props.name ?? 'loader-4'}
        size={props.size ?? 14}
        color={props.color ?? desktopPalette().mutedForeground}
      />
    </View>
  );
}

/** 14px trailing spinning ring for active/busy sidebar sessions (matches Electron SessionBusyIndicator). */
export function DesktopBusyRing(props: { size?: number; color?: string; active?: boolean }) {
  const size = props.size ?? 14;
  return (
    <DesktopSpinner
      name="loader-4"
      size={size}
      color={props.color ?? desktopPalette().primary}
      spinning={props.active !== false}
      durationMs={1000}
    />
  );
}

/**
 * Electron-matched modal overlay with 150ms backdrop opacity fade + card scale (0.98 <-> 1) enter/exit.
 * Keeps children mounted while playing the exit animation.
 */
export function DesktopModalOverlay(props: {
  open: () => boolean;
  onClose: () => void;
  testID?: string;
  zIndex?: number;
  alignTop?: boolean;
  padding?: number;
  children: JSX.Element | (() => JSX.Element);
}) {
  const p = () => desktopPalette();
  let backdropMotion: ReturnType<typeof createMotion> | null = null;
  let cardMotion: ReturnType<typeof createMotion> | null = null;
  const ensureBackdropMotion = () => {
    if (!backdropMotion) backdropMotion = createMotion({ initial: { opacity: 0 } });
    return backdropMotion;
  };
  const ensureCardMotion = () => {
    if (!cardMotion) cardMotion = createMotion({ initial: { opacity: 0, scale: 0.96, translateY: 6 } });
    return cardMotion;
  };

  effect(() => {
    if (!props.open()) return;
    if (!desktopWindowAcceptsKeys()) return;
    const unbind = keymap.bind('escape', props.onClose, { when: 'always' });
    cleanup(unbind);
  });

  const mounted = createPresenceMotion({
    open: props.open,
    exitFallbackMs: 200,
    onReset: () => {
      ensureBackdropMotion().reset();
      ensureCardMotion().reset();
    },
    onEnter: () => {
      void ensureBackdropMotion().play(
        { keyframes: [{ opacity: 0 }, { opacity: 1 }] },
        { duration: 150, easing: 'easeOut' },
      );
      void ensureCardMotion().play(
        { keyframes: [{ opacity: 0, scale: 0.96, translateY: 6 }, { opacity: 1, scale: 1, translateY: 0 }] },
        { spring: { stiffness: 420, damping: 32, mass: 1 } },
      );
    },
    onExit: () =>
      Promise.all([
        ensureBackdropMotion().play(
          { keyframes: [{ opacity: 1 }, { opacity: 0 }] },
          { duration: 130, easing: 'easeIn' },
        ),
        ensureCardMotion().play(
          { keyframes: [{ opacity: 1, scale: 1, translateY: 0 }, { opacity: 0, scale: 0.97, translateY: 4 }] },
          { duration: 130, easing: 'easeIn' },
        ),
      ]),
    onCleanup: () => {
      backdropMotion?.stop();
      cardMotion?.stop();
    },
  });

  return (
    <If when={mounted()}>
      {() => (
        <View
          testID={props.testID}
          style={{
            position: 'absolute',
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            zIndex: props.zIndex ?? 80,
            alignItems: 'center',
            justifyContent: props.alignTop ? 'flex-start' : 'center',
            padding: props.padding ?? 28,
            paddingTop: props.alignTop ? 64 : props.padding ?? 28,
            pointerEvents: props.open() ? 'auto' : 'none',
          }}
        >
          <View
            style={{
              ...ensureBackdropMotion().style,
              position: 'absolute',
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
              ...desktopModalBackdropStyle(p().dark),
            }}
          >
            <Button
              accessibilityLabel={t('dialog.common.actions.close')}
              style={{ width: '100%', height: '100%' }}
              onPress={props.onClose}
            />
          </View>
          <View
            style={{
              ...ensureCardMotion().style,
              width: '100%',
              height: props.alignTop ? undefined : '100%',
              alignItems: 'center',
              justifyContent: props.alignTop ? 'flex-start' : 'center',
              pointerEvents: 'box-none',
            }}
          >
            {typeof props.children === 'function' ? props.children() : props.children}
          </View>
        </View>
      )}
    </If>
  );
}

/**
 * Interruptible horizontal reveal container driven by node-scoped `animateLayout`
 * plus compositor-side opacity and translateX transitions.
 *
 * Keeps content mounted inside a clipped `width: 0 <-> auto` slot so layout frames
 * and opacity/transform transitions reverse smoothly from their live in-flight state
 * whenever `open()` flips mid-transition (e.g. rapid hover enter/leave).
 */
export function DesktopHorizontalReveal(props: {
  open: () => boolean;
  testID?: string;
  gap?: number;
  offsetX?: number;
  expandDurationMs?: number;
  collapseDurationMs?: number;
  style?: ViewStyle;
  children: JSX.Element | (() => JSX.Element);
}) {
  const offsetX = props.offsetX ?? -4;
  const expandDurationMs = props.expandDurationMs ?? 220;
  const collapseDurationMs = props.collapseDurationMs ?? 160;
  const open = signal(untracked(props.open));
  let slot: ViewRef | null = null;

  effect(() => {
    const next = props.open();
    if (next === untracked(open)) return;
    untracked(() => {
      if (!reduceMotion()) {
        slot?.animateLayout({
          type: 'bezier',
          bezier: DESKTOP_SESSION_SWITCH_EASING,
          duration: next ? expandDurationMs : collapseDurationMs,
        });
      }
      open.set(next);
    });
  });

  cleanup(() => {
    slot = null;
  });

  const isOpen = () => open();
  const skipMotion = () => reduceMotion();

  return (
    <View
      ref={node => {
        slot = node;
      }}
      testID={props.testID}
      accessibilityElementsHidden={!isOpen()}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        width: isOpen() ? undefined : 0,
        overflow: 'hidden',
        pointerEvents: isOpen() ? 'auto' : 'none',
      }}
    >
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          flexShrink: 0,
          ...(props.gap ? { paddingLeft: props.gap } : {}),
          opacity: isOpen() ? 1 : 0,
          transform: [{ translateX: skipMotion() || isOpen() ? 0 : offsetX }],
          ...(skipMotion()
            ? {}
            : {
                transitionProperty: 'opacity, transform',
                transitionDuration: isOpen()
                  ? Math.max(80, expandDurationMs - 20)
                  : Math.max(60, collapseDurationMs - 40),
                transitionTimingFunction: DESKTOP_PANEL_EASE,
              }),
          ...props.style,
        }}
      >
        {typeof props.children === 'function' ? props.children() : props.children}
      </View>
    </View>
  );
}

/** Lightweight 150ms fade + slide presence wrapper for floating buttons and inline popups. */
export function DesktopFadeSlide(props: {
  open: () => boolean;
  offsetY?: number;
  skipAnimation?: () => boolean;
  style?: ViewStyle;
  children: JSX.Element | (() => JSX.Element);
}) {
  const offset = props.offsetY ?? 6;
  const initiallyOpen = untracked(props.open);
  const skipInitial = initiallyOpen && (untracked(reduceMotion) || Boolean(props.skipAnimation?.()));
  let motion: ReturnType<typeof createMotion> | null = null;
  const ensureMotion = () => {
    if (!motion) {
      motion = createMotion({
        initial: skipInitial ? { opacity: 1, translateY: 0 } : { opacity: 0, translateY: offset },
      });
    }
    return motion;
  };
  const mounted = createPresenceMotion({
    open: props.open,
    initialOpen: initiallyOpen,
    skipAnimation: props.skipAnimation,
    exitFallbackMs: 180,
    onReset: () => {
      const m = ensureMotion();
      m.stop();
      m.reset();
    },
    onEnter: () => {
      void ensureMotion().play(
        {
          keyframes: [
            { opacity: 0, translateY: offset },
            { opacity: 1, translateY: 0 },
          ],
        },
        { duration: 150, easing: 'easeOut' },
      );
    },
    onExit: () =>
      ensureMotion().play(
        {
          keyframes: [
            { opacity: 1, translateY: 0 },
            { opacity: 0, translateY: offset },
          ],
        },
        { duration: 120, easing: 'easeIn' },
      ),
    onCleanup: () => motion?.stop(),
  });

  return (
    <If when={mounted()}>
      {() => (
        <View style={{ ...ensureMotion().style, pointerEvents: props.open() ? 'auto' : 'none', ...props.style }}>
          {typeof props.children === 'function' ? props.children() : props.children}
        </View>
      )}
    </If>
  );
}

/**
 * Spring slide-out wrapper for trays tucked behind the desktop composer (Queue + Goal).
 * Slides cleanly upward out from behind the composer on enter and tucks back down on exit.
 */
export function DesktopTraySlide(props: {
  open: () => boolean;
  offsetY?: number;
  children: JSX.Element | (() => JSX.Element);
}) {
  const offset = props.offsetY ?? 16;
  let motion: ReturnType<typeof createMotion> | null = null;
  const ensureMotion = () => {
    if (!motion) motion = createMotion({ initial: { opacity: 0, translateY: offset } });
    return motion;
  };
  const mounted = createPresenceMotion({
    open: props.open,
    exitFallbackMs: 160,
    onReset: () => ensureMotion().reset(),
    onEnter: () => {
      void ensureMotion().play(
        {
          keyframes: [
            { opacity: 0, translateY: offset },
            { opacity: 1, translateY: 0 },
          ],
        },
        { spring: { stiffness: 400, damping: 32, mass: 1 } },
      );
    },
    onExit: () =>
      ensureMotion().play(
        {
          keyframes: [
            { opacity: 1, translateY: 0 },
            { opacity: 0, translateY: offset },
          ],
        },
        { duration: 120, easing: 'easeIn' },
      ),
    onCleanup: () => motion?.stop(),
  });

  return (
    <If when={mounted()}>
      {() => (
        <View style={{ ...ensureMotion().style, width: '100%', zIndex: 0, pointerEvents: props.open() ? 'auto' : 'none' }}>
          {typeof props.children === 'function' ? props.children() : props.children}
        </View>
      )}
    </If>
  );
}

function DesktopConfirmPopAnimated(props: { active: () => boolean; children: JSX.Element }) {
  const motion = createMotion();
  let wasActive = false;

  const playPop = () => {
    if (reduceMotion()) return;
    void motion.play(
      {
        keyframes: [
          { scale: 0.72, opacity: 0.75 },
          { scale: 1.14, opacity: 1, offset: 0.55 },
          { scale: 1, opacity: 1 },
        ],
      },
      { duration: 240, easing: 'easeOut' },
    );
  };

  effect(() => {
    const active = props.active();
    const entered = active && !wasActive;
    wasActive = active;
    if (entered) playPop();
  });

  cleanup(() => motion.stop());
  return <View style={motion.style}>{props.children}</View>;
}

/**
 * Short spring confirmation pop when an icon flips into a confirmed state (e.g. copy -> check).
 * Defers native `createMotion()` allocation until confirmation is actually triggered so idle
 * list rows (e.g. transcript copy buttons) incur zero animation-node overhead at mount time.
 */
export function DesktopConfirmPop(props: { active: () => boolean; children: JSX.Element }) {
  const armed = signal(untracked(props.active));
  let wasActive = untracked(props.active);

  effect(() => {
    const active = props.active();
    const entered = active && !wasActive;
    wasActive = active;
    if (entered && !untracked(armed) && !untracked(reduceMotion)) {
      armed.set(true);
    }
  });

  return (
    <If when={armed()} else={props.children}>
      <DesktopConfirmPopAnimated active={props.active}>{props.children}</DesktopConfirmPopAnimated>
    </If>
  );
}

/**
 * Refresh icon that plays a crisp 360-degree spin on manual click (`spinTrigger`)
 * and continues spinning seamlessly while `spinning` is true.
 */
export function DesktopSpringRefreshIcon(props: {
  size?: number;
  color?: string;
  spinning?: () => boolean;
  spinTrigger?: () => number;
}) {
  const motion = createMotion();
  let lastTrigger = untracked(() => props.spinTrigger?.() ?? 0);

  effect(() => {
    const nextTrigger = props.spinTrigger?.() ?? 0;
    const fired = nextTrigger !== lastTrigger;
    lastTrigger = nextTrigger;
    if (!fired || reduceMotion() || props.spinning?.()) return;
    void motion.play(
      { keyframes: [{ rotate: 0 }, { rotate: 360 }] },
      { duration: 420, easing: 'easeOut' },
    );
  });

  cleanup(() => motion.stop());

  return (
    <If
      when={Boolean(props.spinning?.())}
      else={
        <View style={motion.style}>
          <Icon name="refresh" size={props.size ?? 15} color={props.color} />
        </View>
      }
    >
      <DesktopSpinner name="refresh" size={props.size ?? 15} color={props.color} />
    </If>
  );
}

export type DesktopToastAction = {
  label: string;
  onPress: () => void;
};

export type DesktopToastMessage = {
  title: string;
  description?: string;
  kind?: 'error' | 'info' | 'success';
  action?: DesktopToastAction;
  secondaryAction?: DesktopToastAction;
  /** Shows the remaining undo window inside `action`. */
  countdown?: { deadline: number; duration: number };
};

function DesktopToastHostMounted(props: {
  testID?: string;
  message: DesktopToastMessage | null;
  onDismiss?: () => void;
}) {
  const p = () => desktopPalette();
  const shown = signal<DesktopToastMessage | null>(null);
  const motion = createMotion({ initial: { opacity: 0, translateY: 10 } });
  const isOpen = () => Boolean(props.message && props.message.title.trim());
  let dismissedBySwipe = false;

  const swipe = createSwipeNotice({
    directions: ['right', 'left'],
    canStart: () => isOpen() && Boolean(props.onDismiss),
    onDismiss: () => {
      dismissedBySwipe = true;
      props.onDismiss?.();
    },
  });

  const visible = createPresenceMotion({
    open: isOpen,
    trigger: () => props.message,
    initialOpen: false,
    exitFallbackMs: 210,
    onBeforeEnter: () => {
      dismissedBySwipe = false;
      swipe.reset();
      swipe.opacity.set(1);
      swipe.translateX.set(0);
      swipe.translateY.set(0);
      shown.set(props.message);
    },
    onReset: () => motion.reset(),
    onEnter: () => {
      void motion.play(
        { keyframes: [{ opacity: 0, translateY: 10 }, { opacity: 1, translateY: 0 }] },
        { duration: 180, easing: 'easeOut' },
      );
    },
    onExit: () => {
      if (dismissedBySwipe) return Promise.resolve();
      return motion.play(
        { keyframes: [{ opacity: 1, translateY: 0 }, { opacity: 0, translateY: 8 }] },
        { duration: 150, easing: 'easeIn' },
      );
    },
    onCleanup: () => {
      motion.stop();
      swipe.stopMotion();
    },
  });

  return (
    <If when={visible() && !!shown()}>
      <View
        style={{
          ...motion.style,
          position: 'absolute',
          right: 16,
          bottom: 16,
          zIndex: 120,
          pointerEvents: isOpen() ? 'box-none' : 'none',
        }}
      >
        <View
          {...swipe.panHandlers}
          onWheel={swipe.onWheel}
          style={swipe.style}
        >
          <View
            testID={props.testID}
            style={{
              ...desktopGlassPillStyle(14),
              maxWidth: shown()?.secondaryAction ? 560 : shown()?.action ? 460 : 380,
              paddingHorizontal: 14,
              paddingVertical: 10,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 10,
              pointerEvents: isOpen() ? 'auto' : 'none',
            }}
          >
            <Icon
              name={
                shown()?.kind === 'error'
                  ? 'error-warning'
                  : shown()?.kind === 'success'
                    ? 'check'
                    : 'information'
              }
              size={16}
              color={
                shown()?.kind === 'error'
                  ? p().error
                  : shown()?.kind === 'success'
                    ? p().success
                    : p().info
              }
            />
            <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
              <Text style={{ fontSize: 13, fontWeight: shown()?.description ? '600' : '400', color: p().foreground, lineHeight: 18 }}>
                {shown()?.title ?? ''}
              </Text>
              <If when={!!shown()?.description}>
                <Text testID={props.testID ? `${props.testID}-description` : undefined} style={{ fontSize: 12, color: p().mutedForeground, lineHeight: 17 }}>
                  {shown()?.description}
                </Text>
              </If>
            </View>
            <If when={!!shown()?.secondaryAction}>
              <Button
                testID={props.testID ? `${props.testID}-secondary` : undefined}
                accessibilityLabel={shown()?.secondaryAction?.label}
                style={{
                  height: 26,
                  paddingHorizontal: 8,
                  borderRadius: 7,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                onPress={() => {
                  const act = shown()?.secondaryAction;
                  props.onDismiss?.();
                  act?.onPress();
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().mutedForeground }}>
                  {shown()?.secondaryAction?.label ?? ''}
                </Text>
              </Button>
            </If>
            <If when={!!shown()?.action}>
              <Button
                testID={props.testID ? `${props.testID}-action` : undefined}
                accessibilityLabel={shown()?.action?.label}
                style={{
                  height: 26,
                  paddingHorizontal: 10,
                  borderRadius: 7,
                  backgroundColor: p().primary,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 5,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ opacity: 0.9 }}
                activeStyle={{ opacity: 0.8 }}
                onPress={() => {
                  const act = shown()?.action;
                  props.onDismiss?.();
                  act?.onPress();
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: '600', color: p().primaryForeground }}>
                  {shown()?.action?.label ?? ''}
                </Text>
                <If when={shown()?.countdown}>
                  {countdown => <UndoCountdown deadline={countdown().deadline} duration={countdown().duration} />}
                </If>
              </Button>
            </If>
          </View>
        </View>
      </View>
    </If>
  );
}

/** Desktop bottom-right Sonner-style toast with 180ms slide-up + opacity enter/exit and horizontal swipe dismiss. */
export function DesktopToastHost(props: {
  testID?: string;
  message: DesktopToastMessage | null;
  onDismiss?: () => void;
}) {
  const isOpen = () => Boolean(props.message && props.message.title.trim());
  if (untracked(isOpen)) {
    return DesktopToastHostMounted(props);
  }
  const armed = signal(false);
  effect(() => {
    if (isOpen() && !untracked(armed)) armed.set(true);
  });
  return (
    <If when={armed()}>
      <DesktopToastHostMounted
        testID={props.testID}
        message={props.message}
        onDismiss={props.onDismiss}
      />
    </If>
  );
}
