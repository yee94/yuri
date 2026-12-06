import { colorScheme, lifecycle, reduceMotion, token, View } from 'nsh';
import { Icon } from './Icon';
import { nativeAppearance } from './appearance';

/** Native counterpart of the WebView's VoiceActivityIcon. */
export function NativeVoiceActivityIcon(props: { kind: 'mic' | 'speaker'; active: boolean; visible?: boolean; size: number; color?: string }) {
  const inactiveIcon = () => props.kind === 'mic' ? 'mic' : 'volume-up';
  const activeIcon = () => props.kind === 'mic' ? 'mic-fill' : 'volume-up-fill';
  const foreground = () => nativeAppearance.current()?.webTheme?.[colorScheme()].colors.primary.foreground ?? token('primary-foreground');
  return <View accessible={false} accessibilityElementsHidden class="relative items-center justify-center" style={{ width: props.size, height: props.size, overflow: 'visible', pointerEvents: 'none' }}>
    <If when={props.active} else={<Icon name={inactiveIcon()} size={props.size} color={props.color} />}>
      <VoiceHalo inset={6} opacity={0.15} delay={0} visible={props.visible} />
      <VoiceHalo inset={4} opacity={0.25} delay={300} visible={props.visible} />
      <View class="absolute rounded-full" style={{ top: -2, bottom: -2, left: -2, right: -2, backgroundColor: token('voice-active-fill') }} />
      <Icon name={activeIcon()} size={props.size - 4} color={foreground()} />
    </If>
  </View>;
}

function VoiceHalo(props: { inset: number; opacity: number; delay: number; visible?: boolean }) {
  return <View class="absolute" style={{
    top: -props.inset, bottom: -props.inset, left: -props.inset, right: -props.inset,
    animationName: props.visible !== false && lifecycle() === 'active' && !reduceMotion() ? 'pulse' : 'none',
    animationDuration: 2400, animationDelay: props.delay, animationTimingFunction: 'ease-in-out', animationIterationCount: 'infinite',
  }}><View class="absolute inset-0 rounded-full" style={{ backgroundColor: token('voice-active-fill'), opacity: props.opacity }} /></View>;
}
