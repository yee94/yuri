import {
  cleanup,
  computed,
  effect,
  Image,
  keymap,
  List,
  Overlay,
  reduceMotion,
  safeArea,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  windowSize,
  type ListRef,
  type TextStyle,
  type ViewStyle,
} from 'nsh';
import { Button, Input, Popover, Tooltip } from 'nsh/base';
import { Haptics } from 'nsh/mobile';
import { colorScheme, token } from './appearance-colors';
import { hasNativeConfirmation, showNativeConfirm } from './confirm-dialog';
import { bindDesktopEscapeBlocker } from './desktop-abort-escape';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DesktopSpinner,
  desktopSpringTransition,
} from './desktop-motion';
import type { DesktopSwarmCatalogController } from './desktop-swarm-controller';
import { useDesktopWindowState } from './desktop-state';
import {
  DESKTOP_GLASS_POPOVER_FADE_CLASS,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopGlassPopoverStyle,
  desktopModalBackdropStyle,
  desktopPalette,
} from './desktop-theme';
import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import { Icon } from './Icon';
import { t } from './i18n';
import { createStore } from './kit';
import { mobilePressActiveStyle, mobilePressTransition } from './mobile-press-motion';
import { NativeActionMenuButton, type NativeActionMenuItem } from './native-action-menu';
import { NativeSheet } from './native-sheet';
import { app, epoch, swarmStatus } from './state';
import type { Task, TaskAction } from './task-center-core';
import { createTaskCenterHost } from './task-center-host';
import {
  TASK_CENTER_ALL_DEVICES,
  TASK_CENTER_CATEGORIES,
  TASK_CENTER_COMPACT_NAV_BREAKPOINT,
  TASK_CENTER_NARROW_BREAKPOINT,
  TASK_CENTER_ROW_HEIGHT_NARROW,
  TASK_CENTER_ROW_HEIGHT_WIDE,
  buildTaskCenterFlatRows,
  buildTaskDetailFields,
  collectTaskDevices,
  createTaskCenterViewModel,
  createTaskLeafDistributor,
  filterTasks,
  findTaskFlatRowIndex,
  formatTaskClockOnly,
  groupTasksByDay,
  isTaskTerminal,
  isTaskUnfinished,
  measureTaskPercent,
  reconcileTaskCenterFlatRows,
  reconcileTaskDevices,
  resolveTaskCenterColors,
  resolveTaskEndPresentation,
  resolveTaskStatusLine,
  resolveTaskTriggerState,
  selectQuickTasks,
  shouldShowProgressBar,
  shouldSuppressSidebarUpdateButton,
  taskCategoryForKind,
  taskDeviceLabel,
  taskHasDetail,
  taskIconForKind,
  taskKey,
  taskTitleKeyForKind,
  type TaskCategoryId,
  type TaskCenterListItem,
  type TaskCenterPendingFocus,
  type TaskDeviceOption,
  type TaskEndTone,
} from './task-center-ui-core';

const TABULAR: TextStyle = { fontVariant: ['tabular-nums'] };
const ONE_LINE: TextStyle = { numberOfLines: 1, textOverflow: 'ellipsis' };
const FULL_OVERLAY_FILL: ViewStyle = { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 };

const RING_SIZE = 18;
const RING_RADIUS = 7;
const RING_STROKE = 1.9;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function taskProgressRingSvgDataUri(percent: number, trackColor: string, arcColor: string): string {
  const c = RING_SIZE / 2;
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const arc = clamped > 0
    ? `<circle cx="${c}" cy="${c}" r="${RING_RADIUS}" fill="none" stroke="${arcColor}" stroke-width="${RING_STROKE}" stroke-linecap="round" stroke-dasharray="${((RING_CIRCUMFERENCE * clamped) / 100).toFixed(2)} ${RING_CIRCUMFERENCE.toFixed(2)}"/>`
    : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${RING_SIZE}" height="${RING_SIZE}" viewBox="0 0 ${RING_SIZE} ${RING_SIZE}"><g transform="rotate(-90 ${c} ${c})"><circle cx="${c}" cy="${c}" r="${RING_RADIUS}" fill="none" stroke="${trackColor}" stroke-width="${RING_STROKE}"/>${arc}</g></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

type TaskCenterHostHandle = ReturnType<typeof createTaskCenterHost>;
type TaskLeafDistributor = ReturnType<typeof createTaskLeafDistributor>;

function createReactiveViewModel() {
  const vm = createTaskCenterViewModel();
  const rev = signal(0);
  cleanup(vm.subscribe(() => rev.set(rev() + 1)));
  return {
    vm,
    mode: () => { void rev(); return vm.mode(); },
    full: () => { void rev(); return vm.full(); },
    category: () => { void rev(); return vm.category(); },
    device: () => { void rev(); return vm.device(); },
    query: () => { void rev(); return vm.query(); },
    pendingFocus: () => { void rev(); return vm.pendingFocus(); },
    expandedKeys: () => { void rev(); return vm.expandedKeys(); },
    isExpanded: (key: string) => { void rev(); return vm.isExpanded(key); },
  };
}

function useIdentityReset(vm: ReturnType<typeof createTaskCenterViewModel>) {
  const identityKey = computed(() => {
    const conn = app.connection();
    const swarm = swarmStatus();
    return JSON.stringify([conn?.id ?? '', epoch(), swarm.self?.instanceId ?? '', swarm.connected]);
  });
  let lastIdentity = untracked(identityKey);
  effect(() => {
    const next = identityKey();
    if (next === lastIdentity) return;
    lastIdentity = next;
    untracked(() => vm.resetForIdentity());
  });
}

function toneColor(tone: TaskEndTone, dark: boolean): string {
  const c = resolveTaskCenterColors(dark);
  switch (tone) {
    case 'working': return c.working;
    case 'syncing': return c.syncing;
    case 'complete': return c.complete;
    case 'held': return c.held;
    case 'lost': return c.lost;
    case 'failed': return c.failed;
  }
}

function surfacePalette(desktop: boolean) {
  if (desktop) {
    const p = desktopPalette();
    return {
      dark: p.dark,
      fg: p.foreground,
      muted: p.mutedForeground,
      subtle: desktopColorWithAlpha(p.foreground, p.dark ? 0.62 : 0.60),
      shellBg: p.dark ? '#19191b' : p.sidebar,
      boardBg: p.dark ? '#212123' : p.background,
      border: p.border,
      divider: desktopGlassDividerColor(),
      hover: desktopGlassHoverFill(),
      active: desktopGlassActiveFill(),
      inset: desktopGlassInsetFill(),
      rowHover: desktopColorWithAlpha(p.foreground, p.dark ? 0.03 : 0.03),
      tabIndicator: p.dark ? '#ebebec' : p.foreground,
    };
  }
  const dark = colorScheme() === 'dark';
  const fg = String(token('foreground'));
  const muted = String(token('muted-foreground'));
  const bg = String(token('background'));
  const card = String(token('card'));
  const border = String(token('border'));
  return {
    dark,
    fg,
    muted,
    subtle: muted,
    shellBg: bg,
    boardBg: bg,
    border,
    divider: dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.08)',
    hover: dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(15, 23, 42, 0.05)',
    active: dark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(15, 23, 42, 0.08)',
    inset: dark ? 'rgba(255, 255, 255, 0.07)' : card,
    rowHover: dark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(15, 23, 42, 0.03)',
    tabIndicator: fg,
  };
}

function TaskProgressTrack(props: { percent: number; height: number; dark: boolean; marginTop?: number; marginBottom?: number }) {
  const colors = () => resolveTaskCenterColors(props.dark);
  return (
    <View
      accessible={false}
      style={{
        height: props.height,
        borderRadius: 8,
        backgroundColor: colors().trackBg,
        overflow: 'hidden',
        marginTop: props.marginTop ?? 0,
        marginBottom: props.marginBottom ?? 0,
      }}
    >
      <View
        style={{
          height: '100%',
          width: `${Math.max(0, Math.min(100, props.percent))}%`,
          borderRadius: 8,
          backgroundColor: colors().trackFill,
        }}
      />
    </View>
  );
}

