import { host, nativeComponent, platform, Text, View } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { Button } from 'nsh/base';
import { desktopGlassPillStyle } from './desktop-theme';
import { androidFlatSurface, androidFloatingSurface, androidGlass } from './glass-surface';
import { Icon } from './Icon';
import type { IconName } from '../ui/src/components/icon/icons';

const SystemButton = nativeComponent<{
  title: string; symbol?: string; prominent: boolean; busy: boolean; disabled: boolean; dark: boolean; tint?: string; content?: string; identifier: string;
}, { press: Record<never, never> }>('yuri.glass.button', {
  props: ['title', 'symbol', 'prominent', 'busy', 'disabled', 'dark', 'tint', 'content', 'identifier'], events: ['press'],
});

const SystemSegments = nativeComponent<{
  items: { id: string; label: string; text: string; symbol?: string }[]; selected: string; dark: boolean; label: string; identifier: string;
}, { change: { id: string } }>('yuri.glass.segments', {
  props: ['items', 'selected', 'dark', 'label', 'identifier'], events: ['change'],
});

const registered = () => platform.os === 'ios' && host.params.nativeGlassControls === true;

/** The system's glass capsule button where the host registers it, otherwise a solid capsule with the same roles. */
export function GlassButton(props: {
  testID: string; label: string; icon?: IconName; symbol?: string; prominent?: boolean; busy?: boolean; disabled?: boolean; onPress: () => void;
}) {
  if (registered()) {
    return <SystemButton testID={props.testID} identifier={`${props.testID}-control`} title={props.label} symbol={props.symbol} prominent={!!props.prominent} busy={!!props.busy} disabled={!!props.disabled}
      dark={colorScheme() === 'dark'} tint={token('primary') ?? undefined} content={token('primary-foreground') ?? undefined} onPress={() => props.onPress()} />;
  }
  const desktop = platform?.desktop === true;
  const macDesktop = desktop && platform?.os === 'macos';
  const glass = () => platform.os === 'android' && androidGlass() && !props.prominent;
  const displayIcon = (): IconName | undefined => props.busy ? 'loader-4' : props.icon;
  const capsuleStyle = () => ({
    ...(props.prominent
      ? { backgroundColor: token('primary'), ...(macDesktop ? { borderCurve: 'continuous' as const } : {}) }
      : macDesktop
        ? desktopGlassPillStyle(999)
        : glass() ? {} : { backgroundColor: token('secondary'), ...androidFlatSurface() }),
    ...(props.busy ? { opacity: 0.72 } : {}),
  });
  return <Button testID={props.testID} class={desktop ? 'h-8 justify-center hover:opacity-85 active:opacity-75 disabled:opacity-40' : 'h-11 justify-center active:opacity-80 disabled:opacity-40'} style={glass() ? { ...androidFloatingSurface(), borderRadius: 999 } : undefined} disabled={props.disabled} onPress={() => { if (!props.busy) props.onPress(); }}>
    <View class={desktop ? 'h-7 px-3 rounded-full flex-row items-center gap-1' : 'h-9 px-3.5 rounded-full flex-row items-center gap-1'} style={capsuleStyle()}>
      <If when={displayIcon()}>{icon => <Icon name={icon()} size={desktop ? 13 : 14} color={String(token(props.prominent ? 'primary-foreground' : 'foreground'))} />}</If>
      <Text class={desktop ? (props.prominent ? 'text-xs font-semibold text-primary-foreground' : 'text-xs font-semibold text-foreground') : (props.prominent ? 'text-sm font-semibold text-primary-foreground' : 'text-sm font-semibold text-foreground')} style={{ numberOfLines: 1 }}>{props.label}</Text>
    </View>
  </Button>;
}

export type GlassStep = { id: string; label: string; text: string; done?: boolean; icon?: IconName; symbol?: string };

/** Numbered steps on the system segmented control; a finished step shows a check mark. */
export function GlassSteps(props: { testID: string; label: string; steps: GlassStep[]; selected: string; onChange: (id: string) => void }) {
  if (registered()) {
    // Dragging the glass thumb sideways must not start the page's swipe gesture.
    return <View class="shrink" onTouchStart={event => event.stopPropagation()}>
      <SystemSegments testID={props.testID} identifier={`${props.testID}-control`} label={props.label} selected={props.selected} dark={colorScheme() === 'dark'}
        items={props.steps.map(step => ({ id: step.id, label: step.label, text: step.text, symbol: step.done ? 'checkmark' : step.symbol }))}
        onChange={event => props.onChange(event.id)} />
    </View>;
  }
  return <View testID={props.testID} role="tablist" accessibilityLabel={props.label} class="shrink flex-row p-0.5 rounded-full bg-secondary"
    style={platform.os === 'android' ? androidGlass() ? androidFloatingSurface() : { borderWidth: 0.5, borderColor: `color-mix(in srgb, ${token('border')} 55%, transparent)` } : undefined}>
    <Each of={props.steps} key={step => step.id}>{step => {
      const selected = () => props.selected === step().id;
      const icon = () => step().done ? 'check' as const : step().icon;
      return <Button testID={`${props.testID}-${step().id}`} role="tab" selected={selected()} accessibilityLabel={step().label} hitSlop={{ top: 6, bottom: 6 }}
        class={`w-9 h-7 rounded-full items-center justify-center ${selected() ? 'bg-background' : 'active:bg-accent'}`}
        style={selected() && platform.os === 'android' ? androidFlatSurface(token('card')) : undefined}
        onPress={() => props.onChange(step().id)}>
        <If when={icon()} else={<Text class={selected() ? 'text-sm font-semibold text-foreground' : 'text-sm font-medium text-muted-foreground'}>{step().text}</Text>}>
          {name => <Icon name={name()} size={14} color={String(token(selected() ? 'foreground' : 'muted-foreground'))} />}
        </If>
      </Button>;
    }}</Each>
  </View>;
}
