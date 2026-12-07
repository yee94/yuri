import '@/lib/brand-storage-bootstrap';
import React from 'react';
import { useEvent } from '@reactuses/core';
import { MainLayout } from '@/components/layout/MainLayout';
import { ChatView } from '@/components/views/ChatView';
import { FireworksProvider } from '@/contexts/FireworksContext';
import { Toaster } from '@/components/ui/sonner';
import { Button } from '@/components/ui/button';
import { MemoryDebugPanel } from '@/components/ui/MemoryDebugPanel';
import { setStreamPerfEnabled } from '@/stores/utils/streamDebug';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
// useEventStream removed — replaced by SyncProvider + SyncBridge
import { useMenuActions } from '@/hooks/useMenuActions';
import { useSessionStatusBootstrap } from '@/hooks/useSessionStatusBootstrap';
import { useTraySync } from '@/hooks/useTraySync';
import { useRouter } from '@/hooks/useRouter';
import { usePushVisibilityBeacon } from '@/hooks/usePushVisibilityBeacon';
import { useWebNotificationStream } from '@/hooks/useWebNotificationStream';
import { usePwaInstallPrompt } from '@/hooks/usePwaInstallPrompt';
import { useWindowTitle } from '@/hooks/useWindowTitle';
import { useConfigStore } from '@/stores/useConfigStore';
import { hasModifier } from '@/lib/utils';
import { getDesktopSessionLinksBridge, isDesktopLocalOriginActive, isDesktopShell, isPackagedElectronShell, restartDesktopApp, invokeDesktop } from '@/lib/desktop';
import type { SessionDeepLinkDetail } from '@/sync/openSessionFromDeepLink';
import {
  getInjectedBootOutcome,
  getBootInjectionStatus,
  resolveDesktopBootView,
  canDismissInitialLoading,
  shouldRestartDesktopBootFlow,
  type BootInjectionStatus,
  type DesktopBootView,
} from '@/lib/desktopBoot';
import type { RecoveryVariant } from '@/components/onboarding/DesktopConnectionRecovery';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { openSessionFromNotification } from '@/sync/openSessionFromNotification';
import { RemoteProjectsBootstrap } from '@/contexts/RemoteProjectsBootstrap';
import { useSessionNavigationStore } from '@/stores/useSessionNavigationStore';
import { applyRemoteProjectRoute, seedRemoteProjectDraft } from '@/lib/remote-projects/navigation';
import { toast } from '@/components/ui';
import { markSessionViewed } from '@/sync/notification-store';
import { openAssistant } from '@/stores/useAssistantUIStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { opencodeClient } from '@/lib/opencode/client';
import { isRuntimeEndpointIdentityChange, isRuntimeInstanceChange, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { startDesktopTransportRecovery } from '@/lib/desktopRelayRestore';
import { createRuntimeEndpointTransitionCoalescer } from '@/lib/runtime-endpoint-transition';
import { SyncProvider } from '@/sync/sync-context';
import { useSync } from '@/sync/use-sync';
import { ConfigUpdateOverlay } from '@/components/ui/ConfigUpdateOverlay';
import { AboutDialog } from '@/components/ui/AboutDialog';
import { RuntimeAPIProvider } from '@/contexts/RuntimeAPIProvider';
import { GuiPluginsProvider } from '@/lib/gui-plugins/GuiPluginsProvider';
import { registerRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { useUIStore } from '@/stores/useUIStore';
import { useGitHubAuthStore } from '@/stores/useGitHubAuthStore';
import type { RuntimeAPIs } from '@/lib/api/types';
import { TooltipProvider } from '@/components/ui/tooltip';
import { McpOAuthCallbackPage } from '@/components/sections/mcp/McpOAuthCallbackPage';
import { MCP_OAUTH_CALLBACK_PATH } from '@/components/sections/mcp/mcpOAuth';
import { lazyWithChunkRecovery } from '@/lib/chunkLoadRecovery';
import { useI18n } from '@/lib/i18n';
import { applyMobileKeyboardMode } from '@/lib/mobileKeyboardMode';
import {
  EMBEDDED_SESSION_CHAT_VISIBILITY_EVENT,
  EMBEDDED_SESSION_CHAT_VISIBILITY_REQUEST_EVENT,
  isEmbeddedSessionChat,
} from '@/components/layout/contextPanelEmbeddedChat';
import { SyncAppEffects } from '@/apps/AppEffects';
import { reconnectAppForTransportSwitch, resetAppForRuntimeEndpointChange } from '@/apps/runtimeEndpointReset';
import { useAppFontEffects } from '@/apps/useAppFontEffects';
import { startPerfDiagnosticsController } from '@/sync/perf-diagnostics';
import { OpenCodeUpdateToast } from '@/components/update/OpenCodeUpdateToast';
import { PluginIssueNotifier } from '@/components/sections/plugins/PluginIssueNotifier';
import { NoModelNotifier } from '@/components/sections/providers/NoModelNotifier';
import { StartupSessionSyncOverlay } from '@/components/session/StartupSessionSyncOverlay';
import { ContentIndexOnboarding } from '@/components/onboarding/ContentIndexOnboarding';
import { DesktopRuntimeSwitchOverlay } from '@/components/desktop/DesktopRuntimeSwitchOverlay';
import { DesktopStarPrompt } from '@/components/desktop/DesktopStarPrompt';
import { SessionStartupCoordinator } from '@/components/session/SessionStartupCoordinator';
import { useStartupCatalogRecovery } from '@/hooks/useStartupCatalogRecovery';
import { useGlobalSessionsStore } from '@/stores/useGlobalSessionsStore';
import { useUpdateStore } from '@/stores/useUpdateStore';
import { notifyDesktopOtaReady } from '@/lib/desktop';
import { getMobileClientVersion } from '@/lib/mobileAppVersion';
import { markStartupTrace, startupTraceEnabled } from '@/lib/startupTrace';
import { releaseSessionStartupBarrier, waitForSessionStartupBarrier } from '@/lib/session-startup-barrier';

// Lazy-loaded heavy views — loaded on demand to reduce initial bundle size.
const OnboardingScreen = lazyWithChunkRecovery(() =>
  import('@/components/onboarding/OnboardingScreen').then((m) => ({ default: m.OnboardingScreen })),
);

const DESKTOP_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const DESKTOP_UPDATE_FOCUS_THROTTLE_MS = 20 * 60 * 1000;

const AboutDialogWrapper: React.FC = () => {
  const isAboutDialogOpen = useUIStore((s) => s.isAboutDialogOpen);
  const setAboutDialogOpen = useUIStore((s) => s.setAboutDialogOpen);
  return (
    <AboutDialog
      open={isAboutDialogOpen}
      onOpenChange={setAboutDialogOpen}
    />
  );
};

const StartupInitializationRecovery: React.FC<{
  onRetry: () => void;
  isRetrying: boolean;
}> = ({ onRetry, isRetrying }) => {
  const { t } = useI18n();

  return (
    <div className="flex h-full items-center justify-center bg-background px-6 text-foreground">
      <div className="flex max-w-md flex-col items-center gap-4 text-center">
        <div className="flex flex-col gap-2">
          <h1 className="typography-title text-foreground">{t('startup.initRecovery.title')}</h1>
          <p className="typography-body text-muted-foreground">{t('startup.initRecovery.description')}</p>
        </div>
        <Button type="button" onClick={onRetry} disabled={isRetrying}>
          {isRetrying ? t('startup.initRecovery.retrying') : t('startup.initRecovery.retry')}
        </Button>
      </div>
    </div>
  );
};

type AppProps = {
  apis: RuntimeAPIs;
};

type EmbeddedSessionChatConfig = {
  sessionId: string;
  directory: string | null;
  readOnly: boolean;
};

type EmbeddedVisibilityPayload = {
  visible?: unknown;
};

const normalizeEmbeddedDirectory = (value: string | null | undefined): string => {
  if (!value) return '';
  return value.replace(/\\/g, '/').replace(/\/+$/g, '');
};

const readEmbeddedSessionChatConfig = (): EmbeddedSessionChatConfig | null => {
  if (typeof window === 'undefined' || !isEmbeddedSessionChat()) {
    return null;
  }

  const params = new URLSearchParams(window.location.search);
  const sessionIdRaw = params.get('sessionId');
  const sessionId = typeof sessionIdRaw === 'string' ? sessionIdRaw.trim() : '';
  if (!sessionId) {
    return null;
  }

  const directoryRaw = params.get('directory');
  const directory = typeof directoryRaw === 'string' && directoryRaw.trim().length > 0
    ? directoryRaw.trim()
    : null;

  return {
    sessionId,
    directory,
    readOnly: params.get('readOnly') === '1' || params.get('readOnly') === 'true',
  };
};

const isMcpOAuthCallbackPath = (): boolean => {
  if (typeof window === 'undefined') {
    return false;
  }

  return window.location.pathname === MCP_OAUTH_CALLBACK_PATH;
};

const EmbeddedSessionChatContent: React.FC<{
  embeddedSessionChat: EmbeddedSessionChatConfig;
  isVSCodeRuntime: boolean;
  embeddedBackgroundWorkEnabled: boolean;
}> = ({ embeddedSessionChat, isVSCodeRuntime, embeddedBackgroundWorkEnabled }) => {
  const currentDirectory = useDirectoryStore((state) => state.currentDirectory);
  const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
  const setCurrentSession = useSessionUIStore((state) => state.setCurrentSession);
  const sync = useSync();
  const bootstrapKeyRef = React.useRef<string | null>(null);

  const expectedDirectory = normalizeEmbeddedDirectory(embeddedSessionChat.directory);
  const activeDirectory = normalizeEmbeddedDirectory(currentDirectory);

  React.useEffect(() => {
    if (isVSCodeRuntime) return;
    if (expectedDirectory && activeDirectory !== expectedDirectory) return;

    const bootstrapKey = `${expectedDirectory}\n${embeddedSessionChat.sessionId}`;
    // Skip if this session was already bootstrapped and a session is still
    // active — allows in-place navigation (e.g. "Open subtask") to change
    // currentSessionId without this effect forcing it back. Only re-bootstrap
    // when currentSessionId was cleared (store init, draft, delete/archive,
    // runtime-switch remount).
    if (bootstrapKeyRef.current === bootstrapKey && currentSessionId) {
      return;
    }

    bootstrapKeyRef.current = bootstrapKey;
    setCurrentSession(embeddedSessionChat.sessionId, embeddedSessionChat.directory);
    void sync.ensureSessionRenderable(embeddedSessionChat.sessionId, true);
  }, [
    activeDirectory,
    currentSessionId,
    embeddedSessionChat.directory,
    embeddedSessionChat.sessionId,
    expectedDirectory,
    isVSCodeRuntime,
    setCurrentSession,
    sync,
  ]);

  if (expectedDirectory && activeDirectory !== expectedDirectory) {
    return null;
  }

  return (
    <>
      <SyncAppEffects embeddedBackgroundWorkEnabled={embeddedBackgroundWorkEnabled} />
      <ChatView readOnly={embeddedSessionChat.readOnly} />
      <Toaster />
    </>
  );
};

function App({ apis }: AppProps) {
  React.useEffect(() => {
    markStartupTrace('App:mounted');
    if (startupTraceEnabled()) {
      console.info('[startup-trace] enabled. Run console.table(window.__YURI_STARTUP_TRACE__) after startup.');
    }
  }, []);

  React.useEffect(() => startPerfDiagnosticsController(), []);

  const initializeApp = useConfigStore((s) => s.initializeApp);
  const isInitialized = useConfigStore((s) => s.isInitialized);
  const isConnected = useConfigStore((s) => s.isConnected);
  const error = useSessionUIStore((s) => s.error);
  const clearError = useSessionUIStore((s) => s.clearError);
  const bootstrapDirectory = useSessionUIStore((state) => !(state.newSessionDraft?.open && state.currentSessionId === null));
  const currentDirectory = useDirectoryStore((state) => state.currentDirectory);
  const setDirectory = useDirectoryStore((state) => state.setDirectory);
  const isSwitchingDirectory = useDirectoryStore((state) => state.isSwitchingDirectory);
  const [showMemoryDebug, setShowMemoryDebug] = React.useState(false);
  const refreshGitHubAuthStatus = useGitHubAuthStore((state) => state.refreshStatus);
  const [isVSCodeRuntime, setIsVSCodeRuntime] = React.useState<boolean>(() => apis.runtime.isVSCode);
  const [isEmbeddedVisible, setIsEmbeddedVisible] = React.useState(false);
  const [initRetryExhausted, setInitRetryExhausted] = React.useState(false);
  const [initRetryEpoch, setInitRetryEpoch] = React.useState(0);
  const [runtimeEndpointEpoch, setRuntimeEndpointEpoch] = React.useState(0);
  const [, setTransportSwitchEpoch] = React.useState(0);
  const [desktopRuntimeTransition, setDesktopRuntimeTransition] = React.useState({ epoch: 0, startedAt: 0 });
  const [manualInitRetrying, setManualInitRetrying] = React.useState(false);
  const startupUpdateCheckStartedRef = React.useRef(false);
  const wideChatLayoutEnabled = useUIStore((state) => state.wideChatLayoutEnabled);
  const mobileKeyboardMode = useUIStore((state) => state.mobileKeyboardMode);
  const isDesktopRuntime = React.useMemo(() => isDesktopShell(), []);
  const hasCachedSessionIndex = useGlobalSessionsStore((state) => state.hasCachedSessionIndex);
  const hasHydratedSessionIndex = useGlobalSessionsStore((state) => state.hasHydratedSessionIndex);
  const [bootInjectionStatus, setBootInjectionStatus] = React.useState<BootInjectionStatus>(() => {
    return getBootInjectionStatus();
  });
  const [bootView, setBootView] = React.useState<DesktopBootView | null>(() => {
    const outcome = getInjectedBootOutcome();
    return outcome !== null
      ? resolveDesktopBootView({ isDesktopShell: true, bootOutcome: outcome })
      : null;
  });
  const appReadyDispatchedRef = React.useRef(false);
  const embeddedSessionChat = React.useMemo<EmbeddedSessionChatConfig | null>(() => readEmbeddedSessionChatConfig(), []);
  const embeddedBackgroundWorkEnabled = !embeddedSessionChat || isEmbeddedVisible;
  const isMcpOAuthCallback = React.useMemo(() => isMcpOAuthCallbackPath(), []);

  React.useEffect(() => {
    setStreamPerfEnabled(showMemoryDebug);
    return () => {
      setStreamPerfEnabled(false);
    };
  }, [showMemoryDebug]);

  React.useEffect(() => {
    applyMobileKeyboardMode(mobileKeyboardMode);
  }, [mobileKeyboardMode]);

  React.useEffect(() => {
    setIsVSCodeRuntime(apis.runtime.isVSCode);
  }, [apis.runtime.isVSCode]);

  React.useEffect(() => {
    const transitions = createRuntimeEndpointTransitionCoalescer((detail: Parameters<typeof resetAppForRuntimeEndpointChange>[0]) => {
      if (!isRuntimeEndpointIdentityChange(detail)) {
        return;
      }
      // Same-device LAN⇄relay swap keeps the runtimeKey stable: rebind SDK and
      // event-pipeline in place without wiping stores or flashing the full switch overlay.
      if (Boolean(detail.runtimeKey) && !isRuntimeInstanceChange(detail)) {
        reconnectAppForTransportSwitch();
        setTransportSwitchEpoch((epoch) => epoch + 1);
        return;
      }
      if (isDesktopRuntime) {
        setDesktopRuntimeTransition((current) => ({ epoch: current.epoch + 1, startedAt: Date.now() }));
      }
      resetAppForRuntimeEndpointChange(detail);
      setRuntimeEndpointEpoch((epoch) => epoch + 1);
      setInitRetryExhausted(false);
      setInitRetryEpoch((epoch) => epoch + 1);
    });
    const unsubscribe = subscribeRuntimeEndpointChanged((detail) => transitions.schedule(detail));
    return () => {
      unsubscribe();
      transitions.cancel();
    };
  }, [isDesktopRuntime]);

  React.useEffect(() => {
    if (!isDesktopRuntime || embeddedSessionChat) {
      return;
    }
    return startDesktopTransportRecovery();
  }, [isDesktopRuntime, embeddedSessionChat]);

  React.useEffect(() => {
    document.documentElement.classList.toggle('wide-chat-layout', wideChatLayoutEnabled);
    return () => {
      document.documentElement.classList.remove('wide-chat-layout');
    };
  }, [wideChatLayoutEnabled]);

  React.useEffect(() => {
    registerRuntimeAPIs(apis);
    return () => registerRuntimeAPIs(null);
  }, [apis]);

  React.useEffect(() => {
    if (embeddedSessionChat) {
      return;
    }

    let cancelled = false;
    void waitForSessionStartupBarrier().then(() => {
      if (!cancelled) {
        void refreshGitHubAuthStatus(apis.github, { force: true });
      }
    });
    return () => { cancelled = true; };
  }, [apis.github, embeddedSessionChat, refreshGitHubAuthStatus]);

  useAppFontEffects();

  const bootOutcomeKnown = bootInjectionStatus === 'valid';
  const bootViewIsMain = bootView?.screen === 'main';
  const [startupShellVisible, setStartupShellVisible] = React.useState(false);

  // Splash dismissal: use the authoritative loading gate from desktopBoot.
  // Desktop shells strictly require a valid boot outcome before dismissing.
  // Non-main outcomes (chooser/recovery) can dismiss without waiting for init.
  React.useEffect(() => {
    if (!embeddedBackgroundWorkEnabled) {
      return;
    }

    // Desktop main: prefer a restored SQLite snapshot for first paint so the
    // sidebar never flashes empty while OpenCode is still initializing. When
    // the cache is empty/unavailable, wait until hydrate settles (or full
    // init) so "empty success" is not shown before the restore attempt ends.
    const readyForFirstDesktopPaint = isDesktopRuntime && bootViewIsMain
      ? (
        hasCachedSessionIndex
        || (isInitialized && hasHydratedSessionIndex)
      )
      : isInitialized;
    if (!canDismissInitialLoading({
      isDesktopShell: isDesktopRuntime,
      isInitialized: readyForFirstDesktopPaint,
      bootOutcomeKnown,
      bootViewIsMain,
    })) {
      return;
    }

    let removalTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      const loadingElement = document.getElementById('initial-loading');
      if (loadingElement) {
        loadingElement.classList.add('fade-out');
        removalTimer = setTimeout(() => {
          loadingElement.remove();
          setStartupShellVisible(true);
        }, 300);
      } else setStartupShellVisible(true);
    }, 150);

    return () => {
      clearTimeout(timer);
      if (removalTimer) clearTimeout(removalTimer);
    };
  }, [
    embeddedBackgroundWorkEnabled,
    isDesktopRuntime,
    isInitialized,
    bootOutcomeKnown,
    bootViewIsMain,
    hasCachedSessionIndex,
    hasHydratedSessionIndex,
  ]);

  // Deterministic malformed handling: update splash text so the user
  // sees a specific error instead of a generic spinner, but do NOT
  // dismiss the splash (that only happens on a valid outcome).
  React.useEffect(() => {
    if (!isDesktopRuntime || bootInjectionStatus !== 'malformed') {
      return;
    }

    const loadingElement = document.getElementById('initial-loading');
    if (loadingElement) {
      loadingElement.textContent = 'Desktop startup failed — please restart the app.';
    }
  }, [isDesktopRuntime, bootInjectionStatus]);

  // Non-desktop fallback: remove splash after 5 seconds even if init stalls.
  React.useEffect(() => {
    if (!embeddedBackgroundWorkEnabled || isDesktopRuntime) {
      return;
    }

    let removalTimer: ReturnType<typeof setTimeout> | undefined;
    const fallbackTimer = setTimeout(() => {
      const loadingElement = document.getElementById('initial-loading');
      if (loadingElement && !isInitialized) {
        loadingElement.classList.add('fade-out');
        removalTimer = setTimeout(() => {
          loadingElement.remove();
        }, 300);
      }
    }, 5000);

    return () => {
      clearTimeout(fallbackTimer);
      if (removalTimer) clearTimeout(removalTimer);
    };
  }, [embeddedBackgroundWorkEnabled, isDesktopRuntime, isInitialized]);

  React.useEffect(() => {
    if (!embeddedBackgroundWorkEnabled) {
      return;
    }

    // VS Code runtime bootstraps config + sessions after the managed OpenCode instance reports "connected".
    // Doing the default initialization here can race with startup and lead to one-shot failures.
    if (isVSCodeRuntime) {
      return;
    }
    let cancelled = false;
    void waitForSessionStartupBarrier().then(() => {
      if (!cancelled) {
        return initializeApp();
      }
      return undefined;
    });
    return () => { cancelled = true; };
  }, [embeddedBackgroundWorkEnabled, initializeApp, isVSCodeRuntime]);

  React.useEffect(() => {
    if (!embeddedBackgroundWorkEnabled || isVSCodeRuntime || isInitialized) return;

    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryCount = 0;
    const MAX_RETRIES = 10;
    const BASE_DELAY_MS = 1000;

    const retryInitialization = async () => {
      if (!active) return;
      if (retryCount >= MAX_RETRIES) {
        setInitRetryExhausted(true);
        return;
      }
      const state = useConfigStore.getState();
      if (state.isInitialized) {
        setInitRetryExhausted(false);
        return;
      }
      retryCount += 1;
      await waitForSessionStartupBarrier();
      if (!active) return;
      await state.initializeApp();

      const next = useConfigStore.getState();
      if (!active) return;
      if (next.isInitialized) {
        setInitRetryExhausted(false);
        return;
      }
      if (retryCount >= MAX_RETRIES) {
        setInitRetryExhausted(true);
        return;
      }
      const delay = Math.min(BASE_DELAY_MS * Math.pow(2, retryCount - 1), 16000);
      retryTimer = setTimeout(retryInitialization, delay);
    };

    retryTimer = setTimeout(retryInitialization, BASE_DELAY_MS);

    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [embeddedBackgroundWorkEnabled, initRetryEpoch, isInitialized, isVSCodeRuntime]);

  React.useEffect(() => {
    if (embeddedBackgroundWorkEnabled && isInitialized) {
      setInitRetryExhausted(false);
    }
  }, [embeddedBackgroundWorkEnabled, isInitialized]);

  React.useEffect(() => {
    if (!embeddedBackgroundWorkEnabled || !initRetryExhausted) return;

    const loadingElement = document.getElementById('initial-loading');
    if (loadingElement) {
      loadingElement.classList.add('fade-out');
      const timer = setTimeout(() => {
        loadingElement.remove();
      }, 300);
      return () => clearTimeout(timer);
    }
  }, [embeddedBackgroundWorkEnabled, initRetryExhausted]);

  // Startup recovery: poll until providers AND agents are loaded.
  // loadProviders/loadAgents resolve normally even on failure (errors swallowed),
  // so a reactive effect can't detect failure — we need an interval.
  // refreshMissingCatalogs force-refreshes empty Query caches so a
  // successful-but-empty warm catalog does not stick forever.
  useStartupCatalogRecovery({
    enabled: embeddedBackgroundWorkEnabled && !isVSCodeRuntime,
    source: 'startupRecovery',
  });

  React.useEffect(() => {
    if (isSwitchingDirectory) {
      return;
    }

    // VS Code runtime loads sessions via VSCodeLayout bootstrap to avoid startup races.
    if (isVSCodeRuntime) {
      return;
    }

    if (!isConnected) {
      return;
    }
    opencodeClient.setDirectory(currentDirectory);

    // Session loading is handled by the sync system's bootstrap — no manual loadSessions needed.
  }, [currentDirectory, isSwitchingDirectory, isConnected, isVSCodeRuntime]);

  React.useEffect(() => {
    if (!embeddedSessionChat || typeof window === 'undefined') {
      return;
    }

    const applyVisibility = (payload?: EmbeddedVisibilityPayload) => {
      const nextVisible = payload?.visible === true;
      setIsEmbeddedVisible(nextVisible);
    };

    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) {
        return;
      }

      const data = event.data as { type?: unknown; payload?: EmbeddedVisibilityPayload };
      if (data?.type !== EMBEDDED_SESSION_CHAT_VISIBILITY_EVENT) {
        return;
      }

      applyVisibility(data.payload);
    };

    const scopedWindow = window as unknown as {
      __yuriSetEmbeddedVisibility?: (payload?: EmbeddedVisibilityPayload) => void;
    };

    scopedWindow.__yuriSetEmbeddedVisibility = applyVisibility;
    window.addEventListener('message', handleMessage);

    // Parent may have pushed visibility on iframe onLoad before this listener
    // existed. Request a re-sync so we don't stay stuck on #initial-loading.
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(
        { type: EMBEDDED_SESSION_CHAT_VISIBILITY_REQUEST_EVENT },
        window.location.origin,
      );
    }

    return () => {
      window.removeEventListener('message', handleMessage);
      if (scopedWindow.__yuriSetEmbeddedVisibility === applyVisibility) {
        delete scopedWindow.__yuriSetEmbeddedVisibility;
      }
    };
  }, [embeddedSessionChat]);

  React.useEffect(() => {
    if (!embeddedSessionChat?.directory || isVSCodeRuntime) {
      return;
    }

    if (currentDirectory === embeddedSessionChat.directory) {
      return;
    }

    setDirectory(embeddedSessionChat.directory, { showOverlay: false });
  }, [currentDirectory, embeddedSessionChat, isVSCodeRuntime, setDirectory]);

  React.useEffect(() => {
    if (!embeddedSessionChat || typeof window === 'undefined') {
      return;
    }

    const handleStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage) {
        return;
      }

      if (event.key !== 'ui-store') {
        return;
      }

      void useUIStore.persist.rehydrate();
    };

    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener('storage', handleStorage);
    };
  }, [embeddedSessionChat]);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;

    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string; directory?: string }>).detail;
      openSessionFromNotification(detail ?? {});
    };
    const linkHandler = (event: Event) => {
      const detail = (event as CustomEvent<SessionDeepLinkDetail>).detail;
      void import('@/sync/openSessionFromDeepLink').then(({ openSessionFromDeepLink }) => openSessionFromDeepLink(detail ?? {}));
    };
    const stopSessionLinkProbe = getDesktopSessionLinksBridge()?.handleProbe((sessionId) =>
      import('@/sync/openSessionFromDeepLink').then(({ probeSessionLink }) => probeSessionLink(sessionId)));
    const openAssistantHandler = (event: Event) => {
      const assistantID = (event as CustomEvent<{ assistantID?: string }>).detail?.assistantID;
      if (typeof assistantID === 'string' && assistantID.trim()) {
        openAssistant(assistantID.trim());
      }
    };
    const openTaskHandler = (event: Event) => {
      const detail = (event as CustomEvent<{ projectID?: string; taskID?: string }>).detail;
      const projectID = detail?.projectID;
      const taskID = detail?.taskID;
      if (projectID && taskID) {
        void import('@/lib/scheduledTaskNavigation').then(({ openScheduledTask }) => openScheduledTask(projectID, taskID));
      }
    };

    window.addEventListener('yuri:open-session', handler as EventListener);
    window.addEventListener('yuri:open-session-link', linkHandler as EventListener);
    window.addEventListener('yuri:open-assistant', openAssistantHandler as EventListener);
    window.addEventListener('yuri:open-scheduled-task', openTaskHandler);
    return () => {
      window.removeEventListener('yuri:open-session', handler as EventListener);
      window.removeEventListener('yuri:open-session-link', linkHandler as EventListener);
      stopSessionLinkProbe?.();
      window.removeEventListener('yuri:open-assistant', openAssistantHandler as EventListener);
      window.removeEventListener('yuri:open-scheduled-task', openTaskHandler);
    };
  }, []);

  // Open a draft Mini Chat window from the native File menu / tray. Uses a
  // dedicated single-fire event (not the menu-action channel) because draft
  // mini-chat windows are NOT deduplicated — a double dispatch would open two.
  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOpenMiniChat = () => {
      const currentDir = useDirectoryStore.getState().currentDirectory;
      const { activeProjectId, projects } = useProjectsStore.getState();
      const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
      void invokeDesktop('desktop_open_draft_mini_chat_window', {
        directory: currentDir || activeProject?.path || '',
        projectId: activeProject?.id ?? null,
      });
    };
    window.addEventListener('yuri:open-mini-chat', onOpenMiniChat);
    return () => window.removeEventListener('yuri:open-mini-chat', onOpenMiniChat);
  }, []);

  // When the window regains focus, mark the currently-selected session as seen.
  // Turn-completes that arrive while the app is backgrounded are intentionally
  // left unseen (see isViewedInCurrentSession); coming back to the window is the
  // signal that the user has now looked at it, so the marker clears.
  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    const onFocus = () => {
      if (useSessionNavigationStore.getState().remoteSession) return;
      const sessionId = useSessionUIStore.getState().currentSessionId;
      if (sessionId) markSessionViewed(sessionId);
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;

    let draftIntent = 0;
    const handler = (event: Event) => {
      const intent = ++draftIntent;
      const detail = (event as CustomEvent<{ directory?: string; projectId?: string; initialPrompt?: string; hostId?: string; hubId?: string }>).detail;
      const directory = typeof detail?.directory === 'string' && detail.directory.trim().length > 0
        ? detail.directory.trim()
        : null;
      const projectId = typeof detail?.projectId === 'string' && detail.projectId.trim().length > 0
        ? detail.projectId.trim()
        : null;
      const initialPrompt = typeof detail?.initialPrompt === 'string' && detail.initialPrompt.trim().length > 0
        ? detail.initialPrompt.trim()
        : undefined;
      useUIStore.getState().setActiveMainTab('chat');
      useUIStore.getState().setSessionSwitcherOpen(false);
      const projects = useProjectsStore.getState();
      const selected = projects.projects.find((project) => project.id === (projectId ?? (!directory ? projects.activeProjectId : null)));
      if (detail?.hostId) {
        const initialSelection = useSessionNavigationStore.getState().remoteSession;
        const initialProjectId = projects.activeProjectId;
        void applyRemoteProjectRoute({ sessionId: null, isNewSession: true, hostId: detail.hostId, hubId: detail.hubId, directory, projectId },
          () => intent === draftIntent && useSessionNavigationStore.getState().remoteSession === initialSelection && useProjectsStore.getState().activeProjectId === initialProjectId)
          .then(async (applied) => {
            if (!applied) return;
            const remote = useSessionNavigationStore.getState().remoteSession;
            if (initialPrompt && remote) await seedRemoteProjectDraft(remote.location, initialPrompt);
          }).catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)));
        return;
      }
      if (selected?.hostId && selected.hubId) {
        const location = { hubId: selected.hubId, hostId: selected.hostId, directory: selected.path };
        projects.setActiveProjectIdOnly(selected.id);
        useSessionNavigationStore.getState().openRemoteSession(selected, location, null);
        if (initialPrompt) void seedRemoteProjectDraft(location, initialPrompt).catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)));
        return;
      }
      useSessionNavigationStore.getState().clearRemoteSession();
      useSessionUIStore.getState().openNewSessionDraft({
        selectedProjectId: projectId,
        directoryOverride: directory,
        preserveDirectoryOverride: Boolean(directory),
        ensureProjectForDirectory: Boolean(directory),
        initialPrompt,
      });
    };

    window.addEventListener('yuri:open-draft-session', handler as EventListener);
    return () => {
      draftIntent += 1;
      window.removeEventListener('yuri:open-draft-session', handler as EventListener);
    };
  }, []);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;

    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ projectPath?: string }>).detail;
      const projectPath = typeof detail?.projectPath === 'string' ? detail.projectPath.trim() : '';
      if (!projectPath) return;
      const projectsStore = useProjectsStore.getState();
      const existing = projectsStore.projects.find((project) => !project.hostId && project.path === projectPath);
      if (existing) {
        projectsStore.setActiveProject(existing.id);
      } else {
        projectsStore.addProject(projectPath);
      }
    };

    window.addEventListener('yuri:open-project', handler as EventListener);
    return () => window.removeEventListener('yuri:open-project', handler as EventListener);
  }, []);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!embeddedBackgroundWorkEnabled || !isInitialized || isSwitchingDirectory) return;
    if (appReadyDispatchedRef.current) return;
    appReadyDispatchedRef.current = true;
    (window as unknown as { __yuriAppReady?: boolean }).__yuriAppReady = true;
    window.dispatchEvent(new Event('yuri:app-ready'));
  }, [embeddedBackgroundWorkEnabled, isInitialized, isSwitchingDirectory]);

  // useEventStream replaced by SyncProvider + SyncBridge

  // Session attention now handled by notification-store via SSE events
  // (session.execution.succeeded, with session.idle / session.error as fallbacks).

  usePushVisibilityBeacon({ enabled: embeddedBackgroundWorkEnabled });
  useWebNotificationStream({ enabled: embeddedBackgroundWorkEnabled });
  usePwaInstallPrompt();

  useWindowTitle();

  useRouter();

  const handleToggleMemoryDebug = useEvent(() => {
    setShowMemoryDebug(prev => !prev);
  });

  useMenuActions(handleToggleMemoryDebug);

  React.useEffect(() => {
    if (!isPackagedElectronShell()) return;
    void getMobileClientVersion().then(async (version) => { if (version) await notifyDesktopOtaReady(version); }).catch(console.warn);
  }, []);

  React.useEffect(() => {
    if (!isInitialized || !isPackagedElectronShell() || startupUpdateCheckStartedRef.current) {
      return;
    }

    startupUpdateCheckStartedRef.current = true;
    let disposed = false;
    let timer: number | null = null;
    let unlistenDesktopUpdates: null | (() => void | Promise<void>) = null;

    // Mirror the main-process OTA download lifecycle across desktop windows.
    void useUpdateStore.getState().subscribeDesktopUpdateEvents().then((unlisten) => {
      if (disposed) {
        void unlisten();
        return;
      }
      unlistenDesktopUpdates = unlisten;
    });

    const runCheck = () => {
      const updateStore = useUpdateStore.getState();
      if (updateStore.checking) return;
      void updateStore.checkForUpdates();
    };

    // Hourly baseline probe while the window is visible.
    const scheduleHourly = (delayMs: number) => {
      timer = window.setTimeout(() => {
        if (disposed) return;
        if (document.visibilityState === 'visible') {
          runCheck();
        }
        scheduleHourly(DESKTOP_UPDATE_CHECK_INTERVAL_MS);
      }, delayMs);
    };

    // Refocus probe, throttled to once per 20 minutes via lastChecked.
    const handleFocus = () => {
      if (disposed || document.visibilityState !== 'visible') return;
      const lastChecked = useUpdateStore.getState().lastChecked;
      if (lastChecked != null && Date.now() - lastChecked < DESKTOP_UPDATE_FOCUS_THROTTLE_MS) {
        return;
      }
      runCheck();
    };

    scheduleHourly(0);
    window.addEventListener('focus', handleFocus);

    return () => {
      disposed = true;
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      window.removeEventListener('focus', handleFocus);
      if (unlistenDesktopUpdates) {
        void unlistenDesktopUpdates();
      }
    };
  }, [isInitialized]);

  useTraySync();

  useSessionStatusBootstrap({ enabled: embeddedBackgroundWorkEnabled });

  React.useEffect(() => {
    if (embeddedSessionChat) {
      return;
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      const isDebugShortcut = hasModifier(e)
        && e.shiftKey
        && !e.altKey
        && (e.code === 'KeyD' || e.key.toLowerCase() === 'd');

      if (isDebugShortcut) {
        e.preventDefault();
        setShowMemoryDebug(prev => !prev);
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [embeddedSessionChat]);

  React.useEffect(() => {
    if (embeddedSessionChat) {
      return;
    }

    if (error) {

      setTimeout(() => clearError(), 5000);
    }
  }, [clearError, embeddedSessionChat, error]);

  // Poll for the injected boot outcome until it becomes available (desktop only).
  // The Rust backend sets window.__YURI_DESKTOP_BOOT_OUTCOME__ once the
  // sidecar reaches a stable state. We poll with exponential backoff to handle
  // potential race conditions during startup and config writes.
  React.useEffect(() => {
    if (!isDesktopRuntime || bootInjectionStatus !== 'not-injected') {
      return;
    }

    let cancelled = false;
    let attempts = 0;
    const BASE_INTERVAL = 200;
    const MAX_INTERVAL = 2000;
    const MAX_ATTEMPTS = 50; // 10 seconds total (200ms * 50 with exponential backoff cap)

    const pollWithBackoff = () => {
      if (cancelled) return;

      attempts++;
      const status = getBootInjectionStatus();

      if (status !== 'not-injected') {
        cancelled = true;
        setBootInjectionStatus(status);

        if (status === 'valid') {
          const outcome = getInjectedBootOutcome();
          if (outcome) {
            setBootView(resolveDesktopBootView({ isDesktopShell: true, bootOutcome: outcome }));
          }
        }
        // If status is 'malformed', we keep the splash visible with error text
        // handled by the separate useEffect below
        return;
      }

      // Exponential backoff with cap
      const nextInterval = Math.min(BASE_INTERVAL * Math.pow(1.1, attempts), MAX_INTERVAL);

      if (attempts >= MAX_ATTEMPTS) {
        // Max attempts reached - keep polling but show error
        const loadingElement = document.getElementById('initial-loading');
        if (loadingElement && !loadingElement.textContent?.includes('taking longer')) {
          loadingElement.textContent = 'Desktop startup is taking longer than expected...';
        }
      }

      window.setTimeout(pollWithBackoff, nextInterval);
    };

    // Start polling
    window.setTimeout(pollWithBackoff, BASE_INTERVAL);

    return () => {
      cancelled = true;
    };
  }, [isDesktopRuntime, bootInjectionStatus]);

  const handleDesktopBootDismiss = useEvent(async () => {
    if (shouldRestartDesktopBootFlow({
      isDesktopShell: isDesktopShell(),
      isDesktopLocalOriginActive: isDesktopLocalOriginActive(),
    })) {
      await restartDesktopApp();
      return;
    }

    // Always full-reload into main. During the chooser, initializeApp may already
    // have finished (or short-circuited) before OpenCode was ready, leaving empty
    // providers/agents. Soft-swapping bootView to main reuses that half-init shell.
    // Reload re-runs initializeApp + SyncProvider bootstrap against a ready runtime.
    // Packaged yuri-ui reloads are allowed by will-navigate; init scripts
    // are synced on desktop_hosts_set so the post-reload boot outcome is local/ok.
    window.location.reload();
  });

  const handleManualInitRetry = useEvent(async () => {
    if (manualInitRetrying) return;

    setInitRetryExhausted(false);
    setManualInitRetrying(true);
    try {
      await waitForSessionStartupBarrier();
      await useConfigStore.getState().initializeApp();
    } finally {
      setManualInitRetrying(false);
    }

    if (!useConfigStore.getState().isInitialized) {
      setInitRetryEpoch((value) => value + 1);
    }
  });

  // Map boot outcome kind to recovery variant
  const mapBootViewToRecoveryVariant = (view: DesktopBootView): RecoveryVariant | undefined => {
    if (view.screen === 'recovery') {
      return view.variant;
    }
    return undefined;
  };

  // Desktop boot view routing.
  // When the boot outcome resolves to a non-main screen (chooser, recovery),
  // render OnboardingScreen with appropriate mode/variant.
  if (isDesktopRuntime && bootView && bootView.screen !== 'main') {
    // First-launch chooser
    if (bootView.screen === 'chooser') {
      return (
        <ErrorBoundary>
          <div className="h-full text-foreground bg-transparent">
            <React.Suspense fallback={<div className="h-full" />}>
              <OnboardingScreen
                mode="first-launch"
                onCliAvailable={handleDesktopBootDismiss}
                onChooseRemote={() => {
                  // Switch to remote tab - handled internally by OnboardingScreen
                }}
              />
            </React.Suspense>
          </div>
        </ErrorBoundary>
      );
    }

    // Recovery screens
    const recoveryVariant = mapBootViewToRecoveryVariant(bootView);
    const hostUrl = bootView.screen === 'recovery' && 'url' in bootView ? bootView.url : undefined;

    return (
      <ErrorBoundary>
        <div className="h-full text-foreground bg-transparent">
          <React.Suspense fallback={<div className="h-full" />}>
            <OnboardingScreen
              mode="recovery"
              recoveryVariant={recoveryVariant}
              recoveryHostUrl={hostUrl}
              recoveryHostLabel={undefined}
              onCliAvailable={handleDesktopBootDismiss}
            />
          </React.Suspense>
        </div>
      </ErrorBoundary>
    );
  }

  if (embeddedSessionChat) {
    releaseSessionStartupBarrier();
    return (
      <ErrorBoundary>
        <SyncProvider key={runtimeEndpointEpoch} sdk={opencodeClient.getSdkClient()} directory={currentDirectory || ''} bootstrapDirectory={bootstrapDirectory}>
          <RuntimeAPIProvider apis={apis}>
            <TooltipProvider delayDuration={300} skipDelayDuration={150}>
              <div className="h-full text-foreground bg-background">
                <EmbeddedSessionChatContent
                  embeddedSessionChat={embeddedSessionChat}
                  isVSCodeRuntime={isVSCodeRuntime}
                  embeddedBackgroundWorkEnabled={embeddedBackgroundWorkEnabled}
                />
              </div>
            </TooltipProvider>
          </RuntimeAPIProvider>
        </SyncProvider>
      </ErrorBoundary>
    );
  }

  if (isMcpOAuthCallback) {
    return (
      <ErrorBoundary>
        <McpOAuthCallbackPage />
      </ErrorBoundary>
    );
  }

  if (initRetryExhausted && !isInitialized && !isVSCodeRuntime && !embeddedSessionChat) {
    return (
      <ErrorBoundary>
        <StartupInitializationRecovery
          onRetry={() => { void handleManualInitRetry(); }}
          isRetrying={manualInitRetrying}
        />
      </ErrorBoundary>
    );
  }

  // Always mount the full provider tree to avoid remounts when isInitialized
  // flips from false → true. FireworksProvider is a lightweight shell; its
  // heavy children are only activated when actually needed.
  const isBootShell = !isInitialized && !isDesktopRuntime;

  return (
    <ErrorBoundary>
      <SyncProvider key={runtimeEndpointEpoch} sdk={opencodeClient.getSdkClient()} directory={currentDirectory || ''} bootstrapDirectory={bootstrapDirectory}>
        <RuntimeAPIProvider apis={apis}>
          <GuiPluginsProvider ready={startupShellVisible && isInitialized && embeddedBackgroundWorkEnabled}>
          <FireworksProvider>
              <TooltipProvider delayDuration={300} skipDelayDuration={150}>
                <div className={isDesktopRuntime ? 'h-full text-foreground bg-transparent' : 'h-full text-foreground bg-background'}>
                  <SyncAppEffects embeddedBackgroundWorkEnabled={embeddedBackgroundWorkEnabled} />
                  <SessionStartupCoordinator />
                  <RemoteProjectsBootstrap />
                  <OpenCodeUpdateToast />
                  <MainLayout />
                  {isDesktopRuntime && (
                    <DesktopRuntimeSwitchOverlay
                      transition={desktopRuntimeTransition}
                      ready={isInitialized && isConnected}
                    />
                  )}
                  <StartupSessionSyncOverlay />
                  <Toaster />
                  {isDesktopRuntime && isInitialized && isConnected && <DesktopStarPrompt />}
                  {!isBootShell && (
                    <>
                      <ConfigUpdateOverlay />
                      <PluginIssueNotifier />
                      <NoModelNotifier />
                      <ContentIndexOnboarding />
                      <AboutDialogWrapper />
                      {showMemoryDebug && (
                        <MemoryDebugPanel onClose={() => setShowMemoryDebug(false)} />
                      )}
                    </>
                  )}
                </div>
              </TooltipProvider>
          </FireworksProvider>
          </GuiPluginsProvider>
        </RuntimeAPIProvider>
      </SyncProvider>
    </ErrorBoundary>
  );
}

export default App;
