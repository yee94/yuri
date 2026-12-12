import { computed, effect, lifecycle, signal, Text, View } from 'nsh';
import { ModelPicker } from './model-picker';
import type { ModelRef } from './chat-models-helpers';
import { Editor, type EditorDecoration, type EditorRef } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { t } from './i18n';
import { createInterval, createMutation, createQuery, createRuntimeEvent } from './kit';
import { SettingsActionButton, SettingsGroup, SettingsRow, SettingsSpinner, SettingsTextInput } from './settings-controls';
import { RunLogs, RunOverview, RunResult, RunTimeline } from './schedules-run-view';
import { scheduledRunTarget, type ScheduledTaskRun } from './schedules-state';
import { createScriptAiGenerator, createScriptDryRun, readScriptRun, runCancelPath, runDetailPath, scriptErrorInfo, skipReasonText, traceMarks, type GeneratedTaskDraft } from './schedules-script';
import { record, text, type ChatTarget } from './model';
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
  const sourceOpen = signal(false);
  return <View class="gap-3" testID="scheduled-script-report">
    <SettingsGroup>
      <RunOverview run={props.run} />
      <If when={!!reason()}><SettingsRow separated layout="stacked"><Text class="text-sm text-muted-foreground">{reason()}</Text></SettingsRow></If>
      <If when={!!error()}><SettingsRow separated layout="stacked"><Text class={props.run.status === 'error' ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}>{error()?.line ? `${t('sessions.scheduledTasks.script.run.errorLine', { line: error()!.line! })} · ` : ''}{error()?.title}</Text><If when={!!error()?.detail || !!error()?.hint}><Text class="text-sm text-foreground">{error()?.detail ?? error()?.hint}</Text></If></SettingsRow></If>
      <If when={!!target() && !!props.onOpenSession}><SettingsRow separated><SettingsActionButton compact label={t('sessions.scheduledTasks.history.openSession')} onPress={() => { const session = target(); if (session) props.onOpenSession?.(session); }} /></SettingsRow></If>
    </SettingsGroup>
    <If when={!!props.run.trace?.length}><RunTimeline run={props.run} onOpenSession={props.onOpenSession} /></If>
    <If when={props.run.result != null}><RunResult value={props.run.result} label={t('sessions.scheduledTasks.script.run.result')} /></If>
    <If when={!!props.run.logs}><RunLogs logs={props.run.logs ?? ''} /></If>
    <If when={!!props.run.event}><RunResult value={props.run.event} label={t('sessions.scheduledTasks.script.run.event')} /></If>
    <If when={props.snapshot && typeof props.run.sourceSnapshot === 'string'}><SettingsGroup>
      <SettingsRow label={t('sessions.scheduledTasks.script.run.source')}><SettingsActionButton compact testID="run-source-toggle" label={t(sourceOpen() ? 'inlineComment.actions.showLess' : 'inlineComment.actions.showMore')} onPress={() => sourceOpen.set(!sourceOpen())} /></SettingsRow>
      <If when={sourceOpen()}><ScheduleCode source={props.run.sourceSnapshot ?? ''} label={t('sessions.scheduledTasks.script.run.source')} line={error()?.line} trace={props.run.trace} /></If>
    </SettingsGroup></If>
  </View>;
}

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
  initialModel?: ModelRef;
  onBusy: (busy: boolean) => void;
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
  const chosen = signal<ModelRef | undefined>(props.initialModel?.providerID && props.initialModel.modelID ? props.initialModel : undefined);
  const fallback = createQuery<ModelRef | null>({
    active: () => visible() && !chosen(), key: () => ['schedule-generation-model'], keepPreviousData: false,
    queryFn: async ({ request }) => {
      const body = record(await request('/api/yuri/scripts/generation-model'));
      if (body.model === null) return null;
      const model = record(body.model), providerID = text(model.providerID), modelID = text(model.modelID);
      if (!providerID || !modelID) throw new Error('invalid_generation_model');
      return { providerID, modelID };
    },
  });
  const model = () => chosen() ?? fallback.data();
  const generate = () => {
    const selected = model();
    if (!selected || busy() || props.disabled || !prompt().trim()) return;
    chosen.set(selected);
    void gen.start({ ...props.buildPayload(prompt().trim()), preferredProviderID: selected.providerID, preferredModelID: selected.modelID });
  };
  effect(() => props.onBusy(busy()));
  createInterval(() => { void gen.refresh(); }, () => gen.phase() === 'running' ? 1500 : false, { active: visible, immediate: true });
  return <SettingsGroup testID="scheduled-script-ai">
    <View class="p-3 gap-3">
      <SettingsTextInput testID="scheduled-script-ai-prompt" value={prompt()} disabled={props.disabled || busy()} multiline inputStyle={{ minHeight: 72, height: 80, paddingHorizontal: 6, paddingVertical: 4 }}
        placeholder={t('sessions.scheduledTasks.script.ai.placeholder')}
        accessibilityLabel={t('sessions.scheduledTasks.script.ai.label')}
        onChange={value => { prompt.set(value); gen.resetFeedback(); }} />
      <View class="flex-row items-center gap-3">
        <View class="flex-1 min-w-0">
          <ModelPicker testID="scheduled-script-ai-model" fullWidth align="start" showVariants={false} rememberRecent={false}
            value={model() ?? { providerID: '', modelID: '' }} current={props.current} disabled={props.disabled || busy()}
            emptyLabel={t(fallback.isLoading() ? 'common.loading' : 'chat.modelControls.selectModel')}
            accessibilityLabel={t('sessions.scheduledTasks.script.ai.model')}
            onChange={next => { chosen.set(next); gen.resetFeedback(); }} />
        </View>
        <If when={busy()} else={<SettingsActionButton testID="scheduled-script-ai-submit" compact icon="sparkling"
          label={t(gen.phase() === 'failed' ? 'sessions.scheduledTasks.history.retry' : 'sessions.scheduledTasks.script.ai.action')}
          disabled={props.disabled || !model() || !prompt().trim()} onPress={generate} />}>
          <SettingsSpinner active={visible()} size={15} />
          <SettingsActionButton testID="scheduled-script-ai-cancel" compact disabled={gen.phase() !== 'running'} label={t('sessions.scheduledTasks.script.ai.cancel')} onPress={() => { void gen.cancel(); }} />
        </If>
      </View>
      <If when={gen.phase() === 'done'}><Text testID="scheduled-script-ai-applied" class="text-xs text-muted-foreground">{t('sessions.scheduledTasks.script.ai.applied')}</Text></If>
      <If when={!model() && fallback.data() === null}><Text class="text-xs text-destructive">{t('sessions.scheduledTasks.script.ai.noModel')}</Text></If>
      <If when={!model() && !!fallback.error()}><SettingsActionButton compact label={t('sessions.scheduledTasks.history.retry')} onPress={() => fallback.invalidate()} /></If>
      <If when={gen.phase() === 'failed'}><Text role="alert" testID="scheduled-script-ai-error" class="text-xs text-destructive">{t(gen.errorKey() === 'noModel' ? 'sessions.scheduledTasks.script.ai.noModel' : gen.errorKey() === 'invalidOutput' ? 'sessions.scheduledTasks.script.ai.invalidOutput' : 'sessions.scheduledTasks.script.ai.failed')}</Text></If>
    </View>
  </SettingsGroup>;
}
