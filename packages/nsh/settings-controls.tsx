import { cleanup, colorScheme, context, effect, platform, reduceMotion, signal, Text, token, untracked, View, type JSX, type TextStyle } from 'nsh';
import { Button, Input, Radio, RadioGroup, type InputProps, type SelectItem } from 'nsh/base';
import { NativeSelect as Select } from './native-select';
import { NativeSwitch as Switch } from './native-switch';
import { t } from './i18n';
import { app, captureHostOperation, captureHostRequest, epoch } from './state';
import { createSettingsTransaction } from './settings-protocol';
import { nativeAppearance, nativeChatTextStyle, nativeDensity } from './appearance';
import { Icon } from './Icon';
import { navigationIconActionClass } from './navigation-actions';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { desktopGlassDividerColor, desktopGlassHoverFill, desktopGlassInsetFill, desktopGlassPopoverStyle } from './desktop-theme';

const isDesktop = () => platform?.desktop === true;
const settingsCompactPane = typeof context === 'function' ? context<boolean>(false) : null;

export function SettingsCompactPaneProvider(props: { value: boolean; children?: JSX.Element }): JSX.Element {
  return settingsCompactPane
    ? settingsCompactPane.Provider(props)
    : (props.children ?? null) as JSX.Element;
}

export const settingsAction = isDesktop()
  ? 'h-8 px-3 rounded-md bg-secondary hover:bg-accent text-xs font-medium disabled:opacity-40 items-center justify-center'
  : 'min-h-11 px-4 py-3 rounded-xl bg-secondary active:bg-accent disabled:opacity-40 items-center justify-center';
export const settingsField = isDesktop()
  ? 'h-8 px-2.5 rounded-md bg-secondary text-sm text-foreground'
  : 'min-h-12 px-3 py-3 rounded-xl bg-secondary text-foreground';

export function SettingsConfirmButton(props: { label: string; onPress: () => void; disabled?: boolean; testID?: string; icon?: 'check' | 'refresh'; inNavigationBar?: boolean }) {
  if (isDesktop()) {
    const button = () => (
      <Button
        testID={props.testID}
        accessibilityLabel={props.label}
        disabled={props.disabled}
        onPress={props.onPress}
        style={{
          height: 28,
          paddingHorizontal: 10,
          borderRadius: 6,
          backgroundColor: token('secondary'),
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 4,
          opacity: props.disabled ? 0.4 : 1,
        }}
        hoverStyle={props.disabled ? undefined : { backgroundColor: token('accent') }}
      >
        <Icon name={props.icon ?? 'check'} size={14} />
        <Text style={{ fontSize: 12, fontWeight: '500', color: token('foreground') }}>
          {props.label}
        </Text>
      </Button>
    );
    if (props.inNavigationBar) return <If when={!props.disabled}>{button()}</If>;
    return button();
  }
  return <Button testID={props.testID} accessibilityLabel={props.label} disabled={props.disabled} onPress={props.onPress}
    class={navigationIconActionClass(props.inNavigationBar ? 'navigation' : 'sheet')}>
    <Icon name={props.icon ?? 'check'} size={20} />
  </Button>;
}

export function SettingsEditorSheetHeader(props: { title: string; onClose: () => void; closeDisabled?: boolean; closeTestID?: string; actions?: JSX.Element }) {
  if (isDesktop()) {
    return (
      <View
        class="flex-row items-center justify-between"
        style={{
          paddingHorizontal: 18,
          paddingVertical: 12,
          gap: 10,
          borderBottomWidth: 0.5,
          borderBottomColor: desktopGlassDividerColor(),
        }}
      >
        <Text class="flex-1 min-w-0 text-foreground font-semibold" style={{ fontSize: 15, numberOfLines: 1, textOverflow: 'ellipsis' }}>
          {props.title}
        </Text>
        <View class="flex-row items-center gap-2">
          {props.actions}
          <Button
            testID={props.closeTestID}
            accessibilityLabel={t('mobile.surface.closeAria')}
            disabled={props.closeDisabled}
            onPress={props.onClose}
            style={{
              width: 28,
              height: 28,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
            }}
            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
          >
            <Icon name="close" size={16} color={token('muted-foreground')} />
          </Button>
        </View>
      </View>
    );
  }
  return <View class="flex-row items-center" style={{ paddingHorizontal: nativeDensity().settings.page.paddingHorizontal, minHeight: 48 }}>
    <Button testID={props.closeTestID} accessibilityLabel={t('mobile.surface.closeAria')} disabled={props.closeDisabled} onPress={props.onClose}
      class="size-10 shrink-0 items-center justify-center rounded-full bg-secondary active:bg-accent disabled:opacity-40"><Icon name="close" size={20} /></Button>
    <Text class="flex-1 min-w-0 text-center text-foreground font-semibold" style={{ numberOfLines: 1 }}>{props.title}</Text>
    <View class="min-w-10 flex-row justify-end items-center gap-1">{props.actions}</View>
  </View>;
}

