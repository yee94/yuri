import { cleanup, colorScheme, computed, effect, keymap, lifecycle, nativeComponent, platform, Scroll, signal, Text, token, untracked, View, type InputRef, type NativeComponentRef, type ScrollRef, type ViewRef } from 'nsh';
import { createOuterHeaderCollapse, OuterHeader, outerHeaderOverlap } from './outer-header';
import { outerHeaderContentTop } from './outer-header-core';
import { nativeAppearance, nativeChatTextStyle, nativeDensity } from './appearance';
import { Button, Input } from 'nsh/base';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { NavPage } from './navigation-page';
import { Icon } from './Icon';
import { t } from './i18n';
import { SettingsBasics } from './settings-basics';
import { SettingsCollection, type SettingsCollectionCallbacks, type SettingsCollectionDraft, type SettingsCollectionNavigation } from './settings-collections';
import { SettingsGit } from './settings-git';
import { SettingsUsage } from './settings-usage';
import { UsageInsightsPage } from './usage-insights';
import { SettingsArchive } from './settings-archive';
import { SettingsMagicPrompts } from './settings-magic-prompts';
import { SettingsProjectsPage } from './settings-projects';
import { SettingsPreferences } from './settings-preferences';
import { SettingsAbout } from './settings-about';
import { groupSettingsSearchResults, searchSettingsFields, type SettingsSearchItem } from './settings-search-core';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import type { QuotaCredentialProvider } from './settings-quota-credentials-core';
import type { RetentionController } from './settings-retention-controller';
import { createSettingsHeader, SettingsGroup, SettingsRow, type SettingsHeaderRegistration, type SettingsHostOperation } from './settings-controls';

export type SettingsPageID = 'instances' | 'usage-insights' | 'appearance' | 'chat' | 'notifications' | 'sessions' | 'archived-sessions' | 'summary-ai' | 'projects' | 'git' | 'providers' | 'agents' | 'assistants' | 'behavior' | 'commands' | 'mcp' | 'plugins' | 'magic-prompts' | 'skills.installed' | 'usage' | 'voice' | 'about';
export type SettingsRoute = { page: SettingsPageID; entity?: string; create?: boolean; target?: string; directory?: string; collectionDraft?: SettingsCollectionDraft };
export type SettingsCallbacks = SettingsCollectionCallbacks & {
  onOpen: (route: SettingsRoute) => void;
  onBack: () => void;
  onConnect: () => void;
  onEditConnection?: (id: string) => void;
  registerHeader?: SettingsHeaderRegistration;
  onProjects?: () => void;
  onAssistants?: () => void;
  onManageQuotaCredentials?: (provider: QuotaCredentialProvider, providerName: string, directory?: string) => void;
  onAppearanceChange?: (value: 'system' | 'light' | 'dark') => void;
};
type Entry = { page: SettingsPageID; title: I18nKey; group: 'connection' | 'personalization' | 'workspace' | 'opencode' | 'content' | 'system'; icon: Parameters<typeof Icon>[0]['name'] };
export const SETTINGS_ENTRIES: readonly Entry[] = [
  { page: 'instances', title: 'mobile.connect.saved.title', group: 'connection', icon: 'server' },
  { page: 'usage-insights', title: 'usageInsights.title', group: 'connection', icon: 'bar-chart-2' },
  { page: 'appearance', title: 'settings.page.appearance.title', group: 'personalization', icon: 'palette' },
  { page: 'chat', title: 'settings.page.chat.title', group: 'personalization', icon: 'chat-ai-3' },
  { page: 'notifications', title: 'settings.page.notifications.title', group: 'personalization', icon: 'notification-3' },
  { page: 'sessions', title: 'settings.page.sessions.title', group: 'personalization', icon: 'chat-history' },
  { page: 'archived-sessions', title: 'settings.page.archivedSessions.title', group: 'personalization', icon: 'archive' },
  { page: 'summary-ai', title: 'settings.page.summaryAI.title', group: 'personalization', icon: 'ai-generate-2' },
  { page: 'projects', title: 'settings.page.projects.title', group: 'workspace', icon: 'folders' },
  { page: 'git', title: 'settings.page.git.title', group: 'workspace', icon: 'git-branch' },
  { page: 'providers', title: 'settings.page.providers.title', group: 'opencode', icon: 'cloud' },
  { page: 'agents', title: 'settings.page.agents.title', group: 'opencode', icon: 'node-tree' },
  { page: 'assistants', title: 'mobile.tabs.assistant', group: 'opencode', icon: 'robot-2' },
  { page: 'behavior', title: 'settings.behavior.page.title', group: 'opencode', icon: 'brain' },
  { page: 'commands', title: 'settings.page.commands.title', group: 'opencode', icon: 'slash-commands-2' },
  { page: 'mcp', title: 'settings.page.mcp.title', group: 'opencode', icon: 'mcp' },
  { page: 'plugins', title: 'settings.page.plugins.title', group: 'opencode', icon: 'code-box' },
  { page: 'magic-prompts', title: 'settings.page.magicPrompts.title', group: 'content', icon: 'ai-generate-2' },
  { page: 'skills.installed', title: 'settings.page.skills.title', group: 'content', icon: 'book-open' },
  { page: 'usage', title: 'settings.page.usage.title', group: 'system', icon: 'bar-chart-2' },
  { page: 'voice', title: 'settings.page.voice.title', group: 'system', icon: 'mic' },
  { page: 'about', title: 'settings.page.about.title', group: 'system', icon: 'information' },
];

