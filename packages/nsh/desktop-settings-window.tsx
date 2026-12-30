import { cleanup, computed, effect, platform, Scroll, Text, untracked, View } from 'nsh';
import { Button, Input, ResizablePanel, ResizablePanelGroup } from 'nsh/base';
import { retentionController } from './app-navigation';
import { AssistantAvatarDirtyProvider } from './assistants-avatar';
import { AssistantAvatar } from './assistants-avatar-live';
import { AssistantDetails } from './assistants-details';
import { showNativeConfirm } from './confirm-dialog';
import { NativeConnectionEditor } from './connection-editor';
import { BotEditor } from './features';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive, createScopeLane, createStore } from './kit';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { text, type Row } from './model';
import { NativeActionMenuButton, type NativeActionMenuItem } from './native-action-menu';
import { DesktopNavPageProvider } from './navigation-page';
import { native } from './runtime';
import { SETTINGS_ENTRIES, SettingsPage, type SettingsPageID, type SettingsRoute } from './settings';
import type { SettingsCollectionNavigation } from './settings-collections';
import { SettingsCompactPaneProvider, SettingsSelect } from './settings-controls';
import { SettingsQuotaCredentialsPage } from './settings-quota-credentials';
import type { QuotaCredentialProvider } from './settings-quota-credentials-core';
import { prepareCollectionSearchTarget, searchSettingsFields, type SettingsSearchItem } from './settings-search-core';
import { app, loadConnections, refresh, run } from './state';
import { DesktopSshPanel } from './desktop-ssh-panel';
import { DesktopConfigSyncDialog } from './desktop-config-sync';
import type { ConfigSyncTarget } from './desktop-config-sync-core';
import {
  fetchFleetSnapshot,
  fleetIndexByHostId,
  fleetNodeForConnection,
  type FleetHostNode,
  type FleetSnapshot,
} from './desktop-host-profile-core';
import {
  DesktopHostProfileChips,
  DesktopHostProfileModal,
  type DesktopHostProfileTarget,
} from './desktop-host-profile-modal';
import { DesktopRemoteDesktopSection } from './desktop-remote-desktop-section';
import { openDesktopRemoteDesktopWindow } from './desktop-remote-desktop-window';
import {
  DesktopAddDeviceDialog,
  DesktopConnectedDevicesSection,
  DesktopRenameDeviceDialog,
  type DesktopRenameDeviceTarget,
} from './desktop-device-pairing';
import { DesktopRemoteRoleDiagram } from './desktop-remote-topology';
import { desktopInstanceChoices, openNewDesktopWindow, switchDesktopWindowConnection, syncHostPoolFromNative } from './desktop-window-manager';
import { useHostRuntime } from './desktop-host-pool';
import { extractSshErrorCode, formatSshErrorMessage, resolveSshHostId } from './desktop-ssh-core';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_CLOSE_ACTIVE_STYLE,
  DESKTOP_SPLIT_HANDLE_CLASS,
  DESKTOP_SPLIT_THUMB_CLASS,
  DesktopModalOverlay,
  desktopCloseButtonHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import { useDesktopWindowActions } from './desktop-state';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopHeaderBarStyle,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
  desktopPalette,
} from './desktop-theme';
import {
  DesktopShortcutKbd,
  desktopShortcutsForWindow,
} from './desktop-shortcuts';
import {
  DESKTOP_UNASSIGNED_SHORTCUT,
  applyDesktopShortcutBinding,
  desktopShortcutCombosConflict,
  desktopShortcutOverrides,
  desktopShortcutSettingsWritable,
  findDesktopShortcutConflicts,
  formatDesktopShortcutDisplay,
  getCustomizableDesktopShortcutActions,
  getEffectiveDesktopShortcutCombos,
  guiPluginShortcutToDesktopAction,
  isDesktopReservedShortcutCombo,
  isDesktopShortcutCustomized,
  normalizeDesktopCombo,
  nshKeyEventToShortcutCombo,
  resetAllDesktopShortcutBindings,
  resetDesktopShortcutBinding,
  type DesktopShortcutAction,
  type DesktopShortcutCombo,
} from './desktop-shortcut-registry';

type DesktopSettingsGroupID = 'general' | 'ai' | 'engine';
type DesktopSettingsNavID = SettingsPageID | 'shortcuts';
type DesktopSettingsNavEntry = {
  page: DesktopSettingsNavID;
  title: I18nKey;
  group: DesktopSettingsGroupID;
  icon: Parameters<typeof Icon>[0]['name'];
};

const GROUP_ORDER: ReadonlyArray<readonly [DesktopSettingsGroupID, I18nKey]> = [
  ['general', 'settings.nsh.group.general'],
  ['ai', 'settings.nsh.group.ai'],
  ['engine', 'settings.nsh.group.engine'],
];

const DESKTOP_SETTINGS_ENTRIES: readonly DesktopSettingsNavEntry[] = (() => {
  const result: DesktopSettingsNavEntry[] = [];
  for (const entry of SETTINGS_ENTRIES) {
    result.push({
      page: entry.page,
      title: entry.page === 'instances' ? 'settings.page.remoteInstances.title' : entry.title,
      group: entry.group,
      icon: entry.icon,
    });
    if (entry.page === 'general') {
      result.push({
        page: 'shortcuts',
        title: 'settings.page.shortcuts.title',
        group: 'general',
        icon: 'command',
      });
    }
  }
  return result;
})();

const DESKTOP_PAGE_TITLE = (page: SettingsSearchItem['page'] | DesktopSettingsNavID) => {
  const entry = DESKTOP_SETTINGS_ENTRIES.find(e => e.page === page);
  return entry ? t(entry.title) : page;
};

const MASTER_DETAIL_PAGES = new Set<SettingsPageID>([
  'plugins',
  'usage',
  'providers',
  'agents',
  // Retained for secondary triggers / MCP entity editing:
  'mcp',
  'magic-prompts',
]);

const PROJECT_SCOPE_PAGES = new Set<SettingsPageID>(['agents', 'providers', 'mcp']);

const MASTER_DETAIL_EMPTY_HINTS: Partial<Record<SettingsPageID, { title: I18nKey; description?: I18nKey }>> = {
  mcp: { title: 'settings.mcp.page.empty.selectServer', description: 'settings.mcp.page.empty.addNewOne' },
  agents: { title: 'settings.agents.page.empty.title', description: 'settings.agents.page.empty.description' },
  commands: { title: 'settings.commands.page.empty.title', description: 'settings.commands.page.empty.description' },
  'skills.installed': { title: 'settings.skills.page.empty.title', description: 'settings.skills.page.empty.description' },
  plugins: { title: 'settings.plugins.page.empty.select', description: 'settings.plugins.page.empty.add' },
  providers: { title: 'settings.providers.page.empty.selectProviderFromSidebar', description: 'settings.providers.page.empty.reviewDetailsAndConfigureAuth' },
  projects: { title: 'mobile.header.noProject' },
  usage: { title: 'settings.usage.page.empty.selectProvider' },
  'magic-prompts': { title: 'settings.magicPrompts.sidebar.description' },
};

type QuotaCredentialsTarget = {
  provider: QuotaCredentialProvider;
  providerName: string;
  directory?: string;
};

const desktopSettingsConnectionKey = () => {
  const conn = app.connection();
  return conn ? `${conn.id}:${conn.url}:${conn.authorizationID ?? ''}` : '';
};

export function DesktopSettingsWindow() {
  const { desktopState } = useDesktopWindowActions();
  const [shell, setShell] = createStore({
    navWidth: 216,
    renamingDevice: null as DesktopRenameDeviceTarget | null,
    syncTarget: null as ConfigSyncTarget | null,
    devicesRefreshNonce: 0,
    fleetRefreshNonce: 0,
    profileTarget: null as DesktopHostProfileTarget | null,
  });

  let suppressSettingsClose = false;
  const dismissSubModal = (fn: () => void) => {
    suppressSettingsClose = true;
    fn();
    queueMicrotask(() => {
      suppressSettingsClose = false;
    });
  };

  effect(() => {
    if (!desktopState.settingsOpen()) {
      untracked(() => {
        if (shell.renamingDevice() !== null) setShell('renamingDevice', null);
        if (shell.syncTarget() !== null) setShell('syncTarget', null);
        if (shell.profileTarget() !== null) setShell('profileTarget', null);
        if (desktopState.addDeviceDialogOpen()) desktopState.addDeviceDialogOpen.set(false);
      });
    }
  });

  const bumpDevicesRefresh = () => setShell('devicesRefreshNonce', shell.devicesRefreshNonce() + 1);

  return (
    <>
      <DesktopModalOverlay
        testID="desktop-settings-window"
        open={() => desktopState.settingsOpen()}
        onClose={() => {
          if (
            suppressSettingsClose ||
            desktopState.addDeviceDialogOpen() ||
            shell.renamingDevice() !== null ||
            shell.syncTarget() !== null ||
            shell.profileTarget() !== null
          ) {
            return;
          }
          desktopState.settingsOpen.set(false);
        }}
        zIndex={80}
        padding={28}
      >
        {() => (
          <Each of={[desktopSettingsConnectionKey()]} key={k => k}>
            {() => (
              <DesktopSettingsWindowBody
                navWidth={shell.navWidth}
                setNavWidth={next => setShell('navWidth', next)}
                devicesRefreshNonce={shell.devicesRefreshNonce}
                onAddDevice={() => desktopState.addDeviceDialogOpen.set(true)}
                onRenameDevice={target => setShell('renamingDevice', target)}
                onSyncConfig={target => setShell('syncTarget', target)}
                fleetRefreshNonce={shell.fleetRefreshNonce}
                onConfigureAgentProfile={target => setShell('profileTarget', target)}
              />
            )}
          </Each>
        )}
      </DesktopModalOverlay>

      <Each of={[desktopSettingsConnectionKey()]} key={k => k}>
        {() => (
          <>
            <DesktopAddDeviceDialog
              open={() => desktopState.settingsOpen() && desktopState.addDeviceDialogOpen()}
              onClose={() => dismissSubModal(() => desktopState.addDeviceDialogOpen.set(false))}
              onClientsChanged={bumpDevicesRefresh}
            />

            <DesktopRenameDeviceDialog
              target={() => (desktopState.settingsOpen() ? shell.renamingDevice() : null)}
              onClose={() => dismissSubModal(() => setShell('renamingDevice', null))}
              onSaved={bumpDevicesRefresh}
            />

            <DesktopConfigSyncDialog
              target={() => (desktopState.settingsOpen() ? shell.syncTarget() : null)}
              onClose={() => dismissSubModal(() => setShell('syncTarget', null))}
            />

            <DesktopHostProfileModal
              target={() => (desktopState.settingsOpen() ? shell.profileTarget() : null)}
              onClose={() => dismissSubModal(() => setShell('profileTarget', null))}
              onSaved={() => setShell('fleetRefreshNonce', shell.fleetRefreshNonce() + 1)}
              onProbed={() => setShell('fleetRefreshNonce', shell.fleetRefreshNonce() + 1)}
            />
          </>
        )}
      </Each>
    </>
  );
}

