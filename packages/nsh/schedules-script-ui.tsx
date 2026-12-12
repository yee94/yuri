import { computed, lifecycle, signal, Text, View } from 'nsh';
import { Editor, type EditorDecoration, type EditorRef } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { t } from './i18n';
import { createInterval, createMutation, createQuery, createRuntimeEvent } from './kit';
import { SettingsActionButton, SettingsField, SettingsGroup, SettingsRow, SettingsSpinner, SettingsTextInput, SettingsValue } from './settings-controls';
import { scheduledRunTarget, type ScheduledTaskRun } from './schedules-state';
import { callerLabel, createScriptAiGenerator, createScriptDryRun, formatTraceMs, readScriptRun, runCancelPath, runDetailPath, runStatusLabel, scriptErrorInfo, skipReasonText, traceCallName, traceFailure, traceMarks, traceSession, type GeneratedTaskDraft } from './schedules-script';
import type { ChatTarget } from './model';
import { missingScriptToolLabels, readScriptCompletions, scriptCompletions } from './schedules-script-api';

const completionTriggers = ['.'];

export function ScheduleDependencyWarning(props: { dependencies: unknown }) {
  const labels = computed(() => missingScriptToolLabels(props.dependencies));
  return <If when={labels().length > 0}><SettingsRow layout="stacked">
    <Text testID="scheduled-script-missing-dependencies" class="text-sm text-destructive">{t('sessions.scheduledTasks.script.dependencies.unavailable', { tools: labels().join(', ') })}</Text>
  </SettingsRow></If>;
}

export function ScheduleCode(props: { source: string; label: string; onChange?: (source: string) => void; active?: boolean; disabled?: boolean; line?: number; trace?: ScheduledTaskRun['trace'] }) {
  let editor: EditorRef | undefined;
  const catalog = props.onChange ? createQuery<ReturnType<typeof readScriptCompletions>>({
    key: () => ['scheduled-script-api'], active: () => props.active !== false && lifecycle() === 'active',
    keepPreviousData: false, staleTime: 60_000,
    queryFn: async ({ request }) => readScriptCompletions(await request('/api/yuri/scripts/api')),
  }) : undefined;
  const style = () => nativeChatTextStyle('code');
  const position = (line: number) => ({ line: line - 1, column: 0 });
  const diagnostics = computed(() => props.line ? [{ range: { start: position(props.line), end: position(props.line) }, severity: 'error' as const, message: t('sessions.scheduledTasks.script.run.errorLine', { line: props.line }) }] : []);
  const decorations = computed<EditorDecoration[]>(() => Object.entries(traceMarks(props.trace)).map(([line, status]) => {
    const at = position(Number(line));
    return { range: { start: at, end: at }, gutter: { class: status === 'fail' ? 'bg-destructive' : 'bg-muted-foreground' } };
  }));
  return <Editor ref={node => { editor = node; }} testID={props.onChange ? 'scheduled-script-source' : undefined} accessibilityLabel={props.label} value={props.source}
    language="javascript" fontFamily={style().fontFamily} fontSize={style().fontSize} lineHeight={style().lineHeight} lineNumbers softWrap
    readOnly={!props.onChange || props.disabled} diagnostics={diagnostics()} decorations={decorations()} minRows={props.onChange ? 9 : 3} maxRows={16}
    folding={false} completion={!!catalog?.data() && !props.disabled} completionTriggerCharacters={completionTriggers} scrollBeyondLastLine={false} class="rounded-lg border border-border bg-background"
    onCompletionRequest={event => {
      const items = scriptCompletions(catalog?.data(), props.source, event);
      editor?.presentCompletions(event.id, items, items.some(item => !!item.range));
    }}
    onChange={event => props.onChange?.(event.value)} />;
}

