import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { dict as en } from '@/lib/i18n/messages/en';
import { speechDefaults } from '@/lib/voice/speechSettings';
import { useSetupTourStore } from '@/stores/useSetupTourStore';
import { SetupTourDialog } from './SetupTourDialog';
import type { useSpeechSettingsForm } from '@/components/sections/yuri/useSpeechSettingsForm';
import type { OnboardingDesktopToolsResponse } from '@/queries/onboardingToolsQueries';

const fixture = vi.hoisted(() => ({
  runtime: 'tour-host',
  generation: 1,
  client: null as QueryClient | null,
  listPlugins: vi.fn(),
  registry: vi.fn(),
  savePlugins: vi.fn(),
  catalog: vi.fn(),
  loadProviders: vi.fn(),
  save: vi.fn(),
  close: vi.fn(),
  desktopTools: vi.fn<() => Promise<OnboardingDesktopToolsResponse>>(),
  setActiveMainTab: vi.fn(),
  setSessionSwitcherOpen: vi.fn(),
  openNewSessionDraft: vi.fn(),
  openHistoryImport: vi.fn(),
  stageFx: {
    gather: vi.fn(),
    burst: vi.fn(),
    confetti: vi.fn(),
  },
}));

vi.mock('@/lib/runtime-switch', () => ({
  getRuntimeKey: () => fixture.runtime,
  getRuntimeGeneration: () => fixture.generation,
  getRuntimeTransportIdentity: () => fixture.runtime,
  getRuntimeApiBaseUrl: () => '',
  isRuntimeInstanceChange: () => false,
  subscribeRuntimeEndpointChanged: () => () => {},
}));
vi.mock('@/lib/desktop', () => ({
  isDesktopShell: () => false,
  isDesktopLocalOriginActive: () => false,
}));
vi.mock('@/lib/queryRuntime', () => ({
  queryClient: {
    fetchQuery: (options: Parameters<QueryClient['fetchQuery']>[0]) =>
      fixture.client!.fetchQuery(options),
  },
}));
vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({
    t: (key: keyof typeof en, params?: Record<string, string>) => {
      let text: string = en[key] ?? key;
      for (const [name, value] of Object.entries(params ?? {})) {
        text = text.replaceAll(`{${name}}`, value);
      }
      return text;
    },
  }),
}));
vi.mock('@/stores/useConfigStore', () => ({
  useConfigStore: {
    getState: () => ({
      providers: [],
      loadProviders: (...args: unknown[]) => fixture.loadProviders(...args),
      setSelectedProvider: vi.fn(),
    }),
  },
}));
vi.mock('@/stores/useUIStore', () => ({
  useUIStore: {
    getState: () => ({
      setActiveMainTab: (...args: unknown[]) => fixture.setActiveMainTab(...args),
      setSessionSwitcherOpen: (...args: unknown[]) => fixture.setSessionSwitcherOpen(...args),
    }),
  },
}));
vi.mock('@/mobile/useMobileNavigationStore', () => ({
  openNewSessionDraftForActiveLayout: (...args: unknown[]) => fixture.openNewSessionDraft(...args),
}));
vi.mock('@/components/chat/newChatHistoryImport', () => ({
  openNewChatHistoryImport: () => fixture.openHistoryImport(),
}));
vi.mock('@/stores/useDirectoryStore', () => ({
  useDirectoryStore: (select: (state: { currentDirectory: string }) => unknown) => select({ currentDirectory: '/workspace' }),
}));
vi.mock('@/queries/pluginQueries', async () => {
  const { useQuery } = await import('@tanstack/react-query');
  return {
    usePluginsQuery: () => useQuery({ queryKey: ['plugins'], queryFn: () => fixture.listPlugins() }),
    pluginRegistryQueryOptions: () => ({ queryKey: ['metadata'], queryFn: () => fixture.registry() }),
  };
});
vi.mock('@/queries/configCatalogQueries', () => ({
  providerCatalogQueryOptions: () => ({
    queryKey: ['catalog'],
    queryFn: () => fixture.catalog(),
  }),
}));
vi.mock('@/queries/onboardingToolsQueries', async () => {
  const { useQuery } = await import('@tanstack/react-query');
  return {
    useOnboardingDesktopToolsQuery: (enabled = true) =>
      useQuery({
        queryKey: ['yuri', 'onboarding', 'desktop-tools', fixture.runtime],
        queryFn: () => fixture.desktopTools(),
        enabled,
      }),
  };
});
vi.mock('@/queries/speechSettingsQueries', async () => {
  const { speechDefaults } = await import('@/lib/voice/speechSettings');
  return {
    speechSettingsQueryOptions: () => ({
      queryKey: ['speech', fixture.runtime],
      queryFn: async () => ({ ...speechDefaults }),
    }),
    saveSpeechSettings: (...args: unknown[]) => fixture.save(...args),
  };
});
vi.mock('@/components/sections/providers/ProvidersPage', () => ({
  ProvidersPage: ({ initialConnectionId, inlineConnection, onConnected }: { initialConnectionId?: string; inlineConnection?: string; onConnected: (id: string) => void }) => (
    <div data-providers-page={initialConnectionId ?? 'custom'} data-auth-mode={inlineConnection}>
      <button onClick={() => onConnected(initialConnectionId ?? 'custom')}>Confirm provider connection</button>
    </div>
  ),
}));
vi.mock('@/components/sections/yuri/VolcengineSpeechSettings', () => ({
  VolcengineSpeechSettings: ({
    mode,
    form,
    showCredentials = true,
  }: {
    mode: string;
    form: ReturnType<typeof useSpeechSettingsForm>;
    showCredentials?: boolean;
  }) => (
    <div data-speech-mode={mode}>
      {showCredentials && (
        <input
          aria-label="Speech API key"
          value={form.draft.apiKey ?? ''}
          onChange={(event) => form.edit({ apiKey: event.target.value })}
        />
      )}
    </div>
  ),
}));
vi.mock('@/components/sections/yuri/VoiceSettings', () => ({
  VoiceSettings: ({ section }: { section: 'asr' | 'tts' }) => (
    <div data-voice-section={section}>Voice settings {section}</div>
  ),
}));
vi.mock('./tourPlugins', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tourPlugins')>()),
  saveRecommendedPlugins: (...args: unknown[]) => fixture.savePlugins(...args),
}));
vi.mock('./TourPluginGlyph', () => ({
  TourPluginGlyph: ({ id }: { id: string }) => <span data-plugin-glyph={id} />,
}));
vi.mock('./TourStageCanvas', () => ({
  TourStageCanvas: React.forwardRef((_props: { className?: string }, ref) => {
    React.useImperativeHandle(ref, () => fixture.stageFx, []);
    return <canvas data-tour-stage-canvas />;
  }),
}));
vi.mock('./TourEmblem', () => ({
  TourEmblem: ({
    orbit,
    pulse,
    zoomIn,
  }: {
    size?: number;
    orbit?: boolean;
    pulse?: boolean;
    zoomIn?: boolean;
  }) => (
    <div
      data-tour-emblem
      data-orbit={String(Boolean(orbit))}
      data-pulse={String(Boolean(pulse))}
      data-zoom-in={String(Boolean(zoomIn))}
    />
  ),
}));
vi.mock('./TourCapabilitiesTheater', () => ({
  TourCapabilitiesTheater: ({ paused }: { paused?: boolean }) => (
    <div data-tour-theater data-paused={String(Boolean(paused))} />
  ),
}));
vi.mock('./TourConnectView', () => ({
  TourConnectView: ({
    pairingOpen,
    onOpenPairing,
    onPairedChange,
    pairedDevice,
  }: {
    pairingOpen: boolean;
    onOpenPairing: () => void;
    onPairedChange: (deviceName: string | null) => void;
    pairedDevice: string | null;
  }) => (
    <div
      data-tour-connect-view
      data-pairing-open={String(pairingOpen)}
      data-paired-device={pairedDevice ?? ''}
    >
      <button type="button" onClick={onOpenPairing}>
        Trigger pairing
      </button>
      <button type="button" onClick={() => onPairedChange('iPhone 16')}>
        Simulate pair success
      </button>
    </div>
  ),
}));

