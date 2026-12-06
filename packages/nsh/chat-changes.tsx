import { cleanup, computed, effect, Image, Keyboard, keyboardFrame, lifecycle, List, safeArea, Scroll, signal, Storage, Text, untracked, View, windowSize, type JSX } from 'nsh';
import { Button, DiffView, type DiffViewRef, type DiffHunk } from 'nsh/base';
import { chatPressFeedback } from './chat-haptics';
import { NativeSheet as Sheet } from './native-sheet';
import { NativeToast } from './error-notice';
import { extractGitChangedFiles, summarizeGitChangedFiles } from '../ui/src/components/chat/changedFiles';
import { buildWorkspaceRepoLabels, prefixWorkspaceFilePath } from '../ui/src/components/chat/lib/turns/workspaceTurnChanges';
import { t } from './i18n';
import { Icon } from './Icon';
import { NativeFileTypeIcon } from './file-type-icon';
import { NativeFilePreviewUnavailable } from './file-preview-unavailable';
import { epoch } from './state';
import { nativeChatTextStyle } from './appearance';
import { nativeChangeLocation, nativeSourceHunks, type ChangesSource, type HistoricalChange } from './chat-changes-model';
import { createChangesOwner, createWorkspaceChangesOwners, workspaceChangesDirectories } from './chat-changes-owner';
import { NativeWorkspaceChanges } from './chat-changes-workspace';
import type { ChangesGenerationContext } from './chat-changes-generation';
import { isImageFile } from '../ui/src/lib/toolHelpers';
import { nativeDiffIsNew, nativeDiffLayout, type NativeDiffLayoutPreference } from './chat-changes-layout';

type Owner = ReturnType<typeof createChangesOwner>;
type WorkspaceOwners = ReturnType<typeof createWorkspaceChangesOwners>;
type ChangesSheetProps = { source: ChangesSource; open: boolean; active: boolean; onClose: () => void; onOpenPreview?: (path: string, line?: number, directory?: string) => void; owner?: Owner; workspace?: WorkspaceOwners; generationContext?: ChangesGenerationContext; diffLayoutPreference?: NativeDiffLayoutPreference | null };
const action = 'min-h-11 px-3 flex-row items-center justify-center gap-2 rounded-xl bg-secondary active:bg-accent disabled:opacity-40';
/** Web single-file diff actions are icon-only ghost buttons, not labeled chips. */
const diffAction = 'size-11 shrink-0 items-center justify-center rounded-lg active:bg-accent disabled:opacity-40';
let wrapPreferenceSave = Promise.resolve();
/** Session override of the canonical preference, matching Web diffFileLayout. Not persisted, and not part of the diff identity. */
let diffLayoutOverride: 'unified' | 'split' | null = null;

type ComposerChangesProps = {
  directory: string; workspaceDirectories?: readonly string[]; active: boolean;
  expanded?: boolean;
  onExpandedChange?: (open: boolean) => void;
  /** Legacy navigation callback is intentionally not used for diff opening. */
  onOpenFile?: (path: string, staged: boolean) => void;
  onOpenPreview?: ChangesSheetProps['onOpenPreview'];
  generationContext?: ChangesGenerationContext;
  diffLayoutPreference?: NativeDiffLayoutPreference | null;
};

/** Same authoritative workspace status and pure summary rules as PendingChangesBar. */
export function NativeComposerChanges(props: ComposerChangesProps) {
  const scope = computed(() => ({ directory: props.directory, workspaceDirectories: workspaceChangesDirectories(props.directory, props.workspaceDirectories) }));
  return <Each of={[scope()]} key={source => JSON.stringify([epoch(), source.directory, source.workspaceDirectories])}>{source => <NativeComposerChangesScope options={props} scope={source()} />}</Each>;
}

