import { mobilePressClass } from './mobile-press-motion';
import { unique } from 'radashi';
import { errMsg } from './model';
import { cleanup, computed, effect, lifecycle, platform, reduceMotion, Storage, Text, untracked, View, List, type ViewStyle } from 'nsh';
import { token } from './appearance-colors';
import { hasMacGlass } from './glass-surface';
import { Button, Input } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { NativeToast, type ToastMessage } from './error-notice';
import { buildChangesTree, flattenChangesTree, type ChangesTreeDirectoryNode, type FlattenedTreeRow } from './chat-changes-tree.js';
import { t } from './i18n';
import { Icon } from './Icon';
import { createActive, createKeySet, createStore } from './kit';
import { NativeFileTypeIcon } from './file-type-icon';
import { nativeAgentPaletteTokens } from './appearance';
import { app, captureHostRequest } from './state';
import { bindRemoteRequest } from './runtime';
import { changeGroups, type ChangesReader } from './chat-changes-model';
import { changesWriteJournal, createChangesActions } from './chat-changes-actions';
import { createChangesGeneration, type createChangesDraft, type ChangesGenerationContext } from './chat-changes-generation';
import { DesktopGitCleanEmpty } from './desktop-illustrations';
import {
  DESKTOP_GLASS_PILL_ACTIVE_STYLE,
  DESKTOP_SEND_ACTIVE_STYLE,
  desktopGlassPillHoverStyle,
  desktopSendButtonHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import {
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassComposerStyle,
  desktopGlassDividerColor,
  desktopGlassInsetFill,
  desktopPalette,
} from './desktop-theme';

type Owner = { reader: ChangesReader; state: () => ReturnType<ChangesReader['state']>; draft: ReturnType<typeof createChangesDraft> };
type PanelRow = { key: string; staged: boolean; kind: 'header'; count: number; paths: string[] } | { key: string; staged: boolean; kind: 'entry'; row: FlattenedTreeRow };
const isDesktop = () => platform?.desktop === true;
const iconAction = (compact?: boolean) => (compact || isDesktop())
  ? 'h-6 w-6 shrink-0 items-center justify-center rounded disabled:opacity-40'
  : `size-8 shrink-0 items-center justify-center rounded-lg ${mobilePressClass('icon')} disabled:opacity-40`;
const action = () => isDesktop()
  ? 'h-8 px-2.5 flex-row items-center justify-center gap-1.5 rounded-md disabled:opacity-40'
  : `h-10 px-4 flex-row items-center justify-center gap-2 rounded-xl bg-secondary ${mobilePressClass('control')} disabled:opacity-40`;
const commitAction = () => isDesktop()
  ? 'h-8 px-2.5 flex-row items-center justify-center gap-1.5 rounded-md disabled:opacity-40'
  : `h-10 px-3.5 flex-row items-center justify-center gap-1.5 rounded-xl bg-secondary ${mobilePressClass('control')} disabled:opacity-40`;
const hairline = () => `color-mix(in srgb, ${token('foreground')} 8%, transparent)`;
const gitStatusColor = (code: string) => {
  const s = code.trim().charAt(0).toUpperCase();
  if (s === 'A') return String(token('success'));
  if (s === 'D') return String(token('destructive'));
  if (s === 'M') return nativeAgentPaletteTokens()['--status-warning'] ?? String(token('muted-foreground'));
  return s === '?' || s === 'R' || s === 'C' ? nativeAgentPaletteTokens()['--status-info'] ?? String(token('muted-foreground')) : String(token('muted-foreground'));
};
const iconBtn = (p: { testID?: string | (() => string); icon: Parameters<typeof Icon>[0]['name'] | (() => Parameters<typeof Icon>[0]['name']); label: string | (() => string); disabled?: () => boolean; extraClass?: string; compact?: boolean; onPress: () => void }) => (
  <Button testID={typeof p.testID === 'function' ? p.testID() : p.testID} class={p.extraClass ? `${iconAction(p.compact)} ${p.extraClass}` : iconAction(p.compact)} hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} hitSlop={(p.compact || isDesktop()) ? 2 : 4} disabled={p.disabled?.()} accessibilityLabel={typeof p.label === 'function' ? p.label() : p.label} onPress={p.onPress}><Icon name={typeof p.icon === 'function' ? p.icon() : p.icon} size={(p.compact || isDesktop()) ? 14 : 15} color={token('muted-foreground')} /></Button>
);

function desktopCommitScrimGradient(height: number): string {
  const p = desktopPalette();
  const total = Math.max(48, height) + 14;
  const bg = p.dark ? p.card : p.workspaceSurface;
  const at = (offset: number) => `${Math.min(100, (offset / total) * 100).toFixed(2)}%`;
  if (hasMacGlass()) {
    if (!p.dark) {
      return `linear-gradient(to bottom, ${desktopColorWithAlpha(bg, 0)} 0%, ${desktopColorWithAlpha(bg, 0.24)} ${at(16)}, ${desktopColorWithAlpha(bg, 0.64)} 76%, ${desktopColorWithAlpha(bg, 0.94)} 100%)`;
    }
    return `linear-gradient(to bottom, ${desktopColorWithAlpha(bg, 0)} 0%, ${desktopColorWithAlpha(bg, 0.28)} ${at(16)}, ${desktopColorWithAlpha(bg, 0.66)} 78%, ${desktopColorWithAlpha(bg, 0.92)} 100%)`;
  }
  return `linear-gradient(to bottom, ${desktopColorWithAlpha(bg, 0)} 0%, ${desktopColorWithAlpha(bg, 0.65)} ${at(14)}, ${desktopColorWithAlpha(bg, 0.94)} ${at(36)}, ${desktopColorWithAlpha(bg, 0.98)} 100%)`;
}

function desktopCommitCardStyle(focused: boolean): ViewStyle {
  const p = desktopPalette();
  const macFocusTint = hasMacGlass() && focused
    ? {
        glassTintColor: p.dark
          ? desktopColorWithAlpha(p.composerSurface, 0.36)
          : 'rgba(255, 255, 255, 0.98)',
      }
    : {};
  const fallbackFocusBorder = !hasMacGlass() && focused
    ? {
        borderWidth: 0.5,
        borderColor: desktopColorWithAlpha(p.foreground, p.dark ? 0.16 : 0.12),
      }
    : {};
  return {
    position: 'relative',
    ...desktopGlassComposerStyle(16),
    ...macFocusTint,
    ...fallbackFocusBorder,
    paddingHorizontal: 10,
    paddingTop: 9,
    paddingBottom: 9,
    gap: 7,
  };
}

