import { effect, lifecycle, platform, reduceMotion, signal, Text, View } from 'nsh';
import { token } from './appearance-colors';
import { Button, Radio, RadioGroup } from 'nsh/base';
import { t } from './i18n';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { nativeDensity } from './appearance';
import { SettingsCheckMark, SettingsRow, SettingsSelectionMark, settingsPalette, settingsSegmentedOption, settingsSegmentedText, settingsSegmentedTrack, settingsType } from './settings-controls';

export type PreferenceChoiceField = Readonly<{ key: string; title: I18nKey; options?: readonly Readonly<{ value: string; title: I18nKey }>[] }>;
export const hasPreferenceChoicePresentation = (key: string): boolean => key === 'chatRenderMode' || key === 'messageStreamTransport' || key === 'diffLayoutPreference' || key === 'fileEditorKeymap';
const TRANSPORT_DESC: Record<string, I18nKey> = { auto: 'settings.yuri.visual.option.messageTransport.auto.description', ws: 'settings.yuri.visual.option.messageTransport.ws.description', sse: 'settings.yuri.visual.option.messageTransport.sse.description' };

export function SettingsPreferenceSegments(props: { label: string; value: unknown; items: readonly { value: string; title: string }[]; disabled?: boolean; testID?: string; allowSame?: boolean; onChange: (value: string) => void }) {
  return <RadioGroup accessibilityLabel={props.label} class="flex-row justify-end min-w-0" style={settingsSegmentedTrack({ disabled: props.disabled })}>
    <Each of={props.items}>{item => <Radio testID={props.testID ? `${props.testID}-${item().value}` : undefined} checked={props.value === item().value} accessibilityLabel={item().title} disabled={props.disabled} class="items-center justify-center" style={settingsSegmentedOption(props.value === item().value)} focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('ring') }} onChange={() => { if (!props.disabled && (props.allowSame || props.value !== item().value)) props.onChange(item().value); }}>
      <Text style={settingsSegmentedText(props.value === item().value)}>{item().title}</Text>
    </Radio>}</Each>
  </RadioGroup>;
}

