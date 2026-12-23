import { cleanup, Clipboard, createAnimatedValue, effect, host, Image, lifecycle, openUrl, platform, reduceMotion, signal, Text, View } from 'nsh';
import { Button, Input, Tab, Tabs } from 'nsh/base';
import { YuriMark } from './branding';
import { buildDesktopStartupConnectingRingUri } from './desktop-illustrations';
import { Icon } from './Icon';
import { effectiveLocale, t } from './i18n';
import { native } from './runtime';
import { loadConnections, refresh } from './state';
import { isSshPhaseBusy, sshPhaseLabel, type SshConnectionPhase } from './desktop-ssh-core';
import { DesktopConnectionSurface } from './desktop-command-palette';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_GLASS_PILL_ACTIVE_STYLE,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopConfirmPop,
  desktopConfigureDisclosureLayout,
  desktopGlassPillHoverStyle,
  DesktopSpinner,
  desktopSpringTransition,
} from './desktop-motion';
import {
  DESKTOP_GEOMETRY,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassInsetFill,
  desktopPalette,
} from './desktop-theme';
import { DesktopOpenCodeReadyCelebration } from './desktop-setup-tour';
import {
  DesktopTourEmblem,
  DesktopTourRise,
  DesktopTourStageCanvas,
  desktopTourGlassCardStyle,
  desktopTourPalette,
  desktopTourWindowSurfaceStyle,
} from './desktop-tour-stage';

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
  options?: { remoteHostLabel?: string; locale?: string; sshPhase?: SshConnectionPhase | null },
): string {
  const host = options?.remoteHostLabel?.trim() ?? '';
  switch (phase) {
    case 'booting':
      return desktopStartupBootstrapMessage('connecting', options?.locale);
    case 'starting-local':
      return `${t('desktopHostSwitcher.sshPhase.startingServer')}…`;
    case 'starting-opencode':
      return desktopStartupBootstrapMessage('startingApi', options?.locale);
    case 'connecting-remote': {
      const base = host
        ? t('desktopHostSwitcher.startup.connectingTo', { host }).replace(/\.{3}$/, '…')
        : desktopStartupBootstrapMessage('connectingRemote', options?.locale);
      if (options?.sshPhase && isSshPhaseBusy(options.sshPhase)) {
        const step = sshPhaseLabel(options.sshPhase).replace(/\.{3}$/, '').replace(/…$/, '');
        if (step) {
          return `${base.replace(/…$/, '')} · ${step}…`;
        }
      }
      return base;
    }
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

function createSplashConnectingPulse(delayMs: number) {
  const opacity = createAnimatedValue(0.6);
  effect(() => {
    if (reduceMotion() || lifecycle() !== 'active') {
      opacity.set(0.6);
      return;
    }
    opacity.set(0.22);
    void opacity.keyframes([0.22, 0.95, 0.95, 0.22], {
      duration: 1600,
      delay: delayMs,
      easing: 'easeInOut',
      iterations: 'infinite',
      frameRate: 24,
    });
    return () => {
      void opacity.stop();
    };
  });
  return opacity;
}

export function DesktopStartupSplash(props: {
  statusText?: string;
  detailText?: string;
  actions?: readonly DesktopStartupSplashAction[];
}) {
  const p = () => desktopPalette();
  const connecting = () => !!props.statusText && !(props.actions?.length ?? 0);
  const pulse1 = createSplashConnectingPulse(0);
  const pulse2 = createSplashConnectingPulse(220);
  const pulse3 = createSplashConnectingPulse(440);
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

      {/* Ambient illustrated orbital connecting ring framing the steady 120px mark while connecting */}
      <If when={connecting()}>
        <View
          testID="desktop-startup-splash-connecting-ring"
          accessible={false}
          style={{
            position: 'absolute',
            left: '50%',
            top: '50%',
            marginLeft: -94,
            marginTop: -94,
            width: 188,
            height: 188,
            pointerEvents: 'none',
          }}
        >
          <Image
            accessible={false}
            src={buildDesktopStartupConnectingRingUri(p())}
            style={{ width: 188, height: 188 }}
          />
        </View>
      </If>

      {/* Electron-aligned centered 120×120 Yuri portrait mark; never shifts when status changes */}
      <YuriMark builtIn pixelSize={120} testID="desktop-startup-splash-logo" />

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
            gap: 12,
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
          <If when={connecting()}>
            <View
              testID="desktop-startup-splash-pulse"
              accessible={false}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}
            >
              <View style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: p().primary ?? p().mutedForeground, opacity: pulse1 }} />
              <View style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: p().primary ?? p().mutedForeground, opacity: pulse2 }} />
              <View style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: p().primary ?? p().mutedForeground, opacity: pulse3 }} />
            </View>
          </If>
          <If when={!!props.detailText}>
            <Text
              testID="desktop-startup-splash-detail"
              style={{
                maxWidth: 420,
                fontSize: 12,
                lineHeight: 16,
                color: p().mutedForeground,
                opacity: 0.78,
                textAlign: 'center',
                numberOfLines: 2,
                textOverflow: 'ellipsis',
              }}
            >
              {props.detailText ?? ''}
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
type InstallProgress = { stage: string; received?: number; total?: number; attempt?: number };
let nextInstallRequest = 0;

