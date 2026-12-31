import { batch, cleanup, computed, createMotion, effect, host, keymap, lifecycle, Overlay, platform, reduceMotion, safeArea, Scroll, signal, Storage, Text, untracked, View, windowSize, type JSX, type Size, type ViewRef } from 'nsh';
import { NavStack, TextView } from 'nsh/base';
import { firstAssistantNavigationContact } from '../ui/src/components/assistants/sortAssistantContacts';
import type { TandemLogin } from '../ui/src/lib/tandemLogin';
import { appDirectResource, botCreationContext, createProjectsNavigation, detailNav, displayedRoute, draftChatRoute, leftSidebarHidden, nav, openAppResourceFile, openBotEditor, openChat, openChatFromSearch, openTaskEditor, openWideMainTab, projectChangesSource, projectSearchCommands, pushNewSession, resourceConnectionClear, retentionController, routeDirectory, routeOnTop, settingsCallbacks, showChat, showNewSession, sideNav, toggleWideSidebar, topDisplayedRoute, wideNavigation, type Route } from './app-navigation';
import { nativeAppearance, NativeAppearanceSync, nativeCodeTextViewStyles } from './appearance';
import { AssistantDetails, AssistantHome, AssistantSettings, assistantChatTarget } from './assistants';
import { AssistantWallpaper } from './assistants-workspace';
import { NativeChangesSheet } from './chat-changes';
import { NativeChatHeaderEdge } from './chat-chrome-native';
import { ChatModels } from './chat-models';
import { Chat } from './chat-page';
import { AddConnectionPage, canScanQr, handleTandemLogin, hasPendingSwarmRecoveryKey, homeSurface, loginNotice, pendingPasswordTarget, RECOVERY_DELAY_MS, ReauthorizeConnection, recoveryElapsed, scanConnecting, scanWelcomeConnection, welcomeController, welcomeError, welcomeSharedProps } from './connection-surface';
import { NativeConfirmDialogHost } from './confirm-dialog';
import { NativeActionSheetHost } from './native-action-menu';
import { ContextUsageRoute } from './context-usage-route';
import { deepLinkSettingsPage, parseNativeDeepLink, resolveDeepLinkTarget, type NavigationLink } from './deep-links';
import { DesktopChromeSlot } from './desktop-chrome-slot';
import { NativeDeviceChatPreferences } from './device-chat-preferences-root';
import { NativeToast, type ToastMessage } from './error-notice';
import { BotEditor, TaskEditor } from './features';
import { observeAndroidGlassMotion, androidGlass } from './glass-surface';
import { updateMobileTabBarHeight } from './global-speech';
import { NativeMobileTtsMediaPlayer } from './tts-media-player';
import { createGuiAppsController, type GuiAppsController, type GuiAppsSource } from './gui-apps';
import { createNativeGuiAppsSource } from './gui-apps-native';
import { AndroidGuiPreviewSheet, GuiAppsButton, GuiAppsSheet } from './gui-apps-sheet';
import { language, t } from './i18n';
import { installIosLiveActivity } from './ios-live-activity';
import { createStore, createTimeout } from './kit';
import { isLoginUrlAttempt } from './mobile-init-model';
import { isMobileHomeInteractive, isMobileSwarmSelected, resolveMobileHomeShellKeys } from './mobile-swarm-home';
import { MobileConnectionWelcome, StartupConnectionSplash } from './mobile-welcome';
import { nameOf, record, text, type Connection } from './model';
import { NativeTabBar } from './native-tab-bar';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { NavPage } from './navigation-page';
import { NativeNewSessionPage } from './new-session-page';
import { createNotificationOnboarding } from './notification-core';
import { notificationPreferenceValue } from './notification-preferences-core';
import { createNativeNotificationRoot, nativeNotificationScope } from './notification-root';
import { nativeNotificationAuthorization, nativeNotificationSettings } from './notification-runtime';
import { ProjectDetail, ProjectsHome } from './projects';
import { projectsAttention } from './projects-attention';
import { ProjectDirectoryPage } from './projects-directory';
import { ProjectsHomeSheet, type ProjectHomeSheetIntent } from './projects-home-sheet';
import { prewarmRemoteProjectsCatalog, remoteCatalogCacheScope } from './projects-remote-catalog';
import { ProjectsSearchPage } from './projects-search';
import { onPermissionAutoAcceptEvent } from './permission-auto-accept';
import { onQuestionDelegateEvent } from './question-delegate';
import { NativeRemoteDesktopPage } from './remote-desktop';
import type { RemoteDesktopOrientation } from './remote-desktop-geometry';
import { ResourceFilesPage, ResourcePreviewPage, SessionResourceSheet } from './resource-navigation';
import { ContactAttachmentPreview } from './resources';
import { resourcePath, resourceWithin } from './resources-model';
import { createRouteRenderer, type RouteContext, type RouteRenderers } from './route-registry';
import { bindRemoteRequest, native } from './runtime';
import { ScheduledHome, ScheduledRunPage, ScheduledTaskDetail } from './schedules';
import { buildVerifiedDeviceNameMap, type SessionSourceDisplayContext } from './session-source-device';
import { NativeSessionSwitcherPage } from './session-switcher';
import { SettingsHome } from './settings';
import { createNativeAboutDiagnosticsRoot } from './settings-about-root';
import { NativeClientUpdateNotice } from './settings-client-update';
import { settingsCanvasStyle, settingsPalette } from './settings-controls';
import { deviceChatPreferences } from './settings-preferences-device';
import { createNativeRetentionOwner } from './settings-retention';
import { NativeSetupTourOwners, openSetupTour, SetupTourDetailRoutePage, SetupTourRoutePage } from './setup-tour-surface';
import { app, awaitNotificationCatalogReady, captureHostOperation, captureHostRequest, disconnectConnection, epoch, hadSwarmSelection, loadConnections, observeRuntime, refresh, registerFeedbackPageOwner, run, runtimeLifecycle, startMobileSwarmRuntime, swarmStatus, swarmStatusReady } from './state';
import { UsageDockBar } from './usage-dock-bar';
import { UsageInsightsPage } from './usage-insights';
import { invalidateNativeVoiceSettings } from './voice-settings';
import { ChatHeaderSidebarToggle } from './chat-header';
import { DetailPanePage } from './detail-pane-page';
import { currentWideSidebarWidth, currentWideSidePaneWidth, DetailPaneProvider, PaneNeighborsProvider, PaneSizeProvider, setWideSidebarOverride, setWideSidePaneOverride, SidePaneProvider, wideLayout, wideSidebarBounds, wideSidebarLeadingInsets, wideSidePaneBounds } from './wide-layout';
import { sessionSelection } from './wide-selection';
import { detailPaneFallbackSize, leftPaneSize, protectedSessionIDs, selectedSessionKey, sidePaneFallbackSize, viewedLocalSessionID, wideColumnsLayout } from './wide-shell';
import { WideSidebarFooter, WideSidebarHeader, WideSplitHandle, type ProjectsSidebarControls, type WideSidebarActiveSection } from './wide-sidebar';
import { WideProjectSettingsPage, WideSettingsPage, WideSettingsView } from './wide-settings';
import { BtwRoutePage, ConnectionEditorPage, Files, SettingsOperationPage, SettingsQuotaOperationPage } from './workspace-surfaces';

const projectsNavigation = createProjectsNavigation({ onScanQr: () => { void scanWelcomeConnection({ fromConnectedHome: true }); } });
const swarmVerifiedDeviceNames = computed(() => buildVerifiedDeviceNameMap(swarmStatus().devices));
const swarmSourceDeviceContext = computed<SessionSourceDisplayContext | undefined>(() => {
  const status = swarmStatus();
  if (!status.available || !status.connected) return undefined;
  const selfId = status.self?.deviceId;
  return {
    localDeviceId: selfId,
    localDeviceName: selfId ? swarmVerifiedDeviceNames().get(selfId) : undefined,
  };
});
const appFlag = (key: 'connectionsReady' | 'everConnectedForHost' | 'authExpired', fallback: boolean) => (app as unknown as Record<string, (() => boolean) | undefined>)[key]?.() ?? fallback;
const connectionKey = (c: Connection) => JSON.stringify([c.id, c.url, c.authorizationID]);
const HOME_REVEAL_START_HEIGHT = 120;
/** Home is the page the user interacts with: nothing covers it, and wide windows show conversations beside it. */
const homeOnTop = () => routeOnTop(nav.routes()[0]);