const settingsGroups = (['connection', 'personalization', 'workspace', 'opencode', 'content', 'system'] as const).map(group => ({
  group,
  entries: SETTINGS_ENTRIES.filter(entry => entry.group === group),
}));
const settingsTitles = new Map(SETTINGS_ENTRIES.map(entry => [entry.page, entry.title]));
settingsTitles.set('instances', 'mobile.settings.switchInstance');
settingsTitles.set('assistants', 'settings.page.assistants.title');
const pageTitle = (page: SettingsPageID) => t(settingsTitles.get(page) ?? 'settings.view.home.title');

// Match the outside shadows of the mobile Web filled search field.
const settingsSearchShadows = {
  light: '0 0 2px rgb(0 0 0 / 0.05), 0 0 12px rgb(0 0 0 / 0.06), 0 8px 20px -6px rgb(0 0 0 / 0.12)',
  dark: '0 0 2px rgb(0 0 0 / 0.3), 0 0 12px rgb(0 0 0 / 0.28), 0 8px 20px -6px rgb(0 0 0 / 0.4)',
};

function SettingsNavigationRow(props: {
  title: string;
  description?: string;
  icon?: Entry['icon'];
  selected?: boolean;
  separated: boolean;
  testID?: string;
  rowRef?: (node: ViewRef) => void;
  onPress: () => void;
}) {
  const rowStyle = () => {
    const { row, rowColumns, dividerWidth } = nativeDensity().settings;
    return {
      ...row,
      ...rowColumns,
      minHeight: row.minHeight - (props.separated ? dividerWidth : 0),
      ...(props.icon ? {} : { paddingVertical: 10 }),
    };
  };
  return <SettingsRow layout="flush" separated={props.separated}>
    <Button testID={props.testID} ref={props.rowRef} class="flex-row items-center active:bg-accent selected:bg-accent"
      style={rowStyle()} selected={props.selected}
      hoverStyle={{ backgroundColor: nativeAppearance.current()?.webTheme?.[colorScheme()].colors.interactive.hover ?? token('accent') }}
      focusVisibleStyle={{ outlineColor: token('ring'), outlineWidth: 2 }}
      accessibilityLabel={props.title} accessibilityHint={props.description} onPress={props.onPress}>
      <If when={props.icon}>{icon => <Icon name={icon()} size={16} />}</If>
      <View class="flex-1 min-w-0">
        <Text class="text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), lineHeight: 22, numberOfLines: 1 }}>{props.title}</Text>
        <If when={props.description}>{description => <Text class="text-muted-foreground opacity-70" style={{ ...nativeChatTextStyle('micro'), fontSize: 12, lineHeight: 16, numberOfLines: 2 }}>{description()}</Text>}</If>
      </View>
      <View class="opacity-60"><Icon name="arrow-right-s" size={16} color={token('muted-foreground')} /></View>
    </Button>
  </SettingsRow>;
}

