import { effect, host, platform, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { createStore } from './kit';
import { DesktopSpinner } from './desktop-motion';
import { SettingsSwitch } from './settings-controls';
import { useDesktopWindowActions } from './desktop-state';
import { openSwarmRemoteDesktopWindow } from './desktop-remote-desktop-window';
import { listSwarmDesktopTargets, type SwarmDesktopTarget } from './swarm-desktop';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassInsetFill,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
  desktopPalette,
} from './desktop-theme';

export type DesktopRemoteDesktopDisplayMode = 'curtain' | 'blackout' | 'extend';

export type DesktopRemoteDesktopStatus = {
  supported: boolean;
  enabled: boolean;
  screenRecording: 'granted' | 'denied' | 'unknown' | string;
  accessibility: boolean;
  helperAvailable: boolean;
  ready: boolean;
  virtualDisplay?: boolean;
  virtualDisplayDriverMissing?: boolean;
  displayMode?: DesktopRemoteDesktopDisplayMode | string;
  lockOnDisconnect?: boolean;
  platform?: string;
};

async function callRemoteDesktopStatus(): Promise<DesktopRemoteDesktopStatus> {
  return (await host.call('desktop.remoteDesktop.status', {})) as DesktopRemoteDesktopStatus;
}

async function callRemoteDesktopSetEnabled(enabled: boolean): Promise<DesktopRemoteDesktopStatus> {
  return (await host.call('desktop.remoteDesktop.setEnabled', { enabled })) as DesktopRemoteDesktopStatus;
}

async function callRemoteDesktopSetDisplayMode(
  mode: DesktopRemoteDesktopDisplayMode,
): Promise<DesktopRemoteDesktopStatus> {
  return (await host.call('desktop.remoteDesktop.setDisplayMode', { mode })) as DesktopRemoteDesktopStatus;
}

async function callRemoteDesktopSetLockOnDisconnect(enabled: boolean): Promise<DesktopRemoteDesktopStatus> {
  return (await host.call('desktop.remoteDesktop.setLockOnDisconnect', { enabled })) as DesktopRemoteDesktopStatus;
}

async function callRemoteDesktopRequestPermission(
  permission: 'screen' | 'accessibility',
): Promise<DesktopRemoteDesktopStatus> {
  return (await host.call('desktop.remoteDesktop.requestPermission', { permission })) as DesktopRemoteDesktopStatus;
}

