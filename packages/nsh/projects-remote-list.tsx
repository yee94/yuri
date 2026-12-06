import { cleanup, colorScheme, computed, effect, host, keyboardFrame, Overlay, Picker, platform, safeArea, Scroll, signal, Text, token, untracked, View } from 'nsh';
import { AlertDialog, Button, Input } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { Haptics } from 'nsh/mobile';
import { Icon } from './Icon';
import { nativeAppearance, nativeDensity } from './appearance';
import { androidFlatSurface } from './glass-surface';
import { t } from './i18n';
import { id, nameOf, record, runtimeEventFrom, text } from './model';
import { createPageOperations } from './page-operations';
import { configuredProjectIcon, projectHomeControl, projectHomeDensityGeometry, projectHomeDivider, projectHomeGeometry, projectHomeSurface } from './projects-presentation';
import { createRemoteProjectCatalog, readRemoteSessionPage, type RemoteProjectDraftTarget, type RemoteProjectEntry, type RemoteProjectSessionTarget } from './projects-remote-catalog';
import { bindRemoteRequest, observeRemoteCatalog, query, type RemoteRuntimeTarget } from './runtime';
import { formatRelativeShort } from '../ui/src/lib/time-format-core';
import { NativeSheet } from './native-sheet';
import { NativeToast, type ToastMessage } from './error-notice';
import { ProjectsTaskCard, taskProjectIconColor, type TaskRailAction } from './projects-task-card';
import { NativeProjectIcon } from './projects-icon';
import { resolveMobileSessionIndicator } from '../ui/src/mobile/projects/mobileSessionIndicator';
import { readRemoteTaskRunStartedAt } from '../ui/src/lib/remote-projects/summaries';
import { locationSessionKey } from '../ui/src/lib/remote-projects/location';
import { parseRemoteProject, type RemoteProject } from '../ui/src/lib/remote-projects/types';
import { normalizeDirectoryKey } from '../ui/src/lib/pathNormalization';
import { orderProjectsById, sortProjectEntries } from '../ui/src/lib/projectOrder';
import type { ProjectEntry } from '../ui/src/lib/api/types';
import { runtimeScopeFrom, sameRuntimeScope } from './runtime-scope';
import { formatWorktreeFooterLabel } from '../ui/src/lib/worktrees/sessionWorktreeMetadata';
import { ProjectsSessionIndicator } from './projects-attention-indicator';
import { archiveWorktreeSessions, createWorktreeForm, requestWorktree } from './projects-worktree-form';
import { NativeWorktreeFields } from './projects-worktree-fields';
import { SettingsGroup, SettingsRow, SettingsSelect, SettingsTextInput, SettingsToggleRow, settingsAction } from './settings-controls';
import { settingsProjectColors, settingsProjectIcons } from './settings-projects-core';
import { ProjectWorkspaceFields } from './settings-projects-workspace';
import { listWorkspaceDirectory, sameWorkspacePaths } from './settings-projects-workspace-core';
import { app, epoch } from './state';
import { createProjectsSessionDrag, type ProjectsOrderScroll, type ProjectsSessionDragProjection, type ProjectsSessionGeometry } from './projects-order-touch';
import type { RemoteHostSummaries } from '../ui/src/lib/remote-projects/summaries';

const dimensions = computed(() => projectHomeDensityGeometry(nativeAppearance.current()?.padding, platform.os));
const muted = () => String(token('muted-foreground'));
const dark = () => colorScheme() === 'dark';
const rowPress = () => ({ backgroundColor: projectHomeDivider(token('foreground'), dark(), 'press') });
const sameTarget = (a: RemoteRuntimeTarget | undefined, b: RemoteRuntimeTarget) => !!a && a.hubId === b.hubId && a.hostId === b.hostId
  && a.instanceId === b.instanceId && a.scopeGeneration === b.scopeGeneration;

export function createRemoteProjectsList(active: () => boolean, archived = () => false) {
  const operations = createPageOperations(active);
  const revision = signal(0);
  let sequence = 0;
  const projectStates = new Map<string, ReturnType<ReturnType<typeof createRemoteProjectCatalog>['projectState']>>();
  const catalog = createRemoteProjectCatalog(() => { projectStates.clear(); revision.set(++sequence); });
  const entries = computed(() => { revision(); return operations.displayCurrent() ? catalog.entries() : []; });
  const layout = computed(() => { revision(); return operations.displayCurrent() ? catalog.layout() : null; });
  const sortOrder = computed(() => { revision(); return operations.displayCurrent() ? catalog.sortOrder() : undefined; });
  function orderProjects<T extends ProjectEntry>(projects: T[]) {
    return sortProjectEntries(orderProjectsById(projects, layout()?.order), sortOrder());
  }
  const orderedEntries = computed(() => orderProjects(entries().map(entry => ({ ...entry.project, entry }))).map(item => item.entry));
  const layoutError = signal<ToastMessage | null>(null);
  let layoutWrites = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopCatalog: (() => void) | undefined;
  function invalidate() {
    catalog.invalidate();
    if (!operations.current() || timer) return;
    timer = setTimeout(() => { timer = undefined; void catalog.refresh(false); }, 150);
  }
  const stop = host.on('runtime.event', payload => {
    const scope = operations.operation()?.scope;
    try { if (!scope || !sameRuntimeScope(runtimeScopeFrom(record(payload).expectedHost), scope)) return; }
    catch { return; }
    const event = runtimeEventFrom(payload);
    if (event?.key === 'global' && ['reconnected', 'yuri:event-stream-ready', 'yuri:projects-changed', 'yuri:project-order-changed'].includes(event.type)) invalidate();
  });
  effect(() => {
    const operation = operations.operation();
    const scope = operation?.scope;
    const archive = archived();
    untracked(() => {
      if (timer) { clearTimeout(timer); timer = undefined; }
      catalog.bind(operation && scope ? {
        cacheKey: JSON.stringify([scope.hostID, scope.lease, operation.generation]), archived: archive,
        current: operation.current,
        readCatalog: () => operation.request('/api/hosts'),
        readLayout: () => operation.request('/api/config/settings'),
        readPage: (target, path) => bindRemoteRequest(scope, target)(path),
        readSummary: target => bindRemoteRequest(scope, target)('/summaries'),
      } : undefined);
    });
  });
  const observationHub = computed(() => { revision(); return catalog.observationHub(); });
  let observedOperation: ReturnType<typeof operations.operation>;
  let observedHub: string | undefined;
  effect(() => {
    const operation = operations.operation(), hubId = observationHub();
    untracked(() => {
      if (operation === observedOperation && hubId === observedHub) return;
      observedOperation = operation;
      observedHub = hubId;
      stopCatalog?.();
      stopCatalog = hubId && operation?.scope && operation.current() ? observeRemoteCatalog(operation.scope, hubId, invalidate) : undefined;
    });
  });
  cleanup(() => { stop(); stopCatalog?.(); if (timer) clearTimeout(timer); catalog.bind(undefined); });
  function capture(target: RemoteProjectDraftTarget['remote']) {
    const operation = operations.capture(), request = bindRemoteRequest(operation.scope, target);
    return { ...operation, request: async (path: string, method = 'GET', body?: unknown) => {
      if (!operation.current()) throw new Error('page_operation_stale');
      const result = await request(path, method, body);
      if (!operation.current()) throw new Error('page_operation_stale');
      return result;
    } };
  }
  function saveLayout(order: string[], collapsed: Record<string, boolean>) {
    const hubId = catalog.layoutHub(), operation = operations.operation();
    if (!hubId || !operation?.current()) return false;
    layoutError.set(null);
    layoutWrites = layoutWrites.then(async () => {
      if (!operation.current() || catalog.layoutHub() !== hubId) return;
      const settings = record(await operation.request('/api/config/settings', 'PUT', { hubProjectLayout: { hubId, order, collapsed } }));
      if (operation.current()) catalog.acceptLayout(settings.hubProjectLayout, hubId);
    }).catch(() => { if (operation.current()) layoutError.set({ kind: 'error', title: t('common.unavailable') }); });
    return true;
  }
  const canOrder = () => { revision(); return !!catalog.layoutHub() && (!sortOrder() || sortOrder() === 'manual'); };
  async function reconnect(entry: RemoteProjectEntry) {
    const operation = operations.capture();
    const hubID = catalog.layoutHub();
    if (!hubID || !catalog.entries().includes(entry) || entry.host?.available === false) throw new Error('Remote project unavailable');
    const hostID = encodeURIComponent(entry.project.hostId);
    if (entry.project.remoteState === 'remote-removed' && !entry.project.paths && entry.target) {
      await capture(entry.target).request('/projects', 'POST', { path: entry.project.path, label: entry.project.label });
    } else {
      await operation.request(`/api/hosts/${hostID}/connect`, 'POST');
    }
    if (operation.current()) await catalog.refresh();
  }
  function captureProjectClose(entry: RemoteProjectEntry) {
    const operation = operations.capture();
    return async () => {
      if (!operation.current() || !catalog.entries().some(current => current.key === entry.key)) return;
      const { hostId, id } = entry.project;
      await operation.request(`/api/hosts/${encodeURIComponent(hostId)}/projects/${encodeURIComponent(id)}`, 'DELETE');
      if (operation.current()) await catalog.refresh();
    };
  }
  function state(key: string) {
    revision();
    let snapshot = projectStates.get(key);
    if (!snapshot) { snapshot = catalog.projectState(key); projectStates.set(key, snapshot); }
    return snapshot;
  }
  const taskRows = computed(() => entries().flatMap(entry => {
    const snapshot = state(entry.key);
    if (!entry.target) return [];
    const target = entry.target;
    const pins = new Set(snapshot.summary?.pinnedSessionIds);
    return snapshot.rows.map(row => ({ entry, row, pinned: pins.has(row.id), unread: (snapshot.summary?.unread?.sessions[row.id]?.unreadCount ?? 0) > 0,
      key: locationSessionKey({ ...target, directory: row.directory }, row.id) }));
  }));
  return { entries, orderedEntries, orderProjects, layout, layoutError, canOrder, saveOrder: (order: string[]) => saveLayout(order, {}),
    setCollapsed: (id: string, collapsed: boolean) => saveLayout([], { [id]: collapsed }), refresh: catalog.refresh, reconnect, captureProjectClose, taskRows,
    ready() { revision(); return !operations.operation()?.scope || catalog.ready(); },
    state, more: catalog.more, worktree: catalog.worktree, open: (key: string, row: Parameters<typeof catalog.open>[1]) => catalog.open(key, row, state(key).rows),
    draft: catalog.draft, search: catalog.search, capture, current: operations.current };
}

