import { colorScheme, effect, host, lifecycle, nativeComponent, platform, reduceMotion, signal } from 'nsh';
import { androidGlass } from './glass-surface';

const NativeFusion = nativeComponent<{ dark: boolean; joined: boolean; titleWidth: number }, { unavailable: object }>(
  'yuri.vivo.fusion', { props: ['dark', 'joined', 'titleWidth'], events: ['unavailable'] },
);

/** A rejected shape only retires this row. Its controls resume their independent native materials. */
export function createVivoFusion() {
  const rejected = signal(false);
  const enabled = () => platform.os === 'android' && androidGlass() && host.params.vivoFusion === true && !reduceMotion() && !rejected();
  const held = signal(false);
  const release = () => held.set(false);
  effect(() => { if (!enabled() || lifecycle() !== 'active') release(); });
  return { enabled, held, reject: () => rejected.set(true), touch: {
    onTouchStartCapture: () => held.set(true), onTouchEndCapture: release, onTouchCancelCapture: release,
  } };
}

export function VivoFusionPlate(props: { fusion: ReturnType<typeof createVivoFusion>; titleWidth?: number }) {
  return <If when={props.fusion.enabled()}>
    <NativeFusion class="absolute inset-0" accessible={false} accessibilityElementsHidden style={{ pointerEvents: 'none' }}
      dark={colorScheme() === 'dark'} joined={props.fusion.held()} titleWidth={props.titleWidth ?? 0} onUnavailable={props.fusion.reject} />
  </If>;
}
