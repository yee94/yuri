import { cleanup, Clipboard, effect, openUrl, platform, signal, Text, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { native } from './runtime';
import { loadConnections, refresh } from './state';
import { DesktopConnectionSurface } from './desktop-command-palette';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SOLID_ACTIVE_STYLE,
  desktopConfigureDisclosureLayout,
  DesktopSpinner,
} from './desktop-motion';
import { desktopPalette } from './desktop-theme';
import { NativeShimmerText } from './text-motion';

const INSTALL_COMMAND = 'curl -fsSL https://opencode.ai/v2/install | bash';
const DOCS_URL = 'https://opencode.ai/docs';
const POLL_INTERVAL_MS = 2500;
const AUTO_RETRY_INTERVAL_MS = 10_000;

export type DesktopBootPhase = 'starting-local' | 'ready' | 'needs-opencode' | 'local-error';

export function DesktopStartupSplash(props: { statusText?: string }) {
  const p = () => desktopPalette();
  return (
    <View
      testID="desktop-startup-splash"
      style={{
        flex: 1,
        width: '100%',
        height: '100%',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: p().background,
        gap: 16,
      }}
    >
      <View
        style={{
          width: 64,
          height: 64,
          borderRadius: 18,
          backgroundColor: p().muted,
          borderWidth: 1,
          borderColor: p().border,
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Icon name="sparkling" size={30} color={p().foreground} />
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <DesktopSpinner size={14} color={p().mutedForeground} />
        <NativeShimmerText
          active
          text={props.statusText || `${t('desktopHostSwitcher.sshPhase.startingServer')}…`}
          class="text-[13px] text-muted-foreground"
        />
      </View>
    </View>
  );
}

/**
 * Electron-aligned onboarding ChooserScreen:
 * - Tab 1: Local OpenCode setup (install command copy, auto-polling `/health`, manual Check Now, custom binary picker)
 * - Tab 2: Connect Remote Host (Direct URL / E2EE Relay pairing link)
 * Also handles local Node.js server failure recovery cleanly.
 */
export function DesktopOnboardingChooser(props: {
  mode: 'needs-opencode' | 'local-error';
  errorMessage?: string;
  onLocalReady: () => void;
  onRetryLocalServer: () => void;
}) {
  const p = () => desktopPalette();
  const activeTab = signal<'local' | 'remote'>('local');
  const copied = signal(false);
  const checking = signal(false);
  const applying = signal(false);
  const advancedOpen = signal(false);
  const binaryPath = signal('');
  const checkError = signal('');

  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let lastRetryAt = 0;

  // Auto-poll local OpenCode readiness every 2.5s while on the Local tab (matches Electron ChooserScreen).
  effect(() => {
    clearTimeout(pollTimer);
    if (props.mode !== 'needs-opencode' || activeTab() !== 'local') return;
    let cancelled = false;
    const tick = async () => {
      if (cancelled) return;
      try {
        let res = (await native('desktop.localServer.checkOpenCode')) as {
          openCodeRunning?: boolean;
          isOpenCodeReady?: boolean;
        };
        let available = Boolean(res?.openCodeRunning || res?.isOpenCodeReady);
        const now = Date.now();
        if (!available && now - lastRetryAt >= AUTO_RETRY_INTERVAL_MS) {
          lastRetryAt = now;
          res = (await native('desktop.localServer.retryOpenCode')) as {
            openCodeRunning?: boolean;
            isOpenCodeReady?: boolean;
          };
          available = Boolean(res?.openCodeRunning || res?.isOpenCodeReady);
        }
        if (cancelled) return;
        if (available) {
          props.onLocalReady();
          return;
        }
      } catch {
        // Keep polling while user installs OpenCode.
      }
      if (!cancelled) {
        pollTimer = setTimeout(() => { void tick(); }, POLL_INTERVAL_MS);
      }
    };
    pollTimer = setTimeout(() => { void tick(); }, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearTimeout(pollTimer);
    };
  });

  cleanup(() => {
    clearTimeout(pollTimer);
    clearTimeout(copyTimer);
  });

  async function handleCopyInstall() {
    await Clipboard.writeText(INSTALL_COMMAND).catch(() => {});
    copied.set(true);
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copyTimer = undefined;
      copied.set(false);
    }, 2000);
  }

  async function handleManualCheck() {
    if (checking()) return;
    checking.set(true);
    checkError.set('');
    try {
      let res = (await native('desktop.localServer.checkOpenCode')) as {
        openCodeRunning?: boolean;
        isOpenCodeReady?: boolean;
      };
      let available = Boolean(res?.openCodeRunning || res?.isOpenCodeReady);
      if (!available) {
        res = (await native('desktop.localServer.retryOpenCode')) as {
          openCodeRunning?: boolean;
          isOpenCodeReady?: boolean;
        };
        available = Boolean(res?.openCodeRunning || res?.isOpenCodeReady);
      }
      if (available) {
        props.onLocalReady();
      } else {
        checkError.set(t('onboarding.localSetup.errors.cliNotReady'));
      }
    } catch {
      checkError.set(t('onboarding.localSetup.errors.detectionFailed'));
    } finally {
      checking.set(false);
    }
  }

  async function handleBrowseBinary() {
    try {
      const picked = (await native('desktop.pickFile')) as { path?: string | null };
      if (picked?.path && picked.path.trim()) {
        binaryPath.set(picked.path.trim());
      }
    } catch {
      // User cancelled picker.
    }
  }

  async function handleApplyBinary() {
    const trimmed = binaryPath().trim();
    if (!trimmed || applying()) return;
    applying.set(true);
    checkError.set('');
    try {
      const res = (await native('desktop.localServer.setOpenCodeBinary', {
        opencodeBinary: trimmed,
      })) as { openCodeRunning?: boolean; isOpenCodeReady?: boolean };
      if (res?.openCodeRunning || res?.isOpenCodeReady) {
        props.onLocalReady();
      } else {
        checkError.set(t('onboarding.localSetup.errors.cliNotReady'));
      }
    } catch (err) {
      checkError.set(err instanceof Error ? err.message : String(err));
    } finally {
      applying.set(false);
    }
  }

  const binaryPlaceholder =
    platform.os === 'windows'
      ? '%USERPROFILE%\\.opencode\\bin\\opencode.exe'
      : '~/.opencode/bin/opencode';

  return (
    <View
      testID="desktop-onboarding-chooser"
      style={{
        flex: 1,
        width: '100%',
        height: '100%',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: p().background,
        padding: 32,
      }}
    >
      <View style={{ width: 460, maxWidth: '94%', gap: 24 }}>
        {/* Header */}
        <View style={{ alignItems: 'center', gap: 6 }}>
          <Text style={{ fontSize: 22, fontWeight: '600', color: p().foreground, textAlign: 'center' }}>
            {t('onboarding.chooser.title')}
          </Text>
          <Text style={{ fontSize: 13, color: p().mutedForeground, textAlign: 'center' }}>
            {t('onboarding.chooser.description')}
          </Text>
        </View>

        {/* Two-Tab Chooser (Local Install vs Connect Remote — matches Electron ChooserScreen) */}
        <View style={{ flexDirection: 'row', gap: 8 }}>
          {(
            [
              ['local', t('onboarding.chooser.tabs.localInstall')],
              ['remote', t('onboarding.chooser.tabs.connectRemote')],
            ] as const
          ).map(([id, label]) => {
            const active = () => activeTab() === id;
            return (
              <Button
                testID={`desktop-onboarding-tab-${id}`}
                style={{
                  flex: 1,
                  height: 36,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: active() ? p().foreground : p().border,
                  backgroundColor: active() ? p().selection : 'transparent',
                  alignItems: 'center',
                  justifyContent: 'center',
                  paddingHorizontal: 12,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().hover }}
                onPress={() => activeTab.set(id)}
              >
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: active() ? '500' : '400',
                    color: active() ? p().foreground : p().mutedForeground,
                  }}
                >
                  {label}
                </Text>
              </Button>
            );
          })}
        </View>

        {/* Tab 1: Local OpenCode Setup or Local Server Error */}
        <If when={activeTab() === 'local'}>
          <If
            when={props.mode === 'needs-opencode'}
            else={() => (
              <View
                style={{
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: p().border,
                  backgroundColor: p().card,
                  padding: 16,
                  gap: 12,
                }}
              >
                <Text style={{ fontSize: 14, fontWeight: '600', color: p().foreground }}>
                  {t('startup.initRecovery.title')}
                </Text>
                <If when={!!props.errorMessage}>
                  <Text style={{ fontSize: 12, color: p().error, lineHeight: 18 }}>
                    {props.errorMessage}
                  </Text>
                </If>
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <Button
                    testID="desktop-onboarding-retry-server"
                    style={{
                      flex: 1,
                      height: 36,
                      borderRadius: 8,
                      backgroundColor: p().buttonSolid,
                      alignItems: 'center',
                      justifyContent: 'center',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                    onPress={props.onRetryLocalServer}
                  >
                    <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                      {t('onboarding.desktopRecovery.localUnavailable.retry')}
                    </Text>
                  </Button>
                  <Button
                    style={{
                      flex: 1,
                      height: 36,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: p().border,
                      alignItems: 'center',
                      justifyContent: 'center',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: p().hover }}
                    onPress={() => activeTab.set('remote')}
                  >
                    <Text style={{ fontSize: 13, color: p().foreground }}>
                      {t('onboarding.chooser.tabs.connectRemote')}
                    </Text>
                  </Button>
                </View>
              </View>
            )}
          >
            <View style={{ gap: 14 }}>
              <Text style={{ fontSize: 13, color: p().mutedForeground, textAlign: 'center', lineHeight: 20 }}>
                {t('onboarding.localSetup.intro')}
              </Text>

              {/* Syntax-highlighted install command box (matching Electron ChooserScreen) */}
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: p().border,
                  backgroundColor: p().card,
                  paddingHorizontal: 14,
                  paddingVertical: 12,
                }}
              >
                <If
                  when={copied()}
                  else={
                    <View style={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 5 }}>
                      <Text style={{ fontSize: 12, fontFamily: 'monospace', fontWeight: '600', color: p().primary }}>curl</Text>
                      <Text style={{ fontSize: 12, fontFamily: 'monospace', color: p().mutedForeground }}>-fsSL</Text>
                      <Text style={{ fontSize: 12, fontFamily: 'monospace', color: p().foreground }}>https://opencode.ai/v2/install</Text>
                      <Text style={{ fontSize: 12, fontFamily: 'monospace', color: p().mutedForeground }}>|</Text>
                      <Text style={{ fontSize: 12, fontFamily: 'monospace', fontWeight: '600', color: p().primary }}>bash</Text>
                    </View>
                  }
                >
                  <Text style={{ flex: 1, fontSize: 12, fontFamily: 'monospace', color: p().success }}>
                    {t('onboarding.common.status.copiedToClipboard')}
                  </Text>
                </If>
                <Button
                  accessibilityLabel={t('onboarding.common.copyToClipboard')}
                  style={{
                    width: 26,
                    height: 26,
                    borderRadius: 6,
                    alignItems: 'center',
                    justifyContent: 'center',
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: p().hover }}
                  onPress={() => { void handleCopyInstall(); }}
                >
                  <Icon
                    name={copied() ? 'check' : 'file-copy'}
                    size={15}
                    color={copied() ? p().success : p().mutedForeground}
                  />
                </Button>
              </View>

              {/* Electron primary-tinted Watching status card */}
              <View
                style={{
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: p().border,
                  backgroundColor: p().card,
                  paddingHorizontal: 14,
                  paddingVertical: 11,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 0 }}>
                  <DesktopSpinner size={14} color={p().primary} />
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                      {t('onboarding.localSetup.status.watching')}
                    </Text>
                    <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                      {t('onboarding.localSetup.status.autoContinue')}
                    </Text>
                  </View>
                </View>
                <Button
                  testID="desktop-onboarding-check-now"
                  disabled={checking()}
                  style={{
                    borderRadius: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    backgroundColor: p().buttonSolid,
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                  activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  onPress={() => { void handleManualCheck(); }}
                >
                  <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                    {checking()
                      ? t('onboarding.localSetup.actions.checking')
                      : t('onboarding.localSetup.actions.checkNow')}
                  </Text>
                </Button>
              </View>

              {/* Docs link + Troubleshoot disclosure */}
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                <Button
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 4, borderRadius: 6, paddingHorizontal: 4, paddingVertical: 2, ...DESKTOP_BTN_TRANSITION }}
                  hoverStyle={{ backgroundColor: p().hover }}
                  onPress={() => { void openUrl(DOCS_URL).catch(() => {}); }}
                >
                  <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                    {t('onboarding.localSetup.docs.default')}
                  </Text>
                  <Icon name="external-link" size={12} color={p().mutedForeground} />
                </Button>
                <Button
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 4, borderRadius: 6, paddingHorizontal: 4, paddingVertical: 2, ...DESKTOP_BTN_TRANSITION }}
                  hoverStyle={{ backgroundColor: p().hover }}
                  onPress={() => {
                    desktopConfigureDisclosureLayout(200);
                    advancedOpen.set(!advancedOpen());
                  }}
                >
                  <View
                    style={{
                      flexShrink: 0,
                      transform: [{ rotate: advancedOpen() ? '90deg' : '0deg' }],
                      transitionProperty: 'transform',
                      transitionDuration: '180ms',
                      transitionTimingFunction: 'ease-out',
                    }}
                  >
                    <Icon
                      name="arrow-right-s"
                      size={13}
                      color={p().mutedForeground}
                    />
                  </View>
                  <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                    {t('onboarding.localSetup.troubleshoot.title')}
                  </Text>
                </Button>
              </View>

              <If when={!!checkError()}>
                <Text style={{ fontSize: 12, color: p().error, textAlign: 'center' }}>
                  {checkError()}
                </Text>
              </If>

              {/* Expandable Troubleshoot & Custom Binary Path */}
              <If when={advancedOpen()}>
                <View
                  style={{
                    gap: 10,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: p().border,
                    backgroundColor: p().card,
                    padding: 12,
                  }}
                >
                  <View style={{ gap: 4 }}>
                    <Text style={{ fontSize: 11, color: p().mutedForeground, lineHeight: 16 }}>
                      • {t('onboarding.localSetup.hint.ensurePath')}
                    </Text>
                    <Text style={{ fontSize: 11, color: p().mutedForeground, lineHeight: 16 }}>
                      • {t('onboarding.localSetup.hint.setEnv')}
                    </Text>
                    <Text style={{ fontSize: 11, color: p().mutedForeground, lineHeight: 16 }}>
                      • {t('onboarding.localSetup.hint.missingRuntime')}
                    </Text>
                  </View>
                  <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                    {t('onboarding.localSetup.advanced.title')}
                  </Text>
                  <View style={{ flexDirection: 'row', gap: 6 }}>
                    <Input
                      value={binaryPath()}
                      onChange={e => binaryPath.set(e.value)}
                      placeholder={binaryPlaceholder}
                      style={{
                        flex: 1,
                        height: 34,
                        paddingHorizontal: 10,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: p().border,
                        backgroundColor: p().background,
                        color: p().foreground,
                        fontSize: 12,
                      }}
                    />
                    <Button
                      style={{
                        height: 34,
                        paddingHorizontal: 12,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: p().border,
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: p().hover }}
                      onPress={() => { void handleBrowseBinary(); }}
                    >
                      <Text style={{ fontSize: 12, color: p().foreground }}>
                        {t('onboarding.localSetup.actions.browse')}
                      </Text>
                    </Button>
                  </View>
                  <Button
                    disabled={applying() || !binaryPath().trim()}
                    style={{
                      height: 34,
                      borderRadius: 8,
                      backgroundColor: p().buttonSolid,
                      alignItems: 'center',
                      justifyContent: 'center',
                      opacity: applying() || !binaryPath().trim() ? 0.5 : 1,
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                    onPress={() => { void handleApplyBinary(); }}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                      {applying() ? t('common.loading') : t('onboarding.localSetup.actions.apply')}
                    </Text>
                  </Button>
                </View>
              </If>
            </View>
          </If>
        </If>

        {/* Tab 2: Connect to Remote Host */}
        <If when={activeTab() === 'remote'}>
          <DesktopConnectionSurface
            embedded
            onClose={() => {
              void loadConnections({ forceReconnect: true }).then(() => refresh());
              props.onLocalReady();
            }}
          />
        </If>
      </View>
    </View>
  );
}
