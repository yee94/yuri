import { cleanup, colorScheme, computed, platform, safeArea, signal, Text, View, type GestureResponderEvent } from 'nsh';
import { Button } from 'nsh/base';
import { Haptics } from 'nsh/mobile';
import { firstAssistantNavigationContact } from '../ui/src/components/assistants/sortAssistantContacts';
import { token } from './appearance-colors';
import { AssistantAvatar } from './assistants-avatar-live';
import { YuriMark } from './branding';
import type { GuiAppsController } from './gui-apps';
import { Icon } from './Icon';
import { t } from './i18n';
import { mobilePressActiveStyle, mobilePressTransition } from './mobile-press-motion';
import { record, text } from './model';
import { showNativeActionSheet } from './native-action-menu';
import { app } from './state';
import { wideSidebarLeadingInsets } from './wide-layout';
import { WIDE_DIVIDER_WIDTH, wideDividerColor } from './wide-shell';

export type WideSidebarActiveSection = 'new-session' | 'assistant-home' | 'scheduled-home' | 'usage-insights' | null;

export interface ProjectsSidebarControls {
  homeView: () => 'projects' | 'tasks';
  switchHomeView: (view: 'projects' | 'tasks') => void;
  hasProjects: () => boolean;
  anyCollapsed: () => boolean;
  collapseAll: () => void;
  expandAll: () => void;
  onAddProject: () => void;
  onOpenSearch: () => void;
}

export interface WideSidebarHeaderProps {
  controls: ProjectsSidebarControls;
  active: () => boolean;
  activeSection: () => WideSidebarActiveSection;
  guiApps?: GuiAppsController;
  onNewSession: () => void;
  onOpenSchedules: () => void;
  onOpenAssistants: () => void;
  onOpenArchivedSessions?: () => void;
}

export interface WideSidebarFooterProps {
  activeSection: () => WideSidebarActiveSection;
  instanceOptions?: Array<{ id: string; label: string; active: boolean; disabled: boolean }>;
  onOpenSettings: () => void;
  onOpenUsage: () => void;
  onSwitchInstance?: (id?: string) => void;
  onScanQr?: () => void;
  onRemoteDesktop?: () => void;
}

const iconBtn = (size = 28) => ({
  width: size,
  height: size,
  borderRadius: 7,
  alignItems: 'center' as const,
  justifyContent: 'center' as const,
  ...mobilePressTransition('icon'),
});

const navRowStyle = (active: boolean) => ({
  height: 32,
  borderRadius: 8,
  paddingHorizontal: 8,
  flexDirection: 'row' as const,
  alignItems: 'center' as const,
  gap: 8,
  backgroundColor: active ? token('accent') : 'transparent',
  ...mobilePressTransition('row'),
});

