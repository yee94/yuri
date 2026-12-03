import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { useEvent } from '@reactuses/core';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { ProviderLogo } from '@/components/ui/ProviderLogo';
import doubaoLogo from '@/assets/model-icons/doubao.svg';
import deepseekLogo from '@/assets/model-icons/deepseek.svg';
import claudeLogo from '@/assets/model-icons/claude.svg';
import qwenLogo from '@/assets/model-icons/qwen.svg';
import kimiLogo from '@/assets/model-icons/kimi.svg';
import { YuriWordmark } from '@/components/ui/YuriWordmark';
import { ProvidersPage } from '@/components/sections/providers/ProvidersPage';
import { SettingsGroup } from '@/components/sections/shared/SettingsGroup';
import { VolcengineSpeechSettings } from '@/components/sections/yuri/VolcengineSpeechSettings';
import { VoiceSettings } from '@/components/sections/yuri/VoiceSettings';
import { useSpeechSettingsForm } from '@/components/sections/yuri/useSpeechSettingsForm';
import { speechSettingsQueryOptions } from '@/queries/speechSettingsQueries';
import { providerCatalogQueryOptions } from '@/queries/configCatalogQueries';
import {
  useOnboardingDesktopToolsQuery,
  type OnboardingDesktopToolId,
  type OnboardingDesktopToolStatus,
} from '@/queries/onboardingToolsQueries';
import { queryClient } from '@/lib/queryRuntime';
import { getRuntimeGeneration, getRuntimeTransportIdentity } from '@/lib/runtime-switch';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useConfigStore } from '@/stores/useConfigStore';
import { useSetupTourStore, type SetupTourStep } from '@/stores/useSetupTourStore';
import { useUIStore } from '@/stores/useUIStore';
import { openNewSessionDraftForActiveLayout } from '@/mobile/useMobileNavigationStore';
import { openNewChatHistoryImport } from '@/components/chat/newChatHistoryImport';
import type { SpeechSettings } from '@/lib/voice/speechSettings';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { tourPlugins, saveRecommendedPlugins } from './tourPlugins';
import { TourPluginGlyph, type TourPluginGlyphId } from './TourPluginGlyph';
import { TourStageCanvas, type TourStageCanvasHandle } from './TourStageCanvas';
import { TourEmblem } from './TourEmblem';
import { TourCapabilitiesTheater } from './TourCapabilitiesTheater';
import { TourConnectView } from './TourConnectView';
import { TourStageHeader } from './TourStageHeader';
import './setup-tour.css';

const [magpiePlugin, ...toolPlugins] = tourPlugins;

