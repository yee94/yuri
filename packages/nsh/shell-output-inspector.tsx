import { computed, effect, platform, signal, Text, token, View } from 'nsh';
import { Button, TextView } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { Icon } from './Icon';
import { t } from './i18n';
import { createKeySet } from './kit';
import { createInspectorCopy, inspectorCodeTextStyle, inspectorMicroCodeStyle, inspectorPalette, InspectorSheet, type InspectorAction } from './output-inspector';
import { describeShellEvent, isShellErrorContextLine, isShellErrorLine, type ParsedShellOutput, type ShellMixedSegment } from '../ui/src/components/chat/message/parts/shellOutputModel';

type InspectorViewMode = 'fields' | 'tree' | 'events' | 'raw' | 'log';
type PathSet = ReturnType<typeof createKeySet<string>>;

function nativeShellScalarStyle(key: string, value: unknown): { color: string; backgroundColor?: string; isStatusBadge?: boolean } {
  const c = inspectorPalette(), str = value === null ? 'null' : String(value), lower = key.toLowerCase();
  if ((lower === 'state' || lower === 'status') && typeof value === 'string') {
    const running = /running|busy|pending|queued/i.test(str), err = /fail|error|stopped|aborted|timeout/i.test(str);
    return { color: err ? c.error : running ? c.warning : c.success, backgroundColor: err ? c.errorBg : running ? c.warningBg : c.successBg, isStatusBadge: true };
  }
  return { color: typeof value === 'boolean' ? c.syntaxBoolean : typeof value === 'number' ? c.syntaxNumber : value === null ? c.syntaxNull : token('foreground') };
}

const resolveDefaultViewMode = (p: ParsedShellOutput): InspectorViewMode => p.isJson ? (p.isFlatObject ? 'fields' : 'tree') : p.hasMixedJson ? 'events' : 'log';
const NoMatches = () => <View class="py-6 items-center"><Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('chat.toolPart.shell.noMatches')}</Text></View>;

export function NativeShellExitBadge(props: { code: number | null; showZero?: boolean; testID?: string }) {
  const ok = () => props.code === 0, p = () => inspectorPalette();
  return <If when={props.code !== null && (props.code !== 0 || props.showZero === true)}>
    <View testID={props.testID} accessibilityLabel={t('chat.toolPart.shell.exitCodeAria', { code: props.code ?? 0 })} class={ok() ? 'size-5 items-center justify-center rounded-md' : 'flex-row items-center gap-1 rounded-md px-1.5 py-0.5'} style={{ flexShrink: 0, backgroundColor: ok() ? p().successBg : p().errorBg }}>
      <If when={ok()} else={<><Icon name="alert" size={11} color={p().error} /><Text class="font-medium" style={{ ...inspectorMicroCodeStyle(), color: p().error }}>{t('chat.toolPart.shell.exitCode', { code: props.code ?? 0 })}</Text></>}><Icon name="check" size={11} color={p().success} /></If>
    </View>
  </If>;
}

