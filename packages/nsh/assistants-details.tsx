import { cleanup, effect, lifecycle, signal, Text, untracked, View } from 'nsh';
import { AlertDialog, Button } from 'nsh/base';
import { BotEditor } from './features';
import { AssistantChannels } from './assistants-channels';
import { assistantRequest, assistantScheduledFallback, assistantScheduledTasks, assistantURL, clearAssistantHistory, type AssistantFence } from './assistants-core';
import { t } from './i18n';
import { record, text, type Row } from './model';
import { createPageOperations } from './page-operations';
import { SettingsGroup, SettingsRow, settingsAction } from './settings-controls';

export type AssistantDetailsProps = {
  bot: Row;
  onDone: () => void;
  onOpenTask?: (item: Row) => void;
  active?: boolean;
  /** The owning integration supplies localized copy; history wipe is not Bot deletion. */
  historyActions?: { clearLabel: string; confirmDescription: string; clearedLabel: string };
  onHistoryCleared?: (assistantID: string, generation: number) => void;
};

function scheduleLabel(task: Row) {
  const schedule = record(task.schedule), kind = text(schedule.kind), timezone = text(schedule.timezone);
  const time = Array.isArray(schedule.times) ? schedule.times.filter(value => typeof value === 'string').join(', ') : text(schedule.time);
  if (kind === 'daily') return t(timezone ? 'sessions.scheduledTasks.dialog.schedule.dailyWithTimezone' : 'sessions.scheduledTasks.dialog.schedule.daily', { time, timezone });
  if (kind === 'weekly') {
    const keys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
    const days = Array.isArray(schedule.weekdays) ? schedule.weekdays.filter((value): value is number => typeof value === 'number' && value >= 0 && value < 7 && Number.isInteger(value)).map(day => t(`sessions.scheduledTasks.dialog.schedule.weekdayShort.${keys[day]}`)).join(', ') : '';
    return t(timezone ? 'sessions.scheduledTasks.dialog.schedule.weeklyWithTimezone' : 'sessions.scheduledTasks.dialog.schedule.weekly', { days, time, timezone });
  }
  if (kind === 'once') return t(timezone ? 'sessions.scheduledTasks.dialog.schedule.onceWithTimezone' : 'sessions.scheduledTasks.dialog.schedule.once', { date: text(schedule.date), time, timezone });
  if (kind === 'cron') return t(timezone ? 'sessions.scheduledTasks.dialog.schedule.cronWithTimezone' : 'sessions.scheduledTasks.dialog.schedule.cron', { cron: text(schedule.cron), timezone });
  return t('assistants.contact.card.schedule.timeUnavailable');
}
function taskStatus(task: Row) {
  const status = text(record(task.state).lastStatus);
  if (task.enabled === false) return t('sessions.scheduledTasks.dialog.taskToggle.paused');
  return t(status === 'running' ? 'sessions.scheduledTasks.dialog.status.running' : status === 'success' ? 'sessions.scheduledTasks.dialog.status.success' : status === 'error' ? 'sessions.scheduledTasks.dialog.status.error' : 'sessions.scheduledTasks.dialog.status.idle');
}

