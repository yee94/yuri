import { effect, host, platform, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { t } from './i18n';
import { createStore } from './kit';
import { SettingsSwitch } from './settings-controls';
import { desktopShowToast } from './desktop-state';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopGlassDividerColor,
  desktopGlassInsetFill,
  desktopPalette,
} from './desktop-theme';

export type DesktopRemoteDesktopStatus = {
  supported: boolean;
  enabled: boolean;
  screenRecording: 'granted' | 'denied' | 'unknown' | string;
  accessibility: boolean;
  helperAvailable: boolean;
  ready: boolean;
};

async function callRemoteDesktopStatus(): Promise<DesktopRemoteDesktopStatus> {
  return (await host.call('desktop.remoteDesktop.status', {})) as DesktopRemoteDesktopStatus;
}

async function callRemoteDesktopSetEnabled(enabled: boolean): Promise<DesktopRemoteDesktopStatus> {
  return (await host.call('desktop.remoteDesktop.setEnabled', { enabled })) as DesktopRemoteDesktopStatus;
}

async function callRemoteDesktopRequestPermission(
  permission: 'screen' | 'accessibility',
): Promise<DesktopRemoteDesktopStatus> {
  return (await host.call('desktop.remoteDesktop.requestPermission', { permission })) as DesktopRemoteDesktopStatus;
}

export function DesktopRemoteDesktopSection(props: { active: () => boolean }) {
  if (platform.os !== 'macos') return null;

  const p = desktopPalette;
  const [st, setSt] = createStore({
    status: null as DesktopRemoteDesktopStatus | null,
    loading: false,
    busy: false,
    error: false,
  });

  async function refreshStatus() {
    setSt('loading', true);
    try {
      const next = await callRemoteDesktopStatus();
      setSt({ status: next, error: false });
    } catch {
      setSt('error', true);
    } finally {
      setSt('loading', false);
    }
  }

  async function toggleEnabled(nextEnabled: boolean) {
    if (st.busy()) return;
    setSt({ busy: true, error: false });
    try {
      const next = await callRemoteDesktopSetEnabled(nextEnabled);
      setSt({ status: next, error: false });
    } catch {
      setSt('error', true);
      desktopShowToast(t('settings.remoteDesktop.failed'), 'error');
      void refreshStatus();
    } finally {
      setSt('busy', false);
    }
  }

  async function authorize(permission: 'screen' | 'accessibility') {
    if (st.busy()) return;
    setSt({ busy: true, error: false });
    try {
      const next = await callRemoteDesktopRequestPermission(permission);
      setSt({ status: next, error: false });
    } catch {
      setSt('error', true);
      desktopShowToast(t('settings.remoteDesktop.failed'), 'error');
    } finally {
      setSt('busy', false);
    }
  }

  effect(() => {
    if (props.active()) {
      void refreshStatus();
    }
  });

  const current = () => st.status();
  const supported = () => current()?.supported === true;
  const enabled = () => current()?.enabled === true;
  const ready = () => current()?.ready === true;
  const screenGranted = () => current()?.screenRecording === 'granted';
  const accessibilityGranted = () => current()?.accessibility === true;
  const toggleDisabled = () => st.busy() || (!enabled() && !ready());

  return (
    <If when={supported()}>
      <View testID="desktop-remote-desktop-section" style={{ gap: 8 }}>
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <Text style={{ fontSize: 12.5, fontWeight: '600', color: p().mutedForeground }}>
            {t('remoteDesktop.title')}
          </Text>
          <Button
            testID="desktop-remote-desktop-recheck"
            disabled={st.loading() || st.busy()}
            style={{
              ...desktopButtonStyle('secondary', 'sm'),
              opacity: st.loading() || st.busy() ? 0.5 : 1,
            }}
            hoverStyle={desktopButtonHoverStyle('secondary')}
            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
            onPress={() => {
              void refreshStatus();
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
              {t('settings.remoteDesktop.recheck')}
            </Text>
          </Button>
        </View>

        <View
          style={{
            borderRadius: 12,
            borderWidth: 0.5,
            borderColor: desktopGlassDividerColor(),
            backgroundColor: desktopGlassInsetFill(),
            overflow: 'hidden',
          }}
        >
          {/* Enable remote desktop toggle */}
          <View
            style={{
              paddingHorizontal: 14,
              paddingVertical: 12,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                {t('settings.remoteDesktop.enable')}
              </Text>
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                {t('settings.remoteDesktop.description')}
              </Text>
            </View>
            <SettingsSwitch
              testID="desktop-remote-desktop-enable-switch"
              checked={enabled()}
              disabled={toggleDisabled()}
              accessibilityLabel={t('settings.remoteDesktop.enable')}
              onChange={(checked) => {
                void toggleEnabled(checked);
              }}
            />
          </View>

          {/* Screen Recording permission */}
          <View
            style={{
              paddingHorizontal: 14,
              paddingVertical: 12,
              borderTopWidth: 0.5,
              borderTopColor: desktopGlassDividerColor(),
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                {t('settings.remoteDesktop.screen')}
              </Text>
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                {t('settings.remoteDesktop.screenHint')}
              </Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '500',
                  color: screenGranted() ? p().success : p().warning,
                }}
              >
                {screenGranted() ? t('settings.remoteDesktop.granted') : t('settings.remoteDesktop.required')}
              </Text>
              <If when={!screenGranted()}>
                <Button
                  testID="desktop-remote-desktop-authorize-screen"
                  disabled={st.busy()}
                  style={desktopButtonStyle('secondary', 'sm')}
                  hoverStyle={desktopButtonHoverStyle('secondary')}
                  activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                  onPress={() => {
                    void authorize('screen');
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                    {t('settings.remoteDesktop.authorize')}
                  </Text>
                </Button>
              </If>
            </View>
          </View>

          {/* Accessibility permission */}
          <View
            style={{
              paddingHorizontal: 14,
              paddingVertical: 12,
              borderTopWidth: 0.5,
              borderTopColor: desktopGlassDividerColor(),
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                {t('settings.remoteDesktop.accessibility')}
              </Text>
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                {t('settings.remoteDesktop.accessibilityHint')}
              </Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '500',
                  color: accessibilityGranted() ? p().success : p().warning,
                }}
              >
                {accessibilityGranted()
                  ? t('settings.remoteDesktop.granted')
                  : t('settings.remoteDesktop.required')}
              </Text>
              <If when={!accessibilityGranted()}>
                <Button
                  testID="desktop-remote-desktop-authorize-accessibility"
                  disabled={st.busy()}
                  style={desktopButtonStyle('secondary', 'sm')}
                  hoverStyle={desktopButtonHoverStyle('secondary')}
                  activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                  onPress={() => {
                    void authorize('accessibility');
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                    {t('settings.remoteDesktop.authorize')}
                  </Text>
                </Button>
              </If>
            </View>
          </View>
        </View>

        <Text style={{ fontSize: 11.5, color: p().mutedForeground, lineHeight: 16 }}>
          {t('settings.remoteDesktop.devices')}
        </Text>

        <If when={st.error()}>
          <Text style={{ fontSize: 12, color: p().error }}>
            {t('settings.remoteDesktop.failed')}
          </Text>
        </If>
      </View>
    </If>
  );
}
