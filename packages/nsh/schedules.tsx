import { cleanup, colorScheme, computed, effect, host, lifecycle, List, locale, platform, reduceMotion, Scroll, signal, Text, token, untracked, View, type JSX, type ScrollEvent } from 'nsh';
import { AlertDialog, Button, TextView } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { NavPage } from './navigation-page';
import { Icon } from './Icon';
import { navigationIconActionClass } from './navigation-actions';
import { createOuterHeaderCollapse, OuterHeader, outerHeaderOverlap } from './outer-header';
import { outerHeaderContentTop } from './outer-header-core';
import { mobileTabHeader } from '../ui/src/mobile/mobileTabHeaderGeometry';
import { language, t } from './i18n';
import { nativeAgentPaletteTokens, nativeCodeTextViewStyles, nativeDensity } from './appearance';
import { record, runtimeEventFrom, text, type ChatTarget, type Project, type Row } from './model';
import { app, epoch } from './state';
import { createPageOperations } from './page-operations';
import { createReadSWR } from './read-swr';
import { createScheduledCatalog, createScheduledHistory, scheduledRunTarget, sortScheduledTasks, taskIdentity, taskKey, type ScheduledTaskRun, type TaskIdentity } from './schedules-state';
import { ScheduledHistoryEmpty } from './features-history';
import { AssistantAvatar } from './assistants-avatar-live';
import { assistantContacts, readAssistantSnapshot, snapshotBots } from './assistants-core';
import { formatCompactRunDuration, resolveRunDurationMs } from '../ui/src/lib/scheduledTaskRunDuration';
import { NativeProjectIcon } from './projects-icon';
import { configuredProjectIcon } from './projects-presentation';
import { SettingsFeedback, SettingsGroup, SettingsRow, SettingsValue, settingsActionCompact, settingsCanvasStyle, settingsCardStyle, settingsPageContent, settingsPalette, settingsSegmentedOption, settingsSegmentedText, settingsSegmentedTrack, settingsType } from './settings-controls';
import yuriDark from '../ui/src/lib/theme/themes/yuri-2-dark.json';
import yuriLight from '../ui/src/lib/theme/themes/yuri-2-light.json';

const quiet = 'min-h-11 min-w-11 px-2 rounded-full items-center justify-center active:bg-accent disabled:opacity-40';
const action = settingsActionCompact;
type Catalog = ReturnType<typeof createScheduledCatalog>;
type Filter = 'all' | 'active' | 'paused';
export type ScheduledHomeProps = {
  onCreate: () => void;
  onEdit: (item: Row) => void;
  onOpenSession: (target: ChatTarget) => void;
  onOpenTask?: (item: Row) => void;
  onOpenAssistant?: (target: ChatTarget) => void;
  active?: boolean;
  topInset?: number;
  bottomInset?: number;
};
export type ScheduledTaskDetailProps = { item: Row; onEdit: (item: Row) => void; onOpenSession: (target: ChatTarget) => void; onDeleted?: () => void; active?: boolean };

function dateTime(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 8.64e15) return '—';
  const date = new Date(value), pad = (number: number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function duration(value: number | null) {
  if (value === null) return '—';
  if (value < 1000) return t('sessions.scheduledTasks.history.duration.lessThanOneSecond');
  const seconds = Math.floor(value / 1000), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
  if (hours) return t('sessions.scheduledTasks.history.duration.hoursMinutes', { hours, minutes: minutes % 60 });
  if (minutes) return t('sessions.scheduledTasks.history.duration.minutesSeconds', { minutes, seconds: seconds % 60 });
  return t('sessions.scheduledTasks.history.duration.seconds', { count: seconds });
}

function relative(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—';
  const delta = value - Date.now(), absolute = Math.abs(delta);
  if (absolute < 60_000) return t(delta >= 0 ? 'sessions.scheduledTasks.dialog.relativeTime.inLessThanOneMinute' : 'sessions.scheduledTasks.dialog.relativeTime.justNow');
  if (absolute < 3600_000) return t(delta >= 0 ? 'sessions.scheduledTasks.dialog.relativeTime.inMinutes' : 'sessions.scheduledTasks.dialog.relativeTime.minutesAgo', { count: Math.round(absolute / 60_000) });
  return t(delta >= 0 ? 'sessions.scheduledTasks.dialog.relativeTime.inDuration' : 'sessions.scheduledTasks.dialog.relativeTime.durationAgo', { duration: duration(absolute) });
}

function scheduleSummary(task: Row, timezone = false) {
  const schedule = record(task.schedule);
  const times = [...new Set((Array.isArray(schedule.times) ? schedule.times : [schedule.time]).filter((value): value is string => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)))].sort().join(', ') || '--:--';
  const zone = timezone && text(schedule.timezone);
  if (schedule.kind === 'daily') return zone ? t('sessions.scheduledTasks.dialog.schedule.dailyWithTimezone', { time: times, timezone: zone }) : t('sessions.scheduledTasks.dialog.schedule.daily', { time: times });
  if (schedule.kind === 'weekly') {
    const weekdays = [t('sessions.scheduledTasks.dialog.schedule.weekdayShort.sun'), t('sessions.scheduledTasks.dialog.schedule.weekdayShort.mon'), t('sessions.scheduledTasks.dialog.schedule.weekdayShort.tue'), t('sessions.scheduledTasks.dialog.schedule.weekdayShort.wed'), t('sessions.scheduledTasks.dialog.schedule.weekdayShort.thu'), t('sessions.scheduledTasks.dialog.schedule.weekdayShort.fri'), t('sessions.scheduledTasks.dialog.schedule.weekdayShort.sat')];
    const days = (Array.isArray(schedule.weekdays) ? schedule.weekdays : []).map(day => typeof day === 'number' ? weekdays[day] || t('sessions.scheduledTasks.dialog.schedule.weekdayShort.unknown') : t('sessions.scheduledTasks.dialog.schedule.weekdayShort.unknown')).join(', ');
    return zone ? t('sessions.scheduledTasks.dialog.schedule.weeklyWithTimezone', { time: times, days, timezone: zone }) : t('sessions.scheduledTasks.dialog.schedule.weekly', { time: times, days });
  }
  if (schedule.kind === 'once') {
    const params = { date: text(schedule.date) || t('sessions.scheduledTasks.dialog.schedule.unknownDate'), time: text(schedule.time) || '--:--' };
    return zone ? t('sessions.scheduledTasks.dialog.schedule.onceWithTimezone', { ...params, timezone: zone }) : t('sessions.scheduledTasks.dialog.schedule.once', params);
  }
  return zone ? t('sessions.scheduledTasks.dialog.schedule.cronWithTimezone', { cron: text(schedule.cron), timezone: zone }) : t('sessions.scheduledTasks.dialog.schedule.cron', { cron: text(schedule.cron) });
}