function TaskEnd(props: {
  task: () => Task;
  compact?: boolean;
  narrow?: boolean;
  dark: () => boolean;
  onCommand: (task: Task, action: TaskAction) => void;
}) {
  const pres = computed(() => resolveTaskEndPresentation(props.task(), props.compact === true));
  const colors = () => resolveTaskCenterColors(props.dark());
  const titleText = () => t(taskTitleKeyForKind(props.task().kind, props.task().detail));

  return (
    <If
      when={pres().kind === 'retry'}
      else={() => {
        const statePres = () => pres() as Extract<ReturnType<typeof resolveTaskEndPresentation>, { kind: 'state' }>;
        const color = () => toneColor(statePres().tone, props.dark());
        const label = () => {
          const cur = statePres();
          return cur.textKind === 'percent' && cur.percent !== undefined ? `${cur.percent}%` : t(cur.stateKey);
        };
        const hideHeldGlyph = () => props.narrow === true && statePres().tone === 'held';
        return (
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: props.narrow ? 4 : 6,
              flexShrink: 0,
            }}
          >
            <If when={!hideHeldGlyph()}>
              <If
                when={statePres().spinDurationMs !== null && !reduceMotion()}
                else={<Icon name={statePres().icon} size={props.narrow ? 13 : 15} color={color()} />}
              >
                <DesktopSpinner
                  name={statePres().icon}
                  size={props.narrow ? 13 : 15}
                  color={color()}
                  durationMs={statePres().spinDurationMs ?? 1650}
                />
              </If>
            </If>
            <Text style={{ fontSize: props.narrow ? 11 : 12, color: color(), ...TABULAR, ...ONE_LINE }}>
              {label()}
            </Text>
            <If when={statePres().pauseAction !== null}>
              <Button
                testID={`task-center-pause-${props.task().id}`}
                accessibilityLabel={
                  statePres().pauseAction === 'resume'
                    ? t('taskCenter.action.resume')
                    : t('taskCenter.action.pause')
                }
                style={{
                  width: props.narrow ? 28 : 24,
                  height: props.narrow ? 28 : 24,
                  borderRadius: 6,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                onPress={() => {
                  const action = statePres().pauseAction;
                  if (action) props.onCommand(props.task(), action);
                }}
              >
                <Icon
                  name={statePres().pauseAction === 'resume' ? 'play' : 'pause'}
                  size={13}
                  color={color()}
                />
              </Button>
            </If>
          </View>
        );
      }}
    >
      <Button
        testID={`task-center-retry-${props.task().id}`}
        accessibilityLabel={t('taskCenter.action.retryAria', { title: titleText() })}
        style={{
          height: props.narrow ? 32 : 27,
          paddingHorizontal: props.narrow ? 8 : 6,
          borderRadius: 6,
          backgroundColor: colors().retryBg,
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
          ...DESKTOP_BTN_TRANSITION,
        }}
        hoverStyle={{ backgroundColor: colors().retryHoverBg }}
        activeStyle={{ backgroundColor: colors().retryHoverBg }}
        onPress={() => props.onCommand(props.task(), 'retry')}
      >
        <Text style={{ fontSize: 12, fontWeight: '500', color: colors().retryText, lineHeight: 14 }}>
          {t('taskCenter.action.retry')}
        </Text>
      </Button>
    </If>
  );
}

function QuickJobRow(props: {
  task: () => Task;
  dark: () => boolean;
  fg: () => string;
  muted: () => string;
  onInspect: (task: Task) => void;
  onCommand: (task: Task, action: TaskAction) => void;
}) {
  const colors = () => resolveTaskCenterColors(props.dark());
  const localLabel = () => t('taskCenter.device.local');
  const title = () => t(taskTitleKeyForKind(props.task().kind, props.task().detail));
  const device = () => taskDeviceLabel(props.task(), localLabel());
  const statusInfo = computed(() => resolveTaskStatusLine(props.task(), { t, localLabel: localLabel(), nowMs: Date.now() }));
  const showBar = computed(() => shouldShowProgressBar(props.task()));
  const pct = computed(() => measureTaskPercent(props.task()) ?? 0);

  return (
    <View testID={`task-center-quick-row-${props.task().id}`} style={{ paddingTop: 11, paddingBottom: 12 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 28, gap: 8 }}>
        <Button
          testID={`task-center-quick-open-${props.task().id}`}
          accessibilityLabel={title()}
          style={{
            flex: 1,
            minWidth: 0,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            paddingVertical: 3,
            borderRadius: 6,
            ...DESKTOP_BTN_TRANSITION,
          }}
          hoverStyle={{ opacity: 0.9 }}
          onPress={() => props.onInspect(props.task())}
        >
          <Icon name={taskIconForKind(props.task().kind)} size={16} color={props.fg()} />
          <Text style={{ fontSize: 13, fontWeight: '500', color: props.fg(), flexShrink: 1, ...ONE_LINE }}>
            {title()}
          </Text>
          <Icon name="arrow-right-s" size={13} color={props.muted()} />
        </Button>
        <TaskEnd task={props.task} compact dark={props.dark} onCommand={props.onCommand} />
      </View>

      <If when={showBar()}>
        <TaskProgressTrack percent={pct()} height={4} dark={props.dark()} marginTop={7} marginBottom={7} />
      </If>

      <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: showBar() ? 0 : 2, gap: 4 }}>
        <Text style={{ fontSize: 12, color: props.muted(), ...ONE_LINE }}>{device()}</Text>
        <Text style={{ fontSize: 12, color: props.muted() }}>·</Text>
        <Text
          style={{
            fontSize: 12,
            color: statusInfo().isError ? colors().failedCopy : props.muted(),
            flex: 1,
            minWidth: 0,
            ...ONE_LINE,
          }}
        >
          {statusInfo().text}
        </Text>
      </View>
    </View>
  );
}

function TaskCenterRowLeaf(props: {
  rowTaskKey: string;
  leafStore: TaskLeafDistributor;
  narrow: () => boolean;
  desktop: boolean;
  expanded: () => boolean;
  onToggleExpand: (key: string) => void;
  onCommand: (task: Task, action: TaskAction) => void;
  onRequestStop: (task: Task) => void;
}) {
  const leafTask = signal<Task | undefined>(props.leafStore.get(props.rowTaskKey));
  cleanup(props.leafStore.subscribe(props.rowTaskKey, next => leafTask.set(next)));
  return (
    <If when={!!leafTask()}>
      <TaskCenterRow
        task={() => leafTask()!}
        narrow={props.narrow}
        desktop={props.desktop}
        expanded={props.expanded}
        onToggleExpand={props.onToggleExpand}
        onCommand={props.onCommand}
        onRequestStop={props.onRequestStop}
      />
    </If>
  );
}