function NativeComposerChangesScope(context: { options: ComposerChangesProps; scope: { directory: string; workspaceDirectories: readonly string[] } }) {
  const props = context.options;
  const localExpanded = signal(false), openedDirectory = signal<string | null>(null);
  const expanded = () => props.expanded ?? localExpanded();
  function setExpanded(open: boolean) {
    if (props.expanded === undefined) localExpanded.set(open);
    props.onExpandedChange?.(open);
  }
  const pendingFile = signal<{ directory: string; path: string; staged: boolean } | null>(null);
  let alive = true;
  const current = () => alive && props.active && lifecycle() === 'active';
  const workspace = createWorkspaceChangesOwners({ kind: 'workspace', ...context.scope }, current);
  const { directories, owners } = workspace;
  const multi = directories.length > 1;
  const labels = multi ? buildWorkspaceRepoLabels(directories) : null;
  const refresh = () => { for (const owner of owners.values()) void owner.reader.refresh(); };
  const admitted = () => current() && directories.some(directory => owners.get(directory)!.reader.current());
  effect(() => {
    const visible = admitted();
    untracked(() => {
      if (!visible) { setExpanded(false); openedDirectory.set(null); }
    });
  });
  cleanup(() => { alive = false; });
  const summaries = [...owners.values()].map(owner => computed(() => {
    const snapshot = owner.snapshot();
    return snapshot && !snapshot.isClean ? summarizeGitChangedFiles(snapshot.files, snapshot.diffStats) : null;
  }));
  const summary = computed(() => {
    const result = { count: 0, insertions: 0, deletions: 0 };
    for (const read of summaries) {
      const value = read();
      if (!value) continue;
      result.count += value.count;
      result.insertions += value.insertions;
      result.deletions += value.deletions;
    }
    return result;
  });
  const fileCount = () => t(summary().count === 1 ? 'chat.pendingChanges.fileCountSingle' : 'chat.pendingChanges.fileCountPlural', { count: summary().count });
  effect(() => { if (summary().count === 0) untracked(() => setExpanded(false)); });
  const failed = computed(() => [...owners].filter(([, owner]) => !!owner.state().error));
  const noSnapshot = computed(() => [...owners.values()].every(owner => !owner.snapshot()));
  const files = computed(() => {
    if (!expanded()) return [];
    return [...owners].flatMap(([directory, owner]) => {
      const snapshot = owner.snapshot();
      if (!snapshot || snapshot.isClean) return [];
      return extractGitChangedFiles(snapshot.files, snapshot.diffStats, directory).map(file => ({
        ...file, directory,
        key: multi ? JSON.stringify([directory, file.relativePath]) : file.relativePath,
        displayPath: labels ? prefixWorkspaceFilePath(file.relativePath, directory, labels) : file.relativePath,
      }));
    });
  });
  const fileKeys = computed(() => files().map(file => file.key));
  const filesByKey = computed(() => new Map(files().map(file => [file.key, file])));
  function openFile(directory: string, path: string, staged: boolean) {
    if (!expanded() || pendingFile() || !current() || !owners.get(directory)?.reader.current()) return;
    pendingFile.set({ directory, path, staged });
  }
  function summaryDismissed() {
    const file = pendingFile();
    if (!file) return;
    const openDiff = expanded() && current();
    setExpanded(false);
    pendingFile.set(null);
    const owner = owners.get(file.directory);
    if (!openDiff || !owner?.reader.current()) return;
    openedDirectory.set(file.directory);
    void owner.reader.select(file.path, file.staged);
  }
  return <View>
    <View class="gap-1">
    <Sheet testID="composer-changed-files" open={expanded() && !pendingFile()} detents={[.5, 1]} closeOnSwipe
      onOpenChange={event => { if (!event.open && !pendingFile()) setExpanded(false); }} onClose={summaryDismissed} popupClass="bg-background">
      <View class="flex-1" style={{ paddingLeft: safeArea().left, paddingRight: safeArea().right }}>
        <View testID="composer-changes-summary" class="min-h-12 shrink-0 flex-row items-center gap-2 px-4">
          <Text class="min-w-0 shrink text-sm font-semibold text-foreground" style={{ numberOfLines: 1 }}>{fileCount()}</Text>
          <ComposerChangeStats insertions={summary().insertions} deletions={summary().deletions} />
          <View class="flex-1" />
          <Button testID="composer-changes-close" class={diffAction} accessibilityLabel={t('mobile.surface.closeAria')} onPress={() => setExpanded(false)}><Icon name="close" size={20} /></Button>
        </View>
        <Each of={failed()} key={([directory]) => directory}>{item => {
          const [directory, owner] = item();
          const label = labels ? labels.get(directory) ?? directory : '';
          return <View class="gap-1 px-4 pb-2"><Text role="alert" class="text-xs text-muted-foreground">{label ? `${label} · ` : ''}{t('gitView.toast.refreshRepositoryFailed')}</Text><Button testID={multi ? `composer-changes-retry-${directory}` : 'composer-changes-expanded-retry'} class={action} disabled={owner.state().loading} onPress={() => { void owner.reader.refresh(); }}><Text class="text-foreground">{t('diffView.actions.retry')}</Text></Button></View>;
        }}</Each>
        <List testID="composer-changes-list" class="flex-1 px-2" contentInset={{ bottom: safeArea().bottom }} each={fileKeys()} keyExtractor={key => key}>{key => {
          const file = () => filesByKey().get(key());
          return <If when={!!file()}><Button testID={`composer-change-${file()?.displayPath}`} class="min-h-11 px-2 flex-row items-center gap-2 active:bg-accent rounded-xl" onPress={() => {
            const item = file();
            if (item) openFile(item.directory, item.relativePath, item.hasStagedChanges && !item.hasWorkingChanges);
          }}>
            <NativeFileTypeIcon path={file()?.relativePath ?? ''} size={14} />
            <Text class="min-w-0 flex-1 text-sm text-foreground" style={{ numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{file()?.displayPath}</Text>
            <ComposerChangeStats insertions={file()?.insertions ?? 0} deletions={file()?.deletions ?? 0} />
          </Button></If>;
        }}</List>
      </View>
    </Sheet>
    <If when={summary().count > 0}>
      <Button testID="composer-changes" class="min-h-7 min-w-0 self-start max-w-full flex-row items-center justify-start gap-1" hitSlop={4} accessibilityLabel={t('chat.pendingChanges.changedInWorkspace')} onPress={() => {
        if (expanded() || pendingFile() || openedDirectory() || !admitted()) return;
        Keyboard.dismiss();
        setExpanded(true);
        refresh();
      }}><Icon name="file-edit" size={12} /><Text class="shrink-0 text-xs text-foreground">{fileCount()}</Text><ComposerChangeStats insertions={summary().insertions} deletions={summary().deletions} /><Icon name="arrow-right-s" size={12} /></Button>
    </If>
    <If when={failed().length > 0 && (multi ? summary().count === 0 : noSnapshot()) && !expanded()}><Button testID="composer-changes-retry" class="min-h-6 px-3 flex-row items-center gap-1" disabled={failed().every(([, owner]) => owner.state().loading)} onPress={() => {
      for (const [, owner] of failed()) if (!owner.state().loading) void owner.reader.refresh();
    }}><Text class="text-xs text-muted-foreground">{t('mobile.menu.changes')} · {t('chat.questionDelegate.retry')}</Text></Button></If>
    </View>
    <If when={openedDirectory() !== null}><NativeChangesSheet source={{ kind: 'workspace', directory: openedDirectory()!, workspaceDirectories: directories }} workspace={workspace} open active={props.active} onClose={() => openedDirectory.set(null)} onOpenPreview={props.onOpenPreview} generationContext={props.generationContext} diffLayoutPreference={props.diffLayoutPreference} /></If>
  </View>;
}

function ComposerChangeStats(props: { insertions: number; deletions: number }) {
  return <>
    <If when={props.insertions > 0}><Text class="shrink-0 text-xs font-mono text-success" style={{ numberOfLines: 1 }}>+{props.insertions}</Text></If>
    <If when={props.deletions > 0}><Text class="shrink-0 text-xs font-mono text-destructive" style={{ numberOfLines: 1 }}>−{props.deletions}</Text></If>
  </>;
}

/** Workspace, staged, historical turn and Host identities own separate lifetimes. */
export function NativeChangesSheet(props: ChangesSheetProps) {
  const identity = (source: ChangesSource) => JSON.stringify([epoch(), source.kind, source.directory, source.path, source.targetLine, source.kind === 'workspace' ? [source.staged, source.workspaceDirectories] : [source.sessionID, source.messageID, source.revision]]);
  return <Each of={[props.source]} key={identity}>{source => <NativeChangesSheetPage source={source()} open={props.open} active={props.active} onClose={props.onClose} onOpenPreview={props.onOpenPreview} owner={props.owner} workspace={props.workspace} generationContext={props.generationContext} diffLayoutPreference={props.diffLayoutPreference} />}</Each>;
}

function NativeChangesSheetPage(props: ChangesSheetProps) {
  const generation = epoch(); let alive = true, wasOpen = false;
  const closing = signal(false);
  let pendingPreview: { path: string; line?: number; directory?: string } | undefined;
  const current = () => alive && epoch() === generation && props.open && props.active && lifecycle() === 'active';
  const workspace = props.workspace ?? (!props.owner && props.source.kind === 'workspace' ? createWorkspaceChangesOwners(props.source, current) : undefined);
  const owners = workspace?.owners ?? new Map([[props.source.directory, props.owner ?? createChangesOwner(props.source, current)]]);
  const initialDirectory = owners.has(props.source.directory) ? props.source.directory : workspace!.initialDirectory;
  const selected = signal(initialDirectory), visited = signal([initialDirectory]);
  const owner = () => owners.get(selected())!;
  const directories = workspace?.directories ?? [initialDirectory];
  const multi = directories.length > 1;
  const labels = multi ? buildWorkspaceRepoLabels(directories) : null;
  const generationContext = (directory: string) => {
    const context = props.generationContext;
    if (!context || !props.workspace || directory === props.workspace.requestedDirectory) return context;
    return { ...context, sessionID: undefined };
  };
  function selectDirectory(directory: string) {
    if (!current() || closing() || selected() === directory) return;
    if (!visited().includes(directory)) visited.set([...visited(), directory]);
    selected.set(directory);
  }
  function close(preview?: { path: string; line?: number; directory?: string }) {
    if (closing()) return;
    pendingPreview = preview;
    if (!props.workspace) owner().reader.cancel();
    closing.set(true);
  }
  function dismissed() {
    const preview = pendingPreview, callback = props.onOpenPreview;
    const valid = alive && epoch() === generation && props.active && lifecycle() === 'active';
    if (props.workspace) owner().reader.back();
    pendingPreview = undefined; wasOpen = false;
    // Parent navigation may unmount this page. It must run only after the system's completion.
    props.onClose();
    if (valid && preview) callback?.(preview.path, preview.line, preview.directory);
  }
  effect(() => {
    const visible = props.open && props.active && lifecycle() === 'active';
    if (!visible) { untracked(() => { if (wasOpen) close(); else if (props.open) props.onClose(); }); return; }
    wasOpen = true;
    untracked(() => {
      closing.set(false);
      Keyboard.dismiss();
    });
  });
  cleanup(() => { alive = false; pendingPreview = undefined; if (!props.workspace) for (const bound of owners.values()) bound.reader.cancel(); });
  return <Sheet detents={[1]} open={props.open && props.active && !closing()} closeOnSwipe onOpenChange={event => { if (!event.open) close(); }} onClose={dismissed} popupClass="bg-background rounded-t-3xl" backdropClass="bg-background/50">
    <If when={props.open && props.active}><View testID="native-changes-sheet" class="flex-1" style={{ paddingLeft: safeArea().left, paddingRight: safeArea().right, pointerEvents: closing() ? 'none' : 'auto' }}>
      <Each of={[owner().reader]} key={reader => reader}>{() => <If when={!owner().state().path}><NativeChangesHeader owner={owner()} onClose={() => close()} /></If>}</Each>
      <If when={multi && !owner().state().path}>
        <View style={{ height: 52 }}>
          <Scroll horizontal contentClass="px-3 py-1 flex-row gap-2 items-center"><Each of={directories}>{directory => {
            const bound = owners.get(directory())!;
            const isSelected = () => selected() === directory();
            const changeCount = () => bound.snapshot()?.isClean === false ? bound.snapshot()?.files.length ?? 0 : 0;
            return <Button testID={`changes-repo-${directory()}`} accessibilityLabel={directory()} class={`min-h-11 rounded-lg px-3 flex-row items-center gap-2 ${isSelected() ? 'bg-secondary' : 'active:bg-accent'}`} onPress={() => selectDirectory(directory())}>
              <Text class={isSelected() ? 'text-sm font-semibold text-foreground' : 'text-sm text-muted-foreground'} style={{ numberOfLines: 1 }}>{labels?.get(directory()) ?? directory()}</Text>
              <If when={changeCount() > 0}><Text class="text-xs text-muted-foreground">{changeCount()}</Text></If>
              <If when={!!bound.state().error}><Icon name="error-warning" size={14} /></If>
            </Button>;
          }}</Each></Scroll>
        </View>
      </If>
      <Each of={visited()}>{dir => {
        const directory = dir(), bound = owners.get(directory)!;
        return <View class="flex-1" style={{ display: selected() === directory ? 'flex' : 'none' }}><Each of={[bound.reader]} key={reader => reader}>{() => <NativeChangesContent owner={bound} active={!closing()} bottomInset={keyboardFrame().height > 0 ? 0 : safeArea().bottom} generationContext={generationContext(directory)} diffLayoutPreference={props.diffLayoutPreference} repoLabel={labels?.get(directory)} onClose={() => close()} onOpenPreview={props.onOpenPreview ? (path, line) => {
          const source = bound.reader.source;
          const file = source.kind === 'turn' ? source.files.find(item => item.path === path) : undefined;
          close({ path: file?.repoDirectory ? file.repoRelativePath ?? path : path, line, directory: source.kind === 'workspace' ? directory : file?.repoDirectory });
        } : undefined} />}</Each></View>;
      }}</Each>
    </View></If>
  </Sheet>;
}

function NativeChangesHeader(props: { owner: Owner; repoLabel?: string; onClose: () => void; actions?: JSX.Element }) {
  const { reader, state } = props.owner;
  const isWorkspaceList = () => !state().path && reader.source.kind === 'workspace';
  const title = () => state().path.split('/').pop() || t('mobile.nav.changes');
  const scope = () => reader.source.kind === 'turn' ? t('diffView.scope.lastTurn') : state().path && state().staged ? t('diffView.scope.staged') : t('chat.pendingChanges.changedInWorkspace');
  const subtitle = () => {
    if (isWorkspaceList()) return props.repoLabel || '';
    const path = state().path;
    const directory = path.slice(0, Math.max(0, path.lastIndexOf('/')));
    const context = props.repoLabel && directory ? `${props.repoLabel}/${directory}` : props.repoLabel || directory;
    return context ? `${context} · ${scope()}` : scope();
  };
  return <View testID="changes-header" class={`min-h-12 shrink-0 flex-row items-center ${state().path ? 'px-2' : 'pl-4 pr-2'}`}>
    <If when={!!state().path}><Button testID="changes-back" class={diffAction} accessibilityLabel={t('header.actions.backAria')} onPress={reader.back}><Icon name="arrow-left" size={20} /></Button></If>
    <View class={`flex-1 min-w-0 ${state().path ? 'px-1' : 'pr-2'}`}>
      <Text class={`${isWorkspaceList() ? 'text-base' : 'text-sm'} font-semibold text-foreground`} style={{ numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{title()}</Text>
      <If when={!!subtitle()}><Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{subtitle()}</Text></If>
    </View>
    {props.actions}
    <Button testID="changes-close" class={diffAction} accessibilityLabel={t('mobile.surface.closeAria')} onPress={props.onClose}><Icon name="close" size={18} opacity={0.7} /></Button>
  </View>;
}

function NativeChangesContent(props: { owner: Owner; active: boolean; bottomInset: number; onOpenPreview?: (path: string, line?: number) => void; generationContext?: ChangesGenerationContext; diffLayoutPreference?: NativeDiffLayoutPreference | null; repoLabel?: string; onClose: () => void }) {
  const { reader, state } = props.owner;
  const history = computed(() => reader.source.kind === 'turn' ? [...reader.source.files].sort((a, b) => a.path.localeCompare(b.path)) : []);
  return <View class="flex-1">
    <If when={reader.source.kind === 'workspace'}><View class="flex-1" style={{ display: state().path ? 'none' : 'flex' }}><NativeWorkspaceChanges owner={props.owner} active={props.active} bottomInset={props.bottomInset} generationContext={props.generationContext} /></View></If>
    <If when={!state().path}>
      <If when={reader.source.kind === 'turn'}>
        <List class="flex-1 px-2" contentInset={{ bottom: props.bottomInset }} each={history()} keyExtractor={file => file.path}>{file => {
          const path = () => file().path;
          const directory = () => path().slice(0, Math.max(0, path().lastIndexOf('/')));
          return <Button testID={`changes-history-file-${path()}`} class="min-h-11 px-2.5 flex-row items-center gap-2 rounded-xl active:bg-accent" onPress={() => { void reader.select(path()); }}>
            <NativeFileTypeIcon path={path()} />
            <View class="flex-1 min-w-0">
              <Text class="text-sm text-foreground" style={{ numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{path().split('/').pop()}</Text>
              <If when={!!directory()}><Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{directory()}</Text></If>
            </View>
            <If when={(file().additions ?? 0) > 0}><Text class="shrink-0 text-xs font-mono text-success">+{file().additions}</Text></If>
            <If when={(file().deletions ?? 0) > 0}><Text class="shrink-0 text-xs font-mono text-destructive">−{file().deletions}</Text></If>
          </Button>;
        }}</List>
        <If when={history().length === 0}><Text class="p-4 text-muted-foreground">{t('diffView.state.noLastTurnChanges')}</Text></If>
      </If>
    </If>
    <If when={!!state().path}><NativeChangeDiff owner={props.owner} bottomInset={props.bottomInset} onOpenPreview={props.onOpenPreview} diffLayoutPreference={props.diffLayoutPreference} repoLabel={props.repoLabel} onClose={props.onClose} /></If>
  </View>;
}

function NativeChangeDiff(props: { owner: Owner; bottomInset: number; onOpenPreview?: (path: string, line?: number) => void; diffLayoutPreference?: NativeDiffLayoutPreference | null; repoLabel?: string; onClose: () => void }) {
  const { reader, state } = props.owner;
  const viewError = signal(''), ready = signal(false), hunks = signal<DiffHunk[]>([]);
  const wrap = signal(reader.source.kind === 'workspace'), wrapError = signal('');
  let wrapAlive = true, wrapEdits = 0;
  cleanup(() => { wrapAlive = false; });
  if (reader.source.kind === 'turn') {
    void wrapPreferenceSave.then(() => Storage.getItem('changes-diff-wrap-v1')).then(value => { if (wrapAlive && wrapEdits === 0) wrap.set(value === 'true'); }).catch(cause => { if (wrapAlive) wrapError.set(String(cause)); });
  }
  function toggleWrap() {
    if (!reader.current()) return;
    const next = !wrap(); wrapEdits++; wrap.set(next); wrapError.set('');
    wrapPreferenceSave = wrapPreferenceSave.catch(() => {}).then(() => Storage.setItem('changes-diff-wrap-v1', String(next)));
    void wrapPreferenceSave.catch(cause => { if (wrapAlive) wrapError.set(String(cause)); });
  }
  const image = () => isImageFile(state().path);
  // Raw failure text stays diagnostic state; a retained diff reports failure through NativeToast.
  const inlineError = () => (state().diffError && state().diff) || viewError() ? t('diffView.state.failedToLoadDiff') : wrapError() ? t('native.feedback.operation') : '';
  const textDiff = () => !!state().diff && !state().diff?.isBinary && !image();
  const isNew = computed(() => nativeDiffIsNew(reader.source, state().snapshot, state().path, state().diff));
  const layoutChoice = signal(diffLayoutOverride);
  const layout = computed(() => layoutChoice() ?? nativeDiffLayout(props.diffLayoutPreference, windowSize().width, isNew()));
  let diffView: DiffViewRef | undefined;
  const first = computed(() => nativeChangeLocation(hunks()));
  effect(() => { state().diff; untracked(() => { viewError.set(''); ready.set(false); hunks.set([]); diffView = undefined; }); });
  function toggleLayout() {
    if (!reader.current() || !textDiff()) return;
    diffLayoutOverride = layout() === 'split' ? 'unified' : 'split';
    layoutChoice.set(diffLayoutOverride);
  }
  const actions = <View testID="changes-diff-actions" class="flex-row shrink-0 items-center">
    <If when={!!props.onOpenPreview}><Button testID="changes-open-preview" class={diffAction} accessibilityLabel={t('diffView.actions.openFilePreview')} onPress={() => { chatPressFeedback(); props.onOpenPreview?.(state().path); }}><Icon name="eye" size={18} /></Button></If>
    <If when={textDiff()}><Button testID="changes-wrap" class={diffAction} selected={wrap()} accessibilityLabel={t(wrap() ? 'diffView.actions.disableLineWrap' : 'diffView.actions.enableLineWrap')} onPress={toggleWrap}><Icon name="text-wrap" size={18} opacity={wrap() ? 1 : 0.6} /></Button></If>
    <If when={textDiff()}><Button testID="changes-layout" class={diffAction} accessibilityLabel={t(layout() === 'split' ? 'settings.yuri.visual.option.diffLayout.inline.label' : 'settings.yuri.visual.option.diffLayout.sideBySide.label')} onPress={toggleLayout}><Icon name={layout() === 'split' ? 'align-justify' : 'layout-column'} size={18} /></Button></If>
  </View>;
  return <View class="flex-1">
    <NativeChangesHeader owner={props.owner} repoLabel={props.repoLabel} onClose={props.onClose} actions={actions} />
    <If when={state().diffTooLarge}><Text testID="changes-diff-too-large" role="alert" class="px-4 text-sm text-muted-foreground">{t('mobile.changes.diffDetail.tooLarge')}</Text></If>
    <If when={!!state().diffError && !state().diff}>
      <NativeFilePreviewUnavailable error testID="changes-diff-unavailable"
        message={t(state().diffUnavailable ? 'mobile.changes.diffDetail.historyUnavailable' : 'diffView.state.failedToLoadDiff')}
        retry={state().diffUnavailable ? undefined : () => { void reader.retryDiff(); }} retryTestID="changes-diff-refresh" retryLabel={t('diffView.actions.retry')} />
    </If>
    <NativeToast testID="changes-diff-error" message={inlineError() ? { kind: 'error', title: inlineError(), action: state().diffLoading ? undefined : { label: t('diffView.actions.retry'), onPress: () => { void reader.retryDiff(); } } } : null} />
    <If when={state().diff?.isBinary}><Text class="p-4 text-muted-foreground">{t('diffView.binary.unavailable')}</Text></If>
    <If when={!!state().diff && !state().diff?.isBinary && image()}>
      <If when={reader.source.kind === 'turn' && [state().diff?.before, state().diff?.after].some(value => typeof value === 'string' && /^data:image\/[a-z0-9.+-]+;base64,/i.test(value))} else={<Text testID="changes-image-unavailable" class="p-4 text-muted-foreground">{t('mobile.changes.diffDetail.imageUnavailable')}</Text>}>
        <Scroll testID="changes-history-images" class="flex-1" contentInset={{ bottom: props.bottomInset }}><Each of={[{ side: 'before', value: state().diff?.before }, { side: 'after', value: state().diff?.after }].filter(item => typeof item.value === 'string' && /^data:image\/[a-z0-9.+-]+;base64,/i.test(item.value))}>{item => <View class="p-4 gap-2"><Text class="text-xs text-muted-foreground">{t(item().side === 'before' ? 'diffView.image.original' : state().diff?.before ? 'diffView.image.modified' : 'diffView.image.new')}</Text><Image src={item().value!} accessibilityLabel={t(item().side === 'before' ? 'diffView.image.originalAlt' : 'diffView.image.modifiedAlt', { path: state().path })} style={{ width: windowSize().width - 32, height: windowSize().height * .45, objectFit: 'contain' }} onError={() => viewError.set(t('diffView.state.failedToLoadDiff'))} /></View>}</Each></Scroll>
      </If>
    </If>
    <If when={!!state().diff && !state().diff?.isBinary && !image()}>
      <Each of={state().diff ? [state().diff!] : []} key={diff => diff}>{diff => <NativeDiffDocument diff={diff()} wrap={wrap()} layout={layout()} current={() => reader.current() && state().diff === diff()} targetLine={reader.source.targetLine} onReady={(ref, value) => { diffView = ref; hunks.set(value); ready.set(true); viewError.set(''); }} onError={() => viewError.set(t('diffView.state.failedToLoadDiff'))} />}</Each>
      <If when={ready() && !first()}><Text class="p-4 text-muted-foreground">{t('diffView.state.cleanWorkingTree')}</Text></If>
    </If>
  </View>;
}

/** DiffView owns diffing, virtual rows, horizontal scrolling and collapsed context. */
function NativeDiffDocument(props: { diff: HistoricalChange; wrap: boolean; layout: 'unified' | 'split'; current: () => boolean; targetLine?: number; onReady: (ref: DiffViewRef, hunks: DiffHunk[]) => void; onError: () => void }) {
  let ref: DiffViewRef | undefined, alive = true, laidOut = false, initialized = false;
  let hunks: DiffHunk[] | undefined;
  cleanup(() => { alive = false; });
  function ready() {
    if (!alive || !props.current() || !ref || !hunks) return;
    props.onReady(ref, hunks);
    if (!laidOut || initialized) return;
    const location = nativeChangeLocation(hunks, props.targetLine);
    if (location) { initialized = true; ref.goToHunk(location.index); }
  }
  async function readHunks() {
    const view = ref;
    if (!view) return;
    try { const value = await view.hunks(); if (alive && props.current() && ref === view) { hunks = nativeSourceHunks(value, props.diff.patch); ready(); } }
    catch { if (alive && props.current()) props.onError(); }
  }
  return <DiffView testID="changes-native-diff" class="flex-1" ref={value => { ref = value; void readHunks(); }}
    patch={props.diff.patch || undefined} oldValue={props.diff.patch ? undefined : props.diff.before ?? ''} newValue={props.diff.patch ? undefined : props.diff.after ?? ''}
    language={props.diff.path} layout={props.layout} inline="word" indicators="classic" contextLines={3} softWrap={props.wrap} lineNumbers background
    fontFamily={nativeChatTextStyle('code').fontFamily} fontSize={nativeChatTextStyle('code').fontSize} lineHeight={20 * (nativeChatTextStyle('code').fontSize ?? 13) / 13}
    classes={{ side: 'bg-background text-foreground', content: 'select-text', gutter: 'bg-background', lineNumber: 'text-muted-foreground', lineAdded: 'bg-success/10', lineDeleted: 'bg-destructive/10', wordAdded: 'bg-success/20', wordDeleted: 'bg-destructive/20', indicatorAdded: 'text-success', indicatorDeleted: 'text-destructive', separator: 'bg-secondary text-muted-foreground' }}
    onStatsChange={() => { void readHunks(); }} onScroll={() => { if (!laidOut) { laidOut = true; ready(); } }} />;
}
