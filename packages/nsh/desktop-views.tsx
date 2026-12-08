import { cleanup, computed, platform, Scroll, Text, View, windowSize } from 'nsh';
import { Button, Input } from 'nsh/base';
import { isAvailable as isDesktopAvailable, Menu, type MenuItem } from 'nsh/desktop';
import {
  AssistantAvatar,
  clearDesktopAvatarPointer,
  reportDesktopAvatarPointer,
  StaticAssistantAvatar,
} from './assistants-avatar-live';
import {
  assistantContacts,
  assistantPreview,
  markAssistantCatalogRead,
  mutateAssistant,
  type AssistantFence,
} from './assistants-core';
import { AssistantDetails } from './assistants-details';
import { assistantPanelColor } from './assistants-presentation';
import { assistantPanelShadow, AssistantWallpaper } from './assistants-workspace';
import { assistantChatTarget } from './assistants';
import { showNativeConfirm } from './confirm-dialog';
import { BotEditor, TaskEditor } from './features';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive, createKeySet, createQuery, createScopeLane, createStore } from './kit';
import { record, text, type Row } from './model';
import { DesktopNavPageProvider } from './navigation-page';
import { ScheduledTaskDetail } from './schedules';
import { app, refresh, run } from './state';
export { DesktopUsageView } from './desktop-usage';
import { DesktopChat } from './desktop-chat';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_CLOSE_ACTIVE_STYLE,
  DESKTOP_SOLID_ACTIVE_STYLE,
  desktopCloseButtonHoverStyle,
  desktopConfigurePanelLayout,
  desktopSpringTransition,
  DesktopSpinner,
} from './desktop-motion';
import {
  desktopCurrentDirectory,
  desktopOpenMainTab,
  desktopOpenSession,
  desktopOpenSettings,
  desktopState,
} from './desktop-state';
import {
  DESKTOP_GEOMETRY,
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassPillStyle,
  desktopPalette,
} from './desktop-theme';
import { desktopLeftControlsClearance, DesktopWindowsWindowControls } from './desktop-titlebar';

function formatScheduleSubtitle(task: Row): string {
  const sched = record(task.schedule);
  const kind = text(sched.kind);
  const times = [
    ...new Set(
      (Array.isArray(sched.times) ? sched.times : [sched.time]).filter(
        (value): value is string => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value),
      ),
    ),
  ]
    .sort()
    .join(', ');
  const timezone = text(sched.timezone);

  if (kind === 'daily') {
    const time = times || '--:--';
    return timezone
      ? t('sessions.scheduledTasks.dialog.schedule.dailyWithTimezone', { time, timezone })
      : t('sessions.scheduledTasks.dialog.schedule.daily', { time });
  }
  if (kind === 'weekly') {
    const weekdays = [
      t('sessions.scheduledTasks.dialog.schedule.weekdayShort.sun'),
      t('sessions.scheduledTasks.dialog.schedule.weekdayShort.mon'),
      t('sessions.scheduledTasks.dialog.schedule.weekdayShort.tue'),
      t('sessions.scheduledTasks.dialog.schedule.weekdayShort.wed'),
      t('sessions.scheduledTasks.dialog.schedule.weekdayShort.thu'),
      t('sessions.scheduledTasks.dialog.schedule.weekdayShort.fri'),
      t('sessions.scheduledTasks.dialog.schedule.weekdayShort.sat'),
    ];
    const days = (Array.isArray(sched.weekdays) ? sched.weekdays : [])
      .map(day =>
        typeof day === 'number'
          ? weekdays[day] || t('sessions.scheduledTasks.dialog.schedule.weekdayShort.unknown')
          : t('sessions.scheduledTasks.dialog.schedule.weekdayShort.unknown'),
      )
      .join(', ');
    const time = times || '--:--';
    return timezone
      ? t('sessions.scheduledTasks.dialog.schedule.weeklyWithTimezone', { time, days, timezone })
      : t('sessions.scheduledTasks.dialog.schedule.weekly', { time, days });
  }
  if (kind === 'once') {
    const params = {
      date: text(sched.date) || t('sessions.scheduledTasks.dialog.schedule.unknownDate'),
      time: text(sched.time) || '--:--',
    };
    return timezone
      ? t('sessions.scheduledTasks.dialog.schedule.onceWithTimezone', { ...params, timezone })
      : t('sessions.scheduledTasks.dialog.schedule.once', params);
  }
  const cron = text(sched.cron) || text(task.cron);
  if (cron) {
    return timezone
      ? t('sessions.scheduledTasks.dialog.schedule.cronWithTimezone', { cron, timezone })
      : t('sessions.scheduledTasks.dialog.schedule.cron', { cron });
  }
  const execPrompt = text(record(task.execution).prompt);
  return execPrompt || text(task.prompt);
}

function formatRunStatus(status: unknown): string {
  const value = text(status);
  if (value === 'success') return t('sessions.scheduledTasks.dialog.status.success');
  if (value === 'error') return t('sessions.scheduledTasks.dialog.status.error');
  if (value === 'running') return t('sessions.scheduledTasks.dialog.status.running');
  return value || t('sessions.scheduledTasks.dialog.status.idle');
}

function formatRunTimestamp(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const date = new Date(value);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  return text(value);
}

const desktopConnectionScopeKey = () => {
  const conn = app.connection();
  return conn ? `${conn.id}:${conn.url}:${conn.authorizationID ?? ''}` : '';
};

export function DesktopAssistantsView(props?: { active?: () => boolean }) {
  return (
    <Each of={[desktopConnectionScopeKey()]} key={k => k}>
      {() => <DesktopAssistantsViewBody active={props?.active} />}
    </Each>
  );
}

