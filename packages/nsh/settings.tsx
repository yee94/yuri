import { cleanup, colorScheme, computed, effect, keymap, lifecycle, nativeComponent, platform, Scroll, signal, Text, token, untracked, View, type InputRef, type NativeComponentRef, type ScrollRef, type ViewRef } from 'nsh';
import { runningPackage, shellInfo } from 'nsh/updater';
import { createOuterHeaderCollapse, OuterHeader, outerHeaderOverlap } from './outer-header';
import { outerHeaderContentTop } from './outer-header-core';
import { nativeAppearance, nativeChatTextStyle, nativeDensity } from './appearance';
import { Button, Input } from 'nsh/base';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { NavPage } from './navigation-page';
import { Icon } from './Icon';
import { t } from './i18n';
import { app } from './state';
import { createStore } from './kit';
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
import { createSettingsHeader, SETTINGS_ICON_TONES, settingsCanvasStyle, settingsCardStyle, SettingsGroup, SettingsIconTile, settingsPalette, SettingsRow, settingsSearchSurfaceStyle, type SettingsHeaderRegistration, type SettingsHostOperation } from './settings-controls';

export type SettingsPageID = 'instances' | 'usage-insights' | 'appearance' | 'chat' | 'notifications' | 'sessions' | 'archived-sessions' | 'summary-ai' | 'projects' | 'git' | 'providers' | 'agents' | 'assistants' | 'behavior' | 'commands' | 'mcp' | 'plugins' | 'magic-prompts' | 'skills.installed' | 'usage' | 'voice' | 'about';
export type SettingsRoute = { page: SettingsPageID; entity?: string; create?: boolean; target?: string; directory?: string; collectionDraft?: SettingsCollectionDraft };
export type SettingsCallbacks = SettingsCollectionCallbacks & {
  onOpen: (route: SettingsRoute) => void; onBack: () => void; onConnect: () => void; onEditConnection?: (id: string) => void;
  registerHeader?: SettingsHeaderRegistration; onProjects?: () => void; onAssistants?: () => void;
  onManageQuotaCredentials?: (provider: QuotaCredentialProvider, providerName: string, directory?: string) => void;
  onAppearanceChange?: (value: 'system' | 'light' | 'dark') => void;
};
type GroupID = 'connection' | 'personalization' | 'workspace' | 'opencode' | 'content' | 'system';
type IconName = Parameters<typeof Icon>[0]['name'];
type Entry = { page: SettingsPageID; title: I18nKey; group: GroupID; icon: IconName };

const ENTRY_SPECS: readonly (readonly [SettingsPageID, I18nKey, GroupID, IconName])[] = [
  ['instances', 'mobile.connect.saved.title', 'connection', 'server'], ['usage-insights', 'usageInsights.title', 'connection', 'bar-chart-2'],
  ['appearance', 'settings.page.appearance.title', 'personalization', 'palette'], ['chat', 'settings.page.chat.title', 'personalization', 'chat-ai-3'],
  ['notifications', 'settings.page.notifications.title', 'personalization', 'notification-3'], ['sessions', 'settings.page.sessions.title', 'personalization', 'chat-history'],
  ['archived-sessions', 'settings.page.archivedSessions.title', 'personalization', 'archive'], ['summary-ai', 'settings.page.summaryAI.title', 'personalization', 'ai-generate-2'],
  ['projects', 'settings.page.projects.title', 'workspace', 'folders'], ['git', 'settings.page.git.title', 'workspace', 'git-branch'],
  ['providers', 'settings.page.providers.title', 'opencode', 'cloud'], ['agents', 'settings.page.agents.title', 'opencode', 'node-tree'],
  ['assistants', 'mobile.tabs.assistant', 'opencode', 'robot-2'], ['behavior', 'settings.behavior.page.title', 'opencode', 'brain'],
  ['commands', 'settings.page.commands.title', 'opencode', 'slash-commands-2'], ['mcp', 'settings.page.mcp.title', 'opencode', 'mcp'],
  ['plugins', 'settings.page.plugins.title', 'opencode', 'code-box'], ['magic-prompts', 'settings.page.magicPrompts.title', 'content', 'ai-generate-2'],
  ['skills.installed', 'settings.page.skills.title', 'content', 'book-open'], ['usage', 'settings.page.usage.title', 'system', 'bar-chart-2'],
  ['voice', 'settings.page.voice.title', 'system', 'mic'], ['about', 'settings.page.about.title', 'system', 'information'],
];
export const SETTINGS_ENTRIES: readonly Entry[] = ENTRY_SPECS.map(([page, title, group, icon]) => ({ page, title, group, icon }));

