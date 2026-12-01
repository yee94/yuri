import { cleanup, computed, effect, host, lifecycle, List, signal, Text, token, untracked, View, type InputRef } from 'nsh';
import { AlertDialog, Button, Input } from 'nsh/base';
import { nativeChatTextStyle, nativeDensity } from './appearance';
import { t } from './i18n';
import { Icon } from './Icon';
import { runtimeEventFrom, text, type ChatTarget, type Row } from './model';
import { app, epoch } from './state';
import { createPageOperations } from './page-operations';
import { createReadSWR } from './read-swr';
import { assistantContacts, assistantPreview, assistantRequest, markAssistantCatalogRead, mutateAssistant, readAssistantSnapshot, snapshotBots, type AssistantFence } from './assistants-core';
import { AssistantSwipeRow } from './assistants-swipe';
import { AssistantAvatar } from './assistants-avatar-live';
import { createOuterHeaderCollapse, OuterHeader, OuterHeaderAction, OuterHeaderAddMenu, outerHeaderOverlap } from './outer-header';
import { OUTER_HEADER_EXPANDED } from './outer-header-core';
import { AssistantWallpaper } from './assistants-workspace';

export { AssistantDetails } from './assistants-details';
export { AssistantSettings } from './assistants-settings';
export { AssistantAvatar } from './assistants-avatar-live';
export const assistantChatTarget = (bot: Row): ChatTarget => ({ kind: 'assistant', id: text(bot.id), title: text(bot.name), directory: text(bot.effectiveWorkspacePath) });
export type AssistantHomeProps = {
  onOpenChat: (target: ChatTarget) => void;
  onCreate: () => void;
  onEdit: (bot: Row) => void;
  onOpenSettings?: () => void;
  active?: boolean;
  topInset?: number;
  bottomInset?: number;
  wallpaper?: boolean;
};
export function AssistantHome(props: AssistantHomeProps) {
  const operations = createPageOperations(() => props.active !== false && app.tab() === 1);
  let alive = true, revision = -1;
  const swr = createReadSWR(epoch);
  cleanup(() => { alive = false; swr.suspend(); });
  const fence = { current: () => alive && operations.current() };
  const capture = (): AssistantFence => { const lane = operations.capture(); return { current: () => alive && lane.current(), request: lane.request }; };
  const loading = signal(false), busy = signal(false), error = signal(''), search = signal(''), searching = signal(false), capability = signal<Row | null>(null), enabled = signal<boolean | null>(null), pullRefreshing = signal(false);
  const resolved = () => enabled() !== null;
  const revealed = signal<string | null>(null);
  let searchInput: InputRef | undefined;
  operations.onRetire(() => { swr.suspend(); loading.set(false); busy.set(false); pullRefreshing.set(false); revealed.set(null); searchInput?.blur(); });
  const catalog = computed(() => assistantContacts(app.bots(), search()));
  const visibleIDs = signal(new Set<string>());
  const entries = computed(() => capability()?.supported !== true || capability()?.enabled !== true || enabled() !== true ? [] : [
    ...(catalog().pinned ? [{ bot: catalog().pinned!, pinned: true }] : []),
    ...catalog().others.map(bot => ({ bot, pinned: false })),
  ]);
  const foreground = () => fence.current() && props.active !== false && app.tab() === 1 && lifecycle() === 'active';
  function load(refreshCapability = true, force = true): Promise<void> {
    if (!operations.current()) return Promise.resolve();
    const fence = capture();
    return swr.load(async ticket => {
      const current = () => ticket() && fence.current();
      loading.set(true);
      try {
        const cap = !refreshCapability && capability() ? capability()! : await assistantRequest(fence, '/api/yuri/assistants/capability');
        if (!current()) return false;
        if (typeof cap.supported !== 'boolean' || typeof cap.enabled !== 'boolean') throw new Error(t('assistants.state.unavailable'));
        if (!cap.supported || !cap.enabled) { capability.set(cap); enabled.set(false); error.set(''); return true; }
        const snapshot = await readAssistantSnapshot(fence);
        if (!current() || Number(snapshot.revision) < revision) return false;
        revision = Number(snapshot.revision);
        capability.set(cap); enabled.set(snapshot.enabled === true); app.bots.set(snapshotBots(snapshot)); error.set('');
        return true;
      } catch (failure) {
        if (current()) error.set(failure instanceof Error ? failure.message : String(failure));
        return false;
      } finally { if (current()) loading.set(false); }
    }, force);
  }
  effect(() => {
    const active = foreground();
    if (!active) return;
    untracked(() => { void load(true, false); });
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined;
    const next = () => {
      if (stopped || !foreground()) return;
      timer = setTimeout(async () => {
        if (stopped || !foreground()) return;
        if (!loading()) await load(false);
        if (stopped || !foreground()) return;
        next();
      }, app.bots().some(bot => bot.working === true || !!bot.activeContactTurn) ? 2500 : 15000);
    };
    untracked(next);
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  });
  let tipTimer: ReturnType<typeof setTimeout> | undefined;
  const stopEvents = host.on('runtime.event', payload => {
    const event = runtimeEventFrom(payload);
    if (!event || event.key !== 'global' || !['assistants-changed', 'yuri:assistants-changed', 'contact-turn-start', 'contact-turn-end', 'yuri:contact-turn-start', 'yuri:contact-turn-end', 'event-stream-ready', 'yuri:event-stream-ready', 'reconnected'].includes(event.type)) return;
    swr.invalidate();
    if (!foreground() || tipTimer) return;
    tipTimer = setTimeout(() => { tipTimer = undefined; if (foreground()) void load(false, false); }, 120);
  });
  cleanup(() => { stopEvents(); if (tipTimer) clearTimeout(tipTimer); });
  async function perform(work: (fence: AssistantFence) => Promise<void>) {
    if (busy() || !fence.current()) return;
    const captured = capture();
    busy.set(true); error.set('');
    try { await work(captured); }
    catch (failure) { if (captured.current()) error.set(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (captured.current()) busy.set(false); }
  }
  async function remove(bot: Row) {
    const fence = capture();
    const answer = await AlertDialog.show({ title: t('assistants.settings.delete'), description: t('assistants.settings.deleteConfirm', { name: text(bot.name) }), actions: [{ id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' }, { id: 'delete', label: t('assistants.settings.delete'), role: 'destructive' }] });
    if (!fence.current() || answer.action !== 'delete') return;
    await mutateAssistant(fence, bot, null);
    if (!fence.current()) return;
    swr.invalidate(); swr.suspend(); app.bots.set(app.bots().filter(item => item.id !== bot.id));
    await load();
    if (!fence.current()) return;
  }
  async function menu(bot: Row) {
    if (busy() || !operations.current()) return;
    const fence = capture();
    const answer = await AlertDialog.show({ title: text(bot.name), presentation: 'actionSheet', actions: [
      ...(bot.pinnedAt !== undefined ? [{ id: 'pin', label: t(bot.pinnedAt == null ? 'assistants.menu.pin' : 'assistants.menu.unpin') }] : []),
      { id: 'edit', label: t('assistants.menu.edit') },
      { id: 'delete', label: t('assistants.settings.delete'), role: 'destructive' },
      { id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' },
    ] });
    if (!fence.current()) return;
    if (answer.action === 'edit') props.onEdit(bot);
    if (answer.action === 'delete') await perform(() => remove(bot));
    if (!fence.current()) return;
    if (answer.action === 'pin') await perform(async () => {
      const saved = await mutateAssistant(fence, bot, { pinned: bot.pinnedAt == null });
      if (!fence.current()) return;
      swr.invalidate(); swr.suspend(); app.bots.set(app.bots().map(item => item.id === bot.id ? { ...item, ...saved } : item));
      await load();
      if (!fence.current()) return;
    });
  }
  function card(entry: () => { bot: Row; pinned: boolean }) {
    const bot = () => entry().bot, pinned = () => entry().pinned;
    return <AssistantSwipeRow binding={entry()} generation={epoch()} id={text(bot().id)} name={text(bot().name)} pinned={pinned()} disabled={busy() || !fence.current()} revealed={revealed()} onReveal={id => revealed.set(id)} onOpen={() => props.onOpenChat(assistantChatTarget(bot()))} onEdit={() => props.onEdit(bot())} onDelete={() => { const current = bot(); void perform(() => remove(current)); }} onMenu={() => { void menu(bot()); }}>
        <View class="items-center justify-center" style={{ flexShrink: 0 }}>
          <AssistantAvatar bot={bot()} size={pinned() ? 64 : 44} active={foreground() && visibleIDs().has(text(bot().id))} />
          <If when={bot().working === true || !!bot().activeContactTurn}><View class="absolute bottom-0 right-0 w-2 h-2 bg-primary rounded-full" accessibilityLabel={t('assistants.contact.working')} /></If>
          <If when={pinned() && Number(bot().unreadCount) > 0}><View class="absolute -top-1 -right-1 rounded-full bg-primary min-w-5 px-1 items-center justify-center" accessibilityLabel={t('assistants.unread.label', { count: Number(bot().unreadCount) })}><Text class="text-xs text-primary-foreground">{Number(bot().unreadCount) > 99 ? '99+' : String(bot().unreadCount)}</Text></View></If>
        </View>
        <View class={pinned() ? 'items-center gap-1' : 'flex-1 gap-1'} style={pinned() ? { width: 96, minWidth: 0, maxWidth: 96 } : undefined}>
          <Text class={pinned() ? 'font-medium text-foreground' : 'font-semibold text-foreground'} style={{ width: '100%', minWidth: 0, fontSize: pinned() ? 14 : 15, lineHeight: pinned() ? 20 : 24, textAlign: pinned() ? 'center' : 'left', numberOfLines: 1, textOverflow: 'ellipsis' }}>{text(bot().name)}</Text>
          <If when={!pinned()}><Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1, textOverflow: 'ellipsis', lineHeight: 16 }}>{assistantPreview(bot(), t)}</Text></If>
        </View>
        <If when={!pinned() && Number(bot().unreadCount) > 0}><View class="rounded-full bg-primary min-w-5 px-1 items-center justify-center" accessibilityLabel={t('assistants.unread.label', { count: Number(bot().unreadCount) })}><Text class="text-xs text-primary-foreground">{Number(bot().unreadCount) > 99 ? '99+' : String(bot().unreadCount)}</Text></View></If>
    </AssistantSwipeRow>;
  }
  const headerCollapse = createOuterHeaderCollapse();
  const headerHeight = () => OUTER_HEADER_EXPANDED + (props.topInset ?? 0);
  const addMenu = {
    testID: 'assistants-open-menu',
    get label() { return t('assistants.settings.create'); },
    get active() { return foreground() && capability()?.supported === true && enabled() === true; },
    get options() {
      return [{ testID: 'assistants-option-create', label: t('assistants.settings.create'), icon: 'add', symbol: 'plus', onSelect: () => props.onCreate() }] as const;
    },
  };
  // Search, errors and the disabled guide sit in flow under the header; the list then stays below them, not under the header.
  const hasNotice = () => searching() || capability()?.supported === false || enabled() === false;
  return <View class="flex-1" testID="assistant-home">
    <If when={props.wallpaper !== false}><AssistantWallpaper /></If>
    <OuterHeader title={t('assistants.title')} collapse={headerCollapse} topInset={props.topInset} overlay={!hasNotice()} loading={!resolved() && loading()}>
      <OuterHeaderAction testID="assistant-toggle-search" accessibilityLabel={t('chat.timeline.searchPlaceholder')} onPress={() => searching.set(!searching())}>
        <View style={{ opacity: .55 }}><Icon name="search" size={16} /></View>
      </OuterHeaderAction>
      <If when={app.bots().some(bot => Number(bot.unreadCount) > 0)}><OuterHeaderAction disabled={busy()} accessibilityLabel={t('assistants.unread.markAll')} onPress={() => { void perform(async fence => {
        const failed = await markAssistantCatalogRead(fence, app.bots());
        if (!fence.current()) return;
        swr.invalidate();
        await load();
        if (!fence.current()) return;
        if (failed) throw new Error(t('assistants.unread.markAllFailed'));
      }); }}><Icon name="check-double" /></OuterHeaderAction></If>
      <OuterHeaderAddMenu menu={addMenu} />
    </OuterHeader>
    <If when={searching()}><Input ref={node => { searchInput = node; }} testID="assistant-search" class="mx-5 mb-4 p-3 bg-secondary rounded-xl text-foreground android:placeholder:text-foreground/70" value={search()} onChange={event => search.set(event.value)} accessibilityLabel={t('chat.timeline.searchPlaceholder')} placeholder={t('chat.timeline.searchPlaceholder')} /></If>
    <If when={capability()?.supported === false || enabled() === false}><View class="mx-5 p-5 rounded-3xl bg-card gap-3"><Icon name="ai-agent" size={32} /><Text class="text-xl text-foreground">{t(capability()?.supported === false ? 'assistants.state.unsupportedTitle' : 'assistants.guide.disabledTitle')}</Text><Text class="text-muted-foreground">{t(capability()?.supported === false ? 'assistants.state.unsupportedDescription' : 'assistants.guide.disabledDescription')}</Text><If when={capability()?.supported === true && !!props.onOpenSettings}><Button onPress={props.onOpenSettings}><Text class="text-foreground">{t('assistants.guide.enableAction')}</Text></Button></If></View></If>
    <List testID="assistant-catalog" scrollsToTop={props.active !== false} class="flex-1" style={hasNotice() ? undefined : outerHeaderOverlap(headerHeight())} onScroll={headerCollapse.onScroll} contentClass="px-5 gap-3 pb-8" contentStyle={{ ...nativeDensity().pages.assistantCatalog, gap: 10 * nativeDensity().scale, paddingTop: hasNotice() ? 0 : headerHeight(), paddingBottom: (props.bottomInset ?? 0) + 32 * nativeDensity().scale }} each={entries()} keyExtractor={entry => text(entry.bot.id)} refreshing={pullRefreshing()} onRefresh={() => { revealed.set(null); pullRefreshing.set(true); void load().finally(() => { if (alive) pullRefreshing.set(false); }); }} onViewableItemsChange={info => {
      const next = new Set(info.viewableItems.filter(item => item.isViewable).map(item => text(item.item.bot.id)));
      if (next.size !== visibleIDs().size || [...next].some(id => !visibleIDs().has(id))) visibleIDs.set(next);
    }} viewabilityConfig={{ itemVisibleThreshold: 0.01 }}
      empty={<If when={enabled() === true && !catalog().pinned}><If when={!!search().trim()} else={
        <View testID="assistant-onboarding" class="rounded-3xl bg-card p-6">
          <View class="size-9 items-center justify-center rounded-xl bg-accent"><Icon name="ai-agent" size={20} color={token('accent-foreground')} /></View>
          <Text role="header" class="mt-5 text-foreground" style={{ ...nativeChatTextStyle('uiHeader'), fontSize: 18, lineHeight: 23.4, fontWeight: '650', letterSpacing: -.45 }}>{t('assistants.onboarding.title')}</Text>
          <Text class="mt-2 text-muted-foreground" style={nativeChatTextStyle('uiLabel')}>{t('assistants.onboarding.description')}</Text>
          <Button class="mt-6 min-h-11 w-full flex-row items-center justify-center gap-2 rounded-xl bg-secondary px-4 active:bg-accent" onPress={props.onCreate}>
            <Icon name="add" size={18} /><Text class="font-medium text-foreground" style={nativeChatTextStyle('uiLabel')}>{t('assistants.onboarding.action')}</Text>
          </Button>
        </View>
      }><Text class="text-muted-foreground p-5">{t('commandPalette.empty.noResults')}</Text></If></If>}>
      {entry => card(entry)}
    </List>
  </View>;
}
