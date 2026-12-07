import { showNativeConfirm } from './confirm-dialog';
import { BotEditor } from './features';
import { AssistantChannels } from './assistants-channels';
import { assistantRequest, assistantScheduledFallback, assistantScheduledTasks, assistantURL, clearAssistantHistory } from './assistants-core';
import { t } from './i18n';
import { record, text, type Row } from './model';
import { createMutation, createQuery, createQueryClient, createScopeLane } from './kit';
import { scheduledStatusLabel, scheduleSummary } from './schedules-state';
import { SettingsFeedback, SettingsGroup, SettingsRow } from './settings-controls';

export type AssistantDetailsProps = {
  bot: Row; onDone: () => void; onOpenTask?: (item: Row) => void; active?: boolean;
  /** The owning integration supplies localized copy; history wipe is not Bot deletion. */
  historyActions?: { clearLabel: string; confirmDescription: string; clearedLabel: string };
  onHistoryCleared?: (assistantID: string, generation: number) => void;
};

/** Saved Bot settings uses the same draft/revision owner as creation. No synthetic contact messages or guessed routes. */
export function AssistantDetails(props: AssistantDetailsProps) {
  const lane = createScopeLane({ active: () => props.active !== false });
  // A reset has no operation receipt: a later GET alone cannot prove this reset.
  let historyPending = false;
  const tasksQuery = createQuery<{ tasks: Row[]; incomplete: boolean }>({
    lane, client: createQueryClient(), staleTime: 0, initialData: { tasks: [], incomplete: false },
    key: () => ['assistant-tasks', text(props.bot.id)],
    queryFn: async ctx => {
      const prev = ctx.previous?.tasks ?? [];
      try { return assistantScheduledTasks(await assistantRequest(ctx, assistantURL(text(props.bot.id), '/scheduled-tasks')), prev); }
      catch {
        if (!ctx.current()) return ctx.previous ?? { tasks: [], incomplete: true };
        try {
          const [contact, global] = await Promise.all([assistantRequest(ctx, assistantURL(text(props.bot.id), '/contact/messages?limit=30')), assistantRequest(ctx, '/api/yuri/scheduled-tasks')]);
          return { tasks: assistantScheduledFallback(contact, global, prev).tasks, incomplete: true };
        } catch { /* Failed fallback leaves the last valid tasks and the incomplete state intact. */ return { tasks: prev, incomplete: true }; }
      }
    },
  });
  lane.onRetire(() => tasksQuery.invalidate());

  const clearMut = createMutation<void, string>({
    lane, successNotice: msg => msg,
    mutationFn: async (_input, ctx) => {
      const copy = props.historyActions;
      if (!copy) return '';
      if (historyPending) { await assistantRequest(ctx, assistantURL(text(props.bot.id), '/contact/messages?limit=1')); throw new Error(t('assistants.state.unavailable')); }
      const ans = await showNativeConfirm({ title: copy.clearLabel, description: copy.confirmDescription, actions: [{ id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' }, { id: 'clear', label: copy.clearLabel, role: 'destructive' }] });
      if (!ctx.current() || ans.action !== 'clear') return '';
      const res = await clearAssistantHistory({ current: ctx.current, request: (p, m, b) => { if (m === 'POST') historyPending = true; return ctx.request(p, m, b); } }, props.bot);
      if (!ctx.current()) return '';
      historyPending = false; props.onHistoryCleared?.(text(props.bot.id), Number(res.generation));
      return copy.clearedLabel;
    },
  });

  const load = () => tasksQuery.refetch(true), clearHistory = async () => { if (props.historyActions) await clearMut.mutateAsync(undefined); };
  const clearing = clearMut.isPending, historyError = clearMut.error, historyNotice = clearMut.notice;
  const tasks = () => tasksQuery.data()?.tasks ?? [], loading = tasksQuery.isFetching, incomplete = () => tasksQuery.data()?.incomplete === true;
  const taskStatus = (task: Row) => task.enabled === false ? t('sessions.scheduledTasks.dialog.taskToggle.paused') : scheduledStatusLabel(record(task.state).lastStatus);

  return <BotEditor bot={props.bot} active={props.active !== false && lane.displayCurrent()} onDone={props.onDone}
    footerActions={props.historyActions ? [{ id: 'clear-history', testID: 'assistant-clear-history', label: props.historyActions.clearLabel, tone: 'destructive', disabled: clearing() || !lane.current(), onPress: () => { void clearHistory(); } }] : undefined}
    overlay={<SettingsFeedback testID="assistant-history-feedback" state={{ error: historyError, notice: historyNotice }} />}>
    <If when={loading() || tasks().length > 0 || !incomplete()}>
      <SettingsGroup label={t('assistants.settings.scheduledTasks.title')}>
        <Each of={tasks()}>{(entry, idx) => <SettingsRow label={text(record(entry().task).name)} separated={idx() > 0} description={`${scheduleSummary(record(entry().task), true, true)} · ${taskStatus(record(entry().task))}`} labelDisabled={!props.onOpenTask || !lane.current()} accessibilityLabel={t('assistants.settings.scheduledTasks.open', { name: text(record(entry().task).name) })} onLabelPress={() => { if (lane.current()) props.onOpenTask?.(entry()); }} />}</Each>
        <If when={!loading() && !incomplete() && !tasks().length}><SettingsRow description={t('assistants.settings.scheduledTasks.empty')} /></If>
      </SettingsGroup>
    </If>
    <AssistantChannels bot={props.bot} active={props.active !== false && lane.displayCurrent()} />
  </BotEditor>;
}
