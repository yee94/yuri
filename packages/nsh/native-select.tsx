import { cleanup, computed, effect, keymap, List, platform, safeArea, signal, Text, untracked, View, windowSize, type ListRef } from 'nsh';
import { token } from './appearance-colors';
import { Button, Popover, Select, type OpenChangeReason, type SelectProps } from 'nsh/base';
import { NativeSheetSearch } from './sheet-search';
import { NativeSheet } from './native-sheet';
import { Icon } from './Icon';
import { t } from './i18n';
import { createSelectKeyboard } from './select-keyboard';
import { nativeDensity } from './appearance';
import { nativeSheetSpacing } from './native-density';
import { androidFloatingSurface, androidGlass } from './glass-surface';
import { AndroidSettingsMenu } from './android-settings-menu';
import {
  DESKTOP_GLASS_POPOVER_FADE_STYLE,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopGlassActiveFill,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassPopoverStyle,
  stripDesktopSurfaceClasses,
} from './desktop-theme';

export type NativeSelectProps = SelectProps & { searchResults?: (query: string, items: NonNullable<SelectProps['items']>) => { items: NonNullable<SelectProps['items']>; notice?: SelectProps['empty'] }; listHeader?: SelectProps['empty'] };
const typeaheadKeys = [...'abcdefghijklmnopqrstuvwxyz0123456789'];
const selectListViewabilityConfig = { itemVisibleThreshold: 0.99 } as const;
type SelectFocusSource = 'sync' | 'sync-reset' | 'up' | 'down' | 'home' | 'end' | 'pageup' | 'pagedown' | 'type';

/** Mobile choices use the shared sheet; desktop choices stay anchored as native Select / Popover dropdowns. */
export function NativeSelect(props: NativeSelectProps & { settingsMenu?: boolean }) {
  if (platform.os === 'android' && props.settingsMenu) {
    return <If when={androidGlass() && !props.searchable && !props.searchResults && !props.listHeader && !!props.items?.length && props.items.length <= 8 && !props.items.some(i => i.group)}
      else={<StandardSelect {...props} />}><AndroidSettingsMenu {...props} /></If>;
  }
  return StandardSelect(props);
}

