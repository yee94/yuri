import { Scroll, signal, Text, token, View, windowSize } from 'nsh';
import { Button, Popover } from 'nsh/base';
import { Icon } from './Icon';
import { androidGlass, androidGlassMotion, androidMenuMorph, androidMenuSurface } from './glass-surface';
import type { NativeSelectProps } from './native-select';

/** Short, non-searchable Settings choices. Keep the setting itself controlled by its page. */
export function AndroidSettingsMenu(props: NativeSelectProps) {
  const open = signal(false), shown = () => open() && !props.disabled;
  const glassMenu = () => androidGlass(), nativeMorph = () => androidMenuMorph();
  return <Popover class={props.class} open={shown()} placement="bottom" align="end" offset={glassMenu() ? 6 : 4} margin={glassMenu() ? 16 : 8}
    closeOnEscape closeOnPressOutside onOpen={props.onOpen} onClose={props.onClose}
    onOpenChange={e => { open.set(e.open && !props.disabled); props.onOpenChange?.({ ...e, open: shown() }); }}
    popupClass={glassMenu() ? 'rounded-[24px] py-1.5' : 'rounded-2xl p-1'} popupStyle={{ ...androidMenuSurface('top right', shown()), width: Math.min(276, windowSize().width - 32) }}
    popupStartingClass={nativeMorph() ? undefined : androidGlassMotion() ? 'opacity-0 scale-75' : undefined} popupEndingClass={androidGlassMotion() ? 'opacity-0 scale-90' : undefined}
    trigger={<View testID={props.testID} role="combobox" disabled={props.disabled} accessibilityLabel={props.accessibilityLabel ?? undefined}
      accessibilityState={{ expanded: shown(), disabled: props.disabled }} focusStyle={props.focusStyle} hoverStyle={props.hoverStyle}>{props.trigger}</View>}>
    <Scroll role="listbox" style={{ maxHeight: windowSize().height * .46 }} keyboardShouldPersistTaps="always">
      <Each of={props.items ?? []} key={item => item.value}>{(item, idx) => {
        const selected = () => item().value === props.value;
        return <Button role="option" selected={selected()} disabled={item().disabled || !shown()} accessibilityLabel={item().title}
          class={glassMenu()
            ? `min-h-12 flex-row items-center px-4 py-2 gap-2 selected:bg-foreground/10 disabled:opacity-40${idx() === 0 ? '' : ' border-t border-foreground/10'}`
            : 'min-h-11 flex-row items-center rounded-xl px-3 py-2 gap-2 selected:bg-accent active:bg-accent disabled:opacity-40'}
          onPress={() => {
            if (!shown() || item().disabled) return;
            open.set(false);
            props.onOpenChange?.({ open: false, reason: 'select' });
            if (!selected()) props.onChange?.({ value: item().value });
          }}>
          <Text class="flex-1 text-sm text-foreground">{item().title}</Text>
          <If when={selected()}><Icon name="check" size={16} color={token('foreground')} /></If>
        </Button>;
      }}</Each>
    </Scroll>
  </Popover>;
}
