import { cleanup, computed, Image, openUrl, Overlay, Scroll, signal, Text, View, windowSize, type JSX } from 'nsh';
import { Button, Input } from 'nsh/base';
import appIcon from './assets/brand/yuri-b-icon-light.svg';
import { assistantQRSvg } from './assistants-qr';
import { noticeSurfaceStyle } from './error-notice';
import { Icon } from './Icon';
import { t } from './i18n';
import { SettingsActionButton, settingsPalette, settingsType } from './settings-controls';

import { swarmCover } from './swarm-cover';

export function SyncIntro(props: { compact?: boolean; optional?: boolean }) {
  const palette = () => settingsPalette();
  const src = computed(() => swarmCover(palette()));
  return <View style={{ alignItems: 'center', gap: 8 }}>
    <Image testID="swarm-sync-art" accessible={false} src={src()} style={{ width: '100%', maxWidth: props.compact ? 370 : 530, aspectRatio: 600 / 260 }} />
    <Text style={{ ...settingsType('label'), fontSize: props.compact || windowSize().width < 480 ? 21 : 25, lineHeight: 32, fontWeight: '600', textAlign: 'center', color: palette().label }}>
      {t('settings.swarm.login.headline')}
    </Text>
    <Text style={{ ...settingsType('label'), textAlign: 'center', color: palette().secondaryLabel }}>
      {t(props.optional ? 'settings.swarm.login.optional' : 'settings.swarm.login.summary')}
    </Text>
  </View>;
}

export const mobileDownloadUrl = 'https://useyuri.top/#downloads';

export function SyncCopyField(props: { value: string; label: string; testID: string; disabled: boolean; copied?: boolean; copy: () => void }) {
  const p = settingsPalette;
  return <View class="flex-row items-center gap-2" style={{ paddingLeft: 12, paddingRight: 5, paddingVertical: 5, borderRadius: 12, backgroundColor: p().inset }}>
    <Input testID={`${props.testID}-input`} accessibilityLabel={props.label} value={props.value} readonly
      autoCorrect={false} autoCapitalize="none" autoComplete="off" class="flex-1 min-w-0 bg-transparent"
      style={{ height: 32, fontSize: 13, padding: 0, borderWidth: 0, color: p().label, textAlign: 'left' }} />
    <SettingsActionButton compact desktopPrimary testID={props.testID} disabled={props.disabled || !props.value}
      label={t(props.copied ? 'settings.swarm.account.copiedToast' : 'settings.swarm.login.copy')} onPress={props.copy} />
  </View>;
}

export function MobileDownloadHint() {
  const p = settingsPalette;
  const failed = signal(false);
  const downloadQr = 'data:image/svg+xml,' + encodeURIComponent(assistantQRSvg(mobileDownloadUrl));
  return <Button testID="swarm-mobile-download" class="flex-row items-center gap-2 active:opacity-70"
    style={{ paddingHorizontal: 10, paddingVertical: 9, borderRadius: 14, backgroundColor: p().searchFill }}
    onPress={async () => { failed.set(!await openUrl(mobileDownloadUrl).then(r => r.opened).catch(() => false)); }}>
    <Image testID="swarm-mobile-app-icon" accessible={false} src={appIcon} style={{ width: 56, height: 56 }} />
    <View class="flex-1 min-w-0" style={{ gap: 3 }}>
      <Text style={{ ...settingsType('label'), fontWeight: '600', color: p().label }}>{t('settings.swarm.login.noApp')}</Text>
      <View class="flex-row items-center gap-3">
        <Each of={['iOS', 'Android']} key={name => name}>{name => <View class="flex-row items-center gap-1">
          <Icon name={name() === 'iOS' ? 'device-apple' : 'device-android'} size={14} color={p().secondaryLabel} />
          <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>{name()}</Text>
        </View>}</Each>
      </View>
      <View class="flex-row items-center gap-1">
        <Text style={{ ...settingsType('helper'), flexShrink: 1, color: p().accent }}>{failed() ? mobileDownloadUrl : t('settings.swarm.login.download')}</Text>
        <Icon name="arrow-right-up" size={13} color={p().accent} />
      </View>
    </View>
    <Image testID="swarm-mobile-download-qr" accessibilityLabel={t('settings.swarm.login.download')}
      src={downloadQr} fadeDuration={0} style={{ width: 66, height: 66, borderRadius: 6 }} />
  </Button>;
}

