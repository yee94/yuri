import { computed, lifecycle, locale, signal, Text, View } from 'nsh';
import { token } from './appearance-colors';
import { StaticAssistantAvatar } from './assistants-avatar-live';
import { orderedAssistants, assistantRequest, assistantURL, readAssistantSnapshot, snapshotBots, type AssistantFence } from './assistants-core';
import { Editor, type EditorDecoration, type EditorRef } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { language, t } from './i18n';
import { createInterval, createMutation, createQuery, createRuntimeEvent } from './kit';
import { SettingsActionButton, SettingsGroup, SettingsRow, SettingsSpinner, SettingsTextInput } from './settings-controls';
import { RunLogs, RunOverview, RunResult, RunTimeline } from './schedules-run-view';
import { scheduledRunTarget, taskIdentity, type ScheduledTaskRun } from './schedules-state';
import { createScriptDryRun, describeRunTrace, readScriptRun, runCancelPath, runDetailPath, scriptErrorInfo, skipReasonText, traceMarks } from './schedules-script';
import { id, record, text, type ChatTarget, type Row } from './model';
import { missingScriptToolLabels, readScriptCompletions, scriptCompletions } from './schedules-script-api';
import { app } from './state';

const completionTriggers = ['.'];

export async function readScheduleAssistant(fence: AssistantFence) {
  const snapshot = await readAssistantSnapshot(fence);
  return snapshot.enabled ? orderedAssistants(snapshotBots(snapshot))[0] ?? null : null;
}

export function ScheduleAssistantRequest(props: {
  item?: Row; active: boolean; disabled: boolean;
  submit?: (work: () => Promise<void>) => void; onOpen: (target: ChatTarget) => void;
}) {
  const recipient = createQuery<Row | null>({
    active: () => props.active, key: () => ['schedule-assistant'], keepPreviousData: false,
    invalidateOn: { events: ['assistants-changed', 'yuri:assistants-changed', 'reconnected'], debounceMs: 120 },
    queryFn: readScheduleAssistant,
  });
  const prompt = signal(''), failed = signal(false), sending = signal(false);
  const disabled = () => props.disabled || sending() || !props.active;
  const taskName = () => text(record(props.item?.task).name);
  const placeholder = (bot: Row) => props.item
    ? t('sessions.scheduledTasks.script.assistant.editPlaceholder', { name: text(bot.name), task: taskName() })
    : t('sessions.scheduledTasks.script.assistant.placeholder', { name: text(bot.name) });
  let pending: { botID: string; messageID: string; content: string } | undefined;
  function send(bot: Row) {
    const botID = text(bot.id), input = prompt().trim();
    if (disabled() || !input) return;
    let request = t('sessions.scheduledTasks.script.assistant.request');
    if (props.item) {
      const { projectId, taskId } = taskIdentity(props.item);
      if (!taskId) return;
      request = `${t('sessions.scheduledTasks.script.assistant.edit', { task: taskName() })}\n${JSON.stringify({ projectID: projectId, taskID: taskId })}`;
    }
    const content = `${request}\n${input}`;
    const deliver = async () => {
      if (sending() || !recipient.lane.current()) return;
      const fence = recipient.lane.capture();
      sending.set(true);
      failed.set(false);
      let current: Row | null;
      try {
        current = await readScheduleAssistant(fence);
        if (!props.active || !current || current.id !== botID) { recipient.invalidate(); return; }
        if (pending?.botID !== botID || pending.content !== content) pending = { botID, content, messageID: id() };
        const { messageID } = pending;
        const ack = await assistantRequest(fence, assistantURL(botID, '/messages'), 'POST', {
          messageID, parts: [{ type: 'text', text: content }], language: language() === 'system' ? locale() : language(),
        });
        if (ack.admitted !== true || ack.messageID !== messageID) throw new Error('invalid_admission');
      } catch {
        if (fence.current()) failed.set(true);
        return;
      } finally {
        sending.set(false);
      }
      pending = undefined;
      prompt.set('');
      if (props.active) props.onOpen({ kind: 'assistant', id: botID, title: text(current.name), directory: text(current.effectiveWorkspacePath) });
    };
    if (props.submit) props.submit(deliver);
    else void deliver();
  }
  return <Each of={recipient.data() ? [recipient.data()!] : []} key={bot => text(bot.id)}>{bot =>
    <SettingsGroup testID="scheduled-assistant-request">
      <View class="p-3 gap-3">
        <SettingsTextInput testID="scheduled-script-ai-prompt" value={prompt()} multiline disabled={disabled()}
          inputStyle={{ height: 72, paddingHorizontal: 6, paddingVertical: 4 }}
          placeholder={placeholder(bot())} accessibilityLabel={placeholder(bot())}
          onChange={value => { prompt.set(value); failed.set(false); }} />
        <View class="flex-row items-center gap-2">
          <StaticAssistantAvatar testID="scheduled-assistant-avatar" bot={bot()} size={28} />
          <Text class="flex-1 min-w-0 text-sm" style={{ color: token('foreground'), numberOfLines: 1, textOverflow: 'ellipsis' }}>{text(bot().name)}</Text>
          <SettingsActionButton testID="scheduled-script-ai-submit" compact spinning={sending()} disabled={disabled() || !prompt().trim()}
            label={t(failed() ? 'sessions.scheduledTasks.history.retry' : 'chat.dictation.send')} onPress={() => send(bot())} />
        </View>
        <If when={failed()}><Text testID="scheduled-script-ai-error" role="alert" class="text-xs" style={{ color: token('destructive') }}>{t('sessions.scheduledTasks.script.assistant.failed')}</Text></If>
      </View>
    </SettingsGroup>
  }</Each>;
}

