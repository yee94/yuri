import { cleanup, Clipboard, colorScheme, computed, effect, platform, safeArea, Scroll, signal, Text, token, View, type TextStyle } from 'nsh';
import { Button, Menu, MenuButton, MenuItem, TextView } from 'nsh/base';
import { nativeAppearance, nativeChatTextStyle } from './appearance';
import { chatPressFeedback } from './chat-haptics';
import { NativeFileTypeIcon } from './file-type-icon';
import { Icon } from './Icon';
import { t } from './i18n';
import { NativeSheet } from './native-sheet';
import { NativeVirtualRows } from './virtual-rows';
import type { NativeSearchFileGroup, NativeSearchFileMatch, NativeSearchOutput } from './transcript-tools-model';
import { toolIconSpec } from '../ui/src/components/chat/message/parts/toolIconModel';
import yuriDark from '../ui/src/lib/theme/themes/yuri-2-dark.json';
import yuriLight from '../ui/src/lib/theme/themes/yuri-2-light.json';
import type { Theme } from '../ui/src/types/theme';

type SearchInspectorMode = 'matches' | 'raw';

const searchPalette = computed(() => {
  const variant = colorScheme();
  const { status }: Theme['colors'] = (nativeAppearance.current()?.webTheme?.[variant]
    ?? (variant === 'dark' ? yuriDark : yuriLight)).colors;
  return {
    error: status.error,
    errorBg: status.errorBackground,
    success: status.success,
    warning: status.warning,
    warningBg: status.warningBackground,
  };
});

function codeTextStyle(): TextStyle {
  const base = nativeChatTextStyle('code');
  return { ...base, lineHeight: 19 * (base.fontSize ?? 13) / 13 };
}

function microCodeStyle(): TextStyle {
  const base = nativeChatTextStyle('code');
  return { fontFamily: base.fontFamily, fontSize: 11, lineHeight: 15 };
}

function metaTextStyle(): TextStyle {
  return nativeChatTextStyle('meta');
}