let root: Root;
let container: HTMLDivElement;

const tick = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10);
  });
};

const click = async (text: string) => {
  const button = [...document.querySelectorAll('button')].find(
    (node) => node.textContent?.trim() === text,
  );
  expect(button, text).toBeDefined();
  await act(async () => button!.click());
  await tick();
};

const render = async (
  showConnectionStep = true,
  extraProps: Partial<React.ComponentProps<typeof SetupTourDialog>> = {},
) => {
  await act(async () => {
    root.render(
      <QueryClientProvider client={fixture.client!}>
        <SetupTourDialog
          runtime={fixture.runtime}
          onClose={fixture.close}
          showConnectionStep={showConnectionStep}
          {...extraProps}
        />
      </QueryClientProvider>,
    );
  });
  await tick();
};

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  fixture.generation = 1;
  fixture.close.mockReset();
  fixture.listPlugins.mockReset().mockResolvedValue({ entries: [], files: [] });
  fixture.registry.mockReset().mockResolvedValue({});
  fixture.savePlugins.mockReset().mockResolvedValue(true);
  fixture.catalog.mockReset().mockResolvedValue({
    providers: [{ id: 'gateway', models: { model: { id: 'model' } } }],
    partial: false,
  });
  fixture.loadProviders.mockReset().mockResolvedValue(undefined);
  fixture.save.mockReset().mockResolvedValue({ ...speechDefaults, configured: true });
  fixture.desktopTools.mockReset().mockResolvedValue({
    tools: { 'ego-lite': 'installed', cue: 'missing' },
  });
  fixture.setActiveMainTab.mockReset();
  fixture.setSessionSwitcherOpen.mockReset();
  fixture.openNewSessionDraft.mockReset();
  fixture.openHistoryImport.mockReset();
  fixture.stageFx.gather.mockReset();
  fixture.stageFx.burst.mockReset();
  fixture.stageFx.confetti.mockReset();

  fixture.client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  useSetupTourStore.setState({
    progress: { [fixture.runtime]: { step: 0, dismissed: false } },
    openedRuntime: fixture.runtime,
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  fixture.client!.clear();
  container.remove();
  vi.useRealTimers();
});

