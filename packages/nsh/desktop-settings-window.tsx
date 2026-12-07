import { computed, effect, keymap, Scroll, signal, Text, untracked, View } from 'nsh';
import { AlertDialog, Button, Input, ResizablePanel, ResizablePanelGroup } from 'nsh/base';
import { retentionController } from './app-navigation';
import { AssistantAvatarDirtyProvider } from './assistants-avatar';
import { AssistantAvatar } from './assistants-avatar-live';
import { AssistantDetails } from './assistants-details';
import { NativeConnectionEditor } from './connection-editor';
import { BotEditor } from './features';
import { Icon } from './Icon';
import { t } from './i18n';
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
import { app, captureHostRequest, loadConnections, refresh, run, switchConnection } from './state';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DESKTOP_SPLIT_HANDLE_CLASS,
  DESKTOP_SPLIT_THUMB_CLASS,
  DesktopModalOverlay,
  DesktopSpinner,
} from './desktop-motion';
import { desktopCurrentDirectory, desktopOpenMainTab, desktopState } from './desktop-state';
import {
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassKbdStyle,
  desktopGlassModalStyle,
  desktopPalette,
} from './desktop-theme';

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

export function DesktopSettingsWindow() {
  const p = () => desktopPalette();
  const search = signal('');
  const reloading = signal(false);
  const editingConnectionId = signal<string | null>(null);
  const quotaCredentialsTarget = signal<QuotaCredentialsTarget | null>(null);
  const shortcutsActive = signal(false);
  const collectionNav = signal<SettingsCollectionNavigation>({ blocked: false, back: () => undefined });
  const navWidth = signal(216);

  const activeRoute = () => desktopState.settingsRoute();
  const directory = () => desktopCurrentDirectory(app.projects());

  effect(() => {
    if (!desktopState.settingsOpen()) {
      untracked(() => {
        search.set('');
        editingConnectionId.set(null);
        quotaCredentialsTarget.set(null);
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
      shortcutsActive.set(false);
      collectionNav.set({ blocked: false, back: () => undefined });
    });
  });

  const fieldMatches = computed(() => {
    const q = search().trim();
    if (!q) return [];
    return searchSettingsFields(q, t, DESKTOP_PAGE_TITLE).slice(0, 16);
  });

  const filteredGroups = computed(() => {
    const q = search().trim().toLowerCase();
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
    shortcutsActive() || activeRoute().page === 'instances' || activeRoute().page === 'assistants';
  const isMasterDetailPage = () => !isCustomDesktopPane() && MASTER_DETAIL_PAGES.has(activeRoute().page);
  const isSubOverlayOpen = () => editingConnectionId() !== null || quotaCredentialsTarget() !== null;

  function clearMasterDetailSelection() {
    const r = activeRoute();
    desktopState.settingsRoute.set({ page: r.page, directory: r.directory ?? directory() });
  }

  function handleManageQuotaCredentials(provider: QuotaCredentialProvider, providerName: string, dir?: string) {
    quotaCredentialsTarget.set({ provider, providerName, directory: dir ?? directory() });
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
    const nav = collectionNav();
    if (nav.blocked) {
      nav.back();
      return;
    }
    handleBack();
  }

  async function reloadOpenCode() {
    if (reloading()) return;
    reloading.set(true);
    try {
      const req = captureHostRequest();
      await run(async () => {
        await req('/api/config/reload', 'POST', {});
        await refresh();
      });
    } finally {
      reloading.set(false);
    }
  }

  return (
    <DesktopModalOverlay
      testID="desktop-settings-window"
      open={() => desktopState.settingsOpen()}
      onClose={() => desktopState.settingsOpen.set(false)}
      zIndex={80}
      padding={28}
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
            size={navWidth()}
            minSize={176}
            maxSize={280}
            fixed
            onResize={e => {
              const next = Math.round(e.size);
              if (next !== untracked(navWidth)) navWidth.set(next);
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
                value={search()}
                onChange={e => search.set(e.value)}
                placeholder={t('settings.view.search.placeholder')}
                style={{ flex: 1, fontSize: 12, color: p().foreground }}
              />
              <If when={search().length > 0}>
                <Button
                  accessibilityLabel={t('settings.view.search.clear')}
                  style={{ width: 20, height: 20, borderRadius: 4, alignItems: 'center', justifyContent: 'center', ...DESKTOP_BTN_TRANSITION }}
                  hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                  onPress={() => search.set('')}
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
                        editingConnectionId.set(null);
                        quotaCredentialsTarget.set(null);
                        shortcutsActive.set(false);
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
                            ? shortcutsActive()
                            : !shortcutsActive() && activeRoute().page === item().page;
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
                              editingConnectionId.set(null);
                              quotaCredentialsTarget.set(null);
                              if (item().page === 'shortcuts') {
                                shortcutsActive.set(true);
                                return;
                              }
                              shortcutsActive.set(false);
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
                disabled={reloading()}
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
                <DesktopSpinner name="restart" size={14} color={p().mutedForeground} spinning={reloading()} />
                <Text style={{ fontSize: 12, fontWeight: '600', color: p().foreground }}>
                  {reloading() ? t('common.loading') : t('settings.view.actions.reloadOpenCode')}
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
                  borderRadius: 6,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                activeStyle={{ backgroundColor: desktopGlassActiveFill() }}
                onPress={() => desktopState.settingsOpen.set(false)}
              >
                <Icon name="close" size={16} color={p().mutedForeground} />
              </Button>

              <View style={{ flex: 1, minHeight: 0, flexDirection: 'column' }}>
                <If when={editingConnectionId() !== null}>
                  <Each of={editingConnectionId() ? [editingConnectionId()!] : []} key={id => id}>
                    {idAccessor => (
                      <DesktopNavPageProvider
                        onPop={() => editingConnectionId.set(null)}
                        backTestID="desktop-settings-connection-back"
                      >
                        <NativeConnectionEditor
                          id={idAccessor()}
                          active
                          current={() => desktopState.settingsOpen()}
                          onCancel={() => editingConnectionId.set(null)}
                          onSaved={snapshot => {
                            app.connections.set(snapshot.connections);
                            editingConnectionId.set(null);
                          }}
                        />
                      </DesktopNavPageProvider>
                    )}
                  </Each>
                </If>
                <If when={editingConnectionId() === null && quotaCredentialsTarget() !== null}>
                  <Each
                    of={quotaCredentialsTarget() ? [quotaCredentialsTarget()!] : []}
                    key={target => `${target.provider}:${target.directory ?? ''}`}
                  >
                    {targetAccessor => (
                      <DesktopNavPageProvider backTestID="desktop-settings-quota-back">
                        <SettingsQuotaCredentialsPage
                          providerId={targetAccessor().provider}
                          providerName={targetAccessor().providerName}
                          directory={targetAccessor().directory}
                          active={desktopState.settingsOpen()}
                          onBack={() => quotaCredentialsTarget.set(null)}
                        />
                      </DesktopNavPageProvider>
                    )}
                  </Each>
                </If>
                <If when={!isSubOverlayOpen() && shortcutsActive()}>
                  <DesktopShortcutsSettingsPane />
                </If>
                <If when={!isSubOverlayOpen() && !shortcutsActive() && activeRoute().page === 'instances'}>
                  <DesktopHostsSettingsPane
                    onEdit={id => editingConnectionId.set(id)}
                    onAddHost={() => {
                      desktopState.settingsOpen.set(false);
                      desktopState.addConnectionDialogOpen.set(true);
                    }}
                  />
                </If>
                <If when={!isSubOverlayOpen() && !shortcutsActive() && activeRoute().page === 'assistants'}>
                  <DesktopAssistantsSettingsPane directory={directory()} route={activeRoute} />
                </If>
                <If when={!isSubOverlayOpen() && isMasterDetailPage()}>
                  <DesktopSettingsMasterDetailLayout
                    route={activeRoute}
                    directory={directory}
                    onOpen={next => desktopState.settingsRoute.set(next)}
                    onClearDetail={clearMasterDetailSelection}
                    onCollectionNavigation={next => collectionNav.set(next)}
                    onConnect={() => {
                      desktopState.settingsOpen.set(false);
                      desktopState.addConnectionDialogOpen.set(true);
                    }}
                    onEditConnection={id => editingConnectionId.set(id)}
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
                            onCollectionNavigation={next => collectionNav.set(next)}
                            onConnect={() => {
                              desktopState.settingsOpen.set(false);
                              desktopState.addConnectionDialogOpen.set(true);
                            }}
                            onEditConnection={id => editingConnectionId.set(id)}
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
    </DesktopModalOverlay>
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

function DesktopShortcutsSettingsPane() {
  const p = () => desktopPalette();
  const sections = (): Array<{ title: string; rows: Array<[string, string]> }> => [
    {
      title: t('helpDialog.section.navigationCommands'),
      rows: [
        [t('helpDialog.item.openCommandPalette'), keymap.label('mod+p')],
        [t('helpDialog.item.toggleSessionSidebar'), keymap.label('mod+b')],
        [t('helpDialog.item.toggleSidebarView'), keymap.label('mod+e')],
        [`${t('helpDialog.item.switchSession')} (1–9)`, keymap.label('mod+1')],
      ],
    },
    {
      title: t('helpDialog.section.panels'),
      rows: [
        [t('helpDialog.item.toggleRightSidebar'), keymap.label('mod+\\')],
        [t('helpDialog.item.openRightSidebarFilesTab'), keymap.label('mod+shift+f')],
        [t('helpDialog.item.openRightSidebarGitTab'), keymap.label('mod+shift+g')],
        [t('helpDialog.item.toggleTerminal'), keymap.label('mod+j')],
        [t('filesView.editor.saveFile'), keymap.label('mod+s')],
        [t('helpDialog.item.closeContextPanelTab'), keymap.label('mod+w')],
      ],
    },
    {
      title: t('helpDialog.section.interface'),
      rows: [
        [t('helpDialog.item.createNewSession'), keymap.label('mod+n')],
        [t('helpDialog.item.openSettings'), keymap.label('mod+,')],
        [t('helpDialog.item.cycleTheme'), keymap.label('mod+/')],
        [t('helpDialog.item.showKeyboardShortcuts'), keymap.label('mod+.')],
      ],
    },
  ];

  return (
    <Scroll
      testID="desktop-settings-shortcuts-pane"
      style={{ flex: 1, backgroundColor: 'transparent' }}
      contentStyle={{ paddingHorizontal: 28, paddingTop: 22, paddingBottom: 32, gap: 18, width: '100%' }}
    >
      <View style={{ gap: 4, paddingRight: 32 }}>
        <Text style={{ fontSize: 18, fontWeight: '600', color: p().foreground }}>
          {t('settings.page.shortcuts.title')}
        </Text>
        <Text style={{ fontSize: 13, color: p().mutedForeground }}>
          {t('helpDialog.description')}
        </Text>
      </View>

      <View style={{ gap: 16 }}>
        {sections().map(section => (
          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 12, fontWeight: '500', color: p().mutedForeground, paddingHorizontal: 4 }}>
              {section.title}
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
              {section.rows.map(([label, combo], idx) => (
                <View
                  style={{
                    minHeight: 40,
                    paddingHorizontal: 14,
                    paddingVertical: 8,
                    borderTopWidth: idx > 0 ? 0.5 : 0,
                    borderTopColor: desktopGlassDividerColor(),
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                  }}
                >
                  <Text style={{ fontSize: 13, color: p().foreground, flex: 1 }}>{label}</Text>
                  <View
                    style={{
                      ...desktopGlassKbdStyle(),
                      paddingHorizontal: 8,
                      paddingVertical: 3,
                    }}
                  >
                    <Text style={{ fontSize: 11, fontWeight: '500', color: p().mutedForeground }}>
                      {combo}
                    </Text>
                  </View>
                </View>
              ))}
            </View>
          </View>
        ))}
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
  const initialRoute = untracked(props.route);
  const selectedId = signal<string | null>(initialRoute.entity ?? null);
  const creating = signal(initialRoute.create === true);
  const editorDirty = signal(false);
  const confirmingDiscard = signal(false);

  effect(() => {
    const r = props.route();
    if (r.page !== 'assistants') return;
    untracked(() => {
      if (r.create === true) {
        creating.set(true);
        editorDirty.set(false);
      } else if (r.entity) {
        creating.set(false);
        selectedId.set(r.entity);
        editorDirty.set(false);
      }
    });
  });

  effect(() => {
    if (!desktopState.settingsOpen()) {
      untracked(() => {
        editorDirty.set(false);
      });
    }
  });

  const selectedBot = computed<Row | null>(() => {
    const id = selectedId();
    const items = bots();
    return (id ? items.find(b => text(b.id) === id) : undefined) ?? items[0] ?? null;
  });

  const editorKey = computed(() => {
    if (creating()) return 'new';
    const bot = selectedBot();
    return bot ? `bot:${text(bot.id)}` : '';
  });

  effect(() => {
    editorKey();
    untracked(() => editorDirty.set(false));
  });

  async function confirmSwitch(apply: () => void) {
    if (confirmingDiscard()) return;
    if (!editorDirty()) {
      apply();
      return;
    }
    confirmingDiscard.set(true);
    try {
      const answer = await AlertDialog.show({
        title: t('filesView.unsaved.title'),
        description: t('sessions.scheduledTasks.workspace.confirm.discardChanges'),
        actions: [
          { id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' },
          { id: 'discard', label: t('filesView.unsaved.discard'), role: 'destructive' },
        ],
      });
      if (answer.action === 'discard') {
        editorDirty.set(false);
        apply();
      }
    } finally {
      confirmingDiscard.set(false);
    }
  }

  function requestCreate() {
    if (creating()) return;
    void confirmSwitch(() => {
      creating.set(true);
    });
  }

  function requestSelectBot(botId: string) {
    if (!creating() && text(selectedBot()?.id) === botId) return;
    void confirmSwitch(() => {
      creating.set(false);
      selectedId.set(botId);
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
              backgroundColor: creating() ? p().selection : p().buttonSolid,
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
                const isSelected = () => !creating() && text(selectedBot()?.id) === text(bot().id);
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
          if (isEditKey) editorDirty.set(true);
        }}
      >
        <If
          when={creating() || selectedBot() !== null}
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
            <AssistantAvatarDirtyProvider onDirty={() => editorDirty.set(true)}>
              <Each of={editorKey() ? [editorKey()] : []} key={k => k}>
                {() => (
                  <If
                    when={creating()}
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
                            editorDirty.set(false);
                            const editedId = text(selectedBot()?.id);
                            void run(refresh).then(() => {
                              if (editedId && !app.bots().some(b => text(b.id) === editedId)) {
                                selectedId.set(null);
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
                        editorDirty.set(false);
                        creating.set(false);
                        selectedId.set(null);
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
  const busyId = signal<string | null>(null);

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
            const isBusy = () => busyId() === conn().id;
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
                    name={isLocal() ? 'computer' : conn().transport === 'relay' ? 'cloud' : 'server'}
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
                        busyId.set(conn().id);
                        const action = isLocal()
                          ? native('desktop.localServer.ensure', { select: true }).then(() => switchConnection('local'))
                          : switchConnection(conn().id);
                        void action.finally(() => busyId.set(null));
                      }}
                    >
                      <Text style={{ fontSize: 12, color: p().foreground }}>
                        {t('mobile.connect.connectButton')}
                      </Text>
                    </Button>
                  </If>
                  <If when={!isLocal()}>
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
                        busyId.set(conn().id);
                        void native('connection.remove', { id: conn().id })
                          .then(() => loadConnections())
                          .catch(() => {})
                          .finally(() => busyId.set(null));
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
    </Scroll>
  );
}