function TaskCenterRow(props: {
  task: () => Task;
  narrow: () => boolean;
  desktop: boolean;
  expanded: () => boolean;
  onToggleExpand: (key: string) => void;
  onCommand: (task: Task, action: TaskAction) => void;
  onRequestStop: (task: Task) => void;
}) {
  const [rowState, setRowState] = createStore({ hovered: false, focused: false });
  const pal = () => surfacePalette(props.desktop);
  const colors = () => resolveTaskCenterColors(pal().dark);
  const key = () => taskKey(props.task());
  const localLabel = () => t('taskCenter.device.local');
  const title = () => t(taskTitleKeyForKind(props.task().kind, props.task().detail));
  const device = () => taskDeviceLabel(props.task(), localLabel());
  const statusInfo = computed(() =>
    resolveTaskStatusLine(props.task(), { t, localLabel: localLabel(), nowMs: Date.now() }),
  );
  const showBar = computed(() => shouldShowProgressBar(props.task()));
  const pct = computed(() => measureTaskPercent(props.task()) ?? 0);
  const detailFields = computed(() => buildTaskDetailFields(props.task(), { t, nowMs: Date.now() }));
  const canCancel = computed(() => !isTaskTerminal(props.task()) && props.task().actions.includes('cancel'));
  const hasDetail = computed(() => taskHasDetail(props.task(), { t, nowMs: Date.now() }));
  const secondaryMeta = computed(() => {
    const task = props.task();
    if (task.state === 'completed' && !task.detail?.sessionTitle && task.updatedAt > 0) {
      return formatTaskClockOnly(task.updatedAt);
    }
    return '';
  });

  const glyphSize = () => (props.narrow() ? 17 : 20);
  const gapSize = () => (props.narrow() ? 9 : 12);
  const indentLeft = () => glyphSize() + gapSize();
  const rowHeight = () => (props.narrow() ? TASK_CENTER_ROW_HEIGHT_NARROW : TASK_CENTER_ROW_HEIGHT_WIDE);
  const useOverflowDisclosure = () => props.desktop && !props.narrow();
  const disclosureVisible = () => hasDetail() && (rowState.hovered() || rowState.focused());
  const rowBleed = () => (useOverflowDisclosure() ? 18 : 10);

  const handleRowPress = () => {
    if (!hasDetail()) return;
    if (!props.desktop) Haptics.impact('light');
    props.onToggleExpand(key());
  };

  const mainRowContent = () => (
    <If
      when={props.narrow()}
      else={
        /* Wide desktop/tablet row: fixed 72px height, aligned columns, zero-column hover overflow chevron */
        <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', height: '100%', gap: gapSize() }}>
          <View style={{ width: glyphSize(), height: glyphSize(), alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            <Icon name={taskIconForKind(props.task().kind)} size={glyphSize()} color={colors().iconMuted} />
          </View>

          <View style={{ flex: 1.25, minWidth: 110, justifyContent: 'center' }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, minWidth: 0 }}>
              <Text style={{ fontSize: 13.5, fontWeight: '500', color: pal().fg, flexShrink: 1, ...ONE_LINE }}>
                {title()}
              </Text>
              <If when={!useOverflowDisclosure() && hasDetail()}>
                <Icon
                  name={props.expanded() ? 'arrow-down-s' : 'arrow-right-s'}
                  size={13}
                  color={colors().disclosure}
                />
              </If>
            </View>
            <Text style={{ fontSize: 12, color: pal().muted, marginTop: 4, lineHeight: 17, ...ONE_LINE }}>
              {secondaryMeta() ? `${device()} · ${secondaryMeta()}` : device()}
            </Text>
          </View>

          <View style={{ flex: 1, minWidth: 130, paddingHorizontal: 6, justifyContent: 'center' }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
              <Text
                style={{
                  fontSize: 12,
                  color: statusInfo().isError ? colors().failedCopy : pal().subtle,
                  flex: 1,
                  minWidth: 0,
                  ...ONE_LINE,
                }}
              >
                {statusInfo().text}
              </Text>
              <If when={showBar()}>
                <Text style={{ fontSize: 12, color: pal().subtle, flexShrink: 0, ...TABULAR }}>
                  {`${pct()}%`}
                </Text>
              </If>
            </View>
            <If when={showBar()}>
              <TaskProgressTrack percent={pct()} height={3} dark={pal().dark} marginTop={7} />
            </If>
          </View>
        </View>
      }
    >
      {/* Narrow / mobile row: fixed 92px height, 2-row stacked layout, persistent inline chevron */}
      <View style={{ flex: 1, minWidth: 0, justifyContent: 'center', height: '100%', gap: 4 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: gapSize(), minHeight: 40 }}>
          <View style={{ width: glyphSize(), height: glyphSize(), alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            <Icon name={taskIconForKind(props.task().kind)} size={glyphSize()} color={colors().iconMuted} />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, minWidth: 0 }}>
              <Text style={{ fontSize: 13, fontWeight: '500', color: pal().fg, flexShrink: 1, ...ONE_LINE }}>
                {title()}
              </Text>
              <If when={hasDetail()}>
                <Icon
                  name={props.expanded() ? 'arrow-down-s' : 'arrow-right-s'}
                  size={13}
                  color={colors().disclosure}
                />
              </If>
            </View>
            <Text style={{ fontSize: 11, color: pal().muted, marginTop: 3, ...ONE_LINE }}>
              {secondaryMeta() ? `${device()} · ${secondaryMeta()}` : device()}
            </Text>
          </View>
        </View>

        <View style={{ paddingLeft: indentLeft(), minHeight: 24, justifyContent: 'center' }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <Text
              style={{
                fontSize: 11,
                color: statusInfo().isError ? colors().failedCopy : pal().subtle,
                flex: 1,
                minWidth: 0,
                ...ONE_LINE,
              }}
            >
              {statusInfo().text}
            </Text>
            <If when={showBar()}>
              <Text style={{ fontSize: 11, color: pal().subtle, flexShrink: 0, ...TABULAR }}>
                {`${pct()}%`}
              </Text>
            </If>
          </View>
          <If when={showBar()}>
            <TaskProgressTrack percent={pct()} height={3} dark={pal().dark} marginTop={6} />
          </If>
        </View>
      </View>
    </If>
  );

  return (
    <View
      testID={`task-center-row-${props.task().id}`}
      style={{
        position: 'relative',
        marginHorizontal: -rowBleed(),
        paddingHorizontal: rowBleed(),
        borderRadius: 10,
        backgroundColor: !props.expanded() && rowState.hovered() ? pal().rowHover : 'transparent',
      }}
      onMouseEnter={props.desktop ? () => setRowState('hovered', true) : undefined}
      onMouseLeave={props.desktop ? () => setRowState('hovered', false) : undefined}
    >
      <View
        style={{
          height: rowHeight(),
          flexDirection: 'row',
          alignItems: props.narrow() ? 'flex-start' : 'center',
          gap: props.narrow() ? 4 : 8,
          position: 'relative',
        }}
      >
        <If when={useOverflowDisclosure() && hasDetail()}>
          <View
            accessible={false}
            style={{
              position: 'absolute',
              left: -17,
              top: 0,
              bottom: 0,
              width: 17,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: disclosureVisible() ? 1 : 0,
              pointerEvents: 'none',
            }}
          >
            <Icon
              name={props.expanded() ? 'arrow-down-s' : 'arrow-right-s'}
              size={13}
              color={colors().disclosure}
            />
          </View>
        </If>

        <If
          when={hasDetail()}
          else={<View style={{ flex: 1, minWidth: 0, height: '100%' }}>{mainRowContent()}</View>}
        >
          <Button
            testID={`task-center-row-toggle-${props.task().id}`}
            accessibilityLabel={title()}
            accessibilityState={{ expanded: props.expanded() }}
            style={{ flex: 1, minWidth: 0, height: '100%', alignItems: 'stretch', justifyContent: 'center' }}
            onFocusIn={props.desktop ? () => setRowState('focused', true) : undefined}
            onFocusOut={props.desktop ? () => setRowState('focused', false) : undefined}
            onPress={handleRowPress}
          >
            {mainRowContent()}
          </Button>
        </If>

        <View
          style={{
            width: props.narrow() ? 84 : 94,
            height: 32,
            marginTop: props.narrow() ? 14 : 0,
            alignItems: 'flex-end',
            justifyContent: 'center',
            flexShrink: 0,
          }}
        >
          <TaskEnd
            task={props.task}
            narrow={props.narrow()}
            dark={() => pal().dark}
            onCommand={props.onCommand}
          />
        </View>
      </View>

      {/* Single-layer borderless inline detail directly under the title left edge */}
      <If when={props.expanded() && hasDetail()}>
        <View
          testID={`task-center-detail-${props.task().id}`}
          style={{
            flexDirection: 'row',
            flexWrap: 'wrap',
            alignItems: 'center',
            paddingLeft: indentLeft(),
            paddingBottom: 14,
            columnGap: props.narrow() ? 14 : 24,
            rowGap: 6,
          }}
        >
          <Each of={detailFields()} key={field => field.label}>
            {field => (
              <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8, maxWidth: '100%', flexShrink: 1 }}>
                <Text style={{ fontSize: 12, color: pal().muted, flexShrink: 0 }}>{field().label}</Text>
                <Text style={{ fontSize: 12, color: pal().fg, flexShrink: 1, ...TABULAR }}>{field().value}</Text>
              </View>
            )}
          </Each>
          <If when={canCancel()}>
            <Button
              testID={`task-center-stop-${props.task().id}`}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 5,
                paddingVertical: 2,
                borderRadius: 6,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ opacity: 0.85 }}
              onPress={() => props.onRequestStop(props.task())}
            >
              <Icon name="stop-circle" size={14} color={pal().subtle} />
              <Text style={{ fontSize: 12, color: pal().subtle }}>
                {props.task().kind === 'memory-backfill'
                  ? t('taskCenter.action.stopBackfill')
                  : t('taskCenter.action.cancel')}
              </Text>
            </Button>
          </If>
        </View>
      </If>
    </View>
  );
}