/** The page owns the group and search target. Values remain owner authority. */
export function SettingsPreferenceChoiceField(props: { field: PreferenceChoiceField; value: unknown; disabled?: boolean; active?: boolean; previewVisible?: boolean; separated?: boolean; onChange: (value: string) => void }) {
  const isDesktop = () => platform?.desktop === true;
  const previewTick = signal(0);
  const animatePreview = () => props.field.key === 'chatRenderMode' && props.active === true && props.previewVisible !== false && lifecycle() === 'active' && !reduceMotion();
  effect(() => {
    if (!animatePreview()) return;
    let current = true;
    const timer = setInterval(() => { if (current && animatePreview()) previewTick.set((previewTick() + 1) % 24); }, 420);
    return () => { current = false; clearInterval(timer); };
  });
  const choose = (value: string) => { if (!props.disabled && props.field.options?.some(o => o.value === value)) props.onChange(value); };
  const description = () => { const k = TRANSPORT_DESC[props.field.options?.find(o => o.value === props.value)?.value ?? '']; return k ? t(k) : ''; };
  const selected = (value: string) => props.value === value;
  const options = () => props.field.options ?? [];

  return <View testID={`settings-preference-${props.field.key}`} class="flex-col min-w-0">
    <If when={props.field.key === 'fileEditorKeymap'}>
      <SettingsRow label={t(props.field.title)} separated={props.separated}><View accessible={false} role="radiogroup" accessibilityLabel={t(props.field.title)}>
        <SettingsPreferenceSegments testID="settings-preference-fileEditorKeymap" label={t(props.field.title)} value={props.value} disabled={props.disabled} allowSame items={options().map(o => ({ value: o.value, title: t(o.title) }))} onChange={choose} />
      </View></SettingsRow>
    </If>
    <If when={props.field.key === 'chatRenderMode'}>
      <If when={isDesktop()} else={
        <View accessible={false} role="radiogroup" accessibilityLabel={t('settings.yuri.visual.section.chatRenderModeAria')} class="flex-col min-w-0">
          <Each of={options()}>{(o, i) => <SettingsRow layout="flush" separated={i() > 0}><Button testID={`settings-preference-chatRenderMode-${o().value}`} role="radio" selected={selected(o().value)} accessibilityLabel={t(o().title)} disabled={props.disabled} class="flex-col min-w-0 active:bg-accent disabled:opacity-40" style={nativeDensity().settings.option} onPress={() => choose(o().value)}>
            <View accessible={false} class="flex-row items-center" style={{ gap: nativeDensity().settings.rowColumns.gap }}>
              <Text class="flex-1 min-w-0" style={{ ...settingsType('label'), fontWeight: '600', color: settingsPalette().label }}>{t(o().title)}</Text>
              <SettingsSelectionMark selected={selected(o().value)} />
            </View>
            <PreferenceRenderPreview mode={o().value} selected={selected(o().value)} phase={reduceMotion() ? 9 : previewTick() % 12} animate={animatePreview()} />
          </Button></SettingsRow>}</Each>
        </View>
      }>
        <View accessible={false} role="radiogroup" accessibilityLabel={t('settings.yuri.visual.section.chatRenderModeAria')} class="flex-row gap-3">
          <Each of={options()}>{o => <Button testID={`settings-preference-chatRenderMode-${o().value}`} role="radio" selected={selected(o().value)} accessibilityLabel={t(o().title)} disabled={props.disabled}
            class="flex-1 min-w-0 flex-col items-start gap-1 rounded-[10px] border p-3 disabled:opacity-40"
            style={{ borderRadius: 10, borderColor: token(selected(o().value) ? 'primary' : 'border'), backgroundColor: selected(o().value) ? token('accent') : 'transparent' }}
            hoverStyle={{ backgroundColor: `color-mix(in srgb, ${token('accent')} 50%, transparent)` }} activeStyle={{ backgroundColor: token('accent') }} focusVisibleStyle={{ backgroundColor: token('accent') }} onPress={() => choose(o().value)}>
            <View accessible={false} class="w-full flex-row items-center" style={{ gap: nativeDensity().settings.rowColumns.gap }}>
              <Text class="flex-1 min-w-0" style={{ ...settingsType('label'), fontWeight: '600', color: selected(o().value) ? settingsPalette().label : settingsPalette().secondaryLabel }}>{t(o().title)}</Text>
              <SettingsSelectionMark selected={selected(o().value)} />
            </View>
            <PreferenceRenderPreview mode={o().value} selected={selected(o().value)} phase={reduceMotion() ? 9 : previewTick() % 12} animate={animatePreview()} />
          </Button>}</Each>
        </View>
      </If>
    </If>
    <If when={props.field.key === 'messageStreamTransport'}>
      <SettingsRow layout="stacked">
        <If when={isDesktop()} else={
          <View accessible={false} role="radiogroup" accessibilityLabel={t(props.field.title)} class="flex-row" style={settingsSegmentedTrack({ fill: true, disabled: props.disabled })}>
            <Each of={options()}>{o => <Button testID={`settings-preference-messageStreamTransport-${o().value}`} role="radio" selected={selected(o().value)} accessibilityLabel={t(o().title)} disabled={props.disabled} class="items-center justify-center" style={settingsSegmentedOption(selected(o().value), { fill: true })} onPress={() => choose(o().value)}><Text style={settingsSegmentedText(selected(o().value))}>{t(o().title)}</Text></Button>}</Each>
          </View>
        }>
          <View accessible={false} role="radiogroup" accessibilityLabel={t(props.field.title)} class="self-start flex-row items-center rounded-lg p-0.5 gap-0.5" style={{ backgroundColor: token('muted') }}>
            <Each of={options()}>{o => <Button testID={`settings-preference-messageStreamTransport-${o().value}`} role="radio" selected={selected(o().value)} accessibilityLabel={t(o().title)} disabled={props.disabled}
              class="h-7 px-2.5 rounded-md items-center justify-center disabled:opacity-40"
              style={{ backgroundColor: selected(o().value) ? token('card') : 'transparent' }}
              hoverStyle={{ backgroundColor: token(selected(o().value) ? 'card' : 'accent') }} activeStyle={{ backgroundColor: token('accent') }} focusVisibleStyle={{ backgroundColor: token('accent') }}
              onPress={() => choose(o().value)}><Text class={selected(o().value) ? 'text-xs font-medium' : 'text-xs'} style={{ color: token(selected(o().value) ? 'foreground' : 'muted-foreground') }}>{t(o().title)}</Text></Button>}</Each>
          </View>
        </If>
        <If when={!!description()}><Text testID="settings-preference-messageStreamTransport-description" style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{description()}</Text></If>
      </SettingsRow>
    </If>
    <If when={props.field.key === 'diffLayoutPreference'}>
      <RadioGroup accessibilityLabel={t('settings.yuri.visual.section.diffLayoutAria')} class="flex-col">
        <Each of={options()}>{(o, i) => <SettingsRow layout="flush" separated={i() > 0}><Radio testID={`settings-preference-diffLayoutPreference-${o().value}`} checked={selected(o().value)} disabled={props.disabled} accessibilityLabel={t('settings.yuri.visual.field.diffLayoutAria', { option: t(o().title) })} class="flex-row items-center active:bg-accent focus:bg-accent disabled:opacity-40" style={nativeDensity().settings.row} onChange={() => choose(o().value)}>
          <Text class="flex-1 min-w-0" style={{ ...settingsType('label'), color: settingsPalette().label }}>{t(o().title)}</Text>
          <SettingsCheckMark selected={selected(o().value)} />
        </Radio></SettingsRow>}</Each>
      </RadioGroup>
    </If>
  </View>;
}

