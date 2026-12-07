import { cleanup, Clipboard, effect, openUrl, platform, signal, Text, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { YuriMark } from './branding';
import { Icon } from './Icon';
import { effectiveLocale, t } from './i18n';
import { native } from './runtime';
import { loadConnections, refresh } from './state';
import { DesktopConnectionSurface } from './desktop-command-palette';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SOLID_ACTIVE_STYLE,
  desktopConfigureDisclosureLayout,
  DesktopSpinner,
} from './desktop-motion';
import { DESKTOP_GEOMETRY, desktopPalette } from './desktop-theme';

const INSTALL_COMMAND = 'curl -fsSL https://opencode.ai/v2/install | bash';
const DOCS_URL = 'https://opencode.ai/docs';
const POLL_INTERVAL_MS = 2500;
const AUTO_RETRY_INTERVAL_MS = 10_000;

export type DesktopBootPhase =
  | 'booting'
  | 'starting-local'
  | 'starting-opencode'
  | 'connecting-remote'
  | 'syncing'
  | 'remote-error'
  | 'ready'
  | 'needs-opencode'
  | 'local-error';

export type DesktopStartupBootstrapKey = 'connecting' | 'connectingRemote' | 'startingApi';

export type DesktopStartupSplashAction = Readonly<{
  testID: string;
  label: string;
  primary?: boolean;
  onPress: () => void;
}>;

/** Mirrors `packages/ui/src/lib/i18n/bootstrap.ts` without importing Web-only path aliases. */
const DESKTOP_STARTUP_BOOTSTRAP_MESSAGES: Readonly<
  Record<string, Readonly<Record<DesktopStartupBootstrapKey, string>>>
> = {
  en: {
    connecting: 'Connecting…',
    connectingRemote: 'Connecting to remote instance…',
    startingApi: 'Starting OpenCode API…',
  },
  fr: {
    connecting: 'Connexion…',
    connectingRemote: 'Connexion à l’instance distante…',
    startingApi: 'Démarrage de l’API OpenCode…',
  },
  'zh-CN': {
    connecting: '正在连接…',
    connectingRemote: '正在连接远程实例…',
    startingApi: '正在启动 OpenCode API…',
  },
  'zh-TW': {
    connecting: '正在連線…',
    connectingRemote: '正在連線至遠端執行個體…',
    startingApi: '正在啟動 OpenCode API…',
  },
  uk: {
    connecting: 'Підключення…',
    connectingRemote: 'Підключення до віддаленого екземпляра…',
    startingApi: 'Запуск OpenCode API…',
  },
  es: {
    connecting: 'Conectando…',
    connectingRemote: 'Conectando con la instancia remota…',
    startingApi: 'Iniciando la API de OpenCode…',
  },
  'pt-BR': {
    connecting: 'Conectando…',
    connectingRemote: 'Conectando à instância remota…',
    startingApi: 'Iniciando a API do OpenCode…',
  },
  ko: {
    connecting: '연결 중…',
    connectingRemote: '원격 인스턴스에 연결 중…',
    startingApi: 'OpenCode API 시작 중…',
  },
  pl: {
    connecting: 'Łączenie…',
    connectingRemote: 'Łączenie ze zdalną instancją…',
    startingApi: 'Uruchamianie API OpenCode…',
  },
  ja: {
    connecting: '接続中…',
    connectingRemote: 'リモートインスタンスに接続中…',
    startingApi: 'OpenCode API を起動中…',
  },
};

export function desktopStartupBootstrapMessage(
  key: DesktopStartupBootstrapKey,
  locale = effectiveLocale(),
): string {
  return (
    DESKTOP_STARTUP_BOOTSTRAP_MESSAGES[locale]?.[key] ??
    DESKTOP_STARTUP_BOOTSTRAP_MESSAGES.en[key]
  );
}

export function isDesktopSplashPhase(phase: DesktopBootPhase): boolean {
  return (
    phase === 'booting' ||
    phase === 'starting-local' ||
    phase === 'starting-opencode' ||
    phase === 'connecting-remote' ||
    phase === 'syncing' ||
    phase === 'remote-error'
  );
}

export function resolveDesktopStartupStatus(
  phase: DesktopBootPhase,
  options?: { remoteHostLabel?: string; locale?: string },
): string {
  const host = options?.remoteHostLabel?.trim() ?? '';
  switch (phase) {
    case 'booting':
      return desktopStartupBootstrapMessage('connecting', options?.locale);
    case 'starting-local':
      return `${t('desktopHostSwitcher.sshPhase.startingServer')}…`;
    case 'starting-opencode':
      return desktopStartupBootstrapMessage('startingApi', options?.locale);
    case 'connecting-remote':
      return host
        ? t('desktopHostSwitcher.startup.connectingTo', { host }).replace(/\.{3}$/, '…')
        : desktopStartupBootstrapMessage('connectingRemote', options?.locale);
    case 'syncing':
      return `${t('sessions.startupSync.title')}…`;
    case 'remote-error':
      return host
        ? t('desktopHostSwitcher.toast.instanceUnreachable', { host })
        : t('onboarding.desktopRecovery.remoteUnreachable.title');
    default:
      return '';
  }
}