export function SettingsSheetLoading() {
  return <View testID="settings-sheet-loading" role="progressbar" accessibilityLabel={t('common.loading')}
    style={{ pointerEvents: 'none' }} class="absolute inset-0 items-center justify-center">
    <View class={reduceMotion() ? undefined : 'animate-spin'}><Icon name="loader-4" size={18} color={token('muted-foreground')} /></View>
  </View>;
}

/** Read again after a pull without asking the scroll view to reserve a refresh inset. */
export function settingsPullToRefresh(refresh: () => void) {
  if (isDesktop()) return () => {};
  return (event: { offset: { y: number } }) => { if (event.offset.y < -56) refresh(); };
}

export type SettingsHeaderRegistration = (render: () => JSX.Element) => () => void;

export function createSettingsHeader() {
  const actions = signal<(() => JSX.Element) | null>(null);
  const register: SettingsHeaderRegistration = render => {
    actions.set(render);
    return () => { if (untracked(actions) === render) actions.set(null); };
  };
  return { register, render: () => actions()?.() };
}

export function SettingsPageActions(props: { register?: SettingsHeaderRegistration; children: JSX.Element }) {
  const register = props.register;
  if (!register) return <SettingsActionHeader actions={props.children} />;
  cleanup(register(() => props.children));
  return <></>;
}

export function settingsPageContent(bottomInset = 0) {
  const page = nativeDensity().settings.page;
  const headerTop = androidNavigationHeaderTopInset();
  if (isDesktop()) {
    if (settingsCompactPane?.() === true) {
      return {
        ...page,
        paddingHorizontal: 12,
        paddingTop: 12,
        paddingBottom: 20 + bottomInset,
        gap: 10,
      };
    }
    return {
      ...page,
      paddingHorizontal: 32,
      paddingTop: page.paddingTop + 18,
      paddingBottom: page.paddingBottom + bottomInset,
    };
  }
  return { ...page, paddingTop: page.paddingTop + headerTop, paddingBottom: page.paddingBottom + bottomInset };
}

// NSH's resolved color tokens are #rrggbbaa. CSS's sRGB mix premultiplies alpha;
// the transparent case is also used by the Web card border and row dividers.
function settingsMix(foreground: string, weight: number, background = '#00000000') {
  function channel(color: string, offset: number) { return parseInt(color.slice(offset, offset + 2), 16); }
  const a = (foreground.length === 9 ? channel(foreground, 7) : 255) * weight;
  const b = (background.length === 9 ? channel(background, 7) : 255) * (1 - weight);
  const alpha = a + b;
  const channels = [1, 3, 5].map(offset => alpha ? (a * channel(foreground, offset) + b * channel(background, offset)) / alpha : 0);
  return '#' + [...channels, alpha].map(value => Math.round(value).toString(16).padStart(2, '0')).join('');
}

function settingsBorder(divider = false) {
  const dark = colorScheme() === 'dark';
  return settingsMix(token('foreground'), divider ? (dark ? .02 : .06) : (dark ? .03 : .08));
}

function settingsInteraction() {
  return nativeAppearance.current()?.webTheme?.[colorScheme()].colors.interactive.hover ?? token('accent');
}

