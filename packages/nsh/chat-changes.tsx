import { mobilePressClass } from './mobile-press-motion';
import { cleanup, computed, effect, Image, Keyboard, keyboardFrame, lifecycle, List, platform, safeArea, Scroll, signal, Storage, Text, untracked, View, windowSize, type JSX } from 'nsh';
import { token } from './appearance-colors';
import { Button, DiffView, type DiffViewRef, type DiffHunk } from 'nsh/base';
import { chatPressFeedback } from './chat-haptics';
import { navigationIconActionClass } from './navigation-actions';
import { NativeSheet as Sheet } from './native-sheet';
import { NativeToast } from './error-notice';
import { extractGitChangedFiles, summarizeGitChangedFiles } from '../ui/src/components/chat/changedFiles';
import { buildWorkspaceRepoLabels, prefixWorkspaceFilePath } from '../ui/src/components/chat/lib/turns/workspaceTurnChanges';
import { t } from './i18n';
import { Icon } from './Icon';
import { createActive, createStore } from './kit';
import { NativeFileTypeIcon } from './file-type-icon';
import { NativeFilePreviewUnavailable } from './file-preview-unavailable';
import { epoch } from './state';
import { nativeChatTextStyle } from './appearance';
import { nativeChangeLocation, nativeSourceHunks, type ChangesSource, type HistoricalChange } from './chat-changes-model';
import { createChangesOwner, createWorkspaceChangesOwners, workspaceChangesDirectories } from './chat-changes-owner';
import { expandDiscoveredSubRepositories } from './desktop-git-workspace';
import { NativeWorkspaceChanges } from './chat-changes-workspace';
import type { ChangesGenerationContext } from './chat-changes-generation';
import { isImageFile } from '../ui/src/lib/toolHelpers';
import { nativeDiffIsNew, nativeDiffLayout, type NativeDiffLayoutPreference } from './chat-changes-layout';
import { paneSize } from './wide-layout';

type Owner = ReturnType<typeof createChangesOwner>;
type WorkspaceOwners = ReturnType<typeof createWorkspaceChangesOwners>;
type ChangesSheetProps = { source: ChangesSource; open: boolean; active: boolean; onClose: () => void; onOpenPreview?: (path: string, line?: number, directory?: string) => void; owner?: Owner; workspace?: WorkspaceOwners; generationContext?: ChangesGenerationContext; diffLayoutPreference?: NativeDiffLayoutPreference | null };
type ComposerChangesProps = { remote?: ChangesSource['remote']; directory: string; workspaceDirectories?: readonly string[]; active: boolean; expanded?: boolean; onExpandedChange?: (open: boolean) => void; /** Legacy navigation callback is intentionally not used for diff opening. */ onOpenFile?: (path: string, staged: boolean) => void; onOpenPreview?: ChangesSheetProps['onOpenPreview']; generationContext?: ChangesGenerationContext; diffLayoutPreference?: NativeDiffLayoutPreference | null };
/** Web single-file diff actions are icon-only ghost buttons, not labeled chips. */
const diffAction = () => navigationIconActionClass('sheet');
const dataImagePattern = /^data:image\/[a-z0-9.+-]+;base64,/i;
let wrapPreferenceSave = Promise.resolve();
/** Session override of the canonical preference, matching Web diffFileLayout. Not persisted, and not part of the diff identity. */
let diffLayoutOverride: 'unified' | 'split' | null = null;

const ComposerChangeStats = (p: { insertions: number; deletions: number }) => (
  <><If when={p.insertions > 0}><Text class="shrink-0 text-xs font-mono" style={{ color: token('success'), numberOfLines: 1 }}>+{p.insertions}</Text></If><If when={p.deletions > 0}><Text class="shrink-0 text-xs font-mono" style={{ color: token('destructive'), numberOfLines: 1 }}>−{p.deletions}</Text></If></>
);