function NativeJsonTreeNode(props: { path: string; keyName?: string; value: unknown; depth: number; toggled: PathSet }) {
  const isObj = () => props.value !== null && typeof props.value === 'object', isArr = () => Array.isArray(props.value);
  const primitiveText = () => typeof props.value === 'string' ? `"${props.value}"` : props.value === null ? 'null' : String(props.value);
  const primitiveColor = () => { const v = props.value, c = inspectorPalette(); return typeof v === 'string' ? c.syntaxString : typeof v === 'number' ? c.syntaxNumber : typeof v === 'boolean' ? c.syntaxBoolean : c.syntaxNull; };
  const entries = computed<[string, unknown][]>(() => !isObj() ? [] : Array.isArray(props.value) ? props.value.map((v, i) => [String(i), v]) : Object.entries(props.value as Record<string, unknown>));
  const expanded = () => (props.depth < 1) !== props.toggled.has(props.path);
  const preview = () => {
    const list = entries();
    return isArr() ? `[ ${t(list.length === 1 ? 'chat.toolPart.shell.arraySummarySingle' : 'chat.toolPart.shell.arraySummaryPlural', { count: list.length })} ]` : `{ ${list.slice(0, 3).map(([k]) => k).join(', ')}${list.length > 3 ? ', …' : ''} }`;
  };
  const keyLabel = () => <If when={props.keyName !== undefined}><Text style={{ ...inspectorCodeTextStyle(), flexShrink: 0, color: inspectorPalette().syntaxProperty }}>{props.keyName}:</Text></If>;
  return <If when={isObj()} else={
    <View class="flex-row items-start gap-1.5 rounded px-1 py-0.5" style={{ paddingLeft: props.depth * 14 + 4 }}>
      {keyLabel()}<View selectable class="flex-1 min-w-0"><Text style={{ ...inspectorCodeTextStyle(), color: primitiveColor() }}>{primitiveText()}</Text></View>
    </View>
  }>
    <View>
      <View class="flex-row items-center gap-1 rounded px-1 py-1 hover:bg-accent active:bg-accent" style={{ paddingLeft: props.depth * 14 }} role="button" accessibilityState={{ expanded: expanded() }} onPress={() => props.toggled.toggle(props.path)}>
        <Icon name={expanded() ? 'arrow-down-s' : 'arrow-right-s'} size={13} color={token('muted-foreground')} />
        {keyLabel()}
        <Text class="flex-1 min-w-0 text-muted-foreground" style={{ ...inspectorMicroCodeStyle(), numberOfLines: 1 }}>{expanded() ? (isArr() ? `[ (${entries().length})` : '{') : preview()}</Text>
      </View>
      <If when={expanded()}><View>
        <Each of={entries()} key={e => e[0]}>{entry => { const k = () => entry()[0]; return <NativeJsonTreeNode path={isArr() ? `${props.path}[${k()}]` : `${props.path}.${k()}`} keyName={isArr() ? `[${k()}]` : k()} value={entry()[1]} depth={props.depth + 1} toggled={props.toggled} />; }}</Each>
        <Text class="text-muted-foreground" style={{ ...inspectorMicroCodeStyle(), paddingLeft: props.depth * 14 + 16 }}>{isArr() ? ']' : '}'}</Text>
      </View></If>
    </View>
  </If>;
}

function NativeFlatFieldsView(props: { data: () => Record<string, unknown>; prefix?: string }) {
  const entries = computed(() => Object.entries(props.data()));
  return <If when={entries().length > 0} else={<NoMatches />}>
    <View testID={`${props.prefix ?? 'tool-shell-inspector'}-view-fields`}><Each of={entries()} key={e => e[0]}>{(entry, i) => {
      const k = () => entry()[0], v = () => entry()[1], display = () => v() === null ? 'null' : String(v()), sem = () => nativeShellScalarStyle(k(), v());
      return <View class={`flex-row items-center gap-2.5 px-1.5 py-2${i() > 0 ? ' border-t border-foreground/6' : ''}`}>
        <View style={{ width: 92, flexShrink: 0 }}><Text class="text-muted-foreground" style={{ ...inspectorMicroCodeStyle(), numberOfLines: 1 }}>{k()}</Text></View>
        <View selectable class="flex-1 min-w-0 flex-row items-center">
          <If when={sem().isStatusBadge === true} else={<Text style={{ ...inspectorCodeTextStyle(), color: sem().color }}>{display()}</Text>}>
            <View class="flex-row items-center gap-1.5 rounded-md px-2 py-0.5" style={{ backgroundColor: sem().backgroundColor }}><View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: sem().color }} /><Text class="font-medium" style={{ ...inspectorMicroCodeStyle(), color: sem().color }}>{display()}</Text></View>
          </If>
        </View>
      </View>;
    }}</Each></View>
  </If>;
}

