import { cleanup, computed, effect, platform, Scroll, Text, untracked, View, windowSize, type JSX, type PressEvent } from 'nsh';
import { hasMacGlass } from './glass-surface';
import { Button } from 'nsh/base';
import { isAvailable as isDesktopAvailable, Menu, type MenuItem } from 'nsh/desktop';
import {
  AssistantAvatar,
  clearDesktopAvatarPointer,
  reportDesktopAvatarPointer,
  StaticAssistantAvatar,
} from './assistants-avatar-live';
import {
  assistantContacts,
  orderedAssistants,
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
import { BotEditor } from './features';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive, createKeySet, createScopeLane, createStore } from './kit';
import { record, text, type Row } from './model';
import { DesktopNavPageProvider } from './navigation-page';
import { app, refresh, run } from './state';
import type { DesktopChatProps } from './desktop-chat';
import {
  createDesktopDoubleClickDetector,
  recordDesktopPressDoubleClick,
} from './desktop-double-click-core';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SOLID_ACTIVE_STYLE,
} from './desktop-motion';
import {
  desktopCurrentDirectory,
  desktopOpenMainTab,
  desktopOpenSettings,
  desktopRequestComposerFocus,
  desktopState,
} from './desktop-state';
import {
  DESKTOP_GEOMETRY,
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassPillStyle,
  desktopPalette,
} from './desktop-theme';
import { desktopLeftControlsClearance, DesktopWindowsWindowControls } from './desktop-titlebar';

const desktopConnectionScopeKey = () => {
  const conn = app.connection();
  return conn ? `${conn.id}:${conn.url}:${conn.authorizationID ?? ''}` : '';
};

type DesktopAssistantsViewProps = {
  Chat: (props: DesktopChatProps) => JSX.Element;
  active?: () => boolean;
  onOpenMiniChat?: (assistantId: string) => void;
};

export function DesktopAssistantsView(props: DesktopAssistantsViewProps) {
  return (
    <Each of={[desktopConnectionScopeKey()]} key={k => k}>
      {() => <DesktopAssistantsViewBody Chat={props.Chat} active={props.active} onOpenMiniChat={props.onOpenMiniChat} />}
    </Each>
  );
}

function DesktopAssistantsViewBody(props: DesktopAssistantsViewProps) {
  const viewActive = () => props.active?.() ?? true;
  const p = () => desktopPalette();
  const bots = computed(() => app.bots());
  const contacts = computed(() => assistantContacts(bots()));
  const orderedBots = computed(() => orderedAssistants(bots()));
  const selectedBot = computed<Row | null>(() => {
    const id = desktopState.selectedAssistantId();
    const items = orderedBots();
    return (id ? items.find(b => text(b.id) === id) : undefined) ?? items[0] ?? null;
  });
  let previousBotId = untracked(() => text(selectedBot()?.id));
  const shouldAnimateAssistantEntrance = (nextBotId: string): boolean => {
    const changed = Boolean(previousBotId) && nextBotId !== previousBotId;
    previousBotId = nextBotId;
    return changed;
  };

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
  const assistantDoubleClick = createDesktopDoubleClickDetector();
  effect(() => {
    if (!viewActive()) assistantDoubleClick.reset();
  });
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
    assistantDoubleClick.reset();
    desktopState.editingBot.set(null);
    desktopState.creatingBot.set(false);
    desktopOpenSettings({
      page: 'assistants',
      create: true,
      directory: desktopCurrentDirectory(app.projects()) || undefined,
    });
  }

  function openEditAssistant(bot: Row) {
    assistantDoubleClick.reset();
    desktopState.editingBot.set(null);
    desktopState.creatingBot.set(false);
    desktopOpenSettings({
      page: 'assistants',
      entity: text(bot.id),
      directory: desktopCurrentDirectory(app.projects()) || undefined,
    });
  }

  function handleAssistantContactPress(assistantId: string, event: PressEvent) {
    const isDoubleClick = assistantId
      ? recordDesktopPressDoubleClick(assistantDoubleClick, assistantId, event)
      : (assistantDoubleClick.reset(), false);
    if (isDoubleClick && props.onOpenMiniChat && assistantId) {
      props.onOpenMiniChat(assistantId);
      return;
    }
    desktopState.creatingBot.set(false);
    desktopState.editingBot.set(null);
    desktopState.selectedAssistantId.set(assistantId);
    desktopRequestComposerFocus(`assistant:${assistantId}`);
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
    assistantDoubleClick.reset();
    if (!isDesktopAvailable) return;
    const items: MenuItem[] = [
      {
        label: t(bot.pinnedAt == null ? 'assistants.menu.pin' : 'assistants.menu.unpin'),
        onSelect: () => { void handleTogglePin(bot); },
      },
      ...(props.onOpenMiniChat
        ? [
            {
              label: t('sessions.sidebar.session.menu.openMiniChatWindow'),
              onSelect: () => props.onOpenMiniChat?.(text(bot.id)),
            },
          ]
        : []),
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
          ...(hasMacGlass()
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
                    <View
                      role="button"
                      accessible
                      focusable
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
                        cursor: 'pointer',
                        backgroundColor: selected() ? selectedBg() : 'transparent',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: selected() ? selectedBg() : desktopGlassHoverFill() }}
                      activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                      onPress={event => {
                        handleAssistantContactPress(text(pinned().id), event);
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
                    </View>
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
                    <View
                      role="button"
                      accessible
                      focusable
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
                        cursor: 'pointer',
                        backgroundColor: selected() ? desktopGlassActiveFill() : 'transparent',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: selected() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
                      activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                      onPress={event => {
                        handleAssistantContactPress(botId(), event);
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
                    </View>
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
              {bot => {
                const animateEntrance = shouldAnimateAssistantEntrance(text(bot().id));
                return (
                  <props.Chat
                    assistantSurface
                    active={viewActive}
                    animateEntrance={animateEntrance}
                    target={assistantChatTarget(bot())}
                    contactBot={() => selectedBot()}
                  />
                );
              }}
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