export function DesktopRemoteDesktopSection(props: { active: () => boolean }) {
  const { desktopShowToast } = useDesktopWindowActions();
  if (platform.os !== 'macos' && platform.os !== 'windows') return null;
  const isMac = platform.os === 'macos';
  const isWindows = platform.os === 'windows';

  const p = desktopPalette;
  const [st, setSt] = createStore({
    status: null as DesktopRemoteDesktopStatus | null,
    swarmTargets: [] as readonly SwarmDesktopTarget[],
    loading: false,
    busy: false,
    error: false,
  });

  async function refreshSwarmTargets() {
    const res = await listSwarmDesktopTargets({ mode: 'gateway' });
    setSt('swarmTargets', res.targets);
  }

  async function refreshStatus() {
    setSt('loading', true);
    try {
      const [next] = await Promise.all([callRemoteDesktopStatus(), refreshSwarmTargets().catch(() => {})]);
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

  async function changeDisplayMode(mode: DesktopRemoteDesktopDisplayMode) {
    if (st.busy() || displayMode() === mode) return;
    setSt({ busy: true, error: false });
    try {
      const next = await callRemoteDesktopSetDisplayMode(mode);
      setSt({ status: next, error: false });
    } catch {
      setSt('error', true);
      desktopShowToast(t('settings.remoteDesktop.failed'), 'error');
      void refreshStatus();
    } finally {
      setSt('busy', false);
    }
  }

  async function toggleLockOnDisconnect(nextLocked: boolean) {
    if (st.busy() || lockOnDisconnect() === nextLocked) return;
    setSt({ busy: true, error: false });
    try {
      const next = await callRemoteDesktopSetLockOnDisconnect(nextLocked);
      setSt({ status: next, error: false });
    } catch {
      setSt('error', true);
      desktopShowToast(t('settings.remoteDesktop.failed'), 'error');
      void refreshStatus();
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
  const displayMode = (): DesktopRemoteDesktopDisplayMode => {
    const raw = current()?.displayMode;
    return raw === 'blackout' || raw === 'extend' ? raw : 'curtain';
  };
  const lockOnDisconnect = () => current()?.lockOnDisconnect !== false;
  const displayModeOptions: readonly DesktopRemoteDesktopDisplayMode[] = isMac
    ? ['curtain', 'blackout', 'extend']
    : ['blackout', 'extend'];
  const showDisplayModeSelector = () => ready() && (isMac || current()?.virtualDisplay === true);

  const allPermissionsGranted = () => (isMac ? screenGranted() && accessibilityGranted() : ready());
  const vddMissing = () => isWindows && current()?.virtualDisplayDriverMissing === true;

  return (
    <If when={supported() || st.swarmTargets().length > 0}>
      <View testID="desktop-remote-desktop-section" style={{ gap: 6 }}>
        <If when={supported()}>
        <View
          style={{
            borderRadius: 12,
            borderWidth: 0.5,
            borderColor: desktopGlassDividerColor(),
            backgroundColor: desktopGlassInsetFill(),
            overflow: 'hidden',
          }}
        >
          {/* Compact header row: icon + title + inline granted pills + refresh icon + toggle */}
          <View
            style={{
              paddingHorizontal: 14,
              paddingVertical: 11,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 }}>
              <View
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 8,
                  backgroundColor: enabled() ? desktopGlassActiveFill() : desktopGlassInsetFill(),
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <Icon
                  name="device-desktop"
                  size={15}
                  color={enabled() ? p().foreground : p().mutedForeground}
                />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: '500',
                    color: p().foreground,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                >
                  {t('remoteDesktop.title')}
                </Text>
                <If when={isMac && allPermissionsGranted()}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                      <Icon name="check" size={11} color={p().success} />
                      <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                        {t('settings.remoteDesktop.screen')}
                      </Text>
                    </View>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                      <Icon name="check" size={11} color={p().success} />
                      <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                        {t('settings.remoteDesktop.accessibility')}
                      </Text>
                    </View>
                  </View>
                </If>
                <If when={isWindows && ready()}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                    <Icon name="check" size={11} color={p().success} />
                    <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                      {t('settings.remoteDesktop.ready')}
                    </Text>
                  </View>
                </If>
              </View>
            </View>

            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              <Button
                testID="desktop-remote-desktop-recheck"
                accessibilityLabel={t('settings.remoteDesktop.recheck')}
                disabled={st.loading() || st.busy()}
                style={{
                  ...desktopIconButtonStyle('ghost', 'sm'),
                  opacity: st.loading() || st.busy() ? 0.45 : 1,
                }}
                hoverStyle={st.loading() || st.busy() ? undefined : desktopIconButtonHoverStyle('ghost')}
                activeStyle={st.loading() || st.busy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => {
                  void refreshStatus();
                }}
              >
                <If
                  when={st.loading()}
                  else={() => <Icon name="refresh" size={13} color={p().mutedForeground} />}
                >
                  <DesktopSpinner name="refresh" size={13} color={p().mutedForeground} spinning />
                </If>
              </Button>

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
          </View>

          {/* Compact inline permission pills when any permission still needs authorization */}
          <If when={isMac && !allPermissionsGranted()}>
            <View
              style={{
                paddingHorizontal: 14,
                paddingVertical: 9,
                borderTopWidth: 0.5,
                borderTopColor: desktopGlassDividerColor(),
                flexDirection: 'row',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 8,
              }}
            >
              {/* Screen Recording pill */}
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  paddingLeft: 8,
                  paddingRight: screenGranted() ? 8 : 4,
                  paddingVertical: 3,
                  borderRadius: 8,
                  backgroundColor: screenGranted()
                    ? desktopColorWithAlpha(p().success, p().dark ? 0.12 : 0.08)
                    : desktopColorWithAlpha(p().warning, p().dark ? 0.12 : 0.08),
                }}
              >
                <If
                  when={screenGranted()}
                  else={() => (
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor: p().warning,
                      }}
                    />
                  )}
                >
                  <Icon name="check" size={11} color={p().success} />
                </If>
                <Text
                  style={{
                    fontSize: 11.5,
                    fontWeight: '500',
                    color: screenGranted() ? p().success : p().foreground,
                  }}
                >
                  {t('settings.remoteDesktop.screen')}
                </Text>
                <If when={!screenGranted()}>
                  <Button
                    testID="desktop-remote-desktop-authorize-screen"
                    disabled={st.busy()}
                    style={{
                      ...desktopButtonStyle('secondary', 'sm'),
                      height: 22,
                      paddingHorizontal: 8,
                      borderRadius: 6,
                      opacity: st.busy() ? 0.45 : 1,
                    }}
                    hoverStyle={st.busy() ? undefined : desktopButtonHoverStyle('secondary')}
                    activeStyle={st.busy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                    onPress={() => {
                      void authorize('screen');
                    }}
                  >
                    <Text style={{ fontSize: 11, fontWeight: '500', color: p().foreground }}>
                      {t('settings.remoteDesktop.authorize')}
                    </Text>
                  </Button>
                </If>
              </View>

              {/* Accessibility pill */}
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  paddingLeft: 8,
                  paddingRight: accessibilityGranted() ? 8 : 4,
                  paddingVertical: 3,
                  borderRadius: 8,
                  backgroundColor: accessibilityGranted()
                    ? desktopColorWithAlpha(p().success, p().dark ? 0.12 : 0.08)
                    : desktopColorWithAlpha(p().warning, p().dark ? 0.12 : 0.08),
                }}
              >
                <If
                  when={accessibilityGranted()}
                  else={() => (
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor: p().warning,
                      }}
                    />
                  )}
                >
                  <Icon name="check" size={11} color={p().success} />
                </If>
                <Text
                  style={{
                    fontSize: 11.5,
                    fontWeight: '500',
                    color: accessibilityGranted() ? p().success : p().foreground,
                  }}
                >
                  {t('settings.remoteDesktop.accessibility')}
                </Text>
                <If when={!accessibilityGranted()}>
                  <Button
                    testID="desktop-remote-desktop-authorize-accessibility"
                    disabled={st.busy()}
                    style={{
                      ...desktopButtonStyle('secondary', 'sm'),
                      height: 22,
                      paddingHorizontal: 8,
                      borderRadius: 6,
                      opacity: st.busy() ? 0.45 : 1,
                    }}
                    hoverStyle={st.busy() ? undefined : desktopButtonHoverStyle('secondary')}
                    activeStyle={st.busy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                    onPress={() => {
                      void authorize('accessibility');
                    }}
                  >
                    <Text style={{ fontSize: 11, fontWeight: '500', color: p().foreground }}>
                      {t('settings.remoteDesktop.authorize')}
                    </Text>
                  </Button>
                </If>
              </View>
            </View>
          </If>
          <If when={showDisplayModeSelector()}>
            <View
              testID="desktop-remote-desktop-display-mode"
              style={{
                paddingHorizontal: 14,
                paddingVertical: 9,
                borderTopWidth: 0.5,
                borderTopColor: desktopGlassDividerColor(),
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
              }}
            >
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                {t('settings.remoteDesktop.displayMode')}
              </Text>
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 2,
                  padding: 2,
                  borderRadius: 8,
                  backgroundColor: desktopGlassInsetFill(),
                }}
              >
                {displayModeOptions.map(mode => {
                  const selected = () =>
                    isMac
                      ? displayMode() === mode
                      : mode === 'blackout'
                        ? displayMode() !== 'extend'
                        : displayMode() === 'extend';
                  const label = () =>
                    mode === 'blackout'
                      ? t('settings.remoteDesktop.displayMode.blackout')
                      : mode === 'extend'
                        ? t('settings.remoteDesktop.displayMode.extend')
                        : t('settings.remoteDesktop.displayMode.curtain');
                  return (
                    <Button
                      testID={`desktop-remote-desktop-mode-${mode}`}
                      disabled={st.busy()}
                      selected={selected()}
                      accessibilityLabel={label()}
                      style={{
                        height: 22,
                        paddingHorizontal: 9,
                        borderRadius: 6,
                        alignItems: 'center',
                        justifyContent: 'center',
                        backgroundColor: selected() ? desktopGlassActiveFill() : 'transparent',
                        opacity: st.busy() ? 0.5 : 1,
                      }}
                      hoverStyle={selected() || st.busy() ? undefined : desktopButtonHoverStyle('ghost')}
                      onPress={() => {
                        void changeDisplayMode(mode);
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 11.5,
                          fontWeight: selected() ? '600' : '400',
                          color: selected() ? p().foreground : p().mutedForeground,
                        }}
                      >
                        {label()}
                      </Text>
                    </Button>
                  );
                })}
              </View>
            </View>
          </If>
          <If when={ready()}>
            <View
              testID="desktop-remote-desktop-lock-on-disconnect"
              style={{
                paddingHorizontal: 14,
                paddingVertical: 9,
                borderTopWidth: 0.5,
                borderTopColor: desktopGlassDividerColor(),
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
              }}
            >
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                {t('settings.remoteDesktop.lockOnDisconnect')}
              </Text>
              <SettingsSwitch
                testID="desktop-remote-desktop-lock-switch"
                checked={lockOnDisconnect()}
                disabled={st.busy()}
                accessibilityLabel={t('settings.remoteDesktop.lockOnDisconnect')}
                onChange={(checked) => {
                  void toggleLockOnDisconnect(checked);
                }}
              />
            </View>
          </If>
          <If when={vddMissing()}>
            <View
              testID="desktop-remote-desktop-vdd-note"
              style={{
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderTopWidth: 0.5,
                borderTopColor: desktopGlassDividerColor(),
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <View
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: p().warning,
                  flexShrink: 0,
                }}
              />
              <Text style={{ fontSize: 11.5, color: p().mutedForeground, flex: 1 }}>
                {t('settings.remoteDesktop.vddMissing')}
              </Text>
            </View>
          </If>
        </View>
        </If>

        <If when={st.swarmTargets().length > 0}>
          <View
            testID="desktop-remote-desktop-swarm-devices"
            style={{
              borderRadius: 12,
              borderWidth: 0.5,
              borderColor: desktopGlassDividerColor(),
              backgroundColor: desktopGlassInsetFill(),
              overflow: 'hidden',
            }}
          >
            <Each of={st.swarmTargets()} key={item => item.hostId}>
              {(target, idx) => (
                <View
                  style={{
                    paddingHorizontal: 14,
                    paddingVertical: 9,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    ...(idx() > 0
                      ? { borderTopWidth: 0.5, borderTopColor: desktopGlassDividerColor() }
                      : {}),
                  }}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
                    <Icon name="computer" size={14} color={p().mutedForeground} />
                    <Text
                      class="truncate"
                      style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}
                    >
                      {target().name}
                    </Text>
                    <If when={Boolean(target().platform)}>
                      <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                        {target().platform === 'windows' ? 'Windows' : target().platform === 'macos' ? 'macOS' : target().platform}
                      </Text>
                    </If>
                  </View>
                  <Button
                    testID={`desktop-remote-desktop-open-swarm-${target().deviceId}`}
                    accessibilityLabel={t('remoteDesktop.title')}
                    style={{
                      ...desktopButtonStyle('secondary', 'sm'),
                      height: 26,
                      paddingHorizontal: 10,
                      borderRadius: 7,
                    }}
                    hoverStyle={desktopButtonHoverStyle('secondary')}
                    activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                    onPress={() => openSwarmRemoteDesktopWindow(target())}
                  >
                    <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                      {t('remoteDesktop.title')}
                    </Text>
                  </Button>
                </View>
              )}
            </Each>
          </View>
        </If>

        <If when={st.error()}>
          <Text style={{ fontSize: 11.5, color: p().error }}>
            {t('settings.remoteDesktop.failed')}
          </Text>
        </If>
      </View>
    </If>
  );
}