function settingsType(role: 'section' | 'label' | 'helper', label?: string): TextStyle {
  const { fontFamily, fontSize } = nativeChatTextStyle('uiLabel');
  if (role === 'label') return { fontFamily, fontSize, lineHeight: 22, fontWeight: '400' };
  const latin = role === 'section' && !!label && /^[\p{Script=Latin}\p{Number}\p{Punctuation}\p{Separator}]+$/u.test(label);
  return { fontFamily, fontSize: latin ? 13 : 12, lineHeight: 16, fontWeight: '400' };
}

type SettingsGroupProps = { children?: JSX.Element; testID?: string } & (
  { title: string; label?: never; description?: never; actions?: never } |
  { title?: never; label?: string; description?: string; actions?: JSX.Element }
);

/** A non-sticky action header inside the owning editor's Scroll. */
export function SettingsActionHeader(props: { children?: JSX.Element; actions: JSX.Element; section?: boolean; testID?: string }) {
  return <View testID={props.testID} class="flex-row items-center justify-between" style={{
    ...nativeDensity().settings.actionHeader,
    ...(props.section ? { paddingVertical: 0 } : {}),
  }}>
    <View class="flex-1 min-w-0">{props.children}</View>
    <View class="flex-row flex-wrap items-center justify-end" style={nativeDensity().settings.actionCluster}>{props.actions}</View>
  </View>;
}

export function SettingsGroup(props: SettingsGroupProps) {
  if (props.title !== undefined) {
    return (
      <View testID={props.testID} class="gap-2" style={nativeDensity().settings.section}>
        <Text class="text-xs text-muted-foreground px-1" style={nativeDensity().settings.label}>{props.title}</Text>
        <View class={isDesktop() ? 'rounded-[10px] bg-card p-3 gap-2' : 'rounded-2xl bg-card p-4 gap-3'} style={isDesktop() ? { ...nativeDensity().settings.card, borderRadius: 10 } : nativeDensity().settings.card}>{props.children}</View>
      </View>
    );
  }
  const label = () => <If when={!!props.label}><Text class="text-muted-foreground" style={{ ...nativeDensity().settings.groupCaption, ...settingsType('section', props.label) }}>{props.label}</Text></If>;
  return <View testID={props.testID} class="flex-col min-w-0" style={nativeDensity().settings.group}>
    <If when={!!props.actions} else={label}><SettingsActionHeader section actions={props.actions}>{label()}</SettingsActionHeader></If>
    <View class={isDesktop() ? 'flex-col min-w-0 overflow-hidden rounded-[10px]' : 'flex-col min-w-0 overflow-hidden'} style={{ ...nativeDensity().settings.groupMaterial, ...(isDesktop() ? { borderRadius: 10 } : {}), borderColor: settingsBorder(), backgroundColor: settingsMix(token('muted'), .55, token('card')) }}>{props.children}</View>
    <If when={!!props.description}><Text class="text-muted-foreground" style={{ ...nativeDensity().settings.groupCaption, ...settingsType('helper') }}>{props.description}</Text></If>
  </View>;
}

type SettingsRowProps = {
  label?: string;
  description?: string;
  children?: JSX.Element;
  footer?: JSX.Element;
  layout?: 'inline' | 'stacked' | 'flush';
  separated?: boolean;
  testID?: string;
};