export function SyncDialog(props: { title: string; testID: string; close?: () => void; closeTestID?: string; children: JSX.Element; footer?: JSX.Element }) {
  const fill = { position: 'absolute' as const, top: 0, bottom: 0, left: 0, right: 0 };
  return <Overlay margin={0} style={fill} onCancel={() => props.close?.()}>
    <View class="flex-1 items-center justify-center" style={{ padding: 18 }}>
      <View accessible={false} class="bg-black/40" style={fill} onPress={() => props.close?.()} />
      <View role="dialog" testID={props.testID} accessibilityLabel={props.title}
        style={{ ...noticeSurfaceStyle(20), width: '100%', maxWidth: 380, padding: 20, gap: 14 }}>
        <View class="flex-row items-center gap-2">
          <Text class="flex-1" style={{ ...settingsType('label'), fontSize: 17, fontWeight: '600', color: settingsPalette().label }}>{props.title}</Text>
          <If when={!!props.close}>
            <Button testID={props.closeTestID ?? 'swarm-invite-close'} accessibilityLabel={t('dialog.common.actions.close')} onPress={() => props.close?.()}
              class="items-center justify-center rounded-full active:opacity-70" style={{ width: 28, height: 28, backgroundColor: settingsPalette().inset }}>
              <Icon name="close" size={15} color={settingsPalette().label} />
            </Button>
          </If>
        </View>
        <Scroll style={{ maxHeight: Math.max(160, windowSize().height - (props.footer ? 200 : 152)) }} contentStyle={{ gap: 14 }} keyboardShouldPersistTaps="always">
          {props.children}
        </Scroll>
        {props.footer}
      </View>
    </View>
  </Overlay>;
}

const tandemGuide = 'https://github.com/yee94/tandem/blob/main/directory-host/README.md';

export function SyncLoginHelp(props: { desktop: boolean; unavailable: boolean; active: boolean; onError: (message: string) => void; trial?: () => void; busy: boolean }) {
  const expanded = signal(props.unavailable);
  const p = () => settingsPalette();
  let mounted = true;
  cleanup(() => { mounted = false; });
  async function openGuide() {
    if (!props.active) return;
    const opened = await openUrl(tandemGuide).then(result => result.opened).catch(() => false);
    if (!opened && mounted && props.active) props.onError(t('settings.view.unavailable.description'));
  }
  return <If when={props.desktop} else={() => <View style={{ paddingHorizontal: 14 }}>
    <View class="flex-row flex-wrap items-center justify-between">
      <If when={!!props.trial}>
        <Button testID="swarm-sync-trial" disabled={props.busy} class="py-2 active:opacity-70 disabled:opacity-40" onPress={() => props.trial?.()}>
          <Text style={{ ...settingsType('label'), fontWeight: '600', color: p().accent }}>{t(props.busy ? 'common.loading' : 'settings.swarm.login.trial')}</Text>
        </Button>
      </If>
      <Button testID="swarm-sync-help" class="self-start flex-row items-center gap-1 py-2 active:opacity-70"
        accessibilityState={{ expanded: expanded() }} onPress={() => expanded.set(!expanded())}>
        <Text style={{ ...settingsType('helper'), color: p().accent }}>{t('settings.swarm.login.help')}</Text>
        <Icon name={expanded() ? 'arrow-down-s' : 'arrow-right-s'} color={p().accent} size={14} />
      </Button>
    </View>
    <If when={expanded()}>
      <View style={{ gap: 6 }}>
        <Text style={{ ...settingsType('helper'), lineHeight: 19, color: p().label }}>{t('settings.swarm.login.format')}</Text>
        <Text style={{ ...settingsType('helper'), lineHeight: 19, color: p().label }}>{t('settings.swarm.login.source')}</Text>
        <Text style={{ ...settingsType('helper'), lineHeight: 19, color: p().secondaryLabel }}>{t('settings.swarm.login.first')}</Text>
        <Button testID="swarm-sync-self-host" class="self-start flex-row items-center gap-1 py-2 active:opacity-70" onPress={() => { void openGuide(); }}>
          <Icon name="github-fill" size={14} color={p().accent} />
          <Text style={{ ...settingsType('helper'), color: p().accent }}>{t('settings.swarm.login.selfHost')}</Text>
        </Button>
      </View>
    </If>
  </View>}>
  <Button testID="swarm-sync-self-host" accessibilityLabel={t('settings.swarm.login.selfHost')}
    class="self-start flex-row items-center gap-1 active:opacity-70" style={{ maxWidth: '100%', paddingHorizontal: 14, paddingTop: 9, paddingBottom: 3 }}
    onPress={() => { void openGuide(); }}>
    <Text style={{ ...settingsType('helper'), lineHeight: 19, flexShrink: 1, color: p().secondaryLabel }}>{t('settings.swarm.login.recommendation')}</Text>
    <Icon name="arrow-right-up" size={13} color={p().secondaryLabel} />
  </Button>
  </If>;
}

export function SyncSecurity() {
  const palette = () => settingsPalette();
  return <View testID="swarm-sync-security" style={{ gap: 8, paddingHorizontal: 12 }}>
    {(['encryption', 'approval'] as const).map(key => (
      <View class="flex-row" style={{ gap: 9 }}>
        <View style={{ paddingTop: 2 }}><Icon name={key === 'encryption' ? 'shield-keyhole' : 'shield-check'} size={16} color={palette().secondaryLabel} /></View>
        <Text class="flex-1" style={{ ...settingsType('helper'), lineHeight: 19, color: palette().secondaryLabel }}>{t(`settings.swarm.login.${key}`)}</Text>
      </View>
    ))}
  </View>;
}
