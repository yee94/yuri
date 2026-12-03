import React from 'react';
import { useEvent, useMediaQuery } from '@reactuses/core';
import { RuntimeAPIProvider } from '@/contexts/RuntimeAPIProvider';
import { TooltipProvider } from '@/components/ui/tooltip';
import { SessionAuthGate } from '@/components/auth/SessionAuthGate';
import { OpenCodeUpgradeScreen } from '@/components/update/OpenCodeUpgradeScreen';
import { YuriLogo } from '@/components/ui/YuriLogo';
import { getDesktopSetupTourBridge, type SetupTourRemoteHost } from '@/lib/desktop';
import { useI18n } from '@/lib/i18n';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { opencodeClient } from '@/lib/opencode/client';
import { useSetupTourStore, type SetupTourStep } from '@/stores/useSetupTourStore';
import type { RuntimeAPIs } from '@/lib/api/types';
import { ChooserScreen } from './ChooserScreen';
import { checkOpenCodeAvailability } from './openCodeAvailability';
import { SetupTourDialog } from './SetupTourDialog';
import { TourStageCanvas, type TourStageCanvasHandle } from './TourStageCanvas';
import { TourStageHeader } from './TourStageHeader';
import './setup-tour.css';

const OPENCODE_READY_CELEBRATION_MS = 1050;

function OpenCodeReadyCelebration() {
  const { t } = useI18n();
  const canvasRef = React.useRef<TourStageCanvasHandle | null>(null);
  const firedRef = React.useRef(false);

  const attachCanvas = useEvent((handle: TourStageCanvasHandle | null) => {
    canvasRef.current = handle;
    if (handle && !firedRef.current) {
      firedRef.current = true;
      handle.burst(0.5, 0.42, 46);
    }
  });

  return (
    <>
      <TourStageCanvas
        ref={attachCanvas}
        className="yuri-tour-stage-canvas pointer-events-none absolute inset-0"
      />
      <div className="yuri-setup-ready-stage" data-tour-opencode-ready="true" role="status" aria-live="polite">
        <div className="yuri-setup-ready-emblem" aria-hidden="true">
          <span className="yuri-setup-ready-halo" />
          <span className="yuri-setup-ready-ripple" />
          <span className="yuri-setup-ready-ripple is-second" />
          <span className="yuri-setup-ready-core">
            <YuriLogo width={34} height={34} />
          </span>
          <span className="yuri-setup-ready-badge">
            <svg viewBox="0 0 24 24" className="yuri-setup-ready-check" fill="none">
              <path
                d="M5 12.5 L9.8 17.2 L19 7.8"
                pathLength={100}
                stroke="currentColor"
                strokeWidth="2.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
        </div>
        <div className="yuri-setup-ready-copy">
          <h1 className="yuri-setup-title yuri-tour-rise" style={{ '--d': '120ms' } as React.CSSProperties}>
            {t('tour.openCodeReadyTitle')}
          </h1>
          <p className="yuri-setup-subtitle yuri-tour-rise" style={{ '--d': '220ms' } as React.CSSProperties}>
            {t('tour.openCodeReadySubtitle')}
          </p>
        </div>
        <div className="yuri-setup-ready-bar yuri-tour-rise" style={{ '--d': '260ms' } as React.CSSProperties} aria-hidden="true">
          <i />
        </div>
      </div>
    </>
  );
}

