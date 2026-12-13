import { nativeComponent } from 'nsh';

export const NativeChatHeaderCollapse = nativeComponent<{ progress: number; duration: number; active: boolean }, Record<string, never>>(
  'yuri.chat.headerCollapse', { props: ['progress', 'duration', 'active'] },
);

export const NativeChatBackButton = nativeComponent<{ label: string; duration: number; progress: number; identifier?: string; standalone?: boolean; disabled?: boolean; topInset?: number }, { press: Record<string, never> }>(
  'yuri.chat.backButton', { props: ['label', 'duration', 'progress', 'identifier', 'standalone', 'disabled', 'topInset'], events: ['press'] },
);

/** Bind the transparent UIKit bar to the transcript even when the list mounts after the page. */
export const NativeChatHeaderEdge = nativeComponent<{
  scrollReady?: boolean; fade?: boolean; title?: string; titleColor?: string; subtitle?: string; subtitleColor?: string;
  titleHint?: string; titleEnabled?: boolean; titleWidth?: number;
  contextProgress?: number; contextColor?: string;
}, { press: Record<string, never> }>(
  'yuri.chat.headerEdge', { props: ['scrollReady', 'fade', 'title', 'titleColor', 'subtitle', 'subtitleColor', 'titleHint', 'titleEnabled', 'titleWidth', 'contextProgress', 'contextColor'], events: ['press'] },
);
