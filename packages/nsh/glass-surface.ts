import { colorScheme, effect, host, platform, reduceMotion, signal, token, type ViewStyle } from 'nsh';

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

/** Native Android checks the complete OriginOS method set before reducing the fallback fill. */
export function vivoGlassFinish(): ViewStyle {
  return platform.os === 'android' && vivoGlass() ? { glassEffect: 'regular' } : {};
}

export function androidFlatSurface(fill?: string): ViewStyle {
  return platform.os !== 'android' ? {} : {
    backgroundColor: fill ?? token('card'), borderWidth: 0.5,
    borderColor: `color-mix(in srgb, ${token('border')} 50%, transparent)`,
    glassEffect: 'none', backdropFilter: 'none',
  };
}

export function androidFloatingSurface(fill?: string): ViewStyle {
  if (platform.os !== 'android') return {};
  return { ...androidFlatSurface(fill), ...(vivoGlass() ? vivoGlassFinish() : androidRaisedEdge()) };
}

export const vivoMotion = () => platform.os === 'android' && vivoGlass() && host.params?.vivoMotionTrial === true && !reduceMotion();

export function androidMenuSurface(origin?: ViewStyle['transformOrigin'], open = false): ViewStyle {
  if (platform.os !== 'android') return {};
  const card = token('card');
  const fill = colorScheme() === 'dark'
    ? `color-mix(in srgb, ${card} 94%, ${token('foreground')})`
    : `color-mix(in srgb, ${card} 36%, ${token('background')})`;
  const surface = androidFloatingSurface(fill);
  if (!origin || !vivoMotion()) return surface;
  return { ...surface, transformOrigin: origin, transitionProperty: 'opacity, transform', transitionDuration: open ? 210 : 140, transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)' };
}

/** `NSGlassEffectView` arrived in macOS 26; earlier systems ignore `glassEffect` and need a painted fill. */
export const hasMacGlass = () => platform.os === 'macos' && !(Number.parseInt(platform.version, 10) < 26);