export function TaskCenterSurface(props: {
  tasks: () => readonly Task[];
  desktop: boolean;
  sheet?: boolean;
  full?: () => boolean;
  category: () => TaskCategoryId;
  device: () => string;
  query: () => string;
  pendingFocus?: () => TaskCenterPendingFocus | null;
  onConsumePendingFocus?: (nonce: number) => void;
  isExpanded: (key: string) => boolean;
  expandedKeys: () => ReadonlySet<string>;
  scrollTop: () => number;
  onScrollTopChange: (y: number) => void;
  onSelectCategory: (cat: TaskCategoryId) => void;
  onSelectDevice: (device: string) => void;
  onQueryChange: (q: string) => void;
  onClearFilters: () => void;
  onToggleRowExpanded: (key: string) => void;
  onCollapseAllDetails: () => void;
  onToggleFull?: () => void;
  onShrink?: () => void;
  onClose: () => void;
  onCommand: (task: Task, action: TaskAction) => void;
}) {
  const measuredWidth = signal(props.desktop ? 980 : windowSize().width);
  const pal = () => surfacePalette(props.desktop);
  const compactNav = () => props.sheet === true || measuredWidth() <= TASK_CENTER_COMPACT_NAV_BREAKPOINT;
  const narrow = () => measuredWidth() <= TASK_CENTER_NARROW_BREAKPOINT;
  const pad = () => (narrow() ? 14 : 22);
  const localLabel = () => t('taskCenter.device.local');

  // Leaf-level task distributor: only the changed row's signal updates on progress ticks.
  const leafStore = createTaskLeafDistributor();
  leafStore.sync(untracked(props.tasks));
  effect(() => {
    leafStore.sync(props.tasks());
  });

  const listRefSig = signal<ListRef | null>(null);
  let restoredInitialOffset = false;

  let cachedDevices: readonly TaskDeviceOption[] = [];
  const devices = computed(() => {
    const next = collectTaskDevices(props.tasks(), localLabel());
    cachedDevices = reconcileTaskDevices(cachedDevices, next);
    return cachedDevices;
  });

  const visibleTasks = computed(() =>
    filterTasks(props.tasks(), {
      category: props.category(),
      device: props.device(),
      query: props.query(),
      localLabel: localLabel(),
      resolveTitle: k => t(k),
      resolveCategoryLabel: k => t(k),
    }),
  );

  let cachedFlatRows: readonly TaskCenterListItem[] = [];
  const flatRows = computed(() => {
    const groups = groupTasksByDay(visibleTasks(), Date.now(), {
      today: t('taskCenter.day.today'),
      yesterday: t('taskCenter.day.yesterday'),
    });
    const next = buildTaskCenterFlatRows(groups);
    cachedFlatRows = reconcileTaskCenterFlatRows(cachedFlatRows, next);
    return cachedFlatRows;
  });

  // Compute initialScrollIndex once before first frame when entering from quick view.
  const initialFocus = untracked(() => props.pendingFocus?.() ?? null);
  const initialTargetIndex = initialFocus
    ? (() => {
        const idx = findTaskFlatRowIndex(untracked(flatRows), initialFocus.key);
        return idx >= 0 ? idx : undefined;
      })()
    : undefined;

  // One-shot programmatic scroll to target row; depends ONLY on pendingFocus nonce & list mount,
  // never on task progress updates.
  effect(() => {
    const target = props.pendingFocus?.() ?? null;
    const ref = listRefSig();
    if (!target || !ref) return;
    untracked(() => {
      const idx = findTaskFlatRowIndex(flatRows(), target.key);
      if (idx >= 0) {
        ref.scrollToIndex({ index: idx, viewPosition: 0, animated: false });
      }
      props.onConsumePendingFocus?.(target.nonce);
    });
  });

  const unfinishedVisibleCount = computed(() => visibleTasks().filter(isTaskUnfinished).length);
  const anyVisibleExpanded = computed(() => {
    const nowMs = Date.now();
    return visibleTasks().some(item => props.isExpanded(taskKey(item)) && taskHasDetail(item, { t, nowMs }));
  });
  const activeCategoryDef = computed(
    () => TASK_CENTER_CATEGORIES.find(c => c.id === props.category()) ?? TASK_CENTER_CATEGORIES[0]!,
  );
  const categoryMenuItems = computed((): NativeActionMenuItem[] =>
    TASK_CENTER_CATEGORIES.map(c => ({
      id: c.id,
      label: `${t(c.labelKey)} (${props.tasks().filter(item => c.id === 'all' || taskCategoryForKind(item.kind) === c.id).length})`,
      icon: c.icon,
    })),
  );

  // Keep selected device valid if devices disappear after sync/disconnect.
  effect(() => {
    const current = props.device();
    if (current === TASK_CENTER_ALL_DEVICES) return;
    const valid = devices().some(d => d.id === current);
    if (!valid) untracked(() => props.onSelectDevice(TASK_CENTER_ALL_DEVICES));
  });

  const resetScrollTop = () => {
    props.onScrollTopChange(0);
    listRefSig()?.scrollToOffset({ offset: 0, animated: false });
  };

  const handleRequestStop = async (task: Task) => {
    const res = await showNativeConfirm({
      title: t('taskCenter.confirmStop.title'),
      description: t('taskCenter.confirmStop.description'),
      actions: [
        { id: 'cancel', label: t('taskCenter.confirmStop.cancel'), role: 'cancel' },
        { id: 'confirm', label: t('taskCenter.confirmStop.confirm'), role: 'destructive' },
      ],
    });
    if (res.action === 'confirm') {
      props.onCommand(task, 'cancel');
    }
  };

  return (
    <View
      testID="task-center-surface"
      class="flex-1 flex-col min-h-0"
      style={{ backgroundColor: pal().shellBg }}
      onLayout={e => {
        const w = Math.round(e.bounds.size.width);
        if (w > 0 && Math.abs(w - measuredWidth()) >= 2) measuredWidth.set(w);
      }}
    >
      {/* Caption bar */}
      <View
        style={{
          height: narrow() ? 43 : 48,
          paddingHorizontal: narrow() ? 10 : 14,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexShrink: 0,
        }}
      >
        <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', minWidth: 0 }}>
          <If
            when={compactNav()}
            else={
              <Text style={{ fontSize: 12, color: pal().muted, paddingLeft: 4 }}>
                Yuri
              </Text>
            }
          >
            <NativeActionMenuButton
              testID="task-center-category-picker"
              title={t('taskCenter.categoryLabel')}
              accessibilityLabel={t('taskCenter.categoryLabel')}
              items={categoryMenuItems()}
              placement="bottom"
              align="start"
              style={{
                height: 30,
                paddingHorizontal: 8,
                borderRadius: 8,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 5,
              }}
              hoverStyle={{ backgroundColor: pal().hover }}
              onSelect={id => {
                props.onSelectCategory(id as TaskCategoryId);
                resetScrollTop();
              }}
            >
              <Icon name="equalizer-2" size={14} color={pal().muted} />
              <Text style={{ fontSize: 12, fontWeight: '500', color: pal().fg, ...ONE_LINE }}>
                {t(activeCategoryDef().labelKey)}
              </Text>
              <Icon name="arrow-down-s" size={12} color={pal().muted} />
            </NativeActionMenuButton>
          </If>
        </View>

        <Text role="header" style={{ fontSize: narrow() ? 13 : 14, fontWeight: '600', color: pal().fg }}>
          {t('taskCenter.title')}
        </Text>

        <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 2 }}>
          <If when={props.desktop && !compactNav() && !!props.onToggleFull}>
            <Button
              testID="task-center-toggle-full"
              tooltip={<Tooltip><Text>{t('taskCenter.toggleSizeAria')}</Text></Tooltip>}
              accessibilityLabel={t('taskCenter.toggleSizeAria')}
              style={{ width: 28, height: 28, borderRadius: 7, alignItems: 'center', justifyContent: 'center', ...DESKTOP_BTN_TRANSITION }}
              hoverStyle={{ backgroundColor: pal().hover }}
              onPress={() => props.onToggleFull?.()}
            >
              <Icon name={props.full?.() ? 'fullscreen-exit' : 'fullscreen'} size={15} color={pal().muted} />
            </Button>
          </If>
          <If when={props.desktop && !!props.onShrink}>
            <Button
              testID="task-center-shrink"
              tooltip={<Tooltip><Text>{t('taskCenter.shrinkAria')}</Text></Tooltip>}
              accessibilityLabel={t('taskCenter.shrinkAria')}
              style={{ width: 28, height: 28, borderRadius: 7, alignItems: 'center', justifyContent: 'center', ...DESKTOP_BTN_TRANSITION }}
              hoverStyle={{ backgroundColor: pal().hover }}
              onPress={() => props.onShrink?.()}
            >
              <Icon name="collapse-diagonal" size={15} color={pal().muted} />
            </Button>
          </If>
          <Button
            testID="task-center-close"
            tooltip={<Tooltip><Text>{t('taskCenter.closeAria')}</Text></Tooltip>}
            accessibilityLabel={t('taskCenter.closeAria')}
            style={{ width: 28, height: 28, borderRadius: 7, alignItems: 'center', justifyContent: 'center', ...DESKTOP_BTN_TRANSITION }}
            hoverStyle={{ backgroundColor: pal().hover }}
            onPress={props.onClose}
          >
            <Icon name="close" size={17} color={pal().muted} />
          </Button>
        </View>
      </View>

      {/* Main work region: optional left category nav + right board */}
      <View style={{ flex: 1, minHeight: 0, flexDirection: 'row' }}>
        <If when={!compactNav()}>
          <View
            testID="task-center-nav"
            style={{
              width: 184,
              flexShrink: 0,
              paddingHorizontal: 10,
              paddingVertical: 14,
              gap: 3,
            }}
          >
            <Each of={TASK_CENTER_CATEGORIES} key={c => c.id}>
              {(cat, idx) => {
                const selected = () => props.category() === cat().id;
                const count = computed(() =>
                  props.tasks().filter(item => cat().id === 'all' || taskCategoryForKind(item.kind) === cat().id).length,
                );
                return (
                  <Button
                    testID={`task-center-cat-${cat().id}`}
                    accessibilityState={{ selected: selected() }}
                    style={{
                      height: 36,
                      paddingHorizontal: 12,
                      borderRadius: 8,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 10,
                      marginBottom: idx() === 0 ? 14 : 0,
                      backgroundColor: selected() ? pal().active : 'transparent',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={selected() ? undefined : { backgroundColor: pal().hover }}
                    onPress={() => {
                      props.onSelectCategory(cat().id);
                      resetScrollTop();
                    }}
                  >
                    <Icon name={cat().icon} size={16} color={selected() ? pal().fg : pal().muted} />
                    <Text
                      style={{
                        flex: 1,
                        fontSize: 13,
                        fontWeight: selected() ? '500' : '400',
                        color: selected() ? pal().fg : pal().subtle,
                        ...ONE_LINE,
                      }}
                    >
                      {t(cat().labelKey)}
                    </Text>
                    <Text style={{ fontSize: 12, color: pal().muted, ...TABULAR }}>{String(count())}</Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>

        {/* Right task board */}
        <View
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            backgroundColor: pal().boardBg,
            borderTopLeftRadius: compactNav() ? 0 : 16,
            overflow: 'hidden',
            flexDirection: 'column',
          }}
        >
          {/* Top toolbar: device tabs (when >1 devices) + search */}
          <View
            style={{
              paddingHorizontal: pad(),
              minHeight: narrow() ? 0 : 51,
              borderBottomWidth: 0.5,
              borderBottomColor: pal().divider,
              flexDirection: narrow() ? 'column' : 'row',
              alignItems: narrow() ? 'stretch' : 'center',
              gap: narrow() ? 6 : 12,
              paddingTop: narrow() && devices().length <= 2 ? 8 : 0,
              paddingBottom: narrow() ? 8 : 0,
              flexShrink: 0,
            }}
          >
            <If
              when={devices().length > 2}
              else={
                <If when={!narrow()}>
                  <Text style={{ flex: 1, fontSize: 13, fontWeight: '600', color: pal().fg }}>
                    {t(activeCategoryDef().labelKey)}
                  </Text>
                </If>
              }
            >
              <Scroll
                horizontal
                scrollbar={false}
                style={{ flex: narrow() ? undefined : 1, minWidth: 0 }}
                contentStyle={{ flexDirection: 'row', alignItems: 'center', gap: narrow() ? 14 : 18 }}
              >
                <Each of={devices()} key={d => d.id}>
                  {dev => {
                    const selected = () => props.device() === dev().id;
                    const label = () =>
                      dev().id === TASK_CENTER_ALL_DEVICES ? t('taskCenter.device.all') : dev().label;
                    return (
                      <Button
                        testID={`task-center-device-${dev().id}`}
                        accessibilityState={{ selected: selected() }}
                        style={{
                          height: narrow() ? 38 : 49,
                          justifyContent: 'center',
                          position: 'relative',
                        }}
                        onPress={() => {
                          props.onSelectDevice(dev().id);
                          resetScrollTop();
                        }}
                      >
                        <Text
                          style={{
                            fontSize: narrow() ? 12 : 13,
                            fontWeight: selected() ? '600' : '400',
                            color: selected() ? pal().fg : pal().muted,
                          }}
                        >
                          {label()}
                        </Text>
                        <If when={selected()}>
                          <View
                            style={{
                              position: 'absolute',
                              left: 0,
                              right: 0,
                              bottom: 0,
                              height: 2,
                              borderRadius: 2,
                              backgroundColor: pal().tabIndicator,
                            }}
                          />
                        </If>
                      </Button>
                    );
                  }}
                </Each>
              </Scroll>
            </If>

            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                height: 30,
                paddingHorizontal: 9,
                borderRadius: 9,
                backgroundColor: pal().inset,
                width: narrow() ? '100%' : 172,
                flexShrink: 0,
              }}
            >
              <Icon name="search" size={14} color={pal().muted} />
              <Input
                testID="task-center-search"
                value={props.query()}
                placeholder={t('taskCenter.search.placeholder')}
                accessibilityLabel={t('taskCenter.search.placeholder')}
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: 28,
                  fontSize: 12,
                  color: pal().fg,
                  backgroundColor: 'transparent',
                  borderWidth: 0,
                  paddingHorizontal: 0,
                }}
                onChange={e => {
                  props.onQueryChange(e.value);
                  resetScrollTop();
                }}
              />
              <If when={props.query().length > 0}>
                <Button
                  testID="task-center-search-clear"
                  accessibilityLabel={t('taskCenter.search.clearAria')}
                  style={{ width: 20, height: 20, borderRadius: 4, alignItems: 'center', justifyContent: 'center' }}
                  onPress={() => {
                    props.onQueryChange('');
                    resetScrollTop();
                  }}
                >
                  <Icon name="close" size={13} color={pal().muted} />
                </Button>
              </If>
            </View>
          </View>

          {/* Virtualized task list grouped by day, no horizontal dividers */}
          <List
            testID="task-center-list"
            ref={node => {
              listRefSig.set(node ?? null);
              if (node && !restoredInitialOffset) {
                restoredInitialOffset = true;
                const saved = props.scrollTop();
                if (saved > 0 && !untracked(() => props.pendingFocus?.())) {
                  node.scrollToOffset({ offset: saved, animated: false });
                }
              }
            }}
            class="flex-1"
            each={flatRows()}
            keyExtractor={item => item.key}
            estimatedItemSize={narrow() ? TASK_CENTER_ROW_HEIGHT_NARROW : TASK_CENTER_ROW_HEIGHT_WIDE}
            initialScrollIndex={initialTargetIndex}
            contentStyle={{
              paddingHorizontal: pad(),
              paddingBottom: 16,
            }}
            onScroll={e => props.onScrollTopChange(e.offset.y)}
            empty={
              <View style={{ alignItems: 'center', justifyContent: 'center', paddingVertical: 48, gap: 12 }}>
                <Text style={{ fontSize: 13, color: pal().muted }}>
                  {props.tasks().length === 0 ? t('taskCenter.empty.noTasks') : t('taskCenter.empty.title')}
                </Text>
                <If when={props.tasks().length > 0}>
                  <Button
                    testID="task-center-clear-filters"
                    style={{
                      height: 30,
                      paddingHorizontal: 14,
                      borderRadius: 8,
                      backgroundColor: pal().inset,
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                    hoverStyle={{ backgroundColor: pal().hover }}
                    onPress={() => {
                      props.onClearFilters();
                      resetScrollTop();
                    }}
                  >
                    <Text style={{ fontSize: 12, color: pal().fg }}>{t('taskCenter.empty.clearFilters')}</Text>
                  </Button>
                </If>
              </View>
            }
          >
            {entry => <Each of={[entry()]} key={item => item.key}>{item => {
              // Native lists recycle cells. Bind subscriptions to the current row identity.
              const row = item();
              if (row.kind === 'day') {
                return (
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '500',
                      color: pal().muted,
                      paddingTop: narrow() ? 14 : 18,
                      paddingBottom: 3,
                    }}
                  >
                    {row.label}
                  </Text>
                );
              }
              return (
                <TaskCenterRowLeaf
                  rowTaskKey={row.taskKey}
                  leafStore={leafStore}
                  narrow={narrow}
                  desktop={props.desktop}
                  expanded={() => props.isExpanded(row.taskKey)}
                  onToggleExpand={props.onToggleRowExpanded}
                  onCommand={props.onCommand}
                  onRequestStop={task => {
                    void handleRequestStop(task);
                  }}
                />
              );
            }}</Each>}
          </List>

          {/* Footer status bar */}
          <View
            style={{
              minHeight: 42,
              paddingHorizontal: pad(),
              paddingTop: 8,
              paddingBottom: props.sheet ? Math.max(10, safeArea().bottom) : 8,
              borderTopWidth: 0.5,
              borderTopColor: pal().divider,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexShrink: 0,
            }}
          >
            <Text style={{ fontSize: narrow() ? 11 : 11.5, color: pal().muted, ...TABULAR }}>
              {t('taskCenter.footer.summary', {
                total: visibleTasks().length,
                active: unfinishedVisibleCount(),
              })}
            </Text>
            <If
              when={anyVisibleExpanded()}
              else={
                <Text style={{ fontSize: narrow() ? 11 : 11.5, color: pal().muted }}>
                  {t('taskCenter.footer.expandHint')}
                </Text>
              }
            >
              <Button
                testID="task-center-collapse-all"
                style={{ paddingVertical: 2, paddingHorizontal: 4, borderRadius: 6 }}
                hoverStyle={{ backgroundColor: pal().hover }}
                onPress={props.onCollapseAllDetails}
              >
                <Text style={{ fontSize: narrow() ? 11 : 11.5, color: pal().fg }}>
                  {t('taskCenter.footer.collapseAll')}
                </Text>
              </Button>
            </If>
          </View>
        </View>
      </View>
    </View>
  );
}

