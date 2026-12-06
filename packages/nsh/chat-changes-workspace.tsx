import { cleanup, computed, lifecycle, reduceMotion, signal, Storage, Text, token, untracked, View, List } from 'nsh';
import { Button, Input } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { NativeToast, type ToastMessage } from './error-notice';
import { buildChangesTree, flattenChangesTree, type ChangesTreeDirectoryNode, type FlattenedTreeRow } from './chat-changes-tree.js';
import { t } from './i18n';
import { Icon } from './Icon';
import { NativeFileTypeIcon } from './file-type-icon';
import { nativeAgentPaletteTokens } from './appearance';
import { app, captureHostRequest } from './state';
import { bindRemoteRequest } from './runtime';
import { changeGroups, type ChangesReader } from './chat-changes-model';
import { changesWriteJournal, createChangesActions } from './chat-changes-actions';
import { createChangesGeneration, type createChangesDraft, type ChangesGenerationContext } from './chat-changes-generation';

type Owner = { reader: ChangesReader; state: () => ReturnType<ChangesReader['state']>; draft: ReturnType<typeof createChangesDraft> };
type PanelRow = { key: string; staged: boolean; kind: 'header'; count: number; paths: string[] } | { key: string; staged: boolean; kind: 'entry'; row: FlattenedTreeRow };
const iconAction = 'size-8 shrink-0 items-center justify-center rounded-lg active:bg-accent disabled:opacity-40';
const action = 'h-10 px-4 flex-row items-center justify-center gap-2 rounded-xl bg-secondary active:bg-accent disabled:opacity-40';
const commitAction = 'h-10 px-3.5 flex-row items-center justify-center gap-1.5 rounded-xl bg-secondary active:bg-accent disabled:opacity-40';
const commitPushAction = 'size-10 shrink-0 items-center justify-center rounded-xl bg-primary active:opacity-80 disabled:opacity-40';
const hairlineColor = () => `color-mix(in srgb, ${token('foreground')} 8%, transparent)`;
function gitStatusColor(code: string) {
  const symbol = code.trim().charAt(0).toUpperCase();
  if (symbol === 'A') return String(token('success'));
  if (symbol === 'D') return String(token('destructive'));
  if (symbol === 'M') return nativeAgentPaletteTokens()['--status-warning'] ?? String(token('muted-foreground'));
  if (symbol === '?' || symbol === 'R' || symbol === 'C') return nativeAgentPaletteTokens()['--status-info'] ?? String(token('muted-foreground'));
  return String(token('muted-foreground'));
}

