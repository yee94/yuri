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
  type ViewStyle,
} from 'nsh';
import { Button, Switch, Tab, Tabs } from 'nsh/base';
import {
  buildPairingConnectionPayload,
  encodePairingConnectionPayload,
  type PairingEndpointCandidate,
} from '../ui/src/lib/connectionPayload';
import { parseSpeechSettings, type SpeechSettings } from '../ui/src/lib/voice/speechSettings';
import { VOLCENGINE_TTS_RESOURCES, VOLCENGINE_TTS_VOICES } from '../ui/src/lib/voice/volcengine-catalog';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import doubaoIcon from './assets/model-icons/doubao.svg';
import magpieLogo from './assets/provider-logos/magpie.svg';
import { assistantQRMatrix } from './assistants-qr';
import { YuriWordmark } from './branding';
import { Icon } from './Icon';
import { t } from './i18n';
import { createScopeLane, createStore } from './kit';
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
  desktopCurrentDirectory,
  desktopOpenNewSession,
  desktopState,
} from './desktop-state';
import {
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassInsetFill,
  desktopPalette,
} from './desktop-theme';
import { DesktopWindowsWindowControls } from './desktop-titlebar';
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
  desktopTourGlassCardHoverStyle,
  desktopTourGlassCardStyle,
  desktopTourPalette,
} from './desktop-tour-stage';