function desktopCommitHighlightsStyle(): ViewStyle {
  return {
    borderRadius: 10,
    ...(platform.os === 'macos' ? { borderCurve: 'continuous' as const } : {}),
    backgroundColor: desktopGlassInsetFill(),
    paddingHorizontal: 9,
    paddingVertical: 6,
    gap: 3,
  };
}

function desktopCommitInputStyle(focused: boolean) {
  const p = desktopPalette();
  return {
    height: 66,
    borderRadius: 10,
    ...(platform.os === 'macos' ? { borderCurve: 'continuous' as const } : {}),
    borderWidth: 0.5,
    borderColor: focused
      ? desktopColorWithAlpha(p.foreground, p.dark ? 0.20 : 0.15)
      : 'transparent',
    backgroundColor: desktopGlassInsetFill(),
    paddingHorizontal: 9,
    paddingVertical: 7,
    fontSize: 12,
    lineHeight: 17,
    color: p.foreground,
    placeholderColor: desktopColorWithAlpha(p.mutedForeground, 0.78),
  };
}

function desktopCommitGenerateStyle(enabled: boolean): ViewStyle {
  return {
    height: 28,
    paddingHorizontal: 10,
    borderRadius: 999,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    flexShrink: 1,
    minWidth: 0,
    borderWidth: 0.5,
    borderColor: enabled ? desktopGlassDividerColor() : 'transparent',
    backgroundColor: desktopGlassInsetFill(),
    opacity: enabled ? 1 : 0.42,
    ...desktopSpringTransition(),
  };
}

function desktopCommitPrimaryStyle(enabled: boolean): ViewStyle {
  if (enabled) {
    return {
      ...desktopButtonStyle('solid', 'sm'),
      alignSelf: 'auto',
      borderRadius: 999,
      paddingHorizontal: 11,
      flexShrink: 1,
      minWidth: 0,
      ...desktopSpringTransition(),
    };
  }
  return {
    height: 28,
    paddingHorizontal: 11,
    borderRadius: 999,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    flexShrink: 1,
    minWidth: 0,
    borderWidth: 0.5,
    borderColor: 'transparent',
    backgroundColor: desktopGlassInsetFill(),
    opacity: 0.42,
    ...desktopSpringTransition(),
  };
}

function desktopCommitPushStyle(enabled: boolean): ViewStyle {
  const p = desktopPalette();
  return {
    width: 28,
    height: 28,
    borderRadius: 999,
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    ...(enabled
      ? {
          backgroundColor: p.foreground,
          borderWidth: 0,
        }
      : {
          backgroundColor: desktopGlassInsetFill(),
          borderWidth: 0.5,
          borderColor: 'transparent',
          opacity: 0.48,
        }),
    ...desktopSpringTransition(),
  };
}

