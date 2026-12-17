import { cleanup, computed, effect, platform, signal, Text, untracked, View, type Signal } from 'nsh';
import { token } from './appearance-colors';
import { Button } from 'nsh/base';
import { createActive } from './kit';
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
import { MOBILE_TURN_CHANGES_AUTO_DIFF_LIMIT, MOBILE_TURN_CHANGES_DISPLAY_LIMIT, needsTurnChangesRead, readTurnChanges, turnChangeRows, turnChangesCacheKey, turnChangesMessageID, turnChangesSignature, turnChangesTotalCount, type TurnChangeFile } from './transcript-changes-model';

const previewLimit = 3;
const surfaceLayer = (percent: number) => `color-mix(in srgb, ${token('foreground')} ${percent}%, ${token('background')})`;
const hairline = (percent: number) => `color-mix(in srgb, ${token('foreground')} ${percent}%, transparent)`;
const ChangeCounts = (props: { additions?: number; deletions?: number }) => {
  const style = platform.os === 'android' ? { fontSize: 11, fontVariant: ['tabular-nums' as const] } : undefined;
  return <If when={props.additions !== undefined && props.deletions !== undefined}><View class="flex-row gap-1.5 shrink-0"><Text class="text-xs font-medium" style={{ ...style, color: token('success') }}>+{props.additions}</Text><Text class="text-xs font-medium" style={{ ...style, color: token('destructive') }}>-{props.deletions}</Text></View></If>;
};
export function NativeTurnChangesCard(props: { turn: TurnRecord; target: ChatTarget; directories: readonly string[]; operation: () => PageOperation | null; onOpen: (source: Extract<ChangesSource, { kind: 'turn' }>) => void; onRevert?: (messageID: string) => Promise<void>; revertDisabled: boolean; /** Held by the chat so a card rebuilt by the List keeps its disclosure. */ disclosure?: Signal<boolean> }) {
  const android = platform.os === 'android', desktop = platform?.desktop === true, actionLabel = android ? { fontSize: 11, numberOfLines: 1 } : undefined, fallbackExpanded = signal(false), disclosure = computed(() => props.disclosure ?? fallbackExpanded), expanded = () => disclosure()(), setExpanded = (v: boolean) => disclosure().set(v);
  const revertingKey = signal<string | null>(null), readNeeded = computed(() => needsTurnChangesRead(props.turn)), signature = computed(() => turnChangesSignature(props.turn)), cacheKey = computed(() => turnChangesCacheKey(props.turn)), reverting = () => revertingKey() === cacheKey();
  // Seed synchronously: a remounted row, older-page insertion or session re-entry presents the
  // settled card in its final form instead of reading the Host again.
  const loadedState = signal<{ key: string; files: readonly TurnChangeFile[] } | undefined>(untracked(() => { const k = cacheKey(), c = readNeeded() ? cachedTurnChanges(props.target, k) : undefined; return c ? { key: k, files: c } : undefined; }));
  const loadedFiles = () => { const s = loadedState(); return s?.key === cacheKey() ? s.files : undefined; }, alive = createActive(() => true, false);
  let readAttempt = 0; cleanup(() => { readAttempt++; });
  async function load(operation: PageOperation, key: string) {
    const attempt = ++readAttempt, turn = props.turn;
    try { const files = await loadTurnChanges(props.target, key, () => readTurnChanges(operation.request, props.target, turn)); if (alive() && attempt === readAttempt && operation.current()) loadedState.set({ key, files }); }
    catch { /* Keep the projected file list when the historical diff is unavailable. */ }
  }
  effect(() => {
    const op = props.operation(), needed = readNeeded(), key = cacheKey(), scrolling = androidMotionInFlight();
    const total = turnChangesTotalCount(props.turn);
    untracked(() => {
      readAttempt++;
      if (!needed) return;
      const cached = cachedTurnChanges(props.target, key);
      if (cached) { if (loadedFiles() !== cached) loadedState.set({ key, files: cached }); return; }
      if (!desktop && total > MOBILE_TURN_CHANGES_AUTO_DIFF_LIMIT) return;
      if (!scrolling && op?.current() && !loadedFiles()) void load(op, key);
    });
  });
  const mobileCap = desktop ? undefined : MOBILE_TURN_CHANGES_DISPLAY_LIMIT;
  const visibleFiles = computed(() => turnChangeRows(props.turn, props.target.directory, props.directories, readNeeded() ? loadedFiles() : undefined, { limit: expanded() ? mobileCap : previewLimit }));
  const count = () => turnChangesTotalCount(props.turn, loadedFiles()?.length);
  const availableCount = () => {
    const loaded = loadedFiles();
    if (loaded) return loaded.length;
    return props.turn.turnDiffFiles?.length ?? props.turn.changedFiles?.length ?? 0;
  };
  const hidden = () => Math.max(0, count() - Math.min(previewLimit, visibleFiles().length));
  const canToggleExpand = () => expanded() || availableCount() > previewLimit;
  const cappedHidden = () => expanded() && mobileCap !== undefined ? Math.max(0, count() - visibleFiles().length) : 0;
  const totals = computed(() => {
    const loaded = loadedFiles();
    if (loaded) {
      if (!loaded.some(f => f.additions !== undefined || f.deletions !== undefined)) return undefined;
      let additions = 0, deletions = 0;
      for (let i = 0; i < loaded.length; i++) { additions += loaded[i]!.additions ?? 0; deletions += loaded[i]!.deletions ?? 0; }
      return { additions, deletions };
    }
    if (readNeeded()) return undefined;
    const legacy = props.turn.changedFiles;
    if (legacy?.length) {
      let additions = 0, deletions = 0;
      for (let i = 0; i < legacy.length; i++) { additions += legacy[i]!.additions ?? 0; deletions += legacy[i]!.deletions ?? 0; }
      return { additions, deletions };
    }
    const workspace = props.turn.turnWorkspaceChanges;
    if (workspace?.length) {
      let additions = 0, deletions = 0;
      for (let i = 0; i < workspace.length; i++) { additions += workspace[i]!.additions ?? 0; deletions += workspace[i]!.deletions ?? 0; }
      return { additions, deletions };
    }
    return props.turn.diffStats?.hasDiffs ? { additions: props.turn.diffStats.additions, deletions: props.turn.diffStats.deletions } : undefined;
  });
  const messageID = () => turnChangesMessageID(props.turn), canOpen = (file?: TurnChangeFile) => !readNeeded() || !!loadedFiles() || (file ? !!file.repoDirectory : Boolean(props.turn.turnWorkspaceChanges?.length));
  const open = (file?: TurnChangeFile) => {
    if (!props.operation()?.current() || !canOpen(file)) return;
    const rows = turnChangeRows(props.turn, props.target.directory, props.directories, readNeeded() ? loadedFiles() : undefined, mobileCap !== undefined ? { limit: mobileCap } : undefined);
    props.onOpen({ kind: 'turn', directory: props.target.directory, sessionID: props.target.id, messageID: messageID(), files: !readNeeded() || !!loadedFiles() ? rows : rows.filter(e => !!e.repoDirectory), path: file?.path, revision: signature() });
  };
  async function revert() { if (!props.onRevert || props.revertDisabled || reverting() || !props.operation()?.current()) return; const key = cacheKey(); revertingKey.set(key); try { await props.onRevert(messageID()); } finally { if (alive() && revertingKey() === key) revertingKey.set(null); } }
  return <If when={count() > 0}><View testID={`turn-changes-${props.turn.turnId}`} class={desktop ? 'rounded-xl p-1' : 'rounded-2xl p-1.5 android:p-1'} style={{ backgroundColor: surfaceLayer(5.5), borderWidth: 0.5, borderColor: hairline(8) }}>
    <View class={desktop ? 'flex-row items-center gap-2 px-2 py-1' : 'flex-row items-center gap-2 px-2 py-1.5 android:flex-wrap'}>
      <View class="flex-row items-center flex-1 min-w-0 gap-2" style={android ? { flexBasis: 112 } : undefined}>
        <View class="h-7 w-7 android:h-6 android:w-6 shrink-0 rounded-lg items-center justify-center" style={{ backgroundColor: surfaceLayer(9.5) }}><Icon name="file-edit" size={android ? 14 : 15} opacity={0.85} /></View>
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-xs font-semibold" style={{ color: token('foreground'), numberOfLines: android ? 2 : 1 }}>{t(count() === 1 ? 'chat.changedFiles.editedFilesSingle' : 'chat.changedFiles.editedFilesPlural', { count: count() })}</Text>
          <If when={!!totals()}><ChangeCounts additions={totals()?.additions} deletions={totals()?.deletions} /></If>
          {/* WebView parity: hold the totals line while the diff is unread so the title never shifts. */}
          <If when={!totals()}><Text testID="turn-changes-totals-pending" accessible={false} class="text-xs font-medium opacity-50" style={{ color: token('muted-foreground') }}>···</Text></If>
        </View>
      </View>
      <View class="flex-row items-center gap-2 android:gap-1.5 shrink-0" style={android ? { marginLeft: 'auto', maxWidth: '100%' } : undefined}>
        <If when={!!props.onRevert}><Button testID="turn-changes-undo" class={desktop ? 'h-7 px-2 flex-row gap-1 items-center rounded-md disabled:opacity-40' : 'min-h-9 android:min-h-7 px-1.5 flex-row gap-1 items-center rounded-lg disabled:opacity-40'} hoverStyle={desktop ? { backgroundColor: surfaceLayer(10) } : undefined} activeStyle={{ backgroundColor: surfaceLayer(14) }} disabled={props.revertDisabled || reverting() || !props.operation()?.current()} onPress={() => { void revert(); }}><Text class="text-xs" style={{ ...actionLabel, color: token('muted-foreground') }}>{t('chat.changedFiles.actions.revert')}</Text><Icon name="arrow-go-back" size={13} color={String(token('muted-foreground'))} /></Button></If>
        <Button testID="turn-changes-open" class={desktop ? 'h-7 min-w-0 px-2.5 items-center justify-center rounded-md disabled:opacity-40' : 'min-h-9 android:min-h-7 min-w-0 px-2.5 items-center justify-center rounded-lg disabled:opacity-40'} style={{ backgroundColor: surfaceLayer(11), borderWidth: 0.5, borderColor: hairline(10) }} hoverStyle={desktop ? { backgroundColor: surfaceLayer(16) } : undefined} activeStyle={{ backgroundColor: surfaceLayer(20) }} disabled={!canOpen() || !props.operation()?.current()} onPress={() => open()}><Text class="text-xs font-semibold" style={{ ...actionLabel, color: token('foreground') }}>{t('chat.changedFiles.actions.viewChanges')}</Text></Button>
      </View>
    </View>
    <If when={visibleFiles().length > 0}><View class={desktop ? 'rounded-lg overflow-hidden' : 'rounded-xl overflow-hidden'} style={{ backgroundColor: surfaceLayer(2) }}>
      <NativeVirtualRows each={visibleFiles()} rowKey={f => f.path} estimatedHeight={desktop ? 28 : android ? 32 : 36}>{file => { const sep = () => file().path.lastIndexOf('/') + 1; return <Button testID={`turn-change-file-${file().path}`} class={desktop ? 'min-h-7 px-2 flex-row items-center gap-2' : 'min-h-9 android:min-h-8 px-2.5 flex-row items-center gap-2'} hoverStyle={desktop ? { backgroundColor: surfaceLayer(6) } : undefined} activeStyle={{ backgroundColor: surfaceLayer(10) }} disabled={!canOpen(file()) || !props.operation()?.current()} accessibilityLabel={t('chat.changedFiles.actions.openFileTitle', { path: file().path })} onPress={() => open(file())}><NativeFileTypeIcon path={file().path} size={14} /><Text class={desktop ? 'flex-1 min-w-0 text-xs' : 'flex-1 min-w-0 text-sm android:text-xs'} style={{ color: token('foreground'), numberOfLines: 1, textOverflow: 'ellipsis-middle' }}><Text style={{ color: token('muted-foreground') }}>{file().path.slice(0, sep())}</Text><Text class="font-medium">{file().path.slice(sep())}</Text></Text><ChangeCounts additions={file().additions} deletions={file().deletions} /></Button>; }}</NativeVirtualRows>
    </View></If>
    <If when={cappedHidden() > 0}><Text testID="turn-changes-mobile-capped" class="px-2 pt-1 text-xs" style={{ ...actionLabel, color: token('muted-foreground') }}>{t(cappedHidden() === 1 ? 'chat.changedFiles.actions.showMoreSingle' : 'chat.changedFiles.actions.showMorePlural', { count: cappedHidden() })}</Text></If>
    <If when={canToggleExpand() && (expanded() || hidden() > 0)}><Button testID="turn-changes-expand" class={desktop ? 'h-7 px-2 flex-row items-center gap-1.5 rounded-md' : 'min-h-9 android:min-h-7 px-2 flex-row items-center gap-1.5'} hoverStyle={desktop ? { backgroundColor: surfaceLayer(10) } : undefined} activeStyle={{ backgroundColor: surfaceLayer(14) }} onPress={() => setExpanded(!expanded())}><Text class="text-xs font-medium" style={{ ...actionLabel, color: token('muted-foreground') }}>{expanded() ? t('chat.changedFiles.actions.showLess') : t(hidden() === 1 ? 'chat.changedFiles.actions.showMoreSingle' : 'chat.changedFiles.actions.showMorePlural', { count: hidden() })}</Text><Icon name={expanded() ? 'arrow-up-s' : 'arrow-down-s'} size={14} color={String(token('muted-foreground'))} /></Button></If>
  </View></If>;
}
