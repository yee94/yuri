import {
  cleanup,
  computed,
  effect,
  lifecycle,
  locale,
  platform,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type ViewStyle,
} from 'nsh';
import { Button, Input, TextView } from 'nsh/base';
import { isAvailable as isDesktopAvailable, Menu, type MenuItem } from 'nsh/desktop';
import { formatCompactRunDuration, resolveRunDurationMs } from '../ui/src/lib/scheduledTaskRunDuration';
import { nativeCodeTextViewStyles } from './appearance';
import { token } from './appearance-colors';
import { showNativeConfirm } from './confirm-dialog';
import { NativeActionMenuButton, showNativeActionSheet, type NativeActionMenuItem } from './native-action-menu';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_CLOSE_ACTIVE_STYLE,
  desktopCloseButtonHoverStyle,
  desktopConfigurePanelLayout,
  desktopSpringTransition,
  DesktopSpinner,
  DesktopSpringRefreshIcon,
} from './desktop-motion';
import { useDesktopWindowActions } from './desktop-state';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  DESKTOP_GEOMETRY,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassSegmentThumbStyle,
  desktopGlassSegmentTrackStyle,
  desktopHeaderBarStyle,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
  desktopInspectorPanelStyle,
  desktopPalette,
} from './desktop-theme';
import { desktopLeftControlsClearance } from './desktop-titlebar';
import { windowsCaption } from './windows-caption';
import { TaskEditor } from './features';
import { Icon } from './Icon';
import { language, t } from './i18n';
import { createInterval, createKeySet, createRuntimeEvent, createStore } from './kit';
import { record, text, type ChatTarget, type Project, type Row } from './model';
import { DesktopNavPageProvider } from './navigation-page';
import { NativeProjectIcon } from './projects-icon';
import { configuredProjectIcon } from './projects-presentation';
import {
  createScheduledCatalog,
  createScheduledHistory,
  findScheduledTask,
  isScriptRun,
  isScriptTask,
  scheduledRunTarget,
  scheduledStatusLabel,
  scheduleSummary,
  sortScheduledTasks,
  taskIdentity,
  taskKey,
  type ScheduledTaskRun,
  type TaskIdentity,
} from './schedules-state';
import { foldRuns, runStatusLabel, skipReasonText } from './schedules-script';
import { ScheduleAssistantRequest, ScheduleCode, ScheduleDependencyWarning } from './schedules-script-ui';
import { ScheduledRunPage } from './schedules';
import {
  SettingsCompactPaneProvider,
  SettingsFeedback,
  SettingsGroup,
  SettingsRow,
  SettingsValue,
  settingsCardStyle,
  settingsPalette,
  settingsType,
} from './settings-controls';
import { app, epoch } from './state';
import { resolveActiveProjectsAttention } from './desktop-host-pool';

type Catalog = ReturnType<typeof createScheduledCatalog>;
type MainTab = 'tasks' | 'history';
type TaskFilter = 'all' | 'active' | 'paused';

const RUN_EVENTS = [
  'scheduled-task-ran',
  'yuri:scheduled-task-ran',
  'yuri:scheduled-tasks-changed',
  'event-stream-ready',
  'yuri:event-stream-ready',
  'reconnected',
] as const;

const isWindowsDesktop = () => platform.os === 'windows';

const desktopConnectionScopeKey = () => {
  const conn = app.connection();
  return conn ? `${conn.id}:${conn.url}:${conn.authorizationID ?? ''}` : '';
};

const pad2 = (n: number) => String(n).padStart(2, '0');

function formatDateTime(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 8.64e15) {
    return '—';
  }
  const d = new Date(value);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatDurationMs(value: number | null): string {
  if (value === null) return '—';
  if (value < 1000) return t('sessions.scheduledTasks.history.duration.lessThanOneSecond');
  const s = Math.floor(value / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h) return t('sessions.scheduledTasks.history.duration.hoursMinutes', { hours: h, minutes: m % 60 });
  if (m) return t('sessions.scheduledTasks.history.duration.minutesSeconds', { minutes: m, seconds: s % 60 });
  return t('sessions.scheduledTasks.history.duration.seconds', { count: s });
}

function formatRelativeTime(value: unknown, nowMs: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—';
  const delta = value - nowMs;
  const abs = Math.abs(delta);
  if (abs < 60_000) {
    return t(
      delta >= 0
        ? 'sessions.scheduledTasks.dialog.relativeTime.inLessThanOneMinute'
        : 'sessions.scheduledTasks.dialog.relativeTime.justNow',
    );
  }
  if (abs < 3_600_000) {
    return t(
      delta >= 0
        ? 'sessions.scheduledTasks.dialog.relativeTime.inMinutes'
        : 'sessions.scheduledTasks.dialog.relativeTime.minutesAgo',
      { count: Math.round(abs / 60_000) },
    );
  }
  return t(
    delta >= 0
      ? 'sessions.scheduledTasks.dialog.relativeTime.inDuration'
      : 'sessions.scheduledTasks.dialog.relativeTime.durationAgo',
    { duration: formatDurationMs(abs) },
  );
}

function directoryName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) || path || '/';
}

type StatusTone = {
  color: string;
  bg: string;
  border: string;
  icon: Parameters<typeof Icon>[0]['name'];
  spinning: boolean;
};

function resolveTaskStatusTone(enabled: boolean, lastStatus: string, busy: boolean): StatusTone {
  const p = desktopPalette();
  const dark = p.dark;
  if (busy || (enabled && lastStatus === 'running')) {
    return {
      color: p.warning,
      bg: desktopColorWithAlpha(p.warning, dark ? 0.16 : 0.12),
      border: desktopColorWithAlpha(p.warning, dark ? 0.34 : 0.28),
      icon: 'loader-4',
      spinning: true,
    };
  }
  if (!enabled) {
    return {
      color: p.mutedForeground,
      bg: desktopGlassInsetFill(),
      border: desktopGlassDividerColor(),
      icon: 'pause',
      spinning: false,
    };
  }
  if (lastStatus === 'success') {
    return {
      color: p.success,
      bg: desktopColorWithAlpha(p.success, dark ? 0.16 : 0.11),
      border: desktopColorWithAlpha(p.success, dark ? 0.32 : 0.24),
      icon: 'checkbox-circle',
      spinning: false,
    };
  }
  if (lastStatus === 'error') {
    return {
      color: p.error,
      bg: desktopColorWithAlpha(p.error, dark ? 0.16 : 0.11),
      border: desktopColorWithAlpha(p.error, dark ? 0.34 : 0.26),
      icon: 'error-warning',
      spinning: false,
    };
  }
  return {
    color: p.mutedForeground,
    bg: desktopGlassInsetFill(),
    border: desktopGlassDividerColor(),
    icon: 'calendar-schedule',
    spinning: false,
  };
}

function resolveRunStatusTone(status: ScheduledTaskRun['status']): StatusTone {
  const p = desktopPalette();
  const dark = p.dark;
  if (status === 'skipped' || status === 'cancelled') return { color: p.mutedForeground, bg: desktopGlassInsetFill(), border: desktopGlassDividerColor(), icon: status === 'skipped' ? 'pause-circle' : 'stop-circle', spinning: false };
  if (status === 'running') {
    return {
      color: p.warning,
      bg: desktopColorWithAlpha(p.warning, dark ? 0.16 : 0.12),
      border: desktopColorWithAlpha(p.warning, dark ? 0.34 : 0.28),
      icon: 'loader-4',
      spinning: true,
    };
  }
  if (status === 'success') {
    return {
      color: p.success,
      bg: desktopColorWithAlpha(p.success, dark ? 0.16 : 0.11),
      border: desktopColorWithAlpha(p.success, dark ? 0.32 : 0.24),
      icon: 'checkbox-circle',
      spinning: false,
    };
  }
  return {
    color: p.error,
    bg: desktopColorWithAlpha(p.error, dark ? 0.16 : 0.11),
    border: desktopColorWithAlpha(p.error, dark ? 0.34 : 0.26),
    icon: 'error-warning',
    spinning: false,
  };
}

function StatusRing(props: { tone: () => StatusTone; size?: number; iconSize?: number }) {
  const dim = () => props.size ?? 32;
  const iconDim = () => props.iconSize ?? 15;
  return (
    <View
      accessible={false}
      style={{
        width: dim(),
        height: dim(),
        borderRadius: dim() / 2,
        borderWidth: 0.5,
        borderColor: props.tone().border,
        backgroundColor: props.tone().bg,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      <If
        when={props.tone().spinning}
        else={<Icon name={props.tone().icon} size={iconDim()} color={props.tone().color} />}
      >
        <DesktopSpinner size={iconDim()} color={props.tone().color} />
      </If>
    </View>
  );
}

function InspectorCloseButton(props: { onPress: () => void; style?: ViewStyle; testID?: string }) {
  const p = () => desktopPalette();
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={t('sessions.scheduledTasks.editor.actions.closeAria')}
      style={{
        width: 28,
        height: 28,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
        ...desktopSpringTransition(),
        ...props.style,
      }}
      hoverStyle={desktopCloseButtonHoverStyle(true)}
      activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
      onPress={props.onPress}
    >
      <Icon name="close" size={15} color={p().mutedForeground} />
    </Button>
  );
}

type UnreadSchedules = () => Readonly<Record<string, string>>;

function ScheduleUnreadDot() {
  return <View accessibilityLabel={t('sessions.sidebar.session.status.unread')} style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: desktopPalette().sessionUnread }} />;
}