/** Same authoritative workspace status and pure summary rules as PendingChangesBar. */
export function NativeComposerChanges(props: ComposerChangesProps) {
  const baseScope = computed(() => {
    const workspaceDirectories = workspaceChangesDirectories(props.directory, props.workspaceDirectories);
    return { key: JSON.stringify([epoch(), props.remote, props.directory, workspaceDirectories]), directory: props.directory, workspaceDirectories };
  });
  const discovered = signal<{ key: string; map: ReadonlyMap<string, readonly string[]> }>({ key: '', map: new Map() });
  const scope = computed(() => {
    const base = baseScope(), cur = discovered();
    const workspaceDirectories = cur.key === base.key && cur.map.size > 0 ? expandDiscoveredSubRepositories(base.workspaceDirectories, cur.map) : base.workspaceDirectories;
    return { directory: base.directory, workspaceDirectories, remote: props.remote };
  });
  const onSubRepositories = (dir: string, subs: readonly string[]) => {
    if (!subs.length) return;
    const base = untracked(baseScope);
    if (!base.workspaceDirectories.includes(dir)) return;
    const prev = untracked(discovered), prevMap = prev.key === base.key ? prev.map : new Map<string, readonly string[]>();
    const existing = prevMap.get(dir);
    if (existing && existing.length === subs.length && existing.every((v, i) => v === subs[i])) return;
    const nextMap = new Map(prevMap); nextMap.set(dir, [...subs]);
    discovered.set({ key: base.key, map: nextMap });
  };
  return <Each of={[scope()]} key={s => JSON.stringify([epoch(), s.remote, s.directory, s.workspaceDirectories])}>{s => <NativeComposerChangesScope options={props} scope={s()} onSubRepositories={onSubRepositories} />}</Each>;
}