/** PC-style top header, fixed primary nav, and Tasks|Projects pill switch for the wide left sidebar. */
export function WideSidebarHeader(props: WideSidebarHeaderProps) {
  const dark = () => colorScheme() === 'dark';
  const muted = () => String(token('muted-foreground'));
  const fg = () => String(token('foreground'));
  const navAssistant = computed(() => {
    if (!app.botsEnabled() && app.bots().length === 0) return null;
    const first = firstAssistantNavigationContact(
      app.bots().map(bot => {
        const createdAt = record(bot.latestMessagePreview).createdAt;
        return { bot, enabled: bot.enabled === true, latestMessagePreview: typeof createdAt === 'number' ? { createdAt } : null };
      }),
    );
    return first?.bot ?? null;
  });
  const assistantUnread = computed(() => app.bots().reduce((sum, bot) => sum + (Number(bot.unreadCount) || 0), 0));

  async function openDisplayMenu() {
    const { controls } = props;
    const items: Array<{ id: string; label: string; icon?: 'arrow-up-s' | 'arrow-down-s' | 'archive' }> = [
      ...(controls.hasProjects()
        ? [
            { id: 'collapse-all', label: t('sessions.sidebar.header.displayMode.collapseAll'), icon: 'arrow-up-s' as const },
            { id: 'expand-all', label: t('sessions.sidebar.header.displayMode.expandAll'), icon: 'arrow-down-s' as const },
          ]
        : []),
      ...(props.onOpenArchivedSessions
        ? [{ id: 'archived', label: t('sessions.sidebar.task.shelf.settled'), icon: 'archive' as const }]
        : []),
    ];
    if (!items.length) return;
    Haptics.impact('light');
    const res = await showNativeActionSheet({ title: t('sessions.sidebar.projectsTitle'), items });
    if (res.action === 'collapse-all') controls.collapseAll();
    else if (res.action === 'expand-all') controls.expandAll();
    else if (res.action === 'archived') props.onOpenArchivedSessions?.();
  }

  return (
    <View testID="wide-sidebar-header" class="shrink-0" style={{ paddingTop: Math.max(safeArea().top, 8) }}>
      {/* Brand + quick actions */}
      <View class="flex-row items-center justify-between" style={{ height: 36, paddingLeft: 10 + wideSidebarLeadingInsets(safeArea().left, platform.idiom).header, paddingRight: 10 }}>
        <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
          <YuriMark pixelSize={16} decorative style={{ flexShrink: 0 }} />
          <Text class="font-semibold text-foreground" style={{ fontSize: 14, lineHeight: 18, numberOfLines: 1 }}>
            Yuri
          </Text>
        </View>
        <View class="flex-row items-center gap-1 shrink-0">
          <If when={!!props.guiApps?.entryVisible()}>
            <Button
              testID="wide-sidebar-gui-apps"
              accessibilityLabel={t('guiPlugins.apps')}
              style={iconBtn(28)}
              activeStyle={mobilePressActiveStyle('icon')}
              onPress={() => { Haptics.impact('light'); props.guiApps?.show(); }}
            >
              <Icon name="apps-2-ai" size={15} color={muted()} />
            </Button>
          </If>
          <Button
            testID="wide-sidebar-search"
            accessibilityLabel={t('mobile.sessions.searchAria')}
            style={iconBtn(28)}
            activeStyle={mobilePressActiveStyle('icon')}
            onPress={() => { Haptics.impact('light'); props.controls.onOpenSearch(); }}
          >
            <Icon name="search" size={15} color={muted()} />
          </Button>
        </View>
      </View>

      {/* Fixed primary navigation actions matching DesktopSidebar */}
      <View style={{ paddingHorizontal: 8, paddingTop: 2, paddingBottom: 4, gap: 2 }}>
        <Button
          testID="wide-sidebar-new-session"
          style={navRowStyle(props.activeSection() === 'new-session')}
          activeStyle={mobilePressActiveStyle('row')}
          onPress={() => { Haptics.impact('light'); props.onNewSession(); }}
        >
          <Icon name="chat-new" size={15} color={props.activeSection() === 'new-session' ? fg() : muted()} />
          <Text
            class={props.activeSection() === 'new-session' ? 'text-foreground font-medium flex-1 min-w-0' : 'text-foreground flex-1 min-w-0'}
            style={{ fontSize: 13, lineHeight: 17, numberOfLines: 1 }}
          >
            {t('sessions.sidebar.header.actions.newSession')}
          </Text>
        </Button>

        <Button
          testID="wide-sidebar-schedules"
          style={navRowStyle(props.activeSection() === 'scheduled-home')}
          activeStyle={mobilePressActiveStyle('row')}
          onPress={() => { Haptics.impact('light'); props.onOpenSchedules(); }}
        >
          <Icon name="time" size={15} color={props.activeSection() === 'scheduled-home' ? fg() : muted()} />
          <Text
            class={props.activeSection() === 'scheduled-home' ? 'text-foreground font-medium flex-1 min-w-0' : 'text-foreground flex-1 min-w-0'}
            style={{ fontSize: 13, lineHeight: 17, numberOfLines: 1 }}
          >
            {t('sessions.sidebar.header.actions.scheduledTasks')}
          </Text>
        </Button>

        <If when={app.botsEnabled() || app.bots().length > 0}>
          <Button
            testID="wide-sidebar-assistants"
            style={navRowStyle(props.activeSection() === 'assistant-home')}
            activeStyle={mobilePressActiveStyle('row')}
            onPress={() => { Haptics.impact('light'); props.onOpenAssistants(); }}
          >
            <If
              when={navAssistant()}
              else={<Icon name="robot-2" size={15} color={props.activeSection() === 'assistant-home' ? fg() : muted()} />}
            >
              {bot => (
                <View style={{ width: 16, height: 16, borderRadius: 4, overflow: 'hidden', flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>
                  <AssistantAvatar bot={bot()} size={16} active={props.active()} />
                </View>
              )}
            </If>
            <Text
              class={props.activeSection() === 'assistant-home' ? 'text-foreground font-medium flex-1 min-w-0' : 'text-foreground flex-1 min-w-0'}
              style={{ fontSize: 13, lineHeight: 17, numberOfLines: 1 }}
            >
              {t('assistants.title')}
            </Text>
            <If when={assistantUnread() > 0}>
              <View class="rounded-full bg-destructive items-center justify-center px-1" style={{ minWidth: 16, height: 16 }}>
                <Text style={{ fontSize: 10, fontWeight: '600', color: '#FFFFFF' }}>
                  {assistantUnread() > 99 ? '99+' : String(assistantUnread())}
                </Text>
              </View>
            </If>
          </Button>
        </If>
      </View>

      {/* Section header: Tasks | Projects pill switch + display menu + add project */}
      <View class="flex-row items-center justify-between" style={{ paddingHorizontal: 8, paddingTop: 4, paddingBottom: 6 }}>
        <View
          class="flex-row items-center"
          style={{
            height: 28,
            borderRadius: 14,
            padding: 2,
            gap: 2,
            backgroundColor: dark() ? 'rgba(255,255,255,0.07)' : 'rgba(33,33,33,0.07)',
          }}
        >
          {(
            [
              ['tasks', 'list-check-2', t('sessions.sidebar.view.tasks')],
              ['projects', 'folder-tree', t('sessions.sidebar.projectsTitle')],
            ] as const
          ).map(([mode, icon, label]) => {
            const selected = () => props.controls.homeView() === mode;
            return (
              <Button
                testID={`wide-sidebar-view-${mode}`}
                accessibilityLabel={label}
                accessibilityState={{ selected: selected() }}
                style={{
                  height: 24,
                  paddingLeft: 7,
                  paddingRight: selected() ? 9 : 7,
                  borderRadius: 12,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  backgroundColor: selected() ? token('background') : 'transparent',
                }}
                onPress={() => {
                  Haptics.impact('light');
                  props.controls.switchHomeView(mode);
                }}
              >
                <Icon name={icon} size={14} color={selected() ? fg() : muted()} />
                <If when={selected()}>
                  <Text style={{ fontSize: 12, fontWeight: '500', color: fg(), numberOfLines: 1 }}>{label}</Text>
                </If>
              </Button>
            );
          })}
        </View>

        <View class="flex-row items-center" style={{ gap: 2 }}>
          <If when={props.controls.homeView() === 'projects' && (props.controls.hasProjects() || !!props.onOpenArchivedSessions)}>
            <Button
              testID="wide-sidebar-display-menu"
              accessibilityLabel={t('sessions.sidebar.header.actions.sessionDisplayMode')}
              style={iconBtn(26)}
              activeStyle={mobilePressActiveStyle('icon')}
              onPress={() => { void openDisplayMenu(); }}
            >
              <Icon name="more-2" size={14} color={muted()} />
            </Button>
          </If>
          <Button
            testID="wide-sidebar-add-project"
            accessibilityLabel={t('sessions.sidebar.header.actions.addProject')}
            style={iconBtn(26)}
            activeStyle={mobilePressActiveStyle('icon')}
            onPress={() => { Haptics.impact('light'); props.controls.onAddProject(); }}
          >
            <Icon name="add" size={15} color={muted()} />
          </Button>
        </View>
      </View>
    </View>
  );
}

/** PC-style bottom utility bar (Settings, Usage, Instances/QR, Remote Desktop) replacing the phone TabBar in wide mode. */
export function WideSidebarFooter(props: WideSidebarFooterProps) {
  const muted = () => String(token('muted-foreground'));
  const fg = () => String(token('foreground'));
  const usageActive = () => props.activeSection() === 'usage-insights';

  async function openConnectionMenu() {
    const instances = props.instanceOptions ?? [];
    const items = [
      ...instances.map(inst => ({
        id: `inst:${inst.id}`,
        label: inst.active ? `${inst.label} ✓` : inst.label,
        icon: 'server' as const,
        disabled: inst.disabled || inst.active,
      })),
      ...(props.onScanQr ? [{ id: 'scan', label: t('mobile.projects.menu.scanQr'), icon: 'scan-2' as const }] : []),
      ...(props.onSwitchInstance ? [{ id: 'manage', label: t('mobile.projects.menu.switchInstance'), icon: 'server' as const }] : []),
    ];
    if (!items.length) return;
    Haptics.impact('light');
    const res = await showNativeActionSheet({ title: text(app.connection()?.label) || 'Yuri', items });
    if (!res.action) return;
    if (res.action === 'scan') props.onScanQr?.();
    else if (res.action === 'manage') props.onSwitchInstance?.();
    else if (res.action.startsWith('inst:')) props.onSwitchInstance?.(res.action.slice(5));
  }

  return (
    <View
      testID="wide-sidebar-footer"
      class="shrink-0 flex-row items-center"
      style={{
        paddingHorizontal: 12,
        paddingTop: 8,
        paddingBottom: platform.os === 'ios' ? Math.max(10, Math.min(safeArea().bottom, 14)) : Math.max(10, safeArea().bottom),
        gap: 6,
      }}
    >
      <Button
        testID="wide-sidebar-settings"
        accessibilityLabel={t('sessions.sidebar.footer.actions.settings')}
        style={iconBtn(32)}
        activeStyle={mobilePressActiveStyle('icon')}
        onPress={() => { Haptics.impact('light'); props.onOpenSettings(); }}
      >
        <Icon name="settings-3" size={17} color={muted()} />
      </Button>
      <Button
        testID="wide-sidebar-usage"
        accessibilityLabel={t('usageInsights.entry.tooltip')}
        accessibilityState={{ selected: usageActive() }}
        style={{ ...iconBtn(32), backgroundColor: usageActive() ? token('accent') : 'transparent' }}
        activeStyle={mobilePressActiveStyle('icon')}
        onPress={() => { Haptics.impact('light'); props.onOpenUsage(); }}
      >
        <Icon name="bar-chart-2" size={17} color={usageActive() ? fg() : muted()} />
      </Button>
      <If when={!!props.onSwitchInstance || !!props.onScanQr}>
        <Button
          testID="wide-sidebar-instances"
          accessibilityLabel={t('mobile.projects.menu.switchInstance')}
          style={iconBtn(32)}
          activeStyle={mobilePressActiveStyle('icon')}
          onPress={() => { void openConnectionMenu(); }}
        >
          <Icon name="server" size={17} color={muted()} />
        </Button>
      </If>
      <If when={!!props.onRemoteDesktop}>
        <Button
          testID="wide-sidebar-remote-desktop"
          accessibilityLabel={t('remoteDesktop.title')}
          style={iconBtn(32)}
          activeStyle={mobilePressActiveStyle('icon')}
          onPress={() => { Haptics.impact('light'); props.onRemoteDesktop?.(); }}
        >
          <Icon name="computer" size={17} color={muted()} />
        </Button>
      </If>
    </View>
  );
}

export interface WideSplitHandleProps {
  testID: string;
  /** 'left' drags the right edge of the left sidebar; 'right' drags the left edge of the right side pane. */
  side: 'left' | 'right';
  width: () => number;
  bounds: () => { min: number; max: number };
  onResize: (width: number) => void;
  onReset: () => void;
}

/** Soft theme-derived hairline with a centered tactile grabber pill and 24pt touch drag zone. */
export function WideSplitHandle(props: WideSplitHandleProps) {
  const dragging = signal(false);
  const dark = () => colorScheme() === 'dark';
  const fg = () => String(token('foreground'));
  let gesture: { finger: number; startX: number; startWidth: number; moved: boolean } | undefined;
  let lastTapAt = 0;

  const cancel = () => {
    gesture = undefined;
    dragging.set(false);
  };
  cleanup(cancel);

  const clampWidth = (raw: number) => {
    const { min, max } = props.bounds();
    return Math.min(max, Math.max(min, Math.round(raw)));
  };

  function start(event: GestureResponderEvent) {
    gesture = { finger: event.identifier, startX: event.pageX, startWidth: props.width(), moved: false };
    dragging.set(true);
    Haptics.impact('light');
    return true;
  }

  function move(event: GestureResponderEvent) {
    if (!gesture || gesture.finger !== event.identifier) return;
    if (event.touches.length > 1) { cancel(); return; }
    const dx = event.pageX - gesture.startX;
    if (!gesture.moved && Math.abs(dx) < 3) return;
    gesture.moved = true;
    const delta = props.side === 'left' ? dx : -dx;
    props.onResize(clampWidth(gesture.startWidth + delta));
  }

  function release(event: GestureResponderEvent) {
    const g = gesture;
    cancel();
    if (!g || g.finger !== event.identifier || g.moved) return;
    const now = event.timestamp || performance.now();
    if (now - lastTapAt < 380) {
      lastTapAt = 0;
      Haptics.impact('light');
      props.onReset();
    } else {
      lastTapAt = now;
    }
  }

  const lineColor = () => dragging()
    ? `color-mix(in srgb, ${fg()} ${dark() ? 15 : 18}%, transparent)`
    : wideDividerColor(fg(), dark());

  const pillColor = () => dragging()
    ? `color-mix(in srgb, ${fg()} ${dark() ? 36 : 38}%, transparent)`
    : `color-mix(in srgb, ${fg()} ${dark() ? 14 : 16}%, transparent)`;

  return (
    <View
      style={{
        width: WIDE_DIVIDER_WIDTH,
        position: 'relative',
        zIndex: 10,
        backgroundColor: lineColor(),
      }}
    >
      <View
        testID={props.testID}
        accessible
        role="adjustable"
        accessibilityLabel={t('textarea.resizeHandleAria')}
        accessibilityValue={{ min: props.bounds().min, max: props.bounds().max, now: props.width() }}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={e => {
          if (e.actionName === 'increment') props.onResize(clampWidth(props.width() + 24));
          else if (e.actionName === 'decrement') props.onResize(clampWidth(props.width() - 24));
        }}
        style={{
          position: 'absolute',
          left: -12,
          width: 24,
          top: 0,
          bottom: 0,
          alignItems: 'center',
          justifyContent: 'center',
        }}
        onTouchCancel={cancel}
        onStartShouldSetResponder={e => e.touches.length === 1}
        onResponderGrant={start}
        onResponderMove={move}
        onResponderRelease={release}
        onResponderTerminate={cancel}
      >
        <View
          accessible={false}
          style={{
            width: dragging() ? 4.5 : 3.5,
            height: dragging() ? 44 : 32,
            borderRadius: 3,
            backgroundColor: pillColor(),
            pointerEvents: 'none',
          }}
        />
      </View>
    </View>
  );
}
