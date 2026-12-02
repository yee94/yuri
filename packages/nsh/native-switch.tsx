import { host, nativeComponent, platform, signal, token, View } from 'nsh';
import { Switch as BaseSwitch, type SwitchProps } from 'nsh/base';

const MobileSwitch = nativeComponent<{
  checked?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  tint?: string;
  revision: number;
}, { change: { checked: boolean } }>('yuri.switch', {
  props: ['checked', 'disabled', 'accessibilityLabel', 'tint', 'revision'], events: ['change'],
});

/** Renders the system switch in Yuri's mobile hosts and styled base Switch elsewhere. */
export function NativeSwitch(props: SwitchProps) {
  if ((platform.os !== 'ios' && platform.os !== 'android') || host.params.nativeSwitch !== true) {
    return <BaseSwitch {...props} />;
  }
  const revision = signal(0);
  const control = (
    <MobileSwitch
      testID={props.testID}
      checked={props.checked}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel ?? undefined}
      tint={token('primary') ?? undefined}
      revision={revision()}
      onChange={event => {
        props.onChange?.(event);
        revision.update(value => value + 1);
      }}
      class={!props.children ? props.class : undefined}
      style={!props.children ? props.style : undefined}
      tooltip={props.tooltip}
      onLayout={!props.children ? props.onLayout : undefined}
    />
  );
  if (!props.children) return control;
  const rowClass = (props.class ?? 'min-h-12 flex-row items-center gap-3')
    .replace(/\bflex-row-reverse\b/g, 'flex-row');
  return (
    <View class={rowClass} style={props.style} onLayout={props.onLayout}>
      {props.children}
      {control}
    </View>
  );
}
