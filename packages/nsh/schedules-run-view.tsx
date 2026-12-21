import { computed, locale, platform, signal, Text, View } from 'nsh';
import { token } from './appearance-colors';
import { Button, TextView } from 'nsh/base';
import { nativeAgentPaletteTokens, nativeCodeTextViewStyles } from './appearance';
import { Icon } from './Icon';
import { language, t } from './i18n';
import type { ChatTarget, Project, Row } from './model';
import { SettingsActionButton, SettingsGroup, SettingsRow, SettingsSpinner, settingsPalette } from './settings-controls';
import { callerLabel, describeRunTrace, formatTraceMs, runResultPreview, runStatusLabel, traceCallName } from './schedules-script';
import type { ScheduledTaskRun } from './schedules-state';
import { nativeTranscriptMarkdownStyles } from './transcript-body-markdown';

const tone = (kind: 'success' | 'error' | 'warning') => nativeAgentPaletteTokens()[`--status-${kind}`] ?? token('foreground');
const toneBg = (kind: 'success' | 'error' | 'warning') => nativeAgentPaletteTokens()[`--status-${kind}-background`] ?? settingsPalette().inset;
const toneBorder = (kind: 'success' | 'error' | 'warning') => nativeAgentPaletteTokens()[`--status-${kind}-border`] ?? settingsPalette().cardBorder;
const pageSize = platform.desktop ? 24 : 12;

function formatRunTimestamp(timestamp: number): string {
  try {
    const tag = language() === 'system' ? locale() : language();
    return new Intl.DateTimeFormat(tag || undefined, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).format(timestamp);
  } catch {
    return new Date(timestamp).toLocaleString();
  }
}

export function RunOverview(props: { run: ScheduledTaskRun; assistants?: readonly Row[] }) {
  const expanded = signal(false);
  const accent = () => props.run.status === 'success' ? tone('success') : props.run.status === 'error' ? tone('error') : props.run.status === 'running' ? tone('warning') : token('muted-foreground');
  const iconName = () => props.run.status === 'success' ? 'checkbox-circle' : props.run.status === 'error' ? 'error-warning' : props.run.status === 'skipped' ? 'pause-circle' : props.run.status === 'cancelled' ? 'stop-circle' : 'time';
  const showCaller = () => !!props.run.caller && props.run.caller.kind !== 'user';
  const caller = () => callerLabel(props.run, !expanded(), props.assistants);
  const trigger = () => t(`sessions.scheduledTasks.history.trigger.${props.run.trigger}`);
  return <SettingsRow layout="stacked">
    <View class="flex-row items-center gap-2">
      <If when={props.run.status === 'running'} else={<Icon name={iconName()} size={17} color={accent()} />}>
        <SettingsSpinner size={16} color={accent()} />
      </If>
      <Text class="flex-1 min-w-0 text-sm font-semibold" style={{ color: accent(), numberOfLines: 1, textOverflow: 'ellipsis' }}>{runStatusLabel(props.run)}</Text>
      <If when={props.run.durationMs !== null}><Text class="shrink-0 font-mono text-sm" style={{ color: token('foreground'), fontVariant: ['tabular-nums'], numberOfLines: 1 }}>{formatTraceMs(props.run.durationMs ?? 0)}</Text></If>
    </View>
    <View class="flex-row flex-wrap items-center gap-x-1.5 gap-y-1">
      <Text class="text-xs" style={{ color: token('muted-foreground'), fontVariant: ['tabular-nums'] }}>{formatRunTimestamp(props.run.startedAt)}</Text>
      <Text class="text-xs" style={{ color: token('muted-foreground') }}>·</Text>
      <Text class="text-xs" style={{ color: token('muted-foreground') }}>{trigger()}</Text>
      <If when={showCaller()}>
        <Text class="text-xs" style={{ color: token('muted-foreground') }}>·</Text>
        <Button class="flex-row items-center gap-1 rounded-md px-1 py-0.5 min-w-0" style={{ backgroundColor: 'transparent' }} hoverStyle={{ backgroundColor: settingsPalette().rowHover }} hitSlop={6} accessibilityLabel={`${t('sessions.scheduledTasks.script.run.caller')} ${caller()}`} onPress={() => expanded.set(!expanded())}>
          <Text class="shrink min-w-0 text-xs" style={{ color: token('foreground'), numberOfLines: 1, textOverflow: 'ellipsis' }}>{caller()}</Text>
          <Icon name={expanded() ? 'arrow-down-s' : 'arrow-right-s'} size={12} color={settingsPalette().chevron} />
        </Button>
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
  return <TextView document={{ blocks: [{ type: 'codeBlock', code: formatted() }] }} selectable codeBlockActions={[{ id: 'copy' }]} styles={{ ...nativeCodeTextViewStyles(), root: { color: token('foreground') } }} class="text-xs" />;
}