const settingsGroups = (['personalization', 'workspace', 'opencode', 'content', 'system'] as const).map(group => ({ group, entries: SETTINGS_ENTRIES.filter(e => e.group === group) }));
const settingsTitles = new Map<SettingsPageID, I18nKey>([...SETTINGS_ENTRIES.map(e => [e.page, e.title] as const), ['instances', 'mobile.settings.switchInstance'], ['assistants', 'settings.page.assistants.title']]);
const pageTitle = (page: SettingsPageID) => t(settingsTitles.get(page) ?? 'settings.view.home.title');

function entryTrailingValue(page: SettingsPageID): string | undefined {
  if (page === 'appearance') return t(`settings.yuri.visual.option.themeMode.${nativeAppearance.current()?.mode ?? 'system'}` as I18nKey);
  if (page === 'projects') return app.projects().length > 0 ? String(app.projects().length) : undefined;
  if (page === 'assistants') return app.bots().length > 0 ? String(app.bots().length) : undefined;
  if (page !== 'about') return undefined;
  try { const v = runningPackage()?.version ?? shellInfo()?.version; return v ? (v.startsWith('v') ? v : `v${v}`) : undefined; } catch { return undefined; }
}

function SettingsInstanceHeroCard(props: { onOpen: (route: SettingsRoute) => void }) {
  const palette = () => settingsPalette(), conn = () => app.connection(), online = () => app.online();
  const statusLabel = () => !online() ? t('mobile.connect.connecting') : t(conn()?.transport === 'relay' ? 'mobile.instances.status.connectedRelay' : conn()?.transport === 'direct' ? 'mobile.instances.status.connectedDirect' : 'mobile.instances.status.connected');
  return <View class="overflow-hidden" style={settingsCardStyle(26)}>
    <Button testID="settings-nav-instances" class="flex-row items-center min-w-0" style={{ paddingHorizontal: 16, paddingVertical: 14, minHeight: 80, gap: 14 }}
      hoverStyle={{ backgroundColor: palette().rowHover }} focusVisibleStyle={{ outlineColor: token('ring'), outlineWidth: 2 }}
      accessibilityLabel={pageTitle('instances')} onPress={() => props.onOpen({ page: 'instances' })}>
      <SettingsIconTile icon="server" gradient={SETTINGS_ICON_TONES.instances} size={52} iconSize={24} radius={16} statusDotColor={online() ? palette().onlineDot : palette().offlineDot} />
      <View class="flex-1 min-w-0" style={{ gap: 3 }}>
        <View class="flex-row items-center min-w-0" style={{ gap: 8 }}>
          <Text style={{ ...nativeChatTextStyle('uiLabel'), fontSize: 17, fontWeight: '600', lineHeight: 22, color: palette().label, numberOfLines: 1, flexShrink: 1 }}>{conn()?.label?.trim() || pageTitle('instances')}</Text>
          <View class="shrink-0 items-center justify-center" style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: online() ? palette().onlineBg : palette().offlineBg }}>
            <Text style={{ fontSize: 11, fontWeight: '600', lineHeight: 15, color: online() ? palette().onlineText : palette().offlineText, numberOfLines: 1 }}>{statusLabel()}</Text>
          </View>
        </View>
        <Text style={{ ...nativeChatTextStyle('micro'), fontSize: 13, lineHeight: 18, color: palette().secondaryLabel, numberOfLines: 1 }}>{pageTitle('instances')}</Text>
      </View>
      <Icon name="arrow-right-s" size={18} color={palette().chevron} />
    </Button>
  </View>;
}

