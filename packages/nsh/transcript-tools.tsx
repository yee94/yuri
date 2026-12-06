import { cleanup, computed, createMotion, effect, lifecycle, reduceMotion, safeArea, Scroll, signal, Text, token, untracked, View, windowSize, type Signal } from 'nsh';
import { Button, TextView } from 'nsh/base';
import { chatPressFeedback } from './chat-haptics';
import { t } from './i18n';
import { record, text, type ChatTarget, type Row } from './model';
import { app, sessionWork } from './state';
import { isWebMarkdownToolName, nativeMultiFileEntries, nativeQuestionBody, nativeReadImagePath, nativeReadImageResult, nativeSearchFileMatches, nativeToolDescription, nativeToolDetails, nativeToolDuration, type NativeQuestionBody, type NativeToolFile } from './transcript-tools-model';
import { toolIconSpec } from '../ui/src/components/chat/message/parts/toolIconModel';
import { getSkillNameFromToolPart } from '../ui/src/components/chat/message/parts/skillToolGrouping';
import { isMultiLineOrLongCommand, parseShellOutput } from '../ui/src/components/chat/message/parts/shellOutputModel';
import { formatToolInput, resolveToolDisplayName } from '../ui/src/lib/toolHelpers';
import { toTodoStatus } from '../ui/src/components/chat/todo/todoStatus';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { NativeAgentAvatar } from './chat-identity';
import { NativeTaskProgress, NativeTodoItemRow } from './chat-tasks';
import { NativeVirtualRows } from './virtual-rows';
import { NativeAnimatedNumber, NativeCharacterFadeText, NativeFadeInText, NativeShimmerText } from './text-motion';
import { androidMotionInFlight } from './glass-surface';
import { Icon } from './Icon';
import { NativeFileTypeIcon } from './file-type-icon';
import { nativeChatTextStyle, nativeToolPaletteTokens, nativeToolRailStyle } from './appearance';
import { nativeRemoteTranscriptMarkdownOptions, nativeTranscriptMarkdownStyles } from './transcript-body-markdown';
import { NativeAttachmentCard } from './attachment-card';
import { NativeImagePreview } from './native-image-preview';
import { NativeSheet } from './native-sheet';
import { NativeShellCommandCopy, NativeShellExitBadge, NativeShellOutputInspector, nativeShellScalarStyle } from './shell-output-inspector';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';

export type NativeToolRowProps = {
  childExecuting?: (id: string) => boolean;
  tool: Row;
  target: ChatTarget;
  /** Host generation + active chat fence; also checked before every navigation. */
  current: () => boolean;
  onOpenChat?: (target: ChatTarget) => void;
  onOpenFile?: (path: string, target: ChatTarget, line?: number) => void;
  onOpenReadImageFile?: (path: string, directory: string) => void;
  materializeReadImage?: () => Promise<Row | undefined>;
  /** Held by the turn so a row rebuilt by virtualization keeps its disclosure. */
  disclosure?: Signal<boolean>;
  /** Under a parallel-Agent header the task description leads and the repeated Agent name recedes. */
  agentGroup?: boolean;
  onOpenLink?: (href: string) => void;
  /** Patch is historical tool data, never substituted with the current working-tree diff. */
  onOpenDiff?: (path: string | undefined, target: ChatTarget, files: NativeToolFile[]) => void;
  /** Reports transient navigation failures via the host toast rather than inline row text. */
  onError?: (key: I18nKey) => void;
};
const action = 'min-h-9 px-2 py-1 rounded-lg active:bg-accent disabled:opacity-40 items-center justify-center';
const toolDisplayName = (name: string) => resolveToolDisplayName(name, t);
function RawToolText(props: { value: string; error?: boolean }) {
  return <TextView document={{ blocks: [{ type: 'codeBlock', code: props.value }] }} selectable codeBlockActions={[{ id: 'copy' }]} style={nativeChatTextStyle('assistant')} styles={nativeTranscriptMarkdownStyles('assistant')} class={props.error ? 'text-destructive' : 'text-foreground'} />;
}

/** Same 3×3, 12pt/2400ms wave as Web LatticeOrb, animated on the native thread. */
export function NativeToolChevron(props: { expanded: boolean; size?: number; testID?: string }) {
  return <View testID={props.testID} style={{ flexShrink: 0, opacity: 0.7 }}>
    <Icon name={props.expanded ? 'arrow-down-s' : 'arrow-right-s'} size={props.size ?? 14} color={nativeToolPaletteTokens()?.mutedForeground ?? token('muted-foreground')} />
  </View>;
}

