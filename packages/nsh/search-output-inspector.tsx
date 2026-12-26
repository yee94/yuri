import { cleanup, computed, effect, platform, signal, Text, token, View } from 'nsh';
import { Button, TextView } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { chatPressFeedback } from './chat-haptics';
import { NativeFileTypeIcon } from './file-type-icon';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive } from './kit';
import { createInspectorCopy, inspectorCodeTextStyle, inspectorMicroCodeStyle, inspectorPalette, InspectorSheet, type InspectorAction } from './output-inspector';
import { NativeVirtualRows } from './virtual-rows';
import type { NativeSearchFileGroup, NativeSearchFileMatch, NativeSearchOutput } from './transcript-tools-model';
import { toolIconSpec } from '../ui/src/components/chat/message/parts/toolIconModel';

const FileTitleRow = (props: { path: string; fileName: string; dirPath?: string; iconSize: number }) => <>
  <NativeFileTypeIcon path={props.path} size={props.iconSize} />
  <View class="flex-1 min-w-0 flex-row items-baseline gap-1.5">
    <Text class="text-foreground font-medium" style={{ ...nativeChatTextStyle('meta'), flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{props.fileName}</Text>
    <If when={!!props.dirPath}><Text class="text-muted-foreground/70" style={{ ...inspectorMicroCodeStyle(), flexShrink: 2, numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{props.dirPath}</Text></If>
  </View>
</>;

const SearchStatPill = (props: { icon: 'file-text' | 'search'; count: number }) => <View class="flex-row items-center gap-1 rounded-md bg-foreground/6 px-1.5 py-0.5"><Icon name={props.icon} size={11} color={token('muted-foreground')} /><Text class="text-muted-foreground font-medium" style={{ ...inspectorMicroCodeStyle(), fontVariant: ['tabular-nums'] }}>{String(props.count)}</Text></View>;

const SearchMatchRow = (props: { match: NativeSearchFileMatch; canOpenFile: boolean; current: () => boolean; onPress: (path: string, line?: number) => void }) =>
  <View class="border-t border-foreground/6"><Button testID={`tool-search-match-${props.match.key}`} class="min-h-9 px-3 py-2 flex-row items-start gap-2.5 active:bg-foreground/8 disabled:opacity-75" disabled={!props.current() || !props.canOpenFile} onPress={() => props.onPress(props.match.path, props.match.line)}>
    <If when={props.match.line !== undefined}><View class="items-end" style={{ width: 32, flexShrink: 0, paddingTop: 2 }}><Text class="text-muted-foreground/65" style={{ ...inspectorMicroCodeStyle(), fontVariant: ['tabular-nums'] }}>{String(props.match.line)}</Text></View></If>
    <View class="flex-1 min-w-0"><Text class="text-foreground/90" style={{ ...inspectorCodeTextStyle(19), fontSize: 12, lineHeight: 17, numberOfLines: 3 }}>{props.match.preview || `${props.match.displayPath}${props.match.line !== undefined ? `:${props.match.line}` : ''}`}</Text></View>
    <If when={props.canOpenFile}><View style={{ paddingTop: 2, opacity: 0.4 }}><Icon name="arrow-right-s" size={13} color={token('muted-foreground')} /></View></If>
  </Button></View>;

const SearchFileCard = (props: { group: NativeSearchFileGroup; canOpenFile: boolean; current: () => boolean; onPressMatch: (path: string, line?: number) => void }) =>
  <View testID={`tool-search-group-${props.group.path}`} class="rounded-xl bg-foreground/4 overflow-hidden">
    <View class="px-3 py-2 flex-row items-center gap-2">
      <FileTitleRow path={props.group.path} fileName={props.group.fileName} dirPath={props.group.dirPath} iconSize={15} />
      <If when={props.group.matches.length > 1}><Text class="text-muted-foreground/70" style={{ ...inspectorMicroCodeStyle(), flexShrink: 0, fontVariant: ['tabular-nums'] }}>{String(props.group.matches.length)}</Text></If>
    </View>
    <Each of={props.group.matches.slice(0, 50)} key={i => i.key}>{item => <SearchMatchRow match={item()} canOpenFile={props.canOpenFile} current={props.current} onPress={props.onPressMatch} />}</Each>
  </View>;

export type NativeSearchOutputInspectorProps = {
  open: boolean; mounted: boolean; toolName: string; title: string; parsed: NativeSearchOutput;
  running?: boolean; slim?: boolean; materializing?: boolean; materializeFailed?: boolean;
  onRetryMaterialize?: () => void; error?: string; canOpenFile: boolean; current: () => boolean;
  onOpenFile?: (path: string, line?: number) => void; onOpenChange: (open: boolean) => void; onClosed: () => void;
};

export function NativeSearchOutputInspector(props: NativeSearchOutputInspectorProps) {
  const mode = signal<'matches' | 'raw'>('matches'), alive = createActive(undefined, false);
  const copyState = createInspectorCopy<'query' | 'output'>(() => props.current() && props.open);
  let pendingFile: { path: string; line?: number } | null = null;
  cleanup(() => { pendingFile = null; });
  effect(() => { if (!props.current() && props.open) { pendingFile = null; props.onOpenChange(false); } });
  effect(() => { if (!props.open) { mode.set('matches'); copyState.reset(); } });

  const hasOutput = () => props.parsed.rawOutput.trim().length > 0, hasStructured = () => props.parsed.groups.length > 0, isContent = () => props.parsed.kind === 'content';
  const queryCopyText = () => [props.parsed.pattern, props.parsed.scopePath, props.parsed.include].filter(Boolean).join(' ');
  const requestOpenFile = (path: string, line?: number) => {
    if (!props.current() || !props.open || !props.canOpenFile || !props.onOpenFile) return;
    chatPressFeedback();
    if (!platform.desktop) pendingFile = { path, line };
    props.onOpenChange(false);
    if (platform.desktop && alive() && props.current()) props.onOpenFile(path, line);
  };
  const handleClosed = () => {
    const next = pendingFile, open = alive() && props.current() ? props.onOpenFile : undefined;
    pendingFile = null;
    props.onClosed();
    if (next) open?.(next.path, next.line);
  };
  const fileLabel = () => t(props.parsed.fileCount === 1 ? 'chat.toolPart.search.fileCountSingle' : 'chat.toolPart.search.fileCountPlural', { count: props.parsed.fileCount });
  const matchLabel = () => t(props.parsed.matchCount === 1 ? 'chat.toolPart.search.matchCountSingle' : 'chat.toolPart.search.matchCountPlural', { count: props.parsed.matchCount });

  const actions = computed<InspectorAction[]>(() => {
    const items: InspectorAction[] = [];
    if (hasStructured() && hasOutput()) items.push({ id: 'matches', label: t('chat.toolPart.search.view.matches'), checked: mode() === 'matches', select: () => mode.set('matches') }, { id: 'raw', label: t('chat.toolPart.shell.view.raw'), checked: mode() === 'raw', select: () => mode.set('raw') });
    if (queryCopyText()) items.push({ id: 'copy-query', label: t(copyState.copied() === 'query' ? 'chat.toolPart.search.copiedQuery' : 'chat.toolPart.search.copyQuery'), select: () => { void copyState.copy('query', queryCopyText()); } });
    return items;
  });
  const showRaw = () => mode() === 'raw' || (hasOutput() && !hasStructured());

  return <InspectorSheet prefix="tool-search-inspector" open={props.open} mounted={props.mounted} icon={toolIconSpec(props.toolName).name} title={props.title} headerGapClass="gap-2"
    headerExtra={<>
      <If when={hasStructured()}><View testID="tool-search-inspector-stats" class="flex-row items-center gap-1.5" style={{ flexShrink: 0 }} accessibilityLabel={isContent() ? `${fileLabel()}, ${matchLabel()}` : fileLabel()}><SearchStatPill icon="file-text" count={props.parsed.fileCount} /><If when={isContent()}><SearchStatPill icon="search" count={props.parsed.matchCount} /></If></View></If>
      <If when={props.parsed.truncated}><View testID="tool-search-inspector-truncated" accessibilityLabel={t('chat.toolPart.search.truncated')} class="size-5 shrink-0 items-center justify-center rounded-md" style={{ backgroundColor: inspectorPalette().warningBg }}><Icon name="error-warning" size={12} color={inspectorPalette().warning} /></View></If>
    </>}
    actions={actions()} optionsCopied={copyState.copied() === 'query'} outputCopied={copyState.copied() === 'output'} hasOutput={hasOutput()} error={props.error} current={props.current}
    onCopyOutput={() => { void copyState.copy('output', props.parsed.rawOutput); }} onOpenChange={props.onOpenChange} onClose={handleClosed}>
    <If when={props.slim && !hasOutput() && !props.error}>
      <View class="rounded-xl bg-foreground/3 py-8 px-4 items-center gap-2.5">
        <If when={props.materializeFailed} else={<Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('common.loading')}</Text>}>
          <Text class="text-muted-foreground text-center" style={nativeChatTextStyle('meta')}>{t('chat.activity.outputLoadFailed')}</Text>
          <If when={!!props.onRetryMaterialize}><Button testID="tool-search-inspector-retry" class="min-h-9 px-3 rounded-lg bg-secondary active:bg-accent items-center justify-center" onPress={() => props.onRetryMaterialize?.()}><Text class="text-foreground font-medium" style={nativeChatTextStyle('meta')}>{t('chat.activity.outputRetry')}</Text></Button></If>
        </If>
      </View>
    </If>
    <If when={!props.slim || hasOutput()}>
      <If when={showRaw()}><View class="min-w-0 rounded-xl bg-foreground/3 p-2"><TextView testID="tool-search-inspector-view-raw" selectable document={{ blocks: [{ type: 'codeBlock', code: props.parsed.rawOutput, wrap: true }] }} styles={{ codeBlockCode: { ...inspectorCodeTextStyle(19), padding: 12 } }} /></View></If>
      <If when={!showRaw() && !hasStructured() && !props.error}><View class="rounded-xl bg-foreground/3 py-8 px-4 items-center"><Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{props.running ? t('chat.toolPart.search.running') : t('chat.toolPart.search.noMatches')}</Text></View></If>
      <If when={!showRaw() && hasStructured()}>
        <View testID="tool-search-inspector-view-matches" class={isContent() ? 'min-w-0 gap-2.5' : 'min-w-0 gap-2'}>
          <If when={isContent()} else={
            <NativeVirtualRows each={props.parsed.groups} rowKey={g => g.path} estimatedHeight={46} gap={8}>{group =>
              <Button testID={`tool-search-match-${group().matches[0]!.key}`} class="min-h-11 rounded-xl bg-foreground/4 px-3 py-2.5 flex-row items-center gap-2.5 active:bg-foreground/8 disabled:opacity-70" disabled={!props.current() || !props.canOpenFile} onPress={() => requestOpenFile(group().path)}>
                <FileTitleRow path={group().path} fileName={group().fileName} dirPath={group().dirPath} iconSize={16} />
                <If when={props.canOpenFile}><View style={{ opacity: 0.4 }}><Icon name="arrow-right-s" size={14} color={token('muted-foreground')} /></View></If>
              </Button>
            }</NativeVirtualRows>
          }>
            <NativeVirtualRows each={props.parsed.groups} rowKey={g => g.path} estimatedHeight={84} gap={10}>{group => <SearchFileCard group={group()} canOpenFile={props.canOpenFile} current={props.current} onPressMatch={requestOpenFile} />}</NativeVirtualRows>
          </If>
        </View>
      </If>
    </If>
  </InspectorSheet>;
}
