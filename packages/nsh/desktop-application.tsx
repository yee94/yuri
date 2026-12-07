import {
  cleanup,
  computed,
  effect,
  keymap,
  lifecycle,
  platform,
  Scroll,
  signal,
  Storage,
  Text,
  untracked,
  View,
  type JSX,
  type KeyBindingOptions,
  type ScrollRef,
} from 'nsh';
import { Button, ResizablePanel, ResizablePanelGroup } from 'nsh/base';
import {
  currentWindow,
  isAvailable as isDesktopAvailable,
  Menu,
  Window,
  type MenuItem,
} from 'nsh/desktop';
import type { Connection, Session } from './model';
import { NativeAppearanceSync } from './appearance';
import { Icon } from './Icon';
import { language, t } from './i18n';
import {
  createActive,
  createScopeLane,
  createStore,
  createTimeout,
  type ScopeLaneController,
} from './kit';
import { native } from './runtime';
import {
  app,
  disconnectConnection,
  loadConnections,
  observeRuntime,
  refresh,
  run,
  runtimeLifecycle,
} from './state';
import { NativeConfirmDialogHost } from './confirm-dialog';
import { DesktopChat } from './desktop-chat';
import {
  DesktopGuiPluginCatalogProbe,
  DesktopGuiPluginPageView,
} from './desktop-gui-plugins';
import {
  DesktopAddProjectDialog,
  DesktopCommandPalette,
  DesktopConnectionSurface,
  DesktopShortcutsHelpDialog,
} from './desktop-command-palette';
import {
  createDesktopPanelMotion,
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SPLIT_HANDLE_CLASS,
  DESKTOP_SPLIT_THUMB_CLASS,
  DESKTOP_SPLIT_THUMB_HORIZONTAL_CLASS,
  desktopConfigureDisclosureLayout,
  DesktopToastHost,
} from './desktop-motion';
import { DesktopNewSessionWelcome } from './desktop-new-session';
import {
  DesktopOnboardingChooser,
  DesktopStartupSplash,
  isDesktopSplashPhase,
  resolveDesktopStartupStatus,
  type DesktopBootPhase,
  type DesktopStartupSplashAction,
} from './desktop-onboarding';
import { DesktopSettingsWindow } from './desktop-settings-window';
import {
  clearDesktopModHints,
  desktopLeaderKey,
  desktopShortcutCaptureActive,
  desktopTerminalFocused,
  desktopVisibleSessionSlots,
  emitDesktopShortcutCommand,
  ensureDesktopModifierMonitor,
  subscribeDesktopShortcutCommand,
} from './desktop-shortcuts';
import {
  desktopShortcutOverrides,
  getEffectiveDesktopShortcutCombo,
  getEffectiveDesktopShortcutCombos,
  hydrateDesktopShortcutOverridesLocal,
  safeBindDesktopKeymap,
  shortcutComboToNshKeystroke,
  syncDesktopShortcutOverridesFromHost,
} from './desktop-shortcut-registry';
import { DesktopSidebar } from './desktop-sidebar';
import {
  DESKTOP_ZOOM_MAX,
  DESKTOP_ZOOM_MIN,
  desktopCloseContextTab,
  desktopCurrentDirectory,
  desktopDismissToast,
  desktopHasOpenModal,
  desktopOpenAddConnection,
  desktopOpenAddProject,
  desktopOpenCommandPalette,
  desktopOpenContextTab,
  desktopOpenFileDiff,
  desktopOpenMainTab,
  desktopOpenNewSession,
  desktopOpenRightSidebar,
  desktopOpenSession,
  desktopOpenSettings,
  desktopOpenShortcutsHelp,
  desktopResetForHostSwitch,
  desktopResetZoom,
  desktopShowToast,
  desktopState,
  desktopToggleBottomTerminal,
  desktopToggleBrowserTab,
  desktopToggleContextPanel,
  desktopToggleSidebar,
  desktopZoomIn,
  desktopZoomOut,
  hydrateDesktopLayout,
  isDesktopLayoutHydrating,
  schedulePersistDesktopLayout,
  setDesktopState,
  type DesktopContextUsage,
} from './desktop-state';
import { DesktopTerminalDock } from './desktop-terminal-dock';
import { cycleDesktopTheme, DESKTOP_GEOMETRY, desktopPalette } from './desktop-theme';
import { DesktopHeader, DesktopTitlebarLeftControls } from './desktop-titlebar';
import {
  DesktopAssistantsView,
  DesktopSchedulesView,
  DesktopUsageView,
} from './desktop-views';
import { DesktopWorkbench } from './desktop-workbench';

function menuShortcutFor(actionId: string): string | undefined {
  const combo = getEffectiveDesktopShortcutCombo(actionId);
  return shortcutComboToNshKeystroke(combo) ?? undefined;
}