test('Act 0 Welcome advances to Models on Start setup and closes cleanly on Skip guide', async () => {
  await render();
  expect(document.body.textContent).toContain(en['tour.welcomeSubtitle']);
  expect(document.querySelector('[data-tour-emblem]')).not.toBeNull();
  expect(fixture.stageFx.gather).toHaveBeenCalledOnce();
  expect(fixture.savePlugins).not.toHaveBeenCalled();
  expect(fixture.desktopTools).not.toHaveBeenCalled();

  await click(en['tour.startSetup']);
  expect(fixture.stageFx.gather).toHaveBeenCalledOnce();
  expect(useSetupTourStore.getState().progress[fixture.runtime].step).toBe(1);

  await act(async () => {
    useSetupTourStore.getState().move(fixture.runtime, 0);
  });
  await tick();
  await click(en['tour.skipGuide']);
  expect(fixture.close).toHaveBeenCalledOnce();
  expect(fixture.savePlugins).not.toHaveBeenCalled();
});

test('Act 1 Magpie is pre-selected, applied only once in Models, and advances without catalog/inventory waits', async () => {
  fixture.catalog.mockResolvedValue({ providers: [], partial: true });
  useSetupTourStore.getState().move(fixture.runtime, 1);
  await render();

  expect(document.body.textContent).toContain(en['tour.magpieShortDesc']);
  expect(document.querySelector('button[aria-label="Magpie"]')?.getAttribute('aria-pressed')).toBe('true');
  expect(document.body.textContent).not.toContain('opencode-magpie-plugin');
  expect(document.querySelector('a[href="https://usemagpie.ai/docs/start"]')).not.toBeNull();

  // Whole-card toggle off and back on without writing
  const toggle = document.querySelector<HTMLButtonElement>('button[aria-label="Magpie"]')!;
  expect(toggle.getAttribute('aria-pressed')).toBe('true');
  await act(async () => toggle.click());
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
  await act(async () => toggle.click());
  expect(toggle.getAttribute('aria-pressed')).toBe('true');
  expect(fixture.savePlugins).not.toHaveBeenCalled();

  await click(en['tour.continue']);
  expect(fixture.savePlugins.mock.calls[0][0]).toEqual(['opencode-magpie-plugin']);
  expect(fixture.catalog).not.toHaveBeenCalled();
  expect(fixture.stageFx.burst).toHaveBeenCalledOnce();
  expect(useSetupTourStore.getState().progress[fixture.runtime].step).toBe(2);
  expect(document.querySelector('[aria-label="Magpie"]')).toBeNull();
});