export function ScheduleRunReport(props: { run: ScheduledTaskRun; snapshot?: boolean; onOpenSession?: (target: ChatTarget) => void }) {
  const error = computed(() => scriptErrorInfo(props.run));
  const reason = () => skipReasonText(props.run);
  const target = () => scheduledRunTarget(props.run);
  return <View class="gap-3" testID="scheduled-script-report">
    <SettingsGroup>
      <SettingsRow label={runStatusLabel(props.run)} description={new Date(props.run.startedAt).toLocaleString()}><If when={props.run.durationMs !== null}><SettingsValue numeric>{formatTraceMs(props.run.durationMs ?? 0)}</SettingsValue></If></SettingsRow>
      <SettingsRow separated label={t('sessions.scheduledTasks.script.run.trigger')}><SettingsValue>{t(`sessions.scheduledTasks.history.trigger.${props.run.trigger}`)}</SettingsValue></SettingsRow>
      <If when={!!props.run.event}><SettingsRow separated layout="stacked" label={t('sessions.scheduledTasks.script.run.event')}><Text class="font-mono text-xs text-muted-foreground">{JSON.stringify(props.run.event, null, 2)}</Text></SettingsRow></If>
      <If when={!!props.run.caller}><SettingsRow separated label={t('sessions.scheduledTasks.script.run.caller')}><SettingsValue>{callerLabel(props.run)}</SettingsValue></SettingsRow></If>
      <If when={!!reason()}><SettingsRow separated layout="stacked"><Text class="text-sm text-muted-foreground">{reason()}</Text></SettingsRow></If>
      <If when={!!error()}><SettingsRow separated layout="stacked"><Text class={props.run.status === 'error' ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}>{error()?.line ? `${t('sessions.scheduledTasks.script.run.errorLine', { line: error()!.line! })} · ` : ''}{error()?.title}</Text><If when={!!error()?.detail || !!error()?.hint}><Text class="text-sm text-foreground">{error()?.detail ?? error()?.hint}</Text></If></SettingsRow></If>
      <If when={!!target() && !!props.onOpenSession}><SettingsRow separated><SettingsActionButton compact label={t('sessions.scheduledTasks.history.openSession')} onPress={() => { const session = target(); if (session) props.onOpenSession?.(session); }} /></SettingsRow></If>
    </SettingsGroup>
    <If when={props.run.result !== undefined && props.run.result !== null}><SettingsField label={t('sessions.scheduledTasks.script.run.result')} layout="stacked"><Text class="font-mono text-sm text-foreground">{JSON.stringify(props.run.result, null, 2)}</Text></SettingsField></If>
    <If when={!!props.run.logs}><SettingsField label={t('sessions.scheduledTasks.script.run.logs')} layout="stacked"><Text class="font-mono text-xs text-foreground">{props.run.logs}</Text></SettingsField></If>
    <If when={!!props.run.trace?.length}><SettingsGroup label={t('sessions.scheduledTasks.script.run.trace')}>
      <Each of={props.run.trace ?? []} key={entry => entry.seq}>{(entry, index) => {
        const session = () => traceSession(entry());
        return <SettingsRow separated={index() > 0} layout="stacked">
        <View class="flex-row items-center justify-between gap-2"><Text class="flex-1 font-mono text-sm text-foreground">{entry().line > 0 ? `L${entry().line} · ` : ''}{traceCallName(entry())}</Text><Text class={entry().ok ? 'text-xs text-muted-foreground' : 'text-xs text-destructive'}>{scheduledCallStatus(entry().ok)} · {formatTraceMs(entry().durationMs)}</Text></View>
        <Text class="font-mono text-xs text-muted-foreground">{entry().args}</Text>
        <If when={entry().ok ? !!entry().result : true}><Text class={entry().ok ? 'font-mono text-xs text-foreground' : 'text-xs text-destructive'}>{entry().ok ? entry().result : traceFailure(entry())}</Text></If>
        <If when={!!props.onOpenSession && !!session()?.directory}><View class="items-start"><SettingsActionButton compact label={t('sessions.scheduledTasks.history.openSession')} onPress={() => {
          const value = session(); if (value?.directory) props.onOpenSession?.({ kind: 'session', id: value.id, directory: value.directory, title: props.run.taskName });
        }} /></View></If>
      </SettingsRow>;
      }}</Each>
    </SettingsGroup></If>
    <If when={props.snapshot && typeof props.run.sourceSnapshot === 'string'}><SettingsGroup label={t('sessions.scheduledTasks.script.run.source')}><ScheduleCode source={props.run.sourceSnapshot ?? ''} label={t('sessions.scheduledTasks.script.run.source')} line={error()?.line} trace={props.run.trace} /></SettingsGroup></If>
  </View>;
}

