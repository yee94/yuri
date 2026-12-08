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
import { DesktopNavPageProvider } from './navigation-page';
import { native } from './runtime';
import { SETTINGS_ENTRIES, SettingsPage, type SettingsPageID, type SettingsRoute } from './settings';
import type { SettingsCollectionNavigation } from './settings-collections';
import { SettingsCompactPaneProvider } from './settings-controls';
import { SettingsQuotaCredentialsPage } from './settings-quota-credentials';
import type { QuotaCredentialProvider } from './settings-quota-credentials-core';
import { prepareCollectionSearchTarget, searchSettingsFields, type SettingsSearchItem } from './settings-search-core';
import { app, loadConnections, refresh, run } from './state';
import { DesktopSshPanel } from './desktop-ssh-panel';
import { openNewDesktopWindow, switchDesktopWindowConnection, syncHostPoolFromNative } from './desktop-window-manager';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_CLOSE_ACTIVE_STYLE,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DESKTOP_SPLIT_HANDLE_CLASS,
  DESKTOP_SPLIT_THUMB_CLASS,
  DesktopModalOverlay,
  DesktopSpinner,
  desktopCloseButtonHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import { desktopCurrentDirectory, desktopOpenMainTab, desktopState } from './desktop-state';
import {
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopPalette,
} from './desktop-theme';
import {
  DesktopShortcutKbd,
  desktopShortcutCaptureActive,
} from './desktop-shortcuts';
import {
  DESKTOP_UNASSIGNED_SHORTCUT,
  applyDesktopShortcutBinding,
  desktopShortcutCombosConflict,
  desktopShortcutOverrides,
  findDesktopShortcutConflicts,
  formatDesktopShortcutDisplay,
  getCustomizableDesktopShortcutActions,
  getEffectiveDesktopShortcutCombos,
  isDesktopShortcutCustomized,
  normalizeDesktopCombo,
  nshKeyEventToShortcutCombo,
  resetAllDesktopShortcutBindings,
  resetDesktopShortcutBinding,
  type DesktopShortcutAction,
  type DesktopShortcutCombo,
} from './desktop-shortcut-registry';

type DesktopSettingsGroupID = 'personalization' | 'workspace' | 'opencode' | 'content' | 'system';
type DesktopSettingsNavID = SettingsPageID | 'shortcuts';
type DesktopSettingsNavEntry = {
  page: DesktopSettingsNavID;
  title: I18nKey;
  group: DesktopSettingsGroupID;
  icon: Parameters<typeof Icon>[0]['name'];
};

const GROUP_ORDER: ReadonlyArray<readonly [DesktopSettingsGroupID, I18nKey]> = [
  ['personalization', 'settings.view.navigation.groups.personalization'],
  ['workspace', 'settings.view.navigation.groups.workspace'],
  ['opencode', 'settings.view.navigation.groups.opencode'],
  ['content', 'settings.view.navigation.groups.content'],
  ['system', 'settings.view.navigation.groups.system'],
];