/**
 * Desktop sidebar footer right-end entry: renders the status glyph / progress ring / count,
 * hosts the upward quick-glance popover (max 3 rows, failures first), and mounts the centered
 * full Task Center modal in an isolated top-level `<Overlay>` for this window.
 */
export function DesktopSidebarTaskCenterEntry(props: {
  swarmCatalog?: DesktopSwarmCatalogController;
  onVisibilityChange?: (visible: boolean) => void;
  onSuppressUpdateButtonChange?: (suppressed: boolean) => void;
}) {
  const winState = useDesktopWindowState();
  const host: TaskCenterHostHandle = createTaskCenterHost({ desktop: true, swarmCatalog: props.swarmCatalog });
  const view = createReactiveViewModel();
  useIdentityReset(view.vm);

  const p = () => desktopPalette();
  const colors = () => resolveTaskCenterColors(p().dark);
  const triggerState = computed(() => resolveTaskTriggerState(host.tasks(), view.mode() !== 'closed'));
  const suppressUpdate = computed(() => shouldSuppressSidebarUpdateButton(host.tasks()));
  const quick = computed(() => (view.mode() === 'quick' ? selectQuickTasks(host.tasks()) : { items: [] as readonly Task[], overflowCount: 0, activeCount: 0 }));
  const localLabel = () => t('taskCenter.device.local');

  effect(() => {
    const open = view.mode() !== 'closed';
    untracked(() => host.setOpen(open));
  });
  cleanup(() => host.setOpen(false));

  effect(() => {
    props.onVisibilityChange?.(triggerState().visible);
  });
  effect(() => {
    props.onSuppressUpdateButtonChange?.(suppressUpdate());
  });

  bindDesktopEscapeBlocker(() => winState.windowId, () => view.mode() !== 'closed');

  effect(() => {
    if (view.mode() !== 'expanded') return;
    if (!desktopWindowAcceptsKeys()) return;
    const unbind = keymap.bind(
      'escape',
      () => {
        if (hasNativeConfirmation(winState.windowId)) return;
        view.vm.shrinkToQuick();
      },
      { when: 'always' },
    );
    cleanup(unbind);
  });

  const currentlyVisibleInExpanded = () =>
    filterTasks(host.tasks(), {
      category: view.category(),
      device: view.device(),
      query: view.query(),
      localLabel: localLabel(),
      resolveTitle: k => t(k),
      resolveCategoryLabel: k => t(k),
    });

  const triggerGlyph = () => {
    const st = triggerState();
    if (st.mode === 'failed') {
      return <Icon name="alert" size={16} color={colors().warn} />;
    }
    if (st.mode === 'done') {
      return <Icon name="check" size={16} color={colors().complete} />;
    }
    if (st.mode === 'ring' && st.ringPercent !== null) {
      return (
        <Image
          testID="desktop-footer-tasks-ring"
          accessible={false}
          fadeDuration={0}
          style={{ width: RING_SIZE, height: RING_SIZE }}
          src={taskProgressRingSvgDataUri(
            st.ringPercent,
            desktopColorWithAlpha(p().foreground, 0.22),
            p().foreground,
          )}
        />
      );
    }
    return <DesktopSpinner name="refresh" size={15} color={p().foreground} durationMs={2200} />;
  };

  return (
    <>
      <If when={triggerState().visible}>
        <Popover
          open={view.mode() === 'quick'}
          placement="top"
          align="end"
          offset={8}
          margin={12}
          closeOnEscape
          closeOnPressOutside
          onOpenChange={e => {
            if (!e.open && view.mode() === 'quick') view.vm.closeAll();
          }}
          popupStyle={{
            ...desktopGlassPopoverStyle(18),
            width: Math.min(344, Math.max(260, windowSize().width - 26)),
            maxHeight: Math.max(240, windowSize().height - 76),
            paddingHorizontal: 16,
            paddingTop: 4,
            paddingBottom: 8,
            ...DESKTOP_GLASS_POPOVER_TRANSITION,
          }}
          popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
          popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
          trigger={
            <Button
              testID="desktop-footer-tasks"
              tooltip={<Tooltip><Text>{t('taskCenter.quickTitle')}</Text></Tooltip>}
              accessibilityLabel={t('taskCenter.quickTitle')}
              accessibilityState={{ expanded: view.mode() !== 'closed' }}
              style={{
                height: 28,
                minWidth: 28,
                paddingHorizontal: triggerState().unfinishedCount > 1 ? 8 : 6,
                borderRadius: 8,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 5,
                backgroundColor: view.mode() !== 'closed' ? desktopGlassActiveFill() : 'transparent',
                ...desktopSpringTransition(),
              }}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
              onPress={() => {
                if (view.mode() === 'closed') {
                  view.vm.openQuick();
                } else {
                  view.vm.closeAll();
                }
              }}
            >
              {triggerGlyph()}
              <If when={triggerState().unfinishedCount > 1}>
                <Text
                  testID="desktop-footer-tasks-count"
                  style={{ fontSize: 12, fontWeight: '500', color: p().foreground, ...TABULAR }}
                >
                  {String(triggerState().unfinishedCount)}
                </Text>
              </If>
            </Button>
          }
        >
          <If when={view.mode() === 'quick'}>
            {() => (
              <View testID="task-center-quick-popover">
                <View
                  style={{
                    height: 44,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8 }}>
                    <Text style={{ fontSize: 14, fontWeight: '600', color: p().foreground }}>
                      {t('taskCenter.quickTitle')}
                    </Text>
                    <Text style={{ fontSize: 12, color: p().mutedForeground, ...TABULAR }}>
                      {quick().activeCount > 0 ? String(quick().activeCount) : t('taskCenter.quickDone')}
                    </Text>
                  </View>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
                    <Button
                      testID="task-center-quick-expand"
                      tooltip={<Tooltip><Text>{t('taskCenter.expandAria')}</Text></Tooltip>}
                      accessibilityLabel={t('taskCenter.expandAria')}
                      style={{ width: 28, height: 28, borderRadius: 7, alignItems: 'center', justifyContent: 'center', ...DESKTOP_BTN_TRANSITION }}
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      onPress={() => view.vm.expand()}
                    >
                      <Icon name="expand-diagonal" size={14} color={p().mutedForeground} />
                    </Button>
                    <Button
                      testID="task-center-quick-close"
                      accessibilityLabel={t('taskCenter.collapseAria')}
                      style={{ width: 28, height: 28, borderRadius: 7, alignItems: 'center', justifyContent: 'center', ...DESKTOP_BTN_TRANSITION }}
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      onPress={() => view.vm.closeAll()}
                    >
                      <Icon name="close" size={16} color={p().mutedForeground} />
                    </Button>
                  </View>
                </View>

                <Scroll style={{ maxHeight: Math.max(160, windowSize().height - 200) }}>
                  <Each of={quick().items} key={item => taskKey(item)}>
                    {item => (
                      <QuickJobRow
                        task={item}
                        dark={() => p().dark}
                        fg={() => p().foreground}
                        muted={() => p().mutedForeground}
                        onInspect={target => {
                          const hasDet = taskHasDetail(target, { t, nowMs: Date.now() });
                          view.vm.expandTask(target, currentlyVisibleInExpanded(), hasDet);
                        }}
                        onCommand={(target, action) => host.command(target, action)}
                      />
                    )}
                  </Each>
                </Scroll>

                <Button
                  testID="task-center-quick-view-all"
                  style={{
                    width: '100%',
                    borderTopWidth: 0.5,
                    borderTopColor: desktopGlassDividerColor(),
                    paddingTop: 10,
                    paddingBottom: 5,
                    marginTop: 2,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 5,
                  }}
                  hoverStyle={{ opacity: 0.85 }}
                  onPress={() => view.vm.expandAll()}
                >
                  <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                    {quick().overflowCount > 0
                      ? t('taskCenter.viewAllMore', { count: quick().overflowCount })
                      : t('taskCenter.viewAll')}
                  </Text>
                  <Icon name="arrow-right-up" size={13} color={p().mutedForeground} />
                </Button>
              </View>
            )}
          </If>
        </Popover>
      </If>

      <If when={view.mode() === 'expanded'}>
        {() => (
          <Overlay
            testID="task-center-modal-overlay"
            margin={0}
            style={FULL_OVERLAY_FILL}
            onCancel={() => {
              if (!hasNativeConfirmation(winState.windowId)) view.vm.shrinkToQuick();
            }}
          >
            <View
              accessible={false}
              style={{ ...FULL_OVERLAY_FILL, ...desktopModalBackdropStyle(p().dark) }}
              onPress={() => view.vm.shrinkToQuick()}
            />
            <View
              style={{
                flex: 1,
                alignItems: 'center',
                justifyContent: 'center',
                padding: view.full() ? 0 : 18,
                pointerEvents: 'box-none',
              }}
            >
              <View
                role="dialog"
                testID="task-center-modal"
                accessibilityLabel={t('taskCenter.title')}
                style={{
                  ...(view.full()
                    ? { width: '100%', height: '100%', borderRadius: 0 }
                    : {
                        ...desktopGlassModalStyle(19),
                        width: Math.min(1100, Math.max(320, windowSize().width - 36)),
                        height: Math.min(820, Math.max(400, Math.round(windowSize().height * 0.92))),
                      }),
                  overflow: 'hidden',
                }}
              >
                <TaskCenterSurface
                  tasks={host.tasks}
                  desktop
                  full={view.full}
                  category={view.category}
                  device={view.device}
                  query={view.query}
                  pendingFocus={view.pendingFocus}
                  onConsumePendingFocus={view.vm.consumePendingFocus}
                  isExpanded={view.isExpanded}
                  expandedKeys={view.expandedKeys}
                  scrollTop={view.vm.scrollTop}
                  onScrollTopChange={view.vm.setScrollTop}
                  onSelectCategory={view.vm.setCategory}
                  onSelectDevice={view.vm.setDevice}
                  onQueryChange={view.vm.setQuery}
                  onClearFilters={view.vm.clearFilters}
                  onToggleRowExpanded={view.vm.toggleRowExpanded}
                  onCollapseAllDetails={view.vm.collapseAllDetails}
                  onToggleFull={view.vm.toggleFull}
                  onShrink={view.vm.shrinkToQuick}
                  onClose={view.vm.closeAll}
                  onCommand={(target, action) => host.command(target, action)}
                />
              </View>
            </View>
          </Overlay>
        )}
      </If>
    </>
  );
}

