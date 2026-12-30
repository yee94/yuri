import { colorScheme, computed, effect, platform, safeArea, Scroll, Text, untracked, View, windowSize, type InputRef } from 'nsh';
import { Button, Input } from 'nsh/base';
import { Haptics } from 'nsh/mobile';
import { runningPackage, shellInfo } from 'nsh/updater';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { openBotEditor, retentionController, settingsCallbacks } from './app-navigation';
import { nativeAppearance, nativeChatTextStyle } from './appearance';
import { token } from './appearance-colors';
import { AssistantSettings } from './assistants-settings';
import { NativeConnectionEditor } from './connection-editor';
import { Icon } from './Icon';
import { t } from './i18n';
import { createScopeLane, createStore } from './kit';
import { mobilePressActiveStyle, mobilePressTransition } from './mobile-press-motion';
import type { Row } from './model';
import { DesktopNavPageProvider, NavPage } from './navigation-page';
import { SETTINGS_ENTRIES, SettingsPage, type SettingsPageID, type SettingsRoute } from './settings';
import type { SettingsCollectionNavigation } from './settings-collections';
import {
  confirmDiscardChanges,
  SettingsCompactPaneProvider,
  SettingsSelect,
  SettingsWideSurfaceProvider,
  settingsCanvasStyle,
  settingsPalette,
} from './settings-controls';
import { normalizeSettingsPage, type SettingsGroupID } from './settings-entries';
import { SettingsQuotaCredentialsPage } from './settings-quota-credentials';
import type { QuotaCredentialProvider } from './settings-quota-credentials-core';
import { prepareCollectionSearchTarget, searchSettingsFields, type SettingsSearchItem } from './settings-search-core';
import { app } from './state';
import { PaneSizeProvider } from './wide-layout';
import {
  WIDE_SETTINGS_PROJECT_SCOPE_PAGES,
  wideSettingsContentHorizontalPadding,
  wideSettingsContentWidth,
  wideSettingsMasterListWidth,
  wideSettingsSidebarWidth,
  wideSettingsUsesMasterDetail,
} from './wide-settings-layout';
import { WIDE_DIVIDER_WIDTH, wideDividerColor } from './wide-shell';

const GROUP_ORDER: ReadonlyArray<readonly [SettingsGroupID, I18nKey]> = [
  ['general', 'settings.nsh.group.general'],
  ['ai', 'settings.nsh.group.ai'],
  ['engine', 'settings.nsh.group.engine'],
];

const MASTER_DETAIL_EMPTY_HINTS: Partial<Record<SettingsPageID, { title: I18nKey; description?: I18nKey }>> = {
  mcp: { title: 'settings.mcp.page.empty.selectServer', description: 'settings.mcp.page.empty.addNewOne' },
  agents: { title: 'settings.agents.page.empty.title', description: 'settings.agents.page.empty.description' },
  commands: { title: 'settings.commands.page.empty.title', description: 'settings.commands.page.empty.description' },
  'skills.installed': { title: 'settings.skills.page.empty.title', description: 'settings.skills.page.empty.description' },
  plugins: { title: 'settings.plugins.page.empty.select', description: 'settings.plugins.page.empty.add' },
  providers: {
    title: 'settings.providers.page.empty.selectProviderFromSidebar',
    description: 'settings.providers.page.empty.reviewDetailsAndConfigureAuth',
  },
  usage: { title: 'settings.usage.page.empty.selectProvider' },
  'magic-prompts': { title: 'settings.magicPrompts.sidebar.description' },
};

const SIDEBAR_PAGE_IDS = new Set<SettingsPageID>(SETTINGS_ENTRIES.map(e => e.page));

const EXTRA_TITLES: Partial<Record<SettingsPageID, I18nKey>> = {
  instances: 'mobile.settings.switchInstance',
  assistants: 'settings.page.assistants.title',
  'archived-sessions': 'settings.page.archivedSessions.title',
  'usage-insights': 'usageInsights.title',
  'magic-prompts': 'settings.page.magicPrompts.title',
  mcp: 'settings.page.mcp.title',
  appearance: 'settings.page.appearance.title',
  chat: 'settings.page.chat.title',
  notifications: 'settings.page.notifications.title',
  voice: 'settings.page.voice.title',
  sessions: 'settings.page.sessions.title',
  projects: 'settings.page.projects.title',
};

