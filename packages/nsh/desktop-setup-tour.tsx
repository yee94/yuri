import {
  Canvas,
  cleanup,
  Clipboard,
  computed,
  createMotion,
  effect,
  Image,
  lifecycle,
  openUrl,
  platform,
  reduceMotion,
  Scroll,
  signal,
  Storage,
  Text,
  untracked,
  View,
} from 'nsh';
import { hasMacGlass } from './glass-surface';
import { Button, Tab, Tabs } from 'nsh/base';
import { parseSpeechSettings, type SpeechSettings } from '../ui/src/lib/voice/speechSettings';
import { VOLCENGINE_TTS_RESOURCES, VOLCENGINE_TTS_VOICES } from '../ui/src/lib/voice/volcengine-catalog';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import doubaoIcon from './assets/model-icons/doubao.svg';
import magpieLogo from './assets/provider-logos/magpie.svg';
import { assistantQRMatrix } from './assistants-qr';
import { YuriWordmark } from './branding';
import { Icon } from './Icon';
import { t } from './i18n';
import { createInterval, createScopeLane, createStore } from './kit';
import { record, text, type Row } from './model';
import { DesktopNavPageProvider } from './navigation-page';
import { NativeProviderLogo } from './provider-logo';
import { SettingsBasics } from './settings-basics';
import {
  SettingsCompactPaneProvider,
  SettingsGroup,
  SettingsRow,
  SettingsSelect,
  SettingsTextInput,
} from './settings-controls';
import { SettingsIntegration } from './settings-integration';
import { SettingsProviders } from './settings-providers';
import { scopedSettingsPath, settingsMutation, settingsObject, settingsRows } from './settings-protocol';
import {
  classifySwarmLoginError,
  createSwarmSettingsController,
  formatSwarmLoginLink,
  formatSwarmLoginRemaining,
  isSwarmLoginTicketExpired,
  sanitizeSwarmLoginErrorMessage,
  type SwarmSettingsState,
} from './settings-swarm-core';
import { setupTourASRResources, createSetupTourDoubao } from './setup-tour-voice';
import { app } from './state';
import {
  DESKTOP_GLASS_PILL_ACTIVE_STYLE,
  DesktopConfirmPop,
  DesktopSpinner,
  DesktopSpringRefreshIcon,
  desktopGlassPillHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import {
  useDesktopWindowActions,
} from './desktop-state';
import {
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassInsetFill,
} from './desktop-theme';
import { titleBarRightInset } from './desktop-titlebar';
import {
  createDesktopTourStageFx,
  DesktopTourCapabilitiesTheater,
  DesktopTourConnectTopology,
  DesktopTourEmblem,
  DesktopTourGhostCta,
  DesktopTourMagpieConstellation,
  DesktopTourPrimaryCta,
  DesktopTourRise,
  DesktopTourStageCanvas,
  desktopTourGlassCapsuleStyle,
  desktopTourGlassCardHoverStyle,
  desktopTourGlassCardStyle,
  desktopTourPalette,
  desktopTourWindowSurfaceStyle,
} from './desktop-tour-stage';

export type DesktopSetupTourStep = 0 | 1 | 2 | 3 | 4;
type TourSubPage = 'tour' | 'providers' | 'voice' | 'asr' | 'tts' | 'pair';
type DesktopToolId = 'ego-lite' | 'cue';
type DesktopToolStatus = 'installed' | 'missing' | 'unknown';
type TourIconName = Parameters<typeof Icon>[0]['name'];

const SETUP_TOUR_STORAGE_KEY = 'yuri.nsh.desktop.setupTour.v2';
const MAGPIE_PLUGIN_SPEC = 'opencode-magpie-plugin';
const TOOL_PLUGINS = [
  {
    name: 'Eficy',
    spec: '@eficy/opencode2-plugin',
    icon: 'apps-2-ai' as TourIconName,
    descKey: 'tour.eficyDesc' as I18nKey,
    url: 'https://www.npmjs.com/package/@eficy/opencode2-plugin',
    accent: '#38bdf8',
  },
  {
    name: 'yee-profile',
    spec: '@yee94/opencode-profile',
    icon: 'git-branch' as TourIconName,
    descKey: 'tour.profileDesc' as I18nKey,
    url: 'https://www.npmjs.com/package/@yee94/opencode-profile',
    accent: '#818cf8',
  },
] as const;

const FEATURED_PROVIDERS = [
  {
    id: 'openai' as const,
    name: 'OpenAI Codex',
    badge: 'tour.codexBadge' as I18nKey,
    description: 'tour.codexDesc' as I18nKey,
    action: 'tour.codexCta' as I18nKey,
    threadColor: '#10b981',
  },
  {
    id: 'deepseek' as const,
    name: 'DeepSeek',
    badge: 'tour.deepseekBadge' as I18nKey,
    description: 'tour.deepseekDesc' as I18nKey,
    action: 'tour.deepseekCta' as I18nKey,
    threadColor: '#4d6bfe',
  },
] as const;

const MORE_PROVIDERS = [
  { id: 'anthropic', name: 'Anthropic' },
  { id: 'github-copilot', name: 'GitHub Copilot' },
  { id: 'google', name: 'Google Gemini' },
  { id: 'openrouter', name: 'OpenRouter' },
  { id: 'ollama-cloud', name: 'Ollama' },
] as const;

const TOUR_PROVIDERS = [...FEATURED_PROVIDERS, ...MORE_PROVIDERS];
type TourProviderID = (typeof TOUR_PROVIDERS)[number]['id'];

const READY_SUGGESTIONS = [
  {
    id: 'project',
    label: 'tour.readyProjectLabel' as I18nKey,
    desc: 'tour.readyProjectDesc' as I18nKey,
    prompt: 'tour.readyProjectPrompt' as I18nKey,
    icon: 'folder-open' as TourIconName,
    accent: '#38bdf8',
  },
  {
    id: 'tools',
    label: 'tour.readyToolsLabel' as I18nKey,
    desc: 'tour.readyToolsDesc' as I18nKey,
    prompt: 'tour.readyToolsPrompt' as I18nKey,
    icon: 'download' as TourIconName,
    accent: '#34d399',
  },
  {
    id: 'customize',
    label: 'tour.readyCustomizeLabel' as I18nKey,
    desc: 'tour.readyCustomizeDesc' as I18nKey,
    prompt: 'tour.readyCustomizePrompt' as I18nKey,
    icon: 'palette' as TourIconName,
    accent: '#c084fc',
  },
  {
    id: 'recruit',
    label: 'tour.readyRecruitLabel' as I18nKey,
    desc: 'tour.readyRecruitDesc' as I18nKey,
    prompt: 'tour.readyRecruitPrompt' as I18nKey,
    icon: 'robot-2' as TourIconName,
    accent: '#f472b6',
  },
] as const;

const MAGPIE_DOCS_URL = 'https://usemagpie.ai/docs/start';
const OPENCODE_PROVIDERS_DOCS_URL = 'https://opencode.ai/docs/providers/';
const OPENCODE_PLUGINS_DOCS_URL = 'https://opencode.ai/docs/ecosystem/#plugins';
const EGO_LITE_URL = 'https://lite.ego.app/';
const CUE_URL = 'https://usecue.dev/';
const VOLCENGINE_SPEECH_CONSOLE_URL = 'https://console.volcengine.com/speech/new';
const OPENAI_API_KEYS_URL = 'https://platform.openai.com/api-keys';
const RELAY_DOCS_URL = 'https://github.com/yee94/yuri/tree/main/packages/relay-native';
const RELEASES_URL = 'https://github.com/yee94/yuri/releases';

const PROVIDER_CONSOLE_URLS: Readonly<Record<string, string>> = {
  openai: 'https://openai.com/codex/',
  deepseek: 'https://platform.deepseek.com/api_keys',
  anthropic: 'https://console.anthropic.com/settings/keys',
  'github-copilot': 'https://github.com/settings/copilot',
  google: 'https://aistudio.google.com/apikey',
  openrouter: 'https://openrouter.ai/keys',
  'ollama-cloud': 'https://ollama.com/settings/keys',
};

export type DesktopSetupTourRecord = Readonly<{
  step: DesktopSetupTourStep;
  dismissed: boolean;
}>;

type TourStorageLike = {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<unknown>;
};

const VALID_STEPS = new Set<number>([0, 1, 2, 3, 4]);

export async function readDesktopSetupTourProgress(
  hostKey: string,
  storage: TourStorageLike = Storage,
): Promise<DesktopSetupTourRecord> {
  if (!hostKey) return { step: 0, dismissed: false };
  try {
    const raw = await storage.getItem(SETUP_TOUR_STORAGE_KEY);
    if (!raw) return { step: 0, dismissed: false };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const entry = parsed?.[hostKey];
    if (!entry || typeof entry !== 'object') return { step: 0, dismissed: false };
    const rec = entry as { step?: unknown; dismissed?: unknown };
    const step = typeof rec.step === 'number' && VALID_STEPS.has(rec.step)
      ? (rec.step as DesktopSetupTourStep)
      : 0;
    return { step, dismissed: rec.dismissed === true };
  } catch {
    return { step: 0, dismissed: false };
  }
}

export async function saveDesktopSetupTourProgress(
  hostKey: string,
  next: DesktopSetupTourRecord,
  storage: TourStorageLike = Storage,
): Promise<void> {
  if (!hostKey) return;
  try {
    const raw = await storage.getItem(SETUP_TOUR_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const table = parsed && typeof parsed === 'object' ? { ...parsed } : {};
    table[hostKey] = { step: next.step, dismissed: next.dismissed };
    await storage.setItem(SETUP_TOUR_STORAGE_KEY, JSON.stringify(table));
  } catch {
    // Non-fatal persistence failure.
  }
}

/** Matches Electron SetupTourHost eligibility: fresh empty workspace & not yet dismissed on this Host. */
export function shouldAutoOpenDesktopSetupTour(input: {
  connected: boolean;
  projectsLoaded: boolean;
  projectCount: number;
  dismissed: boolean;
}): boolean {
  return input.connected && input.projectsLoaded && input.projectCount === 0 && !input.dismissed;
}

// ============================================================================
// Reusable OpenCode Ready Celebration (used by DesktopOnboardingChooser)
// ============================================================================

export function DesktopOpenCodeReadyCelebration(props: { active?: () => boolean }) {
  const tp = () => desktopTourPalette();
  const stage = createDesktopTourStageFx();
  const isActive = () => props.active?.() ?? true;
  const barMotion = createMotion({ initial: { scaleX: 0 } });

  let alive = true;
  cleanup(() => { alive = false; });

  effect(() => {
    if (!isActive()) return;
    stage.fx.burst(0.5, 0.42, 48, true);
    if (!reduceMotion()) {
      void barMotion
        .play(
          { keyframes: [{ offset: 0, scaleX: 0 }, { offset: 1, scaleX: 1 }] },
          { duration: 960, easing: [0.22, 1, 0.36, 1] },
        )
        .catch(() => {});
    } else {
      barMotion.reset();
    }
  });

  return (
    <View
      testID="desktop-tour-opencode-ready"
      style={{
        position: 'absolute',
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 18,
        paddingHorizontal: 28,
      }}
    >
      <DesktopTourStageCanvas active={isActive} bindFx={stage.bind} />
      <DesktopTourEmblem size={88} orbit pulse emeraldReady active={isActive} />
      <DesktopTourRise delay={100} style={{ alignItems: 'center', gap: 6 }}>
        <Text style={{ fontSize: 21, fontWeight: '600', color: tp().fg, textAlign: 'center', letterSpacing: -0.4 }}>
          {t('tour.openCodeReadyTitle')}
        </Text>
        <Text style={{ fontSize: 13, color: tp().fgMuted, textAlign: 'center', maxWidth: 380 }}>
          {t('tour.openCodeReadySubtitle')}
        </Text>
      </DesktopTourRise>
      <View
        style={{
          width: 180,
          height: 3.5,
          borderRadius: 999,
          backgroundColor: desktopGlassInsetFill(),
          overflow: 'hidden',
        }}
      >
        <View
          style={{
            width: '100%',
            height: '100%',
            borderRadius: 999,
            backgroundColor: tp().emerald,
            transformOrigin: '0% 50%',
            ...barMotion.style,
          }}
        />
      </View>
    </View>
  );
}

// ============================================================================
// Top Luminous Progress Thread & Liquid Glass Stage Navigation
// ============================================================================

function DesktopTourStageHeader(props: {
  firstRun?: boolean;
  activeStep: () => DesktopSetupTourStep;
  disabled: () => boolean;
  onSelectStep: (step: DesktopSetupTourStep) => void;
}) {
  const tp = () => desktopTourPalette();
  const mac = platform.os === 'macos';
  const stages: ReadonlyArray<{ step: DesktopSetupTourStep; labelKey: I18nKey }> = [
    { step: 0, labelKey: 'tour.welcome' },
    { step: 1, labelKey: 'tour.models' },
    { step: 2, labelKey: 'tour.plugins' },
    { step: 3, labelKey: 'tour.connect' },
    { step: 4, labelKey: 'tour.ready' },
  ];

  return (
    <View
      testID="desktop-tour-stage-header"
      desktop={{ windowDrag: true }}
      style={{
        position: 'relative',
        zIndex: 10,
        height: 52,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingLeft: mac ? 78 : 16,
        paddingRight: mac ? 78 : 16,
        gap: 10,
      }}
    >
      <View style={{ flex: 1 }} />
      <View desktop={{ windowDrag: false }}>
        <Tabs
          orientation="horizontal"
          style={{
            ...desktopTourGlassCapsuleStyle({ variant: 'regular' }),
            flexDirection: 'row',
            alignItems: 'center',
            padding: 3,
            gap: 2,
          }}
          indicatorClass="inset-y-[3px]"
          indicatorStyle={{
            borderRadius: 999,
            backgroundColor: tp().ctaBg,
            ...(platform.os !== 'android'
              ? {
                  boxShadow: tp().dark
                    ? '0 2px 10px rgba(255, 255, 255, 0.16)'
                    : '0 2px 10px rgba(15, 23, 42, 0.16)',
                }
              : {}),
          }}
        >
          {stages.map(item => {
            const active = () => props.activeStep() === item.step;
            const completed = () => item.step < props.activeStep();
            return (
              <Tab
                testID={`desktop-tour-step-tab-${item.step}`}
                selected={active()}
                disabled={props.disabled()}
                style={{
                  height: 26,
                  paddingHorizontal: 11,
                  borderRadius: 999,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 4,
                  backgroundColor: 'transparent',
                  ...desktopSpringTransition(),
                }}
                onPress={() => props.onSelectStep(item.step)}
              >
                <If when={completed() && !active()}>
                  <Icon name="check" size={11} color={tp().emerald} />
                </If>
                <Text
                  style={{
                    fontSize: 11.5,
                    fontWeight: active() ? '600' : '500',
                    color: active() ? tp().ctaFg : completed() ? tp().fg : tp().fgMuted,
                  }}
                >
                  {t(item.labelKey)}
                </Text>
              </Tab>
            );
          })}
        </Tabs>
      </View>
      <View style={{ flex: 1, minWidth: titleBarRightInset(props.firstRun ? undefined : 1) }} />
    </View>
  );
}

// ============================================================================
// Inline Pairing v2 QR Glass Panel (Act 3 sub-view)
// ============================================================================

function DesktopTourQrCanvas(props: { value: string; size?: number }) {
  const size = props.size ?? 164;
  const matrix = computed(() => {
    try {
      return assistantQRMatrix(props.value);
    } catch {
      return null;
    }
  });

  return (
    <Canvas
      testID="desktop-tour-qr-canvas"
      accessible
      accessibilityLabel={t('settings.swarm.login.scan')}
      style={{ width: size, height: size, borderRadius: 12 }}
      draw={(cx, { width: w, height: h }) => {
        const grid = matrix();
        cx.clearRect(0, 0, w, h);
        cx.fillStyle = '#FFFFFF';
        cx.beginPath();
        cx.roundRect(0, 0, w, h, 12);
        cx.fill();
        if (!grid) return;
        const pad = 12;
        const cell = (Math.min(w, h) - pad * 2) / grid.length;
        cx.fillStyle = '#090D16';
        for (let r = 0; r < grid.length; r++) {
          const row = grid[r]!;
          for (let c = 0; c < row.length; c++) {
            if (!row[c]) continue;
            cx.fillRect(
              pad + c * cell,
              pad + r * cell,
              Math.ceil(cell * 1.03),
              Math.ceil(cell * 1.03),
            );
          }
        }
      }}
    />
  );
}

function DesktopTourLoginInvitePanel(props: {
  active: () => boolean;
  pairedDevice: () => string | null;
  onPaired: (deviceName: string) => void;
}) {
  const { desktopOpenSettings } = useDesktopWindowActions();
  const tp = () => desktopTourPalette();
  const scopeLane = createScopeLane({ active: props.active });
  const [st, setSt] = createStore({
    swarm: null as SwarmSettingsState | null,
    now: Date.now(),
    copied: false,
    error: '',
  });

  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let autoIssued = false;

  const controller = createSwarmSettingsController({
    request: async () => { throw new Error('settings_operation_stale'); },
    current: () => false,
    changed: next => setSt('swarm', next),
  });

  cleanup(() => {
    if (copyTimer !== undefined) clearTimeout(copyTimer);
    controller.dispose();
  });

  effect(() => {
    const isActive = props.active();
    const lane = scopeLane.lane();
    if (!isActive || !lane) {
      autoIssued = false;
      untracked(() => {
        controller.clearLoginTicket();
        setSt({ copied: false, error: '' });
      });
      return;
    }
    untracked(() => {
      setSt({ copied: false, error: '', now: Date.now() });
      controller.replaceLane({
        request: lane.request,
        current: lane.current,
        changed: next => setSt('swarm', next),
      });
      void controller.refreshStatus().then(() => {
        if (!lane.current() || !untracked(props.active)) return;
        if (controller.state().status?.connected && !autoIssued) {
          autoIssued = true;
          void issueTicket();
        }
      });
    });
  });

  const swarm = () => st.swarm();
  const ticket = () => swarm()?.loginTicket ?? null;
  const expired = () => isSwarmLoginTicketExpired(ticket(), st.now());
  const signedIn = () => Boolean(swarm()?.status?.connected || swarm()?.status?.self);
  const busy = () => swarm()?.busyAction !== null && swarm()?.busyAction !== undefined;
  const pendingRequests = () => swarm()?.pendingRequests ?? [];
  const inviteUrl = computed(() => {
    const cur = ticket();
    if (!cur) return '';
    try {
      return formatSwarmLoginLink(cur);
    } catch {
      return '';
    }
  });

  createInterval(
    () => setSt('now', Date.now()),
    () => (props.active() && ticket() !== null && !expired() ? 1000 : false),
  );

  createInterval(
    () => {
      if (props.active() && lifecycle() === 'active' && signedIn() && !busy()) {
        void controller.refreshStatus();
      }
    },
    () => (props.active() && signedIn() ? 2500 : false),
  );

  async function issueTicket() {
    setSt('error', '');
    try {
      await controller.createLoginTicket();
      setSt({ now: Date.now(), copied: false, error: '' });
    } catch (error) {
      const kind = classifySwarmLoginError(error);
      setSt(
        'error',
        kind === 'unavailable'
          ? t('settings.swarm.status.unavailable')
          : sanitizeSwarmLoginErrorMessage(error) || t('settings.swarm.toast.actionFailed'),
      );
    }
  }

  async function handleCopyCode() {
    if (expired()) return;
    const code = inviteUrl();
    if (!code) return;
    await Clipboard.writeText(code).catch(() => {});
    setSt('copied', true);
    if (copyTimer !== undefined) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => setSt('copied', false), 2000);
  }

  async function handleApprove(requestId: string, label: string) {
    setSt('error', '');
    try {
      await controller.approveJoinRequest(requestId);
      props.onPaired(label);
    } catch (error) {
      setSt('error', sanitizeSwarmLoginErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleReject(requestId: string) {
    setSt('error', '');
    try {
      await controller.rejectJoinRequest(requestId);
    } catch (error) {
      setSt('error', sanitizeSwarmLoginErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  return (
    <View
      testID="desktop-tour-login-invite-panel"
      style={{
        ...desktopTourGlassCardStyle({ radius: 20, accent: props.pairedDevice() ? 'emerald' : 'cyan' }),
        padding: 18,
        gap: 14,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text style={{ fontSize: 15, fontWeight: '600', color: tp().fg }}>
            {t('settings.swarm.login.invite')}
          </Text>
          <Text style={{ fontSize: 12, color: tp().fgMuted }}>
            {t('settings.swarm.login.inviteHint')}
          </Text>
        </View>
        <If when={Boolean(props.pairedDevice())}>
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: 999,
              backgroundColor: tp().dark ? 'rgba(52, 211, 153, 0.16)' : 'rgba(16, 185, 129, 0.12)',
              borderWidth: 0.5,
              borderColor: tp().dark ? 'rgba(52, 211, 153, 0.36)' : 'rgba(5, 150, 105, 0.28)',
            }}
          >
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: tp().emerald }} />
            <Text style={{ fontSize: 11.5, fontWeight: '600', color: tp().emerald }}>
              {props.pairedDevice() ?? ''}
            </Text>
          </View>
        </If>
      </View>

      <If when={!swarm() || (swarm()?.statusPhase === 'loading' && !swarm()?.status)}>
        <View style={{ alignItems: 'center', justifyContent: 'center', paddingVertical: 28, gap: 8 }}>
          <DesktopSpinner size={22} color={tp().cyan} />
          <Text style={{ fontSize: 12, color: tp().fgMuted }}>{t('common.loading')}</Text>
        </View>
      </If>

      <If when={swarm()?.statusPhase === 'unavailable'}>
        <View style={{ gap: 6, paddingVertical: 8 }}>
          <Text style={{ fontSize: 13, fontWeight: '600', color: tp().fg }}>
            {t('settings.swarm.status.unavailable')}
          </Text>
          <Text style={{ fontSize: 12, color: tp().fgMuted }}>
            {swarm()?.statusError || t('settings.swarm.status.unavailableHint')}
          </Text>
        </View>
      </If>

      <If when={swarm()?.statusPhase === 'ready' && !signedIn()}>
        <View style={{ gap: 10, paddingVertical: 6 }}>
          <Text style={{ fontSize: 12.5, color: tp().fgMuted }}>
            {t('settings.swarm.status.signedOut')}
          </Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            <DesktopTourPrimaryCta
              testID="desktop-tour-open-swarm-settings"
              label={t('settings.swarm.account.signIn')}
              onPress={() => desktopOpenSettings({ page: 'swarm', target: 'swarm.account' })}
            />
            <DesktopTourGhostCta
              label={t('tour.pairDownloadApp')}
              icon="external-link"
              bordered
              onPress={() => { void openUrl(RELEASES_URL).catch(() => {}); }}
            />
          </View>
        </View>
      </If>

      <If when={swarm()?.statusPhase === 'ready' && signedIn()}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 18 }}>
          {/* QR Code Glass Frame */}
          <View
            style={{
              ...desktopTourGlassCardStyle({ variant: 'clear', radius: 16 }),
              width: 174,
              height: 174,
              padding: 6,
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <If when={swarm()?.busyAction === 'account:createLoginTicket' && !ticket()}>
              <DesktopSpinner size={24} color={tp().cyan} />
            </If>
            <If when={Boolean(st.error()) && !ticket()}>
              <View style={{ alignItems: 'center', gap: 8, padding: 10 }}>
                <Icon name="scan-2" size={20} color={tp().fgMuted} />
                <Text style={{ fontSize: 11, color: tp().fgMuted, textAlign: 'center' }}>
                  {st.error()}
                </Text>
                <DesktopTourGhostCta
                  label={t('settings.swarm.login.refresh')}
                  icon="refresh"
                  bordered
                  onPress={() => { void issueTicket(); }}
                />
              </View>
            </If>
            <If when={ticket() !== null && expired()}>
              <View style={{ alignItems: 'center', gap: 6, padding: 10 }}>
                <Icon name="time" size={20} color={tp().fgMuted} />
                <Text style={{ fontSize: 11.5, fontWeight: '600', color: tp().fg, textAlign: 'center' }}>
                  {t('settings.swarm.login.expired')}
                </Text>
              </View>
            </If>
            <If when={ticket() !== null && !expired() && Boolean(inviteUrl())}>
              <DesktopTourQrCanvas value={inviteUrl()} size={162} />
            </If>
          </View>

          {/* Controls & Pending Approvals */}
          <View style={{ flex: 1, minWidth: 0, gap: 10 }}>
            <If when={ticket() !== null}>
              <Text style={{ fontSize: 11.5, fontWeight: '600', color: expired() ? tp().fgMuted : tp().emerald, fontVariant: ['tabular-nums'] }}>
                {expired()
                  ? t('settings.swarm.login.expired')
                  : formatSwarmLoginRemaining(ticket()!.expiresAt, st.now())}
              </Text>
            </If>

            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              <Button
                testID="desktop-tour-login-copy"
                disabled={busy() || expired() || !inviteUrl()}
                style={{
                  ...desktopTourGlassCapsuleStyle({ variant: 'clear' }),
                  height: 32,
                  paddingHorizontal: 12,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  opacity: busy() || expired() || !inviteUrl() ? 0.45 : 1,
                  ...desktopSpringTransition(),
                }}
                hoverStyle={
                  busy() || expired() || !inviteUrl()
                    ? undefined
                    : hasMacGlass()
                      ? { glassTintColor: tp().glassTintHover }
                      : desktopGlassPillHoverStyle({ prominent: true })
                }
                activeStyle={busy() || expired() || !inviteUrl() ? undefined : DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                onPress={() => { void handleCopyCode(); }}
              >
                <DesktopConfirmPop active={() => st.copied()}>
                  <Icon
                    name={st.copied() ? 'check' : 'file-copy'}
                    size={13}
                    color={st.copied() ? tp().emerald : tp().fgMuted}
                  />
                </DesktopConfirmPop>
                <Text style={{ fontSize: 12, fontWeight: '500', color: tp().fg }}>
                  {st.copied()
                    ? t('onboarding.common.status.copiedToClipboard')
                    : t('settings.swarm.login.copy')}
                </Text>
              </Button>

              <DesktopTourGhostCta
                testID="desktop-tour-login-refresh"
                label={t('settings.swarm.login.refresh')}
                icon="refresh"
                bordered
                onPress={() => { void issueTicket(); }}
              />

              <DesktopTourGhostCta
                label={t('tour.pairDownloadApp')}
                icon="external-link"
                bordered
                onPress={() => { void openUrl(RELEASES_URL).catch(() => {}); }}
              />
            </View>

            <If when={pendingRequests().length > 0}>
              <View style={{ gap: 6 }}>
                <Each of={pendingRequests()} key={req => req.requestId}>
                  {req => (
                    <View
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 8,
                        paddingHorizontal: 10,
                        paddingVertical: 7,
                        borderRadius: 10,
                        backgroundColor: desktopGlassInsetFill(),
                      }}
                    >
                      <Text style={{ flex: 1, minWidth: 0, fontSize: 12, fontWeight: '500', color: tp().fg, numberOfLines: 1 }}>
                        {req().displayName || req().deviceIdentity}
                      </Text>
                      <DesktopTourGhostCta
                        label={t('settings.swarm.pending.approve')}
                        bordered
                        onPress={() => { void handleApprove(req().requestId, req().displayName || req().deviceIdentity); }}
                      />
                      <DesktopTourGhostCta
                        label={t('settings.swarm.pending.reject')}
                        onPress={() => { void handleReject(req().requestId); }}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}

// ============================================================================
// Inline Volcengine Doubao Voice Sub-Form (Act 2 sub-view)
// ============================================================================

function DesktopTourDoubaoForm(props: {
  active: () => boolean;
  onSaved: () => void;
}) {
  const tp = () => desktopTourPalette();
  const scopeLane = createScopeLane({ active: props.active });
  const [ui, setUi] = createStore({
    data: {} as Record<string, unknown>,
    ready: false,
    busy: false,
    error: '',
    customResource: false,
    customVoice: false,
  });

  const initialLane = scopeLane.lane();
  const voice = createSetupTourDoubao({
    send: initialLane?.request ?? (async () => { throw new Error('host_operation_stale'); }),
    current: scopeLane.current,
    active: () => props.active() && lifecycle() === 'active' && scopeLane.current(),
    changed: state => setUi({ data: state.data, ready: state.ready }),
  });

  effect(() => {
    const lane = scopeLane.lane();
    if (!props.active() || !lane) return;
    void voice.load().catch(() => {
      if (lane.current()) setUi('error', t('settings.voice.volcengine.loadFailed'));
    });
  });

  const val = (key: string) => (typeof ui.data()[key] === 'string' ? (ui.data()[key] as string) : '');

  async function handleSave() {
    if (ui.busy()) return;
    setUi({ busy: true, error: '' });
    try {
      await voice.save();
      props.onSaved();
    } catch (err) {
      setUi('error', err instanceof Error ? err.message : t('tour.operationFailed'));
    } finally {
      setUi('busy', false);
    }
  }

  return (
    <View style={{ gap: 12 }}>
      <If when={!ui.ready() && !ui.error()}>
        <View style={{ alignItems: 'center', paddingVertical: 28 }}>
          <DesktopSpinner size={20} color={tp().cyan} />
        </View>
      </If>
      <If when={ui.ready()}>
        <SettingsGroup label={t('settings.voice.volcengine.name')} description={t('settings.voice.volcengine.asrContextHelp')}>
          <SettingsRow label={t('settings.voice.page.field.apiKey')} description={voice.configured() ? t('tour.saved') : undefined}>
            <SettingsTextInput
              accessibilityLabel={t('settings.voice.page.field.apiKey')}
              value={val('apiKey')}
              masked
              autoCapitalize="none"
              autoCorrect={false}
              disabled={ui.busy()}
              onChange={next => voice.update('apiKey', next)}
            />
          </SettingsRow>
          <SettingsRow label={t('settings.voice.volcengine.resource')} separated>
            <SettingsSelect
              label={t('settings.voice.volcengine.resource')}
              value={ui.customResource() ? '$custom' : val('resourceId')}
              disabled={ui.busy()}
              searchable
              items={[
                ...VOLCENGINE_TTS_RESOURCES.map(i => ({ value: i.value, title: i.label })),
                { value: '$custom', title: t('settings.voice.volcengine.custom') },
              ]}
              onChange={next => {
                setUi('customResource', next === '$custom');
                if (next !== '$custom') voice.update('resourceId', next);
              }}
            />
          </SettingsRow>
          <SettingsRow label={t('settings.voice.volcengine.speaker')} separated>
            <SettingsSelect
              label={t('settings.voice.volcengine.speaker')}
              value={ui.customVoice() ? '$custom' : val('voice')}
              disabled={ui.busy()}
              searchable
              items={[
                ...VOLCENGINE_TTS_VOICES.map(i => ({ value: i.value, title: i.label })),
                { value: '$custom', title: t('settings.voice.volcengine.custom') },
              ]}
              onChange={next => {
                setUi('customVoice', next === '$custom');
                if (next !== '$custom') voice.update('voice', next);
              }}
            />
          </SettingsRow>
          <SettingsRow label={t('settings.voice.volcengine.asrResource')} separated>
            <SettingsSelect
              label={t('settings.voice.volcengine.asrResource')}
              value={val('asrResourceId')}
              disabled={ui.busy()}
              searchable
              items={[...setupTourASRResources]}
              onChange={next => voice.update('asrResourceId', next)}
            />
          </SettingsRow>
        </SettingsGroup>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <Text style={{ fontSize: 11.5, color: tp().fgMuted, flex: 1 }}>
            {t('tour.voiceQuota')}
          </Text>
          <DesktopTourPrimaryCta
            testID="desktop-tour-voice-save"
            label={t('settings.common.actions.saveChanges')}
            busy={ui.busy()}
            onPress={() => { void handleSave(); }}
          />
        </View>
      </If>
      <If when={Boolean(ui.error())}>
        <Text style={{ fontSize: 12, color: tp().rose }}>{ui.error()}</Text>
      </If>
    </View>
  );
}

// ============================================================================
// Main 5-Act Liquid Glass Desktop Setup Tour
// ============================================================================

export function DesktopSetupTour(props?: {
  open?: () => boolean;
  onSetupOpenCode?: () => void;
  firstRun?: boolean;
  initialStep?: DesktopSetupTourStep;
  onClose?: () => void;
  onStartChat?: (initialPrompt?: string) => void;
}) {
  const { desktopCurrentDirectory, desktopOpenNewSession, desktopState } = useDesktopWindowActions();
  const isOpen = () => props?.open?.() ?? true;
  const tp = () => desktopTourPalette();
  const stage = createDesktopTourStageFx();
  const scopeLane = createScopeLane({ active: isOpen });

  const [tour, setTour] = createStore({
    step: (props?.initialStep ?? 0) as DesktopSetupTourStep,
    page: 'tour' as TourSubPage,
    providerMode: 'magpie' as 'magpie' | 'other',
    inlineProvider: null as TourProviderID | null,
    selectedPlugins: TOOL_PLUGINS.map(p => p.spec) as string[],
    magpieApplied: false,
    directConnected: false,
    awake: false,
    savedPlugins: [] as string[],
    desktopTools: { 'ego-lite': 'unknown', cue: 'unknown' } as Record<DesktopToolId, DesktopToolStatus>,
    toolsLoading: false,
    speech: null as SpeechSettings | null,
    voiceSaved: false,
    pairedDevice: null as string | null,
    busy: false,
    error: '',
    createProvider: false,
  });

  const hostKey = computed(() => {
    const conn = app.connection();
    return conn ? `${conn.id}:${conn.url}` : 'local';
  });

  const directory = computed(() => desktopCurrentDirectory(app.projects()));

  // Hydrate saved step when tour opens (unless explicit initialStep override was passed)
  let wasOpen = false;
  effect(() => {
    const openNow = isOpen();
    if (openNow && !wasOpen) {
      wasOpen = true;
      const key = untracked(hostKey);
      if (props?.initialStep !== undefined) {
        setTour({ step: props.initialStep, page: 'tour', error: '', awake: false, inlineProvider: null });
        if (props.initialStep === 4) stage.fx.confetti();
      } else {
        void readDesktopSetupTourProgress(key).then(saved => {
          if (!untracked(isOpen)) return;
          setTour({ step: saved.step, page: 'tour', error: '', awake: false, inlineProvider: null });
          if (saved.step === 4) stage.fx.confetti();
        });
      }
    } else if (!openNow) {
      wasOpen = false;
    }
  });

  // Load desktop tools & speech status when entering Act 2
  async function loadCapabilitiesStatus() {
    const lane = scopeLane.lane();
    if (!lane) return;
    setTour('toolsLoading', true);
    try {
      const [toolsRes, speechRes] = await Promise.allSettled([
        lane.request('/api/yuri/onboarding/desktop-tools'),
        lane.request('/api/voice/settings'),
      ]);
      if (!lane.current()) return;
      if (toolsRes.status === 'fulfilled') {
        const obj = settingsObject(toolsRes.value);
        const map = record(obj.tools);
        const parse = (v: unknown): DesktopToolStatus =>
          v === 'installed' || v === 'missing' || v === 'unknown' ? v : 'unknown';
        setTour('desktopTools', {
          'ego-lite': parse(map['ego-lite']),
          cue: parse(map.cue),
        });
      } else {
        setTour('desktopTools', { 'ego-lite': 'unknown', cue: 'unknown' });
      }
      if (speechRes.status === 'fulfilled') {
        setTour('speech', parseSpeechSettings(settingsObject(speechRes.value)));
      }
    } finally {
      if (lane.current()) setTour('toolsLoading', false);
    }
  }

  effect(() => {
    if (isOpen() && tour.step() === 2) {
      void loadCapabilitiesStatus();
    }
  });

  function moveStep(next: DesktopSetupTourStep) {
    setTour({
      step: next,
      page: 'tour',
      inlineProvider: null,
      awake: false,
      error: '',
    });
    void saveDesktopSetupTourProgress(untracked(hostKey), { step: next, dismissed: false });
    stage.fx.stepPulse((next + 1) / 5);
    if (next === 4) {
      setTimeout(() => {
        if (untracked(isOpen) && untracked(tour.step) === 4) stage.fx.confetti();
      }, 140);
    }
  }

  function dismissTour() {
    const currentStep = untracked(tour.step);
    void saveDesktopSetupTourProgress(untracked(hostKey), { step: currentStep, dismissed: true });
    if (props?.onClose) props.onClose();
    else desktopState.setupTourOpen.set(false);
  }

  function finishAndStartChat(initialPrompt?: string) {
    void saveDesktopSetupTourProgress(untracked(hostKey), { step: 4, dismissed: true });
    if (props?.onStartChat) {
      props.onStartChat(initialPrompt);
      return;
    }
    desktopState.setupTourOpen.set(false);
    desktopOpenNewSession(undefined, undefined, initialPrompt);
  }

  async function savePluginsBatch(specs: readonly string[]): Promise<boolean> {
    if (!specs.length) return true;
    const lane = scopeLane.lane();
    if (!lane) return false;
    try {
      await lane.request('/api/config/plugins', 'PUT', { specs });
      return true;
    } catch {
      // Fallback for older Hosts exposing per-entry POST /api/config/plugins/entry
      const dir = untracked(directory);
      let ok = true;
      for (const spec of specs) {
        try {
          const mut = settingsMutation('plugins', '', { spec, scope: 'user' }, true);
          await lane.request(scopedSettingsPath(mut.path, dir), mut.method, mut.body);
        } catch {
          ok = false;
        }
      }
      return ok;
    }
  }

  async function verifyDirectModelsAvailable(): Promise<boolean> {
    const lane = scopeLane.lane();
    if (!lane) return false;
    const dir = untracked(directory);
    const data = settingsObject(
      await lane.request(scopedSettingsPath('/api/config/catalog/providers', dir)),
    );
    const providers = settingsRows(data.providers);
    return providers.some(
      pr => pr.models && typeof pr.models === 'object' && !Array.isArray(pr.models) && Object.keys(pr.models).length > 0,
    );
  }

  async function handleProceed() {
    if (tour.busy()) return;
    const step = tour.step();
    setTour({ busy: true, error: '' });
    try {
      if (step === 1) {
        if (tour.providerMode() === 'magpie') {
          const ok = await savePluginsBatch([MAGPIE_PLUGIN_SPEC]);
          if (!ok) {
            setTour('error', t('tour.saveFailed', { names: 'Magpie' }));
            return;
          }
          setTour({ magpieApplied: true, awake: true, page: 'tour', inlineProvider: null });
          stage.fx.burst(0.5, 0.36, 56);
          return;
        }
        const hasModels = await verifyDirectModelsAvailable();
        if (!hasModels) {
          setTour('error', t('tour.noModels'));
          return;
        }
        setTour({ directConnected: true, awake: true, page: 'tour', inlineProvider: null });
        stage.fx.burst(0.5, 0.36, 56);
        return;
      }

      if (step === 2) {
        const selected = tour.selectedPlugins();
        if (selected.length > 0) {
          const ok = await savePluginsBatch(selected);
          if (!ok) {
            setTour('error', t('tour.saveFailed', { names: selected.join(', ') }));
            return;
          }
        }
        setTour('savedPlugins', [...selected]);
        moveStep(3);
      }
    } catch {
      setTour('error', t('tour.operationFailed'));
    } finally {
      setTour('busy', false);
    }
  }

  function togglePlugin(spec: string) {
    const cur = tour.selectedPlugins();
    setTour(
      'selectedPlugins',
      cur.includes(spec) ? cur.filter(s => s !== spec) : [...cur, spec],
    );
  }

  const isVoiceConfigured = () => Boolean(tour.speech()?.configured || tour.voiceSaved());
  const isVoiceSubPage = () => tour.page() === 'voice' || tour.page() === 'asr' || tour.page() === 'tts';

  const summaryItems = computed(() => {
    const items: Array<{ id: string; label: string }> = [];
    if (tour.magpieApplied()) items.push({ id: 'magpie', label: 'Magpie' });
    if (tour.directConnected()) items.push({ id: 'models', label: t('tour.models') });
    for (const pl of TOOL_PLUGINS) {
      if (tour.savedPlugins().includes(pl.spec)) items.push({ id: pl.spec, label: pl.name });
    }
    if (isVoiceConfigured()) items.push({ id: 'voice', label: t('tour.summaryVoice') });
    if (tour.pairedDevice()) items.push({ id: 'paired', label: t('tour.summaryPaired') });
    return items;
  });

  const selectProvider = (id: TourProviderID) => {
    setTour({ providerMode: 'other', inlineProvider: tour.inlineProvider() === id ? null : id, error: '' });
  };
  const openProviderCatalog = () => setTour({ awake: false, providerMode: 'other', inlineProvider: null, page: 'providers', createProvider: false, error: '' });
  const providerConnected = () => {
    setTour({ directConnected: true, awake: true, inlineProvider: null, page: 'tour', createProvider: false });
    stage.fx.burst(0.5, 0.36, 56);
  };

  const welcomeTitleParts = () => t('tour.welcomeTitle').split('Yuri');

  return (
    <View testID="desktop-setup-tour-shell" style={desktopTourWindowSurfaceStyle()}>
        {/* Behind-Glass GPU/2D Particle, Aurora & Flowing Silk Ribbon Engine */}
        <DesktopTourStageCanvas
          active={isOpen}
          showRibbons={() => tour.page() === 'tour'}
          bindFx={stage.bind}
        />

        {/* Floating Liquid Glass Stage Pill in Native Hidden Titlebar */}
        <DesktopTourStageHeader
          firstRun={props?.firstRun}
          activeStep={() => tour.step()}
          disabled={() => tour.busy()}
          onSelectStep={moveStep}
        />

        {/* Main Scrollable Stage Viewport */}
        <Scroll
          style={{ flex: 1, minHeight: 0, zIndex: 4 }}
          contentStyle={{
            paddingHorizontal: 26,
            paddingTop: 6,
            paddingBottom: 14,
            flexGrow: 1,
          }}
        >
          {/* Embedded Sub-View: All Providers Catalog */}
          <If when={tour.page() === 'providers'}>
            <View style={{ gap: 12, flex: 1 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <Text style={{ fontSize: 15, fontWeight: '600', color: tp().fg }}>
                  {t('tour.modelsHeading')}
                </Text>
                <Button
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 4 }}
                  onPress={() => { void openUrl(OPENCODE_PROVIDERS_DOCS_URL).catch(() => {}); }}
                >
                  <Text style={{ fontSize: 12, color: tp().cyan }}>{t('tour.providerDocs')} ↗</Text>
                </Button>
              </View>
              <View style={{ ...desktopTourGlassCardStyle({ radius: 16 }), padding: 12, flex: 1 }}>
                <DesktopNavPageProvider suppressBack>
                  <SettingsCompactPaneProvider value={true}>
                    <Each of={[tour.createProvider()]} key={create => String(create)}>{create =>
                      <SettingsProviders
                        page="providers"
                        create={create()}
                        directory={directory()}
                        active={isOpen() && tour.page() === 'providers'}
                        onBack={() => setTour('createProvider', false)}
                        onOpen={route => setTour('createProvider', !!route.create)}
                        onSetupConnected={providerConnected}
                        onSetupOpenCode={app.connection()?.id === 'local' ? props?.onSetupOpenCode : undefined}
                        onConnect={() => {}}
                      />
                    }</Each>
                  </SettingsCompactPaneProvider>
                </DesktopNavPageProvider>
              </View>
            </View>
          </If>

          {/* Embedded Sub-View: Voice (Doubao / ASR / TTS) */}
          <If when={isVoiceSubPage()}>
            <View style={{ gap: 14 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <Tabs
                  orientation="horizontal"
                  style={{
                    flexDirection: 'row',
                    backgroundColor: desktopGlassInsetFill(),
                    borderRadius: 999,
                    padding: 3,
                    gap: 3,
                  }}
                  indicatorClass="inset-y-[3px]"
                  indicatorStyle={{ borderRadius: 999, backgroundColor: desktopGlassActiveFill() }}
                >
                  {(
                    [
                      ['voice', 'settings.voice.volcengine.name'],
                      ['asr', 'settings.voice.page.section.speechRecognition'],
                      ['tts', 'tour.readAloudTitle'],
                    ] as ReadonlyArray<readonly ['voice' | 'asr' | 'tts', I18nKey]>
                  ).map(([id, labelKey]) => (
                    <Tab
                      selected={tour.page() === id}
                      style={{
                        height: 28,
                        paddingHorizontal: 12,
                        borderRadius: 999,
                        alignItems: 'center',
                        justifyContent: 'center',
                        backgroundColor: 'transparent',
                        ...desktopSpringTransition(),
                      }}
                      onPress={() => setTour('page', id)}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: tour.page() === id ? '600' : '500',
                          color: tour.page() === id ? tp().fg : tp().fgMuted,
                        }}
                      >
                        {t(labelKey)}
                      </Text>
                    </Tab>
                  ))}
                </Tabs>
                <Button
                  style={{ paddingVertical: 4 }}
                  onPress={() => {
                    void openUrl(
                      tour.page() === 'tts' ? OPENAI_API_KEYS_URL : VOLCENGINE_SPEECH_CONSOLE_URL,
                    ).catch(() => {});
                  }}
                >
                  <Text style={{ fontSize: 12, color: tp().cyan }}>
                    {tour.page() === 'tts'
                      ? `OpenAI · ${t('settings.voice.page.field.apiKey')}`
                      : t('tour.voiceConsole')} ↗
                  </Text>
                </Button>
              </View>

              <View style={{ ...desktopTourGlassCardStyle({ radius: 18 }), padding: 16 }}>
                <If when={tour.page() === 'voice'}>
                  <DesktopTourDoubaoForm
                    active={() => isOpen() && tour.page() === 'voice'}
                    onSaved={() => {
                      setTour({ voiceSaved: true, page: 'tour' });
                      stage.fx.burst(0.5, 0.42, 34, true);
                    }}
                  />
                </If>
                <If when={tour.page() === 'asr' || tour.page() === 'tts'}>
                  <DesktopNavPageProvider suppressBack>
                    <SettingsCompactPaneProvider value={true}>
                      <SettingsBasics
                        page="voice"
                        target={tour.page() === 'asr' ? 'voice.sttProvider' : 'voice.voiceProvider'}
                        active={isOpen() && (tour.page() === 'asr' || tour.page() === 'tts')}
                        onBack={() => setTour('page', 'tour')}
                        onOpen={() => {}}
                        onConnect={() => {}}
                      />
                    </SettingsCompactPaneProvider>
                  </DesktopNavPageProvider>
                </If>
              </View>
            </View>
          </If>

          {/* Primary 5-Act Tour Views */}
          <If when={tour.page() === 'tour' || tour.page() === 'pair'}>
            {/* ============ ACT 0: WELCOME ============ */}
            <If when={tour.step() === 0}>
              <View
                testID="desktop-tour-act-welcome"
                style={{
                  flex: 1,
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 16,
                  paddingBottom: 18,
                }}
              >
                <DesktopTourEmblem size={92} orbit assemble active={() => isOpen() && tour.step() === 0} />

                <DesktopTourRise delay={860} style={{ alignItems: 'center', gap: 8 }}>
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexWrap: 'wrap',
                      gap: 8,
                    }}
                  >
                    {welcomeTitleParts().map((part, idx) => (
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                        <If when={idx > 0}>
                          <YuriWordmark pixelWidth={68} />
                        </If>
                        <If when={Boolean(part.trim())}>
                          <Text
                            style={{
                              fontSize: 27,
                              fontWeight: '600',
                              color: tp().fg,
                              letterSpacing: -0.5,
                            }}
                          >
                            {part.trim()}
                          </Text>
                        </If>
                      </View>
                    ))}
                  </View>

                  <Text
                    style={{
                      fontSize: 13.5,
                      lineHeight: 21,
                      color: tp().fgMuted,
                      textAlign: 'center',
                      maxWidth: 390,
                    }}
                  >
                    {t('tour.welcomeSubtitle')}
                  </Text>
                </DesktopTourRise>

                <DesktopTourRise
                  delay={1080}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 10,
                    marginTop: 6,
                  }}
                >
                  <DesktopTourPrimaryCta
                    testID="desktop-tour-start-setup"
                    label={t('tour.startSetup')}
                    trailingIcon="arrow-right"
                    large
                    onPress={() => moveStep(1)}
                  />
                  <DesktopTourGhostCta
                    testID="desktop-tour-skip-guide"
                    label={t('tour.skipGuide')}
                    bordered
                    onPress={dismissTour}
                  />
                </DesktopTourRise>
              </View>
            </If>

            {/* ============ ACT 1: MODELS ============ */}
            <If when={tour.step() === 1}>
              <If
                when={tour.awake()}
                else={
                  <View
                    testID="desktop-tour-act-models"
                    style={{
                      gap: 12,
                      ...(tour.inlineProvider() ? {} : { flex: 1, justifyContent: 'center', paddingBottom: 10 }),
                    }}
                  >
                    <DesktopTourRise delay={0} style={{ gap: 3 }}>
                      <Text style={{ fontSize: 19, fontWeight: '600', color: tp().fg, letterSpacing: -0.35 }}>
                        {t('tour.modelsHeading')}
                      </Text>
                      <Text style={{ fontSize: 12.5, lineHeight: 18, color: tp().fgMuted }}>
                        {t('tour.modelsSubtitle')}
                      </Text>
                    </DesktopTourRise>

                    {/* Flagship Magpie Hero Liquid Glass Card + Live Constellation */}
                    <DesktopTourRise delay={50}>
                      <Button
                        testID="desktop-tour-magpie-card"
                        style={{
                          ...desktopTourGlassCardStyle({
                            selected: tour.providerMode() === 'magpie',
                            variant: 'regular',
                            radius: 18,
                          }),
                          paddingHorizontal: 16,
                          paddingVertical: 14,
                          flexDirection: 'row',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 14,
                          position: 'relative',
                          overflow: 'hidden',
                          ...desktopSpringTransition(),
                        }}
                        hoverStyle={desktopTourGlassCardHoverStyle(tour.providerMode() === 'magpie')}
                        activeStyle={{ transform: [{ scale: 0.992 }] }}
                        onPress={() => {
                          setTour({
                            providerMode: tour.providerMode() === 'magpie' ? 'other' : 'magpie',
                            inlineProvider: null,
                            error: '',
                          });
                        }}
                      >
                        <View style={{ flex: 1, minWidth: 0, gap: 10 }}>
                          <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 11 }}>
                            <View
                              style={{
                                width: 36,
                                height: 36,
                                borderRadius: 11,
                                ...(platform.os !== 'android' && platform.os === 'macos' ? { borderCurve: 'continuous' as const } : {}),
                                backgroundColor: tp().dark ? 'rgba(56, 189, 248, 0.16)' : 'rgba(14, 165, 233, 0.12)',
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0,
                              }}
                            >
                              <Image
                                src={magpieLogo}
                                accessible={false}
                                style={{
                                  width: 20,
                                  height: 20,
                                  objectFit: 'contain',
                                  tintColor: tp().cyan,
                                }}
                              />
                            </View>
                            <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                                <Text style={{ fontSize: 15.5, fontWeight: '600', color: tp().fg }}>
                                  Magpie
                                </Text>
                                <View
                                  style={{
                                    flexDirection: 'row',
                                    alignItems: 'center',
                                    gap: 4,
                                    paddingHorizontal: 7.5,
                                    paddingVertical: 2,
                                    borderRadius: 999,
                                    backgroundColor: tour.providerMode() === 'magpie'
                                      ? (tp().dark ? 'rgba(56, 189, 248, 0.22)' : 'rgba(14, 165, 233, 0.16)')
                                      : desktopGlassInsetFill(),
                                  }}
                                >
                                  <Icon
                                    name={tour.providerMode() === 'magpie' ? 'check' : 'sparkling'}
                                    size={10.5}
                                    color={tp().cyan}
                                  />
                                  <Text style={{ fontSize: 10.5, fontWeight: '600', color: tp().cyan }}>
                                    {t(tour.providerMode() === 'magpie' ? 'tour.recommendedChecked' : 'tour.recommended')}
                                  </Text>
                                </View>
                              </View>
                              <Text style={{ fontSize: 12, lineHeight: 17.5, color: tp().fgMuted }}>
                                {t('tour.magpieShortDesc')}
                              </Text>
                            </View>
                          </View>

                          <Button
                            style={{ alignSelf: 'flex-start', paddingVertical: 1 }}
                            onPress={() => { void openUrl(MAGPIE_DOCS_URL).catch(() => {}); }}
                          >
                            <Text style={{ fontSize: 11.5, color: tp().cyan }}>{t('tour.docs')} ↗</Text>
                          </Button>
                        </View>

                        <DesktopTourMagpieConstellation
                          active={() => tour.providerMode() === 'magpie'}
                          running={() => isOpen() && tour.step() === 1 && !tour.awake()}
                        />
                      </Button>
                    </DesktopTourRise>

                    {/* 2-Column Direct Flagship Providers: OpenAI Codex & DeepSeek */}
                    <DesktopTourRise delay={100} style={{ flexDirection: 'row', gap: 10 }}>
                      {FEATURED_PROVIDERS.map(prov => {
                        const expanded = () => tour.inlineProvider() === prov.id;
                        return (
                          <Button
                            testID={`desktop-tour-provider-${prov.id}`}
                            style={{
                              ...desktopTourGlassCardStyle({
                                selected: expanded(),
                                variant: expanded() ? 'regular' : 'clear',
                                radius: 16,
                              }),
                              flex: 1,
                              minWidth: 0,
                              paddingHorizontal: 14,
                              paddingVertical: 12,
                              gap: 8,
                              position: 'relative',
                              overflow: 'hidden',
                              alignItems: 'flex-start',
                              ...desktopSpringTransition(),
                            }}
                            hoverStyle={desktopTourGlassCardHoverStyle(expanded())}
                            activeStyle={{ transform: [{ scale: 0.985 }] }}
                            onPress={() => selectProvider(prov.id)}
                          >
                            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: 8 }}>
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                                <View
                                  style={{
                                    width: 28,
                                    height: 28,
                                    borderRadius: 9,
                                    backgroundColor: desktopGlassInsetFill(),
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    flexShrink: 0,
                                  }}
                                >
                                  <NativeProviderLogo providerID={prov.id} size={16} />
                                </View>
                                <Text style={{ fontSize: 13.5, fontWeight: '600', color: tp().fg, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                                  {prov.name}
                                </Text>
                              </View>
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                                <View
                                  style={{
                                    paddingHorizontal: 6.5,
                                    paddingVertical: 2,
                                    borderRadius: 999,
                                    backgroundColor: desktopGlassInsetFill(),
                                  }}
                                >
                                  <Text style={{ fontSize: 10, fontWeight: '500', color: tp().fgMuted }}>
                                    {t(prov.badge)}
                                  </Text>
                                </View>
                                <Icon name="arrow-right-s" size={14} color={expanded() ? tp().cyan : tp().fgSubtle} />
                              </View>
                            </View>
                            <Text style={{ fontSize: 11.5, lineHeight: 16.5, color: tp().fgMuted }}>
                              {t(prov.description)}
                            </Text>
                          </Button>
                        );
                      })}
                    </DesktopTourRise>

                    {/* Keep each provider's credentials and authorization attempts in its own form. */}
                    <Each of={TOUR_PROVIDERS.filter(prov => prov.id === tour.inlineProvider())} key={prov => prov.id}>{prov =>
                      <View style={{ ...desktopTourGlassCardStyle({ variant: 'regular', radius: 16, accent: 'indigo' }), padding: 14, gap: 10 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                          <Text style={{ fontSize: 13, fontWeight: '600', color: tp().fg }}>
                            {prov().name}
                          </Text>
                          <Button
                            onPress={() => {
                              const url = PROVIDER_CONSOLE_URLS[prov().id] ?? OPENCODE_PROVIDERS_DOCS_URL;
                              void openUrl(url).catch(() => {});
                            }}
                          >
                            <Text style={{ fontSize: 11.5, color: tp().cyan }}>{t('tour.consoleLink')} ↗</Text>
                          </Button>
                        </View>
                        <SettingsIntegration
                          integrationID={prov().id}
                          setupMode={prov().id === 'github-copilot' ? 'oauth' : 'key'}
                          onSetupOpenCode={app.connection()?.id === 'local' ? props?.onSetupOpenCode : undefined}
                          directory={directory()}
                          onSaved={providerConnected}
                        />
                      </View>
                    }</Each>

                    {/* More Providers Liquid Glass Pill Strip */}
                    <DesktopTourRise delay={150} style={{ gap: 7, marginTop: 2 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                        <Text style={{ fontSize: 11.5, fontWeight: '500', color: tp().fgSubtle }}>
                          {t('tour.moreProviders')}
                        </Text>
                        <Button
                          testID="desktop-tour-provider-catalog"
                          onPress={openProviderCatalog}
                        >
                          <Text style={{ fontSize: 11.5, color: tp().cyan }}>
                            {t('settings.page.providers.title')} →
                          </Text>
                        </Button>
                      </View>
                      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                        {MORE_PROVIDERS.map(item => (
                          <Button
                            testID={`desktop-tour-provider-${item.id}`}
                            style={{
                              ...desktopTourGlassCapsuleStyle({ variant: 'clear', tint: tour.inlineProvider() === item.id ? tp().glassTintSelected : undefined }),
                              height: 28,
                              paddingHorizontal: 10,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 5,
                              ...desktopSpringTransition(),
                            }}
                            hoverStyle={
                              hasMacGlass()
                                ? { glassTintColor: tp().glassTintHover }
                                : desktopGlassPillHoverStyle({ prominent: true })
                            }
                            activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                            onPress={() => selectProvider(item.id)}
                          >
                            <NativeProviderLogo providerID={item.id} size={12} />
                            <Text style={{ fontSize: 11.5, fontWeight: '500', color: tp().fg }}>
                              {item.name}
                            </Text>
                          </Button>
                        ))}
                      </View>
                    </DesktopTourRise>
                  </View>
                }
              >
                {/* Act 1 Awake Celebration State */}
                <View
                  testID="desktop-tour-awake"
                  style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16, paddingBottom: 16 }}
                >
                  <DesktopTourEmblem size={90} orbit pulse active={() => isOpen() && tour.awake()} />
                  <DesktopTourRise delay={120} style={{ alignItems: 'center', gap: 6 }}>
                    <Text style={{ fontSize: 22, fontWeight: '600', color: tp().fg, textAlign: 'center', letterSpacing: -0.4 }}>
                      {t('tour.awakeTitle')}
                    </Text>
                    <Text style={{ fontSize: 13, color: tp().fgMuted, textAlign: 'center', maxWidth: 380 }}>
                      {t('tour.credentialsLocalNote')}
                    </Text>
                  </DesktopTourRise>
                  <DesktopTourRise delay={220} style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <DesktopTourGhostCta
                      label={t('tour.addAnotherProvider')}
                      bordered
                      onPress={openProviderCatalog}
                    />
                    <DesktopTourPrimaryCta
                      testID="desktop-tour-awake-next"
                      label={t('tour.nextStep')}
                      trailingIcon="arrow-right"
                      onPress={() => moveStep(2)}
                    />
                  </DesktopTourRise>
                </View>
              </If>
            </If>

            {/* ============ ACT 2: PLUGINS & CAPABILITIES ============ */}
            <If when={tour.step() === 2}>
              <View testID="desktop-tour-act-capabilities" style={{ gap: 10 }}>
                <DesktopTourRise delay={0} style={{ gap: 3 }}>
                  <Text style={{ fontSize: 19, fontWeight: '600', color: tp().fg, letterSpacing: -0.35 }}>
                    {t('tour.pluginsHeading')}
                  </Text>
                  <Text style={{ fontSize: 12.5, lineHeight: 18, color: tp().fgMuted }}>
                    {t('tour.pluginsSubtitle')}
                  </Text>
                </DesktopTourRise>

                {/* Live Capabilities Theater */}
                <DesktopTourRise delay={40}>
                  <DesktopTourCapabilitiesTheater active={() => isOpen() && tour.step() === 2 && tour.page() === 'tour'} />
                </DesktopTourRise>

                {/* Recommended Plugins 2-Column Liquid Glass Bento */}
                <DesktopTourRise delay={85} style={{ gap: 6 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 11.5, fontWeight: '600', color: tp().fgMuted }}>
                      {t('tour.recommendedPlugins')}
                    </Text>
                    <Button onPress={() => { void openUrl(OPENCODE_PLUGINS_DOCS_URL).catch(() => {}); }}>
                      <Text style={{ fontSize: 11, color: tp().cyan }}>{t('tour.morePlugins')} ↗</Text>
                    </Button>
                  </View>
                  <View style={{ flexDirection: 'row', gap: 9 }}>
                    {TOOL_PLUGINS.map(pl => {
                      const checked = () => tour.selectedPlugins().includes(pl.spec);
                      return (
                        <Button
                          testID={`desktop-tour-plugin-${pl.name.toLowerCase()}`}
                          style={{
                            ...desktopTourGlassCardStyle({
                              selected: checked(),
                              variant: checked() ? 'regular' : 'clear',
                              radius: 15,
                            }),
                            flex: 1,
                            minWidth: 0,
                            paddingHorizontal: 12,
                            paddingVertical: 10,
                            gap: 6,
                            position: 'relative',
                            alignItems: 'flex-start',
                            ...desktopSpringTransition(),
                          }}
                          hoverStyle={desktopTourGlassCardHoverStyle(checked())}
                          activeStyle={{ transform: [{ scale: 0.985 }] }}
                          onPress={() => togglePlugin(pl.spec)}
                        >
                          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: 6 }}>
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
                              <View
                                style={{
                                  width: 24,
                                  height: 24,
                                  borderRadius: 7,
                                  backgroundColor: desktopGlassInsetFill(),
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  flexShrink: 0,
                                }}
                              >
                                <Icon name={pl.icon} size={13} color={pl.accent} />
                              </View>
                              <Text style={{ fontSize: 13, fontWeight: '600', color: tp().fg, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                                {pl.name}
                              </Text>
                            </View>
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                              <Button
                                accessibilityLabel={t('tour.pluginHome')}
                                style={{
                                  width: 20,
                                  height: 20,
                                  borderRadius: 10,
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                }}
                                hoverStyle={desktopGlassPillHoverStyle()}
                                onPress={() => { void openUrl(pl.url).catch(() => {}); }}
                              >
                                <Icon name="external-link" size={11} color={tp().fgSubtle} />
                              </Button>
                              <View
                                style={{
                                  width: 18,
                                  height: 18,
                                  borderRadius: 9,
                                  borderWidth: checked() ? 0 : 1,
                                  borderColor: tp().border,
                                  backgroundColor: checked() ? tp().cyan : 'transparent',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                }}
                              >
                                <If when={checked()}>
                                  <Icon name="check" size={11} color="#FFFFFF" />
                                </If>
                              </View>
                            </View>
                          </View>
                          <Text style={{ fontSize: 11, lineHeight: 15.5, color: tp().fgMuted, numberOfLines: 2, textOverflow: 'ellipsis' }}>
                            {t(pl.descKey)}
                          </Text>
                        </Button>
                      );
                    })}
                  </View>
                </DesktopTourRise>

                {/* Local Capabilities 3-Column Liquid Glass Bento: Ego Lite, Cue, Voice */}
                <DesktopTourRise delay={130} style={{ gap: 6 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 11.5, fontWeight: '600', color: tp().fgMuted }}>
                      {t('tour.capabilitiesHeading')}
                    </Text>
                    <Button
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999 }}
                      hoverStyle={desktopGlassPillHoverStyle()}
                      onPress={() => { void loadCapabilitiesStatus(); }}
                    >
                      <DesktopSpringRefreshIcon spinning={() => tour.toolsLoading()} size={11} color={tp().fgMuted} />
                      <Text style={{ fontSize: 11, color: tp().fgMuted }}>{t('tour.toolRedetect')}</Text>
                    </Button>
                  </View>

                  <View style={{ flexDirection: 'row', gap: 9 }}>
                    {(
                      [
                        { id: 'ego-lite' as const, name: 'Ego Lite', icon: 'compass-3' as TourIconName, desc: 'tour.egoLiteDesc' as I18nKey, url: EGO_LITE_URL, accent: '#38bdf8' },
                        { id: 'cue' as const, name: 'Cue', icon: 'computer' as TourIconName, desc: 'tour.cueDesc' as I18nKey, url: CUE_URL, accent: '#c084fc' },
                      ] as const
                    ).map(tool => {
                      const status = () => tour.desktopTools()[tool.id];
                      const badgeText = () =>
                        status() === 'installed'
                          ? t('tour.saved')
                          : status() === 'missing'
                            ? t('tour.toolInstallGuide')
                            : t('tour.toolUnknown');
                      const badgeColor = () =>
                        status() === 'installed' ? tp().emerald : tp().fgSubtle;
                      return (
                        <View
                          style={{
                            ...desktopTourGlassCardStyle({
                              variant: 'clear',
                              radius: 15,
                              accent: status() === 'installed' ? 'emerald' : 'none',
                            }),
                            flex: 1,
                            minWidth: 0,
                            paddingHorizontal: 11,
                            paddingVertical: 10,
                            gap: 6,
                            justifyContent: 'space-between',
                          }}
                        >
                          <View style={{ gap: 4 }}>
                            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
                                <Icon name={tool.icon} size={13.5} color={tool.accent} />
                                <Text style={{ fontSize: 12.5, fontWeight: '600', color: tp().fg, numberOfLines: 1 }}>
                                  {tool.name}
                                </Text>
                              </View>
                              <Text style={{ fontSize: 10, fontWeight: '500', color: badgeColor(), flexShrink: 0 }}>
                                {badgeText()}
                              </Text>
                            </View>
                            <Text style={{ fontSize: 11, lineHeight: 15, color: tp().fgMuted, numberOfLines: 2, textOverflow: 'ellipsis' }}>
                              {t(tool.desc)}
                            </Text>
                          </View>
                          <Button style={{ alignSelf: 'flex-start' }} onPress={() => { void openUrl(tool.url).catch(() => {}); }}>
                            <Text style={{ fontSize: 10.5, color: tp().cyan }}>{t('tour.toolWebsite')} ↗</Text>
                          </Button>
                        </View>
                      );
                    })}

                    {/* Voice Card */}
                    <View
                      style={{
                        ...desktopTourGlassCardStyle({
                          variant: 'clear',
                          radius: 15,
                          accent: isVoiceConfigured() ? 'emerald' : 'none',
                        }),
                        flex: 1,
                        minWidth: 0,
                        paddingHorizontal: 11,
                        paddingVertical: 10,
                        gap: 6,
                        justifyContent: 'space-between',
                      }}
                    >
                      <View style={{ gap: 4 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <Image src={doubaoIcon} accessible={false} style={{ width: 13.5, height: 13.5, objectFit: 'contain' }} />
                            <Text style={{ fontSize: 12.5, fontWeight: '600', color: tp().fg, numberOfLines: 1 }}>
                              {t('tour.voiceCardTitle')}
                            </Text>
                          </View>
                          <If when={isVoiceConfigured()}>
                            <Text style={{ fontSize: 10, fontWeight: '600', color: tp().emerald, flexShrink: 0 }}>
                              {t('tour.saved')}
                            </Text>
                          </If>
                        </View>
                        <Text style={{ fontSize: 11, lineHeight: 15, color: tp().fgMuted, numberOfLines: 2, textOverflow: 'ellipsis' }}>
                          {t('tour.voiceCardDesc')}
                        </Text>
                      </View>
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                        <Button onPress={() => { void openUrl(VOLCENGINE_SPEECH_CONSOLE_URL).catch(() => {}); }}>
                          <Text style={{ fontSize: 10.5, color: tp().cyan }}>{t('tour.voiceConsole')} ↗</Text>
                        </Button>
                        <Button
                          testID="desktop-tour-open-voice"
                          style={{
                            ...desktopTourGlassCapsuleStyle({ variant: 'clear' }),
                            paddingHorizontal: 8,
                            paddingVertical: 3,
                            ...desktopSpringTransition(),
                          }}
                          hoverStyle={
                            hasMacGlass()
                              ? { glassTintColor: tp().glassTintHover }
                              : desktopGlassPillHoverStyle({ prominent: true })
                          }
                          activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                          onPress={() => setTour('page', 'voice')}
                        >
                          <Text style={{ fontSize: 10.5, fontWeight: '600', color: tp().fg }}>
                            {t('tour.voiceCardCta')}
                          </Text>
                        </Button>
                      </View>
                    </View>
                  </View>
                </DesktopTourRise>
              </View>
            </If>

            {/* ============ ACT 3: CONNECT ANYWHERE ============ */}
            <If when={tour.step() === 3}>
              <View
                testID="desktop-tour-act-connect"
                style={{
                  gap: 12,
                  ...(tour.page() === 'pair' ? {} : { flex: 1, justifyContent: 'center', paddingBottom: 10 }),
                }}
              >
                <DesktopTourRise delay={0} style={{ gap: 3 }}>
                  <Text style={{ fontSize: 19, fontWeight: '600', color: tp().fg, letterSpacing: -0.35 }}>
                    {t(tour.pairedDevice() ? 'tour.connectHeadingLinked' : 'tour.connectHeading')}
                  </Text>
                  <Text style={{ fontSize: 12.5, lineHeight: 18, color: tp().fgMuted }}>
                    {t(tour.pairedDevice() ? 'tour.connectSubtitleLinked' : 'tour.connectSubtitle')}
                  </Text>
                </DesktopTourRise>

                <If
                  when={tour.page() === 'pair'}
                  else={
                    <>
                      <DesktopTourRise delay={50}>
                        <DesktopTourConnectTopology
                          active={() => isOpen() && tour.step() === 3 && tour.page() === 'tour'}
                          pairedDevice={() => tour.pairedDevice()}
                          onOpenPairing={() => setTour('page', 'pair')}
                        />
                      </DesktopTourRise>

                      {/* Unified 3-Column Liquid Glass Security Strip (replaces 3 boxed tiles) */}
                      <DesktopTourRise
                        delay={110}
                        style={{
                          ...desktopTourGlassCardStyle({ variant: 'regular', radius: 16 }),
                          backgroundColor: tp().connectPanel,
                          backgroundImage: tp().cardSheen,
                          flexDirection: 'row',
                          alignItems: 'stretch',
                          paddingVertical: 11,
                          paddingHorizontal: 4,
                        }}
                      >
                        {(
                          [
                            { icon: 'shield-check' as TourIconName, title: 'tour.connectPillarE2eeTitle' as I18nKey, desc: 'tour.connectPillarE2eeDesc' as I18nKey, color: tp().emerald },
                            { icon: 'lock' as TourIconName, title: 'tour.connectPillarNoAccountTitle' as I18nKey, desc: 'tour.connectPillarNoAccountDesc' as I18nKey, color: tp().cyan },
                            { icon: 'refresh' as TourIconName, title: 'tour.connectPillarSyncTitle' as I18nKey, desc: 'tour.connectPillarSyncDesc' as I18nKey, color: tp().indigo },
                          ] as const
                        ).map((pillar, idx) => (
                          <View
                            style={{
                              flex: 1,
                              minWidth: 0,
                              paddingHorizontal: 12,
                              gap: 4,
                              ...(idx > 0
                                ? {
                                    borderLeftWidth: 0.5,
                                    borderLeftColor: desktopGlassDividerColor(),
                                  }
                                : {}),
                            }}
                          >
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                              <Icon name={pillar.icon} size={13} color={pillar.color} />
                              <Text style={{ fontSize: 12, fontWeight: '600', color: tp().fg, numberOfLines: 1 }}>
                                {t(pillar.title)}
                              </Text>
                            </View>
                            <Text style={{ fontSize: 11, lineHeight: 15.5, color: tp().fgMuted }}>
                              {t(pillar.desc)}
                            </Text>
                          </View>
                        ))}
                      </DesktopTourRise>
                    </>
                  }
                >
                  <DesktopTourLoginInvitePanel
                    active={() => isOpen() && tour.step() === 3 && tour.page() === 'pair'}
                    pairedDevice={() => tour.pairedDevice()}
                    onPaired={name => {
                      setTour({ pairedDevice: name, page: 'tour' });
                      stage.fx.burst(0.5, 0.42, 48, true);
                    }}
                  />
                </If>
              </View>
            </If>

            {/* ============ ACT 4: READY ============ */}
            <If when={tour.step() === 4}>
              <View
                testID="desktop-tour-act-ready"
                style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, paddingVertical: 4 }}
              >
                <DesktopTourEmblem size={74} orbit active={() => isOpen() && tour.step() === 4} />

                <DesktopTourRise delay={70} style={{ alignItems: 'center', gap: 4 }}>
                  <Text style={{ fontSize: 23, fontWeight: '600', color: tp().fg, letterSpacing: -0.45 }}>
                    {t('tour.readyHeading')}
                  </Text>
                  <Text style={{ fontSize: 12.5, color: tp().fgMuted, textAlign: 'center', maxWidth: 400 }}>
                    {t('tour.readySubtitle')}
                  </Text>
                </DesktopTourRise>

                {/* Honest Summary Liquid Glass Pills */}
                <If when={summaryItems().length > 0}>
                  <DesktopTourRise
                    delay={120}
                    style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 6 }}
                  >
                    {summaryItems().map(item => (
                      <View
                        style={{
                          ...desktopTourGlassCapsuleStyle({ variant: 'clear', tint: tp().glassTintEmerald }),
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 4,
                          paddingHorizontal: 10,
                          paddingVertical: 3.5,
                        }}
                      >
                        <Icon name="check" size={11} color={tp().emerald} />
                        <Text style={{ fontSize: 11.5, fontWeight: '600', color: tp().fg }}>
                          {item.label}
                        </Text>
                      </View>
                    ))}
                  </DesktopTourRise>
                </If>

                {/* 2×2 Liquid Glass Starter Suggestions */}
                <DesktopTourRise delay={170} style={{ width: '100%', maxWidth: 590, gap: 7, marginTop: 2 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 11.5, fontWeight: '600', color: tp().fgMuted }}>
                      {t('tour.readySuggestions')}
                    </Text>
                    <Text style={{ fontSize: 11, color: tp().fgSubtle }}>
                      {t('tour.readySuggestionsHint')}
                    </Text>
                  </View>

                  <View style={{ gap: 8 }}>
                    {[0, 2].map(rowStart => (
                      <View style={{ flexDirection: 'row', gap: 8 }}>
                        {READY_SUGGESTIONS.slice(rowStart, rowStart + 2).map(sug => (
                          <Button
                            testID={`desktop-tour-ready-suggestion-${sug.id}`}
                            style={{
                              ...desktopTourGlassCardStyle({ variant: 'clear', radius: 14 }),
                              flex: 1,
                              minWidth: 0,
                              paddingHorizontal: 11,
                              paddingVertical: 9.5,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 9,
                              ...desktopSpringTransition(),
                            }}
                            hoverStyle={desktopTourGlassCardHoverStyle(false)}
                            activeStyle={{ transform: [{ scale: 0.98 }] }}
                            onPress={() => finishAndStartChat(t(sug.prompt))}
                          >
                            <View
                              style={{
                                width: 28,
                                height: 28,
                                borderRadius: 9,
                                backgroundColor: desktopGlassInsetFill(),
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0,
                              }}
                            >
                              <Icon name={sug.icon} size={14} color={sug.accent} />
                            </View>
                            <View style={{ flex: 1, minWidth: 0, gap: 1.5 }}>
                              <Text style={{ fontSize: 12, fontWeight: '600', color: tp().fg, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                                {t(sug.label)}
                              </Text>
                              <Text style={{ fontSize: 10.5, color: tp().fgMuted, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                                {t(sug.desc)}
                              </Text>
                            </View>
                            <Icon name="arrow-right-s" size={14} color={tp().fgSubtle} />
                          </Button>
                        ))}
                      </View>
                    ))}
                  </View>
                </DesktopTourRise>

                <DesktopTourRise delay={230} style={{ marginTop: 4 }}>
                  <DesktopTourPrimaryCta
                    testID="desktop-tour-ready-start-chat"
                    label={t('tour.readyStartChat')}
                    icon="chat-new"
                    large
                    onPress={() => finishAndStartChat()}
                  />
                </DesktopTourRise>
              </View>
            </If>
          </If>

          {/* Error Banner */}
          <If when={Boolean(tour.error())}>
            <View
              style={{
                marginTop: 12,
                paddingHorizontal: 13,
                paddingVertical: 9,
                borderRadius: 12,
                backgroundColor: tp().dark ? 'rgba(251, 113, 133, 0.14)' : 'rgba(225, 29, 72, 0.08)',
                borderWidth: 0.5,
                borderColor: tp().dark ? 'rgba(251, 113, 133, 0.34)' : 'rgba(225, 29, 72, 0.24)',
              }}
            >
              <Text style={{ fontSize: 12, color: tp().rose }}>{tour.error()}</Text>
            </View>
          </If>
        </Scroll>

        {/* Open Floating Bottom Action Bar (no heavy hairline cut across the glass stage) */}
        <If when={tour.step() > 0 || tour.page() !== 'tour'}>
          <View
            style={{
              position: 'relative',
              zIndex: 10,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingHorizontal: 26,
              paddingTop: 8,
              paddingBottom: 16,
              gap: 12,
            }}
          >
            {/* Left: Native Liquid Glass Back Pill + Subtle Trust/Docs Note */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 }}>
              <DesktopTourGhostCta
                testID="desktop-tour-back"
                label={t('onboarding.common.actions.back')}
                icon="arrow-left-s"
                bordered
                disabled={tour.busy()}
                onPress={() => {
                  if (tour.page() === 'providers' && tour.createProvider()) {
                    setTour('createProvider', false);
                  } else if (tour.page() !== 'tour') {
                    setTour({ page: 'tour', error: '' });
                  } else if (tour.inlineProvider()) {
                    setTour('inlineProvider', null);
                  } else if (tour.step() > 0) {
                    moveStep((tour.step() - 1) as DesktopSetupTourStep);
                  }
                }}
              />
              <If when={tour.step() === 1 && tour.page() === 'tour' && !tour.awake()}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, flex: 1, minWidth: 0 }}>
                  <Icon name="shield-check" size={12.5} color={tp().fgSubtle} />
                  <Text style={{ fontSize: 11, color: tp().fgSubtle, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                    {t('tour.credentialsLocalNote')}
                  </Text>
                </View>
              </If>
              <If when={tour.step() === 2 && tour.page() === 'tour'}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, flex: 1, minWidth: 0 }}>
                  <Icon name="check" size={12.5} color={tp().fgSubtle} />
                  <Text style={{ fontSize: 11, color: tp().fgSubtle, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                    {t('tour.capabilitiesFooterNote')}
                  </Text>
                </View>
              </If>
              <If when={tour.step() === 3}>
                <Button onPress={() => { void openUrl(RELAY_DOCS_URL).catch(() => {}); }}>
                  <Text style={{ fontSize: 11, color: tp().cyan }}>
                    {t('tour.connectRelayDocs')} ↗
                  </Text>
                </Button>
              </If>
            </View>

            {/* Right: Crisp Primary / Skip Action (zero duplicate skip buttons) */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              <If when={!(tour.step() === 3 && tour.page() === 'tour' && !tour.pairedDevice())}>
                <DesktopTourGhostCta
                  testID="desktop-tour-later"
                  label={t('tour.later')}
                  disabled={tour.busy()}
                  onPress={dismissTour}
                />
              </If>

              <If when={tour.step() === 3 && tour.page() === 'tour'}>
                <If when={!tour.pairedDevice()}>
                  <DesktopTourGhostCta
                    testID="desktop-tour-connect-skip"
                    label={t('tour.connectSkip')}
                    onPress={() => moveStep(4)}
                  />
                </If>
                <DesktopTourPrimaryCta
                  testID="desktop-tour-connect-primary"
                  label={t(tour.pairedDevice() ? 'tour.nextStep' : 'tour.connectPairButton')}
                  trailingIcon={tour.pairedDevice() ? 'arrow-right' : undefined}
                  onPress={() => {
                    if (tour.pairedDevice()) moveStep(4);
                    else setTour('page', 'pair');
                  }}
                />
              </If>

              <If
                when={
                  (tour.step() === 1 && tour.page() === 'tour' && !tour.awake() && !tour.inlineProvider()) ||
                  (tour.step() === 2 && tour.page() === 'tour')
                }
              >
                <DesktopTourPrimaryCta
                  testID="desktop-tour-continue"
                  label={t(tour.step() === 1 && tour.providerMode() === 'other' ? 'tour.nextStep' : 'tour.continue')}
                  busy={tour.busy()}
                  onPress={() => { void handleProceed(); }}
                />
              </If>
            </View>
          </View>
        </If>
    </View>
  );
}
