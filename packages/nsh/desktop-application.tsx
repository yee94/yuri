import {
  cleanup,
  computed,
  effect,
  keymap,
  lifecycle,
  platform,
  signal,
  Storage,
  Text,
  untracked,
  View,
} from 'nsh';
import { Button, ResizablePanel, ResizablePanelGroup } from 'nsh/base';
import {
  currentWindow,
  isAvailable as isDesktopAvailable,
  Menu,
  Window,
  type MenuItem,
} from 'nsh/desktop';
import type { Session } from './model';
import { NativeAppearanceSync } from './appearance';
import { Icon } from './Icon';
import { language, t } from './i18n';
import { native } from './runtime';
import {
  app,
  captureHostRequest,
  epoch,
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
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SPLIT_HANDLE_CLASS,
  DESKTOP_SPLIT_THUMB_CLASS,
  DESKTOP_SPLIT_THUMB_HORIZONTAL_CLASS,
  desktopConfigureDisclosureLayout,
  desktopConfigurePanelLayout,
  DesktopToastHost,
} from './desktop-motion';
import { DesktopNewSessionWelcome } from './desktop-new-session';
import {
  DesktopOnboardingChooser,
  DesktopStartupSplash,
  type DesktopBootPhase,
} from './desktop-onboarding';
import { DesktopSettingsWindow } from './desktop-settings-window';
import {
  clearDesktopModHints,
  desktopLeaderKey,
  desktopVisibleSessionSlots,
  emitDesktopShortcutCommand,
  ensureDesktopModifierMonitor,
  subscribeDesktopShortcutCommand,
} from './desktop-shortcuts';
import { DesktopSidebar } from './desktop-sidebar';
import {
  desktopCloseContextTab,
  desktopCurrentDirectory,
  desktopDismissToast,
  desktopHasOpenModal,
  desktopOpenAddConnection,
  desktopOpenAddProject,
  desktopOpenCommandPalette,
  desktopOpenContextTab,
  desktopOpenMainTab,
  desktopOpenNewSession,
  desktopOpenRightSidebar,
  desktopOpenSession,
  desktopOpenSettings,
  desktopOpenShortcutsHelp,
  desktopResetForHostSwitch,
  desktopShowToast,
  desktopState,
  desktopToggleBottomTerminal,
  desktopToggleBrowserTab,
  desktopToggleContextPanel,
  desktopToggleSidebar,
  hydrateDesktopLayout,
  schedulePersistDesktopLayout,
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

function buildDesktopMenus(): { label: string; submenu: MenuItem[] }[] {
  const mac = platform.os === 'macos';
  return [
    {
      label: t('layout.rightSidebar.files'),
      submenu: [
        {
          label: t('sessions.sidebar.header.actions.newSession'),
          shortcut: 'mod+n',
          onSelect: () => desktopOpenNewSession(),
        },
        {
          label: t('sessions.sidebar.header.actions.addProject'),
          onSelect: () => desktopOpenAddProject(),
        },
        { type: 'separator' },
        {
          label: t('sessions.sidebar.footer.actions.settings'),
          shortcut: 'mod+,',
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
          shortcut: 'mod+p',
          onSelect: () => desktopOpenCommandPalette(),
        },
        { type: 'separator' },
        {
          label: t('helpDialog.item.toggleSessionSidebar'),
          shortcut: 'mod+b',
          onSelect: () => desktopToggleSidebar(),
        },
        {
          label: t('helpDialog.item.toggleRightSidebar'),
          shortcut: 'mod+\\',
          onSelect: () => desktopToggleContextPanel(),
        },
        {
          label: t('header.actions.toggleTerminalPanel'),
          shortcut: 'mod+j',
          onSelect: () => desktopToggleBottomTerminal(),
        },
        { type: 'separator' },
        {
          label: t('helpDialog.item.cycleTheme'),
          shortcut: 'mod+/',
          onSelect: () => cycleDesktopTheme(),
        },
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

function YuriDesktopShell() {
  const p = () => desktopPalette();
  const activeChatKey = computed(() => {
    const chat = desktopState.activeChat();
    return chat ? `${chat.kind}:${chat.id}:${chat.directory}` : '';
  });
  const liveTitleOverride = signal<{ key: string; title: string } | null>(null);
  const liveTitle = computed(() => {
    const key = activeChatKey();
    const override = liveTitleOverride();
    if (key && override && override.key === key && override.title) {
      return override.title;
    }
    return desktopState.activeChat()?.title ?? '';
  });
  const contextUsage = signal<DesktopContextUsage | null>(null);
  const assistantsVisited = signal(
    untracked(() => desktopState.activeMainTab() === 'assistant'),
  );
  const visitedPluginPages = signal<string[]>([]);
  effect(() => {
    if (desktopState.activeMainTab() === 'assistant') {
      untracked(() => assistantsVisited.set(true));
    }
    if (desktopState.activeMainTab() === 'plugin') {
      const key = desktopState.activePluginPageKey();
      if (key) {
        untracked(() => {
          const prev = visitedPluginPages();
          if (!prev.includes(key)) visitedPluginPages.set([...prev, key]);
        });
      }
    }
  });

  // Configure hidden custom titlebar on native desktop window (48px matching Electron)
  if (isDesktopAvailable) {
    const win = currentWindow();
    win.set({
      title: 'Yuri',
      ...(platform.os === 'macos' ? { backdrop: 'sidebar' as const } : {}),
      titleBar: {
        style: 'hidden',
        height: DESKTOP_GEOMETRY.headerHeight,
        controlsOffset: { x: 16, y: 17 },
      },
    });

    effect(() => {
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
                    shortcut: 'mod+,',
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
        ...buildDesktopMenus(),
      ]);
    });
  }

  const bootPhase = signal<DesktopBootPhase>('starting-local');
  const bootError = signal('');
  let alive = true;
  let localPollTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    alive = false;
    clearTimeout(localPollTimer);
    localPollTimer = undefined;
  });

  async function ensureLocalServerReady(forceSelect = false) {
    if (!alive) return;
    bootError.set('');
    try {
      const result = (await native('desktop.localServer.ensure', {
        select: forceSelect || !app.connection(),
      })) as {
        status?: { openCodeReady?: boolean; openCodeRunning?: boolean; error?: string };
      } | null;
      if (!alive) return;
      await loadConnections({ forceReconnect: true });
      if (!alive) return;
      void refresh();

      let openCodeReady = Boolean(
        result?.status?.openCodeReady || result?.status?.openCodeRunning,
      );
      if (!openCodeReady) {
        // Poll `/health` while managed OpenCode finishes cold start (up to ~6s) so installed CLI never flashes onboarding.
        const deadline = Date.now() + 6000;
        while (alive && !openCodeReady && Date.now() < deadline) {
          const check = (await native('desktop.localServer.checkOpenCode').catch(() => null)) as {
            openCodeRunning?: boolean;
            isOpenCodeReady?: boolean;
            openCodeStarting?: boolean;
          } | null;
          if (!alive) return;
          if (check?.openCodeRunning || check?.isOpenCodeReady) {
            openCodeReady = true;
            break;
          }
          if (check && check.openCodeStarting === false) {
            break;
          }
          await new Promise<void>(resolve => {
            clearTimeout(localPollTimer);
            localPollTimer = setTimeout(() => {
              localPollTimer = undefined;
              resolve();
            }, 350);
          });
        }
      }
      if (!alive) return;
      bootPhase.set(openCodeReady ? 'ready' : 'needs-opencode');
    } catch (err) {
      if (!alive) return;
      const msg = err instanceof Error ? err.message : String(err);
      // Mock / headless test hosts or explicit YURI_NSH_NO_LOCAL_SERVER=1 skip managed local server.
      if (
        msg.includes('local_server_disabled') ||
        msg.includes('unhandled') ||
        msg.includes('Unknown host') ||
        msg.includes('not registered') ||
        msg.includes('not found')
      ) {
        bootPhase.set('ready');
        return;
      }
      bootError.set(msg);
      bootPhase.set('local-error');
    }
  }

  // Bootstrap layout persistence, language, connections, and managed local Yuri server
  const initializeDesktop = async () => {
    const [savedLanguage] = await Promise.all([
      Storage.getItem('language'),
      hydrateDesktopLayout(),
    ]);
    language.set(savedLanguage || 'system');
    await loadConnections();

    const currentConn = app.connection();
    if (currentConn && currentConn.id !== 'local') {
      // User previously chose an explicit remote host; connect directly to it.
      bootPhase.set('ready');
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

  cleanup(
    subscribeDesktopShortcutCommand(cmd => {
      if (cmd !== 'toggle-services-menu') return;
      if (!app.connection() || desktopHasOpenModal()) return;
      if (desktopState.activeMainTab() !== 'chat') {
        desktopOpenMainTab('chat');
      }
      if (desktopState.servicesMenuOpen() && desktopState.servicesTab() === 'instance') {
        desktopState.servicesMenuOpen.set(false);
      } else {
        desktopState.servicesTab.set('instance');
        desktopState.servicesMenuOpen.set(true);
      }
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

  // Register Electron-aligned desktop keyboard shortcuts
  cleanup(
    keymap.bind(
      'mod+p',
      () => {
        clearDesktopModHints();
        if (!app.connection()) return;
        desktopOpenCommandPalette();
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+,',
      () => {
        clearDesktopModHints();
        if (!app.connection()) return;
        if (desktopState.settingsOpen()) desktopState.settingsOpen.set(false);
        else desktopOpenSettings();
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+b',
      () => {
        clearDesktopModHints();
        if (!app.connection() || desktopHasOpenModal()) return;
        desktopToggleSidebar();
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+e',
      () => {
        clearDesktopModHints();
        if (!app.connection() || desktopHasOpenModal()) return;
        desktopConfigureDisclosureLayout(200);
        desktopState.sidebarView.set(
          desktopState.sidebarView() === 'projects' ? 'tasks' : 'projects',
        );
        schedulePersistDesktopLayout();
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+\\',
      () => {
        clearDesktopModHints();
        if (!app.connection() || desktopHasOpenModal()) return;
        desktopToggleContextPanel();
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+alt+b',
      () => {
        clearDesktopModHints();
        if (!app.connection() || desktopHasOpenModal()) return;
        desktopToggleContextPanel();
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+shift+f',
      () => {
        clearDesktopModHints();
        if (!app.connection() || desktopHasOpenModal()) return;
        desktopOpenRightSidebar('files');
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+shift+g',
      () => {
        clearDesktopModHints();
        if (!app.connection() || desktopHasOpenModal()) return;
        desktopOpenRightSidebar('git');
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+j',
      () => {
        clearDesktopModHints();
        if (!app.connection() || desktopHasOpenModal()) return;
        desktopToggleBottomTerminal();
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+n',
      () => {
        clearDesktopModHints();
        if (!app.connection() || desktopHasOpenModal()) return;
        desktopOpenNewSession();
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+w',
      () => {
        clearDesktopModHints();
        if (desktopHasOpenModal()) return;
        const activeId = desktopState.activeContextTabId();
        if (desktopState.contextPanelOpen() && activeId) {
          desktopCloseContextTab(activeId);
        }
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+/',
      () => {
        clearDesktopModHints();
        cycleDesktopTheme();
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+.',
      () => {
        clearDesktopModHints();
        desktopOpenShortcutsHelp();
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+shift+/',
      () => {
        clearDesktopModHints();
        desktopOpenShortcutsHelp();
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+shift+m',
      () => {
        clearDesktopModHints();
        if (!isInChatOrNewSession()) return;
        emitDesktopShortcutCommand('toggle-model-picker');
      },
      { when: 'always', overFocused: true },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+shift+t',
      () => {
        clearDesktopModHints();
        if (!isInChatOrNewSession()) return;
        emitDesktopShortcutCommand('cycle-thinking-variant');
      },
      { when: 'always', overFocused: true },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+shift+c',
      () => {
        clearDesktopModHints();
        if (!app.connection() || desktopHasOpenModal()) return;
        if (desktopState.activeMainTab() !== 'chat') {
          desktopOpenMainTab('chat');
        }
        if (desktopState.servicesMenuOpen() && desktopState.servicesTab() === 'usage') {
          desktopState.servicesMenuOpen.set(false);
        } else {
          desktopState.servicesTab.set('usage');
          desktopState.servicesMenuOpen.set(true);
        }
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+l',
      () => {
        clearDesktopModHints();
        if (!app.connection() || desktopHasOpenModal()) return;
        desktopToggleBrowserTab(
          desktopCurrentDirectory(app.projects()),
          t('contextPanel.mode.browser'),
        );
      },
      { when: 'always' },
    ),
  );
  cleanup(
    keymap.bind(
      'mod+shift+s',
      () => {
        clearDesktopModHints();
        if (!app.connection() || desktopHasOpenModal()) return;
        emitDesktopShortcutCommand('toggle-services-menu');
      },
      { when: 'always' },
    ),
  );

  // Quick-switch visible sidebar sessions with Mod+1..9 and Prev/Next chords
  for (let i = 0; i < 9; i++) {
    cleanup(
      keymap.bind(
        `mod+${i + 1}`,
        () => {
          clearDesktopModHints();
          if (!app.connection() || desktopHasOpenModal()) return;
          const target = desktopVisibleSessionSlots()[i];
          if (target) desktopOpenSession(target);
        },
        { when: 'always' },
      ),
    );
  }
  cleanup(
    keymap.bind(
      {
        'mod+alt+up': () => stepVisibleSession(-1),
        'mod+shift+[': () => stepVisibleSession(-1),
        'mod+alt+down': () => stepVisibleSession(1),
        'mod+shift+]': () => stepVisibleSession(1),
      },
      { when: 'always' },
    ),
  );

  // Ctrl+X Leader Key Chord Handler (1:1 parity with Electron useKeyboardShortcuts.ts)
  cleanup(
    keymap.bind(
      'ctrl+x',
      () => {
        if (!isInChatOrNewSession()) return;
        desktopLeaderKey.arm();
      },
      { when: 'always', overFocused: true },
    ),
  );

  effect(() => {
    if (!desktopLeaderKey.pending()) return;
    const unbind = keymap.bind(
      {
        m: () => {
          desktopLeaderKey.clear();
          if (!isInChatOrNewSession()) return;
          emitDesktopShortcutCommand('toggle-model-picker');
        },
        a: () => {
          desktopLeaderKey.clear();
          if (!isInChatOrNewSession()) return;
          emitDesktopShortcutCommand('toggle-agent-picker');
        },
        n: () => {
          desktopLeaderKey.clear();
          if (!isInChatOrNewSession()) return;
          desktopOpenNewSession();
        },
        c: () => {
          desktopLeaderKey.clear();
          if (!isInChatOrNewSession()) return;
          emitDesktopShortcutCommand('compact-session');
        },
        p: () => {
          const onDraft = isInChatOrNewSession() && isOnNewSessionDraft();
          desktopLeaderKey.clear();
          if (onDraft) emitDesktopShortcutCommand('open-draft-project-picker');
        },
        b: () => {
          const onDraft = isInChatOrNewSession() && isOnNewSessionDraft();
          desktopLeaderKey.clear();
          if (onDraft) emitDesktopShortcutCommand('open-draft-branch-picker');
        },
        escape: () => {
          desktopLeaderKey.clear();
        },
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
        liveTitleOverride.set(null);
        contextUsage.set(null);
        assistantsVisited.set(false);
        visitedPluginPages.set([]);
      });
    }
    lastHostScope = scope;
  });

  // Trigger a single non-blocking startup session-index sync per connection epoch when fresh server has 0 sessions
  let startupSyncEpoch = '';
  effect(() => {
    const conn = app.connection();
    const ready = bootPhase() === 'ready';
    const currentEpoch = epoch();
    const sessionsStatus = app.notificationCatalog().domains.sessions;
    const sessionCount = app.sessions().length;
    if (!conn || !ready || sessionsStatus !== 'complete' || sessionCount > 0) return;
    const syncKey = `${conn.id}:${conn.authorizationID ?? ''}:${currentEpoch}`;
    if (startupSyncEpoch === syncKey) return;
    startupSyncEpoch = syncKey;
    untracked(() => {
      const req = captureHostRequest();
      void req('/api/yuri/session-index/sync', 'POST', { startup: true })
        .then(() => {
          if (!alive || startupSyncEpoch !== syncKey || epoch() !== currentEpoch) return;
          void run(refresh);
        })
        .catch(() => {
          // Non-blocking startup sync; manual refresh remains available.
        });
    });
  });

  // Reset per-session context metadata whenever the active chat changes
  // (liveTitle is derived synchronously from activeChat()?.title so the header never blinks blank)
  effect(() => {
    activeChatKey();
    untracked(() => {
      liveTitleOverride.set(null);
      contextUsage.set(null);
    });
  });

  const isConnected = () => !!app.connection();
  const needsReauth = () => app.authExpired() || app.relayAuthFailed();
  const isExclusive = () => desktopState.activeMainTab() !== 'chat';
  const showPrimaryChat = () =>
    !desktopState.contextPanelOpen() || !desktopState.contextPanelExpanded();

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
          return (
            <View
              testID={`desktop-mini-chat-window-${session.id}`}
              style={{
                flex: 1,
                width: '100%',
                height: '100%',
                flexDirection: 'column',
                backgroundColor: mp().background,
              }}
            >
              <View
                desktop={{ windowDrag: true }}
                style={{
                  height: 40,
                  flexShrink: 0,
                  paddingLeft: mac ? 78 : 12,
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
            </View>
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

  return (
    <View
      testID="desktop-app-root"
      style={{
        flex: 1,
        width: '100%',
        height: '100%',
        backgroundColor:
          platform.os === 'macos' && bootPhase() === 'ready' && isConnected()
            ? 'transparent'
            : p().background,
        position: 'relative',
      }}
    >
      <NativeAppearanceSync />
      <DesktopToastHost
        testID="desktop-error-toast"
        message={app.error() ? { title: app.error(), kind: 'error' } : desktopState.toast()}
        onDismiss={() => {
          app.error.set('');
          desktopDismissToast();
        }}
      />

      {/* Booting managed local Node.js Yuri server */}
      <If when={bootPhase() === 'starting-local'}>
        <DesktopStartupSplash statusText={`${t('desktopHostSwitcher.sshPhase.startingServer')}…`} />
      </If>

      {/* Electron-aligned Onboarding Chooser (OpenCode CLI setup or local server recovery) */}
      <If when={bootPhase() === 'needs-opencode' || bootPhase() === 'local-error'}>
        <DesktopOnboardingChooser
          mode={bootPhase() === 'local-error' ? 'local-error' : 'needs-opencode'}
          errorMessage={bootError()}
          onLocalReady={() => {
            bootPhase.set('ready');
            void refresh();
          }}
          onRetryLocalServer={() => {
            bootPhase.set('starting-local');
            void ensureLocalServerReady(true);
          }}
        />
      </If>

      {/* Unconnected Welcome (only when local server is disabled/unavailable and no host is selected) */}
      <If when={bootPhase() === 'ready' && !isConnected()}>
        <DesktopConnectionSurface />
      </If>

      {/* Connected 3-Column + Bottom-Dock Electron Desktop Shell */}
      <If when={bootPhase() === 'ready' && isConnected()}>
        <View style={{ flex: 1, flexDirection: 'row', position: 'relative' }}>
          <DesktopGuiPluginCatalogProbe />
          {/* Persistent Top-Left Controls overlaying SidebarTopBar / Header */}
          <DesktopTitlebarLeftControls
            onOpenAppMenu={() => {
              if (isDesktopAvailable) {
                void Menu.popup(
                  buildDesktopMenus().map(m => ({ label: m.label, submenu: m.submenu })),
                );
              }
            }}
          />

          {/* Main Horizontal Split: Left Sidebar | Right Stage */}
          <ResizablePanelGroup
            axis="horizontal"
            style={{ flex: 1 }}
            handleClass={DESKTOP_SPLIT_HANDLE_CLASS}
            handleThumbClass={DESKTOP_SPLIT_THUMB_CLASS}
          >
            <ResizablePanel
              visible={desktopState.sidebarOpen()}
              size={desktopState.sidebarWidth()}
              minSize={DESKTOP_GEOMETRY.sidebarMinWidth}
              maxSize={DESKTOP_GEOMETRY.sidebarMaxWidth}
              fixed
              onResize={e => applyRoundedSize(desktopState.sidebarWidth, e.size)}
            >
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
                <If when={assistantsVisited()}>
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
                <Each of={visitedPluginPages()} key={pageKey => pageKey}>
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
                    style={{ flex: 1 }}
                    handleClass={DESKTOP_SPLIT_HANDLE_CLASS}
                    handleThumbClass={DESKTOP_SPLIT_THUMB_CLASS}
                  >
                    <ResizablePanel
                      visible={showPrimaryChat()}
                      minSize={DESKTOP_GEOMETRY.primaryChatMinWidth}
                    >
                      <View style={{ flex: 1, flexDirection: 'column' }}>
                        <DesktopHeader
                          sessionTitle={liveTitle()}
                          contextUsage={contextUsage()}
                          onRefresh={() => { void run(refresh); }}
                        />
                        <View style={{ height: 1, backgroundColor: p().divider, flexShrink: 0 }} />

                        {/* Vertical Split: Primary Chat / Welcome | Bottom Terminal Dock */}
                        <ResizablePanelGroup
                          axis="vertical"
                          style={{ flex: 1 }}
                          handleClass={DESKTOP_SPLIT_HANDLE_CLASS}
                          handleThumbClass={DESKTOP_SPLIT_THUMB_HORIZONTAL_CLASS}
                        >
                          <ResizablePanel
                            visible={!desktopState.bottomTerminalOpen() || !desktopState.bottomTerminalExpanded()}
                            minSize={180}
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
                                          liveTitleOverride.set({ key: targetKey, title });
                                        }
                                      }}
                                      onContextUsageChange={usage => {
                                        if (untracked(activeChatKey) === targetKey) {
                                          contextUsage.set(usage);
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
                                          ? desktopOpenContextTab({
                                              id: `diff:${dir}:${path}`,
                                              kind: 'diff',
                                              title: path.split('/').pop() || 'Diff',
                                              directory: dir,
                                              path,
                                            })
                                          : desktopOpenRightSidebar('git')
                                      }
                                    />
                                  );
                                }}
                              </Each>
                            </If>
                          </ResizablePanel>

                          <ResizablePanel
                            visible={desktopState.bottomTerminalOpen()}
                            size={
                              desktopState.bottomTerminalExpanded()
                                ? undefined
                                : desktopState.bottomTerminalHeight()
                            }
                            minSize={80}
                            maxSize={
                              desktopState.bottomTerminalExpanded()
                                ? undefined
                                : DESKTOP_GEOMETRY.bottomTerminalMaxHeight
                            }
                            fixed={!desktopState.bottomTerminalExpanded()}
                            onResize={e => {
                              if (!desktopState.bottomTerminalExpanded()) {
                                if (e.size <= 110) {
                                  desktopConfigurePanelLayout(200);
                                  desktopState.bottomTerminalOpen.set(false);
                                  return;
                                }
                                applyRoundedSize(desktopState.bottomTerminalHeight, e.size);
                              }
                            }}
                          >
                            <DesktopTerminalDock />
                          </ResizablePanel>
                        </ResizablePanelGroup>
                      </View>
                    </ResizablePanel>

                    {/* Right Workbench Panel (ContextPanel + inner RightSidebar) */}
                    <ResizablePanel
                      visible={desktopState.contextPanelOpen()}
                      size={
                        desktopState.contextPanelExpanded()
                          ? undefined
                          : desktopState.contextPanelWidth()
                      }
                      minSize={DESKTOP_GEOMETRY.contextPanelMinWidth}
                      maxSize={
                        desktopState.contextPanelExpanded()
                          ? undefined
                          : DESKTOP_GEOMETRY.contextPanelMaxWidth
                      }
                      fixed={!desktopState.contextPanelExpanded()}
                      onResize={e => {
                        if (!desktopState.contextPanelExpanded()) {
                          applyRoundedSize(desktopState.contextPanelWidth, e.size);
                        }
                      }}
                    >
                      <DesktopWorkbench />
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
    </View>
  );
}

/**
 * Top-level Desktop entry rendering inside NSH's implicit main window
 * (configured via `currentWindow().set(...)` for hidden 48px titlebar and bounds).
 */
export function YuriDesktopApp() {
  return <YuriDesktopShell />;
}
