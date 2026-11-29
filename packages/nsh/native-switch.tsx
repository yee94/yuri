import { platform, View } from 'nsh';
import { Switch as BaseSwitch, type SwitchProps } from 'nsh/base';
import { Switch as MobileSwitch } from 'nsh/mobile';

/** Renders UIKit/Material native Switch on mobile platforms and styled base Switch elsewhere. */
export function NativeSwitch(props: SwitchProps) {
  if (platform.os !== 'ios' && platform.os !== 'android') {
    return <BaseSwitch {...props} />;
  }
  const control = (
    <MobileSwitch
      testID={props.testID}
      checked={props.checked}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      onChange={props.onChange}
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
