import { computed, effect, Keyboard, keyboardFrame, safeArea, Scroll, signal, Text, untracked, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { DEFAULT_BRANCH_RENDER_LIMIT, rankBranchesForQuery, type BranchRecencySource, type RankedBranchItem } from '../ui/src/lib/worktrees/branchSearch';
import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';
import { normalizeWorkspacePath } from '../ui/src/lib/workspacePaths';
import { sanitizeBranchNameInput, slugifyWorktreeName } from '../ui/src/lib/worktrees/worktreeNames';
import { nativeCatalogCache } from './catalog-cache';
import { NativeToast, type ToastMessage } from './error-notice';
import { Icon } from './Icon';
import { t } from './i18n';
import { list, record, text } from './model';
import { ModelPickerFooter } from './model-picker-footer';
import { NativeModelPickerHandle, type ModelPickerSheet } from './model-picker-presentation';
import type { NativeNewSessionOwner } from './new-session';
import { NativeNewSessionInputAX } from './new-session-native-owners';
import { NativeWorktreeFields } from './projects-worktree-fields';
import { createWorktreeForm, requestWorktree } from './projects-worktree-form';
import { query } from './runtime';
import { NativeSheetSearch } from './sheet-search';
import { app } from './state';

type Branches = { all: string[]; current: string; recency: Record<string, BranchRecencySource>; canCreateWithoutCheckout: boolean };
type Worktree = { path: string; branch: string; name: string };
const row = 'min-h-[54px] px-3 py-2 flex-row items-center gap-3 rounded-xl active:bg-accent disabled:opacity-40';
const card = 'bg-card rounded-2xl overflow-hidden p-1';
const field = 'min-h-12 rounded-xl bg-secondary px-3 text-foreground android:placeholder:text-foreground/70';

export function createDraftBranchCatalog(owner: NativeNewSessionOwner, root: string, active: () => boolean) {
  const key = (domain: 'branches' | 'worktrees' | 'remotes', directory: string) => JSON.stringify([owner.hostID, owner.generation, directory, domain]);
  const rootBranches = signal(nativeCatalogCache.peek<Branches>(key('branches', root)));
  const currentBranches = root === owner.directory ? rootBranches : signal(nativeCatalogCache.peek<Branches>(key('branches', owner.directory)));
  const worktrees = signal(nativeCatalogCache.peek<Worktree[]>(key('worktrees', root)));
  const remotes = signal(nativeCatalogCache.peek<string[]>(key('remotes', root)));
  const chipError = signal(false);
  const branch = () => currentBranches()?.current || (currentBranches()?.all.length ? t('gitView.branch.detachedHead') : '');

  async function loadBranches(operation: ReturnType<NativeNewSessionOwner['captureOperation']>, directory: string) {
    return nativeCatalogCache.refresh(key('branches', directory), async () => {
      const data = record(await operation.request(`/api/git/branches?${query(directory)}`));
      if (!Array.isArray(data.all) || !data.all.every(value => typeof value === 'string') || typeof data.current !== 'string') throw new Error('invalid-branch-catalog');
      const recency = Object.fromEntries(Object.entries(record(data.branches)).flatMap(([name, details]) => {
        const timestamp = record(details).lastUsedAt;
        return typeof timestamp === 'number' && timestamp > 0 ? [[name, { lastUsedAt: timestamp }]] : [];
      }));
      return { all: [...new Set(data.all.filter(value => value && !value.startsWith('-') && !/^remotes\/.+\/HEAD$/.test(value)))], current: data.current.trim(), recency,
        canCreateWithoutCheckout: data.supportsCreateWithoutCheckout === true };
    });
  }
  async function refreshCurrent() {
    const operation = owner.captureOperation();
    try {
      const value = await loadBranches(operation, owner.directory);
      if (operation.current() && active()) { currentBranches.set(value); chipError.set(false); }
    } catch (failure) {
      if (operation.current() && active()) chipError.set(true);
      throw failure;
    }
  }
  effect(() => {
    if (!root || !owner.directory || !active() || !owner.current()) return;
    untracked(() => { void refreshCurrent().catch(() => {}); });
  });
  async function refreshBranches() {
    const operation = owner.captureOperation();
    const paths = root === owner.directory ? [root] : [root, owner.directory];
    const results = await Promise.allSettled(paths.map(async directory => {
      const value = await loadBranches(operation, directory);
      if (!operation.current() || !active()) return;
      if (directory === root) rootBranches.set(value);
      if (directory === owner.directory) { currentBranches.set(value); chipError.set(false); }
    }));
    if (results.some(result => result.status === 'rejected')) throw new Error('branch-catalog-unavailable');
  }
  async function refreshWorktrees() {
    const operation = owner.captureOperation();
    const value = await nativeCatalogCache.refresh(key('worktrees', root), async () => {
      const data = await operation.request(`/api/git/worktrees?${query(root)}`);
      if (!Array.isArray(data)) throw new Error('invalid-worktree-catalog');
      return list(data).map(item => ({ path: normalizeWorkspacePath(text(item.path)), branch: text(item.branch).trim(), name: text(item.name) })).filter(item => !!item.path);
    });
    if (operation.current() && active()) worktrees.set(value);
  }
  async function refreshRemotes() {
    const operation = owner.captureOperation();
    const value = await nativeCatalogCache.refresh(key('remotes', root), async () => {
      const data = await operation.request(`/api/git/remotes?${query(root)}`);
      if (!Array.isArray(data)) throw new Error('invalid-remote-catalog');
      return [...new Set(list(data).map(item => text(item.name)).filter(name => name && !name.startsWith('-')))];
    });
    if (operation.current() && active()) remotes.set(value);
  }
  return { root, rootBranches, currentBranches, branch, chipError, worktrees, remotes, refreshBranches, refreshRemotes, refreshWorktrees };
}

export function NewSessionBranches(props: {
  owner: NativeNewSessionOwner; catalog: ReturnType<typeof createDraftBranchCatalog>; active: () => boolean;
  sheet: ModelPickerSheet; onChoose: (path: string) => void; close: () => void; onBusy: (busy: boolean) => void;
  onNotice: (message: ToastMessage) => void;
}) {
  const catalog = props.catalog, owner = props.owner;
  const search = signal(''), choice = signal<RankedBranchItem | null>(null), configured = signal(false);
  const createStep = signal<'name' | 'remote' | null>(null), newName = signal('');
  const loading = signal(true), failed = signal(false), remoteReady = signal(false);
  const acting = signal<'checkout' | 'worktree' | 'branch' | null>(null), notice = signal<ToastMessage | null>(null);
  const remoteNames = () => catalog.remotes() ?? [];
  const normalizedName = computed(() => sanitizeBranchNameInput(newName()));
  const selectedBranch = () => catalog.currentBranches()?.current ?? '';
  const canCreate = () => catalog.currentBranches()?.canCreateWithoutCheckout === true;
  const targets = computed(() => {
    const worktrees = catalog.worktrees() ?? [];
    const rootBranch = catalog.rootBranches()?.current;
    return [...(rootBranch ? [{ path: catalog.root, name: t('chat.chatInput.projectRoot'), branch: rootBranch }] : []), ...worktrees.filter(tree => tree.path !== catalog.root)];
  });
  const branchLists = computed(() => {
    const all = catalog.rootBranches()?.all ?? [];
    return { localBranches: all.filter(name => !name.startsWith('remotes/')), remoteBranches: all.filter(name => name.startsWith('remotes/')).map(name => name.slice(8)) };
  });
  const ranked = computed(() => rankBranchesForQuery({ ...branchLists(), query: search(), currentBranch: selectedBranch(), branchRecency: catalog.rootBranches()?.recency }));
  const visibleTargets = computed(() => {
    const term = search().trim();
    return term ? scoreByFuzzyQuery(targets(), term, item => [item.branch, item.name, item.path], { limit: DEFAULT_BRANCH_RENDER_LIMIT }).map(entry => entry.item) : targets().slice(0, DEFAULT_BRANCH_RENDER_LIMIT);
  });
  const byBranch = computed(() => new Map(targets().filter(tree => tree.branch).map(tree => [tree.branch, tree])));
  const unavailable = () => !props.active() || !!acting();
  async function load() {
    loading.set(true); failed.set(false); remoteReady.set(false);
    const reads = await Promise.allSettled([catalog.refreshBranches(), catalog.refreshWorktrees(), catalog.refreshRemotes()]);
    if (!props.active()) return;
    remoteReady.set(reads[2].status === 'fulfilled');
    failed.set(reads.some(result => result.status === 'rejected'));
    loading.set(false);
  }
  effect(() => { if (props.active()) untracked(() => { void load(); }); });

  function chooseTarget(path: string, branch?: string) {
    if (unavailable()) return;
    if (path === owner.directory) props.close();
    else {
      if (branch) props.onNotice({ title: t('chat.chatInput.branchSwitch.usingExistingWorktree', { branch }), kind: 'success' });
      props.onChoose(path);
    }
  }
  function chooseRef(branch: RankedBranchItem) {
    if (unavailable() || loading()) return;
    const localRef = branch.source === 'remote' ? branch.label.slice(branch.label.indexOf('/') + 1) : branch.label;
    if (branch.label === selectedBranch() || localRef === selectedBranch()) { props.close(); return; }
    const existing = byBranch().get(branch.label) ?? byBranch().get(localRef);
    if (existing) chooseTarget(existing.path, branch.label);
    else { Keyboard.dismiss(); notice.set(null); choice.set(branch); }
  }
  function runMutation<T>(action: NonNullable<ReturnType<typeof acting>>, work: (operation: ReturnType<NativeNewSessionOwner['captureOperation']>) => Promise<T>, onSuccess: (result: T) => void, onFailure: () => void) {
    if (unavailable()) return;
    return (async () => {
      const operation = owner.operation();
      acting.set(action); props.onBusy(true); notice.set(null);
      let resume: (() => void) | undefined;
      try {
        const captured = owner.captureOperation(), result = await work(captured);
        if (captured.current() && props.active()) resume = () => onSuccess(result);
      } catch { if (props.active() && operation?.current() && owner.operation() === operation) onFailure(); }
      finally { acting.set(null); props.onBusy(false); }
      resume?.();
    })();
  }
  function act(action: 'checkout' | 'worktree') {
    const branch = choice();
    if (!branch || loading() || action === 'worktree' && !catalog.worktrees()) return;
    void runMutation(action, async operation => {
      if (action === 'worktree') {
        return requestWorktree(operation, catalog.root, { mode: 'existing', branch: branch.label, folder: slugifyWorktreeName(branch.label) || 'worktree' });
      }
      if (branch.label !== selectedBranch()) {
        const result = record(await operation.request(`/api/git/checkout?${query(owner.directory)}`, 'POST', { branch: branch.label }));
        if (result.success !== true) throw new Error('checkout-failed');
        if (operation.current()) await catalog.refreshBranches().catch(() => {});
      }
    }, path => {
      if (path) { void catalog.refreshWorktrees().catch(() => {}); chooseTarget(normalizeWorkspacePath(path)); }
      else if (action === 'checkout') { props.onNotice({ title: t('gitView.toast.checkedOut', { name: branch.label }), kind: 'success' }); props.close(); }
    }, () => notice.set({ title: t(action === 'checkout' ? 'gitView.toast.checkoutFailed' : 'session.newWorktree.error.createWorktreeFailed', { name: branch.label }), kind: 'error' }));
  }
  function createBranch(remote?: string) {
    const name = normalizedName();
    const step = createStep();
    if (!step || !name || !canCreate() || !remoteReady() || unavailable()) return;
    if (step === 'name' && remoteNames().length > 1) { Keyboard.dismiss(); createStep.set('remote'); return; }
    if (step === 'remote' && (!remote || !remoteNames().includes(remote))) return;
    const upstream = remote ?? remoteNames()[0];
    Keyboard.dismiss();
    void runMutation('branch', async operation => {
      const result = record(await operation.request(`/api/git/branches?${query(owner.directory)}`, 'POST', { name, startPoint: selectedBranch() || 'HEAD', checkout: false }));
      if (result.success !== true) throw new Error('branch-create-failed');
      if (operation.current()) await catalog.refreshBranches().catch(() => {});
      return operation;
    }, operation => {
      createStep.set(null); newName.set(''); choice.set({ source: 'local', label: name, value: name });
      notice.set({ title: t('gitView.toast.createdBranch', { name }), kind: 'success' });
      if (!upstream) return;
      const publish = (message: ToastMessage) => { if (props.active() && operation.current()) notice.set(message); };
      void operation.request(`/api/git/push?${query(owner.directory)}`, 'POST', { remote: upstream, branch: name, options: ['--set-upstream'] }).then(result => {
        if (record(result).success !== true) throw new Error('upstream-push-failed');
        publish({ title: t('gitView.toast.upstreamSet', { branch: name, remote: upstream }), kind: 'success' });
      }).catch(() => publish({ title: t('gitView.toast.branchCreatedLocally'), kind: 'error' }));
    }, () => notice.set({ title: t('gitView.toast.createBranchFailed'), kind: 'error' }));
  }
  const section = (title: string) => <Text class="px-3 pt-2 pb-1 text-xs font-semibold text-muted-foreground">{title}</Text>;
  const branchRow = (item: RankedBranchItem) => {
    const selected = () => item.source === 'local' && item.label === selectedBranch();
    return <Button testID={`new-session-branch-${item.source}-${item.label}`} class={row} selected={selected()} disabled={unavailable() || loading()} onPress={() => chooseRef(item)}>
      <Icon name="git-branch" size={18} /><Text class="flex-1 min-w-0 text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{item.label}</Text>
      <If when={selected()} else={<If when={item.source === 'local' && byBranch().has(item.label)}><Text class="text-xs text-muted-foreground">{t('gitView.branch.worktreeBadge')}</Text></If>}>
        <Text class="text-xs text-primary">{t('gitView.branch.currentBadge')}</Text>
      </If>
    </Button>;
  };
  const header = (title: string, back: () => void) => <View class="flex-row items-center gap-2">
    <Button testID="new-session-branch-back" class="size-11 items-center justify-center rounded-xl active:bg-accent disabled:opacity-40" disabled={unavailable()} accessibilityLabel={t('header.actions.backAria')} onPress={back}><Icon name="arrow-left" size={18} /></Button>
    <Text class="flex-1 min-w-0 text-base font-semibold text-foreground" style={{ numberOfLines: 1 }}>{title}</Text>
  </View>;
  const actionIcon = (action: 'checkout' | 'worktree' | 'branch', icon: 'arrow-left-right' | 'git-branch' | 'add') =>
    <View class={acting() === action ? 'animate-spin' : ''}><Icon name={acting() === action ? 'loader-4' : icon} size={18} /></View>;
  return <View class="flex-1">
    <NativeModelPickerHandle sheet={props.sheet} />
    <NativeToast testID="new-session-branch-toast" message={notice()} active={props.active()} />
    <If when={configured()} else={<View class="flex-1 px-4 pt-3 gap-3">
    <If when={choice()} else={<>
      <NativeSheetSearch compact testID="new-session-branch-search" value={search()} readonly={unavailable()}
        accessibilityLabel={t('chat.chatInput.draftPicker.searchBranches')} placeholder={t('chat.chatInput.draftPicker.searchBranches')}
        registration={<NativeNewSessionInputAX field="branch" label={t('chat.chatInput.draftPicker.searchBranches')} />}
        onChange={event => { if (props.active()) search.set(event.value); }} onClear={() => search.set('')} />
      <If when={loading() && !catalog.rootBranches()}><View class="px-3 flex-row items-center gap-2"><View class="animate-spin"><Icon name="loader-4" size={16} /></View><Text class="text-sm text-muted-foreground">{t('common.loading')}</Text></View></If>
      <Scroll class="flex-1" keyboardShouldPersistTaps="handled" contentClass="pb-2" contentStyle={props.sheet.native ? { paddingBottom: 8 + props.sheet.clippedBottom() } : undefined}>
        <If when={ranked().matching.length || ranked().otherLocal.length || ranked().otherRemote.length || visibleTargets().length}><View class={card}>
          <If when={search().trim()} else={<>
            <If when={ranked().otherLocal.length}>{section(t('gitView.branch.localBranches'))}<Each of={ranked().otherLocal.slice(0, DEFAULT_BRANCH_RENDER_LIMIT)}>{label => branchRow({ label: label(), value: label(), source: 'local' })}</Each></If>
            <If when={ranked().otherRemote.length}>{section(t('gitView.branch.remoteBranches'))}<Each of={ranked().otherRemote.slice(0, DEFAULT_BRANCH_RENDER_LIMIT)}>{label => branchRow({ label: label(), value: `remotes/${label()}`, source: 'remote' })}</Each></If>
          </>}>
            <If when={ranked().matching.length}>{section(t('session.newWorktree.matchingBranches'))}<Each of={ranked().matching.slice(0, DEFAULT_BRANCH_RENDER_LIMIT)}>{item => branchRow(item())}</Each></If>
          </If>
          <If when={visibleTargets().length}>
            {section(t('chat.chatInput.worktrees'))}
            <Each of={visibleTargets()}>{item => <Button testID={`new-session-worktree-${item().path}`} class={`${row} min-h-[64px]`} selected={item().path === owner.directory}
              disabled={unavailable()} onPress={() => chooseTarget(item().path)}>
              <Icon name="folder" size={18} /><View class="flex-1 min-w-0 gap-1"><Text class="text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{item().branch || item().name || item().path}</Text><Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{item().name || item().path}</Text></View>
              <If when={item().path === owner.directory}><Text class="text-xs text-primary">{t('gitView.branch.currentBadge')}</Text></If>
            </Button>}</Each>
          </If>
        </View></If>
        <If when={!loading() && !failed() && !visibleTargets().length && (search().trim() ? !ranked().matching.length : !ranked().otherLocal.length && !ranked().otherRemote.length)}>
          <Text class="px-2 py-3 text-sm text-muted-foreground">{t('gitView.branch.empty')}</Text>
        </If>
      </Scroll>
      <ModelPickerFooter sheet={props.sheet} nativeClass="px-4 pt-3">{() => <View style={{ paddingBottom: 12 + (keyboardFrame().height > 0 ? 0 : safeArea().bottom) }}>
        <If when={createStep() === 'name'} else={<If when={createStep() === 'remote'} else={<View class={card}>
          <If when={canCreate()}><Button testID="new-session-branch-new" class={row} disabled={unavailable() || !remoteReady()} onPress={() => { if (!unavailable() && remoteReady()) { notice.set(null); createStep.set('name'); } }}>
            <Icon name="add" size={18} /><Text class="text-sm font-medium text-foreground">{t('gitView.branch.create')}</Text>
          </Button></If>
          <Button testID="new-session-branch-configure-worktree" class={row} disabled={unavailable()} onPress={() => { Keyboard.dismiss(); notice.set(null); configured.set(true); }}>
            <Icon name="git-branch" size={18} /><Text class="text-sm font-medium text-foreground">{t('chat.chatInput.branchSwitch.createWorktree')}</Text>
          </Button>
        </View>}>
          <View class={card}>
            {header(`${t('gitView.branch.pushToPrefix')} ${normalizedName()} ${t('gitView.branch.pushToSuffix')}`, () => createStep.set('name'))}
            <Scroll class="max-h-[176px]" keyboardShouldPersistTaps="handled"><Each of={remoteNames()}>{remote => <Button testID={`new-session-branch-remote-target-${remote()}`} class={row} disabled={unavailable()}
              onPress={() => createBranch(remote())}><Icon name="git-repository" size={18} /><Text class="flex-1 text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{remote()}</Text></Button>}</Each></Scroll>
          </View>
        </If>}>
          <View class="flex-row gap-2 items-center">
            <View class="flex-1 min-w-0"><Input testID="new-session-branch-name" class={field} value={newName()} onChange={event => newName.set(event.value)}
              autoFocus autoCapitalize="none" autoCorrect={false} readonly={unavailable()} submitBehavior="submit" onSubmit={() => createBranch()}
              placeholder={t('gitView.branch.newBranchPlaceholder')} accessibilityLabel={t('gitView.branch.newBranchPlaceholder')} />
              <NativeNewSessionInputAX field="branch-name" label={t('gitView.branch.newBranchPlaceholder')} />
            </View>
            <Button testID="new-session-branch-confirm-new" class="size-12 rounded-xl bg-secondary items-center justify-center disabled:opacity-40" disabled={unavailable() || !normalizedName()} accessibilityLabel={t('gitView.branch.create')} onPress={() => createBranch()}>{actionIcon('branch', 'add')}</Button>
            <Button testID="new-session-branch-cancel-new" class="size-11 items-center justify-center disabled:opacity-40" disabled={unavailable()} accessibilityLabel={t('gitView.common.cancel')} onPress={() => { Keyboard.dismiss(); newName.set(''); createStep.set(null); }}><Icon name="close" size={18} /></Button>
          </View>
        </If>
      </View>}</ModelPickerFooter>
    </>}>
      {header(choice()?.label ?? '', () => { choice.set(null); notice.set(null); })}
      <View class={card}>
        <Button testID="new-session-branch-checkout" class={row} disabled={unavailable()} onPress={() => act('checkout')}>{actionIcon('checkout', 'arrow-left-right')}<Text class="text-sm font-medium text-foreground">{t('chat.chatInput.branchSwitch.checkoutHere')}</Text></Button>
        <Button testID="new-session-branch-create-worktree" class={row} disabled={unavailable() || !catalog.worktrees()} onPress={() => act('worktree')}>{actionIcon('worktree', 'git-branch')}<Text class="text-sm font-medium text-foreground">{t('chat.chatInput.branchSwitch.createWorktree')}</Text></Button>
      </View>
    </If>
    </View>}>
      <DraftWorktreeForm sheet={props.sheet} owner={owner} catalog={catalog} active={props.active} onBusy={props.onBusy} onCancel={() => configured.set(false)} onChoose={chooseTarget} />
    </If>
  </View>;

}

function DraftWorktreeForm(props: {
  sheet: ModelPickerSheet;
  owner: NativeNewSessionOwner; catalog: ReturnType<typeof createDraftBranchCatalog>; active: () => boolean;
  onBusy: (busy: boolean) => void; onCancel: () => void; onChoose: (path: string) => void;
}) {
  const { owner, catalog } = props;
  const connection = app.connection();
  const form = createWorktreeForm({ directory: catalog.root, hostKey: JSON.stringify([connection?.id, connection?.url, connection?.authorizationID]), active: props.active, current: owner.current,
    capture: owner.captureOperation, worktrees: catalog.worktrees });
  async function submit() {
    if (!props.active() || form.submitting()) return;
    props.onBusy(true);
    let path: string | undefined;
    try {
      path = await form.submit(() => requestWorktree(owner.captureOperation(), catalog.root, {
        mode: form.mode(), branch: form.selectedBranch(), folder: form.selectedFolder(), startRef: form.source(),
      }));
    } finally { props.onBusy(false); }
    if (!path || !props.active()) return;
    void catalog.refreshWorktrees().catch(() => {});
    props.onChoose(normalizeWorkspacePath(path));
  }
  return <View class="flex-1 pt-3">
    <NativeWorktreeFields sheet={props.sheet} form={form} pending={form.submitting} error={() => ''} title fieldClass={field} quietClass={row}
      actionClass="min-h-11 rounded-xl bg-secondary items-center justify-center active:bg-accent" onClose={props.onCancel} onSubmit={() => { void submit(); }} />
  </View>;
}