const DESKTOP_SETTINGS_ENTRIES: readonly DesktopSettingsNavEntry[] = (() => {
  const result: DesktopSettingsNavEntry[] = [];
  for (const entry of SETTINGS_ENTRIES) {
    if (entry.page === 'usage-insights' || entry.page === 'instances' || entry.group === 'connection') {
      continue;
    }
    result.push({
      page: entry.page,
      title: entry.title,
      group: entry.group,
      icon: entry.icon,
    });
    if (entry.page === 'summary-ai') {
      result.push({
        page: 'shortcuts',
        title: 'settings.page.shortcuts.title',
        group: 'personalization',
        icon: 'command',
      });
    }
    if (entry.page === 'git') {
      result.push({
        page: 'instances',
        title: 'settings.page.remoteInstances.title',
        group: 'workspace',
        icon: 'server',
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
  'mcp',
  'agents',
  'commands',
  'skills.installed',
  'plugins',
  'providers',
  'projects',
  'usage',
  'magic-prompts',
]);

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
  const [shell, setShell] = createStore({ navWidth: 216 });

  return (
    <DesktopModalOverlay
      testID="desktop-settings-window"
      open={() => desktopState.settingsOpen()}
      onClose={() => desktopState.settingsOpen.set(false)}
      zIndex={80}
      padding={28}
    >
      {() => (
        <Each of={[desktopSettingsConnectionKey()]} key={k => k}>
          {() => (
            <DesktopSettingsWindowBody
              navWidth={shell.navWidth}
              setNavWidth={next => setShell('navWidth', next)}
            />
          )}
        </Each>
      )}
    </DesktopModalOverlay>
  );
}

function DesktopSettingsWindowBody(props: {
  navWidth: () => number;
  setNavWidth: (next: number) => void;
}) {
  const p = () => desktopPalette();
  const lane = createScopeLane({ active: () => desktopState.settingsOpen(), requireLifecycleActive: false });
  const alive = createActive(undefined, false);
  const [ui, setUi] = createStore({
    search: '',
    reloading: false,
    editingConnectionId: null as string | null,
    quotaCredentialsTarget: null as QuotaCredentialsTarget | null,
    shortcutsActive: false,
    collectionNav: { blocked: false, back: () => undefined } as SettingsCollectionNavigation,
  });

  const activeRoute = () => desktopState.settingsRoute();
  const directory = () => desktopCurrentDirectory(app.projects());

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
    return searchSettingsFields(q, t, DESKTOP_PAGE_TITLE).slice(0, 16);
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
  const isCustomDesktopPane = () =>
    ui.shortcutsActive() || activeRoute().page === 'instances' || activeRoute().page === 'assistants';
  const isMasterDetailPage = () => !isCustomDesktopPane() && MASTER_DETAIL_PAGES.has(activeRoute().page);
  const isSubOverlayOpen = () => ui.editingConnectionId() !== null || ui.quotaCredentialsTarget() !== null;

  function clearMasterDetailSelection() {
    const r = activeRoute();
    desktopState.settingsRoute.set({ page: r.page, directory: r.directory ?? directory() });
  }

  function handleManageQuotaCredentials(provider: QuotaCredentialProvider, providerName: string, dir?: string) {
    setUi('quotaCredentialsTarget', { provider, providerName, directory: dir ?? directory() });
  }

  function handleBack() {
    const r = activeRoute();
    if (r.entity || r.create) {
      desktopState.settingsRoute.set({ page: r.page, directory: r.directory ?? directory() });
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

  async function reloadOpenCode() {
    if (ui.reloading()) return;
    const currentLane = lane.lane();
    if (!currentLane?.current()) return;
    setUi('reloading', true);
    try {
      await run(async () => {
        await currentLane.request('/api/config/reload', 'POST', {});
        if (!currentLane.current()) return;
        await refresh();
      });
    } finally {
      if (alive()) setUi('reloading', false);
    }
  }

  return (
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
                backgroundColor: p().dark ? 'rgba(0, 0, 0, 0.16)' : 'rgba(0, 0, 0, 0.025)',
                borderRightWidth: 0.5,
                borderRightColor: desktopGlassDividerColor(),
                flexDirection: 'column',
              }}
            >
          <View style={{ padding: 12, borderBottomWidth: 0.5, borderBottomColor: desktopGlassDividerColor() }}>
            <View
              style={{
                height: 32,
                borderRadius: 9,
                borderWidth: 0,
                backgroundColor: desktopGlassInsetFill(),
                paddingHorizontal: 9,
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
                  style={{ width: 20, height: 20, borderRadius: 4, alignItems: 'center', justifyContent: 'center', ...DESKTOP_BTN_TRANSITION }}
                  hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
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
                          directory: directory(),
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
                              backgroundColor: selected() ? desktopGlassActiveFill() : 'transparent',
                              ...DESKTOP_BTN_TRANSITION,
                            }}
                            hoverStyle={{ backgroundColor: selected() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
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
                                directory: directory(),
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
                                color: selected() ? p().selectionForeground : p().sidebarInk,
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

          <View style={{ padding: 10, borderTopWidth: 0.5, borderTopColor: desktopGlassDividerColor() }}>
              <Button
                disabled={ui.reloading()}
                style={{
                  height: 32,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  backgroundColor: 'transparent',
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'flex-start',
                  gap: 8,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                activeStyle={{ backgroundColor: desktopGlassActiveFill() }}
                onPress={() => { void reloadOpenCode(); }}
              >
                <DesktopSpinner name="restart" size={14} color={p().mutedForeground} spinning={ui.reloading()} />
                <Text style={{ fontSize: 12, fontWeight: '600', color: p().foreground }}>
                  {ui.reloading() ? t('common.loading') : t('settings.view.actions.reloadOpenCode')}
                </Text>
              </Button>
          </View>
        </View>
          </ResizablePanel>

          {/* Right Content Pane (Electron shadow-none with floating top-right close button) */}
          <ResizablePanel minSize={360}>
            <View style={{ flex: 1, position: 'relative', flexDirection: 'column', backgroundColor: 'transparent' }}>
              <Button
                testID="desktop-settings-close"
                accessibilityLabel={t('mobile.surface.closeAria')}
                style={{
                  position: 'absolute',
                  top: 8,
                  right: 8,
                  zIndex: 20,
                  width: 28,
                  height: 28,
                  borderRadius: 8,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...desktopSpringTransition(460, 26),
                }}
                hoverStyle={desktopCloseButtonHoverStyle(true)}
                activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
                onPress={() => desktopState.settingsOpen.set(false)}
              >
                <Icon name="close" size={16} color={p().mutedForeground} />
              </Button>

              <View style={{ flex: 1, minHeight: 0, flexDirection: 'column' }}>
                <If when={ui.editingConnectionId() !== null}>
                  <Each of={ui.editingConnectionId() ? [ui.editingConnectionId()!] : []} key={id => id}>
                    {idAccessor => (
                      <DesktopNavPageProvider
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
                      <DesktopNavPageProvider backTestID="desktop-settings-quota-back">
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
                  <DesktopHostsSettingsPane
                    onEdit={id => setUi('editingConnectionId', id)}
                    onAddHost={() => {
                      desktopState.settingsOpen.set(false);
                      desktopState.addConnectionDialogOpen.set(true);
                    }}
                  />
                </If>
                <If when={!isSubOverlayOpen() && !ui.shortcutsActive() && activeRoute().page === 'assistants'}>
                  <DesktopAssistantsSettingsPane directory={directory()} route={activeRoute} />
                </If>
                <If when={!isSubOverlayOpen() && isMasterDetailPage()}>
                  <DesktopSettingsMasterDetailLayout
                    route={activeRoute}
                    directory={directory}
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
                  <If when={isSubEntity()}>
                    <View
                      testID="desktop-settings-subentity-bar"
                      style={{
                        height: 36,
                        paddingLeft: 20,
                        paddingRight: 44,
                        borderBottomWidth: 0.5,
                        borderBottomColor: desktopGlassDividerColor(),
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 8,
                        flexShrink: 0,
                      }}
                    >
                      <Button
                        testID="desktop-settings-back"
                        accessibilityLabel={t('header.actions.backAria')}
                        style={{
                          height: 26,
                          paddingHorizontal: 8,
                          borderRadius: 6,
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 4,
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                        activeStyle={{ backgroundColor: desktopGlassActiveFill() }}
                        onPress={handleBreadcrumbBack}
                      >
                        <Icon name="arrow-left-s" size={15} color={p().foreground} />
                        <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                          {t('header.actions.backAria')}
                        </Text>
                      </Button>
                      <Text style={{ fontSize: 12, color: p().mutedForeground }}>/</Text>
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: '500',
                          color: p().mutedForeground,
                          flex: 1,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {DESKTOP_PAGE_TITLE(activeRoute().page)}
                        {activeRoute().entity ? ` · ${activeRoute().entity}` : ''}
                      </Text>
                    </View>
                  </If>
                  <View style={{ flex: 1, minHeight: 0 }}>
                    <DesktopNavPageProvider suppressBack>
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
                            directory={route().directory ?? directory()}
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
  );
}

function DesktopSettingsMasterDetailLayout(props: {
  route: () => SettingsRoute;
  directory: () => string | undefined;
  onOpen: (route: SettingsRoute) => void;
  onClearDetail: () => void;
  onCollectionNavigation: (navigation: SettingsCollectionNavigation) => void;
  onConnect: () => void;
  onEditConnection: (id: string) => void;
  onManageQuotaCredentials: (provider: QuotaCredentialProvider, providerName: string, directory?: string) => void;
}) {
  const p = () => desktopPalette();
  const page = () => props.route().page;
  const resolvedDirectory = () => props.route().directory ?? props.directory();
  const hasDetail = () => {
    const r = props.route();
    return Boolean(
      r.entity ||
      r.create ||
      (r.page === 'magic-prompts' && r.target) ||
      prepareCollectionSearchTarget(r.page, r.target),
    );
  };
  const pageIcon = () => DESKTOP_SETTINGS_ENTRIES.find(e => e.page === page())?.icon ?? 'folder';
  const emptyHint = () => MASTER_DETAIL_EMPTY_HINTS[page()];

  return (
    <View
      testID={`desktop-settings-master-detail-${page()}`}
      style={{ flex: 1, minHeight: 0, flexDirection: 'row', backgroundColor: 'transparent' }}
    >
      {/* Left 248px persistent entity list + directory picker + create button */}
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
        <DesktopNavPageProvider suppressBack>
          <SettingsCompactPaneProvider value={true}>
            <Each
              of={[`${page()}:${resolvedDirectory() ?? ''}`]}
              key={k => k}
            >
              {() => (
                <SettingsPage
                  page={page()}
                  directory={resolvedDirectory()}
                  target={page() === 'usage' && props.route().target === 'usage.magpie' ? props.route().target : undefined}
                  selectedEntity={props.route().entity}
                  retention={retentionController()}
                  active
                  onOpen={next => props.onOpen(next)}
                  onBack={props.onClearDetail}
                  onCollectionDirectory={(nextDir, nextRoute) =>
                    props.onOpen({ ...nextRoute, directory: nextDir })
                  }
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
          )}
        >
          <DesktopNavPageProvider suppressBack>
            <Each
              of={hasDetail() ? [props.route()] : []}
              key={r => `${r.page}:${r.entity ?? ''}:${r.create ? '1' : '0'}:${r.directory ?? ''}:${r.target ?? ''}`}
            >
              {route => (
                <SettingsPage
                  page={route().page}
                  entity={route().entity}
                  create={route().create}
                  target={route().target}
                  collectionDraft={route().collectionDraft}
                  directory={route().directory ?? props.directory()}
                  retention={retentionController()}
                  active
                  onOpen={next => props.onOpen(next)}
                  onBack={props.onClearDetail}
                  onCollectionNavigation={props.onCollectionNavigation}
                  onCollectionDirectory={(nextDir, nextRoute) =>
                    props.onOpen({ ...nextRoute, directory: nextDir })
                  }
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

  const actions = getCustomizableDesktopShortcutActions();

  const labelOf = (action: DesktopShortcutAction): string => {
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
    customized: boolean;
    conflictLabels: string[];
    searchText: string;
  };

  const rows = computed<ShortcutRowModel[]>(() => {
    const overrides = desktopShortcutOverrides();
    return actions.map(action => {
      const combos = [...getEffectiveDesktopShortcutCombos(action, overrides)].filter(Boolean);
      const conflicts = new Map<string, DesktopShortcutAction>();
      for (const combo of combos) {
        for (const other of findDesktopShortcutConflicts(action, combo, overrides)) {
          conflicts.set(other.id, other);
        }
      }
      const label = labelOf(action);
      return {
        action,
        label,
        combos,
        customized: isDesktopShortcutCustomized(action, overrides),
        conflictLabels: [...conflicts.values()].map(labelOf),
        searchText: [label, action.label, action.id, ...combos.map(shortcutComboSearchText)]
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

  const hasOverrides = computed(() => Object.keys(desktopShortcutOverrides()).length > 0);
  const searchActive = computed(() => state.query().length > 0 || state.recorded() !== null);

  function stopRecording() {
    setState({ recording: false, recorded: null });
  }

  function clearSearch() {
    setState({ query: '', recorded: null, recording: false });
  }

  function saveEditing() {
    const cur = state.editing();
    if (!cur?.draft) return;
    const target = actions.find(a => a.id === cur.id);
    if (!target) return;
    applyDesktopShortcutBinding(target, cur.draft, cur.index);
    setState('editing', null);
  }

  return (
    <Scroll
      testID="desktop-settings-shortcuts-pane"
      style={{ flex: 1, backgroundColor: 'transparent' }}
      contentStyle={{ paddingHorizontal: 28, paddingTop: 22, paddingBottom: 32, gap: 16, width: '100%' }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, paddingRight: 28 }}>
        <View style={{ gap: 4, flex: 1, minWidth: 0 }}>
          <Text style={{ fontSize: 18, fontWeight: '600', color: p().foreground }}>
            {t('settings.yuri.keyboardShortcuts.title')}
          </Text>
          <Text style={{ fontSize: 13, color: p().mutedForeground }}>
            {t('settings.yuri.keyboardShortcuts.tooltip')}
          </Text>
        </View>
        <Button
          testID="desktop-shortcuts-reset-all"
          disabled={!hasOverrides()}
          style={{
            height: 28,
            paddingHorizontal: 10,
            borderRadius: 8,
            backgroundColor: desktopGlassInsetFill(),
            alignItems: 'center',
            justifyContent: 'center',
            opacity: hasOverrides() ? 1 : 0.45,
            flexShrink: 0,
            ...DESKTOP_BTN_TRANSITION,
          }}
          hoverStyle={hasOverrides() ? { backgroundColor: desktopGlassHoverFill() } : undefined}
          onPress={() => {
            resetAllDesktopShortcutBindings();
            setState('editing', null);
          }}
        >
          <Text style={{ fontSize: 12, color: p().foreground }}>
            {t('settings.yuri.keyboardShortcuts.actions.resetAll')}
          </Text>
        </Button>
      </View>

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
              style={{
                width: 24,
                height: 24,
                borderRadius: 6,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={clearSearch}
            >
              <Icon name="close" size={13} color={p().mutedForeground} />
            </Button>
          </If>
          <Button
            testID="desktop-shortcuts-record-toggle"
            accessibilityLabel={t('settings.yuri.keyboardShortcuts.search.recordKeys')}
            style={{
              width: 26,
              height: 26,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: state.recording() ? desktopGlassActiveFill() : 'transparent',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: state.recording() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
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
              const draftConflicts = () => {
                const d = draft();
                if (!d) return [];
                return findDesktopShortcutConflicts(row().action, d, desktopShortcutOverrides()).map(labelOf);
              };
              const canSave = () => {
                const cur = state.editing();
                if (!cur || cur.id !== row().action.id || !cur.draft) return false;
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
                              style={{
                                width: 24,
                                height: 24,
                                borderRadius: 6,
                                alignItems: 'center',
                                justifyContent: 'center',
                                ...DESKTOP_BTN_TRANSITION,
                              }}
                              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                              onPress={() => resetDesktopShortcutBinding(row().action.id)}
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
                                  height: 26,
                                  paddingHorizontal: 8,
                                  borderRadius: 7,
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  ...DESKTOP_BTN_TRANSITION,
                                }}
                                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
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
                                      minHeight: 26,
                                      paddingHorizontal: 6,
                                      paddingVertical: 3,
                                      borderRadius: 7,
                                      alignItems: 'center',
                                      justifyContent: 'center',
                                      ...DESKTOP_BTN_TRANSITION,
                                    }}
                                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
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
                            height: 26,
                            paddingHorizontal: 9,
                            borderRadius: 7,
                            backgroundColor: p().buttonSolid,
                            alignItems: 'center',
                            justifyContent: 'center',
                            opacity: canSave() ? 1 : 0.45,
                            ...DESKTOP_BTN_TRANSITION,
                          }}
                          hoverStyle={canSave() ? { backgroundColor: p().buttonSolidHover } : undefined}
                          onPress={saveEditing}
                        >
                          <Text style={{ fontSize: 11.5, color: p().foreground }}>
                            {draftConflicts().length > 0
                              ? t('settings.yuri.keyboardShortcuts.actions.overwrite')
                              : t('settings.common.actions.saveChanges')}
                          </Text>
                        </Button>
                        <Button
                          testID={`desktop-shortcut-unassign-${row().action.id}`}
                          accessibilityLabel={t('settings.yuri.keyboardShortcuts.actions.unassign')}
                          style={{
                            width: 24,
                            height: 24,
                            borderRadius: 6,
                            alignItems: 'center',
                            justifyContent: 'center',
                            ...DESKTOP_BTN_TRANSITION,
                          }}
                          hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                          onPress={() => {
                            const idxNow = state.editing()?.index ?? 0;
                            applyDesktopShortcutBinding(row().action, DESKTOP_UNASSIGNED_SHORTCUT, idxNow);
                            setState('editing', null);
                          }}
                        >
                          <Icon name="delete-bin" size={13} color={p().mutedForeground} />
                        </Button>
                        <Button
                          testID={`desktop-shortcut-cancel-${row().action.id}`}
                          accessibilityLabel={t('settings.common.actions.cancel')}
                          style={{
                            width: 24,
                            height: 24,
                            borderRadius: 6,
                            alignItems: 'center',
                            justifyContent: 'center',
                            ...DESKTOP_BTN_TRANSITION,
                          }}
                          hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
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
  );
}

function DesktopAssistantsSettingsPane(props: {
  directory?: string;
  route: () => SettingsRoute;
}) {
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
            height: 44,
            paddingHorizontal: 12,
            borderBottomWidth: 0.5,
            borderBottomColor: desktopGlassDividerColor(),
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground, flex: 1, numberOfLines: 1 }}>
            {t('settings.page.assistants.title')}
          </Text>
          <Button
            testID="desktop-settings-assistant-add"
            accessibilityLabel={t('assistants.settings.create')}
            style={{
              width: 26,
              height: 26,
              borderRadius: 6,
              backgroundColor: state.creating() ? p().selection : p().buttonSolid,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().buttonSolidHover }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={requestCreate}
          >
            <Icon name="add" size={14} color={p().foreground} />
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
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 }}>
              <Text style={{ fontSize: 13, color: p().mutedForeground }}>
                {t('assistants.onboarding.title')}
              </Text>
              <Button
                style={{
                  height: 32,
                  paddingHorizontal: 14,
                  borderRadius: 8,
                  backgroundColor: p().buttonSolid,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={requestCreate}
              >
                <Icon name="add" size={14} color={p().foreground} />
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                  {t('assistants.onboarding.action')}
                </Text>
              </Button>
            </View>
          )}
        >
          <DesktopNavPageProvider suppressBack>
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
  onEdit: (id: string) => void;
  onAddHost: () => void;
}) {
  const p = () => desktopPalette();
  const alive = createActive(undefined, false);
  const [state, setState] = createStore({ busyId: null as string | null });

  return (
    <Scroll
      style={{ flex: 1, backgroundColor: 'transparent' }}
      contentStyle={{ paddingHorizontal: 28, paddingTop: 22, paddingBottom: 32, gap: 18, width: '100%' }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingRight: 32 }}>
        <View style={{ gap: 4 }}>
          <Text style={{ fontSize: 18, fontWeight: '600', color: p().foreground }}>
            {t('desktopHostSwitcher.title')}
          </Text>
          <Text style={{ fontSize: 13, color: p().mutedForeground }}>
            {t('desktopHostSwitcher.description')}
          </Text>
        </View>
        <Button
          testID="desktop-settings-add-host"
          style={{
            height: 32,
            paddingHorizontal: 12,
            borderRadius: 8,
            backgroundColor: p().buttonSolid,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
            ...DESKTOP_BTN_TRANSITION,
          }}
          hoverStyle={{ backgroundColor: p().buttonSolidHover }}
          activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
          onPress={props.onAddHost}
        >
          <Icon name="add" size={14} color={p().foreground} />
          <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
            {t('desktopHostSwitcher.actions.addInstance')}
          </Text>
        </Button>
      </View>

      <View
        style={{
          borderRadius: 12,
          borderWidth: 0.5,
          borderColor: desktopGlassDividerColor(),
          backgroundColor: desktopGlassInsetFill(),
          overflow: 'hidden',
        }}
      >
        <Each of={app.connections()} key={c => c.id}>
          {(conn, idx) => {
            const isSelected = () => app.connection()?.id === conn().id;
            const isLocal = () => conn().id === 'local';
            const isBusy = () => state.busyId() === conn().id;
            return (
              <View
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 12,
                  borderTopWidth: idx() > 0 ? 0.5 : 0,
                  borderTopColor: desktopGlassDividerColor(),
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 12,
                }}
              >
                <View
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: 8,
                    backgroundColor: isSelected() ? desktopGlassActiveFill() : desktopGlassInsetFill(),
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Icon
                    name={
                      isLocal()
                        ? 'computer'
                        : conn().transport === 'ssh'
                          ? 'terminal-box'
                          : conn().transport === 'relay'
                            ? 'cloud'
                            : 'server'
                    }
                    size={16}
                    color={isSelected() ? p().foreground : p().mutedForeground}
                  />
                </View>

                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                      {isLocal() ? t('desktopHostSwitcher.instance.local') : conn().label}
                    </Text>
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
                  <Text style={{ fontSize: 11, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                    {conn().url}
                  </Text>
                </View>

                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <If when={!isSelected()}>
                    <Button
                      disabled={isBusy()}
                      style={{
                        height: 28,
                        paddingHorizontal: 10,
                        borderRadius: 6,
                        backgroundColor: p().buttonSolid,
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                      onPress={() => {
                        setState('busyId', conn().id);
                        void switchDesktopWindowConnection(conn().id)
                          .finally(() => { if (alive()) setState('busyId', null); });
                      }}
                    >
                      <Text style={{ fontSize: 12, color: p().foreground }}>
                        {t('mobile.connect.connectButton')}
                      </Text>
                    </Button>
                  </If>
                  <Button
                    testID={`desktop-settings-open-window-${conn().id}`}
                    accessibilityLabel={t('desktopHostSwitcher.actions.openInNewWindow')}
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 6,
                      alignItems: 'center',
                      justifyContent: 'center',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                    onPress={() => {
                      desktopState.settingsOpen.set(false);
                      openNewDesktopWindow({ connectionId: conn().id });
                    }}
                  >
                    <Icon name="external-link" size={14} color={p().mutedForeground} />
                  </Button>
                  <If when={!isLocal() && conn().transport !== 'ssh'}>
                    <Button
                      style={{
                        width: 28,
                        height: 28,
                        borderRadius: 6,
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      onPress={() => props.onEdit(conn().id)}
                    >
                      <Icon name="pencil" size={14} color={p().mutedForeground} />
                    </Button>
                    <Button
                      disabled={isBusy()}
                      style={{
                        width: 28,
                        height: 28,
                        borderRadius: 6,
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      onPress={() => {
                        setState('busyId', conn().id);
                        void native('connection.remove', { id: conn().id })
                          .then(() => Promise.all([loadConnections(), syncHostPoolFromNative()]))
                          .catch(() => {})
                          .finally(() => { if (alive()) setState('busyId', null); });
                      }}
                    >
                      <Icon name="delete-bin" size={14} color={p().error} />
                    </Button>
                  </If>
                </View>
              </View>
            );
          }}
        </Each>
      </View>

      <DesktopSshPanel
        onConnected={({ connectionId, openInNewWindow }) => {
          void syncHostPoolFromNative().then(() => {
            if (openInNewWindow) {
              desktopState.settingsOpen.set(false);
              openNewDesktopWindow({ connectionId });
            } else {
              void switchDesktopWindowConnection(connectionId);
            }
          });
        }}
      />
    </Scroll>
  );
}