function SetupStageSilkRibbons() {
  const idBase = React.useId();
  const gradPrimary = `${idBase}-setup-rib-1`;
  const gradSecondary = `${idBase}-setup-rib-2`;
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

export default function SetupTourWindow({ apis }: { apis: RuntimeAPIs }) {
  const bridge = getDesktopSetupTourBridge();
  const { t } = useI18n();
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)', false);
  const [context, setContext] = React.useState<{ directory: string | null; runtimeKey: string; firstRun?: boolean } | null>(null);
  const [openCodeReady, setOpenCodeReady] = React.useState(false);
  const [openCodeStageDismissed, setOpenCodeStageDismissed] = React.useState(false);
  const [initialCheckDone, setInitialCheckDone] = React.useState(false);
  const [openCodeView, setOpenCodeView] = React.useState<'none' | 'setup' | 'celebrating'>('none');
  const [finishing, setFinishing] = React.useState(false);
  const [finishError, setFinishError] = React.useState(false);
  const runtimeKey = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeKey, getRuntimeKey);
  const savedStep = useSetupTourStore((state) => state.progress[runtimeKey]?.step ?? 0);
  const pendingStepRef = React.useRef<SetupTourStep>(1);
  const checkGenRef = React.useRef(0);
  const celebrateTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = React.useRef(true);

  const clearCelebrateTimer = useEvent(() => {
    if (celebrateTimerRef.current !== null) {
      clearTimeout(celebrateTimerRef.current);
      celebrateTimerRef.current = null;
    }
  });

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      checkGenRef.current += 1;
      clearCelebrateTimer();
    };
  }, [clearCelebrateTimer]);

  const finishOpenCodeCelebration = useEvent(() => {
    clearCelebrateTimer();
    if (!mountedRef.current) return;
    useSetupTourStore.getState().move(runtimeKey, pendingStepRef.current);
    setOpenCodeReady(true);
    setOpenCodeStageDismissed(true);
    setOpenCodeView('none');
    setInitialCheckDone(true);
  });

  const enterOpenCodeCelebration = useEvent(() => {
    clearCelebrateTimer();
    setOpenCodeReady(true);
    setInitialCheckDone(true);
    if (reducedMotion) {
      finishOpenCodeCelebration();
      return;
    }
    setOpenCodeView('celebrating');
    celebrateTimerRef.current = setTimeout(() => {
      celebrateTimerRef.current = null;
      finishOpenCodeCelebration();
    }, OPENCODE_READY_CELEBRATION_MS);
  });

  React.useEffect(() => {
    if (!context?.firstRun || context.runtimeKey !== runtimeKey || openCodeReady) return;
    const gen = ++checkGenRef.current;
    void checkOpenCodeAvailability()
      .catch(() => false)
      .then((available) => {
        if (!mountedRef.current || gen !== checkGenRef.current) return;
        const currentStep = useSetupTourStore.getState().progress[runtimeKey]?.step ?? 0;
        if (available) {
          setOpenCodeReady(true);
          if (currentStep > 0) {
            setOpenCodeStageDismissed(true);
            setOpenCodeView('none');
          }
        } else if (currentStep > 0) {
          pendingStepRef.current = currentStep;
          setOpenCodeView('setup');
        }
        setInitialCheckDone(true);
      });
  }, [context, runtimeKey, openCodeReady]);

  const handleBeforeLeaveWelcome = useEvent(async (targetStep: SetupTourStep): Promise<boolean> => {
    if (!context?.firstRun || openCodeStageDismissed) return true;
    pendingStepRef.current = targetStep;
    const gen = ++checkGenRef.current;
    const available = openCodeReady || await checkOpenCodeAvailability().catch(() => false);
    if (!mountedRef.current || gen !== checkGenRef.current) return false;
    setInitialCheckDone(true);
    if (available) {
      enterOpenCodeCelebration();
      return false;
    }
    setOpenCodeView('setup');
    return false;
  });

  const handleReturnToWelcome = useEvent((step: SetupTourStep) => {
    if (step !== 0) return;
    clearCelebrateTimer();
    useSetupTourStore.getState().move(runtimeKey, 0);
    setOpenCodeView('none');
  });

  const handleCliAvailable = useEvent(() => {
    checkGenRef.current += 1;
    enterOpenCodeCelebration();
  });
  const handleStartupConnect = useEvent(async (host: SetupTourRemoteHost) => {
    if (bridge?.surface === 'guide') await bridge.finish({ kind: 'remote', ...host });
  });
  const handleStartChat = useEvent(async (initialPrompt?: string, importHistory?: boolean) => {
    if (bridge?.surface !== 'guide' || finishing) return;
    setFinishError(false);
    setFinishing(true);
    try {
      await bridge.finish({ kind: 'chat', initialPrompt, importHistory });
    } catch {
      setFinishError(true);
    } finally {
      setFinishing(false);
    }
  });

  React.useEffect(() => {
    if (bridge?.surface !== 'guide') return;
    let active = true;
    void bridge.context().then((context) => {
      if (!active) return;
      opencodeClient.setDirectory(context.directory ?? undefined);
      setContext(context);
    }).catch(() => {});
    return () => { active = false; };
  }, [bridge]);

  React.useEffect(() => {
    if (bridge?.surface !== 'guide' || !context) return;
    if (context.runtimeKey !== runtimeKey) {
      void bridge.finish({ kind: 'unavailable' }).catch(() => {});
      return;
    }
    document.getElementById('initial-loading')?.remove();
    void bridge.ready().catch(() => {});
  }, [bridge, context, runtimeKey]);

  if (!context || context.runtimeKey !== runtimeKey || bridge?.surface !== 'guide') return null;
  const waitingResumeCheck = Boolean(context.firstRun && !openCodeStageDismissed && openCodeView === 'none' && savedStep > 0 && !initialCheckDone);
  const showingOpenCodeStage = Boolean(context.firstRun && openCodeView !== 'none');
  const includeOpenCodeStep = Boolean(context.firstRun);

  return (
    <RuntimeAPIProvider apis={apis}>
      <TooltipProvider>
        <div className="yuri-setup-tour yuri-tour-window-shell">
          <OpenCodeUpgradeScreen>
            <SessionAuthGate>
              {showingOpenCodeStage ? (
                <main
                  className="yuri-setup-tour yuri-tour-native app-region-drag"
                  data-tour-opencode-setup
                  data-opencode-state={openCodeView}
                >
                  <div className="yuri-tour-glow" aria-hidden="true">
                    <i />
                    <i />
                  </div>
                  <SetupStageSilkRibbons />
                  <TourStageHeader
                    activeStage="opencode"
                    includeOpenCodeStep
                    openCodeReady={openCodeView === 'celebrating'}
                    disabled={openCodeView === 'celebrating'}
                    onSelectTourStep={handleReturnToWelcome}
                  />
                  {openCodeView === 'celebrating' ? (
                    <OpenCodeReadyCelebration />
                  ) : (
                    <ChooserScreen
                      onCliAvailable={handleCliAvailable}
                      onStartupConnect={handleStartupConnect}
                    />
                  )}
                </main>
              ) : waitingResumeCheck ? (
                <main className="yuri-setup-tour yuri-tour-native" data-tour-opencode-checking aria-busy="true" />
              ) : (
                <SetupTourDialog
                  runtime={runtimeKey}
                  windowDirectory={context.directory}
                  firstRun={context.firstRun}
                  includeOpenCodeStep={includeOpenCodeStep}
                  openCodeReady={openCodeStageDismissed}
                  finishing={finishing}
                  finishError={finishError ? t('tour.operationFailed') : undefined}
                  onBeforeLeaveWelcome={context.firstRun && !openCodeStageDismissed ? handleBeforeLeaveWelcome : undefined}
                  onClose={() => { void bridge.finish(); }}
                  onStartChat={(initialPrompt, importHistory) => void handleStartChat(initialPrompt, importHistory)}
                />
              )}
            </SessionAuthGate>
          </OpenCodeUpgradeScreen>
        </div>
      </TooltipProvider>
    </RuntimeAPIProvider>
  );
}