export function NativeWorkspaceChanges(props: { owner: Owner; active?: boolean; bottomInset: number; generationContext?: ChangesGenerationContext }) {
  const { reader, state } = props.owner;
  const remote = reader.source.remote;
  const request = remote ? bindRemoteRequest(app.runtimeScope(), remote) : captureHostRequest();
  const version = signal(0), tree = signal(true), collapsed = signal(new Set<string>()), collapsedGroups = signal(new Set<boolean>()), deferredLoaded = signal(false), remotes = signal<string[] | null>(null), remoteError = signal('');
  let alive = true, remoteSerial = 0;
  const current = () => alive && props.active !== false && reader.current();
  const changed = () => untracked(() => version.set(version() + 1));
  const hostID = app.runtimeScope()?.hostID ?? '';
  const journal = changesWriteJournal(remote ? JSON.stringify([hostID, remote.hubId, remote.hostId, remote.instanceId]) : hostID, reader.source.directory, Storage);
  const actions = createChangesActions(reader, request, current, changed, journal);
  const generation = createChangesGeneration(reader, request, current, changed, () => props.generationContext ?? {}, props.owner.draft);
  const generated = () => { version(); return generation.state(); };
  const message = () => generated().message;
  const status = () => { version(); state().statusAuthorityRevision; return actions.state(); };
  async function refreshRemotes() {
    if (!current()) return;
    const serial = ++remoteSerial;
    try {
      const value = await request(`/api/git/remotes?directory=${encodeURIComponent(reader.source.directory)}`);
      if (!current() || serial !== remoteSerial) return;
      if (!Array.isArray(value) || value.some(item => !item || typeof item !== 'object' || typeof item.name !== 'string')) throw new Error('Invalid Git remotes');
      remotes.set(value.map(item => String(item.name)).filter(Boolean)); remoteError.set('');
    } catch (cause) { if (current() && serial === remoteSerial) remoteError.set(cause instanceof Error ? cause.message : String(cause)); }
  }
  void refreshRemotes();
  cleanup(() => { alive = false; actions.cancel(); generation.cancel(); });
  const snapshot = computed(() => state().snapshot);
  const deferred = () => snapshot()?.oversized === true && !deferredLoaded();
  const deferredCounts = computed(() => {
    let staged = 0, working = 0;
    if (deferred()) for (const file of snapshot()?.files ?? []) { if (file.index.trim() && file.index.trim() !== '?') staged++; if (file.working_dir.trim() || file.index.trim() === '?') working++; }
    return { staged, working };
  });
  const groups = computed(() => deferred() ? [] : changeGroups(snapshot()));
  const paths = computed(() => [...new Set(groups().flatMap(group => group.files.map(file => file.path)))]);
  const stagedCount = computed(() => groups().find(group => group.staged)?.files.length ?? 0);
  const disabled = () => status().pending || status().unknown || status().needsRefresh || generated().pending || state().loading || !!state().error || !state().snapshot;
  const trees = computed(() => groups().map(group => ({ ...group, tree: buildChangesTree(group.files) })));
  const directoryKeys = computed(() => new Map(trees().map(group => {
    const keys: string[] = [], prefix = group.staged ? 'staged:' : 'working:';
    const visit = (node: ChangesTreeDirectoryNode) => { for (const directory of node.children.values()) { keys.push(prefix + directory.path); visit(directory); } };
    visit(group.tree); return [group.staged, keys] as const;
  })));
  const allDirectoriesExpanded = (staged: boolean) => (directoryKeys().get(staged) ?? []).every(key => !collapsed().has(key));
  function toggleDirectories(staged: boolean) {
    const next = new Set(collapsed()), collapse = allDirectoriesExpanded(staged);
    for (const key of directoryKeys().get(staged) ?? []) { if (collapse) next.add(key); else next.delete(key); }
    collapsed.set(next);
  }
  const rows = computed(() => {
    const result: PanelRow[] = [];
    for (const group of trees()) {
      const groupKey = group.staged ? 'staged' : 'working';
      result.push({ key: groupKey, staged: group.staged, kind: 'header', count: group.files.length, paths: group.files.map(file => file.path) });
      if (collapsedGroups().has(group.staged)) continue;
      const expanded = new Set<string>();
      const visit = (node: ChangesTreeDirectoryNode) => { for (const directory of node.children.values()) { if (!collapsed().has(groupKey + ':' + directory.path)) expanded.add(directory.path); visit(directory); } };
      visit(group.tree);
      const entries: FlattenedTreeRow[] = tree() ? flattenChangesTree(group.tree, expanded) : group.files.map(file => ({ key: file.path, kind: 'file', depth: 0, file }));
      for (const row of entries) result.push({ key: groupKey + ':' + row.key, staged: group.staged, kind: 'entry', row });
    }
    return result;
  });
  function toggleGroup(staged: boolean) { const next = new Set(collapsedGroups()); if (next.has(staged)) next.delete(staged); else next.add(staged); collapsedGroups.set(next); }
  function toggleDirectory(staged: boolean, path: string) { const key = (staged ? 'staged' : 'working') + ':' + path, next = new Set(collapsed()); if (next.has(key)) next.delete(key); else next.add(key); collapsed.set(next); }
  async function revert(selected: string[], directory?: string) {
    if (disabled() || !current()) return;
    const count = selected.length;
    const result = await showNativeConfirm({ title: t(directory ? 'gitView.changes.revertDirectoryDialogTitle' : 'gitView.changes.revertAllDialogTitle'), description: directory ? t(count === 1 ? 'gitView.changes.revertDirectoryDescriptionSingle' : 'gitView.changes.revertDirectoryDescriptionPlural', { count, path: directory }) : t(count === 1 ? 'gitView.changes.revertAllDescriptionSingle' : 'gitView.changes.revertAllDescriptionPlural', { count }), actions: [
      { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' },
      { id: 'revert', label: t('gitView.changes.revertAll'), role: 'destructive' },
    ] });
    if (current() && result.action === 'revert') await actions.revert(selected, true);
  }
  async function commit(pushAfter: boolean) {
    const draft = message();
    await actions.commit(draft, pushAfter);
    // A sync failure must never invite re-committing a confirmed successful commit.
    if (current() && actions.state().committed && message() === draft) generation.clear();
  }
  const actionError = () => t(status().error === 'mobile.changes.noRemote' ? 'mobile.changes.noRemote' : status().error === 'gitView.toast.commitOrStashBeforeSync' ? 'gitView.toast.commitOrStashBeforeSync' : 'native.feedback.operation');
  const workspaceNotice = (): ToastMessage | null => {
    if (status().unknown) return { kind: 'warning', title: t('chat.questionDelegate.uncertain') };
    if (status().error) return { kind: 'error', title: actionError() };
    if (generated().error) return { kind: 'error', title: t('gitView.toast.generateCommitMessageFailed') };
    if (state().error || remoteError()) return { kind: 'error', title: t('gitView.toast.refreshRepositoryFailed') };
    return null;
  };
  const dirtyBehind = () => (snapshot()?.behind ?? 0) > 0 && (snapshot()?.files.length ?? 0) > 0;
  const showSync = () => (remotes()?.length ?? 0) > 0 && ((snapshot()?.ahead ?? 0) > 0 || (snapshot()?.behind ?? 0) > 0);
  const syncLabel = () => dirtyBehind() ? t('gitView.sync.commitOrStashTooltip') : !remotes()?.length ? t('gitView.sync.noRemoteTooltip') : (snapshot()?.ahead ?? 0) > 0 || (snapshot()?.behind ?? 0) > 0 ? t('gitView.sync.syncChangesTooltip', { ahead: snapshot()?.ahead ?? 0, behind: snapshot()?.behind ?? 0 }) : t('gitView.sync.syncChanges');
  return <View class="flex-1">
    <NativeToast testID="changes-workspace-error" active={props.active !== false} message={workspaceNotice()} />
    <View class="px-4 pb-1.5 gap-2">
      <View class="min-h-8 flex-row items-center gap-1.5">
        <Icon name="git-branch" size={14} color={token('muted-foreground')} />
        <Text class="flex-1 text-xs font-medium text-muted-foreground" style={{ numberOfLines: 1 }}>{state().snapshot?.current || reader.source.directory}</Text>
        <If when={showSync()}>
          <Button testID="changes-sync" class="h-7 px-2 flex-row items-center gap-1 rounded-full bg-secondary active:bg-accent disabled:opacity-40" hitSlop={4} disabled={disabled() || dirtyBehind() || !!remoteError()} accessibilityLabel={syncLabel()} onPress={() => { void actions.sync(); }}>
            <View class={status().pending && props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}>
              <Icon name={status().pending ? 'loader-4' : 'arrow-left-right'} size={13} color={token('muted-foreground')} />
            </View>
            <If when={(snapshot()?.ahead ?? 0) > 0}><Text class="text-xs font-mono text-foreground">↑{snapshot()?.ahead}</Text></If>
            <If when={(snapshot()?.behind ?? 0) > 0}><Text class="text-xs font-mono text-foreground">↓{snapshot()?.behind}</Text></If>
          </Button>
        </If>
        <Button testID="changes-refresh" class={`${iconAction} -mr-1.5`} hitSlop={4} disabled={state().loading || status().pending} accessibilityLabel={t('mobile.files.refreshAria')} onPress={() => { void reader.refresh(); void refreshRemotes(); }}>
          <View class={state().loading && props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}>
            <Icon name={state().loading ? 'loader-4' : 'refresh'} size={16} color={token('muted-foreground')} />
          </View>
        </Button>
      </View>
      <If when={status().failedPaths.length > 0}><Button testID="changes-retry-failed" class={action} disabled={disabled()} onPress={() => { void revert(status().failedPaths); }}><Text class="text-sm font-medium text-foreground">{t('diffView.actions.retry')}</Text></Button></If>
    </View>
    <If when={deferred()}><View testID="changes-deferred" class="flex-1 px-6 gap-3 items-center justify-center"><Text class="text-sm text-muted-foreground">{t('gitView.changes.deferredStagedCount', { count: deferredCounts().staged })} · {t('gitView.changes.deferredUnstagedCount', { count: deferredCounts().working })}</Text><Text class="text-sm text-muted-foreground">{t('gitView.changes.deferredHint')}</Text><Button testID="changes-load-deferred" class={action} onPress={() => deferredLoaded.set(true)}><Text class="text-sm font-medium text-foreground">{t('gitView.changes.deferredLoadAction')}</Text></Button></View></If>
    <If when={state().gitRepository === false}><View testID="changes-not-repository" class="flex-1 px-6 gap-2 items-center justify-center"><Icon name="git-branch" size={24} color={token('muted-foreground')} /><Text class="text-sm font-semibold text-foreground">{t('gitView.empty.notGitRepository')}</Text><Text class="text-sm text-muted-foreground">{t('gitView.empty.notGitRepositoryDescription')}</Text></View></If>
    <List testID="changes-workspace-list" class="flex-1" style={{ display: deferred() || state().gitRepository === false ? 'none' : 'flex' }} each={rows()} keyExtractor={row => row.key}>{item => <View>
      {item().kind === 'header' ? (() => {
        const group = item(); if (group.kind !== 'header') return null;
        const isFirstGroup = groups()[0]?.staged === group.staged;
        const hasDirectories = (directoryKeys().get(group.staged)?.length ?? 0) > 0;
        return <View class={`min-h-9 pl-4 pr-2.5 flex-row items-center gap-0.5${isFirstGroup ? '' : ' mt-2'}`}>
          <Button testID={`changes-group-${group.staged ? 'staged' : 'working'}`} class="flex-1 min-h-9 flex-row items-center gap-1.5" onPress={() => toggleGroup(group.staged)}>
            <Text class="text-xs font-semibold text-muted-foreground">{t(group.staged ? 'gitView.changes.stagedTitle' : 'gitView.changes.title')}</Text>
            <Text class="text-xs font-mono text-muted-foreground">{group.count}</Text>
            <Icon name={collapsedGroups().has(group.staged) ? 'arrow-right-s' : 'arrow-down-s'} size={14} color={token('muted-foreground')} />
          </Button>
          <If when={tree() && hasDirectories}><Button testID={`changes-collapse-directories-${group.staged}`} class={iconAction} hitSlop={4} accessibilityLabel={t(allDirectoriesExpanded(group.staged) ? 'diffView.actions.collapseAll' : 'diffView.actions.expandAll')} onPress={() => toggleDirectories(group.staged)}><Icon name={allDirectoriesExpanded(group.staged) ? 'contract-up-down' : 'expand-up-down'} size={15} color={token('muted-foreground')} /></Button></If>
          <Button testID="changes-view-mode" class={iconAction} hitSlop={4} accessibilityLabel={t(tree() ? 'settings.yuri.git.option.flatList' : 'settings.yuri.git.option.treeView')} onPress={() => tree.set(!tree())}><Icon name={tree() ? 'node-tree' : 'list-unordered'} size={15} color={token('muted-foreground')} /></Button>
          <If when={isFirstGroup}><Button testID="changes-revert-all" class={iconAction} hitSlop={4} disabled={disabled()} accessibilityLabel={t('gitView.changes.revertAll')} onPress={() => { void revert(paths()); }}><Icon name="arrow-go-back" size={15} color={token('muted-foreground')} /></Button></If>
          <Button testID={`changes-${group.staged ? 'unstage' : 'stage'}-all`} class={iconAction} hitSlop={4} disabled={disabled()} accessibilityLabel={t(group.staged ? 'gitView.changes.unstageAllAria' : 'gitView.changes.stageAllAria')} onPress={() => { void actions.move(group.paths, group.staged); }}><Icon name={group.staged ? 'subtract' : 'add'} size={15} color={token('muted-foreground')} /></Button>
        </View>;
      })() : (() => {
        const value = item(); if (value.kind !== 'entry') return null;
        const row = value.row;
        if (row.kind === 'directory') return <View class="min-h-9 pr-2.5 flex-row items-center gap-0.5" style={{ paddingLeft: 16 + row.depth * 14 }}>
          <Button testID={`changes-directory-${value.staged}-${row.directory.path}`} class="flex-1 min-h-9 -ml-1.5 px-1.5 rounded-lg flex-row items-center gap-2 active:bg-accent" accessibilityLabel={t(collapsed().has((value.staged ? 'staged' : 'working') + ':' + row.directory.path) ? 'gitView.changes.expandDirectoryAria' : 'gitView.changes.collapseDirectoryAria', { path: row.directory.path })} onPress={() => toggleDirectory(value.staged, row.directory.path)}>
            <Icon name={collapsed().has((value.staged ? 'staged' : 'working') + ':' + row.directory.path) ? 'folder-3-fill' : 'folder-open-fill'} size={15} color={token('muted-foreground')} />
            <Text class="flex-1 text-sm text-muted-foreground" style={{ numberOfLines: 1 }}>{row.directory.name}</Text>
            <Text class="shrink-0 text-xs font-mono text-muted-foreground">{row.directory.files.length}</Text>
          </Button>
          <If when={!value.staged}><Button class={iconAction} hitSlop={4} disabled={disabled()} accessibilityLabel={t('gitView.changes.revertDirectoryAria', { path: row.directory.path })} onPress={() => { void revert(row.directory.files.map(file => file.path), row.directory.path); }}><Icon name="arrow-go-back" size={15} color={token('muted-foreground')} /></Button></If>
          <Button class={iconAction} hitSlop={4} disabled={disabled()} accessibilityLabel={t(value.staged ? 'gitView.changes.unstageDirectoryAria' : 'gitView.changes.stageDirectoryAria', { path: row.directory.path })} onPress={() => { void actions.move(row.directory.files.map(file => file.path), value.staged); }}><Icon name={value.staged ? 'subtract' : 'add'} size={15} color={token('muted-foreground')} /></Button>
        </View>;
        const file = row.file, stats = state().snapshot?.diffStats?.[file.path];
        const statusCode = value.staged ? file.index : file.working_dir || file.index;
        return <View class="min-h-10 pr-2.5 flex-row items-center gap-0.5" style={{ paddingLeft: 16 + row.depth * 14 }}>
          <Button testID={`changes-${value.staged ? 'staged' : 'working'}-${file.path}`} class="flex-1 min-h-10 -ml-1.5 px-1.5 rounded-lg flex-row items-center gap-2 active:bg-accent disabled:opacity-40" disabled={status().pending} onPress={() => { void reader.select(file.path, value.staged); }}>
            <NativeFileTypeIcon path={file.path} size={15} />
            <Text class="w-3.5 shrink-0 text-center text-xs font-mono font-medium" style={{ color: gitStatusColor(statusCode) }}>{statusCode}</Text>
            <Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{tree() ? file.path.split('/').pop() : file.path}</Text>
            <If when={(stats?.insertions ?? 0) > 0}><Text class="shrink-0 text-xs font-mono text-success">+{stats?.insertions}</Text></If>
            <If when={(stats?.deletions ?? 0) > 0}><Text class="shrink-0 text-xs font-mono text-destructive">−{stats?.deletions}</Text></If>
          </Button>
          <If when={!value.staged}><Button testID={`changes-revert-${file.path}`} class={iconAction} hitSlop={4} disabled={disabled()} accessibilityLabel={t('gitView.changes.revertFileAria', { path: file.path })} onPress={() => { void revert([file.path]); }}><Icon name="arrow-go-back" size={15} color={token('muted-foreground')} /></Button></If>
          <Button testID={`changes-${value.staged ? 'unstage' : 'stage'}-${file.path}`} class={iconAction} hitSlop={4} disabled={disabled()} accessibilityLabel={t(value.staged ? 'gitView.changes.unstageFileAria' : 'gitView.changes.stageFileAria', { path: file.path })} onPress={() => { void actions.move([file.path], value.staged); }}><Icon name={value.staged ? 'subtract' : 'add'} size={15} color={token('muted-foreground')} /></Button>
        </View>;
      })()}
    </View>}</List>
    <If when={!deferred() && !state().loading && !state().error && state().snapshot !== null && groups().length === 0}><Text class="px-4 py-3 text-sm text-muted-foreground">{t('diffView.state.cleanWorkingTree')}</Text></If>
    <If when={groups().length > 0}><View class="px-4 pt-3 gap-2.5" style={{ borderTopWidth: 0.5, borderTopColor: hairlineColor(), paddingBottom: 12 + props.bottomInset }}>
      <View class="flex-row items-center gap-2"><Text class="text-xs font-semibold text-foreground">{t('gitView.commit.title')}</Text><If when={stagedCount() === 0}><Text class="flex-1 text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{t('gitView.commit.stageFilesHint')}</Text></If></View>
      <If when={generated().highlights.length > 0}><View testID="changes-highlights" class="rounded-xl px-3 py-2 gap-1.5" style={{ borderWidth: 0.5, borderColor: hairlineColor() }}><View class="flex-row items-center gap-2"><Text class="flex-1 text-xs text-muted-foreground">{t('gitView.commit.aiHighlights.title')}</Text><Button testID="changes-insert-highlights" class={iconAction} hitSlop={4} disabled={generated().pending || status().pending} accessibilityLabel={t('gitView.commit.aiHighlights.insertAria')} onPress={generation.insertHighlights}><Icon name="arrow-down" size={15} color={token('muted-foreground')} /></Button></View><Each of={generated().highlights}>{highlight => <Text class="text-sm text-foreground">{highlight()}</Text>}</Each></View></If>
      <Input testID="changes-commit-message" multiline value={message()} placeholder={t('gitView.commit.messagePlaceholder')} accessibilityLabel={t('gitView.commit.messagePlaceholder')} disabled={status().pending} class="bg-card rounded-xl px-3 py-2.5 text-sm text-foreground android:placeholder:text-foreground/70 min-h-[44px] max-h-28" style={{ borderWidth: 0.5, borderColor: hairlineColor() }} onChange={event => generation.edit(event.value)} />
      <View class="flex-row items-center gap-2">
        <Button testID="changes-generate" class={commitAction} disabled={disabled() || stagedCount() === 0} accessibilityLabel={t('gitView.commit.generateAria')} onPress={() => { void generation.generate(); }}>
          <View class={generated().pending && props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}>
            <Icon name={generated().pending ? 'loader-4' : 'ai-generate-2'} size={15} />
          </View>
          <Text class="text-sm font-medium text-foreground">{t('gitView.commit.generate')}</Text>
        </Button>
        <View class="flex-1" />
        <Button testID="changes-commit" class={commitAction} disabled={disabled() || stagedCount() === 0 || !message().trim()} onPress={() => { void commit(false); }}>
          <Icon name="git-commit" size={15} />
          <Text class="text-sm font-medium text-foreground">{t('gitView.commit.commit')}</Text>
        </Button>
        <Button testID="changes-commit-sync" class={commitPushAction} disabled={disabled() || stagedCount() === 0 || !message().trim()} accessibilityLabel={t('gitView.commit.pushAria')} onPress={() => { void commit(true); }}>
          <Icon name="arrow-up" size={16} color={token('primary-foreground')} />
        </Button>
      </View>
    </View></If>
  </View>;
}
