import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, test, vi } from 'vitest';
import type { RuntimeAPIs } from '@/lib/api/types';
import { useSetupTourStore, type SetupTourStep } from '@/stores/useSetupTourStore';
import SetupTourWindow from './SetupTourWindow';

const bridge = vi.hoisted(() => ({
  surface: 'guide',
  context: vi.fn().mockResolvedValue({ directory: null, runtimeKey: 'local' }),
  ready: vi.fn(async () => ({ splash: document.getElementById('initial-loading') })),
  finish: vi.fn().mockResolvedValue(undefined),
}));

const openCodeMocks = vi.hoisted(() => ({
  checkOpenCodeAvailability: vi.fn().mockResolvedValue(false),
}));

vi.mock('@/lib/desktop', () => ({ getDesktopSetupTourBridge: () => bridge }));
vi.mock('@/lib/runtime-switch', () => ({ getRuntimeKey: () => 'local', subscribeRuntimeEndpointChanged: () => () => {} }));
vi.mock('@/lib/opencode/client', () => ({ opencodeClient: { setDirectory: vi.fn() } }));
vi.mock('@/contexts/RuntimeAPIProvider', () => ({ RuntimeAPIProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/components/ui/tooltip', () => ({ TooltipProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/components/auth/SessionAuthGate', () => ({ SessionAuthGate: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/components/update/OpenCodeUpgradeScreen', () => ({ OpenCodeUpgradeScreen: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('./TourStageCanvas', () => ({
  TourStageCanvas: () => null,
}));
vi.mock('./openCodeAvailability', () => ({
  checkOpenCodeAvailability: () => openCodeMocks.checkOpenCodeAvailability(),
}));
vi.mock('./ChooserScreen', () => ({
  ChooserScreen: ({
    onCliAvailable,
    onStartupConnect,
  }: {
    onCliAvailable: () => void;
    onStartupConnect?: (host: { url: string; label: string }) => Promise<void>;
  }) => (
    <div>
      <button type="button" data-test-cli-ready onClick={onCliAvailable}>OpenCode ready</button>
      <button
        type="button"
        data-test-remote
        onClick={() => void onStartupConnect?.({ url: 'https://remote.example', label: 'Remote' })}
      >
        Connect remote
      </button>
    </div>
  ),
}));
vi.mock('./SetupTourDialog', () => ({
  SetupTourDialog: ({
    runtime,
    onBeforeLeaveWelcome,
  }: {
    runtime: string;
    onBeforeLeaveWelcome?: (targetStep: SetupTourStep) => Promise<boolean> | boolean;
  }) => {
    const step = useSetupTourStore((state) => state.progress[runtime]?.step ?? 0);
    return (
      <main data-test-step={step}>
        <span>{`Guide step ${step}`}</span>
        {step === 0 && (
          <button
            type="button"
            data-test-start
            onClick={() => {
              void (async () => {
                const allowed = onBeforeLeaveWelcome ? await onBeforeLeaveWelcome(1) : true;
                if (allowed) useSetupTourStore.getState().move(runtime, 1);
              })();
            }}
          >
            Start setup
          </button>
        )}
      </main>
    );
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  openCodeMocks.checkOpenCodeAvailability.mockResolvedValue(false);
  useSetupTourStore.setState({ progress: {}, openedRuntime: null });
});

test('removes the desktop startup overlay before showing the standalone guide', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const splash = document.createElement('div');
  splash.id = 'initial-loading';
  const container = document.createElement('div');
  document.body.append(splash, container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<SetupTourWindow apis={{} as RuntimeAPIs} />); });
    expect(container.querySelector('main')).not.toBeNull();
    expect(bridge.ready).toHaveBeenCalledOnce();
    await expect(bridge.ready.mock.results[0]?.value).resolves.toEqual({ splash: null });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    splash.remove();
    vi.unstubAllGlobals();
  }
});

