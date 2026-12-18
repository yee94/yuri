import { colorScheme, effect, host, platform, reduceMotion, signal, token, type ViewStyle } from 'nsh';

export const androidGlass = signal(platform.os === 'android' && host?.params?.androidGlass === true);
const scrolling = signal(false);
const navigating = signal(false);

// The ROM can accept a blur request before a sliding page has a usable backdrop.
export const androidHeaderBlur = () => androidGlass() && host.params?.headerBlur === true && !navigating();

// Keep the fusion layer mounted underneath so that it can sample during entry.
export function androidFusionFill(joining = false): ViewStyle {
  // Individual fills would stop at each button edge and leave the native bridges untinted.
  if (joining) return { backgroundColor: 'transparent' };
  const card = token('card');
  return { backgroundColor: navigating() ? card : `color-mix(in srgb, ${card} 60%, transparent)` };
}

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

/** Native Android applies the vendor material before reducing the fallback fill. */
export function androidGlassFinish(): ViewStyle {
  return platform.os === 'android' && androidGlass() ? { glassEffect: 'regular' } : {};
}

// A faint foreground tint alone has the opposite luminance to the surface under it.
// Give the OEM preset selector a resolved, opaque color even when the app overrides system appearance.
export function androidGlassSelectionFill(background = token('background'), foreground = token('foreground'), percent = 10) {
  return `color-mix(in srgb, ${foreground} ${percent}%, ${background})`;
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
  return { ...androidFlatSurface(fill), ...(androidGlass() ? androidGlassFinish() : androidRaisedEdge()) };
}

export const androidGlassMotion = () => platform.os === 'android' && androidGlass() && host.params?.glassMotion === true && !reduceMotion();
export const androidMenuMorph = () => platform.os === 'android' && androidGlass() && host.params?.menuMorph === true && !reduceMotion();

export function androidMenuSurface(origin?: ViewStyle['transformOrigin'], open = false): ViewStyle {
  if (platform.os !== 'android') return {};
  const card = token('card');
  const fill = colorScheme() === 'dark'
    ? `color-mix(in srgb, ${card} 94%, ${token('foreground')})`
    : `color-mix(in srgb, ${card} 36%, ${token('background')})`;
  // `glassTintColor: 'transparent'` signals the native menu glass surface without altering iOS/macOS or fallback fill.
  const surface: ViewStyle = { ...androidFloatingSurface(fill), ...(androidGlass() ? { glassTintColor: 'transparent' } : {}) };
  if (!origin || !androidGlassMotion()) return surface;
  if (androidMenuMorph() && open) return { ...surface, transformOrigin: origin };
  return { ...surface, transformOrigin: origin, transitionProperty: 'opacity, transform', transitionDuration: open ? 210 : 140, transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)' };
}

/** `NSGlassEffectView` arrived in macOS 26; earlier systems ignore `glassEffect` and need a painted fill. */
export const hasMacGlass = () => platform.os === 'macos' && !(Number.parseInt(platform.version, 10) < 26);