function DesktopSettingsWindowBody(props: {
  navWidth: () => number;
  setNavWidth: (next: number) => void;
  devicesRefreshNonce: () => number;
  onAddDevice: () => void;
  onRenameDevice: (target: DesktopRenameDeviceTarget) => void;
  onSyncConfig: (target: ConfigSyncTarget) => void;
  fleetRefreshNonce: () => number;
  onConfigureAgentProfile: (target: DesktopHostProfileTarget) => void;
}) {
  const { desktopState } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const navSelection = () => p().dark ? desktopGlassActiveFill() : desktopColorWithAlpha(p().foreground, 0.10);
  const [ui, setUi] = createStore({
    search: '',
    editingConnectionId: null as string | null,
    quotaCredentialsTarget: null as QuotaCredentialsTarget | null,
    shortcutsActive: false,
    collectionNav: { blocked: false, back: () => undefined } as SettingsCollectionNavigation,
  });

  const activeRoute = () => desktopState.settingsRoute();
  const instancesScope = computed(() => {
    const connection = app.connection();
    return connection ? JSON.stringify([connection.id, connection.url, connection.authorizationID]) : '';
  });

  effect(() => {
    if (!desktopState.settingsOpen()) {
      untracked(() => {
        setUi({ search: '', editingConnectionId: null, quotaCredentialsTarget: null });
      });
    }
  });

  effect(() => {
    const r = activeRoute();
    void r.page;
    void r.entity;
    void r.create;
    void r.directory;
    untracked(() => {
      setUi({
        shortcutsActive: false,
        collectionNav: { blocked: false, back: () => undefined },
      });
    });
  });

  const fieldMatches = computed(() => {
    const q = ui.search().trim();
    if (!q) return [];
    const local = app.connection()?.id === 'local';
    return searchSettingsFields(q, t, DESKTOP_PAGE_TITLE, { desktop: true })
      .filter(item => !local || item.id !== 'about.host-update')
      .filter(item => local || item.id !== 'instances.add')
      .slice(0, 16);
  });

  const filteredGroups = computed(() => {
    const q = ui.search().trim().toLowerCase();
    const matchedPages = new Set<string>(fieldMatches().map(item => item.page));
    return GROUP_ORDER.map(([groupKey, groupTitleKey]) => {
      const groupTitle = t(groupTitleKey);
      const items = DESKTOP_SETTINGS_ENTRIES.filter(entry => {
        if (entry.group !== groupKey) return false;
        if (!q) return true;
        return (
          matchedPages.has(entry.page) ||
          t(entry.title).toLowerCase().includes(q) ||
          entry.page.toLowerCase().includes(q) ||
          groupTitle.toLowerCase().includes(q)
        );
      });
      return { key: groupKey, title: groupTitle, items };
    }).filter(group => group.items.length > 0);
  });

  const isSubEntity = () => Boolean(activeRoute().entity || activeRoute().create);
  const isFocusedProjectModal = () => activeRoute().page === 'projects' && Boolean(activeRoute().entity);
  const isCustomDesktopPane = () =>
    ui.shortcutsActive() || activeRoute().page === 'instances' || activeRoute().page === 'assistants';
  const isMasterDetailPage = () => !isCustomDesktopPane() && MASTER_DETAIL_PAGES.has(activeRoute().page);
  const isSubOverlayOpen = () => ui.editingConnectionId() !== null || ui.quotaCredentialsTarget() !== null;

  function clearMasterDetailSelection() {
    const r = activeRoute();
    desktopState.settingsRoute.set({ page: r.page, directory: r.directory });
  }

  function handleManageQuotaCredentials(provider: QuotaCredentialProvider, providerName: string, dir?: string) {
    setUi('quotaCredentialsTarget', { provider, providerName, directory: dir });
  }

  function handleBack() {
    const r = activeRoute();
    if (r.entity || r.create) {
      desktopState.settingsRoute.set({ page: r.page, directory: r.directory, ...(r.page === 'archived-sessions' ? { target: 'archive-project' } : {}) });
      return;
    }
    desktopState.settingsOpen.set(false);
  }

  function handleBreadcrumbBack() {
    const nav = ui.collectionNav();
    if (nav.blocked) {
      nav.back();
      return;
    }
    handleBack();
  }

  const renderSettingsClose = () => <DesktopSettingsCloseButton />;

  return (
    <If
      when={!isFocusedProjectModal()}
      else={() => (
        <View
          testID="desktop-project-settings-modal"
          style={{
            ...desktopGlassModalStyle(20),
            width: '86%',
            maxWidth: 740,
            height: '82%',
            maxHeight: 840,
            overflow: 'hidden',
            flexDirection: 'column',
          }}
        >
          <DesktopNavPageProvider
            suppressBack
            showTitle
            headerHeight={44}
            trailingAction={renderSettingsClose}
            onPop={() => desktopState.settingsOpen.set(false)}
            backTestID="desktop-project-settings-back"
          >
            <Each
              of={[activeRoute()]}
              key={r => `${r.page}:${r.entity ?? ''}:${r.directory ?? ''}`}
            >
              {route => (
                <SettingsPage
                  page="projects"
                  entity={route().entity}
                  target={route().target}
                  directory={undefined}
                  retention={retentionController()}
                  active
                  onOpen={next => desktopState.settingsRoute.set(next)}
                  onBack={() => desktopState.settingsOpen.set(false)}
                  onCollectionNavigation={next => setUi('collectionNav', next)}
                  onConnect={() => {
                    desktopState.settingsOpen.set(false);
                    desktopState.addConnectionDialogOpen.set(true);
                  }}
                  onEditConnection={id => setUi('editingConnectionId', id)}
                  onManageQuotaCredentials={handleManageQuotaCredentials}
                />
              )}
            </Each>
          </DesktopNavPageProvider>
        </View>
      )}
    >
      <View
        style={{
          ...desktopGlassModalStyle(20),
          width: '90%',
          maxWidth: 1200,
          height: '85%',
          maxHeight: 900,
          overflow: 'hidden',
          flexDirection: 'row',
        }}
      >
        <ResizablePanelGroup
          axis="horizontal"
          style={{ flex: 1 }}
          handleClass={DESKTOP_SPLIT_HANDLE_CLASS}
          handleThumbClass={DESKTOP_SPLIT_THUMB_CLASS}
        >
          {/* Resizable Left Category Navigation Sidebar (Electron 216px, 176–280px) */}
          <ResizablePanel
            size={props.navWidth()}
            minSize={176}
            maxSize={280}
            fixed
            onResize={e => {
              const next = Math.round(e.size);
              if (next !== untracked(props.navWidth)) props.setNavWidth(next);
            }}
          >
            <View
              style={{
                flex: 1,
                backgroundColor: p().dark ? 'rgba(0, 0, 0, 0.24)' : desktopColorWithAlpha(p().foreground, 0.045),
                borderRightWidth: 0.5,
                borderRightColor: desktopGlassDividerColor(),
                flexDirection: 'column',
              }}
            >
          <View
            style={{
              height: 44,
              paddingHorizontal: 10,
              justifyContent: 'center',
              borderBottomWidth: 0.5,
              borderBottomColor: desktopGlassDividerColor(),
              flexShrink: 0,
            }}
          >
            <View
              style={{
                height: 28,
                borderRadius: 8,
                borderWidth: 0,
                backgroundColor: p().dark ? desktopGlassInsetFill() : desktopColorWithAlpha(p().foreground, 0.065),
                paddingHorizontal: 8,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <Icon name="search" size={14} color={p().mutedForeground} />
              <Input
                testID="desktop-settings-search"
                value={ui.search()}
                onChange={e => setUi('search', e.value)}
                placeholder={t('settings.view.search.placeholder')}
                style={{ flex: 1, fontSize: 12, color: p().foreground }}
              />
              <If when={ui.search().length > 0}>
                <Button
                  accessibilityLabel={t('settings.view.search.clear')}
                  style={{ ...desktopIconButtonStyle('ghost', 'sm'), width: 20, height: 20, borderRadius: 6 }}
                  hoverStyle={desktopIconButtonHoverStyle('ghost')}
                  activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                  onPress={() => setUi('search', '')}
                >
                  <Icon name="close" size={12} color={p().mutedForeground} />
                </Button>
              </If>
            </View>
          </View>

          <Scroll
            style={{ flex: 1, paddingHorizontal: 10 }}
            contentStyle={{ paddingTop: 10, paddingBottom: 24, gap: 14 }}
          >
            <If when={fieldMatches().length > 0}>
              <View style={{ gap: 2 }}>
                <Each of={fieldMatches()} key={item => `${item.page}:${item.id}`}>
                  {item => (
                    <Button
                      style={{
                        paddingHorizontal: 8,
                        paddingVertical: 6,
                        borderRadius: 8,
                        flexDirection: 'column',
                        alignItems: 'flex-start',
                        gap: 1,
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      onPress={() => {
                        setUi({
                          editingConnectionId: null,
                          quotaCredentialsTarget: null,
                          shortcutsActive: false,
                        });
                        desktopState.settingsRoute.set({
                          page: item().page as SettingsPageID,
                          target: item().id,
                        } as SettingsRoute);
                      }}
                    >
                      <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                        {t(item().title)}
                      </Text>
                      <Text style={{ fontSize: 11, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                        {DESKTOP_PAGE_TITLE(item().page)}
                      </Text>
                    </Button>
                  )}
                </Each>
              </View>
            </If>
            <View style={{ gap: 14 }}>
              <Each of={filteredGroups()} key={g => g.key}>
                {group => (
                  <View style={{ gap: 2 }}>
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: '600',
                        color: p().mutedForeground,
                        paddingHorizontal: 8,
                        paddingBottom: 4,
                      }}
                    >
                      {group().title}
                    </Text>
                    <Each of={group().items} key={item => item.page}>
                      {item => {
                        const selected = () =>
                          item().page === 'shortcuts'
                            ? ui.shortcutsActive()
                            : !ui.shortcutsActive() && activeRoute().page === item().page;
                        return (
                          <Button
                            testID={`desktop-settings-nav-${item().page}`}
                            style={{
                              height: 32,
                              paddingHorizontal: 8,
                              borderRadius: 8,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 8,
                              backgroundColor: selected() ? navSelection() : 'transparent',
                              ...DESKTOP_BTN_TRANSITION,
                            }}
                            hoverStyle={{ backgroundColor: selected() ? navSelection() : desktopGlassHoverFill() }}
                            onPress={() => {
                              if (item().page === 'shortcuts') {
                                setUi({
                                  editingConnectionId: null,
                                  quotaCredentialsTarget: null,
                                  shortcutsActive: true,
                                });
                                return;
                              }
                              setUi({
                                editingConnectionId: null,
                                quotaCredentialsTarget: null,
                                shortcutsActive: false,
                              });
                              desktopState.settingsRoute.set({
                                page: item().page as SettingsPageID,
                              } as SettingsRoute);
                            }}
                          >
                            <Icon
                              name={item().icon}
                              size={15}
                              color={selected() ? p().foreground : p().mutedForeground}
                            />
                            <Text
                              style={{
                                fontSize: 13,
                                fontWeight: selected() ? '500' : '400',
                                color: p().sidebarInk,
                                numberOfLines: 1,
                                textOverflow: 'ellipsis',
                                flex: 1,
                              }}
                            >
                              {t(item().title)}
                            </Text>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                )}
              </Each>
            </View>
          </Scroll>
        </View>
          </ResizablePanel>

          {/* Right Content Pane */}
          <ResizablePanel minSize={360}>
            <View style={{ flex: 1, minHeight: 0, flexDirection: 'column', backgroundColor: p().dark ? 'rgba(0, 0, 0, 0.10)' : desktopColorWithAlpha(p().foreground, 0.025) }}>
              <View style={{ flex: 1, minHeight: 0, flexDirection: 'column' }}>
                <If when={ui.editingConnectionId() !== null}>
                  <Each of={ui.editingConnectionId() ? [ui.editingConnectionId()!] : []} key={id => id}>
                    {idAccessor => (
                      <DesktopNavPageProvider
                        showTitle
                        headerHeight={44}
                        trailingAction={renderSettingsClose}
                        onPop={() => setUi('editingConnectionId', null)}
                        backTestID="desktop-settings-connection-back"
                      >
                        <NativeConnectionEditor
                          id={idAccessor()}
                          active
                          current={() => desktopState.settingsOpen()}
                          onCancel={() => setUi('editingConnectionId', null)}
                          onSaved={snapshot => {
                            app.connections.set(snapshot.connections);
                            setUi('editingConnectionId', null);
                          }}
                        />
                      </DesktopNavPageProvider>
                    )}
                  </Each>
                </If>
                <If when={ui.editingConnectionId() === null && ui.quotaCredentialsTarget() !== null}>
                  <Each
                    of={ui.quotaCredentialsTarget() ? [ui.quotaCredentialsTarget()!] : []}
                    key={target => `${target.provider}:${target.directory ?? ''}`}
                  >
                    {targetAccessor => (
                      <DesktopNavPageProvider
                        showTitle
                        headerHeight={44}
                        trailingAction={renderSettingsClose}
                        backTestID="desktop-settings-quota-back"
                      >
                        <SettingsQuotaCredentialsPage
                          providerId={targetAccessor().provider}
                          providerName={targetAccessor().providerName}
                          directory={targetAccessor().directory}
                          active={desktopState.settingsOpen()}
                          onBack={() => setUi('quotaCredentialsTarget', null)}
                        />
                      </DesktopNavPageProvider>
                    )}
                  </Each>
                </If>
                <If when={!isSubOverlayOpen() && ui.shortcutsActive()}>
                  <DesktopShortcutsSettingsPane />
                </If>
                <If when={!isSubOverlayOpen() && !ui.shortcutsActive() && activeRoute().page === 'instances'}>
                  <Each of={[instancesScope()]} key={scope => scope}>
                    {() => (
                      <DesktopHostsSettingsPane
                        active={() => desktopState.settingsOpen() && !isSubOverlayOpen() && !ui.shortcutsActive() && activeRoute().page === 'instances'}
                        devicesRefreshNonce={props.devicesRefreshNonce}
                        onAddDevice={props.onAddDevice}
                        onRenameDevice={props.onRenameDevice}
                        onSyncConfig={props.onSyncConfig}
                        fleetRefreshNonce={props.fleetRefreshNonce}
                        onConfigureAgentProfile={props.onConfigureAgentProfile}
                        onEdit={id => setUi('editingConnectionId', id)}
                        onAddHost={() => {
                          desktopState.settingsOpen.set(false);
                          desktopState.addConnectionDialogOpen.set(true);
                        }}
                      />
                    )}
                  </Each>
                </If>
                <If when={!isSubOverlayOpen() && !ui.shortcutsActive() && activeRoute().page === 'assistants'}>
                  <DesktopAssistantsSettingsPane directory={activeRoute().directory} route={activeRoute} />
                </If>
                <If when={!isSubOverlayOpen() && isMasterDetailPage()}>
                  <DesktopSettingsMasterDetailLayout
                    route={activeRoute}
                    collectionNavigation={ui.collectionNav}
                    onOpen={next => desktopState.settingsRoute.set(next)}
                    onClearDetail={clearMasterDetailSelection}
                    onCollectionNavigation={next => setUi('collectionNav', next)}
                    onConnect={() => {
                      desktopState.settingsOpen.set(false);
                      desktopState.addConnectionDialogOpen.set(true);
                    }}
                    onEditConnection={id => setUi('editingConnectionId', id)}
                    onManageQuotaCredentials={handleManageQuotaCredentials}
                  />
                </If>
                <If when={!isSubOverlayOpen() && !isCustomDesktopPane() && !isMasterDetailPage()}>
                  <View style={{ flex: 1, minHeight: 0 }}>
                    <DesktopNavPageProvider
                      suppressBack={!isSubEntity()}
                      showTitle
                      headerHeight={44}
                      trailingAction={renderSettingsClose}
                      onPop={handleBreadcrumbBack}
                      backTestID="desktop-settings-back"
                    >
                      <Each
                        of={[activeRoute()]}
                        key={r => `${r.page}:${r.entity ?? ''}:${r.create ? '1' : '0'}:${r.directory ?? ''}`}
                      >
                        {route => (
                          <SettingsPage
                            page={route().page}
                            entity={route().entity}
                            create={route().create}
                            target={route().target}
                            collectionDraft={route().collectionDraft}
                            directory={route().directory}
                            retention={retentionController()}
                            active
                            onOpen={next => desktopState.settingsRoute.set(next)}
                            onBack={handleBack}
                            onCollectionNavigation={next => setUi('collectionNav', next)}
                            onConnect={() => {
                              desktopState.settingsOpen.set(false);
                              desktopState.addConnectionDialogOpen.set(true);
                            }}
                            onEditConnection={id => setUi('editingConnectionId', id)}
                            onManageQuotaCredentials={handleManageQuotaCredentials}
                          />
                        )}
                      </Each>
                    </DesktopNavPageProvider>
                  </View>
                </If>
              </View>
            </View>
          </ResizablePanel>
        </ResizablePanelGroup>
      </View>
    </If>
  );
}

function DesktopSettingsCloseButton() {
  const { desktopState } = useDesktopWindowActions();
  const p = () => desktopPalette();
  return (
    <Button
      testID="desktop-settings-close"
      accessibilityLabel={t('mobile.surface.closeAria')}
      style={{
        ...desktopIconButtonStyle('ghost', 'md'),
        ...desktopSpringTransition(),
      }}
      hoverStyle={desktopCloseButtonHoverStyle(true)}
      activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
      onPress={() => desktopState.settingsOpen.set(false)}
    >
      <Icon name="close" size={16} color={p().mutedForeground} />
    </Button>
  );
}

function DesktopSettingsMasterDetailLayout(props: {
  route: () => SettingsRoute;
  collectionNavigation: () => SettingsCollectionNavigation;
  onOpen: (route: SettingsRoute) => void;
  onClearDetail: () => void;
  onCollectionNavigation: (navigation: SettingsCollectionNavigation) => void;
  onConnect: () => void;
  onEditConnection: (id: string) => void;
  onManageQuotaCredentials: (provider: QuotaCredentialProvider, providerName: string, directory?: string) => void;
}) {
  const p = () => desktopPalette();
  const page = () => props.route().page;
  const resolvedDirectory = () => page() === 'plugins' || page() === 'projects' ? undefined : props.route().directory;
  const hasDetail = () => {
    const r = props.route();
    return Boolean(
      r.entity ||
      r.create ||
      (r.page === 'magic-prompts' && r.target) ||
      prepareCollectionSearchTarget(r.page, r.target),
    );
  };
  const masterSelectedEntity = () => {
    const r = props.route();
    return r.entity;
  };
  const detailRoute = () => props.route();
  const pageIcon = () => DESKTOP_SETTINGS_ENTRIES.find(e => e.page === page())?.icon ?? 'folder';
  const emptyHint = () => MASTER_DETAIL_EMPTY_HINTS[page()];
  const openScope = (directory?: string) => props.onOpen({ page: page(), directory });
  const scopeItems = computed(() => {
    const options = new Map([['', t('settings.common.scope.global')]]);
    for (const project of app.projects()) {
      if (project.path) options.set(project.path, project.label || project.name || project.path);
    }
    const directory = resolvedDirectory();
    if (directory && !options.has(directory)) options.set(directory, directory);
    return Array.from(options, ([value, title]) => ({ value, title }));
  });
  const renderTrailingActions = () => <View class="flex-row items-center" style={{ gap: 8 }}>
    <If when={PROJECT_SCOPE_PAGES.has(page())}>
      <View style={{ maxWidth: 180 }}>
        <SettingsSelect testID="desktop-settings-project-scope" label={t('settings.shared.projectSelector.switchProjectAria')}
          value={resolvedDirectory() ?? ''} items={scopeItems()} searchable
          disabled={hasDetail() && !props.collectionNavigation().changeDirectory}
          onChange={value => {
            const next = value || undefined;
            if (next === resolvedDirectory()) return;
            if (hasDetail()) props.collectionNavigation().changeDirectory?.(next);
            else openScope(next);
          }} />
      </View>
    </If>
    <DesktopSettingsCloseButton />
  </View>;

  return (
    <View
      testID={`desktop-settings-master-detail-${page()}`}
      style={{ flex: 1, minHeight: 0, flexDirection: 'row', backgroundColor: 'transparent' }}
    >
      {/* Left 248px persistent entity list + create button */}
      <View
        testID="desktop-settings-master-list"
        style={{
          width: 248,
          flexShrink: 0,
          borderRightWidth: 0.5,
          borderRightColor: desktopGlassDividerColor(),
          backgroundColor: 'transparent',
          flexDirection: 'column',
        }}
      >
        <DesktopNavPageProvider suppressBack showTitle headerHeight={44}>
          <SettingsCompactPaneProvider value={true}>
            <Each
              of={[`${page()}:${resolvedDirectory() ?? ''}`]}
              key={k => k}
            >
              {() => (
                <SettingsPage
                  page={page()}
                  directory={resolvedDirectory()}
                  target={page() === 'usage' && props.route().target === 'usage.auto-refresh' ? props.route().target : undefined}
                  selectedEntity={masterSelectedEntity()}
                  retention={retentionController()}
                  active
                  onOpen={next => props.onOpen(next)}
                  onBack={props.onClearDetail}
                  onConnect={props.onConnect}
                  onEditConnection={props.onEditConnection}
                  onManageQuotaCredentials={props.onManageQuotaCredentials}
                />
              )}
            </Each>
          </SettingsCompactPaneProvider>
        </DesktopNavPageProvider>
      </View>

      {/* Right detail/create editor or centered Electron-matched empty state */}
      <View
        testID="desktop-settings-master-detail-pane"
        style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: 'column', backgroundColor: 'transparent' }}
      >
        <If
          when={hasDetail()}
          else={() => (
            <View style={{ flex: 1, minHeight: 0, flexDirection: 'column' }}>
              <View
                style={{
                  ...desktopHeaderBarStyle(44),
                  paddingLeft: 18,
                  paddingRight: 10,
                  justifyContent: 'flex-end',
                }}
              >
                {renderTrailingActions()}
              </View>
              <View
                testID="desktop-settings-master-detail-empty"
                style={{
                  flex: 1,
                  alignItems: 'center',
                  justifyContent: 'center',
                  paddingHorizontal: 32,
                  gap: 8,
                }}
              >
                <Icon name={pageIcon()} size={36} color={p().mutedForeground} opacity={0.45} />
                <Text
                  style={{
                    fontSize: 14,
                    fontWeight: '500',
                    color: p().mutedForeground,
                    textAlign: 'center',
                    marginTop: 4,
                  }}
                >
                  {emptyHint() ? t(emptyHint()!.title) : DESKTOP_PAGE_TITLE(page())}
                </Text>
                <If when={!!emptyHint()?.description}>
                  <Text
                    style={{
                      fontSize: 12,
                      color: p().mutedForeground,
                      opacity: 0.75,
                      textAlign: 'center',
                    }}
                  >
                    {t(emptyHint()!.description!)}
                  </Text>
                </If>
              </View>
            </View>
          )}
        >
          <DesktopNavPageProvider
            suppressBack
            showTitle={page() !== 'providers' || Boolean(props.route().create)}
            headerHeight={page() === 'providers' && !props.route().create ? 36 : 44}
            trailingAction={renderTrailingActions}
          >
            <Each
              of={hasDetail() ? [detailRoute()] : []}
              key={r => `${r.page}:${r.entity ?? ''}:${r.create ? '1' : '0'}:${r.directory ?? ''}:${r.target ?? ''}`}
            >
              {route => (
                <SettingsPage
                  page={route().page}
                  entity={route().entity}
                  create={route().create}
                  target={route().target}
                  collectionDraft={route().collectionDraft}
                  directory={resolvedDirectory()}
                  retention={retentionController()}
                  active
                  onOpen={next => props.onOpen(next)}
                  onBack={props.onClearDetail}
                  onCollectionNavigation={props.onCollectionNavigation}
                  onCollectionDirectory={openScope}
                  onConnect={props.onConnect}
                  onEditConnection={props.onEditConnection}
                  onManageQuotaCredentials={props.onManageQuotaCredentials}
                />
              )}
            </Each>
          </DesktopNavPageProvider>
        </If>
      </View>
    </View>
  );
}

const SHORTCUT_ACTION_FALLBACK_I18N: Readonly<Record<string, I18nKey>> = {
  archive_session: 'sessions.sidebar.bulkActions.archive',
  find_in_conversation: 'chat.find.label',
  toggle_dictation: 'chat.dictation.start',
  leader_key: 'helpDialog.section.leaderChords',
};

function shortcutComboSearchText(combo: DesktopShortcutCombo): string {
  const normalized = normalizeDesktopCombo(combo);
  const mac = platform?.os === 'macos';
  const words = normalized.split('+').flatMap(part => {
    if (part === 'mod') return mac ? ['cmd', 'command'] : ['ctrl', 'control'];
    if (part === 'ctrl') return ['ctrl', 'control'];
    if (part === 'alt') return ['alt', 'option'];
    return [part];
  });
  return `${formatDesktopShortcutDisplay(combo)} ${normalized} ${words.join(' ')}`;
}

function parseQueryAsCombo(query: string): DesktopShortcutCombo | null {
  if (!query.includes('+')) return null;
  const normalized = normalizeDesktopCombo(query.replace(/\s+/g, ''));
  return normalized.includes('+') ? normalized : null;
}

function DesktopShortcutsSettingsPane() {
  const { desktopState, desktopShowToast, owner } = useDesktopWindowActions();
  const runtime = useHostRuntime();
  const alive = createActive(undefined, false);
  const writable = () => desktopShortcutSettingsWritable(runtime);
  const { desktopShortcutCaptureActive } = desktopShortcutsForWindow(owner);
  const p = () => desktopPalette();
  const [state, setState] = createStore({
    query: '',
    recording: false,
    recorded: null as DesktopShortcutCombo | null,
    editing: null as { id: string; index: number; draft: DesktopShortcutCombo | null } | null,
  });

  effect(() => {
    desktopShortcutCaptureActive.set(state.recording() || state.editing() !== null);
  });
  cleanup(() => {
    desktopShortcutCaptureActive.set(false);
  });

  const builtinActions = getCustomizableDesktopShortcutActions();
  const pluginActions = computed<readonly DesktopShortcutAction[]>(() =>
    desktopState.guiPluginShortcuts().map(guiPluginShortcutToDesktopAction),
  );
  const actions = computed<readonly DesktopShortcutAction[]>(() => [
    ...builtinActions,
    ...pluginActions(),
  ]);

  const labelOf = (action: DesktopShortcutAction): string => {
    if (action.pluginId) return action.label;
    const fallback = SHORTCUT_ACTION_FALLBACK_I18N[action.id];
    if (fallback) return t(fallback);
    const key = `settings.yuri.keyboardShortcuts.action.${action.id}.label` as I18nKey;
    const translated = t(key);
    return translated === key ? action.label : translated;
  };

  type ShortcutRowModel = {
    action: DesktopShortcutAction;
    label: string;
    combos: DesktopShortcutCombo[];
    reservedCombos: DesktopShortcutCombo[];
    customized: boolean;
    conflictLabels: string[];
    searchText: string;
  };

  const rows = computed<ShortcutRowModel[]>(() => {
    const overrides = desktopShortcutOverrides(runtime);
    const extraActions = pluginActions();
    return actions().map(action => {
      const combos = [...getEffectiveDesktopShortcutCombos(action, overrides)].filter(Boolean);
      const reservedCombos = combos.filter(combo => isDesktopReservedShortcutCombo(combo));
      const conflicts = new Map<string, DesktopShortcutAction>();
      for (const combo of combos) {
        for (const other of findDesktopShortcutConflicts(action, combo, overrides, undefined, extraActions)) {
          conflicts.set(other.id, other);
        }
      }
      const label = labelOf(action);
      return {
        action,
        label,
        combos,
        reservedCombos,
        customized: isDesktopShortcutCustomized(action, overrides),
        conflictLabels: [...conflicts.values()].map(labelOf),
        searchText: [label, action.label, action.id, action.pluginId ?? '', ...combos.map(shortcutComboSearchText)]
          .join(' ')
          .toLowerCase(),
      };
    });
  });

  const visibleRows = computed(() => {
    const q = state.query();
    const rec = state.recorded();
    const editingId = state.editing()?.id;
    const queryCombo = parseQueryAsCombo(q);
    const tokens = q.trim().toLowerCase().split(/[\s+]+/).filter(Boolean);
    return rows().filter(row => {
      if (row.action.id === editingId) return true;
      if (rec) return row.combos.some(combo => desktopShortcutCombosConflict(combo, rec));
      if (queryCombo) return row.combos.some(combo => desktopShortcutCombosConflict(combo, queryCombo));
      return tokens.every(tok => row.searchText.includes(tok));
    });
  });

  const canResetAll = computed(() => writable() && Object.keys(desktopShortcutOverrides(runtime)).length > 0);
  const searchActive = computed(() => state.query().length > 0 || state.recorded() !== null);

  function stopRecording() {
    setState({ recording: false, recorded: null });
  }

  function clearSearch() {
    setState({ query: '', recorded: null, recording: false });
  }

  async function finishSave(result: Promise<boolean>, editing = state.editing()) {
    const saved = await result;
    if (!alive()) return;
    if (!saved) desktopShowToast(t('settings.yuri.desktopNetwork.error.saveFailed'), 'error');
    else if (state.editing() === editing) setState('editing', null);
  }

  function saveEditing() {
    const cur = state.editing();
    if (!cur?.draft || !writable()) return;
    const target = actions().find(a => a.id === cur.id);
    if (!target) return;
    void finishSave(applyDesktopShortcutBinding(target, cur.draft, cur.index, pluginActions(), runtime), cur);
  }

  return (
    <View
      testID="desktop-settings-shortcuts-pane"
      style={{ flex: 1, minHeight: 0, flexDirection: 'column', backgroundColor: 'transparent' }}
    >
      <View
        style={{
          ...desktopHeaderBarStyle(44),
          paddingLeft: 18,
          paddingRight: 10,
        }}
      >
        <Text
          style={{
            fontSize: 14,
            fontWeight: '600',
            color: p().foreground,
            flex: 1,
            numberOfLines: 1,
            textOverflow: 'ellipsis',
          }}
        >
          {t('settings.yuri.keyboardShortcuts.title')}
        </Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <Button
            testID="desktop-shortcuts-reset-all"
            disabled={!canResetAll()}
            style={{
              ...desktopButtonStyle('secondary', 'sm'),
              opacity: canResetAll() ? 1 : 0.45,
              flexShrink: 0,
            }}
            hoverStyle={canResetAll() ? desktopButtonHoverStyle('secondary') : undefined}
            activeStyle={canResetAll() ? DESKTOP_BUTTON_ACTIVE_STYLE : undefined}
            onPress={() => { if (canResetAll()) void finishSave(resetAllDesktopShortcutBindings(runtime)); }}
          >
            <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
              {t('settings.yuri.keyboardShortcuts.actions.resetAll')}
            </Text>
          </Button>
          <View
            accessible={false}
            style={{ width: 0.5, height: 16, backgroundColor: desktopGlassDividerColor(), marginHorizontal: 2 }}
          />
          <DesktopSettingsCloseButton />
        </View>
      </View>

      <Scroll
        style={{ flex: 1, backgroundColor: 'transparent' }}
        contentStyle={{ paddingHorizontal: 24, paddingTop: 18, paddingBottom: 32, gap: 14, width: '100%' }}
      >
        <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
          {t('settings.yuri.keyboardShortcuts.tooltip')}
        </Text>

        <View
          style={{
            borderRadius: 12,
            borderWidth: 0.5,
            borderColor: desktopGlassDividerColor(),
            backgroundColor: desktopGlassInsetFill(),
            overflow: 'hidden',
          }}
        >
          {/* Search & Record-to-Filter Bar */}
          <View
            style={{
              paddingHorizontal: 12,
              paddingVertical: 10,
              borderBottomWidth: 0.5,
              borderBottomColor: desktopGlassDividerColor(),
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <Icon name="search" size={14} color={p().mutedForeground} />
            <If
              when={state.recording()}
              else={() => (
                <Input
                  testID="desktop-shortcuts-search-input"
                  value={state.query()}
                  onChange={e => setState('query', e.value)}
                  placeholder={t('settings.yuri.keyboardShortcuts.search.placeholder')}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    height: 28,
                    fontSize: 13,
                    color: p().foreground,
                  }}
                />
              )}
            >
              <Input
                testID="desktop-shortcuts-record-search"
                autoFocus
                readonly
                caret={false}
                captureKeys="all"
                value={
                  state.recorded()
                    ? formatDesktopShortcutDisplay(state.recorded()!)
                    : t('settings.yuri.keyboardShortcuts.field.pressKeys')
                }
                onKeyDown={e => {
                  if (e.key === 'Escape') {
                    stopRecording();
                    return;
                  }
                  const combo = nshKeyEventToShortcutCombo(e);
                  if (combo) setState('recorded', combo);
                }}
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: 28,
                  fontSize: 13,
                  color: state.recorded() ? p().foreground : p().mutedForeground,
                }}
              />
            </If>
            <If when={searchActive()}>
              <Button
                testID="desktop-shortcuts-search-clear"
                accessibilityLabel={t('settings.yuri.keyboardShortcuts.search.clear')}
                style={desktopIconButtonStyle('ghost', 'sm')}
                hoverStyle={desktopIconButtonHoverStyle('ghost')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={clearSearch}
              >
                <Icon name="close" size={13} color={p().mutedForeground} />
              </Button>
            </If>
            <Button
              testID="desktop-shortcuts-record-toggle"
              accessibilityLabel={t('settings.yuri.keyboardShortcuts.search.recordKeys')}
              style={desktopIconButtonStyle(state.recording() ? 'solid' : 'ghost', 'sm')}
              hoverStyle={desktopIconButtonHoverStyle(state.recording() ? 'solid' : 'ghost')}
              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
              onPress={() => {
                if (state.recording()) stopRecording();
                else setState({ editing: null, recorded: null, recording: true });
              }}
            >
              <Icon
                name="keyboard"
                size={14}
                color={state.recording() ? p().foreground : p().mutedForeground}
              />
            </Button>
          </View>

        <If
          when={visibleRows().length > 0}
          else={() => (
            <View style={{ paddingVertical: 28, paddingHorizontal: 16, alignItems: 'center' }}>
              <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
                {t('settings.yuri.keyboardShortcuts.empty')}
              </Text>
            </View>
          )}
        >
          <Each of={visibleRows()} key={row => row.action.id}>
            {(rowAccessor, idx) => {
              const row = () => rowAccessor();
              const isEditing = () => state.editing()?.id === row().action.id;
              const draft = () => (isEditing() ? state.editing()?.draft ?? null : null);
              const draftReserved = () => {
                const d = draft();
                return !!d && isDesktopReservedShortcutCombo(d);
              };
              const draftConflicts = () => {
                const d = draft();
                if (!d || isDesktopReservedShortcutCombo(d)) return [];
                return findDesktopShortcutConflicts(
                  row().action,
                  d,
                  desktopShortcutOverrides(runtime),
                  undefined,
                  pluginActions(),
                ).map(labelOf);
              };
              const canSave = () => {
                const cur = state.editing();
                if (!writable() || !cur || cur.id !== row().action.id || !cur.draft) return false;
                if (isDesktopReservedShortcutCombo(cur.draft)) return false;
                return normalizeDesktopCombo(cur.draft) !== normalizeDesktopCombo(row().combos[cur.index] ?? '');
              };

              return (
                <View
                  testID={`desktop-shortcut-row-${row().action.id}`}
                  style={{
                    minHeight: 42,
                    paddingHorizontal: 14,
                    paddingVertical: 9,
                    borderTopWidth: idx() > 0 ? 0.5 : 0,
                    borderTopColor: desktopGlassDividerColor(),
                    gap: 6,
                  }}
                >
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                    }}
                  >
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text style={{ fontSize: 13, color: p().foreground }}>{row().label}</Text>
                      <If when={row().action.context === 'terminal'}>
                        <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                          {t('settings.yuri.keyboardShortcuts.context.terminal')}
                        </Text>
                      </If>
                      <If when={!isEditing() && row().reservedCombos.length > 0}>
                        <Text style={{ fontSize: 11, color: p().warning }}>
                          {t('settings.yuri.keyboardShortcuts.reserved.system', {
                            shortcut: row().reservedCombos.map(combo => formatDesktopShortcutDisplay(combo)).join(', '),
                          })}
                        </Text>
                      </If>
                      <If when={!isEditing() && row().conflictLabels.length > 0}>
                        <Text style={{ fontSize: 11, color: p().warning }}>
                          {t('settings.yuri.keyboardShortcuts.conflict.alsoUsedBy', {
                            actions: row().conflictLabels.join(', '),
                          })}
                        </Text>
                      </If>
                    </View>

                    <If
                      when={isEditing()}
                      else={() => (
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <If when={row().customized}>
                            <Button
                              testID={`desktop-shortcut-reset-${row().action.id}`}
                              accessibilityLabel={t('settings.common.actions.reset')}
                              style={desktopIconButtonStyle('ghost', 'sm')}
                              hoverStyle={desktopIconButtonHoverStyle('ghost')}
                              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                              disabled={!writable()}
                              onPress={() => { if (writable()) void finishSave(resetDesktopShortcutBinding(row().action.id, runtime)); }}
                            >
                              <Icon name="arrow-go-back" size={13} color={p().mutedForeground} />
                            </Button>
                          </If>
                          <If
                            when={row().combos.length > 0}
                            else={() => (
                              <Button
                                testID={`desktop-shortcut-edit-${row().action.id}-0`}
                                accessibilityLabel={t('settings.yuri.keyboardShortcuts.edit.aria', {
                                  action: row().label,
                                })}
                                style={{
                                  ...desktopButtonStyle('ghost', 'sm'),
                                  paddingHorizontal: 8,
                                }}
                                hoverStyle={desktopButtonHoverStyle('ghost')}
                                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                                onPress={() => {
                                  stopRecording();
                                  setState('editing', { id: row().action.id, index: 0, draft: null });
                                }}
                              >
                                <Text style={{ fontSize: 11.5, color: p().mutedForeground }}>
                                  {t('settings.yuri.keyboardShortcuts.field.unassigned')}
                                </Text>
                              </Button>
                            )}
                          >
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                              {row().combos.map((combo, comboIdx) => (
                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                  {comboIdx > 0 ? (
                                    <View
                                      style={{
                                        width: 1,
                                        height: 12,
                                        backgroundColor: desktopGlassDividerColor(),
                                      }}
                                    />
                                  ) : null}
                                  <Button
                                    testID={`desktop-shortcut-edit-${row().action.id}-${comboIdx}`}
                                    accessibilityLabel={t('settings.yuri.keyboardShortcuts.edit.aria', {
                                      action: row().label,
                                    })}
                                    style={{
                                      ...desktopButtonStyle('ghost', 'sm'),
                                      paddingHorizontal: 6,
                                    }}
                                    hoverStyle={desktopButtonHoverStyle('ghost')}
                                    activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                                    onPress={() => {
                                      stopRecording();
                                      setState('editing', { id: row().action.id, index: comboIdx, draft: null });
                                    }}
                                  >
                                    <DesktopShortcutKbd
                                      shortcut={formatDesktopShortcutDisplay(combo)}
                                      variant="hint"
                                    />
                                  </Button>
                                </View>
                              ))}
                            </View>
                          </If>
                        </View>
                      )}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                        <View
                          style={{
                            position: 'relative',
                            minWidth: 116,
                            height: 28,
                            paddingHorizontal: 8,
                            borderRadius: 8,
                            borderWidth: 1,
                            borderColor: p().primary,
                            backgroundColor: desktopGlassActiveFill(),
                            flexDirection: 'row',
                            alignItems: 'center',
                            justifyContent: 'center',
                          }}
                        >
                          <If
                            when={!!draft()}
                            else={() => (
                              <Text style={{ fontSize: 11.5, color: p().mutedForeground }}>
                                {t('settings.yuri.keyboardShortcuts.field.pressKeys')}
                              </Text>
                            )}
                          >
                            <DesktopShortcutKbd
                              shortcut={formatDesktopShortcutDisplay(draft()!)}
                              variant="default"
                              tone="selection"
                            />
                          </If>
                          <Input
                            testID={`desktop-shortcut-capture-${row().action.id}`}
                            autoFocus
                            readonly
                            caret={false}
                            captureKeys="all"
                            value=""
                            onKeyDown={e => {
                              if (
                                e.key === 'Escape' &&
                                !e.modifiers.platform &&
                                !e.modifiers.control &&
                                !e.modifiers.alt &&
                                !e.modifiers.shift
                              ) {
                                setState('editing', null);
                                return;
                              }
                              if (
                                e.key === 'Enter' &&
                                !e.modifiers.platform &&
                                !e.modifiers.control &&
                                !e.modifiers.alt &&
                                !e.modifiers.shift
                              ) {
                                if (canSave()) saveEditing();
                                return;
                              }
                              const captured = nshKeyEventToShortcutCombo(e);
                              if (captured) {
                                setState('editing', {
                                  id: row().action.id,
                                  index: state.editing()?.index ?? 0,
                                  draft: captured,
                                });
                              }
                            }}
                            style={{
                              position: 'absolute',
                              top: 0,
                              right: 0,
                              bottom: 0,
                              left: 0,
                              opacity: 0.01,
                            }}
                          />
                        </View>
                        <Button
                          testID={`desktop-shortcut-save-${row().action.id}`}
                          disabled={!canSave()}
                          style={{
                            ...desktopButtonStyle('solid', 'sm'),
                            opacity: canSave() ? 1 : 0.45,
                          }}
                          hoverStyle={canSave() ? desktopButtonHoverStyle('solid') : undefined}
                          activeStyle={canSave() ? DESKTOP_BUTTON_ACTIVE_STYLE : undefined}
                          onPress={saveEditing}
                        >
                          <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                            {draftConflicts().length > 0
                              ? t('settings.yuri.keyboardShortcuts.actions.overwrite')
                              : t('settings.common.actions.saveChanges')}
                          </Text>
                        </Button>
                        <Button
                          testID={`desktop-shortcut-unassign-${row().action.id}`}
                          accessibilityLabel={t('settings.yuri.keyboardShortcuts.actions.unassign')}
                          disabled={!writable()}
                          style={desktopIconButtonStyle('ghost', 'sm')}
                          hoverStyle={desktopIconButtonHoverStyle('ghost')}
                          activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                          onPress={() => {
                            if (!writable()) return;
                            const idxNow = state.editing()?.index ?? 0;
                            void finishSave(applyDesktopShortcutBinding(
                              row().action,
                              DESKTOP_UNASSIGNED_SHORTCUT,
                              idxNow,
                              pluginActions(),
                              runtime,
                            ));
                          }}
                        >
                          <Icon name="delete-bin" size={13} color={p().mutedForeground} />
                        </Button>
                        <Button
                          testID={`desktop-shortcut-cancel-${row().action.id}`}
                          accessibilityLabel={t('settings.common.actions.cancel')}
                          style={desktopIconButtonStyle('ghost', 'sm')}
                          hoverStyle={desktopIconButtonHoverStyle('ghost')}
                          activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                          onPress={() => setState('editing', null)}
                        >
                          <Icon name="close" size={13} color={p().mutedForeground} />
                        </Button>
                      </View>
                    </If>
                  </View>

                  <If when={isEditing()}>
                    <View style={{ gap: 2 }}>
                      <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                        {t('settings.yuri.keyboardShortcuts.edit.hint')}
                      </Text>
                      <If when={draftReserved()}>
                        <Text style={{ fontSize: 11, color: p().warning }}>
                          {t('settings.yuri.keyboardShortcuts.reserved.system', {
                            shortcut: formatDesktopShortcutDisplay(draft()!),
                          })}
                        </Text>
                      </If>
                      <If when={draftConflicts().length > 0}>
                        <Text style={{ fontSize: 11, color: p().warning }}>
                          {t('settings.yuri.keyboardShortcuts.conflict.alsoUsedBy', {
                            actions: draftConflicts().join(', '),
                          })}
                        </Text>
                      </If>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </If>
        </View>
      </Scroll>
    </View>
  );
}

function DesktopAssistantsSettingsPane(props: {
  directory?: string;
  route: () => SettingsRoute;
}) {
  const { desktopOpenMainTab, desktopState } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const bots = computed(() => app.bots());
  const alive = createActive(undefined, false);
  const initialRoute = untracked(props.route);
  const [state, setState] = createStore({
    selectedId: (initialRoute.entity ?? null) as string | null,
    creating: initialRoute.create === true,
    editorDirty: false,
    confirmingDiscard: false,
  });

  effect(() => {
    const r = props.route();
    if (r.page !== 'assistants') return;
    untracked(() => {
      if (r.create === true) {
        setState({ creating: true, editorDirty: false });
      } else if (r.entity) {
        setState({ creating: false, selectedId: r.entity, editorDirty: false });
      }
    });
  });

  effect(() => {
    if (!desktopState.settingsOpen()) {
      untracked(() => {
        setState('editorDirty', false);
      });
    }
  });

  const selectedBot = computed<Row | null>(() => {
    const id = state.selectedId();
    const items = bots();
    return (id ? items.find(b => text(b.id) === id) : undefined) ?? items[0] ?? null;
  });

  const editorKey = computed(() => {
    if (state.creating()) return 'new';
    const bot = selectedBot();
    return bot ? `bot:${text(bot.id)}` : '';
  });

  effect(() => {
    editorKey();
    untracked(() => setState('editorDirty', false));
  });

  async function confirmSwitch(apply: () => void) {
    if (state.confirmingDiscard()) return;
    if (!state.editorDirty()) {
      apply();
      return;
    }
    setState('confirmingDiscard', true);
    try {
      const answer = await showNativeConfirm({
        title: t('filesView.unsaved.title'),
        description: t('sessions.scheduledTasks.workspace.confirm.discardChanges'),
        actions: [
          { id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' },
          { id: 'discard', label: t('filesView.unsaved.discard'), role: 'destructive' },
        ],
      });
      if (alive() && answer.action === 'discard') {
        setState('editorDirty', false);
        apply();
      }
    } finally {
      if (alive()) setState('confirmingDiscard', false);
    }
  }

  function requestCreate() {
    if (state.creating()) return;
    void confirmSwitch(() => {
      setState('creating', true);
    });
  }

  function requestSelectBot(botId: string) {
    if (!state.creating() && text(selectedBot()?.id) === botId) return;
    void confirmSwitch(() => {
      setState({ creating: false, selectedId: botId });
    });
  }

  const historyActions = () => ({
    clearLabel: t('assistants.contact.clearHistory'),
    confirmDescription: t('assistants.contact.clearHistoryConfirm'),
    clearedLabel: t('assistants.contact.historyCleared'),
  });

  return (
    <View
      testID="desktop-settings-assistants-pane"
      style={{ flex: 1, minHeight: 0, flexDirection: 'row', backgroundColor: 'transparent' }}
    >
      {/* Left 220px Assistants list + add button */}
      <View
        style={{
          width: 220,
          flexShrink: 0,
          borderRightWidth: 0.5,
          borderRightColor: desktopGlassDividerColor(),
          flexDirection: 'column',
          backgroundColor: 'transparent',
        }}
      >
        <View
          style={{
            ...desktopHeaderBarStyle(44),
            paddingLeft: 14,
            paddingRight: 10,
            gap: 8,
          }}
        >
          <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground, flex: 1, numberOfLines: 1 }}>
            {t('settings.page.assistants.title')}
          </Text>
          <Button
            testID="desktop-settings-assistant-add"
            accessibilityLabel={t('assistants.settings.create')}
            style={desktopIconButtonStyle('glass', 'md', { active: state.creating() })}
            hoverStyle={desktopIconButtonHoverStyle('glass', { active: state.creating() })}
            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
            onPress={requestCreate}
          >
            <Icon name="add" size={15} color={p().foreground} />
          </Button>
        </View>

        <Scroll style={{ flex: 1, paddingHorizontal: 8 }} contentStyle={{ paddingVertical: 8, gap: 2 }}>
          <If
            when={bots().length > 0}
            else={() => (
              <View style={{ padding: 16, alignItems: 'center', gap: 8 }}>
                <Text style={{ fontSize: 12, color: p().mutedForeground, textAlign: 'center' }}>
                  {t('assistants.onboarding.title')}
                </Text>
              </View>
            )}
          >
            <Each of={bots()} key={b => text(b.id)}>
              {botAccessor => {
                const bot = () => botAccessor();
                const isSelected = () => !state.creating() && text(selectedBot()?.id) === text(bot().id);
                return (
                  <Button
                    testID={`desktop-settings-assistant-row-${text(bot().id)}`}
                    style={{
                      minHeight: 44,
                      paddingHorizontal: 8,
                      paddingVertical: 6,
                      borderRadius: 8,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 8,
                      backgroundColor: isSelected() ? desktopGlassActiveFill() : 'transparent',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: isSelected() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
                    onPress={() => requestSelectBot(text(bot().id))}
                  >
                    <AssistantAvatar bot={bot()} active size={28} />
                    <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                      <Text
                        style={{
                          fontSize: 13,
                          fontWeight: isSelected() ? '500' : '400',
                          color: isSelected() ? p().selectionForeground : p().foreground,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {text(bot().name) || text(bot().id)}
                      </Text>
                      <If when={!!text(bot().modelID)}>
                        <Text
                          style={{
                            fontSize: 11,
                            color: p().mutedForeground,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {text(bot().modelID)}
                        </Text>
                      </If>
                    </View>
                  </Button>
                );
              }}
            </Each>
          </If>
        </Scroll>
      </View>

      {/* Right full AssistantDetails (or BotEditor for create) pane */}
      <View
        style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: 'column' }}
        onKeyDown={e => {
          const mod = e.modifiers.platform || e.modifiers.control;
          const isEditKey =
            (!mod && (e.key.length === 1 || e.key === 'Backspace' || e.key === 'Delete' || e.key === 'Enter')) ||
            (mod && ['v', 'x', 'z'].includes(e.key.toLowerCase()));
          if (isEditKey) setState('editorDirty', true);
        }}
      >
        <If
          when={state.creating() || selectedBot() !== null}
          else={() => (
            <View style={{ flex: 1, minHeight: 0, flexDirection: 'column' }}>
              <View
                style={{
                  ...desktopHeaderBarStyle(44),
                  paddingLeft: 18,
                  paddingRight: 10,
                  justifyContent: 'flex-end',
                }}
              >
                <DesktopSettingsCloseButton />
              </View>
              <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 }}>
                <Text style={{ fontSize: 13, color: p().mutedForeground }}>
                  {t('assistants.onboarding.title')}
                </Text>
                <Button
                  style={desktopButtonStyle('solid', 'md')}
                  hoverStyle={desktopButtonHoverStyle('solid')}
                  activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                  onPress={requestCreate}
                >
                  <Icon name="add" size={14} color={p().foreground} />
                  <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                    {t('assistants.onboarding.action')}
                  </Text>
                </Button>
              </View>
            </View>
          )}
        >
          <DesktopNavPageProvider
            suppressBack
            showTitle
            headerHeight={44}
            trailingAction={() => <DesktopSettingsCloseButton />}
            titleOverride={() =>
              state.creating()
                ? t('assistants.settings.create')
                : (selectedBot() ? text(selectedBot()!.name) || text(selectedBot()!.id) : t('assistants.title'))
            }
          >
            <AssistantAvatarDirtyProvider onDirty={() => setState('editorDirty', true)}>
              <Each of={editorKey() ? [editorKey()] : []} key={k => k}>
                {() => (
                  <If
                    when={state.creating()}
                    else={() => (
                      <If when={selectedBot() !== null}>
                        <AssistantDetails
                          bot={selectedBot()!}
                          active={desktopState.settingsOpen()}
                          historyActions={historyActions()}
                          onOpenTask={item => {
                            desktopState.settingsOpen.set(false);
                            desktopState.selectedScheduleTask.set(item);
                            desktopOpenMainTab('schedule');
                          }}
                          onHistoryCleared={() => {
                            void run(refresh);
                          }}
                          onDone={() => {
                            setState('editorDirty', false);
                            const editedId = text(selectedBot()?.id);
                            void run(refresh).then(() => {
                              if (alive() && editedId && !app.bots().some(b => text(b.id) === editedId)) {
                                setState('selectedId', null);
                              }
                            });
                          }}
                        />
                      </If>
                    )}
                  >
                    <BotEditor
                      bot={undefined}
                      active={desktopState.settingsOpen()}
                      headerBackVisible={false}
                      defaultContext={props.directory ? { directory: props.directory } : undefined}
                      onDone={() => {
                        setState({ editorDirty: false, creating: false, selectedId: null });
                        void run(refresh);
                      }}
                    />
                  </If>
                )}
              </Each>
            </AssistantAvatarDirtyProvider>
          </DesktopNavPageProvider>
        </If>
      </View>
    </View>
  );
}

function DesktopHostsSettingsPane(props: {
  active: () => boolean;
  devicesRefreshNonce: () => number;
  onAddDevice: () => void;
  onRenameDevice: (target: DesktopRenameDeviceTarget) => void;
  onSyncConfig: (target: ConfigSyncTarget) => void;
  onEdit: (id: string) => void;
  onAddHost: () => void;
  fleetRefreshNonce: () => number;
  onConfigureAgentProfile: (target: DesktopHostProfileTarget) => void;
}) {
  const { desktopShowToast, desktopState, owner } = useDesktopWindowActions();
  const runtime = useHostRuntime();
  const isLocalWindow = () => runtime?.connectionId === 'local';
  const p = () => desktopPalette();
  const alive = createActive(undefined, false);
  const [state, setState] = createStore({ busyId: null as string | null, fleet: null as FleetSnapshot | null });
  const scopeLane = createScopeLane({ active: props.active, requireLifecycleActive: false });
  let fleetFlight = 0;

  async function loadFleet() {
    const lane = scopeLane.lane();
    if (!lane) return;
    const flight = ++fleetFlight;
    try {
      const snapshot = await fetchFleetSnapshot(lane.request);
      if (flight !== fleetFlight || !lane.current() || !alive()) return;
      setState('fleet', snapshot);
    } catch {
      // Fleet metadata is optional; failures stay silent so the page keeps loading.
    }
  }

  effect(() => {
    const active = props.active();
    const lane = scopeLane.lane();
    void props.fleetRefreshNonce();
    if (!active || !lane) return;
    untracked(() => {
      void loadFleet();
    });
  });

  // Separate this computer's own host row from outbound Relay/Direct servers so master/slave roles never mix.
  const localInstance = computed(() =>
    desktopInstanceChoices().find(conn => conn.id === 'local') ?? null,
  );
  const externalNonSshInstances = computed(() =>
    desktopInstanceChoices().filter(
      conn => conn.id !== 'local' && conn.transport !== 'ssh' && !resolveSshHostId(conn),
    ),
  );

  const scopedFleet = () => scopeLane.displayCurrent() ? state.fleet() : null;
  const remoteInstances = computed(() => scopedFleet()?.hosts.filter(host => host.source !== 'ssh') ?? []);
  const remoteSshHosts = computed(() => scopedFleet()?.hosts.filter(host => host.source === 'ssh') ?? []);

  function renderRemoteHosts(title: I18nKey, hosts: () => readonly FleetHostNode[], includeCurrent = false) {
    return (
      <View style={{ gap: 8 }}>
        <Text style={{ fontSize: 12, fontWeight: '600', color: p().mutedForeground }}>{t(title)}</Text>
        <View style={{ borderRadius: 12, borderWidth: 0.5, borderColor: desktopGlassDividerColor(), backgroundColor: desktopGlassInsetFill(), overflow: 'hidden' }}>
          <If when={includeCurrent && Boolean(runtime?.connection())}>
            {renderRemoteHost(() => scopedFleet()?.self, true, () => false)}
          </If>
          <Each of={hosts()} key={node => node.id}>
            {(node, index) => renderRemoteHost(node, false, () => includeCurrent || index() > 0)}
          </Each>
        </View>
      </View>
    );
  }

  function renderOutboundRoleCard() {
    return (
      <View
        testID="desktop-outbound-role-card"
        style={{
          borderRadius: 14,
          borderWidth: 0.5,
          borderColor: desktopColorWithAlpha(p().primary, p().dark ? 0.28 : 0.22),
          backgroundColor: desktopColorWithAlpha(p().primary, p().dark ? 0.065 : 0.045),
          paddingHorizontal: 14,
          paddingVertical: 12,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 14,
        }}
      >
        <DesktopRemoteRoleDiagram role="outbound" width={132} height={58} />
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 5,
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 999,
                backgroundColor: desktopColorWithAlpha(p().primary, p().dark ? 0.2 : 0.12),
              }}
            >
              <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: p().primary }} />
              <Text style={{ fontSize: 10.5, fontWeight: '600', color: p().primary }}>
                {t('settings.remoteInstances.topology.outbound.badge')}
              </Text>
            </View>
          </View>
          <Text style={{ fontSize: 14, fontWeight: '600', color: p().foreground }}>
            {t('settings.remoteInstances.topology.outbound.title')}
          </Text>
          <Text style={{ fontSize: 11.5, lineHeight: 16.5, color: p().mutedForeground }}>
            {t('settings.remoteInstances.topology.outbound.description')}
          </Text>
        </View>
        <If when={isLocalWindow()}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <Button
              testID="desktop-settings-add-host"
              style={desktopButtonStyle('solid', 'sm')}
              hoverStyle={desktopButtonHoverStyle('solid')}
              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
              onPress={props.onAddHost}
            >
              <Icon name="add" size={13} color={p().foreground} />
              <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                {t('desktopHostSwitcher.actions.addInstance')}
              </Text>
            </Button>
          </View>
        </If>
      </View>
    );
  }

  function renderRemoteHost(node: () => FleetHostNode | undefined, current: boolean, divider: () => boolean) {
    const label = () => node()?.name || (current ? runtime?.connection()?.label : '') || '';
    return (
      <View
        testID={`desktop-settings-instance-${current ? 'self' : node()?.id}`}
        style={{ paddingHorizontal: 14, paddingVertical: 11, borderTopWidth: divider() ? 0.5 : 0, borderTopColor: desktopGlassDividerColor(), flexDirection: 'row', alignItems: 'center', gap: 11 }}
      >
        <View style={{ width: 30, height: 30, borderRadius: 8, backgroundColor: current ? desktopGlassActiveFill() : desktopGlassInsetFill(), alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
          <Icon name={current ? 'computer' : node()?.source === 'relay' ? 'cloud' : 'server'} size={15} color={current ? p().foreground : p().mutedForeground} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>{label()}</Text>
            <If when={current}>
              <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 5, backgroundColor: desktopGlassActiveFill() }}>
                <Text style={{ fontSize: 10, fontWeight: '500', color: p().foreground }}>{t('desktopHostSwitcher.header.current')}</Text>
              </View>
            </If>
          </View>
          <DesktopHostProfileChips node={node} />
        </View>
        <If when={!current && Boolean(node())}>
          <Button
            testID={`desktop-settings-remote-desktop-${node()?.id}`}
            accessibilityLabel={t('remoteDesktop.title')}
            tooltip={t('remoteDesktop.title')}
            style={desktopIconButtonStyle('ghost', 'sm')}
            hoverStyle={desktopIconButtonHoverStyle('ghost')}
            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
            onPress={() => {
              const target = node();
              if (!target) return;
              desktopState.settingsOpen.set(false);
              openDesktopRemoteDesktopWindow({ hostId: target.id, label: label() });
            }}
          >
            <Icon name="computer" size={14} color={p().mutedForeground} />
          </Button>
        </If>
        <If when={Boolean(node())}>
          <Button
            testID={`desktop-settings-agent-profile-${node()?.id}`}
            accessibilityLabel={t('settings.remoteInstances.agentProfile.action')}
            style={desktopIconButtonStyle('ghost', 'sm')}
            hoverStyle={desktopIconButtonHoverStyle('ghost')}
            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
            onPress={() => {
              const target = node();
              if (target) props.onConfigureAgentProfile({ hostId: target.id, label: label(), source: target.source, node: target });
            }}
          >
            <Icon name="equalizer-2" size={14} color={p().mutedForeground} />
          </Button>
        </If>
        <If when={current && Boolean(runtime?.connection())}>
          <Button
            testID={`desktop-settings-sync-config-${runtime?.connectionId}`}
            accessibilityLabel={t('settings.remoteInstances.sidebar.actions.syncConfig')}
            style={desktopButtonStyle('secondary', 'sm')}
            hoverStyle={desktopButtonHoverStyle('secondary')}
            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
            onPress={() => {
              const connection = runtime?.connection();
              if (!connection) return;
              props.onSyncConfig({ connectionId: connection.id, label: label(), transport: connection.transport, sshHostId: resolveSshHostId(connection) ?? undefined });
            }}
          >
            <Icon name="arrow-left-right" size={12} color={p().mutedForeground} />
            <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>{t('settings.remoteInstances.sidebar.actions.syncConfig')}</Text>
          </Button>
        </If>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, minHeight: 0, flexDirection: 'column', backgroundColor: 'transparent' }}>
      <View
        style={{
          ...desktopHeaderBarStyle(44),
          paddingLeft: 18,
          paddingRight: 10,
        }}
      >
        <Text
          style={{
            fontSize: 14,
            fontWeight: '600',
            color: p().foreground,
            flex: 1,
            numberOfLines: 1,
            textOverflow: 'ellipsis',
          }}
        >
          {t('settings.page.remoteInstances.title')}
        </Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <DesktopSettingsCloseButton />
        </View>
      </View>

      <Scroll
        style={{ flex: 1, backgroundColor: 'transparent' }}
        contentStyle={{ paddingHorizontal: 24, paddingTop: 18, paddingBottom: 32, gap: 20, width: '100%' }}
      >
        {/* Current Host Identity Card (separated from outbound remote instances) */}
        <View style={{ gap: 8 }}>
          <Text style={{ fontSize: 12, fontWeight: '600', color: p().mutedForeground }}>
            {t('settings.remoteInstances.topology.currentHost')}
          </Text>
          <View
            testID="desktop-settings-current-host-card"
            style={{
              borderRadius: 12,
              borderWidth: 0.5,
              borderColor: desktopGlassDividerColor(),
              backgroundColor: desktopGlassInsetFill(),
              overflow: 'hidden',
            }}
          >
            <If
              when={isLocalWindow()}
              else={() => renderRemoteHost(() => scopedFleet()?.self, true, () => false)}
            >
              {() => {
                const localConn = () => localInstance();
                const selfNode = (): FleetHostNode | undefined => scopedFleet()?.self;
                const localLabel = () => selfNode()?.name || localConn()?.label || t('desktopHostSwitcher.instance.local');
                return (
                  <View
                    testID="desktop-settings-instance-local"
                    style={{
                      paddingHorizontal: 14,
                      paddingVertical: 11,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 11,
                    }}
                  >
                    <View
                      style={{
                        width: 30,
                        height: 30,
                        borderRadius: 8,
                        backgroundColor: desktopGlassActiveFill(),
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      <Icon name="computer" size={15} color={p().foreground} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                        <Text
                          style={{
                            fontSize: 13,
                            fontWeight: '500',
                            color: p().foreground,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {localLabel()}
                        </Text>
                        <View
                          style={{
                            paddingHorizontal: 6,
                            paddingVertical: 1,
                            borderRadius: 5,
                            backgroundColor: desktopGlassActiveFill(),
                          }}
                        >
                          <Text style={{ fontSize: 10, fontWeight: '500', color: p().foreground }}>
                            {t('desktopHostSwitcher.header.current')}
                          </Text>
                        </View>
                      </View>
                      <DesktopHostProfileChips testID="desktop-settings-agent-chips-local" node={selfNode} />
                    </View>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      <If when={Boolean(selfNode())}>
                        <Button
                          testID="desktop-settings-agent-profile-local"
                          accessibilityLabel={t('settings.remoteInstances.agentProfile.action')}
                          style={desktopIconButtonStyle('ghost', 'sm')}
                          hoverStyle={desktopIconButtonHoverStyle('ghost')}
                          activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                          onPress={() => {
                            const target = selfNode();
                            if (!target) return;
                            props.onConfigureAgentProfile({
                              hostId: target.id,
                              label: localLabel(),
                              source: target.source,
                              node: target,
                            });
                          }}
                        >
                          <Icon name="equalizer-2" size={14} color={p().mutedForeground} />
                        </Button>
                      </If>
                      <Button
                        testID="desktop-settings-open-window-local"
                        accessibilityLabel={t('desktopHostSwitcher.actions.openInNewWindow')}
                        style={desktopIconButtonStyle('ghost', 'sm')}
                        hoverStyle={desktopIconButtonHoverStyle('ghost')}
                        activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                        onPress={() => {
                          desktopState.settingsOpen.set(false);
                          openNewDesktopWindow({ connectionId: 'local' });
                        }}
                      >
                        <Icon name="window" size={14} color={p().mutedForeground} />
                      </Button>
                    </View>
                  </View>
                );
              }}
            </If>
          </View>
        </View>

        {/* Domain 1: Outbound — This machine connects to & controls other Yuri servers */}
        <View style={{ gap: 12 }}>
          {renderOutboundRoleCard()}

          <If
            when={isLocalWindow()}
            else={() => (
              <View style={{ gap: 12 }}>
                <If
                  when={remoteInstances().length > 0}
                  else={() => (
                    <If when={remoteSshHosts().length === 0}>
                      <View
                        style={{
                          borderRadius: 12,
                          borderWidth: 0.5,
                          borderColor: desktopGlassDividerColor(),
                          backgroundColor: desktopGlassInsetFill(),
                          paddingHorizontal: 14,
                          paddingVertical: 12,
                        }}
                      >
                        <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                          {t('settings.remoteInstances.topology.outbound.empty')}
                        </Text>
                      </View>
                    </If>
                  )}
                >
                  {renderRemoteHosts('settings.remoteInstances.topology.outbound.relayGroup', remoteInstances, false)}
                </If>
                <If when={remoteSshHosts().length > 0}>
                  {renderRemoteHosts('desktopHostSwitcher.actions.remoteSsh', remoteSshHosts, false)}
                </If>
              </View>
            )}
          >
            <View style={{ gap: 14 }}>
              <View style={{ gap: 8 }}>
                <Text style={{ fontSize: 12, fontWeight: '600', color: p().mutedForeground }}>
                  {t('settings.remoteInstances.topology.outbound.relayGroup')}
                </Text>

                <View
                  testID="desktop-settings-instances-list"
                  style={{
                    borderRadius: 12,
                    borderWidth: 0.5,
                    borderColor: desktopGlassDividerColor(),
                    backgroundColor: desktopGlassInsetFill(),
                    overflow: 'hidden',
                  }}
                >
                  <If when={externalNonSshInstances().length === 0}>
                    <View style={{ paddingHorizontal: 14, paddingVertical: 13 }}>
                      <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                        {t('settings.remoteInstances.topology.outbound.empty')}
                      </Text>
                    </View>
                  </If>

                  <Each of={externalNonSshInstances()} key={c => c.id}>
                    {(conn, idx) => {
                      const isSelected = () => runtime?.connectionId === conn().id;
                      const label = () => conn().label;
                      const isBusy = () => state.busyId() === conn().id;
                      const node = (): FleetHostNode | undefined =>
                        fleetNodeForConnection(state.fleet(), { id: conn().id, label: label() });
                      const renderProfileButton = () => (
                        <If when={Boolean(node())}>
                          <Button
                            testID={`desktop-settings-agent-profile-${conn().id}`}
                            accessibilityLabel={t('settings.remoteInstances.agentProfile.action')}
                            style={desktopIconButtonStyle('ghost', 'sm')}
                            hoverStyle={desktopIconButtonHoverStyle('ghost')}
                            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                            onPress={() => {
                              const target = node();
                              if (!target) return;
                              props.onConfigureAgentProfile({
                                hostId: target.id,
                                label: label(),
                                source: target.source,
                                node: target,
                              });
                            }}
                          >
                            <Icon name="equalizer-2" size={14} color={p().mutedForeground} />
                          </Button>
                        </If>
                      );
                      const remoteOverflowItems = (): NativeActionMenuItem[] => [
                        {
                          id: 'open-window',
                          label: t('desktopHostSwitcher.actions.openInNewWindow'),
                          icon: 'window',
                        },
                        {
                          id: 'edit',
                          label: t('desktopHostSwitcher.actions.edit'),
                          icon: 'pencil',
                        },
                        {
                          id: 'delete',
                          label: t('desktopHostSwitcher.actions.delete'),
                          icon: 'delete-bin',
                          role: 'destructive',
                          separated: true,
                          disabled: isBusy(),
                        },
                      ];

                      return (
                        <View
                          testID={`desktop-settings-instance-${conn().id}`}
                          style={{
                            paddingHorizontal: 14,
                            paddingVertical: 11,
                            borderTopWidth: idx() > 0 ? 0.5 : 0,
                            borderTopColor: desktopGlassDividerColor(),
                            flexDirection: 'row',
                            alignItems: 'center',
                            gap: 11,
                          }}
                        >
                          <View
                            style={{
                              width: 30,
                              height: 30,
                              borderRadius: 8,
                              backgroundColor: isSelected() ? desktopGlassActiveFill() : desktopGlassInsetFill(),
                              alignItems: 'center',
                              justifyContent: 'center',
                              flexShrink: 0,
                            }}
                          >
                            <Icon
                              name={conn().transport === 'relay' ? 'cloud' : 'server'}
                              size={15}
                              color={isSelected() ? p().foreground : p().mutedForeground}
                            />
                          </View>

                          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                              <Text
                                style={{
                                  fontSize: 13,
                                  fontWeight: '500',
                                  color: p().foreground,
                                  numberOfLines: 1,
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {label()}
                              </Text>
                              <If when={conn().transport === 'relay'}>
                                <View
                                  style={{
                                    paddingHorizontal: 6,
                                    paddingVertical: 1,
                                    borderRadius: 5,
                                    borderWidth: 0.5,
                                    borderColor: desktopGlassDividerColor(),
                                    backgroundColor: desktopGlassInsetFill(),
                                  }}
                                >
                                  <Text style={{ fontSize: 10, color: p().mutedForeground }}>
                                    {t('settings.remoteInstances.clientAuth.state.viaRelay')}
                                  </Text>
                                </View>
                              </If>
                              <If when={isSelected()}>
                                <View
                                  style={{
                                    paddingHorizontal: 6,
                                    paddingVertical: 1,
                                    borderRadius: 5,
                                    backgroundColor: desktopGlassActiveFill(),
                                  }}
                                >
                                  <Text style={{ fontSize: 10, fontWeight: '500', color: p().foreground }}>
                                    {t('desktopHostSwitcher.header.current')}
                                  </Text>
                                </View>
                              </If>
                            </View>
                            <If when={Boolean(conn().url) && conn().transport !== 'relay'}>
                              <Text
                                style={{
                                  fontSize: 11.5,
                                  fontFamily: 'monospace',
                                  color: p().mutedForeground,
                                  numberOfLines: 1,
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {conn().url}
                              </Text>
                            </If>
                            <DesktopHostProfileChips
                              testID={`desktop-settings-agent-chips-${conn().id}`}
                              node={node}
                            />
                          </View>

                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                            <If when={!isSelected()}>
                              <Button
                                disabled={isBusy()}
                                style={{
                                  ...desktopButtonStyle('solid', 'sm'),
                                  opacity: isBusy() ? 0.45 : 1,
                                }}
                                hoverStyle={isBusy() ? undefined : desktopButtonHoverStyle('solid')}
                                activeStyle={isBusy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                                onPress={() => {
                                  const target = conn();
                                  const targetLabel = label();
                                  const sid = resolveSshHostId(target);
                                  setState('busyId', target.id);
                                  void switchDesktopWindowConnection(target.id, owner)
                                    .catch(err => {
                                      desktopShowToast(
                                        sid
                                          ? formatSshErrorMessage(extractSshErrorCode(err))
                                          : t('desktopHostSwitcher.toast.instanceUnreachable', { host: targetLabel }),
                                        'error',
                                      );
                                    })
                                    .finally(() => { if (alive()) setState('busyId', null); });
                                }}
                              >
                                <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                                  {t('mobile.connect.connectButton')}
                                </Text>
                              </Button>
                            </If>

                            <Button
                              testID={`desktop-settings-remote-desktop-${conn().id}`}
                              accessibilityLabel={t('remoteDesktop.title')}
                              tooltip={t('remoteDesktop.title')}
                              style={desktopIconButtonStyle('ghost', 'sm')}
                              hoverStyle={desktopIconButtonHoverStyle('ghost')}
                              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                              onPress={() => {
                                const target = conn();
                                desktopState.settingsOpen.set(false);
                                openDesktopRemoteDesktopWindow({ hostId: target.id, label: label() });
                              }}
                            >
                              <Icon name="computer" size={14} color={p().mutedForeground} />
                            </Button>

                            {renderProfileButton()}
                            <Button
                              testID={`desktop-settings-sync-config-${conn().id}`}
                              accessibilityLabel={t('settings.remoteInstances.sidebar.actions.syncConfig')}
                              style={desktopButtonStyle('secondary', 'sm')}
                              hoverStyle={desktopButtonHoverStyle('secondary')}
                              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                              onPress={() => {
                                const target = conn();
                                props.onSyncConfig({
                                  connectionId: target.id,
                                  label: label(),
                                  transport: target.transport,
                                  sshHostId: resolveSshHostId(target) ?? undefined,
                                });
                              }}
                            >
                              <Icon name="arrow-left-right" size={12} color={p().mutedForeground} />
                              <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                                {t('settings.remoteInstances.sidebar.actions.syncConfig')}
                              </Text>
                            </Button>

                            <NativeActionMenuButton
                              testID={`desktop-settings-host-more-${conn().id}`}
                              title={label()}
                              accessibilityLabel={t('desktopHostSwitcher.actions.instanceActionsAria')}
                              style={desktopIconButtonStyle('ghost', 'sm')}
                              hoverStyle={desktopIconButtonHoverStyle('ghost')}
                              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                              items={remoteOverflowItems()}
                              onSelect={action => {
                                const target = conn();
                                if (action === 'open-window') {
                                  desktopState.settingsOpen.set(false);
                                  openNewDesktopWindow({ connectionId: target.id });
                                } else if (action === 'edit') {
                                  props.onEdit(target.id);
                                } else if (action === 'delete') {
                                  setState('busyId', target.id);
                                  void native('connection.remove', { id: target.id })
                                    .then(() => Promise.all([loadConnections(), syncHostPoolFromNative()]))
                                    .catch(() => {})
                                    .finally(() => { if (alive()) setState('busyId', null); });
                                }
                              }}
                            >
                              <Icon name="more" size={14} color={p().mutedForeground} />
                            </NativeActionMenuButton>
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </View>

              <DesktopSshPanel
                fleetByHostId={fleetIndexByHostId(scopedFleet())}
                onConfigureAgentProfile={(hostId, hostLabel) => {
                  const target = fleetIndexByHostId(state.fleet())[hostId];
                  if (!target) return;
                  props.onConfigureAgentProfile({
                    hostId: target.id,
                    label: hostLabel,
                    source: target.source,
                    node: target,
                  });
                }}
                onConnected={({ connectionId, openInNewWindow }) => {
                  void syncHostPoolFromNative().then(() => {
                    if (openInNewWindow) {
                      desktopState.settingsOpen.set(false);
                      openNewDesktopWindow({ connectionId });
                    } else {
                      void switchDesktopWindowConnection(connectionId, owner);
                    }
                  });
                }}
                onSyncConfig={({ connectionId, label, sshHostId }) => {
                  props.onSyncConfig({
                    connectionId,
                    label,
                    transport: 'ssh',
                    sshHostId,
                  });
                }}
              />
            </View>
          </If>
        </View>

        {/* Structural separation between Outbound (I connect to others) and Inbound (Others connect to me) */}
        <View
          accessible={false}
          style={{
            height: 0.5,
            backgroundColor: desktopGlassDividerColor(),
            marginVertical: 2,
          }}
        />

        {/* Domain 2: Inbound — Share this server with external devices */}
        <View style={{ gap: 14 }}>
          <DesktopConnectedDevicesSection
            active={props.active}
            refreshNonce={props.devicesRefreshNonce}
            onAddDevice={props.onAddDevice}
            onRenameDevice={props.onRenameDevice}
            roleBanner
          />

          <DesktopRemoteDesktopSection active={props.active} />
        </View>
      </Scroll>
    </View>
  );
}
