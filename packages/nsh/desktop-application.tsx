import {
  cleanup,
  computed,
  effect,
  host,
  keymap,
  lifecycle,
  platform,
  Scroll,
  signal,
  Storage,
  Text,
  untracked,
  UrlScheme,
  View,
  type JSX,
  type KeyBindingOptions,
  type ScrollRef,
} from 'nsh';
import { Button, ResizablePanel, ResizablePanelGroup } from 'nsh/base';
import {
  Application,
  currentWindow,
  focusedWindow,
  isAvailable as isDesktopAvailable,
  Menu,
  Window,
  type MenuItem,
  type WindowPlacement,
} from 'nsh/desktop';
import { eventSessionID, projectsFrom, record, sessionWorkLifecycleEvent, text, unwrap, type Connection, type Session } from './model';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import { nativeAppearance } from './appearance';
import { DesktopChromeSlot } from './desktop-chrome-slot';
import { createDesktopAppearance } from './desktop-appearance';
import { setWindowColorReader } from './appearance-colors';
import { assistantChatTarget } from './assistants';
import { orderedAssistants } from './assistants-core';
import { deepLinkSettingsPage, findDeepLinkSession, parseNativeDeepLink, resolveDeepLinkTarget } from './deep-links';
import { Icon } from './Icon';
import { NativeDesktopTtsMediaPlayer } from './tts-media-player';
import { language, setWindowLanguageReader, t } from './i18n';
import {
  createActive,
  createScopeLane,
  createStore,
  createTimeout,
  type ScopeLaneController,
} from './kit';
import { native } from './runtime';
import { flushAllDrafts } from './drafts';
import { deviceChatPreferences, deviceChatPreferenceStore } from './settings-preferences-device';
import {
  app,
  captureHostOperation,
  disconnectConnection,
  epoch,
  loadConnections,
  refresh,
  rootErrorActions,
  rootErrorFeedback,
  run,
  runtimeLifecycle,
  type SessionWorkSnapshot,
} from './state';
import { emptySessionWork } from './session-work';
import {
  DESKTOP_RETAINED_CHAT_MAX_ENTRIES,
  EMPTY_DESKTOP_RETAINED_CHAT_POOL,
  desktopChatMountKey,
  desktopChatSessionKey,
  desktopHostTransportScopeKey,
  pruneDesktopRetainedChatsForHostScope,
  releaseDeletedDesktopChat,
  reconcileDesktopRetainedChats,
  type DesktopRetainedChatEntry,
  type DesktopRetainedChatPoolState,
} from './desktop-session-pool';
import {
  desktopHostPool,
  HostRuntimeProvider,
  observeHostRuntime,
  registerDesktopHostRuntimeFallback,
  runWithHostRuntime,
  useHostRuntime,
} from './desktop-host-pool';
import {
  resolveSshHostId,
  type SshConnectionPhase,
} from './desktop-ssh-core';
import {
  closeDesktopMainWindow,
  focusAnyOpenDesktopWindow,
  getDesktopWindowRef,
  handleDesktopQuitFreeze,
  hasCompletedInitialDesktopStartup,
  listMiniChatWindowOwners,
  listOpenDesktopWindowIds,
  markInitialDesktopStartupCompleted,
  openNewDesktopWindow,
  primaryDesktopWindowOpen,
  registerDesktopWindowRef,
  restoreDesktopWindowSessionOnStartup,
  secondaryDesktopWindowIds,
  syncDesktopWindowPlacement,
  syncHostPoolFromNative,
} from './desktop-window-manager';
import {
  cancelDesktopQuitShortcut,
  installDesktopQuitShortcutMonitor,
} from './desktop-quit-shortcut';
import { miniChatOwnerWindowId, openDesktopMiniChatWindow } from './desktop-mini-chat';
import {
  installDesktopNotifications,
  observeDesktopNotificationHost,
} from './desktop-notifications';
import { hasNativeConfirmation, NativeConfirmDialogHost } from './confirm-dialog';
import { NativeActionSheetHost } from './native-action-menu';
import { installDesktopHostUpdateObserver, NativeClientUpdateNotice, requestClientUpdateCheck } from './settings-client-update';
import { DesktopStarPrompt } from './desktop-star-prompt';
import type { DesktopChatProps } from './desktop-chat';
import { DesktopAssistantsView } from './desktop-views';
import type { DesktopNewSessionWelcomeProps } from './desktop-new-session';
import {
  DesktopGuiPluginCatalogProbe,
  DesktopGuiPluginPageView,
  executeDesktopGuiPluginShortcut,
} from './desktop-gui-plugins';
import { createLazyComponent } from './lazy-component';
import {
  createDesktopPanelMotion,
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SPLIT_HANDLE_CLASS,
  DESKTOP_SPLIT_THUMB_CLASS,
  DESKTOP_SPLIT_THUMB_HORIZONTAL_CLASS,
  desktopConfigureDisclosureLayout,
  DesktopToastHost,
  resolveDesktopBoundedPanelExtent,
} from './desktop-motion';
import {
  DesktopOnboardingChooser,
  DesktopStartupSplash,
  isDesktopSplashPhase,
  resolveDesktopStartupStatus,
  type DesktopBootPhase,
  type DesktopStartupSplashAction,
} from './desktop-onboarding';
import {
  clearDesktopModHints,
  desktopShortcutsForWindow,
  desktopSessionSlotKey,
  emitDesktopShortcutCommand,
  ensureDesktopModifierMonitor,
  isDesktopTerminalFocused,
  readDesktopNavigableSessions,
  subscribeDesktopPrimaryModifier,
  subscribeDesktopShortcutCommand,
  type DesktopNavigableSession,
} from './desktop-shortcuts';
import { resolveDesktopAdjacentSession } from './desktop-sidebar-focus';
import { DesktopQuitShortcutHint } from './desktop-quit-shortcut-hint';
import { consumeDesktopSelectionShortcut } from './desktop-selection';
import {
  DESKTOP_SHORTCUT_ACTIONS,
  desktopShortcutOverrides,
  getEffectiveDesktopShortcutCombo,
  getEffectiveDesktopShortcutCombos,
  guiPluginShortcutToDesktopAction,
  hydrateDesktopShortcutOverridesLocal,
  safeBindDesktopKeymap,
  shortcutComboToNshKeystroke,
  syncDesktopShortcutOverridesFromHost,
} from './desktop-shortcut-registry';
import { DesktopSidebar } from './desktop-sidebar';
import { createDesktopSwarmCatalogController, type DesktopSwarmCatalogController } from './desktop-swarm-controller';
import { isSwarmChatTarget, isSwarmRemoteTarget, parseSwarmScopeGeneration } from './swarm-catalog-client';
import {
  createDesktopWindowState,
  DESKTOP_ZOOM_MAX,
  DESKTOP_ZOOM_MIN,
  DesktopWindowStateProvider,
  desktopCurrentDirectory,
  desktopHasOpenModal,
  desktopOpenAddConnection,
  desktopOpenAddProject,
  desktopOpenCommandPalette,
  desktopOpenFileDiff,
  desktopOpenLoginRedeem,
  desktopOpenNewSession,
  desktopOpenRightSidebar,
  desktopOpenSession,
  desktopOpenSettings,
  desktopOpenSetupTour,
  desktopOpenShortcutsHelp,
  desktopResetZoom,
  desktopRevalidateGitStatus,
  desktopState,
  desktopToggleBottomTerminal,
  desktopToggleContextPanel,
  desktopToggleSidebar,
  desktopZoomIn,
  desktopZoomOut,
  getDesktopWindowState,
  getFocusedDesktopWindowId,
  isDesktopWindowSessionRestoring,
  listDesktopWindowIds,
  persistDesktopWindowSession,
  runWithDesktopWindowState,
  setDesktopState,
  setDesktopWindowSessionRestoring,
  setFocusedDesktopWindowId,
  useDesktopWindowState,
  type DesktopContextUsage,
  useDesktopWindowActions,
} from './desktop-state';
import { archiveDesktopSessions } from './desktop-session-mutations';
import { cycleDesktopTheme, DESKTOP_GEOMETRY, desktopPalette, desktopStageOpaqueColor } from './desktop-theme';
import { DesktopHeader, DesktopTitlebarLeftControls, titleBarRightInset } from './desktop-titlebar';
import { DesktopRemoteDesktopWindows } from './desktop-remote-desktop-window';

const LazyDesktopChat = createLazyComponent<DesktopChatProps>(() =>
  import('./desktop-chat').then(m => m.DesktopChat),
);
const LazyDesktopNewSessionWelcome = createLazyComponent<DesktopNewSessionWelcomeProps>(() =>
  import('./desktop-new-session').then(m => m.DesktopNewSessionWelcome),
);
const LazyDesktopUsageView = createLazyComponent<{ catalog: DesktopSwarmCatalogController }>(() =>
  import('./desktop-usage').then(m => m.DesktopUsageView),
);
const LazyDesktopSchedulesView = createLazyComponent(() =>
  import('./desktop-schedules').then(m => m.DesktopSchedulesView),
);
const LazyDesktopSettingsWindow = createLazyComponent(() =>
  import('./desktop-settings-window').then(m => m.DesktopSettingsWindow),
);
const LazyDesktopCommandPalette = createLazyComponent<{ onOpenDraftMiniChat?: () => void }>(() =>
  import('./desktop-command-palette').then(m => m.DesktopCommandPalette),
);
const LazyDesktopShortcutsHelpDialog = createLazyComponent(() =>
  import('./desktop-command-palette').then(m => m.DesktopShortcutsHelpDialog),
);
const LazyDesktopAddProjectDialog = createLazyComponent(() =>
  import('./desktop-command-palette').then(m => m.DesktopAddProjectDialog),
);
const LazyDesktopConnectionSurface = createLazyComponent<{
  modal?: boolean;
  open?: () => boolean;
  onClose?: () => void;
}>(() => import('./desktop-command-palette').then(m => m.DesktopConnectionSurface));
const LazyDesktopLoginRedeemDialog = createLazyComponent<{
  login: () => import('../ui/src/lib/tandemLogin').TandemLogin | null;
  onClose: () => void;
}>(() => import('./desktop-login-invite').then(m => m.DesktopLoginRedeemDialog));
const LazyDesktopSetupTour = createLazyComponent<{
  open?: () => boolean;
  onSetupOpenCode?: () => void;
  firstRun?: boolean;
  onClose?: () => void;
  onStartChat?: (initialPrompt?: string) => void;
}>(() => import('./desktop-setup-tour').then(m => m.DesktopSetupTour));
const LazyDesktopWorkbench = createLazyComponent(() =>
  import('./desktop-workbench').then(m => m.DesktopWorkbench),
);
const LazyDesktopTerminalDock = createLazyComponent(() =>
  import('./desktop-terminal-dock').then(m => m.DesktopTerminalDock),
);

function menuShortcutFor(actionId: string): string | undefined {
  const combo = getEffectiveDesktopShortcutCombo(actionId);
  return shortcutComboToNshKeystroke(combo) ?? undefined;
}

function runInFocusedDesktopWindow(work: () => void) {
  const focusedId =
    (isDesktopAvailable ? focusedWindow()?.id : null) ??
    getFocusedDesktopWindowId() ??
    'main';
  const targetId = miniChatOwnerWindowId(focusedId) ??
    (focusedId.startsWith('yuri-setup-tour:') ? focusedId.slice('yuri-setup-tour:'.length) :
      focusedId === 'yuri-setup-tour' ? 'main' : focusedId);
  const winState = getDesktopWindowState(targetId);
  if (!winState) return;
  const connId =
    winState.boundConnectionId() ??
    runWithHostRuntime(null, app.connection)?.id ??
    null;
  const hostRuntime = connId ? desktopHostPool.getOrCreate(connId) : null;
  runWithDesktopWindowState(winState, () => runWithHostRuntime(hostRuntime, work));
}

const openNewWindowFromMenu = () => {
  openNewDesktopWindow();
};

const openNewSessionFromMenu = () => runInFocusedDesktopWindow(() => {
  if (!app.connection() || desktopHasOpenModal()) return;
  desktopOpenNewSession();
});

const openFindInConversationFromMenu = () => {
  const focusedId =
    (isDesktopAvailable ? focusedWindow()?.id : null) ??
    getFocusedDesktopWindowId() ??
    'main';
  if (miniChatOwnerWindowId(focusedId)) {
    emitDesktopShortcutCommand('find-in-conversation', focusedId);
    return;
  }
  runInFocusedDesktopWindow(() => {
    const winState = useDesktopWindowState();
    if (!app.connection() || desktopHasOpenModal() || isDesktopTerminalFocused(winState.windowId)) return;
    const tab = desktopState.activeMainTab();
    if ((tab === 'chat' && desktopState.activeChat()) || tab === 'assistant') {
      emitDesktopShortcutCommand('find-in-conversation', winState.windowId);
    }
  });
};