/** Embeddable root content. The owner supplies the NavStack and connection flow. */
export function SettingsHome(props: SettingsCallbacks & { showTitle?: boolean; topInset?: number; bottomInset?: number; active?: boolean }) {
  const NativeSearch = nativeComponent<{ initialValue?: string; active: boolean; dark: boolean; hint: string; label: string; cancelLabel: string }, {
    ready: object; change: { value: string }; editing: { focused: boolean }; composition: { composing: boolean }; submit: object;
  }>('yuri.settings.search', { props: ['initialValue', 'active', 'dark', 'hint', 'label', 'cancelLabel'], events: ['ready', 'change', 'editing', 'composition', 'submit'] });
  const search = signal('');
  const focused = signal(false), composing = signal(false), selected = signal(0);
  const nativeReady = signal(false);
  const hasQuery = computed(() => search().trim().length > 0);
  const groups = computed(() => groupSettingsSearchResults(searchSettingsFields(search(), t, pageTitle)));
  const results = computed(() => groups().flatMap(group => group.rows));
  const selectedResult = () => results()[selected()] ?? results()[0];
  const active = () => props.active !== false && lifecycle() === 'active';
  const resultViews = new Map<string, ViewRef>();
  let input: InputRef | undefined;
  let nativeInput: NativeComponentRef | undefined;
  let scroll: ScrollRef | undefined;
  const headerCollapse = createOuterHeaderCollapse();
  const showTitle = () => props.showTitle !== false;
  effect(() => {
    if (active()) return;
    untracked(() => { if (focused()) blurSearch(); focused.set(false); composing.set(false); });
  });

  function blurSearch() {
    if (nativeReady()) nativeInput?.command('blur');
    else input?.blur();
  }
  function updateSearch(value: string) {
    if (value === search()) return;
    search.set(value);
    selected.set(0);
    scroll?.scrollTo({ y: 0, animated: false });
  }
  function clearSearch() {
    if (!active() || composing()) return;
    if (nativeReady()) nativeInput?.command('clear');
    updateSearch('');
  }
  function openResult(item: SettingsSearchItem) {
    if (!active()) return;
    focused.set(false);
    blurSearch();
    props.onOpen({ page: item.page, target: item.id });
  }
  function submitSearch() {
    const item = selectedResult();
    if (focused() && !composing() && item) openResult(item);
  }
  function moveSelection(delta: -1 | 1) {
    const rows = results();
    if (!active() || !focused() || composing() || !rows.length) return;
    const currentIndex = selected() < rows.length ? selected() : 0;
    const index = (currentIndex + delta + rows.length) % rows.length;
    selected.set(index);
    resultViews.get(rows[index].id)?.reveal({ vertical: 'nearest', animated: false });
  }
  effect(() => {
    if (!active() || !focused() || composing() || !hasQuery()) return;
    const dismiss = keymap.bind({ escape: clearSearch }, { when: 'always' });
    cleanup(dismiss);
    if (!results().length) return;
    const move = keymap.bind({ up: () => moveSelection(-1), down: () => moveSelection(1) }, { when: 'always', repeat: true });
    const submit = keymap.bind({ enter: submitSearch }, { when: 'always' });
    cleanup(move);
    cleanup(submit);
  });

  return <View class="flex-1 bg-background">
    <If when={showTitle()}><OuterHeader title={t('mobile.settings.placeholder.title')} collapse={headerCollapse} topInset={props.topInset} /></If>
    <Scroll testID="settings-home-scroll" ref={node => { scroll = node; }} scrollsToTop={props.active !== false} class="flex-1"
      style={showTitle() ? outerHeaderOverlap(props.topInset) : undefined} onScroll={headerCollapse.onScroll} scrollEventThrottle={16}
      keyboardShouldPersistTaps="handled" keyboardDismissMode="none"
      contentStyle={{
        ...nativeDensity().pages.settingsHome,
        paddingTop: showTitle() ? outerHeaderContentTop(props.topInset) : nativeDensity().pages.settingsHome.paddingTop + androidNavigationHeaderTopInset(),
        paddingBottom: (props.bottomInset ?? 0) + 40,
      }}>
      <View testID="settings-search-field" style={{ height: 44 }}>
        <If when={platform.os === 'ios'}>
          <NativeSearch ref={node => { nativeInput = node; }} class="absolute inset-0" style={{ pointerEvents: nativeReady() ? 'auto' : 'none' }}
            initialValue={nativeReady() ? undefined : search()} active={active()} dark={colorScheme() === 'dark'}
            hint={t('settings.view.search.placeholder')} label={t('settings.view.search.aria')} cancelLabel={t('settings.common.actions.cancel')}
            onReady={() => { input?.blur(); focused.set(false); composing.set(false); nativeReady.set(true); }}
            onChange={event => { if (active()) updateSearch(event.value); }}
            onEditing={event => { focused.set(event.focused && active()); if (!event.focused) composing.set(false); }}
            onComposition={event => composing.set(event.composing && active())} onSubmit={submitSearch} />
        </If>
        <If when={!nativeReady()}><View class="flex-row items-center"
          style={{ height: 44, borderRadius: 20, paddingHorizontal: 8, gap: 6, ...(platform.os === 'android' ? { borderWidth: 0.5, borderColor: `color-mix(in srgb, ${token('border')} 60%, transparent)` } : { boxShadow: settingsSearchShadows[colorScheme()] }), ...(focused() ? { outlineColor: token('ring'), outlineWidth: 2 } : {}) }}>
          <View accessible={false} class="absolute inset-0 bg-card opacity-70 android:opacity-100" style={{ borderRadius: 20, pointerEvents: 'none' }} />
          <Icon name="search" size={16} color={token('muted-foreground')} />
          <Input ref={node => { input = node; }} testID="settings-search" class="flex-1 min-w-0 bg-transparent text-foreground android:placeholder:text-foreground/70"
            style={{ ...nativeChatTextStyle('uiLabel'), height: 44, paddingHorizontal: 0, paddingVertical: 0, borderWidth: 0, placeholderColor: platform.os === 'android' ? undefined : token('muted-foreground') }}
            value={search()} onChange={event => updateSearch(event.value)}
            onFocus={() => focused.set(true)} onBlur={() => { focused.set(false); composing.set(false); }}
            onCompositionChange={event => composing.set(event.composing)}
            returnKeyType="search" submitBehavior="submit" onSubmit={submitSearch}
            autoCapitalize="none" autoCorrect={false} placeholder={t('settings.view.search.placeholder')} accessibilityLabel={t('settings.view.search.aria')} />
          <If when={hasQuery()}><Button testID="settings-search-clear" class="items-center justify-center rounded hover:bg-accent active:bg-accent"
            style={{ width: 28, height: 28 }} hitSlop={8} accessibilityLabel={t('settings.view.search.clear')} onPress={clearSearch}>
            <Icon name="close" size={14} color={token('muted-foreground')} />
          </Button></If>
        </View></If>
      </View>
      <If when={hasQuery()} else={() => <Each of={settingsGroups} key={group => group.group}>{group =>
        <SettingsGroup label={t(`settings.view.navigation.groups.${group().group}`)}>
          <Each of={group().entries} key={entry => entry.page}>{(entry, index) =>
            <SettingsNavigationRow testID={`settings-nav-${entry().page}`} title={pageTitle(entry().page)} icon={entry().icon} separated={index() > 0} onPress={() => {
              if (entry().page === 'assistants' && props.onAssistants) props.onAssistants();
              else props.onOpen({ page: entry().page });
            }} />
          }</Each>
        </SettingsGroup>
      }</Each>}>
        <If when={!groups().length}><Text testID="settings-search-empty" class="px-2 py-6 text-center text-muted-foreground" style={nativeChatTextStyle('uiLabel')}>{t('settings.view.search.noResults')}</Text></If>
        <Each of={groups()} key={group => group.page}>{group =>
          <SettingsGroup label={pageTitle(group().page)}>
            <Each of={group().rows} key={item => item.id}>{(item, index) => {
              const id = item().id;
              cleanup(() => resultViews.delete(id));
              const description = () => { const key = item().description; return key ? t(key) : undefined; };
              return <SettingsNavigationRow testID={`settings-search-${id}`} title={t(item().title)}
                description={description()} selected={selectedResult()?.id === id}
                separated={index() > 0} rowRef={node => { resultViews.set(id, node); }} onPress={() => openResult(item())} />;
            }}</Each>
          </SettingsGroup>
        }</Each>
      </If>
    </Scroll>
  </View>;
}

