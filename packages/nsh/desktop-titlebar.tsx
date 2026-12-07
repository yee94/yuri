import { cleanup, computed, effect, Image, keymap, platform, Scroll, signal, Storage, Text, untracked, View } from 'nsh';
import { Button, Input, Popover } from 'nsh/base';
import { isAvailable as isDesktopAvailable, Menu, titleBar, type MenuItem } from 'nsh/desktop';
import { YuriMark } from './branding';
import { Icon } from './Icon';
import { t } from './i18n';
import { record, text } from './model';
import { native, request } from './runtime';
import { app, switchConnection } from './state';
import {
  desktopCurrentDirectory,
  desktopOpenAddConnection,
  desktopOpenCommandPalette,
  desktopOpenContextTab,
  desktopOpenNewSession,
  desktopOpenRightSidebar,
  desktopOpenSession,
  desktopOpenSettings,
  desktopState,
  desktopToggleBottomTerminal,
  desktopToggleContextPanel,
  desktopToggleSidebar,
} from './desktop-state';
import { DESKTOP_BTN_TRANSITION, DesktopSpinner } from './desktop-motion';
import {
  DESKTOP_GEOMETRY,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassKbdStyle,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';
import { NativeShimmerText } from './text-motion';
import { readSessionTitleGeneration } from './text-motion-model';

const isMac = () => platform.os === 'macos';
const isWindows = () => platform.os === 'windows';

function titleBarLeftInset(): number {
  if (isDesktopAvailable) {
    const tb = titleBar();
    if (tb.left > 0) return tb.left + 8;
  }
  return isMac() ? 78 : 12;
}

function titleBarRightInset(): number {
  if (isDesktopAvailable) {
    const tb = titleBar();
    if (tb.right > 0) return tb.right;
  }
  return 0;
}

export function desktopLeftControlsClearance(): number {
  return titleBarLeftInset() + (isWindows() ? 104 : 72);
}

export function DesktopWindowsWindowControls(props: { visible?: boolean }) {
  const p = () => desktopPalette();
  const closeHovered = signal(false);
  const btnStyle = () => ({
    width: 44,
    height: DESKTOP_GEOMETRY.headerHeight,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    ...DESKTOP_BTN_TRANSITION,
  });
  return (
    <If when={isWindows() && props.visible !== false}>
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <View
          desktop={{ windowDrag: false, windowControl: 'minimize' }}
          style={btnStyle()}
          hoverStyle={{ backgroundColor: p().hover }}
        >
          <Icon name="subtract" size={14} color={p().foreground} />
        </View>
        <View
          desktop={{ windowDrag: false, windowControl: 'maximize' }}
          style={btnStyle()}
          hoverStyle={{ backgroundColor: p().hover }}
        >
          <Icon name="checkbox-blank" size={12} color={p().foreground} />
        </View>
        <View
          desktop={{ windowDrag: false, windowControl: 'close' }}
          onMouseEnter={() => closeHovered.set(true)}
          onMouseLeave={() => closeHovered.set(false)}
          style={btnStyle()}
          hoverStyle={{ backgroundColor: p().error }}
        >
          <Icon name="close" size={14} color={closeHovered() ? '#FFFFFF' : p().foreground} />
        </View>
      </View>
    </If>
  );
}

export function DesktopTitlebarLeftControls(props: {
  onOpenAppMenu?: () => void;
}) {
  const p = () => desktopPalette();
  const iconBtnStyle = () => ({
    width: 28,
    height: 28,
    borderRadius: 6,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    ...DESKTOP_BTN_TRANSITION,
  });
  const controlsWidth = () => (isWindows() ? 108 : 74);
  const dockedRight = () => desktopState.sidebarOpen();
  return (
    <View
      testID="desktop-titlebar-left-controls"
      desktop={{ windowDrag: false }}
      style={{
        position: 'absolute',
        left: dockedRight()
          ? Math.max(titleBarLeftInset(), desktopState.sidebarWidth() - controlsWidth())
          : 0,
        top: 0,
        zIndex: 30,
        height: DESKTOP_GEOMETRY.headerHeight,
        paddingLeft: dockedRight() ? 4 : titleBarLeftInset(),
        paddingRight: dockedRight() ? 10 : 8,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
      }}
    >
      <If when={isWindows()}>
        <Button
          testID="desktop-app-menu-button"
          accessibilityLabel={t('header.actions.openAppMenuAria')}
          style={iconBtnStyle()}
          hoverStyle={{ backgroundColor: p().hover }}
          onPress={() => props.onOpenAppMenu?.()}
        >
          <Icon name="menu-2" size={17} color={p().mutedForeground} />
        </Button>
      </If>

      <Button
        testID="desktop-global-search-button"
        accessibilityLabel={t('helpDialog.item.openCommandPalette')}
        style={iconBtnStyle()}
        hoverStyle={{ backgroundColor: p().hover }}
        onPress={() => desktopOpenCommandPalette(true)}
      >
        <Icon name="search" size={16} color={p().mutedForeground} />
      </Button>

      <Button
        testID="desktop-sidebar-toggle-button"
        accessibilityLabel={t('header.actions.openSessionsAria')}
        style={iconBtnStyle()}
        hoverStyle={{ backgroundColor: p().hover }}
        onPress={desktopToggleSidebar}
      >
        <Icon name="layout-left" size={16} color={p().mutedForeground} />
      </Button>
    </View>
  );
}

export function DesktopSidebarTopBar() {
  const p = () => desktopPalette();
  const brandName = signal('Yuri');

  effect(() => {
    const transportID = app.connection()?.transportID;
    let cancelled = false;
    cleanup(() => {
      cancelled = true;
    });
    if (!transportID) {
      untracked(() => brandName.set('Yuri'));
      return;
    }
    void Storage.getItem(`sidebar-brand-transport-v1.${transportID}`)
      .then(raw => {
        if (cancelled) return;
        if (!raw) {
          brandName.set('Yuri');
          return;
        }
        try {
          const parsed = JSON.parse(raw) as { sidebarBrandName?: unknown };
          const next =
            typeof parsed.sidebarBrandName === 'string'
              ? parsed.sidebarBrandName.trim()
              : '';
          brandName.set(next || 'Yuri');
        } catch {
          brandName.set('Yuri');
        }
      })
      .catch(() => {
        if (!cancelled) brandName.set('Yuri');
      });
  });

  return (
    <View
      testID="desktop-sidebar-topbar"
      desktop={{ windowDrag: true }}
      style={{
        height: DESKTOP_GEOMETRY.headerHeight,
        flexShrink: 0,
        flexDirection: 'row',
        alignItems: 'center',
        paddingLeft: titleBarLeftInset(),
        paddingRight: isWindows() ? 114 : 80,
        overflow: 'hidden',
      }}
    >
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
          minWidth: 0,
          flexShrink: 1,
        }}
      >
        <YuriMark pixelSize={18} decorative />
        <Text
          style={{
            fontSize: 13,
            fontWeight: '600',
            color: p().sidebarInk,
            flexShrink: 1,
            minWidth: 0,
            numberOfLines: 1,
            textOverflow: 'ellipsis',
          }}
        >
          {brandName()}
        </Text>
      </View>
    </View>
  );
}

