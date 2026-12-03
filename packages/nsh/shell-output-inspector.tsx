import { cleanup, Clipboard, colorScheme, computed, effect, safeArea, Scroll, signal, Text, token, View, type TextStyle } from 'nsh';
import { Button, TextView } from 'nsh/base';
import { nativeAppearance, nativeChatTextStyle } from './appearance';
import { chatPressFeedback } from './chat-haptics';
import { Icon } from './Icon';
import { t } from './i18n';
import { NativeSheet } from './native-sheet';
import { NativeSheetSearch } from './sheet-search';
import yuriDark from '../ui/src/lib/theme/themes/yuri-2-dark.json';
import yuriLight from '../ui/src/lib/theme/themes/yuri-2-light.json';
import type { Theme } from '../ui/src/types/theme';
import {
  describeShellEvent,
  isShellErrorContextLine,
  isShellErrorLine,
  type ParsedShellOutput,
  type ShellMixedSegment,
} from '../ui/src/components/chat/message/parts/shellOutputModel';

type InspectorViewMode = 'fields' | 'tree' | 'events' | 'raw' | 'log';

const shellPalette = computed(() => {
  const variant = colorScheme();
  const { status, syntax }: Theme['colors'] = (nativeAppearance.current()?.webTheme?.[variant]
    ?? (variant === 'dark' ? yuriDark : yuriLight)).colors;
  return {
    error: status.error,
    errorBg: status.errorBackground,
    success: status.success,
    successBg: status.successBackground,
    warning: status.warning,
    warningBg: status.warningBackground,
    matchBg: status.warningBackground,
    syntaxString: syntax.base.string,
    syntaxNumber: syntax.base.number,
    syntaxBoolean: syntax.tokens?.boolean ?? syntax.base.number,
    syntaxNull: syntax.tokens?.null ?? syntax.base.number,
    syntaxProperty: syntax.tokens?.variableProperty ?? syntax.base.variable,
  };
});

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
      class="flex-row items-center gap-1 rounded-md px-1.5 py-0.5"
      style={{
        flexShrink: 0,
        backgroundColor: success() ? shellPalette().successBg : shellPalette().errorBg,
      }}
    >
      <If when={!success()}><Icon name="alert" size={11} color={shellPalette().error} /></If>
      <Text class="font-medium" style={{ ...microCodeStyle(), color: success() ? shellPalette().success : shellPalette().error }}>
        {t('chat.toolPart.shell.exitCode', { code: props.code ?? 0 })}
      </Text>
    </View>
  </If>;
}

