import { lifecycle, platform, View } from 'nsh';
import { vivoGlass, vivoMotion } from '../glass-surface';
import { androidChatComposerSurface } from '../composer-surface';

// A non-interactive sibling keeps the editor, caret and voice controls outside the material.
export function VivoComposerGlass(props: { visible: boolean }) {
  if (platform.os !== 'android') return null;
  return <If when={vivoGlass() && props.visible && lifecycle() === 'active'}>
    <View testID="vivo-composer-lens" accessible={false} accessibilityElementsHidden class="absolute inset-0"
      style={{ ...androidChatComposerSurface(), glassEffect: vivoMotion() ? 'clear interactive' : 'regular', pointerEvents: 'none' }} />
  </If>;
}
