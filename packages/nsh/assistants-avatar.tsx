import { computed, context, effect, Image, platform, signal, Text, View, type JSX } from 'nsh';
import { Button } from 'nsh/base';
import { assistantAvatarPigment, assistantAvatarSvg } from '../ui/src/lib/assistant-avatar/engine';
import { AVATAR_COLORS, AVATAR_PICKER_SHAPES, createRandomAssistantAvatarSeed, encodeAssistantAvatar, resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { AssistantAvatar } from './assistants-avatar-live';
import { DESKTOP_BTN_TRANSITION, DESKTOP_SOLID_ACTIVE_STYLE } from './desktop-motion';
import { desktopPalette } from './desktop-theme';
import { t } from './i18n';
import { id, type Row } from './model';
import { Icon } from './Icon';
import { SettingsGroup, SettingsRow, settingsAction } from './settings-controls';

const assistantAvatarDirtyContext = typeof context === 'function' ? context<(() => void) | null>(null) : null;

/** Optional desktop settings hook so picking an avatar shape/color marks the editor dirty. */
export function AssistantAvatarDirtyProvider(props: { onDirty: () => void; children?: JSX.Element }): JSX.Element {
  if (!assistantAvatarDirtyContext) return (props.children ?? null) as JSX.Element;
  const Provider = assistantAvatarDirtyContext.Provider;
  return <Provider value={props.onDirty}>{props.children}</Provider>;
}

function DesktopAssistantAvatarPicker(props: { seed: string; disabled: boolean; onChange: (value: string) => void }) {
  const p = () => desktopPalette();
  const notifyDirty = assistantAvatarDirtyContext?.() ?? null;
  const recipe = computed(() => resolveAssistantAvatar(props.seed));
  const previewBot = computed<Row>(() => ({ id: 'avatar-picker-preview', avatarSeed: props.seed }));
  const shapeUris = computed(() => {
    const current = recipe();
    const map: Record<string, string> = {};
    for (const shape of AVATAR_PICKER_SHAPES) {
      map[shape] = 'data:image/svg+xml,' + encodeURIComponent(assistantAvatarSvg(encodeAssistantAvatar({ ...current, shape })));
    }
    return map;
  });
  const emit = (next: string) => {
    notifyDirty?.();
    props.onChange(next);
  };

  return (
    <SettingsGroup label={t('assistants.avatar.title')}>
      <SettingsRow layout="stacked">
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <AssistantAvatar bot={previewBot()} size={52} active interactive blinkOnMount />
          <Button
            disabled={props.disabled}
            accessibilityLabel={t('assistants.settings.randomAvatar')}
            style={{
              height: 28,
              paddingHorizontal: 10,
              borderRadius: 6,
              backgroundColor: 'transparent',
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
              cursor: props.disabled ? 'default' : 'pointer',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={() => emit(createRandomAssistantAvatarSeed(id().replace(/_/g, '-')))}
          >
            <Icon name="refresh" size={13} color={p().mutedForeground} />
            <Text style={{ fontSize: 12, color: p().mutedForeground }}>{t('assistants.settings.randomAvatar')}</Text>
          </Button>
        </View>
      </SettingsRow>
      <SettingsRow layout="stacked" separated>
        <View style={{ gap: 12, paddingVertical: 4, alignItems: 'center' }}>
          <View
            accessibilityLabel={t('assistants.avatar.shape')}
            style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, justifyContent: 'center' }}
          >
            <Each of={AVATAR_PICKER_SHAPES}>
              {shape => {
                const selected = () => recipe().shape === shape();
                return (
                  <Button
                    selected={selected()}
                    disabled={props.disabled}
                    accessibilityLabel={t(`assistants.avatar.shape.${shape()}`)}
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 8,
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor: selected() ? p().selection : 'transparent',
                      borderWidth: 2,
                      borderColor: selected() ? p().foreground : 'transparent',
                      cursor: props.disabled ? 'default' : 'pointer',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: selected() ? p().selection : p().hover }}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                    onPress={() => emit(encodeAssistantAvatar({ ...recipe(), shape: shape() }))}
                  >
                    <Image src={shapeUris()[shape()]} fadeDuration={0} style={{ width: 28, height: 28 }} />
                  </Button>
                );
              }}
            </Each>
          </View>
          <View
            accessibilityLabel={t('assistants.avatar.color')}
            style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, justifyContent: 'center' }}
          >
            <Each of={AVATAR_COLORS}>
              {color => {
                const selected = () => recipe().color === color();
                const pigment = () => assistantAvatarPigment(color());
                return (
                  <Button
                    selected={selected()}
                    disabled={props.disabled}
                    accessibilityLabel={t(`assistants.avatar.color.${color()}`)}
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 999,
                      alignItems: 'center',
                      justifyContent: 'center',
                      borderWidth: 2,
                      borderColor: selected() ? p().foreground : 'transparent',
                      cursor: props.disabled ? 'default' : 'pointer',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{
                      transform: [{ scale: 1.12 }],
                      borderColor: selected() ? p().foreground : p().mutedForeground,
                    }}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                    onPress={() => emit(encodeAssistantAvatar({ ...recipe(), color: color() }))}
                  >
                    <View
                      style={{
                        width: 20,
                        height: 20,
                        borderRadius: 999,
                        backgroundColor: pigment(),
                      }}
                    />
                  </Button>
                );
              }}
            </Each>
          </View>
        </View>
      </SettingsRow>
    </SettingsGroup>
  );
}

