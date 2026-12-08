import { batch, cleanup, computed, effect, host, Scroll, Text, untracked, View } from 'nsh';
import { Button, Terminal, type TerminalRef } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive, createDebouncedCallback, createKeySet, createStore, createTimeout } from './kit';
import { record, text } from './model';
import { app } from './state';
import { nativeAppearance } from './appearance';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_CLOSE_ACTIVE_STYLE,
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopSpinner,
  desktopCloseButtonHoverStyle,
  desktopIconSpringHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import {
  desktopCurrentDirectory,
  desktopState,
  desktopToggleBottomTerminal,
  schedulePersistDesktopLayout,
} from './desktop-state';
import { desktopPalette } from './desktop-theme';
import {
  desktopTerminalFocused,
  subscribeDesktopShortcutCommand,
} from './desktop-shortcuts';

type DesktopTerminalTab = {
  id: string;
  sessionId: string | null;
  title: string;
  directory: string;
  status: 'connecting' | 'ready' | 'closed' | 'error';
  error?: string;
};

let termCounter = 0;
const MAX_PENDING_CHUNKS = 128;

/**
 * Electron-aligned Bottom Terminal Dock powered by NSH 0.8.0's native Rust `Terminal` (vte)
 * wired to Yuri Host's authenticated PTY WebSocket via the desktop Rust bridge.
 */