function statusLabel(status: unknown) {
  return t(status === 'success' ? 'sessions.scheduledTasks.dialog.status.success' : status === 'error' ? 'sessions.scheduledTasks.dialog.status.error' : status === 'running' ? 'sessions.scheduledTasks.dialog.status.running' : 'sessions.scheduledTasks.dialog.status.idle');
}
function StatusIcon(props: { task: Row; active: boolean }) {
  const status = () => record(props.task.state).lastStatus;
  const presentation = () => {
    const value = status();
    return props.task.enabled && (value === 'success' || value === 'error' || value === 'running') ? runStatus[value] : undefined;
  };
  const color = () => {
    const value = presentation();
    return value ? runStatusColor(value) : token('muted-foreground');
  };
  const spinning = () => props.active && presentation() === runStatus.running && !reduceMotion();
  return <View class="size-9 rounded-full bg-secondary border border-border/40 items-center justify-center" accessibilityLabel={statusLabel(status())}>
    <View class={spinning() ? 'animate-spin' : ''}>
      <Icon size={17} name={presentation()?.icon ?? (props.task.enabled ? 'calendar-schedule' : 'pause')} color={color()} />
    </View>
  </View>;
}

function Feedback(props: { catalog: Catalog }) {
  return <If when={props.catalog.partial().length > 0 || !!props.catalog.notice()}>
    <View class="gap-2">
      <If when={props.catalog.partial().length > 0}><Text role="alert" class="text-sm text-muted-foreground">{t('sessions.scheduledTasks.workspace.partialLoadWarning')}</Text><Button class={action} disabled={props.catalog.loading()} onPress={() => { void props.catalog.load(); }}><Text class="text-foreground">{t('sessions.scheduledTasks.history.retry')}</Text></Button></If>
      <If when={!!props.catalog.notice()}><Text class="text-sm text-muted-foreground">{props.catalog.notice()}</Text></If>
    </View>
  </If>;
}

function observeRuns(current: () => boolean, refresh: () => void, invalidate?: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = host.on('runtime.event', value => {
    const event = runtimeEventFrom(value);
    if (event?.key !== 'global' || !['scheduled-task-ran', 'yuri:scheduled-task-ran', 'yuri:scheduled-tasks-changed', 'event-stream-ready', 'yuri:event-stream-ready', 'reconnected'].includes(event.type)) return;
    invalidate?.();
    if (!current() || lifecycle() !== 'active' || timer) return;
    timer = setTimeout(() => { timer = undefined; if (current() && lifecycle() === 'active') refresh(); }, 120);
  });
  cleanup(() => { stop(); if (timer) clearTimeout(timer); });
}