function SettingsNavigationRow(props: { title: string; description?: string; value?: string; page?: SettingsPageID; icon?: IconName; selected?: boolean; separated: boolean; testID?: string; rowRef?: (node: ViewRef) => void; onPress: () => void }) {
  const p = () => settingsPalette(), iconTone = () => (props.page ? SETTINGS_ICON_TONES[props.page] : undefined) ?? ['#64748B', '#475569'];
  return <SettingsRow layout="flush" separated={props.separated} dividerInset={props.icon ? nativeDensity().settings.navigationDividerInset : nativeDensity().settings.dividerInset}>
    <Button testID={props.testID} ref={props.rowRef} class="flex-row items-center active:bg-accent selected:bg-accent"
      style={{ ...nativeDensity().settings.row, ...nativeDensity().settings.rowColumns, paddingVertical: 10 }} selected={props.selected}
      hoverStyle={{ backgroundColor: p().rowHover }} focusVisibleStyle={{ outlineColor: token('ring'), outlineWidth: 2 }}
      accessibilityLabel={props.title} accessibilityHint={props.description} onPress={props.onPress}>
      <If when={props.icon}>{icon => <SettingsIconTile icon={icon()} gradient={iconTone()} />}</If>
      <View class="flex-1 min-w-0">
        <Text style={{ ...nativeChatTextStyle('uiLabel'), lineHeight: 22, color: p().label, numberOfLines: 1 }}>{props.title}</Text>
        <If when={props.description}>{desc => <Text style={{ ...nativeChatTextStyle('micro'), fontSize: 12, lineHeight: 16, color: p().secondaryLabel, numberOfLines: 2 }}>{desc()}</Text>}</If>
      </View>
      <If when={!!props.value}>{() => <Text style={{ ...nativeChatTextStyle('uiLabel'), fontSize: 14, lineHeight: 20, color: p().value, fontVariant: ['tabular-nums'], maxWidth: 112, numberOfLines: 1 }}>{props.value}</Text>}</If>
      <Icon name="arrow-right-s" size={16} color={p().chevron} />
    </Button>
  </SettingsRow>;
}