function buildDesktopMenus(
  deferCommand: (cmd: Parameters<typeof emitDesktopShortcutCommand>[0]) => void,
): { label: string; submenu: MenuItem[] }[] {
  const mac = platform.os === 'macos';
  return [
    {
      label: t('layout.rightSidebar.files'),
      submenu: [
        {
          label: t('sessions.sidebar.header.actions.newSession'),
          shortcut: menuShortcutFor('new_chat'),
          onSelect: () => {
            if (!app.connection() || desktopHasOpenModal()) return;
            desktopOpenNewSession();
          },
        },
        {
          label: t('helpDialog.item.createNewWorktreeDraft'),
          shortcut: menuShortcutFor('new_chat_worktree'),
          onSelect: () => {
            if (!app.connection() || desktopHasOpenModal()) return;
            desktopOpenNewSession();
            deferCommand('open-draft-branch-picker');
          },
        },
        {
          label: t('sessions.sidebar.header.actions.addProject'),
          onSelect: () => desktopOpenAddProject(),
        },
        { type: 'separator' },
        {
          label: t('sessions.sidebar.footer.actions.settings'),
          shortcut: menuShortcutFor('open_settings'),
          onSelect: () => desktopOpenSettings(),
        },
        ...(mac
          ? []
          : [
              { type: 'separator' } as const,
              { role: 'quit', label: t('header.windowControls.close') } as const,
            ]),
      ],
    },
    {
      label: t('mobile.instances.edit'),
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: t('helpDialog.section.interface'),
      submenu: [
        {
          label: t('helpDialog.item.openCommandPalette'),
          shortcut: menuShortcutFor('open_command_palette'),
          onSelect: () => desktopOpenCommandPalette(),
        },
        {
          label: t('helpDialog.title'),
          shortcut: menuShortcutFor('open_help'),
          onSelect: () => desktopOpenShortcutsHelp(),
        },
        { type: 'separator' },
        {
          label: t('helpDialog.item.toggleSessionSidebar'),
          shortcut: menuShortcutFor('toggle_sidebar'),
          onSelect: () => desktopToggleSidebar(),
        },
        {
          label: t('helpDialog.item.toggleRightSidebar'),
          shortcut: menuShortcutFor('toggle_right_sidebar'),
          onSelect: () => desktopToggleContextPanel(),
        },
        {
          label: t('header.actions.toggleTerminalPanel'),
          shortcut: menuShortcutFor('toggle_terminal'),
          onSelect: () => desktopToggleBottomTerminal(),
        },
        { type: 'separator' },
        {
          label: t('helpDialog.item.cycleTheme'),
          shortcut: menuShortcutFor('cycle_theme'),
          onSelect: () => cycleDesktopTheme(),
        },
        { type: 'separator' },
        {
          label: t('helpDialog.item.zoomIn'),
          shortcut: menuShortcutFor('zoom_in'),
          onSelect: () => desktopZoomIn(),
        },
        {
          label: t('helpDialog.item.zoomOut'),
          shortcut: menuShortcutFor('zoom_out'),
          onSelect: () => desktopZoomOut(),
        },
        {
          label: t('helpDialog.item.zoomReset'),
          shortcut: menuShortcutFor('zoom_reset'),
          onSelect: () => desktopResetZoom(),
        },
        { type: 'separator' },
        { role: 'toggleFullScreen' },
      ],
    },
    {
      label: t('header.windowControls.groupAria'),
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
  ];
}

function connectionScopeKey(conn: Connection): string {
  return `${conn.id}:${conn.url}:${conn.authorizationID ?? ''}`;
}

/** Per-connection ScopeLane owner for host-fenced desktop requests, shortcut sync, and startup index sync. */
function DesktopHostScopeBridge(props: {
  onAttach: (lane: ScopeLaneController) => void;
  onDetach: (lane: ScopeLaneController) => void;
}) {
  const scopeLane = createScopeLane({ requireLifecycleActive: false });
  props.onAttach(scopeLane);
  cleanup(() => props.onDetach(scopeLane));

  // Sync user shortcutOverrides from Host `/api/config/settings` once connected
  let lastShortcutSyncGeneration = -1;
  effect(() => {
    const lane = scopeLane.lane();
    if (!lane || lane.generation === lastShortcutSyncGeneration) return;
    lastShortcutSyncGeneration = lane.generation;
    untracked(() => {
      void syncDesktopShortcutOverridesFromHost();
    });
  });

  // Trigger a single non-blocking startup session-index sync per connection epoch when fresh server has 0 sessions
  let startupSyncGeneration = -1;
  effect(() => {
    const lane = scopeLane.lane();
    const sessionsStatus = app.notificationCatalog().domains.sessions;
    const sessionCount = app.sessions().length;
    if (!lane || sessionsStatus !== 'complete' || sessionCount > 0) return;
    if (startupSyncGeneration === lane.generation) return;
    startupSyncGeneration = lane.generation;
    untracked(() => {
      void lane
        .request('/api/yuri/session-index/sync', 'POST', { startup: true })
        .then(() => {
          if (!lane.current()) return;
          void run(refresh);
        })
        .catch(() => {
          // Non-blocking startup sync; manual refresh remains available.
        });
    });
  });

  return <></>;
}

function DesktopZoomViewport(props: {
  testID?: string;
  backgroundColor?: () => string;
  flexDirection?: 'row' | 'column';
  children?: JSX.Element;
}) {
  const viewport = signal({ width: 0, height: 0 });
  let scrollRef: ScrollRef | null = null;

  effect(() => {
    desktopState.zoomFactor();
    scrollRef?.scrollTo({ x: 0, y: 0, animated: false });
  });

  const contentStyle = () => {
    const z = desktopState.zoomFactor();
    const vp = viewport();
    const bg = props.backgroundColor?.();
    return {
      ...(vp.width > 0 && vp.height > 0
        ? { width: vp.width / z, height: vp.height / z }
        : { flex: 1, width: '100%' as const, height: '100%' as const }),
      position: 'relative' as const,
      ...(props.flexDirection ? { flexDirection: props.flexDirection } : {}),
      ...(bg ? { backgroundColor: bg } : {}),
    };
  };

  return (
    <Scroll
      ref={node => {
        scrollRef = node;
      }}
      onLayout={e => {
        const { width, height } = e.bounds.size;
        if (width > 0 && height > 0) {
          const prev = untracked(viewport);
          if (prev.width !== width || prev.height !== height) {
            viewport.set({ width, height });
          }
        }
      }}
      minimumZoomScale={DESKTOP_ZOOM_MIN}
      maximumZoomScale={DESKTOP_ZOOM_MAX}
      zoomScale={desktopState.zoomFactor()}
      zoomable={false}
      scrollable={false}
      bounces={false}
      bouncesZoom={false}
      scrollbar={false}
      centerContent={false}
      style={{
        flex: 1,
        width: '100%',
        height: '100%',
        ...(props.backgroundColor ? { backgroundColor: props.backgroundColor() } : {}),
      }}
    >
      <View testID={props.testID} style={contentStyle()}>
        {props.children}
      </View>
    </Scroll>
  );
}

function YuriDesktopShell() {
  const p = () => desktopPalette();
  const activeChatKey = computed(() => {
    const chat = desktopState.activeChat();
    return chat ? `${chat.kind}:${chat.id}:${chat.directory}` : '';
  });
  const [shell, setShell] = createStore({
    liveTitleOverride: null as { key: string; title: string } | null,
    contextUsage: null as DesktopContextUsage | null,
    assistantsVisited: untracked(() => desktopState.activeMainTab() === 'assistant'),
    visitedPluginPages: [] as string[],
  });
  const liveTitle = computed(() => {
    const key = activeChatKey();
    const override = shell.liveTitleOverride();
    if (key && override && override.key === key && override.title) {
      return override.title;
    }
    return desktopState.activeChat()?.title ?? '';
  });
  effect(() => {
    if (desktopState.activeMainTab() === 'assistant') {
      untracked(() => setShell('assistantsVisited', true));
    }
    if (desktopState.activeMainTab() === 'plugin') {
      const key = desktopState.activePluginPageKey();
      if (key) {
        untracked(() => {
          const prev = shell.visitedPluginPages();
          if (!prev.includes(key)) setShell('visitedPluginPages', [...prev, key]);
        });
      }
    }
  });

  const isAlive = createActive(() => true, false);
  const localPollTimer = createTimeout();
  const bootTimeoutTimer = createTimeout();
  const deferredCommandTimer = createTimeout();
  const deferShortcutCommand = (cmd: Parameters<typeof emitDesktopShortcutCommand>[0]) => {
    deferredCommandTimer.schedule(() => emitDesktopShortcutCommand(cmd), 0);
  };

  // Configure hidden custom titlebar on native desktop window (48px matching Electron)
  if (isDesktopAvailable) {
    const win = currentWindow();
    effect(() => {
      const z = desktopState.zoomFactor();
      const headerHeight = Math.max(28, Math.round(DESKTOP_GEOMETRY.headerHeight * z));
      win.set({
        title: 'Yuri',
        ...(platform.os === 'macos' ? { backdrop: 'sidebar' as const } : {}),
        titleBar: {
          style: 'hidden',
          height: headerHeight,
          controlsOffset: { x: 16, y: Math.max(8, Math.round(headerHeight / 2 - 7)) },
        },
      });
    });

    effect(() => {
      // Re-sync native application menu whenever language or custom shortcut overrides change.
      language();
      desktopShortcutOverrides();
      const mac = platform.os === 'macos';
      Menu.setApplicationMenu([
        ...(mac
          ? [
              {
                label: 'Yuri',
                submenu: [
                  { role: 'about' as const },
                  { type: 'separator' as const },
                  {
                    label: t('sessions.sidebar.footer.actions.settings'),
                    shortcut: menuShortcutFor('open_settings'),
                    onSelect: () => desktopOpenSettings(),
                  },
                  { type: 'separator' as const },
                  { role: 'hide' as const },
                  { role: 'hideOthers' as const },
                  { role: 'showAll' as const },
                  { type: 'separator' as const },
                  { role: 'quit' as const },
                ],
              },
            ]
          : []),
        ...buildDesktopMenus(deferShortcutCommand),
      ]);
    });
  }

  const REMOTE_STARTUP_TIMEOUT_MS = 12_000;
  const LOCAL_SYNC_WAIT_MS = 2_500;
  const [boot, setBoot] = createStore({
    phase: 'booting' as DesktopBootPhase,
    error: '',
    remoteLabel: '',
  });
  let bootAttempt = 0;
  let activeHostLane: ScopeLaneController | null = null;
  cleanup(() => {
    bootAttempt++;
    activeHostLane = null;
  });

  const isBootCurrent = (attempt: number) => untracked(isAlive) && attempt === bootAttempt;
  const isBootConnected = () =>
    app.online() || app.everConnectedForHost() || app.authExpired() || app.relayAuthFailed();

  function raceBootTimeout(work: Promise<unknown>, timeoutMs: number, onTimeout?: () => void) {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      bootTimeoutTimer.schedule(() => {
        if (settled) return;
        settled = true;
        onTimeout?.();
        resolve();
      }, timeoutMs);
      work.then(
        () => {
          bootTimeoutTimer.clear();
          if (settled) return;
          settled = true;
          resolve();
        },
        err => {
          bootTimeoutTimer.clear();
          if (settled) return;
          settled = true;
          reject(err);
        },
      );
    });
  }

  async function connectRemoteStartup(conn: Connection) {
    if (!untracked(isAlive)) return;
    const attempt = ++bootAttempt;
    setBoot({
      remoteLabel: conn.label?.trim() || '',
      error: '',
      phase: 'connecting-remote',
    });
    if (isBootConnected()) {
      setBoot('phase', 'ready');
      return;
    }

    let refreshError: unknown = null;
    let timedOut = false;
    try {
      await raceBootTimeout(refresh(), REMOTE_STARTUP_TIMEOUT_MS, () => {
        timedOut = true;
      });
    } catch (err) {
      refreshError = err;
    }
    if (!isBootCurrent(attempt)) return;
    if (isBootConnected()) {
      setBoot('phase', 'ready');
      return;
    }
    setBoot({
      error: timedOut
        ? ''
        : refreshError instanceof Error
          ? refreshError.message
          : refreshError
            ? String(refreshError)
            : '',
      phase: 'remote-error',
    });
  }

  async function ensureLocalServerReady(forceSelect = false) {
    if (!untracked(isAlive)) return;
    const attempt = ++bootAttempt;
    setBoot({ remoteLabel: '', error: '', phase: 'starting-local' });
    try {
      const result = (await native('desktop.localServer.ensure', {
        select: forceSelect || !app.connection(),
      })) as {
        status?: { openCodeReady?: boolean; openCodeRunning?: boolean; error?: string };
      } | null;
      if (!isBootCurrent(attempt)) return;
      await loadConnections({ forceReconnect: true });
      if (!isBootCurrent(attempt)) return;
      let initialRefresh: Promise<unknown> = refresh().catch(() => {});

      let openCodeReady = Boolean(
        result?.status?.openCodeReady || result?.status?.openCodeRunning,
      );
      if (!openCodeReady) {
        setBoot('phase', 'starting-opencode');
        // Poll `/health` while managed OpenCode finishes cold start (up to ~6s) so installed CLI never flashes onboarding.
        const deadline = Date.now() + 6000;
        while (isBootCurrent(attempt) && !openCodeReady && Date.now() < deadline) {
          const check = (await native('desktop.localServer.checkOpenCode').catch(() => null)) as {
            openCodeRunning?: boolean;
            isOpenCodeReady?: boolean;
            openCodeStarting?: boolean;
          } | null;
          if (!isBootCurrent(attempt)) return;
          if (check?.openCodeRunning || check?.isOpenCodeReady) {
            openCodeReady = true;
            break;
          }
          if (check && check.openCodeStarting === false) {
            break;
          }
          await new Promise<void>(resolve => {
            localPollTimer.schedule(resolve, 350);
          });
        }
        if (openCodeReady && isBootCurrent(attempt)) {
          initialRefresh = refresh().catch(() => {});
        }
      }
      if (!isBootCurrent(attempt)) return;
      if (!openCodeReady) {
        setBoot('phase', 'needs-opencode');
        return;
      }
      if (
        !app.online() &&
        !app.everConnectedForHost() &&
        app.projects().length === 0 &&
        app.sessions().length === 0
      ) {
        setBoot('phase', 'syncing');
        await raceBootTimeout(initialRefresh, LOCAL_SYNC_WAIT_MS).catch(() => {});
        if (!isBootCurrent(attempt)) return;
      }
      setBoot('phase', 'ready');
    } catch (err) {
      if (!isBootCurrent(attempt)) return;
      const msg = err instanceof Error ? err.message : String(err);
      // Mock / headless test hosts or explicit YURI_NSH_NO_LOCAL_SERVER=1 skip managed local server.
      if (
        msg.includes('local_server_disabled') ||
        msg.includes('unhandled') ||
        msg.includes('Unknown host') ||
        msg.includes('not registered') ||
        msg.includes('not found')
      ) {
        setBoot('phase', 'ready');
        return;
      }
      setBoot({ error: msg, phase: 'local-error' });
    }
  }

  // Bootstrap layout persistence, language, connections, and managed local Yuri server
  const initializeDesktop = async () => {
    const [savedLanguage] = await Promise.all([
      Storage.getItem('language'),
      hydrateDesktopLayout(),
      hydrateDesktopShortcutOverridesLocal(),
    ]);
    language.set(savedLanguage || 'system');
    await loadConnections();
    if (!untracked(isAlive)) return;

    const currentConn = app.connection();
    if (currentConn && currentConn.id !== 'local') {
      // User previously chose an explicit remote host; connect directly to it while keeping the splash up.
      await connectRemoteStartup(currentConn);
      return;
    }

    await ensureLocalServerReady(!currentConn);
  };
  void run(initializeDesktop, { retry: initializeDesktop, current: () => true });
  runtimeLifecycle();
  observeRuntime(() => {
    void run(refresh, { retry: refresh, current: () => true });
  });

  // Native primary modifier monitor (macOS NSEvent flagsChanged -> Cmd-hold session badges)
  ensureDesktopModifierMonitor();
  effect(() => {
    const active = lifecycle() === 'active';
    if (!active) {
      clearDesktopModHints();
      desktopLeaderKey.clear();
      return;
    }
    if (desktopHasOpenModal() || desktopState.activeMainTab() !== 'chat') {
      desktopLeaderKey.clear();
    }
  });

  const toggleServicesTab = (tab: 'instance' | 'usage') => {
    if (desktopState.activeMainTab() !== 'chat') {
      desktopOpenMainTab('chat');
    }
    if (desktopState.servicesMenuOpen() && desktopState.servicesTab() === tab) {
      setDesktopState('servicesMenuOpen', false);
    } else {
      setDesktopState({ servicesTab: tab, servicesMenuOpen: true });
    }
  };

  cleanup(
    subscribeDesktopShortcutCommand(cmd => {
      if (cmd !== 'toggle-services-menu') return;
      if (!app.connection() || desktopHasOpenModal()) return;
      toggleServicesTab('instance');
    }),
  );

  const isInChatOrNewSession = () =>
    !!app.connection() && desktopState.activeMainTab() === 'chat' && !desktopHasOpenModal();
  const isOnNewSessionDraft = () =>
    desktopState.activeMainTab() === 'chat' && desktopState.activeChat() === null;

  const stepVisibleSession = (delta: -1 | 1) => {
    clearDesktopModHints();
    if (!app.connection() || desktopHasOpenModal()) return;
    const slots = desktopVisibleSessionSlots();
    if (slots.length === 0) return;
    const active = desktopState.activeChat();
    const currentIdx =
      active?.kind === 'session' ? slots.findIndex(s => s.id === active.id) : -1;
    const nextIdx =
      currentIdx < 0
        ? delta > 0
          ? 0
          : slots.length - 1
        : (currentIdx + delta + slots.length) % slots.length;
    const target = slots[nextIdx];
    if (target) desktopOpenSession(target);
  };

  const archiveActiveSession = async () => {
    clearDesktopModHints();
    if (!app.connection() || desktopHasOpenModal()) return;
    const active = desktopState.activeChat();
    if (!active || active.kind !== 'session') return;
    const lane = activeHostLane ? untracked(activeHostLane.lane) : null;
    if (!lane?.current()) return;
    const slots = desktopVisibleSessionSlots();
    const currentIdx = slots.findIndex(s => s.id === active.id);
    const fallbackNext =
      currentIdx >= 0 ? (slots[currentIdx + 1] ?? slots[currentIdx - 1] ?? null) : null;
    try {
      await lane.request(`/api/yuri/sessions/${encodeURIComponent(active.id)}/archive`, 'PUT', {
        directory: active.directory,
        archivedAt: Date.now(),
      });
      if (!lane.current()) return;
      if (fallbackNext) desktopOpenSession(fallbackNext);
      else desktopOpenNewSession();
      desktopShowToast(t('sessions.sidebar.session.archive.success'), 'info');
      void run(refresh);
    } catch {
      if (lane.current()) {
        desktopShowToast(t('sessions.sidebar.session.archive.error'), 'error');
      }
    }
  };

  const switchAssistantBySlot = (index: number) => {
    clearDesktopModHints();
    if (!app.connection() || desktopHasOpenModal()) return;
    const bots = app.bots();
    const target = bots[index];
    if (!target) return;
    const botId = String(target.id ?? '');
    if (!botId) return;
    setDesktopState('selectedAssistantId', botId);
    desktopOpenMainTab('assistant');
  };

  const cycleServicesTab = () => {
    clearDesktopModHints();
    if (!app.connection() || desktopHasOpenModal()) return;
    if (desktopState.activeMainTab() !== 'chat') {
      desktopOpenMainTab('chat');
    }
    const order = ['instance', 'usage', 'mcp'] as const;
    if (!desktopState.servicesMenuOpen()) {
      setDesktopState('servicesMenuOpen', true);
      return;
    }
    const idx = order.indexOf(desktopState.servicesTab());
    setDesktopState('servicesTab', order[(idx + 1) % order.length]);
  };

  const cycleRightSidebarTab = () => {
    clearDesktopModHints();
    if (!app.connection() || desktopHasOpenModal()) return;
    if (!desktopState.contextPanelOpen() || !desktopState.rightSidebarOpen()) {
      desktopOpenRightSidebar(desktopState.rightSidebarTab());
      return;
    }
    const next = desktopState.rightSidebarTab() === 'files' ? 'git' : 'files';
    desktopOpenRightSidebar(next);
  };

  // Register Electron-aligned dynamic desktop keyboard shortcuts (reacts to custom overrides & terminal focus)
  let lastAbortEscapeAt = 0;
  effect(() => {
    if (desktopShortcutCaptureActive()) return;
    const overrides = desktopShortcutOverrides();
    const termFocused = desktopTerminalFocused() && desktopState.bottomTerminalOpen();
    const unbinds: Array<() => void> = [];

    const bindAction = (
      actionId: string,
      handler: () => void,
      options: KeyBindingOptions = { when: 'always' },
    ) => {
      for (const combo of getEffectiveDesktopShortcutCombos(actionId, overrides)) {
        unbinds.push(
          safeBindDesktopKeymap(shortcutComboToNshKeystroke(combo), handler, options),
        );
      }
    };
    const bindConnected = (
      actionId: string,
      handler: () => void,
      options?: KeyBindingOptions,
    ) => {
      bindAction(
        actionId,
        () => {
          clearDesktopModHints();
          if (!app.connection() || desktopHasOpenModal()) return;
          handler();
        },
        options,
      );
    };
    const bindChatAction = (
      actionId: string,
      handler: () => void,
      options: KeyBindingOptions = { when: 'always', overFocused: true },
    ) => {
      bindAction(
        actionId,
        () => {
          clearDesktopModHints();
          if (!isInChatOrNewSession()) return;
          handler();
        },
        options,
      );
    };

    bindAction('open_command_palette', () => {
      clearDesktopModHints();
      if (!app.connection()) return;
      desktopOpenCommandPalette();
    });
    bindAction('open_settings', () => {
      clearDesktopModHints();
      if (!app.connection()) return;
      if (desktopState.settingsOpen()) setDesktopState('settingsOpen', false);
      else desktopOpenSettings();
    });
    bindConnected('toggle_sidebar', () => desktopToggleSidebar());
    bindConnected('toggle_sidebar_view', () => {
      desktopConfigureDisclosureLayout(200);
      setDesktopState('sidebarView', prev => (prev === 'projects' ? 'tasks' : 'projects'));
      schedulePersistDesktopLayout();
    });
    bindConnected('toggle_right_sidebar', () => desktopToggleContextPanel());
    bindConnected('open_right_sidebar_files', () => desktopOpenRightSidebar('files'));
    bindConnected('open_right_sidebar_git', () => desktopOpenRightSidebar('git'));
    bindAction('cycle_right_sidebar_tab', cycleRightSidebarTab);
    bindConnected('open_browser_panel', () => {
      desktopToggleBrowserTab(
        desktopCurrentDirectory(app.projects()),
        t('contextPanel.mode.browser'),
      );
    });
    bindAction('close_context_panel_tab', () => {
      clearDesktopModHints();
      if (desktopHasOpenModal()) return;
      const activeId = desktopState.activeContextTabId();
      if (desktopState.contextPanelOpen() && activeId) {
        desktopCloseContextTab(activeId);
      }
    });
    bindConnected('toggle_terminal', () => desktopToggleBottomTerminal());
    bindConnected('toggle_terminal_expanded', () => {
      if (!desktopState.bottomTerminalOpen()) {
        setDesktopState({
          bottomTerminalOpen: true,
          bottomTerminalExpanded: true,
          activeMainTab: 'chat',
        });
      } else {
        setDesktopState('bottomTerminalExpanded', prev => !prev);
      }
      schedulePersistDesktopLayout();
    });
    bindConnected('open_new_terminal', () => emitDesktopShortcutCommand('open-new-terminal'));
    bindConnected('new_chat', () => desktopOpenNewSession());
    bindConnected('new_chat_worktree', () => {
      desktopOpenNewSession();
      deferShortcutCommand('open-draft-branch-picker');
    });
    bindConnected('new_mini_chat', () => {
      const active = desktopState.activeChat();
      if (active?.kind === 'session') {
        const session = app.sessions().find(s => s.id === active.id);
        if (session) openMiniChatWindow(session);
      }
    });
    bindConnected('focus_input', () => {
      if (
        desktopState.activeMainTab() !== 'chat' &&
        desktopState.activeMainTab() !== 'assistant'
      ) {
        desktopOpenMainTab('chat');
      }
      deferShortcutCommand('focus-input');
    });
    bindAction('archive_session', () => {
      void archiveActiveSession();
    });
    bindAction('cycle_theme', () => {
      clearDesktopModHints();
      cycleDesktopTheme();
    });
    const zoomInKeystrokes = getEffectiveDesktopShortcutCombos('zoom_in', overrides)
      .map(shortcutComboToNshKeystroke)
      .filter((k): k is string => Boolean(k));
    bindAction(
      'zoom_in',
      () => {
        clearDesktopModHints();
        desktopZoomIn();
      },
      { when: 'always', overFocused: true, repeat: true },
    );
    // Support Cmd+Shift+= (Cmd++) alongside default Cmd+= on keyboards where `+` is shifted.
    if (zoomInKeystrokes.includes('mod+plus') && !zoomInKeystrokes.includes('mod+shift+plus')) {
      unbinds.push(
        safeBindDesktopKeymap(
          'mod+shift+plus',
          () => {
            clearDesktopModHints();
            desktopZoomIn();
          },
          { when: 'always', overFocused: true, repeat: true },
        ),
      );
    }
    bindAction(
      'zoom_out',
      () => {
        clearDesktopModHints();
        desktopZoomOut();
      },
      { when: 'always', overFocused: true, repeat: true },
    );
    bindAction(
      'zoom_reset',
      () => {
        clearDesktopModHints();
        desktopResetZoom();
      },
      { when: 'always', overFocused: true },
    );
    bindAction('open_help', () => {
      clearDesktopModHints();
      desktopOpenShortcutsHelp();
    });
    // Keep `mod+shift+/` as a classic secondary fallback for the shortcuts dialog.
    unbinds.push(
      safeBindDesktopKeymap(
        'mod+shift+/',
        () => {
          clearDesktopModHints();
          desktopOpenShortcutsHelp();
        },
        { when: 'always' },
      ),
    );
    bindChatAction('open_model_selector', () => emitDesktopShortcutCommand('toggle-model-picker'));
    bindChatAction('cycle_thinking_variant', () => emitDesktopShortcutCommand('cycle-thinking-variant'));
    bindConnected(
      'toggle_dictation',
      () => {
        if (
          desktopState.activeMainTab() === 'chat' ||
          desktopState.activeMainTab() === 'assistant'
        ) {
          emitDesktopShortcutCommand('toggle-dictation');
        }
      },
      { when: 'always', overFocused: true },
    );
    bindConnected('open_usage', () => toggleServicesTab('usage'));
    bindConnected('toggle_services_menu', () => emitDesktopShortcutCommand('toggle-services-menu'));
    bindAction('cycle_services_tab', cycleServicesTab);

    // Quick-switch visible sidebar sessions (Mod+1..9) & assistants (Mod+Shift+1..4)
    for (let i = 0; i < 9; i++) {
      bindConnected(`switch_tab_${i + 1}`, () => {
        const target = desktopVisibleSessionSlots()[i];
        if (target) desktopOpenSession(target);
      });
    }
    for (let i = 0; i < 4; i++) {
      bindAction(`switch_assistant_${i + 1}`, () => switchAssistantBySlot(i));
    }

    // Session navigation (aligned with Web: Mod+Shift+[ / Mod+ArrowUp & Mod+Shift+] / Mod+ArrowDown)
    bindAction('previous_session', () => stepVisibleSession(-1));
    bindAction('next_session', () => stepVisibleSession(1));

    // Double-Escape aborts active run (passThrough so single Escape still closes popovers/modals)
    unbinds.push(
      safeBindDesktopKeymap(
        'escape',
        () => {
          if (!app.connection() || desktopHasOpenModal() || desktopLeaderKey.pending()) {
            lastAbortEscapeAt = 0;
            return;
          }
          if (
            desktopState.activeMainTab() !== 'chat' &&
            desktopState.activeMainTab() !== 'assistant'
          ) {
            lastAbortEscapeAt = 0;
            return;
          }
          const now = Date.now();
          if (now - lastAbortEscapeAt <= 600) {
            lastAbortEscapeAt = 0;
            emitDesktopShortcutCommand('abort-active-run');
          } else {
            lastAbortEscapeAt = now;
          }
        },
        { when: 'always', passThrough: true },
      ),
    );

    // Leader Key Chord Trigger (defaults to Ctrl+X, respects custom `leader_key` override)
    bindAction(
      'leader_key',
      () => {
        if (!isInChatOrNewSession()) return;
        desktopLeaderKey.arm();
      },
      { when: 'always', overFocused: true },
    );

    // Terminal-scoped shortcuts shadow global bindings while the terminal owns focus
    if (termFocused) {
      const terminalBindings = [
        ['new_terminal_tab', 'new-terminal-tab'],
        ['previous_terminal_tab', 'previous-terminal-tab'],
        ['next_terminal_tab', 'next-terminal-tab'],
      ] as const;
      for (const [actionId, command] of terminalBindings) {
        bindAction(
          actionId,
          () => {
            clearDesktopModHints();
            if (desktopHasOpenModal()) return;
            emitDesktopShortcutCommand(command);
          },
          { when: 'always', overFocused: true },
        );
      }
    }

    cleanup(() => {
      for (const unbind of unbinds) unbind();
    });
  });

  effect(() => {
    if (!desktopLeaderKey.pending()) return;
    const bindLeader = (handler: () => void, draftOnly = false) => () => {
      const ok = isInChatOrNewSession() && (!draftOnly || isOnNewSessionDraft());
      desktopLeaderKey.clear();
      if (ok) handler();
    };
    const unbind = keymap.bind(
      {
        m: bindLeader(() => emitDesktopShortcutCommand('toggle-model-picker')),
        a: bindLeader(() => emitDesktopShortcutCommand('toggle-agent-picker')),
        n: bindLeader(() => desktopOpenNewSession()),
        c: bindLeader(() => emitDesktopShortcutCommand('compact-session')),
        p: bindLeader(() => emitDesktopShortcutCommand('open-draft-project-picker'), true),
        b: bindLeader(() => emitDesktopShortcutCommand('open-draft-branch-picker'), true),
        escape: () => desktopLeaderKey.clear(),
      },
      { when: 'always', overFocused: true },
    );
    cleanup(unbind);
  });

  // Reset host-scoped desktop UI state on connection/authorization switch
  let lastHostScope = '';
  effect(() => {
    const conn = app.connection();
    const scope = conn ? `${conn.id}:${conn.authorizationID ?? ''}` : '';
    if (lastHostScope && scope !== lastHostScope) {
      untracked(() => {
        clearDesktopModHints();
        desktopLeaderKey.clear();
        desktopResetForHostSwitch();
        setShell({
          liveTitleOverride: null,
          contextUsage: null,
          assistantsVisited: false,
          visitedPluginPages: [],
        });
      });
    }
    lastHostScope = scope;
  });

  // Reset per-session context metadata whenever the active chat changes
  // (liveTitle is derived synchronously from activeChat()?.title so the header never blinks blank)
  effect(() => {
    activeChatKey();
    untracked(() => {
      setShell({ liveTitleOverride: null, contextUsage: null });
    });
  });

  const isConnected = () => !!app.connection();
  const needsReauth = () => app.authExpired() || app.relayAuthFailed();
  const isExclusive = () => desktopState.activeMainTab() !== 'chat';

  const sidebarPanel = createDesktopPanelMotion({
    axis: 'horizontal',
    open: () => desktopState.sidebarOpen(),
    size: () => desktopState.sidebarWidth(),
    minSize: DESKTOP_GEOMETRY.sidebarMinWidth,
    maxSize: DESKTOP_GEOMETRY.sidebarMaxWidth,
    durationMs: 200,
    skipAnimation: isDesktopLayoutHydrating,
  });

  const terminalPanel = createDesktopPanelMotion({
    axis: 'vertical',
    open: () => desktopState.bottomTerminalOpen(),
    expanded: () => desktopState.bottomTerminalExpanded(),
    size: () => desktopState.bottomTerminalHeight(),
    minSize: 80,
    maxSize: DESKTOP_GEOMETRY.bottomTerminalMaxHeight,
    durationMs: 220,
    skipAnimation: isDesktopLayoutHydrating,
  });

  const workbenchPanel = createDesktopPanelMotion({
    axis: 'horizontal',
    open: () => desktopState.contextPanelOpen(),
    expanded: () => desktopState.contextPanelExpanded(),
    size: () => desktopState.contextPanelWidth(),
    minSize: DESKTOP_GEOMETRY.contextPanelMinWidth,
    maxSize: DESKTOP_GEOMETRY.contextPanelMaxWidth,
    durationMs: 200,
    skipAnimation: isDesktopLayoutHydrating,
  });

  const showPrimaryChat = () => !workbenchPanel.open() || !workbenchPanel.expanded();
  const showChatAboveTerminal = () => !terminalPanel.open() || !terminalPanel.expanded();

  const applyRoundedSize = (target: typeof desktopState.sidebarWidth, raw: number) => {
    const next = Math.round(raw);
    if (next !== untracked(target)) {
      target.set(next);
      schedulePersistDesktopLayout();
    }
  };

  const openMiniChatWindow = (session: Session) => {
    if (!isDesktopAvailable) {
      desktopOpenSession(session);
      return;
    }
    const winId = `mini-chat:${session.id}`;
    const existing = Window.get(winId);
    if (existing) {
      existing.focus();
      return;
    }
    try {
      const mac = platform.os === 'macos';
      const target = {
        kind: 'session' as const,
        id: session.id,
        title: session.title,
        directory: session.directory,
      };
      Window.open(
        () => {
          const mp = () => desktopPalette();
          const win = currentWindow();
          effect(() => {
            const z = desktopState.zoomFactor();
            win.set({ titleBar: { style: 'hidden', height: Math.max(28, Math.round(40 * z)) } });
          });
          return (
            <DesktopZoomViewport
              testID={`desktop-mini-chat-window-${session.id}`}
              backgroundColor={() => mp().background}
              flexDirection="column"
            >
              <View
                desktop={{ windowDrag: true }}
                style={{
                  height: 40,
                  flexShrink: 0,
                  paddingLeft: mac ? Math.ceil(78 / desktopState.zoomFactor()) : 12,
                  paddingRight: 10,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  borderBottomWidth: 1,
                  borderBottomColor: mp().divider,
                  backgroundColor: mp().sidebar,
                }}
              >
                <Text
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 13,
                    fontWeight: '600',
                    color: mp().foreground,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                >
                  {session.title || t('sessions.switcher.draftTitle')}
                </Text>
                <View desktop={{ windowDrag: false }}>
                  <Button
                    accessibilityLabel={t('sessions.sidebar.session.menu.openMiniChatWindow')}
                    style={{
                      width: 26,
                      height: 26,
                      borderRadius: 6,
                      alignItems: 'center',
                      justifyContent: 'center',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: mp().hover }}
                    onPress={() => {
                      desktopOpenSession(session);
                      Window.get('main')?.focus();
                      win.close();
                    }}
                  >
                    <Icon name="external-link" size={14} color={mp().mutedForeground} />
                  </Button>
                </View>
              </View>
              <View style={{ flex: 1, minHeight: 0 }}>
                <DesktopChat target={target} />
              </View>
            </DesktopZoomViewport>
          );
        },
        {
          id: winId,
          title: session.title || t('sessions.switcher.draftTitle'),
          defaultSize: { width: 460, height: 640 },
          minSize: { width: 340, height: 420 },
          defaultPosition: 'parentCenter',
          level: 'floating',
          titleBar: { style: 'hidden', height: 40 },
          restoreBounds: true,
        },
      );
    } catch {
      desktopOpenSession(session);
      desktopShowToast(t('common.unavailable'), 'error');
    }
  };

  const remoteRecoveryActions = (): readonly DesktopStartupSplashAction[] => [
    {
      testID: 'desktop-startup-retry-remote',
      label: t('desktopHostSwitcher.actions.retry'),
      primary: true,
      onPress: () => {
        const current = app.connection();
        if (current && current.id !== 'local') {
          void connectRemoteStartup(current);
        } else {
          void ensureLocalServerReady(true);
        }
      },
    },
    {
      testID: 'desktop-startup-switch-local',
      label: t('desktopHostSwitcher.actions.switchToLocal'),
      onPress: () => {
        void ensureLocalServerReady(true);
      },
    },
    {
      testID: 'desktop-startup-choose-other',
      label: t('onboarding.remoteConnection.actions.chooseDifferentServer'),
      onPress: () => {
        bootAttempt++;
        void disconnectConnection()
          .catch(() => {})
          .finally(() => {
            if (untracked(isAlive)) setBoot('phase', 'ready');
          });
      },
    },
  ];

  const rootBackgroundColor = () =>
    platform.os === 'macos' && boot.phase() === 'ready' && isConnected()
      ? 'transparent'
      : p().background;

  return (
    <DesktopZoomViewport testID="desktop-app-root" backgroundColor={rootBackgroundColor}>
      <NativeAppearanceSync />
      <DesktopToastHost
        testID="desktop-error-toast"
        message={app.error() ? { title: app.error(), kind: 'error' } : desktopState.toast()}
        onDismiss={() => {
          app.error.set('');
          desktopDismissToast();
        }}
      />

      {/* Electron-aligned startup splash (keeps centered Yuri portrait mark steady across local & remote boot phases) */}
      <If when={isDesktopSplashPhase(boot.phase())}>
        <DesktopStartupSplash
          statusText={resolveDesktopStartupStatus(boot.phase(), {
            remoteHostLabel: boot.remoteLabel(),
          })}
          actions={boot.phase() === 'remote-error' ? remoteRecoveryActions() : undefined}
        />
      </If>

      {/* Electron-aligned Onboarding Chooser (OpenCode CLI setup or local server recovery) */}
      <If when={boot.phase() === 'needs-opencode' || boot.phase() === 'local-error'}>
        <DesktopOnboardingChooser
          mode={boot.phase() === 'local-error' ? 'local-error' : 'needs-opencode'}
          errorMessage={boot.error()}
          onLocalReady={() => {
            setBoot('phase', 'ready');
            void refresh();
          }}
          onRetryLocalServer={() => {
            setBoot('phase', 'starting-local');
            void ensureLocalServerReady(true);
          }}
        />
      </If>

      {/* Unconnected Welcome (only when local server is disabled/unavailable and no host is selected) */}
      <If when={boot.phase() === 'ready' && !isConnected()}>
        <DesktopConnectionSurface />
      </If>

      {/* Connected 3-Column + Bottom-Dock Electron Desktop Shell */}
      <If when={boot.phase() === 'ready' && isConnected()}>
        <View style={{ flex: 1, flexDirection: 'row', position: 'relative' }}>
          <Each of={app.connection() ? [app.connection()!] : []} key={connectionScopeKey}>
            {() => (
              <DesktopHostScopeBridge
                onAttach={lane => {
                  activeHostLane = lane;
                }}
                onDetach={lane => {
                  if (activeHostLane === lane) activeHostLane = null;
                }}
              />
            )}
          </Each>
          <DesktopGuiPluginCatalogProbe />
          {/* Persistent Top-Left Controls overlaying SidebarTopBar / Header */}
          <DesktopTitlebarLeftControls
            onOpenAppMenu={() => {
              if (isDesktopAvailable) {
                void Menu.popup(
                  buildDesktopMenus(deferShortcutCommand).map(m => ({ label: m.label, submenu: m.submenu })),
                );
              }
            }}
          />

          {/* Main Horizontal Split: Left Sidebar | Right Stage */}
          <ResizablePanelGroup
            axis="horizontal"
            disabled={!sidebarPanel.open() || sidebarPanel.animating()}
            style={{ flex: 1 }}
            handleClass={DESKTOP_SPLIT_HANDLE_CLASS}
            handleThumbClass={DESKTOP_SPLIT_THUMB_CLASS}
          >
            <ResizablePanel
              size={sidebarPanel.size()}
              minSize={sidebarPanel.minSize()}
              maxSize={sidebarPanel.maxSize()}
              fixed={sidebarPanel.fixed()}
              onResize={e => {
                if (sidebarPanel.open() && !sidebarPanel.animating()) {
                  applyRoundedSize(desktopState.sidebarWidth, e.size);
                }
              }}
            >
              <View
                ref={sidebarPanel.setSlotRef}
                onLayout={sidebarPanel.onSlotLayout}
                accessibilityElementsHidden={!sidebarPanel.open()}
                style={sidebarPanel.slotStyle()}
              >
                <View style={sidebarPanel.contentStyle()}>
                  <DesktopSidebar
                    onOpenFiles={dir => {
                      desktopState.draftDirectory.set(dir);
                      desktopOpenRightSidebar('files');
                    }}
                    onOpenChanges={dir => {
                      desktopState.draftDirectory.set(dir);
                      desktopOpenRightSidebar('git');
                    }}
                    onOpenMiniChat={openMiniChatWindow}
                  />
                </View>
              </View>
            </ResizablePanel>

            {/* Primary Stage (Exclusive views OR ChatWorkspace + ContextPanel) */}
            <ResizablePanel minSize={DESKTOP_GEOMETRY.primaryChatMinWidth}>
              <View style={{ flex: 1, flexDirection: 'column', backgroundColor: p().background }}>
                {/* Auth Expired / Relay Re-authorization Recovery Banner */}
                <If when={needsReauth()}>
                  <View
                    testID="desktop-reauth-banner"
                    style={{
                      flexShrink: 0,
                      paddingHorizontal: 16,
                      paddingVertical: 10,
                      backgroundColor: p().dark ? 'rgba(191, 97, 106, 0.18)' : 'rgba(218, 30, 40, 0.08)',
                      borderBottomWidth: 1,
                      borderBottomColor: p().error,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                    }}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
                      <Icon name="alert" size={16} color={p().error} />
                      <Text style={{ fontSize: 13, color: p().foreground, flex: 1 }}>
                        {app.relayAuthFailed()
                          ? t('sessionAuth.error.relayAuthDescription')
                          : t('settings.github.native.expired')}
                      </Text>
                    </View>
                    <Button
                      testID="desktop-reauth-reconnect"
                      style={{
                        height: 28,
                        paddingHorizontal: 12,
                        borderRadius: 8,
                        backgroundColor: p().buttonSolid,
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                      onPress={() => desktopOpenAddConnection()}
                    >
                      <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                        {t('sessionAuth.sshExpired.reconnect')}
                      </Text>
                    </Button>
                  </View>
                </If>

                {/* Assistants view kept mounted once visited so switching tabs preserves selected bot, scroll position, and draft */}
                <If when={shell.assistantsVisited()}>
                  <View
                    style={{
                      flex: 1,
                      minHeight: 0,
                      display: desktopState.activeMainTab() === 'assistant' ? 'flex' : 'none',
                    }}
                  >
                    <DesktopAssistantsView />
                  </View>
                </If>
                <If when={desktopState.activeMainTab() === 'schedule'}>
                  <DesktopSchedulesView />
                </If>
                <If when={desktopState.activeMainTab() === 'usage'}>
                  <DesktopUsageView />
                </If>
                <Each of={shell.visitedPluginPages()} key={pageKey => pageKey}>
                  {pageKey => (
                    <View
                      style={{
                        flex: 1,
                        minHeight: 0,
                        display:
                          desktopState.activeMainTab() === 'plugin' &&
                          desktopState.activePluginPageKey() === pageKey()
                            ? 'flex'
                            : 'none',
                      }}
                    >
                      <DesktopGuiPluginPageView pageKey={pageKey()} />
                    </View>
                  )}
                </Each>

                {/* Session Chat Workspace kept mounted via display so switching main tabs preserves live chat, unsaved editor tabs, and Host PTYs */}
                <View
                  style={{
                    flex: 1,
                    minHeight: 0,
                    display: isExclusive() ? 'none' : 'flex',
                  }}
                >
                  <ResizablePanelGroup
                    axis="horizontal"
                    disabled={
                      !workbenchPanel.open() ||
                      workbenchPanel.animating() ||
                      workbenchPanel.expanded()
                    }
                    style={{ flex: 1 }}
                    handleClass={DESKTOP_SPLIT_HANDLE_CLASS}
                    handleThumbClass={DESKTOP_SPLIT_THUMB_CLASS}
                  >
                    <ResizablePanel
                      size={showPrimaryChat() ? undefined : 0}
                      minSize={showPrimaryChat() ? DESKTOP_GEOMETRY.primaryChatMinWidth : 0}
                      maxSize={showPrimaryChat() ? undefined : 0}
                      fixed={!showPrimaryChat()}
                    >
                      <View
                        accessibilityElementsHidden={!showPrimaryChat()}
                        style={{
                          flex: 1,
                          flexDirection: 'column',
                          overflow: showPrimaryChat() ? undefined : 'hidden',
                          pointerEvents: showPrimaryChat() ? 'auto' : 'none',
                        }}
                      >
                        <DesktopHeader
                          sessionTitle={liveTitle()}
                          contextUsage={shell.contextUsage()}
                          onRefresh={() => { void run(refresh); }}
                        />
                        <View style={{ height: 1, backgroundColor: p().divider, flexShrink: 0 }} />

                        {/* Vertical Split: Primary Chat / Welcome | Bottom Terminal Dock */}
                        <ResizablePanelGroup
                          axis="vertical"
                          disabled={
                            !terminalPanel.open() ||
                            terminalPanel.animating() ||
                            terminalPanel.expanded()
                          }
                          style={{ flex: 1 }}
                          handleClass={DESKTOP_SPLIT_HANDLE_CLASS}
                          handleThumbClass={DESKTOP_SPLIT_THUMB_HORIZONTAL_CLASS}
                        >
                          <ResizablePanel
                            size={showChatAboveTerminal() ? undefined : 0}
                            minSize={showChatAboveTerminal() ? 180 : 0}
                            maxSize={showChatAboveTerminal() ? undefined : 0}
                            fixed={!showChatAboveTerminal()}
                          >
                            <View
                              accessibilityElementsHidden={!showChatAboveTerminal()}
                              style={{
                                flex: 1,
                                overflow: showChatAboveTerminal() ? undefined : 'hidden',
                                pointerEvents: showChatAboveTerminal() ? 'auto' : 'none',
                              }}
                            >
                              <If
                                when={desktopState.activeChat() !== null}
                                else={() => <DesktopNewSessionWelcome />}
                              >
                                <Each
                                  of={desktopState.activeChat() ? [desktopState.activeChat()!] : []}
                                  key={target => `${target.kind}:${target.id}:${target.directory}:${desktopState.sessionSyncRevision()[target.id] ?? 0}`}
                                >
                                  {target => {
                                    const targetKey = `${target().kind}:${target().id}:${target().directory}`;
                                    return (
                                      <DesktopChat
                                        target={target()}
                                        onTitleChange={title => {
                                          if (title && untracked(activeChatKey) === targetKey) {
                                            setShell('liveTitleOverride', { key: targetKey, title });
                                          }
                                        }}
                                        onContextUsageChange={usage => {
                                          if (untracked(activeChatKey) === targetKey) {
                                            setShell('contextUsage', usage);
                                          }
                                        }}
                                        onOpenFile={(path, dir) =>
                                          desktopOpenContextTab({
                                            id: `file:${path}`,
                                            kind: 'file',
                                            title: path.split('/').pop() || path,
                                            directory: dir,
                                            path,
                                          })
                                        }
                                        onOpenDiff={(dir, path) =>
                                          path
                                            ? desktopOpenFileDiff(dir, path)
                                            : desktopOpenRightSidebar('git')
                                        }
                                      />
                                    );
                                  }}
                                </Each>
                              </If>
                            </View>
                          </ResizablePanel>

                          <ResizablePanel
                            size={terminalPanel.size()}
                            minSize={terminalPanel.minSize()}
                            maxSize={terminalPanel.maxSize()}
                            fixed={terminalPanel.fixed()}
                            onResize={e => {
                              if (
                                terminalPanel.open() &&
                                !terminalPanel.animating() &&
                                !desktopState.bottomTerminalExpanded()
                              ) {
                                if (e.size <= 110) {
                                  desktopState.bottomTerminalOpen.set(false);
                                  schedulePersistDesktopLayout();
                                  return;
                                }
                                applyRoundedSize(desktopState.bottomTerminalHeight, e.size);
                              }
                            }}
                          >
                            <View
                              ref={terminalPanel.setSlotRef}
                              onLayout={terminalPanel.onSlotLayout}
                              accessibilityElementsHidden={!terminalPanel.open()}
                              style={terminalPanel.slotStyle()}
                            >
                              <View style={terminalPanel.contentStyle()}>
                                <DesktopTerminalDock />
                              </View>
                            </View>
                          </ResizablePanel>
                        </ResizablePanelGroup>
                      </View>
                    </ResizablePanel>

                    {/* Right Workbench Panel (ContextPanel + inner RightSidebar) */}
                    <ResizablePanel
                      size={workbenchPanel.size()}
                      minSize={workbenchPanel.minSize()}
                      maxSize={workbenchPanel.maxSize()}
                      fixed={workbenchPanel.fixed()}
                      onResize={e => {
                        if (
                          workbenchPanel.open() &&
                          !workbenchPanel.animating() &&
                          !desktopState.contextPanelExpanded()
                        ) {
                          applyRoundedSize(desktopState.contextPanelWidth, e.size);
                        }
                      }}
                    >
                      <View
                        ref={workbenchPanel.setSlotRef}
                        onLayout={workbenchPanel.onSlotLayout}
                        accessibilityElementsHidden={!workbenchPanel.open()}
                        style={workbenchPanel.slotStyle()}
                      >
                        <View style={workbenchPanel.contentStyle()}>
                          <DesktopWorkbench />
                        </View>
                      </View>
                    </ResizablePanel>
                  </ResizablePanelGroup>
                </View>
              </View>
            </ResizablePanel>
          </ResizablePanelGroup>

          {/* Desktop Modals & Overlays (internally animated via DesktopModalOverlay for enter + exit motion) */}
          <DesktopSettingsWindow />
          <DesktopCommandPalette />
          <DesktopShortcutsHelpDialog />
          <DesktopAddProjectDialog />
          <DesktopConnectionSurface
            modal
            open={() => desktopState.addConnectionDialogOpen()}
            onClose={() => desktopState.addConnectionDialogOpen.set(false)}
          />
          <NativeConfirmDialogHost />
        </View>
      </If>
    </DesktopZoomViewport>
  );
}

/**
 * Top-level Desktop entry rendering inside NSH's implicit main window
 * (configured via `currentWindow().set(...)` for hidden 48px titlebar and bounds).
 */
export function YuriDesktopApp() {
  return <YuriDesktopShell />;
}