function StandardSelect(props: NativeSelectProps) {
  const android = platform.os === 'android';
  const desktop = platform.desktop;

  const desktopPopupStyle = () => ({
    ...desktopGlassPopoverStyle(14),
    minWidth: 210,
    maxWidth: 340,
    maxHeight: 420,
    padding: 5,
    ...DESKTOP_GLASS_POPOVER_TRANSITION,
  });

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
        ]}
        listClass={desktop ? stripDesktopSurfaceClasses(props.listClass) : props.listClass}
        listStyle={[desktop ? { backgroundColor: 'transparent' } : undefined, props.listStyle]}
        popupStartingStyle={desktop ? DESKTOP_GLASS_POPOVER_FADE_STYLE : props.popupStartingStyle}
        popupEndingStyle={desktop ? DESKTOP_GLASS_POPOVER_FADE_STYLE : props.popupEndingStyle}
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
            ? 'group min-h-8 px-2.5 py-1.5 rounded-lg text-sm text-foreground flex-row items-center hover:bg-foreground/8 focus:bg-foreground/8 selected:bg-foreground/15 selected:font-medium disabled:opacity-40'
            : undefined)
        }
        itemStyle={[
          desktop ? { marginBottom: 4 } : undefined,
          ...nativeSheetSpacing(props.itemClass, nativeDensity()),
          props.itemStyle,
        ]}
        renderItem={
          props.renderItem ??
          (desktop
            ? entry => (
                <View class="flex-row items-center gap-2 flex-1 min-w-0 pr-3">
                  <Text
                    class="text-sm text-foreground flex-1 group-selected:font-medium"
                    style={{ numberOfLines: 1, textOverflow: 'ellipsis' }}
                  >
                    {entry.title}
                  </Text>
                  <View class="opacity-0 group-selected:opacity-100 shrink-0">
                    <Icon name="check" size={14} color={token('foreground')} />
                  </View>
                </View>
              )
            : undefined)
        }
      />
    );
  }
  const localOpen = signal(props.defaultOpen ?? false), localValue = signal(props.defaultValue ?? null), ready = signal(false), focused = signal(false);
  const value = () => props.value === undefined ? localValue() : props.value, opened = () => props.open ?? localOpen(), requested = () => opened() && !props.disabled;
  const androidHeight = () => Math.min(windowSize().height * .72, 90 + (props.searchable ? 56 : 0) + Math.max(1, props.items?.length ?? 0) * nativeDensity().select.item.minHeight + new Set(props.items?.flatMap(i => i.group ? [i.group] : [])).size * 32 + safeArea().bottom);
  const changeOpen = (open: boolean, reason: OpenChangeReason) => { localOpen.set(open); props.onOpenChange?.({ open, reason }); };
  const select = (next: string | null) => {
    if (props.disabled || (next !== null && !props.items?.some(i => i.value === next && !i.disabled))) return;
    if (value() !== next) { localValue.set(next); props.onChange?.({ value: next }); }
    changeOpen(false, 'select');
  };
  const triggerKeyboard = createSelectKeyboard({ items: () => props.items ?? [], selected: value, focus: () => {}, choose: select });
  effect(() => { if (focused() && !opened() && !props.disabled) cleanup(keymap.bind(Object.fromEntries(typeaheadKeys.map(k => [k, () => { triggerKeyboard.type(k); triggerKeyboard.choose(); }])), { when: 'notEditing', repeat: true })); });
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
          ]}
          popupStartingStyle={DESKTOP_GLASS_POPOVER_FADE_STYLE}
          popupEndingStyle={DESKTOP_GLASS_POPOVER_FADE_STYLE}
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
    <View testID={props.testID} role="combobox" disabled={props.disabled} accessibilityLabel={props.accessibilityLabel ?? undefined} accessibilityDescribedBy={props.accessibilityDescribedBy ?? undefined} accessibilityState={{ expanded: requested(), disabled: props.disabled }} focusStyle={props.focusStyle} hoverStyle={props.hoverStyle} onFocus={() => focused.set(true)} onBlur={() => focused.set(false)} onPress={() => { if (!props.disabled) changeOpen(!opened(), 'triggerPress'); }}>{props.trigger}</View>
    <If when={props.cleanable && value() != null}><Button disabled={props.disabled} class={props.clearButtonClass ?? undefined} style={props.clearButtonStyle} accessibilityLabel={props.clearButtonAccessibilityLabel ?? t('mobile.sessions.clearSearchAria')} onPress={() => select(null)}>{props.clearButton ?? <Icon name="close" size={16} />}</Button></If>
    <NativeSheet open={requested()} accessibilityLabel={props.accessibilityLabel} closeOnSwipe onOpen={() => { ready.set(true); props.onOpen?.(); }} onClose={() => { ready.set(false); props.onClose?.(); }} onCancel={props.onCancel} onOpenChange={e => changeOpen(e.open, e.reason)} popupClass={props.popupClass ?? 'bg-background'} popupStyle={[android ? { ...androidFloatingSurface(token('background')), height: androidHeight() } : undefined, props.popupStyle, { paddingBottom: 0 }]} backdropClass={props.backdropClass} backdropStyle={props.backdropStyle}>
      <NativeSelectContent props={props} value={value} presented={() => requested() || ready()} active={() => requested() && ready()} select={select} />
    </NativeSheet>
  </View>;
}

