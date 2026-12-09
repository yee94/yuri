import { isTodoFinished, toTodoStatus, type TodoListItem } from '../ui/src/components/chat/todo/todoStatus';
import { record, text, type Message } from './model';

export type NativeTask = TodoListItem & { priority: string };
const rejected = new Set(['error', 'aborted', 'failed', 'cancelled', 'canceled', 'timeout']);

/** Exact Web precedence; fallback arrays convey content only, never live execution. */
export const resolveTaskSources = (transcript: readonly NativeTask[] | undefined, live: readonly NativeTask[] | undefined, persisted: readonly NativeTask[] | undefined): readonly NativeTask[] =>
  transcript ?? (live?.length ? live : persisted ?? []);

/** Native raw inputs are JSON strings; projected/legacy inputs are already objects. */
const taskInput = (value: unknown): unknown => { if (typeof value !== 'string') return value; try { return JSON.parse(value); } catch { return undefined; } };
const normalizeTasks = (value: unknown[]): NativeTask[] => value.flatMap(v => {
  const item = record(v);
  return typeof item.content === 'string' && typeof item.status === 'string'
    ? [{ content: item.content, status: item.status, priority: typeof item.priority === 'string' ? item.priority : 'medium', ...(typeof item.id === 'string' && item.id ? { id: item.id } : {}) }] : [];
});

/**
 * Matches Web projectLatestTodosFromTranscript, whose module imports browser stores.
 * Main invokes this on tool/revert authority changes, not input edits/text deltas.
 * Only the selected raw input is retained; message arrays and history are not cached.
 */
export function createTasksProjection() {
  let previousInput: unknown, previousTasks: NativeTask[] | undefined;
  return (messages: readonly Message[], revertMessageID?: string): NativeTask[] | undefined => {
    const cut = revertMessageID ? messages.findIndex(m => m.id === revertMessageID) : -1;
    for (let i = (cut >= 0 ? cut : messages.length) - 1; i >= 0; i--) {
      const parts = messages[i]!.content ?? messages[i]!.tools;
      for (let j = parts.length - 1; j >= 0; j--) {
        const part = parts[j]!, state = record(part.state);
        if (part.type !== 'tool' || (text(part.name) || text(part.tool)).trim().toLowerCase() !== 'todowrite' || rejected.has(text(state.status).trim().toLowerCase())) continue;
        if (state.input === previousInput && previousTasks !== undefined) return previousTasks;
        const todos = record(taskInput(state.input)).todos;
        if (!Array.isArray(todos)) continue;
        previousInput = state.input; return previousTasks = normalizeTasks(todos);
      }
    }
    return undefined;
  };
}

/** Historical tasks describe a plan, never execution. Only liveWorking drives animation. */
export function summarizeTasks(todos: readonly TodoListItem[], liveWorking: boolean) {
  const visible = todos.filter(t => t.status !== 'cancelled');
  const completed = visible.filter(t => t.status === 'completed').length, active = visible.filter(t => t.status === 'in_progress').length;
  const left = visible.filter(t => t.status === 'in_progress' || t.status === 'pending').length;
  const working = visible.findIndex(t => t.status === 'in_progress'), activeIndex = working >= 0 ? working : visible.findIndex(t => t.status === 'pending');
  return {
    visible, completed, total: visible.length, active, left, activeIndex, show: left > 0, spinning: liveWorking,
    rows: () => visible.map((todo, i) => ({ todo, key: todo.id ? `${todo.id}:${i}` : `${i}:${todo.content}`, current: i === activeIndex, status: liveWorking && working < 0 && i === activeIndex && todo.status === 'pending' ? 'in_progress' as const : toTodoStatus(todo.status) })),
  };
}
export type TasksSummary = ReturnType<typeof summarizeTasks>;

/**
 * Work-status column todo projection matching Web `WorkStatusTodos` + `TodoList`.
 * Cancelled items stay visible (struck through) and `allDone` is true once every
 * item is completed or cancelled.
 */
export function summarizeWorkStatusTasks(todos: readonly TodoListItem[], liveWorking: boolean) {
  const items = todos.filter(todo => todo.content.length > 0);
  const completed = items.filter(todo => todo.status === 'completed').length;
  const finished = items.filter(isTodoFinished).length;
  const total = items.length;
  const allDone = total > 0 && finished === total;
  const working = items.findIndex(todo => todo.status === 'in_progress');
  const activeIndex = working >= 0 ? working : items.findIndex(todo => todo.status === 'pending');
  return {
    items,
    completed,
    total,
    allDone,
    spinning: liveWorking && !allDone,
    activeIndex,
    rows: () =>
      items.map((todo, i) => {
        const rawStatus = toTodoStatus(todo.status);
        return {
          todo,
          key: todo.id ? `${todo.id}:${i}` : `${i}:${todo.content}`,
          current: i === activeIndex,
          status: liveWorking && working < 0 && i === activeIndex && rawStatus === 'pending' ? ('in_progress' as const) : rawStatus,
        };
      }),
  };
}
export type WorkStatusTasksSummary = ReturnType<typeof summarizeWorkStatusTasks>;

export type ChatStatusPopover = 'tasks' | 'changes' | null;
/** Phone StatusRow has exactly one open surface. Changes must consume this same owner. */
export function createChatStatusPopovers(notify: () => void = () => {}) {
  let opened: ChatStatusPopover = null;
  const set = (next: ChatStatusPopover) => { if (opened !== next) { opened = next; notify(); } };
  const toggle = (kind: 'tasks' | 'changes') => (open: boolean) => set(open ? kind : opened === kind ? null : opened);
  return { opened: () => opened, tasks: toggle('tasks'), changes: toggle('changes'), close: () => set(null) };
}