export function DesktopTerminalDock() {
  const p = () => desktopPalette();
  const [dock, setDock] = createStore<{ tabs: DesktopTerminalTab[]; activeId: string | null }>({
    tabs: [],
    activeId: null,
  });
  const hoveredTabs = createKeySet<string>();
  const alive = createActive(undefined, false);
  const focusTimer = createTimeout();
  const connectTimer = createTimeout();
  const refs = new Map<string, TerminalRef>();
  const pendingBuffers = new Map<string, string[]>();
  const lastSizeByTab = new Map<string, { cols: number; rows: number }>();
  const pendingResizes = new Map<string, { sessionId: string; cols: number; rows: number }>();
  const pendingConnects = new Map<string, { cwd: string; dueAt: number }>();
  let connEpoch = 0;

  const flushResizes = createDebouncedCallback(() => {
    if (!alive() || !host.available()) {
      pendingResizes.clear();
      return;
    }
    const scope = app.runtimeScope();
    const entries = [...pendingResizes.values()];
    pendingResizes.clear();
    for (const { sessionId, cols, rows } of entries) {
      void host
        .call('terminal.resize', {
          expectedHost: scope,
          sessionId,
          cols,
          rows,
        })
        .catch(() => {});
    }
  }, 60);

  function patchTabs(
    match: (item: DesktopTerminalTab) => boolean,
    patch: Partial<DesktopTerminalTab>,
  ) {
    setDock('tabs', prev => prev.map(item => (match(item) ? { ...item, ...patch } : item)));
  }

  function scheduleNextPendingConnect() {
    connectTimer.clear();
    if (!pendingConnects.size) return;
    let earliest = Infinity;
    for (const entry of pendingConnects.values()) {
      if (entry.dueAt < earliest) earliest = entry.dueAt;
    }
    connectTimer.schedule(() => {
      if (!alive()) return;
      const now = Date.now();
      const ready: Array<[string, string]> = [];
      for (const [id, entry] of pendingConnects) {
        if (entry.dueAt <= now) {
          pendingConnects.delete(id);
          ready.push([id, entry.cwd]);
        }
      }
      for (const [id, cwd] of ready) void connectTab(id, cwd);
      scheduleNextPendingConnect();
    }, Math.max(0, earliest - Date.now()));
  }

  function clearScheduledWork() {
    focusTimer.clear();
    connectTimer.clear();
    pendingConnects.clear();
    flushResizes.cancel();
    pendingResizes.clear();
    lastSizeByTab.clear();
  }

  function detachAllTabs() {
    if (!host.available()) return;
    for (const tab of untracked(dock.tabs)) {
      if (tab.sessionId) {
        void host.call('terminal.detach', { sessionId: tab.sessionId }).catch(() => {});
      }
    }
  }

  const directory = computed(() => desktopCurrentDirectory(app.projects()));
  const activeTab = computed(() => dock.tabs().find(item => item.id === dock.activeId()) ?? dock.tabs()[0] ?? null);

  function writeToTab(sessionId: string, data: string) {
    const tab = untracked(dock.tabs).find(item => item.sessionId === sessionId);
    if (!tab) return;
    const ref = refs.get(tab.id);
    if (ref) {
      ref.write(data);
    } else {
      const buf = pendingBuffers.get(tab.id) ?? [];
      if (buf.length >= MAX_PENDING_CHUNKS) buf.shift();
      buf.push(data);
      pendingBuffers.set(tab.id, buf);
    }
  }

  const unsub = host.on('terminal.event', raw => {
    if (!alive()) return;
    const msg = record(raw);
    const sid = text(msg.sessionId);
    const hostID = text(msg.hostID);
    const activeHostID = app.connection()?.id;
    if (hostID && activeHostID && hostID !== activeHostID) return;
    const ev = record(msg.event);
    const evType = text(ev.type);
    if (!sid) return;
    if (evType === 'ready' || evType === 'connected') {
      const target = untracked(dock.tabs).find(item => item.sessionId === sid);
      if (target && target.status !== 'ready') {
        patchTabs(item => item.sessionId === sid, { status: 'ready', error: undefined });
        const measured = lastSizeByTab.get(target.id);
        if (measured && (measured.cols !== 100 || measured.rows !== 24)) {
          scheduleResize(target.id, sid, measured.cols, measured.rows, true);
        }
        if (untracked(activeTab)?.id === target.id && desktopState.bottomTerminalOpen()) {
          refs.get(target.id)?.focus();
        }
      }
    } else if (evType === 'data' || evType === 'output') {
      const chunk = text(ev.data);
      const target = untracked(dock.tabs).find(item => item.sessionId === sid);
      if (target && target.status === 'connecting') {
        patchTabs(item => item.sessionId === sid, { status: 'ready', error: undefined });
      }
      if (chunk) writeToTab(sid, chunk);
    } else if (evType === 'error') {
      const errText = text(ev.message) || text(ev.code) || t('terminalView.error.startSessionFailed');
      if (ev.fatal === true) {
        patchTabs(item => item.sessionId === sid, { status: 'error', error: errText });
      }
    } else if (evType === 'closed' || evType === 'exit') {
      patchTabs(item => item.sessionId === sid, { status: 'closed' });
    }
  });
  cleanup(unsub);

  async function connectTab(localId: string, cwd: string) {
    const myEpoch = connEpoch;
    const isTabLive = () =>
      alive() && myEpoch === connEpoch && untracked(dock.tabs).some(tab => tab.id === localId);
    const scope = app.runtimeScope();
    if (!scope || !host.available()) {
      if (!alive() || myEpoch !== connEpoch) return;
      patchTabs(item => item.id === localId, {
        status: 'error',
        error: t('terminalView.error.startSessionFailed'),
      });
      return;
    }

    const size = lastSizeByTab.get(localId) ?? { cols: 100, rows: 24 };
    let createdSessionId = '';
    try {
      const created = record(
        await host.call('terminal.create', {
          expectedHost: scope,
          cwd,
          cols: size.cols,
          rows: size.rows,
        }),
      );
      const sid = text(created.sessionId) || text(created.id) || text(record(created.data).sessionId);
      createdSessionId = sid;
      if (!isTabLive()) {
        if (sid && host.available()) {
          void host.call('terminal.close', { sessionId: sid }).catch(() => undefined);
        }
        return;
      }
      if (!sid) throw new Error('terminal_create_failed');
      patchTabs(item => item.id === localId, { sessionId: sid, error: undefined });
      await host.call('terminal.attach', {
        expectedHost: scope,
        sessionId: sid,
      });
      if (!isTabLive()) {
        if (host.available()) {
          void host.call('terminal.close', { sessionId: sid }).catch(() => undefined);
        }
        return;
      }
      // Fallback ready transition once WS attach + bind succeeded (in case `bok` arrived before state commit)
      patchTabs(item => item.id === localId && item.status === 'connecting', {
        status: 'ready',
        error: undefined,
      });
      const measured = lastSizeByTab.get(localId);
      if (measured && (measured.cols !== size.cols || measured.rows !== size.rows)) {
        scheduleResize(localId, sid, measured.cols, measured.rows, true);
      }
      if (untracked(activeTab)?.id === localId && desktopState.bottomTerminalOpen()) {
        refs.get(localId)?.focus();
      }
    } catch (err) {
      if (!isTabLive()) {
        if (createdSessionId && host.available()) {
          void host.call('terminal.close', { sessionId: createdSessionId }).catch(() => undefined);
        }
        return;
      }
      patchTabs(item => item.id === localId, {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function spawnTab() {
    const cwd = directory() || '.';
    const localId = `term-${++termCounter}`;
    const nextTab: DesktopTerminalTab = {
      id: localId,
      sessionId: null,
      title: `${t('layout.mainTab.terminal')} ${termCounter}`,
      directory: cwd,
      status: 'connecting',
    };
    setDock(prev => ({ tabs: [...prev.tabs, nextTab], activeId: localId }));
    // Wait for <Terminal>'s first onResize so the PTY starts at the exact dock cell width
    // (avoiding wrapped startup lines); fall back after 180ms if layout doesn't emit yet.
    pendingConnects.set(localId, { cwd, dueAt: Date.now() + 180 });
    scheduleNextPendingConnect();
  }

  async function restartTab(tab: DesktopTerminalTab) {
    if (pendingConnects.delete(tab.id)) scheduleNextPendingConnect();
    pendingResizes.delete(tab.id);
    if (tab.sessionId && host.available()) {
      void host
        .call('terminal.close', {
          expectedHost: app.runtimeScope(),
          sessionId: tab.sessionId,
        })
        .catch(() => undefined);
    }
    refs.get(tab.id)?.reset();
    pendingBuffers.delete(tab.id);
    patchTabs(item => item.id === tab.id, {
      sessionId: null,
      status: 'connecting',
      error: undefined,
    });
    await connectTab(tab.id, tab.directory || directory() || '.');
  }

  async function closeTab(tab: DesktopTerminalTab) {
    refs.delete(tab.id);
    pendingBuffers.delete(tab.id);
    lastSizeByTab.delete(tab.id);
    hoveredTabs.delete(tab.id);
    if (pendingConnects.delete(tab.id)) scheduleNextPendingConnect();
    pendingResizes.delete(tab.id);
    const remaining = untracked(dock.tabs).filter(item => item.id !== tab.id);
    setDock({
      tabs: remaining,
      ...(untracked(dock.activeId) === tab.id ? { activeId: remaining.at(-1)?.id ?? null } : {}),
    });
    if (tab.sessionId && host.available()) {
      void host
        .call('terminal.close', {
          expectedHost: app.runtimeScope(),
          sessionId: tab.sessionId,
        })
        .catch(() => {});
    }
    if (remaining.length === 0) {
      focusTimer.clear();
      batch(() => {
        desktopState.bottomTerminalOpen.set(false);
        desktopState.bottomTerminalExpanded.set(false);
      });
      schedulePersistDesktopLayout();
    }
  }

  function scheduleResize(tabId: string, sessionId: string | null, cols: number, rows: number, force = false) {
    const prev = lastSizeByTab.get(tabId);
    if (!force && prev && prev.cols === cols && prev.rows === rows) return;
    lastSizeByTab.set(tabId, { cols, rows });
    const pendingConnect = pendingConnects.get(tabId);
    if (pendingConnect && !sessionId) {
      pendingConnects.delete(tabId);
      scheduleNextPendingConnect();
      void connectTab(tabId, pendingConnect.cwd);
      return;
    }
    if (!sessionId || !host.available()) return;
    pendingResizes.set(tabId, { sessionId, cols, rows });
    flushResizes.run();
  }

  // Clear terminal tabs when Host connection switches
  let lastConnKey = '';
  effect(() => {
    const conn = app.connection();
    const key = conn ? `${conn.id}:${conn.authorizationID ?? ''}` : '';
    if (lastConnKey && key !== lastConnKey) {
      connEpoch++;
      untracked(() => {
        clearScheduledWork();
        detachAllTabs();
        setDock.reset();
        hoveredTabs.clear();
        refs.clear();
        pendingBuffers.clear();
      });
    }
    lastConnKey = key;
  });

  effect(() => {
    const open = desktopState.bottomTerminalOpen();
    const curId = dock.activeId();
    focusTimer.clear();
    if (!open) {
      untracked(() => {
        desktopTerminalFocused.set(false);
        if (curId) refs.get(curId)?.node?.blur();
      });
      return;
    }
    untracked(() => {
      if (dock.tabs().length === 0) {
        void spawnTab();
      } else if (curId) {
        focusTimer.schedule(() => {
          if (!alive() || !desktopState.bottomTerminalOpen()) return;
          refs.get(curId)?.focus();
        }, 16);
      }
    });
  });

  cleanup(
    subscribeDesktopShortcutCommand(cmd => {
      if (!alive()) return;
      if (cmd === 'open-new-terminal') {
        if (!desktopState.bottomTerminalOpen()) {
          batch(() => {
            desktopState.bottomTerminalOpen.set(true);
            desktopState.activeMainTab.set('chat');
          });
          schedulePersistDesktopLayout();
        }
        void spawnTab();
        return;
      }
      if (!desktopState.bottomTerminalOpen()) return;
      if (cmd === 'new-terminal-tab') {
        void spawnTab();
        return;
      }
      if (cmd === 'previous-terminal-tab' || cmd === 'next-terminal-tab') {
        const list = untracked(dock.tabs);
        if (list.length <= 1) return;
        const idx = list.findIndex(item => item.id === untracked(dock.activeId));
        const delta = cmd === 'next-terminal-tab' ? 1 : -1;
        const nextTab = list[((idx >= 0 ? idx : 0) + delta + list.length) % list.length];
        if (nextTab) {
          setDock('activeId', nextTab.id);
          refs.get(nextTab.id)?.focus();
        }
      }
    }),
  );

  cleanup(() => {
    desktopTerminalFocused.set(false);
    clearScheduledWork();
    detachAllTabs();
    hoveredTabs.clear();
    refs.clear();
    pendingBuffers.clear();
  });

  return (
    <View
      testID="desktop-terminal-dock"
      style={{
        flex: 1,
        backgroundColor: p().background,
        borderTopWidth: 1,
        borderTopColor: p().border,
        flexDirection: 'column',
      }}
    >
      {/* Terminal Dock Header Bar (Electron bg-background, no bottom divider) */}
      <View
        style={{
          height: 36,
          flexShrink: 0,
          paddingHorizontal: 12,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
          <Scroll
            horizontal
            style={{ flexShrink: 1, minWidth: 0 }}
            contentStyle={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Each of={dock.tabs()} key={tab => tab.id}>
                {tabAccessor => {
                  const tab = () => tabAccessor();
                  const selected = () => activeTab()?.id === tab().id;
                  const connecting = () => tab().status === 'connecting';
                  return (
                    <View
                      onMouseEnter={() => hoveredTabs.add(tab().id)}
                      onMouseLeave={() => hoveredTabs.delete(tab().id)}
                      style={{
                        height: 26,
                        maxWidth: 210,
                        flexShrink: 0,
                        overflow: 'hidden',
                        paddingLeft: 4,
                        paddingRight: 4,
                        borderRadius: 6,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 4,
                        backgroundColor: selected()
                          ? p().selection
                          : hoveredTabs.has(tab().id)
                            ? p().hover
                            : 'transparent',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                    >
                      <Button
                        testID={`desktop-terminal-tab-${tab().id}`}
                        style={{
                          height: 24,
                          flexShrink: 1,
                          minWidth: 0,
                          paddingHorizontal: 4,
                          borderRadius: 5,
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 5,
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: selected() ? 'transparent' : p().hover }}
                        activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                        onPress={() => setDock('activeId', tab().id)}
                      >
                        <If
                          when={connecting()}
                          else={
                            <Icon
                              name="terminal-box"
                              size={12}
                              color={selected() ? p().foreground : p().mutedForeground}
                            />
                          }
                        >
                          <DesktopSpinner
                            size={12}
                            color={selected() ? p().foreground : p().mutedForeground}
                          />
                        </If>
                        <Text
                          style={{
                            fontSize: 12,
                            color: selected() ? p().foreground : p().mutedForeground,
                            flexShrink: 1,
                            minWidth: 0,
                            maxWidth: 145,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {tab().title}
                        </Text>
                      </Button>
                      <Button
                        accessibilityLabel={t('terminalView.tabs.closeTabTitle')}
                        style={{
                          width: 16,
                          height: 16,
                          flexShrink: 0,
                          borderRadius: 4,
                          alignItems: 'center',
                          justifyContent: 'center',
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: p().hover }}
                        activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                        onPress={() => { void closeTab(tab()); }}
                      >
                        <Icon name="close" size={11} color={p().mutedForeground} />
                      </Button>
                    </View>
                  );
                }}
              </Each>
            </View>
          </Scroll>

          <Button
            testID="desktop-terminal-new-tab"
            accessibilityLabel={t('terminalView.tabs.newTabTitle')}
            style={{
              width: 26,
              height: 26,
              flexShrink: 0,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              ...desktopSpringTransition(),
            }}
            hoverStyle={desktopIconSpringHoverStyle()}
            activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
            onPress={() => { void spawnTab(); }}
          >
            <Icon name="add" size={14} color={p().mutedForeground} />
          </Button>
        </View>

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
          <Button
            accessibilityLabel={
              desktopState.bottomTerminalExpanded()
                ? t('terminalView.bottomDock.restoreAria')
                : t('terminalView.bottomDock.expandAria')
            }
            style={{
              width: 28,
              height: 28,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              ...desktopSpringTransition(),
            }}
            hoverStyle={desktopIconSpringHoverStyle()}
            activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
            onPress={() => {
              desktopState.bottomTerminalExpanded.set(!desktopState.bottomTerminalExpanded());
            }}
          >
            <Icon
              name={desktopState.bottomTerminalExpanded() ? 'fullscreen-exit' : 'fullscreen'}
              size={15}
              color={p().mutedForeground}
            />
          </Button>
          <Button
            testID="desktop-terminal-close"
            accessibilityLabel={t('terminalView.bottomDock.closeAria')}
            style={{
              width: 28,
              height: 28,
              borderRadius: 7,
              alignItems: 'center',
              justifyContent: 'center',
              ...desktopSpringTransition(460, 26),
            }}
            hoverStyle={desktopCloseButtonHoverStyle(false)}
            activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
            onPress={desktopToggleBottomTerminal}
          >
            <Icon name="close" size={15} color={p().mutedForeground} />
          </Button>
        </View>
      </View>

      {/* Active Terminal Viewport (Electron pl-4 pr-1.5 pt-3 pb-4) */}
      <View
        testID="desktop-terminal-viewport"
        onFocus={() => desktopTerminalFocused.set(true)}
        onBlur={() => desktopTerminalFocused.set(false)}
        onPressDown={() => desktopTerminalFocused.set(true)}
        style={{
          flex: 1,
          paddingLeft: 16,
          paddingRight: 6,
          paddingTop: 12,
          paddingBottom: 16,
          backgroundColor: p().background,
        }}
      >
        <Each of={dock.tabs()} key={tab => tab.id}>
          {tabAccessor => {
            const tab = () => tabAccessor();
            const isSelected = () => activeTab()?.id === tab().id;
            return (
              <View style={{ flex: 1, position: 'relative', display: isSelected() ? 'flex' : 'none', flexDirection: 'column' }}>
                <If when={tab().status === 'connecting'}>
                  <View
                    style={{
                      position: 'absolute',
                      top: 0,
                      right: 0,
                      bottom: 0,
                      left: 0,
                      zIndex: 5,
                      pointerEvents: 'none',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexDirection: 'row',
                      gap: 8,
                    }}
                  >
                    <DesktopSpinner size={12} color={p().mutedForeground} />
                    <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                      {t('mobile.connect.connecting')}
                    </Text>
                  </View>
                </If>
                <If when={tab().status === 'closed'}>
                  <View
                    style={{
                      flexShrink: 0,
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      marginBottom: 8,
                      borderRadius: 8,
                      backgroundColor: p().card,
                      borderWidth: 1,
                      borderColor: p().border,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                    }}
                  >
                    <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                      {t('terminalView.error.sessionEnded')}
                    </Text>
                    <Button
                      style={{
                        height: 24,
                        paddingHorizontal: 10,
                        borderRadius: 6,
                        backgroundColor: p().buttonSolid,
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                      activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                      onPress={() => { void restartTab(tab()); }}
                    >
                      <Text style={{ fontSize: 11, fontWeight: '500', color: p().foreground }}>
                        {t('terminalView.actions.hardRestart')}
                      </Text>
                    </Button>
                  </View>
                </If>
                <If when={tab().status === 'error'}>
                  <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8 }}>
                    <Text style={{ fontSize: 13, color: p().error }}>{tab().error || t('terminalView.error.startSessionFailed')}</Text>
                    <Button
                      style={{
                        height: 30,
                        paddingHorizontal: 12,
                        borderRadius: 8,
                        backgroundColor: p().buttonSolid,
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                      activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                      onPress={() => { void restartTab(tab()); }}
                    >
                      <Text style={{ fontSize: 12, color: p().foreground }}>
                        {t('terminalView.actions.retry')}
                      </Text>
                    </Button>
                  </View>
                </If>
                <If when={tab().status !== 'error'}>
                  <Terminal
                    testID={`desktop-terminal-surface-${tab().id}`}
                    ref={r => {
                      refs.set(tab().id, r);
                      const queued = pendingBuffers.get(tab().id);
                      if (queued?.length) {
                        for (const chunk of queued) r.write(chunk);
                        pendingBuffers.delete(tab().id);
                      }
                      if (isSelected() && desktopState.bottomTerminalOpen()) {
                        r.focus();
                      }
                    }}
                    scrollback={10000}
                    fontSize={nativeAppearance.current()?.terminalFontSize ?? 12}
                    lineHeight={Math.round((nativeAppearance.current()?.terminalFontSize ?? 12) * 1.55)}
                    cursorStyle={{ width: 2, backgroundColor: p().foreground }}
                    style={{ flex: 1, backgroundColor: p().background }}
                    onTitleChange={e => {
                      const nextTitle = e.title?.trim();
                      if (!nextTitle) return;
                      patchTabs(item => item.id === tab().id, { title: nextTitle });
                    }}
                    onData={e => {
                      const current = tab();
                      if (!current.sessionId || current.status === 'closed' || current.status === 'error' || !host.available()) return;
                      void host
                        .call('terminal.input', {
                          expectedHost: app.runtimeScope(),
                          sessionId: current.sessionId,
                          data: e.data,
                        })
                        .catch(() => {});
                    }}
                    onResize={e => {
                      scheduleResize(tab().id, tab().sessionId, e.cols, e.rows);
                    }}
                  />
                </If>
              </View>
            );
          }}
        </Each>
      </View>
    </View>
  );
}
