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

/** Opaque Android fallback for floating controls. */
export function androidFloatingSurface(fill?: string): ViewStyle {
  if (platform.os !== 'android') return {};
  return {
    backgroundColor: fill ?? token('card'),
    borderWidth: 0.5,
    borderColor: `color-mix(in srgb, ${token('border')} 50%, transparent)`,
    glassEffect: 'none',
    backdropFilter: 'none',
  };
}

export function androidMenuSurface(): ViewStyle {
  if (platform.os !== 'android') return {};
  const dark = colorScheme() === 'dark';
  const card = token('card');
  const foreground = token('foreground');
  const fill = dark
    ? `color-mix(in srgb, ${card} 94%, ${foreground})`
    : `color-mix(in srgb, ${card} 36%, ${token('background')})`;
  return {
    ...androidFloatingSurface(fill),
    borderColor: `color-mix(in srgb, ${foreground} ${dark ? 16 : 10}%, transparent)`,
    boxShadow: [{ x: 0, y: 3, blur: 10, spread: -2, color: dark ? 'rgb(0 0 0 / 0.28)' : `color-mix(in srgb, ${foreground} 11%, transparent)` }],
  };
}

export function androidPickerSurface(fill?: string, scrolling = false): ViewStyle {
  if (platform.os !== 'android') return {};
  const surface = androidFloatingSurface(fill);
  if (!(Number.parseInt(platform.version, 10) >= 31)) return surface;
  return {
    ...surface,
    backgroundColor: `color-mix(in srgb, ${surface.backgroundColor} ${scrolling ? 88 : 55}%, transparent)`,
    backdropFilter: scrolling ? 'none' : 'blur(20px)',
  };
}
