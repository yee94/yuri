import { colorScheme, effect, host, lifecycle, nativeComponent, platform, reduceMotion, signal, token } from 'nsh';
import { androidGlass } from '../glass-surface';

const NativeFusion = nativeComponent<{ dark: boolean; tint: string; joined: boolean; titleWidth: number }, { unavailable: object }>(
  'yuri.vivo.fusion', { props: ['dark', 'tint', 'joined', 'titleWidth'], events: ['unavailable'] },
);

/** A rejected shape only retires this row. Its controls resume their independent native materials. */
export function createGlassFusion() {
  const rejected = signal(false);
  const enabled = () => platform.os === 'android' && androidGlass() && host.params.glassFusion === true && !reduceMotion() && !rejected();
  const held = signal(false);
  const release = () => held.set(false);
  effect(() => { if (!enabled() || lifecycle() !== 'active') release(); });
  return { enabled, held, reject: () => rejected.set(true), touch: {
    onTouchStartCapture: () => held.set(true), onTouchEndCapture: release, onTouchCancelCapture: release,
  } };
}

export function GlassFusionPlate(props: { fusion: ReturnType<typeof createGlassFusion>; titleWidth?: number }) {
  return <If when={props.fusion.enabled()}>
    <NativeFusion class="absolute inset-0" accessible={false} accessibilityElementsHidden style={{ pointerEvents: 'none' }}
      dark={colorScheme() === 'dark'} tint={String(token('card'))} joined={props.fusion.held()} titleWidth={props.titleWidth ?? 0} onUnavailable={props.fusion.reject} />
  </If>;
}