export function AssistantAvatarPicker(props: { seed: string; disabled: boolean; onChange: (value: string) => void }) {
  if (platform?.desktop === true) {
    return <DesktopAssistantAvatarPicker {...props} />;
  }
  const recipe = () => resolveAssistantAvatar(props.seed);
  const thumbnails = signal<Record<string, string>>({});
  effect(() => {
    const saved = resolveAssistantAvatar(props.seed);
    const work = [
      ...AVATAR_PICKER_SHAPES.map(shape => ({ key: `shape-${shape}`, seed: encodeAssistantAvatar({ ...saved, shape }) })),
      ...AVATAR_COLORS.map(color => ({ key: `color-${color}`, seed: encodeAssistantAvatar({ ...saved, color }) })),
    ];
    let alive = true, index = 0, timer: ReturnType<typeof setTimeout> | undefined;
    thumbnails.set({});
    const next = () => {
      timer = setTimeout(() => {
        if (!alive || index >= work.length) return;
        const item = work[index++];
        const uri = 'data:image/svg+xml,' + encodeURIComponent(assistantAvatarSvg(item.seed));
        if (!alive) return;
        thumbnails.set({ ...thumbnails(), [item.key]: uri });
        if (index < work.length) next();
      }, 16);
    };
    next();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  });
  const image = (seed: string, size: number) => <Image src={'data:image/svg+xml,' + encodeURIComponent(assistantAvatarSvg(seed))} style={{ width: size, height: size }} />;
  return <SettingsGroup label={t('assistants.avatar.title')}>
    <SettingsRow layout="stacked"><View class="flex-row items-center justify-between gap-3">
      {image(props.seed, 44)}
      <Button class={`${settingsAction} flex-row gap-2`} disabled={props.disabled} onPress={() => props.onChange(createRandomAssistantAvatarSeed(id().replace(/_/g, '-')))}><Icon name="refresh" size={16} /><Text class="text-foreground">{t('assistants.settings.randomAvatar')}</Text></Button>
    </View></SettingsRow>
    <SettingsRow layout="stacked" separated>
    <View class="flex-row flex-wrap gap-3 justify-center">
      <Each of={AVATAR_PICKER_SHAPES}>{shape => <Button class="w-14 h-14 rounded-xl items-center justify-center selected:bg-accent" selected={recipe().shape === shape()} disabled={props.disabled} accessibilityLabel={t(`assistants.avatar.shape.${shape()}`)} onPress={() => props.onChange(encodeAssistantAvatar({ ...recipe(), shape: shape() }))}><If when={!!thumbnails()[`shape-${shape()}`]}><Image src={thumbnails()[`shape-${shape()}`]} style={{ width: 32, height: 32 }} /></If></Button>}</Each>
    </View>
    <View class="flex-row flex-wrap gap-2 justify-center">
      <Each of={AVATAR_COLORS}>{color => <Button class="w-10 h-10 rounded-full items-center justify-center selected:bg-accent" disabled={props.disabled} selected={recipe().color === color()} accessibilityLabel={t(`assistants.avatar.color.${color()}`)} onPress={() => props.onChange(encodeAssistantAvatar({ ...recipe(), color: color() }))}><If when={!!thumbnails()[`color-${color()}`]}><Image src={thumbnails()[`color-${color()}`]} style={{ width: 24, height: 24 }} /></If></Button>}</Each>
    </View>
    </SettingsRow>
  </SettingsGroup>;
}