const READY_SUGGESTIONS = [
  {
    id: 'project',
    label: 'tour.readyProjectLabel',
    desc: 'tour.readyProjectDesc',
    prompt: 'tour.readyProjectPrompt',
    icon: 'folder-open',
  },
  {
    id: 'tools',
    label: 'tour.readyToolsLabel',
    desc: 'tour.readyToolsDesc',
    prompt: 'tour.readyToolsPrompt',
    icon: 'download',
  },
  {
    id: 'customize',
    label: 'tour.readyCustomizeLabel',
    desc: 'tour.readyCustomizeDesc',
    prompt: 'tour.readyCustomizePrompt',
    icon: 'palette',
  },
  {
    id: 'recruit',
    label: 'tour.readyRecruitLabel',
    desc: 'tour.readyRecruitDesc',
    prompt: 'tour.readyRecruitPrompt',
    icon: 'robot',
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

const PROVIDER_CONSOLE_URLS: Readonly<Record<string, string>> = {
  openai: 'https://openai.com/codex/',
  deepseek: 'https://platform.deepseek.com/api_keys',
  anthropic: 'https://console.anthropic.com/settings/keys',
  'github-copilot': 'https://github.com/settings/copilot',
  google: 'https://aistudio.google.com/apikey',
  openrouter: 'https://openrouter.ai/keys',
  'ollama-cloud': 'https://ollama.com/settings/keys',
};

const MORE_PROVIDERS = [
  { id: 'anthropic', name: 'Anthropic' },
  { id: 'github-copilot', name: 'GitHub Copilot' },
  { id: 'google', name: 'Google Gemini' },
  { id: 'openrouter', name: 'OpenRouter' },
  { id: 'ollama-cloud', name: 'Ollama' },
] as const;

const FEATURED_PROVIDERS = [
  { id: 'openai', name: 'OpenAI Codex', badge: 'tour.codexBadge', description: 'tour.codexDesc', action: 'tour.codexCta' },
  { id: 'deepseek', name: 'DeepSeek', badge: 'tour.deepseekBadge', description: 'tour.deepseekDesc', action: 'tour.deepseekCta' },
] as const;

type TourPluginMeta = {
  glyph: TourPluginGlyphId;
  descKey: 'tour.eficyDesc' | 'tour.profileDesc';
  url: string;
};

const PLUGIN_META: Readonly<Record<string, TourPluginMeta>> = {
  '@eficy/opencode2-plugin': {
    glyph: 'eficy',
    descKey: 'tour.eficyDesc',
    url: 'https://www.npmjs.com/package/@eficy/opencode2-plugin',
  },
  '@yee94/opencode-profile': {
    glyph: 'profile',
    descKey: 'tour.profileDesc',
    url: 'https://www.npmjs.com/package/@yee94/opencode-profile',
  },
};

type TourSubPage = 'tour' | 'providers' | 'voice' | 'asr' | 'tts' | 'pair';
type FeaturedProvider = (typeof FEATURED_PROVIDERS)[number]['id'];

function TourMagpieConstellation({ active }: { active: boolean }) {
  const gradId = React.useId();
  return (
    <div
      className={cn('yuri-tour-constellation', active && 'is-active')}
      aria-hidden="true"
    >
      <svg
        className="yuri-tour-constellation-svg"
        viewBox="0 0 228 130"
        fill="none"
      >
        <defs>
          <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1="18" y1="65" x2="210" y2="65">
            <stop offset="0%" stopColor="var(--yt-cyan)" stopOpacity="0.45" />
            <stop offset="50%" stopColor="#e0f2fe" stopOpacity="0.92" />
            <stop offset="100%" stopColor="var(--yt-indigo)" stopOpacity="0.52" />
          </linearGradient>
        </defs>
        {/* Concentric orbital guides */}
        <circle cx="114" cy="65" r="37" className="yuri-tour-const-ring" />
        <circle cx="114" cy="65" r="59" className="yuri-tour-const-ring is-outer" strokeDasharray="3 5" />
        {/* Optical fibers converging from satellite models into Magpie core */}
        <path d="M36 30 Q74 44 114 65" stroke={`url(#${gradId})`} className="yuri-tour-const-wire" />
        <path d="M24 68 Q68 68 114 65" stroke={`url(#${gradId})`} className="yuri-tour-const-wire" />
        <path d="M44 104 Q78 86 114 65" stroke={`url(#${gradId})`} className="yuri-tour-const-wire" />
        <path d="M192 28 Q154 44 114 65" stroke={`url(#${gradId})`} className="yuri-tour-const-wire" />
        <path d="M204 68 Q160 66 114 65" stroke={`url(#${gradId})`} className="yuri-tour-const-wire" />
        <path d="M184 104 Q150 86 114 65" stroke={`url(#${gradId})`} className="yuri-tour-const-wire" />
      </svg>

      {/* Satellite model icons */}
      <span className="yuri-tour-const-sat is-sat-1" title="Claude">
        <img src={claudeLogo} alt="" className="size-4" />
      </span>
      <span className="yuri-tour-const-sat is-sat-2" title="OpenAI">
        <ProviderLogo providerId="openai" alt="" className="size-3.5" />
      </span>
      <span className="yuri-tour-const-sat is-sat-3" title="DeepSeek">
        <img src={deepseekLogo} alt="" className="size-4" />
      </span>
      <span className="yuri-tour-const-sat is-sat-4" title="Gemini">
        <ProviderLogo providerId="google" alt="" className="size-3.5" />
      </span>
      <span className="yuri-tour-const-sat is-sat-5" title="Qwen">
        <img src={qwenLogo} alt="" className="size-4" />
      </span>
      <span className="yuri-tour-const-sat is-sat-6" title="Kimi">
        <img src={kimiLogo} alt="" className="size-3.5" />
      </span>

      {/* Center Magpie Hub Core */}
      <span className="yuri-tour-const-core">
        <ProviderLogo providerId="magpie" alt="" className="size-5" />
      </span>
    </div>
  );
}

function TourSilkRibbons() {
  const idBase = React.useId();
  const gradPrimary = `${idBase}-rib-1`;
  const gradSecondary = `${idBase}-rib-2`;
  return (
    <svg
      className="yuri-tour-ribbons"
      viewBox="0 0 800 680"
      fill="none"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradPrimary} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="var(--yt-cyan)" stopOpacity="0" />
          <stop offset="30%" stopColor="var(--yt-cyan)" stopOpacity="0.46" />
          <stop offset="68%" stopColor="var(--yt-indigo)" stopOpacity="0.4" />
          <stop offset="100%" stopColor="var(--yt-violet)" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={gradSecondary} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="var(--yt-indigo)" stopOpacity="0" />
          <stop offset="46%" stopColor="var(--yt-rib-highlight)" stopOpacity="0.34" />
          <stop offset="100%" stopColor="var(--yt-cyan)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <g className="yuri-tour-rib-a">
        <path d="M-60 205 C180 86, 440 288, 860 148" stroke={`url(#${gradPrimary})`} strokeWidth="1.35" />
        <path d="M-60 228 C196 110, 434 306, 860 172" stroke={`url(#${gradSecondary})`} strokeWidth="0.9" />
      </g>
      <g className="yuri-tour-rib-b">
        <path d="M-60 526 C220 432, 520 600, 860 468" stroke={`url(#${gradPrimary})`} strokeWidth="1.1" />
        <path d="M-60 546 C242 454, 508 616, 860 492" stroke={`url(#${gradSecondary})`} strokeWidth="0.8" />
      </g>
    </svg>
  );
}

function TourPluginCard({
  plugin,
  selected,
  onSelect,
}: {
  plugin: (typeof toolPlugins)[number];
  selected: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const meta = PLUGIN_META[plugin.spec];
  return (
    <section
      className={cn(
        'yuri-tour-plugin yuri-tour-select-card',
        meta && `is-pl-${meta.glyph}`,
        selected && 'yuri-tour-card-selected',
      )}
    >
      <span className={cn('yuri-tour-light-thread', meta && `is-pl-${meta.glyph}`)} aria-hidden="true" />
      <Button
        variant="ghost"
        className="yuri-tour-card-toggle"
        aria-label={plugin.name}
        aria-pressed={selected}
        onClick={onSelect}
      >
        <span className={cn('yuri-tour-check-circle yuri-tour-card-check', selected && 'is-on')} aria-hidden="true">
          {selected && <Icon name="check" className="size-3.5" />}
        </span>
      </Button>
      <div className="yuri-tour-plugin-head">
        {meta && (
          <span className={cn('yuri-tour-plugin-ico', `is-pl-${meta.glyph}`)}>
            <TourPluginGlyph id={meta.glyph} className="size-4" />
          </span>
        )}
        <h3 className="yuri-tour-card-title">{plugin.name}</h3>
      </div>
      {meta && (
        <p className="yuri-tour-card-desc">{t(meta.descKey)}</p>
      )}
      <div className="yuri-tour-card-foot-row">
        <span className="yuri-tour-mono yuri-tour-muted yuri-tour-trunc">{plugin.spec}</span>
        <a
          className="yuri-tour-card-link yuri-tour-ext-link"
          href={meta?.url ?? `https://www.npmjs.com/package/${plugin.spec}`}
          target="_blank"
          rel="noreferrer"
        >
          {t('tour.pluginHome')} ↗
        </a>
      </div>
    </section>
  );
}

function TourDesktopToolCard({
  id,
  name,
  description,
  url,
  icon,
  status,
  checking,
  onRedetect,
}: {
  id: OnboardingDesktopToolId;
  name: string;
  description: string;
  url: string;
  icon: IconName;
  status: OnboardingDesktopToolStatus;
  checking: boolean;
  onRedetect: () => void;
}) {
  const { t } = useI18n();
  return (
    <section
      data-tour-tool={id}
      data-tour-tool-status={status}
      className={cn(
        'yuri-tour-capability-card',
        status === 'installed' && 'is-ready',
      )}
    >
      <div className="yuri-tour-cap-top">
        <div className="yuri-tour-inline-flex min-w-0">
          <span className={cn('yuri-tour-cap-ico', id === 'ego-lite' ? 'is-cyan' : 'is-indigo')}>
            <Icon name={icon} className="size-3.5" />
          </span>
          <h4 className="yuri-tour-cap-name">{name}</h4>
        </div>
        {status === 'installed' && (
          <span className="yuri-tour-installed-badge">
            <i className="yuri-tour-live-dot" aria-hidden="true" />
            {t('tour.toolInstalled')}
          </span>
        )}
        {status === 'unknown' && (
          <span className="yuri-tour-pill-tag">
            {t('tour.toolUnknown')}
          </span>
        )}
      </div>
      <p className="yuri-tour-cap-desc">{description}</p>
      <div className="yuri-tour-card-foot-row">
        <a
          className="yuri-tour-ext-link"
          href={url}
          target="_blank"
          rel="noreferrer"
        >
          {t(status === 'missing' ? 'tour.toolInstallGuide' : 'tour.toolWebsite')} ↗
        </a>
        {status !== 'installed' && (
          <Button
            variant="ghost"
            size="xs"
            className="yuri-tour-mini-action"
            disabled={checking}
            onClick={onRedetect}
          >
            {checking && <Icon name="loader-4" className="size-3 animate-spin" />}
            {t('tour.toolRedetect')}
          </Button>
        )}
      </div>
    </section>
  );
}

function TourVoiceForm({
  settings,
  onComplete,
  onBusy,
}: {
  settings: SpeechSettings;
  onComplete: () => void;
  onBusy: (busy: boolean) => void;
}) {
  const { t } = useI18n();
  const form = useSpeechSettingsForm(settings, {
    voiceProvider: 'volcengine',
    sttProvider: 'volcengine',
    dictationEnabled: true,
    showMessageTTSButtons: true,
  });
  const onSaving = useEvent(onBusy);
  React.useEffect(() => {
    onSaving(form.saving);
    return () => onSaving(false);
  }, [form.saving, onSaving]);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!settings.configured && !form.draft.apiKey?.trim()) return;
    const saved = await form.save();
    if (saved?.configured) onComplete();
  };
  return (
    <form
      id="yuri-tour-voice"
      onSubmit={(event) => void submit(event)}
      className="yuri-settings-section-stack"
    >
      <SettingsGroup label={t('settings.voice.volcengine.name')}>
        <VolcengineSpeechSettings mode="tts" form={form} />
        <VolcengineSpeechSettings mode="asr" form={form} showCredentials={false} />
      </SettingsGroup>
      {!settings.configured && !form.draft.apiKey?.trim() && (
        <p className="typography-meta text-muted-foreground">
          {t('settings.providers.page.toast.apiKeyRequired')}
        </p>
      )}
    </form>
  );
}