export function NativeWorkspaceChanges(props: { owner: Owner; active?: boolean; compact?: boolean; bottomInset: number; generationContext?: ChangesGenerationContext; onOpenDiff?: () => void; onSelectFile?: (path: string, staged: boolean) => void; refreshRevision?: () => number; onMutationComplete?: () => void; commitCollapsed?: boolean; onExpandCommit?: () => void; hideCleanIllustration?: boolean }) {
  const desktop = typeof platform !== 'undefined' && platform?.desktop === true;
  const compact = props.compact === true;
  const hideCleanIllustration = () => props.hideCleanIllustration === true;
  const { reader, state } = props.owner, remote = reader.source.remote;
  const request = remote ? bindRemoteRequest(app.runtimeScope(), remote) : captureHostRequest();
  const [ui, setUi] = createStore({ version: 0, tree: true, deferredLoaded: false, remotes: null as string[] | null, remoteError: '', commitDockHeight: 168, paneHeight: 0, manualCommitExpanded: false, commitFocused: false, pushHovered: false });
  const isShortMultiPane = () => Boolean(props.onExpandCommit) && ui.paneHeight() > 0 && ui.paneHeight() < 230;
  const commitCollapsed = () => props.commitCollapsed === true || (isShortMultiPane() && !ui.manualCommitExpanded());
  if (props.onExpandCommit && typeof effect === 'function') {
    effect(() => {
      if (props.commitCollapsed === true && untracked(ui.manualCommitExpanded)) {
        untracked(() => setUi('manualCommitExpanded', false));
      }
    });
  }
  const collapsed = createKeySet<string>(), collapsedGroups = createKeySet<'staged' | 'working'>(), alive = createActive(undefined, false);
  let remoteSerial = 0;
  let lastRefreshRevision = props.refreshRevision ? untracked(props.refreshRevision) : 0;
  if (props.refreshRevision) {
    effect(() => {
      const rev = props.refreshRevision!();
      if (rev !== lastRefreshRevision) {
        lastRefreshRevision = rev;
        untracked(() => { void reader.refresh(); });
      }
    });
  }
  const current = () => alive() && props.active !== false && reader.current(), changed = () => untracked(() => setUi('version', ui.version() + 1));
  const hostID = app.runtimeScope()?.hostID ?? '', journal = changesWriteJournal(remote ? JSON.stringify([hostID, remote.hubId, remote.hostId, remote.instanceId]) : hostID, reader.source.directory, Storage);
  if (props.onMutationComplete) {
    let wasPending = journal.pending;
    const onJournal = () => {
      const settled = wasPending && !journal.pending;
      wasPending = journal.pending;
      if (settled) props.onMutationComplete?.();
    };
    (journal.listeners ??= new Set()).add(onJournal);
    cleanup(() => { journal.listeners?.delete(onJournal); });
  }
  const actions = createChangesActions(reader, request, current, changed, journal), generation = createChangesGeneration(reader, request, current, changed, () => props.generationContext ?? {}, props.owner.draft);
  const moveFiles = (targetPaths: string[], staged: boolean) => {
    if (!staged && commitCollapsed()) props.onExpandCommit?.();
    return actions.move(targetPaths, staged);
  };
  const generated = () => { ui.version(); return generation.state(); }, message = () => generated().message, status = () => { ui.version(); state().statusAuthorityRevision; return actions.state(); };
  async function refreshRemotes() {
    if (!current()) return;
    const serial = ++remoteSerial;
    try {
      const value = await request(`/api/git/remotes?directory=${encodeURIComponent(reader.source.directory)}`);
      if (!current() || serial !== remoteSerial) return;
      if (!Array.isArray(value) || value.some(i => !i || typeof i !== 'object' || typeof i.name !== 'string')) throw new Error('Invalid Git remotes');
      setUi({ remotes: value.map(i => String(i.name)).filter(Boolean), remoteError: '' });
    } catch (cause) { if (current() && serial === remoteSerial) setUi('remoteError', errMsg(cause)); }
  }
  void refreshRemotes();
  cleanup(() => { actions.cancel(); generation.cancel(); });
  const snapshot = computed(() => state().snapshot), deferred = () => snapshot()?.oversized === true && !ui.deferredLoaded();
  const deferredCounts = computed(() => {
    let staged = 0, working = 0;
    if (deferred()) for (const f of snapshot()?.files ?? []) { if (f.index.trim() && f.index.trim() !== '?') staged++; if (f.working_dir.trim() || f.index.trim() === '?') working++; }
    return { staged, working };
  });
  const groups = computed(() => deferred() ? [] : changeGroups(snapshot())), paths = computed(() => unique(groups().flatMap(g => g.files.map(f => f.path))));
  const stagedCount = computed(() => groups().find(g => g.staged)?.files.length ?? 0);
  const disabled = () => status().pending || status().unknown || status().needsRefresh || generated().pending || state().loading || !!state().error || !state().snapshot;
  const trees = computed(() => groups().map(g => ({ ...g, tree: buildChangesTree(g.files) }))), groupName = (staged: boolean): 'staged' | 'working' => staged ? 'staged' : 'working';
  const directoryKeys = computed(() => new Map(trees().map(g => { const keys: string[] = [], prefix = `${groupName(g.staged)}:`; const visit = (n: ChangesTreeDirectoryNode) => { for (const d of n.children.values()) { keys.push(prefix + d.path); visit(d); } }; visit(g.tree); return [g.staged, keys] as const; })));
  const allDirsExpanded = (staged: boolean) => (directoryKeys().get(staged) ?? []).every(k => !collapsed.has(k));
  const toggleDirs = (staged: boolean) => { const collapse = allDirsExpanded(staged); for (const k of directoryKeys().get(staged) ?? []) { if (collapse) collapsed.add(k); else collapsed.delete(k); } };
  const rows = computed(() => trees().flatMap((g): PanelRow[] => {
    const gk = groupName(g.staged), head: PanelRow = { key: gk, staged: g.staged, kind: 'header', count: g.files.length, paths: g.files.map(f => f.path) };
    if (collapsedGroups.has(gk)) return [head];
    const expanded = new Set<string>(), visit = (n: ChangesTreeDirectoryNode) => { for (const d of n.children.values()) { if (!collapsed.has(`${gk}:${d.path}`)) expanded.add(d.path); visit(d); } };
    visit(g.tree);
    const entries: FlattenedTreeRow[] = ui.tree() ? flattenChangesTree(g.tree, expanded) : g.files.map(file => ({ key: file.path, kind: 'file', depth: 0, file }));
    return [head, ...entries.map((row): PanelRow => ({ key: `${gk}:${row.key}`, staged: g.staged, kind: 'entry', row }))];
  }));
  async function revert(selected: string[], directory?: string) {
    if (disabled() || !current()) return;
    const count = selected.length;
    const result = await showNativeConfirm({ title: t(directory ? 'gitView.changes.revertDirectoryDialogTitle' : 'gitView.changes.revertAllDialogTitle'), description: directory ? t(count === 1 ? 'gitView.changes.revertDirectoryDescriptionSingle' : 'gitView.changes.revertDirectoryDescriptionPlural', { count, path: directory }) : t(count === 1 ? 'gitView.changes.revertAllDescriptionSingle' : 'gitView.changes.revertAllDescriptionPlural', { count }), actions: [{ id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' }, { id: 'revert', label: t('gitView.changes.revertAll'), role: 'destructive' }] });
    if (current() && result.action === 'revert') await actions.revert(selected, true);
  }
  async function commit(pushAfter: boolean) {
    const draft = message();
    await actions.commit(draft, pushAfter);
    // A sync failure must never invite re-committing a confirmed successful commit.
    if (current() && actions.state().committed && message() === draft) generation.clear();
  }
  const spin = (active: boolean) => active && props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined;
  const actionError = () => t(status().error === 'mobile.changes.noRemote' ? 'mobile.changes.noRemote' : status().error === 'gitView.toast.commitOrStashBeforeSync' ? 'gitView.toast.commitOrStashBeforeSync' : 'common.unavailable');
  const workspaceNotice = (): ToastMessage | null => status().unknown ? { kind: 'warning', title: t('chat.questionDelegate.uncertain') } : status().error ? { kind: 'error', title: actionError() } : generated().error ? { kind: 'error', title: t('gitView.toast.generateCommitMessageFailed') } : state().error || ui.remoteError() ? { kind: 'error', title: t('gitView.toast.refreshRepositoryFailed') } : null;
  const dirtyBehind = () => (snapshot()?.behind ?? 0) > 0 && (snapshot()?.files.length ?? 0) > 0, showSync = () => (ui.remotes()?.length ?? 0) > 0 && ((snapshot()?.ahead ?? 0) > 0 || (snapshot()?.behind ?? 0) > 0);
  const syncLabel = () => dirtyBehind() ? t('gitView.sync.commitOrStashTooltip') : !ui.remotes()?.length ? t('gitView.sync.noRemoteTooltip') : (snapshot()?.ahead ?? 0) > 0 || (snapshot()?.behind ?? 0) > 0 ? t('gitView.sync.syncChangesTooltip', { ahead: snapshot()?.ahead ?? 0, behind: snapshot()?.behind ?? 0 }) : t('gitView.sync.syncChanges');
  const effectiveCommitDockHeight = () => (commitCollapsed() ? Math.min(ui.commitDockHeight(), 54) : ui.commitDockHeight());
  return <View
    class={hideCleanIllustration() && (state().gitRepository === false || (compact && !deferred() && !state().loading && !state().error && state().snapshot !== null && groups().length === 0)) ? 'shrink-0' : 'flex-1'}
    style={desktop ? { position: 'relative' } : undefined}
    onLayout={desktop && props.onExpandCommit ? e => {
      const h = Math.ceil(e.bounds.size.height);
      if (h > 0 && Math.abs(h - untracked(ui.paneHeight)) > 2) setUi('paneHeight', h);
    } : undefined}
  >
    <NativeToast testID="changes-workspace-error" active={props.active !== false} message={workspaceNotice()} />
    <If when={!compact}>
      <View class={desktop ? 'px-2.5 py-1.5 gap-1.5 border-b' : 'px-4 pb-1.5 gap-2'} style={desktop ? { borderColor: `color-mix(in srgb, ${token('border')} 30%, transparent)` } : undefined}>
        <View class={desktop ? 'min-h-7 flex-row items-center gap-1.5' : 'min-h-8 flex-row items-center gap-1.5'}>
          <Icon name="git-branch" size={14} color={token('muted-foreground')} />
          <Text class="flex-1 text-xs font-medium" style={{ color: token('muted-foreground'), numberOfLines: 1 }}>{state().snapshot?.current || reader.source.directory}</Text>
          <If when={!!props.onOpenDiff}><Button testID="changes-open-diff" class={desktop ? 'h-7 px-2 rounded-md items-center justify-center' : action()} style={desktop ? { backgroundColor: token('secondary') } : undefined} hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} onPress={() => { props.onOpenDiff?.(); }}><Text class="text-xs font-medium" style={{ color: token('foreground') }}>{t('layout.mainTab.diff')}</Text></Button></If>
          <If when={showSync()}><Button testID="changes-sync" class="h-7 px-2 flex-row items-center gap-1 rounded-full disabled:opacity-40" style={{ backgroundColor: token('secondary') }} hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} hitSlop={4} disabled={disabled() || dirtyBehind() || !!ui.remoteError()} accessibilityLabel={syncLabel()} onPress={() => { void actions.sync(); }}><View class={spin(status().pending)}><Icon name={status().pending ? 'loader-4' : 'arrow-left-right'} size={13} color={token('muted-foreground')} /></View><If when={(snapshot()?.ahead ?? 0) > 0}><Text class="text-xs font-mono" style={{ color: token('foreground') }}>↑{snapshot()?.ahead}</Text></If><If when={(snapshot()?.behind ?? 0) > 0}><Text class="text-xs font-mono" style={{ color: token('foreground') }}>↓{snapshot()?.behind}</Text></If></Button></If>
          <Button testID="changes-refresh" class={`${iconAction()} ${desktop ? '' : '-mr-1.5'}`} hitSlop={desktop ? 2 : 4} disabled={state().loading || status().pending} accessibilityLabel={t('mobile.files.refreshAria')} onPress={() => { void reader.refresh(); void refreshRemotes(); }}><View class={spin(state().loading)}><Icon name={state().loading ? 'loader-4' : 'refresh'} size={desktop ? 14 : 16} color={token('muted-foreground')} /></View></Button>
        </View>
        <If when={status().failedPaths.length > 0}><Button testID="changes-retry-failed" class={action()} style={{ backgroundColor: token('secondary') }} hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} disabled={disabled()} onPress={() => { void revert(status().failedPaths); }}><Text class={desktop ? 'text-xs font-medium' : 'text-sm font-medium'} style={{ color: token('foreground') }}>{t('diffView.actions.retry')}</Text></Button></If>
      </View>
    </If>
    <If when={compact && status().failedPaths.length > 0}>
      <View class="px-2 py-1">
        <Button testID="changes-retry-failed" class={action()} style={{ backgroundColor: token('secondary') }} hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} disabled={disabled()} onPress={() => { void revert(status().failedPaths); }}><Text class="text-xs font-medium" style={{ color: token('foreground') }}>{t('diffView.actions.retry')}</Text></Button>
      </View>
    </If>
    <If when={compact && deferred()}>
      <View testID="changes-compact-deferred-header" class="h-7 px-2 flex-row items-center gap-0">
        <Text class="flex-1 text-xs font-semibold" style={{ color: token('foreground'), numberOfLines: 1 }}>{t('gitView.changes.deferredTitle', { count: snapshot()?.files.length ?? 0 })}</Text>
        <If when={showSync()}><Button testID="changes-sync" class="h-6 px-1.5 flex-row items-center gap-0.5 rounded disabled:opacity-40" hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} hitSlop={2} disabled={disabled() || dirtyBehind() || !!ui.remoteError()} accessibilityLabel={syncLabel()} onPress={() => { void actions.sync(); }}><View class={spin(status().pending)}><Icon name={status().pending ? 'loader-4' : 'arrow-left-right'} size={13} color={token('muted-foreground')} /></View><If when={(snapshot()?.ahead ?? 0) > 0}><Text class="text-xs font-mono" style={{ color: token('foreground'), fontVariant: ['tabular-nums'] }}>↑{snapshot()?.ahead}</Text></If><If when={(snapshot()?.behind ?? 0) > 0}><Text class="text-xs font-mono" style={{ color: token('foreground'), fontVariant: ['tabular-nums'] }}>↓{snapshot()?.behind}</Text></If></Button></If>
        <Button testID="changes-refresh" class={iconAction(true)} hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} hitSlop={2} disabled={state().loading || status().pending} accessibilityLabel={t('mobile.files.refreshAria')} onPress={() => { void reader.refresh(); void refreshRemotes(); }}><View class={spin(state().loading)}><Icon name={state().loading ? 'loader-4' : 'refresh'} size={14} color={token('muted-foreground')} /></View></Button>
      </View>
    </If>
    <If when={deferred()}><View testID="changes-deferred" class="flex-1 px-6 gap-3 items-center justify-center"><Text class={desktop ? 'text-xs' : 'text-sm'} style={{ color: token('muted-foreground') }}>{t('gitView.changes.deferredStagedCount', { count: deferredCounts().staged })} · {t('gitView.changes.deferredUnstagedCount', { count: deferredCounts().working })}</Text><Text class={desktop ? 'text-xs' : 'text-sm'} style={{ color: token('muted-foreground') }}>{t('gitView.changes.deferredHint')}</Text><Button testID="changes-load-deferred" class={action()} style={{ backgroundColor: token('secondary') }} hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} onPress={() => setUi('deferredLoaded', true)}><Text class={desktop ? 'text-xs font-medium' : 'text-sm font-medium'} style={{ color: token('foreground') }}>{t('gitView.changes.deferredLoadAction')}</Text></Button></View></If>
    <If when={state().gitRepository === false && !hideCleanIllustration()}><View testID="changes-not-repository" class="flex-1 px-6 gap-2 items-center justify-center"><Icon name="git-branch" size={desktop ? 20 : 24} color={token('muted-foreground')} /><Text class={desktop ? 'text-xs font-semibold' : 'text-sm font-semibold'} style={{ color: token('foreground') }}>{t('gitView.empty.notGitRepository')}</Text><Text class={desktop ? 'text-xs' : 'text-sm'} style={{ color: token('muted-foreground') }}>{t('gitView.empty.notGitRepositoryDescription')}</Text></View></If>
    <If when={state().gitRepository === false && hideCleanIllustration()}><View testID="changes-not-repository-inline" class="px-2.5 py-2 flex-row items-center gap-1.5"><Icon name="git-branch" size={13} color={token('muted-foreground')} /><Text class="flex-1 text-xs" style={{ color: token('muted-foreground'), numberOfLines: 1 }}>{t('gitView.empty.notGitRepository')}</Text></View></If>
    <List testID="changes-workspace-list" class="flex-1" style={{ display: deferred() || state().gitRepository === false || (compact && groups().length === 0) ? 'none' : 'flex' }} footer={desktop && groups().length > 0 ? () => <View testID="changes-list-bottom-spacer" style={{ height: effectiveCommitDockHeight() + 10 }} /> : undefined} each={rows()} keyExtractor={r => r.key}>{item => {
      const header = () => { const v = item(); return v.kind === 'header' ? v : null; };
      const dirRow = () => { const v = item(); return v.kind === 'entry' && v.row.kind === 'directory' ? v.row : null; };
      const fileRow = () => { const v = item(); return v.kind === 'entry' && v.row.kind === 'file' ? v.row : null; };
      const first = () => groups()[0]?.staged === item().staged, hasDirs = () => (directoryKeys().get(item().staged)?.length ?? 0) > 0;
      const dirKey = () => `${groupName(item().staged)}:${dirRow()?.directory.path ?? ''}`, isCollapsed = () => collapsed.has(dirKey()), dirPaths = () => dirRow()?.directory.files.map(f => f.path) ?? [];
      const file = () => fileRow()?.file, stats = () => file() ? state().snapshot?.diffStats?.[file()!.path] : undefined, statusCode = () => file() ? (item().staged ? file()!.index : file()!.working_dir || file()!.index) : '';
      return <View>
        <If when={!!header()}><View class={compact ? `h-7 pl-2 pr-2 flex-row items-center gap-0${first() ? '' : ' mt-2'}` : desktop ? `min-h-7 py-0.5 pl-2.5 pr-2 flex-row items-center gap-0.5${first() ? '' : ' mt-1.5'}` : `min-h-9 pl-4 pr-2.5 flex-row items-center gap-0.5${first() ? '' : ' mt-2'}`}>
          <Button testID={`changes-group-${groupName(item().staged)}`} hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} class={compact ? 'flex-1 min-w-0 h-7 flex-row items-center gap-1.5 rounded' : desktop ? 'flex-1 min-h-7 px-1 rounded-md flex-row items-center gap-1.5' : 'flex-1 min-h-9 flex-row items-center gap-1.5'} onPress={() => collapsedGroups.toggle(groupName(item().staged))}><Text class={compact ? 'text-xs font-semibold' : 'text-xs font-semibold'} style={{ color: compact ? token('foreground') : token('muted-foreground') }}>{t(item().staged ? 'gitView.changes.stagedTitle' : 'gitView.changes.title')}</Text><Text class="text-xs font-mono" style={{ color: token('muted-foreground'), fontVariant: ['tabular-nums'] }}>{header()?.count ?? 0}</Text><Icon name={collapsedGroups.has(groupName(item().staged)) ? 'arrow-right-s' : 'arrow-down-s'} size={compact ? 12 : 14} color={token('muted-foreground')} /></Button>
          <If when={compact && first() && showSync()}><Button testID="changes-sync" class="h-6 px-1.5 flex-row items-center gap-0.5 rounded disabled:opacity-40" hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} hitSlop={2} disabled={disabled() || dirtyBehind() || !!ui.remoteError()} accessibilityLabel={syncLabel()} onPress={() => { void actions.sync(); }}><View class={spin(status().pending)}><Icon name={status().pending ? 'loader-4' : 'arrow-left-right'} size={13} color={token('muted-foreground')} /></View><If when={(snapshot()?.ahead ?? 0) > 0}><Text class="text-xs font-mono" style={{ color: token('foreground'), fontVariant: ['tabular-nums'] }}>↑{snapshot()?.ahead}</Text></If><If when={(snapshot()?.behind ?? 0) > 0}><Text class="text-xs font-mono" style={{ color: token('foreground'), fontVariant: ['tabular-nums'] }}>↓{snapshot()?.behind}</Text></If></Button></If>
          <If when={!compact && ui.tree() && hasDirs()}>{iconBtn({ testID: () => `changes-collapse-directories-${item().staged}`, icon: () => allDirsExpanded(item().staged) ? 'contract-up-down' : 'expand-up-down', label: () => t(allDirsExpanded(item().staged) ? 'diffView.actions.collapseAll' : 'diffView.actions.expandAll'), onPress: () => toggleDirs(item().staged) })}</If>
          <If when={!compact || first()}>{iconBtn({ compact, testID: 'changes-view-mode', icon: () => ui.tree() ? 'node-tree' : 'list-unordered', label: () => t(ui.tree() ? 'settings.yuri.git.option.flatList' : 'settings.yuri.git.option.treeView'), onPress: () => setUi('tree', !ui.tree()) })}</If>
          <If when={compact && first()}><Button testID="changes-refresh" class={iconAction(true)} hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} hitSlop={2} disabled={state().loading || status().pending} accessibilityLabel={t('mobile.files.refreshAria')} onPress={() => { void reader.refresh(); void refreshRemotes(); }}><View class={spin(state().loading)}><Icon name={state().loading ? 'loader-4' : 'refresh'} size={14} color={token('muted-foreground')} /></View></Button></If>
          <If when={first()}>{iconBtn({ compact, testID: 'changes-revert-all', icon: 'arrow-go-back', label: t('gitView.changes.revertAll'), disabled, onPress: () => { void revert(paths()); } })}</If>
          {iconBtn({ compact, testID: () => `changes-${item().staged ? 'unstage' : 'stage'}-all`, icon: () => item().staged ? 'subtract' : 'add', label: () => t(item().staged ? 'gitView.changes.unstageAllAria' : 'gitView.changes.stageAllAria'), disabled, onPress: () => { void moveFiles(header()?.paths ?? [], item().staged); } })}
        </View></If>
        <If when={!!dirRow()}><View class={compact ? 'h-7 pr-2 flex-row items-center gap-0' : desktop ? 'min-h-7 pr-1.5 flex-row items-center gap-0' : 'min-h-9 pr-2.5 flex-row items-center gap-0.5'} style={{ paddingLeft: (compact ? 8 : desktop ? 6 : 16) + (dirRow()?.depth ?? 0) * (desktop || compact ? 12 : 14) }}>
          <Button testID={`changes-directory-${item().staged}-${dirRow()?.directory.path ?? ''}`} hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} class={compact ? 'flex-1 min-w-0 h-7 pr-1 rounded flex-row items-center gap-1.5' : desktop ? 'flex-1 min-w-0 min-h-7 px-1 rounded-md flex-row items-center gap-1.5' : `flex-1 min-h-9 -ml-1.5 px-1.5 rounded-lg flex-row items-center gap-2 ${mobilePressClass('row')}`} accessibilityLabel={t(isCollapsed() ? 'gitView.changes.expandDirectoryAria' : 'gitView.changes.collapseDirectoryAria', { path: dirRow()?.directory.path ?? '' })} onPress={() => collapsed.toggle(dirKey())}><Icon name={isCollapsed() ? 'folder-3-fill' : 'folder-open-fill'} size={desktop || compact ? 14 : 15} color={token('muted-foreground')} /><Text class={compact ? 'flex-1 text-xs' : desktop ? 'flex-1 text-xs' : 'flex-1 text-sm'} style={{ color: compact ? token('foreground') : token('muted-foreground'), numberOfLines: 1 }}>{dirRow()?.directory.name ?? ''}</Text><If when={!compact}><Text class="shrink-0 text-xs font-mono" style={{ color: token('muted-foreground') }}>{dirRow()?.directory.files.length ?? 0}</Text></If></Button>
          <If when={compact}><View class="h-6 min-w-6 shrink-0 items-center justify-center"><Text class="text-xs font-mono" style={{ color: token('muted-foreground'), fontVariant: ['tabular-nums'] }}>{dirRow()?.directory.files.length ?? 0}</Text></View></If>
          <If when={!item().staged}>{iconBtn({ compact, icon: 'arrow-go-back', label: () => t('gitView.changes.revertDirectoryAria', { path: dirRow()?.directory.path ?? '' }), disabled, onPress: () => { void revert(dirPaths(), dirRow()?.directory.path); } })}</If>
          {iconBtn({ compact, icon: () => item().staged ? 'subtract' : 'add', label: () => t(item().staged ? 'gitView.changes.unstageDirectoryAria' : 'gitView.changes.stageDirectoryAria', { path: dirRow()?.directory.path ?? '' }), disabled, onPress: () => { void moveFiles(dirPaths(), item().staged); } })}
        </View></If>
        <If when={!!fileRow()}><View class={compact ? 'h-7 pr-2 flex-row items-center gap-0' : desktop ? 'min-h-7 pr-1.5 flex-row items-center gap-0' : 'min-h-10 pr-2.5 flex-row items-center gap-0.5'} style={{ paddingLeft: (compact ? 8 : desktop ? 6 : 16) + (fileRow()?.depth ?? 0) * (desktop || compact ? 12 : 14) }}>
          <Button testID={`changes-${item().staged ? 'staged' : 'working'}-${file()?.path ?? ''}`} hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} class={compact ? 'flex-1 min-w-0 h-7 pr-1 rounded flex-row items-center gap-1.5 disabled:opacity-40' : desktop ? 'flex-1 min-w-0 min-h-7 px-1 rounded-md flex-row items-center gap-1.5 disabled:opacity-40' : `flex-1 min-h-10 -ml-1.5 px-1.5 rounded-lg flex-row items-center gap-2 ${mobilePressClass('row')} disabled:opacity-40`} disabled={status().pending} onPress={() => { if (!file()) return; if (props.onSelectFile) props.onSelectFile(file()!.path, item().staged); else void reader.select(file()!.path, item().staged); }}><NativeFileTypeIcon path={file()?.path ?? ''} size={compact ? 13 : desktop ? 14 : 15} /><Text class="w-3.5 shrink-0 text-center text-xs font-mono font-medium" style={{ color: gitStatusColor(statusCode()) }}>{statusCode()}</Text><Text class={desktop || compact ? 'flex-1 text-xs' : 'flex-1 text-sm'} style={{ color: token('foreground'), numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{ui.tree() ? (file()?.path.split('/').pop() ?? '') : (file()?.path ?? '')}</Text><If when={(stats()?.insertions ?? 0) > 0}><Text class="shrink-0 text-xs font-mono" style={{ color: token('success'), fontVariant: ['tabular-nums'] }}>+{stats()?.insertions}</Text></If><If when={(stats()?.deletions ?? 0) > 0}><Text class="shrink-0 text-xs font-mono" style={{ color: token('destructive'), fontVariant: ['tabular-nums'] }}>−{stats()?.deletions}</Text></If></Button>
          <If when={!item().staged}>{iconBtn({ compact, testID: () => `changes-revert-${file()?.path ?? ''}`, icon: 'arrow-go-back', label: () => t('gitView.changes.revertFileAria', { path: file()?.path ?? '' }), disabled, onPress: () => { if (file()) void revert([file()!.path]); } })}</If>
          {iconBtn({ compact, testID: () => `changes-${item().staged ? 'unstage' : 'stage'}-${file()?.path ?? ''}`, icon: () => item().staged ? 'subtract' : 'add', label: () => t(item().staged ? 'gitView.changes.unstageFileAria' : 'gitView.changes.stageFileAria', { path: file()?.path ?? '' }), disabled, onPress: () => { if (file()) void moveFiles([file()!.path], item().staged); } })}
        </View></If>
      </View>;
    }}</List>
    <If when={compact && !deferred() && !state().loading && !state().error && state().snapshot !== null && groups().length === 0}>
      <View class={hideCleanIllustration() ? 'shrink-0' : 'flex-1'}>
        <View testID="changes-compact-clean-header" class="h-7 px-2 flex-row items-center gap-0">
          <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
            <Text class="text-xs font-semibold" style={{ color: token('foreground'), numberOfLines: 1 }}>{t('gitView.changes.title')}</Text>
            <Text class="text-xs font-mono" style={{ color: token('muted-foreground'), fontVariant: ['tabular-nums'] }}>0</Text>
            <If when={hideCleanIllustration()}>
              <Text testID="changes-clean-inline" class="flex-1 text-xs" style={{ color: token('muted-foreground'), numberOfLines: 1, textOverflow: 'ellipsis' }}>· {t('gitView.empty.cleanTitle')}</Text>
            </If>
          </View>
          <If when={showSync()}><Button testID="changes-sync" class="h-6 px-1.5 flex-row items-center gap-0.5 rounded disabled:opacity-40" hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} hitSlop={2} disabled={disabled() || dirtyBehind() || !!ui.remoteError()} accessibilityLabel={syncLabel()} onPress={() => { void actions.sync(); }}><View class={spin(status().pending)}><Icon name={status().pending ? 'loader-4' : 'arrow-left-right'} size={13} color={token('muted-foreground')} /></View><If when={(snapshot()?.ahead ?? 0) > 0}><Text class="text-xs font-mono" style={{ color: token('foreground'), fontVariant: ['tabular-nums'] }}>↑{snapshot()?.ahead}</Text></If><If when={(snapshot()?.behind ?? 0) > 0}><Text class="text-xs font-mono" style={{ color: token('foreground'), fontVariant: ['tabular-nums'] }}>↓{snapshot()?.behind}</Text></If></Button></If>
          <Button testID="changes-refresh" class={iconAction(true)} hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} hitSlop={2} disabled={state().loading || status().pending} accessibilityLabel={t('mobile.files.refreshAria')} onPress={() => { void reader.refresh(); void refreshRemotes(); }}><View class={spin(state().loading)}><Icon name={state().loading ? 'loader-4' : 'refresh'} size={14} color={token('muted-foreground')} /></View></Button>
        </View>
        <If when={!hideCleanIllustration()}>
          <DesktopGitCleanEmpty
            testID="changes-clean-empty"
            artworkTestID="changes-clean-empty-artwork"
            compact
            palette={desktop
              ? desktopPalette()
              : {
                  foreground: String(token('foreground')),
                  mutedForeground: String(token('muted-foreground')),
                  card: String(token('card')),
                  border: String(token('border')),
                  success: String(token('success')),
                }}
          />
        </If>
      </View>
    </If>
    <If when={!compact && !deferred() && !state().loading && !state().error && state().snapshot !== null && groups().length === 0}>
      <DesktopGitCleanEmpty
        testID="changes-clean-empty"
        artworkTestID="changes-clean-empty-artwork"
        palette={desktop
          ? desktopPalette()
          : {
              foreground: String(token('foreground')),
              mutedForeground: String(token('muted-foreground')),
              card: String(token('card')),
              border: String(token('border')),
              success: String(token('success')),
            }}
      />
    </If>
    <If when={desktop && groups().length > 0}>
      <View
        testID="changes-commit-dock"
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: 0,
          zIndex: 10,
          paddingHorizontal: 8,
          paddingTop: 8,
          paddingBottom: Math.max(8, Math.min(props.bottomInset || 8, 10)),
          pointerEvents: 'box-none',
        }}
        onLayout={e => {
          const h = Math.ceil(e.bounds.size.height);
          if (h > 0 && Math.abs(h - untracked(ui.commitDockHeight)) > 1) setUi('commitDockHeight', h);
        }}
      >
        <View
          testID="changes-commit-scrim"
          accessible={false}
          accessibilityElementsHidden
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: -14,
            bottom: 0,
            pointerEvents: 'none',
            backgroundImage: desktopCommitScrimGradient(effectiveCommitDockHeight()),
          }}
        />
        <If when={commitCollapsed()}>
          <Button
            testID="changes-commit-collapsed-bar"
            accessibilityLabel={t('gitView.commit.title')}
            style={{
              ...desktopGlassComposerStyle(12),
              height: 34,
              paddingHorizontal: 10,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
            }}
            hoverStyle={desktopGlassPillHoverStyle()}
            activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
            onPress={() => { setUi('manualCommitExpanded', true); props.onExpandCommit?.(); }}
          >
            <Icon name="git-commit" size={13} color={desktopPalette().mutedForeground} />
            <Text style={{ fontSize: 12, fontWeight: '600', color: desktopPalette().foreground, letterSpacing: -0.1 }}>{t('gitView.commit.title')}</Text>
            <If when={stagedCount() === 0}>
              <Text style={{ flex: 1, fontSize: 11, color: desktopColorWithAlpha(desktopPalette().mutedForeground, 0.85), numberOfLines: 1, textOverflow: 'ellipsis' }}>{t('gitView.commit.stageFilesHint')}</Text>
            </If>
            <If when={stagedCount() > 0}>
              <View style={{ flex: 1 }} />
              <View
                testID="changes-staged-badge"
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  height: 18,
                  paddingHorizontal: 6,
                  borderRadius: 999,
                  backgroundColor: desktopGlassInsetFill(),
                }}
              >
                <View style={{ width: 5, height: 5, borderRadius: 999, backgroundColor: desktopPalette().success }} />
                <Text style={{ fontSize: 10.5, fontWeight: '600', color: desktopPalette().mutedForeground, fontVariant: ['tabular-nums'] }}>{stagedCount()}</Text>
              </View>
            </If>
            <Icon name="arrow-up-s" size={13} color={desktopPalette().mutedForeground} />
          </Button>
        </If>
        <If when={!commitCollapsed()}>
        <View testID="changes-commit-card" style={desktopCommitCardStyle(ui.commitFocused())}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 2 }}>
            <Text style={{ fontSize: 12, fontWeight: '600', color: desktopPalette().foreground, letterSpacing: -0.1 }}>{t('gitView.commit.title')}</Text>
            <If when={stagedCount() === 0}>
              <Text style={{ flex: 1, fontSize: 11, color: desktopColorWithAlpha(desktopPalette().mutedForeground, 0.85), numberOfLines: 1, textOverflow: 'ellipsis' }}>{t('gitView.commit.stageFilesHint')}</Text>
            </If>
            <If when={stagedCount() > 0}>
              <View style={{ flex: 1 }} />
              <View
                testID="changes-staged-badge"
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  height: 18,
                  paddingHorizontal: 6,
                  borderRadius: 999,
                  backgroundColor: desktopGlassInsetFill(),
                }}
              >
                <View style={{ width: 5, height: 5, borderRadius: 999, backgroundColor: desktopPalette().success }} />
                <Text style={{ fontSize: 10.5, fontWeight: '600', color: desktopPalette().mutedForeground, fontVariant: ['tabular-nums'] }}>{stagedCount()}</Text>
              </View>
            </If>
            <If when={isShortMultiPane()}>
              <Button
                testID="changes-commit-collapse"
                class={iconAction(true)}
                hoverStyle={{ backgroundColor: token('accent') }}
                activeStyle={{ backgroundColor: token('accent') }}
                hitSlop={2}
                accessibilityLabel={t('gitView.common.close')}
                onPress={() => setUi('manualCommitExpanded', false)}
              >
                <Icon name="arrow-down-s" size={13} color={desktopPalette().mutedForeground} />
              </Button>
            </If>
          </View>
          <If when={generated().highlights.length > 0}>
            <View testID="changes-highlights" style={desktopCommitHighlightsStyle()}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Text style={{ flex: 1, fontSize: 11, color: desktopPalette().mutedForeground }}>{t('gitView.commit.aiHighlights.title')}</Text>
                {iconBtn({ testID: 'changes-insert-highlights', icon: 'arrow-down', label: t('gitView.commit.aiHighlights.insertAria'), disabled: () => generated().pending || status().pending, onPress: generation.insertHighlights })}
              </View>
              <Each of={generated().highlights}>{h => <Text style={{ fontSize: 11.5, lineHeight: 16, color: desktopPalette().foreground }}>{h()}</Text>}</Each>
            </View>
          </If>
          <Input
            testID="changes-commit-message"
            multiline
            value={message()}
            placeholder={t('gitView.commit.messagePlaceholder')}
            accessibilityLabel={t('gitView.commit.messagePlaceholder')}
            disabled={status().pending}
            style={desktopCommitInputStyle(ui.commitFocused())}
            onFocus={() => setUi('commitFocused', true)}
            onBlur={() => setUi('commitFocused', false)}
            onChange={e => generation.edit(e.value)}
          />
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingTop: 1 }}>
            <Button
              testID="changes-generate"
              disabled={disabled() || stagedCount() === 0}
              accessibilityLabel={t('gitView.commit.generateAria')}
              style={desktopCommitGenerateStyle(!disabled() && stagedCount() > 0)}
              hoverStyle={!disabled() && stagedCount() > 0 ? desktopGlassPillHoverStyle() : undefined}
              activeStyle={!disabled() && stagedCount() > 0 ? DESKTOP_GLASS_PILL_ACTIVE_STYLE : undefined}
              onPress={() => { void generation.generate(); }}
            >
              <View class={spin(generated().pending)}>
                <Icon
                  name={generated().pending ? 'loader-4' : 'ai-generate-2'}
                  size={13}
                  color={!disabled() && stagedCount() > 0 ? desktopPalette().foreground : desktopPalette().mutedForeground}
                />
              </View>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '500',
                  color: !disabled() && stagedCount() > 0 ? desktopPalette().foreground : desktopPalette().mutedForeground,
                  numberOfLines: 1,
                }}
              >
                {t('gitView.commit.generate')}
              </Text>
            </Button>
            <View style={{ flex: 1, minWidth: 4 }} />
            <Button
              testID="changes-commit"
              disabled={disabled() || stagedCount() === 0 || !message().trim()}
              style={desktopCommitPrimaryStyle(!disabled() && stagedCount() > 0 && !!message().trim())}
              hoverStyle={!disabled() && stagedCount() > 0 && !!message().trim() ? desktopButtonHoverStyle('solid') : undefined}
              activeStyle={!disabled() && stagedCount() > 0 && !!message().trim() ? DESKTOP_GLASS_PILL_ACTIVE_STYLE : undefined}
              onPress={() => { void commit(false); }}
            >
              <Icon
                name="git-commit"
                size={13}
                color={!disabled() && stagedCount() > 0 && !!message().trim() ? desktopPalette().foreground : desktopPalette().mutedForeground}
              />
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '500',
                  color: !disabled() && stagedCount() > 0 && !!message().trim() ? desktopPalette().foreground : desktopPalette().mutedForeground,
                  numberOfLines: 1,
                }}
              >
                {t('gitView.commit.commit')}
              </Text>
            </Button>
            <Button
              testID="changes-commit-sync"
              disabled={disabled() || stagedCount() === 0 || !message().trim()}
              accessibilityLabel={t('gitView.commit.pushAria')}
              style={desktopCommitPushStyle(!disabled() && stagedCount() > 0 && !!message().trim())}
              hoverStyle={!disabled() && stagedCount() > 0 && !!message().trim() ? desktopSendButtonHoverStyle() : undefined}
              activeStyle={!disabled() && stagedCount() > 0 && !!message().trim() ? DESKTOP_SEND_ACTIVE_STYLE : undefined}
              onMouseEnter={() => { if (!disabled() && stagedCount() > 0 && !!message().trim()) setUi('pushHovered', true); }}
              onMouseLeave={() => setUi('pushHovered', false)}
              onPress={() => { void commit(true); }}
            >
              <View
                style={{
                  pointerEvents: 'none',
                  transform: [{ translateY: ui.pushHovered() && !disabled() && stagedCount() > 0 && !!message().trim() && !reduceMotion() ? -1 : 0 }],
                  ...desktopSpringTransition(),
                }}
              >
                <Icon
                  name="arrow-up"
                  size={14}
                  color={!disabled() && stagedCount() > 0 && !!message().trim() ? desktopPalette().background : desktopPalette().mutedForeground}
                />
              </View>
            </Button>
          </View>
        </View>
        </If>
      </View>
    </If>
    <If when={!desktop && groups().length > 0}><View class="px-4 pt-3 gap-2.5" style={{ borderTopWidth: 0.5, borderTopColor: hairline(), paddingBottom: 12 + props.bottomInset }}>
      <View class="flex-row items-center gap-2"><Text class="text-xs font-semibold" style={{ color: token('foreground') }}>{t('gitView.commit.title')}</Text><If when={stagedCount() === 0}><Text class="flex-1 text-xs" style={{ color: token('muted-foreground'), numberOfLines: 1 }}>{t('gitView.commit.stageFilesHint')}</Text></If></View>
      <If when={generated().highlights.length > 0}><View testID="changes-highlights" class="rounded-xl px-3 py-2 gap-1.5" style={{ borderWidth: 0.5, borderColor: hairline() }}><View class="flex-row items-center gap-2"><Text class="flex-1 text-xs" style={{ color: token('muted-foreground') }}>{t('gitView.commit.aiHighlights.title')}</Text>{iconBtn({ testID: 'changes-insert-highlights', icon: 'arrow-down', label: t('gitView.commit.aiHighlights.insertAria'), disabled: () => generated().pending || status().pending, onPress: generation.insertHighlights })}</View><Each of={generated().highlights}>{h => <Text class="text-sm" style={{ color: token('foreground') }}>{h()}</Text>}</Each></View></If>
      <Input testID="changes-commit-message" multiline value={message()} placeholder={t('gitView.commit.messagePlaceholder')} accessibilityLabel={t('gitView.commit.messagePlaceholder')} disabled={status().pending} class="rounded-xl px-3 py-2.5 text-sm android:placeholder:text-foreground/70 min-h-[44px] max-h-28" style={{ color: token('foreground'), backgroundColor: token('card'), borderWidth: 0.5, borderColor: hairline() }} onChange={e => generation.edit(e.value)} />
      <View class="flex-row items-center gap-2">
        <Button testID="changes-generate" class={commitAction()} style={{ backgroundColor: token('secondary') }} hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} disabled={disabled() || stagedCount() === 0} accessibilityLabel={t('gitView.commit.generateAria')} onPress={() => { void generation.generate(); }}><View class={spin(generated().pending)}><Icon name={generated().pending ? 'loader-4' : 'ai-generate-2'} size={15} /></View><Text class="text-sm font-medium" style={{ color: token('foreground') }}>{t('gitView.commit.generate')}</Text></Button>
        <View class="flex-1" />
        <Button testID="changes-commit" class={commitAction()} style={{ backgroundColor: token('secondary') }} hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} disabled={disabled() || stagedCount() === 0 || !message().trim()} onPress={() => { void commit(false); }}><Icon name="git-commit" size={15} /><Text class="text-sm font-medium" style={{ color: token('foreground') }}>{t('gitView.commit.commit')}</Text></Button>
        <Button testID="changes-commit-sync" class="size-10 shrink-0 items-center justify-center rounded-xl active:opacity-80 disabled:opacity-40" style={{ backgroundColor: token('primary') }} disabled={disabled() || stagedCount() === 0 || !message().trim()} accessibilityLabel={t('gitView.commit.pushAria')} onPress={() => { void commit(true); }}><Icon name="arrow-up" size={16} color={token('primary-foreground')} /></Button>
      </View>
    </View></If>
  </View>;
}