const scheduledCallStatus = (ok: boolean) => t(ok ? 'sessions.scheduledTasks.dialog.status.success' : 'sessions.scheduledTasks.dialog.status.error');

export function ScheduleRunDetail(props: { initial: ScheduledTaskRun; active: () => boolean; onOpenSession: (target: ChatTarget) => void }) {
  const visible = () => props.active() && lifecycle() === 'active';
  const query = createQuery<ScheduledTaskRun>({ active: visible, key: () => ['scheduled-script-run', props.initial.id], staleTime: 60_000,
    queryFn: async ({ request }) => {
      const run = readScriptRun(await request(runDetailPath(props.initial.id)));
      if (!run || run.id !== props.initial.id) throw new Error('invalid_run');
      return run;
    },
  });
  const run = () => query.data() ?? props.initial;
  const refresh = () => { if (!query.isFetching()) query.invalidate(); };
  const cancelling = signal(false), cancelError = signal(false);
  const cancel = createMutation({ lane: query.lane, mutationFn: async (_: void, { request }) => request(runCancelPath(props.initial.id), 'POST') });
  createRuntimeEvent({ events: ['scheduled-task-ran', 'yuri:scheduled-task-ran', 'reconnected'], active: () => visible() && run().status === 'running', debounceMs: 120 }, refresh);
  createInterval(() => { if (!query.isFetching()) refresh(); }, () => visible() && run().status === 'running' ? 3000 : false);
  return <View class="gap-3" testID="scheduled-run-detail">
    <If when={run().status === 'running'}><SettingsActionButton compact label={t(cancelling() ? 'sessions.scheduledTasks.script.run.cancelling' : 'sessions.scheduledTasks.script.run.cancel')} disabled={cancelling() || !visible()} onPress={() => {
      cancelling.set(true); cancelError.set(false);
      void cancel.mutateAsync().then(result => { cancelError.set(result === undefined || !!cancel.error()); refresh(); }).finally(() => cancelling.set(false));
    }} /></If>
    <If when={cancelError()}><Text class="text-sm text-destructive">{t('native.feedback.operation')}</Text></If>
    <ScheduleRunReport run={run()} snapshot onOpenSession={props.onOpenSession} />
  </View>;
}

export function ScheduleRunGroupDetail(props: { runs: ScheduledTaskRun[]; active: () => boolean; onOpenSession: (target: ChatTarget) => void }) {
  const selected = signal('');
  const run = () => props.runs.find(candidate => candidate.id === selected()) ?? props.runs[0];
  return <View class="gap-3">
    <If when={props.runs.length > 1}><View class="flex-row flex-wrap gap-1"><Each of={props.runs} key={item => item.id}>{item => <SettingsActionButton compact label={new Date(item().startedAt).toLocaleString()} disabled={item().id === run()?.id} onPress={() => selected.set(item().id)} />}</Each></View></If>
    <Each of={run() ? [run()!] : []} key={item => item.id}>{item => <ScheduleRunDetail initial={item()} active={props.active} onOpenSession={props.onOpenSession} />}</Each>
  </View>;
}

