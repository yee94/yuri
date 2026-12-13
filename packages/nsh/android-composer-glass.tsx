import { lifecycle, platform, View } from 'nsh';
import { androidGlass, androidGlassMotion } from './glass-surface';
import { androidChatComposerSurface } from './composer-surface';

// A non-interactive sibling keeps the editor, caret and voice controls outside the material.
export function AndroidComposerGlass(props: { visible: boolean }) {
  if (platform.os !== 'android') return null;
  return <If when={androidGlass() && props.visible && lifecycle() === 'active'}>
    <View testID="android-composer-lens" accessible={false} accessibilityElementsHidden class="absolute inset-0"
      style={{ ...androidChatComposerSurface(), glassEffect: androidGlassMotion() ? 'clear interactive' : 'regular', pointerEvents: 'none' }} />
  </If>;
}
