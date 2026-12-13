import { colorScheme, effect, host, lifecycle, nativeComponent, platform, reduceMotion, signal, type GestureResponderEvent } from 'nsh';
import { vivoGlass } from './glass-surface';

const NativeFusion = nativeComponent<{ dark: boolean; pressX: number; titleWidth: number }, { unavailable: object }>(
  'yuri.vivo.fusion', { props: ['dark', 'pressX', 'titleWidth'], events: ['unavailable'] },
);

/** A rejected shape only retires this row. Its controls resume their independent native materials. */
export function createVivoFusion() {
  const rejected = signal(false);
  const enabled = () => platform.os === 'android' && vivoGlass() && host.params.vivoFusion === true && !reduceMotion() && !rejected();
  const pressX = signal(-1), held = () => pressX() >= 0;
  const release = () => pressX.set(-1);
  effect(() => { if (!enabled() || lifecycle() !== 'active') release(); });
  return { enabled, held, pressX, reject: () => rejected.set(true), touch: {
    onTouchStartCapture: (e: GestureResponderEvent) => pressX.set(e.touches.length === 1 ? e.pageX : -1), onTouchEndCapture: release, onTouchCancelCapture: release,
  } };
}

export function VivoFusionPlate(props: { fusion: ReturnType<typeof createVivoFusion>; titleWidth?: number }) {
  return <If when={props.fusion.enabled()}>
    <NativeFusion class="absolute inset-0" accessible={false} accessibilityElementsHidden style={{ pointerEvents: 'none' }}
      dark={colorScheme() === 'dark'} pressX={props.fusion.pressX()} titleWidth={props.titleWidth ?? 0} onUnavailable={props.fusion.reject} />
  </If>;
}
