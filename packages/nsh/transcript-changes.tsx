import { cleanup, computed, effect, platform, signal, Text, token, untracked, View, type Signal } from 'nsh';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { androidMotionInFlight } from './glass-surface';
import { NativeFileTypeIcon } from './file-type-icon';
import { NativeVirtualRows } from './virtual-rows';
import { t } from './i18n';
import type { ChatTarget } from './model';
import type { PageOperation } from './page-operations';
import type { ChangesSource } from './chat-changes-model';
import type { TurnRecord } from '../ui/src/components/chat/lib/turns/types';
import { cachedTurnChanges, loadTurnChanges } from './state';
import { needsTurnChangesRead, readTurnChanges, turnChangeRows, turnChangesCacheKey, turnChangesMessageID, turnChangesSignature, type TurnChangeFile } from './transcript-changes-model';

const previewLimit = 3;

function ChangeCounts(props: { additions?: number; deletions?: number }) {
  const style = platform.os === 'android' ? { fontSize: 11, fontVariant: ['tabular-nums' as const] } : undefined;
  return <If when={props.additions !== undefined && props.deletions !== undefined}>
    <View class="flex-row gap-1.5 shrink-0">
      <Text class="text-xs font-medium text-success" style={style}>+{props.additions}</Text>
      <Text class="text-xs font-medium text-destructive" style={style}>-{props.deletions}</Text>
    </View>
  </If>;
}