/** Saved Bot settings uses the same draft/revision owner as creation. No synthetic contact messages or guessed routes. */
export function AssistantDetails(props: AssistantDetailsProps) {
  const operations = createPageOperations(() => props.active !== false);
  let alive = true, sequence = 0;
  cleanup(() => { alive = false; });
  const fence = { current: () => alive && operations.current() };
  const tasks = signal<Row[]>([]), loading = signal(true), incomplete = signal(false);
  const clearing = signal(false), historyError = signal(''), historyNotice = signal('');
  // A reset has no operation receipt: a later GET alone cannot prove this reset.
  let historyPending = false;
  operations.onRetire(() => { sequence++; loading.set(false); clearing.set(false); });
  async function clearHistory() {
    const copy = props.historyActions;
    if (!copy || clearing() || !fence.current()) return;
    const captured: AssistantFence = operations.capture();
    clearing.set(true); historyError.set(''); historyNotice.set('');
    try {
      if (historyPending) {
        await assistantRequest(captured, assistantURL(text(props.bot.id), '/contact/messages?limit=1'));
        if (captured.current()) historyError.set(t('assistants.state.unavailable'));
        return;
      }
      const answer = await AlertDialog.show({ title: copy.clearLabel, description: copy.confirmDescription, actions: [{ id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' }, { id: 'clear', label: copy.clearLabel, role: 'destructive' }] });
      if (!captured.current() || answer.action !== 'clear') return;
      const result = await clearAssistantHistory({ current: captured.current, request: (path, method, body) => {
        if (method === 'POST') historyPending = true;
        return captured.request(path, method, body);
      } }, props.bot);
      if (!captured.current()) return;
      historyPending = false;
      historyNotice.set(copy.clearedLabel);
      props.onHistoryCleared?.(text(props.bot.id), Number(result.generation));
    } catch (failure) { if (captured.current()) historyError.set(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (captured.current()) clearing.set(false); }
  }
  async function load() {
    if (!fence.current() || props.active === false || lifecycle() !== 'active') return;
    const captured: AssistantFence = operations.capture();
    const attempt = ++sequence;
    loading.set(true);
    try {
      const page = await assistantRequest(captured, assistantURL(text(props.bot.id), '/scheduled-tasks'));
      if (!captured.current() || attempt !== sequence) return;
      const mapped = assistantScheduledTasks(page, tasks());
      tasks.set(mapped.tasks); incomplete.set(mapped.incomplete);
    } catch {
      if (!captured.current() || attempt !== sequence) return;
      incomplete.set(true);
      try {
        const [contact, global] = await Promise.all([
          assistantRequest(captured, assistantURL(text(props.bot.id), '/contact/messages?limit=30')),
          assistantRequest(captured, '/api/yuri/scheduled-tasks'),
        ]);
        if (!captured.current() || attempt !== sequence) return;
        const fallback = assistantScheduledFallback(contact, global, tasks());
        tasks.set(fallback.tasks);
      } catch { /* Failed fallback leaves the last valid tasks and the incomplete state intact. */ }
    }
    finally { if (captured.current() && attempt === sequence) loading.set(false); }
  }
  effect(() => { if (props.active !== false && lifecycle() === 'active' && fence.current()) untracked(() => { void load(); }); else { sequence++; loading.set(false); } });
  return <BotEditor bot={props.bot} active={props.active !== false && operations.displayCurrent()} onDone={props.onDone}>
    <If when={loading() || tasks().length > 0 || !incomplete()}>
      <SettingsGroup label={t('assistants.settings.scheduledTasks.title')}>
        <If when={loading() && tasks().length === 0}><SettingsRow description={t('common.loading')} /></If>
        <Each of={tasks()}>{(entry, index) => <SettingsRow label={text(record(entry().task).name)} separated={index() > 0}
          description={`${scheduleLabel(record(entry().task))} · ${taskStatus(record(entry().task))}`}
          labelDisabled={!props.onOpenTask || !fence.current()} accessibilityLabel={t('assistants.settings.scheduledTasks.open', { name: text(record(entry().task).name) })}
          onLabelPress={() => { if (fence.current()) props.onOpenTask?.(entry()); }} />}</Each>
        <If when={!loading() && !incomplete() && !tasks().length}><SettingsRow description={t('assistants.settings.scheduledTasks.empty')} /></If>
      </SettingsGroup>
    </If>
    <AssistantChannels bot={props.bot} active={props.active !== false && operations.displayCurrent()} />
    <If when={!!props.historyActions}><View class="gap-2"><Button testID="assistant-clear-history" class={settingsAction} disabled={clearing() || !fence.current()} onPress={() => { void clearHistory(); }}><Text class="text-foreground">{props.historyActions?.clearLabel}</Text></Button><If when={!!historyError()}><Text role="alert" class="text-muted-foreground">{historyError()}</Text></If><If when={!!historyNotice()}><Text class="text-muted-foreground">{historyNotice()}</Text></If></View></If>
  </BotEditor>;
}
