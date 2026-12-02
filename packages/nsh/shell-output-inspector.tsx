import { cleanup, Clipboard, colorScheme, computed, effect, safeArea, Scroll, signal, Text, token, View, type TextStyle } from 'nsh';
import { Button } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { chatPressFeedback } from './chat-haptics';
import { Icon } from './Icon';
import { t } from './i18n';
import { NativeSheet } from './native-sheet';
import { NativeSheetSearch } from './sheet-search';
import {
  isShellErrorContextLine,
  isShellErrorLine,
  type ParsedShellOutput,
  type ShellMixedSegment,
} from '../ui/src/components/chat/message/parts/shellOutputModel';

type InspectorViewMode = 'fields' | 'tree' | 'events' | 'raw' | 'log';

function shellPalette() {
  const dark = colorScheme() === 'dark';
  return {
    error: token('destructive'),
    errorBg: dark ? 'rgb(252 83 58 / 0.16)' : 'rgb(252 83 58 / 0.10)',
    errorBorder: dark ? 'rgb(252 83 58 / 0.36)' : 'rgb(252 83 58 / 0.28)',
    success: token('success'),
    successBg: dark ? 'rgb(18 201 5 / 0.16)' : 'rgb(18 201 5 / 0.10)',
    successBorder: dark ? 'rgb(18 201 5 / 0.36)' : 'rgb(18 201 5 / 0.28)',
    warning: dark ? '#f59e0b' : '#b45309',
    warningBg: dark ? 'rgb(245 158 11 / 0.16)' : 'rgb(180 83 9 / 0.10)',
    matchBg: dark ? 'rgb(245 158 11 / 0.28)' : 'rgb(245 158 11 / 0.22)',
    syntaxString: dark ? '#86efac' : '#15803d',
    syntaxNumber: dark ? '#93c5fd' : '#1d4ed8',
    syntaxBoolean: dark ? '#c4b5fd' : '#6d28d9',
    syntaxNull: token('muted-foreground'),
    syntaxProperty: dark ? '#7dd3fc' : '#0369a1',
  };
}

export function nativeShellScalarStyle(key: string, value: unknown): { color: string; backgroundColor?: string; isStatusBadge?: boolean } {
  const colors = shellPalette();
  const str = value === null ? 'null' : String(value);
  const lowerKey = key.toLowerCase();
  if ((lowerKey === 'state' || lowerKey === 'status') && typeof value === 'string') {
    const isRunning = /running|busy|pending|queued/i.test(str);
    const isErr = /fail|error|stopped|aborted|timeout/i.test(str);
    return {
      color: isErr ? colors.error : isRunning ? colors.warning : colors.success,
      backgroundColor: isErr ? colors.errorBg : isRunning ? colors.warningBg : colors.successBg,
      isStatusBadge: true,
    };
  }
  if (typeof value === 'boolean') return { color: colors.syntaxBoolean };
  if (typeof value === 'number') return { color: colors.syntaxNumber };
  if (value === null) return { color: colors.syntaxNull };
  return { color: token('foreground') };
}

function codeTextStyle(): TextStyle {
  const base = nativeChatTextStyle('code');
  return { ...base, lineHeight: 20 * (base.fontSize ?? 13) / 13 };
}

function microCodeStyle(): TextStyle {
  const base = nativeChatTextStyle('code');
  return { fontFamily: base.fontFamily, fontSize: 11, lineHeight: 15 };
}

