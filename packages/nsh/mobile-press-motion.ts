import { host, platform, reduceMotion, type ViewStyle } from 'nsh';

export type MobilePressPreset = 'header' | 'row' | 'card' | 'control' | 'icon';

const REDUCED_TRANSITION: ViewStyle = Object.freeze({
  transitionProperty: 'opacity',
  transitionDuration: 100,
  transitionTimingFunction: 'ease-out',
});

function pressPreset(scale: number, opacity: number, stiffness: number, damping: number, reducedOpacity: number) {
  return {
    transition: Object.freeze<ViewStyle>({ transitionProperty: 'transform, opacity', transitionTimingFunction: `spring(${stiffness}, ${damping})` }),
    active: Object.freeze<ViewStyle>({ transform: [{ scale }], opacity }),
    reduced: Object.freeze<ViewStyle>({ opacity: reducedOpacity }),
    classes: `transition-[transform,opacity] ease-spring-[${stiffness},${damping}] active:scale-[${scale}] active:opacity-${Math.round(opacity * 100)}`,
    reducedClasses: `transition-opacity duration-100 ease-out active:opacity-${Math.round(reducedOpacity * 100)}`,
  };
}

const presets = {
  header: pressPreset(0.972, 0.78, 460, 26, 0.72),
  row: pressPreset(0.972, 0.74, 480, 26, 0.7),
  card: pressPreset(0.976, 0.78, 450, 25, 0.72),
  control: pressPreset(0.94, 0.76, 500, 25, 0.7),
  icon: pressPreset(0.86, 0.62, 520, 24, 0.6),
};

// OriginUI VLiquidConfig press scales for Android glass controls:
// circular toolbar/icon buttons swell noticeably (VFabAndSSizeButtonConfig / VToolbarViewCollapsed),
// while wider pills swell subtly with an elastic release bounce.
const glassIconButton = pressPreset(1.16, 1, 340, 17, 0.7);
const glassPillButton = pressPreset(1.06, 1, 360, 19, 0.7);
function motionFor(preset: MobilePressPreset) {
  if (preset !== 'row' && preset !== 'card' && platform.os === 'android' && host.params?.glassMotion === true) {
    return preset === 'icon' ? glassIconButton : glassPillButton;
  }
  return presets[preset];
}

/** For shared controls whose callers supply a class string only. */
export function mobilePressClass(preset: MobilePressPreset): string {
  if (platform.desktop) return 'active:bg-accent';
  return reduceMotion() ? presets[preset].reducedClasses : motionFor(preset).classes;
}

/**
 * Compositor-only native spring transition (`transform` + `opacity`) for mobile touch targets.
 * Runs entirely on the native UI thread with zero JS signals, zero layout passes, and pre-frozen styles.
 */
export function mobilePressTransition(preset: MobilePressPreset = 'row'): ViewStyle {
  return reduceMotion() ? REDUCED_TRANSITION : motionFor(preset).transition;
}

/**
 * Native UI-thread elastic press state replacing flat rectangular hover/background flashes.
 * Preserves relative dimming when a resting element already has `baseOpacity < 1`.
 */
export function mobilePressActiveStyle(preset: MobilePressPreset = 'row', baseOpacity?: number): ViewStyle {
  const base = reduceMotion() ? presets[preset].reduced : motionFor(preset).active;
  if (baseOpacity === undefined || baseOpacity >= 1) return base;
  const activeOpacity = typeof base.opacity === 'number'
    ? Math.max(0.25, Number((baseOpacity * base.opacity).toFixed(3)))
    : baseOpacity;
  return { ...base, opacity: activeOpacity };
}