function NativeMixedEventsView(props: { segments: () => ShellMixedSegment[]; toggled: PathSet; prefix?: string }) {
  const indexed = computed(() => props.segments().map((segment, index) => ({ segment, index })));
  const eventPrefix = () => props.prefix === 'tool-code-inspector' ? 'tool-code-event' : 'tool-shell-event';
  return <If when={indexed().length > 0} else={<NoMatches />}>
    <View testID={`${props.prefix ?? 'tool-shell-inspector'}-view-events`} class="gap-1.5"><Each of={indexed()} key={i => String(i.index)}>{item => {
      const seg = () => item().segment, key = () => `jsonl:${item().index}`, open = () => props.toggled.has(key());
      const jsonRecord = () => { const s = seg(); return s.type === 'json' ? s.value : {}; };
      const summary = computed(() => describeShellEvent(jsonRecord()));
      return <If when={seg().type === 'json'} else={<View selectable class="px-1 py-0.5"><Text class="text-muted-foreground" style={inspectorCodeTextStyle()}>{seg().type === 'text' ? (seg() as Extract<ShellMixedSegment, { type: 'text' }>).text : ''}</Text></View>}>
        <View class={open() ? 'rounded-lg bg-foreground/5' : 'rounded-lg bg-foreground/3'}>
          <View testID={`${eventPrefix()}-${item().index}`} class="flex-row items-center gap-2 rounded-lg px-2.5 py-2 hover:bg-accent active:bg-accent" role="button" accessibilityState={{ expanded: open() }} onPress={() => props.toggled.toggle(key())}>
            <Icon name={open() ? 'arrow-down-s' : 'arrow-right-s'} size={13} color={token('muted-foreground')} />
            <View style={{ width: 6, height: 6, borderRadius: 3, flexShrink: 0, backgroundColor: summary().warning ? inspectorPalette().warning : inspectorPalette().success }} />
            <View class="flex-1 min-w-0">
              <Text class="text-foreground font-medium" style={{ ...inspectorCodeTextStyle(), numberOfLines: 1 }}>{summary().label ?? t('chat.toolPart.shell.eventFallback')}</Text>
              <If when={!!summary().detail}><Text class="text-muted-foreground" style={{ ...inspectorMicroCodeStyle(), numberOfLines: 1 }}>{summary().detail}</Text></If>
            </View>
          </View>
          <If when={open()}><View class="border-t border-foreground/6 px-2.5 py-2"><NativeJsonTreeNode path={`${key()}:$`} value={jsonRecord()} depth={0} toggled={props.toggled} /></View></If>
        </View>
      </If>;
    }}</Each></View>
  </If>;
}

function NativeLogLinesView(props: { body: () => string; onlyErrors: () => boolean; prefix?: string }) {
  const lines = computed(() => { const errOnly = props.onlyErrors(); return props.body().split(/\r?\n/).map((line, i) => ({ line, num: i + 1 })).filter(({ line }) => !errOnly || isShellErrorContextLine(line)); });
  return <If when={lines().length > 0} else={<NoMatches />}>
    <View testID={`${props.prefix ?? 'tool-shell-inspector'}-view-log`} class="min-w-0 overflow-hidden"><View selectable class="gap-0.5 px-1.5 py-1.5"><Each of={lines()} key={e => String(e.num)}>{entry => {
      const line = () => entry().line, isErr = () => isShellErrorLine(line()), isPass = () => /(✓|passed)/i.test(line()) && !isErr(), isAdd = () => /^\s*\+\s+Received/.test(line()), p = () => inspectorPalette();
      return <View class="flex-row items-start gap-2 rounded px-1.5 py-0.5" style={{ backgroundColor: isErr() ? p().errorBg : isAdd() ? p().warningBg : undefined }}>
        <View class="items-end" style={{ width: 28, flexShrink: 0 }}><Text class="text-muted-foreground" style={{ ...inspectorMicroCodeStyle(), opacity: 0.65 }}>{String(entry().num)}</Text></View>
        <Text class="flex-1 min-w-0" style={{ ...inspectorCodeTextStyle(), color: isErr() ? p().error : isPass() ? p().success : isAdd() ? p().warning : token('foreground') }}>{line() || ' '}</Text>
      </View>;
    }}</Each></View></View>
  </If>;
}

export type NativeShellOutputInspectorProps = { open: boolean; mounted: boolean; kind?: 'shell' | 'code'; codeLanguage?: string; title: string; command: string; parsed: ParsedShellOutput; duration?: string; error?: string; running?: boolean; slim?: boolean; materializing?: boolean; materializeFailed?: boolean; onRetryMaterialize?: () => void; current: () => boolean; onOpenChange: (open: boolean) => void; onClosed: () => void };