function ProjectsHomeSurface(props: { active: boolean; visible: boolean; topInset?: number; bottomInset?: number; guiApps?: GuiAppsController; sidebar?: boolean; sidebarChrome?: { header: (controls: ProjectsSidebarControls) => JSX.Element; footer: () => JSX.Element }; verifiedDeviceNames?: () => ReadonlyMap<string, string>; sourceDeviceContext?: () => SessionSourceDisplayContext | undefined }) {
  const sheet = signal<ProjectHomeSheetIntent | null>(null);
  const open = (intent: ProjectHomeSheetIntent) => { if (props.active && !sheet()) sheet.set(intent); };
  return <>
    <ProjectsHome {...projectsNavigation} {...(props.guiApps && !props.sidebar ? { leadingActions: () => <GuiAppsButton apps={props.guiApps!} disabled={!!sheet()} /> } : {})} verifiedDeviceNames={props.verifiedDeviceNames} sourceDeviceContext={props.sourceDeviceContext} active={props.active} visible={props.visible} topInset={props.topInset} bottomInset={props.bottomInset} sidebar={props.sidebar} sidebarChrome={props.sidebarChrome}
      onOpenRemoteSession={({ sessionId, title, directory, hubId, hostId, instanceId, scopeGeneration }, remoteProject) => openChat({ kind: 'session', id: sessionId, title, directory, remoteProject, remote: { hubId, hostId, instanceId, ...(scopeGeneration ? { scopeGeneration } : {}) } })}
      onNewRemoteSession={remote => pushNewSession({ kind: 'new-session', remote })}
      onRemoteFiles={({ directory, project, remote }) => nav.push({ kind: 'files', directory, path: directory, remote, workspaceDirectories: project.paths })}
      onRemoteChanges={({ directory, project, remote }) => projectChangesSource.set({ kind: 'workspace', directory, remote, workspaceDirectories: project.paths })}
      onOpenProject={project => open({ kind: 'worktrees', project })} onEditProject={project => open({ kind: 'edit', project })}
      onAddProject={() => open({ kind: 'directory' })} onNewWorktree={project => open({ kind: 'new-worktree', project })}
      instanceOptions={app.connections().map(c => ({ id: c.id, label: c.label, active: c.id === app.connection()?.id, disabled: false }))} />
    <If when={!!sheet()}><ProjectsHomeSheet intent={sheet()!} active={props.active} navigation={projectsNavigation} onNewRemoteSession={remote => pushNewSession({ kind: 'new-session', remote })} onReplace={intent => sheet.set(intent)} onClosed={() => sheet.set(null)} /></If>
  </>;
}

/** PC-style left sidebar mounted in wide mode (unfolded foldables and tablets) instead of the mobile Home card list + TabBar. */
function WideSidebarSurface(props: { active: boolean; visible: boolean; guiApps?: GuiAppsController; verifiedDeviceNames?: () => ReadonlyMap<string, string>; sourceDeviceContext?: () => SessionSourceDisplayContext | undefined }) {
  const activeSection = (): WideSidebarActiveSection => {
    const top = displayedRoute(detailNav.routes().at(-1));
    if (!top) return 'new-session';
    if (top.kind === 'new-session' || top.kind === 'assistant-home' || top.kind === 'scheduled-home' || top.kind === 'usage-insights') return top.kind;
    return null;
  };
  const openDefaultNewSession = () => {
    const routes = detailNav.routes();
    const top = displayedRoute(routes.at(-1));
    if (routes.length === 0 || (top?.kind === 'new-session' && !top.project && !top.directory && !top.remote)) {
      if (nav.routes().length > 1) nav.popToRoot();
      if (sideNav.routes().length > 0) wideNavigation.closeSide();
      return;
    }
    pushNewSession({ kind: 'new-session' });
  };
  const instanceOptions = () => app.connections().map(c => ({ id: c.id, label: c.label, active: c.id === app.connection()?.id, disabled: false }));
  return (
    <View testID="wide-sidebar" class="flex-1 bg-card/40" style={{ paddingLeft: wideSidebarLeadingInsets(safeArea().left, platform.idiom).column }}>
      <ProjectsHomeSurface
        sidebar
        active={props.active}
        visible={props.visible}
        guiApps={props.guiApps}
        verifiedDeviceNames={props.verifiedDeviceNames}
        sourceDeviceContext={props.sourceDeviceContext}
        sidebarChrome={{
          header: controls => (
            <WideSidebarHeader
              controls={controls}
              active={() => props.active}
              activeSection={activeSection}
              guiApps={props.guiApps}
              onNewSession={openDefaultNewSession}
              onOpenSchedules={() => openWideMainTab('scheduled-home')}
              onOpenAssistants={() => openWideMainTab('assistant-home')}
              onOpenArchivedSessions={projectsNavigation.onOpenArchivedSessions}
            />
          ),
          footer: () => (
            <WideSidebarFooter
              activeSection={activeSection}
              instanceOptions={instanceOptions()}
              onOpenSettings={() => nav.push({ kind: 'settings-home' })}
              onOpenUsage={() => openWideMainTab('usage-insights')}
              onSwitchInstance={projectsNavigation.onSwitchInstance}
              onScanQr={projectsNavigation.onScanQr}
              onRemoteDesktop={projectsNavigation.onRemoteDesktop}
            />
          ),
        }}
      />
    </View>
  );
}

function ConnectedHomeTabs(props: { bottomInset: number; guiApps?: GuiAppsController; visible?: boolean; verifiedDeviceNames?: () => ReadonlyMap<string, string>; sourceDeviceContext?: () => SessionSourceDisplayContext | undefined }) {
  const visited = signal(0);
  effect(() => { const bit = 1 << app.tab(); untracked(() => { if (!(visited() & bit)) visited.set(visited() | bit); }); });
  const visible = () => props.visible !== false;
  const shown = (tab: number) => app.tab() === tab, active = (tab: number) => shown(tab) && homeOnTop() && visible();
  const mounted = (tab: number) => shown(tab) || (visited() & (1 << tab)) !== 0;
  // The header and first row own the inset so scrolling content can reach the status bar.
  const edgeToEdge = () => platform.os === 'ios' || androidGlass();
  const topInset = () => edgeToEdge() ? safeArea().top : 0;
  const pane = (tab: number, child: JSX.Element) => <If when={mounted(tab)}><View class="flex-1 flex-col" style={{ display: shown(tab) ? 'flex' : 'none' }} accessibilityElementsHidden={!shown(tab)}>{child}</View></If>;
  return <>
    <View class="absolute inset-0" style={{ display: shown(1) ? 'none' : 'flex', pointerEvents: 'none', zIndex: 0 }} accessibilityElementsHidden={shown(1)}>
      <DesktopChromeSlot
        slot="window.backdrop"
        active={() => homeOnTop() && visible() && !shown(1)}
        containerStyle={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, overflow: 'hidden', pointerEvents: 'none' }}
      />
    </View>
    <If when={mounted(1)}><View class="absolute inset-0" style={{ display: shown(1) ? 'flex' : 'none', pointerEvents: 'none' }} accessibilityElementsHidden><AssistantWallpaper /></View></If>
    <View class="flex-1" style={{ paddingTop: edgeToEdge() || shown(4) ? 0 : safeArea().top, paddingLeft: safeArea().left, paddingRight: wideLayout() ? 0 : safeArea().right }}>
      <If when={mounted(0)}><View class="flex-1 flex-col" style={{ display: shown(0) ? 'flex' : 'none' }} accessibilityElementsHidden={!shown(0)}><ProjectsHomeSurface topInset={topInset()} bottomInset={props.bottomInset} active={active(0)} visible={shown(0) && visible()} guiApps={props.guiApps} verifiedDeviceNames={props.verifiedDeviceNames} sourceDeviceContext={props.sourceDeviceContext} /></View></If>
      {pane(1, <AssistantHome wallpaper={false} topInset={topInset()} bottomInset={props.bottomInset} active={active(1)} onOpenChat={openChat} onCreate={() => openBotEditor()} onEdit={bot => nav.push({ kind: 'assistant-details', bot })} onOpenSettings={() => nav.push({ kind: 'settings', route: { page: 'assistants' } })} />)}
      {pane(2, <ScheduledHome topInset={topInset()} bottomInset={props.bottomInset} active={active(2)} onOpenAssistant={openChat} onCreate={() => openTaskEditor()} onEdit={item => openTaskEditor(item)} onOpenTask={item => nav.push({ kind: 'task', item })} onOpenRun={runs => nav.push({ kind: 'task-run', runs })} onOpenSession={openChat} />)}
      {pane(3, <SettingsHome {...settingsCallbacks} topInset={topInset()} bottomInset={props.bottomInset} active={active(3)} />)}
      {pane(4, <UsageInsightsPage {...settingsCallbacks} page="usage-insights" showTitle topInset={safeArea().top} bottomInset={props.bottomInset} active={active(4)} />)}
    </View>
  </>;
}

