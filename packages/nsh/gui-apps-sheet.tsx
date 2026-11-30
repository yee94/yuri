import { colorScheme, computed, platform, reduceMotion, Scroll, Text, token, View } from 'nsh';
import { Button } from 'nsh/base';
import { iconSpriteData } from '../ui/src/components/icon/sprite';
import type { GuiApp, GuiAppsController } from './gui-apps';
import { Icon } from './Icon';
import { t } from './i18n';
import { NativeSheet } from './native-sheet';
import { projectHomeControl } from './projects-presentation';
import { nativeChatTextStyle } from './appearance';

type IconName = keyof typeof iconSpriteData;

// Mirrors guiPluginIcon; its shared Web module uses an alias the native bundle cannot resolve.
const iconAliases: Record<string, IconName> = {
  globe: 'global', server: 'server', 'circle-check': 'checkbox-circle', 'circle-x': 'close-circle', 'window-analytics': 'bar-chart-box',
};

function appIcon(name?: string): IconName {
  if (!name) return 'window';
  if (Object.hasOwn(iconAliases, name)) return iconAliases[name];
  return Object.hasOwn(iconSpriteData, name) ? name as IconName : 'window';
}

export function GuiAppsButton(props: { apps: GuiAppsController; disabled?: boolean }) {
  const systemGlass = platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  return <If when={props.apps.entryVisible()}>
    <Button testID="projects-open-gui-apps" class="w-10 h-10 rounded-full items-center justify-center"
      style={systemGlass ? { glassEffect: 'regular' } : projectHomeControl(colorScheme() === 'dark')}
      accessibilityLabel={t('guiPlugins.apps')} disabled={props.disabled} onPress={props.apps.show}>
      <Icon name="apps-2-ai" size={20} />
    </Button>
  </If>;
}

function GuiAppCard(props: { app: GuiApp; onSelect: (key: string) => void }) {
  return <Button testID={`gui-app-${props.app.key}`} class="flex-1 min-w-0 flex-col items-start gap-4 rounded-2xl p-4 bg-secondary active:opacity-80"
    accessibilityLabel={props.app.title} onPress={() => props.onSelect(props.app.key)}>
    <Icon name={appIcon(props.app.icon)} size={32} />
    <Text class="w-full text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), numberOfLines: 2 }}>{props.app.title}</Text>
  </Button>;
}

export function GuiAppsSheet(props: { apps: GuiAppsController }) {
  const cards = computed(() => {
    const state = props.apps.state();
    if (state.phase !== 'ready') return [];
    const rows: GuiApp[][] = [];
    for (let index = 0; index < state.apps.length; index += 2) rows.push(state.apps.slice(index, index + 2));
    return rows;
  });
  const phase = () => props.apps.state().phase;
  return <Each of={props.apps.catalog() ? [props.apps.catalog()!] : []}>{entry => {
    const catalog = entry();
    return <NativeSheet testID="gui-apps-sheet" open={props.apps.sheetOpen()} popupClass="bg-background"
      detents={[.5, .98]} onOpen={() => props.apps.onSheetOpened(catalog)}
      onOpenChange={event => { if (!event.open) props.apps.dismiss(catalog); }}
      onClose={() => { void props.apps.onSheetClosed(catalog); }}>
      <Text role="header" class="px-4 pb-2 text-lg font-semibold text-foreground">{t('settings.page.plugins.title')}</Text>
      <If when={phase() === 'loading'}>
        <View testID="gui-apps-loading" role="progressbar" accessibilityLabel={t('guiPlugins.loading')}
          class="min-h-40 flex-row items-center justify-center gap-2 px-4">
          <View class={reduceMotion() ? undefined : 'animate-spin'}><Icon name="loader-4" size={16} color={token('muted-foreground')} /></View>
          <Text class="text-sm text-muted-foreground">{t('guiPlugins.loading')}</Text>
        </View>
      </If>
      <If when={phase() === 'error' || (phase() === 'ready' && cards().length === 0)}>
        <View class="min-h-40 items-center justify-center gap-3 px-4">
          <Text testID={phase() === 'error' ? 'gui-apps-error' : 'gui-apps-empty'} role={phase() === 'error' ? 'alert' : undefined}
            class="text-sm text-muted-foreground text-center">{t(phase() === 'error' ? 'guiPlugins.error' : 'guiPlugins.mobile.noApps')}</Text>
          <If when={phase() === 'error'}>
            <Button testID="gui-apps-retry" class="min-h-9 items-center justify-center rounded-xl bg-secondary px-4 py-2 active:opacity-80"
              onPress={() => props.apps.retry(catalog)}><Text class="text-sm text-foreground">{t('guiPlugins.mobile.retry')}</Text></Button>
          </If>
        </View>
      </If>
      <If when={cards().length > 0}>
        <Scroll testID="gui-apps-list" class="flex-1" contentStyle={{ padding: 16, gap: 12 }}>
          <Each of={cards()}>{row => <View class="flex-row items-stretch gap-3">
            <Each of={row()}>{app => <GuiAppCard app={app()} onSelect={key => props.apps.choose(catalog, key)} />}</Each>
            <If when={row().length === 1}><View class="flex-1 min-w-0" /></If>
          </View>}</Each>
        </Scroll>
      </If>
    </NativeSheet>;
  }}</Each>;
}
