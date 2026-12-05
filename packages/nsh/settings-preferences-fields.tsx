import { effect, lifecycle, reduceMotion, signal, Text, token, View } from 'nsh';
import { Button, Radio, RadioGroup } from 'nsh/base';
import { t } from './i18n';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { nativeDensity } from './appearance';
import {
  SettingsCheckMark, SettingsRow, SettingsSelectionMark, settingsPalette, settingsSegmentedOption, settingsSegmentedText, settingsSegmentedTrack, settingsType,
} from './settings-controls';

export type PreferenceChoiceField = Readonly<{
  key: string;
  title: I18nKey;
  options?: readonly Readonly<{ value: string; title: I18nKey }>[];
}>;

export function hasPreferenceChoicePresentation(key: string): boolean {
  return key === 'chatRenderMode' || key === 'messageStreamTransport' || key === 'diffLayoutPreference' || key === 'fileEditorKeymap';
}

export function SettingsPreferenceSegments(props: {
  label: string;
  value: unknown;
  items: readonly { value: string; title: string }[];
  disabled?: boolean;
  testID?: string;
  onChange: (value: string) => void;
}) {
  return <RadioGroup accessibilityLabel={props.label} class="flex-row justify-end min-w-0"
    style={settingsSegmentedTrack({ disabled: props.disabled })}>
    <Each of={props.items}>{item => <Radio testID={props.testID ? `${props.testID}-${item().value}` : undefined}
      checked={props.value === item().value} accessibilityLabel={item().title} disabled={props.disabled}
      class="items-center justify-center"
      style={settingsSegmentedOption(props.value === item().value)}
      focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('ring') }}
      onChange={() => { if (!props.disabled && props.value !== item().value) props.onChange(item().value); }}>
      <Text style={settingsSegmentedText(props.value === item().value)}>{item().title}</Text>
    </Radio>}</Each>
  </RadioGroup>;
}