export function DesktopStartupSplash(props: {
  statusText?: string;
  actions?: readonly DesktopStartupSplashAction[];
}) {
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
        position: 'relative',
      }}
    >
      {/* Hidden-titlebar drag strip so the window stays draggable during startup */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          height: DESKTOP_GEOMETRY.headerHeight,
        }}
      />

      {/* Electron-aligned centered 120×120 Yuri portrait mark; never shifts when status changes */}
      <YuriMark pixelSize={120} testID="desktop-startup-splash-logo" />

      {/* Single-line status caption anchored 24px below the centered 120px mark (60 + 24 = 84px) */}
      <If when={!!props.statusText || (props.actions?.length ?? 0) > 0}>
        <View
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: '50%',
            marginTop: 84,
            paddingHorizontal: 24,
            alignItems: 'center',
            gap: 16,
          }}
        >
          <If when={!!props.statusText}>
            <Text
              testID="desktop-startup-splash-status"
              style={{
                maxWidth: 360,
                fontSize: 13,
                lineHeight: 18,
                color: p().mutedForeground,
                textAlign: 'center',
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            >
              {props.statusText ?? ''}
            </Text>
          </If>
          <If when={(props.actions?.length ?? 0) > 0}>
            <View
              testID="desktop-startup-splash-actions"
              style={{
                flexDirection: 'row',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
              }}
            >
              <Each of={props.actions ?? []} key={action => action.testID}>
                {action => (
                  <Button
                    testID={action().testID}
                    style={{
                      height: 32,
                      paddingHorizontal: 14,
                      borderRadius: 8,
                      borderWidth: action().primary ? 0 : 1,
                      borderColor: p().border,
                      backgroundColor: action().primary ? p().buttonSolid : 'transparent',
                      alignItems: 'center',
                      justifyContent: 'center',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{
                      backgroundColor: action().primary ? p().buttonSolidHover : p().hover,
                    }}
                    activeStyle={action().primary ? DESKTOP_SOLID_ACTIVE_STYLE : undefined}
                    onPress={() => action().onPress()}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: action().primary ? '500' : '400',
                        color: p().foreground,
                      }}
                    >
                      {action().label}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

type OpenCodeStatus = { openCodeRunning?: boolean; isOpenCodeReady?: boolean };

function isOpenCodeAvailable(res: OpenCodeStatus | null | undefined): boolean {
  return Boolean(res?.openCodeRunning || res?.isOpenCodeReady);
}

async function probeLocalOpenCode(shouldRetry: () => boolean): Promise<boolean> {
  const check = (await native('desktop.localServer.checkOpenCode')) as OpenCodeStatus | null;
  if (isOpenCodeAvailable(check)) return true;
  if (!shouldRetry()) return false;
  const retried = (await native('desktop.localServer.retryOpenCode')) as OpenCodeStatus | null;
  return isOpenCodeAvailable(retried);
}

function createAutoTimeout() {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (handle !== undefined) {
      clearTimeout(handle);
      handle = undefined;
    }
  };
  const schedule = (fn: () => void, delayMs: number) => {
    clear();
    handle = setTimeout(() => {
      handle = undefined;
      fn();
    }, Math.max(0, delayMs));
  };
  cleanup(clear);
  return { schedule, clear };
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

  let alive = true;
  cleanup(() => { alive = false; });
  const pollTimer = createAutoTimeout();
  const copyTimer = createAutoTimeout();
  let lastRetryAt = 0;
  let pollRun = 0;

  // Auto-poll local OpenCode readiness every 2.5s while on the Local tab (matches Electron ChooserScreen).
  effect(() => {
    pollTimer.clear();
    const runId = ++pollRun;
    if (props.mode !== 'needs-opencode' || activeTab() !== 'local') return;
    const isCurrent = () => alive && pollRun === runId;
    const tick = async () => {
      if (!isCurrent()) return;
      try {
        const available = await probeLocalOpenCode(() => {
          const now = Date.now();
          if (now - lastRetryAt < AUTO_RETRY_INTERVAL_MS) return false;
          lastRetryAt = now;
          return true;
        });
        if (!isCurrent()) return;
        if (available) {
          props.onLocalReady();
          return;
        }
      } catch {
        // Keep polling while user installs OpenCode.
      }
      if (isCurrent()) pollTimer.schedule(() => { void tick(); }, POLL_INTERVAL_MS);
    };
    pollTimer.schedule(() => { void tick(); }, POLL_INTERVAL_MS);
    return () => {
      pollRun++;
      pollTimer.clear();
    };
  });

  async function handleCopyInstall() {
    await Clipboard.writeText(INSTALL_COMMAND).catch(() => {});
    if (!alive) return;
    copied.set(true);
    copyTimer.schedule(() => copied.set(false), 2000);
  }

  async function handleManualCheck() {
    if (checking()) return;
    checking.set(true);
    checkError.set('');
    try {
      const available = await probeLocalOpenCode(() => true);
      if (!alive) return;
      if (available) props.onLocalReady();
      else checkError.set(t('onboarding.localSetup.errors.cliNotReady'));
    } catch {
      if (alive) checkError.set(t('onboarding.localSetup.errors.detectionFailed'));
    } finally {
      if (alive) checking.set(false);
    }
  }

  async function handleBrowseBinary() {
    try {
      const picked = (await native('desktop.pickFile')) as { path?: string | null };
      if (alive && picked?.path && picked.path.trim()) {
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
      })) as OpenCodeStatus | null;
      if (!alive) return;
      if (isOpenCodeAvailable(res)) props.onLocalReady();
      else checkError.set(t('onboarding.localSetup.errors.cliNotReady'));
    } catch (err) {
      if (alive) checkError.set(err instanceof Error ? err.message : String(err));
    } finally {
      if (alive) applying.set(false);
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
