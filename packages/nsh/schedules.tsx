import { computed, effect, lifecycle, List, locale, platform, reduceMotion, Scroll, signal, Text, untracked, View, type JSX, type ScrollEvent } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { Button, TextView } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { NativeActionMenuButton, type NativeActionMenuItem } from './native-action-menu';
import { NavPage } from './navigation-page';
import { Icon } from './Icon';
import { navigationIconActionClass } from './navigation-actions';
import { createOuterHeaderCollapse, OuterHeader, outerHeaderOverlap } from './outer-header';
import { outerHeaderContentTop } from './outer-header-core';
import { mobileTabHeader } from '../ui/src/mobile/mobileTabHeaderGeometry';
import { language, t } from './i18n';
import { nativeAgentPaletteTokens, nativeCodeTextViewStyles, nativeDensity } from './appearance';
import { record, text, type ChatTarget, type Project, type Row } from './model';
import { app } from './state';
import { createInterval, createPullToRefresh, createQuery, createRuntimeEvent, createStore } from './kit';
import { createScheduledCatalog, createScheduledHistory, fetchScheduledTask, findScheduledTask, isScriptRun, isScriptTask, scheduledRunTarget, scheduledStatusLabel, scheduleSummary, sortScheduledTasks, taskIdentity, taskKey, taskPaths, type ScheduledTaskRun, type TaskIdentity } from './schedules-state';
import { foldRuns, runStatusLabel, skipReasonText } from './schedules-script';
import { readScheduleAssistant, ScheduleAssistantRequest, ScheduleCode, ScheduleDependencyWarning, ScheduleRunGroupDetail } from './schedules-script-ui';
import { ScheduledHistoryEmpty } from './features-history';
import { AssistantAvatar } from './assistants-avatar-live';
import { formatCompactRunDuration, resolveRunDurationMs } from '../ui/src/lib/scheduledTaskRunDuration';
import { NativeProjectIcon } from './projects-icon';
import { configuredProjectIcon } from './projects-presentation';
import { mobilePressActiveStyle, mobilePressTransition } from './mobile-press-motion';
import { SettingsFeedback, SettingsGroup, SettingsRow, SettingsValue, settingsActionCompact, settingsCanvasStyle, settingsCardStyle, settingsPageContent, settingsPalette, settingsSegmentedOption, settingsSegmentedText, settingsSegmentedTrack, settingsType } from './settings-controls';
import yuriDark from '../ui/src/lib/theme/themes/yuri-2-dark.json';
import yuriLight from '../ui/src/lib/theme/themes/yuri-2-light.json';

const isDesktop = () => platform?.desktop === true;
const quiet = () => isDesktop()
  ? 'h-7 w-7 rounded-md items-center justify-center hover:bg-accent active:bg-accent disabled:opacity-40'
  : 'min-h-11 min-w-11 px-2 rounded-full items-center justify-center disabled:opacity-40';
const mobileIconStyle = () => isDesktop() ? undefined : mobilePressTransition('icon');
const mobileIconActiveStyle = () => isDesktop() ? undefined : mobilePressActiveStyle('icon');
const runEvents = ['scheduled-task-ran', 'yuri:scheduled-task-ran', 'yuri:scheduled-tasks-changed', 'event-stream-ready', 'yuri:event-stream-ready', 'reconnected'] as const;
const runStatus = { success: { icon: 'checkbox-circle', tone: 'success' }, error: { icon: 'error-warning', tone: 'error' }, running: { icon: 'loader-4', tone: 'warning' }, skipped: { icon: 'pause-circle', tone: 'warning' }, cancelled: { icon: 'stop-circle', tone: 'error' } } as const;
type Catalog = ReturnType<typeof createScheduledCatalog>;
type Filter = 'all' | 'active' | 'paused';
type HistoryActions = { onOpenRun: (runs: ScheduledTaskRun[]) => void; onOpenSession: (target: ChatTarget) => void };
export type ScheduledHomeProps = HistoryActions & { onCreate: () => void; onEdit: (item: Row) => void; onOpenTask?: (item: Row) => void; onOpenAssistant?: (target: ChatTarget) => void; active?: boolean; topInset?: number; bottomInset?: number };
type DetailActions = HistoryActions & { onEdit: (item: Row) => void; onDeleted?: () => void; active?: boolean };
export type ScheduledTaskDetailProps = DetailActions & ({ item: Row; identity?: never } | { identity: TaskIdentity; item?: never });