function formatValueForCopy(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function matchesQuery(value: string, normalizedQuery: string): boolean {
  if (!normalizedQuery) return false;
  return value.toLowerCase().includes(normalizedQuery);
}

function jsonValueMatchesQuery(value: unknown, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  if (value === null || value === undefined) return 'null'.includes(normalizedQuery);
  if (typeof value !== 'object') return String(value).toLowerCase().includes(normalizedQuery);
  if (Array.isArray(value)) return value.some(item => jsonValueMatchesQuery(item, normalizedQuery));
  return Object.entries(value as Record<string, unknown>).some(
    ([key, child]) => key.toLowerCase().includes(normalizedQuery) || jsonValueMatchesQuery(child, normalizedQuery),
  );
}

function resolveDefaultViewMode(parsed: ParsedShellOutput): InspectorViewMode {
  if (parsed.isJson) return parsed.isFlatObject ? 'fields' : 'tree';
  if (parsed.hasMixedJson) return 'events';
  return 'log';
}

export function NativeShellExitBadge(props: { code: number | null; showZero?: boolean; testID?: string }) {
  const visible = () => props.code !== null && (props.code !== 0 || props.showZero === true);
  const success = () => props.code === 0;
  return <If when={visible()}>
    <View
      testID={props.testID}
      accessibilityLabel={t('chat.toolPart.shell.exitCodeAria', { code: props.code ?? 0 })}
      class="flex-row items-center gap-1 rounded px-1.5 py-0.5"
      style={{
        flexShrink: 0,
        borderWidth: 1,
        backgroundColor: success() ? shellPalette().successBg : shellPalette().errorBg,
        borderColor: success() ? shellPalette().successBorder : shellPalette().errorBorder,
      }}
    >
      <If when={!success()}><Icon name="alert" size={11} color={shellPalette().error} /></If>
      <Text class="font-medium" style={{ ...microCodeStyle(), color: success() ? shellPalette().success : shellPalette().error }}>
        {t('chat.toolPart.shell.exitCode', { code: props.code ?? 0 })}
      </Text>
    </View>
  </If>;
}

function NativeJsonTreeNode(props: {
  path: string;
  keyName?: string;
  value: unknown;
  depth: number;
  normalizedQuery: () => string;
  expandedPaths: () => Record<string, boolean>;
  copiedKey: () => string;
  onTogglePath: (path: string, currentlyExpanded: boolean) => void;
  onCopyValue: (copyKey: string, value: unknown) => void;
}) {
  const isObject = () => props.value !== null && typeof props.value === 'object';
  const isArray = () => Array.isArray(props.value);
  const keyHit = () => props.keyName !== undefined && matchesQuery(props.keyName, props.normalizedQuery());
  const primitiveText = () => {
    const val = props.value;
    if (typeof val === 'string') return `"${val}"`;
    if (val === null) return 'null';
    return String(val);
  };
  const primitiveColor = () => {
    const val = props.value;
    const colors = shellPalette();
    if (typeof val === 'string') return colors.syntaxString;
    if (typeof val === 'number') return colors.syntaxNumber;
    if (typeof val === 'boolean') return colors.syntaxBoolean;
    return colors.syntaxNull;
  };
  const primitiveHit = () => {
    const val = props.value;
    if (val === null || val === undefined) return matchesQuery('null', props.normalizedQuery());
    return matchesQuery(String(val), props.normalizedQuery());
  };
  const entries = computed<[string, unknown][]>(() => {
    const val = props.value;
    if (val === null || typeof val !== 'object') return [];
    if (Array.isArray(val)) return val.map((item, idx) => [String(idx), item]);
    return Object.entries(val as Record<string, unknown>);
  });
  const expanded = () => {
    const explicit = props.expandedPaths()[props.path];
    if (explicit !== undefined) return explicit;
    const query = props.normalizedQuery();
    return props.depth < 1 || (Boolean(query) && jsonValueMatchesQuery(props.value, query));
  };
  const previewSummary = () => {
    const list = entries();
    if (isArray()) {
      const label = list.length === 1
        ? t('chat.toolPart.shell.arraySummarySingle', { count: 1 })
        : t('chat.toolPart.shell.arraySummaryPlural', { count: list.length });
      return `[ ${label} ]`;
    }
    const keys = list.slice(0, 3).map(([k]) => k).join(', ');
    return `{ ${keys}${list.length > 3 ? ', …' : ''} }`;
  };
  const copyID = () => `tree:${props.path}`;

  return <If when={isObject()} else={
    <View class="flex-row items-start gap-1.5 rounded px-1 py-0.5" style={{ paddingLeft: props.depth * 14 + 4 }}>
      <If when={props.keyName !== undefined}>
        <Text style={{ ...codeTextStyle(), flexShrink: 0, color: shellPalette().syntaxProperty, backgroundColor: keyHit() ? shellPalette().matchBg : undefined }}>
          {props.keyName}:
        </Text>
      </If>
      <View selectable class="flex-1 min-w-0">
        <Text style={{ ...codeTextStyle(), color: primitiveColor(), backgroundColor: primitiveHit() ? shellPalette().matchBg : undefined }}>
          {primitiveText()}
        </Text>
      </View>
      <Button
        class="h-6 w-6 items-center justify-center rounded active:bg-accent"
        hitSlop={6}
        accessibilityLabel={t('chat.toolPart.shell.copyValue')}
        onPress={() => props.onCopyValue(copyID(), props.value)}
      >
        <Icon name={props.copiedKey() === copyID() ? 'check' : 'file-copy'} size={12} color={props.copiedKey() === copyID() ? shellPalette().success : token('muted-foreground')} />
      </Button>
    </View>
  }>
    <View>
      <Button
        class="flex-row items-center gap-1 rounded px-1 py-1 active:bg-accent"
        style={{ paddingLeft: props.depth * 14 }}
        onPress={() => props.onTogglePath(props.path, expanded())}
      >
        <Icon name={expanded() ? 'arrow-down-s' : 'arrow-right-s'} size={13} color={token('muted-foreground')} />
        <If when={props.keyName !== undefined}>
          <Text style={{ ...codeTextStyle(), flexShrink: 0, color: shellPalette().syntaxProperty, backgroundColor: keyHit() ? shellPalette().matchBg : undefined }}>
            {props.keyName}:
          </Text>
        </If>
        <Text class="flex-1 min-w-0 text-muted-foreground" style={{ ...microCodeStyle(), numberOfLines: 1 }}>
          {expanded() ? (isArray() ? `[ (${entries().length})` : '{') : previewSummary()}
        </Text>
      </Button>
      <If when={expanded()}>
        <View>
          <Each of={entries()} key={entry => entry[0]}>{entry => {
            const childKey = () => entry()[0];
            const childPath = () => isArray() ? `${props.path}[${childKey()}]` : `${props.path}.${childKey()}`;
            return <NativeJsonTreeNode
              path={childPath()}
              keyName={isArray() ? `[${childKey()}]` : childKey()}
              value={entry()[1]}
              depth={props.depth + 1}
              normalizedQuery={props.normalizedQuery}
              expandedPaths={props.expandedPaths}
              copiedKey={props.copiedKey}
              onTogglePath={props.onTogglePath}
              onCopyValue={props.onCopyValue}
            />;
          }}</Each>
          <Text class="text-muted-foreground" style={{ ...microCodeStyle(), paddingLeft: props.depth * 14 + 16 }}>
            {isArray() ? ']' : '}'}
          </Text>
        </View>
      </If>
    </View>
  </If>;
}

function NativeFlatFieldsView(props: {
  data: () => Record<string, unknown>;
  normalizedQuery: () => string;
  copiedKey: () => string;
  onCopyValue: (copyKey: string, value: unknown) => void;
}) {
  const entries = computed(() => {
    const all = Object.entries(props.data());
    const q = props.normalizedQuery();
    if (!q) return all;
    return all.filter(([key, val]) => matchesQuery(key, q) || matchesQuery(String(val), q));
  });
  return <If when={entries().length > 0} else={
    <View class="py-6 items-center"><Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('chat.toolPart.shell.noMatches')}</Text></View>
  }>
    <View testID="tool-shell-inspector-view-fields" class="rounded-xl border border-border/50 bg-card overflow-hidden">
      <Each of={entries()} key={entry => entry[0]}>{(entry, index) => {
        const key = () => entry()[0];
        const val = () => entry()[1];
        const display = () => val() === null ? 'null' : String(val());
        const semantic = () => nativeShellScalarStyle(key(), val());
        const copyID = () => `field:${key()}`;
        const hitKey = () => matchesQuery(key(), props.normalizedQuery());
        const hitVal = () => matchesQuery(display(), props.normalizedQuery());
        return <View
          class="flex-row items-center gap-2.5 px-3 py-2"
          style={index() > 0 ? { borderTopWidth: 0.5, borderTopColor: token('border') } : undefined}
        >
          <View style={{ width: 92, flexShrink: 0 }}>
            <Text class="text-muted-foreground" style={{ ...microCodeStyle(), numberOfLines: 1, backgroundColor: hitKey() ? shellPalette().matchBg : undefined }}>
              {key()}
            </Text>
          </View>
          <View selectable class="flex-1 min-w-0 flex-row items-center">
            <If when={semantic().isStatusBadge === true} else={
              <Text style={{ ...codeTextStyle(), color: semantic().color, backgroundColor: hitVal() ? shellPalette().matchBg : undefined }}>
                {display()}
              </Text>
            }>
              <View class="flex-row items-center gap-1.5 rounded-md px-2 py-0.5" style={{ backgroundColor: semantic().backgroundColor }}>
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: semantic().color }} />
                <Text class="font-medium" style={{ ...microCodeStyle(), color: semantic().color }}>{display()}</Text>
              </View>
            </If>
          </View>
          <Button
            testID={`tool-shell-field-copy-${key()}`}
            class="h-7 w-7 items-center justify-center rounded-lg active:bg-accent"
            hitSlop={6}
            accessibilityLabel={t('chat.toolPart.shell.copyValue')}
            onPress={() => props.onCopyValue(copyID(), val())}
          >
            <Icon name={props.copiedKey() === copyID() ? 'check' : 'file-copy'} size={13} color={props.copiedKey() === copyID() ? shellPalette().success : token('muted-foreground')} />
          </Button>
        </View>;
      }}</Each>
    </View>
  </If>;
}