/** Startup reveal: the connected home opens from the splash logo's height to the full page. */
function HomeReveal(props: { children: JSX.Element }) {
  const [state, setState] = createStore({ full: 0, opened: reduceMotion() });
  let clip: ViewRef | undefined;
  return <View testID="home-reveal" class="absolute inset-0 justify-center" style={{ pointerEvents: 'box-none' }} onLayout={event => setState('full', event.bounds.size.height)}>
    <View ref={node => { clip = node; }} style={{ height: state.opened() ? state.full() : Math.min(state.full(), HOME_REVEAL_START_HEIGHT), overflow: 'hidden', pointerEvents: 'box-none' }}
      onLayout={event => { if (state.opened() || state.full() <= 0 || event.bounds.size.height <= 0) return; clip?.animateLayout({ type: 'spring', stiffness: 260, damping: 30, mass: 1 }); setState('opened', true); }}>
      <View style={{ position: 'absolute', left: 0, right: 0, top: '50%', height: state.full(), marginTop: -state.full() / 2, pointerEvents: 'box-none' }}>{props.children}</View>
    </View>
  </View>;
}

const WIDE_MOTION_EASING: [number, number, number, number] = [0.22, 1, 0.36, 1];
const WIDE_SIDEBAR_EXPAND_DURATION_MS = 180;
const WIDE_DETAIL_SWITCH_DURATION_MS = 170;

/**
 * Main conversation column of the wide layout. Every open conversation stays mounted so its state survives;
 * only the stack top is visible. When `detailNav` is empty, an implicit new-session draft renders directly
 * (matching PC desktop) and promotes itself into `detailNav` in place on first send. The shell provides the
 * column size before its children lay out.
 */
function DetailPane(props: { size: () => Size; columns: () => { showLeft: boolean; showSide: boolean }; render: (route: Route) => JSX.Element }) {
  const neighbors = () => ({ hasLeftNeighbor: props.columns().showLeft, hasRightNeighbor: props.columns().showSide });
  const defaultDraft = signal<Extract<Route, { kind: 'new-session' }>>({ kind: 'new-session' });
  let lastScope: string | undefined;
  effect(() => {
    const conn = app.connection();
    const scope = conn ? `${connectionKey(conn)}#${epoch()}` : '';
    const routes = detailNav.routes();
    untracked(() => {
      const current = defaultDraft();
      if (lastScope !== undefined && lastScope !== scope) {
        defaultDraft.set({ kind: 'new-session' });
      } else if (routes.length === 0 && draftChatRoute(current)()) {
        defaultDraft.set({ kind: 'new-session' });
      }
      lastScope = scope;
    });
  });
  const detailMotion = typeof createMotion === 'function' ? createMotion({ initial: { opacity: 1, translateX: 0 } }) : null;
  let initialized = false;
  let lastDetailRoute: Route | undefined;
  let switchSeq = 0;
  effect(() => {
    const top = detailNav.routes().at(-1) ?? defaultDraft();
    untracked(() => {
      if (!initialized) {
        initialized = true;
        lastDetailRoute = top;
        return;
      }
      const prev = lastDetailRoute;
      lastDetailRoute = top;
      if (!detailMotion || !top || prev === top || reduceMotion()) return;
      const seq = ++switchSeq;
      detailMotion.stop();
      detailMotion.opacity.set(0.72);
      detailMotion.translateX.set(12);
      void detailMotion.play(
        { keyframes: [{ opacity: 0.72, translateX: 12 }, { opacity: 1, translateX: 0 }] },
        { duration: WIDE_DETAIL_SWITCH_DURATION_MS, easing: WIDE_MOTION_EASING },
      ).catch(() => {}).finally(() => {
        if (seq === switchSeq) {
          detailMotion.opacity.set(1);
          detailMotion.translateX.set(0);
        }
      });
    });
  });
  cleanup(() => { switchSeq++; detailMotion?.stop(); });
  const renderedRoutes = computed(() => {
    const routes = detailNav.routes();
    return routes.length > 0 ? routes : [defaultDraft()];
  });
  const isVisible = (route: Route) => {
    const routes = detailNav.routes();
    return routes.length > 0 ? routes.at(-1) === route : route === defaultDraft();
  };
  const isActive = (route: Route) => {
    const routes = detailNav.routes();
    return routes.length > 0 ? routeOnTop(route) : wideLayout() && homeOnTop() && sideNav.routes().length === 0 && route === defaultDraft();
  };
  return <View testID="detail-pane" class="flex-1 bg-background" style={detailMotion?.style}>
    <PaneSizeProvider value={props.size}><PaneNeighborsProvider value={neighbors}><DetailPaneProvider value={true}>
      <Each of={renderedRoutes()}>{route => <View class="absolute inset-0" style={{ display: isVisible(route()) ? 'flex' : 'none' }} accessibilityElementsHidden={!isActive(route())}>{props.render(route())}</View>}</Each>
    </DetailPaneProvider></PaneNeighborsProvider></PaneSizeProvider>
  </View>;
}

/**
 * Right side pane (sidechat, subagents, context) in the wide layout. Opening it hides the left
 * session list so the main conversation and auxiliary panel share the window side-by-side.
 */
function SidePane(props: { size: () => Size; render: (route: Route) => JSX.Element }) {
  const neighbors = () => ({ hasLeftNeighbor: true, hasRightNeighbor: false });
  return <View testID="side-pane" class="bg-background" style={{ width: props.size().width }}>
    <PaneSizeProvider value={props.size}><PaneNeighborsProvider value={neighbors}><DetailPaneProvider value={true}><SidePaneProvider value={true}>
      <Each of={sideNav.routes()}>{route => <View class="absolute inset-0" style={{ display: sideNav.routes().at(-1) === route() ? 'flex' : 'none' }} accessibilityElementsHidden={!routeOnTop(route())}>{props.render(route())}</View>}</Each>
    </SidePaneProvider></DetailPaneProvider></PaneNeighborsProvider></PaneSizeProvider>
  </View>;
}