export function ScheduleDependencyWarning(props: { dependencies: unknown }) {
  const labels = computed(() => missingScriptToolLabels(props.dependencies));
  return <If when={labels().length > 0}><SettingsRow layout="stacked">
    <Text testID="scheduled-script-missing-dependencies" class="text-sm" style={{ color: token('destructive') }}>{t('sessions.scheduledTasks.script.dependencies.unavailable', { tools: labels().join(', ') })}</Text>
  </SettingsRow></If>;
}

export function ScheduleCode(props: { source: string; label: string; onChange?: (source: string) => void; active?: boolean; disabled?: boolean; line?: number; trace?: ScheduledTaskRun['trace']; minRows?: number; maxRows?: number }) {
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
    readOnly={!props.onChange || props.disabled} diagnostics={diagnostics()} decorations={decorations()} minRows={props.minRows ?? (props.onChange ? 9 : 3)} maxRows={props.maxRows ?? 16}
    folding={false} completion={!!catalog?.data() && !props.disabled} completionTriggerCharacters={completionTriggers} scrollBeyondLastLine={false} class="rounded-lg border border-border bg-background"
    onCompletionRequest={event => {
      const items = scriptCompletions(catalog?.data(), props.source, event);
      editor?.presentCompletions(event.id, items, items.some(item => !!item.range));
    }}
    onChange={event => props.onChange?.(event.value)} />;
}