function SearchFileCard(props: {
  group: NativeSearchFileGroup;
  canOpenFile: boolean;
  current: () => boolean;
  onPressMatch: (path: string, line?: number) => void;
}) {
  const previewMatches = () => props.group.matches.slice(0, 50);
  return <View testID={`tool-search-group-${props.group.path}`} class="rounded-xl bg-foreground/4 overflow-hidden">
    <View class="px-3 py-2 flex-row items-center gap-2">
      <NativeFileTypeIcon path={props.group.path} size={15} />
      <View class="flex-1 min-w-0 flex-row items-baseline gap-1.5">
        <Text class="text-foreground font-medium" style={{ ...metaTextStyle(), flexShrink: 1, numberOfLines: 1 }}>{props.group.fileName}</Text>
        <If when={!!props.group.dirPath}>
          <Text class="text-muted-foreground/70" style={{ ...microCodeStyle(), flexShrink: 2, numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{props.group.dirPath}</Text>
        </If>
      </View>
      <If when={props.group.matches.length > 1}>
        <Text class="text-muted-foreground/70" style={{ ...microCodeStyle(), flexShrink: 0, fontVariant: ['tabular-nums'] }}>
          {String(props.group.matches.length)}
        </Text>
      </If>
    </View>
    <Each of={previewMatches()} key={item => item.key}>{item =>
      <SearchMatchRow
        match={item()}
        canOpenFile={props.canOpenFile}
        current={props.current}
        onPress={props.onPressMatch}
      />
    }</Each>
  </View>;
}

function SearchMatchRow(props: {
  match: NativeSearchFileMatch;
  canOpenFile: boolean;
  current: () => boolean;
  onPress: (path: string, line?: number) => void;
}) {
  return <View class="border-t border-foreground/6">
    <Button
      testID={`tool-search-match-${props.match.key}`}
      class="min-h-9 px-3 py-2 flex-row items-start gap-2.5 active:bg-foreground/8 disabled:opacity-75"
      disabled={!props.current() || !props.canOpenFile}
      onPress={() => props.onPress(props.match.path, props.match.line)}
    >
      <If when={props.match.line !== undefined}>
        <View class="items-end" style={{ width: 32, flexShrink: 0, paddingTop: 2 }}>
          <Text class="text-muted-foreground/65" style={{ ...microCodeStyle(), fontVariant: ['tabular-nums'] }}>
            {String(props.match.line)}
          </Text>
        </View>
      </If>
      <View class="flex-1 min-w-0">
        <Text class="text-foreground/90" style={{ ...codeTextStyle(), fontSize: 12, lineHeight: 17, numberOfLines: 3 }}>
          {props.match.preview || `${props.match.displayPath}${props.match.line !== undefined ? `:${props.match.line}` : ''}`}
        </Text>
      </View>
      <If when={props.canOpenFile}>
        <View style={{ paddingTop: 2, opacity: 0.4 }}><Icon name="arrow-right-s" size={13} color={token('muted-foreground')} /></View>
      </If>
    </Button>
  </View>;
}

export type NativeSearchOutputInspectorProps = {
  open: boolean;
  mounted: boolean;
  toolName: string;
  title: string;
  parsed: NativeSearchOutput;
  running?: boolean;
  slim?: boolean;
  materializing?: boolean;
  materializeFailed?: boolean;
  onRetryMaterialize?: () => void;
  error?: string;
  canOpenFile: boolean;
  current: () => boolean;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenChange: (open: boolean) => void;
  onClosed: () => void;
};

export function NativeSearchOutputInspector(props: NativeSearchOutputInspectorProps) {
  const mode = signal<SearchInspectorMode>('matches');
  const copied = signal<'query' | 'output' | null>(null);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingFile: { path: string; line?: number } | null = null;
  let alive = true;

  cleanup(() => {
    alive = false;
    pendingFile = null;
    if (copyTimer !== undefined) clearTimeout(copyTimer);
  });

  effect(() => {
    if (!props.current() && props.open) {
      pendingFile = null;
      props.onOpenChange(false);
    }
  });

  effect(() => {
    if (!props.open) {
      mode.set('matches');
      copied.set(null);
      if (copyTimer !== undefined) {
        clearTimeout(copyTimer);
        copyTimer = undefined;
      }
    }
  });

  const hasOutput = () => props.parsed.rawOutput.trim().length > 0;
  const hasStructured = () => props.parsed.groups.length > 0;
  const isContentMode = () => props.parsed.kind === 'content';
  const queryCopyText = () => {
    const parts: string[] = [];
    if (props.parsed.pattern) parts.push(props.parsed.pattern);
    if (props.parsed.scopePath) parts.push(props.parsed.scopePath);
    if (props.parsed.include) parts.push(props.parsed.include);
    return parts.join(' ');
  };

  function requestOpenFile(path: string, line?: number) {
    if (!props.current() || !props.open || !props.canOpenFile || !props.onOpenFile) return;
    chatPressFeedback();
    pendingFile = { path, line };
    props.onOpenChange(false);
  }

  function handleSheetClosed() {
    const next = pendingFile;
    pendingFile = null;
    props.onClosed();
    if (alive && props.current() && next) {
      props.onOpenFile?.(next.path, next.line);
    }
  }

  async function copy(kind: 'query' | 'output') {
    const value = kind === 'query' ? queryCopyText() : props.parsed.rawOutput;
    if (!props.current() || !props.open || !value.trim()) return;
    chatPressFeedback();
    try {
      await Clipboard.writeText(value);
      if (!alive || !props.current() || !props.open) return;
      copied.set(kind);
      if (copyTimer !== undefined) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyTimer = undefined;
        if (alive) copied.set(null);
      }, 1400);
    } catch { /* Native selection remains available as fallback. */ }
  }

  const fileCountLabel = () => {
    const count = props.parsed.fileCount;
    return count === 1
      ? t('chat.toolPart.search.fileCountSingle', { count })
      : t('chat.toolPart.search.fileCountPlural', { count });
  };

  const matchCountLabel = () => {
    const count = props.parsed.matchCount;
    return count === 1
      ? t('chat.toolPart.search.matchCountSingle', { count })
      : t('chat.toolPart.search.matchCountPlural', { count });
  };

  const icon = () => toolIconSpec(props.toolName);
  const actionClass = 'size-10 shrink-0 items-center justify-center rounded-xl active:bg-accent disabled:opacity-40';
  const systemMenu = platform.os === 'android' || (platform.os === 'ios' && Number.parseInt(platform.version, 10) > 0);
  const optionsID = 'tool-search-inspector-options';

  const actions = computed(() => {
    const items: { id: string; label: string; checked?: boolean; select: () => void }[] = [];
    if (hasStructured() && hasOutput()) {
      items.push({
        id: 'matches',
        label: t('chat.toolPart.search.view.matches'),
        checked: mode() === 'matches',
        select: () => mode.set('matches'),
      });
      items.push({
        id: 'raw',
        label: t('chat.toolPart.shell.view.raw'),
        checked: mode() === 'raw',
        select: () => mode.set('raw'),
      });
    }
    if (queryCopyText()) {
      items.push({
        id: 'copy-query',
        label: t(copied() === 'query' ? 'chat.toolPart.search.copiedQuery' : 'chat.toolPart.search.copyQuery'),
        select: () => { void copy('query'); },
      });
    }
    return items;
  });

  function selectAction(id: string) {
    if (!props.current() || !props.open) return;
    actions().find(item => item.id === id)?.select();
  }

  const optionsIcon = () => <Icon name={copied() === 'query' ? 'check' : 'more-2'} size={18}
    color={copied() === 'query' ? searchPalette().success : token('muted-foreground')} />;

  const showRawFallback = () => mode() === 'raw' || (hasOutput() && !hasStructured());

  return <If when={props.mounted}>
    <NativeSheet
      testID="tool-search-inspector-sheet"
      open={props.open}
      closeOnSwipe
      closeOnBackdropPress
      closeOnEscape
      detents={[.72, .98]}
      viewportDetents
      popupClass="bg-background rounded-t-3xl"
      onOpenChange={event => props.onOpenChange(event.open)}
      onClose={handleSheetClosed}
    >
      <View testID="tool-search-inspector-header" class="flex-row shrink-0 items-center gap-1.5 px-4 pb-1">
        <Icon name={icon().name} size={16} color={token('muted-foreground')} />
        <View class="flex-1 min-w-0 flex-row items-center gap-2">
          <Text class="text-foreground font-medium" style={{ flexShrink: 1, numberOfLines: 1 }}>{props.title}</Text>
          <If when={hasStructured()}>
            <View testID="tool-search-inspector-stats" class="flex-row items-center gap-1.5" style={{ flexShrink: 0 }}
              accessibilityLabel={isContentMode() ? `${fileCountLabel()}, ${matchCountLabel()}` : fileCountLabel()}>
              <View class="flex-row items-center gap-1 rounded-md bg-foreground/6 px-1.5 py-0.5">
                <Icon name="file-text" size={11} color={token('muted-foreground')} />
                <Text class="text-muted-foreground font-medium" style={{ ...microCodeStyle(), fontVariant: ['tabular-nums'] }}>{String(props.parsed.fileCount)}</Text>
              </View>
              <If when={isContentMode()}>
                <View class="flex-row items-center gap-1 rounded-md bg-foreground/6 px-1.5 py-0.5">
                  <Icon name="search" size={11} color={token('muted-foreground')} />
                  <Text class="text-muted-foreground font-medium" style={{ ...microCodeStyle(), fontVariant: ['tabular-nums'] }}>{String(props.parsed.matchCount)}</Text>
                </View>
              </If>
            </View>
          </If>
          <If when={props.parsed.truncated}>
            <View testID="tool-search-inspector-truncated" accessibilityLabel={t('chat.toolPart.search.truncated')}
              class="size-5 shrink-0 items-center justify-center rounded-md" style={{ backgroundColor: searchPalette().warningBg }}>
              <Icon name="error-warning" size={12} color={searchPalette().warning} />
            </View>
          </If>
        </View>
        <If when={actions().length > 0}>
          {systemMenu ? <MenuButton testID={optionsID} class={actionClass} disabled={!props.current()}
              accessibilityLabel={t('mobile.projects.menu.label')}
              items={actions().map(({ id, label, checked }) => ({ id, label, checked }))}
              onSelect={({ id }) => selectAction(id)}>{optionsIcon()}</MenuButton>
            : <Menu placement="bottom" align="end" offset={6} popupClass="min-w-40 rounded-xl border border-border bg-card p-1"
                trigger={<Button testID={optionsID} class={actionClass} disabled={!props.current()} accessibilityLabel={t('mobile.projects.menu.label')}>{optionsIcon()}</Button>}>
                <Each of={actions()} key={item => item.id}>{item => <MenuItem testID={`${optionsID}-${item().id}`} checked={item().checked}
                  class="min-h-11 flex-row items-center gap-2 rounded-lg px-3 active:bg-accent" onSelect={() => selectAction(item().id)}>
                  <Text class="text-sm text-card-foreground">{item().label}</Text>
                  <If when={item().checked === true}><Icon name="check" size={14} /></If>
                </MenuItem>}</Each>
              </Menu>}
        </If>
        <Button testID="tool-search-inspector-copy-output" class={actionClass} disabled={!props.current() || !hasOutput()}
          accessibilityLabel={t(copied() === 'output' ? 'chat.toolPart.copiedOutput' : 'chat.toolPart.copyOutput')}
          onPress={() => { void copy('output'); }}>
          <Icon name={copied() === 'output' ? 'check' : 'file-copy'} size={17} color={copied() === 'output' ? searchPalette().success : token('muted-foreground')} />
        </Button>
        <Button testID="tool-search-inspector-close" class={actionClass}
          accessibilityLabel={t('mobile.surface.closeAria')} onPress={() => props.onOpenChange(false)}>
          <Icon name="close" size={18} />
        </Button>
      </View>

      <If when={props.open}>
        <Scroll testID="tool-search-inspector-scroll" class="flex-1" contentClass="px-4 pt-1 gap-2.5" contentStyle={{ paddingBottom: 24 + safeArea().bottom }} keyboardShouldPersistTaps="handled">
          <If when={!!props.error}>
            <View testID="tool-search-inspector-error" class="rounded-xl px-3 py-2.5 flex-row items-start gap-2" style={{ backgroundColor: searchPalette().errorBg }}>
              <View style={{ paddingTop: 2 }}><Icon name="alert" size={14} color={searchPalette().error} /></View>
              <View selectable class="flex-1 min-w-0">
                <Text style={{ ...metaTextStyle(), color: searchPalette().error }}>{props.error}</Text>
              </View>
            </View>
          </If>

          <If when={props.slim && !hasOutput() && !props.error}>
            <View class="rounded-xl bg-foreground/3 py-8 px-4 items-center gap-2.5">
              <If when={props.materializeFailed} else={
                <Text class="text-muted-foreground" style={metaTextStyle()}>{t('common.loading')}</Text>
              }>
                <Text class="text-muted-foreground text-center" style={metaTextStyle()}>{t('chat.activity.outputLoadFailed')}</Text>
                <If when={!!props.onRetryMaterialize}>
                  <Button testID="tool-search-inspector-retry" class="min-h-9 px-3 rounded-lg bg-secondary active:bg-accent items-center justify-center"
                    onPress={() => props.onRetryMaterialize?.()}>
                    <Text class="text-foreground font-medium" style={metaTextStyle()}>{t('chat.activity.outputRetry')}</Text>
                  </Button>
                </If>
              </If>
            </View>
          </If>

          <If when={!props.slim || hasOutput()}>
            <If when={showRawFallback()}>
              <View class="min-w-0 rounded-xl bg-foreground/3 p-2">
                <TextView testID="tool-search-inspector-view-raw" selectable
                  document={{ blocks: [{ type: 'codeBlock', code: props.parsed.rawOutput, wrap: true }] }}
                  styles={{ codeBlockCode: { ...codeTextStyle(), padding: 12 } }} />
              </View>
            </If>

            <If when={!showRawFallback() && !hasStructured() && !props.error}>
              <View class="rounded-xl bg-foreground/3 py-8 px-4 items-center">
                <Text class="text-muted-foreground" style={metaTextStyle()}>
                  {props.running ? t('chat.toolPart.search.running') : t('chat.toolPart.search.noMatches')}
                </Text>
              </View>
            </If>

            <If when={!showRawFallback() && hasStructured()}>
              <View testID="tool-search-inspector-view-matches" class={isContentMode() ? 'min-w-0 gap-2.5' : 'min-w-0 gap-2'}>
                <If when={isContentMode()} else={
                  <NativeVirtualRows each={props.parsed.groups} rowKey={group => group.path} estimatedHeight={46} gap={8}>{group =>
                    <Button
                      testID={`tool-search-match-${group().matches[0]!.key}`}
                      class="min-h-11 rounded-xl bg-foreground/4 px-3 py-2.5 flex-row items-center gap-2.5 active:bg-foreground/8 disabled:opacity-70"
                      disabled={!props.current() || !props.canOpenFile}
                      onPress={() => requestOpenFile(group().path)}
                    >
                      <NativeFileTypeIcon path={group().path} size={16} />
                      <View class="flex-1 min-w-0 flex-row items-baseline gap-1.5">
                        <Text class="text-foreground font-medium" style={{ ...metaTextStyle(), flexShrink: 1, numberOfLines: 1 }}>{group().fileName}</Text>
                        <If when={!!group().dirPath}>
                          <Text class="text-muted-foreground/70" style={{ ...microCodeStyle(), flexShrink: 2, numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{group().dirPath}</Text>
                        </If>
                      </View>
                      <If when={props.canOpenFile}>
                        <View style={{ opacity: 0.4 }}><Icon name="arrow-right-s" size={14} color={token('muted-foreground')} /></View>
                      </If>
                    </Button>
                  }</NativeVirtualRows>
                }>
                  <NativeVirtualRows each={props.parsed.groups} rowKey={group => group.path} estimatedHeight={84} gap={10}>{group =>
                    <SearchFileCard
                      group={group()}
                      canOpenFile={props.canOpenFile}
                      current={props.current}
                      onPressMatch={requestOpenFile}
                    />
                  }</NativeVirtualRows>
                </If>
              </View>
            </If>
          </If>
        </Scroll>
      </If>
    </NativeSheet>
  </If>;
}