/** Padding, copy/value layout and the optional inter-row divider belong here. */
export function SettingsRow(props: SettingsRowProps & {
  onLabelPress?: () => void;
  labelDisabled?: boolean;
  labelPressed?: boolean;
  accessibilityLabel?: string;
}) {
  const flush = () => props.layout === 'flush';
  const inline = () => !props.layout || props.layout === 'inline';
  const rowStyle = () => {
    const { row, dividerWidth } = nativeDensity().settings;
    return {
      ...(flush() ? {} : row),
      ...(props.separated ? { borderTopWidth: dividerWidth, borderColor: settingsBorder(true) } : {}),
      ...(isDesktop() && props.onLabelPress && props.labelPressed ? { backgroundColor: settingsInteraction() } : {}),
    };
  };
  const compactMasterRow = () => isDesktop() && settingsCompactPane?.() === true;
  const copy = () => <View class="flex-col min-w-0" style={nativeDensity().settings.rowCopy}>
    <If when={!!props.label}>
      <Text
        class="text-foreground"
        style={compactMasterRow() ? { ...settingsType('label'), numberOfLines: 1, textOverflow: 'ellipsis' } : settingsType('label')}
      >
        {props.label}
      </Text>
    </If>
    <If when={!!props.description}>
      <Text
        class="text-muted-foreground"
        style={compactMasterRow() ? { ...settingsType('helper'), numberOfLines: 1, textOverflow: 'ellipsis' } : settingsType('helper')}
      >
        {props.description}
      </Text>
    </If>
  </View>;
  return <View testID={props.testID} class="flex-col min-w-0" style={rowStyle()}
    hoverStyle={isDesktop() && props.onLabelPress && !props.labelDisabled ? { backgroundColor: settingsInteraction() } : undefined}>
    <View class={inline() ? 'flex-row items-center min-w-0' : 'flex-col min-w-0'} style={inline() ? nativeDensity().settings.rowColumns : nativeDensity().settings.rowValue}>
      <If when={!!props.label || !!props.description}>
        <View class={inline() ? 'flex-1 min-w-0' : 'min-w-0'}>
          <If when={!!props.onLabelPress} else={copy}>
            <View role="button" accessible accessibilityLabel={props.accessibilityLabel ?? props.label} accessibilityDescription={props.description}
              accessibilityState={{ pressed: props.labelPressed, disabled: props.labelDisabled }} disabled={props.labelDisabled} onPress={() => props.onLabelPress?.()}>
              {copy()}
            </View>
          </If>
        </View>
      </If>
      <View class={inline() ? 'shrink min-w-0' : 'flex-col min-w-0'}
        style={inline() ? (props.label || props.description) ? { maxWidth: '60%' } : { flex: 1 } : undefined}>
        <View class={inline() ? 'flex-row items-center justify-end min-w-0' : 'flex-col min-w-0'} style={inline() ? {
          ...nativeDensity().settings.rowValue, ...((props.label || props.description) ? { maxWidth: nativeDensity().settings.rowValueLimit } : {}),
        } : undefined}>{props.children}</View>
      </View>
    </View>
    {props.footer}
  </View>;
}

export function SettingsField(props: SettingsRowProps & { descriptionPlacement?: 'inside' | 'outside' }) {
  return <SettingsGroup description={props.descriptionPlacement === 'outside' ? props.description : undefined}>
    <SettingsRow label={props.label} description={props.descriptionPlacement === 'outside' ? undefined : props.description}
      footer={props.footer} layout={props.layout} testID={props.testID}>{props.children}</SettingsRow>
  </SettingsGroup>;
}

export function SettingsValue(props: { children?: JSX.Element; numeric?: boolean }) {
  return <Text class="shrink min-w-0 text-foreground" style={{ ...settingsType('label'), textAlign: 'right', fontVariant: props.numeric ? ['tabular-nums'] : undefined }}>{props.children}</Text>;
}