function Home(props: { guiApps?: GuiAppsController; renderDetail: (route: Route) => JSX.Element; renderSide: (route: Route) => JSX.Element }) {
  const tabBarHeight = signal(0);
  const assistantAvatarSeed = computed(() => {
    if (!app.botsEnabled()) return '';
    const first = firstAssistantNavigationContact(app.bots().map(bot => { const createdAt = record(bot.latestMessagePreview).createdAt; return { bot, enabled: bot.enabled === true, latestMessagePreview: typeof createdAt === 'number' ? { createdAt } : null }; }));
    return first ? text(first.bot.avatarSeed) || text(first.bot.id) : '';
  });
  const splash = () => { const s = homeSurface(); return s.phase === 'splash' ? s : undefined; };
  const hasSide = computed(() => sideNav.routes().length > 0);
  const sidebarWidth = () => currentWideSidebarWidth(shellSize().width);
  const sideWidth = () => currentWideSidePaneWidth(shellSize().width);
  const cols = computed(() => wideColumnsLayout(wideLayout(), { hasDetail: true, hasSide: hasSide(), sidebarHidden: leftSidebarHidden() }));
  const measuredShell = signal<Size | undefined>(undefined);
  const shellSize = () => measuredShell() ?? windowSize();
  const listPane = computed(() => leftPaneSize(wideLayout(), shellSize(), sidebarWidth()));
  const detailPane = computed(() => detailPaneFallbackSize(shellSize(), { ...cols(), leftWidth: sidebarWidth(), sideWidth: sideWidth() }));
  const sidePane = computed(() => sidePaneFallbackSize(shellSize(), sideWidth()));
  const measureShell = (next: Size) => {
    const previous = measuredShell();
    if (next.width > 0 && next.height > 0 && (next.width !== previous?.width || next.height !== previous?.height)) measuredShell.set(next);
  };
  let wideShellRef: ViewRef | undefined;
  const sidebarMotion = typeof createMotion === 'function' ? createMotion({ initial: { opacity: 1, translateX: 0 } }) : null;
  let lastWideShowLeft: boolean | undefined;
  let sidebarMotionSeq = 0;
  effect(() => {
    const wide = wideLayout();
    const showLeft = cols().showLeft;
    untracked(() => {
      if (!wide) {
        lastWideShowLeft = undefined;
        sidebarMotion?.stop();
        sidebarMotion?.opacity.set(1);
        sidebarMotion?.translateX.set(0);
        return;
      }
      const prev = lastWideShowLeft;
      lastWideShowLeft = showLeft;
      if (prev === undefined || prev === showLeft || reduceMotion()) return;
      if (typeof wideShellRef?.animateLayout === 'function') {
        wideShellRef.animateLayout({ type: 'spring', stiffness: 320, damping: 32, mass: 1 });
      }
      if (showLeft && sidebarMotion) {
        const seq = ++sidebarMotionSeq;
        sidebarMotion.stop();
        sidebarMotion.opacity.set(0.65);
        sidebarMotion.translateX.set(-14);
        void sidebarMotion.play(
          { keyframes: [{ opacity: 0.65, translateX: -14 }, { opacity: 1, translateX: 0 }] },
          { duration: WIDE_SIDEBAR_EXPAND_DURATION_MS, easing: WIDE_MOTION_EASING },
        ).catch(() => {}).finally(() => {
          if (seq === sidebarMotionSeq) {
            sidebarMotion.opacity.set(1);
            sidebarMotion.translateX.set(0);
          }
        });
      } else if (!showLeft && sidebarMotion) {
        sidebarMotionSeq++;
        sidebarMotion.stop();
        sidebarMotion.opacity.set(1);
        sidebarMotion.translateX.set(0);
      }
    });
  });
  cleanup(() => { sidebarMotionSeq++; sidebarMotion?.stop(); });
  const tabBar = () => <NativeTabBar testID="main-tabs" nativeGlass={androidGlass()} width={wideLayout() ? listPane().width : undefined} selectedIndex={app.tab()} onChange={index => app.tab.set(index)} onHeight={h => { if (h > 0 && h !== tabBarHeight()) { tabBarHeight.set(h); updateMobileTabBarHeight(h); } }}
    avatar={assistantAvatarSeed() ? { index: 1, seed: assistantAvatarSeed() } : undefined}
    trailing={<UsageDockBar active={homeOnTop() && cols().showLeft} selected={app.tab() === 4} onSelect={() => app.tab.set(4)} />}
    items={[{ title: t('mobile.tabs.projects'), icon: 'folder', glyph: 'folder' }, { title: t('mobile.tabs.assistant'), icon: 'sparkles', glyph: 'sparkling' }, { title: t('mobile.tabs.scheduled'), icon: 'calendar', glyph: 'calendar' }, { title: t('mobile.tabs.settings'), icon: 'gearshape', glyph: 'settings-3' }]} />;
  return <NavPage title="Yuri" headerBackTitle="" class="flex-1 bg-background" headerVisible={false}>
    <If when={homeSurface().phase === 'splash'}><StartupConnectionSplash surface={splash()} onCancel={() => { welcomeError.set(null); void disconnectConnection().catch(() => {}); }} /></If>
    <If when={homeSurface().phase === 'welcome'}><MobileConnectionWelcome {...welcomeSharedProps} visible={homeOnTop} /></If>
    <If when={homeSurface().phase === 'connected'}><>
      <HomeReveal>
        <View ref={node => { wideShellRef = node; }} class="flex-1 flex-row" onLayout={wideLayout() ? event => measureShell(event.bounds.size) : undefined}>
          <PaneSizeProvider value={listPane}>
            <View class="flex-col" style={wideLayout() ? { ...(sidebarMotion?.style ?? {}), width: listPane().width, display: cols().showLeft ? 'flex' : 'none' } : { flex: 1 }} accessibilityElementsHidden={wideLayout() && !cols().showLeft}>
              <If when={wideLayout()} else={<>
                <Each of={resolveMobileHomeShellKeys(app.connection(), swarmStatus(), { previousSwarmSelected: hadSwarmSelection() })} key={k => k}>{() => <ConnectedHomeTabs bottomInset={tabBarHeight()} guiApps={props.guiApps} visible={!wideLayout() || cols().showLeft} verifiedDeviceNames={swarmVerifiedDeviceNames} sourceDeviceContext={swarmSourceDeviceContext} />}</Each>
                {platform.os !== 'ios' ? tabBar() : null}
              </>}>
                <Each of={resolveMobileHomeShellKeys(app.connection(), swarmStatus(), { previousSwarmSelected: hadSwarmSelection() })} key={k => k}>{() => <WideSidebarSurface active={homeOnTop() && cols().showLeft} visible={cols().showLeft} guiApps={props.guiApps} verifiedDeviceNames={swarmVerifiedDeviceNames} sourceDeviceContext={swarmSourceDeviceContext} />}</Each>
              </If>
            </View>
          </PaneSizeProvider>
          <If when={wideLayout() && cols().showLeft}>
            <WideSplitHandle
              testID="wide-sidebar-resize-handle"
              side="left"
              width={sidebarWidth}
              bounds={() => wideSidebarBounds(shellSize().width)}
              onResize={setWideSidebarOverride}
              onReset={() => setWideSidebarOverride(null)}
            />
          </If>
          <If when={wideLayout()}><DetailPane size={detailPane} columns={cols} render={props.renderDetail} /></If>
          <If when={cols().showSide}><>
            <WideSplitHandle
              testID="wide-side-pane-resize-handle"
              side="right"
              width={sideWidth}
              bounds={() => wideSidePaneBounds(shellSize().width)}
              onResize={setWideSidePaneOverride}
              onReset={() => setWideSidePaneOverride(null)}
            />
            <SidePane size={sidePane} render={props.renderSide} />
          </></If>
        </View>
      </HomeReveal>
      {/* Let UIKit lay out the glass at its final position outside the animated clip; phones only (wide uses PC sidebar footer). */}
      <If when={platform.os === 'ios' && !wideLayout()}>{tabBar()}</If>
    </></If>
  </NavPage>;
}

function NativeRetentionRoot(props: { hostID: string; generation: number }) {
  const current = () => app.connection()?.id === props.hostID && epoch() === props.generation;
  const controller = createNativeRetentionOwner({ scope: props.hostID, current, active: () => current() && lifecycle() === 'active', autoRun: true, protectedIDs: () => protectedSessionIDs([...nav.routes(), ...detailNav.routes(), ...sideNav.routes()].map(displayedRoute)) });
  retentionController.set(controller);
  cleanup(() => { if (retentionController() === controller) retentionController.set(undefined); });
  return <></>;
}

/** Explicit production OFF seam preserved for `tests/history-production-uikit/build.mjs`. */
const footerExperiment = signal(false);