function DesktopRunCard(props: {
  unread: UnreadSchedules;
  run: ScheduledTaskRun;
  project?: Project;
  started: string;
  now: number;
  compact?: boolean;
  active: () => boolean;
  onOpenSession: (target: ChatTarget) => void;
  onOpenRun: () => void;
  selected: boolean;
  count: number;
}) {
  const p = () => desktopPalette();
  const target = () => scheduledRunTarget(props.run);
  const tone = () => resolveRunStatusTone(props.run.status);
  const elapsed = () =>
    formatCompactRunDuration(resolveRunDurationMs(props.run, props.now)) ??
    (props.run.status === 'running' ? t('sessions.scheduledTasks.history.duration.pending') : '');
  const location = () => {
    const projectLabel = props.project?.name || (props.project ? directoryName(props.project.path) : props.run.projectId || t('sessions.scheduledTasks.script.scope.global'));
    const dirLabel = props.run.directory ? directoryName(props.run.directory) : '';
    return dirLabel && dirLabel !== projectLabel ? `${projectLabel} · ${dirLabel}` : projectLabel;
  };

  return (
    <View
      testID={`scheduled-run-${props.run.id}`}
      style={{
        ...settingsCardStyle(14),
        ...(props.selected ? { backgroundColor: desktopGlassActiveFill() } : {}),
        paddingHorizontal: props.compact ? 12 : 14,
        paddingVertical: props.compact ? 10 : 12,
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 11,
        ...DESKTOP_BTN_TRANSITION,
      }}
    >
      <View style={{ marginTop: 1 }}>
        <StatusRing tone={tone} size={props.compact ? 26 : 30} iconSize={props.compact ? 13 : 14} />
      </View>

      <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <If when={!!props.run.sessionId && !!props.unread()[props.run.sessionId]}><ScheduleUnreadDot /></If>
            <If when={!props.compact}>
              <Text
                style={{
                  fontSize: 13.5,
                  fontWeight: '600',
                  color: p().foreground,
                  flexShrink: 1,
                  numberOfLines: 1,
                  textOverflow: 'ellipsis',
                }}
              >
                {props.run.taskName || props.run.taskId}
              </Text>
            </If>
            <View
              style={{
                paddingHorizontal: 7,
                height: 20,
                borderRadius: 999,
                backgroundColor: tone().bg,
                borderWidth: 0.5,
                borderColor: tone().border,
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: '500', color: tone().color }}>
                {runStatusLabel(props.run)} {props.count > 1 ? t('sessions.scheduledTasks.script.run.folded', { count: props.count }) : ''}
              </Text>
            </View>
            <If when={!!elapsed()}>
              <Text
                style={{
                  fontSize: 11.5,
                  color: p().mutedForeground,
                  fontVariant: ['tabular-nums'],
                  flexShrink: 0,
                }}
              >
                {elapsed()}
              </Text>
            </If>
          </View>

          <If when={isScriptRun(props.run)} else={<If when={!!target()}>
            <Button
              accessibilityLabel={`${props.run.taskName}, ${t('sessions.scheduledTasks.history.openSession')}`}
              style={{
                ...desktopButtonStyle('secondary', 'sm'),
                height: 26,
                paddingHorizontal: 9,
                flexShrink: 0,
              }}
              hoverStyle={desktopButtonHoverStyle('secondary')}
              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
              onPress={() => {
                const next = target();
                if (next && props.active()) props.onOpenSession(next);
              }}
            >
              <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                {t('sessions.scheduledTasks.history.openSession')}
              </Text>
              <Icon name="arrow-right-s" size={13} color={p().mutedForeground} />
            </Button>
          </If>}>
            <Button testID={`desktop-run-open-${props.run.id}`} style={desktopButtonStyle('secondary', 'sm')} hoverStyle={desktopButtonHoverStyle('secondary')} onPress={props.onOpenRun}>
              <Text class="text-xs" style={{ color: p().foreground }}>{t('sessions.scheduledTasks.script.run.open')}</Text>
            </Button>
          </If>
        </View>

        <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
          <If when={!props.compact}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, minWidth: 0 }}>
              <NativeProjectIcon
                project={props.project}
                active={props.active()}
                size={13}
                fallback={
                  <Icon
                    name={configuredProjectIcon(props.project?.icon) ?? 'folder'}
                    size={13}
                    color={p().mutedForeground}
                  />
                }
              />
              <Text
                style={{
                  fontSize: 11.5,
                  color: p().mutedForeground,
                  numberOfLines: 1,
                  textOverflow: 'ellipsis',
                }}
              >
                {location()}
              </Text>
            </View>
          </If>

          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            <Icon name="time" size={12} color={p().mutedForeground} />
            <Text style={{ fontSize: 11.5, color: p().mutedForeground, fontVariant: ['tabular-nums'] }}>
              {props.started}
            </Text>
          </View>

          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            <Icon
              name={props.run.trigger === 'manual' ? 'play' : 'calendar-schedule'}
              size={12}
              color={p().mutedForeground}
            />
            <Text style={{ fontSize: 11.5, color: p().mutedForeground }}>
              {t(`sessions.scheduledTasks.history.trigger.${props.run.trigger}`)}
            </Text>
          </View>
        </View>

        <If when={!!skipReasonText(props.run)}>
          <View
            style={{
              marginTop: 2,
              paddingHorizontal: 9,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: desktopColorWithAlpha(p().error, p().dark ? 0.13 : 0.08),
              borderWidth: 0.5,
              borderColor: desktopColorWithAlpha(p().error, p().dark ? 0.28 : 0.2),
              flexDirection: 'row',
              alignItems: 'flex-start',
              gap: 6,
            }}
          >
            <View style={{ marginTop: 1 }}>
              <Icon name="error-warning" size={12} color={p().error} />
            </View>
            <Text
              style={{
                flex: 1,
                fontSize: 11.5,
                lineHeight: 16,
                color: p().error,
                numberOfLines: 3,
              }}
            >
              {skipReasonText(props.run)}
            </Text>
          </View>
        </If>
      </View>
    </View>
  );
}

