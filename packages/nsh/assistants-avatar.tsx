import { effect, Image, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { assistantAvatarSvg } from '../ui/src/lib/assistant-avatar/engine';
import { AVATAR_COLORS, AVATAR_PICKER_SHAPES, createRandomAssistantAvatarSeed, encodeAssistantAvatar, resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { t } from './i18n';
import { id } from './model';
import { Icon } from './Icon';
import { createTimeout } from './kit';
import { SettingsGroup, SettingsRow, settingsAction } from './settings-controls';

const avatarUri = (seed: string) => 'data:image/svg+xml,' + encodeURIComponent(assistantAvatarSvg(seed));

export function AssistantAvatarPicker(props: { seed: string; disabled: boolean; onChange: (value: string) => void }) {
  const recipe = () => resolveAssistantAvatar(props.seed), thumbnails = signal<Record<string, string>>({}), timer = createTimeout();
  effect(() => {
    const saved = resolveAssistantAvatar(props.seed);
    const work = [
      ...AVATAR_PICKER_SHAPES.map(shape => ({ key: `shape-${shape}`, seed: encodeAssistantAvatar({ ...saved, shape }) })),
      ...AVATAR_COLORS.map(color => ({ key: `color-${color}`, seed: encodeAssistantAvatar({ ...saved, color }) })),
    ];
    let index = 0;
    thumbnails.set({});
    const step = () => timer.schedule(() => {
      if (index >= work.length) return;
      const item = work[index++];
      thumbnails.set({ ...thumbnails(), [item.key]: avatarUri(item.seed) });
      if (index < work.length) step();
    }, 16);
    step();
    return timer.clear;
  });
  return <SettingsGroup label={t('assistants.avatar.title')}>
    <SettingsRow layout="stacked"><View class="flex-row items-center justify-between gap-3">
      <Image src={avatarUri(props.seed)} style={{ width: 44, height: 44 }} />
      <Button class={`${settingsAction} flex-row gap-2`} disabled={props.disabled} onPress={() => props.onChange(createRandomAssistantAvatarSeed(id().replace(/_/g, '-')))}><Icon name="refresh" size={16} /><Text class="text-foreground">{t('assistants.settings.randomAvatar')}</Text></Button>
    </View></SettingsRow>
    <SettingsRow layout="stacked" separated>
      <View class="flex-row flex-wrap gap-3 justify-center"><Each of={AVATAR_PICKER_SHAPES}>{shape => <Button class="w-14 h-14 rounded-xl items-center justify-center selected:bg-accent" selected={recipe().shape === shape()} disabled={props.disabled} accessibilityLabel={t(`assistants.avatar.shape.${shape()}`)} onPress={() => props.onChange(encodeAssistantAvatar({ ...recipe(), shape: shape() }))}><If when={!!thumbnails()[`shape-${shape()}`]}><Image src={thumbnails()[`shape-${shape()}`]} style={{ width: 32, height: 32 }} /></If></Button>}</Each></View>
      <View class="flex-row flex-wrap gap-2 justify-center"><Each of={AVATAR_COLORS}>{color => <Button class="w-10 h-10 rounded-full items-center justify-center selected:bg-accent" disabled={props.disabled} selected={recipe().color === color()} accessibilityLabel={t(`assistants.avatar.color.${color()}`)} onPress={() => props.onChange(encodeAssistantAvatar({ ...recipe(), color: color() }))}><If when={!!thumbnails()[`color-${color()}`]}><Image src={thumbnails()[`color-${color()}`]} style={{ width: 24, height: 24 }} /></If></Button>}</Each></View>
    </SettingsRow>
  </SettingsGroup>;
}