async function confirmRemove(catalog: Catalog, item: Row) {
  if (!catalog.current() || catalog.busy(item)) return;
  const operation = catalog.capture();
  const answer = await showNativeConfirm({
    title: t('sessions.scheduledTasks.dialog.actions.delete'),
    description: t('sessions.scheduledTasks.dialog.confirm.deleteTask', { taskName: text(record(item.task).name) }),
    actions: [{ id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' }, { id: 'delete', label: t('sessions.scheduledTasks.dialog.actions.delete'), role: 'destructive' }],
  });
  if (answer.action === 'delete' && operation.current()) await catalog.mutate(item, 'delete');
}

async function taskMenu(catalog: Catalog, item: Row, onEdit: (item: Row) => void, onHistory: ((item: Row) => void) | undefined, onOpenSession: (target: ChatTarget) => void) {
  if (!catalog.current() || catalog.busy(item)) return;
  const operation = catalog.capture();
  const answer = await AlertDialog.show({ title: text(record(item.task).name), presentation: 'actionSheet', actions: [
    { id: 'run', label: t('sessions.scheduledTasks.dialog.actions.runNow') },
    ...(onHistory ? [{ id: 'history', label: t('sessions.scheduledTasks.workspace.views.history') }] : []),
    { id: 'toggle', label: t(record(item.task).enabled ? 'sessions.scheduledTasks.dialog.actions.pause' : 'sessions.scheduledTasks.dialog.actions.resume') },
    { id: 'edit', label: t('sessions.scheduledTasks.dialog.actions.edit') },
    { id: 'delete', label: t('sessions.scheduledTasks.dialog.actions.delete'), role: 'destructive' },
    { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' },
  ] });
  if (!operation.current()) return;
  const latest = catalog.latest(item);
  if (!latest) return;
  if (answer.action === 'edit') onEdit(latest);
  if (answer.action === 'history') onHistory?.(latest);
  if (answer.action === 'delete') await confirmRemove(catalog, latest);
  if (answer.action === 'toggle') await catalog.mutate(latest, 'toggle');
  if (answer.action === 'run') {
    const target = await catalog.mutate(latest, 'run');
    if (target && operation.current()) onOpenSession(target);
  }
}

const runStatus = {
  success: { icon: 'checkbox-circle', tone: 'success' },
  error: { icon: 'error-warning', tone: 'error' },
  running: { icon: 'loader-4', tone: 'warning' },
} as const;
function runStatusColor(status: typeof runStatus[keyof typeof runStatus]) {
  return nativeAgentPaletteTokens()[`--status-${status.tone}`] ?? (colorScheme() === 'dark' ? yuriDark : yuriLight).colors.status[status.tone];
}
const directoryName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) || path || '/';

function RunCard(props: { run: ScheduledTaskRun; project?: Project; started: string; now: number; current: () => boolean; onOpenSession: (target: ChatTarget) => void }) {
  const target = () => scheduledRunTarget(props.run);
  const status = () => runStatus[props.run.status];
  const color = () => runStatusColor(status());
  const elapsed = () => formatCompactRunDuration(resolveRunDurationMs(props.run, props.now))
    ?? (props.run.status === 'running' ? t('sessions.scheduledTasks.history.duration.pending') : '');
  const location = () => {
    const project = props.project ? directoryName(props.project.path) : props.run.projectId;
    const directory = props.run.directory ? directoryName(props.run.directory) : '';
    return directory && directory !== project ? `${project} · ${directory}` : project;
  };
  const body = () => <View class="flex-row items-start gap-2.5">
    <View class="mt-0.5 size-7 shrink-0 rounded-full border border-border/40 bg-secondary items-center justify-center" style={{ borderColor: nativeAgentPaletteTokens()[`--status-${status().tone}-border`], backgroundColor: nativeAgentPaletteTokens()[`--status-${status().tone}-background`] }}>
      <View class={props.run.status === 'running' && props.current() && !reduceMotion() ? 'animate-spin' : ''}><Icon size={14} name={status().icon} color={color()} /></View>
    </View>
    <View class="flex-1 min-w-0 gap-1">
      <View class="flex-row items-start justify-between gap-2">
        <Text class="flex-1 min-w-0 text-sm font-semibold text-foreground">{props.run.taskName}</Text>
        <View class="flex-row items-center gap-1.5 shrink-0"><If when={!!elapsed()}><Text class="text-xs text-muted-foreground">{elapsed()}</Text></If><Text class="text-xs font-medium" style={{ color: color() }}>{statusLabel(props.run.status)}</Text></View>
      </View>
      <View class="flex-row items-center gap-1.5"><NativeProjectIcon project={props.project} active={props.current()} size={14} fallback={<Icon name={configuredProjectIcon(props.project?.icon) ?? 'folder'} color={token('muted-foreground')} size={14} />} /><Text class="flex-1 text-xs text-muted-foreground">{location()}</Text></View>
      <View class="flex-row flex-wrap items-center gap-x-2.5 gap-y-0.5">
        <View class="flex-row items-center gap-1"><Icon name="time" size={12} color={token('muted-foreground')} /><Text class="text-xs text-muted-foreground">{props.started}</Text></View>
        <View class="flex-row items-center gap-1"><Icon name={props.run.trigger === 'manual' ? 'play' : 'calendar-schedule'} size={12} color={token('muted-foreground')} /><Text class="text-xs text-muted-foreground">{t(`sessions.scheduledTasks.history.trigger.${props.run.trigger}`)}</Text></View>
      </View>
      <If when={!!props.run.error}><View class="flex-row items-start gap-1"><Icon name="error-warning" size={12} color={color()} /><Text class="flex-1 text-xs text-muted-foreground" style={{ numberOfLines: 3 }}>{props.run.error?.slice(0, 300)}</Text></View></If>
    </View>
  </View>;
  const surface = () => ({ ...settingsCardStyle(), ...nativeDensity().settings.row });
  return <If when={!!target()} else={<View style={surface()}>{body()}</View>}>
    <Button testID={`scheduled-run-${props.run.id}`} class="active:bg-accent" style={surface()} accessibilityLabel={`${props.run.taskName}, ${statusLabel(props.run.status)}, ${t('sessions.scheduledTasks.history.openSession')}`} onPress={() => { const value = target(); if (value && props.current()) props.onOpenSession(value); }}>{body()}</Button>
  </If>;
}

function pullToRefresh(loading: () => boolean, load: () => Promise<void>) {
  return ({ offset }: { offset: { y: number } }) => {
    if (offset.y <= -64 && !loading()) void load();
  };
}

function LoadingIcon(props: { name: 'calendar-schedule' | 'history'; busy: boolean; active?: boolean }) {
  const animate = () => props.busy && props.active !== false && lifecycle() === 'active' && !reduceMotion();
  return <View accessible={false} style={{ animationName: animate() ? 'pulse' : 'none', animationDuration: 1200, animationIterationCount: 'infinite', opacity: props.busy && !animate() ? 0.55 : 1 }}><Icon name={props.name} size={16} /></View>;
}

function History(props: { identity?: TaskIdentity; header?: JSX.Element; headerContentTop?: number; detail?: boolean; onScroll?: (event: ScrollEvent) => void; onOpenSession: (target: ChatTarget) => void; onLoadingChange?: (busy: boolean) => void; active?: boolean; bottomInset?: number }) {
  const history = createScheduledHistory(props.identity, () => props.active !== false);
  const useNativeRefresh = () => !props.onLoadingChange || platform.os === 'android';
  const pullRefreshing = signal(false);
  const active = () => history.current() && props.active !== false && lifecycle() === 'active', now = signal(Date.now());
  const projects = computed(() => new Map(app.projects().map(project => [project.id, project])));
  const runDate = computed(() => new Intl.DateTimeFormat(language() === 'system' ? locale() : language(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }));
  const loadMore = () => {
    if (active() && history.loaded() && !history.complete() && !history.loading() && !history.error()) void history.load(true);
  };
  effect(() => { const visible = active(); untracked(() => { if (visible) void history.revalidate(); else pullRefreshing.set(false); }); });
  effect(() => { props.onLoadingChange?.((!history.loaded() && history.loading()) || pullRefreshing()); });
  const pull = async () => {
    if (!active() || history.loading()) return;
    pullRefreshing.set(true);
    try { await history.load(); } finally { if (active()) pullRefreshing.set(false); }
  };
  effect(() => {
    if (!active() || !history.runs().some(run => run.status === 'running')) return;
    untracked(() => now.set(Date.now()));
    const timer = setInterval(() => { if (active()) now.set(Date.now()); }, 1000);
    return () => clearInterval(timer);
  });
  observeRuns(active, () => { void history.revalidate(); }, history.invalidate);
  return <List testID="scheduled-history" scrollsToTop={props.active !== false} class="flex-1" onScroll={props.onScroll} scrollEventThrottle={16} contentStyle={props.detail ? settingsPageContent() : { ...nativeDensity().pages.scheduledHistory, paddingTop: props.headerContentTop ?? nativeDensity().pages.scheduledHistory.paddingTop, paddingBottom: (props.bottomInset ?? 0) + 32 * nativeDensity().scale }} each={history.runs()} keyExtractor={run => run.id}
    refreshing={useNativeRefresh() ? pullRefreshing() : undefined} onRefresh={useNativeRefresh() ? () => { void pull(); } : undefined}
    onScrollDragEnd={useNativeRefresh() ? undefined : pullToRefresh(history.loading, pull)}
    onLoadMore={loadMore} loadMoreThreshold={0.5}
    header={() => <View class="gap-3">{props.header}<If when={!!history.error() && history.runs().length === 0}><View class="gap-2 rounded-xl border border-dashed border-border p-4">
      <Text role="alert" class="text-sm text-destructive">{t('sessions.scheduledTasks.history.error.title')}</Text>
      <Text class="text-xs text-muted-foreground">{t('sessions.scheduledTasks.history.error.description')}</Text>
      <Button class={action} disabled={history.loading()} onPress={() => { void history.retry(); }}><Text class="text-foreground">{t('sessions.scheduledTasks.history.retry')}</Text></Button>
    </View></If></View>}
    empty={() => <>
      <If when={history.loaded() && !history.error()}><ScheduledHistoryEmpty /></If>
    </>}
    footer={() => <>
      <If when={!!history.error() && history.runs().length > 0}><View class="flex-row flex-wrap items-center justify-between gap-2 rounded-xl border border-border p-3"><Text class="text-sm text-destructive">{t('sessions.scheduledTasks.history.error.more')}</Text><Button class={action} onPress={() => { void history.retry(); }}><Text class="text-foreground">{t('sessions.scheduledTasks.history.retry')}</Text></Button></View></If>
      <If when={history.runs().length > 0 && history.loadingMore()}><View class="items-center" accessibilityLabel={t('sessions.scheduledTasks.history.loadingMore')}><View class={active() && !reduceMotion() ? 'animate-spin' : ''}><Icon name="loader-4" size={16} color={token('muted-foreground')} /></View></View></If>
    </>}
  >{run => <RunCard run={run()} project={projects().get(run().projectId)} started={runDate().format(run().startedAt)} now={run().status === 'running' ? now() : 0} current={active} onOpenSession={props.onOpenSession} />}</List>;
}

function ScheduleAssistantButton(props: { bot: Row; active: boolean; onPress: () => void }) {
  const size = mobileTabHeader.actionSize;
  const width = signal<number>(size), expanded = signal(false), copy = signal(false), visiting = signal(false);
  let greeted = false;
  const travel = () => Math.max(0, width() - size);
  const transition = { transitionDuration: 500, transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)' } as const;
  effect(() => {
    if (!props.active || reduceMotion() || greeted) return;
    greeted = true;
    untracked(() => visiting.set(true));
    const timers = [
      setTimeout(() => expanded.set(true), 500),
      setTimeout(() => copy.set(true), 1000),
      setTimeout(() => copy.set(false), 6200),
      setTimeout(() => expanded.set(false), 6400),
      setTimeout(() => visiting.set(false), 7000),
    ];
    return () => {
      timers.forEach(clearTimeout);
      expanded.set(false);
      copy.set(false);
      visiting.set(false);
    };
  });
  return <View class="relative" style={{ height: size, minWidth: size, maxWidth: 248 }}>
    <View class="flex-row items-center rounded-full" accessibilityElementsHidden
      onLayout={event => width.set(event.bounds.size.width)} style={{ height: size, pointerEvents: 'none', clipPath: `inset(0 0 0 ${expanded() ? 0 : travel()}px round ${size / 2}px)`, ...transition, transitionProperty: 'clip-path' }}>
      <View class="absolute inset-0 rounded-full bg-card" style={{ opacity: expanded() ? 1 : 0, ...transition, transitionProperty: 'opacity' }} />
      <Text class="shrink text-xs font-medium text-foreground" style={{ paddingLeft: size + 8, paddingRight: 12, opacity: copy() ? 1 : 0, transitionProperty: 'opacity', transitionDuration: 200, transitionTimingFunction: 'ease-out' }}>{t('sessions.scheduledTasks.assistant.offer')}</Text>
      <View class="absolute right-0" style={{ transform: [{ translateX: expanded() ? -travel() : 0 }], ...transition, transitionProperty: 'transform' }}>
        <AssistantAvatar bot={props.bot} size={size} greeting={visiting()} />
      </View>
    </View>
    <Button testID="scheduled-assistant" class="absolute top-0 right-0 bottom-0 rounded-full"
      style={{ width: expanded() ? width() : size }}
      accessibilityLabel={t('sessions.scheduledTasks.assistant.openAria', { name: text(props.bot.name) })} onPress={props.onPress} />
  </View>;
}

function ScheduleAssistant(props: { current: () => boolean; onOpen: (target: ChatTarget) => void }) {
  const operations = createPageOperations(props.current), swr = createReadSWR(epoch);
  const selected = signal<Row | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const current = operations.current;
  operations.onRetire(swr.suspend);
  function load(force = true) {
    if (!current()) return;
    const lane = operations.capture();
    void swr.load(async ticket => {
      try {
        const snapshot = await readAssistantSnapshot(lane);
        if (!ticket() || !lane.current()) return false;
        const bots = snapshotBots(snapshot);
        selected.set(snapshot.enabled === true ? assistantContacts(bots).pinned ?? bots[0] ?? null : null);
        return true;
      } catch { return false; }
    }, force);
  }
  const stop = host.on('runtime.event', value => {
    const event = runtimeEventFrom(value);
    if (event?.key !== 'global' || !['assistants-changed', 'yuri:assistants-changed', 'reconnected'].includes(event.type)) return;
    swr.invalidate();
    if (!current() || timer) return;
    timer = setTimeout(() => { timer = undefined; if (current()) load(false); }, 120);
  });
  cleanup(() => { stop(); if (timer) clearTimeout(timer); });
  effect(() => { if (current()) untracked(() => { load(false); }); });
  return <Each of={selected() ? [selected()!] : []} key={bot => text(bot.id)}>{bot => <ScheduleAssistantButton bot={bot()} active={current()} onPress={() => {
    const value = bot();
    if (current()) props.onOpen({ kind: 'assistant', id: text(value.id), title: text(value.name), directory: text(value.effectiveWorkspacePath) });
  }} />}</Each>;
}

function ScopedHome(props: ScheduledHomeProps) {
  const catalog = createScheduledCatalog(() => props.active !== false), view = signal<'tasks' | 'history'>('tasks'), filter = signal<Filter>('all'), historyTask = signal<Row | null>(null);
  const historyBusy = signal(false), historyVisited = signal(false), pullRefreshing = signal(false);
  const active = () => catalog.current() && props.active !== false && lifecycle() === 'active';
  const taskLoading = () => (!catalog.loaded() && !app.tasks().length && catalog.loading()) || pullRefreshing();
  const sorted = computed(() => sortScheduledTasks(app.tasks()));
  const filtered = computed(() => {
    const status = filter();
    return status === 'all' ? sorted() : sorted().filter(item => (record(item.task).enabled === true) === (status === 'active'));
  });
  const tasksHeader = createOuterHeaderCollapse(), historyHeader = createOuterHeaderCollapse();
  const changeHistoryTask = (item: Row | null) => {
    const previous = historyTask();
    if ((previous ? taskKey(previous) : null) !== (item ? taskKey(item) : null)) historyHeader.reset();
    historyTask.set(item);
  };
  const openHistory = (item: Row | null) => { if (!active()) return; changeHistoryTask(item); historyVisited.set(true); view.set('history'); };
  effect(() => { const visible = active(); untracked(() => { if (visible) void catalog.revalidate(); else pullRefreshing.set(false); }); });
  const pull = async () => {
    if (!active() || catalog.loading()) return;
    pullRefreshing.set(true);
    try { await catalog.load(); } finally { if (active()) pullRefreshing.set(false); }
  };
  observeRuns(active, () => { void catalog.revalidate(); }, catalog.invalidate);
  const controls = (pane: 'tasks' | 'history') => <View class="gap-3">
      <View role="tablist" accessibilityLabel={t('sessions.scheduledTasks.workspace.views.aria')} class="flex-row" style={settingsSegmentedTrack({ fill: true })}>
        <Button testID="scheduled-tasks-tab" role="tab" selected={view() === 'tasks'} busy={view() === 'tasks' && taskLoading()} class="flex-row gap-2 items-center justify-center" style={settingsSegmentedOption(view() === 'tasks', { fill: true })} onPress={() => view.set('tasks')}><LoadingIcon name="calendar-schedule" busy={view() === 'tasks' && taskLoading()} active={active() && view() === pane} /><Text style={settingsSegmentedText(view() === 'tasks')}>{t('sessions.scheduledTasks.workspace.views.tasks')}</Text></Button>
        <Button testID="scheduled-history-tab" role="tab" selected={view() === 'history'} busy={view() === 'history' && historyBusy()} class="flex-row gap-2 items-center justify-center" style={settingsSegmentedOption(view() === 'history', { fill: true })} onPress={() => openHistory(null)}><LoadingIcon name="history" busy={view() === 'history' && historyBusy()} active={active() && view() === pane} /><Text style={settingsSegmentedText(view() === 'history')}>{t('sessions.scheduledTasks.workspace.views.history')}</Text></Button>
      </View>
      <If when={pane === 'tasks'}><View testID="scheduled-task-filters" class="flex-row items-center" style={nativeDensity().settings.rowValue}>
        <View class="flex-1 flex-row" style={settingsSegmentedTrack({ fill: true })}>
          <Each of={['all', 'active', 'paused'] as const}>{value => <Button testID={`scheduled-filter-${value()}`} class="items-center justify-center" style={settingsSegmentedOption(filter() === value(), { fill: true })} selected={filter() === value()} onPress={() => filter.set(value())}><Text style={settingsSegmentedText(filter() === value())}>{t(`sessions.scheduledTasks.workspace.filters.${value()}`)}</Text></Button>}</Each>
        </View>
        <Button testID="scheduled-create" class={navigationIconActionClass('group')} disabled={!app.projects().length || !active()} accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.create')} onPress={() => { if (active() && app.projects().length) props.onCreate(); }}><Icon name="add" size={20} /></Button>
      </View></If>
      <If when={pane === 'history' && !!historyTask()}><View class="flex-row pt-2">
        <View class="max-w-full flex-row items-center gap-1 rounded-full border border-border/60 bg-card pl-3 pr-1 py-1">
          <Text class="shrink text-sm text-foreground" style={{ numberOfLines: 1 }} accessibilityLabel={t('sessions.scheduledTasks.history.filter.aria', { name: text(record(historyTask()?.task).name) })}>{text(record(historyTask()?.task).name)}</Text>
          <Button testID="scheduled-history-clear" class="size-8 shrink-0 rounded-full items-center justify-center active:bg-accent" accessibilityLabel={t('sessions.scheduledTasks.history.filter.clearAria')} onPress={() => changeHistoryTask(null)}><Icon name="close" size={14} /></Button>
        </View>
      </View></If>
    </View>;
  return <View class="flex-1" style={settingsCanvasStyle()}>
    <OuterHeader title={t('sessions.scheduledTasks.dialog.title')} collapse={view() === 'tasks' ? tasksHeader : historyHeader} topInset={props.topInset} fadeColor={settingsPalette().canvas}><If when={!!props.onOpenAssistant}><ScheduleAssistant onOpen={target => props.onOpenAssistant?.(target)} current={active} /></If></OuterHeader>
    <View class="flex-1 flex-col" style={{ ...outerHeaderOverlap(props.topInset), display: view() === 'tasks' ? 'flex' : 'none' }} accessibilityElementsHidden={view() !== 'tasks'}><Scroll testID="scheduled-tasks" scrollsToTop={active() && view() === 'tasks'} class="flex-1" onScroll={tasksHeader.onScroll} scrollEventThrottle={16} contentClass="px-[18px] pt-5 pb-8 gap-4" contentStyle={{ ...nativeDensity().pages.scheduledTasks, paddingTop: outerHeaderContentTop(props.topInset), paddingBottom: (props.bottomInset ?? 0) + 32 * nativeDensity().scale }} keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled"
      refreshing={platform.os === 'android' ? pullRefreshing() : undefined} onRefresh={platform.os === 'android' ? () => { void pull(); } : undefined}
      onScrollDragEnd={platform.os === 'android' ? undefined : pullToRefresh(catalog.loading, pull)}>
      {controls('tasks')}
      <Feedback catalog={catalog} />
      <If when={filtered().length === 0 && catalog.loaded()}><View class="rounded-xl border border-dashed border-border p-4"><Text class="text-sm text-muted-foreground">{t(sorted().length ? 'sessions.scheduledTasks.workspace.search.noResults' : 'sessions.scheduledTasks.dialog.empty.noTasks')}</Text></View></If>
       <Each of={filtered()} key={taskKey}>{item => <View testID="scheduled-task-card" class="flex-row items-center px-2" style={settingsCardStyle()}>
        <Button class="flex-1 min-h-[64px] py-3 pl-1 flex-row items-center gap-2 active:opacity-70" style={{ opacity: record(item().task).enabled ? 1 : 0.65 }} accessibilityLabel={`${text(record(item().task).name)}, ${statusLabel(record(record(item().task).state).lastStatus)}, ${t('sessions.scheduledTasks.dialog.lastRun.label')} ${dateTime(record(record(item().task).state).lastRunAt)}`} onPress={() => { if (catalog.current()) (props.onOpenTask ?? props.onEdit)(item()); }}>
          <StatusIcon task={record(item().task)} active={active() && view() === 'tasks'} />
          <View class="flex-1 gap-1"><Text class="text-sm font-semibold text-foreground" style={{ numberOfLines: 1 }}>{text(record(item().task).name)}</Text><View class="flex-row items-center gap-1"><Text class="text-xs text-muted-foreground shrink" style={{ numberOfLines: 1 }}>{scheduleSummary(record(item().task))}</Text><Text class="text-xs text-muted-foreground/50">·</Text><Text class="text-xs text-muted-foreground">{relative(record(record(item().task).state).nextRunAt)}</Text></View></View>
        </Button>
        <Button class={quiet} accessibilityLabel={t('sessions.scheduledTasks.history.filter.aria', { name: text(record(item().task).name) })} onPress={() => openHistory(item())}><Icon name="history" size={16} /></Button>
        <Button class={quiet} disabled={catalog.busy(item())} accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.moreAria', { taskName: text(record(item().task).name) })} onPress={() => { void taskMenu(catalog, item(), props.onEdit, openHistory, props.onOpenSession); }}><Icon name="more" size={18} /></Button>
      </View>}</Each>
    </Scroll></View>
    <If when={historyVisited()}><View class="flex-1 flex-col" style={{ ...outerHeaderOverlap(props.topInset), display: view() === 'history' ? 'flex' : 'none' }} accessibilityElementsHidden={view() !== 'history'}><Each of={[historyTask()]} key={item => item ? taskKey(item) : 'global'}>{selected => <History bottomInset={props.bottomInset} header={controls('history')} headerContentTop={outerHeaderContentTop(props.topInset)} onScroll={historyHeader.onScroll} active={active() && view() === 'history'} identity={selected() ? taskIdentity(selected()!) : undefined} onOpenSession={props.onOpenSession} onLoadingChange={historyBusy.set} />}</Each></View></If>
  </View>;
}

/** Host owns SafeArea, nativeTabBar and navigation. Changing Host remounts the scope. */
export function ScheduledHome(props: ScheduledHomeProps) {
  return <Each of={app.connection() ? [app.connection()!] : []} key={connection => JSON.stringify([connection.id, connection.url, connection.authorizationID])}>{() => <ScopedHome {...props} />}</Each>;
}

export function ScheduledTaskDetail(props: ScheduledTaskDetailProps) {
  const catalog = createScheduledCatalog(), currentItem = () => catalog.latest(props.item) ?? (!catalog.loaded() || catalog.partial().includes(text(props.item.projectId)) ? props.item : undefined), task = () => record(currentItem()?.task);
  const state = () => record(task().state), execution = () => record(task().execution);
  const active = () => catalog.current() && props.active !== false && lifecycle() === 'active';
  effect(() => { const visible = active(); untracked(() => { if (visible) void catalog.load(); else catalog.suspend(); }); });
  let dismissed = false;
  effect(() => {
    if (!active() || !catalog.loaded() || catalog.loading() || catalog.error() || catalog.partial().includes(text(props.item.projectId)) || catalog.latest(props.item) || dismissed || !props.onDeleted) return;
    dismissed = true; untracked(() => props.onDeleted?.());
  });
  observeRuns(active, () => { void catalog.load(); });
  const run = async () => { const item = currentItem(); if (!item) return; const target = await catalog.mutate(item, 'run'); if (target && catalog.current()) props.onOpenSession(target); };
  const project = () => app.projects().find(project => project.id === props.item.projectId);
  return <NavPage title={text(task().name) || text(record(props.item.task).name)} headerBackTitle="" overlayContent class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas}
    headerRight={<View class="flex-row items-center gap-1">
      <Button class={navigationIconActionClass('group')} accessibilityLabel={t('mcpDropdown.actions.refreshAria')} disabled={!active() || catalog.loading()} onPress={() => { void catalog.load(); }}><Icon name="refresh" size={17} /></Button>
      <Button testID="scheduled-task-edit" class={navigationIconActionClass('group')} disabled={!active() || !catalog.latest(props.item)} accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.edit')} onPress={() => { const item = catalog.latest(props.item); if (item && active()) props.onEdit(item); }}><Icon name="edit" size={20} /></Button>
    </View>}>
    <History detail active={active()} identity={taskIdentity(props.item)} onOpenSession={props.onOpenSession} header={<View style={{ gap: settingsPageContent().gap }}>
      <If when={!!currentItem() && catalog.current()} else={<Text class="py-4 text-muted-foreground">{t('sessions.scheduledTasks.dialog.empty.noTasks')}</Text>}>
        <SettingsGroup>
          <SettingsRow layout="stacked">
            <View class="flex-row items-center" style={nativeDensity().settings.rowColumns}>
              <StatusIcon task={task()} active={active()} />
              <View class="flex-1 min-w-0" style={nativeDensity().settings.rowCopy}>
                <Text style={settingsType('label')}>{t(task().enabled ? 'sessions.scheduledTasks.dialog.taskToggle.enabled' : 'sessions.scheduledTasks.dialog.taskToggle.paused')} · {statusLabel(state().lastStatus)}</Text>
                <Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{scheduleSummary(task(), true)}</Text>
              </View>
              <Button class={quiet} disabled={catalog.busy(props.item) || !catalog.latest(props.item)} accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.moreAria', { taskName: text(task().name) })} onPress={() => { const item = catalog.latest(props.item); if (item) void taskMenu(catalog, item, props.onEdit, undefined, props.onOpenSession); }}><Icon name="more" size={20} /></Button>
            </View>
          </SettingsRow>
          <SettingsRow label={t('sessions.scheduledTasks.dialog.project.label')} description={project()?.path} separated><SettingsValue>{project()?.name || text(props.item.projectId)}</SettingsValue></SettingsRow>
          <SettingsRow label={t('sessions.scheduledTasks.dialog.nextRun.label')} separated><SettingsValue numeric>{task().enabled ? dateTime(state().nextRunAt) : '—'}</SettingsValue></SettingsRow>
          <SettingsRow label={t('sessions.scheduledTasks.dialog.lastRun.label')} separated
            footer={<If when={!!state().lastError}><Text class="text-sm text-destructive">{text(state().lastError)}</Text></If>}>
            <SettingsValue numeric>{typeof state().lastRunAt === 'number' ? dateTime(state().lastRunAt) : t('sessions.scheduledTasks.dialog.lastRun.never')}</SettingsValue>
          </SettingsRow>
          <SettingsRow separated>
            <Button class={settingsActionCompact} disabled={!catalog.latest(props.item) || catalog.busy(props.item) || task().enabled !== true || state().lastStatus === 'running'} onPress={() => { void run(); }}><Text class="text-sm font-medium text-foreground">{t('sessions.scheduledTasks.dialog.actions.runNow')}</Text></Button>
            <Button class={settingsActionCompact} disabled={!catalog.latest(props.item) || catalog.busy(props.item)} onPress={() => { const item = currentItem(); if (item) void catalog.mutate(item, 'toggle'); }}><Text class="text-sm font-medium text-foreground">{t(task().enabled ? 'sessions.scheduledTasks.dialog.actions.pause' : 'sessions.scheduledTasks.dialog.actions.resume')}</Text></Button>
          </SettingsRow>
        </SettingsGroup>
        <SettingsGroup>
          <SettingsRow label={t('sessions.scheduledTasks.editor.prompt.label')} layout="stacked"><TextView markdown={text(execution().prompt)} selectable styles={nativeCodeTextViewStyles()} class="text-sm text-foreground" /></SettingsRow>
          <SettingsRow label={t('sessions.scheduledTasks.editor.model.label')} separated><SettingsValue>{[text(execution().providerID), text(execution().modelID)].filter(Boolean).join(' / ')}</SettingsValue></SettingsRow>
          <If when={!!execution().agent}><SettingsRow label={t('sessions.scheduledTasks.editor.agent.label')} separated><SettingsValue>{text(execution().agent)}</SettingsValue></SettingsRow></If>
          <If when={!!execution().variant}><SettingsRow label={t('sessions.scheduledTasks.editor.thinkingLevel.label')} separated><SettingsValue>{text(execution().variant)}</SettingsValue></SettingsRow></If>
        </SettingsGroup>
      </If>
      <View style={nativeDensity().settings.groupCaption}><Text role="header" style={{ ...settingsType('section'), color: settingsPalette().secondaryLabel }}>{t('sessions.scheduledTasks.workspace.views.history')}</Text></View>
    </View>} />
    <SettingsFeedback state={{ error: () => catalog.error() || (catalog.partial().length ? t('sessions.scheduledTasks.workspace.partialLoadWarning') : ''), notice: catalog.notice }} />
  </NavPage>;
}
