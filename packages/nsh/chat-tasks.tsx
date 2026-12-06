import { cleanup, computed, createMotion, effect, Image, lifecycle, List, Overlay, reduceMotion, signal, Text, token, View, windowSize, type ListRef, type TextStyle, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { type TodoStatus } from '../ui/src/components/chat/todo/todoStatus';
import { Icon } from './Icon';
import { t } from './i18n';
import { createChatStatusPopovers, summarizeTasks, type NativeTask, type TasksSummary } from './chat-tasks-model';

const labels = { in_progress: 'chat.statusRow.todo.status.inProgress', pending: 'chat.statusRow.todo.status.pending', completed: 'chat.statusRow.todo.status.completed', cancelled: 'chat.statusRow.todo.status.cancelled' } as const;
const svg = (content: string, color: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="${color}" stroke-linecap="round" stroke-linejoin="round">${content}</svg>`)}`;

export function createNativeChatStatusPopovers() {
  const revision = signal(0); let serial = 0;
  const controller = createChatStatusPopovers(() => revision.set(++serial));
  return { ...controller, opened: computed(() => { revision(); return controller.opened(); }) };
}

export function NativeTaskGlyph(props: { status: TodoStatus; size?: number; animate?: boolean }) {
  const motion = createMotion(props.animate === false ? undefined : { enter: { keyframes: [{ scale: .55, opacity: 0 }, { scale: 1, opacity: 1 }], duration: 260, easing: [0.22, 1, 0.36, 1] } });
  cleanup(motion.stop);
  const size = () => props.size ?? 14;
  const source = () => {
    const color = String(token(props.status === 'in_progress' ? 'foreground' : 'muted-foreground'));
    const dash = props.status === 'pending' ? ' stroke-width="1.2" pathLength="24" stroke-dasharray="1 1"' : '';
    const path = props.status === 'in_progress' ? 'M4.8 8h6.4M8.6 5.4 11.2 8l-2.6 2.6' : props.status === 'completed' ? 'M5 8 7.5 11 11 5.5' : props.status === 'cancelled' ? 'M3.5 12.5 12.5 3.5' : '';
    return svg(`<circle cx="8" cy="8" r="6.5"${dash}/>${path ? `<path d="${path}"/>` : ''}`, color);
  };
  return <View style={props.animate === false ? undefined : motion.style}><Image src={source()} accessibilityLabel={t(labels[props.status])} style={{ width: size(), height: size(), opacity: props.status === 'pending' || props.status === 'cancelled' ? .6 : 1 }} /></View>;
}

function NativeTaskCount(props: { completed: number; total: number }) {
  const motion = createMotion(); let previous = props.completed;
  effect(() => {
    const completed = props.completed;
    if (completed !== previous) void motion.play({ keyframes: [{ translateY: 5.4, opacity: 0 }, { translateY: 0, opacity: 1 }], duration: 240, easing: [0.22, 1, 0.36, 1] });
    previous = completed;
  });
  cleanup(motion.stop);
  return <View class="flex-row"><View style={motion.style}><Text class="text-xs text-muted-foreground">{props.completed}</Text></View><Text class="text-xs text-muted-foreground">/{props.total}</Text></View>;
}

/** Dashed ring + completed-share pie match TodoProgressMark, not a guessed percentage. */
export function NativeTaskProgress(props: { completed: number; total: number; spinning?: boolean; active: boolean; size?: number; color?: string }) {
  const size = () => props.size ?? 16;
  const stroke = () => props.color ?? String(token('foreground'));
  const ring = () => svg('<circle cx="8" cy="8" r="6.5" stroke-width="1.2" pathLength="24" stroke-dasharray="1 1"/>', stroke());
  const pie = () => {
    const fraction = props.total ? Math.min(1, props.completed / props.total) : 0;
    if (fraction >= 1) return svg(`<circle cx="8" cy="8" r="3.2" fill="${stroke()}" stroke="none"/>`, stroke());
    const angle = 2 * Math.PI * fraction;
    return svg(`<path d="M8 8 L8 4.8 A3.2 3.2 0 ${fraction > .5 ? 1 : 0} 1 ${(8 + 3.2 * Math.sin(angle)).toFixed(3)} ${(8 - 3.2 * Math.cos(angle)).toFixed(3)} Z" fill="${stroke()}" stroke="none"/>`, stroke());
  };
  return <View style={{ width: size(), height: size() }}>
    <Image src={ring()} style={{ width: size(), height: size(), animationName: props.active && lifecycle() === 'active' && props.spinning && !reduceMotion() ? 'spin' : 'none', animationDuration: 2400, animationTimingFunction: 'linear', animationIterationCount: 'infinite' }} />
    <If when={props.completed > 0}><Image src={pie()} style={{ width: size(), height: size(), position: 'absolute', top: 0, left: 0 }} /></If>
  </View>;
}

/** Single todo row matching Web TodoList glyph, hanging indent, muted pending, and strikethrough done/cancelled. */
export function NativeTodoItemRow(props: {
  content: string;
  status: TodoStatus;
  divider?: boolean;
  testID?: string;
  textStyle?: TextStyle;
}) {
  const done = () => props.status === 'completed' || props.status === 'cancelled';
  const textClass = () => props.status === 'in_progress'
    ? 'flex-1 text-foreground'
    : done()
      ? 'flex-1 text-muted-foreground line-through'
      : 'flex-1 text-muted-foreground';
  return <View
    testID={props.testID}
    class={props.divider ? 'px-2 py-1.5 flex-row items-start gap-2 border-t border-border/20' : 'px-2 py-1.5 flex-row items-start gap-2'}
    accessibilityLabel={`${t(labels[props.status])}: ${props.content}`}
  >
    <View style={{ paddingTop: 2 }}><NativeTaskGlyph status={props.status} size={13} animate={false} /></View>
    <Text class={textClass()} style={{ ...props.textStyle, numberOfLines: 3, opacity: done() ? .6 : 1 }}>{props.content}</Text>
  </View>;
}

/** Controlled phone overlay: parent shares its owner with Changes; closed means zero list rows. */
export function NativeComposerTasks(props: { todos: readonly NativeTask[]; liveWorking: boolean; active: boolean; expanded: boolean; onExpandedChange: (open: boolean) => void }) {
  const summary = computed(() => summarizeTasks(props.todos, props.liveWorking));
  const maximumHeight = computed(() => Math.min(352, windowSize().height * .5));
  const anchor = signal<ViewRef | null>(null);
  return <If when={summary().show}><View style={{ flexShrink: 0 }}>
    <View ref={ref => anchor.set(ref)} style={{ flexShrink: 0 }} accessibilityState={{ expanded: props.expanded }}><Button testID="composer-tasks" class="min-h-7 flex-row items-center gap-1" hitSlop={4} accessibilityLabel={t('chat.statusRow.summary.activeLeft', { active: summary().active, left: summary().left })} onPress={() => { if (props.active) props.onExpandedChange(!props.expanded); }}>
      <NativeTaskProgress completed={summary().completed} total={summary().total} spinning={summary().spinning} active={props.active} /><Text class="text-xs text-muted-foreground">{t('chat.statusRow.tasksTitle')}</Text><Text class="text-xs text-muted-foreground">{summary().completed}/{summary().total}</Text><Icon name={props.expanded ? 'arrow-up-s' : 'arrow-down-s'} size={12} />
    </Button></View>
    <If when={props.expanded && props.active && !!anchor()}><Overlay anchor={anchor()} placement="top" align="end" offset={8} margin={12} style={{ width: windowSize().width - 24 }} onPressOutside={() => props.onExpandedChange(false)} onCancel={() => props.onExpandedChange(false)} testID="composer-tasks-popover" class="bg-card rounded-2xl border border-border/30 p-2 gap-2">
      <View class="px-1 flex-row items-center gap-2"><NativeTaskProgress completed={summary().completed} total={summary().total} spinning={summary().spinning} active={props.active} /><Text class="flex-1 text-xs text-foreground">{t('chat.workStatus.todos.title')}</Text><NativeTaskCount completed={summary().completed} total={summary().total} /></View>
      <NativeTaskList summary={summary()} maximumHeight={maximumHeight()} />
    </Overlay></If>
  </View></If>;
}

function NativeTaskList(props: { summary: TasksSummary; maximumHeight: number }) {
  const rows = computed(() => props.summary.rows());
  const heights = signal<Record<string, number>>({});
  const keys = computed(() => rows().map(row => row.key));
  const byKey = computed(() => new Map(rows().map(row => [row.key, row])));
  const height = computed(() => Math.min(rows().reduce((sum, row) => sum + (heights()[row.key] ?? 48), 0), props.maximumHeight));
  function measured(key: string, height: number) {
    if (height <= 0 || heights()[key] === height) return;
    const next = Object.fromEntries(rows().map(row => [row.key, heights()[row.key] ?? 48]));
    heights.set({ ...next, [key]: height });
  }
  let list: ListRef | undefined, centered = false;
  function center() {
    if (centered || !list || props.summary.activeIndex < 0) return;
    centered = true;
    list.scrollToIndex({ index: props.summary.activeIndex, animated: false, viewPosition: .5 });
  }
  return <List testID="composer-tasks-list" ref={ref => { list = ref; }} onLayout={center} each={keys()} keyExtractor={key => key} style={{ height: height() }}>
    {key => <If when={byKey().get(key())}>{row => <View onLayout={event => measured(key(), event.bounds.size.height)}><NativeTaskRow row={row()} /></View>}</If>}
  </List>;
}

function NativeTaskRow(props: { row: ReturnType<TasksSummary['rows']>[number] }) {
  const motion = createMotion({ enter: { keyframes: [{ translateY: -4, opacity: 0 }, { translateY: 0, opacity: 1 }], duration: 240, easing: [0.22, 1, 0.36, 1] } });
  cleanup(motion.stop);
  return <View testID={`composer-task-${props.row.key}`} class="px-1 py-1 flex-row items-start gap-2" style={motion.style} accessibilityLabel={`${t(labels[props.row.status])}: ${props.row.todo.content}`} accessibilityState={{ selected: props.row.current }}>
    <View class="pt-0.5"><Each of={[props.row.status]} key={status => status}>{status => <NativeTaskGlyph status={status()} />}</Each></View><Text class={props.row.status === 'in_progress' ? 'flex-1 text-sm text-foreground' : props.row.status === 'completed' || props.row.status === 'cancelled' ? 'flex-1 text-sm text-muted-foreground line-through' : 'flex-1 text-sm text-muted-foreground'} style={{ numberOfLines: 3, opacity: props.row.status === 'completed' || props.row.status === 'cancelled' ? .6 : 1 }}>{props.row.todo.content}</Text>
  </View>;
}