export function YuriNativeApp(props: { guiApps?: GuiAppsSource } = {}) {
  cleanup(observeAndroidGlassMotion(() => nav.routes().at(-1)));
  const appsScope = () => { const op = captureHostOperation(); return op.current() ? op.scope : null; };
  const onProjectsHome = () => homeSurface().phase === 'connected' && (wideLayout() || app.tab() === 0) && homeOnTop();
  const appsActive = () => onProjectsHome() && lifecycle() === 'active';
  const appsSource = props.guiApps ?? (platform.os === 'ios' || platform.os === 'android' ? createNativeGuiAppsSource(appsScope, appsActive) : undefined);
  const guiApps = appsSource && createGuiAppsController({ source: appsSource, scope: appsScope, active: appsActive, hostKey: () => { const c = app.connection(); return c && onProjectsHome() ? connectionKey(c) : null; } });

  // Fold/unfold re-homes conversations and side panels between the main stack and the wide panes; the call is idempotent.
  effect(() => { const wide = wideLayout(); untracked(() => { if (!wide) leftSidebarHidden.set(false); wideNavigation.migrate(); }); });

  cleanup(keymap.bind('mod+p', () => untracked(() => {
    if (lifecycle() !== 'active' || !isMobileHomeInteractive(app.connection(), swarmStatus(), { previousSwarmSelected: hadSwarmSelection() })) return;
    const top = topDisplayedRoute();
    if (top?.kind === 'project-search') nav.pop(); else nav.push({ kind: 'project-search', directory: routeDirectory(top, true) });
  })));
  cleanup(keymap.bind('mod+b', () => untracked(() => {
    if (lifecycle() !== 'active' || !isMobileHomeInteractive(app.connection(), swarmStatus(), { previousSwarmSelected: hadSwarmSelection() })) return;
    if (wideLayout()) {
      if (nav.routes().length <= 1) toggleWideSidebar();
      return;
    }
    const top = topDisplayedRoute();
    if (top?.kind === 'session-switcher') nav.pop(); else if (top?.kind === 'chat') nav.push({ kind: 'session-switcher', source: top.target });
  })));

  let feedbackPageGeneration = 0;
  effect(() => { wideNavigation.topRoute(); feedbackPageGeneration++; });
  cleanup(registerFeedbackPageOwner(() => { const page = wideNavigation.topRoute(), captured = feedbackPageGeneration; return () => wideNavigation.topRoute() === page && captured === feedbackPageGeneration; }));

  const initializeRoot = async () => {
    // Host appearance is authoritative; legacy unscoped Storage `appearance` must not override it.
    const [savedLanguage, scannerAvailable] = await Promise.all([Storage.getItem('language'), native<boolean>('camera.canScan').catch(() => false)]);
    language.set(savedLanguage || 'system'); canScanQr.set(scannerAvailable === true); await loadConnections();
  };
  void run(initializeRoot, { retry: initializeRoot, current: () => true });
  runtimeLifecycle();
  if (platform.os === 'ios' || platform.os === 'android') {
    const mobileSwarm = startMobileSwarmRuntime();
    let lastLifecycle = untracked(lifecycle);
    effect(() => {
      const next = lifecycle();
      if (next === lastLifecycle) return;
      lastLifecycle = next;
      untracked(() => {
        if (next === 'active') void mobileSwarm.handleForegroundResume();
        else mobileSwarm.handleBackgroundSuspend();
      });
    });
    cleanup(() => mobileSwarm.dispose());
  }
  // Pre-warm remote projects & summaries in parallel with local startup refresh so ProjectsHome
  // displays remote projects alongside local projects without waiting for mount or extra RTTs.
  effect(() => {
    const active = lifecycle() === 'active';
    const conn = app.connection();
    const scope = app.runtimeScope();
    if (!active || !conn || !scope || isMobileSwarmSelected(swarmStatus()) || hadSwarmSelection()) return;
    untracked(() => {
      const op = captureHostOperation();
      if (!op.current() || !op.scope) return;
      const scopeKey = remoteCatalogCacheScope(conn, false);
      if (!scopeKey) return;
      const capturedScope = op.scope;
      void prewarmRemoteProjectsCatalog({
        scopeKey,
        lease: capturedScope.lease,
        current: op.current,
        request: op.request,
        remoteRequest: (target, path, method, body) => bindRemoteRequest(capturedScope, target)(path, method, body),
        storage: Storage,
      });
    });
  });

  const notifications = createNativeNotificationRoot<Route>({
    scope: nativeNotificationScope, captureRequest: captureHostRequest, authorizationID: nativeNotificationAuthorization,
    catalogReady: current => awaitNotificationCatalogReady(nativeNotificationScope(), current),
    catalog: (_target, current) => {
      if (!current() || !app.notificationCatalog().complete) throw new Error('notification_catalog_incomplete');
      return [...app.bots().map(bot => ({ target: { kind: 'assistant' as const, id: text(bot.id) } })), ...app.tasks().map(item => ({ target: { kind: 'schedule' as const, id: text(record(item.task).id) }, projectID: text(item.projectId) }))];
    },
    sessions: () => app.sessions(),
    resolve: id => id.kind === 'session' ? [{ kind: 'chat', target: { ...id.session, kind: 'session' } }]
      : id.kind === 'assistant' ? app.bots().filter(b => text(b.id) === id.id).map<Route>(bot => ({ kind: 'chat', target: assistantChatTarget(bot) }))
      : app.tasks().filter(i => text(record(i.task).id) === id.id).map<Route>(item => ({ kind: 'task', item })),
    open: (route, current) => { if (!current()) return; if (route.kind === 'chat') showChat(route); else nav.push(route); },
  });
  effect(() => { if (lifecycle() === 'active' && app.notificationCatalog().complete) untracked(() => { void notifications.recover(); }); });

  const connectedActive = () => lifecycle() === 'active' && homeSurface().phase === 'connected';
  const requestNotificationOnboarding = createNotificationOnboarding({
    os: platform.os, call: native, storage: Storage,
    active: () => {
      const confirmed = nativeNotificationSettings.confirmed();
      return connectedActive() && !!confirmed && notificationPreferenceValue(confirmed.preferences, 'nativeNotificationsEnabled');
    },
  });
  cleanup(nativeNotificationSettings.onConfirmed(() => { void requestNotificationOnboarding(); }));
  effect(() => { if (connectedActive()) untracked(() => { void requestNotificationOnboarding(); }); });
  // Cold launch can settle before UIApplication.didBecomeActive; retry onboarding once OS reports active status.
  cleanup(host.on('notification.status', () => { void requestNotificationOnboarding(); }));

  const iosLiveActivity = installIosLiveActivity(target => {
    projectChangesSource.set(null);
    appDirectResource.set(null);
    if (target.kind === 'session') openChat({ ...target.session, kind: 'session' });
    else if (target.kind === 'assistant') { const bot = app.bots().find(i => i.id === target.id); if (bot) openChat(assistantChatTarget(bot)); }
    else { const item = app.tasks().find(i => record(i.task).id === target.id); if (item) nav.push({ kind: 'task', item }); }
  });
  const diagnostics = createNativeAboutDiagnosticsRoot();
  observeRuntime(() => { void run(refresh, { retry: refresh, current: () => true }); }, (event, scope) => {
    if (event.key === 'global' && (event.type === 'yuri:speech-settings-changed' || (event.type === 'yuri:host-event' && record(event.body.payload).type === 'yuri:speech-settings-changed'))) invalidateNativeVoiceSettings();
    notifications.onEvent(event, scope); onQuestionDelegateEvent(event); onPermissionAutoAcceptEvent(event); iosLiveActivity.onEvent(event); diagnostics.onEvent(event, scope);
  });
  cleanup(host.on('voiceSettings.changed', () => { invalidateNativeVoiceSettings(); }));

  effect(() => { if (app.authExpired()) untracked(() => { nav.popToRoot(); if (detailNav.routes().length) detailNav.setRoutes([]); if (sideNav.routes().length) sideNav.setRoutes([]); leftSidebarHidden.set(false); }); });
  // The conversation highlighted in the list follows the detail pane, even while a full page covers it.
  effect(() => { const key = wideLayout() ? selectedSessionKey(displayedRoute(detailNav.routes().at(-1))) : null; untracked(() => sessionSelection.select(key)); });
  let attentionScope: string | undefined;
  effect(() => {
    app.runtimeScope();
    const scope = JSON.stringify([epoch(), app.connection()?.id]), route = topDisplayedRoute();
    if (attentionScope && attentionScope !== scope) projectsAttention.setViewedSession(attentionScope, null);
    attentionScope = scope;
    projectsAttention.setViewedSession(scope, lifecycle() === 'active' ? viewedLocalSessionID(route) : null);
  });
  cleanup(() => { if (attentionScope) projectsAttention.setViewedSession(attentionScope, null); });

  const pendingLink = signal<NavigationLink | null>(null);
  const pendingLogin = signal<TandemLogin | null>(null);
  let linkRevision = 0;
  cleanup(() => { linkRevision++; });
  const handleIncomingDeepLink = (raw: string, channel: 'connection' | 'navigation') => {
    const intent = parseNativeDeepLink(raw);
    if (intent?.type === 'login') {
      pendingLogin.set(intent.login);
      return;
    }
    if (channel === 'connection' || isLoginUrlAttempt(raw)) {
      const message = t('settings.swarm.login.invalid');
      welcomeError.set(message);
      loginNotice.set({ kind: 'error', title: message });
      return;
    }
    if (intent) {
      linkRevision++;
      pendingLink.set(intent);
    }
  };
  cleanup(host.on('connection.link', value => {
    const raw = text(record(value).url);
    if (raw) handleIncomingDeepLink(raw, 'connection');
  }));
  cleanup(host.on('navigation.link', value => {
    const raw = text(record(value).url);
    if (raw) handleIncomingDeepLink(raw, 'navigation');
  }));
  void native('deepLink.ready').catch(() => {});
  const mobileSwarmBootReady = () => (platform.os !== 'ios' && platform.os !== 'android') || swarmStatusReady();
  effect(() => {
    const login = pendingLogin();
    if (!login || !appFlag('connectionsReady', true) || !mobileSwarmBootReady() || lifecycle() !== 'active') return;
    untracked(() => {
      pendingLogin.set(null);
      void handleTandemLogin(login, { source: 'deeplink' });
    });
  });
  let wasSwarmSelected = untracked(() => isMobileSwarmSelected(swarmStatus()));
  effect(() => {
    const selected = isMobileSwarmSelected(swarmStatus());
    const prev = wasSwarmSelected;
    wasSwarmSelected = selected;
    if (!prev && selected && !hasPendingSwarmRecoveryKey()) {
      untracked(() => {
        welcomeController.pairingLink.set('');
        welcomeController.panel.set(null);
        if (nav.routes().at(-1)?.kind === 'connect') {
          app.tab.set(0);
          nav.popToRoot();
        }
      });
    }
  });
  effect(() => {
    const link = pendingLink();
    if (!link || !connectedActive()) return;
    const operation = captureHostOperation();
    if (!operation.current()) return;
    untracked(() => {
      pendingLink.set(null);
      const revision = linkRevision;
      const current = () => revision === linkRevision && operation.current();
      const top = topDisplayedRoute();
      const target = top?.kind === 'chat' ? top.target : undefined;
      const projects = app.projects();
      const directory = target?.directory || routeDirectory(top) || (projects.find(p => p.id === app.activeProjectId()) ?? projects[0])?.path;
      const openSettings = (section?: string, target?: string) => {
        const page = deepLinkSettingsPage(section);
        if (page) nav.push({ kind: 'settings', route: { page, target } });
        else if (wideLayout()) nav.push({ kind: 'settings-home' });
        else { app.tab.set(3); nav.popToRoot(); }
      };
      switch (link.type) {
        case 'session':
        case 'assistant':
          void resolveDeepLinkTarget(link, { current, request: operation.request }, app.sessions(), app.bots(), {
            session: session => openChat({ ...session, kind: 'session' }),
            assistant: bot => { app.tab.set(1); openChat(assistantChatTarget(bot)); },
          }).catch(() => {});
          break;
        case 'new-session':
        case 'open-project': {
          const project = (link.type === 'new-session' && link.projectId ? projects.find(p => p.id === link.projectId) : undefined)
            ?? projects.find(p => link.directory && (p.path === link.directory || p.paths?.includes(link.directory)));
          showNewSession({ kind: 'new-session', project, directory: link.directory, initialPrompt: link.type === 'new-session' ? link.prompt : undefined });
          break;
        }
        case 'sessions':
        case 'status': app.tab.set(0); nav.popToRoot(); break;
        case 'settings': openSettings(link.section); break;
        case 'changes':
          if (directory) projectChangesSource.set({ kind: 'workspace', directory, path: link.path, staged: link.staged, remote: target?.remote });
          break;
        case 'view':
          if (link.target === 'update') openSettings('about', 'about.check-updates');
          else if (link.target !== 'files') openSettings(link.target);
          else if (directory) nav.push({ kind: 'files', directory, path: directory, remote: target?.remote });
          break;
      }
    });
  });
  const recoveryTimer = createTimeout();
  effect(() => {
    const needsConnecting = Boolean(appFlag('connectionsReady', true) && app.connection() && !app.online() && !appFlag('everConnectedForHost', false) && !appFlag('authExpired', false) && !isMobileSwarmSelected(swarmStatus()) && !hadSwarmSelection());
    untracked(() => { if (needsConnecting) recoveryTimer.schedule(() => recoveryElapsed.set(true), RECOVERY_DELAY_MS); else { recoveryTimer.clear(); recoveryElapsed.set(false); } });
  });
  effect(() => { if (homeSurface().phase === 'connected') untracked(() => { welcomeController.resetAll(); pendingPasswordTarget.set(null); }); });

  const appResourceNotice = signal<ToastMessage | null>(null);
  cleanup(() => { projectChangesSource.set(null); appDirectResource.set(null); });
  effect(() => { epoch(); lifecycle(); projectChangesSource.set(null); });
  let previous: string | undefined;
  // Conversations and side panels in the wide panes belong to the previous Host as much as pages on the main stack do.
  effect(() => { const selected = app.connection()?.id; if (previous && selected !== previous) untracked(() => { resourceConnectionClear.clear(); if (detailNav.routes().length) detailNav.setRoutes([]); if (sideNav.routes().length) sideNav.setRoutes([]); leftSidebarHidden.set(false); }); previous = selected; });

  /** Phones replace the project-directory page in place; wide windows open the draft in the detail pane. */
  const replaceWithNewSession = (route: Extract<Route, { kind: 'new-session' }>) => { if (wideLayout()) showNewSession(route); else nav.replace(route); };
  const detailRouteActive = (route: Route) => detailNav.routes().length > 0 ? routeOnTop(route) : wideLayout() && homeOnTop() && sideNav.routes().length === 0;
  const detailEdgeToEdge = () => platform.os === 'ios' || androidGlass();
  const renderDetail = (route: Route): JSX.Element => route.kind === 'chat'
    ? <Chat route={route} target={route.target} messageID={route.messageID} handoff={route.handoff} page={DetailPanePage} footerExperiment={footerExperiment} />
    : route.kind === 'new-session' ? <DraftConversationPage route={route} active={detailRouteActive(route)} detail />
    : route.kind === 'assistant-home' ? <View class="flex-1" style={{ paddingTop: detailEdgeToEdge() ? 0 : safeArea().top, paddingRight: safeArea().right }}><AssistantHome standalone wallpaper={false} topInset={detailEdgeToEdge() ? safeArea().top : 0} bottomInset={safeArea().bottom} active={routeOnTop(route)} onOpenChat={openChat} onCreate={() => openBotEditor()} onEdit={bot => nav.push({ kind: 'assistant-details', bot })} onOpenSettings={() => nav.push({ kind: 'settings', route: { page: 'assistants' } })} /></View>
    : route.kind === 'scheduled-home' ? <View class="flex-1" style={{ paddingTop: detailEdgeToEdge() ? 0 : safeArea().top, paddingRight: safeArea().right }}><ScheduledHome topInset={detailEdgeToEdge() ? safeArea().top : 0} bottomInset={safeArea().bottom} active={routeOnTop(route)} onOpenAssistant={openChat} onCreate={() => openTaskEditor()} onEdit={item => openTaskEditor(item)} onOpenTask={item => nav.push({ kind: 'task', item })} onOpenRun={runs => nav.push({ kind: 'task-run', runs })} onOpenSession={openChat} /></View>
    : route.kind === 'usage-insights' ? <View class="flex-1" style={{ paddingRight: safeArea().right }}><UsageInsightsPage {...settingsCallbacks} page="usage-insights" showTitle topInset={safeArea().top} bottomInset={safeArea().bottom} active={routeOnTop(route)} /></View>
    : null;
  const renderSide = (route: Route): JSX.Element => route.kind === 'chat'
    ? <Chat route={route} target={route.target} messageID={route.messageID} handoff={route.handoff} page={DetailPanePage} footerExperiment={footerExperiment} />
    : route.kind === 'btw' ? <BtwRoutePage route={route} active={routeOnTop(route)} />
    : route.kind === 'context-usage' ? <ContextUsageRoute chat={route.chat} target={route.source.target} scope={route.chat.messageScope} current={route.current} active={routeOnTop(route)} appearance={nativeAppearance.current()} onCloseEmbedded={() => wideNavigation.closeSide()} />
    : null;

  const routes: RouteRenderers<Route, RouteContext, JSX.Element> = {
    root: () => <Home guiApps={guiApps} renderDetail={renderDetail} renderSide={renderSide} />,
    connect: route => route.edit ? <ReauthorizeConnection edit={route.edit} /> : <AddConnectionPage route={route} />,
    'connection-editor': route => <ConnectionEditorPage route={route} />,
    project: (route, ctx) => <ProjectDetail project={route.project} initialCreateWorktree={route.createWorktree} {...projectsNavigation} active={ctx.active} />,
    'project-directory': () => <ProjectDirectoryPage onAdded={(project, options) => { if (options.openDraft) replaceWithNewSession({ kind: 'new-session', project }); }} onRemoteAdded={(remote, options) => { if (options.openDraft) replaceWithNewSession({ kind: 'new-session', remote }); }} />,
    'new-session': (route, ctx) => <DraftConversationPage route={route} active={ctx.active} />,
    'remote-desktop': (_route, ctx) => <RemoteDesktopRoute scopeKey={`${epoch()}:${app.connection()?.id ?? ''}`} active={ctx.active} onClose={() => nav.pop()} />,
    'project-search': route => <ProjectsSearchPage commands={projectSearchCommands({ directory: route.directory, onOpenSetupTour: openSetupTour })} projects={app.projects()} focusDirectory={route.directory} remoteProjects active={nav.routes().at(-1) === route} onBack={() => nav.pop()} onOpenProject={project => { nav.pop(); pushNewSession({ kind: 'new-session', project, directory: project.path }); }} onOpenRemoteProject={remote => { nav.pop(); pushNewSession({ kind: 'new-session', remote }); }} onOpenChat={openChatFromSearch} onOpenFile={(directory, path) => { void run(async () => { nav.pop(); openAppResourceFile(path, directory); }); }} />,
    'session-switcher': (route, ctx) => <NativeSessionSwitcherPage currentTarget={route.source} verifiedDeviceNames={swarmVerifiedDeviceNames} sourceDeviceContext={swarmSourceDeviceContext} active={ctx.active} onClose={() => nav.pop()} onOpenChat={openChat} onNewSession={(project, directory, remote) => showNewSession({ kind: 'new-session', project, directory, remote })} />,
    chat: route => <Chat route={route} target={route.target} messageID={route.messageID} handoff={route.handoff} footerExperiment={footerExperiment} />,
    btw: (route, ctx) => <BtwRoutePage route={route} active={ctx.active} />,
    'context-usage': (route, ctx) => <ContextUsageRoute chat={route.chat} target={route.source.target} scope={route.chat.messageScope} current={route.current} active={ctx.active} appearance={nativeAppearance.current()} />,
    'assistant-home': (_route, ctx) => <NavPage title={t('assistants.title')} headerBackTitle="" overlayContent class="flex-1 bg-background"><AssistantHome standalone wallpaper={false} active={ctx.active} onOpenChat={openChat} onCreate={() => openBotEditor()} onEdit={bot => nav.push({ kind: 'assistant-details', bot })} onOpenSettings={() => nav.push({ kind: 'settings', route: { page: 'assistants' } })} /></NavPage>,
    'scheduled-home': (_route, ctx) => <NavPage title={t('sessions.scheduledTasks.dialog.title')} headerBackTitle="" overlayContent class="flex-1 bg-background"><ScheduledHome active={ctx.active} onOpenAssistant={openChat} onCreate={() => openTaskEditor()} onEdit={item => openTaskEditor(item)} onOpenTask={item => nav.push({ kind: 'task', item })} onOpenRun={runs => nav.push({ kind: 'task-run', runs })} onOpenSession={openChat} /></NavPage>,
    'usage-insights': (_route, ctx) => <NavPage title={t('usageInsights.entry.tooltip')} headerBackTitle="" overlayContent class="flex-1 bg-background"><UsageInsightsPage {...settingsCallbacks} page="usage-insights" showTitle={false} active={ctx.active} /></NavPage>,
    task: (route, ctx) => <ScheduledTaskDetail item={route.item} active={ctx.active} onDeleted={() => nav.pop()} onEdit={item => nav.push({ kind: 'task-editor', item })} onOpenRun={runs => nav.push({ kind: 'task-run', runs })} onOpenSession={openChat} />,
    'task-run': (route, ctx) => <ScheduledRunPage runs={route.runs} active={ctx.active} onOpenSession={openChat} />,
    settings: (route, ctx) => {
      if (wideLayout() && !route.tourOwner) {
        if (route.route.page === 'projects' && route.route.entity) {
          return <WideProjectSettingsPage route={route.route} active={ctx.active} onClose={() => nav.pop()} />;
        }
        return (
          <WideSettingsPage
            initialRoute={route.route}
            active={ctx.active}
            onClose={() => nav.pop()}
            onConnect={() => nav.push({ kind: 'connect' })}
            onEditAssistant={bot => nav.push({ kind: 'assistant-details', bot })}
          />
        );
      }
      return route.route.page === 'assistants'
        ? <AssistantSettings active={ctx.active} onCreate={() => openBotEditor()} onEdit={bot => nav.push({ kind: 'assistant-details', bot })} />
        : <SettingsOperationPage route={route} />;
    },
    'settings-home': (route, ctx) => (
      <NavPage
        title={t('settings.view.home.title')}
        headerVisible={!wideLayout()}
        headerBackTitle=""
        overlayContent
        class="flex-1"
        style={settingsCanvasStyle()}
        fadeColor={settingsPalette().canvas}
      >
        <If
          when={wideLayout()}
          else={<SettingsHome {...settingsCallbacks} showTitle={false} active={ctx.active} />}
        >
          <WideSettingsView
            initialRoute={{ page: 'general', directory: route.directory }}
            active={ctx.active}
            onClose={() => nav.pop()}
            onConnect={() => nav.push({ kind: 'connect' })}
            onEditAssistant={bot => nav.push({ kind: 'assistant-details', bot })}
          />
        </If>
      </NavPage>
    ),
    'settings-quota': route => <SettingsQuotaOperationPage route={route} />,
    'setup-tour': route => <SetupTourRoutePage route={route} />,
    'setup-tour-detail': route => <SetupTourDetailRoutePage route={route} />,
    'assistant-details': (route, ctx) => <AssistantDetails bot={route.bot} active={ctx.active} onDone={() => nav.pop()} onOpenTask={item => nav.push({ kind: 'task', item })} historyActions={{ clearLabel: t('assistants.contact.clearHistory'), confirmDescription: t('assistants.contact.clearHistoryConfirm'), clearedLabel: t('assistants.contact.historyCleared') }} />,
    'bot-editor': route => <BotEditor bot={route.bot} defaultContext={route.defaultContext} onDone={() => { if (route.bot && !app.bots().some(bot => bot.id === route.bot?.id)) nav.popToRoot(); else nav.pop(); }} />,
    'task-editor': (route, ctx) => <TaskEditor item={route.item} creationContext={route.creationContext} active={ctx.active} onOpenSession={openChat} syncPendingDescription={t('sessions.scheduledTasks.editor.toast.schedulerSyncPending')} onDone={() => { if (route.item && !app.tasks().some(item => item.projectId === route.item?.projectId && record(item.task).id === record(route.item?.task).id)) nav.pop(2); else nav.pop(); }} />,
    models: route => <ChatModels target={route.target} onDone={() => nav.pop()} onOpenProviders={route.target.remote ? undefined : () => { nav.pop(); nav.push({ kind: 'settings', route: { page: 'providers', directory: route.target.directory } }); }} />,
    'contact-attachment-preview': (route, ctx) => <NavPage title={route.file.name} headerBackTitle="" class="flex-1 bg-background"><View class="flex-1 p-4"><ContactAttachmentPreview file={route.file} expectedHost={route.expectedHost} active={ctx.active} onClose={ctx.close} /></View></NavPage>,
    files: (route, ctx) => route.registering ? <Files directory={route.directory} path={route.path} registering={route.registering} /> : <ResourceFilesPage title={t('mobile.menu.files')} directory={route.directory} workspaceDirectories={route.workspaceDirectories} path={route.path} sessionId={route.sessionId} remote={route.remote} active={ctx.active} connectionExit={owner => resourceConnectionClear.register(route, owner)} onClose={ctx.close} />,
    'resource-preview': (route, ctx) => <ResourcePreviewPage title={nameOf(route.path)} directory={route.directory} path={route.path} sessionId={route.sessionId} targetLine={route.targetLine} remote={route.remote} expectedHost={route.expectedHost} active={ctx.active} connectionExit={owner => resourceConnectionClear.register(route, owner)} onClose={ctx.close} onOpen={path => { void run(async () => { if (route.expectedHost !== undefined) { const absolute = resourcePath(path.startsWith('/') ? path : route.directory + '/' + path); if (!resourceWithin(absolute, route.directory)) throw new Error(t('mobile.files.error.readUnavailable')); nav.push({ ...route, path: absolute, targetLine: undefined }); } else openAppResourceFile(path, route.directory); }); }} />,
    preview: route => <NavPage title={route.title} overlayContent class="flex-1 bg-background"><Scroll class="flex-1" contentClass="p-5" contentStyle={androidNavigationHeaderTopInset() > 0 ? { paddingTop: 20 + androidNavigationHeaderTopInset() } : undefined}><TextView markdown={route.content} styles={nativeCodeTextViewStyles()} selectable class="text-foreground" /></Scroll></NavPage>,
  };

  return <View class="flex-1 bg-background">
    <Each of={app.connection() ? [app.connection()!] : []} key={connectionKey}>{() => <NativeSetupTourOwners />}</Each>
    <Each of={app.connection() ? [{ hostID: app.connection()!.id, generation: epoch() }] : []} key={s => JSON.stringify([s.hostID, s.generation])}>{s => <NativeRetentionRoot hostID={s().hostID} generation={s().generation} />}</Each>
    <NativeAppearanceSync /><NativeDeviceChatPreferences />
    <If when={!!guiApps}><GuiAppsSheet apps={guiApps!} /></If>
    <If when={platform.os === 'android'}><AndroidGuiPreviewSheet /></If>
    <NavStack state={nav} class="flex-1">{createRouteRenderer(nav, routes)}</NavStack>
    <NativeMobileTtsMediaPlayer />
    <If when={!!scanConnecting()}><Overlay testID="scan-connecting-overlay" margin={0} onCancel={() => {}} style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}><StartupConnectionSplash connecting surface={{ phase: 'splash', connectingLabel: scanConnecting()!.label, recovery: 'none' }} /></Overlay></If>
    <NativeClientUpdateNotice active={() => lifecycle() === 'active'} ready={() => homeSurface().phase !== 'splash'} />
    <Each of={projectChangesSource() ? [projectChangesSource()!] : []} key={s => JSON.stringify([s.remote, s.directory, s.path, s.staged])}>{v => { const source = v(); return <NativeChangesSheet source={source} open active={lifecycle() === 'active'} diffLayoutPreference={nativeAppearance.current()?.diffLayoutPreference ?? null} onClose={() => projectChangesSource.set(null)} onOpenPreview={(path, line, directory) => { projectChangesSource.set(null); void run(async () => openAppResourceFile(path, directory ?? source.directory, line, source.remote)); }} />; }}</Each>
    <NativeToast testID="app-direct-resource-toast" active={lifecycle() === 'active'} message={appResourceNotice()} />
    <NativeToast testID="app-login-toast" active={lifecycle() === 'active'} message={loginNotice()} />
    <NativeConfirmDialogHost />
    <NativeActionSheetHost />
    <Each of={appDirectResource() ? [appDirectResource()!] : []} key={i => i}>{p => { const file = p(); return <SessionResourceSheet directory={file.directory} path={file.path} remote={file.remote} expectedHost={file.expectedHost} active={lifecycle() === 'active'} connectionExit={file.route ? owner => resourceConnectionClear.register(file.route!, owner) : undefined} onClose={() => { if (appDirectResource() === file) appDirectResource.set(null); }} onError={title => appResourceNotice.set({ kind: 'error', title })} />; }}</Each>
  </View>;
}

