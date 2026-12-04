import { colorScheme, nativeComponent, platform, token, type ViewStyle } from 'nsh';
import { androidFloatingSurface } from './glass-surface';

export const NativeSessionGlass = nativeComponent<Record<never, never>, { ready: Record<never, never> }>(
  'yuri.session.composer.glass', { props: [], events: ['ready'] },
);

/** One native material owner; transparent editor/list children must not paint over Liquid Glass. */
export const nativeComposerSurface: ViewStyle = { glassEffect: 'regular', borderRadius: 24, backgroundColor: 'transparent', backdropFilter: 'blur(20px)' };
export const nativeAutocompleteSurface: ViewStyle = { glassEffect: 'regular', borderRadius: 16, backgroundColor: 'transparent', backdropFilter: 'blur(20px)' };

export function composerResizeHandleHeight(): number {
  return platform.os === 'ios' ? 32 : 10;
}

/** Matches the opaque material used by the expanded and compact mobile Web composers. */
export function androidChatComposerSurface(): ViewStyle {
  const background = token('background');
  const dark = colorScheme() === 'dark';
  const fill = dark ? `color-mix(in srgb, ${background}, ${token('foreground')} 8%)` : background;
  return { borderRadius: nativeComposerSurface.borderRadius, ...androidFloatingSurface(fill), ...(dark ? { borderColor: 'transparent' } : {}) };
}
