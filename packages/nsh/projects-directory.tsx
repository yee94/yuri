import { cleanup, computed, effect, lifecycle, reduceMotion, Scroll, signal, Text, untracked, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { NavPage } from './navigation-page';
import { NativeSelect as Select } from './native-select';
import { createProjectIdFromPath } from '../ui/src/lib/projectId';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import { getWorkspacePaths, isWorkspaceId, normalizeWorkspacePath } from '../ui/src/lib/workspacePaths';
import { parseHostCatalog, parseRemoteHost, parseRemoteProject, type HostCatalog, type RemoteHost, type RemoteProject } from '../ui/src/lib/remote-projects/types';
import { Icon } from './Icon';
import { t } from './i18n';
import { list, nameOf, projectsFrom, record, text, unwrap, type Project } from './model';
import { app, captureHostRequest, epoch } from './state';
import { bindRemoteRequest, type RemoteRuntimeTarget } from './runtime';
import { remoteProjectDraft, type RemoteProjectDraftTarget } from './projects-remote-catalog';

type Entry = { name: string; path: string };
type Identity = { id: string; name: string };
const normalize = (path: string) => normalizePath(path) ?? '';
const action = 'min-h-11 px-4 py-3 rounded-xl bg-secondary active:bg-accent items-center justify-center disabled:opacity-40';
const quiet = 'min-h-11 px-3 py-2 rounded-xl active:bg-accent items-center justify-center';
const field = 'min-h-12 px-3 py-3 rounded-xl bg-secondary text-foreground android:placeholder:text-foreground/70';
const isSingleProject = (project: { id: string; paths?: unknown }) => !isWorkspaceId(project.id) && (!Array.isArray(project.paths) || project.paths.length === 1);
const isAbsoluteDirectory = (path: string) => /^(\/|[A-Za-z]:\/)/.test(path);
const canSelectMachine = (host: RemoteHost) => host.available !== false && host.state !== 'unauthorized' && host.state !== 'incompatible' && host.capabilities?.remoteProjects !== false;

export function projectDirectoryLocation(input: string, home: string) {
  const value = input.trim().replace(/\\/g, '/');
  const absolute = value === '~' ? home : value.startsWith('~/') ? home + value.slice(1) : value;
  const separator = absolute.lastIndexOf('/');
  return { target: absolute ? normalize(absolute) : '', parent: absolute.endsWith('/') ? normalize(absolute) : separator === 0 ? '/' : separator > 0 ? normalize(absolute.slice(0, separator)) : '', filter: absolute.endsWith('/') ? '' : absolute.slice(separator + 1) };
}

/** Host filesystem, not the phone's filesystem. A failed read never authorizes mkdir. */
export function createProjectDirectoryController() {
  const request = captureHostRequest();
  const hubScope = app.runtimeScope();
  const home = signal(''), input = signal('~/'), entries = signal<Entry[]>([]), listedPath = signal('');
  const loading = signal(false), pending = signal(false), error = signal(''), browseError = signal('');
  const clone = signal(false), remote = signal(''), identity = signal<string | null>(null), identities = signal<Identity[]>([]);
  const workspace = signal(false), workspaceName = signal(''), workspacePaths = signal<string[]>([]);
  const catalog = signal<HostCatalog | null>(null), findingMachines = signal(false), machineStep = signal(false), selectedMachine = signal('');
  const remoteTarget = signal<RemoteRuntimeTarget | null>(null);
  const machines = computed(() => hubScope && catalog()?.supported ? catalog()!.hosts.filter(host => host.available !== false) : []);
  const showHidden = signal(false), missingPath = signal('');
  const prepared = signal<{ key: string; path: string } | null>(null);
  const generation = epoch();
  let alive = true, browseRevision = 0, requestedPath = '';
  let workspaceRequest: { payload: string; id: string } | undefined;
  const current = () => alive && generation === epoch();
  const scope = () => { const started = epoch(); return () => current() && started === epoch(); };
  const location = computed(() => projectDirectoryLocation(input(), home()));
  const directoryRequest = () => {
    const target = remoteTarget();
    return target ? bindRemoteRequest(hubScope, target) : request;
  };
  const visibleEntries = computed(() => listedPath() === location().parent ? entries().filter(entry => entry.name.toLowerCase().startsWith(location().filter.toLowerCase()) && (showHidden() || location().filter.startsWith('.') || !entry.name.startsWith('.'))) : []);
  async function browse(force = false) {
    if (!current() || machineStep() || !home() || !location().parent) return;
    const path = location().parent;
    if (!force && loading() && path === requestedPath) return;
    const revision = ++browseRevision;
    if (!force && path === listedPath()) { requestedPath = ''; loading.set(false); browseError.set(''); missingPath.set(''); return; }
    const valid = scope(); requestedPath = path; loading.set(true); browseError.set(''); missingPath.set('');
    try {
      const value = record(await directoryRequest()(`/api/fs/list?path=${encodeURIComponent(path)}`));
      if (!Array.isArray(value.entries)) throw new Error('Invalid directory listing');
      const rows = list(value.entries).filter(row => row.isDirectory === true).map(row => ({ name: text(row.name), path: text(row.path) }));
      if (rows.some(row => !row.name || !row.path)) throw new Error('Invalid directory entry');
      if (valid() && revision === browseRevision) { entries.set(rows.sort((a, b) => a.name.localeCompare(b.name))); listedPath.set(path); }
    } catch (failure) {
      if (valid() && revision === browseRevision) { browseError.set(String(failure)); if (record(failure).status === 404) missingPath.set(path); }
    } finally { if (valid() && revision === browseRevision) { requestedPath = ''; loading.set(false); } }
  }
  async function initialize() {
    if (!current()) return;
    const valid = scope(); loading.set(true); error.set('');
    try {
      const value = record(await directoryRequest()('/api/fs/home'));
      const path = normalize(text(value.home));
      if (!path) throw new Error('Invalid filesystem home');
      if (valid()) { home.set(path); await browse(true); }
    } catch (failure) { if (valid()) error.set(String(failure)); }
    finally { if (valid()) loading.set(false); }
  }
  async function discoverMachines() {
    if (!current()) return;
    const valid = scope();
    findingMachines.set(true);
    try {
      if (hubScope) {
        const snapshot = parseHostCatalog(await request('/api/hosts'));
        if (!valid()) return;
        catalog.set(snapshot);
        if (machines().length) { machineStep.set(true); return; }
      }
    } catch {
      // A Hub without remote discovery still owns its local filesystem.
    } finally { if (valid()) findingMachines.set(false); }
    if (valid()) await initialize();
  }
  function openMachinePicker() {
    if (!current() || pending() || !machines().length) return;
    browseRevision++;
    requestedPath = '';
    loading.set(false);
    machineStep.set(true);
    error.set('');
  }
  function chooseMachine(id: string) {
    if (!current() || pending() || !machineStep()) return;
    if (id && !machines().some(host => host.id === id && canSelectMachine(host))) return;
    selectedMachine.set(id); error.set('');
  }
  function enterDirectory(target: RemoteRuntimeTarget | null) {
    const previous = remoteTarget();
    if (previous?.hubId !== target?.hubId || previous?.hostId !== target?.hostId || previous?.instanceId !== target?.instanceId || previous?.scopeGeneration !== target?.scopeGeneration) {
      home.set(''); input.set('~/'); entries.set([]); listedPath.set(''); browseError.set(''); missingPath.set('');
      workspace.set(false); workspaceName.set(''); workspacePaths.set([]);
      clone.set(false); remote.set(''); identity.set(null); identities.set([]); prepared.set(null);
      workspaceRequest = undefined;
    }
    remoteTarget.set(target);
    machineStep.set(false);
  }
  async function enterMachine() {
    if (!current() || pending() || !machineStep()) return;
    const valid = scope(), machineID = selectedMachine(), snapshot = catalog();
    if (!machineID) { enterDirectory(null); await initialize(); return; }
    const selected = machines().find(host => host.id === machineID);
    if (!selected || !canSelectMachine(selected) || !snapshot || !hubScope) return;
    pending.set(true); error.set('');
    try {
      const connected = parseRemoteHost(record(await request(`/api/hosts/${encodeURIComponent(machineID)}/connect`, 'POST')).host);
      if (!valid()) return;
      const confirmed = parseHostCatalog(await request('/api/hosts'));
      if (!valid()) return;
      const host = confirmed.hosts.find(host => host.id === machineID);
      if (!confirmed.supported || confirmed.hubId !== snapshot.hubId || connected.id !== machineID
        || !connected.instanceId || (selected.instanceId && selected.instanceId !== connected.instanceId)
        || !host || !canSelectMachine(host) || host.instanceId !== connected.instanceId
        || (connected.scopeGeneration && host.scopeGeneration !== connected.scopeGeneration)) {
        throw new Error(t('remoteProjects.host-unavailable'));
      }
      catalog.set(confirmed);
      enterDirectory({ hubId: confirmed.hubId, hostId: machineID, instanceId: host.instanceId, ...(host.scopeGeneration ? { scopeGeneration: host.scopeGeneration } : {}) });
      await initialize();
    } catch (failure) { if (valid()) error.set(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (valid()) pending.set(false); }
  }
  async function loadIdentities() {
    if (!current() || remoteTarget() || machineStep()) return;
    const valid = scope();
    try {
      const value = await request('/api/git/identities');
      if (!Array.isArray(value)) throw new Error('Invalid Git identities');
      if (valid()) identities.set(list(value).map(row => ({ id: text(row.id), name: text(row.name) })).filter(row => row.id));
    } catch (failure) { if (valid()) error.set(String(failure)); }
  }
  function edit(value: string) { input.set(value); void browse(); }
  function navigate(path: string) { edit(normalize(path) + (normalize(path) === '/' ? '' : '/')); }
  function parent() { const path = location().parent; if (path && path !== '/') navigate(path.slice(0, path.lastIndexOf('/')) || '/'); }
  function toggleWorkspace() {
    if (!current() || pending()) return;
    workspace.set(!workspace());
    if (workspace()) clone.set(false);
    error.set('');
  }
  function toggleWorkspacePath(path: string) {
    if (!current() || pending() || !workspace() || machineStep()) return;
    const normalized = normalizeWorkspacePath(path);
    if (!isAbsoluteDirectory(normalized)) return;
    const paths = workspacePaths();
    workspacePaths.set(paths.includes(normalized) ? paths.filter(entry => entry !== normalized) : [...paths, normalized]);
    error.set('');
  }
  const canAddWorkspace = () => current() && !pending() && workspace() && !machineStep()
    && (!remoteTarget() || (!!home() && workspacePaths().length > 0));
  async function addWorkspace() {
    if (remoteTarget() || !canAddWorkspace()) return;
    const label = workspaceName().trim();
    if (!label) { error.set(t('workspace.create.nameRequired')); return; }
    const valid = scope(), paths = workspacePaths();
    pending.set(true); error.set('');
    try {
      const result = record(await request('/api/yuri/workspaces', 'POST', { paths, label, activate: true, prepend: true, createWorkspace: true }));
      if (!valid()) return;
      const receipt = record(result.project), settings = record(result.settings);
      const projectID = text(receipt.id), receiptPaths = receipt.paths;
      if (!isWorkspaceId(projectID) || !Array.isArray(receiptPaths) || !Array.isArray(settings.projects)) {
        throw new Error(t('directoryExplorerDialog.toast.failedToAddProject'));
      }
      const confirmed = projectsFrom(settings);
      const added = confirmed.find(project => project.id === projectID);
      const canonicalPaths = added && getWorkspacePaths(added);
      if (!added?.paths || !canonicalPaths || settings.activeProjectId !== projectID
        || added.path !== receipt.path || added.name !== label
        || canonicalPaths.length !== added.paths.length || (paths.length === 0) !== (canonicalPaths.length === 0)
        || (canonicalPaths.length > 0 && canonicalPaths[0] !== added.path)
        || canonicalPaths.length !== receiptPaths.length || canonicalPaths.some((path, index) => path !== receiptPaths[index])) {
        throw new Error(t('directoryExplorerDialog.toast.failedToAddProject'));
      }
      app.projects.set(confirmed);
      workspaceName.set(''); workspacePaths.set([]);
      return added;
    } catch (failure) { if (valid()) error.set(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (valid()) pending.set(false); }
  }
  async function addRemoteProject(path: string): Promise<RemoteProject | undefined> {
    const target = remoteTarget();
    if (!current() || pending() || !target || machineStep() || !home()) return;
    const valid = scope(), send = bindRemoteRequest(hubScope, target);
    const paths = workspacePaths(), label = workspaceName().trim(), workspaceMode = workspace();
    const selectedPath = normalizeWorkspacePath(path);
    if (workspaceMode ? !canAddWorkspace() : !isAbsoluteDirectory(selectedPath)) return;
    if (workspaceMode && !label) { error.set(t('workspace.create.nameRequired')); return; }
    pending.set(true); error.set('');
    try {
      let body: { path: string } | { paths: string[]; label: string; workspaceRequestId: string } = { path: selectedPath };
      if (workspaceMode) {
        const payload = JSON.stringify([target.hubId, target.hostId, target.instanceId, target.scopeGeneration, paths, label]);
        if (workspaceRequest?.payload !== payload) workspaceRequest = { payload, id: crypto.randomUUID().replace(/-/g, '') };
        body = { paths, label, workspaceRequestId: workspaceRequest.id };
      } else if (prepared()?.path !== selectedPath) {
        try {
          const result = record(await send(`/api/fs/list?path=${encodeURIComponent(selectedPath)}`));
          if (!Array.isArray(result.entries)) throw new Error(t('directoryExplorerDialog.toast.unableToAccessDirectory'));
        } catch (failure) {
          if (!valid()) return;
          if (record(failure).status !== 404) throw failure;
          const result = record(await send('/api/fs/mkdir', 'POST', { path: selectedPath }));
          if (result.success !== true || normalize(text(result.path)) !== selectedPath) throw new Error(t('directoryExplorerDialog.toast.failedToAddProject'));
        }
        if (!valid()) return;
        prepared.set({ key: selectedPath, path: selectedPath });
      }
      if (!valid()) return;
      const result = record(await send('/projects', 'POST', body));
      if (!valid()) return;
      const project = parseRemoteProject(result.project);
      if (project.hostId !== target.hostId || project.remoteState !== 'ok' || (project.instanceId && project.instanceId !== target.instanceId)
        || ('paths' in body && (project.remoteProjectId !== `ws_${body.workspaceRequestId}` || !project.paths?.length || project.paths[0] !== project.path))) {
        throw new Error(t('directoryExplorerDialog.toast.failedToAddProject'));
      }
      prepared.set(null);
      return { ...project, hubId: target.hubId, instanceId: target.instanceId };
    } catch (failure) { if (valid()) error.set(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (valid()) pending.set(false); }
  }
  async function add(path: string, options: { clone?: boolean; quick?: boolean } = {}) {
    if (!current() || pending() || !home() || workspace() || remoteTarget() || machineStep()) return;
    const valid = scope(), target = normalize(path);
    if (!path.trim() || !isAbsoluteDirectory(target)) { error.set(t('directoryExplorerDialog.toast.selectValidDirectoryPath')); return; }
    if (options.clone && !remote().trim()) { error.set(t('directoryExplorerDialog.toast.cloneUrlRequired')); return; }
    const remoteUrl = remote().trim(), gitIdentityId = identity();
    const key = JSON.stringify([target, options.clone ? remoteUrl : null, options.clone ? gitIdentityId : null]);
    pending.set(true); error.set('');
    try {
      let selected = target;
      if (prepared()?.key === key) selected = prepared()!.path;
      else if (options.clone) {
        const result = record(await request('/api/fs/clone', 'POST', { remoteUrl, destinationPath: target, gitIdentityId }));
        if (!valid()) return;
        if (result.success !== true || !text(result.path)) throw new Error('Invalid clone result');
        selected = normalize(text(result.path)); prepared.set({ key, path: selected });
      } else {
        try {
          const result = record(await request(`/api/fs/list?path=${encodeURIComponent(target)}`));
          if (!Array.isArray(result.entries)) throw new Error('Invalid directory listing');
        } catch (failure) {
          if (!valid()) return;
          if (record(failure).status !== 404 || options.quick) throw failure;
          const result = record(await request('/api/fs/mkdir', 'POST', { path: target }));
          if (!valid()) return;
          if (result.success !== true || normalize(text(result.path)) !== target) throw new Error('Invalid mkdir result');
        }
        if (!valid()) return;
        prepared.set({ key, path: selected });
      }
      if (!valid()) return;
      // A clone/mkdir checkpoint survives a failed registry write: Retry must not clone twice.
      const settings = record(unwrap(await request('/api/config/settings')));
      if (!valid()) return;
      if (!Array.isArray(settings.projects)) throw new Error('Invalid project catalog');
      const rows = list(settings.projects), existing = rows.find(row => isSingleProject({ id: text(row.id), paths: row.paths }) && normalize(text(row.path)) === selected);
      const projectID = existing ? text(existing.id) : createProjectIdFromPath(selected);
      if (!projectID) throw new Error(t('directoryExplorerDialog.toast.selectValidDirectoryPath'));
      const now = Date.now();
      const project = existing ?? { id: projectID, path: selected, label: nameOf(selected), addedAt: now, lastOpenedAt: now };
      const result = record(unwrap(await request('/api/config/settings', 'PUT', { projects: existing ? rows : [project, ...rows], activeProjectId: projectID })));
      if (!valid()) return;
      if (!Array.isArray(result.projects)) throw new Error('Invalid saved project catalog');
      const confirmed = projectsFrom(result), added = confirmed.find(row => row.id === projectID && normalize(row.path) === selected);
      if (!added) throw new Error('Project registration was not confirmed');
      app.projects.set(confirmed); prepared.set(null); return added;
    } catch (failure) { if (valid()) error.set(String(failure)); }
    finally { if (valid()) pending.set(false); }
  }
  function dispose() { alive = false; browseRevision++; }
  cleanup(dispose);
  return { home, input, entries, listedPath, loading, pending, error, browseError, clone, remote, identity, identities, showHidden, prepared, missingPath, workspace, workspaceName, workspacePaths, location, visibleEntries, current, initialize, browse, edit, navigate, parent, add, addWorkspace, canAddWorkspace, toggleWorkspace, toggleWorkspacePath, loadIdentities, dispose,
    machines, findingMachines, machineStep, selectedMachine, remoteTarget, discoverMachines, openMachinePicker, chooseMachine, enterMachine, addRemoteProject };
}

export interface ProjectDirectoryProps {
  /** Quick-add keeps this page; a confirmed primary add opens the native new-session draft. */
  onAdded: (project: Project, options: { openDraft: boolean }) => void;
  onRemoteAdded?: (draft: RemoteProjectDraftTarget, options: { openDraft: boolean }) => void;
  headerVisible?: boolean;
  active?: boolean;
  onPendingChange?: (pending: boolean) => void;
}

export function ProjectDirectoryPage(props: ProjectDirectoryProps) {
  const controller = createProjectDirectoryController();
  effect(() => { props.onPendingChange?.(controller.pending()); });
  effect(() => { app.connection(); untracked(() => { void (props.onRemoteAdded ? controller.discoverMachines() : controller.initialize()); }); });
  const added = (path: string) => !controller.remoteTarget() && app.projects().some(project => isSingleProject(project) && normalize(project.path) === normalize(path));
  const machineLabel = () => controller.machines().find(host => host.id === controller.remoteTarget()?.hostId)?.name ?? t('remoteProjects.local');
  const staged = (path: string) => controller.workspacePaths().includes(normalizeWorkspacePath(path));
  async function submit(path: string, quick = false) {
    const remote = controller.remoteTarget();
    if (remote) {
      const project = await controller.addRemoteProject(path);
      if (project && controller.current() && controller.remoteTarget() === remote) props.onRemoteAdded?.(remoteProjectDraft(project, remote, machineLabel()), { openDraft: !quick });
      return;
    }
    const project = !quick && controller.workspace() ? await controller.addWorkspace() : await controller.add(path, { clone: !quick && controller.clone(), quick });
    if (project && controller.current()) props.onAdded(project, { openDraft: !quick });
  }
  const createTarget = () => controller.missingPath() === controller.location().target || (controller.listedPath() === controller.location().parent && !!controller.location().filter && !controller.entries().some(entry => entry.name === controller.location().filter));
  const submitDisabled = () => controller.workspace() ? !controller.canAddWorkspace()
    : controller.pending() || !controller.home() || !controller.location().target || added(controller.location().target) || (controller.clone() && !controller.remote().trim());
  const submitLabel = () => {
    if (controller.pending()) return t(controller.clone() ? 'directoryExplorerDialog.actions.cloning' : 'directoryExplorerDialog.actions.adding');
    if (controller.workspace()) return t('workspace.create.submit');
    if (added(controller.location().target)) return t('directoryExplorerDialog.actions.alreadyAdded');
    if (controller.clone()) return t('directoryExplorerDialog.actions.cloneAndAdd');
    return t(createTarget() ? 'directoryExplorerDialog.actions.createAndAdd' : 'directoryExplorerDialog.actions.addProject');
  };
  return <NavPage title={t('directoryExplorerDialog.title')} headerVisible={props.headerVisible} overlayContent={props.headerVisible !== false} headerBackTitle="" popOnBack={!controller.pending()} popOnSwipe={!controller.pending()} class="flex-1 bg-background">
    <If when={controller.findingMachines() || controller.machineStep()} else={() => <>
    <Scroll class="flex-1" contentClass="p-4 gap-4" contentStyle={androidNavigationHeaderTopInset() > 0 ? { paddingTop: 16 + androidNavigationHeaderTopInset() } : undefined}>
      <Text class="text-sm text-muted-foreground">{t('directoryExplorerDialog.description')}</Text>
      <If when={controller.machines().length > 0}><Button testID="projects-directory-machine" class={`${quiet} flex-row gap-2`} disabled={controller.pending()} onPress={controller.openMachinePicker}><Icon name="computer" size={16} /><Text class="text-foreground">{machineLabel()}</Text></Button></If>
      <View testID="projects-directory-workspace-toggle" role="checkbox" accessible class={`${quiet} flex-row gap-2`} disabled={controller.pending()}
        accessibilityLabel={t('directoryExplorerDialog.toggle.multipleProjects')} accessibilityState={{ checked: controller.workspace() }} onPress={controller.toggleWorkspace}>
        <Icon name={controller.workspace() ? 'checkbox' : 'checkbox-blank'} size={16} />
        <Text class="text-foreground">{t('directoryExplorerDialog.toggle.multipleProjects')}</Text>
      </View>
      <If when={controller.workspace()}><View class="gap-2">
        <Text class="text-sm text-muted-foreground">{controller.remoteTarget() ? machineLabel() : app.connection()?.label}</Text>
        <Text class="text-sm text-muted-foreground">{t('workspace.paths.sameMachineHint')}</Text>
        <Input testID="projects-directory-workspace-name" class={field} value={controller.workspaceName()} disabled={controller.pending()} maxLength={80}
          accessibilityLabel={t('workspace.create.namePlaceholder')} placeholder={t('workspace.create.namePlaceholder')}
          onChange={event => { controller.workspaceName.set(event.value); controller.error.set(''); }} />
      </View></If>
      <Input testID="projects-directory-path" class={field} value={controller.input()} disabled={controller.pending()} autoCapitalize="none" autoCorrect={false} placeholder={t('directoryExplorerDialog.pathInput.placeholder')} onChange={event => controller.edit(event.value)} />
      <If when={controller.workspace()}>
        <If when={!!controller.listedPath() && controller.listedPath() === controller.location().target && !controller.browseError() && !staged(controller.location().target)}>
          <Button testID="projects-directory-stage-current" class={quiet} disabled={controller.pending()} onPress={() => controller.toggleWorkspacePath(controller.location().target)}><Text class="text-foreground">{t('workspace.create.stageDirAria', { name: nameOf(controller.location().target) })}</Text></Button>
        </If>
        <Each of={controller.workspacePaths()}>{(path, index) => <View class="flex-row items-center gap-2 bg-card rounded-xl px-3">
          <View class="flex-1 py-2">
            <Text class="text-foreground">{nameOf(path())}{index() === 0 && controller.workspacePaths().length > 1 ? ` · ${t('workspace.paths.primaryBadge')}` : ''}</Text>
            <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{path()}</Text>
          </View>
          <Button testID={`projects-directory-unstage:${path()}`} class={quiet} disabled={controller.pending()}
            accessibilityLabel={t('workspace.paths.removeAria', { path: path() })} onPress={() => controller.toggleWorkspacePath(path())}><Icon name="close" size={16} /></Button>
        </View>}</Each>
      </If>
      <If when={!controller.workspace() && !controller.remoteTarget()}><Button testID="projects-directory-mode-toggle" class={quiet} disabled={controller.pending()} onPress={() => { controller.clone.set(!controller.clone()); if (controller.clone()) void controller.loadIdentities(); }}><Text class="text-foreground">{t(controller.clone() ? 'directoryExplorerDialog.actions.addLocalProject' : 'directoryExplorerDialog.actions.cloneRepository')}</Text></Button></If>
      <If when={controller.clone()}><View class="gap-3">
        <Input testID="projects-clone-url" class={field} value={controller.remote()} disabled={controller.pending()} autoCapitalize="none" autoCorrect={false} placeholder={t('directoryExplorerDialog.clone.remoteUrlPlaceholder')} onChange={event => controller.remote.set(event.value)} />
        <Select value={controller.identity()} items={controller.identities().map(identity => ({ value: identity.id, title: identity.name }))} cleanable searchable disabled={controller.pending()} accessibilityLabel={t('gitView.header.identityTooltip')} onChange={event => controller.identity.set(event.value)} trigger={<View class={action}><Text class="text-foreground">{controller.identities().find(identity => identity.id === controller.identity())?.name || t('gitView.header.noIdentity')}</Text></View>} popupClass="bg-background rounded-t-3xl p-4" />
        <Button class={quiet} disabled={controller.pending()} onPress={() => { void controller.loadIdentities(); }}><Text class="text-foreground">{t('layout.browserProvider.retry')}</Text></Button>
      </View></If>
      <If when={controller.error()}><Text class="text-sm text-destructive">{controller.error()}</Text></If>
      <If when={controller.browseError()}><Text class="text-sm text-destructive">{controller.browseError()}</Text></If>
      <Button class={quiet} disabled={controller.pending()} onPress={() => { void (controller.home() ? controller.browse(true) : controller.initialize()); }}><Icon name="refresh" size={18} /><Text class="text-foreground">{t('layout.browserProvider.retry')}</Text></Button>
      <View class="flex-row items-center gap-2"><Text class="flex-1 text-sm text-muted-foreground">{t('directoryExplorerDialog.browse.directories')}</Text><Button class={quiet} onPress={() => controller.showHidden.set(!controller.showHidden())}><Text class="text-foreground">{t('directoryExplorerDialog.toggle.showHidden')}{controller.showHidden() ? ' ✓' : ''}</Text></Button></View>
      <If when={controller.location().parent !== '/' && !!controller.location().parent}><Button class={quiet} disabled={controller.pending()} onPress={controller.parent}><Icon name="arrow-up-s" size={18} /><Text class="text-foreground">{t('directoryExplorerDialog.browse.parentDirectory')}</Text></Button></If>
      <Each of={controller.visibleEntries()}>{entry => <View class="flex-row items-center gap-2 bg-card rounded-xl">
        <Button testID={`projects-directory-browse:${entry().path}`} class={`flex-1 ${quiet}`} disabled={controller.pending()} onPress={() => controller.navigate(entry().path)}><Text class="text-foreground">{entry().name}</Text></Button>
        <If when={controller.workspace()} else={() => <Button class={quiet} disabled={controller.pending() || added(entry().path)} onPress={() => { void submit(entry().path, true); }}><Text class="text-foreground">{t(added(entry().path) ? 'directoryExplorerDialog.browse.addedBadge' : 'directoryExplorerDialog.browse.quickAdd')}</Text></Button>}>
          <View testID={`projects-directory-stage:${entry().path}`} role="checkbox" accessible class={`${quiet} min-w-11`} disabled={controller.pending()} accessibilityState={{ checked: staged(entry().path) }}
            accessibilityLabel={staged(entry().path) ? t('workspace.paths.removeAria', { path: entry().path }) : t('workspace.create.stageDirAria', { name: entry().name })}
            onPress={() => controller.toggleWorkspacePath(entry().path)}><Icon name={staged(entry().path) ? 'checkbox' : 'checkbox-blank'} size={18} /></View>
        </If>
      </View>}</Each>
      <If when={!controller.loading() && !controller.browseError() && controller.visibleEntries().length === 0}><Text class="text-muted-foreground">{t('directoryExplorerDialog.browse.empty')}</Text></If>
    </Scroll>
    <View class="p-4 border-t border-border"><Button testID="projects-directory-submit" class={action} disabled={submitDisabled()} onPress={() => { void submit(controller.location().target); }}><Text class="text-foreground">{submitLabel()}</Text></Button></View>
    </>}>
      <Scroll class="flex-1" contentClass="p-4 gap-2" contentStyle={androidNavigationHeaderTopInset() > 0 ? { paddingTop: 16 + androidNavigationHeaderTopInset() } : undefined}>
        <If when={controller.findingMachines()} else={() => <>
          <Text class="text-sm text-muted-foreground">{t('remoteProjects.machine')}</Text>
          <Button testID="projects-directory-machine-local" class={action} disabled={controller.pending()} selected={!controller.selectedMachine()} onPress={() => { controller.chooseMachine(''); void controller.enterMachine(); }}><Text class="text-foreground">{t('remoteProjects.local')}</Text></Button>
          <Each of={controller.machines()} key={machine => machine.id}>{machine => <Button testID={`projects-directory-machine-${machine().id}`} class={action} disabled={controller.pending() || !canSelectMachine(machine())} selected={controller.selectedMachine() === machine().id} onPress={() => { controller.chooseMachine(machine().id); void controller.enterMachine(); }}>
            <Text class="text-foreground">{machine().name}</Text><Text class="text-xs text-muted-foreground">{t(`remoteProjects.state.${machine().state}`)}</Text>
          </Button>}</Each>
          <If when={!!controller.error()}><Text class="text-sm text-destructive">{controller.error()}</Text></If>
        </>}><View role="progressbar" accessibilityLabel={t('common.loading')} class="items-center py-4"><View class={props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="loader-4" size={16} /></View></View></If>
      </Scroll>
    </If>
  </NavPage>;
}