/** Controlled editor; no value coercion, write or document lifecycle here. */
export function SettingsTextInput(props: Omit<InputProps, 'class' | 'style' | 'onChange'> & { onChange: (value: string) => void; inputStyle?: TextStyle; bordered?: boolean; fullWidth?: boolean; suffix?: string }) {
  const isDesktopNumeric = () => isDesktop() && !props.multiline && (props.keyboardType === 'decimal-pad' || props.keyboardType === 'number-pad' || props.keyboardType === 'numeric');
  if (isDesktopNumeric()) {
    const hasSuffix = () => !!props.suffix;
    const boxWidth = () => props.inputStyle?.width ?? (hasSuffix() ? 76 : 68);
    return (
      <View
        class="shrink-0 flex-row items-center rounded-md bg-transparent"
        style={{
          height: 28,
          width: boxWidth(),
          paddingHorizontal: 8,
          gap: 4,
          borderWidth: 1,
          borderColor: settingsBorder(),
          opacity: props.disabled ? 0.5 : 1,
        }}
        hoverStyle={props.disabled ? undefined : { backgroundColor: settingsInteraction() }}
      >
        <Input
          {...props}
          class="flex-1 min-w-0 bg-transparent text-foreground"
          style={{
            ...settingsType('label'),
            fontSize: 13,
            lineHeight: 18,
            height: 26,
            paddingHorizontal: 0,
            paddingVertical: 0,
            borderWidth: 0,
            textAlign: 'right',
            fontVariant: ['tabular-nums'],
            ...props.inputStyle,
            width: undefined,
          }}
          onChange={event => props.onChange(event.value)}
        />
        <If when={hasSuffix()}>
          <Text class="shrink-0 text-xs text-muted-foreground" style={{ lineHeight: 16 }}>
            {props.suffix}
          </Text>
        </If>
      </View>
    );
  }
  const appearance = () => ({
    ...settingsType('label'),
    ...(props.multiline ? nativeDensity().settings.multiline : nativeDensity().settings.control),
    width: props.multiline || props.fullWidth ? '100%' as const : nativeDensity().settings.inputWidth,
    maxWidth: '100%' as const,
    textAlign: props.multiline ? 'left' as const : 'right' as const,
    ...(props.multiline ? { textAlignVertical: 'top' as const } : {}),
    borderWidth: 1,
    borderColor: (props.bordered ?? (!props.multiline && !!props.placeholder && !props.value)) ? settingsBorder() : 'transparent',
    ...props.inputStyle,
  });
  // Keep reactive props on the actual Input; unwrap only the shared presentation options.
  return <Input {...props} class="shrink min-w-0 bg-transparent text-foreground android:placeholder:text-foreground/70"
    style={appearance()} focusStyle={props.disabled ? undefined : { backgroundColor: settingsInteraction() }}
    hoverStyle={props.disabled ? undefined : { backgroundColor: settingsInteraction() }}
    onChange={event => props.onChange(event.value)} />;
}

export function SettingsNumberInput(props: Omit<InputProps, 'class' | 'style' | 'onChange' | 'keyboardType' | 'multiline'> & { onChange: (value: string) => void; inputStyle?: TextStyle; bordered?: boolean; suffix?: string }) {
  return <SettingsTextInput {...props} keyboardType="decimal-pad" />;
}

export function SettingsSelect(props: { label: string; value: string; items: SelectItem[]; onChange: (value: string) => void; disabled?: boolean; searchable?: boolean; testID?: string }) {
  const open = signal(false);
  const interaction = () => props.disabled ? undefined : { backgroundColor: settingsInteraction(), borderRadius: nativeDensity().settings.control.borderRadius };
  return <Select value={props.value} items={props.items} disabled={props.disabled} searchable={props.searchable}
    testID={props.testID} accessibilityLabel={props.label} searchAccessibilityLabel={props.label} searchPlaceholder={props.label}
    class="shrink min-w-0" onOpenChange={event => open.set(event.open)}
    focusStyle={interaction()} hoverStyle={interaction()}
    onChange={event => { if (event.value != null) props.onChange(event.value); }}
    trigger={<View class="flex-row items-center justify-end min-w-0" style={{
      ...nativeDensity().settings.control, borderWidth: 1, borderColor: 'transparent',
      gap: isDesktop() ? 4 : 0,
      backgroundColor: open() && !props.disabled ? settingsInteraction() : 'transparent',
    }}><Text class="shrink min-w-0 text-foreground" style={{ ...settingsType('label'), numberOfLines: 1 }}>{props.items.find(item => item.value === props.value)?.title ?? (props.value || props.label)}</Text><If when={isDesktop()}><Icon name="arrow-down-s" size={14} color={token('muted-foreground')} opacity={0.5} /></If></View>} />;
}

type SettingsSwitchProps = { checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean; accessibilityLabel: string; testID?: string };
const settingsSwitchOptions = [false, true] as const;