function NativeMixedEventsView(props: {
  segments: () => ShellMixedSegment[];
  normalizedQuery: () => string;
  expandedPaths: () => Record<string, boolean>;
  copiedKey: () => string;
  onTogglePath: (path: string, currentlyExpanded: boolean) => void;
  onCopyValue: (copyKey: string, value: unknown) => void;
}) {
  const visibleItems = computed(() => {
    const q = props.normalizedQuery();
    const items: Array<{ id: string; index: number; segment: ShellMixedSegment; filteredText?: string }> = [];
    props.segments().forEach((segment, index) => {
      if (segment.type === 'text') {
        const lines = segment.text.split('\n').filter(line => !q || matchesQuery(line, q));
        if (lines.length > 0) items.push({ id: `text:${index}`, index, segment, filteredText: lines.join('\n') });
        return;
      }
      if (!q || matchesQuery(segment.raw, q)) {
        items.push({ id: `json:${index}`, index, segment });
      }
    });
    return items;
  });

  return <If when={visibleItems().length > 0} else={
    <View class="py-6 items-center"><Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('chat.toolPart.shell.noMatches')}</Text></View>
  }>
    <View testID="tool-shell-inspector-view-events" class="gap-1.5">
      <Each of={visibleItems()} key={item => item.id}>{item => {
        const seg = () => item().segment;
        const rowKey = () => `jsonl:${item().index}`;
        const open = () => props.expandedPaths()[rowKey()] ?? false;
        const jsonRecord = () => seg().type === 'json' ? (seg() as Extract<ShellMixedSegment, { type: 'json' }>).value : {};
        const isWarn = () => {
          const rec = jsonRecord();
          return rec.detected === false || rec.ok === false || rec.level === 'error' || rec.level === 'warn' || rec.error != null;
        };
        const labelKey = () => ['target', 'event', 'type', 'name'].find(candidate => jsonRecord()[candidate] != null);
        const eventLabel = () => {
          const key = labelKey();
          return key ? String(jsonRecord()[key]) : t('chat.toolPart.shell.eventFallback');
        };
        const inlineMeta = () => {
          const key = labelKey();
          return Object.entries(jsonRecord()).filter(([k]) => k !== key).map(([k, v]) => `${k}=${String(v)}`).join(' · ');
        };
        return <If when={seg().type === 'json'} else={
          <View selectable class="px-1 py-0.5"><Text class="text-muted-foreground" style={codeTextStyle()}>{item().filteredText ?? ''}</Text></View>
        }>
          <View class="rounded-xl border border-border/50 bg-card overflow-hidden">
            <Button
              testID={`tool-shell-event-${item().index}`}
              class="flex-row items-center gap-2 px-2.5 py-2 active:bg-accent"
              onPress={() => props.onTogglePath(rowKey(), open())}
            >
              <Icon name={open() ? 'arrow-down-s' : 'arrow-right-s'} size={13} color={token('muted-foreground')} />
              <View style={{ width: 6, height: 6, borderRadius: 3, flexShrink: 0, backgroundColor: isWarn() ? shellPalette().warning : shellPalette().success }} />
              <Text class="text-foreground font-medium" style={{ ...codeTextStyle(), flexShrink: 0 }}>{eventLabel()}</Text>
              <If when={!!inlineMeta()}>
                <Text class="flex-1 min-w-0 text-muted-foreground" style={{ ...microCodeStyle(), numberOfLines: 1 }}>{inlineMeta()}</Text>
              </If>
            </Button>
            <If when={open()}>
              <View class="px-2.5 py-2 bg-muted/30" style={{ borderTopWidth: 0.5, borderTopColor: token('border') }}>
                <NativeJsonTreeNode
                  path={`${rowKey()}:$`}
                  value={jsonRecord()}
                  depth={0}
                  normalizedQuery={props.normalizedQuery}
                  expandedPaths={props.expandedPaths}
                  copiedKey={props.copiedKey}
                  onTogglePath={props.onTogglePath}
                  onCopyValue={props.onCopyValue}
                />
              </View>
            </If>
          </View>
        </If>;
      }}</Each>
    </View>
  </If>;
}