export function NativeToolOrb(props: { current: () => boolean; color?: string }) {
  return <View style={{ width: 12, height: 12 }}><Each of={[0, 1, 2, 3, 4, 5, 6, 7, 8]}>{index => {
    const x = index() % 3, y = Math.floor(index() / 3), center = x === 1 && y === 1;
    const motion = createMotion({ initial: { opacity: .16 } });
    effect(() => {
      if (!props.current() || lifecycle() !== 'active' || reduceMotion() || androidMotionInFlight()) { motion.stop(); motion.opacity.set(center ? 1 : .16); return; }
      void motion.play({ keyframes: [{ offset: 0, opacity: .16 }, { offset: .35, opacity: 1 }, { offset: 1, opacity: .16 }], duration: 2400, delay: Math.hypot(x - 1, y - 1) * 700 - (center ? 180 : 0), iterations: 'infinite', easing: 'easeInOut' });
      return motion.stop;
    });
    cleanup(motion.stop);
    return <View style={{ position: 'absolute', left: (2 + x * 10) * 12 / 28, top: (2 + y * 10) * 12 / 28, width: 4 * 12 / 28, height: 4 * 12 / 28, borderRadius: 2, backgroundColor: props.color ?? String(token('muted-foreground')), opacity: motion.opacity }} />;
  }}</Each></View>;
}

export function nativeToolLabelStyle() {
  const style = nativeChatTextStyle('meta');
  return { ...style, lineHeight: Math.max(20, style.fontSize) };
}