/** Accessible two-choice Boolean control, with native roving focus outside UIKit. */
export function SettingsSwitch(props: SettingsSwitchProps) {
  const dark = () => colorScheme() === 'dark';
  const selected = (value: boolean) => value === props.checked;
  const select = (value: boolean) => { if (!props.disabled && !selected(value)) props.onChange(value); };
  const pill = () => ({
    backgroundColor: dark() ? settingsMix(token('accent-foreground'), .16, token('card')) : token('card'),
    ...(platform.os === 'android' ? {} : { boxShadow: [{ x: 0, y: 1, blur: dark() ? 3 : 2, color: dark() ? '#00000073' : settingsMix(token('foreground'), .08) }] }),
  });
  const track = () => ({ ...nativeDensity().settings.switchTrack, backgroundColor: settingsMix(token('foreground'), .05, token('muted')), opacity: props.disabled ? .5 : 1 });
  const option = (value: boolean) => ({ ...nativeDensity().settings.switchOption, ...(selected(value) ? pill() : {}) });
  const label = (value: boolean) => t(value ? 'settings.switch.on' : 'settings.switch.off');
  const id = (value: boolean) => props.testID ? `${props.testID}-${value ? 'on' : 'off'}` : undefined;
  const text = (value: boolean) => ({ ...settingsType('label'), color: selected(value) ? token(dark() ? 'accent-foreground' : 'card-foreground') : token('muted-foreground') });
  if (platform.os === 'ios') {
    // A named RadioGroup mounts as one AX element in UIKit. Keep a semantic
    // container and make each radio's painted frame its own press/AX target.
    return <View testID={props.testID} role="group" accessible={false} accessibilityLabel={props.accessibilityLabel}
      class="flex-row shrink min-w-0" style={track()}>
      <Each of={settingsSwitchOptions}>{value => <View testID={id(value())} role="radio" accessible accessibilityLabel={label(value())}
        accessibilityState={{ checked: selected(value()), selected: selected(value()) }} disabled={props.disabled}
        class="flex-1 items-center justify-center" style={{ ...option(value()), pointerEvents: 'box-only' }}
        onPress={() => select(value())}>
        <Text accessibilityElementsHidden class="text-center" style={text(value())}>{label(value())}</Text>
      </View>}</Each>
    </View>;
  }
  return <RadioGroup testID={props.testID} accessibilityLabel={props.accessibilityLabel} class="flex-row shrink min-w-0"
    style={track()}>
    <Each of={settingsSwitchOptions}>{value => <Radio
      testID={id(value())}
      accessibilityLabel={label(value())}
      checked={selected(value())} disabled={props.disabled}
      class="flex-1 items-center justify-center"
      style={option(value())}
      focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('ring') }}
      onChange={() => select(value())}>
      <Text class="text-center" style={text(value())}>{label(value())}</Text>
    </Radio>}</Each>
  </RadioGroup>;
}