export function NativeShellOutputInspector(props: NativeShellOutputInspectorProps) {
  const desktop = platform?.desktop === true;
  const isCode = () => props.kind === 'code', prefix = () => isCode() ? 'tool-code-inspector' : 'tool-shell-inspector';
  const runningLabel = () => t(isCode() ? 'chat.assistantStatus.executing' : 'chat.assistantStatus.runningCommand');
  const mode = signal<InspectorViewMode>(resolveDefaultViewMode(props.parsed)), onlyErrors = signal(false);
  const toggled = createKeySet<string>(), copyState = createInspectorCopy<'output'>(() => props.current() && props.open);
  const inlineCopy = createInspectorCopy<string>(() => props.current());
  let lastDefault = resolveDefaultViewMode(props.parsed);
  effect(() => { if (!props.current() && props.open) props.onOpenChange(false); });
  effect(() => {
    const next = resolveDefaultViewMode(props.parsed);
    if (!props.open) { lastDefault = next; mode.set(next); onlyErrors.set(false); toggled.clear(); copyState.reset(); return; }
    if (next !== lastDefault) { lastDefault = next; mode.set(next); onlyErrors.set(false); }
  });
  const hasOutput = () => props.parsed.cleanBody.trim().length > 0, hasCommand = () => props.command.trim().length > 0;
  const actions = computed<InspectorAction[]>(() => {
    const items: InspectorAction[] = [];
    const add = (view: Exclude<InspectorViewMode, 'log'>) => items.push({ id: view, label: t(`chat.toolPart.shell.view.${view}`), checked: mode() === view, select: () => mode.set(view) });
    if (hasOutput() && props.parsed.isJson) { if (props.parsed.isFlatObject) add('fields'); add('tree'); add('raw'); }
    else if (hasOutput() && props.parsed.hasMixedJson) { add('events'); add('raw'); }
    else if (hasOutput() && props.parsed.errorLineCount > 0) items.push({ id: 'only-errors', label: t('chat.toolPart.shell.onlyErrors', { count: props.parsed.errorLineCount }), checked: onlyErrors(), select: () => onlyErrors.set(!onlyErrors()) });
    return items;
  });
  const inlineCopied = () => inlineCopy.copied() === props.command && !!props.command;
  return <InspectorSheet prefix={prefix()} open={props.open} mounted={props.mounted} icon={isCode() ? 'code-box' : 'terminal'} title={props.title.trim() || t(isCode() ? 'chat.tools.display.execute' : 'chat.toolPart.shell.inspectorTitle')}
    headerExtra={<><If when={!!props.duration}><Text class="text-muted-foreground" style={{ ...inspectorMicroCodeStyle(), flexShrink: 0, fontVariant: ['tabular-nums'] }}>{props.duration}</Text></If><If when={props.running === true} else={<If when={!isCode()}><NativeShellExitBadge testID="tool-shell-inspector-exit-badge" code={props.parsed.exitCode} showZero /></If>}><View testID={`${prefix()}-running-badge`} class="flex-row items-center gap-1 rounded-md px-1.5 py-0.5" style={{ flexShrink: 0, backgroundColor: inspectorPalette().warningBg }}><Text class="font-medium" style={{ ...inspectorMicroCodeStyle(), color: inspectorPalette().warning }}>{runningLabel()}</Text></View></If></>}
    actions={actions()} outputCopied={copyState.copied() === 'output'} hasOutput={hasOutput()} error={props.error} current={props.current}
    onCopyOutput={() => { void copyState.copy('output', props.parsed.cleanBody); }} onOpenChange={props.onOpenChange} onClose={props.onClosed}>
    <If when={hasCommand()}>
      <If when={isCode()} else={
        <View testID="tool-shell-inspector-command" class="flex-row items-start gap-2 rounded-lg bg-foreground/4 px-3 py-2">
          <Text class="text-muted-foreground font-semibold" style={{ ...inspectorCodeTextStyle(), flexShrink: 0 }}>$</Text>
          <View selectable class="flex-1 min-w-0"><Text class="text-foreground" style={inspectorCodeTextStyle()}>{props.command}</Text></View>
          <Button testID="tool-shell-inspector-copy-command-inline" class={desktop ? 'h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-accent active:bg-accent' : 'h-7 w-7 shrink-0 items-center justify-center rounded-lg active:bg-accent'} hitSlop={desktop ? 2 : 6} disabled={!props.current() || !hasCommand()} accessibilityLabel={t(inlineCopied() ? 'chat.toolPart.shell.copiedCommand' : 'chat.toolPart.shell.copyCommand')} onPress={() => { void inlineCopy.copy(props.command, props.command); }}><Icon name={inlineCopied() ? 'check' : 'file-copy'} size={14} color={inlineCopied() ? inspectorPalette().success : token('muted-foreground')} /></Button>
        </View>
      }>
        <View testID="tool-code-inspector-code" class="flex-row items-start gap-2 rounded-xl bg-foreground/4 p-2">
          <View class="flex-1 min-w-0">
            <TextView selectable document={{ blocks: [{ type: 'codeBlock', code: props.command, language: props.codeLanguage || 'javascript', wrap: true }] }} styles={{ codeBlockCode: { ...inspectorCodeTextStyle(), padding: 8 } }} />
          </View>
          <Button testID="tool-code-inspector-copy-code-inline" class={desktop ? 'h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-accent active:bg-accent' : 'h-7 w-7 shrink-0 items-center justify-center rounded-lg active:bg-accent'} hitSlop={desktop ? 2 : 6} disabled={!props.current() || !hasCommand()} accessibilityLabel={t(inlineCopied() ? 'markdownRenderer.code.actions.copiedTitle' : 'markdownRenderer.code.actions.copyTitle')} onPress={() => { void inlineCopy.copy(props.command, props.command); }}><Icon name={inlineCopied() ? 'check' : 'file-copy'} size={14} color={inlineCopied() ? inspectorPalette().success : token('muted-foreground')} /></Button>
        </View>
      </If>
    </If>
    <If when={props.slim && !hasOutput() && !props.error}>
      <View class="rounded-xl bg-foreground/3 py-8 px-4 items-center gap-2.5">
        <If when={props.materializeFailed} else={<Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('common.loading')}</Text>}>
          <Text class="text-muted-foreground text-center" style={nativeChatTextStyle('meta')}>{t('chat.activity.outputLoadFailed')}</Text>
          <If when={!!props.onRetryMaterialize}><Button testID={`${prefix()}-retry`} class="min-h-9 px-3 rounded-lg bg-secondary active:bg-accent items-center justify-center" onPress={() => props.onRetryMaterialize?.()}><Text class="text-foreground font-medium" style={nativeChatTextStyle('meta')}>{t('chat.activity.outputRetry')}</Text></Button></If>
        </If>
      </View>
    </If>
    <If when={!props.slim || hasOutput()}>
      <View class="min-w-0 rounded-xl bg-foreground/3 p-2">
        <If when={!hasOutput()}><View class="flex-row items-center justify-between px-1 py-2"><Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{props.running === true ? runningLabel() : t('chat.toolPart.noOutputProduced')}</Text></View></If>
        <If when={hasOutput() && props.parsed.isJson && mode() === 'fields' && props.parsed.isFlatObject}><NativeFlatFieldsView prefix={prefix()} data={() => props.parsed.parsedJson as Record<string, unknown>} /></If>
        <If when={hasOutput() && props.parsed.isJson && mode() === 'tree'}><View testID={`${prefix()}-view-tree`} class="p-1"><NativeJsonTreeNode path="$" value={props.parsed.parsedJson} depth={0} toggled={toggled} /></View></If>
        <If when={hasOutput() && props.parsed.hasMixedJson && mode() === 'events'}><NativeMixedEventsView prefix={prefix()} segments={() => props.parsed.mixedSegments} toggled={toggled} /></If>
        <If when={hasOutput() && mode() === 'raw'}><TextView testID={`${prefix()}-view-raw`} selectable document={{ blocks: [{ type: 'codeBlock', code: props.parsed.cleanBody, language: props.parsed.isJson ? 'json' : undefined, wrap: true }] }} styles={{ codeBlockCode: { ...inspectorCodeTextStyle(), padding: 12 } }} /></If>
        <If when={hasOutput() && !props.parsed.isJson && !props.parsed.hasMixedJson && mode() === 'log'}><NativeLogLinesView prefix={prefix()} body={() => props.parsed.cleanBody} onlyErrors={onlyErrors} /></If>
      </View>
    </If>
  </InspectorSheet>;
}
