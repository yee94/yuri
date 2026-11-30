import { nativeComponent, type ViewStyle } from 'nsh';

export const NativeSessionGlass = nativeComponent<Record<never, never>, { ready: Record<never, never> }>(
  'yuri.session.composer.glass', { props: [], events: ['ready'] },
);

/** One native material owner; transparent editor/list children must not paint over Liquid Glass. */
export const nativeComposerSurface: ViewStyle = { glassEffect: 'regular', borderRadius: 24, backgroundColor: 'transparent', backdropFilter: 'blur(20px)' };
export const nativeAutocompleteSurface: ViewStyle = { glassEffect: 'regular', borderRadius: 16, backgroundColor: 'transparent', backdropFilter: 'blur(20px)' };

// Android's live blur re-records the underlying view tree on every pre-draw,
// including for compact chrome that's transparent during a session push.
export const androidChatComposerSurface: ViewStyle = { ...nativeComposerSurface, glassEffect: 'none', backdropFilter: 'none' };
