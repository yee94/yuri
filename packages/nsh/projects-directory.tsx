import { mobilePressClass } from './mobile-press-motion';
import { batch, cleanup, computed, effect, keyboardFrame, lifecycle, reduceMotion, safeArea, Scroll, signal, Text, untracked, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { colorScheme, token } from './appearance-colors';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { NavPage } from './navigation-page';
import { NativeSelect as Select } from './native-select';
import { createProjectIdFromPath } from '../ui/src/lib/projectId';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import { getWorkspacePaths, isWorkspaceId, normalizeWorkspacePath } from '../ui/src/lib/workspacePaths';
import { parseHostCatalog, parseRemoteHost, parseRemoteProject, type HostCatalog, type RemoteHost, type RemoteProject } from '../ui/src/lib/remote-projects/types';
import { Icon } from './Icon';
import { t } from './i18n';
import { errMsg, list, nameOf, projectsFrom, record, text, unwrap, type Project } from './model';
import { app, captureHostRequest, epoch } from './state';
import { bindRemoteRequest, type RemoteRuntimeTarget } from './runtime';
import { remoteProjectDraft, type RemoteProjectDraftTarget } from './projects-remote-catalog';
import { createStore } from './kit/store';
import { paneSize, wideLayout } from './wide-layout';

type Entry = { name: string; path: string };
type Identity = { id: string; name: string };
type RecentRepo = { path: string; branch?: string };
const normalize = (p: string) => normalizePath(p) ?? '';
const isSingleProject = (p: { id: string; paths?: unknown }) => !isWorkspaceId(p.id) && (!Array.isArray(p.paths) || p.paths.length === 1);
const isAbsoluteDir = (p: string) => /^(\/|[A-Za-z]:\/)/.test(p), canSelectMachine = (h: RemoteHost) => h.available !== false && h.state !== 'unauthorized' && h.state !== 'incompatible' && h.capabilities?.remoteProjects !== false;
const isDefaultPathQuery = (value: string) => { const trimmed = value.trim(); return trimmed === '' || trimmed === '~' || trimmed === '~/'; };
function formatDirectoryDisplay(absPath: string, home: string): string {
  const normalized = normalize(absPath), normalizedHome = normalize(home);
  if (!normalized) return '';
  if (normalizedHome && normalized === normalizedHome) return '~/';
  if (normalizedHome && normalized.startsWith(`${normalizedHome}/`)) return `~${normalized.slice(normalizedHome.length)}`;
  return normalized;
}
function parseRecentRepositories(raw: unknown): RecentRepo[] {
  const root = record(raw), rows = Array.isArray(raw) ? raw : Array.isArray(root.repositories) ? root.repositories : [];
  const seen = new Set<string>(), result: RecentRepo[] = [];
  for (const item of rows) {
    const row = record(item), p = normalize(text(row.path) || text(row.directory));
    if (!p || seen.has(p)) continue;
    seen.add(p);
    const branch = text(row.branch).trim() || undefined;
    result.push({ path: p, branch });
  }
  return result;
}
function formatRecentRepoParent(repoPath: string, home: string): string {
  const normalized = normalize(repoPath), sep = normalized.lastIndexOf('/');
  const parent = sep > 0 ? normalized.slice(0, sep) : '/';
  const display = formatDirectoryDisplay(parent, home);
  return display === '~/' ? '~' : display;
}

export function projectDirectoryLocation(input: string, home: string) {
  const v = input.trim().replace(/\\/g, '/'), abs = v === '~' ? home : v.startsWith('~/') ? home + v.slice(1) : v, sep = abs.lastIndexOf('/');
  return { target: abs ? normalize(abs) : '', parent: abs.endsWith('/') ? normalize(abs) : sep === 0 ? '/' : sep > 0 ? normalize(abs.slice(0, sep)) : '', filter: abs.endsWith('/') ? '' : abs.slice(sep + 1) };
}

/** Host filesystem, not the phone's filesystem. A failed read never authorizes mkdir. */
export function createProjectDirectoryController() {
  const request = captureHostRequest(), hubScope = app.runtimeScope(), gen = epoch();
  const input = signal('~/'), entries = signal<Entry[]>([]), error = signal(''), clone = signal(false), remote = signal(''), identity = signal<string | null>(null), workspaceName = signal(''), showHidden = signal(false);
  const [st, setSt] = createStore({
    home: '', listedPath: '', loading: false, pending: false, browseError: '', missingPath: '', identities: [] as Identity[],
    workspace: false, workspacePaths: [] as string[], catalog: null as HostCatalog | null, findingMachines: false,
    machineStep: false, selectedMachine: '', remoteTarget: null as RemoteRuntimeTarget | null, prepared: null as { key: string; path: string } | null,
  });
  let alive = true, browseRev = 0, requestedPath = '', workspaceReq: { payload: string; id: string } | undefined;
  const current = () => alive && gen === epoch(), scope = () => { const s = epoch(); return () => current() && s === epoch(); };
  const location = computed(() => projectDirectoryLocation(input(), st.home())), dirReq = () => st.remoteTarget() ? bindRemoteRequest(hubScope, st.remoteTarget()!) : request;
  const machines = computed(() => hubScope && st.catalog()?.supported ? st.catalog()!.hosts.filter(h => h.available !== false) : []);
  const visibleEntries = computed(() => st.listedPath() === location().parent ? entries().filter(e => e.name.toLowerCase().startsWith(location().filter.toLowerCase()) && (showHidden() || location().filter.startsWith('.') || !e.name.startsWith('.'))) : []);

  async function runPending<T>(work: (valid: () => boolean) => Promise<T>, fmt: (f: unknown) => string = errMsg): Promise<T | undefined> {
    const valid = scope(); setSt('pending', true); error.set('');
    try { return await work(valid); } catch (f) { if (valid()) error.set(fmt(f)); } finally { if (valid()) setSt('pending', false); }
  }
  async function ensureDirectory(send: typeof request, target: string, valid: () => boolean, quick: boolean, listErr: string, mkdirErr: string) {
    try { if (!Array.isArray(record(await send(`/api/fs/list?path=${encodeURIComponent(target)}`)).entries)) throw new Error(listErr); }
    catch (f) {
      if (!valid()) return false;
      if (record(f).status !== 404 || quick) throw f;
      const res = record(await send('/api/fs/mkdir', 'POST', { path: target }));
      if (!valid()) return false;
      if (res.success !== true || normalize(text(res.path)) !== target) throw new Error(mkdirErr);
    }
    return valid();
  }
  async function browse(force = false) {
    if (!current() || st.machineStep() || !st.home() || !location().parent) return;
    const path = location().parent; if (!force && st.loading() && path === requestedPath) return;
    const rev = ++browseRev;
    if (!force && path === st.listedPath()) { requestedPath = ''; setSt({ loading: false, browseError: '', missingPath: '' }); return; }
    const valid = scope(); requestedPath = path; setSt({ loading: true, browseError: '', missingPath: '' });
    try {
      const value = record(await dirReq()(`/api/fs/list?path=${encodeURIComponent(path)}`));
      if (!Array.isArray(value.entries)) throw new Error('Invalid directory listing');
      const rows = list(value.entries).filter(r => r.isDirectory === true).map(r => ({ name: text(r.name), path: text(r.path) }));
      if (rows.some(r => !r.name || !r.path)) throw new Error('Invalid directory entry');
      if (valid() && rev === browseRev) { entries.set(rows.sort((a, b) => a.name.localeCompare(b.name))); setSt('listedPath', path); }
    } catch (f) { if (valid() && rev === browseRev) setSt({ browseError: String(f), ...(record(f).status === 404 ? { missingPath: path } : {}) }); }
    finally { if (valid() && rev === browseRev) { requestedPath = ''; setSt('loading', false); } }
  }
  async function initialize() {
    if (!current()) return;
    const valid = scope(); setSt('loading', true); error.set('');
    try { const p = normalize(text(record(await dirReq()('/api/fs/home')).home)); if (!p) throw new Error('Invalid filesystem home'); if (valid()) { setSt('home', p); await browse(true); } }
    catch (f) { if (valid()) error.set(String(f)); } finally { if (valid()) setSt('loading', false); }
  }
  async function discoverMachines() {
    if (!current()) return;
    const valid = scope(); setSt('findingMachines', true);
    try { if (hubScope) { const snap = parseHostCatalog(await request('/api/hosts')); if (!valid()) return; setSt('catalog', snap); if (machines().length) { setSt('machineStep', true); return; } } }
    catch {} finally { if (valid()) setSt('findingMachines', false); }
    if (valid()) await initialize();
  }
  function enterDirectory(target: RemoteRuntimeTarget | null) {
    const p = st.remoteTarget();
    if (p?.hubId !== target?.hubId || p?.hostId !== target?.hostId || p?.instanceId !== target?.instanceId || p?.scopeGeneration !== target?.scopeGeneration) {
      batch(() => { input.set('~/'); entries.set([]); clone.set(false); remote.set(''); identity.set(null); workspaceName.set(''); setSt({ home: '', listedPath: '', browseError: '', missingPath: '', workspace: false, workspacePaths: [], identities: [], prepared: null }); });
      workspaceReq = undefined;
    }
    setSt({ remoteTarget: target, machineStep: false });
  }
  async function enterMachine() {
    if (!current() || st.pending() || !st.machineStep()) return;
    const machineID = st.selectedMachine(), snap = st.catalog();
    if (!machineID) { enterDirectory(null); await initialize(); return; }
    const selected = machines().find(h => h.id === machineID); if (!selected || !canSelectMachine(selected) || !snap || !hubScope) return;
    await runPending(async valid => {
      const connected = parseRemoteHost(record(await request(`/api/hosts/${encodeURIComponent(machineID)}/connect`, 'POST')).host); if (!valid()) return;
      const confirmed = parseHostCatalog(await request('/api/hosts')); if (!valid()) return;
      const host = confirmed.hosts.find(h => h.id === machineID);
      if (!confirmed.supported || confirmed.hubId !== snap.hubId || connected.id !== machineID || !connected.instanceId || (selected.instanceId && selected.instanceId !== connected.instanceId) || !host || !canSelectMachine(host) || host.instanceId !== connected.instanceId || (connected.scopeGeneration && host.scopeGeneration !== connected.scopeGeneration)) throw new Error(t('remoteProjects.host-unavailable'));
      setSt('catalog', confirmed); enterDirectory({ hubId: confirmed.hubId, hostId: machineID, instanceId: host.instanceId, ...(host.scopeGeneration ? { scopeGeneration: host.scopeGeneration } : {}) });
      await initialize();
    });
  }
  const edit = (v: string) => { input.set(v); void browse(); }, navigate = (p: string) => edit(normalize(p) + (normalize(p) === '/' ? '' : '/'));
  const canAddWorkspace = () => current() && !st.pending() && st.workspace() && !st.machineStep() && (!st.remoteTarget() || (!!st.home() && st.workspacePaths().length > 0));
  async function addWorkspace() {
    if (st.remoteTarget() || !canAddWorkspace()) return;
    const label = workspaceName().trim(); if (!label) { error.set(t('workspace.create.nameRequired')); return; }
    const paths = st.workspacePaths();
    return runPending(async valid => {
      const res = record(await request('/api/yuri/workspaces', 'POST', { paths, label, activate: true, prepend: true, createWorkspace: true })); if (!valid()) return;
      const receipt = record(res.project), settings = record(res.settings), projectID = text(receipt.id), rPaths = receipt.paths;
      if (!isWorkspaceId(projectID) || !Array.isArray(rPaths) || !Array.isArray(settings.projects)) throw new Error(t('directoryExplorerDialog.toast.failedToAddProject'));
      const confirmed = projectsFrom(settings), added = confirmed.find(p => p.id === projectID), canonical = added && getWorkspacePaths(added);
      if (!added?.paths || !canonical || settings.activeProjectId !== projectID || added.path !== receipt.path || added.name !== label || canonical.length !== added.paths.length || (paths.length === 0) !== (canonical.length === 0) || (canonical.length > 0 && canonical[0] !== added.path) || canonical.length !== rPaths.length || canonical.some((p, i) => p !== rPaths[i])) throw new Error(t('directoryExplorerDialog.toast.failedToAddProject'));
      app.projects.set(confirmed); workspaceName.set(''); setSt('workspacePaths', []); return added;
    });
  }
  async function addRemoteProject(path: string): Promise<RemoteProject | undefined> {
    const target = st.remoteTarget(); if (!current() || st.pending() || !target || st.machineStep() || !st.home()) return;
    const send = bindRemoteRequest(hubScope, target), paths = st.workspacePaths(), label = workspaceName().trim(), ws = st.workspace(), sel = normalizeWorkspacePath(path);
    if (ws ? !canAddWorkspace() : !isAbsoluteDir(sel)) return;
    if (ws && !label) { error.set(t('workspace.create.nameRequired')); return; }
    return runPending(async valid => {
      let body: { path: string } | { paths: string[]; label: string; workspaceRequestId: string } = { path: sel };
      if (ws) { const payload = JSON.stringify([target.hubId, target.hostId, target.instanceId, target.scopeGeneration, paths, label]); if (workspaceReq?.payload !== payload) workspaceReq = { payload, id: crypto.randomUUID().replace(/-/g, '') }; body = { paths, label, workspaceRequestId: workspaceReq.id }; }
      else if (st.prepared()?.path !== sel) { if (!await ensureDirectory(send, sel, valid, false, t('directoryExplorerDialog.toast.unableToAccessDirectory'), t('directoryExplorerDialog.toast.failedToAddProject'))) return; setSt('prepared', { key: sel, path: sel }); }
      const res = record(await send('/projects', 'POST', body)); if (!valid()) return;
      const project = parseRemoteProject(res.project);
      if (project.hostId !== target.hostId || project.remoteState !== 'ok' || (project.instanceId && project.instanceId !== target.instanceId) || ('paths' in body && (project.remoteProjectId !== `ws_${body.workspaceRequestId}` || !project.paths?.length || project.paths[0] !== project.path))) throw new Error(t('directoryExplorerDialog.toast.failedToAddProject'));
      setSt('prepared', null); return { ...project, hubId: target.hubId, instanceId: target.instanceId };
    });
  }
  async function add(path: string, options: { clone?: boolean; quick?: boolean } = {}) {
    if (!current() || st.pending() || !st.home() || st.workspace() || st.remoteTarget() || st.machineStep()) return;
    const target = normalize(path); if (!path.trim() || !isAbsoluteDir(target)) { error.set(t('directoryExplorerDialog.toast.selectValidDirectoryPath')); return; }
    if (options.clone && !remote().trim()) { error.set(t('directoryExplorerDialog.toast.cloneUrlRequired')); return; }
    const remoteUrl = remote().trim(), gitIdentityId = identity(), key = JSON.stringify([target, options.clone ? remoteUrl : null, options.clone ? gitIdentityId : null]);
    return runPending(async valid => {
      let selected = st.prepared()?.key === key ? st.prepared()!.path : target;
      if (st.prepared()?.key !== key) {
        if (options.clone) { const res = record(await request('/api/fs/clone', 'POST', { remoteUrl, destinationPath: target, gitIdentityId })); if (!valid()) return; if (res.success !== true || !text(res.path)) throw new Error('Invalid clone result'); selected = normalize(text(res.path)); }
        else if (!await ensureDirectory(request, target, valid, !!options.quick, 'Invalid directory listing', 'Invalid mkdir result')) return;
        setSt('prepared', { key, path: selected });
      }
      const settings = record(unwrap(await request('/api/config/settings'))); if (!valid()) return;
      if (!Array.isArray(settings.projects)) throw new Error('Invalid project catalog');
      const rows = list(settings.projects), existing = rows.find(r => isSingleProject({ id: text(r.id), paths: r.paths }) && normalize(text(r.path)) === selected);
      const projectID = existing ? text(existing.id) : createProjectIdFromPath(selected); if (!projectID) throw new Error(t('directoryExplorerDialog.toast.selectValidDirectoryPath'));
      const now = Date.now(), project = existing ?? { id: projectID, path: selected, label: nameOf(selected), addedAt: now, lastOpenedAt: now };
      const res = record(unwrap(await request('/api/config/settings', 'PUT', { projects: existing ? rows : [project, ...rows], activeProjectId: projectID }))); if (!valid()) return;
      if (!Array.isArray(res.projects)) throw new Error('Invalid saved project catalog');
      const confirmed = projectsFrom(res), added = confirmed.find(r => r.id === projectID && normalize(r.path) === selected); if (!added) throw new Error('Project registration was not confirmed');
      app.projects.set(confirmed); setSt('prepared', null); return added;
    }, String);
  }
  const dispose = () => { alive = false; browseRev++; }; cleanup(dispose);
  return {
    ...st, input, entries, error, clone, remote, identity, workspaceName, showHidden, location, visibleEntries, machines, current,
    initialize, browse, edit, navigate, add, addWorkspace, canAddWorkspace, dispose, discoverMachines, enterMachine, addRemoteProject,
    parent: () => { const p = location().parent; if (p && p !== '/') navigate(p.slice(0, p.lastIndexOf('/')) || '/'); },
    openMachinePicker: () => { if (current() && !st.pending() && machines().length) { browseRev++; requestedPath = ''; setSt({ loading: false, machineStep: true }); error.set(''); } },
    chooseMachine: (id: string) => { if (current() && !st.pending() && st.machineStep() && (!id || machines().some(h => h.id === id && canSelectMachine(h)))) { setSt('selectedMachine', id); error.set(''); } },
    toggleWorkspace: () => { if (current() && !st.pending()) { const next = !st.workspace(); setSt('workspace', next); if (next) clone.set(false); error.set(''); } },
    toggleWorkspacePath: (p: string) => { if (current() && !st.pending() && st.workspace() && !st.machineStep()) { const n = normalizeWorkspacePath(p); if (isAbsoluteDir(n)) { const ps = st.workspacePaths(); setSt('workspacePaths', ps.includes(n) ? ps.filter(x => x !== n) : [...ps, n]); error.set(''); } } },
    loadIdentities: async () => { if (!current() || st.remoteTarget() || st.machineStep()) return; const valid = scope(); try { const v = await request('/api/git/identities'); if (!Array.isArray(v)) throw new Error('Invalid Git identities'); if (valid()) setSt('identities', list(v).map(r => ({ id: text(r.id), name: text(r.name) })).filter(r => r.id)); } catch (f) { if (valid()) error.set(String(f)); } },
  };
}

export interface ProjectDirectoryProps { onAdded: (project: Project, options: { openDraft: boolean }) => void; onRemoteAdded?: (draft: RemoteProjectDraftTarget, options: { openDraft: boolean }) => void; headerVisible?: boolean; active?: boolean; onPendingChange?: (pending: boolean) => void }

export function ProjectDirectoryPage(props: ProjectDirectoryProps) {
  const c = createProjectDirectoryController(), hostRequest = captureHostRequest();
  const recentRepos = signal<RecentRepo[]>([]), switchingMachineId = signal('');
  let recentRev = 0, loadedRecentForHome = '';
  const spinning = () => props.active !== false && lifecycle() === 'active' && !reduceMotion();
  effect(() => { props.onPendingChange?.(c.pending()); });
  effect(() => {
    app.connection();
    untracked(() => {
      loadedRecentForHome = '';
      recentRepos.set([]);
      if (props.onRemoteAdded) {
        void c.discoverMachines().then(async () => {
          if (!c.current()) return;
          if (wideLayout() && c.machineStep()) {
            c.chooseMachine('');
            await c.enterMachine();
          }
        });
      } else {
        void c.initialize();
      }
    });
  });
  // Rotating or expanding from phone to iPad leaves the wizard step cleanly for the inline machine bar.
  effect(() => {
    if (wideLayout() && c.machineStep() && !c.pending() && !c.findingMachines()) {
      untracked(() => { c.chooseMachine(''); void c.enterMachine(); });
    }
  });
  // Load recent git repositories on iPad/wide local views without adding extra requests to phone fixtures.
  effect(() => {
    const wide = wideLayout(), home = c.home(), remote = c.remoteTarget();
    if (!wide || remote || !home || loadedRecentForHome === home) return;
    loadedRecentForHome = home;
    const rev = ++recentRev;
    untracked(() => {
      void hostRequest('/api/fs/recent-repositories')
        .then(res => { if (c.current() && rev === recentRev && !c.remoteTarget()) recentRepos.set(parseRecentRepositories(res)); })
        .catch(() => { if (c.current() && rev === recentRev) recentRepos.set([]); });
    });
  });
  cleanup(() => { recentRev++; });

  const added = (p: string) => !c.remoteTarget() && app.projects().some(r => isSingleProject(r) && normalize(r.path) === normalize(p));
  const anyProjectPaths = computed(() => {
    const set = new Set<string>();
    for (const p of app.projects()) {
      const primary = normalize(p.path);
      if (primary) set.add(primary);
      for (const m of getWorkspacePaths(p)) { const n = normalize(m); if (n) set.add(n); }
    }
    return set;
  });
  const visibleRecentRepos = computed(() => {
    if (!wideLayout() || c.remoteTarget() || c.workspace() || c.clone() || !isDefaultPathQuery(c.input())) return [];
    const existing = anyProjectPaths();
    return recentRepos().filter(repo => !existing.has(repo.path)).slice(0, 5);
  });
  const machineLabel = () => c.machines().find(h => h.id === c.remoteTarget()?.hostId)?.name ?? t('remoteProjects.local');
  const staged = (p: string) => c.workspacePaths().includes(normalizeWorkspacePath(p));
  async function switchMachineInline(id: string) {
    if (c.pending()) return;
    const currentId = c.remoteTarget()?.hostId ?? '';
    if (id === currentId && !c.machineStep()) return;
    switchingMachineId.set(id || '__local__');
    try {
      c.openMachinePicker();
      c.chooseMachine(id);
      await c.enterMachine();
      if (!c.current()) return;
      if (wideLayout() && c.machineStep()) {
        const err = c.error();
        c.chooseMachine('');
        await c.enterMachine();
        if (c.current() && err) c.error.set(err);
      }
    } finally {
      if (c.current()) switchingMachineId.set('');
    }
  }
  async function submit(path: string, quick = false) {
    const target = c.remoteTarget();
    if (target) { const p = await c.addRemoteProject(path); if (p && c.current() && c.remoteTarget() === target) props.onRemoteAdded?.(remoteProjectDraft(p, target, machineLabel()), { openDraft: !quick }); return; }
    const p = !quick && c.workspace() ? await c.addWorkspace() : await c.add(path, { clone: !quick && c.clone(), quick });
    if (p && c.current()) props.onAdded(p, { openDraft: !quick });
  }
  const createTarget = () => c.missingPath() === c.location().target || (c.listedPath() === c.location().parent && !!c.location().filter && !c.entries().some(e => e.name === c.location().filter));
  const submitDisabled = () => c.workspace() ? !c.canAddWorkspace() : c.pending() || !c.home() || !c.location().target || added(c.location().target) || (c.clone() && !c.remote().trim());
  const submitLabel = () => t(c.pending() ? (c.clone() ? 'directoryExplorerDialog.actions.cloning' : 'directoryExplorerDialog.actions.adding') : c.workspace() ? 'workspace.create.submit' : added(c.location().target) ? 'directoryExplorerDialog.actions.alreadyAdded' : c.clone() ? 'directoryExplorerDialog.actions.cloneAndAdd' : createTarget() ? 'directoryExplorerDialog.actions.createAndAdd' : 'directoryExplorerDialog.actions.addProject');
  const currentDirDisplay = () => formatDirectoryDisplay(c.location().parent || c.listedPath(), c.home());
  const targetPathDisplay = () => c.workspace()
    ? t('workspace.paths.count', { count: c.workspacePaths().length })
    : formatDirectoryDisplay(c.location().target, c.home());
  const dark = () => colorScheme() === 'dark';
  const mutedFg = () => String(token('muted-foreground'));
  const fg = () => String(token('foreground'));
  const bg = () => String(token('background'));
  const hairline = () => dark() ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)';
  const subtleFill = () => dark() ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.05)';
  const activePillBg = () => dark() ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.10)';
  const activePillBorder = () => dark() ? 'rgba(255,255,255,0.20)' : 'rgba(15,23,42,0.16)';
  const onlineDot = () => dark() ? '#34D399' : '#16A34A';
  const horizontalPad = () => {
    if (props.headerVisible !== false && wideLayout()) {
      const w = paneSize().width;
      if (w > 680) return Math.floor((w - 640) / 2);
      return 20;
    }
    return wideLayout() ? 20 : 16;
  };
  const topPad = () => ({
    paddingTop: (wideLayout() ? 14 : 12) + (androidNavigationHeaderTopInset() > 0 ? androidNavigationHeaderTopInset() : 0),
    paddingBottom: 20,
    paddingHorizontal: horizontalPad(),
  });
  const footerBottomPad = () => keyboardFrame().height > 0 ? 12 : Math.max(14, safeArea().bottom);
  const showMachineWizard = () => c.findingMachines() || (!wideLayout() && c.machineStep());
  const chipStyle = (active: boolean) => ({
    minHeight: 34,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: 0.5,
    borderColor: active ? activePillBorder() : hairline(),
    backgroundColor: active ? activePillBg() : subtleFill(),
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: 6,
  });

  return <NavPage title={t('directoryExplorerDialog.title')} headerVisible={props.headerVisible} overlayContent={props.headerVisible !== false} headerBackTitle="" popOnBack={!c.pending()} popOnSwipe={!c.pending()} class="flex-1 bg-background">
    <If when={showMachineWizard()} else={() => <>
      <Scroll class="flex-1" keyboardShouldPersistTaps="handled" contentClass="gap-3.5" contentStyle={topPad()}>
        <Text class="text-xs text-muted-foreground" style={{ lineHeight: 18 }}>{t('directoryExplorerDialog.description')}</Text>

        {/* Wide iPad inline machine selector strip */}
        <If when={wideLayout() && c.machines().length > 0}>
          <View class="gap-1.5">
            <Text class="text-xs font-medium text-muted-foreground" style={{ paddingLeft: 2 }}>{t('remoteProjects.machine')}</Text>
            <View class="flex-row flex-wrap items-center gap-2">
              <Button
                testID="projects-directory-machine-local"
                class={`${mobilePressClass('control')} disabled:opacity-40`}
                style={chipStyle(!c.remoteTarget())}
                disabled={c.pending()}
                selected={!c.remoteTarget()}
                onPress={() => { void switchMachineInline(''); }}
              >
                <If when={switchingMachineId() === '__local__'} else={<Icon name="computer" size={14} color={!c.remoteTarget() ? fg() : mutedFg()} />}>
                  <View class={spinning() ? 'animate-spin' : undefined}><Icon name="loader-4" size={14} color={mutedFg()} /></View>
                </If>
                <Text class={!c.remoteTarget() ? 'text-xs font-semibold text-foreground' : 'text-xs font-medium text-muted-foreground'}>{t('remoteProjects.local')}</Text>
                <If when={!c.remoteTarget()}><Icon name="check" size={13} color={fg()} /></If>
              </Button>
              <Each of={c.machines()} key={m => m.id}>{m => {
                const selectable = () => canSelectMachine(m());
                const selected = () => c.remoteTarget()?.hostId === m().id;
                const switching = () => switchingMachineId() === m().id;
                return (
                  <Button
                    testID={`projects-directory-machine-${m().id}`}
                    class={`${mobilePressClass('control')} disabled:opacity-40`}
                    style={chipStyle(selected())}
                    disabled={c.pending() || !selectable()}
                    selected={selected()}
                    onPress={() => { void switchMachineInline(m().id); }}
                  >
                    <If when={switching()} else={
                      <View class="size-2 rounded-full" style={{ backgroundColor: selectable() ? onlineDot() : mutedFg(), opacity: selectable() ? 1 : 0.45 }} />
                    }>
                      <View class={spinning() ? 'animate-spin' : undefined}><Icon name="loader-4" size={14} color={mutedFg()} /></View>
                    </If>
                    <Text class={selected() ? 'text-xs font-semibold text-foreground' : 'text-xs font-medium text-muted-foreground'} style={{ numberOfLines: 1 }}>{m().name}</Text>
                    <If when={!selectable()}>
                      <Text class="text-muted-foreground" style={{ fontSize: 10 }}>{t(`remoteProjects.state.${m().state}`)}</Text>
                    </If>
                    <If when={selected()}><Icon name="check" size={13} color={fg()} /></If>
                  </Button>
                );
              }}</Each>
            </View>
          </View>
        </If>

        {/* Compact horizontal toolbar: machine chip (phone), multi-project toggle, clone toggle */}
        <View class="flex-row flex-wrap items-center gap-2">
          <If when={!wideLayout() && c.machines().length > 0}>
            <Button
              testID="projects-directory-machine"
              class={`${mobilePressClass('control')} disabled:opacity-40`}
              style={chipStyle(!!c.remoteTarget())}
              disabled={c.pending()}
              onPress={c.openMachinePicker}
            >
              <Icon name="computer" size={14} color={fg()} />
              <Text class="text-xs font-medium text-foreground" style={{ numberOfLines: 1 }}>{machineLabel()}</Text>
              <Icon name="arrow-down-s" size={13} color={mutedFg()} />
            </Button>
          </If>
          <View
            testID="projects-directory-workspace-toggle"
            role="checkbox"
            accessible
            class={`${mobilePressClass('control')} disabled:opacity-40`}
            style={chipStyle(c.workspace())}
            disabled={c.pending()}
            accessibilityLabel={t('directoryExplorerDialog.toggle.multipleProjects')}
            accessibilityState={{ checked: c.workspace() }}
            onPress={c.toggleWorkspace}
          >
            <Icon name={c.workspace() ? 'checkbox' : 'checkbox-blank'} size={15} color={c.workspace() ? fg() : mutedFg()} />
            <Text class={c.workspace() ? 'text-xs font-semibold text-foreground' : 'text-xs font-medium text-muted-foreground'}>{t('directoryExplorerDialog.toggle.multipleProjects')}</Text>
          </View>
          <If when={!c.workspace() && !c.remoteTarget()}>
            <Button
              testID="projects-directory-mode-toggle"
              class={`${mobilePressClass('control')} disabled:opacity-40`}
              style={chipStyle(c.clone())}
              disabled={c.pending()}
              onPress={() => { c.clone.set(!c.clone()); if (c.clone()) void c.loadIdentities(); }}
            >
              <Icon name={c.clone() ? 'folder-6' : 'git-branch'} size={14} color={c.clone() ? fg() : mutedFg()} />
              <Text class={c.clone() ? 'text-xs font-semibold text-foreground' : 'text-xs font-medium text-muted-foreground'}>{t(c.clone() ? 'directoryExplorerDialog.actions.addLocalProject' : 'directoryExplorerDialog.actions.cloneRepository')}</Text>
            </Button>
          </If>
        </View>

        {/* Workspace name & staged directories */}
        <If when={c.workspace()}>
          <View class="rounded-2xl bg-card p-3.5 gap-2.5" style={{ borderWidth: 0.5, borderColor: hairline() }}>
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                <Icon name="computer" size={14} color={mutedFg()} />
                <Text class="text-xs font-medium text-foreground" style={{ numberOfLines: 1 }}>{c.remoteTarget() ? machineLabel() : app.connection()?.label}</Text>
              </View>
              <If when={c.workspacePaths().length > 0}>
                <Text class="text-xs text-muted-foreground">{t('workspace.paths.count', { count: c.workspacePaths().length })}</Text>
              </If>
            </View>
            <Text class="text-xs text-muted-foreground" style={{ lineHeight: 16 }}>{t('workspace.paths.sameMachineHint')}</Text>
            <Input
              testID="projects-directory-workspace-name"
              class="min-h-10 px-3 py-2 rounded-xl text-foreground android:placeholder:text-foreground/70"
              style={{ backgroundColor: subtleFill(), borderWidth: 0.5, borderColor: hairline(), fontSize: 14 }}
              value={c.workspaceName()}
              disabled={c.pending()}
              maxLength={80}
              accessibilityLabel={t('workspace.create.namePlaceholder')}
              placeholder={t('workspace.create.namePlaceholder')}
              onChange={e => { c.workspaceName.set(e.value); c.error.set(''); }}
            />
            <If when={!!c.listedPath() && c.listedPath() === c.location().target && !c.browseError() && !staged(c.location().target)}>
              <Button
                testID="projects-directory-stage-current"
                class={`self-start flex-row items-center gap-1.5 px-3 py-1.5 rounded-lg ${mobilePressClass('control')} disabled:opacity-40`}
                style={{ backgroundColor: subtleFill(), borderWidth: 0.5, borderColor: hairline() }}
                disabled={c.pending()}
                onPress={() => c.toggleWorkspacePath(c.location().target)}
              >
                <Icon name="add" size={14} color={fg()} />
                <Text class="text-xs font-medium text-foreground">{t('workspace.create.stageDirAria', { name: nameOf(c.location().target) })}</Text>
              </Button>
            </If>
            <If when={c.workspacePaths().length > 0}>
              <View class="gap-1.5 pt-0.5">
                <Each of={c.workspacePaths()}>{(p, i) => (
                  <View class="flex-row items-center gap-2.5 rounded-xl px-3 py-2" style={{ backgroundColor: subtleFill(), borderWidth: 0.5, borderColor: hairline() }}>
                    <Icon name="folder-6" size={15} color={mutedFg()} />
                    <View class="flex-1 min-w-0">
                      <Text class="text-xs font-medium text-foreground" style={{ numberOfLines: 1 }}>{nameOf(p())}{i() === 0 && c.workspacePaths().length > 1 ? ` · ${t('workspace.paths.primaryBadge')}` : ''}</Text>
                      <Text class="text-muted-foreground" style={{ fontSize: 11, fontFamily: 'monospace', numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{formatDirectoryDisplay(p(), c.home())}</Text>
                    </View>
                    <Button
                      testID={`projects-directory-unstage:${p()}`}
                      class={`size-7 rounded-full items-center justify-center ${mobilePressClass('icon')} disabled:opacity-40`}
                      accessibilityLabel={t('workspace.paths.removeAria', { path: p() })}
                      disabled={c.pending()}
                      onPress={() => c.toggleWorkspacePath(p())}
                    >
                      <Icon name="close" size={14} color={mutedFg()} />
                    </Button>
                  </View>
                )}</Each>
              </View>
            </If>
          </View>
        </If>

        {/* Clone repository fields */}
        <If when={c.clone()}>
          <View class="rounded-2xl bg-card p-3.5 gap-2.5" style={{ borderWidth: 0.5, borderColor: hairline() }}>
            <View class="flex-row items-center gap-2.5 rounded-xl px-3 min-h-11" style={{ backgroundColor: subtleFill(), borderWidth: 0.5, borderColor: hairline() }}>
              <Icon name="git-branch" size={15} color={mutedFg()} />
              <Input
                testID="projects-clone-url"
                class="flex-1 min-h-10 text-foreground android:placeholder:text-foreground/70"
                style={{ fontFamily: 'monospace', fontSize: 13.5, backgroundColor: 'transparent', borderWidth: 0 }}
                value={c.remote()}
                disabled={c.pending()}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={t('directoryExplorerDialog.clone.remoteUrlPlaceholder')}
                onChange={e => c.remote.set(e.value)}
              />
            </View>
            <View class="flex-row items-center gap-2">
              <View class="flex-1 min-w-0">
                <Select
                  value={c.identity()}
                  items={c.identities().map(id => ({ value: id.id, title: id.name }))}
                  cleanable
                  searchable
                  disabled={c.pending()}
                  accessibilityLabel={t('gitView.header.identityTooltip')}
                  onChange={e => c.identity.set(e.value)}
                  trigger={
                    <View class="min-h-10 px-3 rounded-xl flex-row items-center justify-between gap-2" style={{ backgroundColor: subtleFill(), borderWidth: 0.5, borderColor: hairline() }}>
                      <Text class="text-xs font-medium text-foreground flex-1 min-w-0" style={{ numberOfLines: 1 }}>{c.identities().find(id => id.id === c.identity())?.name || t('gitView.header.noIdentity')}</Text>
                      <Icon name="arrow-down-s" size={14} color={mutedFg()} />
                    </View>
                  }
                  popupClass="bg-background rounded-t-3xl p-4"
                />
              </View>
              <Button
                class={`size-10 rounded-xl items-center justify-center ${mobilePressClass('icon')} disabled:opacity-40`}
                style={{ backgroundColor: subtleFill(), borderWidth: 0.5, borderColor: hairline() }}
                accessibilityLabel={t('layout.browserProvider.retry')}
                disabled={c.pending()}
                onPress={() => { void c.loadIdentities(); }}
              >
                <Icon name="refresh" size={16} color={mutedFg()} />
              </Button>
            </View>
          </View>
        </If>

        {/* Path input bar with inline refresh button */}
        <View class="flex-row items-center gap-2.5 rounded-xl bg-card pl-3 pr-1.5 min-h-11" style={{ borderWidth: 0.5, borderColor: hairline() }}>
          <Icon name="folder-add" size={16} color={mutedFg()} />
          <Input
            testID="projects-directory-path"
            class="flex-1 min-h-10 text-foreground android:placeholder:text-foreground/70"
            style={{ fontFamily: 'monospace', fontSize: 13.5, backgroundColor: 'transparent', borderWidth: 0 }}
            value={c.input()}
            disabled={c.pending()}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={t('directoryExplorerDialog.pathInput.placeholder')}
            onChange={e => c.edit(e.value)}
          />
          <Button
            testID="projects-directory-refresh"
            class={`size-8 rounded-lg items-center justify-center ${mobilePressClass('icon')} disabled:opacity-40`}
            accessibilityLabel={t('layout.browserProvider.retry')}
            disabled={c.pending()}
            onPress={() => { void (c.home() ? c.browse(true) : c.initialize()); }}
          >
            <View class={c.loading() && spinning() ? 'animate-spin' : undefined}>
              <Icon name="refresh" size={15} color={mutedFg()} />
            </View>
          </Button>
        </View>

        {/* Error banner (shown only when an error actually exists) */}
        <If when={!!c.error() || !!c.browseError()}>
          <View class="rounded-xl px-3.5 py-2.5 flex-row items-center gap-2.5" style={{ backgroundColor: dark() ? 'rgba(239, 68, 68, 0.14)' : 'rgba(220, 38, 38, 0.08)', borderWidth: 0.5, borderColor: dark() ? 'rgba(248, 113, 113, 0.28)' : 'rgba(220, 38, 38, 0.20)' }}>
            <Icon name="error-warning" size={16} color={String(token('destructive'))} />
            <View class="flex-1 min-w-0 gap-0.5">
              <If when={!!c.error()}><Text class="text-xs text-destructive">{c.error()}</Text></If>
              <If when={!!c.browseError()}><Text class="text-xs text-destructive">{c.browseError()}</Text></If>
            </View>
            <If when={!!c.browseError()}>
              <Button
                class={`h-7 px-2.5 rounded-lg items-center justify-center ${mobilePressClass('control')} disabled:opacity-40`}
                style={{ backgroundColor: subtleFill() }}
                disabled={c.pending()}
                onPress={() => { void (c.home() ? c.browse(true) : c.initialize()); }}
              >
                <Text class="text-xs font-medium text-foreground">{t('layout.browserProvider.retry')}</Text>
              </Button>
            </If>
          </View>
        </If>

        {/* Recent repositories section (iPad / wide local default view) */}
        <If when={visibleRecentRepos().length > 0}>
          <View class="gap-1.5">
            <Text class="text-xs font-medium text-muted-foreground" style={{ paddingLeft: 2 }}>{t('directoryExplorerDialog.browse.recentRepositories')}</Text>
            <View class="rounded-2xl bg-card overflow-hidden" style={{ borderWidth: 0.5, borderColor: hairline() }}>
              <Each of={visibleRecentRepos()} key={r => r.path}>{(repo, idx) => {
                const selected = () => normalize(c.location().target) === repo().path;
                return (
                  <View
                    class="flex-row items-center pl-3.5 pr-2.5 min-h-12"
                    style={{
                      borderTopWidth: idx() === 0 ? 0 : 0.5,
                      borderTopColor: hairline(),
                      backgroundColor: selected() ? subtleFill() : 'transparent',
                    }}
                  >
                    <Button
                      testID={`projects-directory-recent:${repo().path}`}
                      class={`flex-1 min-w-0 flex-row items-center gap-2.5 py-2.5 ${mobilePressClass('row')}`}
                      disabled={c.pending()}
                      onPress={() => c.edit(repo().path)}
                    >
                      <Icon name="folder-6" size={16} color={selected() ? fg() : mutedFg()} />
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{nameOf(repo().path)}</Text>
                        <Text class="text-muted-foreground" style={{ fontSize: 11, fontFamily: 'monospace', numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{formatRecentRepoParent(repo().path, c.home())}</Text>
                      </View>
                      <If when={!!repo().branch}>
                        <View class="flex-row items-center gap-1 rounded-md px-1.5 py-0.5 shrink-0" style={{ backgroundColor: subtleFill(), maxWidth: 116 }}>
                          <Icon name="git-branch" size={11} color={mutedFg()} />
                          <Text class="text-muted-foreground" style={{ fontSize: 11, fontFamily: 'monospace', numberOfLines: 1 }}>{repo().branch}</Text>
                        </View>
                      </If>
                    </Button>
                    <Button
                      class={`ml-2 h-7 px-2.5 rounded-full flex-row items-center gap-1 ${mobilePressClass('control')} disabled:opacity-40`}
                      style={{ backgroundColor: subtleFill() }}
                      disabled={c.pending()}
                      onPress={() => { void submit(repo().path, true); }}
                    >
                      <Icon name="add" size={13} color={fg()} />
                      <Text class="text-xs font-medium text-foreground">{t('directoryExplorerDialog.browse.quickAdd')}</Text>
                    </Button>
                  </View>
                );
              }}</Each>
            </View>
          </View>
        </If>

        {/* Directory browser section */}
        <View class="gap-1.5">
          <View class="flex-row items-center justify-between gap-2 px-0.5">
            <View class="flex-1 min-w-0 flex-row items-center gap-2">
              <Text class="text-xs font-medium text-muted-foreground shrink-0">{t('directoryExplorerDialog.browse.directories')}</Text>
              <If when={!!currentDirDisplay()}>
                <Text class="text-xs text-muted-foreground flex-1 min-w-0" style={{ fontFamily: 'monospace', numberOfLines: 1, textOverflow: 'ellipsis-middle', opacity: 0.8 }}>{currentDirDisplay()}</Text>
              </If>
            </View>
            <Button
              testID="projects-directory-show-hidden"
              class={`h-7 px-2 rounded-lg flex-row items-center gap-1.5 shrink-0 ${mobilePressClass('control')}`}
              style={{ backgroundColor: c.showHidden() ? activePillBg() : 'transparent' }}
              onPress={() => c.showHidden.set(!c.showHidden())}
            >
              <Icon name={c.showHidden() ? 'checkbox' : 'checkbox-blank'} size={13} color={c.showHidden() ? fg() : mutedFg()} />
              <Text class={c.showHidden() ? 'text-xs font-medium text-foreground' : 'text-xs text-muted-foreground'}>{t('directoryExplorerDialog.toggle.showHidden')}</Text>
            </Button>
          </View>

          <View class="rounded-2xl bg-card overflow-hidden" style={{ borderWidth: 0.5, borderColor: hairline() }}>
            <If when={c.location().parent !== '/' && !!c.location().parent}>
              <Button
                testID="projects-directory-parent"
                class={`flex-row items-center gap-2.5 px-3.5 min-h-11 ${mobilePressClass('row')} disabled:opacity-40`}
                style={{ borderBottomWidth: c.visibleEntries().length > 0 ? 0.5 : 0, borderBottomColor: hairline() }}
                disabled={c.pending()}
                onPress={c.parent}
              >
                <Icon name="arrow-left-s" size={16} color={mutedFg()} />
                <Text class="text-sm text-muted-foreground flex-1 min-w-0" style={{ numberOfLines: 1 }}>{t('directoryExplorerDialog.browse.parentDirectory')}</Text>
              </Button>
            </If>

            <If when={c.loading() && c.visibleEntries().length === 0}>
              <View role="progressbar" accessibilityLabel={t('common.loading')} class="items-center justify-center py-8">
                <View class={spinning() ? 'animate-spin' : undefined}><Icon name="loader-4" size={18} color={mutedFg()} /></View>
              </View>
            </If>

            <Each of={c.visibleEntries()}>{(e, idx) => (
              <View
                class="flex-row items-center pl-3.5 pr-2.5 min-h-11"
                style={{ borderTopWidth: idx() === 0 ? 0 : 0.5, borderTopColor: hairline() }}
              >
                <Button
                  testID={`projects-directory-browse:${e().path}`}
                  class={`flex-1 min-w-0 flex-row items-center gap-2.5 py-2.5 ${mobilePressClass('row')}`}
                  disabled={c.pending()}
                  onPress={() => c.navigate(e().path)}
                >
                  <Icon name="folder-6" size={16} color={mutedFg()} />
                  <Text class="flex-1 min-w-0 text-sm text-foreground" style={{ numberOfLines: 1 }}>{e().name}</Text>
                </Button>
                <If when={c.workspace()} else={() => (
                  <If when={added(e().path)} else={() => (
                    <Button
                      class={`ml-2 h-7 px-2.5 rounded-full flex-row items-center gap-1 ${mobilePressClass('control')} disabled:opacity-40`}
                      style={{ backgroundColor: subtleFill() }}
                      disabled={c.pending()}
                      onPress={() => { void submit(e().path, true); }}
                    >
                      <Icon name="add" size={13} color={fg()} />
                      <Text class="text-xs font-medium text-foreground">{t('directoryExplorerDialog.browse.quickAdd')}</Text>
                    </Button>
                  )}>
                    <View class="ml-2 px-2 py-0.5 rounded-full" style={{ backgroundColor: subtleFill() }}>
                      <Text class="text-xs text-muted-foreground">{t('directoryExplorerDialog.browse.addedBadge')}</Text>
                    </View>
                  </If>
                )}>
                  <View
                    testID={`projects-directory-stage:${e().path}`}
                    role="checkbox"
                    accessible
                    class={`ml-1 size-9 rounded-lg items-center justify-center ${mobilePressClass('control')} disabled:opacity-40`}
                    disabled={c.pending()}
                    accessibilityState={{ checked: staged(e().path) }}
                    accessibilityLabel={staged(e().path) ? t('workspace.paths.removeAria', { path: e().path }) : t('workspace.create.stageDirAria', { name: e().name })}
                    onPress={() => c.toggleWorkspacePath(e().path)}
                  >
                    <Icon name={staged(e().path) ? 'checkbox' : 'checkbox-blank'} size={18} color={staged(e().path) ? fg() : mutedFg()} />
                  </View>
                </If>
              </View>
            )}</Each>

            <If when={!c.loading() && !c.browseError() && c.visibleEntries().length === 0}>
              <View class="items-center justify-center py-8 px-4 gap-1.5">
                <Icon name="folder-open" size={22} color={mutedFg()} opacity={0.55} />
                <Text class="text-xs text-muted-foreground text-center">{t('directoryExplorerDialog.browse.empty')}</Text>
              </View>
            </If>
          </View>
        </View>
      </Scroll>

      {/* Sticky action footer */}
      <View
        class="bg-background"
        style={{
          borderTopWidth: 0.5,
          borderTopColor: hairline(),
          paddingTop: 12,
          paddingBottom: footerBottomPad(),
          paddingHorizontal: horizontalPad(),
        }}
      >
        <If when={wideLayout()} else={() => (
          <Button
            testID="projects-directory-submit"
            class={`min-h-11 px-4 rounded-xl flex-row items-center justify-center gap-2 ${mobilePressClass('control')} disabled:opacity-40`}
            style={{ backgroundColor: fg() }}
            disabled={submitDisabled()}
            onPress={() => { void submit(c.location().target); }}
          >
            <If when={c.pending()}><View class={spinning() ? 'animate-spin' : undefined}><Icon name="loader-4" size={15} color={bg()} /></View></If>
            <Text class="text-sm font-semibold" style={{ color: bg() }}>{submitLabel()}</Text>
          </Button>
        )}>
          <View class="flex-row items-center justify-between gap-3">
            <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
              <If when={!!targetPathDisplay()}>
                <Icon name={c.workspace() ? 'folder-open' : 'folder-6'} size={14} color={mutedFg()} />
                <Text class="text-xs text-muted-foreground flex-1 min-w-0" style={{ fontFamily: c.workspace() ? undefined : 'monospace', numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{targetPathDisplay()}</Text>
              </If>
            </View>
            <Button
              testID="projects-directory-submit"
              class={`h-10 px-5 rounded-xl flex-row items-center justify-center gap-2 shrink-0 ${mobilePressClass('control')} disabled:opacity-40`}
              style={{ backgroundColor: fg() }}
              disabled={submitDisabled()}
              onPress={() => { void submit(c.location().target); }}
            >
              <If when={c.pending()}><View class={spinning() ? 'animate-spin' : undefined}><Icon name="loader-4" size={14} color={bg()} /></View></If>
              <Text class="text-sm font-semibold" style={{ color: bg() }}>{submitLabel()}</Text>
            </Button>
          </View>
        </If>
      </View>
    </>}>
      {/* Phone machine picker step (styled grouped iOS card list) */}
      <Scroll class="flex-1" contentClass="gap-3" contentStyle={topPad()}>
        <If when={c.findingMachines()} else={() => <>
          <Text class="text-xs font-medium text-muted-foreground" style={{ paddingLeft: 2 }}>{t('remoteProjects.machine')}</Text>
          <View class="rounded-2xl bg-card overflow-hidden" style={{ borderWidth: 0.5, borderColor: hairline() }}>
            <Button
              testID="projects-directory-machine-local"
              class={`flex-row items-center gap-3 px-3.5 py-3 ${mobilePressClass('row')} disabled:opacity-40`}
              disabled={c.pending()}
              selected={!c.selectedMachine()}
              onPress={() => { c.chooseMachine(''); void c.enterMachine(); }}
            >
              <View class="size-9 rounded-xl items-center justify-center shrink-0" style={{ backgroundColor: subtleFill() }}>
                <Icon name="computer" size={18} color={fg()} />
              </View>
              <View class="flex-1 min-w-0">
                <Text class="text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{t('remoteProjects.local')}</Text>
              </View>
              <Icon name="arrow-right-s" size={16} color={mutedFg()} />
            </Button>
            <Each of={c.machines()} key={m => m.id}>{m => {
              const selectable = () => canSelectMachine(m());
              return (
                <Button
                  testID={`projects-directory-machine-${m().id}`}
                  class={`flex-row items-center gap-3 px-3.5 py-3 ${mobilePressClass('row')} disabled:opacity-40`}
                  style={{ borderTopWidth: 0.5, borderTopColor: hairline() }}
                  disabled={c.pending() || !selectable()}
                  selected={c.selectedMachine() === m().id}
                  onPress={() => { c.chooseMachine(m().id); void c.enterMachine(); }}
                >
                  <View class="size-9 rounded-xl items-center justify-center shrink-0" style={{ backgroundColor: subtleFill() }}>
                    <Icon name="computer" size={18} color={selectable() ? fg() : mutedFg()} />
                  </View>
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{m().name}</Text>
                    <View class="flex-row items-center gap-1.5">
                      <View class="size-1.5 rounded-full" style={{ backgroundColor: selectable() ? onlineDot() : mutedFg(), opacity: selectable() ? 1 : 0.45 }} />
                      <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{t(`remoteProjects.state.${m().state}`)}</Text>
                    </View>
                  </View>
                  <If when={selectable()}><Icon name="arrow-right-s" size={16} color={mutedFg()} /></If>
                </Button>
              );
            }}</Each>
          </View>
          <If when={!!c.error()}>
            <View class="rounded-xl px-3.5 py-2.5 flex-row items-center gap-2.5" style={{ backgroundColor: dark() ? 'rgba(239, 68, 68, 0.14)' : 'rgba(220, 38, 38, 0.08)', borderWidth: 0.5, borderColor: dark() ? 'rgba(248, 113, 113, 0.28)' : 'rgba(220, 38, 38, 0.20)' }}>
              <Icon name="error-warning" size={16} color={String(token('destructive'))} />
              <Text class="text-xs text-destructive flex-1">{c.error()}</Text>
            </View>
          </If>
        </>}>
          <View role="progressbar" accessibilityLabel={t('common.loading')} class="items-center justify-center py-10">
            <View class={spinning() ? 'animate-spin' : undefined}><Icon name="loader-4" size={18} color={mutedFg()} /></View>
          </View>
        </If>
      </Scroll>
    </If>
  </NavPage>;
}