function installStageText(progress: InstallProgress | null): string {
  if (!progress) return t('onboarding.localSetup.status.watching');
  switch (progress.stage) {
    case 'download': return t('onboarding.localSetup.progress.download');
    case 'integrity': return t('onboarding.localSetup.progress.integrity');
    case 'extract': return t('onboarding.localSetup.progress.extract');
    case 'write': return t('onboarding.localSetup.progress.write');
    case 'probe': return t('onboarding.localSetup.progress.probe');
    case 'retry': return t('onboarding.localSetup.progress.retry', { attempt: progress.attempt ?? 2 });
    case 'settings': return t('onboarding.localSetup.progress.settings');
    case 'start': return t('onboarding.localSetup.progress.start');
    case 'health': return t('onboarding.localSetup.progress.health');
    default: return t('onboarding.localSetup.progress.prepare');
  }
}

function installDetail(progress: InstallProgress | null): string {
  if (progress?.stage !== 'download' || typeof progress.received !== 'number') {
    return t('onboarding.localSetup.status.autoContinue');
  }
  const { received, total } = progress;
  const mb = (bytes: number) => (bytes / 1_000_000).toFixed(1);
  if (!total || total < received) return `${mb(received)} MB`;
  return `${mb(received)} / ${mb(total)} MB · ${Math.floor(received * 100 / total)}%`;
}