export function SetupTourDialog({
  runtime,
  onClose,
  onStartChat,
  onBeforeLeaveWelcome,
  includeOpenCodeStep = false,
  openCodeReady = true,
  firstRun = false,
  finishing = false,
  finishError,
  windowDirectory,
  showConnectionStep = true,
}: {
  runtime: string;
  onClose: () => void;
  onStartChat?: (initialPrompt?: string, importHistory?: boolean) => void;
  onBeforeLeaveWelcome?: (targetStep: SetupTourStep) => Promise<boolean> | boolean;
  includeOpenCodeStep?: boolean;
  openCodeReady?: boolean;
  firstRun?: boolean;
  finishing?: boolean;
  finishError?: string;
  windowDirectory?: string | null;
  showConnectionStep?: boolean;
}) {
  const { t } = useI18n();
  const directory = useDirectoryStore((state) => windowDirectory === undefined ? state.currentDirectory : windowDirectory);
  const savedStep = useSetupTourStore((state) => state.progress[runtime]?.step ?? 0);
  const step = !showConnectionStep && savedStep === 3 ? 4 : savedStep;

  const [providerMode, setProviderMode] = React.useState<'magpie' | 'other'>('magpie');
  const [connectionId, setConnectionId] = React.useState<string | undefined>();
  const [activeProviderId, setActiveProviderId] = React.useState<string | undefined>();
  const [inlineProvider, setInlineProvider] = React.useState<FeaturedProvider | null>(null);
  const [providerToVerify, setProviderToVerify] = React.useState<string | undefined>();
  const [awake, setAwake] = React.useState(false);
  const [selected, setSelected] = React.useState<string[]>(() =>
    toolPlugins.map((plugin) => plugin.spec),
  );
  const [page, setPage] = React.useState<TourSubPage>('tour');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Honest session summary flags (reflect only real completed setup actions)
  const [magpieApplied, setMagpieApplied] = React.useState(false);
  const [directConnected, setDirectConnected] = React.useState(false);
  const [savedPlugins, setSavedPlugins] = React.useState<string[]>([]);
  const [voiceSaved, setVoiceSaved] = React.useState(false);
  const [pairedDevice, setPairedDevice] = React.useState<string | null>(null);

  const generation = getRuntimeGeneration();
  const transport = getRuntimeTransportIdentity();
  const stageFxRef = React.useRef<TourStageCanvasHandle | null>(null);
  const welcomeEmblemRef = React.useRef<HTMLDivElement | null>(null);
  const lifetime = React.useRef<AbortController | null>(null);
  const submitting = React.useRef(false);
  const stageAnimation = React.useRef<SetupTourStep | null>(null);

  React.useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  const animateStageEntrance = useEvent((next: SetupTourStep | null) => {
    const handle = stageFxRef.current;
    if (!handle || next === stageAnimation.current) return;
    if (next === 0 && !welcomeEmblemRef.current) return;
    stageAnimation.current = next;
    if (next === 0) handle.gather(welcomeEmblemRef.current);
    if (next === 4) handle.confetti();
  });

  const attachStageFx = useEvent((handle: TourStageCanvasHandle | null) => {
    stageFxRef.current = handle;
    if (!handle) stageAnimation.current = null;
    if (page === 'tour') animateStageEntrance(step);
  });

  const attachWelcomeEmblem = useEvent((node: HTMLDivElement | null) => {
    welcomeEmblemRef.current = node;
    if (node && page === 'tour' && step === 0) animateStageEntrance(0);
  });

  React.useEffect(() => {
    if (page === 'tour') animateStageEntrance(step);
  }, [step, page, animateStageEntrance]);

  const desktopTools = useOnboardingDesktopToolsQuery(step === 2);
  const speech = useQuery({
    ...speechSettingsQueryOptions(transport),
    enabled: step === 2 || page === 'voice',
  });

  const current = () =>
    !lifetime.current?.signal.aborted
    && generation === getRuntimeGeneration()
    && transport === getRuntimeTransportIdentity();

  const move = useEvent((next: SetupTourStep) => {
    setPage('tour');
    setInlineProvider(null);
    setProviderToVerify(undefined);
    setError(null);
    if (next !== 1) setAwake(false);
    useSetupTourStore.getState().move(runtime, next);
  });

  const finish = useEvent(() => {
    if (current()) onClose();
  });

  const back = useEvent(() => {
    setPage('tour');
    setInlineProvider(null);
    setProviderToVerify(undefined);
    setError(null);
  });

  const leaveWelcome = useEvent(async (target: SetupTourStep) => {
    if (!onBeforeLeaveWelcome) {
      move(target);
      return;
    }
    if (submitting.current || busy) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      const allowed = await onBeforeLeaveWelcome(target);
      if (allowed && current()) {
        move(target);
      }
    } finally {
      submitting.current = false;
      if (current()) setBusy(false);
    }
  });

  const navigateTo = useEvent((next: SetupTourStep) => {
    if (step === 0 && next > 0 && onBeforeLeaveWelcome) {
      void leaveWelcome(next);
      return;
    }
    move(next);
  });

  const handleStartSetup = useEvent(() => {
    navigateTo(1);
  });

  const openProvider = useEvent((id?: string) => {
    const config = useConfigStore.getState();
    const connected = id && config.providers.some((item) => item.id === id);
    setProviderMode('other');
    setAwake(false);
    setActiveProviderId(id);
    setInlineProvider(null);
    setProviderToVerify(connected ? id : undefined);
    setConnectionId(connected ? undefined : id);
    setError(null);
    config.setSelectedProvider(connected ? id : '__add_provider__');
    setPage('providers');
  });

  const handleToggleMagpie = useEvent(() => {
    setError(null);
    setInlineProvider(null);
    setProviderToVerify(undefined);
    setProviderMode((mode) => (mode === 'magpie' ? 'other' : 'magpie'));
  });

  const handleTogglePlugin = useEvent((spec: string) => {
    setSelected((items) =>
      items.includes(spec) ? items.filter((item) => item !== spec) : [...items, spec],
    );
  });

  const handleRedetectDesktopTools = useEvent(() => {
    void desktopTools.refetch();
  });

  const handleOpenVoice = useEvent(() => {
    setError(null);
    setPage('voice');
  });

  const handleVoiceSaved = useEvent(() => {
    if (!current()) return;
    setVoiceSaved(true);
    setPage('tour');
    setError(null);
    stageFxRef.current?.burst();
  });

  const handleOpenPairing = useEvent(() => {
    setError(null);
    setPage('pair');
  });

  const handlePairedChange = useEvent((deviceName: string | null) => {
    if (!deviceName || !current()) return;
    setPairedDevice(deviceName);
    setPage('tour');
    stageFxRef.current?.burst();
  });

  const startChat = (initialPrompt?: string, importHistory = false) => {
    if (!current()) return;
    if (onStartChat) {
      onStartChat(initialPrompt, importHistory);
      return;
    }
    onClose();
    useUIStore.getState().setActiveMainTab('chat');
    useUIStore.getState().setSessionSwitcherOpen(false);
    openNewSessionDraftForActiveLayout({ directoryOverride: directory, initialPrompt });
    if (importHistory) openNewChatHistoryImport();
  };

  const handleOpenImport = useEvent(() => {
    startChat(undefined, true);
  });

  const handleBusy = useEvent((nextBusy: boolean) => {
    setBusy(nextBusy);
  });

  const proceed = useEvent(async (confirmedProviderId = providerToVerify) => {
    if (step === 0) {
      handleStartSetup();
      return;
    }
    if (step === 1 && awake && page === 'tour') {
      move(2);
      return;
    }
    if (submitting.current || busy || !lifetime.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      if (step === 1) {
        if (!confirmedProviderId && page === 'tour' && providerMode === 'magpie') {
          const saved = await saveRecommendedPlugins(
            [magpiePlugin.spec],
            lifetime.current.signal,
          );
          if (!current()) return;
          if (!saved) {
            setError(t('tour.saveFailed', { names: magpiePlugin.spec }));
            return;
          }
          setMagpieApplied(true);
          stageFxRef.current?.burst();
          move(2);
          return;
        }

        const catalog = await queryClient.fetchQuery({
          ...providerCatalogQueryOptions(directory, transport),
          staleTime: 0,
        });
        if (!current()) return;
        if (
          catalog.partial
          || !catalog.providers.some((entry) =>
            (!confirmedProviderId || entry.id === confirmedProviderId) && Object.keys(entry.models).length > 0,
          )
        ) {
          setError(t('tour.noModels'));
          return;
        }
        await useConfigStore.getState().loadProviders({
          directory,
          forceRefresh: true,
          source: 'setup-tour',
        });
        if (!current()) return;
        setDirectConnected(true);
        setPage('tour');
        setInlineProvider(null);
        setProviderToVerify(undefined);
        setAwake(true);
        stageFxRef.current?.burst();
        return;
      }

      if (step === 2) {
        if (selected.length > 0) {
          const saved = await saveRecommendedPlugins(selected, lifetime.current.signal);
          if (!current()) return;
          if (!saved) {
            setError(t('tour.saveFailed', { names: selected.join(', ') }));
            return;
          }
        }
        setSavedPlugins([...selected]);
        if (current()) move(showConnectionStep ? 3 : 4);
      }
    } catch {
      if (current()) setError(t('tour.operationFailed'));
    } finally {
      submitting.current = false;
      if (current()) setBusy(false);
    }
  });

  const handleProviderConnected = useEvent((providerId: string) => {
    if (!current()) return;
    setProviderToVerify(providerId);
    void proceed(providerId);
  });

  const openFeaturedProvider = useEvent((providerId: FeaturedProvider) => {
    if (inlineProvider === providerId) {
      back();
      return;
    }
    setProviderMode('other');
    setError(null);
    setActiveProviderId(providerId);
    setProviderToVerify(undefined);
    setInlineProvider(providerId);
  });

  const resolveToolStatus = (id: OnboardingDesktopToolId): OnboardingDesktopToolStatus => {
    if (desktopTools.isError) return 'unknown';
    return desktopTools.data?.tools[id] ?? 'unknown';
  };

  const isVoiceConfigured = Boolean(speech.data?.configured || voiceSaved);
  const providerConsoleUrl =
    (activeProviderId && PROVIDER_CONSOLE_URLS[activeProviderId]) || OPENCODE_PROVIDERS_DOCS_URL;
  const providerConsoleLabel =
    activeProviderId && PROVIDER_CONSOLE_URLS[activeProviderId]
      ? t('tour.consoleLink')
      : t('tour.providerDocs');

  const isVoiceSubPage = page === 'voice' || page === 'asr' || page === 'tts';

  const summaryItems: Array<{ id: string; label: string }> = [];
  if (magpieApplied) summaryItems.push({ id: 'magpie', label: 'Magpie' });
  if (directConnected) summaryItems.push({ id: 'models', label: t('tour.models') });
  for (const plugin of toolPlugins) {
    if (savedPlugins.includes(plugin.spec)) summaryItems.push({ id: plugin.spec, label: plugin.name });
  }
  if (isVoiceConfigured) {
    summaryItems.push({ id: 'voice', label: t('tour.summaryVoice') });
  }
  if (pairedDevice) {
    summaryItems.push({ id: 'paired', label: t('tour.summaryPaired') });
  }

  const content = (
    <>
        {/* Ambient aurora glow, flowing silk ribbons, and behind-content particle canvas */}
        <div className="yuri-tour-glow" aria-hidden="true">
          <i />
          <i />
        </div>
        {page === 'tour' && <TourSilkRibbons />}
        <TourStageCanvas
          ref={attachStageFx}
          className="yuri-tour-stage-canvas pointer-events-none absolute inset-0"
        />

        {/* Top luminous progress thread & stage navigation */}
        <TourStageHeader
          activeStage={step}
          showConnectionStep={showConnectionStep}
          includeOpenCodeStep={includeOpenCodeStep}
          openCodeReady={openCodeReady}
          disabled={busy || finishing}
          onSelectTourStep={navigateTo}
          onSelectOpenCodeStep={handleStartSetup}
        />

        {/* Main stage viewport */}
        <div
          className={cn(
            'yuri-tour-content relative z-10 flex-1 min-h-0 overflow-auto',
            page === 'providers' && 'yuri-tour-provider-content flex flex-col overflow-hidden',
          )}
        >
          <fieldset disabled={busy || finishing} className="contents">
            {/* Embedded sub-views */}
            {page === 'providers' ? (
              <div className="yuri-tour-subpage-inner flex min-h-0 flex-1 flex-col gap-3">
                <div className="yuri-tour-subview-bar flex shrink-0 flex-wrap items-center justify-between gap-2 pb-2.5">
                  <span className="yuri-tour-subview-title">
                    {t('tour.modelsHeading')}
                  </span>
                  <a
                    className="yuri-tour-ext-link"
                    href={providerConsoleUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {providerConsoleLabel} ↗
                  </a>
                </div>
                <div className="yuri-tour-subpage-scroll min-h-0 flex-1 overflow-auto">
                  <ProvidersPage initialConnectionId={connectionId} onConnected={handleProviderConnected} />
                </div>
              </div>
            ) : isVoiceSubPage ? (
              <div className="yuri-tour-subpage-inner flex flex-col gap-4">
                <div className="yuri-tour-subview-bar flex flex-wrap items-center justify-between gap-2 pb-3">
                  <div className="yuri-tour-seg" role="group" aria-label={t('tour.voiceCardTitle')}>
                    <Button
                      variant="ghost"
                      size="xs"
                      className={cn('yuri-tour-seg-btn', page === 'voice' && 'is-on')}
                      aria-pressed={page === 'voice'}
                      onClick={() => setPage('voice')}
                    >
                      <img src={doubaoLogo} alt="" className="size-3.5" />
                      {t('settings.voice.volcengine.name')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      className={cn('yuri-tour-seg-btn', page === 'asr' && 'is-on')}
                      aria-pressed={page === 'asr'}
                      onClick={() => setPage('asr')}
                    >
                      <Icon name="mic" className="size-3.5" />
                      {t('settings.voice.page.section.speechRecognition')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      className={cn('yuri-tour-seg-btn', page === 'tts' && 'is-on')}
                      aria-pressed={page === 'tts'}
                      onClick={() => setPage('tts')}
                    >
                      <Icon name="volume-up" className="size-3.5" />
                      {t('tour.readAloudTitle')}
                    </Button>
                  </div>
                  <a
                    className="yuri-tour-ext-link"
                    href={page === 'tts' ? OPENAI_API_KEYS_URL : VOLCENGINE_SPEECH_CONSOLE_URL}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {page === 'tts' ? `OpenAI · ${t('settings.voice.page.field.apiKey')}` : t('tour.voiceConsole')} ↗
                  </a>
                </div>
                <div className="yuri-tour-subpage-surface">
                  {page === 'voice' ? (
                    speech.data ? (
                      <TourVoiceForm
                        settings={speech.data}
                        onComplete={handleVoiceSaved}
                        onBusy={handleBusy}
                      />
                    ) : speech.isError ? (
                      <div role="alert" className="yuri-tour-feedback flex items-center gap-3">
                        <p>{t('settings.voice.volcengine.loadFailed')}</p>
                        <Button size="xs" variant="secondary" onClick={() => void speech.refetch()}>
                          {t('settings.voice.volcengine.retry')}
                        </Button>
                      </div>
                    ) : (
                      <p className="typography-meta text-muted-foreground">{t('common.loading')}</p>
                    )
                  ) : (
                    <VoiceSettings section={page} />
                  )}
                </div>
              </div>
            ) : (
              <>
                {/* Act 0: Welcome */}
                {step === 0 && (
                  <div className="yuri-tour-step yuri-tour-center yuri-tour-welcome">
                    <div ref={attachWelcomeEmblem} className="yuri-tour-welcome-emblem-wrap">
                      <TourEmblem size={112} orbit assemble />
                    </div>
                    <div className="yuri-tour-welcome-copy">
                      <h1 className="yuri-tour-h1 yuri-tour-rise" style={{ '--d': '1620ms' } as React.CSSProperties}>
                        {t('tour.welcomeTitle')
                          .split('Yuri')
                          .map((part, index) => (
                            <React.Fragment key={index}>
                              {index > 0 && <YuriWordmark width="2.15em" className="yuri-tour-wordmark" />}
                              {part.trim() && <span>{part.trim()}</span>}
                            </React.Fragment>
                          ))}
                      </h1>
                      <p className="yuri-tour-lede yuri-tour-rise" style={{ '--d': '1960ms' } as React.CSSProperties}>
                        {t('tour.welcomeSubtitle')}
                      </p>
                    </div>
                    <div className="yuri-tour-welcome-actions yuri-tour-rise" style={{ '--d': '2320ms' } as React.CSSProperties}>
                      <Button size="lg" className="yuri-tour-cta-primary yuri-tour-cta-lg" disabled={busy || finishing} aria-busy={busy} onClick={handleStartSetup}>
                        {busy && <Icon name="loader-4" className="size-4 motion-safe:animate-spin" />}
                        {t('tour.startSetup')}
                        {!busy && <Icon name="arrow-right" className="size-4" />}
                      </Button>
                      {!firstRun && (
                        <Button variant="ghost" size="sm" className="yuri-tour-ghost-link" onClick={finish}>
                          {t('tour.skipGuide')}
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                {/* Act 1: Models */}
                {step === 1 && (
                  awake ? (
                    <div
                      data-tour-awake
                      className="yuri-tour-step yuri-tour-center yuri-tour-awake"
                    >
                      <TourEmblem size={100} orbit pulse zoomIn />
                      <div className="yuri-tour-awake-copy yuri-tour-rise" style={{ '--d': '220ms' } as React.CSSProperties}>
                        <h2 className="yuri-tour-awake-title">
                          {t('tour.awakeTitle')}
                        </h2>
                        <p className="yuri-tour-lede">
                          {t('tour.credentialsLocalNote')}
                        </p>
                      </div>
                      <div className="yuri-tour-awake-actions yuri-tour-rise" style={{ '--d': '360ms' } as React.CSSProperties}>
                        <Button
                          variant="secondary"
                          size="sm"
                          className="yuri-tour-cta-secondary"
                          onClick={() => openProvider()}
                        >
                          {t('tour.addAnotherProvider')}
                        </Button>
                        <Button size="sm" className="yuri-tour-cta-primary" onClick={() => move(2)}>
                          {t('tour.nextStep')}
                          <Icon name="arrow-right" className="size-4" />
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="yuri-tour-step yuri-tour-flow yuri-tour-models">
                      <div className="yuri-tour-head yuri-tour-rise" style={{ '--d': '0ms' } as React.CSSProperties}>
                        <h2 className="yuri-tour-h2">
                          {t('tour.modelsHeading')}
                        </h2>
                        <p className="yuri-tour-desc">
                          {t('tour.modelsSubtitle')}
                        </p>
                      </div>

                      <div className="yuri-tour-model-body yuri-tour-rise" style={{ '--d': '70ms' } as React.CSSProperties}>
                        {/* Magpie Flagship Hero Card (full-width Bento anchor) */}
                        <section
                          className={cn(
                            'yuri-tour-magpie-hero yuri-tour-select-card',
                            providerMode === 'magpie' && 'yuri-tour-card-selected is-active',
                          )}
                        >
                          <span className="yuri-tour-light-thread is-magpie" aria-hidden="true" />
                          <Button
                            variant="ghost"
                            className="yuri-tour-card-toggle"
                            aria-label="Magpie"
                            aria-pressed={providerMode === 'magpie'}
                            onClick={handleToggleMagpie}
                          >
                            <span
                              className={cn(
                                'yuri-tour-check-circle yuri-tour-card-check',
                                providerMode === 'magpie' && 'is-on',
                              )}
                              aria-hidden="true"
                            >
                              {providerMode === 'magpie' && <Icon name="check" className="size-3.5" />}
                            </span>
                          </Button>

                          <div className="yuri-tour-magpie-left">
                            <div className="yuri-tour-magpie-head">
                              <span className="yuri-tour-brand-ico is-magpie is-lg">
                                <ProviderLogo providerId="magpie" alt="" className="size-6 shrink-0" />
                              </span>
                              <div className="min-w-0">
                                <div className="yuri-tour-card-title-row">
                                  <strong className="yuri-tour-card-title is-hero">Magpie</strong>
                                  <span className="yuri-tour-pill-tag is-magpie-tag">
                                    <Icon name="sparkling" className="size-3 shrink-0" />
                                    {t(providerMode === 'magpie' ? 'tour.recommendedChecked' : 'tour.recommended')}
                                  </span>
                                </div>
                                <p className="yuri-tour-card-desc is-hero">{t('tour.magpieShortDesc')}</p>
                              </div>
                            </div>

                            <div className="yuri-tour-magpie-foot">
                              <span className="yuri-tour-mono yuri-tour-magpie-slug">
                                <Icon name="route" className="size-3 shrink-0" />
                                magpie
                              </span>
                              <a
                                className="yuri-tour-card-link yuri-tour-ext-link"
                                href={MAGPIE_DOCS_URL}
                                target="_blank"
                                rel="noreferrer"
                              >
                                {t('tour.docs')} ↗
                              </a>
                            </div>
                          </div>

                          <TourMagpieConstellation active={providerMode === 'magpie'} />
                        </section>

                        {/* Featured direct providers: 2-column flagship row (OpenAI Codex & DeepSeek) */}
                        <div className="yuri-tour-direct-row">
                          {FEATURED_PROVIDERS.map(({ id, name, badge, description, action }) => (
                            <section
                              key={id}
                              className={cn(
                                'yuri-tour-direct-card',
                                id === 'openai' ? 'is-codex-card' : 'is-deepseek-card',
                                inlineProvider === id && 'is-active',
                              )}
                            >
                              <span
                                className={cn(
                                  'yuri-tour-light-thread',
                                  id === 'openai' ? 'is-codex' : 'is-deepseek',
                                )}
                                aria-hidden="true"
                              />
                              <span
                                className={cn(
                                  'yuri-tour-card-watermark',
                                  id === 'openai' ? 'is-openai' : 'is-deepseek',
                                )}
                                aria-hidden="true"
                              >
                                {id === 'deepseek' ? (
                                  <img src={deepseekLogo} alt="" className="size-full" />
                                ) : (
                                  <ProviderLogo providerId={id} alt="" className="size-full" />
                                )}
                              </span>

                              <div className="yuri-tour-direct-top">
                                <span
                                  className={cn(
                                    'yuri-tour-brand-ico is-md',
                                    id === 'openai' ? 'is-openai' : 'is-deepseek',
                                  )}
                                >
                                  {id === 'deepseek' ? (
                                    <img src={deepseekLogo} alt="" className="size-5 shrink-0" />
                                  ) : (
                                    <ProviderLogo providerId={id} className="size-5 shrink-0" />
                                  )}
                                </span>
                                <span
                                  className={cn(
                                    'yuri-tour-pill-tag',
                                    id === 'deepseek' && 'is-deepseek-tag',
                                  )}
                                >
                                  <Icon name={id === 'openai' ? 'sparkling' : 'key'} className="size-3 shrink-0" />
                                  {t(badge)}
                                </span>
                              </div>

                              <div className="yuri-tour-direct-copy">
                                <strong className="yuri-tour-card-title">{name}</strong>
                                <p className="yuri-tour-card-desc">{t(description)}</p>
                              </div>

                              <Button
                                variant="ghost"
                                size="sm"
                                className={cn(
                                  'yuri-tour-direct-cta-btn',
                                  id === 'openai' ? 'is-codex' : 'is-deepseek',
                                  inlineProvider === id && 'is-open',
                                )}
                                aria-expanded={inlineProvider === id}
                                onClick={() => openFeaturedProvider(id)}
                              >
                                {t(action)}
                                <Icon name="arrow-right-s" className="size-4" />
                              </Button>
                            </section>
                          ))}
                        </div>

                        {inlineProvider && (
                          <section
                            className={cn(
                              'yuri-tour-inline-panel',
                              inlineProvider === 'deepseek' && 'is-deepseek-panel',
                            )}
                            data-tour-inline-provider={inlineProvider}
                          >
                            <div className="yuri-tour-inline-panel-head">
                              <span className="yuri-tour-inline-flex">
                                <span
                                  className={cn(
                                    'yuri-tour-inline-ico',
                                    inlineProvider === 'openai' ? 'is-openai' : 'is-deepseek',
                                  )}
                                  aria-hidden="true"
                                >
                                  {inlineProvider === 'deepseek' ? (
                                    <img src={deepseekLogo} alt="" className="size-3.5" />
                                  ) : (
                                    <ProviderLogo providerId={inlineProvider} alt="" className="size-3.5" />
                                  )}
                                </span>
                                <span className="yuri-tour-inline-panel-title">
                                  {FEATURED_PROVIDERS.find((item) => item.id === inlineProvider)?.name}
                                </span>
                              </span>
                              <a
                                className="yuri-tour-card-link yuri-tour-ext-link"
                                href={providerConsoleUrl}
                                target="_blank"
                                rel="noreferrer"
                              >
                                {providerConsoleLabel} ↗
                              </a>
                            </div>
                            <ProvidersPage
                              initialConnectionId={inlineProvider}
                              inlineConnection={inlineProvider === 'openai' ? 'oauth' : 'key'}
                              onConnected={handleProviderConnected}
                            />
                          </section>
                        )}

                        {/* More providers + official OpenCode docs */}
                        <div className="yuri-tour-more-section">
                          <div className="yuri-tour-subhead">
                            <span className="yuri-tour-subhead-label">
                              <Icon name="stack" className="size-3.5 shrink-0" />
                              <span>{t('tour.moreProviders')}</span>
                            </span>
                            <a
                              className="yuri-tour-ext-link"
                              href={OPENCODE_PROVIDERS_DOCS_URL}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {t('tour.providerDocs')} ↗
                            </a>
                          </div>
                          <div className="yuri-tour-more-grid">
                            {MORE_PROVIDERS.map((choice) => (
                              <Button
                                key={choice.id}
                                variant="ghost"
                                size="sm"
                                className={cn('yuri-tour-more-pill', `is-card-${choice.id}`)}
                                onClick={() => openProvider(choice.id)}
                              >
                                <span className={cn('yuri-tour-more-ico', `is-p-${choice.id}`)}>
                                  {choice.id === 'anthropic' ? (
                                    <img src={claudeLogo} alt={choice.name} className="size-4 shrink-0" />
                                  ) : (
                                    <ProviderLogo
                                      providerId={choice.id}
                                      alt={choice.name}
                                      className="size-4 shrink-0"
                                    />
                                  )}
                                </span>
                                <span className="yuri-tour-more-name">{choice.name}</span>
                                <Icon name="arrow-right-s" className="yuri-tour-more-arrow size-3.5 shrink-0" />
                              </Button>
                            ))}
                            <Button
                              variant="ghost"
                              size="sm"
                              className="yuri-tour-more-pill is-custom"
                              onClick={() => openProvider()}
                            >
                              <span className="yuri-tour-more-ico is-p-custom">
                                <Icon name="plug-2" className="size-4 shrink-0" />
                              </span>
                              <span className="yuri-tour-more-name">{t('tour.otherProvider')}</span>
                              <Icon name="arrow-right-s" className="yuri-tour-more-arrow size-3.5 shrink-0" />
                            </Button>
                          </div>
                        </div>
                      </div>
                    </div>
                  )
                )}

                {/* Act 2: Plugins & Capabilities */}
                {step === 2 && (
                  <div className="yuri-tour-step yuri-tour-flow yuri-tour-enhance">
                    <div className="yuri-tour-head yuri-tour-rise" style={{ '--d': '0ms' } as React.CSSProperties}>
                      <h2 className="yuri-tour-h2">
                        {t('tour.pluginsHeading')}
                      </h2>
                      <p className="yuri-tour-desc">
                        {t('tour.pluginsSubtitle')}
                      </p>
                    </div>

                    <div className="yuri-tour-rise" style={{ '--d': '55ms' } as React.CSSProperties}>
                      <TourCapabilitiesTheater paused={page !== 'tour'} />
                    </div>

                    {/* Recommended plugins */}
                    <div className="yuri-tour-cap-section yuri-tour-rise" style={{ '--d': '105ms' } as React.CSSProperties}>
                      <div className="yuri-tour-subhead">
                        <span>{t('tour.recommendedPlugins')}</span>
                        <a
                          className="yuri-tour-ext-link"
                          href={OPENCODE_PLUGINS_DOCS_URL}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {t('tour.morePlugins')} ↗
                        </a>
                      </div>
                      <div className="yuri-tour-plugins">
                        {toolPlugins.map((plugin) => (
                          <TourPluginCard
                            key={plugin.spec}
                            plugin={plugin}
                            selected={selected.includes(plugin.spec)}
                            onSelect={() => handleTogglePlugin(plugin.spec)}
                          />
                        ))}
                      </div>
                    </div>

                    {/* Local capabilities 3-column grid: ego lite, cue, Voice */}
                    <div className="yuri-tour-cap-section yuri-tour-rise" style={{ '--d': '155ms' } as React.CSSProperties}>
                      <div className="yuri-tour-subhead">
                        <span>{t('tour.capabilitiesHeading')}</span>
                        <span className="yuri-tour-muted">{t('tour.capabilitiesHint')}</span>
                      </div>
                      <div className="yuri-tour-three-col">
                        <TourDesktopToolCard
                          id="ego-lite"
                          name="ego lite"
                          description={t('tour.egoLiteDesc')}
                          url={EGO_LITE_URL}
                          icon="global"
                          status={resolveToolStatus('ego-lite')}
                          checking={desktopTools.isFetching}
                          onRedetect={handleRedetectDesktopTools}
                        />
                        <TourDesktopToolCard
                          id="cue"
                          name="cue"
                          description={t('tour.cueDesc')}
                          url={CUE_URL}
                          icon="terminal"
                          status={resolveToolStatus('cue')}
                          checking={desktopTools.isFetching}
                          onRedetect={handleRedetectDesktopTools}
                        />
                        <section
                          data-tour-voice-card
                          className={cn(
                            'yuri-tour-capability-card',
                            isVoiceConfigured && 'is-ready',
                          )}
                        >
                          <div className="yuri-tour-cap-top">
                            <div className="yuri-tour-inline-flex min-w-0">
                              <span className="yuri-tour-cap-ico is-violet">
                                <Icon name="mic" className="size-3.5" />
                              </span>
                              <h4 className="yuri-tour-cap-name">
                                {t('tour.voiceCardTitle')}
                              </h4>
                            </div>
                            {isVoiceConfigured && (
                              <span className="yuri-tour-installed-badge">
                                <i className="yuri-tour-live-dot" aria-hidden="true" />
                                {t('tour.saved')}
                              </span>
                            )}
                          </div>
                          <p className="yuri-tour-cap-desc">
                            {t('tour.voiceCardDesc')}
                          </p>
                          <div className="yuri-tour-card-foot-row">
                            <a
                              className="yuri-tour-ext-link"
                              href={VOLCENGINE_SPEECH_CONSOLE_URL}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {t('tour.voiceConsole')} ↗
                            </a>
                            <Button
                              variant="ghost"
                              size="xs"
                              className="yuri-tour-mini-action"
                              onClick={handleOpenVoice}
                            >
                              {t('tour.voiceCardCta')}
                            </Button>
                          </div>
                        </section>
                      </div>
                    </div>
                  </div>
                )}

                {/* Act 3: Connect Anywhere */}
                {step === 3 && (
                  <div className="yuri-tour-step yuri-tour-flow yuri-tour-connect-step">
                    <TourConnectView
                      pairingOpen={page === 'pair'}
                      onOpenPairing={handleOpenPairing}
                      onPairedChange={handlePairedChange}
                      pairedDevice={pairedDevice}
                    />
                  </div>
                )}

                {/* Act 4: Ready */}
                {step === 4 && (
                  <div className="yuri-tour-step yuri-tour-center yuri-tour-ready">
                    <TourEmblem size={84} orbit zoomIn />
                    <div className="yuri-tour-ready-head yuri-tour-rise" style={{ '--d': '140ms' } as React.CSSProperties}>
                      <h2 className="yuri-tour-h1">
                        {t('tour.readyHeading')}
                      </h2>
                      <p className="yuri-tour-lede">
                        {t('tour.readySubtitle')}
                      </p>
                    </div>

                    {summaryItems.length > 0 && (
                      <ul
                        data-tour-summary
                        className="yuri-tour-summary-pills yuri-tour-rise"
                        style={{ '--d': '220ms' } as React.CSSProperties}
                      >
                        {summaryItems.map((item) => (
                          <li
                            key={item.id}
                            className="yuri-tour-summary-pill"
                          >
                            <Icon name="check" className="size-3.5" />
                            <span>{item.label}</span>
                          </li>
                        ))}
                      </ul>
                    )}

                    <section
                      data-tour-ready-suggestions
                      className="yuri-tour-suggestions-wrap yuri-tour-rise"
                      style={{ '--d': '280ms' } as React.CSSProperties}
                      aria-labelledby="yuri-tour-ready-suggestions"
                    >
                      <div className="yuri-tour-subhead">
                        <h3 id="yuri-tour-ready-suggestions">
                          {t('tour.readySuggestions')}
                        </h3>
                        <span className="yuri-tour-muted">
                          {t('tour.readySuggestionsHint')}
                        </span>
                      </div>
                      <ul className="yuri-tour-suggestion-grid">
                        {READY_SUGGESTIONS.map(({ id, label, desc, prompt, icon }) => (
                          <li key={id} className="min-w-0">
                            <button
                              type="button"
                              data-tour-ready-suggestion={id}
                              className="yuri-tour-suggestion-card"
                              onClick={() => startChat(t(prompt))}
                            >
                              <span className={cn('yuri-tour-suggestion-ico', `is-s-${id}`)}>
                                <Icon name={icon} className="size-4" />
                              </span>
                              <span className="min-w-0 flex-1">
                                <span className="yuri-tour-suggestion-label">
                                  {t(label)}
                                </span>
                                <span className="yuri-tour-suggestion-desc">
                                  {t(desc)}
                                </span>
                              </span>
                              <Icon
                                name="arrow-right-s"
                                className="yuri-tour-suggestion-arrow size-4 shrink-0"
                              />
                            </button>
                          </li>
                        ))}
                      </ul>
                    </section>

                    <div className="yuri-tour-ready-cta yuri-tour-rise" style={{ '--d': '350ms' } as React.CSSProperties}>
                      <Button size="lg" className="yuri-tour-cta-primary yuri-tour-cta-lg" aria-busy={finishing} onClick={() => startChat()}>
                        <Icon name="chat-new" className="size-4" />
                        {t('tour.readyStartChat')}
                      </Button>
                    </div>
                    {finishError && <p role="alert" className="yuri-tour-feedback yuri-tour-error-banner">{finishError}</p>}

                    {/* Post-onboarding History Import handoff card */}
                    <section
                      data-tour-import-handoff
                      className="yuri-tour-import-handoff yuri-tour-rise"
                      style={{ '--d': '420ms' } as React.CSSProperties}
                    >
                      <div className="yuri-tour-import-handoff-left">
                        <span className="yuri-tour-brand-ico is-subtle">
                          <Icon name="history" className="size-4" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <h3>{t('tour.readyImportTitle')}</h3>
                          <p>{t('tour.readyImportDesc')}</p>
                        </div>
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="yuri-tour-handoff-btn"
                        onClick={handleOpenImport}
                      >
                        {t('tour.readyImportAction')}
                        <Icon name="arrow-right-s" className="size-4" />
                      </Button>
                    </section>
                  </div>
                )}
              </>
            )}

            {error && (
              <p
                role="alert"
                className="yuri-tour-feedback yuri-tour-error-banner"
              >
                {error}
              </p>
            )}
          </fieldset>
        </div>

        {/* Footer */}
        {(step > 0 || page !== 'tour') && (
          <footer className="yuri-tour-footer relative z-10">
            <div className="yuri-tour-footer-left">
              {page !== 'tour' || inlineProvider ? (
                <Button variant="ghost" size="sm" className="yuri-tour-ghost-link" disabled={busy} onClick={back}>
                  <Icon name="arrow-left-s" className="size-4" />
                  {t('onboarding.common.actions.back')}
                </Button>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  className="yuri-tour-ghost-link"
                  disabled={busy || finishing}
                  onClick={() => move(!showConnectionStep && step === 4 ? 2 : (step - 1) as SetupTourStep)}
                >
                  <Icon name="arrow-left-s" className="size-4" />
                  {t('onboarding.common.actions.back')}
                </Button>
              )}
              {step === 1 && page === 'tour' && !awake && (
                <span className="yuri-tour-trust">
                  <Icon name="shield-check" className="size-3.5 shrink-0" />
                  <span>{t('tour.credentialsLocalNote')}</span>
                </span>
              )}
              {step === 2 && page === 'tour' && (
                <span className="yuri-tour-trust">
                  <Icon name="check" className="size-3.5 shrink-0" />
                  <span>{t('tour.capabilitiesFooterNote')}</span>
                </span>
              )}
              {step === 3 && (
                <a
                  className="yuri-tour-ext-link"
                  href={RELAY_DOCS_URL}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t('tour.connectRelayDocs')} ↗
                </a>
              )}
            </div>

            <div className="yuri-tour-actions">
              {!firstRun && (
                <Button variant="ghost" size="sm" className="yuri-tour-ghost-link" disabled={busy || finishing} onClick={finish}>
                  {t('tour.later')}
                </Button>
              )}
              {firstRun && page === 'tour' && !inlineProvider && (step === 1 || step === 2) && (
                <Button variant="ghost" size="sm" className="yuri-tour-ghost-link" disabled={busy} onClick={() => move(step === 1 ? 2 : 3)}>
                  {t('tour.connectSkip')}
                </Button>
              )}

              {page === 'voice' ? (
                <Button
                  size="sm"
                  type="submit"
                  form="yuri-tour-voice"
                  className="yuri-tour-cta-primary"
                  disabled={busy || !speech.data}
                  aria-busy={busy}
                >
                  {busy && <Icon name="loader-4" className="size-3 animate-spin" />}
                  {t('settings.common.actions.saveChanges')}
                </Button>
              ) : isVoiceSubPage ? null : step === 3 ? (
                <>
                  {!pairedDevice && (
                    <Button variant="ghost" size="sm" className="yuri-tour-ghost-link" disabled={busy} onClick={() => move(4)}>
                      {t('tour.connectSkip')}
                    </Button>
                  )}
                  {pairedDevice ? (
                    <Button size="sm" className="yuri-tour-cta-primary" disabled={busy} onClick={() => move(4)}>
                      {t('tour.nextStep')}
                      <Icon name="arrow-right" className="size-4" />
                    </Button>
                  ) : page !== 'pair' ? (
                    <Button size="sm" className="yuri-tour-cta-primary" disabled={busy} onClick={handleOpenPairing}>
                      {t('tour.connectPairButton')}
                    </Button>
                  ) : null}
                </>
              ) : step === 4 || (step === 1 && (awake || ((inlineProvider || page === 'providers') && !providerToVerify))) ? null : (
                <Button
                  size="sm"
                  className="yuri-tour-cta-primary"
                  disabled={busy}
                  aria-busy={busy}
                  onClick={() => void proceed()}
                >
                  {busy && <Icon name="loader-4" className="size-3 animate-spin" />}
                  {t(step === 1 && providerToVerify && error ? 'chat.questionDelegate.retry'
                    : step === 1 && providerMode === 'other' ? 'tour.nextStep' : 'tour.continue')}
                </Button>
              )}
            </div>
          </footer>
        )}
    </>
  );

  if (windowDirectory !== undefined) {
    return (
      <main
        className="yuri-setup-tour yuri-tour-native yuri-settings-workspace"
        data-step={step}
        data-page={page}
        data-awake={awake ? '1' : undefined}
      >
        {content}
      </main>
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) {
          if (page !== 'tour' || inlineProvider) back();
          else finish();
        }
      }}
    >
      <DialogContent
        className="yuri-setup-tour yuri-settings-workspace relative flex flex-col"
        containerClassName="items-center p-2 sm:p-4"
        data-step={step}
        data-page={page}
        data-awake={awake ? '1' : undefined}
        showCloseButton={false}
        aria-describedby={undefined}
      >
        <DialogTitle className="sr-only">{t('tour.welcomeTitle')}</DialogTitle>
        {content}
      </DialogContent>
    </Dialog>
  );
}
