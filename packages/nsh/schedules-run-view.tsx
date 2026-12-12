import { computed, platform, signal, Text, token, View } from 'nsh';
import { Button, TextView } from 'nsh/base';
import { nativeAgentPaletteTokens, nativeCodeTextViewStyles } from './appearance';
import { Icon } from './Icon';
import { t } from './i18n';
import type { ChatTarget } from './model';
import { SettingsActionButton, SettingsGroup, SettingsRow, settingsPalette } from './settings-controls';
import { callerLabel, formatTraceMs, runResultPreview, runStatusLabel, runTimeline, traceCallName, traceFailure, traceLabel, traceSession } from './schedules-script';
import type { ScheduledTaskRun } from './schedules-state';
import { nativeTranscriptMarkdownStyles } from './transcript-body-markdown';

const tone = (kind: 'success' | 'error' | 'warning') => nativeAgentPaletteTokens()[`--status-${kind}`] ?? token('foreground');
const pageSize = platform.desktop ? 24 : 12;

export function RunOverview(props: { run: ScheduledTaskRun }) {
  const expanded = signal(false);
  const accent = () => props.run.status === 'success' ? tone('success') : props.run.status === 'error' ? tone('error') : token('foreground');
  const caller = () => callerLabel(props.run, !expanded());
  const trigger = () => t(`sessions.scheduledTasks.history.trigger.${props.run.trigger}`);
  return <SettingsRow layout="stacked">
    <View class="flex-row items-center gap-2">
      <Icon name={props.run.status === 'success' ? 'checkbox-circle' : props.run.status === 'error' ? 'error-warning' : 'time'} size={18} color={accent()} />
      <Text class="flex-1 text-sm font-semibold" style={{ color: accent() }}>{runStatusLabel(props.run)}</Text>
      <If when={props.run.durationMs !== null}><Text class="font-mono text-sm text-foreground">{formatTraceMs(props.run.durationMs ?? 0)}</Text></If>
    </View>
    <View class="flex-row flex-wrap items-center gap-x-2 gap-y-1">
      <Text class="text-xs text-muted-foreground">{new Date(props.run.startedAt).toLocaleString()}</Text>
      <Text class="text-xs text-muted-foreground">{trigger()}</Text>
      <If when={!!props.run.caller}>
        <If when={props.run.caller?.kind !== 'user'} else={<Text class="text-xs text-muted-foreground">{caller()}</Text>}>
          <Button class="flex-row items-center gap-1 rounded-lg px-1 py-1 active:bg-accent hover:bg-accent" hitSlop={6} accessibilityLabel={`${t('sessions.scheduledTasks.script.run.caller')} ${caller()}`} onPress={() => expanded.set(!expanded())}>
            <Text class="shrink text-xs text-foreground">{caller()}</Text><Icon name={expanded() ? 'arrow-down-s' : 'arrow-right-s'} size={12} color={settingsPalette().chevron} />
          </Button>
        </If>
      </If>
    </View>
  </SettingsRow>;
}

function RawValue(props: { value: string }) {
  const formatted = computed(() => {
    try {
      const value = JSON.parse(props.value);
      return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    } catch { return props.value; }
  });
  return <TextView document={{ blocks: [{ type: 'codeBlock', code: formatted() }] }} selectable codeBlockActions={[{ id: 'copy' }]} styles={nativeCodeTextViewStyles()} class="text-xs text-foreground" />;
}

function ResultRecord(props: { value: unknown; separated: boolean }) {
  const preview = computed(() => runResultPreview(props.value));
  const full = signal(false);
  const body = () => preview().markdown;
  return <SettingsRow separated={props.separated} layout="stacked">
    <If when={!!body()} else={<Each of={preview().fields} key={field => field.name}>{field =>
      <View class="flex-row items-start justify-between gap-3 py-1">
        <If when={!!field().name}><Text class="shrink text-xs text-muted-foreground" style={{ maxWidth: '42%' }}>{field().name}</Text></If>
        <Text class="shrink text-sm text-foreground" style={{ numberOfLines: 3 }}>{field().value}</Text>
      </View>}
    </Each>}>
      <TextView markdown={full() || body().length <= 640 ? body() : `${body().slice(0, 640)}…`} selectable styles={nativeTranscriptMarkdownStyles('assistant')} class="text-sm text-foreground" />
      <If when={body().length > 640}><View class="items-start"><SettingsActionButton compact label={t(full() ? 'inlineComment.actions.showLess' : 'inlineComment.actions.showMore')} onPress={() => full.set(!full())} /></View></If>
    </If>
  </SettingsRow>;
}

export function RunResult(props: { value: unknown; label: string }) {
  const raw = signal(false), limit = signal(4);
  const records = computed(() => Array.isArray(props.value) && props.value.length ? props.value : [props.value]);
  return <SettingsGroup label={props.label} actions={<SettingsActionButton testID="run-result-toggle" compact label={raw() ? props.label : t('chat.toolPart.shell.view.raw')} onPress={() => raw.set(!raw())} />}>
    <If when={raw()} else={<>
      <Each of={records().slice(0, limit())}>{(value, index) => <ResultRecord value={value()} separated={index() > 0} />}</Each>
      <If when={records().length > limit()}><SettingsRow separated><SettingsActionButton compact label={t('mobile.sessions.showMore', { count: Math.min(4, records().length - limit()) })} onPress={() => limit.set(limit() + 4)} /></SettingsRow></If>
    </>}><RawValue value={JSON.stringify(props.value)} /></If>
  </SettingsGroup>;
}