const pad2 = (n: number) => String(n).padStart(2, '0');
const dateTime = (v: unknown) => { if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 8.64e15) return '—'; const d = new Date(v); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
const duration = (v: number | null) => {
  if (v === null) return '—';
  if (v < 1000) return t('sessions.scheduledTasks.history.duration.lessThanOneSecond');
  const s = Math.floor(v / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60);
  return h ? t('sessions.scheduledTasks.history.duration.hoursMinutes', { hours: h, minutes: m % 60 }) : m ? t('sessions.scheduledTasks.history.duration.minutesSeconds', { minutes: m, seconds: s % 60 }) : t('sessions.scheduledTasks.history.duration.seconds', { count: s });
};
const relative = (v: unknown) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return '—';
  const d = v - Date.now(), abs = Math.abs(d);
  if (abs < 60_000) return t(d >= 0 ? 'sessions.scheduledTasks.dialog.relativeTime.inLessThanOneMinute' : 'sessions.scheduledTasks.dialog.relativeTime.justNow');
  if (abs < 3600_000) return t(d >= 0 ? 'sessions.scheduledTasks.dialog.relativeTime.inMinutes' : 'sessions.scheduledTasks.dialog.relativeTime.minutesAgo', { count: Math.round(abs / 60_000) });
  return t(d >= 0 ? 'sessions.scheduledTasks.dialog.relativeTime.inDuration' : 'sessions.scheduledTasks.dialog.relativeTime.durationAgo', { duration: duration(abs) });
};
const runStatusColor = (s: typeof runStatus[keyof typeof runStatus]) => nativeAgentPaletteTokens()[`--status-${s.tone}`] ?? (colorScheme() === 'dark' ? yuriDark : yuriLight).colors.status[s.tone];
const directoryName = (p: string) => p.split(/[\\/]/).filter(Boolean).at(-1) || p || '/';
const observeRuns = (current: () => boolean, refresh: () => void, invalidate?: () => void) => createRuntimeEvent({ events: runEvents, debounceMs: 120 }, () => { invalidate?.(); if (current() && lifecycle() === 'active') refresh(); });
const retryButton = (onPress: () => void, disabled?: () => boolean) => <Button class={settingsActionCompact} disabled={disabled?.()} onPress={onPress}><Text style={{ color: token('foreground') }}>{t('sessions.scheduledTasks.history.retry')}</Text></Button>;

function StatusIcon(props: { task: Row; active: boolean }) {
  const status = () => record(props.task.state).lastStatus;
  const pres = () => { const v = status(); return props.task.enabled && (v === 'success' || v === 'error' || v === 'running') ? runStatus[v] : undefined; };
  return <View class="size-9 rounded-full border items-center justify-center" style={{ backgroundColor: token('secondary'), borderColor: `color-mix(in srgb, ${token('border')} 40%, transparent)` }} accessibilityLabel={scheduledStatusLabel(status())}>
    <View class={props.active && pres() === runStatus.running && !reduceMotion() ? 'animate-spin' : ''}><Icon size={17} name={pres()?.icon ?? (props.task.enabled ? 'calendar-schedule' : 'pause')} color={pres() ? runStatusColor(pres()!) : token('muted-foreground')} /></View>
  </View>;
}

function taskMenuItems(item: Row, includeHistory: boolean): NativeActionMenuItem[] {
  const task = record(item.task), enabled = task.enabled === true, running = enabled && text(record(task.state).lastStatus) === 'running';
  if (!isScriptTask(item)) return includeHistory ? [{ id: 'history', label: t('sessions.scheduledTasks.workspace.views.history'), icon: 'history' }] : [];
  return [
    { id: 'run', label: t('sessions.scheduledTasks.dialog.actions.runNow'), icon: 'play', disabled: !enabled || running },
    ...(includeHistory ? [{ id: 'history', label: t('sessions.scheduledTasks.workspace.views.history'), icon: 'history' as const }] : []),
    { id: 'toggle', label: t(enabled ? 'sessions.scheduledTasks.dialog.actions.pause' : 'sessions.scheduledTasks.dialog.actions.resume'), icon: enabled ? 'pause' : 'play' },
    { id: 'edit', label: t('sessions.scheduledTasks.dialog.actions.edit'), icon: 'edit' },
    { id: 'delete', label: t('sessions.scheduledTasks.dialog.actions.delete'), icon: 'delete-bin', role: 'destructive' },
  ];
}