function RemoteDesktopRoute(props: { scopeKey: string; active: boolean; onClose: () => void }) {
  const orientation = signal<RemoteDesktopOrientation | undefined>(undefined), supported = () => { const v = orientation(); return v ? [v] : undefined; };
  return <NavPage title="" headerVisible={false} statusBar={{ hidden: true, foreground: 'light' }} ios={{ supportedOrientations: supported() }} android={{ supportedOrientations: supported() }} class="flex-1" style={{ backgroundColor: '#000000' }}><NativeRemoteDesktopPage scopeKey={props.scopeKey} active={props.active} onOrientationChange={v => orientation.set(v)} onClose={props.onClose} /></NavPage>;
}

function DraftConversationPage(props: { route: Extract<Route, { kind: 'new-session' }>; active: boolean; /** Renders in the two-pane detail column, which has no system navigation bar. */ detail?: boolean }) {
  const route = props.route, established = draftChatRoute(route), chrome = signal<Parameters<typeof NavPage>[0] | undefined>(undefined);
  const Shell = (props.detail ? DetailPanePage : NavPage) as typeof NavPage;
  // Keep the native page registered while its draft and chat bodies exchange ownership.
  function PageContent(page: Parameters<typeof NavPage>[0]) { queueMicrotask(() => chrome.set(page)); return <View class="flex-1">{page.children}</View>; }
  return <Shell testID="draft-conversation-page" class="flex-1 bg-background" headerBackTitle="" title={chrome()?.title} overlayContent={chrome()?.overlayContent} hidesBottomBarWhenPushed={chrome()?.hidesBottomBarWhenPushed} headerTransparent headerShadowVisible={chrome()?.headerShadowVisible ?? false} headerClass={chrome()?.headerClass ?? 'text-foreground tint-foreground'} headerVisible={chrome()?.headerVisible} headerBackVisible={chrome()?.headerBackVisible} headerRight={chrome()?.headerRight} header={chrome()?.header} popOnBack={chrome()?.popOnBack} popOnSwipe={chrome()?.popOnSwipe} onBackPress={() => chrome()?.onBackPress?.()} onDismiss={() => chrome()?.onDismiss?.()}>
    <If when={!established() && platform.os === 'ios' && !props.detail}><NativeChatHeaderEdge fade accessible={false} accessibilityElementsHidden style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }} /></If>
    <View class="flex-1"><If when={established()} else={<NativeNewSessionPage page={PageContent} headerLeading={props.detail ? <ChatHeaderSidebarToggle open={!leftSidebarHidden() && sideNav.routes().length === 0} onPress={toggleWideSidebar} /> : undefined} project={route.project} directory={route.directory} initialPrompt={route.initialPrompt} remote={route.remote} deviceChatPreferences={deviceChatPreferences} active={props.active} onSelection={route.remote ? undefined : (directory, selection, agent) => botCreationContext.update(directory, selection, agent)} onOpenProviders={route.remote ? undefined : directory => nav.push({ kind: 'settings', route: { page: 'providers', directory } })} onOpenChat={(target, handoff, firstSend) => batch(() => { established.set({ kind: 'chat', target, handoff, firstSend }); if (props.detail && !detailNav.routes().includes(route)) detailNav.setRoutes([route]); })} />}>
      {session => { const chat = untracked(session); return <Chat page={PageContent} pageRoute={route} route={chat} target={chat.target} handoff={chat.handoff} footerExperiment={footerExperiment} />; }}
    </If></View>
  </Shell>;
}