const openNewMiniChatFromMenu = () => runInFocusedDesktopWindow(() => {
  if (!app.connection() || desktopHasOpenModal()) return;
  const winState = useDesktopWindowState();
  const projects = app.projects();
  const directory = desktopCurrentDirectory(projects);
  const activeProject =
    projects.find(item => item.id === (desktopState.activeProjectId() ?? app.activeProjectId())) ?? null;
  openDesktopMiniChatWindow(
    {
      mode: 'draft',
      directory: directory || activeProject?.path || '',
      projectId: activeProject?.id ?? null,
      ownerWindowId: winState.windowId,
    },
    { renderZoomViewport: DesktopZoomViewport },
  );
});

function buildDesktopMenus(
  deferCommand: (cmd: Parameters<typeof emitDesktopShortcutCommand>[0]) => void,
): { label: string; submenu: MenuItem[] }[] {
  const mac = platform.os === 'macos';
  return [
    {
      label: t('layout.rightSidebar.files'),
      submenu: [
        {
          label: t('desktopHostSwitcher.actions.openInNewWindow'),
          shortcut: menuShortcutFor('new_window'),
          onSelect: openNewWindowFromMenu,
        },
        { type: 'separator' },
        {
          label: t('sessions.sidebar.header.actions.newSession'),
          shortcut: menuShortcutFor('new_chat'),
          onSelect: openNewSessionFromMenu,
        },
        {
          label: t('helpDialog.item.createNewWorktreeDraft'),
          shortcut: menuShortcutFor('new_chat_worktree'),
          onSelect: () => {
            runInFocusedDesktopWindow(() => {
              if (!app.connection() || desktopHasOpenModal()) return;
              desktopOpenNewSession();
              deferCommand('open-draft-branch-picker');
            });
          },
        },
        {
          label: t('settings.yuri.keyboardShortcuts.action.new_mini_chat.label'),
          shortcut: menuShortcutFor('new_mini_chat'),
          onSelect: openNewMiniChatFromMenu,
        },
        {
          label: t('sessions.sidebar.header.actions.addProject'),
          onSelect: () => {
            runInFocusedDesktopWindow(() => desktopOpenAddProject());
          },
        },
        { type: 'separator' },
        {
          label: t('sessions.sidebar.footer.actions.settings'),
          shortcut: menuShortcutFor('open_settings'),
          onSelect: () => {
            runInFocusedDesktopWindow(() => desktopOpenSettings());
          },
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
        { type: 'separator' },
        {
          label: t('chat.find.label'),
          onSelect: openFindInConversationFromMenu,
        },
      ],
    },
    {
      label: t('helpDialog.section.interface'),
      submenu: [
        {
          label: t('helpDialog.item.openCommandPalette'),
          shortcut: menuShortcutFor('open_command_palette'),
          onSelect: () => runInFocusedDesktopWindow(() => desktopOpenCommandPalette()),
        },
        {
          label: t('helpDialog.title'),
          shortcut: menuShortcutFor('open_help'),
          onSelect: () => runInFocusedDesktopWindow(() => desktopOpenShortcutsHelp()),
        },
        {
          label: t('tour.open'),
          onSelect: () => {
            runInFocusedDesktopWindow(() => {
              if (!app.connection()) return;
              desktopOpenSetupTour(true);
            });
          },
        },
        { type: 'separator' },
        {
          label: t('helpDialog.item.toggleSessionSidebar'),
          shortcut: menuShortcutFor('toggle_sidebar'),
          onSelect: () => runInFocusedDesktopWindow(() => desktopToggleSidebar()),
        },
        {
          label: t('helpDialog.item.toggleRightSidebar'),
          shortcut: menuShortcutFor('toggle_right_sidebar'),
          onSelect: () => runInFocusedDesktopWindow(() => desktopToggleContextPanel()),
        },
        {
          label: t('header.actions.toggleTerminalPanel'),
          shortcut: menuShortcutFor('toggle_terminal'),
          onSelect: () => runInFocusedDesktopWindow(() => desktopToggleBottomTerminal()),
        },
        { type: 'separator' },
        {
          label: t('helpDialog.item.cycleTheme'),
          shortcut: menuShortcutFor('cycle_theme'),
          onSelect: () => runInFocusedDesktopWindow(() => cycleDesktopTheme()),
        },
        { type: 'separator' },
        {
          label: t('helpDialog.item.zoomIn'),
          shortcut: menuShortcutFor('zoom_in'),
          onSelect: () => runInFocusedDesktopWindow(() => desktopZoomIn()),
        },
        {
          label: t('helpDialog.item.zoomOut'),
          shortcut: menuShortcutFor('zoom_out'),
          onSelect: () => runInFocusedDesktopWindow(() => desktopZoomOut()),
        },
        {
          label: t('helpDialog.item.zoomReset'),
          shortcut: menuShortcutFor('zoom_reset'),
          onSelect: () => runInFocusedDesktopWindow(() => desktopResetZoom()),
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
  swarmCatalog?: DesktopSwarmCatalogController;
}) {
  const { desktopHasOpenModal, desktopState } = useDesktopWindowActions();
  const runtime = useHostRuntime();
  const hostWin = isDesktopAvailable ? currentWindow() : null;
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
      if (runtime) void syncDesktopShortcutOverridesFromHost(runtime, runtime.captureHostOperation());
    });
  });

  let setupTourCheckedScope = '';
  const tourBlocked = () => desktopHasOpenModal() || desktopState.firstRunTourActive() || desktopState.setupTourOpen();
  effect(() => {
    const lane = scopeLane.lane();
    const projectsStatus = app.notificationCatalog().domains.projects;
    const conn = app.connection();
    const swarmPhase = props.swarmCatalog ? props.swarmCatalog.phase() : 'unconfigured';
    if (!lane || !conn || projectsStatus !== 'complete') return;
    // Defer first-run tour until Swarm auth phase settles; authenticated/revoked Swarm users
    // enter the workspace directly without triggering legacy local model onboarding.
    if (swarmPhase !== 'unconfigured') return;
    // Windows local setup already completed in the one-click chooser. Keep the tour available from the menu.
    if (platform.os === 'windows' && conn.id === 'local') return;
    const scopeId = `${conn.id}:${conn.url}`;
    if (setupTourCheckedScope === scopeId) return;
    setupTourCheckedScope = scopeId;
    const projectCount = untracked(app.projects).length;
    if (projectCount > 0 || untracked(tourBlocked)) return;
    void import('./desktop-setup-tour')
      .then(async m => {
        const saved = await m.readDesktopSetupTourProgress(scopeId);
        if (
          !lane.current() ||
          untracked(app.projects).length > 0 ||
          untracked(tourBlocked) ||
          (props.swarmCatalog && untracked(props.swarmCatalog.phase) !== 'unconfigured')
        ) {
          return;
        }
        if (m.shouldAutoOpenDesktopSetupTour({
          connected: true,
          projectsLoaded: true,
          projectCount: untracked(app.projects).length,
          dismissed: saved.dismissed,
        })) {
          desktopState.firstRunTourActive.set(true);
          if (hostWin) {
            hostWin.setBounds({ size: { width: 680, height: 588 }, animated: true });
            hostWin.center();
          }
        }
      })
      .catch(() => {});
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
  onViewportChange?: (size: { width: number; height: number }) => void;
  children?: JSX.Element;
}) {
  const { desktopState } = useDesktopWindowActions();
  const viewport = signal({ width: 0, height: 0 });
  let scrollRef: ScrollRef | null = null;

  effect(() => {
    desktopState.zoomFactor();
    viewport();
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
      overflow: 'hidden' as const,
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
            props.onViewportChange?.({ width, height });
          }
        }
      }}
      onScroll={e => {
        if (Math.abs(e.offset.x) > 0.5 || Math.abs(e.offset.y) > 0.5) {
          scrollRef?.scrollTo({ x: 0, y: 0, animated: false });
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
      <View testID={props.testID} class={desktopPalette().dark ? 'group/yuri-window-dark' : 'group/yuri-window-light'} style={contentStyle()}>
        {props.children}
      </View>
    </Scroll>
  );
}

function YuriDesktopShell(props: {
  windowId: string;
  isPrimaryWindow: boolean;
  sessionWork: () => SessionWorkSnapshot;
}) {
  const {
    desktopClearNavPreviewChat,
    desktopCloseActiveContextPanelTab,
    desktopClearSidebarEnterRename,
    desktopCurrentDirectory,
    desktopDismissToast,
    desktopHasOpenModal,
    desktopOpenAddConnection,
    desktopOpenCommandPalette,
    desktopOpenContextTab,
    desktopOpenFileDiff,
    desktopOpenMainTab,
    desktopOpenNewSession,
    desktopOpenRightSidebar,
    desktopOpenSession,
    desktopOpenSettings,
    desktopOpenShortcutsHelp,
    desktopRequestComposerFocus,
    desktopResetForHostSwitch,
    desktopResetZoom,
    desktopSetNavPreviewChat,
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
  } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const winState = useDesktopWindowState();
  const appearance = nativeAppearance.desktop?.();
  appearance?.mount();
  if (appearance && isDesktopAvailable && platform.os === 'macos') {
    effect(() => {
      const owner = focusedWindow()?.id ?? getFocusedDesktopWindowId() ?? 'main';
      if (owner !== props.windowId) return;
      void native('desktop.appIcon', { dark: appearance.scheme() === 'dark' }).catch(() => {});
    });
  }
  const activeChatKey = computed(() => {
    const chat = desktopState.activeChat();
    return chat ? desktopChatSessionKey(chat) : '';
  });
  const hostTransportScope = computed(() =>
    desktopHostTransportScopeKey(app.connection(), app.runtimeScope(), epoch()),
  );
  const activeChatMountKey = computed(() => {
    const chat = desktopState.activeChat();
    if (!chat) return '';
    const rev = desktopState.sessionSyncRevision()[chat.id] ?? 0;
    return desktopChatMountKey(chat, rev, hostTransportScope());
  });

  // Bounded warm LRU pool of recently visited DesktopChat views (max 3 per window).
  // Warm hits toggle `display` without remounting native List/viewport state, while
  // inactive entries pause SSE streams, polling, queries, and shortcuts via `active`.
  const retainedChats = signal<DesktopRetainedChatPoolState>(
    untracked(() => {
      const chat = desktopState.activeChat();
      if (!chat) return EMPTY_DESKTOP_RETAINED_CHAT_POOL;
      const rev = desktopState.sessionSyncRevision()[chat.id] ?? 0;
      const hostScope = hostTransportScope();
      return reconcileDesktopRetainedChats(EMPTY_DESKTOP_RETAINED_CHAT_POOL, {
        mountKey: desktopChatMountKey(chat, rev, hostScope),
        sessionKey: desktopChatSessionKey(chat),
        target: chat,
      });
    }),
  );
  const retainedChatEntries = computed(() => retainedChats().rendered);
  effect(() => {
    const runtime = useHostRuntime();
    if (!runtime) return;
    cleanup(runtime.subscribeEvents(event => {
      if (event.key !== 'global' || (event.type !== 'session.deleted' && event.type !== 'yuri:session-work')) return;
      const change = sessionWorkLifecycleEvent(event);
      if (change.type !== 'session.deleted') return;
      const id = eventSessionID(change) || text(record(change.body.info).id) || text(change.body.id);
      if (!id) return;
      const pool = untracked(retainedChats);
      const next = releaseDeletedDesktopChat(pool, id, untracked(activeChatMountKey));
      if (next !== pool) retainedChats.set(next);
    }));
  });
  const sessionTransitionToken = signal(0);
  let previousSessionStageKey = untracked(() => activeChatMountKey() || 'draft');

  // Keep active local session target in sync when `session.moved` relocates it to a new worktree/directory.
  effect(() => {
    const sessions = app.sessions();
    const chat = desktopState.activeChat();
    if (!chat || chat.kind !== 'session' || chat.remote) return;
    const match = sessions.find(session => session.id === chat.id);
    if (!match?.directory) return;
    const nextDir = normalizePath(match.directory);
    const prevDir = normalizePath(chat.directory);
    if (!nextDir || nextDir === prevDir) return;
    untracked(() => {
      const latest = desktopState.activeChat();
      if (!latest || latest.kind !== 'session' || latest.remote || latest.id !== chat.id) return;
      if (normalizePath(latest.directory) === nextDir) return;
      setDesktopState({
        activeChat: {
          ...latest,
          directory: match.directory,
          ...(match.title ? { title: match.title } : {}),
        },
        lastSessionDirectory: match.directory,
      });
      schedulePersistDesktopLayout();
    });
  });

  effect(() => {
    const chat = desktopState.activeChat();
    const hostScope = hostTransportScope();
    const revisions = desktopState.sessionSyncRevision();
    const rev = chat ? (revisions[chat.id] ?? 0) : 0;
    const nextEntry: DesktopRetainedChatEntry | null = chat
      ? {
          mountKey: desktopChatMountKey(chat, rev, hostScope),
          sessionKey: desktopChatSessionKey(chat),
          target: chat,
        }
      : null;
    const nextStageKey = nextEntry?.mountKey ?? 'draft';
    untracked(() => {
      if (nextStageKey !== previousSessionStageKey) {
        previousSessionStageKey = nextStageKey;
        if (!isDesktopLayoutHydrating()) {
          sessionTransitionToken.set(sessionTransitionToken() + 1);
        }
      }
      const prevPool = retainedChats();
      const prunedPool = pruneDesktopRetainedChatsForHostScope(prevPool, hostScope, revisions);
      const nextPool = reconcileDesktopRetainedChats(
        prunedPool,
        nextEntry,
        DESKTOP_RETAINED_CHAT_MAX_ENTRIES,
      );
      if (nextPool !== prevPool) retainedChats.set(nextPool);
    });
  });
  const [shell, setShell] = createStore({
    liveTitleOverride: null as { key: string; title: string } | null,
    contextUsage: null as DesktopContextUsage | null,
    visitedPluginPages: [] as string[],
    workbenchMounted: untracked(() => desktopState.contextPanelOpen()),
    terminalMounted: untracked(() => desktopState.bottomTerminalOpen()),
    settingsMounted: untracked(() => desktopState.settingsOpen()),
    paletteMounted: untracked(() => desktopState.commandPaletteOpen()),
    shortcutsMounted: untracked(() => desktopState.shortcutsHelpOpen()),
    addProjectMounted: untracked(() => desktopState.addProjectDialogOpen()),
    addConnectionMounted: untracked(() => desktopState.addConnectionDialogOpen()),
    loginRedeemMounted: untracked(() => desktopState.pendingLoginInvite() !== null),
    setupTourMounted: untracked(() => desktopState.setupTourOpen()),
  });
  const liveTitle = computed(() => {
    const preview = desktopState.navPreviewChat();
    if (preview) return preview.title ?? '';
    const key = activeChatKey();
    const override = shell.liveTitleOverride();
    if (key && override && override.key === key && override.title) {
      return override.title;
    }
    return desktopState.activeChat()?.title ?? '';
  });
  effect(() => {
    if (desktopState.contextPanelOpen()) {
      untracked(() => { if (!shell.workbenchMounted()) setShell('workbenchMounted', true); });
    }
    if (desktopState.bottomTerminalOpen()) {
      untracked(() => { if (!shell.terminalMounted()) setShell('terminalMounted', true); });
    }
    if (desktopState.settingsOpen()) {
      untracked(() => { if (!shell.settingsMounted()) setShell('settingsMounted', true); });
    }
    if (desktopState.commandPaletteOpen()) {
      untracked(() => { if (!shell.paletteMounted()) setShell('paletteMounted', true); });
    }
    if (desktopState.shortcutsHelpOpen()) {
      untracked(() => { if (!shell.shortcutsMounted()) setShell('shortcutsMounted', true); });
    }
    if (desktopState.addProjectDialogOpen()) {
      untracked(() => { if (!shell.addProjectMounted()) setShell('addProjectMounted', true); });
    }
    if (desktopState.addConnectionDialogOpen()) {
      untracked(() => { if (!shell.addConnectionMounted()) setShell('addConnectionMounted', true); });
    }
    if (desktopState.pendingLoginInvite() !== null) {
      untracked(() => { if (!shell.loginRedeemMounted()) setShell('loginRedeemMounted', true); });
    }
    if (desktopState.setupTourOpen()) {
      untracked(() => { if (!shell.setupTourMounted()) setShell('setupTourMounted', true); });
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
  const remoteStartupTimer = createTimeout();
  const deferredCommandTimer = createTimeout();
  const { desktopLeaderKey, desktopShortcutCaptureActive } = desktopShortcutsForWindow(winState);
  cleanup(() => desktopLeaderKey.clear());
  const deferShortcutCommand = (cmd: Parameters<typeof emitDesktopShortcutCommand>[0]) => {
    deferredCommandTimer.schedule(() => emitDesktopShortcutCommand(cmd, props.windowId), 0);
  };

  // Configure hidden custom titlebar on native desktop window (48px matching Electron)
  const hostWin = isDesktopAvailable ? currentWindow() : null;
  const requestWorkspaceClose = () => {
    if (!props.isPrimaryWindow) {
      getDesktopWindowRef(props.windowId)?.close();
      return;
    }
    // WindowRef.close() bypasses closeOnPress and destroys the implicit root.
    // Keep it alive for windows opened later, including from a remote workspace.
    cancelDesktopQuitShortcut(props.windowId);
    closeDesktopMainWindow(props.windowId);
    if (platform.os !== 'macos' && listOpenDesktopWindowIds().length === 0) {
      Application.quit();
      return;
    }
    hostWin?.hide();
  };
  if (hostWin) {
    const win = hostWin;
    registerDesktopWindowRef(props.windowId, win);
    // The implicit first window has no <Window onOpenChange> callback.
    // Intercept closePress with `closeOnPress: false` so hiding it frees all React/NSH views
    // while keeping implicit.node anchored at ROOT_ID (preventing focus loss in secondary windows
    // and enabling instant macOS Dock reopen). On Windows/Linux, quit once the last window closes.
    if (props.isPrimaryWindow) {
      cleanup(win.on('closePress', requestWorkspaceClose));
      cleanup(win.on('close', () => closeDesktopMainWindow(props.windowId)));
    }
    cleanup(() => {
      cancelDesktopQuitShortcut(props.windowId);
      registerDesktopWindowRef(props.windowId, null);
    });
    cleanup(
      win.on('focusChange', e => {
        const focused = Boolean(e.focused);
        const target = getDesktopWindowState(props.windowId);
        const wasFocused = target ? untracked(target.windowFocused) : false;
        target?.windowFocused.set(focused);
        if (focused) {
          setFocusedDesktopWindowId(props.windowId);
          if (!wasFocused) desktopRevalidateGitStatus(props.windowId);
        } else {
          desktopLeaderKey.clear();
          cancelDesktopQuitShortcut(props.windowId);
        }
      }),
    );
    cleanup(
      win.on('boundsChange', () => {
        syncDesktopWindowPlacement(props.windowId, win);
        void persistDesktopWindowSession();
      }),
    );
    effect(() => {
      const z = desktopState.zoomFactor();
      const headerHeight = Math.max(28, Math.round(DESKTOP_GEOMETRY.headerHeight * z));
      const conn = app.connection();
      const brandTitle = host.params.devMode === true ? 'Yuri Dev' : 'Yuri';
      const windowTitle =
        conn && conn.id !== 'local' && conn.label ? `${brandTitle} — ${conn.label}` : brandTitle;
      win.set({
        title: windowTitle,
        ...(props.isPrimaryWindow ? { closeOnPress: false } : {}),
        ...(platform.os === 'macos' ? { backdrop: 'sidebar' as const } : {}),
        titleBar: {
          style: 'hidden',
          height: headerHeight,
          controlsOffset: platform.os === 'macos' ? { x: 16, y: Math.max(8, Math.round(headerHeight / 2 - 7)) } : null,
        },
      });
    });
  }

  const REMOTE_STARTUP_TIMEOUT_MS = 12_000;
  const LOCAL_SYNC_WAIT_MS = 2_500;
  const [boot, setBoot] = createStore({
    phase: 'booting' as DesktopBootPhase,
    error: '',
    remoteLabel: '',
    sshPhase: null as SshConnectionPhase | null,
  });
  let bootAttempt = 0;
  let localServerUnavailable = false;
  let manualServerPicker = false;
  let localFallbackAttempted = false;
  let activeHostLane: ScopeLaneController | null = null;
  const activeHostLaneSig = signal<ScopeLaneController | null>(null);
  const swarmRetireListeners = new Set<(prev: import('./kit').ScopeLane | null) => void>();
  const swarmLaneListeners = new Set<(next: import('./kit').ScopeLane | null) => void>();
  let swarmLaneRelayCleanup: (() => void) | null = null;
  const attachDesktopHostLane = (lane: ScopeLaneController | null) => {
    const prev = activeHostLane;
    activeHostLane = lane;
    activeHostLaneSig.set(lane);
    if (swarmLaneRelayCleanup) {
      swarmLaneRelayCleanup();
      swarmLaneRelayCleanup = null;
    }
    if (prev && prev !== lane) {
      const prevScope = untracked(prev.lane);
      for (const fn of swarmRetireListeners) fn(prevScope);
    }
    if (lane) {
      const u1 = lane.onRetire(p => { for (const fn of swarmRetireListeners) fn(p); });
      const u2 = lane.onLane(n => { for (const fn of swarmLaneListeners) fn(n); });
      swarmLaneRelayCleanup = () => { u1(); u2(); };
      const currentScope = untracked(lane.lane);
      for (const fn of swarmLaneListeners) fn(currentScope);
    } else {
      for (const fn of swarmLaneListeners) fn(null);
    }
  };
  const desktopSwarmHostLane: ScopeLaneController = {
    lane: () => activeHostLaneSig()?.lane() ?? null,
    current: () => activeHostLaneSig()?.current() ?? false,
    displayCurrent: () => activeHostLaneSig()?.displayCurrent() ?? false,
    active: () => activeHostLaneSig()?.active() ?? false,
    get identityKey() {
      return activeHostLane?.identityKey ?? '';
    },
    capture: () => {
      if (!activeHostLane) throw new Error('page_operation_stale');
      return activeHostLane.capture();
    },
    onRetire: fn => {
      swarmRetireListeners.add(fn);
      return () => swarmRetireListeners.delete(fn);
    },
    onLane: fn => {
      swarmLaneListeners.add(fn);
      return () => swarmLaneListeners.delete(fn);
    },
  };
  const swarmCatalog = createDesktopSwarmCatalogController({
    hostLane: desktopSwarmHostLane,
    alive: () => isAlive() && boot.phase() === 'ready' && isConnected(),
    localProjects: () => app.projects(),
    localSessions: () => app.sessions(),
    searchQuery: () => desktopState.sidebarSearchQuery(),
    syncRevision: () => desktopState.remoteCatalogSyncRevision(),
    windowFocused: () => winState.windowFocused(),
  });
  // Authenticated Swarm enters the workspace directly; if the legacy first-run tour happened to be
  // open when Swarm authenticated (e.g. sign-in from another window/CLI), dismiss it immediately.
  effect(() => {
    if (!swarmCatalog.authenticated()) return;
    untracked(() => {
      if (desktopState.firstRunTourActive()) {
        desktopState.firstRunTourActive.set(false);
        if (hostWin) {
          hostWin.setBounds({ size: { width: 1280, height: 800 }, animated: true });
          hostWin.center();
        }
      }
    });
  });
  // Purge warm retained Swarm chats, active Swarm chat, and Swarm draft targets whenever
  // the authenticated Tandem account scope (issuerId + accountId + networkId) changes or signs out.
  let seenSwarmAccountScopeKey = untracked(swarmCatalog.accountScopeKey);
  effect(() => {
    const nextScopeKey = swarmCatalog.accountScopeKey();
    if (nextScopeKey === seenSwarmAccountScopeKey) return;
    seenSwarmAccountScopeKey = nextScopeKey;
    untracked(() => {
      const pool = retainedChats();
      const filteredRendered = pool.rendered.filter(entry => {
        if (!isSwarmChatTarget(entry.target)) return true;
        const entryAccount = parseSwarmScopeGeneration(entry.target.remote.scopeGeneration).accountScope ?? '';
        return Boolean(nextScopeKey && entryAccount === nextScopeKey);
      });
      if (filteredRendered.length !== pool.rendered.length) {
        const keptKeys = new Set(filteredRendered.map(e => e.mountKey));
        retainedChats.set({
          rendered: filteredRendered,
          lruKeys: pool.lruKeys.filter(k => keptKeys.has(k)),
        });
      }
      const curChat = desktopState.activeChat();
      if (isSwarmChatTarget(curChat)) {
        const chatAccount = parseSwarmScopeGeneration(curChat.remote.scopeGeneration).accountScope ?? '';
        if (!nextScopeKey || chatAccount !== nextScopeKey) {
          setDesktopState({ activeChat: null, navPreviewChat: null });
        }
      }
      const curDraft = desktopState.draftRemoteProject();
      if (curDraft && isSwarmRemoteTarget(curDraft.remote)) {
        const draftAccount = parseSwarmScopeGeneration(curDraft.remote.scopeGeneration).accountScope ?? '';
        if (!nextScopeKey || draftAccount !== nextScopeKey) {
          desktopState.draftRemoteProject.set(null);
        }
      }
    });
  });
  cleanup(() => {
    bootAttempt++;
    attachDesktopHostLane(null);
    swarmRetireListeners.clear();
    swarmLaneListeners.clear();
  });

  const isBootCurrent = (attempt: number) => untracked(isAlive) && attempt === bootAttempt;
  const isBootConnected = (connectionId: string) => {
    const current = useHostRuntime();
    const target = current?.connectionId === connectionId ? current : desktopHostPool.get(connectionId);
    return target?.connection()?.id === connectionId &&
      (target.online() || target.everConnectedForHost() || target.authExpired() || target.relayAuthFailed());
  };

  function raceBootTimeout(work: Promise<unknown>, timeoutMs: number) {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      bootTimeoutTimer.schedule(() => {
        if (settled) return;
        settled = true;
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

  async function connectRemoteStartup(conn: Pick<Connection, 'id' | 'label' | 'sshHostId'>) {
    if (!untracked(isAlive)) return;
    const attempt = ++bootAttempt;
    remoteStartupTimer.clear();
    setBoot({
      remoteLabel: conn.label?.trim() || '',
      error: '',
      sshPhase: null,
      phase: 'connecting-remote',
    });
    if (isBootConnected(conn.id)) {
      setBoot({ sshPhase: null, phase: 'ready' });
      return;
    }

    // A refresh can finish before the target gets its lease or recovers its transport.
    remoteStartupTimer.schedule(() => {
      if (!isBootCurrent(attempt) || untracked(boot.phase) !== 'connecting-remote') return;
      setBoot({ sshPhase: null, phase: isBootConnected(conn.id) ? 'ready' : 'remote-error' });
    }, REMOTE_STARTUP_TIMEOUT_MS);
    void desktopHostPool.get(conn.id)?.refresh().catch(() => {});
  }

  async function ensureLocalServerReady(forceSelect = false) {
    if (!untracked(isAlive)) return;
    manualServerPicker = false;
    const attempt = ++bootAttempt;
    setBoot({ remoteLabel: '', error: '', phase: 'starting-local' });
    try {
      const selectInNative = forceSelect && props.isPrimaryWindow;
      const result = (await native('desktop.localServer.ensure', {
        select: selectInNative,
      }, { timeout: 0 })) as {
        status?: { openCodeReady?: boolean; openCodeRunning?: boolean; error?: string };
      } | null;
      if (!isBootCurrent(attempt)) return;
      await loadConnections({ forceReconnect: selectInNative });
      const snapshot = await syncHostPoolFromNative();
      if (!isBootCurrent(attempt)) return;
      if (!snapshot?.connections.some(c => c.id === 'local')) {
        throw new Error('local_connection_unavailable');
      }
      localServerUnavailable = false;
      if (forceSelect || !untracked(winState.boundConnectionId)) {
        winState.boundConnectionId.set('local');
      }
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
        localServerUnavailable = true;
        setBoot('phase', 'ready');
        return;
      }
      setBoot({ error: msg, phase: 'local-error' });
    }
  }

  // Bootstrap layout persistence, language, connections, and managed local Yuri server
  const initializeDesktop = async () => {
    if (!props.isPrimaryWindow || hasCompletedInitialDesktopStartup()) {
      await Promise.all([
        winState.hydrateLayout(),
        untracked(deviceChatPreferences) === null
          ? deviceChatPreferenceStore.load().catch(() => null)
          : Promise.resolve(null),
      ]);
      if (!untracked(isAlive)) return;
      const boundId = untracked(winState.boundConnectionId);
      if (boundId === 'local' && !untracked(app.connections).some(conn => conn.id === 'local')) {
        await ensureLocalServerReady();
        return;
      }
      if (boundId && boundId !== 'local') {
        const boundConn = untracked(app.connections).find(c => c.id === boundId);
        if (boundConn) {
          await connectRemoteStartup(boundConn);
          return;
        }
      }
      setBoot('phase', 'ready');
      return;
    }

    const [savedLanguage] = await Promise.all([
      Storage.getItem('language'),
      hydrateDesktopLayout(),
      hydrateDesktopShortcutOverridesLocal(),
      deviceChatPreferenceStore.load().catch(() => null),
    ]);
    language.set(savedLanguage || 'system');
    await loadConnections();
    await syncHostPoolFromNative();
    if (!untracked(isAlive)) return;

    await restoreDesktopWindowSessionOnStartup({
      ensureLocalReady: ensureLocalServerReady,
      connectRemotePrimary: connectRemoteStartup,
    });
    markInitialDesktopStartupCompleted();
  };
  void run(initializeDesktop, { retry: initializeDesktop, current: () => true });
  effect(() => winState.setState('deepLinkReady', boot.phase() === 'ready'));

  // Persist multi-window session whenever this window's route or bound connection changes
  effect(() => {
    winState.boundConnectionId();
    desktopState.activeMainTab();
    desktopState.activeChat();
    if (boot.phase() !== 'ready') return;
    untracked(() => {
      void persistDesktopWindowSession();
    });
  });

  // Transition out of connecting/remote-error state as soon as the window's bound host becomes online
  effect(() => {
    const phase = boot.phase();
    if (phase !== 'connecting-remote' && phase !== 'remote-error') return;
    const boundId = winState.boundConnectionId();
    if (boundId && boundId !== 'local' && isBootConnected(boundId)) {
      remoteStartupTimer.clear();
      setBoot({ error: '', sshPhase: null, phase: 'ready' });
    }
  });
  let wasLifecycleActive = untracked(() => lifecycle() === 'active');
  effect(() => {
    const active = lifecycle() === 'active';
    const resumed = !wasLifecycleActive && active;
    wasLifecycleActive = active;
    if (!active) {
      clearDesktopModHints();
      desktopLeaderKey.clear();
      void flushAllDrafts().catch(() => {});
      return;
    }
    if (resumed && untracked(winState.windowFocused)) {
      desktopRevalidateGitStatus(props.windowId);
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
    subscribeDesktopShortcutCommand((cmd, targetWindowId) => {
      if (cmd !== 'toggle-services-menu') return;
      if (targetWindowId && targetWindowId !== props.windowId) return;
      if (!app.connection() || desktopHasOpenModal()) return;
      toggleServicesTab('instance');
    }),
  );

  const isInChatOrNewSession = () =>
    !!app.connection() && desktopState.activeMainTab() === 'chat' && !desktopHasOpenModal();
  const isOnNewSessionDraft = () =>
    desktopState.activeMainTab() === 'chat' && desktopState.activeChat() === null;

  const DESKTOP_SESSION_STEP_RAPID_WINDOW_MS = 380;
  const DESKTOP_SESSION_STEP_COMMIT_DELAY_MS = 140;
  let lastSessionStepAt = 0;
  let pendingStepTarget: DesktopNavigableSession | null = null;
  let pendingStepTimer: ReturnType<typeof setTimeout> | undefined;

  const cancelPendingSessionStep = () => {
    if (pendingStepTimer !== undefined) {
      clearTimeout(pendingStepTimer);
      pendingStepTimer = undefined;
    }
    pendingStepTarget = null;
    desktopClearNavPreviewChat();
  };

  const flushPendingSessionStep = () => {
    if (pendingStepTimer !== undefined) {
      clearTimeout(pendingStepTimer);
      pendingStepTimer = undefined;
    }
    const target = pendingStepTarget;
    pendingStepTarget = null;
    if (!target) {
      desktopClearNavPreviewChat();
      return;
    }
    if (!app.connection() || desktopHasOpenModal()) {
      desktopClearNavPreviewChat();
      return;
    }
    const active = untracked(desktopState.activeChat);
    const sameActive =
      untracked(desktopState.activeMainTab) === 'chat' &&
      active?.kind === 'session' &&
      desktopSessionSlotKey(active) === desktopSessionSlotKey(target);
    if (sameActive) {
      desktopClearNavPreviewChat();
      return;
    }
    desktopOpenSession(target);
  };

  cleanup(
    subscribeDesktopPrimaryModifier(held => {
      if (!held && pendingStepTarget) {
        runWithDesktopWindowState(props.windowId, flushPendingSessionStep);
      }
    }),
  );
  cleanup(cancelPendingSessionStep);

  effect(() => {
    desktopState.activeChat();
    desktopState.activeMainTab();
    app.connection();
    if (pendingStepTarget) {
      if (pendingStepTimer !== undefined) {
        clearTimeout(pendingStepTimer);
        pendingStepTimer = undefined;
      }
      pendingStepTarget = null;
      untracked(desktopClearNavPreviewChat);
    }
  });

  const stepVisibleSession = (delta: -1 | 1) => {
    clearDesktopModHints();
    if (!app.connection() || desktopHasOpenModal()) return;
    const sessions = readDesktopNavigableSessions(props.windowId);
    const active = untracked(desktopState.activeChat);
    const activeKey = pendingStepTarget
      ? desktopSessionSlotKey(pendingStepTarget)
      : active?.kind === 'session'
        ? desktopSessionSlotKey(active)
        : null;
    const target = resolveDesktopAdjacentSession(sessions, activeKey, delta, desktopSessionSlotKey);
    if (!target) return;

    const now = Date.now();
    const isRapid = pendingStepTarget !== null || now - lastSessionStepAt <= DESKTOP_SESSION_STEP_RAPID_WINDOW_MS;
    lastSessionStepAt = now;

    if (!isRapid) {
      desktopOpenSession(target);
      return;
    }

    pendingStepTarget = target;
    desktopSetNavPreviewChat(target);
    if (pendingStepTimer !== undefined) clearTimeout(pendingStepTimer);
    pendingStepTimer = setTimeout(() => {
      pendingStepTimer = undefined;
      runWithDesktopWindowState(props.windowId, flushPendingSessionStep);
    }, DESKTOP_SESSION_STEP_COMMIT_DELAY_MS);
  };

  const archiveActiveSession = async () => {
    clearDesktopModHints();
    if (pendingStepTarget) flushPendingSessionStep();
    if (!app.connection() || desktopHasOpenModal()) return;
    const active = desktopState.activeChat();
    if (!active || active.kind !== 'session') return;
    const lane = activeHostLane ? untracked(activeHostLane.lane) : null;
    if (!lane?.current()) return;
    const target = runWithDesktopWindowState(winState, () => app.sessions().find(item => item.id === active.id))
      ?? { id: active.id, title: active.title ?? '', directory: active.directory, updated: 0 };
    await runWithDesktopWindowState(winState, () => archiveDesktopSessions(lane, [target], { settle: desktopState.sidebarView() === 'tasks' }));
  };

  const switchAssistantBySlot = (index: number) => {
    clearDesktopModHints();
    if (!app.connection() || desktopHasOpenModal()) return;
    const target = orderedAssistants(app.bots())[index];
    if (!target) return;
    const botId = String(target.id ?? '');
    if (!botId) return;
    setDesktopState('selectedAssistantId', botId);
    desktopOpenMainTab('assistant');
    desktopRequestComposerFocus(`assistant:${botId}`);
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

  // Reactive: callers read it inside an effect so shortcuts are bound only while this window is focused.
  const isThisWindowFocused = () => {
    if (!isDesktopAvailable) return true;
    const focused = focusedWindow();
    if (!focused) return props.isPrimaryWindow;
    return focused.id === props.windowId;
  };

  // Register Electron-aligned dynamic desktop keyboard shortcuts (reacts to custom overrides & terminal focus)
  effect(() => {
    if (desktopShortcutCaptureActive() || !isThisWindowFocused()) return;
    const overrides = desktopShortcutOverrides();
    const termFocused =
      desktopState.activeMainTab() === 'chat' &&
      desktopState.bottomTerminalOpen() &&
      isDesktopTerminalFocused(props.windowId);
    const unbinds: Array<() => void> = [];

    const scopedOptions = (options: KeyBindingOptions = { when: 'always' }): KeyBindingOptions =>
      props.isPrimaryWindow ? options : { ...options, scope: 'window' };

    const bindAction = (
      actionId: string,
      handler: () => void,
      options: KeyBindingOptions = { when: 'always' },
    ) => {
      const boundOptions = scopedOptions(options);
      for (const combo of getEffectiveDesktopShortcutCombos(actionId, overrides)) {
        unbinds.push(
          safeBindDesktopKeymap(
            shortcutComboToNshKeystroke(combo),
            () => {
              desktopClearSidebarEnterRename();
              handler();
            },
            boundOptions,
          ),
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
    bindConnected('toggle_prompt_navigator', () => {
      if (desktopState.activeMainTab() !== 'chat' || !desktopState.promptNavigatorEnabled()) return;
      emitDesktopShortcutCommand('toggle-prompt-navigator', props.windowId);
    }, { when: 'always', overFocused: true });
    bindConnected('toggle_sidebar_view', () => {
      desktopConfigureDisclosureLayout(200);
      setDesktopState({
        sidebarOpen: true,
        sidebarView: untracked(desktopState.sidebarView) === 'projects' ? 'tasks' : 'projects',
      });
      schedulePersistDesktopLayout();
    });
    bindConnected('toggle_right_sidebar', () => desktopToggleContextPanel());
    bindConnected('open_right_sidebar_files', () => desktopOpenRightSidebar('files'));
    bindConnected('open_right_sidebar_git', () => desktopOpenRightSidebar('git'));
    bindAction('cycle_right_sidebar_tab', cycleRightSidebarTab);
    bindConnected('open_browser_panel', () => {
      if (consumeDesktopSelectionShortcut('chat', props.windowId)) return;
      desktopToggleBrowserTab(
        desktopCurrentDirectory(app.projects()),
        t('contextPanel.mode.browser'),
        undefined,
        desktopState.activeChat()?.remote ?? desktopState.draftRemoteProject()?.remote,
      );
    });
    bindAction(
      'close_context_panel_tab',
      () => {
        clearDesktopModHints();
        if (desktopHasOpenModal()) return;
        if (desktopState.activeMainTab() === 'chat') {
          if (isDesktopTerminalFocused(props.windowId) && desktopState.bottomTerminalOpen()) {
            emitDesktopShortcutCommand('close-terminal-tab', props.windowId);
            return;
          }
          if (desktopCloseActiveContextPanelTab()) return;
        }
        requestWorkspaceClose();
      },
      { when: 'always', overFocused: true },
    );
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
    bindAction('new_window', () => {
      clearDesktopModHints();
      openNewDesktopWindow();
    });
    bindConnected('open_new_terminal', () => emitDesktopShortcutCommand('open-new-terminal', props.windowId));
    bindConnected('new_chat', () => desktopOpenNewSession());
    bindConnected('new_chat_worktree', () => {
      desktopOpenNewSession();
      deferShortcutCommand('open-draft-branch-picker');
    });
    bindConnected('new_mini_chat', () => {
      openDraftMiniChatWindow();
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
      runInFocusedDesktopWindow(() => cycleDesktopTheme());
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
    bindChatAction('open_model_selector', () => emitDesktopShortcutCommand('toggle-model-picker', props.windowId));
    if (!termFocused) {
      bindChatAction('cycle_thinking_variant', () => emitDesktopShortcutCommand('cycle-thinking-variant', props.windowId));
    }
    bindConnected(
      'toggle_dictation',
      () => {
        if (
          desktopState.activeMainTab() === 'chat' ||
          desktopState.activeMainTab() === 'assistant'
        ) {
          emitDesktopShortcutCommand('toggle-dictation', props.windowId);
        }
      },
      { when: 'always', overFocused: true },
    );
    bindConnected('open_usage', () => toggleServicesTab('usage'));
    bindConnected('toggle_services_menu', () => {
      if (consumeDesktopSelectionShortcut('btw', props.windowId)) return;
      emitDesktopShortcutCommand('toggle-services-menu', props.windowId);
    });
    bindAction('cycle_services_tab', cycleServicesTab);

    // Quick-switch visible sidebar sessions (Mod+1..9) & assistants (Mod+Shift+1..4)
    for (let i = 0; i < 9; i++) {
      bindConnected(`switch_tab_${i + 1}`, () => {
        const target = readDesktopNavigableSessions(props.windowId)[i];
        if (target) desktopOpenSession(target);
      });
    }
    for (let i = 0; i < 4; i++) {
      bindAction(`switch_assistant_${i + 1}`, () => switchAssistantBySlot(i));
    }

    // Session navigation (aligned with Web: Mod+Shift+[ / Mod+ArrowUp & Mod+Shift+] / Mod+ArrowDown)
    bindAction('previous_session', () => stepVisibleSession(-1), { when: 'always', repeat: true });
    bindAction('next_session', () => stepVisibleSession(1), { when: 'always', repeat: true });

    // Default double-Escape abort (with 3000ms prompt + input focus guard) is owned by `DesktopChat`.
    // Custom non-Escape `abort_run` overrides still bind globally to trigger an immediate abort.
    for (const combo of getEffectiveDesktopShortcutCombos('abort_run', overrides)) {
      const keystroke = shortcutComboToNshKeystroke(combo);
      if (!keystroke || keystroke === 'escape') continue;
      unbinds.push(
        safeBindDesktopKeymap(
          keystroke,
          () => {
            if (!app.connection() || desktopHasOpenModal() || desktopLeaderKey.pending()) return;
            if (
              desktopState.activeMainTab() !== 'chat' &&
              desktopState.activeMainTab() !== 'assistant'
            ) {
              return;
            }
            emitDesktopShortcutCommand('abort-active-run', props.windowId);
          },
          scopedOptions({ when: 'always', overFocused: true }),
        ),
      );
    }

    const termOpenInChat =
      desktopState.activeMainTab() === 'chat' &&
      desktopState.bottomTerminalOpen();

    // `new_terminal_tab` (Cmd+T) works whenever the terminal owns focus, and also whenever
    // the bottom terminal dock is open in chat (e.g. viewing a running background shell)
    // unless customized to a combo used by a non-terminal global shortcut.
    if (termOpenInChat) {
      const hasGlobalNewTabConflict =
        !termFocused &&
        getEffectiveDesktopShortcutCombos('new_terminal_tab', overrides).some(combo =>
          DESKTOP_SHORTCUT_ACTIONS.some(
            action =>
              action.id !== 'new_terminal_tab' &&
              action.context !== 'terminal' &&
              getEffectiveDesktopShortcutCombos(action.id, overrides).includes(combo),
          ),
        );
      if (termFocused || !hasGlobalNewTabConflict) {
        bindAction(
          'new_terminal_tab',
          () => {
            clearDesktopModHints();
            if (desktopHasOpenModal()) return;
            emitDesktopShortcutCommand('new-terminal-tab', props.windowId);
          },
          { when: 'always', overFocused: true },
        );
      }
    }

    // Terminal-scoped tab navigation shadows global session-switch bindings while focused
    if (termFocused) {
      const terminalBindings = [
        ['previous_terminal_tab', 'previous-terminal-tab'],
        ['next_terminal_tab', 'next-terminal-tab'],
      ] as const;
      for (const [actionId, command] of terminalBindings) {
        bindAction(
          actionId,
          () => {
            clearDesktopModHints();
            if (desktopHasOpenModal()) return;
            emitDesktopShortcutCommand(command, props.windowId);
          },
          { when: 'always', overFocused: true },
        );
      }
    }

    cleanup(() => {
      for (const unbind of unbinds) unbind();
    });
  });

  // Bind GUI plugin global shortcuts natively without spawning hidden WebViews
  effect(() => {
    if (desktopShortcutCaptureActive() || !isThisWindowFocused()) return;
    const shortcuts = desktopState.guiPluginShortcuts();
    if (shortcuts.length === 0) return;
    const overrides = desktopShortcutOverrides();
    const options: KeyBindingOptions = props.isPrimaryWindow
      ? { when: 'always', overFocused: true }
      : { when: 'always', overFocused: true, scope: 'window' };
    const unbinds: Array<() => void> = [];
    for (const shortcut of shortcuts) {
      const action = guiPluginShortcutToDesktopAction(shortcut);
      for (const combo of getEffectiveDesktopShortcutCombos(action, overrides)) {
        unbinds.push(
          safeBindDesktopKeymap(
            shortcutComboToNshKeystroke(combo),
            () => {
              clearDesktopModHints();
              if (!app.connection() || desktopHasOpenModal()) return;
              runWithDesktopWindowState(winState, () => executeDesktopGuiPluginShortcut(shortcut, props.windowId));
            },
            options,
          ),
        );
      }
    }
    cleanup(() => {
      for (const unbind of unbinds) unbind();
    });
  });

  // Reorder the currently focused session with Cmd+Shift+Up/Down without rebinding all global shortcuts on session switch
  const canMoveFocusedSession = computed(
    () =>
      Boolean(app.connection()) &&
      desktopState.activeMainTab() === 'chat' &&
      desktopState.activeChat()?.kind === 'session' &&
      !desktopState.renamingSessionId() &&
      !desktopHasOpenModal() &&
      !desktopState.sessionSwitcherOpen() &&
      !(desktopState.bottomTerminalOpen() && isDesktopTerminalFocused(props.windowId)),
  );
  effect(() => {
    if (desktopShortcutCaptureActive() || !canMoveFocusedSession() || !isThisWindowFocused()) return;
    const overrides = desktopShortcutOverrides();
    const unbinds: Array<() => void> = [];
    const options: KeyBindingOptions = props.isPrimaryWindow
      ? { when: 'always', overFocused: true, repeat: true }
      : { when: 'always', overFocused: true, repeat: true, scope: 'window' };
    const bindings = [
      ['move_session_up', 'move-session-up'],
      ['move_session_down', 'move-session-down'],
    ] as const;
    for (const [actionId, command] of bindings) {
      for (const combo of getEffectiveDesktopShortcutCombos(actionId, overrides)) {
        unbinds.push(
          safeBindDesktopKeymap(
            shortcutComboToNshKeystroke(combo),
            () => {
              clearDesktopModHints();
              desktopClearSidebarEnterRename();
              if (pendingStepTarget) flushPendingSessionStep();
              if (!untracked(canMoveFocusedSession)) return;
              emitDesktopShortcutCommand(command, props.windowId);
            },
            options,
          ),
        );
      }
    }
    cleanup(() => {
      for (const unbind of unbinds) unbind();
    });
  });

  // Only rebind the leader when a Windows composer gains or loses a selection.
  effect(() => {
    if (desktopShortcutCaptureActive() || !isThisWindowFocused()) return;
    for (const combo of getEffectiveDesktopShortcutCombos('leader_key', desktopShortcutOverrides())) {
      const key = shortcutComboToNshKeystroke(combo);
      const cut = platform.os === 'windows' && (key === 'ctrl+x' || key === 'mod+x');
      const options: KeyBindingOptions = cut && desktopLeaderKey.focusedComposerHasSelection()?.() !== false
        ? { when: 'notEditing' }
        : { when: 'always', overFocused: true };
      if (!props.isPrimaryWindow) options.scope = 'window';
      cleanup(safeBindDesktopKeymap(key, () => {
        desktopClearSidebarEnterRename();
        if (isInChatOrNewSession()) desktopLeaderKey.arm();
      }, options));
    }
  });

  effect(() => {
    if (!desktopLeaderKey.pending() || !isThisWindowFocused()) return;
    const bindLeader = (handler: () => void, draftOnly = false) => () => {
      const ok = isInChatOrNewSession() && (!draftOnly || isOnNewSessionDraft());
      desktopLeaderKey.clear();
      if (ok) handler();
    };
    const unbind = keymap.bind(
      {
        m: bindLeader(() => emitDesktopShortcutCommand('toggle-model-picker', props.windowId)),
        a: bindLeader(() => emitDesktopShortcutCommand('toggle-agent-picker', props.windowId)),
        n: bindLeader(() => desktopOpenNewSession()),
        c: bindLeader(() => emitDesktopShortcutCommand('compact-session', props.windowId)),
        p: bindLeader(() => emitDesktopShortcutCommand('open-draft-project-picker', props.windowId), true),
        b: bindLeader(() => emitDesktopShortcutCommand('open-draft-branch-picker', props.windowId), true),
        escape: () => desktopLeaderKey.cancel(),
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
    if (boot.phase() !== 'ready') {
      lastHostScope = scope;
      return;
    }
    if (lastHostScope && scope !== lastHostScope) {
      untracked(() => {
        clearDesktopModHints();
        desktopLeaderKey.clear();
        desktopResetForHostSwitch();
        retainedChats.set(EMPTY_DESKTOP_RETAINED_CHAT_POOL);
        setShell({
          liveTitleOverride: null,
          contextUsage: null,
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

  effect(() => {
    if (!props.isPrimaryWindow || boot.phase() !== 'ready') return;
    if (isConnected()) {
      manualServerPicker = false;
      localFallbackAttempted = false;
      return;
    }
    const boundId = winState.boundConnectionId();
    if (boundId && boundId !== 'local') return;
    if (localServerUnavailable || manualServerPicker || localFallbackAttempted) return;
    localFallbackAttempted = true;
    untracked(() => { void ensureLocalServerReady(true); });
  });

  const rawViewport = signal({ width: 0, height: 0 });
  const logicalViewport = computed(() => {
    const vp = rawViewport();
    const z = desktopState.zoomFactor();
    if (!(vp.width > 0) || !(vp.height > 0) || !(z > 0)) {
      return { width: 0, height: 0 };
    }
    return { width: Math.round(vp.width / z), height: Math.round(vp.height / z) };
  });
  const sidebarBounds = computed(() =>
    resolveDesktopBoundedPanelExtent({
      desired: desktopState.sidebarWidth(),
      minSize: DESKTOP_GEOMETRY.sidebarMinWidth,
      maxSize: DESKTOP_GEOMETRY.sidebarMaxWidth,
      containerSize: logicalViewport().width,
      siblingMinSize: DESKTOP_GEOMETRY.primaryChatMinWidth,
    }),
  );
  const availableStageWidth = () => {
    const totalW = logicalViewport().width;
    if (!(totalW > 0)) return 0;
    const usedBySidebar = desktopState.sidebarOpen() ? sidebarBounds().size + 1 : 0;
    return Math.max(0, totalW - usedBySidebar);
  };
  const workbenchBounds = computed(() =>
    resolveDesktopBoundedPanelExtent({
      desired: desktopState.contextPanelWidth(),
      minSize: DESKTOP_GEOMETRY.contextPanelMinWidth,
      maxSize: DESKTOP_GEOMETRY.contextPanelMaxWidth,
      containerSize: availableStageWidth(),
      siblingMinSize: DESKTOP_GEOMETRY.primaryChatMinWidth,
    }),
  );
  const terminalBounds = computed(() =>
    resolveDesktopBoundedPanelExtent({
      desired: desktopState.bottomTerminalHeight(),
      minSize: 80,
      maxSize: DESKTOP_GEOMETRY.bottomTerminalMaxHeight,
      containerSize: logicalViewport().height,
      siblingMinSize: 180,
    }),
  );

  const sidebarPanel = createDesktopPanelMotion({
    axis: 'horizontal',
    open: () => desktopState.sidebarOpen(),
    size: () => sidebarBounds().size,
    minSize: () => sidebarBounds().minSize,
    maxSize: () => sidebarBounds().maxSize,
    durationMs: 200,
    skipAnimation: isDesktopLayoutHydrating,
  });

  const terminalPanel = createDesktopPanelMotion({
    axis: 'vertical',
    open: () => desktopState.bottomTerminalOpen(),
    expanded: () => desktopState.bottomTerminalExpanded(),
    size: () => terminalBounds().size,
    minSize: () => terminalBounds().minSize,
    maxSize: () => terminalBounds().maxSize,
    durationMs: 220,
    skipAnimation: isDesktopLayoutHydrating,
  });

  const workbenchPanel = createDesktopPanelMotion({
    axis: 'horizontal',
    open: () => desktopState.contextPanelOpen(),
    expanded: () => desktopState.contextPanelExpanded(),
    size: () => workbenchBounds().size,
    minSize: () => workbenchBounds().minSize,
    maxSize: () => workbenchBounds().maxSize,
    durationMs: 200,
    skipAnimation: isDesktopLayoutHydrating,
    preserveLayoutWhenClosed: true,
  });

  const showPrimaryChat = () => !workbenchPanel.open() || !workbenchPanel.expanded();
  const workspaceHeader = () => (
    <DesktopHeader
      sessionTitle={liveTitle()}
      contextUsage={shell.contextUsage()}
      onRefresh={() => { void run(refresh); }}
    />
  );
  const showChatAboveTerminal = () => !terminalPanel.open() || !terminalPanel.expanded();
  const starPromptBlockers = new Map<string, () => boolean>();
  const registerStarPromptBlocker = (key: string) => props.isPrimaryWindow ? (blocked: () => boolean) => {
    starPromptBlockers.set(key, blocked);
    return () => { if (starPromptBlockers.get(key) === blocked) starPromptBlockers.delete(key); };
  } : undefined;
  const starPromptAvailable = () => boot.phase() === 'ready' && !desktopState.firstRunTourActive() && !desktopHasOpenModal() && !hasNativeConfirmation(props.windowId) &&
    !desktopState.setupTourOpen() && !desktopState.sessionSwitcherOpen() && !desktopState.servicesMenuOpen() && !desktopState.workStatusOverlayOpen();
  const primaryConversationVisible = () => !isExclusive() && showPrimaryChat() && showChatAboveTerminal();

  const applyRoundedSize = (target: typeof desktopState.sidebarWidth, raw: number) => {
    const next = Math.round(raw);
    if (next !== untracked(target)) {
      target.set(next);
      schedulePersistDesktopLayout();
    }
  };

  const openMiniChatWindow = (session: Session) => runWithDesktopWindowState(winState, () => {
    openDesktopMiniChatWindow(
      { mode: 'session', session, ownerWindowId: props.windowId },
      { renderZoomViewport: DesktopZoomViewport },
    );
  });

  const openDraftMiniChatWindow = () => runWithDesktopWindowState(winState, () => {
    const projects = app.projects();
    const directory = desktopCurrentDirectory(projects);
    const activeProject =
      projects.find(item => item.id === (desktopState.activeProjectId() ?? app.activeProjectId())) ?? null;
    openDesktopMiniChatWindow(
      {
        mode: 'draft',
        directory: directory || activeProject?.path || '',
        projectId: activeProject?.id ?? null,
        ownerWindowId: props.windowId,
      },
      { renderZoomViewport: DesktopZoomViewport },
    );
  });

  const openAssistantMiniChatWindow = (assistantId: string) => runWithDesktopWindowState(winState, () => {
    openDesktopMiniChatWindow(
      { mode: 'assistant', assistantId, ownerWindowId: props.windowId },
      { renderZoomViewport: DesktopZoomViewport },
    );
  });

  const remoteRecoveryActions = (): readonly DesktopStartupSplashAction[] => [
    {
      testID: 'desktop-startup-retry-remote',
      label: t('desktopHostSwitcher.actions.retry'),
      primary: true,
      onPress: () => {
        const boundId = untracked(winState.boundConnectionId);
        if (!boundId || boundId === 'local') return;
        const matched = untracked(app.connections).find(c => c.id === boundId);
        if (!matched && !resolveSshHostId(boundId)) void syncHostPoolFromNative();
        void connectRemoteStartup(matched ?? { id: boundId, label: boot.remoteLabel() });
      },
    },
    {
      testID: 'desktop-startup-switch-local',
      label: t('desktopHostSwitcher.actions.switchToLocal'),
      onPress: () => {
        desktopResetForHostSwitch();
        void ensureLocalServerReady(true);
      },
    },
    {
      testID: 'desktop-startup-choose-other',
      label: t('onboarding.remoteConnection.actions.chooseDifferentServer'),
      onPress: () => {
        manualServerPicker = true;
        const attempt = ++bootAttempt;
        void disconnectConnection()
          .catch(() => {})
          .finally(() => {
            if (!isBootCurrent(attempt)) return;
            winState.boundConnectionId.set(null);
            setBoot('phase', 'ready');
          });
      },
    },
  ];

  const rootBackgroundColor = () =>
    platform.os === 'macos' && boot.phase() === 'ready' && isConnected() && desktopState.firstRunTourActive()
      ? 'transparent'
      : desktopStageOpaqueColor();

  return (
    <DesktopZoomViewport
      testID="desktop-app-root"
      backgroundColor={rootBackgroundColor}
      onViewportChange={size => {
        const nextWidth = Math.round(size.width);
        const nextHeight = Math.round(size.height);
        const prev = untracked(rawViewport);
        if (prev.width !== nextWidth || prev.height !== nextHeight) {
          rawViewport.set({ width: nextWidth, height: nextHeight });
        }
      }}
    >
      <DesktopToastHost
        testID="desktop-error-toast"
        message={(() => {
          const feedback = rootErrorFeedback();
          const rootErr = app.error();
          if (rootErr && (!feedback || (feedback.visible && feedback.current()))) {
            const details = feedback?.message === rootErr ? feedback.details : undefined;
            return { title: details?.title ?? rootErr, description: details?.description, kind: 'error' as const };
          }
          return desktopState.toast();
        })()}
        onDismiss={() => {
          const feedback = rootErrorFeedback();
          if (feedback) rootErrorActions.dismiss(feedback.id);
          else app.error.set('');
          desktopDismissToast();
        }}
      />

      {/* Electron-aligned startup splash (keeps centered Yuri portrait mark steady across local & remote boot phases) */}
      <If when={isDesktopSplashPhase(boot.phase())}>
        <DesktopStartupSplash
          statusText={resolveDesktopStartupStatus(boot.phase(), {
            remoteHostLabel: boot.remoteLabel(),
            sshPhase: boot.sshPhase(),
          })}
          detailText={boot.phase() === 'remote-error' ? boot.error() : undefined}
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
        <LazyDesktopConnectionSurface />
      </If>

      {/* Switching between the tour and workspace must not repeat Host startup checks. */}
      <If when={boot.phase() === 'ready' && isConnected()}>
        <Each of={app.connection() ? [app.connection()!] : []} key={connectionScopeKey}>
          {() => (
            <DesktopHostScopeBridge
              swarmCatalog={swarmCatalog}
              onAttach={lane => { attachDesktopHostLane(lane); }}
              onDetach={lane => { if (activeHostLane === lane) attachDesktopHostLane(null); }}
            />
          )}
        </Each>
      </If>

      {/* First-Run Exclusive Standalone Onboarding Window (no workspace visible behind it) */}
      <If when={boot.phase() === 'ready' && isConnected() && desktopState.firstRunTourActive()}>
        <View style={{ flex: 1, width: '100%', height: '100%' }}>
          <LazyDesktopSetupTour
            firstRun
            onSetupOpenCode={() => setBoot('phase', 'needs-opencode')}
            onClose={() => {
              desktopState.firstRunTourActive.set(false);
              if (hostWin) {
                hostWin.setBounds({ size: { width: 1280, height: 800 }, animated: true });
                hostWin.center();
              }
            }}
            onStartChat={initialPrompt => {
              desktopState.firstRunTourActive.set(false);
              if (hostWin) {
                hostWin.setBounds({ size: { width: 1280, height: 800 }, animated: true });
                hostWin.center();
              }
              desktopOpenNewSession(undefined, undefined, initialPrompt);
            }}
          />
        </View>
      </If>

      {/* Connected 3-Column + Bottom-Dock Electron Desktop Shell */}
      <If when={boot.phase() === 'ready' && isConnected() && !desktopState.firstRunTourActive()}>
        <View style={{ flex: 1, flexDirection: 'row', position: 'relative', minWidth: 0, minHeight: 0, overflow: 'hidden' }}>
          <DesktopChromeSlot
            slot="window.backdrop"
            containerStyle={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', overflow: 'hidden', pointerEvents: 'none', zIndex: 0 }}
          />
          <DesktopGuiPluginCatalogProbe />
          {/* Persistent Top-Left Controls overlaying SidebarTopBar / Header */}
          <DesktopTitlebarLeftControls
            sidebarWidth={() => sidebarBounds().size}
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
                    sessionWork={props.sessionWork}
                    swarmCatalog={swarmCatalog}
                    onOpenFiles={dir => {
                      desktopState.draftDirectory.set(dir);
                      desktopOpenRightSidebar('files', { toggle: false });
                    }}
                    onOpenChanges={dir => {
                      desktopState.draftDirectory.set(dir);
                      desktopOpenRightSidebar('git', { toggle: false });
                    }}
                    onOpenMiniChat={openMiniChatWindow}
                  />
                </View>
              </View>
            </ResizablePanel>

            {/* Primary Stage (Exclusive views OR ChatWorkspace + ContextPanel) */}
            <ResizablePanel minSize={sidebarBounds().siblingMinSize}>
              <View
                style={{ flex: 1, minWidth: 0, minHeight: 0, overflow: 'hidden', flexDirection: 'column' }}
                onTouchStartCapture={() => {
                  desktopClearSidebarEnterRename();
                }}
                onPressDown={() => {
                  desktopClearSidebarEnterRename();
                }}
              >
                {/* Auth Expired / Relay Re-authorization Recovery Banner */}
                <If when={needsReauth()}>
                  <View
                    testID="desktop-reauth-banner"
                    style={{
                      flexShrink: 0,
                      paddingLeft: 16,
                      paddingRight: 16 + titleBarRightInset(),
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

                {/* Assistants view mounts only while active; selected bot, editor state, and drafts live in desktopState/state so switching tabs stays lossless without keeping dead views/avatars alive */}
                <If when={desktopState.activeMainTab() === 'assistant'}>
                  <View style={{ flex: 1, minHeight: 0 }}>
                    <DesktopAssistantsView
                      Chat={LazyDesktopChat}
                      active={() => desktopState.activeMainTab() === 'assistant'}
                      onOpenMiniChat={openAssistantMiniChatWindow}
                    />
                  </View>
                </If>
                <If when={desktopState.activeMainTab() === 'schedule'}>
                  <LazyDesktopSchedulesView />
                </If>
                <If when={desktopState.activeMainTab() === 'usage'}>
                  <LazyDesktopUsageView catalog={swarmCatalog} />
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
                    position: 'relative',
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
                      minSize={showPrimaryChat() ? workbenchBounds().siblingMinSize : 0}
                      maxSize={showPrimaryChat() ? undefined : 0}
                      fixed={!showPrimaryChat()}
                    >
                      <View
                        accessibilityElementsHidden={!showPrimaryChat()}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          position: 'relative',
                          flexDirection: 'column',
                          overflow: showPrimaryChat() ? undefined : 'hidden',
                          pointerEvents: showPrimaryChat() ? 'auto' : 'none',
                        }}
                      >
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
                            minSize={showChatAboveTerminal() ? terminalBounds().siblingMinSize : 0}
                            maxSize={showChatAboveTerminal() ? undefined : 0}
                            fixed={!showChatAboveTerminal()}
                          >
                            <View
                              accessibilityElementsHidden={!showChatAboveTerminal()}
                              style={{
                                flex: 1,
                                position: 'relative',
                                overflow: showChatAboveTerminal() ? undefined : 'hidden',
                                pointerEvents: showChatAboveTerminal() ? 'auto' : 'none',
                              }}
                            >
                              <If when={desktopState.activeChat() === null}>
                                <LazyDesktopNewSessionWelcome
                                  animateEntrance={untracked(sessionTransitionToken) > 0}
                                  swarmCatalog={swarmCatalog}
                                  registerStarPromptBlocker={registerStarPromptBlocker('')}
                                />
                              </If>
                              <Each
                                of={retainedChatEntries()}
                                key={entry => entry.mountKey}
                              >
                                {entry => {
                                  const initialEntry = untracked(entry);
                                  const mountKey = initialEntry.mountKey;
                                  const targetKey = initialEntry.sessionKey;
                                  const isEntryVisible = () => activeChatMountKey() === mountKey;
                                  const isEntryActive = () => !isExclusive() && isEntryVisible();
                                  const animateEntrance = untracked(sessionTransitionToken) > 0;
                                  let lastW = 0;
                                  let lastH = 0;
                                  return (
                                    <View
                                      accessibilityElementsHidden={!isEntryVisible()}
                                      onLayout={e => {
                                        if (untracked(isEntryVisible) && e.bounds.size.width > 0 && e.bounds.size.height > 0) {
                                          lastW = e.bounds.size.width;
                                          lastH = e.bounds.size.height;
                                        }
                                      }}
                                      style={
                                        isEntryVisible()
                                          ? {
                                              position: 'absolute',
                                              top: 0,
                                              left: 0,
                                              right: 0,
                                              bottom: 0,
                                              visibility: 'visible',
                                              zIndex: 1,
                                              pointerEvents: 'auto',
                                            }
                                          : {
                                              position: 'absolute',
                                              top: 0,
                                              left: 0,
                                              ...(lastW > 0 && lastH > 0
                                                ? { width: lastW, height: lastH }
                                                : { right: 0, bottom: 0 }),
                                              visibility: 'hidden',
                                              zIndex: 0,
                                              pointerEvents: 'none',
                                            }
                                      }
                                    >
                                      <LazyDesktopChat
                                        target={initialEntry.target}
                                        active={isEntryActive}
                                        swarmOffline={() => swarmCatalog.offline()}
                                        animateEntrance={animateEntrance}
                                        transitionToken={() => (isEntryActive() ? sessionTransitionToken() : 0)}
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
                                        registerStarPromptBlocker={registerStarPromptBlocker(mountKey)}
                                        onOpenFile={(path, dir) =>
                                          desktopOpenContextTab({
                                            id: `file:${path}`,
                                            kind: 'file',
                                            title: path.split('/').pop() || path,
                                            directory: dir,
                                            path,
                                            ...(initialEntry.target.remote ? { remote: initialEntry.target.remote } : {}),
                                          })
                                        }
                                        onOpenDiff={(dir, path) =>
                                          path
                                            ? desktopOpenFileDiff(dir, path, false, initialEntry.target.remote)
                                            : desktopOpenRightSidebar('git', { toggle: false })
                                        }
                                      />
                                    </View>
                                  );
                                }}
                              </Each>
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
                              <View
                                style={{
                                  ...terminalPanel.contentStyle(),
                                  ...(showChatAboveTerminal() ? {} : { paddingTop: DESKTOP_GEOMETRY.headerHeight }),
                                }}
                              >
                                <If when={shell.terminalMounted()}>
                                  <LazyDesktopTerminalDock />
                                </If>
                              </View>
                            </View>
                          </ResizablePanel>
                        </ResizablePanelGroup>

                        {platform.os !== 'windows' && workspaceHeader()}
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
                        <View style={{ ...workbenchPanel.contentStyle(), position: 'relative' }}>
                          <DesktopChromeSlot
                            slot="panel.backdrop"
                            active={() => workbenchPanel.open()}
                            quiet
                            containerStyle={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', overflow: 'hidden', pointerEvents: 'none', zIndex: 0 }}
                          />
                          <If when={shell.workbenchMounted()}>
                            <LazyDesktopWorkbench />
                          </If>
                        </View>
                      </View>
                    </ResizablePanel>
                  </ResizablePanelGroup>
                  {platform.os === 'windows' && workspaceHeader()}
                  <NativeDesktopTtsMediaPlayer windowId={props.windowId} />
                </View>
              </View>
            </ResizablePanel>
          </ResizablePanelGroup>

          {/* Desktop Modals & Overlays (lazy-loaded on first open; kept mounted afterwards for exit motion) */}
          <If when={shell.settingsMounted()}>
            <LazyDesktopSettingsWindow />
          </If>
          <If when={shell.paletteMounted()}>
            <LazyDesktopCommandPalette onOpenDraftMiniChat={openDraftMiniChatWindow} />
          </If>
          <If when={shell.shortcutsMounted()}>
            <LazyDesktopShortcutsHelpDialog />
          </If>
          <If when={shell.addProjectMounted()}>
            <LazyDesktopAddProjectDialog />
          </If>
          <If when={shell.addConnectionMounted()}>
            <LazyDesktopConnectionSurface
              modal
              open={() => desktopState.addConnectionDialogOpen()}
              onClose={() => desktopState.addConnectionDialogOpen.set(false)}
            />
          </If>
          <If when={shell.loginRedeemMounted()}>
            <LazyDesktopLoginRedeemDialog
              login={() => desktopState.pendingLoginInvite()}
              onClose={() => desktopState.pendingLoginInvite.set(null)}
            />
          </If>
          {/* Reopened Setup Tour as a dedicated standalone native Liquid Glass Window (never a modal dialog) */}
          <If when={isDesktopAvailable && shell.setupTourMounted()}>
            <Window
              id={props.isPrimaryWindow ? 'yuri-setup-tour' : `yuri-setup-tour:${props.windowId}`}
              open={desktopState.setupTourOpen()}
              title={t('tour.welcomeTitle')}
              defaultSize={{ width: 680, height: 588 }}
              minSize={{ width: 640, height: 560 }}
              maximizable={false}
              defaultPosition="center"
              {...(platform.os === 'macos' ? { backdrop: 'window' as const } : {})}
              titleBar={{
                style: 'hidden',
                height: 52,
                controlsOffset: platform.os === 'macos' ? { x: 18, y: 19 } : null,
              }}
              onOpenChange={e => {
                if (!e.open) desktopState.setupTourOpen.set(false);
              }}
            >
              <LazyDesktopSetupTour
                open={() => desktopState.setupTourOpen()}
                onSetupOpenCode={() => setBoot('phase', 'needs-opencode')}
                onClose={() => desktopState.setupTourOpen.set(false)}
                onStartChat={initialPrompt => {
                  desktopState.setupTourOpen.set(false);
                  Window.get(props.windowId)?.focus();
                  runWithDesktopWindowState(props.windowId, () =>
                    desktopOpenNewSession(undefined, undefined, initialPrompt),
                  );
                }}
              />
            </Window>
          </If>
          <NativeConfirmDialogHost />
          <NativeActionSheetHost />
        </View>
      </If>
      <If when={(props.isPrimaryWindow || (!primaryDesktopWindowOpen() && secondaryDesktopWindowIds()[0] === props.windowId)) && isDesktopAvailable}>
        <NativeClientUpdateNotice
          active={() => true}
          ready={() => boot.phase() === 'ready'}
        />
        <DesktopStarPrompt
          focused={() => lifecycle() === 'active' && winState.windowFocused()}
          available={starPromptAvailable}
          composerBlocked={() => primaryConversationVisible() && (starPromptBlockers.get(activeChatMountKey())?.() ?? false)}
          viewedChat={() => primaryConversationVisible() && starPromptAvailable() ? desktopState.activeChat() : null}
        />
      </If>
      <If when={isDesktopAvailable}>
        <DesktopQuitShortcutHint windowId={props.windowId} />
      </If>
    </DesktopZoomViewport>
  );
}

/**
 * Per-window isolation root: owns a dedicated `DesktopWindowState` and acquires the
 * shared reference-counted `HostRuntimeInstance` for this window's bound connection.
 */
function DesktopWindowRoot(props: { windowId: string; isPrimaryWindow: boolean }) {
  const winState = createDesktopWindowState(props.windowId);
  windowAppearances.set(winState, createDesktopAppearance(props.windowId));
  cleanup(() => { windowAppearances.delete(winState); });
  const boundConnectionId = computed(() => {
    const explicit = winState.boundConnectionId();
    if (explicit) return explicit;
    return runWithHostRuntime(null, app.connection)?.id ?? null;
  });

  const hostRuntime = computed(() => {
    const id = boundConnectionId();
    return id ? desktopHostPool.getOrCreate(id) : null;
  });

  effect(() => {
    const rt = hostRuntime();
    if (!rt) return;
    const release = rt.acquire();
    const stopObserve = observeHostRuntime(rt, () => {
      void rt.refresh().catch(() => {});
    });
    const stopNotify = observeDesktopNotificationHost(rt);
    cleanup(() => {
      stopNotify();
      stopObserve();
      release();
    });
  });

  return (
    <DesktopWindowStateProvider value={winState}>
      <HostRuntimeProvider value={hostRuntime}>
        <YuriDesktopShell
          windowId={props.windowId}
          isPrimaryWindow={props.isPrimaryWindow}
          sessionWork={() => hostRuntime()?.sessionWork() ?? emptySessionWork}
        />
      </HostRuntimeProvider>
    </DesktopWindowStateProvider>
  );
}

const windowAppearances = new WeakMap<ReturnType<typeof useDesktopWindowState>, ReturnType<typeof createDesktopAppearance>>();

/**
 * Top-level Desktop entry hosting the primary window (`main`), dynamically opened
 * secondary workspace windows (`main-2`, `main-3`, ...), global application menus,
 * and Quit/Reopen multi-window session restoration.
 */
export function YuriDesktopApp() {
  nativeAppearance.desktop = () => windowAppearances.get(useDesktopWindowState());
  setWindowColorReader(nativeAppearance.desktop);
  setWindowLanguageReader(() => nativeAppearance.desktop?.()?.language());
  cleanup(() => { nativeAppearance.desktop = undefined; setWindowColorReader(); setWindowLanguageReader(); });
  // Initial bounds events can precede async layout and connection hydration.
  setDesktopWindowSessionRestoring(true);
  const deferredMenuCommandTimer = createTimeout();
  const deferMenuCommand = (cmd: Parameters<typeof emitDesktopShortcutCommand>[0]) => {
    const owner = useDesktopWindowState();
    deferredMenuCommandTimer.schedule(() => {
      if (getDesktopWindowState(owner.windowId) === owner) emitDesktopShortcutCommand(cmd, owner.windowId);
    }, 0);
  };

  runtimeLifecycle();
  ensureDesktopModifierMonitor();
  installDesktopNotifications();
  if (isDesktopAvailable) cleanup(installDesktopHostUpdateObserver());
  const pendingLink = signal<{ intent: NonNullable<ReturnType<typeof parseNativeDeepLink>>; localWindow?: boolean } | null>(null);
  let linkRevision = 0;
  cleanup(() => { linkRevision++; });
  cleanup(UrlScheme.on('open', ({ url }) => {
    const intent = parseNativeDeepLink(url);
    if (!intent) return;
    linkRevision++;
    pendingLink.set({ intent });
    if (isDesktopAvailable) focusAnyOpenDesktopWindow();
  }));
  effect(() => {
    const pending = pendingLink();
    if (!pending || !app.connectionsReady() || lifecycle() !== 'active') return;
    const prefersLocalWindow =
      pending.intent.type === 'new-session' ||
      pending.intent.type === 'open-project' ||
      (pending.intent.type === 'login' && app.connections().some(conn => conn.id === 'local'));
    if (!pending.localWindow && prefersLocalWindow) {
      untracked(() => {
        const selected = desktopHostPool.selectedConnectionId();
        const isLocal = (id: string) => (getDesktopWindowState(id)?.boundConnectionId() ?? selected) === 'local';
        const focused = getFocusedDesktopWindowId();
        const targetId = (focused && isLocal(focused) ? focused : listDesktopWindowIds().find(isLocal))
          ?? openNewDesktopWindow({ connectionId: 'local' });
        const ref = getDesktopWindowRef(targetId);
        ref?.show();
        ref?.focus();
        setFocusedDesktopWindowId(targetId);
        pendingLink.set({ ...pending, localWindow: true });
      });
      return;
    }
    runInFocusedDesktopWindow(() => {
      const window = useDesktopWindowState();
      if (!window.state.deepLinkReady()) return;
      const operation = captureHostOperation();
      const link = pending.intent;
      if (!app.online() || !operation.current()) return;
      untracked(() => {
        pendingLink.set(null);
        const revision = linkRevision;
        const boundHost = window.boundConnectionId() ?? desktopHostPool.selectedConnectionId();
        const current = () => revision === linkRevision && operation.current()
          && getDesktopWindowState(window.windowId) === window
          && (window.boundConnectionId() ?? desktopHostPool.selectedConnectionId()) === boundHost;
        const runtime = useHostRuntime();
        const inWindow = (work: () => void) => runWithDesktopWindowState(window, () => runWithHostRuntime(runtime, work));
        const projects = app.projects();
        const directory = desktopCurrentDirectory(projects);
        switch (link.type) {
          case 'login':
            desktopOpenLoginRedeem(link.login);
            break;
          case 'session': {
            const selectedID = desktopHostPool.selectedConnectionId();
            const candidates = [window.windowId, ...listDesktopWindowIds().filter(id => id !== window.windowId)];
            const hosts = new Set<string>();
            const probes = candidates.flatMap(windowId => {
              const targetWindow = getDesktopWindowState(windowId);
              if (!targetWindow) return [];
              const hostID = targetWindow.boundConnectionId() ?? selectedID;
              if (!hostID || hosts.has(hostID)) return [];
              const targetRuntime = desktopHostPool.get(hostID);
              const scope = targetRuntime?.captureHostOperation();
              if (!targetRuntime || !scope?.current()) return [];
              hosts.add(hostID);
              const stillOwns = () => revision === linkRevision && scope.current()
                && getDesktopWindowState(windowId) === targetWindow
                && (targetWindow.boundConnectionId() ?? desktopHostPool.selectedConnectionId()) === hostID;
              return [findDeepLinkSession(link, { current: stillOwns, request: scope.request }, targetRuntime.sessions()).then(session =>
                session ? { session, targetWindow, targetRuntime, stillOwns } : null)];
            });
            void Promise.allSettled(probes).then(results => {
              const hits = results.flatMap(result => result.status === 'fulfilled' && result.value?.stillOwns() ? [result.value] : []);
              if (hits.length !== 1) return;
              const { session, targetWindow, targetRuntime } = hits[0];
              const ref = getDesktopWindowRef(targetWindow.windowId);
              ref?.show();
              ref?.focus();
              runWithDesktopWindowState(targetWindow, () => runWithHostRuntime(targetRuntime, () => desktopOpenSession(session)));
            });
            break;
          }
          case 'assistant': {
            const open = (target: Session | ReturnType<typeof assistantChatTarget>) => {
              inWindow(() => desktopOpenSession(target));
            };
            void resolveDeepLinkTarget(link, { current, request: operation.request }, app.sessions(), app.bots(), {
              session: open, assistant: bot => open(assistantChatTarget(bot)),
            }).catch(() => {});
            break;
          }
          case 'open-project': {
            const existing = projects.find(project => normalizePath(project.path) === normalizePath(link.directory));
            if (existing) desktopOpenNewSession(existing, existing.path);
            else void operation.request('/api/projects', 'POST', { path: link.directory }).then(payload => {
              const project = projectsFrom({ projects: [record(unwrap(payload)).project] })[0];
              if (project && current()) inWindow(() => desktopOpenNewSession(project, project.path));
            }).catch(() => {});
            break;
          }
          case 'new-session': {
            const target = link.directory ? normalizePath(link.directory) : '';
            const project = (link.projectId ? projects.find(p => p.id === link.projectId) : undefined)
              ?? projects.find(p => target && [p.path, ...(p.paths ?? [])].some(path => normalizePath(path) === target));
            if (project || !link.directory) {
              desktopOpenNewSession(project, link.directory, link.prompt);
              break;
            }
            const directory = link.directory;
            void operation.request('/api/projects', 'POST', { path: directory }).then(payload => projectsFrom({ projects: [record(unwrap(payload)).project] })[0])
              .catch(() => undefined)
              .then(created => { if (current()) inWindow(() => desktopOpenNewSession(created, directory, link.prompt)); });
            break;
          }
          case 'sessions':
          case 'status': setDesktopState({ activeMainTab: 'chat', sidebarOpen: true }); break;
          case 'settings': desktopOpenSettings({ page: deepLinkSettingsPage(link.section) ?? 'appearance' }); break;
          case 'changes':
            if (link.path) desktopOpenFileDiff(directory, link.path, link.staged, desktopState.activeChat()?.remote);
            else desktopOpenRightSidebar('git', { toggle: false });
            break;
          case 'view':
            if (link.target === 'files') desktopOpenRightSidebar('files', { toggle: false });
            else if (link.target === 'update') desktopOpenSettings({ page: 'about', target: 'about.check-updates' });
            else desktopOpenSettings({ page: link.target });
            break;
        }
      });
    });
  });
  cleanup(
    registerDesktopHostRuntimeFallback(() => {
      const win = useDesktopWindowState();
      const connId = untracked(win.boundConnectionId) ?? desktopHostPool.selectedConnectionId();
      return connId ? (desktopHostPool.get(connId) ?? null) : null;
    }),
  );

  if (isDesktopAvailable) {
    const mac = platform.os === 'macos';
    effect(() => {
      // Re-sync native application menu whenever language or custom shortcut overrides change.
      language();
      runInFocusedDesktopWindow(() => Menu.setApplicationMenu([
        ...(mac
          ? [
              {
                label: 'Yuri',
                submenu: [
                  {
                    label: t('sessions.sidebar.footer.actions.aboutYuri'),
                    onSelect: () => runInFocusedDesktopWindow(() => desktopOpenSettings({ page: 'about' })),
                  },
                  {
                    label: t('settings.yuri.about.actions.checkForUpdates'),
                    onSelect: () => runInFocusedDesktopWindow(() => {
                      desktopOpenSettings({ page: 'about', target: 'about.check-updates' });
                      requestClientUpdateCheck();
                    }),
                  },
                  { type: 'separator' as const },
                  {
                    label: t('sessions.sidebar.footer.actions.settings'),
                    shortcut: menuShortcutFor('open_settings'),
                    onSelect: () => runInFocusedDesktopWindow(() => desktopOpenSettings()),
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
        ...buildDesktopMenus(deferMenuCommand),
      ]));
      if (mac) {
        Menu.setDockMenu([
          { label: t('desktop.dockMenu.newWindow'), onSelect: openNewWindowFromMenu },
          { type: 'separator' },
          {
            label: t('sessions.sidebar.header.actions.newSession'),
            onSelect: () => {
              focusAnyOpenDesktopWindow();
              openNewSessionFromMenu();
            },
          },
          { label: t('settings.yuri.keyboardShortcuts.action.new_mini_chat.label'), onSelect: openNewMiniChatFromMenu },
        ]);
      }
    });

    if (mac) cleanup(() => Menu.setDockMenu(null));

    let quitInProgress = false;
    const performDesktopQuit = async () => {
      if (quitInProgress) return;
      quitInProgress = true;
      cancelDesktopQuitShortcut();
      await handleDesktopQuitFreeze();
      Application.quit();
    };
    const resolveQuitHintWindowId = (): string | null => {
      const focused = focusedWindow();
      if (focused?.id && focused.state()?.visible !== false) return focused.id;
      const lastFocused = getFocusedDesktopWindowId();
      if (lastFocused && getDesktopWindowRef(lastFocused)?.state()?.visible === true) {
        return lastFocused;
      }
      for (const id of listOpenDesktopWindowIds()) {
        if (getDesktopWindowRef(id)?.state()?.visible === true) return id;
      }
      for (const miniId of listMiniChatWindowOwners().keys()) {
        if (Window.get(miniId)?.state()?.visible === true) return miniId;
      }
      return null;
    };

    cleanup(
      installDesktopQuitShortcutMonitor({
        onQuit: () => void performDesktopQuit(),
        resolveOwner: resolveQuitHintWindowId,
      }),
    );

    // Keep macOS alive in the Dock when all windows close (reopening on Dock click); quit on Windows/Linux.
    Application.setQuitMode?.('platform');

    // Freeze and persist all open windows + their bound connections before OS closes windows sequentially on Quit.
    cleanup(
      Application.on('quitRequest', async () => {
        await performDesktopQuit();
      }),
    );
    cleanup(
      Application.on('quit', async () => {
        cancelDesktopQuitShortcut();
        await handleDesktopQuitFreeze();
      }),
    );
    cleanup(
      Application.on('reopen', () => {
        focusAnyOpenDesktopWindow();
      }),
    );
    cleanup(
      Application.on('secondInstance', () => {
        focusAnyOpenDesktopWindow();
      }),
    );
  }

  return (
    <View style={{ flex: 1, width: '100%', height: '100%' }}>
      <If when={primaryDesktopWindowOpen()}>
        <DesktopWindowRoot windowId="main" isPrimaryWindow />
      </If>
      <If when={isDesktopAvailable}>
        <Each of={secondaryDesktopWindowIds()} key={id => id}>
          {windowId => {
            const id = windowId();
            const mac = platform.os === 'macos';
            const savedPlacement = untracked(() => getDesktopWindowState(id)?.placement());
            return (
              <Window
                id={id}
                open
                title={host.params.devMode === true ? 'Yuri Dev' : 'Yuri'}
                defaultSize={{ width: 1280, height: 800 }}
                minSize={{ width: 900, height: 600 }}
                defaultPosition="center"
                restoreBounds
                {...(mac ? { backdrop: 'sidebar' as const } : {})}
                titleBar={{
                  style: 'hidden',
                  height: DESKTOP_GEOMETRY.headerHeight,
                  controlsOffset: mac ? {
                    x: 16,
                    y: Math.max(8, Math.round(DESKTOP_GEOMETRY.headerHeight / 2 - 7)),
                  } : null,
                }}
                ref={node => {
                  registerDesktopWindowRef(id, node);
                  if (savedPlacement) {
                    try {
                      node.setPlacement(savedPlacement as WindowPlacement);
                    } catch {
                      // Ignore stale placements on altered displays.
                    }
                  }
                  if (!isDesktopWindowSessionRestoring()) {
                    node.focus();
                  }
                }}
                onFocusChange={e => {
                  const focused = Boolean(e.focused);
                  const target = getDesktopWindowState(id);
                  const wasFocused = target ? untracked(target.windowFocused) : false;
                  target?.windowFocused.set(focused);
                  if (focused) {
                    setFocusedDesktopWindowId(id);
                    if (!wasFocused) desktopRevalidateGitStatus(id);
                  } else {
                    cancelDesktopQuitShortcut(id);
                  }
                }}
                onBoundsChange={() => {
                  syncDesktopWindowPlacement(id);
                  void persistDesktopWindowSession();
                }}
                onOpenChange={e => {
                  if (!e.open) {
                    cancelDesktopQuitShortcut(id);
                    closeDesktopMainWindow(id);
                    if (platform.os !== 'macos' && listOpenDesktopWindowIds().length === 0) {
                      Application.quit();
                    }
                  }
                }}
              >
                <DesktopWindowRoot windowId={id} isPrimaryWindow={false} />
              </Window>
            );
          }}
        </Each>
      </If>
      <DesktopRemoteDesktopWindows />
    </View>
  );
}