export function SettingsToggleRow(props: Omit<SettingsSwitchProps, 'accessibilityLabel'> & { label: string; accessibilityLabel?: string; description?: string; separated?: boolean }) {
  return <SettingsRow label={props.label} description={props.description} separated={props.separated}
    accessibilityLabel={props.accessibilityLabel} labelDisabled={props.disabled} labelPressed={props.checked}
    onLabelPress={() => { if (!props.disabled) props.onChange(!props.checked); }}>
    <SettingsSwitch checked={props.checked} onChange={props.onChange} disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel ?? props.label} testID={props.testID} />
  </SettingsRow>;
}
export function SettingsInput(props: { title: string; value: string; onChange: (value: string) => void; multiline?: boolean; disabled?: boolean; masked?: boolean; testID?: string; inputStyle?: TextStyle }) {
  return <View class="gap-2" style={nativeDensity().settings.section}><Text class="text-sm text-foreground">{props.title}</Text><Input testID={props.testID} class={settingsField + (props.multiline ? ' min-h-40' : '')} style={{ ...nativeDensity().settings.field, ...(props.multiline ? { minHeight: 160 * nativeDensity().scale } : {}), ...props.inputStyle }} multiline={props.multiline} value={props.value} onChange={e => props.onChange(e.value)} disabled={props.disabled} masked={props.masked} autoCapitalize="none" autoCorrect={false} accessibilityLabel={props.title} /></View>;
}
export function SettingsChoice(props: { title: string; value: string; items: SelectItem[]; onChange: (value: string) => void; disabled?: boolean; testID?: string }) {
  // Select's component host is not the press target; the native select owns behavior on this trigger.
  return (
    <View class="gap-2" style={nativeDensity().settings.section}>
      <Text class="text-sm text-foreground">{props.title}</Text>
      <Select
        value={props.value}
        items={props.items}
        disabled={props.disabled}
        searchable
        accessibilityLabel={props.title}
        searchAccessibilityLabel={props.title}
        searchPlaceholder={props.title}
        popupClass={isDesktop() ? 'p-1.5' : 'bg-card rounded-2xl p-3'}
        popupStyle={isDesktop() ? { ...desktopGlassPopoverStyle(14), minWidth: 200, maxWidth: 360, maxHeight: 380 } : nativeDensity().settings.popup}
        listClass={isDesktop() ? undefined : 'bg-card'}
        listStyle={isDesktop() ? { backgroundColor: 'transparent' } : undefined}
        itemClass={isDesktop() ? 'min-h-8 px-2.5 py-1.5 rounded-lg text-sm text-foreground selected:bg-accent hover:bg-accent' : 'min-h-12 p-3 rounded-xl text-foreground selected:bg-accent'}
        itemStyle={isDesktop() ? undefined : nativeDensity().settings.field}
        searchClass={isDesktop() ? 'h-8 px-2.5 mb-1 rounded-lg text-sm text-foreground placeholder:text-muted-foreground' : settingsField}
        searchStyle={isDesktop() ? { borderWidth: 0, borderRadius: 8, backgroundColor: desktopGlassInsetFill() } : undefined}
        onChange={e => props.onChange(e.value ?? '')}
        trigger={
          <View testID={props.testID} class={settingsField} style={nativeDensity().settings.field}>
            <Text class={isDesktop() ? 'text-sm text-foreground' : 'text-foreground'}>
              {props.items.find(item => item.value === props.value)?.title || props.value || props.title}
            </Text>
          </View>
        }
      />
    </View>
  );
}
export function SettingsToggle(props: { title: string; value: boolean; onChange: (value: boolean) => void; disabled?: boolean; testID?: string }) {
  return (
    <Switch
      testID={props.testID}
      class={isDesktop() ? 'min-h-9 flex-row-reverse items-center gap-2.5' : 'min-h-12 flex-row-reverse items-center gap-3'}
      style={isDesktop() ? { minHeight: 36, gap: 10 } : nativeDensity().settings.toggle}
      checked={props.value}
      disabled={props.disabled}
      onChange={event => props.onChange(event.checked)}
      accessibilityLabel={props.title}
      trackClass={isDesktop() ? 'w-9 rounded-full bg-secondary p-0.5 checked:bg-foreground disabled:opacity-40' : 'w-11 rounded-full bg-secondary p-0.5 checked:bg-foreground disabled:opacity-40'}
      thumbClass={isDesktop() ? 'size-4 rounded-full bg-background checked:translate-x-4' : 'size-5 rounded-full bg-background checked:translate-x-5'}
    >
      <Text class="flex-1 text-sm text-foreground">{props.title}</Text>
    </Switch>
  );
}
export function settingsLifetime() {
  const generation = epoch(), connection = app.connection()?.id;
  const request = captureHostRequest();
  let alive = true;
  cleanup(() => { alive = false; });
  const current = () => alive && generation === epoch() && connection === app.connection()?.id;
  const busy = signal(false), error = signal(''), notice = signal(''), ready = signal(false);
  const transaction = createSettingsTransaction(request, current);
  async function perform(work: () => Promise<void>) {
    if (busy() || !current()) return;
    busy.set(true); error.set(''); notice.set('');
    try { await work(); } catch (failure) { if (current()) error.set(failure instanceof Error ? failure.message : t('settings.voice.volcengine.saveFailed')); }
    finally { if (current()) busy.set(false); }
  }
  return { busy, error, notice, ready, current, request, transaction, perform };
}
export type SettingsHostOperation = ReturnType<typeof captureHostOperation>;
export type SettingsOperation = Readonly<SettingsHostOperation & { transaction: ReturnType<typeof createSettingsTransaction> }>;