export type DesktopSetupTourStep = 0 | 1 | 2 | 3 | 4;
type TourSubPage = 'tour' | 'providers' | 'voice' | 'asr' | 'tts' | 'pair';
type FeaturedProvider = 'openai' | 'deepseek';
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
const RELAY_DOCS_URL = 'https://github.com/yee94/yuri/tree/main/packages/relay-server';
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
          [{ scaleX: 0 }, { scaleX: 1 }],
          { duration: 960, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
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
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
        gap: 18,
        paddingHorizontal: 28,
      }}
    >
      <DesktopTourStageCanvas active={isActive} bindFx={stage.bind} />
      <DesktopTourEmblem size={102} orbit pulse emeraldReady active={isActive} />
      <DesktopTourRise delay={100} style={{ alignItems: 'center', gap: 6 }}>
        <Text style={{ fontSize: 22, fontWeight: '600', color: tp().fg, textAlign: 'center' }}>
          {t('tour.openCodeReadyTitle')}
        </Text>
        <Text style={{ fontSize: 13.5, color: tp().fgMuted, textAlign: 'center', maxWidth: 420 }}>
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
  const ratio = () => (props.activeStep() + 1) / stages.length;

  return (
    <View
      testID="desktop-tour-stage-header"
      desktop={{ windowDrag: true }}
      style={{
        position: 'relative',
        zIndex: 10,
        paddingTop: 0,
        paddingBottom: 11,
        gap: 10,
        borderBottomWidth: 0.5,
        borderBottomColor: desktopGlassDividerColor(),
      }}
    >
      {/* Top Luminous Aurora Progress Thread */}
      <View
        style={{
          width: '100%',
          height: 2.5,
          backgroundColor: tp().dark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(15, 23, 42, 0.06)',
          overflow: 'hidden',
        }}
      >
        <View
          style={{
            width: '100%',
            height: '100%',
            backgroundImage: `linear-gradient(90deg, ${tp().aqua} 0%, ${tp().cyan} 52%, ${tp().indigo} 100%)`,
            transformOrigin: '0% 50%',
            transform: [{ scaleX: ratio() }],
            ...(reduceMotion()
              ? {}
              : {
                  transitionProperty: 'transform',
                  transitionDuration: '360ms',
                  transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
                }),
          }}
        />
      </View>

      {/* Native Hidden-Titlebar Row: Traffic Lights Inset | Centered Liquid Glass Pill Nav | Symmetrical Right */}
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingLeft: mac ? 80 : 18,
          paddingRight: mac ? 80 : 12,
          minHeight: 34,
          gap: 12,
        }}
      >
        <View style={{ flex: 1 }} />
        <View desktop={{ windowDrag: false }}>
          <Tabs
            orientation="horizontal"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              backgroundColor: desktopGlassInsetFill(),
              borderRadius: 999,
              borderWidth: 0.5,
              borderColor: desktopGlassDividerColor(),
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
                      : '0 2px 10px rgba(15, 23, 42, 0.18)',
                  }
                : {}),
            }}
          >
            {stages.map((item, idx) => {
              const active = () => props.activeStep() === item.step;
              const completed = () => item.step < props.activeStep();
              return (
                <Tab
                  testID={`desktop-tour-step-tab-${item.step}`}
                  selected={active()}
                  disabled={props.disabled()}
                  style={{
                    height: 28,
                    paddingHorizontal: 11,
                    borderRadius: 999,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 5,
                    backgroundColor: 'transparent',
                    ...desktopSpringTransition(380, 26),
                  }}
                  onPress={() => props.onSelectStep(item.step)}
                >
                  <If
                    when={completed() && !active()}
                    else={
                      <Text
                        style={{
                          fontSize: 10,
                          fontWeight: '600',
                          color: active() ? tp().ctaFg : tp().fgSubtle,
                          opacity: active() ? 0.72 : 0.85,
                        }}
                      >
                        {String(idx + 1).padStart(2, '0')}
                      </Text>
                    }
                  >
                    <Icon name="check" size={11} color={tp().emerald} />
                  </If>
                  <Text
                    style={{
                      fontSize: 12,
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
        <View style={{ flex: 1, flexDirection: 'row', justifyContent: 'flex-end' }} desktop={{ windowDrag: false }}>
          <DesktopWindowsWindowControls visible={!mac} height={34} testID="desktop-tour-window-controls" />
        </View>
      </View>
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
      accessibilityLabel={t('settings.remoteInstances.clientAuth.qrAlt')}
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

function DesktopTourPairingPanel(props: {
  active: () => boolean;
  pairedDevice: () => string | null;
  onPaired: (deviceName: string) => void;
}) {
  const tp = () => desktopTourPalette();
  const scopeLane = createScopeLane({ active: props.active });
  const [st, setSt] = createStore({
    loading: true,
    error: '',
    includeRelay: true,
    relayAvailable: false,
    pairingCode: '',
    pairingId: '',
    fingerprint: '',
    copied: false,
    refreshNonce: 0,
  });

  let flightId = 0;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  const stopPolling = () => {
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  };
  cleanup(() => {
    stopPolling();
    if (copyTimer !== undefined) clearTimeout(copyTimer);
  });

  effect(() => {
    const isActive = props.active();
    const lane = scopeLane.lane();
    const wantRelay = st.includeRelay();
    const _nonce = st.refreshNonce();
    stopPolling();
    if (!isActive || !lane) return;

    const myFlight = ++flightId;
    setSt({ loading: true, error: '', pairingCode: '', pairingId: '', fingerprint: '' });

    void (async () => {
      try {
        const transports = settingsObject(await lane.request('/api/client-auth/pairing/transports'));
        if (flightId !== myFlight || !lane.current()) return;

        const relayAvail = transports.relayAvailable === true;
        const effectiveRelay = wantRelay && relayAvail;
        const lan = text(transports.lan).trim() || undefined;
        const local = text(transports.local).trim() || undefined;
        const relayUrl = text(transports.relayUrl).trim() || undefined;
        const label = text(transports.serverName).trim() || undefined;

        const serverUrl = effectiveRelay ? lan : (lan ?? local);
        const includeDirect = effectiveRelay ? Boolean(lan) : true;

        const created = settingsObject(
          await lane.request('/api/client-auth/pairing/sessions', 'POST', {
            label,
            allowedClientKinds: ['mobile', 'desktop'],
            ...(serverUrl ? { serverUrl } : {}),
            includeRelay: effectiveRelay,
            includeDirect,
            ...(effectiveRelay && relayUrl ? { relayUrl } : {}),
          }),
        );
        if (flightId !== myFlight || !lane.current()) return;

        const pairing = record(created.pairing);
        const server = record(created.server);
        const pairingId = text(pairing.id);
        const secret = text(pairing.secret);
        if (!pairingId || !secret) throw new Error(t('tour.pairUnavailable'));

        const candidates = Array.isArray(server.candidates)
          ? (server.candidates as PairingEndpointCandidate[])
          : [];
        const payload = buildPairingConnectionPayload({
          pairingId,
          secret,
          label: label || text(server.label) || undefined,
          fingerprint: text(pairing.fingerprint) || undefined,
          expiresAt: text(pairing.expiresAt) || undefined,
          candidates,
        });
        const encoded = encodePairingConnectionPayload(payload);

        setSt({
          loading: false,
          relayAvailable: relayAvail,
          pairingId,
          pairingCode: encoded,
          fingerprint: text(pairing.fingerprint).trim(),
        });

        // Poll connected clients every 2.5s for redemption confirmation
        pollTimer = setInterval(() => {
          if (flightId !== myFlight || !lane.current() || lifecycle() !== 'active') return;
          void lane
            .request('/api/client-auth/clients')
            .then(raw => {
              if (flightId !== myFlight || !lane.current()) return;
              const obj = settingsObject(raw);
              const clients = settingsRows(obj.clients ?? raw);
              const matched = clients.find(c => text(c.pairingId) === pairingId && !c.revokedAt);
              if (matched) {
                stopPolling();
                const name =
                  text(matched.deviceName).trim() ||
                  text(matched.label).trim() ||
                  text(matched.devicePlatform).trim() ||
                  text(matched.id) ||
                  'Mobile';
                props.onPaired(name);
              }
            })
            .catch(() => {});
        }, 2500);
      } catch (err) {
        if (flightId !== myFlight || !lane.current()) return;
        setSt({
          loading: false,
          error: err instanceof Error ? err.message : t('tour.pairUnavailable'),
        });
      }
    })();
  });

  async function handleCopyCode() {
    const code = st.pairingCode();
    if (!code) return;
    await Clipboard.writeText(code).catch(() => {});
    setSt('copied', true);
    if (copyTimer !== undefined) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => setSt('copied', false), 2000);
  }

  return (
    <View
      testID="desktop-tour-pairing-panel"
      style={{
        ...desktopTourGlassCardStyle({ radius: 20, accent: props.pairedDevice() ? 'emerald' : 'cyan' }),
        padding: 18,
        gap: 14,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text style={{ fontSize: 15, fontWeight: '600', color: tp().fg }}>
            {t('tour.pairDialogTitle')}
          </Text>
          <Text style={{ fontSize: 12, color: tp().fgMuted }}>
            {t('tour.pairDialogSubtitle')}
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

      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 18 }}>
        {/* QR Code Glass Frame */}
        <View
          style={{
            width: 176,
            height: 176,
            borderRadius: 16,
            padding: 6,
            backgroundColor: desktopGlassInsetFill(),
            borderWidth: 0.75,
            borderColor: tp().border,
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
          }}
        >
          <If when={st.loading()}>
            <DesktopSpinner size={24} color={tp().cyan} />
          </If>
          <If when={!st.loading() && Boolean(st.error())}>
            <View style={{ alignItems: 'center', gap: 8, padding: 10 }}>
              <Icon name="scan-2" size={20} color={tp().fgMuted} />
              <Text style={{ fontSize: 11, color: tp().fgMuted, textAlign: 'center' }}>
                {st.error()}
              </Text>
              <DesktopTourGhostCta
                label={t('chat.questionDelegate.retry')}
                icon="refresh"
                bordered
                onPress={() => setSt('refreshNonce', st.refreshNonce() + 1)}
              />
            </View>
          </If>
          <If when={!st.loading() && !st.error() && Boolean(st.pairingCode())}>
            <DesktopTourQrCanvas value={st.pairingCode()} size={162} />
          </If>
        </View>

        {/* Controls & Metadata */}
        <View style={{ flex: 1, minWidth: 0, gap: 12 }}>
          <If when={st.relayAvailable()}>
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                paddingHorizontal: 12,
                paddingVertical: 9,
                borderRadius: 12,
                backgroundColor: desktopGlassInsetFill(),
              }}
            >
              <Text style={{ fontSize: 12.5, fontWeight: '500', color: tp().fg, flex: 1 }}>
                {t('tour.pairRelayToggle')}
              </Text>
              <Switch
                value={st.includeRelay()}
                onChange={next => setSt('includeRelay', next)}
              />
            </View>
          </If>

          <If when={Boolean(st.fingerprint())}>
            <View style={{ gap: 3 }}>
              <Text style={{ fontSize: 11, color: tp().fgSubtle }}>{t('tour.pairFingerprint')}</Text>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '600',
                  color: tp().fg,
                  fontFamily: 'monospace',
                }}
              >
                {st.fingerprint()}
              </Text>
            </View>
          </If>

          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            <If when={Boolean(st.pairingCode())}>
              <Button
                style={{
                  height: 32,
                  paddingHorizontal: 12,
                  borderRadius: 999,
                  backgroundColor: desktopGlassInsetFill(),
                  borderWidth: 0.5,
                  borderColor: desktopGlassDividerColor(),
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  ...desktopSpringTransition(420, 26),
                }}
                hoverStyle={desktopGlassPillHoverStyle({ prominent: true })}
                activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                onPress={() => { void handleCopyCode(); }}
              >
                <DesktopConfirmPop active={() => st.copied()}>
                  <Icon
                    name={st.copied() ? 'check' : 'copy'}
                    size={13}
                    color={st.copied() ? tp().emerald : tp().fgMuted}
                  />
                </DesktopConfirmPop>
                <Text style={{ fontSize: 12, fontWeight: '500', color: tp().fg }}>
                  {st.copied()
                    ? t('onboarding.common.status.copiedToClipboard')
                    : t('mobile.connect.link.label')}
                </Text>
              </Button>
            </If>

            <DesktopTourGhostCta
              label={t('tour.pairDownloadApp')}
              icon="external-link"
              bordered
              onPress={() => { void openUrl(RELEASES_URL).catch(() => {}); }}
            />
          </View>
        </View>
      </View>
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
  firstRun?: boolean;
  initialStep?: DesktopSetupTourStep;
  onClose?: () => void;
  onStartChat?: (initialPrompt?: string) => void;
}) {
  const isOpen = () => props?.open?.() ?? true;
  const tp = () => desktopTourPalette();
  const stage = createDesktopTourStageFx();
  const scopeLane = createScopeLane({ active: isOpen });

  const [tour, setTour] = createStore({
    step: (props?.initialStep ?? 0) as DesktopSetupTourStep,
    page: 'tour' as TourSubPage,
    providerMode: 'magpie' as 'magpie' | 'other',
    inlineProvider: null as FeaturedProvider | null,
    activeProviderId: null as string | null,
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
    providerDetailEntity: undefined as string | undefined,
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
        if (props.initialStep === 0) stage.fx.gather(0.5, 0.34, 112);
        if (props.initialStep === 4) stage.fx.confetti();
      } else {
        void readDesktopSetupTourProgress(key).then(saved => {
          if (!untracked(isOpen)) return;
          setTour({ step: saved.step, page: 'tour', error: '', awake: false, inlineProvider: null });
          if (saved.step === 0) stage.fx.gather(0.5, 0.34, 112);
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
    if (next === 0) stage.fx.gather(0.5, 0.34, 112);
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

  const providerConsoleUrl = () =>
    (tour.activeProviderId() && PROVIDER_CONSOLE_URLS[tour.activeProviderId()!]) || OPENCODE_PROVIDERS_DOCS_URL;

  const welcomeTitleParts = () => t('tour.welcomeTitle').split('Yuri');

  const isMac = platform.os === 'macos';
  const windowSurfaceStyle = (): ViewStyle =>
    isMac
      ? {
          flex: 1,
          width: '100%',
          height: '100%',
          backgroundColor: tp().dark ? 'rgba(9, 12, 20, 0.72)' : 'rgba(246, 249, 255, 0.78)',
          glassEffect: 'regular',
          backdropFilter: 'blur(36px) saturate(1.5)',
          overflow: 'hidden',
          position: 'relative',
          flexDirection: 'column',
        }
      : {
          flex: 1,
          width: '100%',
          height: '100%',
          backgroundColor: desktopPalette().background,
          overflow: 'hidden',
          position: 'relative',
          flexDirection: 'column',
        };

  return (
    <View testID="desktop-setup-tour-shell" style={windowSurfaceStyle()}>
        {/* Behind-Glass GPU/2D Particle, Aurora & Flowing Silk Ribbon Engine */}
        <DesktopTourStageCanvas
          active={isOpen}
          showRibbons={() => tour.page() === 'tour'}
          bindFx={stage.bind}
        />

        {/* Top Luminous Progress Thread & Native Hidden-Titlebar Navigation */}
        <DesktopTourStageHeader
          activeStep={() => tour.step()}
          disabled={() => tour.busy()}
          onSelectStep={moveStep}
        />

        {/* Main Scrollable Stage Viewport */}
        <Scroll
          style={{ flex: 1, minHeight: 0, zIndex: 4 }}
          contentStyle={{
            paddingHorizontal: 32,
            paddingTop: 18,
            paddingBottom: 22,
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
                  onPress={() => { void openUrl(providerConsoleUrl()).catch(() => {}); }}
                >
                  <Text style={{ fontSize: 12, color: tp().cyan }}>{t('tour.providerDocs')} ↗</Text>
                </Button>
              </View>
              <View style={{ ...desktopTourGlassCardStyle({ radius: 16 }), padding: 12, flex: 1 }}>
                <DesktopNavPageProvider suppressBack>
                  <SettingsCompactPaneProvider value={true}>
                    <SettingsProviders
                      page="providers"
                      entity={tour.providerDetailEntity()}
                      directory={directory()}
                      active={isOpen() && tour.page() === 'providers'}
                      onBack={() => setTour({ providerDetailEntity: undefined })}
                      onOpen={route => setTour('providerDetailEntity', route.entity)}
                    />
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
                  gap: 18,
                  paddingVertical: 14,
                }}
              >
                <DesktopTourEmblem size={112} orbit assemble active={() => isOpen() && tour.step() === 0} />

                <DesktopTourRise delay={880} style={{ alignItems: 'center', gap: 10 }}>
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexWrap: 'wrap',
                      gap: 10,
                    }}
                  >
                    {welcomeTitleParts().map((part, idx) => (
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                        <If when={idx > 0}>
                          <YuriWordmark pixelWidth={76} />
                        </If>
                        <If when={Boolean(part.trim())}>
                          <Text
                            style={{
                              fontSize: 30,
                              fontWeight: '600',
                              color: tp().fg,
                              letterSpacing: -0.6,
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
                      fontSize: 14.5,
                      lineHeight: 23,
                      color: tp().fgMuted,
                      textAlign: 'center',
                      maxWidth: 480,
                    }}
                  >
                    {t('tour.welcomeSubtitle')}
                  </Text>
                </DesktopTourRise>

                <DesktopTourRise
                  delay={1120}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 12,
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
                  <View testID="desktop-tour-act-models" style={{ gap: 14 }}>
                    <DesktopTourRise delay={0} style={{ gap: 4 }}>
                      <Text style={{ fontSize: 22, fontWeight: '600', color: tp().fg, letterSpacing: -0.4 }}>
                        {t('tour.modelsHeading')}
                      </Text>
                      <Text style={{ fontSize: 13, lineHeight: 19, color: tp().fgMuted }}>
                        {t('tour.modelsSubtitle')}
                      </Text>
                    </DesktopTourRise>

                    {/* Flagship Magpie Hero Liquid Glass Card + Live Constellation */}
                    <DesktopTourRise delay={60}>
                      <Button
                        testID="desktop-tour-magpie-card"
                        style={{
                          ...desktopTourGlassCardStyle({ selected: tour.providerMode() === 'magpie', radius: 20 }),
                          padding: 18,
                          flexDirection: 'row',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 16,
                          position: 'relative',
                          overflow: 'hidden',
                          ...desktopSpringTransition(380, 26),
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
                        {/* Top Luminous Optical Thread */}
                        <View
                          style={{
                            position: 'absolute',
                            top: 0,
                            left: 24,
                            right: 24,
                            height: 2,
                            borderRadius: 2,
                            backgroundImage: `linear-gradient(90deg, transparent 0%, ${tp().cyan} 38%, ${tp().indigo} 68%, transparent 100%)`,
                            opacity: tour.providerMode() === 'magpie' ? 0.92 : 0.35,
                          }}
                        />

                        {/* Corner Selection Check Circle */}
                        <View
                          style={{
                            position: 'absolute',
                            top: 14,
                            right: 14,
                            width: 22,
                            height: 22,
                            borderRadius: 11,
                            borderWidth: 1,
                            borderColor: tour.providerMode() === 'magpie' ? tp().cyan : tp().border,
                            backgroundColor: tour.providerMode() === 'magpie' ? tp().cyan : 'transparent',
                            alignItems: 'center',
                            justifyContent: 'center',
                            zIndex: 4,
                            ...desktopSpringTransition(460, 24),
                          }}
                        >
                          <If when={tour.providerMode() === 'magpie'}>
                            <Icon name="check" size={12} color="#FFFFFF" />
                          </If>
                        </View>

                        <View style={{ flex: 1, minWidth: 0, gap: 12 }}>
                          <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12 }}>
                            <View
                              style={{
                                width: 40,
                                height: 40,
                                borderRadius: 12,
                                backgroundColor: tp().dark ? 'rgba(56, 189, 248, 0.16)' : 'rgba(14, 165, 233, 0.12)',
                                borderWidth: 0.75,
                                borderColor: tp().dark ? 'rgba(125, 211, 252, 0.32)' : 'rgba(2, 132, 199, 0.24)',
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0,
                              }}
                            >
                              <Image
                                src={magpieLogo}
                                accessible={false}
                                style={{
                                  width: 22,
                                  height: 22,
                                  objectFit: 'contain',
                                  tintColor: tp().cyan,
                                }}
                              />
                            </View>
                            <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                <Text style={{ fontSize: 16, fontWeight: '600', color: tp().fg }}>
                                  Magpie
                                </Text>
                                <View
                                  style={{
                                    flexDirection: 'row',
                                    alignItems: 'center',
                                    gap: 4,
                                    paddingHorizontal: 8,
                                    paddingVertical: 2.5,
                                    borderRadius: 999,
                                    backgroundColor: tp().dark ? 'rgba(56, 189, 248, 0.16)' : 'rgba(14, 165, 233, 0.12)',
                                  }}
                                >
                                  <Icon name="sparkling" size={11} color={tp().cyan} />
                                  <Text style={{ fontSize: 11, fontWeight: '600', color: tp().cyan }}>
                                    {t(tour.providerMode() === 'magpie' ? 'tour.recommendedChecked' : 'tour.recommended')}
                                  </Text>
                                </View>
                              </View>
                              <Text style={{ fontSize: 12.5, lineHeight: 18, color: tp().fgMuted }}>
                                {t('tour.magpieShortDesc')}
                              </Text>
                            </View>
                          </View>

                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                            <View
                              style={{
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 5,
                                paddingHorizontal: 8,
                                paddingVertical: 3,
                                borderRadius: 999,
                                backgroundColor: desktopGlassInsetFill(),
                              }}
                            >
                              <Icon name="route" size={11} color={tp().fgMuted} />
                              <Text style={{ fontSize: 11, color: tp().fgMuted, fontFamily: 'monospace' }}>
                                magpie
                              </Text>
                            </View>
                            <Button
                              style={{ paddingVertical: 2 }}
                              onPress={() => { void openUrl(MAGPIE_DOCS_URL).catch(() => {}); }}
                            >
                              <Text style={{ fontSize: 11.5, color: tp().cyan }}>{t('tour.docs')} ↗</Text>
                            </Button>
                          </View>
                        </View>

                        <View style={{ marginRight: 22 }}>
                          <DesktopTourMagpieConstellation
                            active={() => tour.providerMode() === 'magpie'}
                            running={() => isOpen() && tour.step() === 1 && !tour.awake()}
                          />
                        </View>
                      </Button>
                    </DesktopTourRise>

                    {/* 2-Column Direct Flagship Providers: OpenAI Codex & DeepSeek */}
                    <DesktopTourRise delay={120} style={{ flexDirection: 'row', gap: 12 }}>
                      {FEATURED_PROVIDERS.map(prov => {
                        const expanded = () => tour.inlineProvider() === prov.id;
                        return (
                          <Button
                            testID={`desktop-tour-provider-${prov.id}`}
                            style={{
                              ...desktopTourGlassCardStyle({ selected: expanded(), radius: 18 }),
                              flex: 1,
                              minWidth: 0,
                              padding: 16,
                              gap: 10,
                              position: 'relative',
                              overflow: 'hidden',
                              alignItems: 'flex-start',
                              ...desktopSpringTransition(380, 26),
                            }}
                            hoverStyle={desktopTourGlassCardHoverStyle(expanded())}
                            activeStyle={{ transform: [{ scale: 0.985 }] }}
                            onPress={() => {
                              if (expanded()) {
                                setTour('inlineProvider', null);
                              } else {
                                setTour({
                                  providerMode: 'other',
                                  inlineProvider: prov.id,
                                  activeProviderId: prov.id,
                                  error: '',
                                });
                              }
                            }}
                          >
                            <View
                              style={{
                                position: 'absolute',
                                top: 0,
                                left: 18,
                                right: 18,
                                height: 1.5,
                                backgroundImage: `linear-gradient(90deg, transparent 0%, ${prov.threadColor} 50%, transparent 100%)`,
                                opacity: expanded() ? 0.9 : 0.42,
                              }}
                            />
                            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: 8 }}>
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 9 }}>
                                <View
                                  style={{
                                    width: 32,
                                    height: 32,
                                    borderRadius: 10,
                                    backgroundColor: desktopGlassInsetFill(),
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                  }}
                                >
                                  <NativeProviderLogo providerID={prov.id} size={18} />
                                </View>
                                <Text style={{ fontSize: 14, fontWeight: '600', color: tp().fg }}>
                                  {prov.name}
                                </Text>
                              </View>
                              <View
                                style={{
                                  paddingHorizontal: 7,
                                  paddingVertical: 2.5,
                                  borderRadius: 999,
                                  backgroundColor: desktopGlassInsetFill(),
                                }}
                              >
                                <Text style={{ fontSize: 10.5, fontWeight: '500', color: tp().fgMuted }}>
                                  {t(prov.badge)}
                                </Text>
                              </View>
                            </View>
                            <Text style={{ fontSize: 12, lineHeight: 17, color: tp().fgMuted }}>
                              {t(prov.description)}
                            </Text>
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 2 }}>
                              <Text style={{ fontSize: 12, fontWeight: '600', color: tp().cyan }}>
                                {t(prov.action)}
                              </Text>
                              <Icon name="arrow-right-s" size={14} color={tp().cyan} />
                            </View>
                          </Button>
                        );
                      })}
                    </DesktopTourRise>

                    {/* Inline Integration Form when OpenAI or DeepSeek is selected */}
                    <If when={Boolean(tour.inlineProvider())}>
                      <View style={{ ...desktopTourGlassCardStyle({ radius: 16, accent: 'indigo' }), padding: 14, gap: 10 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                          <Text style={{ fontSize: 13, fontWeight: '600', color: tp().fg }}>
                            {tour.inlineProvider() === 'openai' ? 'OpenAI Codex' : 'DeepSeek'}
                          </Text>
                          <Button
                            onPress={() => {
                              const url = PROVIDER_CONSOLE_URLS[tour.inlineProvider()!] ?? OPENCODE_PROVIDERS_DOCS_URL;
                              void openUrl(url).catch(() => {});
                            }}
                          >
                            <Text style={{ fontSize: 11.5, color: tp().cyan }}>{t('tour.consoleLink')} ↗</Text>
                          </Button>
                        </View>
                        <SettingsIntegration
                          integrationID={tour.inlineProvider()!}
                          directory={directory()}
                          onSaved={() => {
                            setTour({ directConnected: true, awake: true, inlineProvider: null });
                            stage.fx.burst(0.5, 0.36, 56);
                          }}
                        />
                      </View>
                    </If>

                    {/* More Providers Glass Pill Strip */}
                    <DesktopTourRise delay={180} style={{ gap: 8 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                        <Text style={{ fontSize: 12, fontWeight: '600', color: tp().fgMuted }}>
                          {t('tour.moreProviders')}
                        </Text>
                        <Button
                          onPress={() => {
                            setTour({ providerMode: 'other', page: 'providers', providerDetailEntity: undefined });
                          }}
                        >
                          <Text style={{ fontSize: 11.5, color: tp().cyan }}>
                            {t('settings.page.providers.title')} →
                          </Text>
                        </Button>
                      </View>
                      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7 }}>
                        {MORE_PROVIDERS.map(item => (
                          <Button
                            style={{
                              height: 30,
                              paddingHorizontal: 11,
                              borderRadius: 999,
                              borderWidth: 0.5,
                              borderColor: tp().border,
                              backgroundColor: desktopGlassInsetFill(),
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 6,
                              ...desktopSpringTransition(420, 26),
                            }}
                            hoverStyle={desktopGlassPillHoverStyle({ prominent: true })}
                            activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                            onPress={() => {
                              setTour({
                                providerMode: 'other',
                                activeProviderId: item.id,
                                providerDetailEntity: item.id,
                                page: 'providers',
                              });
                            }}
                          >
                            <NativeProviderLogo providerID={item.id} size={13} />
                            <Text style={{ fontSize: 12, fontWeight: '500', color: tp().fg }}>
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
                  style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 18, paddingVertical: 18 }}
                >
                  <DesktopTourEmblem size={104} orbit pulse active={() => isOpen() && tour.awake()} />
                  <DesktopTourRise delay={140} style={{ alignItems: 'center', gap: 8 }}>
                    <Text style={{ fontSize: 24, fontWeight: '600', color: tp().fg, textAlign: 'center' }}>
                      {t('tour.awakeTitle')}
                    </Text>
                    <Text style={{ fontSize: 13.5, color: tp().fgMuted, textAlign: 'center', maxWidth: 440 }}>
                      {t('tour.credentialsLocalNote')}
                    </Text>
                  </DesktopTourRise>
                  <DesktopTourRise delay={260} style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <DesktopTourGhostCta
                      label={t('tour.addAnotherProvider')}
                      bordered
                      onPress={() => setTour({ awake: false, providerMode: 'other', page: 'providers' })}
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
              <View testID="desktop-tour-act-capabilities" style={{ gap: 14 }}>
                <DesktopTourRise delay={0} style={{ gap: 4 }}>
                  <Text style={{ fontSize: 22, fontWeight: '600', color: tp().fg, letterSpacing: -0.4 }}>
                    {t('tour.pluginsHeading')}
                  </Text>
                  <Text style={{ fontSize: 13, lineHeight: 19, color: tp().fgMuted }}>
                    {t('tour.pluginsSubtitle')}
                  </Text>
                </DesktopTourRise>

                {/* Live Capabilities Theater */}
                <DesktopTourRise delay={50}>
                  <DesktopTourCapabilitiesTheater active={() => isOpen() && tour.step() === 2 && tour.page() === 'tour'} />
                </DesktopTourRise>

                {/* Recommended Plugins 2-Column Bento */}
                <DesktopTourRise delay={100} style={{ gap: 8 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 12.5, fontWeight: '600', color: tp().fg }}>
                      {t('tour.recommendedPlugins')}
                    </Text>
                    <Button onPress={() => { void openUrl(OPENCODE_PLUGINS_DOCS_URL).catch(() => {}); }}>
                      <Text style={{ fontSize: 11.5, color: tp().cyan }}>{t('tour.morePlugins')} ↗</Text>
                    </Button>
                  </View>
                  <View style={{ flexDirection: 'row', gap: 10 }}>
                    {TOOL_PLUGINS.map(pl => {
                      const checked = () => tour.selectedPlugins().includes(pl.spec);
                      return (
                        <Button
                          testID={`desktop-tour-plugin-${pl.name.toLowerCase()}`}
                          style={{
                            ...desktopTourGlassCardStyle({ selected: checked(), radius: 16 }),
                            flex: 1,
                            minWidth: 0,
                            padding: 13,
                            gap: 8,
                            position: 'relative',
                            alignItems: 'flex-start',
                            ...desktopSpringTransition(380, 26),
                          }}
                          hoverStyle={desktopTourGlassCardHoverStyle(checked())}
                          activeStyle={{ transform: [{ scale: 0.985 }] }}
                          onPress={() => togglePlugin(pl.spec)}
                        >
                          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                              <View
                                style={{
                                  width: 28,
                                  height: 28,
                                  borderRadius: 8,
                                  backgroundColor: desktopGlassInsetFill(),
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                }}
                              >
                                <Icon name={pl.icon} size={15} color={pl.accent} />
                              </View>
                              <Text style={{ fontSize: 13.5, fontWeight: '600', color: tp().fg }}>
                                {pl.name}
                              </Text>
                            </View>
                            <View
                              style={{
                                width: 20,
                                height: 20,
                                borderRadius: 10,
                                borderWidth: 1,
                                borderColor: checked() ? tp().cyan : tp().border,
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
                          <Text style={{ fontSize: 11.5, lineHeight: 16, color: tp().fgMuted }}>
                            {t(pl.descKey)}
                          </Text>
                          <Button onPress={() => { void openUrl(pl.url).catch(() => {}); }}>
                            <Text style={{ fontSize: 11, color: tp().cyan }}>{t('tour.pluginHome')} ↗</Text>
                          </Button>
                        </Button>
                      );
                    })}
                  </View>
                </DesktopTourRise>

                {/* Local Capabilities 3-Column Bento: Ego Lite, Cue, Voice */}
                <DesktopTourRise delay={150} style={{ gap: 8 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 12.5, fontWeight: '600', color: tp().fg }}>
                      {t('tour.capabilitiesHeading')}
                    </Text>
                    <Button
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999 }}
                      hoverStyle={desktopGlassPillHoverStyle()}
                      onPress={() => { void loadCapabilitiesStatus(); }}
                    >
                      <DesktopSpringRefreshIcon spinning={() => tour.toolsLoading()} size={12} color={tp().fgMuted} />
                      <Text style={{ fontSize: 11.5, color: tp().fgMuted }}>{t('tour.toolRedetect')}</Text>
                    </Button>
                  </View>

                  <View style={{ flexDirection: 'row', gap: 10 }}>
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
                        status() === 'installed' ? tp().emerald : tp().fgMuted;
                      return (
                        <View
                          style={{
                            ...desktopTourGlassCardStyle({
                              radius: 16,
                              accent: status() === 'installed' ? 'emerald' : 'none',
                            }),
                            flex: 1,
                            minWidth: 0,
                            padding: 13,
                            gap: 8,
                            justifyContent: 'space-between',
                          }}
                        >
                          <View style={{ gap: 6 }}>
                            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
                                <Icon name={tool.icon} size={15} color={tool.accent} />
                                <Text style={{ fontSize: 13, fontWeight: '600', color: tp().fg }}>
                                  {tool.name}
                                </Text>
                              </View>
                              <Text style={{ fontSize: 10.5, fontWeight: '500', color: badgeColor() }}>
                                {badgeText()}
                              </Text>
                            </View>
                            <Text style={{ fontSize: 11.5, lineHeight: 16, color: tp().fgMuted }}>
                              {t(tool.desc)}
                            </Text>
                          </View>
                          <Button onPress={() => { void openUrl(tool.url).catch(() => {}); }}>
                            <Text style={{ fontSize: 11, color: tp().cyan }}>{t('tour.toolWebsite')} ↗</Text>
                          </Button>
                        </View>
                      );
                    })}

                    {/* Voice Card */}
                    <View
                      style={{
                        ...desktopTourGlassCardStyle({
                          radius: 16,
                          accent: isVoiceConfigured() ? 'emerald' : 'none',
                        }),
                        flex: 1,
                        minWidth: 0,
                        padding: 13,
                        gap: 8,
                        justifyContent: 'space-between',
                      }}
                    >
                      <View style={{ gap: 6 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
                            <Image src={doubaoIcon} accessible={false} style={{ width: 15, height: 15, objectFit: 'contain' }} />
                            <Text style={{ fontSize: 13, fontWeight: '600', color: tp().fg }}>
                              {t('tour.voiceCardTitle')}
                            </Text>
                          </View>
                          <If when={isVoiceConfigured()}>
                            <Text style={{ fontSize: 10.5, fontWeight: '600', color: tp().emerald }}>
                              {t('tour.saved')}
                            </Text>
                          </If>
                        </View>
                        <Text style={{ fontSize: 11.5, lineHeight: 16, color: tp().fgMuted }}>
                          {t('tour.voiceCardDesc')}
                        </Text>
                      </View>
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                        <Button onPress={() => { void openUrl(VOLCENGINE_SPEECH_CONSOLE_URL).catch(() => {}); }}>
                          <Text style={{ fontSize: 11, color: tp().cyan }}>{t('tour.voiceConsole')} ↗</Text>
                        </Button>
                        <Button
                          testID="desktop-tour-open-voice"
                          style={{
                            paddingHorizontal: 9,
                            paddingVertical: 4,
                            borderRadius: 999,
                            backgroundColor: desktopGlassInsetFill(),
                            ...desktopSpringTransition(420, 26),
                          }}
                          hoverStyle={desktopGlassPillHoverStyle({ prominent: true })}
                          activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                          onPress={() => setTour('page', 'voice')}
                        >
                          <Text style={{ fontSize: 11, fontWeight: '600', color: tp().fg }}>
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
              <View testID="desktop-tour-act-connect" style={{ gap: 14 }}>
                <DesktopTourRise delay={0} style={{ gap: 4 }}>
                  <Text style={{ fontSize: 22, fontWeight: '600', color: tp().fg, letterSpacing: -0.4 }}>
                    {t(tour.pairedDevice() ? 'tour.connectHeadingLinked' : 'tour.connectHeading')}
                  </Text>
                  <Text style={{ fontSize: 13, lineHeight: 19, color: tp().fgMuted }}>
                    {t(tour.pairedDevice() ? 'tour.connectSubtitleLinked' : 'tour.connectSubtitle')}
                  </Text>
                </DesktopTourRise>

                <If
                  when={tour.page() === 'pair'}
                  else={
                    <>
                      <DesktopTourRise delay={60}>
                        <DesktopTourConnectTopology
                          active={() => isOpen() && tour.step() === 3 && tour.page() === 'tour'}
                          pairedDevice={() => tour.pairedDevice()}
                          onOpenPairing={() => setTour('page', 'pair')}
                        />
                      </DesktopTourRise>

                      {/* 3 Security Pillars Glass Strip */}
                      <DesktopTourRise delay={130} style={{ flexDirection: 'row', gap: 10 }}>
                        {(
                          [
                            { icon: 'shield-check' as TourIconName, title: 'tour.connectPillarE2eeTitle' as I18nKey, desc: 'tour.connectPillarE2eeDesc' as I18nKey, color: tp().emerald },
                            { icon: 'lock' as TourIconName, title: 'tour.connectPillarNoAccountTitle' as I18nKey, desc: 'tour.connectPillarNoAccountDesc' as I18nKey, color: tp().cyan },
                            { icon: 'refresh' as TourIconName, title: 'tour.connectPillarSyncTitle' as I18nKey, desc: 'tour.connectPillarSyncDesc' as I18nKey, color: tp().indigo },
                          ] as const
                        ).map(pillar => (
                          <View
                            style={{
                              ...desktopTourGlassCardStyle({ radius: 14 }),
                              flex: 1,
                              minWidth: 0,
                              padding: 12,
                              gap: 5,
                            }}
                          >
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                              <Icon name={pillar.icon} size={14} color={pillar.color} />
                              <Text style={{ fontSize: 12.5, fontWeight: '600', color: tp().fg }}>
                                {t(pillar.title)}
                              </Text>
                            </View>
                            <Text style={{ fontSize: 11.5, lineHeight: 16, color: tp().fgMuted }}>
                              {t(pillar.desc)}
                            </Text>
                          </View>
                        ))}
                      </DesktopTourRise>
                    </>
                  }
                >
                  <DesktopTourPairingPanel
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
                style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16, paddingVertical: 6 }}
              >
                <DesktopTourEmblem size={84} orbit active={() => isOpen() && tour.step() === 4} />

                <DesktopTourRise delay={80} style={{ alignItems: 'center', gap: 6 }}>
                  <Text style={{ fontSize: 26, fontWeight: '600', color: tp().fg, letterSpacing: -0.5 }}>
                    {t('tour.readyHeading')}
                  </Text>
                  <Text style={{ fontSize: 13.5, color: tp().fgMuted, textAlign: 'center', maxWidth: 460 }}>
                    {t('tour.readySubtitle')}
                  </Text>
                </DesktopTourRise>

                {/* Honest Summary Pills */}
                <If when={summaryItems().length > 0}>
                  <DesktopTourRise
                    delay={140}
                    style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8 }}
                  >
                    {summaryItems().map(item => (
                      <View
                        style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 5,
                          paddingHorizontal: 11,
                          paddingVertical: 4,
                          borderRadius: 999,
                          backgroundColor: tp().dark ? 'rgba(52, 211, 153, 0.14)' : 'rgba(16, 185, 129, 0.12)',
                          borderWidth: 0.5,
                          borderColor: tp().dark ? 'rgba(52, 211, 153, 0.34)' : 'rgba(5, 150, 105, 0.26)',
                        }}
                      >
                        <Icon name="check" size={12} color={tp().emerald} />
                        <Text style={{ fontSize: 12, fontWeight: '600', color: tp().fg }}>
                          {item.label}
                        </Text>
                      </View>
                    ))}
                  </DesktopTourRise>
                </If>

                {/* 2×2 Liquid Glass Starter Suggestions */}
                <DesktopTourRise delay={200} style={{ width: '100%', maxWidth: 660, gap: 8 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 12.5, fontWeight: '600', color: tp().fg }}>
                      {t('tour.readySuggestions')}
                    </Text>
                    <Text style={{ fontSize: 11.5, color: tp().fgSubtle }}>
                      {t('tour.readySuggestionsHint')}
                    </Text>
                  </View>

                  <View style={{ gap: 10 }}>
                    {[0, 2].map(rowStart => (
                      <View style={{ flexDirection: 'row', gap: 10 }}>
                        {READY_SUGGESTIONS.slice(rowStart, rowStart + 2).map(sug => (
                          <Button
                            testID={`desktop-tour-ready-suggestion-${sug.id}`}
                            style={{
                              ...desktopTourGlassCardStyle({ radius: 15 }),
                              flex: 1,
                              minWidth: 0,
                              paddingHorizontal: 13,
                              paddingVertical: 11,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 10,
                              ...desktopSpringTransition(400, 26),
                            }}
                            hoverStyle={desktopTourGlassCardHoverStyle(false)}
                            activeStyle={{ transform: [{ scale: 0.98 }] }}
                            onPress={() => finishAndStartChat(t(sug.prompt))}
                          >
                            <View
                              style={{
                                width: 32,
                                height: 32,
                                borderRadius: 10,
                                backgroundColor: desktopGlassInsetFill(),
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0,
                              }}
                            >
                              <Icon name={sug.icon} size={15} color={sug.accent} />
                            </View>
                            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                              <Text style={{ fontSize: 12.5, fontWeight: '600', color: tp().fg, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                                {t(sug.label)}
                              </Text>
                              <Text style={{ fontSize: 11, color: tp().fgMuted, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                                {t(sug.desc)}
                              </Text>
                            </View>
                            <Icon name="arrow-right-s" size={15} color={tp().fgSubtle} />
                          </Button>
                        ))}
                      </View>
                    ))}
                  </View>
                </DesktopTourRise>

                <DesktopTourRise delay={280} style={{ marginTop: 4 }}>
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

        {/* Bottom Glass Footer Bar (Acts 1–4 or Sub-Views) */}
        <If when={tour.step() > 0 || tour.page() !== 'tour'}>
          <View
            style={{
              position: 'relative',
              zIndex: 10,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingHorizontal: 24,
              paddingVertical: 13,
              borderTopWidth: 0.5,
              borderTopColor: desktopGlassDividerColor(),
              gap: 12,
            }}
          >
            {/* Left: Back + Contextual Trust/Docs Note */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, flex: 1, minWidth: 0 }}>
              <DesktopTourGhostCta
                testID="desktop-tour-back"
                label={t('onboarding.common.actions.back')}
                icon="arrow-left-s"
                disabled={tour.busy()}
                onPress={() => {
                  if (tour.page() !== 'tour') {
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
                  <Icon name="shield-check" size={13} color={tp().fgSubtle} />
                  <Text style={{ fontSize: 11.5, color: tp().fgSubtle, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                    {t('tour.credentialsLocalNote')}
                  </Text>
                </View>
              </If>
              <If when={tour.step() === 2 && tour.page() === 'tour'}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, flex: 1, minWidth: 0 }}>
                  <Icon name="check" size={13} color={tp().fgSubtle} />
                  <Text style={{ fontSize: 11.5, color: tp().fgSubtle, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                    {t('tour.capabilitiesFooterNote')}
                  </Text>
                </View>
              </If>
              <If when={tour.step() === 3}>
                <Button onPress={() => { void openUrl(RELAY_DOCS_URL).catch(() => {}); }}>
                  <Text style={{ fontSize: 11.5, color: tp().cyan }}>
                    {t('tour.connectRelayDocs')} ↗
                  </Text>
                </Button>
              </If>
            </View>

            {/* Right: Skip / Primary Action */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              <DesktopTourGhostCta
                testID="desktop-tour-later"
                label={t('tour.later')}
                disabled={tour.busy()}
                onPress={dismissTour}
              />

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