function NativeComposerChangesScope(context: { options: ComposerChangesProps; scope: { remote?: ChangesSource['remote']; directory: string; workspaceDirectories: readonly string[] }; onSubRepositories?: (directory: string, subRepositories: readonly string[]) => void }) {
  const props = context.options;
  const [ui, setUi] = createStore({ expanded: false, openedDirectory: null as string | null, pendingFile: null as { directory: string; path: string; staged: boolean } | null });
  const expanded = () => props.expanded ?? ui.expanded(), setExpanded = (open: boolean) => { if (props.expanded === undefined) setUi('expanded', open); props.onExpandedChange?.(open); };
  const current = createActive(() => props.active), workspace = createWorkspaceChangesOwners({ kind: 'workspace', ...context.scope }, current);
  const { directories, owners } = workspace, multi = directories.length > 1, labels = multi ? buildWorkspaceRepoLabels(directories) : null;
  if (context.onSubRepositories) {
    effect(() => {
      for (const [dir, owner] of owners) {
        const subs = owner.state().subRepositories;
        if (subs.length > 0) untracked(() => context.onSubRepositories?.(dir, subs));
      }
    });
  }
  const refresh = () => { for (const owner of owners.values()) void owner.reader.refresh(); };
  const admitted = () => current() && directories.some(d => owners.get(d)!.reader.current());
  effect(() => { const visible = admitted(); untracked(() => { if (!visible) { setExpanded(false); setUi('openedDirectory', null); } }); });
  const summaries = [...owners.values()].map(o => computed(() => { const s = o.snapshot(); return s && !s.isClean ? summarizeGitChangedFiles(s.files, s.diffStats) : null; }));
  const summary = computed(() => summaries.reduce((a, read) => { const v = read(); return v ? { count: a.count + v.count, insertions: a.insertions + v.insertions, deletions: a.deletions + v.deletions } : a; }, { count: 0, insertions: 0, deletions: 0 }));
  const fileCount = () => t(summary().count === 1 ? 'chat.pendingChanges.fileCountSingle' : 'chat.pendingChanges.fileCountPlural', { count: summary().count });
  effect(() => { if (summary().count === 0) untracked(() => setExpanded(false)); });
  const failed = computed(() => [...owners].filter(([, o]) => !!o.state().error)), noSnapshot = computed(() => [...owners.values()].every(o => !o.snapshot()));
  const files = computed(() => !expanded() ? [] : [...owners].flatMap(([directory, o]) => {
    const s = o.snapshot();
    return !s || s.isClean ? [] : extractGitChangedFiles(s.files, s.diffStats, directory).map(f => ({ ...f, directory, key: multi ? JSON.stringify([directory, f.relativePath]) : f.relativePath, displayPath: labels ? prefixWorkspaceFilePath(f.relativePath, directory, labels) : f.relativePath }));
  }));
  const fileKeys = computed(() => files().map(f => f.key)), filesByKey = computed(() => new Map(files().map(f => [f.key, f])));
  const openFile = (directory: string, path: string, staged: boolean) => {
    if (!expanded() || ui.pendingFile() || !current() || !owners.get(directory)?.reader.current()) return;
    setUi('pendingFile', { directory, path, staged });
    if (platform.desktop) summaryDismissed();
  };
  const summaryDismissed = () => {
    const file = ui.pendingFile(); if (!file) return;
    const openDiff = expanded() && current(); setExpanded(false); setUi('pendingFile', null);
    const owner = owners.get(file.directory);
    if (openDiff && owner?.reader.current()) { setUi('openedDirectory', file.directory); void owner.reader.select(file.path, file.staged); }
  };
  return <View>
    <View class="gap-1">
      <Sheet testID="composer-changed-files" open={expanded() && !ui.pendingFile()} detents={[.5, 1]} closeOnSwipe onOpenChange={e => { if (!e.open && !ui.pendingFile()) setExpanded(false); }} onClose={summaryDismissed} popupClass="bg-background">
        <View class="flex-1" style={{ paddingLeft: safeArea().left, paddingRight: safeArea().right }}>
          <View testID="composer-changes-summary" class="min-h-14 shrink-0 flex-row items-center gap-2 px-4">
            <Text class="min-w-0 shrink text-sm font-semibold" style={{ color: token('foreground'), numberOfLines: 1 }}>{fileCount()}</Text>
            <ComposerChangeStats insertions={summary().insertions} deletions={summary().deletions} /><View class="flex-1" />
            <Button testID="composer-changes-close" class={diffAction()} accessibilityLabel={t('mobile.surface.closeAria')} onPress={() => setExpanded(false)}><Icon name="close" size={18} /></Button>
          </View>
          <Each of={failed()} key={([d]) => d}>{item => {
            const [d, o] = item(), label = labels ? labels.get(d) ?? d : '';
            return <View class="gap-1 px-4 pb-2"><Text role="alert" class="text-xs" style={{ color: token('muted-foreground') }}>{label ? `${label}: ${t('gitView.toast.refreshRepositoryFailed')}` : t('gitView.toast.refreshRepositoryFailed')}</Text><Button testID={multi ? `composer-changes-expanded-retry-${d}` : 'composer-changes-expanded-retry'} class="self-start min-h-8 px-2 rounded-lg items-center justify-center" style={{ backgroundColor: token('secondary') }} disabled={o.state().loading} onPress={() => { void o.reader.refresh(); }}><Text class="text-xs" style={{ color: token('foreground') }}>{t('chat.questionDelegate.retry')}</Text></Button></View>;
          }}</Each>
          <List testID="composer-changes-list" class="flex-1 px-2" contentInset={{ bottom: safeArea().bottom }} each={fileKeys()} keyExtractor={k => k}>{k => {
            const file = () => filesByKey().get(k());
            return <If when={!!file()}><Button testID={`composer-change-${file()?.displayPath}`} class={`min-h-11 px-2 flex-row items-center gap-2 ${mobilePressClass('row')} rounded-xl`} onPress={() => { const i = file(); if (i) openFile(i.directory, i.relativePath, i.hasStagedChanges && !i.hasWorkingChanges); }}><NativeFileTypeIcon path={file()?.relativePath ?? ''} size={14} /><Text class="min-w-0 flex-1 text-sm" style={{ color: token('foreground'), numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{file()?.displayPath}</Text><ComposerChangeStats insertions={file()?.insertions ?? 0} deletions={file()?.deletions ?? 0} /></Button></If>;
          }}</List>
        </View>
      </Sheet>
      <If when={summary().count > 0}><Button testID="composer-changes" class="min-h-7 min-w-0 self-start max-w-full flex-row items-center justify-start gap-1" hitSlop={4} accessibilityLabel={t('chat.pendingChanges.changedInWorkspace')} onPress={() => { if (!expanded() && !ui.pendingFile() && !ui.openedDirectory() && admitted()) { Keyboard.dismiss(); setExpanded(true); refresh(); } }}><Icon name="file-edit" size={12} /><Text class="shrink-0 text-xs" style={{ color: token('foreground') }}>{fileCount()}</Text><ComposerChangeStats insertions={summary().insertions} deletions={summary().deletions} /><Icon name="arrow-right-s" size={12} /></Button></If>
      <If when={failed().length > 0 && (multi ? summary().count === 0 : noSnapshot()) && !expanded()}><Button testID="composer-changes-retry" class="min-h-6 px-3 flex-row items-center gap-1" disabled={failed().every(([, o]) => o.state().loading)} onPress={() => { for (const [, o] of failed()) if (!o.state().loading) void o.reader.refresh(); }}><Text class="text-xs" style={{ color: token('muted-foreground') }}>{t('mobile.menu.changes')} · {t('chat.questionDelegate.retry')}</Text></Button></If>
    </View>
    <If when={ui.openedDirectory() !== null}><NativeChangesSheet source={{ kind: 'workspace', directory: ui.openedDirectory()!, workspaceDirectories: directories, remote: context.scope.remote }} workspace={workspace} open active={props.active} onClose={() => setUi('openedDirectory', null)} onOpenPreview={props.onOpenPreview} generationContext={props.generationContext} diffLayoutPreference={props.diffLayoutPreference} /></If>
  </View>;
}

/** Workspace, staged, historical turn and Host identities own separate lifetimes. */
export function NativeChangesSheet(props: ChangesSheetProps) {
  const baseKey = (s: ChangesSource) => JSON.stringify([epoch(), s.remote, s.kind, s.directory, s.path, s.targetLine, s.kind === 'workspace' ? [s.staged, s.workspaceDirectories] : [s.sessionID, s.messageID, s.revision]]);
  const discovered = signal<{ key: string; map: ReadonlyMap<string, readonly string[]> }>({ key: '', map: new Map() });
  const effectiveSource = computed<ChangesSource>(() => {
    const s = props.source;
    if (s.kind !== 'workspace' || props.owner || props.workspace) return s;
    const key = baseKey(s), cur = discovered();
    if (cur.key !== key || cur.map.size === 0) return s;
    const baseDirs = workspaceChangesDirectories(s.directory, s.workspaceDirectories);
    const expanded = expandDiscoveredSubRepositories(baseDirs, cur.map);
    return { ...s, workspaceDirectories: expanded };
  });
  const onSubRepositories = (dir: string, subs: readonly string[]) => {
    if (!subs.length) return;
    const s = props.source;
    if (s.kind !== 'workspace' || props.owner || props.workspace) return;
    const baseDirs = workspaceChangesDirectories(s.directory, s.workspaceDirectories);
    if (!baseDirs.includes(dir)) return;
    const key = baseKey(s), prev = untracked(discovered), prevMap = prev.key === key ? prev.map : new Map<string, readonly string[]>();
    const existing = prevMap.get(dir);
    if (existing && existing.length === subs.length && existing.every((v, i) => v === subs[i])) return;
    const nextMap = new Map(prevMap); nextMap.set(dir, [...subs]);
    discovered.set({ key, map: nextMap });
  };
  return <Each of={[effectiveSource()]} key={baseKey}>{s => <NativeChangesSheetPage {...props} source={s()} onSubRepositories={onSubRepositories} />}</Each>;
}

function NativeChangesSheetPage(props: ChangesSheetProps & { onSubRepositories?: (directory: string, subRepositories: readonly string[]) => void }) {
  const generation = epoch(), alive = createActive(undefined, false);
  let wasOpen = false, pendingPreview: { path: string; line?: number; directory?: string } | undefined;
  const current = () => alive() && epoch() === generation && props.open && props.active && lifecycle() === 'active';
  const workspace = props.workspace ?? (!props.owner && props.source.kind === 'workspace' ? createWorkspaceChangesOwners(props.source, current) : undefined);
  const owners = workspace?.owners ?? new Map([[props.source.directory, props.owner ?? createChangesOwner(props.source, current)]]);
  if (props.onSubRepositories && workspace && !props.workspace) {
    effect(() => {
      for (const [dir, o] of owners) {
        const subs = o.state().subRepositories;
        if (subs.length > 0) untracked(() => props.onSubRepositories?.(dir, subs));
      }
    });
  }
  const initialDirectory = owners.has(props.source.directory) ? props.source.directory : workspace!.initialDirectory;
  const [sheet, setSheet] = createStore({ closing: false, selected: initialDirectory });
  const owner = () => owners.get(sheet.selected())!, directories = workspace?.directories ?? [initialDirectory], multi = directories.length > 1, labels = multi ? buildWorkspaceRepoLabels(directories) : null;
  const generationContext = (d: string) => !props.generationContext || !props.workspace || d === props.workspace.requestedDirectory ? props.generationContext : { ...props.generationContext, sessionID: undefined };
  const selectDirectory = (d: string) => { if (current() && !sheet.closing() && sheet.selected() !== d) setSheet('selected', d); };
  const close = (preview?: { path: string; line?: number; directory?: string }) => {
    if (sheet.closing()) return;
    pendingPreview = preview;
    if (!props.workspace) owner().reader.cancel();
    setSheet('closing', true);
    // Desktop opens a workbench tab without presenting a second system sheet.
    if (platform.desktop && preview) dismissed();
  };
  const dismissed = () => {
    if (!wasOpen) return;
    const preview = pendingPreview, callback = props.onOpenPreview, valid = alive() && epoch() === generation && props.active && lifecycle() === 'active';
    if (props.workspace) owner().reader.back();
    pendingPreview = undefined; wasOpen = false;
    // Parent navigation may unmount this page. It must run only after the system's completion.
    props.onClose();
    if (valid && preview) callback?.(preview.path, preview.line, preview.directory);
  };
  effect(() => {
    if (!props.open || !props.active || lifecycle() !== 'active') { untracked(() => { if (wasOpen) close(); else if (props.open) props.onClose(); }); return; }
    wasOpen = true; untracked(() => { setSheet('closing', false); Keyboard.dismiss(); });
  });
  cleanup(() => { pendingPreview = undefined; if (!props.workspace) for (const b of owners.values()) b.reader.cancel(); });
  return <Sheet detents={[1]} open={props.open && props.active && !sheet.closing()} closeOnSwipe onOpenChange={e => { if (!e.open) close(); }} onClose={dismissed} popupClass="bg-background rounded-t-3xl" backdropClass="bg-background/50">
    <If when={props.open && props.active}><View testID="native-changes-sheet" class="flex-1" style={{ paddingLeft: safeArea().left, paddingRight: safeArea().right, pointerEvents: sheet.closing() ? 'none' : 'auto' }}>
      <Each of={[owner().reader]} key={r => r}>{() => <If when={!owner().state().path}><NativeChangesHeader owner={owner()} onClose={() => close()} /></If>}</Each>
      <If when={multi && !owner().state().path}>
        <View style={{ height: 52 }}><Scroll horizontal contentClass="px-3 py-1 flex-row gap-2 items-center"><Each of={directories}>{dir => {
          const bound = owners.get(dir())!, isSelected = () => sheet.selected() === dir(), count = () => bound.snapshot()?.isClean === false ? bound.snapshot()?.files.length ?? 0 : 0;
          return <Button testID={`changes-repo-${dir()}`} accessibilityLabel={dir()} class={`min-h-11 rounded-lg px-3 flex-row items-center gap-2 ${mobilePressClass('row')}`} style={{ backgroundColor: isSelected() ? token('secondary') : 'transparent' }} onPress={() => selectDirectory(dir())}><Text class={isSelected() ? 'text-sm font-semibold' : 'text-sm'} style={{ color: isSelected() ? token('foreground') : token('muted-foreground'), numberOfLines: 1 }}>{labels?.get(dir()) ?? dir()}</Text><If when={count() > 0}><Text class="text-xs" style={{ color: token('muted-foreground') }}>{count()}</Text></If><If when={!!bound.state().error}><Icon name="error-warning" size={14} /></If></Button>;
        }}</Each></Scroll></View>
      </If>
      <Each of={[owner().reader]} key={r => r}>{() => {
        const d = sheet.selected(), bound = owner();
        return <NativeChangesContent owner={bound} active={!sheet.closing()} bottomInset={keyboardFrame().height > 0 ? 0 : safeArea().bottom} generationContext={generationContext(d)} diffLayoutPreference={props.diffLayoutPreference} repoLabel={labels?.get(d)} onClose={() => close()} onOpenPreview={props.onOpenPreview ? (path, line) => {
          const src = bound.reader.source, file = src.kind === 'turn' ? src.files.find(i => i.path === path) : undefined;
          close({ path: file?.repoDirectory ? file.repoRelativePath ?? path : path, line, directory: src.kind === 'workspace' ? d : file?.repoDirectory });
        } : undefined} />;
      }}</Each>
    </View></If>
  </Sheet>;
}

function NativeChangesHeader(props: { owner: Owner; repoLabel?: string; onClose: () => void; actions?: JSX.Element }) {
  const { reader, state } = props.owner, isList = () => !state().path && reader.source.kind === 'workspace';
  const scope = () => reader.source.kind === 'turn' ? t('diffView.scope.lastTurn') : state().path && state().staged ? t('diffView.scope.staged') : t('chat.pendingChanges.changedInWorkspace');
  const subtitle = () => { if (isList()) return props.repoLabel || ''; const p = state().path, dir = p.slice(0, Math.max(0, p.lastIndexOf('/'))), ctx = props.repoLabel && dir ? `${props.repoLabel}/${dir}` : props.repoLabel || dir; return ctx ? `${ctx} · ${scope()}` : scope(); };
  return <View testID="changes-header" class="min-h-14 shrink-0 flex-row items-center gap-2 px-4">
    <If when={!!state().path}><Button testID="changes-back" class={diffAction()} accessibilityLabel={t('header.actions.backAria')} onPress={reader.back}><Icon name="arrow-left" size={18} /></Button></If>
    <View class="flex-1 min-w-0">
      <Text class={`${isList() ? 'text-base' : 'text-sm'} font-semibold`} style={{ color: token('foreground'), numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{state().path.split('/').pop() || t('mobile.nav.changes')}</Text>
      <If when={!!subtitle()}><Text class="text-xs" style={{ color: token('muted-foreground'), numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{subtitle()}</Text></If>
    </View>
    {props.actions}
    <Button testID="changes-close" class={diffAction()} accessibilityLabel={t('mobile.surface.closeAria')} onPress={props.onClose}><Icon name="close" size={18} /></Button>
  </View>;
}

function NativeChangesContent(props: { owner: Owner; active: boolean; bottomInset: number; onOpenPreview?: (path: string, line?: number) => void; generationContext?: ChangesGenerationContext; diffLayoutPreference?: NativeDiffLayoutPreference | null; repoLabel?: string; onClose: () => void }) {
  const { reader, state } = props.owner, history = computed(() => reader.source.kind === 'turn' ? [...reader.source.files].sort((a, b) => a.path.localeCompare(b.path)) : []);
  return <View class="flex-1">
    <If when={reader.source.kind === 'workspace'}><View class="flex-1" style={{ display: state().path ? 'none' : 'flex' }}><NativeWorkspaceChanges owner={props.owner} active={props.active} bottomInset={props.bottomInset} generationContext={props.generationContext} /></View></If>
    <If when={!state().path && reader.source.kind === 'turn'}>
      <List class="flex-1 px-2" contentInset={{ bottom: props.bottomInset }} each={history()} keyExtractor={f => f.path}>{file => {
        const p = () => file().path, dir = () => p().slice(0, Math.max(0, p().lastIndexOf('/')));
        return <Button testID={`changes-history-file-${p()}`} class={`min-h-11 px-2.5 flex-row items-center gap-2 rounded-xl ${mobilePressClass('row')}`} onPress={() => { void reader.select(p()); }}><NativeFileTypeIcon path={p()} /><View class="flex-1 min-w-0"><Text class="text-sm" style={{ color: token('foreground'), numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{p().split('/').pop()}</Text><If when={!!dir()}><Text class="text-xs" style={{ color: token('muted-foreground'), numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{dir()}</Text></If></View><ComposerChangeStats insertions={file().additions ?? 0} deletions={file().deletions ?? 0} /></Button>;
      }}</List>
      <If when={history().length === 0}><Text class="p-4" style={{ color: token('muted-foreground') }}>{t('diffView.state.noLastTurnChanges')}</Text></If>
    </If>
    <If when={!!state().path}><NativeChangeDiff owner={props.owner} bottomInset={props.bottomInset} onOpenPreview={props.onOpenPreview} diffLayoutPreference={props.diffLayoutPreference} repoLabel={props.repoLabel} onClose={props.onClose} /></If>
  </View>;
}

function NativeChangeDiff(props: { owner: Owner; bottomInset: number; onOpenPreview?: (path: string, line?: number) => void; diffLayoutPreference?: NativeDiffLayoutPreference | null; repoLabel?: string; onClose: () => void }) {
  const { reader, state } = props.owner, wrapAlive = createActive(undefined, false);
  const [diffUi, setDiffUi] = createStore({ viewError: '', ready: false, hunks: [] as DiffHunk[], wrap: reader.source.kind === 'workspace', wrapError: '', layoutChoice: diffLayoutOverride });
  let wrapEdits = 0;
  if (reader.source.kind === 'turn') void wrapPreferenceSave.then(() => Storage.getItem('changes-diff-wrap-v1')).then(v => { if (wrapAlive() && wrapEdits === 0) setDiffUi('wrap', v === 'true'); }).catch(c => { if (wrapAlive()) setDiffUi('wrapError', String(c)); });
  const toggleWrap = () => {
    if (!reader.current()) return;
    const next = !diffUi.wrap(); wrapEdits++; setDiffUi({ wrap: next, wrapError: '' });
    wrapPreferenceSave = wrapPreferenceSave.catch(() => {}).then(() => Storage.setItem('changes-diff-wrap-v1', String(next)));
    void wrapPreferenceSave.catch(c => { if (wrapAlive()) setDiffUi('wrapError', String(c)); });
  };
  const image = () => isImageFile(state().path), textDiff = () => !!state().diff && !state().diff?.isBinary && !image();
  // Raw failure text stays diagnostic state; a retained diff reports failure through NativeToast.
  const inlineError = () => (state().diffError && state().diff) || diffUi.viewError() ? t('diffView.state.failedToLoadDiff') : diffUi.wrapError() ? t('native.feedback.operation') : '';
  const isNew = computed(() => nativeDiffIsNew(reader.source, state().snapshot, state().path, state().diff));
  const mobileMarkdown = () => (platform.os === 'ios' || platform.os === 'android') && /\.(md|mdx|markdown)$/i.test(state().path);
  const layout = computed(() => mobileMarkdown() ? 'unified' : diffUi.layoutChoice() ?? nativeDiffLayout(props.diffLayoutPreference, paneSize().width, isNew()));
  const first = computed(() => nativeChangeLocation(diffUi.hunks()));
  effect(() => { state().diff; untracked(() => setDiffUi({ viewError: '', ready: false, hunks: [] })); });
  const toggleLayout = () => { if (reader.current() && textDiff()) { diffLayoutOverride = layout() === 'split' ? 'unified' : 'split'; setDiffUi('layoutChoice', diffLayoutOverride); } };
  const actions = <View testID="changes-diff-actions" class="flex-row shrink-0 items-center gap-2">
    <If when={!!props.onOpenPreview}><Button testID="changes-open-preview" class={diffAction()} accessibilityLabel={t('diffView.actions.openFilePreview')} onPress={() => { chatPressFeedback(); props.onOpenPreview?.(state().path); }}><Icon name="eye" size={18} /></Button></If>
    <If when={textDiff() && !mobileMarkdown()}>
      <Button testID="changes-wrap" class={diffAction()} selected={diffUi.wrap()} accessibilityLabel={t(diffUi.wrap() ? 'diffView.actions.disableLineWrap' : 'diffView.actions.enableLineWrap')} onPress={toggleWrap}><Icon name="text-wrap" size={18} opacity={diffUi.wrap() ? 1 : 0.6} /></Button>
      <Button testID="changes-layout" class={diffAction()} accessibilityLabel={t(layout() === 'split' ? 'settings.yuri.visual.option.diffLayout.inline.label' : 'settings.yuri.visual.option.diffLayout.sideBySide.label')} onPress={toggleLayout}><Icon name={layout() === 'split' ? 'align-justify' : 'layout-column'} size={18} /></Button>
    </If>
  </View>;
  const imageSides = () => [{ side: 'before', value: state().diff?.before }, { side: 'after', value: state().diff?.after }].filter(i => typeof i.value === 'string' && dataImagePattern.test(i.value));
  return <View class="flex-1">
    <NativeChangesHeader owner={props.owner} repoLabel={props.repoLabel} onClose={props.onClose} actions={actions} />
    <If when={state().diffTooLarge}><Text testID="changes-diff-too-large" role="alert" class="px-4 text-sm" style={{ color: token('muted-foreground') }}>{t('mobile.changes.diffDetail.tooLarge')}</Text></If>
    <If when={!!state().diffError && !state().diff}><NativeFilePreviewUnavailable error testID="changes-diff-unavailable" message={t(state().diffUnavailable ? 'mobile.changes.diffDetail.historyUnavailable' : 'diffView.state.failedToLoadDiff')} retry={state().diffUnavailable ? undefined : () => { void reader.retryDiff(); }} retryTestID="changes-diff-refresh" retryLabel={t('diffView.actions.retry')} /></If>
    <NativeToast testID="changes-diff-error" message={inlineError() ? { kind: 'error', title: inlineError(), action: state().diffLoading ? undefined : { label: t('diffView.actions.retry'), onPress: () => { void reader.retryDiff(); } } } : null} />
    <If when={state().diff?.isBinary}><Text class="p-4" style={{ color: token('muted-foreground') }}>{t('diffView.binary.unavailable')}</Text></If>
    <If when={!!state().diff && !state().diff?.isBinary && image()}>
      <If when={reader.source.kind === 'turn' && imageSides().length > 0} else={<Text testID="changes-image-unavailable" class="p-4" style={{ color: token('muted-foreground') }}>{t('mobile.changes.diffDetail.imageUnavailable')}</Text>}>
        <Scroll testID="changes-history-images" class="flex-1" contentInset={{ bottom: props.bottomInset }}><Each of={imageSides()}>{i => <View class="p-4 gap-2"><Text class="text-xs" style={{ color: token('muted-foreground') }}>{t(i().side === 'before' ? 'diffView.image.original' : state().diff?.before ? 'diffView.image.modified' : 'diffView.image.new')}</Text><Image src={i().value!} accessibilityLabel={t(i().side === 'before' ? 'diffView.image.originalAlt' : 'diffView.image.modifiedAlt', { path: state().path })} style={{ width: paneSize().width - 32, height: windowSize().height * .45, objectFit: 'contain' }} onError={() => setDiffUi('viewError', t('diffView.state.failedToLoadDiff'))} /></View>}</Each></Scroll>
      </If>
    </If>
    <If when={textDiff()}>
      <Each of={state().diff ? [state().diff!] : []} key={d => d}>{d => <NativeDiffDocument diff={d()} wrap={mobileMarkdown() || diffUi.wrap()} layout={layout()} current={() => reader.current() && state().diff === d()} targetLine={reader.source.targetLine} onReady={(_r, h) => setDiffUi({ hunks: h, ready: true, viewError: '' })} onError={() => setDiffUi('viewError', t('diffView.state.failedToLoadDiff'))} />}</Each>
      <If when={diffUi.ready() && !first()}><Text class="p-4" style={{ color: token('muted-foreground') }}>{t('diffView.state.cleanWorkingTree')}</Text></If>
    </If>
  </View>;
}

/** DiffView owns diffing, virtual rows, horizontal scrolling and collapsed context. */
function NativeDiffDocument(props: { diff: HistoricalChange; wrap: boolean; layout: 'unified' | 'split'; current: () => boolean; targetLine?: number; onReady: (ref: DiffViewRef, hunks: DiffHunk[]) => void; onError: () => void }) {
  const alive = createActive(undefined, false);
  let ref: DiffViewRef | undefined, laidOut = false, initialized = false, hunks: DiffHunk[] | undefined;
  const ready = () => {
    if (!alive() || !props.current() || !ref || !hunks) return;
    props.onReady(ref, hunks);
    if (laidOut && !initialized) { const loc = nativeChangeLocation(hunks, props.targetLine); if (loc) { initialized = true; ref.goToHunk(loc.index); } }
  };
  const readHunks = async () => {
    const view = ref; if (!view) return;
    try { const v = await view.hunks(); if (alive() && props.current() && ref === view) { hunks = nativeSourceHunks(v, props.diff.patch); ready(); } } catch { if (alive() && props.current()) props.onError(); }
  };
  return <DiffView testID="changes-native-diff" class="flex-1" ref={v => { ref = v; void readHunks(); }} patch={props.diff.patch || undefined} oldValue={props.diff.patch ? undefined : props.diff.before ?? ''} newValue={props.diff.patch ? undefined : props.diff.after ?? ''} language={props.diff.path} layout={props.layout} inline="word" indicators="classic" contextLines={3} softWrap={props.wrap} lineNumbers background fontFamily={nativeChatTextStyle('code').fontFamily} fontSize={nativeChatTextStyle('code').fontSize} lineHeight={20 * (nativeChatTextStyle('code').fontSize ?? 13) / 13} classes={{ side: 'bg-background text-foreground', content: 'select-text', gutter: 'bg-background', lineNumber: 'text-muted-foreground', lineAdded: 'bg-success/10', lineDeleted: 'bg-destructive/10', wordAdded: 'bg-success/20', wordDeleted: 'bg-destructive/20', indicatorAdded: 'text-success', indicatorDeleted: 'text-destructive', separator: 'bg-secondary text-muted-foreground' }} onStatsChange={() => { void readHunks(); }} onScroll={() => { if (!laidOut) { laidOut = true; ready(); } }} />;
}