export function RunTimeline(props: { run: ScheduledTaskRun; onOpenSession?: (target: ChatTarget) => void }) {
  const steps = computed(() => runTimeline(props.run));
  const limit = signal(pageSize), selected = signal<number | null>(null);
  return <SettingsGroup label={`${t('sessions.scheduledTasks.script.run.trace')} · ${steps().length}`}>
    <View class="px-3 py-1" testID="run-timeline">
      <Each of={steps().slice(0, limit())} key={step => step.entry.seq}>{(step, index) => {
        const entry = () => step().entry;
        const opened = () => selected() === entry().seq;
        const accent = () => tone(entry().ok ? 'success' : 'error');
        const status = () => t(entry().ok ? 'sessions.scheduledTasks.dialog.status.success' : 'sessions.scheduledTasks.dialog.status.error');
        const session = computed(() => traceSession(entry()));
        const label = computed(() => traceLabel(entry()));
        return <View class="flex-row gap-2.5">
          <View class="w-5 items-center">
            <View class="w-px h-3" style={{ backgroundColor: index() ? token('border') : undefined }} />
            <Icon name={entry().ok ? 'checkbox-circle' : 'error-warning'} size={17} color={accent()} />
            <If when={index() + 1 < steps().length}><View class="flex-1 w-px bg-border" /></If>
          </View>
          <View class="flex-1 min-w-0">
            <Button testID={`run-step-${entry().seq}`} class="gap-1.5 py-2.5 px-1 rounded-lg hover:bg-accent active:bg-accent" accessibilityLabel={`${label()}, ${status()}, ${formatTraceMs(entry().durationMs)}`} onPress={() => selected.set(opened() ? null : entry().seq)}>
              <View class="flex-row items-center gap-2">
                <Text class="flex-1 min-w-0 text-sm font-medium text-foreground" style={{ numberOfLines: 2 }}>{label()}</Text>
                <Text class="font-mono text-xs text-muted-foreground">{formatTraceMs(entry().durationMs)}</Text>
                <Icon name={opened() ? 'arrow-down-s' : 'arrow-right-s'} size={14} color={settingsPalette().chevron} />
              </View>
              <View class="flex-row items-center gap-2">
                <Text class="text-xs" style={{ color: accent() }}>{status()}</Text>
                <If when={entry().line > 0}><Text class="font-mono text-xs text-muted-foreground">{`L${entry().line}`}</Text></If>
                <If when={!!step().bar}><View class="flex-1 h-1 rounded-full bg-border overflow-hidden"><View class="absolute top-0 bottom-0 rounded-full" style={{ ...step().bar, minWidth: 2, backgroundColor: accent() }} /></View></If>
              </View>
              <If when={!entry().ok}><Text class="text-xs text-destructive">{traceFailure(entry())}</Text></If>
            </Button>
            <If when={opened()}><View class="gap-2 pb-3">
              <Text class="font-mono text-xs text-muted-foreground">{traceCallName(entry())}</Text>
              <Text class="text-xs text-muted-foreground">{t('chat.modelControls.input')}</Text>
              <RawValue value={entry().args} />
              <If when={!!entry().result || !!entry().error}><Text class="text-xs text-muted-foreground">{t('chat.toolPart.output')}</Text><RawValue value={entry().result ?? JSON.stringify(entry().error)} /></If>
              <If when={!!props.onOpenSession && !!session()}><View class="items-start"><SettingsActionButton compact label={t('sessions.scheduledTasks.history.openSession')} onPress={() => {
                const value = session(); if (value) props.onOpenSession?.({ kind: 'session', ...value, title: props.run.taskName });
              }} /></View></If>
            </View></If>
          </View>
        </View>;
      }}</Each>
    </View>
    <If when={steps().length > limit()}><SettingsRow separated><SettingsActionButton compact label={t('mobile.sessions.showMore', { count: Math.min(pageSize, steps().length - limit()) })} onPress={() => limit.set(limit() + pageSize)} /></SettingsRow></If>
  </SettingsGroup>;
}

export function RunLogs(props: { logs: string }) {
  const lines = computed(() => props.logs.split(/\r?\n/));
  const limit = signal(pageSize);
  return <SettingsGroup label={`${t('sessions.scheduledTasks.script.run.logs')} · ${lines().length}`}>
    <View class="bg-secondary py-2" testID="run-console">
      <Each of={lines().slice(0, limit())}>{(line, index) => {
        const level = () => /^\[(error|warn|warning)\]/i.exec(line())?.[1]?.toLowerCase();
        return <View class="flex-row items-start gap-2 px-3 py-1">
          <Text class="w-8 text-right text-xs font-mono text-muted-foreground">{index() + 1}</Text>
          <Text class="flex-1 min-w-0 text-xs font-mono text-foreground" style={{ color: level() ? tone(level() === 'error' ? 'error' : 'warning') : token('foreground') }}>{line()}</Text>
        </View>;
      }}</Each>
    </View>
    <If when={lines().length > limit()}><SettingsRow separated><SettingsActionButton compact label={t('mobile.sessions.showMore', { count: Math.min(pageSize, lines().length - limit()) })} onPress={() => limit.set(limit() + pageSize)} /></SettingsRow></If>
  </SettingsGroup>;
}