/** Web's exact row phases, with native transitions and persistent row geometry.
 * The field owns one clock shared by both cards, never a timer per row. The
 * preview is a recessed fill without a border; the chosen mode tints its marks. */
function PreferenceRenderPreview(props: { mode: string; phase: number; animate: boolean; selected: boolean }) {
  const progress = (i: number) => { if (props.mode !== 'live') return 92; const e = props.phase - i * 3; return e <= 0 ? 0 : e === 1 ? 42 : e === 2 ? 68 : 92; };
  const visible = (i: number) => props.mode === 'live' ? progress(i) > 0 : props.phase >= (i + 1) * 3;
  const mark = () => props.selected ? settingsPalette().accentLine : settingsPalette().insetLine;
  return <View testID={`settings-preference-preview-${props.mode}`} accessible={false} class={platform?.desktop === true ? 'flex-col w-full' : 'flex-col'} style={{ ...nativeDensity().settings.preview, backgroundColor: settingsPalette().inset }}>
    <Each of={[0, 1, 2]}>{i => <View testID={`settings-preference-preview-${props.mode}-row-${i()}`} class="flex-row items-center gap-2" style={{ height: 8, opacity: visible(i()) ? 1 : 0, transform: [{ translateY: visible(i()) ? 0 : 4 }], transitionProperty: 'opacity, transform', transitionDuration: props.animate ? 300 : 0, transitionTimingFunction: 'ease' }}>
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: mark() }} />
      <View class="flex-1"><View testID={`settings-preference-preview-${props.mode}-line-${i()}`} style={{ height: 6, borderRadius: 3, backgroundColor: mark(), width: `${progress(i())}%`, transitionProperty: 'width', transitionDuration: props.animate ? 300 : 0, transitionTimingFunction: 'ease' }} /></View>
    </View>}</Each>
  </View>;
}