export function ScheduleRunReport(props: { run: ScheduledTaskRun; snapshot?: boolean; assistants?: readonly Row[]; onOpenSession?: (target: ChatTarget) => void }) {
  const error = computed(() => scriptErrorInfo(props.run));
  const reason = () => skipReasonText(props.run);
  const target = () => scheduledRunTarget(props.run);
  const traceLinkedSessionIds = computed(() => new Set(
    describeRunTrace(props.run, { projects: app.projects(), assistants: props.assistants })
      .map(step => step.summary.action?.target)
      .filter((item): item is ChatTarget => item?.kind === 'session')
      .map(item => item.id),
  ));
  const showTopSessionAction = () => {
    const t = target();
    return !!t && !!props.onOpenSession && !(t.kind === 'session' && traceLinkedSessionIds().has(t.id));
  };
  const sourceOpen = signal(false);
  return <View class="gap-3" testID="scheduled-script-report">
    <SettingsGroup>
      <RunOverview run={props.run} assistants={props.assistants} />
      <If when={!!reason()}><SettingsRow separated layout="stacked"><Text class="text-sm" style={{ color: token('muted-foreground') }}>{reason()}</Text></SettingsRow></If>
      <If when={!!error()}><SettingsRow separated layout="stacked"><Text class="text-sm" style={{ color: props.run.status === 'error' ? token('destructive') : token('muted-foreground') }}>{error()?.line ? `${t('sessions.scheduledTasks.script.run.errorLine', { line: error()!.line! })} · ` : ''}{error()?.title}</Text><If when={!!error()?.detail || !!error()?.hint}><Text class="text-sm" style={{ color: token('foreground') }}>{error()?.detail ?? error()?.hint}</Text></If></SettingsRow></If>
      <If when={showTopSessionAction()}><SettingsRow separated><SettingsActionButton compact icon="arrow-right-up" label={t('sessions.scheduledTasks.history.openSession')} onPress={() => { const session = target(); if (session) props.onOpenSession?.(session); }} /></SettingsRow></If>
    </SettingsGroup>
    <If when={!!props.run.trace?.length}><RunTimeline run={props.run} projects={app.projects()} assistants={props.assistants} onOpenSession={props.onOpenSession} /></If>
    <If when={props.run.result != null}><RunResult value={props.run.result} label={t('sessions.scheduledTasks.script.run.result')} /></If>
    <If when={!!props.run.logs}><RunLogs logs={props.run.logs ?? ''} /></If>
    <If when={!!props.run.event}><RunResult value={props.run.event} label={t('sessions.scheduledTasks.script.run.event')} /></If>
    <If when={props.snapshot && typeof props.run.sourceSnapshot === 'string'}><SettingsGroup>
      <SettingsRow label={t('sessions.scheduledTasks.script.run.source')}><SettingsActionButton compact testID="run-source-toggle" label={t(sourceOpen() ? 'inlineComment.actions.showLess' : 'inlineComment.actions.showMore')} onPress={() => sourceOpen.set(!sourceOpen())} /></SettingsRow>
      <If when={sourceOpen()}><ScheduleCode source={props.run.sourceSnapshot ?? ''} label={t('sessions.scheduledTasks.script.run.source')} line={error()?.line} trace={props.run.trace} /></If>
    </SettingsGroup></If>
  </View>;
}

const runMentionsAssistant = (run: ScheduledTaskRun) =>
  run.caller?.kind === 'assistant'
  || (run.trace ?? []).some(entry => entry.name.startsWith('assistants.') || entry.name === 'sessions.watch' || entry.name === 'sessions.watchProject');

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
  const assistantsQuery = createQuery<Row[]>({
    active: () => visible() && runMentionsAssistant(run()),
    key: () => ['schedule-run-assistants'],
    staleTime: 60_000,
    invalidateOn: { events: ['assistants-changed', 'yuri:assistants-changed', 'reconnected'], debounceMs: 120 },
    queryFn: async ctx => snapshotBots(await readAssistantSnapshot(ctx)),
  });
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
    <If when={cancelError()}><Text class="text-sm" style={{ color: token('destructive') }}>{t('native.feedback.operation')}</Text></If>
    <ScheduleRunReport run={run()} snapshot assistants={assistantsQuery.data()} onOpenSession={props.onOpenSession} />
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
    <Text class="text-xs" style={{ color: token('muted-foreground') }}>{t('sessions.scheduledTasks.script.run.warning')}</Text>
    <View class="flex-row flex-wrap items-center gap-2">
      <SettingsActionButton compact icon="play" label={t('sessions.scheduledTasks.script.run.try')} disabled={props.disabled || busy() || !props.source.trim()} onPress={() => { void test.start(props.source, props.name, props.extraBody?.()); }} />
      <If when={busy()}><SettingsSpinner active={visible()} size={15} /><Text class="text-sm" style={{ color: token('muted-foreground') }}>{t('sessions.scheduledTasks.script.run.running')}</Text></If>
      <If when={busy() && !!test.run()}><SettingsActionButton compact label={t(test.phase() === 'cancelling' ? 'sessions.scheduledTasks.script.run.cancelling' : 'sessions.scheduledTasks.script.run.cancel')} disabled={test.phase() === 'cancelling'} onPress={() => { void test.cancel(); }} /></If>
    </View>
    <If when={test.failed()}><Text class="text-sm" style={{ color: token('destructive') }}>{t('sessions.scheduledTasks.script.run.startFailed')}</Text></If>
    <If when={test.cancelFailed()}><Text class="text-sm" style={{ color: token('destructive') }}>{t('native.feedback.operation')}</Text></If>
    <If when={!!test.run() && !busy()}><ScheduleRunReport run={test.run()!} snapshot={test.run()?.sourceSnapshot !== props.source} /></If>
  </View>;
}