export type RemoteList = ReturnType<typeof createRemoteProjectsList>;
type Folders = NonNullable<RemoteHostSummaries['folders']>;
type Folder = Folders['foldersMap'][string][number];
type Editor = { label: string; save: (value: string) => void };

export type RemoteProjectNavigation = {
  onOpenRemoteSession: (target: RemoteProjectSessionTarget, draft?: RemoteProjectDraftTarget) => void;
  onNewRemoteSession?: (draft: RemoteProjectDraftTarget) => void;
  onRemoteFiles?: (draft: RemoteProjectDraftTarget) => void;
  onRemoteChanges?: (draft: RemoteProjectDraftTarget) => void;
};

type ProjectMove = { up: boolean; down: boolean; move: (delta: -1 | 1) => void };
type DragScroll = { drag: ProjectsOrderScroll; register: (stop: () => void) => () => void };
type WorktreeRemoval = { tree: NonNullable<ReturnType<RemoteList['worktree']>>; target: RemoteRuntimeTarget };

export function RemoteProjectCard(props: { entry: RemoteProjectEntry; list: RemoteList; taskRow?: Parameters<RemoteList['open']>[1]; compact?: boolean; selected?: (target: RemoteProjectSessionTarget) => boolean;
  activeSession?: { id: string; directory: string; remote: RemoteRuntimeTarget };
  revealed?: string | null; onReveal?: (id: string | null) => void; projectMove?: ProjectMove; scroll?: DragScroll } & RemoteProjectNavigation) {
  const expanded = () => props.list.layout()?.collapsed[props.entry.project.id] !== true;
  const defaultVisible = 3;
  const visibleLimit = signal(defaultVisible);
  let lastPagedDirectory: string | undefined;
  const pending = signal(false), notice = signal<ToastMessage | null>(null), nextTitle = signal('');
  const selection = signal<ReadonlySet<string> | null>(null);
  const editor = signal<Editor | null>(null), worktree = signal<RemoteProjectDraftTarget | null>(null);
  const removingWorktree = signal<WorktreeRemoval | null>(null);
  const editingProject = signal<{ draft: RemoteProjectDraftTarget; section: 'identity' | 'paths' } | null>(null);
  let suppressToggle = false;
  const project = () => props.entry.project;
  const mark = () => {
    const iconImage = project().iconImage, remote = props.entry.target;
    return iconImage && remote ? { id: project().remoteProjectId, iconImage, remote } : undefined;
  };
  const iconBackground = () => /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(project().iconBackground ?? '') ? project().iconBackground! : undefined;
  const state = computed(() => props.list.state(props.entry.key));
  const pinned = computed(() => new Set(state().summary?.pinnedSessionIds));
  const indexed = computed(() => new Map(state().summary?.directories.flatMap(directory => directory.sessions).map(session => [session.id, session])));
  const unread = (id: string) => state().summary?.unread?.sessions[id];
  const running = (id: string) => state().online && ['busy', 'retry'].includes(text(record(record(record(indexed().get(id)?.metadata).yuri).sessionStatus).type));
  const folders = (directory: string) => state().summary?.folders?.foldersMap[directory] ?? [];
  const rows = computed(() => props.taskRow ? [props.taskRow] : [...state().rows]
    .sort((a, b) => Number(pinned().has(b.id)) - Number(pinned().has(a.id)) || b.activity - a.activity));
  type SessionRow = ReturnType<typeof rows>[number];
  const byDirectory = computed(() => {
    const groups = new Map<string, SessionRow[]>();
    for (const row of rows()) {
      const group = groups.get(row.directory);
      if (group) group.push(row);
      else groups.set(row.directory, [row]);
    }
    for (const [directory, group] of groups) orderedRows(directory, group);
    return groups;
  });
  function isCurrentSession(row: SessionRow) {
    const active = props.activeSession;
    return !!active && active.id === row.id && active.directory === row.directory && sameTarget(props.entry.target, active.remote);
  }
  function orderedRows(directory: string, sessions: SessionRow[]) {
    const order = state().summary?.order;
    const saved = order?.sessionOrderByScope[directory], baseline = order?.sessionOrderActivityByScope[directory];
    if (!saved?.length || !baseline) return sessions;
    const rank = new Map(saved.map((id, index) => [id, index]));
    const promoted = (row: SessionRow) => baseline[row.id] === undefined ? !rank.has(row.id) : row.activity > baseline[row.id]!;
    return sessions.sort((a, b) => Number(promoted(b)) - Number(promoted(a)) || (promoted(a) ? b.activity - a.activity : 0)
      || (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
  }
  const directories = computed(() => [...new Set([...state().paths, ...byDirectory().keys()])]);
  const visible = computed(() => {
    const positions = new Map<string, number>(), groups = byDirectory();
    return rows().map(row => {
      // Keep the project's activity order between directories and apply each directory's saved order to its own slots.
      const index = positions.get(row.directory) ?? 0;
      positions.set(row.directory, index + 1);
      return groups.get(row.directory)![index]!;
    }).filter((row, index) => index < visibleLimit() || running(row.id) || isCurrentSession(row));
  });
  const showFewer = () => visibleLimit() > defaultVisible && rows().length > defaultVisible;
  const showMore = () => visible().length < rows().length || state().hasMore;
  const treeRows = computed(() => {
    const nodes: Array<{ key: string; depth: number; directory: string } & (
      { folder: Folder; row?: never }
      | { row: SessionRow; folderID?: string; folder?: never }
    )> = [];
    const seen = new Set<string>();
    const collapsed = new Set(state().summary?.folders?.collapsedFolderIds);
    const memberships = new Map<string, Map<string, string>>();
    const sessionsByFolder = new Map<string, SessionRow[]>();
    const sessionNode = (row: SessionRow, depth: number, folderID?: string) => ({ key: JSON.stringify(['session', row.directory, row.id]), depth, directory: row.directory, row, folderID });
    for (const directory of directories()) {
      const members = folders(directory);
      if (members.length) {
        const membership = new Map<string, string>();
        for (const folder of members) for (const id of folder.sessionIds) {
          if (!membership.has(id)) membership.set(id, folder.id);
        }
        memberships.set(directory, membership);
      }
    }
    const unfiled: SessionRow[] = [];
    for (const row of visible()) {
      const folderID = memberships.get(row.directory)?.get(row.id);
      if (!folderID) { unfiled.push(row); continue; }
      const key = JSON.stringify([row.directory, folderID]);
      const group = sessionsByFolder.get(key);
      if (group) group.push(row); else sessionsByFolder.set(key, [row]);
    }
    for (const directory of memberships.keys()) {
      const members = folders(directory), ids = new Set(members.map(folder => folder.id));
      const children = new Map<string, Folder[]>(), roots: Folder[] = [];
      for (const folder of members) {
        if (!folder.parentId || !ids.has(folder.parentId)) { roots.push(folder); continue; }
        const group = children.get(folder.parentId);
        if (group) group.push(folder); else children.set(folder.parentId, [folder]);
      }
      function append(folder: Folder, depth: number) {
        const key = JSON.stringify([directory, folder.id]);
        if (seen.has(key)) return;
        seen.add(key);
        nodes.push({ key: JSON.stringify(['folder', directory, folder.id]), depth, directory, folder });
        if (collapsed.has(folder.id)) return;
        for (const child of children.get(folder.id) ?? []) append(child, depth + 1);
        for (const row of sessionsByFolder.get(key) ?? []) nodes.push(sessionNode(row, depth + 1, folder.id));
      }
      roots.forEach(folder => append(folder, 0));
    }
    for (const row of unfiled) nodes.push(sessionNode(row, 0));
    return nodes;
  });
  const geometry: ProjectsSessionGeometry = new Map();
  const overlay = signal<ProjectsSessionDragProjection | null>(null);
  const draggedKey = signal<string | undefined>(undefined);
  const draggedTitle = computed(() => treeRows().find(node => node.key === draggedKey())?.row?.title || t('mobile.sessions.untitled'));
  const shifts = signal<ReadonlyMap<string, number> | undefined>(undefined);
  const dragRows = computed(() => treeRows().filter(node => !!node.row));
  const dragIDs = computed(() => dragRows().map(node => node.key));
  const dragPositions = computed(() => new Map(dragIDs().map((key, index) => [key, index])));
  const dragRuns = computed(() => {
    let run = 0, previous: ReturnType<typeof treeRows>[number] | undefined;
    const runs = new Map<string, number>();
    for (const node of treeRows()) {
      if (!previous?.row || !node.row || node.directory !== previous.directory || node.folderID !== previous.folderID) run++;
      if (node.row) runs.set(node.key, run);
      previous = node;
    }
    return runs;
  });
  const dragCurrent = () => props.list.current() && state().online && expanded() && !pending() && !selection();
  let dragTarget: RemoteRuntimeTarget | undefined;
  const drag = props.scroll && createProjectsSessionDrag({ ids: dragIDs, geometry, scroll: props.scroll.drag, generation: epoch,
    current: () => dragCurrent() && !!dragTarget && sameTarget(props.entry.target, dragTarget),
    changed: value => {
      overlay.set(value);
      if (draggedKey() !== value?.id) draggedKey.set(value?.id);
      const runs = value && dragRuns();
      const next = value && runs && runs.get(value.id) === runs.get(value.over) ? value.shifts : undefined;
      if (shifts() !== next) shifts.set(next);
    },
    commit: (active, over) => { void reorder(active, over); } });
  const unregisterDrag = drag && props.scroll?.register(drag.cancel);
  if (drag) effect(() => {
    const current = dragCurrent(), target = props.entry.target;
    const ids = current ? dragIDs() : [];
    epoch();
    untracked(() => {
      if (!current || (dragTarget && !sameTarget(target, dragTarget))) { drag.cancel(); return; }
      const retained = new Set(ids);
      for (const key of geometry.keys()) if (!retained.has(key)) geometry.delete(key);
      drag.reconcile(ids);
    });
  });
  cleanup(() => { unregisterDrag?.(); drag?.dispose(); geometry.clear(); });
  const label = () => project().label || nameOf(project().path.replace(/\\/g, '/'));
  const status = () => {
    const remoteState = project().remoteState;
    if (remoteState === 'remote-removed') return t('remoteProjects.remote-removed');
    if (remoteState === 'host-unavailable') return t('remoteProjects.host-unavailable');
    const host = props.entry.host;
    if (!host || host.available === false || (host.state === 'connected' && !props.entry.target)) return t('remoteProjects.host-unavailable');
    if (host.state === 'connected' && !state().online) return t('remoteProjects.unknown');
    return t(`remoteProjects.state.${host.state}`);
  };
  const hostLabel = () => props.entry.host?.name ?? project().hostId;
  const count = () => {
    const snapshot = state(), count = snapshot.rows.length;
    if (!snapshot.complete && count === 0) return '';
    return (count === 1 ? t('mobile.sessions.project.sessionsSingle') : t('mobile.sessions.project.sessionsPlural', { count })) + (snapshot.complete ? '' : '+');
  };
  const footer = () => [hostLabel(), status(), count()].filter(Boolean).join(' · ');
  async function write(target: RemoteRuntimeTarget, work: (request: ReturnType<RemoteList['capture']>['request']) => Promise<unknown>) {
    if (pending() || !props.list.current()) return;
    const operation = props.list.capture(target);
    pending.set(true); notice.set(null);
    try {
      await work(operation.request);
      if (operation.current()) { editor.set(null); await props.list.refresh(); }
    } catch {
      if (operation.current()) notice.set({ kind: 'error', title: t('common.unavailable') });
    } finally { pending.set(false); }
  }
  const mutate = (target: RemoteRuntimeTarget, path: string, method: string, body?: unknown) => write(target, request => request(path, method, body));
  function edit(label: string, value: string, save: Editor['save']) { nextTitle.set(value); editor.set({ label, save }); }
  function changeFolders(target: RemoteRuntimeTarget, change: (payload: Folders) => void, committed?: () => void) {
    return write(target, async request => {
      const payload = await request('/api/session-folders') as Folders;
      if (!payload?.foldersMap || !Array.isArray(payload.collapsedFolderIds)) throw new Error('Invalid remote session folders');
      change(payload);
      await request('/api/session-folders', 'POST', { ...payload, updatedAt: Date.now() });
      committed?.();
    });
  }
  async function reorder(active: string, over: string) {
    const sourceNode = dragRows()[dragPositions().get(active) ?? -1], destinationNode = dragRows()[dragPositions().get(over) ?? -1];
    const source = sourceNode?.row, destination = destinationNode?.row;
    if (!source || !destination || source.directory !== destination.directory) return;
    const folderID = sourceNode.folderID;
    if (destinationNode.folderID !== folderID) return;
    const target = props.list.open(props.entry.key, source);
    if (!target || !dragTarget || !sameTarget(target, dragTarget)) return;
    const directory = source.directory;
    const sessions = byDirectory().get(directory) ?? [];
    const order = [...new Set([...sessions.map(row => row.id), ...(state().summary?.order?.sessionOrderByScope[directory] ?? [])])];
    await write(target, async request => {
      const payload = await request('/api/session-folders') as Folders;
      if (!payload?.foldersMap || !Array.isArray(payload.collapsedFolderIds)) throw new Error('Invalid remote session folders');
      const members = payload.foldersMap[directory] ?? [];
      const folderFor = (id: string) => members.find(folder => folder.sessionIds.includes(id))?.id;
      if (folderFor(source.id) !== folderID || folderFor(destination.id) !== folderID) {
        await props.list.refresh();
        throw new Error('Remote session folder changed');
      }
      const insertion = order.indexOf(destination.id);
      order.splice(order.indexOf(source.id), 1);
      order.splice(insertion, 0, source.id);
      await request('/api/session-folders/order', 'POST', { scopeKey: directory, order,
        activity: Object.fromEntries(sessions.map(row => [row.id, row.activity])) });
    });
  }
  function editFolder(draft: RemoteProjectDraftTarget, folder?: Folder, parentId: string | null = null) {
    edit(t(folder ? 'sessions.sidebar.session.menu.rename' : 'remoteProjects.newFolder'), folder?.name ?? '', name => {
      void changeFolders(draft.remote, payload => {
        const list = payload.foldersMap[draft.directory] ?? [];
        if (folder) {
          const current = list.find(item => item.id === folder.id);
          if (!current) throw new Error('Remote folder missing');
          current.name = name;
        } else {
          if (parentId && !list.some(item => item.id === parentId)) throw new Error('Remote parent folder missing');
          payload.foldersMap[draft.directory] = [...list, { id: id(), name, parentId, createdAt: Date.now(), sessionIds: [] }];
        }
      });
    });
  }
  async function openProjectMenu() {
    const draft = props.list.draft(props.entry.key);
    if (pending() || !props.list.current()) return;
    const entry = props.entry;
    const closeProject = props.list.captureProjectClose(entry);
    const trees = draft ? state().paths.filter(directory => props.list.worktree(entry.key, directory)) : [];
    const result = await AlertDialog.show({ title: label(), presentation: 'actionSheet', actions: [
      ...(draft && props.onNewRemoteSession ? [{ id: 'new-session', label: t('sessions.sidebar.project.actions.newSession') }] : []),
      ...(draft && props.onNewRemoteSession ? [{ id: 'worktree', label: t('sessions.sidebar.project.actions.newWorktree') }] : []),
      ...(trees.length ? [{ id: 'worktrees', label: t('mobile.projectEdit.worktreesTitle') }] : []),
      ...(draft ? [{ id: 'folder', label: t('remoteProjects.newFolder') }] : []),
      { id: 'sync', label: t('sessions.sidebar.project.actions.syncSessions') },
      ...(draft ? [{ id: 'edit', label: t('sessions.sidebar.project.actions.edit') }] : []),
      ...(draft && props.onRemoteFiles ? [{ id: 'files', label: t('mobile.menu.files') }] : []),
      ...(draft && props.onRemoteChanges ? [{ id: 'changes', label: t('mobile.menu.changes') }] : []),
      ...(draft && project().paths ? [{ id: 'paths', label: t('workspace.paths.sectionTitle') }] : []),
      ...(props.projectMove?.up ? [{ id: 'move-up', label: t('mobile.sessions.moveUpAria', { label: label() }) }] : []),
      ...(props.projectMove?.down ? [{ id: 'move-down', label: t('mobile.sessions.moveDownAria', { label: label() }) }] : []),
      ...(draft && rows().length ? [{ id: 'select', label: t('sessions.sidebar.header.actions.selectSessions') }] : []),
      { id: 'close', label: t('sessions.sidebar.project.actions.closeProject'), role: 'destructive' as const },
      { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' },
    ] });
    if (!props.list.current() || entry.key !== props.entry.key || pending()) return;
    if (result.action === 'sync') {
      pending.set(true); notice.set(null);
      try { await props.list.reconnect(props.entry); }
      catch { if (props.list.current()) notice.set({ kind: 'error', title: t('remoteProjects.host-unavailable') }); }
      finally { pending.set(false); }
    }
    if (result.action === 'move-up' || result.action === 'move-down') props.projectMove?.move(result.action === 'move-up' ? -1 : 1);
    if (result.action === 'close') {
      const confirmation = await showNativeConfirm({ title: t('sessions.sidebar.project.actions.closeProject'), description: t('mobile.projects.closeConfirmMessage', { title: label() }), actions: [
        { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' }, { id: 'close', label: t('mobile.sessions.confirmRemoveProject'), role: 'destructive' },
      ] });
      if (confirmation.action !== 'close' || entry.key !== props.entry.key || !props.list.current() || pending()) return;
      pending.set(true); notice.set(null);
      try { await closeProject(); }
      catch { if (props.list.current()) notice.set({ kind: 'error', title: t('common.unavailable') }); }
      finally { pending.set(false); }
      return;
    }
    const current = props.list.draft(props.entry.key);
    if (!draft || !current || !sameTarget(current.remote, draft.remote)) return;
    if (result.action === 'new-session') void newSessionInWorkspace(current);
    if (result.action === 'files') props.onRemoteFiles?.(current);
    if (result.action === 'changes') props.onRemoteChanges?.(current);
    if (result.action === 'worktree') worktree.set(current);
    if (result.action === 'worktrees') void chooseWorktree(trees, current.remote);
    if (result.action === 'folder') editFolder(current);
    if (result.action === 'edit' || result.action === 'paths') editingProject.set({ draft: current, section: result.action === 'edit' ? 'identity' : 'paths' });
    if (result.action === 'select') {
      selection.set(new Set());
    }
  }
  const sessionKey = (row: Parameters<RemoteList['open']>[1]) => JSON.stringify([row.directory, row.id]);
  const selectedRows = computed(() => {
    const selected = selection();
    return selected?.size ? rows().filter(row => selected.has(sessionKey(row))) : [];
  });
  function toggleSelected(row: Parameters<RemoteList['open']>[1]) {
    const key = sessionKey(row), next = new Set(selection());
    if (next.has(key)) next.delete(key); else next.add(key);
    selection.set(next);
  }
  function runTaskAction(row: SessionRow, action: TaskRailAction['id'], target = props.list.open(props.entry.key, row)) {
    if (!target || pending()) return;
    const sessionID = encodeURIComponent(target.sessionId);
    const attention = unread(row.id);
    if (action === 'pin') void mutate(target, `/api/yuri/session-index/session/${sessionID}/pin`, pinned().has(row.id) ? 'DELETE' : 'POST');
    if (action === 'read') void mutate(target, `/api/yuri/session-unread/${sessionID}`, 'PUT', { unread: !attention?.unreadCount, expectedRevision: attention?.revision ?? 0 });
    if (action === 'settle' || action === 'restore') void mutate(target, `/api/yuri/sessions/${sessionID}/archive`, 'PUT', { archivedAt: row.archived ? 0 : Date.now(), directory: target.directory });
  }
  async function bulkAction(action: 'archive' | 'delete' | 'folder') {
    const draft = props.list.draft(props.entry.key), selected = selectedRows();
    if (!draft || pending() || !selected.length) return;
    const current = () => sameTarget(props.list.draft(props.entry.key)?.remote, draft.remote);
    const count = selected.length;
    if (action === 'delete') {
      const confirmation = await showNativeConfirm({ title: t('sessions.sidebar.dialogs.deleteSessions.title'), description: t(count === 1 ? 'sessions.sidebar.dialogs.deleteSessions.singleDescription' : 'sessions.sidebar.dialogs.deleteSessions.pluralDescription', { count }), actions: [
        { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' }, { id: 'delete', label: t('sessions.sidebar.dialogs.deleteSessions.titleAction'), role: 'destructive' },
      ] });
      if (confirmation.action !== 'delete' || !current()) return;
    }
    if (action === 'folder') {
      const directories = [...new Set(selected.map(row => row.directory))];
      const destinations = directories.flatMap(directory => folders(directory).map(folder => ({ directory, folder, key: JSON.stringify([directory, folder.id]) })));
      const choice = await AlertDialog.show({ title: t('sessions.sidebar.bulkActions.moveToFolder'), presentation: 'actionSheet', actions: [
        ...destinations.map(destination => ({ id: destination.key, label: directories.length > 1 ? `${destination.folder.name} · ${destination.directory}` : destination.folder.name })),
        { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' },
      ] });
      const destination = destinations.find(item => item.key === choice.action);
      if (!destination || !current()) return;
      const members = selected.filter(row => row.directory === destination.directory), ids = new Set(members.map(row => row.id));
      await changeFolders(draft.remote, payload => {
        const group = payload.foldersMap[destination.directory] ?? [];
        if (!group.some(folder => folder.id === destination.folder.id)) throw new Error('Remote folder missing');
        for (const folder of group) folder.sessionIds = [...folder.sessionIds.filter(id => !ids.has(id)), ...(folder.id === destination.folder.id ? ids : [])];
      }, () => {
        const moved = new Set(members.map(sessionKey));
        const remaining = new Set([...(selection() ?? [])].filter(key => !moved.has(key)));
        selection.set(remaining.size ? remaining : null);
      });
      return;
    }
    await write(draft.remote, async request => {
      const remaining = new Set(selection());
      const timestamp = Date.now();
      for (const row of selected) {
        if (!current()) break;
        const target = props.list.open(props.entry.key, row);
        if (!target || !sameTarget(target, draft.remote)) continue;
        const session = encodeURIComponent(row.id);
        try {
          if (action === 'delete') await request(`/api/session/${session}?${query(row.directory)}`, 'DELETE');
          else await request(`/api/yuri/sessions/${session}/archive`, 'PUT', { archivedAt: timestamp, directory: row.directory });
          remaining.delete(sessionKey(row));
        } catch { /* Keep failed rows selected. */ }
      }
      if (!current()) return;
      selection.set(remaining.size ? remaining : null);
      if (selected.some(row => remaining.has(sessionKey(row)))) {
        await props.list.refresh();
        throw new Error('Remote bulk action failed');
      }
    });
  }
  async function openSessionMenu(row: SessionRow, resolve = () => props.list.open(props.entry.key, row)) {
    const target = resolve();
    if (!target || pending()) return;
    const current = () => { const value = resolve(); return value?.sessionId === target.sessionId && value.directory === target.directory && sameTarget(value, target); };
    const path = `/api/session/${encodeURIComponent(target.sessionId)}?${query(target.directory)}`;
    const wasPinned = pinned().has(row.id), attention = unread(row.id);
    const candidates = folders(target.directory);
    const result = await AlertDialog.show({ title: target.title, presentation: 'actionSheet', actions: [
      { id: 'rename', label: t('sessions.sidebar.session.menu.rename') },
      ...(!row.archived ? [
        { id: 'pin', label: t(wasPinned ? 'sessions.sidebar.session.menu.unpin' : 'sessions.sidebar.session.menu.pin') },
        { id: 'unread', label: t(attention?.unreadCount ? 'sessions.sidebar.session.menu.markRead' : 'sessions.sidebar.session.menu.markUnread') },
        ...(candidates.length ? [{ id: 'folder', label: t('sessions.sidebar.folders.moveToFolder') }] : []),
      ] : []),
      { id: 'archive', label: t(row.archived ? 'sessions.sidebar.session.menu.unsettle' : 'sessions.sidebar.bulkActions.archive') },
      { id: 'delete', label: t('sessions.sidebar.dialogs.deleteSession.titleAction'), role: 'destructive' },
      { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' },
    ] });
    if (!current() || pending()) return;
    if (result.action === 'rename') edit(t('sessions.sidebar.session.menu.rename'), target.title, title => { void mutate(target, path, 'PATCH', { title }); });
    if (result.action === 'folder') {
      const choice = await AlertDialog.show({ title: t('sessions.sidebar.folders.moveToFolder'), presentation: 'actionSheet', actions: [
        ...candidates.map(folder => ({ id: folder.id, label: folder.name })),
        { id: 'root', label: t('sessions.sidebar.folders.removeFromFolder') }, { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' },
      ] });
      const folderID = choice.action;
      if (!folderID || folderID === 'cancel' || !current()) return;
      void changeFolders(target, payload => {
        const list = payload.foldersMap[target.directory] ?? [];
        if (folderID !== 'root' && !list.some(folder => folder.id === folderID)) throw new Error('Remote folder missing');
        for (const folder of list) folder.sessionIds = [...folder.sessionIds.filter(sessionID => sessionID !== target.sessionId), ...(folder.id === folderID ? [target.sessionId] : [])];
      });
    }
    if (result.action === 'pin') runTaskAction(row, 'pin', target);
    if (result.action === 'unread') runTaskAction(row, 'read', target);
    if (result.action === 'archive') runTaskAction(row, row.archived ? 'restore' : 'settle', target);
    if (result.action === 'delete') {
      const confirmation = await showNativeConfirm({ title: t('sessions.sidebar.dialogs.deleteSession.title'), description: t('sessions.sidebar.dialogs.deleteSession.single', { sessionTitle: target.title }), actions: [
        { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' }, { id: 'delete', label: t('sessions.sidebar.dialogs.deleteSession.titleAction'), role: 'destructive' },
      ] });
      if (confirmation.action === 'delete' && current()) void mutate(target, path, 'DELETE');
    }
  }
  async function openFolderMenu(directory: string, folder: Folder) {
    const draft = props.list.draft(props.entry.key, directory);
    if (!draft || pending()) return;
    const result = await AlertDialog.show({ title: folder.name, presentation: 'actionSheet', actions: [
      { id: 'rename', label: t('sessions.sidebar.session.menu.rename') }, { id: 'add', label: t('sessions.sidebar.folderItem.newSubfolder') },
      { id: 'delete', label: t('sessions.sidebar.dialogs.deleteSession.titleAction'), role: 'destructive' },
      { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' },
    ] });
    if (!sameTarget(props.list.draft(props.entry.key)?.remote, draft.remote) || pending()) return;
    if (result.action === 'rename') editFolder(draft, folder);
    if (result.action === 'add') editFolder(draft, undefined, folder.id);
    if (result.action === 'delete') void changeFolders(draft.remote, payload => {
      const list = payload.foldersMap[directory] ?? [];
      const removed = new Set([folder.id]);
      let previous = 0;
      while (previous !== removed.size) {
        previous = removed.size;
        for (const item of list) if (item.parentId && removed.has(item.parentId)) removed.add(item.id);
      }
      payload.foldersMap[directory] = list.filter(item => !removed.has(item.id));
      payload.collapsedFolderIds = payload.collapsedFolderIds.filter(folderID => !removed.has(folderID));
    });
  }
  const openSession = (row: Parameters<RemoteList['open']>[1]) => {
    const target = props.list.open(props.entry.key, row);
    if (!target) return;
    openTarget(target);
  };
  function openTarget(target: RemoteProjectSessionTarget) {
    const draft = props.list.draft(props.entry.key, target.directory);
    if (!draft || !sameTarget(draft.remote, target)) return;
    const attention = unread(target.sessionId);
    if (attention?.unreadCount) void props.list.capture(target).request(`/api/yuri/session-unread/${encodeURIComponent(target.sessionId)}`, 'PUT', { unread: false, expectedRevision: attention.revision }).catch(() => {});
    props.onOpenRemoteSession(target, draft);
  }
  function showNextPage() {
    if (!props.list.current() || !state().online || state().loading) return;
    const next = visibleLimit() + 7;
    visibleLimit.set(next);
    if (rows().length >= next) return;
    const pageable = [...state().moreDirectories];
    const start = pageable.indexOf(lastPagedDirectory ?? '') + 1;
    const batch = [...pageable.slice(start), ...pageable.slice(0, start)].slice(0, 2);
    lastPagedDirectory = batch.at(-1);
    for (const directory of batch) void props.list.more(props.entry.key, directory);
  }
  async function newSessionInWorkspace(draft: RemoteProjectDraftTarget) {
    const members = draft.project.paths ?? [];
    if (members.length < 2) { props.onNewRemoteSession?.(draft); return; }
    const result = await AlertDialog.show({ title: t('workspace.paths.sectionTitle'), presentation: 'actionSheet', actions: [
      ...members.map(directory => ({ id: directory, label: directory })),
      { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' },
    ] });
    const directory = members.find(member => member === result.action);
    if (!directory) return;
    const latest = props.list.draft(props.entry.key, directory);
    if (latest && sameTarget(draft.remote, latest.remote) && latest.project.paths?.includes(latest.directory)) props.onNewRemoteSession?.(latest);
  }
  async function chooseWorktree(directories: string[], target: RemoteRuntimeTarget) {
    const trees = directories.flatMap(directory => {
      const tree = props.list.worktree(props.entry.key, directory);
      return tree ? [{ id: directory, label: formatWorktreeFooterLabel({ ...tree, label: '' }) || directory }] : [];
    });
    if (!trees.length) return;
    const result = await AlertDialog.show({ title: t('mobile.projectEdit.worktreesTitle'), presentation: 'actionSheet', actions: [
      ...trees, { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' },
    ] });
    const tree = trees.find(tree => tree.id === result.action);
    if (tree && sameTarget(props.entry.target, target)) void openWorktreeMenu(tree.id);
  }
  async function openWorktreeMenu(directory: string) {
    const tree = props.list.worktree(props.entry.key, directory), draft = props.list.draft(props.entry.key, directory);
    if (!tree || !draft || pending()) return;
    const operation = props.list.capture(draft.remote);
    const result = await AlertDialog.show({ title: tree.branch || nameOf(tree.path), presentation: 'actionSheet', actions: [
      ...(props.onNewRemoteSession ? [{ id: 'new', label: t('mobile.sessions.startNewChat') }] : []),
      { id: 'delete', label: t('mobile.projectEdit.deleteWorktreeConfirmButton'), role: 'destructive' },
      { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' },
    ] });
    if (!operation.current() || !sameTarget(props.entry.target, draft.remote)) return;
    if (result.action === 'new') props.onNewRemoteSession?.(draft);
    if (result.action === 'delete') removingWorktree.set({ tree, target: draft.remote });
  }
  function toggle() {
    if (!props.list.current() || selection()) return;
    props.list.setCollapsed(project().id, expanded());
  }
  const android = platform.os === 'android';
  return <View testID={props.taskRow ? `projects-remote-task-${project().id}-${props.taskRow.id}` : `projects-remote-card-${project().id}`} style={props.taskRow ? undefined : android ? { ...androidFlatSurface(), borderRadius: projectHomeGeometry.radius } : projectHomeSurface(token('card'), dark())}>
     <If when={!!props.taskRow} else={<>
    <View class="flex-row items-center">
    <View accessible role="button" testID={`projects-remote-toggle-${project().id}`} class="min-w-0 flex-1 flex-row items-center"
       accessibilityLabel={`${label()}, ${footer()}`} accessibilityState={{ expanded: expanded() || !!selection() }}
       onTouchStart={() => { suppressToggle = false; }} onLongPress={() => { suppressToggle = true; void openProjectMenu(); }}
       onPress={() => { if (suppressToggle) { suppressToggle = false; return; } toggle(); }}
       accessibilityActions={[{ name: 'activate' }]} onAccessibilityAction={event => { if (event.actionName === 'activate') toggle(); }}
      activeStyle={rowPress()} style={{ minHeight: dimensions().headerHeight, padding: dimensions().headerInset, gap: dimensions().headerGap, borderRadius: projectHomeGeometry.radius }}>
       <View class="rounded-full shrink-0 items-center justify-center" style={{ ...(android ? androidFlatSurface(token('secondary')) : projectHomeControl(dark())),
         ...(iconBackground() ? { backgroundColor: iconBackground() } : {}), width: dimensions().icon, height: dimensions().icon }}>
         <NativeProjectIcon project={mark()} active={state().online && props.list.current()} size={24}
           fallback={<Icon name={configuredProjectIcon(project().icon ?? undefined) ?? ((project().paths?.length ?? 0) > 1 ? 'folders' : 'code-box')} size={dimensions().glyph} color={taskProjectIconColor(project().color ?? undefined)} />} />
      </View>
      <View class="min-w-0 flex-1 gap-1">
        <Text class="font-semibold text-foreground" style={{ ...projectHomeGeometry.title, numberOfLines: 1 }}>{label()}</Text>
        <View class="min-w-0 flex-row items-center gap-1">
          <Icon name="computer" size={12} color={muted()} />
          <Text class="min-w-0 shrink text-muted-foreground" style={{ ...projectHomeGeometry.meta, numberOfLines: 1 }}>{footer()}</Text>
        </View>
      </View>
       <View style={{ transform: [{ rotate: expanded() || selection() ? '0deg' : '-90deg' }] }}><Icon name="arrow-down-s" size={projectHomeGeometry.chevron} color={muted()} /></View>
    </View>
    <If when={!!props.onNewRemoteSession}><Button testID={`projects-remote-new-${project().id}`} class="shrink-0 rounded-full items-center justify-center"
      style={{ width: dimensions().action, height: dimensions().action, marginRight: dimensions().headerInset }} disabled={!state().online}
      accessibilityLabel={t('mobile.sessions.newSessionAria')} onPress={() => {
        const draft = props.list.draft(props.entry.key);
        if (draft) { Haptics.impact('light'); void newSessionInWorkspace(draft); }
      }}><Icon name="add" size={16} color={muted()} /></Button></If>
    <Button testID={`projects-remote-menu-${project().id}`} class="shrink-0 rounded-full items-center justify-center"
      style={{ width: dimensions().action, height: dimensions().action, marginRight: dimensions().headerInset }} disabled={pending()}
      accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')} onPress={() => { void openProjectMenu(); }}><Icon name="more-2" size={16} color={muted()} /></Button>
    </View>
     <If when={!!selection()}><View class="flex-row flex-wrap items-center gap-2 px-3">
       <Text class="text-muted-foreground">{t('sessions.sidebar.bulkActions.selectedCount', { count: selectedRows().length })}</Text>
       <Button class="min-h-9 px-2" disabled={pending() || !state().online || !selectedRows().length} onPress={() => { void bulkAction('archive'); }}><Text class="text-foreground">{t('sessions.sidebar.bulkActions.archive')}</Text></Button>
       <Button class="min-h-9 px-2" disabled={pending() || !state().online || !selectedRows().some(row => folders(row.directory).length)} onPress={() => { void bulkAction('folder'); }}><Text class="text-foreground">{t('sessions.sidebar.bulkActions.moveToFolder')}</Text></Button>
       <Button class="min-h-9 px-2" disabled={pending() || !state().online || !selectedRows().length} onPress={() => { void bulkAction('delete'); }}><Text class="text-destructive">{t('sessions.sidebar.bulkActions.delete')}</Text></Button>
       <Button class="min-h-9 px-2" disabled={pending()} onPress={() => selection.set(null)}><Text class="text-muted-foreground">{t('gitView.common.done')}</Text></Button>
     </View></If>
     <If when={(expanded() || !!selection()) && (treeRows().length > 0 || (state().online && (state().complete || state().hasMore)))}>
      <View style={{ paddingHorizontal: dimensions().groupsInset, paddingTop: dimensions().groupsTop, paddingBottom: dimensions().groupsBottom }}>
        <View style={{ borderWidth: 1, borderColor: projectHomeDivider(token('foreground'), dark()), borderRadius: dimensions().groupRadius, overflow: 'hidden' }}>
           <Each of={treeRows()} key={node => node.key}>{(node, index) => {
            const row = () => node().row!;
            const title = () => row().title.trim() || t('mobile.sessions.untitled');
            const branch = computed(() => {
              state();
              const tree = props.list.worktree(props.entry.key, node().directory);
              return tree ? formatWorktreeFooterLabel({ ...tree, label: '' }) : null;
            });
            const folder = () => node().folder!;
            const collapsed = () => state().summary?.folders?.collapsedFolderIds.includes(folder().id) === true;
            const inset = () => dimensions().headerInset + 12 * Math.min(6, node().depth);
             return <If when={!!node().folder} else={<View><View ref={ref => geometry.set(node().key, ref)} class="flex-row items-center"
               style={{ opacity: draggedKey() === node().key ? .3 : 1, transform: [{ translateY: shifts()?.get(node().key) ?? 0 }],
                 // Android needs a replacement transition to cancel an in-flight row shift on release.
                 transitionProperty: 'transform', transitionDuration: draggedKey() ? 200 : platform.os === 'android' ? 1 : 0 }}>
              <View class="min-w-0 flex-1"
              onTouchStartCapture={event => {
                dragTarget = props.entry.target; drag?.start(node().key, event);
              }} onTouchMoveCapture={event => drag?.move(node().key, event)} onTouchEndCapture={event => drag?.finish(node().key, event)} onTouchCancelCapture={() => drag?.cancel()}
              onMoveShouldSetResponderCapture={() => drag?.claimed(node().key) ?? false} onResponderGrant={() => drag?.claimed(node().key) ?? false}
              onResponderMove={event => drag?.move(node().key, event)} onResponderRelease={event => drag?.finish(node().key, event)} onResponderTerminate={() => drag?.cancel()} onResponderTerminationRequest={() => !drag?.claimed(node().key)}>
              <Button testID={`projects-remote-session-${project().id}-${row().id}`} class="flex-1 flex-row items-center gap-2"
              accessibilityState={{ disabled: !state().online, selected: selection() ? selection()?.has(sessionKey(row())) : isCurrentSession(row()) }}
              accessibilityLabel={title()} disabled={!state().online} activeStyle={rowPress()}
              onPress={() => { if (drag?.consumeClick(node().key)) return; if (selection()) { if (!pending() && state().online) toggleSelected(row()); } else openSession(row()); }}
              style={{ minHeight: dimensions().rowHeight, ...dimensions().sessionMain, paddingLeft: dimensions().sessionMain.paddingLeft + 12 * Math.min(6, node().depth) }}>
               <If when={selection()?.has(sessionKey(row()))} else={<ProjectsSessionIndicator sessionID={row().id} active={props.list.current()}
                 indicator={resolveMobileSessionIndicator({ running: running(row().id), unread: !!unread(row().id)?.unreadCount,
                   hasPendingQuestion: false, hasPendingPermission: false })} />}><Icon name="check" size={16} color={token('foreground')} /></If>
               <View class="flex-1 min-w-0" style={{ gap: 2 * nativeDensity().scale }}>
                 <Text class={`text-foreground ${unread(row().id)?.unreadCount ? 'font-semibold' : 'font-medium'}`} style={{ ...projectHomeGeometry.sessionTitle, numberOfLines: 1 }}>{title()}</Text>
                 <If when={branch()}><View class="flex-row items-center min-w-0" style={{ gap: 4 * nativeDensity().scale, opacity: .7 }}>
                   <Icon name="git-branch" size={10 * nativeDensity().scale} color={muted()} />
                   <Text class="flex-1 min-w-0 text-muted-foreground" style={{ ...projectHomeGeometry.branch, numberOfLines: 1 }}>{branch()}</Text>
                 </View></If>
               </View>
               <If when={pinned().has(row().id)}><Icon name="pushpin" size={13} color={muted()} /></If>
               <If when={row().updated > 0}><Text class="shrink-0 text-muted-foreground" style={projectHomeGeometry.sessionMeta}>{formatRelativeShort(row().updated)}</Text></If>
              </Button>
              </View>
             <If when={!selection()}><Button class="shrink-0 rounded-full items-center justify-center" style={{ width: 36, height: 36, marginRight: 4 * nativeDensity().scale }} disabled={!state().online || pending()} accessibilityLabel={t('sessions.sidebar.session.menu.label')} onPress={() => { void openSessionMenu(row()); }}><Icon name="more-2" size={14} color={muted()} /></Button></If>
             </View>
             <If when={!selection() && (row().hasChildren ?? indexed().get(row().id)?.hasChildren) !== false}><RemoteSessionChildren target={() => props.list.open(props.entry.key, row())} list={props.list} depth={1} onOpen={openTarget} onMenu={openSessionMenu} /></If>
             <If when={index() < treeRows().length - 1 || showFewer() || showMore()}><View style={{ height: 1, pointerEvents: 'none', backgroundColor: projectHomeDivider(token('foreground'), dark(), 'row') }} /></If>
             </View>}>
              <View class="flex-row items-center" style={{ minHeight: dimensions().rowHeight, paddingLeft: inset(), paddingRight: dimensions().headerInset }}>
                <Button class="flex-1 flex-row items-center gap-2" accessibilityState={{ expanded: !collapsed() }} disabled={!state().online || pending()} onPress={() => {
                  const draft = props.list.draft(props.entry.key, node().directory), folderID = folder().id;
                  if (draft) void changeFolders(draft.remote, payload => { payload.collapsedFolderIds = payload.collapsedFolderIds.includes(folderID) ? payload.collapsedFolderIds.filter(id => id !== folderID) : [...payload.collapsedFolderIds, folderID]; });
                }}><Icon name={collapsed() ? 'arrow-right-s' : 'arrow-down-s'} size={15} color={muted()} /><Text class="text-foreground" style={{ numberOfLines: 1 }}>{folder().name}</Text></Button>
                <If when={!!props.onNewRemoteSession}><Button class="size-8 items-center justify-center" disabled={!state().online || pending()} accessibilityLabel={t('sessions.sidebar.folderItem.newSessionAria', { folderName: folder().name })} onPress={() => {
                  const draft = props.list.draft(props.entry.key, node().directory);
                  if (draft) props.onNewRemoteSession?.({ ...draft, folderId: folder().id });
                }}><Icon name="add" size={15} color={muted()} /></Button></If>
                <Button class="size-8 items-center justify-center" disabled={!state().online || pending()} accessibilityLabel={folder().name} onPress={() => { void openFolderMenu(node().directory, folder()); }}><Icon name="more-2" size={15} color={muted()} /></Button>
              </View>
            </If>;
          }}</Each>
          <If when={state().online && showFewer()}><Button testID={`projects-remote-fewer-${project().id}`} class="flex-row items-center" activeStyle={rowPress()} style={dimensions().pagination} onPress={() => visibleLimit.set(defaultVisible)}>
            <Text class="flex-1 font-medium text-muted-foreground" style={{ ...projectHomeGeometry.title, numberOfLines: 1 }}>{t('sessions.sidebar.group.showFewer')}</Text>
            <Icon name="arrow-right-s" size={projectHomeGeometry.chevron} color={muted()} />
          </Button></If>
          <If when={state().online && showMore()}><Button testID={`projects-remote-more-${project().id}`} class="flex-row items-center" activeStyle={rowPress()} style={dimensions().pagination} disabled={state().loading} onPress={showNextPage}>
            <Text class="flex-1 font-medium text-muted-foreground" style={{ ...projectHomeGeometry.title, numberOfLines: 1 }}>{t('sessions.sidebar.group.showMore')}</Text>
            <Icon name="arrow-right-s" size={projectHomeGeometry.chevron} color={muted()} />
          </Button></If>
          <If when={state().online && state().complete && treeRows().length === 0}>
            <Text class="px-3 py-3 text-muted-foreground" style={projectHomeGeometry.meta}>{t('mobile.sessions.empty.noSessionsTitle')}</Text>
          </If>
        </View>
      </View>
    </If>
    <If when={overlay() !== null}><Overlay onCancel={() => drag?.cancel()} style={{ position: 'absolute', top: overlay()?.y ?? 0, left: overlay()?.x ?? 0, width: overlay()?.width ?? 0, height: overlay()?.height ?? 0, pointerEvents: 'none' }}>
      <View class="flex-1 flex-row items-center gap-2 rounded-lg border border-border bg-card px-3"><Icon name="chat-thread" size={16} /><Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>{draggedTitle()}</Text></View>
    </Overlay></If>
    </>}>
      <Each of={rows().slice(0, defaultVisible)} key={row => JSON.stringify([row.directory, row.id])}>{row => {
        const summary = () => indexed().get(row().id);
        const startedAt = () => state().online && summary() ? readRemoteTaskRunStartedAt(summary()!) ?? undefined : undefined;
        const hasUnread = () => !!unread(row().id)?.unreadCount;
        const actions = computed<TaskRailAction[]>(() => {
          if (row().archived) return [{ id: 'restore', icon: 'undo-2', label: 'sessions.sidebar.session.menu.unsettle', disabled: pending(), fullSwipe: true }];
          const isPinned = pinned().has(row().id);
          return [
            { id: 'read', icon: hasUnread() ? 'mail-open' : 'mail', label: hasUnread() ? 'sessions.sidebar.session.menu.markRead' : 'sessions.sidebar.session.menu.markUnread', disabled: pending(), fullSwipe: false },
            { id: 'pin', icon: isPinned ? 'unpin' : 'pushpin', label: isPinned ? 'sessions.sidebar.session.menu.unpin' : 'sessions.sidebar.session.menu.pin', disabled: pending() },
            { id: 'settle', icon: 'archive', label: 'sessions.sidebar.bulkActions.archive', disabled: pending(), destructive: true, fullSwipe: true },
          ];
        });
        if (props.compact) return <View class="flex-row items-center gap-2 px-3" style={{ minHeight: dimensions().rowHeight }} role="button" accessible accessibilityState={{ disabled: !state().online }}
          activeStyle={rowPress()} onPress={() => openSession(row())} onLongPress={() => { void openSessionMenu(row()); }}>
          <View class="flex-1 min-w-0"><Text class="text-foreground" style={{ numberOfLines: 1 }}>{row().title || t('mobile.sessions.untitled')}</Text>
            <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{label()} · {hostLabel()}</Text></View>
          <Icon name={pinned().has(row().id) ? 'pushpin' : 'computer'} size={13} color={muted()} />
        </View>;
        return <ProjectsTaskCard id={row().id} identity={JSON.stringify([props.entry.key, row().directory, row().id])}
          title={row().title || t('mobile.sessions.untitled')} project={`${label()} · ${hostLabel()}`} projectIcon={project().icon ?? undefined} projectColor={project().color ?? undefined} projectMark={mark()} multiPath={(project().paths?.length ?? 0) > 1}
          activity={formatRelativeShort(row().activity)} startedAt={startedAt()} unread={hasUnread()} pinned={pinned().has(row().id)}
          indicator={resolveMobileSessionIndicator({ running: running(row().id), unread: hasUnread(), hasPendingQuestion: false, hasPendingPermission: false })} current={state().online}
          selected={!!props.selected && !!props.entry.target && props.selected({ ...props.entry.target, sessionId: row().id, directory: row().directory, title: row().title,
            projectId: project().id, remoteProjectId: project().remoteProjectId, projectDirectory: project().path, projectPaths: project().paths ?? [project().path] })}
          actions={actions()} revealed={props.revealed} onReveal={props.onReveal} onAction={action => runTaskAction(row(), action)}
          onSelect={() => openSession(row())} onMenu={() => { void openSessionMenu(row()); }} />;
      }}</Each>
    </If>
    <NativeToast testID="projects-remote-notice" message={notice()} active={props.list.current()} />
    <NativeSheet open={!!editor() && props.list.current()} detents={[.5]} closeOnSwipe={!pending()} onOpenChange={event => { if (!event.open && !pending()) editor.set(null); }} popupClass="bg-background p-5 gap-3">
      <If when={!!editor()}>
        <Text class="text-lg font-semibold text-foreground">{editor()?.label}</Text>
        <Input value={nextTitle()} class="min-h-11 rounded-xl bg-secondary px-3 text-foreground" onChange={event => nextTitle.set(event.value)} disabled={pending()}
          accessibilityLabel={editor()?.label} />
        <Button class="min-h-11 items-center justify-center rounded-xl bg-secondary" disabled={!nextTitle().trim() || pending()} onPress={() => {
          editor()?.save(nextTitle().trim());
        }}><Text class="text-foreground">{t('sessions.sidebar.session.rename.save')}</Text></Button>
      </If>
    </NativeSheet>
    <Each of={worktree() ? [worktree()!] : []}>{draft => <RemoteWorktreeSheet list={props.list} draft={draft()} onClose={() => worktree.set(null)} onCreated={path => {
      worktree.set(null); props.onNewRemoteSession?.({ ...draft(), directory: path });
    }} />}</Each>
    <Each of={removingWorktree() ? [removingWorktree()!] : []}>{removal => <RemoteWorktreeRemovalSheet list={props.list} projectKey={props.entry.key}
      removal={removal()} onClose={() => removingWorktree.set(null)} />}</Each>
    <Each of={editingProject() ? [editingProject()!] : []}>{edit => <RemoteProjectEdit list={props.list} entry={props.entry} draft={edit().draft} section={edit().section} onClose={() => editingProject.set(null)} />}</Each>
  </View>;
}

function RemoteWorktreeRemovalSheet(props: { list: RemoteList; projectKey: string; removal: WorktreeRemoval; onClose: () => void }) {
  const { tree, target } = props.removal, operation = props.list.capture(target);
  const label = tree.branch || nameOf(tree.path);
  const current = () => operation.current() && sameTarget(props.list.draft(props.projectKey)?.remote, target);
  const dirty = signal(false), ready = signal(false), pending = signal(false), error = signal(false);
  const local = signal(false), remote = signal(false), branchRemoved = signal(false);
  async function check() {
    error.set(false); ready.set(false);
    try {
      const [primary, status] = await Promise.all([
        operation.request(`/api/git/primary-root?${query(tree.projectDirectory)}`), operation.request(`/api/git/status?${query(tree.path)}`),
      ]);
      if (!current()) return;
      const root = text(record(primary).root), isClean = record(status).isClean;
      if (!root || normalizeDirectoryKey(root) === normalizeDirectoryKey(tree.path) || typeof isClean !== 'boolean') throw new Error('Invalid linked worktree status');
      dirty.set(!isClean); ready.set(true);
    } catch { if (current()) error.set(true); }
  }
  async function remove() {
    const latest = props.list.worktree(props.projectKey, tree.directory);
    if (!current() || !ready() || pending() || latest?.path !== tree.path || latest.branch !== tree.branch) return;
    pending.set(true); error.set(false);
    try {
      if (!await archiveWorktreeSessions({ ...operation, current }, tree.path)) return;
      if (remote() && !branchRemoved() && tree.branch) {
        const result = record(await operation.request(`/api/git/remote-branches?${query(tree.projectDirectory)}`, 'DELETE', { branch: tree.branch.replace(/^refs\/heads\//, '') }));
        if (result.success !== true) throw new Error('Remote branch removal failed');
        branchRemoved.set(true);
      }
      if (!current()) return;
      const result = record(await operation.request(`/api/git/worktrees?${query(tree.projectDirectory)}`, 'DELETE', { directory: tree.path, deleteLocalBranch: !!tree.branch && local() }));
      if (result.success !== true) throw new Error('Worktree removal failed');
      if (current()) { props.onClose(); void props.list.refresh(); }
    } catch { if (current()) error.set(true); }
    finally { pending.set(false); }
  }
  void check();
  return <NativeSheet open={current()} detents={[.55]} viewportDetents closeOnSwipe={!pending()} onOpenChange={event => { if (!event.open && !pending()) props.onClose(); }} popupClass="bg-background p-5 gap-3">
    <Text class="text-xl font-semibold text-foreground">{t('mobile.projectEdit.deleteWorktreeTitle')}</Text>
    <Text class="text-sm text-muted-foreground">{t('mobile.projectEdit.deleteWorktreeConfirm', { name: label })}</Text>
    <If when={dirty()}><Text class="text-sm text-foreground">{t('mobile.projectEdit.deleteWorktreeDirty')}</Text></If>
    <If when={!!tree.branch}><View>
      <SettingsToggleRow label={t('mobile.projectEdit.deleteLocalBranch')} checked={local()} onChange={local.set} disabled={pending()} />
      <SettingsToggleRow label={t('mobile.projectEdit.deleteRemoteBranch')} checked={remote()} onChange={remote.set} disabled={pending() || branchRemoved()} />
    </View></If>
    <If when={error()}><Text class="text-sm text-destructive">{t('sessions.sidebar.sessionDialogs.worktree.errorRemoveTitle')}</Text>
      <If when={!ready()}><Button class={settingsAction} onPress={() => { void check(); }}><Text class="text-foreground">{t('remoteProjects.retry')}</Text></Button></If>
    </If>
    <Button testID="projects-remote-worktree-delete-confirm" class={settingsAction} disabled={!ready() || pending()} onPress={() => { void remove(); }}><Text class="text-destructive">{t('mobile.projectEdit.deleteWorktreeConfirmButton')}</Text></Button>
    <Button class={settingsAction} disabled={pending()} onPress={props.onClose}><Text class="text-muted-foreground">{t('gitView.common.cancel')}</Text></Button>
  </NativeSheet>;
}

function RemoteSessionChildren(props: { target: () => RemoteProjectSessionTarget | undefined; list: RemoteList; depth: number; onOpen: (target: RemoteProjectSessionTarget) => void;
  onMenu: (row: ReturnType<typeof readRemoteSessionPage>['rows'][number], resolve: () => RemoteProjectSessionTarget | undefined) => Promise<void> }) {
  const opened = signal(false), busy = signal(false), failed = signal(false);
  const rows = signal<ReturnType<typeof readRemoteSessionPage>['rows']>([]), next = signal<string | null>(null);
  let requestId = 0;
  let loadedFor: RemoteProjectSessionTarget | undefined;
  cleanup(() => { requestId++; });
  const currentRows = () => {
    const target = props.target();
    const loaded = rows();
    return target && loadedFor?.sessionId === target.sessionId && loadedFor.directory === target.directory && sameTarget(loadedFor, target) ? loaded : [];
  };
  async function load(more = false) {
    const parent = props.target();
    if (!parent || busy() || (more && !next())) return;
    const turn = ++requestId, operation = props.list.capture(parent), cursor = more ? next() : null;
    const current = () => {
      const target = props.target();
      return turn === requestId && operation.current() && target?.sessionId === parent.sessionId && target.directory === parent.directory && sameTarget(target, parent);
    };
    busy.set(true); failed.set(false);
    try {
      const page = await operation.request(`/api/session?${query(parent.directory)}&parentID=${encodeURIComponent(parent.sessionId)}&limit=30&order=desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (!current()) return;
      const parsed = readRemoteSessionPage(page, parent.directory, false, parent.sessionId);
      const previous = more ? currentRows() : [];
      loadedFor = parent;
      rows.set([...new Map([...previous, ...parsed.rows].map(row => [row.id, row])).values()]);
      next.set(parsed.cursor !== cursor ? parsed.cursor : null);
    } catch { if (current()) failed.set(true); }
    finally { if (turn === requestId) busy.set(false); }
  }
  return <View style={{ paddingLeft: Math.min(props.depth, 6) * 12 }}>
    <Button class="min-h-8 px-3" disabled={!props.target() || busy()} onPress={() => {
      opened.set(!opened());
      if (opened()) void load();
    }}><Text class="text-xs text-muted-foreground">{t(opened() ? 'sessions.sidebar.session.subsessions.collapse' : 'sessions.sidebar.session.subsessions.expand')}</Text></Button>
    <If when={opened() && !!props.target()}>
      <Each of={currentRows()} key={row => row.id}>{row => {
        const child = () => {
          const parent = props.target();
          return parent ? { ...parent, sessionId: row().id, directory: row().directory, title: row().title } : undefined;
        };
        return <View><View class="flex-row items-center"><Button class="min-h-9 min-w-0 flex-1 px-3" onPress={() => { const target = child(); if (target) props.onOpen(target); }}>
          <Text class="text-foreground" style={{ numberOfLines: 1 }}>{row().title || t('sessions.sidebar.session.untitled')}</Text>
        </Button><Button class="size-8 items-center justify-center" accessibilityLabel={t('sessions.sidebar.session.menu.label')} onPress={() => { void props.onMenu(row(), child); }}><Icon name="more-2" size={14} color={muted()} /></Button></View>
          <If when={row().hasChildren !== false}><RemoteSessionChildren target={child} list={props.list} depth={1} onOpen={props.onOpen} onMenu={props.onMenu} /></If></View>;
      }}</Each>
      <If when={failed() || !!next()}><Button class="min-h-8 px-3" disabled={busy()} onPress={() => { void load(!!next()); }}>
        <Text class="text-muted-foreground">{t(failed() ? 'remoteProjects.retry' : 'remoteProjects.showMore')}</Text>
      </Button></If>
    </If>
  </View>;
}

function RemoteProjectEdit(props: { list: RemoteList; entry: RemoteProjectEntry; draft: RemoteProjectDraftTarget; section: 'identity' | 'paths'; onClose: () => void }) {
  const project = props.entry.project, operation = props.list.capture(props.draft.remote);
  const current = () => operation.current() && sameTarget(props.list.draft(props.entry.key)?.remote, props.draft.remote);
  const lane = { ...operation, current };
  const editingPaths = props.section === 'paths';
  const initialPaths = project.paths ?? [];
  const paths = signal([...initialPaths]);
  const initial = { label: props.draft.project.name, icon: project.icon ?? null, color: project.color ?? null, iconBackground: project.iconBackground ?? null };
  const values = signal(initial), pending = signal(false), error = signal('');
  const currentImage = signal(project.iconImage ?? null);
  const iconWrite = signal<{ image: NonNullable<RemoteProject['iconImage']> | null } | null>(null);
  const update = (key: keyof typeof initial, value: string | null) => values.set({ ...values(), [key]: value });
  const name = () => values().label?.trim() ?? '';
  const background = () => values().iconBackground?.trim() || null;
  const disabled = () => pending() || !current();
  const identityChanged = () => !!name() && (!background() || /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(background()!)) && JSON.stringify(values()) !== JSON.stringify(initial);
  const canSave = () => !disabled() && (editingPaths ? paths().length > 0 && !sameWorkspacePaths(initialPaths, paths()) : iconWrite() !== null || identityChanged());
  const projectRoute = `/projects/${encodeURIComponent(project.id)}`;
  async function publishIcon(write: NonNullable<ReturnType<typeof iconWrite>>) {
    const saved = record(record(await lane.request(projectRoute, 'PATCH', { iconImage: write.image })).project);
    if (saved.id !== project.id || !sameProjectIcon(saved.iconImage, write.image)) throw new Error('Remote project icon metadata was not confirmed');
    if (!current()) return;
    currentImage.set(write.image);
    iconWrite.set(null);
    void props.list.refresh();
  }
  async function openDirectory(path?: string, add = false) {
    try {
      error.set('');
      const directory = await listWorkspaceDirectory(lane, path);
      if (add && !paths().includes(directory.path)) paths.set([...paths(), directory.path]);
      return directory;
    } catch { if (current()) error.set(t('native.feedback.operation')); }
  }
  async function save() {
    if (!canSave()) return;
    pending.set(true); error.set('');
    try {
      const icon = iconWrite();
      if (icon) { await publishIcon(icon); return; }
      const desired = { ...values(), label: name(), iconBackground: background() };
      const patch = editingPaths ? { paths: paths() } : {
        ...Object.fromEntries(Object.entries(desired).filter(([key, value]) => initial[key as keyof typeof initial] !== value)),
        ...(currentImage() && desired.icon !== initial.icon ? { iconImage: null } : {}),
      };
      const saved = record(record(await lane.request(projectRoute, 'PATCH', patch)).project);
      if (saved.id !== project.id || (editingPaths ? !sameWorkspacePaths(Array.isArray(saved.paths) ? saved.paths : null, paths())
        : Object.entries(patch).some(([key, value]) => key === 'iconImage'
          ? !sameProjectIcon(saved.iconImage, value) : (saved[key] ?? null) !== value))) throw new Error('Remote project update was not confirmed');
      if (!current()) return;
      props.onClose();
      void props.list.refresh();
    } catch { if (current()) error.set(t(editingPaths ? 'workspace.paths.toast.updateFailed' : 'native.feedback.operation')); }
    finally { pending.set(false); }
  }
  async function changeImage(action: 'upload' | 'discover' | 'remove') {
    if (disabled() || iconWrite()) return;
    pending.set(true); error.set('');
    const route = `/api/projects/${encodeURIComponent(project.remoteProjectId)}/icon`;
    try {
      let body: unknown;
      if (action === 'upload') {
        const dataUrl = await pickProjectIcon();
        if (!dataUrl) return;
        body = { dataUrl };
      } else if (action === 'discover') body = { force: false };
      if (!current()) return;
      const result = record(await lane.request(action === 'discover' ? `${route}/discover` : route,
        action === 'upload' ? 'PUT' : action === 'discover' ? 'POST' : 'DELETE', body));
      const updated = record(result.project);
      if (updated.id !== project.remoteProjectId) throw new Error('Remote icon update was not confirmed');
      const image = parseRemoteProject({ ...project, iconImage: updated.iconImage }).iconImage;
      if (action === 'remove' ? image !== null : !image) throw new Error('Invalid remote icon receipt');
      const write = { image: image ?? null };
      iconWrite.set(write);
      await publishIcon(write);
    } catch {
      if (current()) error.set(t(action === 'upload' ? 'settings.projects.page.toast.uploadIconFailed' : action === 'discover' ? 'settings.projects.page.toast.discoverIconFailed' : 'native.feedback.operation'));
    } finally { pending.set(false); }
  }
  async function pickProjectIcon() {
    if (platform.os === 'android') {
      const result = await host.call('runtime.pickAttachment', {
        kind: 'project-icon', requestId: id(), expectedHost: operation.scope,
      }, { timeout: 0 });
      if (result === null || !current()) return;
      const picked = record(result);
      const mime = projectIconMime(text(picked.mime), text(picked.name));
      if (!mime || typeof picked.base64 !== 'string' || !picked.base64) throw new Error('Invalid project icon');
      return `data:${mime};base64,${picked.base64}`;
    }
    const [picked] = await Picker.pickFiles({ maxSize: 5 * 1024 * 1024, filters: [{ name: t('settings.projects.page.field.projectIcon'), extensions: ['png', 'jpg', 'jpeg', 'svg'] }] });
    if (!picked || !current()) return;
    const mime = projectIconMime(picked.type, picked.name);
    if (!picked.file || !picked.size || !mime) throw new Error('Invalid project icon');
    const bytes = new Uint8Array(await picked.file.arrayBuffer());
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 12288) chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 12288))));
    return `data:${mime};base64,${chunks.join('')}`;
  }
  const none = { value: '', title: t('projectEditDialog.option.none') };
  return <NativeSheet open={current()} detents={[.82]} viewportDetents closeOnSwipe={!pending()} closeOnBackdropPress={!pending()} closeOnEscape={!pending()}
    onOpenChange={event => { if (!event.open && !pending()) props.onClose(); }} popupClass="bg-background">
    <Scroll testID="remote-project-edit-scroll" class="flex-1" style={{ minHeight: 0 }} keyboardShouldPersistTaps="handled" contentStyle={{ padding: 16, gap: 12 }}>
      <If when={editingPaths} else={<SettingsGroup label={t('projectEditDialog.title')}>
        <SettingsRow label={t('projectEditDialog.field.name')}><SettingsTextInput accessibilityLabel={t('projectEditDialog.field.name')} value={values().label ?? ''} disabled={disabled()} onChange={value => update('label', value)} /></SettingsRow>
        <SettingsRow label={t('projectEditDialog.field.color')} separated><SettingsSelect label={t('projectEditDialog.field.color')} value={values().color ?? ''} items={[none, ...settingsProjectColors.map(value => ({ value, title: value }))]} disabled={disabled()} onChange={value => update('color', value || null)} /></SettingsRow>
        <SettingsRow label={t('projectEditDialog.field.icon')} separated><SettingsSelect label={t('projectEditDialog.field.icon')} value={values().icon ?? ''} items={[none, ...Object.keys(settingsProjectIcons).map(value => ({ value, title: value }))]} disabled={disabled()} onChange={value => update('icon', value || null)} /></SettingsRow>
        <If when={currentImage()}>{image => <NativeProjectIcon project={{ id: project.remoteProjectId, iconImage: image(), remote: props.draft.remote }}
          active={current()} size={28} fallback={<Icon name="code-box" size={20} color={muted()} />} />}</If>
        <If when={currentImage()?.source !== 'custom'}><View class="flex-row flex-wrap gap-2">
          <Button class={settingsAction} disabled={disabled() || iconWrite() !== null} onPress={() => { void changeImage('upload'); }}><Text class="text-foreground">{t('settings.projects.page.actions.uploadIcon')}</Text></Button>
          <Button class={settingsAction} disabled={disabled() || iconWrite() !== null} onPress={() => { void changeImage('discover'); }}><Text class="text-foreground">{t('settings.projects.page.actions.discoverFavicon')}</Text></Button>
        </View></If>
        <If when={!!currentImage()}><Button class={settingsAction} disabled={disabled() || iconWrite() !== null} onPress={() => { void changeImage('remove'); }}><Text class="text-foreground">{t('settings.projects.page.actions.removeProjectIcon')}</Text></Button></If>
        <SettingsRow label={t('projectEditDialog.field.iconBackground')} separated><SettingsTextInput accessibilityLabel={t('projectEditDialog.field.iconBackgroundAria')} value={values().iconBackground ?? ''} disabled={disabled()} onChange={value => update('iconBackground', value)} /></SettingsRow>
      </SettingsGroup>}>
        <ProjectWorkspaceFields paths={paths()} disabled={disabled()} onDirectory={openDirectory} onRemove={path => paths.set(paths().filter(value => value !== path))}
          onPrimary={path => paths.set([path, ...paths().filter(value => value !== path)])} />
      </If>
    </Scroll>
    <NativeToast testID="remote-project-edit-error" active={operation.current()} message={error() ? { kind: 'error', title: error() } : null} />
    <View class="shrink-0 border-t border-border/50 px-4 pt-3 gap-2" style={{ paddingBottom: 12 + (keyboardFrame().height > 0 ? 0 : safeArea().bottom) }}>
      <View class="flex-row justify-end gap-2">
        <If when={editingPaths}><Button testID="remote-project-edit-cancel" class="min-h-11 px-4 items-center justify-center rounded-xl active:bg-accent disabled:opacity-40"
          disabled={disabled()} onPress={props.onClose}><Text class="text-foreground">{t('projectEditDialog.actions.cancel')}</Text></Button></If>
        <Button testID="remote-project-edit-save" class={settingsAction} disabled={!canSave()} onPress={() => { void save(); }}><Text class="text-foreground">{t('projectEditDialog.actions.save')}</Text></Button>
      </View>
    </View>
  </NativeSheet>;
}

function sameProjectIcon(value: unknown, expected: unknown) {
  if (expected == null) return value == null;
  const a = record(value), b = record(expected);
  return a.mime === b.mime && a.updatedAt === b.updatedAt && a.source === b.source;
}

function projectIconMime(type: string, name: string) {
  if (type === 'image/png' || type === 'image/jpeg' || type === 'image/svg+xml') return type;
  const extension = name.split('.').pop()?.toLowerCase();
  if (extension === 'png') return 'image/png';
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg';
  if (extension === 'svg') return 'image/svg+xml';
}

function RemoteWorktreeSheet(props: { list: RemoteList; draft: RemoteProjectDraftTarget; onClose: () => void; onCreated: (path: string) => void }) {
  const { remote, directory } = props.draft;
  const hostKey = JSON.stringify([app.connection()?.id, app.connection()?.authorizationID, remote.hubId, remote.hostId, remote.instanceId]);
  const trees = signal<Array<{ name: string; branch: string }> | undefined>(undefined), error = signal('');
  const operation = props.list.capture(remote);
  const form = createWorktreeForm({ directory, hostKey, active: operation.current, current: operation.current, capture: () => operation, worktrees: trees });
  void operation.request(`/api/git/worktrees?${query(directory)}`).then(value => {
    if (Array.isArray(value) && operation.current()) trees.set(value.map(item => ({ name: text(record(item).name), branch: text(record(item).branch) })));
  }).catch(() => { if (operation.current()) error.set(t('native.feedback.operation')); });
  const close = () => { if (!form.submitting()) props.onClose(); };
  return <NativeSheet open={operation.current()} detents={[.85]} viewportDetents closeOnSwipe={!form.submitting()} onOpenChange={event => { if (!event.open) close(); }} popupClass="bg-background">
    <NativeWorktreeFields form={form} pending={form.submitting} error={error} title fieldClass="bg-secondary rounded-xl px-3 text-foreground" quietClass="min-h-10 rounded-xl items-center justify-center"
      actionClass="min-h-11 rounded-xl bg-secondary items-center justify-center" onClose={close} onSubmit={() => {
        void form.submit(() => requestWorktree(operation, directory, { mode: form.mode(), branch: form.selectedBranch(), folder: form.selectedFolder(), startRef: form.source() }))
          .then(path => { if (path && operation.current()) props.onCreated(path); });
      }} />
  </NativeSheet>;
}