function NativeLogLinesView(props: {
  body: () => string;
  onlyErrors: () => boolean;
  normalizedQuery: () => string;
}) {
  const filteredLines = computed(() => {
    const q = props.normalizedQuery();
    const errOnly = props.onlyErrors();
    return props.body().split(/\r?\n/)
      .map((line, index) => ({ line, num: index + 1 }))
      .filter(({ line }) => {
        if (errOnly && !isShellErrorContextLine(line)) return false;
        if (q && !matchesQuery(line, q)) return false;
        return true;
      });
  });

  return <If when={filteredLines().length > 0} else={
    <View class="py-6 items-center"><Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('chat.toolPart.shell.noMatches')}</Text></View>
  }>
    <View testID="tool-shell-inspector-view-log" selectable class="rounded-xl border border-border/50 bg-muted/20 py-1.5 px-1.5 gap-0.5">
      <Each of={filteredLines()} key={entry => String(entry.num)}>{entry => {
        const line = () => entry().line;
        const isErr = () => isShellErrorLine(line());
        const isPass = () => /(✓|passed)/i.test(line()) && !isErr();
        const isAdd = () => /^\s*\+\s+Received/.test(line());
        const rowBg = () => isErr() ? shellPalette().errorBg : isAdd() ? shellPalette().warningBg : undefined;
        const textColor = () => isErr() ? shellPalette().error : isPass() ? shellPalette().success : isAdd() ? shellPalette().warning : token('foreground');
        return <View class="flex-row items-start gap-2 rounded px-1.5 py-0.5" style={{ backgroundColor: rowBg() }}>
          <View class="items-end" style={{ width: 28, flexShrink: 0 }}>
            <Text class="text-muted-foreground" style={{ ...microCodeStyle(), opacity: 0.65 }}>
              {String(entry().num)}
            </Text>
          </View>
          <Text class="flex-1 min-w-0" style={{ ...codeTextStyle(), color: textColor() }}>
            {line() || ' '}
          </Text>
        </View>;
      }}</Each>
    </View>
  </If>;
}