const widePageTitle = (page: SettingsSearchItem['page'] | SettingsPageID): string => {
  const entry = SETTINGS_ENTRIES.find(e => e.page === page);
  if (entry) return t(entry.title);
  const extra = EXTRA_TITLES[page as SettingsPageID];
  return extra ? t(extra) : t('settings.view.home.title');
};

function sidebarTrailingBadge(page: SettingsPageID): string | undefined {
  if (page === 'general') {
    return t(`settings.yuri.visual.option.themeMode.${nativeAppearance.current()?.mode ?? 'system'}` as I18nKey);
  }
  if (page === 'assistants') {
    return app.bots().length > 0 ? String(app.bots().length) : undefined;
  }
  if (page === 'about') {
    try {
      const v = runningPackage()?.version ?? shellInfo()?.version;
      return v ? (v.startsWith('v') ? v : `v${v}`) : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

type QuotaCredentialsTarget = {
  provider: QuotaCredentialProvider;
  providerName: string;
  directory?: string;
};

export interface WideSettingsPageProps {
  initialRoute: SettingsRoute;
  active: boolean;
  onClose: () => void;
  onConnect: () => void;
  onEditAssistant?: (bot: Row) => void;
}

function normalizeInitialRoute(route: SettingsRoute): SettingsRoute {
  const page = normalizeSettingsPage(route.page, { hasEntity: !!route.entity, create: !!route.create });
  return page === route.page ? route : { ...route, page };
}

/**
 * PC-style split-view Settings workspace for iPad / wide tablets.
 * Keeps a persistent compact category sidebar on the left and renders dense,
 * max-width centered (or 3-pane master-detail on landscape) Settings pages on the right.
 */
export function WideSettingsView(props: WideSettingsPageProps) {
  const initial = normalizeInitialRoute(props.initialRoute);
  const scope = createScopeLane({ active: () => props.active });
  const [ui, setUi] = createStore({
    route: initial,
    previousPage: (SIDEBAR_PAGE_IDS.has(initial.page) ? initial.page : 'general') as SettingsPageID,
    search: '',
    editingConnectionId: null as string | null,
    quotaCredentialsTarget: null as QuotaCredentialsTarget | null,
    collectionNav: { blocked: false, back: () => undefined } as SettingsCollectionNavigation,
    measuredContentWidth: 0,
    measuredDetailWidth: 0,
  });
  let searchInput: InputRef | undefined;

  const dark = () => colorScheme() === 'dark';
  const palette = () => settingsPalette(dark());
  const dividerColor = () => wideDividerColor(String(token('foreground')), dark());
  const topInset = () => safeArea().top;
  const win = () => windowSize();
  const safe = () => safeArea();
  const sidebarWidth = () => wideSettingsSidebarWidth(Math.max(0, win().width - safe().left - safe().right));
  const contentWidth = () => ui.measuredContentWidth() > 0
    ? ui.measuredContentWidth()
    : wideSettingsContentWidth(win().width, safe().left + safe().right);
  const activeRoute = () => ui.route();
  const activePage = () => activeRoute().page;

  // Reset transient sub-overlays when switching hosts.
  let lastConnectionId = app.connection()?.id;
  effect(() => {
    const nextId = app.connection()?.id;
    if (lastConnectionId !== nextId) {
      lastConnectionId = nextId;
      untracked(() => {
        setUi({
          editingConnectionId: null,
          quotaCredentialsTarget: null,
          collectionNav: { blocked: false, back: () => undefined },
        });
      });
    }
  });

  // Reset collection navigation guard when switching route identity.
  effect(() => {
    const r = activeRoute();
    void r.page;
    void r.entity;
    void r.create;
    void r.directory;
    untracked(() => {
      setUi('collectionNav', { blocked: false, back: () => undefined });
    });
  });

  const fieldMatches = computed(() => {
    const q = ui.search().trim();
    if (!q) return [];
    return searchSettingsFields(q, t, widePageTitle, { desktop: false }).slice(0, 14);
  });

  const filteredGroups = computed(() => {
    const q = ui.search().trim().toLowerCase();
    const matchedPages = new Set<string>(fieldMatches().map(item => item.page));
    return GROUP_ORDER.map(([groupKey, titleKey]) => {
      const groupTitle = t(titleKey);
      const items = SETTINGS_ENTRIES.filter(entry => {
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

  const isSubOverlayOpen = () => ui.editingConnectionId() !== null || ui.quotaCredentialsTarget() !== null;
  const isAssistantsPage = () => activePage() === 'assistants';
  const useMasterDetail = () => !isSubOverlayOpen() && !isAssistantsPage() && wideSettingsUsesMasterDetail(win().width, activePage());
  const isSubEntity = () => Boolean(activeRoute().entity || activeRoute().create);
  const isSecondaryNonSidebarPage = () => !SIDEBAR_PAGE_IDS.has(activePage());
  const canStepBack = () => isSubEntity() || isSecondaryNonSidebarPage();

  const resolvedDirectory = () => (activePage() === 'plugins' || activePage() === 'projects' ? undefined : activeRoute().directory);

  const hasDetail = () => {
    const r = activeRoute();
    return Boolean(
      r.entity ||
      r.create ||
      (r.page === 'magic-prompts' && r.target) ||
      prepareCollectionSearchTarget(r.page, r.target),
    );
  };

  const masterSelectedEntity = () => {
    const r = activeRoute();
    if (r.page === 'providers' && r.create) return '__custom__';
    return r.entity;
  };

  const scopeItems = computed(() => {
    const options = new Map([['', t('settings.common.scope.global')]]);
    for (const project of app.projects()) {
      if (project.path) options.set(project.path, project.label || project.name || project.path);
    }
    const dir = resolvedDirectory();
    if (dir && !options.has(dir)) options.set(dir, dir);
    return Array.from(options, ([value, title]) => ({ value, title }));
  });

  async function guardUnsaved(): Promise<boolean> {
    if (!ui.collectionNav().blocked) return true;
    return confirmDiscardChanges({ current: () => props.active });
  }

  function applyRoute(next: SettingsRoute) {
    const normalized = normalizeInitialRoute(next);
    const prev = activePage();
    setUi({
      editingConnectionId: null,
      quotaCredentialsTarget: null,
      ...(SIDEBAR_PAGE_IDS.has(prev) && !SIDEBAR_PAGE_IDS.has(normalized.page) ? { previousPage: prev } : {}),
      route: normalized,
    });
  }

  async function navigateCategory(page: SettingsPageID) {
    if (!isSubOverlayOpen() && activePage() === page && !activeRoute().entity && !activeRoute().create && !activeRoute().target) {
      return;
    }
    if (!(await guardUnsaved())) return;
    Haptics.impact('light');
    applyRoute({ page, directory: activeRoute().directory });
  }

  async function openSearchMatch(item: SettingsSearchItem) {
    if (!(await guardUnsaved())) return;
    Haptics.impact('light');
    searchInput?.blur();
    applyRoute({
      page: item.page as SettingsPageID,
      target: item.id,
      directory: activeRoute().directory,
    });
  }

  function handleStepBack() {
    const navGuard = ui.collectionNav();
    if (navGuard.blocked) {
      navGuard.back();
      return;
    }
    const r = activeRoute();
    if (r.entity || r.create) {
      setUi('route', { page: r.page, directory: r.directory, ...(r.page === 'archived-sessions' ? { target: 'archive-project' } : {}) });
      return;
    }
    if (isSecondaryNonSidebarPage()) {
      const targetPage = r.page === 'magic-prompts' ? 'behavior' : ui.previousPage();
      setUi('route', { page: targetPage, directory: r.directory });
      return;
    }
    props.onClose();
  }

  async function handleClose() {
    if (!(await guardUnsaved())) return;
    Haptics.impact('light');
    props.onClose();
  }

  function openScope(directory?: string) {
    setUi('route', { page: activePage(), directory });
  }

  const renderScopeAction = () => (
    <View style={{ maxWidth: 184 }}>
      <SettingsSelect
        testID="wide-settings-project-scope"
        label={t('settings.shared.projectSelector.switchProjectAria')}
        value={resolvedDirectory() ?? ''}
        items={scopeItems()}
        searchable
        disabled={hasDetail() && !ui.collectionNav().changeDirectory}
        onChange={value => {
          const next = value || undefined;
          if (next === resolvedDirectory()) return;
          if (hasDetail()) ui.collectionNav().changeDirectory?.(next);
          else openScope(next);
        }}
      />
    </View>
  );
  const scopeTrailingAction = () => (WIDE_SETTINGS_PROJECT_SCOPE_PAGES.has(activePage()) ? renderScopeAction : undefined);

  const sidebarSelectedFill = () => (dark() ? 'rgba(255, 255, 255, 0.11)' : 'rgba(15, 23, 42, 0.08)');
  const sidebarSurfaceFill = () => (dark() ? 'rgba(255, 255, 255, 0.025)' : 'rgba(15, 23, 42, 0.028)');
  const sidebarSearchFill = () => (dark() ? 'rgba(255, 255, 255, 0.07)' : 'rgba(15, 23, 42, 0.055)');
  const connLabel = () => app.connection()?.label?.trim() || widePageTitle('instances');
  const online = () => app.online();

  const masterListWidth = () => wideSettingsMasterListWidth(contentWidth());
  const detailPaneWidth = () => ui.measuredDetailWidth() > 0
    ? ui.measuredDetailWidth()
    : Math.max(320, contentWidth() - masterListWidth() - WIDE_DIVIDER_WIDTH);

  const pageIcon = () => SETTINGS_ENTRIES.find(e => e.page === activePage())?.icon ?? 'folder';
  const emptyHint = () => MASTER_DETAIL_EMPTY_HINTS[activePage()];
  const sidebarSelectedPage = () => (activePage() === 'magic-prompts' ? 'behavior' : activePage());

  const innerCallbacks = {
    ...settingsCallbacks,
    onOpen: (next: SettingsRoute) => applyRoute({ ...next, directory: next.directory ?? activeRoute().directory }),
    onBack: handleStepBack,
    onConnect: props.onConnect,
    onEditConnection: (id: string) => setUi('editingConnectionId', id),
    onAssistants: () => applyRoute({ page: 'assistants', directory: activeRoute().directory }),
    onManageQuotaCredentials: (provider: QuotaCredentialProvider, providerName: string, directory?: string) => {
      setUi('quotaCredentialsTarget', { provider, providerName, directory });
    },
    onCollectionDirectory: (directory: string | undefined) => openScope(directory),
    onCollectionNavigation: (next: SettingsCollectionNavigation) => setUi('collectionNav', next),
  };

  return (
    <View testID="wide-settings-root" class="flex-1 flex-row min-h-0" style={settingsCanvasStyle()}>
        {/* Left PC-style Category Navigation Sidebar */}
        <View
          testID="wide-settings-sidebar"
          class="shrink-0 flex-col min-h-0"
          style={{
            width: sidebarWidth() + safe().left,
            paddingLeft: safe().left,
            backgroundColor: sidebarSurfaceFill(),
            borderRightWidth: WIDE_DIVIDER_WIDTH,
            borderRightColor: dividerColor(),
          }}
        >
          {/* Sidebar Header: Back/Close + Title + Connection Status Pill */}
          <View
            class="shrink-0 flex-row items-center justify-between"
            style={{
              height: 44 + topInset(),
              paddingTop: topInset(),
              paddingHorizontal: 10,
              borderBottomWidth: WIDE_DIVIDER_WIDTH,
              borderBottomColor: dividerColor(),
              gap: 6,
            }}
          >
            <View class="flex-row items-center min-w-0 shrink-0" style={{ gap: 4 }}>
              <Button
                testID="wide-settings-close"
                accessibilityLabel={t('header.actions.backAria')}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 8,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...mobilePressTransition('icon'),
                }}
                activeStyle={mobilePressActiveStyle('icon')}
                onPress={() => { void handleClose(); }}
              >
                <Icon name="arrow-left-s" size={20} color={palette().label} />
              </Button>
              <Text
                style={{
                  ...nativeChatTextStyle('uiLabel'),
                  fontSize: 15,
                  fontWeight: '600',
                  lineHeight: 20,
                  color: palette().label,
                  numberOfLines: 1,
                }}
              >
                {t('settings.view.home.title')}
              </Text>
            </View>
            <Button
              testID="wide-settings-instance-pill"
              accessibilityLabel={widePageTitle('instances')}
              class="flex-row items-center min-w-0"
              style={{
                height: 24,
                maxWidth: 112,
                paddingHorizontal: 8,
                borderRadius: 999,
                gap: 5,
                backgroundColor: online() ? palette().onlineBg : palette().offlineBg,
                ...mobilePressTransition('icon'),
              }}
              activeStyle={mobilePressActiveStyle('icon')}
              onPress={() => { void navigateCategory('instances'); }}
            >
              <View
                accessible={false}
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 3,
                  flexShrink: 0,
                  backgroundColor: online() ? palette().onlineDot : palette().offlineDot,
                }}
              />
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: '600',
                  lineHeight: 14,
                  color: online() ? palette().onlineText : palette().offlineText,
                  numberOfLines: 1,
                  textOverflow: 'ellipsis',
                  flexShrink: 1,
                }}
              >
                {connLabel()}
              </Text>
            </Button>
          </View>

          {/* Compact Search Input */}
          <View class="shrink-0" style={{ paddingHorizontal: 10, paddingTop: 8, paddingBottom: 4 }}>
            <View
              class="flex-row items-center"
              style={{
                height: 32,
                borderRadius: 8,
                paddingHorizontal: 8,
                gap: 6,
                backgroundColor: sidebarSearchFill(),
                ...(platform.os === 'android' ? {} : { borderCurve: 'continuous' as const }),
              }}
            >
              <Icon name="search" size={14} color={palette().value} />
              <Input
                ref={node => { searchInput = node; }}
                testID="wide-settings-search"
                value={ui.search()}
                onChange={e => setUi('search', e.value)}
                placeholder={t('settings.view.search.placeholder')}
                accessibilityLabel={t('settings.view.search.aria')}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="search"
                class="flex-1 min-w-0 bg-transparent text-foreground"
                style={{
                  fontSize: 12.5,
                  height: 32,
                  paddingHorizontal: 0,
                  paddingVertical: 0,
                  borderWidth: 0,
                  color: palette().label,
                  placeholderColor: palette().value,
                }}
              />
              <If when={ui.search().length > 0}>
                <Button
                  testID="wide-settings-search-clear"
                  accessibilityLabel={t('settings.view.search.clear')}
                  class="items-center justify-center rounded-full"
                  style={{ width: 18, height: 18, backgroundColor: dark() ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.10)' }}
                  hitSlop={6}
                  onPress={() => setUi('search', '')}
                >
                  <Icon name="close" size={11} color={palette().secondaryLabel} />
                </Button>
              </If>
            </View>
          </View>

          {/* Category Groups & Search Matches */}
          <Scroll
            testID="wide-settings-sidebar-scroll"
            class="flex-1"
            keyboardShouldPersistTaps="handled"
            contentStyle={{
              paddingHorizontal: 8,
              paddingTop: 6,
              paddingBottom: safe().bottom + 20,
              gap: 12,
            }}
          >
            <If when={fieldMatches().length > 0}>
              <View style={{ gap: 2 }}>
                <Each of={fieldMatches()} key={item => `${item.page}:${item.id}`}>
                  {item => (
                    <Button
                      testID={`wide-settings-search-${item().id}`}
                      style={{
                        paddingHorizontal: 8,
                        paddingVertical: 6,
                        borderRadius: 8,
                        flexDirection: 'column',
                        alignItems: 'flex-start',
                        gap: 1,
                        ...mobilePressTransition('row'),
                      }}
                      activeStyle={mobilePressActiveStyle('row')}
                      onPress={() => { void openSearchMatch(item()); }}
                    >
                      <Text
                        style={{
                          fontSize: 12.5,
                          fontWeight: '500',
                          lineHeight: 16,
                          color: palette().label,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {t(item().title)}
                      </Text>
                      <Text
                        style={{
                          fontSize: 11,
                          lineHeight: 14,
                          color: palette().secondaryLabel,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {widePageTitle(item().page)}
                      </Text>
                    </Button>
                  )}
                </Each>
              </View>
            </If>

            <View style={{ gap: 12 }}>
              <Each of={filteredGroups()} key={g => g.key}>
                {group => (
                  <View style={{ gap: 2 }}>
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: '600',
                        lineHeight: 15,
                        color: palette().groupLabel,
                        paddingHorizontal: 8,
                        paddingBottom: 2,
                      }}
                    >
                      {group().title}
                    </Text>
                    <Each of={group().items} key={item => item.page}>
                      {item => {
                        const selected = () => !isSubOverlayOpen() && sidebarSelectedPage() === item().page;
                        const badge = () => sidebarTrailingBadge(item().page);
                        return (
                          <Button
                            testID={`wide-settings-nav-${item().page}`}
                            accessibilityLabel={t(item().title)}
                            accessibilityState={{ selected: selected() }}
                            style={{
                              height: 34,
                              paddingHorizontal: 8,
                              borderRadius: 8,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 8,
                              backgroundColor: selected() ? sidebarSelectedFill() : 'transparent',
                              ...mobilePressTransition('row'),
                            }}
                            activeStyle={mobilePressActiveStyle('row')}
                            onPress={() => { void navigateCategory(item().page); }}
                          >
                            <Icon
                              name={item().icon}
                              size={15}
                              color={selected() ? palette().label : palette().secondaryLabel}
                            />
                            <Text
                              style={{
                                flex: 1,
                                fontSize: 13,
                                lineHeight: 17,
                                fontWeight: selected() ? '500' : '400',
                                color: selected() ? palette().label : palette().label,
                                numberOfLines: 1,
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {t(item().title)}
                            </Text>
                            <If when={item().page === 'instances'}>
                              <View
                                accessible={false}
                                style={{
                                  width: 7,
                                  height: 7,
                                  borderRadius: 3.5,
                                  backgroundColor: online() ? palette().onlineDot : palette().offlineDot,
                                }}
                              />
                            </If>
                            <If when={!!badge()}>
                              <Text
                                style={{
                                  fontSize: 11,
                                  lineHeight: 14,
                                  color: palette().value,
                                  fontVariant: ['tabular-nums'],
                                  maxWidth: 68,
                                  numberOfLines: 1,
                                  flexShrink: 0,
                                }}
                              >
                                {badge()}
                              </Text>
                            </If>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                )}
              </Each>
              <If when={ui.search().trim().length > 0 && filteredGroups().length === 0 && fieldMatches().length === 0}>
                <Text
                  testID="wide-settings-search-empty"
                  class="px-2 py-6 text-center"
                  style={{ fontSize: 12.5, color: palette().secondaryLabel }}
                >
                  {t('settings.view.search.noResults')}
                </Text>
              </If>
            </View>
          </Scroll>
        </View>

        {/* Right Content Workspace */}
        <View
          testID="wide-settings-content"
          class="flex-1 min-w-0 min-h-0 flex-col"
          style={{ paddingRight: safe().right }}
          onLayout={e => {
            const w = Math.round(e.bounds.size.width);
            if (w > 0 && w !== untracked(ui.measuredContentWidth)) setUi('measuredContentWidth', w);
          }}
        >
          <PaneSizeProvider value={() => ({ width: contentWidth(), height: win().height })}>
            <SettingsWideSurfaceProvider
              active
              contentPaddingHorizontal={() => wideSettingsContentHorizontalPadding(contentWidth())}
            >
              {/* Inline Connection Editor Sub-View */}
              <If when={ui.editingConnectionId() !== null}>
                <Each of={ui.editingConnectionId() ? [ui.editingConnectionId()!] : []} key={id => id}>
                  {idAccessor => (
                    <DesktopNavPageProvider
                      embedded
                      topInset={topInset()}
                      dividerColor={dividerColor()}
                      showTitle
                      headerHeight={44}
                      onPop={() => setUi('editingConnectionId', null)}
                      backTestID="wide-settings-connection-back"
                    >
                      <NativeConnectionEditor
                        id={idAccessor()}
                        active={props.active}
                        current={() => props.active}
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

              {/* Inline Quota Credentials Sub-View */}
              <If when={ui.editingConnectionId() === null && ui.quotaCredentialsTarget() !== null}>
                <Each
                  of={ui.quotaCredentialsTarget() ? [ui.quotaCredentialsTarget()!] : []}
                  key={target => `${target.provider}:${target.directory ?? ''}`}
                >
                  {targetAccessor => (
                    <DesktopNavPageProvider
                      embedded
                      topInset={topInset()}
                      dividerColor={dividerColor()}
                      showTitle
                      headerHeight={44}
                      onPop={() => setUi('quotaCredentialsTarget', null)}
                      backTestID="wide-settings-quota-back"
                    >
                      <SettingsQuotaCredentialsPage
                        providerId={targetAccessor().provider}
                        providerName={targetAccessor().providerName}
                        directory={targetAccessor().directory}
                        active={props.active}
                        onBack={() => setUi('quotaCredentialsTarget', null)}
                      />
                    </DesktopNavPageProvider>
                  )}
                </Each>
              </If>

              {/* Assistants Page */}
              <If when={!isSubOverlayOpen() && isAssistantsPage()}>
                <DesktopNavPageProvider
                  embedded
                  topInset={topInset()}
                  dividerColor={dividerColor()}
                  suppressBack
                  showTitle
                  headerHeight={44}
                >
                  <AssistantSettings
                    active={props.active && !isSubOverlayOpen()}
                    onCreate={() => openBotEditor()}
                    onEdit={bot => props.onEditAssistant?.(bot)}
                  />
                </DesktopNavPageProvider>
              </If>

              {/* 3-Pane Master-Detail Layout for Collection Pages on Landscape iPad */}
              <If when={useMasterDetail()}>
                <View
                  testID={`wide-settings-master-detail-${activePage()}`}
                  class="flex-1 min-w-0 min-h-0 flex-row"
                >
                  {/* Middle Persistent Entity List */}
                  <View
                    testID="wide-settings-master-list"
                    class="shrink-0 flex-col min-h-0"
                    style={{
                      width: masterListWidth(),
                      borderRightWidth: WIDE_DIVIDER_WIDTH,
                      borderRightColor: dividerColor(),
                    }}
                  >
                    <PaneSizeProvider value={() => ({ width: masterListWidth(), height: win().height })}>
                      <DesktopNavPageProvider
                        embedded
                        topInset={topInset()}
                        dividerColor={dividerColor()}
                        suppressBack
                        showTitle
                        headerHeight={44}
                      >
                        <SettingsCompactPaneProvider value={true}>
                          <Each of={[`${activePage()}:${resolvedDirectory() ?? ''}`]} key={k => k}>
                            {() => (
                              <SettingsPage
                                {...innerCallbacks}
                                page={activePage()}
                                directory={resolvedDirectory()}
                                target={activePage() === 'usage' && activeRoute().target === 'usage.auto-refresh' ? activeRoute().target : undefined}
                                selectedEntity={masterSelectedEntity()}
                                retention={retentionController()}
                                operationToken={scope.lane()}
                                active={props.active && !isSubOverlayOpen()}
                                onBack={() => setUi('route', { page: activePage(), directory: resolvedDirectory() })}
                              />
                            )}
                          </Each>
                        </SettingsCompactPaneProvider>
                      </DesktopNavPageProvider>
                    </PaneSizeProvider>
                  </View>

                  {/* Right Detail Editor or Empty State */}
                  <View
                    testID="wide-settings-master-detail-pane"
                    class="flex-1 min-w-0 min-h-0 flex-col"
                    onLayout={e => {
                      const w = Math.round(e.bounds.size.width);
                      if (w > 0 && w !== untracked(ui.measuredDetailWidth)) setUi('measuredDetailWidth', w);
                    }}
                  >
                    <PaneSizeProvider value={() => ({ width: detailPaneWidth(), height: win().height })}>
                      <SettingsWideSurfaceProvider
                        active
                        contentPaddingHorizontal={() => wideSettingsContentHorizontalPadding(detailPaneWidth())}
                      >
                        <If
                          when={hasDetail()}
                          else={() => (
                            <View class="flex-1 min-h-0 flex-col">
                              <View
                                class="shrink-0 flex-row items-center justify-end"
                                style={{
                                  height: 44 + topInset(),
                                  paddingTop: topInset(),
                                  paddingHorizontal: 14,
                                  borderBottomWidth: WIDE_DIVIDER_WIDTH,
                                  borderBottomColor: dividerColor(),
                                }}
                              >
                                <If when={WIDE_SETTINGS_PROJECT_SCOPE_PAGES.has(activePage())}>{renderScopeAction()}</If>
                              </View>
                              <View
                                testID="wide-settings-master-detail-empty"
                                class="flex-1 items-center justify-center"
                                style={{ paddingHorizontal: 32, gap: 8 }}
                              >
                                <Icon name={pageIcon()} size={34} color={palette().secondaryLabel} opacity={0.45} />
                                <Text
                                  style={{
                                    fontSize: 14,
                                    fontWeight: '500',
                                    color: palette().secondaryLabel,
                                    textAlign: 'center',
                                    marginTop: 4,
                                  }}
                                >
                                  {emptyHint() ? t(emptyHint()!.title) : widePageTitle(activePage())}
                                </Text>
                                <If when={!!emptyHint()?.description}>
                                  <Text
                                    style={{
                                      fontSize: 12,
                                      color: palette().secondaryLabel,
                                      opacity: 0.78,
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
                            embedded
                            topInset={topInset()}
                            dividerColor={dividerColor()}
                            suppressBack
                            showTitle={activePage() !== 'providers' || Boolean(activeRoute().create) || activeRoute().entity === '__add__'}
                            headerHeight={44}
                            trailingAction={scopeTrailingAction()}
                          >
                            <Each
                              of={hasDetail() ? [activeRoute()] : []}
                              key={r => `${r.page}:${r.entity ?? ''}:${r.create ? '1' : '0'}:${r.directory ?? ''}:${r.target ?? ''}`}
                            >
                              {route => (
                                <SettingsPage
                                  {...innerCallbacks}
                                  page={route().page}
                                  entity={route().entity}
                                  create={route().create}
                                  target={route().target}
                                  collectionDraft={route().collectionDraft}
                                  directory={resolvedDirectory()}
                                  retention={retentionController()}
                                  operationToken={scope.lane()}
                                  active={props.active && !isSubOverlayOpen()}
                                  onBack={() => setUi('route', { page: activePage(), directory: resolvedDirectory() })}
                                />
                              )}
                            </Each>
                          </DesktopNavPageProvider>
                        </If>
                      </SettingsWideSurfaceProvider>
                    </PaneSizeProvider>
                  </View>
                </View>
              </If>

              {/* Standard 2-Pane Right Content Page (all normal categories + portrait drill-down) */}
              <If when={!isSubOverlayOpen() && !isAssistantsPage() && !useMasterDetail()}>
                <DesktopNavPageProvider
                  embedded
                  topInset={topInset()}
                  dividerColor={dividerColor()}
                  suppressBack={!canStepBack()}
                  showTitle
                  headerHeight={44}
                  trailingAction={scopeTrailingAction()}
                  onPop={handleStepBack}
                  backTestID="wide-settings-back"
                >
                  <Each
                    of={[activeRoute()]}
                    key={r => `${r.page}:${r.entity ?? ''}:${r.create ? '1' : '0'}:${r.directory ?? ''}:${r.target ?? ''}`}
                  >
                    {route => (
                      <SettingsPage
                        {...innerCallbacks}
                        page={route().page}
                        entity={route().entity}
                        create={route().create}
                        target={route().target}
                        collectionDraft={route().collectionDraft}
                        directory={resolvedDirectory()}
                        retention={retentionController()}
                        operationToken={scope.lane()}
                        active={props.active && !isSubOverlayOpen()}
                      />
                    )}
                  </Each>
                </DesktopNavPageProvider>
              </If>
            </SettingsWideSurfaceProvider>
          </PaneSizeProvider>
        </View>
      </View>
  );
}

/** Standalone NavPage wrapper for wide Settings opened directly via a `{ kind: 'settings' }` route. */
export function WideSettingsPage(props: WideSettingsPageProps) {
  return (
    <NavPage testID="wide-settings-page" headerVisible={false} class="flex-1" style={settingsCanvasStyle()}>
      <WideSettingsView {...props} />
    </NavPage>
  );
}

/**
 * Focused single-project settings page for wide (iPad / tablet) mode:
 * centers the project editor cleanly at PC density without showing unrelated global Settings navigation.
 */
export function WideProjectSettingsPage(props: { route: SettingsRoute; active: boolean; onClose: () => void }) {
  const scope = createScopeLane({ active: () => props.active });
  const dark = () => colorScheme() === 'dark';
  const dividerColor = () => wideDividerColor(String(token('foreground')), dark());
  const win = () => windowSize();
  const safe = () => safeArea();
  const usableWidth = () => Math.max(0, win().width - safe().left - safe().right);
  return (
    <NavPage testID="wide-project-settings-page" headerVisible={false} class="flex-1" style={settingsCanvasStyle()}>
      <View class="flex-1 min-h-0" style={{ ...settingsCanvasStyle(), paddingLeft: safe().left, paddingRight: safe().right }}>
        <PaneSizeProvider value={() => ({ width: usableWidth(), height: win().height })}>
          <SettingsWideSurfaceProvider
            active
            contentPaddingHorizontal={() => wideSettingsContentHorizontalPadding(usableWidth())}
          >
            <DesktopNavPageProvider
              embedded
              topInset={safe().top}
              dividerColor={dividerColor()}
              showTitle
              headerHeight={44}
              onPop={props.onClose}
              backTestID="wide-project-settings-back"
            >
              <SettingsPage
                {...settingsCallbacks}
                {...props.route}
                active={props.active}
                retention={retentionController()}
                operationToken={scope.lane()}
                onBack={props.onClose}
              />
            </DesktopNavPageProvider>
          </SettingsWideSurfaceProvider>
        </PaneSizeProvider>
      </View>
    </NavPage>
  );
}