export function NativeToolRow(props: NativeToolRowProps) {
  const localExpanded = signal(false);
  const disclosure = computed(() => props.disclosure ?? localExpanded);
  const expanded = () => disclosure()();
  const setExpanded = (value: boolean) => disclosure().set(value);
  const pendingOpen = signal(false);
  const skillPreview = signal<{ title: string; markdown: string } | null>(null), skillOpen = signal(false);
  const shellInspectorOpen = signal(false), shellInspectorMounted = signal(false);
  const readPreview = signal<{ src: string; path: string; scope: RuntimeScope; toolID: Row['id'] } | null>(null);
  let openingReadImage = false;
  let alive = true;
  cleanup(() => { alive = false; });
  const current = () => alive && props.current();
  const details = computed(() => nativeToolDetails(props.tool));
  const multi = computed(() => nativeMultiFileEntries(details()));
  const question = computed(() => nativeQuestionBody(details()));
  const searchMatches = computed(() => expanded() ? nativeSearchFileMatches(details(), props.target.directory) : []);
  const isTodo = () => ['todowrite', 'todoread'].includes(details().name);
  const todoDone = () => details().todos.filter(todo => todo.status === 'completed').length;
  const now = signal(Date.now());
  const active = () => details().active;
  const shell = () => ['bash', 'shell', 'cmd', 'terminal'].includes(details().name);
  const toolID = () => String(props.tool.id || details().name);
  // Reset transient per-tool state when a recycled List cell switches to another tool.
  let previousToolID: string | undefined;
  effect(() => {
    const id = toolID();
    if (previousToolID === undefined) { previousToolID = id; return; }
    if (id === previousToolID) return;
    previousToolID = id;
    untracked(() => {
      localExpanded.set(false);
      pendingOpen.set(false);
      skillPreview.set(null);
      skillOpen.set(false);
      shellInspectorOpen.set(false);
      shellInspectorMounted.set(false);
      readPreview.set(null);
      openingReadImage = false;
    });
  });
  const parsedShell = computed(() => shell() && (expanded() || shellInspectorMounted())
    ? parseShellOutput(details().output, details().exitCode) : null);
  const flatShellEntries = computed<[string, unknown][]>(() => {
    const parsed = parsedShell();
    if (!parsed || !parsed.isJson || !parsed.isFlatObject || !parsed.parsedJson || typeof parsed.parsedJson !== 'object') return [];
    return Object.entries(parsed.parsedJson as Record<string, unknown>);
  });
  const shellStyle = () => ({ ...nativeChatTextStyle('code'), lineHeight: 20 * (nativeChatTextStyle('code').fontSize ?? 13) / 13 });
  const showShellCommandBlock = () => isMultiLineOrLongCommand(details().command) || !!details().streamingInput;
  const hasShellOutput = () => (parsedShell()?.cleanBody.trim().length ?? 0) > 0;
  const shellExit = () => parsedShell()?.exitCode ?? null;
  const hasNonZeroExit = () => shellExit() !== null && shellExit() !== 0;
  const showShellEmptyOutput = () => !details().slim && !hasShellOutput() && (hasNonZeroExit() || details().status === 'completed');
  const showShellFooter = () => hasShellOutput() || showShellCommandBlock();
  const showShellCard = () => showShellFooter() || showShellEmptyOutput() || hasNonZeroExit();
  const shellSummary = () => {
    const parsed = parsedShell();
    return parsed?.isFlatObject ? null : parsed?.summaryHint;
  };
  const shellFooterCountLabel = () => {
    const parsed = parsedShell();
    if (!parsed) return '';
    if (parsed.truncatedLineCount > 0) {
      return parsed.truncatedLineCount === 1
        ? t('chat.toolPart.shell.moreLinesSingle', { count: 1 })
        : t('chat.toolPart.shell.moreLinesPlural', { count: parsed.truncatedLineCount });
    }
    if (parsed.lineCount > 0) {
      return parsed.lineCount === 1
        ? t('chat.toolPart.shell.lineCountSingle', { count: 1 })
        : t('chat.toolPart.shell.lineCountPlural', { count: parsed.lineCount });
    }
    return '';
  };
  function openShellInspector() {
    if (!current() || !shell()) return;
    chatPressFeedback();
    shellInspectorMounted.set(true);
    shellInspectorOpen.set(true);
  }
  const rowStyle = nativeToolLabelStyle;
  const palette = nativeToolPaletteTokens;
  const failed = () => ['error', 'failed'].includes(details().status);
  const taskBusy = () => {
    const row = details();
    return row.task && !failed() && (active() || !props.target.remote && !!row.sessionID && props.childExecuting?.(row.sessionID) === true);
  };
  const grouped = () => props.agentGroup === true && details().task;
  const titleColor = () => grouped() ? palette()?.description : palette()?.title;
  const descriptionColor = () => grouped() ? palette()?.title : palette()?.description;
  const icon = () => toolIconSpec(details().name);
  const skillName = computed(() => details().name === 'skill' ? getSkillNameFromToolPart(props.tool) : null);
  const hasSkillOutput = () => details().name === 'skill' && details().status === 'completed' && !!details().output.trim();
  const filePath = () => {
    const row = details();
    if (row.name === 'lsp' || row.name === 'skill' || isTodo()) return '';
    return row.path || (row.files.length === 1 ? row.files[0].path : '');
  };
  const totals = computed(() => {
    const files = details().files;
    if (!files.some(file => file.additions !== undefined || file.deletions !== undefined)) return undefined;
    return { added: files.reduce((sum, file) => sum + (file.additions ?? 0), 0), removed: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0) };
  });
  const directFile = () => {
    if (props.target.remote || !props.onOpenFile || props.target.kind !== 'session') return undefined;
    const row = details();
    if (['read', 'view', 'file_read', 'cat', 'lsp'].includes(row.name)) return row.path && !row.path.endsWith('/') ? row.path : undefined;
    if (row.name !== 'skill') return undefined;
    const directory = text(record(record(props.tool.state).metadata ?? props.tool.metadata).dir).trim();
    const path = row.path || directory;
    if (!path || path === '<built-in>') return undefined;
    return /\/skill\.md$/i.test(path) ? path : `${path.replace(/\/+$/, '')}/SKILL.md`;
  };
  const readImagePath = computed(() => details().name === 'read' && details().status === 'completed'
    ? nativeReadImagePath(details().path, props.target.directory) : undefined);
  const diffTool = () => ['edit', 'multiedit', 'apply_patch', 'write', 'create', 'file_write'].includes(details().name);
  const navigation = () => hasSkillOutput() || !!readImagePath() && !expanded() && !!app.runtimeScope()
    || !props.target.remote && ((details().task && !!props.onOpenChat) || !!directFile() || (diffTool() && (!!details().files[0] || details().name === 'apply_patch' && !!props.onOpenDiff)));
  effect(() => { if (!current()) { skillOpen.set(false); shellInspectorOpen.set(false); } });
  effect(() => {
    if (!current() || !shell() || !active() || lifecycle() !== 'active' || details().start === undefined || details().end !== undefined) return;
    const timer = setInterval(() => now.set(Date.now()), 250);
    return () => clearInterval(timer);
  });
  const title = () => details().agent ? details().agent!.charAt(0).toUpperCase() + details().agent!.slice(1) : (details().task && !details().sessionID && !['completed', 'error'].includes(details().status) ? t('chat.assistantStatus.delegatingTask') : toolDisplayName(details().name));
  function navigate(work: () => void) {
    if (props.target.remote || !current()) return;
    try { work(); } catch { if (current()) props.onError?.('common.unavailable'); }
  }
  function openChild() {
    if (props.target.remote || !current()) return;
    const sessionID = details().sessionID;
    if (!sessionID) return;
    const known = sessionWork().identities.get(sessionID);
    navigate(() => props.onOpenChat?.({
      kind: 'session',
      id: sessionID,
      title: known?.title || details().title || details().description || sessionID,
      directory: known?.directory || props.target.directory,
    }));
  }
  effect(() => {
    if (!pendingOpen() || !details().sessionID || !current()) return;
    pendingOpen.set(false); openChild();
  });
  const readCurrent = (scope: RuntimeScope, toolID: Row['id'], path: string) => current() && lifecycle() === 'active'
    && props.tool.id === toolID && readImagePath() === path && sameRuntimeScope(scope, app.runtimeScope());
  async function openReadImage(path: string) {
    const scope = app.runtimeScope(), tool = props.tool;
    if (!scope || !readCurrent(scope, tool.id, path) || openingReadImage || readPreview()) return;
    openingReadImage = true;
    try {
      const full = tool.slim === true ? await props.materializeReadImage?.() : tool;
      if (!readCurrent(scope, tool.id, path)) return;
      const src = full && nativeReadImageResult(full, props.target);
      if (src) { readPreview.set({ src, path, scope, toolID: tool.id }); return; }
      if (!props.target.remote && props.onOpenReadImageFile) {
        navigate(() => props.onOpenReadImageFile?.(path, props.target.directory));
        return;
      }
      if (directFile()) navigate(() => props.onOpenFile?.(path, props.target, details().line));
      else setExpanded(!expanded());
    } finally { openingReadImage = false; }
  }
  function mainPress() {
    if (!current()) return;
    chatPressFeedback();
    const d = details(), first = d.files[0];
    if (hasSkillOutput()) {
      if (skillPreview()) return;
      const output = d.output.trim();
      const wrapped = /^<skill_content\b[^>\r\n]*>\r?\n?([\s\S]*)<\/skill_content>$/.exec(output);
      skillPreview.set({ title: skillName() || title(), markdown: wrapped?.[1].trim() ?? output });
      skillOpen.set(true);
      return;
    }
    if (!props.target.remote && d.task && props.onOpenChat) { if (d.sessionID) openChild(); else pendingOpen.set(true); return; }
    const imagePath = readImagePath();
    if (imagePath && app.runtimeScope()) { void openReadImage(imagePath); return; }
    const path = directFile();
    if (path) { navigate(() => props.onOpenFile?.(path, props.target, d.line)); return; }
    if (!props.target.remote && diffTool()) {
      if (first) {
        const multipleFiles = d.files.some(file => file.path !== first.path);
        if (props.onOpenDiff && (multipleFiles || first.patch || first.before !== undefined || first.after !== undefined)) {
          navigate(() => props.onOpenDiff?.(multipleFiles ? undefined : first.path, props.target, d.files));
          return;
        }
        if (d.name === 'apply_patch' && props.onOpenDiff) {
          navigate(() => props.onOpenDiff?.(undefined, props.target, d.files));
          return;
        }
        if (props.onOpenFile) {
          navigate(() => props.onOpenFile?.(first.path, props.target, d.line));
          return;
        }
      } else if (d.name === 'apply_patch' && props.onOpenDiff) {
        navigate(() => props.onOpenDiff?.(undefined, props.target, []));
        return;
      }
    }
    setExpanded(!expanded());
  }
  return <View class="gap-1">
    <View class="flex-row items-center gap-1">
      <Button testID={details().task && details().sessionID ? `tool-session-${details().sessionID}` : `tool-expand-${String(props.tool.id || details().name)}`} class={multi().length > 0 ? 'min-h-6 w-full min-w-0 flex-row flex-wrap flex-1 items-center rounded-lg py-0.5 active:bg-foreground/5' : 'min-h-6 min-w-0 flex-row flex-1 items-center gap-1.5 rounded-lg py-0.5 active:bg-foreground/5'} style={multi().length > 0 ? { columnGap: 8, rowGap: 2 } : undefined} hitSlop={8} disabled={!current()} onPress={mainPress} accessibilityLabel={title()}>
        <View class="items-center justify-center" style={{ width: 16, height: 16 }}><If when={details().task && !!(details().agent || details().sessionID)} else={<If when={active()} else={<If when={isTodo() && details().todos.length > 0} else={<Icon name={icon().name} size={icon().size} color={failed() ? palette()?.error : palette()?.icon} />}><NativeTaskProgress completed={todoDone()} total={details().todos.length} active={current()} size={14} color={palette()?.icon} /></If>}><NativeToolOrb current={current} color={palette()?.icon} /></If>}><NativeAgentAvatar name={details().sessionID || details().agent} size={14} /></If></View>
        <If when={taskBusy()} else={<NativeCharacterFadeText class={failed() ? 'text-destructive font-medium' : 'text-muted-foreground font-medium'} style={{ ...rowStyle(), color: failed() ? palette()?.error : titleColor(), flexShrink: 0 }} text={title()} current={current} />}>
          <NativeShimmerText testID={details().sessionID ? `tool-session-working-${details().sessionID}` : undefined} class="text-muted-foreground font-medium" active text={title()} style={{ ...rowStyle(), color: titleColor(), flexShrink: 0 }} current={current} />
        </If>
        <If when={shell() && !!nativeToolDuration(details().start, details().end, active() ? now() : undefined)}><NativeAnimatedNumber testID={`tool-duration-${String(props.tool.id || details().name)}`} class="text-muted-foreground" style={{ ...rowStyle(), color: token('muted-foreground'), opacity: .8 }} text={nativeToolDuration(details().start, details().end, active() ? now() : undefined)} active={active()} current={current} /></If>
        <If when={multi().length > 0} else={<><If when={!!filePath()}><NativeFileTypeIcon path={filePath()} isDirectory={/[\\/]$/.test(filePath())} size={13} /></If><NativeFadeInText class="text-muted-foreground flex-1" style={{ ...rowStyle(), color: descriptionColor(), numberOfLines: 1 }} text={skillName() || nativeToolDescription(details(), props.target.directory)} current={current} /></>}>
          <Each of={multi()} key={entry => entry.path}>{entry => <View class="flex-row items-center gap-1" style={{ maxWidth: '100%', flexShrink: 1, minWidth: 0 }}>
            <NativeFileTypeIcon path={entry().path} size={13} />
            <Text class="text-muted-foreground" style={{ ...rowStyle(), color: palette()?.description, flexShrink: 1, minWidth: 0, numberOfLines: 1 }}>{entry().name}</Text>
            <If when={entry().added !== null || entry().removed !== null}><View class="flex-row" style={{ flexShrink: 0 }}><Text class="text-success" style={rowStyle()}>+{entry().added ?? 0}</Text><Text class="text-muted-foreground" style={{ ...rowStyle(), color: palette()?.description }}>/</Text><Text class="text-destructive" style={rowStyle()}>-{entry().removed ?? 0}</Text></View></If>
          </View>}</Each>
        </If>
        <If when={multi().length === 0 && !!totals()}><View class="flex-row"><Text class="text-success" style={rowStyle()}>+{totals()!.added}</Text><Text class="text-muted-foreground" style={rowStyle()}>/</Text><Text class="text-destructive" style={rowStyle()}>-{totals()!.removed}</Text></View></If>
        <If when={details().todos.length > 0}><Text class="text-muted-foreground" style={{ ...rowStyle(), fontVariant: ['tabular-nums'], flexShrink: 0 }}>{todoDone()}/{details().todos.length}</Text></If>
        <If when={!navigation()}><NativeToolChevron expanded={expanded()} /></If>
      </Button>
      <If when={navigation() && details().task}><Button testID={`tool-details-${String(props.tool.id || details().name)}`} class="min-h-0 h-6 w-6 items-end justify-center rounded-lg active:bg-foreground/6" hitSlop={8} accessibilityLabel={t('chat.toolPart.output')} disabled={!current()} onPress={() => setExpanded(!expanded())}><NativeToolChevron expanded={expanded()} /></Button></If>
    </View>
    <If when={expanded()}>
      <If when={shell()}><View selectable class="ml-2 pl-3 border-l py-1 gap-1" style={nativeToolRailStyle()}>
        <If when={showShellCard()}>
          <View class="rounded-xl bg-foreground/3 px-2.5 py-2 gap-1.5">
            <If when={showShellCommandBlock()}>
              <View class="flex-row items-start gap-1.5 rounded-lg bg-foreground/4 px-2 py-1.5">
                <Text class="text-muted-foreground font-semibold" style={{ ...shellStyle(), flexShrink: 0 }}>$</Text>
                <Text testID={`tool-shell-input-${toolID()}`} class="flex-1 min-w-0 text-muted-foreground" style={{ ...shellStyle(), numberOfLines: 4 }}>
                  {details().command || details().streamingInput}
                </Text>
                <If when={!!details().command.trim()}>
                  <NativeShellCommandCopy testID={`tool-shell-copy-command-${toolID()}`} command={details().command} current={current} />
                </If>
              </View>
            </If>
            <If when={hasShellOutput()}>
              <If when={parsedShell()!.isJson && parsedShell()!.isFlatObject} else={
                <Text testID={`tool-shell-output-${toolID()}`} class="text-foreground" style={shellStyle()}>
                  {parsedShell()!.previewLines.join('\n')}
                </Text>
              }>
                <View testID={`tool-shell-output-${toolID()}`} class="flex-row flex-wrap" style={{ columnGap: 12, rowGap: 4 }}>
                  <Each of={flatShellEntries()} key={entry => entry[0]}>{entry => {
                    const key = () => entry()[0];
                    const val = () => entry()[1];
                    const semantic = () => nativeShellScalarStyle(key(), val());
                    return <View class="flex-row items-baseline gap-0.5" style={{ maxWidth: '100%' }}>
                      <Text class="text-muted-foreground" style={{ ...shellStyle(), flexShrink: 0 }}>{key()}=</Text>
                      <Text class={semantic().isStatusBadge ? 'font-medium' : undefined} style={{ ...shellStyle(), color: semantic().color, flexShrink: 1 }}>
                        {val() === null ? 'null' : String(val())}
                      </Text>
                    </View>;
                  }}</Each>
                </View>
              </If>
            </If>
            <If when={showShellEmptyOutput() || (!showShellFooter() && hasNonZeroExit())}>
              <View class="flex-row items-center justify-between gap-2">
                <If when={showShellEmptyOutput()}>
                  <Text class="flex-1 text-muted-foreground" style={nativeChatTextStyle('meta')}>
                    {!showShellFooter() && shellExit() === 0
                      ? t('chat.toolPart.shell.noOutputWithExitCode', { code: 0 })
                      : t('chat.toolPart.noOutputProduced')}
                  </Text>
                </If>
                <If when={!showShellFooter()}>
                  <NativeShellExitBadge testID={`tool-shell-exit-${toolID()}`} code={shellExit()} />
                </If>
              </View>
            </If>
            <If when={showShellFooter()}>
              <View class="flex-row flex-wrap items-center justify-between gap-2 pt-0.5">
                <View class="flex-row flex-1 min-w-0 flex-wrap items-center gap-1.5">
                  <NativeShellExitBadge testID={`tool-shell-exit-${toolID()}`} code={shellExit()} />
                  <If when={!!shellSummary()}>
                    <View class="flex-row min-w-0 items-center gap-1 rounded-md bg-foreground/6 px-1.5 py-px" style={{ flexShrink: 1, maxWidth: '100%' }}>
                      <If when={!!parsedShell()?.isJson}><Icon name="code-box" size={11} color={palette()?.icon ?? token('muted-foreground')} /></If>
                      <Text testID={`tool-shell-summary-${toolID()}`} class="text-foreground" style={{ ...shellStyle(), fontSize: 11, lineHeight: 15, numberOfLines: 1, flexShrink: 1 }}>
                        {shellSummary()}
                      </Text>
                    </View>
                  </If>
                  <If when={!!shellFooterCountLabel()}>
                    <Text testID={`tool-shell-footer-count-${toolID()}`} class="text-muted-foreground" style={{ ...nativeChatTextStyle('meta'), fontSize: 12, lineHeight: 16 }}>
                      {shellFooterCountLabel()}
                    </Text>
                  </If>
                </View>
                <Button
                  testID={`tool-shell-inspect-${toolID()}`}
                  class="flex-row items-center gap-1 rounded-lg bg-muted px-2.5 py-1 active:bg-foreground/10 disabled:opacity-40"
                  style={{ flexShrink: 0 }}
                  hitSlop={6}
                  disabled={!current()}
                  onPress={openShellInspector}
                >
                  <Icon name="expand-diagonal" size={12} />
                  <Text class="text-foreground font-medium" style={{ ...nativeChatTextStyle('meta'), fontSize: 12, lineHeight: 16 }}>
                    {parsedShell()!.isJson ? t('chat.toolPart.shell.viewFullJson') : t('chat.toolPart.shell.viewFullOutput')}
                  </Text>
                </Button>
              </View>
            </If>
          </View>
        </If>
      </View></If>
      <If when={!shell() && isTodo() && details().todos.length > 0}>
        <Scroll style={{ maxHeight: Math.max(0, windowSize().height - safeArea().top - safeArea().bottom) * .46 }} contentClass="ml-0.5 pl-1.5 border-l py-0.5" contentStyle={nativeToolRailStyle()}>
          <Each of={details().todos}>{(todo, index) => <NativeTodoItemRow
            testID={`tool-todo-${toolID()}-${index()}`}
            content={String(todo().content || '')}
            status={toTodoStatus(text(todo().status))}
            divider={index() > 0}
            textStyle={rowStyle()}
          />}</Each>
        </Scroll>
      </If>
      <If when={!shell() && !(isTodo() && details().todos.length > 0)}>
    <Each of={details().files} key={file => file.path}>{file => <View class="gap-1">
      <View class="flex-row items-center gap-2"><NativeFileTypeIcon path={file().path} size={14} /><Text class="flex-1 min-w-0 text-sm text-foreground">{file().path}{file().additions === undefined ? '' : ` +${file().additions}`}{file().deletions === undefined ? '' : ` −${file().deletions}`}</Text></View>
      <View class="flex-row flex-wrap gap-2">
         <If when={!props.target.remote && !!props.onOpenFile}><Button class={action} disabled={!current()} onPress={() => navigate(() => props.onOpenFile?.(file().path, props.target, details().line))}><Text class="text-foreground">{t('chat.toolPart.openFileAtFirstChange')}</Text></Button></If>
         <If when={!props.target.remote && !!props.onOpenDiff && !!(file().patch || file().before !== undefined || file().after !== undefined)}><Button class={action} disabled={!current()} onPress={() => navigate(() => props.onOpenDiff?.(file().path, props.target, details().files))}><Text class="text-foreground">{t('chat.toolPart.openFileDiff')}</Text></Button></If>
      </View>
    </View>}</Each>
      <Scroll style={{ maxHeight: Math.max(0, windowSize().height - safeArea().top - safeArea().bottom) * .4 }} contentClass="ml-2 pl-3 border-l py-1 gap-2" contentStyle={nativeToolRailStyle()}>
        <If when={question()?.kind === 'answers'}><Each of={(question() as Extract<NativeQuestionBody, { kind: 'answers' }>).items}>{item => <View testID="tool-question-answer" class="gap-0.5"><Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{item().question}</Text><View selectable><Text class="text-foreground" style={rowStyle()}>{item().answer}</Text></View></View>}</Each></If>
        <If when={question()?.kind === 'questions'}><Each of={(question() as Extract<NativeQuestionBody, { kind: 'questions' }>).items}>{item => <View testID="tool-question-asked" class="gap-0.5">
          <If when={!!item().header}><Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{item().header}</Text></If>
          <Text class="text-foreground" style={rowStyle()}>{item().question}</Text>
          <If when={item().options.length > 0}><View class="flex-row flex-wrap gap-1 pt-0.5"><Each of={item().options}>{option => <View class="px-1.5 py-0.5 rounded bg-muted/30 border border-border/30"><Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{option()}</Text></View>}</Each></View></If>
        </View>}</Each></If>
        <If when={question()?.kind === 'awaiting'}><Text class="text-muted-foreground" style={rowStyle()}>{t('chat.toolPart.awaitingResponse')}</Text></If>
        <If when={!navigation() && !question() && !details().todos.length && !details().task && Object.keys(details().input).length > 0}><Text class="text-muted-foreground italic" style={{ ...rowStyle(), opacity: .7 }}>{typeof details().input.content === 'string' ? text(details().input.content) : formatToolInput(details().input, details().name)}</Text></If>
        <If when={!!details().streamingInput}><RawToolText value={details().streamingInput} /></If>
        <Each of={details().summary}>{entry => <View class="flex-row items-center gap-1.5"><Icon name={toolIconSpec(entry().tool || 'tool').name} size={14} color={palette()?.icon} /><Text class="text-muted-foreground" style={rowStyle()}>{toolDisplayName(entry().tool || 'tool')}</Text><Text class="text-muted-foreground flex-1" style={{ ...rowStyle(), numberOfLines: 1 }}>{entry().state?.title}</Text></View>}</Each>
        <If when={searchMatches().length > 0} else={<If when={!!details().output && !question() && !details().todos.length}><If when={details().task || isWebMarkdownToolName(details().name)} else={<RawToolText value={details().output} />}>
            <TextView markdown={details().output} selectable links={props.target.remote || props.onOpenLink ? 'report' : 'open'}
              options={props.target.remote ? { ...nativeRemoteTranscriptMarkdownOptions, links: !!props.onOpenLink } : undefined}
              onLinkPress={event => { if (current()) props.onOpenLink?.(event.url); }} style={rowStyle()} styles={nativeTranscriptMarkdownStyles('assistant', false, undefined, 'framed')}
              renderImage={props.target.remote ? image => <NativeAttachmentCard file={{ type: 'file', url: image.src, filename: image.alt, mime: 'image/*' }} target={props.target} current={current} /> : undefined} />
          </If></If>}>
          <NativeVirtualRows each={searchMatches()} rowKey={item => item.key} estimatedHeight={28} gap={2}>{match => {
            const canOpen = () => !props.target.remote && !!props.onOpenFile && props.target.kind === 'session';
            return <Button
              testID={`tool-search-match-${toolID()}-${match().key}`}
              class="min-h-7 px-1.5 py-1 rounded-lg flex-row items-start gap-1.5 active:bg-foreground/6"
              disabled={!current() || !canOpen()}
              onPress={() => { if (canOpen()) { chatPressFeedback(); navigate(() => props.onOpenFile?.(match().path, props.target, match().line)); } }}
            >
              <View style={{ paddingTop: 2 }}><NativeFileTypeIcon path={match().path} size={13} /></View>
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-foreground" style={{ ...rowStyle(), numberOfLines: 1 }}>{match().displayPath}{match().line !== undefined ? `:${match().line}` : ''}</Text>
                <If when={!!match().preview}><Text class="text-muted-foreground font-mono" style={{ ...nativeChatTextStyle('meta'), fontSize: 11, lineHeight: 16, numberOfLines: 2 }}>{match().preview}</Text></If>
              </View>
            </Button>;
          }}</NativeVirtualRows>
        </If>
        <If when={!details().slim && !details().output && details().status === 'completed'}><Text class="text-xs text-muted-foreground">{t('chat.toolPart.noOutputProduced')}</Text></If>
      </Scroll>
      </If>
    </If>
    <If when={readPreview()}>{preview => {
      const value = preview();
      const active = () => readCurrent(value.scope, value.toolID, value.path);
      return <NativeImagePreview open items={[{ src: value.src, label: value.path.split('/').at(-1) }]} active={active()} current={active}
        onOpenChange={() => {}} onClosed={() => readPreview.set(null)} />;
    }}</If>
    <If when={shellInspectorMounted() && !!parsedShell()}>
      <NativeShellOutputInspector
        open={shellInspectorOpen()}
        mounted={shellInspectorMounted()}
        title={nativeToolDescription(details(), props.target.directory) || title()}
        command={details().command || details().streamingInput}
        parsed={parsedShell()!}
        duration={nativeToolDuration(details().start, details().end, active() ? now() : undefined) || undefined}
        current={current}
        onOpenChange={open => shellInspectorOpen.set(open)}
        onClosed={() => shellInspectorMounted.set(false)}
      />
    </If>
    <If when={!!skillPreview()}><NativeSheet testID="tool-skill-sheet" open={skillOpen()} closeOnSwipe closeOnBackdropPress closeOnEscape detents={[.72, .98]} viewportDetents
      popupClass="bg-background rounded-t-3xl" onOpenChange={event => skillOpen.set(event.open)} onClose={() => skillPreview.set(null)}>
      <View class="flex-row items-center gap-2 px-4">
        <Text class="flex-1 text-foreground font-medium" style={{ numberOfLines: 1 }}>{skillPreview()?.title}</Text>
        <Button testID="tool-skill-close" class="size-11 items-center justify-center" accessibilityLabel={t('mobile.surface.closeAria')} onPress={() => skillOpen.set(false)}><Icon name="close" size={18} /></Button>
      </View>
      <Scroll class="flex-1" contentClass="px-4" contentStyle={{ paddingBottom: 24 + safeArea().bottom }}>
        <TextView testID="tool-skill-markdown" markdown={skillPreview()?.markdown ?? ''} selectable links="report" options={nativeRemoteTranscriptMarkdownOptions}
          class="text-foreground" styles={nativeTranscriptMarkdownStyles('assistant', false, undefined, 'framed')} codeBlockActions={[{ id: 'copy' }]} />
      </Scroll>
    </NativeSheet></If>
  </View>;
}
