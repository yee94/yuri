import { computed, effect, lifecycle, List, locale, platform, safeArea, signal, Text, token, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { createInterval, createRuntimeEvent } from './kit';
import { createScheduledHistory, isScriptRun, scheduledRunTarget, type TaskIdentity } from './schedules-state';
import { foldRuns, runStatusLabel, skipReasonText } from './schedules-script';
import { ScheduleRunGroupDetail } from './schedules-script-ui';
import type { ChatTarget } from './model';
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
  const groups = computed(() => foldRuns(history.runs())), opened = signal('');
  const active = () => props.active && history.current() && lifecycle() === 'active';
  const timestamp = (value: number) => {
    const pref = nativeTimeFormat();
    return new Intl.DateTimeFormat(language() === 'system' ? locale() : language(), { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: pref === '12h' ? true : pref === '24h' ? false : undefined }).format(new Date(value));
  };
  effect(() => { const visible = active(); untracked(() => { if (visible) void history.revalidate(); else history.suspend(); }); });
  createInterval(() => now.set(Date.now()), () => active() && history.runs().some(r => r.status === 'running') ? 1000 : false);
  createRuntimeEvent({ events: ['scheduled-task-ran', 'yuri:scheduled-task-ran', 'reconnected'], active }, () => { void history.load(); });
  const isDesktop = () => platform?.desktop === true;
  return <View class="flex-1">
    <SettingsEditorSheetHeader title={t('sessions.scheduledTasks.workspace.views.history')} closeTestID="features-history-close" onClose={props.close}
      actions={<If when={!!history.error()}><Button testID="features-history-retry" class={isDesktop() ? 'size-7 rounded-md items-center justify-center hover:bg-accent active:bg-accent disabled:opacity-40' : navigationIconActionClass('sheet')}
        disabled={history.loading()} accessibilityLabel={t('sessions.scheduledTasks.history.retry')} onPress={() => { void history.retry(); }}><Icon name="refresh" size={isDesktop() ? 15 : 18} /></Button></If>} />
    <List testID="features-history" class="flex-1" contentStyle={settingsPageContent()} contentInset={{ bottom: safeArea().bottom }} each={groups()} keyExtractor={g => g.head.id} refreshing={isDesktop() ? undefined : history.loading()} onRefresh={isDesktop() ? undefined : () => { void history.load(); }}
      empty={() => <If when={history.loaded() && !history.error()}><ScheduledHistoryEmpty /></If>}
      footer={() => <If when={history.loaded() && !history.complete()}><Button testID="features-history-more" class={settingsActionCompact} disabled={history.loading()} onPress={() => { void history.load(true); }}><Text class="text-sm font-medium text-foreground">{t('sessions.scheduledTasks.history.loadMore')}</Text></Button></If>}
    >{group => {
      const run = () => group().head;
      const openSession = (target: ChatTarget) => props.onOpenSession?.(target);
      return <View class="gap-3"><SettingsGroup testID={`features-history-run-${run().id}`}>
      <SettingsRow label={run().taskName} description={`${runStatusLabel(run())} · ${timestamp(run().startedAt)} · ${formatCompactRunDuration(resolveRunDurationMs(run(), run().status === 'running' ? now() : 0)) ?? '—'}`} layout="stacked">
        <If when={!!skipReasonText(run())}><Text class="text-sm text-muted-foreground">{skipReasonText(run())}</Text></If>
        <If when={group().runs.length > 1}><Text class="text-xs text-muted-foreground">{t('sessions.scheduledTasks.script.run.folded', { count: group().runs.length })}</Text></If>
      </SettingsRow>
      <If when={isScriptRun(run())}><SettingsRow separated><Button class={settingsActionCompact} onPress={() => opened.set(opened() === run().id ? '' : run().id)}><Text class="text-sm text-foreground">{t('sessions.scheduledTasks.script.run.open')}</Text></Button></SettingsRow></If>
      <If when={!!props.onOpenSession && !!scheduledRunTarget(run())}><SettingsRow separated>
        <Button testID={`features-history-session-${run().id}`} class={settingsActionCompact} onPress={() => { const target = scheduledRunTarget(run()); if (target && active()) props.onOpenSession?.(target); }}>
          <Text class="text-sm font-medium text-foreground">{t('sessions.scheduledTasks.history.openSession')}</Text>
        </Button>
      </SettingsRow></If>
    </SettingsGroup><If when={opened() === run().id}><ScheduleRunGroupDetail runs={group().runs} active={active} onOpenSession={openSession} /></If></View>;
    }}</List>
    <SettingsErrorToast testID="features-history-error" title={!!history.error() && t('sessions.scheduledTasks.history.error.title')} />
  </View>;
}
