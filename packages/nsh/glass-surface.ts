import { colorScheme, effect, host, platform, signal, token, type ViewStyle } from 'nsh';

const scrolling = signal(false);
const navigating = signal(false);

export function androidMotionInFlight() {
  return platform.os === 'android' && (scrolling() || navigating());
}

export function observeAndroidGlassMotion(topPage: () => object | undefined) {
  if (platform.os !== 'android') return () => {};
  let previous = topPage();
  let settled: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    const current = topPage();
    if (current === previous) return;
    previous = current;
    navigating.set(true);
    clearTimeout(settled);
    // NSH's Android stack slides for 300 ms. Resume idle animations after both pages settle.
    settled = setTimeout(() => navigating.set(false), 340);
  });
  const stop = host.on('appearance.glassScroll', value => scrolling.set(value === true));
  return () => { stop(); clearTimeout(settled); scrolling.set(false); navigating.set(false); };
}

/**
 * What makes an Android floating control read as raised instead of flat: a hairline that stays
 * visible on both themes, a slightly brighter top edge and a short top sheen. Kept deliberately
 * quiet: the edge is a hint of depth, not a second outline. All of it is static paint, so
 * nothing here costs a blur, a layer or a per-frame re-record.
 */
function androidRaisedEdge(): ViewStyle {
  const dark = colorScheme() === 'dark';
  const foreground = token('foreground');
  return {
    borderColor: `color-mix(in srgb, ${foreground} ${dark ? 12 : 10}%, transparent)`,
    // White over a light fill, the theme's own light foreground over a dark one.
    borderTopColor: dark ? `color-mix(in srgb, ${foreground} 20%, transparent)` : 'rgb(255 255 255 / 0.45)',
    backgroundImage: `linear-gradient(to bottom, ${dark ? `color-mix(in srgb, ${foreground} 4%, transparent)` : 'rgb(255 255 255 / 0.3)'}, transparent 24px)`,
  };
}

/** The quiet Android surface: an opaque fill and the theme's own faint hairline, nothing else. */
export function androidFlatSurface(fill?: string): ViewStyle {
  if (platform.os !== 'android') return {};
  return {
    backgroundColor: fill ?? token('card'),
    borderWidth: 0.5,
    borderColor: `color-mix(in srgb, ${token('border')} 50%, transparent)`,
    glassEffect: 'none',
    backdropFilter: 'none',
  };
}

/** Opaque Android fallback for floating controls that should read as raised. */
export function androidFloatingSurface(fill?: string): ViewStyle {
  if (platform.os !== 'android') return {};
  return { ...androidFlatSurface(fill), ...androidRaisedEdge() };
}

export function androidMenuSurface(): ViewStyle {
  if (platform.os !== 'android') return {};
  const dark = colorScheme() === 'dark';
  const card = token('card');
  const foreground = token('foreground');
  const fill = dark
    ? `color-mix(in srgb, ${card} 94%, ${foreground})`
    : `color-mix(in srgb, ${card} 36%, ${token('background')})`;
  return androidFloatingSurface(fill);
}