function NativeShellInspectorBody(props: {
  command: () => string;
  parsed: () => ParsedShellOutput;
  current: () => boolean;
}) {
  const mode = signal<InspectorViewMode>(resolveDefaultViewMode(props.parsed()));
  const query = signal('');
  const onlyErrors = signal(false);
  const expandedPaths = signal<Record<string, boolean>>({});
  const copiedCommand = signal(false);
  const copiedValueKey = signal('');
  let commandTimer: ReturnType<typeof setTimeout> | undefined;
  let valueTimer: ReturnType<typeof setTimeout> | undefined;
  let alive = true;
  cleanup(() => {
    alive = false;
    if (commandTimer !== undefined) clearTimeout(commandTimer);
    if (valueTimer !== undefined) clearTimeout(valueTimer);
  });

  let lastDefaultMode = resolveDefaultViewMode(props.parsed());
  effect(() => {
    const next = resolveDefaultViewMode(props.parsed());
    if (next !== lastDefaultMode) {
      lastDefaultMode = next;
      mode.set(next);
      onlyErrors.set(false);
    }
  });

  const normalizedQuery = () => query().trim().toLowerCase();
  const hasOutput = () => props.parsed().cleanBody.trim().length > 0;
  const tabClass = (active: boolean) => active
    ? 'flex-row items-center gap-1 rounded-md px-2.5 py-1 bg-background border border-border/50'
    : 'flex-row items-center gap-1 rounded-md px-2.5 py-1 active:bg-accent';

  function togglePath(path: string, currentlyExpanded: boolean) {
    expandedPaths.update(prev => ({ ...prev, [path]: !currentlyExpanded }));
  }

  async function copyCommand() {
    if (!props.current()) return;
    const text = props.command();
    if (!text) return;
    chatPressFeedback();
    try {
      await Clipboard.writeText(text);
      if (!alive || !props.current()) return;
      copiedCommand.set(true);
      if (commandTimer !== undefined) clearTimeout(commandTimer);
      commandTimer = setTimeout(() => {
        commandTimer = undefined;
        if (alive) copiedCommand.set(false);
      }, 1400);
    } catch { /* Native selection remains available as fallback. */ }
  }

  async function copyValue(copyKey: string, value: unknown) {
    if (!props.current()) return;
    chatPressFeedback();
    try {
      await Clipboard.writeText(formatValueForCopy(value));
      if (!alive || !props.current()) return;
      copiedValueKey.set(copyKey);
      if (valueTimer !== undefined) clearTimeout(valueTimer);
      valueTimer = setTimeout(() => {
        valueTimer = undefined;
        if (alive) copiedValueKey.set('');
      }, 1400);
    } catch { /* Native selection remains available as fallback. */ }
  }

  return <View class="flex-1 gap-2">
    <If when={hasOutput()}>
      <View class="px-4 gap-2">
        <If when={props.parsed().isJson || props.parsed().hasMixedJson || props.parsed().errorLineCount > 0}>
          <View class="flex-row flex-wrap items-center gap-1.5">
            <If when={props.parsed().isJson}>
              <View class="flex-row items-center gap-0.5 rounded-lg bg-muted p-0.5">
                <If when={props.parsed().isFlatObject}>
                  <Button testID="tool-shell-inspector-tab-fields" class={tabClass(mode() === 'fields')} onPress={() => mode.set('fields')}>
                    <Icon name="align-justify" size={12} color={mode() === 'fields' ? token('foreground') : token('muted-foreground')} />
                    <Text class={mode() === 'fields' ? 'text-foreground font-medium' : 'text-muted-foreground'} style={microCodeStyle()}>
                      {t('chat.toolPart.shell.view.fields')}
                    </Text>
                  </Button>
                </If>
                <Button testID="tool-shell-inspector-tab-tree" class={tabClass(mode() === 'tree')} onPress={() => mode.set('tree')}>
                  <Icon name="node-tree" size={12} color={mode() === 'tree' ? token('foreground') : token('muted-foreground')} />
                  <Text class={mode() === 'tree' ? 'text-foreground font-medium' : 'text-muted-foreground'} style={microCodeStyle()}>
                    {t('chat.toolPart.shell.view.tree')}
                  </Text>
                </Button>
                <Button testID="tool-shell-inspector-tab-raw" class={tabClass(mode() === 'raw')} onPress={() => mode.set('raw')}>
                  <Icon name="code" size={12} color={mode() === 'raw' ? token('foreground') : token('muted-foreground')} />
                  <Text class={mode() === 'raw' ? 'text-foreground font-medium' : 'text-muted-foreground'} style={microCodeStyle()}>
                    {t('chat.toolPart.shell.view.raw')}
                  </Text>
                </Button>
              </View>
            </If>
            <If when={!props.parsed().isJson && props.parsed().hasMixedJson}>
              <View class="flex-row items-center gap-0.5 rounded-lg bg-muted p-0.5">
                <Button testID="tool-shell-inspector-tab-events" class={tabClass(mode() === 'events')} onPress={() => mode.set('events')}>
                  <Icon name="sparkling" size={12} color={mode() === 'events' ? token('foreground') : token('muted-foreground')} />
                  <Text class={mode() === 'events' ? 'text-foreground font-medium' : 'text-muted-foreground'} style={microCodeStyle()}>
                    {t('chat.toolPart.shell.view.events')}
                  </Text>
                </Button>
                <Button testID="tool-shell-inspector-tab-raw" class={tabClass(mode() === 'raw')} onPress={() => mode.set('raw')}>
                  <Icon name="file-text" size={12} color={mode() === 'raw' ? token('foreground') : token('muted-foreground')} />
                  <Text class={mode() === 'raw' ? 'text-foreground font-medium' : 'text-muted-foreground'} style={microCodeStyle()}>
                    {t('chat.toolPart.shell.view.raw')}
                  </Text>
                </Button>
              </View>
            </If>
            <If when={!props.parsed().isJson && !props.parsed().hasMixedJson && props.parsed().errorLineCount > 0}>
              <Button
                testID="tool-shell-inspector-only-errors"
                class="flex-row items-center gap-1 rounded-lg px-2.5 py-1"
                style={{
                  borderWidth: 1,
                  backgroundColor: onlyErrors() ? shellPalette().errorBg : token('muted'),
                  borderColor: onlyErrors() ? shellPalette().errorBorder : token('border'),
                }}
                onPress={() => onlyErrors.set(!onlyErrors())}
              >
                <Icon name="alert" size={12} color={onlyErrors() ? shellPalette().error : token('muted-foreground')} />
                <Text class="font-medium" style={{ ...microCodeStyle(), color: onlyErrors() ? shellPalette().error : token('muted-foreground') }}>
                  {t('chat.toolPart.shell.onlyErrors', { count: props.parsed().errorLineCount })}
                </Text>
              </Button>
            </If>
          </View>
        </If>
        <If when={mode() !== 'raw'}>
          <NativeSheetSearch
            testID="tool-shell-inspector-search"
            clearTestID="tool-shell-inspector-search-clear"
            compact
            value={query()}
            placeholder={t('chat.toolPart.shell.searchPlaceholder')}
            onChange={event => query.set(event.value)}
            onClear={() => query.set('')}
          />
        </If>
      </View>
    </If>

    <Scroll class="flex-1" contentClass="px-4 pt-1 gap-2.5" contentStyle={{ paddingBottom: 24 + safeArea().bottom }} keyboardShouldPersistTaps="handled">
      <If when={props.command().trim().length > 0}>
        <View testID="tool-shell-inspector-command" class="flex-row items-start gap-2 rounded-xl border border-border/50 bg-muted/30 px-3 py-2">
          <Text class="text-muted-foreground font-semibold" style={{ ...codeTextStyle(), flexShrink: 0 }}>$</Text>
          <View selectable class="flex-1 min-w-0">
            <Text class="text-foreground" style={codeTextStyle()}>{props.command()}</Text>
          </View>
          <Button
            testID="tool-shell-inspector-copy-command"
            class="h-7 w-7 items-center justify-center rounded-lg active:bg-accent"
            hitSlop={6}
            accessibilityLabel={copiedCommand() ? t('chat.toolPart.shell.copiedCommand') : t('chat.toolPart.shell.copyCommand')}
            onPress={() => { void copyCommand(); }}
          >
            <Icon name={copiedCommand() ? 'check' : 'file-copy'} size={14} color={copiedCommand() ? shellPalette().success : token('muted-foreground')} />
          </Button>
        </View>
      </If>

      <If when={!hasOutput()}>
        <View class="flex-row items-center justify-between py-2">
          <Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('chat.toolPart.noOutputProduced')}</Text>
          <NativeShellExitBadge code={props.parsed().exitCode} showZero />
        </View>
      </If>

      <If when={hasOutput() && props.parsed().isJson && mode() === 'fields' && props.parsed().isFlatObject}>
        <NativeFlatFieldsView
          data={() => props.parsed().parsedJson as Record<string, unknown>}
          normalizedQuery={normalizedQuery}
          copiedKey={copiedValueKey}
          onCopyValue={(copyKey, val) => { void copyValue(copyKey, val); }}
        />
      </If>

      <If when={hasOutput() && props.parsed().isJson && mode() === 'tree'}>
        <View testID="tool-shell-inspector-view-tree" class="rounded-xl border border-border/50 bg-card p-2.5">
          <NativeJsonTreeNode
            path="$"
            value={props.parsed().parsedJson}
            depth={0}
            normalizedQuery={normalizedQuery}
            expandedPaths={expandedPaths}
            copiedKey={copiedValueKey}
            onTogglePath={togglePath}
            onCopyValue={(copyKey, val) => { void copyValue(copyKey, val); }}
          />
        </View>
      </If>

      <If when={hasOutput() && props.parsed().hasMixedJson && mode() === 'events'}>
        <NativeMixedEventsView
          segments={() => props.parsed().mixedSegments}
          normalizedQuery={normalizedQuery}
          expandedPaths={expandedPaths}
          copiedKey={copiedValueKey}
          onTogglePath={togglePath}
          onCopyValue={(copyKey, val) => { void copyValue(copyKey, val); }}
        />
      </If>

      <If when={hasOutput() && mode() === 'raw'}>
        <View testID="tool-shell-inspector-view-raw" selectable class="rounded-xl border border-border/50 bg-muted/30 p-3">
          <Text class="text-foreground" style={codeTextStyle()}>{props.parsed().cleanBody}</Text>
        </View>
      </If>

      <If when={hasOutput() && !props.parsed().isJson && !props.parsed().hasMixedJson && mode() === 'log'}>
        <NativeLogLinesView
          body={() => props.parsed().cleanBody}
          onlyErrors={onlyErrors}
          normalizedQuery={normalizedQuery}
        />
      </If>
    </Scroll>
  </View>;
}