test('Act 1 direct providers show console link, enforce authoritative model check, and celebrate Awake on success', async () => {
  fixture.catalog
    .mockResolvedValueOnce({ providers: [{ id: 'anthropic', models: { claude: { id: 'claude' } } }], partial: false })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({
      providers: [{ id: 'openai', models: { 'gpt-5': { id: 'gpt-5' } } }],
      partial: false,
    });

  useSetupTourStore.getState().move(fixture.runtime, 1);
  await render();

  await click(en['tour.codexCta']);
  expect(document.querySelector('[data-providers-page="openai"]')?.getAttribute('data-auth-mode')).toBe('oauth');
  expect(document.querySelector('a[href="https://openai.com/codex/"]')).not.toBeNull();

  // A different provider's models cannot confirm this connection.
  await click('Confirm provider connection');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(en['tour.noModels']);
  expect(useSetupTourStore.getState().progress[fixture.runtime].step).toBe(1);

  // Network error preserves step and surfaces tour.operationFailed
  await click(en['chat.questionDelegate.retry']);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    en['tour.operationFailed'],
  );
  expect(useSetupTourStore.getState().progress[fixture.runtime].step).toBe(1);

  // Verified models trigger Awake moment with orbit+pulse+zoomIn emblem and burst
  await click(en['chat.questionDelegate.retry']);
  expect(fixture.loadProviders).toHaveBeenCalledOnce();
  expect(fixture.stageFx.burst).toHaveBeenCalledOnce();
  expect(document.querySelector('[data-tour-awake]')).not.toBeNull();
  expect(document.body.textContent).toContain(en['tour.awakeTitle']);
  const awakeEmblem = document.querySelector('[data-tour-awake] [data-tour-emblem]');
  expect(awakeEmblem?.getAttribute('data-orbit')).toBe('true');
  expect(awakeEmblem?.getAttribute('data-pulse')).toBe('true');
  expect(awakeEmblem?.getAttribute('data-zoom-in')).toBe('true');

  await click(en['tour.nextStep']);
  expect(useSetupTourStore.getState().progress[fixture.runtime].step).toBe(2);
  await act(async () => useSetupTourStore.getState().move(fixture.runtime, 4));
  await tick();
  expect(document.querySelector('[data-tour-summary]')?.textContent).toContain(en['tour.models']);
  expect(document.querySelector('[data-tour-summary]')?.textContent).not.toContain('Magpie');
});

test('Act 2 plugins save atomically without inventory/registry fetch, preserve selection on failure, and support partial/empty selection', async () => {
  fixture.listPlugins.mockRejectedValue(new Error('offline'));
  fixture.registry.mockRejectedValue(new Error('offline'));
  fixture.savePlugins.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

  useSetupTourStore.getState().move(fixture.runtime, 2);
  await render();

  expect(document.querySelector('[data-plugin-glyph="eficy"]')).not.toBeNull();
  expect(document.querySelector('[data-plugin-glyph="profile"]')).not.toBeNull();
  expect(
    document.querySelector('a[href="https://www.npmjs.com/package/@eficy/opencode2-plugin"]'),
  ).not.toBeNull();
  expect(
    document.querySelector('a[href="https://www.npmjs.com/package/@yee94/opencode-profile"]'),
  ).not.toBeNull();

  // First save fails: stays on step 2 with selection preserved
  await click(en['tour.continue']);
  expect(useSetupTourStore.getState().progress[fixture.runtime].step).toBe(2);
  expect(document.querySelector('[aria-label="Eficy"]')?.getAttribute('aria-pressed')).toBe('true');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Could not save');

  // Retry succeeds and advances to step 3
  await click(en['tour.continue']);
  expect(fixture.savePlugins.mock.calls[1][0]).toEqual([
    '@eficy/opencode2-plugin',
    '@yee94/opencode-profile',
  ]);
  expect(useSetupTourStore.getState().progress[fixture.runtime].step).toBe(3);
  expect(fixture.listPlugins).not.toHaveBeenCalled();
  expect(fixture.registry).not.toHaveBeenCalled();

  // Empty selection advances without writing
  fixture.savePlugins.mockClear();
  await act(async () => {
    useSetupTourStore.getState().move(fixture.runtime, 2);
  });
  await tick();
  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Eficy"]')!.click();
    document.querySelector<HTMLButtonElement>('button[aria-label="yee-profile"]')!.click();
  });
  await click(en['tour.continue']);
  expect(fixture.savePlugins).not.toHaveBeenCalled();
  expect(useSetupTourStore.getState().progress[fixture.runtime].step).toBe(3);
});