function installError(stage?: string): string {
  switch (stage) {
    case 'download': return t('onboarding.localSetup.errors.download');
    case 'integrity': return t('onboarding.localSetup.errors.integrity');
    case 'extract': return t('onboarding.localSetup.errors.extract');
    case 'write': return t('onboarding.localSetup.errors.write');
    case 'probe': return t('onboarding.localSetup.errors.probe');
    case 'settings': return t('onboarding.localSetup.errors.settings');
    case 'inactive': return t('onboarding.localSetup.errors.inactive');
    default: return t('onboarding.localSetup.errors.installFailed');
  }
}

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
 * - Tab 1: Local OpenCode recovery (auto-polling `/health`, manual retry, custom binary picker)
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
  const installProgress = signal<InstallProgress | null>(null);
  const installing = signal(false);
  let offProgress: (() => void) | undefined;
  cleanup(() => { offProgress?.(); offProgress = undefined; });
  const advancedOpen = signal(false);
  const binaryPath = signal('');
  const checkError = signal('');
  const celebratingReady = signal(false);

  let alive = true;
  cleanup(() => { alive = false; });
  const pollTimer = createAutoTimeout();
  const copyTimer = createAutoTimeout();
  const readyTimer = createAutoTimeout();
  let lastRetryAt = 0;
  let pollRun = 0;

  function triggerLocalReady() {
    if (celebratingReady()) return;
    if (reduceMotion()) {
      props.onLocalReady();
      return;
    }
    celebratingReady.set(true);
    readyTimer.schedule(() => {
      if (alive) props.onLocalReady();
    }, 1050);
  }

  // Auto-poll local OpenCode readiness every 2.5s while on the Local tab (matches Electron ChooserScreen).
  effect(() => {
    pollTimer.clear();
    const runId = ++pollRun;
    if (props.mode !== 'needs-opencode' || activeTab() !== 'local' || celebratingReady() || installing()) return;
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
          triggerLocalReady();
          return;
        }
      } catch {
        // Keep polling while the local service recovers.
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
      if (available) triggerLocalReady();
      else checkError.set(t('onboarding.desktopRecovery.localUnavailable.title'));
    } catch {
      if (alive) checkError.set(t('onboarding.localSetup.errors.detectionFailed'));
    } finally {
      if (alive) checking.set(false);
    }
  }

  async function handleInstall() {
    if (installing() || applying() || checking() || celebratingReady()) return;
    const requestId = ++nextInstallRequest;
    installing.set(true);
    installProgress.set({ stage: 'prepare' });
    checkError.set('');
    try {
      offProgress = host.on('desktop.localServer.installProgress', raw => {
        const event = raw as InstallProgress & { requestId: number };
        if (alive && event?.requestId === requestId && installing()) installProgress.set(event);
      });
      const status = await native<OpenCodeStatus & { installFailure?: string; code?: string }>('desktop.localServer.installOpenCode', { requestId }, { timeout: 0 });
      if (!alive || activeTab() !== 'local') return;
      if (status?.installFailure) {
        const message = installError(status.installFailure);
        checkError.set(status.code ? `${message} (${status.code})` : message);
      } else if (isOpenCodeAvailable(status)) triggerLocalReady();
      else checkError.set(t('onboarding.desktopRecovery.localUnavailable.title'));
    } catch {
      if (alive) checkError.set(t('onboarding.localSetup.errors.installFailed'));
    } finally {
      offProgress?.();
      offProgress = undefined;
      if (alive) {
        installProgress.set(null);
        installing.set(false);
      }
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
      }, { timeout: 0 })) as OpenCodeStatus | null;
      if (!alive || activeTab() !== 'local') return;
      if (isOpenCodeAvailable(res)) triggerLocalReady();
      else checkError.set(t('onboarding.desktopRecovery.localUnavailable.title'));
    } catch {
      if (alive) checkError.set(t('onboarding.desktopRecovery.localUnavailable.title'));
    } finally {
      if (alive) applying.set(false);
    }
  }

  const binaryPlaceholder =
    platform.os === 'windows'
      ? '%USERPROFILE%\\.opencode\\bin\\opencode.exe'
      : '~/.opencode/bin/opencode';
  const tp = () => desktopTourPalette();

  return (
    <View
      testID="desktop-onboarding-chooser"
      style={{
        ...desktopTourWindowSurfaceStyle(),
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      {/* Hidden-titlebar drag strip */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          height: DESKTOP_GEOMETRY.headerHeight,
          zIndex: 4,
        }}
      />

      {/* Full-Stage Aurora Glow, Optical Fiber Ribbons & Ambient Stardust */}
      <If when={!celebratingReady()}>
        <DesktopTourStageCanvas active={() => !celebratingReady()} />
      </If>

      {/* OpenCode Ready Celebration Transition */}
      <If
        when={celebratingReady()}
        else={() => (
          <DesktopTourRise
            delay={40}
            style={{
              ...desktopTourGlassCardStyle({ variant: 'regular', radius: 22 }),
              width: 472,
              maxWidth: '94%',
              padding: 24,
              paddingTop: 18,
              gap: 16,
              zIndex: 2,
              overflow: 'hidden',
            }}
          >
            {/* Header with Compact Orbiting Emblem */}
            <View style={{ alignItems: 'center', gap: 14 }}>
              <DesktopTourEmblem size={60} orbit active={() => !celebratingReady()} />
              <View style={{ alignItems: 'center', gap: 4 }}>
                <Text style={{ fontSize: 20, fontWeight: '600', color: tp().fg, textAlign: 'center', letterSpacing: -0.4 }}>
                  {t('onboarding.chooser.title')}
                </Text>
                <Text style={{ fontSize: 12.5, color: tp().fgMuted, textAlign: 'center', lineHeight: 18 }}>
                  {t('onboarding.chooser.description')}
                </Text>
              </View>
            </View>

            {/* Two-Tab Liquid Glass Segmented Chooser (Local Install vs Connect Remote — matches Electron ChooserScreen) */}
            <Tabs
              orientation="horizontal"
              class="flex-row w-full"
              style={{
                width: '100%',
                flexDirection: 'row',
                backgroundColor: desktopGlassInsetFill(),
                borderRadius: 12,
                borderWidth: 0.5,
                borderColor: desktopGlassDividerColor(),
                padding: 3,
                gap: 3,
              }}
              indicatorClass="inset-y-[3px]"
              indicatorStyle={{
                borderRadius: 9,
                backgroundColor: desktopGlassActiveFill(),
              }}
            >
              {(
                [
                  ['local', 'onboarding.desktopRecovery.localUnavailable.useLocal'],
                  ['remote', 'onboarding.chooser.tabs.connectRemote'],
                ] as const
              ).map(([id, labelKey]) => {
                const active = () => activeTab() === id;
                return (
                  <Tab
                    testID={`desktop-onboarding-tab-${id}`}
                    selected={active()}
                    class="flex-1"
                    style={{
                      flex: 1,
                      minWidth: 0,
                      height: 32,
                      borderRadius: 9,
                      alignItems: 'center',
                      justifyContent: 'center',
                      paddingHorizontal: 12,
                      backgroundColor: 'transparent',
                      ...desktopSpringTransition(),
                    }}
                    onPress={() => activeTab.set(id)}
                  >
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: active() ? '600' : '500',
                        color: active() ? tp().fg : tp().fgMuted,
                      }}
                    >
                      {t(labelKey)}
                    </Text>
                  </Tab>
                );
              })}
            </Tabs>

            {/* Tab 1: Local OpenCode Setup or Local Server Error */}
            <If when={activeTab() === 'local'}>
              <If
                when={props.mode === 'needs-opencode'}
                else={() => (
                  <View
                    style={{
                      ...desktopTourGlassCardStyle({ radius: 16 }),
                      padding: 16,
                      gap: 12,
                    }}
                  >
                    <Text style={{ fontSize: 14, fontWeight: '600', color: tp().fg }}>
                      {t('startup.initRecovery.title')}
                    </Text>
                    <If when={!!props.errorMessage}>
                      <Text style={{ fontSize: 12, color: tp().rose, lineHeight: 18 }}>
                        {props.errorMessage}
                      </Text>
                    </If>
                    <View style={{ flexDirection: 'row', justifyContent: 'center', gap: 8 }}>
                      <Button
                        testID="desktop-onboarding-retry-server"
                        style={{
                          height: 32,
                          paddingHorizontal: 16,
                          borderRadius: 999,
                          backgroundColor: tp().ctaBg,
                          alignItems: 'center',
                          justifyContent: 'center',
                          ...desktopSpringTransition(),
                        }}
                        hoverStyle={{ backgroundColor: tp().ctaHoverBg }}
                        activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                        onPress={props.onRetryLocalServer}
                      >
                        <Text style={{ fontSize: 12.5, fontWeight: '600', color: tp().ctaFg }}>
                          {t('onboarding.desktopRecovery.localUnavailable.retry')}
                        </Text>
                      </Button>
                      <Button
                        style={{
                          height: 32,
                          paddingHorizontal: 16,
                          borderRadius: 999,
                          borderWidth: 0.5,
                          borderColor: desktopGlassDividerColor(),
                          backgroundColor: 'transparent',
                          alignItems: 'center',
                          justifyContent: 'center',
                          ...desktopSpringTransition(),
                        }}
                        hoverStyle={desktopGlassPillHoverStyle({ prominent: true })}
                        activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                        onPress={() => activeTab.set('remote')}
                      >
                        <Text style={{ fontSize: 12.5, color: tp().fg }}>
                          {t('onboarding.chooser.tabs.connectRemote')}
                        </Text>
                      </Button>
                    </View>
                  </View>
                )}
              >
                <View style={{ gap: 14 }}>
                  <If when={host.params.openCodeInstaller === true}>
                    <Button
                      testID="desktop-onboarding-install-opencode"
                      disabled={installing() || applying() || checking()}
                      style={{ ...desktopButtonStyle('solid', 'md'), alignSelf: 'stretch' }}
                      hoverStyle={desktopButtonHoverStyle('solid')}
                      activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                      onPress={() => { void handleInstall(); }}
                    >
                      <Text style={{ fontSize: 13, fontWeight: '600', color: tp().fg }}>
                        {installing() ? t('opencodeUpgrade.screen.installing') : t('onboarding.localSetup.actions.install')}
                      </Text>
                    </Button>
                  </If>
                  <If when={(advancedOpen() || host.params.openCodeInstaller !== true) && platform.os !== 'windows'}>
                    <View
                      style={{
                        ...desktopTourGlassCardStyle({ radius: 14 }),
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        paddingHorizontal: 14,
                        paddingVertical: 12,
                      }}
                    >
                      <If
                        when={copied()}
                        else={
                          <View style={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 5 }}>
                            <Text style={{ fontSize: 12, fontFamily: 'monospace', fontWeight: '600', color: tp().cyan }}>curl</Text>
                            <Text style={{ fontSize: 12, fontFamily: 'monospace', color: tp().fgMuted }}>-fsSL</Text>
                            <Text style={{ fontSize: 12, fontFamily: 'monospace', color: tp().fg }}>https://opencode.ai/v2/install</Text>
                            <Text style={{ fontSize: 12, fontFamily: 'monospace', color: tp().fgMuted }}>|</Text>
                            <Text style={{ fontSize: 12, fontFamily: 'monospace', fontWeight: '600', color: tp().cyan }}>bash</Text>
                          </View>
                        }
                      >
                        <Text style={{ flex: 1, fontSize: 12, fontFamily: 'monospace', color: tp().emerald }}>
                          {t('onboarding.common.status.copiedToClipboard')}
                        </Text>
                      </If>
                      <Button
                        testID="desktop-onboarding-copy-cmd"
                        accessibilityLabel={t('onboarding.common.copyToClipboard')}
                        style={{
                          width: 28,
                          height: 28,
                          borderRadius: 14,
                          backgroundColor: desktopGlassInsetFill(),
                          alignItems: 'center',
                          justifyContent: 'center',
                          ...desktopSpringTransition(),
                        }}
                        hoverStyle={desktopGlassPillHoverStyle({ prominent: true })}
                        activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                        onPress={() => { void handleCopyInstall(); }}
                      >
                        <DesktopConfirmPop active={() => copied()}>
                          <Icon
                            name={copied() ? 'check' : 'file-copy'}
                            size={14}
                            color={copied() ? tp().emerald : tp().fgMuted}
                          />
                        </DesktopConfirmPop>
                      </Button>
                    </View>
                  </If>

                  {/* Liquid Glass Watching status card */}
                  <View
                    style={{
                      ...desktopTourGlassCardStyle({ radius: 14, accent: 'cyan' }),
                      paddingHorizontal: 14,
                      paddingVertical: 11,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                    }}
                  >
                    <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 0 }}>
                      <DesktopSpinner size={14} color={tp().cyan} />
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text testID="desktop-onboarding-install-stage" style={{ fontSize: 12, fontWeight: '500', color: tp().fg }}>
                          {installStageText(installProgress())}
                        </Text>
                        <Text testID="desktop-onboarding-install-detail" style={{ fontSize: 11, color: tp().fgMuted }}>
                          {installDetail(installProgress())}
                        </Text>
                      </View>
                    </View>
                    <Button
                      testID="desktop-onboarding-check-now"
                      disabled={checking() || installing()}
                      style={{
                        display: installing() ? 'none' : 'flex',
                        borderRadius: 999,
                        paddingHorizontal: 12,
                        paddingVertical: 6,
                        backgroundColor: desktopGlassInsetFill(),
                        borderWidth: 0.5,
                        borderColor: desktopGlassDividerColor(),
                        ...desktopSpringTransition(),
                      }}
                      hoverStyle={desktopGlassPillHoverStyle({ prominent: true })}
                      activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                      onPress={() => { void handleManualCheck(); }}
                    >
                      <Text style={{ fontSize: 12, fontWeight: '500', color: tp().fg }}>
                        {checking()
                          ? t('onboarding.localSetup.actions.checking')
                          : t('onboarding.localSetup.actions.checkNow')}
                      </Text>
                    </Button>
                  </View>

                  {/* Docs link + Troubleshoot disclosure */}
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Button
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 4, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 4, ...desktopSpringTransition() }}
                      hoverStyle={desktopGlassPillHoverStyle()}
                      onPress={() => { void openUrl(DOCS_URL).catch(() => {}); }}
                    >
                      <Text style={{ fontSize: 12, color: tp().cyan }}>
                        {t('onboarding.localSetup.docs.default')}
                      </Text>
                      <Icon name="external-link" size={12} color={tp().cyan} />
                    </Button>
                    <Button
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 4, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 4, ...desktopSpringTransition() }}
                      hoverStyle={desktopGlassPillHoverStyle()}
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
                          color={tp().fgMuted}
                        />
                      </View>
                      <Text style={{ fontSize: 12, color: tp().fgMuted }}>
                        {t('onboarding.localSetup.troubleshoot.title')}
                      </Text>
                    </Button>
                  </View>

                  <If when={!!checkError()}>
                    <Text style={{ fontSize: 12, color: tp().rose, textAlign: 'center' }}>
                      {checkError()}
                    </Text>
                  </If>

                  {/* Expandable Troubleshoot & Custom Binary Path */}
                  <If when={advancedOpen()}>
                    <View
                      style={{
                        ...desktopTourGlassCardStyle({ radius: 14 }),
                        gap: 10,
                        padding: 13,
                      }}
                    >
                      <View style={{ gap: 4 }}>
                        <Text style={{ fontSize: 11, color: tp().fgMuted, lineHeight: 16 }}>
                          • {t('onboarding.localSetup.hint.ensurePath')}
                        </Text>
                        <Text style={{ fontSize: 11, color: tp().fgMuted, lineHeight: 16 }}>
                          • {t('onboarding.localSetup.hint.setEnv')}
                        </Text>
                        <Text style={{ fontSize: 11, color: tp().fgMuted, lineHeight: 16 }}>
                          • {t('onboarding.localSetup.hint.missingRuntime')}
                        </Text>
                      </View>
                      <Text style={{ fontSize: 12, fontWeight: '600', color: tp().fg }}>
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
                            borderRadius: 10,
                            borderWidth: 0.5,
                            borderColor: desktopGlassDividerColor(),
                            backgroundColor: desktopGlassInsetFill(),
                            color: tp().fg,
                            fontSize: 12,
                          }}
                        />
                        <Button
                          style={{
                            height: 34,
                            paddingHorizontal: 12,
                            borderRadius: 10,
                            borderWidth: 0.5,
                            borderColor: desktopGlassDividerColor(),
                            backgroundColor: desktopGlassInsetFill(),
                            alignItems: 'center',
                            justifyContent: 'center',
                            ...desktopSpringTransition(),
                          }}
                          hoverStyle={desktopGlassPillHoverStyle({ prominent: true })}
                          activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                          onPress={() => { void handleBrowseBinary(); }}
                        >
                          <Text style={{ fontSize: 12, color: tp().fg }}>
                            {t('onboarding.localSetup.actions.browse')}
                          </Text>
                        </Button>
                      </View>
                      <View style={{ flexDirection: 'row', justifyContent: 'flex-end' }}>
                        <Button
                          disabled={applying() || installing() || !binaryPath().trim()}
                          style={{
                            height: 30,
                            paddingHorizontal: 14,
                            borderRadius: 999,
                            backgroundColor: tp().ctaBg,
                            alignItems: 'center',
                            justifyContent: 'center',
                            opacity: applying() || !binaryPath().trim() ? 0.5 : 1,
                            ...desktopSpringTransition(),
                          }}
                          hoverStyle={applying() || !binaryPath().trim() ? undefined : { backgroundColor: tp().ctaHoverBg }}
                          activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                          onPress={() => { void handleApplyBinary(); }}
                        >
                          <Text style={{ fontSize: 12, fontWeight: '600', color: tp().ctaFg }}>
                            {applying() ? t('common.loading') : t('onboarding.localSetup.actions.apply')}
                          </Text>
                        </Button>
                      </View>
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
          </DesktopTourRise>
        )}
      >
        <DesktopOpenCodeReadyCelebration active={() => celebratingReady()} />
      </If>
    </View>
  );
}
