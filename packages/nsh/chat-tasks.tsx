import { cleanup, computed, createMotion, effect, Image, lifecycle, List, Overlay, platform, reduceMotion, signal, Text, View, windowSize, type ListRef, type TextStyle, type ViewRef } from 'nsh';
import { token } from './appearance-colors';
import { Button } from 'nsh/base';
import type { TodoStatus } from '../ui/src/components/chat/todo/todoStatus';
import { nativeToolPaletteTokens } from './appearance';
import { Icon } from './Icon';
import { t } from './i18n';
import { createChatStatusPopovers, summarizeTasks, type NativeTask, type TasksSummary } from './chat-tasks-model';
import { NativeShimmerText } from './text-motion';
import { paneSize } from './wide-layout';

const labels = { in_progress: 'chat.statusRow.todo.status.inProgress', pending: 'chat.statusRow.todo.status.pending', completed: 'chat.statusRow.todo.status.completed', cancelled: 'chat.statusRow.todo.status.cancelled' } as const;
const svg = (content: string, color: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="${color}" stroke-linecap="round" stroke-linejoin="round">${content}</svg>`)}`;
const isDone = (status: TodoStatus) => status === 'completed' || status === 'cancelled';
const ease: [number, number, number, number] = [0.22, 1, 0.36, 1];

export function createNativeChatStatusPopovers() {
  const revision = signal(0); let serial = 0;
  const controller = createChatStatusPopovers(() => revision.set(++serial));
  return { ...controller, opened: computed(() => { revision(); return controller.opened(); }) };
}

export function NativeTaskGlyph(props: { status: TodoStatus; size?: number; animate?: boolean; color?: string }) {
  const motion = createMotion(props.animate === false ? undefined : { enter: { keyframes: [{ scale: .55, opacity: 0 }, { scale: 1, opacity: 1 }], duration: 260, easing: ease } });
  cleanup(motion.stop);
  const size = () => props.size ?? 14;
  const source = () => {
    const color = props.color ?? String(token(props.status === 'in_progress' ? 'foreground' : 'muted-foreground'));
    const dash = props.status === 'pending' ? ' stroke-width="1.2" pathLength="24" stroke-dasharray="1 1"' : '';
    const path = props.status === 'in_progress' ? 'M4.8 8h6.4M8.6 5.4 11.2 8l-2.6 2.6' : props.status === 'completed' ? 'M5 8 7.5 11 11 5.5' : props.status === 'cancelled' ? 'M3.5 12.5 12.5 3.5' : '';
    return svg(`<circle cx="8" cy="8" r="6.5"${dash}/>${path ? `<path d="${path}"/>` : ''}`, color);
  };
  return <View style={props.animate === false ? undefined : motion.style}><Image src={source()} accessibilityLabel={t(labels[props.status])} style={{ width: size(), height: size(), opacity: props.status === 'pending' || props.status === 'cancelled' ? .6 : 1 }} /></View>;
}

/** All-complete header mark matching Web `TodoCompleteMark`: success disc with centered check. */
export function NativeTaskCompleteMark(props: { size?: number; color?: string; foregroundColor?: string }) {
  const size = () => props.size ?? 14;
  const bg = () => props.color ?? String(token('success'));
  const fg = () => props.foregroundColor ?? String(token('background'));
  const source = () => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="8" fill="${bg()}"/><g transform="translate(2.4 2.4) scale(0.7)"><path d="M4.5 8.2 7 10.8 11.5 5.5" stroke="${fg()}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></g></svg>`)}`;
  return <Image src={source()} style={{ width: size(), height: size() }} />;
}

function NativeTaskCount(props: { completed: number; total: number }) {
  const motion = createMotion(); let previous = props.completed;
  effect(() => { const c = props.completed; if (c !== previous) void motion.play({ keyframes: [{ translateY: 5.4, opacity: 0 }, { translateY: 0, opacity: 1 }], duration: 240, easing: ease }); previous = c; });
  cleanup(motion.stop);
  return <View class="flex-row"><View style={motion.style}><Text class="text-xs text-muted-foreground">{props.completed}</Text></View><Text class="text-xs text-muted-foreground">/{props.total}</Text></View>;
}

/** Dashed ring + completed-share pie match TodoProgressMark, not a guessed percentage. */
export function NativeTaskProgress(props: { completed: number; total: number; spinning?: boolean; active: boolean; size?: number; color?: string }) {
  const size = () => props.size ?? 16, stroke = () => props.color ?? String(token('foreground'));
  const ring = () => svg('<circle cx="8" cy="8" r="6.5" stroke-width="1.2" pathLength="24" stroke-dasharray="1 1"/>', stroke());
  const pie = () => {
    const f = props.total ? Math.min(1, props.completed / props.total) : 0;
    if (f >= 1) return svg(`<circle cx="8" cy="8" r="3.2" fill="${stroke()}" stroke="none"/>`, stroke());
    const a = 2 * Math.PI * f;
    return svg(`<path d="M8 8 L8 4.8 A3.2 3.2 0 ${f > .5 ? 1 : 0} 1 ${(8 + 3.2 * Math.sin(a)).toFixed(3)} ${(8 - 3.2 * Math.cos(a)).toFixed(3)} Z" fill="${stroke()}" stroke="none"/>`, stroke());
  };
  return <View style={{ width: size(), height: size() }}>
    <Image src={ring()} style={{ width: size(), height: size(), animationName: props.active && (platform?.desktop === true ? lifecycle() !== 'background' : lifecycle() === 'active') && props.spinning && !reduceMotion() ? 'spin' : 'none', animationDuration: 2400, animationTimingFunction: 'linear', animationIterationCount: 'infinite' }} />
    <If when={props.completed > 0}><Image src={pie()} style={{ width: size(), height: size(), position: 'absolute', top: 0, left: 0 }} /></If>
  </View>;
}

/** Single todo row matching Web TodoList glyph, hanging indent, muted pending, and strikethrough done/cancelled. */
export function NativeTodoItemRow(props: { content: string; status: TodoStatus; divider?: boolean; testID?: string; textStyle?: TextStyle; current?: () => boolean }) {
  const done = () => isDone(props.status);
  const palette = () => nativeToolPaletteTokens();
  const itemLineHeight = () => Math.max(18, Math.round((typeof props.textStyle?.fontSize === 'number' ? props.textStyle.fontSize : 13) * 1.5));
  const itemTextStyle = () => ({ ...props.textStyle, lineHeight: itemLineHeight() });
  const glyphColor = () => props.status === 'in_progress'
    ? (palette()?.foreground ?? String(token('foreground')))
    : (palette()?.mutedForeground ?? String(token('muted-foreground')));
  return <View testID={props.testID} class={props.divider ? 'pr-2 py-1 flex-row items-start gap-2 border-t border-border/10' : 'pr-2 py-1 flex-row items-start gap-2'} accessibilityLabel={`${t(labels[props.status])}: ${props.content}`}>
    <View style={{ width: 14, height: itemLineHeight(), alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}><NativeTaskGlyph status={props.status} size={14} animate={false} color={glyphColor()} /></View>
    <If when={props.status === 'in_progress'} else={<Text class={done() ? 'flex-1 text-muted-foreground line-through' : 'flex-1 text-muted-foreground'} style={{ ...itemTextStyle(), ...(palette()?.mutedForeground ? { color: palette()!.mutedForeground } : {}), numberOfLines: 3, opacity: done() ? .6 : 1 }}>{props.content}</Text>}>
      <NativeShimmerText active current={props.current} class="flex-1 text-foreground" text={props.content} shimmerBaseColor={palette()?.mutedForeground} highlightColor={palette()?.foreground} style={{ ...itemTextStyle(), ...(palette()?.foreground ? { color: palette()!.foreground } : {}), flex: 1, minWidth: 0, numberOfLines: 3 }} />
    </If>
  </View>;
}

/** Controlled phone overlay: parent shares its owner with Changes; closed means zero list rows. */
export function NativeComposerTasks(props: { todos: readonly NativeTask[]; liveWorking: boolean; active: boolean; expanded: boolean; onExpandedChange: (open: boolean) => void }) {
  const desktop = platform?.desktop === true;
  const summary = computed(() => summarizeTasks(props.todos, props.liveWorking)), maximumHeight = computed(() => Math.min(352, windowSize().height * .5)), anchor = signal<ViewRef | null>(null);
  return <If when={summary().show}><View style={{ flexShrink: 0 }}>
    <View ref={ref => anchor.set(ref)} style={{ flexShrink: 0 }} accessibilityState={{ expanded: props.expanded }}><Button testID="composer-tasks" class={desktop ? 'min-h-7 px-1.5 rounded-md flex-row items-center gap-1 hover:bg-accent' : 'min-h-7 flex-row items-center gap-1'} hitSlop={4} accessibilityLabel={t('chat.statusRow.summary.activeLeft', { active: summary().active, left: summary().left })} onPress={() => { if (props.active) props.onExpandedChange(!props.expanded); }}>
      <NativeTaskProgress completed={summary().completed} total={summary().total} spinning={summary().spinning} active={props.active} /><Text class="text-xs text-muted-foreground">{t('chat.statusRow.tasksTitle')}</Text><Text class="text-xs text-muted-foreground">{summary().completed}/{summary().total}</Text><Icon name={props.expanded ? 'arrow-up-s' : 'arrow-down-s'} size={12} />
    </Button></View>
    <If when={props.expanded && props.active && !!anchor()}><Overlay anchor={anchor()} placement="top" align="end" offset={8} margin={12}
      style={platform.os !== 'android' && desktop ? { width: 360, maxWidth: '90%', boxShadow: '0 8px 28px rgba(0, 0, 0, 0.18)' } : { width: paneSize().width - 24 }}
      onPressOutside={() => props.onExpandedChange(false)} onCancel={() => props.onExpandedChange(false)} testID="composer-tasks-popover"
      class={desktop ? 'bg-card rounded-xl border border-border p-2 gap-1.5' : 'bg-card rounded-2xl border border-border/30 p-2 gap-2'}>
      <View class="px-1 flex-row items-center gap-2"><NativeTaskProgress completed={summary().completed} total={summary().total} spinning={summary().spinning} active={props.active} /><Text class="flex-1 text-xs text-foreground">{t('chat.workStatus.todos.title')}</Text><NativeTaskCount completed={summary().completed} total={summary().total} /></View>
      <NativeTaskList summary={summary()} maximumHeight={maximumHeight()} />
    </Overlay></If>
  </View></If>;
}

export function NativeTaskList(props: { summary: TasksSummary; maximumHeight: number }) {
  const rows = computed(() => props.summary.rows()), heights = signal<Record<string, number>>({});
  const keys = computed(() => rows().map(r => r.key)), byKey = computed(() => new Map(rows().map(r => [r.key, r])));
  const height = computed(() => Math.min(rows().reduce((sum, r) => sum + (heights()[r.key] ?? 48), 0), props.maximumHeight));
  const measured = (key: string, h: number) => { if (h > 0 && heights()[key] !== h) heights.set({ ...Object.fromEntries(rows().map(r => [r.key, heights()[r.key] ?? 48])), [key]: h }); };
  let list: ListRef | undefined, centered = false;
  const center = () => { if (!centered && list && props.summary.activeIndex >= 0) { centered = true; list.scrollToIndex({ index: props.summary.activeIndex, animated: false, viewPosition: .5 }); } };
  return <List testID="composer-tasks-list" ref={ref => { list = ref; }} onLayout={center} each={keys()} keyExtractor={k => k} style={{ height: height() }}>
    {key => <If when={byKey().get(key())}>{row => <View onLayout={e => measured(key(), e.bounds.size.height)}><NativeTaskRow row={row()} /></View>}</If>}
  </List>;
}

function NativeTaskRow(props: { row: ReturnType<TasksSummary['rows']>[number] }) {
  const desktop = platform?.desktop === true;
  const motion = createMotion({ enter: { keyframes: [{ translateY: -4, opacity: 0 }, { translateY: 0, opacity: 1 }], duration: 240, easing: ease } }), done = () => isDone(props.row.status);
  cleanup(motion.stop);
  const textSize = desktop ? 'text-xs' : 'text-sm';
  return <View testID={`composer-task-${props.row.key}`} class={desktop ? 'px-1.5 py-1 rounded-md flex-row items-start gap-2' : 'px-1 py-1 flex-row items-start gap-2'} style={motion.style} accessibilityLabel={`${t(labels[props.row.status])}: ${props.row.todo.content}`} accessibilityState={{ selected: props.row.current }}>
    <View class="pt-0.5"><Each of={[props.row.status]} key={s => s}>{s => <NativeTaskGlyph status={s()} />}</Each></View>
    <If when={props.row.status === 'in_progress'} else={<Text class={done() ? `flex-1 ${textSize} text-muted-foreground line-through` : `flex-1 ${textSize} text-muted-foreground`} style={{ ...(nativeToolPaletteTokens()?.mutedForeground ? { color: nativeToolPaletteTokens()!.mutedForeground } : {}), numberOfLines: 3, opacity: done() ? .6 : 1 }}>{props.row.todo.content}</Text>}>
      <NativeShimmerText active class={`flex-1 ${textSize} text-muted-foreground`} text={props.row.todo.content} shimmerBaseColor={nativeToolPaletteTokens()?.mutedForeground} highlightColor={nativeToolPaletteTokens()?.foreground} style={{ ...(nativeToolPaletteTokens()?.mutedForeground ? { color: nativeToolPaletteTokens()!.mutedForeground } : {}), flex: 1, minWidth: 0, numberOfLines: 3 }} />
    </If>
  </View>;
}
