import { colorScheme, effect, host, lifecycle, nativeComponent, platform, reduceMotion, signal } from 'nsh';
import { androidFusionFill, androidGlass } from '../glass-surface';

const NativeFusion = nativeComponent<{ dark: boolean; joined: boolean; titleWidth: number }, { unavailable: object; separated: object }>(
  'yuri.vivo.fusion', { props: ['dark', 'joined', 'titleWidth'], events: ['unavailable', 'separated'] },
);

/** A rejected shape only retires this row. Its controls resume their independent native materials. */
export function createGlassFusion() {
  const rejected = signal(false);
  const available = () => platform.os === 'android' && androidGlass() && host.params.glassFusion === true && !reduceMotion() && !rejected();
  const held = signal(false);
  const joining = signal(false);
  const enabled = () => available() && (colorScheme() !== 'dark' || joining());
  const fill = () => enabled() ? androidFusionFill(joining()) : undefined;
  const release = () => held.set(false);
  const separated = () => { if (!held()) joining.set(false); };
  effect(() => { if (!available() || lifecycle() !== 'active') { release(); separated(); } });
  return { available, enabled, fill, held, separated, reject: () => rejected.set(true), touch: {
    onTouchStartCapture: () => { held.set(true); joining.set(true); }, onTouchEndCapture: release, onTouchCancelCapture: release,
  } };
}

export function GlassFusionPlate(props: { fusion: ReturnType<typeof createGlassFusion>; titleWidth?: number }) {
  return <If when={props.fusion.enabled()}>
    <NativeFusion class="absolute inset-0" accessible={false} accessibilityElementsHidden style={{ pointerEvents: 'none' }}
      dark={colorScheme() === 'dark'} joined={props.fusion.held()} titleWidth={props.titleWidth ?? 0} onUnavailable={props.fusion.reject} onSeparated={props.fusion.separated} />
  </If>;
}