async function runTaskMenuAction(catalog: Catalog, item: Row, action: string, onEdit: (item: Row) => void, onHistory: ((item: Row) => void) | undefined, onOpenSession: (target: ChatTarget) => void) {
  if (!catalog.current() || catalog.busy(item)) return;
  const op = catalog.capture();
  const latest = catalog.latest(item);
  if (!latest) return;
  if (action === 'edit') onEdit(latest);
  else if (action === 'history') onHistory?.(latest);
  else if (action === 'toggle') await catalog.mutate(latest, 'toggle');
  else if (action === 'run') { const target = await catalog.mutate(latest, 'run'); if (target && op.current()) onOpenSession(target); }
  else if (action === 'delete' && !catalog.busy(latest)) {
    const confirmOp = catalog.capture();
    const res = await showNativeConfirm({ title: t('sessions.scheduledTasks.dialog.actions.delete'), description: t('sessions.scheduledTasks.dialog.confirm.deleteTask', { taskName: text(record(latest.task).name) }), actions: [{ id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' }, { id: 'delete', label: t('sessions.scheduledTasks.dialog.actions.delete'), role: 'destructive' }] });
    if (res.action === 'delete' && confirmOp.current()) await catalog.mutate(latest, 'delete');
  }
}

function RunCard(props: { run: ScheduledTaskRun; count: number; project?: Project; started: string; now: number; current: () => boolean; onOpenSession: (target: ChatTarget) => void; onOpen: () => void }) {
  const target = () => scheduledRunTarget(props.run), status = () => runStatus[props.run.status], color = () => runStatusColor(status());
  const elapsed = () => formatCompactRunDuration(resolveRunDurationMs(props.run, props.now)) ?? (props.run.status === 'running' ? t('sessions.scheduledTasks.history.duration.pending') : '');
  const location = () => { const p = props.project ? directoryName(props.project.path) : props.run.projectId || t('sessions.scheduledTasks.script.scope.global'), d = props.run.directory ? directoryName(props.run.directory) : ''; return d && d !== p ? `${p} · ${d}` : p; };
  const body = () => <View class="flex-row items-start gap-2.5">
    <View class="mt-0.5 size-7 shrink-0 rounded-full border border-border/40 bg-secondary items-center justify-center" style={{ borderColor: nativeAgentPaletteTokens()[`--status-${status().tone}-border`], backgroundColor: nativeAgentPaletteTokens()[`--status-${status().tone}-background`] }}><View class={props.run.status === 'running' && props.current() && !reduceMotion() ? 'animate-spin' : ''}><Icon size={14} name={status().icon} color={color()} /></View></View>
    <View class="flex-1 min-w-0 gap-1">
      <View class="flex-row items-start justify-between gap-2"><Text class="flex-1 min-w-0 text-sm font-semibold" style={{ color: token('foreground') }}>{props.run.taskName}</Text><View class="flex-row items-center gap-1.5 shrink-0"><If when={!!elapsed()}><Text class="text-xs" style={{ color: token('muted-foreground') }}>{elapsed()}</Text></If><Text class="text-xs font-medium" style={{ color: color() }}>{runStatusLabel(props.run)}</Text></View></View>
      <View class="flex-row items-center gap-1.5"><NativeProjectIcon project={props.project} active={props.current()} size={14} fallback={<Icon name={configuredProjectIcon(props.project?.icon) ?? 'folder'} color={token('muted-foreground')} size={14} />} /><Text class="flex-1 text-xs" style={{ color: token('muted-foreground') }}>{location()}</Text></View>
      <View class="flex-row flex-wrap items-center gap-x-2.5 gap-y-0.5"><View class="flex-row items-center gap-1"><Icon name="time" size={12} color={token('muted-foreground')} /><Text class="text-xs" style={{ color: token('muted-foreground') }}>{props.started}</Text></View><View class="flex-row items-center gap-1"><Icon name={props.run.trigger === 'manual' ? 'play' : 'calendar-schedule'} size={12} color={token('muted-foreground')} /><Text class="text-xs" style={{ color: token('muted-foreground') }}>{t(`sessions.scheduledTasks.history.trigger.${props.run.trigger}`)}</Text></View></View>
      <If when={!!skipReasonText(props.run)}><Text class="text-xs" style={{ color: token('muted-foreground'), numberOfLines: 2 }}>{skipReasonText(props.run)}</Text></If>
      <If when={props.count > 1}><Text class="text-xs" style={{ color: token('muted-foreground') }}>{t('sessions.scheduledTasks.script.run.folded', { count: props.count })}</Text></If>
    </View>
  </View>;
  const surface = () => ({ ...settingsCardStyle(), ...nativeDensity().settings.row, ...(isDesktop() ? {} : mobilePressTransition('card')) });
  return <If when={!!target() || isScriptRun(props.run)} else={<View style={surface()}>{body()}</View>}><Button testID={`scheduled-run-${props.run.id}`} class={isDesktop() ? 'active:bg-accent' : undefined} style={surface()} activeStyle={isDesktop() ? undefined : mobilePressActiveStyle('card')} accessibilityLabel={`${props.run.taskName}, ${runStatusLabel(props.run)}, ${t(isScriptRun(props.run) ? 'sessions.scheduledTasks.script.run.open' : 'sessions.scheduledTasks.history.openSession')}`} onPress={() => {
    if (!props.current()) return;
    if (isScriptRun(props.run)) props.onOpen(); else { const v = target(); if (v) props.onOpenSession(v); }
  }}>{body()}</Button></If>;
}

function LoadingIcon(props: { name: 'calendar-schedule' | 'history'; busy: boolean; active?: boolean }) {
  const animate = () => props.busy && props.active !== false && lifecycle() === 'active' && !reduceMotion();
  return <View accessible={false} style={{ animationName: animate() ? 'pulse' : 'none', animationDuration: 1200, animationIterationCount: 'infinite', opacity: props.busy && !animate() ? 0.55 : 1 }}><Icon name={props.name} size={16} /></View>;
}

export function ScheduledRunPage(props: { runs: ScheduledTaskRun[]; active: boolean; onOpenSession: (target: ChatTarget) => void }) {
  return <NavPage title={props.runs[0]?.taskName || t('sessions.scheduledTasks.workspace.views.history')} headerBackTitle="" overlayContent class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas}>
    <Scroll testID="scheduled-run-page" class="flex-1" scrollsToTop={props.active} contentStyle={settingsPageContent()}>
      <ScheduleRunGroupDetail runs={props.runs} active={() => props.active} onOpenSession={props.onOpenSession} />
    </Scroll>
  </NavPage>;
}

function History(props: HistoryActions & { identity?: TaskIdentity; header?: JSX.Element; headerContentTop?: number; detail?: boolean; onScroll?: (event: ScrollEvent) => void; onLoadingChange?: (busy: boolean) => void; active?: boolean; bottomInset?: number }) {
  const history = createScheduledHistory(props.identity, () => props.active !== false), now = signal(Date.now());
  const groups = computed(() => foldRuns(history.runs()));
  const useNativeRefresh = () => !isDesktop() && (!props.onLoadingChange || platform.os === 'android');
  const active = () => history.current() && props.active !== false && lifecycle() === 'active';
  const pull = createPullToRefresh(() => history.load(), { active, busy: history.loading, threshold: 64 });
  const projects = computed(() => new Map(app.projects().map(p => [p.id, p])));
  const runDate = computed(() => new Intl.DateTimeFormat(language() === 'system' ? locale() : language(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }));
  effect(() => { if (active()) untracked(() => { void history.revalidate(); }); });
  effect(() => { props.onLoadingChange?.((!history.loaded() && history.loading()) || pull.refreshing()); });
  createInterval(() => now.set(Date.now()), () => active() && history.runs().some(r => r.status === 'running') ? 1000 : false, { immediate: true });
  observeRuns(active, () => { void history.revalidate(); }, history.invalidate);
  return <List testID="scheduled-history" scrollsToTop={props.active !== false} class="flex-1" onScroll={props.onScroll} scrollEventThrottle={16}
    contentStyle={props.detail ? settingsPageContent() : { ...nativeDensity().pages.scheduledHistory, paddingTop: props.headerContentTop ?? nativeDensity().pages.scheduledHistory.paddingTop, paddingBottom: (props.bottomInset ?? 0) + 32 * nativeDensity().scale }}
     each={groups()} keyExtractor={g => g.head.id}
    refreshing={useNativeRefresh() ? pull.refreshing() : undefined} onRefresh={useNativeRefresh() ? () => { void pull.trigger(); } : undefined} onScrollDragEnd={isDesktop() || useNativeRefresh() ? undefined : pull.onScrollDragEnd}
    onLoadMore={() => { if (active() && history.loaded() && !history.complete() && !history.loading() && !history.error()) void history.load(true); }} loadMoreThreshold={0.5}
    header={() => <View class="gap-3">{props.header}<If when={!!history.error() && !history.runs().length}><View class="gap-2 rounded-xl border border-dashed p-4" style={{ borderColor: token('border') }}><Text role="alert" class="text-sm" style={{ color: token('destructive') }}>{t('sessions.scheduledTasks.history.error.title')}</Text>{retryButton(() => { void history.retry(); }, history.loading)}</View></If></View>}
    empty={() => <If when={history.loaded() && !history.error()}><ScheduledHistoryEmpty /></If>}
    footer={() => <>
      <If when={!!history.error() && history.runs().length > 0}><View class="flex-row flex-wrap items-center justify-between gap-2 rounded-xl border p-3" style={{ borderColor: token('border') }}><Text class="text-sm" style={{ color: token('destructive') }}>{t('sessions.scheduledTasks.history.error.more')}</Text>{retryButton(() => { void history.retry(); })}</View></If>
      <If when={history.runs().length > 0 && history.loadingMore()}><View class="items-center" accessibilityLabel={t('sessions.scheduledTasks.history.loadingMore')}><View class={active() && !reduceMotion() ? 'animate-spin' : ''}><Icon name="loader-4" size={16} color={token('muted-foreground')} /></View></View></If>
     </>}>{group => <RunCard run={group().head} count={group().runs.length} project={projects().get(group().head.projectId)} started={runDate().format(group().head.startedAt)} now={group().head.status === 'running' ? now() : 0} current={active} onOpenSession={props.onOpenSession} onOpen={() => props.onOpenRun(group().runs)} />}</List>;
}

function ScheduleAssistantButton(props: { bot: Row; active: boolean; onPress: () => void }) {
  const size = mobileTabHeader.actionSize, [ui, setUi] = createStore({ width: size as number, expanded: false, copy: false, visiting: false });
  let greeted = false;
  const travel = () => Math.max(0, ui.width() - size), tr = { transitionDuration: 500, transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)' } as const;
  effect(() => {
    if (!props.active || reduceMotion() || greeted) return;
    greeted = true; untracked(() => setUi('visiting', true));
    const timers = ([['expanded', true, 500], ['copy', true, 1000], ['copy', false, 6200], ['expanded', false, 6400], ['visiting', false, 7000]] as const).map(([k, v, ms]) => setTimeout(() => setUi(k, v), ms));
    return () => { timers.forEach(clearTimeout); setUi({ expanded: false, copy: false, visiting: false }); };
  });
  return <View class="relative" style={{ height: size, minWidth: size, maxWidth: 248 }}>
    <View class="flex-row items-center rounded-full" accessibilityElementsHidden onLayout={e => setUi('width', e.bounds.size.width)} style={{ height: size, pointerEvents: 'none', clipPath: `inset(0 0 0 ${ui.expanded() ? 0 : travel()}px round ${size / 2}px)`, ...tr, transitionProperty: 'clip-path' }}>
      <View class="absolute inset-0 rounded-full" style={{ backgroundColor: token('card'), opacity: ui.expanded() ? 1 : 0, ...tr, transitionProperty: 'opacity' }} />
      <Text class="shrink text-xs font-medium" style={{ color: token('foreground'), paddingLeft: size + 8, paddingRight: 12, opacity: ui.copy() ? 1 : 0, transitionProperty: 'opacity', transitionDuration: 200, transitionTimingFunction: 'ease-out' }}>{t('sessions.scheduledTasks.assistant.offer')}</Text>
      <View class="absolute right-0" style={{ transform: [{ translateX: ui.expanded() ? -travel() : 0 }], ...tr, transitionProperty: 'transform' }}><AssistantAvatar bot={props.bot} size={size} greeting={ui.visiting()} /></View>
    </View>
    <Button testID="scheduled-assistant" class="absolute top-0 right-0 bottom-0 rounded-full" style={{ width: ui.expanded() ? ui.width() : size }} accessibilityLabel={t('sessions.scheduledTasks.assistant.openAria', { name: text(props.bot.name) })} onPress={props.onPress} />
  </View>;
}

function ScheduleAssistant(props: { current: () => boolean; onOpen: (target: ChatTarget) => void }) {
  const query = createQuery<Row | null>({
    active: props.current, key: () => ['schedule-assistant'],
    invalidateOn: { events: ['assistants-changed', 'yuri:assistants-changed', 'reconnected'], debounceMs: 120 },
    queryFn: readScheduleAssistant,
  });
  return <Each of={query.data() ? [query.data()!] : []} key={bot => text(bot.id)}>{bot => <ScheduleAssistantButton bot={bot()} active={query.lane.current()} onPress={() => { const v = bot(); if (query.lane.current()) props.onOpen({ kind: 'assistant', id: text(v.id), title: text(v.name), directory: text(v.effectiveWorkspacePath) }); }} />}</Each>;
}

function ScopedHome(props: ScheduledHomeProps) {
  const catalog = createScheduledCatalog(() => props.active !== false);
  const [ui, setUi] = createStore({ view: 'tasks' as 'tasks' | 'history', filter: 'all' as Filter, historyTask: null as Row | null, historyBusy: false, historyVisited: false });
  const active = () => catalog.current() && props.active !== false && lifecycle() === 'active';
  const pull = createPullToRefresh(() => catalog.load(), { active, busy: catalog.loading, threshold: 64 });
  const taskLoading = () => (!catalog.loaded() && !app.tasks().length && catalog.loading()) || pull.refreshing();
  const sorted = computed(() => sortScheduledTasks(app.tasks()));
  const filtered = computed(() => ui.filter() === 'all' ? sorted() : sorted().filter(item => (record(item.task).enabled === true) === (ui.filter() === 'active')));
  const groups = computed(() => [{ global: false, items: filtered().filter(item => item.projectId !== '') }, { global: true, items: filtered().filter(item => item.projectId === '') }]);
  const tasksHeader = createOuterHeaderCollapse(), historyHeader = createOuterHeaderCollapse();
  const changeHistoryTask = (item: Row | null) => { const p = ui.historyTask(); if ((p ? taskKey(p) : null) !== (item ? taskKey(item) : null)) historyHeader.reset(); setUi('historyTask', item); };
  const openHistory = (item: Row | null) => { if (!active()) return; changeHistoryTask(item); setUi({ historyVisited: true, view: 'history' }); };
  effect(() => { if (active()) untracked(() => { void catalog.revalidate(); }); });
  observeRuns(active, () => { void catalog.revalidate(); }, catalog.invalidate);
  const tab = (pane: 'tasks' | 'history', kind: 'tasks' | 'history', icon: 'calendar-schedule' | 'history', busy: () => boolean, onPress: () => void) =>
    <Button testID={`scheduled-${kind}-tab`} role="tab" selected={ui.view() === kind} busy={ui.view() === kind && busy()} class="flex-row gap-2 items-center justify-center" style={settingsSegmentedOption(ui.view() === kind, { fill: true })} onPress={onPress}><LoadingIcon name={icon} busy={ui.view() === kind && busy()} active={active() && ui.view() === pane} /><Text style={settingsSegmentedText(ui.view() === kind)}>{t(`sessions.scheduledTasks.workspace.views.${kind}`)}</Text></Button>;
  const controls = (pane: 'tasks' | 'history') => <View class="gap-3">
    <View role="tablist" accessibilityLabel={t('sessions.scheduledTasks.workspace.views.aria')} class="flex-row" style={settingsSegmentedTrack({ fill: true })}>{tab(pane, 'tasks', 'calendar-schedule', taskLoading, () => setUi('view', 'tasks'))}{tab(pane, 'history', 'history', ui.historyBusy, () => openHistory(null))}</View>
    <If when={pane === 'tasks'}><View testID="scheduled-task-filters" class="flex-row items-center" style={nativeDensity().settings.rowValue}>
      <View class="flex-1 flex-row" style={settingsSegmentedTrack({ fill: true })}><Each of={['all', 'active', 'paused'] as const}>{v => <Button testID={`scheduled-filter-${v()}`} class="items-center justify-center" style={settingsSegmentedOption(ui.filter() === v(), { fill: true })} selected={ui.filter() === v()} onPress={() => setUi('filter', v())}><Text style={settingsSegmentedText(ui.filter() === v())}>{t(`sessions.scheduledTasks.workspace.filters.${v()}`)}</Text></Button>}</Each></View>
       <Button testID="scheduled-create" class={navigationIconActionClass('group')} disabled={!active()} accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.create')} onPress={() => { if (active()) props.onCreate(); }}><Icon name="add" size={20} /></Button>
    </View></If>
    <If when={pane === 'history' && !!ui.historyTask()}><View class="flex-row pt-2"><View class="max-w-full flex-row items-center gap-1 rounded-full border pl-3 pr-1 py-1" style={{ backgroundColor: token('card'), borderColor: `color-mix(in srgb, ${token('border')} 60%, transparent)` }}><Text class="shrink text-sm" style={{ color: token('foreground'), numberOfLines: 1 }} accessibilityLabel={t('sessions.scheduledTasks.history.filter.aria', { name: text(record(ui.historyTask()?.task).name) })}>{text(record(ui.historyTask()?.task).name)}</Text><Button testID="scheduled-history-clear" class="size-8 shrink-0 rounded-full items-center justify-center" style={mobileIconStyle()} activeStyle={mobileIconActiveStyle()} accessibilityLabel={t('sessions.scheduledTasks.history.filter.clearAria')} onPress={() => changeHistoryTask(null)}><Icon name="close" size={14} /></Button></View></View></If>
  </View>;
  return <View class="flex-1" style={settingsCanvasStyle()}>
    <OuterHeader title={t('sessions.scheduledTasks.dialog.title')} collapse={ui.view() === 'tasks' ? tasksHeader : historyHeader} topInset={props.topInset} fadeColor={settingsPalette().canvas} scrollTargets={ui.view() === 'tasks' ? 'scheduled-tasks' : 'scheduled-history'} scrollRevision={ui.view() === 'history' ? (ui.historyTask() ? taskKey(ui.historyTask()!) : 'global') : 'tasks'}><If when={!!props.onOpenAssistant}><ScheduleAssistant onOpen={target => props.onOpenAssistant?.(target)} current={active} /></If></OuterHeader>
    <View class="flex-1 flex-col" style={{ ...outerHeaderOverlap(props.topInset), display: ui.view() === 'tasks' ? 'flex' : 'none' }} accessibilityElementsHidden={ui.view() !== 'tasks'}><Scroll testID="scheduled-tasks" scrollsToTop={active() && ui.view() === 'tasks'} class="flex-1" onScroll={tasksHeader.onScroll} scrollEventThrottle={16} contentClass="px-[18px] pt-5 pb-8 gap-4" contentStyle={{ ...nativeDensity().pages.scheduledTasks, paddingTop: outerHeaderContentTop(props.topInset), paddingBottom: (props.bottomInset ?? 0) + 32 * nativeDensity().scale }} keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled"
      refreshing={!isDesktop() && platform.os === 'android' ? pull.refreshing() : undefined} onRefresh={!isDesktop() && platform.os === 'android' ? () => { void pull.trigger(); } : undefined} onScrollDragEnd={isDesktop() || platform.os === 'android' ? undefined : pull.onScrollDragEnd}>
      {controls('tasks')}
       <If when={catalog.partial().length > 0 || !!catalog.notice() || !!catalog.actionError()}><View class="gap-2"><If when={catalog.partial().length > 0}><Text role="alert" class="text-sm" style={{ color: token('muted-foreground') }}>{t('sessions.scheduledTasks.workspace.partialLoadWarning')}</Text>{retryButton(() => { void catalog.load(); }, catalog.loading)}</If><If when={!!catalog.notice()}><Text class="text-sm" style={{ color: token('muted-foreground') }}>{catalog.notice()}</Text></If><If when={!!catalog.actionError()}><Text class="text-sm" style={{ color: token('destructive') }}>{catalog.actionError()}</Text></If></View></If>
      <If when={!filtered().length && catalog.loaded()}><View class="rounded-xl border border-dashed p-4" style={{ borderColor: token('border') }}><Text class="text-sm" style={{ color: token('muted-foreground') }}>{t(sorted().length ? 'sessions.scheduledTasks.workspace.search.noResults' : 'sessions.scheduledTasks.dialog.empty.noTasks')}</Text></View></If>
       <Each of={groups()} key={group => group.global ? 'global' : 'project'}>{group => <><If when={group().global && group().items.length > 0}><Text role="header" class="text-sm" style={{ color: token('muted-foreground') }}>{t('sessions.scheduledTasks.script.scope.global')}</Text></If><Each of={group().items} key={taskKey}>{item => <View testID="scheduled-task-card" class="flex-row items-center px-2" style={settingsCardStyle()}>
        <Button class="flex-1 min-h-[64px] py-3 pl-1 flex-row items-center gap-2" style={{ opacity: record(item().task).enabled ? 1 : 0.65, ...mobilePressTransition('card') }} activeStyle={mobilePressActiveStyle('card', record(item().task).enabled ? 1 : 0.65)} accessibilityLabel={`${text(record(item().task).name)}, ${scheduledStatusLabel(record(record(item().task).state).lastStatus)}, ${t('sessions.scheduledTasks.dialog.lastRun.label')} ${dateTime(record(record(item().task).state).lastRunAt)}`} onPress={() => { if (catalog.current()) (props.onOpenTask ?? props.onEdit)(item()); }}>
           <StatusIcon task={record(item().task)} active={active() && ui.view() === 'tasks'} />
           <View class="flex-1 gap-1"><View class="flex-row items-center gap-1"><Text class="shrink text-sm font-semibold" style={{ color: token('foreground'), numberOfLines: 1 }}>{text(record(item().task).name)}</Text></View><View class="flex-row items-center gap-1"><Text class="text-xs shrink" style={{ color: token('muted-foreground'), numberOfLines: 1 }}>{scheduleSummary(record(item().task))}</Text><Text class="text-xs" style={{ color: `color-mix(in srgb, ${token('muted-foreground')} 50%, transparent)` }}>·</Text><Text class="text-xs" style={{ color: token('muted-foreground') }}>{relative(record(record(item().task).state).nextRunAt)}</Text></View></View>
        </Button>
        <Button class={quiet()} style={mobileIconStyle()} activeStyle={mobileIconActiveStyle()} accessibilityLabel={t('sessions.scheduledTasks.history.filter.aria', { name: text(record(item().task).name) })} onPress={() => openHistory(item())}><Icon name="history" size={16} /></Button>
        <NativeActionMenuButton testID={`scheduled-task-more-${taskKey(item())}`} title={text(record(item().task).name)} class={quiet()} style={mobileIconStyle()} activeStyle={mobileIconActiveStyle()} disabled={catalog.busy(item())} accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.moreAria', { taskName: text(record(item().task).name) })} items={taskMenuItems(item(), true)} onSelect={action => { void runTaskMenuAction(catalog, item(), action, props.onEdit, openHistory, props.onOpenSession); }}><Icon name="more" size={18} /></NativeActionMenuButton>
       </View>}</Each></>}</Each>
    </Scroll></View>
    <If when={ui.historyVisited()}><View class="flex-1 flex-col" style={{ ...outerHeaderOverlap(props.topInset), display: ui.view() === 'history' ? 'flex' : 'none' }} accessibilityElementsHidden={ui.view() !== 'history'}><Each of={[ui.historyTask()]} key={i => i ? taskKey(i) : 'global'}>{selected => <History bottomInset={props.bottomInset} header={controls('history')} headerContentTop={outerHeaderContentTop(props.topInset)} onScroll={historyHeader.onScroll} active={active() && ui.view() === 'history'} identity={selected() ? taskIdentity(selected()!) : undefined} onOpenRun={props.onOpenRun} onOpenSession={props.onOpenSession} onLoadingChange={v => setUi('historyBusy', v)} />}</Each></View></If>
  </View>;
}

/** Host owns SafeArea, nativeTabBar and navigation. Changing Host remounts the scope. */
export function ScheduledHome(props: ScheduledHomeProps) {
  return <Each of={app.connection() ? [app.connection()!] : []} key={c => JSON.stringify([c.id, c.url, c.authorizationID])}>{() => <ScopedHome {...props} />}</Each>;
}

export function ScheduledTaskDetail(props: ScheduledTaskDetailProps) {
  if (props.item) return <ScheduledTaskDetailBody {...props} item={props.item} />;
  const identity = props.identity!;
  const query = createQuery<Row>({ active: () => props.active !== false, key: () => findScheduledTask(identity) ? null : ['scheduled-task', identity.projectId, identity.taskId],
    queryFn: async ({ request }) => {
      const found = await fetchScheduledTask(request, identity);
      if (!found) throw new Error('invalid_scheduled_task');
      return found;
    },
  });
  const item = () => findScheduledTask(identity) ?? query.data();
  return <If when={!!item()} else={<NavPage title={t('sessions.scheduledTasks.dialog.title')} class="flex-1" style={settingsCanvasStyle()}><If when={query.isFetching()}><View class="items-center p-4"><LoadingIcon name="calendar-schedule" busy /></View></If></NavPage>}>
    <ScheduledTaskDetailBody {...props} item={item()!} />
  </If>;
}

function ScheduledTaskDetailBody(props: DetailActions & { item: Row }) {
  const identity = () => taskIdentity(props.item);
  const catalog = createScheduledCatalog(() => props.active !== false), currentItem = () => findScheduledTask(identity()) ?? (!catalog.loaded() || catalog.partial().includes(identity().projectId) ? props.item : undefined);
  const task = () => record(currentItem()?.task), state = () => record(task().state), exec = () => record(task().execution);
  const active = () => catalog.current() && props.active !== false && lifecycle() === 'active';
  effect(() => { const visible = active(); untracked(() => { if (visible) void catalog.revalidate(); }); });
  let dismissed = false;
  effect(() => { if (active() && catalog.loaded() && !catalog.loading() && !catalog.error() && !catalog.partial().includes(text(props.item.projectId)) && !catalog.latest(props.item) && !dismissed && props.onDeleted) { dismissed = true; untracked(() => props.onDeleted?.()); } });
  observeRuns(active, () => { void catalog.revalidate(); }, catalog.invalidate);
  const run = async () => { const i = currentItem(); if (!i) return; const target = await catalog.mutate(i, 'run'); if (target && catalog.current()) props.onOpenSession(target); };
  const project = () => app.projects().find(p => p.id === props.item.projectId);
  return <NavPage title={text(task().name) || text(record(props.item.task).name)} headerBackTitle="" overlayContent class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas}
    headerRight={<View class="flex-row items-center gap-1">
      <Button class={isDesktop() ? quiet() : navigationIconActionClass('group')} accessibilityLabel={t('mcpDropdown.actions.refreshAria')} disabled={!active() || catalog.loading()} onPress={() => { void catalog.load(); }}><Icon name="refresh" size={isDesktop() ? 15 : 17} /></Button>
       <If when={exec().kind === 'script'}><Button testID="scheduled-task-edit" class={isDesktop() ? quiet() : navigationIconActionClass('group')} disabled={!active() || !currentItem()} accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.edit')} onPress={() => { const i = currentItem(); if (i && active()) props.onEdit(i); }}><Icon name="edit" size={isDesktop() ? 16 : 20} /></Button></If>
    </View>}>
    <History detail active={active()} identity={taskIdentity(props.item)} onOpenRun={props.onOpenRun} onOpenSession={props.onOpenSession} header={<View style={{ gap: settingsPageContent().gap }}>
      <If when={!!currentItem() && catalog.current()} else={<Text class="py-4" style={{ color: token('muted-foreground') }}>{t('sessions.scheduledTasks.dialog.empty.noTasks')}</Text>}>
        <ScheduleAssistantRequest item={currentItem() ?? props.item} active={active()} disabled={catalog.busy(props.item) || !catalog.latest(props.item)} onOpen={props.onOpenSession} />
        <SettingsGroup>
          <SettingsRow layout="stacked"><View class="flex-row items-center" style={nativeDensity().settings.rowColumns}>
            <StatusIcon task={task()} active={active()} />
            <View class="flex-1 min-w-0" style={{ gap: nativeDensity().settings.rowCopy.gap }}><Text style={{ ...settingsType('label'), color: settingsPalette().label }}>{t(task().enabled ? 'sessions.scheduledTasks.dialog.taskToggle.enabled' : 'sessions.scheduledTasks.dialog.taskToggle.paused')} · {scheduledStatusLabel(state().lastStatus)}</Text><Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{scheduleSummary(task(), true)}</Text></View>
             <If when={exec().kind === 'script'}><NativeActionMenuButton testID="scheduled-task-detail-more" title={text(task().name)} class={quiet()} style={mobileIconStyle()} activeStyle={mobileIconActiveStyle()} disabled={catalog.busy(props.item) || !catalog.latest(props.item)} accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.moreAria', { taskName: text(task().name) })} items={taskMenuItems(currentItem() ?? props.item, false)} onSelect={action => { const i = catalog.latest(props.item); if (i) void runTaskMenuAction(catalog, i, action, props.onEdit, undefined, props.onOpenSession); }}><Icon name="more" size={isDesktop() ? 16 : 20} /></NativeActionMenuButton></If>
          </View></SettingsRow>
           <SettingsRow label={t('sessions.scheduledTasks.dialog.project.label')} description={project()?.path} separated><SettingsValue>{project()?.name || identity().projectId || t('sessions.scheduledTasks.script.scope.global')}</SettingsValue></SettingsRow>
          <SettingsRow label={t('sessions.scheduledTasks.dialog.nextRun.label')} separated><SettingsValue numeric>{task().enabled ? dateTime(state().nextRunAt) : '—'}</SettingsValue></SettingsRow>
           <SettingsRow label={t('sessions.scheduledTasks.dialog.lastRun.label')} separated><SettingsValue numeric>{typeof state().lastRunAt === 'number' ? dateTime(state().lastRunAt) : t('sessions.scheduledTasks.dialog.lastRun.never')}</SettingsValue></SettingsRow>
           <If when={exec().kind === 'script'}><SettingsRow separated>
            <Button class={settingsActionCompact} disabled={!catalog.latest(props.item) || catalog.busy(props.item) || task().enabled !== true || state().lastStatus === 'running'} onPress={() => { void run(); }}><Text class="text-sm font-medium" style={{ color: token('foreground') }}>{t('sessions.scheduledTasks.dialog.actions.runNow')}</Text></Button>
            <Button class={settingsActionCompact} disabled={!catalog.latest(props.item) || catalog.busy(props.item)} onPress={() => { const i = currentItem(); if (i) void catalog.mutate(i, 'toggle'); }}><Text class="text-sm font-medium" style={{ color: token('foreground') }}>{t(task().enabled ? 'sessions.scheduledTasks.dialog.actions.pause' : 'sessions.scheduledTasks.dialog.actions.resume')}</Text></Button>
           </SettingsRow></If>
        </SettingsGroup>
         <If when={exec().kind === 'script'} else={<SettingsGroup description={t('sessions.scheduledTasks.script.legacy.readOnly')}>
          <SettingsRow label={t('sessions.scheduledTasks.editor.prompt.label')} layout="stacked"><TextView markdown={text(exec().prompt)} selectable styles={nativeCodeTextViewStyles()} class="text-sm text-foreground" /></SettingsRow>
          <SettingsRow label={t('sessions.scheduledTasks.editor.model.label')} separated><SettingsValue>{[text(exec().providerID), text(exec().modelID)].filter(Boolean).join(' / ')}</SettingsValue></SettingsRow>
          <If when={!!exec().agent}><SettingsRow label={t('sessions.scheduledTasks.editor.agent.label')} separated><SettingsValue>{text(exec().agent)}</SettingsValue></SettingsRow></If>
          <If when={!!exec().variant}><SettingsRow label={t('sessions.scheduledTasks.editor.thinkingLevel.label')} separated><SettingsValue>{text(exec().variant)}</SettingsValue></SettingsRow></If>
         </SettingsGroup>}><SettingsGroup label={t('sessions.scheduledTasks.script.editor.code.label')}><ScheduleDependencyWarning dependencies={task().missingDependencies} /><ScheduleCode source={text(exec().source)} label={t('sessions.scheduledTasks.script.editor.code.label')} minRows={24} maxRows={48} /></SettingsGroup></If>
      </If>
      <View style={nativeDensity().settings.groupCaption}><Text role="header" style={{ ...settingsType('section'), color: settingsPalette().secondaryLabel }}>{t('sessions.scheduledTasks.workspace.views.history')}</Text></View>
    </View>} />
     <SettingsFeedback state={{ error: catalog.actionError, notice: catalog.notice }} />
  </NavPage>;
}
