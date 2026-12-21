import { mobilePressClass } from './mobile-press-motion';
import { unique } from 'radashi';
import { computed, effect, Keyboard, keyboardFrame, lifecycle, reduceMotion, safeArea, Scroll, signal, Text, untracked, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';
import { normalizeWorkspacePath } from '../ui/src/lib/workspacePaths';
import { DEFAULT_BRANCH_RENDER_LIMIT, rankBranchesForQuery, type BranchRecencySource, type RankedBranchItem } from '../ui/src/lib/worktrees/branchSearch';
import { sanitizeBranchNameInput, slugifyWorktreeName } from '../ui/src/lib/worktrees/worktreeNames';
import { nativeCatalogCache } from './catalog-cache';
import { NativeToast, type ToastMessage } from './error-notice';
import { Icon } from './Icon';
import { t } from './i18n';
import { createStore } from './kit/store';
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
const row = () => `min-h-[54px] px-3 py-2 flex-row items-center gap-3 rounded-xl ${mobilePressClass('row')} disabled:opacity-40`;
const card = 'bg-card rounded-2xl overflow-hidden p-1';
const field = 'min-h-12 rounded-xl bg-secondary px-3 text-foreground android:placeholder:text-foreground/70';

export function createDraftBranchCatalog(owner: NativeNewSessionOwner, root: string, active: () => boolean) {
  const key = (domain: 'branches' | 'worktrees' | 'remotes', directory: string) => JSON.stringify([owner.hostID, owner.generation, directory, domain, owner.remoteProject?.remote.scopeGeneration ?? null]);
  const rootBranches = signal(nativeCatalogCache.peek<Branches>(key('branches', root)));
  const currentBranches = root === owner.directory ? rootBranches : signal(nativeCatalogCache.peek<Branches>(key('branches', owner.directory)));
  const worktrees = signal(nativeCatalogCache.peek<Worktree[]>(key('worktrees', root))), remotes = signal(nativeCatalogCache.peek<string[]>(key('remotes', root))), chipError = signal(false);
  const branch = () => currentBranches()?.current || (currentBranches()?.all.length ? t('gitView.branch.detachedHead') : '');
  const fetchCached = <T,>(op: ReturnType<NativeNewSessionOwner['captureOperation']>, domain: 'branches' | 'worktrees' | 'remotes', dir: string, path: string, parse: (raw: unknown) => T) =>
    nativeCatalogCache.refresh(key(domain, dir), async () => parse(await op.request(`${path}?${query(dir)}`)));
  const parseBranches = (raw: unknown): Branches => {
    const data = record(raw);
    if (!Array.isArray(data.all) || !data.all.every(v => typeof v === 'string') || typeof data.current !== 'string') throw new Error('invalid-branch-catalog');
    const recency = Object.fromEntries(Object.entries(record(data.branches)).flatMap(([name, details]) => { const ts = record(details).lastUsedAt; return typeof ts === 'number' && ts > 0 ? [[name, { lastUsedAt: ts }]] : []; }));
    return { all: unique(data.all.filter(v => v && !v.startsWith('-') && !/^remotes\/.+\/HEAD$/.test(v))), current: data.current.trim(), recency, canCreateWithoutCheckout: data.supportsCreateWithoutCheckout === true };
  };
  async function refreshCurrent() {
    const op = owner.captureOperation();
    try { const v = await fetchCached(op, 'branches', owner.directory, '/api/git/branches', parseBranches); if (op.current() && active()) { currentBranches.set(v); chipError.set(false); } }
    catch (failure) { if (op.current() && active()) chipError.set(true); throw failure; }
  }
  effect(() => { if (root && owner.directory && active() && owner.current()) untracked(() => { void refreshCurrent().catch(() => {}); }); });
  async function refreshBranches() {
    const op = owner.captureOperation(), paths = root === owner.directory ? [root] : [root, owner.directory];
    const results = await Promise.allSettled(paths.map(async dir => {
      const v = await fetchCached(op, 'branches', dir, '/api/git/branches', parseBranches);
      if (!op.current() || !active()) return;
      if (dir === root) rootBranches.set(v);
      if (dir === owner.directory) { currentBranches.set(v); chipError.set(false); }
    }));
    if (results.some(r => r.status === 'rejected')) throw new Error('branch-catalog-unavailable');
  }
  const refreshList = async <T,>(domain: 'worktrees' | 'remotes', path: string, err: string, parse: (rows: ReturnType<typeof list>) => T, target: { set: (v: T) => void }) => {
    const op = owner.captureOperation();
    const v = await fetchCached(op, domain, root, path, raw => { if (!Array.isArray(raw)) throw new Error(err); return parse(list(raw)); });
    if (op.current() && active()) target.set(v);
  };
  const refreshWorktrees = () => refreshList('worktrees', '/api/git/worktrees', 'invalid-worktree-catalog', rows => rows.map(i => ({ path: normalizeWorkspacePath(text(i.path)), branch: text(i.branch).trim(), name: text(i.name) })).filter(i => !!i.path), worktrees);
  const refreshRemotes = () => refreshList('remotes', '/api/git/remotes', 'invalid-remote-catalog', rows => unique(rows.map(i => text(i.name)).filter(name => name && !name.startsWith('-'))), remotes);
  return { root, rootBranches, currentBranches, branch, chipError, worktrees, remotes, refreshBranches, refreshRemotes, refreshWorktrees };
}

export function NewSessionBranches(props: { owner: NativeNewSessionOwner; catalog: ReturnType<typeof createDraftBranchCatalog>; active: () => boolean; sheet: ModelPickerSheet; onChoose: (path: string) => void; close: () => void; onBusy: (busy: boolean) => void; onNotice: (message: ToastMessage) => void }) {
  const { catalog, owner } = props;
  const [state, setState] = createStore({ search: '', choice: null as RankedBranchItem | null, configured: false, createStep: null as 'name' | 'remote' | null, newName: '', loading: true, failed: false, remoteReady: false, acting: null as 'checkout' | 'worktree' | 'branch' | null, notice: null as ToastMessage | null });
  const remoteNames = () => catalog.remotes() ?? [], normalizedName = computed(() => sanitizeBranchNameInput(state.newName())), selectedBranch = () => catalog.currentBranches()?.current ?? '', canCreate = () => catalog.currentBranches()?.canCreateWithoutCheckout === true;
  const targets = computed(() => { const wt = catalog.worktrees() ?? [], rootBranch = catalog.rootBranches()?.current; return [...(rootBranch ? [{ path: catalog.root, name: t('chat.chatInput.projectRoot'), branch: rootBranch }] : []), ...wt.filter(tree => tree.path !== catalog.root)]; });
  const ranked = computed(() => { const all = catalog.rootBranches()?.all ?? []; return rankBranchesForQuery({ localBranches: all.filter(n => !n.startsWith('remotes/')), remoteBranches: all.filter(n => n.startsWith('remotes/')).map(n => n.slice(8)), query: state.search(), currentBranch: selectedBranch(), branchRecency: catalog.rootBranches()?.recency }); });
  const visibleTargets = computed(() => { const term = state.search().trim(); return term ? scoreByFuzzyQuery(targets(), term, i => [i.branch, i.name, i.path], { limit: DEFAULT_BRANCH_RENDER_LIMIT }).map(e => e.item) : targets().slice(0, DEFAULT_BRANCH_RENDER_LIMIT); });
  const byBranch = computed(() => new Map(targets().filter(tree => tree.branch).map(tree => [tree.branch, tree]))), unavailable = () => !props.active() || !!state.acting();

  effect(() => { if (props.active()) untracked(() => { setState({ loading: true, failed: false, remoteReady: false }); void Promise.allSettled([catalog.refreshBranches(), catalog.refreshWorktrees(), catalog.refreshRemotes()]).then(reads => { if (props.active()) setState({ remoteReady: reads[2].status === 'fulfilled', failed: reads.some(r => r.status === 'rejected'), loading: false }); }); }); });

  function chooseTarget(path: string, branch?: string) {
    if (unavailable()) return;
    if (path === owner.directory) props.close();
    else { if (branch) props.onNotice({ title: t('chat.chatInput.branchSwitch.usingExistingWorktree', { branch }), kind: 'success' }); props.onChoose(path); }
  }
  function chooseRef(branch: RankedBranchItem) {
    if (unavailable() || state.loading()) return;
    const localRef = branch.source === 'remote' ? branch.label.slice(branch.label.indexOf('/') + 1) : branch.label;
    if (branch.label === selectedBranch() || localRef === selectedBranch()) { props.close(); return; }
    const existing = byBranch().get(branch.label) ?? byBranch().get(localRef);
    if (existing) chooseTarget(existing.path, branch.label); else { Keyboard.dismiss(); setState({ notice: null, choice: branch }); }
  }
  function runMutation<T>(action: NonNullable<ReturnType<typeof state.acting>>, work: (op: ReturnType<NativeNewSessionOwner['captureOperation']>) => Promise<T>, onSuccess: (result: T) => void, onFailure: () => void) {
    if (unavailable()) return;
    void (async () => {
      const op = owner.operation(); setState({ acting: action, notice: null }); props.onBusy(true);
      let resume: (() => void) | undefined;
      try { const captured = owner.captureOperation(), result = await work(captured); if (captured.current() && props.active()) resume = () => onSuccess(result); }
      catch { if (props.active() && op?.current() && owner.operation() === op) onFailure(); }
      finally { setState('acting', null); props.onBusy(false); }
      resume?.();
    })();
  }
  function act(action: 'checkout' | 'worktree') {
    const branch = state.choice();
    if (!branch || state.loading() || (action === 'worktree' && !catalog.worktrees())) return;
    runMutation(action, async op => {
      if (action === 'worktree') return requestWorktree(op, catalog.root, { mode: 'existing', branch: branch.label, folder: slugifyWorktreeName(branch.label) || 'worktree' });
      if (branch.label !== selectedBranch()) { if (record(await op.request(`/api/git/checkout?${query(owner.directory)}`, 'POST', { branch: branch.label })).success !== true) throw new Error('checkout-failed'); if (op.current()) await catalog.refreshBranches().catch(() => {}); }
    }, path => {
      if (path) { void catalog.refreshWorktrees().catch(() => {}); chooseTarget(normalizeWorkspacePath(path)); }
      else if (action === 'checkout') { props.onNotice({ title: t('gitView.toast.checkedOut', { name: branch.label }), kind: 'success' }); props.close(); }
    }, () => setState('notice', { title: t(action === 'checkout' ? 'gitView.toast.checkoutFailed' : 'session.newWorktree.error.createWorktreeFailed', { name: branch.label }), kind: 'error' }));
  }
  function createBranch(remote?: string) {
    const name = normalizedName(), step = state.createStep();
    if (!step || !name || !canCreate() || !state.remoteReady() || unavailable()) return;
    if (step === 'name' && remoteNames().length > 1) { Keyboard.dismiss(); setState('createStep', 'remote'); return; }
    if (step === 'remote' && (!remote || !remoteNames().includes(remote))) return;
    const upstream = remote ?? remoteNames()[0]; Keyboard.dismiss();
    runMutation('branch', async op => {
      if (record(await op.request(`/api/git/branches?${query(owner.directory)}`, 'POST', { name, startPoint: selectedBranch() || 'HEAD', checkout: false })).success !== true) throw new Error('branch-create-failed');
      if (op.current()) await catalog.refreshBranches().catch(() => {});
      return op;
    }, op => {
      setState({ createStep: null, newName: '', choice: { source: 'local', label: name, value: name }, notice: { title: t('gitView.toast.createdBranch', { name }), kind: 'success' } });
      if (!upstream) return;
      const publish = (message: ToastMessage) => { if (props.active() && op.current()) setState('notice', message); };
      void op.request(`/api/git/push?${query(owner.directory)}`, 'POST', { remote: upstream, branch: name, options: ['--set-upstream'] }).then(r => { if (record(r).success !== true) throw new Error('upstream-push-failed'); publish({ title: t('gitView.toast.upstreamSet', { branch: name, remote: upstream }), kind: 'success' }); }).catch(() => publish({ title: t('gitView.toast.branchCreatedLocally'), kind: 'error' }));
    }, () => setState('notice', { title: t('gitView.toast.createBranchFailed'), kind: 'error' }));
  }

  const section = (title: string) => <Text class="px-3 pt-2 pb-1 text-xs font-semibold text-muted-foreground">{title}</Text>;
  const branchRow = (item: RankedBranchItem) => {
    const selected = () => item.source === 'local' && item.label === selectedBranch();
    return <Button testID={`new-session-branch-${item.source}-${item.label}`} class={row()} selected={selected()} disabled={unavailable() || state.loading()} onPress={() => chooseRef(item)}>
      <Icon name="git-branch" size={18} /><Text class="flex-1 min-w-0 text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{item.label}</Text>
      <If when={selected()} else={<If when={item.source === 'local' && byBranch().has(item.label)}><Text class="shrink-0 text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{t('gitView.branch.worktreeBadge')}</Text></If>}><Text class="shrink-0 text-xs text-primary" style={{ numberOfLines: 1 }}>{t('gitView.branch.currentBadge')}</Text></If>
    </Button>;
  };
  const header = (title: string, back: () => void) => <View class="flex-row items-center gap-2"><Button testID="new-session-branch-back" class={`size-11 items-center justify-center rounded-xl disabled:opacity-40 ${mobilePressClass('icon')}`} disabled={unavailable()} accessibilityLabel={t('header.actions.backAria')} onPress={back}><Icon name="arrow-left" size={18} /></Button><Text class="flex-1 min-w-0 text-base font-semibold text-foreground" style={{ numberOfLines: 1 }}>{title}</Text></View>;
  const actionIcon = (action: 'checkout' | 'worktree' | 'branch', icon: 'arrow-left-right' | 'git-branch' | 'add') => <View class={state.acting() === action && props.active() && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : ''}><Icon name={state.acting() === action ? 'loader-4' : icon} size={18} /></View>;
  const menuBtn = (testID: string, icon: ReturnType<typeof actionIcon>, label: string, disabled: boolean, onPress: () => void) => <Button testID={testID} class={row()} disabled={disabled} onPress={onPress}>{icon}<Text class="text-sm font-medium text-foreground">{label}</Text></Button>;

  return <View class="flex-1">
    <NativeModelPickerHandle sheet={props.sheet} /><NativeToast testID="new-session-branch-toast" message={state.notice()} active={props.active()} />
    <If when={state.configured()} else={<View class="flex-1 px-4 pt-3 gap-3"><If when={state.choice()} else={<>
      <NativeSheetSearch compact testID="new-session-branch-search" value={state.search()} readonly={unavailable()} accessibilityLabel={t('chat.chatInput.draftPicker.searchBranches')} placeholder={t('chat.chatInput.draftPicker.searchBranches')} registration={<NativeNewSessionInputAX field="branch" label={t('chat.chatInput.draftPicker.searchBranches')} />} onChange={event => { if (props.active()) setState('search', event.value); }} onClear={() => setState('search', '')} />
      <Scroll class="flex-1" keyboardShouldPersistTaps="handled" contentClass="pb-2" contentStyle={props.sheet.native ? { paddingBottom: 8 + props.sheet.clippedBottom() } : undefined}>
        <If when={ranked().matching.length || ranked().otherLocal.length || ranked().otherRemote.length || visibleTargets().length}><View class={card}>
          <If when={state.search().trim()} else={<>
            <If when={ranked().otherLocal.length}>{section(t('gitView.branch.localBranches'))}<Each of={ranked().otherLocal.slice(0, DEFAULT_BRANCH_RENDER_LIMIT)}>{label => branchRow({ label: label(), value: label(), source: 'local' })}</Each></If>
            <If when={ranked().otherRemote.length}>{section(t('gitView.branch.remoteBranches'))}<Each of={ranked().otherRemote.slice(0, DEFAULT_BRANCH_RENDER_LIMIT)}>{label => branchRow({ label: label(), value: `remotes/${label()}`, source: 'remote' })}</Each></If>
          </>}>
            <If when={ranked().matching.length}>{section(t('session.newWorktree.matchingBranches'))}<Each of={ranked().matching.slice(0, DEFAULT_BRANCH_RENDER_LIMIT)}>{item => branchRow(item())}</Each></If>
          </If>
          <If when={visibleTargets().length}>{section(t('chat.chatInput.worktrees'))}<Each of={visibleTargets()}>{item => <Button testID={`new-session-worktree-${item().path}`} class={`${row()} min-h-[64px]`} selected={item().path === owner.directory} disabled={unavailable()} onPress={() => chooseTarget(item().path)}><Icon name="folder" size={18} /><View class="flex-1 min-w-0 gap-1"><Text class="text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{item().branch || item().name || item().path}</Text><Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{item().name || item().path}</Text></View><If when={item().path === owner.directory}><Text class="shrink-0 text-xs text-primary" style={{ numberOfLines: 1 }}>{t('gitView.branch.currentBadge')}</Text></If></Button>}</Each></If>
        </View></If>
        <If when={!state.loading() && !state.failed() && !visibleTargets().length && (state.search().trim() ? !ranked().matching.length : !ranked().otherLocal.length && !ranked().otherRemote.length)}><Text class="px-2 py-3 text-sm text-muted-foreground">{t('gitView.branch.empty')}</Text></If>
      </Scroll>
      <ModelPickerFooter sheet={props.sheet} nativeClass="px-4 pt-3">{() => <View style={{ paddingBottom: 12 + (keyboardFrame().height > 0 ? 0 : safeArea().bottom) }}>
        <If when={state.createStep() === 'name'} else={<If when={state.createStep() === 'remote'} else={<View class={card}>
          <If when={canCreate()}>{menuBtn('new-session-branch-new', <Icon name="add" size={18} />, t('gitView.branch.create'), unavailable() || !state.remoteReady(), () => { if (!unavailable() && state.remoteReady()) setState({ notice: null, createStep: 'name' }); })}</If>
          {menuBtn('new-session-branch-configure-worktree', <Icon name="git-branch" size={18} />, t('chat.chatInput.branchSwitch.createWorktree'), unavailable(), () => { Keyboard.dismiss(); setState({ notice: null, configured: true }); })}
        </View>}>
          <View class={card}>
            {header(`${t('gitView.branch.pushToPrefix')} ${normalizedName()} ${t('gitView.branch.pushToSuffix')}`, () => setState('createStep', 'name'))}
            <Scroll class="max-h-[176px]" keyboardShouldPersistTaps="handled"><Each of={remoteNames()}>{remote => <Button testID={`new-session-branch-remote-target-${remote()}`} class={row()} disabled={unavailable()} onPress={() => createBranch(remote())}><Icon name="git-repository" size={18} /><Text class="flex-1 text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{remote()}</Text></Button>}</Each></Scroll>
          </View>
        </If>}>
          <View class="flex-row gap-2 items-center">
            <View class="flex-1 min-w-0">
              <Input testID="new-session-branch-name" class={field} value={state.newName()} onChange={event => setState('newName', event.value)} autoFocus autoCapitalize="none" autoCorrect={false} readonly={unavailable()} submitBehavior="submit" onSubmit={() => createBranch()} placeholder={t('gitView.branch.newBranchPlaceholder')} accessibilityLabel={t('gitView.branch.newBranchPlaceholder')} />
              <NativeNewSessionInputAX field="branch-name" label={t('gitView.branch.newBranchPlaceholder')} />
            </View>
            <Button testID="new-session-branch-confirm-new" class="size-12 rounded-xl bg-secondary items-center justify-center disabled:opacity-40" disabled={unavailable() || !normalizedName()} accessibilityLabel={t('gitView.branch.create')} onPress={() => createBranch()}>{actionIcon('branch', 'add')}</Button>
            <Button testID="new-session-branch-cancel-new" class="size-11 items-center justify-center disabled:opacity-40" disabled={unavailable()} accessibilityLabel={t('gitView.common.cancel')} onPress={() => { Keyboard.dismiss(); setState({ newName: '', createStep: null }); }}><Icon name="close" size={18} /></Button>
          </View>
        </If>
      </View>}</ModelPickerFooter>
    </>}>
      {header(state.choice()?.label ?? '', () => setState({ choice: null, notice: null }))}
      <View class={card}>
        {menuBtn('new-session-branch-checkout', actionIcon('checkout', 'arrow-left-right'), t('chat.chatInput.branchSwitch.checkoutHere'), unavailable(), () => act('checkout'))}
        {menuBtn('new-session-branch-create-worktree', actionIcon('worktree', 'git-branch'), t('chat.chatInput.branchSwitch.createWorktree'), unavailable() || !catalog.worktrees(), () => act('worktree'))}
      </View>
    </If></View>}>
      <DraftWorktreeForm sheet={props.sheet} owner={owner} catalog={catalog} active={props.active} onBusy={props.onBusy} onCancel={() => setState('configured', false)} onChoose={chooseTarget} />
    </If>
  </View>;
}

function DraftWorktreeForm(props: { sheet: ModelPickerSheet; owner: NativeNewSessionOwner; catalog: ReturnType<typeof createDraftBranchCatalog>; active: () => boolean; onBusy: (busy: boolean) => void; onCancel: () => void; onChoose: (path: string) => void }) {
  const { owner, catalog } = props, conn = app.connection(), remote = owner.remoteProject?.remote;
  const form = createWorktreeForm({ directory: catalog.root, hostKey: JSON.stringify([conn?.id, conn?.url, conn?.authorizationID, remote?.hubId, remote?.hostId, remote?.instanceId]), active: props.active, current: owner.current, capture: owner.captureOperation, worktrees: catalog.worktrees });
  async function submit() {
    if (!props.active() || form.submitting()) return;
    props.onBusy(true);
    let path: string | undefined;
    try { path = await form.submit(() => requestWorktree(owner.captureOperation(), catalog.root, { mode: form.mode(), branch: form.selectedBranch(), folder: form.selectedFolder(), startRef: form.source() })); }
    finally { props.onBusy(false); }
    if (!path || !props.active()) return;
    void catalog.refreshWorktrees().catch(() => {}); props.onChoose(normalizeWorkspacePath(path));
  }
  return <View class="flex-1 pt-3"><NativeWorktreeFields sheet={props.sheet} form={form} pending={form.submitting} error={() => ''} title fieldClass={field} quietClass={row()} actionClass={`min-h-11 rounded-xl bg-secondary items-center justify-center ${mobilePressClass('control')}`} onClose={props.onCancel} onSubmit={() => { void submit(); }} /></View>;
}