/** Render inside the application's NavStack; route.entity opens the third level. */
export function SettingsPage(props: SettingsCallbacks & SettingsRoute & { directory?: string; active?: boolean; retention?: RetentionController; operationToken?: SettingsHostOperation | null; selectedEntity?: string }) {
  if (props.page === 'projects') return <SettingsProjectsPage {...props} />;
  const collectionNavigation = signal<SettingsCollectionNavigation>({ blocked: false, back: () => undefined });
  const header = createSettingsHeader();
  const entry = SETTINGS_ENTRIES.find(item => item.page === props.page);
  return <NavPage title={entry ? t(entry.title) : t('settings.view.home.title')} headerBackTitle="" overlayContent class="flex-1 bg-background" headerRight={header.render()}
    popOnBack={!collectionNavigation().blocked} popOnSwipe={!collectionNavigation().blocked}
    onBackPress={() => { if (collectionNavigation().blocked) collectionNavigation().back(); }}>
    <If when={props.page === 'appearance' || props.page === 'chat'}><SettingsPreferences {...props} registerHeader={header.register} onCollectionNavigation={next => { collectionNavigation.set(next); props.onCollectionNavigation?.(next); }} /></If>
    <If when={props.page === 'git'}><SettingsGit {...props} active={props.active} /></If>
    <If when={props.page === 'usage'}><SettingsUsage {...props} active={props.active} selectedEntity={props.selectedEntity} /></If>
    <If when={props.page === 'usage-insights'}><UsageInsightsPage {...props} registerHeader={header.register} active={props.active} /></If>
    <If when={props.page === 'about'}><SettingsAbout target={props.target} active={props.active} /></If>
    <If when={props.page === 'archived-sessions'}><SettingsArchive {...props} /></If>
    <If when={props.page === 'magic-prompts'}><SettingsMagicPrompts {...props} selectedEntity={props.selectedEntity} /></If>
    <If when={['providers', 'agents', 'commands', 'mcp', 'plugins', 'skills.installed'].includes(props.page)}>
      <SettingsCollection {...props} registerHeader={header.register} active={props.active} selectedEntity={props.selectedEntity} onCollectionNavigation={next => { collectionNavigation.set(next); props.onCollectionNavigation?.(next); }} />
    </If>
    <If when={!['appearance', 'chat', 'providers', 'agents', 'commands', 'mcp', 'plugins', 'skills.installed', 'git', 'usage', 'usage-insights', 'about', 'archived-sessions', 'magic-prompts', 'projects'].includes(props.page)}>
      <SettingsBasics {...props} registerHeader={header.register} active={props.active} operationToken={props.operationToken} />
    </If>
  </NavPage>;
}
