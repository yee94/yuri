import { reduceMotion, type ViewStyle } from 'nsh';

export type MobilePressPreset = 'header' | 'row' | 'card' | 'control' | 'icon';

const REDUCED_TRANSITION: ViewStyle = Object.freeze({
  transitionProperty: 'opacity',
  transitionDuration: 100,
  transitionTimingFunction: 'ease-out',
});

const SPRING_TRANSITIONS: Readonly<Record<MobilePressPreset, ViewStyle>> = Object.freeze({
  header: Object.freeze({
    transitionProperty: 'transform, opacity',
    transitionTimingFunction: 'spring(460, 26)',
  }),
  row: Object.freeze({
    transitionProperty: 'transform, opacity',
    transitionTimingFunction: 'spring(480, 26)',
  }),
  card: Object.freeze({
    transitionProperty: 'transform, opacity',
    transitionTimingFunction: 'spring(450, 25)',
  }),
  control: Object.freeze({
    transitionProperty: 'transform, opacity',
    transitionTimingFunction: 'spring(500, 25)',
  }),
  icon: Object.freeze({
    transitionProperty: 'transform, opacity',
    transitionTimingFunction: 'spring(520, 24)',
  }),
});

const SPRING_ACTIVE_STYLES: Readonly<Record<MobilePressPreset, ViewStyle>> = Object.freeze({
  header: Object.freeze({ transform: [{ scale: 0.972 }], opacity: 0.78 }),
  row: Object.freeze({ transform: [{ scale: 0.972 }], opacity: 0.74 }),
  card: Object.freeze({ transform: [{ scale: 0.976 }], opacity: 0.78 }),
  control: Object.freeze({ transform: [{ scale: 0.94 }], opacity: 0.76 }),
  icon: Object.freeze({ transform: [{ scale: 0.86 }], opacity: 0.62 }),
});

const REDUCED_ACTIVE_STYLES: Readonly<Record<MobilePressPreset, ViewStyle>> = Object.freeze({
  header: Object.freeze({ opacity: 0.72 }),
  row: Object.freeze({ opacity: 0.7 }),
  card: Object.freeze({ opacity: 0.72 }),
  control: Object.freeze({ opacity: 0.7 }),
  icon: Object.freeze({ opacity: 0.6 }),
});

/**
 * Compositor-only native spring transition (`transform` + `opacity`) for mobile touch targets.
 * Runs entirely on the native UI thread with zero JS signals, zero layout passes, and pre-frozen styles.
 */
export function mobilePressTransition(preset: MobilePressPreset = 'row'): ViewStyle {
  return reduceMotion() ? REDUCED_TRANSITION : SPRING_TRANSITIONS[preset];
}

/**
 * Native UI-thread elastic press state replacing flat rectangular hover/background flashes.
 * Preserves relative dimming when a resting element already has `baseOpacity < 1`.
 */
export function mobilePressActiveStyle(preset: MobilePressPreset = 'row', baseOpacity?: number): ViewStyle {
  const base = reduceMotion() ? REDUCED_ACTIVE_STYLES[preset] : SPRING_ACTIVE_STYLES[preset];
  if (baseOpacity === undefined || baseOpacity >= 1) return base;
  const activeOpacity = typeof base.opacity === 'number'
    ? Math.max(0.25, Number((baseOpacity * base.opacity).toFixed(3)))
    : baseOpacity;
  return { ...base, opacity: activeOpacity };
}
