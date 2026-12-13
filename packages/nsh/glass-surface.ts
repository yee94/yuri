import { colorScheme, effect, host, platform, signal, token, type ViewStyle } from 'nsh';

export const vivoGlass = signal(false);
const scrolling = signal(false);
const navigating = signal(false);

export const androidMotionInFlight = () => platform.os === 'android' && (scrolling() || navigating());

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
  const fg = token('foreground');
  if (colorScheme() === 'dark') {
    return {
      borderColor: `color-mix(in srgb, ${fg} 12%, transparent)`,
      borderTopColor: `color-mix(in srgb, ${fg} 20%, transparent)`,
      backgroundImage: `linear-gradient(to bottom, color-mix(in srgb, ${fg} 4%, transparent), transparent 24px)`,
    };
  }
  // A light fill sits on a near-white page, so a white top edge or sheen would erase the outline.
  // The edge stays dark all around and a slightly deeper bottom edge stands in for the Web shadow.
  return { borderColor: `color-mix(in srgb, ${fg} 16%, transparent)`, borderBottomColor: `color-mix(in srgb, ${fg} 24%, transparent)` };
}

/** App-local edge lighting. Keep the surface's own fill, especially for cards and menus. */
export function vivoGlassFinish(raised = true): ViewStyle {
  if (platform.os !== 'android' || !vivoGlass()) return {};
  const dark = colorScheme() === 'dark', ink = token('foreground');
  const light = dark ? ink : token('background');
  const mix = (color: string, percent: number) => `color-mix(in srgb, ${color} ${percent}%, transparent)`;
  return {
    borderWidth: 0.75,
    borderColor: mix(ink, raised ? 20 : 12),
    borderTopColor: mix(ink, dark ? (raised ? 46 : 25) : 13),
    borderBottomColor: mix(ink, dark ? 24 : 27),
    backgroundImage: `linear-gradient(to bottom, ${mix(light, raised ? 21 : 9)}, ${mix(ink, raised ? 8 : 2)} ${raised ? 5 : 12}px, ${mix(ink, raised ? 5 : 1)} 66%, ${mix(light, raised ? 10 : 4)})`,
  };
}

export function androidFlatSurface(fill?: string, raised = false): ViewStyle {
  return platform.os !== 'android' ? {} : {
    backgroundColor: fill ?? token('card'), borderWidth: 0.5,
    borderColor: `color-mix(in srgb, ${token('border')} 50%, transparent)`,
    glassEffect: 'none', backdropFilter: 'none',
    ...vivoGlassFinish(raised),
  };
}

export function androidFloatingSurface(fill?: string): ViewStyle {
  if (platform.os !== 'android') return {};
  return vivoGlass() ? androidFlatSurface(fill, true) : { ...androidFlatSurface(fill), ...androidRaisedEdge() };
}

export function androidMenuSurface(): ViewStyle {
  if (platform.os !== 'android') return {};
  const card = token('card');
  const fill = colorScheme() === 'dark'
    ? `color-mix(in srgb, ${card} 94%, ${token('foreground')})`
    : `color-mix(in srgb, ${card} 36%, ${token('background')})`;
  return androidFloatingSurface(fill);
}

/** `NSGlassEffectView` arrived in macOS 26; earlier systems ignore `glassEffect` and need a painted fill. */
export const hasMacGlass = () => platform.os === 'macos' && !(Number.parseInt(platform.version, 10) < 26);