export function NativeTurnChangesCard(props: {
  turn: TurnRecord; target: ChatTarget; directories: readonly string[];
  operation: () => PageOperation | null;
  onOpen: (source: Extract<ChangesSource, { kind: 'turn' }>) => void;
  onRevert?: (messageID: string) => Promise<void>;
  revertDisabled: boolean;
  /** Held by the chat so a card rebuilt by the List keeps its disclosure. */
  disclosure?: Signal<boolean>;
}) {
  const android = platform.os === 'android';
  const desktop = platform?.desktop === true;
  const actionLabel = android ? { fontSize: 11, numberOfLines: 1 } : undefined;
  const fallbackExpanded = signal(false);
  const disclosure = computed(() => props.disclosure ?? fallbackExpanded);
  const expanded = () => disclosure()();
  const setExpanded = (value: boolean) => disclosure().set(value);
  const revertingKey = signal<string | null>(null);
  const reverting = () => revertingKey() === cacheKey();
  const readNeeded = computed(() => needsTurnChangesRead(props.turn));
  const signature = computed(() => turnChangesSignature(props.turn));
  const cacheKey = computed(() => turnChangesCacheKey(props.turn));
  // Seed synchronously: a remounted row, older-page insertion or session re-entry presents the
  // settled card in its final form instead of reading the Host again.
  const loadedState = signal<{ key: string; files: readonly TurnChangeFile[] } | undefined>(
    untracked(() => {
      if (!readNeeded()) return undefined;
      const key = cacheKey(), cached = cachedTurnChanges(props.target, key);
      return cached ? { key, files: cached } : undefined;
    }),
  );
  const loadedFiles = () => {
    const state = loadedState();
    return state?.key === cacheKey() ? state.files : undefined;
  };
  let readAttempt = 0, alive = true;
  cleanup(() => { alive = false; readAttempt++; });
  async function load(operation: PageOperation, key: string) {
    const attempt = ++readAttempt;
    const current = () => alive && attempt === readAttempt && operation.current();
    const turn = props.turn;
    try {
      const files = await loadTurnChanges(props.target, key, () => readTurnChanges(operation.request, props.target, turn));
      if (current()) loadedState.set({ key, files });
    } catch {
      // Keep the projected file list when the historical diff is unavailable.
    }
  }
  effect(() => {
    const operation = props.operation(), needed = readNeeded(), key = cacheKey();
    const scrolling = androidMotionInFlight();
    untracked(() => {
      readAttempt++;
      if (!needed) return;
      const cached = cachedTurnChanges(props.target, key);
      if (cached) { if (loadedFiles() !== cached) loadedState.set({ key, files: cached }); return; }
      if (!scrolling && operation?.current() && !loadedFiles()) void load(operation, key);
    });
  });
  const files = computed(() => turnChangeRows(props.turn, props.target.directory, props.directories, readNeeded() ? loadedFiles() : undefined));
  const count = () => files().length || (readNeeded() && !loadedFiles() ? props.turn.diffStats?.files ?? 0 : 0);
  const hidden = () => files().length - previewLimit;
  const totals = computed(() => {
    if (readNeeded() && !loadedFiles()) return undefined;
    if (!props.turn.turnDiffFromMessageId && !readNeeded()) return props.turn.diffStats;
    return files().reduce((sum, file) => ({ additions: sum.additions + (file.additions ?? 0), deletions: sum.deletions + (file.deletions ?? 0) }), { additions: 0, deletions: 0 });
  });
  const messageID = () => turnChangesMessageID(props.turn);
  const complete = () => !readNeeded() || !!loadedFiles();
  const canOpen = (file?: TurnChangeFile) => files().length > 0 && (complete() || !!file?.repoDirectory);
  function open(file?: TurnChangeFile) {
    if (!canOpen(file) || !props.operation()?.current()) return;
    const available = complete() ? files() : files().filter(file => !!file.repoDirectory);
    props.onOpen({ kind: 'turn', directory: props.target.directory, sessionID: props.target.id, messageID: messageID(), files: available, path: file?.path, revision: signature() });
  }
  async function revert() {
    if (!props.onRevert || props.revertDisabled || reverting() || !props.operation()?.current()) return;
    const key = cacheKey();
    revertingKey.set(key);
    try { await props.onRevert(messageID()); }
    finally { if (alive && revertingKey() === key) revertingKey.set(null); }
  }
  return <If when={count() > 0}>
    <View testID={`turn-changes-${props.turn.turnId}`} class={desktop ? 'rounded-xl p-1' : 'rounded-2xl p-1.5 android:p-1'} style={{ backgroundColor: `color-mix(in srgb, ${token('foreground')} 5.5%, ${token('background')})` }}>
      <View class={desktop ? 'flex-row items-center gap-2 px-2 py-1' : 'flex-row items-center gap-2 px-2 py-1.5 android:flex-wrap'}>
        <View class="flex-row items-center flex-1 min-w-0 gap-2" style={android ? { flexBasis: 112 } : undefined}>
          <View class="h-7 w-7 android:h-6 android:w-6 shrink-0 rounded-lg bg-secondary items-center justify-center"><Icon name="file-edit" size={android ? 14 : 15} /></View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-xs font-semibold text-foreground" style={{ numberOfLines: android ? 2 : 1 }}>{t(count() === 1 ? 'chat.changedFiles.editedFilesSingle' : 'chat.changedFiles.editedFilesPlural', { count: count() })}</Text>
            <If when={!!totals()}><ChangeCounts additions={totals()?.additions} deletions={totals()?.deletions} /></If>
            {/* WebView parity: hold the totals line while the diff is unread so the title never shifts. */}
            <If when={!totals()}><Text testID="turn-changes-totals-pending" accessible={false} class="text-xs font-medium text-muted-foreground opacity-50">···</Text></If>
          </View>
        </View>
        <View class="flex-row items-center gap-2 android:gap-1.5 shrink-0" style={android ? { marginLeft: 'auto', maxWidth: '100%' } : undefined}>
          <If when={!!props.onRevert}><Button testID="turn-changes-undo" class={desktop ? 'h-7 px-2 flex-row gap-1 items-center rounded-md hover:bg-accent disabled:opacity-40' : 'min-h-9 android:min-h-7 px-1.5 flex-row gap-1 items-center active:bg-accent rounded-lg disabled:opacity-40'} disabled={props.revertDisabled || reverting() || !props.operation()?.current()} onPress={() => { void revert(); }}><Text class="text-xs text-muted-foreground" style={actionLabel}>{t('chat.changedFiles.actions.revert')}</Text><Icon name="arrow-go-back" size={13} /></Button></If>
          <Button testID="turn-changes-open" class={desktop ? 'h-7 min-w-0 px-2.5 items-center justify-center rounded-md bg-secondary hover:bg-accent disabled:opacity-40' : 'min-h-9 android:min-h-7 min-w-0 px-2.5 items-center justify-center rounded-lg bg-secondary active:bg-accent disabled:opacity-40'} disabled={!canOpen() || !props.operation()?.current()} onPress={() => open()}><Text class="text-xs font-semibold text-foreground" style={actionLabel}>{t('chat.changedFiles.actions.viewChanges')}</Text></Button>
        </View>
      </View>
      <If when={files().length > 0}><View class={desktop ? 'rounded-lg overflow-hidden' : 'rounded-xl overflow-hidden'} style={{ backgroundColor: `color-mix(in srgb, ${token('foreground')} 2%, ${token('background')})` }}>
        <NativeVirtualRows each={expanded() ? files() : files().slice(0, previewLimit)} rowKey={file => file.path} estimatedHeight={desktop ? 28 : android ? 32 : 36}>{file => {
          const separator = () => file().path.lastIndexOf('/') + 1;
          return <Button testID={`turn-change-file-${file().path}`} class={desktop ? 'min-h-7 px-2 flex-row items-center gap-2 hover:bg-accent' : 'min-h-9 android:min-h-8 px-2.5 flex-row items-center gap-2 active:bg-accent'} disabled={!canOpen(file()) || !props.operation()?.current()} accessibilityLabel={t('chat.changedFiles.actions.openFileTitle', { path: file().path })} onPress={() => open(file())}>
            <NativeFileTypeIcon path={file().path} size={14} />
            <Text class={desktop ? 'flex-1 min-w-0 text-xs text-foreground' : 'flex-1 min-w-0 text-sm android:text-xs text-foreground'} style={{ numberOfLines: 1, textOverflow: 'ellipsis-middle' }}><Text class="text-muted-foreground">{file().path.slice(0, separator())}</Text><Text class="font-medium">{file().path.slice(separator())}</Text></Text>
            <ChangeCounts additions={file().additions} deletions={file().deletions} />
          </Button>;
        }}</NativeVirtualRows>
      </View></If>
      <If when={hidden() > 0}><Button testID="turn-changes-expand" class={desktop ? 'h-7 px-2 flex-row items-center gap-1.5 rounded-md hover:bg-accent' : 'min-h-9 android:min-h-7 px-2 flex-row items-center gap-1.5'} onPress={() => setExpanded(!expanded())}><Text class="text-xs font-medium text-muted-foreground" style={actionLabel}>{expanded() ? t('chat.changedFiles.actions.showLess') : t(hidden() === 1 ? 'chat.changedFiles.actions.showMoreSingle' : 'chat.changedFiles.actions.showMorePlural', { count: hidden() })}</Text><Icon name={expanded() ? 'arrow-up-s' : 'arrow-down-s'} size={14} /></Button></If>
    </View>
  </If>;
}