/**
 * Wide-mode (iPad / unfolded foldable) left-sidebar footer right-end entry.
 * Mirrors the desktop footer trigger and opens the Task Center in a lazily mounted native sheet.
 */
export function WideSidebarTaskCenterEntry() {
  const host: TaskCenterHostHandle = createTaskCenterHost({ desktop: false });
  const view = createReactiveViewModel();
  useIdentityReset(view.vm);

  const dark = () => colorScheme() === 'dark';
  const fg = () => String(token('foreground'));
  const colors = () => resolveTaskCenterColors(dark());
  const triggerState = computed(() => resolveTaskTriggerState(host.tasks(), view.mode() !== 'closed'));

  effect(() => {
    const open = view.mode() !== 'closed';
    untracked(() => host.setOpen(open));
  });
  cleanup(() => host.setOpen(false));

  return (
    <>
      <If when={triggerState().visible}>
        <Button
          testID="wide-sidebar-tasks"
          accessibilityLabel={t('taskCenter.quickTitle')}
          accessibilityState={{ expanded: view.mode() !== 'closed' }}
          style={{
            marginLeft: 'auto',
            height: 32,
            minWidth: 32,
            paddingHorizontal: triggerState().unfinishedCount > 1 ? 8 : 6,
            borderRadius: 8,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 5,
            backgroundColor: view.mode() !== 'closed' ? token('accent') : 'transparent',
            ...mobilePressTransition('icon'),
          }}
          activeStyle={mobilePressActiveStyle('icon')}
          onPress={() => {
            Haptics.impact('light');
            view.vm.expand();
          }}
        >
          <If when={triggerState().mode === 'failed'}>
            <Icon name="alert" size={16} color={colors().warn} />
          </If>
          <If when={triggerState().mode === 'done'}>
            <Icon name="check" size={16} color={colors().complete} />
          </If>
          <If when={triggerState().mode === 'ring' && triggerState().ringPercent !== null}>
            <Image
              accessible={false}
              fadeDuration={0}
              style={{ width: RING_SIZE, height: RING_SIZE }}
              src={taskProgressRingSvgDataUri(
                triggerState().ringPercent ?? 0,
                dark() ? 'rgba(255,255,255,0.22)' : 'rgba(15,23,42,0.18)',
                fg(),
              )}
            />
          </If>
          <If when={triggerState().mode === 'busy'}>
            <DesktopSpinner name="refresh" size={15} color={fg()} durationMs={2200} />
          </If>
          <If when={triggerState().unfinishedCount > 1}>
            <Text style={{ fontSize: 12, fontWeight: '500', color: fg(), ...TABULAR }}>
              {String(triggerState().unfinishedCount)}
            </Text>
          </If>
        </Button>
      </If>

      <NativeSheet
        testID="wide-task-center-sheet"
        open={view.mode() !== 'closed'}
        detents={[0.92]}
        wideSize="expanded"
        viewportDetents
        closeOnSwipe
        closeOnBackdropPress
        closeOnEscape
        popupClass="bg-background"
        popupStyle={{ paddingTop: 4 }}
        onOpenChange={e => {
          if (!e.open) view.vm.closeAll();
        }}
      >
        <If when={view.mode() !== 'closed'}>
          {() => (
            <TaskCenterSurface
              tasks={host.tasks}
              desktop={false}
              sheet
              category={view.category}
              device={view.device}
              query={view.query}
              pendingFocus={view.pendingFocus}
              onConsumePendingFocus={view.vm.consumePendingFocus}
              isExpanded={view.isExpanded}
              expandedKeys={view.expandedKeys}
              scrollTop={view.vm.scrollTop}
              onScrollTopChange={view.vm.setScrollTop}
              onSelectCategory={view.vm.setCategory}
              onSelectDevice={view.vm.setDevice}
              onQueryChange={view.vm.setQuery}
              onClearFilters={view.vm.clearFilters}
              onToggleRowExpanded={view.vm.toggleRowExpanded}
              onCollapseAllDetails={view.vm.collapseAllDetails}
              onClose={view.vm.closeAll}
              onCommand={(target, action) => host.command(target, action)}
            />
          )}
        </If>
      </NativeSheet>
    </>
  );
}

