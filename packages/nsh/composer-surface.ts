import { colorScheme, nativeComponent, token, type ViewStyle } from 'nsh';
import { androidFlatSurface, androidFloatingSurface, vivoGlass } from './glass-surface';

export const NativeSessionGlass = nativeComponent<Record<never, never>, { ready: Record<never, never> }>('yuri.session.composer.glass', { props: [], events: ['ready'] });

/** One native material owner; transparent editor/list children must not paint over Liquid Glass. */
export const nativeComposerSurface: ViewStyle = { glassEffect: 'regular', borderRadius: 24, backgroundColor: 'transparent', backdropFilter: 'blur(20px)' };
export const nativeAutocompleteSurface: ViewStyle = { glassEffect: 'regular', borderRadius: 16, backgroundColor: 'transparent', backdropFilter: 'blur(20px)' };

/** The base paint remains legible while a lens mounts and on devices without GPU effects. */
export function androidChatComposerSurface(): ViewStyle {
  const background = token('background'), dark = colorScheme() === 'dark';
  if (vivoGlass()) {
    return {
      ...androidFloatingSurface(`color-mix(in srgb, ${token('card')} 88%, transparent)`),
      borderRadius: nativeComposerSurface.borderRadius,
    };
  }
  return { borderRadius: nativeComposerSurface.borderRadius, ...androidFlatSurface(dark ? `color-mix(in srgb, ${background}, ${token('foreground')} 8%)` : background), ...(dark ? { borderColor: 'transparent' } : {}) };
}