/** The page owns the group and search target. Values remain owner authority. */
export function SettingsPreferenceChoiceField(props: {
  field: PreferenceChoiceField;
  value: unknown;
  disabled?: boolean;
  active?: boolean;
  previewVisible?: boolean;
  separated?: boolean;
  onChange: (value: string) => void;
}) {
  const previewTick = signal(0);
  const animatePreview = () => props.field.key === 'chatRenderMode' && props.active === true && props.previewVisible !== false && lifecycle() === 'active' && !reduceMotion();
  effect(() => {
    if (!animatePreview()) return;
    let current = true;
    const timer = setInterval(() => {
      if (current && animatePreview()) previewTick.set((previewTick() + 1) % 24);
    }, 420);
    return () => { current = false; clearInterval(timer); };
  });
  const choose = (value: string) => {
    if (!props.disabled && props.field.options?.some(option => option.value === value)) props.onChange(value);
  };
  const description = () => {
    const selected = props.field.options?.find(option => option.value === props.value);
    if (selected?.value === 'auto') return t('settings.yuri.visual.option.messageTransport.auto.description');
    if (selected?.value === 'ws') return t('settings.yuri.visual.option.messageTransport.ws.description');
    if (selected?.value === 'sse') return t('settings.yuri.visual.option.messageTransport.sse.description');
    return '';
  };
  const selected = (value: string) => props.value === value;
  return <View testID={`settings-preference-${props.field.key}`} class="flex-col min-w-0">
    <If when={props.field.key === 'fileEditorKeymap'}>
      <SettingsRow label={t(props.field.title)} separated={props.separated}>
      <View accessible={false} role="radiogroup" accessibilityLabel={t(props.field.title)}>
      <RadioGroup class="flex-row justify-end" style={settingsSegmentedTrack({ disabled: props.disabled })}>
        <Each of={props.field.options ?? []}>{option => <Radio
          testID={`settings-preference-fileEditorKeymap-${option().value}`}
          checked={selected(option().value)} disabled={props.disabled}
          accessibilityLabel={t(option().title)}
          class="items-center justify-center"
          style={settingsSegmentedOption(selected(option().value))}
          focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('ring') }}
          onChange={() => choose(option().value)}>
          <Text style={settingsSegmentedText(selected(option().value))}>{t(option().title)}</Text>
        </Radio>}</Each>
      </RadioGroup>
      </View>
      </SettingsRow>
    </If>
    <If when={props.field.key === 'chatRenderMode'}>
      <View accessible={false} role="radiogroup" accessibilityLabel={t('settings.yuri.visual.section.chatRenderModeAria')} class="flex-col">
        <Each of={props.field.options ?? []}>{(option, index) => <SettingsRow layout="flush" separated={index() > 0}><Button
          testID={`settings-preference-chatRenderMode-${option().value}`}
          role="radio" selected={selected(option().value)}
          accessibilityLabel={t(option().title)} disabled={props.disabled}
          class="flex-col active:bg-accent focus:bg-accent disabled:opacity-40"
          style={nativeDensity().settings.option}
          onPress={() => choose(option().value)}>
          <View accessible={false} class="flex-row items-center" style={{ gap: nativeDensity().settings.option.gap }}>
            <Text class="flex-1 min-w-0" style={{ ...settingsType('label'), fontWeight: '600', color: settingsPalette().label }}>{t(option().title)}</Text>
            <SettingsSelectionMark selected={selected(option().value)} />
          </View>
          <PreferenceRenderPreview mode={option().value} selected={selected(option().value)} phase={reduceMotion() ? 9 : previewTick() % 12} animate={animatePreview()} />
        </Button></SettingsRow>}</Each>
      </View>
    </If>
    <If when={props.field.key === 'messageStreamTransport'}>
      <SettingsRow layout="stacked">
        <View accessible={false} role="radiogroup" accessibilityLabel={t(props.field.title)} class="flex-row"
          style={settingsSegmentedTrack({ fill: true, disabled: props.disabled })}>
          <Each of={props.field.options ?? []}>{option => <Button
            testID={`settings-preference-messageStreamTransport-${option().value}`}
            role="radio" selected={selected(option().value)}
            accessibilityLabel={t(option().title)} disabled={props.disabled}
            class="items-center justify-center"
            style={settingsSegmentedOption(selected(option().value), { fill: true })}
            onPress={() => choose(option().value)}><Text style={settingsSegmentedText(selected(option().value))}>{t(option().title)}</Text></Button>}</Each>
        </View>
        <If when={!!description()}><Text testID="settings-preference-messageStreamTransport-description" style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{description()}</Text></If>
      </SettingsRow>
    </If>
    <If when={props.field.key === 'diffLayoutPreference'}>
      <RadioGroup accessibilityLabel={t('settings.yuri.visual.section.diffLayoutAria')} class="flex-col">
        <Each of={props.field.options ?? []}>{(option, index) => <SettingsRow layout="flush" separated={index() > 0}><Radio
          testID={`settings-preference-diffLayoutPreference-${option().value}`}
          checked={selected(option().value)} disabled={props.disabled}
          accessibilityLabel={t('settings.yuri.visual.field.diffLayoutAria', { option: t(option().title) })}
          class="flex-row items-center active:bg-accent focus:bg-accent disabled:opacity-40"
          style={nativeDensity().settings.row}
          onChange={() => choose(option().value)}>
          <Text class="flex-1 min-w-0" style={{ ...settingsType('label'), color: settingsPalette().label }}>{t(option().title)}</Text>
          <SettingsCheckMark selected={selected(option().value)} />
        </Radio></SettingsRow>}</Each>
      </RadioGroup>
    </If>
  </View>;
}

/** Web's exact row phases, with native transitions and persistent row geometry.
 * The field owns one clock shared by both cards, never a timer per row. The
 * preview is a recessed fill without a border; the chosen mode tints its marks. */
function PreferenceRenderPreview(props: { mode: string; phase: number; animate: boolean; selected: boolean }) {
  const progress = (index: number) => {
    if (props.mode !== 'live') return 92;
    const elapsed = props.phase - index * 3;
    return elapsed <= 0 ? 0 : elapsed === 1 ? 42 : elapsed === 2 ? 68 : 92;
  };
  const visible = (index: number) => props.mode === 'live' ? progress(index) > 0 : props.phase >= (index + 1) * 3;
  const mark = () => props.selected ? settingsPalette().accentLine : settingsPalette().insetLine;
  return <View testID={`settings-preference-preview-${props.mode}`} accessible={false} class="flex-col"
    style={{ ...nativeDensity().settings.preview, marginTop: nativeDensity().settings.option.gap, backgroundColor: settingsPalette().inset }}>
    <Each of={[0, 1, 2]}>{index => <View testID={`settings-preference-preview-${props.mode}-row-${index()}`} class="flex-row items-center gap-2" style={{ height: 8, opacity: visible(index()) ? 1 : 0, transform: [{ translateY: visible(index()) ? 0 : 4 }], transitionProperty: 'opacity, transform', transitionDuration: props.animate ? 300 : 0, transitionTimingFunction: 'ease' }}>
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: mark() }} />
      <View class="flex-1"><View testID={`settings-preference-preview-${props.mode}-line-${index()}`} style={{ height: 6, borderRadius: 3, backgroundColor: mark(), width: `${progress(index())}%`, transitionProperty: 'width', transitionDuration: props.animate ? 300 : 0, transitionTimingFunction: 'ease' }} /></View>
    </View>}</Each>
  </View>;
}