function ResultRecord(props: { value: unknown; separated: boolean }) {
  const preview = computed(() => runResultPreview(props.value));
  const full = signal(false);
  const body = () => preview().markdown;
  return <SettingsRow separated={props.separated} layout="stacked">
    <If when={!!body()} else={<Each of={preview().fields} key={field => field.name}>{field =>
      <View class="flex-row items-start justify-between gap-3 py-1 min-w-0">
        <If when={!!field().name}><Text class="shrink-0 min-w-0 text-xs" style={{ color: token('muted-foreground'), maxWidth: '42%', numberOfLines: 1, textOverflow: 'ellipsis' }}>{field().name}</Text></If>
        <Text class="shrink min-w-0 text-sm" style={{ color: token('foreground'), numberOfLines: 3 }}>{field().value}</Text>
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

export function RunTimeline(props: { run: ScheduledTaskRun; projects?: readonly Project[]; assistants?: readonly Row[]; onOpenSession?: (target: ChatTarget) => void }) {
  const steps = computed(() => describeRunTrace(props.run, { projects: props.projects, assistants: props.assistants }));
  const limit = signal(pageSize), selected = signal<number | null>(null);
  const groupLabel = () => steps().length > 1 ? `${t('sessions.scheduledTasks.script.run.trace')} · ${steps().length}` : t('sessions.scheduledTasks.script.run.trace');
  return <SettingsGroup label={groupLabel()}>
    <View testID="run-timeline">
      <Each of={steps().slice(0, limit())} key={step => step.entry.seq}>{(step, index) => {
        const entry = () => step().entry;
        const summary = () => step().summary;
        const opened = () => selected() === entry().seq;
        const accent = () => tone(entry().ok ? 'success' : 'error');
        const hasMore = () => index() + 1 < Math.min(steps().length, limit());
        const badgeStyle = () => ({
          width: 28,
          height: 28,
          borderRadius: 8,
          borderWidth: 0.5,
          backgroundColor: entry().ok ? settingsPalette().inset : toneBg('error'),
          borderColor: entry().ok ? settingsPalette().cardBorder : toneBorder('error'),
          alignItems: 'center' as const,
          justifyContent: 'center' as const,
          flexShrink: 0,
        });
        return <View testID={`run-step-card-${entry().seq}`} class="relative px-3.5 py-3">
          <If when={index() > 0}><View accessible={false} style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 0.5, backgroundColor: settingsPalette().divider, pointerEvents: 'none' }} /></If>
          <View class="flex-row items-start gap-2.5 min-w-0">
            <View class="items-center shrink-0" style={{ width: 28, alignSelf: 'stretch' }}>
              <View style={badgeStyle()}>
                <Icon name={summary().icon} size={14} color={entry().ok ? token('foreground') : tone('error')} />
              </View>
              <If when={steps().length > 1 && hasMore()}>
                <View accessible={false} class="flex-1 mt-1.5" style={{ width: 1, minHeight: 8, backgroundColor: settingsPalette().divider }} />
              </If>
            </View>
            <View class="flex-1 min-w-0 gap-1.5">
              <View class="flex-row items-center gap-2 min-w-0">
                <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                  <Text class="text-sm font-semibold shrink-0" style={{ color: token('foreground') }}>{summary().title}</Text>
                  <If when={!!summary().target}>
                    <Text class="text-xs shrink-0" style={{ color: token('muted-foreground') }}>·</Text>
                    <Text class="flex-1 min-w-0 text-sm font-medium" style={{ color: token('foreground'), numberOfLines: 1, textOverflow: 'ellipsis' }}>{summary().target}</Text>
                  </If>
                </View>
                <View class="flex-row items-center gap-1.5 shrink-0">
                  <Text class="font-mono text-xs" style={{ color: token('muted-foreground'), fontVariant: ['tabular-nums'] }}>{formatTraceMs(entry().durationMs)}</Text>
                  <Icon name={entry().ok ? 'check' : 'error-warning'} size={13} color={accent()} />
                </View>
              </View>
              <If when={!!summary().meta}>
                <Text class="font-mono text-xs" style={{ color: token('muted-foreground'), numberOfLines: 1, textOverflow: 'ellipsis' }}>{summary().meta}</Text>
              </If>
              <If when={summary().details.length > 0}>
                <View class="gap-1 pt-0.5">
                  <Each of={summary().details} key={(d, i) => `${i}:${d.label}`}>{detail =>
                    <View class="flex-row items-start gap-2 min-w-0">
                      <If when={!!detail().label}>
                        <Text class="text-xs shrink-0" style={{ color: token('muted-foreground'), minWidth: 28, lineHeight: 17 }}>{detail().label}</Text>
                      </If>
                      <Text
                        class={`flex-1 min-w-0 text-xs ${detail().mono ? 'font-mono' : ''}`}
                        style={{ color: token(detail().tone === 'error' ? 'destructive' : detail().tone === 'muted' ? 'muted-foreground' : 'foreground'), lineHeight: 17, numberOfLines: 3, textOverflow: 'ellipsis' }}
                      >{detail().value}</Text>
                    </View>
                  }</Each>
                </View>
              </If>
              <If when={!entry().ok && !!summary().errorText}>
                <Text class="text-xs" style={{ color: token('destructive'), lineHeight: 17 }}>{summary().errorText}</Text>
              </If>
              <View class="flex-row items-center justify-between gap-2 pt-0.5">
                <View class="flex-row items-center gap-2">
                  <If when={!!props.onOpenSession && !!summary().action}>
                    <SettingsActionButton compact icon="arrow-right-up" label={summary().action!.label} onPress={() => {
                      const act = summary().action; if (act) props.onOpenSession?.(act.target);
                    }} />
                  </If>
                </View>
                <Button
                  testID={`run-step-${entry().seq}`}
                  class="flex-row items-center gap-1 rounded-md px-1.5 py-1"
                  style={{ backgroundColor: 'transparent' }}
                  hoverStyle={{ backgroundColor: settingsPalette().rowHover }}
                  activeStyle={{ opacity: 0.7 }}
                  hitSlop={6}
                  accessibilityLabel={`${summary().title}, ${t('sessions.scheduledTasks.script.run.details')}`}
                  onPress={() => selected.set(opened() ? null : entry().seq)}
                >
                  <Text class="text-xs" style={{ color: token('muted-foreground') }}>{t(opened() ? 'inlineComment.actions.showLess' : 'sessions.scheduledTasks.script.run.details')}</Text>
                  <Icon name={opened() ? 'arrow-down-s' : 'arrow-right-s'} size={13} color={settingsPalette().chevron} />
                </Button>
              </View>
              <If when={opened()}>
                <View class="gap-2 pt-2.5 mt-0.5" style={{ borderTopWidth: 0.5, borderTopColor: settingsPalette().divider }}>
                  <Text class="font-mono text-xs" style={{ color: token('muted-foreground') }}>
                    {entry().line > 0 ? `${traceCallName(entry())} · ${t('sessions.scheduledTasks.script.run.errorLine', { line: entry().line })}` : traceCallName(entry())}
                  </Text>
                  <Text class="text-xs" style={{ color: token('muted-foreground') }}>{t('chat.modelControls.input')}</Text>
                  <RawValue value={entry().args} />
                  <If when={!!entry().result || !!entry().error}>
                    <Text class="text-xs" style={{ color: token('muted-foreground') }}>{t('chat.toolPart.output')}</Text>
                    <RawValue value={entry().result ?? JSON.stringify(entry().error)} />
                  </If>
                </View>
              </If>
            </View>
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
    <View class="py-2" style={{ backgroundColor: token('secondary') }} testID="run-console">
      <Each of={lines().slice(0, limit())}>{(line, index) => {
        const level = () => /^\[(error|warn|warning)\]/i.exec(line())?.[1]?.toLowerCase();
        return <View class="flex-row items-start gap-2 px-3 py-1">
          <Text class="w-8 text-right text-xs font-mono" style={{ color: token('muted-foreground') }}>{index() + 1}</Text>
          <Text class="flex-1 min-w-0 text-xs font-mono text-foreground" style={{ color: level() ? tone(level() === 'error' ? 'error' : 'warning') : token('foreground') }}>{line()}</Text>
        </View>;
      }}</Each>
    </View>
    <If when={lines().length > limit()}><SettingsRow separated><SettingsActionButton compact label={t('mobile.sessions.showMore', { count: Math.min(pageSize, lines().length - limit()) })} onPress={() => limit.set(limit() + pageSize)} /></SettingsRow></If>
  </SettingsGroup>;
}