export function DesktopHeader(props: {
  sessionTitle?: string;
  contextPercent?: number | null;
  contextTokensLabel?: string;
  onRefresh?: () => void;
}) {
  const p = () => desktopPalette();
  const contextHover = signal(false);
  const switcherQuery = signal('');
  const switcherIndex = signal(0);
  const moreMenuOpen = signal(false);

  const leftSpacerWidth = () =>
    desktopState.sidebarOpen() ? 0 : desktopLeftControlsClearance();

  const activeChat = () => desktopState.activeChat();
  const activeConnection = () => app.connection();
  const activeDir = () => desktopCurrentDirectory(app.projects());

  const activeSession = computed(() => {
    const chat = activeChat();
    if (chat?.kind !== 'session') return null;
    return app.sessions().find(item => item.id === chat.id) ?? null;
  });

  const headerTitleExpired = signal(0);
  effect(() => {
    const { active, expiresAt } = readSessionTitleGeneration(activeSession()?.metadata);
    if (!active || expiresAt <= 0) return;
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      untracked(() => headerTitleExpired.set(expiresAt));
      return;
    }
    const timer = setTimeout(() => headerTitleExpired.set(expiresAt), remaining);
    return () => clearTimeout(timer);
  });
  const headerTitleGenerating = computed(() => {
    const { active, expiresAt } = readSessionTitleGeneration(activeSession()?.metadata);
    return active && expiresAt > Date.now() && headerTitleExpired() !== expiresAt;
  });

  const headerTitle = computed(() => {
    if (desktopState.newSessionDraftOpen() && !activeChat()) {
      return t('sessions.switcher.draftTitle');
    }
    if (props.sessionTitle && props.sessionTitle.trim()) return props.sessionTitle;
    const chat = activeChat();
    if (chat?.title) return chat.title;
    const project = app.projects().find(item => item.path === activeDir());
    return project?.name ?? 'Yuri';
  });

  const filteredSessions = computed(() => {
    const q = switcherQuery().trim().toLowerCase();
    const list = app.sessions().slice(0, 40);
    if (!q) return list.slice(0, 12);
    return list
      .filter(s => s.title.toLowerCase().includes(q) || s.directory.toLowerCase().includes(q))
      .slice(0, 12);
  });

  const selectSwitcherSession = (session: (typeof app.sessions extends () => (infer T)[] ? T : never) | undefined) => {
    if (!session) return;
    switcherQuery.set('');
    switcherIndex.set(0);
    desktopState.sessionSwitcherOpen.set(false);
    desktopOpenSession(session);
  };

  effect(() => {
    switcherQuery();
    if (desktopState.sessionSwitcherOpen()) {
      untracked(() => switcherIndex.set(0));
    }
  });

  effect(() => {
    if (!desktopState.sessionSwitcherOpen()) return;
    const unbinds = [
      keymap.bind(
        'arrowdown',
        () => {
          const len = filteredSessions().length;
          if (len > 0) switcherIndex.set((switcherIndex() + 1) % len);
        },
        { when: 'always', repeat: true },
      ),
      keymap.bind(
        'arrowup',
        () => {
          const len = filteredSessions().length;
          if (len > 0) switcherIndex.set((switcherIndex() - 1 + len) % len);
        },
        { when: 'always', repeat: true },
      ),
      keymap.bind(
        'enter',
        () => {
          selectSwitcherSession(filteredSessions()[switcherIndex()]);
        },
        { when: 'always' },
      ),
    ];
    cleanup(() => {
      for (const unbind of unbinds) unbind();
    });
  });

  const runMoreAction = (action: () => void) => {
    moreMenuOpen.set(false);
    action();
  };

  const openServicesFromMenu = (tab: 'instance' | 'usage') => {
    moreMenuOpen.set(false);
    desktopState.servicesTab.set(tab);
    desktopState.servicesMenuOpen.set(true);
  };

  const popoverTransition = (origin: 'top left' | 'top right') => ({
    transformOrigin: origin,
    transitionProperty: 'opacity, transform' as const,
    transitionDuration: '150ms' as const,
    transitionTimingFunction: 'ease-out' as const,
  });

  const menuItemRowStyle = () => ({
    height: 30,
    paddingHorizontal: 8,
    borderRadius: 8,
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: 8,
    ...DESKTOP_BTN_TRANSITION,
  });

  const currentInstanceLabel = () =>
    activeConnection()?.label ?? t('desktopHostSwitcher.instance.local');

  const openInAppMenu = () => {
    const dir = activeDir();
    if (!dir) return;
    if (!isDesktopAvailable) {
      void native('desktop.revealInFolder', { path: dir }).catch(() => {});
      return;
    }
    const items: MenuItem[] = isMac()
      ? [
          { label: 'Finder', onSelect: () => { void native('desktop.revealInFolder', { path: dir }).catch(() => {}); } },
          { label: 'Cursor', onSelect: () => { void native('desktop.openInApp', { path: dir, app: 'Cursor' }).catch(() => {}); } },
          { label: 'Visual Studio Code', onSelect: () => { void native('desktop.openInApp', { path: dir, app: 'Visual Studio Code' }).catch(() => {}); } },
          { label: 'Terminal', onSelect: () => { void native('desktop.openInApp', { path: dir, app: 'Terminal' }).catch(() => {}); } },
        ]
      : [
          { label: 'Explorer', onSelect: () => { void native('desktop.revealInFolder', { path: dir }).catch(() => {}); } },
          { label: 'Cursor', onSelect: () => { void native('desktop.openInApp', { path: dir, app: 'cursor' }).catch(() => {}); } },
          { label: 'VS Code', onSelect: () => { void native('desktop.openInApp', { path: dir, app: 'code' }).catch(() => {}); } },
          { label: 'Windows Terminal', onSelect: () => { void native('desktop.openInApp', { path: dir, app: 'wt' }).catch(() => {}); } },
        ];
    void Menu.popup(items);
  };

  const openContextUsageTab = () => {
    const chat = activeChat();
    if (!chat || chat.kind !== 'session') return;
    desktopOpenContextTab({
      id: `context:${chat.id}`,
      kind: 'context',
      title: t('contextPanel.mode.context'),
      sessionId: chat.id,
      directory: chat.directory,
    });
  };

  const iconBtnStyle = (pressed = false) => ({
    width: 28,
    height: 28,
    borderRadius: 6,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    backgroundColor: pressed ? p().selection : 'transparent',
    ...DESKTOP_BTN_TRANSITION,
  });

  const pct = () => props.contextPercent;
  const pctColor = () => {
    const value = pct();
    if (value == null) return p().mutedForeground;
    if (value >= 90) return p().error;
    if (value >= 75) return p().warning;
    return p().mutedForeground;
  };
  const showHostButton = computed(() => {
    const conn = activeConnection();
    const isLocal = !conn || conn.id === 'local';
    const hasRemoteHosts = app.connections().some(c => c.id !== 'local');
    return !(isLocal && !hasRemoteHosts);
  });
  const hostButtonIcon = computed<'computer' | 'cloud' | 'server'>(() => {
    const conn = activeConnection();
    if (!conn || conn.id === 'local') return 'computer';
    if (conn.transport === 'relay') return 'cloud';
    return 'server';
  });
  const contextRingSrc = computed(() => {
    const raw = pct() ?? 0;
    const clamped = Math.max(0, Math.min(100, raw));
    const r = 6;
    const c = 2 * Math.PI * r;
    const offset = c * (1 - clamped / 100);
    const stroke = pctColor();
    const track = p().dark ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.14)';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="${r}" fill="none" stroke="${track}" stroke-width="1.8"/><circle cx="8" cy="8" r="${r}" fill="none" stroke="${stroke}" stroke-width="1.8" stroke-linecap="round" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" transform="rotate(-90 8 8)"/></svg>`;
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  });

  return (
    <View
      testID="desktop-header"
      desktop={{ windowDrag: true }}
      style={{
        height: DESKTOP_GEOMETRY.headerHeight,
        flexShrink: 0,
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: p().background,
        paddingLeft: 8,
        paddingRight: isWindows() && !desktopState.contextPanelOpen() ? titleBarRightInset() : 12,
      }}
    >
      <View
        desktop={{ windowDrag: false }}
        style={{
          width: leftSpacerWidth(),
          flexShrink: 0,
        }}
      />

      <View
        desktop={{ windowDrag: false }}
        style={{
          flex: 1,
          minWidth: 0,
          overflow: 'hidden',
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
        }}
      >
        <Popover
          open={desktopState.sessionSwitcherOpen()}
          placement="bottom"
          align="start"
          offset={4}
          margin={8}
          closeOnEscape
          closeOnPressOutside
          onOpenChange={e => {
            if (!e.open) switcherQuery.set('');
            desktopState.sessionSwitcherOpen.set(e.open);
          }}
          popupStyle={{
            ...desktopGlassPopoverStyle(16),
            width: 320,
            maxHeight: 380,
            padding: 10,
            ...popoverTransition('top left'),
          }}
          popupStartingClass="opacity-0 scale-95"
          popupEndingClass="opacity-0 scale-95"
          trigger={
            <View
              testID="desktop-session-title-button"
              role="button"
              accessibilityLabel={t('sessions.switcher.openAria')}
              style={{
                height: 32,
                maxWidth: '100%',
                minWidth: 0,
                flexShrink: 1,
                paddingHorizontal: 10,
                borderRadius: 6,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                backgroundColor: desktopState.sessionSwitcherOpen() ? p().selection : 'transparent',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().hover }}
              activeStyle={{ backgroundColor: p().selection }}
            >
              <NativeShimmerText
                active={headerTitleGenerating()}
                text={headerTitle()}
                shimmerBaseColor={p().mutedForeground}
                highlightColor={p().foreground}
                style={{
                  fontSize: 14,
                  fontWeight: '400',
                  color: p().foreground,
                  flexShrink: 1,
                  minWidth: 0,
                  numberOfLines: 1,
                  textOverflow: 'ellipsis',
                }}
              />
            </View>
          }
        >
          <View testID="desktop-session-switcher-popover" style={{ gap: 6 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Input
                autoFocus
                value={switcherQuery()}
                onChange={e => switcherQuery.set(e.value)}
                onSubmit={() => selectSwitcherSession(filteredSessions()[switcherIndex()])}
                placeholder={t('sessions.switcher.openAria')}
                style={{
                  flex: 1,
                  height: 32,
                  paddingHorizontal: 10,
                  borderRadius: 10,
                  borderWidth: 0,
                  backgroundColor: desktopGlassInsetFill(),
                  color: p().foreground,
                  fontSize: 13,
                }}
              />
              <Button
                accessibilityLabel={t('sessions.sidebar.header.actions.newSession')}
                style={{
                  height: 32,
                  paddingHorizontal: 9,
                  borderRadius: 10,
                  backgroundColor: desktopGlassInsetFill(),
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                onPress={() => {
                  switcherQuery.set('');
                  desktopState.sessionSwitcherOpen.set(false);
                  desktopOpenNewSession();
                }}
              >
                <Icon name="add" size={15} color={p().foreground} />
              </Button>
            </View>
            <Scroll style={{ maxHeight: 310 }}>
              <View style={{ gap: 2 }}>
                <Each of={filteredSessions()} key={s => s.id}>
                  {(session, idx) => {
                    const isSelected = () =>
                      activeChat()?.kind === 'session' && activeChat()?.id === session().id;
                    const isFocused = () => switcherIndex() === idx();
                    return (
                      <Button
                        onMouseEnter={() => switcherIndex.set(idx())}
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 7,
                          borderRadius: 10,
                          flexDirection: 'row',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          backgroundColor: isSelected()
                            ? desktopGlassActiveFill()
                            : isFocused()
                              ? desktopGlassHoverFill()
                              : 'transparent',
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: isSelected() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
                        onPress={() => selectSwitcherSession(session())}
                      >
                        <Text
                          style={{
                            fontSize: 13,
                            color: p().foreground,
                            flex: 1,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {session().title || t('sessions.switcher.draftTitle')}
                        </Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </Scroll>
          </View>
        </Popover>

        <If when={!!activeChat()?.remote}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            <Icon name="computer" size={12} color={p().mutedForeground} />
            <Text style={{ fontSize: 12, color: p().mutedForeground, maxWidth: 100, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {activeChat()?.remote?.hostId ?? ''}
            </Text>
          </View>
        </If>
      </View>

      <View desktop={{ windowDrag: false }} style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0, paddingLeft: 6 }}>
        <Popover
          open={moreMenuOpen()}
          placement="bottom"
          align="end"
          offset={4}
          margin={8}
          closeOnEscape
          closeOnPressOutside
          onOpenChange={e => moreMenuOpen.set(e.open)}
          popupStyle={{
            ...desktopGlassPopoverStyle(16),
            minWidth: 232,
            padding: 6,
            ...popoverTransition('top right'),
          }}
          popupStartingClass="opacity-0 scale-95"
          popupEndingClass="opacity-0 scale-95"
          trigger={
            <View
              testID="desktop-header-more-button"
              role="button"
              accessibilityLabel={t('header.actions.sessionMenuAria')}
              style={{
                width: 32,
                height: 32,
                borderRadius: 6,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: moreMenuOpen() ? p().selection : 'transparent',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().hover }}
              activeStyle={{ backgroundColor: p().selection }}
            >
              <Icon name="more-2" size={18} color={p().mutedForeground} />
            </View>
          }
        >
          <View testID="desktop-header-more-menu" style={{ gap: 1 }}>
            <Button
              style={menuItemRowStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => openServicesFromMenu('instance')}
            >
              <Icon name="stack" size={14} color={p().mutedForeground} />
              <Text
                style={{
                  flex: 1,
                  fontSize: 13,
                  color: p().foreground,
                  numberOfLines: 1,
                  textOverflow: 'ellipsis',
                }}
              >
                {t('header.actions.sessionMenu.servicesWithInstance', {
                  current: currentInstanceLabel(),
                })}
              </Text>
            </Button>

            <Button
              style={menuItemRowStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => openServicesFromMenu('usage')}
            >
              <Icon name="timer" size={14} color={p().mutedForeground} />
              <Text style={{ flex: 1, fontSize: 13, color: p().foreground }}>
                {t('header.actions.sessionMenu.viewUsage')}
              </Text>
            </Button>

            <View
              style={{
                height: 0.5,
                backgroundColor: desktopGlassDividerColor(),
                marginVertical: 4,
                marginHorizontal: 6,
              }}
            />

            <Button
              style={menuItemRowStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => runMoreAction(desktopToggleBottomTerminal)}
            >
              <Icon name="terminal-box" size={14} color={p().mutedForeground} />
              <Text style={{ flex: 1, fontSize: 13, color: p().foreground }}>
                {t('header.actions.toggleTerminalPanel')}
              </Text>
              <View style={{ ...desktopGlassKbdStyle(), paddingHorizontal: 5, paddingVertical: 1 }}>
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {keymap.label('mod+j')}
                </Text>
              </View>
            </Button>

            <Button
              style={menuItemRowStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => runMoreAction(desktopToggleContextPanel)}
            >
              <Icon name="folder-3" size={14} color={p().mutedForeground} />
              <Text style={{ flex: 1, fontSize: 13, color: p().foreground }}>
                {t('contextPanel.actions.togglePanel')}
              </Text>
              <View style={{ ...desktopGlassKbdStyle(), paddingHorizontal: 5, paddingVertical: 1 }}>
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {keymap.label('mod+\\')}
                </Text>
              </View>
            </Button>

            <Button
              style={menuItemRowStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => runMoreAction(() => desktopOpenRightSidebar('files'))}
            >
              <Icon name="list-unordered" size={14} color={p().mutedForeground} />
              <Text style={{ flex: 1, fontSize: 13, color: p().foreground }}>
                {t('layout.rightSidebar.files')}
              </Text>
              <View style={{ ...desktopGlassKbdStyle(), paddingHorizontal: 5, paddingVertical: 1 }}>
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {keymap.label('mod+shift+f')}
                </Text>
              </View>
            </Button>

            <Button
              style={menuItemRowStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => runMoreAction(() => desktopOpenRightSidebar('git'))}
            >
              <Icon name="git-branch" size={14} color={p().mutedForeground} />
              <Text style={{ flex: 1, fontSize: 13, color: p().foreground }}>
                {t('layout.rightSidebar.git')}
              </Text>
              <View style={{ ...desktopGlassKbdStyle(), paddingHorizontal: 5, paddingVertical: 1 }}>
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {keymap.label('mod+shift+g')}
                </Text>
              </View>
            </Button>

            <View
              style={{
                height: 0.5,
                backgroundColor: desktopGlassDividerColor(),
                marginVertical: 4,
                marginHorizontal: 6,
              }}
            />

            <Button
              style={menuItemRowStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => runMoreAction(() => desktopOpenSettings())}
            >
              <Icon name="settings-3" size={14} color={p().mutedForeground} />
              <Text style={{ flex: 1, fontSize: 13, color: p().foreground }}>
                {t('sessions.sidebar.footer.actions.settings')}
              </Text>
              <View style={{ ...desktopGlassKbdStyle(), paddingHorizontal: 5, paddingVertical: 1 }}>
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {keymap.label('mod+,')}
                </Text>
              </View>
            </Button>
          </View>
        </Popover>

        <If when={activeChat()?.kind === 'session'}>
          <Button
            testID="desktop-header-context-usage"
            accessibilityLabel={t('contextUsage.aria.label')}
            onMouseEnter={() => contextHover.set(true)}
            onMouseLeave={() => contextHover.set(false)}
            style={{
              height: 28,
              paddingHorizontal: 6,
              borderRadius: 6,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 5,
              backgroundColor:
                desktopState.contextPanelOpen() &&
                desktopState.activeContextTabId()?.startsWith('context:')
                  ? p().selection
                  : 'transparent',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            activeStyle={{ backgroundColor: p().selection }}
            onPress={openContextUsageTab}
          >
            <Image src={contextRingSrc()} fadeDuration={0} style={{ width: 16, height: 16 }} />
            <If
              when={
                pct() != null &&
                (contextHover() ||
                  (desktopState.contextPanelOpen() &&
                    desktopState.activeContextTabId()?.startsWith('context:')))
              }
            >
              <Text style={{ fontSize: 12, color: pctColor() }}>
                {`${Math.round(pct()!)}%`}
                {props.contextTokensLabel ? ` · ${props.contextTokensLabel}` : ''}
              </Text>
            </If>
          </Button>
        </If>

        <If when={!!activeDir() && !activeChat()?.remote}>
          <Button
            testID="desktop-header-open-in-app"
            accessibilityLabel={t('openInApp.actions.chooseAppAria')}
            style={iconBtnStyle()}
            hoverStyle={{ backgroundColor: p().hover }}
            activeStyle={{ backgroundColor: p().selection }}
            onPress={openInAppMenu}
          >
            <Icon name="external-link" size={16} color={p().mutedForeground} />
          </Button>
        </If>

        <Popover
          open={desktopState.servicesMenuOpen()}
          placement="bottom"
          align="end"
          offset={4}
          margin={8}
          closeOnEscape
          closeOnPressOutside
          onOpenChange={e => {
            if (e.open && showHostButton()) {
              desktopState.servicesTab.set('instance');
            }
            desktopState.servicesMenuOpen.set(e.open);
          }}
          popupStyle={{
            ...desktopGlassPopoverStyle(16),
            width: 360,
            maxHeight: 440,
            padding: 12,
            ...popoverTransition('top right'),
          }}
          popupStartingClass="opacity-0 scale-95"
          popupEndingClass="opacity-0 scale-95"
          trigger={
            <View
              testID="desktop-header-host-button"
              role={showHostButton() ? 'button' : undefined}
              accessibilityLabel={
                showHostButton()
                  ? t('header.actions.sessionMenu.servicesWithInstance', {
                      current: currentInstanceLabel(),
                    })
                  : undefined
              }
              style={
                showHostButton()
                  ? {
                      width: 48,
                      height: 28,
                      paddingHorizontal: 4,
                      borderRadius: 6,
                      borderWidth: 0.5,
                      borderColor: desktopGlassDividerColor(),
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor: desktopState.servicesMenuOpen()
                        ? p().selection
                        : 'transparent',
                      ...DESKTOP_BTN_TRANSITION,
                    }
                  : {
                      width: 0,
                      height: 28,
                      overflow: 'hidden',
                      pointerEvents: 'none',
                    }
              }
              hoverStyle={showHostButton() ? { backgroundColor: p().hover } : undefined}
              activeStyle={showHostButton() ? { backgroundColor: p().selection } : undefined}
            >
              <If when={showHostButton()}>
                <View style={{ width: 28, height: 26, alignItems: 'center', justifyContent: 'center' }}>
                  <Icon name={hostButtonIcon()} size={18} color={p().mutedForeground} />
                </View>
                <View
                  style={{
                    width: 12,
                    height: 26,
                    alignItems: 'center',
                    justifyContent: 'center',
                    transform: [{ rotate: desktopState.servicesMenuOpen() ? '180deg' : '0deg' }],
                    transitionProperty: 'transform',
                    transitionDuration: '180ms',
                    transitionTimingFunction: 'ease-out',
                  }}
                >
                  <Icon name="arrow-down-s" size={10} color={p().mutedForeground} />
                </View>
              </If>
            </View>
          }
        >
          <View testID="desktop-services-popover">
            <DesktopServicesPopover onRefresh={props.onRefresh} />
          </View>
        </Popover>

        <Button
          testID="desktop-header-git-button"
          accessibilityLabel={t('header.actions.toggleChangesPanelAria')}
          style={iconBtnStyle(
            desktopState.contextPanelOpen() &&
              desktopState.rightSidebarOpen() &&
              desktopState.rightSidebarTab() === 'git',
          )}
          hoverStyle={{ backgroundColor: p().hover }}
          activeStyle={{ backgroundColor: p().selection }}
          onPress={() => desktopOpenRightSidebar('git')}
        >
          <Icon
            name="git-branch"
            size={16}
            color={
              desktopState.contextPanelOpen() &&
              desktopState.rightSidebarOpen() &&
              desktopState.rightSidebarTab() === 'git'
                ? p().foreground
                : p().mutedForeground
            }
          />
        </Button>

        <Button
          testID="desktop-header-right-panel-button"
          accessibilityLabel={t('contextPanel.actions.togglePanel')}
          style={iconBtnStyle(desktopState.contextPanelOpen())}
          hoverStyle={{ backgroundColor: p().hover }}
          activeStyle={{ backgroundColor: p().selection }}
          onPress={desktopToggleContextPanel}
        >
          <Icon
            name="folder-3"
            size={16}
            color={desktopState.contextPanelOpen() ? p().foreground : p().mutedForeground}
          />
        </Button>

        <DesktopWindowsWindowControls visible={!desktopState.contextPanelOpen()} />
      </View>
    </View>
  );
}

type ServicesMcpServer = {
  name: string;
  status: string;
  error?: string;
};

type ServicesUsageRow = {
  label: string;
  detail: string;
  percent: number | null;
};

function DesktopServicesPopover(props: { onRefresh?: () => void }) {
  const p = () => desktopPalette();
  const activeTab = () => desktopState.servicesTab();
  const mcpLoading = signal(false);
  const mcpServers = signal<ServicesMcpServer[]>([]);
  const mcpBusyName = signal<string | null>(null);
  const usageLoading = signal(false);
  const usageRows = signal<ServicesUsageRow[]>([]);

  async function loadMcpServers() {
    mcpLoading.set(true);
    try {
      const [statusRaw, configRaw] = await Promise.all([
        request('/api/mcp/status').catch(() => null),
        request('/api/config/mcp').catch(() => null),
      ]);
      const statusMap = record(statusRaw);
      const configMap = record(record(configRaw).mcp ?? configRaw);
      const names = new Set<string>([...Object.keys(statusMap), ...Object.keys(configMap)]);
      const list: ServicesMcpServer[] = [];
      for (const name of Array.from(names).sort()) {
        const entry = record(statusMap[name]);
        const status = text(entry.status) || 'disconnected';
        const err = text(entry.error);
        list.push({ name, status, error: err || undefined });
      }
      mcpServers.set(list);
    } catch {
      mcpServers.set([]);
    } finally {
      mcpLoading.set(false);
    }
  }

  async function toggleMcpServer(server: ServicesMcpServer) {
    mcpBusyName.set(server.name);
    const connected = server.status === 'connected';
    try {
      await request(
        `/api/mcp/${encodeURIComponent(server.name)}/${connected ? 'disconnect' : 'connect'}`,
        'POST',
      );
      await loadMcpServers();
    } catch {
      // ignore; user can inspect full MCP settings
    } finally {
      mcpBusyName.set(null);
    }
  }

  async function loadUsageSummary() {
    usageLoading.set(true);
    try {
      const raw = await request('/api/quota/all').catch(() => null);
      const root = record(raw);
      const providers = Array.isArray(root.providers)
        ? root.providers
        : Array.isArray(raw)
          ? raw
          : [];
      const rows: ServicesUsageRow[] = [];
      for (const item of providers) {
        const prov = record(item);
        const name = text(prov.displayName) || text(prov.providerId) || text(prov.id);
        const windows = record(prov.windows);
        const entries = Object.values(windows);
        if (entries.length > 0) {
          const first = record(entries[0]);
          const pct = typeof first.usedPercent === 'number' ? Math.round(first.usedPercent) : null;
          rows.push({
            label: name || 'Provider',
            detail: pct != null ? `${pct}%` : text(first.label) || '—',
            percent: pct,
          });
        } else if (name) {
          rows.push({ label: name, detail: text(prov.status) || '—', percent: null });
        }
      }
      usageRows.set(rows.slice(0, 6));
    } catch {
      usageRows.set([]);
    } finally {
      usageLoading.set(false);
    }
  }

  effect(() => {
    const tab = activeTab();
    if (!desktopState.servicesMenuOpen()) return;
    if (tab === 'mcp') void loadMcpServers();
    if (tab === 'usage') void loadUsageSummary();
  });

  return (
    <View
      style={{
        gap: 10,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <View
          style={{
            flexDirection: 'row',
            backgroundColor: desktopGlassInsetFill(),
            borderRadius: 10,
            padding: 2,
            gap: 2,
          }}
        >
          {(
            [
              ['instance', t('desktopHostSwitcher.title')],
              ['usage', t('usageInsights.title')],
              ['mcp', 'MCP'],
            ] as const
          ).map(([id, label]) => (
            <Button
              style={{
                height: 26,
                paddingHorizontal: 10,
                borderRadius: 8,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: activeTab() === id ? desktopGlassActiveFill() : 'transparent',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: activeTab() === id ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
              onPress={() => desktopState.servicesTab.set(id)}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: activeTab() === id ? '500' : '400',
                  color: activeTab() === id ? p().foreground : p().mutedForeground,
                }}
              >
                {label}
              </Text>
            </Button>
          ))}
        </View>
        <Button
          accessibilityLabel={t('dialog.common.actions.close')}
          style={{
            width: 24,
            height: 24,
            borderRadius: 6,
            alignItems: 'center',
            justifyContent: 'center',
            ...DESKTOP_BTN_TRANSITION,
          }}
          hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
          onPress={() => desktopState.servicesMenuOpen.set(false)}
        >
          <Icon name="close" size={14} color={p().mutedForeground} />
        </Button>
      </View>

      <If when={activeTab() === 'instance'}>
        <View style={{ gap: 6 }}>
          <Each of={app.connections()} key={c => c.id}>
            {conn => {
              const selected = () => app.connection()?.id === conn().id;
              return (
                <Button
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    borderRadius: 10,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 8,
                    backgroundColor: selected() ? desktopGlassActiveFill() : 'transparent',
                    borderWidth: 0,
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: selected() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
                  onPress={() => {
                    desktopState.servicesMenuOpen.set(false);
                    if (!selected()) {
                      if (conn().id === 'local') {
                        void native('desktop.localServer.ensure', { select: true })
                          .then(() => switchConnection('local'))
                          .catch(() => switchConnection(conn().id));
                      } else {
                        void switchConnection(conn().id);
                      }
                    } else {
                      props.onRefresh?.();
                    }
                  }}
                >
                  <Icon
                    name={conn().id === 'local' ? 'computer' : conn().transport === 'relay' ? 'cloud' : 'server'}
                    size={16}
                    color={selected() && app.online() ? p().foreground : p().mutedForeground}
                  />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                      {conn().id === 'local' ? t('desktopHostSwitcher.instance.local') : conn().label}
                    </Text>
                    <Text style={{ fontSize: 11, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                      {conn().url}
                    </Text>
                  </View>
                  <If when={selected()}>
                    <Icon name="check" size={14} color={p().primary} />
                  </If>
                </Button>
              );
            }}
          </Each>
          <View style={{ flexDirection: 'row', gap: 8, paddingTop: 4 }}>
            <Button
              style={{
                flex: 1,
                height: 32,
                borderRadius: 8,
                backgroundColor: p().buttonSolid,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().buttonSolidHover }}
              onPress={() => {
                desktopOpenAddConnection();
              }}
            >
              <Icon name="add" size={14} color={p().foreground} />
              <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                {t('desktopHostSwitcher.actions.addInstance')}
              </Text>
            </Button>
            <Button
              style={{
                height: 32,
                paddingHorizontal: 10,
                borderRadius: 8,
                backgroundColor: p().buttonSolid,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().buttonSolidHover }}
              onPress={() => {
                desktopState.servicesMenuOpen.set(false);
                desktopOpenSettings({ page: 'instances' });
              }}
            >
              <Icon name="settings-3" size={14} color={p().foreground} />
            </Button>
          </View>
        </View>
      </If>

      <If when={activeTab() === 'usage'}>
        <View style={{ gap: 8, paddingVertical: 4 }}>
          <If when={usageLoading()}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 14 }}>
              <DesktopSpinner size={14} color={p().mutedForeground} />
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>{t('common.loading')}</Text>
            </View>
          </If>
          <If when={!usageLoading() && usageRows().length > 0}>
            <View style={{ gap: 8 }}>
              <Each of={usageRows()} key={r => r.label}>
                {row => (
                  <View style={{ gap: 4 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                      <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>{row().label}</Text>
                      <Text style={{ fontSize: 12, color: p().mutedForeground }}>{row().detail}</Text>
                    </View>
                    <If when={row().percent != null}>
                      <View style={{ height: 4, borderRadius: 2, backgroundColor: desktopGlassInsetFill(), overflow: 'hidden' }}>
                        <View
                          style={{
                            height: 4,
                            width: `${Math.min(100, Math.max(2, row().percent ?? 0))}%`,
                            borderRadius: 2,
                            backgroundColor: (row().percent ?? 0) >= 85 ? p().warning : p().primary,
                          }}
                        />
                      </View>
                    </If>
                  </View>
                )}
              </Each>
            </View>
          </If>
          <If when={!usageLoading() && usageRows().length === 0}>
            <Text style={{ fontSize: 12, color: p().mutedForeground }}>
              {t('usageInsights.entry.tooltip')}
            </Text>
          </If>
          <Button
            style={{
              height: 32,
              borderRadius: 8,
              backgroundColor: p().buttonSolid,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().buttonSolidHover }}
            onPress={() => {
              desktopState.servicesMenuOpen.set(false);
              desktopState.activeMainTab.set('usage');
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
              {t('usageInsights.title')}
            </Text>
          </Button>
        </View>
      </If>

      <If when={activeTab() === 'mcp'}>
        <View style={{ gap: 8, paddingVertical: 4 }}>
          <If when={mcpLoading()}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 14 }}>
              <DesktopSpinner size={14} color={p().mutedForeground} />
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>{t('common.loading')}</Text>
            </View>
          </If>
          <If when={!mcpLoading() && mcpServers().length > 0}>
            <Scroll style={{ maxHeight: 240 }}>
              <View style={{ gap: 4 }}>
                <Each of={mcpServers()} key={s => s.name}>
                  {srv => {
                    const isConnected = () => srv().status === 'connected';
                    const isBusy = () => mcpBusyName() === srv().name;
                    return (
                      <View
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 8,
                          borderRadius: 10,
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 8,
                          backgroundColor: desktopGlassInsetFill(),
                          borderWidth: 0,
                        }}
                      >
                        <View
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: 4,
                            backgroundColor: isConnected()
                              ? p().success
                              : srv().status === 'failed'
                                ? p().error
                                : p().mutedForeground,
                          }}
                        />
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                            {srv().name}
                          </Text>
                          <Text style={{ fontSize: 11, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                            {srv().error || srv().status}
                          </Text>
                        </View>
                        <Button
                          style={{
                            height: 24,
                            paddingHorizontal: 8,
                            borderRadius: 6,
                            backgroundColor: p().buttonSolid,
                            alignItems: 'center',
                            justifyContent: 'center',
                            ...DESKTOP_BTN_TRANSITION,
                          }}
                          hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                          onPress={() => { if (!isBusy()) void toggleMcpServer(srv()); }}
                        >
                          <If when={isBusy()} else={<Text style={{ fontSize: 11, color: p().foreground }}>{isConnected() ? '×' : '✓'}</Text>}>
                            <DesktopSpinner size={11} color={p().foreground} />
                          </If>
                        </Button>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </Scroll>
          </If>
          <If when={!mcpLoading() && mcpServers().length === 0}>
            <Text style={{ fontSize: 12, color: p().mutedForeground }}>
              MCP
            </Text>
          </If>
          <Button
            style={{
              height: 32,
              borderRadius: 8,
              backgroundColor: p().buttonSolid,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().buttonSolidHover }}
            onPress={() => {
              desktopState.servicesMenuOpen.set(false);
              desktopOpenSettings({ page: 'mcp' });
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
              {t('sessions.sidebar.footer.actions.settings')}
            </Text>
          </Button>
        </View>
      </If>
    </View>
  );
}