function DesktopHistoryListSection(props: {
  unread: UnreadSchedules;
  identity?: TaskIdentity;
  compact?: boolean;
  active: () => boolean;
  refreshSignal?: () => number;
  onLoadingChange?: (loading: boolean) => void;
  onOpenRun: (runs: ScheduledTaskRun[]) => void;
  selectedRunId?: string;
  onOpenSession: (target: ChatTarget) => void;
}) {
  const p = () => desktopPalette();
  const history = createScheduledHistory(props.identity, () => props.active());
  const groups = computed(() => foldRuns(history.runs()));
  const now = signal(Date.now());
  const active = () => history.current() && props.active() && lifecycle() === 'active';
  const projects = computed(() => new Map(app.projects().map(proj => [proj.id, proj])));
  const runDate = computed(
    () =>
      new Intl.DateTimeFormat(language() === 'system' ? locale() : language(), {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
  );

  effect(() => {
    const isVisible = active();
    untracked(() => {
      if (isVisible) void history.revalidate();
      else history.suspend();
    });
  });

  let lastRefreshToken = untracked(() => props.refreshSignal?.() ?? 0);
  effect(() => {
    const next = props.refreshSignal?.() ?? 0;
    if (next !== lastRefreshToken) {
      lastRefreshToken = next;
      if (active()) untracked(() => { void history.load(false); });
    }
  });

  effect(() => {
    props.onLoadingChange?.(history.loading());
  });

  createInterval(
    () => now.set(Date.now()),
    () => (active() && history.runs().some(r => r.status === 'running') ? 1000 : false),
    { immediate: true },
  );

  createRuntimeEvent({ events: RUN_EVENTS, debounceMs: 120 }, () => {
    history.invalidate();
    if (active()) void history.revalidate();
  });

  return (
    <View style={{ gap: props.compact ? 8 : 9 }}>
      <If when={!!history.error() && history.runs().length === 0}>
        <View
          role="alert"
          style={{
            ...settingsCardStyle(14),
            padding: 16,
            gap: 8,
            alignItems: 'flex-start',
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
            <Icon name="error-warning" size={15} color={p().error} />
            <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground }}>
              {t('sessions.scheduledTasks.history.error.title')}
            </Text>
          </View>
          <Button
            disabled={history.loading()}
            style={{
              ...desktopButtonStyle('secondary', 'sm'),
              opacity: history.loading() ? 0.45 : 1,
            }}
            hoverStyle={history.loading() ? undefined : desktopButtonHoverStyle('secondary')}
            activeStyle={history.loading() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
            onPress={() => {
              void history.retry();
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
              {t('sessions.scheduledTasks.history.retry')}
            </Text>
          </Button>
        </View>
      </If>

      <If when={!history.loaded() && history.loading() && history.runs().length === 0}>
        <View
          style={{
            ...settingsCardStyle(14),
            paddingVertical: props.compact ? 24 : 36,
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
          }}
        >
          <DesktopSpinner size={16} color={p().mutedForeground} />
          <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
            {t('sessions.scheduledTasks.history.loading')}
          </Text>
        </View>
      </If>

      <If when={history.loaded() && !history.error() && history.runs().length === 0}>
        <View
          testID="scheduled-history-empty"
          style={{
            ...settingsCardStyle(14),
            paddingVertical: props.compact ? 24 : 40,
            paddingHorizontal: 20,
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
          }}
        >
          <View
            style={{
              width: 36,
              height: 36,
              borderRadius: 18,
              backgroundColor: desktopGlassInsetFill(),
              borderWidth: 0.5,
              borderColor: desktopGlassDividerColor(),
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: 2,
            }}
          >
            <Icon name="history" size={17} color={p().mutedForeground} />
          </View>
          <Text style={{ fontSize: 13.5, fontWeight: '600', color: p().foreground }}>
            {t('sessions.scheduledTasks.history.empty.title')}
          </Text>
        </View>
      </If>

      <Each of={groups()} key={group => group.head.id}>
        {group => (
          <DesktopRunCard
            unread={props.unread}
            run={group().head}
            count={group().runs.length}
            project={projects().get(group().head.projectId)}
            started={runDate().format(group().head.startedAt)}
            now={group().head.status === 'running' ? now() : 0}
            compact={props.compact}
            active={active}
            onOpenSession={props.onOpenSession}
            selected={props.selectedRunId === group().head.id}
            onOpenRun={() => { if (active()) props.onOpenRun(group().runs); }}
          />
        )}
      </Each>

      <If when={!!history.error() && history.runs().length > 0}>
        <View
          role="alert"
          style={{
            ...settingsCardStyle(12),
            paddingHorizontal: 12,
            paddingVertical: 10,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <Text style={{ flex: 1, fontSize: 12, color: p().error }}>
            {t('sessions.scheduledTasks.history.error.more')}
          </Text>
          <Button
            disabled={history.loading()}
            style={{
              ...desktopButtonStyle('secondary', 'sm'),
              opacity: history.loading() ? 0.45 : 1,
            }}
            hoverStyle={history.loading() ? undefined : desktopButtonHoverStyle('secondary')}
            activeStyle={history.loading() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
            onPress={() => {
              void history.retry();
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
              {t('sessions.scheduledTasks.history.retry')}
            </Text>
          </Button>
        </View>
      </If>

      <If when={history.loaded() && !history.complete() && history.runs().length > 0}>
        <View style={{ alignItems: 'center', paddingTop: 4 }}>
          <Button
            disabled={history.loadingMore()}
            style={{
              ...desktopButtonStyle('secondary', 'sm'),
              paddingHorizontal: 16,
              opacity: history.loadingMore() ? 0.5 : 1,
            }}
            hoverStyle={history.loadingMore() ? undefined : desktopButtonHoverStyle('secondary')}
            activeStyle={history.loadingMore() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
            onPress={() => {
              void history.load(true);
            }}
          >
            <If when={history.loadingMore()}>
              <DesktopSpinner size={13} color={p().mutedForeground} />
            </If>
            <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
              {history.loadingMore()
                ? t('sessions.scheduledTasks.history.loadingMore')
                : t('sessions.scheduledTasks.history.loadMore')}
            </Text>
          </Button>
        </View>
      </If>
    </View>
  );
}

function DesktopScheduleDetailInspector(props: {
  unread: UnreadSchedules;
  item: Row;
  catalog: Catalog;
  active: () => boolean;
  historyRefresh: () => number;
  onHistoryBusyChange: (busy: boolean) => void;
  onOpenRun: (runs: ScheduledTaskRun[]) => void;
  onEdit: (item: Row) => void;
  onRun: (item: Row) => Promise<void>;
  onToggle: (item: Row) => Promise<void>;
  onOpenSession: (target: ChatTarget) => void;
}) {
  const p = () => desktopPalette();
  cleanup(() => props.onHistoryBusyChange(false));

  const currentItem = () =>
    props.catalog.latest(props.item) ??
    (!props.catalog.loaded() || props.catalog.partial().includes(text(props.item.projectId))
      ? props.item
      : undefined);

  const task = () => record(currentItem()?.task);
  const taskState = () => record(task().state);
  const exec = () => record(task().execution);
  const script = () => exec().kind === 'script';
  const project = computed(() => app.projects().find(proj => proj.id === text(props.item.projectId)));

  const enabled = () => task().enabled !== false;
  const lastStatus = () => text(taskState().lastStatus);
  const isRunning = () => enabled() && lastStatus() === 'running';
  const isBusy = () => {
    const item = currentItem();
    return item ? props.catalog.busy(item) : false;
  };
  const statusTone = () => resolveTaskStatusTone(enabled(), lastStatus(), isBusy());
  const modelLabel = () =>
    [text(exec().providerID), text(exec().modelID)].filter(Boolean).join(' / ') || '—';

  return (
    <Scroll
      style={{ flex: 1, minHeight: 0 }}
      contentStyle={{ paddingHorizontal: 18, paddingTop: 16, paddingBottom: 24, gap: 14 }}
      keyboardShouldPersistTaps="handled"
    >
        <If
          when={!!currentItem()}
          else={
            <View style={{ ...settingsCardStyle(14), padding: 20, alignItems: 'center' }}>
              <Text style={{ fontSize: 13, color: p().mutedForeground }}>
                {t('sessions.scheduledTasks.dialog.empty.noTasks')}
              </Text>
            </View>
          }
        >
          <ScheduleAssistantRequest item={currentItem() ?? props.item} active={props.active()} disabled={isBusy() || !props.catalog.latest(props.item)} onOpen={props.onOpenSession} />
          {/* 1. Status & Primary Actions Hero Card */}
          <View style={{ ...settingsCardStyle(14), padding: 14, gap: 12 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <StatusRing tone={statusTone} size={36} iconSize={17} />
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text
                  style={{
                    fontSize: 14,
                    fontWeight: '600',
                    color: p().foreground,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                >
                  {t(
                    enabled()
                      ? 'sessions.scheduledTasks.dialog.taskToggle.enabled'
                      : 'sessions.scheduledTasks.dialog.taskToggle.paused',
                  )}{' '}
                  · {scheduledStatusLabel(lastStatus())}
                </Text>
                <Text
                  style={{
                    fontSize: 12,
                    color: p().mutedForeground,
                    numberOfLines: 2,
                  }}
                >
                  {scheduleSummary(task(), true)}
                </Text>
              </View>
            </View>

            <View
              accessible={false}
              style={{ height: 0.5, backgroundColor: desktopGlassDividerColor() }}
            />

            <If when={script()}><View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              <Button
                disabled={!currentItem() || isBusy() || !enabled() || isRunning()}
                style={{
                  ...desktopButtonStyle('solid', 'md'),
                  opacity: !currentItem() || isBusy() || !enabled() || isRunning() ? 0.42 : 1,
                }}
                hoverStyle={
                  !currentItem() || isBusy() || !enabled() || isRunning()
                    ? undefined
                    : desktopButtonHoverStyle('solid')
                }
                activeStyle={
                  !currentItem() || isBusy() || !enabled() || isRunning()
                    ? undefined
                    : DESKTOP_BUTTON_ACTIVE_STYLE
                }
                onPress={() => {
                  const latest = currentItem();
                  if (latest) void props.onRun(latest);
                }}
              >
                <If
                  when={isRunning() || isBusy()}
                  else={<Icon name="play" size={13} color={p().foreground} />}
                >
                  <DesktopSpinner size={13} color={p().foreground} />
                </If>
                <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                  {t('sessions.scheduledTasks.dialog.actions.runNow')}
                </Text>
              </Button>

              <Button
                disabled={!currentItem() || isBusy()}
                style={{
                  ...desktopButtonStyle('secondary', 'md'),
                  opacity: !currentItem() || isBusy() ? 0.42 : 1,
                }}
                hoverStyle={!currentItem() || isBusy() ? undefined : desktopButtonHoverStyle('secondary')}
                activeStyle={!currentItem() || isBusy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => {
                  const latest = currentItem();
                  if (latest) void props.onToggle(latest);
                }}
              >
                <Icon name={enabled() ? 'pause' : 'play'} size={13} color={p().foreground} />
                <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                  {t(
                    enabled()
                      ? 'sessions.scheduledTasks.dialog.actions.pause'
                      : 'sessions.scheduledTasks.dialog.actions.resume',
                  )}
                </Text>
              </Button>

              <Button
                testID="scheduled-task-edit"
                disabled={!currentItem() || isBusy()}
                style={{
                  ...desktopButtonStyle('secondary', 'md'),
                  opacity: !currentItem() || isBusy() ? 0.42 : 1,
                }}
                hoverStyle={!currentItem() || isBusy() ? undefined : desktopButtonHoverStyle('secondary')}
                activeStyle={!currentItem() || isBusy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => {
                  const latest = currentItem();
                  if (latest) props.onEdit(latest);
                }}
              >
                <Icon name="edit" size={13} color={p().foreground} />
                <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                  {t('sessions.scheduledTasks.dialog.actions.edit')}
                </Text>
              </Button>
            </View></If>
          </View>

          {/* 2. Core Properties Group */}
          <SettingsGroup label={t('sessions.scheduledTasks.editor.panel.details')}>
            <SettingsRow
              label={t('sessions.scheduledTasks.dialog.project.label')}
              description={project()?.path}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0 }}>
                <NativeProjectIcon
                  project={project()}
                  active={props.active()}
                  size={14}
                  fallback={
                    <Icon
                      name={configuredProjectIcon(project()?.icon) ?? 'folder'}
                      size={14}
                      color={p().mutedForeground}
                    />
                  }
                />
                <SettingsValue>{project()?.name || text(props.item.projectId) || t('sessions.scheduledTasks.script.scope.global')}</SettingsValue>
              </View>
            </SettingsRow>

            <SettingsRow label={t('sessions.scheduledTasks.dialog.nextRun.label')} separated>
              <SettingsValue numeric>
                {enabled() ? formatDateTime(taskState().nextRunAt) : '—'}
              </SettingsValue>
            </SettingsRow>

            <SettingsRow
              label={t('sessions.scheduledTasks.dialog.lastRun.label')}
              separated
            >
              <SettingsValue numeric>
                {typeof taskState().lastRunAt === 'number'
                  ? formatDateTime(taskState().lastRunAt)
                  : t('sessions.scheduledTasks.dialog.lastRun.never')}
              </SettingsValue>
            </SettingsRow>

            <If when={!script()}><SettingsRow label={t('sessions.scheduledTasks.editor.model.label')} separated>
              <SettingsValue>{modelLabel()}</SettingsValue>
            </SettingsRow>

            <If when={!!exec().agent}>
              <SettingsRow label={t('sessions.scheduledTasks.editor.agent.label')} separated>
                <SettingsValue>{text(exec().agent)}</SettingsValue>
              </SettingsRow>
            </If>

            <If when={!!exec().variant}>
              <SettingsRow label={t('sessions.scheduledTasks.editor.thinkingLevel.label')} separated>
                <SettingsValue>{text(exec().variant)}</SettingsValue>
              </SettingsRow>
            </If></If>
          </SettingsGroup>

          {/* 3. Prompt Card */}
          <If when={script()} else={<SettingsGroup label={t('sessions.scheduledTasks.editor.prompt.label')} description={t('sessions.scheduledTasks.script.legacy.readOnly')}>
            <SettingsRow layout="stacked">
              <TextView
                markdown={text(exec().prompt)}
                selectable
                styles={{ ...nativeCodeTextViewStyles(), root: { color: token('foreground') } }}
                class="text-sm"
              />
            </SettingsRow>
          </SettingsGroup>}><SettingsGroup label={t('sessions.scheduledTasks.script.editor.code.label')}><ScheduleDependencyWarning dependencies={task().missingDependencies} /><ScheduleCode source={text(exec().source)} label={t('sessions.scheduledTasks.script.editor.code.label')} minRows={24} maxRows={48} /></SettingsGroup></If>

          {/* 4. Per-Task Run History Section */}
          <View style={{ gap: 8 }}>
            <Text
              role="header"
              style={{
                ...settingsType('section', t('sessions.scheduledTasks.workspace.views.history')),
                color: settingsPalette().groupLabel,
                paddingHorizontal: 4,
              }}
            >
              {t('sessions.scheduledTasks.workspace.views.history')}
            </Text>
            <DesktopHistoryListSection
              unread={props.unread}
              identity={taskIdentity(props.item)}
              compact
              active={props.active}
              refreshSignal={props.historyRefresh}
              onLoadingChange={props.onHistoryBusyChange}
              onOpenRun={props.onOpenRun}
              onOpenSession={props.onOpenSession}
            />
          </View>
        </If>
      </Scroll>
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
  const { desktopOpenMainTab, desktopOpenSession, desktopState } = useDesktopWindowActions();
  function openTarget(target: ChatTarget) {
    if (target.kind !== 'assistant') return desktopOpenSession(target);
    desktopState.creatingScheduleTask.set(false);
    desktopState.editingScheduleTask.set(null);
    desktopState.creatingBot.set(false);
    desktopState.editingBot.set(null);
    desktopState.selectedAssistantId.set(target.id);
    desktopOpenMainTab('assistant');
  }
  const p = () => desktopPalette();
  const catalog = createScheduledCatalog();
  const unread = signal<Readonly<Record<string, string>>>({});
  const unreadTasks = computed(() => new Set(Object.values(unread())));
  effect(() => {
    app.runtimeScope();
    const id = app.connection()?.id;
    if (!id) { unread.set({}); return; }
    const key = JSON.stringify([epoch(), id]);
    const attention = resolveActiveProjectsAttention();
    const sync = () => unread.set(attention.snapshot(key).scheduledBySession ?? {});
    sync();
    cleanup(attention.observe(key, sync));
  });
  const active = () => catalog.current() && lifecycle() === 'active';

  const [state, setState] = createStore({
    tab: 'tasks' as MainTab,
    filter: 'all' as TaskFilter,
    search: '',
    historyTask: null as Row | null,
    historyLoading: false,
  });

  const hoveredTasks = createKeySet<string>();
  const now = signal(Date.now());
  const tasksRefreshSpin = signal(0);
  const historyRefreshToken = signal(0);
  const historyRefreshSpin = signal(0);
  const detailRefreshSpin = signal(0);
  const detailHistoryRefresh = signal(0);
  const detailHistoryBusy = signal(false);
  const inspectedRuns = signal<ScheduledTaskRun[] | null>(null);

  const projectsById = computed(() => new Map(app.projects().map(proj => [proj.id, proj])));

  effect(() => {
    const isVisible = active();
    untracked(() => {
      if (isVisible) void catalog.revalidate();
      else catalog.suspend();
    });
  });

  createRuntimeEvent({ events: RUN_EVENTS, debounceMs: 120 }, () => {
    catalog.invalidate();
    if (active()) void catalog.revalidate();
  });

  createInterval(() => now.set(Date.now()), () => (active() ? 30_000 : false));

  // Auto-dismiss detail inspector if the selected task was confirmed deleted externally.
  effect(() => {
    const selected = desktopState.selectedScheduleTask();
    if (!selected || desktopState.editingScheduleTask() || desktopState.creatingScheduleTask()) return;
    if (
      active() &&
      catalog.loaded() &&
      !catalog.loading() &&
      !catalog.error() &&
      !catalog.partial().includes(text(selected.projectId)) &&
      !catalog.latest(selected)
    ) {
      untracked(() => {
        desktopConfigurePanelLayout(200);
        desktopState.selectedScheduleTask.set(null);
      });
    }
  });

  const sortedTasks = computed(() => sortScheduledTasks(app.tasks()));
  const enabledCount = computed(
    () => app.tasks().filter(item => record(item.task).enabled !== false).length,
  );
  const totalCount = () => app.tasks().length;

  const filteredTasks = computed(() => {
    const q = state.search().trim().toLowerCase();
    const f = state.filter();
    const projects = projectsById();
    return sortedTasks().filter(item => {
      const task = record(item.task);
      const enabled = task.enabled !== false;
      if (f === 'active' && !enabled) return false;
      if (f === 'paused' && enabled) return false;
      if (!q) return true;
      const execution = record(task.execution), execPrompt = text(execution.source) || text(execution.prompt);
      const projName = projects.get(text(item.projectId))?.name ?? '';
      return (
        text(task.name).toLowerCase().includes(q) ||
        execPrompt.toLowerCase().includes(q) ||
        text(task.prompt).toLowerCase().includes(q) ||
        projName.toLowerCase().includes(q) ||
        scheduleSummary(task).toLowerCase().includes(q)
      );
    });
  });

  const showInspector = () =>
    inspectedRuns() !== null ||
    desktopState.creatingScheduleTask() ||
    desktopState.editingScheduleTask() !== null ||
    desktopState.selectedScheduleTask() !== null;

  const isEditorOpen = () =>
    desktopState.creatingScheduleTask() || desktopState.editingScheduleTask() !== null;

  function inspectRuns(runs: ScheduledTaskRun[] | null) {
    desktopConfigurePanelLayout(200);
    inspectedRuns.set(runs);
  }

  function openCreateInspector() {
    if (!active()) return;
    desktopConfigurePanelLayout(200);
    inspectedRuns.set(null);
    desktopState.editingScheduleTask.set(null);
    desktopState.selectedScheduleTask.set(null);
    desktopState.creatingScheduleTask.set(true);
  }

  function openDetailInspector(identity: TaskIdentity, snapshot: Row) {
    desktopConfigurePanelLayout(200);
    inspectedRuns.set(null);
    desktopState.creatingScheduleTask.set(false);
    desktopState.editingScheduleTask.set(null);
    desktopState.selectedScheduleTask.set(findScheduledTask(identity) ?? snapshot);
  }

  function openEditInspector(item: Row) {
    const latest = catalog.latest(item) ?? item;
    if (!isScriptTask(latest)) return;
    desktopConfigurePanelLayout(200);
    inspectedRuns.set(null);
    desktopState.creatingScheduleTask.set(false);
    desktopState.selectedScheduleTask.set(latest);
    desktopState.editingScheduleTask.set(latest);
  }

  function backToDetail() {
    desktopConfigurePanelLayout(200);
    const selected = desktopState.selectedScheduleTask();
    desktopState.creatingScheduleTask.set(false);
    desktopState.editingScheduleTask.set(null);
    if (selected) {
      desktopState.selectedScheduleTask.set(catalog.latest(selected) ?? selected);
    }
  }

  function closeInspector() {
    desktopConfigurePanelLayout(200);
    desktopState.creatingScheduleTask.set(false);
    desktopState.editingScheduleTask.set(null);
    desktopState.selectedScheduleTask.set(null);
  }

  function openHistoryForTask(item: Row) {
    setState({ tab: 'history', historyTask: catalog.latest(item) ?? item });
  }

  async function handleRunTask(item: Row) {
    const latest = catalog.latest(item) ?? item;
    if (!catalog.current() || catalog.busy(latest)) return;
    const op = catalog.capture();
    const target = await catalog.mutate(latest, 'run');
    if (target && op.current()) {
      desktopOpenSession(target);
    }
  }

  async function handleToggleTask(item: Row) {
    const latest = catalog.latest(item) ?? item;
    if (!catalog.current() || catalog.busy(latest)) return;
    await catalog.mutate(latest, 'toggle');
  }

  async function handleDeleteTask(item: Row) {
    const latest = catalog.latest(item) ?? item;
    if (!catalog.current() || catalog.busy(latest)) return;
    const op = catalog.capture();
    const res = await showNativeConfirm({
      title: t('sessions.scheduledTasks.dialog.actions.delete'),
      description: t('sessions.scheduledTasks.dialog.confirm.deleteTask', {
        taskName: text(record(latest.task).name),
      }),
      actions: [
        { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' },
        { id: 'delete', label: t('sessions.scheduledTasks.dialog.actions.delete'), role: 'destructive' },
      ],
    });
    if (res.action !== 'delete' || !op.current()) return;
    const deletingKey = taskKey(latest);
    await catalog.mutate(latest, 'delete');
    const selected = desktopState.selectedScheduleTask();
    const editing = desktopState.editingScheduleTask();
    if (
      (selected && taskKey(selected) === deletingKey) ||
      (editing && taskKey(editing) === deletingKey)
    ) {
      closeInspector();
    }
    const historyFilter = state.historyTask();
    if (historyFilter && taskKey(historyFilter) === deletingKey) {
      setState('historyTask', null);
    }
  }

  const openMenuTaskKey = signal<string | null>(null);

  function buildTaskMenuItems(item: Row, options: { includeHistory?: boolean } = {}): NativeActionMenuItem[] {
    const latest = catalog.latest(item) ?? item;
    const task = record(latest.task);
    if (!isScriptTask(latest)) return options.includeHistory ? [{ id: 'history', label: t('sessions.scheduledTasks.workspace.views.history'), icon: 'history' }] : [];
    const enabled = task.enabled !== false;
    const isRunning = enabled && text(record(task.state).lastStatus) === 'running';
    const busy = catalog.busy(latest);
    return [
      {
        id: 'run',
        label: t('sessions.scheduledTasks.dialog.actions.runNow'),
        icon: 'play',
        disabled: !enabled || isRunning || busy,
      },
      ...(options.includeHistory
        ? [{ id: 'history', label: t('sessions.scheduledTasks.workspace.views.history'), icon: 'history' as const }]
        : []),
      {
        id: 'toggle',
        label: t(
          enabled
            ? 'sessions.scheduledTasks.dialog.actions.pause'
            : 'sessions.scheduledTasks.dialog.actions.resume',
        ),
        icon: enabled ? 'pause' : 'play',
        disabled: busy,
      },
      {
        id: 'edit',
        label: t('sessions.scheduledTasks.dialog.actions.edit'),
        icon: 'edit',
        disabled: busy,
      },
      {
        id: 'delete',
        label: t('sessions.scheduledTasks.dialog.actions.delete'),
        icon: 'delete-bin',
        role: 'destructive',
        disabled: busy,
      },
    ];
  }

  async function runTaskMenuAction(item: Row, action: string) {
    const latest = catalog.latest(item) ?? item;
    if (!catalog.current() || catalog.busy(latest)) return;
    if (action === 'run') await handleRunTask(latest);
    else if (action === 'history') openHistoryForTask(latest);
    else if (action === 'toggle') await handleToggleTask(latest);
    else if (action === 'edit') openEditInspector(latest);
    else if (action === 'delete') await handleDeleteTask(latest);
  }

  function showTaskMenu(item: Row, options: { includeHistory?: boolean } = {}) {
    const latest = catalog.latest(item) ?? item;
    if (!catalog.current() || catalog.busy(latest) || !isScriptTask(latest)) return;
    const task = record(latest.task);
    const enabled = task.enabled !== false;
    const isRunning = enabled && text(record(task.state).lastStatus) === 'running';
    const busy = catalog.busy(latest);

    if (isDesktopAvailable) {
      const items: MenuItem[] = [
        {
          label: t('sessions.scheduledTasks.dialog.actions.runNow'),
          disabled: !enabled || isRunning || busy,
          onSelect: () => {
            void handleRunTask(latest);
          },
        },
        ...(options.includeHistory
          ? [
              {
                label: t('sessions.scheduledTasks.workspace.views.history'),
                onSelect: () => openHistoryForTask(latest),
              },
            ]
          : []),
        {
          label: t(
            enabled
              ? 'sessions.scheduledTasks.dialog.actions.pause'
              : 'sessions.scheduledTasks.dialog.actions.resume',
          ),
          disabled: busy,
          onSelect: () => {
            void handleToggleTask(latest);
          },
        },
        {
          label: t('sessions.scheduledTasks.dialog.actions.edit'),
          disabled: busy,
          onSelect: () => openEditInspector(latest),
        },
        { type: 'separator' },
        {
          label: t('sessions.scheduledTasks.dialog.actions.delete'),
          disabled: busy,
          onSelect: () => {
            void handleDeleteTask(latest);
          },
        },
      ];
      void Menu.popup(items);
      return;
    }

    void (async () => {
      const op = catalog.capture();
      const ans = await showNativeActionSheet({
        title: text(task.name),
        items: buildTaskMenuItems(latest, options),
      });
      if (!op.current() || !ans.action) return;
      await runTaskMenuAction(latest, ans.action);
    })();
  }

  const collapsedLeftPad = () => (isWindowsDesktop() || desktopState.sidebarOpen() ? 0 : desktopLeftControlsClearance());
  // Keep the centered content column intact below the Win32 caption and sidebar controls.
  const titleBarClearance = () => {
    if (!isWindowsDesktop()) return 0;
    const captionHeight = Math.ceil(windowsCaption().height / desktopState.zoomFactor());
    return Math.max(captionHeight, desktopState.sidebarOpen() ? 0 : DESKTOP_GEOMETRY.headerHeight);
  };

  const editorMountKey = () => {
    const editing = desktopState.editingScheduleTask();
    return editing ? `edit:${taskKey(editing)}` : 'create';
  };

  const activeSelectedItem = () => {
    const raw = desktopState.selectedScheduleTask();
    if (!raw) return undefined;
    return (
      catalog.latest(raw) ??
      (!catalog.loaded() || catalog.partial().includes(text(raw.projectId)) ? raw : undefined)
    );
  };
  const activeSelectedTask = () => record(activeSelectedItem()?.task);
  const activeSelectedBusy = () => {
    const cur = activeSelectedItem();
    return cur ? catalog.busy(cur) : false;
  };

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
      {/* Left Main View */}
      <View
        style={{
          flex: 1,
          minWidth: 360,
          minHeight: 0,
          flexDirection: 'column',
          alignItems: 'center',
        }}
      >
        {/* Native Page Header */}
        <View
          desktop={{ windowDrag: true }}
          style={{
            width: '100%',
            maxWidth: 920,
            paddingLeft: Math.max(24, collapsedLeftPad()),
            paddingRight: 24,
            paddingTop: Math.max(18, titleBarClearance() + 4),
            paddingBottom: 12,
            flexDirection: 'row',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 14,
            flexShrink: 0,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 0, flexShrink: 1 }}>
            <Text
              style={{
                fontSize: 22,
                fontWeight: '600',
                color: p().foreground,
                letterSpacing: -0.3,
                numberOfLines: 1,
              }}
            >
              {t('sessions.scheduledTasks.dialog.title')}
            </Text>
            <If when={state.tab() === 'tasks' && totalCount() > 0}>
              <View
                style={{
                  height: 22,
                  paddingHorizontal: 8,
                  borderRadius: 999,
                  backgroundColor: desktopGlassInsetFill(),
                  borderWidth: 0.5,
                  borderColor: desktopGlassDividerColor(),
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <Text
                  style={{
                    fontSize: 11.5,
                    fontWeight: '500',
                    color: p().mutedForeground,
                    fontVariant: ['tabular-nums'],
                  }}
                >
                  {enabledCount()} / {totalCount()}
                </Text>
              </View>
            </If>
          </View>

          <View
            desktop={{ windowDrag: false }}
            style={{ marginLeft: 'auto', flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 0 }}
          >
            {/* Compact Liquid Glass Segmented Control (Tasks / History) */}
            <View
              role="tablist"
              accessibilityLabel={t('sessions.scheduledTasks.workspace.views.aria')}
              style={desktopGlassSegmentTrackStyle(999)}
            >
              {(
                [
                  ['tasks', 'calendar-schedule', t('sessions.scheduledTasks.workspace.views.tasks')],
                  ['history', 'history', t('sessions.scheduledTasks.workspace.views.history')],
                ] as const
              ).map(([tabId, iconName, label]) => {
                const isSelected = () => state.tab() === tabId;
                return (
                  <Button
                    testID={`desktop-schedules-tab-${tabId}`}
                    role="tab"
                    selected={isSelected()}
                    style={{
                      height: 26,
                      paddingHorizontal: 12,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 5,
                      ...(isSelected()
                        ? desktopGlassSegmentThumbStyle(999)
                        : {
                            borderRadius: 999,
                            borderWidth: 0.5,
                            borderColor: 'transparent',
                            backgroundColor: 'transparent',
                          }),
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={isSelected() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                    activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                    onPress={() => {
                      if (tabId !== state.tab() && inspectedRuns()) inspectRuns(null);
                      setState('tab', tabId);
                      if (tabId === 'history') {
                        historyRefreshToken.set(historyRefreshToken() + 1);
                      }
                    }}
                  >
                    <Icon
                      name={iconName}
                      size={13}
                      color={isSelected() ? p().foreground : p().mutedForeground}
                    />
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: isSelected() ? '500' : '400',
                        color: isSelected() ? p().foreground : p().mutedForeground,
                      }}
                    >
                      {label}
                    </Text>
                  </Button>
                );
              })}
            </View>

            <If when={state.tab() === 'history'}>
              <Button
                accessibilityLabel={t('usageInsights.actions.refresh')}
                disabled={state.historyLoading()}
                style={desktopIconButtonStyle('ghost', 'md')}
                hoverStyle={desktopIconButtonHoverStyle('ghost')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => {
                  historyRefreshSpin.set(historyRefreshSpin() + 1);
                  historyRefreshToken.set(historyRefreshToken() + 1);
                }}
              >
                <DesktopSpringRefreshIcon size={14} color={p().mutedForeground} spinning={state.historyLoading} spinTrigger={historyRefreshSpin} />
              </Button>
            </If>
            {/* Primary Neutral Solid Create Button */}
            <Button
              testID="desktop-schedules-create"
              accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.create')}
              disabled={!active()}
              style={{
                ...desktopButtonStyle('solid', 'md'),
                opacity: active() ? 1 : 0.4,
              }}
              hoverStyle={active() ? desktopButtonHoverStyle('solid') : undefined}
              activeStyle={active() ? DESKTOP_BUTTON_ACTIVE_STYLE : undefined}
              onPress={openCreateInspector}
            >
              <Icon name="add" size={14} color={p().foreground} />
              <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                {t('sessions.scheduledTasks.dialog.actions.create')}
              </Text>
            </Button>
          </View>
        </View>

        {/* Secondary Toolbar */}
        <View
          desktop={{ windowDrag: false }}
          style={{
            width: '100%',
            maxWidth: 920,
            paddingHorizontal: 24,
            paddingBottom: state.tab() === 'tasks' || state.historyTask() ? 12 : 0,
            flexShrink: 0,
          }}
        >
          <If when={state.tab() === 'tasks'}>
            <View
              style={{
                flexDirection: 'row',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
              }}
            >
              {/* Compact Liquid Glass Filter Segment */}
              <View style={desktopGlassSegmentTrackStyle(10)}>
                {(
                  [
                    ['all', t('sessions.scheduledTasks.workspace.filters.all')],
                    ['active', t('sessions.scheduledTasks.workspace.filters.active')],
                    ['paused', t('sessions.scheduledTasks.workspace.filters.paused')],
                  ] as const
                ).map(([filterId, label]) => {
                  const isSelected = () => state.filter() === filterId;
                  return (
                    <Button
                      selected={isSelected()}
                      style={{
                        height: 24,
                        paddingHorizontal: 11,
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...(isSelected()
                          ? desktopGlassSegmentThumbStyle(8)
                          : {
                              borderRadius: 8,
                              borderWidth: 0.5,
                              borderColor: 'transparent',
                              backgroundColor: 'transparent',
                            }),
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={isSelected() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                      activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                      onPress={() => setState('filter', filterId)}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: isSelected() ? '500' : '400',
                          color: isSelected() ? p().foreground : p().mutedForeground,
                        }}
                      >
                        {label}
                      </Text>
                    </Button>
                  );
                })}
              </View>

              {/* Settings-matched recessed glass search + refresh */}
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1 }}>
                <View
                  style={{
                    width: 236,
                    minWidth: 168,
                    height: 30,
                    borderRadius: 9,
                    backgroundColor: desktopGlassInsetFill(),
                    borderWidth: 0.5,
                    borderColor: desktopGlassDividerColor(),
                    paddingHorizontal: 9,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <Icon name="search" size={13} color={p().mutedForeground} />
                  <Input
                    value={state.search()}
                    onChange={e => setState('search', e.value)}
                    placeholder={t('sessions.scheduledTasks.workspace.search.placeholder')}
                    style={{ flex: 1, fontSize: 12, color: p().foreground }}
                  />
                  <If when={state.search().length > 0}>
                    <Button
                      accessibilityLabel={t('settings.view.search.clear')}
                      style={{
                        width: 18,
                        height: 18,
                        borderRadius: 4,
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      onPress={() => setState('search', '')}
                    >
                      <Icon name="close" size={12} color={p().mutedForeground} />
                    </Button>
                  </If>
                </View>

                <Button
                  accessibilityLabel={t('usageInsights.actions.refresh')}
                  disabled={catalog.loading()}
                  style={{
                    ...desktopIconButtonStyle('secondary', 'md'),
                    height: 30,
                    width: 30,
                    opacity: catalog.loading() ? 0.5 : 1,
                  }}
                  hoverStyle={catalog.loading() ? undefined : desktopIconButtonHoverStyle('secondary')}
                  activeStyle={catalog.loading() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                  onPress={() => {
                    tasksRefreshSpin.set(tasksRefreshSpin() + 1);
                    void catalog.load();
                  }}
                >
                  <DesktopSpringRefreshIcon
                    size={14}
                    color={p().mutedForeground}
                    spinning={catalog.loading}
                    spinTrigger={tasksRefreshSpin}
                  />
                </Button>
              </View>
            </View>
          </If>

          <If when={state.tab() === 'history' && state.historyTask() !== null}>
                  <View
                    style={{
                      alignSelf: 'flex-start',
                      height: 26,
                      paddingLeft: 10,
                      paddingRight: 5,
                      borderRadius: 999,
                      backgroundColor: desktopGlassActiveFill(),
                      borderWidth: 0.5,
                      borderColor: desktopGlassDividerColor(),
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 6,
                      maxWidth: 320,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: '500',
                        color: p().foreground,
                        flexShrink: 1,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {text(record(state.historyTask()?.task).name)}
                    </Text>
                    <Button
                      accessibilityLabel={t('sessions.scheduledTasks.history.filter.clearAria')}
                      style={{
                        width: 18,
                        height: 18,
                        borderRadius: 9,
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      onPress={() => setState('historyTask', null)}
                    >
                      <Icon name="close" size={11} color={p().mutedForeground} />
                    </Button>
                  </View>
          </If>
        </View>

        {/* Main Scroll Content */}
        <Scroll style={{ flex: 1, width: '100%', minHeight: 0 }}>
          <View style={{ alignItems: 'center', paddingHorizontal: 24, paddingBottom: 28 }}>
            <View style={{ width: '100%', maxWidth: 872, gap: 10 }}>
              {/* Partial load warning banner (never silently hide partial project failures) */}
              <If when={catalog.partial().length > 0}>
                <View
                  role="alert"
                  style={{
                    ...settingsCardStyle(12),
                    paddingHorizontal: 13,
                    paddingVertical: 10,
                    borderColor: desktopColorWithAlpha(p().warning, p().dark ? 0.34 : 0.28),
                    backgroundColor: desktopColorWithAlpha(p().warning, p().dark ? 0.12 : 0.08),
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                  }}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
                    <Icon name="error-warning" size={15} color={p().warning} />
                    <Text style={{ flex: 1, fontSize: 12, lineHeight: 17, color: p().foreground }}>
                      {t('sessions.scheduledTasks.workspace.partialLoadWarning')}
                    </Text>
                  </View>
                  <Button
                    disabled={catalog.loading()}
                    style={{
                      ...desktopButtonStyle('secondary', 'sm'),
                      opacity: catalog.loading() ? 0.45 : 1,
                    }}
                    hoverStyle={catalog.loading() ? undefined : desktopButtonHoverStyle('secondary')}
                    activeStyle={catalog.loading() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                    onPress={() => {
                      void catalog.load();
                    }}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                      {t('sessions.scheduledTasks.history.retry')}
                    </Text>
                  </Button>
                </View>
              </If>

              {/* Tasks Tab */}
              <If when={state.tab() === 'tasks'}>
                <If when={!catalog.loaded() && catalog.loading() && totalCount() === 0}>
                  <View
                    style={{
                      ...settingsCardStyle(14),
                      paddingVertical: 40,
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 8,
                    }}
                  >
                    <DesktopSpinner size={17} color={p().mutedForeground} />
                    <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
                      {t('sessions.scheduledTasks.dialog.loading')}
                    </Text>
                  </View>
                </If>

                <If
                  when={filteredTasks().length > 0}
                  else={
                    <If when={catalog.loaded() && !catalog.error()}>
                      <View
                        style={{
                          ...settingsCardStyle(16),
                          paddingVertical: 44,
                          paddingHorizontal: 24,
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: 8,
                        }}
                      >
                        <View
                          style={{
                            width: 40,
                            height: 40,
                            borderRadius: 20,
                            backgroundColor: desktopGlassInsetFill(),
                            borderWidth: 0.5,
                            borderColor: desktopGlassDividerColor(),
                            alignItems: 'center',
                            justifyContent: 'center',
                            marginBottom: 2,
                          }}
                        >
                          <Icon name="calendar-schedule" size={18} color={p().mutedForeground} />
                        </View>
                        <Text style={{ fontSize: 14, fontWeight: '600', color: p().foreground }}>
                          {totalCount() > 0
                              ? t('sessions.scheduledTasks.workspace.search.noResults')
                              : t('sessions.scheduledTasks.dialog.empty.noTasks')}
                        </Text>
                        <If when={totalCount() === 0}>
                          <View style={{ marginTop: 6 }}>
                            <Button
                              style={desktopButtonStyle('solid', 'md')}
                              hoverStyle={desktopButtonHoverStyle('solid')}
                              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                              onPress={openCreateInspector}
                            >
                              <Icon name="add" size={14} color={p().foreground} />
                              <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                                {t('sessions.scheduledTasks.dialog.actions.create')}
                              </Text>
                            </Button>
                          </View>
                        </If>
                      </View>
                    </If>
                  }
                >
                  <View style={{ gap: 8 }}>
                    <Each of={['project', 'global'] as const}>{scope => <><If when={scope() === 'global' && filteredTasks().some(item => item.projectId === '')}><Text role="header" class="px-1 pt-2 text-sm text-muted-foreground">{t('sessions.scheduledTasks.script.scope.global')}</Text></If><Each of={filteredTasks().filter(item => (item.projectId === '') === (scope() === 'global'))} key={taskKey}>
                      {itemAccessor => {
                        const item = () => itemAccessor();
                        const task = () => record(item().task);
                        const taskState = () => record(task().state);
                        const projectId = () => text(item().projectId);
                        const project = () => projectsById().get(projectId());
                        const taskId = () => text(task().id);
                        const rowKey = () => taskKey(item());
                        const hovered = () => hoveredTasks.has(rowKey());
                        const enabled = () => task().enabled !== false;
                        const lastStatus = () => text(taskState().lastStatus);
                        const isRunning = () => enabled() && lastStatus() === 'running';
                        const isBusy = () => catalog.busy(item());
                        const selected = () => {
                          const cur = desktopState.selectedScheduleTask();
                          return cur !== null && taskKey(cur) === rowKey();
                        };
                        const statusTone = () =>
                          resolveTaskStatusTone(enabled(), lastStatus(), isBusy());
                        const nextRunLabel = () =>
                          enabled() && typeof taskState().nextRunAt === 'number'
                            ? formatRelativeTime(taskState().nextRunAt, now())
                            : '';

                        const cardStyle = (): ViewStyle => {
                          const base = settingsCardStyle(14);
                          if (selected()) {
                            return {
                              ...base,
                              backgroundColor: desktopGlassActiveFill(),
                              borderColor: p().dark
                                ? 'rgba(255, 255, 255, 0.18)'
                                : 'rgba(15, 23, 42, 0.14)',
                            };
                          }
                          if (hovered()) {
                            return {
                              ...base,
                              backgroundColor: p().dark
                                ? 'rgba(255, 255, 255, 0.07)'
                                : 'rgba(255, 255, 255, 0.92)',
                              borderColor: p().dark
                                ? 'rgba(255, 255, 255, 0.12)'
                                : 'rgba(15, 23, 42, 0.10)',
                            };
                          }
                          return base;
                        };

                        return (
                          <View
                            testID="scheduled-task-card"
                            onMouseEnter={() => hoveredTasks.add(rowKey())}
                            onMouseLeave={() => hoveredTasks.delete(rowKey())}
                            onContextMenu={() => showTaskMenu(item(), { includeHistory: true })}
                            style={{
                              ...cardStyle(),
                              minHeight: 62,
                              paddingHorizontal: 14,
                              paddingVertical: 10,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 12,
                              opacity: enabled() ? 1 : 0.76,
                              ...DESKTOP_BTN_TRANSITION,
                            }}
                          >
                            <Button
                              accessibilityLabel={`${text(task().name) || taskId()}, ${scheduledStatusLabel(lastStatus())}`}
                              style={{
                                flex: 1,
                                minWidth: 0,
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 12,
                              }}
                              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                              onPress={() => openDetailInspector(taskIdentity(item()), item())}
                            >
                              <StatusRing tone={statusTone} size={34} iconSize={16} />

                              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, minWidth: 0 }}>
                                  <If when={unreadTasks().has(taskKey(item())) || !!unread()[text(task().lastSessionId)]}><ScheduleUnreadDot /></If>
                                  <Text
                                    style={{
                                      fontSize: 13.5,
                                      fontWeight: '600',
                                      color: p().foreground,
                                      flexShrink: 1,
                                      numberOfLines: 1,
                                      textOverflow: 'ellipsis',
                                    }}
                                  >
                                    {text(task().name) || taskId()}
                                  </Text>

                                  <If when={!enabled()}>
                                    <View
                                      style={{
                                        height: 18,
                                        paddingHorizontal: 6,
                                        borderRadius: 999,
                                        backgroundColor: desktopGlassInsetFill(),
                                        borderWidth: 0.5,
                                        borderColor: desktopGlassDividerColor(),
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        flexShrink: 0,
                                      }}
                                    >
                                      <Text style={{ fontSize: 10.5, fontWeight: '500', color: p().mutedForeground }}>
                                        {t('sessions.scheduledTasks.dialog.taskToggle.paused')}
                                      </Text>
                                    </View>
                                  </If>

                                  <If when={enabled() && lastStatus() === 'error'}>
                                    <View
                                      style={{
                                        height: 18,
                                        paddingHorizontal: 6,
                                        borderRadius: 999,
                                        backgroundColor: desktopColorWithAlpha(p().error, p().dark ? 0.16 : 0.1),
                                        borderWidth: 0.5,
                                        borderColor: desktopColorWithAlpha(p().error, p().dark ? 0.34 : 0.24),
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        flexShrink: 0,
                                      }}
                                    >
                                      <Text style={{ fontSize: 10.5, fontWeight: '500', color: p().error }}>
                                        {scheduledStatusLabel('error')}
                                      </Text>
                                    </View>
                                  </If>
                                </View>

                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
                                  <Text
                                    style={{
                                      fontSize: 12,
                                      color: p().mutedForeground,
                                      flexShrink: 1,
                                      numberOfLines: 1,
                                      textOverflow: 'ellipsis',
                                    }}
                                  >
                                    {scheduleSummary(task())}
                                  </Text>

                                  <If when={!!nextRunLabel()}>
                                    <Text style={{ fontSize: 11, color: p().mutedForeground, opacity: 0.55 }}>·</Text>
                                    <Text
                                      style={{
                                        fontSize: 11.5,
                                        color: p().mutedForeground,
                                        fontVariant: ['tabular-nums'],
                                        flexShrink: 0,
                                      }}
                                    >
                                      {nextRunLabel()}
                                    </Text>
                                  </If>

                                  <If when={!!project()?.name}>
                                    <Text style={{ fontSize: 11, color: p().mutedForeground, opacity: 0.55 }}>·</Text>
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 1, minWidth: 0 }}>
                                      <NativeProjectIcon
                                        project={project()}
                                        active={active()}
                                        size={12}
                                        fallback={
                                          <Icon
                                            name={configuredProjectIcon(project()?.icon) ?? 'folder'}
                                            size={12}
                                            color={p().mutedForeground}
                                          />
                                        }
                                      />
                                      <Text
                                        style={{
                                          fontSize: 11.5,
                                          color: p().mutedForeground,
                                          numberOfLines: 1,
                                          textOverflow: 'ellipsis',
                                        }}
                                      >
                                        {project()?.name}
                                      </Text>
                                    </View>
                                  </If>
                                </View>
                              </View>
                            </Button>

                            {/* Right compact quick actions (revealed on hover / selection / busy / open menu) */}
                            <If
                              when={isScriptTask(item()) && (hovered() || selected() || isBusy() || openMenuTaskKey() === rowKey())}
                              else={<Icon name="arrow-right-s" size={15} color={p().mutedForeground} />}
                            >
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 }}>
                                <If when={enabled()}>
                                  <Button
                                    accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.runNow')}
                                    disabled={isBusy() || isRunning()}
                                    style={{
                                      ...desktopIconButtonStyle('ghost', 'sm'),
                                      opacity: isBusy() || isRunning() ? 0.35 : 1,
                                    }}
                                    hoverStyle={isBusy() || isRunning() ? undefined : desktopIconButtonHoverStyle('ghost')}
                                    activeStyle={isBusy() || isRunning() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                                    onPress={() => {
                                      void handleRunTask(item());
                                    }}
                                  >
                                    <Icon name="play" size={13} color={p().foreground} />
                                  </Button>
                                </If>

                                <Button
                                  accessibilityLabel={t(
                                    enabled()
                                      ? 'sessions.scheduledTasks.dialog.actions.pause'
                                      : 'sessions.scheduledTasks.dialog.actions.resume',
                                  )}
                                  disabled={isBusy()}
                                  style={{
                                    ...desktopIconButtonStyle('ghost', 'sm'),
                                    opacity: isBusy() ? 0.35 : 1,
                                  }}
                                  hoverStyle={isBusy() ? undefined : desktopIconButtonHoverStyle('ghost')}
                                  activeStyle={isBusy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                                  onPress={() => {
                                    void handleToggleTask(item());
                                  }}
                                >
                                  <Icon
                                    name={enabled() ? 'pause' : 'play'}
                                    size={13}
                                    color={p().mutedForeground}
                                  />
                                </Button>

                                <Button
                                  accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.edit')}
                                  disabled={isBusy()}
                                  style={{
                                    ...desktopIconButtonStyle('ghost', 'sm'),
                                    opacity: isBusy() ? 0.35 : 1,
                                  }}
                                  hoverStyle={isBusy() ? undefined : desktopIconButtonHoverStyle('ghost')}
                                  activeStyle={isBusy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                                  onPress={() => openEditInspector(item())}
                                >
                                  <Icon name="edit" size={13} color={p().mutedForeground} />
                                </Button>

                                <NativeActionMenuButton
                                  testID={`desktop-scheduled-task-more-${rowKey()}`}
                                  title={text(task().name)}
                                  accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.moreAria', {
                                    taskName: text(task().name),
                                  })}
                                  disabled={isBusy()}
                                  style={{
                                    ...desktopIconButtonStyle('ghost', 'sm'),
                                    opacity: isBusy() ? 0.35 : 1,
                                  }}
                                  hoverStyle={isBusy() ? undefined : desktopIconButtonHoverStyle('ghost')}
                                  activeStyle={isBusy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                                  items={buildTaskMenuItems(item(), { includeHistory: true })}
                                  onOpenChange={open => {
                                    if (open) openMenuTaskKey.set(rowKey());
                                    else if (openMenuTaskKey() === rowKey()) openMenuTaskKey.set(null);
                                  }}
                                  onSelect={action => {
                                    void runTaskMenuAction(item(), action);
                                  }}
                                >
                                  <Icon name="more" size={14} color={p().mutedForeground} />
                                </NativeActionMenuButton>
                              </View>
                            </If>
                          </View>
                        );
                      }}
                    </Each></>}</Each>
                  </View>
                </If>
              </If>

              {/* History Tab */}
              <If when={state.tab() === 'history'}>
                <Each of={[state.historyTask()]} key={item => (item ? taskKey(item) : 'global')}>
                  {filterTaskAccessor => (
                    <DesktopHistoryListSection
                      unread={unread}
                      identity={filterTaskAccessor() ? taskIdentity(filterTaskAccessor()!) : undefined}
                      active={() => active() && state.tab() === 'history'}
                      refreshSignal={historyRefreshToken}
                      onLoadingChange={busy => setState('historyLoading', busy)}
                      onOpenRun={inspectRuns}
                      selectedRunId={inspectedRuns()?.[0]?.id}
                      onOpenSession={target => desktopOpenSession(target)}
                    />
                  )}
                </Each>
              </If>
            </View>
          </View>
        </Scroll>
      </View>

      {/* Right Floating Liquid Glass Inspector Panel */}
      <If when={showInspector()}>
        <View
          testID="desktop-schedules-inspector"
          style={{
            width: DESKTOP_GEOMETRY.scheduleInspectorWidth,
            flexShrink: 0,
            marginTop: Math.max(12, titleBarClearance() + 4),
            marginRight: 12,
            marginBottom: 12,
            marginLeft: 0,
            overflow: 'hidden',
            flexDirection: 'column',
            ...desktopInspectorPanelStyle(20),
          }}
        >
          {/* Detail Mode: Single flat 44px Inspector Header */}
          <If when={!inspectedRuns() && !isEditorOpen() && desktopState.selectedScheduleTask() !== null}>
            <View
              testID="desktop-schedules-inspector-header"
              style={{
                ...desktopHeaderBarStyle(44),
                paddingLeft: 18,
                paddingRight: 10,
                gap: 8,
              }}
            >
              <Text
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: 14,
                  fontWeight: '600',
                  color: p().foreground,
                  numberOfLines: 1,
                  textOverflow: 'ellipsis',
                }}
              >
                {text(activeSelectedTask().name) ||
                  text(activeSelectedTask().id) ||
                  t('sessions.scheduledTasks.dialog.title')}
              </Text>

              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                <Button
                  accessibilityLabel={t('usageInsights.actions.refresh')}
                  disabled={catalog.loading() && detailHistoryBusy()}
                  style={desktopIconButtonStyle('ghost', 'md')}
                  hoverStyle={desktopIconButtonHoverStyle('ghost')}
                  activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                  onPress={() => {
                    detailRefreshSpin.set(detailRefreshSpin() + 1);
                    detailHistoryRefresh.set(detailHistoryRefresh() + 1);
                    void catalog.load();
                  }}
                >
                  <DesktopSpringRefreshIcon
                    size={15}
                    color={p().mutedForeground}
                    spinning={() => catalog.loading() || detailHistoryBusy()}
                    spinTrigger={detailRefreshSpin}
                  />
                </Button>

                <If when={record(activeSelectedTask().execution).kind === 'script'}><NativeActionMenuButton
                  testID="desktop-scheduled-inspector-more"
                  title={text(activeSelectedTask().name)}
                  accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.moreAria', {
                    taskName: text(activeSelectedTask().name),
                  })}
                  disabled={!activeSelectedItem() || activeSelectedBusy()}
                  style={{
                    ...desktopIconButtonStyle('ghost', 'md'),
                    opacity: !activeSelectedItem() || activeSelectedBusy() ? 0.4 : 1,
                  }}
                  hoverStyle={
                    !activeSelectedItem() || activeSelectedBusy()
                      ? undefined
                      : desktopIconButtonHoverStyle('ghost')
                  }
                  activeStyle={
                    !activeSelectedItem() || activeSelectedBusy()
                      ? undefined
                      : DESKTOP_BUTTON_ACTIVE_STYLE
                  }
                  items={
                    activeSelectedItem()
                      ? buildTaskMenuItems(activeSelectedItem()!, { includeHistory: false })
                      : []
                  }
                  onSelect={action => {
                    const latest = activeSelectedItem();
                    if (latest) void runTaskMenuAction(latest, action);
                  }}
                >
                  <Icon name="more" size={15} color={p().mutedForeground} />
                </NativeActionMenuButton></If>

                <View
                  accessible={false}
                  style={{
                    width: 0.5,
                    height: 16,
                    backgroundColor: desktopGlassDividerColor(),
                    marginHorizontal: 2,
                  }}
                />

                <InspectorCloseButton onPress={closeInspector} />
              </View>
            </View>
          </If>

          {/* Inspector Body */}
          <Each of={inspectedRuns() ? [inspectedRuns()!] : []} key={runs => runs[0].id}>
            {runs => <DesktopNavPageProvider suppressBack showTitle headerHeight={44}
              trailingAction={() => <InspectorCloseButton testID="desktop-run-close" onPress={() => inspectRuns(null)} />}>
              <SettingsCompactPaneProvider value={true}>
                <ScheduledRunPage runs={runs()} active={active()} onOpenSession={openTarget} />
              </SettingsCompactPaneProvider>
            </DesktopNavPageProvider>}
          </Each>
          <View style={{ flex: 1, minHeight: 0, flexDirection: 'column', display: inspectedRuns() ? 'none' : 'flex' }}>
            {/* Mode A: Create / Edit inside a single flat 44px NavPage header */}
            <If when={isEditorOpen()}>
              <Each of={[editorMountKey()]} key={k => k}>
                {() => {
                  const editingItem = untracked(() => desktopState.editingScheduleTask());
                  const isEditingExisting = editingItem !== null;
                  return (
                    <DesktopNavPageProvider
                      suppressBack={!isEditingExisting}
                      showTitle
                      headerHeight={44}
                      onPop={backToDetail}
                      backTestID="desktop-schedules-editor-back"
                      trailingAction={() => <InspectorCloseButton onPress={closeInspector} />}
                    >
                      <SettingsCompactPaneProvider value={true}>
                        <TaskEditor
                          active={!inspectedRuns()}
                          item={editingItem ?? undefined}
                          onOpenSession={openTarget}
                          onOpenHistory={identity => {
                            const matched = app
                              .tasks()
                              .find(
                                entry =>
                                  text(entry.projectId) === identity.projectId &&
                                  text(record(entry.task).id) === identity.taskId,
                              );
                            backToDetail();
                            if (matched) openHistoryForTask(matched);
                            else setState({ tab: 'history', historyTask: null });
                          }}
                          onDone={() => {
                            desktopConfigurePanelLayout(200);
                            desktopState.creatingScheduleTask.set(false);
                            desktopState.editingScheduleTask.set(null);
                            if (!isEditingExisting) {
                              desktopState.selectedScheduleTask.set(null);
                            }
                            void catalog.load();
                          }}
                        />
                      </SettingsCompactPaneProvider>
                    </DesktopNavPageProvider>
                  );
                }}
              </Each>
            </If>

            {/* Mode B: Native Desktop Task Detail Inspector */}
            <If when={!isEditorOpen() && desktopState.selectedScheduleTask() !== null}>
              <Each
                of={desktopState.selectedScheduleTask() ? [desktopState.selectedScheduleTask()!] : []}
                key={taskKey}
              >
                {itemAccessor => (
                  <DesktopScheduleDetailInspector
                    unread={unread}
                    item={itemAccessor()}
                    catalog={catalog}
                    active={() => active() && !inspectedRuns()}
                    onOpenRun={inspectRuns}
                    historyRefresh={detailHistoryRefresh}
                    onHistoryBusyChange={busy => detailHistoryBusy.set(busy)}
                    onEdit={openEditInspector}
                    onRun={handleRunTask}
                    onToggle={handleToggleTask}
                    onOpenSession={openTarget}
                  />
                )}
              </Each>
            </If>
          </View>
        </View>
      </If>

      {/* Non-intrusive floating error/success feedback toast */}
      <SettingsFeedback
        state={{
          error: catalog.actionError,
          notice: catalog.notice,
        }}
      />
    </View>
  );
}
