import { cleanup, computed, effect, keymap, List, platform, safeArea, signal, Text, token, untracked, View, windowSize, type ListRef } from 'nsh';
import { Button, Popover, Select, type OpenChangeReason, type SelectProps } from 'nsh/base';
import { NativeSheetSearch } from './sheet-search';
import { NativeSheet } from './native-sheet';
import { Icon } from './Icon';
import { t } from './i18n';
import { createSelectKeyboard } from './select-keyboard';
import { nativeDensity } from './appearance';
import { nativeSheetSpacing } from './native-density';
import { androidFloatingSurface } from './glass-surface';
import {
  desktopGlassActiveFill,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassPopoverStyle,
  stripDesktopSurfaceClasses,
} from './desktop-theme';

export type NativeSelectProps = SelectProps & {
  searchResults?: (query: string, items: NonNullable<SelectProps['items']>) => { items: NonNullable<SelectProps['items']>; notice?: SelectProps['empty'] };
  listHeader?: SelectProps['empty'];
};

/** Mobile choices use the shared sheet; desktop choices stay anchored as native Select / Popover dropdowns. */
export function NativeSelect(props: NativeSelectProps) {
  const android = platform.os === 'android';
  const desktop = platform.desktop;

  const desktopPopupStyle = () => ({
    ...desktopGlassPopoverStyle(14),
    minWidth: 210,
    maxWidth: 340,
    maxHeight: 420,
    padding: 5,
    transitionProperty: 'opacity, transform' as const,
    transitionDuration: '140ms' as const,
    transitionTimingFunction: 'ease-out' as const,
  });
  const desktopPopupTransition = { opacity: 0, transform: [{ scale: 0.96 }, { translateY: -4 }] };

  if (!android && platform.os !== 'ios' && !props.searchResults && !props.listHeader) {
    return (
      <Select
        {...props}
        cover={desktop ? false : props.cover}
        offset={props.offset ?? (desktop ? 4 : undefined)}
        margin={props.margin ?? (desktop ? 8 : undefined)}
        align={props.align ?? (desktop ? 'end' : undefined)}
        popupClass={desktop ? stripDesktopSurfaceClasses(props.popupClass) : props.popupClass}
        popupStyle={[
          desktop ? desktopPopupStyle() : undefined,
          ...nativeSheetSpacing(props.popupClass, nativeDensity()),
          props.popupStyle,
          desktop ? desktopGlassPopoverStyle(14) : undefined,
        ]}
        listClass={desktop ? stripDesktopSurfaceClasses(props.listClass) : props.listClass}
        listStyle={[desktop ? { backgroundColor: 'transparent' } : undefined, props.listStyle]}
        popupStartingStyle={desktop ? desktopPopupTransition : props.popupStartingStyle}
        popupEndingStyle={desktop ? desktopPopupTransition : props.popupEndingStyle}
        searchClass={
          props.searchClass ??
          (desktop
            ? 'h-8 px-2.5 mb-1 rounded-lg text-sm text-foreground placeholder:text-muted-foreground'
            : undefined)
        }
        searchStyle={[
          desktop ? { borderWidth: 0, borderRadius: 8, backgroundColor: desktopGlassInsetFill() } : undefined,
          props.searchStyle,
        ]}
        groupClass={props.groupClass ?? (desktop ? 'px-2 py-1 text-xs font-medium text-muted-foreground' : undefined)}
        groupStyle={[...nativeSheetSpacing(props.groupClass, nativeDensity()), props.groupStyle]}
        itemClass={
          props.itemClass ??
          (desktop
            ? 'min-h-8 px-2.5 py-1.5 rounded-lg text-sm text-foreground flex-row items-center hover:bg-accent selected:bg-accent disabled:opacity-40'
            : undefined)
        }
        itemStyle={[...nativeSheetSpacing(props.itemClass, nativeDensity()), props.itemStyle]}
      />
    );
  }
  const localOpen = signal(props.defaultOpen ?? false), localValue = signal(props.defaultValue ?? null), ready = signal(false), focused = signal(false);
  const value = () => props.value === undefined ? localValue() : props.value;
  const opened = () => props.open ?? localOpen();
  const requested = () => opened() && !props.disabled;
  const androidHeight = () => {
    const density = nativeDensity().select;
    const rows = Math.max(1, props.items?.length ?? 0);
    const groups = new Set(props.items?.flatMap(item => item.group ? [item.group] : [])).size;
    const chrome = 90 + (props.searchable ? 56 : 0);
    return Math.min(windowSize().height * .72, chrome + rows * density.item.minHeight + groups * 32 + safeArea().bottom);
  };
  function changeOpen(open: boolean, reason: OpenChangeReason) { localOpen.set(open); props.onOpenChange?.({ open, reason }); }
  function select(next: string | null) {
    if (props.disabled || (next !== null && !props.items?.some(item => item.value === next && !item.disabled))) return;
    if (value() !== next) { localValue.set(next); props.onChange?.({ value: next }); }
    changeOpen(false, 'select');
  }
  const triggerKeyboard = createSelectKeyboard({ items: () => props.items ?? [], selected: value, focus: () => {}, choose: select });
  effect(() => {
    if (focused() && !opened() && !props.disabled) {
      const bindings = Object.fromEntries([...'abcdefghijklmnopqrstuvwxyz0123456789'].map(letter => [letter, () => { triggerKeyboard.type(letter); triggerKeyboard.choose(); }]));
      const unbind = keymap.bind(bindings, { when: 'notEditing', repeat: true }); cleanup(unbind);
    }
  });
  if (desktop) {
    return (
      <View class={props.class} style={props.style}>
        <Popover
          open={requested()}
          placement={props.placement ?? 'bottom'}
          align={props.align ?? 'start'}
          offset={props.offset ?? 4}
          margin={props.margin ?? 8}
          closeOnEscape
          closeOnPressOutside
          onOpen={() => { ready.set(true); props.onOpen?.(); }}
          onClose={() => { ready.set(false); props.onClose?.(); }}
          onCancel={props.onCancel}
          onOpenChange={event => changeOpen(event.open, event.reason)}
          popupStyle={[
            {
              ...desktopPopupStyle(),
              width: 300,
              maxWidth: 360,
              height: 320,
              maxHeight: 360,
              padding: 0,
              overflow: 'hidden',
            },
            props.popupStyle,
            desktopGlassPopoverStyle(14),
          ]}
          popupStartingStyle={desktopPopupTransition}
          popupEndingStyle={desktopPopupTransition}
          trigger={
            <View
              testID={props.testID}
              role="combobox"
              disabled={props.disabled}
              accessibilityLabel={props.accessibilityLabel ?? undefined}
              accessibilityDescribedBy={props.accessibilityDescribedBy ?? undefined}
              accessibilityState={{ expanded: requested(), disabled: props.disabled }}
              focusStyle={props.focusStyle}
              hoverStyle={props.hoverStyle}
              onFocus={() => focused.set(true)}
              onBlur={() => focused.set(false)}
            >
              {props.trigger}
            </View>
          }
        >
          <NativeSelectContent props={props} value={value} presented={() => requested() || ready()} active={() => requested() && ready()} select={select} />
        </Popover>
        <If when={props.cleanable && value() != null}>
          <Button
            disabled={props.disabled}
            class={props.clearButtonClass ?? undefined}
            style={props.clearButtonStyle}
            accessibilityLabel={props.clearButtonAccessibilityLabel ?? t('mobile.sessions.clearSearchAria')}
            onPress={() => select(null)}
          >
            {props.clearButton ?? <Icon name="close" size={14} />}
          </Button>
        </If>
      </View>
    );
  }
  return <View class={props.class} style={props.style}>
    <View testID={props.testID} role="combobox" disabled={props.disabled} accessibilityLabel={props.accessibilityLabel ?? undefined}
      accessibilityDescribedBy={props.accessibilityDescribedBy ?? undefined} accessibilityState={{ expanded: requested(), disabled: props.disabled }} focusStyle={props.focusStyle} hoverStyle={props.hoverStyle}
      onFocus={() => focused.set(true)} onBlur={() => focused.set(false)}
      onPress={() => { if (!props.disabled) changeOpen(!opened(), 'triggerPress'); }}>
      {props.trigger}
    </View>
    <If when={props.cleanable && value() != null}><Button disabled={props.disabled} class={props.clearButtonClass ?? undefined} style={props.clearButtonStyle}
      accessibilityLabel={props.clearButtonAccessibilityLabel ?? t('mobile.sessions.clearSearchAria')} onPress={() => select(null)}>{props.clearButton ?? <Icon name="close" size={16} />}</Button></If>
    <NativeSheet open={requested()} accessibilityLabel={props.accessibilityLabel} closeOnSwipe onOpen={() => { ready.set(true); props.onOpen?.(); }} onClose={() => { ready.set(false); props.onClose?.(); }} onCancel={props.onCancel}
      onOpenChange={event => changeOpen(event.open, event.reason)} popupClass={props.popupClass ?? 'bg-background'}
      popupStyle={[android ? { ...androidFloatingSurface(token('background')), height: androidHeight() } : undefined, props.popupStyle, { paddingBottom: 0 }]}
      backdropClass={props.backdropClass} backdropStyle={props.backdropStyle}>
      <NativeSelectContent props={props} value={value} presented={() => requested() || ready()} active={() => requested() && ready()} select={select} />
    </NativeSheet>
  </View>;
}