/** Embeddable root content. The owner supplies the NavStack and connection flow. */
export function SettingsHome(props: SettingsCallbacks & { showTitle?: boolean; topInset?: number; bottomInset?: number; active?: boolean }) {
  const NativeSearch = nativeComponent<{ initialValue?: string; active: boolean; dark: boolean; hint: string; label: string; cancelLabel: string }, { ready: object; change: { value: string }; editing: { focused: boolean }; composition: { composing: boolean }; submit: object }>('yuri.settings.search', { props: ['initialValue', 'active', 'dark', 'hint', 'label', 'cancelLabel'], events: ['ready', 'change', 'editing', 'composition', 'submit'] });
  const [s, setS] = createStore({ search: '', focused: false, composing: false, selected: 0, nativeReady: false });
  const hasQuery = computed(() => s.search().trim().length > 0);
  const groups = computed(() => groupSettingsSearchResults(searchSettingsFields(s.search(), t, pageTitle)));
  const results = computed(() => groups().flatMap(g => g.rows));
  const selectedResult = () => results()[s.selected()] ?? results()[0];
  const active = () => props.active !== false && lifecycle() === 'active', showTitle = () => props.showTitle !== false;
  const resultViews = new Map<string, ViewRef>(), headerCollapse = createOuterHeaderCollapse();
  let input: InputRef | undefined, nativeInput: NativeComponentRef | undefined, scroll: ScrollRef | undefined;

  const blurSearch = () => { if (s.nativeReady()) nativeInput?.command('blur'); else input?.blur(); };
  const updateSearch = (value: string) => { if (value === s.search()) return; setS({ search: value, selected: 0 }); scroll?.scrollTo({ y: 0, animated: false }); };
  const clearSearch = () => { if (!active() || s.composing()) return; if (s.nativeReady()) nativeInput?.command('clear'); updateSearch(''); };
  const openResult = (item: SettingsSearchItem) => { if (!active()) return; setS('focused', false); blurSearch(); props.onOpen({ page: item.page, target: item.id }); };
  const submitSearch = () => { const item = selectedResult(); if (s.focused() && !s.composing() && item) openResult(item); };
  const moveSelection = (delta: -1 | 1) => {
    const rows = results();
    if (!active() || !s.focused() || s.composing() || !rows.length) return;
    const index = ((s.selected() < rows.length ? s.selected() : 0) + delta + rows.length) % rows.length;
    setS('selected', index); resultViews.get(rows[index].id)?.reveal({ vertical: 'nearest', animated: false });
  };
  effect(() => { if (!active()) untracked(() => { if (s.focused()) blurSearch(); setS({ focused: false, composing: false }); }); });
  effect(() => {
    if (!active() || !s.focused() || s.composing() || !hasQuery()) return;
    cleanup(keymap.bind({ escape: clearSearch }, { when: 'always' }));
    if (!results().length) return;
    cleanup(keymap.bind({ up: () => moveSelection(-1), down: () => moveSelection(1) }, { when: 'always', repeat: true }));
    cleanup(keymap.bind({ enter: submitSearch }, { when: 'always' }));
  });

  return <View class="flex-1" style={settingsCanvasStyle()}>
    <If when={showTitle()}><OuterHeader title={t('mobile.settings.placeholder.title')} collapse={headerCollapse} topInset={props.topInset} fadeColor={settingsPalette().canvas} /></If>
    <Scroll testID="settings-home-scroll" ref={n => { scroll = n; }} scrollsToTop={props.active !== false} class="flex-1"
      style={showTitle() ? outerHeaderOverlap(props.topInset) : undefined} onScroll={headerCollapse.onScroll} scrollEventThrottle={16} keyboardShouldPersistTaps="handled" keyboardDismissMode="none"
      contentStyle={{ ...nativeDensity().pages.settingsHome, paddingTop: showTitle() ? outerHeaderContentTop(props.topInset) : nativeDensity().pages.settingsHome.paddingTop + androidNavigationHeaderTopInset(), paddingBottom: (props.bottomInset ?? 0) + 40 }}>
      <View testID="settings-search-field" style={{ height: 44 }}>
        <If when={platform.os === 'ios'}>
          <NativeSearch ref={n => { nativeInput = n; }} class="absolute inset-0" style={{ pointerEvents: s.nativeReady() ? 'auto' : 'none' }}
            initialValue={s.nativeReady() ? undefined : s.search()} active={active()} dark={colorScheme() === 'dark'}
            hint={t('settings.view.search.placeholder')} label={t('settings.view.search.aria')} cancelLabel={t('settings.common.actions.cancel')}
            onReady={() => { input?.blur(); setS({ focused: false, composing: false, nativeReady: true }); }}
            onChange={e => { if (active()) updateSearch(e.value); }} onEditing={e => { setS('focused', e.focused && active()); if (!e.focused) setS('composing', false); }}
            onComposition={e => setS('composing', e.composing && active())} onSubmit={submitSearch} />
        </If>
        <If when={!s.nativeReady()}><View class="flex-row items-center" style={settingsSearchSurfaceStyle(s.focused())}>
          <Icon name="search" size={16} color={settingsPalette().value} />
          <Input ref={n => { input = n; }} testID="settings-search" class="flex-1 min-w-0 bg-transparent text-foreground android:placeholder:text-foreground/70"
            style={{ ...nativeChatTextStyle('uiLabel'), height: 44, paddingHorizontal: 0, paddingVertical: 0, borderWidth: 0, color: settingsPalette().label, placeholderColor: platform.os === 'android' ? undefined : settingsPalette().value }}
            value={s.search()} onChange={e => updateSearch(e.value)} onFocus={() => setS('focused', true)} onBlur={() => setS({ focused: false, composing: false })}
            onCompositionChange={e => setS('composing', e.composing)} returnKeyType="search" submitBehavior="submit" onSubmit={submitSearch}
            autoCapitalize="none" autoCorrect={false} placeholder={t('settings.view.search.placeholder')} accessibilityLabel={t('settings.view.search.aria')} />
          <If when={hasQuery()}><Button testID="settings-search-clear" class="items-center justify-center rounded-full" style={{ width: 22, height: 22, backgroundColor: colorScheme() === 'dark' ? 'rgba(118, 118, 128, 0.28)' : 'rgba(120, 120, 128, 0.14)' }} hitSlop={8} accessibilityLabel={t('settings.view.search.clear')} onPress={clearSearch}><Icon name="close" size={12} color={settingsPalette().secondaryLabel} /></Button></If>
        </View></If>
      </View>
      <If when={hasQuery()} else={() => <>
        <SettingsInstanceHeroCard onOpen={props.onOpen} />
        <Each of={settingsGroups} key={g => g.group}>{g => <SettingsGroup label={t(`settings.view.navigation.groups.${g().group}`)}>
          <Each of={g().entries} key={e => e.page}>{(e, i) => <SettingsNavigationRow testID={`settings-nav-${e().page}`} page={e().page} title={pageTitle(e().page)} value={entryTrailingValue(e().page)} icon={e().icon} separated={i() > 0} onPress={() => { if (e().page === 'assistants' && props.onAssistants) props.onAssistants(); else props.onOpen({ page: e().page }); }} />}</Each>
        </SettingsGroup>}</Each>
      </>}>
        <If when={!groups().length}><Text testID="settings-search-empty" class="px-2 py-6 text-center" style={{ ...nativeChatTextStyle('uiLabel'), color: settingsPalette().secondaryLabel }}>{t('settings.view.search.noResults')}</Text></If>
        <Each of={groups()} key={g => g.page}>{g => <SettingsGroup label={pageTitle(g().page)}>
          <Each of={g().rows} key={item => item.id}>{(item, i) => {
            const id = item().id; cleanup(() => resultViews.delete(id));
            return <SettingsNavigationRow testID={`settings-search-${id}`} title={t(item().title)} description={item().description ? t(item().description!) : undefined}
              selected={selectedResult()?.id === id} separated={i() > 0} rowRef={n => { resultViews.set(id, n); }} onPress={() => openResult(item())} />;
          }}</Each>
        </SettingsGroup>}</Each>
      </If>
    </Scroll>
  </View>;
}

