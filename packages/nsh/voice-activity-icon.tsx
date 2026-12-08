import { colorScheme, lifecycle, reduceMotion, token, View } from 'nsh';
import { Icon } from './Icon';
import { nativeAppearance } from './appearance';

const VoiceHalo = (props: { inset: number; opacity: number; delay: number; visible?: boolean; fill?: string }) =>
  <View class="absolute" style={{ top: -props.inset, bottom: -props.inset, left: -props.inset, right: -props.inset, animationName: props.visible !== false && lifecycle() === 'active' && !reduceMotion() ? 'pulse' : 'none', animationDuration: 2400, animationDelay: props.delay, animationTimingFunction: 'ease-in-out', animationIterationCount: 'infinite' }}>
    <View class="absolute inset-0 rounded-full" style={{ backgroundColor: props.fill ?? token('voice-active-fill'), opacity: props.opacity }} />
  </View>;

/** Native counterpart of the WebView's VoiceActivityIcon. */
export function NativeVoiceActivityIcon(props: { kind: 'mic' | 'speaker'; active: boolean; visible?: boolean; size: number; color?: string; strokeWidth?: number; activeFill?: string; activeColor?: string }) {
  const foreground = () => props.activeColor ?? nativeAppearance.current()?.webTheme?.[colorScheme()].colors.primary.foreground ?? token('primary-foreground');
  const fill = () => props.activeFill ?? token('voice-active-fill');
  return <View accessible={false} accessibilityElementsHidden class="relative items-center justify-center" style={{ width: props.size, height: props.size, overflow: 'visible', pointerEvents: 'none' }}>
    <If when={props.active} else={<Icon name={props.kind === 'mic' ? 'mic' : 'volume-up'} size={props.size} strokeWidth={props.strokeWidth} color={props.color} />}>
      <VoiceHalo inset={6} opacity={0.15} delay={0} visible={props.visible} fill={fill()} />
      <VoiceHalo inset={4} opacity={0.25} delay={300} visible={props.visible} fill={fill()} />
      <View class="absolute rounded-full" style={{ top: -2, bottom: -2, left: -2, right: -2, backgroundColor: fill() }} />
      <Icon name={props.kind === 'mic' ? 'mic-fill' : 'volume-up-fill'} size={props.size - 4} color={foreground()} />
    </If>
  </View>;
}