test('Act 2 desktop tools reflect installed, missing, unknown, and query errors honestly without faking missing', async () => {
  useSetupTourStore.getState().move(fixture.runtime, 2);
  await render();

  const egoCard = document.querySelector('[data-tour-tool="ego-lite"]');
  const cueCard = document.querySelector('[data-tour-tool="cue"]');
  expect(egoCard?.getAttribute('data-tour-tool-status')).toBe('installed');
  expect(egoCard?.textContent).toContain(en['tour.toolInstalled']);
  expect(egoCard?.querySelector('a[href="https://lite.ego.app/"]')).not.toBeNull();

  expect(cueCard?.getAttribute('data-tour-tool-status')).toBe('missing');
  expect(cueCard?.textContent).toContain(en['tour.toolInstallGuide']);
  expect(cueCard?.querySelector('a[href="https://usecue.dev/"]')).not.toBeNull();

  // Re-check triggers refetch; query error must report unknown, NEVER missing
  fixture.desktopTools.mockRejectedValueOnce(new Error('probe failed'));
  await click(en['tour.toolRedetect']);
  expect(fixture.desktopTools).toHaveBeenCalledTimes(2);
  expect(
    document.querySelector('[data-tour-tool="ego-lite"]')?.getAttribute('data-tour-tool-status'),
  ).toBe('unknown');
  expect(
    document.querySelector('[data-tour-tool="cue"]')?.getAttribute('data-tour-tool-status'),
  ).toBe('unknown');
  expect(document.querySelector('[data-tour-tool="cue"]')?.textContent).toContain(
    en['tour.toolUnknown'],
  );
  expect(document.querySelector('[data-tour-tool="cue"]')?.textContent).not.toContain(
    en['tour.toolInstallGuide'],
  );
});

test('Act 2 Voice card opens embedded Doubao/ASR/TTS editor, preserves draft on failed save, and returns with configured badge', async () => {
  fixture.save
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...speechDefaults, configured: true });

  useSetupTourStore.getState().move(fixture.runtime, 2);
  await render();

  const voiceCard = document.querySelector('[data-tour-voice-card]');
  expect(voiceCard).not.toBeNull();
  expect(
    voiceCard?.querySelector('a[href="https://console.volcengine.com/speech/new"]'),
  ).not.toBeNull();

  await click(en['tour.voiceCardCta']);
  expect(document.querySelectorAll('[data-speech-mode]')).toHaveLength(2);

  // Can switch to ASR/TTS tabs and back to Doubao
  await click(en['settings.voice.page.section.speechRecognition']);
  expect(document.querySelector('[data-voice-section="asr"]')).not.toBeNull();
  await click(en['tour.readAloudTitle']);
  expect(document.querySelector('[data-voice-section="tts"]')).not.toBeNull();
  await click(en['settings.voice.volcengine.name']);

  const input = document.querySelector('input[aria-label="Speech API key"]') as HTMLInputElement;
  expect(input).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      input,
      'test-only-key',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });

  const form = document.getElementById('yuri-tour-voice')!;
  await act(async () =>
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );
  await tick();
  // Failed save keeps form open and preserves draft
  expect(document.getElementById('yuri-tour-voice')).not.toBeNull();
  expect(input.value).toBe('test-only-key');

  // Retry succeeds and returns to Act 2 with configured badge
  await act(async () =>
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );
  await tick();
  expect(fixture.save.mock.calls[1][0]).toMatchObject({
    apiKey: 'test-only-key',
    voiceProvider: 'volcengine',
    sttProvider: 'volcengine',
    dictationEnabled: true,
    showMessageTTSButtons: true,
  });
  expect(document.querySelector('[data-tour-voice-card]')?.textContent).toContain(en['tour.saved']);
});