function NativeSelectContent(options: { props: NativeSelectProps; value: () => string | null | undefined; presented: () => boolean; active: () => boolean; select: (value: string) => void }) {
  const props = options.props, localSearch = signal(props.defaultQuery ?? ''), highlighted = signal<string | null>(null), composing = signal(false);
  const search = () => props.query ?? localSearch();
  const changeSearch = (query: string) => { localSearch.set(query); props.onQueryChange?.({ query }); };
  let list: ListRef | undefined;
  effect(() => { if (!options.presented()) untracked(() => localSearch.set(props.defaultQuery ?? '')); });
  const results = computed(() => {
    if (props.searchResults) return options.presented() ? props.searchResults(search(), props.items ?? []) : { items: [], notice: undefined };
    return { items: props.items ?? [], notice: undefined };
  });
  const entries = computed(() => {
    const term = props.searchResults ? '' : search().trim().toLocaleLowerCase(), groups = new Set<string>();
    return results().items.map((item, index) => ({ ...item, index })).filter(item => !term || item.title.toLocaleLowerCase().includes(term)).map(item => {
      const header = !!item.group && !groups.has(item.group);
      if (item.group) groups.add(item.group);
      return { ...item, disabled: item.disabled === true, header };
    });
  });
  const keyboard = createSelectKeyboard({ items: entries, selected: options.value, choose: next => { if (options.active() && !composing()) options.select(next); },
    focus: (value, index) => { highlighted.set(value); if (index >= 0) list?.scrollToIndex({ index, animated: false, viewPosition: .5 }); },
  });
  let previousQuery: string | undefined;
  effect(() => {
    const query = props.searchResults ? search() : undefined; entries();
    untracked(() => { keyboard.sync(previousQuery !== undefined && query !== previousQuery); previousQuery = query; });
  });
  effect(() => {
    if (!options.active() || composing()) return;
    const navigation = keymap.bind({ up: () => keyboard.move('up'), down: () => keyboard.move('down'), enter: keyboard.choose }, { when: 'always', repeat: true });
    const rest: Record<string, () => void> = { home: () => keyboard.move('home'), end: () => keyboard.move('end'), pageup: () => keyboard.move('pageup'), pagedown: () => keyboard.move('pagedown'), space: keyboard.choose };
    for (const letter of 'abcdefghijklmnopqrstuvwxyz0123456789') rest[letter] = () => keyboard.type(letter);
    const letters = keymap.bind(rest, { when: 'notEditing', repeat: true });
    cleanup(() => { navigation(); letters(); });
  });
  const android = platform.os === 'android';
  const desktop = platform.desktop;
  const bottomInset = () => desktop ? 6 : Math.max(nativeDensity().select.content.padding, safeArea().bottom);
  return <View class={desktop ? 'flex-1 p-1.5 gap-1' : 'flex-1 p-4 gap-3'} style={desktop ? { padding: 6, gap: 4, paddingBottom: 0 } : { ...nativeDensity().select.content, paddingBottom: 0 }}>
    <If when={!desktop && !!props.accessibilityLabel}><Text class="text-base font-semibold text-foreground">{props.accessibilityLabel}</Text></If>
    <If when={props.searchable}><NativeSheetSearch testID={props.searchTestID ?? undefined} value={search()} onChange={event => changeSearch(event.value)} onCompositionChange={event => composing.set(event.composing)} onClear={() => changeSearch('')}
      accessibilityLabel={props.searchAccessibilityLabel ?? props.accessibilityLabel ?? undefined} placeholder={props.searchPlaceholder ?? props.accessibilityLabel ?? undefined}
      class={props.searchClass ?? (desktop ? 'h-8 px-2.5 rounded-lg text-sm text-foreground' : undefined)} style={desktop ? [{ borderWidth: 0, borderRadius: 8, backgroundColor: desktopGlassInsetFill() }, props.searchStyle] : props.searchStyle} /></If>
    {props.listHeader}
    {results().notice}
    <List role="listbox" ref={node => { list = node; }} class={`flex-1 ${desktop ? stripDesktopSurfaceClasses(props.listClass) ?? '' : props.listClass ?? ''}`} style={[android || desktop ? { backgroundColor: 'transparent' } : undefined, props.listStyle, android && entries().length === 0 ? { display: 'none' } : undefined]} contentInset={{ bottom: bottomInset() }} each={entries()} keyExtractor={item => item.value} keyboardDismissMode="interactive">
      {entry => <View>
        <If when={entry().header}><View class={props.groupClass ?? (desktop ? 'px-2 py-1' : 'px-3 py-2')} style={[...(props.groupClass ? nativeSheetSpacing(props.groupClass, nativeDensity()) : [nativeDensity().select.group]), props.groupStyle]}>{props.renderGroup ? props.renderGroup({ title: entry().group! }) : <Text class="text-xs text-muted-foreground">{entry().group}</Text>}</View></If>
        <Button role="option" selected={options.value() === entry().value} disabled={entry().disabled || !options.active()}
          class={props.itemClass ?? (desktop ? 'min-h-8 px-2.5 rounded-lg text-sm flex-row items-center disabled:opacity-40' : 'min-h-12 px-3 rounded-xl flex-row items-center selected:bg-accent disabled:opacity-40')}
          hoverStyle={desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined}
          style={[
            desktop
              ? {
                  minHeight: 32,
                  paddingHorizontal: 10,
                  backgroundColor: options.value() === entry().value ? desktopGlassActiveFill() : 'transparent',
                }
              : (props.itemClass ? props.itemClass.split(/\s+/).includes('min-h-11') ? nativeDensity().select.compactItem : { minHeight: nativeDensity().select.item.minHeight } : nativeDensity().select.item),
            ...(desktop ? [] : nativeSheetSpacing(props.itemClass, nativeDensity())),
            props.itemStyle,
            highlighted() === entry().value ? { backgroundColor: desktop ? desktopGlassHoverFill() : token('accent') } : null,
          ]}
          accessibilityLabel={entry().title} onPress={() => { if (options.active()) options.select(entry().value); }}>
          {props.renderItem ? props.renderItem(entry()) : <View class={desktop ? 'flex-row items-center gap-1.5 flex-1 min-w-0' : 'flex-row items-center gap-2'} style={nativeDensity().select.label}><Text class={desktop ? 'text-sm text-foreground flex-1' : 'text-foreground flex-1'} style={desktop ? { numberOfLines: 1, textOverflow: 'ellipsis' } : undefined}>{entry().title}</Text><If when={options.value() === entry().value}><Icon name="check" size={desktop ? 14 : 18} /></If></View>}
        </Button>
      </View>}
    </List>
    <If when={entries().length === 0}><View style={{ paddingBottom: bottomInset() }}>{props.empty ?? <Text class={desktop ? 'text-sm text-muted-foreground px-2 py-1.5' : 'text-muted-foreground'}>{t('commandPalette.empty.noResults')}</Text>}</View></If>
  </View>;
}
