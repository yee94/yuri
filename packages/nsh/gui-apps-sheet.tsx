import { mobilePressClass } from './mobile-press-motion';
import { cleanup, computed, host, Image, nativeComponent, platform, safeArea, Scroll, Text, token, View } from 'nsh';
import { Button } from 'nsh/base';
import { createStore } from './kit/store';
import { iconSpriteData } from '../ui/src/components/icon/sprite';
import type { GuiApp, GuiAppsController } from './gui-apps';
import { Icon } from './Icon';
import { t } from './i18n';
import { NativeSheet } from './native-sheet';
import { OuterHeaderAction } from './outer-header';
import { nativeChatTextStyle } from './appearance';
import { NativeFilePreviewUnavailable } from './file-preview-unavailable';
import { record } from './model';
import { native } from './runtime';
import { wideLayout } from './wide-layout';

type IconName = keyof typeof iconSpriteData;
// Mirrors guiPluginIcon; its shared Web module uses an alias the native bundle cannot resolve.
const iconAliases: Record<string, IconName> = { globe: 'global', server: 'server', 'circle-check': 'checkbox-circle', 'circle-x': 'close-circle', 'window-analytics': 'bar-chart-box' };
const appIcon = (name?: string): IconName => !name ? 'window' : Object.hasOwn(iconAliases, name) ? iconAliases[name] : Object.hasOwn(iconSpriteData, name) ? name as IconName : 'window';

export const GuiAppsButton = (props: { apps: GuiAppsController; disabled?: boolean }) => (
  <If when={props.apps.entryVisible()}><OuterHeaderAction testID="projects-open-gui-apps" accessibilityLabel={t('guiPlugins.apps')} disabled={props.disabled} onPress={props.apps.show}><Icon name="apps-2-ai" size={20} /></OuterHeaderAction></If>
);

/** Mirrors the native page placeholder drawn by the iOS/Android GUI preview bridges. */
function appsLoadingArtwork() {
  const muted = token('muted-foreground'), fill = token('muted');
  const tile = (x: number, y: number, solid = false) => solid
    ? `<rect x="${x}" y="${y}" width="30" height="30" rx="9" fill="${muted}" opacity=".35"/>`
    : `<rect x="${x + 0.75}" y="${y + 0.75}" width="28.5" height="28.5" rx="8.25" fill="${fill}" stroke="${muted}" stroke-width="1.5" opacity=".7"/>`;
  return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96" fill="none">${tile(14, 14)}${tile(52, 14)}${tile(14, 52)}${tile(52, 52, true)}</svg>`);
}

export function GuiAppsLoading(props: { testID?: string; label?: string } = {}) {
  const label = () => props.label ?? t('guiPlugins.loading');
  return <View testID={props.testID ?? 'gui-apps-loading'} role="progressbar" accessibilityLabel={label()} class="min-h-60 flex-1 items-center justify-center px-6 py-4">
    <Image testID="gui-apps-loading-artwork" accessible={false} src={appsLoadingArtwork()} style={{ width: 96, height: 96 }} />
    <Text class="mt-4 text-center text-muted-foreground" style={nativeChatTextStyle('uiLabel')}>{label()}</Text>
  </View>;
}

export function GuiAppsSheet(props: { apps: GuiAppsController }) {
  const phase = () => props.apps.state().phase;
  const cards = computed(() => { const s = props.apps.state(); return s.phase === 'ready' ? Array.from({ length: Math.ceil(s.apps.length / 2) }, (_, i) => s.apps.slice(i * 2, i * 2 + 2) as GuiApp[]) : []; });
  return <Each of={props.apps.catalog() ? [props.apps.catalog()!] : []}>{entry => {
    const catalog = entry();
    return <NativeSheet testID="gui-apps-sheet" open={props.apps.sheetOpen()} popupClass="bg-background" accessibilityLabel={t('guiPlugins.apps')} grabberAccessibilityLabel={t('guiPlugins.resize')}
      detents={[0.5, 0.98]} onOpen={() => props.apps.onSheetOpened(catalog)} onOpenChange={e => { if (!e.open) props.apps.dismiss(catalog); }} onClose={() => { void props.apps.onSheetClosed(catalog); }}>
      <If when={phase() === 'loading'}><GuiAppsLoading /></If>
      <If when={phase() === 'error' || (phase() === 'ready' && !cards().length)}>
        <NativeFilePreviewUnavailable testID={phase() === 'error' ? 'gui-apps-error' : 'gui-apps-empty'} error={phase() === 'error'} alignTop={platform.os === 'android'}
          message={t(phase() === 'error' ? 'guiPlugins.error' : 'guiPlugins.mobile.noApps')} retry={phase() === 'error' ? () => props.apps.retry(catalog) : undefined} retryTestID="gui-apps-retry" retryLabel={t('guiPlugins.mobile.retry')} />
      </If>
      <If when={cards().length > 0}>
        <Scroll testID="gui-apps-list" class="flex-1" contentStyle={{ padding: 16, paddingBottom: 16 + safeArea().bottom, gap: 12 }}>
          <Each of={cards()}>{row => <View class="flex-row items-stretch gap-3">
            <Each of={row()}>{app => <Button testID={`gui-app-${app().key}`} class={`flex-1 min-w-0 flex-col items-start gap-4 rounded-2xl p-4 bg-secondary ${mobilePressClass('card')}`} accessibilityLabel={app().title} onPress={() => props.apps.choose(catalog, app().key)}>
              <Icon name={appIcon(app().icon)} size={32} /><Text class="w-full text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), numberOfLines: 2 }}>{app().title}</Text>
            </Button>}</Each>
            <If when={row().length === 1}><View class="flex-1 min-w-0" /></If>
          </View>}</Each>
        </Scroll>
      </If>
    </NativeSheet>;
  }}</Each>;
}

export const GuiPreviewContent = nativeComponent<{ ticket: string }>('yuri.gui.previewContent', { props: ['ticket'] });

export function AndroidGuiPreviewSheet() {
  const [state, setState] = createStore({ ticket: null as string | null, open: false, file: false });
  cleanup(host.on('plugins.preview.sheet', value => {
    const e = record(value), id = e.ticket;
    if (typeof id !== 'string' || typeof e.inlineOwner === 'string') return;
    if (e.open === true) setState({ file: e.file === true, ticket: id, open: true });
    else if (e.open === false && state.ticket() === id) setState('open', false);
  }));
  return <Each of={state.ticket() ? [state.ticket()!] : []}>{entry => {
    const id = entry(), close = () => { if (state.ticket() === id) setState('open', false); };
    return <NativeSheet testID="gui-preview-sheet" open={state.open()} detents={wideLayout() ? [0.94] : [0.85]} viewportDetents={wideLayout()} wideSize="expanded" popupClass="bg-background overflow-hidden" accessibilityLabel={t('guiPlugins.title')} grabberAccessibilityLabel={t('guiPlugins.resize')}
      onOpenChange={e => { if (!e.open) close(); }} onClose={() => { if (state.ticket() === id) setState({ open: false, ticket: null }); void native('plugins.preview.sheetClosed', { ticket: id }).catch(() => {}); }}>
      <View class="flex-1">
        <If when={!state.file()}><View class="flex-row justify-end px-3"><Button testID="gui-preview-close" class={`min-h-11 min-w-11 items-center justify-center ${mobilePressClass('icon')}`} accessibilityLabel={t('guiPlugins.close')} onPress={close}><Icon name="close" size={18} /></Button></View></If>
        <GuiPreviewContent ticket={id} class="flex-1" />
      </View>
    </NativeSheet>;
  }}</Each>;
}