test('Act 3 closes the pairing view after confirmation and continues to Ready', async () => {
  useSetupTourStore.getState().move(fixture.runtime, 3);
  await render();

  expect(
    document.querySelector('a[href="https://github.com/yee94/yuri/tree/main/packages/relay-server"]'),
  ).not.toBeNull();
  expect(
    document.querySelector('[data-tour-connect-view]')?.getAttribute('data-pairing-open'),
  ).toBe('false');

  await click(en['tour.connectPairButton']);
  expect(
    document.querySelector('[data-tour-connect-view]')?.getAttribute('data-pairing-open'),
  ).toBe('true');

  await click('Simulate pair success');
  expect(
    document.querySelector('[data-tour-connect-view]')?.getAttribute('data-paired-device'),
  ).toBe('iPhone 16');
  expect(document.querySelector('[data-tour-connect-view]')?.getAttribute('data-pairing-open')).toBe('false');
  expect(fixture.stageFx.burst).toHaveBeenCalledOnce();

  await click(en['tour.nextStep']);
  expect(useSetupTourStore.getState().progress[fixture.runtime].step).toBe(4);
});

test('the mobile tour skips Connect Anywhere and goes back from Ready to Plugins', async () => {
  useSetupTourStore.getState().move(fixture.runtime, 3);
  await render(false);

  expect(document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('4');
  expect(document.querySelector('[data-tour-connect-view]')).toBeNull();
  expect(document.querySelectorAll('nav button')).toHaveLength(4);

  await click(en['onboarding.common.actions.back']);
  expect(useSetupTourStore.getState().progress[fixture.runtime].step).toBe(2);
  await click(en['tour.continue']);
  expect(useSetupTourStore.getState().progress[fixture.runtime].step).toBe(4);
  expect(document.querySelector('[data-tour-connect-view]')).toBeNull();
});

test('Act 4 Ready fires confetti, shows honest summary, and starts clean new chat', async () => {
  useSetupTourStore.getState().move(fixture.runtime, 4);
  await render();

  expect(fixture.stageFx.confetti).toHaveBeenCalledOnce();
  expect(document.body.textContent).toContain(en['tour.readyHeading']);
  // Nothing was configured in this session yet -> no fake summary pills
  expect(document.querySelector('[data-tour-summary]')).toBeNull();

  // Start chatting dismisses tour and opens a clean new chat draft
  await click(en['tour.readyStartChat']);
  expect(fixture.close).toHaveBeenCalledOnce();
  expect(fixture.setActiveMainTab).toHaveBeenCalledWith('chat');
  expect(fixture.setSessionSwitcherOpen).toHaveBeenCalledWith(false);
  expect(fixture.openNewSessionDraft).toHaveBeenCalledWith({
    directoryOverride: '/workspace',
    initialPrompt: undefined,
  });
  expect(fixture.openHistoryImport).not.toHaveBeenCalled();
});

test('Act 4 starter suggestions close the tour and prefill an editable prompt in a new chat draft', async () => {
  useSetupTourStore.getState().move(fixture.runtime, 4);
  await render();

  const suggestions: ReadonlyArray<readonly [string, keyof typeof en]> = [
    ['project', 'tour.readyProjectPrompt'],
    ['tools', 'tour.readyToolsPrompt'],
    ['customize', 'tour.readyCustomizePrompt'],
    ['recruit', 'tour.readyRecruitPrompt'],
  ];

  expect(document.querySelectorAll('[data-tour-ready-suggestion]')).toHaveLength(suggestions.length);

  for (const [id, promptKey] of suggestions) {
    fixture.close.mockClear();
    fixture.setActiveMainTab.mockClear();
    fixture.setSessionSwitcherOpen.mockClear();
    fixture.openNewSessionDraft.mockClear();

    const card = document.querySelector<HTMLButtonElement>(`[data-tour-ready-suggestion="${id}"]`);
    expect(card, id).not.toBeNull();
    await act(async () => card!.click());
    await tick();

    expect(fixture.close).toHaveBeenCalledOnce();
    expect(fixture.setActiveMainTab).toHaveBeenCalledWith('chat');
    expect(fixture.setSessionSwitcherOpen).toHaveBeenCalledWith(false);
    expect(fixture.openNewSessionDraft).toHaveBeenCalledWith({
      directoryOverride: '/workspace',
      initialPrompt: en[promptKey],
    });
    expect(fixture.openHistoryImport).not.toHaveBeenCalled();
  }
});

test('Act 4 history import dismisses the tour and opens the importer on the new chat draft', async () => {
  useSetupTourStore.getState().move(fixture.runtime, 4);
  await render();

  await click(en['tour.readyImportAction']);
  expect(fixture.close).toHaveBeenCalledOnce();
  expect(fixture.openNewSessionDraft).toHaveBeenCalledOnce();
  expect(fixture.openHistoryImport).toHaveBeenCalledOnce();
  expect(fixture.openNewSessionDraft).toHaveBeenCalledBefore(fixture.openHistoryImport);
  expect(fixture.savePlugins).not.toHaveBeenCalled();
});

test('Set up later closes immediately from any step without writing and late completions after runtime switch cannot advance', async () => {
  useSetupTourStore.getState().move(fixture.runtime, 2);
  await render();
  await click(en['tour.later']);
  expect(fixture.close).toHaveBeenCalledOnce();
  expect(useSetupTourStore.getState().progress[fixture.runtime].step).toBe(2);
  expect(fixture.savePlugins).not.toHaveBeenCalled();

  // Runtime switch guard during in-flight Magpie save
  fixture.close.mockClear();
  let release!: (value: boolean) => void;
  fixture.savePlugins.mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        release = resolve;
      }),
  );
  await act(async () => {
    useSetupTourStore.getState().move(fixture.runtime, 1);
  });
  await tick();
  await click(en['tour.continue']);
  fixture.generation++;
  await act(async () => release(true));
  await tick();
  expect(useSetupTourStore.getState().progress[fixture.runtime].step).toBe(1);
  expect(fixture.catalog).not.toHaveBeenCalled();
});