export type NativeShellOutputInspectorProps = {
  open: boolean;
  mounted: boolean;
  title: string;
  command: string;
  parsed: ParsedShellOutput;
  duration?: string;
  current: () => boolean;
  onOpenChange: (open: boolean) => void;
  onClosed: () => void;
};

export function NativeShellOutputInspector(props: NativeShellOutputInspectorProps) {
  const copiedOutput = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let alive = true;
  cleanup(() => {
    alive = false;
    if (copyTimer !== undefined) clearTimeout(copyTimer);
  });

  effect(() => {
    if (!props.current() && props.open) props.onOpenChange(false);
  });
  effect(() => {
    if (!props.open) {
      copiedOutput.set(false);
      if (copyTimer !== undefined) {
        clearTimeout(copyTimer);
        copyTimer = undefined;
      }
    }
  });

  const resolvedTitle = () => props.title.trim() || t('chat.toolPart.shell.inspectorTitle');

  async function copyCleanOutput() {
    if (!props.current() || props.parsed.cleanBody.length === 0) return;
    chatPressFeedback();
    try {
      await Clipboard.writeText(props.parsed.cleanBody);
      if (!alive || !props.current() || !props.open) return;
      copiedOutput.set(true);
      if (copyTimer !== undefined) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyTimer = undefined;
        if (alive) copiedOutput.set(false);
      }, 1400);
    } catch { /* Native selection remains available as fallback. */ }
  }

  return <If when={props.mounted}>
    <NativeSheet
      testID="tool-shell-inspector-sheet"
      open={props.open}
      closeOnSwipe
      closeOnBackdropPress
      closeOnEscape
      detents={[.72, .98]}
      viewportDetents
      popupClass="bg-background rounded-t-3xl"
      onOpenChange={event => props.onOpenChange(event.open)}
      onClose={props.onClosed}
    >
      <View class="flex-row items-center gap-2 px-4 pb-1">
        <Icon name="terminal" size={16} color={token('muted-foreground')} />
        <Text class="flex-1 min-w-0 text-foreground font-medium" style={{ numberOfLines: 1 }}>{resolvedTitle()}</Text>
        <If when={!!props.duration}>
          <Text class="text-muted-foreground" style={{ ...microCodeStyle(), flexShrink: 0 }}>{props.duration}</Text>
        </If>
        <NativeShellExitBadge testID="tool-shell-inspector-exit-badge" code={props.parsed.exitCode} showZero />
        <Button
          testID="tool-shell-inspector-copy-output"
          class="size-10 items-center justify-center rounded-xl active:bg-accent disabled:opacity-40"
          disabled={!props.current() || props.parsed.cleanBody.length === 0}
          accessibilityLabel={copiedOutput() ? t('chat.toolPart.copiedOutput') : t('chat.toolPart.copyOutput')}
          onPress={() => { void copyCleanOutput(); }}
        >
          <Icon name={copiedOutput() ? 'check' : 'file-copy'} size={17} color={copiedOutput() ? shellPalette().success : token('muted-foreground')} />
        </Button>
        <Button
          testID="tool-shell-inspector-close"
          class="size-11 items-center justify-center"
          accessibilityLabel={t('mobile.surface.closeAria')}
          onPress={() => props.onOpenChange(false)}
        >
          <Icon name="close" size={18} />
        </Button>
      </View>
      <If when={props.open && props.mounted}>
        <NativeShellInspectorBody
          command={() => props.command}
          parsed={() => props.parsed}
          current={props.current}
        />
      </If>
    </NativeSheet>
  </If>;
}
