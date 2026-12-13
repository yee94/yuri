import { colorScheme, nativeComponent, token, type ViewStyle } from 'nsh';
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