/** Render inside the application's NavStack; route.entity opens the third level. */
export function SettingsPage(props: SettingsCallbacks & SettingsRoute & { directory?: string; active?: boolean; retention?: RetentionController; operationToken?: SettingsHostOperation | null; selectedEntity?: string }) {
  if (props.page === 'projects') return <SettingsProjectsPage {...props} />;
  const collectionNav = signal<SettingsCollectionNavigation>({ blocked: false, back: () => undefined }), header = createSettingsHeader();
  const entry = SETTINGS_ENTRIES.find(item => item.page === props.page);
  const onCollectionNav = (next: SettingsCollectionNavigation) => { collectionNav.set(next); props.onCollectionNavigation?.(next); };
  const collectionPages: readonly SettingsPageID[] = ['providers', 'agents', 'commands', 'mcp', 'plugins', 'skills.installed'];
  const dedicatedPages: readonly SettingsPageID[] = ['appearance', 'chat', 'git', 'usage-insights', 'usage', 'about', 'archived-sessions', 'magic-prompts', 'projects', ...collectionPages];
  return <NavPage title={entry ? t(entry.title) : t('settings.view.home.title')} headerBackTitle="" overlayContent class="flex-1" style={header.canvasStyle?.()} fadeColor={header.fadeColor?.()} headerRight={header.render()}
    popOnBack={!collectionNav().blocked} popOnSwipe={!collectionNav().blocked} onBackPress={() => { if (collectionNav().blocked) collectionNav().back(); }}>
    <If when={props.page === 'appearance' || props.page === 'chat'}><SettingsPreferences {...props} registerHeader={header.register} onCollectionNavigation={onCollectionNav} /></If>
    <If when={props.page === 'git'}><SettingsGit {...props} active={props.active} /></If>
    <If when={props.page === 'usage'}><SettingsUsage {...props} active={props.active} selectedEntity={props.selectedEntity} /></If>
    <If when={props.page === 'usage-insights'}><UsageInsightsPage {...props} registerHeader={header.register} active={props.active} /></If>
    <If when={props.page === 'about'}><SettingsAbout target={props.target} active={props.active} /></If>
    <If when={props.page === 'archived-sessions'}><SettingsArchive {...props} registerHeader={header.register} /></If>
    <If when={props.page === 'magic-prompts'}><SettingsMagicPrompts {...props} registerHeader={header.register} selectedEntity={props.selectedEntity} /></If>
    <If when={collectionPages.includes(props.page)}><SettingsCollection {...props} registerHeader={header.register} active={props.active} selectedEntity={props.selectedEntity} onCollectionNavigation={onCollectionNav} /></If>
    <If when={!dedicatedPages.includes(props.page)}><SettingsBasics {...props} registerHeader={header.register} active={props.active} operationToken={props.operationToken} /></If>
  </NavPage>;
}