test('first launch opens on animated Welcome first, then enters OpenCode setup if unavailable, then celebrates and advances to Act 1', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  bridge.context.mockResolvedValueOnce({ directory: null, runtimeKey: 'local', firstRun: true });
  openCodeMocks.checkOpenCodeAvailability.mockResolvedValue(false);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<SetupTourWindow apis={{} as RuntimeAPIs} />); });
    expect(container.querySelector('[data-tour-opencode-setup]')).toBeNull();
    expect(container.querySelector('[data-test-step="0"]')).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-test-start]')?.click();
    });
    expect(container.querySelector('[data-tour-opencode-setup]')).not.toBeNull();
    expect(useSetupTourStore.getState().progress.local?.step ?? 0).toBe(0);
    const navButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('nav button'));
    expect(navButtons).toHaveLength(6);
    expect(navButtons[1]?.textContent).toContain('02');
    expect(navButtons[1]?.textContent).toContain('OpenCode');
    expect(navButtons[1]?.getAttribute('aria-current')).toBe('step');
    expect(navButtons[0]?.disabled).toBe(false);
    expect(navButtons[2]?.disabled).toBe(true);
    expect(navButtons[5]?.disabled).toBe(true);

    // Clicking step 01 in the top bar returns to Welcome cleanly
    await act(async () => {
      navButtons[0]?.click();
    });
    expect(container.querySelector('[data-tour-opencode-setup]')).toBeNull();
    expect(container.querySelector('[data-test-step="0"]')).not.toBeNull();

    // Starting again re-enters OpenCode setup, then CLI ready shows celebration and auto-advances to Act 1
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-test-start]')?.click();
    });
    expect(container.querySelector('[data-tour-opencode-setup]')).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-test-cli-ready]')?.click();
    });
    expect(container.querySelector('[data-tour-opencode-ready="true"]')).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1200);
    });
    expect(container.querySelector('[data-tour-opencode-setup]')).toBeNull();
    expect(container.querySelector('[data-test-step="1"]')).not.toBeNull();
    expect(bridge.finish).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

test('first launch shows OpenCode ready celebration and auto-advances from Welcome to Act 1 when OpenCode is already ready', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  bridge.context.mockResolvedValueOnce({ directory: null, runtimeKey: 'local', firstRun: true });
  openCodeMocks.checkOpenCodeAvailability.mockResolvedValue(true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<SetupTourWindow apis={{} as RuntimeAPIs} />); });
    expect(container.querySelector('[data-test-step="0"]')).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-test-start]')?.click();
    });
    expect(container.querySelector('[data-tour-opencode-ready="true"]')).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1200);
    });
    expect(container.querySelector('[data-tour-opencode-setup]')).toBeNull();
    expect(container.querySelector('[data-test-step="1"]')).not.toBeNull();
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

test('resuming an unfinished first launch at a saved step gates on OpenCode setup when unavailable, then resumes the saved step', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  useSetupTourStore.getState().move('local', 2);
  bridge.context.mockResolvedValueOnce({ directory: null, runtimeKey: 'local', firstRun: true });
  openCodeMocks.checkOpenCodeAvailability.mockResolvedValue(false);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<SetupTourWindow apis={{} as RuntimeAPIs} />); });
    expect(container.querySelector('[data-tour-opencode-setup]')).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-test-cli-ready]')?.click();
    });
    expect(container.querySelector('[data-tour-opencode-ready="true"]')).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1200);
    });
    expect(container.querySelector('[data-tour-opencode-setup]')).toBeNull();
    expect(container.querySelector('[data-test-step="2"]')).not.toBeNull();
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

test('remote connection from OpenCode setup hands off through bridge.finish', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  bridge.context.mockResolvedValueOnce({ directory: null, runtimeKey: 'local', firstRun: true });
  openCodeMocks.checkOpenCodeAvailability.mockResolvedValue(false);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<SetupTourWindow apis={{} as RuntimeAPIs} />); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-test-start]')?.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-test-remote]')?.click();
    });
    expect(bridge.finish).toHaveBeenCalledWith({
      kind: 'remote',
      url: 'https://remote.example',
      label: 'Remote',
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
