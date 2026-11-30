import { nativeComponent } from 'nsh';

export const NativeChatHeaderCollapse = nativeComponent<{ progress: number; duration: number; active: boolean }, Record<string, never>>(
  'yuri.chat.headerCollapse', { props: ['progress', 'duration', 'active'] },
);

export const NativeChatBackButton = nativeComponent<{ label: string; duration: number; progress: number; identifier?: string; standalone?: boolean; disabled?: boolean }, { press: Record<string, never> }>(
  'yuri.chat.backButton', { props: ['label', 'duration', 'progress', 'identifier', 'standalone', 'disabled'], events: ['press'] },
);

/** Draws the centered title and background fade below the transparent UIKit bar. */
export const NativeChatHeaderEdge = nativeComponent<{ color: string; fade?: boolean; title?: string; titleColor?: string }, Record<string, never>>(
  'yuri.chat.headerEdge', { props: ['color', 'fade', 'title', 'titleColor'] },
);

/** The header buttons' presses, read natively: UIKit's bar platter cancels the touch before NSH's `onPress`. */
export const NativeChatHeaderPress = nativeComponent<Record<never, never>, { press: { id: string } }>('yuri.chat.headerPress', { props: [], events: ['press'] });
