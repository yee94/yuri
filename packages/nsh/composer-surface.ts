import { colorScheme, nativeComponent, platform, reduceMotion, token, type ViewStyle } from 'nsh';
import { androidFlatSurface, androidFloatingSurface, androidGlass } from './glass-surface';

export const NativeSessionGlass = nativeComponent<Record<never, never>, { ready: Record<never, never> }>('yuri.session.composer.glass', { props: [], events: ['ready'] });

/** One native material owner; transparent editor/list children must not paint over Liquid Glass. */
export const nativeComposerSurface: ViewStyle = { glassEffect: 'regular', borderRadius: 24, backgroundColor: 'transparent', backdropFilter: 'blur(20px)' };
export const nativeAutocompleteSurface: ViewStyle = { glassEffect: 'regular', borderRadius: 16, backgroundColor: 'transparent', backdropFilter: 'blur(20px)' };

/** A separate native plate owns both the material and its opaque Android fallback. */
export function androidChatComposerSurface(separatePlate = false): ViewStyle {
  const background = token('background'), dark = colorScheme() === 'dark';
  if (androidGlass()) {
    return {
      ...(separatePlate ? { backgroundColor: 'transparent' } : androidFloatingSurface()),
      borderRadius: nativeComposerSurface.borderRadius,
    };
  }
  return { borderRadius: nativeComposerSurface.borderRadius, ...androidFlatSurface(dark ? `color-mix(in srgb, ${background}, ${token('foreground')} 8%)` : background), ...(dark ? { borderColor: 'transparent' } : {}) };
}

/** Tactile spring swell and surface illumination for the collapsed mobile composer pill on press. */
export function compactComposerPressStyle(pressed: boolean, options: { shellMode?: boolean } = {}): ViewStyle {
  const dark = colorScheme() === 'dark', shell = options.shellMode === true, reduced = reduceMotion();
  const motion: ViewStyle = reduced
    ? {}
    : {
        transform: pressed ? [{ scaleX: 1.028 }, { scaleY: 1.055 }] : [{ scaleX: 1 }, { scaleY: 1 }],
        transitionProperty: 'transform',
        transitionTimingFunction: pressed ? 'spring(460, 24)' : 'spring(360, 22)',
      };
  if (!pressed) return motion;
  const bg = token('background'), fg = token('foreground');
  return platform.os === 'android'
    ? {
        ...motion,
        backgroundColor: shell
          ? (dark ? `color-mix(in srgb, ${bg}, #F59E0B 14%)` : `color-mix(in srgb, ${bg}, #F59E0B 8%)`)
          : `color-mix(in srgb, ${bg}, ${fg} ${dark ? '14%' : '5%'})`,
        borderColor: shell
          ? (dark ? 'rgba(251, 191, 36, 0.62)' : 'rgba(217, 119, 6, 0.50)')
          : (dark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(15, 23, 42, 0.20)'),
      }
    : {
        ...motion,
        glassTintColor: shell
          ? (dark ? 'rgba(245, 158, 11, 0.24)' : 'rgba(245, 158, 11, 0.18)')
          : (dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(255, 255, 255, 0.48)'),
        boxShadow: shell
          ? (dark
              ? '0 0 18px rgba(245, 158, 11, 0.34), inset 0 1px 0 rgba(251, 191, 36, 0.45)'
              : '0 4px 16px rgba(217, 119, 6, 0.20), inset 0 1px 0 rgba(255, 255, 255, 0.85)')
          : (dark
              ? '0 0 20px rgba(255, 255, 255, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.36)'
              : '0 4px 18px rgba(15, 23, 42, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.94)'),
      };
}

/** Touch-tracking radial specular highlight layer rendered inside the collapsed mobile composer pill. */
export function compactComposerPressGlowStyle(pressed: boolean, xPercent: number, options: { shellMode?: boolean; radius?: number } = {}): ViewStyle {
  const dark = colorScheme() === 'dark', shell = options.shellMode === true, reduced = reduceMotion();
  const radius = options.radius ?? Number(nativeComposerSurface.borderRadius ?? 24);
  const x = Math.round(Math.max(14, Math.min(86, xPercent)));
  const backgroundImage = shell
    ? (dark
        ? `radial-gradient(ellipse 68% 165% at ${x}% 36%, rgba(251, 191, 36, 0.30) 0%, rgba(245, 158, 11, 0.11) 48%, transparent 82%), linear-gradient(180deg, rgba(253, 224, 71, 0.16) 0%, transparent 48%)`
        : `radial-gradient(ellipse 68% 165% at ${x}% 36%, rgba(245, 158, 11, 0.22) 0%, rgba(245, 158, 11, 0.08) 50%, transparent 82%), linear-gradient(180deg, rgba(255, 255, 255, 0.72) 0%, transparent 50%)`)
    : (dark
        ? `radial-gradient(ellipse 68% 165% at ${x}% 36%, rgba(255, 255, 255, 0.25) 0%, rgba(255, 255, 255, 0.09) 48%, transparent 82%), linear-gradient(180deg, rgba(255, 255, 255, 0.16) 0%, transparent 48%)`
        : `radial-gradient(ellipse 68% 165% at ${x}% 36%, rgba(255, 255, 255, 0.78) 0%, rgba(255, 255, 255, 0.28) 48%, transparent 82%), linear-gradient(180deg, rgba(255, 255, 255, 0.84) 0%, transparent 50%)`);
  return {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    borderRadius: radius,
    overflow: 'hidden',
    pointerEvents: 'none',
    backgroundImage,
    opacity: pressed ? 1 : 0,
    ...(reduced ? {} : { transform: [{ scale: pressed ? 1 : 0.90 }] }),
    transitionProperty: reduced ? 'opacity' : 'opacity, transform',
    transitionDuration: pressed ? 110 : 220,
    transitionTimingFunction: 'ease-out',
  };
}