function DesktopAssistantsViewBody(props: { active?: () => boolean }) {
  const viewActive = () => props.active?.() ?? true;
  const p = () => desktopPalette();
  const bots = computed(() => app.bots());
  const contacts = computed(() => assistantContacts(bots()));
  const orderedBots = computed(() => [
    ...(contacts().pinned ? [contacts().pinned!] : []),
    ...contacts().others,
  ]);
  const selectedBot = computed<Row | null>(() => {
    const id = desktopState.selectedAssistantId();
    const items = orderedBots();
    return (id ? items.find(b => text(b.id) === id) : undefined) ?? items[0] ?? null;
  });

  const panelBg = () => assistantPanelColor(p().background, p().dark);
  const collapsedLeftPad = () => (desktopState.sidebarOpen() ? 16 : desktopLeftControlsClearance());
  const catalogWidth = computed(() => {
    const w = windowSize().width;
    if (!Number.isFinite(w) || w <= 0) return 264;
    return Math.min(280, Math.max(240, Math.round(w * 0.2)));
  });

  const lane = createScopeLane({ requireLifecycleActive: false });
  const alive = createActive(undefined, false);
  const [ui, setUi] = createStore({
    markingAllRead: false,
    mutating: false,
    headerHovered: false,
    pinnedHovered: false,
  });
  const hoveredRows = createKeySet<string>();
  cleanup(clearDesktopAvatarPointer);

  const captureFence = (): AssistantFence | null => {
    const currentLane = lane.lane();
    return currentLane?.current() ? currentLane : null;
  };

  const hasAnyUnread = computed(() => bots().some(bot => Number(bot.unreadCount) > 0));
  const hasActionableUnread = computed(() =>
    bots().some(bot => Number(bot.unreadCount) > 0 && typeof record(bot.readTip).generation === 'number'),
  );

  function openCreateAssistant() {
    desktopState.editingBot.set(null);
    desktopState.creatingBot.set(false);
    desktopOpenSettings({
      page: 'assistants',
      create: true,
      directory: desktopCurrentDirectory(app.projects()) || undefined,
    });
  }

  function openEditAssistant(bot: Row) {
    desktopState.editingBot.set(null);
    desktopState.creatingBot.set(false);
    desktopOpenSettings({
      page: 'assistants',
      entity: text(bot.id),
      directory: desktopCurrentDirectory(app.projects()) || undefined,
    });
  }

  async function handleMarkAllRead() {
    if (ui.markingAllRead() || !hasActionableUnread()) return;
    const fence = captureFence();
    if (!fence) return;
    setUi('markingAllRead', true);
    try {
      await run(async () => {
        const failed = await markAssistantCatalogRead(fence, app.bots());
        if (!fence.current()) return;
        await refresh();
        if (!fence.current()) return;
        if (failed) throw new Error(t('assistants.unread.markAllFailed'));
      });
    } finally {
      if (alive()) setUi('markingAllRead', false);
    }
  }

  async function handleTogglePin(bot: Row) {
    if (ui.mutating()) return;
    const fence = captureFence();
    if (!fence) return;
    setUi('mutating', true);
    try {
      await run(async () => {
        const saved = await mutateAssistant(fence, bot, { pinned: bot.pinnedAt == null });
        if (!fence.current()) return;
        app.bots.set(app.bots().map(item => (item.id === bot.id ? { ...item, ...saved } : item)));
        await refresh();
      });
    } finally {
      if (alive()) setUi('mutating', false);
    }
  }

  async function handleDeleteAssistant(bot: Row) {
    if (ui.mutating()) return;
    const fence = captureFence();
    if (!fence) return;
    const answer = await showNativeConfirm({
      title: t('assistants.settings.delete'),
      description: t('assistants.settings.deleteConfirm', { name: text(bot.name) || text(bot.id) }),
      actions: [
        { id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' },
        { id: 'delete', label: t('assistants.settings.delete'), role: 'destructive' },
      ],
    });
    if (!fence.current() || answer.action !== 'delete') return;
    setUi('mutating', true);
    try {
      await run(async () => {
        await mutateAssistant(fence, bot, null);
        if (!fence.current()) return;
        const remaining = app.bots().filter(item => item.id !== bot.id);
        app.bots.set(remaining);
        if (desktopState.selectedAssistantId() === text(bot.id)) {
          const nextContacts = assistantContacts(remaining);
          const fallback = nextContacts.pinned ?? nextContacts.others[0] ?? null;
          desktopState.selectedAssistantId.set(fallback ? text(fallback.id) : null);
        }
        await refresh();
      });
    } finally {
      if (alive()) setUi('mutating', false);
    }
  }

  function showAssistantContextMenu(bot: Row) {
    if (!isDesktopAvailable) return;
    const items: MenuItem[] = [
      {
        label: t(bot.pinnedAt == null ? 'assistants.menu.pin' : 'assistants.menu.unpin'),
        onSelect: () => { void handleTogglePin(bot); },
      },
      {
        label: t('assistants.menu.edit'),
        onSelect: () => openEditAssistant(bot),
      },
      { type: 'separator' },
      {
        label: t('assistants.settings.delete'),
        onSelect: () => { void handleDeleteAssistant(bot); },
      },
    ];
    void Menu.popup(items);
  }

  const historyActions = () => ({
    clearLabel: t('assistants.contact.clearHistory'),
    confirmDescription: t('assistants.contact.clearHistoryConfirm'),
    clearedLabel: t('assistants.contact.historyCleared'),
  });

  const formatUnread = (count: number) => (count > 99 ? '99+' : String(count));

  return (
    <View
      testID="desktop-assistants-view"
      onMouseMove={e => reportDesktopAvatarPointer(e.pagePosition.x, e.pagePosition.y)}
      onMouseLeave={() => clearDesktopAvatarPointer()}
      style={{
        flex: 1,
        position: 'relative',
        flexDirection: 'row',
        backgroundColor: p().background,
        paddingLeft: collapsedLeftPad(),
        gap: 16,
      }}
    >
      <If when={viewActive()}>
        <AssistantWallpaper />
      </If>

      {/* Top-right Windows window controls overlay */}
      <View style={{ position: 'absolute', top: 0, right: 0, zIndex: 25 }}>
        <DesktopWindowsWindowControls visible />
      </View>

      {/* Floating Left Catalog Panel (Electron .yuri-assistant-catalog-panel: clamp(240, 20vw, 280), 28px radius) */}
      <View
        style={{
          width: catalogWidth(),
          flexShrink: 0,
          marginVertical: 16,
          borderRadius: DESKTOP_GEOMETRY.assistantPanelRadius,
          overflow: 'hidden',
          flexDirection: 'column',
          ...(platform.os !== 'android' && platform.os === 'macos'
            ? {
                glassEffect: 'clear' as const,
                backgroundColor: 'transparent',
                backdropFilter: 'blur(28px) saturate(1.5)',
                borderWidth: 0,
                boxShadow: p().dark
                  ? '0 14px 36px rgba(0, 0, 0, 0.32)'
                  : '0 12px 30px rgba(0, 0, 0, 0.10)',
              }
            : {
                backgroundColor: panelBg(),
                boxShadow: assistantPanelShadow(),
              }),
        }}
      >
        <View
          desktop={{ windowDrag: true }}
          style={{
            paddingHorizontal: 18,
            paddingVertical: 16,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <Text
            style={{
              fontSize: 14,
              fontWeight: '600',
              color: p().foreground,
              flex: 1,
              minWidth: 0,
              numberOfLines: 1,
              textOverflow: 'ellipsis',
            }}
          >
            {t('assistants.title')}
          </Text>
          <View desktop={{ windowDrag: false }} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <View
              style={{
                opacity: hasAnyUnread() ? 1 : 0,
                pointerEvents: hasAnyUnread() ? 'auto' : 'none',
              }}
            >
              <Button
                testID="desktop-assistants-mark-all-read"
                disabled={ui.markingAllRead() || !hasActionableUnread()}
                accessibilityLabel={t('assistants.unread.markAll')}
                style={{
                  width: 32,
                  height: 32,
                  borderRadius: 16,
                  backgroundColor: 'transparent',
                  alignItems: 'center',
                  justifyContent: 'center',
                  opacity: ui.markingAllRead() || !hasActionableUnread() ? 0.4 : 1,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().hover }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={() => { void handleMarkAllRead(); }}
              >
                <Icon name="check-double" size={16} color={p().mutedForeground} />
              </Button>
            </View>
            <Button
              testID="desktop-assistants-create"
              accessibilityLabel={t('assistants.settings.create')}
              style={{
                width: 32,
                height: 32,
                borderRadius: 16,
                backgroundColor: desktopGlassInsetFill(),
                borderWidth: 0,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={openCreateAssistant}
            >
              <Icon name="add" size={16} color={p().foreground} />
            </Button>
          </View>
        </View>

        <Scroll style={{ flex: 1, paddingHorizontal: 8, paddingBottom: 12 }}>
          <If
            when={orderedBots().length > 0}
            else={() => (
              <View style={{ padding: 20, alignItems: 'center', gap: 8 }}>
                <Text style={{ fontSize: 13, color: p().mutedForeground, textAlign: 'center' }}>
                  {t('assistants.onboarding.title')}
                </Text>
              </View>
            )}
          >
            {/* Top Pinned Contacts Hero Section */}
            <If when={contacts().pinned !== undefined}>
              {() => {
                const pinned = () => contacts().pinned!;
                const selected = () => text(selectedBot()?.id) === text(pinned().id);
                const unread = () => Number(record(pinned()).unreadCount ?? 0);
                const working = () => pinned().working === true || !!pinned().activeContactTurn;
                const selectedBg = () => desktopGlassActiveFill();
                return (
                  <View
                    accessibilityLabel={t('assistants.list.pinned')}
                    style={{ alignItems: 'center', paddingTop: 6, paddingBottom: 12 }}
                  >
                    <Button
                      testID={`desktop-assistant-pinned-${text(pinned().id)}`}
                      onContextMenu={() => showAssistantContextMenu(pinned())}
                      onMouseEnter={() => setUi('pinnedHovered', true)}
                      onMouseLeave={() => setUi('pinnedHovered', false)}
                      style={{
                        width: 112,
                        borderRadius: 18,
                        paddingHorizontal: 8,
                        paddingVertical: 12,
                        alignItems: 'center',
                        gap: 8,
                        backgroundColor: selected() ? selectedBg() : 'transparent',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: selected() ? selectedBg() : desktopGlassHoverFill() }}
                      activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                      onPress={() => {
                        desktopState.creatingBot.set(false);
                        desktopState.editingBot.set(null);
                        desktopState.selectedAssistantId.set(text(pinned().id));
                      }}
                    >
                      <View style={{ position: 'relative', width: 64, height: 64, flexShrink: 0 }}>
                        <AssistantAvatar
                          bot={pinned()}
                          active={viewActive()}
                          blinkOnMount
                          interactive
                          followPointer
                          hovered={ui.pinnedHovered()}
                          size={64}
                        />
                        <If when={working()}>
                          <View
                            accessibilityLabel={t('assistants.contact.working')}
                            style={{
                              position: 'absolute',
                              right: 0,
                              bottom: 0,
                              width: 10,
                              height: 10,
                              borderRadius: 5,
                              backgroundColor: p().success,
                              borderWidth: 2,
                              borderColor: panelBg(),
                            }}
                          />
                        </If>
                        <If when={unread() > 0}>
                          <View
                            accessibilityLabel={t('assistants.unread.label', { count: unread() })}
                            style={{
                              position: 'absolute',
                              top: -4,
                              right: -4,
                              minWidth: 16,
                              height: 16,
                              borderRadius: 8,
                              paddingHorizontal: 4,
                              backgroundColor: p().unreadBadge,
                              alignItems: 'center',
                              justifyContent: 'center',
                            }}
                          >
                            <Text style={{ fontSize: 10, fontWeight: '600', color: '#FFFFFF' }}>
                              {formatUnread(unread())}
                            </Text>
                          </View>
                        </If>
                      </View>
                      <Text
                        style={{
                          width: '100%',
                          fontSize: 13,
                          fontWeight: '500',
                          color: p().foreground,
                          textAlign: 'center',
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {text(pinned().name) || text(pinned().id)}
                      </Text>
                    </Button>
                  </View>
                );
              }}
            </If>

            {/* Unpinned Recency-Sorted Contact List */}
            <View style={{ gap: 4 }}>
              <Each of={contacts().others} key={b => text(b.id)}>
                {botAccessor => {
                  const bot = () => botAccessor();
                  const botId = () => text(bot().id);
                  const selected = () => text(selectedBot()?.id) === botId();
                  const unread = () => Number(record(bot()).unreadCount ?? 0);
                  const working = () => bot().working === true || !!bot().activeContactTurn;
                  return (
                    <Button
                      testID={`desktop-assistant-row-${botId()}`}
                      onContextMenu={() => showAssistantContextMenu(bot())}
                      onMouseEnter={() => hoveredRows.add(botId())}
                      onMouseLeave={() => hoveredRows.delete(botId())}
                      style={{
                        minHeight: 74,
                        borderRadius: 18,
                        paddingHorizontal: 12,
                        paddingVertical: 10,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 12,
                        backgroundColor: selected() ? desktopGlassActiveFill() : 'transparent',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: selected() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
                      activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                      onPress={() => {
                        desktopState.creatingBot.set(false);
                        desktopState.editingBot.set(null);
                        desktopState.selectedAssistantId.set(botId());
                      }}
                    >
                      <View style={{ position: 'relative', width: 44, height: 44, flexShrink: 0 }}>
                        <If
                          when={viewActive() && (hoveredRows.has(botId()) || working())}
                          else={() => <StaticAssistantAvatar bot={bot()} size={44} />}
                        >
                          <AssistantAvatar
                            bot={bot()}
                            active={viewActive()}
                            interactive
                            hovered={hoveredRows.has(botId())}
                            size={44}
                          />
                        </If>
                        <If when={working()}>
                          <View
                            accessibilityLabel={t('assistants.contact.working')}
                            style={{
                              position: 'absolute',
                              right: 0,
                              bottom: 0,
                              width: 10,
                              height: 10,
                              borderRadius: 5,
                              backgroundColor: p().success,
                              borderWidth: 2,
                              borderColor: panelBg(),
                            }}
                          />
                        </If>
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                        <Text
                          style={{
                            fontSize: 14,
                            fontWeight: selected() ? '600' : '500',
                            color: selected() ? p().selectionForeground : p().foreground,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {text(bot().name) || text(bot().id)}
                        </Text>
                        <Text
                          style={{
                            fontSize: 12,
                            color: p().mutedForeground,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {assistantPreview(bot(), t)}
                        </Text>
                      </View>
                      <If when={unread() > 0}>
                        <View
                          accessibilityLabel={t('assistants.unread.label', { count: unread() })}
                          style={{
                            flexShrink: 0,
                            minWidth: 14,
                            height: 14,
                            borderRadius: 7,
                            paddingHorizontal: 4,
                            backgroundColor: p().unreadBadge,
                            alignItems: 'center',
                            justifyContent: 'center',
                          }}
                        >
                          <Text style={{ fontSize: 10, fontWeight: '600', color: '#FFFFFF', lineHeight: 12 }}>
                            {formatUnread(unread())}
                          </Text>
                        </View>
                      </If>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </If>
        </Scroll>
      </View>

      {/* Right Conversation Pane: transparent over AssistantWallpaper with floating vertical identity pill */}
      <View
        style={{
          flex: 1,
          position: 'relative',
          backgroundColor: 'transparent',
          overflow: 'hidden',
          flexDirection: 'column',
        }}
      >
        <If when={desktopState.creatingBot() || desktopState.editingBot() !== null}>
          <View
            style={{
              flex: 1,
              margin: 16,
              borderRadius: DESKTOP_GEOMETRY.assistantPanelRadius,
              backgroundColor: p().background,
              overflow: 'hidden',
            }}
          >
            <DesktopNavPageProvider suppressBack>
              <Each
                of={[desktopState.editingBot() ? text(desktopState.editingBot()!.id) : 'new']}
                key={k => k}
              >
                {() => (
                  <If
                    when={desktopState.editingBot() !== null}
                    else={() => (
                      <BotEditor
                        bot={undefined}
                        headerBackVisible={false}
                        defaultContext={
                          desktopCurrentDirectory(app.projects())
                            ? { directory: desktopCurrentDirectory(app.projects()) }
                            : undefined
                        }
                        onDone={() => {
                          desktopState.creatingBot.set(false);
                          desktopState.editingBot.set(null);
                          void run(refresh);
                        }}
                      />
                    )}
                  >
                    <AssistantDetails
                      bot={desktopState.editingBot()!}
                      historyActions={historyActions()}
                      onOpenTask={item => {
                        desktopState.editingBot.set(null);
                        desktopState.selectedScheduleTask.set(item);
                        desktopOpenMainTab('schedule');
                      }}
                      onHistoryCleared={() => {
                        void run(refresh);
                      }}
                      onDone={() => {
                        desktopState.creatingBot.set(false);
                        desktopState.editingBot.set(null);
                        void run(refresh);
                      }}
                    />
                  </If>
                )}
              </Each>
            </DesktopNavPageProvider>
          </View>
        </If>

        <If when={!desktopState.creatingBot() && desktopState.editingBot() === null}>
          <If
            when={selectedBot() !== null}
            else={() => (
              <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 }}>
                <Text style={{ fontSize: 14, color: p().mutedForeground }}>
                  {t('assistants.onboarding.title')}
                </Text>
                <Button
                  style={{
                    height: 36,
                    paddingHorizontal: 16,
                    borderRadius: 10,
                    backgroundColor: p().buttonSolid,
                    alignItems: 'center',
                    justifyContent: 'center',
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                  activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  onPress={openCreateAssistant}
                >
                  <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                    {t('assistants.onboarding.action')}
                  </Text>
                </Button>
              </View>
            )}
          >
            {/* Full-pane transparent DesktopChat so AssistantWallpaper tiles behind conversation & composer */}
            <Each of={selectedBot() ? [selectedBot()!] : []} key={b => text(b.id)}>
              {bot => (
                <DesktopChat
                  assistantSurface
                  active={viewActive}
                  target={assistantChatTarget(bot())}
                  contactBot={() => selectedBot()}
                />
              )}
            </Each>

            {/* Floating overlay vertical identity button matching Electron assistant-workspace.css */}
            <View
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                zIndex: 20,
                pointerEvents: 'box-none',
                flexDirection: 'row',
                alignItems: 'flex-start',
                justifyContent: 'center',
              }}
            >
              {/* 92px soft fading scrim behind floating header so scrolled bubbles dissolve cleanly */}
              <View
                accessible={false}
                accessibilityElementsHidden
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  right: 0,
                  height: 92,
                  pointerEvents: 'none',
                  ...(platform.os === 'macos'
                    ? {
                        backgroundColor: p().background,
                        maskImage: 'linear-gradient(to bottom, #000000fa, #000000dc 48%, #00000059 76%, #00000000)',
                      }
                    : {
                        backgroundImage: `linear-gradient(to bottom, ${desktopColorWithAlpha(p().background, 0.98)}, ${desktopColorWithAlpha(p().background, 0.86)} 48%, ${desktopColorWithAlpha(p().background, 0.35)} 76%, ${desktopColorWithAlpha(p().background, 0)})`,
                      }),
                }}
              />

              {/* Left 48px+ window drag flank */}
              <View desktop={{ windowDrag: true }} style={{ flex: 1, minWidth: 48, height: 48 }} />

              <View
                desktop={{ windowDrag: false }}
                style={{ paddingTop: 8, maxWidth: 320, alignItems: 'center' }}
              >
                <Button
                  testID="desktop-assistant-header-identity"
                  accessibilityLabel={t('assistants.conversation.openSettings')}
                  onMouseEnter={() => setUi('headerHovered', true)}
                  onMouseLeave={() => setUi('headerHovered', false)}
                  style={{
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: 4,
                    backgroundColor: 'transparent',
                    cursor: 'pointer',
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: 'transparent', opacity: 0.9, transform: [{ scale: 1.03 }] }}
                  activeStyle={{ backgroundColor: 'transparent', opacity: 0.8, transform: [{ scale: 0.97 }] }}
                  onPress={() => {
                    const bot = selectedBot();
                    if (bot) openEditAssistant(bot);
                  }}
                >
                  <View
                    style={{
                      filter:
                        platform.os !== 'android' && p().dark
                          ? `drop-shadow(0 3px 5px ${p().background.slice(0, 7)}99)`
                          : undefined,
                    }}
                  >
                    <AssistantAvatar
                      bot={selectedBot()!}
                      active={viewActive()}
                      blinkOnMount
                      interactive
                      followPointer
                      hovered={ui.headerHovered()}
                      size={56}
                    />
                  </View>
                  <View
                    style={{
                      ...desktopGlassPillStyle(999),
                      maxWidth: 320,
                      paddingHorizontal: 14,
                      paddingVertical: 5,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: '500',
                        color: p().foreground,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {text(selectedBot()?.name) || text(selectedBot()?.id)}
                    </Text>
                  </View>
                </Button>
              </View>

              {/* Right 48px+ window drag flank */}
              <View desktop={{ windowDrag: true }} style={{ flex: 1, minWidth: 48, height: 48 }} />
            </View>
          </If>
        </If>
      </View>
    </View>
  );
}

export function DesktopSchedulesView() {
  return (
    <Each of={[desktopConnectionScopeKey()]} key={k => k}>
      {() => <DesktopSchedulesViewBody />}
    </Each>
  );
}

function DesktopSchedulesViewBody() {
  const p = () => desktopPalette();
  const lane = createScopeLane({ requireLifecycleActive: false });
  const alive = createActive(undefined, false);
  const [state, setState] = createStore({
    tab: 'tasks' as 'tasks' | 'history',
    filter: 'all' as 'all' | 'active' | 'paused',
    search: '',
    editingScheduleTask: null as Row | null,
    mutatingTaskKey: null as string | null,
  });
  const hoveredTasks = createKeySet<string>();

  const historyQuery = createQuery<Row[]>({
    lane,
    key: () => (state.tab() === 'history' ? ['desktop-schedules-history'] : null),
    staleTime: 0,
    initialData: [],
    keepPreviousData: true,
    queryFn: async ({ request }) => {
      try {
        const res = record(await request('/api/yuri/scheduled-task-runs?limit=40'));
        return Array.isArray(res.runs) ? (res.runs as Row[]) : [];
      } catch {
        return [];
      }
    },
  });

  const historyRuns = () => historyQuery.data() ?? [];
  const historyLoading = () => historyQuery.isFetching();

  function openCreateDrawer() {
    desktopConfigurePanelLayout(200);
    setState('editingScheduleTask', null);
    desktopState.selectedScheduleTask.set(null);
    desktopState.creatingScheduleTask.set(true);
  }

  function openSelectDrawer(item: Row) {
    desktopConfigurePanelLayout(200);
    setState('editingScheduleTask', null);
    desktopState.creatingScheduleTask.set(false);
    desktopState.selectedScheduleTask.set(item);
  }

  function openEditDrawer(item: Row) {
    desktopConfigurePanelLayout(200);
    desktopState.creatingScheduleTask.set(false);
    desktopState.selectedScheduleTask.set(item);
    setState('editingScheduleTask', item);
  }

  function closeDrawer() {
    desktopConfigurePanelLayout(200);
    desktopState.creatingScheduleTask.set(false);
    setState('editingScheduleTask', null);
    desktopState.selectedScheduleTask.set(null);
  }

  async function handleRunTask(item: Row) {
    const projectId = text(item.projectId);
    const task = record(item.task);
    const taskId = text(task.id);
    const key = `${projectId}:${taskId}`;
    const currentLane = lane.lane();
    if (!projectId || !taskId || state.mutatingTaskKey() === key || !currentLane?.current()) return;
    setState('mutatingTaskKey', key);
    try {
      await run(async () => {
        const res = record(
          await currentLane.request(
            `/api/projects/${encodeURIComponent(projectId)}/scheduled-tasks/${encodeURIComponent(taskId)}/run`,
            'POST',
          ),
        );
        if (!currentLane.current()) return;
        void refresh();
        const sessionId = text(res.sessionId);
        const directory = app.projects().find(proj => proj.id === projectId)?.path;
        if (sessionId && directory) {
          desktopOpenSession({
            kind: 'session',
            id: sessionId,
            title: text(task.name) || sessionId,
            directory,
          });
        }
      });
    } finally {
      if (alive() && state.mutatingTaskKey() === key) setState('mutatingTaskKey', null);
    }
  }

  async function handleToggleTask(item: Row) {
    const projectId = text(item.projectId);
    const task = record(item.task);
    const taskId = text(task.id);
    const key = `${projectId}:${taskId}`;
    const currentLane = lane.lane();
    if (!projectId || !taskId || state.mutatingTaskKey() === key || !currentLane?.current()) return;
    const nextEnabled = task.enabled === false;
    setState('mutatingTaskKey', key);
    try {
      await run(async () => {
        await currentLane.request(`/api/projects/${encodeURIComponent(projectId)}/scheduled-tasks`, 'PATCH', {
          task: { id: taskId, enabled: nextEnabled },
        });
        if (!currentLane.current()) return;
        await refresh();
      });
    } finally {
      if (alive() && state.mutatingTaskKey() === key) setState('mutatingTaskKey', null);
    }
  }

  const filteredTasks = computed(() => {
    const q = state.search().trim().toLowerCase();
    const f = state.filter();
    return app.tasks().filter(item => {
      const task = record(item.task);
      const enabled = task.enabled !== false;
      if (f === 'active' && !enabled) return false;
      if (f === 'paused' && enabled) return false;
      if (!q) return true;
      const execPrompt = text(record(task.execution).prompt);
      return (
        text(task.name).toLowerCase().includes(q) ||
        execPrompt.toLowerCase().includes(q) ||
        text(task.prompt).toLowerCase().includes(q)
      );
    });
  });

  const showDrawer = () =>
    desktopState.creatingScheduleTask() ||
    state.editingScheduleTask() !== null ||
    desktopState.selectedScheduleTask() !== null;

  return (
    <View
      testID="desktop-schedules-view"
      style={{
        flex: 1,
        position: 'relative',
        flexDirection: 'row',
        backgroundColor: p().background,
      }}
    >
      <View style={{ position: 'absolute', top: 0, right: 0, zIndex: 25 }}>
        <DesktopWindowsWindowControls visible />
      </View>

      <View style={{ flex: 1, flexDirection: 'column', alignItems: 'center' }}>
        <View
          desktop={{ windowDrag: true }}
          style={{
            width: '100%',
            maxWidth: 896,
            paddingLeft: desktopState.sidebarOpen() ? 24 : Math.max(24, desktopLeftControlsClearance()),
            paddingRight: 24,
            paddingTop: 14,
            paddingBottom: 10,
            gap: 10,
          }}
        >
          {/* Tasks / History segmented control */}
          <View
            desktop={{ windowDrag: false }}
            style={{
              flexDirection: 'row',
              backgroundColor: desktopGlassInsetFill(),
              borderRadius: 10,
              padding: 3,
              gap: 3,
            }}
          >
            {(
              [
                ['tasks', 'calendar-schedule', t('sessions.scheduledTasks.workspace.views.tasks')],
                ['history', 'time', t('sessions.scheduledTasks.workspace.views.history')],
              ] as const
            ).map(([id, icon, label]) => (
              <Button
                style={{
                  flex: 1,
                  height: 30,
                  borderRadius: 7,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                  backgroundColor: state.tab() === id ? p().background : 'transparent',
                  ...(platform.os !== 'android' && state.tab() === id && !p().dark
                    ? { boxShadow: '0 1px 2px rgba(0, 0, 0, 0.08)' }
                    : {}),
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: state.tab() === id ? p().background : desktopGlassHoverFill() }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={() => {
                  setState('tab', id);
                  if (id === 'history') void historyQuery.refetch(true);
                }}
              >
                <Icon
                  name={icon}
                  size={14}
                  color={state.tab() === id ? p().foreground : p().mutedForeground}
                />
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: state.tab() === id ? '500' : '400',
                    color: state.tab() === id ? p().foreground : p().mutedForeground,
                  }}
                >
                  {label}
                </Text>
              </Button>
            ))}
          </View>

          <If when={state.tab() === 'tasks'}>
            <View
              desktop={{ windowDrag: false }}
              style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}
            >
              <View style={{ flexDirection: 'row', gap: 4 }}>
                {(
                  [
                    ['all', t('sessions.scheduledTasks.workspace.filters.all')],
                    ['active', t('sessions.scheduledTasks.workspace.filters.active')],
                    ['paused', t('sessions.scheduledTasks.workspace.filters.paused')],
                  ] as const
                ).map(([id, label]) => (
                  <Button
                    style={{
                      height: 28,
                      paddingHorizontal: 10,
                      borderRadius: 8,
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor: state.filter() === id ? desktopGlassActiveFill() : 'transparent',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: state.filter() === id ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                    onPress={() => setState('filter', id)}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: state.filter() === id ? '500' : '400',
                        color: state.filter() === id ? p().foreground : p().mutedForeground,
                      }}
                    >
                      {label}
                    </Text>
                  </Button>
                ))}
              </View>

              <Button
                testID="desktop-schedules-create"
                accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.create')}
                style={{
                  height: 30,
                  paddingHorizontal: 12,
                  borderRadius: 8,
                  backgroundColor: p().foreground,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 5,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ opacity: 0.9 }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={openCreateDrawer}
              >
                <Icon name="add" size={14} color={p().background} />
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().background }}>
                  {t('sessions.scheduledTasks.dialog.actions.create')}
                </Text>
              </Button>
            </View>

            <View
              desktop={{ windowDrag: false }}
              style={{
                height: 30,
                borderRadius: 8,
                backgroundColor: desktopGlassInsetFill(),
                borderWidth: 0.5,
                borderColor: desktopGlassDividerColor(),
                paddingHorizontal: 10,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <Icon name="search" size={14} color={p().mutedForeground} />
              <Input
                value={state.search()}
                onChange={e => setState('search', e.value)}
                placeholder={t('sessions.scheduledTasks.workspace.search.placeholder')}
                style={{ flex: 1, fontSize: 12, color: p().foreground }}
              />
            </View>
          </If>

          <If when={state.tab() === 'history'}>
            <View
              desktop={{ windowDrag: false }}
              style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end' }}
            >
              <Button
                accessibilityLabel={t('usageInsights.actions.refresh')}
                disabled={historyLoading()}
                style={{
                  height: 30,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  backgroundColor: 'transparent',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().hover }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={() => { void historyQuery.refetch(true); }}
              >
                <If
                  when={historyLoading()}
                  else={<Icon name="refresh" size={14} color={p().mutedForeground} />}
                >
                  <DesktopSpinner name="refresh" size={14} color={p().mutedForeground} />
                </If>
                <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                  {t('usageInsights.actions.refresh')}
                </Text>
              </Button>
            </View>
          </If>
        </View>

        <Scroll style={{ flex: 1, width: '100%' }}>
          <View style={{ alignItems: 'center', paddingHorizontal: 24, paddingBottom: 20 }}>
            <View style={{ width: '100%', maxWidth: 848, gap: 4 }}>
              <If when={state.tab() === 'tasks'}>
                <If
                  when={filteredTasks().length > 0}
                  else={() => (
                    <View style={{ paddingVertical: 48, alignItems: 'center' }}>
                      <Text style={{ fontSize: 13, color: p().mutedForeground }}>
                        {app.tasks().length > 0
                          ? t('sessions.scheduledTasks.workspace.search.noResults')
                          : t('sessions.scheduledTasks.dialog.empty.noTasks')}
                      </Text>
                    </View>
                  )}
                >
                  <Each of={filteredTasks()} key={item => text(record(item.task).id)}>
                    {itemAccessor => {
                      const item = () => itemAccessor();
                      const task = () => record(item().task);
                      const projectId = () => text(item().projectId);
                      const taskId = () => text(task().id);
                      const rowKey = () => `${projectId()}:${taskId()}`;
                      const hovered = () => hoveredTasks.has(rowKey());
                      const enabled = () => task().enabled !== false;
                      const lastStatus = () => text(record(task().state).lastStatus);
                      const isRunning = () => enabled() && lastStatus() === 'running';
                      const isBusy = () => state.mutatingTaskKey() === rowKey();
                      const selected = () =>
                        text(record(desktopState.selectedScheduleTask()?.task).id) === taskId();
                      const statusRingColor = () => {
                        if (!enabled()) return p().mutedForeground;
                        if (lastStatus() === 'success') return p().success;
                        if (lastStatus() === 'error') return p().error;
                        if (lastStatus() === 'running') return p().warning;
                        return p().mutedForeground;
                      };

                      return (
                        <View
                          onMouseEnter={() => hoveredTasks.add(rowKey())}
                          onMouseLeave={() => hoveredTasks.delete(rowKey())}
                          style={{
                            minHeight: 46,
                            paddingHorizontal: 10,
                            paddingVertical: 7,
                            borderRadius: 8,
                            borderWidth: 0.5,
                            borderColor: selected() ? desktopGlassDividerColor() : 'transparent',
                            backgroundColor: selected()
                              ? p().elevated
                              : hovered()
                                ? p().hover
                                : 'transparent',
                            flexDirection: 'row',
                            alignItems: 'center',
                            gap: 10,
                            opacity: enabled() ? 1 : 0.65,
                            ...(platform.os !== 'android' && selected() && !p().dark
                              ? { boxShadow: '0 1px 3px rgba(0, 0, 0, 0.06)' }
                              : {}),
                            ...DESKTOP_BTN_TRANSITION,
                          }}
                        >
                          <Button
                            style={{
                              flex: 1,
                              minWidth: 0,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 10,
                              ...DESKTOP_BTN_TRANSITION,
                            }}
                            onPress={() => openSelectDrawer(item())}
                          >
                            {/* Status Icon Ring */}
                            <View
                              style={{
                                width: 28,
                                height: 28,
                                borderRadius: 14,
                                borderWidth: 0.5,
                                borderColor: desktopGlassDividerColor(),
                                backgroundColor: p().card,
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0,
                              }}
                            >
                              <If
                                when={isRunning() || isBusy()}
                                else={
                                  <Icon
                                    name={
                                      !enabled()
                                        ? 'pause'
                                        : lastStatus() === 'success'
                                          ? 'checkbox-circle'
                                          : lastStatus() === 'error'
                                            ? 'error-warning'
                                            : 'calendar-schedule'
                                    }
                                    size={14}
                                    color={statusRingColor()}
                                  />
                                }
                              >
                                <DesktopSpinner size={14} color={statusRingColor()} />
                              </If>
                            </View>

                            <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                              <Text
                                style={{
                                  fontSize: 13,
                                  fontWeight: '500',
                                  color: p().foreground,
                                  numberOfLines: 1,
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {text(task().name) || taskId()}
                              </Text>
                              <Text
                                style={{
                                  fontSize: 11,
                                  color: p().mutedForeground,
                                  numberOfLines: 1,
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {formatScheduleSubtitle(task())}
                              </Text>
                            </View>
                          </Button>

                          {/* Hover-revealed quick actions: Run, Edit, Pause/Resume */}
                          <If when={hovered() || selected() || isBusy()}>
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3, flexShrink: 0 }}>
                              <If when={enabled()}>
                                <Button
                                  accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.runNow')}
                                  disabled={isBusy() || isRunning()}
                                  style={{
                                    width: 26,
                                    height: 26,
                                    borderRadius: 6,
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    ...DESKTOP_BTN_TRANSITION,
                                  }}
                                  hoverStyle={{ backgroundColor: p().selection }}
                                  activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                                  onPress={() => { void handleRunTask(item()); }}
                                >
                                  <Icon name="play" size={13} color={p().foreground} />
                                </Button>
                              </If>
                              <Button
                                accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.edit')}
                                disabled={isBusy()}
                                style={{
                                  width: 26,
                                  height: 26,
                                  borderRadius: 6,
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  ...DESKTOP_BTN_TRANSITION,
                                }}
                                hoverStyle={{ backgroundColor: p().selection }}
                                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                                onPress={() => openEditDrawer(item())}
                              >
                                <Icon name="edit-2" size={13} color={p().mutedForeground} />
                              </Button>
                              <Button
                                accessibilityLabel={
                                  enabled()
                                    ? t('sessions.scheduledTasks.dialog.actions.pause')
                                    : t('sessions.scheduledTasks.dialog.actions.resume')
                                }
                                disabled={isBusy()}
                                style={{
                                  width: 26,
                                  height: 26,
                                  borderRadius: 6,
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  ...DESKTOP_BTN_TRANSITION,
                                }}
                                hoverStyle={{ backgroundColor: p().selection }}
                                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                                onPress={() => { void handleToggleTask(item()); }}
                              >
                                <Icon
                                  name={enabled() ? 'pause' : 'play'}
                                  size={13}
                                  color={p().mutedForeground}
                                />
                              </Button>
                            </View>
                          </If>
                          <If when={!hovered() && !selected() && !isBusy()}>
                            <Icon name="arrow-right-s" size={15} color={p().mutedForeground} />
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </If>
              </If>

              <If when={state.tab() === 'history'}>
                <If when={historyLoading()}>
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 8,
                      padding: 20,
                    }}
                  >
                    <DesktopSpinner size={15} color={p().mutedForeground} />
                    <Text style={{ fontSize: 13, color: p().mutedForeground }}>
                      {t('sessions.scheduledTasks.history.loading')}
                    </Text>
                  </View>
                </If>
                <If when={!historyLoading() && historyRuns().length === 0}>
                  <Text style={{ fontSize: 13, color: p().mutedForeground, padding: 24, textAlign: 'center' }}>
                    {t('sessions.scheduledTasks.history.empty.title')}
                  </Text>
                </If>
                <Each of={historyRuns()} key={(r, idx) => text(r.id) || String(idx)}>
                  {runItem => (
                    <View
                      style={{
                        minHeight: 46,
                        paddingHorizontal: 12,
                        paddingVertical: 8,
                        borderRadius: 8,
                        borderWidth: 0.5,
                        borderColor: desktopGlassDividerColor(),
                        backgroundColor: p().card,
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                      }}
                    >
                      <View style={{ flex: 1, gap: 2 }}>
                        <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                          {text(runItem().taskName) || text(runItem().taskId)}
                        </Text>
                        <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                          {formatRunStatus(runItem().status)} · {formatRunTimestamp(runItem().startedAt)}
                        </Text>
                      </View>
                      <If when={!!text(runItem().sessionId) && !!text(runItem().directory)}>
                        <Button
                          style={{
                            height: 26,
                            paddingHorizontal: 10,
                            borderRadius: 6,
                            backgroundColor: p().buttonSolid,
                            alignItems: 'center',
                            justifyContent: 'center',
                            ...DESKTOP_BTN_TRANSITION,
                          }}
                          hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                          activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                          onPress={() =>
                            desktopOpenSession({
                              kind: 'session',
                              id: text(runItem().sessionId),
                              title: text(runItem().taskName) || text(runItem().sessionId),
                              directory: text(runItem().directory),
                            })
                          }
                        >
                          <Text style={{ fontSize: 12, color: p().foreground }}>
                            {t('sessions.scheduledTasks.history.openSession')}
                          </Text>
                        </Button>
                      </If>
                    </View>
                  )}
                </Each>
              </If>
            </View>
          </View>
        </Scroll>
      </View>

      <If when={showDrawer()}>
        <View
          style={{
            width: 440,
            flexShrink: 0,
            borderLeftWidth: 0.5,
            borderLeftColor: desktopGlassDividerColor(),
            backgroundColor: p().background,
            flexDirection: 'column',
          }}
        >
          <View
            style={{
              height: 44,
              paddingHorizontal: 14,
              borderBottomWidth: 0.5,
              borderBottomColor: desktopGlassDividerColor(),
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <Text style={{ fontSize: 14, fontWeight: '600', color: p().foreground }}>
              {desktopState.creatingScheduleTask()
                ? t('sessions.scheduledTasks.dialog.actions.newTask')
                : state.editingScheduleTask()
                  ? `${t('sessions.scheduledTasks.dialog.actions.edit')}: ${text(record(state.editingScheduleTask()?.task).name) || t('sessions.scheduledTasks.dialog.title')}`
                  : text(record(desktopState.selectedScheduleTask()?.task).name) || t('sessions.scheduledTasks.dialog.title')}
            </Text>
            <Button
              accessibilityLabel={t('sessions.scheduledTasks.editor.actions.closeAria')}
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
              onPress={closeDrawer}
            >
              <Icon name="close" size={16} color={p().mutedForeground} />
            </Button>
          </View>
          <View style={{ flex: 1 }}>
            <If when={desktopState.creatingScheduleTask() || state.editingScheduleTask() !== null}>
              <Each
                of={[state.editingScheduleTask() ? text(record(state.editingScheduleTask()?.task).id) : 'new']}
                key={k => k}
              >
                {() => (
                  <TaskEditor
                    item={state.editingScheduleTask() ?? undefined}
                    onDone={() => {
                      desktopConfigurePanelLayout(200);
                      desktopState.creatingScheduleTask.set(false);
                      setState('editingScheduleTask', null);
                      void run(refresh);
                    }}
                  />
                )}
              </Each>
            </If>
            <If when={!desktopState.creatingScheduleTask() && state.editingScheduleTask() === null && desktopState.selectedScheduleTask() !== null}>
              <Each
                of={desktopState.selectedScheduleTask() ? [desktopState.selectedScheduleTask()!] : []}
                key={item => text(record(item.task).id)}
              >
                {itemAccessor => (
                  <ScheduledTaskDetail
                    item={itemAccessor()}
                    onEdit={() => openEditDrawer(itemAccessor())}
                    onOpenSession={target => desktopOpenSession(target)}
                    onDeleted={() => {
                      closeDrawer();
                      void run(refresh);
                    }}
                  />
                )}
              </Each>
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}