function NativeSelectContent(options: { props: NativeSelectProps; value: () => string | null | undefined; presented: () => boolean; active: () => boolean; select: (value: string) => void }) {
  const { props } = options, localSearch = signal(props.defaultQuery ?? ''), highlighted = signal<string | null>(null), composing = signal(false);
  const search = () => props.query ?? localSearch(), changeSearch = (query: string) => { localSearch.set(query); props.onQueryChange?.({ query }); };
  let list: ListRef | undefined, previousQuery: string | undefined, previousEntryKeys: string[] | undefined;
  let visibleKeys = new Set<string>(), visibleMinIndex = Infinity, visibleMaxIndex = -1, lastFocusIndex = -1;
  let focusSource: SelectFocusSource = 'sync';
  const resetVisible = () => { visibleKeys = new Set(); visibleMinIndex = Infinity; visibleMaxIndex = -1; };
  const handleViewableItemsChange = (info: { viewableItems: Array<{ key: string; index: number; isViewable: boolean }> }) => {
    const next = new Set<string>();
    let min = Infinity, max = -1;
    for (const item of info.viewableItems) {
      if (!item.isViewable) continue;
      next.add(item.key);
      if (item.index < min) min = item.index;
      if (item.index > max) max = item.index;
    }
    visibleKeys = next;
    visibleMinIndex = min;
    visibleMaxIndex = max;
  };
  const scrollIntoViewIfNeeded = (val: string | null, index: number) => {
    const previousIndex = lastFocusIndex;
    lastFocusIndex = index;
    if (index < 0 || val === null || visibleKeys.has(val)) return;
    let viewPosition: number;
    if (visibleMaxIndex >= 0) {
      if (index < visibleMinIndex) viewPosition = 0;
      else if (index > visibleMaxIndex) viewPosition = 1;
      else viewPosition = previousIndex >= 0 && index < previousIndex ? 0 : 1;
    } else if (focusSource === 'sync-reset') {
      viewPosition = 0;
    } else if (focusSource === 'sync') {
      viewPosition = index === 0 ? 0 : 0.5;
    } else if (focusSource === 'home') {
      viewPosition = 0;
    } else if (focusSource === 'end') {
      viewPosition = 1;
    } else if (focusSource === 'up' || focusSource === 'pageup') {
      viewPosition = previousIndex >= 0 && index > previousIndex ? 1 : 0;
    } else {
      viewPosition = previousIndex >= 0 && index < previousIndex ? 0 : 1;
    }
    if (!list) return;
    list.scrollToIndex({ index, animated: false, viewPosition });
    resetVisible();
  };
  effect(() => { if (!options.presented()) untracked(() => { localSearch.set(props.defaultQuery ?? ''); resetVisible(); lastFocusIndex = -1; }); });
  const results = computed(() => props.searchResults ? (options.presented() ? props.searchResults(search(), props.items ?? []) : { items: [], notice: undefined }) : { items: props.items ?? [], notice: undefined });
  const entries = computed(() => {
    const term = props.searchResults ? '' : search().trim().toLocaleLowerCase(), groups = new Set<string>();
    return results().items.map((item, index) => ({ ...item, index })).filter(i => !term || i.title.toLocaleLowerCase().includes(term)).map(item => { const header = !!item.group && !groups.has(item.group); if (item.group) groups.add(item.group); return { ...item, disabled: item.disabled === true, header }; });
  });
  const keyboard = createSelectKeyboard({ items: entries, selected: options.value, choose: next => { if (options.active() && !composing()) options.select(next); }, focus: (val, index) => { highlighted.set(val); scrollIntoViewIfNeeded(val, index); } });
  const move = (key: 'up' | 'down' | 'home' | 'end' | 'pageup' | 'pagedown') => {
    focusSource = key;
    try { keyboard.move(key); } finally { focusSource = 'sync'; }
  };
  const type = (key: string) => {
    focusSource = 'type';
    try { keyboard.type(key); } finally { focusSource = 'sync'; }
  };
  effect(() => {
    const q = props.searchResults ? search() : undefined;
    const currentEntries = entries();
    untracked(() => {
      const nextKeys = currentEntries.map(item => item.value);
      if (previousEntryKeys === undefined || nextKeys.length !== previousEntryKeys.length || nextKeys.some((key, index) => key !== previousEntryKeys![index])) {
        previousEntryKeys = nextKeys;
        resetVisible();
      }
      const queryReset = previousQuery !== undefined && q !== previousQuery;
      focusSource = queryReset ? 'sync-reset' : 'sync';
      try { keyboard.sync(queryReset); } finally { focusSource = 'sync'; }
      previousQuery = q;
    });
  });
  effect(() => {
    if (!options.active() || composing()) return;
    const nav = keymap.bind({ up: () => move('up'), down: () => move('down'), enter: keyboard.choose }, { when: 'always', repeat: true, overFocused: true });
    const rest = keymap.bind({ home: () => move('home'), end: () => move('end'), pageup: () => move('pageup'), pagedown: () => move('pagedown'), space: keyboard.choose, ...Object.fromEntries(typeaheadKeys.map(k => [k, () => type(k)])) }, { when: 'notEditing', repeat: true });
    cleanup(() => { nav(); rest(); });
  });
  const android = platform.os === 'android';
  const desktop = platform.desktop;
  const bottomInset = () => desktop ? 6 : Math.max(nativeDensity().select.content.padding, safeArea().bottom);
  return <View class={desktop ? 'flex-1 p-1.5 gap-1' : 'flex-1 p-4 gap-3'} style={desktop ? { padding: 6, gap: 4, paddingBottom: 0 } : { ...nativeDensity().select.content, paddingBottom: 0 }}>
    <If when={!desktop && !!props.accessibilityLabel}><Text class="text-base font-semibold text-foreground">{props.accessibilityLabel}</Text></If>
    <If when={props.searchable}><NativeSheetSearch testID={props.searchTestID ?? undefined} value={search()} onChange={e => changeSearch(e.value)} onCompositionChange={e => composing.set(e.composing)} onClear={() => changeSearch('')} accessibilityLabel={props.searchAccessibilityLabel ?? props.accessibilityLabel ?? undefined} placeholder={props.searchPlaceholder ?? props.accessibilityLabel ?? undefined} class={props.searchClass ?? (desktop ? 'h-8 px-2.5 rounded-lg text-sm text-foreground' : undefined)} style={desktop ? [{ borderWidth: 0, borderRadius: 8, backgroundColor: desktopGlassInsetFill() }, props.searchStyle] : props.searchStyle} /></If>
    {props.listHeader}{results().notice}
    <List role="listbox" ref={node => { list = node; }} estimatedItemSize={desktop ? 36 : nativeDensity().select.item.minHeight} viewabilityConfig={selectListViewabilityConfig} onViewableItemsChange={handleViewableItemsChange} class={`flex-1 ${desktop ? stripDesktopSurfaceClasses(props.listClass) ?? '' : props.listClass ?? ''}`} style={[android || desktop ? { backgroundColor: 'transparent' } : undefined, props.listStyle, android && entries().length === 0 ? { display: 'none' } : undefined]} contentInset={{ bottom: bottomInset() }} each={entries()} keyExtractor={i => i.value} keyboardDismissMode="interactive">
      {entry => {
        const isSelected = computed(() => options.value() === entry().value);
        const isHighlighted = computed(() => highlighted() === entry().value);
        return <View>
        <If when={entry().header}><View class={props.groupClass ?? (desktop ? 'px-2 py-1' : 'px-3 py-2')} style={[...(props.groupClass ? nativeSheetSpacing(props.groupClass, nativeDensity()) : [nativeDensity().select.group]), props.groupStyle]}>{props.renderGroup ? props.renderGroup({ title: entry().group! }) : <Text class="text-xs text-muted-foreground">{entry().group}</Text>}</View></If>
        <Button role="option" selected={isSelected()} disabled={entry().disabled || !options.active()}
          class={props.itemClass ?? (desktop ? 'min-h-8 px-2.5 rounded-lg text-sm flex-row items-center disabled:opacity-40' : 'min-h-12 px-3 rounded-xl flex-row items-center selected:bg-accent disabled:opacity-40')}
          hoverStyle={desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined}
          style={[
            desktop
              ? {
                  minHeight: 32,
                  marginBottom: 4,
                  paddingHorizontal: 10,
                  backgroundColor: isSelected() ? desktopGlassActiveFill() : 'transparent',
                }
              : (props.itemClass ? props.itemClass.split(/\s+/).includes('min-h-11') ? nativeDensity().select.compactItem : { minHeight: nativeDensity().select.item.minHeight } : nativeDensity().select.item),
            ...(desktop ? [] : nativeSheetSpacing(props.itemClass, nativeDensity())),
            props.itemStyle,
            isHighlighted() ? { backgroundColor: desktop ? desktopGlassHoverFill() : token('accent') } : null,
          ]}
          accessibilityLabel={entry().title} onPress={() => { if (options.active()) options.select(entry().value); }}>
          {props.renderItem ? props.renderItem(entry()) : <View class={desktop ? 'flex-row items-center gap-1.5 flex-1 min-w-0 pr-3' : 'flex-row items-center gap-2'} style={nativeDensity().select.label}><Text class={desktop ? 'text-sm text-foreground flex-1' : 'text-foreground flex-1'} style={desktop ? { numberOfLines: 1, textOverflow: 'ellipsis', fontWeight: isSelected() ? '500' : '400' } : undefined}>{entry().title}</Text><If when={isSelected()}><Icon name="check" size={desktop ? 14 : 18} /></If></View>}
        </Button>
      </View>;
      }}
    </List>
    <If when={entries().length === 0}><View style={{ paddingBottom: bottomInset() }}>{props.empty ?? <Text class={desktop ? 'text-sm text-muted-foreground px-2 py-1.5' : 'text-muted-foreground'}>{t('commandPalette.empty.noResults')}</Text>}</View></If>
  </View>;
}