export function ScheduleDryRun(props: { source: string; name: string; disabled: boolean; request: Parameters<typeof createScriptDryRun>[0]['request']; current: () => boolean; active?: boolean; extraBody?: () => Record<string, unknown> }) {
  const visible = () => props.current() && props.active !== false && lifecycle() === 'active';
  const test = createScriptDryRun({ request: props.request, current: props.current, active: visible });
  const busy = () => ['starting', 'running', 'cancelling'].includes(test.phase());
  createInterval(() => { void test.refresh(); }, () => test.phase() === 'running' || test.phase() === 'cancelling' ? 2000 : false, { active: visible, immediate: true });
  return <View class="gap-3">
    <Text class="text-xs text-muted-foreground">{t('sessions.scheduledTasks.script.run.warning')}</Text>
    <View class="flex-row flex-wrap items-center gap-2">
      <SettingsActionButton compact icon="play" label={t('sessions.scheduledTasks.script.run.try')} disabled={props.disabled || busy() || !props.source.trim()} onPress={() => { void test.start(props.source, props.name, props.extraBody?.()); }} />
      <If when={busy()}><SettingsSpinner active={visible()} size={15} /><Text class="text-sm text-muted-foreground">{t('sessions.scheduledTasks.script.run.running')}</Text></If>
      <If when={busy() && !!test.run()}><SettingsActionButton compact label={t(test.phase() === 'cancelling' ? 'sessions.scheduledTasks.script.run.cancelling' : 'sessions.scheduledTasks.script.run.cancel')} disabled={test.phase() === 'cancelling'} onPress={() => { void test.cancel(); }} /></If>
    </View>
    <If when={test.failed()}><Text class="text-sm text-destructive">{t('sessions.scheduledTasks.script.run.startFailed')}</Text></If>
    <If when={test.cancelFailed()}><Text class="text-sm text-destructive">{t('native.feedback.operation')}</Text></If>
    <If when={!!test.run() && !busy()}><ScheduleRunReport run={test.run()!} snapshot={test.run()?.sourceSnapshot !== props.source} /></If>
  </View>;
}

export function ScheduleAiGenerator(props: {
  disabled: boolean;
  request: Parameters<typeof createScriptAiGenerator>[0]['request'];
  current: () => boolean;
  active?: boolean;
  buildPayload: (prompt: string) => Record<string, unknown>;
  onApply: (draft: GeneratedTaskDraft) => void;
}) {
  const prompt = signal('');
  const visible = () => props.current() && props.active !== false && lifecycle() === 'active';
  const gen = createScriptAiGenerator({ request: props.request, current: props.current, active: visible, onApplied: props.onApply });
  const busy = () => ['starting', 'running', 'cancelling'].includes(gen.phase());
  createInterval(() => { void gen.refresh(); }, () => gen.phase() === 'running' || gen.phase() === 'cancelling' ? 1500 : false, { active: visible, immediate: true });
  return <SettingsGroup testID="scheduled-script-ai" label={t('sessions.scheduledTasks.script.ai.label')}>
    <SettingsRow layout="stacked">
      <SettingsTextInput testID="scheduled-script-ai-prompt" value={prompt()} disabled={props.disabled || busy()} multiline fullWidth bordered
        placeholder={t('sessions.scheduledTasks.script.ai.placeholder')}
        accessibilityLabel={t('sessions.scheduledTasks.script.ai.label')}
        onChange={value => prompt.set(value)} />
      <View class="flex-row flex-wrap items-center gap-2">
        <SettingsActionButton testID="scheduled-script-ai-submit" compact icon="sparkling"
          label={t(busy() ? 'sessions.scheduledTasks.script.ai.generating' : 'sessions.scheduledTasks.script.ai.action')}
          disabled={props.disabled || busy() || !prompt().trim()}
          onPress={() => { void gen.start(props.buildPayload(prompt().trim())); }} />
        <If when={busy()}><SettingsSpinner active={visible()} size={15} /></If>
        <If when={gen.phase() === 'running'}><SettingsActionButton testID="scheduled-script-ai-cancel" compact label={t('sessions.scheduledTasks.script.ai.cancel')} onPress={() => { void gen.cancel(); }} /></If>
      </View>
      <If when={gen.phase() === 'done'}><Text testID="scheduled-script-ai-applied" class="text-xs text-muted-foreground">{t('sessions.scheduledTasks.script.ai.applied')}</Text></If>
      <If when={gen.phase() === 'failed' && !!gen.errorKey()}><Text testID="scheduled-script-ai-error" class="text-xs text-destructive">{t(gen.errorKey() === 'noModel' ? 'sessions.scheduledTasks.script.ai.noModel' : 'sessions.scheduledTasks.script.ai.failed')}</Text></If>
    </SettingsRow>
  </SettingsGroup>;
}