/**
 * Mobile projects drawer bottom entry bar: hidden when idle, opens the Task Center
 * in a lazily mounted bottom NativeSheet preserving the exact same task state,
 * single-layer detail, and trailing status/retry presentation.
 */
export function MobileProjectsTaskCenterBar() {
  const host: TaskCenterHostHandle = createTaskCenterHost({ desktop: false });
  const view = createReactiveViewModel();
  useIdentityReset(view.vm);

  const dark = () => colorScheme() === 'dark';
  const fg = () => String(token('foreground'));
  const muted = () => String(token('muted-foreground'));
  const colors = () => resolveTaskCenterColors(dark());
  const triggerState = computed(() => resolveTaskTriggerState(host.tasks(), view.mode() !== 'closed'));
  const lead = computed(() => {
    if (!triggerState().visible) return null;
    return selectQuickTasks(host.tasks()).items[0] ?? null;
  });
  const localLabel = () => t('taskCenter.device.local');

  effect(() => {
    const open = view.mode() !== 'closed';
    untracked(() => host.setOpen(open));
  });
  cleanup(() => host.setOpen(false));

  const primaryLabel = () => {
    const st = triggerState();
    if (st.unfinishedCount === 1 && lead()) {
      return t(taskTitleKeyForKind(lead()!.kind, lead()!.detail));
    }
    if (st.hasFailed) {
      const failedCount = host.tasks().filter(item => item.state === 'failed').length;
      return t('taskCenter.mobile.triggerFailed', { count: failedCount });
    }
    if (st.unfinishedCount > 0) {
      return t('taskCenter.mobile.triggerCount', { count: st.unfinishedCount });
    }
    return t('taskCenter.quickTitle');
  };

  const secondaryLabel = () => {
    const item = lead();
    if (!item) return '';
    return resolveTaskStatusLine(item, { t, localLabel: localLabel(), nowMs: Date.now() }).text;
  };

  return (
    <>
      <If when={triggerState().visible}>
        <Button
          testID="mobile-projects-task-center-bar"
          accessibilityLabel={t('taskCenter.quickTitle')}
          style={{
            marginTop: 4,
            paddingHorizontal: 14,
            paddingVertical: 11,
            borderRadius: 16,
            backgroundColor: dark() ? 'rgba(255, 255, 255, 0.06)' : 'rgba(15, 23, 42, 0.045)',
            flexDirection: 'row',
            alignItems: 'center',
            gap: 10,
            ...mobilePressTransition('row'),
          }}
          activeStyle={mobilePressActiveStyle('row')}
          onPress={() => {
            Haptics.impact('light');
            view.vm.expand();
          }}
        >
          <If when={triggerState().mode === 'failed'}>
            <Icon name="alert" size={17} color={colors().warn} />
          </If>
          <If when={triggerState().mode === 'done'}>
            <Icon name="check" size={17} color={colors().complete} />
          </If>
          <If when={triggerState().mode === 'ring' && triggerState().ringPercent !== null}>
            <Image
              accessible={false}
              fadeDuration={0}
              style={{ width: RING_SIZE, height: RING_SIZE }}
              src={taskProgressRingSvgDataUri(
                triggerState().ringPercent ?? 0,
                dark() ? 'rgba(255,255,255,0.22)' : 'rgba(15,23,42,0.18)',
                fg(),
              )}
            />
          </If>
          <If when={triggerState().mode === 'busy'}>
            <DesktopSpinner name="refresh" size={16} color={fg()} durationMs={2200} />
          </If>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ fontSize: 13, fontWeight: '500', color: fg(), ...ONE_LINE }}>
              {primaryLabel()}
            </Text>
            <If when={secondaryLabel().length > 0}>
              <Text
                style={{
                  fontSize: 11.5,
                  color: triggerState().hasFailed ? colors().failedCopy : muted(),
                  marginTop: 2,
                  ...ONE_LINE,
                }}
              >
                {secondaryLabel()}
              </Text>
            </If>
          </View>
          <If when={triggerState().unfinishedCount > 1}>
            <Text style={{ fontSize: 12, fontWeight: '500', color: muted(), ...TABULAR }}>
              {String(triggerState().unfinishedCount)}
            </Text>
          </If>
          <Icon name="arrow-right-s" size={16} color={muted()} />
        </Button>
      </If>

      <NativeSheet
        testID="mobile-task-center-sheet"
        open={view.mode() !== 'closed'}
        detents={[0.88, 0.96]}
        viewportDetents
        closeOnSwipe
        closeOnBackdropPress
        closeOnEscape
        popupClass="bg-background"
        popupStyle={{ paddingTop: 4 }}
        onOpenChange={e => {
          if (!e.open) view.vm.closeAll();
        }}
      >
        <If when={view.mode() !== 'closed'}>
          {() => (
            <TaskCenterSurface
              tasks={host.tasks}
              desktop={false}
              sheet
              category={view.category}
              device={view.device}
              query={view.query}
              pendingFocus={view.pendingFocus}
              onConsumePendingFocus={view.vm.consumePendingFocus}
              isExpanded={view.isExpanded}
              expandedKeys={view.expandedKeys}
              scrollTop={view.vm.scrollTop}
              onScrollTopChange={view.vm.setScrollTop}
              onSelectCategory={view.vm.setCategory}
              onSelectDevice={view.vm.setDevice}
              onQueryChange={view.vm.setQuery}
              onClearFilters={view.vm.clearFilters}
              onToggleRowExpanded={view.vm.toggleRowExpanded}
              onCollapseAllDetails={view.vm.collapseAllDetails}
              onClose={view.vm.closeAll}
              onCommand={(target, action) => host.command(target, action)}
            />
          )}
        </If>
      </NativeSheet>
    </>
  );
}
