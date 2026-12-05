import { cleanup, effect, host, lifecycle, List, locale, safeArea, signal, Text, token, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { createScheduledHistory, scheduledRunTarget, type TaskIdentity } from './schedules-state';
import { runtimeEventFrom, type ChatTarget } from './model';
import { language, t } from './i18n';
import { nativeChatTextStyle, nativeTimeFormat } from './appearance';
import { Icon } from './Icon';
import { navigationIconActionClass } from './navigation-actions';
import { SettingsEditorSheetHeader, SettingsErrorToast, SettingsGroup, SettingsRow, settingsActionCompact, settingsPageContent } from './settings-controls';
import { formatCompactRunDuration, resolveRunDurationMs } from '../ui/src/lib/scheduledTaskRunDuration';

export function ScheduledHistoryEmpty() {
  return <View testID="scheduled-history-empty" class="items-center rounded-xl border border-dashed border-border p-6">
    <Icon name="history" size={20} color={token('muted-foreground')} />
    <Text class="mt-2 text-center font-medium text-foreground" style={nativeChatTextStyle('uiLabel')}>{t('sessions.scheduledTasks.history.empty.title')}</Text>
    <Text class="mt-1 text-center text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('sessions.scheduledTasks.history.empty.description')}</Text>
  </View>;
}

/** Owns presentation only; opaque paging and validation stay with the schedule history core. */
export function FeaturesTaskHistory(props: { identity: TaskIdentity; active: boolean; close: () => void; onOpenSession?: (target: ChatTarget) => void }) {
  const history = createScheduledHistory(props.identity), now = signal(Date.now());
  const active = () => props.active && history.current() && lifecycle() === 'active';
  const timestamp = (value: number) => {
    const preference = nativeTimeFormat();
    return new Intl.DateTimeFormat(language() === 'system' ? locale() : language(), { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: preference === '12h' ? true : preference === '24h' ? false : undefined }).format(new Date(value));
  };
  effect(() => { const visible = active(); untracked(() => { if (visible) void history.load(); else history.suspend(); }); });
  effect(() => {
    if (!active() || !history.runs().some(run => run.status === 'running')) return;
    const timer = setInterval(() => now.set(Date.now()), 1000); return () => clearInterval(timer);
  });
  const stop = host.on('runtime.event', value => {
    const event = runtimeEventFrom(value);
    if (active() && event?.key === 'global' && ['scheduled-task-ran', 'yuri:scheduled-task-ran', 'reconnected'].includes(event.type)) void history.load();
  });
  cleanup(stop);
  return <View class="flex-1">
    <SettingsEditorSheetHeader title={t('sessions.scheduledTasks.workspace.views.history')} closeTestID="features-history-close" onClose={props.close}
      actions={<If when={!!history.error()}><Button testID="features-history-retry" class={navigationIconActionClass('sheet')}
        disabled={history.loading()} accessibilityLabel={t('sessions.scheduledTasks.history.retry')} onPress={() => { void history.retry(); }}><Icon name="refresh" size={18} /></Button></If>} />
    <List testID="features-history" class="flex-1" contentStyle={settingsPageContent()} contentInset={{ bottom: safeArea().bottom }} each={history.runs()} keyExtractor={run => run.id} refreshing={history.loading()} onRefresh={() => { void history.load(); }}
      empty={() => <>
        <If when={history.loaded() && !history.error()}><ScheduledHistoryEmpty /></If>
      </>}
      footer={() => <If when={history.loaded() && !history.complete()}><Button testID="features-history-more" class={settingsActionCompact} disabled={history.loading()} onPress={() => { void history.load(true); }}><Text class="text-sm font-medium text-foreground">{t('sessions.scheduledTasks.history.loadMore')}</Text></Button></If>}
    >{run => <SettingsGroup testID={`features-history-run-${run().id}`}>
      <SettingsRow label={run().taskName} description={`${t(run().status === 'running' ? 'sessions.scheduledTasks.dialog.status.running' : run().status === 'success' ? 'sessions.scheduledTasks.dialog.status.success' : 'sessions.scheduledTasks.dialog.status.error')} · ${timestamp(run().startedAt)} · ${formatCompactRunDuration(resolveRunDurationMs(run(), run().status === 'running' ? now() : 0)) ?? '—'}`} layout="stacked">
        <If when={!!run().error}><Text class="text-sm text-destructive">{run().error}</Text></If>
      </SettingsRow>
      <If when={!!props.onOpenSession && !!scheduledRunTarget(run())}><SettingsRow separated>
        <Button testID={`features-history-session-${run().id}`} class={settingsActionCompact} onPress={() => { const target = scheduledRunTarget(run()); if (target && active()) props.onOpenSession?.(target); }}>
          <Text class="text-sm font-medium text-foreground">{t('sessions.scheduledTasks.history.openSession')}</Text>
        </Button>
      </SettingsRow></If>
    </SettingsGroup>}</List>
    <SettingsErrorToast testID="features-history-error" title={!!history.error() && t('sessions.scheduledTasks.history.error.title')} />
  </View>;
}