/** Opt-in lane lifetime. Existing constructor request aliases remain fixed; pages
 * using this owner must capture an operation at every asynchronous entry. */
export function settingsOperationLifetime(initial: SettingsHostOperation | null, active: () => boolean) {
  const busy = signal(false), error = signal(''), notice = signal(''), ready = signal(false);
  const operation = signal<SettingsOperation | null>(null);
  let alive = true;
  function retireOperation() { operation.set(null); busy.set(false); }
  function replaceOperation(next: SettingsHostOperation) {
    if (!alive || !next.current()) return null;
    retireOperation();
    const current = () => alive && operation() === lane && next.current() && active();
    const request: SettingsHostOperation['request'] = async (path, method, body) => {
      if (!current()) throw new Error('settings_operation_stale');
      const result = await next.request(path, method, body);
      if (!current()) throw new Error('settings_operation_stale');
      return result;
    };
    const lane: SettingsOperation = Object.freeze({ ...next, current, request, transaction: createSettingsTransaction(request, current) });
    operation.set(lane);
    return lane;
  }
  if (initial) replaceOperation(initial);
  cleanup(() => { alive = false; retireOperation(); });
  const current = () => operation()?.current() === true;
  async function perform(work: (captured: SettingsOperation) => Promise<void>, captured = operation()) {
    if (!captured?.current() || busy()) return;
    busy.set(true); error.set(''); notice.set('');
    try { await work(captured); }
    catch (failure) { if (captured.current()) error.set(failure instanceof Error ? failure.message : t('settings.voice.volcengine.saveFailed')); }
    finally { if (operation() === captured) busy.set(false); }
  }
  return { busy, error, notice, ready, current, perform, operation, replaceOperation, retireOperation };
}
/** Persistent editor owner. Only confirmed same-Host authority replaces its lane;
 * the caller keeps form/controller state and captures operation per event. */
export function settingsPageLifetime(active: () => boolean = () => true) {
  const mounted = app.connection();
  const identity = mounted ? [mounted.id, mounted.url, mounted.authorizationID] : null;
  const state = settingsOperationLifetime(captureHostOperation(), active);
  const listeners = new Set<(operation: SettingsOperation | null) => void>();
  let retired = false;
  effect(() => {
    const connection = app.connection(); app.runtimeScope(); epoch();
    const candidate = captureHostOperation(), admitted = candidate.current();
    untracked(() => {
      if (connection && (!identity || connection.id !== identity[0] || connection.url !== identity[1] || connection.authorizationID !== identity[2])) retired = true;
      const previous = state.operation();
      if (retired || !admitted) {
        if (previous) { state.retireOperation(); listeners.forEach(listener => listener(null)); }
        return;
      }
      if (previous && previous.generation === candidate.generation && previous.scope?.hostID === candidate.scope?.hostID && previous.scope?.lease === candidate.scope?.lease) return;
      const next = state.replaceOperation(candidate);
      listeners.forEach(listener => listener(next));
    });
  });
  cleanup(() => listeners.clear());
  return { ...state, identityKey: JSON.stringify(identity), observeOperation(listener: (operation: SettingsOperation | null) => void) {
    listeners.add(listener); return () => listeners.delete(listener);
  } };
}
export function SettingsFeedback(props: { state: Pick<ReturnType<typeof settingsLifetime>, 'busy' | 'error' | 'notice'>; retry?: () => void }) {
  return <View class="gap-2"><If when={!!props.state.error()}><Text class="text-sm text-destructive">{props.state.error()}</Text></If><If when={!!props.state.notice()}><Text class="text-sm text-muted-foreground">{props.state.notice()}</Text></If><If when={!!props.retry && !!props.state.error()}><Button class={settingsAction} disabled={props.state.busy()} onPress={() => props.retry?.()}><Text class="text-foreground">{t('settings.voice.volcengine.retry')}</Text></Button></If></View>;
}