test('end-to-end 5-act journey populates honest Ready summary pills for configured steps', async () => {
  await render();
  await click(en['tour.startSetup']);
  await click(en['tour.continue']); // Magpie saved -> step 2
  await click(en['tour.continue']); // Plugins saved -> step 3
  await click(en['tour.connectPairButton']);
  await click('Simulate pair success');
  await click(en['tour.nextStep']); // -> step 4 Ready

  expect(fixture.stageFx.confetti).toHaveBeenCalledOnce();
  const summary = document.querySelector('[data-tour-summary]')?.textContent ?? '';
  expect(summary).toContain('Magpie');
  expect(summary).toContain('Eficy');
  expect(summary).toContain('yee-profile');
  expect(summary).toContain(en['tour.summaryPaired']);
  expect(summary).not.toContain(en['tour.summaryVoice']);
});

test('onBeforeLeaveWelcome gates both Start setup and stage nav tabs until allowed', async () => {
  const gate = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await render(true, {
    firstRun: true,
    includeOpenCodeStep: true,
    openCodeReady: false,
    onBeforeLeaveWelcome: gate,
  });

  expect(useSetupTourStore.getState().progress[fixture.runtime]?.step ?? 0).toBe(0);
  expect(document.body.textContent).not.toContain(en['tour.skipGuide']);
  const navButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('nav button'));
  expect(navButtons).toHaveLength(6);
  expect(navButtons[1]?.textContent).toContain('02');
  expect(navButtons[1]?.textContent).toContain('OpenCode');
  expect(document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuemax')).toBe('6');

  await click(en['tour.startSetup']);
  expect(gate).toHaveBeenNthCalledWith(1, 1);
  expect(useSetupTourStore.getState().progress[fixture.runtime]?.step ?? 0).toBe(0);

  const pluginsTab = navButtons.find((node) =>
    node.textContent?.includes(en['tour.plugins']),
  );
  expect(pluginsTab).toBeDefined();
  await act(async () => pluginsTab!.click());
  await tick();
  expect(gate).toHaveBeenNthCalledWith(2, 2);
  expect(useSetupTourStore.getState().progress[fixture.runtime]?.step ?? 0).toBe(0);

  await click(en['tour.startSetup']);
  expect(gate).toHaveBeenNthCalledWith(3, 1);
  expect(useSetupTourStore.getState().progress[fixture.runtime]?.step).toBe(1);
});
