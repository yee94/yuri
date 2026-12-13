import { colorScheme, host, nativeComponent, platform, reduceMotion, signal } from 'nsh';
import { vivoGlass } from './glass-surface';

const NativeFusion = nativeComponent<{ dark: boolean; joined: boolean; titleWidth: number }, { unavailable: object }>(
  'yuri.vivo.fusion', { props: ['dark', 'joined', 'titleWidth'], events: ['unavailable'] },
);

/** A rejected shape only retires this row. Its controls resume their independent native materials. */
export function createVivoFusion() {
  const rejected = signal(false);
  const enabled = () => platform.os === 'android' && vivoGlass() && host.params.vivoFusion === true && !reduceMotion() && !rejected();
  return { enabled, reject: () => rejected.set(true) };
}

export function VivoFusionPlate(props: { fusion: ReturnType<typeof createVivoFusion>; joined: boolean; titleWidth?: number }) {
  return <If when={props.fusion.enabled()}>
    <NativeFusion class="absolute inset-0" accessible={false} accessibilityElementsHidden style={{ pointerEvents: 'none' }}
      dark={colorScheme() === 'dark'} joined={props.joined} titleWidth={props.titleWidth ?? 0} onUnavailable={props.fusion.reject} />
  </If>;
}