export function NativeShellCommandCopy(props: { command: string; current: () => boolean; testID: string }) {
  const copied = signal('');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let alive = true;
  cleanup(() => {
    alive = false;
    if (timer !== undefined) clearTimeout(timer);
  });
  const confirmed = () => !!copied() && copied() === props.command;

  async function copy() {
    const command = props.command;
    if (!props.current() || !command.trim()) return;
    chatPressFeedback();
    try {
      await Clipboard.writeText(command);
      if (!alive || !props.current() || command !== props.command) return;
      copied.set(command);
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => copied.set(''), 1400);
    } catch { /* Native selection remains available as fallback. */ }
  }

  return <Button testID={props.testID} class="h-7 w-7 shrink-0 items-center justify-center rounded-lg active:bg-accent" hitSlop={6}
    disabled={!props.current() || !props.command.trim()}
    accessibilityLabel={t(confirmed() ? 'chat.toolPart.shell.copiedCommand' : 'chat.toolPart.shell.copyCommand')}
    onPress={() => { void copy(); }}>
    <Icon name={confirmed() ? 'check' : 'file-copy'} size={14} color={confirmed() ? shellPalette().success : token('muted-foreground')} />
  </Button>;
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
    <View testID="tool-shell-inspector-view-fields">
      <Each of={entries()} key={entry => entry[0]}>{(entry, index) => {
        const key = () => entry()[0];
        const val = () => entry()[1];
        const display = () => val() === null ? 'null' : String(val());
        const semantic = () => nativeShellScalarStyle(key(), val());
        const copyID = () => `field:${key()}`;
        const hitKey = () => matchesQuery(key(), props.normalizedQuery());
        const hitVal = () => matchesQuery(display(), props.normalizedQuery());
        return <View
          class={index() > 0 ? 'flex-row items-center gap-2.5 border-t border-foreground/6 px-1.5 py-2' : 'flex-row items-center gap-2.5 px-1.5 py-2'}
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
        const jsonRecord = () => {
          const segment = seg();
          return segment.type === 'json' ? segment.value : {};
        };
        const summary = computed(() => describeShellEvent(jsonRecord()));
        return <If when={seg().type === 'json'} else={
          <View selectable class="px-1 py-0.5"><Text class="text-muted-foreground" style={codeTextStyle()}>{item().filteredText ?? ''}</Text></View>
        }>
          <View class={open() ? 'rounded-lg bg-foreground/5' : 'rounded-lg bg-foreground/3'}>
            <Button
              testID={`tool-shell-event-${item().index}`}
              class="flex-row items-center gap-2 rounded-lg px-2.5 py-2 active:bg-accent"
              onPress={() => props.onTogglePath(rowKey(), open())}
            >
              <Icon name={open() ? 'arrow-down-s' : 'arrow-right-s'} size={13} color={token('muted-foreground')} />
              <View style={{ width: 6, height: 6, borderRadius: 3, flexShrink: 0, backgroundColor: summary().warning ? shellPalette().warning : shellPalette().success }} />
              <View class="flex-1 min-w-0">
                <Text class="text-foreground font-medium" style={{ ...codeTextStyle(), numberOfLines: 1 }}>{summary().label ?? t('chat.toolPart.shell.eventFallback')}</Text>
                <If when={!!summary().detail}>
                  <Text class="text-muted-foreground" style={{ ...microCodeStyle(), numberOfLines: 1 }}>{summary().detail}</Text>
                </If>
              </View>
            </Button>
            <If when={open()}>
              <View class="border-t border-foreground/6 px-2.5 py-2">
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
  wrap: () => boolean;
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

  const lines = (wrap: boolean) => <View selectable class="gap-0.5 px-1.5 py-1.5">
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
        <Text class={wrap ? 'flex-1 min-w-0' : 'shrink-0'} style={{ ...codeTextStyle(), color: textColor() }}>
          {line() || ' '}
        </Text>
      </View>;
    }}</Each>
  </View>;

  return <If when={filteredLines().length > 0} else={
    <View class="py-6 items-center"><Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('chat.toolPart.shell.noMatches')}</Text></View>
  }>
    <View testID="tool-shell-inspector-view-log" class="min-w-0 overflow-hidden">
      <If when={props.wrap()} else={<Scroll horizontal>{lines(false)}</Scroll>}>
        {lines(true)}
      </If>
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
  const wrap = signal(true);
  const expandedPaths = signal<Record<string, boolean>>({});
  const copiedValueKey = signal('');
  let valueTimer: ReturnType<typeof setTimeout> | undefined;
  let alive = true;
  cleanup(() => {
    alive = false;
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
  const canWrap = () => mode() === 'log' || mode() === 'raw';
  const tabClass = (active: boolean) => active
    ? 'flex-row items-center gap-1 rounded-md px-2.5 py-1 bg-foreground/10'
    : 'flex-row items-center gap-1 rounded-md px-2.5 py-1 active:bg-accent';

  function togglePath(path: string, currentlyExpanded: boolean) {
    expandedPaths.update(prev => ({ ...prev, [path]: !currentlyExpanded }));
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
        <If when={props.parsed().isJson || props.parsed().hasMixedJson || canWrap()}>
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
                class="flex-row items-center gap-1 rounded-lg bg-muted px-2.5 py-1 active:bg-accent"
                style={onlyErrors() ? { backgroundColor: shellPalette().errorBg } : undefined}
                selected={onlyErrors()}
                onPress={() => onlyErrors.set(!onlyErrors())}
              >
                <Icon name="alert" size={12} color={onlyErrors() ? shellPalette().error : token('muted-foreground')} />
                <Text class="font-medium" style={{ ...microCodeStyle(), color: onlyErrors() ? shellPalette().error : token('muted-foreground') }}>
                  {t('chat.toolPart.shell.onlyErrors', { count: props.parsed().errorLineCount })}
                </Text>
              </Button>
            </If>
            <If when={canWrap()}>
              <Button testID="tool-shell-inspector-wrap" class="h-8 w-8 items-center justify-center rounded-lg bg-muted active:bg-foreground/10"
                selected={wrap()} accessibilityLabel={t('chat.toolPart.shell.wrapToggleAria')} onPress={() => wrap.set(!wrap())}>
                <Icon name="text-wrap" size={16} color={token(wrap() ? 'foreground' : 'muted-foreground')} />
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
        <View testID="tool-shell-inspector-command" class="flex-row items-start gap-2 rounded-lg bg-foreground/4 px-3 py-2">
          <Text class="text-muted-foreground font-semibold" style={{ ...codeTextStyle(), flexShrink: 0 }}>$</Text>
          <View selectable class="flex-1 min-w-0">
            <Text class="text-foreground" style={codeTextStyle()}>{props.command()}</Text>
          </View>
          <NativeShellCommandCopy testID="tool-shell-inspector-copy-command" command={props.command()} current={props.current} />
        </View>
      </If>

      <View class="min-w-0 rounded-xl bg-foreground/3 p-2">
        <If when={!hasOutput()}>
          <View class="flex-row items-center justify-between py-2">
            <Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('chat.toolPart.noOutputProduced')}</Text>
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
          <View testID="tool-shell-inspector-view-tree" class="p-1">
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
          <TextView testID="tool-shell-inspector-view-raw" selectable
            document={{ blocks: [{ type: 'codeBlock', code: props.parsed().cleanBody, language: props.parsed().isJson ? 'json' : undefined, wrap: wrap() }] }}
            styles={{ codeBlockCode: { ...codeTextStyle(), padding: 12 } }} />
        </If>

        <If when={hasOutput() && !props.parsed().isJson && !props.parsed().hasMixedJson && mode() === 'log'}>
          <NativeLogLinesView
            body={() => props.parsed().cleanBody}
            wrap={wrap}
            onlyErrors={onlyErrors}
            normalizedQuery={normalizedQuery}
          />
        </If>
      </View>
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
